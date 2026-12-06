/**
 * Cluster retry sweeps inside the coalescing window, and the top-up amount that a fund step previews and the keeper sends.
 * The chain is refused on every call (the provider stub throws), so no read succeeds and no network is used. Each attempt of a held wallet writes one audit
 * event that names the wallet, which counts the attempts of each wallet exactly.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { getAddress } from 'ethers'
import {
	CL_CLUSTER_GAS_TARGET_WEI,
	CL_CLUSTER_GAS_THRESHOLD_WEI,
	CLUSTER_RETRY_MIN_INTERVAL_MS,
	GasKeeper,
	clusterTopUpAmountWei,
	clusterTopUpNeeded,
} from '../src/gasKeeper'

const PM = getAddress('0x00000000000000000000000000000000000000a1')
const A = getAddress('0x00000000000000000000000000000000000000b1')
const B = getAddress('0x00000000000000000000000000000000000000b2')
const ARRAY = 'beamio_vdr_payout'
/** The audit events that one attempt of a held wallet writes: the switch or the array refused it, or a read failed. Each names the wallet. */
const ATTEMPT_EVENTS: ReadonlySet<string> = new Set(['cl.cluster.gas.defer', 'cl.cluster.gas.unavailable'])

type AuditRow = { event: string; address?: string }

/** A keeper whose chain is refused. The clock, the audit trail and the chain-access count are the test's own. */
function keeper(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), 'cl-sweep-amount-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	let now = 0
	const events: AuditRow[] = []
	const access = { provider: 0 }
	const refused = async (): Promise<never> => { throw new Error('chain read refused in this test') }
	const provider = { getBalance: refused, call: refused, getCode: refused, getFeeData: refused, send: refused, getTransactionCount: refused }
	const txm = {
		provider: () => { access.provider++; return provider },
		get: () => undefined,
		onTerminal: () => () => undefined,
	}
	const registry = { pm: PM, arrays: [] }
	const gasKeeper = new GasKeeper(
		{}, 60_000, txm as never, { unlocked: true, pmAddress: PM } as never, () => registry as never, () => new Set<string>(),
		{ send: () => undefined } as never, { write: (row: AuditRow) => { events.push(row) } } as never,
		join(dir, 'gas-state.json'), false, () => now,
	)
	gasKeeper.enableClusterGas(ARRAY, undefined, true)
	return {
		gasKeeper, events, access, dir,
		setNow(value: number) { now = value },
	}
}

/** The attempts of one wallet, counted from its audit events. */
function attempts(events: AuditRow[], wallet: string): number {
	const lower = wallet.toLowerCase()
	return events.filter((row) => ATTEMPT_EVENTS.has(row.event) && row.address === lower).length
}

async function settle(): Promise<void> {
	for (let i = 0; i < 30; i++) await new Promise<void>((resolve) => setImmediate(resolve))
}

/** Counts the timers armed in the window (setTimeout and setInterval). Restores the originals when `restore` is called. */
function countTimers() {
	const original = { setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval }
	const counter = {
		count: 0,
		restore() {
			globalThis.setTimeout = original.setTimeout
			globalThis.setInterval = original.setInterval
		},
	}
	globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => { counter.count++; return original.setTimeout(...args) }) as unknown as typeof setTimeout
	globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => { counter.count++; return original.setInterval(...args) }) as unknown as typeof setInterval
	return counter
}

test('a sweep event inside the window is deferred, and the first inbound event after the window runs one sweep for every held wallet', async (t) => {
	const f = keeper(t)
	const timers = countTimers()
	try {
		f.setNow(0)
		void f.gasKeeper.holdClusterWallet(A)
		await settle()
		assert.equal(attempts(f.events, A), 1, 'the hold makes its own attempt')
		f.gasKeeper.retryClusterHolds()
		await settle()
		assert.equal(attempts(f.events, A), 2, 'the first sweep, outside any window, runs at once')
		f.setNow(1_000)
		void f.gasKeeper.holdClusterWallet(B)
		await settle()
		const before = [attempts(f.events, A), attempts(f.events, B)]
		f.gasKeeper.retryClusterHolds(A)
		f.gasKeeper.retryClusterHolds(B)
		await settle()
		assert.deepEqual([attempts(f.events, A), attempts(f.events, B)], before, 'inside the window nothing runs: the events are deferred')
		f.setNow(1_000 + CLUSTER_RETRY_MIN_INTERVAL_MS)
		f.gasKeeper.retryClusterHolds()
		await settle()
		assert.deepEqual(
			[attempts(f.events, A) - before[0]!, attempts(f.events, B) - before[1]!], [1, 1],
			'one sweep covers both wallets named by the deferred events',
		)
		// Events inside the new window coalesce: none runs until the window has passed, and then one sweep covers them all.
		const after = [attempts(f.events, A), attempts(f.events, B)]
		f.setNow(1_000 + CLUSTER_RETRY_MIN_INTERVAL_MS + 1)
		f.gasKeeper.retryClusterHolds(A)
		f.gasKeeper.retryClusterHolds(B)
		f.gasKeeper.retryClusterHolds()
		await settle()
		assert.deepEqual([attempts(f.events, A), attempts(f.events, B)], after, 'events inside the new window are coalesced: none runs yet')
		f.setNow(1_000 + 2 * CLUSTER_RETRY_MIN_INTERVAL_MS)
		f.gasKeeper.retryClusterHolds()
		await settle()
		assert.deepEqual(
			[attempts(f.events, A) - after[0]!, attempts(f.events, B) - after[1]!], [1, 1],
			'the first event after the window runs one sweep for the coalesced events',
		)
		assert.equal(Object.getOwnPropertyNames(GasKeeper.prototype).some((name) => /Deferred/.test(name)), false, 'no deferred-sweep entry point is left on the keeper')
		assert.equal(timers.count, 0, 'the sweep path arms no timer')
	} finally {
		timers.restore()
	}
})

test('a wallet named by a deferred event still gets its retry when the next event names that same wallet', async (t) => {
	const f = keeper(t)
	f.setNow(0)
	void f.gasKeeper.holdClusterWallet(A)
	void f.gasKeeper.holdClusterWallet(B)
	await settle()
	f.gasKeeper.retryClusterHolds()
	await settle()
	const before = [attempts(f.events, A), attempts(f.events, B)]
	f.setNow(1_000)
	f.gasKeeper.retryClusterHolds(A)
	await settle()
	assert.deepEqual([attempts(f.events, A), attempts(f.events, B)], before, 'the event inside the window is deferred')
	f.setNow(1_000 + CLUSTER_RETRY_MIN_INTERVAL_MS)
	f.gasKeeper.retryClusterHolds(A)
	await settle()
	assert.equal(attempts(f.events, A) - before[0]!, 1, 'A gets the retry its deferred event asked for, even though this event names A itself')
	assert.equal(attempts(f.events, B) - before[1]!, 1, 'B is retried by the same sweep')
})

test('a clock that ran backwards is outside the sweep window: the next event runs its sweep at once, and is not deferred', async (t) => {
	const f = keeper(t)
	f.setNow(100_000)
	void f.gasKeeper.holdClusterWallet(A)
	await settle()
	f.gasKeeper.retryClusterHolds()
	await settle()
	const before = attempts(f.events, A)
	f.setNow(40_000)
	f.gasKeeper.retryClusterHolds()
	await settle()
	assert.equal(attempts(f.events, A) - before, 1, 'the difference is negative, so the event is outside the window and runs one sweep')
	// The backward sweep re-anchors the window at its own time, so an event a second later is coalesced until the window has passed.
	const anchored = attempts(f.events, A)
	f.setNow(41_000)
	f.gasKeeper.retryClusterHolds()
	await settle()
	assert.equal(attempts(f.events, A), anchored, 'the window is re-anchored at the backward time, so the event a second later is coalesced')
	f.setNow(40_000 + CLUSTER_RETRY_MIN_INTERVAL_MS)
	f.gasKeeper.retryClusterHolds()
	await settle()
	assert.equal(attempts(f.events, A) - anchored, 1, 'and the coalesced event is covered by one sweep once the window has passed')
})

test('a deferred event that names no wallet makes the next sweep cover every held wallet, including the wallet of that next event', async (t) => {
	const f = keeper(t)
	f.setNow(0)
	void f.gasKeeper.holdClusterWallet(A)
	void f.gasKeeper.holdClusterWallet(B)
	await settle()
	f.gasKeeper.retryClusterHolds()
	await settle()
	const before = [attempts(f.events, A), attempts(f.events, B)]
	f.setNow(1_000)
	f.gasKeeper.retryClusterHolds()
	await settle()
	f.setNow(1_000 + CLUSTER_RETRY_MIN_INTERVAL_MS)
	f.gasKeeper.retryClusterHolds(A)
	await settle()
	assert.equal(attempts(f.events, A) - before[0]!, 1, 'the unscoped deferred event leaves no wallet out, so A is retried')
	assert.equal(attempts(f.events, B) - before[1]!, 1, 'and B is retried')
})

test('the top-up amount is the target less the balance, or a reused row amount, and a top-up is needed only below the threshold', () => {
	assert.equal(clusterTopUpAmountWei(0n), CL_CLUSTER_GAS_TARGET_WEI)
	assert.equal(clusterTopUpAmountWei(5n), CL_CLUSTER_GAS_TARGET_WEI - 5n)
	assert.equal(clusterTopUpAmountWei(5n, '777'), 777n, 'a reused row keeps its own amount whatever the balance')
	assert.equal(clusterTopUpNeeded(CL_CLUSTER_GAS_THRESHOLD_WEI - 1n), true)
	assert.equal(clusterTopUpNeeded(CL_CLUSTER_GAS_THRESHOLD_WEI), false)
})

test('an open top-up row is reported with its amount, and a wallet without one reports none', (t) => {
	const f = keeper(t)
	const row = {
		idempotencyKey: 'gk-open-row', chainId: '224422', address: A.toLowerCase(), amountWei: '777', recordedAt: '2026-12-06T00:00:00.000Z',
		status: 'pending', attempt: 1,
	}
	writeFileSync(join(f.dir, 'gas-state.json'), JSON.stringify({ version: 2, spend: [row] }))
	assert.equal(f.gasKeeper.openTopupAmountWei(A), '777', 'a pending row no receipt has settled is reused with its amount')
	assert.equal(f.gasKeeper.openTopupAmountWei(B), undefined, 'a wallet without an open row reuses none')
	assert.equal(f.access.provider, 0, 'the open-row lookup reads no chain')
})

test('a deferred sweep with no later inbound event runs nothing: it arms no timer and reads no chain', async (t) => {
	const f = keeper(t)
	const timers = countTimers()
	try {
		f.setNow(0)
		void f.gasKeeper.holdClusterWallet(A)
		await settle()
		f.gasKeeper.retryClusterHolds()
		await settle()
		const attemptsBefore = attempts(f.events, A)
		const chainBefore = f.access.provider
		f.setNow(1_000)
		f.gasKeeper.retryClusterHolds(A)
		await settle()
		f.setNow(10 * CLUSTER_RETRY_MIN_INTERVAL_MS)
		await settle()
		assert.equal(attempts(f.events, A), attemptsBefore, 'with no later event the deferred sweep does not run, even well after its window')
		assert.equal(f.access.provider, chainBefore, 'the deferred sweep reads no chain while it waits')
		assert.equal(timers.count, 0, 'nothing arms a timer while the deferred sweep waits')
	} finally {
		timers.restore()
	}
})

test('retryClusterHoldsNow inside the window sweeps every held wallet at once and clears the deferred mark', async (t) => {
	const f = keeper(t)
	const timers = countTimers()
	try {
		f.setNow(0)
		void f.gasKeeper.holdClusterWallet(A)
		void f.gasKeeper.holdClusterWallet(B)
		await settle()
		f.gasKeeper.retryClusterHolds()
		await settle()
		const before = [attempts(f.events, A), attempts(f.events, B)]
		f.setNow(1_000)
		f.gasKeeper.retryClusterHolds(A)
		await settle()
		assert.deepEqual([attempts(f.events, A), attempts(f.events, B)], before, 'inside the window the event is deferred')
		f.gasKeeper.retryClusterHoldsNow()
		await settle()
		assert.deepEqual(
			[attempts(f.events, A) - before[0]!, attempts(f.events, B) - before[1]!], [1, 1],
			'the operator sweep runs inside the window and covers every held wallet',
		)
		assert.equal((f.gasKeeper as unknown as { deferredSweep?: unknown }).deferredSweep, undefined, 'the deferred mark is cleared')
		assert.equal(timers.count, 0, 'the operator sweep arms no timer')
	} finally {
		timers.restore()
	}
})
