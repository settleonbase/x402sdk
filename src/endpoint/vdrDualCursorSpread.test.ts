/**
 * S57-STACKFIX r1：大数组展开爆栈的回归测试（仅测试，不进产品构建）。
 * foldStateV3 的 extraUnsettledBlocks 原先以 push(...数组) 展开，数组过大时在本平台抛 RangeError（Maximum call stack size exceeded）。
 * 本测试用 50 万元素调用，断言不抛错，且结果与同最小块号的小数组一致。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { commitScanProgressV3, foldStateV3, fromDiskV3, startRunV3, type DualCursorState } from './vdrDualCursor.js'

const SEED = 2_009_199
const A = SEED + 50
const BIG = 500_000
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

/** 与 clSimpleRules.test.ts 相同的最小构造：启动到 A 并把历史线扫到 A，使 boundaryH 等字段就位。 */
function scannedToA(): DualCursorState {
	const started = startRunV3(fromDiskV3(disk(), SEED), { blockNumber: A, blockHash: H(A) })
	assert.equal(started.held, false)
	return commitScanProgressV3(started.state, { line: 'historical', okThrough: A, entries: [], okThroughHash: H(A) })
}

test('foldStateV3 接受 50 万个 extraUnsettledBlocks 且结果与小数组一致（爆栈回归）', () => {
	const state = scannedToA()
	const small = foldStateV3(state, [SEED + 20, SEED + 21, SEED + 22, SEED + 23, SEED + 24])
	// 对照组必须真的走完折叠：最小未结块为 SEED+20，B 应前移到 SEED+19，否则本测试无意义。
	assert.equal(small.catchupPaidThrough?.block, SEED + 19)

	const big = Array.from({ length: BIG }, (_, i) => SEED + 20 + i)
	const folded = foldStateV3(state, big)
	assert.deepEqual(folded.catchupPaidThrough, small.catchupPaidThrough)
	assert.deepEqual(folded.followPaidRanges, small.followPaidRanges)
	assert.equal(folded.historicalCursor, small.historicalCursor)
})
