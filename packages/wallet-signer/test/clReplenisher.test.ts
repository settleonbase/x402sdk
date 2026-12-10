import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ClReplenisher, type ClReplenisherDeps } from '../src/clReplenisher'
import { ErrorCode, SignerError } from '../src/errors'
import type { ClReplenishAdvance, ClSignerPool } from '../src/clSignerPool'

type FakePool = {
	config: { minWallets: number }
	usable: number
	advance: ClReplenishAdvance | (() => Promise<ClReplenishAdvance>) | Error
	usableCount(): number
	advanceReplenish(): Promise<ClReplenishAdvance>
}

function fakePool(minWallets: number, usable: number, advance: FakePool['advance'] = { kind: 'wait', reason: 'fund-pending' }): FakePool {
	const pool: FakePool = {
		config: { minWallets },
		usable,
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
	intervalMs: number
}> = {}) {
	const pool = overrides.pool ?? fakePool(2, 0)
	const audits: string[] = []
	const alerts: Array<{ level: string; code: string }> = []
	let opened = 0
	let checkCalls = 0
	const deps: ClReplenisherDeps = {
		pool: pool as unknown as ClSignerPool,
		checkEnrollment: async () => {
			checkCalls += 1
			if (overrides.stop) throw stopDenied()
		},
		pmLockActive: () => overrides.pmLock === true,
		openClListeners: () => { opened += 1 },
		reconcilePending: overrides.reconcile ?? (async () => undefined),
		audit: (event) => { audits.push(String(event.event)) },
		alert: (level, code) => { alerts.push({ level, code }) },
		intervalMs: overrides.intervalMs ?? 5,
	}
	const replenisher = new ClReplenisher(deps)
	return { replenisher, pool, audits, alerts, opened: () => opened, checkCalls: () => checkCalls }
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

test('ClReplenisher: already at minWallets opens listeners once and locks ready', async () => {
	const h = harness({ pool: fakePool(2, 2) })
	h.replenisher.start()
	await waitUntil(() => h.replenisher.status().readyLocked)
	assert.equal(h.opened(), 1)
	assert.equal(h.replenisher.status().state, 'ready')
	h.replenisher.kick()
	h.replenisher.start()
	assert.equal(h.opened(), 1, 'ready lock prevents a second open')
	h.replenisher.stop()
})

test('ClReplenisher: STOP waits without advancing the pool', async () => {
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

test('ClReplenisher: PM lock waits without calling enrollment', async () => {
	const h = harness({ pool: fakePool(2, 0), pmLock: true, intervalMs: 20 })
	h.replenisher.start()
	await waitUntil(() => h.replenisher.status().state === 'waiting')
	assert.equal(h.replenisher.status().waitReason, 'pm-lock')
	assert.equal(h.checkCalls(), 0)
	assert.equal(h.opened(), 0)
	h.replenisher.stop()
})

test('ClReplenisher: advance to minWallets then enter ready', async () => {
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

test('ClReplenisher: blocked when advance returns at-max-wallets', async () => {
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

test('ClReplenisher: stop clears timer while not ready', async () => {
	const h = harness({ pool: fakePool(2, 0), stop: true, intervalMs: 50 })
	h.replenisher.start()
	await waitUntil(() => h.replenisher.status().state === 'waiting')
	h.replenisher.stop()
	assert.equal(h.replenisher.status().state, 'checking')
	assert.equal(h.replenisher.status().readyLocked, false)
})
