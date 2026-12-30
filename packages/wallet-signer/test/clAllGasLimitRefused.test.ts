import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { Interface, keccak256, AbiCoder } from 'ethers'
import { ClAdmission, clJobFingerprint, clJobSourceRows, initializeClAdmission } from '../src/clAdmission'
import { SignerError } from '../src/errors'

// allGasLimitRefused reads the event keys of one payment key from two stores with one statement: cl_request_rows and the legacy events table.
// The statement uses four positional placeholders (client, payment_key, client, payment_key). Numbered placeholders (?1, ?2) are not used.

const iface = new Interface(['function settleNodeRewards(uint256[] guardianIds,uint256[] amounts,bytes32[] eventKeys)'])
const contract = '0x' + '12'.repeat(20)
const wallet = '0x' + '13'.repeat(20)
const cnet = 10n ** 18n
const ledgerConfig = { ledgerId: 'a'.repeat(32) }
const ledgerInstanceIds = new Map<string, string>()

type Refusable = { client: string; paymentKey: string; fingerprint: string }
type Internals = { allGasLimitRefused(reservation: Refusable): boolean }

function initializeLedger(dir: string) {
	const ledgerInstanceId = initializeClAdmission(dir, ledgerConfig)
	ledgerInstanceIds.set(dir, ledgerInstanceId)
	return { ...ledgerConfig, ledgerInstanceId }
}
function openLedger(dir: string) {
	const ledgerInstanceId = ledgerInstanceIds.get(dir)
	assert.ok(ledgerInstanceId, 'test ledger initialization must return an identity binding')
	return new ClAdmission(dir, { ...ledgerConfig, ledgerInstanceId })
}
function request(client: string, blockRows: readonly [number, number, bigint][]) {
	const sources = blockRows.map(([blockNumber, withdrawalIndex]) => ({ blockNumber, withdrawalIndex }))
	const events = sources.map(({ blockNumber, withdrawalIndex }) =>
		keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [blockNumber, withdrawalIndex])))
	const amounts = blockRows.map((row) => row[2])
	const data = iface.encodeFunctionData('settleNodeRewards', [sources.map(() => 5n), amounts, events])
	const digest = keccak256(data)
	return { data, sources, events, reservation: { client, paymentKey: `vdr-settle:${digest}`, fingerprint: digest } }
}
function parentOf(r: ReturnType<typeof request>) {
	const call = { array: 'cl', to: contract, data: r.data, sources: r.sources.map((row) => ({ ...row, beneficiary: wallet })) }
	const parent = { ...r.reservation, fingerprint: clJobFingerprint(call) }
	return { call, parent, rows: clJobSourceRows(call.data, call.sources).rows }
}
function childIds(ledger: ClAdmission): string[] {
	return ledger.nextJobs(50).map((row) => row.job.childId).sort()
}
/** The refusal of a fully gas-limited key: code -32003 (POLICY_DENIED) and reason gas_limit_exceeded, both checked explicitly. */
function refusalMatches(error: unknown): boolean {
	return error instanceof SignerError && error.code === -32003 && (error.data as { reason?: unknown } | undefined)?.reason === 'gas_limit_exceeded'
}
function internals(ledger: ClAdmission): Internals {
	return ledger as unknown as Internals
}

test('same-key duplicate after a full gas-limit refusal is refused, adds no child, and stays refused after restart', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-all-gas-refused-'))
	try {
		initializeLedger(dir)
		let ledger = openLedger(dir)
		const r = request('claim', [[100, 40, 2n * cnet], [100, 41, 2n * cnet]])
		const { call, parent, rows } = parentOf(r)
		ledger.acceptJob(parent, call, rows)
		const child = ledger.nextJobs(2)[0]!.job
		assert.equal(ledger.recordGasLimitRefusal({ ...parent, childId: child.childId }, r.events), true)
		const before = childIds(ledger)
		assert.equal(internals(ledger).allGasLimitRefused(parent), true, 'every stored event key is refused, so the key is refused')
		assert.throws(() => ledger.acceptJob(parent, call, rows), refusalMatches, 'a duplicate submit of a fully refused key is refused with -32003 and gas_limit_exceeded')
		assert.deepEqual(childIds(ledger), before, 'the refused duplicate adds no child order')
		ledger.close()

		ledger = openLedger(dir)
		assert.equal(internals(ledger).allGasLimitRefused(parent), true, 'the refusal survives restart')
		assert.throws(() => ledger.acceptJob(parent, call, rows), refusalMatches, 'the restarted ledger still refuses the duplicate with -32003 and gas_limit_exceeded')
		assert.deepEqual(childIds(ledger), before, 'no new child order after restart')
		ledger.close()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('allGasLimitRefused reads the legacy events table as well: an unrefused legacy event key keeps the key unrefused', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-all-gas-two-tables-'))
	try {
		initializeLedger(dir)
		const ledger = openLedger(dir)
		const r = request('claim', [[100, 40, 2n * cnet], [100, 41, 2n * cnet]])
		const { call, parent, rows } = parentOf(r)
		ledger.acceptJob(parent, call, rows)
		const child = ledger.nextJobs(2)[0]!.job
		assert.equal(ledger.recordGasLimitRefusal({ ...parent, childId: child.childId }, r.events), true)
		assert.equal(internals(ledger).allGasLimitRefused(parent), true, 'cl_request_rows keys alone are all refused')
		ledger.close()

		// A legacy events row for the same client and payment key, whose event key no refusal covers.
		const legacyKey = keccak256(AbiCoder.defaultAbiCoder().encode(['string'], ['legacy-unrefused']))
		const db = new DatabaseSync(join(dir, 'cl-admission.sqlite'))
		db.prepare('INSERT INTO events (event_key,block_number,amount,client,payment_key) VALUES (?,?,?,?,?)')
			.run(legacyKey, 999, '1', parent.client, parent.paymentKey)
		db.close()

		const reopened = openLedger(dir)
		assert.equal(internals(reopened).allGasLimitRefused(parent), false, 'the legacy unrefused key must be read and keeps the key unrefused')
		reopened.close()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('allGasLimitRefused is isolated by client: another client with the same payment key is not refused by this refusal', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-all-gas-isolation-'))
	try {
		initializeLedger(dir)
		const ledger = openLedger(dir)
		const r = request('claim', [[100, 40, 2n * cnet], [100, 41, 2n * cnet]])
		const { call, parent, rows } = parentOf(r)
		ledger.acceptJob(parent, call, rows)
		const child = ledger.nextJobs(2)[0]!.job
		assert.equal(ledger.recordGasLimitRefusal({ ...parent, childId: child.childId }, r.events), true)
		assert.equal(internals(ledger).allGasLimitRefused(parent), true, 'the owning client is refused')
		const other = { client: 'vdr-other', paymentKey: parent.paymentKey, fingerprint: parent.fingerprint }
		assert.equal(internals(ledger).allGasLimitRefused(other), false, 'another client with the same payment key has no event rows here')
		ledger.close()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('a key that was accepted and not refused: a duplicate submit after restart returns normally and adds no child order', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-all-gas-accepted-'))
	try {
		initializeLedger(dir)
		let ledger = openLedger(dir)
		const r = request('claim', [[200, 40, 2n * cnet]])
		const { call, parent, rows } = parentOf(r)
		ledger.acceptJob(parent, call, rows)
		const before = childIds(ledger)
		assert.equal(before.length, 1, 'the first submit is accepted with one child order')
		assert.equal(internals(ledger).allGasLimitRefused(parent), false, 'an accepted key is not refused')
		ledger.close()

		ledger = openLedger(dir)
		assert.equal(internals(ledger).allGasLimitRefused(parent), false, 'the unrefused key stays unrefused after restart')
		assert.doesNotThrow(() => ledger.acceptJob(parent, call, rows), 'the restarted duplicate of an unrefused key returns normally')
		assert.deepEqual(childIds(ledger), before, 'zero new child orders after restart')
		ledger.close()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})
