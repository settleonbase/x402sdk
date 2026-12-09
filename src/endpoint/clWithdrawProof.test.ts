import assert from 'node:assert/strict'
import test from 'node:test'
import {
	CL_WITHDRAW_PROOF_MAX_BYTES,
	CL_WITHDRAW_PROOF_METHOD,
	parseClWithdrawProof,
	readClWithdrawProof,
} from './clWithdrawSigner.js'
import { ClSignerReplyError } from './vdrPayoutSigner.js'

const KEY = 'vdr-withdraw:0x' + 'cd'.repeat(32)
const HASH = '0x' + 'ab'.repeat(32)
const OTHER_HASH = '0x' + 'ef'.repeat(32)
const FROM = '0x' + '11'.repeat(20)
const EPOCH = 'e'.repeat(32)
const ID = 'req-1'

/** The minimal proof answer for one key, before any status-specific field. */
function proofResult(overrides: Record<string, unknown> = {}, drop: readonly string[] = []): Record<string, unknown> {
	const result: Record<string, unknown> = {
		admissionVersion: 'cl-withdraw-v1',
		paymentKey: KEY,
		epoch: EPOCH,
		status: 'UNKNOWN',
		gasLimitRefusal: null,
		failures: [],
		cancelledFailures: [],
		...overrides,
	}
	for (const field of drop) delete result[field]
	return result
}

function answer(result: unknown, id = ID): string {
	return JSON.stringify({ jsonrpc: '2.0', id, result })
}

test('a SENT proof carries its transaction and no failure hashes', () => {
	const proof = parseClWithdrawProof(answer(proofResult({
		status: 'SENT', hash: HASH, from: FROM, nonce: 7,
	})), ID, KEY)
	assert.equal(proof.status, 'SENT')
	assert.equal(proof.hash, HASH)
	assert.equal(proof.from, FROM)
	assert.equal(proof.nonce, 7)
	assert.deepEqual(proof.failures, [])
	assert.equal(proof.gasLimitRefusal, null)
})

test('an UNKNOWN proof carries its failure hashes, its cancelled failures and its refusal', () => {
	const proof = parseClWithdrawProof(answer(proofResult({
		status: 'UNKNOWN',
		failures: [HASH],
		cancelledFailures: [OTHER_HASH],
		refusal: { code: -32003, reason: 'route' },
		lastFailure: { reason: 'simulation failed', at: 1_700_000_000 },
	})), ID, KEY)
	assert.deepEqual(proof.failures, [HASH])
	assert.deepEqual(proof.cancelledFailures, [OTHER_HASH])
	assert.deepEqual(proof.refusal, { code: -32003, reason: 'route' })
	assert.deepEqual(proof.lastFailure, { reason: 'simulation failed', at: 1_700_000_000 })
})

test('a gas-limit refusal is an object and goes with UNKNOWN only', () => {
	const refusal = { code: -32003, reason: 'gas_limit_exceeded', requestFingerprint: HASH }
	const proof = parseClWithdrawProof(answer(proofResult({ gasLimitRefusal: refusal })), ID, KEY)
	assert.deepEqual(proof.gasLimitRefusal, refusal)
	assert.throws(() => parseClWithdrawProof(answer(proofResult({
		status: 'SENT', gasLimitRefusal: refusal, hash: HASH, from: FROM, nonce: 1,
	})), ID, KEY), /only for UNKNOWN/)
})

test('the parser refuses an unlisted field, a missing required field and a status the proof does not answer', () => {
	assert.throws(() => parseClWithdrawProof(answer(proofResult({ blockNumber: 1 })), ID, KEY), /not the signer proof/)
	assert.throws(() => parseClWithdrawProof(answer(proofResult({}, ['failures'])), ID, KEY), /not the signer proof/)
	assert.throws(() => parseClWithdrawProof(answer(proofResult({ status: 'REVERTED' })), ID, KEY), /status is unknown/)
})

test('the parser refuses an identity, epoch or hash that does not match, and a transaction status without its transaction', () => {
	assert.throws(() => parseClWithdrawProof(answer(proofResult({ paymentKey: 'vdr-withdraw:0x' + '00'.repeat(32) })), ID, KEY), /identity mismatch/)
	assert.throws(() => parseClWithdrawProof(answer(proofResult({ epoch: 'not-an-epoch' })), ID, KEY), /epoch is malformed/)
	assert.throws(() => parseClWithdrawProof(answer(proofResult({ status: 'SENT', from: FROM, nonce: 1 })), ID, KEY), /transaction fields are malformed/)
	assert.throws(() => parseClWithdrawProof(answer(proofResult({ status: 'UNKNOWN', hash: HASH })), ID, KEY), /without a transaction/)
	assert.throws(() => parseClWithdrawProof(answer(proofResult({ failures: ['not-a-hash'] })), ID, KEY), /failures is malformed/)
})

test('the parser refuses a refusal on a status that is not UNKNOWN', () => {
	assert.throws(() => parseClWithdrawProof(answer(proofResult({
		status: 'QUEUED', refusal: { code: -32003, reason: 'route' },
	})), ID, KEY), /only for UNKNOWN/)
})

test('an answer over the size limit is refused before it is parsed', () => {
	const padded = answer(proofResult({ status: 'UNKNOWN', lastFailure: { reason: 'x'.repeat(CL_WITHDRAW_PROOF_MAX_BYTES), at: 1 } }))
	assert.throws(() => parseClWithdrawProof(padded, ID, KEY), /size limit/)
})

test('a signer without the proof method (-32601) is a signer fault at once', () => {
	const raw = JSON.stringify({ jsonrpc: '2.0', id: ID, error: { code: -32601, message: 'method not found' } })
	assert.throws(() => parseClWithdrawProof(raw, ID, KEY), (error: unknown) =>
		error instanceof ClSignerReplyError && error.category === 'signer_at_once')
})

test('the proof method has its own name, and an unconfigured socket is unavailable, never a guessed proof', async () => {
	assert.equal(CL_WITHDRAW_PROOF_METHOD, 'signer_getClWithdrawProof')
	const read = await readClWithdrawProof(undefined, KEY)
	assert.deepEqual(read, { kind: 'unavailable', reason: 'signer_socket_not_configured', category: 'counted' })
})
