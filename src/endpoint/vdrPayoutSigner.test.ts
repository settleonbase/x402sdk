import { spawnSync } from 'node:child_process'
import { join as pathJoin } from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import {
	type ClPaymentProof,
	trustedEmptyUnknown,
	assertSettleBatchShape,
	buildSignerClRequestBody,
	buildVdrSignerTx,
	classifySignerError,
	classifyStatusRequestError,
	readVdrSignerConfig,
	sendClJobPayment,
	SETTLE_SELECTOR,
	type ClJobPayment,
	type VdrSignerTx,
} from './vdrPayoutSigner.js'
import { trustedEmptyProof } from './clSignerReplyMap.js'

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

test('trustedEmptyProof and trustedEmptyUnknown agree on each proof shape', () => {
	const ROW_KEY = '0x' + 'cd'.repeat(32)
	/** A signer proof of a key it does not hold: UNKNOWN, no row, no failure, no refusal, unless overridden. */
	function agreementProof(over: Partial<ClPaymentProof> = {}): ClPaymentProof {
		return { status: 'UNKNOWN', settlementSelector: SETTLE_SELECTOR, rows: [], failures: [], cancelledFailures: [], gasLimitRefusals: [], ...over }
	}
	const cases: [string, Partial<ClPaymentProof>, boolean][] = [
		['a trusted empty proof', {}, true],
		['a failures entry', { failures: [HASH] }, false],
		['a cancelledFailures entry', { cancelledFailures: [HASH] }, false],
		['a gasLimitRefusals entry', { gasLimitRefusals: [{ code: -32003, reason: 'gas_limit_exceeded', eventKeys: [ROW_KEY] }] }, false],
		['a row', { rows: [{ eventKey: ROW_KEY, status: 'SIGNED' }] }, false],
		['a lastFailure', { lastFailure: { reason: 'reverted', at: 1 } }, false],
		['status UNKNOWN_UNTRUSTED', { status: 'UNKNOWN_UNTRUSTED' }, false],
	]
	for (const [name, over, expected] of cases) {
		const proof = agreementProof(over)
		assert.equal(trustedEmptyProof(proof), expected, `${name}: trustedEmptyProof`)
		assert.equal(trustedEmptyUnknown(proof), expected, `${name}: trustedEmptyUnknown`)
		assert.equal(trustedEmptyProof(proof), trustedEmptyUnknown(proof), `${name}: the two agree`)
	}
})

test('startup switch: --cl-attempt-seal in any form (bare, =on, a value, =off) exits 2 with the removal message before anything starts; without it the entry never mentions the switch', (t) => {
	const dir = process.env.CL_PACKAGING_DIR
	if (!dir) { t.skip('CL_PACKAGING_DIR not set: the entry lives in the repo packaging folder, outside this build tree'); return }
	const entry = pathJoin(dir, 'resident-entry.mjs')
	const run = (args: string[]) => spawnSync(process.execPath, [entry, ...args], {
		encoding: 'utf8', env: { ...process.env, CONET_VALIDATOR_DEPOSIT_RPC_URL: 'http://127.0.0.1:9' },
	})
	for (const args of [['--cl-attempt-seal'], ['--cl-attempt-seal=on'], ['--cl-attempt-seal', 'on'], ['--cl-attempt-seal=off']]) {
		const r = run(args)
		assert.equal(r.status, 2, args.join(' '))
		assert.match(r.stderr, /--cl-attempt-seal was removed \(D010 3\.5\)/, args.join(' '))
	}
	const plain = run([])
	assert.doesNotMatch(plain.stderr, /cl-attempt-seal/, 'no argument: the switch is never mentioned')
})
