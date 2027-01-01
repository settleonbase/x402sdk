/**
 * D010 R5 red tests for the isolation fence, on light state version 2 (copy of the block line harness, with new cases appended).
 * The real single-block loop, the real batch planner, the real batch sender and the real light state store run on top of an
 * in-memory file system. The signer, the block reads and the judgements are synthetic stubs. No file, chain or network access.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createBlockLines, CL_ISOLATION_FENCE, type BlockLines, type BlockLinesDeps } from './clBlockLines.js'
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

function hashOf(n: number): string {
	return '0x' + n.toString(16).padStart(2, '0').repeat(32)
}

/** A version 2 state as the lines start from it: both pointers, nothing in flight. */
function v2State(catchupPointer: number, followPointer: number): ClLightState {
	return { version: 2, catchupPointer, followPointer, inFlight: [], updatedAt: STARTED_AT }
}

/** A version 1 file as it is on disk. Loading it converts it to version 2; the start boundary is discarded. */
function v1Sample(B: number, ranges: { from: number; to: number }[]): Record<string, unknown> {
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

/**
 * Writes a version 1 sample to the in-memory file and loads it through the real store, so the conversion runs as it does at start.
 */
async function loadV1(
	fsx: ReturnType<typeof makeFs>,
	B: number,
	ranges: { from: number; to: number }[]
): Promise<{ store: ReturnType<typeof createLightStateStore>; initial: ClLightState }> {
	fsx.files.set(LIGHT_PATH, JSON.stringify(v1Sample(B, ranges)))
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const initial = await store.load()
	if (initial === null) throw new Error('synthetic: the version 1 sample was not loaded')
	return { store, initial }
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
const READ_CAP = 5000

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
	const overflow = { value: false }
	const planned: BlockBatch[] = []
	const logs = opts.logs ?? []
	const pdeps = opts.plan ?? planDeps()
	const deps: BlockLinesDeps<BlockBatchInput> = {
		store: opts.store,
		initial: opts.initial,
		finalizedHead: async () => opts.head(),
		readBlock: async (n) => {
			// Overrun guard: a line that reads far past the test's range is stopped and flagged, never left to exhaust memory.
			if (reads.length >= READ_CAP) {
				overflow.value = true
				return null
			}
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
	return { lines: createBlockLines(deps), reads, planned, logs, overflow }
}

// ---- D010 R5 cases. The fence is the production constant CL_ISOLATION_FENCE, passed in through the dependencies. ----

function fenceOver(extra: Partial<BlockLinesDeps<BlockBatchInput>> = {}): Partial<BlockLinesDeps<BlockBatchInput>> {
	return { isolation: CL_ISOLATION_FENCE, ...extra }
}

test('R1 (C4) a version 1 sample with one paid range [2811220-2811240] converts to follow pointer 2811240: the follow line starts at 2811241', async () => {
	const fsx = makeFs()
	const { store, initial } = await loadV1(fsx, 2145386, [{ from: 2811220, to: 2811240 }])
	assert.equal(initial.followPointer, 2811240, 'conversion: F = max(B, highest paid end)')
	const logs: string[] = []
	const { reads, lines } = buildLines({
		store,
		initial,
		head: () => ({ block: 2811245, hash: hashOf(9) }),
		send: async () => 'accepted',
		logs,
		over: fenceOver(),
	})
	lines.start()
	await until(
		() => lines.view().state.followPointer >= 2811245 && lines.view().state.catchupPointer >= 2145387,
		'follow walks to the head and catch-up reaches 2145387'
	)
	await lines.stop()
	const followReads = reads.filter((n) => n >= 2811208)
	assert.equal(followReads[0], 2811241, 'the follow line starts at 2811241')
	assert.ok(followReads.every((n) => n >= 2811241), 'no follow read at 2811208-2811240')
	assert.deepEqual(reads.filter((n) => n < 2811208), [2145387], 'catch-up reads only 2145387, below the fence')
	assert.ok(!logs.some((l) => l.includes('REFUSED')), 'no refusal')
})

test('R1a (C4) the start below 2811208 is refused: no read, no write, no retreat to the head', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const logs: string[] = []
	const { reads, lines } = buildLines({
		store,
		initial: v2State(2145386, 2145386),
		head: () => ({ block: 2811300, hash: hashOf(9) }),
		send: async () => 'accepted',
		logs,
		over: fenceOver(),
	})
	lines.start()
	await settleSteps(300)
	await lines.stop()
	assert.equal(reads.length, 0)
	assert.equal(fsx.committed.length, 0)
	assert.ok(logs.some((l) => l.includes('ALERT') && l.includes('below the isolation floor')))
})

test('R1b (control) the 15 legacy holes below 2811208 are no refusal basis: the follow line starts at 2811208 and walks on to the head', async () => {
	const fsx = makeFs()
	const { store, initial } = await loadV1(fsx, 2145386, [
		{ from: 2800100, to: 2800200 },
		{ from: 2811100, to: 2811207 },
	])
	assert.equal(initial.followPointer, 2811207, 'conversion: F = highest paid end')
	const logs: string[] = []
	const { lines, reads } = buildLines({
		store,
		initial,
		head: () => ({ block: 2811210, hash: hashOf(3) }),
		send: async () => 'accepted',
		logs,
		over: fenceOver(),
	})
	lines.start()
	await until(
		() => lines.view().state.followPointer >= 2811210 && lines.view().state.catchupPointer >= 2145387,
		'follow reaches the head and catch-up reaches 2145387'
	)
	await lines.stop()
	assert.ok(!logs.some((l) => l.includes('REFUSED')), 'no refusal')
	assert.equal(reads.filter((n) => n >= 2811208)[0], 2811208, 'follow starts at 2811208: the highest paid end + 1')
	assert.ok(reads.every((n) => n >= 2811208 || n === 2145387), 'follow reads only from 2811208 (catch-up may read 2145387)')
	assert.equal(lines.view().state.catchupPointer, 2145387, 'catch-up stops at the fence')
})

test('R3 (C2) the catch-up line stops at 2145387: it never reads, prefetches or sends 2145388 and above, while the follow line walks 2811208 on', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const signer = makeSigner()
	const catchupReads: number[] = []
	const followBlocks = new Map<number, BlockBatchInput>([
		[2811208, blockOf(2811208, [wd(1)])],
		[2811209, blockOf(2811209, [wd(3)])],
	])
	const plan = planDeps()
	const catchupBlocks = new Map<number, BlockBatchInput>([
		[2145387, blockOf(2145387, [wd(1)])],
		[2145388, blockOf(2145388, [wd(1)])],
		[2145389, blockOf(2145389, [wd(1)])],
		[2145390, blockOf(2145390, [wd(1)])],
		[2145391, blockOf(2145391, [wd(3)])],
	])
	const overruns: number[] = []
	let stopper: BlockLines | null = null
	const { lines, reads, planned, overflow } = buildLines({
		store,
		initial: v2State(2145386, 2811207),
		head: () => ({ block: 2811209, hash: hashOf(4) }),
		blocks: followBlocks,
		send: signer.send,
		over: fenceOver({
			catchupPorts: {
				readBlock: async (n) => {
					catchupReads.push(n)
					if (n >= CL_ISOLATION_FENCE.firstBlocked) {
						overruns.push(n)
						if (stopper !== null) void stopper.stop()
						return null
					}
					return catchupBlocks.get(n) ?? blockOf(n)
				},
				plan: async (_n, block) => (await planBlockBatches(block, plan)).batches,
				send: signer.send,
			},
		}),
	})
	stopper = lines
	lines.start()
	await until(
		() => (lines.view().state.followPointer >= 2811209 && lines.view().state.catchupPointer >= 2145387) || overruns.length > 0,
		'follow reaches 2811209 and catch-up reaches 2145387, or the fence is overrun'
	)
	await lines.stop()
	assert.deepEqual(overruns, [], 'no catch-up read at or above 2145388')
	assert.equal(overflow.value, false, 'no read-cap overrun')
	assert.deepEqual(catchupReads.filter((n) => n < CL_ISOLATION_FENCE.firstBlocked), [2145387], 'catch-up reads exactly 2145387 below the fence')
	assert.ok(reads.every((n) => n >= 2811208), 'follow never reads below 2811208: ' + reads.join(','))
	assert.equal(lines.view().state.catchupPointer, 2145387, 'catch-up watermark stops at the fence')
	void planned
})

test('R1c (C4) version 1 samples [2811127-2811207] and [2811220-2811240] convert to follow pointer 2811240: the line starts at 2811241, and blocks 2811208-2811219 get zero reads and zero sends', async () => {
	const fsx = makeFs()
	const { store, initial } = await loadV1(fsx, 2145386, [
		{ from: 2811127, to: 2811207 },
		{ from: 2811220, to: 2811240 },
	])
	assert.equal(initial.followPointer, 2811240, 'conversion: F = highest paid end')
	const signer = makeSigner()
	const sentBlocks: number[] = []
	// Every block in the hole carries a withdrawal, so a read or a send there would be visible.
	const blocks = new Map<number, BlockBatchInput>()
	for (let n = 2811208; n <= 2811245; n++) blocks.set(n, blockOf(n, [wd(1)]))
	const logs: string[] = []
	const { reads, lines } = buildLines({
		store,
		initial,
		blocks,
		head: () => ({ block: 2811245, hash: hashOf(9) }),
		send: async (batch, signal) => {
			sentBlocks.push(batch.blockNumber)
			return signer.send(batch, signal)
		},
		logs,
		over: fenceOver(),
	})
	lines.start()
	await until(
		() => lines.view().state.followPointer >= 2811245 && lines.view().state.catchupPointer >= 2145387,
		'follow walks to the head and catch-up reaches 2145387'
	)
	await lines.stop()
	const hole = (n: number): boolean => n >= 2811208 && n <= 2811219
	assert.deepEqual(reads.filter(hole), [], 'zero reads in 2811208-2811219')
	assert.deepEqual(sentBlocks.filter(hole), [], 'zero sends in 2811208-2811219')
	assert.equal(reads.filter((n) => n >= 2811208)[0], 2811241, 'the follow line starts at 2811241')
	assert.ok(!logs.some((l) => l.includes('REFUSED')), 'no refusal')
})

test('R2 (C3) restart after a SENT withdrawal at 2811208: the same key is offered once and answered from the signer record, nothing is paid again, and the follow line is past 2811208', async () => {
	const blocks = new Map<number, BlockBatchInput>([[2811208, blockOf(2811208, [wd(1), wd(3)])]])
	const head = () => ({ block: 2811208, hash: hashOf(3) })
	// The restart starts again from the same initial pointers (catch-up 2145386, follow 2811207, not advanced): the same key must be found paid, not re-signed.
	const seed = v2State(2145386, 2811207)
	const run1 = makeSigner()
	const fs1 = makeFs()
	const first = buildLines({
		store: createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fs1.fsp }),
		initial: seed,
		head,
		blocks,
		send: run1.send,
		over: fenceOver(),
	})
	first.lines.start()
	await until(() => first.lines.view().state.followPointer >= 2811208, 'run one pays 2811208')
	await first.lines.stop()
	const offers1 = [...run1.sig.offers]
	assert.equal(offers1.length, 1, 'run one offers the withdrawal once')

	const run2 = makeSigner()
	const lookups: string[] = []
	const seen = new Map<string, WithdrawSignerStatus>()
	for (const k of offers1) seen.set(k, 'SENT')
	class Counting extends Map<string, WithdrawSignerStatus> {
		override get(k: string): WithdrawSignerStatus | undefined {
			lookups.push(k)
			return super.get(k)
		}
	}
	run2.sig.withdrawStatuses = new Counting([...seen])
	const fs2 = makeFs()
	const second = buildLines({
		store: createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fs2.fsp }),
		initial: seed,
		head,
		blocks,
		send: run2.send,
		over: fenceOver(),
	})
	second.lines.start()
	await settleSteps(300)
	await second.lines.stop()
	assert.deepEqual(run2.sig.offers, offers1, 'the restart offers the same key exactly once')
	assert.ok(lookups.some((k) => offers1.includes(k)), 'the signer record of the same key was read')
	assert.deepEqual(run2.sig.payments, [], 'the SENT withdrawal is not paid again after restart')
	assert.ok(second.lines.view().state.followPointer >= 2811208, 'the follow line is past 2811208 after restart')
})

test('R2b (C3) a restart with a receiving address that changed makes a new key: the new key is a different payment, and no SENT key is reused', async () => {
	const seedA = planDeps()
	const withdrawOf = async (vdr: string) =>
		(await planBlockBatches(blockOf(2811208, [{ index: 1, validatorIndex: 1001, address: vdr, amount: MILLI }]), { ...seedA, vdr })).batches.map((b) => (b.lane === 'withdraw' ? b.key : null)).filter((k): k is string => k !== null)
	const oldKeys = await withdrawOf(VDR)
	const newKeys = await withdrawOf('0x' + '55'.repeat(20))
	assert.ok(oldKeys.length === 1 && newKeys.length === 1)
	assert.notEqual(oldKeys[0], newKeys[0], 'a changed receiving address changes the key, which is recorded, not hidden')
})

// ---------- C3 restart, in one process: two new instances of the lines and the sender, the second started from the first run's state file on disk ----------

test('C3 (stub; new instances in one process, not a whole-process restart) CL restart at 2145387: the fixed-refused key is offered once per run with the same key, the catch-up pointer stays at 2145386, nothing at 2145388 and above is read or offered, and the follow line resumes at the first run\'s follow pointer + 1', async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-restart-'))
	const statePath = path.join(dir, 'state.light.json')
	const blocks = new Map<number, BlockBatchInput>()
	blocks.set(2145387, blockOf(2145387, [wd(1)]))
	for (const n of [2145388, 2145389, 2145390, 2145391, 2811208, 2811209, 2811210, 2811211, 2811212]) blocks.set(n, blockOf(n, [wd(1)]))
	const senderFor = () => {
		const offers: { key: string; block: number }[] = []
		const statuses = new Map<string, WithdrawSignerStatus>()
		const sendDeps: BlockSendDeps = {
			paused: () => null,
			sendSettlement: async () => {
				throw new Error('no settlement in this case')
			},
			withdrawReady: async () => true,
			withdrawFunded: async () => true,
			// The stub signer refuses the fixed key of 2145387 as isolated; every other withdrawal is accepted.
			offerWithdraw: async (batch) => {
				const block = batch.rows[0]!.block
				offers.push({ key: batch.key, block })
				if (block === 2145387) return { kind: 'isolated' }
				statuses.set(batch.key, 'SENT')
				return { kind: 'settled' }
			},
			log: () => {},
		}
		return { offers, send: createBlockSender(sendDeps) }
	}
	const runOnce = (head: { block: number; hash: string }, initial: ClLightState) => {
		const sender = senderFor()
		const built = buildLines({
			store: createLightStateStore({ path: statePath, minBlock: 0 }),
			initial,
			head: () => head,
			blocks,
			send: sender.send,
			over: fenceOver(),
		})
		return { ...built, sender }
	}
	const first = runOnce({ block: 2811210, hash: hashOf(3) }, v2State(2145386, 2811207))
	try {
		first.lines.start()
		try {
			await until(
				() => first.lines.view().state.followPointer >= 2811210 && first.sender.offers.some((o) => o.block === 2145387),
				'run one reaches 2811210 and offers 2145387'
			)
		} catch (e) {
			throw new Error(`${String(e)}; state ${JSON.stringify(first.lines.view().state)}; offers ${JSON.stringify(first.sender.offers)}; reads ${first.reads.slice(0, 30).join(',')}; logs ${first.logs.slice(-8).join(' | ')}`)
		}
		await first.lines.stop()
		const disk1 = parseLightState(JSON.parse(readFileSync(statePath, 'utf8')) as unknown, 0)
		const second = runOnce({ block: 2811212, hash: hashOf(3) }, disk1)
		try {
			second.lines.start()
			await until(
				() => second.lines.view().state.followPointer >= 2811212 && second.sender.offers.some((o) => o.block === 2145387),
				'run two offers 2145387 and reaches 2811212'
			)
			await second.lines.stop()

			const off1 = first.sender.offers.filter((o) => o.block === 2145387)
			const off2 = second.sender.offers.filter((o) => o.block === 2145387)
			assert.equal(off1.length, 1, 'run one POSTs the fixed-refused key once')
			assert.equal(off2.length, 1, 'run two POSTs it once, in its own process')
			assert.equal(off2[0]!.key, off1[0]!.key, 'the same key in both runs')
			assert.equal(disk1.catchupPointer, 2145386, 'the catch-up pointer on disk after run one is 2145386')
			assert.equal(second.lines.view().state.catchupPointer, 2145386, 'the catch-up pointer after run two is still 2145386')
			for (const [label, run] of [['run one', first], ['run two', second]] as const) {
				assert.deepEqual(run.reads.filter((n) => n >= 2145388 && n < 2811208), [], `${label}: no read at 2145388 to 2811207`)
				assert.deepEqual(run.sender.offers.filter((o) => o.block >= 2145388 && o.block < 2811208), [], `${label}: no offer at 2145388 to 2811207`)
			}
			const t1 = disk1.followPointer
			assert.ok(t1 >= 2811210, `run one paid through 2811210, got ${t1}`)
			const follow2 = second.reads.filter((n) => n >= 2811208)
			assert.equal(follow2[0], t1 + 1, 'run two resumes the follow line at the first run\'s follow pointer + 1')
			assert.deepEqual(follow2, Array.from({ length: follow2.length }, (_, i) => t1 + 1 + i), 'run two follow reads are contiguous, no gap')
			assert.deepEqual(second.sender.offers.filter((o) => o.block >= 2811208 && o.block <= t1), [], 'no follow block at or below the follow pointer is offered again')
		} finally {
			await second.lines.stop()
		}
	} finally {
		await first.lines.stop()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('C6 (stub) an isolated withdrawal on the follow line (block 2811209) is offered once and never re-sent; the offer budget is exhausted and the slot released with an ALERT; no receipt; block 2811210 is still read and sent', async () => {
	const ISOLATED = 2811209
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const logs: string[] = []
	const offers = new Map<number, number>()
	const keyByBlock = new Map<number, string>()
	const statuses = new Map<string, WithdrawSignerStatus>()
	const sentBlocks: number[] = []
	const sendDeps: BlockSendDeps = {
		paused: () => null,
		sendSettlement: async () => {
			throw new Error('no settlement in this case')
		},
		withdrawReady: async () => true,
		withdrawFunded: async () => true,
		// The stub signer refuses block 2811209's withdrawal as isolated; every other withdrawal is accepted and reported SENT.
		offerWithdraw: async (batch) => {
			const block = batch.rows[0]!.block
			offers.set(block, (offers.get(block) ?? 0) + 1)
			keyByBlock.set(block, batch.key)
			if (block === ISOLATED) return { kind: 'isolated' }
			statuses.set(batch.key, 'SENT')
			sentBlocks.push(block)
			return { kind: 'settled' }
		},
		log: () => {},
	}
	const { lines, reads } = buildLines({
		store,
		initial: v2State(2145386, 2811207),
		head: () => ({ block: 2811210, hash: hashOf(5) }),
		blocks: new Map<number, BlockBatchInput>([
			[2811208, blockOf(2811208, [wd(1)])],
			[2811209, blockOf(2811209, [wd(3)])],
			[2811210, blockOf(2811210, [wd(5)])],
		]),
		send: createBlockSender(sendDeps),
		logs,
		over: fenceOver(),
	})
	lines.start()
	await until(
		() => lines.view().state.followPointer >= 2811210 && logs.some((l) => l.includes('OFFER_EXHAUSTED') && l.includes(`block=${ISOLATED}`)),
		'block 2811210 is accepted and block 2811209 is given up'
	)
	await lines.stop()
	assert.equal(offers.get(ISOLATED), 1, 'the isolated withdrawal is offered once: never re-sent')
	const isolatedKey = keyByBlock.get(ISOLATED)
	assert.ok(isolatedKey !== undefined, 'block 2811209 was offered')
	assert.equal(statuses.get(isolatedKey), undefined, 'no receipt: the isolated key never reaches SENT')
	assert.ok(logs.some((l) => l.includes('ALERT') && l.includes('OFFER_EXHAUSTED') && l.includes(`block=${ISOLATED}`)), 'ALERT after the offer budget')
	assert.ok(!lines.view().state.inFlight.some((b) => b.line === 'follow' && b.block === ISOLATED), 'the slot is released')
	assert.ok(!sentBlocks.includes(ISOLATED), 'the isolated block has no accepted send')
	assert.ok(sentBlocks.includes(2811210), 'block 2811210 is sent after the isolated block')
	assert.ok(reads.includes(2811210), 'block 2811210 is read')
	assert.equal(lines.uncertain(), false, 'no uncertain state')
})
