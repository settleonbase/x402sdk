/**
 * Block line loop for the unified CL catch-up and follow lines.
 *
 * Pure control flow. Every side effect is passed in by the caller. Up to `maxInFlight` blocks are in flight at once
 * (default 1, which is the single-block behaviour). A block is in flight from the moment it is taken until it is advanced
 * or given up. Each block runs its own read, build, send and retry cycle, and a failure in one block never moves another.
 * A block advances as soon as all of its batches are accepted. Blocks may advance out of order; the caller's pointer takes the
 * maximum, so no block waits on a lower one.
 *
 * Only the signer's accepted answer counts as acceptance. A batch gets at most `maxOffers` counted attempts; after that the block
 * is given up (the caller's `exhausted` hook records it, with the batches that were never offered). These do not count against
 * the budget: a pause (the verdict 'paused', or any failure seen while a pause is on) and a deferred verdict (a global condition
 * such as readiness, funding or an unavailable signer read; the batch waits sendRetryMs and is offered again). A pause never
 * drops the block: its frozen batches stay as they are and are sent after the pause. The module has no timers of its own,
 * reads no environment, and touches no file system or network.
 */

export type BlockLinePause = 'stop' | 'signer_fault_standby' | null

/**
 * The send verdict for one offer. 'accepted': the signer accepted it. 'not_accepted': a counted failure with nothing accepted.
 * 'unknown': the signer accepted the offer (or its status is not settled) but the answer did not arrive in time: the result is
 * not known. Counted. 'paused': nothing was sent because of a pause. Not counted. 'deferred': nothing was sent because a global
 * condition is not met (readiness, funding, or an unavailable signer read). Not counted; retried after sendRetryMs.
 */
export type BlockSendVerdict = 'accepted' | 'not_accepted' | 'paused' | 'unknown' | 'deferred'

/** Thrown by batchesOf to give up a block before anything is sent (for example a source row owned by another key). */
export class BlockAbandon extends Error {
	constructor(readonly reason: string) {
		super(`CL_BLOCK_ABANDON: ${reason}`)
		this.name = 'BlockAbandon'
	}
}

export type BlockLineDeps<TBlock, TBatch> = {
	line: 'catchup' | 'follow'
	/**
	 * Next block number that may be taken. `inFlight` holds the blocks already taken and not yet finished; the result must not
	 * be one of them. null means nothing can be taken right now (follow: no new finalized block).
	 */
	nextBlock: (inFlight: ReadonlySet<number>) => number | null
	/** Returns true when the catch-up line has taken every block it may take; the loop then returns once its blocks are finished. */
	finished?: () => boolean
	paused: () => BlockLinePause
	/** Reads one block. null means it cannot be read right now. A throw means the read failed. */
	readBlock: (blockNumber: number, signal: AbortSignal) => Promise<TBlock | null>
	/**
	 * All batches of the block, in fixed order. An empty array means the block has nothing to pay. May throw BlockAbandon to give
	 * the block up before anything is sent.
	 */
	batchesOf: (blockNumber: number, block: TBlock, signal: AbortSignal) => Promise<readonly TBatch[]>
	/** Sends one batch. Only an accepted answer from the signer returns 'accepted'. */
	sendBatch: (batch: TBatch, signal: AbortSignal) => Promise<BlockSendVerdict>
	/** Advances the line and waits until the new position is durable. A throw means the block did not advance. */
	advance: (blockNumber: number, block: TBlock) => Promise<void>
	/** Called once a block is finished: advanced, or given up. The caller drops the block from its own in-flight set here. */
	release?: (blockNumber: number, outcome: 'advanced' | 'abandoned') => void
	/**
	 * Called when a batch used up its counted offers. The block is then given up. `remaining` are the batches after it, which were
	 * never offered; the caller records them as not sent.
	 */
	exhausted?: (blockNumber: number, batch: TBatch, info: { attempts: number; remaining: readonly TBatch[] }) => void
	sleep: (ms: number, signal: AbortSignal) => Promise<void>
	log: (line: string) => void
	now?: () => number
}

export type BlockLineOptions = {
	idleMinMs?: number
	idleMaxMs?: number
	errorMinMs?: number
	errorMaxMs?: number
	sendRetryMs?: number
	pausePollMs?: number
	throughputLogMs?: number
	/** Blocks in flight at once, a positive integer. 1 keeps the single-block behaviour. */
	maxInFlight?: number
	/** Counted offers per batch before the block is given up, a positive integer. */
	maxOffers?: number
}

export const BLOCK_LINE_DEFAULTS: Required<BlockLineOptions> = {
	idleMinMs: 2_000,
	idleMaxMs: 15_000,
	errorMinMs: 2_000,
	errorMaxMs: 15_000,
	sendRetryMs: 10_000,
	pausePollMs: 1_000,
	throughputLogMs: 60_000,
	maxInFlight: 1,
	maxOffers: 5,
}

/**
 * Counters over all blocks of the run. When several blocks are in flight, each *Ms field is the sum of the
 * per-block times, so it can exceed the elapsed wall-clock time.
 */
export type BlockLineCounters = {
	blocks: number
	blocksWithBatches: number
	batchesAccepted: number
	abandoned: number
	exhausted: number
	readMs: number
	buildMs: number
	sendMs: number
	advanceMs: number
	lastBlock: number | null
}

const MESSAGE_MAX_CHARS = 120

function errorText(e: unknown): string {
	const raw = e instanceof Error ? e.message : String(e)
	return raw.slice(0, MESSAGE_MAX_CHARS)
}

type Work<TBlock, TBatch> = {
	blockNumber: number
	block: TBlock
	batches: readonly TBatch[]
	next: number
}

type SendEnd<TBatch> =
	| { kind: 'all' }
	| { kind: 'aborted' }
	| { kind: 'exhausted'; batch: TBatch; attempts: number; remaining: readonly TBatch[] }

export async function runBlockLine<TBlock, TBatch>(
	deps: BlockLineDeps<TBlock, TBatch>,
	signal: AbortSignal,
	options: BlockLineOptions = {}
): Promise<BlockLineCounters> {
	const o: Required<BlockLineOptions> = { ...BLOCK_LINE_DEFAULTS, ...options }
	if (!Number.isInteger(o.maxInFlight) || o.maxInFlight < 1) {
		throw new Error('clBlockLoop: maxInFlight must be a positive integer')
	}
	if (!Number.isInteger(o.maxOffers) || o.maxOffers < 1) {
		throw new Error('clBlockLoop: maxOffers must be a positive integer')
	}
	const now = deps.now ?? (() => Date.now())
	const counters: BlockLineCounters = {
		blocks: 0,
		blocksWithBatches: 0,
		batchesAccepted: 0,
		abandoned: 0,
		exhausted: 0,
		readMs: 0,
		buildMs: 0,
		sendMs: 0,
		advanceMs: 0,
		lastBlock: null,
	}
	const snapshot = (): BlockLineCounters => ({ ...counters })

	// The internal signal ends the loop when the caller aborts, and also when one task fails unexpectedly.
	const inner = new AbortController()
	const live = inner.signal
	const onOuterAbort = (): void => inner.abort()
	if (signal.aborted) inner.abort()
	else signal.addEventListener('abort', onOuterAbort, { once: true })

	const sleep = async (ms: number): Promise<void> => {
		try {
			await deps.sleep(ms, live)
		} catch {
			// Aborted: the caller checks the signal.
		}
	}

	/** Parked waiters, woken by any state change: a task finishing or an abort. */
	const waiters = new Set<() => void>()
	const notify = (): void => {
		const woken = [...waiters]
		waiters.clear()
		for (const w of woken) w()
	}
	live.addEventListener('abort', notify, { once: true })

	/** Resolves at the next state change, or after ms when given. Returns at once once aborted. */
	const waitEvent = (ms: number | null): Promise<void> => {
		if (live.aborted) return Promise.resolve()
		let wake: () => void = () => {}
		const event = new Promise<void>((resolve) => {
			wake = resolve
		})
		waiters.add(wake)
		const timed = ms === null ? null : sleep(ms)
		const done = timed === null ? event : Promise.race([event, timed])
		return done.finally(() => {
			waiters.delete(wake)
		})
	}

	/** Blocks taken and not yet finished. */
	const inFlight = new Set<number>()

	let fatal: { error: unknown } | null = null
	/** Tasks still running. Each one removes itself when it ends, whether it succeeded or failed. */
	const tasks = new Set<Promise<void>>()

	let mark = snapshot()
	let markAt = now()
	const maybeLog = (): void => {
		const t = now()
		if (t - markAt < o.throughputLogMs) return
		if (counters.blocks === mark.blocks) return
		deps.log(
			`[clBlockLoop] line=${deps.line} blocks=${counters.blocks - mark.blocks} withBatches=${counters.blocksWithBatches - mark.blocksWithBatches} batches=${counters.batchesAccepted - mark.batchesAccepted} readMs=${counters.readMs - mark.readMs} buildMs=${counters.buildMs - mark.buildMs} sendMs=${counters.sendMs - mark.sendMs} advanceMs=${counters.advanceMs - mark.advanceMs} last=${counters.lastBlock ?? 'none'}`
		)
		mark = snapshot()
		markAt = t
	}

	/** Holds while paused. Nothing is read or sent in that time. */
	const holdForPause = async (): Promise<void> => {
		while (!live.aborted && deps.paused() !== null) {
			await sleep(o.pausePollMs)
		}
	}

	/**
	 * Sends the batches of one block in order from the first one not accepted. Pauses and deferred verdicts are not counted. A
	 * failure seen while a pause is on is not counted either. A batch that uses up maxOffers gives the block up.
	 */
	const sendBlock = async (current: Work<TBlock, TBatch>): Promise<SendEnd<TBatch>> => {
		let attempts = 0
		while (current.next < current.batches.length) {
			await holdForPause()
			if (live.aborted) return { kind: 'aborted' }
			const batch = current.batches[current.next] as TBatch
			const ts = now()
			let verdict: BlockSendVerdict = 'not_accepted'
			try {
				verdict = await deps.sendBatch(batch, live)
			} catch (e) {
				if (!live.aborted) {
					deps.log(`[clBlockLoop] line=${deps.line} stage=send block=${current.blockNumber} error=${errorText(e)}`)
				}
				verdict = 'not_accepted'
			}
			counters.sendMs += now() - ts
			if (live.aborted) return { kind: 'aborted' }
			if (verdict === 'accepted') {
				current.next += 1
				counters.batchesAccepted += 1
				attempts = 0
				continue
			}
			if (verdict === 'paused') {
				await sleep(o.pausePollMs)
				continue
			}
			if (verdict === 'deferred') {
				await sleep(o.sendRetryMs)
				if (live.aborted) return { kind: 'aborted' }
				continue
			}
			// A failure returned while a pause is on is not counted.
			if (deps.paused() !== null) {
				await sleep(o.pausePollMs)
				continue
			}
			attempts += 1
			if (attempts >= o.maxOffers) {
				return {
					kind: 'exhausted',
					batch,
					attempts,
					remaining: current.batches.slice(current.next + 1),
				}
			}
			await sleep(o.sendRetryMs)
			if (live.aborted) return { kind: 'aborted' }
		}
		return { kind: 'all' }
	}

	/** One block from read to advance. Read and build failures retry this block only. */
	const runBlock = async (blockNumber: number): Promise<void> => {
		let errorDelay = o.errorMinMs
		const backoff = async (): Promise<void> => {
			await sleep(errorDelay)
			errorDelay = Math.min(errorDelay * 2, o.errorMaxMs)
		}
		const finish = (outcome: 'advanced' | 'abandoned'): void => {
			inFlight.delete(blockNumber)
			deps.release?.(blockNumber, outcome)
			maybeLog()
			notify()
		}
		let work: Work<TBlock, TBatch> | null = null

		for (;;) {
			if (live.aborted) return
			if (work === null) {
				await holdForPause()
				if (live.aborted) return

				const tr = now()
				let block: TBlock | null = null
				let readFailed = false
				let readError: unknown = null
				try {
					block = await deps.readBlock(blockNumber, live)
				} catch (e) {
					readFailed = true
					readError = e
				}
				counters.readMs += now() - tr
				if (live.aborted) return
				if (readFailed) {
					deps.log(`[clBlockLoop] line=${deps.line} stage=read block=${blockNumber} error=${errorText(readError)}`)
					await backoff()
					continue
				}
				if (block === null) {
					await backoff()
					continue
				}

				const tb = now()
				let batches: readonly TBatch[] = []
				let buildFailed = false
				let buildError: unknown = null
				try {
					batches = await deps.batchesOf(blockNumber, block, live)
				} catch (e) {
					if (e instanceof BlockAbandon) {
						counters.abandoned += 1
						deps.log(`[clBlockLoop] line=${deps.line} stage=abandon block=${blockNumber} reason=${e.reason}`)
						finish('abandoned')
						return
					}
					buildFailed = true
					buildError = e
				}
				counters.buildMs += now() - tb
				if (live.aborted) return
				if (buildFailed) {
					deps.log(`[clBlockLoop] line=${deps.line} stage=build block=${blockNumber} error=${errorText(buildError)}`)
					await backoff()
					continue
				}
				work = { blockNumber, block, batches, next: 0 }
			}

			const sent = await sendBlock(work)
			if (sent.kind === 'aborted') return
			if (sent.kind === 'exhausted') {
				counters.exhausted += 1
				counters.abandoned += 1
				deps.exhausted?.(blockNumber, sent.batch, { attempts: sent.attempts, remaining: sent.remaining })
				deps.log(`[clBlockLoop] line=${deps.line} stage=exhausted block=${blockNumber} attempts=${sent.attempts}`)
				finish('abandoned')
				return
			}

			let advanced = false
			let firstTry = true
			while (!advanced) {
				if (!firstTry) {
					await holdForPause()
					if (live.aborted) return
				}
				firstTry = false
				const ta = now()
				try {
					await deps.advance(blockNumber, work.block)
					advanced = true
				} catch (e) {
					deps.log(`[clBlockLoop] line=${deps.line} stage=advance block=${blockNumber} error=${errorText(e)}`)
					await backoff()
				} finally {
					counters.advanceMs += now() - ta
				}
			}

			counters.blocks += 1
			if (work.batches.length > 0) counters.blocksWithBatches += 1
			counters.lastBlock = blockNumber
			finish('advanced')
			return
		}
	}

	const start = (blockNumber: number): void => {
		inFlight.add(blockNumber)
		const task: Promise<void> = runBlock(blockNumber)
			.catch((e: unknown) => {
				if (fatal === null) fatal = { error: e }
				inner.abort()
			})
			.finally(() => {
				tasks.delete(task)
			})
		tasks.add(task)
	}

	let idleDelay = o.idleMinMs
	try {
		for (;;) {
			if (live.aborted) break
			if (deps.finished?.()) {
				if (inFlight.size === 0) break
				await waitEvent(null)
				continue
			}
			if (deps.paused() !== null) {
				await sleep(o.pausePollMs)
				continue
			}
			if (inFlight.size >= o.maxInFlight) {
				await waitEvent(null)
				continue
			}
			const blockNumber = deps.nextBlock(inFlight)
			if (blockNumber === null) {
				await waitEvent(idleDelay)
				idleDelay = Math.min(idleDelay * 2, o.idleMaxMs)
				continue
			}
			idleDelay = o.idleMinMs
			start(blockNumber)
		}
	} catch (e) {
		if (fatal === null) fatal = { error: e }
		inner.abort()
	}

	try {
		await Promise.allSettled([...tasks])
	} finally {
		signal.removeEventListener('abort', onOuterAbort)
	}
	if (fatal !== null) throw (fatal as { error: unknown }).error
	return snapshot()
}
