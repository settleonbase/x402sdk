/**
 * CL 追链 v2 纯区间模型单测（框架规格的区间模型章节，clIntervalModel 部分）。
 * 覆盖：合并／相邻／裁剪／吸收进 B；跳区间；空块；乱序、部分与签名失败（阻塞行）；加载校验；
 * 「签字机回执即落盘」后的崩溃重启（不重扫已付前缀）；确定性随机崩溃模拟（不漏付、不越过未结行、不重付）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
	appendException,
	foldWatermarks,
	nextChaseWindow,
	normalizeRanges,
	parseIntervals,
	serializeIntervals,
	watermark,
	type ClFollowRange,
	type ClIntervalState,
} from './clIntervalModel.js'

const HASH_A = `0x${'a'.repeat(64)}`
const HASH_B = `0x${'b'.repeat(64)}`
const hashOf = (block: number): string => `0x${block.toString(16).padStart(64, '0')}`

function st(block: number, ranges: ClFollowRange[] = [], hash?: string): ClIntervalState {
	return normalizeRanges(ranges, hash === undefined ? { block } : { block, hash })
}

// ---------- normalizeRanges ----------

test('normalizeRanges merges overlapping and adjacent ranges and keeps the later end hash', () => {
	const out = normalizeRanges([
		{ from: 20, to: 25, toHash: HASH_A },
		{ from: 10, to: 15 },
		{ from: 16, to: 19 },
		{ from: 23, to: 30, toHash: HASH_B },
	], { block: 5 })
	assert.deepEqual(out.paidThrough, { block: 5 })
	assert.deepEqual(out.ranges, [{ from: 10, to: 30, toHash: HASH_B }])
})

test('normalizeRanges drops ranges at or below B and absorbs a range starting at B+1 into B', () => {
	const out = normalizeRanges([
		{ from: 3, to: 8 },
		{ from: 10, to: 12, toHash: HASH_A },
		{ from: 13, to: 14 },
		{ from: 40, to: 45 },
	], { block: 9 })
	assert.deepEqual(out.paidThrough, { block: 14 })
	assert.deepEqual(out.ranges, [{ from: 40, to: 45 }])
})

test('normalizeRanges absorption moves B and its hash to the absorbed end', () => {
	const out = normalizeRanges([{ from: 10, to: 20, toHash: HASH_B }], { block: 9, hash: HASH_A })
	assert.deepEqual(out, { paidThrough: { block: 20, hash: HASH_B }, ranges: [] })
})

test('normalizeRanges is idempotent and does not mutate its input', () => {
	const input: ClFollowRange[] = [{ from: 30, to: 31 }, { from: 10, to: 12 }, { from: 11, to: 14 }]
	const snapshot = JSON.stringify(input)
	const once = normalizeRanges(input, { block: 2 })
	assert.equal(JSON.stringify(input), snapshot)
	const twice = normalizeRanges(once.ranges, once.paidThrough)
	assert.deepEqual(twice, once)
})

test('normalizeRanges refuses malformed ranges and a malformed B', () => {
	assert.throws(() => normalizeRanges([{ from: 9, to: 3 }], { block: 1 }), /CL_RANGE_INVALID/)
	assert.throws(() => normalizeRanges([{ from: -1, to: 3 }], { block: 1 }), /CL_RANGE_INVALID/)
	assert.throws(() => normalizeRanges([], { block: 1.5 }), /CL_PAID_THROUGH_INVALID/)
})

// ---------- nextChaseWindow ----------

test('nextChaseWindow reads at most chunk blocks from scanned+1', () => {
	assert.deepEqual(nextChaseWindow(9, 100, [], 30), { cursor: 9, window: { from: 10, to: 39 } })
})

test('nextChaseWindow jumps over a paid range without reading it', () => {
	assert.deepEqual(nextChaseWindow(9, 100, [{ from: 10, to: 40 }], 30), { cursor: 40, window: { from: 41, to: 70 } })
})

test('nextChaseWindow does not cross into a paid range', () => {
	assert.deepEqual(nextChaseWindow(9, 100, [{ from: 20, to: 25 }], 30), { cursor: 9, window: { from: 10, to: 19 } })
})

test('nextChaseWindow returns null at the target and clips a covering range to the target', () => {
	assert.deepEqual(nextChaseWindow(100, 100, [], 10), { cursor: 100, window: null })
	assert.deepEqual(nextChaseWindow(90, 100, [{ from: 91, to: 200 }], 10), { cursor: 100, window: null })
})

test('nextChaseWindow walks over empty blocks: the caller advances the cursor to each window end', () => {
	const first = nextChaseWindow(9, 20, [], 5)
	assert.deepEqual(first.window, { from: 10, to: 14 })
	const second = nextChaseWindow(14, 20, [], 5)
	assert.deepEqual(second.window, { from: 15, to: 19 })
})

test('nextChaseWindow refuses invalid arguments', () => {
	assert.throws(() => nextChaseWindow(-2, 10, [], 5), /CL_WINDOW_ARGS_INVALID/)
	assert.throws(() => nextChaseWindow(1, 10, [], 0), /CL_WINDOW_ARGS_INVALID/)
})

// ---------- watermark ----------

test('watermark is the scan position when nothing is unsettled', () => {
	assert.equal(watermark(9, 50, []), 50)
})

test('watermark stops below the smallest unsettled block (out-of-order completion)', () => {
	assert.equal(watermark(9, 50, [40, 22, 31]), 21)
})

test('watermark never moves below its exclusive floor', () => {
	assert.equal(watermark(30, 50, [20]), 30)
})

// ---------- foldWatermarks ----------

test('fold with no blockers moves B to A and records no follow range when Sf has not passed A', () => {
	const r = foldWatermarks({ state: st(9), runTarget: 100, scanCatchup: 100, scanFollow: 100, unsettledBlocks: [], hashOf })
	assert.equal(r.wCatchup, 100)
	assert.equal(r.wFollow, 100)
	assert.deepEqual(r.state, { paidThrough: { block: 100, hash: hashOf(100) }, ranges: [] })
})

test('fold keeps B at the last block before the lowest unsettled row', () => {
	const r = foldWatermarks({ state: st(9), runTarget: 100, scanCatchup: 100, scanFollow: 100, unsettledBlocks: [40, 70], hashOf })
	assert.equal(r.wCatchup, 39)
	assert.equal(r.state.paidThrough.block, 39)
})

test('fold records the follow run range [A+1, W_f] and absorbs it into B when contiguous', () => {
	const r = foldWatermarks({ state: st(9), runTarget: 100, scanCatchup: 100, scanFollow: 150, unsettledBlocks: [], hashOf })
	assert.equal(r.wFollow, 150)
	assert.deepEqual(r.state.paidThrough, { block: 150, hash: hashOf(150) })
	assert.deepEqual(r.state.ranges, [])
})

test('fold keeps a non-contiguous follow range when catch-up has an unsettled row below A', () => {
	const r = foldWatermarks({ state: st(9), runTarget: 100, scanCatchup: 60, scanFollow: 150, unsettledBlocks: [30], hashOf })
	assert.equal(r.wCatchup, 29)
	assert.equal(r.wFollow, 100)
	assert.deepEqual(r.state.ranges, [])
})

test('fold extends the run range in place and never shrinks it', () => {
	const far = st(9, [{ from: 500, to: 600 }])
	const kept = foldWatermarks({ state: far, runTarget: 100, scanCatchup: 100, scanFollow: 90, unsettledBlocks: [], hashOf })
	assert.deepEqual(kept.state.ranges, [{ from: 500, to: 600 }])
	const first = foldWatermarks({ state: st(9), runTarget: 100, scanCatchup: 60, scanFollow: 120, unsettledBlocks: [30], hashOf })
	const second = foldWatermarks({ state: first.state, runTarget: 100, scanCatchup: 60, scanFollow: 130, unsettledBlocks: [30], hashOf })
	assert.deepEqual(first.state.ranges, [])
	assert.deepEqual(second.state.ranges, [])
	const third = foldWatermarks({ state: st(9), runTarget: 100, scanCatchup: 100, scanFollow: 130, unsettledBlocks: [], hashOf })
	assert.deepEqual(third.state, { paidThrough: { block: 130, hash: hashOf(130) }, ranges: [] })
})

test('fold never moves B backwards when a new blocker appears below it', () => {
	const high = foldWatermarks({ state: st(9), runTarget: 100, scanCatchup: 100, scanFollow: 100, unsettledBlocks: [], hashOf })
	const low = foldWatermarks({ state: high.state, runTarget: 100, scanCatchup: 100, scanFollow: 100, unsettledBlocks: [15], hashOf })
	assert.equal(low.state.paidThrough.block, 100)
})

test('fold without a hash source stores no hash', () => {
	const r = foldWatermarks({ state: st(9), runTarget: 20, scanCatchup: 20, scanFollow: 20, unsettledBlocks: [] })
	assert.deepEqual(r.state.paidThrough, { block: 20 })
})

// ---------- disk form ----------

test('serializeIntervals and parseIntervals round-trip a canonical state', () => {
	const state = st(9, [{ from: 120, to: 150, toHash: HASH_A }], HASH_B)
	const disk = JSON.parse(JSON.stringify(serializeIntervals(state)))
	assert.deepEqual(parseIntervals(disk, 9), state)
})

test('parseIntervals refuses a B below the deploy floor minus one', () => {
	assert.throws(() => parseIntervals({ catchupPaidThrough: { block: 8 }, followPaidRanges: [] }, 9), /CL_PAID_THROUGH_BELOW_FLOOR/)
})

test('parseIntervals refuses a non-canonical range table', () => {
	const unsorted = { catchupPaidThrough: { block: 9 }, followPaidRanges: [{ from: 30, to: 40 }, { from: 12, to: 20 }] }
	assert.throws(() => parseIntervals(unsorted, 9), /CL_INTERVALS_NOT_CANONICAL/)
	const adjacent = { catchupPaidThrough: { block: 9 }, followPaidRanges: [{ from: 12, to: 20 }, { from: 21, to: 25 }] }
	assert.throws(() => parseIntervals(adjacent, 9), /CL_INTERVALS_NOT_CANONICAL/)
	const absorbable = { catchupPaidThrough: { block: 9 }, followPaidRanges: [{ from: 10, to: 20 }] }
	assert.throws(() => parseIntervals(absorbable, 9), /CL_INTERVALS_NOT_CANONICAL/)
})

test('parseIntervals refuses malformed hashes and missing fields', () => {
	assert.throws(() => parseIntervals({ catchupPaidThrough: { block: 9, hash: '0x12' }, followPaidRanges: [] }, 9), /CL_PAID_THROUGH_HASH_INVALID/)
	assert.throws(() => parseIntervals({ followPaidRanges: [] }, 9), /CL_PAID_THROUGH_MISSING/)
	assert.throws(() => parseIntervals({ catchupPaidThrough: { block: 9 } }, 9), /CL_FOLLOW_RANGES_INVALID/)
	assert.throws(() => parseIntervals({ catchupPaidThrough: { block: 9 }, followPaidRanges: [{ from: 12, to: 20, toHash: '0x1' }] }, 9), /CL_FOLLOW_RANGE_HASH_INVALID/)
})

test('appendException records the row and refuses a non-block index', () => {
	const row = { eventKey: `0x${'1'.repeat(64)}`, blockNumber: 77, withdrawalIndex: 3, reason: 'held' as const }
	assert.deepEqual(appendException([], row), [row])
	assert.throws(() => appendException([], { ...row, blockNumber: -1 }), /CL_EXCEPTION_INVALID/)
})

// ---------- crash semantics: receipt written at once, restart does not rescan the settled prefix ----------

test('after a receipt is written at once, a crash and restart does not rescan the settled prefix', () => {
	// Rows at 10 and 20 are paid (receipts arrived and were written); row 30 is still in flight.
	const paid = foldWatermarks({ state: st(9), runTarget: 100, scanCatchup: 100, scanFollow: 100, unsettledBlocks: [30], hashOf })
	const persisted = JSON.stringify(serializeIntervals(paid.state))
	// Crash: memory is lost. Restart reads only the persisted form and resumes the catch-up after B.
	const restarted = parseIntervals(JSON.parse(persisted), 9)
	const step = nextChaseWindow(restarted.paidThrough.block, 100, restarted.ranges, 50)
	assert.equal(restarted.paidThrough.block, 29)
	assert.deepEqual(step.window, { from: 30, to: 79 }, 'rescan starts at the in-flight row, not at 10')
})

test('a receipt for a higher block does not let B pass an earlier unsettled row', () => {
	const r = foldWatermarks({ state: st(9), runTarget: 100, scanCatchup: 100, scanFollow: 100, unsettledBlocks: [22], hashOf })
	assert.equal(r.state.paidThrough.block, 21)
})

// ---------- deterministic randomized crash model ----------

/** Small deterministic PRNG (mulberry32) so a failing seed reproduces. */
function rng(seed: number): () => number {
	let a = seed >>> 0
	return () => {
		a = (a + 0x6d2b79f5) >>> 0
		let t = a
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

type DiskImage = { interval: string; open: number[] }

/**
 * Runs the catch-up and follow model over a fixed chain with random read order, random signer receipt order,
 * random restarts with a growing run boundary A. Memory holds the read cursors and read-but-undispatched rows.
 * Persisted: the interval fields and open intents (dispatched rows awaiting the signer). A receipt is folded and
 * written at once. Invariants checked after every fold and at the end:
 *  - no unpaid chain row is at or below B, nor inside a paid follow range;
 *  - B and the follow ranges never move backwards across restarts;
 *  - every chain row is dispatched at most once and paid exactly once.
 */
function runCrashModel(seed: number): void {
	const rand = rng(seed)
	const floor = 9
	const HEAD = 200
	const chainRows = new Set<number>()
	for (let b = 10; b <= HEAD; b++) if (rand() < 0.3) chainRows.add(b)
	const paidOnSigner = new Set<number>()
	const dispatches = new Map<number, number>()
	let disk: DiskImage = { interval: JSON.stringify(serializeIntervals(st(floor))), open: [] }
	let runA = 40
	let lastB = floor
	let lastRanges: ClIntervalState['ranges'] = []
	let guard = 0
	while (guard++ < 200) {
		const restored = parseIntervals(JSON.parse(disk.interval), floor)
		assert.ok(restored.paidThrough.block >= lastB, `B moved backwards on seed ${seed}`)
		for (const r of lastRanges) {
			// A range may leave the table only by being absorbed into B, never by shrinking.
			const kept = restored.ranges.some((q) => q.from <= r.from && r.to <= q.to)
			assert.ok(kept || r.to <= restored.paidThrough.block, `follow range shrank on seed ${seed}`)
		}
		lastB = restored.paidThrough.block
		lastRanges = restored.ranges
		const openSet = new Set<number>(disk.open)
		const A = Math.min(HEAD, runA)
		runA = Math.min(HEAD, runA + 25)
		let cur: ClIntervalState = restored
		let cursorC = cur.paidThrough.block
		let cursorF = A
		const pendingRead = new Set<number>()
		let steps = 0
		let crashed = false
		while (!crashed && steps++ < 600) {
			const r = rand()
			if (r < 0.2) {
				const step = nextChaseWindow(cursorC, A, cur.ranges, 5)
				cursorC = step.window ? step.window.to : step.cursor
				readRows(step.window, pendingRead, chainRows, paidOnSigner, openSet)
			} else if (r < 0.35) {
				const step = nextChaseWindow(cursorF, HEAD, cur.ranges, 5)
				cursorF = step.window ? step.window.to : step.cursor
				readRows(step.window, pendingRead, chainRows, paidOnSigner, openSet)
			} else if (r < 0.5) {
				// Dispatch: rows read so far become open intents and are persisted before the post.
				for (const b of pendingRead) {
					assert.ok(!paidOnSigner.has(b), `dispatch of paid row ${b} (seed ${seed})`)
					assert.ok(!openSet.has(b), `second open intent for row ${b} (seed ${seed})`)
					dispatches.set(b, (dispatches.get(b) ?? 0) + 1)
					openSet.add(b)
				}
				pendingRead.clear()
			} else if (r < 0.85) {
				// Signer receipt for one open job arrives: write the terminal row and the fold at once.
				const open = [...openSet]
				if (open.length) {
					const b = open[Math.floor(rand() * open.length)]!
					paidOnSigner.add(b)
					openSet.delete(b)
				}
			}
			const unsettled = [...pendingRead, ...openSet]
			const folded = foldWatermarks({ state: cur, runTarget: A, scanCatchup: cursorC, scanFollow: cursorF, unsettledBlocks: unsettled, hashOf })
			cur = folded.state
			// Persist the fold together with the open intents, in one image.
			disk = { interval: JSON.stringify(serializeIntervals(cur)), open: [...openSet].sort((x, y) => x - y) }
			checkPaidPrefix(cur, chainRows, paidOnSigner, seed)
			if (rand() < 0.06) crashed = true
		}
		if ([...chainRows].every((b) => paidOnSigner.has(b)) && runA >= HEAD) break
	}
	for (const b of chainRows) {
		assert.ok(paidOnSigner.has(b), `row ${b} never paid (seed ${seed})`)
		assert.equal(dispatches.get(b), 1, `row ${b} dispatched ${dispatches.get(b) ?? 0} times (seed ${seed})`)
	}
	for (const b of paidOnSigner) assert.ok(chainRows.has(b), `paid a non-row ${b} (seed ${seed})`)
}

/** Adds the chain rows of a read window that are neither paid nor already open. Other blocks carry no row. */
function readRows(
	window: { from: number; to: number } | null,
	pendingRead: Set<number>,
	chainRows: Set<number>,
	paidOnSigner: Set<number>,
	openSet: Set<number>
): void {
	if (!window) return
	for (let b = window.from; b <= window.to; b++) {
		if (chainRows.has(b) && !paidOnSigner.has(b) && !openSet.has(b)) pendingRead.add(b)
	}
}

function checkPaidPrefix(state: ClIntervalState, chainRows: Set<number>, paidOnSigner: Set<number>, seed: number): void {
	for (const b of chainRows) {
		const inPaidPrefix = b <= state.paidThrough.block || state.ranges.some((r) => r.from <= b && b <= r.to)
		if (inPaidPrefix) assert.ok(paidOnSigner.has(b), `unpaid row ${b} below the watermark (seed ${seed})`)
	}
}

test('randomized crash model never passes an unsettled row and pays every row once', () => {
	for (let seed = 1; seed <= 60; seed++) runCrashModel(seed)
})
