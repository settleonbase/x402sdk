import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { DatabaseSync } from 'node:sqlite'
import { Interface, keccak256, AbiCoder } from 'ethers'
import { ClAdmission, S1R_LIMITS, clJobFingerprint, clJobSourceRows, initializeClAdmission, type ClAttemptSealInput, type ClJobCall } from '../src/clAdmission'
import type { VerifiedClRequest } from '../src/clPaymentIngress'
import { loadConfig } from '../src/config'

// Counter-proofs for signer_sealClAttempt at the ledger level. Each cross-key case goes through the real acceptJob path, which writes
// cl_request_rows; none of them only uses the old events table. Not compiled or run in this seat.
// Not covered here, and needing a service-level harness: the recompute from original payment content, the intent read error, STOP,
// the non-Unix channel, the seal timeout, and crash restart.

const iface = new Interface(['function settleNodeRewards(uint256[] guardianIds,uint256[] amounts,bytes32[] eventKeys)'])
const contract = '0x' + '12'.repeat(20)
const wallet = '0x' + '13'.repeat(20)
const ledgerConfig = { ledgerId: 'a'.repeat(32) }
const GEN = '11111111-2222-4333-8444-555555555555'
const OTHER_GEN = '99999999-2222-4333-8444-555555555555'
const CLIENT = 'vdr-payout'
const OTHER_CLIENT = 'vdr-other'
const cnet = 10n ** 18n

function setup(): { dir: string; ledger: ClAdmission; instanceId: string; db: DatabaseSync } {
	const dir = mkdtempSync(join(tmpdir(), 'cl-attempt-seal-'))
	const instanceId = initializeClAdmission(dir, ledgerConfig)
	const ledger = new ClAdmission(dir, { ...ledgerConfig, ledgerInstanceId: instanceId })
	return { dir, ledger, instanceId, db: (ledger as unknown as { db: DatabaseSync }).db }
}

/** One settlement as the acceptance path sees it: the call, the reservation under its fingerprint, and the rows it recomputes. */
function job(client: string, blocks: readonly [number, number, bigint][]) {
	const sources = blocks.map(([blockNumber, withdrawalIndex]) => ({ blockNumber, withdrawalIndex }))
	const amounts = blocks.map((row) => row[2])
	const events = sources.map(({ blockNumber, withdrawalIndex }) =>
		keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [blockNumber, withdrawalIndex])))
	const data = iface.encodeFunctionData('settleNodeRewards', [sources.map(() => 5n), amounts, events])
	const call: ClJobCall = { array: 'cl', to: contract, data, sources: sources.map((s) => ({ ...s, beneficiary: wallet })) }
	const reservation = { client, paymentKey: `vdr-settle:${keccak256(data)}`, fingerprint: clJobFingerprint(call) }
	const rows = clJobSourceRows(call.data, call.sources).rows
	return { call, reservation, rows }
}

type Job = ReturnType<typeof job>

function nonce(n: number): string {
	return n.toString(16).padStart(48, '0')
}

function sealInput(j: Job, nonces: readonly string[], overrides: Partial<ClAttemptSealInput> = {}): ClAttemptSealInput {
	return {
		client: j.reservation.client, paymentKey: j.reservation.paymentKey, fingerprint: j.reservation.fingerprint,
		generation: GEN, signerGeneration: GEN, intentPending: false, signerHistory: false, rows: j.rows,
		attempts: nonces.map((value, i) => ({ nonce: value, signedAt: 1_700_000_000 + i, generation: GEN })),
		...overrides,
	}
}

/** A raw seal request, as the signer receives it: one call, no scan run in between. */
function sealRaw(ledger: ClAdmission, j: Job, nonces: readonly string[], overrides: Partial<ClAttemptSealInput> = {}) {
	return ledger.sealAttempt(sealInput(j, nonces, overrides))
}

/**
 * The first request for a key registers the S1-R scan and answers unknown. The scan runs between requests in production, so this helper
 * runs it and then asks again: the second answer is the one the caller would see on a later request.
 */
function seal(ledger: ClAdmission, j: Job, nonces: readonly string[], overrides: Partial<ClAttemptSealInput> = {}) {
	const first = sealRaw(ledger, j, nonces, overrides)
	if (first.outcome !== 'unknown') return first
	ledger.drainCrossKeyScan()
	return sealRaw(ledger, j, nonces, overrides)
}

type ScanView = { binding: string; generation: string; status: string; completedAt: number; high: number }
type Internals = {
	db: DatabaseSync
	crossKeys: Map<string, ScanView>
	crossKeyRunning: ScanView | null
	otherClientsOf(client: string): string[] | null
}
function internals(ledger: ClAdmission): Internals {
	return ledger as unknown as Internals
}
/** The running scan, or else the newest finished result. */
function currentScan(ledger: ClAdmission): ScanView | null {
	const i = internals(ledger)
	if (i.crossKeyRunning !== null) return i.crossKeyRunning
	const all = [...i.crossKeys.values()]
	return all.length > 0 ? all[all.length - 1] : null
}

/** Filler rows in cl_request_rows: one parent request, then `count` rows with distinct event keys. Only the table shape matters here. */
function fillRows(db: DatabaseSync, count: number, tag: string, block = 9_000_000): void {
	const client = `filler-${tag}`
	const paymentKey = `vdr-settle:filler-${tag}`
	db.prepare("INSERT INTO requests (client,payment_key,fingerprint,state) VALUES (?,?,?,'queued')").run(client, paymentKey, '0x' + '01'.repeat(32))
	const insert = db.prepare('INSERT INTO cl_request_rows (client,payment_key,event_key,block_number,amount) VALUES (?,?,?,?,?)')
	db.exec('BEGIN')
	try {
		for (let i = 0; i < count; i++) {
			insert.run(client, paymentKey, '0x' + createHash('sha256').update(`${tag}:${i}`).digest('hex'), block + i, '1')
		}
		db.exec('COMMIT')
	} catch (error) {
		db.exec('ROLLBACK')
		throw error
	}
}

function nonceCount(db: DatabaseSync): number {
	return (db.prepare('SELECT count(*) AS c FROM request_nonces').get() as { c: number }).c
}

function rowCount(db: DatabaseSync, client: string, paymentKey: string): number {
	return (db.prepare('SELECT count(*) AS c FROM cl_request_rows WHERE client=? AND payment_key=?').get(client, paymentKey) as { c: number }).c
}

test('a fresh key is sealed once; the same nonce is unknown on a second seal, and nothing is written', () => {
	const { dir, ledger, instanceId, db } = setup()
	try {
		const a = job(CLIENT, [[100, 1, cnet]])
		const first = seal(ledger, a, [nonce(1)])
		assert.equal(first.outcome, 'sealed')
		assert.equal(first.instanceId, instanceId)
		assert.equal(first.maxNonceRowid, 1)
		assert.equal(nonceCount(db), 1)
		const again = seal(ledger, a, [nonce(1)])
		assert.equal(again.outcome, 'unknown', 'a sealed nonce is never sealed again')
		assert.equal(nonceCount(db), 1, 'the refused seal writes nothing')
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('one existing nonce in a multi-nonce seal rolls back the whole seal: no partial nonce write', () => {
	const { dir, ledger, db } = setup()
	try {
		const first = job(CLIENT, [[100, 1, cnet]])
		assert.equal(seal(ledger, first, [nonce(1)]).outcome, 'sealed')
		const second = job(CLIENT, [[101, 2, cnet]])
		assert.equal(seal(ledger, second, [nonce(2), nonce(1)]).outcome, 'unknown')
		assert.equal(nonceCount(db), 1, 'nonce 2 must not be written when nonce 1 already exists')
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('accepted before seal: a same-fingerprint acceptance answers accepted and writes no nonce', () => {
	const { dir, ledger, db } = setup()
	try {
		const a = job(CLIENT, [[100, 1, cnet]])
		ledger.acceptJob(a.reservation, a.call, a.rows)
		const before = nonceCount(db)
		assert.equal(seal(ledger, a, [nonce(3)]).outcome, 'accepted')
		assert.equal(nonceCount(db), before, 'an accepted key is not sealed, so no nonce is spent')
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('seal first, then a late acceptance with a sealed nonce is refused as already used', () => {
	const { dir, ledger, db } = setup()
	try {
		const a = job(CLIENT, [[100, 1, cnet]])
		assert.equal(seal(ledger, a, [nonce(30)]).outcome, 'sealed')
		const late = { nonce: nonce(30), signedAt: 1_700_000_000 } as VerifiedClRequest
		assert.throws(() => ledger.acceptJob(a.reservation, a.call, a.rows, undefined, late), /nonce was already used/)
		assert.equal(nonceCount(db), 1, 'the refused acceptance writes no second nonce')
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('same key with a different fingerprint is unknown', () => {
	const { dir, ledger, db } = setup()
	try {
		const a = job(CLIENT, [[100, 1, cnet]])
		ledger.acceptJob(a.reservation, a.call, a.rows)
		const before = nonceCount(db)
		const mismatched = { ...a, reservation: { ...a.reservation, fingerprint: keccak256('0x01') } }
		assert.equal(seal(ledger, mismatched, [nonce(4)]).outcome, 'unknown')
		assert.equal(nonceCount(db), before)
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('a pending cl-admission intent or a preflight marker on the key makes the seal unknown', () => {
	const { dir, ledger, db } = setup()
	try {
		const intent = job(CLIENT, [[100, 1, cnet]])
		assert.equal(seal(ledger, intent, [nonce(5)], { intentPending: true }).outcome, 'unknown')
		assert.equal(nonceCount(db), 0)
		const preflight = job(CLIENT, [[101, 2, cnet]])
		ledger.startPreflight(preflight.reservation, preflight.rows)
		assert.equal(seal(ledger, preflight, [nonce(6)]).outcome, 'unknown', 'an open preflight marker is unfinished work')
		assert.equal(nonceCount(db), 0)
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('cross-key through the acceptance path: an event row written by acceptJob makes another key unknown', () => {
	const { dir, ledger, db } = setup()
	try {
		// Same block and withdrawal index, so the same event key, under a different amount and therefore a different payment key.
		const owner = job(CLIENT, [[100, 1, cnet]])
		ledger.acceptJob(owner.reservation, owner.call, owner.rows)
		assert.equal(rowCount(db, CLIENT, owner.reservation.paymentKey), owner.rows.length, 'premise: the owner row is in cl_request_rows')
		const other = job(CLIENT, [[100, 1, cnet + 1n]])
		assert.notEqual(other.reservation.paymentKey, owner.reservation.paymentKey)
		assert.equal(seal(ledger, other, [nonce(7)]).outcome, 'unknown', 'a shared event key is unknown, whatever the owner state')
		assert.equal(nonceCount(db), 0, 'the refused seal writes nothing')
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('cross-client: the same payment key accepted under another client makes the seal unknown', () => {
	const { dir, ledger, db } = setup()
	try {
		const owner = job(OTHER_CLIENT, [[200, 1, cnet]])
		ledger.acceptJob(owner.reservation, owner.call, owner.rows)
		const same = job(CLIENT, [[200, 1, cnet]])
		assert.equal(same.reservation.paymentKey, owner.reservation.paymentKey)
		assert.equal(seal(ledger, same, [nonce(8)]).outcome, 'unknown')
		assert.equal(nonceCount(db), 0)
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('a signer history for the key makes the seal unknown and writes nothing (the service also sets this flag for an untrusted journal)', () => {
	const { dir, ledger, db } = setup()
	try {
		const a = job(CLIENT, [[100, 1, cnet]])
		assert.equal(seal(ledger, a, [nonce(9)], { signerHistory: true }).outcome, 'unknown')
		assert.equal(nonceCount(db), 0)
		assert.equal(seal(ledger, a, [nonce(9)]).outcome, 'sealed', 'the same key seals once the history is clear')
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('a ledger that is not ready-new answers unknown for every key, including ready-bound', () => {
	const { dir, ledger, db } = setup()
	try {
		db.exec("UPDATE identity SET provisioning_state='ready-bound'")
		const a = job(CLIENT, [[100, 1, cnet]])
		assert.equal(seal(ledger, a, [nonce(10)]).outcome, 'unknown')
		assert.equal(nonceCount(db), 0)
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('no event rows, or a malformed event key, makes the seal unknown', () => {
	const { dir, ledger, db } = setup()
	try {
		const a = job(CLIENT, [[100, 1, cnet]])
		assert.equal(seal(ledger, a, [nonce(11)], { rows: [] }).outcome, 'unknown')
		assert.equal(seal(ledger, a, [nonce(11)], { rows: [{ ...a.rows[0]!, eventKey: 'bad' }] }).outcome, 'unknown')
		assert.equal(nonceCount(db), 0)
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('a null or different signer generation, or an attempt generation that differs, is unknown', () => {
	const { dir, ledger, db } = setup()
	try {
		const a = job(CLIENT, [[100, 1, cnet]])
		assert.equal(seal(ledger, a, [nonce(12)], { signerGeneration: null }).outcome, 'unknown')
		assert.equal(seal(ledger, a, [nonce(12)], { signerGeneration: OTHER_GEN }).outcome, 'unknown')
		assert.equal(seal(ledger, a, [nonce(12)], { attempts: [{ nonce: nonce(12), signedAt: 1, generation: OTHER_GEN }] }).outcome, 'unknown')
		assert.equal(nonceCount(db), 0, 'a generation doubt writes nothing')
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('malformed attempts, duplicate nonces and an empty attempt list write nothing and answer unknown', () => {
	const { dir, ledger, db } = setup()
	try {
		const a = job(CLIENT, [[100, 1, cnet]])
		assert.equal(seal(ledger, a, []).outcome, 'unknown')
		assert.equal(seal(ledger, a, [nonce(13), nonce(13)]).outcome, 'unknown')
		assert.equal(seal(ledger, a, ['not-hex']).outcome, 'unknown')
		assert.equal(nonceCount(db), 0)
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('the ledger source never deletes or updates request_nonces, so a sealed nonce stays used', () => {
	const source = readFileSync(join(__dirname, '..', '..', 'src', 'clAdmission.ts'), 'utf8')
	assert.equal(/delete\s+from\s+request_nonces/i.test(source), false)
	assert.equal(/update\s+request_nonces/i.test(source), false)
})

// ---- S1-R: the cross-key scan runs outside the transaction in rowid segments; the seal re-checks the tail inside it. ----

test('S1-R: the first request registers the scan and answers unknown with nothing written; a later request reads the answer', () => {
	const { dir, ledger, db } = setup()
	try {
		const a = job(CLIENT, [[100, 1, cnet]])
		assert.equal(sealRaw(ledger, a, [nonce(20)]).outcome, 'unknown', 'the first request only registers')
		assert.equal(currentScan(ledger)?.status, 'running')
		assert.equal(nonceCount(db), 0)
		ledger.drainCrossKeyScan()
		assert.equal(currentScan(ledger)?.status, 'clean')
		assert.equal(sealRaw(ledger, a, [nonce(20)]).outcome, 'sealed')
		assert.equal(nonceCount(db), 1)
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('crossKeyClear: the baseline read registers the scan, then reports clear once it is clean, and releases the binding at once with nothing written', () => {
	const { dir, ledger, db } = setup()
	try {
		const a = job(CLIENT, [[100, 1, cnet]])
		const first = ledger.sealAttempt(sealInput(a, []))
		assert.equal(first.outcome, 'unknown')
		assert.equal(first.crossKeyClear, false, 'the first baseline read only registers the scan')
		ledger.drainCrossKeyScan()
		const second = ledger.sealAttempt(sealInput(a, []))
		assert.equal(second.outcome, 'unknown', 'the baseline read never seals')
		assert.equal(second.crossKeyClear, true, 'a clean scan answers crossKeyClear true')
		assert.equal(nonceCount(db), 0)
		assert.equal(internals(ledger).crossKeys.size, 0, 'the clear binding is released at once')
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('crossKeyClear: a baseline read that finds another key on the same event row answers crossKeyClear false and writes nothing', () => {
	const { dir, ledger, db } = setup()
	try {
		const owner = job(CLIENT, [[100, 1, cnet + 1n]])
		ledger.acceptJob(owner.reservation, owner.call, owner.rows)
		const a = job(CLIENT, [[100, 1, cnet]])
		ledger.sealAttempt(sealInput(a, []))
		ledger.drainCrossKeyScan()
		const reply = ledger.sealAttempt(sealInput(a, []))
		assert.equal(reply.outcome, 'unknown')
		assert.equal(reply.crossKeyClear, false)
		assert.equal(currentScan(ledger)?.status, 'hit')
		assert.equal(nonceCount(db), 0)
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('crossKeyClear: a sealed reply carries crossKeyClear true, and an accepted reply or an intent-pending unknown carries false', () => {
	const { dir, ledger } = setup()
	try {
		const a = job(CLIENT, [[100, 1, cnet]])
		const sealed = seal(ledger, a, [nonce(30)])
		assert.equal(sealed.outcome, 'sealed')
		assert.equal(sealed.crossKeyClear, true)
		const b = job(CLIENT, [[200, 2, cnet]])
		const pending = seal(ledger, b, [nonce(31)], { intentPending: true })
		assert.equal(pending.outcome, 'unknown')
		assert.equal(pending.crossKeyClear, false)
		const accepted = job(CLIENT, [[300, 3, cnet]])
		ledger.acceptJob(accepted.reservation, accepted.call, accepted.rows)
		const reply = sealRaw(ledger, accepted, [nonce(32)])
		assert.equal(reply.outcome, 'accepted')
		assert.equal(reply.crossKeyClear, false)
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('S1-R: a matching row in the first segment makes the seal unknown, and nothing is written', () => {
	const { dir, ledger, db } = setup()
	try {
		// Same event key (block 100, withdrawal 1), different amount, so a different payment key under the same client.
		const owner = job(CLIENT, [[100, 1, cnet + 1n]])
		ledger.acceptJob(owner.reservation, owner.call, owner.rows)
		const a = job(CLIENT, [[100, 1, cnet]])
		assert.equal(seal(ledger, a, [nonce(21)]).outcome, 'unknown')
		assert.equal(currentScan(ledger)?.status, 'hit')
		assert.equal(nonceCount(db), 0)
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('S1-R: a matching row in the last segment is found by the second segment, and the scan is segmented', () => {
	const { dir, ledger, db } = setup()
	try {
		fillRows(db, 2_500, 'last')
		const owner = job(CLIENT, [[100, 1, cnet + 1n]])
		ledger.acceptJob(owner.reservation, owner.call, owner.rows)
		const a = job(CLIENT, [[100, 1, cnet]])
		assert.equal(sealRaw(ledger, a, [nonce(22)]).outcome, 'unknown')
		let segments = 0
		while (ledger.pumpCrossKeyScan()) segments++
		assert.equal(segments, 1, 'the first segment had no match; the match is in the second segment')
		assert.equal(currentScan(ledger)?.status, 'hit')
		assert.equal(sealRaw(ledger, a, [nonce(22)]).outcome, 'unknown')
		assert.equal(nonceCount(db), 0)
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('S1-R: a matching row added after the scan\'s high-water mark is caught by the tail, inside the seal transaction', () => {
	const { dir, ledger, db } = setup()
	try {
		const a = job(CLIENT, [[100, 1, cnet]])
		assert.equal(sealRaw(ledger, a, [nonce(23)]).outcome, 'unknown')
		ledger.drainCrossKeyScan()
		assert.equal(currentScan(ledger)?.status, 'clean')
		const owner = job(CLIENT, [[100, 1, cnet + 1n]])
		ledger.acceptJob(owner.reservation, owner.call, owner.rows)
		assert.equal(sealRaw(ledger, a, [nonce(23)]).outcome, 'unknown', 'the tail holds a matching key')
		assert.equal(nonceCount(db), 0)
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('S1-R: an unrelated acceptance during the scan does not block the seal', () => {
	const { dir, ledger, db } = setup()
	try {
		const a = job(CLIENT, [[100, 1, cnet]])
		assert.equal(sealRaw(ledger, a, [nonce(24)]).outcome, 'unknown')
		const other = job(OTHER_CLIENT, [[300, 4, cnet]])
		ledger.acceptJob(other.reservation, other.call, other.rows)
		ledger.drainCrossKeyScan()
		assert.equal(sealRaw(ledger, a, [nonce(24)]).outcome, 'sealed', 'the tail row has another event key')
		assert.equal(nonceCount(db), 1)
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('S1-R: a tail over the limit voids the scan, and the next request registers a new one', () => {
	const { dir, ledger, db } = setup()
	try {
		const a = job(CLIENT, [[100, 1, cnet]])
		assert.equal(sealRaw(ledger, a, [nonce(25)]).outcome, 'unknown')
		ledger.drainCrossKeyScan()
		fillRows(db, S1R_LIMITS.tailMaxRows + 1, 'tail')
		assert.equal(sealRaw(ledger, a, [nonce(25)]).outcome, 'unknown')
		assert.equal(currentScan(ledger), null, 'an overflowed tail voids the scan')
		assert.equal(nonceCount(db), 0)
		assert.equal(seal(ledger, a, [nonce(25)]).outcome, 'sealed', 'a new scan covers the grown table')
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('S1-R: a result over its TTL is not reused, and the next request registers a new scan', () => {
	const { dir, ledger, db } = setup()
	try {
		const a = job(CLIENT, [[100, 1, cnet]])
		assert.equal(sealRaw(ledger, a, [nonce(26)]).outcome, 'unknown')
		ledger.drainCrossKeyScan()
		currentScan(ledger)!.completedAt -= S1R_LIMITS.ttlMs + 1
		assert.equal(sealRaw(ledger, a, [nonce(26)]).outcome, 'unknown')
		assert.equal(currentScan(ledger)?.status, 'running')
		assert.equal(seal(ledger, a, [nonce(26)]).outcome, 'sealed')
		assert.equal(nonceCount(db), 1)
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('S1-R: a generation change makes the scan\'s binding stale, and nothing from the old generation is reused', () => {
	const { dir, ledger, db } = setup()
	try {
		const a = job(CLIENT, [[100, 1, cnet]])
		assert.equal(sealRaw(ledger, a, [nonce(27)]).outcome, 'unknown')
		ledger.drainCrossKeyScan()
		const moved = { generation: OTHER_GEN, signerGeneration: OTHER_GEN, attempts: [{ nonce: nonce(27), signedAt: 1, generation: OTHER_GEN }] }
		const before = currentScan(ledger)?.binding
		assert.equal(sealRaw(ledger, a, [nonce(27)], moved).outcome, 'unknown')
		assert.notEqual(currentScan(ledger)?.binding, before, 'a new binding is registered')
		assert.equal(internals(ledger).crossKeys.has(before!), false, 'a result of the old generation is voided')
		assert.equal(nonceCount(db), 0)
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('S1-R: a restart forgets the scan, so the first request after it registers again', () => {
	const { dir, ledger, instanceId } = setup()
	let again: ClAdmission | null = null
	try {
		const a = job(CLIENT, [[100, 1, cnet]])
		assert.equal(sealRaw(ledger, a, [nonce(28)]).outcome, 'unknown')
		ledger.drainCrossKeyScan()
		assert.equal(currentScan(ledger)?.status, 'clean')
		ledger.close()
		again = new ClAdmission(dir, { ...ledgerConfig, ledgerInstanceId: instanceId })
		assert.equal(currentScan(again), null, 'the scan lives in memory only')
		assert.equal(sealRaw(again, a, [nonce(28)]).outcome, 'unknown')
		again.drainCrossKeyScan()
		assert.equal(sealRaw(again, a, [nonce(28)]).outcome, 'sealed')
	} finally { again?.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('S1-R: a failed scan segment answers unknown and writes nothing, and the failure is not read as no match', () => {
	const { dir, ledger, db } = setup()
	const real = db.prepare.bind(db)
	try {
		const a = job(CLIENT, [[100, 1, cnet]])
		db.prepare = ((sql: string) => {
			if (sql.includes('rowid<=?')) throw new Error('injected segment failure')
			return real(sql)
		}) as typeof db.prepare
		assert.equal(sealRaw(ledger, a, [nonce(29)]).outcome, 'unknown')
		ledger.drainCrossKeyScan()
		assert.equal(currentScan(ledger)?.status, 'error')
		assert.equal(sealRaw(ledger, a, [nonce(29)]).outcome, 'unknown')
	} finally {
		db.prepare = real as typeof db.prepare
		ledger.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('S1-R: the client counts toward the cap: its own name plus 15 others passes, and 16 others answers unknown with no scan', () => {
	const { dir, ledger, db } = setup()
	try {
		const insert = db.prepare("INSERT INTO requests (client,payment_key,fingerprint,state) VALUES (?,?,?,'queued')")
		for (let i = 0; i < S1R_LIMITS.maxClients - 1; i++) {
			insert.run(`client-${i}`, `vdr-settle:0x${i.toString(16).padStart(64, '0')}`, '0x' + '02'.repeat(32))
		}
		assert.equal(internals(ledger).otherClientsOf(CLIENT)?.length, S1R_LIMITS.maxClients - 1, 'the client with no rows of its own: 15 others pass')
		insert.run(CLIENT, `vdr-settle:0x${'e'.repeat(64)}`, '0x' + '02'.repeat(32))
		assert.equal(internals(ledger).otherClientsOf(CLIENT)?.length, S1R_LIMITS.maxClients - 1, 'the client with its own row is counted once')
		insert.run('client-over', `vdr-settle:0x${'f'.repeat(64)}`, '0x' + '02'.repeat(32))
		assert.equal(internals(ledger).otherClientsOf(CLIENT), null, '16 others with the client over the cap')
		const a = job(CLIENT, [[100, 1, cnet]])
		assert.equal(sealRaw(ledger, a, [nonce(30)]).outcome, 'unknown')
		assert.equal(currentScan(ledger), null, 'over the cap, no scan is registered')
		assert.equal(nonceCount(db), 0)
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('S1-R: a clean result is never displaced by another key; a third key waits while a scan runs; a seal releases its own result', () => {
	const { dir, ledger, db } = setup()
	try {
		const a = job(CLIENT, [[100, 1, cnet]])
		const b = job(OTHER_CLIENT, [[200, 1, cnet]])
		const c = job('vdr-third', [[300, 1, cnet]])
		assert.equal(sealRaw(ledger, a, [nonce(40)]).outcome, 'unknown')
		ledger.drainCrossKeyScan()
		const aBinding = currentScan(ledger)?.binding
		assert.equal(currentScan(ledger)?.status, 'clean')
		assert.equal(sealRaw(ledger, b, [nonce(41)]).outcome, 'unknown')
		assert.equal(internals(ledger).crossKeys.get(aBinding!)?.status, 'clean', "A's clean result is not displaced by B")
		assert.equal(sealRaw(ledger, c, [nonce(42)]).outcome, 'unknown')
		assert.equal(internals(ledger).crossKeys.size, 2, 'while B scans, C registers nothing')
		ledger.drainCrossKeyScan()
		assert.equal(sealRaw(ledger, c, [nonce(42)]).outcome, 'unknown')
		assert.equal(internals(ledger).crossKeys.size, 3)
		ledger.drainCrossKeyScan()
		assert.equal(sealRaw(ledger, a, [nonce(40)]).outcome, 'sealed')
		assert.equal(internals(ledger).crossKeys.has(aBinding!), false, 'the sealed key releases its result')
		assert.equal(nonceCount(db), 1)
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('S1-R: no statement on the seal path or in a scan segment plans a full SCAN', () => {
	const { dir, ledger, db } = setup()
	try {
		fillRows(db, 3, 'plan')
		const other = job(OTHER_CLIENT, [[200, 1, cnet]])
		ledger.acceptJob(other.reservation, other.call, other.rows)
		const owned = job(CLIENT, [[100, 1, cnet + 1n]])
		ledger.acceptJob(owned.reservation, owned.call, owned.rows)
		const real = db.prepare.bind(db)
		const seen: string[] = []
		db.prepare = ((sql: string) => {
			seen.push(sql)
			return real(sql)
		}) as typeof db.prepare
		try {
			const blocked = job(CLIENT, [[100, 1, cnet]])
			sealRaw(ledger, blocked, [nonce(31)])
			ledger.drainCrossKeyScan()
			sealRaw(ledger, blocked, [nonce(31)])
			const clear = job(CLIENT, [[500, 2, cnet]])
			sealRaw(ledger, clear, [nonce(32)])
			ledger.drainCrossKeyScan()
			assert.equal(sealRaw(ledger, clear, [nonce(32)]).outcome, 'sealed')
		} finally {
			db.prepare = real as typeof db.prepare
		}
		assert.ok(seen.length > 0)
		// Exception, reported to PM-02: the identity read is a scan of a one-row table (written once by initializeClAdmission). Every other
		// statement must plan without SCAN; a SCAN of any other table fails here.
		const scans: string[] = []
		for (const sql of new Set(seen)) {
			const marks = (sql.match(/\?/g) ?? []).length
			const plan = (real(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(marks).fill(null)) as { detail: string }[]).map((row) => row.detail)
			if (plan.some((detail) => /\bSCAN\b/.test(detail))) scans.push(`${sql.replace(/\s+/g, ' ').slice(0, 120)} :: ${plan.join(' | ')}`)
		}
		assert.deepEqual(scans.filter((line) => !line.startsWith('SELECT instance_id,provisioning_state FROM identity ')), [], 'a SCAN other than the identity read')
		assert.equal(scans.length, 1, 'only the identity read may SCAN')
	} finally { ledger.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('S1-R preconditions: cl_request_rows is never deleted, replaced, dropped or renamed, event_key is never updated, and VACUUM never runs', () => {
	const srcDir = join(__dirname, '..', '..', 'src')
	for (const file of readdirSync(srcDir).filter((name) => name.endsWith('.ts'))) {
		const code = readFileSync(join(srcDir, file), 'utf8').split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n')
		assert.equal(/\bdelete\s+from\s+cl_request_rows\b/i.test(code), false, `${file}: DELETE on cl_request_rows`)
		assert.equal(/\breplace\s+into\s+cl_request_rows\b/i.test(code), false, `${file}: REPLACE on cl_request_rows`)
		assert.equal(/\bdrop\s+table\s+(if\s+exists\s+)?cl_request_rows\b/i.test(code), false, `${file}: DROP of cl_request_rows`)
		assert.equal(/\balter\s+table\s+cl_request_rows\b/i.test(code), false, `${file}: ALTER of cl_request_rows`)
		assert.equal(/\bvacuum\b/i.test(code), false, `${file}: VACUUM`)
		for (const match of code.matchAll(/update\s+cl_request_rows\s+set\s+([\s\S]*?)\s+where/gi)) {
			assert.equal(/\bevent_key\s*=/i.test(match[1]!), false, `${file}: UPDATE of event_key`)
		}
	}
})

test('config: clAttemptSeal must be a boolean, and it needs clScopeStop, clSignerPool and clAdmission', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-attempt-seal-config-'))
	try {
		const bad = join(dir, 'bad.json')
		writeFileSync(bad, JSON.stringify({ clAttemptSeal: 'yes' }))
		assert.throws(() => loadConfig(bad), /clAttemptSeal must be boolean/)
		const needsScope = join(dir, 'scope.json')
		writeFileSync(needsScope, JSON.stringify({ clAttemptSeal: true, dataDir: dir, adminSocket: join(dir, 'admin.sock'), policyFile: 'p.json', chains: { '1': {} } }))
		assert.throws(() => loadConfig(needsScope), /clAttemptSeal requires clScopeStop, clSignerPool and clAdmission/)
	} finally { rmSync(dir, { recursive: true, force: true }) }
})
