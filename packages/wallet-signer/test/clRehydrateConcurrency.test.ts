import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Interface, getAddress, toQuantity, zeroPadValue } from 'ethers'
import { ErrorCode, SignerError } from '../src/errors'
import { CL_POOL_CHAIN_ID, ClSignerPool, normalizeClSignerPoolConfig, type ClSignerPoolDeps } from '../src/clSignerPool'

const CONTRACT = getAddress(zeroPadValue('0x99', 20))
const ABI = new Interface([
	'function redeemAdmins(address) view returns (bool)',
	'function admins(address) view returns (bool)',
])

type Role = 'redeemAdmin' | 'admin'
type Hooks = {
	walletCount?: number
	timeoutMs?: number
	roleRead?: (wallet: string, role: Role) => Promise<boolean>
	balanceRead?: (wallet: string, attempt: number) => Promise<bigint>
	onActive?: (wallet: string) => void
}

function deferred<T>() {
	let resolve!: (value: T) => void
	let reject!: (reason?: unknown) => void
	const promise = new Promise<T>((accept, refuse) => { resolve = accept; reject = refuse })
	return { promise, resolve, reject }
}

function harness(t: TestContext, hooks: Hooks = {}) {
	const count = hooks.walletCount ?? 4
	const addresses = Array.from({ length: count }, (_unused, index) => getAddress(zeroPadValue(`0x${(16 + index).toString(16)}`, 20)))
	const directory = mkdtempSync(join(tmpdir(), 'cl-rehydrate-c1-'))
	t.after(() => rmSync(directory, { recursive: true, force: true }))
	const balanceAttempts = new Map<string, number>()
	const roleAttempts = new Map<string, number>()
	const activeAt = new Map<string, number>()
	let inFlight = 0
	let maxInFlight = 0
	const timeoutExtras: Record<string, unknown> = hooks.timeoutMs === undefined ? {} : { rehydrateReadTimeoutMs: hooks.timeoutMs }
	const deps: ClSignerPoolDeps = {
		...timeoutExtras,
		registry: () => ({ account: 10, addresses: [...addresses], children: addresses.map((_address, index) => index) }),
		derive: (_account, index) => addresses[index]!,
		reserve: async (_account, index) => ({ child: index, address: addresses[index]!, requestId: `cl:10:${index}` }),
		confirm: () => undefined,
		activate: async () => undefined,
		provider: () => ({
			send: async (method: string, params: unknown[]) => {
				inFlight++
				maxInFlight = Math.max(maxInFlight, inFlight)
				try {
					if (method === 'eth_chainId') return toQuantity(CL_POOL_CHAIN_ID)
					if (method === 'eth_call') {
						const call = ABI.parseTransaction({ data: String((params[0] as { data: string }).data) })!
						const wallet = getAddress(call.args[0] as string)
						const role: Role = call.name === 'admins' ? 'admin' : 'redeemAdmin'
						const key = `${wallet.toLowerCase()}:${role}`
						roleAttempts.set(key, (roleAttempts.get(key) ?? 0) + 1)
						const value = await hooks.roleRead?.(wallet, role) ?? true
						return `0x${'0'.repeat(63)}${value ? '1' : '0'}`
					}
					if (method === 'eth_getBalance') {
						const wallet = getAddress(String(params[0]))
						const key = wallet.toLowerCase()
						const attempt = (balanceAttempts.get(key) ?? 0) + 1
						balanceAttempts.set(key, attempt)
						const value = await hooks.balanceRead?.(wallet, attempt) ?? 100n
						return toQuantity(value)
					}
					throw new Error(`unexpected RPC method ${method}`)
				} finally {
					inFlight--
				}
			},
			estimateGas: async () => 45_000n,
			getTransactionReceipt: async () => null,
		}),
		pm: () => CONTRACT,
		getGrant: () => undefined,
		sendGrant: async () => { throw new Error('unused grant path') },
		grantAdmin: async () => { throw new Error('unused admin grant path') },
		fund: async () => undefined,
		onActive: (wallet) => {
			activeAt.set(wallet.toLowerCase(), performance.now())
			hooks.onActive?.(wallet)
		},
		signQueue: () => 0,
		canManage: () => true,
		audit: () => undefined,
	}
	const config = normalizeClSignerPoolConfig({
		client: 'cl-rehydrate-test', keyArray: 'cl_test', contract: CONTRACT,
		minWallets: 2, maxWallets: Math.max(2, count), growAtPending: 2,
		minGasBalanceWei: '10', maxGrantGasPriceWei: '30000000',
		expansion: { mode: 'manual', queueAbove: 2, sustainMs: 0, cooldownMs: 1 },
	})!
	const pool = new ClSignerPool(config, join(directory, 'pool.jsonl'), deps)
	const rehydrate = (onReady?: () => void) => (pool as unknown as { rehydratePendingFacts(callback?: () => void): Promise<void> }).rehydratePendingFacts(onReady)
	const counts = (wallet: string) => ({
		balance: balanceAttempts.get(wallet.toLowerCase()) ?? 0,
		admin: roleAttempts.get(`${wallet.toLowerCase()}:admin`) ?? 0,
		redeemAdmin: roleAttempts.get(`${wallet.toLowerCase()}:redeemAdmin`) ?? 0,
	})
	return { addresses, pool, rehydrate, counts, activeAt, get inFlight() { return inFlight }, get maxInFlight() { return maxInFlight } }
}

async function bounded(promise: Promise<void>, ms = 1_000): Promise<boolean> {
	return Promise.race([promise.then(() => true, () => false), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))])
}

test('S1: the first wallet can fail on three passes while healthy wallets hydrate once', async (t) => {
	const h = harness(t, { roleRead: async () => true, balanceRead: async (wallet) => {
		if (wallet === h.addresses[0]) throw new Error('synthetic balance failure')
		return 100n
	} })
	for (let pass = 0; pass < 3; pass++) await assert.doesNotReject(h.rehydrate())
	const assessment = h.pool.withdrawWalletAssessment()
	for (const wallet of h.addresses.slice(1)) assert.ok(assessment.wallets.includes(wallet))
	assert.ok(assessment.readFailures?.some((failure) => failure.wallet === h.addresses[0] && failure.stage === 'admission-balance-read'))
	assert.equal(h.pool.factsPending(), true)
	assert.deepEqual(h.addresses.slice(1).map((wallet) => h.counts(wallet).balance), [1, 1, 1])
	assert.equal(h.counts(h.addresses[0]!).balance, 3)
})

test('S2: three failed wallets recover on the second pass while wallet 1 remains failed', async (t) => {
	let pass = 0
	const h = harness(t, { roleRead: async () => true, balanceRead: async (wallet) => {
		if (pass === 0 || wallet === h.addresses[0]) throw new Error('synthetic balance failure')
		return 100n
	} })
	pass = 0
	await assert.doesNotReject(h.rehydrate())
	const first = h.pool.withdrawWalletAssessment()
	assert.equal(first.wallets.length, 0)
	pass = 1
	await assert.doesNotReject(h.rehydrate())
	const second = h.pool.withdrawWalletAssessment()
	assert.deepEqual(second.wallets, h.addresses.slice(1))
	assert.ok(second.readFailures?.some((failure) => failure.wallet === h.addresses[0] && failure.stage === 'admission-balance-read'))
})

test('S3: healthy wallets activate and open ingress before the delayed first wallet finishes', async (t) => {
	let startedSlow = 0
	let endedSlow = 0
	let ingressOpenedAt = 0
	const active = new Map<string, number>()
	const h = harness(t, {
		roleRead: async () => true,
		balanceRead: async (wallet) => {
			if (wallet === h.addresses[0]) {
				startedSlow = performance.now()
				await new Promise((resolve) => setTimeout(resolve, 2_000))
				endedSlow = performance.now()
				throw new Error('wallet 1 timed out in fixture')
			}
			return 100n
		},
		onActive: (wallet) => active.set(wallet.toLowerCase(), performance.now()),
	})
	const passStarted = performance.now()
	await assert.doesNotReject(h.rehydrate(() => { if (!ingressOpenedAt) ingressOpenedAt = performance.now() }))
	const starts = h.addresses.slice(1).map((wallet) => h.counts(wallet).balance)
	assert.deepEqual(starts, [1, 1, 1], 'all healthy wallets start a balance read in the same pass')
	assert.ok(startedSlow > 0 && endedSlow > startedSlow)
	const startDelta = Math.max(...h.addresses.slice(1).map((wallet) => h.activeAt.get(wallet.toLowerCase()) ?? Infinity)) - passStarted
	assert.ok(startDelta <= 200, `healthy activation started after ${startDelta.toFixed(1)} ms`)
	for (const wallet of h.addresses.slice(1)) {
		const at = active.get(wallet.toLowerCase())
		assert.ok(at !== undefined && at < endedSlow, `wallet ${wallet} activated before wallet 1 ended`)
	}
	assert.ok(endedSlow - Math.max(...[...active.values()]) >= 1_000)
	assert.ok(ingressOpenedAt > 0 && ingressOpenedAt < endedSlow)
})

test('S4: a timed out read is bounded, deduplicated, discarded when late, then retried', async (t) => {
	const late = deferred<bigint>()
	let first = true
	const h = harness(t, {
		timeoutMs: 500,
		roleRead: async () => true,
		balanceRead: async (wallet) => {
			if (wallet === h.addresses[0] && first) { first = false; return late.promise }
			return 100n
		},
	})
	const started = performance.now()
	assert.equal(await bounded(h.rehydrate()), true, 'the pass returns by the injected timeout')
	assert.ok(performance.now() - started <= 1_000)
	assert.equal(h.counts(h.addresses[0]!).balance, 1)
	assert.ok(h.pool.withdrawWalletAssessment().readFailures?.some((failure) => failure.wallet === h.addresses[0] && failure.stage === 'admission-balance-read'))
	await assert.doesNotReject(h.rehydrate())
	assert.equal(h.counts(h.addresses[0]!).balance, 1, 'the unresolved bottom-level read is not duplicated on the next pass')
	late.resolve(100n)
	await new Promise((resolve) => setTimeout(resolve, 10))
	assert.ok(h.pool.withdrawWalletAssessment().readFailures?.some((failure) => failure.wallet === h.addresses[0] && failure.stage === 'admission-balance-read'))
	assert.ok(!h.pool.withdrawWalletAssessment().wallets.includes(h.addresses[0]!))
	await assert.doesNotReject(h.rehydrate())
	assert.equal(h.counts(h.addresses[0]!).balance, 2)
	assert.ok(h.pool.withdrawWalletAssessment().wallets.includes(h.addresses[0]!))
	const defaultHarness = harness(t)
	assert.equal((defaultHarness.pool as unknown as { rehydrateReadTimeoutMs?: number }).rehydrateReadTimeoutMs, 5_000)
})

async function assertUnknownStage(t: TestContext, stage: 'redeem-role-read' | 'admin-role-read' | 'admission-balance-read', role: Role | 'balance'): Promise<void> {
	const h = harness(t, {
		roleRead: async (_wallet, which) => { if (which === role) throw new Error(`synthetic ${which} failure`); return true },
		balanceRead: async () => { if (role === 'balance') throw new Error('synthetic balance failure'); return 100n },
	})
	await assert.doesNotReject(h.rehydrate())
	assert.equal(h.pool.factsPending(), true)
	const assessment = role === 'redeemAdmin'
		? (h.pool as unknown as { settlementWalletAssessment(): { wallets: string[]; complete: boolean; readFailures?: { wallet: string; stage: string }[] } }).settlementWalletAssessment()
		: h.pool.withdrawWalletAssessment()
	assert.equal(assessment.complete, false)
	assert.ok(!assessment.wallets.includes(h.addresses[0]!))
	assert.ok(assessment.readFailures?.some((failure) => failure.wallet === h.addresses[0] && failure.stage === stage))
	const assessmentError = role === 'redeemAdmin' ? h.pool.assessWallets() : h.pool.assessWithdrawWallets()
	await assert.rejects(assessmentError, (error: unknown) => {
		assert.ok(error instanceof SignerError)
		assert.equal(error.code, ErrorCode.UPSTREAM)
		assert.equal((error.data as { clFailureKind?: string } | undefined)?.clFailureKind, 'O1')
		return true
	})
	const step = await h.pool.advanceReplenish()
	assert.deepEqual(step, { kind: 'wait', reason: 'admin-read' })
	const wallet = h.pool.readiness().wallets[0] as unknown as Record<string, unknown>
	const diagnostics = (h.pool as unknown as { walletFactDiagnostics(): { address: string; unknown: string[] }[] }).walletFactDiagnostics()[0]!
	const fieldRoles = wallet.roles as { admin: unknown; redeemAdmin: unknown }
	assert.deepEqual(Object.keys(wallet).sort(), ['address', 'balance', 'roles'])
	assert.ok(diagnostics.unknown.includes(role === 'redeemAdmin' ? 'redeemAdmin' : role === 'admin' ? 'admin' : 'balance'))
	assert.equal(typeof fieldRoles.admin, 'boolean')
	assert.equal(typeof fieldRoles.redeemAdmin, 'boolean')
	assert.equal(typeof wallet.balance, 'string')
}

test('S5a: an unknown balance remains a required read failure', async (t) => assertUnknownStage(t, 'admission-balance-read', 'balance'))
test('S5b: an unknown admin role remains distinct from confirmed no-admin', async (t) => assertUnknownStage(t, 'admin-role-read', 'admin'))
test('S5c: an unknown redeem role remains distinct from confirmed no-redeem-admin', async (t) => assertUnknownStage(t, 'redeem-role-read', 'redeemAdmin'))

test('S6: three timed out passes do not accumulate unresolved reads across four wallets', async (t) => {
	const pending = new Map<string, ReturnType<typeof deferred<string>>>()
	let hung = true
	const h = harness(t, {
		timeoutMs: 500,
		roleRead: async () => true,
		balanceRead: async () => 100n,
	})
	const send = (h.pool as unknown as { deps: ClSignerPoolDeps }).deps.provider
	const originalProvider = send.bind((h.pool as unknown as { deps: ClSignerPoolDeps }).deps)
	Object.assign((h.pool as unknown as { deps: ClSignerPoolDeps }).deps, {
		provider: () => ({
			send: async (method: string, params: unknown[]) => {
				if (method === 'eth_chainId' && hung) {
					const wallet = h.addresses[pending.size]!
					const item = deferred<string>()
					pending.set(wallet.toLowerCase(), item)
					return item.promise
				}
				return originalProvider().send(method, params)
			},
			estimateGas: async () => 45_000n,
			getTransactionReceipt: async () => null,
		}),
	})
	for (let round = 0; round < 3; round++) assert.equal(await bounded(h.rehydrate()), true)
	assert.equal(pending.size, 4)
	for (const [wallet, item] of pending) {
		assert.equal(h.counts(wallet).redeemAdmin, 0)
		item.resolve(toQuantity(CL_POOL_CHAIN_ID))
	}
	hung = false
	await new Promise((resolve) => setTimeout(resolve, 10))
	await h.rehydrate()
	for (const wallet of h.addresses) assert.equal(h.pool.withdrawWalletAssessment().wallets.includes(wallet), true)
	assert.ok(h.maxInFlight <= 4)
})

test('S7: eight pending wallets never exceed four concurrent underlying reads', async (t) => {
	const h = harness(t, {
		walletCount: 8,
		roleRead: async () => { await new Promise((resolve) => setTimeout(resolve, 5)); return true },
		balanceRead: async () => { await new Promise((resolve) => setTimeout(resolve, 5)); return 100n },
	})
	await h.rehydrate()
	assert.equal(h.pool.withdrawWalletAssessment().wallets.length, 8)
	assert.ok(h.maxInFlight <= 4, `peak underlying RPC count ${h.maxInFlight}`)
})

test('S8: usableCount excludes a cached admin fact with an admin-role-read failure marker', async (t) => {
	const h = harness(t, { walletCount: 2 })
	const internals = h.pool as unknown as {
		noteFacts(address: string, facts: { admin?: boolean; redeemAdmin?: boolean; balance?: bigint }): void
		known: Map<string, { admin?: boolean }>
	}
	for (const wallet of h.addresses) internals.noteFacts(wallet, { admin: true, redeemAdmin: true, balance: 100n })
	h.pool.noteRequiredReadFailure(h.addresses[0]!, 'admin-role-read')
	assert.equal(internals.known.get(h.addresses[0]!.toLowerCase())?.admin, true)
	assert.equal(h.pool.usableCount(), 1)
})
