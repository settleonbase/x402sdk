/**
 * Two-line orchestration for the unified CL block loop (light state version 3).
 *
 * At each start the lines read the chain head once: A. It is kept in memory only and never moves during the run. The catch-up line
 * walks from its pointer B (that block included) up to A-1 and jumps over every paid range [C, D]: no read, no plan, no send.
 * The follow line walks from A onward. Neither line takes a block above the finalized head. Each line is one block loop
 * (clBlockLoop.ts), whose maxInFlight is the line's whole concurrency limit. Blocks are taken in ascending order per line; they
 * may be accepted out of order. B takes the maximum accepted catch-up block. The follow line writes the range [A, E], E being the
 * highest block it has accepted in this run; nothing is written for the run before its first accepted block.
 *
 * Source-row ownership: a source row is identified by its event key, withdrawalEventKeyFor(block, index), the same value for a
 * reward row and for a settlement row. Both lines and both businesses share one table of event key to business key. Before a
 * block sends anything, every batch's business key and rows are checked against the table. An unowned row is recorded and the
 * marker is written to the state file before the first send. A row owned by the same key is sent with that key. A row owned by a
 * different key abandons the whole block before any send, with an ALERT. The table is rebuilt from the marker at start, so this
 * holds across restarts, and across the reward and settlement businesses.
 *
 * In-flight marker: a block's entry lists its batches with their keys and rows. A re-plan of the same block merges into the entry
 * (old batches kept, new keys appended); an empty re-plan never removes it. An entry is removed once its block is at or below B,
 * and a follow entry also once its block is inside this run's [A, E]; never while the block is in flight or kept after an
 * ownership refusal, on either line: the catch-up line takes again blocks an earlier run's follow line marked. Marks left by an
 * earlier run take no slot from either line.
 *
 * Nothing is retried after an uncertain light-state write. A block given up is never recorded as paid, and is never taken again
 * in this run.
 *
 * Pure orchestration: every side effect is passed in by the caller. The module reads no file and no environment variable, starts no
 * timer of its own, keeps no module-level state, and does not import the reporter.
 */
import { runBlockLine, BlockAbandon, type BlockLinePause, type BlockSendVerdict } from './clBlockLoop.js'
import type { BlockBatch } from './clBlockBatches.js'
import { keyDigest } from './clBlockSend.js'
import { withdrawalEventKeyFor } from './clRewardBill.js'
import { dropPassedRanges, mergePaidRange, type ClLightState, type ClLine, type ClMarkedBatch, type ClMarkedBlock, type LightStateStore } from './clLightState.js'

/** Default blocks in flight on the follow line (walks from A onward). */
export const CL_FOLLOW_MAX_BLOCKS = 3
/** Default blocks in flight on the catch-up line (walks from B up to A-1). */
export const CL_CATCHUP_MAX_BLOCKS = 7
/** Most blocks in flight on the two lines together. */
export const CL_TOTAL_MAX_BLOCKS = 10

/**
 * The limits a start uses. A line left out takes its default. Both must be integers of at least 1 and together at most
 * CL_TOTAL_MAX_BLOCKS; anything else throws.
 */
export function resolveLineLimits(follow: number | undefined, catchup: number | undefined): { followMaxBlocks: number; catchupMaxBlocks: number } {
	const followMaxBlocks = follow === undefined ? CL_FOLLOW_MAX_BLOCKS : follow
	const catchupMaxBlocks = catchup === undefined ? CL_CATCHUP_MAX_BLOCKS : catchup
	const whole = (v: unknown): boolean => typeof v === 'number' && Number.isInteger(v) && v >= 1
	if (!whole(followMaxBlocks) || !whole(catchupMaxBlocks) || followMaxBlocks + catchupMaxBlocks > CL_TOTAL_MAX_BLOCKS) {
		throw new Error(`CL_LINES_START_OPTION: followMaxBlocks=${String(followMaxBlocks)} catchupMaxBlocks=${String(catchupMaxBlocks)}: each must be an integer of at least 1 and the total at most ${CL_TOTAL_MAX_BLOCKS}`)
	}
	return { followMaxBlocks, catchupMaxBlocks }
}

export type BlockLinesDeps<TBlock> = {
	store: LightStateStore
	/** Already read from the light state file, or the first-start state. */
	initial: ClLightState
	/** The latest block number on this node. Read once at start: it is A. null means it cannot be read right now. */
	currentHead: (signal: AbortSignal) => Promise<number | null>
	/** The finalized head on this node. null means no finalized head can be read right now. */
	finalizedHead: (signal: AbortSignal) => Promise<{ block: number; hash: string } | null>
	readBlock: (blockNumber: number, signal: AbortSignal) => Promise<TBlock | null>
	plan: (blockNumber: number, block: TBlock, signal: AbortSignal) => Promise<readonly BlockBatch[]>
	send: (batch: BlockBatch, signal: AbortSignal) => Promise<BlockSendVerdict>
	/** External pause sources: business STOP, signer fault standby, process shutdown. */
	pausedBy: () => BlockLinePause
	sleep: (ms: number, signal: AbortSignal) => Promise<void>
	log: (line: string) => void
	/** Shared in-flight limit for both lines, a positive integer. Used by a line when its own limit below is not given. */
	maxBlocksPerLine?: number
	/** Blocks in flight on the follow line, a positive integer. Falls back to maxBlocksPerLine, then CL_FOLLOW_MAX_BLOCKS. */
	maxFollowBlocks?: number
	/** Blocks in flight on the catch-up line, a positive integer. Falls back to maxBlocksPerLine, then CL_CATCHUP_MAX_BLOCKS. */
	maxCatchupBlocks?: number
	/** Counted offers per batch before its block is given up, a positive integer. Default from clBlockLoop. */
	maxOffers?: number
	/**
	 * Optional read, plan and send for the catch-up line. When given, the catch-up line's reads, batch building and
	 * sends use these; the follow line keeps readBlock, plan and send above.
	 */
	catchupPorts?: Pick<BlockLinesDeps<TBlock>, 'readBlock' | 'plan' | 'send'>
}

export type BlockLines = {
	start: () => void
	stop: () => Promise<void>
	/** Writes the current position once more and waits for it. Does nothing once the state is uncertain. */
	flush: () => Promise<void>
	/** The light-state write result is unknown (a refused regression included). Once true it never turns false. */
	uncertain: () => boolean
	view: () => { state: ClLightState; catchupDone: boolean }
}

export const BOUNDARY_RETRY_MIN_MS = 2_000
export const BOUNDARY_RETRY_MAX_MS = 15_000

const MESSAGE_MAX_CHARS = 120
const LINE_ORDER: Record<ClLine, number> = { catchup: 0, follow: 1 }

function errorText(e: unknown): string {
	return (e instanceof Error ? e.message : String(e)).slice(0, MESSAGE_MAX_CHARS)
}

/** A source row's identity: the lowercase event key. Shared by both lanes, so one row can never pay under two keys. */
function rowId(row: string): string {
	return row.toLowerCase()
}

/** The marker form of one batch: its business key and the event keys of the rows it pays. */
export function markOf(batch: BlockBatch): ClMarkedBatch {
	if (batch.lane === 'settlement') {
		return { lane: 'settlement', key: batch.payment.idempotencyKey, rows: batch.eventKeys.map(rowId) }
	}
	return {
		lane: 'withdraw',
		key: batch.key,
		rows: batch.rows.map((r) => rowId(withdrawalEventKeyFor(r.block, r.idx))),
	}
}

function typeLabel(batch: BlockBatch): string {
	return batch.lane === 'settlement' ? 'settlement' : `withdraw-${batch.pay}`
}

/** Event key to business key, over every marked block. Built from the marker only. */
function ownersOf(blocks: readonly ClMarkedBlock[]): Map<string, string> {
	const owners = new Map<string, string>()
	for (const b of blocks) {
		for (const x of b.batches) {
			for (const r of x.rows) owners.set(rowId(r), x.key)
		}
	}
	return owners
}

/** Old batches kept; each fresh batch adds its key, or its rows to an existing key. Nothing is removed. */
function mergeMarks(old: readonly ClMarkedBatch[], fresh: readonly ClMarkedBatch[]): ClMarkedBatch[] {
	const out: ClMarkedBatch[] = old.map((b) => ({ lane: b.lane, key: b.key, rows: [...b.rows] }))
	for (const f of fresh) {
		const hit = out.find((b) => b.lane === f.lane && b.key === f.key)
		if (hit === undefined) {
			out.push({ lane: f.lane, key: f.key, rows: [...f.rows] })
		} else {
			for (const r of f.rows) if (!hit.rows.includes(r)) hit.rows.push(r)
		}
	}
	return out
}

function sortMarkers(list: readonly ClMarkedBlock[]): ClMarkedBlock[] {
	return list.slice().sort((a, b) => LINE_ORDER[a.line] - LINE_ORDER[b.line] || a.block - b.block)
}

/**
 * Drops marker entries at or below B, and follow entries inside this run's [A, E] (followRun is null before the first accepted
 * follow block). Blocks still in flight and blocks kept after a row ownership refusal (`kept`) stay, whichever line holds them:
 * a kept block's old key's result is not known, so its marker stays until the process restarts.
 */
function pruned(
	state: ClLightState,
	live: ReadonlySet<string>,
	kept: ReadonlySet<string>,
	followRun: { from: number; to: number } | null
): ClMarkedBlock[] {
	return state.inFlight.filter((b) => {
		const held = (set: ReadonlySet<string>): boolean => set.has(`catchup:${b.block}`) || set.has(`follow:${b.block}`)
		if (held(live) || held(kept)) return true
		if (b.block <= state.catchupPointer) return false
		return !(b.line === 'follow' && followRun !== null && b.block >= followRun.from && b.block <= followRun.to)
	})
}

export function createBlockLines<TBlock>(deps: BlockLinesDeps<TBlock>): BlockLines {
	// Every given limit is checked, including one that a line's own limit overrides.
	const checkLimit = (name: 'maxBlocksPerLine' | 'maxFollowBlocks' | 'maxCatchupBlocks' | 'maxOffers', value: unknown): void => {
		if (value !== undefined && (!Number.isInteger(value) || (value as number) < 1)) {
			throw new Error(`CL_LINES_CONFIG: ${name} must be a positive integer`)
		}
	}
	checkLimit('maxBlocksPerLine', deps.maxBlocksPerLine)
	checkLimit('maxFollowBlocks', deps.maxFollowBlocks)
	checkLimit('maxCatchupBlocks', deps.maxCatchupBlocks)
	checkLimit('maxOffers', deps.maxOffers)
	const followMaxInFlight = deps.maxFollowBlocks ?? deps.maxBlocksPerLine ?? CL_FOLLOW_MAX_BLOCKS
	const catchupMaxInFlight = deps.maxCatchupBlocks ?? deps.maxBlocksPerLine ?? CL_CATCHUP_MAX_BLOCKS
	const offerOptions = deps.maxOffers === undefined ? {} : { maxOffers: deps.maxOffers }
	const ac = new AbortController()
	let shared: ClLightState = deps.initial
	let uncertainFlag = false
	let stopping = false
	let started = false
	/** A: the chain head read at this start, kept in memory only. The catch-up ceiling and the follow start are derived from it. */
	let boundary: number | null = null
	/** The highest finalized block known to this run. */
	let knownHead = 0
	let headRead: Promise<void> | null = null
	/** Highest block the catch-up line has taken or skipped in this run (taken blocks are never taken again). */
	let catchTake = 0
	/** Highest block the follow line has taken in this run. */
	let followTake = 0
	/** Taken and not finished, as "line:block". Shared by both lines. */
	const live = new Set<string>()
	/** "line:block" of blocks given up for ROW_OWNED_BY_OTHER_KEY: their old key's markers are not pruned in this run. */
	const kept = new Set<string>()
	/** This run's follow range [A, E]. null until the follow line has accepted a block. */
	let followRun: { from: number; to: number } | null = null
	let startTask: Promise<void> = Promise.resolve()
	let lineTasks: Promise<unknown>[] = []
	let lastPersist: Promise<void> = Promise.resolve()

	const markUncertain = (e: unknown): void => {
		uncertainFlag = true
		deps.log(`[cl-lines] ALERT light state write uncertain: ${errorText(e)}`)
	}

	/** Writes the shared state. A rejected write marks the state uncertain and rejects. */
	const persist = (): Promise<void> => {
		if (uncertainFlag) {
			const refused = Promise.reject(new Error('CL_LINES_UNCERTAIN: an earlier light state write is uncertain'))
			lastPersist = refused.catch(() => undefined)
			return refused
		}
		const p = deps.store.write(shared).then(
			() => undefined,
			(e: unknown) => {
				markUncertain(e)
				throw e
			}
		)
		lastPersist = p.catch(() => undefined)
		return p
	}

	/** True once every block the catch-up line may take (up to A-1) has been taken or skipped. In-flight blocks may still be finishing. */
	const catchupDone = (): boolean => boundary !== null && catchTake >= boundary - 1

	const refreshHead = (): void => {
		if (headRead !== null) return
		const p: Promise<void> = Promise.resolve()
			.then(() => deps.finalizedHead(ac.signal))
			.then(
				(h) => {
					if (h !== null && h.block > knownHead) knownHead = h.block
				},
				(e: unknown) => {
					deps.log(`[cl-lines] finalized head read failed: ${errorText(e)}`)
				}
			)
			.finally(() => {
				headRead = null
			})
		headRead = p
	}

	/** Next block from B that is below A, finalized and outside every paid range. */
	const catchupNext = (): number | null => {
		if (boundary === null) return null
		let n = catchTake + 1
		// The ranges are ascending and do not overlap, so one pass is enough.
		for (const [from, to] of shared.followPaidRanges) if (n >= from && n <= to) n = to + 1
		if (n >= boundary) {
			catchTake = Math.max(catchTake, boundary - 1)
			return null
		}
		if (n > knownHead) {
			refreshHead()
			return null
		}
		catchTake = n
		live.add(`catchup:${n}`)
		return n
	}

	/** Next finalized block after the follow take. Never past the known head: when the head is behind, the line waits for a new block. */
	const followNext = (): number | null => {
		if (boundary === null) return null
		const n = followTake + 1
		if (n > knownHead) {
			refreshHead()
			return null
		}
		followTake = n
		live.add(`follow:${n}`)
		return n
	}

	const paused = (): BlockLinePause => {
		const external = deps.pausedBy()
		if (external !== null) return external
		if (uncertainFlag || stopping) return 'stop'
		return null
	}

	/** A block already in flight must not move the state once a write is uncertain. */
	const refuseIfUncertain = (): void => {
		if (uncertainFlag) throw new Error('CL_LINES_UNCERTAIN: an earlier light state write is uncertain')
	}

	/**
	 * Checks every batch of one block against the table, before anything is sent. A row owned by another key gives up the whole
	 * block (BlockAbandon, nothing sent). Otherwise the block's entry is merged into the marker and persisted before the first send.
	 */
	const prepare = async (line: ClLine, blockNumber: number, batches: readonly BlockBatch[]): Promise<readonly BlockBatch[]> => {
		refuseIfUncertain()
		const owners = ownersOf(shared.inFlight)
		const marks: ClMarkedBatch[] = []
		for (const batch of batches) {
			const mk = markOf(batch)
			for (const r of mk.rows) {
				const owner = owners.get(rowId(r))
				if (owner !== undefined && owner !== mk.key) {
					deps.log(
						`[cl-lines] ALERT 整批零发送 line=${line} block=${blockNumber} type=${typeLabel(batch)} key=${keyDigest(mk.key)} reason=ROW_OWNED_BY_OTHER_KEY 状态=本键未发送，原键结果未决`
					)
					// The block's marker of the old key must outlive the release that follows, so a later key cannot pay these rows.
					kept.add(`${line}:${blockNumber}`)
					throw new BlockAbandon('ROW_OWNED_BY_OTHER_KEY')
				}
			}
			for (const r of mk.rows) owners.set(rowId(r), mk.key)
			marks.push(mk)
		}
		const others = shared.inFlight.filter((b) => !(b.line === line && b.block === blockNumber))
		const old = shared.inFlight.find((b) => b.line === line && b.block === blockNumber)
		for (const o of old?.batches ?? []) {
			if (marks.some((m) => m.lane === o.lane && m.key === o.key)) continue
			deps.log(
				`[cl-lines] ALERT MARKED_BATCH_NOT_IN_PLAN line=${line} block=${blockNumber} type=${o.lane} key=${keyDigest(o.key)} reason=MARKED_BATCH_NOT_IN_PLAN 状态=结果未决`
			)
		}
		const merged = mergeMarks(old?.batches ?? [], marks)
		if (merged.length === 0) return batches
		const inFlight = sortMarkers([...others, { line, block: blockNumber, batches: merged }])
		if (JSON.stringify(inFlight) !== JSON.stringify(shared.inFlight)) {
			shared = { ...shared, inFlight, updatedAt: new Date().toISOString() }
			await persist()
		}
		return batches
	}

	/** Records an accepted block (B, or this run's [A, E]), drops the marker entries it covers, and waits for the write. */
	const advanceLine = async (line: ClLine, blockNumber: number): Promise<void> => {
		refuseIfUncertain()
		live.delete(`${line}:${blockNumber}`)
		let { catchupPointer, followPaidRanges } = shared
		if (line === 'catchup') {
			catchupPointer = Math.max(catchupPointer, blockNumber)
			followPaidRanges = dropPassedRanges(followPaidRanges, catchupPointer)
		} else {
			const from = boundary as number
			followRun = { from, to: Math.max(followRun?.to ?? from, blockNumber) }
			followPaidRanges = mergePaidRange(followPaidRanges, followRun.from, followRun.to, catchupPointer)
		}
		const next: ClLightState = { ...shared, catchupPointer, followPaidRanges }
		shared = { ...next, inFlight: pruned(next, live, kept, followRun), updatedAt: new Date().toISOString() }
		await persist()
	}

	/** A finished block leaves the in-flight set. Marker entries are pruned in memory; the next write persists them. */
	const releaseLine = (line: ClLine, blockNumber: number): void => {
		live.delete(`${line}:${blockNumber}`)
		const inFlight = pruned(shared, live, kept, followRun)
		if (inFlight.length !== shared.inFlight.length) shared = { ...shared, inFlight }
	}

	/**
	 * A batch used up its counted offers: the block is given up. Its result is not known, so the batch is written as 结果未决.
	 * Each batch after it was never offered and is written as 未发送. Nothing of the block is recorded as paid.
	 */
	const exhaustedLine = (
		line: ClLine,
		blockNumber: number,
		batch: BlockBatch,
		info: { attempts: number; remaining: readonly BlockBatch[] }
	): void => {
		deps.log(
			`[cl-lines] ALERT 放弃区块 line=${line} block=${blockNumber} type=${typeLabel(batch)} key=${keyDigest(markOf(batch).key)} attempts=${info.attempts} reason=OFFER_EXHAUSTED 状态=结果未决`
		)
		for (const b of info.remaining) {
			deps.log(
				`[cl-lines] ALERT 放弃区块 line=${line} block=${blockNumber} type=${typeLabel(b)} key=${keyDigest(markOf(b).key)} reason=BLOCK_GIVEN_UP 状态=未发送`
			)
		}
	}

	const sleepSafe = async (ms: number): Promise<void> => {
		try {
			await deps.sleep(ms, ac.signal)
		} catch {
			// Aborted: the caller checks the signal.
		}
	}

	/**
	 * PM-01 item 1: a marked block that this run will not take again and whose result is not known (KB-224): a catch-up entry below B
	 * (B itself is read again), or a follow entry inside a paid range. Each of its batches gets one ALERT line. Nothing is read, sent
	 * or queued for it here.
	 */
	const restartHoles = (): void => {
		for (const b of shared.inFlight) {
			const hole =
				b.line === 'catchup'
					? b.block < shared.catchupPointer
					: shared.followPaidRanges.some(([from, to]) => b.block >= from && b.block <= to)
			if (!hole) continue
			for (const x of b.batches) {
				deps.log(
					`[cl-lines] ALERT RESTART_HOLE line=${b.line} block=${b.block} type=${x.lane} key=${keyDigest(x.key)} reason=RESTART_HOLE 状态=结果未决`
				)
			}
		}
	}

	const startLines = (): void => {
		restartHoles()
		const plan = (n: number, block: TBlock) => deps.plan(n, block, ac.signal)
		const common = {
			paused,
			sleep: deps.sleep,
			log: deps.log,
		}
		const followIo = {
			...common,
			readBlock: deps.readBlock,
			batchesOf: async (n: number, block: TBlock) => prepare('follow', n, await plan(n, block)),
			sendBatch: deps.send,
		}
		const ports = deps.catchupPorts
		const catchupIo =
			ports === undefined
				? { ...followIo, batchesOf: async (n: number, block: TBlock) => prepare('catchup', n, await plan(n, block)) }
				: {
						...common,
						readBlock: ports.readBlock,
						batchesOf: async (n: number, block: TBlock) => prepare('catchup', n, await ports.plan(n, block, ac.signal)),
						sendBatch: ports.send,
					}
		catchTake = shared.catchupPointer - 1
		followTake = (boundary as number) - 1
		lineTasks = [
			runBlockLine<TBlock, BlockBatch>(
				{
					...catchupIo,
					line: 'catchup',
					nextBlock: catchupNext,
					finished: catchupDone,
					advance: (n) => advanceLine('catchup', n),
					release: (n) => releaseLine('catchup', n),
					exhausted: (n, batch, info) => exhaustedLine('catchup', n, batch, info),
				},
				ac.signal,
				{ maxInFlight: catchupMaxInFlight, ...offerOptions }
			),
			runBlockLine<TBlock, BlockBatch>(
				{
					...followIo,
					line: 'follow',
					nextBlock: followNext,
					advance: (n) => advanceLine('follow', n),
					release: (n) => releaseLine('follow', n),
					exhausted: (n, batch, info) => exhaustedLine('follow', n, batch, info),
				},
				ac.signal,
				{ maxInFlight: followMaxInFlight, ...offerOptions }
			),
		]
	}

	/** Reads until a value is there, with the start backoff. null only when the lines are stopped first. */
	const readAtStart = async <T>(what: string, read: () => Promise<T | null>): Promise<T | null> => {
		let delay = BOUNDARY_RETRY_MIN_MS
		for (;;) {
			if (ac.signal.aborted) return null
			let value: T | null = null
			try {
				value = await read()
			} catch (e) {
				deps.log(`[cl-lines] ${what} read failed: ${errorText(e)}`)
			}
			if (ac.signal.aborted) return null
			if (value !== null) return value
			await sleepSafe(delay)
			delay = Math.min(delay * 2, BOUNDARY_RETRY_MAX_MS)
		}
	}

	const runStart = async (): Promise<void> => {
		const A = await readAtStart('current head', () => deps.currentHead(ac.signal))
		if (A === null) return
		boundary = A
		deps.log(`[cl-lines] A=${A} B=${shared.catchupPointer} ranges=${shared.followPaidRanges.length}`)
		if (A <= shared.catchupPointer) {
			deps.log(`[cl-lines] ALERT CL_LINES_HEAD_NOT_AFTER_B: A=${A} B=${shared.catchupPointer}; the catch-up line has no block to take`)
		}
		const head = await readAtStart('finalized head', () => deps.finalizedHead(ac.signal))
		if (head === null) return
		knownHead = head.block
		startLines()
	}

	return {
		start: () => {
			if (started || stopping) return
			started = true
			startTask = runStart().catch((e: unknown) => {
				deps.log(`[cl-lines] start failed: ${errorText(e)}`)
			})
		},
		stop: async () => {
			stopping = true
			ac.abort()
			await startTask
			await Promise.allSettled(lineTasks)
			if (headRead !== null) await headRead
			await lastPersist
		},
		flush: async () => {
			if (uncertainFlag) return
			try {
				await persist()
			} catch {
				// Marked uncertain by persist(). No retry.
			}
		},
		uncertain: () => uncertainFlag,
		view: () => ({ state: shared, catchupDone: catchupDone() }),
	}
}
