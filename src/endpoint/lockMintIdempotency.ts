import { ethers } from 'ethers'

export type LockMintWorkflow = 'genesisNodeSeat' | 'walletDeposit' | 'treasuryBridgeFulfill'

export function deriveLockMintNonce(input: {
	workflow: LockMintWorkflow
	sourceTxHash: string
	beneficiary: string
	amount: bigint
	extraTag?: string
}): bigint {
	if (!/^0x[0-9a-fA-F]{64}$/.test(input.sourceTxHash)) throw new Error('Invalid LockMint sourceTxHash')
	if (!ethers.isAddress(input.beneficiary)) throw new Error('Invalid LockMint beneficiary')
	const encoded = ethers.AbiCoder.defaultAbiCoder().encode(
		['string', 'string', 'bytes32', 'address', 'uint256', 'string'],
		['beamio-lockmint-nonce:v1', input.workflow, input.sourceTxHash.toLowerCase(), ethers.getAddress(input.beneficiary), input.amount, input.extraTag ?? ''],
	)
	return BigInt(ethers.keccak256(encoded))
}

export type LockMintRetryAudit = {
	retryCount: 1
	originalTxHash: string
	originalEoaNonce: number
	newTxHash?: string
	finalizedBlock: number
	primaryRpc: { block: number; nonce: number; operationInitiated: boolean }
	secondaryRpc: { block: number; nonce: number; operationInitiated: boolean }
}

export function lockMintOperationIdMatchesPersisted(previous: string | null | undefined, candidate: string): boolean {
	return Boolean(previous) && previous!.toLowerCase() === candidate.toLowerCase()
}

export function checkLockMintRetryRpcIndependence(input: {
	broadcasted: boolean
	primaryRpc: string
	secondaryRpc: string
}): { action: 'proceed' } | { action: 'manual'; reason: 'configured Base RPCs are not independent' } {
	if (!input.broadcasted) return { action: 'proceed' }
	try {
		if (new URL(input.primaryRpc).href === new URL(input.secondaryRpc).href) {
			return { action: 'manual', reason: 'configured Base RPCs are not independent' }
		}
	} catch {
		return { action: 'manual', reason: 'configured Base RPCs are not independent' }
	}
	return { action: 'proceed' }
}

export type BroadcastedLockMintDecision =
	| { action: 'manual'; reason: string; blockNumber?: number }
	| { action: 'pending'; reason: string; blockNumber?: number }
	| { action: 'confirmed'; txHash: string; blockNumber?: number }
	| { action: 'reverted'; reason: string; blockNumber?: number }
	| { action: 'retry'; reason: string; blockNumber: number; audit: LockMintRetryAudit }

export interface LockMintReadProvider {
	getBlock(tag: 'finalized'): Promise<{ number: number } | null>
	getTransactionReceipt(hash: string): Promise<{ status: number | null } | null>
	getTransaction(hash: string): Promise<unknown | null>
	getTransactionCount(address: string, blockTag: number): Promise<number>
}

/** Receipts and mempool state are classified first. Replay authorization uses independent finalized Base RPC reads. */
export async function reconcileBroadcastedLockMint(input: {
	enabled: boolean
	primaryProvider: LockMintReadProvider
	secondaryProvider: LockMintReadProvider
	transactionHash: string
	transactionNonce: number
	priorRetryCount: number
	initiator: string
	primaryOperationInitiatedAt: (blockTag: number) => Promise<boolean>
	secondaryOperationInitiatedAt: (blockTag: number) => Promise<boolean>
}): Promise<BroadcastedLockMintDecision> {
	let receipt: { status: number | null } | null
	let transaction: unknown | null
	try {
		receipt = await input.primaryProvider.getTransactionReceipt(input.transactionHash)
		if (receipt?.status === 1) return { action: 'confirmed', txHash: input.transactionHash }
		if (receipt?.status === 0) return { action: 'reverted', reason: 'broadcast transaction reverted' }
		transaction = await input.primaryProvider.getTransaction(input.transactionHash)
	} catch {
		return { action: 'manual', reason: 'receipt or mempool read failed' }
	}
	if (transaction !== null) return { action: 'pending', reason: 'transaction remains in mempool' }
	if (!input.enabled) return { action: 'manual', reason: 'automatic retry is explicitly disabled' }
	if (input.priorRetryCount >= 1) return { action: 'manual', reason: 'automatic retry limit already used' }
	try {
		const [primaryBlock, secondaryBlock] = await Promise.all([
			input.primaryProvider.getBlock('finalized'), input.secondaryProvider.getBlock('finalized'),
		])
		if (!primaryBlock || !secondaryBlock || !Number.isSafeInteger(primaryBlock.number) || !Number.isSafeInteger(secondaryBlock.number)) {
			return { action: 'manual', reason: 'finalized block read unavailable' }
		}
		if (primaryBlock.number !== secondaryBlock.number) return { action: 'manual', reason: 'finalized block numbers differ' }
		const blockNumber = primaryBlock.number
		const [[primaryNonce, primaryOperation], [secondaryNonce, secondaryOperation]] = await Promise.all([
			Promise.all([input.primaryProvider.getTransactionCount(input.initiator, blockNumber), input.primaryOperationInitiatedAt(blockNumber)]),
			Promise.all([input.secondaryProvider.getTransactionCount(input.initiator, blockNumber), input.secondaryOperationInitiatedAt(blockNumber)]),
		])
		if (!Number.isSafeInteger(primaryNonce) || !Number.isSafeInteger(secondaryNonce) || typeof primaryOperation !== 'boolean' || typeof secondaryOperation !== 'boolean') {
			return { action: 'manual', reason: 'finalized RPC state response failed validation', blockNumber }
		}
		const audit: LockMintRetryAudit = {
			retryCount: 1, originalTxHash: input.transactionHash, originalEoaNonce: input.transactionNonce,
			finalizedBlock: blockNumber,
			primaryRpc: { block: primaryBlock.number, nonce: primaryNonce, operationInitiated: primaryOperation },
			secondaryRpc: { block: secondaryBlock.number, nonce: secondaryNonce, operationInitiated: secondaryOperation },
		}
		if (primaryNonce !== secondaryNonce || primaryOperation !== secondaryOperation) return { action: 'manual', reason: 'finalized RPC state reads disagree', blockNumber }
		if (primaryOperation) return { action: 'manual', reason: 'operation is already initiated on chain', blockNumber }
		if (primaryNonce <= input.transactionNonce) return { action: 'manual', reason: 'initiator nonce has not advanced beyond broadcast nonce', blockNumber }
		return { action: 'retry', reason: 'independent finalized RPC state agrees; transaction absent and EOA nonce advanced', blockNumber, audit }
	} catch {
		return { action: 'manual', reason: 'finalized RPC reconciliation read failed' }
	}
}

export function automaticLockMintRetryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.BEAMIO_LOCKMINT_AUTOMATIC_RETRY !== '0'
}

export function genesisStageRecoveryAction(input: { createTxHash?: string | null; claimTxHash?: string | null; claimReceiptStatus?: number | null }): 'start' | 'resume-complete' | 'manual' {
	if (!input.createTxHash && !input.claimTxHash) return 'start'
	if (input.createTxHash && input.claimTxHash && input.claimReceiptStatus === 1) return 'resume-complete'
	return 'manual'
}

export function paymentLedgerClaimHttpStatus(status: 'claimed' | 'processing' | 'broadcasted' | 'succeeded' | 'failed'): number {
	return status === 'succeeded' ? 200 : 409
}

export async function sendAndPersistLockMintBeforeWait<T extends { hash: string; nonce: number; wait: () => Promise<{ status: number | null } | null> }>(input: {
	send: () => Promise<T>
	persist: (transaction: T) => Promise<void>
	onBroadcast?: () => void
}): Promise<{ transaction: T; receipt: { status: number | null } | null }> {
	const transaction = await input.send()
	input.onBroadcast?.()
	await input.persist(transaction)
	const receipt = await transaction.wait()
	return { transaction, receipt }
}
