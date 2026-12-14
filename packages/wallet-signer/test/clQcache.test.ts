import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { AbiCoder, Interface, Transaction, getAddress, keccak256, toQuantity, toUtf8Bytes, zeroPadValue } from 'ethers'
import {
	CL_POOL_CHAIN_ID,
	ClSignerPool,
	normalizeClSignerPoolConfig,
	type ClLaneReadiness,
	type ClSignerPoolDeps,
} from '../src/clSignerPool'
import { ClReplenisher, type ClReplenisherDeps } from '../src/clReplenisher'
import { WalletCluster } from '../src/walletCluster'
import { ErrorCode, SignerError, denied } from '../src/errors'
import { loadConfig } from '../src/config'
import { CL_CHAIN_ID, CL_JOB_VERSION, clJobFingerprint, clJobSourceRows, initializeClAdmission } from '../src/clAdmission'
import type { GuardedClIngress } from '../src/clPaymentIngress'
import { HdRoot, mnemonicToEntropyBytes, newMnemonic } from '../src/hd'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, saveRegistry, signRegistry } from '../src/registry'
import { SignerService } from '../src/service'
import { createVaultJson } from '../src/vault'

const CHILD_SCENARIO = process.env.CL_QCACHE_CHILD_SCENARIO
const runTest: typeof test = (CHILD_SCENARIO ? (() => undefined) : test) as unknown as typeof test

const ABI = new Interface([
	'function redeemAdmins(address) view returns (bool)',
	'function admins(address) view returns (bool)',
])
const CONTRACT = getAddress(zeroPadValue('0x99', 20))
const PM = getAddress(zeroPadValue('0x50', 20))
const FUNDED = 100n
const LOW = 1n

function deferred<T>() {
	let resolve!: (value: T) => void
	let reject!: (reason?: unknown) => void
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
	return { promise, resolve, reject }
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitUntil(check: () => boolean, ms = 3_000): Promise<void> {
	const end = Date.now() + ms
	while (!check() && Date.now() < end) await sleep(10)
	if (!check()) throw new Error('waitUntil timeout')
}

async function awaitBounded<T>(label: string, promise: Promise<T>, ms = 5_000): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					reject(new assert.AssertionError({
						message: `${label} timed out after ${ms}ms: 疑似等待不返回`,
						operator: 'fail',
					}))
				}, ms)
			}),
		])
	} finally {
		if (timer) clearTimeout(timer)
	}
}

async function awaitConditionBounded(label: string, check: () => boolean, ms = 5_000): Promise<void> {
	const end = Date.now() + ms
	while (!check() && Date.now() < end) await sleep(10)
	if (!check()) assert.fail(`${label} timed out after ${ms}ms: 疑似等待不返回`)
}

async function awaitClusterRunBounded<T>(
	label: string,
	cluster: WalletCluster,
	key: string,
	promise: Promise<T>,
	ms = 5_000,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					const err = new assert.AssertionError({
						message: `${label} timed out after ${ms}ms: 疑似等待不返回`,
						operator: 'fail',
					})
					cluster.failQueued(key, err)
					reject(err)
				}, ms)
			}),
		])
	} finally {
		if (timer) clearTimeout(timer)
	}
}

type WalletFacts = { admin: boolean; redeemAdmin: boolean; balance: bigint }

function createPoolHarness(
	t: TestContext,
	count: number,
	facts: Record<string, WalletFacts>,
	overrides: Partial<ClSignerPoolDeps> & {
		onRpc?: (method: string, params: unknown[]) => Promise<unknown> | unknown
		roleRead?: (wallet: string, role: 'admin' | 'redeemAdmin') => Promise<boolean>
		balanceRead?: (wallet: string) => Promise<bigint>
	} = {},
) {
	const dir = mkdtempSync(join(tmpdir(), 'cl-qcache-pool-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const addresses = Array.from({ length: count }, (_v, idx) => getAddress(zeroPadValue(`0x${(0x20 + idx).toString(16)}`, 20)))
	let inFlight = 0
	let maxInFlight = 0
	const calls: Array<{ method: string; wallet?: string; role?: 'admin' | 'redeemAdmin' }> = []
	const laneEvents: ClLaneReadiness[] = []
	const config = normalizeClSignerPoolConfig({
		client: 'cl-qcache-client',
		keyArray: 'cl_qcache',
		contract: CONTRACT,
		minWallets: Math.min(2, count),
		maxWallets: count,
		growAtPending: count,
		minGasBalanceWei: '10',
		maxGrantGasPriceWei: '30000000',
	})!

	const deps: ClSignerPoolDeps = {
		registry: () => ({ account: 0, addresses: [...addresses], children: addresses.map((_a, idx) => idx) }),
		derive: (_account, child) => addresses[child]!,
		reserve: async (_account, pos) => ({ child: pos, address: addresses[pos]!, requestId: `cl:0:${pos}` }),
		confirm: () => undefined,
		activate: async () => undefined,
		provider: () => ({
			send: async (method: string, params: unknown[]) => {
				inFlight++
				maxInFlight = Math.max(maxInFlight, inFlight)
				try {
					if (overrides.onRpc) {
						const custom = await overrides.onRpc(method, params)
						if (custom !== undefined) return custom
					}
					if (method === 'eth_chainId') {
						calls.push({ method })
						return toQuantity(CL_POOL_CHAIN_ID)
					}
					if (method === 'eth_call') {
						const parsed = ABI.parseTransaction({ data: String((params[0] as { data: string }).data) })!
						const wallet = getAddress(parsed.args[0] as string)
						const role = parsed.name === 'admins' ? 'admin' : 'redeemAdmin'
						calls.push({ method, wallet, role })
						const val = overrides.roleRead
							? await overrides.roleRead(wallet, role)
							: (facts[wallet.toLowerCase()]?.[role] ?? false)
						return `0x${'0'.repeat(63)}${val ? '1' : '0'}`
					}
					if (method === 'eth_getBalance') {
						const wallet = getAddress(String(params[0]))
						calls.push({ method, wallet })
						const val = overrides.balanceRead
							? await overrides.balanceRead(wallet)
							: (facts[wallet.toLowerCase()]?.balance ?? LOW)
						return toQuantity(val)
					}
					throw new Error(`unexpected method ${method}`)
				} finally {
					inFlight--
				}
			},
			estimateGas: async () => 45_000n,
			getTransactionReceipt: async () => null,
		}),
		pm: () => PM,
		getGrant: () => undefined,
		sendGrant: async () => { throw new Error('unused') },
		grantAdmin: async () => { throw new Error('unused') },
		fund: async () => undefined,
		onActive: overrides.onActive ?? (() => undefined),
		onFactLaneReady: (lane) => {
			laneEvents.push(lane)
			overrides.onFactLaneReady?.(lane)
		},
		signQueue: () => 0,
		canManage: () => true,
		audit: () => undefined,
		...overrides,
	}

	const pool = new ClSignerPool(config, join(dir, 'pool.jsonl'), deps)
	return { pool, addresses, calls, laneEvents, maxInFlight: () => maxInFlight }
}

runTest('(a) parallel 3-fact recovery without hasMember skip and per-lane read-and-advance qualification', async (t) => {
	const addresses = Array.from({ length: 3 }, (_v, idx) => getAddress(zeroPadValue(`0x${(0x20 + idx).toString(16)}`, 20)))
	const [wWithdrawOnly, wSettleOnly, wNeither] = addresses as [string, string, string]
	const facts: Record<string, WalletFacts> = {
		[wWithdrawOnly.toLowerCase()]: { admin: true, redeemAdmin: false, balance: FUNDED },
		[wSettleOnly.toLowerCase()]: { admin: false, redeemAdmin: true, balance: FUNDED },
		[wNeither.toLowerCase()]: { admin: false, redeemAdmin: false, balance: FUNDED },
	}
	const h = createPoolHarness(t, 3, facts)

	await h.pool.rehydratePendingFacts()

	assert.deepEqual(h.pool.laneReadiness(wWithdrawOnly), { wallet: wWithdrawOnly, withdraw: true, settlement: false, dual: false })
	assert.deepEqual(h.pool.laneReadiness(wSettleOnly), { wallet: wSettleOnly, withdraw: false, settlement: true, dual: false })
	assert.deepEqual(h.pool.laneReadiness(wNeither), { wallet: wNeither, withdraw: false, settlement: false, dual: false })

	const withdrawAssess = h.pool.withdrawWalletAssessment()
	const settleAssess = (h.pool as unknown as { settlementWalletAssessment(): { wallets: string[]; complete: boolean } }).settlementWalletAssessment()
	assert.deepEqual(withdrawAssess.wallets, [wWithdrawOnly], 'withdraw lane qualifies immediately without redeemAdmin=true')
	assert.deepEqual(settleAssess.wallets, [wSettleOnly], 'settlement lane qualifies immediately without admin=true')
	assert.ok(!withdrawAssess.wallets.includes(wNeither) && !settleAssess.wallets.includes(wNeither), 'negative control: unqualified wallet excluded')

	// Existing member re-hydration after invalidation must NOT skip when fact is stale/invalidated.
	const roleCallsBefore = h.calls.filter((c) => c.wallet === wSettleOnly && c.role === 'admin').length
	facts[wSettleOnly.toLowerCase()]!.admin = true
	h.pool.invalidateFact(wSettleOnly, 'admin-role-read')
	await h.pool.rehydrateWalletFacts(wSettleOnly)
	const roleCallsAfter = h.calls.filter((c) => c.wallet === wSettleOnly && c.role === 'admin').length
	assert.equal(roleCallsAfter, roleCallsBefore + 1, 'rehydrateWalletFacts re-reads invalidated fact without skipping existing member')
	assert.equal(h.pool.laneReadiness(wSettleOnly).dual, true)
})

runTest('(b) ClReplenisher removes 60s startup wait, advances step-by-step, and keeps in-flight kicks', async () => {
	let steps = 0
	let usable = 0
	let hydrating = true
	let kickIssued = false
	const opened: number[] = []
	const replenisher = new ClReplenisher({
		pool: {
			config: { minWallets: 3 },
			factsPending: () => hydrating,
			grantScopeValid: () => true,
			verifyRegistryHistory: () => undefined,
			usableCount: () => usable,
			rehydratePendingFacts: async () => {
				if (!kickIssued) {
					kickIssued = true
					replenisher.kick('grant-terminal')
				}
				hydrating = false
			},
			advanceReplenish: async () => {
				steps++
				usable++
				return { kind: 'advanced' }
			},
		} as unknown as ClReplenisherDeps['pool'],
		checkEnrollment: async () => undefined,
		pmLockActive: () => false,
		retryFundPending: () => undefined,
		openClListeners: () => { opened.push(usable) },
		isClListenersReady: () => opened.length > 0,
		reconcilePending: async () => undefined,
		audit: () => undefined,
		alert: () => undefined,
		intervalMs: 60_000,
	})

	const startedAt = Date.now()
	replenisher.start()
	await waitUntil(() => replenisher.status().state === 'ready', 1_000)
	const elapsed = Date.now() - startedAt
	replenisher.stop()

	assert.ok(elapsed < 1_000, `expected immediate startup hydration & step advancement without 60s wait, got ${elapsed}ms`)
	assert.equal(steps, 3)
	assert.equal(opened.length, 1)
	assert.equal(opened[0], 2, 'ingress opened once 2 wallets became usable')
})

runTest('(c) isolated single-fact timeout, <=4 concurrency cap, and bounded retry backoff cancelled on recovery', async (t) => {
	const addresses = Array.from({ length: 6 }, (_v, idx) => getAddress(zeroPadValue(`0x${(0x20 + idx).toString(16)}`, 20)))
	const facts: Record<string, WalletFacts> = Object.fromEntries(
		addresses.map((a) => [a.toLowerCase(), { admin: true, redeemAdmin: true, balance: FUNDED }]),
	)
	const [wSlow, wHealthy] = addresses as [string, string]
	const hungAdmin = deferred<boolean>()
	let adminAttemptsForSlow = 0
	let failTransient = false

	const h = createPoolHarness(t, 6, facts, {
		rehydrateReadTimeoutMs: 80,
		factRetryMaxAttempts: 2,
		factRetryBaseMs: 20,
		factRetryMaxDurationMs: 250,
		roleRead: async (wallet, role) => {
			if (wallet === wSlow && role === 'admin') {
				adminAttemptsForSlow++
				if (adminAttemptsForSlow === 1) return hungAdmin.promise
				if (failTransient) throw new Error('transient admin rpc fault')
			}
			return facts[wallet.toLowerCase()]![role]
		},
	})

	const keepAlive = setInterval(() => undefined, 25)
	try {
		await h.pool.rehydratePendingFacts()

		assert.ok(h.maxInFlight() <= 4, `underlying RPC concurrency must remain <= 4 (saw ${h.maxInFlight()})`)
		assert.equal(h.pool.laneReadiness(wHealthy).dual, true, 'healthy wallets finish without being blocked by wSlow admin timeout')
		assert.equal(h.pool.laneReadiness(wSlow).settlement, true, 'wSlow settlement lane finishes even while its admin read timed out')
		assert.equal(h.pool.laneReadiness(wSlow).withdraw, false, 'timed out admin read leaves withdraw lane unready')
		assert.equal(adminAttemptsForSlow, 1, 'unresolved hung read is not duplicated on top of itself')

		// Settle the hung call with a failure and enable transient failures so bounded retry runs up to cap then stops.
		failTransient = true
		hungAdmin.reject(new Error('hung call ended'))
		await sleep(10)
		h.pool.invalidateFact(wSlow, 'admin-role-read')
		await h.pool.rehydrateWalletFacts(wSlow)
		await sleep(300)
		const attemptsAfterExhaustion = adminAttemptsForSlow
		assert.ok(attemptsAfterExhaustion >= 2 && attemptsAfterExhaustion <= 4, `bounded retry must cap attempts (saw ${attemptsAfterExhaustion})`)
		await sleep(80)
		assert.equal(adminAttemptsForSlow, attemptsAfterExhaustion, 'negative control: no spin after bounded backoff cap is reached')

		// Explicit recovery event cancels exhaustion and recovers wSlow admin immediately.
		failTransient = false
		h.pool.notifyRecoveryEvent(wSlow)
		await h.pool.rehydrateWalletFacts(wSlow)
		assert.equal(h.pool.laneReadiness(wSlow).dual, true, 'recovery event restores withdraw + dual readiness')
	} finally {
		clearInterval(keepAlive)
	}
})

runTest('(d) WalletCluster stateVersion dedupe, serialized refresh, unpark on recovery, and FIFO ordering', async () => {
	let version = 'v1'
	let refreshCalls = 0
	const refreshFirst = deferred<void>()
	const completionMap = new Map<string, ReturnType<typeof deferred<void>>>()
	const cluster = new WalletCluster({
		completion: async (wallet) => {
			const waiter = completionMap.get(wallet)
			if (waiter) await waiter.promise
		},
		stateVersion: () => version,
		parkMs: 60_000,
		priceBackoffMs: 1_000,
	})

	cluster.addWallet('0x0000000000000000000000000000000000000011')

	let r1Attempts = 0
	const order: string[] = []
	const p1 = cluster.run(
		'k1',
		async (wallet) => {
			r1Attempts++
			if (r1Attempts === 1) {
				throw new SignerError(ErrorCode.UPSTREAM, 'park me', { preSignWallet: wallet })
			}
			order.push(`k1:${wallet}`)
			return 'ok-1'
		},
		() => true,
		async () => {
			refreshCalls++
			if (refreshCalls === 1) await refreshFirst.promise
		},
	)
	const p2 = cluster.run(
		'k2',
		async (wallet) => {
			order.push(`k2:${wallet}`)
			return 'ok-2'
		},
	)

	await waitUntil(() => refreshCalls === 1)
	// Repeated wakes on unchanged version must not mark redundant refreshes while refreshing or after completion.
	cluster.wake()
	cluster.wake()
	refreshFirst.resolve()
	await waitUntil(() => cluster.status().parked === 1)
	assert.equal(refreshCalls, 1, 'repeated wake() with identical stateVersion did not re-run refresh')

	// Unpark immediately restores the parked wallet without waiting 60_000ms, preserving FIFO (k1 ahead of k2).
	const unparked = cluster.unpark('0x0000000000000000000000000000000000000011')
	assert.equal(unparked, true)
	const [res1, res2] = await Promise.all([p1, p2])
	assert.equal(res1, 'ok-1')
	assert.equal(res2, 'ok-2')
	assert.deepEqual(order, [
		'k1:0x0000000000000000000000000000000000000011',
		'k2:0x0000000000000000000000000000000000000011',
	], 'requeued k1 kept its FIFO slot ahead of k2')

	// Negative control: changed stateVersion DOES trigger refresh when head sits in queue.
	const p3FirstRefresh = deferred<void>()
	const blockedAccept = false
	const p3 = cluster.run(
		'k3',
		async () => 'ok-3',
		() => blockedAccept,
		async () => {
			refreshCalls++
			if (refreshCalls === 3) await p3FirstRefresh.promise
		},
	)
	await waitUntil(() => refreshCalls === 3)
	// While refreshing, change version and wake: refresh must serialize and re-run once.
	version = 'v2'
	cluster.wake()
	p3FirstRefresh.resolve()
	await waitUntil(() => refreshCalls === 4)
	assert.equal(cluster.failQueued('k3', new Error('done')), true)
	await assert.rejects(p3, /done/)
})

runTest('(e) cacheEpoch invalidation discards late pre-lock RPC results without polluting new epoch', async (t) => {
	const w1 = getAddress(zeroPadValue('0x20', 20))
	const w2 = getAddress(zeroPadValue('0x21', 20))
	const slowBalance = deferred<bigint>()
	let pass = 1
	const h = createPoolHarness(t, 2, {
		[w1.toLowerCase()]: { admin: true, redeemAdmin: true, balance: FUNDED },
		[w2.toLowerCase()]: { admin: true, redeemAdmin: true, balance: FUNDED },
	}, {
		balanceRead: async (wallet) => {
			if (pass === 1 && wallet === w1) return slowBalance.promise
			return 50n
		},
	})

	const firstPass = h.pool.rehydratePendingFacts()
	await sleep(20)
	assert.equal(h.pool.currentCacheEpoch(), 0)
	h.pool.clearQualificationCache()
	assert.equal(h.pool.currentCacheEpoch(), 1)

	pass = 2
	// Resolve late epoch-0 read with stale high value; epoch-1 must discard it completely.
	slowBalance.resolve(999_999n)
	await firstPass
	assert.equal(h.pool.knownBalance(w1), undefined, 'late epoch-0 read must not populate epoch-1 cache')
	assert.equal(h.pool.readiness().wallets.length, 0)

	// Negative control: fresh epoch-1 read populates cleanly.
	await h.pool.rehydratePendingFacts()
	assert.equal(h.pool.knownBalance(w1), 50n)
	assert.equal(h.pool.readiness().wallets.length, 2)
})

runTest('(f) strict readiness protocol keys, incomplete omission, hard-blocker vs recovery reasons, and event-driven timers', async (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-qcache-service-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const phrase = newMnemonic()
	const hd = HdRoot.fromEntropy(mnemonicToEntropyBytes(phrase))
	const keyring = new Keyring()
	keyring.load(hd, null)
	const body = addArray(emptyRegistry(keyring.pmAddress, keyring.attestorAddress), hd, 'beamio_vdr_payout', 2, [CL_POOL_CHAIN_ID])
	const [w1, w2] = body.arrays[0]!.addresses as [string, string]
	saveRegistry(join(dir, 'registry.json'), signRegistry(keyring, body))
	keyring.wipe()
	hd.wipe()
	const vdrContract = '0xc71e246DD78B37C2fABc905D340932F28F503433'
	writeFileSync(join(dir, 'vault.json'), await createVaultJson(mnemonicToEntropyBytes(phrase), 'pw-test-123456', 2 ** 12), { mode: 0o600 })
	writeFileSync(join(dir, 'policy.json'), JSON.stringify({
		version: 1,
		clients: {
			'vdr-payout': {
				arrays: {
					beamio_vdr_payout: {
						chains: [CL_POOL_CHAIN_ID],
						maxInflightPerKey: 8,
						maxGasPriceGwei: { [String(CL_POOL_CHAIN_ID)]: 0.03 },
						allow: [
							{
								to: vdrContract,
								selectors: ['withdrawNativeBatch(address[],uint256[])'],
								maxValueWei: '0',
								maxGas: 1000000,
								equalArrays: [0, 1],
								args: { '0': { minItems: 1, maxItems: 20 }, '1': { minItems: 1, maxItems: 20 } },
							},
						],
					},
				},
			},
		},
	}))
	const ledgerId = 'ef'.repeat(16)
	const ledgerInstanceId = initializeClAdmission(dir, { ledgerId })
	writeFileSync(join(dir, 'config.json'), JSON.stringify({
		dataDir: dir,
		logDir: dir,
		adminSocket: join(dir, 'admin.sock'),
		policyFile: join(dir, 'policy.json'),
		rpc: {},
		chains: { [String(CL_POOL_CHAIN_ID)]: { rpcUrls: ['http://127.0.0.1:1'] } },
		gasKeeper: { enabled: false, intervalMs: 60000, chains: {} },
		clScopeStop: true,
		clWithdrawBatch: true,
		clAdmission: { ledgerId, ledgerInstanceId },
		claimStopObservation: {
			client: 'vdr-payout',
			array: 'beamio_vdr_payout',
			chainId: CL_POOL_CHAIN_ID,
			projectionFile: join(dir, 'stop.json'),
			writerLeaseFile: join(dir, 'lease'),
			challengeSocket: join(dir, 'challenge.sock'),
			expectedUid: process.getuid!(),
			expectedGid: process.getgid!(),
		},
		clSignerPool: {
			clusterTopUp: true,
			client: 'vdr-payout',
			keyArray: 'beamio_vdr_payout',
			contract: vdrContract,
			minWallets: 2,
			maxWallets: 2,
			growAtPending: 2,
			minGasBalanceWei: '10',
			maxGrantGasPriceWei: '20000000',
		},
	}))

	const timerCalls: Array<{ kind: 'timeout' | 'interval'; delay: number; stack: string }> = []
	const origSetTimeout = globalThis.setTimeout
	const origSetInterval = globalThis.setInterval
	globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay = 0, ...args: unknown[]) => {
		const stack = new Error().stack ?? ''
		if (stack.includes('/dist/src/')) timerCalls.push({ kind: 'timeout', delay: Number(delay), stack })
		return origSetTimeout(fn, delay, ...args)
	}) as unknown as typeof setTimeout
	globalThis.setInterval = ((fn: (...args: unknown[]) => void, delay = 0, ...args: unknown[]) => {
		const stack = new Error().stack ?? ''
		if (stack.includes('/dist/src/')) timerCalls.push({ kind: 'interval', delay: Number(delay), stack })
		return origSetInterval(fn, delay, ...args)
	}) as unknown as typeof setInterval

	let svc!: SignerService
	try {
		const ingress = { isListening: () => true, setListening: () => undefined } as unknown as GuardedClIngress
		svc = new SignerService(loadConfig(join(dir, 'config.json')), undefined, ingress)
		const internals = svc as unknown as {
			clPool: ClSignerPool
			clCluster?: WalletCluster
			createClCluster(pool: ClSignerPool): WalletCluster
			clWorker?: ReturnType<typeof setInterval>
		}
		internals.clCluster = internals.createClCluster(internals.clPool)
		const adminIface = new Interface(['function admins(address) view returns (bool)', 'function redeemAdmins(address) view returns (bool)'])
		;(internals.clPool as unknown as { deps: ClSignerPoolDeps }).deps.provider = () => ({
			send: async (method: string, params: unknown[]) => {
				if (method === 'eth_chainId') return toQuantity(CL_POOL_CHAIN_ID)
				if (method === 'eth_getBalance') return toQuantity(100n)
				if (method === 'eth_call') {
					const call = adminIface.parseTransaction({ data: String((params[0] as { data: string }).data) })!
					const who = getAddress(call.args[0] as string)
					if (who === w2 && call.name === 'admins') throw new Error('w2 admin read failed')
					return `0x${'0'.repeat(63)}1`
				}
				throw new Error(`unexpected ${method}`)
			},
			estimateGas: async () => 45_000n,
			getTransactionReceipt: async () => null,
		})
		await svc.unlock('pw-test-123456')
		svc.setClListenersReady(true)
		await waitUntil(() => !internals.clPool.hasInFlightHydration() && (svc.clReadinessStatus() as { wallets: unknown[] }).wallets.length === 1)

		const status = svc.clReadinessStatus() as {
			wallets: Array<{ address: string; balance: string; roles: { admin: boolean; redeemAdmin: boolean } }>
			withdrawReady: boolean
			fullyReady: boolean
			reasons: string[]
			epoch: string
			withdrawMaxItems: number
			cluster: unknown
			expansion: unknown
		}
		assert.deepEqual(
			Object.keys(status).sort(),
			['cluster', 'epoch', 'expansion', 'fullyReady', 'reasons', 'wallets', 'withdrawMaxItems', 'withdrawReady'],
			'top-level readiness keys strictly match Decision 3A (exact 8 keys)',
		)
		assert.equal(status.wallets.length, 1, 'incomplete/failed wallet w2 is omitted rather than coerced to false/0')
		assert.equal(status.wallets[0]!.address, w1)
		assert.deepEqual(Object.keys(status.wallets[0]!).sort(), ['address', 'balance', 'roles'], 'wallet row has exact 3 keys')
		assert.deepEqual(Object.keys(status.wallets[0]!.roles).sort(), ['admin', 'redeemAdmin'])
		assert.equal(status.withdrawReady, true, 'w2 non-blocking recovery leaves withdrawReady true when w1 is qualified')
		assert.equal(status.fullyReady, false, 'incomplete w2 breaks fullyReady')
		assert.ok(status.reasons.length > 0, 'recovery explanation is surfaced in reasons')

		// Hard blocker negative control: lock makes withdrawReady false and reasons non-empty.
		svc.lock('test')
		const lockedStatus = svc.clReadinessStatus() as { withdrawReady: boolean; fullyReady: boolean; reasons: string[]; wallets: unknown[] }
		assert.equal(lockedStatus.withdrawReady, false)
		assert.equal(lockedStatus.fullyReady, false)
		assert.ok(lockedStatus.reasons.includes('locked') && lockedStatus.reasons.length > 0, 'never return reasons: [] when withdrawReady === false')

		// (g) Event-driven timer budget check: no 500ms clWorker interval created in service.
		const serviceIntervals = timerCalls.filter((entry) => entry.kind === 'interval' && entry.stack.includes('/dist/src/service'))
		assert.deepEqual(serviceIntervals, [], 'service dispatch path creates zero setInterval loops')
		assert.equal(internals.clWorker, undefined, 'event-driven dispatch leaves clWorker undefined')
	} finally {
		globalThis.setTimeout = origSetTimeout
		globalThis.setInterval = origSetInterval
		svc?.stop()
	}
})

const SERVICE_PASSWORD = 'cl-qcache-service-password-123'
const VDR_CONTRACT = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const SETTLE_GUARDED_IFACE = new Interface([
	'function settleNodeRewardsGuarded(uint256[] guardianIds,uint256[] amounts,bytes32[] eventKeys,address[] expectedBeneficiaries)',
])
const GRANT_ADMIN_IFACE = new Interface(['function addAdmin(address account)'])
const FULL_BALANCE_WEI = 1_000n * 10n ** 18n

function makeGrantRecord(pm: string, wallet: string, status: 'mined' | 'reverted') {
	const hash = '0x' + 'cd'.repeat(32)
	const at = '2026-12-12T00:00:00.000Z'
	return {
		id: `qcache-grant-${status}-${wallet.toLowerCase()}`,
		client: 'pm-grant-admin',
		array: 'PM',
		chainId: CL_CHAIN_ID,
		from: pm,
		to: VDR_CONTRACT,
		data: GRANT_ADMIN_IFACE.encodeFunctionData('addAdmin', [wallet]),
		value: '0',
		nonce: 0,
		gasLimit: '150000',
		type: 2,
		hash,
		hashes: [hash],
		raw: '0x',
		status,
		resends: 0,
		createdAt: at,
		updatedAt: at,
		lastSentAt: 0,
		idempotencyKey: `pm-grant:${CL_CHAIN_ID}:${wallet.toLowerCase()}`,
	}
}

function readAuditEvents(dir: string): Array<Record<string, unknown>> {
	const text = readFileSync(join(dir, 'audit.jsonl'), 'utf8')
	const out: Array<Record<string, unknown>> = []
	for (const line of text.split('\n')) {
		const trimmed = line.trim()
		if (!trimmed) continue
		try { out.push(JSON.parse(trimmed) as Record<string, unknown>) } catch { /* ignore */ }
	}
	return out
}

async function createServiceFixture(
	t: { after(fn: () => void | Promise<void>): void },
	opts: {
		walletCount?: number
		projectionDirExists?: boolean
		rpcUrl?: string
		alerter?: { send(level: 'info' | 'warn' | 'critical', code: string, message: string): void }
	} = {},
) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cl-qcache-fix-')))
	let svc: SignerService | undefined
	t.after(() => {
		svc?.stop()
		rmSync(dir, { recursive: true, force: true })
	})
	const count = opts.walletCount ?? 2
	const phrase = newMnemonic()
	const hd = HdRoot.fromEntropy(mnemonicToEntropyBytes(phrase))
	const keyring = new Keyring()
	keyring.load(hd, null)
	const body = addArray(emptyRegistry(keyring.pmAddress, keyring.attestorAddress), hd, 'beamio_vdr_payout', count, [CL_CHAIN_ID])
	const members = body.arrays[0]!.addresses
	saveRegistry(join(dir, 'registry.json'), signRegistry(keyring, body))
	keyring.wipe()
	hd.wipe()
	writeFileSync(join(dir, 'vault.json'), await createVaultJson(mnemonicToEntropyBytes(phrase), SERVICE_PASSWORD, 2 ** 12), { mode: 0o600 })
	writeFileSync(join(dir, 'policy.json'), JSON.stringify({
		version: 1,
		clients: {
			'vdr-payout': {
				arrays: {
					beamio_vdr_payout: {
						chains: [CL_CHAIN_ID],
						maxInflightPerKey: 8,
						maxGasPriceGwei: { [String(CL_CHAIN_ID)]: 0.03 },
						allow: [
							{
								to: VDR_CONTRACT,
								selectors: ['settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])'],
								maxValueWei: '0',
								maxGas: 2_000_000,
								equalArrays: [0, 1, 2, 3],
								args: { '0': { minItems: 1, maxItems: 29 }, '1': { minItems: 1, maxItems: 29 }, '2': { minItems: 1, maxItems: 29 }, '3': { minItems: 1, maxItems: 29 } },
							},
							{
								to: VDR_CONTRACT,
								selectors: ['withdrawNativeBatch(address[],uint256[])'],
								maxValueWei: '0',
								maxGas: 1_000_000,
								equalArrays: [0, 1],
								args: { '0': { minItems: 1, maxItems: 20 }, '1': { minItems: 1, maxItems: 20 } },
							},
						],
					},
				},
			},
		},
	}))
	const obsDir = join(dir, 'obs')
	if (opts.projectionDirExists !== false) mkdirSync(obsDir, { mode: 0o700 })
	const ledgerId = 'ab'.repeat(16)
	const ledgerInstanceId = initializeClAdmission(dir, { ledgerId })
	writeFileSync(join(dir, 'config.json'), JSON.stringify({
		dataDir: dir,
		logDir: dir,
		adminSocket: join(dir, 'admin.sock'),
		policyFile: join(dir, 'policy.json'),
		rpc: {},
		chains: { [String(CL_CHAIN_ID)]: { rpcUrls: [opts.rpcUrl ?? 'http://127.0.0.1:9'], receiptPollMs: 60_000 } },
		gasKeeper: { enabled: false, intervalMs: 60_000, chains: {} },
		clScopeStop: true,
		clWithdrawBatch: true,
		clAdmission: { ledgerId, ledgerInstanceId },
		claimStopObservation: {
			client: 'vdr-payout',
			array: 'beamio_vdr_payout',
			chainId: CL_CHAIN_ID,
			projectionFile: join(obsDir, 'stop.json'),
			writerLeaseFile: join(obsDir, 'lease'),
			challengeSocket: join(obsDir, 'challenge.sock'),
			expectedUid: process.getuid!(),
			expectedGid: process.getgid!(),
		},
		clSignerPool: {
			clusterTopUp: true,
			client: 'vdr-payout',
			keyArray: 'beamio_vdr_payout',
			contract: VDR_CONTRACT,
			minWallets: count,
			maxWallets: count,
			growAtPending: count,
			minGasBalanceWei: '10',
			maxGrantGasPriceWei: '20000000',
		},
	}))
	const ingress = { isListening: () => true, setListening: () => undefined } as unknown as GuardedClIngress
	svc = new SignerService(loadConfig(join(dir, 'config.json')), opts.alerter, ingress)
	return { svc, dir, obsDir, members }
}

function enqueueGuardedSettlement(
	svc: SignerService,
	seed: string,
	beneficiary = getAddress(zeroPadValue('0xdead', 20)),
): { paymentKey: string; childId: string; fingerprint: string } {
	const internals = svc as unknown as {
		clAdmission: {
			acceptJob(
				reservation: { client: string; paymentKey: string; fingerprint: string },
				call: { array: string; to: string; data: string; sources: Array<{ blockNumber: number; withdrawalIndex: number; beneficiary: string }> },
				rows: Array<{ blockNumber: number; eventKey: string; amount: bigint }>,
			): void
		}
	}
	const eventKey = `0x${seed.repeat(64).slice(0, 64)}`
	const data = SETTLE_GUARDED_IFACE.encodeFunctionData('settleNodeRewardsGuarded', [
		[1n],
		[400_000_000_000_000_000n],
		[eventKey],
		[beneficiary],
	]).toLowerCase()
	const call = {
		array: 'beamio_vdr_payout',
		to: VDR_CONTRACT,
		data,
		sources: [{ blockNumber: 100, withdrawalIndex: 0, beneficiary }],
	}
	const paymentKey = `vdr-settle:${eventKey}`
	const fingerprint = clJobFingerprint(call)
	internals.clAdmission.acceptJob(
		{ client: 'vdr-payout', paymentKey, fingerprint },
		call,
		[{ blockNumber: 100, eventKey, amount: 400_000_000_000_000_000n }],
	)
	return { paymentKey, childId: `${paymentKey}:0`, fingerprint }
}

/**
 * H-only fixture helper: derives canonical eventKey = keccak256(abi.encode(blockNumber, withdrawalIndex))
 * matching clAdmission.ts:clSourceRows without modifying shared enqueueGuardedSettlement.
 */
function enqueueGuardedSettlementForH(
	svc: SignerService,
	blockNumber: number,
	withdrawalIndex = 0,
	beneficiary = getAddress(zeroPadValue('0xdead', 20)),
): { paymentKey: string; childId: string; fingerprint: string; eventKey: string } {
	const internals = svc as unknown as {
		clAdmission: {
			acceptJob(
				reservation: { client: string; paymentKey: string; fingerprint: string },
				call: { array: string; to: string; data: string; sources: Array<{ blockNumber: number; withdrawalIndex: number; beneficiary: string }> },
				rows: Array<{ blockNumber: number; eventKey: string; amount: bigint }>,
			): void
		}
	}
	const eventKey = keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [blockNumber, withdrawalIndex])).toLowerCase()
	const data = SETTLE_GUARDED_IFACE.encodeFunctionData('settleNodeRewardsGuarded', [
		[1n],
		[400_000_000_000_000_000n],
		[eventKey],
		[beneficiary],
	]).toLowerCase()
	const call = {
		array: 'beamio_vdr_payout',
		to: VDR_CONTRACT,
		data,
		sources: [{ blockNumber, withdrawalIndex, beneficiary }],
	}
	const paymentKey = `vdr-settle:${eventKey}`
	const fingerprint = clJobFingerprint(call)
	internals.clAdmission.acceptJob(
		{ client: 'vdr-payout', paymentKey, fingerprint },
		call,
		[{ blockNumber, eventKey, amount: 400_000_000_000_000_000n }],
	)
	const childId = `vdr-settle:${keccak256(toUtf8Bytes(JSON.stringify([CL_JOB_VERSION, paymentKey, [0]])))}`
	return { paymentKey, childId, fingerprint, eventKey }
}

runTest('(g) STOP watcher create failure, runtime error, abnormal close: sanitized audit/stderr, 10m dedupe, 1s..60s backoff rebuild, and clean stop()', async (t) => {
	const alerts: Array<{ level: string; code: string; message: string }> = []
	const stderrWrites: string[] = []
	const origStderrWrite = process.stderr.write.bind(process.stderr)
	process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
		stderrWrites.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
		return (origStderrWrite as (...a: unknown[]) => boolean)(chunk, ...rest)
	}) as typeof process.stderr.write
	t.after(() => { process.stderr.write = origStderrWrite })

	// Create fixture with missing obsDir so initial fs.watch fails with ENOENT.
	const f = await createServiceFixture(t, {
		projectionDirExists: false,
		alerter: {
			send(level, code, message) {
				alerts.push({ level, code, message })
				process.stderr.write(`[alert] ${level} ${code} ${message}\n`)
			},
		},
	})
	const internals = f.svc as unknown as {
		clStopWatcher?: EventEmitter & { close(): void }
		scheduleClDispatch(): void
		openClStop(req: unknown, forSigning?: boolean): { recheck(): Promise<void>; close(): void }
	}
	let stopRechecks = 0
	let stopOpen = false
	internals.openClStop = () => {
		stopRechecks++
		if (!stopOpen) throw denied('Claim STOP is active', { reason: 'stop', clFailureKind: 'STOP' })
		return { recheck: async () => undefined, close: () => undefined }
	}
	let dispatchSchedules = 0
	const origSchedule = internals.scheduleClDispatch.bind(f.svc)
	internals.scheduleClDispatch = () => {
		dispatchSchedules++
		return origSchedule()
	}

	const recordedTimers: Array<{ delayMs: number; caller: string; fired: boolean; cleared: boolean }> = []
	const origSetTimeout = globalThis.setTimeout
	const origClearTimeout = globalThis.clearTimeout
	const handleToEntry = new Map<unknown, { delayMs: number; caller: string; fired: boolean; cleared: boolean }>()
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 })
	const mockedSetTimeout = globalThis.setTimeout
	const mockedClearTimeout = globalThis.clearTimeout
	globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
		const stack = new Error().stack ?? ''
		const frames = stack.split('\n').slice(1)
		const caller = frames.find((line) => /\/dist\/src\/service\.js/.test(line))?.trim()
		if (!caller) return mockedSetTimeout(fn, delay, ...args)
		const entry = { delayMs: Number(delay ?? 0), caller, fired: false, cleared: false }
		const wrappedFn = (...cbArgs: unknown[]) => {
			entry.fired = true
			return fn(...cbArgs)
		}
		const handle = mockedSetTimeout(wrappedFn, delay, ...args)
		recordedTimers.push(entry)
		handleToEntry.set(handle, entry)
		return handle
	}) as unknown as typeof setTimeout
	globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
		const entry = handleToEntry.get(handle)
		if (entry) entry.cleared = true
		return mockedClearTimeout(handle)
	}) as typeof clearTimeout
	t.after(() => {
		t.mock.timers.reset()
		globalThis.setTimeout = origSetTimeout
		globalThis.clearTimeout = origClearTimeout
	})

	// 1. Watch create failure on start(): emits one degraded audit + stderr, arms 1s rebuild & 60s fallback.
	f.svc.start()
	const degradedEvents1 = readAuditEvents(f.dir).filter((e) => e.event === 'cl.stop.watch_degraded')
	assert.equal(degradedEvents1.length, 1, 'watch create failure emits one cl.stop.watch_degraded audit event')
	assert.ok(typeof degradedEvents1[0]!.reason === 'string' && !JSON.stringify(degradedEvents1[0]!).includes(f.dir), 'audit contains sanitized reason category without host/path details')
	assert.equal(alerts.filter((a) => a.code.startsWith('cl-stop-watch-degraded')).length, 1, 'watch create failure emits one alert')
	assert.ok(stderrWrites.some((line) => line.includes('cl-stop-watch-degraded')), 'watch create failure writes to stderr')

	// Verify exponential backoff delays (1s -> 2s -> 4s -> 8s -> 16s -> 32s -> 60s -> 60s) and 10m alert dedupe.
	const expectedBackoffs = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]
	for (const stepMs of expectedBackoffs) {
		t.mock.timers.tick(stepMs)
	}
	const non60kDelays = recordedTimers.map((entry) => entry.delayMs).filter((ms) => ms < 60_000)
	assert.deepEqual(non60kDelays.slice(0, 6), [1_000, 2_000, 4_000, 8_000, 16_000, 32_000], 'rebuild backoff doubles 1s->2s->4s->8s->16s->32s')
	const maxBackoffOrFallback = recordedTimers.filter((entry) => entry.delayMs === 60_000)
	assert.ok(maxBackoffOrFallback.length >= 2, 'rebuild backoff caps at 60s without growing to 128s')
	assert.equal(recordedTimers.some((entry) => entry.delayMs > 60_000), false, 'rebuild backoff never exceeds 60s')

	// Within 10 minutes of continuous degradation (total ticked = 183s < 600s), alert/audit was NOT repeated.
	assert.equal(readAuditEvents(f.dir).filter((e) => e.event === 'cl.stop.watch_degraded').length, 1, 'same degraded state suppresses repeat audit within 10m')
	assert.equal(alerts.filter((a) => a.code.startsWith('cl-stop-watch-degraded')).length, 1, 'same degraded state suppresses repeat alert within 10m')

	// Advance past 10 minutes (600s) -> at most one re-report.
	t.mock.timers.tick(450_000)
	assert.equal(readAuditEvents(f.dir).filter((e) => e.event === 'cl.stop.watch_degraded').length, 2, 'continuous degradation re-reports at most once after 10m')
	assert.equal(alerts.filter((a) => a.code.startsWith('cl-stop-watch-degraded')).length, 2, 'stderr alert re-reports at most once after 10m')

	// Now create obsDir so the next rebuild succeeds; verify restore audit, formal STOP recheck, and scheduleClDispatch() once.
	mkdirSync(f.obsDir, { mode: 0o700 })
	stopOpen = true
	const rechecksBeforeRestore = stopRechecks
	const schedulesBeforeRestore = dispatchSchedules
	t.mock.timers.tick(60_000)
	await Promise.resolve()
	await Promise.resolve()
	assert.ok(internals.clStopWatcher !== undefined, 'watcher rebuilt once obsDir exists')
	assert.equal(readAuditEvents(f.dir).filter((e) => e.event === 'cl.stop.watch_restored').length, 1, 'recovery writes cl.stop.watch_restored audit')
	assert.ok(stopRechecks > rechecksBeforeRestore, 'rebuild recovery immediately performs formal STOP recheck')
	assert.equal(dispatchSchedules, schedulesBeforeRestore + 1, 'rebuild recovery calls scheduleClDispatch() once')

	const getWatcher = () => (internals as unknown as { clStopWatcher?: EventEmitter & { close(): void } }).clStopWatcher

	// 2. Runtime 'error' event on watcher: closes old watcher, logs degraded, rebuilds after 1s, restores.
	const prevWatcher = getWatcher()!
	let closeCalledOnOld = false
	const origClose = prevWatcher.close.bind(prevWatcher)
	prevWatcher.close = () => { closeCalledOnOld = true; origClose() }
	prevWatcher.emit('error', new Error('injected runtime error'))
	assert.equal(closeCalledOnOld, true, 'runtime error closes old watcher')
	assert.equal(getWatcher(), undefined, 'runtime error clears watcher reference')
	assert.equal(readAuditEvents(f.dir).filter((e) => e.event === 'cl.stop.watch_degraded').length, 3, 'runtime error writes degraded audit')

	t.mock.timers.tick(1_000)
	await Promise.resolve()
	await Promise.resolve()
	assert.ok(getWatcher() !== undefined, 'runtime error rebuilds watcher after 1s backoff')
	assert.equal(readAuditEvents(f.dir).filter((e) => e.event === 'cl.stop.watch_restored').length, 2, 'recovery after runtime error writes watch_restored')

	// 3. Abnormal 'close' event on watcher: logs degraded, rebuilds after 1s, restores.
	const watcherBeforeClose = getWatcher()!
	watcherBeforeClose.emit('close')
	assert.equal(getWatcher(), undefined, 'abnormal close clears watcher reference')
	assert.equal(readAuditEvents(f.dir).filter((e) => e.event === 'cl.stop.watch_degraded').length, 4, 'abnormal close writes degraded audit')

	t.mock.timers.tick(1_000)
	await Promise.resolve()
	await Promise.resolve()
	assert.ok(getWatcher() !== undefined, 'abnormal close rebuilds watcher')
	assert.equal(readAuditEvents(f.dir).filter((e) => e.event === 'cl.stop.watch_restored').length, 3, 'recovery after abnormal close writes watch_restored')

	// 4. Intentional stop() cancels watcher/rebuild/fallback cleanly without emitting watch_degraded and prevents stale callbacks.
	getWatcher()!.emit('error', new Error('degrade right before stop'))
	const degradedCountBeforeStop = readAuditEvents(f.dir).filter((e) => e.event === 'cl.stop.watch_degraded').length
	const schedulesAtStop = dispatchSchedules
	f.svc.stop()
	assert.equal(getWatcher(), undefined)
	assert.equal(readAuditEvents(f.dir).filter((e) => e.event === 'cl.stop.watch_degraded').length, degradedCountBeforeStop, 'intentional stop() does not emit abnormal close')
	assert.equal(recordedTimers.every((entry) => entry.fired || entry.cleared), true, 'stop() cancels all active rebuild and fallback timers')
	t.mock.timers.tick(120_000)
	await Promise.resolve()
	assert.equal(dispatchSchedules, schedulesAtStop, 'old lifecycle timers after stop() cannot restart dispatch')
})

type ChildTestHook = { after(fn: () => void | Promise<void>): void }

function createChildTestHook(): { t: ChildTestHook; cleanup(): Promise<void> } {
	const cleanups: Array<() => void | Promise<void>> = []
	return {
		t: { after(fn) { cleanups.push(fn) } },
		async cleanup() {
			for (let i = cleanups.length - 1; i >= 0; i--) {
				try { await cleanups[i]!() } catch { /* best-effort cleanup */ }
			}
		},
	}
}

async function runScenarioInChild(scenario: string, timeoutMs: number): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const child = spawn(
			process.execPath,
			['--require', join(__dirname, '../src/noWebSocket.js'), __filename],
			{
				env: { ...process.env, CL_QCACHE_CHILD_SCENARIO: scenario },
				stdio: ['ignore', 'pipe', 'pipe'],
			},
		)
		let stdout = ''
		let stderr = ''
		let timedOut = false
		child.stdout.on('data', (chunk: Buffer | string) => { stdout += String(chunk) })
		child.stderr.on('data', (chunk: Buffer | string) => { stderr += String(chunk) })
		const timer = setTimeout(() => {
			timedOut = true
			child.kill('SIGKILL')
			reject(new assert.AssertionError({
				message: `scenario ${scenario} timed out after ${timeoutMs}ms: 疑似派发空转\n[child stderr tail]:\n${stderr.slice(-1500)}\n[child stdout tail]:\n${stdout.slice(-500)}`,
				operator: 'fail',
			}))
		}, timeoutMs)
		child.on('error', (err) => {
			clearTimeout(timer)
			reject(err)
		})
		child.on('close', (code, signal) => {
			clearTimeout(timer)
			if (timedOut) return
			if (code === 0) {
				resolve()
				return
			}
			const marker = '__CHILD_ASSERT__'
			const idx = stderr.lastIndexOf(marker)
			if (idx >= 0) {
				const raw = stderr.slice(idx + marker.length).trim().split('\n')[0] ?? ''
				try {
					const parsed = JSON.parse(raw) as { message?: string; actual?: unknown; expected?: unknown; operator?: string }
					reject(new assert.AssertionError({
						message: parsed.message ?? `scenario ${scenario} assertion failed`,
						actual: parsed.actual,
						expected: parsed.expected,
						operator: parsed.operator ?? 'fail',
					}))
					return
				} catch { /* fall through to generic failure */ }
			}
			const detail = (stderr || stdout).trim()
			reject(new assert.AssertionError({
				message: `scenario ${scenario} exited with code=${String(code)} signal=${String(signal)}: ${detail}`,
				actual: code,
				expected: 0,
				operator: 'strictEqual',
			}))
		})
	})
}

function installOpenScopeStub(svc: SignerService): void {
	const clStop = (svc as unknown as {
		clStop: {
			admissionGeneration(): string | null
			withWork<T>(route: unknown, cb: (work?: { effect<U>(key: string, invoke: () => U | Promise<U>): Promise<U> }) => Promise<T>): Promise<T>
		}
	}).clStop
	clStop.admissionGeneration = () => '00000000-0000-4000-8000-000000000001'
	clStop.withWork = async (_route, cb) => cb({ effect: async (_key, invoke) => invoke() })
}

async function scenarioH(t: ChildTestHook): Promise<void> {
	const rpcCalls: Array<{ method: string; params: unknown[] }> = []
	const rpcServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = []
		req.on('data', (c: Buffer) => chunks.push(c))
		req.on('end', () => {
			const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params?: unknown[] }
			rpcCalls.push({ method: msg.method, params: msg.params ?? [] })
			let result: unknown = null
			if (msg.method === 'eth_chainId') result = toQuantity(CL_CHAIN_ID)
			else if (msg.method === 'eth_getBalance') result = toQuantity(FULL_BALANCE_WEI)
			else if (msg.method === 'eth_call') result = `0x${'0'.repeat(63)}1`
			else if (msg.method === 'eth_gasPrice' || msg.method === 'eth_maxPriorityFeePerGas') result = '0x3b9aca00'
			const body = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })
			res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
			res.end(body)
		})
	})
	await new Promise<void>((resolve) => rpcServer.listen(0, '127.0.0.1', () => resolve()))
	t.after(() => {
		rpcServer.closeAllConnections?.()
		return new Promise<void>((done) => rpcServer.close(() => done()))
	})
	const port = (rpcServer.address() as { port: number }).port

	const f = await createServiceFixture(t, { walletCount: 2, rpcUrl: `http://127.0.0.1:${port}` })
	const internals = f.svc as unknown as {
		clPool: ClSignerPool
		clCluster?: WalletCluster
		clAdmission: { nextJobs(limit: number): Array<{ job: { childId: string } }> }
		openClStop(req: unknown, forSigning?: boolean): { recheck(): Promise<void>; close(): void }
		scheduleClDispatch(): void
	}

	let stopActive = false
	let formalStopRechecks = 0
	internals.openClStop = () => ({
		recheck: async () => {
			formalStopRechecks++
			if (stopActive) throw denied('Claim STOP is active', { reason: 'stop', clFailureKind: 'STOP' })
		},
		close: () => undefined,
	})
	const txm = f.svc.txm as unknown as {
		estimateClGas(req: unknown, candidates: readonly string[]): Promise<{ limits: ReadonlyMap<string, bigint>; allOverCap: boolean; complete: boolean }>
		send(req: { idempotencyKey?: string; candidates?: string[] }): Promise<unknown>
	}
	const sentKeys: string[] = []
	const origNextJobs = internals.clAdmission.nextJobs.bind(internals.clAdmission)
	internals.clAdmission.nextJobs = (limit: number) => origNextJobs(limit).filter((entry) => !sentKeys.includes(entry.job.childId))
	txm.estimateClGas = async (_req, candidates) => ({
		limits: new Map(candidates.map((w) => [w, 150_000n])),
		allOverCap: false,
		complete: true,
	})
	txm.send = async (req) => {
		sentKeys.push(req.idempotencyKey ?? '')
		return { status: 'sent', hash: '0x' + '11'.repeat(32) }
	}

	// Instrument product timers across start() / unlock() / normal payment / STOP fallback / recovery.
	type TimerEntry = {
		kind: 'timeout' | 'interval'
		category: 'fault_timeout' | 'polling_loop' | 'fallback_check' | 'txm_receipt_poll' | 'other'
		caller: string
		wallet?: string
		factStage?: string
		delayMs: number
		unref: boolean
		cleared: boolean
		fn: (...args: unknown[]) => void
	}
	const timerEntries: TimerEntry[] = []
	const handleMap = new Map<unknown, TimerEntry>()
	const timerContext = new AsyncLocalStorage<{ wallet: string; stage: string }>()
	const poolForHook = internals.clPool as unknown as {
		readFactBounded?: (address: string, stage: string, read: () => Promise<unknown>, opts?: unknown) => Promise<unknown>
	}
	if (typeof poolForHook.readFactBounded === 'function') {
		const origReadFactBounded = poolForHook.readFactBounded.bind(internals.clPool)
		poolForHook.readFactBounded = (address: string, stage: string, read: () => Promise<unknown>, opts?: unknown) =>
			timerContext.run({ wallet: address, stage }, () => origReadFactBounded(address, stage, read, opts))
	}
	const origSetTimeout = globalThis.setTimeout
	const origSetInterval = globalThis.setInterval
	const origClearTimeout = globalThis.clearTimeout
	const origClearInterval = globalThis.clearInterval
	const findCaller = (stack: string): string | undefined => {
		const directCaller = stack.split('\n')[2] ?? ''
		if (!/\/dist\/src\//.test(directCaller) || directCaller.includes('node_modules') || directCaller.includes('clReplenisher')) return undefined
		return directCaller.trim()
	}
	const classify = (kind: 'timeout' | 'interval', caller: string, stack: string): TimerEntry['category'] => {
		if (caller.includes('/dist/src/txManager.js')) return 'txm_receipt_poll'
		if (kind === 'interval') return 'polling_loop'
		if (caller.includes('/dist/src/clSignerPool.js') && !stack.includes('scheduleFactRetry')) return 'fault_timeout'
		if (caller.includes('/dist/src/service.js') && stack.includes('ClStopFallback')) return 'fallback_check'
		return 'other'
	}
	const wrapHandle = <T extends object>(handle: T, entry: TimerEntry): T => {
		handleMap.set(handle, entry)
		const maybe = handle as { unref?: () => T }
		if (typeof maybe.unref === 'function') {
			const orig = maybe.unref.bind(handle)
			maybe.unref = () => {
				entry.unref = true
				return orig()
			}
		}
		return handle
	}
	globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
		const stack = new Error().stack ?? ''
		const caller = findCaller(stack)
		const handle = origSetTimeout(fn, delay, ...args)
		if (!caller) return handle
		const ctx = timerContext.getStore()
		const entry: TimerEntry = {
			kind: 'timeout',
			category: classify('timeout', caller, stack),
			caller,
			...(ctx ? { wallet: ctx.wallet, factStage: ctx.stage } : {}),
			delayMs: Number(delay ?? 0),
			unref: false,
			cleared: false,
			fn: () => fn(...args),
		}
		timerEntries.push(entry)
		return wrapHandle(handle, entry)
	}) as unknown as typeof setTimeout
	globalThis.setInterval = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
		const stack = new Error().stack ?? ''
		const caller = findCaller(stack)
		const handle = origSetInterval(fn, delay, ...args)
		if (!caller) return handle
		const entry: TimerEntry = {
			kind: 'interval',
			category: classify('interval', caller, stack),
			caller,
			delayMs: Number(delay ?? 0),
			unref: false,
			cleared: false,
			fn: () => fn(...args),
		}
		timerEntries.push(entry)
		return wrapHandle(handle, entry)
	}) as unknown as typeof setInterval
	globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
		const entry = handleMap.get(handle)
		if (entry) entry.cleared = true
		return origClearTimeout(handle)
	}) as typeof clearTimeout
	globalThis.clearInterval = ((handle?: ReturnType<typeof setInterval>) => {
		const entry = handleMap.get(handle)
		if (entry) entry.cleared = true
		return origClearInterval(handle)
	}) as typeof clearInterval
	t.after(() => {
		globalThis.setTimeout = origSetTimeout
		globalThis.setInterval = origSetInterval
		globalThis.clearTimeout = origClearTimeout
		globalThis.clearInterval = origClearInterval
	})

	// 1. Real start() + unlock(): 0 polling loops, 0 fallback timers, all fault timeouts 5s + unref + cleared.
	process.stderr.write('[h-trace] before-start\n')
	installOpenScopeStub(f.svc)
	f.svc.start()
	f.svc.setClListenersReady(true)
	await awaitBounded('h:unlock', f.svc.unlock(SERVICE_PASSWORD), 5_000)
	process.stderr.write('[h-trace] after-unlock\n')
	await awaitConditionBounded('h:cluster-members', () => internals.clCluster!.status().members === 2 && !internals.clPool.hasInFlightHydration(), 5_000)
	process.stderr.write('[h-trace] after-cluster-members\n')
	await sleep(30)
	process.stderr.write('[h-trace] after-unlock-sleep\n')

	assert.deepEqual(timerEntries.filter((e) => e.category === 'polling_loop'), [], 'start()+unlock() creates 0 polling-loop timers in service/pool/cluster')
	assert.deepEqual(timerEntries.filter((e) => e.category === 'fallback_check'), [], 'healthy watcher with no blocked jobs creates 0 fallback timers')
	assert.deepEqual(timerEntries.filter((e) => e.category === 'other'), [], 'no unclassified product timers')
	const unlockFaults = timerEntries.filter((e) => e.category === 'fault_timeout')
	assert.equal(unlockFaults.length, 6, 'start()+unlock() arms 6 fault timeouts (2 wallets x 3 facts)')
	assert.ok(unlockFaults.every((e) => e.delayMs === 5_000 && e.unref && e.cleared && Boolean(e.wallet) && Boolean(e.factStage)), 'all unlock fault timeouts are 5s, unrefed, cleared, and attributed to wallet+factStage')
	process.stderr.write('[h-trace] after-unlock-asserts\n')

	// 2. Normal payment path does NOT arm or wait on fallback timer.
	const jobNormal = enqueueGuardedSettlementForH(f.svc, 101, 0)
	internals.scheduleClDispatch()
	process.stderr.write('[h-trace] after-normal-schedule\n')
	await awaitConditionBounded('h:normal-job', () => sentKeys.includes(jobNormal.childId), 5_000)
	process.stderr.write('[h-trace] after-normal-job\n')
	assert.equal(timerEntries.filter((e) => e.category === 'fallback_check').length, 0, 'normal payment path creates 0 fallback timers')

	// 3. STOP active blocks a queued job -> exactly 1 active 60s fallback timer is armed.
	const RESCHEDULE_THRESHOLD = 2
	let rescheduleAfterStop = 0
	const origSchedule = internals.scheduleClDispatch.bind(f.svc)
	let rechecksBeforeBlock = formalStopRechecks
	internals.scheduleClDispatch = () => {
		if (stopActive && formalStopRechecks > rechecksBeforeBlock) {
			rescheduleAfterStop++
			if (rescheduleAfterStop > RESCHEDULE_THRESHOLD) return
		}
		return origSchedule()
	}
	stopActive = true
	rechecksBeforeBlock = formalStopRechecks
	const jobBlocked = enqueueGuardedSettlementForH(f.svc, 102, 0, getAddress(zeroPadValue('0xbeef', 20)))
	process.stderr.write('[h-trace] before-blocked-schedule\n')
	origSchedule()
	await awaitConditionBounded('h:stop-recheck', () => formalStopRechecks > rechecksBeforeBlock, 5_000)
	process.stderr.write('[h-trace] after-stop-recheck\n')
	const fbDeadline = Date.now() + 250
	while (timerEntries.filter((e) => e.category === 'fallback_check' && !e.cleared).length === 0 && Date.now() < fbDeadline) await sleep(10)
	process.stderr.write('[h-trace] after-fallback-wait\n')
	assert.ok(rescheduleAfterStop <= RESCHEDULE_THRESHOLD, `STOP-blocked job rescheduled dispatch ${rescheduleAfterStop} times (threshold <= ${RESCHEDULE_THRESHOLD}): 疑似派发空转`)
	const activeFallbacks = timerEntries.filter((e) => e.category === 'fallback_check' && !e.cleared)
	process.stderr.write('[h-trace] before-fallback-assert\n')
	assert.equal(activeFallbacks.length, 1, 'STOP-blocked job arms exactly 1 fallback timer')
	assert.equal(activeFallbacks[0]!.delayMs, 60_000, 'fallback timer interval is 60s')
	assert.equal(activeFallbacks[0]!.unref, true, 'fallback timer is unrefed')
	assert.equal(sentKeys.includes(jobBlocked.childId), false, 'job is not sent while STOP is active')

	// Simulate missed watcher event: STOP opens without any fs.watch event.
	stopActive = false
	const rechecksBeforeFallback = formalStopRechecks
	activeFallbacks[0]!.cleared = true
	activeFallbacks[0]!.fn()
	process.stderr.write('[h-trace] after-fallback-fn\n')
	await awaitConditionBounded('h:fallback-dispatch', () => sentKeys.includes(jobBlocked.childId), 5_000)
	process.stderr.write('[h-trace] after-fallback-dispatch\n')
	assert.ok(formalStopRechecks > rechecksBeforeFallback, 'fallback runs formal STOP recheck before dispatching')
	await awaitConditionBounded('h:fallback-cancel', () => timerEntries.filter((e) => e.category === 'fallback_check' && !e.cleared).length === 0, 5_000)
	assert.equal(timerEntries.filter((e) => e.category === 'fallback_check' && !e.cleared).length, 0, 'fallback timer is cancelled once STOP-blocked jobs clear and watcher is healthy')
	process.stderr.write('[h-trace] end\n')
}

type ScheduleSourceBucket = 'hydrate' | 'replenish' | 'factsChanged' | 'dispatchFinally' | 'other'
type ScheduleSourceCounts = Record<ScheduleSourceBucket, number> & { total: number; otherFrames: string[] }

function emptyScheduleSourceCounts(): ScheduleSourceCounts {
	return { hydrate: 0, replenish: 0, factsChanged: 0, dispatchFinally: 0, other: 0, total: 0, otherFrames: [] }
}

let cachedServiceDispatchRange: { start: number; end: number } | undefined
function getServiceDispatchLineRange(): { start: number; end: number } {
	if (cachedServiceDispatchRange) return cachedServiceDispatchRange
	const text = readFileSync(join(__dirname, '../src/service.js'), 'utf8')
	const lines = text.split('\n')
	const start = lines.findIndex((line) => line.includes('dispatchClJobs() {')) + 1
	const end = lines.findIndex((line, idx) => idx >= start && line.includes('async runClLegacyParent(')) + 1
	cachedServiceDispatchRange = { start, end: end > start ? end : start + 150 }
	return cachedServiceDispatchRange
}

function classifyScheduleSource(stack: string): { bucket: ScheduleSourceBucket; frame: string } {
	const frames = stack.split('\n').slice(1).map((line) => line.trim())
	const joined = frames.join('\n')
	if (joined.includes('rehydrateClPool') || joined.includes('onClLaneReady') || joined.includes('onLaneReady') || joined.includes('admitClusterWallet')) {
		return { bucket: 'hydrate', frame: frames[0] ?? '' }
	}
	if (joined.includes('clReplenisher') || joined.includes('ClReplenisher')) {
		return { bucket: 'replenish', frame: frames[0] ?? '' }
	}
	if (joined.includes('onFactsChanged')) {
		return { bucket: 'factsChanged', frame: frames[0] ?? '' }
	}
	const range = getServiceDispatchLineRange()
	const dispatchFrame = frames.find((frame) => {
		const match = /\/dist\/src\/service\.js:(\d+):/.exec(frame)
		if (!match) return false
		const lineNo = Number(match[1])
		return lineNo >= range.start && lineNo <= range.end
	})
	if (joined.includes('dispatchClJobs') || dispatchFrame) {
		return { bucket: 'dispatchFinally', frame: dispatchFrame ?? frames[0] ?? '' }
	}
	return { bucket: 'other', frame: frames.find((f) => /\/dist\/src\//.test(f)) ?? frames[1] ?? frames[0] ?? '' }
}

function recordScheduleSource(counts: ScheduleSourceCounts, stack: string): void {
	const { bucket, frame } = classifyScheduleSource(stack)
	counts[bucket]++
	counts.total++
	if (bucket === 'other' && counts.otherFrames.length < 20) counts.otherFrames.push(frame)
}

function trackReplenishImmediateTimers(): { activeZeroTimers(): number; restore(): void } {
	const origSetTimeout = globalThis.setTimeout
	const origClearTimeout = globalThis.clearTimeout
	const active = new Set<unknown>()
	globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
		const stack = new Error().stack ?? ''
		const isZeroReplenish = Number(delay ?? 0) === 0 && stack.includes('clReplenisher')
		if (!isZeroReplenish) return origSetTimeout(fn, delay, ...args)
		let handle!: ReturnType<typeof setTimeout>
		const wrapped = (...cbArgs: unknown[]) => {
			active.delete(handle)
			return fn(...cbArgs)
		}
		handle = origSetTimeout(wrapped, delay, ...args)
		active.add(handle)
		return handle
	}) as unknown as typeof setTimeout
	globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
		active.delete(handle)
		return origClearTimeout(handle)
	}) as typeof clearTimeout
	return {
		activeZeroTimers: () => active.size,
		restore: () => {
			globalThis.setTimeout = origSetTimeout
			globalThis.clearTimeout = origClearTimeout
		},
	}
}

async function awaitClInitAndReplenishSettled(
	label: string,
	internals: {
		clPool: ClSignerPool
		clReplenisher?: { inFlight?: boolean; pendingKick?: boolean; status(): { state: string; waitReason: string | null } }
	},
	timerTracker: { activeZeroTimers(): number },
	ms = 5_000,
): Promise<void> {
	const isSettled = () =>
		!internals.clPool.hasInFlightHydration() &&
		timerTracker.activeZeroTimers() === 0 &&
		(!internals.clReplenisher || (!internals.clReplenisher.inFlight && !internals.clReplenisher.pendingKick && internals.clReplenisher.status().state !== 'checking'))
	let faultTimer: ReturnType<typeof setTimeout> | undefined
	try {
		await Promise.race([
			awaitConditionBounded(label, isSettled, ms),
			new Promise<never>((_resolve, reject) => {
				faultTimer = setTimeout(() => {
					reject(new assert.AssertionError({ message: `${label} fault timer expired after ${ms}ms`, operator: 'fail' }))
				}, ms)
			}),
		])
	} finally {
		if (faultTimer !== undefined) clearTimeout(faultTimer)
	}
}

async function scenarioIChildStop(t: ChildTestHook): Promise<void> {
	const f = await createServiceFixture(t, { walletCount: 2 })
	const internals = f.svc as unknown as {
		clPool: ClSignerPool
		clReplenisher?: { inFlight?: boolean; pendingKick?: boolean; status(): { state: string; waitReason: string | null } }
		dispatchClJobs(): void
		scheduleClDispatch(): void
		runClChild(job: unknown, work: unknown): Promise<{ request: unknown; limits: ReadonlyMap<string, bigint>; qualificationVersion: number } | undefined>
		sendClChild(job: unknown, plan: unknown): Promise<void>
	}
	const preWaitSources = emptyScheduleSourceCounts()
	const postWaitSources = emptyScheduleSourceCounts()
	const RESCHEDULE_THRESHOLD = 2
	let initSettled = false
	let stopRefusalSeen = false
	let rescheduleAfterStop = 0
	const origSchedule = internals.scheduleClDispatch.bind(f.svc)
	internals.scheduleClDispatch = () => {
		const stack = new Error().stack ?? ''
		if (!initSettled) {
			recordScheduleSource(preWaitSources, stack)
			return origSchedule()
		}
		if (stopRefusalSeen) {
			recordScheduleSource(postWaitSources, stack)
			rescheduleAfterStop++
			if (rescheduleAfterStop > RESCHEDULE_THRESHOLD) return
		}
		return origSchedule()
	}

	const replenishTracker = trackReplenishImmediateTimers()
	t.after(() => replenishTracker.restore())
	installOpenScopeStub(f.svc)
	f.svc.start()
	f.svc.setClListenersReady(true)
	await awaitBounded('i-child-stop:unlock', f.svc.unlock(SERVICE_PASSWORD), 5_000)
	await awaitClInitAndReplenishSettled('i-child-stop:init-and-replenish', internals, replenishTracker, 5_000)
	initSettled = true

	let dispatchCount = 0
	const origDispatch = internals.dispatchClJobs.bind(f.svc)
	internals.dispatchClJobs = () => {
		dispatchCount++
		return origDispatch()
	}

	const plan = { request: {}, limits: new Map([[f.members[0]!, 100_000n]]), qualificationVersion: 1 }
	internals.runClChild = async () => plan
	internals.sendClChild = async () => {
		stopRefusalSeen = true
		throw denied('Claim STOP is active at send', {
			reason: 'stop',
			clFailureKind: 'STOP',
			clPreSignStop: true,
			clConfirmedUnsent: { stage: 'stop-wait', wallet: f.members[0]!, leaseId: 'lease-1' },
		})
	}

	enqueueGuardedSettlement(f.svc, '3')
	const countBeforeSpinCheck = dispatchCount
	const auditCountBefore = readAuditEvents(f.dir).filter((e) => e.event === 'cl.job.wait').length
	origSchedule()
	await sleep(120)
	const dispatchDelta = dispatchCount - countBeforeSpinCheck
	const waitAuditDelta = readAuditEvents(f.dir).filter((e) => e.event === 'cl.job.wait').length - auditCountBefore
	process.stderr.write(`[i-sources] scenario=i-child-stop preWait=${JSON.stringify(preWaitSources)} postWait=${JSON.stringify(postWaitSources)}\n`)
	assert.equal(stopRefusalSeen, true, 'sendClChild was invoked and threw STOP refusal')
	assert.ok(rescheduleAfterStop <= RESCHEDULE_THRESHOLD, `STOP refusal after runClChild rescheduled dispatch ${rescheduleAfterStop} times (threshold <= ${RESCHEDULE_THRESHOLD}): 疑似派发空转`)
	assert.ok(dispatchDelta <= 2, `STOP refusal after runClChild must NOT spin dispatchClJobs (saw ${dispatchDelta} calls in 120ms)`)
	assert.ok(waitAuditDelta <= 2, `STOP refusal must NOT linearly grow cl.job.wait audits (saw ${waitAuditDelta} events in 120ms)`)
}

async function scenarioILegacyStop(t: ChildTestHook): Promise<void> {
	const f = await createServiceFixture(t, { walletCount: 2 })
	const internals = f.svc as unknown as {
		clPool: ClSignerPool
		clReplenisher?: { inFlight?: boolean; pendingKick?: boolean; status(): { state: string; waitReason: string | null } }
		dispatchClJobs(): void
		scheduleClDispatch(): void
		runClLegacyParent(reservation: unknown, call: unknown, work: unknown): Promise<{ request: unknown; limits: ReadonlyMap<string, bigint>; qualificationVersion: number }>
		sendClLegacyParent(reservation: unknown, plan: unknown): Promise<void>
	}
	const preWaitSources = emptyScheduleSourceCounts()
	const postWaitSources = emptyScheduleSourceCounts()
	const RESCHEDULE_THRESHOLD = 2
	let initSettled = false
	let stopRefusalSeen = false
	let rescheduleAfterStop = 0
	const origSchedule = internals.scheduleClDispatch.bind(f.svc)
	internals.scheduleClDispatch = () => {
		const stack = new Error().stack ?? ''
		if (!initSettled) {
			recordScheduleSource(preWaitSources, stack)
			return origSchedule()
		}
		if (stopRefusalSeen) {
			recordScheduleSource(postWaitSources, stack)
			rescheduleAfterStop++
			if (rescheduleAfterStop > RESCHEDULE_THRESHOLD) return
		}
		return origSchedule()
	}

	const replenishTracker = trackReplenishImmediateTimers()
	t.after(() => replenishTracker.restore())
	installOpenScopeStub(f.svc)
	f.svc.start()
	f.svc.setClListenersReady(true)
	await awaitBounded('i-legacy-stop:unlock', f.svc.unlock(SERVICE_PASSWORD), 5_000)
	await awaitClInitAndReplenishSettled('i-legacy-stop:init-and-replenish', internals, replenishTracker, 5_000)
	initSettled = true

	let dispatchCount = 0
	const origDispatch = internals.dispatchClJobs.bind(f.svc)
	internals.dispatchClJobs = () => {
		dispatchCount++
		return origDispatch()
	}

	const plan = { request: {}, limits: new Map([[f.members[0]!, 100_000n]]), qualificationVersion: 1 }
	const legacyRes = { client: 'vdr-payout', paymentKey: `vdr-settle:0x${'4'.repeat(64)}`, fingerprint: `0x${'5'.repeat(64)}` }
	const legacyCall = { array: 'beamio_vdr_payout', to: VDR_CONTRACT, data: '0x', sources: [] }
	const origAdmission = (internals as unknown as { clAdmission: { nextJobs: (n: number, a?: number) => unknown[]; nextLegacyParentJobs: (n: number) => unknown[] } }).clAdmission
	origAdmission.nextJobs = () => []
	origAdmission.nextLegacyParentJobs = () => [{ sequence: 1, reservation: legacyRes, call: legacyCall }]
	internals.runClLegacyParent = async () => plan
	internals.sendClLegacyParent = async () => {
		stopRefusalSeen = true
		throw denied('Claim STOP is active at legacy send', { reason: 'stop', clFailureKind: 'STOP' })
	}

	const countBeforeLegacy = dispatchCount
	const legacyAuditBefore = readAuditEvents(f.dir).filter((e) => e.event === 'cl.legacy_parent.wait').length
	origSchedule()
	await sleep(120)
	const legacyDispatchDelta = dispatchCount - countBeforeLegacy
	const legacyAuditDelta = readAuditEvents(f.dir).filter((e) => e.event === 'cl.legacy_parent.wait').length - legacyAuditBefore
	process.stderr.write(`[i-sources] scenario=i-legacy-stop preWait=${JSON.stringify(preWaitSources)} postWait=${JSON.stringify(postWaitSources)}\n`)
	assert.equal(stopRefusalSeen, true, 'sendClLegacyParent was invoked and threw STOP refusal')
	assert.ok(rescheduleAfterStop <= RESCHEDULE_THRESHOLD, `legacy parent STOP refusal rescheduled dispatch ${rescheduleAfterStop} times (threshold <= ${RESCHEDULE_THRESHOLD}): 疑似派发空转`)
	assert.ok(legacyDispatchDelta <= 2, `legacy parent STOP refusal must NOT spin dispatchClJobs (saw ${legacyDispatchDelta})`)
	assert.ok(legacyAuditDelta <= 2, `legacy parent STOP refusal must NOT spin cl.legacy_parent.wait audits (saw ${legacyAuditDelta})`)
}

async function scenarioICoalesce(t: ChildTestHook): Promise<void> {
	const f = await createServiceFixture(t, { walletCount: 2 })
	const internals = f.svc as unknown as {
		clPool: ClSignerPool
		clReplenisher?: { inFlight?: boolean; pendingKick?: boolean; status(): { state: string; waitReason: string | null } }
		dispatchClJobs(): void
		scheduleClDispatch(): void
	}
	const replenishTracker = trackReplenishImmediateTimers()
	t.after(() => replenishTracker.restore())
	installOpenScopeStub(f.svc)
	f.svc.start()
	f.svc.setClListenersReady(true)
	await awaitBounded('i-coalesce:unlock', f.svc.unlock(SERVICE_PASSWORD), 5_000)
	await awaitClInitAndReplenishSettled('i-coalesce:init-and-replenish', internals, replenishTracker, 5_000)

	let dispatchCount = 0
	const origDispatch = internals.dispatchClJobs.bind(f.svc)
	internals.dispatchClJobs = () => {
		dispatchCount++
		return origDispatch()
	}

	const countBeforeCoalesce = dispatchCount
	for (let i = 0; i < 10; i++) internals.scheduleClDispatch()
	await sleep(20)
	assert.equal(dispatchCount - countBeforeCoalesce, 1, '10 synchronous scheduleClDispatch() calls coalesce into 1 microtask dispatch')
}

async function runChildScenario(scenario: string): Promise<void> {
	const ctx = createChildTestHook()
	try {
		if (scenario === 'h') await scenarioH(ctx.t)
		else if (scenario === 'i-child-stop') await scenarioIChildStop(ctx.t)
		else if (scenario === 'i-legacy-stop') await scenarioILegacyStop(ctx.t)
		else if (scenario === 'i-coalesce') await scenarioICoalesce(ctx.t)
		else throw new Error(`unknown child scenario: ${scenario}`)
	} finally {
		await ctx.cleanup()
		process.stderr.write(`[h-trace] runChildScenario-finally(${scenario}) activeResources=${JSON.stringify(process.getActiveResourcesInfo?.() ?? [])}\n`)
	}
}

if (CHILD_SCENARIO) {
	void runChildScenario(CHILD_SCENARIO).catch((error: unknown) => {
		if (error instanceof assert.AssertionError) {
			process.stderr.write(`__CHILD_ASSERT__${JSON.stringify({
				message: error.message,
				actual: error.actual,
				expected: error.expected,
				operator: error.operator,
			})}\n`)
		} else {
			process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
		}
		process.stderr.write(`[h-trace] child-catch(${CHILD_SCENARIO}) activeResources=${JSON.stringify(process.getActiveResourcesInfo?.() ?? [])}\n`)
		process.exitCode = 1
	}).finally(() => {
		process.stderr.write(`[h-trace] child-finally(${CHILD_SCENARIO}) activeResources=${JSON.stringify(process.getActiveResourcesInfo?.() ?? [])}\n`)
	})
}

runTest('(h) missed STOP-release event recovers via 60s fallback while normal path bypasses fallback, with start()/unlock() timer attribution', async () => {
	await runScenarioInChild('h', 10_000)
})

runTest('(i) spin-loop prevention: madeProgress reset on STOP refusal after runClChild, microtask coalescing, and bounded dispatch/audit counts', async () => {
	const failures: string[] = []
	for (const [scenario, timeoutMs] of [['i-child-stop', 10_000], ['i-legacy-stop', 10_000], ['i-coalesce', 10_000]] as const) {
		try {
			await runScenarioInChild(scenario, timeoutMs)
		} catch (error: unknown) {
			failures.push(error instanceof Error ? error.message : String(error))
		}
	}
	assert.equal(failures.length, 0, failures.join('\n---\n'))
})

runTest('(j) service-level per-lane admission: admin-only, redeemAdmin-only, neither, and negative controls', async (t) => {
	const adminSelector = new Interface(['function admins(address) view returns (bool)']).getFunction('admins')!.selector.toLowerCase()
	const redeemSelector = new Interface(['function redeemAdmins(address) view returns (bool)']).getFunction('redeemAdmins')!.selector.toLowerCase()
	const adminSet = new Set<string>()
	const redeemSet = new Set<string>()
	const failAdminRead = new Set<string>()
	const rpcCalls: Array<{ method: string; selector?: string; wallet?: string }> = []

	const rpcServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = []
		req.on('data', (c: Buffer) => chunks.push(c))
		req.on('end', () => {
			const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params?: unknown[] }
			if (msg.method === 'eth_chainId') {
				rpcCalls.push({ method: msg.method })
				res.writeHead(200, { 'content-type': 'application/json' })
				res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: toQuantity(CL_CHAIN_ID) }))
				return
			}
			if (msg.method === 'eth_getBalance') {
				const who = ('0x' + String(msg.params?.[0] ?? '').slice(-40)).toLowerCase()
				rpcCalls.push({ method: msg.method, wallet: who })
				res.writeHead(200, { 'content-type': 'application/json' })
				res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: toQuantity(FULL_BALANCE_WEI) }))
				return
			}
			if (msg.method === 'eth_call') {
				const data = String((msg.params?.[0] as { data?: string })?.data ?? '').toLowerCase()
				const selector = data.slice(0, 10)
				const who = '0x' + data.slice(-40)
				rpcCalls.push({ method: msg.method, selector, wallet: who })
				if (selector === adminSelector && failAdminRead.has(who)) {
					res.writeHead(200, { 'content-type': 'application/json' })
					res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'injected admin RPC fault' } }))
					return
				}
				const ok = selector === adminSelector ? adminSet.has(who) : selector === redeemSelector ? redeemSet.has(who) : false
				res.writeHead(200, { 'content-type': 'application/json' })
				res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: `0x${'0'.repeat(63)}${ok ? '1' : '0'}` }))
				return
			}
			res.writeHead(200, { 'content-type': 'application/json' })
			res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: null }))
		})
	})
	await new Promise<void>((resolve) => rpcServer.listen(0, '127.0.0.1', () => resolve()))
	const port = (rpcServer.address() as { port: number }).port

	type PoolWithSettle = {
		hasInFlightHydration(): boolean
		withdrawWalletAssessment(): { wallets: string[]; complete: boolean }
		settlementWalletAssessment(): { wallets: string[]; complete: boolean }
	}

	try {
		// Scenario 1: admin-only wallet (withdraw allowed, settlement excluded & un-leasable).
		{
			const s1Hook = createChildTestHook()
			try {
				const f = await createServiceFixture(s1Hook.t, { walletCount: 2, rpcUrl: `http://127.0.0.1:${port}` })
				const [wAdminOnly, wNeither] = f.members as [string, string]
				adminSet.clear(); redeemSet.clear(); failAdminRead.clear()
				adminSet.add(wAdminOnly.toLowerCase())
				installOpenScopeStub(f.svc)
				f.svc.start()
				f.svc.setClListenersReady(true)
				await awaitBounded('j-s1:unlock', f.svc.unlock(SERVICE_PASSWORD), 5_000)
				const internals = f.svc as unknown as { clPool: PoolWithSettle; clCluster: WalletCluster }
				await awaitConditionBounded('j-s1:hydrate', () => internals.clCluster.hasMember(wAdminOnly) && !internals.clPool.hasInFlightHydration(), 5_000)

				const readiness = f.svc.clReadinessStatus() as { withdrawReady: boolean; fullyReady: boolean; wallets: Array<{ address: string; roles: { admin: boolean; redeemAdmin: boolean } }> }
				assert.equal(readiness.withdrawReady, true, 'admin-only wallet makes withdrawReady true')
				assert.equal(readiness.fullyReady, false, 'negative control: without redeemAdmin, fullyReady stays false')
				assert.deepEqual(readiness.wallets.find((w) => w.address === wAdminOnly)?.roles, { admin: true, redeemAdmin: false })
				assert.ok(internals.clPool.withdrawWalletAssessment().wallets.includes(wAdminOnly), 'withdraw lane admits admin-only wallet')
				assert.ok(!internals.clPool.settlementWalletAssessment().wallets.includes(wAdminOnly), 'negative control: settlement lane excludes admin-only wallet')
				assert.equal(internals.clCluster.hasMember(wNeither), false, 'negative control: neither-role wallet excluded from cluster')

				// The lease gate keeps its threshold: fewer than two qualified wallets (admin and redeemAdmin, funded) never takes a lease, on any lane.
				// A lone admin-only wallet is eligible for the withdraw lane but is not a qualified wallet, so no lease is taken. The lane lease itself
				// is verified with the threshold met in scenario 4.
				assert.equal((f.svc as unknown as { canTakeClLease(pool: unknown): boolean }).canTakeClLease(internals.clPool), false,
					'below the two-qualified-wallet threshold no lease is taken, even for an eligible admin-only wallet')
				const settleAccepts = (wallet: string) => internals.clPool.settlementWalletAssessment().wallets.includes(wallet)
				assert.equal(settleAccepts(wAdminOnly), false, 'negative control: settlement lane cannot lease admin-only wallet')
			} finally {
				await s1Hook.cleanup()
			}
		}

		// Scenario 2: redeemAdmin-only wallet (settlement allowed, withdraw excluded & un-leasable).
		{
			const s2Hook = createChildTestHook()
			try {
				const f = await createServiceFixture(s2Hook.t, { walletCount: 2, rpcUrl: `http://127.0.0.1:${port}` })
				const [wRedeemOnly, wNeither] = f.members as [string, string]
				adminSet.clear(); redeemSet.clear(); failAdminRead.clear()
				redeemSet.add(wRedeemOnly.toLowerCase())
				installOpenScopeStub(f.svc)
				f.svc.start()
				f.svc.setClListenersReady(true)
				await awaitBounded('j-s2:unlock', f.svc.unlock(SERVICE_PASSWORD), 5_000)
				const internals = f.svc as unknown as { clPool: PoolWithSettle; clCluster: WalletCluster }
				await awaitConditionBounded('j-s2:hydrate', () => internals.clCluster.hasMember(wRedeemOnly) && !internals.clPool.hasInFlightHydration(), 5_000)

				const readiness = f.svc.clReadinessStatus() as { withdrawReady: boolean; fullyReady: boolean; wallets: Array<{ address: string; roles: { admin: boolean; redeemAdmin: boolean } }> }
				assert.equal(readiness.withdrawReady, false, 'negative control: redeemAdmin-only leaves withdrawReady false')
				assert.equal(readiness.fullyReady, false, 'negative control: redeemAdmin-only leaves fullyReady false')
				assert.deepEqual(readiness.wallets.find((w) => w.address === wRedeemOnly)?.roles, { admin: false, redeemAdmin: true })
				assert.ok(internals.clPool.settlementWalletAssessment().wallets.includes(wRedeemOnly), 'settlement lane admits redeemAdmin-only wallet')
				assert.ok(!internals.clPool.withdrawWalletAssessment().wallets.includes(wRedeemOnly), 'negative control: withdraw lane excludes redeemAdmin-only wallet')
				assert.equal(internals.clCluster.hasMember(wNeither), false)

				// Same gate: a lone redeemAdmin-only wallet is settlement-eligible but not a qualified wallet, so no lease is taken (lane lease: scenario 4).
				assert.equal((f.svc as unknown as { canTakeClLease(pool: unknown): boolean }).canTakeClLease(internals.clPool), false,
					'below the two-qualified-wallet threshold no lease is taken, even for an eligible redeemAdmin-only wallet')
				assert.equal(internals.clPool.withdrawWalletAssessment().wallets.includes(wRedeemOnly), false, 'negative control: withdraw lane cannot lease redeemAdmin-only wallet')
			} finally {
				await s2Hook.cleanup()
			}
		}

		// Scenario 3: neither role + RPC failure negative control + addAdmin grant only opens withdraw lane.
		{
			const s3Hook = createChildTestHook()
			try {
				const f = await createServiceFixture(s3Hook.t, { walletCount: 2, rpcUrl: `http://127.0.0.1:${port}` })
				const [wNeither, wFaulty] = f.members as [string, string]
				adminSet.clear(); redeemSet.clear(); failAdminRead.clear()
				failAdminRead.add(wFaulty.toLowerCase())
				installOpenScopeStub(f.svc)
				f.svc.start()
				f.svc.setClListenersReady(true)
				await awaitBounded('j-s3:unlock', f.svc.unlock(SERVICE_PASSWORD), 5_000)
				const internals = f.svc as unknown as {
					clPool: PoolWithSettle
					clCluster: WalletCluster
					requireUnlocked(): { pm: string }
					txm: { save(rec: unknown): void }
				}
				await awaitConditionBounded('j-s3:hydrate', () => !internals.clPool.hasInFlightHydration(), 5_000)

				const readiness = f.svc.clReadinessStatus() as { withdrawReady: boolean; fullyReady: boolean; wallets: Array<{ address: string }> }
				assert.equal(readiness.withdrawReady, false)
				assert.equal(readiness.fullyReady, false)
				assert.equal(readiness.wallets.some((w) => w.address === wFaulty), false, 'negative control: failed admin read omits wFaulty rather than coercing to false')
				assert.equal(internals.clCluster.hasMember(wNeither), false, 'neither-role wallet excluded from cluster')
				assert.equal(internals.clCluster.hasMember(wFaulty), false, 'failed-read wallet excluded from cluster')
				assert.deepEqual(internals.clPool.withdrawWalletAssessment().wallets, [])
				assert.deepEqual(internals.clPool.settlementWalletAssessment().wallets, [])

				// Mined addAdmin grant for wNeither with redeemAdmin=false admits wNeither for withdraw ONLY, never settlement.
				const pm = internals.requireUnlocked().pm
				adminSet.add(wNeither.toLowerCase())
				internals.txm.save(makeGrantRecord(pm, wNeither, 'mined'))
				await awaitConditionBounded('j-s3:grant-admit', () => internals.clCluster.hasMember(wNeither), 5_000)
				assert.ok(internals.clPool.withdrawWalletAssessment().wallets.includes(wNeither), 'mined addAdmin admits wNeither to withdraw lane')
				assert.ok(!internals.clPool.settlementWalletAssessment().wallets.includes(wNeither), 'negative control: mined addAdmin never admits wNeither to settlement lane')
			} finally {
				await s3Hook.cleanup()
			}
		}

		// Scenario 4: the threshold is met (two qualified wallets: admin and redeemAdmin) next to an admin-only and a redeemAdmin-only wallet.
		// Each lane then leases exactly its own wallet; the other lane's predicate refuses it. Both listeners are ready, as at the gate.
		{
			const s4Hook = createChildTestHook()
			let f4: Awaited<ReturnType<typeof createServiceFixture>> | undefined
			try {
				f4 = await createServiceFixture(s4Hook.t, { walletCount: 4, rpcUrl: `http://127.0.0.1:${port}` })
				const f = f4
				const [wAdminOnly, wRedeemOnly, wQ1, wQ2] = f.members as [string, string, string, string]
				adminSet.clear(); redeemSet.clear(); failAdminRead.clear()
				for (const w of [wAdminOnly, wQ1, wQ2]) adminSet.add(w.toLowerCase())
				for (const w of [wRedeemOnly, wQ1, wQ2]) redeemSet.add(w.toLowerCase())
				installOpenScopeStub(f.svc)
				f.svc.start()
				f.svc.setClListenersReady(true)
				await awaitBounded('j-s4:unlock', f.svc.unlock(SERVICE_PASSWORD), 5_000)
				const internals = f.svc as unknown as { clPool: PoolWithSettle; clCluster: WalletCluster }
				// The lease probe reads the real STOP observation (Linux only); STOP is not what this scenario judges, so it is open, as in the other service scenarios.
				;(f.svc as unknown as { openClStop: () => unknown }).openClStop = () => ({ recheck: async () => undefined, close: () => undefined })
				await awaitConditionBounded('j-s4:hydrate', () => [wAdminOnly, wRedeemOnly, wQ1, wQ2].every((w) => internals.clCluster.hasMember(w)) && !internals.clPool.hasInFlightHydration(), 5_000)
				assert.equal((f.svc as unknown as { canTakeClLease(pool: unknown): boolean }).canTakeClLease(internals.clPool), true, 'threshold met: the gate allows a lease')

				const leasedWithdraw = await awaitClusterRunBounded('j-s4:withdraw-lease', internals.clCluster, 'w4-admin-only',
					internals.clCluster.run('w4-admin-only', async (wallet) => wallet,
						(wallet) => wallet === wAdminOnly && internals.clPool.withdrawWalletAssessment().wallets.includes(wallet)), 5_000)
				assert.equal(leasedWithdraw, wAdminOnly, 'withdraw lane leases the admin-only wallet once the threshold is met')
				assert.equal(internals.clPool.settlementWalletAssessment().wallets.includes(wAdminOnly), false, 'negative control: settlement lane refuses the admin-only wallet')

				const leasedSettle = await awaitClusterRunBounded('j-s4:settlement-lease', internals.clCluster, 's4-redeem-only',
					internals.clCluster.run('s4-redeem-only', async (wallet) => wallet,
						(wallet) => wallet === wRedeemOnly && internals.clPool.settlementWalletAssessment().wallets.includes(wallet)), 5_000)
				assert.equal(leasedSettle, wRedeemOnly, 'settlement lane leases the redeemAdmin-only wallet once the threshold is met')
				assert.equal(internals.clPool.withdrawWalletAssessment().wallets.includes(wRedeemOnly), false, 'negative control: withdraw lane refuses the redeemAdmin-only wallet')
			} finally {
				// This scenario leases and dispatches, so activity that writes the audit log may still be in flight: stop the service and wait,
				// event-driven and bounded, until the replenisher and hydration are idle before the directory is removed.
				f4?.svc.stop()
				if (f4) {
					const quiet = f4.svc as unknown as { clReplenisher?: { inFlight?: boolean }; clPool: { hasInFlightHydration(): boolean } }
					await awaitConditionBounded('j-s4:quiesce', () => !quiet.clReplenisher?.inFlight && !quiet.clPool.hasInFlightHydration(), 5_000)
				}
				await s4Hook.cleanup()
			}
		}
	} finally {
		rpcServer.closeAllConnections?.()
		await new Promise<void>((done) => rpcServer.close(() => done()))
		assert.equal(rpcServer.listening, false, 'rpcServer must be closed after teardown')
	}
})

runTest('(h-wrong-key-neg) fabricated eventKey is rejected by clAdmission unique-source-row check', async (t) => {
	const f = await createServiceFixture(t, { walletCount: 2 })
	const internals = f.svc as unknown as {
		clPool: ClSignerPool
		clAdmission: { nextJobs(limit: number): Array<{ job: { paymentKey: string; childId: string; call: { data: string; sources: unknown } } }> }
		scheduleClDispatch(): void
	}
	installOpenScopeStub(f.svc)
	f.svc.start()
	f.svc.setClListenersReady(true)
	await awaitBounded('wrong-key:unlock', f.svc.unlock(SERVICE_PASSWORD), 5_000)
	await awaitConditionBounded('wrong-key:hydrate', () => !internals.clPool.hasInFlightHydration(), 5_000)

	const fabricated = enqueueGuardedSettlement(f.svc, '1')
	const queued = internals.clAdmission.nextJobs(10).find((entry) => entry.job.paymentKey === fabricated.paymentKey)
	assert.ok(queued, 'fabricated job is queued in admission ledger')
	assert.throws(
		() => clJobSourceRows(queued!.job.call.data, queued!.job.call.sources),
		(error: unknown) => error instanceof SignerError && error.message.includes('does not bind a unique source row'),
		'clJobSourceRows must reject fabricated eventKey with unique-source-row refusal',
	)
	internals.scheduleClDispatch()
	await awaitConditionBounded(
		'wrong-key:audit',
		() => readAuditEvents(f.dir).some((e) => e.event === 'cl.job.wait' && e.child === queued!.job.childId && String(e.reason ?? '').includes('does not bind a unique source row')),
		5_000,
	)
})

async function startHealthyRpcServer(t: { after(fn: () => void | Promise<void>): void }): Promise<string> {
	const rpcServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = []
		req.on('data', (c: Buffer) => chunks.push(c))
		req.on('end', () => {
			const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string }
			let result: unknown = null
			if (msg.method === 'eth_chainId') result = toQuantity(CL_CHAIN_ID)
			else if (msg.method === 'eth_getBalance') result = toQuantity(FULL_BALANCE_WEI)
			else if (msg.method === 'eth_call') result = `0x${'0'.repeat(63)}1`
			else if (msg.method === 'eth_gasPrice' || msg.method === 'eth_maxPriorityFeePerGas') result = '0x3b9aca00'
			const body = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })
			res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
			res.end(body)
		})
	})
	await new Promise<void>((resolve) => rpcServer.listen(0, '127.0.0.1', () => resolve()))
	t.after(() => {
		rpcServer.closeAllConnections?.()
		return new Promise<void>((done) => rpcServer.close(() => done()))
	})
	return `http://127.0.0.1:${(rpcServer.address() as { port: number }).port}`
}

runTest('(s4-1) STOP refusal after runClChild does not reschedule dispatchClJobs', async (t) => {
	const f = await createServiceFixture(t, { walletCount: 2 })
	const internals = f.svc as unknown as {
		clPool: ClSignerPool
		clReplenisher?: { inFlight?: boolean; pendingKick?: boolean; status(): { state: string; waitReason: string | null } }
		scheduleClDispatch(): void
		runClChild(job: unknown, work: unknown): Promise<{ request: unknown; limits: ReadonlyMap<string, bigint>; qualificationVersion: number } | undefined>
		sendClChild(job: unknown, plan: unknown): Promise<void>
	}
	const replenishTracker = trackReplenishImmediateTimers()
	t.after(() => replenishTracker.restore())
	installOpenScopeStub(f.svc)
	f.svc.start()
	f.svc.setClListenersReady(true)
	await awaitBounded('s4-1:unlock', f.svc.unlock(SERVICE_PASSWORD), 5_000)
	await awaitClInitAndReplenishSettled('s4-1:init', internals, replenishTracker, 5_000)

	let stopRefusalSeen = false
	let rescheduleAfterStop = 0
	const origSchedule = internals.scheduleClDispatch.bind(f.svc)
	internals.scheduleClDispatch = () => {
		if (stopRefusalSeen) {
			rescheduleAfterStop++
			if (rescheduleAfterStop > 2) return
		}
		return origSchedule()
	}
	const plan = { request: {}, limits: new Map([[f.members[0]!, 100_000n]]), qualificationVersion: 1 }
	internals.runClChild = async () => plan
	internals.sendClChild = async () => {
		stopRefusalSeen = true
		throw denied('Claim STOP active', { reason: 'stop', clFailureKind: 'STOP' })
	}

	enqueueGuardedSettlementForH(f.svc, 201, 0)
	origSchedule()
	for (let i = 0; i < 12; i++) await Promise.resolve()
	assert.equal(stopRefusalSeen, true, 'sendClChild was invoked and threw STOP refusal')
	assert.equal(rescheduleAfterStop, 0, 'STOP refusal must not trigger any reschedule of dispatchClJobs')
})

runTest('(s4-2) multiple simultaneous events coalesce into a single microtask dispatch', async (t) => {
	const f = await createServiceFixture(t, { walletCount: 2 })
	const internals = f.svc as unknown as {
		clPool: ClSignerPool
		clCluster?: WalletCluster
		clReplenisher?: { inFlight?: boolean; pendingKick?: boolean; status(): { state: string; waitReason: string | null } }
		dispatchClJobs(): void
		scheduleClDispatch(): void
	}
	const replenishTracker = trackReplenishImmediateTimers()
	t.after(() => replenishTracker.restore())
	installOpenScopeStub(f.svc)
	f.svc.start()
	f.svc.setClListenersReady(true)
	await awaitBounded('s4-2:unlock', f.svc.unlock(SERVICE_PASSWORD), 5_000)
	await awaitClInitAndReplenishSettled('s4-2:init', internals, replenishTracker, 5_000)

	let dispatchCount = 0
	const origDispatch = internals.dispatchClJobs.bind(f.svc)
	internals.dispatchClJobs = () => {
		dispatchCount++
		return origDispatch()
	}
	const before = dispatchCount
	for (let i = 0; i < 5; i++) internals.scheduleClDispatch()
	internals.clCluster?.wake()
	internals.scheduleClDispatch()
	await Promise.resolve()
	await Promise.resolve()
	assert.equal(dispatchCount - before, 1, 'simultaneous scheduleClDispatch bursts coalesce into 1 dispatch pass')
})

runTest('(s4-3) persistent STOP keeps dispatchClJobs and cl.job.wait counts bounded over controlled window', async (t) => {
	const rpcUrl = await startHealthyRpcServer(t)
	const f = await createServiceFixture(t, { walletCount: 2, rpcUrl })
	const internals = f.svc as unknown as {
		clPool: ClSignerPool
		clCluster?: WalletCluster
		clReplenisher?: { inFlight?: boolean; pendingKick?: boolean; status(): { state: string; waitReason: string | null } }
		dispatchClJobs(): void
		scheduleClDispatch(): void
		runClChild(job: unknown, work: unknown): Promise<{ request: unknown; limits: ReadonlyMap<string, bigint>; qualificationVersion: number } | undefined>
		sendClChild(job: unknown, plan: unknown): Promise<void>
	}
	const replenishTracker = trackReplenishImmediateTimers()
	t.after(() => replenishTracker.restore())
	installOpenScopeStub(f.svc)
	f.svc.start()
	f.svc.setClListenersReady(true)
	await awaitBounded('s4-3:unlock', f.svc.unlock(SERVICE_PASSWORD), 5_000)
	await awaitConditionBounded('s4-3:members', () => internals.clCluster!.status().members === 2, 5_000)
	await awaitClInitAndReplenishSettled('s4-3:init', internals, replenishTracker, 5_000)

	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 })
	t.after(() => t.mock.timers.reset())

	let dispatchCount = 0
	const origDispatch = internals.dispatchClJobs.bind(f.svc)
	internals.dispatchClJobs = () => {
		dispatchCount++
		return origDispatch()
	}
	let stopRefusalSeen = false
	let rescheduleAfterStop = 0
	const origSchedule = internals.scheduleClDispatch.bind(f.svc)
	internals.scheduleClDispatch = () => {
		if (stopRefusalSeen) {
			rescheduleAfterStop++
			if (rescheduleAfterStop > 20) return
		}
		return origSchedule()
	}
	const plan = { request: {}, limits: new Map([[f.members[0]!, 100_000n]]), qualificationVersion: 1 }
	internals.runClChild = async () => plan
	internals.sendClChild = async () => {
		stopRefusalSeen = true
		throw denied('Claim STOP active', { reason: 'stop', clFailureKind: 'STOP' })
	}

	const auditBefore = readAuditEvents(f.dir).filter((e) => e.event === 'cl.job.wait').length
	const dispatchBefore = dispatchCount
	enqueueGuardedSettlementForH(f.svc, 202, 0)
	origSchedule()
	for (let i = 0; i < 60; i++) await Promise.resolve()
	for (let m = 0; m < 5; m++) {
		t.mock.timers.tick(60_000)
		for (let i = 0; i < 20; i++) await Promise.resolve()
	}
	const dispatchDelta = dispatchCount - dispatchBefore
	const waitAuditDelta = readAuditEvents(f.dir).filter((e) => e.event === 'cl.job.wait').length - auditBefore
	assert.ok(dispatchDelta <= 6, `controlled 5m window dispatchClJobs bounded (saw ${dispatchDelta})`)
	assert.ok(waitAuditDelta <= 6, `controlled 5m window cl.job.wait bounded (saw ${waitAuditDelta})`)
})

runTest('(s4-4) normal path immediately advances next batch via event after send succeeds', async (t) => {
	const rpcUrl = await startHealthyRpcServer(t)
	const f = await createServiceFixture(t, { walletCount: 2, rpcUrl })
	const internals = f.svc as unknown as {
		clPool: ClSignerPool
		clCluster?: WalletCluster
		clReplenisher?: { inFlight?: boolean; pendingKick?: boolean; status(): { state: string; waitReason: string | null } }
		clAdmission: { nextJobs(limit: number): Array<{ sequence: number; job: { childId: string } }> }
		openClStop(req: unknown, forSigning?: boolean): { recheck(): Promise<void>; close(): void }
		scheduleClDispatch(): void
	}
	const replenishTracker = trackReplenishImmediateTimers()
	t.after(() => replenishTracker.restore())
	const sentKeys: string[] = []
	const origNextJobs = internals.clAdmission.nextJobs.bind(internals.clAdmission)
	internals.clAdmission.nextJobs = () => origNextJobs(10).filter((entry) => !sentKeys.includes(entry.job.childId)).slice(0, 1)
	internals.openClStop = () => ({ recheck: async () => undefined, close: () => undefined })
	const txm = f.svc.txm as unknown as {
		estimateClGas(req: unknown, candidates: readonly string[]): Promise<{ limits: ReadonlyMap<string, bigint>; allOverCap: boolean; complete: boolean }>
		send(req: { idempotencyKey?: string }): Promise<unknown>
	}
	txm.estimateClGas = async (_req, candidates) => ({ limits: new Map(candidates.map((w) => [w, 150_000n])), allOverCap: false, complete: true })
	txm.send = async (req) => {
		sentKeys.push(req.idempotencyKey ?? '')
		return { status: 'sent', hash: '0x' + '22'.repeat(32) }
	}

	const fallbackTimers: number[] = []
	const origSetTimeout = globalThis.setTimeout
	globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
		const stack = new Error().stack ?? ''
		if (stack.includes('ClStopFallback')) fallbackTimers.push(Number(delay ?? 0))
		return origSetTimeout(fn, delay, ...args)
	}) as unknown as typeof setTimeout
	t.after(() => { globalThis.setTimeout = origSetTimeout })

	installOpenScopeStub(f.svc)
	f.svc.start()
	f.svc.setClListenersReady(true)
	await awaitBounded('s4-4:unlock', f.svc.unlock(SERVICE_PASSWORD), 5_000)
	await awaitConditionBounded('s4-4:members', () => internals.clCluster!.status().members === 2, 5_000)
	await awaitClInitAndReplenishSettled('s4-4:init', internals, replenishTracker, 5_000)

	const job1 = enqueueGuardedSettlementForH(f.svc, 203, 0)
	const job2 = enqueueGuardedSettlementForH(f.svc, 204, 0)
	internals.scheduleClDispatch()
	await awaitConditionBounded('s4-4:two-batches', () => sentKeys.includes(job1.childId) && sentKeys.includes(job2.childId), 5_000)
	assert.deepEqual(sentKeys, [job1.childId, job2.childId], 'second batch advances immediately via event without waiting for fallback')
	assert.equal(fallbackTimers.length, 0, 'normal path arms 0 fallback timers')
})

runTest('(s4-5) STOP release via fs.watch event triggers redispatch immediately with 0 fallback/polling on normal path', async (t) => {
	const rpcUrl = await startHealthyRpcServer(t)
	const f = await createServiceFixture(t, { walletCount: 2, rpcUrl })
	const internals = f.svc as unknown as {
		clPool: ClSignerPool
		clCluster?: WalletCluster
		clReplenisher?: { inFlight?: boolean; pendingKick?: boolean; status(): { state: string; waitReason: string | null } }
		clAdmission: { nextJobs(limit: number): Array<{ sequence: number; job: { childId: string } }> }
		openClStop(req: unknown, forSigning?: boolean): { recheck(): Promise<void>; close(): void }
		scheduleClDispatch(): void
	}
	const replenishTracker = trackReplenishImmediateTimers()
	t.after(() => replenishTracker.restore())
	let stopActive = false
	const sentKeys: string[] = []
	const origNextJobs = internals.clAdmission.nextJobs.bind(internals.clAdmission)
	internals.clAdmission.nextJobs = (limit: number) => origNextJobs(limit).filter((entry) => !sentKeys.includes(entry.job.childId))
	internals.openClStop = () => ({
		recheck: async () => {
			if (stopActive) throw denied('Claim STOP active', { reason: 'stop', clFailureKind: 'STOP' })
		},
		close: () => undefined,
	})
	const txm = f.svc.txm as unknown as {
		estimateClGas(req: unknown, candidates: readonly string[]): Promise<{ limits: ReadonlyMap<string, bigint>; allOverCap: boolean; complete: boolean }>
		send(req: { idempotencyKey?: string }): Promise<unknown>
	}
	txm.estimateClGas = async (_req, candidates) => ({ limits: new Map(candidates.map((w) => [w, 150_000n])), allOverCap: false, complete: true })
	txm.send = async (req) => {
		sentKeys.push(req.idempotencyKey ?? '')
		return { status: 'sent', hash: '0x' + '33'.repeat(32) }
	}

	const trackedFallbacks: Array<{ cleared: boolean; fired: boolean }> = []
	const trackedIntervals: string[] = []
	const handleMap = new Map<unknown, { cleared: boolean; fired: boolean }>()
	const origSetTimeout = globalThis.setTimeout
	const origSetInterval = globalThis.setInterval
	const origClearTimeout = globalThis.clearTimeout
	globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
		const stack = new Error().stack ?? ''
		const caller = stack.split('\n')[2] ?? ''
		if (caller.includes('/dist/src/service.js') && stack.includes('ClStopFallback')) {
			const entry = { cleared: false, fired: false }
			const handle = origSetTimeout((...cbArgs: unknown[]) => { entry.fired = true; return fn(...cbArgs) }, delay, ...args)
			trackedFallbacks.push(entry)
			handleMap.set(handle, entry)
			return handle
		}
		return origSetTimeout(fn, delay, ...args)
	}) as unknown as typeof setTimeout
	globalThis.setInterval = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
		const stack = new Error().stack ?? ''
		const caller = stack.split('\n')[2] ?? ''
		if (/\/dist\/src\//.test(caller) && !caller.includes('node_modules') && !caller.includes('clReplenisher') && !caller.includes('txManager')) trackedIntervals.push(caller)
		return origSetInterval(fn, delay, ...args)
	}) as unknown as typeof setInterval
	globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
		const entry = handleMap.get(handle)
		if (entry) entry.cleared = true
		return origClearTimeout(handle)
	}) as typeof clearTimeout
	t.after(() => {
		globalThis.setTimeout = origSetTimeout
		globalThis.setInterval = origSetInterval
		globalThis.clearTimeout = origClearTimeout
	})

	installOpenScopeStub(f.svc)
	f.svc.start()
	f.svc.setClListenersReady(true)
	await awaitBounded('s4-5:unlock', f.svc.unlock(SERVICE_PASSWORD), 5_000)
	await awaitConditionBounded('s4-5:members', () => internals.clCluster!.status().members === 2, 5_000)
	await awaitClInitAndReplenishSettled('s4-5:init', internals, replenishTracker, 5_000)

	const jobNormal = enqueueGuardedSettlementForH(f.svc, 205, 0)
	internals.scheduleClDispatch()
	await awaitConditionBounded('s4-5:normal', () => sentKeys.includes(jobNormal.childId), 5_000)
	assert.equal(trackedFallbacks.length, 0, 'normal path arms 0 fallback timers')
	assert.deepEqual(trackedIntervals, [], 'normal path arms 0 polling timers')

	stopActive = true
	const jobBlocked = enqueueGuardedSettlementForH(f.svc, 206, 0)
	internals.scheduleClDispatch()
	await awaitConditionBounded('s4-5:blocked-fallback', () => trackedFallbacks.filter((e) => !e.cleared).length === 1, 5_000)

	stopActive = false
	writeFileSync(join(f.obsDir, 'stop.json'), JSON.stringify({ stop: false }) + '\n')
	await awaitConditionBounded('s4-5:watch-redispatch', () => sentKeys.includes(jobBlocked.childId), 5_000)
	assert.equal(trackedFallbacks.some((e) => e.fired), false, 'redispatch happened via fs.watch event, not fallback timer')
	await awaitConditionBounded('s4-5:fallback-cleared', () => trackedFallbacks.filter((e) => !e.cleared).length === 0, 5_000)
})

runTest('(s4-6) degraded watcher arms exactly 1 fallback timer and cancels to 0 on restore', async (t) => {
	const f = await createServiceFixture(t, { projectionDirExists: false })
	const internals = f.svc as unknown as {
		openClStop(req: unknown, forSigning?: boolean): { recheck(): Promise<void>; close(): void }
	}
	internals.openClStop = () => ({ recheck: async () => undefined, close: () => undefined })

	const fallbacks: Array<{ cleared: boolean }> = []
	const handleMap = new Map<unknown, { cleared: boolean }>()
	const origSetTimeout = globalThis.setTimeout
	const origClearTimeout = globalThis.clearTimeout
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 })
	const mockedSetTimeout = globalThis.setTimeout
	const mockedClearTimeout = globalThis.clearTimeout
	globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
		const stack = new Error().stack ?? ''
		const caller = stack.split('\n')[2] ?? ''
		const handle = mockedSetTimeout(fn, delay, ...args)
		if (caller.includes('/dist/src/service.js') && stack.includes('ClStopFallback')) {
			const entry = { cleared: false }
			fallbacks.push(entry)
			handleMap.set(handle, entry)
		}
		return handle
	}) as unknown as typeof setTimeout
	globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
		const entry = handleMap.get(handle)
		if (entry) entry.cleared = true
		return mockedClearTimeout(handle)
	}) as typeof clearTimeout
	t.after(() => {
		t.mock.timers.reset()
		globalThis.setTimeout = origSetTimeout
		globalThis.clearTimeout = origClearTimeout
	})

	f.svc.start()
	assert.equal(fallbacks.filter((e) => !e.cleared).length, 1, 'degraded watcher arms exactly 1 fallback timer')
	mkdirSync(f.obsDir, { mode: 0o700 })
	t.mock.timers.tick(1_000)
	await Promise.resolve()
	await Promise.resolve()
	assert.equal(fallbacks.filter((e) => !e.cleared).length, 0, 'restored watcher cancels fallback timer to 0')
})

async function startT7RpcServer(
	t: { after(fn: () => void | Promise<void>): void },
	opts: {
		onEstimateGas: (callIndex: number) => Promise<void>
		getBalanceWei: () => bigint
	},
): Promise<string> {
	let estimateCount = 0
	const rpcServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = []
		req.on('data', (c: Buffer) => chunks.push(c))
		req.on('end', () => {
			void (async () => {
				const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string }
				let result: unknown = null
				if (msg.method === 'eth_chainId') result = toQuantity(CL_CHAIN_ID)
				else if (msg.method === 'eth_getBalance') result = toQuantity(opts.getBalanceWei())
				else if (msg.method === 'eth_getCode') result = '0x'
				else if (msg.method === 'eth_call') result = `0x${'0'.repeat(63)}1`
				else if (msg.method === 'eth_gasPrice' || msg.method === 'eth_maxPriorityFeePerGas') result = '0x3b9aca00'
				else if (msg.method === 'eth_blockNumber') result = '0x10'
				else if (msg.method === 'eth_getTransactionCount') result = '0x0'
				else if (msg.method === 'eth_getBlockByNumber') result = {
					number: '0x10', hash: '0x' + '11'.repeat(32), parentHash: '0x' + '00'.repeat(32),
					baseFeePerGas: '0x3b9aca00', timestamp: '0x65700000', gasLimit: '0x1c9c380', gasUsed: '0x0',
					difficulty: '0x0', nonce: '0x0000000000000000', miner: '0x' + '00'.repeat(20), extraData: '0x',
					transactions: [],
				}
				else if (msg.method === 'eth_feeHistory') result = {
					oldestBlock: '0x10', baseFeePerGas: ['0x3b9aca00', '0x3b9aca00'], gasUsedRatio: [0], reward: [['0x3b9aca00']],
				}
				else if (msg.method === 'eth_estimateGas') {
					estimateCount++
					await opts.onEstimateGas(estimateCount)
					result = '0x186a0'
				}
				const body = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })
				res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
				res.end(body)
			})()
		})
	})
	await new Promise<void>((resolve) => rpcServer.listen(0, '127.0.0.1', () => resolve()))
	t.after(() => {
		rpcServer.closeAllConnections?.()
		return new Promise<void>((done) => rpcServer.close(() => done()))
	})
	return `http://127.0.0.1:${(rpcServer.address() as { port: number }).port}`
}

runTest('(t7-1) UPSTREAM observation: runClChild qualification changed during gas estimation', async (t) => {
	let svcRef: SignerService | undefined
	let wallet0 = ''
	let balanceSeq = 0n
	let mutateEstimate = true
	let mutatedCount = 0
	let mutatingNow = false
	const rpcUrl = await startT7RpcServer(t, {
		getBalanceWei: () => FULL_BALANCE_WEI + balanceSeq,
		onEstimateGas: async () => {
			if (!mutateEstimate || mutatingNow || !svcRef || !wallet0) return
			if (mutatedCount >= 4) return
			mutatingNow = true
			try {
				await sleep(270)
				balanceSeq++
				mutatedCount++
				await svcRef.gasKeeper.holdClusterWallet(wallet0)
			} finally {
				mutatingNow = false
			}
		},
	})
	const f = await createServiceFixture(t, { walletCount: 2, rpcUrl })
	svcRef = f.svc
	wallet0 = f.members[0]!
	const internals = f.svc as unknown as {
		clPool: ClSignerPool
		clCluster?: WalletCluster
		clReplenisher?: { inFlight?: boolean; pendingKick?: boolean; status(): { state: string; waitReason: string | null } }
		openClStop(req: unknown, forSigning?: boolean): { recheck(): Promise<void>; close(): void }
		dispatchClJobs(): void
		scheduleClDispatch(): void
	}
	internals.openClStop = () => ({ recheck: async () => undefined, close: () => undefined })
	const replenishTracker = trackReplenishImmediateTimers()
	t.after(() => replenishTracker.restore())
	installOpenScopeStub(f.svc)
	f.svc.start()
	f.svc.setClListenersReady(true)
	await awaitBounded('t7-1:unlock', f.svc.unlock(SERVICE_PASSWORD), 5_000)
	await awaitConditionBounded('t7-1:members', () => internals.clCluster!.status().members === 2, 5_000)
	await awaitClInitAndReplenishSettled('t7-1:init', internals, replenishTracker, 5_000)

	let scheduleCount = 0
	let dispatchCount = 0
	const origSchedule = internals.scheduleClDispatch.bind(f.svc)
	const origDispatch = internals.dispatchClJobs.bind(f.svc)
	internals.scheduleClDispatch = () => {
		scheduleCount++
		return origSchedule()
	}
	internals.dispatchClJobs = () => {
		dispatchCount++
		return origDispatch()
	}

	const job = enqueueGuardedSettlementForH(f.svc, 301, 0)
	const schedBefore = scheduleCount
	const dispBefore = dispatchCount
	origSchedule()
	await awaitConditionBounded(
		't7-1:upstream-audit',
		() => readAuditEvents(f.dir).some((e) => e.event === 'cl.job.wait' && e.child === job.childId && String(e.reason ?? '').includes('qualification changed during gas estimation')),
		8_000,
	)
	mutateEstimate = false
	const auditAfterErr = readAuditEvents(f.dir).filter((e) => e.event === 'cl.job.wait' && e.child === job.childId)
	const schedAtErr = scheduleCount - schedBefore
	const dispAtErr = dispatchCount - dispBefore

	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 })
	t.after(() => t.mock.timers.reset())
	for (let m = 0; m < 3; m++) {
		t.mock.timers.tick(60_000)
		for (let i = 0; i < 10; i++) await Promise.resolve()
	}
	const schedAfterWin = scheduleCount - schedBefore - schedAtErr
	const dispAfterWin = dispatchCount - dispBefore - dispAtErr
	process.stderr.write(`[t7-observe] case=t7-1 error=${JSON.stringify(auditAfterErr[0]?.reason)} schedAtErr=${schedAtErr} dispAtErr=${dispAtErr} schedIn3mWindow=${schedAfterWin} dispIn3mWindow=${dispAfterWin}\n`)
	assert.equal(auditAfterErr[0]?.reason, 'CL wallet qualification changed during gas estimation; awaiting next event')
})

function saveCancelledClPrior(
	svc: SignerService,
	wallet: string,
	data: string,
	paymentKey: string,
	fingerprint: string,
	childId?: string,
): string {
	const txmSave = (svc.txm as unknown as { save(rec: unknown): void })
	const raw = svc.keyring.signTransaction(wallet, Transaction.from({
		chainId: CL_CHAIN_ID, nonce: 0, to: VDR_CONTRACT, value: 0n, data, gasLimit: 200_000n,
		maxFeePerGas: 30_000_000n, maxPriorityFeePerGas: 30_000_000n, type: 2,
	}))
	const hash = Transaction.from(raw).hash!
	const cancelRaw = svc.keyring.signTransaction(wallet, Transaction.from({
		chainId: CL_CHAIN_ID, nonce: 0, to: wallet, value: 0n, data: '0x', gasLimit: 21_000n,
		maxFeePerGas: 30_000_000n, maxPriorityFeePerGas: 30_000_000n, type: 2,
	}))
	const cancelHash = Transaction.from(cancelRaw).hash!
	const at = '2026-12-12T00:00:00.000Z'
	txmSave.save({
		id: `${CL_CHAIN_ID}:${wallet.toLowerCase()}:0`,
		client: 'vdr-payout', array: 'beamio_vdr_payout', chainId: CL_CHAIN_ID,
		from: wallet, to: VDR_CONTRACT, data, value: '0', nonce: 0, gasLimit: '200000', type: 2,
		hash, hashes: [hash], raw, status: 'cancelled', resends: 0,
		createdAt: at, updatedAt: at, lastSentAt: 0, idempotencyKey: childId ?? paymentKey,
		cancel: {
			raw: cancelRaw, hash: cancelHash, gasLimit: '21000', type: 2,
			maxFeePerGas: '30000000', maxPriorityFeePerGas: '30000000', createdAt: at,
		},
		clReservation: {
			client: 'vdr-payout', paymentKey, fingerprint,
			...(childId ? { childId } : {}),
		},
	})
	return hash
}

runTest('(t7-2) UPSTREAM observation: sendClChild refreshPlan qualification changed during plan refresh', async (t) => {
	let svcRef: SignerService | undefined
	let wallet0 = ''
	let balanceSeq = 0n
	let inRefreshPhase = false
	let mutateEstimate = true
	let mutatedCount = 0
	let mutatingNow = false
	const rpcUrl = await startT7RpcServer(t, {
		getBalanceWei: () => FULL_BALANCE_WEI + balanceSeq,
		onEstimateGas: async (idx) => {
			// Pass 1 (2 candidates) belongs to runClChild; subsequent estimate calls inside refreshPlan enter here.
			if (idx <= 2) return
			inRefreshPhase = true
			if (!mutateEstimate || mutatingNow || !svcRef || !wallet0) return
			if (mutatedCount >= 8) return
			mutatingNow = true
			try {
				await sleep(270)
				balanceSeq++
				mutatedCount++
				await svcRef.gasKeeper.holdClusterWallet(wallet0)
			} finally {
				mutatingNow = false
			}
		},
	})
	const f = await createServiceFixture(t, { walletCount: 2, rpcUrl })
	svcRef = f.svc
	wallet0 = f.members[0]!
	const internals = f.svc as unknown as {
		clPool: ClSignerPool
		clCluster?: WalletCluster
		clReplenisher?: { inFlight?: boolean; pendingKick?: boolean; status(): { state: string; waitReason: string | null } }
		openClStop(req: unknown, forSigning?: boolean): { recheck(): Promise<void>; close(): void }
		dispatchClJobs(): void
		scheduleClDispatch(): void
	}
	internals.openClStop = () => ({ recheck: async () => undefined, close: () => undefined })
	const replenishTracker = trackReplenishImmediateTimers()
	t.after(() => replenishTracker.restore())
	installOpenScopeStub(f.svc)
	f.svc.start()
	f.svc.setClListenersReady(true)
	await awaitBounded('t7-2:unlock', f.svc.unlock(SERVICE_PASSWORD), 5_000)
	await awaitConditionBounded('t7-2:members', () => internals.clCluster!.status().members === 2, 5_000)
	await awaitClInitAndReplenishSettled('t7-2:init', internals, replenishTracker, 5_000)

	let scheduleCount = 0
	let dispatchCount = 0
	const origSchedule = internals.scheduleClDispatch.bind(f.svc)
	const origDispatch = internals.dispatchClJobs.bind(f.svc)
	internals.scheduleClDispatch = () => {
		scheduleCount++
		return origSchedule()
	}
	internals.dispatchClJobs = () => {
		dispatchCount++
		return origDispatch()
	}

	const job = enqueueGuardedSettlementForH(f.svc, 302, 0)
	const wallet1 = f.members[1]!
	const evKey = keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [302, 0])).toLowerCase()
	const benef = getAddress(zeroPadValue('0xdead', 20))
	const txData = SETTLE_GUARDED_IFACE.encodeFunctionData('settleNodeRewardsGuarded', [[1n], [400_000_000_000_000_000n], [evKey], [benef]]).toLowerCase()
	const fp = clJobFingerprint({ array: 'beamio_vdr_payout', to: VDR_CONTRACT, data: txData, sources: [{ blockNumber: 302, withdrawalIndex: 0, beneficiary: benef }] })
	saveCancelledClPrior(f.svc, wallet1, txData, job.paymentKey, fp, job.childId)
	const schedBefore = scheduleCount
	const dispBefore = dispatchCount
	origSchedule()
	try {
		await awaitConditionBounded(
			't7-2:upstream-audit',
			() => readAuditEvents(f.dir).some((e) => e.event === 'cl.cluster.plan_refresh_wait' && e.key === job.childId && String(e.reason ?? '').includes('qualification changed during plan refresh')),
			8_000,
		)
	} catch (err) {
		process.stderr.write(`[t7-2-diag] est=${inRefreshPhase} mut=${mutatedCount} audits=${JSON.stringify(readAuditEvents(f.dir))}\n`)
		throw err
	}
	mutateEstimate = false
	const auditErr = readAuditEvents(f.dir).filter((e) => e.event === 'cl.cluster.plan_refresh_wait' && e.key === job.childId)
	const schedAtErr = scheduleCount - schedBefore
	const dispAtErr = dispatchCount - dispBefore

	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 })
	t.after(() => t.mock.timers.reset())
	for (let m = 0; m < 3; m++) {
		t.mock.timers.tick(60_000)
		for (let i = 0; i < 10; i++) await Promise.resolve()
	}
	const schedAfterWin = scheduleCount - schedBefore - schedAtErr
	const dispAfterWin = dispatchCount - dispBefore - dispAtErr
	process.stderr.write(`[t7-observe] case=t7-2 inRefreshPhase=${inRefreshPhase} error=${JSON.stringify(auditErr[0]?.reason)} schedAtErr=${schedAtErr} dispAtErr=${dispAtErr} schedIn3mWindow=${schedAfterWin} dispIn3mWindow=${dispAfterWin}\n`)
	assert.equal(auditErr[0]?.reason, 'CL wallet qualification changed during plan refresh; awaiting next event')
})

runTest('(t7-3) UPSTREAM observation: sendClLegacyParent refreshPlan qualification changed during gas estimation', async (t) => {
	let svcRef: SignerService | undefined
	let wallet0 = ''
	let balanceSeq = 0n
	let mutateEstimate = true
	let mutatedCount = 0
	let mutatingNow = false
	const rpcUrl = await startT7RpcServer(t, {
		getBalanceWei: () => FULL_BALANCE_WEI + balanceSeq,
		onEstimateGas: async (idx) => {
			// Pass 1 (2 candidates) belongs to runClLegacyParent; subsequent estimate calls enter sendClLegacyParent refreshPlan.
			if (idx <= 2) return
			if (!mutateEstimate || mutatingNow || !svcRef || !wallet0) return
			if (mutatedCount >= 8) return
			mutatingNow = true
			try {
				await sleep(270)
				balanceSeq++
				mutatedCount++
				await svcRef.gasKeeper.holdClusterWallet(wallet0)
			} finally {
				mutatingNow = false
			}
		},
	})
	const f = await createServiceFixture(t, { walletCount: 2, rpcUrl })
	svcRef = f.svc
	wallet0 = f.members[0]!
	const internals = f.svc as unknown as {
		clPool: ClSignerPool
		clCluster?: WalletCluster
		clReplenisher?: { inFlight?: boolean; pendingKick?: boolean; status(): { state: string; waitReason: string | null } }
		txm: { save(rec: unknown): void }
		openClStop(req: unknown, forSigning?: boolean): { recheck(): Promise<void>; close(): void }
		dispatchClJobs(): void
		scheduleClDispatch(): void
	}
	internals.openClStop = () => ({ recheck: async () => undefined, close: () => undefined })
	const replenishTracker = trackReplenishImmediateTimers()
	t.after(() => replenishTracker.restore())
	installOpenScopeStub(f.svc)
	f.svc.start()
	f.svc.setClListenersReady(true)
	await awaitBounded('t7-3:unlock', f.svc.unlock(SERVICE_PASSWORD), 5_000)
	await awaitConditionBounded('t7-3:members', () => internals.clCluster!.status().members === 2, 5_000)
	await awaitClInitAndReplenishSettled('t7-3:init', internals, replenishTracker, 5_000)

	const eventKey = keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [303, 0])).toLowerCase()
	const beneficiary = getAddress(zeroPadValue('0xdead', 20))
	const data = SETTLE_GUARDED_IFACE.encodeFunctionData('settleNodeRewardsGuarded', [[1n], [400_000_000_000_000_000n], [eventKey], [beneficiary]]).toLowerCase()
	const call = { array: 'beamio_vdr_payout', to: VDR_CONTRACT, data, sources: [{ blockNumber: 303, withdrawalIndex: 0, beneficiary }] }
	const paymentKey = `vdr-settle:${eventKey}`
	const fingerprint = clJobFingerprint(call)
	const wallet1 = f.members[1]!
	const priorHash = saveCancelledClPrior(f.svc, wallet1, data, paymentKey, fingerprint)
	const db = new DatabaseSync(join(f.dir, 'cl-admission.sqlite'))
	try {
		db.prepare("INSERT INTO requests (client, payment_key, fingerprint, state, hash) VALUES (?, ?, ?, 'queued', ?)").run('vdr-payout', paymentKey, fingerprint, priorHash)
		db.prepare('INSERT INTO jobs (client, payment_key, payload) VALUES (?, ?, ?)').run('vdr-payout', paymentKey, JSON.stringify({ ...call, legacyRetryOf: priorHash }))
	} finally {
		db.close()
	}

	let scheduleCount = 0
	let dispatchCount = 0
	const origSchedule = internals.scheduleClDispatch.bind(f.svc)
	const origDispatch = internals.dispatchClJobs.bind(f.svc)
	internals.scheduleClDispatch = () => {
		scheduleCount++
		return origSchedule()
	}
	internals.dispatchClJobs = () => {
		dispatchCount++
		return origDispatch()
	}

	const schedBefore = scheduleCount
	const dispBefore = dispatchCount
	origSchedule()
	try {
		await awaitConditionBounded(
			't7-3:upstream-audit',
			() => readAuditEvents(f.dir).some((e) => e.event === 'cl.cluster.plan_refresh_wait' && e.key === `legacy-parent:${paymentKey}` && String(e.reason ?? '').includes('qualification changed during gas estimation')),
			8_000,
		)
	} catch (err) {
		process.stderr.write(`[t7-3-diag] mut=${mutatedCount} audits=${JSON.stringify(readAuditEvents(f.dir))}\n`)
		throw err
	}
	mutateEstimate = false
	const auditErr = readAuditEvents(f.dir).filter((e) => e.event === 'cl.cluster.plan_refresh_wait' && e.key === `legacy-parent:${paymentKey}`)
	const schedAtErr = scheduleCount - schedBefore
	const dispAtErr = dispatchCount - dispBefore

	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 })
	t.after(() => t.mock.timers.reset())
	for (let m = 0; m < 3; m++) {
		t.mock.timers.tick(60_000)
		for (let i = 0; i < 10; i++) await Promise.resolve()
	}
	const schedAfterWin = scheduleCount - schedBefore - schedAtErr
	const dispAfterWin = dispatchCount - dispBefore - dispAtErr
	process.stderr.write(`[t7-observe] case=t7-3 error=${JSON.stringify(auditErr[0]?.reason)} schedAtErr=${schedAtErr} dispAtErr=${dispAtErr} schedIn3mWindow=${schedAfterWin} dispIn3mWindow=${dispAfterWin}\n`)
	assert.equal(auditErr[0]?.reason, 'CL wallet qualification changed during gas estimation; awaiting next event')
})
