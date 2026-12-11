import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ClReplenisher, type ClReplenisherDeps } from '../src/clReplenisher'
import { ErrorCode, SignerError } from '../src/errors'
import type { ClReplenishAdvance, ClSignerPool } from '../src/clSignerPool'
import { runChallengePeer, type ChallengePeerMode } from './clChallengePeer'

async function checkedChallenge(mode: ChallengePeerMode): Promise<void> {
	try { await runChallengePeer(mode) } catch { throw stopDenied() }
}

type FakePool = {
	config: { minWallets: number }
	usable: number
	factsPending(): boolean
	grantScopeValid(): boolean
	verifyRegistryHistory(): void
	advance: ClReplenishAdvance | (() => Promise<ClReplenishAdvance>) | Error
	usableCount(): number
	advanceReplenish(): Promise<ClReplenishAdvance>
}

function fakePool(minWallets: number, usable: number, advance: FakePool['advance'] = { kind: 'wait', reason: 'fund-pending' }): FakePool {
	const pool: FakePool = {
		config: { minWallets },
		usable,
		factsPending: () => false,
		grantScopeValid: () => true,
		verifyRegistryHistory: () => undefined,
		advance,
		usableCount() { return this.usable },
		async advanceReplenish() {
			if (this.advance instanceof Error) throw this.advance
			if (typeof this.advance === 'function') return this.advance()
			return this.advance
		},
	}
	return pool
}

function stopDenied(): SignerError {
	return new SignerError(ErrorCode.POLICY_DENIED, 'Claim STOP', { reason: 'stop', clFailureKind: 'STOP' })
}

function harness(overrides: Partial<{
	pool: FakePool
	stop: boolean
	pmLock: boolean
	reconcile: () => Promise<void>
	checkEnrollment: () => Promise<void>
	intervalMs: number
	now: () => number
	listenersReady: boolean
}> = {}) {
	const pool = overrides.pool ?? fakePool(2, 0)
	const audits: string[] = []
	const alerts: Array<{ level: string; code: string }> = []
	let opened = 0
	let checkCalls = 0
	let retryCalls = 0
	let listenersReady = overrides.listenersReady ?? true
	const deps: ClReplenisherDeps = {
		pool: pool as unknown as ClSignerPool,
		checkEnrollment: overrides.checkEnrollment ?? (async () => {
			checkCalls += 1
			if (overrides.stop) throw stopDenied()
		}),
		pmLockActive: () => overrides.pmLock === true,
		retryFundPending: () => { retryCalls += 1 },
		openClListeners: () => { opened += 1 },
		...(overrides.listenersReady === undefined ? {} : { isClListenersReady: () => listenersReady }),
		reconcilePending: overrides.reconcile ?? (async () => undefined),
		audit: (event) => { audits.push(String(event.event)) },
		alert: (level, code) => { alerts.push({ level, code }) },
		now: overrides.now,
		intervalMs: overrides.intervalMs ?? 5,
	}
	const replenisher = new ClReplenisher(deps)
	return { replenisher, pool, audits, alerts, opened: () => opened, setListenersReady: (value: boolean) => { listenersReady = value }, checkCalls: () => checkCalls, retryCalls: () => retryCalls }
}

function waitUntil(check: () => boolean, ms = 2_000): Promise<void> {
	return new Promise((resolve, reject) => {
		const end = Date.now() + ms
		const poll = () => {
			if (check()) resolve()
			else if (Date.now() >= end) reject(new Error('timeout waiting for replenisher state'))
			else setTimeout(poll, 5)
		}
		poll()
	})
}

test('ready pool opens listeners once even while STOP and PM lock are active', async () => {
	const h = harness({ pool: fakePool(2, 2), stop: true, pmLock: true })
	h.replenisher.start()
	await waitUntil(() => h.replenisher.status().readyLocked)
	assert.equal(h.opened(), 1)
	assert.equal(h.replenisher.status().state, 'ready')
	h.replenisher.kick()
	h.replenisher.start()
	assert.equal(h.opened(), 1, 'ready lock prevents a second open')
	h.replenisher.stop()
})

test('STOP waits without advancing an underfilled pool', async () => {
	const advanceCalls: number[] = []
	const pool = fakePool(2, 0, async () => {
		advanceCalls.push(1)
		return { kind: 'advanced' as const }
	})
	const h = harness({ pool, stop: true, intervalMs: 20 })
	h.replenisher.start()
	await waitUntil(() => h.replenisher.status().state === 'waiting')
	assert.equal(h.replenisher.status().waitReason, 'stop')
	assert.equal(advanceCalls.length, 0)
	assert.equal(h.opened(), 0)
	assert.ok(h.alerts.some((a) => a.code === 'cl-replenish-waiting-stop'))
	h.replenisher.stop()
})

test('replenishment is blocked by each failed live socket challenge and advances after a valid response', async () => {
	for (const mode of ['silent', 'wrong', 'refused'] as const satisfies readonly ChallengePeerMode[]) {
		const advance: string[] = []
		const h = harness({ pool: fakePool(2, 0, async () => { advance.push('advance'); return { kind: 'advanced' } }),
			checkEnrollment: () => checkedChallenge(mode), intervalMs: 20 })
		h.replenisher.start()
		await waitUntil(() => h.replenisher.status().waitReason === 'stop')
		assert.deepEqual(advance, [], `${mode}: no wallet advancement after a failed challenge`)
		assert.equal(h.opened(), 0, `${mode}: listeners stay closed`)
		h.replenisher.stop()
	}
	const pool = fakePool(2, 0, async () => { pool.usable = 2; return { kind: 'advanced' } })
	const h = harness({ pool, checkEnrollment: () => checkedChallenge('good'), intervalMs: 10 })
	h.replenisher.start()
	await waitUntil(() => h.replenisher.status().readyLocked)
	assert.equal(h.opened(), 1, 'a matching live challenge permits replenishment and ready listeners')
	h.replenisher.stop()
})

test('PM lock waits without calling enrollment for an underfilled pool', async () => {
	const h = harness({ pool: fakePool(2, 0), pmLock: true, intervalMs: 20 })
	h.replenisher.start()
	await waitUntil(() => h.replenisher.status().state === 'waiting')
	assert.equal(h.replenisher.status().waitReason, 'pm-lock')
	assert.equal(h.checkCalls(), 0)
	assert.equal(h.opened(), 0)
	h.replenisher.stop()
})

test('advance to minWallets then enter ready', async () => {
	const pool = fakePool(2, 1, async () => {
		pool.usable = 2
		return { kind: 'advanced' as const }
	})
	const h = harness({ pool, intervalMs: 10 })
	h.replenisher.start()
	await waitUntil(() => h.replenisher.status().readyLocked)
	assert.equal(h.opened(), 1)
	assert.equal(h.replenisher.status().state, 'ready')
	assert.ok(h.audits.includes('cl.replenish.ready'))
	h.replenisher.stop()
})

test('opens CL ingress at two usable wallets and continues replenishing to ten', async () => {
	const advances: number[] = []
	const pool = fakePool(10, 1, async () => {
		pool.usable += 1
		advances.push(pool.usable)
		return { kind: 'advanced' as const }
	})
	const h = harness({ pool, intervalMs: 10 })
	h.replenisher.start()
	await waitUntil(() => h.opened() > 0)
	assert.equal(pool.usableCount(), 2)
	assert.equal(h.replenisher.status().readyLocked, true)
	await waitUntil(() => h.replenisher.status().state === 'ready')
	assert.equal(pool.usableCount(), 10)
	assert.deepEqual(advances, [2, 3, 4, 5, 6, 7, 8, 9, 10])
	assert.equal(h.opened(), 1)
	h.replenisher.stop()
})

test('unknown extra members do not block two confirmed wallets from opening CL ingress', async () => {
	const pool = fakePool(10, 2)
	pool.factsPending = () => true
	const h = harness({ pool, intervalMs: 20 })
	h.replenisher.start()
	await waitUntil(() => h.replenisher.status().readyLocked)
	assert.equal(h.opened(), 1)
	assert.equal(h.replenisher.status().state, 'waiting')
	h.replenisher.stop()
})

test('unlock reads are left to the initial hydration; pending facts get one read pass per 60-second cadence', async () => {
	let now = 1_000
	let reads = 0
	const pool = fakePool(10, 1)
	pool.factsPending = () => true
	;(pool as unknown as { rehydratePendingFacts(): Promise<void> }).rehydratePendingFacts = async () => { reads++ }
	const h = harness({ pool, intervalMs: 60_000, now: () => now })
	h.replenisher.start()
	await waitUntil(() => h.replenisher.status().waitReason === 'admin-read')
	assert.equal(reads, 0, 'startup does not race the unlock hydration reads')
	now += 60_000
	h.replenisher.kick('unlock-hydrated')
	await waitUntil(() => reads === 1)
	h.replenisher.kick('grant-terminal')
	await new Promise((resolve) => setTimeout(resolve, 20))
	assert.equal(reads, 1, 'a later event in the same minute cannot start a second hydration pass')
	h.replenisher.stop()
})

test('balance kicks coalesce while grant-terminal wakes the replenisher immediately', async () => {
	const h = harness({ pool: fakePool(2, 0), intervalMs: 60_000 })
	h.replenisher.start()
	await waitUntil(() => h.checkCalls() === 1)
	h.replenisher.kick('balance')
	await new Promise((resolve) => setTimeout(resolve, 20))
	assert.equal(h.checkCalls(), 1, 'ordinary balance events do not defeat the queue cadence')
	h.replenisher.kick('grant-terminal')
	await waitUntil(() => h.checkCalls() === 2)
	h.replenisher.stop()
})

test('a busy pool waits and retries instead of blocking replenishment', async () => {
	const h = harness({
		pool: fakePool(2, 0, new SignerError(ErrorCode.UPSTREAM, 'CL wallet pool is busy; retry')),
		intervalMs: 10,
	})
	h.replenisher.start()
	await waitUntil(() => h.replenisher.status().state === 'waiting')
	assert.equal(h.replenisher.status().waitReason, 'pool-busy')
	assert.equal(h.opened(), 0)
	h.replenisher.stop()
})

test('keeps the cold-start timer alive at target until both listeners recover', async () => {
	const pool = fakePool(10, 10)
	const h = harness({ pool, intervalMs: 20, listenersReady: false })
	h.replenisher.start()
	await waitUntil(() => h.opened() >= 2)
	assert.equal(h.replenisher.status().state, 'waiting')
	assert.equal(h.replenisher.status().waitReason, 'cl-ingress')
	h.setListenersReady(true)
	await waitUntil(() => h.replenisher.status().state === 'ready')
	assert.equal(pool.usableCount(), 10, 'target wallets are not exceeded while retrying listener binds')
	h.replenisher.stop()
})

test('unknown facts do not block ingress when two wallets are already confirmed usable', async () => {
	const pool = fakePool(2, 2, { kind: 'wait', reason: 'facts-pending' })
	pool.factsPending = () => true
	const h = harness({ pool, intervalMs: 10 })
	h.replenisher.start()
	await waitUntil(() => h.replenisher.status().state === 'ready')
	assert.equal(h.opened(), 1)
	h.replenisher.stop()
})

test('fund-pending invokes the gas keeper retry hook', async () => {
	const h = harness({ pool: fakePool(2, 0), intervalMs: 10 })
	h.replenisher.start()
	await waitUntil(() => h.retryCalls() > 0)
	assert.equal(h.replenisher.status().waitReason, 'fund-pending')
	h.replenisher.stop()
})

test('fee cap blocks without advancing and stale replenishment raises its periodic warning', async () => {
	let now = 1_000
	const h = harness({ pool: fakePool(2, 0), now: () => now })
	// Replace the pool's next step with a fee-cap refusal after the first STOP-free pass.
	const cappedPool = h.pool
	cappedPool.advance = new SignerError(ErrorCode.GAS_PRICE_TOO_HIGH, 'fee cap')
	h.replenisher.start()
	await waitUntil(() => h.replenisher.status().waitReason === 'fee-cap')
	now += 10 * 60_000
	h.replenisher.kick()
	await waitUntil(() => h.alerts.some((alert) => alert.code === 'cl-replenish-stale'))
	assert.equal(h.opened(), 0)
	h.replenisher.stop()
})

test('stale warning remains active after ingress opens while the pool is below its replenishment target', async () => {
	let now = 1_000
	const h = harness({ pool: fakePool(10, 2), now: () => now, intervalMs: 5 })
	h.replenisher.start()
	await waitUntil(() => h.replenisher.status().waitReason === 'fund-pending' && h.opened() === 1)
	now += 10 * 60_000
	h.replenisher.kick('fund-settled')
	await waitUntil(() => h.alerts.some((alert) => alert.code === 'cl-replenish-stale'))
	h.replenisher.stop()
})

test('an unavailable pending-grant reconciliation waits without reserving another wallet', async () => {
	const h = harness({ pool: fakePool(2, 0), reconcile: async () => { throw new SignerError(ErrorCode.UPSTREAM, 'uncertain grant') } })
	h.replenisher.start()
	await waitUntil(() => h.replenisher.status().waitReason?.startsWith('reconcile:') === true)
	assert.equal(h.pool.usableCount(), 0)
	h.replenisher.stop()
})

test('out-of-scope grant configuration blocks replenish with a critical alert', async () => {
	const pool = fakePool(2, 0)
	pool.grantScopeValid = () => false
	const h = harness({ pool })
	h.replenisher.start()
	await waitUntil(() => h.replenisher.status().state === 'blocked')
	assert.equal(h.replenisher.status().waitReason, 'authorization-scope')
	assert.equal(h.checkCalls(), 0)
	assert.ok(h.alerts.some((a) => a.level === 'critical' && a.code.includes('authorization-scope')))
	h.replenisher.stop()
})

test('blocked when advance returns at-max-wallets', async () => {
	const h = harness({
		pool: fakePool(2, 0, { kind: 'blocked', reason: 'at-max-wallets' }),
		intervalMs: 15,
	})
	h.replenisher.start()
	await waitUntil(() => h.replenisher.status().state === 'blocked')
	assert.equal(h.replenisher.status().waitReason, 'at-max-wallets')
	assert.equal(h.opened(), 0)
	assert.ok(h.alerts.some((a) => a.level === 'critical' && a.code.includes('at-max-wallets')))
	h.replenisher.stop()
})

test('stop clears timer while not ready', async () => {
	const h = harness({ pool: fakePool(2, 0), stop: true, intervalMs: 50 })
	h.replenisher.start()
	await waitUntil(() => h.replenisher.status().state === 'waiting')
	h.replenisher.stop()
	assert.equal(h.replenisher.status().state, 'checking')
	assert.equal(h.replenisher.status().readyLocked, false)
})
