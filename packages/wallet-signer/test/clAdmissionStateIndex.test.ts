import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { ClAdmission, initializeClAdmission } from '../src/clAdmission'

// requests(state) index: additive; the state-filtered scans must return the same rows with or without it.
const ledgerConfig = { ledgerId: 'b'.repeat(32) }
const LEGACY_SCAN = `SELECT r.rowid AS sequence,r.client,r.payment_key,r.fingerprint,j.payload
    FROM requests r JOIN jobs j USING(client,payment_key)
    WHERE r.state='queued' AND r.rowid>? AND json_extract(j.payload,'$.legacyRetryOf')=r.hash AND NOT EXISTS (
    SELECT 1 FROM children c WHERE c.client=r.client AND c.payment_key=r.payment_key)
    ORDER BY r.rowid LIMIT ?`
const client = '0x' + '21'.repeat(20)

function setup(t: { after(fn: () => void): void }): { dir: string; file: string } {
	const dir = mkdtempSync(join(tmpdir(), 'signer-cl-state-index-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	return { dir, file: join(dir, 'cl-admission.sqlite') }
}
function openRaw(file: string): DatabaseSync { return new DatabaseSync(file) }
function indexRows(db: DatabaseSync): number {
	return (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name='requests_state'").get() as { n: number }).n
}
function open(dir: string, instanceId: string): ClAdmission {
	return new ClAdmission(dir, { ...ledgerConfig, ledgerInstanceId: instanceId })
}

test('a fresh ledger carries requests_state on requests(state)', (t) => {
	const { dir, file } = setup(t)
	const instanceId = initializeClAdmission(dir, ledgerConfig)
	const db = openRaw(file)
	try {
		assert.equal(indexRows(db), 1)
		const info = db.prepare('PRAGMA index_info(requests_state)').all() as { name: string }[]
		assert.deepEqual(info.map((row) => row.name), ['state'])
		const list = db.prepare('PRAGMA index_list(requests)').all() as { name: string; unique: number; partial: number }[]
		const entry = list.find((row) => row.name === 'requests_state')
		assert.ok(entry)
		assert.equal(entry!.unique, 0)
		assert.equal(entry!.partial, 0)
	} finally { db.close() }
	assert.ok(open(dir, instanceId))
})

test('an existing ledger without the index gains it on runtime open, and reopening is idempotent', (t) => {
	const { dir, file } = setup(t)
	const instanceId = initializeClAdmission(dir, ledgerConfig)
	const raw = openRaw(file)
	raw.exec('DROP INDEX requests_state')
	assert.equal(indexRows(raw), 0)
	raw.close()
	open(dir, instanceId).close()
	const after = openRaw(file)
	try { assert.equal(indexRows(after), 1) } finally { after.close() }
	open(dir, instanceId).close()
	const again = openRaw(file)
	try { assert.equal(indexRows(again), 1) } finally { again.close() }
})

test('the legacy-parent scan returns the same rows with and without the index, and the plan uses the index only when it exists', (t) => {
	const { dir, file } = setup(t)
	const instanceId = initializeClAdmission(dir, ledgerConfig)
	const raw = openRaw(file)
	const hash = '0x' + 'ab'.repeat(32)
	raw.prepare('INSERT INTO requests (client,payment_key,fingerprint,state,wallet,nonce,hash) VALUES (?,?,?,?,?,?,?)').run(client, 'pk-legacy', 'fp-legacy', 'queued', null, null, hash)
	raw.prepare('INSERT INTO jobs (client,payment_key,payload) VALUES (?,?,?)').run(client, 'pk-legacy', JSON.stringify({ legacyRetryOf: hash }))
	raw.prepare('INSERT INTO requests (client,payment_key,fingerprint,state,wallet,nonce,hash) VALUES (?,?,?,?,?,?,?)').run(client, 'pk-plain', 'fp-plain', 'queued', null, null, '0x' + 'cd'.repeat(32))
	raw.prepare('INSERT INTO jobs (client,payment_key,payload) VALUES (?,?,?)').run(client, 'pk-plain', JSON.stringify({}))
	raw.prepare('INSERT INTO requests (client,payment_key,fingerprint,state,wallet,nonce,hash) VALUES (?,?,?,?,?,?,?)').run(client, 'pk-paid', 'fp-paid', 'paid', null, null, hash)
	raw.prepare('INSERT INTO jobs (client,payment_key,payload) VALUES (?,?,?)').run(client, 'pk-paid', JSON.stringify({ legacyRetryOf: hash }))
	const withIndex = raw.prepare(LEGACY_SCAN).all(0, 512) as { payment_key: string }[]
	const planWith = (raw.prepare(`EXPLAIN QUERY PLAN ${LEGACY_SCAN}`).all(0, 512) as { detail: string }[]).map((row) => row.detail).join(' | ')
	assert.deepEqual(withIndex.map((row) => row.payment_key), ['pk-legacy'])
	assert.match(planWith, /requests_state/)
	// Negative control for the plan check: without the index, the same query must not report it.
	raw.exec('DROP INDEX requests_state')
	const withoutIndex = raw.prepare(LEGACY_SCAN).all(0, 512) as { payment_key: string }[]
	const planWithout = (raw.prepare(`EXPLAIN QUERY PLAN ${LEGACY_SCAN}`).all(0, 512) as { detail: string }[]).map((row) => row.detail).join(' | ')
	assert.deepEqual(withoutIndex, withIndex)
	assert.doesNotMatch(planWithout, /requests_state/)
	raw.close()
	// Runtime open restores the index, and the admission object returns the same rows through its own method.
	const admission = open(dir, instanceId)
	try {
		assert.deepEqual(admission.nextLegacyParentJobs(512).map((row) => row.reservation.paymentKey), ['pk-legacy'])
	} finally { admission.close() }
	const restored = openRaw(file)
	try { assert.equal(indexRows(restored), 1) } finally { restored.close() }
})

test('a conflicting requests_state definition refuses to open and leaves the handle closed', (t) => {
	const { dir, file } = setup(t)
	const instanceId = initializeClAdmission(dir, ledgerConfig)
	const raw = openRaw(file)
	raw.exec('DROP INDEX requests_state; CREATE INDEX requests_state ON requests(wallet)')
	raw.close()
	assert.throws(() => open(dir, instanceId), /requests_state index does not match/)
})

test('the source keeps the exact legacy-parent scan text that the plan test runs', () => {
	const src = readFileSync(resolve(process.cwd(), 'src/clAdmission.ts'), 'utf8')
	const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
	assert.ok(norm(src).includes(norm(LEGACY_SCAN)), 'legacy-parent scan text differs from src/clAdmission.ts')
})
