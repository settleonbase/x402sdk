/**
 * End-to-end and unit tests for the two-line orchestration (clBlockLines.ts), on two pointers (light state version 2). The real
 * single-block loop, the real batch planner, the real batch sender and the real light state store run on top of an in-memory
 * file system. The signer, the block reads and the judgements are synthetic stubs. No file, chain or network access.
 *
 * Waits use the pointers (catchupPointer, followPointer), not catchupDone: catchupDone turns true once every block has been
 * taken, while blocks may still be in flight. Stopping before a pointer has reached a block would abort that block.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createBlockLines, CL_ISOLATION_FENCE, type BlockLines, type BlockLinesDeps } from './clBlockLines.js'
import { createLightStateStore, parseLightState, type ClLightState, type ClMarkedBlock, type LightStateFs } from './clLightState.js'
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
import type { BlockLinePause, BlockSendVerdict } from './clBlockLoop.js'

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
/** The production start floor of the isolation fence. */
const FLOOR = CL_ISOLATION_FENCE.startFloor

function hashOf(n: number): string {
	return '0x' + n.toString(16).padStart(2, '0').repeat(32)
}

/** A version 2 light state. The follow pointer defaults to the catch-up pointer. */
function initialState(catchupPointer: number, followPointer: number = catchupPointer, inFlight: ClMarkedBlock[] = []): ClLightState {
	return { version: 2, catchupPointer, followPointer, inFlight, updatedAt: STARTED_AT }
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

/**
 * The committed bodies, read back as written. Not run through the parser: a state may sit with the catch-up pointer above the
 * follow pointer, and these tests inspect what was written, not whether a restart would accept it.
 */
function committedStates(committed: string[]): ClLightState[] {
	return committed.map((text) => JSON.parse(text) as ClLightState)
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
		/** Keys this synthetic signer paid. A key it already holds as SENT is answered from its record and not paid again. */
		payments: [] as string[],
	}
	const sendSettlement = async (payment: ClJobPayment): Promise<{ kind: 'settled' }> => {
		sig.attempts.push(payment)
		if (failSettle(sig.attempts.length)) {
			onFail?.(sig.attempts.length)
			throw new Error('synthetic signer refusal')
		}
		sig.accepted.push(payment)
		return { kind: 'settled' }
	}
	const sendDeps: BlockSendDeps = {
		paused: () => null,
		sendSettlement,
		withdrawReady: async () => true,
		withdrawFunded: async () => true,
		offerWithdraw: async (batch) => {
			sig.offers.push(batch.key)
			if (sig.withdrawStatuses.get(batch.key) !== 'SENT') sig.payments.push(batch.key)
			sig.withdrawStatuses.set(batch.key, 'SENT')
			return { kind: 'settled' }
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
	send: (batch: BlockBatch, signal: AbortSignal) => Promise<BlockSendVerdict>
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

test('E1 two lines walk three blocks each: the catch-up pointer reaches 1003, the follow pointer reaches 1006, and every advance is written in order', async () => {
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
	await until(() => lines.view().state.catchupPointer === 1003 && lines.view().state.followPointer === 1006, 'B reaches 1003 and F reaches 1006')
	await lines.stop()
	assert.deepEqual([...reads].sort((a, b) => a - b), [1001, 1002, 1003, 1004, 1005, 1006])
	assert.equal(lines.uncertain(), false)
	const states = committedStates(fsx.committed)
	assert.ok(states.length >= 1)
	for (let i = 1; i < states.length; i++) {
		assert.ok(states[i]!.catchupPointer >= states[i - 1]!.catchupPointer, 'B moved backwards')
		assert.ok(states[i]!.followPointer >= states[i - 1]!.followPointer, 'F moved backwards')
	}
	const last = states[states.length - 1]!
	assert.equal(last.catchupPointer, 1003)
	assert.equal(last.followPointer, 1006)
	assert.deepEqual(last.inFlight, [])
})

test('E2 the two lines are independent: the follow line reaches 1012 while every catch-up read is still held, then the catch-up pointer reaches its ceiling 1009', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	let headCalls = 0
	let gateOpen = false
	let catchupAtGate = -1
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
			// Holds every catch-up read until the follow pointer has reached 1012, and records the catch-up pointer at that moment.
			if (!gateOpen && n <= 1009) {
				await until(() => target !== null && target.view().state.followPointer >= 1012, 'follow pointer reached 1012')
				if (!gateOpen) {
					gateOpen = true
					catchupAtGate = target?.view().state.catchupPointer ?? -1
				}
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
	await until(() => lines.view().state.catchupPointer === 1009 && lines.view().state.followPointer === 1012, 'both pointers at their ends')
	await lines.stop()
	assert.equal(catchupAtGate, 1000, 'the catch-up pointer moved while its reads were held')
	assert.deepEqual(reads.filter((n) => n <= 1009).sort((a, b) => a - b), [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009])
	assert.deepEqual(reads.filter((n) => n >= 1010).sort((a, b) => a - b), [1010, 1011, 1012])
	const last = committedStates(fsx.committed).at(-1)!
	assert.equal(last.catchupPointer, 1009)
	assert.equal(last.followPointer, 1012)
	assert.deepEqual(last.inFlight, [])
})

test('E4 a restart from the same watermark re-plans the block to the same keys; a withdrawal already SENT is offered once with the same key and not paid again', async () => {
	const blocks = new Map<number, BlockBatchInput>([[1001, blockOf(1001, [wd(10), wd(11), wd(12)])]])
	const head = () => ({ block: 1002, hash: hashOf(2) })

	// First run.
	const run1Signer = makeSigner()
	const fs1 = makeFs()
	const store1 = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fs1.fsp })
	const first = buildLines({ store: store1, initial: initialState(1000), head, blocks, send: run1Signer.send })
	first.lines.start()
	await until(() => first.lines.view().state.catchupPointer >= 1001, 'first run block 1001 accepted')
	await first.lines.stop()
	const keys1 = run1Signer.sig.accepted.map((p) => p.idempotencyKey)
	const offers1 = [...run1Signer.sig.offers]
	assert.equal(keys1.length, 1, 'one settlement batch from the block')
	assert.equal(offers1.length, 1, 'pool withdrawal batch was offered once')
	assert.deepEqual(run1Signer.sig.payments, offers1, 'the first run pays the key once')

	// Second run from the same watermark, with the signer already holding the withdrawal as SENT.
	const run2Signer = makeSigner()
	for (const k of offers1) run2Signer.sig.withdrawStatuses.set(k, 'SENT')
	const fs2 = makeFs()
	const store2 = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fs2.fsp })
	const second = buildLines({ store: store2, initial: initialState(1000), head, blocks, send: run2Signer.send })
	second.lines.start()
	await until(() => second.lines.view().state.catchupPointer >= 1001, 'second run block 1001 accepted')
	await second.lines.stop()
	assert.deepEqual(run2Signer.sig.accepted.map((p) => p.idempotencyKey), keys1)
	assert.deepEqual(run2Signer.sig.offers, offers1, 'the restart offers the same key exactly once')
	assert.deepEqual(run2Signer.sig.payments, [], 'a SENT withdrawal must not be paid again')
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
	await until(() => lines.view().state.catchupPointer >= 1001, 'block 1001 accepted after resume')
	await lines.stop()
	assert.equal(signer.sig.attempts.length, 4)
	assert.equal(signer.sig.accepted.length, 1)
	assert.equal(signer.sig.accepted[0]!.idempotencyKey, signer.sig.attempts[0]!.idempotencyKey, 'resend kept the business key')
})

test('E6 between two batches of one block a stop pause holds the second batch, and the catch-up pointer stays at 1000', async () => {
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
	assert.equal(lines.view().state.catchupPointer, 1000, 'the block advanced while its second batch was held')
	assert.equal(planned.filter((b) => b.lane === 'settlement').length, 2, 'the block has two settlement batches (29 and 1)')
	await lines.stop()
	assert.equal(signer.sig.attempts.length, 1)
})

test('E7 a failed light state write marks the state uncertain: no further reads or sends, the ALERT line is written, and no pointer past 1000 is on disk', async () => {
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
	// Whatever reached the disk before the failed write never moved the catch-up pointer past 1000.
	assert.ok(committedStates(fsx.committed).every((s) => s.catchupPointer === 1000), 'a catch-up pointer past 1000 was written')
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
	await until(() => lines.view().state.catchupPointer >= 1001, 'block 1001 accepted on the second pass')
	await lines.stop()
	assert.equal(reads.filter((n) => n === 1001).length, 2, 'the same block was reread')
	assert.equal(judgeCalls, 2)
	assert.equal(signer.sig.attempts.length, 1, 'nothing was sent for the retried pass')
})

test('E9 an excluded row is in no batch on either lane; the other rows of the block are paid and the catch-up block advances', async () => {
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
	await until(() => lines.view().state.catchupPointer === 1001 && lines.view().state.followPointer === 1002, 'block 1001 (catch-up) and 1002 (follow) accepted')
	await lines.stop()
	const eventKeys = planned.flatMap((b) => (b.lane === 'settlement' ? [...b.eventKeys] : []))
	assert.equal(planned.some((b) => b.lane === 'withdraw'), false, 'the excluded pool row was planned')
	assert.equal(eventKeys.includes(excludedKey), false)
	assert.deepEqual(eventKeys.sort(), [withdrawalEventKeyFor(1001, 10).toLowerCase(), withdrawalEventKeyFor(1001, 12).toLowerCase()].sort())
	assert.equal(lines.view().state.catchupPointer, 1001)
	assert.equal(lines.view().state.followPointer, 1002)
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

test('E10b a head not after the follow pointer is refused the same way', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	let reads = 0
	const logs: string[] = []
	const lines = createBlockLines<BlockBatchInput>({
		store,
		initial: initialState(1000, 1004),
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
	await until(() => lines.view().state.followPointer === 1001, 'block 1001 accepted by the follow line')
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

test('E14 a version 1 light state file loads as version 2: catchupPointer is the catch-up B, followPointer is the highest follow range end, and the marker starts empty', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	fsx.files.set(
		LIGHT_PATH,
		JSON.stringify({
			version: 1,
			catchupPaidThrough: { block: 1000 },
			followPaidRanges: [
				{ from: 1003, to: 1004 },
				{ from: 1006, to: 1008 },
			],
			startBoundary: { block: 1002, hash: hashOf(2) },
			updatedAt: STARTED_AT,
		})
	)
	const loaded = await store.load()
	// The start boundary is validated, then discarded: the converted state has no such field.
	assert.deepEqual(loaded, { version: 2, catchupPointer: 1000, followPointer: 1008, inFlight: [], updatedAt: STARTED_AT })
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
		await until(() => lines.view().state.catchupPointer === 1009, 'catch-up pointer at its ceiling 1009')
	} finally {
		gs.release()
		await lines.stop()
	}
	assert.equal(lines.uncertain(), false)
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
		await until(
			() => lines.view().state.catchupPointer >= 1002 && lines.view().state.followPointer >= 1003,
			'both lines accepted their blocks'
		)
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
		await until(() => lines.view().state.catchupPointer === 1009, 'catch-up pointer at its ceiling 1009')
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
			at1007.some((st) => st.catchupPointer >= 1001),
			'block 1007 was taken before block 1001 was written'
		)
		// Frees the first follow slot: block 1304 may be taken only after block 1300 is written.
		held.open(1300)
		await until(() => held.taken.includes(1304), '5th follow block taken after a slot frees')
		const at1304 = held.atTake.get(1304) ?? []
		assert.ok(
			at1304.some((st) => st.followPointer >= 1300),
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
	// Hard ceiling of 6 in flight per line, checked after fallback: 7 is refused from its own option or from the shared one.
	for (const over of [{ maxFollowBlocks: 7 }, { maxCatchupBlocks: 7 }, { maxBlocksPerLine: 7 }, { maxBlocksPerLine: 7, maxFollowBlocks: 2 }]) {
		assert.throws(() => build(over), /in-flight limit must be an integer from 1 to 6/, `${JSON.stringify(over)} must be refused`)
	}
})

test('N17 with the default limits, blocks that finish out of order never move a pointer backward, and the catch-up pointer ends at its ceiling 1019', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const { lines } = buildLines({
		store,
		initial: initialState(1000),
		head: () => ({ block: 1020, hash: hashOf(20) }),
		send: async () => 'accepted',
		over: {
			readBlock: async (n) => {
				// Later blocks finish earlier when the delay differs; a pointer takes the maximum, so it may jump but never goes back.
				for (let i = 0; i < (n * 7) % 5; i++) await ONE_MS()
				return blockOf(n)
			},
		},
	})
	lines.start()
	try {
		await until(() => lines.view().state.catchupPointer === 1019, 'catch-up pointer at 1019', 50_000)
	} finally {
		await lines.stop()
	}
	const states = committedStates(fsx.committed)
	for (let i = 1; i < states.length; i++) {
		assert.ok(states[i]!.catchupPointer >= states[i - 1]!.catchupPointer, `catch-up pointer went back: ${states[i - 1]!.catchupPointer} then ${states[i]!.catchupPointer}`)
		assert.ok(states[i]!.followPointer >= states[i - 1]!.followPointer, `follow pointer went back: ${states[i - 1]!.followPointer} then ${states[i]!.followPointer}`)
	}
	assert.ok(states.every((s) => s.catchupPointer <= 1019), 'catch-up pointer passed its ceiling')
	assert.equal(states[states.length - 1]!.catchupPointer, 1019)
	assert.equal(lines.uncertain(), false)
})

// ---- Isolation fence: the start rule and the catch-up ceiling ----

test('F1 fence: a start one past the finalized head is accepted; the follow line waits for that block, then reads it once it is finalized', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	let headNow = FLOOR - 1
	const { lines, reads, logs } = buildLines({
		store,
		// start = max(B, F) + 1 = FLOOR, which is head + 1 while the head is FLOOR - 1.
		initial: initialState(2145380, FLOOR - 1),
		head: () => ({ block: headNow, hash: hashOf(headNow % 256) }),
		send: async () => 'accepted',
		over: { isolation: CL_ISOLATION_FENCE },
	})
	lines.start()
	try {
		await until(() => lines.view().state.catchupPointer === 2145387, 'catch-up reaches the fence ceiling 2145387')
		await settleSteps(80)
		assert.equal(reads.includes(FLOOR), false, 'the follow line read a block before it was finalized')
		assert.equal(logs.some((l) => l.includes('CL_LINES_START_REFUSED')), false, 'a start one past the head was refused')
		headNow = FLOOR
		await until(() => lines.view().state.followPointer === FLOOR, 'the follow line accepts the new block')
	} finally {
		await lines.stop()
	}
	const catchupReads = reads.filter((n) => n < FLOOR).sort((a, b) => a - b)
	assert.deepEqual(
		catchupReads,
		[2145381, 2145382, 2145383, 2145384, 2145385, 2145386, 2145387],
		'catch-up reads are not exactly the blocks up to the ceiling'
	)
	assert.equal(
		reads.some((n) => n >= 2145388 && n < FLOOR),
		false,
		'a block at or above the fence and below the start was read'
	)
	assert.equal(lines.uncertain(), false)
})

test('F2 fence: a start two past the finalized head is refused with CL_LINES_START_REFUSED; nothing is read or written', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const logs: string[] = []
	const { lines, reads } = buildLines({
		store,
		// start = FLOOR, which is head + 2 while the head is FLOOR - 2.
		initial: initialState(2145380, FLOOR - 1),
		head: () => ({ block: FLOOR - 2, hash: hashOf((FLOOR - 2) % 256) }),
		send: async () => 'accepted',
		logs,
		over: { isolation: CL_ISOLATION_FENCE },
	})
	lines.start()
	await until(() => logs.some((l) => l.includes('CL_LINES_START_REFUSED')), 'start refusal logged')
	await settleSteps(40)
	await lines.stop()
	assert.equal(reads.length, 0, 'a block was read after a refused start')
	assert.equal(fsx.committed.length, 0, 'a state was written after a refused start')
	assert.equal(lines.uncertain(), false)
})

test('F3 fence: a start below the startFloor is refused with CL_LINES_START_REFUSED; nothing is read or written', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const logs: string[] = []
	const { lines, reads } = buildLines({
		store,
		// start = FLOOR - 1, below the floor; the head is far enough above that only the floor applies.
		initial: initialState(2145380, FLOOR - 2),
		head: () => ({ block: FLOOR + 5, hash: hashOf(5) }),
		send: async () => 'accepted',
		logs,
		over: { isolation: CL_ISOLATION_FENCE },
	})
	lines.start()
	await until(() => logs.some((l) => l.includes('start below the isolation floor')), 'floor refusal logged')
	await settleSteps(40)
	await lines.stop()
	assert.ok(logs.some((l) => l.includes('CL_LINES_START_REFUSED')))
	assert.equal(reads.length, 0)
	assert.equal(fsx.committed.length, 0)
})

// ---- Source-row ownership: a row owned by another business key abandons the block before any send ----

test('O1 row ownership, withdraw first then settlement: a re-plan that judges the same row as settlement is refused before any send, with one ALERT', async () => {
	const row = withdrawalEventKeyFor(1001, 11).toLowerCase()
	// The marker of an earlier run: block 1001 was planned with row 11 as a pool withdrawal.
	const marker: ClMarkedBlock[] = [{ line: 'catchup', block: 1001, batches: [{ lane: 'withdraw', key: 'synthetic-withdraw-key', rows: [row] }] }]
	const signer = makeSigner()
	const pdeps = planDeps({ judge: async (rows) => rows.map((): RowJudgement => ({ kind: 'settlement', guardianId: 7n })) })
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const { lines, logs } = buildLines({
		store,
		initial: initialState(1000, 1000, marker),
		head: () => ({ block: 1002, hash: hashOf(2) }),
		blocks: new Map([[1001, blockOf(1001, [wd(11)])]]),
		plan: pdeps,
		send: signer.send,
	})
	lines.start()
	await until(() => logs.some((l) => l.includes('ROW_OWNED_BY_OTHER_KEY')), 'ownership ALERT')
	await settleSteps(60)
	await lines.stop()
	assert.equal(logs.filter((l) => l.includes('ALERT') && l.includes('ROW_OWNED_BY_OTHER_KEY')).length, 1, 'one ALERT for the block')
	assert.equal(logs.some((l) => l.includes('MARKED_BATCH_NOT_IN_PLAN')), false, 'the ownership refusal comes first')
	assert.ok(logs.some((l) => l.includes('line=catchup block=1001')), 'the ALERT does not name the block')
	assert.equal(signer.sig.attempts.length, 0, 'a settlement was sent for an owned row')
	assert.equal(signer.sig.offers.length, 0, 'a withdrawal was offered for an owned row')
	assert.equal(lines.view().state.catchupPointer, 1000, 'the block advanced')
	assert.deepEqual(lines.view().state.inFlight, marker, 'the marker of the block changed')
	assert.equal(lines.uncertain(), false)
})

test('O2 row ownership, settlement first then withdraw: a re-plan that judges the same row as a pool withdrawal is refused before any send, with one ALERT', async () => {
	const row = withdrawalEventKeyFor(1001, 11).toLowerCase()
	// The marker of an earlier run: block 1001 was planned with row 11 as a settlement.
	const marker: ClMarkedBlock[] = [{ line: 'catchup', block: 1001, batches: [{ lane: 'settlement', key: 'synthetic-settlement-key', rows: [row] }] }]
	const signer = makeSigner()
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const { lines, logs } = buildLines({
		store,
		initial: initialState(1000, 1000, marker),
		head: () => ({ block: 1002, hash: hashOf(2) }),
		blocks: new Map([[1001, blockOf(1001, [wd(11)])]]),
		send: signer.send,
	})
	lines.start()
	await until(() => logs.some((l) => l.includes('ROW_OWNED_BY_OTHER_KEY')), 'ownership ALERT')
	await settleSteps(60)
	await lines.stop()
	assert.equal(logs.filter((l) => l.includes('ALERT') && l.includes('ROW_OWNED_BY_OTHER_KEY')).length, 1, 'one ALERT for the block')
	assert.equal(logs.some((l) => l.includes('MARKED_BATCH_NOT_IN_PLAN')), false, 'the ownership refusal comes first')
	assert.equal(signer.sig.attempts.length, 0, 'a settlement was sent')
	assert.equal(signer.sig.offers.length, 0, 'a withdrawal was offered for an owned row')
	assert.equal(lines.view().state.catchupPointer, 1000, 'the block advanced')
	assert.deepEqual(lines.view().state.inFlight, marker, 'the marker of the block changed')
	assert.equal(lines.uncertain(), false)
})

// ---- Re-plan of the same block merges into its marker entry ----

test('M1 a re-plan of the same block merges into its marker entry: the old batch stays and the new key is appended', async () => {
	const oldRow = withdrawalEventKeyFor(1001, 10).toLowerCase()
	const newRow = withdrawalEventKeyFor(1001, 11).toLowerCase()
	const marker: ClMarkedBlock[] = [{ line: 'catchup', block: 1001, batches: [{ lane: 'withdraw', key: 'synthetic-old-key', rows: [oldRow] }] }]
	const signer = makeSigner()
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const { lines } = buildLines({
		store,
		initial: initialState(1000, 1000, marker),
		head: () => ({ block: 1002, hash: hashOf(2) }),
		blocks: new Map([[1001, blockOf(1001, [wd(11)])]]),
		send: signer.send,
	})
	lines.start()
	await until(() => lines.view().state.catchupPointer === 1001, 'block 1001 accepted')
	await lines.stop()
	assert.equal(signer.sig.offers.length, 1, 'the new withdrawal was offered once')
	const newKey = signer.sig.offers[0]!
	const merged = committedStates(fsx.committed).some((s) =>
		s.inFlight.some(
			(b) =>
				b.line === 'catchup' &&
				b.block === 1001 &&
				b.batches.length === 2 &&
				b.batches[0]!.key === 'synthetic-old-key' &&
				b.batches[1]!.key === newKey &&
				b.batches[1]!.rows.includes(newRow)
		)
	)
	assert.ok(merged, 'no written state holds both the old batch and the new key')
	assert.equal(lines.uncertain(), false)
})

// ---- Exhaustion: a batch that uses up its counted offers gives the block up ----

test('X1 exhaustion: the exhausted batch gets one ALERT (结果未决), each batch never offered gets one (未发送), the slot is released, and the block is not advanced', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const offered: string[] = []
	const logs: string[] = []
	// Block 1001: row 10 is a settlement, row 11 a pool withdrawal. Settlement comes first in the batch order.
	const { lines, reads } = buildLines({
		store,
		initial: initialState(1000),
		head: () => ({ block: 1003, hash: hashOf(3) }),
		blocks: new Map([[1001, blockOf(1001, [wd(10), wd(11)])]]),
		logs,
		send: async (batch) => {
			offered.push(batch.lane === 'settlement' ? 'settlement' : batch.pay)
			return 'not_accepted'
		},
		over: { maxOffers: 2, maxCatchupBlocks: 1 },
	})
	lines.start()
	await until(() => lines.view().state.catchupPointer === 1002, 'block 1002 accepted after block 1001 was given up')
	await lines.stop()
	const alerts = logs.filter((l) => l.includes('ALERT 放弃区块'))
	assert.equal(alerts.length, 2, 'one ALERT for the exhausted batch and one for the batch never offered')
	assert.ok(
		alerts[0]!.includes('block=1001') &&
			alerts[0]!.includes('type=settlement') &&
			alerts[0]!.includes('attempts=2') &&
			alerts[0]!.includes('reason=OFFER_EXHAUSTED') &&
			alerts[0]!.includes('结果未决'),
		'the exhausted batch line is wrong'
	)
	assert.ok(
		alerts[1]!.includes('block=1001') &&
			alerts[1]!.includes('type=withdraw-pool') &&
			alerts[1]!.includes('reason=BLOCK_GIVEN_UP') &&
			alerts[1]!.includes('未发送'),
		'the batch never offered line is wrong'
	)
	assert.deepEqual(offered, ['settlement', 'settlement'], 'the settlement was not offered exactly maxOffers times, or the withdrawal was offered')
	assert.equal(
		committedStates(fsx.committed).some((s) => s.catchupPointer === 1001),
		false,
		'the given-up block was advanced'
	)
	assert.ok(reads.includes(1002), 'the slot was not released: block 1002 was never taken')
	assert.equal(lines.uncertain(), false)
})

// ---------- PM-01 rulings on the seven module items (D010 R5 round 2) ----------

/** The ALERT key digest: the first 12 hex characters of sha256 over the lowercase key (clBlockSend.ts keyDigest). */
function digest12(key: string): string {
	return createHash('sha256').update(key.toLowerCase()).digest('hex').slice(0, 12)
}

test('H1 (PM-01 item 1, V4 assertion) restart: a marked block at or below its pointer gets one RESTART_HOLE ALERT per batch, and is never read or sent', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const logs: string[] = []
	const sent: BlockBatch[] = []
	const hole: ClMarkedBlock = { line: 'catchup', block: 1003, batches: [{ lane: 'withdraw', key: 'Hole-Key-AAAA', rows: ['0xdead0001'] }] }
	// The catch-up pointer is already past block 1003: it was accepted out of order before the restart.
	const { lines, reads } = buildLines({
		store,
		initial: initialState(1005, 1005, [hole]),
		head: () => ({ block: 1007, hash: hashOf(7) }),
		logs,
		send: async (batch) => {
			sent.push(batch)
			return 'accepted'
		},
	})
	lines.start()
	try {
		await until(() => lines.view().state.catchupPointer === 1006 && lines.view().state.followPointer === 1007, 'both pointers reach their ends')
	} finally {
		await lines.stop()
	}
	const holeAlerts = logs.filter((l) => l.includes('RESTART_HOLE'))
	assert.equal(holeAlerts.length, 1, 'one RESTART_HOLE ALERT for the one batch of the held block')
	assert.ok(
		holeAlerts[0]!.includes('line=catchup') &&
			holeAlerts[0]!.includes('block=1003') &&
			holeAlerts[0]!.includes(`key=${digest12('Hole-Key-AAAA')}`) &&
			holeAlerts[0]!.includes('reason=RESTART_HOLE') &&
			holeAlerts[0]!.includes('结果未决'),
		'the RESTART_HOLE line is wrong'
	)
	assert.equal(reads.includes(1003), false, 'the held block was read')
	assert.equal(
		sent.some((b) => (b.lane === 'withdraw' ? b.key : b.payment.idempotencyKey) === 'Hole-Key-AAAA'),
		false,
		'the held block was sent'
	)
	assert.equal(logs.some((l) => l.includes('ALERT') && l.includes('ROW_OWNED_BY_OTHER_KEY')), false)
})

test('H2 (PM-01 item 7) a re-plan without a marked batch: one MARKED_BATCH_NOT_IN_PLAN ALERT, the old key is never sent, and the block still plans and sends its new batch', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const logs: string[] = []
	const sent: BlockBatch[] = []
	const marked: ClMarkedBlock = { line: 'catchup', block: 1001, batches: [{ lane: 'withdraw', key: 'Old-Key-BBBB', rows: ['0xold00001'] }] }
	const { lines } = buildLines({
		store,
		initial: initialState(1000, 1000, [marked]),
		head: () => ({ block: 1002, hash: hashOf(2) }),
		blocks: new Map([[1001, blockOf(1001, [wd(10)])]]),
		logs,
		send: async (batch) => {
			sent.push(batch)
			return 'accepted'
		},
	})
	lines.start()
	try {
		await until(() => lines.view().state.catchupPointer === 1001 && lines.view().state.followPointer === 1002, 'both pointers reach their ends')
	} finally {
		await lines.stop()
	}
	const alerts = logs.filter((l) => l.includes('MARKED_BATCH_NOT_IN_PLAN'))
	assert.equal(alerts.length, 1, 'one ALERT for the marked batch the plan no longer has')
	assert.ok(
		alerts[0]!.includes('line=catchup') &&
			alerts[0]!.includes('block=1001') &&
			alerts[0]!.includes(`key=${digest12('Old-Key-BBBB')}`) &&
			alerts[0]!.includes('结果未决'),
		'the MARKED_BATCH_NOT_IN_PLAN line is wrong'
	)
	assert.equal(
		sent.some((b) => (b.lane === 'withdraw' ? b.key : b.payment.idempotencyKey) === 'Old-Key-BBBB'),
		false,
		'the marked batch the plan dropped was sent'
	)
	assert.ok(sent.length >= 1, 'the new batch of block 1001 was not sent')
})

test('H3 (PM-01 item 7) an empty re-plan still alerts for each marked batch: one MARKED_BATCH_NOT_IN_PLAN ALERT, nothing sent for the block', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const logs: string[] = []
	const sent: BlockBatch[] = []
	const marked: ClMarkedBlock = { line: 'catchup', block: 1001, batches: [{ lane: 'withdraw', key: 'Old-Key-CCCC', rows: ['0xold00002'] }] }
	const { lines } = buildLines({
		store,
		initial: initialState(1000, 1000, [marked]),
		head: () => ({ block: 1002, hash: hashOf(2) }),
		// Block 1001 now has no withdrawal at all: the plan for it is empty.
		blocks: new Map([[1001, blockOf(1001, [])]]),
		logs,
		send: async (batch) => {
			sent.push(batch)
			return 'accepted'
		},
	})
	lines.start()
	try {
		await until(() => lines.view().state.catchupPointer === 1001, 'catch-up reaches block 1001')
	} finally {
		await lines.stop()
	}
	assert.equal(logs.filter((l) => l.includes('MARKED_BATCH_NOT_IN_PLAN')).length, 1, 'an empty plan did not alert for the marked batch')
	assert.equal(
		sent.some((b) => (b.lane === 'withdraw' ? b.key : b.payment.idempotencyKey) === 'Old-Key-CCCC'),
		false,
		'the marked batch was sent after an empty re-plan'
	)
})

test('H4 (PM-01 item 2) catch-up above follow: the start is max(both)+1, nothing is refused, and the committed state reads back', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const logs: string[] = []
	let headNow = FLOOR + 2
	const { lines } = buildLines({
		store,
		// start = max(2811210, 2811208) + 1 = 2811211, one past the head: allowed.
		initial: initialState(FLOOR + 2, FLOOR),
		head: () => ({ block: headNow, hash: hashOf(headNow % 256) }),
		logs,
		send: async () => 'accepted',
		over: { isolation: CL_ISOLATION_FENCE },
	})
	lines.start()
	try {
		await settleSteps(60)
		assert.equal(logs.some((l) => l.includes('CL_LINES_START_REFUSED') || l.includes('CL_LINES_BOUNDARY')), false, 'the start was refused')
		headNow = FLOOR + 3
		await until(() => lines.view().state.followPointer === FLOOR + 3, 'follow reaches 2811211 from the start max(both)+1')
	} finally {
		await lines.stop()
	}
	const last = fsx.committed[fsx.committed.length - 1]!
	const back = parseLightState(JSON.parse(last), 0)
	assert.equal(back.catchupPointer, FLOOR + 2)
	assert.equal(back.followPointer, FLOOR + 3)
})

test('H5 (PM-01 item 6) the isolated block is the highest and nothing follows it: when its withdrawal is exhausted the follow pointer stays on the block before it', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const logs: string[] = []
	const { lines } = buildLines({
		store,
		initial: initialState(FLOOR - 1, FLOOR - 1),
		head: () => ({ block: FLOOR + 1, hash: hashOf(1) }),
		blocks: new Map([[FLOOR + 1, blockOf(FLOOR + 1, [wd(5)])]]),
		logs,
		send: async () => 'not_accepted',
		over: { isolation: CL_ISOLATION_FENCE, maxOffers: 2 },
	})
	lines.start()
	try {
		await until(() => logs.some((l) => l.includes('reason=OFFER_EXHAUSTED')), 'the withdrawal of the highest block is exhausted')
		await settleSteps(200)
	} finally {
		await lines.stop()
	}
	assert.equal(lines.view().state.followPointer, FLOOR, 'the follow pointer moved past a block whose result is undecided')
	assert.equal(
		committedStates(fsx.committed).some((s) => s.followPointer >= FLOOR + 1),
		false,
		'a state with the follow pointer past the exhausted block was written'
	)
	const alert = logs.find((l) => l.includes('reason=OFFER_EXHAUSTED'))!
	assert.ok(alert.includes(`block=${FLOOR + 1}`) && alert.includes('结果未决'), 'the exhaustion ALERT is wrong')
})


// ---------- P3.2 (PM-02 2026-12-31): marker limit on the follow line, give-ups, restart retake, key conflict ----------

test('P3.2 a1 six consecutive give-ups: six marks, the seventh block is not read, FOLLOW_HALTED once, the pointer stays; a restart from the saved state retakes the six with their original keys and goes on', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const blocks = new Map<number, BlockBatchInput>()
	for (let i = 0; i <= 6; i++) blocks.set(FLOOR + i, blockOf(FLOOR + i, [wd(1)]))
	const firstKeys = new Map<number, string>()
	const first = buildLines({
		store,
		initial: initialState(FLOOR - 1, FLOOR - 1),
		head: () => ({ block: FLOOR + 6, hash: hashOf(6) }),
		blocks,
		send: async (batch) => {
			if (batch.lane === 'withdraw') firstKeys.set(batch.rows[0]!.block, batch.key)
			return 'not_accepted'
		},
		over: { isolation: CL_ISOLATION_FENCE, maxOffers: 1 },
	})
	first.lines.start()
	try {
		await until(() => first.logs.some((l) => l.includes('FOLLOW_HALTED')), 'the follow line halts')
		await settleSteps(40)
	} finally {
		await first.lines.stop()
	}
	assert.equal(first.logs.filter((l) => l.includes('FOLLOW_HALTED')).length, 1, 'the halt is written once')
	assert.equal(first.reads.includes(FLOOR + 6), false, 'the seventh block was read')
	assert.equal(first.lines.view().followHalted, true)
	const marks = first.lines.view().state.inFlight.filter((b) => b.line === 'follow')
	assert.equal(marks.length, 6, 'six marks are kept')
	assert.equal(first.lines.view().state.followPointer, FLOOR - 1, 'the halt moved the pointer')
	const saved = committedStates(fsx.committed).at(-1)
	assert.ok(saved !== undefined && saved.inFlight.filter((b) => b.line === 'follow').length === 6, 'the saved state lacks the six marks')

	// Restart from the saved state: the six marked blocks are retaken with their original keys, and the line goes on past them.
	const fsy = makeFs()
	const store2 = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsy.fsp })
	const sentKeys = new Map<number, string>()
	const second = buildLines({
		store: store2,
		initial: saved!,
		head: () => ({ block: FLOOR + 7, hash: hashOf(7) }),
		blocks: new Map([...blocks, [FLOOR + 7, blockOf(FLOOR + 7, [wd(1)])]]),
		send: async (batch) => {
			if (batch.lane === 'withdraw') sentKeys.set(batch.rows[0]!.block, batch.key)
			return 'accepted'
		},
		over: { isolation: CL_ISOLATION_FENCE },
	})
	second.lines.start()
	try {
		await until(() => second.lines.view().state.followPointer === FLOOR + 7, 'the restarted follow line passes the six marked blocks')
	} finally {
		await second.lines.stop()
	}
	for (let i = 0; i < 6; i++) assert.equal(sentKeys.get(FLOOR + i), firstKeys.get(FLOOR + i), `block ${FLOOR + i} was not retaken with its original key`)
	assert.equal(second.logs.some((l) => l.includes('FOLLOW_HALTED')), false)
	assert.equal(second.logs.filter((l) => l.includes('MARKED_BATCH_NOT_IN_PLAN')).length, 0, 'the re-plan did not match the saved keys')
})

test('P3.2 a2 five give-ups, then one success: the success moves the pointer past the five, their marks are pruned, and the line goes on', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const blocks = new Map<number, BlockBatchInput>()
	for (let i = 0; i <= 6; i++) blocks.set(FLOOR + i, blockOf(FLOOR + i, [wd(1)]))
	const built = buildLines({
		store,
		initial: initialState(FLOOR - 1, FLOOR - 1),
		head: () => ({ block: FLOOR + 6, hash: hashOf(6) }),
		blocks,
		send: async (batch) => (batch.lane === 'withdraw' && batch.rows[0]!.block >= FLOOR + 5 ? 'accepted' : 'not_accepted'),
		over: { isolation: CL_ISOLATION_FENCE, maxOffers: 1 },
	})
	built.lines.start()
	try {
		await until(() => built.lines.view().state.followPointer === FLOOR + 6, 'the follow pointer reaches the last block')
	} finally {
		await built.lines.stop()
	}
	assert.equal(built.logs.some((l) => l.includes('FOLLOW_HALTED')), false, 'the line halted with a release source present')
	const follow = built.lines.view().state.inFlight.filter((b) => b.line === 'follow')
	assert.deepEqual(follow, [], 'marks at or below the pointer were not pruned')
})

test('P3.2 a3 six key conflicts: six kept marks, the seventh block is not read, FOLLOW_HALTED once, and the marks are unchanged', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const rowOf = (n: number) => withdrawalEventKeyFor(n, 11).toLowerCase()
	const marks: ClMarkedBlock[] = [0, 1, 2, 3, 4, 5].map((i) => ({
		line: 'follow',
		block: FLOOR + i,
		batches: [{ lane: 'withdraw', key: `OLD-KEY-${i}`, rows: [rowOf(FLOOR + i)] }],
	}))
	const blocks = new Map<number, BlockBatchInput>()
	for (let i = 0; i <= 6; i++) blocks.set(FLOOR + i, blockOf(FLOOR + i, [wd(11)]))
	const pdeps = planDeps({ judge: async (rows) => rows.map((): RowJudgement => ({ kind: 'settlement', guardianId: 7n })) })
	const built = buildLines({
		store,
		initial: initialState(FLOOR - 1, FLOOR - 1, marks),
		head: () => ({ block: FLOOR + 6, hash: hashOf(6) }),
		blocks,
		plan: pdeps,
		send: async () => 'accepted',
		over: { isolation: CL_ISOLATION_FENCE },
	})
	built.lines.start()
	try {
		await until(() => built.logs.some((l) => l.includes('FOLLOW_HALTED')), 'the follow line halts')
		await settleSteps(40)
	} finally {
		await built.lines.stop()
	}
	assert.equal(built.logs.filter((l) => l.includes('ALERT') && l.includes('ROW_OWNED_BY_OTHER_KEY')).length, 6, 'each conflicting block gives up once')
	assert.equal(built.logs.filter((l) => l.includes('FOLLOW_HALTED')).length, 1)
	assert.equal(built.reads.includes(FLOOR + 6), false, 'the seventh block was read')
	assert.deepEqual(built.lines.view().state.inFlight, marks, 'the marks changed')
	assert.equal(built.lines.view().state.followPointer, FLOOR - 1, 'the pointer moved')
})

test('P3.2 a4 restart with six old marks at or below the pointer: RESTART_HOLE per mark, the next block is refused, FOLLOW_HALTED once, the marks are unchanged', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const marks: ClMarkedBlock[] = [0, 1, 2, 3, 4, 5].map((i) => ({
		line: 'follow',
		block: FLOOR + i,
		batches: [{ lane: 'withdraw', key: `HOLE-KEY-${i}`, rows: [] }],
	}))
	const built = buildLines({
		store,
		initial: initialState(FLOOR + 9, FLOOR + 9, marks),
		head: () => ({ block: FLOOR + 10, hash: hashOf(10) }),
		send: async () => 'accepted',
		over: { isolation: CL_ISOLATION_FENCE },
	})
	built.lines.start()
	try {
		await until(() => built.logs.some((l) => l.includes('FOLLOW_HALTED')), 'the follow line halts')
		await settleSteps(40)
	} finally {
		await built.lines.stop()
	}
	assert.equal(built.logs.filter((l) => l.includes('RESTART_HOLE')).length, 6)
	assert.equal(built.logs.filter((l) => l.includes('FOLLOW_HALTED')).length, 1)
	assert.equal(built.reads.includes(FLOOR + 10), false, 'the block after the marks was read')
	assert.deepEqual(built.lines.view().state.inFlight, marks, 'the marks changed')
})

test('P3.2 a5 restart with five old marks at or below the pointer: RESTART_HOLE per mark, and the line goes on without halting', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const marks: ClMarkedBlock[] = [0, 1, 2, 3, 4].map((i) => ({
		line: 'follow',
		block: FLOOR + i,
		batches: [{ lane: 'withdraw', key: `HOLE-KEY-${i}`, rows: [] }],
	}))
	const built = buildLines({
		store,
		initial: initialState(FLOOR + 9, FLOOR + 9, marks),
		head: () => ({ block: FLOOR + 11, hash: hashOf(11) }),
		send: async () => 'accepted',
		over: { isolation: CL_ISOLATION_FENCE },
	})
	built.lines.start()
	try {
		await until(() => built.lines.view().state.followPointer === FLOOR + 11, 'the follow line reaches the head')
	} finally {
		await built.lines.stop()
	}
	assert.equal(built.logs.filter((l) => l.includes('RESTART_HOLE')).length, 5)
	assert.equal(built.logs.some((l) => l.includes('FOLLOW_HALTED')), false)
})

test('P3.2 a6 a full follow line with a catch-up block in flight does not halt; when the catch-up block advances, the old marks at or below the pointer are dropped and the follow line goes on', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	let release!: () => void
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	const marks: ClMarkedBlock[] = [0, 1, 2, 3, 4, 5].map((i) => ({
		line: 'follow',
		block: FLOOR + i,
		batches: [{ lane: 'withdraw', key: `HOLE-KEY-${i}`, rows: [] }],
	}))
	const built = buildLines({
		store,
		// Follow pointer past its marks; the catch-up line has exactly one block left under the fence, held by the gate.
		initial: initialState(2145386, FLOOR + 9, marks),
		head: () => ({ block: FLOOR + 10, hash: hashOf(10) }),
		blocks: new Map([[2145387, blockOf(2145387, [wd(1)])]]),
		send: async (batch) => {
			if (batch.lane === 'withdraw' && batch.rows[0]!.block === 2145387) await gate
			return 'accepted'
		},
		over: { isolation: CL_ISOLATION_FENCE },
	})
	built.lines.start()
	try {
		await until(() => built.logs.some((l) => l.includes('FOLLOW_SLOTS_FULL')), 'the follow line reports a full count')
		await settleSteps(40)
		assert.equal(built.logs.some((l) => l.includes('FOLLOW_HALTED')), false, 'the line halted with a catch-up block in flight')
		assert.equal(built.reads.includes(FLOOR + 10), false, 'the next follow block was read over the limit')
		release()
		await until(() => built.lines.view().state.followPointer === FLOOR + 10, 'the follow line goes on after the catch-up block advances')
	} finally {
		release()
		await built.lines.stop()
	}
	assert.equal(built.logs.some((l) => l.includes('FOLLOW_HALTED')), false)
	assert.equal(built.logs.filter((l) => l.includes('RESTART_HOLE')).length, 6, 'each old mark is reported before it is dropped')
	assert.deepEqual(built.lines.view().state.inFlight, [], 'the old marks were not dropped')
	assert.equal(built.lines.view().state.catchupPointer, 2145387, 'the catch-up line did not finish its ceiling')
})

test('P3.2 b a restart with four old follow marks retakes them one block at a time, in order, with no new slot counted for each', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const markers: ClMarkedBlock[] = [0, 1, 2, 3].map((i) => ({
		line: 'follow',
		block: FLOOR + i,
		batches: [{ lane: 'withdraw', key: `OLD-KEY-${i}`, rows: [] }],
	}))
	const built = buildLines({
		store,
		initial: initialState(FLOOR - 1, FLOOR - 1, markers),
		// The head is the last marked block, so the end state is fixed.
		head: () => ({ block: FLOOR + 3, hash: hashOf(3) }),
		send: async () => 'accepted',
		over: { isolation: CL_ISOLATION_FENCE },
	})
	built.lines.start()
	try {
		await until(() => built.lines.view().state.followPointer === FLOOR + 3, 'the four marked blocks are retaken and advanced')
		await settleSteps(40)
	} finally {
		await built.lines.stop()
	}
	const retaken = built.reads.filter((n) => n >= FLOOR && n <= FLOOR + 3)
	assert.deepEqual(retaken, [FLOOR, FLOOR + 1, FLOOR + 2, FLOOR + 3], 'the marked blocks were not retaken once each, in order')
	assert.equal(
		built.logs.filter((l) => l.includes('MARKED_BATCH_NOT_IN_PLAN')).length,
		4,
		'each old batch that the empty re-plan did not carry gets one ALERT'
	)
	assert.equal(built.logs.some((l) => l.includes('FOLLOW_SLOTS_FULL')), false, 'a retake of a marked block was refused for the count')
	assert.equal(built.lines.uncertain(), false)
})

test('P3.2 c a key conflict gives up the block and keeps its old marker, even after the follow pointer has passed the block', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const row = withdrawalEventKeyFor(FLOOR, 11).toLowerCase()
	// The old key of block FLOOR owns row 11. The re-plan judges the row as a settlement, so the new key is refused for the whole block.
	const marker: ClMarkedBlock[] = [{ line: 'follow', block: FLOOR, batches: [{ lane: 'withdraw', key: 'synthetic-withdraw-key', rows: [row] }] }]
	const signer = makeSigner()
	const pdeps = planDeps({ judge: async (rows) => rows.map((): RowJudgement => ({ kind: 'settlement', guardianId: 7n })) })
	const built = buildLines({
		store,
		initial: initialState(FLOOR - 1, FLOOR - 1, marker),
		head: () => ({ block: FLOOR + 1, hash: hashOf(1) }),
		blocks: new Map([[FLOOR, blockOf(FLOOR, [wd(11)])]]),
		plan: pdeps,
		send: signer.send,
		over: { isolation: CL_ISOLATION_FENCE },
	})
	built.lines.start()
	try {
		await until(() => built.lines.view().state.followPointer === FLOOR + 1, 'the follow pointer passes the given-up block')
		await settleSteps(40)
	} finally {
		await built.lines.stop()
	}
	assert.equal(built.logs.filter((l) => l.includes('ALERT') && l.includes('ROW_OWNED_BY_OTHER_KEY')).length, 1, 'one ownership ALERT for the block')
	assert.equal(signer.sig.attempts.length, 0, 'a settlement was sent for a row owned by the old key')
	const kept = built.lines.view().state.inFlight.find((b) => b.line === 'follow' && b.block === FLOOR)
	assert.deepEqual(kept, marker[0], 'the old key marker was pruned after the pointer passed the block')
	assert.equal(built.lines.uncertain(), false)
})
