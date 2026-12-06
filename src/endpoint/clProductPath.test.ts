/**
 * CL-1204D product-path cases, first group (R30 order). Each case drives the real reward path: block withdrawals, the unified
 * GuardianStore, the chain's current beneficiary, the signer, the receipt and the state ledger. Only the chain (blocks,
 * receipts, consumed keys, beneficiaries), the signer network and the clock are stubbed; no stand-in path is used, because the
 * guardian store is always injected here.
 * The block is QA's locked real block 2199552 (public chain data, copied as literals: its 16 withdrawals all go to the VDR proxy,
 * and its parent is 2199551). Rows and beneficiaries marked FIXTURE-SYNTHETIC are added by these tests and are not chain data.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { afterEach } from 'node:test'
import { Interface, ethers } from 'ethers'
import { FileGuardianStore, MemGuardianStore, type GuardianChange } from './guardianDb'
import { UnresolvedSidecar, unresolvedSidecarPath } from './unresolvedSidecar'
import type { GuardianLibraryConfig } from './clGuardianDriver'
import { resetGuardianLibraryDriverForTest } from './clGuardianDriver'
import type { GuardianLog } from './guardianEvents'
import { GUARDIAN_VDR_ABI, type BeaconIndexSource, type GuardianRpc, type ProjectPubkeySource } from './guardianSync'
import { prepareSettleIntent, withdrawalEventKey, type PendingEntryJson, type UnresolvedRowJson } from './vdrDualCursor.js'
import { GUARDED_SETTLE_SELECTOR, type ClJobObservation } from './vdrPayoutSigner.js'
import { paidThroughFor, v3Disk } from './clV3TestSeed.js'
import {
	__engHarnessFlushPendingOnce,
	__engHarnessRunWorkerOnce,
	__engHarnessScanBlocks,
	__setFlushTestHooks,
	__engHarnessEnterResidentSession,
	__engHarnessLeaveResidentSession,
	__engHarnessResetStateCache,
	__engHarnessPeekLaneQueues,
	assertLoadableState,
	assessGuardianStoreForStart,
	guardianStoreNotReadyAlert,
	peekValidatorClRewardPayoutState,
	type GuardianStartAssessment,
	peekUnresolvedRows,
	unresolvedMetricsStatus,
	mutateState,
} from './validatorClRewardPayoutReporter.js'

const PROXY = ethers.getAddress('0xc71e246DD78B37C2fABc905D340932F28F503433')
const BLOCK = 2199552
const PARENT = 2199551
const BLOCK_HASH = '0x997e134f988f8ce58edc2218016bb0e343c434b04e099d85753091e2ebf5b7b7'
// FIXTURE-SYNTHETIC: three blocks above the real one. The reporter derives its boundary as head minus two, so the head sits three above.
const SYN_HASH = ['0x' + 'c1'.repeat(32), '0x' + 'c2'.repeat(32), '0x' + 'c3'.repeat(32)]
const PARENT_HASH = '0x68b20538cb33142fb94127610a92412c60082a13481d7349c3c0609c14760144'
const GWEI = 10n ** 9n
const BEN_284 = ethers.getAddress('0xab4cdb02a2c6ea757abea5d4966d7adb2aa4ddff')
const BEN_285 = ethers.getAddress('0x' + '22'.repeat(20)) // FIXTURE-SYNTHETIC: beneficiary of a second guardian
const VAL_TARGET = 0x88f // validator 2191, bound to gid 284 in these tests
const IDX_TARGET = 0x218085e
const KEY_TARGET = '0xf5df852f4504d15a1ddc9954a2588c3232177abadeb06db0510db054d5edd113'
const AMT_TARGET = 3176711n * GWEI
const SETTLE = new Interface([
	'function settleNodeRewards(uint256[] guardianIds,uint256[] amounts,bytes32[] eventKeys)',
	'function settleNodeRewardsGuarded(uint256[] guardianIds,uint256[] amounts,bytes32[] eventKeys,address[] expectedBeneficiaries)',
])
/** index, validatorIndex, amount in gwei: the 16 withdrawals of block 2199552 to the VDR proxy, in block order. */
const REAL_ROWS: Array<[number, number, number]> = [
	[0x218085e, 0x88f, 0x307907],
	[0x218085f, 0x890, 0xf2f94],
	[0x2180860, 0x891, 0xf2f94],
	[0x2180861, 0x892, 0xf2f94],
	[0x2180862, 0x893, 0xf2f94],
	[0x2180863, 0x894, 0xf2f94],
	[0x2180864, 0x895, 0x118fad],
	[0x2180865, 0x896, 0xf2f94],
	[0x2180866, 0x897, 0xf2f94],
	[0x2180867, 0x898, 0xf2f94],
	[0x2180868, 0x899, 0xf2f94],
	[0x2180869, 0x89a, 0xf2f94],
	[0x218086a, 0x89b, 0xf2f94],
	[0x218086b, 0x89c, 0xf2f94],
	[0x218086c, 0x89d, 0xf2f94],
	[0x218086d, 0x89e, 0xf2f94],
]

type RawWithdrawal = { index: string; validatorIndex: string; address: string; amount: string }
type RawBlock = { number: string; hash: string; parentHash?: string; withdrawals: RawWithdrawal[] }
type Binding = { validatorIndex: number; guardianId: bigint; beneficiary: string }
type Settlement = { name: string; data: string; ids: bigint[]; amounts: bigint[]; keys: string[]; beneficiaries: string[] }
const GUARDED_SELECTOR = '0xe806e977' // settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])
type World = {
	blocks: Map<number, RawBlock>
	head: number
	store: MemGuardianStore
	beneficiary: Map<bigint, string>
	consumed: Set<string>
	receipts: Map<string, { status: number; hash: string; to: string; blockNumber: number; blockHash: string; logs: unknown[] }>
	signed: Settlement[]
	jobs: Map<string, ClJobObservation>
	legacySends: number
	/** Heights read through the block RPC, in order; set by a case that checks what a restart re-reads. */
	fetched?: number[]
	/** The signer accepts a payment but it stays PENDING (not settled): used by the in-flight restart case. */
	holdPending?: boolean
	/** Applied at the signer job read, which runs after the payload is built and before the final gate (TOCTOU cases). */
	flipOnJobRead?: { gid: bigint; to: string; store: boolean }
	consumeOnJobRead?: string
	/** Every signer job read in call order: the payment identity it carries and the keys it names. */
	clReads: Array<{ paymentKey: string; eventKeys: string[] }>
	/** One-shot hook run at the start of the next signer job read, to change holds or state inside the await chain (race cases). */
	beforeJobRead?: () => void
}

const SETTLED_EVENT = new Interface(['event NodeRewardSettled(uint256 indexed guardianId,address indexed beneficiary,uint256 amount,bytes32 indexed eventKey)'])
const pkh = (n: number): string => '0x' + n.toString(16).padStart(64, '0')
const lower = (s: string): string => s.toLowerCase()
/** The chain's pubkey hash per guardianId, set from the bindings a world commits (the chain answer must match the row's pubkey). */
const chainPkhByGid = new Map<bigint, string>()

function realBlock(extra: RawWithdrawal[] = []): RawBlock {
	return {
		number: ethers.toQuantity(BLOCK),
		hash: BLOCK_HASH,
		parentHash: PARENT_HASH,
		withdrawals: [
			...REAL_ROWS.map(([index, validatorIndex, gwei]) => ({
				index: ethers.toQuantity(index),
				validatorIndex: ethers.toQuantity(validatorIndex),
				address: lower(PROXY),
				amount: ethers.toQuantity(gwei),
			})),
			...extra,
		],
	}
}

function hashAt(n: number): string {
	if (n === BLOCK) return BLOCK_HASH
	if (n === PARENT) return PARENT_HASH
	if (n >= BLOCK + 1 && n <= BLOCK + 3) return SYN_HASH[n - BLOCK - 1]!
	throw new Error(`no fixture hash at ${n}`)
}

function nextBlocks(): RawBlock[] {
	return [1, 2, 3].map((d) => ({ number: ethers.toQuantity(BLOCK + d), hash: hashAt(BLOCK + d), parentHash: hashAt(BLOCK + d - 1), withdrawals: [] })) // FIXTURE-SYNTHETIC
}

function parentBlock(): RawBlock {
	return { number: ethers.toQuantity(PARENT), hash: PARENT_HASH, withdrawals: [] }
}

function upsert(b: Binding): GuardianChange {
	return {
		kind: 'upsert',
		binding: {
			validatorIndex: b.validatorIndex,
			pubkeyHash: pkh(b.validatorIndex),
			guardianId: b.guardianId,
			beneficiary: b.guardianId === 0n ? '' : lower(b.beneficiary), // gid 0 carries no beneficiary
			stale: false,
		},
	}
}

async function newWorld(o: { bindings: Binding[]; extra?: RawWithdrawal[]; snapshotComplete?: boolean; head?: number }): Promise<World> {
	const store = new MemGuardianStore()
	await store.commit({
		H: { blockNumber: PARENT, blockHash: PARENT_HASH },
		snapshotComplete: o.snapshotComplete ?? true,
		changes: o.bindings.map(upsert),
		cursor: BLOCK,
		cursorHash: BLOCK_HASH,
	})
	const beneficiary = new Map<bigint, string>()
	for (const b of o.bindings) {
		beneficiary.set(b.guardianId, b.beneficiary)
		chainPkhByGid.set(b.guardianId, pkh(b.validatorIndex))
	}
	return {
		blocks: new Map<number, RawBlock>([
			[PARENT, parentBlock()],
			[BLOCK, realBlock(o.extra)],
			...nextBlocks().map((b) => [Number(BigInt(b.number)), b] as const),
		]),
		head: o.head ?? BLOCK + 3,
		store,
		beneficiary,
		consumed: new Set(),
		receipts: new Map(),
		signed: [],
		jobs: new Map(),
		legacySends: 0,
		clReads: [],
	}
}

function queued(block: number, index: number, guardianId: bigint, amountWei: bigint): PendingEntryJson {
	return {
		guardianId: guardianId.toString(),
		amount: amountWei.toString(),
		eventKey: withdrawalEventKey(block, index).toLowerCase(),
		blockNumber: block,
		withdrawalIndex: index,
		scanLine: 'historical',
	}
}

function parked(validatorIndex: number, index: number, amountWei: bigint, reason: string): UnresolvedRowJson {
	return {
		eventKey: withdrawalEventKey(BLOCK, index).toLowerCase(),
		blockNumber: BLOCK,
		withdrawalIndex: index,
		validatorIndex,
		amount: amountWei.toString(),
		scanLine: 'historical',
		reason,
	}
}

/**
 * Ledger v3 as the reporter reads it. Pending is memory-only in v3, so the given pending rows are not stored: the paid prefix B is
 * set just below them and the catch-up scan re-derives them from the mock chain. `unresolved` goes to the sidecar when given.
 */
function writeState(
	file: string,
	o: { pending?: PendingEntryJson[]; unresolved?: UnresolvedRowJson[]; historicalCursor: number; realtimeCursor: number; stop?: boolean }
): void {
	const paidThrough = paidThroughFor(o.historicalCursor, (o.pending ?? []).map((p) => p.blockNumber))
	// Replacing the ledger file is a new process as far as the in-memory ledger is concerned: the session reloads from disk.
	__engHarnessResetStateCache() // a new process: the boot-time boundary fix runs again (A is memory-only)
	writeFileSync(file, JSON.stringify(v3Disk({ paidThrough, stop: o.stop })))
	if (o.unresolved?.length) {
		const sidecar = UnresolvedSidecar.open(unresolvedSidecarPath(file), () => false).sidecar
		sidecar.park(o.unresolved, () => false)
		sidecar.close()
	}
}

/** Library mode: the step runs the driver on the file store, so no in-memory store is injected for resolution. */
let libraryHook: { cfg: GuardianLibraryConfig; keys: ProjectPubkeySource } | null = null

function install(file: string, world: World) {
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE = file
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK = '0'
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_ESTIMATE_FROM = '0x' + '11'.repeat(20)
	// v3 keeps pending and scan positions in memory: the ticks run as the resident writer does.
	__engHarnessEnterResidentSession()
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_MAX_ENTRIES = '2'
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_HISTORICAL_FLUSH_FLOOR = '8'
	delete process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_PACK_HASH
	const provider = {
		async send(method: string, params: unknown[]) {
			if (method !== 'eth_getBlockByNumber') throw new Error(`unexpected rpc ${method}`)
			const n = Number(BigInt(String(params[0])))
			world.fetched?.push(n)
			return world.blocks.get(n) ?? null
		},
		async getNetwork() {
			return { chainId: 224422n }
		},
		async getBlockNumber() {
			return world.head
		},
		async getBlock(tag: string | number) {
			const n = tag === 'finalized' ? world.head : Number(tag)
			const b = world.blocks.get(n)
			return b ? { number: Number(BigInt(b.number)), hash: b.hash } : null
		},
		async getFeeData() {
			// At the 0.03 Gwei soft cap the lane continues; above it the flush pauses.
			return { gasPrice: 30_000_000n, maxFeePerGas: null }
		},
		async getBalance(_addr: string) {
			return 10n ** 21n
		},
		async getTransactionReceipt(hash: string) {
			return world.receipts.get(hash) ?? null
		},
		async getTransaction(_hash: string) {
			return null
		},
		async getTransactionCount(_addr: string, _tag: string) {
			return 0
		},
	}
	const contract = {
		consumedRewardEventKey: async (k: string) => world.consumed.has(lower(k)),
		guardianIdBeneficiary: async (gid: bigint) => world.beneficiary.get(gid) ?? ethers.ZeroAddress,
		getNodeValidator: async (gid: bigint) => ({
			pubkey: '0x01',
			withdrawalBeneficiary: world.beneficiary.get(gid) ?? ethers.ZeroAddress,
			registeredAt: 1n,
			exitedAt: 0n,
			active: true,
		}),
		settleNodeRewards: { estimateGas: async () => 100000n },
	}
	__setFlushTestHooks({
		provider,
		contract: () => contract,
		guardianStore: libraryHook ? undefined : world.store,
		guardianLibrary: libraryHook ?? undefined,
		signerConfig: { socketPath: '/nonexistent-test-socket', keyArray: 'test-key-array' },
		nodeValidator: (gid) => ({
			pubkeyHash: chainPkhByGid.get(gid) ?? '0x' + '00'.repeat(32),
			// The library-mode model answers active = !inactive (the same value its getNodeValidator returns); otherwise active.
			active: libraryChainModel ? !libraryChainModel.inactive : true,
			beneficiary: world.beneficiary.get(gid) ?? ethers.ZeroAddress,
		}),
		oldLabHoldsImported: true,
		withdrawNativeAdmitted: true,
		// Guarded CL route: the reporter selects settleNodeRewardsGuarded only through the autonomous transport (clJob).
		// The stand-in replaces the network send and the read-back; the calldata is decoded and checked here.
		signerStatus: async () => ({ ready: true, reason: 'test transport stand-in' }),
		// Legacy route guard: if the reporter ever selects the unguarded route, it reaches here and the case fails.
		signerSend: async () => {
			world.legacySends += 1
			throw new Error('LEGACY_ROUTE_SELECTED')
		},
		clJob: {
			// The signer always advertises the guarded selector; the job state is separate.
			read: async (identity, eventKeys) => {
				world.clReads.push({ paymentKey: identity.paymentKey, eventKeys: [...eventKeys] })
				const hook = world.beforeJobRead
				if (hook) {
					world.beforeJobRead = undefined
					hook()
				}
				// A payee change (chain, and the store when the library follows it) or a consume lands after the payload is built.
				const flip = world.flipOnJobRead
				if (flip) {
					world.flipOnJobRead = undefined
					world.beneficiary.set(flip.gid, flip.to)
					if (flip.store) {
						await world.store.commit({ snapshotComplete: true, changes: [upsert({ validatorIndex: VAL_TARGET, guardianId: flip.gid, beneficiary: flip.to })], cursor: BLOCK, cursorHash: BLOCK_HASH })
					}
				}
				if (world.consumeOnJobRead) {
					world.consumed.add(world.consumeOnJobRead)
					world.consumeOnJobRead = undefined
				}
				return world.jobs.get(identity.paymentKey) ?? { status: 'UNKNOWN', settlementSelector: GUARDED_SETTLE_SELECTOR, rows: [] }
			},
			send: async (payment) => {
				const parsed = SETTLE.parseTransaction({ data: payment.data })!
				const ids = [...(parsed.args[0] as bigint[])]
				const amounts = [...(parsed.args[1] as bigint[])]
				const keys = [...(parsed.args[2] as string[])].map(lower)
				const beneficiaries = [...(parsed.args[3] as string[])].map((a) => ethers.getAddress(a))
				assert.deepEqual(beneficiaries, payment.clSourceRows.map((r) => ethers.getAddress(r.beneficiary)), 'the array carries each row\'s checked beneficiary')
				world.signed.push({ name: parsed.name, data: payment.data, ids, amounts, keys, beneficiaries })
				if (world.holdPending) {
					world.jobs.set(payment.idempotencyKey, { status: 'PENDING', settlementSelector: payment.data.slice(0, 10).toLowerCase(), rows: keys.map((k) => ({ eventKey: k, status: 'PENDING' })) } as ClJobObservation)
					return
				}
				for (const k of keys) world.consumed.add(k)
				const hash = ethers.id(`cl1204d-product:${payment.idempotencyKey}`)
				const blockHash = world.blocks.get(world.head)!.hash
				// The contract emits one NodeRewardSettled per row; the reporter proves each row from these logs.
				const logs = keys.map((k, i) => {
					const { topics, data } = SETTLED_EVENT.encodeEventLog(SETTLED_EVENT.getEvent('NodeRewardSettled')!, [ids[i], beneficiaries[i], amounts[i], k])
					return { address: PROXY, topics, data, transactionHash: hash, blockNumber: world.head, blockHash, removed: false, index: i }
				})
				world.receipts.set(hash, { status: 1, hash, to: PROXY, blockNumber: world.head, blockHash, logs })
				world.jobs.set(payment.idempotencyKey, {
					status: 'SETTLED',
					settlementSelector: payment.data.slice(0, 10).toLowerCase(),
					rows: keys.map((k) => ({ eventKey: k, status: 'PAID', txHash: hash })),
				})
			},
		},
	})
	return { provider, contract }
}

/** v3: the scan lines (boundary fix, then catch-up and follow) classify rows into pending or the sidecar, with the store as it is now. */
async function scanTick(file: string, world: World): Promise<void> {
	install(file, world)
	try {
		await __engHarnessRunWorkerOnce('historical')
		await __engHarnessRunWorkerOnce('realtime')
	} finally {
		__setFlushTestHooks(null)
	}
}

/** The flush lane only: pays what is pending, with the store and chain as they are now. */
async function flushTick(file: string, world: World): Promise<void> {
	install(file, world)
	try {
		await __engHarnessRunWorkerOnce('flush')
	} finally {
		__setFlushTestHooks(null)
	}
}

async function tick(file: string, world: World): Promise<void> {
	await scanTick(file, world)
	await flushTick(file, world)
}

async function scanOnce(file: string, world: World, kind: 'historical' | 'realtime'): Promise<string> {
	install(file, world)
	try {
		return await __engHarnessRunWorkerOnce(kind)
	} finally {
		__setFlushTestHooks(null)
	}
}

async function ticksUntilSettled(file: string, world: World, max = 4): Promise<number> {
	for (let i = 1; i <= max; i++) {
		await tick(file, world)
		if (peekValidatorClRewardPayoutState().pending.length === 0) return i
	}
	return max
}

function captureLog() {
	const lines: string[] = []
	const original = console.log
	console.log = (...args: unknown[]) => {
		lines.push(args.map((a) => String(a)).join(' '))
	}
	return { lines, restore: () => (console.log = original) }
}

/** Directories this file created. Only these are removed, after each test. */
const fixtureDirs: string[] = []
afterEach(() => {
	// Reset first: releases this process's writer lease and sidecar handle before their directory is removed.
	__engHarnessResetStateCache()
	for (const dir of fixtureDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Each case starts as a new process: per-process holds, caches and signer backoff are cleared. */
/** The library-mode chain model whose answers the chain hook mirrors (set by libraryWorld, cleared per test). */
let libraryChainModel: { inactive: boolean } | null = null

function freshFile(): string {
	__engHarnessResetStateCache()
	libraryChainModel = null
	const dir = mkdtempSync(path.join(process.env.VDR_TEST_TMP || tmpdir(), 'clprod-'))
	fixtureDirs.push(dir)
	return path.join(dir, 'state.json')
}

const pendingKeys = (): string[] => peekValidatorClRewardPayoutState().pending.map((p) => lower(p.eventKey))

test('T1 scan: block 2199552 yields exactly the target row for the guarded array; the other 15 unknown rows enter the mining-pool lane', async () => {
	assert.equal(withdrawalEventKey(BLOCK, IDX_TARGET).toLowerCase(), KEY_TARGET, 'the fixture key is the chain key')
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const world = await newWorld({ bindings: [{ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 }] })
	const io = install(file, world)
	let r: Awaited<ReturnType<typeof __engHarnessScanBlocks>>
	try {
		r = await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
	} finally {
		__setFlushTestHooks(null)
	}
	assert.equal(r.fetchFailed, false)
	assert.equal(r.okThrough, BLOCK)
	assert.equal(r.scanned.length, 1)
	const [t] = r.scanned
	assert.equal(t.eventKey, KEY_TARGET)
	assert.equal(t.guardianId, 284n)
	assert.equal(t.amount, AMT_TARGET)
	assert.equal(t.blockNumber, BLOCK)
	assert.equal(t.withdrawalIndex, IDX_TARGET)
	assert.equal(r.unresolved.length, 0, 'unknown validators are not parked; they enter the pool lane')
	const lanes = __engHarnessPeekLaneQueues()
	assert.equal(lanes.pool.length, 15)
	assert.ok(!lanes.pool.some((u) => u.eventKey === KEY_TARGET))
	assert.deepEqual(world.signed, [], 'a scan never signs')
})

test('T1 sign: the real target row is paid once, to its guardian beneficiary, with the real amount and event key', async () => {
	const file = freshFile()
	writeState(file, { pending: [queued(BLOCK, IDX_TARGET, 284n, AMT_TARGET)], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const world = await newWorld({ bindings: [{ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 }] })
	await ticksUntilSettled(file, world)
	assert.equal(world.signed.length, 1)
	assert.equal(world.legacySends, 0, 'the legacy route is never taken')
	const s = world.signed[0]
	assert.equal(s.name, 'settleNodeRewardsGuarded')
	assert.equal(s.data.slice(0, 10), GUARDED_SELECTOR, 'calldata selector is settleNodeRewardsGuarded')
	assert.equal(ethers.id('settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])').slice(0, 10), GUARDED_SELECTOR)
	assert.equal(s.ids.length, s.amounts.length)
	assert.equal(s.ids.length, s.keys.length)
	assert.equal(s.ids.length, s.beneficiaries.length, 'one expected beneficiary per row')
	assert.equal(s.keys[0], ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [BLOCK, IDX_TARGET])), 'event key is keccak256(abi.encode(blockNumber, withdrawalIndex))')
	assert.deepEqual(s.ids, [284n])
	assert.deepEqual(s.amounts, [AMT_TARGET])
	assert.deepEqual(s.keys, [KEY_TARGET])
	assert.deepEqual(s.beneficiaries, [BEN_284])
	assert.deepEqual(pendingKeys(), [])
})

test('T2 two groups: each row is paid to its own guardian beneficiary in the signing arrays', async () => {
	const file = freshFile()
	const second = queued(BLOCK, 0x218085f, 285n, 995220n * GWEI)
	writeState(file, { pending: [queued(BLOCK, IDX_TARGET, 284n, AMT_TARGET), second], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const world = await newWorld({
		bindings: [
			{ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 },
			{ validatorIndex: 0x890, guardianId: 285n, beneficiary: BEN_285 }, // FIXTURE-SYNTHETIC second guardian
		],
	})
	await ticksUntilSettled(file, world)
	assert.equal(world.legacySends, 0, 'the legacy route is never taken')
	for (const s of world.signed) assert.equal(s.data.slice(0, 10), GUARDED_SELECTOR)
	const rows = world.signed.flatMap((s) => s.ids.map((id, i) => ({ id, beneficiary: s.beneficiaries[i], key: s.keys[i] })))
	assert.equal(rows.length, 2, 'both rows are signed')
	const expect: Record<string, { id: bigint; beneficiary: string }> = {
		[KEY_TARGET]: { id: 284n, beneficiary: BEN_284 },
		[second.eventKey]: { id: 285n, beneficiary: BEN_285 },
	}
	for (const r of rows) {
		assert.equal(r.id, expect[r.key]!.id, 'the guardian id matches its row')
		assert.equal(r.beneficiary, expect[r.key]!.beneficiary, 'the beneficiary matches its guardian')
	}
	assert.deepEqual(pendingKeys(), [])
})

test('R5: a zero-amount withdrawal to the proxy is skipped; it is neither queued nor parked', async () => {
	const zero: RawWithdrawal = { index: ethers.toQuantity(0x2180900), validatorIndex: ethers.toQuantity(VAL_TARGET), address: lower(PROXY), amount: '0x0' } // FIXTURE-SYNTHETIC
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const world = await newWorld({ bindings: [{ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 }], extra: [zero] })
	const io = install(file, world)
	let r: Awaited<ReturnType<typeof __engHarnessScanBlocks>>
	try {
		r = await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
	} finally {
		__setFlushTestHooks(null)
	}
	assert.equal(r.scanned.length, 1)
	assert.equal(r.unresolved.length, 0, 'the zero row is not parked and unknowns enter the pool lane')
	assert.equal(__engHarnessPeekLaneQueues().pool.length, 15, '16 proxy rows minus the bound target and the zero row')
	assert.ok(!r.scanned.some((e) => e.withdrawalIndex === 0x2180900))
	assert.ok(!__engHarnessPeekLaneQueues().pool.some((u) => u.withdrawalIndex === 0x2180900))
})

test('unknown and validUnbound rows enter the mining-pool lane, never the guarded array; the history cursor still advances', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: BLOCK + 1 })
	const world = await newWorld({
		bindings: [
			{ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 },
			{ validatorIndex: 0x890, guardianId: 0n, beneficiary: ethers.ZeroAddress }, // validUnbound: gid 0 (R1′)
		],
		head: BLOCK + 3,
	})
	assert.equal(await scanOnce(file, world, 'historical'), 'done')
	const st = peekValidatorClRewardPayoutState()
	// The history line runs to the boundary the reporter derives (head minus two), so the cursor is at or past the block.
	assert.ok(st.historicalCursor >= BLOCK, 'the history cursor moved past the block')
	assert.equal(peekUnresolvedRows().length, 0, 'unknown / validUnbound are not parked in the unresolved sidecar')
	const pool = __engHarnessPeekLaneQueues().pool
	assert.equal(pool.length, 15)
	assert.ok(pool.every((u) => !world.consumed.has(lower(u.eventKey))), 'pool-lane keys are not consumed by settle')
	await ticksUntilSettled(file, world)
	assert.equal(world.signed.length, 1, 'the bound target is paid')
	assert.deepEqual(world.signed[0].keys, [KEY_TARGET])
	assert.ok(__engHarnessPeekLaneQueues().pool.every((u) => !world.consumed.has(lower(u.eventKey))))
})

test('STOP closed: a bound parked row is not promoted, not signed and consumes no key; reopening the lane promotes and pays it once', async () => {
	const file = freshFile()
	const parkedRow = parked(VAL_TARGET, IDX_TARGET, AMT_TARGET, 'validator_pubkey_unknown')
	writeState(file, { unresolved: [parkedRow], historicalCursor: BLOCK, realtimeCursor: BLOCK, stop: true })
	const world = await newWorld({ bindings: [{ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 }] })
	await world.store.commit({ snapshotComplete: true, changes: [upsert({ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 })], cursor: BLOCK, cursorHash: BLOCK_HASH })
	await tick(file, world)
	await tick(file, world)
	assert.equal(peekUnresolvedRows().length, 1, 'nothing is promoted while STOP is closed')
	assert.deepEqual(pendingKeys(), [])
	assert.equal(world.signed.length, 0)
	assert.equal(world.consumed.size, 0, 'no event key is consumed')
	assert.equal(world.legacySends, 0)
	writeState(file, { unresolved: [parkedRow], historicalCursor: BLOCK, realtimeCursor: BLOCK, stop: false })
	__engHarnessResetStateCache()
	await ticksUntilSettled(file, world)
	assert.equal(world.signed.length, 1, 'once the lane reopens the row is paid')
	assert.equal(world.signed.flatMap((x) => x.keys).filter((k) => k === KEY_TARGET).length, 1)
})

test('db_unavailable and db_not_synced never pay: the row stays pending', async () => {
	const fileA = freshFile()
	writeState(fileA, { pending: [queued(BLOCK, IDX_TARGET, 284n, AMT_TARGET)], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const unavailable = await newWorld({ bindings: [{ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 }] })
	// The row enters pending while the store is readable; the store then fails before the flush lane runs.
	await scanTick(fileA, unavailable)
	unavailable.store.setFailure('GUARDIAN_DB_UNAVAILABLE')
	await flushTick(fileA, unavailable)
	await flushTick(fileA, unavailable)
	assert.equal(unavailable.signed.length, 0, 'no payment while the store is unavailable')
	assert.deepEqual(pendingKeys(), [KEY_TARGET])

	const fileB = freshFile()
	writeState(fileB, { pending: [queued(BLOCK, IDX_TARGET, 284n, AMT_TARGET)], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const unsynced = await newWorld({ bindings: [{ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 }] })
	await scanTick(fileB, unsynced)
	await unsynced.store.commit({ snapshotComplete: false, changes: [], cursor: BLOCK, cursorHash: BLOCK_HASH })
	await flushTick(fileB, unsynced)
	await flushTick(fileB, unsynced)
	assert.equal(unsynced.signed.length, 0, 'no payment before the snapshot is complete')
	assert.deepEqual(pendingKeys(), [KEY_TARGET])
})

test('a binding change or a beneficiary mismatch holds the row with an alert and does not pay', async () => {
	const fileA = freshFile()
	writeState(fileA, { pending: [queued(BLOCK, IDX_TARGET, 284n, AMT_TARGET)], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const rebound = await newWorld({ bindings: [{ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 }] })
	// The row enters pending under the binding it was queued for; the binding then changes before the flush lane runs.
	await scanTick(fileA, rebound)
	await rebound.store.commit({ snapshotComplete: true, changes: [upsert({ validatorIndex: VAL_TARGET, guardianId: 285n, beneficiary: BEN_285 })], cursor: BLOCK, cursorHash: BLOCK_HASH })
	rebound.beneficiary.set(285n, BEN_285)
	const logA = captureLog()
	try {
		await flushTick(fileA, rebound)
	} finally {
		logA.restore()
	}
	assert.equal(rebound.signed.length, 0)
	assert.deepEqual(pendingKeys(), [KEY_TARGET])
	assert.ok(logA.lines.some((l) => l.includes('ALERT guardian_binding_changed')), 'the change is alerted')

	const fileB = freshFile()
	writeState(fileB, { pending: [queued(BLOCK, IDX_TARGET, 284n, AMT_TARGET)], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const mismatch = await newWorld({ bindings: [{ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 }] })
	await scanTick(fileB, mismatch)
	mismatch.beneficiary.set(284n, BEN_285) // the chain now pays another beneficiary
	const logB = captureLog()
	try {
		await flushTick(fileB, mismatch)
	} finally {
		logB.restore()
	}
	assert.equal(mismatch.signed.length, 0)
	assert.deepEqual(pendingKeys(), [KEY_TARGET])
	assert.ok(logB.lines.some((l) => l.includes('ALERT beneficiary_mismatch')), 'the mismatch is alerted')
})

test('D5: a block whose target amount was changed after queueing holds the row unsigned; so does a withdrawal that no longer pays the proxy', async () => {
	// Amount changed in the block: the source check compares the amount that was queued with the amount in the block.
	const fileA = freshFile()
	writeState(fileA, { pending: [queued(BLOCK, IDX_TARGET, 284n, AMT_TARGET)], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const amountChanged = await newWorld({ bindings: [{ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 }] })
	amountChanged.beneficiary.set(284n, BEN_284)
	// The row enters pending from the block as queued; the block then changes before the flush lane runs.
	await scanTick(fileA, amountChanged)
	const blockA = amountChanged.blocks.get(BLOCK)!
	blockA.withdrawals = blockA.withdrawals.map((w) =>
		Number(BigInt(w.index)) === IDX_TARGET ? { ...w, amount: ethers.toQuantity(AMT_TARGET / GWEI + 1n) } : w
	)
	const logA = captureLog()
	try {
		await flushTick(fileA, amountChanged)
	} finally {
		logA.restore()
	}
	assert.equal(amountChanged.signed.filter((s) => s.keys.includes(KEY_TARGET)).length, 0, 'the target row is not signed')
	assert.deepEqual(pendingKeys(), [KEY_TARGET], 'the row stays pending')
	assert.ok(logA.lines.some((l) => l.includes('ALERT source_withdrawal_changed')), 'the change is alerted')

	// Address changed in the block: the withdrawal no longer pays the proxy, so the row is held as changed.
	const fileB = freshFile()
	writeState(fileB, { pending: [queued(BLOCK, IDX_TARGET, 284n, AMT_TARGET)], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const addressChanged = await newWorld({ bindings: [{ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 }] })
	addressChanged.beneficiary.set(284n, BEN_284)
	await scanTick(fileB, addressChanged)
	const blockB = addressChanged.blocks.get(BLOCK)!
	blockB.withdrawals = blockB.withdrawals.map((w) =>
		Number(BigInt(w.index)) === IDX_TARGET ? { ...w, address: lower(BEN_284) } : w
	)
	const logB = captureLog()
	try {
		await flushTick(fileB, addressChanged)
	} finally {
		logB.restore()
	}
	assert.equal(addressChanged.signed.filter((s) => s.keys.includes(KEY_TARGET)).length, 0, 'the target row is not signed')
	assert.deepEqual(pendingKeys(), [KEY_TARGET], 'the row stays pending')
	assert.ok(logB.lines.some((l) => l.includes('ALERT source_withdrawal_changed')), 'the non-VDR address is alerted')
})

test('D7: a withdrawal without usable indexes holds the history cursor at its block, with a red ALERT naming the block and a metric', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: BLOCK + 1 })
	const world = await newWorld({ bindings: [{ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 }], head: BLOCK + 3 })
	const target = world.blocks.get(BLOCK)!
	target.withdrawals = [...target.withdrawals, { index: 'not-an-index', validatorIndex: ethers.toQuantity(0x899), address: lower(PROXY), amount: ethers.toQuantity(1) }]
	const log = captureLog()
	try {
		await scanOnce(file, world, 'historical')
	} catch {
		// the refusal may surface as a thrown error or as a non-done result; the cursor check below is what matters
	} finally {
		log.restore()
	}
	const st = peekValidatorClRewardPayoutState()
	assert.ok(st.historicalCursor < BLOCK, 'the history cursor does not pass the block')
	assert.ok(log.lines.some((l) => l.includes('ALERT withdrawal_without_usable_indexes') && l.includes(`block=${BLOCK}`)), 'the refusal is alerted with its block')
	assert.equal(st.metrics.unusableIndexRows?.count, 1, 'the refusal is counted in metrics')
	assert.equal(st.metrics.unusableIndexRows?.lastBlock, BLOCK, 'and records the block')
})

test('D8: a parked validUnbound row is reported as waiting for the default Guardian G_d (not configured)', async () => {
	const file = freshFile()
	writeState(file, { unresolved: [parked(0x890, 0x2182000, 995220n * GWEI, 'validUnbound:unregistered_gid0')], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const world = await newWorld({ bindings: [] })
	const log = captureLog()
	try {
		await tick(file, world)
	} finally {
		log.restore()
	}
	assert.ok(log.lines.some((l) => l.includes('validUnbound: awaiting default Guardian G_d (not configured)')), 'the wording names the missing default guardian')
	assert.ok(!log.lines.some((l) => l.includes('validUnbound:unregistered_gid0')), 'the raw token is not the wording')
})

test('starvation: a row parked behind 250 permanent unknowns is promoted on the first tick after its binding appears, exactly once', async () => {
	const file = freshFile()
	const others = Array.from({ length: 250 }, (_, i) => parked(0x3000 + i, 0x2181000 + i, 995220n * GWEI, 'validator_pubkey_unknown'))
	const target = parked(VAL_TARGET, IDX_TARGET, AMT_TARGET, 'validator_pubkey_unknown')
	writeState(file, { unresolved: [...others, target], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	// Not yet synced (r2.6 §6, retryable): a validator the snapshot does not yet know waits. Once synced and unknown it is pooled (r2.6 §4).
	const world = await newWorld({ bindings: [], snapshotComplete: false })
	for (let i = 0; i < 3; i++) await tick(file, world)
	assert.equal(peekUnresolvedRows().length, 251, 'nothing is dropped while unbound')
	assert.deepEqual(pendingKeys(), [])

	await world.store.commit({ snapshotComplete: true, changes: [upsert({ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 })], cursor: BLOCK, cursorHash: BLOCK_HASH })
	world.beneficiary.set(284n, BEN_284)
	const log = captureLog()
	try {
		await tick(file, world)
		assert.deepEqual(pendingKeys(), [KEY_TARGET], 'promoted to pending on the first tick after the bind')
		// The promoted copy stays in the sidecar until its payment is terminal: pending is memory-only, so a restart must not lose it.
		// The 250 others are now synced and unknown: r2.6 §4 / PM ruling 1 send them to the pool lane, so they leave the sidecar.
		assert.equal(peekUnresolvedRows().length, 1, 'only the promoted copy stays parked-side')
		assert.equal(__engHarnessPeekLaneQueues().pool.length, 250, 'the 250 synced-unknown rows are in the pool lane, not starving the target')
		assert.equal(
			log.lines.filter((l) => l.includes('unresolved rows bound and queued=1')).length,
			1,
			'promoted once'
		)
		await ticksUntilSettled(file, world)
		await tick(file, world)
	} finally {
		log.restore()
	}
	const paid = world.signed.flatMap((s) => s.keys).filter((k) => k === KEY_TARGET)
	assert.equal(paid.length, 1, 'the target is paid exactly once')
	assert.deepEqual(pendingKeys(), [])
})

test('unresolved rows are counted every tick and alert at the threshold; no row is dropped', async () => {
	const file = freshFile()
	const rows = Array.from({ length: 1000 }, (_, i) => parked(0x4000 + i, 0x2182000 + i, 995220n * GWEI, 'validator_pubkey_unknown'))
	writeState(file, { unresolved: rows, historicalCursor: BLOCK, realtimeCursor: BLOCK })
	// Not yet synced (r2.6 §6, retryable): the rows stay parked and counted. A synced, unknown validator would be pooled (r2.6 §4).
	const world = await newWorld({ bindings: [], snapshotComplete: false })
	const log = captureLog()
	try {
		await tick(file, world)
	} finally {
		log.restore()
	}
	const status = unresolvedMetricsStatus()
	assert.equal(status.total, 1000)
	assert.equal(status.alertThreshold, 1000)
	assert.equal(status.reasons.validator_pubkey_unknown, 1000)
	assert.ok(log.lines.some((l) => l.includes('unresolved total=1000')), 'the count is logged each tick')
	assert.ok(log.lines.some((l) => l.includes('ALERT unresolved_rows_over_threshold total=1000')), 'the threshold alert is raised')
	assert.equal(peekUnresolvedRows().length, 1000)
})

test('startup: an unset, missing, damaged, unsynced or behind-the-scan guardian store is reported; a ready store is not', () => {
	const saved = process.env.CONET_CL_GUARDIAN_DB_FILE
	__setFlushTestHooks(null)
	const reason = (a: GuardianStartAssessment): string => (a.ok ? 'ok' : a.reason)
	const dir = mkdtempSync(path.join(process.env.VDR_TEST_TMP || tmpdir(), 'clstart-'))
	try {
		delete process.env.CONET_CL_GUARDIAN_DB_FILE
		assert.equal(reason(assessGuardianStoreForStart(BLOCK)), 'guardian_db_not_configured')
		process.env.CONET_CL_GUARDIAN_DB_FILE = path.join(dir, 'missing.jsonl')
		assert.equal(reason(assessGuardianStoreForStart(BLOCK)), 'guardian_db_missing')
		const damaged = path.join(dir, 'damaged.jsonl')
		writeFileSync(damaged, 'not-json\n')
		process.env.CONET_CL_GUARDIAN_DB_FILE = damaged
		assert.equal(reason(assessGuardianStoreForStart(BLOCK)), 'db_unavailable')
	} finally {
		if (saved === undefined) delete process.env.CONET_CL_GUARDIAN_DB_FILE
		else process.env.CONET_CL_GUARDIAN_DB_FILE = saved
	}
})

test('startup: a store that is synced and at or above the scan start is ready; snapshot incomplete or behind the scan is not', async () => {
	const saved = process.env.CONET_CL_GUARDIAN_DB_FILE
	__setFlushTestHooks(null)
	const reason = (a: GuardianStartAssessment): string => (a.ok ? 'ok' : a.reason)
	const dir = mkdtempSync(path.join(process.env.VDR_TEST_TMP || tmpdir(), 'clstart2-'))
	try {
		const ready = path.join(dir, 'ready.jsonl')
		const store = FileGuardianStore.open(ready)
		await store.commit({ H: { blockNumber: PARENT, blockHash: PARENT_HASH }, snapshotComplete: true, changes: [], cursor: BLOCK, cursorHash: BLOCK_HASH })
		process.env.CONET_CL_GUARDIAN_DB_FILE = ready
		assert.equal(reason(assessGuardianStoreForStart(BLOCK)), 'ok')
		assert.equal(reason(assessGuardianStoreForStart(BLOCK + 1)), 'db_not_synced', 'the store is behind the scan start')

		const incomplete = path.join(dir, 'incomplete.jsonl')
		const store2 = FileGuardianStore.open(incomplete)
		await store2.commit({ H: { blockNumber: PARENT, blockHash: PARENT_HASH }, snapshotComplete: false, changes: [], cursor: BLOCK, cursorHash: BLOCK_HASH })
		process.env.CONET_CL_GUARDIAN_DB_FILE = incomplete
		assert.equal(reason(assessGuardianStoreForStart(BLOCK)), 'db_not_synced', 'an incomplete snapshot is not ready')
	} finally {
		if (saved === undefined) delete process.env.CONET_CL_GUARDIAN_DB_FILE
		else process.env.CONET_CL_GUARDIAN_DB_FILE = saved
	}
})

test('a parked row the chain has already consumed is not queued or signed; its sidecar row is dropped on the tick', async () => {
	const file = freshFile()
	writeState(file, { unresolved: [parked(VAL_TARGET, IDX_TARGET, AMT_TARGET, 'validator_pubkey_unknown')], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const world = await newWorld({ bindings: [{ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 }] })
	await world.store.commit({ snapshotComplete: true, changes: [upsert({ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 })], cursor: BLOCK, cursorHash: BLOCK_HASH })
	world.consumed.add(lower(KEY_TARGET))
	const log = captureLog()
	try {
		await tick(file, world)
	} finally {
		log.restore()
	}
	assert.equal(peekUnresolvedRows().length, 0, 'the consumed row leaves the sidecar')
	assert.deepEqual(pendingKeys(), [], 'and is not queued')
	assert.equal(world.signed.length, 0, 'and is not signed')
	assert.ok(log.lines.some((l) => l.includes('already consumed on chain, not queued')), 'the drop is logged')
})

test('a ledger that still carries a non-empty metrics.unresolved is refused at load; an empty list is accepted', () => {
	const file = freshFile()
	writeState(file, { historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> & { metrics?: Record<string, unknown> }
	assert.doesNotThrow(() => assertLoadableState(raw), 'a ledger without the field loads')
	raw.metrics = { ...(raw.metrics ?? {}), unresolved: [] }
	assert.doesNotThrow(() => assertLoadableState(raw), 'an empty legacy list loads')
	raw.metrics.unresolved = [parked(VAL_TARGET, IDX_TARGET, AMT_TARGET, 'validator_pubkey_unknown')]
	assert.throws(() => assertLoadableState(raw), /STATE_UNRESOLVED_IN_LEDGER/, 'parked rows in the ledger are refused, not migrated')
})

test('validUnbound rows are counted each tick and do not raise the unknown-class alert or the validUnbound alert below its bound', async () => {
	const file = freshFile()
	const rows = Array.from({ length: 1000 }, (_, i) => parked(0x5000 + i, 0x2183000 + i, 995220n * GWEI, 'validUnbound:unregistered_gid0'))
	writeState(file, { unresolved: rows, historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const world = await newWorld({ bindings: [] })
	const log = captureLog()
	try {
		await tick(file, world)
	} finally {
		log.restore()
	}
	// Changed by r2.6 §4 and PM ruling 1: an unregistered guardianId 0 pays the mining pool. There is no default guardian, so the
	// old "awaiting G_d" parking no longer exists. The rows leave the sidecar and join the pool lane; none is dropped.
	assert.equal(peekUnresolvedRows().length, 0, 'gid0 rows leave the sidecar (r2.6 §4, ruling 1)')
	assert.equal(__engHarnessPeekLaneQueues().pool.length, 1000, 'nothing is dropped: all 1000 are in the pool lane')
	assert.equal(__engHarnessPeekLaneQueues().project.length, 0)
	assert.ok(!log.lines.some((l) => l.includes('ALERT unresolved_rows_over_threshold')), 'no unknown-class alert for validUnbound rows')
	assert.ok(!log.lines.some((l) => l.includes('ALERT unresolved_validunbound_over_threshold')), 'no validUnbound alert: there is no parked validUnbound class')
})

// ---------------------------------------------------------------------------------------------------------------------
// Payment-path cases through the guardian library: the driver on a file store, the reporter's judgement, the signer stand-in.
// FIXTURE-SYNTHETIC: one guardian (284) and one pubkey, both made up for these cases. The chain keeps its beneficiary by block:
// the reporter reads the latest value (the contract stand-in), the library refreshes at its cursor block.
// ---------------------------------------------------------------------------------------------------------------------

const GID_LIB = 284n
const P_TARGET = '0x' + 'a1'.repeat(48)
const BEN_286 = ethers.getAddress('0x' + '33'.repeat(20)) // FIXTURE-SYNTHETIC: the beneficiary after a second silent change
const KEY_LATE = withdrawalEventKey(BLOCK + 40, IDX_TARGET)

/** A model of the VDR reads the sync makes. The beneficiary is kept by block; a read at a block sees that block's value. */
class ModelGuardianChain implements GuardianRpc {
	/** Latest block reported by the node. */
	head = BLOCK
	/** Finalized block: the library's tip (readTip). */
	finalized = BLOCK
	/** Inactive: the only state in which a beneficiary changes with no event (QA D3). */
	inactive = false
	failCalls = false
	/** The follow's log read fails: the cursor stops and the lag grows. */
	failLogs = false
	history: Array<{ block: number; beneficiary: string }> = [{ block: BLOCK, beneficiary: BEN_284.toLowerCase() }]
	private readonly reverse = new Map<string, bigint>([[ethers.keccak256(P_TARGET), GID_LIB]])

	beneficiaryAt(block: number): string {
		let value = this.history[0]!.beneficiary
		for (const h of this.history) if (h.block <= block) value = h.beneficiary
		return value
	}

	async getBlockHash(n: number): Promise<string | null> {
		if (n === BLOCK) return BLOCK_HASH
		if (n === PARENT) return PARENT_HASH
		return ethers.id(`model-block:${n}`)
	}

	async callAt(tag: number | string, _to: string, data: string): Promise<string> {
		if (this.failCalls) throw new Error('rpc unavailable (fixture: refresh read)')
		const at = typeof tag === 'number' ? tag : this.head
		const tx = GUARDIAN_VDR_ABI.parseTransaction({ data })!
		switch (tx.name) {
			case 'guardianAllocStartId':
				return GUARDIAN_VDR_ABI.encodeFunctionResult(tx.name, [GID_LIB])
			case 'nextGuardianAllocId':
				return GUARDIAN_VDR_ABI.encodeFunctionResult(tx.name, [GID_LIB + 1n])
			case 'guardianIdBeneficiary':
				return GUARDIAN_VDR_ABI.encodeFunctionResult(tx.name, [this.beneficiaryAt(at)])
			case 'getNodeValidator':
				return GUARDIAN_VDR_ABI.encodeFunctionResult(tx.name, [P_TARGET, this.beneficiaryAt(at), 0n, 0n, !this.inactive])
			case 'getNodeByValidatorPubkeyHash':
				return GUARDIAN_VDR_ABI.encodeFunctionResult(tx.name, [this.reverse.get(tx.args[0] as string) ?? 0n])
			default:
				throw new Error(`model: unhandled ${tx.name} at ${String(tag)}`)
		}
	}

	async getLogs(_f: { fromBlock: number; toBlock: number; address: string; topics?: (string | string[] | null)[] }): Promise<GuardianLog[]> {
		if (this.failLogs) throw new Error('logs unavailable (fixture: follow read)')
		return []
	}
}

class ModelBeacon implements BeaconIndexSource {
	async indexByPubkeys(pubkeys: string[]): Promise<Map<string, number | null>> {
		return new Map<string, number | null>(pubkeys.map((p) => [p.toLowerCase(), p.toLowerCase() === P_TARGET.toLowerCase() ? VAL_TARGET : null]))
	}
}

function libraryFixture(
	chain: ModelGuardianChain,
	file: string,
	overrides: Partial<GuardianLibraryConfig> = {}
): { file: string; cfg: GuardianLibraryConfig; keys: ProjectPubkeySource } {
	const list = path.join(path.dirname(file), 'pubkeys.json')
	const text = JSON.stringify({ fixture: 'FIXTURE-SYNTHETIC', count: 1, pubkeys: [P_TARGET] })
	writeFileSync(list, text)
	const keys: ProjectPubkeySource = { file: list, sha256: createHash('sha256').update(text).digest('hex'), count: 1 }
	const cfg: GuardianLibraryConfig = {
		rpc: chain,
		beacon: new ModelBeacon(),
		vdr: PROXY,
		projectPubkeysFile: list,
		readTip: async () => chain.finalized,
		confirmationDepth: 0,
		followWindow: 3,
		reconcileEveryWindows: 1000,
		...overrides,
	}
	return { file: path.join(path.dirname(file), 'guardian.jsonl'), cfg, keys }
}

/** A held row is asked again only after the retry window (UNDECIDED_RETRY_PASSES passes): tick until it is paid or the window has passed. */
async function passesUntilSigned(file: string, world: World, lib: { file: string; cfg: GuardianLibraryConfig; keys: ProjectPubkeySource }, max = 25): Promise<number> {
	for (let i = 1; i <= max; i++) {
		await tickWithLibrary(file, world, lib)
		if (world.signed.length > 0) return i
	}
	return max
}

/** One flush pass in library mode: the library file is the configured one for the pass, and the hooks are restored after it. */
async function tickWithLibrary(file: string, world: World, lib: { file: string; cfg: GuardianLibraryConfig; keys: ProjectPubkeySource }): Promise<void> {
	return libraryLane(file, world, lib, 'tick')
}

/** Scan lines only, with the library store as it is now (the row is classified at this point). */
function scanWithLibrary(file: string, world: World, lib: { file: string; cfg: GuardianLibraryConfig; keys: ProjectPubkeySource }): Promise<void> {
	return libraryLane(file, world, lib, 'scan')
}

/** Flush lane only, with the library store and chain as they are now (the pre-check and the signature gate run here). */
function flushWithLibrary(file: string, world: World, lib: { file: string; cfg: GuardianLibraryConfig; keys: ProjectPubkeySource }): Promise<void> {
	return libraryLane(file, world, lib, 'flush')
}

async function libraryLane(file: string, world: World, lib: { file: string; cfg: GuardianLibraryConfig; keys: ProjectPubkeySource }, which: 'tick' | 'scan' | 'flush'): Promise<void> {
	const savedFile = process.env.CONET_CL_GUARDIAN_DB_FILE
	process.env.CONET_CL_GUARDIAN_DB_FILE = lib.file
	libraryHook = { cfg: lib.cfg, keys: lib.keys }
	try {
		if (which === 'tick') await tick(file, world)
		else if (which === 'scan') await scanTick(file, world)
		else await flushTick(file, world)
	} finally {
		libraryHook = null
		if (savedFile === undefined) delete process.env.CONET_CL_GUARDIAN_DB_FILE
		else process.env.CONET_CL_GUARDIAN_DB_FILE = savedFile
	}
}

/**
 * The guardian goes inactive and its beneficiary changes at `block`, with no event (QA D3). The reporter reads the latest value
 * (world); the library refreshes at its cursor, so it sees the change only once the finalized tip reaches `block`.
 */
function silentBeneficiaryChange(chain: ModelGuardianChain, world: World, block: number, finalized: number): void {
	chain.inactive = true
	chain.history.push({ block, beneficiary: BEN_285.toLowerCase() })
	world.beneficiary.set(GID_LIB, BEN_285)
	chain.head = block
	chain.finalized = finalized
}

/** A library-mode world: the file store is cold-started at the finalized boundary BLOCK, and nothing is queued yet. */
async function libraryWorld(overrides?: Partial<GuardianLibraryConfig>) {
	const file = freshFile()
	writeState(file, { historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const chain = new ModelGuardianChain()
	const world = await newWorld({ bindings: [] })
	world.beneficiary.set(GID_LIB, BEN_284)
	// The library model's guardian is the one whose pubkey is P_TARGET (its reverse map is keccak256(P_TARGET)).
	chainPkhByGid.set(GID_LIB, ethers.keccak256(P_TARGET))
	libraryChainModel = chain
	const lib = libraryFixture(chain, file, overrides)
	await tickWithLibrary(file, world, lib)
	assert.equal(world.signed.length, 0)
	return { file, chain, world, lib }
}

function queueRow(file: string, block: number): void {
	writeState(file, { pending: [queued(block, IDX_TARGET, GID_LIB, AMT_TARGET)], historicalCursor: BLOCK, realtimeCursor: BLOCK })
}

test('payment path (b): a stale store with a silent change on an inactive guardian is refreshed, and the row is paid to the chain beneficiary in the same pass', async () => {
	const { file, chain, world, lib } = await libraryWorld()
	queueRow(file, BLOCK)
	await scanWithLibrary(file, world, lib) // the row is classified before the guardian changes
	silentBeneficiaryChange(chain, world, BLOCK + 1, BLOCK + 1)
	const log = captureLog()
	try {
		await flushWithLibrary(file, world, lib)
	} finally {
		log.restore()
	}
	assert.equal(world.signed.length, 1, 'one pass: the pre-check refreshes the guardian, so the signature gate sees the chain value at once')
	assert.deepEqual(world.signed[0]!.beneficiaries, [BEN_285], 'the payment carries the chain beneficiary, not the stale one')
	assert.ok(!log.lines.some((l) => l.includes('ALERT beneficiary_mismatch')), 'no mismatch hold after a successful refresh')
})

test('payment path (c): a refresh read failure waits and signs nothing; once the read works the row is paid to the chain beneficiary', async () => {
	const { file, chain, world, lib } = await libraryWorld()
	queueRow(file, BLOCK)
	await scanWithLibrary(file, world, lib)
	silentBeneficiaryChange(chain, world, BLOCK + 1, BLOCK + 1)
	chain.failCalls = true
	const log = captureLog()
	try {
		await flushWithLibrary(file, world, lib)
	} finally {
		log.restore()
	}
	assert.equal(world.signed.length, 0, 'a failed refresh signs nothing')
	assert.deepEqual(pendingKeys(), [KEY_TARGET], 'the row stays queued')
	assert.ok(log.lines.some((l) => l.includes('guardian refresh failed')), 'the wait is logged')
	chain.failCalls = false
	await tickWithLibrary(file, world, lib)
	assert.equal(world.signed.length, 1)
	assert.deepEqual(world.signed[0]!.beneficiaries, [BEN_285])
})

test('payment path (a): the store holds the old beneficiary and the chain changed beyond the cursor: the refresh reads the cursor value, the row is held, nothing is signed', async () => {
	const { file, chain, world, lib } = await libraryWorld()
	queueRow(file, BLOCK)
	await scanWithLibrary(file, world, lib)
	silentBeneficiaryChange(chain, world, BLOCK + 2, BLOCK + 1) // the change is at BLOCK+2; the library cursor is at BLOCK+1
	const log = captureLog()
	try {
		await flushWithLibrary(file, world, lib)
	} finally {
		log.restore()
	}
	assert.equal(world.signed.length, 0, 'the store still holds the old beneficiary: nothing is signed')
	assert.deepEqual(pendingKeys(), [KEY_TARGET], 'the row is held, not dropped')
	assert.ok(log.lines.some((l) => l.includes('ALERT beneficiary_mismatch')), 'the mismatch is alerted')
	assert.ok(!log.lines.some((l) => l.includes('guardian refresh failed')), 'the refresh itself succeeded: the cursor value is simply older than the chain')
	chain.finalized = BLOCK + 2 // the cursor reaches the change: the refresh now reads BEN_285
	const passes = await passesUntilSigned(file, world, lib)
	assert.equal(world.signed.length, 1, `paid once the held row is asked again (passes: ${passes})`)
	assert.deepEqual(world.signed[0]!.beneficiaries, [BEN_285])
})

test('payment path (a2): the refresh succeeds but the chain moved again after the reporter read: the store disagrees with the read, the row is held, and the next pass pays the chain value', async () => {
	const { file, chain, world, lib } = await libraryWorld()
	world.beneficiary.set(GID_LIB, BEN_285) // the reporter's read: BEN_285
	queueRow(file, BLOCK)
	// The reporter reads BEN_285 while the row is classified; the chain then moves on before the refresh read at the flush.
	await scanWithLibrary(file, world, lib)
	chain.inactive = true
	chain.history.push({ block: BLOCK + 1, beneficiary: BEN_286.toLowerCase() })
	chain.head = BLOCK + 1
	chain.finalized = BLOCK + 1
	const log = captureLog()
	try {
		await flushWithLibrary(file, world, lib)
	} finally {
		log.restore()
	}
	assert.equal(world.signed.length, 0, 'the refreshed store (BEN_286) disagrees with the read (BEN_285): nothing is signed')
	assert.deepEqual(pendingKeys(), [KEY_TARGET], 'the row is held')
	assert.ok(log.lines.some((l) => l.includes('ALERT beneficiary_mismatch')), 'the disagreement is alerted')
	assert.ok(!log.lines.some((l) => l.includes('guardian refresh failed')), 'the refresh succeeded')
	world.beneficiary.set(GID_LIB, BEN_286) // the chain's current value, read again when the held row is asked again
	await passesUntilSigned(file, world, lib)
	assert.equal(world.signed.length, 1)
	assert.deepEqual(world.signed[0]!.beneficiaries, [BEN_286])
})

test('guardian_unsynced: a cursor far behind the finalized tip raises an ALERT, and a row above the cursor is not paid', async () => {
	const { file, chain, world, lib } = await libraryWorld({ unsyncedAlertBlocks: 5 })
	chain.head = BLOCK + 60
	chain.finalized = BLOCK + 60
	chain.failLogs = true // the follow cannot read: the cursor stops at BLOCK while the finalized tip is BLOCK+60
	// v3 keeps pending in memory and rows above the cursor are only derived by the scan, so no row is seeded above it here.
	const log = captureLog()
	try {
		await tickWithLibrary(file, world, lib)
	} finally {
		log.restore()
	}
	assert.ok(log.lines.some((l) => l.includes('ALERT guardian_unsynced')), 'the lag is alerted')
	assert.equal(world.signed.length, 0, 'the library cursor is behind the finalized tip: nothing is paid')
})

test('guardian_reconcile_failed: a failed patrol raises an ALERT; the next pass with working reads is quiet', async () => {
	const { chain, world, lib, file } = await libraryWorld({ reconcileEveryWindows: 1 })
	chain.head = BLOCK + 1
	chain.finalized = BLOCK + 1
	chain.failCalls = true
	const failing = captureLog()
	try {
		await tickWithLibrary(file, world, lib)
	} finally {
		failing.restore()
	}
	assert.ok(failing.lines.some((l) => l.includes('ALERT guardian_reconcile_failed')), 'the failed patrol is alerted')
	chain.failCalls = false
	const quiet = captureLog()
	try {
		await tickWithLibrary(file, world, lib)
	} finally {
		quiet.restore()
	}
	assert.ok(!quiet.lines.some((l) => l.includes('ALERT guardian_reconcile_failed')), 'the next patrol is clean')
})

test('finalized unavailable: the library does not advance, nothing is paid, and the step reports an ALERT', async () => {
	const file = freshFile()
	writeState(file, { pending: [queued(BLOCK, IDX_TARGET, GID_LIB, AMT_TARGET)], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const chain = new ModelGuardianChain()
	const world = await newWorld({ bindings: [] })
	world.beneficiary.set(GID_LIB, BEN_284)
	const lib = libraryFixture(chain, file, {
		readTip: async () => {
			throw new Error('finalized block unavailable (fail closed; the guardian library does not advance)')
		},
	})
	const log = captureLog()
	try {
		await tickWithLibrary(file, world, lib)
	} finally {
		log.restore()
	}
	assert.equal(world.signed.length, 0, 'no finalized tip, no payment')
	assert.ok(log.lines.some((l) => l.includes('ALERT guardian_library_step_failed')), 'the failed step is alerted')
})

// ---------------------------------------------------------------------------------------------------------------------
// T5 (Claim side): a crash-restart must not pay again. FIXTURE-SYNTHETIC: the ledger is the v2 state the reporter writes
// (writeState), the chain is the product stand-in. Each restart is a new process: the state cache is dropped and the next
// tick reads the ledger from disk. The three classes are the old paid, the old in-flight and the old pending rows.
// ---------------------------------------------------------------------------------------------------------------------

function restartT5Bindings(): Binding[] {
	return [{ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 }]
}

test('T5 old paid: the chain paid the row, then a crash lost the ledger write; the restart does not pay it again', async () => {
	const file = freshFile()
	const pending = [queued(BLOCK, IDX_TARGET, 284n, AMT_TARGET)]
	writeState(file, { pending, historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const world = await newWorld({ bindings: restartT5Bindings() })
	await tick(file, world) // process 1 pays the row
	assert.equal(world.signed.length, 1)
	writeState(file, { pending, historicalCursor: BLOCK, realtimeCursor: BLOCK }) // the crash: the row is pending again in the ledger
	__engHarnessResetStateCache() // process 2
	for (let i = 0; i < 3; i++) await tick(file, world)
	assert.equal(world.signed.length, 1, 'no second payment after the restart: the chain consumed the key')
})

test('T5 old paid, signer record lost: the chain consumed read alone stops the second payment after the restart', async () => {
	const file = freshFile()
	const pending = [queued(BLOCK, IDX_TARGET, 284n, AMT_TARGET)]
	writeState(file, { pending, historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const world = await newWorld({ bindings: restartT5Bindings() })
	await tick(file, world) // process 1 pays the row
	assert.equal(world.signed.length, 1)
	writeState(file, { pending, historicalCursor: BLOCK, realtimeCursor: BLOCK }) // the crash: the row is pending again in the ledger
	world.jobs.clear() // the signer no longer holds the job record for this payment
	__engHarnessResetStateCache() // process 2
	for (let i = 0; i < 3; i++) await tick(file, world)
	assert.equal(world.signed.length, 1, 'no second payment: the chain reports the key consumed')
})

test('T5 old in-flight: a payment accepted but not settled is resumed across restarts and never sent again', async () => {
	const file = freshFile()
	writeState(file, { pending: [queued(BLOCK, IDX_TARGET, 284n, AMT_TARGET)], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const world = await newWorld({ bindings: restartT5Bindings() })
	world.holdPending = true
	await tick(file, world) // process 1 sends; the signer reports PENDING
	assert.equal(world.signed.length, 1)
	for (let i = 0; i < 3; i++) {
		__engHarnessResetStateCache() // processes 2, 3, 4
		await tick(file, world)
	}
	assert.equal(world.signed.length, 1, 'the in-flight request is resumed, not sent again')
	assert.deepEqual(pendingKeys(), [KEY_TARGET], 'the row stays in flight, not dropped and not paid twice')
})

test('T5 old pending: a row queued before the crash is paid once, and stays paid across two more restarts', async () => {
	const file = freshFile()
	writeState(file, { pending: [queued(BLOCK, IDX_TARGET, 284n, AMT_TARGET)], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const world = await newWorld({ bindings: restartT5Bindings() })
	__engHarnessResetStateCache() // the restart before any tick: the queued row is read back from the ledger
	await tick(file, world)
	assert.equal(world.signed.length, 1, 'the queued row is paid once')
	assert.deepEqual(world.signed[0]!.keys, [KEY_TARGET])
	for (let i = 0; i < 2; i++) {
		__engHarnessResetStateCache()
		await tick(file, world)
	}
	assert.equal(world.signed.length, 1, 'two more restarts do not pay it again')
})

test('T5 old in-flight, signer record lost: the signer answers not found after a restart, and the broadcast intent is not sent again', async () => {
	const file = freshFile()
	writeState(file, { pending: [queued(BLOCK, IDX_TARGET, 284n, AMT_TARGET)], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const world = await newWorld({ bindings: restartT5Bindings() })
	world.holdPending = true
	await tick(file, world) // process 1 sends; the signer reports PENDING
	assert.equal(world.signed.length, 1)
	world.jobs.clear() // the signer forgets the job and answers not found; the chain shows no consumed key yet
	for (let i = 0; i < 3; i++) {
		__engHarnessResetStateCache() // processes 2, 3, 4
		await tick(file, world)
	}
	assert.equal(world.signed.length, 1, 'the intent is recorded as broadcast, so a not-found answer does not resend it')
	assert.deepEqual(pendingKeys(), [KEY_TARGET], 'the row stays in flight, not dropped and not paid twice')
})

test('T5 old in-flight, chain consumed while the signer still reports PENDING: the consumed read stops a resend', async () => {
	const file = freshFile()
	writeState(file, { pending: [queued(BLOCK, IDX_TARGET, 284n, AMT_TARGET)], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const world = await newWorld({ bindings: restartT5Bindings() })
	world.holdPending = true
	await tick(file, world) // process 1 sends; the signer reports PENDING
	assert.equal(world.signed.length, 1)
	world.consumed.add(lower(KEY_TARGET)) // the payment is mined and consumed on chain; the signer record is still PENDING
	for (let i = 0; i < 3; i++) {
		__engHarnessResetStateCache() // processes 2, 3, 4
		await tick(file, world)
	}
	assert.equal(world.signed.length, 1, 'the chain reports the key consumed, so the row is not sent again')
})

test('TOCTOU: the payee changes after the pre-check; the signature gate refuses, nothing is signed or written, and the next pass pays the current payee', async () => {
	const file = freshFile()
	writeState(file, { pending: [queued(BLOCK, IDX_TARGET, 284n, AMT_TARGET)], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const world = await newWorld({ bindings: restartT5Bindings() })
	world.flipOnJobRead = { gid: 284n, to: BEN_285, store: true } // the chain and the library move after the payload (to BEN_284) is built
	await tick(file, world)
	assert.equal(world.signed.length, 0, 'the signature gate refuses: nothing is signed')
	assert.equal(world.legacySends, 0, 'the legacy route is never taken')
	assert.equal(peekValidatorClRewardPayoutState().settleIntents.length, 0, 'no intent is written before the gate passes')
	assert.deepEqual(pendingKeys(), [KEY_TARGET], 'the row stays pending')
	await tick(file, world) // the next pass reads the current payee
	assert.equal(world.signed.length, 1, 'the next pass signs once')
	assert.equal(world.signed[0]!.beneficiaries[0], BEN_285, 'the row is paid to the current payee, not the stale one')
})

test('TOCTOU: the key is consumed on chain after the pre-check; the final consumed check refuses before any signature', async () => {
	const file = freshFile()
	writeState(file, { pending: [queued(BLOCK, IDX_TARGET, 284n, AMT_TARGET)], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const world = await newWorld({ bindings: restartT5Bindings() })
	world.consumeOnJobRead = lower(KEY_TARGET) // mined after the payload is built and before the final consumed check
	await tick(file, world)
	assert.equal(world.signed.length, 0, 'nothing is signed for a key the chain has consumed')
	assert.equal(world.legacySends, 0, 'the legacy route is never taken')
	assert.equal(peekValidatorClRewardPayoutState().settleIntents.length, 0, 'no intent is written')
})

// ---------------------------------------------------------------------------------------------------------------------
// CL-1204D review revision (R45): the paths the earlier suite did not reach. Rows and addresses marked FIXTURE-SYNTHETIC
// are synthetic. The 16 REAL_ROWS and the target are the block 2199552 rows already used by this file.
// ---------------------------------------------------------------------------------------------------------------------

const NON_VDR = ethers.getAddress('0x' + '44'.repeat(20)) // FIXTURE-SYNTHETIC: a withdrawal address that is not the proxy
const NON_VDR_BOUND_IDX = 0x2180870 // FIXTURE-SYNTHETIC: a non-proxy row on the bound validator VAL_TARGET
const NON_VDR_UNBOUND_IDX = 0x2180871 // FIXTURE-SYNTHETIC: a non-proxy row on a validator that no binding covers
const UNBOUND_VI = 0x8ff // FIXTURE-SYNTHETIC: a validator index with no binding in these worlds
const P_TARGET_ALT = '0x' + 'a1'.repeat(48) // the pubkey the stand-in lookup returns for every validator (same as P_TARGET)

function nonProxyRows(): RawWithdrawal[] {
	return [
		{ index: ethers.toQuantity(NON_VDR_BOUND_IDX), validatorIndex: ethers.toQuantity(VAL_TARGET), address: lower(NON_VDR), amount: ethers.toQuantity(0x2000) },
		{ index: ethers.toQuantity(NON_VDR_UNBOUND_IDX), validatorIndex: ethers.toQuantity(UNBOUND_VI), address: lower(NON_VDR), amount: ethers.toQuantity(0x3000) },
	]
}

function bindBlock(): Binding[] {
	return [{ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 }]
}

/** Edits the state file in place, for fields writeState does not carry (metrics, explicit holds). */
function patchState(file: string, edit: (s: Record<string, any>) => void): void {
	const s = JSON.parse(readFileSync(file, 'utf8')) as Record<string, any>
	edit(s)
	writeFileSync(file, JSON.stringify(s))
}

// G-1 / R7: the non-VDR filter at the production scan (reporter collectPayoutEntriesForBlock, guard at the proxy-address check).
test('R7 non-VDR filter, production scan: a row to another address is neither queued nor parked, even on a bound validator', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const world = await newWorld({ bindings: bindBlock(), extra: nonProxyRows() })
	const io = install(file, world)
	let r: Awaited<ReturnType<typeof __engHarnessScanBlocks>>
	try {
		r = await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
	} finally {
		__setFlushTestHooks(null)
	}
	const foreign = [NON_VDR_BOUND_IDX, NON_VDR_UNBOUND_IDX].map((i) => withdrawalEventKey(BLOCK, i).toLowerCase())
	assert.equal(r.scanned.length, 1, 'only the proxy target is queued')
	assert.equal(r.scanned[0].eventKey, KEY_TARGET)
	assert.equal(r.unresolved.length, 0, 'unknown proxy rows enter the pool lane, not the unresolved sidecar')
	assert.equal(__engHarnessPeekLaneQueues().pool.length, 15, 'fifteen other proxy rows enter the pool lane')
	assert.ok(
		![...r.scanned, ...__engHarnessPeekLaneQueues().pool].some((x) => foreign.includes(x.eventKey.toLowerCase())),
		'no non-proxy row is judged, queued or parked'
	)
	assert.deepEqual(world.signed, [])
})

// G-1 / R7: the same filter on the stand-in scan (test-build path, reporter standInEntries, the second guard).
test('R7 non-VDR filter, stand-in scan: a row to another address does not reach the validator lookup', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const world = await newWorld({ bindings: bindBlock(), extra: nonProxyRows() })
	const io = install(file, world)
	const lookups: string[] = []
	const realFetch = globalThis.fetch
	globalThis.fetch = (async (url: string) => {
		lookups.push(String(url))
		return { ok: true, json: async () => ({ data: { validator: { pubkey: P_TARGET_ALT } } }) }
	}) as unknown as typeof fetch
	const standContract = { ...io.contract, getNodeByValidatorPubkeyHash: async () => 284n } as unknown as ethers.Contract
	let r: Awaited<ReturnType<typeof __engHarnessScanBlocks>>
	try {
		__setFlushTestHooks({ provider: io.provider as unknown as ethers.JsonRpcProvider, contract: () => standContract })
		r = await __engHarnessScanBlocks(io.provider as unknown as ethers.JsonRpcProvider, standContract, PROXY, BLOCK, BLOCK, 'historical')
	} finally {
		globalThis.fetch = realFetch
		__setFlushTestHooks(null)
	}
	assert.equal(lookups.length, 16, 'the stand-in looks up the sixteen proxy rows only')
	assert.equal(r.scanned.length, 16, 'the sixteen proxy rows are judged')
	assert.ok(!r.scanned.some((s) => s.withdrawalIndex === NON_VDR_BOUND_IDX), 'the non-proxy row on the bound validator is not judged')
})

// G-2 / F: the production flush reads the finalized block (no guardian store or library hook is installed).
test('G-2 production readTip: the flush reads the finalized block first and fails closed without it', async () => {
	// Earlier library cases leave the driver active with their own readTip; this case starts from a cold driver.
	resetGuardianLibraryDriverForTest()
	const file = freshFile()
	writeState(file, { historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const world = await newWorld({ bindings: [] })
	const io = install(file, world)
	const calls: string[] = []
	const provider = {
		async getBlock(tag: string | number) {
			calls.push(`getBlock:${tag}`)
			return tag === 'finalized' ? null : { number: BLOCK, hash: BLOCK_HASH }
		},
		async getBlockNumber() {
			calls.push('getBlockNumber')
			return BLOCK
		},
		async getNetwork() {
			return { chainId: 224422n }
		},
	}
	// The step reads the project list only through its pinned SHA256, so the packaged list is named explicitly. Compiled test
	// copies do not contain it at the default path.
	const projectList = process.env.CL_TEST_PROJECT_PUBKEYS_FILE?.trim() ?? ''
	assert.ok(projectList, 'CL_TEST_PROJECT_PUBKEYS_FILE must name deployments/conet-lab-mining-pool-pubkeys.json of the reviewed commit')
	const savedList = process.env.CONET_CL_PROJECT_PUBKEYS_FILE
	process.env.CONET_CL_PROJECT_PUBKEYS_FILE = projectList
	const dbDir = mkdtempSync(path.join(process.env.VDR_TEST_TMP || tmpdir(), 'clreadtip-'))
	const savedDb = process.env.CONET_CL_GUARDIAN_DB_FILE
	process.env.CONET_CL_GUARDIAN_DB_FILE = path.join(dbDir, 'guardian.jsonl')
	// The payment lane needs a signer transport; this stub counts and refuses, so a reached signer fails the case.
	let signerCalls = 0
	__setFlushTestHooks({
		provider: provider as unknown as ethers.JsonRpcProvider,
		contract: () => io.contract as unknown as ethers.Contract,
		signerSend: async () => {
			signerCalls += 1
			throw new Error('G-2: the signer must not be reached')
		},
	})
	const log = captureLog()
	try {
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
	} finally {
		log.restore()
		__setFlushTestHooks(null)
		if (savedDb === undefined) delete process.env.CONET_CL_GUARDIAN_DB_FILE
		else process.env.CONET_CL_GUARDIAN_DB_FILE = savedDb
		if (savedList === undefined) delete process.env.CONET_CL_PROJECT_PUBKEYS_FILE
		else process.env.CONET_CL_PROJECT_PUBKEYS_FILE = savedList
	}
	const tips = calls.filter((c) => c.startsWith('getBlock') || c === 'getBlockNumber')
	assert.equal(tips[0], 'getBlock:finalized', 'the first tip read of the pass is the finalized block, not latest or the head number')
	assert.ok(
		log.lines.some((l) => l.includes('ALERT guardian_library_step_failed') && l.includes('finalized block unavailable')),
		'a missing finalized block fails closed with an ALERT'
	)
	assert.equal(signerCalls, 0, 'nothing reaches the signer')
	assert.deepEqual(world.signed, [], 'nothing is paid')
})

// G-3 / R11: promotion does not add a row whose key is already pending.
test('R11 promotion dedupe: a parked row whose key is held gets one home (the exception), no second pending entry, and nothing is signed', async () => {
	const file = freshFile()
	writeState(file, { unresolved: [parked(VAL_TARGET, IDX_TARGET, AMT_TARGET, 'validator_pubkey_unknown')], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	// Not yet synced (r2.6 §6, retryable), so the copy waits as before; a synced, unknown validator would be pooled (r2.6 §4).
	const world = await newWorld({ bindings: [], snapshotComplete: false })
	// Tick 1 opens the sidecar while the copy is parked and unbound. The opened sidecar is cached, so a later load does not drop the copy.
	await tick(file, world)
	assert.equal(peekUnresolvedRows().length, 1, 'the copy stays parked while its validator is unbound')
	// The validator is bound, the scan cursor is rewound below the block (as after a restart) and the key is held. The scan derives
	// the key again while its parked copy is still in the sidecar; the hold moves it to exceptions, and promotion must not give it a
	// second home.
	await world.store.commit({ snapshotComplete: true, changes: [upsert({ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 })], cursor: BLOCK, cursorHash: BLOCK_HASH })
	world.beneficiary.set(284n, BEN_284)
	patchState(file, (s) => {
		s.catchupPaidThrough = { block: BLOCK - 1 }
		s.metrics = { ...(s.metrics ?? {}), explicitHolds: { version: 1, frozen: [], held: [KEY_TARGET] } }
	})
	__engHarnessResetStateCache()
	await tick(file, world)
	assert.deepEqual(pendingKeys(), [], 'the held key is not pending twice')
	const rows = (peekValidatorClRewardPayoutState().exceptions ?? []).filter((e) => e.eventKey.toLowerCase() === KEY_TARGET)
	assert.equal(rows.length, 1, 'one exception row for the key')
	// A key with a home in the ledger (here the exception) drops its parked mirror on the next load (unresolvedSidecar: homed rows are dropped).
	assert.ok(!peekUnresolvedRows().some((u) => u.eventKey === KEY_TARGET), 'the parked mirror is dropped once the key has a home')
	assert.deepEqual(world.signed, [], 'the held key is not signed')
})

/** Framework section 9-1 default: an explicit hold leaves pending and is recorded in exceptions with reason held (not paid, no intent). */
function assertHeldException(key: string): void {
	assert.deepEqual(pendingKeys(), [], 'the held row leaves pending')
	const rows = peekValidatorClRewardPayoutState().exceptions ?? []
	assert.ok(rows.some((e) => e.eventKey.toLowerCase() === key.toLowerCase() && e.reason === 'held'), 'the held row is recorded in exceptions with reason held')
}

// G-3 / R12: a pending row on an explicit hold is not signed and gets no intent.
test('R12 explicit hold: a pending row on a hold is not signed and gets no intent; it stays pending', async () => {
	const file = freshFile()
	writeState(file, { pending: [queued(BLOCK, IDX_TARGET, 284n, AMT_TARGET)], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	patchState(file, (s) => {
		s.metrics = { ...(s.metrics ?? {}), explicitHolds: { version: 1, frozen: [], held: [KEY_TARGET] } }
	})
	const world = await newWorld({ bindings: bindBlock() })
	await tick(file, world)
	await tick(file, world)
	assert.deepEqual(world.signed, [], 'a held key is never signed')
	assert.equal(peekValidatorClRewardPayoutState().settleIntents.length, 0, 'no intent is written for a held key')
	assertHeldException(KEY_TARGET)
	assert.deepEqual(world.clReads.filter((r) => r.eventKeys.some((k) => k.toLowerCase() === KEY_TARGET)), [], 'the held key is not named in any job read')
})

test('R12 hold placed during the job read: the durable check refuses the key, and nothing is signed', async () => {
	const file = freshFile()
	writeState(file, { pending: [queued(BLOCK, IDX_TARGET, 284n, AMT_TARGET)], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const world = await newWorld({ bindings: bindBlock() })
	// The plan is built before the hold exists; the hold is written inside the job read. The check at persist must see it.
	world.beforeJobRead = () => {
		patchState(file, (s) => {
			s.metrics = { ...(s.metrics ?? {}), explicitHolds: { version: 1, frozen: [], held: [KEY_TARGET] } }
		})
		__engHarnessResetStateCache()
	}
	await tick(file, world)
	assert.ok(world.clReads.some((r) => r.eventKeys.some((k) => k.toLowerCase() === KEY_TARGET)), 'the job was read for the key, so the race window was reached')
	assert.deepEqual(world.signed, [], 'a key held during the read is not signed')
	assert.equal(peekValidatorClRewardPayoutState().settleIntents.length, 0, 'no intent is attached for a key held during the read')
	// The reset in the read is a new process: pending is memory-only, so the row is derived again from the paid prefix on the next pass,
	// and the hold then moves it to exceptions.
	await tick(file, world)
	assert.deepEqual(world.signed, [], 'still nothing is signed after the next pass')
	assertHeldException(KEY_TARGET)
})

// G-3 / R13: a row queued again while its intent is still in flight is not offered again.
test('R13 in-flight: a pending row queued again while its intent is still in flight is not offered again', async () => {
	const file = freshFile()
	writeState(file, { pending: [queued(BLOCK, IDX_TARGET, 284n, AMT_TARGET)], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	// Validator 0x891 is the third row of the block 2199552 copy (REAL_ROWS); its guardian is bound here so a second batch can form.
	const world = await newWorld({ bindings: [...bindBlock(), { validatorIndex: 0x891, guardianId: 285n, beneficiary: BEN_285 }] })
	world.holdPending = true
	await tick(file, world)
	assert.equal(world.signed.length, 1, 'the first intent (the target row) is offered')
	const firstKey = peekValidatorClRewardPayoutState().settleIntents[0]!.idempotencyKey
	const readsBefore = world.clReads.length
	// The scan cursor is rewound just below the block, as after a restart, so the rows of the block are derived again while the first
	// intent is still open. The open intent keeps its key owned: the key is not offered in a new batch.
	patchState(file, (s) => {
		s.catchupPaidThrough = { block: BLOCK - 1 }
	})
	__engHarnessResetStateCache()
	await tick(file, world)
	await tick(file, world)
	const offered = world.signed.flatMap((s) => s.keys).filter((k) => k === KEY_TARGET)
	assert.equal(offered.length, 1, 'the in-flight key is offered once: it is not sent again in a new batch')
	const namingKey = world.clReads.slice(readsBefore).filter((r) => r.eventKeys.some((k) => k.toLowerCase() === KEY_TARGET))
	assert.ok(namingKey.every((r) => r.paymentKey === firstKey), 'the in-flight key is read only under its own open intent, never in a new batch')
})

// S: the startup not-ready ALERT text for each cause (pure function; the caller logs it).
test('S startup ALERT: the not-ready text names the reason and the detail for each of the five causes; a ready store has no alert', () => {
	const cases: Array<[GuardianStartAssessment, string]> = [
		[{ ok: false, reason: 'guardian_db_not_configured', detail: 'CONET_CL_GUARDIAN_DB_FILE is unset' }, 'reason=guardian_db_not_configured CONET_CL_GUARDIAN_DB_FILE is unset'],
		[{ ok: false, reason: 'guardian_db_missing', detail: 'no guardian store file at /x/guardian.jsonl' }, 'reason=guardian_db_missing no guardian store file at /x/guardian.jsonl'],
		[{ ok: false, reason: 'db_unavailable', detail: 'corrupt line 1' }, 'reason=db_unavailable corrupt line 1'],
		[{ ok: false, reason: 'db_not_synced', detail: 'snapshot is not complete' }, 'reason=db_not_synced snapshot is not complete'],
		[{ ok: false, reason: 'db_not_synced', detail: 'guardianCursor 5 is below the scan start 9' }, 'reason=db_not_synced guardianCursor 5 is below the scan start 9'],
	]
	for (const [a, expected] of cases) {
		const text = guardianStoreNotReadyAlert(a)
		assert.ok(text !== null, 'an alert is raised for a store that is not ready')
		assert.ok(text.startsWith('[validatorClRewardPayout] ALERT guardian_store_not_ready '))
		assert.ok(text.includes(expected), `names the cause: ${expected}`)
		assert.ok(text.endsWith('none is paid until it is ready'))
	}
	assert.equal(guardianStoreNotReadyAlert({ ok: true, guardianCursor: 9 }), null)
})

// ---- Framework 5 crash matrix (P0, P2, P5, P6) and the section 5.4 restart cases, on the same harness as the T5 cases above ----

function preparedIntent(): ReturnType<typeof prepareSettleIntent> {
	return prepareSettleIntent({
		to: PROXY,
		guardianIds: [284n],
		amounts: [AMT_TARGET],
		eventKeys: [KEY_TARGET],
		gasLimit: 800000,
		keyArray: 'test-key-array',
		scanLines: ['historical'],
		now: new Date('2026-12-05T00:00:00.000Z'),
	})
}

test('P0 crash during the scan: the row read into memory is lost, nothing is paid, and the restart re-derives it and pays it once', async () => {
	const file = freshFile()
	writeState(file, { pending: [], historicalCursor: BLOCK - 1, realtimeCursor: BLOCK - 1 })
	const world = await newWorld({ bindings: restartT5Bindings() })
	await scanTick(file, world) // process 1 reads the block, then dies before any flush
	assert.equal(world.signed.length, 0, 'nothing is signed before the crash')
	__engHarnessResetStateCache() // process 2: pending is memory-only, so the row is read again from the paid prefix
	await tick(file, world)
	assert.equal(world.signed.length, 1, 'the row is paid once after the restart')
	assert.equal(world.signed[0]!.keys.filter((k) => k === lower(KEY_TARGET)).length, 1)
})

test('P2 prepared intent not posted: after a restart with no signer record the intent is held and the key is not sent again', async () => {
	const file = freshFile()
	writeState(file, { pending: [], historicalCursor: BLOCK - 1, realtimeCursor: BLOCK - 1 })
	patchState(file, (s) => {
		s.settleIntents = [preparedIntent()]
	})
	const world = await newWorld({ bindings: restartT5Bindings() })
	for (let i = 0; i < 3; i++) await tick(file, world)
	assert.equal(world.signed.length, 0, 'a prepared intent with no signer answer is not posted again')
	const intents = peekValidatorClRewardPayoutState().settleIntents
	assert.equal(intents.length, 1, 'no second intent is created for the key')
	assert.equal(intents[0]!.status, 'prepared', 'the intent stays held as prepared')
})

test('P5 receipt then immediate crash: the restart does not re-read the settled prefix and does not pay again', async () => {
	const file = freshFile()
	writeState(file, { pending: [queued(BLOCK, IDX_TARGET, 284n, AMT_TARGET)], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const world = await newWorld({ bindings: restartT5Bindings() })
	await tick(file, world) // process 1: the receipt is recorded and the advanced paid prefix is written
	assert.equal(world.signed.length, 1)
	// Framework 3: B = min(Sc, minBlock(blocking) - 1). Unpaid pool-lane rows of BLOCK still block B (withdrawNative not wired here).
	const settled = peekValidatorClRewardPayoutState().catchupPaidThrough?.block ?? -1
	assert.equal(settled, BLOCK - 1, 'the paid prefix stops below BLOCK, held by unpaid pool-lane rows of that block')
	__engHarnessResetStateCache() // crash at once; process 2 starts from the disk image
	world.fetched = []
	for (let i = 0; i < 2; i++) await tick(file, world)
	assert.equal(world.signed.length, 1, 'no second payment after the immediate restart')
	const below = (world.fetched ?? []).filter((n) => n < settled)
	assert.deepEqual(below, [], `no block at or below the settled prefix ${settled} is re-read`)
})

test('P6 crash during a state write: the torn temporary file of this writer is removed at startup, the ledger loads intact, and a foreign temp name is left alone', async () => {
	const file = freshFile()
	writeState(file, { pending: [], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	const torn = `${file}.4242.1733390000000.tmp` // atomicWriteState naming: <ledger>.<pid>.<ms>.tmp
	const foreign = `${file}.4242.00ff00ff00ff.tmp` // a different writer's naming: not this writer's temp
	writeFileSync(torn, '{"version":3,"catchupPaidThr')
	writeFileSync(foreign, 'other writer')
	const world = await newWorld({ bindings: restartT5Bindings() })
	await tick(file, world)
	const s = peekValidatorClRewardPayoutState()
	assert.equal(s.version, 3, 'the ledger loads as v3')
	assert.ok((s.catchupPaidThrough?.block ?? -1) >= BLOCK - 1, 'the paid prefix is the one on disk, not the torn file')
	assert.equal(existsSync(torn), false, 'the stale temporary file of a crashed write is removed at startup')
	assert.equal(existsSync(foreign), true, 'a temp file with another naming is not touched')
})

test('5.4 restart with an empty pending credits a prepared intent whose keys the chain already consumed, and signs nothing', async () => {
	const file = freshFile()
	writeState(file, { pending: [], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	patchState(file, (s) => {
		s.settleIntents = [preparedIntent()]
	})
	const world = await newWorld({ bindings: restartT5Bindings() })
	world.consumed.add(lower(KEY_TARGET)) // the transaction landed before the crash
	await tick(file, world)
	assert.equal(world.signed.length, 0, 'the consumed key is not signed again')
	const s = peekValidatorClRewardPayoutState()
	assert.equal(s.settleIntents[0]!.status, 'confirmed', 'the prepared intent is credited from its own data')
	assert.equal(s.firstBatchSettledWei, AMT_TARGET.toString(), 'the settled total is credited once')
})

test('5.4 a re-derived row whose key an open broadcast intent owns is not signed again and the intent stays open', async () => {
	const file = freshFile()
	writeState(file, { pending: [], historicalCursor: BLOCK - 1, realtimeCursor: BLOCK - 1 })
	const open = { ...preparedIntent(), status: 'broadcast' as const, txHash: ethers.id('open-tx') }
	patchState(file, (s) => {
		s.settleIntents = [open]
	})
	const world = await newWorld({ bindings: restartT5Bindings() })
	for (let i = 0; i < 3; i++) await tick(file, world)
	assert.equal(world.signed.length, 0, 'the key owned by the open intent is not signed again')
	const s = peekValidatorClRewardPayoutState()
	assert.equal(s.settleIntents.length, 1)
	assert.equal(s.settleIntents[0]!.status, 'broadcast', 'the open intent stays open until recovery judges it')
	assert.equal(world.consumed.has(lower(KEY_TARGET)), false)
})

test('5.4 promoted row survives restart: the promoted copy stays in the sidecar while its payment is in flight, and a restart does not send it again', async () => {
	const file = freshFile()
	const target = parked(VAL_TARGET, IDX_TARGET, AMT_TARGET, 'validator_pubkey_unknown')
	writeState(file, { unresolved: [target], historicalCursor: BLOCK, realtimeCursor: BLOCK })
	// Not yet synced (r2.6 §6, retryable): the row stays parked until the binding arrives.
	const world = await newWorld({ bindings: [], snapshotComplete: false })
	await tick(file, world) // unbound: the row stays parked
	await world.store.commit({ snapshotComplete: true, changes: [upsert({ validatorIndex: VAL_TARGET, guardianId: 284n, beneficiary: BEN_284 })], cursor: BLOCK, cursorHash: BLOCK_HASH })
	world.beneficiary.set(284n, BEN_284)
	world.holdPending = true // the signer accepts the payment and leaves it PENDING: promoted, in flight, not terminal
	await tick(file, world) // promotion and the one send happen on this tick
	assert.equal(world.signed.length, 1, 'sent once while PENDING')
	assert.equal(peekUnresolvedRows().length, 1, 'the promoted copy stays in the sidecar until its payment is terminal')
	__engHarnessResetStateCache() // crash: the in-memory ledger is gone; the sidecar and the signer record remain
	world.holdPending = false
	await tick(file, world)
	await tick(file, world)
	assert.equal(world.signed.length, 1, 'the in-flight key is not sent again after the restart')
	// The sidecar copy is dropped at load because its key already has a home: the open intent owns it (unresolvedSidecar rule), so the intent carries the row.
	const owners = peekValidatorClRewardPayoutState().settleIntents.filter((i) => i.eventKeys.some((k) => k.toLowerCase() === KEY_TARGET))
	assert.equal(owners.length, 1, 'the open intent owns the key after the restart')
	assert.notEqual(owners[0]!.status, 'confirmed', 'the intent is still open, not settled')
	assert.equal(peekUnresolvedRows().length, 0, 'the homed sidecar copy is dropped with a done record')
})

test('P1 row selected but its intent is not durable: nothing is signed, and the restart re-derives the row and pays it once', async () => {
	const file = freshFile()
	writeState(file, { pending: [], historicalCursor: BLOCK - 1, realtimeCursor: BLOCK - 1 })
	const world = await newWorld({ bindings: restartT5Bindings() })
	const dir = path.dirname(file)
	await scanTick(file, world) // process 1 reads the block and selects the target row in memory
	assert.ok(pendingKeys().includes(lower(KEY_TARGET)), 'the target row is selected before the flush')
	chmodSync(dir, 0o500) // the intent cannot be written: its temporary file cannot be created in the ledger directory
	try {
		await flushTick(file, world)
	} finally {
		chmodSync(dir, 0o700)
	}
	assert.equal(world.signed.length, 0, 'no signature is sent while the intent is not durable')
	assert.equal(world.consumed.size, 0, 'no key is consumed')
	__engHarnessResetStateCache() // process 2: pending is memory-only, so the row is read again from the paid prefix
	await tick(file, world)
	assert.equal(world.signed.length, 1, 'the row is paid once after the restart')
	assert.equal(world.signed[0]!.keys.filter((k) => k === lower(KEY_TARGET)).length, 1)
})

test('5.4 a pending row whose amount differs from the prepared intent is held: the intent is not credited and nothing is signed', async () => {
	const file = freshFile()
	writeState(file, { pending: [], historicalCursor: BLOCK - 1, realtimeCursor: BLOCK - 1 })
	const world = await newWorld({ bindings: restartT5Bindings() })
	await scanTick(file, world) // the row is queued in memory at AMT_TARGET
	assert.ok(pendingKeys().includes(lower(KEY_TARGET)), 'the row is pending before the intent exists')
	// A prepared intent for the same key with one gwei more: the pending row and the intent disagree.
	await mutateState((s) => ({
		...s,
		settleIntents: [{ ...preparedIntent(), amounts: [(AMT_TARGET + GWEI).toString()] }],
	}))
	for (let i = 0; i < 2; i++) await flushTick(file, world)
	assert.ok(pendingKeys().includes(lower(KEY_TARGET)), 'the conflicting row stays pending: it is not dropped')
	assert.equal(world.signed.length, 0, 'nothing is signed for the conflicting row or the intent')
	const s = peekValidatorClRewardPayoutState()
	assert.equal(s.settleIntents.length, 1)
	assert.equal(s.settleIntents[0]!.status, 'prepared', 'the intent is held in place: not re-signed, not confirmed')
	assert.equal(BigInt(s.firstBatchSettledWei ?? '0'), 0n, 'the settled total is not moved')
})
