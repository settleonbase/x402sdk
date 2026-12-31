// S62-D: a resend is acted on only when io.resendProven answers the boolean true (clSignerProbe.ts). A false, a non-boolean value,
// a missing hook or a throw keeps the fault and the standby: the probe answers 'wait' and no POST leaves. The hook is asked only when the
// status read is 'resend' and carries no lastFailure.
import assert from 'node:assert/strict'
import test from 'node:test'
import type { ClLaneReadinessRead } from './clLaneReadiness.js'
import type { Fault, ProbeTicket, Target } from './clSignerStandby.js'
import type { OfferReply, StatusRead } from './clSignerReplyMap.js'
import { createSignerStandbyDriver, type DriverDeps, type ProbeResult } from './clSignerStandbyDriver.js'
import { createSignerProbes, isPostFault, settlementProbeStatus, type SignerProbeIo } from './clSignerProbe.js'
import type { ClPaymentProof } from './vdrPayoutSigner.js'

type Body = Readonly<{ requestId: string; rows: readonly string[] }>
// One status answer: a classified read, a settlement proof (mapped by settlementProbeStatus), or a read that throws.
type Step = StatusRead | { proof: ClPaymentProof } | 'throw'
// One POST answer: a classified answer, or a POST that is lost before its answer (it throws).
type PostStep = OfferReply | 'lost'
type Hook = NonNullable<SignerProbeIo<Body>['resendProven']>

const KEYED: Target = { lane: 'withdraw', key: 'w1' }
const SETTLEMENT: Target = { lane: 'settlement', key: 'p1' }
const INTAKE_FAULT: Fault = { mode: 'intakeProbe', target: KEYED, reason: 'send failed' }
const HOOK_FAULT: Fault = { mode: 'paymentHook', target: KEYED, reason: 'hook' }
const STATUS_KEYED: Fault = { mode: 'statusProbe', target: KEYED, reason: 'signer status unreadable' }
const SETTLEMENT_FAULT: Fault = { mode: 'intakeProbe', target: SETTLEMENT, reason: 'send failed' }
const PAYMENT_TICKET: ProbeTicket = { epoch: 1, attemptId: 1, mode: 'intakeProbe', lane: 'withdraw', key: 'w1' }
const STATUS_TICKET: ProbeTicket = { epoch: 1, attemptId: 1, mode: 'statusProbe', lane: 'withdraw', key: 'w1' }
const SETTLEMENT_TICKET: ProbeTicket = { epoch: 1, attemptId: 1, mode: 'intakeProbe', lane: 'settlement', key: 'p1' }
const START_MS = 1_000_000

const ORIGINAL: Body = { requestId: 'req-original', rows: ['row-1'] }
const HASH = '0x' + 'ab'.repeat(32)
const SELECTOR = '0x' + '11'.repeat(4)

// A settlement proof with every field set to its empty value. The trusted empty proof is this one with no change.
function proof(fields: Partial<ClPaymentProof> = {}): ClPaymentProof {
	return { status: 'UNKNOWN', settlementSelector: SELECTOR, rows: [], failures: [], cancelledFailures: [], gasLimitRefusals: [], ...fields }
}

function signal(): AbortSignal {
	return new AbortController().signal
}

// Physical requests are answered from queues. The original body and a rebuilt body are distinct objects, so a POST of the wrong body shows.
// `posted` holds every body that left, including a lost one. The resendProven hook is present only when a hook is given.
function fakeIo(opts: { steps?: Step[]; posts?: PostStep[]; resendProven?: Hook } = {}) {
	const steps: Step[] = [...(opts.steps ?? [])]
	const posts: PostStep[] = [...(opts.posts ?? [])]
	const posted: Body[] = []
	const counts = { status: 0, rebuild: 0, resendProven: 0 }
	const rebuilt: Body = { requestId: 'req-rebuilt', rows: ['row-1'] }
	const io: SignerProbeIo<Body> = {
		status: async (_ticket, fault) => {
			counts.status += 1
			const step: Step = steps.shift() ?? { category: 'wait' }
			if (step === 'throw') throw new Error('signer read timed out')
			if ('proof' in step) return settlementProbeStatus(step.proof, isPostFault(fault))
			return step
		},
		readiness: async (): Promise<ClLaneReadinessRead> => ({ kind: 'unavailable', reason: 'not used' }),
		original: () => ORIGINAL,
		rebuild: () => {
			counts.rebuild += 1
			return rebuilt
		},
		postBody: async (body) => {
			posted.push(body)
			const step: PostStep = posts.shift() ?? { category: 'accepted', code: null, reason: undefined }
			if (step === 'lost') throw new Error('connection reset before the answer')
			return step
		},
	}
	if (opts.resendProven) {
		const hook = opts.resendProven
		io.resendProven = (ticket, fault, read) => {
			counts.resendProven += 1
			return hook(ticket, fault, read)
		}
	}
	return { io, posted, counts }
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
		post: async (ticket, fault, sig) => {
			const result = await probes.post(ticket, fault, sig)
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

// ---- driver level: the resend through the real standby driver ----

test('resendProven true: an intake payment probe POSTs the original body once, by identity, and the accepted answer clears the fault', async () => {
	const fake = fakeIo({ steps: [{ category: 'resend' }], resendProven: () => true })
	const h = harness(fake.io)
	const before = JSON.stringify(ORIGINAL)
	await raiseAndProbe(h, INTAKE_FAULT)

	assert.equal(fake.posted.length, 1, 'exactly one POST for the ticket')
	assert.equal(fake.posted[0], ORIGINAL, 'the POST carries the original body, by identity')
	assert.equal(JSON.stringify(fake.posted[0]), before, 'the POST body is byte-for-byte the original')
	assert.equal(fake.counts.rebuild, 0, 'no rebuilt body is built')
	assert.equal(fake.counts.resendProven, 1, 'the hook is asked once for the resend read')
	assert.deepEqual(h.postResults, ['accepted'], 'the accepted answer finishes the probe')
	assert.equal(h.driver.current().obligations.length, 0, 'the intake fault clears')
})

test('resendProven true: a payment hook probe POSTs the original body once, by identity', async () => {
	const fake = fakeIo({ steps: [{ category: 'resend' }], resendProven: () => true })
	const h = harness(fake.io)
	await raiseAndProbe(h, HOOK_FAULT)

	assert.equal(fake.posted.length, 1, 'exactly one POST for the hook ticket')
	assert.equal(fake.posted[0], ORIGINAL, 'the POST carries the original body, by identity')
})

test('resendProven true on a status ticket: the fault clears and no POST leaves (the withdraw engine resends under its own key)', async () => {
	const fake = fakeIo({ steps: [{ category: 'resend' }], resendProven: () => true })
	const h = harness(fake.io)
	await raiseAndProbe(h, STATUS_KEYED)

	assert.equal(fake.posted.length, 0, 'a status ticket never POSTs')
	assert.equal(fake.counts.resendProven, 1, 'the hook is asked for the status resend')
	assert.equal(h.driver.current().obligations.length, 0, 'the proven resend clears the status fault')
})

test('no resendProven hook: a status resend on a payment ticket keeps the fault and sends no POST', async () => {
	const fake = fakeIo({ steps: [{ category: 'resend' }] })
	const h = harness(fake.io)
	await raiseAndProbe(h, INTAKE_FAULT)

	assert.equal(fake.posted.length, 0, 'no POST without a proven resend')
	assert.equal(h.driver.current().obligations.length, 1, 'the fault stays')
	assert.deepEqual(h.postResults, [], 'no POST result exists')
})

test('no resendProven hook: a status resend on a status ticket keeps the fault', async () => {
	const fake = fakeIo({ steps: [{ category: 'resend' }] })
	const h = harness(fake.io)
	await raiseAndProbe(h, STATUS_KEYED)

	assert.equal(h.driver.current().obligations.length, 1, 'the status fault is not cleared without a proven resend')
	assert.equal(fake.posted.length, 0)
})

test('transient: a storage refusal waits, and the fault clears once the signer reads clean again', async () => {
	const fake = fakeIo({ steps: [{ category: 'counted', code: -32603, reason: 'storage' }, { category: 'book' }] })
	const h = harness(fake.io)
	await raiseAndProbe(h, STATUS_KEYED)
	assert.equal(h.driver.current().obligations.length, 1, 'the transient refusal is held, not made permanent')

	await probeAgain(h, 2)
	assert.equal(h.driver.current().obligations.length, 0, 'the clean read after recovery clears the fault')
	assert.equal(fake.posted.length, 0)
})

test('transient: a signer-side unknown refusal waits and is not treated as a payment record, even with resendProven true', async () => {
	const fake = fakeIo({ steps: [{ category: 'signer_at_once' }, { category: 'wait' }], resendProven: () => true })
	const h = harness(fake.io)
	await raiseAndProbe(h, INTAKE_FAULT)

	assert.equal(fake.posted.length, 0, 'an unknown refusal never POSTs')
	assert.equal(h.driver.current().obligations.length, 1, 'the fault stays')
})

for (const category of ['lane_at_once', 'signer_at_once'] as const) {
	test(`hard reject: a ${category} answer never POSTs and keeps the fault, even with resendProven true`, async () => {
		const fake = fakeIo({ steps: [{ category }], resendProven: () => true })
		const h = harness(fake.io)
		await raiseAndProbe(h, INTAKE_FAULT)
		assert.equal(fake.posted.length, 0, `${category} never POSTs`)
		assert.equal(h.driver.current().obligations.length, 1, `${category} keeps the fault`)
	})
}

test('unknown outcome: a status read that throws never resends; the next pass reads the original again', async () => {
	const fake = fakeIo({ steps: ['throw', { category: 'wait' }], resendProven: () => true })
	const h = harness(fake.io)
	await raiseAndProbe(h, INTAKE_FAULT)

	assert.equal(fake.posted.length, 0, 'a timed-out read is not proof of an unpaid row')
	assert.equal(fake.counts.status, 1, 'one read, which timed out')
	await probeAgain(h, 2)
	assert.equal(fake.counts.status, 2, 'the next pass queries the original again')
	assert.equal(fake.posted.length, 0, 'a later wait answer still does not POST')
})

test('STOP: a stopped signer is never read and never POSTed, even with resendProven true', async () => {
	const fake = fakeIo({ steps: [{ category: 'resend' }], resendProven: () => true })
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
	const fake = fakeIo({ steps: [{ category: 'resend' }], resendProven: () => true })
	const h = harness(fake.io)
	await raiseAndProbe(h, INTAKE_FAULT)
	await probeAgain(h, 2)

	assert.equal(fake.posted.length, 1, 'the POST happened once')
	assert.equal(h.driver.current().obligations.length, 0, 'the accepted answer cleared the fault')
	assert.equal(fake.counts.rebuild, 0)
	assert.equal(fake.counts.resendProven, 1, 'the hook is asked once per resend read')
})

// ---- probe level: the read and the POST of one ticket, without the driver ----

test('settlement payment ticket, resendProven true: a trusted empty proof reads continue, then post sends the original body once and accepted maps to accepted', async () => {
	const fake = fakeIo({ steps: [{ proof: proof() }], resendProven: () => true })
	const probes = createSignerProbes(fake.io)

	assert.equal(await probes.read(SETTLEMENT_TICKET, SETTLEMENT_FAULT, signal()), 'continue', 'the trusted empty proof is proven')
	assert.equal(fake.counts.resendProven, 1, 'the hook is asked once for the resend')
	assert.equal(fake.posted.length, 0, 'the read itself sends no POST')

	assert.equal(await probes.post(SETTLEMENT_TICKET, SETTLEMENT_FAULT, signal()), 'accepted', 'the accepted answer maps to accepted')
	assert.equal(fake.posted.length, 1, 'exactly one POST')
	assert.equal(fake.posted[0], ORIGINAL, 'the POST carries io.original(ticket), by identity')
	assert.equal(fake.counts.rebuild, 0, 'io.rebuild is never called')
})

test('withdraw payment ticket, resendProven true: a status resend reads continue, then post sends the original body once', async () => {
	const fake = fakeIo({ steps: [{ category: 'resend' }], resendProven: () => true })
	const probes = createSignerProbes(fake.io)

	assert.equal(await probes.read(PAYMENT_TICKET, INTAKE_FAULT, signal()), 'continue')
	assert.equal(await probes.post(PAYMENT_TICKET, INTAKE_FAULT, signal()), 'accepted')
	assert.equal(fake.posted.length, 1, 'exactly one POST of the withdraw ticket')
	assert.equal(fake.posted[0], ORIGINAL, 'the POST carries the original body, by identity')
	assert.equal(fake.counts.rebuild, 0)
})

test('withdraw status ticket, resendProven true: a trusted empty proof reads trusted_ready and sends no POST', async () => {
	const fake = fakeIo({ steps: [{ proof: proof() }], resendProven: () => true })
	const probes = createSignerProbes(fake.io)

	assert.equal(await probes.read(STATUS_TICKET, STATUS_KEYED, signal()), 'trusted_ready', 'a proven status resend is cleared')
	assert.equal(fake.counts.resendProven, 1)
	assert.equal(fake.posted.length, 0, 'a status ticket never POSTs')
})

const NOT_PROVEN: Array<[string, Hook]> = [
	['false', () => false],
	['undefined', () => undefined as unknown as boolean],
	['the string yes', () => 'yes' as unknown as boolean],
	['the number 1', () => 1 as unknown as boolean],
	['a throw', () => {
		throw new Error('ledger unreadable')
	}],
]
for (const [label, hook] of NOT_PROVEN) {
	test(`resendProven returns ${label}: a trusted empty proof reads wait and no POST happens`, async () => {
		const fake = fakeIo({ steps: [{ proof: proof() }], resendProven: hook })
		const probes = createSignerProbes(fake.io)

		assert.equal(await probes.read(SETTLEMENT_TICKET, SETTLEMENT_FAULT, signal()), 'wait', 'only a boolean true lets the resend go on')
		assert.equal(fake.counts.resendProven, 1, 'the hook was asked')
		assert.equal(fake.posted.length, 0, 'no POST happens')
	})
}

test('no resendProven hook at all: a trusted empty proof reads wait and no POST happens', async () => {
	const fake = fakeIo({ steps: [{ proof: proof() }] })
	const probes = createSignerProbes(fake.io)

	assert.equal(await probes.read(SETTLEMENT_TICKET, SETTLEMENT_FAULT, signal()), 'wait')
	assert.equal(fake.posted.length, 0, 'no POST happens')
})

// The hook is asked only for a status of 'resend'. Each other category keeps its own step, and the hook is never called for it.
const NOT_RESEND_STATUSES: Array<[string, StatusRead, string]> = [
	['wait', { category: 'wait' }, 'wait'],
	['book', { category: 'book' }, 'wait'],
	['counted', { category: 'counted', code: -32603, reason: 'storage' }, 'wait'],
	['signer_at_once', { category: 'signer_at_once' }, 'wait'],
	['busy', { category: 'busy' }, 'busy'],
	['accepted', { category: 'accepted' }, 'accepted'],
]
for (const [label, status, want] of NOT_RESEND_STATUSES) {
	test(`resendProven is not asked when the status is ${label}: the read gives ${want} and no hook call`, async () => {
		const fake = fakeIo({ steps: [status], resendProven: () => true })
		const probes = createSignerProbes(fake.io)

		assert.equal(await probes.read(SETTLEMENT_TICKET, SETTLEMENT_FAULT, signal()), want, label)
		assert.equal(fake.counts.resendProven, 0, 'the hook is never asked')
	})
}

test('resendProven is not asked when a status read is marked lastFailure, even with category resend', async () => {
	const fake = fakeIo({ steps: [{ category: 'resend', lastFailure: true }], resendProven: () => true })
	const probes = createSignerProbes(fake.io)

	assert.equal(await probes.read(SETTLEMENT_TICKET, SETTLEMENT_FAULT, signal()), 'wait', 'a lastFailure read is never trusted')
	assert.equal(fake.counts.resendProven, 0, 'the hook is never asked')
	assert.equal(fake.posted.length, 0)
})

test('resendProven is not asked when a proof has lastFailure: the read waits and no POST happens, even with resendProven true', async () => {
	const fake = fakeIo({
		steps: [{ proof: proof({ lastFailure: { reason: 'signer fault', at: 1 } }) }],
		resendProven: () => true,
	})
	const probes = createSignerProbes(fake.io)

	assert.equal(await probes.read(SETTLEMENT_TICKET, SETTLEMENT_FAULT, signal()), 'wait')
	assert.equal(fake.counts.resendProven, 0, 'the hook is never asked')
	assert.equal(fake.posted.length, 0, 'no POST happens')
})

test('settlement post probe: a lost first POST, then a trusted empty proof with resendProven true sends exactly one resend POST of the original body, then accepted', async () => {
	const fake = fakeIo({ steps: [{ proof: proof() }, { proof: proof() }], posts: ['lost'], resendProven: () => true })
	const probes = createSignerProbes(fake.io)

	assert.equal(await probes.read(SETTLEMENT_TICKET, SETTLEMENT_FAULT, signal()), 'continue', 'the first proof is proven')
	await assert.rejects(probes.post(SETTLEMENT_TICKET, SETTLEMENT_FAULT, signal()), /connection reset/, 'the first POST is lost before its answer')
	assert.equal(fake.posted.length, 1, 'the lost POST left once')

	const before = fake.posted.length
	assert.equal(await probes.read(SETTLEMENT_TICKET, SETTLEMENT_FAULT, signal()), 'continue', 'the later proof is proven again')
	assert.equal(await probes.post(SETTLEMENT_TICKET, SETTLEMENT_FAULT, signal()), 'accepted', 'the resend answer maps to accepted')
	assert.equal(fake.posted.length - before, 1, 'exactly one resend POST')
	assert.equal(fake.posted[fake.posted.length - 1], ORIGINAL, 'the resend POST carries the original body, by identity')
	assert.equal(fake.counts.rebuild, 0, 'io.rebuild is never called')
	assert.equal(fake.counts.resendProven, 2, 'the hook was asked for each resend read')
})

// A post probe whose proof already shows the payment is accepted at once. It never POSTs and never asks for a resend.
const ACCEPTED_PROOFS: Array<[string, ClPaymentProof]> = [
	['PENDING', proof({ status: 'PENDING', rows: [{ eventKey: 'e1', status: 'PENDING' }] })],
	['HELD', proof({ status: 'HELD', rows: [{ eventKey: 'e1', status: 'HELD', txHash: HASH, reason: 'reverted' }] })],
	['SETTLED', proof({ status: 'SETTLED', rows: [{ eventKey: 'e1', status: 'PAID', txHash: HASH }] })],
]
for (const [label, p] of ACCEPTED_PROOFS) {
	test(`settlement post probe: a ${label} proof reads accepted with zero POSTs and no resend hook call`, async () => {
		const fake = fakeIo({ steps: [{ proof: p }], resendProven: () => true })
		const probes = createSignerProbes(fake.io)

		assert.equal(await probes.read(SETTLEMENT_TICKET, SETTLEMENT_FAULT, signal()), 'accepted')
		assert.equal(fake.posted.length, 0, 'zero POSTs')
		assert.equal(fake.counts.resendProven, 0, 'the hook is never asked')
	})
}

test('settlement post probe: an UNKNOWN_UNTRUSTED proof reads wait with zero POSTs and no resend hook call', async () => {
	const fake = fakeIo({ steps: [{ proof: proof({ status: 'UNKNOWN_UNTRUSTED' }) }], resendProven: () => true })
	const probes = createSignerProbes(fake.io)

	assert.equal(await probes.read(SETTLEMENT_TICKET, SETTLEMENT_FAULT, signal()), 'wait')
	assert.equal(fake.posted.length, 0, 'zero POSTs')
	assert.equal(fake.counts.resendProven, 0, 'the hook is never asked')
})

test('settlement post probe: a proof with lastFailure reads wait with zero POSTs, even with resendProven true', async () => {
	const fake = fakeIo({ steps: [{ proof: proof({ lastFailure: { reason: 'signer fault', at: 1 } }) }], resendProven: () => true })
	const probes = createSignerProbes(fake.io)

	assert.equal(await probes.read(SETTLEMENT_TICKET, SETTLEMENT_FAULT, signal()), 'wait')
	assert.equal(fake.posted.length, 0, 'zero POSTs')
	assert.equal(fake.counts.resendProven, 0, 'the hook is never asked')
})

// An UNKNOWN proof with any terminal failure or gas-limit refusal is not the trusted empty proof: it is not a resend.
const NOT_TRUSTED_EMPTY: Array<[string, Partial<ClPaymentProof>]> = [
	['failures list', { failures: [HASH] }],
	['cancelledFailures list', { cancelledFailures: [HASH] }],
	['gasLimitRefusals list', { gasLimitRefusals: [{ code: -32003, reason: 'gas_limit_exceeded', eventKeys: ['e1'] }] }],
]
for (const [label, fields] of NOT_TRUSTED_EMPTY) {
	test(`settlement post probe: an UNKNOWN proof with a non-empty ${label} is not resend: wait, zero POSTs`, async () => {
		const fake = fakeIo({ steps: [{ proof: proof(fields) }], resendProven: () => true })
		const probes = createSignerProbes(fake.io)

		assert.equal(await probes.read(SETTLEMENT_TICKET, SETTLEMENT_FAULT, signal()), 'wait')
		assert.equal(fake.posted.length, 0, 'zero POSTs')
		assert.equal(fake.counts.resendProven, 0, 'the hook is never asked, since the proof is not a resend')
	})
}

test('probe level: a throwing status read rejects and never POSTs (the driver turns the rejection into wait)', async () => {
	const fake = fakeIo({ steps: ['throw'], resendProven: () => true })
	const probes = createSignerProbes(fake.io)

	await assert.rejects(probes.read(SETTLEMENT_TICKET, SETTLEMENT_FAULT, signal()), /signer read timed out/)
	assert.equal(fake.posted.length, 0, 'zero POSTs')
	assert.equal(fake.counts.resendProven, 0, 'the hook is never asked')
})
