/**
 * End-to-end and unit tests for the two-line orchestration (clBlockLines.ts). The real single-block loop, the real batch
 * planner, the real batch sender and the real light state store run on top of an in-memory file system. The signer, the
 * block reads and the judgements are synthetic stubs. No file, chain or network access.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createBlockLines, type BlockLines, type BlockLinesDeps } from './clBlockLines.js'
import { createLightStateStore, parseLightState, type ClLightState, type LightStateFs } from './clLightState.js'
import {
	planBlockBatches,
	type BlockBatch,
	type BlockBatchDeps,
	type BlockBatchInput,
	type BlockRow,
	type BlockWithdrawalInput,
	type RowJudgement,
} from './clBlockBatches.js'
import { createBlockSender, type BlockSendDeps, type WithdrawSignerStatus } from './clBlockSend.js'
import { withdrawalEventKeyFor } from './clRewardBill.js'
import type { ClJobPayment } from './vdrPayoutSigner.js'
import type { BlockLinePause } from './clBlockLoop.js'

const ONE_MS = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve))
const VDR = '0x' + '11'.repeat(20)
const POOL = '0x' + '22'.repeat(20)
const PROJ = '0x' + '33'.repeat(20)
const BENEFICIARY = '0x' + '44'.repeat(20)
const KEY_ARRAY = 'synthetic-key-array'
const CHAIN = 224422
const MILLI = '1000000'
const STARTED_AT = '2026-12-18T00:00:00.000Z'
const LIGHT_PATH = '/virtual/cl/state.light.json'

function hashOf(n: number): string {
	return '0x' + n.toString(16).padStart(2, '0').repeat(32)
}

function initialState(B: number, ranges: { from: number; to: number }[] = []): ClLightState {
	return { version: 1, catchupPaidThrough: { block: B }, followPaidRanges: ranges, startBoundary: null, updatedAt: STARTED_AT }
}

function wd(index: number, amount: string = MILLI, address: string = VDR): BlockWithdrawalInput {
	return { index, validatorIndex: 1000 + index, address, amount }
}

function blockOf(n: number, withdrawals: BlockWithdrawalInput[] = []): BlockBatchInput {
	return { number: n, withdrawals }
}

async function until(cond: () => boolean, label: string, maxIters = 200_000): Promise<void> {
	for (let i = 0; i < maxIters; i++) {
		if (cond()) return
		await ONE_MS()
	}
	throw new Error(`timeout waiting for: ${label}`)
}

async function settleSteps(n: number): Promise<void> {
	for (let i = 0; i < n; i++) await ONE_MS()
}

/** In-memory file system for the light state store. Records every committed body in order. */
function makeFs(failRenameOn = -1) {
	const files = new Map<string, string>()
	const tmpBodies = new Map<string, string>()
	const committed: string[] = []
	const counter = { renames: 0 }
	const fsp = {
		open: async (p: string, flag: string) => {
			if (flag === 'w') {
				return {
					writeFile: async (text: string) => {
						tmpBodies.set(p, text)
					},
					sync: async () => {},
					close: async () => {},
				}
			}
			return { sync: async () => {}, close: async () => {} }
		},
		rename: async (from: string, to: string) => {
			counter.renames += 1
			if (counter.renames === failRenameOn) throw new Error('synthetic rename failure')
			const body = tmpBodies.get(from)
			if (body === undefined) throw new Error('synthetic: no temporary body')
			files.set(to, body)
			committed.push(body)
		},
		readFile: async (p: string) => {
			const v = files.get(p)
			if (v === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
			return v
		},
	}
	return { fsp: fsp as unknown as LightStateFs, files, committed }
}

function committedStates(committed: string[]): ClLightState[] {
	return committed.map((text) => parseLightState(JSON.parse(text) as unknown, 0))
}

function planDeps(opts: { judge?: (rows: readonly BlockRow[]) => Promise<RowJudgement[]>; excluded?: (k: string) => boolean } = {}): BlockBatchDeps {
	return {
		vdr: VDR,
		keyArray: KEY_ARRAY,
		chainId: CHAIN,
		poolAddress: POOL,
		projectWalletAddress: PROJ,
		// Even withdrawal index: settlement for the guardian with that index. Odd: pool withdrawal.
		judge:
			opts.judge ??
			(async (rows) =>
				rows.map((r): RowJudgement =>
					r.withdrawalIndex % 2 === 0 ? { kind: 'settlement', guardianId: BigInt(r.validatorIndex) } : { kind: 'withdraw', lane: 'pool' }
				)),
		beneficiaries: async (ids) => ids.map(() => BENEFICIARY),
		excluded: opts.excluded ?? (() => false),
	}
}

function makeSigner(failSettle: (attempt: number) => boolean = () => false, onFail?: (attempt: number) => void) {
	const sig = {
		attempts: [] as ClJobPayment[],
		accepted: [] as ClJobPayment[],
		withdrawStatuses: new Map<string, WithdrawSignerStatus>(),
		offers: [] as string[],
	}
	const sendSettlement = async (payment: ClJobPayment): Promise<void> => {
		sig.attempts.push(payment)
		if (failSettle(sig.attempts.length)) {
			onFail?.(sig.attempts.length)
			throw new Error('synthetic signer refusal')
		}
		sig.accepted.push(payment)
	}
	const sendDeps: BlockSendDeps = {
		paused: () => null,
		sendSettlement,
		withdrawStatus: async (key) => sig.withdrawStatuses.get(key) ?? 'UNKNOWN',
		withdrawReady: async () => true,
		withdrawFunded: async () => true,
		offerWithdraw: async (batch) => {
			sig.offers.push(batch.key)
			sig.withdrawStatuses.set(batch.key, 'SENT')
			return 'accepted'
		},
		sleep: async () => {
			await ONE_MS()
		},
		log: () => {},
	}
	return { sig, send: createBlockSender(sendDeps) }
}

const fastSleep = async (_ms: number, signal: AbortSignal): Promise<void> => {
	if (signal.aborted) return
	await ONE_MS()
}

type Overrides<TBlock> = Partial<BlockLinesDeps<TBlock>>

/** Builds the lines with a block table, a finalized head source and a planner that records its calls. */
function buildLines(opts: {
	store: ReturnType<typeof createLightStateStore>
	initial: ClLightState
	head: () => { block: number; hash: string } | null
	blocks?: Map<number, BlockBatchInput>
	plan?: BlockBatchDeps
	send: (batch: BlockBatch, signal: AbortSignal) => Promise<'accepted' | 'not_accepted'>
	pausedBy?: () => BlockLinePause
	logs?: string[]
	over?: Overrides<BlockBatchInput>
}) {
	const reads: number[] = []
	const planned: BlockBatch[] = []
	const logs = opts.logs ?? []
	const pdeps = opts.plan ?? planDeps()
	const deps: BlockLinesDeps<BlockBatchInput> = {
		store: opts.store,
		initial: opts.initial,
		finalizedHead: async () => opts.head(),
		readBlock: async (n) => {
			reads.push(n)
			return opts.blocks?.get(n) ?? blockOf(n)
		},
		plan: async (n, block) => {
			const out = await planBlockBatches(block, { ...pdeps, judge: pdeps.judge, beneficiaries: pdeps.beneficiaries, excluded: pdeps.excluded })
			void n
			planned.push(...out.batches)
			return out.batches
		},
		send: opts.send,
		pausedBy: opts.pausedBy ?? (() => null),
		sleep: fastSleep,
		log: (line) => logs.push(line),
		...opts.over,
	}
	return { lines: createBlockLines(deps), reads, planned, logs }
}

test('E1 two lines walk three blocks each: the light state moves block by block and every move is written', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	let headCalls = 0
	const { lines, reads } = buildLines({
		store,
		initial: initialState(1000),
		head: () => {
			headCalls += 1
			return { block: headCalls === 1 ? 1004 : 1006, hash: hashOf(headCalls) }
		},
		send: async () => 'accepted',
	})
	lines.start()
	await until(() => lines.view().state.catchupPaidThrough.block === 1006, 'B reaches 1006')
	await lines.stop()
	assert.deepEqual([...reads].sort((a, b) => a - b), [1001, 1002, 1003, 1004, 1005, 1006])
	assert.equal(lines.uncertain(), false)
	const states = committedStates(fsx.committed)
	assert.ok(states.length >= 4)
	for (let i = 1; i < states.length; i++) {
		assert.ok(states[i]!.catchupPaidThrough.block >= states[i - 1]!.catchupPaidThrough.block, 'B moved backwards')
	}
	const last = states[states.length - 1]!
	assert.equal(last.catchupPaidThrough.block, 1006)
	assert.deepEqual(last.followPaidRanges, [])
	assert.deepEqual(last.startBoundary, { block: 1004, hash: hashOf(1) })
})

test('E2 the catch-up line reaches the follow range that starts at A, takes its end as B and removes it', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	let headCalls = 0
	let gateOpen = false
	const reads: number[] = []
	let target: BlockLines | null = null
	const lines = createBlockLines<BlockBatchInput>({
		store,
		initial: initialState(1000),
		finalizedHead: async () => {
			headCalls += 1
			return { block: headCalls === 1 ? 1010 : 1012, hash: hashOf(headCalls) }
		},
		readBlock: async (n) => {
			reads.push(n)
			// Holds the catch-up line back until the follow line has paid through 1012, so the merge is what ends it.
			if (!gateOpen && n <= 1009) {
				await until(() => target !== null && (target.view().state.followPaidRanges.some((r) => r.to >= 1012) || target.view().state.catchupPaidThrough.block >= 1012), 'follow paid 1012')
				gateOpen = true
			}
			return blockOf(n)
		},
		plan: async () => [],
		send: async () => 'accepted',
		pausedBy: () => null,
		sleep: fastSleep,
		log: () => {},
	})
	target = lines
	lines.start()
	await until(() => lines.view().catchupDone && lines.view().state.catchupPaidThrough.block === 1012, 'catch-up merged into 1012')
	await lines.stop()
	assert.deepEqual(reads.filter((n) => n <= 1009).sort((a, b) => a - b), [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009])
	assert.deepEqual(reads.filter((n) => n >= 1010).sort((a, b) => a - b), [1010, 1011, 1012])
	const last = committedStates(fsx.committed).at(-1)!
	assert.equal(last.catchupPaidThrough.block, 1012)
	assert.deepEqual(last.followPaidRanges, [])
})

test('E3 an old paid range between B and A is skipped by the catch-up line and its blocks are never read', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const { lines, reads } = buildLines({
		store,
		initial: initialState(1000, [{ from: 1003, to: 1004 }]),
		head: () => ({ block: 1007, hash: hashOf(7) }),
		send: async () => 'accepted',
	})
	lines.start()
	await until(() => lines.view().catchupDone, 'catch-up done')
	await lines.stop()
	assert.equal(reads.includes(1003), false)
	assert.equal(reads.includes(1004), false)
	assert.deepEqual([...new Set(reads)].filter((n) => n <= 1006).sort((a, b) => a - b), [1001, 1002, 1005, 1006])
	assert.deepEqual(lines.view().state.followPaidRanges, [])
})

test('E4 a restart from the same watermark re-plans the block to the same keys; a withdrawal already SENT is not offered again', async () => {
	const blocks = new Map<number, BlockBatchInput>([
		[1001, blockOf(1001, [wd(10), wd(11), wd(12)])],
	])
	const head = () => ({ block: 1002, hash: hashOf(2) })

	// First run.
	const run1Signer = makeSigner()
	const fs1 = makeFs()
	const store1 = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fs1.fsp })
	const first = buildLines({ store: store1, initial: initialState(1000), head, blocks, send: run1Signer.send })
	first.lines.start()
	await until(() => first.lines.view().catchupDone, 'first run catch-up done')
	await first.lines.stop()
	const keys1 = run1Signer.sig.accepted.map((p) => p.idempotencyKey)
	const offers1 = [...run1Signer.sig.offers]
	assert.equal(keys1.length, 1, 'one settlement batch from the block')
	assert.equal(offers1.length, 1, 'pool withdrawal batch was offered once')

	// Second run from the same watermark, with the signer already holding the withdrawal as SENT.
	const run2Signer = makeSigner()
	for (const k of offers1) run2Signer.sig.withdrawStatuses.set(k, 'SENT')
	const fs2 = makeFs()
	const store2 = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fs2.fsp })
	const second = buildLines({ store: store2, initial: initialState(1000), head, blocks, send: run2Signer.send })
	second.lines.start()
	await until(() => second.lines.view().catchupDone, 'second run catch-up done')
	await second.lines.stop()
	assert.deepEqual(run2Signer.sig.accepted.map((p) => p.idempotencyKey), keys1)
	assert.equal(run2Signer.sig.offers.length, 0, 'a SENT withdrawal must not be offered again')
	// The keys also match what the planner produces directly for this block.
	const direct = await planBlockBatches(blocks.get(1001)!, planDeps())
	assert.deepEqual(
		direct.batches.map((b) => (b.lane === 'withdraw' ? b.key : null)).filter((k) => k !== null),
		offers1
	)
})

test('E5 signer fault standby pauses both lines with no sends; after resume the same batch is sent again with the same key', async () => {
	let paused: BlockLinePause = null
	const signer = makeSigner(
		(attempt) => attempt <= 3,
		(attempt) => {
			if (attempt === 3) paused = 'signer_fault_standby'
		}
	)
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const blocks = new Map<number, BlockBatchInput>([[1001, blockOf(1001, [wd(10), wd(12)])]])
	const { lines } = buildLines({
		store,
		initial: initialState(1000),
		head: () => ({ block: 1002, hash: hashOf(2) }),
		blocks,
		send: signer.send,
		pausedBy: () => paused,
	})
	lines.start()
	await until(() => signer.sig.attempts.length === 3, 'three refused attempts')
	await settleSteps(60)
	assert.equal(signer.sig.attempts.length, 3, 'a send happened while paused')
	paused = null
	await until(() => lines.view().catchupDone, 'catch-up done after resume')
	await lines.stop()
	assert.equal(signer.sig.attempts.length, 4)
	assert.equal(signer.sig.accepted.length, 1)
	assert.equal(signer.sig.accepted[0]!.idempotencyKey, signer.sig.attempts[0]!.idempotencyKey, 'resend kept the business key')
})

test('E6 between two batches of one block a stop pause holds the second batch', async () => {
	let paused: BlockLinePause = null
	const signer = makeSigner()
	const sendTwice = async (batch: BlockBatch, signal: AbortSignal) => {
		const verdict = await signer.send(batch, signal)
		if (signer.sig.accepted.length === 1) paused = 'stop'
		return verdict
	}
	const wdRows = Array.from({ length: 30 }, (_, i) => wd(i * 2))
	const blocks = new Map<number, BlockBatchInput>([[1001, blockOf(1001, wdRows)]])
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const { lines, planned } = buildLines({
		store,
		initial: initialState(1000),
		head: () => ({ block: 1002, hash: hashOf(2) }),
		blocks,
		send: sendTwice,
		pausedBy: () => paused,
	})
	lines.start()
	await until(() => signer.sig.accepted.length === 1, 'first batch accepted')
	await settleSteps(60)
	assert.equal(signer.sig.attempts.length, 1, 'the second batch was sent while stopped')
	assert.equal(lines.view().catchupDone, false)
	assert.equal(planned.filter((b) => b.lane === 'settlement').length, 2, 'the block has two settlement batches (29 and 1)')
	await lines.stop()
	assert.equal(signer.sig.attempts.length, 1)
})

test('E7 a failed light state write marks the state uncertain: no further reads or sends, the ALERT line is written', async () => {
	const fsx = makeFs(2)
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	let sends = 0
	const { lines, reads, logs } = buildLines({
		store,
		initial: initialState(1000),
		head: () => ({ block: 1003, hash: hashOf(3) }),
		blocks: new Map([[1001, blockOf(1001, [wd(10)])]]),
		send: async (batch, signal) => {
			sends += 1
			return makeSigner().send(batch, signal)
		},
	})
	lines.start()
	await until(() => logs.some((l) => l.startsWith('[cl-lines] ALERT light state write uncertain: ')), 'ALERT line')
	const readsAt = reads.length
	const sendsAt = sends
	await settleSteps(60)
	const writesAt = fsx.committed.length
	await lines.flush()
	await settleSteps(60)
	await lines.stop()
	assert.equal(reads.length, readsAt, 'a block was read after uncertain')
	assert.equal(sends, sendsAt, 'a batch was sent after uncertain')
	assert.equal(fsx.committed.length, writesAt, 'flush after uncertain wrote again')
	assert.ok(logs.some((l) => l.startsWith('[cl-lines] ALERT light state write uncertain: ')), 'ALERT line missing')
	assert.equal(lines.uncertain(), true)
	assert.equal(lines.view().catchupDone, false)
})

test('E8 a retry row keeps the block unadvanced and sends nothing; the next pass rereads the same block', async () => {
	let judgeCalls = 0
	const signer = makeSigner()
	const pdeps = planDeps({
		judge: async (rows) => {
			judgeCalls += 1
			return rows.map((): RowJudgement => (judgeCalls === 1 ? { kind: 'retry', reason: 'synthetic' } : { kind: 'settlement', guardianId: 7n }))
		},
	})
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const blocks = new Map<number, BlockBatchInput>([[1001, blockOf(1001, [wd(10)])]])
	const { lines, reads } = buildLines({
		store,
		initial: initialState(1000),
		head: () => ({ block: 1002, hash: hashOf(2) }),
		blocks,
		plan: pdeps,
		send: signer.send,
	})
	lines.start()
	await until(() => lines.view().catchupDone, 'catch-up done')
	await lines.stop()
	assert.equal(reads.filter((n) => n === 1001).length, 2, 'the same block was reread')
	assert.equal(judgeCalls, 2)
	assert.equal(signer.sig.attempts.length, 1, 'nothing was sent for the retried pass')
})

test('E9 an excluded row is in no batch on either lane; the other rows of the block are paid and the block advances', async () => {
	const signer = makeSigner()
	const excludedKey = withdrawalEventKeyFor(1001, 11).toLowerCase()
	const pdeps = planDeps({ excluded: (k) => k === excludedKey })
	const blocks = new Map<number, BlockBatchInput>([[1001, blockOf(1001, [wd(10), wd(11), wd(12)])]])
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const { lines, planned } = buildLines({
		store,
		initial: initialState(1000),
		head: () => ({ block: 1002, hash: hashOf(2) }),
		blocks,
		plan: pdeps,
		send: signer.send,
	})
	lines.start()
	await until(() => lines.view().catchupDone, 'catch-up done')
	await lines.stop()
	const eventKeys = planned.flatMap((b) => (b.lane === 'settlement' ? [...b.eventKeys] : []))
	assert.equal(planned.some((b) => b.lane === 'withdraw'), false, 'the excluded pool row was planned')
	assert.equal(eventKeys.includes(excludedKey), false)
	assert.deepEqual(eventKeys.sort(), [withdrawalEventKeyFor(1001, 10).toLowerCase(), withdrawalEventKeyFor(1001, 12).toLowerCase()].sort())
	assert.equal(lines.view().state.catchupPaidThrough.block, 1002)
})

test('E10 A not after B: the lines do not start, nothing is read or written, CL_LINES_BOUNDARY is logged', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	let reads = 0
	const logs: string[] = []
	const lines = createBlockLines<BlockBatchInput>({
		store,
		initial: initialState(1005),
		finalizedHead: async () => ({ block: 1005, hash: hashOf(5) }),
		readBlock: async () => {
			reads += 1
			return null
		},
		plan: async () => [],
		send: async () => 'accepted',
		pausedBy: () => null,
		sleep: fastSleep,
		log: (l) => logs.push(l),
	})
	lines.start()
	await until(() => logs.some((l) => l.includes('CL_LINES_BOUNDARY')), 'boundary refusal logged')
	await lines.stop()
	assert.equal(reads, 0)
	assert.equal(fsx.committed.length, 0)
})

test('E10b A not after the end of an existing paid range is refused the same way', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	let reads = 0
	const logs: string[] = []
	const lines = createBlockLines<BlockBatchInput>({
		store,
		initial: initialState(1000, [{ from: 1002, to: 1004 }]),
		finalizedHead: async () => ({ block: 1003, hash: hashOf(3) }),
		readBlock: async () => {
			reads += 1
			return null
		},
		plan: async () => [],
		send: async () => 'accepted',
		pausedBy: () => null,
		sleep: fastSleep,
		log: (l) => logs.push(l),
	})
	lines.start()
	await until(() => logs.some((l) => l.includes('CL_LINES_BOUNDARY')), 'boundary refusal logged')
	await lines.stop()
	assert.equal(reads, 0)
})

test('E11 an unreadable finalized head is retried with a 2 s start and a 15 s cap; no block is read before the head is known', async () => {
	const delays: number[] = []
	let headCalls = 0
	let readsBeforeHead = -1
	let reads = 0
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const lines = createBlockLines<BlockBatchInput>({
		store,
		initial: initialState(1000),
		finalizedHead: async () => {
			headCalls += 1
			return headCalls <= 5 ? null : { block: 1001, hash: hashOf(1) }
		},
		readBlock: async (n) => {
			if (readsBeforeHead < 0) readsBeforeHead = headCalls
			reads += 1
			return blockOf(n)
		},
		plan: async () => [],
		send: async () => 'accepted',
		pausedBy: () => null,
		sleep: async (ms, signal) => {
			if (delays.length < 5) delays.push(ms)
			if (signal.aborted) return
			await ONE_MS()
		},
		log: () => {},
	})
	lines.start()
	await until(() => lines.view().catchupDone, 'catch-up done')
	await lines.stop()
	assert.deepEqual(delays, [2000, 4000, 8000, 15000, 15000])
	assert.equal(readsBeforeHead, 6, 'a block was read before the head was known')
	assert.ok(reads >= 1)
})

test('E12 stop while a read is in flight: both lines return, and no dependency is called after stop has resolved', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	let calls = 0
	const lines = createBlockLines<BlockBatchInput>({
		store,
		initial: initialState(1000),
		finalizedHead: async () => ({ block: 1002, hash: hashOf(2) }),
		readBlock: async (_n, signal) => {
			calls += 1
			await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
			return null
		},
		plan: async () => {
			calls += 1
			return []
		},
		send: async () => {
			calls += 1
			return 'accepted'
		},
		pausedBy: () => null,
		sleep: fastSleep,
		log: () => {},
	})
	lines.start()
	await until(() => calls >= 1, 'a read in flight')
	await lines.stop()
	const at = calls
	await settleSteps(60)
	assert.equal(calls, at, 'a dependency was called after stop resolved')
})

test('E13 the module source has no synchronous file call, no timer, no environment read, and does not import the reporter', () => {
	const text = readFileSync(path.join(__dirname, 'clBlockLines.ts'), 'utf8')
	assert.equal(text.split('Sync' + '(').length - 1, 0)
	assert.equal(/setTimeout|setInterval|process\.env|validatorClRewardPayoutReporter/.test(text), false)
})

test('E14 an unmerged initial state: the blocks of both paid ranges are never read, the gap blocks are read, paid and advanced', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const sent: BlockBatch[] = []
	const { lines, reads, logs } = buildLines({
		store,
		initial: initialState(1000, [
			{ from: 1001, to: 1002 },
			{ from: 1005, to: 1006 },
		]),
		blocks: new Map([
			[1003, blockOf(1003, [wd(3)])],
			[1004, blockOf(1004, [wd(5)])],
		]),
		head: () => ({ block: 1008, hash: hashOf(8) }),
		send: async (batch) => {
			sent.push(batch)
			return 'accepted'
		},
	})
	lines.start()
	await until(() => lines.view().catchupDone, 'catch-up done')
	await lines.stop()
	for (const n of [1001, 1002, 1005, 1006]) {
		assert.equal(reads.filter((r) => r === n).length, 0, `paid-range block ${n} was read`)
	}
	assert.ok(reads.includes(1003) && reads.includes(1004) && reads.includes(1007), 'gap blocks 1003, 1004 and 1007 must be read')
	assert.ok(sent.some((b) => b.blockNumber === 1003), 'gap block 1003 must be paid')
	assert.ok(sent.some((b) => b.blockNumber === 1004), 'gap block 1004 must be paid')
	assert.equal(sent.some((b) => [1001, 1002, 1005, 1006].includes(b.blockNumber)), false)
	// B ends at A-1, or further when the follow line has paid block A and merged it into B.
	assert.ok(lines.view().state.catchupPaidThrough.block >= 1007, 'B must reach A-1 or join the follow range')
	assert.equal(lines.uncertain(), false)
	assert.deepEqual(logs.filter((l) => l.includes('ALERT')), [])
})

// ---- Two blocks in flight per line (catch-up and follow), ordered advance, catch-up ports ----

type LineGate = { promise: Promise<void>; open: () => void }

function lineGate(): LineGate {
	let open: () => void = () => {}
	const promise = new Promise<void>((resolve) => {
		open = resolve
	})
	return { promise, open }
}

/** Read gates per block. A read waits until release(), or until its signal aborts. */
function gateSet() {
	const gates = new Map<number, LineGate>()
	let released = false
	const wait = (n: number, s: AbortSignal): Promise<void> => {
		if (released || s.aborted) return Promise.resolve()
		let g = gates.get(n)
		if (g === undefined) {
			g = lineGate()
			gates.set(n, g)
		}
		const aborted = new Promise<void>((resolve) => s.addEventListener('abort', () => resolve(), { once: true }))
		return Promise.race([g.promise, aborted])
	}
	const release = (): void => {
		released = true
		for (const g of gates.values()) g.open()
	}
	return { wait, release }
}

test('N1 two lines: each line keeps at most 2 blocks in flight (maxBlocksPerLine 2), four in total, and the catch-up blocks are read in ascending order', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const gs = gateSet()
	const started: number[] = []
	let inNow = 0
	let inMax = 0
	let headNow = 1010
	const { lines } = buildLines({
		store,
		initial: initialState(1000),
		head: () => ({ block: headNow, hash: hashOf(headNow) }),
		send: async () => 'accepted',
		over: {
			maxBlocksPerLine: 2,
			readBlock: async (n, s) => {
				started.push(n)
				inNow += 1
				inMax = Math.max(inMax, inNow)
				await gs.wait(n, s)
				inNow -= 1
				return blockOf(n)
			},
		},
	})
	lines.start()
	try {
		await until(() => started.length === 3, 'three reads in flight')
		headNow = 1020
		await until(() => started.length === 4, 'four reads in flight')
		await settleSteps(80)
		assert.equal(started.length, 4, 'a fifth block was taken: more than two per line')
		assert.equal(inMax, 4, 'the two lines did not run two blocks each at the same time')
		assert.deepEqual(
			started.filter((n) => n < 1010),
			[1001, 1002],
			'catch-up blocks not taken in ascending order'
		)
		gs.release()
		await until(() => lines.view().catchupDone, 'catch-up done')
	} finally {
		gs.release()
		await lines.stop()
	}
	assert.equal(lines.uncertain(), false)
})

test('N2 catch-up in flight jumps over a paid follow range: 1001 and 1004 are read together, 1002 and 1003 never', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const gs = gateSet()
	const started: number[] = []
	const { lines } = buildLines({
		store,
		initial: initialState(1000, [{ from: 1002, to: 1003 }]),
		head: () => ({ block: 1006, hash: hashOf(6) }),
		send: async () => 'accepted',
		over: {
			maxBlocksPerLine: 2,
			readBlock: async (n, s) => {
				started.push(n)
				await gs.wait(n, s)
				return blockOf(n)
			},
		},
	})
	lines.start()
	try {
		await until(() => started.filter((n) => n < 1006).length === 2, 'two catch-up reads in flight')
		await settleSteps(60)
		assert.deepEqual(
			started.filter((n) => n < 1006),
			[1001, 1004],
			'catch-up did not take 1001 and 1004 as the two in-flight blocks'
		)
		gs.release()
		await until(() => lines.view().catchupDone, 'catch-up done')
	} finally {
		gs.release()
		await lines.stop()
	}
	assert.equal(started.some((n) => n === 1002 || n === 1003), false, 'a paid block inside the range was read')
})

test('N3 the follow line never takes a block above the known finalized head, even with slots free', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	let headNow = 1003
	const { lines, reads } = buildLines({
		store,
		initial: initialState(1000),
		head: () => ({ block: headNow, hash: hashOf(headNow) }),
		send: async () => 'accepted',
	})
	lines.start()
	try {
		await until(() => reads.includes(1003), 'follow block 1003 read')
		await settleSteps(80)
		assert.equal(reads.includes(1004), false, 'a block above the known head was read')
		headNow = 1005
		await until(() => reads.includes(1005), 'blocks above the old head read after the head moved')
		assert.ok(reads.includes(1004), 'block 1004 was skipped')
	} finally {
		await lines.stop()
	}
})

test('N4 catchupPorts given: the catch-up line reads, plans and sends through the ports, the follow line keeps the main ports', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const portReads: number[] = []
	const portSent: number[] = []
	const mainReads: number[] = []
	const mainSent: number[] = []
	const pdeps = planDeps()
	const { lines } = buildLines({
		store,
		initial: initialState(1000),
		head: () => ({ block: 1003, hash: hashOf(3) }),
		blocks: new Map([[1003, blockOf(1003, [wd(7)])]]),
		send: async (batch) => {
			mainSent.push(batch.blockNumber)
			return 'accepted'
		},
		over: {
			readBlock: async (n) => {
				mainReads.push(n)
				return blockOf(n, n === 1003 ? [wd(7)] : [])
			},
			catchupPorts: {
				readBlock: async (n) => {
					portReads.push(n)
					return blockOf(n, n === 1001 ? [wd(3)] : [])
				},
				plan: async (_n, block) => {
					const out = await planBlockBatches(block, { ...pdeps })
					return out.batches
				},
				send: async (batch) => {
					portSent.push(batch.blockNumber)
					return 'accepted'
				},
			},
		},
	})
	lines.start()
	try {
		await until(() => lines.view().catchupDone && mainReads.includes(1003), 'both lines done')
		await settleSteps(40)
	} finally {
		await lines.stop()
	}
	assert.deepEqual(portReads.slice().sort((a, b) => a - b), [1001, 1002], 'catch-up reads did not go through the ports')
	assert.equal(mainReads.includes(1001) || mainReads.includes(1002), false, 'catch-up read through the main port')
	assert.ok(mainReads.includes(1003), 'follow read did not use the main port')
	assert.ok(portSent.includes(1001), 'catch-up batch was not sent through the port')
	assert.equal(mainSent.some((n) => n === 1001 || n === 1002), false, 'catch-up batch went through the main sender')
	assert.ok(mainSent.includes(1003), 'follow batch was not sent through the main sender')
})

test('N5 a light state write that is not known to have happened: blocks still in flight on either line do not move the state', async () => {
	const fsx = makeFs(2)
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const reads: number[] = []
	const logs: string[] = []
	const { lines } = buildLines({
		store,
		initial: initialState(1000),
		head: () => ({ block: 1006, hash: hashOf(6) }),
		send: async () => 'accepted',
		logs,
		over: {
			readBlock: async (n) => {
				reads.push(n)
				return blockOf(n)
			},
		},
	})
	lines.start()
	try {
		await until(() => logs.some((l) => l.startsWith('[cl-lines] ALERT light state write uncertain: ')), 'ALERT line')
		const snapshot = JSON.stringify(lines.view().state)
		const readsAt = reads.length
		await settleSteps(80)
		assert.equal(JSON.stringify(lines.view().state), snapshot, 'the state moved after the write became uncertain')
		assert.equal(reads.length, readsAt, 'a block was read after the write became uncertain')
		assert.equal(lines.uncertain(), true)
	} finally {
		await lines.stop()
	}
})

test('N6 stop with four reads in flight across both lines: the lines return and no dependency is called after stop has resolved', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	let calls = 0
	let headNow = 1010
	const { lines } = buildLines({
		store,
		initial: initialState(1000),
		head: () => ({ block: headNow, hash: hashOf(headNow) }),
		send: async () => 'accepted',
		over: {
			maxBlocksPerLine: 2,
			readBlock: async (_n, s) => {
				calls += 1
				await new Promise<void>((resolve) => s.addEventListener('abort', () => resolve(), { once: true }))
				return null
			},
		},
	})
	lines.start()
	try {
		await until(() => calls === 3, 'three reads in flight')
		headNow = 1020
		await until(() => calls === 4, 'four reads in flight')
		await lines.stop()
		const at = calls
		await settleSteps(60)
		assert.equal(calls, at, 'a dependency was called after stop resolved')
	} finally {
		await lines.stop()
	}
})

test('N7 maxBlocksPerLine 1: one block per line, two in total', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const gs = gateSet()
	const started: number[] = []
	let inNow = 0
	let inMax = 0
	const { lines } = buildLines({
		store,
		initial: initialState(1000),
		head: () => ({ block: 1010, hash: hashOf(10) }),
		send: async () => 'accepted',
		over: {
			maxBlocksPerLine: 1,
			readBlock: async (n, s) => {
				started.push(n)
				inNow += 1
				inMax = Math.max(inMax, inNow)
				await gs.wait(n, s)
				inNow -= 1
				return blockOf(n)
			},
		},
	})
	lines.start()
	try {
		await until(() => started.length === 2, 'two reads in flight')
		await settleSteps(60)
		assert.equal(started.length, 2, 'more than one block per line was taken')
		assert.equal(inMax, 2)
		gs.release()
		await until(() => lines.view().catchupDone, 'catch-up done')
	} finally {
		gs.release()
		await lines.stop()
	}
})

test('N8 maxBlocksPerLine must be a positive integer: the lines are refused at creation', () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	for (const bad of [0, 1.5, -2, Number.NaN]) {
		assert.throws(
			() =>
				buildLines({
					store,
					initial: initialState(1000),
					head: () => ({ block: 1003, hash: hashOf(3) }),
					send: async () => 'accepted',
					over: { maxBlocksPerLine: bad },
				}),
			/maxBlocksPerLine/
		)
	}
})

// ---- Default in-flight limits (catch-up 6, follow 4), per-line overrides, and checks of every given limit ----

const SPLIT = 1300

/**
 * Holds the read of each block until it is opened, or until its signal aborts. Counts the blocks each line has in flight
 * now and at the peak. Keeps, for each taken block, the committed light states at the moment it was taken.
 */
function heldLines(split: number, committed: () => ClLightState[]) {
	const gates = new Map<number, LineGate>()
	const taken: number[] = []
	const atTake = new Map<number, ClLightState[]>()
	const live = { catchup: 0, follow: 0 }
	const peak = { catchup: 0, follow: 0, total: 0 }
	const gateOf = (n: number): LineGate => {
		let g = gates.get(n)
		if (g === undefined) {
			g = lineGate()
			gates.set(n, g)
		}
		return g
	}
	const readBlock = async (n: number, s: AbortSignal): Promise<BlockBatchInput> => {
		const side: 'catchup' | 'follow' = n < split ? 'catchup' : 'follow'
		taken.push(n)
		atTake.set(n, committed())
		live[side] += 1
		peak[side] = Math.max(peak[side], live[side])
		peak.total = Math.max(peak.total, live.catchup + live.follow)
		try {
			if (!s.aborted) {
				const aborted = new Promise<void>((resolve) => s.addEventListener('abort', () => resolve(), { once: true }))
				await Promise.race([gateOf(n).promise, aborted])
			}
		} finally {
			live[side] -= 1
		}
		return blockOf(n)
	}
	return { readBlock, open: (n: number): void => gateOf(n).open(), taken, atTake, live, peak }
}

test('N9 default limits: catch-up keeps 6 blocks in flight, follow 4, 10 in all at the peak, and a line takes its next block only after a slot is written', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const held = heldLines(SPLIT, () => committedStates(fsx.committed))
	let headNow = SPLIT
	const { lines } = buildLines({
		store,
		initial: initialState(1000),
		head: () => ({ block: headNow, hash: hashOf(headNow % 256) }),
		send: async () => 'accepted',
		over: { readBlock: held.readBlock },
	})
	lines.start()
	try {
		await until(() => held.taken.length > 0, 'boundary set')
		headNow = SPLIT + 20
		await until(() => held.live.catchup === 6 && held.live.follow === 4, 'default windows filled')
		await settleSteps(80)
		assert.deepEqual({ catchup: held.live.catchup, follow: held.live.follow }, { catchup: 6, follow: 4 }, 'in flight after settling')
		assert.equal(held.peak.catchup, 6, 'catch-up peak')
		assert.equal(held.peak.follow, 4, 'follow peak')
		assert.equal(held.peak.total, 10, 'both lines together at the peak')
		assert.deepEqual(
			held.taken.filter((n) => n < SPLIT).sort((a, b) => a - b),
			[1001, 1002, 1003, 1004, 1005, 1006],
			'the seventh catch-up block was taken before a slot was freed'
		)
		assert.deepEqual(
			held.taken.filter((n) => n >= SPLIT).sort((a, b) => a - b),
			[1300, 1301, 1302, 1303],
			'the fifth follow block was taken before a slot was freed'
		)
		// Frees the first catch-up slot: block 1007 may be taken only after block 1001 is written.
		held.open(1001)
		await until(() => held.taken.includes(1007), '7th catch-up block taken after a slot frees')
		const at1007 = held.atTake.get(1007) ?? []
		assert.ok(
			at1007.some((st) => st.catchupPaidThrough.block >= 1001),
			'block 1007 was taken before block 1001 was written'
		)
		// Frees the first follow slot: block 1304 may be taken only after block 1300 is written.
		held.open(1300)
		await until(() => held.taken.includes(1304), '5th follow block taken after a slot frees')
		const at1304 = held.atTake.get(1304) ?? []
		assert.ok(
			at1304.some((st) => st.followPaidRanges.some((r) => r.from <= 1300 && 1300 <= r.to) || st.catchupPaidThrough.block >= 1300),
			'block 1304 was taken before block 1300 was written'
		)
		assert.equal(held.peak.total, 10, 'the peak stays at 10')
	} finally {
		await lines.stop()
	}
	assert.equal(lines.uncertain(), false)
})

/** Starts both lines with the given limits and checks the in-flight count and the peak of each line. */
async function filledLines(over: Overrides<BlockBatchInput>, expect: { catchup: number; follow: number }): Promise<void> {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const held = heldLines(SPLIT, () => [])
	let headNow = SPLIT
	const { lines } = buildLines({
		store,
		initial: initialState(1000),
		head: () => ({ block: headNow, hash: hashOf(headNow % 256) }),
		send: async () => 'accepted',
		over: { ...over, readBlock: held.readBlock },
	})
	lines.start()
	try {
		await until(() => held.taken.length > 0, 'boundary set')
		headNow = SPLIT + 20
		await until(() => held.live.catchup === expect.catchup && held.live.follow === expect.follow, 'both lines filled', 20_000)
		await settleSteps(60)
		assert.deepEqual({ catchup: held.live.catchup, follow: held.live.follow }, expect, 'in flight per line after settling')
		assert.deepEqual({ catchup: held.peak.catchup, follow: held.peak.follow }, expect, 'peak in flight per line')
	} finally {
		await lines.stop()
	}
}

test('N10 maxBlocksPerLine 3 alone: the shared value is used by both lines, 3 and 3', async () => {
	await filledLines({ maxBlocksPerLine: 3 }, { catchup: 3, follow: 3 })
})

test('N11 maxBlocksPerLine 3 with maxFollowBlocks 2: the follow line keeps its own 2, the catch-up line takes the shared 3', async () => {
	await filledLines({ maxBlocksPerLine: 3, maxFollowBlocks: 2 }, { catchup: 3, follow: 2 })
})

test('N12 maxCatchupBlocks 5 alone: catch-up 5, and the follow line keeps its default 4', async () => {
	await filledLines({ maxCatchupBlocks: 5 }, { catchup: 5, follow: 4 })
})

test('N13 maxFollowBlocks 2 alone: follow 2, and the catch-up line keeps its default 6', async () => {
	await filledLines({ maxFollowBlocks: 2 }, { catchup: 6, follow: 2 })
})

test('N14 own limits beat the shared one: maxBlocksPerLine 2 with maxCatchupBlocks 5 and maxFollowBlocks 1 gives 5 and 1', async () => {
	await filledLines({ maxBlocksPerLine: 2, maxCatchupBlocks: 5, maxFollowBlocks: 1 }, { catchup: 5, follow: 1 })
})

test('N15 both own limits given and no shared one: 3 for catch-up and 2 for follow', async () => {
	await filledLines({ maxCatchupBlocks: 3, maxFollowBlocks: 2 }, { catchup: 3, follow: 2 })
})

test('N16 every given limit must be a positive integer, even when a line limit overrides it: 0, negative, fraction, NaN, Infinity and a string are refused at creation', () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const build = (over: Record<string, unknown>) =>
		buildLines({
			store,
			initial: initialState(1000),
			head: () => ({ block: 1003, hash: hashOf(3) }),
			send: async () => 'accepted',
			over: over as Overrides<BlockBatchInput>,
		})
	const bad: unknown[] = [0, -2, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2']
	for (const name of ['maxBlocksPerLine', 'maxFollowBlocks', 'maxCatchupBlocks']) {
		for (const v of bad) {
			assert.throws(() => build({ [name]: v }), new RegExp(name), `${name} = ${String(v)} must be refused`)
		}
	}
	// Refused although the line limit overrides it.
	assert.throws(() => build({ maxBlocksPerLine: 0, maxFollowBlocks: 2, maxCatchupBlocks: 3 }), /maxBlocksPerLine/)
	assert.throws(() => build({ maxFollowBlocks: 0, maxBlocksPerLine: 3 }), /maxFollowBlocks/)
	assert.throws(() => build({ maxCatchupBlocks: 1.5, maxBlocksPerLine: 2 }), /maxCatchupBlocks/)
})

test('N17 with the default limits, blocks that finish out of order are written one per block, in ascending order', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const { lines } = buildLines({
		store,
		initial: initialState(1000),
		head: () => ({ block: 1020, hash: hashOf(20) }),
		send: async () => 'accepted',
		over: {
			readBlock: async (n) => {
				// Later blocks finish earlier when the delay differs; the advance order must still be ascending.
				for (let i = 0; i < (n * 7) % 5; i++) await ONE_MS()
				return blockOf(n)
			},
		},
	})
	lines.start()
	try {
		await until(() => lines.view().catchupDone, 'catch-up done', 50_000)
	} finally {
		await lines.stop()
	}
	const seq: number[] = []
	for (const st of committedStates(fsx.committed)) {
		const b = st.catchupPaidThrough.block
		if (seq.length === 0 || seq[seq.length - 1] !== b) seq.push(b)
	}
	assert.equal(seq[0], 1000)
	// The follow block 1020 merges into B once catch-up reaches 1019, so B may jump from 1018 straight to 1020 in one write.
	for (let i = 1; i < seq.length; i++) {
		const ok = seq[i] === seq[i - 1]! + 1 || (seq[i] === 1020 && seq[i - 1] === 1018)
		assert.ok(ok, `written watermark ${seq[i - 1]} then ${seq[i]} is neither the next block nor the merge into 1020`)
	}
	assert.ok(seq[seq.length - 1]! >= 1019)
	assert.equal(lines.uncertain(), false)
})
