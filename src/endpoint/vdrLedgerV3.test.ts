/**
 * CL 追链 v2 ledger (version 3) pure functions in vdrDualCursor.ts (framework §1–§4, §6). No RPC, no files.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildClJobPayment } from './vdrPayoutSigner.js'
import {
	commitScanProgressV3,
	diskViewV3,
	foldStateV3,
	fromDiskV3,
	ledgerSizeStatus,
	markIntentUncertain,
	planScanRangesV3,
	prepareClJobIntent,
	pruneSettledIntents,
	reorgRollbackV3,
	rollbackScanToV3,
	startRunV3,
	toDiskV3,
	withdrawalEventKey,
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

/** Synthetic intents are injected into memory: a disk load now refuses malformed intents (see clLedgerV3Load.test.ts). */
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
	const s = foldStateV3(scannedTo(runAt({ ...load(), settleIntents: [intent] }, SEED + 50), SEED + 50))
	assert.equal(s.catchupPaidThrough?.block, SEED + 29)
})

test('a legacy open intent without clJob holds the watermark at B', () => {
	const legacy = { ...clJobIntent('prepared', [{ block: SEED + 3, key: 3 }]), clJob: undefined } as unknown as SettleIntent
	const s = foldStateV3(runAt({ ...load(), settleIntents: [legacy] }, SEED + 50))
	assert.equal(s.catchupPaidThrough?.block, SEED)
})

test('held rows leave pending for exceptions and, as unpaid rows, hold B just below them', () => {
	const held = KEY(5)
	let s = runAt(load({ metrics: { ...(disk().metrics as object), explicitHolds: { version: 1, frozen: [], held: [held] } } }), SEED + 50)
	s = commitScanProgressV3(s, { line: 'historical', okThrough: SEED + 50, entries: [row(5, SEED + 4)], okThroughHash: H(SEED + 50) })
	const folded = foldStateV3(s)
	assert.equal(folded.pending.length, 0)
	assert.equal(folded.exceptions?.[0]?.reason, 'held')
	assert.equal(folded.catchupPaidThrough?.block, SEED + 3)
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

test('rollbackScanToV3 moves both scan positions to the cut and keeps the paid prefix, the boundary, the follow ranges and the pending rows', () => {
	const run = runAt(load({ followPaidRanges: [{ from: SEED + 51, to: SEED + 60 }] }), SEED + 50)
	const scanned = { ...run, historicalCursor: SEED + 58, realtimeCursor: SEED + 62 }
	const rolled = rollbackScanToV3(scanned, SEED + 56)
	assert.equal(rolled.historicalCursor, SEED + 56)
	assert.equal(rolled.realtimeCursor, SEED + 56)
	assert.equal(rolled.catchupPaidThrough, scanned.catchupPaidThrough, 'the paid prefix is kept')
	assert.equal(rolled.boundaryH, scanned.boundaryH, 'the boundary is kept')
	assert.equal(rolled.followPaidRanges, scanned.followPaidRanges, 'the paid follow ranges are kept')
	assert.equal(rolled.pending, scanned.pending, 'the pending rows are kept')
	assert.equal(rollbackScanToV3(scanned, SEED + 99), scanned, 'a cut above both positions changes nothing: the same object')
	// A cut below the paid prefix is raised to it: neither position goes below the paid prefix, and the paid prefix itself does not move.
	const paidBlock = scanned.catchupPaidThrough!.block
	const raised = rollbackScanToV3(scanned, paidBlock - 1)
	assert.equal(raised.historicalCursor, paidBlock, 'the catch-up position stops at the paid prefix')
	assert.equal(raised.realtimeCursor, paidBlock, 'the follow position stops at the paid prefix')
	assert.equal(raised.catchupPaidThrough, scanned.catchupPaidThrough, 'the paid prefix is kept')
})

// ---- CL 追链 v2: intent pruning, signer-proof credit, load-time refusal ----

const BENEFICIARY_R5 = `0x${'33'.repeat(20)}`

/** A real autonomous CL job intent over withdrawals (block, index); the keys are the chain's own withdrawal event keys. */
function realClJobIntent(rows: Array<{ block: number; index: number }>, status: 'prepared' | 'confirmed' = 'prepared'): SettleIntent {
	const keys = rows.map((r) => withdrawalEventKey(r.block, r.index))
	const payment = buildClJobPayment({
		keyArray: 'test-key-array',
		to: `0x${'5a'.repeat(20)}`,
		guardianIds: rows.map(() => 1n),
		amounts: rows.map(() => 1_000_000n),
		eventKeys: keys,
		clSourceRows: rows.map((r) => ({ blockNumber: r.block, withdrawalIndex: r.index, beneficiary: BENEFICIARY_R5 })),
	})
	const intent = prepareClJobIntent(payment, rows.map((r, i) => ({
		guardianId: '1', amount: '1000000', eventKey: keys[i]!, blockNumber: r.block, withdrawalIndex: r.index, scanLine: 'historical' as const,
	})))
	if (status === 'prepared') return intent
	return { ...intent, status: 'confirmed', clJob: { ...intent.clJob!, paidRows: rows.map((r, i) => ({ eventKey: keys[i]!, txHash: H(7), blockNumber: r.block, blockHash: H(r.block) })) } }
}

test('M-2: a confirmed intent whose every block is at or below B is pruned by the fold; an intent with a block above B is kept', () => {
	const settled = realClJobIntent([{ block: SEED - 5, index: 0 }], 'confirmed')
	const live = realClJobIntent([{ block: SEED + 40, index: 0 }], 'confirmed')
	const s = foldStateV3(runAt(load({ settleIntents: [settled, live] }), SEED + 50))
	assert.deepEqual(s.settleIntents.map((i) => i.intentId), [live.intentId], 'only the settled intent leaves the ledger')
	assert.equal(s.catchupPaidThrough?.block, SEED, 'the scan has not reached the rows, so B stays put')
})

test('M-2: a confirmed intent inside a paid follow range is pruned; a signer permit still names its intent, so it is kept', () => {
	const inRange = realClJobIntent([{ block: SEED + 10, index: 0 }], 'confirmed')
	const permitted = realClJobIntent([{ block: SEED + 12, index: 0 }], 'confirmed')
	const control = { stop: false, permit: { id: 'p1', status: 'consumed' as const, intentId: permitted.intentId, idempotencyKey: permitted.idempotencyKey, requestFingerprint: permitted.requestFingerprint } }
	const kept = pruneSettledIntents([inRange, permitted], SEED, [{ from: SEED + 1, to: SEED + 20 }], control)
	assert.deepEqual(kept.map((i) => i.intentId), [permitted.intentId], 'the range prunes; the permit keeps its own intent')
})

test('M-2: a prune survives a restart: the disk image loads again and folds to the same state, with no pending row from the pruned intent', () => {
	const settled = realClJobIntent([{ block: SEED - 1, index: 0 }], 'confirmed')
	const folded = foldStateV3(runAt(load({ settleIntents: [settled] }), SEED + 50))
	assert.equal(folded.settleIntents.length, 0)
	const again = fromDiskV3(JSON.parse(JSON.stringify(toDiskV3(folded))) as Record<string, unknown>, SEED)
	assert.equal(foldStateV3(again), again, 'a reloaded pruned ledger is already folded')
	assert.equal(again.pending.length, 0)
})

test('M-2 size: ledgers warn above 4 MB and refuse new scans above 64 MB', () => {
	assert.equal(ledgerSizeStatus(1024), 'ok')
	assert.equal(ledgerSizeStatus(4 * 1024 * 1024 + 1), 'warn')
	assert.equal(ledgerSizeStatus(64 * 1024 * 1024 + 1), 'refuse_scan')
})

test('M-3: a skeletal open intent in a v3 ledger is refused at load (not a fold input)', () => {
	assert.throws(() => load({ settleIntents: [{ status: 'prepared' }] }), /STATE_INTENT_INVALID/)
})

test('M-3: a number in settleIntents is refused at load', () => {
	assert.throws(() => load({ settleIntents: [{ status: 'prepared' }, 7] }), /STATE_INTENT_INVALID/)
})

test('M-3: a clJob intent whose source row does not match its key is refused at load', () => {
	const bad = realClJobIntent([{ block: SEED + 2, index: 0 }], 'prepared')
	const tampered = { ...bad, eventKeys: [withdrawalEventKey(SEED + 9, 0)] }
	assert.throws(() => load({ settleIntents: [tampered] }), /STATE_INTENT_INVALID/)
})

test('M-3: an exception row with an unknown reason, or a negative block, is refused at load', () => {
	assert.throws(() => load({ exceptions: [{ eventKey: KEY(7), blockNumber: SEED + 2, withdrawalIndex: 0, reason: 'lost' }] }), /STATE_EXCEPTION_INVALID/)
	assert.throws(() => load({ exceptions: [{ eventKey: KEY(7), blockNumber: -1, withdrawalIndex: 0, reason: 'held' }] }), /STATE_EXCEPTION_INVALID/)
})

test('M-3: a signer control whose consumed permit has no matching durable intent is refused at load', () => {
	const control = { stop: false, permit: { id: 'p1', status: 'consumed', intentId: 'intent:0000000000000000', idempotencyKey: `vdr-settle:0x${'ab'.repeat(32)}`, requestFingerprint: H(9) } }
	assert.throws(() => load({ signerControl: control }), /STATE_SIGNER_CONTROL_INVALID/)
	assert.throws(() => load({ signerControl: { stop: 'yes' } }), /STATE_SIGNER_CONTROL_INVALID/)
})

test('M-3 positive control: a valid real clJob intent and a valid exception row load', () => {
	const ok = realClJobIntent([{ block: SEED + 2, index: 0 }], 'prepared')
	const s = load({ settleIntents: [ok], exceptions: [{ eventKey: KEY(7), blockNumber: SEED + 2, withdrawalIndex: 0, reason: 'parked' }] })
	assert.equal(s.settleIntents.length, 1)
	assert.equal(s.exceptions?.length, 1)
})

test('M-3 positive control: a clJob intent that ACK-lost reconciliation marked uncertain reloads from disk', () => {
	const intent = realClJobIntent([{ block: SEED + 2, index: 0 }], 'prepared')
	const uncertain = markIntentUncertain({ ...load({ settleIntents: [intent] }) }, intent.idempotencyKey, 'receipt_unknown_ack_lost')
	const again = fromDiskV3(JSON.parse(JSON.stringify(toDiskV3(uncertain))) as Record<string, unknown>, SEED)
	assert.equal(again.settleIntents[0]?.status, 'uncertain')
})

/**
 * A parent of a gas-limit shrink: `paid` and `handed` are row positions of a three-row batch. The handed-off rows moved to successor
 * intents (protocol 56); without any they are not listed at all.
 */
function shrunkParent(status: SettleIntent['status'], paid: number[], handed: number[]): SettleIntent {
	const intent = realClJobIntent([0, 1, 2].map((index) => ({ block: SEED + 2, index })))
	const keys = intent.eventKeys
	return {
		...intent,
		status,
		clJob: {
			...intent.clJob!,
			paidRows: paid.map((i) => ({ eventKey: keys[i]!, txHash: H(7), blockNumber: SEED + 2, blockHash: H(SEED + 2) })),
			...(handed.length ? { handedOffKeys: handed.map((i) => keys[i]!) } : {}),
		},
	}
}

test('gas-limit shrink: a failed parent whose rows are paid or handed off to successors loads; an open parent may hold handed-off rows', () => {
	assert.doesNotThrow(() => load({ settleIntents: [shrunkParent('failed', [0], [1, 2])] }))
	assert.doesNotThrow(() => load({ settleIntents: [shrunkParent('failed', [], [0, 1, 2])] }))
	assert.doesNotThrow(() => load({ settleIntents: [shrunkParent('broadcast', [], [2])] }))
})

test('gas-limit shrink: a handed-off key must be an open key of the intent, listed once, never a paid row; a prepared parent holds none', () => {
	assert.throws(() => load({ settleIntents: [shrunkParent('broadcast', [], [2, 2])] }), /invalid CL handed-off key/, 'listed once')
	assert.throws(() => load({ settleIntents: [shrunkParent('broadcast', [0], [0])] }), /invalid CL handed-off key/, 'a paid row cannot also be handed off')
	assert.throws(() => load({ settleIntents: [shrunkParent('prepared', [], [2])] }), /CL job status disagrees/, 'a prepared parent holds no handed-off rows')
	const parent = shrunkParent('broadcast', [], [2])
	assert.throws(() => load({ settleIntents: [{ ...parent, clJob: { ...parent.clJob!, handedOffKeys: [H(99)] } }] }), /invalid CL handed-off key/, 'an unknown key')
	assert.throws(() => load({ settleIntents: [{ ...parent, clJob: { ...parent.clJob!, handedOffKeys: [] } }] }), /handedOffKeys invalid/, 'an empty list is refused')
})

test('gas-limit shrink: once every row is paid, skipped or handed off, the parent must be failed; failed with a paid row and open rows needs handed-off rows', () => {
	assert.throws(() => load({ settleIntents: [shrunkParent('broadcast', [0], [1, 2])] }), /CL job status disagrees/, 'a broadcast parent with no open row left')
	assert.throws(() => load({ settleIntents: [shrunkParent('failed', [0], [])] }), /CL job status disagrees/, 'failed with a paid row and open rows, and no handed-off rows, is refused')
})
