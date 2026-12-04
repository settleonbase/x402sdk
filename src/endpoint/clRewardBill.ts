import { ethers } from 'ethers'

/**
 * Pure bill reading for the unified CL payout protocol (steps 1-3 of the bill read).
 *
 * No I/O, no state, no chain reads. The rules mirror collectPayoutEntriesForBlock() in validatorClRewardPayoutReporter.ts:
 * only withdrawals whose address equals the registered VDR proxy are considered, indexes must be usable
 * safe integers, amounts are gwei and are converted to wei, and a zero amount is excluded.
 * Anything that cannot be read with certainty sets `undecided`, and the caller must not advance past the block.
 */

export const GWEI_TO_WEI = 1_000_000_000n

export interface BillWithdrawal {
	address?: string
	index?: string | number
	validatorIndex?: string | number
	amount?: string | number
}

export interface BillRow {
	eventKey: string
	blockNumber: number
	withdrawalIndex: number
	validatorIndex: number
	amountWei: bigint
}

export interface BillExcluded {
	eventKey: string
	reason: 'zero_amount'
}

export interface BillParse {
	/** Number of withdrawal lines read from the block, up to the stop point. */
	total: number
	/** Withdrawals to the registered proxy with a positive amount. */
	proxyRows: BillRow[]
	/** Withdrawals to the registered proxy with a zero amount. */
	excluded: BillExcluded[]
	/** Withdrawals to other addresses, skipped. */
	nonProxy: number
	/** Block-level unknown reason. Non-null means the caller must not advance past this block. */
	undecided: string | null
}

/** keccak256(abi.encode(uint256 blockNumber, uint256 withdrawalIndex)), lowercase hex. */
export function withdrawalEventKeyFor(blockNumber: number, withdrawalIndex: number): string {
	return ethers.keccak256(
		ethers.AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [BigInt(blockNumber), BigInt(withdrawalIndex)])
	).toLowerCase()
}

/** Withdrawal amounts are gwei. Converts to wei with an exact integer multiply. Throws on malformed input. */
export function gweiToWei(amount: string | number | bigint): bigint {
	return BigInt(amount) * GWEI_TO_WEI
}

function usableIndex(v: unknown): number | null {
	const n = Number(v)
	return Number.isSafeInteger(n) && n >= 0 ? n : null
}

export function parseBillForProxy(
	block: { withdrawals?: unknown } | null,
	blockNumber: number,
	proxyAddress: string,
): BillParse {
	const out: BillParse = { total: 0, proxyRows: [], excluded: [], nonProxy: 0, undecided: null }
	if (!block || !Array.isArray(block.withdrawals)) {
		out.undecided = 'block_unreadable'
		return out
	}
	const proxyLower = proxyAddress.toLowerCase()
	const seen = new Set<string>()
	for (const raw of block.withdrawals as BillWithdrawal[]) {
		out.total++
		if (String(raw?.address ?? '').toLowerCase() !== proxyLower) {
			out.nonProxy++
			continue
		}
		const validatorIndex = usableIndex(raw.validatorIndex)
		const withdrawalIndex = usableIndex(raw.index)
		if (validatorIndex === null || withdrawalIndex === null) {
			out.undecided = 'withdrawal_without_usable_indexes'
			return out
		}
		const eventKey = withdrawalEventKeyFor(blockNumber, withdrawalIndex)
		if (seen.has(eventKey)) {
			out.undecided = 'duplicate_withdrawal_index'
			return out
		}
		seen.add(eventKey)
		let amountWei: bigint
		try {
			amountWei = gweiToWei(String(raw.amount ?? '0'))
		} catch {
			out.undecided = 'malformed_withdrawal'
			return out
		}
		if (amountWei < 0n) {
			out.undecided = 'malformed_withdrawal'
			return out
		}
		if (amountWei === 0n) {
			out.excluded.push({ eventKey, reason: 'zero_amount' })
			continue
		}
		out.proxyRows.push({ eventKey, blockNumber, withdrawalIndex, validatorIndex, amountWei })
	}
	return out
}
