import assert from 'node:assert/strict'
import test from 'node:test'
import { ethers } from 'ethers'
import {
	automaticLockMintRetryEnabled, checkLockMintRetryRpcIndependence, deriveLockMintNonce, genesisStageRecoveryAction, paymentLedgerClaimHttpStatus,
	reconcileBroadcastedLockMint, sendAndPersistLockMintBeforeWait, lockMintOperationIdMatchesPersisted, type LockMintReadProvider,
} from './lockMintIdempotency.ts'

const txHash = `0x${'ab'.repeat(32)}`
const sourceTxHash = `0x${'cd'.repeat(32)}`
const beneficiary = '0x0000000000000000000000000000000000000001'
function provider(overrides: Partial<LockMintReadProvider> = {}): LockMintReadProvider {
	return { getBlock: async () => ({ number: 100 }), getTransactionReceipt: async () => null, getTransaction: async () => null, getTransactionCount: async () => 43, ...overrides }
}
function reconcile(overrides: Partial<Parameters<typeof reconcileBroadcastedLockMint>[0]> = {}) {
	return reconcileBroadcastedLockMint({
		enabled: true, primaryProvider: provider(), secondaryProvider: provider(), transactionHash: txHash,
		transactionNonce: 42, priorRetryCount: 0, initiator: beneficiary,
		primaryOperationInitiatedAt: async () => false, secondaryOperationInitiatedAt: async () => false, ...overrides,
	})
}

test('deterministic business nonce remains stable and differs from an EOA transaction nonce', () => {
	const nonce = deriveLockMintNonce({ workflow: 'walletDeposit', sourceTxHash, beneficiary, amount: 5_000_000n })
	assert.equal(nonce, deriveLockMintNonce({ workflow: 'walletDeposit', sourceTxHash: sourceTxHash.toUpperCase().replace('0X', '0x'), beneficiary, amount: 5_000_000n }))
	assert.notEqual(nonce, deriveLockMintNonce({ workflow: 'treasuryBridgeFulfill', sourceTxHash, beneficiary, amount: 5_000_000n }))
	assert.notEqual(nonce, 42n)
})

test('automatic replay keeps the persisted operationId exactly stable', () => {
	const businessNonce = deriveLockMintNonce({ workflow: 'walletDeposit', sourceTxHash, beneficiary, amount: 5_000_000n })
	const coder = ethers.AbiCoder.defaultAbiCoder()
	const beneficiaryHash = ethers.keccak256(coder.encode(['address[]', 'uint256[]'], [[beneficiary], [5_000_000n]]))
	const operationIdForNonce = (nonce: bigint) => ethers.keccak256(coder.encode(
		['uint256', 'uint256', 'address', 'address', 'address', 'bytes32', 'uint8', 'uint256', 'uint256', 'bytes32', 'uint256', 'address'],
		[8453n, 1n, beneficiary, beneficiary, beneficiary, beneficiaryHash, 1, 5_000_000n, 0n, sourceTxHash, nonce, ethers.ZeroAddress],
	))
	const originalOperationId = operationIdForNonce(businessNonce)
	const replayOperationId = operationIdForNonce(deriveLockMintNonce({ workflow: 'walletDeposit', sourceTxHash, beneficiary, amount: 5_000_000n }))
	assert.equal(lockMintOperationIdMatchesPersisted(originalOperationId, replayOperationId), true)
	assert.equal(lockMintOperationIdMatchesPersisted(originalOperationId, operationIdForNonce(42n)), false)
	assert.notEqual(businessNonce, 42n) // contract calldata carries businessNonce; EOA nonce is only for replay safety checks
})

for (const workflow of ['genesisNodeSeat', 'walletDeposit', 'treasuryBridgeFulfill'] as const) {
	test(`${workflow}: broadcast metadata is persisted before receipt wait`, async () => {
		const order: string[] = []
		await assert.rejects(() => sendAndPersistLockMintBeforeWait({
			send: async () => ({ hash: txHash, nonce: 42, wait: async () => { order.push('wait'); throw new Error('receipt timeout') } }),
			persist: async tx => { assert.equal(tx.nonce, 42); order.push('persist') }, onBroadcast: () => order.push('broadcast'),
		}))
		assert.deepEqual(order, ['broadcast', 'persist', 'wait'])
	})
}

test('unset enables replay; only explicit zero disables; confirmed/reverted/pending are classified before switch', async () => {
	assert.equal(automaticLockMintRetryEnabled({}), true)
	assert.equal(automaticLockMintRetryEnabled({ BEAMIO_LOCKMINT_AUTOMATIC_RETRY: '0' }), false)
	assert.equal(automaticLockMintRetryEnabled({ BEAMIO_LOCKMINT_AUTOMATIC_RETRY: '1' }), true)
	assert.equal((await reconcile({ enabled: false, primaryProvider: provider({ getTransactionReceipt: async () => ({ status: 1 }) }) })).action, 'confirmed')
	assert.equal((await reconcile({ enabled: false, primaryProvider: provider({ getTransactionReceipt: async () => ({ status: 0 }) }) })).action, 'reverted')
	assert.equal((await reconcile({ enabled: false, primaryProvider: provider({ getTransaction: async () => ({ hash: txHash }) }) })).action, 'pending')
	assert.equal((await reconcile({ enabled: false })).action, 'manual')
})

test('payment ledger claim returns HTTP 409 unless succeeded', () => {
	assert.equal(paymentLedgerClaimHttpStatus('succeeded'), 200)
	for (const status of ['claimed', 'processing', 'broadcasted', 'failed'] as const) assert.equal(paymentLedgerClaimHttpStatus(status), 409)
})

test('finalized reads pin both RPCs and one replay audit captures original and EOA nonces', async () => {
	const blockTags: number[] = []
	const decision = await reconcile({
		primaryProvider: provider({ getTransactionCount: async (_address, block) => { blockTags.push(block); return 43 } }),
		secondaryProvider: provider({ getTransactionCount: async (_address, block) => { blockTags.push(block); return 43 } }),
		primaryOperationInitiatedAt: async block => { blockTags.push(block); return false },
		secondaryOperationInitiatedAt: async block => { blockTags.push(block); return false },
	})
	assert.equal(decision.action, 'retry')
	assert.deepEqual(blockTags, [100, 100, 100, 100])
	if (decision.action === 'retry') {
		assert.equal(decision.audit.retryCount, 1)
		assert.equal(decision.audit.originalTxHash, txHash)
		assert.equal(decision.audit.originalEoaNonce, 42)
		assert.equal(decision.audit.finalizedBlock, 100)
	}
})

test('all RPC disagreements and read failures fail closed', async () => {
	assert.equal((await reconcile({ secondaryProvider: provider({ getBlock: async () => ({ number: 101 }) }) })).action, 'manual')
	assert.equal((await reconcile({ secondaryProvider: provider({ getTransactionCount: async () => 44 }) })).action, 'manual')
	assert.equal((await reconcile({ secondaryOperationInitiatedAt: async () => true })).action, 'manual')
	assert.equal((await reconcile({ primaryProvider: provider({ getBlock: async () => { throw new Error('offline') } }) })).action, 'manual')
	assert.equal((await reconcile({ primaryProvider: provider({ getTransactionCount: async () => { throw new Error('offline') } }) })).action, 'manual')
	assert.equal((await reconcile({ secondaryOperationInitiatedAt: async () => { throw new Error('offline') } })).action, 'manual')
})

test('one used replay budget always requires manual reconciliation', async () => {
	assert.equal((await reconcile({ priorRetryCount: 1 })).action, 'manual')
})

test('same Base RPC configuration does not gate an initial LockMint send', () => {
	assert.deepEqual(checkLockMintRetryRpcIndependence({
		broadcasted: false, primaryRpc: 'https://mainnet.base.org', secondaryRpc: 'https://mainnet.base.org',
	}), { action: 'proceed' })
})

test('same Base RPC configuration sends broadcasted replay to manual reconciliation', () => {
	assert.deepEqual(checkLockMintRetryRpcIndependence({
		broadcasted: true, primaryRpc: 'https://mainnet.base.org', secondaryRpc: 'https://mainnet.base.org',
	}), { action: 'manual', reason: 'configured Base RPCs are not independent' })
})

test('Genesis recovery fails closed unless the claim receipt is confirmed', () => {
	assert.equal(genesisStageRecoveryAction({}), 'start')
	assert.equal(genesisStageRecoveryAction({ createTxHash: txHash }), 'manual')
	assert.equal(genesisStageRecoveryAction({ createTxHash: txHash, claimTxHash: txHash, claimReceiptStatus: null }), 'manual')
	assert.equal(genesisStageRecoveryAction({ createTxHash: txHash, claimTxHash: txHash, claimReceiptStatus: 1 }), 'resume-complete')
})
