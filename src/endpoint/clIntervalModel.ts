/**
 * CL 追链 v2 纯区间模型（框架 §2、§3；Peter 2026-12-05 批准的 §5 修改：签字机回执到达即落盘）。
 *
 * 无 IO、无 RPC，只做区间与水位算术，供 reporter 与离线迁移脚本共用。
 *
 * 语义：
 * - paidThrough（B）：追链已支付的最后块，只增不减。其下全部事件均已付（或已消费、或已写 exceptions）。
 * - ranges（跟链已付区间）：闭区间 [from,to]，排序、互不重叠且互不相邻；全部 > B。
 * - 水位 = min(扫描位, 最小阻塞块 − 1)。阻塞块为未结行与开放 intent 持有的键所在块。
 */

export type ClBlockRef = { block: number; hash?: string }
export type ClFollowRange = { from: number; to: number; toHash?: string }
export type ClIntervalState = { paidThrough: ClBlockRef; ranges: ClFollowRange[] }

export const CL_CATCHUP_LEDGER_VERSION = 3 as const

/** Canonical JSON shape of a 0x-prefixed 32-byte block hash. */
const BLOCK_HASH_RE = /^0x[0-9a-fA-F]{64}$/

function isBlock(n: unknown): n is number {
	return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
}

function blockRef(block: number, hash: string | undefined): ClBlockRef {
	return hash === undefined ? { block } : { block, hash }
}

function followRange(from: number, to: number, toHash: string | undefined): ClFollowRange {
	return toHash === undefined ? { from, to } : { from, to, toHash }
}

function assertRange(r: ClFollowRange): void {
	if (!isBlock(r.from) || !isBlock(r.to) || r.from > r.to) throw new Error(`CL_RANGE_INVALID ${JSON.stringify(r)}`)
}

/**
 * Canonicalize follow ranges against B: sort, merge overlapping or adjacent ranges, drop ranges at or below B,
 * and absorb a range that starts at or below B+1 into B (B only moves forward here).
 * Returns the canonical state; the input is not mutated.
 */
export function normalizeRanges(ranges: readonly ClFollowRange[], paidThrough: ClBlockRef): ClIntervalState {
	if (!isBlock(paidThrough.block)) throw new Error('CL_PAID_THROUGH_INVALID')
	for (const r of ranges) assertRange(r)
	const sorted = ranges.map((r) => followRange(r.from, r.to, r.toHash)).sort((a, b) => a.from - b.from || a.to - b.to)
	const merged: ClFollowRange[] = []
	for (const r of sorted) {
		const last = merged[merged.length - 1]
		if (last && r.from <= last.to + 1) {
			if (r.to > last.to) merged[merged.length - 1] = followRange(last.from, r.to, r.toHash)
			continue
		}
		merged.push(r)
	}
	let paid = blockRef(paidThrough.block, paidThrough.hash)
	const out: ClFollowRange[] = []
	for (const r of merged) {
		if (r.to <= paid.block) continue
		if (r.from <= paid.block + 1) {
			paid = blockRef(r.to, r.toHash)
			continue
		}
		out.push(r)
	}
	return { paidThrough: paid, ranges: out }
}

/**
 * Catch-up / follow scan step over already paid follow ranges.
 * `scanned` is the scan position (inclusive: every block <= scanned is settled or skipped).
 * If the next block falls inside a paid range the cursor jumps to that range's end (clipped to target) without any read.
 * `window` is the next inclusive block range to read (at most `chunk` blocks, not crossing a paid range), or null when
 * nothing remains up to `target`.
 */
export function nextChaseWindow(
	scanned: number,
	target: number,
	ranges: readonly ClFollowRange[],
	chunk: number
): { cursor: number; window: { from: number; to: number } | null } {
	if (!isBlock(scanned) || !isBlock(target) || !Number.isSafeInteger(chunk) || chunk < 1) {
		throw new Error('CL_WINDOW_ARGS_INVALID')
	}
	let cursor = scanned
	for (;;) {
		const start = cursor + 1
		const covering = ranges.find((r) => r.from <= start && start <= r.to)
		if (start > target || !covering) break
		cursor = Math.min(covering.to, target)
	}
	const start = cursor + 1
	if (start > target) return { cursor, window: null }
	let to = Math.min(target, start + chunk - 1)
	const following = ranges.find((r) => r.from > start)
	if (following && following.from <= to) to = following.from - 1
	return { cursor, window: { from: start, to } }
}

/**
 * Watermark: min(scanned, smallest unsettled block − 1), never below fromExclusive (the watermark only moves forward).
 */
export function watermark(fromExclusive: number, scanned: number, unsettledBlocks: Iterable<number>): number {
	let w = scanned
	for (const b of unsettledBlocks) {
		if (!isBlock(b)) throw new Error('CL_UNSETTLED_BLOCK_INVALID')
		if (b - 1 < w) w = b - 1
	}
	return Math.max(fromExclusive, w)
}

export type FoldInput = {
	state: ClIntervalState
	/** A: end of this run's catch-up window. Follow paid ranges of this run start at A+1. */
	runTarget: number
	/** Sc: catch-up scan position in memory (clipped to A). */
	scanCatchup: number
	/** Sf: follow scan position in memory. */
	scanFollow: number
	/** Blocks of every unsettled row: pending rows and keys held by open intents. */
	unsettledBlocks: readonly number[]
	/** Canonical block hash for a watermark block, when known. Missing hashes are stored as absent. */
	hashOf?: (block: number) => string | undefined
}

export type FoldResult = { state: ClIntervalState; wCatchup: number; wFollow: number }

/**
 * Recompute both watermarks after a mutation (框架 §3):
 * - B1 = W_c = watermark(B, min(Sc, A), unsettled); B only moves forward.
 * - A1 = W_f = watermark(A, Sf, unsettled); when W_f >= A+1 the run range [A+1, W_f] is extended in place.
 * The result is normalized against B. Throws if a watermark would move backwards.
 */
export function foldWatermarks(input: FoldInput): FoldResult {
	const { state, runTarget: A } = input
	if (!isBlock(A)) throw new Error('CL_RUN_TARGET_INVALID')
	const hashOf = input.hashOf ?? (() => undefined)
	const prevB = state.paidThrough.block
	const wCatchup = watermark(prevB, Math.min(input.scanCatchup, A), input.unsettledBlocks)
	const wFollow = watermark(A, input.scanFollow, input.unsettledBlocks)
	let ranges = state.ranges
	if (wFollow >= A + 1) {
		const existing = ranges.find((r) => r.from === A + 1)
		if (!existing || wFollow > existing.to) {
			const others = ranges.filter((r) => r.from !== A + 1)
			ranges = [...others, followRange(A + 1, wFollow, hashOf(wFollow))]
		}
	}
	const paid = wCatchup > prevB ? blockRef(wCatchup, hashOf(wCatchup)) : state.paidThrough
	const next = normalizeRanges(ranges, paid)
	if (next.paidThrough.block < prevB) throw new Error('CL_B_MOVED_BACKWARDS')
	return { state: next, wCatchup, wFollow }
}

/** Canonical disk form of the two interval fields. Hashes are optional. */
export function serializeIntervals(state: ClIntervalState): {
	catchupPaidThrough: ClBlockRef
	followPaidRanges: ClFollowRange[]
} {
	return {
		catchupPaidThrough: blockRef(state.paidThrough.block, state.paidThrough.hash),
		followPaidRanges: state.ranges.map((r) => followRange(r.from, r.to, r.toHash)),
	}
}

/**
 * Load the interval fields of a v3 ledger. The disk form must already be canonical (sorted, disjoint, non-adjacent,
 * all above B). B must be at least minBlock (deploy floor minus one). Anything else is refused.
 */
export function parseIntervals(raw: { catchupPaidThrough?: unknown; followPaidRanges?: unknown }, minBlock: number): ClIntervalState {
	const paidRaw = raw.catchupPaidThrough as { block?: unknown; hash?: unknown } | undefined
	if (!paidRaw || typeof paidRaw !== 'object' || Array.isArray(paidRaw)) throw new Error('CL_PAID_THROUGH_MISSING')
	if (!isBlock(paidRaw.block) || paidRaw.block < minBlock) throw new Error('CL_PAID_THROUGH_BELOW_FLOOR')
	if (paidRaw.hash !== undefined && (typeof paidRaw.hash !== 'string' || !BLOCK_HASH_RE.test(paidRaw.hash))) {
		throw new Error('CL_PAID_THROUGH_HASH_INVALID')
	}
	if (!Array.isArray(raw.followPaidRanges)) throw new Error('CL_FOLLOW_RANGES_INVALID')
	const ranges: ClFollowRange[] = raw.followPaidRanges.map((item) => {
		const r = item as { from?: unknown; to?: unknown; toHash?: unknown }
		if (!r || typeof r !== 'object' || !isBlock(r.from) || !isBlock(r.to)) throw new Error('CL_FOLLOW_RANGE_INVALID')
		if (r.toHash !== undefined && (typeof r.toHash !== 'string' || !BLOCK_HASH_RE.test(r.toHash))) {
			throw new Error('CL_FOLLOW_RANGE_HASH_INVALID')
		}
		return followRange(r.from, r.to, r.toHash as string | undefined)
	})
	const state: ClIntervalState = { paidThrough: blockRef(paidRaw.block, paidRaw.hash as string | undefined), ranges }
	for (const r of ranges) assertRange(r)
	const canonical = normalizeRanges(ranges, state.paidThrough)
	if (JSON.stringify(canonical) !== JSON.stringify(state)) throw new Error('CL_INTERVALS_NOT_CANONICAL')
	return state
}

/** Exceptions are durable rows that left the pending queue without payment proof (overcap, held, frozen, parked). */
export const CL_EXCEPTIONS_ALERT_ROWS = 1000
export const CL_EXCEPTIONS_REFUSE_ROWS = 100_000
export type ClExceptionReason = 'overcap' | 'held' | 'frozen' | 'parked'
export type ClExceptionRow = { eventKey: string; blockNumber: number; withdrawalIndex: number; reason: ClExceptionReason }

export function appendException(rows: readonly ClExceptionRow[], row: ClExceptionRow): ClExceptionRow[] {
	if (!isBlock(row.blockNumber) || !isBlock(row.withdrawalIndex)) throw new Error('CL_EXCEPTION_INVALID')
	if (rows.length >= CL_EXCEPTIONS_REFUSE_ROWS) throw new Error('CL_EXCEPTIONS_CAP_REACHED')
	return [...rows, row]
}
