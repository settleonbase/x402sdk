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
