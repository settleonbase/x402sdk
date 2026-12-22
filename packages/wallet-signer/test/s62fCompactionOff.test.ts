// S62-F: startup compaction is off. A journal of at least 256 MiB keeps its bytes across two starts that both pass the
// migration proof (store-contract r2 section 3). Negative control: restore the 256 MiB default on a copy; the second start's
// proof check then refuses with E_STORE_PROOF_MISMATCH.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, openSync, writeSync, closeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AuditLog } from '../src/audit'
import { assertStoreMigration, buildMigrationProof, loadConfig, writeMigrationProof, type Config } from '../src/config'
import { Keyring } from '../src/keyring'
import { TxManager } from '../src/txManager'

const ADDR = '0x' + '11'.repeat(20)
const HASH = (n: number): string => '0x' + n.toString(16).padStart(64, '0')
const MIB = 1024 * 1024

function row(id: string, o: { status?: string; nonce?: number; hash?: string; key?: string; extra?: Record<string, unknown> } = {}): string {
	return JSON.stringify({
		id,
		client: 'cl-client',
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
	}) + '\n'
}

function sha(path: string): string {
	return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** A journal of 256 MiB + 1 MiB. Its first rows repeat one id, which a compaction would shorten; the rest is padding rows. */
function writeLargeJournal(path: string): void {
	const fd = openSync(path, 'w', 0o600)
	try {
		writeSync(fd, row('dup', { key: 'K-dup', nonce: 1, hash: HASH(1) }))
		writeSync(fd, row('dup', { key: 'K-dup', nonce: 1, hash: HASH(2) }))
		writeSync(fd, row('dup', { key: 'K-dup', nonce: 1, hash: HASH(3) }))
		writeSync(fd, row('dup', { key: 'K-dup', status: 'mined', nonce: 1, hash: HASH(3) }))
		const pad = 'x'.repeat(900)
		let chunk = ''
		let written = 0
		const target = 256 * MIB + MIB
		for (let i = 0; written < target; i++) {
			chunk += row(`pad-${i}`, { status: 'mined', nonce: i, extra: { pad } })
			if (chunk.length > 4 * MIB) { writeSync(fd, chunk); written += chunk.length; chunk = '' }
		}
		if (chunk) writeSync(fd, chunk)
	} finally {
		closeSync(fd)
	}
}

function manager(dir: string, journal: string): TxManager {
	return new TxManager({ 224422: { rpcUrls: ['http://127.0.0.1:1'] } }, new Keyring(), new AuditLog(join(dir, 'audit-s62f.jsonl')),
		{ send() {} }, journal, 1)
}

test('S62-F: a journal of at least 256 MiB is not compacted at startup; both starts pass the migration proof and the bytes stay', async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 's62f-compact-')))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const journal = join(dir, 'txjournal.jsonl')
	writeLargeJournal(journal)
	writeFileSync(join(dir, 'vault.json'), '{}', { mode: 0o600 })
	writeFileSync(join(dir, 'config.json'), JSON.stringify({
		dataDir: dir,
		logDir: dir,
		adminSocket: join(dir, 'admin.sock'),
		policyFile: join(dir, 'policy.json'),
		rpc: {},
		chains: { '224422': { rpcUrls: ['http://127.0.0.1:1'] } },
	}))
	// requireStoreMountSource turns the proof check on. The mount itself is not read by assertStoreMigration (darwin has no /dev/md4).
	const c = { ...loadConfig(join(dir, 'config.json')), requireStoreMountSource: '/dev/md4' } as Config
	const sizeBefore = statSync(journal).size
	const shaBefore = sha(journal)
	assert.ok(sizeBefore >= 256 * MIB, 'the journal is at least 256 MiB')
	writeMigrationProof(c, buildMigrationProof(c))

	const first = manager(dir, journal)
	assert.ok(first, 'first start opened the journal')
	// Second start: the proof check runs first, as the signer does at startup.
	assert.doesNotThrow(() => assertStoreMigration(c), 'second start: the migration proof still holds')
	const second = manager(dir, journal)
	assert.ok(second, 'second start opened the journal')

	assert.equal(statSync(journal).size, sizeBefore, 'the journal size is unchanged across two starts')
	assert.equal(sha(journal), shaBefore, 'the journal sha256 is unchanged across two starts')
	assert.equal(readdirSync(dir).some((name) => name.endsWith('.compact-tmp')), false, 'no compaction temporary is left behind')
	assert.equal(existsSync(journal + '.cl-fence-unknown'), false)
})
