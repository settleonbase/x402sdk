import assert from 'node:assert/strict'
import { startRealClServiceHarness } from './clRealServiceHarness'
import { test } from 'node:test'

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('V1 gas keeper state rejects a real invalid allocation address', {
	skip: process.platform !== 'linux' || typeof process.getuid !== 'function' || typeof process.getgid !== 'function'
		? 'requires the Linux Claim STOP identity and /usr/bin/flock checks' : false,
	timeout: 30_000,
}, async (t) => {
	const h = await startRealClServiceHarness({
		gasKeeperState: { day: '2026-12-10', perAddress: { '224422:not-an-address': '1' }, global: {} },
	})
	t.after(() => h.close())
	const listenersEnd = Date.now() + 8_000
	while (!h.svc.clListenersReady() && Date.now() < listenersEnd) await wait(10)
	assert.equal(h.svc.clListenersReady(), true)
	const stopped = await h.svc.requestClScopeStop()
	assert.equal(stopped.phase, 'acquired')
	assert.ok(stopped.generation)
	assert.equal((await h.svc.releaseClScopeStop(stopped.generation)).phase, 'open')
	// The payment ingress is open here, so readiness reasons do not list the replenish block. The replenisher's own state is the evidence:
	// it is blocked on the invalid target address, and the same reason is raised as its critical replenish-blocked alert.
	const replenisher = () => (h.svc as unknown as { clReplenisher?: { status(): { state: string; waitReason: string | null } } }).clReplenisher
	const end = Date.now() + 12_000
	let status = replenisher()?.status()
	while (!(status?.state === 'blocked' && /invalid target address/.test(status.waitReason ?? '')) && Date.now() < end) {
		await wait(10)
		status = replenisher()?.status()
	}
	assert.equal(status?.state, 'blocked', 'the wallet replenish is blocked by the invalid allocation address')
	assert.match(status?.waitReason ?? '', /invalid target address/, 'the block names the invalid target address, not a generic no-fill')
})
