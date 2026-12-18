/**
 * Deterministic per-block batch planner for the unified CL catch-up and follow lines.
 *
 * Pure planning: one source block becomes an ordered list of payment batches. Settlement batches come first, then withdrawal
 * batches (the pool line before the project-wallet line). Each line is ordered by withdrawalIndex ascending. The same block with
 * the same reads passed in gives the same plan batch by batch, including every business key, so a restart that rereads the block
 * rebuilds the same batches. Nothing here reads a file, an environment variable or the chain, and no module-level state is kept.
 * Every read is passed in by the caller.
 */
import { ethers } from 'ethers'
import { blockCapAdmit } from './clBlockCap'
import { withdrawalEventKeyFor } from './clRewardBill'
import { buildClJobPayment, type ClJobPayment } from './vdrPayoutSigner'
import { withdrawBusinessKey, type WithdrawBatchRow } from './clWithdrawBatch'

/** One withdrawal as carried by the block. amount is gwei. */
export type BlockWithdrawalInput = {
	index: number | string
	validatorIndex: number | string
	address: string
	amount: number | string | bigint
}

export type BlockBatchInput = { number: number; withdrawals: readonly BlockWithdrawalInput[] }

export type BlockRow = {
	blockNumber: number
	withdrawalIndex: number
	validatorIndex: number
	amountWei: bigint
	eventKey: string
}

export type RowJudgement =
	| { kind: 'settlement'; guardianId: bigint }
	| { kind: 'withdraw'; lane: 'pool' | 'project_wallet' }
	| { kind: 'ignore'; reason: string }
	| { kind: 'retry'; reason: string }

export type BlockBatch =
	| { lane: 'settlement'; blockNumber: number; payment: ClJobPayment; eventKeys: readonly string[] }
	| { lane: 'withdraw'; blockNumber: number; pay: 'pool' | 'project_wallet'; key: string; rows: readonly WithdrawBatchRow[] }

export type BlockBatchCounts = {
	rows: number
	capIgnored: number
	ignored: number
	excluded: number
	zeroBeneficiary: number
	settlementRows: number
	withdrawRows: number
}

export type BlockBatchPlan = { batches: BlockBatch[]; counts: BlockBatchCounts }

export type BlockBatchDeps = {
	/** VDR contract address: withdrawals paid to it are the reward rows; also the `to` of every settlement payment. */
	vdr: string
	keyArray: string
	chainId: number
	poolAddress: string
	projectWalletAddress: string
	/** One judgement per row, same order. Reads are the caller's. */
	judge: (rows: readonly BlockRow[], signal?: AbortSignal) => Promise<readonly RowJudgement[]>
	/** One beneficiary address per guardian id, same order. The zero address means the row is not paid. */
	beneficiaries: (guardianIds: readonly bigint[], blockNumber: number, signal?: AbortSignal) => Promise<readonly string[]>
	/** True for a row that must not be paid by either lane. */
	excluded: (eventKey: string) => boolean
	settleMaxRows?: number
	withdrawMaxRows?: number
}

export const BLOCK_BATCH_DEFAULTS = { settleMaxRows: 29, withdrawMaxRows: 50 } as const

const GWEI_TO_WEI = 1_000_000_000n
const SETTLE_ROWS_MAX = 29
const WITHDRAW_ROWS_MAX = 50

function usableIndex(v: unknown): number | null {
	const n = Number(v)
	return Number.isSafeInteger(n) && n >= 0 ? n : null
}

function amountWeiOf(amount: BlockWithdrawalInput['amount']): bigint {
	return BigInt(typeof amount === 'bigint' ? amount : String(amount)) * GWEI_TO_WEI
}

function isIntInRange(value: number, min: number, max: number): boolean {
	return Number.isSafeInteger(value) && value >= min && value <= max
}

export async function planBlockBatches(
	block: BlockBatchInput,
	deps: BlockBatchDeps,
	signal?: AbortSignal
): Promise<BlockBatchPlan> {
	const settleMaxRows = deps.settleMaxRows ?? BLOCK_BATCH_DEFAULTS.settleMaxRows
	const withdrawMaxRows = deps.withdrawMaxRows ?? BLOCK_BATCH_DEFAULTS.withdrawMaxRows
	if (!isIntInRange(settleMaxRows, 1, SETTLE_ROWS_MAX) || !isIntInRange(withdrawMaxRows, 1, WITHDRAW_ROWS_MAX)) {
		throw new Error(`CL_BLOCK_BATCH_LIMIT: settleMaxRows must be 1..${SETTLE_ROWS_MAX}, withdrawMaxRows must be 1..${WITHDRAW_ROWS_MAX}`)
	}
	const blockNumber = block.number
	const vdr = deps.vdr.toLowerCase()
	const counts: BlockBatchCounts = {
		rows: 0,
		capIgnored: 0,
		ignored: 0,
		excluded: 0,
		zeroBeneficiary: 0,
		settlementRows: 0,
		withdrawRows: 0,
	}

	// 1. Take the block's VDR withdrawals. The filter matches blockCapRowsOf in validatorClRewardPayoutReporter.ts.
	const taken: { withdrawalIndex: number; validatorIndex: number; amountWei: bigint }[] = []
	for (const w of block.withdrawals) {
		if (String(w.address).toLowerCase() !== vdr) continue
		const amountWei = amountWeiOf(w.amount)
		if (amountWei === 0n) continue
		const withdrawalIndex = usableIndex(w.index)
		if (withdrawalIndex === null) {
			throw new Error(`CL_BLOCK_ROW_INVALID: block=${blockNumber} withdrawal index is not usable`)
		}
		const validatorIndex = usableIndex(w.validatorIndex)
		if (validatorIndex === null) throw new Error(`CL_BLOCK_ROW_INVALID: block=${blockNumber} withdrawalIndex=${withdrawalIndex}`)
		if (amountWei < 0n) throw new Error(`CL_BLOCK_ROW_INVALID: block=${blockNumber} withdrawalIndex=${withdrawalIndex} negative amount`)
		taken.push({ withdrawalIndex, validatorIndex, amountWei })
	}
	counts.rows = taken.length

	// 2. Per-block 4 CNET admission (clBlockCap). A row it refuses is not paid.
	const decisions = blockCapAdmit(taken.map((r) => ({ withdrawalIndex: r.withdrawalIndex, amountWei: r.amountWei })))
	const admittedIndexes = new Set(decisions.filter((d) => d.admitted).map((d) => d.withdrawalIndex))
	counts.capIgnored = decisions.length - admittedIndexes.size
	const admitted = taken
		.filter((r) => admittedIndexes.has(r.withdrawalIndex))
		.sort((a, b) => a.withdrawalIndex - b.withdrawalIndex)

	// 3. Judge the admitted rows in one call. A retry anywhere in the block throws before any batch is built.
	const rows: BlockRow[] = admitted.map((r) => ({
		blockNumber,
		withdrawalIndex: r.withdrawalIndex,
		validatorIndex: r.validatorIndex,
		amountWei: r.amountWei,
		eventKey: withdrawalEventKeyFor(blockNumber, r.withdrawalIndex).toLowerCase(),
	}))
	const judgements = rows.length > 0 ? await deps.judge(rows, signal) : []
	if (judgements.length !== rows.length) {
		throw new Error(`CL_BLOCK_JUDGE_SHAPE: block=${blockNumber} rows=${rows.length} judgements=${judgements.length}`)
	}
	const firstRetry = judgements.find((j): j is Extract<RowJudgement, { kind: 'retry' }> => j.kind === 'retry')
	if (firstRetry) throw new Error(`CL_BLOCK_RETRY: ${firstRetry.reason} block=${blockNumber}`)

	// 4. Ignored rows are counted. Excluded rows are checked after judgement and before any beneficiary read.
	const paying: { row: BlockRow; judgement: RowJudgement }[] = []
	rows.forEach((row, i) => {
		const judgement = judgements[i]!
		if (judgement.kind === 'ignore') {
			counts.ignored++
			return
		}
		if (deps.excluded(row.eventKey)) {
			counts.excluded++
			return
		}
		paying.push({ row, judgement })
	})

	const batches: BlockBatch[] = []

	// 5. Settlement rows: one beneficiary read per block, zero beneficiaries dropped, then batches of settleMaxRows.
	const settle: { row: BlockRow; guardianId: bigint }[] = []
	const withdraw: { row: BlockRow; lane: 'pool' | 'project_wallet' }[] = []
	for (const p of paying) {
		if (p.judgement.kind === 'settlement') settle.push({ row: p.row, guardianId: p.judgement.guardianId })
		else if (p.judgement.kind === 'withdraw') withdraw.push({ row: p.row, lane: p.judgement.lane })
	}

	if (settle.length > 0) {
		const guardianIds = settle.map((s) => s.guardianId)
		const beneficiaries = await deps.beneficiaries(guardianIds, blockNumber, signal)
		if (beneficiaries.length !== guardianIds.length) {
			throw new Error(`CL_BLOCK_BENEFICIARY_SHAPE: block=${blockNumber} rows=${guardianIds.length} beneficiaries=${beneficiaries.length}`)
		}
		const live: { row: BlockRow; guardianId: bigint; beneficiary: string }[] = []
		settle.forEach((s, i) => {
			const beneficiary = beneficiaries[i]!
			if (beneficiary.toLowerCase() === ethers.ZeroAddress) {
				counts.zeroBeneficiary++
				return
			}
			live.push({ row: s.row, guardianId: s.guardianId, beneficiary })
		})
		counts.settlementRows = live.length
		for (let start = 0; start < live.length; start += settleMaxRows) {
			const slice = live.slice(start, start + settleMaxRows)
			const payment = buildClJobPayment({
				keyArray: deps.keyArray,
				to: deps.vdr,
				guardianIds: slice.map((s) => s.guardianId),
				amounts: slice.map((s) => s.row.amountWei),
				eventKeys: slice.map((s) => s.row.eventKey),
				clSourceRows: slice.map((s) => ({
					blockNumber,
					withdrawalIndex: s.row.withdrawalIndex,
					beneficiary: s.beneficiary,
				})),
			})
			batches.push({ lane: 'settlement', blockNumber, payment, eventKeys: slice.map((s) => s.row.eventKey) })
		}
	}

	// 6. Withdrawal rows: the pool line first, then the project-wallet line, each in ascending withdrawalIndex order.
	const pool = withdraw.filter((w) => w.lane === 'pool')
	const projectWallet = withdraw.filter((w) => w.lane === 'project_wallet')
	counts.withdrawRows = pool.length + projectWallet.length
	const lanes: { pay: 'pool' | 'project_wallet'; list: typeof withdraw; to: string }[] = [
		{ pay: 'pool', list: pool, to: deps.poolAddress },
		{ pay: 'project_wallet', list: projectWallet, to: deps.projectWalletAddress },
	]
	for (const lane of lanes) {
		for (let start = 0; start < lane.list.length; start += withdrawMaxRows) {
			const slice = lane.list.slice(start, start + withdrawMaxRows)
			const batchRows: WithdrawBatchRow[] = slice.map((w) => ({
				block: blockNumber,
				idx: w.row.withdrawalIndex,
				to: lane.to,
				amountWei: w.row.amountWei,
			}))
			batches.push({
				lane: 'withdraw',
				blockNumber,
				pay: lane.pay,
				key: withdrawBusinessKey(deps.chainId, deps.vdr, batchRows),
				rows: batchRows,
			})
		}
	}

	// 7. Settlement batches were pushed first, withdrawal batches after: that is the fixed batch order.
	return { batches, counts }
}
