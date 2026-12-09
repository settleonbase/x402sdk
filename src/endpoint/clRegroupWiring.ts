import {
	CL_GAS_OFFER_CAP_WEI,
	regroupUnsent,
	type RegroupBatch,
	type RegroupBlocked,
	type UnsentDraft
} from './clUnsentRegroup'
import type { SubmissionDraft, UnboundSnapshot } from './clSubmissionPool'

/** Settlement payload: one batch of payout entries that shares one run reference. */
export type SettlementBatch<E> = Readonly<{
	kind: 'batch'
	entries: readonly E[]
	afterReturned: boolean
	run: unknown
}>

export type RegroupRowFact = Readonly<{ beneficiary: string | null; amountWei: bigint }>

export type RegroupWiringContext<E> = Readonly<{
	/** Regroup runs only while gas standby is active; otherwise the caller keeps the original FIFO. */
	gasActive: boolean
	/** The flush's run reference. Every settlement draft must carry this exact reference or the whole regroup is abandoned. */
	runBatch: unknown
	/** Per-row facts read by the caller before this synchronous call. Undefined or a null beneficiary blocks the row. */
	factOf: (entry: E, sourceKey: string) => RegroupRowFact | undefined
	/** Row limit for one settlement route. */
	rowLimit: (route: string) => number
}>

type RowSource<E> = Readonly<{ entry: E; afterReturned: boolean; route: string }>

function isBatch<E, W>(data: SettlementBatch<E> | W): data is SettlementBatch<E> {
	return typeof data === 'object' && data !== null && (data as { kind?: unknown }).kind === 'batch' &&
		Array.isArray((data as { entries?: unknown }).entries)
}

function batchDraft<E, W>(batch: RegroupBatch<RowSource<E>>, runBatch: unknown): SubmissionDraft<SettlementBatch<E> | W> {
	return {
		lane: 'settlement',
		route: batch.route,
		rowKeys: batch.rows.map((row) => row.sourceKey),
		data: {
			kind: 'batch',
			entries: batch.rows.map((row) => row.source.entry),
			afterReturned: batch.rows.some((row) => row.source.afterReturned),
			run: runBatch
		},
		regroupOrder: {
			anchorSlotId: batch.anchorSlot,
			anchorRow: batch.anchorRow,
			part: batch.part,
			anchorSourceKey: batch.anchorSourceKey
		}
	}
}

/** A row the regroup could not place is returned as its own original single-row draft. */
function replayDraft<E, W>(blocked: RegroupBlocked<RowSource<E>>, runBatch: unknown): SubmissionDraft<SettlementBatch<E> | W> {
	return {
		lane: 'settlement',
		route: blocked.row.source.route,
		rowKeys: [blocked.row.sourceKey],
		data: {
			kind: 'batch',
			entries: [blocked.row.source.entry],
			afterReturned: blocked.row.source.afterReturned,
			run: runBatch
		}
	}
}

/**
 * Build the regrouped settlement plan for one unbound snapshot. Returns null when regroup must not run: gas standby is
 * off, a settlement draft has an unexpected shape, or its run reference differs from the flush's. Withdraw drafts are never
 * merged; they are returned unchanged so the pool re-places them at their original positions.
 */
export function regroupSettlementDrafts<E, W>(
	snapshot: UnboundSnapshot<SettlementBatch<E> | W>,
	ctx: RegroupWiringContext<E>
): SubmissionDraft<SettlementBatch<E> | W>[] | null {
	if (!ctx.gasActive) return null

	const passthrough: SubmissionDraft<SettlementBatch<E> | W>[] = []
	const fifo: UnsentDraft<RowSource<E>>[] = []
	for (const entry of snapshot.entries) {
		const draft = entry.draft
		if (draft.lane === 'withdraw') {
			passthrough.push(draft)
			continue
		}
		if (draft.lane !== 'settlement') return null
		const data = draft.data
		if (!isBatch<E, W>(data) || data.run !== ctx.runBatch || data.entries.length !== draft.rowKeys.length) return null
		const rows = draft.rowKeys.map((sourceKey, index) => {
			const sourceEntry = data.entries[index]!
			const fact = ctx.factOf(sourceEntry, sourceKey)
			return {
				sourceKey,
				beneficiary: fact?.beneficiary ?? '',
				amountWei: fact?.amountWei ?? 0n,
				source: { entry: sourceEntry, afterReturned: data.afterReturned, route: draft.route }
			}
		})
		fifo.push({ slot: entry.slotId, lane: 'settlement', route: draft.route, rows, seq: entry.seq })
	}

	const plan = regroupUnsent<RowSource<E>>(fifo, true, CL_GAS_OFFER_CAP_WEI, (_lane, route) => ctx.rowLimit(route))
	const out: SubmissionDraft<SettlementBatch<E> | W>[] = [...passthrough]
	for (const batch of plan.batches) out.push(batchDraft<E, W>(batch, ctx.runBatch))
	for (const blocked of plan.blocked) out.push(replayDraft<E, W>(blocked, ctx.runBatch))
	return out
}
