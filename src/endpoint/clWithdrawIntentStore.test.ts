import assert from 'node:assert/strict'
import test from 'node:test'
import { ethers } from 'ethers'
import { CL_WITHDRAW_CHAIN_ID, withdrawBusinessKey, type WithdrawBatchRow } from './clWithdrawBatch'
import { WithdrawIntentStore } from './clWithdrawIntentStore'

const VDR = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const POOL = '0x32bE583C8e778FFfC5107BF34820c2B225336201'
const PROJECT = '0x12621b7b90d2a8b1911eEA9B1755C78D7D213464'
const ROW: WithdrawBatchRow = { block: 2_200_000, idx: 3, to: POOL, amountWei: 5n * 10n ** 17n }
const NEXT_ROW: WithdrawBatchRow = { block: 2_200_000, idx: 4, to: PROJECT, amountWei: 25n * 10n ** 16n }
const TX_HASH = '0x' + 'ab'.repeat(32)

function makeStore(): WithdrawIntentStore {
	return new WithdrawIntentStore(CL_WITHDRAW_CHAIN_ID, VDR)
}

test('an opened intent uses the established business key and returns isolated normalized snapshots', () => {
	const store = makeStore()
	const mutableInput = [{ ...ROW, to: POOL.toLowerCase() }]
	const record = store.appendOpen(mutableInput)
	assert.equal(record.key, withdrawBusinessKey(CL_WITHDRAW_CHAIN_ID, VDR, mutableInput))
	assert.equal(record.status, 'OPEN')
	assert.equal(record.rows[0]!.to, ethers.getAddress(POOL))
	mutableInput[0]!.block += 1
	;(record.rows as WithdrawBatchRow[])[0]!.idx = 99
	const found = store.get(record.key)!
	assert.equal(found.rows[0]!.block, ROW.block)
	assert.equal(found.rows[0]!.idx, ROW.idx)
	;(found.rows as WithdrawBatchRow[])[0]!.idx = 100
	assert.equal(store.unfinished()[0]!.rows[0]!.idx, ROW.idx)
})

test('an intent rejects empty, oversized, out-of-order, and invalid-address batches before taking ownership', () => {
	const store = makeStore()
	assert.throws(() => store.appendOpen([]), /WITHDRAW_INTENT_ROW_COUNT/)
	assert.throws(() => store.appendOpen([{ ...ROW, idx: 4 }, { ...ROW, idx: 3 }]), /WITHDRAW_ROWS_NOT_STRICTLY_ASCENDING/)
	assert.throws(() => store.appendOpen([{ ...ROW, to: 'not-an-address' }]), /invalid address/i)
	const oversized = Array.from({ length: 51 }, (_, idx) => ({ ...ROW, idx }))
	assert.throws(() => store.appendOpen(oversized), /WITHDRAW_INTENT_ROW_COUNT/)
	assert.equal(store.unfinished().length, 0)
})

test('source rows have one unfinished owner and are reusable after a returned intent closes', () => {
	const store = makeStore()
	const first = store.appendOpen([ROW])
	assert.throws(() => store.appendOpen([ROW, NEXT_ROW]), /WITHDRAW_INTENT_ROW_OWNED/)
	assert.deepEqual(store.close(first.key, 'returned'), { ...first, status: 'CLOSED', outcome: 'returned' })
	const next = store.appendOpen([ROW, NEXT_ROW])
	assert.equal(next.status, 'OPEN')
	assert.equal(store.unfinished().length, 1)
	assert.throws(() => store.appendOpen([ROW]), /WITHDRAW_INTENT_EXISTS/)
})

test('a mined intent keeps ownership until booked and accepts only an idempotent matching hash', () => {
	const store = makeStore()
	const opened = store.appendOpen([ROW])
	const mined = store.markMined(opened.key, TX_HASH)
	assert.deepEqual(mined, { ...opened, status: 'MINED_UNBOOKED', txHash: TX_HASH })
	assert.deepEqual(store.markMined(opened.key, '0x' + 'AB'.repeat(32)), mined)
	assert.throws(() => store.markMined(opened.key, '0x' + 'cd'.repeat(32)), /WITHDRAW_INTENT_TX_HASH_CONFLICT/)
	assert.throws(() => store.appendOpen([ROW, NEXT_ROW]), /WITHDRAW_INTENT_ROW_OWNED/)
	assert.throws(() => store.close(opened.key, 'returned'), /WITHDRAW_INTENT_TRANSITION_INVALID/)
	const booked = store.close(opened.key, 'booked')
	assert.deepEqual(booked, { key: opened.key, rows: opened.rows, status: 'CLOSED', outcome: 'booked' })
	assert.deepEqual(store.unfinished(), [])
	assert.equal(store.get(opened.key)?.status, 'CLOSED')
	const next = store.appendOpen([ROW, NEXT_ROW])
	assert.equal(next.status, 'OPEN')
	assert.throws(() => store.appendOpen([ROW]), /WITHDRAW_INTENT_EXISTS/)
})

test('only an OPEN intent can be marked not handed off or returned, and close is idempotent by outcome', () => {
	const store = makeStore()
	const opened = store.appendOpen([ROW])
	assert.throws(() => store.close(opened.key, 'booked'), /WITHDRAW_INTENT_TRANSITION_INVALID/)
	assert.deepEqual(store.close(opened.key, 'not_handed_off'), { ...opened, status: 'CLOSED', outcome: 'not_handed_off' })
	assert.deepEqual(store.close(opened.key, 'not_handed_off'), { ...opened, status: 'CLOSED', outcome: 'not_handed_off' })
	assert.throws(() => store.close(opened.key, 'returned'), /WITHDRAW_INTENT_OUTCOME_CONFLICT/)
	assert.throws(() => store.markMined(opened.key, TX_HASH), /WITHDRAW_INTENT_TRANSITION_INVALID/)
	assert.throws(() => store.close('missing', 'returned'), /WITHDRAW_INTENT_UNKNOWN/)
})

test('a MINED_UNBOOKED record requires a legal transaction hash', () => {
	const store = makeStore()
	const opened = store.appendOpen([ROW])
	assert.throws(() => store.markMined(opened.key, 'not-a-hash'), /WITHDRAW_INTENT_TX_HASH_INVALID/)
	assert.throws(() => store.markMined(opened.key, '0x' + '00'.repeat(32)), /WITHDRAW_INTENT_TX_HASH_INVALID/)
	assert.equal(store.get(opened.key)?.status, 'OPEN')
})
