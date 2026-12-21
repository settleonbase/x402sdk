import assert from 'node:assert/strict'
import { REAL_CL_CLIENT, REAL_CL_ARRAY, REAL_CL_CHAIN, startRealClServiceHarness } from './clRealServiceHarness'
import { test } from 'node:test'

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('V1 gas keeper daily state with migrated-global empty address remains a valid allocation ledger', {
	skip: process.platform !== 'linux' || typeof process.getuid !== 'function' || typeof process.getgid !== 'function'
		? 'requires the Linux Claim STOP identity and /usr/bin/flock checks' : false,
	timeout: 75_000,
}, async (t) => {
	const h = await startRealClServiceHarness({
		gasKeeperState: { day: '2026-12-10', perAddress: {}, global: { '224422': '500000000000000000' } },
	})
	t.after(() => h.close())
	const listenersEnd = Date.now() + 8_000
	while (!h.svc.clListenersReady() && Date.now() < listenersEnd) await wait(10)
	assert.equal(h.svc.clListenersReady(), true)
	const stopped = await h.svc.requestClScopeStop()
	assert.equal(stopped.phase, 'acquired')
	assert.ok(stopped.generation)
	assert.equal((await h.svc.releaseClScopeStop(stopped.generation)).phase, 'open')
	const end = Date.now() + 20_000
	while (h.svc.accounts(REAL_CL_CLIENT, REAL_CL_ARRAY, REAL_CL_CHAIN).length <= 2 && Date.now() < end) await wait(10)
	assert.ok(h.svc.accounts(REAL_CL_CLIENT, REAL_CL_ARRAY, REAL_CL_CHAIN).length > 2)
	assert.equal(h.svc.clListenersReady(), true)
	const reasons = (h.svc.clReadinessStatus() as { reasons: string[] }).reasons
	assert.equal(reasons.some((reason) => reason.startsWith('replenish-blocked:') && /Gas keeper state contains an invalid target address/.test(reason)), false)
})
