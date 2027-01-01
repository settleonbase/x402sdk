/**
 * Single-batch sender (clBlockSend.ts) under addendum 2208: the five-field offer reply decides every verdict, and the sender
 * never reads the signer's status (no read before an offer, after a timeout, or after a delivery).
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createBlockSender, CL_WITHDRAW_POST_TIMEOUT_MS, guardSendAcrossStop, SIGNER_WITHDRAW_WAIT_MS, type BlockSendDeps, type WithdrawOfferReply } from './clBlockSend.js'
import type { WithdrawBatchRow } from './clWithdrawBatch.js'

const KEY = 'vdr-withdraw:0xabc-synthetic'
const ROWS = [{ block: 2145390, withdrawalIndex: 1, to: '0x' + '11'.repeat(20), amountWei: 1n }] as unknown as readonly WithdrawBatchRow[]
const WD = { lane: 'withdraw' as const, key: KEY, rows: ROWS }
const PAYMENT = { synthetic: true, idempotencyKey: 'synthetic-settlement-key' } as never

type Over = {
	reply?: WithdrawOfferReply | (() => WithdrawOfferReply)
	ready?: boolean
	readyThrows?: boolean
	funded?: boolean
	paused?: string | null
	settlementThrows?: 'before' | 'after' | null
	offerThrows?: Error
	settlementReply?: WithdrawOfferReply
}

const signal = (): AbortSignal => new AbortController().signal

function harness(over: Over = {}) {
	const offers: Array<{ key: string; rows: readonly WithdrawBatchRow[] }> = []
	const settlements: unknown[] = []
	const logs: string[] = []
	const calls = { paused: 0, ready: 0, funded: 0, offer: 0, settlement: 0 }
	let inFlight = 0
	let maxInFlight = 0
	const tracked = async <T,>(fn: () => Promise<T>): Promise<T> => {
		inFlight += 1
		maxInFlight = Math.max(maxInFlight, inFlight)
		try {
			await new Promise((resolve) => setImmediate(resolve))
			return await fn()
		} finally {
			inFlight -= 1
		}
	}
	const deps: BlockSendDeps = {
		paused: () => {
			calls.paused += 1
			return over.paused ?? null
		},
		sendSettlement: (payment) => tracked(async () => {
			calls.settlement += 1
			settlements.push(payment)
			if (over.settlementThrows === 'before') throw new Error('signer said no. '.repeat(20))
			if (over.settlementThrows === 'after') throw Object.assign(new Error('socket reset'), { clTls: { method: 'POST', phase: 'response', code: 'ECONNRESET', written: true } })
			return over.settlementReply ?? { kind: 'settled' }
		}),
		withdrawReady: () => tracked(async () => {
			calls.ready += 1
			if (over.readyThrows) throw new Error('ready read failed')
			return over.ready ?? true
		}),
		withdrawFunded: () => tracked(async () => {
			calls.funded += 1
			return over.funded ?? true
		}),
		offerWithdraw: (batch) => tracked(async () => {
			calls.offer += 1
			offers.push(batch)
			if (over.offerThrows) throw over.offerThrows
			const r = over.reply
			return typeof r === 'function' ? r() : (r ?? { kind: 'settled' })
		}),
		log: (line) => logs.push(line),
	}
	return { send: createBlockSender(deps), offers, settlements, logs, calls, maxInFlight: () => maxInFlight }
}

test('paused: returns paused, nothing is called, and nothing is counted; aborted: not_accepted, nothing is called', async () => {
	const h = harness({ paused: 'standby' })
	assert.equal(await h.send(WD, signal()), 'paused')
	assert.equal(h.calls.ready + h.calls.offer, 0)
	assert.equal(h.logs.length, 0)
	const aborted = harness()
	const ac = new AbortController()
	ac.abort()
	assert.equal(await aborted.send(WD, ac.signal), 'not_accepted')
	assert.equal(aborted.calls.offer, 0)
})

test('settlement accepted on the signer reply: the same payment object is passed, no withdraw dependency is called', async () => {
	const h = harness()
	assert.equal(await h.send({ lane: 'settlement', payment: PAYMENT }, signal()), 'accepted')
	assert.equal(h.settlements.length, 1)
	assert.equal(h.settlements[0], PAYMENT)
	assert.equal(h.calls.ready + h.calls.offer, 0)
})

test('settlement FAILED: not_accepted, counted, no withdraw dependency; PENDING timeout: unknown; PENDING stop: deferred, not counted (D.2)', async () => {
	const failed = harness({ settlementReply: { kind: 'failed', reason: 'held' } })
	assert.equal(await failed.send({ lane: 'settlement', payment: PAYMENT }, signal()), 'not_accepted')
	assert.ok(failed.logs[0]!.includes('lane=settlement') && failed.logs[0]!.includes('outcome=failed'))
	assert.equal(failed.calls.ready + failed.calls.offer, 0)
	const timeout = harness({ settlementReply: { kind: 'pending', reason: 'timeout' } })
	assert.equal(await timeout.send({ lane: 'settlement', payment: PAYMENT }, signal()), 'unknown')
	const stop = harness({ settlementReply: { kind: 'pending', reason: 'stop' } })
	assert.equal(await stop.send({ lane: 'settlement', payment: PAYMENT }, signal()), 'deferred')
	assert.equal(stop.logs.length, 0)
})

test('settlement throw before any byte left: not_accepted; after bytes left: unknown; the message is cut to 120 characters', async () => {
	const before = harness({ settlementThrows: 'before' })
	assert.equal(await before.send({ lane: 'settlement', payment: PAYMENT }, signal()), 'not_accepted')
	assert.equal(before.logs.length, 1)
	// The 120-character cut applies to the message text after 'msg=', not to the log prefix.
	assert.equal(before.logs[0]!.split('msg=')[1], 'signer said no. '.repeat(20).slice(0, 120))
	const after = harness({ settlementThrows: 'after' })
	assert.equal(await after.send({ lane: 'settlement', payment: PAYMENT }, signal()), 'unknown')
	assert.ok(after.logs[0]!.includes('outcome=unknown'))
})

test('withdraw SETTLED: accepted at once, one offer, no log line', async () => {
	const h = harness({ reply: { kind: 'settled' } })
	assert.equal(await h.send(WD, signal()), 'accepted')
	assert.equal(h.offers.length, 1)
	assert.equal(h.offers[0]!.key, KEY)
	assert.equal(h.logs.length, 0)
})

test('withdraw FAILED with reason held, skipped, reverted, cancelled or refused: not_accepted, counted, one log line each, the key is digested', async () => {
	for (const reason of ['held', 'skipped', 'reverted', 'cancelled', 'refused']) {
		const h = harness({ reply: { kind: 'failed', reason } })
		assert.equal(await h.send(WD, signal()), 'not_accepted', reason)
		assert.equal(h.logs.length, 1, reason)
		assert.ok(h.logs[0]!.includes(`outcome=failed`), reason)
		assert.ok(!h.logs[0]!.includes(KEY), reason)
		assert.equal(h.calls.offer, 1, reason)
	}
})

test('offerWithdraw throws before any byte left: not_accepted, one offer, and the log carries the message', async () => {
	const h = harness({ offerThrows: new Error('offer down') })
	assert.equal(await h.send(WD, signal()), 'not_accepted')
	assert.equal(h.calls.offer, 1)
	assert.deepEqual(h.logs, [`[cl-send] lane=withdraw outcome=error key=${h.logs[0]!.split('key=')[1]!.split(' ')[0]} msg=offer down`])
})

test('withdraw refused, including the old-format ACCEPTED: not_accepted, counted, one offer', async () => {
	const h = harness({ reply: { kind: 'refused', reason: 'old-format ACCEPTED is not a success' } })
	assert.equal(await h.send(WD, signal()), 'not_accepted')
	assert.equal(h.logs.length, 1)
	assert.ok(h.logs[0]!.includes('outcome=refused'))
	assert.equal(h.calls.offer, 1)
})

test('withdraw PENDING with reason timeout or busy: unknown, counted, one offer, and no second call in the same attempt', async () => {
	for (const reason of ['timeout', 'busy'] as const) {
		const h = harness({ reply: { kind: 'pending', reason } })
		assert.equal(await h.send(WD, signal()), 'unknown', reason)
		assert.equal(h.calls.offer, 1, reason)
		assert.equal(h.calls.ready, 1, 'readiness is read once, before the offer')
		assert.equal(h.calls.funded, 1, 'funding is read once, before the offer')
		assert.ok(h.logs[0]!.includes(`reason=${reason}`), reason)
	}
})

test('withdraw PENDING with reason stop, locked, shutdown or listener: deferred, not counted, one offer, no log line', async () => {
	for (const reason of ['stop', 'locked', 'shutdown', 'listener'] as const) {
		const h = harness({ reply: { kind: 'pending', reason } })
		assert.equal(await h.send(WD, signal()), 'deferred', reason)
		assert.equal(h.calls.offer, 1, reason)
		assert.equal(h.logs.length, 0, reason)
	}
})

test('withdraw deferred reply: deferred, not counted', async () => {
	const h = harness({ reply: { kind: 'deferred' } })
	assert.equal(await h.send(WD, signal()), 'deferred')
	assert.equal(h.logs.length, 0)
})

test('readiness not met: deferred, nothing is offered, and funding is not read', async () => {
	const h = harness({ ready: false })
	assert.equal(await h.send(WD, signal()), 'deferred')
	assert.equal(h.calls.offer, 0)
	assert.equal(h.calls.funded, 0)
})

test('balance not covered: deferred, nothing is offered, one shortfall line', async () => {
	const h = harness({ funded: false })
	assert.equal(await h.send(WD, signal()), 'deferred')
	assert.equal(h.calls.offer, 0)
	assert.equal(h.logs.length, 1)
	assert.ok(h.logs[0]!.includes('outcome=shortfall'))
})

test('readiness read throws before any byte left: not_accepted, nothing is offered', async () => {
	const h = harness({ readyThrows: true })
	assert.equal(await h.send(WD, signal()), 'not_accepted')
	assert.equal(h.calls.offer, 0)
	assert.ok(h.logs[0]!.includes('outcome=error'))
})

test('isolated: not_accepted; the same key is never offered again in this process, and the alert is written once', async () => {
	const h = harness({ reply: { kind: 'isolated' } })
	assert.equal(await h.send(WD, signal()), 'not_accepted')
	assert.equal(await h.send(WD, signal()), 'not_accepted')
	assert.equal(await h.send(WD, signal()), 'not_accepted')
	assert.equal(h.calls.offer, 1, 'the isolated key was offered again')
	assert.equal(h.logs.filter((l) => l.includes('outcome=isolated')).length, 1, 'one alert line for the key')
	for (const line of h.logs) assert.ok(!line.includes(KEY), 'the log carries only a key digest')
})

test('after a refusal the next call offers again with the same key and the same rows object', async () => {
	let n = 0
	const h = harness({ reply: () => (n++ === 0 ? { kind: 'refused', reason: 'synthetic' } : { kind: 'settled' }) })
	assert.equal(await h.send(WD, signal()), 'not_accepted')
	assert.equal(await h.send(WD, signal()), 'accepted')
	assert.equal(h.offers.length, 2)
	assert.equal(h.offers[0]!.key, h.offers[1]!.key)
	assert.equal(h.offers[0]!.rows, h.offers[1]!.rows)
})

test('at most one dependency call is in flight at any time', async () => {
	const withdraw = harness({ reply: { kind: 'pending', reason: 'timeout' } })
	assert.equal(await withdraw.send(WD, signal()), 'unknown')
	assert.equal(withdraw.maxInFlight(), 1)

	const settlement = harness({})
	assert.equal(await settlement.send({ lane: 'settlement', payment: PAYMENT }, signal()), 'accepted')
	assert.equal(settlement.maxInFlight(), 1)
})

test('time limits: the signer waits 90 s and the CL POST waits 120 s, so the signer answers first', () => {
	assert.equal(SIGNER_WITHDRAW_WAIT_MS, 90_000)
	assert.equal(CL_WITHDRAW_POST_TIMEOUT_MS, 120_000)
	assert.ok(CL_WITHDRAW_POST_TIMEOUT_MS > SIGNER_WITHDRAW_WAIT_MS)
})

test('source: no synchronous file call, no timer, no environment read, and no import of the reporter', () => {
	const src = readFileSync(path.join(__dirname, 'clBlockSend.ts'), 'utf8')
	for (const banned of ['Sync(', 'setTimeout', 'setInterval', 'process.env', 'readFile', 'writeFile', 'validatorClRewardPayoutReporter']) {
		assert.equal(src.includes(banned), false, banned)
	}
})

test('source: no status read and no polling state in the sender (addendum 2208 D.1)', () => {
	const src = readFileSync(path.join(__dirname, 'clBlockSend.ts'), 'utf8')
	for (const banned of ['withdrawStatus', 'statusOf', 'afterTimeout', 'withdrawPollMs']) {
		assert.equal(src.includes(banned), false, banned)
	}
})

test('guardSendAcrossStop (addendum 2208 item 2): a moved mark defers a not_accepted, unknown or thrown send; accepted, paused and deferred stand; an unmoved mark keeps the verdict; an aborted send keeps its verdict', async () => {
	const signal = new AbortController().signal
	const cases: Array<[verdict: 'accepted' | 'not_accepted' | 'paused' | 'unknown' | 'deferred', moved: boolean, want: string]> = [
		['not_accepted', true, 'deferred'], ['unknown', true, 'deferred'],
		['accepted', true, 'accepted'], ['paused', true, 'paused'], ['deferred', true, 'deferred'],
		['not_accepted', false, 'not_accepted'], ['unknown', false, 'unknown'],
	]
	for (const [verdict, moved, want] of cases) {
		let marks = 'a'
		const send = guardSendAcrossStop(async () => { if (moved) marks = 'b'; return verdict }, () => marks)
		assert.equal(await send(undefined as never, signal), want, `${verdict} moved=${moved}`)
	}
	let thrown = 'a'
	const thrower = guardSendAcrossStop(async () => { thrown = 'b'; throw new Error('socket closed') }, () => thrown)
	assert.equal(await thrower(undefined as never, signal), 'deferred')
	let unmovedThrow = 'a'
	const plainThrow = guardSendAcrossStop(async () => { throw new Error('boom') }, () => unmovedThrow)
	await assert.rejects(plainThrow(undefined as never, signal), /boom/)
	const ctl = new AbortController()
	let aborted = 'a'
	const aborting = guardSendAcrossStop(async () => { aborted = 'b'; ctl.abort(); return 'not_accepted' }, () => aborted)
	assert.equal(await aborting(undefined as never, ctl.signal), 'not_accepted')
})
