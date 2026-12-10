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
		[
			'beamio-lockmint-nonce:v1',
			input.workflow,
			input.sourceTxHash.toLowerCase(),
			ethers.getAddress(input.beneficiary),
			input.amount,
			input.extraTag ?? '',
		],
	)
	return BigInt(ethers.keccak256(encoded))
}

export type BroadcastedLockMintDecision =
	| { action: 'manual'; reason: string; blockNumber?: number }
	| { action: 'pending'; reason: string; blockNumber: number }
	| { action: 'confirmed'; txHash: string; blockNumber: number }
	| { action: 'reverted'; reason: string; blockNumber: number }
	| { action: 'retry'; reason: string; blockNumber: number; nonce: bigint }

export interface LockMintReadProvider {
	getBlockNumber(): Promise<number>
	getTransactionReceipt(hash: string): Promise<{ status: number | null } | null>
	getTransaction(hash: string): Promise<unknown | null>
	getTransactionCount(address: string, blockTag: number): Promise<number>
}

/**
 * Reconcile an ambiguous broadcast. All state reads use one confirmed block
 * height; automatic replay is disabled unless explicitly configured.
 */
export async function reconcileBroadcastedLockMint(input: {
	enabled: boolean
	provider: LockMintReadProvider
	transactionHash: string
	transactionNonce: number
	initiator: string
	operationInitiatedAt: (blockTag: number) => Promise<boolean>
	confirmations?: number
}): Promise<BroadcastedLockMintDecision> {
	if (!input.enabled) return { action: 'manual', reason: 'automatic retry is disabled by default' }
	const latest = await input.provider.getBlockNumber()
	const blockNumber = latest - (input.confirmations ?? 12)
	if (blockNumber < 0) return { action: 'manual', reason: 'no confirmed block is available' }
	const receipt = await input.provider.getTransactionReceipt(input.transactionHash)
	if (receipt?.status === 1) {
		return { action: 'confirmed', txHash: input.transactionHash, blockNumber }
	}
	if (receipt?.status === 0) {
		return { action: 'reverted', reason: 'broadcast transaction reverted', blockNumber }
	}
	const [transaction, accountNonce, operationInitiated] = await Promise.all([
		input.provider.getTransaction(input.transactionHash),
		input.provider.getTransactionCount(input.initiator, blockNumber),
		input.operationInitiatedAt(blockNumber),
	])
	if (transaction !== null) return { action: 'pending', reason: 'transaction remains in mempool', blockNumber }
	if (operationInitiated) return { action: 'manual', reason: 'operation is already initiated on chain', blockNumber }
	if (accountNonce <= input.transactionNonce) {
		return { action: 'manual', reason: 'initiator nonce has not advanced beyond the broadcast nonce', blockNumber }
	}
	return {
		action: 'retry',
		reason: 'pinned-block reads agree, transaction is absent, and initiator nonce advanced',
		blockNumber,
		nonce: BigInt(input.transactionNonce),
	}
}

export function automaticLockMintRetryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.BEAMIO_LOCKMINT_AUTOMATIC_RETRY === '1'
}

export function genesisStageRecoveryAction(input: {
	createTxHash?: string | null
	claimTxHash?: string | null
	claimReceiptStatus?: number | null
}): 'start' | 'resume-complete' | 'manual' {
	if (!input.createTxHash && !input.claimTxHash) return 'start'
	if (input.createTxHash && input.claimTxHash && input.claimReceiptStatus === 1) return 'resume-complete'
	return 'manual'
}

export function paymentLedgerClaimHttpStatus(status: 'claimed' | 'processing' | 'broadcasted' | 'succeeded' | 'failed'): number {
	return status === 'succeeded' ? 200 : 409
}

export async function sendAndPersistLockMintBeforeWait<T extends {
	hash: string
	nonce: number
	wait: () => Promise<{ status: number | null } | null>
}>(input: {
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
