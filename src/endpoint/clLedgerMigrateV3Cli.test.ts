/**
 * Offline v2 → v3 migration CLI (refusal, writer lock and backup order): refusal writes no backup, a held writer lock refuses,
 * and a clean source is backed up exclusively before the v3 ledger replaces it. Runs the compiled CLI in a child process.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { runClLedgerMigrateV3 } from './clLedgerMigrateV3Cli.js'
import { sha256Hex } from './clLedgerMigrateV3.js'
import { buildClJobPayment } from './vdrPayoutSigner.js'
import { prepareClJobIntent, withdrawalEventKey, type SettleIntent } from './vdrDualCursor.js'

void runClLedgerMigrateV3 // keeps the CLI module in the compiled program (the child process runs its file)

const CLI = path.join(__dirname, 'clLedgerMigrateV3Cli.js')
const SEED = 2_009_199
const HASH = `0x${'d4'.repeat(32)}`

function v2(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		version: 2,
		boundaryH: { blockNumber: SEED + 500, blockHash: HASH },
		historicalCursor: SEED + 100,
		realtimeCursor: SEED + 120,
		pending: [],
		settleIntents: [],
		signerControl: { stop: true },
		firstBatchSettledWei: '0',
		gasWaitStartedAt: '2026-12-01T00:00:00.000Z',
		metrics: {
			realtimeLatencyMsSamples: [],
			historicalBlocksScannedTotal: 0,
			realtimeBlocksScannedTotal: 0,
			historicalPendingFlushed: 0,
			realtimePendingFlushed: 0,
			lastHistoryCursor: SEED + 100,
			lastRealtimeCursor: SEED + 120,
			updatedAt: '2026-12-04T00:00:00.000Z',
		},
		updatedAt: '2026-12-04T00:00:00.000Z',
		...overrides,
	}
}

function setup(source: Record<string, unknown>): { dir: string; file: string; text: string } {
	const dir = mkdtempSync(path.join(process.env.VDR_TEST_TMP || tmpdir(), 'cl-migrate-cli-'))
	const file = path.join(dir, 'state.json')
	const text = JSON.stringify(source)
	writeFileSync(file, text)
	return { dir, file, text }
}

function runCli(file: string, extra: Record<string, string> = {}) {
	return spawnSync(process.execPath, [CLI], {
		env: {
			PATH: process.env.PATH ?? '',
			NODE_PATH: process.env.NODE_PATH ?? '',
			CL_LEDGER_MIGRATE_CONFIRM_OFFLINE: '1',
			CATCHUP_SEED_BLOCK: String(SEED),
			CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file,
			...extra,
		},
		encoding: 'utf8',
	})
}

const backups = (dir: string) => readdirSync(dir).filter((n) => n.endsWith('.bak'))

test('a refused source writes no backup and leaves the ledger unchanged (exit 3)', () => {
	const { dir, file, text } = setup(v2({ metrics: { ...(v2().metrics as object), unresolved: [{ eventKey: `0x${'a1'.repeat(32)}` }] } }))
	const result = runCli(file)
	assert.equal(result.status, 3, result.stderr)
	assert.deepEqual(backups(dir), [], 'no .bak is left on refusal')
	assert.equal(readFileSync(file, 'utf8'), text, 'the source is unchanged')
})

test('a held writer lock refuses before anything is read or written (exit 6)', () => {
	const { dir, file, text } = setup(v2())
	mkdirSync(path.join(dir, `.${path.basename(file)}.claim-writer-lock`))
	const result = runCli(file)
	assert.equal(result.status, 6, result.stderr)
	assert.deepEqual(backups(dir), [])
	assert.equal(readFileSync(file, 'utf8'), text)
})

test('a clean source is backed up exclusively, then replaced by a version 3 ledger that loads', () => {
	const { dir, file, text } = setup(v2())
	const result = runCli(file)
	assert.equal(result.status, 0, result.stderr)
	const files = backups(dir)
	assert.equal(files.length, 1, 'exactly one backup')
	assert.equal(readFileSync(path.join(dir, files[0]!), 'utf8'), text, 'the backup is the original source')
	const written = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
	assert.equal(written.version, 3)
	assert.equal(existsSync(`${file}.tmp`), false)
})

// ---- Explicit drop switch (CL_MIGRATE_DROP_LEGACY_OPEN_INTENTS): exact count, optional digest list, refusal before any write ----

const DROP_COUNT = 'CL_MIGRATE_DROP_LEGACY_OPEN_INTENTS'
const DROP_LIST = 'CL_MIGRATE_DROP_LEGACY_OPEN_INTENTS_LIST_SHA256'
const LEGACY_A = 'leg-1'
const LEGACY_B = 'leg-2'

function legacyOpen(intentId: string, status: string): Record<string, unknown> {
	return {
		intentId,
		status,
		createdAt: '2026-12-02T00:00:00.000Z',
		updatedAt: '2026-12-02T00:00:00.000Z',
		to: `0x${'11'.repeat(20)}`,
		guardianIds: ['1'],
		amounts: ['1'],
		eventKeys: [`0x${'a1'.repeat(32)}`],
		idempotencyKey: `vdr-settle:${HASH}`,
		requestFingerprint: HASH,
		data: '0x',
		scanLines: ['historical'],
	}
}

/** A real prepared clJob intent over withdrawals (block, index), built by the same builders the v3 loader's own tests use. */
function validOpenIntent(rows: Array<{ block: number; index: number }>): SettleIntent {
	const keys = rows.map((r) => withdrawalEventKey(r.block, r.index))
	const payment = buildClJobPayment({
		keyArray: 'test-key-array',
		to: `0x${'5a'.repeat(20)}`,
		guardianIds: rows.map(() => 1n),
		amounts: rows.map(() => 1_000_000n),
		eventKeys: keys,
		clSourceRows: rows.map((r) => ({ blockNumber: r.block, withdrawalIndex: r.index, beneficiary: `0x${'33'.repeat(20)}` })),
	})
	return prepareClJobIntent(payment, rows.map((r, i) => ({
		guardianId: '1', amount: '1000000', eventKey: keys[i]!, blockNumber: r.block, withdrawalIndex: r.index, scanLine: 'historical' as const,
	})))
}

function listDigest(intentIds: string[]): string {
	return sha256Hex(intentIds.map((id) => sha256Hex(id)).sort().join('\n'))
}

test('legacy open intents without the drop switch are refused (exit 3): no backup, ledger unchanged', () => {
	const { dir, file, text } = setup(v2({ settleIntents: [legacyOpen(LEGACY_A, 'uncertain')] }))
	const result = runCli(file)
	assert.equal(result.status, 3, result.stderr)
	assert.match(result.stderr, /LEGACY_OPEN_INTENT/)
	assert.deepEqual(backups(dir), [])
	assert.equal(readFileSync(file, 'utf8'), text)
})

test('a drop count that does not match refuses (exit 3): no backup, ledger unchanged', () => {
	const { dir, file, text } = setup(v2({ settleIntents: [legacyOpen(LEGACY_A, 'uncertain')] }))
	const result = runCli(file, { [DROP_COUNT]: '2' })
	assert.equal(result.status, 3, result.stderr)
	assert.match(result.stderr, /LEGACY_DROP_COUNT_MISMATCH/)
	assert.deepEqual(backups(dir), [])
	assert.equal(readFileSync(file, 'utf8'), text)
})

test('a malformed drop count refuses (exit 3) before anything is written: zero, sign, text, fraction, blank, too many digits', () => {
	const { dir, file, text } = setup(v2({ settleIntents: [legacyOpen(LEGACY_A, 'uncertain')] }))
	for (const value of ['0', '-1', 'two', '1.5', '', ' ', '1000000']) {
		const result = runCli(file, { [DROP_COUNT]: value })
		assert.equal(result.status, 3, `value ${JSON.stringify(value)}: ${result.stderr}`)
	}
	assert.deepEqual(backups(dir), [])
	assert.equal(readFileSync(file, 'utf8'), text)
})

test('a digest list without a count, or a malformed digest list, refuses (exit 3)', () => {
	const { dir, file, text } = setup(v2({ settleIntents: [legacyOpen(LEGACY_A, 'uncertain')] }))
	const withoutCount = runCli(file, { [DROP_LIST]: listDigest([LEGACY_A]) })
	assert.equal(withoutCount.status, 3, withoutCount.stderr)
	const malformed = runCli(file, { [DROP_COUNT]: '1', [DROP_LIST]: 'ABC' })
	assert.equal(malformed.status, 3, malformed.stderr)
	assert.deepEqual(backups(dir), [])
	assert.equal(readFileSync(file, 'utf8'), text)
})

test('the exact count drops the legacy open intents: one backup, a version 3 ledger, and a receipt with count and digests only', () => {
	const { dir, file, text } = setup(v2({ settleIntents: [legacyOpen(LEGACY_A, 'uncertain'), legacyOpen(LEGACY_B, 'uncertain'), legacyOpen('done-legacy', 'confirmed')] }))
	const result = runCli(file, { [DROP_COUNT]: '2', [DROP_LIST]: listDigest([LEGACY_A, LEGACY_B]) })
	assert.equal(result.status, 0, result.stderr)
	const files = backups(dir)
	assert.equal(files.length, 1, 'exactly one backup')
	assert.equal(readFileSync(path.join(dir, files[0]!), 'utf8'), text)
	const receipt = JSON.parse(result.stdout) as Record<string, unknown>
	assert.equal(receipt.droppedLegacyOpenIntentCount, 2)
	assert.deepEqual(receipt.droppedLegacyOpenIntentIdSha256, [sha256Hex(LEGACY_A), sha256Hex(LEGACY_B)].sort())
	assert.equal(receipt.droppedLegacyOpenListSha256, listDigest([LEGACY_A, LEGACY_B]))
	assert.equal(result.stdout.includes(`0x${'11'.repeat(20)}`), false, 'the receipt carries no address')
	const written = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
	assert.equal(written.version, 3)
	assert.deepEqual(written.settleIntents, [])
})

test('a wrong digest list with the exact count refuses (exit 3) and leaves the ledger unchanged', () => {
	const { dir, file, text } = setup(v2({ settleIntents: [legacyOpen(LEGACY_A, 'uncertain'), legacyOpen(LEGACY_B, 'uncertain')] }))
	const result = runCli(file, { [DROP_COUNT]: '2', [DROP_LIST]: listDigest([LEGACY_A, 'leg-other']) })
	assert.equal(result.status, 3, result.stderr)
	assert.match(result.stderr, /LEGACY_DROP_LIST_MISMATCH/)
	assert.deepEqual(backups(dir), [])
	assert.equal(readFileSync(file, 'utf8'), text)
})

test('mixed: a source-row open intent stays, the legacy pair is dropped, and the migrated image loads', () => {
	const kept = validOpenIntent([{ block: SEED + 300, index: 0 }])
	const { file } = setup(v2({ settleIntents: [legacyOpen(LEGACY_A, 'uncertain'), legacyOpen(LEGACY_B, 'uncertain'), kept] }))
	const result = runCli(file, { [DROP_COUNT]: '2' })
	assert.equal(result.status, 0, result.stderr)
	const written = JSON.parse(readFileSync(file, 'utf8')) as { settleIntents: Array<{ intentId: string }> }
	assert.deepEqual(written.settleIntents.map((i) => i.intentId), [kept.intentId])
})
