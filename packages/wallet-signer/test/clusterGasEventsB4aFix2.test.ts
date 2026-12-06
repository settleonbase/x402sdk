/**
 * r2.7 B4a-fix2 (R-PET26): cluster wallet balances are read only on events. These tests drive the keeper with stubs only: no network, no RPC.
 * Read counts are kept per address, so a timer that reads a cluster wallet shows up as a count above zero.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { getAddress, zeroPadValue } from 'ethers'
import type { Alerter } from '../src/alerts'
import type { AuditLog } from '../src/audit'
import {
	CL_CLUSTER_GAS_TARGET_WEI, CL_CLUSTER_GAS_THRESHOLD_WEI, CLUSTER_RETRY_MIN_INTERVAL_MS, GAS_KEEPER_CLIENT, GasKeeper,
} from '../src/gasKeeper'
import type { Keyring } from '../src/keyring'
import type { RegistryBody } from '../src/registry'
import type { TxManager } from '../src/txManager'

const addr = (n: number) => getAddress(zeroPadValue(`0x${n.toString(16)}`, 20))
const PM = addr(0x10)
const W1 = addr(0x11)
const ARRAY = 'cl_pool'
const ONE_CNET = 10n ** 18n
const LOW = 5n * 10n ** 14n
const CNET_CHAIN = 224422

const drain = async () => { for (let i = 0; i < 30; i++) await new Promise<void>((resolve) => setImmediate(resolve)) }

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), 'cl-gas-b4afix2-events-'))
	const statePath = join(dir, 'gas-state.json')
	const balances = new Map<string, bigint>([[PM.toLowerCase(), 10n * ONE_CNET]])
	const reads = new Map<string, number>()
	const gates = new Map<string, Promise<void>>()
	const records = new Map<string, { status: string; hash?: string }>()
	const terminalListeners = new Set<(rec: unknown) => void>()
	const sends: { idempotencyKey: string; value: bigint; to: string }[] = []
	const audits: Record<string, unknown>[] = []
	const lookups = { count: 0 }
	// r2.7 B5f S2-4: retries inside one CLUSTER_RETRY_MIN_INTERVAL_MS window are coalesced; the clock is injected so tests choose when a window ends.
	let now = 1_000_000
	const clock = () => now
	const registry = {
		version: 2, pm: PM, attestor: PM, updatedAt: '2026-12-06T00:00:00.000Z',
		arrays: [{ name: ARRAY, account: 10, count: 1, chains: [CNET_CHAIN], status: 'active', addresses: [W1], createdAt: '2026-12-06T00:00:00.000Z' }],
	}
	const provider = {
		getBalance: async (a: string) => {
			const key = a.toLowerCase()
			reads.set(key, (reads.get(key) ?? 0) + 1)
			const gate = gates.get(key)
			if (gate) await gate
			return balances.get(key) ?? 0n
		},
		getFeeData: async () => ({ gasPrice: 10_000_000n, maxFeePerGas: 10_000_000n }),
		getCode: async () => '0x',
	}
	const txm = {
		provider: () => provider,
		get: (query: { idempotencyKey?: string }) => {
			lookups.count++
			return query.idempotencyKey ? records.get(query.idempotencyKey) : undefined
		},
		send: async (request: { idempotencyKey: string; value: bigint; to: string }) => {
			sends.push(request)
			const hash = `0x${String(sends.length).padStart(64, '0')}`
			records.set(request.idempotencyKey, { status: 'sent', hash })
			return { status: 'sent', hash, duplicate: false }
		},
		inflightCount: () => 0,
		// Mirrors TxManager.onTerminal: a terminal save reaches every listener synchronously (r2.7 B4a-fix3).
		onTerminal: (listener: (rec: unknown) => void) => {
			terminalListeners.add(listener)
			return () => { terminalListeners.delete(listener) }
		},
	}
	const alerter = { send: () => undefined } as unknown as Alerter
	const audit = { write: (event: Record<string, unknown>) => { audits.push(event) } } as unknown as AuditLog
	const keyring = { unlocked: true, pmAddress: PM }
	const denied = new Set<string>()
	const keepers: GasKeeper[] = []
	const build = () => {
		const keeper = new GasKeeper({}, 60_000, txm as unknown as TxManager, keyring as unknown as Keyring,
			() => registry as unknown as RegistryBody, () => denied, alerter, audit, statePath, false, clock)
		keeper.enableClusterGas(ARRAY, undefined, true)
		keepers.push(keeper)
		return keeper
	}
	return {
		balances, reads, gates, records, sends, audits, lookups, gk: build(), build,
		markMined: (key: string) => {
			const rec = records.get(key)!
			rec.status = 'mined'
			for (const listener of [...terminalListeners]) listener({ client: GAS_KEEPER_CLIENT, idempotencyKey: key, status: 'mined', hash: rec.hash })
		},
		listenerCount: () => terminalListeners.size,
		advance(ms: number) { now += ms },
		readsOf: (wallet: string) => reads.get(wallet.toLowerCase()) ?? 0,
		cleanup: () => { for (const keeper of keepers) keeper.stop(); rmSync(dir, { recursive: true, force: true }) },
	}
}

test('B4a-fix2 no tick: a periodic keeper pass reads no cluster balance and sends nothing, however long it runs', async (t) => {
	const f = fixture()
	try {
		f.balances.set(W1.toLowerCase(), LOW)
		t.mock.timers.enable({ apis: ['setTimeout'] })
		f.gk.start()
		await drain()
		t.mock.timers.tick(60_000 * 5)
		await drain()
		t.mock.timers.tick(60_000)
		await drain()
		assert.equal(f.readsOf(W1), 0, 'the periodic pass never reads a cluster wallet balance')
		assert.equal(f.sends.length, 0, 'an unheld wallet is never topped up by the tick')
	} finally { f.cleanup() }
})

test('B4a-fix2 completion: a sufficient balance is read once and releases the wallet at once', async () => {
	const f = fixture()
	try {
		f.balances.set(W1.toLowerCase(), CL_CLUSTER_GAS_TARGET_WEI)
		let released = false
		const hold = f.gk.holdClusterWallet(W1).then(() => { released = true })
		await drain()
		await hold
		assert.equal(released, true)
		assert.equal(f.readsOf(W1), 1, 'one balance read per completion event')
		assert.equal(f.sends.length, 0)
	} finally { f.cleanup() }
})

test('B4a-fix2 top-up: the balance is read before the top-up and once more after its confirmation, and the receipt alone is watched between', async (t) => {
	const f = fixture()
	try {
		f.balances.set(W1.toLowerCase(), LOW)
		t.mock.timers.enable({ apis: ['setTimeout'] })
		let released = false
		const hold = f.gk.holdClusterWallet(W1).then(() => { released = true })
		await drain()
		assert.equal(f.sends.length, 1)
		assert.equal(f.readsOf(W1), 1)
		const key = f.sends[0]!.idempotencyKey
		const lookupsBefore = f.lookups.count
		t.mock.timers.tick(5_000)
		await drain()
		assert.equal(f.readsOf(W1), 1, 'no balance is read while the broadcast top-up is unconfirmed')
		assert.equal(f.lookups.count, lookupsBefore, 'no timer polls the record: the wait is a terminal listener (r2.7 B4a-fix3)')
		assert.equal(f.listenerCount(), 1, 'exactly one terminal listener waits for the broadcast top-up')
		assert.equal(released, false)
		f.balances.set(W1.toLowerCase(), CL_CLUSTER_GAS_TARGET_WEI)
		f.markMined(key)
		await drain()
		await hold
		assert.equal(released, true)
		assert.equal(f.readsOf(W1), 2, 'exactly one read before the top-up and one after its confirmation')
		assert.equal(f.sends.length, 1, 'the same durable row is never re-sent')
	} finally { f.cleanup() }
})

test('B4a-fix2 failure parks: a parked wallet is retried by an event only, never by a timer', async (t) => {
	const f = fixture()
	try {
		f.balances.set(PM.toLowerCase(), 0n)
		f.balances.set(W1.toLowerCase(), 0n)
		let released = false
		const hold = f.gk.holdClusterWallet(W1).then(() => { released = true })
		await drain()
		assert.equal(f.readsOf(W1), 1)
		assert.equal(f.sends.length, 0)
		t.mock.timers.enable({ apis: ['setTimeout'] })
		f.gk.start()
		t.mock.timers.tick(60_000 * 10)
		await drain()
		assert.equal(f.readsOf(W1), 1, 'no timer retries the parked wallet')
		f.balances.set(PM.toLowerCase(), 10n * ONE_CNET)
		f.gk.retryClusterHolds()
		await drain()
		assert.equal(f.readsOf(W1), 2, 'one event gives one attempt')
		assert.equal(f.sends.length, 1)
		f.markMined(f.sends[0]!.idempotencyKey)
		f.balances.set(W1.toLowerCase(), CL_CLUSTER_GAS_TARGET_WEI)
		f.gk.retryClusterHolds()
		await drain()
		await hold
		assert.equal(released, true)
	} finally { f.cleanup() }
})

test('B4a-fix2 own completion: a wallet is not retried by its own event, but another wallet event retries it once', async () => {
	const f = fixture()
	try {
		f.balances.set(PM.toLowerCase(), 0n)
		f.balances.set(W1.toLowerCase(), 0n)
		void f.gk.holdClusterWallet(W1)
		await drain()
		assert.equal(f.readsOf(W1), 1)
		f.gk.retryClusterHolds(W1)
		await drain()
		assert.equal(f.readsOf(W1), 1, 'the completing wallet does not retry itself')
		f.advance(CLUSTER_RETRY_MIN_INTERVAL_MS) // another wallet's event 5 s later is outside the floor
		f.gk.retryClusterHolds(addr(0x12))
		await drain()
		assert.equal(f.readsOf(W1), 2, 'another wallet completing gives the parked wallet one attempt')
	} finally { f.cleanup() }
})

test('B4a-fix2 coalescing: events that arrive during a running attempt become one follow-up attempt', async () => {
	const f = fixture()
	try {
		f.balances.set(PM.toLowerCase(), 0n)
		let open!: () => void
		f.gates.set(W1.toLowerCase(), new Promise<void>((resolve) => { open = resolve }))
		void f.gk.holdClusterWallet(W1)
		await drain()
		f.gk.retryClusterHolds()
		f.gk.retryClusterHolds()
		f.gk.retryClusterHolds()
		f.gates.delete(W1.toLowerCase())
		open()
		await drain()
		assert.equal(f.readsOf(W1), 2, 'three events during one attempt give exactly one follow-up attempt')
	} finally { f.cleanup() }
})

test('B4a-fix3 no deadline: a top-up confirmed long after the former 300 s bound still returns the wallet to the queue', async (t) => {
	const f = fixture()
	try {
		f.balances.set(W1.toLowerCase(), LOW)
		t.mock.timers.enable({ apis: ['setTimeout'] })
		let released = false
		const hold = f.gk.holdClusterWallet(W1).then(() => { released = true })
		await drain()
		assert.equal(f.sends.length, 1)
		const key = f.sends[0]!.idempotencyKey
		const lookupsBefore = f.lookups.count
		// Ten minutes with no receipt: twice the former bound. Any timer-based watch would have polled or ended by now.
		t.mock.timers.tick(10 * 60_000)
		await drain()
		assert.equal(f.lookups.count, lookupsBefore, 'no record poll runs while the receipt is outstanding')
		assert.equal(f.readsOf(W1), 1, 'no balance is read while waiting')
		assert.equal(f.listenerCount(), 1, 'the wait stays open with no deadline')
		assert.equal(released, false)
		f.balances.set(W1.toLowerCase(), CL_CLUSTER_GAS_TARGET_WEI)
		f.markMined(key)
		await drain()
		await hold
		assert.equal(released, true, 'a late receipt still resumes the wallet')
		assert.equal(f.readsOf(W1), 2, 'one read before the top-up and one after its confirmation')
		assert.equal(f.sends.length, 1, 'the same durable row is never re-sent')
		assert.equal(f.listenerCount(), 0, 'the settled wait unsubscribes')
	} finally { f.cleanup() }
})

test('B4a-fix2 threshold constant: a balance exactly at the threshold is never topped up by an event', async () => {
	const f = fixture()
	try {
		f.balances.set(W1.toLowerCase(), CL_CLUSTER_GAS_THRESHOLD_WEI)
		await f.gk.holdClusterWallet(W1)
		assert.equal(f.readsOf(W1), 1)
		assert.equal(f.sends.length, 0)
	} finally { f.cleanup() }
})
