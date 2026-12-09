/**
 * FIXTURE-SYNTHETIC: the values in this file are synthetic test fixtures; no chain evidence is claimed by them.
 * Block cap admission, signer side. Runs the real ClAdmission on its SQLite ledger file; the only local stub is the ledger directory.
 * (a) a row above 0.1 CNET is admitted at its own amount while its block has room;
 * (b) a block total of exactly 4 CNET is admitted, and one wei more refuses the whole request (no partial rows, no state);
 * (c) requests competing for the last wei are serialized by the ledger: one wins, the rest are refused, and splitting
 *     the excess across requests or clients does not evade the cap;
 * (d) a retry after restart, including one whose request is already signing, counts its reserved amount once, and a
 *     refused request leaves no state after restart.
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

test('a row above 0.1 CNET is admitted at its own amount while its block has room', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cap-row-'))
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

test('exactly 4 CNET per block is admitted; one wei more refuses the whole request, with no partial rows or state', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cap-block-total-'))
	try {
		initializeLedger(dir)
		const ledger = openLedger(dir)
		try {
			assert.equal(admit(ledger, request('claim', [[800, 1, 3n * cnet]])), 'queued')
			const over = request('lab', [[800, 2, cnet / 2n], [800, 3, cnet / 2n + 1n]])
			assert.throws(() => admit(ledger, over), /cap exceeded/)
			assert.equal(ledger.state(over.reservation), undefined, 'a refused request leaves no request row')
			assert.equal(admit(ledger, request('lab', [[800, 4, cnet]])), 'queued', 'the refused rows were not counted: exactly 4 CNET fits')
			assert.throws(() => admit(ledger, request('lab', [[800, 5, 1n]])), /cap exceeded/)
		} finally { ledger.close() }
	} finally { rmSync(dir, { recursive: true, force: true }) }
})

test('requests competing for the last wei are serialized; the excess is refused whether it is one request or split', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cap-last-wei-'))
	try {
		initializeLedger(dir)
		const ledger = openLedger(dir)
		try {
			assert.equal(admit(ledger, request('claim', [[900, 1, CAP - 1n]])), 'queued')
			assert.equal(admit(ledger, request('lab', [[900, 2, 1n]])), 'queued', 'the last wei goes to the first request that asks')
			const split = request('lab', [[900, 3, 1n]])
			const splitOther = request('claim', [[900, 4, 1n]])
			assert.throws(() => admit(ledger, split), /cap exceeded/)
			assert.throws(() => admit(ledger, splitOther), /cap exceeded/, 'a second client cannot evade the cap by a new payment key')
			assert.equal(ledger.state(split.reservation), undefined)
			assert.equal(ledger.state(splitOther.reservation), undefined)
		} finally { ledger.close() }
	} finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a retry after restart, even while signing, counts the reserved amount once; a refused request stays absent', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cap-retry-'))
	try {
		initializeLedger(dir)
		let ledger = openLedger(dir)
		const reserved = request('claim', [[1000, 1, 3n * cnet]])
		assert.equal(admit(ledger, reserved), 'queued')
		ledger.beginSigning(reserved.reservation, wallet, 0)
		ledger.close()

		ledger = openLedger(dir)
		assert.equal(admit(ledger, reserved), 'signing', 'the retry returns the recorded state and adds no rows')
		assert.equal(admit(ledger, request('lab', [[1000, 2, cnet]])), 'queued', 'the reserved 3 CNET is counted once, so exactly 1 CNET still fits')
		const refused = request('lab', [[1000, 3, 1n]])
		assert.throws(() => admit(ledger, refused), /cap exceeded/)
		ledger.close()

		ledger = openLedger(dir)
		assert.equal(ledger.state(refused.reservation), undefined, 'the refused request is absent after restart: not paid, not reserved')
		assert.throws(() => admit(ledger, refused), /cap exceeded/, 'and still refused after restart: the cap is not lost on restart')
		assert.equal(ledger.state(reserved.reservation), 'signing')
		ledger.close()
	} finally { rmSync(dir, { recursive: true, force: true }) }
})
