/**
 * Per-source-block admission for CL payouts.
 *
 * The daemon is the authority for the 4 CNET per-block limit. It covers every route together (settle, pool and project-wallet
 * withdrawNative), counted over the whole block's withdrawals to the VDR, never over one request or one wallet.
 *
 * Rule (pure, deterministic from the block alone; no ledger, no signer, no time):
 * 1. Take the block's VDR withdrawals in ascending withdrawalIndex order.
 * 2. Only rows with 0 < amount <= 1 CNET are counted. A row above 1 CNET is never counted and never adds to the total.
 * 3. A counted row is admitted while the running total stays <= 4 CNET (exactly 4 CNET is admitted; 4 CNET plus one wei is not).
 * 4. The first counted row that would take the total above 4 CNET, and every row after it in index order, is not admitted
 *    (block_cap). This is a prefix rule: a smaller later row does not fill the gap.
 *
 * A row that is not admitted is ignored (ignore sidecar, reason block_cap). It never enters pending, a lane or the parked
 * sidecar, never blocks the watermark B and is never retried. Rows above 1 CNET keep their own classification unless they fall
 * after the cut, in which case they are block_cap too (they would be ignored either way).
 */
import { CL_SOURCE_BLOCK_CAP_WEI } from './clLimits'

/** Reason token written to the ignore sidecar for a row the block cap refuses. */
export const CL_BLOCK_CAP_REASON = 'block_cap' as const

/** One of the block's VDR withdrawals, amounts already in wei. */
export interface BlockCapRow {
	withdrawalIndex: number
	amountWei: bigint
}

/** Admission decision for one row, in the same order as the input after sorting by withdrawalIndex. */
export interface BlockCapDecision {
	withdrawalIndex: number
	amountWei: bigint
	/** True when the row was counted towards the 4 CNET total (0 < amount <= 1 CNET and before the cut). */
	counted: boolean
	/** False for block_cap rows. True for admitted rows and for rows above 1 CNET before the cut. */
	admitted: boolean
}

/** One CNET in wei: the largest amount a single counted row may carry. */
export const CL_BLOCK_CAP_ROW_MAX_WEI = 1_000_000_000_000_000_000n

/**
 * Admission for one source block. Returns one decision per input row, sorted by withdrawalIndex ascending.
 * Duplicate withdrawalIndex values are rejected: a block cannot carry two withdrawals with the same index.
 */
export function blockCapAdmit(rows: readonly BlockCapRow[], capWei: bigint = CL_SOURCE_BLOCK_CAP_WEI): BlockCapDecision[] {
	const sorted = [...rows].sort((a, b) => a.withdrawalIndex - b.withdrawalIndex)
	for (let i = 1; i < sorted.length; i++) {
		if (sorted[i]!.withdrawalIndex === sorted[i - 1]!.withdrawalIndex) {
			throw new Error(`BLOCK_CAP_DUPLICATE_WITHDRAWAL_INDEX: ${sorted[i]!.withdrawalIndex}`)
		}
	}
	const out: BlockCapDecision[] = []
	let total = 0n
	let cut = false
	for (const row of sorted) {
		if (cut) {
			out.push({ withdrawalIndex: row.withdrawalIndex, amountWei: row.amountWei, counted: false, admitted: false })
			continue
		}
		const counted = row.amountWei > 0n && row.amountWei <= CL_BLOCK_CAP_ROW_MAX_WEI
		if (!counted) {
			// Zero and above-1-CNET rows: never counted, never a cut point. Their own classification decides.
			out.push({ withdrawalIndex: row.withdrawalIndex, amountWei: row.amountWei, counted: false, admitted: true })
			continue
		}
		if (total + row.amountWei > capWei) {
			cut = true
			out.push({ withdrawalIndex: row.withdrawalIndex, amountWei: row.amountWei, counted: false, admitted: false })
			continue
		}
		total += row.amountWei
		out.push({ withdrawalIndex: row.withdrawalIndex, amountWei: row.amountWei, counted: true, admitted: true })
	}
	return out
}

/**
 * Admission lookup by withdrawalIndex for one block's rows. A row missing from the map was not part of the block's VDR set and
 * must not be paid. Callers that need a Set of admitted indexes use this.
 */
export function blockCapAdmittedIndexes(rows: readonly BlockCapRow[], capWei: bigint = CL_SOURCE_BLOCK_CAP_WEI): Map<number, boolean> {
	const map = new Map<number, boolean>()
	for (const d of blockCapAdmit(rows, capWei)) map.set(d.withdrawalIndex, d.admitted)
	return map
}
