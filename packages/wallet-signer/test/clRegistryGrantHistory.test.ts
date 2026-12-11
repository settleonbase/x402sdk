import assert from 'node:assert/strict'
import { startRealClServiceHarness } from './clRealServiceHarness'
import { test } from 'node:test'

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('registry history ignores external allowlisted and aborted PM grants', {
	skip: process.platform !== 'linux' || typeof process.getuid !== 'function' || typeof process.getgid !== 'function'
		? 'requires the Linux Claim STOP identity and /usr/bin/flock checks' : false,
	timeout: 30_000,
}, async (t) => {
	const external = '0x0000000000000000000000000000000000001111'
	const aborted = '0x0000000000000000000000000000000000002222'
	const h = await startRealClServiceHarness({
		pmGrantAdminTargets: [external],
		pmGrantState: {
			[external]: { status: 'sent', idempotencyKey: 'external-fixture' },
			[aborted]: { status: 'aborted', idempotencyKey: 'aborted-fixture' },
		},
	})
	t.after(() => h.close())
	const end = Date.now() + 8_000
	while (!h.svc.clListenersReady() && Date.now() < end) await wait(10)
	assert.equal(h.svc.clListenersReady(), true)
	const status = h.svc.clReadinessStatus() as { replenish: { waitReason: string | null } }
	assert.notEqual(status.replenish.waitReason, 'registry-rollback-detected')
})
