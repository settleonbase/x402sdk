import assert from 'node:assert/strict'
import test from 'node:test'
import {
	assertSettleBatchShape,
	buildSignerClRequestBody,
	buildVdrSignerTx,
	classifySignerError,
	classifyStatusRequestError,
	clSealWaitReasons,
	type ClSealWaitInput,
	parseClAttemptSeal,
	sealAnswerAgrees,
	readVdrSignerConfig,
	sendClJobPayment,
	SETTLE_SELECTOR,
	type ClJobPayment,
	type VdrSignerTx,
} from './vdrPayoutSigner.js'

const HASH = '0x' + 'ab'.repeat(32)
const VDR = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const KEY_ARRAY = 'vdr-payout-test'
const SKIP_REASON = '目标符号 sendConfiguredSettle 自 9dc154c2 起不存在，覆盖由已移出主线的 v3 用例承接（逐条见上方注释）'

function clPayment(): ClJobPayment {
	return { keyArray: KEY_ARRAY, chainId: 224422, to: VDR, data: SETTLE_SELECTOR, value: '0', idempotencyKey: `vdr-settle:${HASH}`, clSourceRows: [] }
}

// Skipped. Original assertions and their v3 coverage:
//  - the reporter has no withSettleWallet / shiftSettleConet path: vdrPayoutJoint.test.ts, 'v3 reporter reaches the signer only through sendClJobPayment'.
//  - no socket or keyArray gives no config, and the send fails closed: 'v3 signer boundary' below.
test('missing socket or keyArray fails closed and does not call withSettleWallet', { skip: SKIP_REASON }, () => {})

// Skipped. Original assertions and their v3 coverage:
//  - the signer receives signer_sendTransaction with value 0, chainId 224422, keyArray, gasLimit and the settleNodeRewards selector: 'v3 settle request body' below.
//  - the signer refuses a non-zero value, 0 or 30 entries, and unequal arrays: 'v3 settle request body' and 'v3 batch shape' below.
test('fake socket accepts only settleNodeRewards with value 0', { skip: SKIP_REASON }, () => {})

test('a line refusal is line evidence on both signer reads; route, policy, a missing reason and stop keep their classes', () => {
	assert.equal(classifySignerError(-32003, 'line closed', { reason: 'line' }).category, 'line_evidence')
	assert.equal(classifyStatusRequestError(-32003, 'line closed', { reason: 'line' }).category, 'line_evidence')
	assert.equal(classifySignerError(-32003, 'route', { reason: 'route' }).category, 'lane_at_once')
	assert.equal(classifySignerError(-32003, 'policy', { reason: 'policy' }).category, 'lane_at_once')
	assert.equal(classifySignerError(-32003, 'refused', undefined).category, 'lane_at_once')
	assert.equal(classifyStatusRequestError(-32003, 'route', { reason: 'route' }).category, 'lane_at_once')
	assert.equal(classifyStatusRequestError(-32003, 'refused', undefined).category, 'lane_at_once')
	assert.equal(classifySignerError(-32003, 'payments stopped', { reason: 'stop' }).category, 'counted')
	assert.equal(classifySignerError(-32001, 'locked', undefined).category, 'counted')
	assert.equal(classifySignerError(-32006, 'over price', undefined).category, 'gas')
})

test('a gas-limit refusal of a multi-row batch is restructured: it is not a fault and is not counted', () => {
	assert.equal(classifySignerError(-32003, 'over gas limit', { reason: 'gas_limit_exceeded' }).category, 'restructure')
	assert.equal(classifySignerError(-32003, 'other reason', { reason: 'unlisted' }).category, 'signer_at_once')
})

test('v3 signer boundary: no socket or keyArray gives no config;an empty keyArray and a missing payment channel are refused', async () => {
	assert.equal(readVdrSignerConfig({}), null)
	assert.equal(readVdrSignerConfig({ CONET_VALIDATOR_CL_REWARD_PAYOUT_SIGNER_SOCKET: '/tmp/unused.sock' }), null)
	assert.throws(
		() => buildVdrSignerTx({ keyArray: ' ', to: VDR, guardianIds: [1n], amounts: [1n], eventKeys: [HASH], gasLimit: 21_000 }),
		/keyArray is not configured/
	)
	await assert.rejects(() => sendClJobPayment({ socketPath: '/tmp/unused.sock', keyArray: KEY_ARRAY }, clPayment(), () => false), /authenticated guarded CL payment is unavailable/)
})

test('v3 settle request body: value 0, chainId 224422, the settleNodeRewards selector and the keyArray; a non-zero value and an undecodable batch are refused', () => {
	const built = buildVdrSignerTx({ keyArray: KEY_ARRAY, to: VDR, guardianIds: [7n], amounts: [9n], eventKeys: [HASH], gasLimit: 1_695_000 })
	const tx: VdrSignerTx = { ...built, ticketRef: 'ticket-1', sourceBlocks: [100], clSourceRows: [{ blockNumber: 100, withdrawalIndex: 7 }] }
	const body = JSON.parse(buildSignerClRequestBody(tx)) as { method: string; params: Record<string, unknown> }
	assert.equal(body.method, 'signer_sendTransaction')
	assert.equal(body.params.value, '0')
	assert.equal(body.params.chainId, 224422)
	assert.equal(body.params.keyArray, KEY_ARRAY)
	assert.equal(body.params.gasLimit, '1695000')
	assert.equal(String(body.params.data).slice(0, 10).toLowerCase(), SETTLE_SELECTOR)
	assert.throws(() => buildSignerClRequestBody({ ...tx, value: '1' } as unknown as VdrSignerTx), /native value must be 0/)
	assert.throws(() => buildSignerClRequestBody({ ...tx, data: SETTLE_SELECTOR + '00' }))
})

test('v3 batch shape: zero entries, 30 entries and unequal arrays are refused; 1 and 29 entries are accepted', () => {
	assert.throws(() => assertSettleBatchShape([], [], []), /got 0/)
	const thirty = Array.from({ length: 30 }, (_, i) => BigInt(i + 1))
	assert.throws(() => assertSettleBatchShape(thirty, thirty, thirty.map(() => HASH)), /got 30/)
	assert.throws(() => assertSettleBatchShape([1n], [1n, 2n], [HASH]), /equal length/)
	assert.doesNotThrow(() => assertSettleBatchShape([1n], [1n], [HASH]))
	const twentyNine = thirty.slice(0, 29)
	assert.doesNotThrow(() => assertSettleBatchShape(twentyNine, twentyNine, twentyNine.map(() => HASH)))
})

// Attempt seal, CL side. Counter-proofs for the six proofs and the seal reply. Not compiled or run in this seat.
const SEAL_INSTANCE = '123e4567-e89b-42d3-a456-426614174000'
function sealReply(id: string, result: Record<string, unknown>): string {
	return JSON.stringify({ jsonrpc: '2.0', id, result })
}
const HOLDING: ClSealWaitInput = {
	intentVerified: true,
	attemptsComplete: true,
	sentBeforeSwitch: false,
	priorProcessUnsealed: false,
	baseline: { instanceId: SEAL_INSTANCE, maxNonceRowid: 7 },
	eventKeyUnresolvedElsewhere: false,
}

test('the six proofs all holding leave no wait reason', () => {
	assert.deepEqual(clSealWaitReasons(HOLDING), [])
})

test('each of the six proofs, removed alone, makes the key wait with its own reason', () => {
	const cases: [Partial<ClSealWaitInput>, string][] = [
		[{ intentVerified: false }, 'intent_unverified'],
		[{ attemptsComplete: false }, 'attempt_incomplete'],
		[{ sentBeforeSwitch: true }, 'sent_before_switch'],
		[{ priorProcessUnsealed: true }, 'prior_unsealed'],
		[{ baseline: null }, 'no_signer_baseline'],
		[{ eventKeyUnresolvedElsewhere: true }, 'cross_key_unresolved'],
	]
	for (const [change, reason] of cases) {
		assert.deepEqual(clSealWaitReasons({ ...HOLDING, ...change }), [reason], `removing ${reason} must wait with only that reason`)
	}
})

test('a seal reply is accepted only as a correlated result with exact fields', () => {
	const id = 'seal-1'
	assert.deepEqual(parseClAttemptSeal(sealReply(id, { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 8 }), id),
		{ outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 8 })
	assert.throws(() => parseClAttemptSeal(sealReply('other', { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 8 }), id), /correlated/)
	assert.throws(() => parseClAttemptSeal(sealReply(id, { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 8, extra: 1 }), id), /fields/)
	assert.throws(() => parseClAttemptSeal(sealReply(id, { outcome: 'maybe', instanceId: SEAL_INSTANCE, maxNonceRowid: 8 }), id), /outcome/)
	assert.throws(() => parseClAttemptSeal(sealReply(id, { outcome: 'sealed', instanceId: 'not-a-uuid', maxNonceRowid: 8 }), id), /instance/)
	assert.throws(() => parseClAttemptSeal(sealReply(id, { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: -1 }), id), /rowid/)
	assert.throws(() => parseClAttemptSeal(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32011 } }), id), /correlated/)
})

test('a seal from another instance, or a rowid that went backwards, does not agree with the baseline', () => {
	const baseline = { instanceId: SEAL_INSTANCE, maxNonceRowid: 7 }
	assert.equal(sealAnswerAgrees(baseline, { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 8 }), true)
	assert.equal(sealAnswerAgrees(baseline, { outcome: 'sealed', instanceId: '00000000-0000-4000-8000-000000000000', maxNonceRowid: 8 }), false,
		'an instance change means wait')
	assert.equal(sealAnswerAgrees(baseline, { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 6 }), false,
		'a rowid regression means wait')
	assert.equal(sealAnswerAgrees({ instanceId: SEAL_INSTANCE, maxNonceRowid: null }, { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 1 }), true)
	assert.equal(sealAnswerAgrees(baseline, { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: null }), false)
})
