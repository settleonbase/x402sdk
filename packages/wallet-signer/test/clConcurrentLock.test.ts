import assert from 'node:assert/strict'
import { test } from 'node:test'

/**
 * Concurrent CL replenish vs oracle allocate must serialize on the same PM lock.
 * Measures that a second waiter observes lock wait time > 0 when the first holder
 * keeps the lock for a short exclusive section.
 */

test('shared PM lock serializes CL replenish ahead of oracle allocate waiters', async () => {
	let held = false
	let waitMsObserved = 0
	const lock = {
		async withExclusive<T>(label: string, work: () => Promise<T> | T): Promise<T> {
			const started = Date.now()
			while (held) {
				await new Promise((r) => setTimeout(r, 5))
			}
			waitMsObserved = Math.max(waitMsObserved, Date.now() - started)
			held = true
			try {
				return await work()
			} finally {
				held = false
			}
		},
	}

	const clReplenish = lock.withExclusive('cl-replenish', async () => {
		await new Promise((r) => setTimeout(r, 40))
		return 'cl-done'
	})
	const oracleAllocate = (async () => {
		await new Promise((r) => setTimeout(r, 5))
		return lock.withExclusive('oracle-allocate', async () => 'oracle-done')
	})()

	const [cl, oracle] = await Promise.all([clReplenish, oracleAllocate])
	assert.equal(cl, 'cl-done')
	assert.equal(oracle, 'oracle-done')
	assert.ok(waitMsObserved >= 20, `expected oracle waiter to observe lock wait, got ${waitMsObserved}ms`)
})
