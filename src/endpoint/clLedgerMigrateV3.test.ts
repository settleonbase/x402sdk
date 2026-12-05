/**
 * CL 台账 v2 → v3 纯转换单测（框架 §7、§8 迁移部分）：迁移初值与缺种子拒绝。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { parseIntervals } from './clIntervalModel.js'
import { canonicalJson, ClLedgerMigrationRefused, migrateV2ToV3, sha256Hex, type MigrateOptions } from './clLedgerMigrateV3.js'

const SEED = 2_009_199
const KEY_A = `0x${'a1'.repeat(32)}`
const KEY_B = `0x${'b2'.repeat(32)}`
const KEY_C = `0x${'c3'.repeat(32)}`
const HASH = `0x${'d4'.repeat(32)}`

const OPTS: MigrateOptions = {
	seedBlock: SEED,
	sourceSha256: sha256Hex('source'),
	backupPath: '/tmp/unused-backup-path.bak',
	migratedAt: '2026-12-05T00:00:00.000Z',
}

function pendingRow(eventKey: string, blockNumber: number) {
	return { guardianId: '1', amount: '1', eventKey, blockNumber, withdrawalIndex: 0 }
}

function clJobIntent(intentId: string, status: string, blocks: number[]) {
	return {
		intentId,
		status,
		createdAt: '2026-12-04T00:00:00.000Z',
		updatedAt: '2026-12-04T00:00:00.000Z',
		to: `0x${'11'.repeat(20)}`,
		guardianIds: ['1'],
		amounts: ['1'],
		eventKeys: blocks.map((_, i) => `0x${(i + 1).toString(16).padStart(64, '0')}`),
		idempotencyKey: `vdr-settle:${intentId}`,
		requestFingerprint: HASH,
		data: '0x',
		scanLines: ['historical'],
		clJob: {
			sourceRows: blocks.map((blockNumber, i) => ({ blockNumber, withdrawalIndex: i, beneficiary: `0x${'22'.repeat(20)}` })),
			paidRows: [],
		},
	}
}

function v2(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		version: 2,
		boundaryH: { blockNumber: SEED + 500, blockHash: HASH },
		historicalCursor: SEED + 100,
		realtimeCursor: SEED + 120,
		pending: [pendingRow(KEY_A, SEED + 150)],
		settleIntents: [
			clJobIntent('open-1', 'prepared', [SEED + 300, SEED + 301]),
			clJobIntent('done-1', 'confirmed', [SEED + 10]),
			clJobIntent('dead-1', 'failed', [SEED + 11]),
		],
		signerControl: { stop: true },
		firstBatchSettledWei: '0',
		gasWaitStartedAt: '2026-12-01T00:00:00.000Z',
		metrics: {
			realtimeLatencyMsSamples: [5],
			historicalBlocksScannedTotal: 7,
			realtimeBlocksScannedTotal: 3,
			historicalPendingFlushed: 0,
			realtimePendingFlushed: 0,
			lastHistoryCursor: SEED + 100,
			lastRealtimeCursor: SEED + 120,
			updatedAt: '2026-12-04T00:00:00.000Z',
			realtimeSpans: [{ from: SEED + 1, to: SEED + 5 }],
			retiredBoundaries: [],
			explicitHolds: { version: 1, frozen: [KEY_B], held: [KEY_C] },
		},
		updatedAt: '2026-12-04T00:00:00.000Z',
		...overrides,
	}
}

test('refuses a ledger that is not version 2 (including an already migrated v3)', () => {
	assert.throws(() => migrateV2ToV3({ ...v2(), version: 3 }, OPTS), (e: unknown) => e instanceof ClLedgerMigrationRefused && e.code === 'NOT_V2')
	assert.throws(() => migrateV2ToV3(null, OPTS), (e: unknown) => e instanceof ClLedgerMigrationRefused && e.code === 'NOT_OBJECT')
})

test('refuses a missing or invalid seed (no default)', () => {
	for (const seedBlock of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
		assert.throws(() => migrateV2ToV3(v2(), { ...OPTS, seedBlock }), (e: unknown) => e instanceof ClLedgerMigrationRefused && e.code === 'SEED_INVALID')
	}
})

test('refuses pending rows at or below the seed rather than dropping them silently', () => {
	const raw = v2({ pending: [pendingRow(KEY_A, SEED), pendingRow(KEY_B, SEED + 3)] })
	assert.throws(() => migrateV2ToV3(raw, OPTS), (e: unknown) => e instanceof ClLedgerMigrationRefused && e.code === 'PENDING_BELOW_SEED')
})

test('refuses an open intent that has no clJob source rows', () => {
	const legacy = { ...clJobIntent('legacy-1', 'uncertain', [SEED + 9]), clJob: undefined }
	const raw = v2({ settleIntents: [legacy] })
	assert.throws(() => migrateV2ToV3(raw, OPTS), (e: unknown) => e instanceof ClLedgerMigrationRefused && e.code === 'LEGACY_OPEN_INTENT')
})

test('refuses an open intent whose row is at or below the seed', () => {
	const raw = v2({ settleIntents: [clJobIntent('open-2', 'broadcast', [SEED - 4])] })
	assert.throws(() => migrateV2ToV3(raw, OPTS), (e: unknown) => e instanceof ClLedgerMigrationRefused && e.code === 'OPEN_ROW_BELOW_SEED')
})

test('refuses an unknown intent status', () => {
	const raw = v2({ settleIntents: [clJobIntent('weird-1', 'mystery', [SEED + 2])] })
	assert.throws(() => migrateV2ToV3(raw, OPTS), (e: unknown) => e instanceof ClLedgerMigrationRefused && e.code === 'UNKNOWN_INTENT_STATUS')
})

test('migrates to v3 with B at the explicit seed, no pending, and only open intents kept', () => {
	const { ledger, receipt } = migrateV2ToV3(v2(), OPTS)
	assert.equal(ledger.version, 3)
	assert.deepEqual(ledger.catchupPaidThrough, { block: SEED })
	assert.deepEqual(ledger.followPaidRanges, [])
	assert.deepEqual(ledger.exceptions, [])
	assert.equal('pending' in ledger, false)
	assert.deepEqual((ledger.settleIntents as Array<{ intentId: string }>).map((i) => i.intentId), ['open-1'])
	assert.deepEqual(ledger.signerControl, { stop: true })
	assert.equal(ledger.firstBatchSettledWei, '0')
	assert.equal(ledger.gasWaitStartedAt, '2026-12-01T00:00:00.000Z')
	assert.equal(ledger.updatedAt, OPTS.migratedAt)
	assert.deepEqual(receipt.keptOpenIntentIds, ['open-1'])
	assert.equal(receipt.keptOpenRowCount, 2)
	assert.equal(receipt.droppedPendingCount, 1)
	assert.equal(receipt.droppedConfirmedCount, 1)
	assert.equal(receipt.droppedTerminalCount, 1)
})

test('keeps explicit holds and counters, and drops the realtime span and retired boundary metrics', () => {
	const { ledger } = migrateV2ToV3(v2(), OPTS)
	const metrics = ledger.metrics as Record<string, unknown>
	assert.deepEqual(metrics.explicitHolds, { version: 1, frozen: [KEY_B], held: [KEY_C] })
	assert.equal(metrics.historicalBlocksScannedTotal, 7)
	assert.equal('realtimeSpans' in metrics, false)
	assert.equal('retiredBoundaries' in metrics, false)
	assert.equal('realtimeLatencyMsSamples' in metrics, false)
})

test('the migrated interval fields pass the v3 interval loader', () => {
	const { ledger } = migrateV2ToV3(v2(), OPTS)
	assert.deepEqual(parseIntervals(ledger as { catchupPaidThrough?: unknown; followPaidRanges?: unknown }, 0), {
		paidThrough: { block: SEED },
		ranges: [],
	})
})

test('the receipt hashes the dropped material and is deterministic for the same input', () => {
	const a = migrateV2ToV3(v2(), OPTS).receipt
	const b = migrateV2ToV3(v2(), OPTS).receipt
	assert.deepEqual(a, b)
	assert.match(String(a.droppedPendingSha256), /^[0-9a-f]{64}$/)
	const changed = migrateV2ToV3(v2({ pending: [pendingRow(KEY_B, SEED + 151)] }), OPTS).receipt
	assert.notEqual(changed.droppedPendingSha256, a.droppedPendingSha256)
})

test('canonicalJson ignores key order', () => {
	assert.equal(canonicalJson({ b: 1, a: { d: 2, c: [3] } }), canonicalJson({ a: { c: [3], d: 2 }, b: 1 }))
})

test('refuses a ledger whose metrics.unresolved holds parked rows, and reports the count without migrating', () => {
	const parked = [pendingRow(KEY_B, SEED + 20), pendingRow(KEY_C, SEED + 21)]
	const base = v2().metrics as Record<string, unknown>
	assert.throws(
		() => migrateV2ToV3(v2({ metrics: { ...base, unresolved: parked } }), OPTS),
		(e: unknown) => e instanceof ClLedgerMigrationRefused && e.code === 'UNRESOLVED_PRESENT' && (e.detail as { count: number }).count === 2
	)
})

test('an empty metrics.unresolved list is retired: it is dropped and the migration proceeds', () => {
	const base = v2().metrics as Record<string, unknown>
	const { ledger } = migrateV2ToV3(v2({ metrics: { ...base, unresolved: [] } }), OPTS)
	assert.equal('unresolved' in (ledger.metrics as Record<string, unknown>), false)
})
