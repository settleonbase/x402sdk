import assert from 'node:assert/strict'
import test from 'node:test'
import {
	commitScanProgressV3,
	foldStateV3,
	fromDiskV3,
	startRunV3,
	type DualCursorState,
} from './vdrDualCursor.js'

// An exceptions row is not settled (守则 L390), so B and the follow run never move past its block.

const SEED = 2_009_199
const H = (n: number) => `0x${n.toString(16).padStart(64, '0')}`
const KEY = (n: number) => `0x${n.toString(16).padStart(64, '0')}`

function load(exceptions: unknown[]): DualCursorState {
	return fromDiskV3(
		{
			version: 3,
			catchupPaidThrough: { block: SEED },
			followPaidRanges: [],
			settleIntents: [],
			exceptions,
			metrics: {
				historicalBlocksScannedTotal: 0,
				realtimeBlocksScannedTotal: 0,
				historicalPendingFlushed: 0,
				realtimePendingFlushed: 0,
				lastHistoryCursor: SEED,
				lastRealtimeCursor: SEED,
				updatedAt: 'x',
			},
			updatedAt: 'x',
		},
		SEED,
	)
}

/** Start a run to A = SEED + 50, scan the catch-up line to A with no new rows, then fold: the fold decides B. */
function foldAfterScan(s: DualCursorState): DualCursorState {
	const run = startRunV3(s, { blockNumber: SEED + 50, blockHash: H(SEED + 50) }).state
	const scanned = commitScanProgressV3(run, { line: 'historical', okThrough: SEED + 50, entries: [], okThroughHash: H(SEED + 50) })
	return foldStateV3(scanned)
}

test('a parked exceptions row no longer holds B (CL-SIMPLE: legacy parked rows are ignored)', () => {
	const folded = foldAfterScan(load([{ eventKey: KEY(7), blockNumber: SEED + 20, withdrawalIndex: 0, reason: 'parked' }]))
	assert.equal(folded.catchupPaidThrough?.block, SEED + 50)
	assert.equal(folded.exceptions?.length, 1)
})

test('an overcap exceptions row holds B the same way', () => {
	const folded = foldAfterScan(load([{ eventKey: KEY(8), blockNumber: SEED + 20, withdrawalIndex: 0, reason: 'overcap' }]))
	assert.equal(folded.catchupPaidThrough?.block, SEED + 19)
})

test('once the exceptions row has left, B moves to the run boundary', () => {
	const folded = foldAfterScan(load([]))
	assert.equal(folded.catchupPaidThrough?.block, SEED + 50)
})
