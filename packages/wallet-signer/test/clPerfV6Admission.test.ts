/**
 * CL-PERF-01 V6 on the real candidate ClAdmission (no fake). A settlement request is accepted through acceptJob, the path the
 * block sender reaches. Two orderings of a lost reply and a late first send are checked against the ledger's own tables:
 * the request count, the queued child count and the cl_request_rows count must not change when the same key arrives again.
 * Synthetic amounts and addresses; a temporary ledger directory per case, removed at the end.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { AbiCoder, Interface, keccak256 } from 'ethers'
import { ClAdmission, clJobFingerprint, clJobSourceRows, initializeClAdmission } from '../src/clAdmission'

const iface = new Interface(['function settleNodeRewards(uint256[] guardianIds,uint256[] amounts,bytes32[] eventKeys)'])
const contract = '0x' + '12'.repeat(20)
const wallet = '0x' + '13'.repeat(20)
const cnet = 10n ** 18n
const ledgerConfig = { ledgerId: 'd'.repeat(32) }
const CLIENT = 'claim'

/** One settlement request with its parent identity, built as the service builds an accepted request. */
function request(blockRows: readonly [number, number, bigint][]) {
	const sources = blockRows.map(([blockNumber, withdrawalIndex]) => ({ blockNumber, withdrawalIndex, beneficiary: wallet }))
	const events = sources.map(({ blockNumber, withdrawalIndex }) =>
		keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [blockNumber, withdrawalIndex])))
	const data = iface.encodeFunctionData('settleNodeRewards', [sources.map(() => 5n), blockRows.map((row) => row[2]), events])
	const call = { array: 'cl', to: contract, data, sources }
	const parent = { client: CLIENT, paymentKey: `vdr-settle:${keccak256(data)}`, fingerprint: clJobFingerprint(call) }
	return { call, parent, rows: clJobSourceRows(call.data, call.sources).rows }
}

/** The ledger's own row counts for this client, read through a separate connection. */
function counts(dir: string) {
	const db = new DatabaseSync(join(dir, 'cl-admission.sqlite'))
	try {
		const count = (sql: string) => Number((db.prepare(sql).get() as { n: number | bigint }).n)
		return {
			requests: count(`SELECT COUNT(*) AS n FROM requests WHERE client='${CLIENT}'`),
			children: count(`SELECT COUNT(*) AS n FROM children WHERE client='${CLIENT}'`),
			requestRows: count('SELECT COUNT(*) AS n FROM cl_request_rows'),
		}
	} finally {
		db.close()
	}
}

function openFresh(dir: string) {
	const ledgerInstanceId = initializeClAdmission(dir, ledgerConfig)
	return new ClAdmission(dir, { ...ledgerConfig, ledgerInstanceId })
}

test('V6 real ClAdmission, lost reply: acceptJob commits, the reply is lost, the same key arrives again: no new request, child or request row', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-perf-v6-lost-'))
	try {
		const ledger = openFresh(dir)
		const r = request([[2811208, 1, cnet], [2811208, 3, cnet]])
		// The first acceptJob commits. Its reply is lost: the sender never sees the return.
		ledger.acceptJob(r.parent, r.call, r.rows)
		const afterFirst = counts(dir)
		const queuedAfterFirst = ledger.queuedChildCount()
		assert.equal(afterFirst.requests, 1, 'one request row after the first commit')
		assert.ok(afterFirst.requestRows > 0, 'the first commit wrote request rows')
		// The same key arrives again (the sender retries after the lost reply).
		ledger.acceptJob(r.parent, r.call, r.rows)
		assert.deepEqual(counts(dir), afterFirst, 'requests, children and cl_request_rows are unchanged by the retry')
		assert.equal(ledger.queuedChildCount(), queuedAfterFirst, 'the queued child count does not grow')
		ledger.close()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('V6 real ClAdmission, retry first and the late first send after the child is signing: the late send is a no-op, one request, one child', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-perf-v6-late-'))
	try {
		const ledger = openFresh(dir)
		const r = request([[2811209, 1, cnet], [2811209, 3, cnet]])
		// The retry is the first to arrive and is accepted.
		ledger.acceptJob(r.parent, r.call, r.rows)
		const afterRetry = counts(dir)
		// The child is picked and signing begins, so the late first send meets a child that already exists.
		const picked = ledger.nextJobs(10).find(({ job }) => job.paymentKey === r.parent.paymentKey)
		assert.ok(picked, 'the retry queued a child')
		ledger.beginSigning(picked!.job, wallet, 0)
		const queuedBeforeLate = ledger.queuedChildCount()
		// The late first send arrives with the same key and fingerprint.
		ledger.acceptJob(r.parent, r.call, r.rows)
		assert.deepEqual(counts(dir), afterRetry, 'the late send adds no request, child or request row')
		assert.equal(ledger.queuedChildCount(), queuedBeforeLate, 'the queued child count does not grow after the late send')
		ledger.close()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})
