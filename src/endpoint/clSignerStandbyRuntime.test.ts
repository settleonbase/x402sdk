import assert from 'node:assert/strict'
import test from 'node:test'
import type { Fault } from './clSignerStandby.js'
import { ClSubmissionPool, type SubmissionDraft, type SubmissionKey } from './clSubmissionPool.js'
import type { DriverDeps, ReadStep } from './clSignerStandbyDriver.js'
import {
	createSignerStandbyRuntime,
	gatedSignerIo,
	SignerStandbyRefused,
	type RawSend,
} from './clSignerStandbyRuntime.js'

const START_MS = 1_000_000

const STATUS_FAULT: Fault = {
	mode: 'statusProbe',
	target: { lane: 'withdraw', key: null },
	reason: 'signer status unreadable',
}

function baseDeps(overrides: Partial<DriverDeps> = {}): DriverDeps {
	return {
		nowMs: () => START_MS,
		enterStandby: async () => undefined,
		dropUnsent: () => undefined,
		read: async (): Promise<ReadStep> => 'wait',
		post: async () => 'wait',
		permitted: () => true,
		alert: () => undefined,
		probeTimeoutMs: 5_000,
		...overrides,
	}
}

// Lets the queued work and the entry write run to their end.
async function settle(): Promise<void> {
	for (let round = 0; round < 20; round += 1) {
		await new Promise<void>((resolve) => setImmediate(resolve))
	}
}

function draft(lane: 'settlement' | 'withdraw', id: string): SubmissionDraft<string> {
	return { lane, route: 'route-1', rowKeys: [id], data: id, contentFingerprint: `fp-${id}` } as SubmissionDraft<string>
}

test('runtime ticks once per second and stop clears the interval it started', async () => {
	const intervals: Array<{ fn: () => void; ms: number; handle: object }> = []
	const cleared: object[] = []
	let permittedCalls = 0
	const runtime = createSignerStandbyRuntime(
		baseDeps({ permitted: () => {
			permittedCalls += 1
			return true
		} }),
		{
			setIntervalFn: (fn: () => void, ms: number) => {
				const handle = {}
				intervals.push({ fn, ms, handle })
				return handle
			},
			clearIntervalFn: (handle: unknown) => {
				cleared.push(handle as object)
			},
			onSource: () => undefined,
		},
	)
	runtime.start()
	assert.equal(intervals.length, 1)
	assert.equal(intervals[0]!.ms, 1000)
	intervals[0]!.fn()
	await settle()
	assert.equal(permittedCalls, 1, 'one tick evaluates the STOP switch once')
	runtime.stop()
	assert.deepEqual(cleared, [intervals[0]!.handle], 'stop clears the interval it started')
	runtime.start()
	assert.equal(intervals.length, 2, 'a restart begins a new interval')
	runtime.stop()
})

test('runtime registers a fault source that follows the driver state', async () => {
	let source: (() => boolean) | null = null
	const runtime = createSignerStandbyRuntime(baseDeps(), {
		setIntervalFn: () => ({}),
		clearIntervalFn: () => undefined,
		onSource: (next) => {
			source = next
		},
	})
	assert.notEqual(source, null)
	assert.equal(source!(), false)
	await runtime.driver.send({ type: 'fault', fault: STATUS_FAULT })
	await settle()
	assert.equal(source!(), true)
})

test('standby entry writes the positions before the unsent queue is dropped, and a real pool keeps the handed POST', async () => {
	const pool = new ClSubmissionPool<string>()
	pool.enqueue(draft('settlement', 'unknown'), 0)
	pool.enqueue(draft('withdraw', 'unsent'), 0)
	const unknownKey: SubmissionKey = { lane: 'settlement', paymentKey: 'unknown', fingerprint: 'fp-unknown' }
	const unknown = pool.pumpOne(pool.beginRound())!
	pool.bind(unknown, unknownKey)
	pool.markPostLeaving(unknown)
	pool.finish(unknown, 'uncertain', 1)
	const unhanded = pool.pumpOne(pool.beginRound())!
	assert.equal(unhanded.draft?.data, 'unsent')

	const log: string[] = []
	const runtime = createSignerStandbyRuntime(
		baseDeps({
			enterStandby: async (epoch) => {
				log.push(`persist:${epoch}`)
			},
			dropUnsent: () => {
				log.push('drop')
				pool.clearNeverHanded(START_MS)
			},
		}),
		{
			setIntervalFn: () => ({}),
			clearIntervalFn: () => undefined,
			onSource: () => undefined,
		},
	)
	await runtime.driver.send({ type: 'fault', fault: STATUS_FAULT })
	await settle()
	assert.equal(log.length, 2)
	assert.match(log[0]!, /^persist:/)
	assert.equal(log[1], 'drop', 'the queue is dropped only after the positions are written')
	assert.equal(pool.depth(), 1, 'the never-handed work is discarded and the uncertain POST stays owned')
	assert.equal(pool.requestReoffer(unknownKey, 'trusted_missing', 3), true, 'the uncertain POST can still be reoffered under its key')
	runtime.stop()
})

test('gated io refuses a non-probe send in standby before the raw io is reached', async () => {
	let standby = true
	const rawCalls: string[] = []
	let leaves = 0
	const raw: RawSend = async (body, beforePost) => {
		rawCalls.push(body.toString('utf8'))
		beforePost()
		return 'ok'
	}
	const gated = gatedSignerIo(raw, () => standby)
	await assert.rejects(gated.send(Buffer.from('payment'), () => { leaves += 1 }), SignerStandbyRefused)
	assert.deepEqual(rawCalls, [], 'the raw io is never reached in standby')
	assert.equal(leaves, 0, 'a refused send never leaves')
})

test('gated io lets a probe through the exempt port in standby', async () => {
	const standby = true
	const rawCalls: string[] = []
	let leaves = 0
	const raw: RawSend = async (body, beforePost) => {
		rawCalls.push(body.toString('utf8'))
		beforePost()
		return 'ok'
	}
	const gated = gatedSignerIo(raw, () => standby)
	const answer = await gated.probe(Buffer.from('probe'), () => { leaves += 1 })
	assert.equal(answer, 'ok')
	assert.deepEqual(rawCalls, ['probe'], 'the exempt port reaches the raw io in standby')
	assert.equal(leaves, 1)
})

test('gated io resumes non-probe sends once standby ends', async () => {
	let standby = true
	const rawCalls: string[] = []
	const raw: RawSend = async (body, beforePost) => {
		rawCalls.push(body.toString('utf8'))
		beforePost()
		return 'ok'
	}
	const gated = gatedSignerIo(raw, () => standby)
	await assert.rejects(gated.send(Buffer.from('held'), () => undefined), SignerStandbyRefused)
	standby = false
	const answer = await gated.send(Buffer.from('payment'), () => undefined)
	assert.equal(answer, 'ok')
	assert.deepEqual(rawCalls, ['payment'], 'only the send made after standby ends reaches the raw io')
})
