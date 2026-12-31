/**
 * D010 C1 and C5 on the single-batch sender (clBlockSend.ts). The signer answers an isolated refusal on the withdraw lane
 * only. The sender must not wait, must not count a failure, must not change key, must POST the same key at most once per
 * process, and must write one alert line per key. Any other refusal keeps the existing behaviour.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createBlockSender, type BlockSendDeps, type OfferAnswer, type WithdrawSignerStatus } from './clBlockSend.js'
import type { WithdrawBatchRow } from './clWithdrawBatch.js'
import { classifyClWithdrawReply, classifyWithdrawStatusAnswer } from './clWithdrawSigner.js'
import { isIsolatedRefusal, offerReplyEvent } from './clSignerReplyMap.js'
import { createSignerProbes } from './clSignerProbe.js'

const KEY = 'vdr-withdraw:0xabc-synthetic'
const ROWS = [{ block: 2145390, withdrawalIndex: 1, to: '0x' + '11'.repeat(20), amountWei: 1n }] as unknown as readonly WithdrawBatchRow[]

function harness(answer: () => OfferAnswer) {
	const offers: string[] = []
	const statuses: string[] = []
	const logs: string[] = []
	let sleeps = 0
	const deps: BlockSendDeps = {
		paused: () => null,
		sendSettlement: async () => {},
		withdrawStatus: async (key) => {
			statuses.push(key)
			return 'UNKNOWN' as WithdrawSignerStatus
		},
		withdrawReady: async () => true,
		withdrawFunded: async () => true,
		offerWithdraw: async (batch) => {
			offers.push(batch.key)
			return answer() as OfferAnswer
		},
		sleep: async () => {
			sleeps += 1
		},
		log: (l) => logs.push(l),
	}
	return { send: createBlockSender(deps), offers, statuses, logs, sleeps: () => sleeps }
}

test('C1 an isolated refusal on the withdraw lane: one POST, no standby, outcome not accepted, one status read before the POST and none after', async () => {
	const h = harness(() => 'isolated')
	const out = await h.send({ lane: 'withdraw', key: KEY, rows: ROWS }, new AbortController().signal)
	assert.equal(h.offers.length, 1, 'one POST')
	assert.equal(h.sleeps(), 0, 'no standby sleep')
	assert.equal(h.statuses.length, 1, 'exactly one status read before the POST (the duplicate guard)')
	assert.equal(out, 'not_accepted', 'the block is not advanced; not counted as a failure either')
})

test('C1 the same key in the same process is not POSTED again, and the alert is written once per key', async () => {
	const h = harness(() => 'isolated')
	const signal = new AbortController().signal
	await h.send({ lane: 'withdraw', key: KEY, rows: ROWS }, signal)
	await h.send({ lane: 'withdraw', key: KEY, rows: ROWS }, signal)
	await h.send({ lane: 'withdraw', key: KEY, rows: ROWS }, signal)
	assert.equal(h.offers.length, 1, 'never a second POST for the same key')
	assert.equal(h.statuses.length, 3, 'the status read before each attempt is kept')
	assert.equal(h.logs.filter((l) => l.includes('outcome=isolated')).length, 1, 'one alert line for the key')
	for (const line of h.logs) assert.ok(!line.includes(KEY), 'the log carries only a key digest, never the full key')
})

test('C1 the alert names the block number and a key digest, never the full key or the rows', async () => {
	const h = harness(() => 'isolated')
	await h.send({ lane: 'withdraw', key: KEY, rows: ROWS }, new AbortController().signal)
	const line = h.logs.find((l) => l.includes('outcome=isolated')) ?? ''
	assert.ok(line.includes('2145390'), 'block number present')
	assert.ok(/[0-9a-f]{12}/.test(line), 'key digest present')
})

test('C5 an ordinary policy refusal keeps the existing path: it is not the isolated class and does not stop the sender at once', async () => {
	const h = harness(() => 'not_accepted')
	const out = await h.send({ lane: 'withdraw', key: KEY, rows: ROWS }, new AbortController().signal)
	assert.equal(h.logs.filter((l) => l.includes('outcome=isolated')).length, 0, 'not classed as isolated')
	assert.equal(out, 'not_accepted', 'unchanged outcome for a policy refusal')
})

test('C5 an unknown refusal reason keeps the existing path and is not classed as isolated', async () => {
	const h = harness(() => 'not_accepted')
	const out = await h.send({ lane: 'withdraw', key: KEY, rows: ROWS }, new AbortController().signal)
	assert.equal(h.logs.filter((l) => l.includes('outcome=isolated')).length, 0)
	assert.equal(out, 'not_accepted')
})

// ---- Raw JSON-RPC body through the real classification and event mapping (review items C1, C6, counter-examples, probe, status) ----
const RAW_KEY = '0x' + 'ab'.repeat(32)
const isolatedBody = (id: string, reason: unknown) =>
	JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32003, message: 'denied', data: reason === undefined ? undefined : { reason } } })

test('C1/C6 raw body: the signer answers -32003 reason isolated on the withdraw lane: the real classification and event mapping give no event, so no standby', () => {
	const cls = classifyClWithdrawReply(isolatedBody('r1', 'isolated'), 'r1', RAW_KEY)
	assert.equal(cls.code, -32003)
	assert.equal(cls.reason, 'isolated')
	assert.equal(offerReplyEvent({ lane: 'withdraw', key: RAW_KEY }, cls), null, 'the withdraw lane stands by for nothing')
})

test('counter-example: the same raw isolated body on the settlement lane keeps the immediate standby', () => {
	const cls = classifyClWithdrawReply(isolatedBody('r2', 'isolated'), 'r2', RAW_KEY)
	const event = offerReplyEvent({ lane: 'settlement', key: RAW_KEY }, cls)
	assert.ok(event !== null && event.type === 'fault', 'the settlement lane stands by at once: ' + JSON.stringify(event))
})

test('counter-example: a withdraw body with an unknown reason keeps the immediate standby', () => {
	const cls = classifyClWithdrawReply(isolatedBody('r3', 'something_else'), 'r3', RAW_KEY)
	const event = offerReplyEvent({ lane: 'withdraw', key: RAW_KEY }, cls)
	assert.ok(event !== null && event.type === 'fault', 'an unknown reason is not the isolation refusal: ' + JSON.stringify(event))
})

test('C5 the isolation predicate is exact: code -32003 with reason isolated only', () => {
	assert.equal(isIsolatedRefusal(-32003, 'isolated'), true)
	assert.equal(isIsolatedRefusal(-32003, 'isolated '), false)
	assert.equal(isIsolatedRefusal(-32002, 'isolated'), false)
	assert.equal(isIsolatedRefusal(-32003, undefined), false)
})

test('f the status read of the second gate: {-32003, other, isolated} returns the rows, and other text stays a signer fault', () => {
	const answerOf = (refusal: { code: number; reason: 'other'; detail: string }) => ({ kind: 'status', status: 'UNKNOWN', epoch: '1', refusal })
	assert.equal(classifyWithdrawStatusAnswer(answerOf({ code: -32003, reason: 'other', detail: 'isolated' }) as never), 'return_rows')
	assert.equal(classifyWithdrawStatusAnswer(answerOf({ code: -32003, reason: 'other', detail: 'some text' }) as never), 'signer_at_once')
})

test('probe path: a withdraw probe POST that meets the isolation refusal is one POST and returns; no second POST', async () => {
	let posts = 0
	const probes = createSignerProbes({
		status: async () => ({ category: 'wait' }),
		readiness: async () => ({ kind: 'unavailable', reason: 'none' }) as never,
		original: () => ({ key: RAW_KEY }),
		rebuild: () => ({ key: RAW_KEY }),
		postBody: async () => {
			posts += 1
			return { category: 'counted', code: -32003, reason: 'isolated' }
		},
	} as never)
	const ticket = { lane: 'withdraw', key: RAW_KEY, mode: 'intakeProbe' } as never
	const result = await probes.post(ticket, { mode: 'intakeProbe', target: { lane: 'withdraw', key: RAW_KEY }, reason: 'x' } as never, new AbortController().signal)
	assert.equal(result, 'returned')
	assert.equal(posts, 1, 'exactly one POST for the key')
})
