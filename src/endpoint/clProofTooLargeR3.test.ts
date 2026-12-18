/**
 * S53-A addendum (r3): the exact retained proof read refusal -32603 + data.reason 'proof_too_large' alerts once, rereads at >= 60 s, and
 * raises no standby event. Every other refusal keeps its class. The reply goes through the real parser parseClPaymentProof
 * (vdrPayoutSigner.ts:505) so the reason field is checked as it arrives from the signer.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { initialStandby, reduceStandby, type StandbyState, type Target } from './clSignerStandby.js'
import type { SignerEvent } from './clSignerStandbyDriver.js'
import {
	createProofTooLargeGate,
	proofFailureEvents,
	retainedProofFailureEvents,
	retainedReadCategory,
	isRetainedProofTooLarge,
} from './clSignerReplyMap.js'
import { ClSignerReplyError, parseClPaymentProof, type ClJobIdentity } from './vdrPayoutSigner.js'

const RETAINED: Target = { lane: 'settlement', key: 'vdr-settle:0x' + 'a'.repeat(64) }
const IDENTITY: ClJobIdentity = { paymentKey: 'vdr-settle:0x' + 'a'.repeat(64), requestFingerprint: '0x' + 'b'.repeat(64) }
const ID = 'r3-proof'
const MINUTE_MS = 60_000

/** The signer's error body for the proof method, as it arrives on the socket. */
function refusal(code: number, data?: unknown): ClSignerReplyError {
	const body = { jsonrpc: '2.0', id: ID, error: { code, message: 'signer message', ...(data === undefined ? {} : { data }) } }
	try {
		parseClPaymentProof(JSON.stringify(body), ID, IDENTITY, [])
	} catch (error) {
		assert.ok(error instanceof ClSignerReplyError, 'the parser raises a ClSignerReplyError for a signer error body')
		return error
	}
	throw new Error('the parser did not refuse the signer error body')
}

function feed(rounds: SignerEvent[][]): StandbyState {
	let state = initialStandby()
	rounds.forEach((events, index) => {
		for (const event of events) state = reduceStandby(state, event, index * MINUTE_MS).state
	})
	return state
}

const EXACT = { reason: 'proof_too_large' }

// ---- positive ----

test('positive: the parser carries code -32603 and reason proof_too_large from the wire into ClSignerReplyError (vdrPayoutSigner.ts:262, :292)', () => {
	const error = refusal(-32603, EXACT)
	assert.equal(error.code, -32603)
	assert.equal(error.reason, 'proof_too_large')
	assert.equal(isRetainedProofTooLarge(error), true)
	assert.equal(retainedReadCategory(error), 'too_large')
})

test('positive: three rounds of the exact refusal on a retained read: no standby event in any round, the state stays entry none', () => {
	const error = refusal(-32603, EXACT)
	const rounds = [0, 1, 2].map(() => retainedProofFailureEvents(RETAINED, error))
	for (const events of rounds) assert.equal(events.length, 0)
	assert.equal(feed(rounds).entry, 'none')
})

test('positive: the alert is raised once per intent; the reread interval is at least 60 s after each read (clSignerReplyMap.ts createProofTooLargeGate)', () => {
	const gate = createProofTooLargeGate(60_000)
	const first = gate.note('k1', 0)
	const second = gate.note('k1', 60_000)
	const third = gate.note('k1', 120_000)
	assert.equal(first.alertNow, true, 'the first read alerts')
	assert.equal(second.alertNow, false, 'the second read does not alert again')
	assert.equal(third.alertNow, false, 'the third read does not alert again')
	assert.ok(second.rereadAt - 60_000 >= 60_000, 'the next reread is at least 60 s after its read')
	assert.ok(third.rereadAt - 120_000 >= 60_000, 'the next reread is at least 60 s after its read')
	assert.equal(gate.note('k2', 0).alertNow, true, 'another intent alerts once on its own')
})

test('positive: the intent stays OPEN and B does not pass its block; the fold uses the same fixture as clSettleWatermarkR3 (modelled, no credit)', async () => {
	const { foldStateV3, fromDiskV3, commitScanProgressV3, startRunV3, withdrawalEventKey } = await import('./vdrDualCursor.js')
	const { prepareClJobIntent } = await import('./vdrDualCursor.js')
	const { buildClJobPayment } = await import('./vdrPayoutSigner.js')
	const SEED = 2_009_199
	const A = SEED + 50
	const X = SEED + 10
	const H = (n: number) => `0x${n.toString(16).padStart(64, '0')}`
	const key = withdrawalEventKey(X, 1)
	const payment = buildClJobPayment({
		keyArray: 'test-key-array', to: `0x${'5a'.repeat(20)}`, guardianIds: [1n], amounts: [1_000_000n], eventKeys: [key],
		clSourceRows: [{ blockNumber: X, withdrawalIndex: 1, beneficiary: `0x${'33'.repeat(20)}` }],
	})
	const intent = { ...prepareClJobIntent(payment, [{ guardianId: '1', amount: '1000000', eventKey: key, blockNumber: X, withdrawalIndex: 1, scanLine: 'historical' }]), status: 'broadcast' as const }
	const disk = {
		version: 3, catchupPaidThrough: { block: SEED }, followPaidRanges: [], settleIntents: [], exceptions: [],
		metrics: { historicalBlocksScannedTotal: 0, realtimeBlocksScannedTotal: 0, historicalPendingFlushed: 0, realtimePendingFlushed: 0, lastHistoryCursor: SEED, lastRealtimeCursor: SEED, updatedAt: 'x' },
		updatedAt: 'x',
	}
	const started = startRunV3(fromDiskV3(disk, SEED), { blockNumber: A, blockHash: H(A) })
	const committed = commitScanProgressV3({ ...started.state, settleIntents: [intent] }, { line: 'historical', okThrough: A, okThroughHash: H(A), entries: [] })
	let state = foldStateV3(committed)
	for (let round = 0; round < 3; round += 1) state = foldStateV3(state)
	assert.equal(state.settleIntents[0]?.status, 'broadcast')
	assert.ok(state.catchupPaidThrough !== undefined && state.catchupPaidThrough.block < X, 'B stays below the intent block')
})

// ---- reverse cases: each keeps its class, and the standby takes effect after three rounds ----

test('reverse: -32603 with no data keeps its class (counted events, not too_large)', () => {
	const error = refusal(-32603)
	assert.equal(isRetainedProofTooLarge(error), false)
	assert.ok(retainedProofFailureEvents(RETAINED, error).length > 0)
	assert.equal(feed([0, 1, 2].map(() => retainedProofFailureEvents(RETAINED, error))).entry, 'pending')
})

test('reverse: -32603 with reason other than proof_too_large keeps its class', () => {
	const error = refusal(-32603, { reason: 'other_reason' })
	assert.equal(isRetainedProofTooLarge(error), false)
	assert.equal(feed([0, 1, 2].map(() => retainedProofFailureEvents(RETAINED, error))).entry, 'pending')
})

test('reverse: reason proof_too_large with code other than -32603 keeps its class', () => {
	const error = refusal(-32010, EXACT)
	assert.equal(isRetainedProofTooLarge(error), false)
	assert.equal(feed([0, 1, 2].map(() => retainedProofFailureEvents(RETAINED, error))).entry, 'pending')
})

test('reverse: the exact refusal on the send-path read (proofFailureEvents, not retained) keeps its class', () => {
	const error = refusal(-32603, EXACT)
	assert.ok(proofFailureEvents(RETAINED, error).length > 0)
	assert.equal(feed([0, 1, 2].map(() => proofFailureEvents(RETAINED, error))).entry, 'pending')
})

// ---- negative control ----

test('negative control: a relaxed predicate (any ClSignerReplyError) would suppress the other-reason refusal, so the reverse assertion goes red', () => {
	const other = refusal(-32603, { reason: 'other_reason' })
	const relaxedSuppresses = other instanceof ClSignerReplyError
	assert.equal(relaxedSuppresses, true)
	const relaxedEvents: SignerEvent[] = relaxedSuppresses ? [] : retainedProofFailureEvents(RETAINED, other)
	assert.throws(() => assert.ok(relaxedEvents.length > 0, 'the reverse assertion'), /reverse assertion/)
	assert.ok(retainedProofFailureEvents(RETAINED, other).length > 0, 'the exact predicate keeps the events')
})
