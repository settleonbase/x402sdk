/**
 * Regression test for a stack overflow when a large array is expanded with spread (test only, not part of the product build).
 * foldStateV3 previously appended extraUnsettledBlocks with push(...array). With a very large array this throws RangeError (Maximum call stack size exceeded) on this platform.
 * This test calls it with 500,000 elements, asserts that nothing throws, and that the result matches a small array with the same minimum block number.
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

/** Same minimal construction as clSimpleRules.test.ts: start at A and scan the historical line up to A so that boundaryH and related fields are set. */
function scannedToA(): DualCursorState {
	const started = startRunV3(fromDiskV3(disk(), SEED), { blockNumber: A, blockHash: H(A) })
	assert.equal(started.held, false)
	return commitScanProgressV3(started.state, { line: 'historical', okThrough: A, entries: [], okThroughHash: H(A) })
}

test('foldStateV3 accepts 500,000 extraUnsettledBlocks and matches the small-array result (stack-overflow regression)', () => {
	const state = scannedToA()
	const small = foldStateV3(state, [SEED + 20, SEED + 21, SEED + 22, SEED + 23, SEED + 24])
	// The control group must really run the full fold: the minimum unsettled block is SEED+20, so B must move to SEED+19; otherwise this test is meaningless.
	assert.equal(small.catchupPaidThrough?.block, SEED + 19)

	const big = Array.from({ length: BIG }, (_, i) => SEED + 20 + i)
	const folded = foldStateV3(state, big)
	assert.deepEqual(folded.catchupPaidThrough, small.catchupPaidThrough)
	assert.deepEqual(folded.followPaidRanges, small.followPaidRanges)
	assert.equal(folded.historicalCursor, small.historicalCursor)
})
