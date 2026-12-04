// FIXTURE-SYNTHETIC: the rows and values in this file are synthetic test fixtures; no chain evidence is claimed by them.
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { UnresolvedSidecar, UNRESOLVED_COMPACT_MIN_DEAD, type ParkedRow } from './unresolvedSidecar'

const noHome = (): boolean => false
const key = (i: number): string => '0x' + i.toString(16).padStart(64, '0')
const AMT = '3176711000000000'

function row(i: number, reason = 'validator_pubkey_unknown'): ParkedRow {
	return { eventKey: key(i), blockNumber: 100 + i, withdrawalIndex: i, validatorIndex: 2000 + i, amount: AMT, scanLine: 'historical', reason }
}

function dir(): string {
	return mkdtempSync(path.join(process.env.VDR_TEST_TMP || tmpdir(), 'unresolved-sidecar-'))
}

function sidecarFile(): string {
	return path.join(dir(), 'state.json.unresolved.jsonl')
}

test('park indexes each row once; counts split unknown from validUnbound; a row reads back exactly', () => {
	const file = sidecarFile()
	const { sidecar } = UnresolvedSidecar.open(file, noHome)
	assert.equal(sidecar.park([row(1), row(2), row(3, 'validUnbound:unregistered_gid0')], noHome), 3)
	assert.deepEqual(
		{ unknown: sidecar.counts().unknown, validUnbound: sidecar.counts().validUnbound, total: sidecar.counts().total },
		{ unknown: 2, validUnbound: 1, total: 3 }
	)
	assert.deepEqual(sidecar.readRow(key(2)), row(2))
	assert.deepEqual(sidecar.locator(key(3)), { validatorIndex: 2003, blockNumber: 103 })
	assert.deepEqual(sidecar.counts().byReason, { validator_pubkey_unknown: 2, 'validUnbound:unregistered_gid0': 1 })
	assert.equal(sidecar.park([row(2)], noHome), 0, 'a key already parked is not parked twice')
	assert.equal(sidecar.counts().total, 3)
	assert.equal((statSync(file).mode & 0o777).toString(8), '600', 'the sidecar is private to the owner')
	sidecar.close()
})

test('reopening rebuilds the same index and counts from the file', () => {
	const file = sidecarFile()
	const first = UnresolvedSidecar.open(file, noHome).sidecar
	first.park([row(1), row(2, 'validUnbound:unregistered_gid0')], noHome)
	first.close()
	const { sidecar, report } = UnresolvedSidecar.open(file, noHome)
	assert.deepEqual(sidecar.counts(), { unknown: 1, validUnbound: 1, total: 2, bytes: statSync(file).size, dead: 0, byReason: { validator_pubkey_unknown: 1, 'validUnbound:unregistered_gid0': 1 } })
	assert.deepEqual(sidecar.readRow(key(1)), row(1))
	assert.equal(report.tornBytes, 0)
	sidecar.close()
})

test('tombstone removes a promoted row from the index, and the removal survives a reopen', () => {
	const file = sidecarFile()
	const { sidecar } = UnresolvedSidecar.open(file, noHome)
	sidecar.park([row(1), row(2)], noHome)
	sidecar.tombstone([key(1)], 'promoted')
	assert.equal(sidecar.has(key(1)), false)
	assert.equal(sidecar.counts().total, 1)
	sidecar.close()
	const reopened = UnresolvedSidecar.open(file, noHome).sidecar
	assert.equal(reopened.has(key(1)), false, 'the done record is replayed')
	assert.equal(reopened.has(key(2)), true)
	assert.equal(reopened.counts().dead, 2, 'the park line and the done line of the removed row are dead lines')
	reopened.close()
})

test('a torn last line is removed on open and reported; the next park appends after the last complete line', () => {
	const file = sidecarFile()
	const first = UnresolvedSidecar.open(file, noHome).sidecar
	first.park([row(1)], noHome)
	first.close()
	const complete = statSync(file).size
	appendFileSync(file, '6c1e\t{"op":"park","eventKey":"0x00')
	const { sidecar, report } = UnresolvedSidecar.open(file, noHome)
	assert.ok(report.tornBytes > 0, 'the torn tail is reported')
	assert.equal(statSync(file).size, complete, 'the torn tail is removed')
	assert.equal(sidecar.counts().total, 1)
	sidecar.park([row(2)], noHome)
	sidecar.close()
	const again = UnresolvedSidecar.open(file, noHome).sidecar
	assert.equal(again.counts().total, 2, 'the row parked after the repair is not buried behind the torn tail')
	again.close()
})

test('a complete line that fails its checksum makes the sidecar fail closed, and nothing is changed', () => {
	const file = sidecarFile()
	const first = UnresolvedSidecar.open(file, noHome).sidecar
	first.park([row(1), row(2)], noHome)
	first.close()
	const text = readFileSync(file, 'utf8').split('\n')
	text[0] = text[0]!.replace(/^[0-9a-f]{64}/, '0'.repeat(64))
	writeFileSync(file, text.join('\n'))
	const before = readFileSync(file, 'utf8')
	assert.throws(() => UnresolvedSidecar.open(file, noHome), /UNRESOLVED_SIDECAR_CORRUPT/)
	assert.equal(readFileSync(file, 'utf8'), before, 'a corrupt file is not truncated or rewritten')
})

test('a key that already has a home is dropped at load with a done record, and never counted again', () => {
	const file = sidecarFile()
	const first = UnresolvedSidecar.open(file, noHome).sidecar
	first.park([row(1), row(2)], noHome)
	first.close()
	const home = (k: string): boolean => k === key(1) // for example, pending in the ledger after a crash before its done record
	const { sidecar, report } = UnresolvedSidecar.open(file, home)
	assert.equal(report.deduped, 1)
	assert.equal(sidecar.has(key(1)), false)
	assert.equal(sidecar.counts().total, 1)
	sidecar.close()
	const reopened = UnresolvedSidecar.open(file, noHome).sidecar
	assert.equal(reopened.has(key(1)), false, 'the dropped row stays dropped after a reopen with no home')
	assert.equal(reopened.counts().total, 1)
	reopened.close()
})

test('a park line repeated by a restart is counted once and reported as a duplicate', () => {
	const file = sidecarFile()
	const first = UnresolvedSidecar.open(file, noHome).sidecar
	first.park([row(1)], noHome)
	first.close()
	appendFileSync(file, readFileSync(file, 'utf8')) // the same line again, as a crash between a park and a cursor write would leave
	const { sidecar, report } = UnresolvedSidecar.open(file, noHome)
	assert.equal(report.duplicates, 1)
	assert.equal(sidecar.counts().total, 1)
	sidecar.close()
})

test('crash after the park was appended but before the cursor was written: the row is kept, and a rescan does not park it twice', () => {
	const file = sidecarFile()
	const before = UnresolvedSidecar.open(file, noHome).sidecar
	before.park([row(7)], noHome)
	before.close() // the process dies here; the cursor write never happens
	const after = UnresolvedSidecar.open(file, noHome).sidecar
	assert.equal(after.has(key(7)), true, 'no loss: the parked row is still there')
	assert.equal(after.park([row(7)], noHome), 0, 'the rescan of the same block parks nothing new')
	assert.equal(after.counts().total, 1)
	after.close()
})

test('crash after the promotion reached the ledger but before its done record: the row is not parked again and is not counted', () => {
	const file = sidecarFile()
	const before = UnresolvedSidecar.open(file, noHome).sidecar
	before.park([row(8)], noHome)
	before.close() // the ledger already holds key(8) in pending; the done record was never written
	const inPending = (k: string): boolean => k === key(8)
	const after = UnresolvedSidecar.open(file, inPending)
	assert.equal(after.report.deduped, 1)
	assert.equal(after.sidecar.counts().total, 0, 'no double queue: the row is not counted as unresolved')
	assert.equal(after.sidecar.park([row(8)], inPending), 0, 'and a rescan does not park it again while its key is pending')
	after.sidecar.close()
})

test('compaction keeps every live row readable, shrinks the file, and survives a reopen', () => {
	const file = sidecarFile()
	const { sidecar } = UnresolvedSidecar.open(file, noHome)
	const rows = Array.from({ length: 1500 }, (_, i) => row(i + 1))
	sidecar.park(rows, noHome)
	sidecar.tombstone(rows.slice(0, 1000).map((r) => r.eventKey), 'promoted')
	const sizeBefore = statSync(file).size
	assert.equal(sidecar.counts().dead >= UNRESOLVED_COMPACT_MIN_DEAD, true)
	assert.equal(sidecar.compactIfWorthwhile(), true)
	assert.ok(statSync(file).size < sizeBefore, 'the file is smaller after compaction')
	assert.equal(sidecar.counts().total, 500)
	assert.equal(sidecar.counts().dead, 0)
	for (const r of rows.slice(1000)) assert.deepEqual(sidecar.readRow(r.eventKey), r)
	sidecar.close()
	const reopened = UnresolvedSidecar.open(file, noHome).sidecar
	assert.equal(reopened.counts().total, 500)
	assert.deepEqual(reopened.readRow(rows[1499]!.eventKey), rows[1499])
	reopened.close()
	assert.equal(readdirSync(path.dirname(file)).filter((n) => n.includes('.compact-')).length, 0, 'no temporary file is left behind')
})

test('compaction does not run while live rows outnumber dead lines', () => {
	const file = sidecarFile()
	const { sidecar } = UnresolvedSidecar.open(file, noHome)
	const rows = Array.from({ length: 1500 }, (_, i) => row(i + 1))
	sidecar.park(rows, noHome)
	sidecar.tombstone(rows.slice(0, 100).map((r) => r.eventKey), 'promoted')
	assert.equal(sidecar.compactIfWorthwhile(), false)
	sidecar.close()
})

test('an interrupted compaction leaves a temporary file; the next load removes it and keeps the sidecar intact', () => {
	const file = sidecarFile()
	const first = UnresolvedSidecar.open(file, noHome).sidecar
	first.park([row(1), row(2)], noHome)
	first.close()
	const stale = `${file}.compact-999-abcdef012345.tmp`
	writeFileSync(stale, 'partial garbage that was never renamed')
	const { sidecar, report } = UnresolvedSidecar.open(file, noHome)
	assert.deepEqual(report.staleTemps, [path.basename(stale)])
	assert.equal(existsSync(stale), false)
	assert.equal(sidecar.counts().total, 2, 'the live rows are unchanged by the interrupted compaction')
	sidecar.close()
})

test('a closed sidecar refuses to park: no write is made without an open file', () => {
	const file = sidecarFile()
	const { sidecar } = UnresolvedSidecar.open(file, noHome)
	sidecar.close()
	assert.throws(() => sidecar.park([row(1)], noHome), /UNRESOLVED_SIDECAR_CLOSED/)
	assert.equal(UnresolvedSidecar.open(file, noHome).sidecar.counts().total, 0)
})
