import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { CL_JOB_VERSION } from '../src/clAdmission'
import { REAL_CL_CLIENT, REAL_CL_ARRAY, REAL_CL_CHAIN, startRealClServiceHarness } from './clRealServiceHarness'
import { test } from 'node:test'

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('registry rollback refuses a new payment after the pool reaches its minimum wallet count', {
	skip: process.platform !== 'linux' || typeof process.getuid !== 'function' || typeof process.getgid !== 'function'
		? 'requires the Linux Claim STOP identity and /usr/bin/flock checks' : false,
	timeout: 90_000,
}, async (t) => {
	const h = await startRealClServiceHarness()
	t.after(() => h.close())
	const listenersEnd = Date.now() + 8_000
	while (!h.svc.clListenersReady() && Date.now() < listenersEnd) await wait(10)
	assert.equal(h.svc.clListenersReady(), true)
	const stopped = await h.svc.requestClScopeStop()
	assert.equal(stopped.phase, 'acquired')
	assert.ok(stopped.generation)
	assert.equal((await h.svc.releaseClScopeStop(stopped.generation)).phase, 'open')
	const end = Date.now() + 75_000
	while ((!h.svc.clListenersReady() || h.svc.accounts(REAL_CL_CLIENT, REAL_CL_ARRAY, REAL_CL_CHAIN).length < 10) && Date.now() < end) await wait(10)
	assert.equal(h.svc.accounts(REAL_CL_CLIENT, REAL_CL_ARRAY, REAL_CL_CHAIN).length, 10)
	const rogue = '0x0000000000000000000000000000000000003333'
	writeFileSync(`${h.dir}/pm-grant-admin.json`, JSON.stringify({
		[rogue]: { status: 'sent', idempotencyKey: 'rollback-fixture' },
	}))
	await assert.rejects(
		h.svc.acceptClPayment(REAL_CL_CLIENT, { admissionVersion: CL_JOB_VERSION } as never, null),
		/registry-rollback-detected/,
	)
})
