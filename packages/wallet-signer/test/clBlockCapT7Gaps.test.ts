/**
 * FIXTURE-SYNTHETIC: the values in this file are synthetic test fixtures; no chain evidence is claimed by them.
 * CL-1204D T7, signer side, gap cases (R29). Adjacent to clBlockCapT7.test.ts, which is not changed. The real ClAdmission runs
 * on its SQLite ledger file; the only local stub is the ledger directory.
 * (S-a2) a single 3.5 CNET row (above 0.1, below the 4 CNET block cap) is admitted at its own amount, and the block total then
 *        counts it exactly;
 * (S-c2) requests submitted together through Promise.all on one ClAdmission instance: one wei over the cap, so one of the two
 *        competing one-wei requests is admitted and the other is refused whole; the occupancy is recorded once;
 * (S-c3) two ClAdmission instances open on the same ledger file compete for the last wei: the cap holds across them;
 * (S-d2) the same payment key with a different fingerprint is refused, and the first request is unchanged;
 * (S-e2) a request that repeats an event key is refused whole, and the block total does not move.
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
const ledgerConfig = { ledgerId: 'b'.repeat(32) }
const cnet = 10n ** 18n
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

test('T7-S-a2: a single 3.5 CNET row is admitted at its own amount, and the block total counts it exactly', () => {
	const dir = mkdtempSync(join(tmpdir(), 't7-a2-'))
	try {
		initializeLedger(dir)
		const ledger = openLedger(dir)
		try {
			const big = request('claim', [[1200, 1, (35n * cnet) / 10n]])
			assert.equal(admit(ledger, big), 'queued')
			assert.equal(ledger.state(big.reservation), 'queued')
			assert.equal(admit(ledger, request('lab', [[1200, 2, cnet / 2n]])), 'queued', 'the block has 0.5 CNET of room')
			assert.throws(() => admit(ledger, request('lab', [[1200, 3, 1n]])), /cap exceeded/, 'the block total is exactly 4 CNET')
		} finally { ledger.close() }
	} finally { rmSync(dir, { recursive: true, force: true }) }
})

test('T7-S-c2: requests submitted together through Promise.all on one instance: one of two competing one-wei requests is admitted; the occupancy is recorded once', async () => {
	const dir = mkdtempSync(join(tmpdir(), 't7-c2-'))
	try {
		initializeLedger(dir)
		const ledger = openLedger(dir)
		try {
			assert.equal(admit(ledger, request('claim', [[1300, 1, 4n * cnet - 1n]])), 'queued')
			const first = request('claim', [[1300, 2, 1n]])
			const second = request('lab', [[1300, 3, 1n]])
			const results = await Promise.allSettled([first, second].map(async (r) => admit(ledger, r)))
			const admitted = results.filter((x) => x.status === 'fulfilled')
			const refused = results.filter((x) => x.status === 'rejected')
			assert.equal(admitted.length, 1, 'exactly one of the two competing requests is admitted')
			assert.equal(refused.length, 1, 'the other is refused whole')
			assert.match(String((refused[0] as PromiseRejectedResult).reason), /cap exceeded/)
			const states = [ledger.state(first.reservation), ledger.state(second.reservation)]
			assert.deepEqual(states.filter((s) => s === 'queued').length, 1, 'only the admitted request has a row')
			assert.throws(() => admit(ledger, request('lab', [[1300, 4, 1n]])), /cap exceeded/, 'the total is exactly 4 CNET, counted once')
		} finally { ledger.close() }
	} finally { rmSync(dir, { recursive: true, force: true }) }
})

test('T7-S-c3: two ClAdmission instances on the same ledger file share the cap for the last wei', () => {
	const dir = mkdtempSync(join(tmpdir(), 't7-c3-'))
	try {
		initializeLedger(dir)
		const a = openLedger(dir)
		const b = openLedger(dir)
		try {
			assert.equal(admit(a, request('claim', [[1400, 1, 4n * cnet - 1n]])), 'queued')
			const winner = request('lab', [[1400, 2, 1n]])
			assert.equal(admit(b, winner), 'queued', 'the second instance sees the first instance total and takes the last wei')
			const loser = request('claim', [[1400, 3, 1n]])
			assert.throws(() => admit(a, loser), /cap exceeded/, 'the first instance refuses after the second took the last wei')
			assert.equal(a.state(loser.reservation), undefined)
			assert.equal(b.state(loser.reservation), undefined)
			assert.equal(a.state(winner.reservation), 'queued')
		} finally { a.close(); b.close() }
	} finally { rmSync(dir, { recursive: true, force: true }) }
})

test('T7-S-d2: the same payment key with a different fingerprint is refused, and the first request is unchanged', () => {
	const dir = mkdtempSync(join(tmpdir(), 't7-d2-'))
	try {
		initializeLedger(dir)
		const ledger = openLedger(dir)
		try {
			const first = request('claim', [[1500, 1, cnet]])
			assert.equal(admit(ledger, first), 'queued')
			const different = request('claim', [[1500, 2, cnet]])
			const sameKey = { ...different, reservation: { ...different.reservation, paymentKey: first.reservation.paymentKey } }
			assert.throws(() => admit(ledger, sameKey), /already binds a different request/)
			assert.equal(ledger.state(first.reservation), 'queued', 'the first request keeps its state')
			assert.equal(ledger.state(different.reservation), undefined, 'the different request leaves no row')
		} finally { ledger.close() }
	} finally { rmSync(dir, { recursive: true, force: true }) }
})

test('T7-S-e2: a request that repeats an event key is refused whole, and the block total does not move', () => {
	const dir = mkdtempSync(join(tmpdir(), 't7-e2-'))
	try {
		initializeLedger(dir)
		const ledger = openLedger(dir)
		try {
			const repeated = request('claim', [[1600, 1, cnet], [1600, 1, cnet]])
			assert.throws(() => admit(ledger, repeated), /does not bind a unique source row/)
			assert.equal(ledger.state(repeated.reservation), undefined, 'a refused request leaves no row')
			assert.equal(admit(ledger, request('lab', [[1600, 2, 4n * cnet]])), 'queued', 'the refused request was not counted: the full 4 CNET fits')
		} finally { ledger.close() }
	} finally { rmSync(dir, { recursive: true, force: true }) }
})
