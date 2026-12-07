import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { getAddress, zeroPadValue } from 'ethers'
import type { Alerter } from '../src/alerts'
import type { AuditLog } from '../src/audit'
import {
	CL_CLUSTER_GAS_MAX_FEE_WEI, CL_CLUSTER_GAS_TOPUP_WEI, CL_CLUSTER_LANE_BLOCKED_MS, GAS_KEEPER_CLIENT, GasKeeper, gasKeeperTopupIdempotencyKey,
} from '../src/gasKeeper'
import type { Keyring } from '../src/keyring'
import type { RegistryBody } from '../src/registry'
import type { TxManager } from '../src/txManager'

// Synthetic fixtures only (not real accounts). No network and no RPC: the provider, the transaction manager and the alerts are in-memory.
const addr = (n: number) => getAddress(zeroPadValue(`0x${n.toString(16)}`, 20))
const PM = addr(0x10)
const W1 = addr(0x11)
const W2 = addr(0x12)
const W3 = addr(0x13)
const DENIED = addr(0x14)
const ARRAY = 'cl_pool'
const CNET_CHAIN = 224422
const ONE_CNET = 10n ** 18n
const LOW = 5n * 10n ** 14n
const TOPUP = CL_CLUSTER_GAS_TOPUP_WEI

const drain = async () => { for (let i = 0; i < 30; i++) await new Promise<void>((resolve) => setImmediate(resolve)) }

type Sent = { to: string; array: string; method: string; value: bigint; gasLimit: bigint; idempotencyKey: string }

function fixture(members: string[] = [W1]) {
	const dir = mkdtempSync(join(tmpdir(), 'cluster-gas-lane-'))
	const statePath = join(dir, 'gas-state.json')
	const balances = new Map<string, bigint>([[PM.toLowerCase(), 10n * ONE_CNET]])
	const fee = { price: 10_000_000n }
	const records = new Map<string, { status: string; hash?: string; createdAt?: string }>()
	const terminalListeners = new Set<(rec: unknown) => void>()
	const inflightListeners = new Set<(chainId: number, address: string) => void>()
	const sends: Sent[] = []
	const alerts: { level: string; code: string }[] = []
	const audits: Record<string, unknown>[] = []
	const registry = {
		version: 2, pm: PM, attestor: PM, updatedAt: '2026-12-06T00:00:00.000Z',
		arrays: [{ name: ARRAY, account: 10, count: members.length, chains: [CNET_CHAIN], status: 'active', addresses: members, createdAt: '2026-12-06T00:00:00.000Z' }],
	}
	const provider = {
		getBalance: async (a: string) => balances.get(a.toLowerCase()) ?? 0n,
		getFeeData: async () => ({ gasPrice: fee.price, maxFeePerGas: fee.price }),
		getCode: async () => '0x',
	}
	const txm = {
		provider: () => provider,
		get: (query: { idempotencyKey?: string }) => (query.idempotencyKey ? records.get(query.idempotencyKey) : undefined),
		send: async (request: Sent) => {
			sends.push(request)
			const hash = `0x${String(sends.length).padStart(64, '0')}`
			records.set(request.idempotencyKey, { status: 'sent', hash })
			return { status: 'sent', hash, duplicate: false }
		},
		inflightCount: () => 0,
		onInflightRelease: (listener: (chainId: number, address: string) => void) => {
			inflightListeners.add(listener)
			return () => { inflightListeners.delete(listener) }
		},
		onTerminal: (listener: (rec: unknown) => void) => {
			terminalListeners.add(listener)
			return () => { terminalListeners.delete(listener) }
		},
	}
	const alerter = { send: (level: string, code: string) => { alerts.push({ level, code }) } } as unknown as Alerter
	const audit = { write: (event: Record<string, unknown>) => { audits.push(event) } } as unknown as AuditLog
	const keepers: GasKeeper[] = []
	const build = (clock: () => number = () => Date.now()) => {
		const keeper = new GasKeeper({}, 60_000, txm as unknown as TxManager, { unlocked: true, pmAddress: PM } as unknown as Keyring,
			() => registry as unknown as RegistryBody, () => new Set<string>([DENIED.toLowerCase()]), alerter, audit, statePath, false, clock)
		keeper.enableClusterGas(ARRAY, undefined, true)
		keepers.push(keeper)
		return keeper
	}
	return {
		statePath, balances, fee, records, sends, alerts, audits, build,
		/**
		 * Marks a record stuck. With notify, the PM in-flight release reaches the lane listeners, as the transaction manager announces a stuck mark.
		 * Without notify, the record is stuck but no release notice arrives.
		 */
		stuck: (key: string, notify = true) => {
			records.get(key)!.status = 'stuck'
			if (notify) for (const listener of [...inflightListeners]) listener(CNET_CHAIN, PM)
		},
		/** Saves a terminal record for a key and announces it to every listener, as the transaction manager does. */
		settle: (key: string, status = 'mined') => {
			const rec = records.get(key)!
			rec.status = status
			for (const listener of [...terminalListeners]) listener({ client: GAS_KEEPER_CLIENT, idempotencyKey: key, status, hash: rec.hash })
		},
		cleanup: () => {
			for (const keeper of keepers) keeper.stop()
			rmSync(dir, { recursive: true, force: true })
		},
	}
}

/** Counts the timers the cluster path creates. Restores the real timers when `done` is called. */
function countTimers() {
	const realSetTimeout = globalThis.setTimeout
	const realSetInterval = globalThis.setInterval
	const count = { created: 0 }
	globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => { count.created++; return realSetTimeout(...args) }) as typeof setTimeout
	globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => { count.created++; return realSetInterval(...args) }) as typeof setInterval
	return { count, done: () => { globalThis.setTimeout = realSetTimeout; globalThis.setInterval = realSetInterval } }
}

test('a balance of 0.02 CNET at signing needs no top-up', async () => {
	const f = fixture()
	try {
		f.balances.set(W1.toLowerCase(), 2n * 10n ** 16n)
		let done = false
		void f.build().holdClusterWallet(W1).then(() => { done = true })
		await drain()
		assert.equal(done, true, 'the request is funded at once')
		assert.equal(f.sends.length, 0)
	} finally {
		f.cleanup()
	}
})

test('the top-up is a fixed 0.5 CNET: a balance of 0.004 CNET is topped up by 0.5, not by the gap to a target', async () => {
	const f = fixture()
	try {
		f.balances.set(W1.toLowerCase(), 4n * 10n ** 15n)
		void f.build().holdClusterWallet(W1)
		await drain()
		assert.equal(f.sends.length, 1)
		assert.equal(f.sends[0]!.value, TOPUP)
		assert.equal(f.sends[0]!.gasLimit, 21_000n)
	} finally {
		f.cleanup()
	}
})

test('two cluster wallets below 0.01 CNET: the second top-up waits until the first top-up reaches a terminal record', async () => {
	const f = fixture([W1, W2])
	try {
		f.balances.set(W1.toLowerCase(), LOW)
		f.balances.set(W2.toLowerCase(), LOW)
		const keeper = f.build()
		let second = false
		void keeper.holdClusterWallet(W1)
		void keeper.holdClusterWallet(W2).then(() => { second = true })
		await drain()
		assert.equal(f.sends.length, 1, 'one top-up is in flight; the other waits for the PM lane')
		assert.equal(f.sends[0]!.to, W1)
		assert.ok(f.audits.some((e) => e.event === 'cl.cluster.gas.defer' && e.reason === 'serial-wait' && e.address === W2.toLowerCase()), 'the waiting request is audited as serial-wait')
		f.balances.set(W1.toLowerCase(), TOPUP)
		f.settle(f.sends[0]!.idempotencyKey)
		await drain()
		assert.equal(f.sends.length, 2, 'the terminal record of the first top-up releases the lane')
		assert.equal(f.sends[1]!.to, W2)
		assert.equal(f.sends[1]!.value, TOPUP)
		assert.equal(second, false, 'W2 is funded only after its own top-up is confirmed')
		f.balances.set(W2.toLowerCase(), TOPUP)
		f.settle(f.sends[1]!.idempotencyKey)
		await drain()
		assert.equal(second, true)
	} finally {
		f.cleanup()
	}
})

test('waiting top-ups are released in request order: the first requester goes first, the next waits for it', async () => {
	const f = fixture([W1, W2, W3])
	try {
		f.balances.set(W1.toLowerCase(), LOW)
		f.balances.set(W2.toLowerCase(), LOW)
		f.balances.set(W3.toLowerCase(), LOW)
		const keeper = f.build()
		void keeper.holdClusterWallet(W1)
		void keeper.holdClusterWallet(W2)
		void keeper.holdClusterWallet(W3)
		await drain()
		assert.equal(f.sends.length, 1)
		f.balances.set(W1.toLowerCase(), TOPUP)
		f.settle(f.sends[0]!.idempotencyKey)
		await drain()
		assert.equal(f.sends.length, 2)
		assert.equal(f.sends[1]!.to, W2, 'W2 requested before W3, so W2 is released first')
		f.balances.set(W2.toLowerCase(), TOPUP)
		f.settle(f.sends[1]!.idempotencyKey)
		await drain()
		assert.equal(f.sends.length, 3)
		assert.equal(f.sends[2]!.to, W3)
	} finally {
		f.cleanup()
	}
})

test('repeated requests for one wallet while its top-up is pending send one top-up', async () => {
	const f = fixture()
	try {
		f.balances.set(W1.toLowerCase(), LOW)
		const keeper = f.build()
		void keeper.holdClusterWallet(W1)
		void keeper.holdClusterWallet(W1)
		void keeper.holdClusterWallet(W1)
		await drain()
		keeper.retryClusterHolds(W2)
		await drain()
		assert.equal(f.sends.length, 1, 'a pending row is waited on and never re-sent')
	} finally {
		f.cleanup()
	}
})

test('a PM balance short of the top-up plus gas raises a critical alert and sends nothing', async () => {
	const f = fixture()
	try {
		f.balances.set(W1.toLowerCase(), LOW)
		f.balances.set(PM.toLowerCase(), TOPUP - 1n)
		void f.build().holdClusterWallet(W1)
		await drain()
		assert.equal(f.sends.length, 0)
		assert.ok(f.alerts.some((a) => a.level === 'critical' && a.code === `pm-empty:${CNET_CHAIN}`))
	} finally {
		f.cleanup()
	}
})

test('a fee above 0.03 Gwei raises a warning and sends nothing', async () => {
	const f = fixture()
	try {
		f.balances.set(W1.toLowerCase(), LOW)
		f.fee.price = CL_CLUSTER_GAS_MAX_FEE_WEI + 1n
		void f.build().holdClusterWallet(W1)
		await drain()
		assert.equal(f.sends.length, 0)
		assert.ok(f.alerts.some((a) => a.level === 'warn' && a.code === `cl-gas-fee:${CNET_CHAIN}:${W1.toLowerCase()}`))
	} finally {
		f.cleanup()
	}
})

test('the PM and a denied address are never topped up', async () => {
	// A low PM is refused by its own shortfall check, since it would pay from the same balance.
	const pm = fixture()
	try {
		pm.balances.set(PM.toLowerCase(), LOW)
		const keeper = pm.build()
		void keeper.holdClusterWallet(PM)
		await drain()
		assert.equal(pm.sends.length, 0, 'the PM is never topped up')
	} finally {
		pm.cleanup()
	}
	// A denied address is refused by eligibility while the PM stays funded, so the refusal alone must stop its top-up.
	const denied = fixture()
	try {
		denied.balances.set(DENIED.toLowerCase(), LOW)
		const keeper = denied.build()
		void keeper.holdClusterWallet(DENIED)
		await drain()
		assert.equal(denied.sends.length, 0, 'the denied address is never topped up')
	} finally {
		denied.cleanup()
	}
})

/** One pending top-up row of a cluster wallet, as the state file holds it. A hash is present once the transaction was broadcast. */
function pendingRow(address: string, attempt: number, hash: string | undefined, recordedAt = new Date().toISOString()) {
	return {
		idempotencyKey: gasKeeperTopupIdempotencyKey(CNET_CHAIN, address, attempt), chainId: String(CNET_CHAIN), address: address.toLowerCase(),
		amountWei: TOPUP.toString(), recordedAt, status: 'pending', attempt, ...(hash === undefined ? {} : { hash }),
	}
}

function writeState(statePath: string, rows: ReturnType<typeof pendingRow>[]): void {
	writeFileSync(statePath, JSON.stringify({ version: 2, spend: rows }))
}

test('a sent top-up holds the PM lane: the next request waits, the lane-blocked alert is raised after ten minutes, and no timer is created', async () => {
	const now = 1_800_000_000_000
	const f = fixture([W1, W2])
	const timers = countTimers()
	try {
		const key = gasKeeperTopupIdempotencyKey(CNET_CHAIN, W2, 1)
		const hash = `0x${'44'.repeat(32)}`
		const recordedAt = new Date(now - CL_CLUSTER_LANE_BLOCKED_MS - 60_000).toISOString()
		writeState(f.statePath, [pendingRow(W2, 1, hash, recordedAt)])
		f.records.set(key, { status: 'sent', hash })
		f.balances.set(W1.toLowerCase(), LOW)
		const keeper = f.build(() => now)
		let released = false
		void keeper.holdClusterWallet(W1).then(() => { released = true })
		await drain()
		assert.equal(f.sends.length, 0, 'the lane stays held by the broadcast top-up')
		assert.equal(released, false)
		assert.ok(f.alerts.some((a) => a.level === 'critical' && a.code === `cl-gas-lane-blocked:${CNET_CHAIN}:${W2.toLowerCase()}`))
		assert.ok(!f.alerts.some((a) => a.code.startsWith('cl-gas-topup-stuck')), 'a sent row is not a stuck row')
		keeper.retryClusterHoldsNow()
		await drain()
		assert.equal(f.sends.length, 0, 'no event releases a sent lane by itself')
		assert.equal(timers.count.created, 0, 'the lane path creates no timer')
		f.settle(key)
		await drain()
		assert.equal(f.sends.length, 1, 'the terminal record of the broadcast top-up releases the lane')
		assert.equal(f.sends[0]!.to, W1)
	} finally {
		timers.done()
		f.cleanup()
	}
})

test('a stuck top-up does not hold the PM lane: another wallet is topped up, the stuck wallet is not re-sent, and the stuck alert is raised', async () => {
	const f = fixture([W1, W2])
	try {
		const hash = `0x${'33'.repeat(32)}`
		writeState(f.statePath, [pendingRow(W1, 1, hash)])
		f.records.set(gasKeeperTopupIdempotencyKey(CNET_CHAIN, W1, 1), { status: 'stuck', hash })
		f.balances.set(W1.toLowerCase(), LOW)
		f.balances.set(W2.toLowerCase(), LOW)
		const keeper = f.build()
		let stuckWalletFunded = false
		void keeper.holdClusterWallet(W1).then(() => { stuckWalletFunded = true })
		void keeper.holdClusterWallet(W2)
		await drain()
		assert.equal(f.sends.length, 1, 'the stuck row takes no lane: W2 is topped up')
		assert.equal(f.sends[0]!.to, W2)
		assert.equal(stuckWalletFunded, false, 'the stuck wallet is neither funded nor re-sent')
		assert.ok(f.alerts.some((a) => a.level === 'critical' && a.code === `cl-gas-topup-stuck:${CNET_CHAIN}:${W1.toLowerCase()}`), 'the stuck row raises its critical alert')
		assert.ok(!f.alerts.some((a) => a.code.startsWith('cl-gas-lane-blocked')), 'no lane-blocked alert: the stuck row holds no lane')
	} finally {
		f.cleanup()
	}
})

test('a top-up with a hash and no transaction record does not hold the PM lane: another wallet is topped up and the unrecorded alert is raised', async () => {
	const f = fixture([W1, W2])
	try {
		writeState(f.statePath, [pendingRow(W1, 1, `0x${'34'.repeat(32)}`)])
		f.balances.set(W1.toLowerCase(), LOW)
		f.balances.set(W2.toLowerCase(), LOW)
		const keeper = f.build()
		let w1Funded = false
		void keeper.holdClusterWallet(W1).then(() => { w1Funded = true })
		void keeper.holdClusterWallet(W2)
		await drain()
		assert.equal(f.sends.length, 1, 'the unrecorded row takes no lane: W2 is topped up')
		assert.equal(f.sends[0]!.to, W2)
		assert.equal(w1Funded, false, 'W1 is not re-sent by its own unrecorded row')
		assert.ok(f.alerts.some((a) => a.level === 'critical' && a.code === `cl-gas-topup-unrecorded:${CNET_CHAIN}:${W1.toLowerCase()}`), 'the unrecorded row raises its critical alert')
	} finally {
		f.cleanup()
	}
})

test('a top-up never broadcast (no hash, no record) does not hold the PM lane and raises no alert', async () => {
	const f = fixture([W1, W2])
	try {
		// W1 keeps its leftover row and is not requesting: its balance is already at the threshold, and nothing else has touched it.
		writeState(f.statePath, [pendingRow(W1, 1, undefined)])
		f.balances.set(W1.toLowerCase(), 2n * 10n ** 16n)
		f.balances.set(W2.toLowerCase(), LOW)
		void f.build().holdClusterWallet(W2)
		await drain()
		assert.equal(f.sends.length, 1, 'the unbroadcast row takes no lane: W2 is topped up')
		assert.equal(f.sends[0]!.to, W2)
		assert.ok(!f.alerts.some((a) => a.code.includes(W1.toLowerCase())), 'an unbroadcast row raises no alert')
	} finally {
		f.cleanup()
	}
})

test('a broadcast row of an address outside the cluster array does not hold the PM lane', async () => {
	const f = fixture([W1, W2])
	try {
		const outsider = addr(0x20)
		const hash = `0x${'35'.repeat(32)}`
		writeState(f.statePath, [pendingRow(outsider, 1, hash)])
		f.records.set(gasKeeperTopupIdempotencyKey(CNET_CHAIN, outsider, 1), { status: 'sent', hash })
		f.balances.set(W1.toLowerCase(), LOW)
		void f.build().holdClusterWallet(W1)
		await drain()
		assert.equal(f.sends.length, 1, 'a sent row outside the cluster array takes no lane')
		assert.equal(f.sends[0]!.to, W1)
	} finally {
		f.cleanup()
	}
})

test('a terminal row frees the lane at once, and a released row holds no lane', async () => {
	const terminal = fixture([W1, W2])
	try {
		const hash = `0x${'36'.repeat(32)}`
		writeState(terminal.statePath, [pendingRow(W2, 1, hash)])
		terminal.records.set(gasKeeperTopupIdempotencyKey(CNET_CHAIN, W2, 1), { status: 'mined', hash })
		terminal.balances.set(W1.toLowerCase(), LOW)
		void terminal.build().holdClusterWallet(W1)
		await drain()
		assert.equal(terminal.sends.length, 1, 'a terminal record is cleared when the lane is checked, with no second event')
		assert.equal(terminal.sends[0]!.to, W1)
	} finally {
		terminal.cleanup()
	}
	const released = fixture([W1, W2])
	try {
		const hash = `0x${'37'.repeat(32)}`
		writeState(released.statePath, [{ ...pendingRow(W2, 1, hash), status: 'released' }])
		released.records.set(gasKeeperTopupIdempotencyKey(CNET_CHAIN, W2, 1), { status: 'sent', hash })
		released.balances.set(W1.toLowerCase(), LOW)
		void released.build().holdClusterWallet(W1)
		await drain()
		assert.equal(released.sends.length, 1, 'a released row holds no lane')
		assert.equal(released.sends[0]!.to, W1)
	} finally {
		released.cleanup()
	}
	const settledHeld = fixture([W1, W2, W3])
	try {
		writeState(settledHeld.statePath, [pendingRow(W2, 1, `0x${'3b'.repeat(32)}`), pendingRow(W3, 1, `0x${'3c'.repeat(32)}`)])
		settledHeld.records.set(gasKeeperTopupIdempotencyKey(CNET_CHAIN, W2, 1), { status: 'mined', hash: `0x${'3b'.repeat(32)}` })
		settledHeld.records.set(gasKeeperTopupIdempotencyKey(CNET_CHAIN, W3, 1), { status: 'sent', hash: `0x${'3c'.repeat(32)}` })
		settledHeld.balances.set(W1.toLowerCase(), LOW)
		void settledHeld.build().holdClusterWallet(W1)
		await drain()
		assert.equal(settledHeld.sends.length, 0, 'W3 still holds the lane, so W1 waits')
		const rows = JSON.parse(readFileSync(settledHeld.statePath, 'utf8')) as { spend: Array<{ address: string; status: string }> }
		assert.equal(rows.spend.find((row) => row.address === W2.toLowerCase())?.status, 'settled', 'the terminal row is recorded as settled in the state file')
	} finally {
		settledHeld.cleanup()
	}
})

test('repeated requests for one wallet while its attempt is queued coalesce into one follow-up attempt', async () => {
	const f = fixture()
	try {
		f.balances.set(W1.toLowerCase(), LOW)
		const keeper = f.build()
		void keeper.holdClusterWallet(W1)
		void keeper.holdClusterWallet(W1)
		void keeper.holdClusterWallet(W1)
		await drain()
		// Each attempt that reaches the row gate audits one defer. Three requests give the first attempt and one coalesced follow-up: two attempts.
		const defers = f.audits.filter((e) => e.event === 'cl.cluster.gas.defer' && e.address === W1.toLowerCase())
		assert.equal(defers.length, 2, 'three requests give two attempts, not one per request')
		assert.equal(f.sends.length, 1, 'the wallet sends one top-up')
	} finally {
		f.cleanup()
	}
})

test('a stuck top-up alerts when only its own wallet asks, and that wallet is not sent again', async () => {
	const f = fixture([W1, W2])
	try {
		const hash = `0x${'38'.repeat(32)}`
		writeState(f.statePath, [pendingRow(W1, 1, hash)])
		f.records.set(gasKeeperTopupIdempotencyKey(CNET_CHAIN, W1, 1), { status: 'stuck', hash })
		f.balances.set(W1.toLowerCase(), LOW)
		void f.build().holdClusterWallet(W1)
		await drain()
		assert.ok(f.alerts.some((a) => a.level === 'critical' && a.code === `cl-gas-topup-stuck:${CNET_CHAIN}:${W1.toLowerCase()}`), 'the stuck row alerts with no other wallet asking')
		assert.equal(f.sends.length, 0, 'the stuck wallet is not sent again')
	} finally {
		f.cleanup()
	}
})

test('an unrecorded top-up alerts when only its own wallet asks, and that wallet is not sent again', async () => {
	const f = fixture([W1, W2])
	try {
		writeState(f.statePath, [pendingRow(W1, 1, `0x${'34'.repeat(32)}`)])
		f.balances.set(W1.toLowerCase(), LOW)
		void f.build().holdClusterWallet(W1)
		await drain()
		assert.ok(f.alerts.some((a) => a.level === 'critical' && a.code === `cl-gas-topup-unrecorded:${CNET_CHAIN}:${W1.toLowerCase()}`), 'the unrecorded row alerts with no other wallet asking')
		assert.equal(f.sends.length, 0, 'the unrecorded wallet is not sent again')
	} finally {
		f.cleanup()
	}
})

test('a stuck mark of the holding top-up wakes the waiting request, which is then topped up', async () => {
	const f = fixture([W1, W2])
	try {
		f.balances.set(W1.toLowerCase(), LOW)
		f.balances.set(W2.toLowerCase(), LOW)
		const keeper = f.build()
		void keeper.holdClusterWallet(W1)
		await drain()
		void keeper.holdClusterWallet(W2)
		await drain()
		assert.equal(f.sends.length, 1, 'W2 waits while W1 holds the lane')
		f.stuck(f.sends[0]!.idempotencyKey)
		await drain()
		assert.equal(f.sends.length, 2, 'the stuck mark releases the lane and wakes W2')
		assert.equal(f.sends[1]!.to, W2)
		assert.equal(f.records.get(f.sends[0]!.idempotencyKey)?.status, 'stuck', 'W1 stays stuck and is not sent again')
	} finally {
		f.cleanup()
	}
})

test('a request that still waits after a new top-up is sent watches that top-up, so its confirmation wakes it', async () => {
	const f = fixture([W1, W2, W3])
	try {
		for (const wallet of [W1, W2, W3]) f.balances.set(wallet.toLowerCase(), LOW)
		const keeper = f.build()
		void keeper.holdClusterWallet(W1)
		await drain()
		void keeper.holdClusterWallet(W3)
		await drain()
		assert.equal(f.sends.length, 1, 'W3 waits behind the first top-up')
		// The first top-up turns stuck with no release notice, so W3 still watches it. W2 then sends on its own request.
		f.stuck(f.sends[0]!.idempotencyKey, false)
		void keeper.holdClusterWallet(W2)
		await drain()
		assert.equal(f.sends.length, 2, 'the stuck first top-up no longer holds the lane')
		assert.equal(f.sends[1]!.to, W2)
		f.balances.set(W2.toLowerCase(), TOPUP)
		f.settle(f.sends[1]!.idempotencyKey)
		await drain()
		assert.equal(f.sends.length, 3, 'the confirmation of the new top-up wakes W3')
		assert.equal(f.sends[2]!.to, W3)
	} finally {
		f.cleanup()
	}
})

test('the lane-blocked alert ages the holding top-up from the creation time of its record', async () => {
	const now = 1_800_000_000_000
	const f = fixture([W1, W2])
	try {
		const hash = `0x${'3d'.repeat(32)}`
		writeState(f.statePath, [pendingRow(W2, 1, hash, new Date(now).toISOString())])
		f.records.set(gasKeeperTopupIdempotencyKey(CNET_CHAIN, W2, 1), { status: 'sent', hash, createdAt: new Date(now - CL_CLUSTER_LANE_BLOCKED_MS - 60_000).toISOString() })
		f.balances.set(W1.toLowerCase(), LOW)
		void f.build(() => now).holdClusterWallet(W1)
		await drain()
		assert.ok(f.alerts.some((a) => a.level === 'critical' && a.code === `cl-gas-lane-blocked:${CNET_CHAIN}:${W2.toLowerCase()}`), 'the age counts from the record creation time, not from the row')
		assert.equal(f.sends.length, 0, 'the lane stays held')
	} finally {
		f.cleanup()
	}
})

test('a waiting request with a resumable row does not broadcast while another wallet holds the lane', async () => {
	const f = fixture([W1, W2])
	try {
		const holderKey = gasKeeperTopupIdempotencyKey(CNET_CHAIN, W1, 1)
		const hash = `0x${'39'.repeat(32)}`
		writeState(f.statePath, [pendingRow(W1, 1, hash), pendingRow(W2, 1, undefined)])
		f.records.set(holderKey, { status: 'sent', hash })
		f.balances.set(W2.toLowerCase(), LOW)
		void f.build().holdClusterWallet(W2)
		await drain()
		assert.equal(f.sends.length, 0, 'the resumable row of W2 waits behind the sent top-up of W1')
		assert.ok(f.audits.some((e) => e.event === 'cl.cluster.gas.defer' && e.reason === 'serial-wait' && e.address === W2.toLowerCase()), 'the wait is audited as serial-wait')
		f.settle(holderKey)
		await drain()
		assert.equal(f.sends.length, 1, 'once W1 is terminal, W2 resumes its own row')
		assert.equal(f.sends[0]!.to, W2)
		assert.equal(f.sends[0]!.idempotencyKey, gasKeeperTopupIdempotencyKey(CNET_CHAIN, W2, 1))
	} finally {
		f.cleanup()
	}
})

test('a top-up record in an unknown status raises the unknown alert, holds no lane, and stops only its own wallet', async () => {
	const f = fixture([W1, W2])
	try {
		const hash = `0x${'3a'.repeat(32)}`
		writeState(f.statePath, [pendingRow(W1, 1, hash)])
		f.records.set(gasKeeperTopupIdempotencyKey(CNET_CHAIN, W1, 1), { status: 'weird', hash })
		f.balances.set(W1.toLowerCase(), LOW)
		f.balances.set(W2.toLowerCase(), LOW)
		const keeper = f.build()
		let w1Funded = false
		void keeper.holdClusterWallet(W1).then(() => { w1Funded = true })
		void keeper.holdClusterWallet(W2)
		await drain()
		assert.equal(f.sends.length, 1, 'the unknown row holds no lane: W2 is topped up')
		assert.equal(f.sends[0]!.to, W2)
		assert.equal(w1Funded, false, 'W1 is not funded by its unknown row')
		assert.ok(f.alerts.some((a) => a.level === 'critical' && a.code === `cl-gas-topup-unknown:${CNET_CHAIN}:${W1.toLowerCase()}`), 'the unknown status raises its critical alert')
		assert.ok(!f.alerts.some((a) => a.code.startsWith('cl-gas-lane-blocked')), 'no lane-blocked alert: the unknown row holds nothing')
	} finally {
		f.cleanup()
	}
})

test('after a restart the PM lane is restored from the pending row in the state file', async () => {
	const f = fixture([W1, W2])
	try {
		const key = gasKeeperTopupIdempotencyKey(CNET_CHAIN, W2, 1)
		const hash = `0x${'55'.repeat(32)}`
		writeFileSync(f.statePath, JSON.stringify({ version: 2, spend: [{ idempotencyKey: key, chainId: String(CNET_CHAIN), address: W2.toLowerCase(), amountWei: TOPUP.toString(), recordedAt: new Date().toISOString(), status: 'pending', attempt: 1, hash }] }))
		f.records.set(key, { status: 'sent', hash })
		f.balances.set(W1.toLowerCase(), LOW)
		void f.build().holdClusterWallet(W1)
		await drain()
		assert.equal(f.sends.length, 0, 'the restored lane holds W1 back')
		assert.ok(f.audits.some((e) => e.event === 'cl.cluster.gas.defer' && e.reason === 'serial-wait'))
		f.balances.set(W2.toLowerCase(), TOPUP)
		f.settle(key)
		await drain()
		assert.equal(f.sends.length, 1, 'the terminal record of the restored row releases the lane')
		assert.equal(f.sends[0]!.to, W1)
	} finally {
		f.cleanup()
	}
})
