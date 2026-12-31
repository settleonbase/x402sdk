/**
 * D010 C1, C6 and the counter-examples, from the signer's raw JSON-RPC error body. Each case runs the real classifier
 * (classifyClWithdrawReply), the real event mapping (offerReplyEvent) and the real standby reducer (reduceStandby).
 * An isolated withdraw answer must stand no lane by. A settlement answer with the same body, and a withdraw answer with
 * any other reason, must still stand the lane by at once.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyClWithdrawReply, classifyWithdrawStatusAnswer } from './clWithdrawSigner.js'
import { offerReplyEvent, statusReadEvents, type StatusRead } from './clSignerReplyMap.js'
import { createSignerProbes, type SignerProbeIo } from './clSignerProbe.js'
import { initialStandby, reduceStandby, type Target } from './clSignerStandby.js'
import type { ProbeTicket, StandbyEvent, StandbyState } from './clSignerStandby.js'
import type { WithdrawStatusAnswer } from './clWithdrawEngine.js'

const KEY = 'vdr-withdraw:0xabc-synthetic'
const ID = 'req-1'

/** The signer's raw JSON-RPC error body for one refusal. */
function errorBody(data: unknown): string {
	return JSON.stringify({ jsonrpc: '2.0', id: ID, error: { code: -32003, message: 'CL withdraw is refused', data } })
}

/** The standby state after the events of one reply, applied by the real reducer. Null events are dropped as the driver does. */
function standbyAfter(events: ReadonlyArray<StandbyEvent | null>): StandbyState {
	let state = initialStandby()
	for (const event of events) {
		if (event === null) continue
		state = reduceStandby(state, event, 0).state
	}
	return state
}

const WITHDRAW: Target = { lane: 'withdraw', key: KEY }
const SETTLEMENT: Target = { lane: 'settlement', key: KEY }

test('C6 raw isolated withdraw body stands no lane by (classifier, event map, reducer)', () => {
	const cls = classifyClWithdrawReply(errorBody({ reason: 'isolated' }), ID, KEY)
	assert.equal(cls.code, -32003)
	assert.equal(cls.reason, 'isolated')
	const event = offerReplyEvent(WITHDRAW, cls)
	assert.equal(event, null, 'the withdraw lane gets no event for an isolated key')
	const state = standbyAfter([event])
	assert.equal(state.entry, 'none', 'no global standby is entered')
})

test('counter-example: the same isolated body on the settlement lane still stands by at once', () => {
	const cls = classifyClWithdrawReply(errorBody({ reason: 'isolated' }), ID, KEY)
	const event = offerReplyEvent(SETTLEMENT, cls)
	assert.notEqual(event, null, 'the settlement lane keeps its event')
	assert.equal(standbyAfter([event]).entry !== 'none', true, 'the settlement lane stands by')
})

test('counter-example: a withdraw refusal of an unknown reason still stands the withdraw lane by at once', () => {
	const cls = classifyClWithdrawReply(errorBody({ reason: 'other' }), ID, KEY)
	assert.equal(cls.reason, 'other')
	const event = offerReplyEvent(WITHDRAW, cls)
	assert.notEqual(event, null, 'an unknown reason is not the isolation refusal')
	assert.equal(standbyAfter([event]).entry !== 'none', true, 'the withdraw lane stands by')
})

test('a withdraw refusal with -32003 and no reason keeps its existing class (lane at once, not isolated)', () => {
	const cls = classifyClWithdrawReply(JSON.stringify({ jsonrpc: '2.0', id: ID, error: { code: -32003, message: 'x' } }), ID, KEY)
	assert.equal(cls.reason, undefined)
	assert.notEqual(offerReplyEvent(WITHDRAW, cls), null)
})

test('C1 status: the signer second-gate refusal of an isolated key returns the rows without an event', () => {
	const answer: WithdrawStatusAnswer = {
		kind: 'status',
		status: 'UNKNOWN',
		epoch: 'e1',
		refusal: { code: -32003, reason: 'other', detail: 'isolated' },
	}
	const category = classifyWithdrawStatusAnswer(answer)
	assert.equal(category, 'return_rows')
	const read: StatusRead = { category }
	assert.deepEqual(statusReadEvents(WITHDRAW, read), [], 'no status event for an isolated key')
})

test('C1 status: any other refusal text keeps the signer fault at once', () => {
	const answer: WithdrawStatusAnswer = {
		kind: 'status',
		status: 'UNKNOWN',
		epoch: 'e1',
		refusal: { code: -32003, reason: 'other', detail: 'something else' },
	}
	assert.equal(classifyWithdrawStatusAnswer(answer), 'signer_at_once')
})

test('probe: an isolated withdraw POST returns at once, with exactly one POST for the key', async () => {
	let posts = 0
	const io: SignerProbeIo<string> = {
		readiness: async () => ({ kind: 'unavailable', reason: 'not used' }) as never,
		status: async () => ({ category: 'wait' }),
		original: () => KEY,
		rebuild: () => KEY,
		postBody: async () => {
			posts += 1
			const cls = classifyClWithdrawReply(errorBody({ reason: 'isolated' }), ID, KEY)
			return { category: cls.category, code: cls.code, reason: cls.reason }
		},
	}
	const probes = createSignerProbes(io)
	const ticket: ProbeTicket = { epoch: 1, attemptId: 1, mode: 'intakeProbe', lane: 'withdraw', key: KEY }
	const result = await probes.post(ticket, { mode: 'intakeProbe', target: WITHDRAW, reason: 'x' }, new AbortController().signal)
	assert.equal(result, 'returned')
	assert.equal(posts, 1, 'exactly one POST for the key in this probe')
})

test('probe: the settlement lane with the same isolated body still waits, never returns', async () => {
	const io: SignerProbeIo<string> = {
		readiness: async () => ({ kind: 'unavailable', reason: 'not used' }) as never,
		status: async () => ({ category: 'wait' }),
		original: () => KEY,
		rebuild: () => KEY,
		postBody: async () => {
			const cls = classifyClWithdrawReply(errorBody({ reason: 'isolated' }), ID, KEY)
			return { category: cls.category, code: cls.code, reason: cls.reason }
		},
	}
	const probes = createSignerProbes(io)
	const ticket: ProbeTicket = { epoch: 1, attemptId: 1, mode: 'intakeProbe', lane: 'settlement', key: KEY }
	const result = await probes.post(ticket, { mode: 'intakeProbe', target: SETTLEMENT, reason: 'x' }, new AbortController().signal)
	assert.notEqual(result, 'returned')
})
