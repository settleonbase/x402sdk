/**
 * Single-block line loop for the unified CL catch-up and follow lines.
 *
 * Pure control flow. Every side effect is passed in by the caller. One block is processed at a time: a block is
 * advanced only after the signer has accepted every batch of that block. Only the signer's accepted answer
 * counts as acceptance. The module has no timers of its own, reads no environment, and touches no file system
 * or network.
 */

export type BlockLinePause = 'stop' | 'signer_fault_standby' | null

export type BlockLineDeps<TBlock, TBatch> = {
	line: 'catchup' | 'follow'
	/** Next block number. null means nothing can be processed right now (follow: no new finalized block). */
	nextBlock: () => number | null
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
}

export const BLOCK_LINE_DEFAULTS: Required<BlockLineOptions> = {
	idleMinMs: 2_000,
	idleMaxMs: 15_000,
	errorMinMs: 2_000,
	errorMaxMs: 15_000,
	sendRetryMs: 10_000,
	pausePollMs: 1_000,
	throughputLogMs: 60_000,
}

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

	const sleep = async (ms: number): Promise<void> => {
		try {
			await deps.sleep(ms, signal)
		} catch {
			// Aborted: the loop returns at its next check.
		}
	}

	let idleDelay = o.idleMinMs
	let errorDelay = o.errorMinMs
	let work: Work<TBlock, TBatch> | null = null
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

	const backoffAfterError = async (): Promise<void> => {
		await sleep(errorDelay)
		errorDelay = Math.min(errorDelay * 2, o.errorMaxMs)
	}

	for (;;) {
		if (signal.aborted) return snapshot()
		if (deps.finished?.()) return snapshot()
		if (deps.paused() !== null) {
			await sleep(o.pausePollMs)
			continue
		}

		if (work === null) {
			const blockNumber = deps.nextBlock()
			if (blockNumber === null) {
				await sleep(idleDelay)
				idleDelay = Math.min(idleDelay * 2, o.idleMaxMs)
				continue
			}
			idleDelay = o.idleMinMs

			const tr = now()
			let block: TBlock | null = null
			let readFailed = false
			let readError: unknown = null
			try {
				block = await deps.readBlock(blockNumber, signal)
			} catch (e) {
				readFailed = true
				readError = e
			}
			counters.readMs += now() - tr
			if (signal.aborted) return snapshot()
			if (readFailed) {
				deps.log(`[clBlockLoop] line=${deps.line} stage=read block=${blockNumber} error=${errorText(readError)}`)
				await backoffAfterError()
				continue
			}
			if (block === null) {
				await backoffAfterError()
				continue
			}

			const tb = now()
			let batches: readonly TBatch[] = []
			let buildFailed = false
			let buildError: unknown = null
			try {
				batches = await deps.batchesOf(blockNumber, block, signal)
			} catch (e) {
				buildFailed = true
				buildError = e
			}
			counters.buildMs += now() - tb
			if (signal.aborted) return snapshot()
			if (buildFailed) {
				deps.log(`[clBlockLoop] line=${deps.line} stage=build block=${blockNumber} error=${errorText(buildError)}`)
				await backoffAfterError()
				continue
			}
			work = { blockNumber, block, batches, next: 0 }
		}

		const current: Work<TBlock, TBatch> = work
		let droppedForPause = false
		let heldForPause = false
		while (current.next < current.batches.length) {
			if (signal.aborted) return snapshot()
			if (deps.paused() !== null) {
				// Nothing is sent while paused. The batch cache is kept: the next pass waits on the pause and resumes here.
				heldForPause = true
				break
			}
			const batch = current.batches[current.next]
			const ts = now()
			let verdict: 'accepted' | 'not_accepted' = 'not_accepted'
			try {
				verdict = await deps.sendBatch(batch, signal)
			} catch (e) {
				if (!signal.aborted) {
					deps.log(`[clBlockLoop] line=${deps.line} stage=send block=${current.blockNumber} error=${errorText(e)}`)
				}
				verdict = 'not_accepted'
			}
			counters.sendMs += now() - ts
			if (signal.aborted) return snapshot()
			if (verdict === 'accepted') {
				current.next += 1
				counters.batchesAccepted += 1
				continue
			}
			await sleep(o.sendRetryMs)
			if (signal.aborted) return snapshot()
			if (deps.paused() !== null) {
				work = null
				droppedForPause = true
				break
			}
		}
		if (heldForPause) continue
		if (droppedForPause) continue

		const ta = now()
		try {
			await deps.advance(current.blockNumber, current.block)
		} catch (e) {
			counters.advanceMs += now() - ta
			deps.log(`[clBlockLoop] line=${deps.line} stage=advance block=${current.blockNumber} error=${errorText(e)}`)
			await backoffAfterError()
			continue
		}
		counters.advanceMs += now() - ta
		counters.blocks += 1
		if (current.batches.length > 0) counters.blocksWithBatches += 1
		counters.lastBlock = current.blockNumber
		work = null
		errorDelay = o.errorMinMs
		maybeLog()
	}
}
