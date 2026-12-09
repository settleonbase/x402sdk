import assert from 'node:assert/strict'
import test from 'node:test'
import { withdrawBusinessKey, type WithdrawBatchRow } from './clWithdrawBatch.js'
import * as intents from './clWithdrawIntents.js'
import type { WithdrawIntentRecord } from './clWithdrawIntents.js'

// The check is looked up on the module when a test runs, not imported by name. A tree that predates the check then fails each assertion
// below at run time, instead of the whole file failing to compile. The assertions are unchanged.
function assertRebuiltWithdrawIdentity(record: WithdrawIntentRecord, chainId: number, vdr: string): void {
	const check: unknown = Reflect.get(intents, 'assertRebuiltWithdrawIdentity')
	if (typeof check !== 'function') assert.fail('clWithdrawIntents does not export assertRebuiltWithdrawIdentity')
	Reflect.apply(check, intents, [record, chainId, vdr])
}

const CHAIN = 224422
const VDR = '0x1111111111111111111111111111111111111111'
const ROWS: WithdrawBatchRow[] = [
	{ block: 10, idx: 0, to: '0x2222222222222222222222222222222222222222', amountWei: 5n },
	{ block: 11, idx: 1, to: '0x3333333333333333333333333333333333333333', amountWei: 7n },
]

function recordOf(rows: WithdrawBatchRow[], key = withdrawBusinessKey(CHAIN, VDR, rows)): WithdrawIntentRecord {
	return { key, rows, status: 'OPEN', unknownRun: 0, reverts: 0, revertHash: null }
}

test('a withdraw record whose key is the business key of its rows rebuilds with the same identity', () => {
	assert.doesNotThrow(() => assertRebuiltWithdrawIdentity(recordOf(ROWS), CHAIN, VDR))
})

test('a withdraw record whose rows no longer give its key is refused before any probe POST', () => {
	const key = withdrawBusinessKey(CHAIN, VDR, ROWS)
	const changed = recordOf([ROWS[0], { ...ROWS[1], amountWei: 8n }], key)
	assert.throws(() => assertRebuiltWithdrawIdentity(changed, CHAIN, VDR), /differs from its original payment identity/)
})

test('a withdraw record checked against another chain is refused before any probe POST', () => {
	assert.throws(() => assertRebuiltWithdrawIdentity(recordOf(ROWS), CHAIN + 1, VDR), /differs from its original payment identity/)
})
