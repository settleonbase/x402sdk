/**
 * Two-line orchestration for the unified CL block loop.
 *
 * The catch-up line walks from the saved watermark B toward A-1, skipping paid follow ranges. The follow line walks from A
 * onward over finalized blocks only. Each line is one block loop (clBlockLoop.ts) with its own in-flight limit: the catch-up
 * line keeps up to CL_CATCHUP_MAX_BLOCKS blocks and the follow line up to CL_FOLLOW_MAX_BLOCKS by default. Each line advances
 * its blocks in ascending block order. Both lines share one in-memory light
 * state. An advance computes the next state from the shared state, replaces the shared state, and then waits until the light
 * state store has written it. A failed write marks the state uncertain for the rest of the process: both lines then stop reading
 * and sending. Nothing is retried after an uncertain write.
 *
 * Pure orchestration: every side effect is passed in by the caller. The module reads no file and no environment variable, starts no timer of
 * its own, keeps no module-level state, and does not import the reporter.
 */
import { runBlockLine, type BlockLinePause } from './clBlockLoop.js'
import type { BlockBatch } from './clBlockBatches.js'
import type { ClBlockRef, ClFollowRange } from './clIntervalModel.js'
import type { ClLightState, LightStateStore } from './clLightState.js'

/** Default blocks in flight on the follow line (walks from A onward). */
export const CL_FOLLOW_MAX_BLOCKS = 4
/** Default blocks in flight on the catch-up line (walks from B toward A-1). */
export const CL_CATCHUP_MAX_BLOCKS = 6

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
	send: (batch: BlockBatch, signal: AbortSignal) => Promise<'accepted' | 'not_accepted'>
	/** External pause sources: business STOP, signer fault standby, process shutdown. */
	pausedBy: () => BlockLinePause
	sleep: (ms: number, signal: AbortSignal) => Promise<void>
	log: (line: string) => void
	/**
	 * Shared in-flight limit for both lines, a positive integer. Used by a line when its own limit below is not given;
	 * otherwise the line's own default applies.
	 */
	maxBlocksPerLine?: number
	/** Blocks in flight on the follow line, a positive integer. Falls back to maxBlocksPerLine, then CL_FOLLOW_MAX_BLOCKS. */
	maxFollowBlocks?: number
	/** Blocks in flight on the catch-up line, a positive integer. Falls back to maxBlocksPerLine, then CL_CATCHUP_MAX_BLOCKS. */
	maxCatchupBlocks?: number
	/**
	 * Optional read, plan and send for the catch-up line. When given, the catch-up line's reads, batch building and
	 * sends use these; the follow line keeps readBlock, plan and send above.
	 */
	catchupPorts?: Pick<BlockLinesDeps<TBlock>, 'readBlock' | 'plan' | 'send'>
	/** The isolation fence for the catch-up line and the follow start rule. Undefined keeps the original rules. */
	isolation?: IsolationFence
	/** Canonical hash of one block on this node. null means it cannot be read. Required when isolation is given. */
	blockHashAt?: (blockNumber: number, signal: AbortSignal) => Promise<string | null>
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

function errorText(e: unknown): string {
	return (e instanceof Error ? e.message : String(e)).slice(0, MESSAGE_MAX_CHARS)
}

/** Merges B with the follow range that starts right after it, repeatedly. Ranges stay ascending and non-adjacent. */
function normalize(state: ClLightState): ClLightState {
	let paid: ClBlockRef = state.catchupPaidThrough
	let i = 0
	const ranges = state.followPaidRanges
	while (i < ranges.length && ranges[i]!.from === paid.block + 1) {
		const r = ranges[i]!
		paid = r.toHash === undefined ? { block: r.to } : { block: r.to, hash: r.toHash }
		i += 1
	}
	return { ...state, catchupPaidThrough: paid, followPaidRanges: ranges.slice(i) }
}

/** Adds one paid follow block to the ranges. The block must lie after every existing range. */
function addFollowBlock(ranges: readonly ClFollowRange[], block: number): ClFollowRange[] {
	const out = ranges.slice()
	const last = out[out.length - 1]
	if (last !== undefined && block <= last.to) throw new Error('CL_LINES_RANGE: follow block inside a paid range')
	if (last !== undefined && last.to + 1 === block) {
		out[out.length - 1] = { from: last.from, to: block }
	} else {
		out.push({ from: block, to: block })
	}
	return out
}

export function createBlockLines<TBlock>(deps: BlockLinesDeps<TBlock>): BlockLines {
	// Every given limit is checked, including one that a line's own limit overrides.
	const checkLimit = (name: 'maxBlocksPerLine' | 'maxFollowBlocks' | 'maxCatchupBlocks', value: unknown): void => {
		if (value !== undefined && (!Number.isInteger(value) || (value as number) < 1)) {
			throw new Error(`CL_LINES_CONFIG: ${name} must be a positive integer`)
		}
	}
	checkLimit('maxBlocksPerLine', deps.maxBlocksPerLine)
	checkLimit('maxFollowBlocks', deps.maxFollowBlocks)
	checkLimit('maxCatchupBlocks', deps.maxCatchupBlocks)
	const followMaxInFlight = deps.maxFollowBlocks ?? deps.maxBlocksPerLine ?? CL_FOLLOW_MAX_BLOCKS
	const catchupMaxInFlight = deps.maxCatchupBlocks ?? deps.maxBlocksPerLine ?? CL_CATCHUP_MAX_BLOCKS
	const ac = new AbortController()
	let shared: ClLightState = deps.initial
	let uncertainFlag = false
	let stopping = false
	let started = false
	/** A: the start boundary of this run. */
	let boundary: number | null = null
	/** The highest finalized block known to this run. */
	let knownHead = 0
	let headRead: Promise<void> | null = null
	/** The last block paid by the follow line in this run. */
	let followCursor: number | null = null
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

	/** Highest block the catch-up line may read: A-1, and below the isolation fence when one is given. */
	const catchupCeiling = (): number | null => {
		if (boundary === null) return null
		return deps.isolation === undefined ? boundary - 1 : Math.min(boundary - 1, deps.isolation.firstBlocked - 1)
	}

	const catchupDone = (): boolean => {
		const ceiling = catchupCeiling()
		return ceiling !== null && shared.catchupPaidThrough.block >= ceiling
	}

	/** Lowest block that is neither paid nor in flight on this line, and below A. */
	const catchupNext = (inFlight: ReadonlySet<number>): number | null => {
		if (boundary === null) return null
		const ceiling = catchupCeiling()
		if (ceiling === null) return null
		let n = shared.catchupPaidThrough.block + 1
		for (;;) {
			const cover = shared.followPaidRanges.find((r) => r.from <= n && n <= r.to)
			if (cover !== undefined) {
				n = cover.to + 1
				continue
			}
			if (inFlight.has(n)) {
				n += 1
				continue
			}
			break
		}
		return n <= ceiling ? n : null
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

	/** Lowest finalized block after the cursor that is not in flight on this line. Never past the known head. */
	const followNext = (inFlight: ReadonlySet<number>): number | null => {
		if (boundary === null) return null
		let n = followCursor === null ? boundary : followCursor + 1
		while (inFlight.has(n)) n += 1
		if (n <= knownHead) return n
		refreshHead()
		return null
	}

	const paused = (): BlockLinePause => {
		const external = deps.pausedBy()
		if (external !== null) return external
		if (uncertainFlag || stopping) return 'stop'
		return null
	}

	/** A block already in flight on the other line must not move the state once a write is uncertain. */
	const refuseIfUncertain = (): void => {
		if (uncertainFlag) throw new Error('CL_LINES_UNCERTAIN: an earlier light state write is uncertain')
	}

	const advanceCatchup = async (blockNumber: number): Promise<void> => {
		refuseIfUncertain()
		shared = normalize({
			...shared,
			catchupPaidThrough: { block: blockNumber },
			updatedAt: new Date().toISOString(),
		})
		await persist()
	}

	const advanceFollow = async (blockNumber: number): Promise<void> => {
		refuseIfUncertain()
		shared = normalize({
			...shared,
			followPaidRanges: addFollowBlock(shared.followPaidRanges, blockNumber),
			updatedAt: new Date().toISOString(),
		})
		await persist()
		followCursor = blockNumber
	}

	const sleepSafe = async (ms: number): Promise<void> => {
		try {
			await deps.sleep(ms, ac.signal)
		} catch {
			// Aborted: the caller checks the signal.
		}
	}

	const startLines = (): void => {
		const plan = (n: number, block: TBlock) => deps.plan(n, block, ac.signal)
		const common = {
			paused,
			batchesOf: plan,
			sleep: deps.sleep,
			log: deps.log,
		}
		const followIo = {
			...common,
			readBlock: deps.readBlock,
			sendBatch: deps.send,
		}
		const ports = deps.catchupPorts
		const catchupIo =
			ports === undefined
				? followIo
				: {
						...common,
						readBlock: ports.readBlock,
						batchesOf: (n: number, block: TBlock) => ports.plan(n, block, ac.signal),
						sendBatch: ports.send,
					}
		lineTasks = [
			runBlockLine<TBlock, BlockBatch>(
				{
					...catchupIo,
					line: 'catchup',
					nextBlock: catchupNext,
					finished: catchupDone,
					advance: advanceCatchup,
				},
				ac.signal,
				{ maxInFlight: catchupMaxInFlight }
			),
			runBlockLine<TBlock, BlockBatch>(
				{
					...followIo,
					line: 'follow',
					nextBlock: followNext,
					advance: advanceFollow,
				},
				ac.signal,
				{ maxInFlight: followMaxInFlight }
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
		const B = shared.catchupPaidThrough.block
		const maxEnd = shared.followPaidRanges.reduce((m, r) => Math.max(m, r.to), -1)
		const fence = deps.isolation
		if (fence === undefined) {
			if (head.block <= B || head.block <= maxEnd) {
				deps.log(`[cl-lines] ALERT CL_LINES_BOUNDARY: A=${head.block} B=${B} maxPaidEnd=${maxEnd}; lines not started`)
				return
			}
			boundary = head.block
			knownHead = head.block
			shared = {
				...shared,
				startBoundary: { block: head.block, hash: head.hash },
				updatedAt: new Date().toISOString(),
			}
		} else {
			// D010 R5 2.4 and 2.5: the follow line starts at the highest paid end + 1, never at the head. Each refusal alerts and writes nothing.
			const start = Math.max(B, maxEnd) + 1
			const refuse = (why: string): void => {
				deps.log(`[cl-lines] ALERT CL_LINES_START_REFUSED: ${why}; lines not started`)
			}
			if (start < fence.startFloor) return refuse(`start below the isolation floor (start=${start})`)
			if (start > head.block) return refuse(`start above the finalized head (start=${start} head=${head.block})`)
			let covered = B
			for (const r of shared.followPaidRanges) {
				if (covered + 1 <= r.from - 1 && r.from - 1 >= fence.startFloor) return refuse('hole at or above the isolation floor')
				covered = Math.max(covered, r.to)
			}
			if (deps.blockHashAt === undefined) return refuse('no block hash reader')
			let startHash: string | null = null
			try {
				startHash = await deps.blockHashAt(start, ac.signal)
			} catch (e) {
				deps.log(`[cl-lines] start block hash read failed: ${errorText(e)}`)
			}
			if (ac.signal.aborted) return
			if (startHash === null) return refuse(`start block hash unreadable (start=${start})`)
			boundary = start
			knownHead = head.block
			shared = {
				...shared,
				startBoundary: { block: start, hash: startHash },
				updatedAt: new Date().toISOString(),
			}
		}
		try {
			await persist()
		} catch {
			return
		}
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
		view: () => ({ state: shared, catchupDone: catchupDone() }),
	}
}
