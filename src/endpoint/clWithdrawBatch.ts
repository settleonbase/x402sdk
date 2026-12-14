/**
 * The pure parts of the withdrawNativeBatch payment.
 *
 * One batch is one VDR.withdrawNativeBatch(address[] recipients, uint256[] amounts) call. One element is one row, in ascending
 * (block, withdrawalIndex) order, and the recipients may be mixed (mining pool and project wallet in one array). Nothing here
 * opens a socket or reads a chain: callers pass the rows and the block admissions they read.
 *
 * - N is the smallest of the daemon's withdrawBatchRows, the signer's withdrawMaxItems, the signer intake ceiling (50) and the gas
 *   bound. An unknown signer limit is 0: nothing is assembled (fail closed).
 * - The business key is byte-for-byte the signer's clWithdrawKey (wallet-signer clWithdrawAdmission.ts @ 0740ffd):
 *   the prefix vdr-withdraw: plus keccak256(abi.encode(chainId, vdr, selector, rows)). It is checked by a cross-repository test.
 * - The per-block 4 CNET cap is the one in clBlockCap.ts: blockCapAdmit decides admission, and the batch check reuses it.
 * - A batch the signer returned is offered again under a fresh key (dropRowsUntilFreshKey), and its rows sit out of the next batch once
 *   (selectBatchCandidates).
 */
import { ethers } from 'ethers'
import { blockCapAdmit, CL_BLOCK_CAP_REASON, type BlockCapRow } from './clBlockCap'
import { CL_SOURCE_BLOCK_CAP_WEI } from './clLimits'

/** Chain of the VDR (CONET L1). The signer's VDR_CHAIN_ID. */
export const CL_WITHDRAW_CHAIN_ID = 224422

/** The daemon's default for withdrawBatchRows. */
export const CL_WITHDRAW_ROWS_DEFAULT = 50
/** The signer's intake ceiling (wallet-signer CL_WITHDRAW_MAX_ITEMS @ 0740ffd). A batch never exceeds it. */
export const CL_WITHDRAW_INTAKE_MAX_ROWS = 50
/** Gas ceiling of one batch (policy maxGas). */
export const CL_WITHDRAW_MAX_GAS = 1_000_000n
/**
 * Gas model used to bound N. ASSUMED values (base about 35k, about 12–13k per element, two cold recipients). They are
 * replaced by the measured values in the preflight, before any production batch.
 */
export const CL_WITHDRAW_GAS_BASE = 35_000n
export const CL_WITHDRAW_GAS_PER_ROW = 13_000n
export const CL_WITHDRAW_GAS_COLD_ALLOWANCE = 5_200n

/** The VDR batch entry point. Its selector is the one the signer checks against. */
export const WITHDRAW_BATCH_IFACE = new ethers.Interface(['function withdrawNativeBatch(address[] recipients,uint256[] amounts)'])
export const CL_WITHDRAW_BATCH_SELECTOR: string = WITHDRAW_BATCH_IFACE.getFunction('withdrawNativeBatch')!.selector.toLowerCase()

/** One element of a batch: the source row (block, withdrawalIndex), its recipient and its amount in wei. */
export type WithdrawBatchRow = { block: number; idx: number; to: string; amountWei: bigint }

/** The gas bound on the number of elements: how many rows fit under maxGas with the assumed gas model. */
export function withdrawGasRowBound(maxGas: bigint = CL_WITHDRAW_MAX_GAS): number {
	const room = maxGas - CL_WITHDRAW_GAS_BASE - CL_WITHDRAW_GAS_COLD_ALLOWANCE
	if (room < CL_WITHDRAW_GAS_PER_ROW) return 0
	return Number(room / CL_WITHDRAW_GAS_PER_ROW)
}

/**
 * N = min(configRows, signerMaxItems, intake ceiling, gas bound). A missing or malformed signer limit (null) gives 0: nothing is
 * assembled until the signer has answered its withdrawMaxItems.
 */
export function withdrawRowLimit(input: { configRows: number; signerMaxItems: number | null; maxGas?: bigint }): number {
	const configRows = input.configRows
	const signerMaxItems = input.signerMaxItems
	if (!Number.isSafeInteger(configRows) || configRows < 1) return 0
	if (signerMaxItems === null || !Number.isSafeInteger(signerMaxItems) || signerMaxItems < 1) return 0
	return Math.min(configRows, signerMaxItems, CL_WITHDRAW_INTAKE_MAX_ROWS, withdrawGasRowBound(input.maxGas ?? CL_WITHDRAW_MAX_GAS))
}

/** Order of two rows by (block, withdrawalIndex). */
export function compareWithdrawRows(a: { block: number; idx: number }, b: { block: number; idx: number }): number {
	return a.block !== b.block ? a.block - b.block : a.idx - b.idx
}

/** Throws unless the rows are strictly ascending by (block, idx): no duplicate, no reordering. */
export function assertStrictlyAscendingRows(rows: readonly { block: number; idx: number }[]): void {
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i]!
		if (!Number.isSafeInteger(row.block) || row.block < 0 || !Number.isSafeInteger(row.idx) || row.idx < 0) {
			throw new Error('WITHDRAW_ROW_INDEX_INVALID')
		}
		if (i > 0 && compareWithdrawRows(rows[i - 1]!, row) >= 0) throw new Error('WITHDRAW_ROWS_NOT_STRICTLY_ASCENDING')
	}
}

/**
 * The business key of one batch. The signer computes the same value from the same rows (clWithdrawKey), so a restart, a different wallet
 * or a different daemon instance gives the same key for the same rows.
 */
export function withdrawBusinessKey(chainId: number, vdr: string, rows: readonly WithdrawBatchRow[]): string {
	assertStrictlyAscendingRows(rows)
	const encoded = ethers.AbiCoder.defaultAbiCoder().encode(
		['uint256', 'address', 'bytes4', 'tuple(uint256,uint256,address,uint256)[]'],
		[chainId, ethers.getAddress(vdr), CL_WITHDRAW_BATCH_SELECTOR, rows.map((row) => [row.block, row.idx, ethers.getAddress(row.to), row.amountWei])],
	)
	return 'vdr-withdraw:' + ethers.keccak256(encoded)
}

/** Calldata of the batch: recipients[i] and amounts[i] are row i. */
export function encodeWithdrawNativeBatch(rows: readonly WithdrawBatchRow[]): string {
	assertStrictlyAscendingRows(rows)
	if (rows.length < 1) throw new Error('WITHDRAW_BATCH_EMPTY')
	return WITHDRAW_BATCH_IFACE.encodeFunctionData('withdrawNativeBatch', [
		rows.map((row) => ethers.getAddress(row.to)),
		rows.map((row) => row.amountWei),
	])
}

/** Admission of one block, as blockCapAdmittedIndexes returns it: withdrawalIndex -> admitted. null means the block is unreadable. */
export type BlockAdmissionMap = ReadonlyMap<number, boolean> | null

/** A candidate row and whether its source withdrawal is still the one that was queued. */
export type WithdrawCandidate = WithdrawBatchRow & { sourceSame: boolean }

export type WithdrawPlan = {
	/** The batch, in ascending order. Empty when the batch check refused it. */
	rows: WithdrawBatchRow[]
	/** Rows the block cap refuses (reason block_cap). They are ignored and never sent. */
	blockCap: WithdrawBatchRow[]
	/** Rows waiting for a readable source (unreadable block, missing admission, or a changed source withdrawal). */
	retry: WithdrawBatchRow[]
	/** Rows whose recipient is the zero address. They are never offered and never retried; the lane keeps them and an alert is raised once per row. */
	invalid: WithdrawBatchRow[]
	/** Set when a block's rows in the batch fail the block-cap check. That is a defect: nothing is sent and an ALERT is raised. */
	violation: { block: number; reason: string } | null
}

/**
 * The batch's rows of each block must pass blockCapAdmit on their own. A subset of an admitted prefix is admitted in full, so any refusal
 * here means the sum of the batch's counted rows in that block exceeds the cap.
 */
export function batchBlockCapViolation(rows: readonly WithdrawBatchRow[], capWei: bigint = CL_SOURCE_BLOCK_CAP_WEI): { block: number; reason: string } | null {
	const byBlock = new Map<number, BlockCapRow[]>()
	for (const row of rows) {
		const list = byBlock.get(row.block) ?? []
		list.push({ withdrawalIndex: row.idx, amountWei: row.amountWei })
		byBlock.set(row.block, list)
	}
	for (const [block, list] of byBlock) {
		if (blockCapAdmit(list, capWei).some((decision) => !decision.admitted)) {
			return { block, reason: CL_BLOCK_CAP_REASON + '_batch_sum_exceeds_cap' }
		}
	}
	return null
}

/**
 * Assembles one batch from the candidates. Candidates are taken in (block, idx) order and the scan stops once N rows are taken, so a
 * candidate beyond the cut is not touched. A row the block does not admit is block_cap, not a batch row. A changed or unreadable
 * source waits for retry. A row whose recipient is the zero address goes to invalid and is not counted in the batch. The batch's rows of each block
 * are then re-checked (batchBlockCapViolation); a failure refuses the whole batch.
 */
export function planWithdrawBatch(
	candidates: readonly WithdrawCandidate[],
	limit: number,
	admissionByBlock: ReadonlyMap<number, BlockAdmissionMap>,
	capWei: bigint = CL_SOURCE_BLOCK_CAP_WEI
): WithdrawPlan {
	const sorted = [...candidates].sort(compareWithdrawRows)
	assertStrictlyAscendingRows(sorted)
	const plan: WithdrawPlan = { rows: [], blockCap: [], retry: [], invalid: [], violation: null }
	if (limit < 1) return plan
	for (const candidate of sorted) {
		if (plan.rows.length >= limit) break
		const row: WithdrawBatchRow = { block: candidate.block, idx: candidate.idx, to: candidate.to, amountWei: candidate.amountWei }
		if (row.to.toLowerCase() === ethers.ZeroAddress) {
			plan.invalid.push(row)
			continue
		}
		const admission = admissionByBlock.get(candidate.block)
		if (admission === undefined || admission === null) {
			plan.retry.push(row)
			continue
		}
		const admitted = admission.get(candidate.idx)
		if (admitted === false) {
			plan.blockCap.push(row)
			continue
		}
		if (admitted !== true || !candidate.sourceSame) {
			plan.retry.push(row)
			continue
		}
		plan.rows.push(row)
	}
	const violation = batchBlockCapViolation(plan.rows, capWei)
	if (violation) return { rows: [], blockCap: plan.blockCap, retry: plan.retry, invalid: plan.invalid, violation }
	return plan
}

/**
 * The batch's rows with a fresh business key. A batch the signer returned keeps its rows, so offering them again unchanged would collide with
 * the record that is already there. The last row is dropped until the key is free, whatever state that record is in. Returns null when no
 * prefix, not even one row, has a free key.
 */
export function dropRowsUntilFreshKey(
	rows: readonly WithdrawBatchRow[],
	chainId: number,
	vdr: string,
	keyExists: (key: string) => boolean
): { rows: WithdrawBatchRow[]; key: string; dropped: number } | null {
	let kept = [...rows]
	let dropped = 0
	while (kept.length > 0) {
		const key = withdrawBusinessKey(chainId, vdr, kept)
		if (!keyExists(key)) return { rows: kept, key, dropped }
		kept = kept.slice(0, -1)
		dropped += 1
	}
	return null
}

/**
 * The candidates a batch may take after the skip set. The rows of a returned batch sit out of the next batch once, and only when other rows
 * wait with them. When every candidate is skipped, or none is, nothing is skipped. The caller removes the skipped keys from the set only after
 * the batch's intent is durable. A skipped key that is not a candidate stays in the set.
 */
export function selectBatchCandidates<T>(
	candidates: readonly T[],
	skip: ReadonlySet<string>,
	keyOf: (candidate: T) => string
): { candidates: T[]; skipped: string[] } {
	const held = candidates.filter((candidate) => skip.has(keyOf(candidate)))
	const rest = candidates.filter((candidate) => !skip.has(keyOf(candidate)))
	if (held.length === 0 || rest.length === 0) return { candidates: [...candidates], skipped: [] }
	return { candidates: rest, skipped: [...new Set(held.map(keyOf))] }
}

/** RPC ids and transport authentication change on each call. The business params must not. */
export function withdrawRequest(record: { key: string; rows: readonly WithdrawBatchRow[] }, keyArray: string, vdr: string) {
	if (!keyArray.trim()) throw new Error('WITHDRAW_KEY_ARRAY_UNKNOWN')
	const params = {
		admissionVersion: 'cl-withdraw-v1',
		keyArray,
		chainId: CL_WITHDRAW_CHAIN_ID,
		to: ethers.getAddress(vdr),
		data: encodeWithdrawNativeBatch(record.rows),
		value: '0',
		idempotencyKey: record.key,
		clWithdrawRows: record.rows.map((row) => ({
			blockNumber: row.block,
			withdrawalIndex: row.idx,
			to: ethers.getAddress(row.to),
			amountWei: row.amountWei.toString(),
		})),
	}
	const fingerprint = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
		['string', 'address', 'bytes'], [params.keyArray, params.to, params.data.toLowerCase()],
	))
	return { params, fingerprint }
}
