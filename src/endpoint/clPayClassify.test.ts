/**
 * Pure CL pay classification (project-wallet lane).
 * Does not touch resolveIn kinds, ledger version, or guardian DB format.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
	CL_CNET_1E18,
	CL_MINING_POOL_ADDRESS,
	CL_PROJECT_WALLET_ADDRESS,
	assertPayQueueThresholds,
	classifyClPay,
	miningPoolFromEnvOrCanonical,
	projectWalletFromEnvOrCanonical,
	requireCanonicalAddress,
	type ClPayChainRead,
	type ClPayClassifyInput,
} from './clPayClassify'
import type { Resolution, ValidatorBinding } from './clResolution'

const BEN = '0x300775172ae56f301988C6eF583A8Ef5427A0DE2'
const PKH_IN = '0x' + 'aa'.repeat(32)
const PKH_OUT = '0x' + 'bb'.repeat(32)

/** A case in the reporter's terms: the binding peek, one chain read (active null = read failed), and the amount. */
type Case = {
	resolution: Resolution
	binding: ValidatorBinding | null
	inProjectList: boolean
	active: boolean | null
	amountWei: bigint
	/** Explicit chain answer (pubkey mismatch, zero beneficiary). When absent, derived from active and the binding pubkey. */
	chain?: ClPayChainRead | null
}

function binding(over: Partial<ValidatorBinding> = {}): ValidatorBinding {
	return {
		validatorIndex: 1,
		pubkeyHash: PKH_IN,
		guardianId: 341n,
		beneficiary: BEN,
		stale: false,
		...over,
	}
}

function base(over: Partial<Case> = {}): Case {
	return {
		resolution: { kind: 'bound', guardianId: 341n, beneficiary: BEN },
		binding: binding(),
		inProjectList: true,
		active: false,
		amountWei: 10n ** 17n, // 0.1 CNET
		...over,
	}
}

/** Maps a case onto the classifier input. The chain answer stands for the one getNodeValidator read (pubkey, active, beneficiary). */
function classify(c: Case) {
	const chain: ClPayChainRead | null =
		c.chain !== undefined ? c.chain : c.active === null ? null : { pubkeyHash: c.binding?.pubkeyHash ?? PKH_IN, active: c.active, beneficiary: BEN }
	const input: ClPayClassifyInput = {
		resolution: c.resolution,
		rowPubkeyHash: c.binding?.pubkeyHash ? c.binding.pubkeyHash.toLowerCase() : null,
		inProjectList: c.inProjectList,
		chain,
		amountWei: c.amountWei,
	}
	return classifyClPay(input)
}

test('inListCurrentInactiveNonzeroBeneficiaryPaysProjectWallet', () => {
	const lane = classify(base({ active: false, inProjectList: true, amountWei: 10n ** 17n }))
	assert.deepEqual(lane, { lane: 'project_wallet' })
	// MUTATION kill: paying BEN / 0x3007…0DE2 instead of project wallet would fail this assertion.
	assert.notEqual((lane as { lane: string }).lane, 'bound')
})

test('inListInactiveZeroBeneficiaryStillPaysPool', () => {
	const lane = classify(
		base({
			resolution: { kind: 'unknown', reason: 'zero_beneficiary' },
			inProjectList: true,
			active: null,
			amountWei: 10n ** 17n,
		})
	)
	assert.deepEqual(lane, { lane: 'pool' })
})

test('inListStalePaysPool', () => {
	const lane = classify(
		base({
			resolution: { kind: 'unknown', reason: 'stale_reverse_mapping' },
			inProjectList: true,
			active: null,
			amountWei: 10n ** 17n,
		})
	)
	assert.deepEqual(lane, { lane: 'pool' })
})

// Replaces the old assertion "validator_pubkey_unknown → pool": an unknown validator is unconfirmed (retry, in no lane).
test('outOfListNoBeneficiaryIsUnconfirmedNotPooled', () => {
	const lane = classify(
		base({
			resolution: { kind: 'unknown', reason: 'validator_pubkey_unknown' },
			binding: binding({ pubkeyHash: PKH_OUT }),
			inProjectList: false,
			active: null,
			amountWei: 10n ** 17n,
		})
	)
	assert.deepEqual(lane, { lane: 'retry', reason: 'unconfirmed' })
})

// Only a chain check that confirmed "no binding at the finalized block" routes the unknown validator to the project wallet.
test('unknownConfirmedUnboundPaysProjectWallet, and an unconfirmed unknown never pays the pool', () => {
	const unknown = { kind: 'unknown', reason: 'validator_pubkey_unknown' } as const
	const confirmed = classifyClPay({ resolution: unknown, rowPubkeyHash: null, inProjectList: false, chain: null, amountWei: 10n ** 17n, unconfirmedUnbound: true })
	assert.deepEqual(confirmed, { lane: 'project_wallet' })
	// MUTATION kill: sending the confirmed-unbound row to the pool (the old route) would fail this assertion.
	assert.notEqual((confirmed as { lane: string }).lane, 'pool')
	const floor = classifyClPay({ resolution: unknown, rowPubkeyHash: null, inProjectList: false, chain: null, amountWei: CL_CNET_1E18, unconfirmedUnbound: true })
	assert.deepEqual(floor, { lane: 'ignore', reason: 'project_exit_floor' }, 'one whole CNET or more is not paid to the project wallet either')
	const open = classifyClPay({ resolution: unknown, rowPubkeyHash: null, inProjectList: false, chain: null, amountWei: 10n ** 17n })
	assert.deepEqual(open, { lane: 'retry', reason: 'unconfirmed' }, 'without the chain confirmation the row waits')
})

test('outOfListActiveBeneficiaryPaysBound', () => {
	const lane = classify(
		base({
			resolution: { kind: 'bound', guardianId: 900n, beneficiary: BEN },
			binding: binding({ pubkeyHash: PKH_OUT, guardianId: 900n }),
			inProjectList: false,
			active: true,
			amountWei: 10n ** 17n,
		})
	)
	assert.equal(lane.lane, 'bound')
	if (lane.lane === 'bound') {
		assert.equal(lane.guardianId, 900n)
		assert.equal(lane.beneficiary, BEN)
	}
})

test('boundExactly1CnetPaid', () => {
	const lane = classify(base({ active: true, amountWei: CL_CNET_1E18 }))
	assert.equal(lane.lane, 'bound')
	// MUTATION kill: ignoring exactly 1 CNET bound would fail.
})

test('boundOneWeiBelow1CnetPaid', () => {
	const lane = classify(base({ active: true, amountWei: CL_CNET_1E18 - 1n }))
	assert.equal(lane.lane, 'bound')
	// MUTATION kill: a bound row one wei under 1 CNET that is not paid would fail.
})

test('boundOver1CnetIgnored', () => {
	const lane = classify(base({ active: true, amountWei: CL_CNET_1E18 + 1n }))
	assert.deepEqual(lane, { lane: 'ignore', reason: 'bound_over_1cnet' })
	// MUTATION kill: still paying bound >1 CNET would fail.
})

test('projectWalletAtLeast1CnetIgnored', () => {
	const lane = classify(base({ active: false, inProjectList: true, amountWei: CL_CNET_1E18 }))
	assert.deepEqual(lane, { lane: 'ignore', reason: 'project_exit_floor' })
	// MUTATION kill: project wallet without 1 CNET floor would enqueue project_wallet.
})

test('poolAtLeast1CnetIgnoredNotQueued', () => {
	const lane = classify(
		base({
			resolution: { kind: 'validUnbound', reason: 'unregistered_gid0' },
			inProjectList: false,
			active: null,
			amountWei: CL_CNET_1E18,
		})
	)
	assert.deepEqual(lane, { lane: 'ignore', reason: 'pool_exit_floor' })
})

test('dbFaultStaysRetryable: the store gates are gone, so db_* reasons are no longer a retry route and are never paid', () => {
	for (const reason of ['db_unavailable', 'db_not_synced'] as const) {
		const lane = classify(
			base({
				resolution: { kind: 'unknown', reason },
				inProjectList: true,
				active: null,
				amountWei: CL_CNET_1E18 * 2n,
			})
		)
		assert.equal(lane.lane, 'retry')
		assert.notEqual(lane.lane, 'pool')
		assert.notEqual(lane.lane, 'project_wallet')
	}
})

test('directFaultsStayRetryable: a chain read fault or a key not prefetched retries with its own reason, never paid', () => {
	for (const reason of ['chain_read_failed', 'not_prefetched'] as const) {
		const lane = classify(
			base({
				resolution: { kind: 'unknown', reason },
				inProjectList: true,
				active: null,
				amountWei: 10n ** 17n,
			})
		)
		assert.deepEqual(lane, { lane: 'retry', reason })
	}
})

test('activeReadFailureStaysRetryable', () => {
	const lane = classify(base({ active: null, amountWei: 10n ** 17n }))
	assert.deepEqual(lane, { lane: 'retry', reason: 'chain_read_failed' })
})

test('outOfListStaleStaysRetryableNotPool', () => {
	const lane = classify(
		base({
			resolution: { kind: 'unknown', reason: 'stale_reverse_mapping' },
			inProjectList: false,
			active: null,
			amountWei: 10n ** 17n,
		})
	)
	assert.deepEqual(lane, { lane: 'retry', reason: 'stale_reverse_mapping' })
})

test('noDefaultWalletBranch: non-project-wallet classes never select project wallet', () => {
	const samples: Case[] = [
		base({
			resolution: { kind: 'validUnbound', reason: 'unregistered_gid0' },
			inProjectList: false,
			active: null,
			amountWei: 10n ** 17n,
		}),
		base({
			resolution: { kind: 'unknown', reason: 'validator_pubkey_unknown' },
			inProjectList: false,
			active: null,
			amountWei: 10n ** 17n,
		}),
		base({
			resolution: { kind: 'unknown', reason: 'binding_conflict' },
			inProjectList: false,
			active: null,
			amountWei: 10n ** 17n,
		}),
		base({
			resolution: { kind: 'unknown', reason: 'stale_reverse_mapping' },
			inProjectList: false,
			active: null,
			amountWei: 10n ** 17n,
		}),
		base({
			resolution: { kind: 'bound', guardianId: 1n, beneficiary: BEN },
			inProjectList: false,
			active: false,
			amountWei: 10n ** 17n,
		}),
		base({
			resolution: { kind: 'bound', guardianId: 1n, beneficiary: BEN },
			inProjectList: true,
			active: true,
			amountWei: 10n ** 17n,
		}),
	]
	for (const input of samples) {
		const lane = classify(input)
		const label =
			input.resolution.kind === 'bound'
				? `bound gid=${input.resolution.guardianId.toString()} active=${String(input.active)} inList=${input.inProjectList}`
				: `${input.resolution.kind}:${input.resolution.reason}`
		assert.notEqual(lane.lane, 'project_wallet', label)
		// MUTATION kill: paying non-class rows into 0x12621b7b… would fail here.
	}
})

test('projectWalletEnvOverrideMismatchRefusesStart', () => {
	assert.throws(() => projectWalletFromEnvOrCanonical('0x300775172ae56f301988C6eF583A8Ef5427A0DE2'), /CL_PROJECT_WALLET_MISMATCH/)
	assert.throws(() => miningPoolFromEnvOrCanonical('0x12621b7b90d2a8b1911eEA9B1755C78D7D213464'), /CL_MINING_POOL_MISMATCH/)
	assert.equal(projectWalletFromEnvOrCanonical(undefined), CL_PROJECT_WALLET_ADDRESS)
	assert.equal(miningPoolFromEnvOrCanonical(''), CL_MINING_POOL_ADDRESS)
	assert.equal(requireCanonicalAddress('CL_PROJECT_WALLET', CL_PROJECT_WALLET_ADDRESS, CL_PROJECT_WALLET_ADDRESS), CL_PROJECT_WALLET_ADDRESS)
})

test('inactiveInListDoesNotPayStaleBeneficiary', () => {
	const lane = classify(base({ active: false, inProjectList: true, amountWei: 10n ** 16n }))
	assert.equal(lane.lane, 'project_wallet')
	assert.notEqual(lane.lane, 'bound')
	// MUTATION kill: class paying 0x3007…0DE2 via bound lane.
})

test('inactiveOutOfListPaysPoolNotProject', () => {
	const lane = classify(base({ active: false, inProjectList: false, amountWei: 10n ** 16n }))
	assert.deepEqual(lane, { lane: 'pool' })
	// MUTATION kill: routing inactive out-of-list into project wallet.
})

test('bindingConflictPoolsBothSides', () => {
	for (const inProjectList of [true, false]) {
		const lane = classify(
			base({ resolution: { kind: 'unknown', reason: 'binding_conflict' }, inProjectList, active: null, amountWei: 10n ** 17n })
		)
		assert.deepEqual(lane, { lane: 'pool' }, `inProjectList=${inProjectList}`)
	}
	// MUTATION kill: out-of-list binding_conflict routed to retry (the earlier half-done rule) fails here.
})

test('malformedRetriesBothSides', () => {
	for (const inProjectList of [true, false]) {
		const lane = classify(base({ resolution: { kind: 'unknown', reason: 'malformed' }, inProjectList, active: null, amountWei: 10n ** 17n }))
		assert.deepEqual(lane, { lane: 'retry', reason: 'malformed' }, `inProjectList=${inProjectList}`)
	}
	// MUTATION kill: in-list malformed routed to pool fails here.
})

test('chainPubkeyMismatchInListPoolsOutOfListRetries', () => {
	const mismatch: ClPayChainRead = { pubkeyHash: PKH_OUT, active: true, beneficiary: BEN }
	assert.deepEqual(classify(base({ inProjectList: true, active: true, chain: mismatch, amountWei: 10n ** 17n })), { lane: 'pool' })
	assert.deepEqual(classify(base({ inProjectList: false, active: true, chain: mismatch, amountWei: 10n ** 17n })), {
		lane: 'retry',
		reason: 'stale_reverse_mapping',
	})
	// MUTATION kill: skipping the pubkey comparison binds the mismatched chain answer and fails here.
})

test('chainZeroBeneficiaryPools', () => {
	const zero: ClPayChainRead = { pubkeyHash: PKH_IN, active: true, beneficiary: '0x0000000000000000000000000000000000000000' }
	assert.deepEqual(classify(base({ inProjectList: true, active: true, chain: zero, amountWei: 10n ** 17n })), { lane: 'pool' })
})

test('payQueueThresholdsStartupAssertion', () => {
	assert.doesNotThrow(() => assertPayQueueThresholds(5000, 4000, 100000))
	assert.throws(() => assertPayQueueThresholds(5000, 5000, 100000), /PAY_QUEUE_THRESHOLDS_INVALID/)
	assert.throws(() => assertPayQueueThresholds(5000, 6000, 100000), /PAY_QUEUE_THRESHOLDS_INVALID/)
	assert.throws(() => assertPayQueueThresholds(100001, 4000, 100000), /exception refuse cap/)
	// MUTATION kill: an assertion that accepts resume ≥ pause, or pause above the refuse cap, fails here.
})
