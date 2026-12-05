/**
 * CL 追链 v2 ledger (version 3) pure functions in vdrDualCursor.ts (framework §1–§4, §6). No RPC, no files.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
	commitScanProgressV3,
	diskViewV3,
	foldStateV3,
	fromDiskV3,
	planScanRangesV3,
	reorgRollbackV3,
	startRunV3,
	toDiskV3,
	type DualCursorState,
	type PendingEntryJson,
	type SettleIntent,
} from './vdrDualCursor.js'

const SEED = 2_009_199
const H = (n: number) => `0x${n.toString(16).padStart(64, '0')}`
const KEY = (n: number) => `0x${n.toString(16).padStart(64, '0')}`

function disk(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		version: 3,
		catchupPaidThrough: { block: SEED },
		followPaidRanges: [],
		settleIntents: [],
		exceptions: [],
		metrics: { historicalBlocksScannedTotal: 0, realtimeBlocksScannedTotal: 0, historicalPendingFlushed: 0,
			realtimePendingFlushed: 0, lastHistoryCursor: SEED, lastRealtimeCursor: SEED, updatedAt: 'x' },
		updatedAt: 'x',
		...overrides,
	}
}

function load(overrides: Record<string, unknown> = {}): DualCursorState {
	return fromDiskV3(disk(overrides), SEED)
}

function row(eventKey: number, blockNumber: number, withdrawalIndex = 0): PendingEntryJson {
	return { guardianId: '1', amount: '1', eventKey: KEY(eventKey), blockNumber, withdrawalIndex }
}

function clJobIntent(status: string, rows: Array<{ block: number; key: number }>, paidKeys: number[] = []): SettleIntent {
	return {
		intentId: `i-${status}-${rows[0]?.block}`,
		status,
		createdAt: 'x',
		updatedAt: 'x',
		to: `0x${'11'.repeat(20)}`,
		guardianIds: rows.map(() => '1'),
		amounts: rows.map(() => '1'),
		eventKeys: rows.map((r) => KEY(r.key)),
		idempotencyKey: `vdr-settle:${rows[0]?.block}`,
		requestFingerprint: H(9),
		data: '0x',
		scanLines: ['historical'],
		clJob: {
			sourceRows: rows.map((r, i) => ({ blockNumber: r.block, withdrawalIndex: i, beneficiary: `0x${'22'.repeat(20)}` })),
			paidRows: paidKeys.map((k) => ({ eventKey: KEY(k), txHash: H(7), blockNumber: 1, blockHash: H(1) })),
		},
	} as unknown as SettleIntent
}

function runAt(state: DualCursorState, A: number): DualCursorState {
	const started = startRunV3(state, { blockNumber: A, blockHash: H(A) })
	assert.equal(started.held, false)
	return started.state
}

/** Catch-up scan reaches A with no rows: the scan position moves, B does not until the fold runs. */
function scannedTo(state: DualCursorState, A: number): DualCursorState {
	return commitScanProgressV3(state, { line: 'historical', okThrough: A, entries: [], okThroughHash: H(A) })
}

test('startRunV3 sets Sc = B and Sf = A, and holds when the candidate is below B', () => {
	const state = load()
	const run = runAt(state, SEED + 50)
	assert.equal(run.historicalCursor, SEED)
	assert.equal(run.realtimeCursor, SEED + 50)
	assert.deepEqual(run.boundaryH, { blockNumber: SEED + 50, blockHash: H(SEED + 50) })
	assert.equal(startRunV3(state, { blockNumber: SEED - 1, blockHash: H(SEED - 1) }).held, true)
})

test('fold with no pending and no intents moves B to the run boundary', () => {
	const run = scannedTo(runAt(load(), SEED + 50), SEED + 50)
	const folded = foldStateV3(run)
	assert.deepEqual(folded.catchupPaidThrough, { block: SEED + 50, hash: H(SEED + 50) })
	assert.deepEqual(folded.followPaidRanges, [])
})

test('an unsettled pending row holds B just below it; its arrival and payment lets B move', () => {
	let s = runAt(load(), SEED + 50)
	s = commitScanProgressV3(s, { line: 'historical', okThrough: SEED + 50, entries: [row(1, SEED + 20)], okThroughHash: H(SEED + 50) })
	const held = foldStateV3(s)
	assert.equal(held.catchupPaidThrough?.block, SEED + 19)
	const paid = foldStateV3({ ...held, pending: [] })
	assert.equal(paid.catchupPaidThrough?.block, SEED + 50)
})

test('an open clJob intent holds its unpaid rows only; rows already paid in the intent do not block', () => {
	const intent = clJobIntent('broadcast', [{ block: SEED + 10, key: 10 }, { block: SEED + 30, key: 30 }], [10])
	const s = foldStateV3(scannedTo(runAt(load({ settleIntents: [intent] }), SEED + 50), SEED + 50))
	assert.equal(s.catchupPaidThrough?.block, SEED + 29)
})

test('a legacy open intent without clJob holds the watermark at B', () => {
	const legacy = { ...clJobIntent('prepared', [{ block: SEED + 3, key: 3 }]), clJob: undefined } as unknown as SettleIntent
	const s = foldStateV3(runAt(load({ settleIntents: [legacy] }), SEED + 50))
	assert.equal(s.catchupPaidThrough?.block, SEED)
})

test('held rows leave pending for exceptions and no longer block the watermark', () => {
	const held = KEY(5)
	let s = runAt(load({ metrics: { ...(disk().metrics as object), explicitHolds: { version: 1, frozen: [], held: [held] } } }), SEED + 50)
	s = commitScanProgressV3(s, { line: 'historical', okThrough: SEED + 50, entries: [row(5, SEED + 4)], okThroughHash: H(SEED + 50) })
	const folded = foldStateV3(s)
	assert.equal(folded.pending.length, 0)
	assert.equal(folded.exceptions?.[0]?.reason, 'held')
	assert.equal(folded.catchupPaidThrough?.block, SEED + 50)
})

test('planScanRangesV3 reads contiguous windows and jumps over paid follow ranges', () => {
	const s = runAt(load({ followPaidRanges: [{ from: SEED + 51, to: SEED + 80 }] }), SEED + 50)
	const plan = planScanRangesV3(s, SEED + 52, { confirmationDepth: 2, historicalChunk: 10, realtimeChunk: 40 })
	assert.deepEqual(plan.historical, { from: SEED + 1, to: SEED + 10 })
	assert.equal(plan.realtime, null, 'follow tip is head minus depth, which is A')
	const later = planScanRangesV3({ ...s, realtimeCursor: SEED + 50 }, SEED + 200, { confirmationDepth: 2, realtimeChunk: 40 })
	assert.deepEqual(later.realtime, { from: SEED + 81, to: SEED + 120 })
	assert.equal(later.realtimeCursor, SEED + 80)
})

test('commitScanProgressV3 never requeues excepted keys and refuses a backward cursor', () => {
	const s0 = runAt(load({ exceptions: [{ eventKey: KEY(7), blockNumber: SEED + 2, withdrawalIndex: 0, reason: 'parked' }] }), SEED + 50)
	const s1 = commitScanProgressV3(s0, { line: 'historical', okThrough: SEED + 5, entries: [row(7, SEED + 2), row(8, SEED + 4)], okThroughHash: H(SEED + 5) })
	assert.deepEqual(s1.pending.map((p) => p.eventKey), [KEY(8)])
	assert.throws(() => commitScanProgressV3(s1, { line: 'historical', okThrough: SEED + 1, entries: [] }), /CL_HISTORICAL_CURSOR_BACKWARD/)
})

test('disk image: no pending, refuses unknown top-level keys, round-trips intervals', () => {
	const s = foldStateV3(runAt(load({ followPaidRanges: [{ from: SEED + 60, to: SEED + 70 }] }), SEED + 50))
	const image = JSON.parse(JSON.stringify(toDiskV3(s)))
	assert.equal('pending' in image, false)
	const back = fromDiskV3(image, SEED)
	assert.deepEqual(back.catchupPaidThrough, s.catchupPaidThrough)
	assert.deepEqual(back.followPaidRanges, s.followPaidRanges)
	assert.throws(() => fromDiskV3({ ...image, pending: [] }, SEED), /CL_LEDGER_V3_UNKNOWN_KEY pending/)
})

test('disk view ignores counters and timestamps, and changes when B changes', () => {
	const s = scannedTo(runAt(load(), SEED + 50), SEED + 50)
	const counted = { ...s, metrics: { ...s.metrics, historicalBlocksScannedTotal: 999 }, updatedAt: 'later' }
	assert.equal(diskViewV3(counted), diskViewV3(s))
	const moved = foldStateV3(s)
	assert.notEqual(diskViewV3(moved), diskViewV3(s))
})

test('a credit that clears the last unsettled row changes the disk view at once (receipt written immediately)', () => {
	let s = runAt(load(), SEED + 50)
	s = commitScanProgressV3(s, { line: 'historical', okThrough: SEED + 50, entries: [row(1, SEED + 12)], okThroughHash: H(SEED + 50) })
	const before = diskViewV3(foldStateV3(s))
	const credited = foldStateV3({ ...s, pending: [] })
	assert.notEqual(diskViewV3(credited), before)
	assert.equal(credited.catchupPaidThrough?.block, SEED + 50)
})

test('reorgRollbackV3 trims pending and follow ranges above the cut and steps B down when it is above the cut', () => {
	let s = runAt(load({ followPaidRanges: [{ from: SEED + 51, to: SEED + 60 }] }), SEED + 50)
	s = commitScanProgressV3(s, { line: 'realtime', okThrough: SEED + 70, entries: [row(2, SEED + 55), row(3, SEED + 65)], okThroughHash: H(SEED + 70) })
	const cut = { blockNumber: SEED + 56, blockHash: H(999) }
	const rolled = reorgRollbackV3({ ...s, catchupPaidThrough: { block: SEED + 58, hash: H(58) } }, cut)
	assert.deepEqual(rolled.pending.map((p) => p.blockNumber), [SEED + 55])
	assert.equal(rolled.realtimeCursor, SEED + 56)
	assert.equal(rolled.catchupPaidThrough?.block, SEED + 56)
	assert.deepEqual(rolled.followPaidRanges, [], 'range 51..60 crosses the cut at 56 and is trimmed')
})
