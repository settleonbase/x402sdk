/**
 * VDR payout dual-cursor scan / settle planning (production `conet-vdr-payout`).
 *
 * Pure helpers — no RPC. Reporter wires these into eth_getBlock + signer settle.
 *
 * Lines share one eventKey namespace and one pending queue. Single settler only.
 * Historical backlog must not starve realtime; realtime gets priority quota while
 * history still advances every flush tick.
 */

import path from 'node:path'
import { ethers } from 'ethers'
import {
	buildVdrSignerTx,
	clJobIdentity,
	encodeGuardedSettlement,
	encodeSettleNodeRewards,
	isGuardedSettlement,
	SETTLE_ENTRY_MAX,
	type ClJobPayment,
	type ClSourceRow,
	type VdrSignerTx,
} from './vdrPayoutSigner'
import {
	appendException,
	CL_EXCEPTIONS_REFUSE_ROWS,
	foldWatermarks,
	nextChaseWindow,
	normalizeRanges,
	parseIntervals,
	serializeIntervals,
	type ClBlockRef,
	type ClExceptionRow,
	type ClFollowRange,
} from './clIntervalModel'

export const VDR_DUAL_CURSOR_VERSION = 2 as const

export type ScanLine = 'historical' | 'realtime'

export type BoundaryH = {
	blockNumber: number
	blockHash: string
}

export type PendingEntryJson = {
	guardianId: string
	amount: string
	eventKey: string
	blockNumber: number
	withdrawalIndex: number
	/** Which scan line enqueued this row (shared eventKey still). */
	scanLine?: ScanLine
	/** Wall-clock ms when first enqueued (realtime latency metrics). */
	enqueuedAtMs?: number
}

export type SettleIntentStatus =
	| 'prepared' // persisted before broadcast
	| 'broadcast' // signer accepted / hash known (or ACK lost but fingerprint retained)
	| 'confirmed' // receipt status=1
	| 'uncertain' // receipt unknown — do not blind resend
	| 'review_hold' // single-row review hold; open, reserved, and never sent by generic recovery
	| 'reconciled' // terminal batch close with structured per-row disposition proof
	| 'gas_refused' // exact signer key durably closed before admission
	| 'failed'

export type BatchClosureRecord = {
	version: 1
	requestFingerprint: string
	eventKeys: string[]
	outcomes: Array<{ eventKey: string; disposition: 'normal' | 'not_present' | 'consumed' | 'unknown'; reason: string }>
	closedAt: string
}

export type SettleIntent = {
	intentId: string
	status: SettleIntentStatus
	createdAt: string
	updatedAt: string
	to: string
	guardianIds: string[]
	amounts: string[]
	eventKeys: string[]
	/** Present only on intents created before the autonomous signer protocol. */
	gasLimit?: number
	/** Same key signer expects — derived from settle calldata. */
	idempotencyKey: string
	/** Fingerprint matching the protocol of the original offer. */
	requestFingerprint: string
	/** Calldata hex used to rebuild the original batch. */
	data: string
	scanLines: ScanLine[]
	txHash?: string
	receiptStatus?: number
	note?: string
	p4Closure?: BatchClosureRecord
	/** handedOffKeys: rows this intent gave to successor intents after a gas-limit refusal (protocol 56); they are no longer its own. */
	clJob?: { sourceRows: ClSourceRow[]; paidRows: ClJobPaidRow[]; skippedRows?: ClJobPaidRow[]; handedOffKeys?: string[] }
}

export type ClJobPaidRow = { eventKey: string; txHash: string; blockNumber?: number; blockHash?: string }

export type SignerPermitState = {
	id: string
	status: 'available' | 'consumed'
	intentId: string
	idempotencyKey: string
	requestFingerprint: string
	replaces?: {
		idempotencyKey: string
		txHash: string
		requestFingerprint: string
	}
}

/** Optional durable signer control. Missing state is fail-closed. */
export type SignerControlState = { stop: boolean; permit?: SignerPermitState }

/** Inclusive block range [from, to] that the realtime line already scanned and committed under an earlier boundary. */
/**
 * @deprecated CL 追链 v2 (version 3) 不再使用：跟链已付区间由 DualCursorState.followPaidRanges 持有，且只由水位折算写入。
 * 仅供 v2 旧用例与 applyReorgRollback 使用。
 */
export type RealtimeSpan = { from: number; to: number }

/** A boundary H replaced by a later process start. Kept for reconciliation only; it never moves a cursor. */
export type RetiredBoundary = {
	blockNumber: number
	blockHash: string
	historicalCursor: number
	realtimeCursor: number
	retiredAt: string
}

/**
 * A reward row whose validator could not be resolved to a guardian yet. It is not paid and its event
 * key is not consumed. It sits here, persisted with the cursor, and moves to pending once the store binds it.
 */
export type UnresolvedRowJson = {
	eventKey: string
	blockNumber: number
	withdrawalIndex: number
	validatorIndex: number
	amount: string
	scanLine: 'historical' | 'realtime'
	reason: string
}

export type DualCursorMetrics = {
	/** Last measured realtime enqueue→flush-ready delay samples (ms). */
	realtimeLatencyMsSamples: number[]
	historicalBlocksScannedTotal: number
	realtimeBlocksScannedTotal: number
	historicalPendingFlushed: number
	realtimePendingFlushed: number
	lastHistoryCursor: number
	lastRealtimeCursor: number
	updatedAt: string
	/**
	 * Realtime-completed ranges left behind by earlier starts. Sorted, disjoint, all ≤ boundaryH.blockNumber.
	 * The history line skips them (their rows are already in pending or settled), so no block is scanned twice.
	 * Kept inside metrics on purpose: the frozen 88cdc832 loader accepts unknown metrics fields, not new top-level keys.
	 */
	realtimeSpans?: RealtimeSpan[]
	/** Boundaries replaced by a later start, in order (old H, its hash, and both cursors at replacement). */
	retiredBoundaries?: RetiredBoundary[]
	/** Reward event keys that are never selected for payment again by this daemon. */
	explicitHolds?: ExplicitHolds
	/** Blocks whose withdrawal indexes could not be read (the cursor does not pass them). Last one, count since start. */
	unusableIndexRows?: { count: number; lastBlock: number; lastAt: string }
	/**
	 * The id of the withdraw intent sidecar (<state>.withdraw-intents.jsonl) bound to this ledger. A sidecar that is missing
	 * or carries another id refuses the lane payments (fail closed). Inside metrics, like the fields above: no ledger version change.
	 */
	laneIntentSidecarId?: string
}

/**
 * Durable payment holds, independent of intent status and of any signer-side state. Inside metrics so that older
 * loaders (which accept unknown metrics fields) can still read the ledger. Nothing removes an entry.
 *  - frozen: payments whose outcome was left unknown and recorded by an earlier version. The resident records no new
 *    frozen key at startup; entries already written stay as they are. Recovery does not touch them:
 *    no resend, no rebuild, no credit, no status change.
 *  - held: any other key kept out of selection (failed or reverted intents, outcomes that became unknown later,
 *    open intents found at later starts). Recovery may still credit them from finalized chain proof.
 */
export type ExplicitHolds = { version: 1; frozen: string[]; held: string[] }

/** An intent the signer refused before any signature, for a passing reason: same ticket and content may be offered again. */
export const NOT_SIGNED_RETRY_NOTE_PREFIX = 'signer_refused_not_signed:'
/** A new final refusal without ticket-scoped evidence stays whole-batch open and never becomes a permanent hold. */
export const UNVERIFIED_FINAL_REFUSAL_NOTE_PREFIX = 'signer_refused_unverified:'
export const TRANSIENT_NOT_SIGNED_CODES: ReadonlySet<number> = new Set([-32001, -32004, -32005, -32006, -32010, -32011])

export function isUnverifiedFinalRefusalNote(note: string): boolean {
	const match = /^signer_refused_unverified:(0|-?[1-9][0-9]*)$/.exec(note)
	if (!match) return false
	const code = Number(match[1])
	return Number.isSafeInteger(code) && !TRANSIENT_NOT_SIGNED_CODES.has(code)
}

export function isBatchReconciledIntent(intent: SettleIntent): boolean {
	const closure = intent.p4Closure
	if (intent.status !== 'reconciled' || !closure || closure.version !== 1 || closure.requestFingerprint !== intent.requestFingerprint ||
		!/^0x[0-9a-f]{64}$/.test(closure.requestFingerprint) || intent.txHash !== undefined || intent.receiptStatus !== undefined ||
		typeof closure.closedAt !== 'string' || !Number.isFinite(Date.parse(closure.closedAt)) || !Array.isArray(closure.eventKeys) ||
		!Array.isArray(closure.outcomes) || closure.eventKeys.length !== intent.eventKeys.length || closure.outcomes.length !== intent.eventKeys.length) return false
	for (let index = 0; index < intent.eventKeys.length; index++) {
		const key = intent.eventKeys[index]!.toLowerCase()
		const outcome = closure.outcomes[index]
		if (typeof closure.eventKeys[index] !== 'string' || closure.eventKeys[index]!.toLowerCase() !== key || !outcome ||
			typeof outcome.eventKey !== 'string' || outcome.eventKey.toLowerCase() !== key ||
			!['normal', 'not_present', 'consumed', 'unknown'].includes(outcome.disposition) || typeof outcome.reason !== 'string' || !outcome.reason.trim()) return false
	}
	return true
}

export const SIGNER_ADMISSION_OFFER_NOTE = 'signer_admission_original_offer'
export const SIGNER_ADMISSION_RETRY_NOTE = 'signer_admission_retry_same_request'

export function isRetryableRefusal(intent: Pick<SettleIntent, 'status' | 'note'>): boolean {
	return intent.status === 'prepared' && (intent.note === SIGNER_ADMISSION_RETRY_NOTE || (intent.note ?? '').startsWith(NOT_SIGNED_RETRY_NOTE_PREFIX))
}

/** Set the note of an open intent and keep it `prepared`. */
export function noteOpenIntent(state: DualCursorState, idempotencyKey: string, note: string): DualCursorState {
	const now = new Date().toISOString()
	const settleIntents = state.settleIntents.map((i) =>
		i.idempotencyKey === idempotencyKey && i.status === 'prepared' ? { ...i, note, updatedAt: now } : i)
	return { ...state, settleIntents, updatedAt: now }
}

/** The hold lists only grow: no key may leave them and no frozen key may become merely held. */
export function assertHoldsNotShrunk(previous: Pick<DualCursorState, 'metrics'>, next: Pick<DualCursorState, 'metrics'>): void {
	if (!previous.metrics?.explicitHolds) return
	const before = explicitHoldSets(previous)
	const after = explicitHoldSets(next)
	if (!next.metrics?.explicitHolds || [...before.frozen].some((k) => !after.frozen.has(k)) || [...before.all].some((k) => !after.all.has(k))) {
		throw new Error('CLAIM_HOLDS_CANNOT_SHRINK')
	}
}

export function explicitHoldSets(state: Pick<DualCursorState, 'metrics'>): { frozen: Set<string>; held: Set<string>; all: Set<string> } {
	const holds = state.metrics?.explicitHolds
	const frozen = new Set((holds?.frozen ?? []).map(normalizeEventKey))
	const held = new Set((holds?.held ?? []).map(normalizeEventKey))
	return { frozen, held, all: new Set([...frozen, ...held]) }
}

function withHolds(state: DualCursorState, frozen: Set<string>, held: Set<string>): DualCursorState {
	for (const k of frozen) held.delete(k)
	const next: ExplicitHolds = { version: 1, frozen: [...frozen].sort(), held: [...held].sort() }
	const prior = state.metrics.explicitHolds
	if (prior && prior.frozen.join() === next.frozen.join() && prior.held.join() === next.held.join()) return state
	return { ...state, metrics: { ...state.metrics, explicitHolds: next } }
}

/** Add keys to the held list. Returns the same object when nothing changes. */
export function holdEventKeys(state: DualCursorState, eventKeys: readonly string[]): DualCursorState {
	const sets = explicitHoldSets(state)
	for (const k of eventKeys) sets.held.add(normalizeEventKey(k))
	return withHolds(state, sets.frozen, sets.held)
}

export function explicitHoldsDigest(state: Pick<DualCursorState, 'metrics'>): string {
	const sets = explicitHoldSets(state)
	return ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify([[...sets.frozen].sort(), [...sets.held].sort()])))
}

export type DualCursorState = {
	/** 2 = legacy dual-cursor ledger; 3 = CL 追链 v2 ledger (framework ledger section). */
	version: typeof VDR_DUAL_CURSOR_VERSION | 3
	boundaryH: BoundaryH | null
	/** Last contiguous historical block fully scanned into pending (≤ H when H set). */
	historicalCursor: number
	/**
	 * Last contiguous realtime block fully scanned.
	 * Before realtime starts: equals H (or floor-1 when H unset).
	 * Realtime scans H+1 … tip.
	 */
	realtimeCursor: number
	pending: PendingEntryJson[]
	settleIntents: SettleIntent[]
	signerControl?: SignerControlState
	gasWaitStartedAt?: string
	/**
	 * Cumulative wei successfully settled under first-batch CAP_B (persists across restart).
	 * Combined with in-flight settleIntent reserves so peel/pack cannot bypass CAP by multi-pack flush.
	 */
	firstBatchSettledWei?: string
	metrics: DualCursorMetrics
	updatedAt: string
	/**
	 * Legacy mirrors for operators / rollback docs.
	 * historicalCursor maps to lastProcessedBlock while history incomplete;
	 * boundaryH.blockNumber maps to scanTargetBlock.
	 */
	lastProcessedBlock?: number
	scanTargetBlock?: number
	/** v3: catch-up paid prefix B (persisted). Every row at or below B is settled, skipped or recorded in exceptions. */
	catchupPaidThrough?: ClBlockRef
	/** v3: follow paid ranges (persisted), sorted, disjoint, non-adjacent, all above B. */
	followPaidRanges?: ClFollowRange[]
	/** v3: rows that left the pending queue without payment proof (persisted, capped). */
	exceptions?: ClExceptionRow[]
	/** v3: migration record carried from the v2 ledger (persisted). */
	legacy?: Record<string, unknown>
	/** v3 memory only: last scanned block hash per line, for watermark hashes. Never persisted. */
	scanAnchors?: { historical?: BoundaryH; realtime?: BoundaryH }
}

export type LegacyClPayoutState = {
	lastProcessedBlock?: number
	scanTargetBlock?: number
	pending?: PendingEntryJson[]
	gasWaitStartedAt?: string
	firstBatchSettledWei?: string
	updatedAt?: string
	version?: number
	boundaryH?: BoundaryH | null
	historicalCursor?: number
	realtimeCursor?: number
	settleIntents?: SettleIntent[]
	signerControl?: SignerControlState
	metrics?: DualCursorMetrics
}

export type ScanPlan = {
	historical: { from: number; to: number } | null
	realtime: { from: number; to: number } | null
	tipForPlan: number
}

export type FlushPlan = {
	/** Ordered batches; realtime-first within reserved quota, then history. */
	batches: PendingEntryJson[][]
	realtimeBatchCount: number
	historicalBatchCount: number
	historyStillProgressing: boolean
	realtimeLatencyMs: number[]
}

function emptyMetrics(cursorFloor: number): DualCursorMetrics {
	return {
		realtimeLatencyMsSamples: [],
		historicalBlocksScannedTotal: 0,
		realtimeBlocksScannedTotal: 0,
		historicalPendingFlushed: 0,
		realtimePendingFlushed: 0,
		lastHistoryCursor: cursorFloor,
		lastRealtimeCursor: cursorFloor,
		updatedAt: new Date().toISOString(),
	}
}

export function normalizeEventKey(raw: string): string {
	return String(raw || '').toLowerCase()
}

export function withdrawalEventKey(blockNumber: number, withdrawalIndex: number): string {
	return ethers.keccak256(
		ethers.AbiCoder.defaultAbiCoder().encode(
			['uint256', 'uint256'],
			[BigInt(blockNumber), BigInt(withdrawalIndex)]
		)
	).toLowerCase()
}

export function resolveConfirmationDepth(env: NodeJS.ProcessEnv = process.env): number {
	const n = Number(env.CONET_VALIDATOR_CL_REWARD_PAYOUT_CONFIRMATION_DEPTH || 2)
	return Number.isFinite(n) && n >= 0 ? Math.min(64, Math.floor(n)) : 2
}

/** Max realtime batches ahead of history per flush tick (default 2). */
export function resolveRealtimeFlushQuota(env: NodeJS.ProcessEnv = process.env): number {
	const n = Number(env.CONET_VALIDATOR_CL_REWARD_PAYOUT_REALTIME_FLUSH_QUOTA || 2)
	return Number.isFinite(n) && n >= 1 ? Math.min(16, Math.floor(n)) : 2
}

/** Always flush at least this many historical batches when backlog exists (default 1). */
export function resolveHistoricalFlushFloor(env: NodeJS.ProcessEnv = process.env): number {
	const n = Number(env.CONET_VALIDATOR_CL_REWARD_PAYOUT_HISTORICAL_FLUSH_FLOOR || 1)
	return Number.isFinite(n) && n >= 1 ? Math.min(8, Math.floor(n)) : 1
}

export function createInitialDualCursorState(deployFloor: number): DualCursorState {
	const cursor = Math.max(-1, deployFloor - 1)
	return {
		version: VDR_DUAL_CURSOR_VERSION,
		boundaryH: null,
		historicalCursor: cursor,
		realtimeCursor: cursor,
		pending: [],
		settleIntents: [],
		metrics: emptyMetrics(cursor),
		updatedAt: new Date().toISOString(),
		lastProcessedBlock: cursor,
	}
}

/**
 * Import old single-cursor state. H is NOT invented here — set on the first scan step of each process start (fixBoundaryAtStart).
 * historicalCursor = lastProcessedBlock; realtimeCursor starts at same until H is locked.
 */
export function migrateLegacyToDualCursor(
	raw: LegacyClPayoutState | null | undefined,
	deployFloor: number
): DualCursorState {
	const floorCursor = Math.max(-1, deployFloor - 1)
	if (!raw || typeof raw !== 'object') {
		return createInitialDualCursorState(deployFloor)
	}

	const firstBatchSettledWei = normalizeFirstBatchSettledWei(raw.firstBatchSettledWei)

	// Dual-cursor v2 must preserve settleIntents + pending even when boundaryH is still null
	// (harness mid-restart / ACK-lost freeze before fixBoundaryAtStart). Requiring boundaryH
	// previously routed v2 files through the legacy branch and wiped settleIntents → pack1 gap.
	if (Number(raw.version) === VDR_DUAL_CURSOR_VERSION) {
		const hist = Number(raw.historicalCursor)
		const rt = Number(raw.realtimeCursor)
		const pending = Array.isArray(raw.pending) ? raw.pending.map(normalizePendingEntry) : []
		const boundaryH = normalizeBoundaryH(raw.boundaryH)
		const histCursor = Number.isFinite(hist) ? Math.max(floorCursor, Math.floor(hist)) : floorCursor
		const rtCursor = Number.isFinite(rt) ? Math.max(floorCursor, Math.floor(rt)) : floorCursor
		return {
			version: VDR_DUAL_CURSOR_VERSION,
			boundaryH,
			historicalCursor: histCursor,
			realtimeCursor: rtCursor,
			pending: pending.filter(Boolean) as PendingEntryJson[],
			settleIntents: Array.isArray(raw.settleIntents) ? raw.settleIntents : [],
			signerControl: raw.signerControl as SignerControlState | undefined,
			gasWaitStartedAt:
				typeof raw.gasWaitStartedAt === 'string' && raw.gasWaitStartedAt.trim()
					? raw.gasWaitStartedAt.trim()
					: undefined,
			firstBatchSettledWei,
			metrics: raw.metrics ?? emptyMetrics(floorCursor),
			updatedAt: raw.updatedAt ?? new Date().toISOString(),
			lastProcessedBlock: Number.isFinite(hist) ? Math.floor(hist) : floorCursor,
			scanTargetBlock: boundaryH?.blockNumber ?? normalizeScanTarget(raw.scanTargetBlock),
		}
	}

	const last = Number(raw.lastProcessedBlock)
	const historicalCursor = Number.isFinite(last) ? Math.max(floorCursor, Math.floor(last)) : floorCursor
	const pending = Array.isArray(raw.pending) ? raw.pending.map(normalizePendingEntry) : []
	return {
		version: VDR_DUAL_CURSOR_VERSION,
		boundaryH: null,
		historicalCursor,
		realtimeCursor: historicalCursor,
		pending: pending.filter(Boolean) as PendingEntryJson[],
		settleIntents: [],
		gasWaitStartedAt:
			typeof raw.gasWaitStartedAt === 'string' && raw.gasWaitStartedAt.trim()
				? raw.gasWaitStartedAt.trim()
				: undefined,
		firstBatchSettledWei,
		metrics: emptyMetrics(historicalCursor),
		updatedAt: new Date().toISOString(),
		lastProcessedBlock: historicalCursor,
		scanTargetBlock: normalizeScanTarget(raw.scanTargetBlock),
	}
}

function normalizeFirstBatchSettledWei(raw: unknown): string | undefined {
	if (raw == null || raw === '') return undefined
	try {
		const v = BigInt(String(raw).trim())
		return v > 0n ? v.toString() : undefined
	} catch {
		return undefined
	}
}

function normalizeScanTarget(raw: unknown): number | undefined {
	if (raw == null) return undefined
	const n = Number(raw)
	return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined
}

function normalizeBoundaryH(raw: BoundaryH | null | undefined): BoundaryH | null {
	if (!raw) return null
	const blockNumber = Number(raw.blockNumber)
	const blockHash = String(raw.blockHash || '').toLowerCase()
	if (!Number.isFinite(blockNumber) || blockNumber < 0) return null
	if (!/^0x[0-9a-f]{64}$/.test(blockHash)) return null
	return { blockNumber: Math.floor(blockNumber), blockHash }
}

function normalizePendingEntry(raw: PendingEntryJson): PendingEntryJson | null {
	try {
		const eventKey = normalizeEventKey(raw.eventKey)
		if (!eventKey || eventKey === ethers.ZeroHash) return null
		const guardianId = String(raw.guardianId)
		const amount = String(raw.amount)
		if (BigInt(guardianId) <= 0n || BigInt(amount) <= 0n) return null
		const blockNumber = Number(raw.blockNumber)
		const withdrawalIndex = Number(raw.withdrawalIndex)
		if (!Number.isFinite(blockNumber) || !Number.isFinite(withdrawalIndex)) return null
		const scanLine: ScanLine | undefined =
			raw.scanLine === 'historical' || raw.scanLine === 'realtime' ? raw.scanLine : undefined
		return {
			guardianId,
			amount,
			eventKey,
			blockNumber: Math.floor(blockNumber),
			withdrawalIndex: Math.floor(withdrawalIndex),
			scanLine,
			enqueuedAtMs: Number.isFinite(Number(raw.enqueuedAtMs)) ? Number(raw.enqueuedAtMs) : undefined,
		}
	} catch {
		return null
	}
}

function spansOf(state: DualCursorState): RealtimeSpan[] {
	return state.metrics.realtimeSpans ?? []
}

/** The realtime-completed span that contains `block`, or null. */
export function realtimeSpanContaining(state: DualCursorState, block: number): RealtimeSpan | null {
	return spansOf(state).find((s) => s.from <= block && block <= s.to) ?? null
}

/** True when the history line's next block is already covered by a realtime span (skip it, do not scan it). */
/** @deprecated CL 追链 v2：v3 的跳区间由 nextChaseWindow 完成。 */
export function needsSpanSkip(state: DualCursorState): boolean {
	return realtimeSpanContaining(state, state.historicalCursor + 1) !== null
}

/**
 * Advance the historical cursor over realtime-completed spans without scanning anything. Spans that the cursor has
 * passed are dropped. Returns the same object when no span starts at historicalCursor + 1.
 */
/** @deprecated CL 追链 v2：v3 的跳区间由 nextChaseWindow 完成。 */
export function skipHistoricalOverSpans(state: DualCursorState): DualCursorState {
	if (!needsSpanSkip(state)) return state
	let h = state.historicalCursor
	let span = realtimeSpanContaining(state, h + 1)
	while (span) {
		h = span.to
		span = realtimeSpanContaining(state, h + 1)
	}
	if (state.boundaryH && h > state.boundaryH.blockNumber) {
		throw new Error(`skipHistoricalOverSpans would pass boundaryH ${state.boundaryH.blockNumber}`)
	}
	const now = new Date().toISOString()
	return {
		...state,
		historicalCursor: h,
		lastProcessedBlock: h,
		updatedAt: now,
		metrics: {
			...state.metrics,
			lastHistoryCursor: h,
			realtimeSpans: spansOf(state).filter((s) => s.to > h),
			updatedAt: now,
		},
	}
}

export type BoundaryFixResult = { state: DualCursorState; held: boolean }

/**
 * @deprecated CL 追链 v2：运行边界由 startRunV3 每次启动设定，本函数仅供 v2 旧用例（vdrBoundaryFix）使用。
 * Fix H anew on every process start. `candidate` is the live confirmed block: its number and hash come from the same
 * block (the caller verifies the height before calling).
 *
 * - Held (state returned unchanged) when the candidate is below either cursor. H never moves backward, and realtime
 *   never restarts below a block it already completed.
 * - Otherwise the previous H is retired, not discarded: when realtime had run past it, (oldH, realtimeCursor] becomes a
 *   realtime span that history skips; the old H is logged with both cursors; the realtime cursor is reset to the new H
 *   (realtime starts at newH + 1). The historical cursor is not touched, so history resumes at its last contiguous
 *   block + 1 and fills up to the new H, except for spans.
 */
export function fixBoundaryAtStart(state: DualCursorState, candidate: BoundaryH): BoundaryFixResult {
	const n = candidate.blockNumber
	if (n < state.historicalCursor || n < state.realtimeCursor) {
		return { state, held: true }
	}
	const now = new Date().toISOString()
	const spans = [...spansOf(state)]
	const retired = [...(state.metrics.retiredBoundaries ?? [])]
	if (state.boundaryH) {
		const old = state.boundaryH
		if (state.realtimeCursor > old.blockNumber) {
			const from = old.blockNumber + 1
			const prev = spans[spans.length - 1]
			if (prev && prev.to >= from) throw new Error('realtime span would overlap an earlier span')
			spans.push({ from, to: state.realtimeCursor })
		}
		retired.push({
			blockNumber: old.blockNumber,
			blockHash: old.blockHash,
			historicalCursor: state.historicalCursor,
			realtimeCursor: state.realtimeCursor,
			retiredAt: now,
		})
	}
	return {
		held: false,
		state: {
			...state,
			boundaryH: { blockNumber: n, blockHash: candidate.blockHash },
			// Realtime starts at the new H; first realtime block is H+1.
			realtimeCursor: n,
			scanTargetBlock: n,
			lastProcessedBlock: state.historicalCursor,
			updatedAt: now,
			metrics: {
				...state.metrics,
				realtimeSpans: spans,
				retiredBoundaries: retired,
				lastRealtimeCursor: n,
				updatedAt: now,
			},
		},
	}
}

export function isHistoricalComplete(state: DualCursorState): boolean {
	if (!state.boundaryH) return false
	return state.historicalCursor >= state.boundaryH.blockNumber
}

/**
 * Plan contiguous scan windows for this tick.
 * History: historicalCursor+1 … min(H, from+chunk-1, nextSpan.from-1); no window starts inside a realtime span
 *          (call skipHistoricalOverSpans first).
 * Realtime: max(H+1, realtimeCursor+1) … min(safeTip, from+chunk-1)
 * Tip jumps: caller passes current tip; planner fills every missing block via from=cursor+1.
 */
/** @deprecated CL 追链 v2：由 planScanRangesV3 取代。 */
export function planScanRanges(
	state: DualCursorState,
	liveTip: number,
	opts: { confirmationDepth?: number; historicalChunk?: number; realtimeChunk?: number } = {}
): ScanPlan {
	const depth = opts.confirmationDepth ?? 2
	const histChunk = Math.max(1, opts.historicalChunk ?? 32)
	const rtChunk = Math.max(1, opts.realtimeChunk ?? 32)
	const safeTip = Math.max(0, Math.floor(liveTip) - depth)

	if (!state.boundaryH) {
		return { historical: null, realtime: null, tipForPlan: safeTip }
	}

	const H = state.boundaryH.blockNumber
	let historical: ScanPlan['historical'] = null
	if (state.historicalCursor < H && !realtimeSpanContaining(state, state.historicalCursor + 1)) {
		const from = state.historicalCursor + 1
		let to = Math.min(H, from + histChunk - 1)
		const nextSpan = spansOf(state).find((s) => s.from > from)
		if (nextSpan) to = Math.min(to, nextSpan.from - 1)
		if (from <= to) historical = { from, to }
	}

	let realtime: ScanPlan['realtime'] = null
	const rtFrom = Math.max(H + 1, state.realtimeCursor + 1)
	if (rtFrom <= safeTip) {
		const to = Math.min(safeTip, rtFrom + rtChunk - 1)
		if (rtFrom <= to) realtime = { from: rtFrom, to }
	}

	return { historical, realtime, tipForPlan: safeTip }
}

export type ScanCommitInput = {
	line: ScanLine
	okThrough: number
	/** Entries discovered in this contiguous scan (already filtered to proxy). */
	entries: PendingEntryJson[]
	/** Optional hash of okThrough block for reorg tracking on realtime tip. */
	okThroughHash?: string
	nowMs?: number
}

/**
 * Merge entries into shared pending (eventKey unique) and advance the line cursor
 * in one logical transaction — caller must persist via atomicWriteState.
 */
export function commitScanProgress(state: DualCursorState, input: ScanCommitInput): DualCursorState {
	const nowMs = input.nowMs ?? Date.now()
	const pendingMap = new Map<string, PendingEntryJson>()
	for (const p of state.pending) {
		pendingMap.set(normalizeEventKey(p.eventKey), p)
	}

	let added = 0
	for (const e of input.entries) {
		const key = normalizeEventKey(e.eventKey)
		if (!key || pendingMap.has(key)) continue
		pendingMap.set(key, {
			...e,
			eventKey: key,
			scanLine: input.line,
			enqueuedAtMs: e.enqueuedAtMs ?? nowMs,
		})
		added++
	}

	const pending = [...pendingMap.values()].sort(
		(a, b) => a.blockNumber - b.blockNumber || a.withdrawalIndex - b.withdrawalIndex
	)

	const metrics = { ...state.metrics, updatedAt: new Date().toISOString() }
	let historicalCursor = state.historicalCursor
	let realtimeCursor = state.realtimeCursor

	if (input.line === 'historical') {
		if (input.okThrough < historicalCursor) {
			throw new Error('historical cursor cannot move backward without reorg handler')
		}
		metrics.historicalBlocksScannedTotal += Math.max(0, input.okThrough - state.historicalCursor)
		historicalCursor = input.okThrough
		metrics.lastHistoryCursor = historicalCursor
	} else {
		if (input.okThrough < realtimeCursor) {
			throw new Error('realtime cursor cannot move backward without reorg handler')
		}
		metrics.realtimeBlocksScannedTotal += Math.max(0, input.okThrough - state.realtimeCursor)
		realtimeCursor = input.okThrough
		metrics.lastRealtimeCursor = realtimeCursor
	}
	void added

	return {
		...state,
		historicalCursor,
		realtimeCursor,
		pending,
		metrics,
		lastProcessedBlock: historicalCursor,
		scanTargetBlock: state.boundaryH?.blockNumber,
		updatedAt: new Date().toISOString(),
	}
}

/**
 * Reorg within confirmation depth: if stored hash for cursor tip mismatches,
 * roll both cursors back to parentBlock and drop pending / intents at/after that height.
 */
/**
 * @deprecated CL 追链 v2：由 reorgRollbackV3 取代，本函数仅供 v2 旧用例使用。
 * Reorg of the boundary H: its hash no longer matches the chain. Roll back to a safe point below the mismatch.
 * - The boundary becomes the safe point block (number and hash read from the live chain, see the caller); both cursors
 *   move to it (realtime cannot sit below the boundary, so the ledger loads after restart).
 * - Rows above the safe point are dropped and rescanned from the live chain.
 * - Every settle intent is kept. An open intent keeps its keys owned until recovery judges its tx: dropping it would
 *   release the keys for re-signing while the original tx may still mine (double payment).
 * - Realtime spans are trimmed to the safe point; the replaced H and its cursors are retired (kept for reconciliation).
 */
export function applyReorgRollback(state: DualCursorState, mismatchBlock: number, safePoint: BoundaryH): DualCursorState {
	const cut = safePoint.blockNumber
	if (cut !== Math.floor(mismatchBlock) - 1) throw new Error('reorg safe point must be the block below the mismatch')
	const now = new Date().toISOString()
	const pending = state.pending.filter((p) => p.blockNumber <= cut)
	const historicalCursor = Math.min(state.historicalCursor, cut)
	const realtimeCursor = cut
	const spans = spansOf(state)
		.filter((s) => s.from <= cut)
		.map((s) => ({ from: s.from, to: Math.min(s.to, cut) }))
		.filter((s) => s.to > historicalCursor)
	const retired = [...(state.metrics.retiredBoundaries ?? [])]
	if (state.boundaryH) {
		retired.push({
			blockNumber: state.boundaryH.blockNumber,
			blockHash: state.boundaryH.blockHash,
			historicalCursor: state.historicalCursor,
			realtimeCursor: state.realtimeCursor,
			retiredAt: now,
		})
	}
	return {
		...state,
		boundaryH: { blockNumber: cut, blockHash: safePoint.blockHash },
		historicalCursor,
		realtimeCursor,
		pending,
		settleIntents: state.settleIntents,
		scanTargetBlock: cut,
		lastProcessedBlock: historicalCursor,
		updatedAt: now,
		metrics: {
			...state.metrics,
			realtimeSpans: spans,
			retiredBoundaries: retired,
			lastHistoryCursor: historicalCursor,
			lastRealtimeCursor: realtimeCursor,
			updatedAt: now,
		},
	}
}

export function splitEntriesForFlush(
	entries: PendingEntryJson[],
	maxEntriesPerTx: number
): PendingEntryJson[][] {
	if (!entries.length) return []
	const size = Math.max(1, maxEntriesPerTx)
	const batches: PendingEntryJson[][] = []
	for (let i = 0; i < entries.length; i += size) {
		batches.push(entries.slice(i, i + size))
	}
	return batches
}

/**
 * Single-payer scheduling: realtime batches first up to quota, then at least
 * historicalFloor historical batches so history never starves.
 * Caller must pass a state whose open-intent-owned pending keys were filtered first.
 */
export function planFlushOrder(
	state: DualCursorState,
	opts: {
		maxEntriesPerTx?: number
		realtimeQuota?: number
		historicalFloor?: number
		minBatches?: number
		nowMs?: number
	} = {}
): FlushPlan {
	const maxEntries = opts.maxEntriesPerTx ?? 29
	const rtQuota = opts.realtimeQuota ?? 2
	const histFloor = opts.historicalFloor ?? 1
	const nowMs = opts.nowMs ?? Date.now()

	const rt = state.pending
		.filter((p) => (p.scanLine ?? inferScanLine(state, p)) === 'realtime')
		.sort((a, b) => a.blockNumber - b.blockNumber || a.withdrawalIndex - b.withdrawalIndex)
	const hist = state.pending
		.filter((p) => (p.scanLine ?? inferScanLine(state, p)) === 'historical')
		.sort((a, b) => a.blockNumber - b.blockNumber || a.withdrawalIndex - b.withdrawalIndex)

	const rtBatchesAll = splitEntriesForFlush(rt, maxEntries)
	const histBatchesAll = splitEntriesForFlush(hist, maxEntries)

	const rtTake = rtBatchesAll.slice(0, rtQuota)
	const histTake = histBatchesAll.slice(0, histFloor)
	const batches = [...rtTake, ...histTake]
	// Keep the original lane shares first. A released resident may fill a wider
	// signing window from remaining work on either lane.
	const minimum = opts.minBatches ?? 0
	while (batches.length < minimum) {
		const nextRealtime = rtBatchesAll[rtTake.length]
		const nextHistorical = histBatchesAll[histTake.length]
		if (!nextRealtime && !nextHistorical) break
		if (nextRealtime) {
			rtTake.push(nextRealtime)
			batches.push(nextRealtime)
		}
		if (nextHistorical && batches.length < minimum) {
			histTake.push(nextHistorical)
			batches.push(nextHistorical)
		}
	}
	const realtimeLatencyMs = rt
		.filter((p) => rtTake.some((b) => b.includes(p)))
		.map((p) => Math.max(0, nowMs - (p.enqueuedAtMs ?? nowMs)))

	return {
		batches,
		realtimeBatchCount: rtTake.length,
		historicalBatchCount: histTake.length,
		historyStillProgressing: histBatchesAll.length === 0 || histTake.length > 0,
		realtimeLatencyMs,
	}
}

function inferScanLine(state: DualCursorState, p: PendingEntryJson): ScanLine {
	if (!state.boundaryH) return 'historical'
	return p.blockNumber <= state.boundaryH.blockNumber ? 'historical' : 'realtime'
}

export function buildSettleRequestFingerprint(tx: Pick<VdrSignerTx, 'chainId' | 'to' | 'data' | 'value' | 'gasLimit' | 'keyArray'>): string {
	const canonical = [
		String(tx.chainId),
		tx.to.toLowerCase(),
		tx.data.toLowerCase(),
		tx.value,
		tx.gasLimit,
		tx.keyArray,
	].join('|')
	return ethers.keccak256(ethers.toUtf8Bytes(canonical))
}

export function prepareSettleIntent(input: {
	to: string
	guardianIds: bigint[]
	amounts: bigint[]
	eventKeys: string[]
	gasLimit: number
	keyArray: string
	scanLines: ScanLine[]
	now?: Date
}): SettleIntent {
	const tx = buildVdrSignerTx({
		keyArray: input.keyArray,
		to: input.to,
		guardianIds: input.guardianIds,
		amounts: input.amounts,
		eventKeys: input.eventKeys,
		gasLimit: input.gasLimit,
	})
	const now = (input.now ?? new Date()).toISOString()
	const fingerprint = buildSettleRequestFingerprint(tx)
	return {
		intentId: `intent:${fingerprint.slice(2, 18)}`,
		status: 'prepared',
		createdAt: now,
		updatedAt: now,
		to: tx.to,
		guardianIds: input.guardianIds.map((g) => g.toString()),
		amounts: input.amounts.map((a) => a.toString()),
		eventKeys: input.eventKeys.map(normalizeEventKey),
		gasLimit: input.gasLimit,
		idempotencyKey: tx.idempotencyKey,
		requestFingerprint: fingerprint,
		data: tx.data,
		scanLines: input.scanLines,
	}
}

export function prepareClJobIntent(payment: ClJobPayment, entries: readonly PendingEntryJson[]): SettleIntent {
	const { paymentKey, requestFingerprint } = clJobIdentity(payment)
	const now = new Date().toISOString()
	return {
		intentId: `intent:${requestFingerprint.slice(2, 18)}`,
		status: 'prepared',
		createdAt: now,
		updatedAt: now,
		to: payment.to,
		guardianIds: entries.map((entry) => entry.guardianId),
		amounts: entries.map((entry) => entry.amount),
		eventKeys: entries.map((entry) => normalizeEventKey(entry.eventKey)),
		idempotencyKey: paymentKey,
		requestFingerprint,
		data: payment.data,
		scanLines: entries.map((entry) => entry.scanLine ?? 'historical'),
		clJob: { sourceRows: payment.clSourceRows, paidRows: [] },
	}
}

/** Trusted signer proof rows and their accounting effects are recorded in one ledger mutation. */
export function creditClJobRows(state: DualCursorState, intent: SettleIntent, evidence: readonly ClJobPaidRow[], skippedEvidence: readonly ClJobPaidRow[] = []): DualCursorState {
	const job = intent.clJob
	if (!job || intent.status === 'confirmed') return state
	const current = state.settleIntents.find((item) => item.idempotencyKey === intent.idempotencyKey)
	if (current !== intent) return state
	const normalizeRows = (rows: readonly ClJobPaidRow[]) => new Set(rows.map((row) => normalizeEventKey(row.eventKey)))
	const paidKeys = normalizeRows(job.paidRows)
	const skippedKeys = normalizeRows(job.skippedRows ?? [])
	const terminal = new Set([...paidKeys, ...skippedKeys])
	const indices = new Map(intent.eventKeys.map((key, index) => [normalizeEventKey(key), index]))
	const pending = new Map(state.pending.map((row) => [normalizeEventKey(row.eventKey), row]))
	const paid: ClJobPaidRow[] = []
	const skips: ClJobPaidRow[] = []
	let added = 0n
	const rowMatchesIntent = (row: ClJobPaidRow): number | undefined => {
		const key = normalizeEventKey(row.eventKey)
		const index = indices.get(key)
		if (index === undefined || !/^0x[0-9a-f]{64}$/.test(row.txHash) || row.txHash === ethers.ZeroHash) return undefined
		const source = job.sourceRows[index]!
		const entry = pending.get(key)
		if (entry && (entry.guardianId !== intent.guardianIds[index] || entry.amount !== intent.amounts[index] ||
			entry.blockNumber !== source.blockNumber || entry.withdrawalIndex !== source.withdrawalIndex)) return undefined
		return index
	}
	for (const row of evidence) {
		const index = rowMatchesIntent(row)
		const key = normalizeEventKey(row.eventKey)
		if (index === undefined || terminal.has(key)) continue
		terminal.add(key)
		paid.push({ eventKey: key, txHash: row.txHash })
		added += BigInt(intent.amounts[index]!)
	}
	for (const row of skippedEvidence) {
		const index = rowMatchesIntent(row)
		const key = normalizeEventKey(row.eventKey)
		if (index === undefined || terminal.has(key)) continue
		terminal.add(key)
		skips.push({ eventKey: key, txHash: row.txHash })
	}
	if (!paid.length && !skips.length) return state
	// Rows handed off to successor intents are not this intent's open rows. Once every remaining row is terminal, a handed-off intent is failed.
	const handed = new Set((job.handedOffKeys ?? []).map((key) => normalizeEventKey(key)))
	const allDone = intent.eventKeys.length > 0 && intent.eventKeys.every((key) => terminal.has(normalizeEventKey(key)) || handed.has(normalizeEventKey(key)))
	const now = new Date().toISOString()
	const next: SettleIntent = {
		...intent,
		status: allDone ? (handed.size > 0 ? 'failed' : 'confirmed') : 'broadcast',
		clJob: { ...job, paidRows: [...job.paidRows, ...paid], skippedRows: skips.length ? [...(job.skippedRows ?? []), ...skips] : job.skippedRows },
		updatedAt: now,
	}
	return removePendingKeys({
		...state,
		settleIntents: state.settleIntents.map((item) => item === intent ? next : item),
		firstBatchSettledWei: (firstBatchSettledWeiOf(state) + added).toString(),
	}, [...paid, ...skips].map((row) => row.eventKey))
}

export function attachIntentToState(state: DualCursorState, intent: SettleIntent): DualCursorState {
	// Existing IDs are never overwritten automatically. Even a failed intent requires an explicit recovery decision.
	if (state.settleIntents.some((i) => i.idempotencyKey === intent.idempotencyKey)) {
		throw new Error('SETTLE_INTENT_IDEMPOTENCY_CONFLICT')
	}
	return {
		...state,
		settleIntents: [...state.settleIntents, intent],
		updatedAt: new Date().toISOString(),
	}
}

export function markIntentBroadcast(
	state: DualCursorState,
	idempotencyKey: string,
	txHash: string | undefined,
	opts: { ackLost?: boolean } = {}
): DualCursorState {
	const settleIntents = state.settleIntents.map((i) => {
		if (i.idempotencyKey !== idempotencyKey) return i
		return {
			...i,
			status: (opts.ackLost ? 'broadcast' : 'broadcast') as SettleIntentStatus,
			txHash: txHash ?? i.txHash,
			updatedAt: new Date().toISOString(),
			note: opts.ackLost ? 'ack_lost_after_broadcast' : i.note,
		}
	})
	return { ...state, settleIntents, updatedAt: new Date().toISOString() }
}

export function markIntentUncertain(state: DualCursorState, idempotencyKey: string, note: string): DualCursorState {
	const settleIntents = state.settleIntents.map((i) => {
		if (i.idempotencyKey !== idempotencyKey) return i
		return {
			...i,
			status: 'uncertain' as const,
			note,
			updatedAt: new Date().toISOString(),
		}
	})
	return { ...state, settleIntents, updatedAt: new Date().toISOString() }
}

export function markIntentConfirmed(state: DualCursorState, idempotencyKey: string, receiptStatus: number): DualCursorState {
	const prior = state.settleIntents.find((i) => i.idempotencyKey === idempotencyKey)
	const alreadyConfirmed = prior?.status === 'confirmed'
	const settleIntents = state.settleIntents.map((i) => {
		if (i.idempotencyKey !== idempotencyKey) return i
		return {
			...i,
			status: receiptStatus === 1 ? ('confirmed' as const) : ('failed' as const),
			receiptStatus,
			updatedAt: new Date().toISOString(),
		}
	})
	let firstBatchSettledWei = state.firstBatchSettledWei
	if (receiptStatus === 1 && prior && !alreadyConfirmed) {
		let add = 0n
		for (const a of prior.amounts) {
			try {
				add += BigInt(a)
			} catch {
				/* skip bad amount */
			}
		}
		if (add > 0n) {
			let prev = 0n
			try {
				prev = BigInt(state.firstBatchSettledWei ?? '0')
			} catch {
				prev = 0n
			}
			firstBatchSettledWei = (prev + add).toString()
		}
	}
	return { ...state, settleIntents, firstBatchSettledWei, updatedAt: new Date().toISOString() }
}

/** Drop a prepared intent that never broadcast (signer/config fail) so it does not reserve first-batch budget. */
export function markIntentFailed(state: DualCursorState, idempotencyKey: string, note?: string): DualCursorState {
	const settleIntents = state.settleIntents.map((i) => {
		if (i.idempotencyKey !== idempotencyKey) return i
		if (i.status === 'confirmed' || i.status === 'broadcast' || i.status === 'uncertain') return i
		return {
			...i,
			status: 'failed' as const,
			note: note ?? i.note,
			updatedAt: new Date().toISOString(),
		}
	})
	return { ...state, settleIntents, updatedAt: new Date().toISOString() }
}

/** Wei already successfully settled under first-batch CAP_B (durable). */
export function firstBatchSettledWeiOf(state: DualCursorState): bigint {
	try {
		return BigInt(state.firstBatchSettledWei ?? '0')
	} catch {
		return 0n
	}
}

/** Open settle intents, including per-row review holds, reserve budget until closed. */
export function inFlightFirstBatchReserveWei(state: DualCursorState): bigint {
	let sum = 0n
	for (const i of state.settleIntents) {
		if (i.status !== 'prepared' && i.status !== 'broadcast' && i.status !== 'uncertain' && i.status !== 'review_hold') continue
		const credited = new Set((i.clJob?.paidRows ?? []).map((row) => row.eventKey))
		for (const [index, amount] of i.amounts.entries()) {
			if (credited.has(i.eventKeys[index]!)) continue
			try {
				sum += BigInt(amount)
			} catch {
				/* skip */
			}
		}
	}
	return sum
}

export function remainingFirstBatchBudgetWei(state: DualCursorState, capWei: bigint): bigint {
	const used = firstBatchSettledWeiOf(state) + inFlightFirstBatchReserveWei(state)
	return used >= capWei ? 0n : capWei - used
}

/**
 * Rebuild the exact signer tx from a persisted intent (same idempotencyKey + fingerprint).
 * Used when ACK was lost after broadcast — must NOT invent a new batch.
 */
export function rebuildSignerTxFromIntent(intent: SettleIntent, keyArray: string): VdrSignerTx {
	if (intent.gasLimit === undefined) throw new Error('CL job must be queried by the original payment identity')
	if (intent.status === 'uncertain' && !intent.txHash) {
		// Still allowed to rebuild for signer lookup; caller must not blind-broadcast a new key.
	}
	const guardianIds = intent.guardianIds.map((g) => BigInt(g))
	const amounts = intent.amounts.map((a) => BigInt(a))
	const tx = buildVdrSignerTx({
		keyArray,
		to: intent.to,
		guardianIds,
		amounts,
		eventKeys: intent.eventKeys,
		gasLimit: intent.gasLimit,
	})
	if (expectedIdempotencyKey(intent, tx.data) !== intent.idempotencyKey) {
		throw new Error('rebuilt idempotencyKey drifted from persisted intent')
	}
	const fp = buildSettleRequestFingerprint(tx)
	if (fp !== intent.requestFingerprint) {
		throw new Error('rebuilt requestFingerprint drifted from persisted intent')
	}
	if (tx.data.toLowerCase() !== intent.data.toLowerCase()) {
		throw new Error('rebuilt calldata drifted from persisted intent')
	}
	// A rebuilt intent carries its own key; the signer tx uses the persisted key, never a silently recomputed one.
	return { ...tx, idempotencyKey: intent.idempotencyKey }
}

/**
 * After ACK loss: recover original batch via fingerprint. Safe to resend only when
 * signer can return the same hash for the same idempotencyKey (caller supplies lookup).
 */
export function reconcileAckLostIntent(
	state: DualCursorState,
	idempotencyKey: string,
	lookup: { txHash?: string; safeToResend: boolean }
): { state: DualCursorState; action: 'reuse_hash' | 'wait' | 'refuse_blind_resend' } {
	const intent = state.settleIntents.find((i) => i.idempotencyKey === idempotencyKey)
	if (!intent) {
		return { state, action: 'refuse_blind_resend' }
	}
	if (lookup.txHash) {
		return {
			state: markIntentBroadcast(state, idempotencyKey, lookup.txHash, { ackLost: true }),
			action: 'reuse_hash',
		}
	}
	if (!lookup.safeToResend) {
		return {
			state: markIntentUncertain(state, idempotencyKey, 'receipt_unknown_ack_lost'),
			action: 'refuse_blind_resend',
		}
	}
	return { state: markIntentBroadcast(state, idempotencyKey, undefined, { ackLost: true }), action: 'wait' }
}

export function removePendingKeys(state: DualCursorState, eventKeys: string[]): DualCursorState {
	const drop = new Set(eventKeys.map(normalizeEventKey))
	const removed = state.pending.filter((p) => drop.has(normalizeEventKey(p.eventKey)))
	const pending = state.pending.filter((p) => !drop.has(normalizeEventKey(p.eventKey)))
	const metrics = { ...state.metrics, updatedAt: new Date().toISOString() }
	for (const p of removed) {
		const line = p.scanLine ?? inferScanLine(state, p)
		if (line === 'realtime') metrics.realtimePendingFlushed += 1
		else metrics.historicalPendingFlushed += 1
	}
	return { ...state, pending, metrics, updatedAt: new Date().toISOString() }
}

export function recordRealtimeLatency(state: DualCursorState, samplesMs: number[]): DualCursorState {
	const merged = [...state.metrics.realtimeLatencyMsSamples, ...samplesMs].slice(-64)
	return {
		...state,
		metrics: {
			...state.metrics,
			realtimeLatencyMsSamples: merged,
			updatedAt: new Date().toISOString(),
		},
		updatedAt: new Date().toISOString(),
	}
}

export class StateWriteUncertainError extends Error {
	readonly renamed: boolean

	constructor(message: string, renamed: boolean, options?: ErrorOptions) {
		super(message, options)
		this.name = 'StateWriteUncertainError'
		this.renamed = renamed
	}
}

/** Documented rollback: strip v2 fields → legacy single cursor shape. */
export function dualCursorToLegacyRollback(state: DualCursorState): LegacyClPayoutState {
	return {
		lastProcessedBlock: state.historicalCursor,
		scanTargetBlock: state.boundaryH?.blockNumber ?? state.scanTargetBlock,
		pending: state.pending.map(({ scanLine: _s, enqueuedAtMs: _e, ...rest }) => rest),
		gasWaitStartedAt: state.gasWaitStartedAt,
		firstBatchSettledWei: state.firstBatchSettledWei,
		updatedAt: new Date().toISOString(),
	}
}

/** Key for rebuild n >= 1 of a batch: keccak of (calldata | rebuild:n). Distinct from the plain key keccak(calldata). */
export function rebuildIdempotencyKey(data: string, rebuildSeq: number): string {
	return `vdr-settle:${ethers.keccak256(ethers.toUtf8Bytes(`${data.toLowerCase()}|rebuild:${rebuildSeq}`))}`
}

/** The idempotencyKey a persisted intent must carry for its calldata. Rebuilt intents carry an `.r<n>` suffix in intentId. */
export function expectedIdempotencyKey(intent: Pick<SettleIntent, 'intentId'>, data: string): string {
	const m = /\.r(\d+)$/.exec(intent.intentId)
	if (!m) return `vdr-settle:${ethers.keccak256(data)}`
	return rebuildIdempotencyKey(data, Number(m[1]))
}

/** Next rebuild number for a replaced intent (its intentId suffix, if any, is the last rebuild). */
export function nextRebuildSeq(intentId: string): number {
	const m = /\.r(\d+)$/.exec(intentId)
	return m ? Number(m[1]) + 1 : 1
}

/**
 * Same batch under a NEW idempotencyKey. Used only after a provable replace/drop (nonce consumed, no receipt):
 * the signer keeps the original key reserved and would return the dead hash with duplicate:true.
 */
export function prepareRebuiltSettleIntent(
	prev: SettleIntent,
	rebuildSeq: number,
	keyArray: string,
	now?: Date
): SettleIntent {
	if (prev.gasLimit === undefined) throw new Error('CL job cannot be rebuilt')
	const base = prepareSettleIntent({
		to: prev.to,
		guardianIds: prev.guardianIds.map((g) => BigInt(g)),
		amounts: prev.amounts.map((a) => BigInt(a)),
		eventKeys: prev.eventKeys,
		gasLimit: prev.gasLimit,
		keyArray,
		scanLines: prev.scanLines,
		now,
	})
	if (base.data.toLowerCase() !== prev.data.toLowerCase()) {
		throw new Error('rebuilt calldata drifted from replaced intent')
	}
	if (base.requestFingerprint !== prev.requestFingerprint) {
		throw new Error('rebuilt requestFingerprint drifted from replaced intent')
	}
	return {
		...base,
		intentId: `${prev.intentId.replace(/\.r\d+$/, '')}.r${rebuildSeq}`,
		idempotencyKey: rebuildIdempotencyKey(base.data, rebuildSeq),
	}
}

/** Replaced/dropped intent (nonce consumed, no receipt): marked failed so it no longer reserves budget; kept as audit. */
export function markIntentReplacedFailed(state: DualCursorState, idempotencyKey: string, note: string): DualCursorState {
	const now = new Date().toISOString()
	const settleIntents = state.settleIntents.map((i) => {
		if (i.idempotencyKey !== idempotencyKey || i.status === 'confirmed') return i
		return { ...i, status: 'failed' as const, note, updatedAt: now }
	})
	return { ...state, settleIntents, updatedAt: now }
}


// ---------------------------------------------------------------------------
// CL 追链 v2 ledger (version 3). Framework ledger, scan-planning, watermark and reorg-rollback sections. Pure: no IO, no RPC.
//   In memory:  historicalCursor = Sc (catch-up scan), realtimeCursor = Sf (follow scan), boundaryH = A (this run).
//   Persisted:  catchupPaidThrough = B, followPaidRanges, settleIntents, exceptions, signer control, metrics.explicitHolds.
//   pending is memory only; it is never written. Watermarks are folded after every mutation (foldStateV3).
// ---------------------------------------------------------------------------

const V3_OPEN_STATUSES: ReadonlySet<string> = new Set(['prepared', 'broadcast', 'uncertain', 'review_hold'])

/** Top-level keys a version 3 ledger may contain. Any other key is refused at load. */
export const CL_LEDGER_V3_TOP_KEYS: ReadonlySet<string> = new Set([
	'version', 'catchupPaidThrough', 'followPaidRanges', 'settleIntents', 'exceptions',
	'signerControl', 'firstBatchSettledWei', 'gasWaitStartedAt', 'metrics', 'legacy', 'updatedAt',
])

/** A block number with its canonical hash, as known from the live chain. */
export type BlockAnchor = BoundaryH

/** Disk image of a version 3 ledger. `pending` and scan positions are absent on purpose. */
export type ClLedgerV3Disk = {
	version: 3
	catchupPaidThrough: ClBlockRef
	followPaidRanges: ClFollowRange[]
	settleIntents: SettleIntent[]
	exceptions: ClExceptionRow[]
	signerControl?: SignerControlState
	firstBatchSettledWei?: string
	gasWaitStartedAt?: string
	metrics: Record<string, unknown>
	legacy?: Record<string, unknown>
	updatedAt: string
}

/** Unsettled block numbers an open intent holds back. Rows the signer already paid or skipped do not count. */
function unsettledIntentBlocks(intent: SettleIntent, paidThrough: number): number[] {
	const job = intent.clJob
	// A legacy open intent carries no block numbers. Hold the watermark at B until the intent resolves.
	if (!job) return [paidThrough + 1]
	const done = new Set([...job.paidRows, ...(job.skippedRows ?? [])].map((row) => normalizeEventKey(row.eventKey)))
	const blocks: number[] = []
	job.sourceRows.forEach((row, index) => {
		const key = intent.eventKeys[index] === undefined ? undefined : normalizeEventKey(intent.eventKeys[index]!)
		if (key !== undefined && done.has(key)) return
		blocks.push(row.blockNumber)
	})
	return blocks
}

function knownHashOf(state: DualCursorState, block: number): string | undefined {
	for (const anchor of [state.boundaryH, state.scanAnchors?.historical, state.scanAnchors?.realtime]) {
		if (anchor && anchor.blockNumber === block) return anchor.blockHash
	}
	return undefined
}

/** Ledger size thresholds: warn above 4 MB, refuse new scans above 64 MB. */
export const CL_LEDGER_WARN_BYTES = 4 * 1024 * 1024
export const CL_LEDGER_REFUSE_SCAN_BYTES = 64 * 1024 * 1024
export function ledgerSizeStatus(bytes: number): 'ok' | 'warn' | 'refuse_scan' {
	if (bytes > CL_LEDGER_REFUSE_SCAN_BYTES) return 'refuse_scan'
	return bytes > CL_LEDGER_WARN_BYTES ? 'warn' : 'ok'
}

/**
 * A confirmed intent leaves the ledger once every source block is at or below B or inside a paid range.
 * The scan does not read those blocks again; a reorg rollback re-derives sources and any completion is recorded from signer proof.
 * An intent without block numbers (legacy harness path) and the intent a signer permit names are always kept.
 */
export function pruneSettledIntents(
	intents: readonly SettleIntent[],
	paidThrough: number,
	ranges: readonly ClFollowRange[],
	control: SignerControlState | undefined
): SettleIntent[] {
	const permitKeys = new Set([control?.permit?.idempotencyKey, control?.permit?.replaces?.idempotencyKey].filter((k): k is string => typeof k === 'string'))
	const settled = (block: number): boolean => block <= paidThrough || ranges.some((r) => block >= r.from && block <= r.to)
	const kept = intents.filter((intent) => {
		if (intent.status !== 'confirmed' || !intent.clJob || permitKeys.has(intent.idempotencyKey)) return true
		return !intent.clJob.sourceRows.every((row) => settled(row.blockNumber))
	})
	return kept.length === intents.length ? [...intents] : kept
}

/**
 * Fold the watermarks (framework watermark-fold section). Rows held by explicit holds leave pending for exceptions and no longer block.
 * Returns the same object when nothing persistent changes. Pure.
 */
export function foldStateV3(state: DualCursorState, extraUnsettledBlocks?: readonly number[]): DualCursorState {
	if (state.version !== 3 || !state.boundaryH || !state.catchupPaidThrough || !state.followPaidRanges) return state
	const holds = explicitHoldSets(state)
	let exceptions = state.exceptions ?? []
	let pending = state.pending
	const heldRows = pending.filter((p) => holds.all.has(normalizeEventKey(p.eventKey)))
	if (heldRows.length > 0) {
		pending = pending.filter((p) => !holds.all.has(normalizeEventKey(p.eventKey)))
		for (const row of heldRows) {
			const key = normalizeEventKey(row.eventKey)
			exceptions = appendException(exceptions, {
				eventKey: key,
				blockNumber: row.blockNumber,
				withdrawalIndex: row.withdrawalIndex,
				reason: holds.frozen.has(key) ? 'frozen' : 'held',
			})
		}
	}
	const unsettled: number[] = pending.map((p) => p.blockNumber)
	// Held, frozen and overcap exceptions keep B and the follow run below their block. A parked row no longer holds B
	// (CL-SIMPLE, Peter 2026-12-17 「旧留置全部忽视」): legacy parked rows are ignored, never replayed and never pay.
	const exceptionBlocks = exceptions.filter((e) => e.reason !== 'parked').map((e) => e.blockNumber)
	for (const b of exceptionBlocks) unsettled.push(b)
	if (extraUnsettledBlocks?.length) for (const b of extraUnsettledBlocks) unsettled.push(b)
	for (const intent of state.settleIntents) {
		if (V3_OPEN_STATUSES.has(intent.status)) {
			const intentBlocks = unsettledIntentBlocks(intent, state.catchupPaidThrough.block)
			for (const b of intentBlocks) unsettled.push(b)
		}
	}
	const folded = foldWatermarks({
		state: { paidThrough: state.catchupPaidThrough, ranges: state.followPaidRanges },
		runTarget: state.boundaryH.blockNumber,
		scanCatchup: state.historicalCursor,
		scanFollow: state.realtimeCursor,
		unsettledBlocks: unsettled,
		hashOf: (block) => knownHashOf(state, block),
	})
	const sameB = folded.state.paidThrough.block === state.catchupPaidThrough.block &&
		folded.state.paidThrough.hash === state.catchupPaidThrough.hash
	const sameRanges = JSON.stringify(folded.state.ranges) === JSON.stringify(state.followPaidRanges)
	const settleIntents = pruneSettledIntents(state.settleIntents, folded.state.paidThrough.block, folded.state.ranges, state.signerControl)
	const sameIntents = settleIntents.length === state.settleIntents.length
	if (sameB && sameRanges && sameIntents && heldRows.length === 0) return state
	// The catch-up position is never behind the paid prefix: a paid range that touches B is absorbed into B, and the history line
	// must not read those blocks again.
	return {
		...state,
		pending,
		exceptions,
		settleIntents,
		catchupPaidThrough: folded.state.paidThrough,
		followPaidRanges: folded.state.ranges,
		historicalCursor: Math.max(state.historicalCursor, folded.state.paidThrough.block),
	}
}

/** Disk image of a version 3 ledger (framework ledger section). `pending` and scan positions are dropped. */
export function toDiskV3(state: DualCursorState): ClLedgerV3Disk {
	if (!state.catchupPaidThrough || !state.followPaidRanges) throw new Error('CL_LEDGER_NOT_V3')
	const intervals = serializeIntervals({ paidThrough: state.catchupPaidThrough, ranges: state.followPaidRanges })
	const m = state.metrics
	const metrics: Record<string, unknown> = {
		historicalBlocksScannedTotal: m.historicalBlocksScannedTotal,
		realtimeBlocksScannedTotal: m.realtimeBlocksScannedTotal,
		historicalPendingFlushed: m.historicalPendingFlushed,
		realtimePendingFlushed: m.realtimePendingFlushed,
		lastHistoryCursor: m.lastHistoryCursor,
		lastRealtimeCursor: m.lastRealtimeCursor,
		updatedAt: m.updatedAt,
	}
	if (m.explicitHolds !== undefined) metrics.explicitHolds = m.explicitHolds
	if (m.unusableIndexRows !== undefined) metrics.unusableIndexRows = m.unusableIndexRows
	if (m.laneIntentSidecarId !== undefined) metrics.laneIntentSidecarId = m.laneIntentSidecarId
	const disk: ClLedgerV3Disk = {
		version: 3,
		catchupPaidThrough: intervals.catchupPaidThrough,
		followPaidRanges: intervals.followPaidRanges,
		settleIntents: state.settleIntents,
		exceptions: state.exceptions ?? [],
		metrics,
		updatedAt: state.updatedAt,
	}
	if (state.signerControl !== undefined) disk.signerControl = state.signerControl
	if (state.firstBatchSettledWei !== undefined) disk.firstBatchSettledWei = state.firstBatchSettledWei
	if (state.gasWaitStartedAt !== undefined) disk.gasWaitStartedAt = state.gasWaitStartedAt
	if (state.legacy !== undefined) disk.legacy = state.legacy
	return disk
}

/**
 * The part of the disk image that a write must change: no timestamps, no scan counters. A mutation whose disk view equals
 * the last written view does not write (framework write rule: write only when the persisted view changes).
 */
export function diskViewV3(state: DualCursorState): string {
	const disk = toDiskV3(state)
	const { updatedAt: _updatedAt, metrics, ...rest } = disk
	const { updatedAt: _metricsUpdatedAt, historicalBlocksScannedTotal: _h, realtimeBlocksScannedTotal: _r,
		historicalPendingFlushed: _hp, realtimePendingFlushed: _rp, lastHistoryCursor: _lh, lastRealtimeCursor: _lr, ...persistentMetrics } = metrics as Record<string, unknown>
	return JSON.stringify({ ...rest, metrics: persistentMetrics })
}

/** Load a version 3 ledger into memory. pending is empty; scan positions start at B until startRunV3 sets this run's A. */
function normalizeLoadedClJobRows(intents: readonly SettleIntent[]): SettleIntent[] {
	return intents.map((intent) => {
		const job = intent.clJob
		if (intent.status !== 'broadcast' || !job || !(job.skippedRows?.length) || intent.eventKeys.length === 0) return intent
		const terminal = new Set([...job.paidRows, ...job.skippedRows].map((row) => normalizeEventKey(row.eventKey)))
		return intent.eventKeys.every((key) => terminal.has(normalizeEventKey(key))) ? { ...intent, status: 'confirmed' } : intent
	})
}

export function fromDiskV3(raw: Record<string, unknown>, deployFloor: number): DualCursorState {
	for (const key of Object.keys(raw)) {
		if (!CL_LEDGER_V3_TOP_KEYS.has(key)) throw new Error(`CL_LEDGER_V3_UNKNOWN_KEY ${key}`)
	}
	if (raw.version !== 3) throw new Error('CL_LEDGER_V3_VERSION')
	const intervals = parseIntervals(raw as { catchupPaidThrough?: unknown; followPaidRanges?: unknown }, Math.max(-1, deployFloor - 1))
	if (!Array.isArray(raw.settleIntents) || !Array.isArray(raw.exceptions)) throw new Error('CL_LEDGER_V3_SHAPE')
	// Every entry is checked, not just the arrays: a malformed intent, permit, or exception row is refused at load.
	checkIntentRows(raw.settleIntents)
	const loadedIntents = normalizeLoadedClJobRows(raw.settleIntents as SettleIntent[])
	checkExceptionRows(raw.exceptions)
	if (raw.signerControl !== undefined) checkSignerControl(raw.signerControl)
	checkSignerControlBinding(raw.signerControl, raw.settleIntents)
	checkSpanMetrics(raw, null)
	const rawMetrics = (raw.metrics && typeof raw.metrics === 'object' ? raw.metrics : {}) as Partial<DualCursorMetrics> & Record<string, unknown>
	const b = intervals.paidThrough.block
	const metrics: DualCursorMetrics = {
		realtimeLatencyMsSamples: [],
		historicalBlocksScannedTotal: Number(rawMetrics.historicalBlocksScannedTotal ?? 0),
		realtimeBlocksScannedTotal: Number(rawMetrics.realtimeBlocksScannedTotal ?? 0),
		historicalPendingFlushed: Number(rawMetrics.historicalPendingFlushed ?? 0),
		realtimePendingFlushed: Number(rawMetrics.realtimePendingFlushed ?? 0),
		lastHistoryCursor: b,
		lastRealtimeCursor: b,
		updatedAt: typeof rawMetrics.updatedAt === 'string' ? rawMetrics.updatedAt : new Date().toISOString(),
	}
	if (rawMetrics.explicitHolds !== undefined) metrics.explicitHolds = rawMetrics.explicitHolds as ExplicitHolds
	if (rawMetrics.unusableIndexRows !== undefined) metrics.unusableIndexRows = rawMetrics.unusableIndexRows as DualCursorMetrics['unusableIndexRows']
	if (typeof rawMetrics.laneIntentSidecarId === 'string') metrics.laneIntentSidecarId = rawMetrics.laneIntentSidecarId
	const state: DualCursorState = {
		version: 3,
		boundaryH: null,
		historicalCursor: b,
		realtimeCursor: b,
		pending: [],
		settleIntents: loadedIntents,
		metrics,
		updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
		catchupPaidThrough: intervals.paidThrough,
		followPaidRanges: intervals.ranges,
		exceptions: raw.exceptions as ClExceptionRow[],
	}
	if (raw.signerControl !== undefined) state.signerControl = raw.signerControl as SignerControlState
	if (raw.firstBatchSettledWei !== undefined) state.firstBatchSettledWei = raw.firstBatchSettledWei as string
	if (raw.gasWaitStartedAt !== undefined) state.gasWaitStartedAt = raw.gasWaitStartedAt as string
	if (raw.legacy !== undefined) state.legacy = raw.legacy as Record<string, unknown>
	return state
}

/**
 * Set this run's boundary A = candidate (live head minus confirmation depth, with its hash). The catch-up starts at B,
 * the follow line starts at A. Held when the candidate is below B. See the framework scan-planning section.
 */
export function startRunV3(state: DualCursorState, candidate: BoundaryH): { state: DualCursorState; held: boolean } {
	if (state.version !== 3 || !state.catchupPaidThrough) throw new Error('CL_LEDGER_NOT_V3')
	const b = state.catchupPaidThrough.block
	if (candidate.blockNumber < b) return { state, held: true }
	return {
		state: {
			...state,
			boundaryH: { blockNumber: candidate.blockNumber, blockHash: candidate.blockHash },
			historicalCursor: b,
			realtimeCursor: candidate.blockNumber,
			scanAnchors: undefined,
			lastProcessedBlock: b,
			scanTargetBlock: candidate.blockNumber,
		},
		held: false,
	}
}

/**
 * Reorg rollback of the run boundary (framework reorg-rollback section). Both scan positions move to the cut, pending rows above it are dropped
 * and rescanned, follow ranges above it are trimmed. A paid prefix B above the cut steps down to it (the one exception to
 * B only moving forward). Settle intents are kept: their keys stay owned until recovery judges the transaction.
 */
export function reorgRollbackV3(state: DualCursorState, cut: BlockAnchor): DualCursorState {
	if (state.version !== 3 || !state.catchupPaidThrough || !state.followPaidRanges) throw new Error('CL_LEDGER_NOT_V3')
	const ranges = state.followPaidRanges.filter((r) => r.to <= cut.blockNumber).map((r) => ({ ...r }))
	const paidThrough: ClBlockRef = state.catchupPaidThrough.block > cut.blockNumber
		? { block: cut.blockNumber, hash: cut.blockHash }
		: state.catchupPaidThrough
	const normalized = normalizeRanges(ranges, paidThrough)
	return {
		...state,
		boundaryH: { blockNumber: cut.blockNumber, blockHash: cut.blockHash },
		historicalCursor: Math.min(state.historicalCursor, cut.blockNumber),
		realtimeCursor: Math.min(state.realtimeCursor, cut.blockNumber),
		pending: state.pending.filter((p) => p.blockNumber <= cut.blockNumber),
		catchupPaidThrough: normalized.paidThrough,
		followPaidRanges: normalized.ranges,
		scanAnchors: undefined,
	}
}

/**
 * Moves both scan positions back to max(B, cut), so the rows above cut are read again: the rows of a batch the signer returned. A cut below
 * the paid prefix B is clamped to B, so B never moves backwards. Only the positions and the scan anchors change. The run boundary A, the paid
 * prefix B, the paid follow ranges and the pending rows stay as they are. The rows above the target are not paid, and every paid follow range
 * ends at or below the target. Returns the same object when neither position is above the target and no anchor is set.
 */
export function rollbackScanToV3(state: DualCursorState, cut: number): DualCursorState {
	if (state.version !== 3 || !state.catchupPaidThrough) throw new Error('CL_LEDGER_NOT_V3')
	if (!Number.isSafeInteger(cut)) throw new Error('CL_ROLLBACK_CUT_NOT_INTEGER')
	const target = Math.max(state.catchupPaidThrough.block, cut)
	const historicalCursor = Math.min(state.historicalCursor, target)
	const realtimeCursor = Math.min(state.realtimeCursor, target)
	if (historicalCursor === state.historicalCursor && realtimeCursor === state.realtimeCursor && state.scanAnchors === undefined) return state
	return { ...state, historicalCursor, realtimeCursor, scanAnchors: undefined }
}

export type ScanPlanV3 = {
	historical: { from: number; to: number } | null
	realtime: { from: number; to: number } | null
	/** Scan position after skipping paid ranges (no RPC). Apply it before the window is read. */
	historicalCursor: number
	realtimeCursor: number
	tipForPlan: number
}

/** Plan this tick's windows (framework scan-planning section). Catch-up reads (Sc, A]; follow reads (Sf, head − depth], both skipping paid ranges. */
export function planScanRangesV3(
	state: DualCursorState,
	liveTip: number,
	opts: { confirmationDepth?: number; historicalChunk?: number; realtimeChunk?: number } = {}
): ScanPlanV3 {
	const depth = opts.confirmationDepth ?? 2
	const histChunk = Math.max(1, opts.historicalChunk ?? 32)
	const rtChunk = Math.max(1, opts.realtimeChunk ?? 32)
	const safeTip = Math.max(0, Math.floor(liveTip) - depth)
	const ranges = state.followPaidRanges ?? []
	if (!state.boundaryH) {
		return { historical: null, realtime: null, historicalCursor: state.historicalCursor, realtimeCursor: state.realtimeCursor, tipForPlan: safeTip }
	}
	const hist = nextChaseWindow(state.historicalCursor, state.boundaryH.blockNumber, ranges, histChunk)
	const rt = nextChaseWindow(state.realtimeCursor, safeTip, ranges, rtChunk)
	return {
		historical: hist.window,
		realtime: rt.window,
		historicalCursor: hist.cursor,
		realtimeCursor: rt.cursor,
		tipForPlan: safeTip,
	}
}

export type ScanCommitV3Input = {
	line: ScanLine
	okThrough: number
	entries: PendingEntryJson[]
	okThroughHash?: string
	nowMs?: number
}

/**
 * Merge entries into pending and advance the line's scan position (framework scan-planning section), in one pure step. Rows whose key is
 * already in exceptions are not queued again. The watermark fold runs in the caller's mutation, not here.
 */
export function commitScanProgressV3(state: DualCursorState, input: ScanCommitV3Input): DualCursorState {
	const nowMs = input.nowMs ?? Date.now()
	const excepted = new Set((state.exceptions ?? []).map((row) => normalizeEventKey(row.eventKey)))
	// A key that a proof-confirmed intent owns was credited from the signer result: a re-scan while that intent is retained does not queue it again.
	// Confirmed intents whose blocks are settled are pruned (pruneSettledIntents); a later reorg re-derives the guarded source rows and completion again follows signer proof.
	const credited = new Set(state.settleIntents.filter((i) => i.status === 'confirmed').flatMap((i) => i.eventKeys.map((k) => normalizeEventKey(k))))
	const pendingMap = new Map<string, PendingEntryJson>()
	for (const p of state.pending) pendingMap.set(normalizeEventKey(p.eventKey), p)
	const metrics = { ...state.metrics, updatedAt: new Date().toISOString() }
	for (const e of input.entries) {
		const key = normalizeEventKey(e.eventKey)
		if (!key || pendingMap.has(key) || excepted.has(key) || credited.has(key)) continue
		pendingMap.set(key, { ...e, eventKey: key, scanLine: input.line, enqueuedAtMs: e.enqueuedAtMs ?? nowMs })
	}
	const pending = [...pendingMap.values()].sort((a, b) => a.blockNumber - b.blockNumber || a.withdrawalIndex - b.withdrawalIndex)
	const anchor = input.okThroughHash === undefined ? undefined : { blockNumber: input.okThrough, blockHash: input.okThroughHash }
	if (input.line === 'historical') {
		if (input.okThrough < state.historicalCursor) throw new Error('CL_HISTORICAL_CURSOR_BACKWARD')
		metrics.historicalBlocksScannedTotal += Math.max(0, input.okThrough - state.historicalCursor)
		metrics.lastHistoryCursor = input.okThrough
		return {
			...state,
			historicalCursor: input.okThrough,
			pending,
			metrics,
			scanAnchors: { ...state.scanAnchors, historical: anchor },
			updatedAt: new Date().toISOString(),
		}
	}
	if (input.okThrough < state.realtimeCursor) throw new Error('CL_REALTIME_CURSOR_BACKWARD')
	metrics.realtimeBlocksScannedTotal += Math.max(0, input.okThrough - state.realtimeCursor)
	metrics.lastRealtimeCursor = input.okThrough
	return {
		...state,
		realtimeCursor: input.okThrough,
		pending,
		metrics,
		scanAnchors: { ...state.scanAnchors, realtime: anchor },
		updatedAt: new Date().toISOString(),
	}
}

/** Add exceptions for rows that left pending without payment proof (parked in sidecar, overcap). Capped by appendException. */
export function recordExceptionsV3(state: DualCursorState, rows: ClExceptionRow[]): DualCursorState {
	if (rows.length === 0) return state
	let exceptions = state.exceptions ?? []
	for (const row of rows) exceptions = appendException(exceptions, { ...row, eventKey: normalizeEventKey(row.eventKey) })
	return { ...state, exceptions }
}

// ---- Load-time schema checks for ledger v3 (moved from the reporter; reused by fromDiskV3 and assertLoadableState) ----

export const STATE_V2_KEYS = new Set([
	'version',
	'boundaryH',
	'historicalCursor',
	'realtimeCursor',
	'pending',
	'settleIntents',
	'signerControl',
	'gasWaitStartedAt',
	'firstBatchSettledWei',
	'metrics',
	'updatedAt',
	'lastProcessedBlock',
	'scanTargetBlock',
])
export const STATE_LEGACY_KEYS = new Set([
	'lastProcessedBlock',
	'scanTargetBlock',
	'pending',
	'gasWaitStartedAt',
	'firstBatchSettledWei',
	'updatedAt',
])
export const STATE_PENDING_KEYS = new Set([
	'guardianId',
	'amount',
	'eventKey',
	'blockNumber',
	'withdrawalIndex',
	'scanLine',
	'enqueuedAtMs',
])
export const STATE_INTENT_KEYS = new Set([
	'intentId',
	'status',
	'createdAt',
	'updatedAt',
	'to',
	'guardianIds',
	'amounts',
	'eventKeys',
	'gasLimit',
	'idempotencyKey',
	'requestFingerprint',
	'data',
	'scanLines',
	'txHash',
	'receiptStatus',
	'note',
	'p4Closure',
	'clJob',
])
export const STATE_BOUNDARY_KEYS = new Set(['blockNumber', 'blockHash'])
export const STATE_SIGNER_CONTROL_KEYS = new Set(['stop', 'permit'])
// Accept historical deadline metadata without using it to decide payment eligibility.
export const STATE_SIGNER_PERMIT_KEYS = new Set(['id', 'status', 'intentId', 'idempotencyKey', 'requestFingerprint', 'replaces', 'expiresAtMs'])
export const STATE_SIGNER_REPLACEMENT_KEYS = new Set(['idempotencyKey', 'txHash', 'requestFingerprint'])
export const STATE_INTENT_STATUSES = new Set(['prepared', 'broadcast', 'confirmed', 'uncertain', 'review_hold', 'reconciled', 'gas_refused', 'failed'])
export const STATE_HEX32_RE = /^0x[0-9a-fA-F]{64}$/
export const STATE_ADDR_RE = /^0x[0-9a-fA-F]{40}$/
export const STATE_HEX_RE = /^0x(?:[0-9a-fA-F]{2})*$/
export const STATE_DEC_RE = /^(?:0|[1-9][0-9]*)$/
export const STATE_SETTLE_SELECTOR = '0x21c7587a'
export const STATE_CL_JOB_KEYS = new Set(['sourceRows', 'paidRows', 'skippedRows', 'handedOffKeys'])
export const STATE_CL_SOURCE_ROW_KEYS = new Set(['blockNumber', 'withdrawalIndex', 'beneficiary'])
export const STATE_CL_PAID_ROW_KEYS = new Set(['eventKey', 'txHash', 'blockNumber', 'blockHash'])

export function stateRefuse(code: string, msg: string): never {
	throw new Error(`[reason=${code}] ${msg}`)
}
export function isPlainRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v !== null && !Array.isArray(v)
}
export function isIntAtLeast(v: unknown, min: number): v is number {
	return typeof v === 'number' && Number.isSafeInteger(v) && v >= min
}
export function isDecPositive(v: unknown): boolean {
	return typeof v === 'string' && STATE_DEC_RE.test(v) && v !== '0'
}
export function isHex32NonZero(v: unknown): boolean {
	return typeof v === 'string' && STATE_HEX32_RE.test(v) && v.toLowerCase() !== ethers.ZeroHash
}
export function checkUnknownKeys(obj: Record<string, unknown>, allowed: Set<string>, code: string, where: string): void {
	for (const k of Object.keys(obj)) {
		if (!allowed.has(k)) stateRefuse(code, `${where} has unknown field "${k}"`)
	}
}
export function checkPendingRows(rows: unknown[]): void {
	const seen = new Set<string>()
	rows.forEach((row, i) => {
		const at = `pending[${i}]`
		if (!isPlainRecord(row)) stateRefuse('STATE_PENDING_INVALID', `${at} is not an object`)
		checkUnknownKeys(row, STATE_PENDING_KEYS, 'STATE_PENDING_INVALID', at)
		if (!isHex32NonZero(row.eventKey)) stateRefuse('STATE_PENDING_INVALID', `${at}.eventKey invalid`)
		const key = (row.eventKey as string).toLowerCase()
		if (seen.has(key)) stateRefuse('STATE_PENDING_INVALID', `${at}.eventKey duplicated`)
		seen.add(key)
		if (!isDecPositive(row.guardianId)) stateRefuse('STATE_PENDING_INVALID', `${at}.guardianId invalid`)
		if (!isDecPositive(row.amount)) stateRefuse('STATE_PENDING_INVALID', `${at}.amount invalid`)
		if (!isIntAtLeast(row.blockNumber, 0)) stateRefuse('STATE_PENDING_INVALID', `${at}.blockNumber invalid`)
		if (!isIntAtLeast(row.withdrawalIndex, 0)) stateRefuse('STATE_PENDING_INVALID', `${at}.withdrawalIndex invalid`)
		if (row.scanLine !== undefined && row.scanLine !== 'historical' && row.scanLine !== 'realtime') {
			stateRefuse('STATE_PENDING_INVALID', `${at}.scanLine invalid`)
		}
		if (row.enqueuedAtMs !== undefined && (typeof row.enqueuedAtMs !== 'number' || !Number.isFinite(row.enqueuedAtMs))) {
			stateRefuse('STATE_PENDING_INVALID', `${at}.enqueuedAtMs invalid`)
		}
	})
}
export function checkIntentRows(rows: unknown[]): void {
	const ids = new Set<string>()
	rows.forEach((row, i) => {
		const at = `settleIntents[${i}]`
		if (!isPlainRecord(row)) stateRefuse('STATE_INTENT_INVALID', `${at} is not an object`)
		checkUnknownKeys(row, STATE_INTENT_KEYS, 'STATE_INTENT_INVALID', at)
		const idem = row.idempotencyKey
		if (typeof idem !== 'string' || !/^vdr-settle:0x[0-9a-fA-F]{64}$/.test(idem)) {
			stateRefuse('STATE_INTENT_INVALID', `${at}.idempotencyKey invalid`)
		}
		if (ids.has(idem)) stateRefuse('STATE_INTENT_INVALID', `${at}.idempotencyKey duplicated`)
		ids.add(idem)
		if (typeof row.intentId !== 'string' || typeof row.createdAt !== 'string' || typeof row.updatedAt !== 'string') {
			stateRefuse('STATE_INTENT_INVALID', `${at} intentId/createdAt/updatedAt must be strings`)
		}
		if (typeof row.status !== 'string' || !STATE_INTENT_STATUSES.has(row.status)) {
			stateRefuse('STATE_INTENT_INVALID', `${at}.status invalid`)
		}
		if (typeof row.to !== 'string' || !STATE_ADDR_RE.test(row.to)) stateRefuse('STATE_INTENT_INVALID', `${at}.to invalid`)
		if (typeof row.data !== 'string' || !STATE_HEX_RE.test(row.data) || !(row.data.toLowerCase().startsWith(STATE_SETTLE_SELECTOR) || (row.clJob !== undefined && isGuardedSettlement(row.data)))) {
			stateRefuse('STATE_INTENT_INVALID', `${at}.data is not settleNodeRewards calldata`)
		}
		if (!isHex32NonZero(row.requestFingerprint)) stateRefuse('STATE_INTENT_INVALID', `${at}.requestFingerprint invalid`)
		if (row.clJob === undefined && !isIntAtLeast(row.gasLimit, 1)) stateRefuse('STATE_INTENT_INVALID', `${at}.gasLimit invalid`)
		const gids = row.guardianIds
		const amts = row.amounts
		const keys = row.eventKeys
		const lines = row.scanLines
		if (!Array.isArray(gids) || !Array.isArray(amts) || !Array.isArray(keys) || !Array.isArray(lines)) {
			stateRefuse('STATE_INTENT_INVALID', `${at} guardianIds/amounts/eventKeys/scanLines must be arrays`)
		}
		if (gids.length === 0 || gids.length !== amts.length || gids.length !== keys.length || lines.length !== keys.length) {
			stateRefuse('STATE_INTENT_INVALID', `${at} array lengths differ or are empty`)
		}
		for (const g of gids) if (!isDecPositive(g)) stateRefuse('STATE_INTENT_INVALID', `${at}.guardianIds entry invalid`)
		for (const a of amts) if (!isDecPositive(a)) stateRefuse('STATE_INTENT_INVALID', `${at}.amounts entry invalid`)
		for (const k of keys) if (!isHex32NonZero(k)) stateRefuse('STATE_INTENT_INVALID', `${at}.eventKeys entry invalid`)
		for (const l of lines) {
			if (l !== 'historical' && l !== 'realtime') stateRefuse('STATE_INTENT_INVALID', `${at}.scanLines entry invalid`)
		}
		if (row.clJob !== undefined) checkClJobIntent(row, keys as string[], at)
		if (row.txHash !== undefined && !(typeof row.txHash === 'string' && STATE_HEX32_RE.test(row.txHash))) {
			stateRefuse('STATE_INTENT_INVALID', `${at}.txHash invalid`)
		}
		if (row.receiptStatus !== undefined && row.receiptStatus !== 0 && row.receiptStatus !== 1) {
			stateRefuse('STATE_INTENT_INVALID', `${at}.receiptStatus invalid`)
		}
		if (row.status === 'review_hold' && (keys.length !== 1 || typeof row.note !== 'string' || row.note.length <= 'review_hold:'.length || !row.note.startsWith('review_hold:') || row.txHash !== undefined || row.receiptStatus !== undefined)) {
			stateRefuse('STATE_INTENT_INVALID', `${at} review_hold must be a single unsent row with a review_hold note`)
		}
		if (row.status === 'gas_refused' && (row.txHash !== undefined || row.receiptStatus !== undefined ||
			typeof row.note !== 'string' || !/^signer_gas_cap_closed:0x[0-9a-f]{64}$/.test(row.note))) {
			stateRefuse('STATE_INTENT_INVALID', `${at} gas refusal must record the exact signer digest and no transaction`)
		}
		if (row.clJob === undefined && row.status === 'confirmed' && row.receiptStatus !== 1) stateRefuse('STATE_INTENT_INVALID', `${at} confirmed without receiptStatus 1`)
		if (row.status === 'failed' && row.receiptStatus === 1) stateRefuse('STATE_INTENT_INVALID', `${at} failed with receiptStatus 1`)
		if (row.status === 'reconciled') {
			if (!isPlainRecord(row.p4Closure)) stateRefuse('STATE_INTENT_INVALID', `${at}.p4Closure invalid`)
			checkUnknownKeys(row.p4Closure, new Set(['version', 'requestFingerprint', 'eventKeys', 'outcomes', 'closedAt']), 'STATE_INTENT_INVALID', `${at}.p4Closure`)
			if (Array.isArray(row.p4Closure.outcomes)) for (const [outcomeIndex, outcome] of row.p4Closure.outcomes.entries()) {
				if (!isPlainRecord(outcome)) stateRefuse('STATE_INTENT_INVALID', `${at}.p4Closure.outcomes[${outcomeIndex}] invalid`)
				checkUnknownKeys(outcome, new Set(['eventKey', 'disposition', 'reason']), 'STATE_INTENT_INVALID', `${at}.p4Closure.outcomes[${outcomeIndex}]`)
			}
			if (!isBatchReconciledIntent(row as unknown as SettleIntent)) stateRefuse('STATE_INTENT_INVALID', `${at} has invalid batch closure record`)
		}
		if (row.status !== 'reconciled' && row.p4Closure !== undefined) stateRefuse('STATE_INTENT_INVALID', `${at}.p4Closure is only valid for reconciled status`)
		if (row.note !== undefined && typeof row.note !== 'string') stateRefuse('STATE_INTENT_INVALID', `${at}.note invalid`)
		if (typeof row.note === 'string' && row.note.startsWith(UNVERIFIED_FINAL_REFUSAL_NOTE_PREFIX) &&
			(row.status !== 'uncertain' || !isUnverifiedFinalRefusalNote(row.note))) {
			stateRefuse('STATE_INTENT_INVALID', `${at}.note invalid unverified final refusal marker`)
		}
		if (typeof row.note === 'string' && row.note.startsWith('p4_reconciled:')) stateRefuse('STATE_INTENT_INVALID', `${at}.note cannot replace the structured batch closure record`)
	})
}

export function checkClJobIntent(row: Record<string, unknown>, keys: string[], at: string): void {
	const job = row.clJob
	if (!isPlainRecord(job) || row.gasLimit !== undefined || row.txHash !== undefined || row.receiptStatus !== undefined ||
		// uncertain (ACK lost, reconciled by reconcileAckLostIntent) and review_hold are open states a CL job can hold; a reload must accept them.
		(row.status !== 'prepared' && row.status !== 'broadcast' && row.status !== 'confirmed' && row.status !== 'uncertain' && row.status !== 'review_hold' && row.status !== 'failed') ||
		!Array.isArray(job.sourceRows) || job.sourceRows.length !== keys.length || keys.length > SETTLE_ENTRY_MAX ||
		!Array.isArray(job.paidRows) || row.idempotencyKey !== `vdr-settle:${ethers.keccak256(row.data as string)}` ||
		new Set(keys).size !== keys.length) stateRefuse('STATE_INTENT_INVALID', `${at} invalid autonomous CL job`)
	const guardianIds = (row.guardianIds as string[]).map(BigInt)
	const amounts = (row.amounts as string[]).map(BigInt)
	if (job.skippedRows !== undefined && !Array.isArray(job.skippedRows)) stateRefuse('STATE_INTENT_INVALID',`${at}.clJob.skippedRows invalid`)
	checkUnknownKeys(job, STATE_CL_JOB_KEYS, 'STATE_INTENT_INVALID', `${at}.clJob`)
	for (const [index, source] of job.sourceRows.entries()) {
		if (!isPlainRecord(source) || !isIntAtLeast(source.blockNumber, 0) || !isIntAtLeast(source.withdrawalIndex, 0) ||
			typeof source.beneficiary !== 'string' || !ethers.isAddress(source.beneficiary) ||
			ethers.getAddress(source.beneficiary) === ethers.ZeroAddress ||
			withdrawalEventKey(source.blockNumber, source.withdrawalIndex) !== keys[index]) stateRefuse('STATE_INTENT_INVALID', `${at} invalid CL source event`)
		checkUnknownKeys(source, STATE_CL_SOURCE_ROW_KEYS, 'STATE_INTENT_INVALID', `${at}.clJob.sourceRows[${index}]`)
	}
	const guarded = isGuardedSettlement(row.data as string)
	const rebuilt = guarded
		? encodeGuardedSettlement(guardianIds,amounts,keys,job.sourceRows.map((source) => source.beneficiary as string))
		: encodeSettleNodeRewards(guardianIds,amounts,keys)
	if (row.data !== rebuilt) stateRefuse('STATE_INTENT_INVALID', `${at} CL job calldata differs from ledger rows`)
	const openKeys = new Set(keys)
	const optionalBlockEvidenceValid = (evidence: Record<string, unknown>): boolean =>
		(evidence.blockNumber === undefined && evidence.blockHash === undefined) ||
		(isIntAtLeast(evidence.blockNumber, 0) && isHex32NonZero(evidence.blockHash))
	for (const [index, paid] of job.paidRows.entries()) {
		if (!isPlainRecord(paid) || typeof paid.eventKey !== 'string' || !openKeys.delete(paid.eventKey.toLowerCase()) ||
			!isHex32NonZero(paid.txHash) || !optionalBlockEvidenceValid(paid)) {
			stateRefuse('STATE_INTENT_INVALID', `${at} invalid CL payment proof row`)
		}
		checkUnknownKeys(paid, STATE_CL_PAID_ROW_KEYS, 'STATE_INTENT_INVALID', `${at}.clJob.paidRows[${index}]`)
	}
	const skippedKeys = new Set<string>()
	for (const [index, skipped] of (job.skippedRows ?? []).entries()) {
		const key = isPlainRecord(skipped) && typeof skipped.eventKey === 'string' ? skipped.eventKey.toLowerCase() : ''
		if (!isPlainRecord(skipped) || typeof skipped.eventKey !== 'string' || !openKeys.has(key) ||
			skippedKeys.has(key) || !isHex32NonZero(skipped.txHash) || !optionalBlockEvidenceValid(skipped)) {
			stateRefuse('STATE_INTENT_INVALID',`${at} invalid CL skip proof row`)
		}
		openKeys.delete(key)
		skippedKeys.add(key)
		checkUnknownKeys(skipped,STATE_CL_PAID_ROW_KEYS,'STATE_INTENT_INVALID',`${at}.clJob.skippedRows[${index}]`)
	}
	// Rows handed off after a gas-limit refusal (protocol 56) belong to successor intents: each must be an open key of this intent,
	// never one already paid or skipped, and listed once.
	if (job.handedOffKeys !== undefined && (!Array.isArray(job.handedOffKeys) || job.handedOffKeys.length === 0)) stateRefuse('STATE_INTENT_INVALID', `${at}.clJob.handedOffKeys invalid`)
	const handedKeys = new Set<string>()
	for (const handed of job.handedOffKeys ?? []) {
		if (typeof handed !== 'string' || !/^0x[0-9a-f]{64}$/.test(handed) || !openKeys.has(handed) || handedKeys.has(handed)) {
			stateRefuse('STATE_INTENT_INVALID', `${at} invalid CL handed-off key`)
		}
		openKeys.delete(handed)
		handedKeys.add(handed)
	}
	const allRowsTerminal = openKeys.size === 0
	const legacyBroadcastWithSkippedRows = row.status === 'broadcast' && allRowsTerminal && skippedKeys.size > 0
	// With handed-off rows: a prepared intent never holds them, and once every row is paid, skipped or handed off the intent is failed.
	const handedOffStatusInvalid = handedKeys.size > 0 &&
		(row.status === 'prepared' || row.status === 'confirmed' || (allRowsTerminal && row.status !== 'failed'))
	if (handedOffStatusInvalid || (handedKeys.size === 0 && (
		(row.status === 'confirmed' && !allRowsTerminal) || (allRowsTerminal && row.status !== 'confirmed' && !legacyBroadcastWithSkippedRows) ||
		(row.status === 'prepared' && (job.paidRows.length > 0 || skippedKeys.size > 0)) ||
		(row.status === 'failed' && (job.paidRows.length > 0 || skippedKeys.size > 0))))) {
		stateRefuse('STATE_INTENT_INVALID', `${at} CL job status disagrees with its proof rows`)
	}
}

export function checkSignerControl(raw: unknown): void {
	if (!isPlainRecord(raw)) stateRefuse('STATE_SIGNER_CONTROL_INVALID', 'signerControl must be an object')
	checkUnknownKeys(raw, STATE_SIGNER_CONTROL_KEYS, 'STATE_SIGNER_CONTROL_INVALID', 'signerControl')
	if (typeof raw.stop !== 'boolean') stateRefuse('STATE_SIGNER_CONTROL_INVALID', 'signerControl.stop must be boolean')
	if (raw.permit === undefined) return
	const permit = raw.permit
	if (!isPlainRecord(permit)) stateRefuse('STATE_SIGNER_CONTROL_INVALID', 'signerControl.permit must be an object')
	checkUnknownKeys(permit, STATE_SIGNER_PERMIT_KEYS, 'STATE_SIGNER_CONTROL_INVALID', 'signerControl.permit')
	if (typeof permit.id !== 'string' || !/^[A-Za-z0-9._:-]{1,96}$/.test(permit.id)) stateRefuse('STATE_SIGNER_CONTROL_INVALID', 'permit.id invalid')
	if (permit.status !== 'available' && permit.status !== 'consumed') stateRefuse('STATE_SIGNER_CONTROL_INVALID', 'permit.status invalid')
	if (typeof permit.intentId !== 'string' || !/^intent:[A-Za-z0-9._:-]{1,96}$/.test(permit.intentId)) stateRefuse('STATE_SIGNER_CONTROL_INVALID', 'permit.intentId invalid')
	if (typeof permit.idempotencyKey !== 'string' || !/^vdr-settle:0x[0-9a-fA-F]{64}$/.test(permit.idempotencyKey)) stateRefuse('STATE_SIGNER_CONTROL_INVALID', 'permit.idempotencyKey invalid')
	if (!isHex32NonZero(permit.requestFingerprint)) stateRefuse('STATE_SIGNER_CONTROL_INVALID', 'permit.requestFingerprint invalid')
	if (permit.replaces !== undefined) {
		const replaces = permit.replaces
		if (!isPlainRecord(replaces)) stateRefuse('STATE_SIGNER_CONTROL_INVALID', 'permit.replaces must be an object')
		checkUnknownKeys(replaces, STATE_SIGNER_REPLACEMENT_KEYS, 'STATE_SIGNER_CONTROL_INVALID', 'signerControl.permit.replaces')
		if (typeof replaces.idempotencyKey !== 'string' || !/^vdr-settle:0x[0-9a-fA-F]{64}$/.test(replaces.idempotencyKey)) stateRefuse('STATE_SIGNER_CONTROL_INVALID', 'permit.replaces.idempotencyKey invalid')
		if (typeof replaces.txHash !== 'string' || !STATE_HEX32_RE.test(replaces.txHash)) stateRefuse('STATE_SIGNER_CONTROL_INVALID', 'permit.replaces.txHash invalid')
		if (!isHex32NonZero(replaces.requestFingerprint)) stateRefuse('STATE_SIGNER_CONTROL_INVALID', 'permit.replaces.requestFingerprint invalid')
	}
}

export function checkSignerControlBinding(controlRaw: unknown, intentsRaw: unknown[]): void {
	if (controlRaw === undefined) return
	const control = controlRaw as SignerControlState
	const permit = control.permit
	if (!permit) return
	const intents = intentsRaw as SettleIntent[]
	const target = intents.find((item) => item.idempotencyKey === permit.idempotencyKey)
	if (permit.status === 'consumed') {
		if (!target || target.intentId !== permit.intentId || target.requestFingerprint !== permit.requestFingerprint) {
			stateRefuse('STATE_SIGNER_CONTROL_INVALID', 'consumed permit has no matching durable intent')
		}
		return
	}
	if (target) stateRefuse('STATE_SIGNER_CONTROL_INVALID', 'available permit target intent already exists')
	if (permit.replaces) {
		const replaced = intents.find((item) => item.idempotencyKey === permit.replaces!.idempotencyKey)
		if (!replaced || !V3_OPEN_STATUSES.has(replaced.status) || replaced.txHash !== permit.replaces.txHash ||
			replaced.requestFingerprint !== permit.replaces.requestFingerprint) {
			stateRefuse('STATE_SIGNER_CONTROL_INVALID', 'available replacement permit owner does not match live intent')
		}
	}
}

/**
 * Span and retired-boundary bookkeeping lives inside metrics (unknown metrics fields are tolerated by older loaders).
 * Spans must be sorted, disjoint, non-empty and at or below the current boundary; a span needs a boundary.
 */
export function checkSpanMetrics(raw: Record<string, unknown>, boundaryH: number | null): void {
	const m = raw.metrics
	if (!isPlainRecord(m)) return
	if (m.explicitHolds !== undefined) {
		const h = m.explicitHolds
		if (!isPlainRecord(h) || h.version !== 1 || !Array.isArray(h.frozen) || !Array.isArray(h.held)) stateRefuse('STATE_HOLDS_INVALID', 'metrics.explicitHolds invalid')
		checkUnknownKeys(h, new Set(['version', 'frozen', 'held']), 'STATE_HOLDS_INVALID', 'metrics.explicitHolds')
		const seen = new Set<string>()
		for (const k of [...(h.frozen as unknown[]), ...(h.held as unknown[])]) {
			if (typeof k !== 'string' || !/^0x[0-9a-f]{64}$/.test(k) || seen.has(k)) stateRefuse('STATE_HOLDS_INVALID', 'metrics.explicitHolds keys must be unique lower-case 32-byte hex')
			seen.add(k)
		}
	}
	if (m.realtimeSpans !== undefined) {
		if (!Array.isArray(m.realtimeSpans)) stateRefuse('STATE_SPAN_INVALID', 'metrics.realtimeSpans must be an array')
		let prevTo = -1
		m.realtimeSpans.forEach((s: unknown, i: number) => {
			const at = `metrics.realtimeSpans[${i}]`
			if (!isPlainRecord(s)) stateRefuse('STATE_SPAN_INVALID', `${at} is not an object`)
			checkUnknownKeys(s, new Set(['from', 'to']), 'STATE_SPAN_INVALID', at)
			const from = s.from
			const to = s.to
			if (!isIntAtLeast(from, 0) || !isIntAtLeast(to, 0) || from > to || from <= prevTo) {
				stateRefuse('STATE_SPAN_INVALID', `${at} invalid, unsorted or overlapping`)
			}
			if (boundaryH === null || to > boundaryH) stateRefuse('STATE_SPAN_INVALID', `${at} is above boundaryH or no boundaryH`)
			prevTo = to
		})
	}
	if (m.retiredBoundaries !== undefined) {
		if (!Array.isArray(m.retiredBoundaries)) stateRefuse('STATE_SPAN_INVALID', 'metrics.retiredBoundaries must be an array')
		m.retiredBoundaries.forEach((r: unknown, i: number) => {
			const at = `metrics.retiredBoundaries[${i}]`
			if (!isPlainRecord(r)) stateRefuse('STATE_SPAN_INVALID', `${at} is not an object`)
			if (
				!isIntAtLeast(r.blockNumber, 0) ||
				typeof r.blockHash !== 'string' ||
				!STATE_HEX32_RE.test(r.blockHash) ||
				!isIntAtLeast(r.historicalCursor, -1) ||
				!isIntAtLeast(r.realtimeCursor, -1) ||
				typeof r.retiredAt !== 'string'
			) {
				stateRefuse('STATE_SPAN_INVALID', `${at} invalid`)
			}
		})
	}
}


/** Each exceptions[] row by entry: a key, its block and index, and a framework reason (overcap, held, frozen, parked). */
export function checkExceptionRows(rows: unknown[]): void {
	if (rows.length > CL_EXCEPTIONS_REFUSE_ROWS) stateRefuse('STATE_EXCEPTION_INVALID', 'exceptions exceed the refuse cap')
	rows.forEach((row, i) => {
		const at = `exceptions[${i}]`
		if (!isPlainRecord(row)) stateRefuse('STATE_EXCEPTION_INVALID', `${at} is not an object`)
		checkUnknownKeys(row, new Set(['eventKey', 'blockNumber', 'withdrawalIndex', 'reason']), 'STATE_EXCEPTION_INVALID', at)
		if (!isHex32NonZero(row.eventKey)) stateRefuse('STATE_EXCEPTION_INVALID', `${at}.eventKey invalid`)
		if (!isIntAtLeast(row.blockNumber, 0)) stateRefuse('STATE_EXCEPTION_INVALID', `${at}.blockNumber invalid`)
		if (!isIntAtLeast(row.withdrawalIndex, 0)) stateRefuse('STATE_EXCEPTION_INVALID', `${at}.withdrawalIndex invalid`)
		if (row.reason !== 'overcap' && row.reason !== 'held' && row.reason !== 'frozen' && row.reason !== 'parked') {
			stateRefuse('STATE_EXCEPTION_INVALID', `${at}.reason invalid`)
		}
	})
}
