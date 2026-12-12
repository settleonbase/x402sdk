import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveClFlushTickMs, resolveClSteadyTickMs, resolveClWorkerDelayMs, shouldAdvanceClPass } from './clWorkerSchedule.js'

test('fast flush scheduling leaves scan and idle cadence at the previous default', () => {
	assert.equal(resolveClWorkerDelayMs('flush', true, undefined), 1_000)
	assert.equal(resolveClWorkerDelayMs('flush', false, undefined), 60_000)
	assert.equal(resolveClWorkerDelayMs('historical', true, undefined), 60_000)
	assert.equal(resolveClWorkerDelayMs('realtime', true, '1000'), 60_000)
})

test('configured steady cadence and flush cap retain their prior bounds', () => {
	assert.equal(resolveClSteadyTickMs('20000'), 20_000)
	assert.equal(resolveClFlushTickMs('20000'), 20_000)
	assert.equal(resolveClFlushTickMs('90000'), 60_000)
	assert.equal(resolveClSteadyTickMs('1000'), 60_000)
})

test('pass-based retry windows do not advance before the steady cadence is due', () => {
	assert.equal(shouldAdvanceClPass(1_000, 60_000), false)
	assert.equal(shouldAdvanceClPass(60_000, 60_000), true)
	assert.equal(shouldAdvanceClPass(0, 0), true)
})
