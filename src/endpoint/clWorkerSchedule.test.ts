import assert from 'node:assert/strict'
import test from 'node:test'
import {
	canApplyLeaseCompletion,
	createClFlushRunGate,
	finishTimedOutLease,
	flushRerunDelayMs,
	resolveClFlushTickMs,
	resolveClSteadyTickMs,
	resolveClWorkerDelayMs,
	runWithConcurrency,
	selectCursorBatch,
	shouldAdvanceClPass,
	signerFactCanEnableFlush,
} from './clWorkerSchedule.js'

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

test('a flush request received while the first pass is busy schedules one immediate follow-up', async () => {
	const gate = createClFlushRunGate()
	assert.equal(gate.tryStart(), true, 'new work starts the first pass')
	let firstFinished!: () => void
	const firstPass = new Promise<void>((resolve) => { firstFinished = resolve })
	let processed = 1
	assert.equal(gate.tryStart(), false, 'the request during the pass is busy and must be remembered')
	firstFinished()
	await firstPass
	const rerun = gate.finish()
	assert.equal(rerun, true, 'completion must request the queued follow-up')
	assert.equal(gate.tryStart(), true, 'the queued follow-up starts as a new single pass')
	processed += 1
	assert.equal(processed, 2, 'the second item is processed after the first pass')
	assert.equal(gate.finish(), false)
})

test('a busy flush follow-up waits for signer backoff and coalesces multiple requests', () => {
	const gate = createClFlushRunGate()
	assert.equal(gate.tryStart(), true)
	assert.equal(gate.tryStart(), false)
	assert.equal(gate.tryStart(), false)
	assert.equal(gate.finish(), true)
	assert.equal(flushRerunDelayMs(15_000, 14_999), 1)
	assert.equal(flushRerunDelayMs(15_000, 15_000), 0)
})

test('ordinary trusted reads do not immediately request another flush', async () => {
	let flushCalls = 1 // The idle interval already started one pass.
	const start = Date.now()
	while (Date.now() - start < 100) {
		if (signerFactCanEnableFlush('trustedRead')) flushCalls += 1
		await new Promise((resolve) => setTimeout(resolve, 0))
	}
	assert.equal(flushCalls, 1)
	assert.equal(signerFactCanEnableFlush('accepted'), true)
	assert.equal(signerFactCanEnableFlush('parentCommitted'), true)
})

test('open intent recovery cursor selects fixed pages and caps 200 concurrent proof reads at eight', async () => {
	const values = Array.from({ length: 200 }, (_, i) => i)
	const first = selectCursorBatch(values, 0, 32)
	const second = selectCursorBatch(values, first.nextCursor, 32)
	assert.deepEqual(first.items, values.slice(0, 32))
	assert.deepEqual(second.items, values.slice(32, 64))
	let active = 0
	let peak = 0
	await runWithConcurrency(values, 8, async () => {
		active += 1
		peak = Math.max(peak, active)
		await new Promise((resolve) => setImmediate(resolve))
		active -= 1
	})
	assert.equal(peak, 8)
})

test('worker failure stops claiming and waits for every active worker before rejecting', async () => {
	const values = Array.from({ length: 200 }, (_, i) => i)
	let active = 0
	let peak = 0
	let started = 0
	let activeAtReject = -1
	await assert.rejects(runWithConcurrency(values, 8, async (value) => {
		started += 1
		active += 1
		peak = Math.max(peak, active)
		await new Promise((resolve) => setTimeout(resolve, value === 0 ? 0 : 10))
		active -= 1
		if (value === 0) throw new Error('first worker failed')
	}).catch((error) => {
		activeAtReject = active
		throw error
	}), /first worker failed/)
	assert.equal(activeAtReject, 0)
	assert.equal(active, 0)
	assert.equal(started, 8, 'no work is claimed after the first failure')
	assert.ok(peak <= 8)
})

test('single-flight stays held until a slow worker settles after a sibling fails', async () => {
	let active = 0
	let inFlight = false
	let releaseSlow!: () => void
	const slow = new Promise<void>((resolve) => { releaseSlow = resolve })
	const run = (items: readonly number[]) => {
		inFlight = true
	return runWithConcurrency(items, 8, async (value) => {
			active += 1
			try {
				if (value === 0) throw new Error('fast failure')
				await slow
			} finally {
				active -= 1
			}
		}).finally(() => { inFlight = false })
	}
	const first = run(Array.from({ length: 8 }, (_, i) => i))
	await new Promise((resolve) => setImmediate(resolve))
	assert.equal(active, 7)
	assert.equal(inFlight, true)
	releaseSlow()
	await assert.rejects(first, /fast failure/)
	assert.equal(active, 0)
	assert.equal(inFlight, false)
})

test('a next recovery round cannot overlap workers left behind by the failed round', async () => {
	let active = 0
	let peak = 0
	let releaseOld!: () => void
	const old = new Promise<void>((resolve) => { releaseOld = resolve })
	const work = async (value: number, wait: Promise<void>, failFirst = false) => {
		active += 1
		peak = Math.max(peak, active)
		try {
			if (failFirst && value === 0) throw new Error('round failed')
			await wait
		} finally {
			active -= 1
		}
	}
	const first = runWithConcurrency(Array.from({ length: 200 }, (_, i) => i), 8, (value) => work(value, old, true))
	await new Promise((resolve) => setImmediate(resolve))
	assert.equal(active, 7, 'slow workers remain part of the first round')
	releaseOld()
	await assert.rejects(first, /round failed/)
	await runWithConcurrency(Array.from({ length: 200 }, (_, i) => i), 8, (value) => work(value, Promise.resolve()))
	assert.equal(active, 0)
	assert.ok(peak <= 8, `combined overlapping rounds reached ${peak}`)
})

test('timed out lease release uses the pre-POST outcome and always invalidates pump ownership', () => {
	let outcome: string | undefined
	let invalidated = false
	assert.doesNotThrow(() => finishTimedOutLease((value) => { outcome = value; throw new Error('finish failed') }, false, () => { invalidated = true }))
	assert.equal(outcome, 'failed_before_post')
	assert.equal(invalidated, true)
	finishTimedOutLease((value) => { outcome = value }, true, () => { invalidated = true })
	assert.equal(outcome, 'uncertain')
})

test('timed out old leases cannot apply terminal cleanup into a replacement generation', () => {
	assert.equal(canApplyLeaseCompletion(true, true), false)
	assert.equal(canApplyLeaseCompletion(false, false), false)
	assert.equal(canApplyLeaseCompletion(false, true), true)
})
