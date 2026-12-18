/**
 * CL-SIMPLE 六条推进规则的离线正反测试，针对现行产品函数（vdrDualCursor.ts 的 startRunV3、commitScanProgressV3、
 * foldStateV3、toDiskV3／fromDiskV3、prepareClJobIntent），不另起推进模型。
 * 映射：完成＝该块的行已付证明（intent 为 confirmed 或 clJob.paidRows 含该键）；入池（200）＝intent 为 prepared／broadcast，仍压 B。
 * 每条注明正例与反例；反例断言具体的 B 数值。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildClJobPayment } from './vdrPayoutSigner.js'
import {
	commitScanProgressV3,
	foldStateV3,
	fromDiskV3,
	prepareClJobIntent,
	startRunV3,
	toDiskV3,
	withdrawalEventKey,
	type DualCursorState,
	type SettleIntent,
} from './vdrDualCursor.js'

const SEED = 2_009_199
const A = SEED + 50
const BENEFICIARY = `0x${'33'.repeat(20)}`
const H = (n: number) => `0x${n.toString(16).padStart(64, '0')}`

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

function fresh(): DualCursorState {
	return fromDiskV3(disk(), SEED)
}

/** Start the run to A and scan the catch-up line to `scanTo` (inclusive). Rows are injected in memory, not on disk. */
function scanTo(state: DualCursorState, scanned: number, intents: SettleIntent[] = []): DualCursorState {
	const started = startRunV3(state, { blockNumber: A, blockHash: H(A) })
	assert.equal(started.held, false)
	const run = { ...started.state, settleIntents: intents }
	return commitScanProgressV3(run, { line: 'historical', okThrough: scanned, entries: [], okThroughHash: H(scanned) })
}

/** One intent over withdrawals (block, index). status 'prepared' is an admitted row that has no payment proof yet. */
function intentOver(rows: Array<{ block: number; index: number }>, status: 'prepared' | 'broadcast' | 'confirmed' = 'prepared', paidIndexes: number[] = []): SettleIntent {
	const keys = rows.map((r) => withdrawalEventKey(r.block, r.index))
	const payment = buildClJobPayment({
		keyArray: 'test-key-array',
		to: `0x${'5a'.repeat(20)}`,
		guardianIds: rows.map(() => 1n),
		amounts: rows.map(() => 1_000_000n),
		eventKeys: keys,
		clSourceRows: rows.map((r) => ({ blockNumber: r.block, withdrawalIndex: r.index, beneficiary: BENEFICIARY })),
	})
	const prepared = prepareClJobIntent(payment, rows.map((r, i) => ({
		guardianId: '1', amount: '1000000', eventKey: keys[i]!, blockNumber: r.block, withdrawalIndex: r.index, scanLine: 'historical' as const,
	})))
	const paidRows = status === 'confirmed'
		? rows.map((r, i) => ({ eventKey: keys[i]!, txHash: H(7), blockNumber: r.block, blockHash: H(r.block) }))
		: paidIndexes.map((i) => ({ eventKey: keys[i]!, txHash: H(7), blockNumber: rows[i]!.block, blockHash: H(rows[i]!.block) }))
	return { ...prepared, status, clJob: { ...prepared.clJob!, paidRows } } as unknown as SettleIntent
}

// 规则 1：同块分批——一个块的全部行都完成，B 才可越过该块
test('CL-SIMPLE rule1 positive: a block with two rows moves B past it only when both rows are paid', () => {
	const X = SEED + 10
	const both = foldStateV3(scanTo(fresh(), A, [intentOver([{ block: X, index: 0 }, { block: X, index: 1 }], 'prepared', [0, 1])]))
	assert.equal(both.catchupPaidThrough?.block, A)
})

test('CL-SIMPLE rule1 negative: one of two rows paid in the same block keeps B at X-1', () => {
	const X = SEED + 10
	const one = foldStateV3(scanTo(fresh(), A, [intentOver([{ block: X, index: 0 }, { block: X, index: 1 }], 'prepared', [0])]))
	assert.equal(one.catchupPaidThrough?.block, X - 1)
})

// 规则 2：乱序完成——B 只连续前移
test('CL-SIMPLE rule2 positive: B+2 paid first holds B at B+1-1, and moves to A once B+1 is paid', () => {
	const lo = SEED + 11
	const hi = SEED + 12
	const held = foldStateV3(scanTo(fresh(), A, [intentOver([{ block: lo, index: 0 }]), intentOver([{ block: hi, index: 0 }], 'confirmed')]))
	assert.equal(held.catchupPaidThrough?.block, lo - 1)
	const moved = foldStateV3(scanTo(fresh(), A, [intentOver([{ block: lo, index: 0 }], 'confirmed'), intentOver([{ block: hi, index: 0 }], 'confirmed')]))
	assert.equal(moved.catchupPaidThrough?.block, A)
})

test('CL-SIMPLE rule2 negative: B+2 completed while B+1 is not yet scanned does not move B past the scan', () => {
	const scannedThrough = SEED + 10
	const s = foldStateV3(scanTo(fresh(), scannedThrough, [intentOver([{ block: SEED + 12, index: 0 }], 'confirmed')]))
	assert.equal(s.catchupPaidThrough?.block, scannedThrough)
})

// 规则 3：空块——扫过即算完成
test('CL-SIMPLE rule3 positive: a scanned block with no rows completes and B moves to the run boundary', () => {
	const s = foldStateV3(scanTo(fresh(), A))
	assert.equal(s.catchupPaidThrough?.block, A)
})

test('CL-SIMPLE rule3 negative: an empty block beyond the scan position does not complete', () => {
	const scannedThrough = SEED + 20
	const s = foldStateV3(scanTo(fresh(), scannedThrough))
	assert.equal(s.catchupPaidThrough?.block, scannedThrough)
})

// 规则 4：重启同键——只读持久 B 与已付区间启动，同 calldata 得同一 idempotencyKey，B 不倒退
test('CL-SIMPLE rule4 positive: persisted B reloads unchanged, and the same calldata yields the same idempotencyKey', () => {
	const X = SEED + 20
	const before = foldStateV3(scanTo(fresh(), X))
	assert.equal(before.catchupPaidThrough?.block, X)
	const reloaded = fromDiskV3(JSON.parse(JSON.stringify(toDiskV3(before))) as Record<string, unknown>, SEED)
	assert.equal(reloaded.catchupPaidThrough?.block, X)
	const again = foldStateV3(scanTo(reloaded, A))
	assert.equal(again.catchupPaidThrough?.block, A)
	const k1 = intentOver([{ block: SEED + 30, index: 0 }]).idempotencyKey
	const k2 = intentOver([{ block: SEED + 30, index: 0 }]).idempotencyKey
	assert.equal(k1, k2)
})

test('CL-SIMPLE rule4 negative: a restart never moves B below the persisted value', () => {
	const X = SEED + 20
	const reloaded = fromDiskV3(JSON.parse(JSON.stringify(toDiskV3(foldStateV3(scanTo(fresh(), X))))) as Record<string, unknown>, SEED)
	const restarted = foldStateV3(scanTo(reloaded, X))
	assert.equal(restarted.catchupPaidThrough?.block, X)
	const run = startRunV3(reloaded, { blockNumber: A, blockHash: H(A) }).state
	assert.throws(() => commitScanProgressV3(run, { line: 'historical', okThrough: X - 5, entries: [], okThroughHash: H(X - 5) }), /CL_HISTORICAL_CURSOR_BACKWARD/)
})

// 规则 5：RPC 故障不前移——故障块之前的扫描位即 B 的上限
test('CL-SIMPLE rule5 positive: a faulted block at X holds B at X-1, and B moves on after the re-read', () => {
	const X = SEED + 25
	const faulted = foldStateV3(scanTo(fresh(), X - 1))
	assert.equal(faulted.catchupPaidThrough?.block, X - 1)
	const reread = foldStateV3(scanTo(faulted, A))
	assert.equal(reread.catchupPaidThrough?.block, A)
})

test('CL-SIMPLE rule5 negative: a later confirmed row does not move B past an unscanned, faulted block', () => {
	const X = SEED + 25
	const s = foldStateV3(scanTo(fresh(), X - 1, [intentOver([{ block: X + 1, index: 0 }], 'confirmed')]))
	assert.equal(s.catchupPaidThrough?.block, X - 1)
})

// 规则 6：200 只表示入池，不推进 B；只有已付证明推进
test('CL-SIMPLE rule6 positive: an admitted row (prepared) holds B until its payment proof arrives, then B moves', () => {
	const X = SEED + 15
	const admitted = foldStateV3(scanTo(fresh(), A, [intentOver([{ block: X, index: 0 }], 'prepared')]))
	assert.equal(admitted.catchupPaidThrough?.block, X - 1)
	const paid = foldStateV3(scanTo(fresh(), A, [intentOver([{ block: X, index: 0 }], 'confirmed')]))
	assert.equal(paid.catchupPaidThrough?.block, A)
})

test('CL-SIMPLE rule6 negative: a row in flight after the 200 admission (broadcast, no paid proof) never moves B', () => {
	const X = SEED + 15
	const inFlight = intentOver([{ block: X, index: 0 }], 'broadcast')
	const once = foldStateV3(scanTo(fresh(), A, [inFlight]))
	const twice = foldStateV3(once)
	assert.equal(once.catchupPaidThrough?.block, X - 1)
	assert.equal(twice.catchupPaidThrough?.block, X - 1)
})
