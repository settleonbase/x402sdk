import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ClOfferWaiters } from '../src/clOfferWaiters'

test('a wake for the same key ends its waiters with wake; another key is untouched', async () => {
	const w = new ClOfferWaiters(8)
	const a = w.register('client-1\u0000pk-a', 5_000)
	const b = w.register('client-1\u0000pk-b', 5_000)
	w.wake('client-1\u0000pk-a')
	assert.equal(await a.done, 'wake')
	assert.equal(w.pending, 1)
	w.stopAll('stop')
	assert.equal(await b.done, 'stop')
})

test('a registration made before the wake is not lost: the wake ends it even when it was registered first', async () => {
	const w = new ClOfferWaiters(8)
	const r = w.register('k', 5_000)
	w.wake('k')
	assert.equal(await r.done, 'wake')
	assert.equal(w.pending, 0)
})

test('the remaining time ends the waiter with timeout, and nothing is left pending', async () => {
	const w = new ClOfferWaiters(8)
	const r = w.register('k', 20)
	assert.equal(await r.done, 'timeout')
	assert.equal(w.pending, 0)
})

test('a remaining time of zero or less ends at once with timeout and is not counted', async () => {
	const w = new ClOfferWaiters(8)
	assert.equal(await w.register('k', 0).done, 'timeout')
	assert.equal(await w.register('k', -5).done, 'timeout')
	assert.equal(w.pending, 0)
})

test('a non-finite remaining time is refused', () => {
	const w = new ClOfferWaiters(8)
	assert.throws(() => w.register('k', Number.NaN))
	assert.throws(() => w.register('k', Number.POSITIVE_INFINITY))
})

test('the caller deadline is kept: a wake then a re-registration uses only the remaining time', async () => {
	const w = new ClOfferWaiters(8)
	const deadline = Date.now() + 200
	const first = w.register('k', deadline - Date.now())
	w.wake('k')
	assert.equal(await first.done, 'wake')
	const remaining = deadline - Date.now()
	assert.ok(remaining <= 200)
	const second = w.register('k', remaining)
	assert.equal(await second.done, 'timeout')
	assert.ok(Date.now() <= deadline + 50, 'the second wait ended at the original deadline')
})

test('stopAll ends every waiter with the given reason, for every key', async () => {
	for (const reason of ['stop', 'locked', 'shutdown', 'listener'] as const) {
		const w = new ClOfferWaiters(8)
		const r1 = w.register('a', 5_000)
		const r2 = w.register('b', 5_000)
		w.stopAll(reason)
		assert.equal(await r1.done, reason)
		assert.equal(await r2.done, reason)
		assert.equal(w.pending, 0)
	}
})

test('the cap: a registration over the cap ends at once as full and is not counted', async () => {
	const w = new ClOfferWaiters(2)
	const r1 = w.register('a', 5_000)
	const r2 = w.register('a', 5_000)
	const over = w.register('a', 5_000)
	assert.equal(await over.done, 'full')
	assert.equal(w.pending, 2)
	w.stopAll('stop')
	assert.equal(await r1.done, 'stop')
	assert.equal(await r2.done, 'stop')
})

test('an abort of the HTTP signal ends only that waiter with gone', async () => {
	const w = new ClOfferWaiters(8)
	const ac = new AbortController()
	const gone = w.register('k', 5_000, ac.signal)
	const kept = w.register('k', 5_000)
	ac.abort()
	assert.equal(await gone.done, 'gone')
	assert.equal(w.pending, 1)
	w.wake('k')
	assert.equal(await kept.done, 'wake')
})

test('an already aborted signal ends at once with gone and is not counted', async () => {
	const w = new ClOfferWaiters(8)
	const ac = new AbortController()
	ac.abort()
	assert.equal(await w.register('k', 5_000, ac.signal).done, 'gone')
	assert.equal(w.pending, 0)
})

test('release removes the waiter, leaves no timer behind and resolves nothing', () => {
	const w = new ClOfferWaiters(8)
	const r = w.register('k', 5_000)
	assert.equal(w.pending, 1)
	r.release()
	assert.equal(w.pending, 0)
	w.wake('k')
	assert.equal(w.pending, 0)
})

test('a bad cap is refused at construction', () => {
	assert.throws(() => new ClOfferWaiters(0))
	assert.throws(() => new ClOfferWaiters(1.5))
})
