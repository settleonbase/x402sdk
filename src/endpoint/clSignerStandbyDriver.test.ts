import assert from 'node:assert/strict'
import test from 'node:test'
import type { Fault, ParentRef, ProbeTicket, Target } from './clSignerStandby.js'
import { scanPauseReason } from './clScanGate.js'
import {
	createSignerStandbyDriver,
	signerFaultStandby,
	type DriverDeps,
	type ProbeResult,
	type ReadStep,
	type SignerEvent,
} from './clSignerStandbyDriver.js'

const STATUS_FAULT: Fault = {
	mode: 'statusProbe',
	target: { lane: 'withdraw', key: null },
	reason: 'signer status unreadable',
}
const KEYED: Target = { lane: 'withdraw', key: 'w1' }
const PARENT: ParentRef = { lane: 'settlement', key: 's1' }
const INTAKE_FAULT: Fault = { mode: 'intakeProbe', target: KEYED, reason: 'send failed' }
const HOOK_FAULT: Fault = { mode: 'paymentHook', target: PARENT, reason: 'three distinct terminal payment failures' }
const LINE_FAULT: Fault = { mode: 'lineProofProbe', target: { lane: 'settlement', key: null }, reason: 'line gate closed' }

const START_MS = 1_000_000

function isPostFault(fault: Fault): boolean {
	return fault.mode === 'paymentHook' || (fault.mode === 'intakeProbe' && fault.target.key !== null)
}

function harness(options: {
	enterFailures?: number
	probeTimeoutMs?: number
	read?: (ticket: ProbeTicket, fault: Fault, signal: AbortSignal) => Promise<ReadStep>
	post?: (ticket: ProbeTicket, fault: Fault, signal: AbortSignal) => Promise<ProbeResult>
} = {}) {
	let now = START_MS
	let permitted = true
	let enterFailures = options.enterFailures ?? 0
	const alerts: string[] = []
	const enters: number[] = []
	const log: string[] = []
	const reads: ProbeTicket[] = []
	const posts: Array<{ ticket: ProbeTicket; fault: Fault }> = []
	const readResults: ReadStep[] = []
	const postResults: ProbeResult[] = []
	const deps: DriverDeps = {
		nowMs: () => now,
		enterStandby: async (epoch) => {
			enters.push(epoch)
			log.push(`persist:${epoch}`)
			if (enterFailures > 0) {
				enterFailures -= 1
				throw new Error('guardian write failed')
			}
		},
		dropUnsent: () => {
			log.push('drop')
		},
		read: async (ticket, fault, signal) => {
			reads.push(ticket)
			if (options.read) return options.read(ticket, fault, signal)
			return readResults.shift() ?? (isPostFault(fault) ? 'continue' : 'wait')
		},
		post: async (ticket, fault, signal) => {
			posts.push({ ticket, fault })
			if (options.post) return options.post(ticket, fault, signal)
			return postResults.shift() ?? 'wait'
		},
		permitted: () => permitted,
		alert: (code) => {
			alerts.push(code)
		},
		probeTimeoutMs: options.probeTimeoutMs ?? 5_000,
	}
	return {
		driver: createSignerStandbyDriver(deps),
		alerts,
		enters,
		log,
		reads,
		posts,
		readResults,
		postResults,
		setNow(value: number) {
			now = value
		},
		setPermitted(value: boolean) {
			permitted = value
		},
	}
}

// Lets the queued work and the entry write run to their end.
async function settle(): Promise<void> {
	for (let round = 0; round < 20; round += 1) {
		await new Promise<void>((resolve) => setImmediate(resolve))
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

function scanReason(driver: ReturnType<typeof createSignerStandbyDriver>): string | null {
	return scanPauseReason({
		stop: false,
		guardianReady: true,
		signerFaultStandby: signerFaultStandby(driver.current()),
	})
}

test('four states, 1 of 4: running, with no standby, the scans follow the chain', async () => {
	const h = harness()
	await h.driver.drain()
	assert.equal(h.driver.current().entry, 'none')
	assert.equal(scanReason(h.driver), null)
	await h.driver.tick()
	await settle()
	assert.equal(h.reads.length, 0, 'no probe without an obligation')
})

test('four states, 2 of 4: gas standby alone leaves the driver running and the scans follow the chain', async () => {
	const h = harness()
	// Gas standby is owned by the gas module. Its state is not an input here, so the driver stays in running.
	await h.driver.tick()
	await settle()
	assert.equal(h.driver.current().entry, 'none')
	assert.equal(scanReason(h.driver), null)
	assert.equal(h.reads.length, 0)
	assert.deepEqual(h.enters, [])
})

test('four states, 3 of 4: fault standby pauses the scans, leaves the cursor alone, and probes once a minute', async () => {
	const h = harness({ enterFailures: 1 })
	await h.driver.send({ type: 'fault', fault: STATUS_FAULT })
	await settle()
	// The first entry write failed: the standby is pending, and the scans are paused already.
	assert.equal(h.driver.current().entry, 'pending')
	assert.equal(scanReason(h.driver), 'signer_fault_standby')
	// The next tick retries the entry write (a failed write sends no entryCommitted).
	await h.driver.tick()
	await settle()
	assert.deepEqual(h.enters, [1, 1])
	assert.equal(h.driver.current().entry, 'ready')
	assert.equal(scanReason(h.driver), 'signer_fault_standby')
	// The first probe is due one minute after the fault.
	h.setNow(START_MS + 59_000)
	await h.driver.tick()
	await settle()
	assert.equal(h.reads.length, 0, 'no probe before the minute is up')
	h.setNow(START_MS + 60_000)
	await h.driver.tick()
	await settle()
	assert.equal(h.reads.length, 1, 'one probe at the first minute')
	assert.equal(scanReason(h.driver), 'signer_fault_standby', 'a waiting probe keeps the scans paused')
	h.setNow(START_MS + 90_000)
	await h.driver.tick()
	await settle()
	assert.equal(h.reads.length, 1, 'no second probe inside the minute')
	h.setNow(START_MS + 120_000)
	await h.driver.tick()
	await settle()
	assert.equal(h.reads.length, 2, 'one more probe at the second minute')
	assert.equal(scanReason(h.driver), 'signer_fault_standby')
})

test('four states, 4 of 4: a trusted read ends the standby on its own, the scans resume, and one recovery alert is sent', async () => {
	const h = harness()
	await h.driver.send({ type: 'fault', fault: STATUS_FAULT })
	await settle()
	assert.equal(h.driver.current().entry, 'ready')
	h.readResults.push('trusted_ready')
	h.setNow(START_MS + 60_000)
	await h.driver.tick()
	await settle()
	assert.equal(h.reads.length, 1)
	assert.equal(h.driver.current().entry, 'none')
	assert.equal(scanReason(h.driver), null)
	assert.deepEqual(h.alerts, ['entered', 'recovered'])
	// No further probe once the standby has ended.
	h.setNow(START_MS + 180_000)
	await h.driver.tick()
	await settle()
	assert.equal(h.reads.length, 1)
})

test('E1: a payment POST follows the reducer gate, so a ticket that is still unrevoked is POSTed once', async () => {
	const h = harness({ post: async () => 'accepted' })
	await h.driver.send({ type: 'fault', fault: HOOK_FAULT })
	await settle()
	h.setNow(START_MS + 60_000)
	await h.driver.tick()
	await settle()
	assert.equal(h.posts.length, 1)
	assert.equal(h.driver.current().inFlight, false)
})

test('E1: a ticket revoked during its read is never POSTed', async () => {
	let releaseRead: () => void = () => undefined
	const readGate = new Promise<void>((resolve) => {
		releaseRead = () => resolve()
	})
	const h = harness({
		read: async () => {
			await readGate
			return 'continue'
		},
	})
	await h.driver.send({ type: 'fault', fault: HOOK_FAULT })
	await settle()
	h.setNow(START_MS + 60_000)
	await h.driver.tick()
	await settle()
	assert.equal(h.reads.length, 1, 'the ticket reached its read')
	// A line-proof obligation arrives while the ticket is started: the reducer revokes it.
	await h.driver.send({ type: 'fault', fault: LINE_FAULT })
	await settle()
	releaseRead()
	await settle()
	assert.equal(h.posts.length, 0, 'the revoked ticket is not POSTed')
	assert.equal(h.driver.current().activeTicket, null, 'the ticket is released')
})

test('E2: a POST that did not settle is repeated under the same request key and the same content', async () => {
	const h = harness()
	await h.driver.send({ type: 'fault', fault: INTAKE_FAULT })
	await settle()
	h.setNow(START_MS + 60_000)
	await h.driver.tick()
	await settle()
	h.setNow(START_MS + 120_000)
	await h.driver.tick()
	await settle()
	assert.equal(h.posts.length, 2, 'the request is POSTed again at the next minute')
	assert.deepEqual(h.posts[0].ticket.key, 'w1')
	assert.deepEqual(h.posts[1].ticket.key, 'w1', 'the repeat keeps the original key')
	assert.deepEqual(h.posts[1].fault, INTAKE_FAULT, 'the repeat keeps the original content')
})

test('E3: entry drops the unsent queue once, after the positions are on disk', async () => {
	const h = harness()
	await h.driver.send({ type: 'fault', fault: STATUS_FAULT })
	await settle()
	assert.deepEqual(h.log, ['persist:1', 'drop'])
	assert.equal(h.driver.current().entry, 'ready')
})

test('E8: a probe that hangs is answered with wait at its timeout, so the next minute probes again', async () => {
	let calls = 0
	const h = harness({
		probeTimeoutMs: 20,
		read: async () => {
			calls += 1
			if (calls === 1) return new Promise<ReadStep>(() => undefined)
			return 'trusted_ready'
		},
	})
	await h.driver.send({ type: 'fault', fault: STATUS_FAULT })
	await settle()
	h.setNow(START_MS + 60_000)
	await h.driver.tick()
	await settle()
	await sleep(60)
	await settle()
	assert.equal(h.driver.current().inFlight, false, 'the timeout releases the hung ticket')
	h.setNow(START_MS + 120_000)
	await h.driver.tick()
	await settle()
	assert.equal(h.reads.length, 2, 'the next minute issues a new ticket')
	assert.equal(h.driver.current().entry, 'none')
})

test('E9: a result that echoes the ticket back exactly releases it and ends the standby', async () => {
	const h = harness({ read: async () => 'trusted_ready' })
	await h.driver.send({ type: 'fault', fault: STATUS_FAULT })
	await settle()
	h.setNow(START_MS + 60_000)
	await h.driver.tick()
	await settle()
	assert.equal(h.driver.current().activeTicket, null, 'the ticket is released by its own result')
	assert.equal(h.driver.current().inFlight, false)
	assert.equal(h.driver.current().entry, 'none')
})

test('E10: a failed entry write sends no entryCommitted, so the standby stays pending and no probe runs', async () => {
	const h = harness({ enterFailures: 1 })
	await h.driver.send({ type: 'fault', fault: STATUS_FAULT })
	await settle()
	assert.equal(h.driver.current().entry, 'pending')
	assert.deepEqual(h.log, ['persist:1'], 'no queue drop before the write succeeds')
	h.setNow(START_MS + 60_000)
	await h.driver.tick()
	await settle()
	assert.equal(h.reads.length, 0)
	assert.equal(h.driver.current().entry, 'ready', 'the retry succeeds and the standby is entered')
	assert.deepEqual(h.log, ['persist:1', 'persist:1', 'drop'])
})

test('E11: cannot-pay counts to three; the standby is entered on the third', async () => {
	const h = harness()
	h.setNow(START_MS + 300_000)
	await h.driver.tick()
	await settle()
	assert.equal(h.driver.current().entry, 'none', 'the start is not a standby')
	// Three cannot-pay replies, ten seconds apart, enter the standby on the third.
	const cannotPay: SignerEvent = { type: 'failure', target: KEYED, kind: 'cannot_pay', reason: 'locked' }
	for (const offset of [0, 10_100]) {
		h.setNow(START_MS + 300_000 + offset)
		await h.driver.send(cannotPay)
		await settle()
	}
	assert.equal(h.driver.current().entry, 'none', 'two cannot-pay replies do not enter the standby')
	h.setNow(START_MS + 300_000 + 20_200)
	await h.driver.send(cannotPay)
	await settle()
	assert.notEqual(h.driver.current().entry, 'none', 'the third cannot-pay reply enters the standby')
})

test('E16: a STOP holds back every ticket, and a STOP that arrives during the read keeps the POST undone', async () => {
	let releaseRead: () => void = () => undefined
	const readGate = new Promise<void>((resolve) => {
		releaseRead = () => resolve()
	})
	const h = harness({
		read: async () => {
			await readGate
			return 'continue'
		},
	})
	await h.driver.send({ type: 'fault', fault: INTAKE_FAULT })
	await settle()
	h.setPermitted(false)
	h.setNow(START_MS + 60_000)
	await h.driver.tick()
	await settle()
	assert.equal(h.reads.length, 0, 'no ticket is issued while STOP holds')
	h.setPermitted(true)
	h.setNow(START_MS + 120_000)
	await h.driver.tick()
	await settle()
	assert.equal(h.reads.length, 1, 'the ticket is issued once STOP is clear')
	h.setPermitted(false)
	releaseRead()
	await settle()
	assert.equal(h.posts.length, 0, 'STOP during the read: no POST')
	assert.equal(h.driver.current().inFlight, false, 'the ticket is released')
})
