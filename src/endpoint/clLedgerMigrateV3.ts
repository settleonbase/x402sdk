/**
 * CL 台账 v2 → v3 纯转换（框架 §1、§7；离线迁移脚本 scripts/cl-ledger-migrate-v3.ts 调用）。
 *
 * 保留：非终态 intent（每条须带 clJob 与区块号）、signerControl、firstBatchSettledWei、gasWaitStartedAt、
 *      metrics.explicitHolds（原样）、计数器。
 * 丢弃：pending（按区间规则重扫，已付由链上 consumed 与签字机 paid_events 拦截）、已确认与终态 intent、
 *      realtimeSpans／retiredBoundaries／realtimeLatencyMsSamples。丢弃物以数量与 SHA256 记入回执。
 * 拒绝（不替 PM 决定）：非 v2；种子非法；pending 中有块号 ≤ 种子的行；开放 intent 无 clJob 或其行块号 ≤ 种子；未知状态；
 *      metrics.unresolved 非空（停驻行不写入 v3 台账，须先处理或迁入 sidecar；以行数报出，不写任何文件）。
 */
import { createHash } from 'node:crypto'
import { normalizeRanges, serializeIntervals, CL_CATCHUP_LEDGER_VERSION } from './clIntervalModel.js'

const OPEN_STATUSES = new Set(['prepared', 'broadcast', 'uncertain', 'review_hold'])
const TERMINAL_STATUSES = new Set(['confirmed', 'failed', 'gas_refused', 'reconciled'])
// metrics.unresolved is retired: parked rows live in the unresolved sidecar. Only an empty list reaches this point (see UNRESOLVED_PRESENT).
const DROPPED_METRICS = new Set(['realtimeSpans', 'retiredBoundaries', 'realtimeLatencyMsSamples', 'unresolved'])

export class ClLedgerMigrationRefused extends Error {
	constructor(readonly code: string, message: string, readonly detail?: unknown) {
		super(`${code}: ${message}`)
		this.name = 'ClLedgerMigrationRefused'
	}
}

export type MigrateOptions = {
	/** Explicit catch-up seed (B). Required; there is no default. */
	seedBlock: number
	/** SHA256 of the source ledger file as read. */
	sourceSha256: string
	/** Path of the verified backup copy of the source ledger. */
	backupPath: string
	/** UTC timestamp recorded in the ledger and receipt. */
	migratedAt: string
}

export type MigrationResult = { ledger: Record<string, unknown>; receipt: Record<string, unknown> }

/** Stable JSON: object keys sorted recursively, so hashes do not depend on insertion order. */
export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
	if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
	const record = value as Record<string, unknown>
	return `{${Object.keys(record).sort().filter((k) => record[k] !== undefined)
		.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`
}

export function sha256Hex(text: string): string {
	return createHash('sha256').update(text, 'utf8').digest('hex')
}

function isBlock(n: unknown): n is number {
	return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
}

type RawIntent = { intentId?: unknown; status?: unknown; clJob?: { sourceRows?: unknown } }

export function migrateV2ToV3(raw: unknown, opts: MigrateOptions): MigrationResult {
	const src = raw as Record<string, unknown>
	if (!src || typeof src !== 'object' || Array.isArray(src)) throw new ClLedgerMigrationRefused('NOT_OBJECT', 'ledger is not a JSON object')
	if (src.version !== 2) throw new ClLedgerMigrationRefused('NOT_V2', `source version is ${String(src.version)}, expected 2`)
	const seed = opts.seedBlock
	if (!isBlock(seed)) throw new ClLedgerMigrationRefused('SEED_INVALID', 'seedBlock must be a non-negative safe integer')

	const pending = Array.isArray(src.pending) ? (src.pending as Array<{ eventKey?: unknown; blockNumber?: unknown }>) : []
	const belowSeed = pending.filter((row) => !isBlock(row.blockNumber) || row.blockNumber <= seed)
	if (belowSeed.length > 0) {
		throw new ClLedgerMigrationRefused('PENDING_BELOW_SEED', `${belowSeed.length} pending rows at or below the seed`, {
			count: belowSeed.length,
			eventKeys: belowSeed.slice(0, 20).map((row) => String(row.eventKey)),
		})
	}

	const metricsRaw = (src.metrics && typeof src.metrics === 'object' ? src.metrics : {}) as Record<string, unknown>
	const unresolvedSrc = metricsRaw.unresolved
	if (unresolvedSrc !== undefined && !(Array.isArray(unresolvedSrc) && unresolvedSrc.length === 0)) {
		const count = Array.isArray(unresolvedSrc) ? unresolvedSrc.length : null
		throw new ClLedgerMigrationRefused('UNRESOLVED_PRESENT', `metrics.unresolved holds ${count ?? 'an unreadable number of'} parked rows; resolve them or move them to the sidecar before migrating`, { count })
	}

	const intents = Array.isArray(src.settleIntents) ? (src.settleIntents as RawIntent[]) : []
	const kept: RawIntent[] = []
	const confirmed: RawIntent[] = []
	const terminal: RawIntent[] = []
	let openRows = 0
	for (const intent of intents) {
		const status = String(intent.status)
		if (OPEN_STATUSES.has(status)) {
			const rows = intent.clJob?.sourceRows
			if (!intent.clJob || !Array.isArray(rows) || rows.length === 0) {
				throw new ClLedgerMigrationRefused('LEGACY_OPEN_INTENT', 'open intent without clJob source rows cannot be placed behind the watermark', {
					intentId: String(intent.intentId),
					status,
				})
			}
			for (const row of rows as Array<{ blockNumber?: unknown }>) {
				if (!isBlock(row.blockNumber) || row.blockNumber <= seed) {
					throw new ClLedgerMigrationRefused('OPEN_ROW_BELOW_SEED', 'open intent row is at or below the seed', { intentId: String(intent.intentId) })
				}
				openRows++
			}
			kept.push(intent)
		} else if (status === 'confirmed') {
			confirmed.push(intent)
		} else if (TERMINAL_STATUSES.has(status)) {
			terminal.push(intent)
		} else {
			throw new ClLedgerMigrationRefused('UNKNOWN_INTENT_STATUS', `unknown intent status ${status}`, { intentId: String(intent.intentId) })
		}
	}

	const metrics: Record<string, unknown> = {}
	for (const [k, v] of Object.entries(metricsRaw)) if (!DROPPED_METRICS.has(k)) metrics[k] = v

	const interval = serializeIntervals(normalizeRanges([], { block: seed }))
	const oldCursors = {
		historicalCursor: src.historicalCursor ?? null,
		realtimeCursor: src.realtimeCursor ?? null,
		boundaryH: src.boundaryH ?? null,
	}
	const ledger: Record<string, unknown> = {
		version: CL_CATCHUP_LEDGER_VERSION,
		catchupPaidThrough: interval.catchupPaidThrough,
		followPaidRanges: interval.followPaidRanges,
		settleIntents: kept,
		exceptions: [],
		metrics,
		legacy: {
			sha256: opts.sourceSha256,
			pendingCount: pending.length,
			droppedPendingSha256: sha256Hex(canonicalJson(pending)),
			droppedConfirmedCount: confirmed.length,
			droppedTerminalCount: terminal.length,
			droppedIntentsSha256: sha256Hex(canonicalJson([...confirmed, ...terminal])),
			keptIntentCount: kept.length,
			oldCursors,
			backupPath: opts.backupPath,
		},
		updatedAt: opts.migratedAt,
	}
	for (const key of ['signerControl', 'firstBatchSettledWei', 'gasWaitStartedAt'] as const) {
		if (src[key] !== undefined) ledger[key] = src[key]
	}

	const receipt = {
		migratedAt: opts.migratedAt,
		seedBlock: seed,
		sourceSha256: opts.sourceSha256,
		backupPath: opts.backupPath,
		droppedPendingCount: pending.length,
		droppedPendingSha256: (ledger.legacy as Record<string, unknown>).droppedPendingSha256,
		droppedConfirmedCount: confirmed.length,
		droppedTerminalCount: terminal.length,
		droppedIntentsSha256: (ledger.legacy as Record<string, unknown>).droppedIntentsSha256,
		keptOpenIntentIds: kept.map((intent) => String(intent.intentId)),
		keptOpenRowCount: openRows,
		catchupPaidThrough: interval.catchupPaidThrough,
		followPaidRangeCount: 0,
		exceptionCount: 0,
	}
	return { ledger, receipt }
}
