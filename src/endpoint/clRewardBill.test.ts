import assert from 'node:assert/strict'
import test from 'node:test'
import { gweiToWei, parseBillForProxy, withdrawalEventKeyFor } from './clRewardBill'
import { withdrawalEventKey } from './vdrDualCursor'

const VDR = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const BLOCK = 2199552

// REAL-INPUT: the withdrawal line of block 0x219000 (2199552) that the locked rpc1.json carries, copied field for field.
const REAL_ROW = {
	index: '0x218085e',
	validatorIndex: '0x88f',
	address: '0xc71e246dd78b37c2fabc905d340932f28f503433',
	amount: '0x307907',
}
const GOLDEN_KEY = '0xf5df852f4504d15a1ddc9954a2588c3232177abadeb06db0510db054d5edd113'

// FIXTURE-SYNTHETIC: a withdrawal to an address that is not the VDR proxy. Used only to exercise the proxy filter.
const SYNTH_OTHER = {
	index: '0x1',
	validatorIndex: '0x2',
	address: '0x000000000000000000000000000000000000dead',
	amount: '0x10',
}

test('real locked row: index, validator, gwei-to-wei amount and event key match the golden values', () => {
	const r = parseBillForProxy({ withdrawals: [REAL_ROW] }, BLOCK, VDR)
	assert.equal(r.undecided, null)
	assert.equal(r.total, 1)
	assert.equal(r.nonProxy, 0)
	assert.deepEqual(r.excluded, [])
	assert.equal(r.proxyRows.length, 1)
	const row = r.proxyRows[0]!
	assert.equal(row.withdrawalIndex, 35129438)
	assert.equal(row.validatorIndex, 2191)
	assert.equal(row.amountWei, 3176711000000000n)
	assert.equal(row.eventKey, GOLDEN_KEY)
	assert.equal(row.blockNumber, BLOCK)
})

test('withdrawals to other addresses are skipped and counted, never paid', () => {
	const r = parseBillForProxy({ withdrawals: [REAL_ROW, SYNTH_OTHER] }, BLOCK, VDR)
	assert.equal(r.undecided, null)
	assert.equal(r.total, 2)
	assert.equal(r.nonProxy, 1)
	assert.equal(r.proxyRows.length, 1)
	assert.equal(r.proxyRows[0]!.eventKey, GOLDEN_KEY)
})

test('address match is case-insensitive against the registered proxy', () => {
	const upper = { ...REAL_ROW, address: REAL_ROW.address.toUpperCase().replace('0X', '0x') }
	const r = parseBillForProxy({ withdrawals: [upper] }, BLOCK, VDR.toLowerCase())
	assert.equal(r.proxyRows.length, 1)
	assert.equal(r.nonProxy, 0)
})

test('a zero-amount proxy withdrawal is excluded with zero_amount and does not make the block undecided', () => {
	const zero = { ...REAL_ROW, index: '0x2', amount: '0x0' }
	const r = parseBillForProxy({ withdrawals: [zero] }, BLOCK, VDR)
	assert.equal(r.undecided, null)
	assert.equal(r.proxyRows.length, 0)
	assert.equal(r.excluded.length, 1)
	assert.equal(r.excluded[0]!.reason, 'zero_amount')
	assert.equal(r.excluded[0]!.eventKey, withdrawalEventKeyFor(BLOCK, 2))
})

test('a proxy row with a missing validator index makes the block undecided', () => {
	const bad = { ...REAL_ROW, validatorIndex: undefined }
	const r = parseBillForProxy({ withdrawals: [bad] }, BLOCK, VDR)
	assert.equal(r.undecided, 'withdrawal_without_usable_indexes')
	assert.equal(r.proxyRows.length, 0)
})

test('a negative index makes the block undecided', () => {
	const bad = { ...REAL_ROW, index: '-1' }
	const r = parseBillForProxy({ withdrawals: [bad] }, BLOCK, VDR)
	assert.equal(r.undecided, 'withdrawal_without_usable_indexes')
})

test('parsing stops at the first undecided line, so later lines are not counted', () => {
	const bad = { ...REAL_ROW, validatorIndex: undefined }
	const r = parseBillForProxy({ withdrawals: [bad, REAL_ROW] }, BLOCK, VDR)
	assert.equal(r.undecided, 'withdrawal_without_usable_indexes')
	assert.equal(r.total, 1)
	assert.equal(r.proxyRows.length, 0)
})

test('the same withdrawal index twice in one block is undecided, not paid twice', () => {
	const r = parseBillForProxy({ withdrawals: [REAL_ROW, REAL_ROW] }, BLOCK, VDR)
	assert.equal(r.undecided, 'duplicate_withdrawal_index')
	assert.equal(r.proxyRows.length, 1)
})

test('a malformed amount is undecided and is never read as zero', () => {
	const bad = { ...REAL_ROW, amount: 'xyz' }
	const r = parseBillForProxy({ withdrawals: [bad] }, BLOCK, VDR)
	assert.equal(r.undecided, 'malformed_withdrawal')
	assert.deepEqual(r.excluded, [])
	assert.equal(r.proxyRows.length, 0)
})

test('a missing or non-array withdrawal list is block_unreadable', () => {
	assert.equal(parseBillForProxy(null, BLOCK, VDR).undecided, 'block_unreadable')
	assert.equal(parseBillForProxy({}, BLOCK, VDR).undecided, 'block_unreadable')
	assert.equal(parseBillForProxy({ withdrawals: 'nope' }, BLOCK, VDR).undecided, 'block_unreadable')
})

test('gwei to wei is an exact integer multiply', () => {
	assert.equal(gweiToWei('0x307907'), 3176711000000000n)
	assert.equal(gweiToWei(1), 1000000000n)
	assert.equal(gweiToWei('0'), 0n)
})

test('event key derivation matches the existing vdrDualCursor derivation', () => {
	const pairs: Array<[number, number]> = [
		[BLOCK, 35129438],
		[0, 0],
		[1, 2],
	]
	for (const [b, w] of pairs) {
		assert.equal(withdrawalEventKeyFor(b, w), withdrawalEventKey(b, w))
	}
	assert.equal(withdrawalEventKeyFor(BLOCK, 35129438), GOLDEN_KEY)
})
