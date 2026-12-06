/**
 * FIXTURE-SYNTHETIC: the values in this file are synthetic test fixtures; no chain evidence is claimed by them.
 * CL-1204D T7, signer side. Runs the real ClAdmission on its SQLite ledger file; the only local stub is the ledger directory.
 * (a) a row above 0.1 CNET is admitted at its own amount while its block has room;
 * (b) a block total of exactly 4 CNET is admitted, and one wei more is admitted too (r2.7 B3a: the signer keeps no block cap);
 * (c) requests competing for the last wei are all admitted (r2.7 B3a inverted the former serialized refusal);
 * (d) a retry after restart, including one whose request is already signing, returns its recorded state, and the rows
 *     admitted after it survive restart.
 * The former /cap exceeded/ assertions are inverted in place and listed in the r2.7 B3a receipt.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Interface, keccak256, AbiCoder } from 'ethers'
import { ClAdmission, clSourceRows, initializeClAdmission } from '../src/clAdmission'

const iface = new Interface([
	'function settleNodeRewards(uint256[] guardianIds,uint256[] amounts,bytes32[] eventKeys)',
])
const ledgerConfig = { ledgerId: 'a'.repeat(32) }
const wallet = '0x' + '13'.repeat(20)
const cnet = 10n ** 18n
const CAP = 4n * cnet
const instances = new Map<string, string>()

function initializeLedger(dir: string): void {
	instances.set(dir, initializeClAdmission(dir, ledgerConfig))
}
function openLedger(dir: string): ClAdmission {
	const ledgerInstanceId = instances.get(dir)
	assert.ok(ledgerInstanceId, 'test ledger initialization must return an identity binding')
	return new ClAdmission(dir, { ...ledgerConfig, ledgerInstanceId })
}

/** rows: [blockNumber, withdrawalIndex, amountWei] */
function request(client: string, rows: readonly [number, number, bigint][]) {
	const sources = rows.map(([blockNumber, withdrawalIndex]) => ({ blockNumber, withdrawalIndex }))
	const events = sources.map(({ blockNumber, withdrawalIndex }) =>
		keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [blockNumber, withdrawalIndex])))
	const amounts = rows.map((row) => row[2])
	const data = iface.encodeFunctionData('settleNodeRewards', [sources.map(() => 5n), amounts, events])
	const digest = keccak256(data)
	return { data, sources, events, reservation: { client, paymentKey: `vdr-settle:${digest}`, fingerprint: digest } }
}
const admit = (ledger: ClAdmission, r: ReturnType<typeof request>) =>
	ledger.admit(r.reservation, clSourceRows(r.data, r.sources))

test('T7-S-a: a row above 0.1 CNET is admitted at its own amount while its block has room', () => {
	const dir = mkdtempSync(join(tmpdir(), 't7-a-'))
	try {
		initializeLedger(dir)
		const ledger = openLedger(dir)
		try {
			const half = request('claim', [[700, 1, cnet / 2n]])
			assert.equal(admit(ledger, half), 'queued')
			assert.equal(ledger.state(half.reservation), 'queued')
		} finally { ledger.close() }
	} finally { rmSync(dir, { recursive: true, force: true }) }
})

test('B3a T7-S-b: exactly 4 CNET per block is admitted, and one wei more is admitted whole (was: refused with /cap exceeded/)', () => {
	const dir = mkdtempSync(join(tmpdir(), 't7-b-'))
	try {
		initializeLedger(dir)
		const ledger = openLedger(dir)
		try {
			assert.equal(admit(ledger, request('claim', [[800, 1, 3n * cnet]])), 'queued')
			const over = request('lab', [[800, 2, cnet / 2n], [800, 3, cnet / 2n + 1n]])
			assert.equal(admit(ledger, over), 'queued', 'B3a: the signer keeps no per-block cap; the request is admitted whole')
			assert.equal(ledger.state(over.reservation), 'queued')
			assert.equal(admit(ledger, request('lab', [[800, 4, cnet]])), 'queued', 'B3a: a row after the block total of 4 CNET is still admitted')
			assert.equal(admit(ledger, request('lab', [[800, 5, 1n]])), 'queued', 'B3a: one more wei is admitted too')
		} finally { ledger.close() }
	} finally { rmSync(dir, { recursive: true, force: true }) }
})

test('B3a T7-S-c: requests competing for the last wei are all admitted; the signer keeps no cap to serialize them (was: one wins, the rest refused)', () => {
	const dir = mkdtempSync(join(tmpdir(), 't7-c-'))
	try {
		initializeLedger(dir)
		const ledger = openLedger(dir)
		try {
			assert.equal(admit(ledger, request('claim', [[900, 1, CAP - 1n]])), 'queued')
			assert.equal(admit(ledger, request('lab', [[900, 2, 1n]])), 'queued', 'the last wei goes to the first request that asks')
			const split = request('lab', [[900, 3, 1n]])
			const splitOther = request('claim', [[900, 4, 1n]])
			assert.equal(admit(ledger, split), 'queued', 'B3a: no signer cap refuses the split request')
			assert.equal(admit(ledger, splitOther), 'queued', 'B3a: a second client is admitted too')
			assert.equal(ledger.state(split.reservation), 'queued')
			assert.equal(ledger.state(splitOther.reservation), 'queued')
		} finally { ledger.close() }
	} finally { rmSync(dir, { recursive: true, force: true }) }
})

test('B3a T7-S-d: a retry after restart, even while signing, returns its recorded state; rows admitted later survive restart (was: refused and absent after restart)', () => {
	const dir = mkdtempSync(join(tmpdir(), 't7-d-'))
	try {
		initializeLedger(dir)
		let ledger = openLedger(dir)
		const reserved = request('claim', [[1000, 1, 3n * cnet]])
		assert.equal(admit(ledger, reserved), 'queued')
		ledger.beginSigning(reserved.reservation, wallet, 0)
		ledger.close()

		ledger = openLedger(dir)
		assert.equal(admit(ledger, reserved), 'signing', 'the retry returns the recorded state and adds no rows')
		assert.equal(admit(ledger, request('lab', [[1000, 2, cnet]])), 'queued', 'B3a: the reserved 3 CNET does not block a later row')
		const later = request('lab', [[1000, 3, 1n]])
		assert.equal(admit(ledger, later), 'queued', 'B3a: no signer cap refuses one wei more')
		ledger.close()

		ledger = openLedger(dir)
		assert.equal(ledger.state(later.reservation), 'queued', 'B3a: the admitted row survives restart')
		assert.equal(ledger.state(reserved.reservation), 'signing')
		ledger.close()
	} finally { rmSync(dir, { recursive: true, force: true }) }
})
