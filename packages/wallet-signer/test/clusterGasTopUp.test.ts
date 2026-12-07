import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { getAddress, zeroPadValue } from 'ethers'
import type { Alerter } from '../src/alerts'
import type { AuditLog } from '../src/audit'
import {
	CL_CLUSTER_GAS_MAX_FEE_WEI, CL_CLUSTER_GAS_TOPUP_WEI, CL_CLUSTER_GAS_THRESHOLD_WEI, GAS_KEEPER_CLIENT, GasKeeper, CLUSTER_RETRY_MIN_INTERVAL_MS,
	LAB_POSTSIGN_MAX_FEE_WEI, LAB_POSTSIGN_TARGET_WEI, LAB_POSTSIGN_THRESHOLD_WEI, gasKeeperTopupIdempotencyKey,
} from '../src/gasKeeper'
import type { Keyring } from '../src/keyring'
import type { RegistryBody } from '../src/registry'
import type { TxManager } from '../src/txManager'
import { WalletCluster } from '../src/walletCluster'

// Synthetic fixtures only (not real accounts). Every chain interaction is a stub: no network, no RPC.
const addr = (n: number) => getAddress(zeroPadValue(`0x${n.toString(16)}`, 20))
const PM = addr(0x10)
const W1 = addr(0x11)
const W2 = addr(0x12)
const DENIED = addr(0x13)
const CONTRACT = addr(0x14)
const OUTSIDER = addr(0x15)
const ARRAY = 'cl_pool'
const ONE_CNET = 10n ** 18n
const LOW = 5n * 10n ** 14n
const CNET_CHAIN = 224422

const drain = async () => { for (let i = 0; i < 30; i++) await new Promise<void>((resolve) => setImmediate(resolve)) }

type Sent = { to: string; array: string; method: string; value: bigint; gasLimit: bigint; idempotencyKey: string }

function fixture(members: string[] = [W1]) {
	const dir = mkdtempSync(join(tmpdir(), 'cluster-gas-top-up-'))
	const statePath = join(dir, 'gas-state.json')
	const balances = new Map<string, bigint>([[PM.toLowerCase(), 10n * ONE_CNET]])
	const codes = new Map<string, string>()
	const fee = { price: 10_000_000n }
	const records = new Map<string, { status: string; hash?: string }>()
	const terminalListeners = new Set<(rec: unknown) => void>()
	const sends: Sent[] = []
	const alerts: { level: string; code: string }[] = []
	const audits: Record<string, unknown>[] = []
	const flags = { failSend: false }
	/** Balance reads of the provider (a retry burst must read nothing inside its window). */
	const reads = { balance: 0 }
	// Each retry sweep asks the clock once, so every call here is a new 5 s event window: the existing cases keep their one-sweep-per-call meaning.
	let advancingTime = 1_000_000
	const advancingClock = () => (advancingTime += CLUSTER_RETRY_MIN_INTERVAL_MS)
	const keyring = { unlocked: true, pmAddress: PM }
	const denied = new Set<string>([DENIED.toLowerCase()])
	const registry = {
		version: 2, pm: PM, attestor: PM, updatedAt: '2026-12-06T00:00:00.000Z',
		arrays: [{ name: ARRAY, account: 10, count: members.length, chains: [CNET_CHAIN], status: 'active', addresses: members, createdAt: '2026-12-06T00:00:00.000Z' }],
	}
	const provider = {
		getBalance: async (a: string) => { reads.balance++; return balances.get(a.toLowerCase()) ?? 0n },
		getFeeData: async () => ({ gasPrice: fee.price, maxFeePerGas: fee.price }),
		getCode: async (a: string) => codes.get(a.toLowerCase()) ?? '0x',
	}
	const txm = {
		provider: () => provider,
		get: (query: { idempotencyKey?: string }) => (query.idempotencyKey ? records.get(query.idempotencyKey) : undefined),
		send: async (request: Sent) => {
			if (flags.failSend) throw new Error('mock broadcast refused')
			sends.push(request)
			const hash = `0x${String(sends.length).padStart(64, '0')}`
			records.set(request.idempotencyKey, { status: 'sent', hash })
			return { status: 'sent', hash, duplicate: false }
		},
		inflightCount: () => 0,
		// Mirrors TxManager.onTerminal: markMined announces the saved terminal record to every listener.
		onTerminal: (listener: (rec: unknown) => void) => {
			terminalListeners.add(listener)
			return () => { terminalListeners.delete(listener) }
		},
	}
	const alerter = { send: (level: string, code: string) => { alerts.push({ level, code }) } } as unknown as Alerter
	const audit = { write: (event: Record<string, unknown>) => { audits.push(event) } } as unknown as AuditLog
	const keepers: GasKeeper[] = []
	const build = (keeperEnabled = true, clock: () => number = advancingClock) => {
		const keeper = new GasKeeper({}, 60_000, txm as unknown as TxManager, keyring as unknown as Keyring,
			() => registry as unknown as RegistryBody, () => denied, alerter, audit, statePath, false, clock)
		keeper.enableClusterGas(ARRAY, undefined, keeperEnabled)
		keepers.push(keeper)
		return keeper
	}
	return {
		dir, statePath, balances, codes, fee, records, sends, alerts, audits, flags, reads, keyring,
		gk: build(), build,
		markMined: (key: string) => {
			const rec = records.get(key)!
			rec.status = 'mined'
			for (const listener of [...terminalListeners]) listener({ client: GAS_KEEPER_CLIENT, idempotencyKey: key, status: 'mined', hash: rec.hash })
		},
		// Stops every keeper first, so no bounded receipt watch outlives the directory.
		cleanup: () => { for (const keeper of keepers) keeper.stop(); rmSync(dir, { recursive: true, force: true }) },
	}
}

// The old title read "with the gas keeper disabled ... deferred as gas-keeper-disabled". The gate is now the cluster top-up switch.
test('with the cluster top-up switch off a cluster wallet is deferred as cluster-topup-disabled, and no top-up is sent', async () => {
	const f = fixture()
	try {
		const disabled = f.build(false)
		f.balances.set(W1.toLowerCase(), LOW)
		let released = false
		void disabled.holdClusterWallet(W1).then(() => { released = true })
		await drain()
		assert.equal(released, false)
		assert.equal(f.sends.length, 0)
		assert.ok(f.audits.some((e) => e.event === 'cl.cluster.gas.defer' && e.reason === 'cluster-topup-disabled'), 'the defer reason is audited')
	} finally {
		f.cleanup()
	}
})

// The cluster top-up switch is on while the gas keeper is never started (no periodic loop). The signing-time top-up runs with no timer.
// Negative control: a switch that also starts the keeper loop turns this test red, because a timer is then created.
test('with the cluster top-up switch on and the gas keeper never started, a signing-time top-up runs with zero timers', async () => {
	const f = fixture()
	const realSetTimeout = globalThis.setTimeout
	const realSetInterval = globalThis.setInterval
	const timers = { created: 0 }
	globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => { timers.created++; return realSetTimeout(...args) }) as typeof setTimeout
	globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => { timers.created++; return realSetInterval(...args) }) as typeof setInterval
	try {
		const keeper = f.build(true)
		f.balances.set(W1.toLowerCase(), LOW)
		let released = false
		const hold = keeper.holdClusterWallet(W1).then(() => { released = true })
		await drain()
		assert.equal(f.sends.length, 1, 'the balance a signing read finds below 0.01 CNET sends one top-up')
		assert.equal(f.sends[0]!.value, CL_CLUSTER_GAS_TOPUP_WEI, 'the fixed 0.5 CNET, not the gap to a target')
		assert.equal(released, false, 'the wallet waits for the confirmed top-up')
		f.markMined(f.sends[0]!.idempotencyKey)
		f.balances.set(W1.toLowerCase(), CL_CLUSTER_GAS_TOPUP_WEI)
		keeper.retryClusterHolds()
		await hold
		assert.equal(released, true, 'the wallet is released after the confirmed top-up')
		assert.equal(timers.created, 0, 'the cluster top-up path creates no timer')
	} finally {
		globalThis.setTimeout = realSetTimeout
		globalThis.setInterval = realSetInterval
		f.cleanup()
	}
})

// Retry sweeps are coalesced by a 5 s window and read the chain only when a sweep runs. No timer is involved.
test('a burst of retry events inside one 5 s window reads nothing; the first event after the window runs one sweep', async () => {
	const f = fixture()
	try {
		let now = 1_000_000
		f.balances.set(W1.toLowerCase(), LOW)
		f.flags.failSend = true
		const keeper = f.build(true, () => now)
		void keeper.holdClusterWallet(W1)
		await drain()
		const perAttempt = f.reads.balance
		assert.ok(perAttempt > 0, 'the hold runs one attempt, which reads the balances')
		// No sweep ran before this, so the first retry runs one sweep; the rest of the burst, inside the same window, read nothing.
		keeper.retryClusterHolds()
		await drain()
		const afterFirstSweep = f.reads.balance
		assert.equal(afterFirstSweep, perAttempt * 2, 'the first retry runs exactly one sweep')
		for (let i = 0; i < 29; i++) keeper.retryClusterHolds()
		await drain()
		assert.equal(f.reads.balance, afterFirstSweep, 'the rest of the burst inside the window reads nothing')
		now += CLUSTER_RETRY_MIN_INTERVAL_MS
		keeper.retryClusterHolds()
		await drain()
		assert.equal(f.reads.balance, afterFirstSweep + perAttempt, 'the first event after the window runs exactly one sweep')
		for (let i = 0; i < 30; i++) keeper.retryClusterHolds()
		await drain()
		assert.equal(f.reads.balance, afterFirstSweep + perAttempt, 'the next burst is coalesced again')
	} finally {
		f.cleanup()
	}
})

test('top-up: a wallet below 0.01 CNET is topped up by a fixed 0.5 CNET and released only after the top-up is confirmed', async () => {
	const f = fixture()
	try {
		f.balances.set(W1.toLowerCase(), LOW)
		let released = false
		const hold = f.gk.holdClusterWallet(W1).then(() => { released = true })
		await drain()
		assert.equal(f.sends.length, 1)
		const send = f.sends[0]!
		assert.equal(send.to, W1)
		assert.equal(send.array, 'PM')
		assert.equal(send.method, 'topup')
		assert.equal(send.value, CL_CLUSTER_GAS_TOPUP_WEI)
		assert.equal(send.gasLimit, 21_000n)
		assert.equal(released, false, 'the wallet is not released before the top-up is sent')
		f.gk.retryClusterHolds()
		await drain()
		assert.equal(f.sends.length, 1, 'a pending row is waited on, never re-sent')
		assert.equal(released, false, 'an unconfirmed top-up keeps the wallet held')
		f.markMined(send.idempotencyKey)
		f.balances.set(W1.toLowerCase(), CL_CLUSTER_GAS_TOPUP_WEI)
		f.gk.retryClusterHolds()
		await drain()
		await hold
		assert.equal(released, true)
		assert.equal(f.sends.length, 1)
	} finally { f.cleanup() }
})

test('failure keeps the request open: PM short means no broadcast and a critical alert; a later event tops up once the PM is funded', async () => {
	const f = fixture()
	try {
		f.balances.set(PM.toLowerCase(), 0n)
		f.balances.set(W1.toLowerCase(), 0n)
		let released = false
		const hold = f.gk.holdClusterWallet(W1).then(() => { released = true })
		await drain()
		assert.equal(f.sends.length, 0)
		assert.equal(released, false)
		assert.ok(f.alerts.some((a) => a.level === 'critical' && a.code === 'pm-empty:' + CNET_CHAIN))
		assert.ok(f.audits.some((e) => e.event === 'cl.cluster.gas.defer' && e.reason === 'pm-short'))
		f.balances.set(PM.toLowerCase(), 10n * ONE_CNET)
		f.gk.retryClusterHolds()
		await drain()
		assert.equal(f.sends.length, 1)
		assert.equal(released, false)
		f.markMined(f.sends[0]!.idempotencyKey)
		f.balances.set(W1.toLowerCase(), CL_CLUSTER_GAS_TOPUP_WEI)
		f.gk.retryClusterHolds()
		await drain()
		await hold
		assert.equal(released, true)
		assert.equal(f.sends.length, 1)
	} finally { f.cleanup() }
})

test('failure keeps the request open: a refused broadcast releases its row, and the next event uses a new attempt key', async () => {
	const f = fixture()
	try {
		f.flags.failSend = true
		let released = false
		const hold = f.gk.holdClusterWallet(W1).then(() => { released = true })
		await drain()
		assert.equal(f.sends.length, 0)
		assert.equal(released, false)
		assert.ok(f.audits.some((e) => e.event === 'cl.cluster.gas.defer' && e.reason === 'broadcast-failed'))
		f.flags.failSend = false
		f.gk.retryClusterHolds()
		await drain()
		assert.equal(f.sends.length, 1)
		assert.equal(f.sends[0]!.idempotencyKey, gasKeeperTopupIdempotencyKey(CNET_CHAIN, W1, 2), 'the released attempt 1 is not reused')
		f.markMined(f.sends[0]!.idempotencyKey)
		f.balances.set(W1.toLowerCase(), CL_CLUSTER_GAS_TOPUP_WEI)
		f.gk.retryClusterHolds()
		await drain()
		await hold
		assert.equal(released, true)
	} finally { f.cleanup() }
})

test('one open row per wallet: a repeated hold and repeated events while pending never send twice', async () => {
	const f = fixture()
	try {
		f.balances.set(W1.toLowerCase(), 0n)
		const first = f.gk.holdClusterWallet(W1)
		const second = f.gk.holdClusterWallet(W1)
		assert.equal(first, second, 'a repeated call returns the same hold')
		await drain()
		f.gk.retryClusterHolds()
		f.gk.retryClusterHolds()
		await drain()
		assert.equal(f.sends.length, 1)
	} finally { f.cleanup() }
})

test('fee cap: above 0.03 Gwei no row is written and nothing is sent; at the cap the top-up proceeds', async () => {
	const f = fixture()
	try {
		f.balances.set(W1.toLowerCase(), 0n)
		f.fee.price = CL_CLUSTER_GAS_MAX_FEE_WEI + 1n
		const hold = f.gk.holdClusterWallet(W1)
		await drain()
		assert.equal(f.sends.length, 0)
		assert.equal(existsSync(f.statePath), false, 'no durable row is written before the fee is acceptable')
		assert.ok(f.audits.some((e) => e.event === 'cl.cluster.gas.defer' && e.reason === 'fee-cap'))
		f.fee.price = CL_CLUSTER_GAS_MAX_FEE_WEI
		f.gk.retryClusterHolds()
		await drain()
		assert.equal(f.sends.length, 1)
		f.markMined(f.sends[0]!.idempotencyKey)
		f.balances.set(W1.toLowerCase(), CL_CLUSTER_GAS_TOPUP_WEI)
		f.gk.retryClusterHolds()
		await drain()
		await hold
	} finally { f.cleanup() }
})

test('threshold: exactly 0.01 CNET needs no top-up, and one wei less does', async () => {
	const f = fixture([W1, W2])
	try {
		f.balances.set(W1.toLowerCase(), CL_CLUSTER_GAS_THRESHOLD_WEI)
		f.balances.set(W2.toLowerCase(), CL_CLUSTER_GAS_THRESHOLD_WEI - 1n)
		let at = false
		let below = false
		void f.gk.holdClusterWallet(W1).then(() => { at = true })
		void f.gk.holdClusterWallet(W2).then(() => { below = true })
		await drain()
		assert.equal(at, true)
		assert.equal(f.sends.length, 1, 'only the wallet below the threshold is sent')
		assert.equal(f.sends[0]!.to, W2)
		assert.equal(f.sends[0]!.value, CL_CLUSTER_GAS_TOPUP_WEI)
		assert.equal(below, false)
	} finally { f.cleanup() }
})

test('eligibility: the PM, a denied address, a contract and a non-member are refused with no broadcast', async () => {
	const f = fixture([W1, DENIED, PM, CONTRACT])
	try {
		f.codes.set(CONTRACT.toLowerCase(), '0x6080604052')
		// W1 is an eligible member and funded. Only held addresses are attempted (event-driven); W1 is never held here.
		f.balances.set(W1.toLowerCase(), CL_CLUSTER_GAS_TOPUP_WEI)
		for (const wallet of [PM, DENIED, CONTRACT, OUTSIDER]) void f.gk.holdClusterWallet(wallet)
		await drain()
		f.gk.retryClusterHolds()
		await drain()
		assert.equal(f.sends.length, 0)
		const reason = (wallet: string) => f.audits.filter((e) => e.event === 'cl.cluster.gas.defer' && e.address === wallet.toLowerCase()).map((e) => e.reason)
		assert.ok(reason(PM).includes('pm'))
		assert.ok(reason(DENIED).includes('denied'))
		assert.ok(reason(CONTRACT).includes('code'))
		assert.ok(reason(OUTSIDER).includes('not-active-member'))
	} finally { f.cleanup() }
})

test('restart: a pending row survives a new keeper instance and is resumed by its key, never re-sent', async () => {
	const f = fixture()
	try {
		f.balances.set(W1.toLowerCase(), 0n)
		void f.gk.holdClusterWallet(W1)
		await drain()
		assert.equal(f.sends.length, 1)
		const restarted = f.build()
		let released = false
		const hold = restarted.holdClusterWallet(W1).then(() => { released = true })
		await drain()
		assert.equal(f.sends.length, 1, 'the new instance waits on the durable row')
		f.markMined(f.sends[0]!.idempotencyKey)
		f.balances.set(W1.toLowerCase(), CL_CLUSTER_GAS_TOPUP_WEI)
		restarted.retryClusterHolds()
		await drain()
		await hold
		assert.equal(released, true)
		assert.equal(f.sends.length, 1)
	} finally { f.cleanup() }
})

test('crash before broadcast: a saved but unsent row is resumed with its own key and amount', async () => {
	const f = fixture()
	try {
		const key = gasKeeperTopupIdempotencyKey(CNET_CHAIN, W1, 1)
		const amount = CL_CLUSTER_GAS_TOPUP_WEI - LOW
		writeFileSync(f.statePath, JSON.stringify({
			version: 2,
			spend: [{ idempotencyKey: key, chainId: String(CNET_CHAIN), address: W1.toLowerCase(), amountWei: amount.toString(), recordedAt: new Date().toISOString(), status: 'pending', attempt: 1 }],
		}))
		f.balances.set(W1.toLowerCase(), LOW)
		void f.gk.holdClusterWallet(W1)
		await drain()
		assert.equal(f.sends.length, 1)
		assert.equal(f.sends[0]!.idempotencyKey, key)
		assert.equal(f.sends[0]!.value, amount)
	} finally { f.cleanup() }
})

test('locked signer: the hold waits without sending, and resumes after unlock', async () => {
	const f = fixture()
	try {
		f.balances.set(W1.toLowerCase(), 0n)
		f.keyring.unlocked = false
		let released = false
		const hold = f.gk.holdClusterWallet(W1).then(() => { released = true })
		await drain()
		assert.equal(f.sends.length, 0)
		assert.ok(f.audits.some((e) => e.event === 'cl.cluster.gas.defer' && e.reason === 'signer-locked'))
		f.keyring.unlocked = true
		f.gk.retryClusterHolds()
		await drain()
		assert.equal(f.sends.length, 1)
		f.markMined(f.sends[0]!.idempotencyKey)
		f.balances.set(W1.toLowerCase(), CL_CLUSTER_GAS_TOPUP_WEI)
		f.gk.retryClusterHolds()
		await drain()
		await hold
		assert.equal(released, true)
	} finally { f.cleanup() }
})

test('composition: a cluster wallet rejoins at the tail once its transaction completes, and an unconfirmed top-up does not gate the lease', async () => {
	const f = fixture()
	try {
		f.balances.set(W1.toLowerCase(), 0n)
		// Completion is idle only, as in the service: no balance read and no top-up wait. The signing read requested the top-up unawaited.
		const cluster = new WalletCluster({ completion: async () => undefined, forbidden: () => [PM] })
		void f.gk.holdClusterWallet(W1)
		cluster.addWallet(W1)
		const first = await cluster.run('first', async (wallet, lease) => { lease.occupy(); return wallet })
		assert.equal(first, W1)
		await drain()
		assert.equal(f.sends.length, 1, 'the signing read sent one top-up, and no lease waited for it')
		let second: string | undefined
		const secondRun = cluster.run('second', async (wallet) => { second = wallet; return wallet })
		await drain()
		f.gk.retryClusterHolds()
		await drain()
		assert.equal(second, W1, 'a wallet whose top-up is unconfirmed is leased at once')
		assert.equal(cluster.pendingRequests(), 0)
		f.markMined(f.sends[0]!.idempotencyKey)
		f.balances.set(W1.toLowerCase(), CL_CLUSTER_GAS_TOPUP_WEI)
		f.gk.retryClusterHolds()
		await secondRun
		assert.equal(second, W1)
		assert.equal(f.sends.length, 1)
		assert.equal(cluster.status().membershipVersion, 1, 'the membership version counts the single addition')
	} finally { f.cleanup() }
})

test('constants: the Lab post-sign constants are unchanged and the cluster constants are separate', () => {
	assert.equal(LAB_POSTSIGN_THRESHOLD_WEI, 10n ** 16n)
	assert.equal(LAB_POSTSIGN_TARGET_WEI, 10n ** 17n)
	assert.equal(LAB_POSTSIGN_MAX_FEE_WEI, 30_000_000n)
	assert.equal(CL_CLUSTER_GAS_THRESHOLD_WEI, 10n ** 16n)
	assert.equal(CL_CLUSTER_GAS_TOPUP_WEI, 5n * 10n ** 17n)
	assert.equal(CL_CLUSTER_GAS_MAX_FEE_WEI, 30_000_000n)
})
