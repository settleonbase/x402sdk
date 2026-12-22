import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

// Storage gate (S62-B). The pure evaluate() takes measurements as data; the CLI test injects a mount table.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const gate = require(join(__dirname, '..', '..', 'store-gate', 'storeGate.cjs')) as {
	evaluate: (input: Record<string, unknown>) => { verdict: string; exitCode: number; blockers: string[]; warnings: string[]; growth: string }
}
const CLI = join(__dirname, '..', '..', 'store-gate', 'storeGate.cjs')
const LIMIT = 512 * 1024 * 1024
const NOW = Date.parse('2026-12-21T12:00:00Z')

// Secure volume of 1000 units: used = pct * 10, so the boundaries are exact.
const secureAt = (pct: number) => ({ mount: '/srv/secure', source: '/dev/mapper/secure-x', usedBytes: pct * 10, availBytes: 1000 - pct * 10 })
const source = (over: Record<string, unknown> = {}) => ({
	phase: 'source',
	requiredPhase: 'source',
	nowMs: NOW,
	secure: secureAt(10),
	journal: { path: '/srv/secure/wallet-signer/log/txjournal.jsonl', bytes: 1000 },
	limitBytes: LIMIT,
	...over,
})
const target = (over: Record<string, unknown> = {}) => ({
	phase: 'target',
	requiredPhase: 'target',
	nowMs: NOW,
	secure: secureAt(10),
	journal: { path: '/var/lib/wallet-signer-store/txjournal.jsonl', bytes: 1000 },
	limitBytes: LIMIT,
	store: { dir: '/var/lib/wallet-signer-store', source: '/dev/md4' },
	expectStoreSource: '/dev/md4',
	manifest: [{ name: 'txjournal.jsonl', bytes: 1000, sha256: 'a'.repeat(64) }],
	measured: [{ name: 'txjournal.jsonl', bytes: 1000, sha256: 'a'.repeat(64) }],
	...over,
})

test('usage boundary: 74% passes', () => {
	const r = gate.evaluate(source({ secure: secureAt(74) }))
	assert.equal(r.verdict, 'PASS')
	assert.equal(r.exitCode, 0)
})

test('usage boundary: 74.9% passes (exact arithmetic, not rounded up to 75)', () => {
	const r = gate.evaluate(source({ secure: { mount: '/srv/secure', source: '/dev/mapper/secure-x', usedBytes: 749, availBytes: 251 } }))
	assert.equal(r.verdict, 'PASS')
})

test('usage boundary: 75% warns and still allows routine release', () => {
	const r = gate.evaluate(source({ secure: secureAt(75) }))
	assert.equal(r.verdict, 'WARN')
	assert.deepEqual(r.warnings, ['secure_usage_at_or_above_75'])
	assert.equal(r.exitCode, 0)
})

test('usage boundary: 84% warns', () => {
	const r = gate.evaluate(source({ secure: secureAt(84) }))
	assert.equal(r.verdict, 'WARN')
})

test('usage boundary: 85% blocks routine release', () => {
	const r = gate.evaluate(source({ secure: secureAt(85) }))
	assert.equal(r.verdict, 'BLOCK')
	assert.deepEqual(r.blockers, ['secure_usage_at_or_above_85'])
	assert.equal(r.exitCode, 2)
})

test('missing measurement blocks, never passes: secure usage', () => {
	const r = gate.evaluate(source({ secure: undefined }))
	assert.equal(r.verdict, 'BLOCK')
	assert.ok(r.blockers.includes('missing_secure_usage'))
})

test('missing measurement blocks: secure source unknown', () => {
	const r = gate.evaluate(source({ secure: { mount: '/srv/secure', usedBytes: 10, availBytes: 90 } }))
	assert.ok(r.blockers.includes('missing_secure_source'))
})

test('missing measurement blocks: journal bytes not measured', () => {
	const r = gate.evaluate(source({ journal: undefined }))
	assert.ok(r.blockers.includes('missing_journal_bytes'))
})

test('journal: at the limit blocks, below it passes', () => {
	assert.ok(gate.evaluate(source({ journal: { bytes: LIMIT } })).blockers.includes('journal_at_or_above_limit'))
	assert.equal(gate.evaluate(source({ journal: { bytes: LIMIT - 1 } })).verdict, 'PASS')
})

test('growth: two samples give bytes per hour and an ETA to the limit', () => {
	const r = gate.evaluate(source({ journal: { bytes: 2000 }, sample: { atMs: NOW - 3600000, bytes: 1000 } }))
	assert.match(r.growth, /1000 bytes\/h over 1\.000 h; reaches limit in/)
})

test('growth: without a previous sample the growth is reported as unmeasured', () => {
	const r = gate.evaluate(source())
	assert.match(r.growth, /^unmeasured/)
	assert.equal(r.verdict, 'PASS')
})

test('phase misuse: a source result cannot stand in for the target check', () => {
	const r = gate.evaluate(source({ requiredPhase: 'target' }))
	assert.equal(r.verdict, 'BLOCK')
	assert.ok(r.blockers.includes('phase_mismatch'))
})

test('wrong volume: target store on a source other than md4 blocks', () => {
	const r = gate.evaluate(target({ store: { dir: '/var/lib/wallet-signer-store', source: '/dev/sdx7' } }))
	assert.ok(r.blockers.includes('wrong_store_volume'))
})

test('wrong volume: target store on the encrypted source blocks even if expected', () => {
	const r = gate.evaluate(target({ store: { dir: '/var/lib/wallet-signer-store', source: '/dev/mapper/secure-x' }, expectStoreSource: '/dev/mapper/secure-x' }))
	assert.ok(r.blockers.includes('store_on_secure_volume'))
})

test('wrong volume: unknown store source blocks', () => {
	const r = gate.evaluate(target({ store: { dir: '/var/lib/wallet-signer-store' } }))
	assert.ok(r.blockers.includes('missing_store_source'))
})

test('target: a store file that differs from the source record blocks (bytes or sha)', () => {
	assert.ok(gate.evaluate(target({ measured: [{ name: 'txjournal.jsonl', bytes: 999, sha256: 'a'.repeat(64) }] })).blockers.includes('target_mismatch'))
	assert.ok(gate.evaluate(target({ measured: [{ name: 'txjournal.jsonl', bytes: 1000, sha256: 'b'.repeat(64) }] })).blockers.includes('target_mismatch'))
})

test('target: an unmeasured store file blocks; a missing manifest blocks', () => {
	assert.ok(gate.evaluate(target({ measured: [] })).blockers.includes('missing_target_measurement'))
	assert.ok(gate.evaluate(target({ manifest: undefined })).blockers.includes('missing_manifest'))
})

test('target: exact match with the source record passes', () => {
	const r = gate.evaluate(target())
	assert.equal(r.verdict, 'PASS')
})

test('CLI: an injected mount table gives the secure source; a missing table blocks with exit 2', () => {
	const dir = mkdtempSync(join(tmpdir(), 'store-gate-'))
	try {
		const journal = join(dir, 'txjournal.jsonl')
		writeFileSync(journal, 'line-1\n')
		const mountinfo = join(dir, 'mountinfo')
		writeFileSync(mountinfo, [
			'36 1 8:1 / / rw,relatime - ext4 /dev/md4 rw',
			`40 36 253:0 / ${dir} rw,relatime - ext4 /dev/mapper/secure-x rw`,
		].join('\n'))
		const ok = spawnSync(process.execPath, [CLI, '--phase', 'source', '--secure-mount', dir, '--mountinfo', mountinfo, '--journal', journal], { encoding: 'utf8' })
		// Usage of the real volume depends on the host, so only host-independent fields are asserted here;
		// the usage thresholds are covered by the pure evaluate() cases above.
		const report = JSON.parse(ok.stdout)
		assert.equal(report.secure.source, '/dev/mapper/secure-x')
		assert.equal(report.journalBytes, 7)
		assert.ok(!report.blockers.includes('missing_secure_source'))
		assert.ok(!report.blockers.includes('missing_journal_bytes'))
		const missing = spawnSync(process.execPath, [CLI, '--phase', 'source', '--secure-mount', dir, '--mountinfo', join(dir, 'absent'), '--journal', journal], { encoding: 'utf8' })
		assert.equal(missing.status, 2)
		assert.ok(JSON.parse(missing.stdout).blockers.includes('missing_secure_source'))
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})
