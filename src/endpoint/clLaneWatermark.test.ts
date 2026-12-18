/**
 * CLS8e：车道行与已付水位离线对照（仅本地，不联网，不读链，签字机为本文件内的内存与边车桩）。
 * 断言对象是落盘后的已付 B（toDiskV3 的 catchupPaidThrough）与已付区间（followPaidRanges），不是扫描游标。
 * 车道行的水位输入与产品一致：foldStateV3(state, 池车道与项目车道的块 ∪ 提现边车未结算块)，见 validatorClRewardPayoutReporter.ts 的 unpaidLaneBlocks。
 * 每格同时跑「名单内 stale → 矿池车道」与「名单外 stale → 项目钱包车道」两路。B 与区间对车道身份无关，两路应得同一结果。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { CL_WITHDRAW_CHAIN_ID, type WithdrawBatchRow } from './clWithdrawBatch'
import { WithdrawIntentSidecar, type WithdrawIntentRecord } from './clWithdrawIntents'
import {
	commitScanProgressV3,
	explicitHoldSets,
	foldStateV3,
	fromDiskV3,
	holdEventKeys,
	startRunV3,
	toDiskV3,
	withdrawalEventKey,
	type DualCursorState,
	type PendingEntryJson,
} from './vdrDualCursor'

const SEED = 2_009_199
const A = SEED + 50
const VDR = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const HEADER_ID = 'c0ffee00c0ffee00c0ffee00c0ffee00'
const POOL = '0x32bE583C8e778FFfC5107BF34820c2B225336201'
const PROJECT = '0x12621b7b90d2a8b1911eEA9B1755C78D7D213464'
const H = (n: number) => `0x${n.toString(16).padStart(64, '0')}`

type Lane = 'pool' | 'project'
type Row = { eventKey: string; block: number; idx: number; lane: Lane }
type Segment = 'catchup' | 'follow'
type Ctx = { dir: string; file: string; sidecar: WithdrawIntentSidecar; state: DualCursorState; lanes: Row[] }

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

function openSidecar(file: string): WithdrawIntentSidecar {
	let sidecar = WithdrawIntentSidecar.open(file, CL_WITHDRAW_CHAIN_ID, VDR)
	if (sidecar.header === null) {
		sidecar.writeHeader(HEADER_ID)
		sidecar = WithdrawIntentSidecar.open(file, CL_WITHDRAW_CHAIN_ID, VDR)
	}
	return sidecar
}

function run(state: DualCursorState): DualCursorState {
	const started = startRunV3(state, { blockNumber: A, blockHash: H(A) })
	assert.equal(started.held, false)
	return started.state
}

function newCtx(tag: string): Ctx {
	const dir = mkdtempSync(path.join(tmpdir(), `cls8e-${tag}-`))
	const file = path.join(dir, 'state.json.withdraw-intents.jsonl')
	return { dir, file, sidecar: openSidecar(file), state: run(fromDiskV3(disk(), SEED)), lanes: [] }
}

function row(block: number, idx: number, lane: Lane): Row {
	return { eventKey: withdrawalEventKey(block, idx).toLowerCase(), block, idx, lane }
}

/** The unpaid lane blocks as the reporter folds them: both lanes in memory, plus the unfinished withdraw records (OPEN, CONFIRMED, HELD). */
function laneBlocks(ctx: Ctx): number[] {
	return [...ctx.lanes.map((r) => r.block), ...ctx.sidecar.unfinishedBlocks()]
}

function fold(ctx: Ctx): void {
	ctx.state = foldStateV3(ctx.state, laneBlocks(ctx))
}

/**
 * A scan of one line up to okThrough. A row that is held (paid) or owned by an unfinished batch is not put in a lane again:
 * a held row is handed to pending as commitScanProgressV3 does, and the fold then sees it. Other rows join their lane in memory.
 */
function scan(ctx: Ctx, line: 'historical' | 'realtime', okThrough: number, rows: Row[]): void {
	const owned = ctx.sidecar.unfinishedEventKeys()
	const pendingEntries: PendingEntryJson[] = []
	const holds = explicitHoldSets(ctx.state).all
	for (const r of rows) {
		if (owned.has(r.eventKey) || ctx.lanes.some((l) => l.eventKey === r.eventKey)) continue
		if (holds.has(r.eventKey)) {
			pendingEntries.push({ guardianId: '1', amount: '100000000000000000', eventKey: r.eventKey, blockNumber: r.block, withdrawalIndex: r.idx, scanLine: line })
			continue
		}
		ctx.lanes.push(r)
	}
	ctx.state = commitScanProgressV3(ctx.state, { line, okThrough, okThroughHash: H(okThrough), entries: pendingEntries })
	fold(ctx)
}

function batch(ctx: Ctx, rows: Row[]): WithdrawIntentRecord {
	const sorted = [...rows].sort((a, b) => a.block - b.block || a.idx - b.idx)
	const batchRows: WithdrawBatchRow[] = sorted.map((r) => ({ block: r.block, idx: r.idx, to: r.lane === 'pool' ? POOL : PROJECT, amountWei: 10n ** 17n }))
	const record = ctx.sidecar.appendOpen(batchRows)
	const keys = new Set(sorted.map((r) => r.eventKey))
	ctx.lanes = ctx.lanes.filter((l) => !keys.has(l.eventKey))
	fold(ctx)
	return record
}

/** Proof of payment for one batch: the signer reports MINED (CONFIRMED), the holds are written, then the record is CLOSED. */
function paid(ctx: Ctx, record: WithdrawIntentRecord): void {
	ctx.sidecar.setStatus(record.key, 'CONFIRMED')
	ctx.state = holdEventKeys(ctx.state, record.rows.map((r) => withdrawalEventKey(r.block, r.idx)))
	ctx.sidecar.setStatus(record.key, 'CLOSED')
	fold(ctx)
}

/**
 * Ledger down to disk and back, and a fresh process: lanes are lost, the sidecar is reopened from its file.
 * The new run boundary is never below the persisted B (startRunV3 holds a lower candidate), so it is max(A, B).
 */
function restart(ctx: Ctx): void {
	const persisted = JSON.parse(JSON.stringify(toDiskV3(ctx.state))) as Record<string, unknown>
	const b = (persisted.catchupPaidThrough as { block: number }).block
	ctx.sidecar = openSidecar(ctx.file)
	const started = startRunV3(fromDiskV3(persisted, SEED), { blockNumber: Math.max(A, b), blockHash: H(Math.max(A, b)) })
	assert.equal(started.held, false)
	ctx.state = started.state
	ctx.lanes = []
}

function durable(ctx: Ctx): { B: number; ranges: Array<{ from: number; to: number }> } {
	const d = toDiskV3(ctx.state)
	return { B: d.catchupPaidThrough.block, ranges: d.followPaidRanges.map((r) => ({ from: r.from, to: r.to })) }
}

/** The block X is paid when the durable watermark has reached it, on either line. */
function passed(ctx: Ctx, x: number): boolean {
	const d = durable(ctx)
	return d.B >= x || d.ranges.some((r) => r.from <= x && x <= r.to)
}

/** Rows of block X: catch-up X in (SEED, A]; follow X above A. The follow scan runs realtime to Y. */
function geometry(segment: Segment) {
	const x = segment === 'catchup' ? SEED + 10 : A + 10
	const y = A + 20
	return { x, y }
}

/** Set up the scan for a segment: catch-up scans the history line to A; follow scans history to A, then realtime to Y. */
function setup(ctx: Ctx, segment: Segment, rows: Row[]): void {
	const { y } = geometry(segment)
	const hist = Math.max(A, ctx.state.historicalCursor)
	if (segment === 'catchup') {
		scan(ctx, 'historical', hist, rows)
	} else {
		scan(ctx, 'historical', hist, [])
		scan(ctx, 'realtime', Math.max(y, ctx.state.realtimeCursor), rows)
	}
}

function cursor(ctx: Ctx, segment: Segment): number {
	return segment === 'catchup' ? ctx.state.historicalCursor : ctx.state.realtimeCursor
}

function rowsAt(x: number, lane: Lane, idxs: number[] = [1, 2]): Row[] {
	return idxs.map((i) => row(x, i, lane))
}

const LANES: Lane[] = ['pool', 'project']
const SEGMENTS: Segment[] = ['catchup', 'follow']

for (const segment of SEGMENTS) {
	for (const lane of LANES) {
		const label = `${segment} ${lane === 'pool' ? '名单内→矿池' : '名单外→项目钱包'}`

		test(`CLS8e ${label} 仅入内存车道：B 与区间不越过该块，扫描游标可前进`, () => {
			const ctx = newCtx(`mem-${segment}-${lane}`)
			const { x } = geometry(segment)
			setup(ctx, segment, rowsAt(x, lane))
			assert.equal(ctx.lanes.length, 2, 'both rows are in the lane memory')
			assert.equal(passed(ctx, x), false, 'the block is not paid')
			const d = durable(ctx)
			if (segment === 'catchup') assert.equal(d.B, x - 1, 'B stops one block below the lane row')
			else assert.equal(d.ranges.some((r) => r.to >= x), false, 'no follow range reaches the lane row')
			assert.ok(cursor(ctx, segment) >= x, 'the scan cursor is past the row while B is not')
			assert.notEqual(cursor(ctx, segment), d.B, 'scan cursor and durable watermark differ')
		})

		test(`CLS8e ${label} 200 仅入池（OPEN 意图，未付）：不越过`, () => {
			const ctx = newCtx(`open-${segment}-${lane}`)
			const { x } = geometry(segment)
			setup(ctx, segment, rowsAt(x, lane))
			const record = batch(ctx, rowsAt(x, lane))
			assert.equal(record.status, 'OPEN', 'admitted, not paid')
			assert.equal(ctx.lanes.length, 0, 'the rows left the lane when the record became durable')
			assert.equal(passed(ctx, x), false, 'an OPEN record holds the watermark')
		})

		test(`CLS8e ${label} 同块两批，一批 CLOSED（有付款证明）一批 OPEN：不越过（部分确认）`, () => {
			const ctx = newCtx(`partial-${segment}-${lane}`)
			const { x } = geometry(segment)
			setup(ctx, segment, rowsAt(x, lane))
			const first = batch(ctx, [row(x, 1, lane)])
			const second = batch(ctx, [row(x, 2, lane)])
			paid(ctx, first)
			assert.equal(ctx.sidecar.get(first.key)?.status, 'CLOSED')
			assert.equal(ctx.sidecar.get(second.key)?.status, 'OPEN')
			assert.equal(passed(ctx, x), false, 'one proven row of the block is not enough')
		})

		test(`CLS8e ${label} 同块全部批次 CLOSED（付款证明齐）：越过该块`, () => {
			const ctx = newCtx(`all-${segment}-${lane}`)
			const { x, y } = geometry(segment)
			setup(ctx, segment, rowsAt(x, lane))
			const first = batch(ctx, [row(x, 1, lane)])
			const second = batch(ctx, [row(x, 2, lane)])
			paid(ctx, first)
			paid(ctx, second)
			assert.equal(passed(ctx, x), true, 'every batch of the block is proven')
			const d = durable(ctx)
			if (segment === 'catchup') assert.equal(d.B, A, 'B reaches the run boundary')
			else assert.ok(d.B >= y || d.ranges.some((r) => r.from <= x && r.to >= y), 'the follow watermark covers the block (a paid range touching B is absorbed into B)')
		})

		test(`CLS8e ${label} 仅内存车道时重启：B 仍在该块前，重扫后行重新入车道`, () => {
			const ctx = newCtx(`restart-mem-${segment}-${lane}`)
			const { x } = geometry(segment)
			setup(ctx, segment, rowsAt(x, lane))
			fold(ctx)
			const before = durable(ctx).B
			restart(ctx)
			const after = durable(ctx)
			assert.equal(after.B, before, 'B is the same after restart')
			assert.equal(passed(ctx, x), false, 'the block is still unpaid')
			setup(ctx, segment, rowsAt(x, lane))
			assert.equal(ctx.lanes.filter((l) => l.block === x).length, 2, 'the rescan reads the block again and puts both rows back in the lane')
		})

		test(`CLS8e ${label} OPEN 意图未证时重启：B 不越过，记录同键保留`, () => {
			const ctx = newCtx(`restart-open-${segment}-${lane}`)
			const { x } = geometry(segment)
			setup(ctx, segment, rowsAt(x, lane))
			const record = batch(ctx, rowsAt(x, lane))
			const key = record.key
			restart(ctx)
			assert.equal(ctx.sidecar.get(key)?.status, 'OPEN', 'the record is still OPEN after restart')
			setup(ctx, segment, rowsAt(x, lane))
			assert.equal(ctx.lanes.filter((l) => l.block === x).length, 0, 'rows owned by the open record do not join a lane again')
			assert.equal(passed(ctx, x), false, 'the open record keeps the watermark below the block')
			assert.ok(ctx.sidecar.unfinished().some((r) => r.key === key), 'the same key is offered again on the next pass')
		})

		test(`CLS8e ${label} 重启不重：该块全部 CLOSED 后重启，行不入车道，不产生新意图，B 与区间不倒退`, () => {
			const ctx = newCtx(`norepeat-${segment}-${lane}`)
			const { x } = geometry(segment)
			// An earlier unpaid row keeps B below X, so the paid block is still rescanned after the restart.
			const w = segment === 'catchup' ? x - 3 : x - 3
			setup(ctx, segment, [row(w, 1, lane), ...rowsAt(x, lane)])
			const b1 = batch(ctx, rowsAt(x, lane))
			paid(ctx, b1)
			const beforeB = durable(ctx).B
			const beforeRanges = durable(ctx).ranges
			const recordsBefore = ctx.sidecar.count()
			restart(ctx)
			setup(ctx, segment, rowsAt(x, lane))
			assert.equal(ctx.lanes.filter((l) => l.block === x).length, 0, 'the paid rows never join a lane again')
			assert.equal(ctx.sidecar.count(), recordsBefore, 'no new withdraw intent is created for the paid rows')
			assert.ok(durable(ctx).B >= beforeB, 'B does not go back after restart')
			for (const r of beforeRanges) assert.ok(durable(ctx).ranges.some((n) => n.from <= r.from && n.to >= r.to), 'every paid range is kept')
		})
	}
}
