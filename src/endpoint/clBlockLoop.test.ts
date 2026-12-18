/**
 * Unit tests for the single-block line loop (clBlockLoop.ts). Every dependency is an injected fake and the sleep
 * is controlled by the test. Each test has a bounded guard: a timer aborts the loop and marks the test failed.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { runBlockLine, type BlockLineDeps, type BlockLinePause } from './clBlockLoop.js'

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

test('L5 pause freezes all five dependencies; resume re-reads the block and resends from the first batch', async () => {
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
	assert.deepEqual(sentTags.slice(0, 4), ['A', 'B', 'A', 'B'])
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
