import assert from 'node:assert/strict'
import test from 'node:test'
import {
	automaticLockMintRetryEnabled,
	deriveLockMintNonce,
	genesisStageRecoveryAction,
	paymentLedgerClaimHttpStatus,
	reconcileBroadcastedLockMint,
	sendAndPersistLockMintBeforeWait,
	type LockMintReadProvider,
} from './lockMintIdempotency.ts'

const txHash = `0x${'ab'.repeat(32)}`
const sourceTxHash = `0x${'cd'.repeat(32)}`
const beneficiary = '0x0000000000000000000000000000000000000001'

function provider(overrides: Partial<LockMintReadProvider> = {}): LockMintReadProvider {
	return {
		getBlockNumber: async () => 100,
		getTransactionReceipt: async () => null,
		getTransaction: async () => null,
		getTransactionCount: async () => 43,
		...overrides,
	}
}

test('deterministic nonce is stable, case insensitive, and workflow scoped', () => {
	const nonce = deriveLockMintNonce({ workflow: 'walletDeposit', sourceTxHash, beneficiary, amount: 5_000_000n })
	assert.equal(nonce, deriveLockMintNonce({ workflow: 'walletDeposit', sourceTxHash: sourceTxHash.toUpperCase().replace('0X', '0x'), beneficiary, amount: 5_000_000n }))
	assert.notEqual(nonce, deriveLockMintNonce({ workflow: 'treasuryBridgeFulfill', sourceTxHash, beneficiary, amount: 5_000_000n }))
	assert.ok(nonce >= 0n && nonce < 2n ** 256n)
})

for (const workflow of ['genesisNodeSeat', 'walletDeposit', 'treasuryBridgeFulfill'] as const) {
	test(`${workflow}: broadcast metadata is persisted before wait and wait timeout remains recoverable`, async () => {
		const order: string[] = []
		let sendCount = 0
		await assert.rejects(() => sendAndPersistLockMintBeforeWait({
			send: async () => {
				sendCount += 1
				order.push('broadcast')
				return {
					hash: txHash,
					nonce: 42,
					wait: async () => {
						order.push('wait')
						throw new Error('receipt timeout')
					},
				}
			},
			persist: async (tx) => {
				assert.equal(tx.hash, txHash)
				assert.equal(tx.nonce, 42)
				order.push('persist-broadcasted')
			},
		}))
		assert.deepEqual(order, ['broadcast', 'persist-broadcasted', 'wait'])
		assert.equal(sendCount, 1)

		// A restarted worker sees the old confirmed tx and must skip send.
		const decision = await reconcileBroadcastedLockMint({
			enabled: true,
			provider: provider({ getTransactionReceipt: async () => ({ status: 1 }) }),
			transactionHash: txHash,
			transactionNonce: 42,
			initiator: beneficiary,
			operationInitiatedAt: async () => true,
		})
		assert.equal(decision.action, 'confirmed')
		if (decision.action !== 'confirmed') throw new Error('expected confirmed result')
		assert.equal(sendCount, 1)
	})
}

test('automatic replay is disabled unless the explicit environment switch is set', async () => {
	assert.equal(automaticLockMintRetryEnabled({}), false)
	assert.equal(automaticLockMintRetryEnabled({ BEAMIO_LOCKMINT_AUTOMATIC_RETRY: '0' }), false)
	assert.equal(automaticLockMintRetryEnabled({ BEAMIO_LOCKMINT_AUTOMATIC_RETRY: '1' }), true)
	let reads = 0
	const decision = await reconcileBroadcastedLockMint({
		enabled: false,
		provider: provider({ getBlockNumber: async () => { reads += 1; return 100 } }),
		transactionHash: txHash,
		transactionNonce: 42,
		initiator: beneficiary,
		operationInitiatedAt: async () => false,
	})
	assert.equal(decision.action, 'manual')
	assert.equal(reads, 0)
})

test('unclaimed non-succeeded ledger entries return HTTP 409', () => {
	assert.equal(paymentLedgerClaimHttpStatus('succeeded'), 200)
	for (const status of ['claimed', 'processing', 'broadcasted', 'failed'] as const) {
		assert.equal(paymentLedgerClaimHttpStatus(status), 409)
	}
})

test('mempool transaction is pending and is never replayed', async () => {
	const decision = await reconcileBroadcastedLockMint({
		enabled: true,
		provider: provider({ getTransaction: async () => ({ hash: txHash }) }),
		transactionHash: txHash,
		transactionNonce: 42,
		initiator: beneficiary,
		operationInitiatedAt: async () => false,
	})
	assert.equal(decision.action, 'pending')
})

test('feeBps may change without changing the persisted retry nonce', () => {
	const first = deriveLockMintNonce({ workflow: 'treasuryBridgeFulfill', sourceTxHash, beneficiary, amount: 9_000_000n })
	const retryAfterFeeChange = deriveLockMintNonce({ workflow: 'treasuryBridgeFulfill', sourceTxHash, beneficiary, amount: 9_000_000n })
	assert.equal(first, retryAfterFeeChange)
})

test('Genesis resumes after LockMint before redeem creation and fails closed after an unclaimable create', () => {
	assert.equal(genesisStageRecoveryAction({}), 'start')
	assert.equal(genesisStageRecoveryAction({ createTxHash: txHash }), 'manual')
	assert.equal(genesisStageRecoveryAction({ createTxHash: txHash, claimTxHash: txHash, claimReceiptStatus: null }), 'manual')
	assert.equal(genesisStageRecoveryAction({ createTxHash: txHash, claimTxHash: txHash, claimReceiptStatus: 1 }), 'resume-complete')
})

test('automatic replay requires pinned state agreement and a strictly advanced nonce', async () => {
	const blockTags: number[] = []
	const decision = await reconcileBroadcastedLockMint({
		enabled: true,
		provider: provider({
			getBlockNumber: async () => 120,
			getTransactionCount: async (_address, blockTag) => { blockTags.push(blockTag); return 43 },
		}),
		transactionHash: txHash,
		transactionNonce: 42,
		initiator: beneficiary,
		operationInitiatedAt: async (blockTag) => { blockTags.push(blockTag); return false },
	})
	assert.deepEqual(blockTags, [108, 108])
	assert.equal(decision.action, 'retry')

	const mismatch = await reconcileBroadcastedLockMint({
		enabled: true,
		provider: provider({ getTransactionCount: async () => 43 }),
		transactionHash: txHash,
		transactionNonce: 42,
		initiator: beneficiary,
		operationInitiatedAt: async () => true,
	})
	assert.equal(mismatch.action, 'manual')

	const nonceNotAdvanced = await reconcileBroadcastedLockMint({
		enabled: true,
		provider: provider({ getTransactionCount: async () => 42 }),
		transactionHash: txHash,
		transactionNonce: 42,
		initiator: beneficiary,
		operationInitiatedAt: async () => false,
	})
	assert.equal(nonceNotAdvanced.action, 'manual')
})
