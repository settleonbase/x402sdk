import assert from 'node:assert/strict'
import test from 'node:test'
import { initialStandby, reduceStandby, type StandbyState, type Target } from './clSignerStandby.js'
import { signerFaultStandby, type SignerEvent } from './clSignerStandbyDriver.js'
import { readinessEvents } from './clSignerReplyMap.js'
import { settlementRecoveryPlan } from './clSettlementRecover.js'
import {
	isProofTransportFailure,
	offerReplyEvent,
	proofFailureEvents,
	proofReadEvents,
	retainedProofFailureEvents,
	retainedReadCategory,
	type OfferReply,
} from './clSignerReplyMap.js'
import { ClPaymentProofStructureError, ClSignerReplyError, classifySignerError, type ClPaymentProof } from './vdrPayoutSigner.js'

// S53-A r2. A retained settlement intent's proof read that failed with no signer answer (transport) is observation only.
// Structure, parse, the signer's own answer, a successful read with a fault signal, and the send-path reads keep their standby.

const RETAINED: Target = { lane: 'settlement', key: 'vdr-settle:0x' + 'a'.repeat(64) }
const SECOND_MS = 1_000
const MINUTE_MS = 60_000

/** Feeds events to the reducer in order, each at its own instant; returns the final state and the action types. */
function feed(steps: Array<{ at: number; events: readonly SignerEvent[] }>): { state: StandbyState; actions: string[] } {
	let state = initialStandby()
	const actions: string[] = []
	for (const step of steps) {
		for (const event of step.events) {
			const reduced = reduceStandby(state, event, step.at)
			state = reduced.state
			for (const action of reduced.actions) actions.push(action.type)
		}
	}
	return { state, actions }
}

function timeoutError(): Error {
	return new Error('CL job RPC timed out')
}

function socketError(): Error & { code: string } {
	return Object.assign(new Error('connect ECONNREFUSED /tmp/cl.sock'), { code: 'ECONNREFUSED' })
}

function signerError(code: number, data?: unknown): ClSignerReplyError {
	return new ClSignerReplyError(classifySignerError(code, 'signer message', data, false))
}

const THREE_SPACED = [0, 10 * SECOND_MS, 20 * SECOND_MS]

test('transport failures with no signer answer, read every minute, never enter standby (timeout)', () => {
	const steps = Array.from({ length: 6 }, (_, index) => ({ at: index * MINUTE_MS, events: retainedProofFailureEvents(RETAINED, timeoutError()) }))
	const { state, actions } = feed(steps)
	assert.equal(state.entry, 'none')
	assert.equal(state.obligations.length, 0)
	assert.deepEqual(actions, [])
})

test('transport failures with no signer answer, socket error code, never enter standby', () => {
	const steps = Array.from({ length: 6 }, (_, index) => ({ at: index * MINUTE_MS, events: retainedProofFailureEvents(RETAINED, socketError()) }))
	assert.equal(feed(steps).state.entry, 'none')
	assert.equal(isProofTransportFailure(socketError()), true)
	assert.equal(isProofTransportFailure(new Error('incomplete CL job response')), true)
})

test('structural proof failure keeps standby at once (not transport)', () => {
	const events = retainedProofFailureEvents(RETAINED, new ClPaymentProofStructureError('version_mismatch'))
	assert.deepEqual(events.map((event) => event.type), ['fault'])
	assert.equal(feed([{ at: 0, events }]).state.entry, 'pending')
})

test('protocol parse failure (plain error, signer answered) keeps standby after three in a row', () => {
	const parse = new Error('invalid CL payment proof')
	assert.equal(isProofTransportFailure(parse), false)
	const steps = THREE_SPACED.map((at) => ({ at, events: retainedProofFailureEvents(RETAINED, parse) }))
	assert.equal(feed(steps).state.entry, 'pending')
})

test('the signer own error answer keeps standby (INTERNAL counted code)', () => {
	const steps = THREE_SPACED.map((at) => ({ at, events: retainedProofFailureEvents(RETAINED, signerError(-32603)) }))
	assert.equal(feed(steps).state.entry, 'pending')
})

// S53-A addendum (r3, Peter d85cc9d2): the exact -32603 + reason proof_too_large is no longer standby on a retained read. The full
// proof is in clProofTooLargeR3.test.ts. This line records the change; the reverse cases there keep standby.
test('exact -32603 proof_too_large on a retained read: no standby (addendum), class too_large', () => {
	const error = signerError(-32603, { reason: 'proof_too_large' })
	assert.equal(retainedReadCategory(error), 'too_large')
	const steps = THREE_SPACED.map((at) => ({ at, events: retainedProofFailureEvents(RETAINED, error) }))
	assert.equal(feed(steps).state.entry, 'none')
})

test('a successful read that carries lastFailure is a fault at once (unchanged)', () => {
	const proof = {
		status: 'HELD', settlementSelector: 'guarded', rows: [], failures: [], cancelledFailures: [],
		lastFailure: { reason: 'reverted', at: 1 },
	} as unknown as ClPaymentProof
	assert.equal(feed([{ at: 0, events: proofReadEvents(RETAINED, proof) }]).state.entry, 'pending')
})

test('a successful read UNKNOWN_UNTRUSTED is a fault at once (unchanged)', () => {
	const proof = { status: 'UNKNOWN_UNTRUSTED', rows: [], failures: [], cancelledFailures: [] } as unknown as ClPaymentProof
	assert.equal(feed([{ at: 0, events: proofReadEvents(RETAINED, proof) }]).state.entry, 'pending')
})

test('send-path counted failures three in a row enter standby (real fault, unchanged)', () => {
	const reply: OfferReply = { category: 'counted', code: -32603, reason: undefined }
	const target: Target = { lane: 'settlement', key: 's-send' }
	const steps = THREE_SPACED.map((at) => ({ at, events: [offerReplyEvent(target, reply)].filter((e): e is SignerEvent => e !== null) }))
	assert.equal(feed(steps).state.entry, 'pending')
})

test('pre-send proof read failure (send-path mapping) enters standby after three (unchanged)', () => {
	const steps = THREE_SPACED.map((at) => ({ at, events: proofFailureEvents(RETAINED, timeoutError()) }))
	const { state } = feed(steps)
	assert.equal(state.entry, 'pending')
	assert.equal(state.obligations[0]?.mode, 'statusProbe')
})

test('S52 key: a standby cleared by a successful probe recovers while retained proof reads keep failing', () => {
	// Entry by an intake fault on the lane (keyless), then the probe reads trusted_ready.
	const intake = { mode: 'intakeProbe' as const, target: { lane: 'withdraw' as const, key: null }, reason: 'lane fault' }
	let state = initialStandby()
	let stepActions: string[] = []
	const apply = (event: SignerEvent | { type: 'entryCommitted'; epoch: number } | { type: 'tick'; permitted: boolean } |
		{ type: 'probeStarted'; epoch: number; attemptId: number; fault: typeof intake } |
		{ type: 'probeResult'; epoch: number; attemptId: number; fault: typeof intake; result: 'trusted_ready' }, at: number) => {
		const reduced = reduceStandby(state, event as never, at)
		state = reduced.state
		stepActions = reduced.actions.map((action) => action.type)
		return reduced.actions
	}
	const enter = apply({ type: 'fault', fault: intake }, 0)
	assert.equal(enter[0]?.type, 'enter')
	const epoch = state.epoch
	apply({ type: 'entryCommitted', epoch }, 1)
	assert.equal(signerFaultStandby(state), true)
	// Retained transport failures in between are observation only: no event reaches the reducer.
	for (let index = 0; index < 3; index += 1) {
		const events = retainedProofFailureEvents(RETAINED, timeoutError())
		assert.equal(events.length, 0)
	}
	const tick = apply({ type: 'tick', permitted: true }, 61 * SECOND_MS)
	const probe = tick.find((action) => action.type === 'probe')
	assert.ok(probe && probe.type === 'probe')
	apply({ type: 'probeStarted', epoch: probe.epoch, attemptId: probe.attemptId, fault: intake }, 62 * SECOND_MS)
	apply({ type: 'probeResult', epoch: probe.epoch, attemptId: probe.attemptId, fault: intake, result: 'trusted_ready' }, 63 * SECOND_MS)
	assert.equal(state.entry, 'none')
	assert.equal(signerFaultStandby(state), false)
	assert.ok(stepActions.includes('alert') || state.obligations.length === 0)
})

test('proof with rows still PENDING gives a recovery plan that credits nothing and moves no watermark', () => {
	const proof = {
		status: 'PENDING', settlementSelector: 'guarded', failures: [], cancelledFailures: [], gasLimitRefusals: [],
		rows: [{ eventKey: 'e1', status: 'PENDING' }],
	} as unknown as ClPaymentProof
	const plan = settlementRecoveryPlan(proof, { eventKeys: ['e1'], paidKeys: [], standby: false })
	assert.equal(plan.evidence.length, 0)
	assert.notEqual(plan.kind, 'credit')
})

test('a signer that explicitly reports no record: the recovery plan is wait, with no evidence and no skip', () => {
	const proof = { status: 'UNKNOWN', settlementSelector: 'guarded', rows: [], failures: [], cancelledFailures: [] } as unknown as ClPaymentProof
	const plan = settlementRecoveryPlan(proof, { eventKeys: ['e1'], paidKeys: [], standby: false })
	assert.equal(plan.kind, 'wait')
	assert.equal(plan.evidence.length, 0)
	assert.equal(plan.skips.length, 0)
})

test('a fully paid proof credits its rows (the watermark may move past this block)', () => {
	const proof = {
		status: 'SETTLED', settlementSelector: 'guarded', failures: [], cancelledFailures: [],
		rows: [{ eventKey: 'e1', status: 'PAID', txHash: '0x' + '1'.repeat(64) }],
	} as unknown as ClPaymentProof
	const plan = settlementRecoveryPlan(proof, { eventKeys: ['e1'], paidKeys: [], standby: false })
	assert.equal(plan.kind, 'credit')
	assert.equal(plan.evidence.length, 1)
	assert.equal(plan.complete, true)
})

test('the observation categories are distinct: transport, structure, signer answer, parse', () => {
	assert.equal(retainedReadCategory(timeoutError()), 'transport')
	assert.equal(retainedReadCategory(new ClPaymentProofStructureError('version_mismatch')), 'structure')
	assert.equal(retainedReadCategory(signerError(-32603)), 'signer_answer')
	assert.equal(retainedReadCategory(new Error('invalid CL payment proof')), 'parse_or_other')
})

test('readiness reads that fail to answer stand the lane by after three in a row (real fault, unchanged)', () => {
	const steps = THREE_SPACED.map((at) => ({ at, events: readinessEvents('withdraw', { kind: 'unreadable', reason: 'timeout' }) }))
	assert.equal(feed(steps).state.entry, 'pending')
})

test('a library error with a string code that is not a socket code (BAD_DATA) enters standby after three in a row (r3)', () => {
	const bad = Object.assign(new Error('could not decode result data'), { code: 'BAD_DATA' })
	assert.equal(isProofTransportFailure(bad), false)
	const steps = THREE_SPACED.map((at) => ({ at, events: retainedProofFailureEvents(RETAINED, bad) }))
	assert.equal(feed(steps).state.entry, 'pending')
})

test('a socket reset (ECONNRESET, on the allow-list) is observation only: no standby over six minutes (r3)', () => {
	const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
	assert.equal(isProofTransportFailure(reset), true)
	const steps = Array.from({ length: 6 }, (_, index) => ({ at: index * MINUTE_MS, events: retainedProofFailureEvents(RETAINED, reset) }))
	assert.equal(feed(steps).state.entry, 'none')
})
