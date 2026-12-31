/**
 * D010 PM-01 3.5 A: the probe's leave gate. A STOP that lands after signing and before the first POST sends nothing. A STOP that lands
 * after a first -32002 reply and before the second POST sends only the first POST. Settlement probes run through postClJobProbe, withdraw
 * probes through postClWithdrawProbe, both over synthetic fake sends. No socket, chain or file access.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { CL_WITHDRAW_CHAIN_ID, withdrawBusinessKey, type WithdrawBatchRow } from './clWithdrawBatch'
import type { WithdrawIntentRecord } from './clWithdrawIntents'
import { postClWithdrawProbe } from './clWithdrawSigner'
import { SignerStandbyRefused } from './clSignerStandbyRuntime'
import { buildClJobPayment, postClJobProbe, type ClOfferSend } from './vdrPayoutSigner'

const VDR = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const POOL = '0x32bE583C8e778FFfC5107BF34820c2B225336201'
const PROJECT = '0x12621b7b90d2a8b1911eEA9B1755C78D7D213464'
const KEY_ARRAY = 'test-key-array'
const ROWS: WithdrawBatchRow[] = [
	{ block: 2_200_000, idx: 3, to: POOL, amountWei: 5n * 10n ** 17n },
	{ block: 2_200_000, idx: 4, to: PROJECT, amountWei: 25n * 10n ** 16n },
]
const RECORD: WithdrawIntentRecord = {
	key: withdrawBusinessKey(CL_WITHDRAW_CHAIN_ID, VDR, ROWS),
	rows: ROWS,
	status: 'OPEN',
	unknownRun: 0,
	reverts: 0,
	revertHash: null,
}
const hashOf = (n: number) => '0x' + n.toString(16).padStart(64, '0')
const SETTLE_PAYMENT = buildClJobPayment({
	keyArray: KEY_ARRAY,
	to: VDR,
	guardianIds: [1n],
	amounts: [1n],
	eventKeys: [hashOf(7)],
	clSourceRows: [{ blockNumber: 2_200_000, withdrawalIndex: 3, beneficiary: POOL }],
})

/** A -32002 generation conflict for the request id carried in the body. */
function conflictFor(body: Buffer): string {
	const id = (JSON.parse(body.toString('utf8')) as { id: string }).id
	return JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32002, message: 'generation conflict' } })
}

/** A standby gate that the test flips. Throws the same class the real gate throws. */
function gate(state: { stop: boolean }): () => void {
	return () => {
		if (state.stop) throw new SignerStandbyRefused()
	}
}

test('P1 settlement probe: a STOP after signing and before the first POST sends nothing', async () => {
	const state = { stop: false }
	let posts = 0
	const send: ClOfferSend = async (body, beforePost) => {
		state.stop = true // the STOP lands while the request is being signed
		beforePost() // the leave gate runs here, before the request leaves
		posts += 1
		return conflictFor(body)
	}
	const reply = await postClJobProbe(send, SETTLE_PAYMENT, gate(state))
	assert.equal(posts, 0, 'a POST left after STOP')
	assert.notEqual(reply.category, 'accepted')
})

test('P2 settlement probe: a STOP after a first -32002 reply and before the second POST sends only the first POST', async () => {
	const state = { stop: false }
	let posts = 0
	const send: ClOfferSend = async (body, beforePost) => {
		beforePost()
		posts += 1
		if (posts === 1) {
			state.stop = true // the STOP lands after the first reply and before the retry
			return conflictFor(body)
		}
		return JSON.stringify({ jsonrpc: '2.0', id: 'unused', result: {} })
	}
	const reply = await postClJobProbe(send, SETTLE_PAYMENT, gate(state))
	assert.equal(posts, 1, 'the second POST left after STOP, or the first POST did not leave')
	assert.notEqual(reply.category, 'accepted')
})

test('P3 withdraw probe: a STOP after signing and before the first POST sends nothing', async () => {
	const state = { stop: false }
	let posts = 0
	const send: ClOfferSend = async (body, beforePost) => {
		state.stop = true
		beforePost()
		posts += 1
		return conflictFor(body)
	}
	const reply = await postClWithdrawProbe(send, KEY_ARRAY, VDR, RECORD, gate(state))
	assert.equal(posts, 0, 'a POST left after STOP')
	assert.notEqual(reply.category, 'accepted')
})

test('P4 withdraw probe: a STOP after a first -32002 reply and before the second POST sends only the first POST', async () => {
	const state = { stop: false }
	let posts = 0
	const send: ClOfferSend = async (body, beforePost) => {
		beforePost()
		posts += 1
		if (posts === 1) {
			state.stop = true
			return conflictFor(body)
		}
		return JSON.stringify({ jsonrpc: '2.0', id: 'unused', result: {} })
	}
	const reply = await postClWithdrawProbe(send, KEY_ARRAY, VDR, RECORD, gate(state))
	assert.equal(posts, 1, 'the second POST left after STOP, or the first POST did not leave')
	assert.notEqual(reply.category, 'accepted')
})
