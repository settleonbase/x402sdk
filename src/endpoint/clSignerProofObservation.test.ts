import assert from 'node:assert/strict'
import test from 'node:test'
import { initialStandby, reduceStandby, type StandbyState, type Target } from './clSignerStandby.js'
import type { SignerEvent } from './clSignerStandbyDriver.js'
import {
	offerReplyEvent,
	proofFailureEvents,
	proofReadEvents,
	retainedProofFailureEvents,
	type OfferReply,
} from './clSignerReplyMap.js'
import { ClPaymentProofStructureError, ClSignerReplyError, classifySignerError, type ClPaymentProof } from './vdrPayoutSigner.js'

// S53-A: a retained settlement intent whose proof read fails with no signer answer is observation only (no standby obligation).
// Real faults keep their standby: a structural proof failure, the signer's own answer, and the send path.

const RETAINED: Target = { lane: 'settlement', key: 'vdr-settle:0x' + 'a'.repeat(64) }
const SECOND_MS = 1_000
const REREAD_SPACING_MS = 60_000

/** Feeds events to the reducer in order, each at its own instant, and returns the final state and every action. */
function feed(events: Array<{ at: number; events: readonly SignerEvent[] }>): { state: StandbyState; actions: string[] } {
	let state = initialStandby()
	const actions: string[] = []
	for (const step of events) {
		for (const event of step.events) {
			const reduced = reduceStandby(state, event, step.at)
			state = reduced.state
			for (const action of reduced.actions) actions.push(action.type)
		}
	}
	return { state, actions }
}

function timeoutError(): Error {
	return new Error('timeout reading CL payment proof')
}

test('retained proof reads that keep failing with no signer answer never enter standby', () => {
	const steps = Array.from({ length: 6 }, (_, index) => ({
		at: index * REREAD_SPACING_MS,
		events: retainedProofFailureEvents(RETAINED, timeoutError()),
	}))
	const { state, actions } = feed(steps)
	assert.equal(state.entry, 'none')
	assert.equal(state.obligations.length, 0)
	assert.deepEqual(actions, [])
})

test('the same failures through the send-path mapping do enter standby (the path that stays unchanged)', () => {
	const steps = [0, 10 * SECOND_MS, 20 * SECOND_MS].map((at) => ({ at, events: proofFailureEvents(RETAINED, timeoutError()) }))
	const { state } = feed(steps)
	assert.equal(state.entry, 'pending')
	assert.equal(state.obligations.length, 1)
	assert.equal(state.obligations[0]?.mode, 'statusProbe')
})

test('a structural proof failure still stands the line by at once', () => {
	const events = retainedProofFailureEvents(RETAINED, new ClPaymentProofStructureError('version_mismatch'))
	assert.deepEqual(events.map((event) => event.type), ['fault'])
	const { state } = feed([{ at: 0, events }])
	assert.equal(state.entry, 'pending')
	assert.equal(state.obligations[0]?.mode, 'statusProbe')
})

test('the signer own counted answer on a proof read keeps its standby after three in a row', () => {
	const cls = classifySignerError(-32603, 'signer message', undefined, false)
	const error = new ClSignerReplyError(cls)
	const steps = [0, 10 * SECOND_MS, 20 * SECOND_MS].map((at) => ({ at, events: retainedProofFailureEvents(RETAINED, error) }))
	const { state } = feed(steps)
	assert.equal(state.entry, 'pending')
})

test('a read that reports no payment record is not a standby event', () => {
	const proof: ClPaymentProof = {
		status: 'UNKNOWN', settlementSelector: 'guarded', rows: [], failures: [], cancelledFailures: [],
	} as unknown as ClPaymentProof
	const events = proofReadEvents(RETAINED, proof)
	assert.ok(events.every((event) => event.type !== 'fault'))
	assert.equal(feed([{ at: 0, events }]).state.entry, 'none')
})

test('real send failures still stand by after three counted failures (protection unchanged)', () => {
	const reply: OfferReply = { category: 'counted', code: -32603, reason: undefined }
	const target: Target = { lane: 'settlement', key: 's-send' }
	const steps = [0, 10 * SECOND_MS, 20 * SECOND_MS].map((at) => ({ at, events: [offerReplyEvent(target, reply)].filter((e): e is SignerEvent => e !== null) }))
	const { state } = feed(steps)
	assert.equal(state.entry, 'pending')
})
