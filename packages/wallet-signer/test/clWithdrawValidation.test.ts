/**
 * Stateless checks of cl-withdraw-v1. Pure functions only: no keyring, no wallet and no RPC. Every refusal is
 * an INVALID_PARAMS or POLICY_DENIED error, thrown before anything can be signed.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Interface } from 'ethers'
import { RETRYABLE_CODES, ErrorCode, SignerError } from '../src/errors'
import {
	CL_WITHDRAW_PENDING_MAX, CL_WITHDRAW_VERSION, clWithdrawKey, clWithdrawRequeues, parseClWithdrawRequest, type ClWithdrawRow,
} from '../src/clWithdrawAdmission'

const VDR = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const CHAIN = 224422
const POOL = '0x32bE583C8e778FFfC5107BF34820c2B225336201'
const PROJECT = '0x12621b7b90d2a8b1911eEA9B1755C78D7D213464'
const OUTSIDE = '0x000000000000000000000000000000000000dead'
const ARRAY = 'beamio_vdr_withdraw'
const batch = new Interface(['function withdrawNativeBatch(address[] recipients,uint256[] amounts)'])

const R1: ClWithdrawRow = { blockNumber: 100, withdrawalIndex: 1, to: POOL, amountWei: 400000000000000000n }
const R2: ClWithdrawRow = { blockNumber: 100, withdrawalIndex: 2, to: PROJECT, amountWei: 300000000000000000n }
const R3: ClWithdrawRow = { blockNumber: 101, withdrawalIndex: 0, to: POOL, amountWei: 5n }

/** A request body built the way the daemon builds it. Overrides replace or add fields; a field set to undefined stays in the body with no value. */
function body(rows: readonly ClWithdrawRow[], overrides: Record<string, unknown> = {}, recipients?: readonly string[], amounts?: readonly bigint[]) {
	const data = batch.encodeFunctionData('withdrawNativeBatch', [recipients ?? rows.map((row) => row.to), amounts ?? rows.map((row) => row.amountWei)])
	return {
		admissionVersion: CL_WITHDRAW_VERSION, keyArray: ARRAY, chainId: CHAIN, to: VDR, data, value: '0',
		idempotencyKey: clWithdrawKey(CHAIN, VDR, rows),
		clWithdrawRows: rows.map((row) => ({ blockNumber: row.blockNumber, withdrawalIndex: row.withdrawalIndex, to: row.to, amountWei: row.amountWei.toString() })),
		...overrides,
	}
}

function refused(fn: () => unknown, code: number): void {
	assert.throws(fn, (error: unknown) => error instanceof SignerError && error.code === code)
}

test('a canonical two-row mixed batch is accepted and bound to its business key', () => {
	const identity = parseClWithdrawRequest(body([R1, R2]), VDR, CHAIN)
	assert.equal(identity.key, clWithdrawKey(CHAIN, VDR, [R1, R2]))
	assert.match(identity.key, /^vdr-withdraw:0x[0-9a-f]{64}$/)
	assert.deepEqual([...identity.recipients], [POOL, PROJECT])
	assert.deepEqual([...identity.amounts], [R1.amountWei, R2.amountWei])
	assert.equal(identity.array, ARRAY)
})

test('the business key follows the rows, not the array, so a restart or another wallet keeps the same key', () => {
	const first = parseClWithdrawRequest(body([R1, R2]), VDR, CHAIN)
	const other = parseClWithdrawRequest({ ...body([R1, R2]), keyArray: 'another_array' }, VDR, CHAIN)
	assert.equal(first.key, other.key)
	assert.notEqual(first.fingerprint, other.fingerprint, 'the fingerprint is per route')
	const changed = clWithdrawKey(CHAIN, VDR, [R1, { ...R2, amountWei: R2.amountWei + 1n }])
	assert.notEqual(first.key, changed, 'one changed amount changes the key')
})

test('an array element that differs from its row is refused as INVALID_PARAMS, whatever the recipient set', () => {
	// The rows name POOL and PROJECT; only the array element is replaced, so the element-to-row check is the one that fails.
	refused(() => parseClWithdrawRequest(body([R1, R2], {}, [POOL, OUTSIDE]), VDR, CHAIN), ErrorCode.INVALID_PARAMS)
})

test('a row recipient outside the old reviewed set is accepted, in its row and in its array element alike', () => {
	const outside = { ...R2, to: OUTSIDE }
	const identity = parseClWithdrawRequest(body([R1, outside]), VDR, CHAIN)
	assert.equal(identity.recipients[1]!.toLowerCase(), OUTSIDE)
	assert.equal(identity.rows[1]!.to.toLowerCase(), OUTSIDE)
})

test('a malformed recipient in a row is still refused as INVALID_PARAMS', () => {
	const rows = [R1, R2].map((row) => ({ blockNumber: row.blockNumber, withdrawalIndex: row.withdrawalIndex, to: row.to, amountWei: row.amountWei.toString() }))
	rows[1] = { ...rows[1]!, to: 'not-an-address' }
	refused(() => parseClWithdrawRequest({ ...body([R1, R2]), clWithdrawRows: rows }, VDR, CHAIN), ErrorCode.INVALID_PARAMS)
})

test('a zero recipient is accepted: the signer adds no recipient rule on the CL line', () => {
	const zero = '0x0000000000000000000000000000000000000000'
	const identity = parseClWithdrawRequest(body([R1, { ...R2, to: zero }]), VDR, CHAIN)
	assert.equal(identity.rows[1]!.to, zero)
})

test('the array length differing from the row count is refused', () => {
	refused(() => parseClWithdrawRequest(body([R1], {}, [POOL, PROJECT], [R1.amountWei, R2.amountWei]), VDR, CHAIN), ErrorCode.INVALID_PARAMS)
	refused(() => parseClWithdrawRequest(body([R1, R2], {}, [POOL, PROJECT], [R1.amountWei]), VDR, CHAIN), ErrorCode.INVALID_PARAMS)
})

test('an amount that differs from its row is refused', () => {
	refused(() => parseClWithdrawRequest(body([R1, R2], {}, [POOL, PROJECT], [R1.amountWei, R2.amountWei + 1n]), VDR, CHAIN), ErrorCode.INVALID_PARAMS)
})

test('a recipient that differs from its row (swapped order) is refused', () => {
	refused(() => parseClWithdrawRequest(body([R1, R2], {}, [PROJECT, POOL]), VDR, CHAIN), ErrorCode.INVALID_PARAMS)
})

test('rows that are not strictly ascending or repeat a position are refused', () => {
	refused(() => parseClWithdrawRequest(body([R2, R1]), VDR, CHAIN), ErrorCode.INVALID_PARAMS)
	refused(() => parseClWithdrawRequest(body([R1, { ...R1 }]), VDR, CHAIN), ErrorCode.INVALID_PARAMS)
})

test('the row count must be within [1, 50]', () => {
	refused(() => parseClWithdrawRequest(body([]), VDR, CHAIN), ErrorCode.INVALID_PARAMS)
	const fifty = Array.from({ length: 50 }, (_, i): ClWithdrawRow => ({ blockNumber: 200, withdrawalIndex: i, to: POOL, amountWei: 1n }))
	assert.equal(parseClWithdrawRequest(body(fifty), VDR, CHAIN).rows.length, 50)
	const fiftyOne = Array.from({ length: 51 }, (_, i): ClWithdrawRow => ({ blockNumber: 200, withdrawalIndex: i, to: POOL, amountWei: 1n }))
	refused(() => parseClWithdrawRequest(body(fiftyOne), VDR, CHAIN), ErrorCode.INVALID_PARAMS)
})

test('an idempotencyKey that is not the business key is refused', () => {
	refused(() => parseClWithdrawRequest({ ...body([R1, R2]), idempotencyKey: 'vdr-withdraw:0x' + '11'.repeat(32) }, VDR, CHAIN), ErrorCode.INVALID_PARAMS)
})

test('calldata that is not the canonical batch encoding is refused', () => {
	const canonical = body([R1, R2]) as { data: string }
	// Trailing bytes after a valid encoding: the re-encoding check must fail even if the decoder ignores the tail.
	refused(() => parseClWithdrawRequest({ ...body([R1, R2]), data: canonical.data + '00'.repeat(32) }, VDR, CHAIN), ErrorCode.INVALID_PARAMS)
	// A single-recipient withdrawNative call is not this route.
	const single = new Interface(['function withdrawNative(address,uint256)']).encodeFunctionData('withdrawNative', [POOL, 1n])
	refused(() => parseClWithdrawRequest({ ...body([R1]), data: single }, VDR, CHAIN), ErrorCode.INVALID_PARAMS)
})

test('value other than "0", any from, and any unknown field are refused', () => {
	refused(() => parseClWithdrawRequest({ ...body([R1]), value: '1' }, VDR, CHAIN), ErrorCode.INVALID_PARAMS)
	refused(() => parseClWithdrawRequest({ ...body([R1]), from: POOL }, VDR, CHAIN), ErrorCode.INVALID_PARAMS)
	refused(() => parseClWithdrawRequest({ ...body([R1]), extra: true }, VDR, CHAIN), ErrorCode.INVALID_PARAMS)
})

test('a target other than the configured VDR is refused as policy', () => {
	refused(() => parseClWithdrawRequest({ ...body([R1]), to: OUTSIDE }, VDR, CHAIN), ErrorCode.POLICY_DENIED)
	refused(() => parseClWithdrawRequest({ ...body([R1]), chainId: 1 }, VDR, CHAIN), ErrorCode.POLICY_DENIED)
})

test('amountWei must be a positive decimal string within uint256', () => {
	for (const bad of ['0', '01', '-1', '1e3', '']) {
		refused(() => parseClWithdrawRequest(body([R1], { clWithdrawRows: [{ blockNumber: 100, withdrawalIndex: 1, to: POOL, amountWei: bad }] }), VDR, CHAIN), ErrorCode.INVALID_PARAMS)
	}
	const tooBig = ((1n << 256n)).toString()
	refused(() => parseClWithdrawRequest(body([R1], { clWithdrawRows: [{ blockNumber: 100, withdrawalIndex: 1, to: POOL, amountWei: tooBig }] }), VDR, CHAIN), ErrorCode.INVALID_PARAMS)
})

test('QUEUE_FULL is -32012, is retryable with the same key, and the waiting limit is 512', () => {
	assert.equal(ErrorCode.QUEUE_FULL, -32012)
	assert.ok(RETRYABLE_CODES.has(ErrorCode.QUEUE_FULL))
	assert.equal(CL_WITHDRAW_PENDING_MAX, 512)
})

test('a failed run is requeued only for a price wait or a pre-signing failure tagged with its own wallet', () => {
	const wallet = '0x' + '11'.repeat(20)
	assert.equal(clWithdrawRequeues(new SignerError(ErrorCode.GAS_PRICE_TOO_HIGH, 'price'), wallet), true)
	assert.equal(clWithdrawRequeues(new SignerError(ErrorCode.UPSTREAM, 'tagged', { preSignWallet: wallet }), wallet), true)
	assert.equal(clWithdrawRequeues(new SignerError(ErrorCode.UPSTREAM, 'tagged', { preSignWallet: '0x' + '22'.repeat(20) }), wallet), false)
	assert.equal(clWithdrawRequeues(new SignerError(ErrorCode.UPSTREAM, 'untagged'), wallet), false)
	assert.equal(clWithdrawRequeues(new Error('plain'), wallet), false)
})
