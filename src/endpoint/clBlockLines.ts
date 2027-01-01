/**
 * Two-line orchestration for the unified CL block loop, on two pointers (light state version 2).
 *
 * The catch-up line walks from its pointer B toward the lower of A-1 and the isolation fence. The follow line walks from its
 * pointer F + 1 onward over finalized blocks only. Each line is one block loop (clBlockLoop.ts). Blocks are taken in ascending
 * order per line; they may be accepted out of order, and each pointer takes the maximum of the blocks it has accepted.
 *
 * Source-row ownership: a source row is identified by its event key, withdrawalEventKeyFor(block, index), the same value for a
 * reward row and for a settlement row. Both lines and both businesses share one table of event key to business key. Before a
 * block sends anything, every batch's business key and rows are checked against the table. An unowned row is recorded and the
 * marker is written to the state file before the first send. A row owned by the same key is sent with that key. A row owned by a
 * different key abandons the whole block before any send, with an ALERT. The table is rebuilt from the marker at start, so this
 * holds across restarts, and across the reward and settlement businesses.
 *
 * In-flight marker: a block's entry lists its batches with their keys and rows. A re-plan of the same block merges into the entry
 * (old batches kept, new keys appended); an empty re-plan never removes it. An entry is removed only after its line's pointer has
 * passed its block and the block is no longer in flight.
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
import type { ClLightState, ClLine, ClMarkedBatch, ClMarkedBlock, LightStateStore } from './clLightState.js'

/** Default blocks in flight on the follow line (walks from F onward). */
export const CL_FOLLOW_MAX_BLOCKS = 4
/** Default blocks in flight on the catch-up line (walks from B toward the fence). */
export const CL_CATCHUP_MAX_BLOCKS = 6
/** Hard ceiling for each line's in-flight limit (in-flight marks included). Any value outside 1..this is refused at start. */
export const CL_LINE_IN_FLIGHT_MAX = 6

/**
 * D010 R5 isolation fence. firstBlocked is the first block the catch-up line may never read, prefetch, send or advance over.
 * startFloor is the lowest block the follow line may start from when the fence is in use. Production passes this one constant;
 * it is never read from the environment, configuration or arguments. The fence applies to the catch-up line only.
 */
export type IsolationFence = { firstBlocked: number; startFloor: number }
/** The one production fence: 2145388 is the first block never read by the catch-up line; the follow start floor is 2811208. */
export const CL_ISOLATION_FENCE: IsolationFence = { firstBlocked: 2145388, startFloor: 2811208 }

export type BlockLinesDeps<TBlock> = {
	store: LightStateStore
	/** Already read from the light state file, or built from the legacy ledger. */
	initial: ClLightState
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
	/** The isolation fence for the catch-up line and the follow start rule. Undefined keeps the original rules. */
	isolation?: IsolationFence
}

export type BlockLines = {
	start: () => void
	stop: () => Promise<void>
	/** Writes the current position once more and waits for it. Does nothing once the state is uncertain. */
	flush: () => Promise<void>
	/** The light-state write result is unknown (a refused regression included). Once true it never turns false. */
	uncertain: () => boolean
	view: () => { state: ClLightState; catchupDone: boolean; followHalted: boolean }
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

function pointerOf(state: ClLightState, line: ClLine): number {
	return line === 'catchup' ? state.catchupPointer : state.followPointer
}

/**
 * Drops marker entries whose line pointer has passed their block, except blocks still in flight and blocks kept after a row ownership
 * refusal (`kept`): their old key's result is not known, so the marker stays until the process restarts.
 */
function pruned(state: ClLightState, live: ReadonlySet<string>, kept: ReadonlySet<string>): ClMarkedBlock[] {
	return state.inFlight.filter((b) => {
		const id = `${b.line}:${b.block}`
		return !(b.block <= pointerOf(state, b.line) && !live.has(id) && !kept.has(id))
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
	// Hard limits, checked after fallback so the resolved values are what is enforced: a line outside 1..6 does not start.
	for (const [name, value] of [['follow', followMaxInFlight], ['catchup', catchupMaxInFlight]] as const) {
		if (!Number.isInteger(value) || value < 1 || value > CL_LINE_IN_FLIGHT_MAX) {
			throw new Error(`CL_LINES_CONFIG: ${name} in-flight limit must be an integer from 1 to ${CL_LINE_IN_FLIGHT_MAX}`)
		}
	}
	const offerOptions = deps.maxOffers === undefined ? {} : { maxOffers: deps.maxOffers }
	const ac = new AbortController()
	let shared: ClLightState = deps.initial
	let uncertainFlag = false
	let stopping = false
	let started = false
	/** A: the start of this run, kept in memory only. The catch-up ceiling and the follow start are derived from it. */
	let boundary: number | null = null
	/** The highest finalized block known to this run. */
	let knownHead = 0
	let headRead: Promise<void> | null = null
	/** Highest block the catch-up line has taken in this run (taken blocks are never taken again). */
	let catchTake = 0
	/** Highest block the follow line has taken in this run. */
	let followTake = 0
	/** Taken and not finished, as "line:block". Shared by both lines. */
	const live = new Set<string>()
	/** "line:block" of blocks given up for ROW_OWNED_BY_OTHER_KEY: their old key's markers are not pruned in this run. */
	const kept = new Set<string>()
	/** Last follow block refused for a full marker count; its ALERT is written once. */
	let marksFullAt = 0
	/** Set once the follow line has stopped for good (FOLLOW_HALTED). Not reset in this process. */
	let followHalted = false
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

	/** Highest block the catch-up line may take: A-1, and below the isolation fence when one is given. */
	const catchupCeiling = (): number | null => {
		if (boundary === null) return null
		return deps.isolation === undefined ? boundary - 1 : Math.min(boundary - 1, deps.isolation.firstBlocked - 1)
	}

	/** True once every block the catch-up line may take has been taken. In-flight blocks may still be finishing. */
	const catchupDone = (): boolean => {
		const ceiling = catchupCeiling()
		return ceiling !== null && catchTake >= ceiling
	}

	const catchupNext = (): number | null => {
		const ceiling = catchupCeiling()
		if (ceiling === null) return null
		const n = catchTake + 1
		if (n > ceiling) return null
		catchTake = n
		live.add(`catchup:${n}`)
		return n
	}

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

	/** Next finalized block after the follow take. Never past the known head: when the head is behind, the line waits for a new block. */
	const followNext = (inFlight: ReadonlySet<number>): number | null => {
		if (boundary === null || followHalted) return null
		const n = followTake + 1
		if (n > knownHead) {
			refreshHead()
			return null
		}
		// Distinct blocks of the follow markers, the follow blocks in flight and n. A marked block retaken after a restart adds nothing.
		const blocks = new Set<number>(inFlight)
		for (const b of shared.inFlight) if (b.line === 'follow') blocks.add(b.block)
		blocks.add(n)
		if (blocks.size <= CL_LINE_IN_FLIGHT_MAX) {
			followTake = n
			live.add(`follow:${n}`)
			return n
		}
		// Full. With nothing in flight on either line, no later event can release a mark in this process: the follow line stops (once).
		const catchupLive = [...live].some((id) => id.startsWith('catchup:'))
		if (inFlight.size === 0 && !catchupLive && catchupDone()) {
			followHalted = true
			deps.log(`[cl-lines] ALERT FOLLOW_HALTED block=${n} slots=${blocks.size - 1} reason=MARKS_UNRESOLVED 状态=跟链已停，须人工核清`)
			return null
		}
		if (marksFullAt !== n) {
			marksFullAt = n
			deps.log(`[cl-lines] ALERT FOLLOW_SLOTS_FULL block=${n} slots=${blocks.size - 1} reason=SLOT_LIMIT 状态=未取块，等待标记释放`)
		}
		return null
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

	/** Moves one line's pointer to the accepted block, drops marker entries the pointers have passed, and waits for the write. */
	const advanceLine = async (line: ClLine, blockNumber: number): Promise<void> => {
		refuseIfUncertain()
		live.delete(`${line}:${blockNumber}`)
		const next: ClLightState =
			line === 'catchup'
				? { ...shared, catchupPointer: Math.max(shared.catchupPointer, blockNumber) }
				: { ...shared, followPointer: Math.max(shared.followPointer, blockNumber) }
		shared = { ...next, inFlight: pruned(next, live, kept), updatedAt: new Date().toISOString() }
		await persist()
	}

	/** A finished block leaves the in-flight set. Marker entries are pruned in memory; the next write persists them. */
	const releaseLine = (line: ClLine, blockNumber: number): void => {
		live.delete(`${line}:${blockNumber}`)
		const inFlight = pruned(shared, live, kept)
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
	 * PM-01 item 1: a marked block at or below its line's pointer, whose result is not known before this start. It is not taken again (KB-224).
	 * Each of its batches gets one ALERT line. Nothing is read, sent or queued for it, and the marker entry is pruned at the next advance.
	 */
	const restartHoles = (): void => {
		for (const b of shared.inFlight) {
			if (b.block > pointerOf(shared, b.line)) continue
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
		catchTake = shared.catchupPointer
		followTake = (boundary ?? 0) - 1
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
					finished: () => followHalted,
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

	const runStart = async (): Promise<void> => {
		let delay = BOUNDARY_RETRY_MIN_MS
		let head: { block: number; hash: string } | null = null
		for (;;) {
			if (ac.signal.aborted) return
			try {
				head = await deps.finalizedHead(ac.signal)
			} catch (e) {
				deps.log(`[cl-lines] finalized head read failed: ${errorText(e)}`)
				head = null
			}
			if (ac.signal.aborted) return
			if (head !== null) break
			await sleepSafe(delay)
			delay = Math.min(delay * 2, BOUNDARY_RETRY_MAX_MS)
		}
		const B = shared.catchupPointer
		const F = shared.followPointer
		const fence = deps.isolation
		if (fence === undefined) {
			const floor = Math.max(B, F)
			if (head.block <= floor) {
				deps.log(`[cl-lines] ALERT CL_LINES_BOUNDARY: head=${head.block} floor=${floor}; lines not started`)
				return
			}
			boundary = head.block
		} else {
			// D010 R5 2.4 and 2.5: the follow line starts right after its pointer, never at the head. A start one past the head is
			// allowed: the follow line then waits for that block. Each refusal alerts and starts nothing.
			const start = Math.max(B, F) + 1
			if (start < fence.startFloor) {
				deps.log(`[cl-lines] ALERT CL_LINES_START_REFUSED: start below the isolation floor (start=${start}); lines not started`)
				return
			}
			if (start > head.block + 1) {
				deps.log(`[cl-lines] ALERT CL_LINES_START_REFUSED: start beyond the finalized head + 1 (start=${start} head=${head.block}); lines not started`)
				return
			}
			boundary = start
		}
		knownHead = head.block
		if (ac.signal.aborted) return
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
		view: () => ({ state: shared, catchupDone: catchupDone(), followHalted }),
	}
}
