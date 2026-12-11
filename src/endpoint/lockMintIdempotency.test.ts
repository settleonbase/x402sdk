import assert from 'node:assert/strict'
import test from 'node:test'
import { ethers } from 'ethers'
import {
	automaticLockMintRetryEnabled, checkLockMintRetryRpcIndependence, deriveLockMintNonce, genesisStageRecoveryAction, paymentLedgerClaimHttpStatus,
	reconcileBroadcastedLockMint, sendAndPersistLockMintBeforeWait, lockMintOperationIdMatchesPersisted, lockMintPersistFailureAudit, reserveLockMintRetryAfterOperationIdCheck,
	sanitizeLockMintAuditText, type LockMintReadProvider,
	shouldReclaimPaymentLedgerEntry,
} from './lockMintIdempotency.ts'

const txHash = `0x${'ab'.repeat(32)}`
const sourceTxHash = `0x${'cd'.repeat(32)}`
const beneficiary = '0x0000000000000000000000000000000000000001'
const blockHash = `0x${'ef'.repeat(32)}`
function provider(overrides: Partial<LockMintReadProvider> = {}): LockMintReadProvider {
	return { getBlock: async () => ({ number: 100, hash: blockHash }), getTransactionReceipt: async () => null, getTransaction: async () => null, getTransactionCount: async () => 43, ...overrides }
}
function reconcile(overrides: Partial<Parameters<typeof reconcileBroadcastedLockMint>[0]> = {}) {
	return reconcileBroadcastedLockMint({
		enabled: true, primaryProvider: provider(), primaryRpc: 'https://one.example/rpc', secondaryRpc: 'https://two.example/rpc',
		createSecondaryProvider: () => provider(), transactionHash: txHash,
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
	assert.equal(automaticLockMintRetryEnabled({ BEAMIO_LOCKMINT_AUTOMATIC_RETRY: ' 0 ' }), false)
	assert.equal((await reconcile({ enabled: false, primaryProvider: provider({ getTransactionReceipt: async () => ({ status: 1 }) }) })).action, 'confirmed')
	assert.equal((await reconcile({ enabled: false, primaryProvider: provider({ getTransactionReceipt: async () => ({ status: 0 }) }) })).action, 'reverted')
	assert.equal((await reconcile({ enabled: false, primaryProvider: provider({ getTransaction: async () => ({ hash: txHash }) }) })).action, 'pending')
	assert.equal((await reconcile({ enabled: false })).action, 'manual')
})

test('payment ledger claim returns HTTP 409 unless succeeded', () => {
	assert.equal(paymentLedgerClaimHttpStatus('succeeded'), 200)
	for (const status of ['claimed', 'processing', 'broadcasted', 'failed'] as const) assert.equal(paymentLedgerClaimHttpStatus(status), 409)
})

test('audit address redaction preserves a full 32-byte hash', () => {
	const hash = `0x${'a'.repeat(64)}`
	assert.equal(sanitizeLockMintAuditText(hash), hash)
})

test('finalized reads pin both RPCs and one replay audit captures original and EOA nonces', async () => {
	const blockTags: number[] = []
	const getBlockTags: string[] = []
	const decision = await reconcile({
		primaryProvider: provider({ getBlock: async tag => { getBlockTags.push(tag); return { number: 100, hash: blockHash } }, getTransactionCount: async (_address, block) => { blockTags.push(block); return 43 } }),
		createSecondaryProvider: () => provider({ getBlock: async tag => { getBlockTags.push(tag); return { number: 100, hash: blockHash } }, getTransactionCount: async (_address, block) => { blockTags.push(block); return 43 } }),
		primaryOperationInitiatedAt: async block => { blockTags.push(block); return false },
		secondaryOperationInitiatedAt: async block => { blockTags.push(block); return false },
	})
	assert.equal(decision.action, 'retry')
	assert.deepEqual(blockTags, [100, 100, 100, 100])
	assert.deepEqual(getBlockTags, ['finalized', 'finalized'])
	if (decision.action === 'retry') {
		assert.equal(decision.audit.retryCount, 1)
		assert.equal(decision.audit.originalTxHash, txHash)
		assert.equal(decision.audit.originalEoaNonce, 42)
		assert.equal(decision.audit.finalizedBlock, 100)
	}
})

test('all RPC disagreements and read failures fail closed', async () => {
	assert.equal((await reconcile({ createSecondaryProvider: () => provider({ getBlock: async () => ({ number: 101, hash: blockHash }) }) })).action, 'manual')
	assert.equal((await reconcile({ createSecondaryProvider: () => provider({ getTransactionCount: async () => 44 }) })).action, 'manual')
	assert.equal((await reconcile({ secondaryOperationInitiatedAt: async () => true })).action, 'manual')
	assert.equal((await reconcile({ primaryProvider: provider({ getBlock: async () => { throw new Error('offline') } }) })).action, 'manual')
	assert.equal((await reconcile({ primaryProvider: provider({ getTransactionCount: async () => { throw new Error('offline') } }) })).action, 'manual')
	assert.equal((await reconcile({ secondaryOperationInitiatedAt: async () => { throw new Error('offline') } })).action, 'manual')
})

test('same RPC only blocks a retry after confirmed and pending states are ruled out', async () => {
	let created = 0
	const factory = () => { created++; return provider() }
	assert.equal((await reconcile({ primaryRpc: 'https://same.example/rpc', secondaryRpc: 'https://same.example/rpc', createSecondaryProvider: factory, primaryProvider: provider({ getTransactionReceipt: async () => ({ status: 1 }) }) })).action, 'confirmed')
	assert.equal((await reconcile({ primaryRpc: 'https://same.example/rpc', secondaryRpc: 'https://same.example/rpc', createSecondaryProvider: factory, primaryProvider: provider({ getTransaction: async () => ({ hash: txHash }) }) })).action, 'pending')
	assert.equal((await reconcile({ primaryRpc: 'https://same.example/rpc', secondaryRpc: 'https://same.example/rpc', createSecondaryProvider: factory })).action, 'manual')
	assert.equal(created, 0)
})

test('unrecognized receipts, invalid transaction nonces, and non-advanced primary nonces require manual reconciliation', async () => {
	assert.equal((await reconcile({ primaryProvider: provider({ getTransactionReceipt: async () => ({ status: null }) }) })).action, 'manual')
	assert.equal((await reconcile({ primaryProvider: provider({ getTransactionReceipt: async () => { throw new Error('offline') } }) })).action, 'manual')
	assert.equal((await reconcile({ primaryProvider: provider({ getTransaction: async () => { throw new Error('offline') } }) })).action, 'manual')
	assert.equal((await reconcile({ primaryProvider: provider({ getTransactionReceipt: async () => ({ status: 2 }) }) })).action, 'manual')
	for (const transactionNonce of [Number.NaN, -1, 1.5]) assert.equal((await reconcile({ transactionNonce })).action, 'manual')
	for (const primaryNonce of [42, 41]) assert.equal((await reconcile({ primaryProvider: provider({ getTransactionCount: async () => primaryNonce }) })).action, 'manual')
	assert.equal((await reconcile({ primaryOperationInitiatedAt: async () => true, secondaryOperationInitiatedAt: async () => true })).action, 'manual')
})

test('finalized block hash disagreement and invalid finalized reads require manual reconciliation', async () => {
	assert.equal((await reconcile({ createSecondaryProvider: () => provider({ getBlock: async () => ({ number: 100, hash: `0x${'aa'.repeat(32)}` }) }) })).action, 'manual')
	assert.equal((await reconcile({ createSecondaryProvider: () => provider({ getBlock: async () => null }) })).action, 'manual')
	assert.equal((await reconcile({ createSecondaryProvider: () => provider({ getBlock: async () => ({ number: 100.2, hash: blockHash }) }) })).action, 'manual')
})

test('a created secondary provider is destroyed after finalized retry reads', async () => {
	let destroyed = 0
	const decision = await reconcile({ createSecondaryProvider: () => ({ ...provider(), destroy: () => { destroyed++ } }) })
	assert.equal(decision.action, 'retry')
	assert.equal(destroyed, 1)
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

test('destinationFeeBps changing the operationId sends manual without reserving retry budget', async () => {
	let reserved = 0
	const reserve = async () => { reserved++ }
	const operationIdAtFee = (feeBps: number) => ethers.keccak256(ethers.toUtf8Bytes(`operation-fee:${feeBps}`))
	const audit = { retryCount: 1 as const, originalTxHash: txHash, originalEoaNonce: 1, finalizedBlock: 10, primaryRpc: { block: 10, nonce: 2, operationInitiated: false }, secondaryRpc: { block: 10, nonce: 2, operationInitiated: false } }
	await assert.rejects(() => reserveLockMintRetryAfterOperationIdCheck({ previousOperationId: operationIdAtFee(100), candidateOperationId: operationIdAtFee(101), audit, reserve }))
	assert.equal(reserved, 0)
	await reserveLockMintRetryAfterOperationIdCheck({ previousOperationId: operationIdAtFee(100), candidateOperationId: operationIdAtFee(100), audit, reserve })
	assert.equal(reserved, 1)
})

test('active broadcast lease prevents a concurrent claim until expiration', () => {
	const nowMs = 1_000_000
	const activeUntil = new Date(nowMs + 60_000)
	assert.equal(shouldReclaimPaymentLedgerEntry({ status: 'broadcasted', leaseUntil: activeUntil, nowMs, allowReconcileBroadcasted: true, manualReconcileFailed: true }), false)
	assert.equal(shouldReclaimPaymentLedgerEntry({ status: 'broadcasted', leaseUntil: new Date(nowMs - 1), nowMs, allowReconcileBroadcasted: true, manualReconcileFailed: true }), true)
	assert.equal(shouldReclaimPaymentLedgerEntry({ status: 'processing', leaseUntil: null, nowMs, allowReconcileBroadcasted: true, manualReconcileFailed: true }), false)
})

test('audit text redacts addresses and RPC URLs', () => {
	assert.equal(sanitizeLockMintAuditText(`wallet ${beneficiary} RPC https://user:secret@example.com/key`), 'wallet [address] RPC [rpc-url]')
	const audit = lockMintPersistFailureAudit({ paymentRef: txHash, operationId: sourceTxHash, txHash, txNonce: 42, error: new Error(`failed ${beneficiary} https://user:secret@example.com/key`) })
	const serialized = JSON.stringify(audit)
	assert.match(serialized, /txHash/)
	assert.match(serialized, /operationId/)
	assert.doesNotMatch(serialized, new RegExp(beneficiary))
	assert.doesNotMatch(serialized, /https?:\/\//)
})

test('broadcast persistence failure is audited before waiting and can retry persistence once', async () => {
	const order: string[] = []
	let persistCalls = 0
	const result = await sendAndPersistLockMintBeforeWait({
		send: async () => ({ hash: txHash, nonce: 42, wait: async () => { order.push('wait'); return { status: 1 } } }),
		persist: async () => { persistCalls++; order.push(`persist-${persistCalls}`); if (persistCalls === 1) throw new Error('transient') },
		onPersistFailure: tx => { assert.equal(tx.hash, txHash); order.push('audit') },
	})
	assert.equal(result.receipt?.status, 1)
	assert.deepEqual(order, ['persist-1', 'audit', 'wait', 'persist-2'])
})

test('persistent broadcast record failure still records an audit callback and never silently retries send', async () => {
	let sendCalls = 0
	let auditCalls = 0
	await assert.rejects(() => sendAndPersistLockMintBeforeWait({
		send: async () => { sendCalls++; return { hash: txHash, nonce: 42, wait: async () => ({ status: 1 }) } },
		persist: async () => { throw new Error('database offline') },
		onPersistFailure: tx => { auditCalls++; assert.equal(tx.hash, txHash) },
	}))
	assert.equal(sendCalls, 1)
	assert.equal(auditCalls, 1)
})

test('Genesis recovery fails closed unless the claim receipt is confirmed', () => {
	assert.equal(genesisStageRecoveryAction({}), 'start')
	assert.equal(genesisStageRecoveryAction({ createTxHash: txHash }), 'manual')
	assert.equal(genesisStageRecoveryAction({ createTxHash: txHash, claimTxHash: txHash, claimReceiptStatus: null }), 'manual')
	assert.equal(genesisStageRecoveryAction({ createTxHash: txHash, claimTxHash: txHash, claimReceiptStatus: 1 }), 'resume-complete')
})
