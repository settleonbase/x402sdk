/**
 * CL pay routing integration (r2.6 + Peter project-wallet lane).
 * Fixture blocks / beneficiaries are synthetic; host IPs and hostnames are forbidden.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { afterEach } from 'node:test'
import { ethers } from 'ethers'
import { MemGuardianStore, type GuardianChange, type GuardianCommit, type GuardianStore } from './guardianDb'
import { CONET_VALIDATOR_DEPOSIT_REDEEM } from '../chainAddresses'
import { paidThroughFor, v3Disk } from './clV3TestSeed.js'
import { withdrawalEventKey } from './vdrDualCursor.js'
import { CL_CNET_1E18, CL_MINING_POOL_ADDRESS, CL_PROJECT_WALLET_ADDRESS, type ClPayChainRead } from './clPayClassify'
import { ignoredSidecarPath } from './ignoredSidecar'
import { defaultProjectPubkeysFile, GUARDIAN_PROJECT_PUBKEYS_COUNT, GUARDIAN_PROJECT_PUBKEYS_SHA256 } from './clGuardianDriver'
import { loadProjectPubkeys } from './guardianSync'
import {
	__engHarnessEnterResidentSession,
	__engHarnessFlushLanesForTest,
	__engHarnessFlushPendingOnce,
	__engHarnessLeaveResidentSession,
	__engHarnessPayQueuePaused,
	__engHarnessPeekIgnoredSidecar,
	__engHarnessPeekLaneQueues,
	__engHarnessPinClPayRoutingAtStart,
	__engHarnessResolveVdrRedeemAddress,
	__engHarnessReclassifyIgnoredForTest,
	__engHarnessRefreshPayQueueGate,
	__engHarnessResetLaneQueuesForTest,
	__engHarnessResetStateCache,
	__engHarnessScanBlocks,
	__engHarnessScanLineStepForTest,
	__setFlushTestHooks,
	countPayQueue,
	markOldLabHoldsImported,
	markWithdrawNativeAdmitted,
	mutateState,
	payQueueGateAtStartFor,
	peekValidatorClRewardPayoutState,
	peekUnresolvedRows,
} from './validatorClRewardPayoutReporter.js'

const PROXY = ethers.getAddress('0xc71e246DD78B37C2fABc905D340932F28F503433')
const OTHER = ethers.getAddress('0x1111111111111111111111111111111111111111')
const BEN = ethers.getAddress('0x300775172ae56f301988C6eF583A8Ef5427A0DE2')
const BLOCK = 2_200_000
const PARENT = BLOCK - 1
const BLOCK_HASH = '0x' + 'a1'.repeat(32)
const PARENT_HASH = '0x' + 'a0'.repeat(32)
const GWEI = 10n ** 9n
const PKH_IN = '0x' + '11'.repeat(32)
const PKH_OUT = '0x' + '22'.repeat(32)

type RawBlock = { number: string; hash: string; parentHash?: string; withdrawals: Array<{ index: string; validatorIndex: string; address: string; amount: string }> }

const fixtureDirs: string[] = []
afterEach(() => {
	__engHarnessResetLaneQueuesForTest()
	__engHarnessResetStateCache()
	__setFlushTestHooks(null)
	delete process.env.CONET_CL_PROJECT_WALLET
	delete process.env.CONET_CL_MINING_POOL
	delete process.env.CONET_VALIDATOR_DEPOSIT_REDEEM
	delete process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE
	for (const dir of fixtureDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function freshFile(): string {
	__engHarnessResetStateCache()
	__engHarnessResetLaneQueuesForTest()
	const dir = mkdtempSync(path.join(process.env.VDR_TEST_TMP || tmpdir(), 'clpay-r26-'))
	fixtureDirs.push(dir)
	return path.join(dir, 'state.json')
}

function writeState(file: string, o: { historicalCursor: number; realtimeCursor: number; stop?: boolean }): void {
	const paidThrough = paidThroughFor(o.historicalCursor, [])
	__engHarnessResetStateCache()
	writeFileSync(file, JSON.stringify(v3Disk({ paidThrough, stop: o.stop })))
}

function upsert(validatorIndex: number, guardianId: bigint, beneficiary: string, pubkeyHash: string, stale = false): GuardianChange {
	return {
		kind: 'upsert',
		binding: {
			validatorIndex,
			pubkeyHash,
			guardianId,
			beneficiary: guardianId === 0n ? '' : beneficiary.toLowerCase(),
			stale,
		},
	}
}

async function makeStore(changes: GuardianChange[]): Promise<MemGuardianStore> {
	const store = new MemGuardianStore()
	await store.commit({
		H: { blockNumber: PARENT, blockHash: PARENT_HASH },
		snapshotComplete: true,
		changes,
		cursor: BLOCK,
		cursorHash: BLOCK_HASH,
	})
	for (const c of changes) {
		if (c.kind === 'upsert' && c.binding.guardianId !== 0n) rememberChainPkh(store, c.binding.guardianId, c.binding.pubkeyHash)
	}
	return store
}

/**
 * The pubkey hash the chain reports for a guardianId, per store. Defaults to the row's own hash when a test does not set one.
 * A test that wants a chain/ledger mismatch calls rememberChainPkh with a different hash.
 */
const chainPkhByStore = new WeakMap<MemGuardianStore, Map<string, string>>()
function rememberChainPkh(store: MemGuardianStore, gid: bigint, pubkeyHash: string): void {
	let m = chainPkhByStore.get(store)
	if (!m) {
		m = new Map()
		chainPkhByStore.set(store, m)
	}
	m.set(gid.toString(), pubkeyHash.toLowerCase())
}

/** One getNodeValidator answer for the world: pubkey hash, active and beneficiary, all from the same read (counted). */
function chainAnswer(world: World, gid: bigint): ClPayChainRead | null {
	const key = gid.toString()
	world.chainReads = (world.chainReads ?? 0) + 1
	const active = world.active.has(key) ? world.active.get(key)! : true
	if (active === null) return null
	return { pubkeyHash: chainPkhByStore.get(world.store)?.get(key) ?? PKH_IN, active, beneficiary: BEN }
}

function blockAt(n: number, hash: string, parentHash: string, rows: Array<{ index: number; validatorIndex: number; address: string; amountGwei: bigint }>): RawBlock {
	return {
		number: ethers.toQuantity(n),
		hash,
		parentHash,
		withdrawals: rows.map((r) => ({
			index: ethers.toQuantity(r.index),
			validatorIndex: ethers.toQuantity(r.validatorIndex),
			address: r.address.toLowerCase(),
			amount: ethers.toQuantity(r.amountGwei),
		})),
	}
}
const BLOCK1 = BLOCK + 1
const BLOCK1_HASH = '0x' + 'a2'.repeat(32)

function blockWith(rows: Array<{ index: number; validatorIndex: number; address: string; amountGwei: bigint }>): RawBlock {
	return {
		number: ethers.toQuantity(BLOCK),
		hash: BLOCK_HASH,
		parentHash: PARENT_HASH,
		withdrawals: rows.map((r) => ({
			index: ethers.toQuantity(r.index),
			validatorIndex: ethers.toQuantity(r.validatorIndex),
			address: r.address.toLowerCase(),
			amount: ethers.toQuantity(r.amountGwei),
		})),
	}
}

type World = {
	blocks: Map<number, RawBlock>
	head: number
	store: MemGuardianStore
	sends: Array<{ to: string; amount: bigint; eventKeys: readonly string[]; lane: string }>
	active: Map<string, boolean | null>
	/** VDR native balance seen by the lane flush (default 1e21 wei). */
	balance?: bigint
	/** Gas price the lane flush reads (default 0.03 Gwei). */
	gasPrice?: bigint
	/** Count of getNodeValidator reads taken through the chain hook. */
	chainReads?: number
}

function install(file: string, world: World, opts: { oldLab?: boolean; admitted?: boolean; projectHashes?: Set<string>; failLaneHoldWrites?: number } = {}) {
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE = file
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK = '0'
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_ESTIMATE_FROM = '0x' + '11'.repeat(20)
	__engHarnessEnterResidentSession()
	const provider = {
		async send(method: string, params: unknown[]) {
			if (method !== 'eth_getBlockByNumber') throw new Error(`unexpected rpc ${method}`)
			const n = Number(BigInt(String(params[0])))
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
			return { gasPrice: world.gasPrice ?? 30_000_000n, maxFeePerGas: null }
		},
		async getBalance(_addr: string) {
			return world.balance ?? 10n ** 21n
		},
		async getTransactionReceipt() {
			return null
		},
		async getTransaction() {
			return null
		},
		async getTransactionCount() {
			return 0
		},
	}
	const contract = {
		consumedRewardEventKey: async () => false,
		guardianIdBeneficiary: async () => BEN,
		getNodeValidator: async (gid: bigint) => {
			const key = gid.toString()
			const active = world.active.has(key) ? world.active.get(key)! : true
			if (active === null) throw new Error('active_read_failed')
			return { pubkey: '0x01', withdrawalBeneficiary: BEN, registeredAt: 1n, exitedAt: 0n, active }
		},
		settleNodeRewards: { estimateGas: async () => 100000n },
	}
	__setFlushTestHooks({
		provider,
		contract: () => contract,
		guardianStore: world.store,
		signerConfig: { socketPath: '/nonexistent-test-socket', keyArray: 'test-key-array' },
		signerStatus: async () => ({ ready: true, reason: 'test' }),
		signerSend: async () => {
			throw new Error('LEGACY_ROUTE_SELECTED')
		},
		clJob: {
			send: async () => undefined,
			read: async () => ({ status: 'UNKNOWN' as const, rows: [] }),
		},
		projectPubkeyHashes: opts.projectHashes ?? new Set([PKH_IN]),
		nodeValidator: (gid) => chainAnswer(world, gid),
		failLaneHoldWrites: opts.failLaneHoldWrites,
		oldLabHoldsImported: opts.oldLab ?? true,
		withdrawNativeAdmitted: opts.admitted ?? true,
		withdrawNativeSend: async (args) => {
			world.sends.push({ ...args })
			return { hash: '0x' + 'cd'.repeat(32), status: 1 }
		},
	})
	return { provider, contract }
}

test('nonVdrWithdrawalDropped', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 341n, BEN, PKH_IN)])
	const world: World = {
		blocks: new Map([
			[PARENT, { number: ethers.toQuantity(PARENT), hash: PARENT_HASH, withdrawals: [] }],
			[BLOCK, blockWith([{ index: 1, validatorIndex: 10, address: OTHER, amountGwei: 100n }])],
		]),
		head: BLOCK + 3,
		store,
		sends: [],
		active: new Map([['341', false]]),
	}
	const io = install(file, world)
	try {
		const r = await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		assert.equal(r.scanned.length, 0)
		assert.equal(r.unresolved.length, 0)
		assert.equal(__engHarnessPeekLaneQueues().pool.length, 0)
		assert.equal(__engHarnessPeekLaneQueues().project.length, 0)
		assert.equal(__engHarnessPeekIgnoredSidecar().keys.length, 0)
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('boundEntersPaymentArray', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 900n, BEN, PKH_OUT)])
	const amountGwei = 50n
	const world: World = {
		blocks: new Map([
			[PARENT, { number: ethers.toQuantity(PARENT), hash: PARENT_HASH, withdrawals: [] }],
			[BLOCK, blockWith([{ index: 7, validatorIndex: 10, address: PROXY, amountGwei }])],
		]),
		head: BLOCK + 3,
		store,
		sends: [],
		active: new Map([['900', true]]),
	}
	const io = install(file, world, { projectHashes: new Set([PKH_IN]) })
	try {
		const r = await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		assert.equal(r.scanned.length, 1)
		assert.equal(r.scanned[0]!.guardianId, 900n)
		assert.equal(r.scanned[0]!.amount, amountGwei * GWEI)
		assert.equal(__engHarnessPeekLaneQueues().project.length, 0)
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('boundOver1CnetIgnored', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 900n, BEN, PKH_OUT)])
	const amountGwei = CL_CNET_1E18 / GWEI + 1n
	const key = withdrawalEventKey(BLOCK, 7).toLowerCase()
	const world = worldFor(store, [blockWith([{ index: 7, validatorIndex: 10, address: PROXY, amountGwei }])], [['900', true]])
	const io = install(file, world)
	try {
		// The production scan step: it commits the cursors and folds B, so the B assertion below reads the real watermark.
		await __engHarnessScanLineStepForTest('historical', io.provider as unknown as ethers.JsonRpcProvider, io.contract as unknown as ethers.Contract, PROXY)
		assert.equal(peekUnresolvedRows().length, 0)
		const ignored = __engHarnessPeekIgnoredSidecar()
		assert.ok(ignored.keys.includes(key))
		assert.equal(ignored.reasons[key], 'bound_over_1cnet')
		assert.equal(countPayQueue(), 0)
		// Does not block B: unpaid lane/ignore are not unsettled pending.
		assert.equal(peekValidatorClRewardPayoutState().pending.length, 0)
		assert.ok((peekValidatorClRewardPayoutState().catchupPaidThrough?.block ?? 0) >= BLOCK, 'the ignored row does not hold B back')
		// Restart: memory caches dropped, the sidecar is read again; the ignored row is not in Q and stays ignored.
		__engHarnessResetLaneQueuesForTest()
		__engHarnessResetStateCache()
		__engHarnessEnterResidentSession()
		assert.equal(countPayQueue(), 0, 'after restart the ignored row is not counted in Q')
		assert.equal(__engHarnessPeekIgnoredSidecar().reasons[key], 'bound_over_1cnet', 'the ignore mark survives restart')
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('boundExactly1CnetPaid', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 900n, BEN, PKH_OUT)])
	const amountGwei = CL_CNET_1E18 / GWEI
	const world: World = {
		blocks: new Map([
			[PARENT, { number: ethers.toQuantity(PARENT), hash: PARENT_HASH, withdrawals: [] }],
			[BLOCK, blockWith([{ index: 7, validatorIndex: 10, address: PROXY, amountGwei }])],
		]),
		head: BLOCK + 3,
		store,
		sends: [],
		active: new Map([['900', true]]),
	}
	const io = install(file, world)
	try {
		const r = await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		assert.equal(r.scanned.length, 1)
		assert.equal(r.scanned[0]!.amount, CL_CNET_1E18)
		assert.equal(__engHarnessPeekIgnoredSidecar().keys.length, 0)
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('inListCurrentInactiveNonzeroBeneficiaryPaysProjectWallet', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 341n, BEN, PKH_IN)])
	const amountGwei = 100n
	const key = withdrawalEventKey(BLOCK, 3).toLowerCase()
	const world: World = {
		blocks: new Map([
			[PARENT, { number: ethers.toQuantity(PARENT), hash: PARENT_HASH, withdrawals: [] }],
			[BLOCK, blockWith([{ index: 3, validatorIndex: 10, address: PROXY, amountGwei }])],
		]),
		head: BLOCK + 3,
		store,
		sends: [],
		active: new Map([['341', false]]),
	}
	const io = install(file, world)
	try {
		const r = await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		assert.equal(r.scanned.length, 0)
		const lanes = __engHarnessPeekLaneQueues()
		assert.equal(lanes.project.length, 1)
		assert.equal(lanes.pool.length, 0)
		assert.equal(lanes.project[0]!.eventKey, key)
		assert.equal(lanes.project[0]!.amount, amountGwei * GWEI)
		// MUTATION kill: paying BEN / pool instead of project wallet.
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('inListInactiveZeroBeneficiaryStillPaysPool', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	// zero beneficiary binding with gid 0 / validUnbound path: use guardianId 0
	const store = await makeStore([upsert(10, 0n, '', PKH_IN)])
	const world: World = {
		blocks: new Map([
			[PARENT, { number: ethers.toQuantity(PARENT), hash: PARENT_HASH, withdrawals: [] }],
			[BLOCK, blockWith([{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: 100n }])],
		]),
		head: BLOCK + 3,
		store,
		sends: [],
		active: new Map(),
	}
	const io = install(file, world)
	try {
		await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		const lanes = __engHarnessPeekLaneQueues()
		assert.equal(lanes.pool.length, 1)
		assert.equal(lanes.project.length, 0)
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('projectWalletBatchOneWithdrawNative', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([
		upsert(10, 341n, BEN, PKH_IN),
		upsert(11, 342n, BEN, PKH_IN),
	])
	const world: World = {
		blocks: new Map([
			[PARENT, { number: ethers.toQuantity(PARENT), hash: PARENT_HASH, withdrawals: [] }],
			[
				BLOCK,
				blockWith([
					{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: 100n },
					{ index: 4, validatorIndex: 11, address: PROXY, amountGwei: 200n },
				]),
			],
		]),
		head: BLOCK + 3,
		store,
		sends: [],
		active: new Map([
			['341', false],
			['342', false],
		]),
	}
	const io = install(file, world)
	try {
		await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		assert.equal(__engHarnessPeekLaneQueues().project.length, 2)
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
		assert.equal(world.sends.length, 1)
		assert.equal(world.sends[0]!.lane, 'project_wallet')
		assert.equal(ethers.getAddress(world.sends[0]!.to), CL_PROJECT_WALLET_ADDRESS)
		assert.equal(world.sends[0]!.amount, 300n * GWEI)
		assert.equal(world.sends[0]!.eventKeys.length, 2)
		assert.equal(__engHarnessPeekLaneQueues().project.length, 0)
		const held = peekValidatorClRewardPayoutState().metrics.explicitHolds?.held ?? []
		assert.equal(held.length, 2)
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('projectWalletAtLeast1CnetIgnored', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 341n, BEN, PKH_IN)])
	const amountGwei = CL_CNET_1E18 / GWEI
	const key = withdrawalEventKey(BLOCK, 3).toLowerCase()
	const world: World = {
		blocks: new Map([
			[PARENT, { number: ethers.toQuantity(PARENT), hash: PARENT_HASH, withdrawals: [] }],
			[BLOCK, blockWith([{ index: 3, validatorIndex: 10, address: PROXY, amountGwei }])],
		]),
		head: BLOCK + 3,
		store,
		sends: [],
		active: new Map([['341', false]]),
	}
	const io = install(file, world)
	try {
		await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		assert.equal(__engHarnessPeekLaneQueues().project.length, 0)
		assert.equal(__engHarnessPeekIgnoredSidecar().reasons[key], 'project_exit_floor')
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('poolBatchOneWithdrawNative', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 0n, '', PKH_OUT)])
	const world: World = {
		blocks: new Map([
			[PARENT, { number: ethers.toQuantity(PARENT), hash: PARENT_HASH, withdrawals: [] }],
			[
				BLOCK,
				blockWith([
					{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: 40n },
					{ index: 4, validatorIndex: 10, address: PROXY, amountGwei: 60n },
				]),
			],
		]),
		head: BLOCK + 3,
		store,
		sends: [],
		active: new Map(),
	}
	const io = install(file, world, { projectHashes: new Set([PKH_IN]) })
	try {
		await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		assert.equal(__engHarnessPeekLaneQueues().pool.length, 2)
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
		assert.equal(world.sends.length, 1)
		assert.equal(world.sends[0]!.lane, 'pool')
		assert.equal(ethers.getAddress(world.sends[0]!.to), CL_MINING_POOL_ADDRESS)
		assert.equal(world.sends[0]!.amount, 100n * GWEI)
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('projectWalletPaidHoldSurvivesRestart', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 341n, BEN, PKH_IN)])
	const world: World = {
		blocks: new Map([
			[PARENT, { number: ethers.toQuantity(PARENT), hash: PARENT_HASH, withdrawals: [] }],
			[BLOCK, blockWith([{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: 100n }])],
		]),
		head: BLOCK + 3,
		store,
		sends: [],
		active: new Map([['341', false]]),
	}
	const io = install(file, world)
	try {
		await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
		const heldBefore = [...(peekValidatorClRewardPayoutState().metrics.explicitHolds?.held ?? [])].sort()
		assert.equal(heldBefore.length, 1)
		// Restart: drop memory caches and reload ledger.
		__engHarnessResetLaneQueuesForTest()
		__engHarnessResetStateCache()
		process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE = file
		__engHarnessEnterResidentSession()
		__setFlushTestHooks({
			provider: io.provider,
			contract: () => io.contract,
			guardianStore: store,
			signerConfig: { socketPath: '/nonexistent-test-socket', keyArray: 'test-key-array' },
			signerStatus: async () => ({ ready: true, reason: 'test' }),
			signerSend: async () => {
				throw new Error('LEGACY_ROUTE_SELECTED')
			},
			clJob: {
				send: async () => undefined,
				read: async () => ({ status: 'UNKNOWN' as const, rows: [] }),
			},
			projectPubkeyHashes: new Set([PKH_IN]),
			nodeValidator: (gid) => chainAnswer(world, gid),
			oldLabHoldsImported: true,
			withdrawNativeAdmitted: true,
			withdrawNativeSend: async (args) => {
				world.sends.push({ ...args })
				return { hash: '0x' + 'ee'.repeat(32), status: 1 }
			},
		})
		const heldAfter = [...(peekValidatorClRewardPayoutState().metrics.explicitHolds?.held ?? [])].sort()
		assert.deepEqual(heldAfter, heldBefore)
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
		assert.equal(world.sends.length, 1, 'held keys must not be paid again')
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('holdsWrittenOnlyAfterReceiptStatus1', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 341n, BEN, PKH_IN)])
	const world: World = {
		blocks: new Map([
			[PARENT, { number: ethers.toQuantity(PARENT), hash: PARENT_HASH, withdrawals: [] }],
			[BLOCK, blockWith([{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: 100n }])],
		]),
		head: BLOCK + 3,
		store,
		sends: [],
		active: new Map([['341', false]]),
	}
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE = file
	__engHarnessEnterResidentSession()
	const provider = {
		async send(method: string, params: unknown[]) {
			if (method !== 'eth_getBlockByNumber') throw new Error(`unexpected rpc ${method}`)
			return world.blocks.get(Number(BigInt(String(params[0])))) ?? null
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
			return { gasPrice: 30_000_000n, maxFeePerGas: null }
		},
		async getBalance() {
			return 10n ** 21n
		},
		async getTransactionReceipt() {
			return null
		},
		async getTransaction() {
			return null
		},
		async getTransactionCount() {
			return 0
		},
	}
	const contract = {
		consumedRewardEventKey: async () => false,
		guardianIdBeneficiary: async () => BEN,
		getNodeValidator: async () => ({ pubkey: '0x01', withdrawalBeneficiary: BEN, registeredAt: 1n, exitedAt: 0n, active: false }),
		settleNodeRewards: { estimateGas: async () => 100000n },
	}
	__setFlushTestHooks({
		provider,
		contract: () => contract,
		guardianStore: store,
		signerConfig: { socketPath: '/nonexistent-test-socket', keyArray: 'test-key-array' },
		signerStatus: async () => ({ ready: true, reason: 'test' }),
		signerSend: async () => {
			throw new Error('LEGACY_ROUTE_SELECTED')
		},
		clJob: {
			send: async () => undefined,
			read: async () => ({ status: 'UNKNOWN' as const, rows: [] }),
		},
		projectPubkeyHashes: new Set([PKH_IN]),
		nodeValidator: () => ({ pubkeyHash: PKH_IN, active: false, beneficiary: BEN }),
		oldLabHoldsImported: true,
		withdrawNativeAdmitted: true,
		withdrawNativeSend: async (args) => {
			world.sends.push({ ...args })
			return { hash: '0x' + 'ff'.repeat(32), status: 0 }
		},
	})
	try {
		await __engHarnessScanBlocks(provider, contract, PROXY, BLOCK, BLOCK, 'historical')
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
		assert.equal(world.sends.length, 1)
		assert.equal((peekValidatorClRewardPayoutState().metrics.explicitHolds?.held ?? []).length, 0)
		assert.equal(__engHarnessPeekLaneQueues().project.length, 1, 'queue kept when receipt status!=1')
		// MUTATION kill: writing holds before receipt status==1.
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('signerNotAdmittedDoesNotBroadcast', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 341n, BEN, PKH_IN)])
	const world: World = {
		blocks: new Map([
			[PARENT, { number: ethers.toQuantity(PARENT), hash: PARENT_HASH, withdrawals: [] }],
			[BLOCK, blockWith([{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: 100n }])],
		]),
		head: BLOCK + 3,
		store,
		sends: [],
		active: new Map([['341', false]]),
	}
	const io = install(file, world, { admitted: false, oldLab: true })
	try {
		await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
		assert.equal(world.sends.length, 0)
		assert.equal(__engHarnessPeekLaneQueues().project.length, 1)
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('stopDoesNotWithdrawNative', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT, stop: true })
	const store = await makeStore([upsert(10, 341n, BEN, PKH_IN)])
	const world: World = {
		blocks: new Map([
			[PARENT, { number: ethers.toQuantity(PARENT), hash: PARENT_HASH, withdrawals: [] }],
			[BLOCK, blockWith([{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: 100n }])],
		]),
		head: BLOCK + 3,
		store,
		sends: [],
		active: new Map([['341', false]]),
	}
	const io = install(file, world)
	try {
		await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		await mutateState((s) => ({
			...s,
			signerControl: { stop: true },
		}))
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
		assert.equal(world.sends.length, 0)
		assert.equal(__engHarnessPeekLaneQueues().project.length, 1)
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('projectWalletEnvOverrideMismatchRefusesStart', () => {
	process.env.CONET_CL_PROJECT_WALLET = BEN
	assert.throws(() => __engHarnessPinClPayRoutingAtStart(), /CL_PROJECT_WALLET_MISMATCH|refusing to start/)
	delete process.env.CONET_CL_PROJECT_WALLET
	process.env.CONET_CL_MINING_POOL = CL_PROJECT_WALLET_ADDRESS
	assert.throws(() => __engHarnessPinClPayRoutingAtStart(), /CL_MINING_POOL_MISMATCH|refusing to start/)
	delete process.env.CONET_CL_MINING_POOL
})

test('importGateOpensOnlyAfterMark', () => {
	__engHarnessResetLaneQueuesForTest()
	assert.equal(__engHarnessPeekLaneQueues().oldLabImported, false)
	markOldLabHoldsImported()
	assert.equal(__engHarnessPeekLaneQueues().oldLabImported, true)
	markWithdrawNativeAdmitted()
	assert.equal(__engHarnessPeekLaneQueues().withdrawNativeAdmitted, true)
})

test('ignoredSidecarPersistsBesideStateFile', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 900n, BEN, PKH_OUT)])
	const amountGwei = CL_CNET_1E18 / GWEI + 1n
	const world: World = {
		blocks: new Map([
			[PARENT, { number: ethers.toQuantity(PARENT), hash: PARENT_HASH, withdrawals: [] }],
			[BLOCK, blockWith([{ index: 7, validatorIndex: 10, address: PROXY, amountGwei }])],
		]),
		head: BLOCK + 3,
		store,
		sends: [],
		active: new Map([['900', true]]),
	}
	const io = install(file, world)
	try {
		await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		const side = ignoredSidecarPath(file)
		assert.ok(existsSync(side))
		const body = readFileSync(side, 'utf8')
		assert.match(body, /bound_over_1cnet/)
		assert.doesNotMatch(body, /38\.102|216\.225|conet\.network|host-/)
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

/** Hash of a fixture block: the named blocks above, and a height-derived hash for the empty filler blocks. */
function hashOfFixture(n: number): string {
	if (n === PARENT) return PARENT_HASH
	if (n === BLOCK) return BLOCK_HASH
	if (n === BLOCK1) return BLOCK1_HASH
	return '0x' + n.toString(16).padStart(64, '0')
}

/** A connected block map from PARENT to the head (BLOCK + 3), so the boundary lock and the finalized read see real blocks. */
function worldFor(store: MemGuardianStore, blocks: RawBlock[], active: Array<[string, boolean | null]> = []): World {
	const given = new Map<number, RawBlock>()
	for (const b of blocks) given.set(Number(BigInt(b.number)), b)
	const map = new Map<number, RawBlock>()
	for (let n = PARENT; n <= BLOCK + 3; n++) {
		const b = given.get(n)
		if (b) map.set(n, b)
		else map.set(n, { number: ethers.toQuantity(n), hash: hashOfFixture(n), parentHash: hashOfFixture(n - 1), withdrawals: [] })
	}
	if (!given.has(PARENT)) map.set(PARENT, { number: ethers.toQuantity(PARENT), hash: PARENT_HASH, withdrawals: [] })
	return { blocks: map, head: BLOCK + 3, store, sends: [], active: new Map(active) }
}

test('listCountOrHashOrPoolMismatchRefusesStart (startup pins)', () => {
	const real = defaultProjectPubkeysFile()
	assert.doesNotThrow(() => loadProjectPubkeys(real, GUARDIAN_PROJECT_PUBKEYS_SHA256, GUARDIAN_PROJECT_PUBKEYS_COUNT))
	assert.throws(() => loadProjectPubkeys(real, GUARDIAN_PROJECT_PUBKEYS_SHA256, GUARDIAN_PROJECT_PUBKEYS_COUNT - 1), 'count')
	assert.throws(() => loadProjectPubkeys(real, '0'.repeat(64), GUARDIAN_PROJECT_PUBKEYS_COUNT), 'digest')
	const dir = mkdtempSync(path.join(process.env.VDR_TEST_TMP || tmpdir(), 'clpay-pin-'))
	fixtureDirs.push(dir)
	const tampered = path.join(dir, 'pubkeys.json')
	writeFileSync(tampered, readFileSync(real, 'utf8') + '\n')
	const prev = process.env.CONET_CL_PROJECT_PUBKEYS_FILE
	process.env.CONET_CL_PROJECT_PUBKEYS_FILE = tampered
	try {
		assert.throws(() => __engHarnessPinClPayRoutingAtStart(), 'a list that fails the pinned digest refuses start')
	} finally {
		if (prev === undefined) delete process.env.CONET_CL_PROJECT_PUBKEYS_FILE
		else process.env.CONET_CL_PROJECT_PUBKEYS_FILE = prev
	}
	process.env.CONET_CL_MINING_POOL = CL_PROJECT_WALLET_ADDRESS
	assert.throws(() => __engHarnessPinClPayRoutingAtStart(), /CL_MINING_POOL_MISMATCH|refusing to start/)
	delete process.env.CONET_CL_MINING_POOL
	assert.doesNotThrow(() => __engHarnessPinClPayRoutingAtStart())
})

test('activeReadAtClassifyNotFromDb: the chain is read at each classification', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 341n, BEN, PKH_IN)])
	const world = worldFor(store, [
		blockWith([{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: 100n }]),
		blockAt(BLOCK1, BLOCK1_HASH, BLOCK_HASH, [{ index: 8, validatorIndex: 10, address: PROXY, amountGwei: 100n }]),
	], [['341', false]])
	const io = install(file, world)
	try {
		await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		assert.equal(__engHarnessPeekLaneQueues().project.length, 1, 'inactive in list: project wallet lane')
		const reads = world.chainReads ?? 0
		assert.ok(reads >= 1, 'the chain is read at classification')
		world.active.set('341', true)
		await store.commit({ changes: [], cursor: BLOCK1, cursorHash: BLOCK1_HASH, snapshotComplete: true })
		const second = await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK1, BLOCK1, 'historical')
		assert.equal(second.scanned.length, 1, 'the new chain answer (active) binds the second row')
		assert.equal(second.scanned[0]!.guardianId, 341n)
		assert.ok((world.chainReads ?? 0) > reads, 'a fresh read was taken for the second row')
		assert.equal(__engHarnessPeekLaneQueues().project.length, 1, 'the first row keeps its own classification')
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('projectPubkeyNotASyncBinding: list membership creates no binding and no payment', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([])
	const world = worldFor(store, [blockWith([{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: 100n }])])
	const io = install(file, world, { projectHashes: new Set([PKH_IN]) })
	try {
		const r = await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		assert.equal(r.scanned.length, 0)
		assert.equal(__engHarnessPeekLaneQueues().pool.length, 1, 'no binding: validator unknown, pool')
		assert.equal(__engHarnessPeekLaneQueues().project.length, 0)
		assert.equal(store.peekBinding(10), null, 'the list adds no binding')
		assert.equal((await store.resolve(10, BLOCK)).kind, 'unknown')
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

/** Shared setup for the ignore re-judgement tests: an exactly-1-CNET unregistered row (ignored) above B, and optionally a 0.5-CNET
 * unregistered row in the same block whose pool-lane payment holds B at the block before it. */
async function ignoreSetup(withBlocker: boolean) {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 0n, '', PKH_OUT), upsert(12, 0n, '', '0x' + '33'.repeat(32))])
	const rows = [{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: CL_CNET_1E18 / GWEI }]
	if (withBlocker) rows.push({ index: 4, validatorIndex: 12, address: PROXY, amountGwei: 500_000_000n })
	const world = worldFor(store, [blockWith(rows)], [['900', true]])
	const io = install(file, world, { projectHashes: new Set([PKH_IN]) })
	const key = withdrawalEventKey(BLOCK, 3).toLowerCase()
	return { file, store, world, io, key }
}

test('ignoredBecomesBoundThenPaid: an ignored row above B is re-judged when it becomes an active payee (PM ruling 8)', async () => {
	const { store, io, key } = await ignoreSetup(true)
	try {
		await __engHarnessScanLineStepForTest('historical', io.provider as unknown as ethers.JsonRpcProvider, io.contract as unknown as ethers.Contract, PROXY)
		assert.equal(__engHarnessPeekIgnoredSidecar().reasons[key], 'pool_exit_floor')
		assert.equal(peekValidatorClRewardPayoutState().catchupPaidThrough?.block, PARENT, 'the pool row keeps B at the block before')
		await store.commit({ changes: [upsert(10, 900n, BEN, PKH_OUT)], cursor: BLOCK, cursorHash: BLOCK_HASH, snapshotComplete: true })
		rememberChainPkh(store, 900n, PKH_OUT)
		await __engHarnessReclassifyIgnoredForTest(io.contract as unknown as ethers.Contract)
		const pending = peekValidatorClRewardPayoutState().pending.filter((p) => p.eventKey.toLowerCase() === key)
		assert.equal(pending.length, 1, 'the re-judged row enters the payment array')
		assert.equal(pending[0]!.guardianId, '900')
		assert.equal(__engHarnessPeekIgnoredSidecar().keys.includes(key), false, 'the ignore mark is cleared')
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('ignoredAtOrBelowBNotRescanned: once B has passed the block, the ignore mark is final (PM ruling 8)', async () => {
	const { store, io, key } = await ignoreSetup(false)
	try {
		await __engHarnessScanLineStepForTest('historical', io.provider as unknown as ethers.JsonRpcProvider, io.contract as unknown as ethers.Contract, PROXY)
		const paidThrough = peekValidatorClRewardPayoutState().catchupPaidThrough?.block ?? 0
		assert.ok(paidThrough >= BLOCK, 'the ignored row does not hold B back')
		await store.commit({ changes: [upsert(10, 900n, BEN, PKH_OUT)], cursor: BLOCK, cursorHash: BLOCK_HASH, snapshotComplete: true })
		rememberChainPkh(store, 900n, PKH_OUT)
		await __engHarnessReclassifyIgnoredForTest(io.contract as unknown as ethers.Contract)
		assert.equal(peekValidatorClRewardPayoutState().pending.filter((p) => p.eventKey.toLowerCase() === key).length, 0)
		assert.equal(__engHarnessPeekIgnoredSidecar().reasons[key], 'pool_exit_floor', 'the mark is not re-judged at or below B')
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('poolBalanceShortfallDoesNotSend: pool and project-wallet totals are judged together (PM ruling 4)', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 0n, '', PKH_OUT), upsert(11, 341n, BEN, PKH_IN)])
	const SIX_TENTHS = 600_000_000n
	const world = worldFor(
		store,
		[
			blockWith([
				{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: SIX_TENTHS },
				{ index: 4, validatorIndex: 11, address: PROXY, amountGwei: SIX_TENTHS },
			]),
		],
		[['341', false]]
	)
	world.balance = CL_CNET_1E18
	const io = install(file, world)
	const lanes = io.provider as unknown as ethers.JsonRpcProvider
	try {
		await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		assert.equal(__engHarnessPeekLaneQueues().pool.length, 1)
		assert.equal(__engHarnessPeekLaneQueues().project.length, 1)
		await __engHarnessFlushLanesForTest(lanes, PROXY)
		assert.equal(world.sends.length, 0, 'each lane fits alone, the 1.2 CNET total exceeds the 1 CNET balance: neither is sent')
		assert.equal((peekValidatorClRewardPayoutState().metrics.explicitHolds?.held ?? []).length, 0, 'no holds are written')
		assert.equal(__engHarnessPeekLaneQueues().pool.length + __engHarnessPeekLaneQueues().project.length, 2)
		world.balance = 2n * CL_CNET_1E18
		await __engHarnessFlushLanesForTest(lanes, PROXY)
		assert.equal(world.sends.length, 2)
		assert.deepEqual(world.sends.map((s) => s.lane).sort(), ['pool', 'project_wallet'])
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('laneGasForceOncePerSpan: a continuous high-gas span forces one send, and the next span waits again (PM ruling 5)', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 0n, '', PKH_OUT)])
	const BLOCK1_ROWS = [{ index: 8, validatorIndex: 10, address: PROXY, amountGwei: 60n }]
	const world = worldFor(store, [
		blockWith([{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: 40n }]),
		blockAt(BLOCK1, BLOCK1_HASH, BLOCK_HASH, BLOCK1_ROWS),
	])
	world.gasPrice = 30_000_001n
	const io = install(file, world, { projectHashes: new Set([PKH_IN]) })
	const lanes = io.provider as unknown as ethers.JsonRpcProvider
	const realNow = Date.now
	let t = 1_700_000_000_000
	Date.now = () => t
	try {
		await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		await __engHarnessFlushLanesForTest(lanes, PROXY)
		assert.equal(world.sends.length, 0, 'high gas: the span starts and waits')
		t += 299_000
		await __engHarnessFlushLanesForTest(lanes, PROXY)
		assert.equal(world.sends.length, 0, 'still inside the 300 s wait')
		t += 2_000
		await __engHarnessFlushLanesForTest(lanes, PROXY)
		assert.equal(world.sends.length, 1, 'after 300 s the span forces one send')
		await store.commit({ changes: [], cursor: BLOCK1, cursorHash: BLOCK1_HASH, snapshotComplete: true })
		await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK1, BLOCK1, 'historical')
		t += 1_000
		await __engHarnessFlushLanesForTest(lanes, PROXY)
		assert.equal(world.sends.length, 1, 'the same span does not force a second time (the timer was reset and the span is marked)')
		world.gasPrice = 30_000_000n
		t += 1_000
		await __engHarnessFlushLanesForTest(lanes, PROXY)
		assert.equal(world.sends.length, 2, 'at 0.03 Gwei the lane continues and sends the rest')
	} finally {
		Date.now = realNow
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('stopStillPromotesBoundToArray: STOP promotes a parked row that became bound, and withdraws nothing', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT, stop: true })
	const store = await makeStore([upsert(10, 900n, BEN, PKH_OUT, true)])
	rememberChainPkh(store, 900n, PKH_OUT)
	const world = worldFor(store, [blockWith([{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: 100n }])], [['900', true]])
	const io = install(file, world)
	try {
		await __engHarnessScanLineStepForTest('historical', io.provider as unknown as ethers.JsonRpcProvider, io.contract as unknown as ethers.Contract, PROXY)
		assert.equal(peekUnresolvedRows().length, 1, 'the stale out-of-list row is parked while STOP is closed')
		await store.commit({ changes: [upsert(10, 900n, BEN, PKH_OUT, false)], cursor: BLOCK, cursorHash: BLOCK_HASH, snapshotComplete: true })
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
		// A promoted copy stays in the sidecar until its payment is terminal (the 5.4 contract), so the sidecar still holds it.
		assert.equal(peekValidatorClRewardPayoutState().pending.length, 1, 'STOP still promotes the parked row into the payment array')
		assert.equal(peekUnresolvedRows().length, 1, 'the promoted copy stays in the sidecar until terminal')
		assert.equal(world.sends.length, 0, 'nothing is withdrawn while STOP is closed')
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('queuePause5000Resume4000RealtimeContinues: hysteresis, start gate, and realtime keeps scanning (PM ruling 6)', async () => {
	assert.equal(payQueueGateAtStartFor(5000), true)
	assert.equal(payQueueGateAtStartFor(4500), true, 'at start, 4000–4999 begins paused (conservative side)')
	assert.equal(payQueueGateAtStartFor(3999), false)
	// The fixture first: freshFile and writeState reset the gate, so the gate sequence below runs after them.
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 0n, '', PKH_OUT)])
	const world = worldFor(store, [blockWith([{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: 100n }])])
	const io = install(file, world, { projectHashes: new Set([PKH_IN]) })
	try {
		assert.equal(__engHarnessRefreshPayQueueGate(5000, 'historical-scan'), true)
		assert.equal(__engHarnessRefreshPayQueueGate(4500, 'historical-scan'), true, 'between the lines the gate keeps its state')
		assert.equal(__engHarnessRefreshPayQueueGate(3999, 'flush'), false)
		assert.equal(__engHarnessRefreshPayQueueGate(4500, 'historical-scan'), false, 'between the lines a running gate keeps running')
		assert.equal(__engHarnessRefreshPayQueueGate(5000, 'realtime'), true, 'realtime pushes Q over the pause and raises the alert')
		assert.equal(__engHarnessPayQueuePaused(), true)
		// The realtime cursor is the follow scan's own position; history below it belongs to the historical catch-up, so the check is
		// that the realtime step runs (advances its cursor) while the catch-up is paused.
		const before = peekValidatorClRewardPayoutState().realtimeCursor
		await __engHarnessScanLineStepForTest('realtime', io.provider as unknown as ethers.JsonRpcProvider, io.contract as unknown as ethers.Contract, PROXY)
		assert.ok(peekValidatorClRewardPayoutState().realtimeCursor > before, 'the realtime scan runs while the catch-up is paused')
		// The realtime refresh recomputes the gate from the real queue (0 in this fixture, below the resume line), so it resumes; the
		// step itself ran with the gate paused, which the assertions above established.
		assert.equal(__engHarnessPayQueuePaused(), false, 'the realtime refresh uses the real Q (0), which is below the resume line')
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('parkedMirrorNotDoubleCounted: a parked row is one unit of Q', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 900n, BEN, PKH_OUT, true)])
	const world = worldFor(store, [blockWith([{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: 100n }])], [['900', true]])
	const io = install(file, world)
	try {
		await __engHarnessScanLineStepForTest('historical', io.provider as unknown as ethers.JsonRpcProvider, io.contract as unknown as ethers.Contract, PROXY)
		assert.equal(peekUnresolvedRows().length, 1, 'the stale out-of-list row is parked in the sidecar')
		assert.equal(countPayQueue(), 1, 'the parked row counts once, sidecar and exception mirror together')
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('reviewHoldCountedInPayQueue: an unclosed review_hold intent counts in Q (PM ruling 7)', () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	// peekValidatorClRewardPayoutState reads the path in the environment, as install() sets it.
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE = file
	const state = peekValidatorClRewardPayoutState()
	const before = countPayQueue({ ...state, settleIntents: [] } as typeof state)
	const after = countPayQueue({ ...state, settleIntents: [{ status: 'review_hold' }] as unknown as typeof state.settleIntents } as typeof state)
	assert.equal(after - before, 1)
})

test('outOfListActiveBeneficiaryPaysReal: an out-of-list active beneficiary enters the payment array through the chain read', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 900n, BEN, PKH_OUT)])
	const world = worldFor(store, [blockWith([{ index: 7, validatorIndex: 10, address: PROXY, amountGwei: 50n }])], [['900', true]])
	const io = install(file, world, { projectHashes: new Set([PKH_IN]) })
	try {
		const r = await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		assert.equal(r.scanned.length, 1)
		assert.equal(r.scanned[0]!.guardianId, 900n)
		assert.ok((world.chainReads ?? 0) >= 1)
		assert.equal(__engHarnessPeekLaneQueues().pool.length, 0)
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('chainPubkeyMismatchInListPools: a chain pubkey that is not the row pubkey is stale (PM ruling 3)', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 341n, BEN, PKH_IN)])
	rememberChainPkh(store, 341n, PKH_OUT)
	const world = worldFor(store, [blockWith([{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: 100n }])], [['341', true]])
	const io = install(file, world, { projectHashes: new Set([PKH_IN]) })
	try {
		const r = await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		assert.equal(r.scanned.length, 0, 'the mismatched chain answer does not bind')
		assert.equal(__engHarnessPeekLaneQueues().pool.length, 1, 'in list: pool')
		assert.equal(__engHarnessPeekLaneQueues().project.length, 0)
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('poolPaidHoldSurvivesRestart: a paid pool batch is held and not paid again after a restart', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 0n, '', PKH_OUT)])
	const world = worldFor(store, [blockWith([{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: 100n }])])
	const io = install(file, world, { projectHashes: new Set([PKH_IN]) })
	try {
		await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
		assert.equal(world.sends.length, 1)
		const heldBefore = [...(peekValidatorClRewardPayoutState().metrics.explicitHolds?.held ?? [])].sort()
		assert.equal(heldBefore.length, 1)
		__engHarnessResetLaneQueuesForTest()
		__engHarnessResetStateCache()
		process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE = file
		__engHarnessEnterResidentSession()
		__setFlushTestHooks({
			provider: io.provider,
			contract: () => io.contract,
			guardianStore: store,
			signerConfig: { socketPath: '/nonexistent-test-socket', keyArray: 'test-key-array' },
			signerStatus: async () => ({ ready: true, reason: 'test' }),
			signerSend: async () => {
				throw new Error('LEGACY_ROUTE_SELECTED')
			},
			clJob: {
				send: async () => undefined,
				read: async () => ({ status: 'UNKNOWN' as const, rows: [] }),
			},
			projectPubkeyHashes: new Set([PKH_IN]),
			nodeValidator: (gid) => chainAnswer(world, gid),
			oldLabHoldsImported: true,
			withdrawNativeAdmitted: true,
			withdrawNativeSend: async (args) => {
				world.sends.push({ ...args })
				return { hash: '0x' + 'ee'.repeat(32), status: 1 }
			},
		})
		const heldAfter = [...(peekValidatorClRewardPayoutState().metrics.explicitHolds?.held ?? [])].sort()
		assert.deepEqual(heldAfter, heldBefore)
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
		assert.equal(world.sends.length, 1, 'held pool keys are not paid again')
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

// --- r2.6 review fix: canonical VDR (M1), one-snapshot binding read (M2), lane dedupe and holds retry (M4) ---

test('vdrRedeemEnvOtherAddressRefusesStart: a VDR environment value other than the canonical address refuses start (M1)', () => {
	const other = '0x' + '5a'.repeat(20)
	process.env.CONET_VALIDATOR_DEPOSIT_REDEEM = other
	assert.throws(
		() => __engHarnessPinClPayRoutingAtStart(),
		(error: unknown) => {
			const message = (error as Error).message
			assert.match(message, /\[reason=CONET_VALIDATOR_DEPOSIT_REDEEM_MISMATCH\]/, message)
			assert.equal(message.toLowerCase().includes('5a5a5a'), false, 'the refusal never echoes the configured value')
			return true
		},
	)
})

test('vdrRedeemEnvCanonicalStarts: the canonical address in any letter case starts; unset resolves to the constant (M1)', () => {
	process.env.CONET_VALIDATOR_DEPOSIT_REDEEM = CONET_VALIDATOR_DEPOSIT_REDEEM.toLowerCase()
	assert.doesNotThrow(() => __engHarnessPinClPayRoutingAtStart())
	assert.equal(__engHarnessResolveVdrRedeemAddress(), CONET_VALIDATOR_DEPOSIT_REDEEM)
	process.env.CONET_VALIDATOR_DEPOSIT_REDEEM = CONET_VALIDATOR_DEPOSIT_REDEEM
	assert.doesNotThrow(() => __engHarnessPinClPayRoutingAtStart())
	delete process.env.CONET_VALIDATOR_DEPOSIT_REDEEM
	assert.equal(__engHarnessResolveVdrRedeemAddress(), CONET_VALIDATOR_DEPOSIT_REDEEM)
	assert.doesNotThrow(() => __engHarnessPinClPayRoutingAtStart())
})

/**
 * A store whose first read is followed by a commit: the commit lands between the two reads of a split resolve-then-peek path.
 * The production path reads both answers in one synchronous step, so the classification stays on one snapshot (M2).
 */
class InterleavedStore implements GuardianStore {
	private landed = false
	constructor(
		private readonly before: MemGuardianStore,
		private readonly after: MemGuardianStore
	) {}
	async resolve(validatorIndex: number, atBlock: number) {
		const r = await this.before.resolve(validatorIndex, atBlock)
		this.landed = true
		return r
	}
	peekBinding(validatorIndex: number) {
		return (this.landed ? this.after : this.before).peekBinding(validatorIndex)
	}
	resolveWithBinding(validatorIndex: number, atBlock: number) {
		return this.before.resolveWithBinding(validatorIndex, atBlock)
	}
	status() {
		return this.before.status()
	}
	async commit(batch: GuardianCommit): Promise<void> {
		await this.before.commit(batch)
	}
}

test('resolutionAndBindingComeFromOneSnapshot: a commit between two reads cannot mix two states (M2)', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const before = await makeStore([upsert(10, 341n, BEN, PKH_IN)])
	const after = await makeStore([upsert(10, 900n, BEN, PKH_OUT)])
	const store = new InterleavedStore(before, after)
	const world = worldFor(store as unknown as MemGuardianStore, [blockWith([{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: 100n }])], [['341', true], ['900', true]])
	const io = install(file, world, { projectHashes: new Set([PKH_IN]) })
	try {
		const r = await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		assert.equal(r.scanned.length, 1, 'judged on one snapshot: bound to 341, the state before the commit (a mixed read would retry as stale)')
		assert.equal(r.scanned[0]!.guardianId, 341n)
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('laneHeldKeyRescanNotQueued: a key already held is not queued again by a rescan (M4)', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 0n, '', PKH_OUT)])
	const world = worldFor(store, [blockWith([{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: 100n }])])
	const io = install(file, world, { projectHashes: new Set([PKH_IN]) })
	try {
		await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
		assert.equal(world.sends.length, 1, 'the lane pays once')
		assert.equal(peekValidatorClRewardPayoutState().metrics.explicitHolds?.held?.length ?? 0, 1, 'the holds are written')
		await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		assert.equal(__engHarnessPeekLaneQueues().pool.length, 0, 'the held key does not re-enter the pool lane')
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
		assert.equal(world.sends.length, 1, 'the held key is not withdrawn again')
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('laneHoldsWriteFailureNotResent: a failed holds write after a receipt does not resend withdrawNative; the write is retried alone (M4)', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 0n, '', PKH_OUT)])
	const world = worldFor(store, [blockWith([{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: 100n }])])
	const io = install(file, world, { projectHashes: new Set([PKH_IN]), failLaneHoldWrites: 1 })
	try {
		await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
		assert.equal(world.sends.length, 1, 'the receipt is in: one withdrawNative')
		assert.equal(__engHarnessPeekLaneQueues().pool.length, 0, 'the receipted rows leave the queue')
		assert.equal(__engHarnessPeekLaneQueues().receiptHolds.length, 1, 'the holds write failed: the rows wait for it')
		assert.equal(peekValidatorClRewardPayoutState().metrics.explicitHolds?.held?.length ?? 0, 0, 'no holds yet')
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
		assert.equal(world.sends.length, 1, 'the retry writes the holds only: withdrawNative is not sent again')
		assert.equal(__engHarnessPeekLaneQueues().receiptHolds.length, 0)
		assert.equal(peekValidatorClRewardPayoutState().metrics.explicitHolds?.held?.length ?? 0, 1, 'the holds are written on the retry')
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})

test('laneQueuedKeyHeldBeforeFlushNotSent: a queued key that becomes held before the flush is dropped, not withdrawn (M4)', async () => {
	const file = freshFile()
	writeState(file, { historicalCursor: PARENT, realtimeCursor: PARENT })
	const store = await makeStore([upsert(10, 0n, '', PKH_OUT)])
	const world = worldFor(store, [blockWith([{ index: 3, validatorIndex: 10, address: PROXY, amountGwei: 100n }])])
	const io = install(file, world, { projectHashes: new Set([PKH_IN]) })
	try {
		await __engHarnessScanBlocks(io.provider, io.contract, PROXY, BLOCK, BLOCK, 'historical')
		assert.equal(__engHarnessPeekLaneQueues().pool.length, 1)
		const key = withdrawalEventKey(BLOCK, 3).toLowerCase()
		await mutateState((s) => ({
			...s,
			metrics: { ...s.metrics, explicitHolds: { version: 1, frozen: [], held: [key] } },
		}))
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
		assert.equal(world.sends.length, 0, 'a held key is not withdrawn')
		assert.equal(__engHarnessPeekLaneQueues().pool.length, 0, 'and it leaves the queue')
	} finally {
		__setFlushTestHooks(null)
		__engHarnessLeaveResidentSession()
	}
})
