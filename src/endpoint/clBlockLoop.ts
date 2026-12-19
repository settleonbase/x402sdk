/**
 * Block line loop for the unified CL catch-up and follow lines.
 *
 * Pure control flow. Every side effect is passed in by the caller. Up to `maxInFlight` blocks are in flight at once
 * (default 1, which is the single-block behaviour). A block is in flight from the moment it is taken until its advance
 * is durable. Each block runs its own read, build, send and retry cycle, and a failure in one block never moves another.
 * Advances run one at a time in ascending block order: a block that is ready waits in memory while a lower block is still
 * in flight, and keeps its slot meanwhile. A block is advanced only after the signer has accepted every batch of that block.
 * Only the signer's accepted answer counts as acceptance. The module has no timers of its own, reads no environment, and
 * touches no file system or network.
 */

export type BlockLinePause = 'stop' | 'signer_fault_standby' | null

export type BlockLineDeps<TBlock, TBatch> = {
	line: 'catchup' | 'follow'
	/**
	 * Next block number that may be taken. `inFlight` holds the blocks already taken and not yet advanced; the result
	 * must not be one of them. null means nothing can be taken right now (follow: no new finalized block).
	 */
	nextBlock: (inFlight: ReadonlySet<number>) => number | null
	/** Returns true when the catch-up line has merged into the follow line; the loop then returns normally. */
	finished?: () => boolean
	paused: () => BlockLinePause
	/** Reads one block. null means it cannot be read right now. A throw means the read failed. */
	readBlock: (blockNumber: number, signal: AbortSignal) => Promise<TBlock | null>
	/** All batches of the block, in fixed order. An empty array means the block has nothing to pay. */
	batchesOf: (blockNumber: number, block: TBlock, signal: AbortSignal) => Promise<readonly TBatch[]>
	/** Sends one batch. Only an accepted answer from the signer returns 'accepted'; anything else is 'not_accepted'. */
	sendBatch: (batch: TBatch, signal: AbortSignal) => Promise<'accepted' | 'not_accepted'>
	/** Advances the line and waits until the new position is durable. A throw means the block did not advance. */
	advance: (blockNumber: number, block: TBlock) => Promise<void>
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
}

/**
 * Counters over all blocks of the run. When several blocks are in flight, each *Ms field is the sum of the
 * per-block times, so it can exceed the elapsed wall-clock time.
 */
export type BlockLineCounters = {
	blocks: number
	blocksWithBatches: number
	batchesAccepted: number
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

export async function runBlockLine<TBlock, TBatch>(
	deps: BlockLineDeps<TBlock, TBatch>,
	signal: AbortSignal,
	options: BlockLineOptions = {}
): Promise<BlockLineCounters> {
	const o: Required<BlockLineOptions> = { ...BLOCK_LINE_DEFAULTS, ...options }
	if (!Number.isInteger(o.maxInFlight) || o.maxInFlight < 1) {
		throw new Error('clBlockLoop: maxInFlight must be a positive integer')
	}
	const now = deps.now ?? (() => Date.now())
	const counters: BlockLineCounters = {
		blocks: 0,
		blocksWithBatches: 0,
		batchesAccepted: 0,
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

	/** Parked waiters, woken by any state change: a task finishing, an advance, or an abort. */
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

	/** Blocks taken and not yet advanced. Lowest first is the only one that may advance. */
	const inFlight = new Set<number>()
	const lowestInFlight = (): number => {
		let low = Number.POSITIVE_INFINITY
		for (const b of inFlight) if (b < low) low = b
		return low
	}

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
	 * Sends the batches of one block in order from the first one not accepted. Returns 'dropped' when a pause outlasts the
	 * retry wait: the batch cache is then discarded and the block is read again after the pause.
	 */
	const sendBlock = async (current: Work<TBlock, TBatch>): Promise<'all' | 'dropped'> => {
		while (current.next < current.batches.length) {
			await holdForPause()
			if (live.aborted) return 'dropped'
			const batch = current.batches[current.next]
			const ts = now()
			let verdict: 'accepted' | 'not_accepted' = 'not_accepted'
			try {
				verdict = await deps.sendBatch(batch, live)
			} catch (e) {
				if (!live.aborted) {
					deps.log(`[clBlockLoop] line=${deps.line} stage=send block=${current.blockNumber} error=${errorText(e)}`)
				}
				verdict = 'not_accepted'
			}
			counters.sendMs += now() - ts
			if (live.aborted) return 'dropped'
			if (verdict === 'accepted') {
				current.next += 1
				counters.batchesAccepted += 1
				continue
			}
			await sleep(o.sendRetryMs)
			if (live.aborted) return 'dropped'
			if (deps.paused() !== null) return 'dropped'
		}
		return 'all'
	}

	/** One block from read to advance. Failures retry this block only. */
	const runBlock = async (blockNumber: number): Promise<void> => {
		let errorDelay = o.errorMinMs
		const backoff = async (): Promise<void> => {
			await sleep(errorDelay)
			errorDelay = Math.min(errorDelay * 2, o.errorMaxMs)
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
			if (live.aborted) return
			if (sent === 'dropped') {
				work = null
				continue
			}

			// Ready: wait in memory until every lower block has advanced. The slot stays taken meanwhile.
			while (lowestInFlight() !== blockNumber) {
				if (live.aborted) return
				await waitEvent(null)
			}
			if (live.aborted) return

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
			inFlight.delete(blockNumber)
			maybeLog()
			notify()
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
