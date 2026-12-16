import assert from 'node:assert/strict'
import test from 'node:test'
import {
	ClSubmissionPool,
	gasState,
	noteGasSignal,
	type SubmissionDraft,
	type SubmissionKey,
	type SubmissionLane
	} from './clSubmissionPool.js'
import { planFlushOrder, type DualCursorState, type PendingEntryJson } from './vdrDualCursor'

function draft(lane: SubmissionLane, id: string, rowKeys = [id]): SubmissionDraft<string> {
	return { lane, route: 'route-1', rowKeys, data: id, contentFingerprint: `fp-${id}` } as SubmissionDraft<string>
}

function key(lane: SubmissionLane, id: string, fingerprint = `fp-${id}`): SubmissionKey {
	return { lane, paymentKey: id, fingerprint }
}

function enqueue(pool: ClSubmissionPool<string>, lane: SubmissionLane, id: string, rowKeys = [id]): number {
	const slot = pool.enqueue(draft(lane, id, rowKeys), 0)
	assert.notEqual(slot, null)
	return slot!
}

function enqueueProjectedWithOrigins<T>(
	pool: ClSubmissionPool<T>,
	drafts: readonly SubmissionDraft<T>[],
	nowMs: number,
	originals: readonly SubmissionDraft<T>[]
): readonly number[] | null {
	const enqueueProjected = (pool as unknown as {
		enqueueProjected: (drafts: readonly SubmissionDraft<T>[], nowMs: number, originals?: readonly SubmissionDraft<T>[]) => readonly number[] | null
	}).enqueueProjected
	return enqueueProjected.call(pool, drafts, nowMs, originals)
}

function outstanding(pool: ClSubmissionPool<string>, lane: SubmissionLane, id: string, nowMs = 0): SubmissionKey {
	const k = key(lane, id)
	pool.trackOutstanding(k, nowMs)
	return k
}

test('mixed lanes post in one FIFO without waiting for finality', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'W1')
	enqueue(pool, 'settlement', 'S1')
	enqueue(pool, 'withdraw', 'W2')

	const firstRound = pool.beginRound()
	const first = pool.pumpOne(firstRound)!
	assert.equal(first.draft?.data, 'W1')
	pool.bind(first, key('withdraw', 'W1'))
	pool.markPostLeaving(first)
	assert.equal(pool.pumpOne(pool.beginRound()), null, 'a second lease cannot overlap a live POST')
	pool.finish(first, 'accepted', 1)

	const second = pool.pumpOne(firstRound)!
	assert.equal(second.draft?.data, 'S1', 'the other lane follows the original pool order')
	pool.bind(second, key('settlement', 'S1'))
	pool.markPostLeaving(second)
	pool.finish(second, 'accepted', 2)
	const third = pool.pumpOne(firstRound)!
	assert.equal(third.draft?.data, 'W2')
	pool.bind(third, key('withdraw', 'W2'))
	pool.markPostLeaving(third)
	pool.finish(third, 'accepted', 3)
	assert.equal(pool.depth(), 3, 'accepted offers remain held until terminal evidence is committed')
	assert.equal(pool.observeTerminal(key('withdraw', 'W1'), 4), true)
	assert.equal(pool.depth(), 2)
})

test('one fixed round hands out multiple batches in FIFO order and never overlaps POSTs', () => {
	const pool = new ClSubmissionPool<string>()
	for (const id of ['S1', 'S2', 'S3', 'S4']) enqueue(pool, 'settlement', id)
	const round = pool.beginRound()
	for (const id of ['S1', 'S2', 'S3', 'S4']) {
		const lease = pool.pumpOne(round)!
		assert.equal(lease.draft?.data, id)
		pool.bind(lease, key('settlement', id))
		pool.markPostLeaving(lease)
		assert.equal(pool.pumpOne(round), null, 'the next batch waits for the prior POST result')
		pool.finish(lease, 'accepted', Date.now())
	}
	assert.equal(pool.pumpOne(round), null, 'the fixed round has handed out every queued batch')
})

test('four-batch flush planning expands the default two realtime plus one historical plan', () => {
	const pending = (scanLine: 'realtime' | 'historical', prefix: string): PendingEntryJson[] =>
		[0, 1, 2, 3].map((n) => ({
			guardianId: String(n), amount: '1', eventKey: `${prefix}-${n}`, blockNumber: n + 1, withdrawalIndex: n, scanLine,
		}))
	const state = {
		version: 3, boundaryH: null, historicalCursor: 0, realtimeCursor: 0,
		pending: [...pending('realtime', 'r'), ...pending('historical', 'h')], settleIntents: [],
		metrics: {
			realtimeLatencyMsSamples: [], historicalBlocksScannedTotal: 0, realtimeBlocksScannedTotal: 0,
			historicalPendingFlushed: 0, realtimePendingFlushed: 0, lastHistoryCursor: 0, lastRealtimeCursor: 0,
			updatedAt: new Date(0).toISOString(),
		}, updatedAt: new Date(0).toISOString(),
	} satisfies DualCursorState
	const plan = planFlushOrder(state, { maxEntriesPerTx: 1, realtimeQuota: 2, historicalFloor: 1, minBatches: 4 })
	assert.equal(plan.batches.length, 4)
	assert.equal(plan.realtimeBatchCount + plan.historicalBatchCount, 4)
})

test('timeout and ordinary missing cannot retry; explicit terminal authorization is scoped to the original key', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'settlement', 'batch-a')
	const batchKey = key('settlement', 'batch-a')
	const first = pool.pumpOne(pool.beginRound())!
	pool.bind(first, batchKey)
	pool.markPostLeaving(first)
	pool.finish(first, 'uncertain', 1)
	assert.equal(pool.requestReoffer(key('settlement', 'different-key'), 'terminal_retry_allowed', 2), false)
	assert.equal(pool.requestReoffer(batchKey, 'trusted_missing', 2), false)
	assert.equal(pool.pumpOne(pool.beginRound()), null)
	assert.equal(pool.depth(), 1)
	assert.equal(pool.requestReoffer(batchKey, 'terminal_retry_allowed', 2), true)
	const retry = pool.pumpOne(pool.beginRound())!
	assert.equal(retry.draft?.data, 'batch-a')
	assert.deepEqual(retry.key, batchKey)
	pool.markPostLeaving(retry)
	pool.finish(retry, 'accepted', 3)
	assert.equal(pool.observeTerminal(batchKey, 4), true)
})

test('pool counts offers rather than source rows', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'settlement', 'multi', ['row-a', 'row-b', 'row-c'])
	assert.equal(pool.depth(), 1)
	const lease = pool.pumpOne(pool.beginRound())!
	const paymentKey = key('settlement', 'multi')
	pool.bind(lease, paymentKey)
	assert.equal(pool.depth(), 1, 'binding does not create a second offer')
	pool.markPostLeaving(lease)
	pool.finish(lease, 'uncertain', 1)
	assert.equal(pool.depth(), 1, 'ACK uncertainty still owns the original offer')
	assert.equal(pool.requestReoffer(paymentKey, 'terminal_retry_allowed', 2), true)
	assert.equal(pool.depth(), 1, 'an authorized same-key retry reuses the original offer')
	const retry = pool.pumpOne(pool.beginRound())!
	assert.equal(retry.draft?.data, 'multi')
	assert.deepEqual(retry.key, paymentKey)
	pool.markPostLeaving(retry)
	pool.finish(retry, 'accepted', 3)
	assert.equal(pool.depth(), 1, 'a later partial or accepted result does not close the offer')
	assert.equal(pool.observeTerminal(paymentKey, 4), true)
	assert.equal(pool.depth(), 0, 'only committed terminal evidence removes the offer')
})

test('five hundred stays open', () => {
	const pool = new ClSubmissionPool<string>()
	for (let i = 0; i < 500; i++) enqueue(pool, 'withdraw', `w-${i}`)
	assert.equal(pool.depth(), 500)
	assert.equal(pool.pauseState().paused, false)
})

test('five hundred and one pauses', () => {
	const pool = new ClSubmissionPool<string>()
	for (let i = 0; i < 501; i++) enqueue(pool, 'withdraw', `w-${i}`)
	assert.equal(pool.depth(), 501)
	assert.equal(pool.pauseState().paused, true)
	assert.deepEqual(pool.takeNotices(), ['paused'])
})

test('four hundred stays paused', () => {
	const pool = new ClSubmissionPool<string>()
	const keys: SubmissionKey[] = []
	for (let i = 0; i < 501; i++) {
		enqueue(pool, 'settlement', `k-${i}`)
		keys.push(key('settlement', `k-${i}`))
	}
	assert.equal(pool.pauseState().paused, true, 'the 501 row-carrying offers have paused intake before any reduction')
	const round = pool.beginRound()
	for (const k of keys.slice(0, 101)) {
		const lease = pool.pumpOne(round)!
		pool.bind(lease, k)
		pool.markPostLeaving(lease)
		pool.finish(lease, 'accepted', 1)
	}
	for (const k of keys.slice(0, 101)) assert.equal(pool.observeTerminal(k, 1), true)
	assert.equal(pool.depth(), 400)
	assert.equal(pool.pauseState().paused, true)
})

test('three hundred and ninety nine resumes', () => {
	const pool = new ClSubmissionPool<string>()
	const keys: SubmissionKey[] = []
	for (let i = 0; i < 501; i++) {
		enqueue(pool, 'settlement', `k-${i}`)
		keys.push(key('settlement', `k-${i}`))
	}
	assert.equal(pool.pauseState().paused, true, 'the 501 row-carrying offers are paused before the reduction, so the recovery below is real')
	const round = pool.beginRound()
	for (const k of keys.slice(0, 102)) {
		const lease = pool.pumpOne(round)!
		pool.bind(lease, k)
		pool.markPostLeaving(lease)
		pool.finish(lease, 'accepted', 1)
	}
	for (const k of keys.slice(0, 102)) assert.equal(pool.observeTerminal(k, 1), true)
	assert.equal(pool.depth(), 399)
	assert.equal(pool.pauseState().paused, false)
})

test('queue pause alerts at entry ten minutes and recovery', () => {
	const pool = new ClSubmissionPool<string>()
	const keys: SubmissionKey[] = []
	for (let i = 0; i < 501; i++) {
		enqueue(pool, 'settlement', `k-${i}`)
		keys.push(key('settlement', `k-${i}`))
	}
	assert.deepEqual(pool.takeNotices(), ['paused'])
	pool.tick(599_999)
	assert.deepEqual(pool.takeNotices(), [])
	pool.tick(600_000)
	assert.deepEqual(pool.takeNotices(), ['still_paused'])
	pool.tick(600_001)
	assert.deepEqual(pool.takeNotices(), [])
	pool.tick(1_200_000)
	assert.deepEqual(pool.takeNotices(), ['still_paused'])
	const round = pool.beginRound()
	for (const k of keys.slice(0, 102)) {
		const lease = pool.pumpOne(round)!
		pool.bind(lease, k)
		pool.markPostLeaving(lease)
		pool.finish(lease, 'accepted', 1_200_001)
	}
	for (const k of keys.slice(0, 102)) assert.equal(pool.observeTerminal(k, 1_200_001), true)
	assert.deepEqual(pool.takeNotices(), ['resumed'])
})

test('persistent price error prepares a fixed tail without permitting a POST', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'settlement', 'price-head')
	enqueue(pool, 'withdraw', 'tail')
	const round = pool.beginRound()
	enqueue(pool, 'settlement', 'late-arrival')
	const first = pool.pumpOne(round)!
	assert.equal(first.draft?.data, 'price-head')
	pool.finish(first, 'yield_head', 1)
	const tail = pool.pumpOne(round)!
	assert.equal(tail.draft?.data, 'tail', 'only the fixed tail is prepared')
	assert.equal((tail as unknown as { postable?: boolean }).postable, false, 'a price-yield tail lease is preparation-only')
	assert.throws(() => pool.bind(tail, key('withdraw', 'tail')), /POOL_PREPARATION_ONLY/)
	assert.throws(() => pool.markPostLeaving(tail), /POOL_STALE_LEASE/, 'a preparation-only tail cannot cross the actual POST fence')
	pool.finish(tail, 'prepared' as never, 2)
	assert.deepEqual(pool.snapshotUnbound().entries.map((entry) => entry.draft.data), ['tail', 'late-arrival'], 'the yielded head remains owned but cannot join a tail projection')
	assert.equal(pool.pumpOne(round), null, 'new arrivals are outside the fixed round and tail snapshot')
	const nextRound = pool.beginRound()
	assert.equal(pool.pumpOne(nextRound)?.draft?.data, 'price-head', 'the original head remains first next round')
})

test('busy and a price refusal preserve their original queue ownership', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'settlement', 'price-head')
	enqueue(pool, 'withdraw', 'tail')
	enqueue(pool, 'withdraw', 'third')
	const firstRound = pool.beginRound()
	const first = pool.pumpOne(firstRound)!
	const originalKey = key('settlement', 'price-head')
	pool.bind(first, originalKey)
	pool.finish(first, 'busy', 1)
	const yieldedTail = pool.pumpOne(firstRound)!
	assert.equal(yieldedTail.draft?.data, 'tail', 'busy lets the fixed round continue without retrying its head')
	pool.bind(yieldedTail, key('withdraw', 'tail'))
	pool.markPostLeaving(yieldedTail)
	pool.finish(yieldedTail, 'accepted', 2)
	const third = pool.pumpOne(firstRound)!
	assert.equal(third.draft?.data, 'third')
	pool.bind(third, key('withdraw', 'third'))
	pool.markPostLeaving(third)
	pool.finish(third, 'accepted', 3)
	assert.equal(pool.pumpOne(firstRound), null, 'the busy head is not attempted twice in one round')
	const nextRound = pool.beginRound()
	const refused = pool.pumpOne(nextRound)!
	assert.equal(refused.draft?.data, 'price-head')
	pool.bind(refused, originalKey)
	pool.markPostLeaving(refused)
	pool.finish(refused, 'price_wait', 4)
	enqueue(pool, 'withdraw', 'after-price-wait')
	const later = pool.pumpOne(pool.beginRound())!
	assert.equal(later.draft?.data, 'after-price-wait', 'a passive price wait does not block a later draft')
	pool.bind(later, key('withdraw', 'after-price-wait'))
	pool.markPostLeaving(later)
	pool.finish(later, 'accepted', 5)
	assert.equal(pool.requestReoffer(originalKey, 'unsigned_price_reply', 6), true)
	const resumed = pool.pumpOne(pool.beginRound())!
	assert.equal(resumed.draft?.data, 'price-head')
	assert.deepEqual(resumed.key, originalKey)
})

test('a busy answer after the POST has left concludes nothing and keeps the head in its place', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'settlement', 'posted-head')
	enqueue(pool, 'withdraw', 'tail')
	const round = pool.beginRound()
	const head = pool.pumpOne(round)!
	const headKey = key('settlement', 'posted-head')
	pool.bind(head, headKey)
	pool.markPostLeaving(head)
	pool.finish(head, 'busy', 1)
	assert.equal(pool.depth(), 2, 'a busy answer concludes no offer')
	const tail = pool.pumpOne(round)!
	assert.equal(tail.draft?.data, 'tail', 'the same round does not retry the busy head')
	pool.bind(tail, key('withdraw', 'tail'))
	pool.markPostLeaving(tail)
	pool.finish(tail, 'accepted', 2)
	assert.equal(pool.pumpOne(round), null, 'the busy head is not attempted twice in one round')
	const next = pool.pumpOne(pool.beginRound())!
	assert.equal(next.draft?.data, 'posted-head', 'the busy head keeps its original place')
	assert.deepEqual(next.key, headKey, 'the busy head keeps its original key')
})

test('probe and ordinary offers share one exclusive lease', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'ordinary')
	const probe = pool.tryProbe(key('settlement', 'probe'))!
	assert.equal(probe.probe, true)
	assert.equal(pool.pumpOne(pool.beginRound()), null)
	pool.finish(probe, 'probe_complete' as never, 1)
	assert.equal(pool.depth(), 1, 'a probe does not create or release an ordinary offer')
	const ordinary = pool.pumpOne(pool.beginRound())!
	pool.bind(ordinary, key('withdraw', 'ordinary'))
	pool.markPostLeaving(ordinary)
	assert.equal(ordinary.draft?.data, 'ordinary')
	pool.finish(ordinary, 'accepted', 2)
})

test('an ordinary post blocks a probe', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'ordinary-blocker')
	const ordinary = pool.pumpOne(pool.beginRound())!
	assert.equal(pool.tryProbe(key('settlement', 'blocked-probe')), null, 'a probe cannot overlap an active ordinary lease')
	pool.bind(ordinary, key('withdraw', 'ordinary-blocker'))
	assert.equal(pool.tryProbe(key('settlement', 'blocked-probe')), null, 'a bound ordinary lease still blocks a probe')
	pool.markPostLeaving(ordinary)
	assert.equal(pool.tryProbe(key('settlement', 'blocked-probe')), null, 'a probe cannot take the lease while the POST is posting')
	pool.finish(ordinary, 'accepted', 1)
	assert.equal(pool.depth(), 1, 'the accepted POST stays held until its terminal evidence')
})

test('duplicate source ownership is refused across lanes', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'first', ['same-source'])
	assert.equal(pool.enqueue(draft('settlement', 'second', ['same-source']), 1), null)
	assert.equal(pool.depth(), 1)
})

test('gas exit restores the remaining original order', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'already-handed')
	enqueue(pool, 'withdraw', 'remaining-b')
	enqueue(pool, 'withdraw', 'remaining-c')
	const handed = pool.pumpOne(pool.beginRound())!
	pool.bind(handed, key('withdraw', 'already-handed'))
	pool.markPostLeaving(handed)
	pool.finish(handed, 'accepted', 1)
	const snapshot = pool.snapshotUnbound()
	assert.deepEqual(snapshot.entries.map((entry) => entry.draft.data), ['remaining-b', 'remaining-c'])
	const plan = snapshot.entries.map((entry) => entry.draft)
	assert.equal(pool.replaceUnbound(snapshot, plan, 2), true)
	assert.deepEqual(pool.snapshotUnbound().entries.map((entry) => entry.draft.data), ['remaining-b', 'remaining-c'])
	assert.equal(pool.depth(), 3, 'the handed offer remains owned and is not split back into the queue')
})

test('pressure uses the projected offer count', () => {
	const pool = new ClSubmissionPool<string>()
	const tracked: SubmissionKey[] = []
	for (let i = 0; i < 101; i++) tracked.push(outstanding(pool, 'settlement', `tracked-${i}`))
	for (let i = 0; i < 399; i++) enqueue(pool, 'withdraw', `row-${i}`)
	const extraId = pool.enqueue(draft('withdraw', 'two-rows', ['row-399-a', 'row-399-b']), 0)
	assert.notEqual(extraId, null)
	assert.equal(pool.depth(), 501)
	assert.equal(pool.pauseState().paused, false, 'key-only history slots are not counted, so 400 row-carrying slots do not pause')
	for (const k of tracked) assert.equal(pool.observeTerminal(k, 1), true)
	assert.equal(pool.depth(), 400)
	assert.equal(pool.pauseState().paused, false, 'with no key-only slots left, 400 row-carrying slots do not pause')

	for (let i = 400; i < 500; i++) enqueue(pool, 'withdraw', `row-${i}`)
	assert.equal(pool.depth(), 500)
	assert.equal(pool.pauseState().paused, false, '500 row-carrying slots do not pause')
	enqueue(pool, 'withdraw', 'row-500')
	assert.equal(pool.depth(), 501)
	assert.equal(pool.pauseState().paused, true, '501 row-carrying slots pause intake')

	const snapshot = pool.snapshotUnbound()
	const entries = snapshot.entries
	assert.equal(entries.length, 501)
	const plan: SubmissionDraft<string>[] = []
	for (let i = 0; i < 202; i += 2) {
		plan.push({ lane: 'withdraw', route: 'route-1', rowKeys: [...entries[i]!.draft.rowKeys, ...entries[i + 1]!.draft.rowKeys], data: `projected-pair-${i}` })
	}
	for (const entry of entries.slice(202)) plan.push(entry.draft)
	assert.equal(plan.length, 400)
	assert.equal(pool.replaceUnbound(snapshot, plan, 2), true)
	assert.equal(pool.depth(), 400)
	assert.equal(pool.pauseState().paused, true, 'the projected 400 offers stay paused: resuming needs a count below 400')

	const second = pool.snapshotUnbound()
	const plan2: SubmissionDraft<string>[] = [{
		lane: 'withdraw', route: 'route-1', rowKeys: [...second.entries[0]!.draft.rowKeys, ...second.entries[1]!.draft.rowKeys], data: 'projected-pair-final'
	}]
	for (const entry of second.entries.slice(2)) plan2.push(entry.draft)
	assert.equal(plan2.length, 399)
	assert.equal(pool.replaceUnbound(second, plan2, 2), true)
	assert.equal(pool.depth(), 399)
	assert.equal(pool.pauseState().paused, false, 'the atomic plan is evaluated at its projected offer count')
	assert.deepEqual(pool.takeNotices(), ['paused', 'resumed'])
})

test('a stale unbound snapshot cannot replace new ownership', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'before')
	const snapshot = pool.snapshotUnbound()
	enqueue(pool, 'settlement', 'after')
	assert.equal(pool.replaceUnbound(snapshot, snapshot.entries.map((entry) => entry.draft), 1), false)
	assert.equal(pool.depth(), 2)
})

test('key-only outstanding ownership never becomes an undefined payload offer', () => {
	const pool = new ClSubmissionPool<string>()
	const paymentKey = outstanding(pool, 'settlement', 'key-only')
	assert.equal(pool.depth(), 1)
	assert.equal(pool.requestReoffer(paymentKey, 'terminal_retry_allowed', 1), false)
	assert.equal(pool.pumpOne(pool.beginRound()), null)
	assert.equal(pool.depth(), 1, 'the observed key remains held until terminal proof')
	assert.equal(pool.observeTerminal(paymentKey, 2), true)
	assert.equal(pool.depth(), 0)
})

test('shared gas state changes only on valid explicit signals', () => {
	const before = gasState()
	const activeRevision = before.revision + 1
	assert.equal(noteGasSignal({ active: true, since: 123, revision: activeRevision }), true)
	assert.deepEqual(gasState(), { active: true, since: 123, revision: activeRevision })
	for (const since of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
		assert.equal(noteGasSignal({ active: true, since, revision: activeRevision + 1 }), false, `invalid active since ${since} is rejected`)
		assert.deepEqual(gasState(), { active: true, since: 123, revision: activeRevision }, 'invalid active signals leave the prior state unchanged')
	}
	assert.equal(noteGasSignal({ active: false, since: 0, revision: activeRevision + 1 } as never), false, 'inactive signals require a null timestamp')
	assert.deepEqual(gasState(), { active: true, since: 123, revision: activeRevision })
	assert.equal(noteGasSignal(undefined), false)
	assert.deepEqual(gasState(), { active: true, since: 123, revision: activeRevision }, 'a missing signal is not an inactive signal')
	assert.equal(noteGasSignal({ active: false, since: null, revision: activeRevision - 1 }), false, 'an older observation cannot overwrite newer state')
	assert.equal(noteGasSignal({ active: false, since: null, revision: activeRevision + 1 }), true)
	assert.deepEqual(gasState(), { active: false, since: null, revision: activeRevision + 1 })
})

test('an empty pool and a single offer have exact depth and lifecycle', () => {
	const empty = new ClSubmissionPool<string>()
	assert.equal(empty.depth(), 0)
	assert.equal(empty.pumpOne(empty.beginRound()), null)
	assert.equal(empty.clearNeverHanded(1), undefined)
	assert.equal(empty.depth(), 0)

	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'single')
	assert.equal(pool.depth(), 1)
	const lease = pool.pumpOne(pool.beginRound())!
	assert.equal(lease.draft?.data, 'single')
	pool.bind(lease, key('withdraw', 'single'))
	pool.markPostLeaving(lease)
	pool.finish(lease, 'accepted', 1)
	assert.equal(pool.depth(), 1)
	assert.equal(pool.observeTerminal(key('withdraw', 'single'), 2), true)
	assert.equal(pool.depth(), 0)
})

test('an unbound offer cannot leave or complete as accepted', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'unbound')
	const lease = pool.pumpOne(pool.beginRound())!
	assert.throws(() => pool.markPostLeaving(lease), /POOL_UNBOUND_POST/)
	assert.throws(() => pool.finish(lease, 'accepted', 1), /POOL_NOT_HANDED/)
	assert.equal(pool.depth(), 1, 'rejected completion leaves the offer and lease intact')
	pool.bind(lease, key('withdraw', 'unbound'))
	pool.markPostLeaving(lease)
	pool.finish(lease, 'accepted', 2)
	assert.equal(pool.depth(), 1)
})

test('transport deadline frees the lease but retains ownership', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'settlement', 'deadline')
	const lease = pool.pumpOne(pool.beginRound())!
	const paymentKey = key('settlement', 'deadline')
	pool.bind(lease, paymentKey)
	pool.markPostLeaving(lease)
	pool.finish(lease, 'transport_timeout', 1)
	assert.equal(pool.depth(), 1, 'a physical timeout is not terminal evidence')
	assert.equal(pool.pumpOne(pool.beginRound()), null, 'the old unknown obligation is not ordinary ready work')
	assert.equal(pool.requestReoffer(paymentKey, 'terminal_retry_allowed', 3), true)
	const retry = pool.pumpOne(pool.beginRound())!
	assert.equal(retry.draft?.data, 'deadline')
	assert.deepEqual(retry.key, paymentKey)
})

test('late completion cannot release a newer lease', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'late')
	enqueue(pool, 'settlement', 'queued-behind')
	const first = pool.pumpOne(pool.beginRound())!
	const paymentKey = key('withdraw', 'late')
	pool.bind(first, paymentKey)
	pool.markPostLeaving(first)
	pool.finish(first, 'transport_timeout', 1)
	assert.equal(pool.requestReoffer(paymentKey, 'terminal_retry_allowed', 2), true)
	const current = pool.pumpOne(pool.beginRound())!
	pool.finish(first, 'accepted', 3)
	assert.equal(pool.pumpOne(pool.beginRound()), null, 'stale completion did not release the live lease')
	pool.bind(current, paymentKey)
	pool.markPostLeaving(current)
	pool.finish(current, 'accepted', 4)
	assert.equal(pool.depth(), 2, 'the live lease remains counted alongside the next queued offer')
})

test('standby clears never-handed work and preserves an uncertain post', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'settlement', 'unknown')
	enqueue(pool, 'withdraw', 'unsent')
	const unknown = pool.pumpOne(pool.beginRound())!
	const unknownKey = key('settlement', 'unknown')
	pool.bind(unknown, unknownKey)
	pool.markPostLeaving(unknown)
	pool.finish(unknown, 'uncertain', 1)
	const unhandedLease = pool.pumpOne(pool.beginRound())!
	assert.equal(unhandedLease.draft?.data, 'unsent')
	pool.clearNeverHanded(2)
	assert.equal(pool.depth(), 1, 'an active but never-handed lease is discarded while the unknown POST stays owned')
	assert.equal(pool.requestReoffer(unknownKey, 'terminal_retry_allowed', 3), true)
	const reoffer = pool.pumpOne(pool.beginRound())!
	assert.equal(reoffer.draft?.data, 'unknown')
})

test('a returning earlier offer keeps its FIFO place in an already-open round', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'earlier')
	const first = pool.pumpOne(pool.beginRound())!
	const earlierKey = key('withdraw', 'earlier')
	pool.bind(first, earlierKey)
	pool.markPostLeaving(first)
	pool.finish(first, 'accepted', 1)
	enqueue(pool, 'settlement', 'later')
	const round = pool.beginRound()
	assert.equal(pool.requestReoffer(earlierKey, 'terminal_retry_allowed', 2), true)
	assert.equal(pool.pumpOne(round), null, 'reoffering expires the old fixed candidate round')
	const next = pool.pumpOne(pool.beginRound())!
	assert.equal(next.draft?.data, 'earlier', 'the next round reevaluates the live FIFO with the returned original slot first')
})

test('a key-only outstanding slot can be hydrated without creating a second slot', () => {
	const pool = new ClSubmissionPool<string>()
	const paymentKey = outstanding(pool, 'settlement', 'transition')
	const hydrate = (pool as unknown as { hydrateOutstanding?: (key: SubmissionKey, draft: SubmissionDraft<string>, nowMs: number) => boolean }).hydrateOutstanding
	assert.equal(typeof hydrate, 'function', 'the transition slot needs an explicit original-slot payload attachment path')
	assert.equal(hydrate!.call(pool, paymentKey, draft('settlement', 'transition', ['source-transition']), 1), true)
	assert.equal(pool.depth(), 1)
	assert.equal(pool.requestReoffer(paymentKey, 'terminal_retry_allowed', 2), true)
	const lease = pool.pumpOne(pool.beginRound())!
	assert.equal(lease.slotId, 1)
	assert.equal(lease.draft?.data, 'transition')
	assert.deepEqual(lease.key, paymentKey)
})

test('a key-only attachment rejects a different fingerprint and reused source', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'owned', ['already-owned'])
	const paymentKey = outstanding(pool, 'settlement', 'attachment', 0)
	const hydrate = (pool as unknown as { hydrateOutstanding?: (key: SubmissionKey, draft: SubmissionDraft<string>, nowMs: number) => boolean }).hydrateOutstanding
	assert.equal(typeof hydrate, 'function', 'key-only ownership hydration must be explicit')
	assert.equal(hydrate!.call(pool, paymentKey, { ...draft('settlement', 'bad-fingerprint', ['fresh']), contentFingerprint: 'wrong-fingerprint' }, 1), false)
	assert.equal(hydrate!.call(pool, paymentKey, { ...draft('settlement', 'reused-source', ['already-owned']), contentFingerprint: paymentKey.fingerprint }, 2), false)
	assert.equal(pool.depth(), 2)
	assert.equal(pool.requestReoffer(paymentKey, 'terminal_retry_allowed', 3), false, 'a failed attachment leaves the key-only slot unpostable')
})

test('a read-only probe does not own an offer but an obligation-bearing probe does', () => {
	const pool = new ClSubmissionPool<string>()
	const readOnly = pool.tryProbe(key('withdraw', 'read-only'))!
	assert.equal(readOnly.probe, true)
	pool.finish(readOnly, 'probe_complete' as never, 1)
	assert.equal(pool.depth(), 0)

	const tryProbe = (pool as unknown as { tryProbe: (key: SubmissionKey, draft?: SubmissionDraft<string>) => ReturnType<ClSubmissionPool<string>['tryProbe']> }).tryProbe
	const badKey = key('settlement', 'bad-probe-payload')
	assert.equal(tryProbe.call(pool, badKey, { ...draft('settlement', 'bad-probe-payload', ['bad-probe-row']), contentFingerprint: 'mismatch' }), null, 'a probe cannot register payload under a different fingerprint')
	const obligationKey = key('settlement', 'probe-payment')
	const obligation = tryProbe.call(pool, obligationKey, draft('settlement', 'probe-payment', ['probe-row']))!
	assert.notEqual(obligation.slotId, null, 'the obligation is registered in the same probe lease')
	assert.equal(pool.depth(), 1)
	pool.markPostLeaving(obligation)
	pool.finish(obligation, 'accepted', 2)
	assert.equal(pool.depth(), 1)
	assert.equal(pool.observeTerminal(obligationKey, 3), true)
	assert.equal(pool.depth(), 0)
})

test('a non-regroupable handoff is excluded from the unbound projection', () => {
	const pool = new ClSubmissionPool<string>()
	pool.enqueue({ ...draft('withdraw', 'ordinary'), regroupable: false } as SubmissionDraft<string>, 0)
	enqueue(pool, 'settlement', 'mergeable')
	assert.deepEqual(pool.snapshotUnbound().entries.map((entry) => entry.draft.data), ['mergeable'])
})

test('a real snapshot cannot reintroduce a source whose offer has already been handed', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'handed-offer')
	enqueue(pool, 'withdraw', 'live-offer')
	const handed = pool.pumpOne(pool.beginRound())!
	pool.bind(handed, key('withdraw', 'handed-offer'))
	pool.markPostLeaving(handed)
	const snapshot = pool.snapshotUnbound()
	assert.deepEqual(snapshot.entries.map((entry) => entry.draft.data), ['live-offer'])
	const live = snapshot.entries[0]!.draft
	const reintroduced = draft('withdraw', 'handed-offer')
	assert.equal(pool.replaceUnbound(snapshot, [reintroduced, live], 1), false, 'the handed source is outside the real snapshot')
	assert.equal(pool.depth(), 2, 'a refused replacement reserves nothing new')
	assert.deepEqual(pool.snapshotUnbound().entries.map((entry) => entry.draft.data), ['live-offer'], 'a refused replacement changes no ownership')
	pool.finish(handed, 'accepted', 2)
})

test('a snapshot from another pool is rejected even when its version and slot ids match', () => {
	const first = new ClSubmissionPool<string>()
	const second = new ClSubmissionPool<string>()
	enqueue(first, 'withdraw', 'same')
	enqueue(second, 'withdraw', 'same')
	const foreign = second.snapshotUnbound()
	assert.equal(first.replaceUnbound(foreign, foreign.entries.map((entry) => entry.draft), 1), false)
	assert.equal(first.depth(), 1)
})

test('a forged snapshot with a valid live plan is rejected without side effects', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'original', ['original-row'])
	const snapshot = pool.snapshotUnbound()
	const forged = {
		...snapshot,
		entries: snapshot.entries.map((entry) => ({ ...entry, draft: { ...entry.draft, data: 'forged-snapshot' } }))
	} as typeof snapshot
	const beforePressure = pool.pauseState()
	const beforeNotices = pool.takeNotices()
	assert.equal(pool.replaceUnbound(forged, [draft('withdraw', 'valid-plan', ['original-row'])], 1), false)
	assert.equal(pool.depth(), 1)
	assert.deepEqual(pool.snapshotUnbound().entries.map((entry) => entry.draft.rowKeys), [['original-row']])
	assert.equal(pool.snapshotUnbound().entries[0]?.draft.data, 'original')
	assert.deepEqual(pool.pauseState(), beforePressure)
	assert.deepEqual(pool.takeNotices(), beforeNotices)
})

test('the first projected admission does not cross the pressure gate before regrouping', () => {
	const pool = new ClSubmissionPool<string>()
	const originals = Array.from({ length: 501 }, (_, index) => draft('withdraw', `candidate-${index}`))
	const projected: SubmissionDraft<string>[] = [
		{ lane: 'withdraw', route: 'route-1', rowKeys: [...originals[0]!.rowKeys, ...originals[1]!.rowKeys], data: 'first-pair' },
		...originals.slice(2)
	]
	const enqueueProjected = (pool as unknown as { enqueueProjected?: (drafts: readonly SubmissionDraft<string>[], nowMs: number, originals?: readonly SubmissionDraft<string>[]) => readonly number[] | null }).enqueueProjected
	assert.equal(typeof enqueueProjected, 'function', 'projection needs an atomic final-plan admission API')
	assert.equal(enqueueProjected!.call(pool, projected, 0)?.length ?? null, null, 'a projection without its original 501 drafts is refused')
	assert.equal(pool.depth(), 0)
	assert.equal(enqueueProjected!.call(pool, projected, 0, originals)?.length, 500)
	assert.equal(pool.depth(), 500)
	assert.deepEqual(pool.pauseState(), { paused: false, epoch: 0, sinceMs: null, nextAlertAtMs: null })
	assert.deepEqual(pool.takeNotices(), [])
})

test('a paused projection to four hundred stays paused and three hundred ninety nine recovers', () => {
	const pool = new ClSubmissionPool<string>()
	for (let i = 0; i < 501; i++) enqueue(pool, 'withdraw', `project-${i}`)
	assert.equal(pool.pauseState().paused, true)
	pool.takeNotices()
	let snapshot = pool.snapshotUnbound()
	let plan = snapshot.entries.slice(0, 102).map((entry, index) => index === 0
		? { ...entry.draft, rowKeys: snapshot.entries.slice(0, 102).flatMap((part) => part.draft.rowKeys), data: 'merged-102' }
		: entry.draft).filter((_, index) => index === 0).concat(snapshot.entries.slice(102).map((entry) => entry.draft))
	assert.equal(plan.length, 400)
	assert.equal(pool.replaceUnbound(snapshot, plan, 1), true)
	assert.equal(pool.depth(), 400)
	assert.equal(pool.pauseState().paused, true)
	assert.deepEqual(pool.takeNotices(), [])
	snapshot = pool.snapshotUnbound()
	plan = snapshot.entries.slice(0, 2).map((entry, index) => index === 0
		? { ...entry.draft, rowKeys: [...snapshot.entries[0]!.draft.rowKeys, ...snapshot.entries[1]!.draft.rowKeys], data: 'merged-2' }
		: entry.draft).filter((_, index) => index === 0).concat(snapshot.entries.slice(2).map((entry) => entry.draft))
	assert.equal(plan.length, 399)
	assert.equal(pool.replaceUnbound(snapshot, plan, 2), true)
	assert.equal(pool.depth(), 399)
	assert.equal(pool.pauseState().paused, false)
	assert.deepEqual(pool.takeNotices(), ['resumed'])
})

test('missed pressure-alert periods do not generate a catch-up burst', () => {
	const pool = new ClSubmissionPool<string>()
	for (let i = 0; i < 501; i++) enqueue(pool, 'settlement', `alert-${i}`)
	assert.equal(pool.pauseState().paused, true, 'the 501 row-carrying offers have paused intake')
	pool.takeNotices()
	pool.tick(3_600_000)
	assert.deepEqual(pool.takeNotices(), ['still_paused'])
	pool.tick(3_600_001)
	assert.deepEqual(pool.takeNotices(), [])
})

test('starting a new round expires the old candidate pool', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'round-owner')
	const expired = pool.beginRound()
	const current = pool.beginRound()
	assert.equal(pool.pumpOne(expired), null, 'a superseded round has been reclaimed')
	const lease = pool.pumpOne(current)
	assert.equal(lease?.draft?.data, 'round-owner')
})

test('a stale snapshot with unchanged depth cannot replace the same live source', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'versioned')
	const snapshot = pool.snapshotUnbound()
	const lease = pool.pumpOne(pool.beginRound())!
	pool.finish(lease, 'failed_before_post', 1)
	assert.equal(pool.depth(), 1)
	assert.equal(pool.replaceUnbound(snapshot, snapshot.entries.map((entry) => entry.draft), 2), false)
	assert.equal(pool.depth(), 1)
})

test('a replacement rejects a repeated fragment number or an anchor slot that does not own the group source', () => {
	const pool = new ClSubmissionPool<string>()
	const originals = [
		draft('withdraw', 'group-one', ['group-one']),
		draft('withdraw', 'group-two', ['group-two']),
		draft('withdraw', 'group-three', ['group-three'])
	]
	const order = (anchorSlotId: number, anchorSourceKey: string, part: number) => ({ anchorSlotId, anchorRow: 0, part, anchorSourceKey })
	const ids = enqueueProjectedWithOrigins(pool, [
		{ ...originals[0]!, regroupOrder: order(1, 'group-one', 0) },
		{ ...originals[1]!, regroupOrder: order(1, 'group-one', 1) },
		originals[2]!
	], 1, originals)
	assert.notEqual(ids, null)
	const anchorId = ids![0]!
	const otherId = ids![2]!
	const snapshot = pool.snapshotUnbound()
	const before = snapshot.entries.map((entry) => entry.draft.data)
	assert.equal(pool.replaceUnbound(snapshot, [
		{ ...originals[0]!, regroupOrder: order(anchorId, 'group-one', 0) },
		{ ...originals[1]!, regroupOrder: order(anchorId, 'group-one', 1) },
		{ ...originals[2]!, regroupOrder: order(anchorId, 'group-one', 1) }
	], 2), false, 'a repeated fragment number of one anchor is refused')
	assert.equal(pool.replaceUnbound(snapshot, [
		{ ...originals[0]!, regroupOrder: order(otherId, 'group-one', 0) },
		{ ...originals[1]!, regroupOrder: order(anchorId, 'group-one', 1) },
		originals[2]!
	], 2), false, 'an anchor slot that does not own the group source is refused')
	assert.equal(pool.depth(), 3, 'refused replacements reserve and remove nothing')
	assert.deepEqual(pool.snapshotUnbound().entries.map((entry) => entry.draft.data), before)
	assert.equal(pool.replaceUnbound(snapshot, [
		{ ...originals[0]!, regroupOrder: order(anchorId, 'group-one', 0) },
		{ ...originals[1]!, regroupOrder: order(anchorId, 'group-one', 1) },
		originals[2]!
	], 2), true, 'the same snapshot still accepts the exact group')
	assert.equal(pool.depth(), 3)
})

test('a replacement cannot assign one source to two offers', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'left', ['left-row'])
	enqueue(pool, 'withdraw', 'right', ['right-row'])
	const snapshot = pool.snapshotUnbound()
	const duplicate = [draft('withdraw', 'first-copy', ['left-row']), draft('withdraw', 'second-copy', ['left-row', 'right-row'])]
	const before = pool.pauseState()
	assert.equal(pool.replaceUnbound(snapshot, duplicate, 1), false)
	assert.equal(pool.depth(), 2)
	assert.deepEqual(pool.pauseState(), before)
	assert.deepEqual(pool.snapshotUnbound().entries.map((entry) => entry.draft.rowKeys), [['left-row'], ['right-row']])
})

test('a replacement cannot omit an owned source', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'left', ['left-row'])
	enqueue(pool, 'withdraw', 'right', ['right-row'])
	const snapshot = pool.snapshotUnbound()
	const before = pool.pauseState()
	assert.equal(pool.replaceUnbound(snapshot, [draft('withdraw', 'left-only', ['left-row'])], 1), false)
	assert.equal(pool.depth(), 2)
	assert.deepEqual(pool.pauseState(), before)
	assert.deepEqual(pool.snapshotUnbound().entries.map((entry) => entry.draft.rowKeys), [['left-row'], ['right-row']])
})

test('a replacement cannot move a source across routes', () => {
	const pool = new ClSubmissionPool<string>()
	pool.enqueue({ lane: 'withdraw', route: 'route-1', rowKeys: ['route-row'], data: 'route-source' }, 0)
	const snapshot = pool.snapshotUnbound()
	const before = pool.pauseState()
	assert.equal(pool.replaceUnbound(snapshot, [{ lane: 'withdraw', route: 'route-2', rowKeys: ['route-row'], data: 'route-moved' }], 1), false)
	assert.equal(pool.snapshotUnbound().entries[0]?.draft.route, 'route-1')
	assert.equal(pool.depth(), 1)
	assert.deepEqual(pool.pauseState(), before)
	assert.deepEqual(pool.takeNotices(), [])
})

test('same-round reoffer invalidates the old candidate round before a later offer can pass', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'returning')
	enqueue(pool, 'settlement', 'later')
	const keyReturning = key('withdraw', 'returning')
	const oldRound = pool.beginRound()
	const first = pool.pumpOne(oldRound)!
	assert.equal(first.draft?.data, 'returning')
	pool.bind(first, keyReturning)
	pool.markPostLeaving(first)
	pool.finish(first, 'accepted', 1)

	assert.equal(pool.requestReoffer(keyReturning, 'terminal_retry_allowed', 2), true)
	assert.equal(pool.pumpOne(oldRound), null, 'the stale round cannot send the later offer after A returned')
	const newRound = pool.beginRound()
	const returned = pool.pumpOne(newRound)!
	assert.equal(returned.draft?.data, 'returning')
	assert.deepEqual(returned.key, keyReturning)
	pool.markPostLeaving(returned)
	pool.finish(returned, 'accepted', 3)
	const later = pool.pumpOne(newRound)!
	assert.equal(later.draft?.data, 'later')
})

test('a failed-before-post retry releases the lease without erasing a historical payment obligation', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'settlement', 'historical')
	const paymentKey = key('settlement', 'historical')
	const first = pool.pumpOne(pool.beginRound())!
	pool.bind(first, paymentKey)
	pool.markPostLeaving(first)
	pool.finish(first, 'uncertain', 1)
	assert.equal(pool.requestReoffer(paymentKey, 'terminal_retry_allowed', 2), true)
	const retry = pool.pumpOne(pool.beginRound())!
	assert.deepEqual(retry.key, paymentKey)
	assert.doesNotThrow(() => pool.finish(retry, 'failed_before_post', 3))
	assert.equal(pool.depth(), 1, 'the old obligation remains held although this attempt never left')
	const nextRetry = pool.pumpOne(pool.beginRound())!
	assert.equal(nextRetry.draft?.data, 'historical')
	assert.deepEqual(nextRetry.key, paymentKey)
})

test('accepted requires a POST mark from the current retry attempt', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'attempt-bound')
	const paymentKey = key('withdraw', 'attempt-bound')
	const first = pool.pumpOne(pool.beginRound())!
	pool.bind(first, paymentKey)
	pool.markPostLeaving(first)
	pool.finish(first, 'uncertain', 1)
	assert.equal(pool.requestReoffer(paymentKey, 'terminal_retry_allowed', 2), true)
	const retry = pool.pumpOne(pool.beginRound())!
	assert.throws(() => pool.finish(retry, 'accepted', 3), /POOL_NOT_HANDED_THIS_ATTEMPT/)
	assert.equal(pool.depth(), 1)
	pool.markPostLeaving(retry)
	pool.finish(retry, 'accepted', 4)
	assert.equal(pool.depth(), 1)
})

test('binding cannot move a lease back to the pre-POST phase after it has left', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'bound-once')
	const paymentKey = key('withdraw', 'bound-once')
	const lease = pool.pumpOne(pool.beginRound())!
	pool.bind(lease, paymentKey)
	pool.markPostLeaving(lease)
	assert.throws(() => pool.bind(lease, paymentKey), /POOL_STALE_LEASE/)
	pool.finish(lease, 'accepted', 1)
	assert.equal(pool.depth(), 1)
})

test('clearing releases never-handed sources and invalidates their old leases', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'discarded', ['source-after-clear'])
	const stale = pool.pumpOne(pool.beginRound())!
	pool.clearNeverHanded(1)
	assert.equal(pool.depth(), 0)
	pool.finish(stale, 'accepted', 2)
	assert.notEqual(pool.enqueue(draft('withdraw', 'replacement', ['source-after-clear']), 3), null, 'the source key was released')
	const replacement = pool.pumpOne(pool.beginRound())!
	assert.equal(replacement.draft?.data, 'replacement')
	pool.bind(replacement, key('withdraw', 'replacement'))
	pool.markPostLeaving(replacement)
	pool.finish(replacement, 'accepted', 4)
	assert.equal(pool.depth(), 1)
})

test('clearing revokes an unposted retry ticket but retains its old uncertain obligation', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'uncertain-retry')
	const paymentKey = key('withdraw', 'uncertain-retry')
	const first = pool.pumpOne(pool.beginRound())!
	pool.bind(first, paymentKey)
	pool.markPostLeaving(first)
	pool.finish(first, 'uncertain', 1)
	assert.equal(pool.requestReoffer(paymentKey, 'terminal_retry_allowed', 2), true)
	const staleRetry = pool.pumpOne(pool.beginRound())!
	pool.clearNeverHanded(3)
	assert.throws(() => pool.markPostLeaving(staleRetry), /POOL_STALE_LEASE/, 'the cleared ticket cannot reach the POST fence')
	assert.equal(pool.depth(), 1, 'clearing an unposted retry cannot clear historical payment ownership')
	assert.equal(pool.pumpOne(pool.beginRound()), null, 'the cleared old ticket cannot be reused')
	assert.equal(pool.requestReoffer(paymentKey, 'terminal_retry_allowed', 5), true, 'a fresh trusted authorization may create a new ticket')
	const fresh = pool.pumpOne(pool.beginRound())!
	pool.finish(staleRetry, 'accepted', 6)
	assert.equal(fresh.draft?.data, 'uncertain-retry')
	assert.deepEqual(fresh.key, paymentKey)
	assert.equal(pool.pumpOne(pool.beginRound()), null, 'a late completion of the old ticket cannot release the fresh one')
	pool.markPostLeaving(fresh)
	pool.finish(fresh, 'accepted', 7)
	assert.equal(pool.depth(), 1)
})

test('a read-only probe cannot cross the POST fence or finish as a payment', () => {
	const pool = new ClSubmissionPool<string>()
	const probe = pool.tryProbe(key('settlement', 'read-only-fence'))!
	assert.equal(probe.postable, false)
	assert.throws(() => pool.markPostLeaving(probe), /POOL_STALE_LEASE/)
	assert.throws(() => pool.finish(probe, 'accepted', 1), /POOL_PROBE_READ_ONLY/)
	assert.equal(pool.depth(), 0)
	pool.finish(probe, 'probe_complete' as never, 2)
	assert.equal(pool.depth(), 0)
})

test('an incomplete first projection is rejected without reserving any source', () => {
	const pool = new ClSubmissionPool<string>()
	const original = [draft('withdraw', 'source-a', ['source-a']), draft('settlement', 'source-b', ['source-b'])]
	const before = pool.pauseState()
	assert.equal(enqueueProjectedWithOrigins(pool, [original[0]!], 1, original), null)
	assert.equal(pool.depth(), 0)
	assert.deepEqual(pool.pauseState(), before)
	assert.deepEqual(pool.takeNotices(), [])
	assert.notEqual(pool.enqueue(original[1]!, 2), null, 'rejected projection did not reserve the omitted source')
})

test('a first projection with regroup order requires original drafts', () => {
	const pool = new ClSubmissionPool<string>()
	const projected = {
		...draft('withdraw', 'projected-source', ['projected-source']),
		regroupOrder: { anchorSlotId: 1, anchorRow: 0, part: 0, anchorSourceKey: 'projected-source' }
	}
	assert.equal(pool.enqueueProjected([projected], 1), null)
	assert.equal(pool.depth(), 0)
	assert.notEqual(pool.enqueue(draft('withdraw', 'projected-source'), 2), null, 'rejected projection did not reserve the source')
})

test('clearing keeps a protected obligation but revokes its unposted ordinary ticket', () => {
	const pool = new ClSubmissionPool<string>()
	const paymentKey = key('withdraw', 'protected-ticket')
	const probe = pool.tryProbe(paymentKey, draft('withdraw', 'protected-ticket', ['protected-source']), 0)!
	pool.markPostLeaving(probe)
	pool.finish(probe, 'uncertain', 1)
	assert.equal(pool.requestReoffer(paymentKey, 'terminal_retry_allowed', 2), true)
	const ticket = pool.pumpOne(pool.beginRound())!
	assert.equal(ticket.kind, 'ordinary')
	pool.clearNeverHanded(3)
	assert.equal(pool.depth(), 1, 'the protected obligation survives the fault clear')
	assert.throws(() => pool.markPostLeaving(ticket), /POOL_STALE_LEASE/, 'the revoked ticket cannot reach the POST fence')
	pool.finish(ticket, 'accepted', 4)
	assert.equal(pool.depth(), 1, 'a late completion of the revoked ticket changes nothing')
	assert.equal(pool.pumpOne(pool.beginRound()), null, 'no ordinary ticket is offered until a fresh authorization')
	assert.equal(pool.requestReoffer(paymentKey, 'terminal_retry_allowed', 5), true)
	const fresh = pool.pumpOne(pool.beginRound())!
	assert.equal(fresh.draft?.data, 'protected-ticket')
	assert.deepEqual(fresh.key, paymentKey)
})

test('clearing keeps a live probe and a protected POST that has already left', () => {
	const pool = new ClSubmissionPool<string>()
	const liveKey = key('settlement', 'live-probe')
	const probe = pool.tryProbe(liveKey, draft('settlement', 'live-probe', ['live-probe-source']), 0)!
	pool.clearNeverHanded(1)
	assert.equal(pool.depth(), 1)
	assert.equal(pool.tryProbe(key('settlement', 'other-probe'), undefined, 2), null, 'a live probe still holds the lease')
	pool.markPostLeaving(probe)
	pool.clearNeverHanded(3)
	pool.finish(probe, 'accepted', 4)
	assert.equal(pool.depth(), 1, 'the POST that left completes against its own lease')

	const retryKey = key('withdraw', 'posted-retry')
	const first = pool.tryProbe(retryKey, draft('withdraw', 'posted-retry', ['posted-retry-source']), 5)!
	pool.markPostLeaving(first)
	pool.finish(first, 'uncertain', 6)
	assert.equal(pool.requestReoffer(retryKey, 'terminal_retry_allowed', 7), true)
	const retry = pool.pumpOne(pool.beginRound())!
	pool.bind(retry, retryKey)
	pool.markPostLeaving(retry)
	pool.clearNeverHanded(8)
	assert.equal(pool.requestReoffer(retryKey, 'terminal_retry_allowed', 8), false, 'an in-flight POST keeps its lease through the fault clear')
	pool.finish(retry, 'accepted', 9)
	assert.equal(pool.depth(), 2, 'a protected ordinary POST that already left is not revoked')
	assert.equal(pool.pumpOne(pool.beginRound()), null)
})

test('a keyed retry may yield on price before its POST without losing its obligation or position', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'yield-retry')
	enqueue(pool, 'withdraw', 'yield-tail')
	const paymentKey = key('withdraw', 'yield-retry')
	const first = pool.pumpOne(pool.beginRound())!
	pool.bind(first, paymentKey)
	pool.markPostLeaving(first)
	pool.finish(first, 'uncertain', 1)
	assert.equal(pool.requestReoffer(paymentKey, 'terminal_retry_allowed', 2), true)
	const round = pool.beginRound()
	const retry = pool.pumpOne(round)!
	assert.deepEqual(retry.key, paymentKey)
	assert.doesNotThrow(() => pool.finish(retry, 'yield_head', 3), 'a keyed retry may yield before its own POST')
	assert.equal(pool.depth(), 2, 'the yielded retry keeps its obligation and its queue slot')
	const tail = pool.pumpOne(round)!
	assert.equal(tail.draft?.data, 'yield-tail')
	assert.throws(() => pool.markPostLeaving(tail), /POOL_STALE_LEASE/, 'the fixed tail is prepared but may not POST')
	assert.throws(() => pool.bind(tail, key('withdraw', 'yield-tail')), /POOL_PREPARATION_ONLY/)
	pool.finish(tail, 'prepared', 4)
	assert.equal(pool.pumpOne(round), null, 'the yielded round offers nothing else')
	assert.equal(pool.requestReoffer(paymentKey, 'terminal_retry_allowed', 5), true, 'the same key returns on a fresh authorization')
	const again = pool.pumpOne(pool.beginRound())!
	assert.equal(again.draft?.data, 'yield-retry', 'the retry returns to its original position ahead of the tail')
	assert.deepEqual(again.key, paymentKey)
	pool.bind(again, paymentKey)
	pool.markPostLeaving(again)
	pool.finish(again, 'accepted', 6)
	assert.equal(pool.depth(), 2)
})

test('a first projection never merges or unmarks a non-regroupable source', () => {
	const pool = new ClSubmissionPool<string>()
	const pinned: SubmissionDraft<string> = { ...draft('withdraw', 'pinned-source', ['pinned-source']), regroupable: false }
	const normal = draft('withdraw', 'normal-source', ['normal-source'])
	const before = pool.pauseState()
	assert.equal(enqueueProjectedWithOrigins(pool, [draft('withdraw', 'merged', ['pinned-source', 'normal-source'])], 1, [pinned, normal]), null, 'a pinned source cannot be merged')
	assert.equal(enqueueProjectedWithOrigins(pool, [{ ...pinned, regroupable: undefined }, normal], 1, [pinned, normal]), null, 'a pinned source cannot be unmarked')
	assert.equal(pool.depth(), 0)
	assert.deepEqual(pool.pauseState(), before)
	assert.deepEqual(pool.takeNotices(), [])
	assert.deepEqual(enqueueProjectedWithOrigins(pool, [pinned, normal], 1, [pinned, normal])?.length, 2, 'the exact original pair is admitted')
	assert.equal(pool.depth(), 2)
})

test('a first projection rejects a fragment anchored outside itself, a gap, or a repeated fragment without side effects', () => {
	const pool = new ClSubmissionPool<string>()
	const originals = [
		draft('withdraw', 'anchor-one', ['anchor-one']),
		draft('withdraw', 'anchor-two', ['anchor-two']),
		draft('withdraw', 'anchor-three', ['anchor-three'])
	]
	const order = (anchorSourceKey: string, part: number) => ({ anchorSlotId: 1, anchorRow: 0, part, anchorSourceKey })
	const before = pool.pauseState()
	assert.equal(enqueueProjectedWithOrigins(pool, [
		{ ...originals[1]!, regroupOrder: order('anchor-one', 0) },
		{ ...originals[0]!, regroupOrder: order('anchor-one', 0) },
		{ ...originals[2]!, regroupOrder: order('anchor-three', 0) }
	], 1, originals), null, 'a fragment cannot anchor on a row that it does not start with')
	assert.equal(enqueueProjectedWithOrigins(pool, [
		{ ...originals[0]!, regroupOrder: order('anchor-one', 0) },
		{ ...originals[1]!, regroupOrder: order('anchor-one', 2) },
		{ ...originals[2]!, regroupOrder: order('anchor-three', 0) }
	], 1, originals), null, 'a part gap is refused')
	assert.equal(enqueueProjectedWithOrigins(pool, [
		{ ...originals[0]!, regroupOrder: order('anchor-one', 0) },
		{ ...originals[1]!, regroupOrder: order('anchor-one', 1) },
		{ ...originals[2]!, regroupOrder: order('anchor-one', 1) }
	], 1, originals), null, 'a repeated fragment is refused')
	assert.equal(pool.depth(), 0)
	assert.deepEqual(pool.pauseState(), before)
	assert.deepEqual(pool.takeNotices(), [])
	assert.notEqual(pool.enqueue(originals[0]!, 2), null, 'rejected projections did not reserve any source')
})

test('a busy head kept through fault clearing waits as observing until its own reoffer', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'settlement', 'busy-kept-head')
	const headKey = key('settlement', 'busy-kept-head')
	const head = pool.pumpOne(pool.beginRound())!
	pool.bind(head, headKey)
	pool.markPostLeaving(head)
	pool.finish(head, 'busy', 1)
	pool.clearNeverHanded(2)
	assert.equal(pool.depth(), 1, 'the POSTed head keeps its offer through fault clearing')
	assert.equal(pool.pumpOne(pool.beginRound()), null, 'after clearing the busy head is observing, not a draft')
	assert.equal(pool.requestReoffer(headKey, 'terminal_retry_allowed', 3), true, 'only the same key can reoffer the kept head')
	const again = pool.pumpOne(pool.beginRound())!
	assert.equal(again.draft?.data, 'busy-kept-head')
	assert.deepEqual(again.key, headKey, 'the reoffer keeps the original key')
})

test('a replacement fragment must name its anchor row inside the anchor slot', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'slot-x', ['K0', 'K'])
	const snapshot = pool.snapshotUnbound()
	const anchorSlotId = snapshot.entries[0]!.slotId
	const replacement = (anchorRow: number) => [
		{ lane: 'withdraw', route: 'route-1', rowKeys: ['K0'], data: 'plain-K0' },
		{ lane: 'withdraw', route: 'route-1', rowKeys: ['K'], data: 'fragment-K', regroupOrder: { anchorSlotId, anchorRow, part: 0, anchorSourceKey: 'K' } }
	] as SubmissionDraft<string>[]
	assert.equal(pool.replaceUnbound(snapshot, replacement(0), 1), false, 'row 0 of the anchor slot is K0, not the anchor source K')
	assert.equal(pool.replaceUnbound(snapshot, replacement(5), 1), false, 'an out-of-bounds anchor row is refused')
	assert.equal(pool.replaceUnbound(snapshot, replacement(1), 1), true, 'the anchor row that names K is accepted')
	assert.deepEqual(pool.snapshotUnbound().entries.map((entry) => entry.draft.data), ['plain-K0', 'fragment-K'])
})

test('a leased or price-waiting unbound offer is reported as deferred, not dropped', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'yield-offer')
	enqueue(pool, 'withdraw', 'free-offer')
	const leased = pool.pumpOne(pool.beginRound())!
	assert.equal(leased.draft?.data, 'yield-offer')
	const whileLeased = pool.snapshotUnbound()
	assert.deepEqual(whileLeased.entries.map((entry) => entry.draft.data), ['free-offer'])
	assert.deepEqual(whileLeased.deferred.map((entry) => entry.draft.data), ['yield-offer'], 'a leased offer is deferred, not dropped')
	pool.finish(leased, 'yield_head', 1)
	const waiting = pool.snapshotUnbound()
	assert.deepEqual(waiting.entries.map((entry) => entry.draft.data), ['free-offer'])
	assert.deepEqual(waiting.deferred.map((entry) => entry.draft.data), ['yield-offer'], 'a price-waiting offer is deferred, not dropped')
})

test('an ordinary offer cannot finish as a read-only probe', () => {
	const pool = new ClSubmissionPool<string>()
	enqueue(pool, 'withdraw', 'ordinary-not-probe')
	const lease = pool.pumpOne(pool.beginRound())!
	assert.throws(() => pool.finish(lease, 'probe_complete' as never, 1), /POOL_INVALID_PROBE_FINISH/)
	assert.equal(pool.depth(), 1, 'the refused finish keeps the ordinary offer owned')
})

test('a grouped fragment keeps its gas-group place through admission and two replacements', () => {
	const pool = new ClSubmissionPool<string>()
	const originals = [
		draft('withdraw', 'a4', ['withdraw-a4']),
		draft('withdraw', 'b1', ['withdraw-b1']),
		draft('withdraw', 'a1', ['withdraw-a1'])
	]
	const grouped = (source: SubmissionDraft<string>, anchorSourceKey: string, part: number): SubmissionDraft<string> =>
		({ ...source, regroupOrder: { anchorSlotId: 1, anchorRow: 0, part, anchorSourceKey } })
	assert.notEqual(enqueueProjectedWithOrigins(pool, [
		grouped(originals[0]!, 'withdraw-a4', 0),
		grouped(originals[2]!, 'withdraw-a4', 1),
		originals[1]!
	], 0, originals), null)

	const a4 = pool.pumpOne(pool.beginRound())!
	assert.deepEqual(a4.draft?.rowKeys, ['withdraw-a4'])
	pool.bind(a4, key('withdraw', 'a4'))
	pool.markPostLeaving(a4)
	pool.finish(a4, 'accepted', 1)
	assert.equal(pool.observeTerminal(key('withdraw', 'a4'), 2), true)

	const first = pool.snapshotUnbound()
	assert.deepEqual(first.entries.map((entry) => entry.draft.rowKeys), [['withdraw-a1'], ['withdraw-b1']])
	assert.equal(pool.replaceUnbound(first, [
		{ ...draft('withdraw', 'a1-first', ['withdraw-a1']), regroupOrder: { anchorSlotId: first.entries[0]!.slotId, anchorRow: 0, part: 0, anchorSourceKey: 'withdraw-a1' } },
		draft('withdraw', 'b1-first', ['withdraw-b1'])
	], 3), true)
	assert.deepEqual(pool.snapshotUnbound().entries.map((entry) => entry.draft.rowKeys), [['withdraw-a1'], ['withdraw-b1']], 'the fragment keeps its group place ahead of the later beneficiary')

	const second = pool.snapshotUnbound()
	assert.equal(pool.replaceUnbound(second, [
		{ ...draft('withdraw', 'a1-second', ['withdraw-a1']), regroupOrder: { anchorSlotId: second.entries[0]!.slotId, anchorRow: 0, part: 0, anchorSourceKey: 'withdraw-a1' } },
		draft('withdraw', 'b1-second', ['withdraw-b1'])
	], 4), true)
	assert.deepEqual(pool.snapshotUnbound().entries.map((entry) => entry.draft.rowKeys), [['withdraw-a1'], ['withdraw-b1']], 'the group place survives a second replacement')
})

test('a first projection rejects a single fragment that does not start with its anchor', () => {
	const pool = new ClSubmissionPool<string>()
	const original = draft('withdraw', 'anchor-pair', ['anchor-one', 'anchor-two'])
	const fragment: SubmissionDraft<string> = { ...draft('withdraw', 'reordered', ['anchor-two', 'anchor-one']), regroupOrder: { anchorSlotId: 1, anchorRow: 0, part: 0, anchorSourceKey: 'anchor-one' } }
	assert.equal(enqueueProjectedWithOrigins(pool, [fragment], 0, [original]), null, 'a part-0 fragment must start with its own anchor row')
	assert.equal(pool.depth(), 0)
	assert.notEqual(pool.enqueue(draft('withdraw', 'after-refusal', ['anchor-one']), 0), null, 'the refused projection reserved no source')
})

test('a first projection rejects an anchor row index that does not name the anchor source', () => {
	const pool = new ClSubmissionPool<string>()
	const original = draft('withdraw', 'anchor-pair', ['anchor-one', 'anchor-two'])
	const fragment: SubmissionDraft<string> = { ...draft('withdraw', 'whole', ['anchor-one', 'anchor-two']), regroupOrder: { anchorSlotId: 1, anchorRow: 1, part: 0, anchorSourceKey: 'anchor-one' } }
	assert.equal(enqueueProjectedWithOrigins(pool, [fragment], 0, [original]), null, 'anchor row 1 is not the anchor source row 0')
	assert.equal(pool.depth(), 0)
})
