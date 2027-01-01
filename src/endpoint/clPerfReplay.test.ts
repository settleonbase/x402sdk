/**
 * CL-PERF-01 offline checks V3, V6, V7 and V8 (D010 section 4). The real two-line orchestration (clBlockLines.ts), the real
 * single-block loop, the real batch planner, the real batch sender and the real light state store run on top of an in-memory
 * file system. The signer is a local fake that keeps a payment ledger keyed by idempotency key: a key is paid once no matter how
 * often it arrives. The block reads and judgements are synthetic. No file, chain or network access, and no clock beyond setImmediate.
 * Amounts, addresses and block contents are synthetic values; the block numbers are the dispatch's.
 */
import assert from 'node:assert/strict'
import nodeTest from 'node:test'
import { fork, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBlockLines, type BlockLines, type BlockLinesDeps } from './clBlockLines.js'
import { createLightStateStore, type ClLightState, type ClMarkedBlock, type LightStateFs } from './clLightState.js'
import { planBlockBatches, type BlockBatch, type BlockBatchDeps, type BlockBatchInput, type BlockRow, type BlockWithdrawalInput, type RowJudgement } from './clBlockBatches.js'
import { createBlockSender, type BlockSendDeps, type WithdrawSignerStatus } from './clBlockSend.js'
import type { ClJobPayment } from './vdrPayoutSigner.js'
import type { BlockLinePause, BlockSendVerdict } from './clBlockLoop.js'

/** In the forked child for V4 only the child routine runs, so test registrations are no-ops there. */
const IS_V4_CHILD = process.env.CL_PERF_V4_CHILD === '1'
const test: typeof nodeTest = IS_V4_CHILD ? ((() => undefined) as unknown as typeof nodeTest) : nodeTest

const ONE_MS = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve))
const VDR = '0x' + '11'.repeat(20)
const POOL = '0x' + '22'.repeat(20)
/** The pool address of a changed payee in V5: a withdrawal row's recipient is the pool, so this changes the batch key. */
const POOL_CHANGED = '0x' + '66'.repeat(20)
const PROJ = '0x' + '33'.repeat(20)
const BENEFICIARY = '0x' + '44'.repeat(20)
const KEY_ARRAY = 'synthetic-key-array'
const CHAIN = 224422
const MILLI = '1000000'
const STARTED_AT = '2026-12-18T00:00:00.000Z'
const LIGHT_PATH = '/virtual/cl/state.light.json'
/** A of the runs that start the follow line on its own; everything below it from 2145387 is a paid range there. */
const FLOOR = 2_811_208

function hashOf(n: number): string {
	return '0x' + n.toString(16).padStart(2, '0').repeat(32)
}

/** B, and the range [B, paidTo] when paidTo is above it: the catch-up line jumps that range. */
function initialState(catchupPointer: number, paidTo: number = catchupPointer, inFlight: ClMarkedBlock[] = []): ClLightState {
	const followPaidRanges: [number, number][] = paidTo > catchupPointer ? [[catchupPointer, paidTo]] : []
	return { version: 3, catchupPointer, followPaidRanges, inFlight, updatedAt: STARTED_AT }
}

/** The end of the newest paid range, B when there is none. */
function followEnd(state: ClLightState): number {
	return state.followPaidRanges.at(-1)?.[1] ?? state.catchupPointer
}

/** Even index: settlement for that guardian. Odd index: pool withdrawal. */
function wd(index: number, address: string = VDR): BlockWithdrawalInput {
	return { index, validatorIndex: 1000 + index, address, amount: MILLI }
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
function makeFs() {
	const files = new Map<string, string>()
	const tmpBodies = new Map<string, string>()
	const committed: string[] = []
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
	return committed.map((text) => JSON.parse(text) as ClLightState)
}

/** The reward payee used by the planner. A test changes it to model a changed payee between two reads. */
let rewardPayee = BENEFICIARY
let poolAddress = POOL

function planDeps(): BlockBatchDeps {
	return {
		vdr: VDR,
		keyArray: KEY_ARRAY,
		chainId: CHAIN,
		poolAddress,
		projectWalletAddress: PROJ,
		judge: async (rows) =>
			rows.map((r): RowJudgement => (r.withdrawalIndex % 2 === 0 ? { kind: 'settlement', guardianId: BigInt(r.validatorIndex) } : { kind: 'withdraw', lane: 'pool' })),
		beneficiaries: async (ids) => ids.map(() => rewardPayee),
		excluded: () => false,
	}
}

/**
 * The payment ledger of the local signer fake. A key is paid at most once. `loseFirst` keys: the signer receives and pays the
 * first request, but the reply is lost (the sender sees a throw). `late` keys: the first request is delayed; it is delivered only
 * when the test calls `deliverLate`, after the retry.
 */
class SignerFake {
	readonly paid = new Map<string, number>()
	readonly received: string[] = []
	readonly statuses = new Map<string, WithdrawSignerStatus>()
	readonly loseFirst = new Set<string>()
	readonly late = new Map<string, () => void>()
	private readonly seen = new Set<string>()

	private pay(key: string): void {
		this.received.push(key)
		if (!this.seen.has(key)) {
			this.seen.add(key)
			this.paid.set(key, 1)
		}
	}

	async settle(payment: ClJobPayment): Promise<void> {
		const key = payment.idempotencyKey
		if (this.loseFirst.has(key)) {
			this.loseFirst.delete(key)
			this.pay(key)
			throw new Error('synthetic: reply lost after the signer accepted')
		}
		if (this.late.has(key) === false && this.lateArmed.has(key)) {
			this.lateArmed.delete(key)
			this.late.set(key, () => this.pay(key))
			throw new Error('synthetic: request timed out before the signer received it')
		}
		this.pay(key)
	}

	readonly lateArmed = new Set<string>()

	deliverLate(key: string): void {
		const f = this.late.get(key)
		if (f) {
			f()
			this.late.delete(key)
		}
	}

	async offer(batch: { key: string }): Promise<'accepted' | 'not_accepted'> {
		const lost = this.loseFirst.has(batch.key)
		this.loseFirst.delete(batch.key)
		this.pay(batch.key)
		this.statuses.set(batch.key, 'SENT')
		return lost ? 'not_accepted' : 'accepted'
	}

	async status(key: string): Promise<WithdrawSignerStatus> {
		return this.statuses.get(key) ?? 'UNKNOWN'
	}

	/** Each key paid this many times: the paid map records at most one, so this is the number of distinct receipts that were not no-ops. */
	paidCount(key: string): number {
		return this.paid.get(key) ?? 0
	}
}

/** The real sender bound to the fake signer. */
function realSender(fake: SignerFake) {
	const deps: BlockSendDeps = {
		paused: () => null,
		// A settlement resolves to SETTLED when the fake signer accepted it; a lost reply throws, as the real sender sees it.
		sendSettlement: async (payment) => {
			await fake.settle(payment)
			return { kind: 'settled' }
		},
		withdrawReady: async () => true,
		withdrawFunded: async () => true,
		offerWithdraw: async (batch) => (await fake.offer(batch as unknown as { key: string })) === 'accepted' ? { kind: 'settled' } : { kind: 'refused', reason: 'synthetic' },
		log: () => {},
	}
	return createBlockSender(deps)
}

const fastSleep = async (_ms: number, signal: AbortSignal): Promise<void> => {
	if (signal.aborted) return
	await ONE_MS()
}

/** Builds the two lines with a block table, a finalized head, and the given send and exhaustion hooks. */
function buildLines(opts: {
	store: ReturnType<typeof createLightStateStore>
	initial: ClLightState
	head: () => { block: number; hash: string } | null
	blocks?: Map<number, BlockBatchInput>
	send: (batch: BlockBatch, signal: AbortSignal) => Promise<BlockSendVerdict>
	pausedBy?: () => BlockLinePause
	logs?: string[]
	over?: Partial<BlockLinesDeps<BlockBatchInput>>
	/** A for this run; the finalized head's block when not given. */
	A?: number
}): { lines: BlockLines; reads: number[]; logs: string[] } {
	const reads: number[] = []
	const logs = opts.logs ?? []
	const pdeps = planDeps()
	const deps: BlockLinesDeps<BlockBatchInput> = {
		store: opts.store,
		initial: opts.initial,
		currentHead: async () => opts.A ?? opts.head()?.block ?? null,
		finalizedHead: async () => opts.head(),
		readBlock: async (n) => {
			reads.push(n)
			return opts.blocks?.get(n) ?? blockOf(n)
		},
		plan: async (_n, block) => (await planBlockBatches(block, pdeps)).batches,
		send: opts.send,
		pausedBy: opts.pausedBy ?? (() => null),
		sleep: fastSleep,
		log: (line) => logs.push(line),
		...opts.over,
	}
	return { lines: createBlockLines(deps), reads, logs }
}

/** The batch key of a block as the planner gives it (settlement: payment key; withdraw: batch key). */
function keyOf(batch: BlockBatch): string {
	return batch.lane === 'settlement' ? batch.payment.idempotencyKey : batch.key
}

// ---------------------------------------------------------------------------------------------------------------------
// V3 out of order: block 2811210 is accepted first and is written at once; 2811208 and 2811209 arrive later and never move
// the pointer back or are offered again.
test('V3 out of order: 2811210 is written the moment it is accepted; 2811208 and 2811209 arriving later never move the pointer back and are offered once', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const fake = new SignerFake()
	const sender = realSender(fake)
	const offered: number[] = []
	const heldRelease = new Map<number, () => void>()
	const heldGate = new Map<number, Promise<void>>()
	for (const n of [2811208, 2811209]) {
		heldGate.set(n, new Promise<void>((resolve) => heldRelease.set(n, resolve)))
	}
	const blocks = new Map<number, BlockBatchInput>()
	for (const n of [2811208, 2811209, 2811210, 2811211, 2811212]) blocks.set(n, blockOf(n, [wd(2 * (n - 2811200) + 1)]))
	const { lines, reads } = buildLines({ A: FLOOR, 
		store,
		initial: initialState(2145387, 2811207),
		head: () => ({ block: 2811210, hash: hashOf(2811210) }),
		blocks,
		over: { maxFollowBlocks: 4 },
		send: async (batch, signal) => {
			offered.push(batch.blockNumber)
			const gate = heldGate.get(batch.blockNumber)
			if (gate) await gate
			return sender(batch, signal)
		},
	})
	lines.start()
	// The head is 2811210, so 2811210 is the highest accepted block. 2811208 and 2811209 are still held when the pointer is checked.
	await until(() => followEnd(lines.view().state) === 2811210, 'E reaches 2811210 while 2811208 and 2811209 are held')
	const beforeRelease = committedStates(fsx.committed)
	const lastBeforeRelease = beforeRelease[beforeRelease.length - 1]
	assert.ok(lastBeforeRelease, 'a state was committed before the release')
	assert.equal(followEnd(lastBeforeRelease!), 2811210, 'the committed file pointer is 2811210 while 2811208 and 2811209 are held')
	// Release the held blocks: no backward write, and no second offer of 2811208 or 2811209.
	heldRelease.get(2811208)!()
	heldRelease.get(2811209)!()
	await settleSteps(200)
	await lines.stop()
	const states = committedStates(fsx.committed)
	for (const st of states) assert.equal(st.catchupPointer, 2145387, 'the catch-up pointer stays at 2145387: no block is taken by catch-up')
	assert.ok(reads.every((n) => n >= FLOOR), 'every block read is on the follow line (>= 2811208)')
	for (let i = 1; i < states.length; i++) {
		assert.ok(followEnd(states[i]!) >= followEnd(states[i - 1]!), `E moved backwards at write ${i}`)
		assert.ok(states[i]!.catchupPointer >= states[i - 1]!.catchupPointer, `B moved backwards at write ${i}`)
	}
	const count = (n: number) => offered.filter((x) => x === n).length
	assert.equal(count(2811208), 1, '2811208 offered once')
	assert.equal(count(2811209), 1, '2811209 offered once')
	assert.equal(count(2811210), 1, '2811210 offered once')
	assert.equal(followEnd(lines.view().state), 2811210, 'E stays at 2811210 after the release: no backward move')
	assert.ok(FLOOR <= 2811208)
})

// ---------------------------------------------------------------------------------------------------------------------
// V6 late and lost replies, settlement lane: the signer receives and pays the first request, the reply is lost, the same key is
// sent again; one payment. A request that arrives late, after the retry, is a no-op.
test('V6 settlement, lost reply: the first request is received and paid, the reply is lost, the retry with the same key is a no-op: one payment', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const fake = new SignerFake()
	const sender = realSender(fake)
	const blocks = new Map<number, BlockBatchInput>([[2811208, blockOf(2811208, [wd(2)])]])
	const attempts: string[] = []
	const { lines } = buildLines({ A: FLOOR, 
		store,
		initial: initialState(2145387, 2811207),
		head: () => ({ block: 2811208, hash: hashOf(2811208) }),
		blocks,
		send: async (batch, signal) => {
			attempts.push(keyOf(batch))
			if (attempts.length === 1) fake.loseFirst.add(keyOf(batch))
			return sender(batch, signal)
		},
	})
	lines.start()
	await until(() => followEnd(lines.view().state) === 2811208, 'E reaches 2811208')
	await lines.stop()
	assert.equal(attempts.length, 2, 'the first send and one retry')
	assert.equal(attempts[0], attempts[1], 'the retry carries the same key')
	assert.equal(fake.paidCount(attempts[0]!), 1, 'paid once')
})

test('V6 settlement, late request: the first request is delayed past the retry; when it finally arrives it changes nothing: one payment', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const fake = new SignerFake()
	const sender = realSender(fake)
	const blocks = new Map<number, BlockBatchInput>([[2811208, blockOf(2811208, [wd(2)])]])
	const attempts: string[] = []
	const { lines } = buildLines({ A: FLOOR, 
		store,
		initial: initialState(2145387, 2811207),
		head: () => ({ block: 2811208, hash: hashOf(2811208) }),
		blocks,
		send: async (batch, signal) => {
			const key = keyOf(batch)
			attempts.push(key)
			if (attempts.length === 1) fake.lateArmed.add(key)
			return sender(batch, signal)
		},
	})
	lines.start()
	await until(() => followEnd(lines.view().state) === 2811208, 'E reaches 2811208')
	await lines.stop()
	const key = attempts[0]!
	assert.equal(fake.paidCount(key), 1, 'paid once by the retry')
	fake.deliverLate(key)
	assert.equal(fake.paidCount(key), 1, 'the late request changed nothing')
})

test('V6 withdraw, lost answer: the offer is received and paid, the answer is lost, the same key is offered again and the signer pays nothing more: received twice, paid once', async () => {
	const fsx = makeFs()
	const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const fake = new SignerFake()
	const sender = realSender(fake)
	const blocks = new Map<number, BlockBatchInput>([[2811208, blockOf(2811208, [wd(1)])]])
	const keys: string[] = []
	const { lines } = buildLines({ A: FLOOR, 
		store,
		initial: initialState(2145387, 2811207),
		head: () => ({ block: 2811208, hash: hashOf(2811208) }),
		blocks,
		send: async (batch, signal) => {
			keys.push(keyOf(batch))
			if (keys.length === 1) fake.loseFirst.add(keyOf(batch))
			return sender(batch, signal)
		},
	})
	lines.start()
	await until(() => followEnd(lines.view().state) === 2811208, 'E reaches 2811208')
	await lines.stop()
	const key = keys[0]!
	assert.equal(fake.received.filter((k) => k === key).length, 2, 'the signer received the key twice: the lost answer, then the same key again')
	assert.equal(fake.paidCount(key), 1, 'paid once')
})

// ---------------------------------------------------------------------------------------------------------------------
// V7 duplicate key: a batch whose key was accepted is offered again through the real sender with the same key. The signer
// receives it again and pays nothing more. Cross-business row overlap is covered by the O1/O2 tests in clBlockLines.test.ts.
test('V7 duplicate key: the same accepted batch sent again is received again and paid once', async () => {
	const fake = new SignerFake()
	const sender = realSender(fake)
	const plan = await planBlockBatches(blockOf(2811208, [wd(1, VDR)]), planDeps())
	const batch = plan.batches[0]!
	const key = keyOf(batch)
	const ac = new AbortController()
	assert.equal(await sender(batch, ac.signal), 'accepted', 'first send accepted')
	assert.equal(await sender(batch, ac.signal), 'accepted', 'second send with the same key is accepted')
	assert.equal(fake.received.filter((k) => k === key).length, 2, 'the signer received the key twice')
	assert.equal(fake.paidCount(key), 1, 'paid once')
})

// ---------------------------------------------------------------------------------------------------------------------
// V8 over the limit does not block: every slot of the line holds an unknown outcome; the blocks are given up, the slots are
// released, and new blocks are taken and accepted. The pointer moves only with accepted blocks; the ALERT lines carry no full key.
for (const slots of [3, 4] as const) {
	test(`V8 ${slots} slots all unknown: each block is given up after its counted offers, the slots are released, later blocks are taken, and the pointer moves only with real receipts`, async () => {
		const fsx = makeFs()
		const store = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
		const logs: string[] = []
		const failing = new Set<number>()
		for (let n = 1001; n < 1001 + slots; n++) failing.add(n)
		const blocks = new Map<number, BlockBatchInput>()
		for (let n = 1001; n <= 1000 + slots + 3; n++) blocks.set(n, blockOf(n, [wd(2 * (n - 1000) + 1)]))
		const fullKeys: string[] = []
		const { lines } = buildLines({ 
			store,
			initial: initialState(1000),
			head: () => ({ block: 1000 + slots + 3, hash: hashOf(1000 + slots + 3) }),
			blocks,
			logs,
			over: {
				maxFollowBlocks: slots,
				maxCatchupBlocks: 1,
				maxOffers: 2,
			} as Partial<BlockLinesDeps<BlockBatchInput>>,
			send: async (batch) => {
				if (failing.has(batch.blockNumber)) {
					fullKeys.push(keyOf(batch))
					return 'unknown'
				}
				return 'accepted'
			},
		})
		lines.start()
		await until(() => logs.filter((l) => l.includes('OFFER_EXHAUSTED')).length >= slots, `all ${slots} unknown blocks given up`)
		await until(() => followEnd(lines.view().state) === 1000 + slots + 3, 'later blocks accepted and E reaches the highest')
		await lines.stop()
		// An unknown block never moves a pointer: no committed pointer equals an unknown block number.
		for (const st of committedStates(fsx.committed)) {
			for (const n of failing) assert.notEqual(followEnd(st), n, `E was moved to the unknown block ${n}`)
		}
		assert.equal(logs.filter((l) => l.includes('OFFER_EXHAUSTED')).length, slots, 'one ALERT per unknown block')
		for (const line of logs.filter((l) => l.includes('ALERT'))) {
			for (const k of fullKeys) assert.equal(line.includes(k), false, 'an ALERT line carries a full key')
		}
	})
}

// ---------------------------------------------------------------------------------------------------------------------
// V5 same business, changed key: phase 1 offers block 2811208 with key K1; both offers come back unknown, so the block is given
// up and its marks stay in the state file (K1's result is not known). Phase 2 restarts the lines from the saved state; the block
// is read again and its payee (pool address) has changed, so the key is K2. K2 must be refused before any send, with one ALERT and no full key.
test('V5 withdraw, changed key: a restart that re-plans an in-flight block with a changed key is refused before any send, with one ALERT', async () => {
	poolAddress = POOL
	const fsx = makeFs()
	const blocks = new Map<number, BlockBatchInput>([[2811208, blockOf(2811208, [wd(1, VDR)])]])
	const sentKeys: string[] = []
	const logs: string[] = []
	// Phase 1
	const store1 = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	let k1Offers = 0
	const phase1 = buildLines({ A: FLOOR, 
		store: store1,
		initial: initialState(2145387, 2811207),
		head: () => ({ block: 2811208, hash: hashOf(2811208) }),
		blocks,
		logs,
		over: { maxFollowBlocks: 1, maxCatchupBlocks: 1, maxOffers: 2 } as Partial<BlockLinesDeps<BlockBatchInput>>,
		send: async (batch) => {
			sentKeys.push(keyOf(batch))
			k1Offers += 1
			return 'unknown'
		},
	})
	phase1.lines.start()
	await until(() => logs.some((l) => l.includes('OFFER_EXHAUSTED')), 'K1 given up')
	await phase1.lines.stop()
	assert.equal(k1Offers, 2, 'K1 offered its counted attempts')
	const saved = await store1.load()
	assert.ok(saved, 'state file exists')
	assert.equal(saved!.inFlight.length, 1, 'the given-up block is still marked')
	// Phase 2: restart from the saved state; the payee has changed. The withdrawal row's recipient is the pool address, which the
	// batch key encodes, so the same block re-plans to K2 with the same event keys.
	poolAddress = POOL_CHANGED
	const k1 = sentKeys[0]!
	const sentBefore = sentKeys.length
	const store2 = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const phase2 = buildLines({ A: FLOOR, 
		store: store2,
		initial: saved!,
		head: () => ({ block: 2811208, hash: hashOf(2811208) }),
		blocks,
		logs,
		over: { maxFollowBlocks: 1, maxCatchupBlocks: 1, maxOffers: 2 } as Partial<BlockLinesDeps<BlockBatchInput>>,
		send: async (batch) => {
			sentKeys.push(keyOf(batch))
			return 'unknown'
		},
	})
	phase2.lines.start()
	await until(() => logs.some((l) => l.includes('ROW_OWNED_BY_OTHER_KEY')), 'K2 refused by ownership')
	await phase2.lines.stop()
	assert.equal(sentKeys.length, sentBefore, 'nothing sent in phase 2: K2 was refused before the first send, and K1 was not re-sent')
	assert.ok(sentKeys.every((k) => k === k1), 'only K1 was ever sent')
	const alerts = logs.filter((l) => l.includes('ALERT') && l.includes('ROW_OWNED_BY_OTHER_KEY'))
	assert.equal(alerts.length, 1, 'one ALERT')
	assert.ok(alerts[0]!.includes('整批零发送'), 'the ALERT says the whole block sent nothing')
	assert.equal(alerts[0]!.includes(k1), false, 'the full key is not in the ALERT')
})

test('V5 settlement, changed payee: a restart that re-plans an in-flight settlement block with a changed reward payee is refused before any send, with one ALERT', async () => {
	poolAddress = POOL
	const fsx = makeFs()
	const blocks = new Map<number, BlockBatchInput>([[2811208, blockOf(2811208, [wd(2, VDR)])]])
	const sentKeys: string[] = []
	const logs: string[] = []
	rewardPayee = BENEFICIARY
	const store1 = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const phase1 = buildLines({ A: FLOOR, 
		store: store1,
		initial: initialState(2145387, 2811207),
		head: () => ({ block: 2811208, hash: hashOf(2811208) }),
		blocks,
		logs,
		over: { maxFollowBlocks: 1, maxCatchupBlocks: 1, maxOffers: 2 } as Partial<BlockLinesDeps<BlockBatchInput>>,
		send: async (batch) => {
			sentKeys.push(keyOf(batch))
			return 'unknown'
		},
	})
	phase1.lines.start()
	await until(() => logs.some((l) => l.includes('OFFER_EXHAUSTED')), 'K1 given up')
	await phase1.lines.stop()
	const saved = await store1.load()
	assert.equal(saved!.inFlight.length, 1, 'the given-up settlement block is still marked')
	const k1 = sentKeys[0]!
	assert.ok(k1, 'K1 was sent')
	const sentBefore = sentKeys.length
	rewardPayee = '0x' + '55'.repeat(20)
	const store2 = createLightStateStore({ path: LIGHT_PATH, minBlock: 0, fsp: fsx.fsp })
	const phase2 = buildLines({ A: FLOOR, 
		store: store2,
		initial: saved!,
		head: () => ({ block: 2811208, hash: hashOf(2811208) }),
		blocks,
		logs,
		over: { maxFollowBlocks: 1, maxCatchupBlocks: 1, maxOffers: 2 } as Partial<BlockLinesDeps<BlockBatchInput>>,
		send: async (batch) => {
			sentKeys.push(keyOf(batch))
			return 'unknown'
		},
	})
	phase2.lines.start()
	await until(() => logs.some((l) => l.includes('ROW_OWNED_BY_OTHER_KEY')), 'changed payee refused by ownership')
	await phase2.lines.stop()
	rewardPayee = BENEFICIARY
	assert.equal(sentKeys.length, sentBefore, 'nothing sent in phase 2')
	assert.equal(logs.filter((l) => l.includes('ALERT') && l.includes('ROW_OWNED_BY_OTHER_KEY')).length, 1, 'one ALERT')
})

// ---------------------------------------------------------------------------------------------------------------------
// V4 restart after SIGKILL. Run 1 (a forked child running the real lines on the real file system): blocks up to 2811210 are
// accepted and persisted; 2811211 and 2811212 are marked, sent, and not acked (the parent receives and pays them, then does
// not reply). The parent SIGKILLs the child once the state file shows E=2811210 with both blocks marked. Run 2 restarts from
// the saved file with A = the head: 2811211 and 2811212 are resent with the same keys; the parent acks them; the child finishes
// with nothing in flight, E=2811212 and B=2811211. (The catch-up line jumps the paid ranges and takes 2811211; the follow line
// owns the head block 2811212.)
// The parent's ledger pays each key once and counts every receipt.
const V4_BLOCKS = [2811208, 2811209, 2811210, 2811211, 2811212] as const
const V4_HEAD = 2811212

function v4Blocks(): Map<number, BlockBatchInput> {
	const m = new Map<number, BlockBatchInput>()
	for (const n of V4_BLOCKS) m.set(n, blockOf(n, [wd(2 * (n - 2811200) + 1)]))
	return m
}

type V4Msg = { type: 'offer'; id: number; block: number; key: string } | { type: 'written'; b: number; f: number }

async function v4Child(): Promise<void> {
	const dir = process.env.CL_PERF_V4_DIR
	if (!dir) throw new Error('CL_PERF_V4_DIR missing')
	const store = createLightStateStore({ path: join(dir, 'state.light.json'), minBlock: 0 })
	const realWrite = store.write
	let lines: BlockLines | null = null
	store.write = async (state: ClLightState): Promise<void> => {
		await realWrite(state)
		process.send?.({ type: 'written', b: state.catchupPointer, f: followEnd(state) } satisfies V4Msg)
		// Done when nothing is in flight, F is at the head, and B has reached the block below it (the follow line owns the head block).
		if (state.inFlight.length === 0 && followEnd(state) === V4_HEAD && state.catchupPointer === 2811211 && lines) {
			void lines.stop().then(() => process.exit(0))
		}
	}
	const loaded = await store.load()
	const initial = loaded ?? initialState(2145387, 2811207)
	const pending = new Map<number, (v: BlockSendVerdict) => void>()
	let seq = 0
	process.on('message', (m: { type: string; id: number; verdict: BlockSendVerdict }) => {
		if (m.type === 'reply') {
			pending.get(m.id)?.(m.verdict)
			pending.delete(m.id)
		}
	})
	// Run one starts at 2811208; a restart reads the head again.
	const built = buildLines({ A: loaded ? V4_HEAD : FLOOR,
		store,
		initial,
		head: () => ({ block: V4_HEAD, hash: hashOf(V4_HEAD) }),
		blocks: v4Blocks(),
		over: { maxFollowBlocks: 4, maxCatchupBlocks: 1 } as Partial<BlockLinesDeps<BlockBatchInput>>,
		send: (batch, signal) =>
			new Promise<BlockSendVerdict>((resolve) => {
				const id = ++seq
				pending.set(id, resolve)
				signal.addEventListener('abort', () => {
					pending.delete(id)
					resolve('not_accepted')
				}, { once: true })
				process.send?.({ type: 'offer', id, block: batch.blockNumber, key: keyOf(batch) } satisfies V4Msg)
			}),
	})
	lines = built.lines
	built.lines.start()
}

function v4Fork(dir: string, onMsg: (m: V4Msg, reply: (id: number, verdict: BlockSendVerdict) => void) => void): ChildProcess {
	const child = fork(__filename, [], {
		env: { ...process.env, CL_PERF_V4_CHILD: '1', CL_PERF_V4_DIR: dir },
		stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
	})
	child.on('message', (m: V4Msg) => onMsg(m, (id, verdict) => child.send({ id, verdict, type: 'reply' })))
	return child
}

test('V4 restart after SIGKILL: 2811211 and 2811212 are resent with the same keys, each key paid once, E reaches 2811212', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-perf-v4-'))
	try {
		const ledger = new Map<string, number>()
		let payments = 0
		const pay = (key: string): void => {
			if (!ledger.has(key)) {
				ledger.set(key, 1)
				payments += 1
			}
		}
		const received: { run: 1 | 2; block: number; key: string }[] = []
		// Run 1
		let killed = false
		let b1Written = false
		const held: { id: number; block: number }[] = []
		const run1 = v4Fork(dir, (m, reply) => {
			if (m.type === 'written') {
				if (m.f === 2811210) b1Written = true
			} else {
				received.push({ run: 1, block: m.block, key: m.key })
				pay(m.key)
				if (m.block <= 2811210) reply(m.id, 'accepted')
				else held.push({ id: m.id, block: m.block })
			}
			if (!killed && b1Written && held.some((h) => h.block === 2811211) && held.some((h) => h.block === 2811212)) {
				killed = true
				run1.kill('SIGKILL')
			}
		})
		const exit1 = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
			run1.once('exit', (code, signal) => resolve({ code, signal }))
		)
		assert.equal(exit1.signal, 'SIGKILL', 'run 1 was killed with SIGKILL')
		const saved = JSON.parse(readFileSync(join(dir, 'state.light.json'), 'utf8')) as ClLightState
		assert.equal(saved.catchupPointer, 2145387, 'the catch-up pointer in the file is 2145387')
		assert.equal(followEnd(saved), 2811210, 'the file shows E=2811210 (2811210 persisted)')
		const savedBlocks = saved.inFlight.map((b) => b.block).sort((a, b) => a - b)
		assert.deepEqual(savedBlocks, [2811211, 2811212], 'both unacked blocks are marked in the file')
		const run1Keys = new Map(received.filter((r) => r.run === 1).map((r) => [r.block, r.key]))
		// Run 2
		let b2 = 0
		const bSeen2 = new Set<number>()
		let f2 = 0
		const child2 = v4Fork(dir, (m, reply) => {
			if (m.type === 'written') {
				b2 = Math.max(b2, m.b)
				bSeen2.add(m.b)
				f2 = Math.max(f2, m.f)
			} else {
				received.push({ run: 2, block: m.block, key: m.key })
				pay(m.key)
				reply(m.id, 'accepted')
			}
		})
		const exit2 = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
			child2.once('exit', (code, signal) => resolve({ code, signal }))
		)
		assert.equal(exit2.code, 0, 'run 2 finished cleanly')
		assert.equal(b2, 2811211, 'B reaches 2811211 in run 2')
		assert.deepEqual([...bSeen2].filter((b) => b !== 2145387 && b !== 2811211), [], 'B moved only over the paid ranges to 2811211')
		assert.equal(f2, V4_HEAD, 'F reached 2811212')
		const run2 = received.filter((r) => r.run === 2)
		for (const b of [2811211, 2811212]) {
			const k2 = run2.find((r) => r.block === b)?.key
			assert.ok(k2, `block ${b} resent in run 2`)
			assert.equal(k2, run1Keys.get(b), `block ${b} resent with the same key`)
		}
		const distinct = new Set(received.map((r) => r.key))
		assert.equal(payments, distinct.size, 'one payment per distinct key')
		for (const k of distinct) assert.equal(ledger.get(k), 1, 'each key paid once')
		const resent = received.length - distinct.size
		assert.equal(resent, 2, 'exactly the two unacked receipts were received twice')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

if (IS_V4_CHILD) {
	void v4Child().catch((e: unknown) => {
		process.stderr.write(`v4 child: ${(e as Error).message}\n`)
		process.exit(1)
	})
}
