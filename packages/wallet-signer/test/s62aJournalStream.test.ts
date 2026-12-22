import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AuditLog } from '../src/audit'
import { Keyring } from '../src/keyring'
import { appendDurableJournalLine } from '../src/txJournal'
import { compactJournalFile, classifyJournalTail, forEachJournalLine, journalStoreVerdict, sealJournalTail } from '../src/txJournalStream'
import { TxManager, type TxJournalOptions, JOURNAL_COMPACT_AT_BYTES } from '../src/txManager'

// S62-A: streaming journal read, lossless startup compaction, residue handling, startup store check.
// Every state comparison below uses one stable digest of the in-memory state after a reload.

const ADDR = '0x' + '11'.repeat(20)
const HASH = (n: number): string => '0x' + n.toString(16).padStart(64, '0')

function row(id: string, o: { client?: string; key?: string; status?: string; nonce?: number; hash?: string; extra?: Record<string, unknown> } = {}): string {
	return JSON.stringify({
		id,
		client: o.client ?? 'cl-client',
		...(o.key !== undefined ? { idempotencyKey: o.key } : {}),
		status: o.status ?? 'sent',
		nonce: o.nonce ?? 0,
		chainId: 224422,
		from: ADDR,
		to: ADDR,
		hash: o.hash ?? HASH(7),
		hashes: [o.hash ?? HASH(7)],
		data: '0x',
		value: '0',
		createdAt: '2026-12-21T00:00:00.000Z',
		updatedAt: '2026-12-21T00:00:00.000Z',
		...(o.extra ?? {}),
	})
}

/** Private fields of a manager, read only for the state digest and the journal-trust assertions. */
function priv(m: TxManager): Record<string, any> {
	return m as unknown as Record<string, any>
}

function sortEntries(map: Map<string, unknown>): Array<[string, string]> {
	return [...map.entries()].map(([k, v]) => [k, String(v)] as [string, string]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

function stableStringify(value: unknown): string {
	return JSON.stringify(value, (_k, v: unknown) => {
		if (typeof v === 'bigint') return `bigint:${v.toString()}`
		if (v && typeof v === 'object' && !Array.isArray(v)) {
			const out: Record<string, unknown> = {}
			for (const key of Object.keys(v).sort()) out[key] = (v as Record<string, unknown>)[key]
			return out
		}
		return v
	})
}

/** Every in-memory field a reload produces that decides a payment or a query answer. Keys are sorted. */
function stateOf(m: TxManager): unknown {
	const p = priv(m)
	const records = [...(p.records as Map<string, unknown>).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
	const tickets = [...(p.clTickets as Map<string, any>).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([k, t]) => [k, { ...t, attempts: [...t.attempts.entries()] }])
	const addr = [...(p.addr as Map<string, any>).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([k, s]) => [k, { next: s.next, floor: s.floor, inflight: [...s.inflight].sort() }])
	return {
		trusted: p.clJournalTrusted,
		records,
		byKey: sortEntries(p.byKey as Map<string, unknown>),
		tickets,
		spent: sortEntries(p.spent as Map<string, unknown>),
		addr,
		retire: [...(p.fixedRetireMarkers as Map<string, unknown>).entries()],
		origHolds: sortEntries(p.clOriginalBudgetHolds as Map<string, unknown>),
		unpriced: [...(p.unpriced as Set<string>)].sort(),
	}
}

function digest(m: TxManager): string {
	return createHash('sha256').update(stableStringify(stateOf(m))).digest('hex')
}

function load(journalPath: string, extra: Partial<TxJournalOptions> = {}, dirForAudit?: string): TxManager {
	const auditDir = dirForAudit ?? join(journalPath, '..')
	return new TxManager({ 224422: { rpcUrls: ['http://127.0.0.1:1'] } }, new Keyring(), new AuditLog(join(auditDir, 'audit-s62a.jsonl')),
		{ send() {} }, journalPath, 1, undefined, undefined, { compactAtBytes: Number.POSITIVE_INFINITY, ...extra })
}

function withDir(fn: (dir: string) => void | Promise<void>): () => Promise<void> {
	return async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), 's62a-journal-')))
		try { await fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
	}
}

function seeded(seed: number): () => number {
	let s = seed >>> 0
	return () => {
		s = (s * 1664525 + 1013904223) >>> 0
		return s / 0x100000000
	}
}

/** A journal with repeated states per id, a shared idempotency key, a scope change, a ticket event and a bad line. */
function mixedJournal(): string {
	const lines: string[] = []
	lines.push(row('a', { key: 'K1', status: 'sent', nonce: 1 }))
	lines.push(row('b', { key: 'K1', status: 'sent', nonce: 2 }))
	lines.push(row('a', { key: 'K1', status: 'stuck', nonce: 1 }))
	lines.push(row('a', { key: 'K1', status: 'mined', nonce: 1 }))
	lines.push(JSON.stringify({ type: 'cl_ticket_observed', client: 'cl-client', ticketRef: 'T1', paymentKey: 'P1', requestFingerprint: HASH(9), trackingId: 'tr1', legacyHistory: false }))
	lines.push(row('c', { key: 'K2', status: 'sent', nonce: 3, client: 'other' }))
	lines.push(row('c', { key: 'K2', status: 'mined', nonce: 3, client: 'other' }))
	lines.push(row('d', { key: 'K3', status: 'sent', nonce: 4 }))
	lines.push(row('d', { key: 'K4', status: 'reverted', nonce: 4 }))
	lines.push(row('d', { key: 'K3', status: 'cancelled', nonce: 4 }))
	lines.push(row('e', { status: 'mined', nonce: 5 }))
	lines.push(row('e', { status: 'mined', nonce: 5 }))
	lines.push(row('e', { status: 'rejected', nonce: 5 }))
	lines.push('this is not json')
	lines.push(row('f', { key: 'K5', status: 'sent', nonce: 6 }))
	return lines.join('\n') + '\n'
}

test('streaming reader yields the same lines as a whole-file read, across chunk boundaries and multi-byte text', withDir((dir) => {
	const path = join(dir, 'big.jsonl')
	const rnd = seeded(42)
	const pieces: string[] = []
	let bytes = 0
	const target = 3 * 1024 * 1024
	while (bytes < target) {
		const kind = rnd()
		let line: string
		if (kind < 0.05) line = ''
		else if (kind < 0.1) line = `bad {"x":"${'中文🙂'.repeat(Math.floor(rnd() * 30))}`
		else line = row(`id-${Math.floor(rnd() * 500)}`, { key: `k${Math.floor(rnd() * 50)}`, status: 'sent', nonce: Math.floor(rnd() * 1000), extra: { note: '中文🙂'.repeat(Math.floor(rnd() * 40)) } })
		pieces.push(line)
		bytes += Buffer.byteLength(line) + 1
	}
	writeFileSync(path, pieces.join('\n') + '\n')
	const whole = readFileSync(path, 'utf8').split('\n')
	const expected = whole.slice(0, whole.length - 1)
	const seen: string[] = []
	const result = forEachJournalLine(path, (text, lineNo) => {
		assert.equal(lineNo, seen.length, 'line numbers are consecutive from 0')
		seen.push(text)
	})
	assert.equal(result.tail, null, 'a file ending in a newline has no tail')
	assert.equal(seen.length, expected.length)
	assert.ok(seen.every((line, i) => line === expected[i]), 'every line equals the whole-file split')
	assert.ok(statSync(path).size > 2 * 1024 * 1024, 'the sample spans more than one 1 MiB chunk')
}))

test('streaming reader returns an unterminated tail as bytes and never visits it', withDir((dir) => {
	const path = join(dir, 'tail.jsonl')
	writeFileSync(path, `${row('a')}\n{"id":"b","client":"c`)
	const seen: string[] = []
	const { tail } = forEachJournalLine(path, (text) => seen.push(text))
	assert.equal(seen.length, 1)
	assert.equal(tail?.toString('utf8'), '{"id":"b","client":"c')
}))

test('a whole record without its newline is accepted; a truncated residue is not and keeps the journal untrusted', withDir(async (dir) => {
	const complete = join(dir, 'complete.jsonl')
	writeFileSync(complete, `${row('a', { key: 'K1' })}\n${row('b', { key: 'K2', nonce: 1 })}`)
	const m1 = load(complete)
	assert.equal(priv(m1).clJournalTrusted, true, 'a whole tail record keeps the journal trusted')
	assert.ok(priv(m1).records.has('b'), 'the whole tail record is loaded')
	appendDurableJournalLine(complete, `${row('c', { key: 'K3', nonce: 2 })}\n`)
	const text = readFileSync(complete, 'utf8')
	assert.ok(text.includes(`${row('b', { key: 'K2', nonce: 1 })}\n${row('c', { key: 'K3', nonce: 2 })}\n`), 'the append seals the tail with a newline first')
	assert.equal(priv(load(complete)).records.size, 3)

	const residue = join(dir, 'residue.jsonl')
	const cut = '{"id":"x","client":"cl-client","idempotencyKey":"K9","status":"sen'
	writeFileSync(residue, `${row('a', { key: 'K1' })}\n${cut}`)
	const m2 = load(residue)
	assert.equal(priv(m2).clJournalTrusted, false, 'a truncated residue makes the journal untrusted')
	assert.equal(priv(m2).records.has('x'), false, 'a residue is never applied as a record')
	appendDurableJournalLine(residue, `${row('z', { key: 'K8', nonce: 3 })}\n`)
	const after = readFileSync(residue, 'utf8')
	assert.ok(after.includes(cut), 'the residue bytes stay in the file as evidence; nothing is truncated')
	assert.equal(after.split('\n').filter((l) => l.startsWith('{"id":"x"')).length, 1)
	const m3 = load(residue)
	assert.equal(priv(m3).clJournalTrusted, false, 'after a restart the residue still keeps the journal untrusted')
	assert.ok(priv(m3).records.has('z'), 'the new record is not glued onto the residue')
	const cov = await m3.clScopeCoverage()
	assert.equal(cov.pending, 0)
	assert.ok(cov.unknown >= 1, 'the residue and the untrusted journal both count as unknown')
}))

test('empty file, lone newline and a missing file load as an empty trusted journal', withDir((dir) => {
	const empty = join(dir, 'empty.jsonl')
	writeFileSync(empty, '')
	assert.equal(priv(load(empty)).clJournalTrusted, true)
	const nl = join(dir, 'nl.jsonl')
	writeFileSync(nl, '\n')
	assert.equal(priv(load(nl)).clJournalTrusted, true)
	assert.equal(priv(load(join(dir, 'missing.jsonl'))).clJournalTrusted, true)
}))

test('startup compaction is lossless: the reloaded state digest is identical before and after', withDir(async (dir) => {
	const path = join(dir, 'txjournal.jsonl')
	writeFileSync(path, mixedJournal())
	const copy = join(dir, 'uncompacted.jsonl')
	writeFileSync(copy, readFileSync(path))
	const before = load(copy)
	const beforeDigest = digest(before)
	const beforeCoverage = await before.clScopeCoverage()
	before.stop()

	const compacted = new TxManager({ 224422: { rpcUrls: ['http://127.0.0.1:1'] } }, new Keyring(), new AuditLog(join(dir, 'audit-s62a.jsonl')),
		{ send() {} }, path, 1, undefined, undefined, { compactAtBytes: 0 })
	compacted.stop()
	assert.ok(statSync(path).size < statSync(copy).size, 'the compacted journal is smaller')
	const after = load(path)
	assert.equal(digest(after), beforeDigest, 'records, idempotency index, tickets, spend and nonce floors are identical after compaction')
	assert.deepEqual(await after.clScopeCoverage(), beforeCoverage, 'query coverage is identical after compaction')
	assert.equal(priv(after).clJournalTrusted, false, 'the bad line keeps the journal untrusted after compaction too')
	after.stop()
	assert.ok(readFileSync(path, 'utf8').includes('this is not json'), 'a bad line is kept verbatim')
	assert.ok(!existsSync(`${path}.compact-tmp`), 'no temp file is left behind')
}))

test('compaction keeps the first and last row of each id, and never drops a row with another scope', withDir((dir) => {
	const path = join(dir, 'scopes.jsonl')
	const lines = [
		row('a', { key: 'K1', status: 'sent', nonce: 1 }),
		row('a', { key: 'K1', status: 'stuck', nonce: 1 }),
		row('a', { key: 'K2', status: 'stuck', nonce: 1 }),
		row('a', { key: 'K1', status: 'mined', nonce: 1 }),
		row('b', { key: 'K1', status: 'sent', nonce: 2 }),
		row('b', { status: 'stuck', nonce: 2 }),
		row('b', { key: 'K1', status: 'mined', nonce: 2 }),
	]
	writeFileSync(path, lines.join('\n') + '\n')
	const result = compactJournalFile(path, {
		accept: (v) => typeof v === 'object' && v !== null && 'id' in v,
		describe: (v) => {
			const r = v as { id: string; idempotencyKey?: string; client?: string; status: string }
			return { id: r.id, scope: r.idempotencyKey && r.client ? `${r.client}\n${r.idempotencyKey}` : null }
		},
		protect: () => false,
	})
	const kept = readFileSync(path, 'utf8').trim().split('\n')
	// Middle rows of "a" under K1 (stuck) is dropped; the K2 row (different scope) is kept; "b" has no scope on its middle row so it is kept.
	assert.equal(result.rowsDropped, 1)
	assert.equal(kept.length, lines.length - 1)
	assert.ok(kept.includes(lines[2]!), 'a middle row under a different scope is kept')
	assert.ok(kept.includes(lines[5]!), 'a middle row of an id whose first row has no scope is kept')
	assert.ok(!kept.includes(lines[1]!), 'the middle row of a shared scope is dropped')
}))

test('protected rows (fixed PM ids, retire markers) and ticket events are kept verbatim in order', withDir((dir) => {
	const path = join(dir, 'protected.jsonl')
	const retire = row('fixed-1', { key: 'FK', status: 'mined', nonce: 9, extra: { fixedOpsRetired: { retireId: 'r1' } } })
	const lines = [row('fixed-1', { key: 'FK', status: 'sent', nonce: 9 }), retire, row('fixed-1', { key: 'FK', status: 'mined', nonce: 9 }),
		JSON.stringify({ type: 'cl_ticket_observed', client: 'c', ticketRef: 'T', paymentKey: 'P', requestFingerprint: HASH(1), trackingId: 't', legacyHistory: false })]
	writeFileSync(path, lines.join('\n') + '\n')
	const result = compactJournalFile(path, {
		accept: (v) => typeof v === 'object' && v !== null && 'id' in v,
		describe: (v) => ('id' in (v as object) ? { id: (v as { id: string }).id, scope: (v as { idempotencyKey?: string }).idempotencyKey ?? null } : null),
		protect: (v) => (v as { fixedOpsRetired?: unknown }).fixedOpsRetired !== undefined || (v as { id?: string }).id === 'fixed-1',
	})
	assert.equal(result.rowsDropped, 0)
	assert.equal(readFileSync(path, 'utf8'), lines.join('\n') + '\n')
}))

test('crash points: original, original plus a stale temp file, and compacted each load to the same state', withDir(async (dir) => {
	const path = join(dir, 'txjournal.jsonl')
	writeFileSync(path, mixedJournal())
	const s0 = load(path)
	const d0 = digest(s0)
	s0.stop()

	// Crash before the rename: the original plus a half-written temp file.
	writeFileSync(`${path}.compact-tmp`, '{"id":"half')
	const s1 = load(path)
	assert.equal(digest(s1), d0, 'a stale temp file is ignored by the loader')
	s1.stop()

	// Compaction removes the stale temp file and completes; crash after rename loads the same state.
	const m = new TxManager({ 224422: { rpcUrls: ['http://127.0.0.1:1'] } }, new Keyring(), new AuditLog(join(dir, 'audit-s62a.jsonl')),
		{ send() {} }, path, 1, undefined, undefined, { compactAtBytes: 0 })
	m.stop()
	assert.ok(!existsSync(`${path}.compact-tmp`), 'the stale temp file is removed by the next compaction')
	assert.equal(digest(load(path)), d0, 'the compacted state loads to the same digest')
}))

test('sealing a tail never truncates; a clean file is left untouched', withDir((dir) => {
	const path = join(dir, 'seal.jsonl')
	writeFileSync(path, `${row('a')}\n${row('b')}`)
	sealJournalTail(path)
	assert.equal(readFileSync(path, 'utf8'), `${row('a')}\n${row('b')}\n`)
	const before = readFileSync(path)
	sealJournalTail(path)
	assert.deepEqual(readFileSync(path), before)
}))

test('classifyJournalTail: whole accepted record vs residue', () => {
	const accept = (v: unknown) => typeof v === 'object' && v !== null && 'id' in v
	assert.equal(classifyJournalTail(Buffer.from(row('x')), accept).kind, 'record')
	assert.equal(classifyJournalTail(Buffer.from('{"id":"x"'), accept).kind, 'residue')
	assert.equal(classifyJournalTail(Buffer.from('{"other":1}'), accept).kind, 'residue', 'an unaccepted whole line is a residue')
})

test('startup store check refuses legacy data with an empty new path, and both non-empty', withDir((dir) => {
	const legacy = join(dir, 'legacy', 'txjournal.jsonl')
	const next = join(dir, 'store', 'txjournal.jsonl')
	mkdirSync(join(dir, 'legacy'))
	mkdirSync(join(dir, 'store'))
	writeFileSync(legacy, `${row('a')}\n`)
	writeFileSync(next, '')
	assert.equal(journalStoreVerdict(next, legacy), 'legacy_data_new_empty')
	writeFileSync(next, `${row('b')}\n`)
	assert.equal(journalStoreVerdict(next, legacy), 'both_nonempty')
	assert.equal(journalStoreVerdict(legacy, legacy), 'ok', 'the same path is not checked against itself')
	assert.equal(journalStoreVerdict(join(dir, 'store', 'none.jsonl'), join(dir, 'legacy', 'none.jsonl')), 'ok', 'no data anywhere is ok')
	writeFileSync(legacy, '')
	assert.equal(journalStoreVerdict(next, legacy), 'ok', 'an empty legacy file is not data')
	assert.throws(() => {
		writeFileSync(legacy, `${row('a')}\n`)
		writeFileSync(next, '')
		load(next, { legacyJournalPath: legacy })
	}, /E_STORE_LEGACY_ONLY/)
	assert.throws(() => {
		writeFileSync(next, `${row('b')}\n`)
		load(next, { legacyJournalPath: legacy })
	}, /E_STORE_BOTH_PRESENT/)
}))

test('same-path guard: the journal path is the only journal path used by the four read and write sites', () => {
	const source = readFileSync(join(__dirname, '..', '..', 'src', 'txManager.ts'), 'utf8')
	const sites = {
		load: /forEachJournalLine\(this\.journalPath,/g,
		append: /appendDurableJournalLine\(this\.journalPath,/g,
		compact: /compactJournalFile\(this\.journalPath,/g,
		exists: /existsSync\(this\.journalPath\)/g,
	}
	const count = (re: RegExp, text: string) => (text.match(re) ?? []).length
	assert.equal(count(sites.load, source), 2, 'loadJournal and clScopeCoverage read through this.journalPath')
	assert.equal(count(sites.append, source), 3, 'every append goes through this.journalPath')
	assert.equal(count(sites.compact, source), 1, 'compaction writes through this.journalPath')
	assert.equal(count(sites.exists, source), 1, 'the existence check uses this.journalPath')
	assert.equal(count(/readFileSync\(/g, source), 0, 'txManager.ts has no whole-file journal read left')
	// Negative control on a copy: one site switched to a legacy path must be rejected by the same count.
	const switched = source.replace('forEachJournalLine(this.journalPath,', 'forEachJournalLine(legacyJournal,')
	assert.notEqual(count(sites.load, switched), 2, 'a switched site is detected by the guard')
})

test('same-path: a manager started on a store reads, compacts and appends in that store only', withDir(async (dir) => {
	const store = join(dir, 'store')
	mkdirSync(store)
	const path = join(store, 'txjournal.jsonl')
	writeFileSync(path, mixedJournal())
	const m = new TxManager({ 224422: { rpcUrls: ['http://127.0.0.1:1'] } }, new Keyring(), new AuditLog(join(store, 'audit-s62a.jsonl')),
		{ send() {} }, path, 1, undefined, undefined, { compactAtBytes: 0 })
	assert.ok(priv(m).records.has('f'), 'the loader read the store path')
	assert.equal(typeof (await m.clScopeCoverage()).unknown, 'number')
	m.stop()
	assert.deepEqual(readdirSync(dir), ['store'], 'nothing was written outside the store directory')
	assert.ok(readdirSync(store).includes('txjournal.jsonl'))
	assert.ok(!readdirSync(store).some((f) => f.includes('compact-tmp')), 'no temp file is left in the store')
	assert.ok(statSync(path).size > 0)
}))

test('compaction keeps a truncated residue in place and the journal untrusted; a whole tail record is kept and sealed', withDir(async (dir) => {
	const residuePath = join(dir, 'residue.jsonl')
	const cut = '{"id":"x","client":"cl-client","idempotencyKey":"K9","status":"sen'
	writeFileSync(residuePath, `${row('a', { key: 'K1', status: 'sent', nonce: 1 })}\n${row('a', { key: 'K1', status: 'mined', nonce: 1 })}\n${cut}`)
	const m = new TxManager({ 224422: { rpcUrls: ['http://127.0.0.1:1'] } }, new Keyring(), new AuditLog(join(dir, 'audit-s62a.jsonl')),
		{ send() {} }, residuePath, 1, undefined, undefined, { compactAtBytes: 0 })
	m.stop()
	const text = readFileSync(residuePath, 'utf8')
	assert.ok(text.endsWith(cut), 'the residue bytes are kept verbatim at the end of the compacted file')
	assert.equal(text.split('\n').filter((l) => l.startsWith('{"id":"a"')).length, 2, 'first and last rows of "a" are kept')
	assert.equal(priv(load(residuePath)).clJournalTrusted, false, 'the compacted residue keeps the journal untrusted')

	const wholePath = join(dir, 'whole.jsonl')
	writeFileSync(wholePath, `${row('a', { key: 'K1', status: 'sent', nonce: 1 })}\n${row('b', { key: 'K2', status: 'sent', nonce: 2 })}`)
	const m2 = new TxManager({ 224422: { rpcUrls: ['http://127.0.0.1:1'] } }, new Keyring(), new AuditLog(join(dir, 'audit-s62a.jsonl')),
		{ send() {} }, wholePath, 1, undefined, undefined, { compactAtBytes: 0 })
	m2.stop()
	assert.ok(readFileSync(wholePath, 'utf8').endsWith('\n'), 'a whole tail record is sealed with its newline by compaction')
	assert.equal(priv(load(wholePath)).clJournalTrusted, true, 'a whole tail record keeps the journal trusted')
	assert.ok(priv(load(wholePath)).records.has('b'))
}))

test('startup compaction threshold default is half of 512 MiB', () => {
	assert.equal(JOURNAL_COMPACT_AT_BYTES, 256 * 1024 * 1024)
	assert.ok(JOURNAL_COMPACT_AT_BYTES < 536870888, 'the threshold sits below the V8 string ceiling in bytes')
})
