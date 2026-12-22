import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
	MIGRATION_PROOF,
	assertStoreDir,
	assertStoreMigration,
	OPTIONAL_STORE_FILES,
	buildMigrationProof,
	loadConfig,
	paths,
	type Config,
	type StoreFs,
} from '../src/config'

// Storage layout checks for the signer store (S62-B). Every filesystem call goes to an in-memory double,
// so the suite never touches the real mount table or the real disk.

const SECURE = '/srv/secure/wallet-signer'
const LOG = '/srv/secure/wallet-signer/log'
const STORE = '/var/lib/wallet-signer-store'
const AUDIT = '/var/lib/wallet-signer-audit'
const MOUNTINFO = [
	'36 1 8:1 / / rw,relatime - ext4 /dev/md4 rw',
	'40 36 253:0 / /srv/secure rw,relatime - ext4 /dev/mapper/secure-x rw',
].join('\n')

type Node = { kind: 'dir' | 'file'; dev: number; uid: number; mode: number; content?: Buffer }

function cfgOf(over: Partial<Config> = {}): Config {
	return {
		dataDir: SECURE,
		logDir: LOG,
		storeDir: STORE,
		auditDir: AUDIT,
		requireAuditMountSource: '/dev/md4',
		requireMountPoint: '/srv/secure',
		requireMountSource: '/dev/mapper/secure-x',
		requireStoreMountSource: '/dev/md4',
		adminSocket: '/run/wallet-signer/admin.sock',
		adminSocketMode: 0o660,
		policyFile: '/etc/wallet-signer/policy.json',
		deniedAddressesFile: join(SECURE, 'denied-addresses.json'),
		rpc: {},
		chains: {},
		...over,
	} as unknown as Config
}

/**
 * In-memory filesystem. `nodes` maps absolute paths to nodes; directories are listed by their children.
 * Missing entries throw ENOENT like the real calls do.
 */
function fsDouble(nodes: Record<string, Node>, mountinfo: string | (() => string) = MOUNTINFO): StoreFs {
	const need = (p: string): Node => {
		const n = nodes[p]
		if (!n) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
		return n
	}
	return {
		lstat: (p) => {
			const n = need(p)
			return { isDirectory: () => n.kind === 'dir', isFile: () => n.kind === 'file', isSymbolicLink: () => false, uid: n.uid, mode: n.mode }
		},
		stat: (p) => {
			const n = need(p)
			return { dev: n.dev, uid: n.uid }
		},
		realpath: (p) => p,
		readMountinfo: () => (typeof mountinfo === 'function' ? mountinfo() : mountinfo),
		exists: (p) => p in nodes,
		readText: (p) => need(p).content!.toString('utf8'),
		sizeOf: (p) => need(p).content!.length,
		hashPrefix: (p, bytes) => {
			const c = need(p).content!
			if (bytes > c.length) throw new Error(`${p} is shorter than ${bytes} bytes`)
			return createHash('sha256').update(c.subarray(0, bytes)).digest('hex')
		},
		listDir: (p) => Object.keys(nodes).filter((k) => k.startsWith(`${p}/`) && !k.slice(p.length + 1).includes('/')).map((k) => k.slice(p.length + 1)),
	}
}

/** Standard secure and store directories. dataDir and storeDir sit on different devices with the same owner. */
function dirs(over: Record<string, Partial<Node>> = {}): Record<string, Node> {
	const base: Record<string, Node> = {
		'/srv/secure': { kind: 'dir', dev: 2, uid: 502, mode: 0o700 },
		[SECURE]: { kind: 'dir', dev: 2, uid: 502, mode: 0o700 },
		[LOG]: { kind: 'dir', dev: 2, uid: 502, mode: 0o700 },
		'/var/lib': { kind: 'dir', dev: 1, uid: 0, mode: 0o755 },
		[STORE]: { kind: 'dir', dev: 1, uid: 502, mode: 0o700 },
		[AUDIT]: { kind: 'dir', dev: 1, uid: 502, mode: 0o700 },
	}
	for (const [p, patch] of Object.entries(over)) base[p] = { ...base[p]!, ...patch }
	return base
}

const file = (text: string): Node => ({ kind: 'file', dev: 2, uid: 502, mode: 0o600, content: Buffer.from(text) })
const sha = (text: string): string => createHash('sha256').update(Buffer.from(text)).digest('hex')
const VAULT = join(SECURE, 'vault.json')
const JOURNAL = 'line-1\nline-2\n'
const proofOf = (files: { name: string; kind: 'append' | 'database'; bytes: number; sha256: string }[], mode: 'migrated' | 'fresh' = 'migrated') =>
	JSON.stringify({ version: 1, mode, files })
const proofJournal = (text = JOURNAL) => ({ name: 'txjournal.jsonl', kind: 'append' as const, bytes: Buffer.byteLength(text), sha256: sha(text) })

function codeOf(fn: () => void): string {
	try {
		fn()
	} catch (e) {
		const m = /^\[(E_[A-Z_]+)\]/.exec((e as Error).message)
		return m ? m[1]! : `UNCODED:${(e as Error).message}`
	}
	return 'OK'
}

// ---- mount and directory checks ------------------------------------------------------------------------------

test('store: a real directory on the expected md4 source passes', () => {
	assert.equal(codeOf(() => assertStoreDir(cfgOf(), fsDouble(dirs()))), 'OK')
})

test('store: a directory on the encrypted source is refused (E_STORE_ON_SECURE_VOLUME)', () => {
	const mi = MOUNTINFO + '\n50 36 253:1 / ' + STORE + ' rw - ext4 /dev/mapper/secure-x rw'
	assert.equal(codeOf(() => assertStoreDir(cfgOf(), fsDouble(dirs(), mi))), 'E_STORE_ON_SECURE_VOLUME')
})

test('store: an unknown mount source is refused, fail closed (E_STORE_MOUNT_UNKNOWN)', () => {
	assert.equal(codeOf(() => assertStoreDir(cfgOf(), fsDouble(dirs(), 'garbage, not a mount table'))), 'E_STORE_MOUNT_UNKNOWN')
})

test('store: an unreadable mount table is refused, fail closed (E_STORE_MOUNT_UNREADABLE)', () => {
	const unreadable = () => {
		throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
	}
	assert.equal(codeOf(() => assertStoreDir(cfgOf(), fsDouble(dirs(), unreadable))), 'E_STORE_MOUNT_UNREADABLE')
})

test('store: a wrong source is refused (E_STORE_MOUNT_MISMATCH)', () => {
	assert.equal(codeOf(() => assertStoreDir(cfgOf({ requireStoreMountSource: '/dev/sdx7' }), fsDouble(dirs()))), 'E_STORE_MOUNT_MISMATCH')
})

test('store: a missing directory is refused and never created (E_STORE_DIR_INVALID)', () => {
	const d = dirs()
	delete d[STORE]
	assert.equal(codeOf(() => assertStoreDir(cfgOf(), fsDouble(d))), 'E_STORE_DIR_INVALID')
})

test('store: group or other access is refused (E_STORE_PERMS), owner must match dataDir', () => {
	assert.equal(codeOf(() => assertStoreDir(cfgOf(), fsDouble(dirs({ [STORE]: { mode: 0o750 } })))), 'E_STORE_PERMS')
	assert.equal(codeOf(() => assertStoreDir(cfgOf(), fsDouble(dirs({ [STORE]: { uid: 501 } })))), 'E_STORE_PERMS')
})

test('store: a directory under /tmp or under the encrypted volume is refused (E_STORE_DIR_INVALID)', () => {
	const tmp = dirs({ '/tmp/store': { kind: 'dir', dev: 1, uid: 502, mode: 0o700 } })
	assert.equal(codeOf(() => assertStoreDir(cfgOf({ storeDir: '/tmp/store' }), fsDouble(tmp))), 'E_STORE_DIR_INVALID')
	const inSecure = dirs({ [join(SECURE, 'store')]: { kind: 'dir', dev: 2, uid: 502, mode: 0o700 } })
	assert.equal(codeOf(() => assertStoreDir(cfgOf({ storeDir: join(SECURE, 'store') }), fsDouble(inSecure))), 'E_STORE_DIR_INVALID')
})

test('store: a store on the same device as dataDir is refused (E_STORE_DIR_INVALID)', () => {
	assert.equal(codeOf(() => assertStoreDir(cfgOf(), fsDouble(dirs({ [STORE]: { dev: 2 } })))), 'E_STORE_DIR_INVALID')
})

// ---- config loader and path mapping --------------------------------------------------------------------------

test('config: requireMountPoint without storeDir, without requireStoreMountSource, or without auditDir is refused', () => {
	const dir = mkdtempSync(join(tmpdir(), 'store-cfg-'))
	try {
		const base = { dataDir: SECURE, adminSocket: '/run/a.sock', policyFile: '/etc/p.json', chains: { '1': {} }, requireMountPoint: '/srv/secure', requireMountSource: '/dev/mapper/secure-x' }
		const write = (name: string, body: object) => {
			const p = join(dir, `${name}.json`)
			writeFileSync(p, JSON.stringify(body))
			return p
		}
		const full = { ...base, storeDir: STORE, requireStoreMountSource: '/dev/md4', auditDir: AUDIT }
		assert.equal(codeOf(() => loadConfig(write('nostore2', { ...base, auditDir: AUDIT, requireStoreMountSource: '/dev/md4' }))), 'E_STORE_DIR_REQUIRED')
		assert.equal(codeOf(() => loadConfig(write('nosrc', { ...full, requireStoreMountSource: undefined }))), 'E_STORE_SOURCE_REQUIRED')
		assert.equal(codeOf(() => loadConfig(write('noaudit', { ...full, auditDir: undefined }))), 'E_AUDIT_DIR_REQUIRED')
		const ok = loadConfig(write('ok', full))
		assert.equal(ok.storeDir, STORE)
		assert.equal(ok.requireStoreMountSource, '/dev/md4')
		assert.equal(ok.clAdmission, undefined, 'no CL admission configured in this fixture')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('paths: journal, typed replay and CL database all derive from storeDir; audit stays in auditDir', () => {
	const p = paths(cfgOf())
	assert.equal(p.journal, join(STORE, 'txjournal.jsonl'))
	assert.equal(p.typedDataReplay, join(STORE, 'typed-data-replay.jsonl'))
	assert.equal(p.clAdmissionDb, join(STORE, 'cl-admission.sqlite'))
	assert.equal(p.audit, join(AUDIT, 'audit.jsonl'))
	assert.equal(p.vault, join(SECURE, 'vault.json'), 'key material stays on the encrypted volume')
	for (const v of [p.journal, p.typedDataReplay, p.clAdmissionDb]) assert.ok(!v.startsWith(SECURE) && !v.startsWith(LOG), `${v} must not be on the legacy locations`)
})

// ---- startup state matrix (migration) ------------------------------------------------------------------------

type State = {
	vault?: boolean
	store?: Record<string, string>
	legacy?: Record<string, string>
	proof?: string
	extra?: Record<string, Node>
	dirOver?: Record<string, Partial<Node>>
}

function stateFs(s: State): StoreFs {
	const nodes = dirs(s.dirOver)
	if (s.vault) nodes[VAULT] = file('encrypted-keys')
	for (const [name, text] of Object.entries(s.store ?? {})) nodes[join(STORE, name)] = file(text)
	for (const [name, text] of Object.entries(s.legacy ?? {})) nodes[join(LOG, name)] = file(text)
	if (s.proof !== undefined) nodes[join(SECURE, MIGRATION_PROOF)] = file(s.proof)
	Object.assign(nodes, s.extra ?? {})
	return fsDouble(nodes)
}

const migrated = (text = JOURNAL) => proofOf([proofJournal(text)])

test('migration: a never-initialized machine with an empty store may start', () => {
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({}))), 'OK')
})

test('migration: store data without key material is refused (E_STORE_UNINITIALIZED_STATE)', () => {
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ store: { 'txjournal.jsonl': JOURNAL } }))), 'E_STORE_UNINITIALIZED_STATE')
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ proof: migrated() }))), 'E_STORE_UNINITIALIZED_STATE')
})

test('migration: an initialized instance with an empty store and no proof is refused (E_STORE_PROOF_MISSING)', () => {
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true }))), 'E_STORE_PROOF_MISSING')
})

test('migration: an initialized instance with a matching proof starts', () => {
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, store: { 'txjournal.jsonl': JOURNAL }, proof: migrated() }))), 'OK')
})

test('migration: append-only growth after the proof still starts (prefix unchanged)', () => {
	const grown = JOURNAL + 'line-3\n'
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, store: { 'txjournal.jsonl': grown }, proof: migrated() }))), 'OK')
})

test('migration: a deleted new store with the proof still on the encrypted volume is refused (E_STORE_STATE_INCOMPLETE)', () => {
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, store: {}, proof: migrated() }))), 'E_STORE_STATE_INCOMPLETE')
})

test('migration: a truncated journal is refused (E_STORE_STATE_INCOMPLETE)', () => {
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, store: { 'txjournal.jsonl': 'line-1\n' }, proof: migrated() }))), 'E_STORE_STATE_INCOMPLETE')
})

test('migration: a journal whose proven prefix changed is refused (E_STORE_PROOF_MISMATCH)', () => {
	const flipped = JOURNAL.replace('line-1', 'LINE-1')
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, store: { 'txjournal.jsonl': flipped }, proof: migrated() }))), 'E_STORE_PROOF_MISMATCH')
})

test('migration: a legacy copy beside the new copy is refused (E_STORE_BOTH_PRESENT)', () => {
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, store: { 'txjournal.jsonl': JOURNAL }, legacy: { 'txjournal.jsonl': JOURNAL }, proof: migrated() }))), 'E_STORE_BOTH_PRESENT')
})

test('migration: a legacy copy with an empty store is refused, no empty store is created (E_STORE_LEGACY_ONLY)', () => {
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, legacy: { 'txjournal.jsonl': JOURNAL } }))), 'E_STORE_LEGACY_ONLY')
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ legacy: { 'txjournal.jsonl': JOURNAL } }))), 'E_STORE_LEGACY_ONLY')
})

test('migration: a leftover temporary name is refused and never read as a store file (E_STORE_PARTIAL_LEFTOVER)', () => {
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, store: { '.txjournal.jsonl.migrating': JOURNAL }, legacy: { 'txjournal.jsonl': JOURNAL } }))), 'E_STORE_PARTIAL_LEFTOVER')
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, store: { 'txjournal.jsonl.migrating': JOURNAL }, proof: migrated() }))), 'E_STORE_PARTIAL_LEFTOVER')
})

test('migration: an unlisted store file is refused (E_STORE_STATE_INCOMPLETE)', () => {
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, store: { 'txjournal.jsonl': JOURNAL, 'cl-admission.sqlite': 'sql' }, proof: migrated() }))), 'E_STORE_STATE_INCOMPLETE')
})

test('migration: a sidecar without its database is refused (E_STORE_STATE_INCOMPLETE)', () => {
	const cl = proofOf([proofJournal(), { name: 'cl-admission.sqlite', kind: 'database', bytes: 3, sha256: sha('sql') }])
	const ok = stateFs({ vault: true, store: { 'txjournal.jsonl': JOURNAL, 'cl-admission.sqlite': 'sql', 'cl-admission.sqlite-wal': 'w' }, proof: cl })
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), ok)), 'OK')
	const orphan = stateFs({ vault: true, store: { 'txjournal.jsonl': JOURNAL, 'cl-admission.sqlite-wal': 'w' }, proof: migrated() })
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), orphan)), 'E_STORE_STATE_INCOMPLETE')
})

test('migration: a proof with an unknown shape or invalid JSON is refused (E_STORE_PROOF_INVALID)', () => {
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, store: { 'txjournal.jsonl': JOURNAL }, proof: '{not json' }))), 'E_STORE_PROOF_INVALID')
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, store: { 'txjournal.jsonl': JOURNAL }, proof: proofOf([proofJournal()]).replace('"version":1', '"version":2') }))), 'E_STORE_PROOF_INVALID')
})

test('migration: a fresh proof on an empty new machine starts; with no proof it does not', () => {
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, proof: proofOf([], 'fresh') }))), 'OK')
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, store: { 'txjournal.jsonl': JOURNAL }, proof: proofOf([], 'fresh') }))), 'OK')
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true }))), 'E_STORE_PROOF_MISSING')
})

test('migration: a wrong volume is refused even with a complete proof (E_STORE_MOUNT_MISMATCH)', () => {
	const wrong = stateFs({ vault: true, store: { 'txjournal.jsonl': JOURNAL }, proof: migrated() })
	assert.equal(codeOf(() => assertStoreDir(cfgOf({ requireStoreMountSource: '/dev/sdx7' }), wrong)), 'E_STORE_MOUNT_MISMATCH')
})

test('migration: the proof sits on the encrypted volume, so an emptied new store is refused even though the proof survives', () => {
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, proof: migrated() }))), 'E_STORE_STATE_INCOMPLETE')
})

test('migration: an interrupted migration never leaves an empty store that starts (each step)', () => {
	// Step 2: backup written to md4, source untouched, nothing promoted yet.
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, legacy: { 'txjournal.jsonl': JOURNAL } }))), 'E_STORE_LEGACY_ONLY')
	// Step 3: temporary copy in the target directory, source still in place.
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, store: { '.txjournal.jsonl.migrating': JOURNAL }, legacy: { 'txjournal.jsonl': JOURNAL } }))), 'E_STORE_PARTIAL_LEFTOVER')
	// Step 4: final name in place, source not yet disposed of.
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, store: { 'txjournal.jsonl': JOURNAL }, legacy: { 'txjournal.jsonl': JOURNAL } }))), 'E_STORE_BOTH_PRESENT')
	// Step 5: source moved to evidence, no proof written yet.
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, store: { 'txjournal.jsonl': JOURNAL } }))), 'E_STORE_PROOF_MISSING')
	// Step 6: proof written; the only state that starts.
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, store: { 'txjournal.jsonl': JOURNAL }, proof: migrated() }))), 'OK')
})

test('migration: an initialized instance with the proof, both copies missing, is refused (E_STORE_STATE_INCOMPLETE)', () => {
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, proof: migrated() }))), 'E_STORE_STATE_INCOMPLETE')
})

test('proof writer: buildMigrationProof hashes exactly the current bytes of each store file', () => {
	const built = buildMigrationProof(cfgOf(), stateFs({ vault: true, store: { 'txjournal.jsonl': JOURNAL } }))
	assert.deepEqual(built.files, [{ name: 'txjournal.jsonl', kind: 'append', bytes: Buffer.byteLength(JOURNAL), sha256: sha(JOURNAL) }])
	assert.equal(built.mode, 'migrated')
})

// ---- typed-data-replay.jsonl: optional (absent on the .77 host) --------------------------------------------

test('replay: absent before and after migration, with a migration proof, starts and creates no file', () => {
	const nodes = dirs()
	nodes[VAULT] = file('encrypted-keys')
	nodes[join(STORE, 'txjournal.jsonl')] = file(JOURNAL)
	nodes[join(SECURE, MIGRATION_PROOF)] = file(migrated())
	const before = Object.keys(nodes).sort().join('|')
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), fsDouble(nodes))), 'OK')
	assert.equal(Object.keys(nodes).sort().join('|'), before, 'the check itself never adds a file')
	assert.ok(!(join(STORE, 'typed-data-replay.jsonl') in nodes), 'no empty replay file is created')
})

test('replay: a copy written by the runtime after migration (unlisted) starts', () => {
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, store: { 'txjournal.jsonl': JOURNAL, 'typed-data-replay.jsonl': 'r\n' }, proof: migrated() }))), 'OK')
})

test('replay: legacy copy only, with the new copy absent, is refused (E_STORE_LEGACY_ONLY)', () => {
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, store: { 'txjournal.jsonl': JOURNAL }, legacy: { 'typed-data-replay.jsonl': 'r\n' }, proof: migrated() }))), 'E_STORE_LEGACY_ONLY')
})

test('replay: legacy and new copies both present are refused (E_STORE_BOTH_PRESENT)', () => {
	assert.equal(codeOf(() => assertStoreMigration(cfgOf(), stateFs({ vault: true, store: { 'txjournal.jsonl': JOURNAL, 'typed-data-replay.jsonl': 'r\n' }, legacy: { 'typed-data-replay.jsonl': 'r\n' }, proof: migrated() }))), 'E_STORE_BOTH_PRESENT')
})

test('replay: the exemption is explicit and covers only typed-data-replay.jsonl', () => {
	assert.deepEqual([...OPTIONAL_STORE_FILES], ['typed-data-replay.jsonl'])
})

test('required: with CL admission configured, a proof that omits cl-admission.sqlite is refused (E_STORE_STATE_INCOMPLETE)', () => {
	const cfg = cfgOf({ clAdmission: { ledgerId: '0'.repeat(32), dbDir: STORE } as unknown as Config['clAdmission'] })
	assert.equal(codeOf(() => assertStoreMigration(cfg, stateFs({ vault: true, store: { 'txjournal.jsonl': JOURNAL }, proof: migrated() }))), 'E_STORE_STATE_INCOMPLETE')
})
