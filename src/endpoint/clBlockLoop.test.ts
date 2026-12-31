/**
 * Unit tests for the single-block line loop (clBlockLoop.ts). Every dependency is an injected fake and the sleep
 * is controlled by the test. Each test has a bounded guard: a timer aborts the loop and marks the test failed.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { BlockAbandon, runBlockLine, type BlockLineDeps, type BlockLinePause } from './clBlockLoop.js'

type Block = { n: number }
type Batch = { tag: string }

const ONE_MS = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve))

function guard(ms = 5_000): { ac: AbortController; finish: () => void } {
	const ac = new AbortController()
	let fired = false
	const timer = setTimeout(() => {
		fired = true
		ac.abort()
	}, ms)
	return {
		ac,
		finish: () => {
			clearTimeout(timer)
			assert.equal(fired, false, 'guard timer fired: the loop did not stop by itself')
		},
	}
}

type Overrides = Partial<BlockLineDeps<Block, Batch>>

function deps(over: Overrides): BlockLineDeps<Block, Batch> {
	return {
		line: 'catchup',
		nextBlock: () => null,
		paused: (): BlockLinePause => null,
		readBlock: async (n) => ({ n }),
		batchesOf: async () => [],
		sendBatch: async () => 'accepted',
		advance: async () => {},
		sleep: async () => {},
		log: () => {},
		...over,
	}
}

/** Fake sleep: records the delay, yields to the event loop, and aborts the run after maxSleeps calls. */
function recordingSleep(delays: number[], maxSleeps: number, ac: AbortController) {
	return async (ms: number): Promise<void> => {
		delays.push(ms)
		await ONE_MS()
		if (delays.length >= maxSleeps) ac.abort()
	}
}

test('L1 three consecutive empty blocks advance in order with no sleep', async () => {
	const g = guard()
	const queue = [100, 101, 102]
	const advanced: number[] = []
	const delays: number[] = []
	const counters = await runBlockLine(
		deps({
			nextBlock: () => (queue.length > 0 ? (queue.shift() as number) : null),
			finished: () => advanced.length >= 3,
			advance: async (n) => {
				advanced.push(n)
			},
			sleep: recordingSleep(delays, 50, g.ac),
		}),
		g.ac.signal
	)
	g.finish()
	assert.deepEqual(advanced, [100, 101, 102])
	assert.equal(delays.length, 0)
	assert.equal(counters.blocks, 3)
	assert.equal(counters.blocksWithBatches, 0)
	assert.equal(counters.lastBlock, 102)
})

test('L2 one block with two batches: second batch resent as the same object, no advance before all accepted', async () => {
	const g = guard()
	const batchA: Batch = { tag: 'A' }
	const batchB: Batch = { tag: 'B' }
	const sent: Batch[] = []
	let sendCount = 0
	let readCount = 0
	let buildCount = 0
	let advanceBeforeBAccepted = -1
	const advanced: number[] = []
	const delays: number[] = []
	await runBlockLine(
		deps({
			nextBlock: () => (advanced.length === 0 ? 200 : null),
			finished: () => advanced.length >= 1,
			readBlock: async (n) => {
				readCount += 1
				return { n }
			},
			batchesOf: async () => {
				buildCount += 1
				return [batchA, batchB]
			},
			sendBatch: async (batch) => {
				sent.push(batch)
				sendCount += 1
				if (batch === batchA) return 'accepted'
				// batch B: two refusals, then accepted
				if (sendCount < 4) return 'not_accepted'
				advanceBeforeBAccepted = advanced.length
				return 'accepted'
			},
			advance: async (n) => {
				advanced.push(n)
			},
			sleep: recordingSleep(delays, 50, g.ac),
		}),
		g.ac.signal,
		{ sendRetryMs: 7_000 }
	)
	g.finish()
	assert.equal(sent.filter((b) => b === batchA).length, 1)
	const bSends = sent.filter((b) => b === batchB)
	assert.equal(bSends.length, 3)
	assert.equal(bSends[0], bSends[1])
	assert.equal(bSends[1], bSends[2])
	assert.deepEqual(delays, [7_000, 7_000])
	assert.equal(readCount, 1)
	assert.equal(buildCount, 1)
	assert.equal(advanceBeforeBAccepted, 0)
	assert.deepEqual(advanced, [200])
})

test('L3 a batch that is never accepted never advances the block', async () => {
	const g = guard()
	let advanceCount = 0
	const delays: number[] = []
	const counters = await runBlockLine(
		deps({
			nextBlock: () => 300,
			batchesOf: async () => [{ tag: 'never' }],
			sendBatch: async () => 'not_accepted',
			advance: async () => {
				advanceCount += 1
			},
			sleep: recordingSleep(delays, 5, g.ac),
		}),
		g.ac.signal
	)
	g.finish()
	assert.equal(advanceCount, 0)
	assert.equal(counters.blocks, 0)
	assert.equal(counters.lastBlock, null)
	assert.equal(delays.length, 5)
})

test('L4 at most one dependency call is in flight at any time', async () => {
	const g = guard()
	let inflight = 0
	let maxInflight = 0
	const enter = () => {
		inflight += 1
		maxInflight = Math.max(maxInflight, inflight)
	}
	const leave = () => {
		inflight -= 1
	}
	const advanced: number[] = []
	const queue = [400, 401]
	let refusals = 0
	await runBlockLine(
		deps({
			nextBlock: () => (queue.length > 0 ? (queue[0] as number) : null),
			finished: () => advanced.length >= 2,
			readBlock: async (n) => {
				enter()
				await ONE_MS()
				leave()
				return { n }
			},
			batchesOf: async () => {
				enter()
				await ONE_MS()
				leave()
				return [{ tag: 'x' }, { tag: 'y' }]
			},
			sendBatch: async () => {
				enter()
				await ONE_MS()
				leave()
				refusals += 1
				return refusals % 3 === 0 ? 'accepted' : 'not_accepted'
			},
			advance: async (n) => {
				enter()
				await ONE_MS()
				leave()
				advanced.push(n)
				queue.shift()
			},
			sleep: recordingSleep([], 200, g.ac),
		}),
		g.ac.signal,
		{ sendRetryMs: 1, pausePollMs: 1, idleMinMs: 1, idleMaxMs: 1, errorMinMs: 1, errorMaxMs: 1 }
	)
	g.finish()
	assert.equal(maxInflight, 1)
	assert.equal(inflight, 0)
	assert.deepEqual(advanced, [400, 401])
})

test('L5 pause freezes all five dependencies; resume does not re-read the frozen block and resends from the first batch not accepted', async () => {
	const g = guard()
	let pauseMode: BlockLinePause = null
	const calls = { nextBlock: 0, readBlock: 0, batchesOf: 0, sendBatch: 0, advance: 0 }
	const sentTags: string[] = []
	const advanced: number[] = []
	let pausedSnapshot: string | null = null
	let pausedSleeps = 0
	let advancesBeforePause = -1
	let pausedChanged = false
	const total = () => JSON.stringify(calls)
	// Assertions are not made here: the loop swallows sleep errors, so violations are recorded and checked after the run.
	const sleep = async (_ms: number): Promise<void> => {
		await ONE_MS()
		if (pauseMode !== null) {
			if (pausedSnapshot === null) pausedSnapshot = total()
			else if (total() !== pausedSnapshot) pausedChanged = true
			pausedSleeps += 1
			if (pausedSleeps >= 3) {
				pauseMode = null
			}
		}
	}
	await runBlockLine(
		deps({
			nextBlock: () => {
				calls.nextBlock += 1
				return advanced.length === 0 ? 500 : advanced.length === 1 ? 501 : null
			},
			finished: () => advanced.length >= 2,
			paused: () => pauseMode,
			readBlock: async (n) => {
				calls.readBlock += 1
				return { n }
			},
			batchesOf: async () => {
				calls.batchesOf += 1
				return [{ tag: 'A' }, { tag: 'B' }]
			},
			sendBatch: async (batch) => {
				calls.sendBatch += 1
				sentTags.push(batch.tag)
				if (batch.tag === 'B' && sentTags.filter((t) => t === 'B').length === 1) {
					pauseMode = 'signer_fault_standby'
					advancesBeforePause = advanced.length
					return 'not_accepted'
				}
				return 'accepted'
			},
			advance: async (n) => {
				calls.advance += 1
				advanced.push(n)
			},
			sleep,
		}),
		g.ac.signal,
		{ sendRetryMs: 1, pausePollMs: 1 }
	)
	g.finish()
	assert.equal(pausedChanged, false, 'a dependency was called while paused')
	assert.equal(advancesBeforePause, 0)
	assert.equal(pausedSnapshot !== null, true)
	// Block 500: A accepted, B refused while the pause was set, then the frozen B is sent again after resume. Block 501 follows.
	assert.deepEqual(sentTags.slice(0, 5), ['A', 'B', 'B', 'A', 'B'])
	assert.equal(calls.readBlock, 2, 'one read per block; the frozen block was not read again')
	assert.equal(calls.batchesOf, 2, 'one batch build per block; the frozen batches were not rebuilt')
	assert.deepEqual(advanced, [500, 501])
})

test('L5b a stop pause before any work calls nothing until it clears', async () => {
	const g = guard()
	let pauseMode: BlockLinePause = 'stop'
	let polls = 0
	const calls = { nextBlock: 0, readBlock: 0, batchesOf: 0, sendBatch: 0, advance: 0 }
	const advanced: number[] = []
	await runBlockLine(
		deps({
			nextBlock: () => {
				calls.nextBlock += 1
				return advanced.length === 0 ? 510 : null
			},
			finished: () => advanced.length >= 1,
			paused: () => pauseMode,
			readBlock: async (n) => {
				calls.readBlock += 1
				return { n }
			},
			batchesOf: async () => {
				calls.batchesOf += 1
				return []
			},
			sendBatch: async () => {
				calls.sendBatch += 1
				return 'accepted'
			},
			advance: async (n) => {
				calls.advance += 1
				advanced.push(n)
			},
			sleep: async () => {
				await ONE_MS()
				polls += 1
				if (polls === 4) pauseMode = null
			},
		}),
		g.ac.signal
	)
	g.finish()
	assert.equal(polls, 4)
	assert.deepEqual(calls, { nextBlock: 1, readBlock: 1, batchesOf: 1, sendBatch: 0, advance: 1 })
	assert.deepEqual(advanced, [510])
})

test('L6 idle backoff doubles to the cap and resets once a block is obtained', async () => {
	const g = guard()
	const delays: number[] = []
	let nulls = 0
	const advanced: number[] = []
	await runBlockLine(
		deps({
			nextBlock: () => {
				if (advanced.length >= 1) return null
				nulls += 1
				// five idle answers, then a block
				if (nulls <= 5) return null
				return 600
			},
			finished: () => advanced.length >= 1 && delays.length >= 7,
			advance: async (n) => {
				advanced.push(n)
			},
			sleep: recordingSleep(delays, 7, g.ac),
		}),
		g.ac.signal
	)
	g.finish()
	assert.deepEqual(delays.slice(0, 5), [2_000, 4_000, 8_000, 15_000, 15_000])
	assert.deepEqual(advanced, [600])
})

test('L6b after a block was obtained the idle backoff starts again from the minimum', async () => {
	const g = guard()
	const delays: number[] = []
	const script: Array<number | null> = [null, null, 700, null, null]
	const advanced: number[] = []
	await runBlockLine(
		deps({
			nextBlock: () => (script.length > 0 ? (script.shift() as number | null) : null),
			finished: () => advanced.length >= 1 && delays.length >= 4,
			advance: async (n) => {
				advanced.push(n)
			},
			sleep: recordingSleep(delays, 4, g.ac),
		}),
		g.ac.signal
	)
	g.finish()
	assert.deepEqual(delays, [2_000, 4_000, 2_000, 4_000])
	assert.deepEqual(advanced, [700])
})

test('L7 read null, read throw and build throw each keep the same block and back off', async () => {
	const modes = ['read-throws', 'read-null', 'build-throws'] as const
	for (const mode of modes) {
		const g = guard()
		const delays: number[] = []
		const seenBlocks: number[] = []
		const logs: string[] = []
		let advanceCount = 0
		await runBlockLine(
			deps({
				log: (line) => logs.push(line),
				nextBlock: () => 800,
				readBlock: async (n) => {
					seenBlocks.push(n)
					if (mode === 'read-throws') throw new Error('rpc down')
					if (mode === 'read-null') return null
					return { n }
				},
				batchesOf: async () => {
					if (mode === 'build-throws') throw new Error('bad block')
					return []
				},
				advance: async () => {
					advanceCount += 1
				},
				sleep: recordingSleep(delays, 3, g.ac),
			}),
			g.ac.signal
		)
		g.finish()
		assert.equal(advanceCount, 0, mode)
		assert.deepEqual(delays, [2_000, 4_000, 8_000], mode)
		assert.ok(seenBlocks.length >= 3, mode)
		assert.ok(seenBlocks.every((n) => n === 800), mode)
		// A read that returns null is not logged; a throw logs one line per attempt with the block number and message.
		assert.equal(logs.length, mode === 'read-null' ? 0 : 3, mode)
		if (mode === 'read-throws') {
			assert.ok(logs.every((l) => l === '[clBlockLoop] line=catchup stage=read block=800 error=rpc down'), mode)
		}
		if (mode === 'build-throws') {
			assert.ok(logs.every((l) => l === '[clBlockLoop] line=catchup stage=build block=800 error=bad block'), mode)
		}
	}
})

test('L8 advance fails once: retry reuses the batch cache, sends nothing again, then moves on', async () => {
	const g = guard()
	const sentTags: string[] = []
	const advanceCalls: number[] = []
	let advanceAttempt = 0
	const advanced: number[] = []
	const delays: number[] = []
	await runBlockLine(
		deps({
			nextBlock: () => (advanced.length === 0 ? 900 : advanced.length === 1 ? 901 : null),
			finished: () => advanced.length >= 2,
			batchesOf: async (n) => (n === 900 ? [{ tag: 'only' }] : []),
			sendBatch: async (b) => {
				sentTags.push(b.tag)
				return 'accepted'
			},
			advance: async (n) => {
				advanceCalls.push(n)
				advanceAttempt += 1
				if (advanceAttempt === 1) throw new Error('fsync failed')
				advanced.push(n)
			},
			sleep: recordingSleep(delays, 10, g.ac),
		}),
		g.ac.signal
	)
	g.finish()
	assert.deepEqual(sentTags, ['only'])
	assert.deepEqual(advanceCalls, [900, 900, 901])
	assert.deepEqual(advanced, [900, 901])
	assert.deepEqual(delays, [2_000])
})

test('L9 finished() ends the loop and the counters match the work done', async () => {
	const g = guard()
	const advanced: number[] = []
	const counters = await runBlockLine(
		deps({
			nextBlock: () => 1000 + advanced.length,
			finished: () => advanced.length >= 2,
			batchesOf: async () => [{ tag: 'z' }],
			advance: async (n) => {
				advanced.push(n)
			},
		}),
		g.ac.signal
	)
	g.finish()
	assert.equal(counters.blocks, 2)
	assert.equal(counters.blocksWithBatches, 2)
	assert.equal(counters.batchesAccepted, 2)
	assert.equal(counters.lastBlock, 1001)
})

test('L9b abort returns the counters without throwing', async () => {
	const g = guard()
	const advanced: number[] = []
	const counters = await runBlockLine(
		deps({
			nextBlock: () => 1100 + advanced.length,
			advance: async (n) => {
				advanced.push(n)
				if (advanced.length === 1) g.ac.abort()
			},
		}),
		g.ac.signal
	)
	g.finish()
	assert.equal(counters.blocks, 1)
	assert.deepEqual(advanced, [1100])
})

test('L10 throughput line has the fixed format and per-interval numbers', async () => {
	const g = guard()
	let t = 0
	const logs: string[] = []
	const advanced: number[] = []
	await runBlockLine(
		deps({
			line: 'follow',
			nextBlock: () => 1200 + advanced.length,
			finished: () => advanced.length >= 2,
			now: () => t,
			readBlock: async (n) => {
				t += 300
				return { n }
			},
			batchesOf: async () => [{ tag: 'x' }],
			sendBatch: async () => {
				t += 50
				return 'accepted'
			},
			advance: async (n) => {
				t += 400
				advanced.push(n)
			},
			log: (line) => logs.push(line),
		}),
		g.ac.signal,
		{ throughputLogMs: 1_000 }
	)
	g.finish()
	assert.deepEqual(logs, [
		'[clBlockLoop] line=follow blocks=2 withBatches=2 batches=2 readMs=600 buildMs=0 sendMs=100 advanceMs=800 last=1201',
	])
})

test('L11 sendBatch throws: counted as not accepted, one log line with at most 120 message characters, then resent', async () => {
	const g = guard()
	const logs: string[] = []
	const advanced: number[] = []
	const delays: number[] = []
	let calls = 0
	await runBlockLine(
		deps({
			nextBlock: () => (advanced.length === 0 ? 1300 : null),
			finished: () => advanced.length >= 1,
			batchesOf: async () => [{ tag: 'P' }],
			sendBatch: async () => {
				calls += 1
				if (calls === 1) throw new Error('x'.repeat(200))
				return 'accepted'
			},
			advance: async (n) => {
				advanced.push(n)
			},
			sleep: recordingSleep(delays, 5, g.ac),
			log: (line) => logs.push(line),
		}),
		g.ac.signal,
		{ sendRetryMs: 3_000 }
	)
	g.finish()
	assert.equal(calls, 2)
	assert.deepEqual(delays, [3_000])
	assert.deepEqual(advanced, [1300])
	assert.deepEqual(logs, [`[clBlockLoop] line=catchup stage=send block=1300 error=${'x'.repeat(120)}`])
})

test('L20 a pause that appears after the first batch is accepted stops the second send; resume sends the same objects', async () => {
	const g = guard()
	let pauseMode: BlockLinePause = null
	const cache: Batch[] = [{ tag: 'A' }, { tag: 'B' }, { tag: 'C' }]
	const sent: Batch[] = []
	const advanced: number[] = []
	let sendsWhilePaused = 0
	let pausedPolls = 0
	await runBlockLine(
		deps({
			nextBlock: () => (advanced.length === 0 ? 600 : null),
			finished: () => advanced.length >= 1,
			paused: () => pauseMode,
			readBlock: async (n) => ({ n }),
			batchesOf: async () => cache,
			sendBatch: async (batch) => {
				if (pauseMode !== null) sendsWhilePaused += 1
				sent.push(batch)
				if (sent.length === 1) pauseMode = 'signer_fault_standby'
				return 'accepted'
			},
			advance: async (n) => {
				advanced.push(n)
			},
			sleep: async () => {
				await ONE_MS()
				if (pauseMode !== null) {
					pausedPolls += 1
					if (pausedPolls >= 3) pauseMode = null
				}
			},
		}),
		g.ac.signal,
		{ pausePollMs: 1 }
	)
	g.finish()
	assert.equal(sendsWhilePaused, 0, 'a batch was sent while paused')
	assert.equal(sent.length, 3)
	assert.equal(sent[0], cache[0])
	assert.equal(sent[1], cache[1])
	assert.equal(sent[2], cache[2])
	assert.deepEqual(advanced, [600])
})

// ---- Up to maxInFlight blocks in flight (independent advance, per-block retry, pause, abort, errors) ----

type Gate = { promise: Promise<void>; open: () => void }

function gate(): Gate {
	let open: () => void = () => {}
	const promise = new Promise<void>((resolve) => {
		open = resolve
	})
	return { promise, open }
}

/** Sleep that yields to the event loop, so the test can observe the loop between steps. */
const yieldSleep = async (_ms: number, signal: AbortSignal): Promise<void> => {
	if (signal.aborted) return
	await ONE_MS()
}

/** Bounded wait for a condition, yielding between checks. */
async function untilTrue(cond: () => boolean, label: string, maxIters = 20_000): Promise<void> {
	for (let i = 0; i < maxIters; i++) {
		if (cond()) return
		await ONE_MS()
	}
	throw new Error(`timeout waiting for: ${label}`)
}

async function settle(n: number): Promise<void> {
	for (let i = 0; i < n; i++) await ONE_MS()
}

/** Blocks 1..last are offered in ascending order, skipping any in flight or already advanced. */
/** Offers one block once, like the production counter: a given-up block is never offered again. */
function takeOnce(n: number): () => number | null {
	let taken = false
	return () => {
		if (taken) return null
		taken = true
		return n
	}
}

function offerUpTo(last: number, done: Set<number>): (inFlight: ReadonlySet<number>) => number | null {
	return (inFlight) => {
		for (let n = 1; n <= last; n++) if (!inFlight.has(n) && !done.has(n)) return n
		return null
	}
}

test('M1 two blocks in flight at once and never a third: the third is read only after a slot frees, and a finished block frees its slot at once', async () => {
	const g = guard()
	const gates = new Map<number, Gate>()
	for (const n of [1, 2, 3, 4, 5]) gates.set(n, gate())
	const done = new Set<number>()
	const advanced: number[] = []
	const readOrder: number[] = []
	let inReads = 0
	let maxInReads = 0
	try {
		const loop = runBlockLine<Block, Batch>(
			deps({
				nextBlock: offerUpTo(5, done),
				sleep: yieldSleep,
				readBlock: async (n) => {
					readOrder.push(n)
					inReads += 1
					maxInReads = Math.max(maxInReads, inReads)
					await gates.get(n)!.promise
					inReads -= 1
					return { n }
				},
				advance: async (n) => {
					advanced.push(n)
					done.add(n)
				},
			}),
			g.ac.signal,
			{ maxInFlight: 2 }
		)
		await untilTrue(() => readOrder.length === 2, 'two reads in flight')
		await settle(60)
		assert.deepEqual(readOrder, [1, 2], 'a third block was read while two were in flight')
		// Block 2 completes first: it advances at once (no wait for block 1) and its slot takes block 3.
		gates.get(2)!.open()
		await untilTrue(() => advanced.length === 1, 'block 2 advanced while block 1 is still held')
		assert.deepEqual(advanced, [2], 'block 2 did not advance at once')
		await untilTrue(() => readOrder.length === 3, 'block 3 taken into the slot block 2 freed')
		assert.deepEqual(readOrder, [1, 2, 3])
		gates.get(1)!.open()
		await untilTrue(() => advanced.length === 2, 'block 1 advanced')
		assert.deepEqual(advanced, [2, 1])
		await untilTrue(() => readOrder.length === 4, 'block 4 taken as the slot freed')
		assert.deepEqual(readOrder, [1, 2, 3, 4])
		assert.equal(maxInReads, 2, 'more than two reads were in flight at once')
		for (const n of [3, 4, 5]) gates.get(n)!.open()
		await untilTrue(() => advanced.length === 5, 'all five blocks advanced')
		assert.deepEqual([...advanced].sort((a, b) => a - b), [1, 2, 3, 4, 5])
		g.ac.abort()
		await loop
	} finally {
		g.ac.abort()
		for (const gt of gates.values()) gt.open()
		g.finish()
	}
})

test('M2 out-of-order completion: the higher block advances without waiting for the lower block; the lower block advances when it completes', async () => {
	const g = guard()
	const lower = gate()
	const done = new Set<number>()
	const advanced: number[] = []
	const readOrder: number[] = []
	try {
		const loop = runBlockLine<Block, Batch>(
			deps({
				nextBlock: offerUpTo(3, done),
				sleep: yieldSleep,
				readBlock: async (n) => {
					readOrder.push(n)
					if (n === 1) await lower.promise
					return { n }
				},
				advance: async (n) => {
					advanced.push(n)
					done.add(n)
				},
			}),
			g.ac.signal,
			{ maxInFlight: 2 }
		)
		// Block 2 completes first and advances at once; its slot then takes block 3. Block 1 is still held.
		await untilTrue(() => advanced.length === 2, 'block 2 advanced while block 1 is held')
		assert.deepEqual(advanced, [2, 3].slice(0, advanced.length), 'the higher block did not wait for the lower one')
		assert.equal(advanced.includes(1), false, 'block 1 cannot advance before it completes')
		lower.open()
		await untilTrue(() => advanced.length === 3, 'all three blocks advanced')
		assert.deepEqual([...advanced].sort((a, b) => a - b), [1, 2, 3], 'every block advanced exactly once')
		g.ac.abort()
		await loop
	} finally {
		g.ac.abort()
		lower.open()
		g.finish()
	}
})

test('M3 a lower block that keeps failing: the higher block advances, a third block takes the freed slot, and the failing block never advances', async () => {
	const g = guard()
	const done = new Set<number>()
	const advanced: number[] = []
	const reads: Record<number, number> = { 1: 0, 2: 0, 3: 0 }
	try {
		const loop = runBlockLine<Block, Batch>(
			deps({
				nextBlock: offerUpTo(3, done),
				sleep: yieldSleep,
				readBlock: async (n) => {
					reads[n] += 1
					if (n === 1) throw new Error('synthetic read failure of block 1')
					return { n }
				},
				advance: async (n) => {
					advanced.push(n)
					done.add(n)
				},
			}),
			g.ac.signal,
			{ maxInFlight: 2 }
		)
		await untilTrue(() => reads[1] >= 5, 'block 1 failed five times')
		await untilTrue(() => advanced.includes(3), 'block 3 advanced past the failing block 1')
		assert.equal(reads[2], 1, 'block 2 was read more than once')
		assert.equal(reads[3], 1, 'block 3 was read once, in the slot block 2 freed')
		assert.equal(advanced.includes(1), false, 'the failing block 1 advanced')
		g.ac.abort()
		await loop
		assert.equal(advanced.includes(1), false)
	} finally {
		g.ac.abort()
		g.finish()
	}
})

test('M4 a send error with the TLS text retries only its block with the same batch object; the other block is unaffected', async () => {
	const g = guard()
	const done = new Set<number>()
	const advanced: number[] = []
	const batch1 = { tag: 'b1' }
	const batch2 = { tag: 'b2' }
	const sent: { tag: string; ok: boolean }[] = []
	const reads: Record<number, number> = { 1: 0, 2: 0 }
	let failedOnce = false
	try {
		const loop = runBlockLine<Block, { tag: string }>(
			{
				line: 'catchup',
				nextBlock: offerUpTo(2, done),
				paused: (): BlockLinePause => null,
				readBlock: async (n) => {
					reads[n] += 1
					return { n }
				},
				batchesOf: async (n) => (n === 1 ? [batch1] : [batch2]),
				sendBatch: async (batch) => {
					if (batch === batch1 && !failedOnce) {
						failedOnce = true
						sent.push({ tag: batch.tag, ok: false })
						throw new Error('CL payment TLS request unavailable')
					}
					sent.push({ tag: batch.tag, ok: true })
					return 'accepted'
				},
				advance: async (n) => {
					advanced.push(n)
					done.add(n)
				},
				sleep: yieldSleep,
				log: () => {},
			},
			g.ac.signal,
			{ maxInFlight: 2 }
		)
		await untilTrue(() => advanced.length === 2, 'both blocks advanced')
		assert.equal(reads[1], 1, 'block 1 was read again after a send error')
		assert.equal(reads[2], 1, 'block 2 was read more than once')
		assert.deepEqual(
			sent.filter((s) => s.tag === 'b1').map((s) => s.ok),
			[false, true],
			'block 1 batch was not retried once with the same batch'
		)
		assert.equal(sent.filter((s) => s.tag === 'b2').length, 1, 'block 2 batch was sent more than once')
		assert.deepEqual(advanced, [2, 1])
		g.ac.abort()
		await loop
	} finally {
		g.ac.abort()
		g.finish()
	}
})

test('M5 a block with several batches: a failed later batch resends only from itself; accepted batches are not sent again', async () => {
	const g = guard()
	const done = new Set<number>()
	const batches = [{ tag: 'b0' }, { tag: 'b1' }, { tag: 'b2' }]
	const counts = new Map<string, number>()
	let failed = false
	const advanced: number[] = []
	let reads = 0
	try {
		const loop = runBlockLine<Block, { tag: string }>(
			{
				line: 'follow',
				nextBlock: offerUpTo(1, done),
				paused: (): BlockLinePause => null,
				readBlock: async (n) => {
					reads += 1
					return { n }
				},
				batchesOf: async () => batches,
				sendBatch: async (batch) => {
					counts.set(batch.tag, (counts.get(batch.tag) ?? 0) + 1)
					if (batch.tag === 'b1' && !failed) {
						failed = true
						return 'not_accepted'
					}
					return 'accepted'
				},
				advance: async (n) => {
					advanced.push(n)
					done.add(n)
				},
				sleep: yieldSleep,
				log: () => {},
			},
			g.ac.signal,
			{ maxInFlight: 2, sendRetryMs: 1 }
		)
		await untilTrue(() => advanced.length === 1, 'block advanced')
		assert.equal(reads, 1, 'the block was read again')
		assert.equal(counts.get('b0'), 1, 'accepted batch b0 was sent again')
		assert.equal(counts.get('b1'), 2, 'batch b1 was not retried once')
		assert.equal(counts.get('b2'), 1, 'batch b2 was sent more than once')
		g.ac.abort()
		await loop
	} finally {
		g.ac.abort()
		g.finish()
	}
})

test('M6a paused before a read: nothing is read while paused, and the read starts after the resume', async () => {
	const g = guard()
	const done = new Set<number>()
	let paused = true
	let reads = 0
	const advanced: number[] = []
	try {
		const loop = runBlockLine<Block, Batch>(
			deps({
				nextBlock: offerUpTo(1, done),
				paused: () => (paused ? 'stop' : null),
				sleep: yieldSleep,
				readBlock: async (n) => {
					reads += 1
					return { n }
				},
				advance: async (n) => {
					advanced.push(n)
					done.add(n)
				},
			}),
			g.ac.signal,
			{ maxInFlight: 2 }
		)
		await settle(80)
		assert.equal(reads, 0, 'a block was read while paused')
		paused = false
		await untilTrue(() => advanced.length === 1, 'block advanced after resume')
		g.ac.abort()
		await loop
	} finally {
		g.ac.abort()
		g.finish()
	}
})

test('M6b paused before the second batch of a block: nothing is sent while paused, the rest is sent after the resume', async () => {
	const g = guard()
	const done = new Set<number>()
	let paused = false
	const sends: string[] = []
	const advanced: number[] = []
	try {
		const loop = runBlockLine<Block, { tag: string }>(
			{
				line: 'catchup',
				nextBlock: offerUpTo(1, done),
				paused: (): BlockLinePause => (paused ? 'stop' : null),
				readBlock: async (n) => ({ n }),
				batchesOf: async () => [{ tag: 'b0' }, { tag: 'b1' }],
				sendBatch: async (batch) => {
					sends.push(batch.tag)
					if (batch.tag === 'b0') paused = true
					return 'accepted'
				},
				advance: async (n) => {
					advanced.push(n)
					done.add(n)
				},
				sleep: yieldSleep,
				log: () => {},
			},
			g.ac.signal,
			{ maxInFlight: 2 }
		)
		await untilTrue(() => sends.length === 1, 'first batch sent')
		await settle(80)
		assert.deepEqual(sends, ['b0'], 'a batch was sent while paused')
		assert.deepEqual(advanced, [], 'block advanced before all batches were accepted')
		paused = false
		await untilTrue(() => advanced.length === 1, 'block advanced after resume')
		assert.deepEqual(sends, ['b0', 'b1'])
		g.ac.abort()
		await loop
	} finally {
		g.ac.abort()
		g.finish()
	}
})

test('M6c a failed send followed by a pause: the frozen batches are kept, never re-read, nothing is sent while paused, the same batch is sent after the resume', async () => {
	const g = guard()
	const done = new Set<number>()
	let paused = false
	let reads = 0
	const sends: string[] = []
	const advanced: number[] = []
	try {
		const loop = runBlockLine<Block, { tag: string }>(
			{
				line: 'catchup',
				nextBlock: offerUpTo(1, done),
				paused: (): BlockLinePause => (paused ? 'stop' : null),
				readBlock: async (n) => {
					reads += 1
					return { n }
				},
				batchesOf: async () => [{ tag: 'b0' }],
				sendBatch: async (batch) => {
					sends.push(batch.tag)
					if (sends.length === 1) {
						paused = true
						return 'not_accepted'
					}
					return 'accepted'
				},
				advance: async (n) => {
					advanced.push(n)
					done.add(n)
				},
				sleep: yieldSleep,
				log: () => {},
			},
			g.ac.signal,
			{ maxInFlight: 2, sendRetryMs: 1 }
		)
		await untilTrue(() => sends.length === 1, 'first send')
		await settle(80)
		assert.equal(sends.length, 1, 'a send happened while paused')
		assert.equal(reads, 1, 'the block was read again while paused')
		paused = false
		await untilTrue(() => advanced.length === 1, 'block advanced after resume')
		assert.equal(reads, 1, 'the frozen block was read again after the resume')
		assert.deepEqual(sends, ['b0', 'b0'], 'the same frozen batch is sent again after the resume; the pause did not count')
		g.ac.abort()
		await loop
	} finally {
		g.ac.abort()
		g.finish()
	}
})

test('M7 an advance failure retries only the advance: no read and no send is repeated', async () => {
	const g = guard()
	let reads = 0
	let sends = 0
	let advanceCalls = 0
	const advanced: number[] = []
	const done = new Set<number>()
	try {
		const loop = runBlockLine<Block, Batch>(
			deps({
				nextBlock: offerUpTo(1, done),
				sleep: yieldSleep,
				readBlock: async (n) => {
					reads += 1
					return { n }
				},
				batchesOf: async () => [{ tag: 'b0' }],
				sendBatch: async () => {
					sends += 1
					return 'accepted'
				},
				advance: async (n) => {
					advanceCalls += 1
					if (advanceCalls === 1) throw new Error('synthetic advance failure')
					advanced.push(n)
					done.add(n)
				},
			}),
			g.ac.signal,
			{ maxInFlight: 2 }
		)
		await untilTrue(() => advanced.length === 1, 'block advanced on retry')
		assert.equal(advanceCalls, 2)
		assert.equal(reads, 1, 'the block was read again after an advance failure')
		assert.equal(sends, 1, 'a batch was sent again after an advance failure')
		g.ac.abort()
		await loop
	} finally {
		g.ac.abort()
		g.finish()
	}
})

test('M8 abort with two blocks in flight: both return, the loop resolves, and no read is started after the abort', async () => {
	const g = guard()
	const done = new Set<number>()
	const reads: number[] = []
	try {
		const loop = runBlockLine<Block, Batch>(
			deps({
				nextBlock: offerUpTo(3, done),
				sleep: yieldSleep,
				readBlock: async (n, s) => {
					reads.push(n)
					await new Promise<void>((resolve) => s.addEventListener('abort', () => resolve()))
					return null
				},
			}),
			g.ac.signal,
			{ maxInFlight: 2 }
		)
		await untilTrue(() => reads.length === 2, 'two reads in flight')
		g.ac.abort()
		await loop
		await settle(60)
		assert.equal(reads.length, 2, 'a read was started after the abort')
	} finally {
		g.ac.abort()
		g.finish()
	}
})

test('M9 maxInFlight must be a positive integer: 0, 1.5, -1 and NaN are refused', async () => {
	for (const bad of [0, 1.5, -1, Number.NaN]) {
		const ac = new AbortController()
		await assert.rejects(runBlockLine<Block, Batch>(deps({}), ac.signal, { maxInFlight: bad }), /maxInFlight/)
	}
})

test('M10 an unexpected error from nextBlock is not swallowed: the loop rejects with it and the block in flight ends', async () => {
	const g = guard()
	let calls = 0
	let readsStarted = 0
	let readsEnded = 0
	try {
		await assert.rejects(
			runBlockLine<Block, Batch>(
				deps({
					nextBlock: () => {
						calls += 1
						if (calls === 1) return 1
						throw new Error('synthetic nextBlock failure')
					},
					sleep: yieldSleep,
					readBlock: async (_n, s) => {
						readsStarted += 1
						if (!s.aborted) await new Promise<void>((resolve) => s.addEventListener('abort', () => resolve()))
						readsEnded += 1
						return null
					},
				}),
				g.ac.signal,
				{ maxInFlight: 2 }
			),
			/synthetic nextBlock failure/
		)
		assert.equal(readsStarted, readsEnded, 'a read in flight did not end')
	} finally {
		g.ac.abort()
		g.finish()
	}
})

test('M11 maxInFlight 1 keeps the single-block call order: the next block is asked only after the previous advance', async () => {
	const g = guard()
	const done = new Set<number>()
	const events: string[] = []
	try {
		const loop = runBlockLine<Block, Batch>(
			deps({
				nextBlock: (inFlight) => {
					events.push(`next:${inFlight.size}`)
					return offerUpTo(2, done)(inFlight)
				},
				sleep: yieldSleep,
				readBlock: async (n) => {
					events.push(`read:${n}`)
					return { n }
				},
				batchesOf: async (n) => {
					events.push(`build:${n}`)
					return [{ tag: `b${n}` }]
				},
				sendBatch: async (batch) => {
					events.push(`send:${batch.tag}`)
					return 'accepted'
				},
				advance: async (n) => {
					events.push(`adv:${n}`)
					done.add(n)
				},
			}),
			g.ac.signal,
			{ maxInFlight: 1 }
		)
		await untilTrue(() => events.includes('adv:2'), 'block 2 advanced')
		g.ac.abort()
		await loop
		assert.deepEqual(events.slice(0, 11), [
			'next:0',
			'read:1',
			'build:1',
			'send:b1',
			'adv:1',
			'next:0',
			'read:2',
			'build:2',
			'send:b2',
			'adv:2',
			'next:0',
		])
	} finally {
		g.ac.abort()
		g.finish()
	}
})

test('M12 a block task fails with an unexpected error: the other block in flight ends cleanly, then the loop rethrows the original error', async () => {
	const g = guard()
	const done = new Set<number>()
	let otherReadStarted = false
	let otherReadEnded = false
	try {
		await assert.rejects(
			runBlockLine<Block, Batch>(
				deps({
					nextBlock: offerUpTo(2, done),
					sleep: yieldSleep,
					readBlock: async (n, s) => {
						if (n === 2) {
							otherReadStarted = true
							await new Promise<void>((resolve) => s.addEventListener('abort', () => resolve(), { once: true }))
							otherReadEnded = true
							return null
						}
						await untilTrue(() => otherReadStarted, 'block 2 read in flight')
						throw new Error('read of block 1 failed')
					},
					log: (line) => {
						if (line.includes('stage=read block=1')) throw new Error('unexpected logger failure')
					},
				}),
				g.ac.signal,
				{ maxInFlight: 2 }
			),
			/unexpected logger failure/
		)
		assert.equal(otherReadEnded, true, 'the other block in flight did not end cleanly')
	} finally {
		g.ac.abort()
		g.finish()
	}
})

// ---- Verdicts: deferred and paused are not counted; a batch that uses up its offers gives its block up ----

test('N1 deferred verdicts are not counted: the batch waits and is offered again until accepted; the block advances; no exhaustion', async () => {
	const g = guard()
	const done = new Set<number>()
	const advanced: number[] = []
	const sends: string[] = []
	let exhausted = 0
	try {
		const loop = runBlockLine<Block, { tag: string }>(
			{
				line: 'follow',
				nextBlock: offerUpTo(1, done),
				paused: (): BlockLinePause => null,
				readBlock: async (n) => ({ n }),
				batchesOf: async () => [{ tag: 'a' }],
				sendBatch: async (batch) => {
					sends.push(batch.tag)
					return sends.length <= 3 ? 'deferred' : 'accepted'
				},
				advance: async (n) => {
					advanced.push(n)
					done.add(n)
				},
				exhausted: () => {
					exhausted += 1
				},
				sleep: yieldSleep,
				log: () => {},
			},
			g.ac.signal,
			{ maxInFlight: 1, sendRetryMs: 1, maxOffers: 2 }
		)
		await untilTrue(() => advanced.length === 1, 'block advanced after deferred verdicts')
		assert.deepEqual(sends, ['a', 'a', 'a', 'a'], 'three deferred verdicts do not use up maxOffers 2')
		assert.equal(exhausted, 0)
		g.ac.abort()
		await loop
	} finally {
		g.ac.abort()
		g.finish()
	}
})

test('N2 paused verdicts are not counted: any number of them keeps the same batch, and the block advances once the send is accepted', async () => {
	const g = guard()
	const done = new Set<number>()
	const advanced: number[] = []
	let sendCount = 0
	try {
		const loop = runBlockLine<Block, { tag: string }>(
			{
				line: 'catchup',
				nextBlock: offerUpTo(1, done),
				paused: (): BlockLinePause => null,
				readBlock: async (n) => ({ n }),
				batchesOf: async () => [{ tag: 'a' }],
				sendBatch: async () => {
					sendCount += 1
					return sendCount <= 10 ? 'paused' : 'accepted'
				},
				advance: async (n) => {
					advanced.push(n)
					done.add(n)
				},
				sleep: yieldSleep,
				log: () => {},
			},
			g.ac.signal,
			{ maxInFlight: 1, sendRetryMs: 1, pausePollMs: 1, maxOffers: 2 }
		)
		await untilTrue(() => advanced.length === 1, 'block advanced')
		assert.equal(sendCount, 11, 'ten paused verdicts, then the accepted send; none counted against maxOffers 2')
		g.ac.abort()
		await loop
	} finally {
		g.ac.abort()
		g.finish()
	}
})

test('N3 a batch that uses up its counted offers: the block is given up, the exhausted hook gets the batch and the batches never offered, the slot is released, nothing is advanced', async () => {
	const g = guard()
	const done = new Set<number>()
	const advanced: number[] = []
	const released: Array<[number, string]> = []
	const exhausted: Array<{ n: number; batch: string; attempts: number; remaining: string[] }> = []
	const sends: string[] = []
	try {
		const loop = runBlockLine<Block, { tag: string }>(
			{
				line: 'catchup',
				nextBlock: takeOnce(1),
				paused: (): BlockLinePause => null,
				readBlock: async (n) => ({ n }),
				batchesOf: async () => [{ tag: 'a' }, { tag: 'b' }, { tag: 'c' }],
				sendBatch: async (batch) => {
					sends.push(batch.tag)
					return 'not_accepted'
				},
				advance: async (n) => {
					advanced.push(n)
					done.add(n)
				},
				release: (n, outcome) => {
					released.push([n, outcome])
				},
				exhausted: (n, batch, info) => {
					exhausted.push({ n, batch: batch.tag, attempts: info.attempts, remaining: info.remaining.map((b) => b.tag) })
				},
				sleep: yieldSleep,
				log: () => {},
			},
			g.ac.signal,
			{ maxInFlight: 1, sendRetryMs: 1, maxOffers: 3 }
		)
		await untilTrue(() => exhausted.length === 1, 'block given up')
		assert.deepEqual(sends, ['a', 'a', 'a'], 'the first batch is offered exactly maxOffers times, and the next batch is never offered')
		assert.deepEqual(exhausted, [{ n: 1, batch: 'a', attempts: 3, remaining: ['b', 'c'] }])
		assert.deepEqual(released, [[1, 'abandoned']])
		assert.deepEqual(advanced, [], 'a given-up block never advances')
		g.ac.abort()
		await loop
	} finally {
		g.ac.abort()
		g.finish()
	}
})

test('N4 BlockAbandon from batchesOf: nothing is sent, the block is released as abandoned, and the counters say so', async () => {
	const g = guard()
	const done = new Set<number>()
	let sends = 0
	const released: Array<[number, string]> = []
	try {
		const loop = runBlockLine<Block, { tag: string }>(
			{
				line: 'follow',
				nextBlock: takeOnce(1),
				paused: (): BlockLinePause => null,
				readBlock: async (n) => ({ n }),
				batchesOf: async () => {
					throw new BlockAbandon('ROW_OWNED_BY_OTHER_KEY')
				},
				sendBatch: async () => {
					sends += 1
					return 'accepted'
				},
				advance: async () => {},
				release: (n, outcome) => {
					released.push([n, outcome])
				},
				sleep: yieldSleep,
				log: () => {},
			},
			g.ac.signal,
			{ maxInFlight: 1 }
		)
		await untilTrue(() => released.length === 1, 'block released')
		g.ac.abort()
		const counters = await loop
		assert.equal(sends, 0, 'nothing is sent for an abandoned block')
		assert.deepEqual(released, [[1, 'abandoned']])
		assert.equal(counters.abandoned, 1)
		assert.equal(counters.batchesAccepted, 0)
	} finally {
		g.ac.abort()
		g.finish()
	}
})
