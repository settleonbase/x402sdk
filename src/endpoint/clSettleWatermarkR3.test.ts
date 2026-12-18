/**
 * S53-A r3: a retained settlement intent (OPEN) holds the paid watermark B below its source block, across transport failures, a queued
 * row, an explicit no-record answer and a restart. Offline: foldStateV3, toDiskV3, fromDiskV3, settlementRecoveryPlan, creditClJobRows.
 * Nothing here reads a chain, a signer or the network. Assertions are on the durable B (catchupPaidThrough) and followPaidRanges.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { settlementRecoveryPlan } from './clSettlementRecover.js'
import {
	commitScanProgressV3,
	creditClJobRows,
	foldStateV3,
	fromDiskV3,
	prepareClJobIntent,
	startRunV3,
	toDiskV3,
	withdrawalEventKey,
	type DualCursorState,
	type SettleIntent,
} from './vdrDualCursor.js'
import { buildClJobPayment, type ClPaymentProof } from './vdrPayoutSigner.js'

const SEED = 2_009_199
const A = SEED + 50
const X = SEED + 10
const H = (n: number) => `0x${n.toString(16).padStart(64, '0')}`
const POOL_TO = `0x${'5a'.repeat(20)}`
const BENEFICIARY = `0x${'33'.repeat(20)}`

function disk(): Record<string, unknown> {
	return {
		version: 3,
		catchupPaidThrough: { block: SEED },
		followPaidRanges: [],
		settleIntents: [],
		exceptions: [],
		metrics: { historicalBlocksScannedTotal: 0, realtimeBlocksScannedTotal: 0, historicalPendingFlushed: 0, realtimePendingFlushed: 0, lastHistoryCursor: SEED, lastRealtimeCursor: SEED, updatedAt: 'x' },
		updatedAt: 'x',
	}
}

/**
 * The run is started at A and the historical line is committed up to A. The intent is in the ledger before the scan passes its block,
 * as the reporter has it when the batch is prepared: the watermark is folded only after both, so B can only move as the intent allows.
 */
function scannedState(intent?: SettleIntent): DualCursorState {
	const started = startRunV3(fromDiskV3(disk(), SEED), { blockNumber: A, blockHash: H(A) })
	assert.equal(started.held, false)
	const withRow = intent ? { ...started.state, settleIntents: [intent] } : started.state
	const committed = commitScanProgressV3(withRow, { line: 'historical', okThrough: A, okThroughHash: H(A), entries: [] })
	return foldStateV3(committed)
}

/** One intent over one withdrawal at block X, built by the same builders the v3 loader tests use. */
function intentAt(status: SettleIntent['status']): SettleIntent {
	const key = withdrawalEventKey(X, 1)
	const payment = buildClJobPayment({
		keyArray: 'test-key-array',
		to: POOL_TO,
		guardianIds: [1n],
		amounts: [1_000_000n],
		eventKeys: [key],
		clSourceRows: [{ blockNumber: X, withdrawalIndex: 1, beneficiary: BENEFICIARY }],
	})
	const prepared = prepareClJobIntent(payment, [{ guardianId: '1', amount: '1000000', eventKey: key, blockNumber: X, withdrawalIndex: 1, scanLine: 'historical' }])
	return { ...prepared, status }
}

/** The durable paid watermark B (catchupPaidThrough.block). */
function bOf(state: DualCursorState): number {
	assert.ok(state.catchupPaidThrough, 'the ledger has a paid watermark')
	return state.catchupPaidThrough.block
}


/** A proof that names no record: the signer has no row, no failure and no last failure. */
const NO_RECORD: ClPaymentProof = { status: 'UNKNOWN', settlementSelector: 'guarded', rows: [], failures: [], cancelledFailures: [], gasLimitRefusals: [] } as unknown as ClPaymentProof

/** A proof queued but not settled: the parent is PENDING, the row is PENDING. */
function queuedProof(key: string): ClPaymentProof {
	return { status: 'PENDING', settlementSelector: 'guarded', rows: [{ eventKey: key, status: 'PENDING' }], failures: [], cancelledFailures: [], gasLimitRefusals: [] } as unknown as ClPaymentProof
}

test('control: with no intent the paid watermark reaches the scanned block (the test is not vacuous)', () => {
	const folded = foldStateV3(scannedState())
	assert.ok(bOf(folded) >= X, `B=${bOf(folded)} should reach ${X}`)
})

test('control: a pending row at its block (no intent yet) holds B below that block through the same fold', () => {
	const started = startRunV3(fromDiskV3(disk(), SEED), { blockNumber: A, blockHash: H(A) })
	const pendingRow = { guardianId: '1', amount: '1000000', eventKey: withdrawalEventKey(X, 1), blockNumber: X, withdrawalIndex: 1, scanLine: 'historical' as const }
	const withRow = { ...started.state, pending: [pendingRow] }
	const committed = commitScanProgressV3(withRow, { line: 'historical', okThrough: A, okThroughHash: H(A), entries: [] })
	const state = foldStateV3(committed)
	assert.ok(bOf(state) < X, `B=${bOf(state)} must stay below ${X}`)
})

test('a broadcast intent with transport failures for several rounds: B stays below its block, the intent stays OPEN', () => {
	let state = scannedState(intentAt('broadcast'))
	for (let round = 0; round < 5; round += 1) state = foldStateV3(state)
	assert.ok(bOf(state) < X, `B=${bOf(state)} must stay below ${X}`)
	assert.equal(state.settleIntents[0]?.status, 'broadcast')
})

test('a queued intent (prepared, a row waiting in the signer): B stays below its block', () => {
	const intent = intentAt('prepared')
	const plan = settlementRecoveryPlan(queuedProof(intent.eventKeys[0]!), { eventKeys: intent.eventKeys, paidKeys: [], standby: false })
	assert.equal(plan.evidence.length, 0)
	const state = scannedState(intent)
	assert.ok(bOf(state) < X, `B=${bOf(state)} must stay below ${X}`)
})

test('an explicit no-record answer (plan wait): no dispatch, no evidence, B stays below its block', () => {
	const intent = intentAt('broadcast')
	const plan = settlementRecoveryPlan(NO_RECORD, { eventKeys: intent.eventKeys, paidKeys: [], standby: false })
	assert.equal(plan.kind, 'wait')
	assert.equal(plan.evidence.length, 0)
	assert.equal(plan.skips.length, 0)
	const state = scannedState(intent)
	assert.ok(bOf(state) < X, `B=${bOf(state)} must stay below ${X}`)
})

test('restart: toDiskV3, JSON, fromDiskV3: the same key and fingerprint are still OPEN, the recovery plan is not a dispatch, B stays below', () => {
	const intent = intentAt('broadcast')
	const durable = toDiskV3(scannedState(intent))
	const reloaded = fromDiskV3(JSON.parse(JSON.stringify(durable)) as Record<string, unknown>, SEED)
	const restored = reloaded.settleIntents[0]
	assert.ok(restored, 'the intent is restored from disk')
	assert.equal(restored.idempotencyKey, intent.idempotencyKey)
	assert.equal(restored.requestFingerprint, intent.requestFingerprint)
	assert.equal(restored.status, 'broadcast')
	const plan = settlementRecoveryPlan(NO_RECORD, { eventKeys: restored.eventKeys, paidKeys: [], standby: false })
	assert.ok(plan.kind === 'wait' || plan.kind === 'fault', `recovery plan ${plan.kind} is not a dispatch`)
	const folded = foldStateV3(reloaded)
	assert.ok(bOf(folded) < X, `B=${bOf(folded)} must stay below ${X} after restart`)
})

test('a fully paid proof: the rows are credited, the intent leaves OPEN, and B moves past its block', () => {
	const intent = intentAt('broadcast')
	const key = intent.eventKeys[0]!
	const paid = { status: 'SETTLED', settlementSelector: 'guarded', rows: [{ eventKey: key, status: 'PAID', txHash: H(7) }], failures: [], cancelledFailures: [], gasLimitRefusals: [] } as unknown as ClPaymentProof
	const plan = settlementRecoveryPlan(paid, { eventKeys: intent.eventKeys, paidKeys: [], standby: false })
	assert.equal(plan.kind, 'credit')
	assert.equal(plan.complete, true)
	const base = scannedState(intent)
	const credited = creditClJobRows(base, intent, plan.evidence.map((row) => ({ eventKey: row.eventKey, txHash: row.txHash, blockNumber: X })))
	const state = foldStateV3(credited)
	assert.equal(state.settleIntents.some((item) => item.status === 'broadcast'), false)
	assert.ok(bOf(state) >= X, `B=${bOf(state)} should move past ${X}`)
})
