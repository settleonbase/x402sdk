/**
 * CL payout classification above resolveIn.
 *
 * Does not change resolveIn return kinds, ledger version, or guardian DB format.
 * `active` is supplied by the caller from a fresh getNodeValidator read.
 */

import { getAddress } from 'ethers'
import { ZERO_ADDRESS, type Resolution } from './clResolution'
import { CONET_VALIDATOR_DEPOSIT_REDEEM } from '../chainAddresses'

/** Mining-pool withdrawNative destination (canonical). */
export const CL_MINING_POOL_ADDRESS = '0x32bE583C8e778FFfC5107BF34820c2B225336201'
/** Project-wallet withdrawNative destination (canonical). Class-based; never hardcode a guardianId. */
export const CL_PROJECT_WALLET_ADDRESS = '0x12621b7b90d2a8b1911eEA9B1755C78D7D213464'
/** 1 CNET in wei. Pool / project-wallet floors use ≥; bound over-cap uses >. */
export const CL_CNET_1E18 = 10n ** 18n

export type ClPayIgnoreReason = 'bound_over_1cnet' | 'pool_exit_floor' | 'project_exit_floor'

export type ClPayLane =
	| { lane: 'bound'; guardianId: bigint; beneficiary: string }
	| { lane: 'project_wallet' }
	| { lane: 'pool' }
	| { lane: 'ignore'; reason: ClPayIgnoreReason }
	| { lane: 'retry'; reason: string }

/** One fresh getNodeValidator(guardianId) answer, read at classification. */
export type ClPayChainRead = {
	/** keccak256 of the pubkey returned by the chain, lowercase 0x-prefixed. */
	pubkeyHash: string
	active: boolean
	/** withdrawalBeneficiary returned by the same read. */
	beneficiary: string
}

export type ClPayClassifyInput = {
	resolution: Resolution
	/** binding.pubkeyHash of the row's validator (lowercase), or null when there is no binding. */
	rowPubkeyHash: string | null
	/** True when rowPubkeyHash is in the pinned 2000-pubkey set. */
	inProjectList: boolean
	/** The chain answer for resolution.guardianId. Used only when resolution is bound. null = the read failed → retry. */
	chain: ClPayChainRead | null
	amountWei: bigint
	/**
	 * Set only when the chain check (guardianChainVerify.ts) confirmed that the validator's pubkey has no guardian
	 * binding at the finalized block AND the local store is still unknown. Only then does validator_pubkey_unknown route to the
	 * project wallet. Absent or false: the row is unconfirmed and retried.
	 */
	unconfirmedUnbound?: boolean
}

function poolOrFloor(amountWei: bigint): ClPayLane {
	if (amountWei >= CL_CNET_1E18) return { lane: 'ignore', reason: 'pool_exit_floor' }
	return { lane: 'pool' }
}

function projectOrFloor(amountWei: bigint): ClPayLane {
	if (amountWei >= CL_CNET_1E18) return { lane: 'ignore', reason: 'project_exit_floor' }
	return { lane: 'project_wallet' }
}

/**
 * Classify one reward row. Call only after the withdrawal address is confirmed to be VDR.
 */
export function classifyClPay(input: ClPayClassifyInput): ClPayLane {
	const { resolution, inProjectList, amountWei } = input

	if (resolution.kind === 'unknown') {
		switch (resolution.reason) {
			case 'chain_read_failed':
			case 'not_prefetched':
				// Direct-path faults (clDirectResolution.ts): retried, never paid. The store gates db_unavailable and db_not_synced are gone.
				return { lane: 'retry', reason: resolution.reason }
			case 'malformed':
				// A corrupt record is retried on both sides, never pooled or paid.
				return { lane: 'retry', reason: 'malformed' }
			case 'stale_reverse_mapping':
				// In list: overwritten by a project address, so pool. Out of list: retry (it may hide a real beneficiary).
				return inProjectList ? poolOrFloor(amountWei) : { lane: 'retry', reason: 'stale_reverse_mapping' }
			case 'binding_conflict':
				// No payable beneficiary → pool, in list or out of list.
				return poolOrFloor(amountWei)
			case 'zero_beneficiary':
				return poolOrFloor(amountWei)
			case 'validator_pubkey_unknown':
				// Replaces the old "unknown → pool" rule: not pooled. Unconfirmed until the chain check confirms no binding;
				// then the project wallet. An unconfirmed row is retried and sits in no lane.
				return input.unconfirmedUnbound === true ? projectOrFloor(amountWei) : { lane: 'retry', reason: 'unconfirmed' }
			default:
				// Every UnknownReason is handled above; a reason outside the union is never paid.
				return { lane: 'retry', reason: 'unclassified' }
		}
	}

	if (resolution.kind === 'validUnbound') {
		return poolOrFloor(amountWei)
	}

	// bound: the DB says the reverse mapping points here. The chain answer taken now decides.
	const chain = input.chain
	if (chain === null) {
		return { lane: 'retry', reason: 'chain_read_failed' }
	}
	if (input.rowPubkeyHash === null || chain.pubkeyHash.toLowerCase() !== input.rowPubkeyHash.toLowerCase()) {
		// The current pubkey of this guardianId is not the row's pubkey: stale. In list → pool; out of list → retry.
		return inProjectList ? poolOrFloor(amountWei) : { lane: 'retry', reason: 'stale_reverse_mapping' }
	}
	if (chain.beneficiary.toLowerCase() === ZERO_ADDRESS) {
		return poolOrFloor(amountWei)
	}
	if (chain.active) {
		if (amountWei > CL_CNET_1E18) return { lane: 'ignore', reason: 'bound_over_1cnet' }
		return { lane: 'bound', guardianId: resolution.guardianId, beneficiary: chain.beneficiary }
	}
	// Current registration, inactive, nonzero beneficiary: in list → project wallet; out of list → pool.
	return inProjectList ? projectOrFloor(amountWei) : poolOrFloor(amountWei)
}

/**
 * Startup check for the pay-queue thresholds (spec: pay-queue thresholds section): resume strictly below pause, and pause within the exception refuse cap.
 * Throws when violated; the reporter turns the throw into a startup refusal.
 */
export function assertPayQueueThresholds(pauseRows: number, resumeRows: number, refuseRows: number): void {
	if (!(resumeRows < pauseRows)) throw new Error('PAY_QUEUE_THRESHOLDS_INVALID: resume must be below pause')
	if (!(pauseRows <= refuseRows)) throw new Error('PAY_QUEUE_THRESHOLDS_INVALID: pause must not exceed the exception refuse cap')
}

/** Normalize and assert a configured address equals a canonical constant (startup pin). */
export function requireCanonicalAddress(label: string, configured: string, canonical: string): string {
	const got = configured.trim()
	let checksummed: string
	try {
		checksummed = getAddress(got)
	} catch {
		throw new Error(`${label}_INVALID`)
	}
	if (checksummed.toLowerCase() !== canonical.toLowerCase()) {
		throw new Error(`${label}_MISMATCH`)
	}
	return checksummed
}

export function projectWalletFromEnvOrCanonical(envRaw: string | undefined): string {
	if (envRaw === undefined || envRaw.trim() === '') return CL_PROJECT_WALLET_ADDRESS
	return requireCanonicalAddress('CL_PROJECT_WALLET', envRaw, CL_PROJECT_WALLET_ADDRESS)
}

/** The VDR proxy of the formal build (chainAddresses). The environment may only confirm it. */
export const CL_VDR_REDEEM_ADDRESS = CONET_VALIDATOR_DEPOSIT_REDEEM

/** Unset or blank → the canonical VDR. Any other value must equal it, case-insensitively, or the start is refused (no value echoed). */
export function vdrRedeemFromEnvOrCanonical(envRaw: string | undefined): string {
	if (envRaw === undefined || envRaw.trim() === '') return CL_VDR_REDEEM_ADDRESS
	return requireCanonicalAddress('CONET_VALIDATOR_DEPOSIT_REDEEM', envRaw, CL_VDR_REDEEM_ADDRESS)
}

export function miningPoolFromEnvOrCanonical(envRaw: string | undefined): string {
	if (envRaw === undefined || envRaw.trim() === '') return CL_MINING_POOL_ADDRESS
	return requireCanonicalAddress('CL_MINING_POOL', envRaw, CL_MINING_POOL_ADDRESS)
}
