import assert from 'node:assert/strict'
import test from 'node:test'
import type { Fault } from './clSignerStandby.js'
import { withdrawProbeStatus } from './clWithdrawProofStatus'
import type { WithdrawProof, WithdrawProofAnswer } from './clWithdrawSigner'
import {
	createSignerStandbyDriver,
	type DriverAlertCode,
	type DriverDeps,
	type ProbeResult,
	type ReadStep,
	type SignerEvent,
} from './clSignerStandbyDriver.js'

// v1.1 synthetic checks, no network.
// Three consecutive physical read waits for one fault give one driver alert and leave the standby unchanged.

const KEY = 'vdr-withdraw:0x' + 'cd'.repeat(32)
const EPOCH = 'e'.repeat(32)
const HASH = '0x' + 'ab'.repeat(32)

function proof(overrides: Partial<WithdrawProof>): WithdrawProofAnswer {
	return { kind: 'proof', proof: { status: 'UNKNOWN', epoch: EPOCH, failures: [], cancelledFailures: [], gasLimitRefusal: null, ...overrides } }
}

test('a SENT answer on the post probe is still accepted, as before', () => {
	assert.equal(withdrawProbeStatus(proof({ status: 'SENT', hash: HASH, from: '0x' + '11'.repeat(20), nonce: 1 }), true).category, 'accepted')
})

const STATUS_FAULT: Fault = { mode: 'statusProbe', target: { lane: 'withdraw', key: null }, reason: 'class=wait code=none reason=signer status unreadable' }
const START_MS = 1_000_000

function standbyHarness(read: (fault: Fault) => ReadStep) {
	let now = START_MS
	let permitted = true
	const alerts: Array<{ code: DriverAlertCode; detail?: unknown }> = []
	let reads = 0
	const deps: DriverDeps = {
		nowMs: () => now,
		enterStandby: async () => undefined,
		dropUnsent: () => undefined,
		read: async (_ticket, fault) => { reads += 1; return read(fault) },
		post: async () => 'wait' as ProbeResult,
		permitted: () => permitted,
		alert: (code, detail) => { alerts.push({ code, detail }) },
		probeTimeoutMs: 5_000,
	}
	const driver = createSignerStandbyDriver(deps)
	return {
		driver,
		alerts,
		reads: () => reads,
		send: (event: SignerEvent) => driver.send(event),
		advance(ms: number) { now += ms },
		setPermitted(value: boolean) { permitted = value },
	}
}

async function settle(): Promise<void> {
	for (let round = 0; round < 30; round += 1) await new Promise<void>((resolve) => setImmediate(resolve))
}

test('three consecutive read waits for one fault give one probe_wait_repeated alert, and the standby is unchanged', async () => {
	const h = standbyHarness(() => 'wait')
	await h.send({ type: 'fault', fault: STATUS_FAULT })
	await settle()
	const before = JSON.stringify(h.driver.current().obligations)
	for (let i = 0; i < 4; i += 1) {
		h.advance(61_000)
		await h.driver.tick()
		await settle()
	}
	assert.ok(h.reads() >= 3, 'the probe read the signer at least three times')
	const repeated = h.alerts.filter((a) => a.code === 'probe_wait_repeated')
	assert.equal(repeated.length, 1, 'alerted once for the run')
	assert.deepEqual(repeated[0]?.detail, { mode: 'statusProbe', lane: 'withdraw', reasonClass: 'wait/none', keyHash: 'none' })
	assert.equal(JSON.stringify(h.driver.current().obligations), before, 'the obligation is unchanged')
	assert.ok(!h.alerts.some((a) => a.code === 'recovered'), 'a wait is never a recovery')
})

test('STOP-review waits are not counted: a closed business stop gives no probe_wait alert', async () => {
	const h = standbyHarness(() => 'wait')
	h.setPermitted(false)
	await h.send({ type: 'fault', fault: STATUS_FAULT })
	await settle()
	for (let i = 0; i < 4; i += 1) {
		h.advance(61_000)
		await h.driver.tick()
		await settle()
	}
	assert.equal(h.alerts.filter((a) => a.code === 'probe_wait_repeated').length, 0)
})

// Micro-fix tests (PM-01, items 2 and 4). Each one is run on a28493b4 first and must fail there.

type Step = ReadStep | 'throw' | 'hang'

/** One read per tick from a script; a 'hang' never answers and is released by the probe timeout. */
function scriptedHarness(script: Step[], timeoutMs = 5_000) {
	let now = START_MS
	let permitted = true
	let step = 0
	const alerts: Array<{ code: DriverAlertCode; detail?: unknown }> = []
	const deps: DriverDeps = {
		nowMs: () => now,
		enterStandby: async () => undefined,
		dropUnsent: () => undefined,
		read: async () => {
			const next: Step = script[step] ?? 'wait'
			step += 1
			if (next === 'throw') throw new Error('signer socket reset')
			if (next === 'hang') return new Promise<ReadStep>(() => undefined)
			return next
		},
		post: async () => 'wait' as ProbeResult,
		permitted: () => permitted,
		alert: (code, detail) => { alerts.push({ code, detail }) },
		probeTimeoutMs: timeoutMs,
	}
	const driver = createSignerStandbyDriver(deps)
	return {
		driver,
		alerts,
		reads: () => step,
		send: (event: SignerEvent) => driver.send(event),
		setPermitted(value: boolean) { permitted = value },
		async tickOnce() {
			now += 61_000
			await driver.tick()
			await new Promise((resolve) => setTimeout(resolve, 25))
			await settle()
		},
	}
}

test('a read wait run is broken by a thrown read: wait, wait, throw, wait gives no probe_wait alert', async () => {
	const h = scriptedHarness(['wait', 'wait', 'throw', 'wait'])
	await h.send({ type: 'fault', fault: STATUS_FAULT })
	await settle()
	for (let i = 0; i < 4; i += 1) await h.tickOnce()
	assert.equal(h.reads(), 4, 'the probe read the signer four times')
	assert.equal(h.alerts.filter((a) => a.code === 'probe_wait_repeated').length, 0, 'the throw cleared the run')
})

test('a read wait run is broken by a timed-out read: wait, wait, timeout, wait gives no probe_wait alert', async () => {
	const h = scriptedHarness(['wait', 'wait', 'hang', 'wait'], 10)
	await h.send({ type: 'fault', fault: STATUS_FAULT })
	await settle()
	for (let i = 0; i < 4; i += 1) await h.tickOnce()
	assert.equal(h.alerts.filter((a) => a.code === 'probe_wait_repeated').length, 0, 'the timeout cleared the run')
})

test('a read that continues breaks the wait run: wait, wait, continue, wait gives no probe_wait alert', async () => {
	const h = scriptedHarness(['wait', 'wait', 'continue', 'wait'])
	await h.send({ type: 'fault', fault: STATUS_FAULT })
	await settle()
	for (let i = 0; i < 4; i += 1) await h.tickOnce()
	assert.equal(h.alerts.filter((a) => a.code === 'probe_wait_repeated').length, 0, 'a continue is a non-wait result')
})

test('a non-wait read result breaks the wait run: wait, wait, busy, wait gives no probe_wait alert', async () => {
	const h = scriptedHarness(['wait', 'wait', 'busy', 'wait'])
	await h.send({ type: 'fault', fault: STATUS_FAULT })
	await settle()
	for (let i = 0; i < 4; i += 1) await h.tickOnce()
	assert.equal(h.alerts.filter((a) => a.code === 'probe_wait_repeated').length, 0)
})

test('a STOP-review wait neither counts nor clears: wait, wait, STOP review, wait alerts once', async () => {
	const h = scriptedHarness(['wait', 'wait', 'wait'])
	await h.send({ type: 'fault', fault: STATUS_FAULT })
	await settle()
	await h.tickOnce()
	await h.tickOnce()
	h.setPermitted(false)
	await h.tickOnce()
	h.setPermitted(true)
	await h.tickOnce()
	assert.equal(h.alerts.filter((a) => a.code === 'probe_wait_repeated').length, 1, 'the third physical wait alerts; the STOP wait did not reset the run')
})

// Item 2: the entered alert reports the fault that produced the entry, even when a later fault joined before the commit.
test('the entered alert names the first cause when the first obligation closes before the entry commits', async () => {
	let release: () => void = () => undefined
	const gate = new Promise<void>((resolve) => { release = resolve })
	let now = START_MS
	const alerts: Array<{ code: DriverAlertCode; detail?: unknown }> = []
	const driver = createSignerStandbyDriver({
		nowMs: () => now,
		enterStandby: async () => { await gate },
		dropUnsent: () => undefined,
		read: async () => 'wait',
		post: async () => 'wait' as ProbeResult,
		permitted: () => true,
		alert: (code, detail) => { alerts.push({ code, detail }) },
		probeTimeoutMs: 5_000,
	})
	const parent = { lane: 'settlement', key: '0x' + '55'.repeat(32) } as const
	const hashes = ['0x' + '61'.repeat(32), '0x' + '62'.repeat(32), '0x' + '63'.repeat(32)]
	// First cause: three terminal payment failures for one parent give a paymentHook obligation, and the entry begins.
	await driver.send({ type: 'terminalFailures', parent, hashes: [] } as SignerEvent)
	await driver.send({ type: 'terminalFailures', parent, hashes } as SignerEvent)
	// The parent commits while the entry is still pending: its hook closes, so the obligation list is empty.
	await driver.send({ type: 'parentCommitted', parent } as SignerEvent)
	// A second, unrelated fault joins before the commit.
	await driver.send({ type: 'fault', fault: STATUS_FAULT })
	now += 1
	release()
	await new Promise((resolve) => setTimeout(resolve, 10))
	await driver.drain()
	const entered = alerts.find((a) => a.code === 'entered')
	assert.ok(entered, 'the entry was announced')
	const detail = entered?.detail as { mode: string; lane: string } | undefined
	assert.equal(detail?.mode, 'paymentHook', 'the first cause, not the later fault, is reported')
	assert.equal(detail?.lane, 'settlement')
})
