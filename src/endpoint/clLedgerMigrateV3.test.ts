/**
 * CL 台账 v2 → v3 纯转换单测（框架 §7、§8 迁移部分）：迁移初值与缺种子拒绝。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { parseIntervals } from './clIntervalModel.js'
import { canonicalJson, ClLedgerMigrationRefused, migrateV2ToV3, sha256Hex, type MigrateOptions } from './clLedgerMigrateV3.js'
import { buildClJobPayment } from './vdrPayoutSigner.js'
import { fromDiskV3, prepareClJobIntent, withdrawalEventKey, type SettleIntent } from './vdrDualCursor.js'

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

// ---- Explicit, count-checked drop of legacy open intents (CL_MIGRATE_DROP_LEGACY_OPEN_INTENTS) ----

const LEGACY_A = 'leg-1'
const LEGACY_B = 'leg-2'

/** A v2 intent in an open status that carries no clJob: the shape the drop is for. */
function legacyOpen(intentId: string, status: string): Record<string, unknown> {
	return {
		intentId,
		status,
		createdAt: '2026-12-02T00:00:00.000Z',
		updatedAt: '2026-12-02T00:00:00.000Z',
		to: `0x${'11'.repeat(20)}`,
		guardianIds: ['1'],
		amounts: ['1'],
		eventKeys: [KEY_A],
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

/** The list digest the optional check expects: SHA256 of the sorted intentId digests joined with LF. */
function listDigest(intentIds: string[]): string {
	return sha256Hex(intentIds.map((id) => sha256Hex(id)).sort().join('\n'))
}

function dropWith(expectedCount: number, expectedListSha256?: string): MigrateOptions {
	return { ...OPTS, dropLegacyOpenIntents: expectedListSha256 === undefined ? { expectedCount } : { expectedCount, expectedListSha256 } }
}

test('a legacy open intent is refused when the drop option is absent (the switch is never implied)', () => {
	const raw = v2({ settleIntents: [legacyOpen(LEGACY_A, 'uncertain')] })
	assert.throws(() => migrateV2ToV3(raw, OPTS), (e: unknown) => e instanceof ClLedgerMigrationRefused && e.code === 'LEGACY_OPEN_INTENT')
})

test('the drop refuses an invalid expected count: zero, negative, fractional, NaN and unsafe values', () => {
	const raw = v2({ settleIntents: [legacyOpen(LEGACY_A, 'uncertain')] })
	for (const expectedCount of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
		assert.throws(() => migrateV2ToV3(raw, dropWith(expectedCount)), (e: unknown) => e instanceof ClLedgerMigrationRefused && e.code === 'LEGACY_DROP_SWITCH_INVALID')
	}
})

test('the drop refuses a count that does not match: too few, too many, or no legacy open intent at all', () => {
	const raw = v2({ settleIntents: [legacyOpen(LEGACY_A, 'uncertain')] })
	assert.throws(() => migrateV2ToV3(raw, dropWith(2)), (e: unknown) => e instanceof ClLedgerMigrationRefused && e.code === 'LEGACY_DROP_COUNT_MISMATCH' && (e.detail as { found: number }).found === 1)
	assert.throws(() => migrateV2ToV3(v2(), dropWith(1)), (e: unknown) => e instanceof ClLedgerMigrationRefused && e.code === 'LEGACY_DROP_COUNT_MISMATCH' && (e.detail as { found: number }).found === 0)
})

test('the drop refuses a digest list that does not match the dropped intentIds', () => {
	const raw = v2({ settleIntents: [legacyOpen(LEGACY_A, 'uncertain'), legacyOpen(LEGACY_B, 'uncertain')] })
	assert.throws(() => migrateV2ToV3(raw, dropWith(2, listDigest([LEGACY_A, 'leg-other']))), (e: unknown) => e instanceof ClLedgerMigrationRefused && e.code === 'LEGACY_DROP_LIST_MISMATCH')
	assert.doesNotThrow(() => migrateV2ToV3(raw, dropWith(2, listDigest([LEGACY_A, LEGACY_B]))))
})

test('with the exact count the legacy open intents are dropped; confirmed, terminal and source-row intents are not affected; the receipt records the count and digests', () => {
	const kept = validOpenIntent([{ block: SEED + 300, index: 0 }])
	const raw = v2({
		settleIntents: [
			legacyOpen(LEGACY_A, 'uncertain'),
			legacyOpen(LEGACY_B, 'uncertain'),
			legacyOpen('done-legacy', 'confirmed'),
			legacyOpen('dead-legacy', 'failed'),
			kept,
		],
	})
	const { ledger, receipt } = migrateV2ToV3(raw, dropWith(2, listDigest([LEGACY_A, LEGACY_B])))
	assert.deepEqual((ledger.settleIntents as Array<{ intentId: string }>).map((i) => i.intentId), [kept.intentId])
	assert.equal(receipt.droppedLegacyOpenIntentCount, 2)
	assert.deepEqual(receipt.droppedLegacyOpenIntentIdSha256, [sha256Hex(LEGACY_A), sha256Hex(LEGACY_B)].sort())
	assert.equal(receipt.droppedLegacyOpenListSha256, listDigest([LEGACY_A, LEGACY_B]))
	assert.equal(receipt.droppedConfirmedCount, 1)
	assert.equal(receipt.droppedTerminalCount, 1)
	assert.equal(receipt.keptOpenRowCount, 1)
	assert.equal((ledger.legacy as Record<string, unknown>).droppedLegacyOpenIntentCount, 2)
	// The migrated image must load under the runtime's own entry-by-entry checks.
	assert.doesNotThrow(() => fromDiskV3(ledger, 0))
})

test('a row at or below the seed still refuses when the drop switch is present', () => {
	const raw = v2({ settleIntents: [legacyOpen(LEGACY_A, 'uncertain'), clJobIntent('open-2', 'broadcast', [SEED - 4])] })
	assert.throws(() => migrateV2ToV3(raw, dropWith(1)), (e: unknown) => e instanceof ClLedgerMigrationRefused && e.code === 'OPEN_ROW_BELOW_SEED')
})

test('without a drop the receipt records zero dropped legacy intents and no list digest', () => {
	const { receipt } = migrateV2ToV3(v2(), OPTS)
	assert.equal(receipt.droppedLegacyOpenIntentCount, 0)
	assert.deepEqual(receipt.droppedLegacyOpenIntentIdSha256, [])
	assert.equal(receipt.droppedLegacyOpenListSha256, null)
})
