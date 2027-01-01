/**
 * Refused and isolated withdrawals across restarts (first written for D010 R5), on light state version 3. The old isolation fence
 * is gone (CL-PERF-03); a paid range stands where a case needs blocks that must not be read again. The real single-block loop,
 * the real batch planner, the real batch sender and the real light state store run on top of an in-memory file system. The
 * signer, the block reads and the judgements are synthetic stubs. No file, chain or network access.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createBlockLines, type BlockLinesDeps } from './clBlockLines.js'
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

/** A version 3 state whose range [2145388, end] is already paid: the catch-up line jumps it. */
function paidState(catchupPointer: number, end: number = 2811207): ClLightState {
	return { version: 3, catchupPointer, followPaidRanges: [[2145388, end]], inFlight: [], updatedAt: STARTED_AT }
}

/** The end of the newest paid range. */
function followEnd(state: ClLightState): number {
	return state.followPaidRanges.at(-1)?.[1] ?? -1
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
		currentHead: async () => opts.head()?.block ?? null,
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

test('R2 (C3) restart after a SENT withdrawal at 2811208: the same key is offered once and answered from the signer record, nothing is paid again, and the follow line is past 2811208', async () => {
	const blocks = new Map<number, BlockBatchInput>([[2811208, blockOf(2811208, [wd(1), wd(3)])]])
	const head = () => ({ block: 2811208, hash: hashOf(3) })
	// The restart starts again from the same initial state (B 2145386, paid to 2811207, not advanced): the same key must be found paid, not re-signed.
	const seed = paidState(2145386)
	const run1 = makeSigner()
	const fs1 = makeFs()
	const first = buildLines({
		store: createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fs1.fsp }),
		initial: seed,
		head,
		blocks,
		send: run1.send,
	})
	first.lines.start()
	await until(() => followEnd(first.lines.view().state) >= 2811208, 'run one pays 2811208')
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
	})
	second.lines.start()
	await settleSteps(300)
	await second.lines.stop()
	assert.deepEqual(run2.sig.offers, offers1, 'the restart offers the same key exactly once')
	assert.ok(lookups.some((k) => offers1.includes(k)), 'the signer record of the same key was read')
	assert.deepEqual(run2.sig.payments, [], 'the SENT withdrawal is not paid again after restart')
	assert.ok(followEnd(second.lines.view().state) >= 2811208, 'the follow line is past 2811208 after restart')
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

test('C3 (stub; new instances in one process, not a whole-process restart) CL restart at 2145387: the fixed-refused key is offered once per run with the same key, B stays at 2145386, nothing in the paid range is read or offered, and the follow line of run two starts at its own A, right after the first run\'s range', async () => {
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
	const runOnce = (A: number, head: { block: number; hash: string }, initial: ClLightState) => {
		const sender = senderFor()
		const built = buildLines({
			store: createLightStateStore({ path: statePath, minBlock: 0 }),
			initial,
			head: () => head,
			blocks,
			send: sender.send,
			over: { currentHead: async () => A },
		})
		return { ...built, sender }
	}
	const first = runOnce(2811208, { block: 2811210, hash: hashOf(3) }, paidState(2145386))
	try {
		first.lines.start()
		try {
			await until(
				() => followEnd(first.lines.view().state) >= 2811210 && first.sender.offers.some((o) => o.block === 2145387),
				'run one reaches 2811210 and offers 2145387'
			)
		} catch (e) {
			throw new Error(`${String(e)}; state ${JSON.stringify(first.lines.view().state)}; offers ${JSON.stringify(first.sender.offers)}; reads ${first.reads.slice(0, 30).join(',')}; logs ${first.logs.slice(-8).join(' | ')}`)
		}
		await first.lines.stop()
		const disk1 = parseLightState(JSON.parse(readFileSync(statePath, 'utf8')) as unknown, 0)
		const second = runOnce(2811211, { block: 2811212, hash: hashOf(3) }, disk1)
		try {
			second.lines.start()
			await until(
				() => followEnd(second.lines.view().state) >= 2811212 && second.sender.offers.some((o) => o.block === 2145387),
				'run two offers 2145387 and reaches 2811212'
			)
			await second.lines.stop()

			const off1 = first.sender.offers.filter((o) => o.block === 2145387)
			const off2 = second.sender.offers.filter((o) => o.block === 2145387)
			assert.equal(off1.length, 1, 'run one POSTs the fixed-refused key once')
			assert.equal(off2.length, 1, 'run two POSTs it once, in its own process')
			assert.equal(off2[0]!.key, off1[0]!.key, 'the same key in both runs')
			assert.equal(disk1.catchupPointer, 2145386, 'B on disk after run one is 2145386')
			assert.equal(second.lines.view().state.catchupPointer, 2145386, 'B after run two is still 2145386')
			for (const [label, run] of [['run one', first], ['run two', second]] as const) {
				assert.deepEqual(run.reads.filter((n) => n >= 2145388 && n < 2811208), [], `${label}: no read at 2145388 to 2811207`)
				assert.deepEqual(run.sender.offers.filter((o) => o.block >= 2145388 && o.block < 2811208), [], `${label}: no offer at 2145388 to 2811207`)
			}
			const t1 = followEnd(disk1)
			assert.ok(t1 >= 2811210, `run one paid through 2811210, got ${t1}`)
			const follow2 = second.reads.filter((n) => n >= 2811208)
			assert.equal(follow2[0], t1 + 1, 'run two starts the follow line at A, one past the first run\'s range')
			assert.deepEqual(follow2, Array.from({ length: follow2.length }, (_, i) => t1 + 1 + i), 'run two follow reads are contiguous, no gap')
			assert.deepEqual(second.sender.offers.filter((o) => o.block >= 2811208 && o.block <= t1), [], 'no block of the first run\'s range is offered again')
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
		initial: paidState(2145386),
		head: () => ({ block: 2811210, hash: hashOf(5) }),
		blocks: new Map<number, BlockBatchInput>([
			[2811208, blockOf(2811208, [wd(1)])],
			[2811209, blockOf(2811209, [wd(3)])],
			[2811210, blockOf(2811210, [wd(5)])],
		]),
		send: createBlockSender(sendDeps),
		logs,
		over: { currentHead: async () => 2811208 },
	})
	lines.start()
	await until(
		() => followEnd(lines.view().state) >= 2811210 && logs.some((l) => l.includes('OFFER_EXHAUSTED') && l.includes(`block=${ISOLATED}`)),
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
