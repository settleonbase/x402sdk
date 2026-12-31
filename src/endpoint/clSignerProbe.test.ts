import assert from 'node:assert/strict'
import test from 'node:test'
import type { ClLaneReadiness, ClLaneReadinessRead } from './clLaneReadiness.js'
import type { Fault, ProbeTicket, Target } from './clSignerStandby.js'
import type { OfferReply, StatusRead } from './clSignerReplyMap.js'
import { createSignerStandbyDriver, type DriverDeps, type ProbeResult, type ReadStep } from './clSignerStandbyDriver.js'
import { ClSubmissionPool } from './clSubmissionPool.js'
import { createSignerProbes, probePostResult, type ResendEvidence, type SignerProbeIo } from './clSignerProbe.js'

type Body = Readonly<{ requestId: string; rows: readonly string[] }>

const STATUS_FAULT: Fault = {
	mode: 'statusProbe',
	target: { lane: 'withdraw', key: null },
	reason: 'signer status unreadable',
}
const KEYED: Target = { lane: 'withdraw', key: 'w1' }
const INTAKE_FAULT: Fault = { mode: 'intakeProbe', target: KEYED, reason: 'send failed' }
const LINE_FAULT: Fault = {
	mode: 'lineProofProbe',
	target: { lane: 'withdraw', key: null },
	reason: 'line gate closed',
}
const LINE_TICKET: ProbeTicket = { epoch: 1, attemptId: 1, mode: 'lineProofProbe', lane: 'withdraw', key: null }

const START_MS = 1_000_000

// Every answer category the shared table can produce, with the probe result each one must give. The last row is a
// value the table cannot produce; it must still be held, never returned.
const POST_RESULTS: Array<[string, OfferReply['category'], ProbeResult]> = [
	['accepted', 'accepted', 'accepted'],
	['busy', 'busy', 'busy'],
	['return_rows', 'return_rows', 'returned'],
	['restructure', 'restructure', 'returned'],
	['counted', 'counted', 'wait'],
	['line_evidence', 'line_evidence', 'wait'],
	['gas', 'gas', 'wait'],
	['generation_retry', 'generation_retry', 'wait'],
	['lane_at_once', 'lane_at_once', 'wait'],
	['signer_at_once', 'signer_at_once', 'wait'],
	['wait', 'wait', 'wait'],
	['book', 'book', 'wait'],
	['resend', 'resend', 'wait'],
	['resend_counted', 'resend_counted', 'wait'],
	['skip_alert', 'skip_alert', 'wait'],
	['unknown value', 'zzz' as never, 'wait'],
]

// A readiness answer that says the withdraw lane is ready, with no reason, unless the fields say otherwise.
function ready(fields: Partial<ClLaneReadiness>): ClLaneReadinessRead {
	return { kind: 'ready', readiness: { withdrawReady: true, reasons: [], ...fields } as ClLaneReadiness }
}

// Each readiness read, with the line probe result it must give. A malformed field counts as not clear.
const LINE_READS: Array<[string, ClLaneReadinessRead, ReadStep]> = [
	['withdraw ready, no reason', ready({}), 'line_clear'],
	['withdraw ready, another reason only', ready({ reasons: ['gas'] }), 'line_clear'],
	['withdraw ready, the line is named', ready({ reasons: ['line'] }), 'wait'],
	['withdraw not ready', ready({ withdrawReady: false }), 'wait'],
	['withdraw not ready, the line is named', ready({ withdrawReady: false, reasons: ['line'] }), 'wait'],
	['withdrawReady missing', { kind: 'ready', readiness: { reasons: [] } as unknown as ClLaneReadiness }, 'wait'],
	['withdrawReady not a boolean', ready({ withdrawReady: 'yes' as unknown as boolean }), 'wait'],
	['reasons not a list', ready({ reasons: 42 as unknown as string[] }), 'wait'],
	['unavailable', { kind: 'unavailable', reason: 'timed out' }, 'wait'],
]

const UNAVAILABLE: ClLaneReadinessRead = { kind: 'unavailable', reason: 'signer_socket_not_configured' }

// Every article 31 fact proven. The POST positives below take it; a bare 'no record' without these facts is held by
// clSignerProbeResend.test.ts, which carries the negative controls.
const PROVEN: ResendEvidence = {
	rowsUnpaidLineByLine: true,
	noInFlight: true,
	lateSuccessExcluded: true,
	priorResultKnown: true,
	historyContinuous: true,
	noSideEffectOrTrustedFailure: true,
}

// A fake io: physical requests are answered from queues. The original body and the rebuilt body are distinct
// objects, so a POST of the wrong body is visible by identity.
function fakeIo(original: Body = { requestId: 'req-original', rows: ['row-1'] }) {
	const statusAnswers: StatusRead[] = []
	const postAnswers: OfferReply[] = []
	const readinessAnswers: ClLaneReadinessRead[] = []
	const posted: Body[] = []
	const counts = { rebuild: 0, readiness: 0 }
	const flags = { readinessThrows: false }
	const rebuilt: Body = { requestId: 'req-rebuilt', rows: ['row-1'] }
	const io: SignerProbeIo<Body> = {
		status: async () => statusAnswers.shift() ?? { category: 'resend' },
		readiness: async () => {
			counts.readiness += 1
			if (flags.readinessThrows) throw new Error('signer socket reset')
			return readinessAnswers.shift() ?? UNAVAILABLE
		},
		original: () => original,
		rebuild: () => {
			counts.rebuild += 1
			return rebuilt
		},
		postBody: async (body) => {
			posted.push(body)
			return postAnswers.shift() ?? { category: 'accepted', code: null, reason: null }
		},
		resendEvidence: () => PROVEN,
	}
	return { io, statusAnswers, postAnswers, readinessAnswers, posted, counts, flags }
}

// The real driver, wired to the probes built from the given io. Only the physical edges are fake.
// Every POST result the driver receives is recorded.
function harness(io: SignerProbeIo<Body>) {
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
		permitted: () => true,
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

// Lets the queued work and the entry write run to their end.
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

test('payment POST sends the original body from the real pool, never a rebuilt one', async () => {
	const pool = new ClSubmissionPool<Body>()
	const original: Body = { requestId: 'req-original', rows: ['row-1'] }
	assert.notEqual(pool.enqueue({ lane: 'withdraw', route: 'route-a', rowKeys: ['row-1'], data: original }, START_MS), null)
	const lease = pool.pumpOne(pool.beginRound())
	const draft = lease?.draft
	assert.ok(draft, 'the real pool hands out the enqueued draft')
	assert.equal(draft.data, original)

	const fake = fakeIo(draft.data)
	const h = harness(fake.io)
	await raiseAndProbe(h, INTAKE_FAULT)

	assert.equal(fake.posted.length, 1, 'exactly one POST for the ticket')
	assert.equal(fake.posted[0], original, 'the POST carries the original body, by identity')
	assert.equal(fake.counts.rebuild, 0, 'no rebuilt body is built for the POST')
})

test('accepted payment POST finishes the intake fault through the driver', async () => {
	const fake = fakeIo()
	fake.postAnswers.push({ category: 'accepted', code: null, reason: null })
	const h = harness(fake.io)
	await raiseAndProbe(h, INTAKE_FAULT)

	assert.equal(fake.posted.length, 1)
	assert.equal(h.driver.current().obligations.length, 0, 'accepted clears the intake fault')
	assert.equal(h.driver.current().entry, 'none')
})

test('isolated withdraw POST returns through the driver: this key intake fault ends, no standby, and no later POST for the key', async () => {
	const fake = fakeIo()
	// The signer's fixed isolation refusal, as the classifier hands it to the probe (code -32003, reason isolated, class signer_at_once).
	fake.postAnswers.push({ category: 'signer_at_once', code: -32003, reason: 'isolated' })
	const h = harness(fake.io)
	await raiseAndProbe(h, INTAKE_FAULT)

	assert.equal(fake.posted.length, 1, 'exactly one POST for the key')
	assert.deepEqual(h.postResults, ['returned'], 'an isolated withdraw POST returns, it does not wait')
	assert.equal(h.driver.current().obligations.length, 0, 'the intake fault of this key ends')
	assert.equal(h.driver.current().entry, 'none', 'no lane stands by')

	h.setNow(START_MS + 120_000)
	await h.driver.tick()
	await settle()
	assert.equal(fake.posted.length, 1, 'no later POST for the key after the fault is cleared')
})

test('a POST answer held back as wait leaves the intake fault and the standby in place', async () => {
	const fake = fakeIo()
	fake.postAnswers.push({ category: 'counted', code: -32001, reason: undefined })
	const h = harness(fake.io)
	await raiseAndProbe(h, INTAKE_FAULT)

	assert.equal(fake.posted.length, 1)
	assert.deepEqual(h.postResults, ['wait'], 'a counted answer is held, never returned or line_clear')
	assert.equal(h.driver.current().obligations.length, 1, 'the intake fault stays')
	assert.equal(h.driver.current().entry, 'ready', 'the standby stays')
})

test('status read marked lastFailure is never trusted, even when its category says wait', async () => {
	const fake = fakeIo()
	fake.statusAnswers.push({ category: 'wait', lastFailure: true })
	const h = harness(fake.io)
	await raiseAndProbe(h, STATUS_FAULT)

	assert.equal(h.driver.current().obligations.length, 1, 'the status fault stays after a lastFailure read')
	assert.equal(h.driver.current().entry, 'ready')

	// Same category without lastFailure is trusted, so the fault clears on the next pass.
	fake.statusAnswers.push({ category: 'wait' })
	h.setNow(START_MS + 120_000)
	await h.driver.tick()
	await settle()
	assert.equal(h.driver.current().obligations.length, 0, 'a clean wait read clears the fault')
})

test('busy payment POST answer is recorded as busy for the lane, not as accepted', async () => {
	const fake = fakeIo()
	fake.postAnswers.push({ category: 'busy', code: -32012, reason: null })
	const h = harness(fake.io)
	await raiseAndProbe(h, INTAKE_FAULT)

	assert.equal(fake.posted.length, 1)
	assert.equal(h.driver.current().busy.has('withdraw'), true, 'busy is recorded for the lane')
})

test('each POST answer category maps to its probe result; only a return of rows returns the request', () => {
	for (const [name, category, want] of POST_RESULTS) {
		const reply: OfferReply = { category, code: null, reason: undefined }
		assert.equal(probePostResult(reply), want, name)
	}
})

test('a line proof probe reads the lane readiness; only withdrawReady without a line reason clears it', async () => {
	for (const [name, read, want] of LINE_READS) {
		const fake = fakeIo()
		fake.readinessAnswers.push(read)
		const probes = createSignerProbes(fake.io)
		assert.equal(await probes.read(LINE_TICKET, LINE_FAULT, new AbortController().signal), want, name)
		assert.equal(fake.counts.readiness, 1, `${name}: the readiness is read once`)
	}
})

test('a line proof probe whose readiness read throws is held at wait', async () => {
	const fake = fakeIo()
	fake.flags.readinessThrows = true
	const probes = createSignerProbes(fake.io)
	assert.equal(await probes.read(LINE_TICKET, LINE_FAULT, new AbortController().signal), 'wait')
})

test('a status answer alone never clears a line proof probe', async () => {
	for (const category of ['wait', 'book'] as const) {
		const fake = fakeIo()
		fake.statusAnswers.push({ category })
		const probes = createSignerProbes(fake.io)
		assert.equal(await probes.read(LINE_TICKET, LINE_FAULT, new AbortController().signal), 'wait', category)
	}
})

test('a line proof fault clears in the driver only when a later readiness read says so', async () => {
	const fake = fakeIo()
	const h = harness(fake.io)
	await raiseAndProbe(h, LINE_FAULT)
	assert.equal(h.driver.current().obligations.length, 1, 'an unavailable readiness read keeps the line fault')

	fake.readinessAnswers.push(ready({}))
	h.setNow(START_MS + 120_000)
	await h.driver.tick()
	await settle()
	assert.equal(h.driver.current().obligations.length, 0, 'a clean readiness read clears the line fault')
	assert.equal(h.driver.current().entry, 'none')
})

const INTAKE_LANE_TICKET: ProbeTicket = { epoch: 1, attemptId: 1, mode: 'intakeProbe', lane: 'withdraw', key: null }
const INTAKE_LANE_FAULT: Fault = { mode: 'intakeProbe', target: { lane: 'withdraw', key: null }, reason: 'lane refused' }

test('a keyless intake probe reads the lane readiness, never the status: a readable lane that accepts it is trusted, anything else waits', async () => {
	const fake = fakeIo()
	fake.statusAnswers.push({ category: 'counted' })
	const probes = createSignerProbes(fake.io)
	const signal = new AbortController().signal
	fake.readinessAnswers.push(ready({}))
	assert.equal(await probes.read(INTAKE_LANE_TICKET, INTAKE_LANE_FAULT, signal), 'trusted_ready', 'a ready lane is trusted')
	fake.readinessAnswers.push(ready({ withdrawReady: false }))
	assert.equal(await probes.read(INTAKE_LANE_TICKET, INTAKE_LANE_FAULT, signal), 'wait', 'a lane that is not ready waits')
	fake.readinessAnswers.push(ready({ reasons: ['line'] }))
	assert.equal(await probes.read(INTAKE_LANE_TICKET, INTAKE_LANE_FAULT, signal), 'wait', 'a named line waits')
	assert.equal(fake.counts.readiness, 3, 'each keyless probe reads the readiness once')
	assert.equal(fake.statusAnswers.length, 1, 'the status read is never asked for a keyless intake probe')
})
