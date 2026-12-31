/**
 * Unit tests for the single-batch sender (clBlockSend.ts). Every dependency is an injected fake with synthetic values.
 * Sleeps return at once and no test waits on a real timer. A fake whose scripted statuses run out aborts the run and
 * reports UNAVAILABLE, so a wait loop cannot run forever; the test then fails on its own assertion.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import type { ClJobPayment } from './vdrPayoutSigner'
import type { WithdrawBatchRow } from './clWithdrawBatch'
import {
	BLOCK_SEND_DEFAULTS,
	createBlockSender,
	type BlockSendDeps,
	type SendableBatch,
	type WithdrawSignerStatus,
} from './clBlockSend.js'

type Step = Error | WithdrawSignerStatus
type Calls = {
	paused: number
	sendSettlement: number
	withdrawStatus: number
	withdrawReady: number
	withdrawFunded: number
	offerWithdraw: number
	sleep: number
}
type Over = {
	paused: () => string | null
	sendSettlement: (payment: ClJobPayment, signal: AbortSignal) => Promise<void>
	statuses: Step[]
	ready: boolean
	readyThrows: boolean
	funded: boolean
	offer: 'accepted' | 'not_accepted' | Error
	onSleep: (n: number, ac: AbortController) => void
}

const KEY = 'vdr-withdraw:0x' + 'ab'.repeat(32)
const ROWS: WithdrawBatchRow[] = [
	{ block: 100, idx: 0, to: '0x' + '11'.repeat(20), amountWei: 1_000_000_000_000_000_000n },
	{ block: 100, idx: 1, to: '0x' + '12'.repeat(20), amountWei: 2_500_000_000_000_000_000n },
]
const WD: SendableBatch = { lane: 'withdraw', key: KEY, rows: ROWS }
const WITHDRAW_DEPS: (keyof Calls)[] = ['withdrawStatus', 'withdrawReady', 'withdrawFunded', 'offerWithdraw', 'sleep']
const ALL_DEPS: (keyof Calls)[] = ['sendSettlement', ...WITHDRAW_DEPS]

function payment(tag: string): ClJobPayment {
	return {
		keyArray: 'synthetic-key-array',
		chainId: 224422,
		to: '0x' + '22'.repeat(20),
		data: '0x' + tag,
		value: '0',
		idempotencyKey: 'vdr-settle:' + tag,
		clSourceRows: [],
	} as unknown as ClJobPayment
}

function harness(over: Partial<Over> = {}, pollMs?: number) {
	const ac = new AbortController()
	const order: string[] = []
	const logs: string[] = []
	const offers: { key: string; rows: readonly WithdrawBatchRow[] }[] = []
	const settlements: ClJobPayment[] = []
	const totals: bigint[] = []
	const sleeps: number[] = []
	const calls: Calls = { paused: 0, sendSettlement: 0, withdrawStatus: 0, withdrawReady: 0, withdrawFunded: 0, offerWithdraw: 0, sleep: 0 }
	const queue: Step[] = [...(over.statuses ?? [])]
	let exhausted = false
	let inFlight = 0
	let maxInFlight = 0

	const tracked =
		<A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
		async (...args: A): Promise<R> => {
			inFlight += 1
			maxInFlight = Math.max(maxInFlight, inFlight)
			try {
				return await fn(...args)
			} finally {
				inFlight -= 1
			}
		}

	const deps: BlockSendDeps = {
		paused: () => {
			calls.paused += 1
			order.push('paused')
			return over.paused ? over.paused() : null
		},
		sendSettlement: tracked(async (p: ClJobPayment, s: AbortSignal) => {
			calls.sendSettlement += 1
			order.push('settle')
			settlements.push(p)
			if (over.sendSettlement) await over.sendSettlement(p, s)
		}),
		withdrawStatus: tracked(async (_key: string, _s: AbortSignal): Promise<WithdrawSignerStatus> => {
			calls.withdrawStatus += 1
			const next = queue.shift()
			if (next === undefined) {
				exhausted = true
				ac.abort()
				return 'UNAVAILABLE'
			}
			if (next instanceof Error) {
				order.push('status:throw')
				throw next
			}
			order.push('status:' + next)
			return next
		}),
		withdrawReady: tracked(async (_s: AbortSignal) => {
			calls.withdrawReady += 1
			order.push('ready')
			if (over.readyThrows) throw new Error('ready down')
			return over.ready ?? true
		}),
		withdrawFunded: tracked(async (total: bigint, _s: AbortSignal) => {
			calls.withdrawFunded += 1
			order.push('funded')
			totals.push(total)
			return over.funded ?? true
		}),
		offerWithdraw: tracked(async (batch: { key: string; rows: readonly WithdrawBatchRow[] }, _s: AbortSignal) => {
			calls.offerWithdraw += 1
			order.push('offer')
			offers.push(batch)
			const answer = over.offer ?? 'accepted'
			if (answer instanceof Error) throw answer
			return answer
		}),
		sleep: tracked(async (ms: number, _s: AbortSignal) => {
			calls.sleep += 1
			order.push('sleep:' + ms)
			sleeps.push(ms)
			over.onSleep?.(calls.sleep, ac)
			await Promise.resolve()
		}),
		log: (line: string) => {
			logs.push(line)
		},
	}

	const sender = createBlockSender(deps, pollMs === undefined ? {} : { withdrawPollMs: pollMs })
	return {
		ac,
		deps,
		sender,
		calls,
		order,
		logs,
		offers,
		settlements,
		totals,
		sleeps,
		exhausted: () => exhausted,
		maxInFlight: () => maxInFlight,
	}
}

test('paused: paused (not counted); aborted: not_accepted; no dependency other than paused is called', async () => {
	const paused = harness({ paused: () => 'stop' })
	assert.equal(await paused.sender({ lane: 'settlement', payment: payment('01') }, paused.ac.signal), 'paused')
	assert.equal(await paused.sender(WD, paused.ac.signal), 'paused')
	assert.equal(paused.calls.paused, 2)
	for (const name of ALL_DEPS) assert.equal(paused.calls[name], 0, 'paused case: ' + name)
	assert.equal(paused.logs.length, 0)

	const aborted = harness({})
	aborted.ac.abort()
	assert.equal(await aborted.sender({ lane: 'settlement', payment: payment('02') }, aborted.ac.signal), 'not_accepted')
	assert.equal(await aborted.sender(WD, aborted.ac.signal), 'not_accepted')
	assert.equal(aborted.calls.paused, 0)
	for (const name of ALL_DEPS) assert.equal(aborted.calls[name], 0, 'aborted case: ' + name)
	assert.equal(aborted.logs.length, 0)
})

test('settlement: accepted on signer acceptance, the same payment object is passed, no withdraw dependency is called', async () => {
	const h = harness({})
	const p = payment('03')
	assert.equal(await h.sender({ lane: 'settlement', payment: p }, h.ac.signal), 'accepted')
	assert.equal(h.settlements.length, 1)
	assert.equal(h.settlements[0], p)
	for (const name of WITHDRAW_DEPS) assert.equal(h.calls[name], 0, name)
	assert.equal(h.logs.length, 0)
})

test('settlement throw: not_accepted, one log line with the message cut to 120 characters, no withdraw dependency', async () => {
	const long = harness({
		sendSettlement: async () => {
			throw new Error('x'.repeat(200))
		},
	})
	assert.equal(await long.sender({ lane: 'settlement', payment: payment('04') }, long.ac.signal), 'not_accepted')
	assert.deepEqual(long.logs, ['[cl-send] lane=settlement outcome=error msg=' + 'x'.repeat(120)])
	for (const name of WITHDRAW_DEPS) assert.equal(long.calls[name], 0, name)

	const short = harness({
		sendSettlement: async () => {
			throw new Error('boom')
		},
	})
	assert.equal(await short.sender({ lane: 'settlement', payment: payment('05') }, short.ac.signal), 'not_accepted')
	assert.deepEqual(short.logs, ['[cl-send] lane=settlement outcome=error msg=boom'])
})

test('withdraw status SENT or MINED: accepted at once, no offer, no ready or funded read, no wait', async () => {
	for (const status of ['SENT', 'MINED'] as const) {
		const h = harness({ statuses: [status] })
		assert.equal(await h.sender(WD, h.ac.signal), 'accepted', status)
		assert.equal(h.calls.offerWithdraw, 0, status)
		assert.equal(h.calls.withdrawReady, 0, status)
		assert.equal(h.calls.withdrawFunded, 0, status)
		assert.equal(h.calls.sleep, 0, status)
		assert.equal(h.logs.length, 0, status)
	}
})

test('withdraw UNKNOWN: ready, funded and offer once each, then waits QUEUED, SIGNING, SENT; sleeps use withdrawPollMs', async () => {
	const h = harness({ statuses: ['UNKNOWN', 'QUEUED', 'SIGNING', 'SENT'] }, 1234)
	assert.equal(await h.sender(WD, h.ac.signal), 'accepted')
	assert.deepEqual(h.order, [
		'paused',
		'status:UNKNOWN',
		'ready',
		'funded',
		'offer',
		'paused',
		'sleep:1234',
		'status:QUEUED',
		'paused',
		'sleep:1234',
		'status:SIGNING',
		'paused',
		'sleep:1234',
		'status:SENT',
	])
	assert.equal(h.calls.withdrawStatus, 4)
	assert.equal(h.calls.withdrawReady, 1)
	assert.equal(h.calls.withdrawFunded, 1)
	assert.equal(h.calls.offerWithdraw, 1)
	assert.deepEqual(h.sleeps, [1234, 1234, 1234])
	assert.equal(h.exhausted(), false)
})

test('offer answered UNKNOWN: not_accepted; the next call offers again with the same key and the same rows object', async () => {
	const h = harness({ statuses: ['UNKNOWN', 'UNKNOWN', 'UNKNOWN', 'SENT'] })
	assert.equal(await h.sender(WD, h.ac.signal), 'not_accepted')
	assert.equal(h.offers.length, 1)
	assert.equal(await h.sender(WD, h.ac.signal), 'accepted')
	assert.equal(h.offers.length, 2)
	assert.equal(h.offers[0]!.key, KEY)
	assert.equal(h.offers[1]!.key, h.offers[0]!.key)
	assert.equal(h.offers[0]!.rows, ROWS)
	assert.equal(h.offers[1]!.rows, h.offers[0]!.rows)
	assert.equal(h.calls.withdrawStatus, 4)
	assert.equal(h.exhausted(), false)
})

test('withdraw accepted, never SENT or MINED, default budget: exactly 15 polls after the first read, then unknown; no second offer in the attempt', async () => {
	assert.equal(BLOCK_SEND_DEFAULTS.withdrawMaxPolls, 15)
	const h = harness({ statuses: ['UNKNOWN', ...Array.from({ length: 15 }, () => 'QUEUED' as const)] })
	assert.equal(await h.sender(WD, h.ac.signal), 'unknown')
	assert.equal(h.calls.withdrawStatus, 16, 'one read before the offer, then exactly 15 polls')
	assert.equal(h.calls.sleep, 15, 'one sleep before each poll')
	assert.equal(h.calls.offerWithdraw, 1, 'offered once in this attempt')
	assert.equal(h.calls.withdrawReady, 1)
	assert.equal(h.calls.withdrawFunded, 1)
	assert.deepEqual(h.sleeps, Array.from({ length: 15 }, () => BLOCK_SEND_DEFAULTS.withdrawPollMs))
	assert.equal(h.exhausted(), false, 'the scripted statuses were all consumed')
})

test('not ready or short of funds: deferred (not counted), nothing sent; refused offer or a failing dependency: not_accepted, nothing sent past the failing step', async () => {
	const notReady = harness({ statuses: ['UNKNOWN'], ready: false })
	assert.equal(await notReady.sender(WD, notReady.ac.signal), 'deferred')
	assert.equal(notReady.calls.withdrawFunded, 0)
	assert.equal(notReady.calls.offerWithdraw, 0)
	assert.equal(notReady.calls.sleep, 0)
	assert.equal(notReady.logs.length, 0)

	const short = harness({ statuses: ['UNKNOWN'], funded: false })
	assert.equal(await short.sender(WD, short.ac.signal), 'deferred')
	assert.deepEqual(short.totals, [3_500_000_000_000_000_000n])
	assert.equal(short.calls.offerWithdraw, 0)
	assert.equal(short.calls.sleep, 0)
	assert.deepEqual(short.logs, ['[cl-send] lane=withdraw outcome=shortfall key=f50aff07c489'])

	const readyThrows = harness({ statuses: ['UNKNOWN'], readyThrows: true })
	assert.equal(await readyThrows.sender(WD, readyThrows.ac.signal), 'not_accepted')
	assert.equal(readyThrows.calls.withdrawFunded, 0)
	assert.equal(readyThrows.calls.offerWithdraw, 0)
	assert.deepEqual(readyThrows.logs, ['[cl-send] lane=withdraw outcome=error msg=ready down'])

	const refused = harness({ statuses: ['UNKNOWN'], offer: 'not_accepted' })
	assert.equal(await refused.sender(WD, refused.ac.signal), 'not_accepted')
	assert.equal(refused.calls.offerWithdraw, 1)
	assert.equal(refused.calls.sleep, 0)
	assert.equal(refused.calls.withdrawStatus, 1)
	assert.equal(refused.logs.length, 0)

	const offerThrows = harness({ statuses: ['UNKNOWN'], offer: new Error('offer down') })
	assert.equal(await offerThrows.sender(WD, offerThrows.ac.signal), 'not_accepted')
	assert.equal(offerThrows.calls.sleep, 0)
	assert.equal(offerThrows.calls.withdrawStatus, 1)
	assert.deepEqual(offerThrows.logs, ['[cl-send] lane=withdraw outcome=error msg=offer down'])
})

test('QUEUED, SIGNING or STUCK on the first read: no send, waits, accepted on SENT', async () => {
	for (const first of ['QUEUED', 'SIGNING', 'STUCK'] as const) {
		const h = harness({ statuses: [first, 'SENT'] }, 500)
		assert.equal(await h.sender(WD, h.ac.signal), 'accepted', first)
		assert.equal(h.calls.offerWithdraw, 0, first)
		assert.equal(h.calls.withdrawReady, 0, first)
		assert.equal(h.calls.withdrawFunded, 0, first)
		assert.deepEqual(h.sleeps, [500], first)
		assert.equal(h.calls.withdrawStatus, 2, first)
	}
})

test('REVERTED on the first read or while waiting: not_accepted, no send, one log line', async () => {
	const first = harness({ statuses: ['REVERTED'] })
	assert.equal(await first.sender(WD, first.ac.signal), 'not_accepted')
	assert.deepEqual(first.logs, ['[cl-send] lane=withdraw outcome=reverted key=f50aff07c489'])
	assert.equal(first.calls.offerWithdraw, 0)
	assert.equal(first.calls.withdrawReady, 0)
	assert.equal(first.calls.sleep, 0)

	const waiting = harness({ statuses: ['QUEUED', 'REVERTED'] })
	assert.equal(await waiting.sender(WD, waiting.ac.signal), 'not_accepted')
	assert.deepEqual(waiting.logs, ['[cl-send] lane=withdraw outcome=reverted key=f50aff07c489'])
	assert.equal(waiting.calls.offerWithdraw, 0)
	assert.equal(waiting.calls.sleep, 1)
	assert.equal(waiting.calls.withdrawStatus, 2)
})

test('pause set during the wait: paused; abort during a sleep: not_accepted', async () => {
	let pauseCalls = 0
	const paused = harness({
		statuses: ['QUEUED', 'QUEUED'],
		paused: () => {
			pauseCalls += 1
			return pauseCalls >= 3 ? 'stop' : null
		},
	})
	assert.equal(await paused.sender(WD, paused.ac.signal), 'paused')
	assert.equal(paused.calls.offerWithdraw, 0)
	assert.equal(paused.calls.sleep, 1)
	assert.equal(paused.calls.withdrawStatus, 2)

	const aborted = harness({ statuses: ['QUEUED', 'SENT'], onSleep: (_n, ac) => ac.abort() })
	assert.equal(await aborted.sender(WD, aborted.ac.signal), 'not_accepted')
	assert.equal(aborted.calls.offerWithdraw, 0)
	assert.equal(aborted.calls.sleep, 1)
	assert.equal(aborted.calls.withdrawStatus, 1)
})

test('UNAVAILABLE while waiting, or a throwing status read (mapped to UNAVAILABLE): deferred, not counted, nothing offered; UNAVAILABLE on the first read: deferred', async () => {
	const waiting = harness({ statuses: ['QUEUED', 'UNAVAILABLE', new Error('status rpc down'), 'SENT'] }, 700)
	assert.equal(await waiting.sender(WD, waiting.ac.signal), 'deferred')
	assert.equal(waiting.calls.withdrawStatus, 2)
	assert.deepEqual(waiting.sleeps, [700])
	assert.equal(waiting.calls.offerWithdraw, 0)

	const first = harness({ statuses: ['UNAVAILABLE'] })
	assert.equal(await first.sender(WD, first.ac.signal), 'deferred')
	assert.equal(first.calls.withdrawReady, 0)
	assert.equal(first.calls.offerWithdraw, 0)
	assert.equal(first.calls.sleep, 0)
})

test('at most one dependency call is in flight at any time', async () => {
	const withdraw = harness({ statuses: ['UNKNOWN', 'QUEUED', 'SENT'] }, 10)
	assert.equal(await withdraw.sender(WD, withdraw.ac.signal), 'accepted')
	assert.equal(withdraw.maxInFlight(), 1)

	const settlement = harness({})
	assert.equal(await settlement.sender({ lane: 'settlement', payment: payment('06') }, settlement.ac.signal), 'accepted')
	assert.equal(settlement.maxInFlight(), 1)
})

test('withdrawPollMs outside a positive safe integer throws CL_BLOCK_SEND_OPTION when the sender is built', () => {
	const h = harness({})
	for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
		assert.throws(
			() => createBlockSender(h.deps, { withdrawPollMs: bad }),
			(e: unknown) => e instanceof Error && e.message === 'CL_BLOCK_SEND_OPTION',
			String(bad)
		)
	}
	assert.doesNotThrow(() => createBlockSender(h.deps, { withdrawPollMs: 1 }))
	assert.equal(BLOCK_SEND_DEFAULTS.withdrawPollMs, 2_000)
})

test('source: no synchronous file call, no timer, no environment read, and no import of the reporter', () => {
	const src = readFileSync(path.join(__dirname, 'clBlockSend.ts'), 'utf8')
	for (const banned of ['Sync(', 'setTimeout', 'setInterval', 'process.env', 'readFile', 'writeFile', 'validatorClRewardPayoutReporter']) {
		assert.equal(src.includes(banned), false, banned)
	}
})
