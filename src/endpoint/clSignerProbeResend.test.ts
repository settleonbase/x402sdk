// S62-D: a resend is acted on only when every article 31 fact is proven (CoNET CL 付款协议 ^cl-withdraw-31; S62 addendum one §D).
// A bare 'no record' answer never resends and never clears a fault on its own. Each negative control below must hold with no POST.
import assert from 'node:assert/strict'
import test from 'node:test'
import type { ClLaneReadinessRead } from './clLaneReadiness.js'
import type { Fault, ProbeTicket, Target } from './clSignerStandby.js'
import type { OfferReply, StatusRead } from './clSignerReplyMap.js'
import { createSignerStandbyDriver, type DriverDeps, type ProbeResult } from './clSignerStandbyDriver.js'
import { createSignerProbes, resendPermitted, type ResendEvidence, type SignerProbeIo } from './clSignerProbe.js'

type Body = Readonly<{ requestId: string; rows: readonly string[] }>

const KEYED: Target = { lane: 'withdraw', key: 'w1' }
const INTAKE_FAULT: Fault = { mode: 'intakeProbe', target: KEYED, reason: 'send failed' }
const HOOK_FAULT: Fault = { mode: 'paymentHook', target: { lane: 'withdraw', key: 'w1' }, reason: 'hook' }
const STATUS_KEYED: Fault = { mode: 'statusProbe', target: KEYED, reason: 'signer status unreadable' }
const START_MS = 1_000_000

const PROVEN: ResendEvidence = {
	rowsUnpaidLineByLine: true,
	noInFlight: true,
	lateSuccessExcluded: true,
	priorResultKnown: true,
	historyContinuous: true,
	noSideEffectOrTrustedFailure: true,
}

const ORIGINAL: Body = { requestId: 'req-original', rows: ['row-1'] }

// Physical requests are answered from queues. The original body and a rebuilt body are distinct objects, so a POST of the wrong body shows.
function fakeIo(opts: { evidence?: () => ResendEvidence | null | Promise<ResendEvidence | null> } = {}) {
	const statusAnswers: Array<StatusRead | 'throw'> = []
	const postAnswers: OfferReply[] = []
	const posted: Body[] = []
	const counts = { status: 0, rebuild: 0, evidence: 0 }
	const rebuilt: Body = { requestId: 'req-rebuilt', rows: ['row-1'] }
	const io: SignerProbeIo<Body> = {
		status: async () => {
			counts.status += 1
			const next = statusAnswers.shift() ?? { category: 'resend' as const }
			if (next === 'throw') throw new Error('signer read timed out')
			return next
		},
		readiness: async (): Promise<ClLaneReadinessRead> => ({ kind: 'unavailable', reason: 'not used' }),
		original: () => ORIGINAL,
		rebuild: () => {
			counts.rebuild += 1
			return rebuilt
		},
		postBody: async (body) => {
			posted.push(body)
			return postAnswers.shift() ?? { category: 'accepted', code: null, reason: null }
		},
		resendEvidence: async (ticket, fault, read) => {
			counts.evidence += 1
			return opts.evidence ? opts.evidence() : null
		},
	}
	return { io, statusAnswers, postAnswers, posted, counts }
}

// The real driver over the probes built from the io. Only the physical edges are fake.
function harness(io: SignerProbeIo<Body>, permitted: () => boolean = () => true) {
	let now = START_MS
	const probes = createSignerProbes(io)
	const postResults: ProbeResult[] = []
	const deps: DriverDeps = {
		nowMs: () => now,
		enterStandby: async () => undefined,
		dropUnsent: () => undefined,
		read: probes.read,
		post: async (ticket, fault, signal) => {
			const result = await probes.post(ticket, fault, signal)
			postResults.push(result)
			return result
		},
		permitted,
		alert: () => undefined,
		probeTimeoutMs: 5_000,
	}
	return {
		driver: createSignerStandbyDriver(deps),
		postResults,
		setNow(value: number) {
			now = value
		},
	}
}

async function settle(): Promise<void> {
	for (let round = 0; round < 20; round += 1) {
		await new Promise<void>((resolve) => setImmediate(resolve))
	}
}

// Raises a fault, then runs one probe pass one minute later, as the periodic tick does.
async function raiseAndProbe(h: ReturnType<typeof harness>, fault: Fault): Promise<void> {
	await h.driver.send({ type: 'fault', fault })
	await settle()
	h.setNow(START_MS + 60_000)
	await h.driver.tick()
	await settle()
}

// Runs one more probe pass, at a later time, so the probe spacing is passed.
async function probeAgain(h: ReturnType<typeof harness>, minutes: number): Promise<void> {
	h.setNow(START_MS + minutes * 60_000)
	await h.driver.tick()
	await settle()
}

// ---- positives: every fact proven ----

test('positive: a bare no-record resends the original body once when every article 31 fact is proven (intake, keyed)', async () => {
	const fake = fakeIo({ evidence: () => PROVEN })
	fake.statusAnswers.push({ category: 'resend' })
	const h = harness(fake.io)
	const before = JSON.stringify(ORIGINAL)
	await raiseAndProbe(h, INTAKE_FAULT)

	assert.equal(fake.posted.length, 1, 'exactly one POST for the ticket')
	assert.equal(fake.posted[0], ORIGINAL, 'the POST carries the original body, by identity')
	assert.equal(JSON.stringify(fake.posted[0]), before, 'the POST body is byte-for-byte the original')
	assert.equal(fake.counts.rebuild, 0, 'no rebuilt body is built')
	assert.deepEqual(h.postResults, ['accepted'], 'the accepted answer finishes the probe')
	assert.equal(h.driver.current().obligations.length, 0, 'the intake fault clears')
})

test('positive: a proven resend may POST the original body once for a payment hook', async () => {
	const fake = fakeIo({ evidence: () => PROVEN })
	fake.statusAnswers.push({ category: 'resend' })
	const h = harness(fake.io)
	await raiseAndProbe(h, HOOK_FAULT)

	assert.equal(fake.posted.length, 1, 'exactly one POST for the hook ticket')
	assert.equal(fake.posted[0], ORIGINAL, 'the POST carries the original body, by identity')
})

test('positive: a proven resend on a status ticket clears the fault and sends no POST (the engine resends under its own key)', async () => {
	const fake = fakeIo({ evidence: () => PROVEN })
	fake.statusAnswers.push({ category: 'resend' })
	const h = harness(fake.io)
	await raiseAndProbe(h, STATUS_KEYED)

	assert.equal(fake.posted.length, 0, 'a status ticket never POSTs')
	assert.equal(h.driver.current().obligations.length, 0, 'the proven resend clears the status fault')
})

// ---- bare no-record: the facts are not enough on their own ----

test('negative: a bare no-record with no evidence provider never resends (intake, keyed)', async () => {
	const fake = fakeIo()
	fake.statusAnswers.push({ category: 'resend' })
	const h = harness(fake.io)
	await raiseAndProbe(h, INTAKE_FAULT)

	assert.equal(fake.posted.length, 0, 'no POST without the article 31 facts')
	assert.equal(h.driver.current().obligations.length, 1, 'the fault stays')
	assert.deepEqual(h.postResults, [], 'no POST result exists')
})

test('negative: a bare no-record on a status ticket with no evidence keeps the fault', async () => {
	const fake = fakeIo()
	fake.statusAnswers.push({ category: 'resend' })
	const h = harness(fake.io)
	await raiseAndProbe(h, STATUS_KEYED)

	assert.equal(h.driver.current().obligations.length, 1, 'the status fault is not cleared by a bare no-record')
	assert.equal(fake.posted.length, 0)
})

// ---- the three named controls: each must hold with no POST ----

test('negative control 1: a no-record after an acceptance receipt or signature (late success not excluded) never resends', async () => {
	const fake = fakeIo({ evidence: () => ({ ...PROVEN, lateSuccessExcluded: false }) })
	fake.statusAnswers.push({ category: 'resend' })
	const h = harness(fake.io)
	await raiseAndProbe(h, INTAKE_FAULT)

	assert.equal(fake.posted.length, 0, 'a possible late success forbids the resend')
	assert.equal(h.driver.current().obligations.length, 1, 'the fault stays; only the original is queried')
})

test('negative control 2: a no-record after a timeout or a broken connection (prior result unknown) never resends', async () => {
	const fake = fakeIo({ evidence: () => ({ ...PROVEN, priorResultKnown: false }) })
	fake.statusAnswers.push({ category: 'resend' })
	const h = harness(fake.io)
	await raiseAndProbe(h, INTAKE_FAULT)

	assert.equal(fake.posted.length, 0, 'an unknown prior result forbids the resend')
	assert.equal(h.driver.current().obligations.length, 1, 'the fault stays')
})

test('negative control 3: a no-record with a gap or a rollback in the history never resends', async () => {
	const fake = fakeIo({ evidence: () => ({ ...PROVEN, historyContinuous: false }) })
	fake.statusAnswers.push({ category: 'resend' })
	const h = harness(fake.io)
	await raiseAndProbe(h, INTAKE_FAULT)

	assert.equal(fake.posted.length, 0, 'a broken history forbids the resend')
	assert.equal(h.driver.current().obligations.length, 1, 'the fault stays')
})

// Each remaining fact is needed on its own: missing any one of them holds the resend.
const REMAINING: Array<[string, Partial<ResendEvidence>]> = [
	['row not confirmed unpaid line by line', { rowsUnpaidLineByLine: false }],
	['an in-flight entry for the key', { noInFlight: false }],
	['no side effect and no trusted failure proof', { noSideEffectOrTrustedFailure: false }],
]
for (const [label, patch] of REMAINING) {
	test(`negative: a no-record with ${label} never resends`, async () => {
		const fake = fakeIo({ evidence: () => ({ ...PROVEN, ...patch }) })
		fake.statusAnswers.push({ category: 'resend' })
		const h = harness(fake.io)
		await raiseAndProbe(h, INTAKE_FAULT)

		assert.equal(fake.posted.length, 0, 'the missing fact holds the resend')
		assert.equal(h.driver.current().obligations.length, 1)
	})
}

test('negative: a malformed evidence object is not proven, even when the flags look true', async () => {
	const malformed = { ...PROVEN, historyContinuous: 'yes' } as unknown as ResendEvidence
	assert.equal(resendPermitted(malformed), false, 'a non-boolean fact is not proven')
	assert.equal(resendPermitted(null), false, 'a missing object is not proven')
	assert.equal(resendPermitted(PROVEN), true, 'all six proven is proven')
})

test('negative: an evidence read that throws is not proven and never resends', async () => {
	const fake = fakeIo({ evidence: () => { throw new Error('ledger unreadable') } })
	fake.statusAnswers.push({ category: 'resend' })
	const h = harness(fake.io)
	await raiseAndProbe(h, INTAKE_FAULT)

	assert.equal(fake.posted.length, 0, 'an unreadable fact is not proven')
	assert.equal(h.driver.current().obligations.length, 1)
})

// ---- transient, unknown, hard reject, STOP ----

test('transient: a storage or scope refusal waits, and the fault clears once the signer reads clean again', async () => {
	const fake = fakeIo()
	fake.statusAnswers.push({ category: 'counted', code: -32603, reason: 'storage' }, { category: 'book' })
	const h = harness(fake.io)
	await raiseAndProbe(h, STATUS_KEYED)
	assert.equal(h.driver.current().obligations.length, 1, 'the transient refusal is held, not made permanent')

	await probeAgain(h, 2)
	assert.equal(h.driver.current().obligations.length, 0, 'the clean read after recovery clears the fault')
	assert.equal(fake.posted.length, 0)
})

test('transient: a signer-side unknown refusal waits and is not treated as a payment record', async () => {
	const fake = fakeIo({ evidence: () => PROVEN })
	fake.statusAnswers.push({ category: 'signer_at_once' }, { category: 'wait' })
	const h = harness(fake.io)
	await raiseAndProbe(h, INTAKE_FAULT)

	assert.equal(fake.posted.length, 0, 'an unknown refusal never POSTs')
	assert.equal(h.driver.current().obligations.length, 1, 'the fault stays')
})

test('hard reject: a lane refusal or a signer-at-once answer never POSTs and keeps the fault', async () => {
	for (const category of ['lane_at_once', 'signer_at_once'] as const) {
		const fake = fakeIo({ evidence: () => PROVEN })
		fake.statusAnswers.push({ category })
		const h = harness(fake.io)
		await raiseAndProbe(h, INTAKE_FAULT)
		assert.equal(fake.posted.length, 0, `${category} never POSTs`)
		assert.equal(h.driver.current().obligations.length, 1, `${category} keeps the fault`)
	}
})

test('unknown outcome: a status read that times out never resends; the next pass reads the original again', async () => {
	const fake = fakeIo({ evidence: () => PROVEN })
	fake.statusAnswers.push('throw', { category: 'wait' })
	const h = harness(fake.io)
	await raiseAndProbe(h, INTAKE_FAULT)

	assert.equal(fake.posted.length, 0, 'a timed-out read is not proof of an unpaid row')
	assert.equal(fake.counts.status, 1, 'one read, which timed out')
	await probeAgain(h, 2)
	assert.equal(fake.counts.status, 2, 'the next pass queries the original again')
	assert.equal(fake.posted.length, 0, 'a later wait answer still does not POST')
})

test('STOP: a stopped signer is never read and never POSTed', async () => {
	const fake = fakeIo({ evidence: () => PROVEN })
	fake.statusAnswers.push({ category: 'resend' })
	let stop = false
	const h = harness(fake.io, () => !stop)
	await h.driver.send({ type: 'fault', fault: INTAKE_FAULT })
	await settle()
	stop = true
	h.setNow(START_MS + 60_000)
	await h.driver.tick()
	await settle()

	assert.equal(fake.counts.status, 0, 'no status read while STOP holds')
	assert.equal(fake.posted.length, 0, 'no POST while STOP holds')
})

test('one POST per ticket: a proven resend POSTs once, the accepted answer clears the fault, and no second POST follows', async () => {
	const fake = fakeIo({ evidence: () => PROVEN })
	fake.statusAnswers.push({ category: 'resend' })
	const h = harness(fake.io)
	await raiseAndProbe(h, INTAKE_FAULT)
	await probeAgain(h, 2)

	assert.equal(fake.posted.length, 1, 'the POST happened once')
	assert.equal(h.driver.current().obligations.length, 0, 'the accepted answer cleared the fault')
	assert.equal(fake.counts.rebuild, 0)
	assert.equal(fake.counts.evidence, 1, 'the facts are asked once per resend read')
})
