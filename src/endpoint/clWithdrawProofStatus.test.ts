import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { proofToStatus, withdrawProofEvents } from './clWithdrawProofStatus'
import type { WithdrawProof, WithdrawProofAnswer } from './clWithdrawSigner'

const KEY = 'vdr-withdraw:0x' + 'cd'.repeat(32)
const HASH = '0x' + 'ab'.repeat(32)
const HASH2 = '0x' + 'ef'.repeat(32)
const HASH3 = '0x' + '12'.repeat(32)
const FROM = '0x' + '11'.repeat(20)
const EPOCH = 'e'.repeat(32)
const TARGET = { lane: 'withdraw' as const, key: KEY }

/** A correlated proof read with the given fields; the rest are the minimal UNKNOWN proof. */
function proof(overrides: Partial<WithdrawProof> = {}): WithdrawProofAnswer {
	return {
		kind: 'proof',
		proof: { status: 'UNKNOWN', epoch: EPOCH, failures: [], cancelledFailures: [], gasLimitRefusal: null, ...overrides },
	}
}

const GAS_REFUSAL = { code: -32003, reason: 'gas_limit_exceeded' as const, requestFingerprint: HASH3 }
const ROUTE = { code: -32003, reason: 'route' as const }

test('each trusted status keeps its status, and only a transaction status carries its hash', () => {
	assert.deepEqual(proofToStatus(proof({ status: 'QUEUED' })), { kind: 'status', status: 'QUEUED', epoch: EPOCH })
	assert.deepEqual(proofToStatus(proof({ status: 'SIGNING' })), { kind: 'status', status: 'SIGNING', epoch: EPOCH })
	assert.deepEqual(proofToStatus(proof({ status: 'SENT', hash: HASH, from: FROM, nonce: 1 })), { kind: 'status', status: 'SENT', epoch: EPOCH, hash: HASH })
	assert.deepEqual(proofToStatus(proof({ status: 'MINED', hash: HASH, from: FROM, nonce: 1 })), { kind: 'status', status: 'MINED', epoch: EPOCH, hash: HASH })
	assert.deepEqual(proofToStatus(proof({ status: 'STUCK', hash: HASH, from: FROM, nonce: 1 })), { kind: 'status', status: 'STUCK', epoch: EPOCH, hash: HASH })
})

test('an UNKNOWN proof with no verdict is a resend; its refusal is carried', () => {
	assert.deepEqual(proofToStatus(proof()), { kind: 'status', status: 'UNKNOWN', epoch: EPOCH })
	assert.deepEqual(proofToStatus(proof({ refusal: ROUTE })), { kind: 'status', status: 'UNKNOWN', epoch: EPOCH, refusal: ROUTE })
})

test('an UNKNOWN proof with failure hashes is REVERTED, with its last failure hash, since a proof has no REVERTED', () => {
	assert.deepEqual(proofToStatus(proof({ failures: [HASH, HASH2] })), { kind: 'status', status: 'REVERTED', epoch: EPOCH, hash: HASH2 })
})

test('a proof with two verdict fields at once is UNKNOWN_UNTRUSTED, and so is a last failure or an untrusted status', () => {
	const untrusted = { kind: 'status', status: 'UNKNOWN_UNTRUSTED', epoch: EPOCH }
	assert.deepEqual(proofToStatus(proof({ refusal: ROUTE, failures: [HASH] })), untrusted)
	assert.deepEqual(proofToStatus(proof({ refusal: ROUTE, gasLimitRefusal: GAS_REFUSAL })), untrusted)
	assert.deepEqual(proofToStatus(proof({ gasLimitRefusal: GAS_REFUSAL, failures: [HASH] })), untrusted)
	assert.deepEqual(proofToStatus(proof({ status: 'UNKNOWN', lastFailure: { reason: 'x', at: 1 } })), untrusted)
	assert.deepEqual(proofToStatus(proof({ status: 'UNKNOWN_UNTRUSTED' })), untrusted)
})

test('a gas-limit refusal alone is no verdict on the key: unavailable with the class restructure', () => {
	assert.deepEqual(proofToStatus(proof({ gasLimitRefusal: GAS_REFUSAL })), { kind: 'unavailable', reason: 'gas_limit_exceeded', category: 'restructure' })
})

test('an unavailable read passes through with its reason and class', () => {
	const read: WithdrawProofAnswer = { kind: 'unavailable', reason: 'proof: socket reset', category: 'counted' }
	assert.deepEqual(proofToStatus(read), { kind: 'unavailable', reason: 'proof: socket reset', category: 'counted' })
})

test('the events of a trusted in-flight status are a trusted read, and of a resend none', () => {
	assert.deepEqual(withdrawProofEvents(TARGET, proof({ status: 'SENT', hash: HASH, from: FROM, nonce: 1 })), [{ type: 'trustedRead', target: TARGET }])
	assert.deepEqual(withdrawProofEvents(TARGET, proof()), [])
})

test('an UNKNOWN proof with failure hashes counts them once each as terminal failures of the key, and is not a trusted read', () => {
	const events = withdrawProofEvents(TARGET, proof({ failures: [HASH], cancelledFailures: [HASH, HASH2] }))
	assert.deepEqual(events, [{ type: 'terminalFailures', parent: { lane: 'withdraw', key: KEY }, hashes: [HASH, HASH2] }])
})

test('a last failure, or an untrusted proof, is a signer fault at once and counts no failure', () => {
	assert.deepEqual(withdrawProofEvents(TARGET, proof({ lastFailure: { reason: 'simulation failed', at: 1 }, failures: [HASH] })).map((e) => e.type), ['fault'])
	assert.deepEqual(withdrawProofEvents(TARGET, proof({ refusal: ROUTE, failures: [HASH] })).map((e) => e.type), ['fault'])
})

test('a gas-limit refusal takes no event on the withdraw lane, and an unavailable read keeps its class', () => {
	assert.deepEqual(withdrawProofEvents(TARGET, proof({ gasLimitRefusal: GAS_REFUSAL })), [])
	assert.deepEqual(withdrawProofEvents(TARGET, { kind: 'unavailable', reason: 'gas', category: 'restructure' }), [])
	const counted = withdrawProofEvents(TARGET, { kind: 'unavailable', reason: 'proof: socket reset', category: 'counted' })
	assert.deepEqual(counted.map((e) => e.type), ['failure'])
})

test('the reporter reads the withdraw status through the proof, and no longer calls the status method', () => {
	const src = readFileSync(path.join(__dirname, 'validatorClRewardPayoutReporter.ts'), 'utf8')
	const start = src.indexOf('async function statusWithdrawBatch')
	assert.ok(start >= 0, 'statusWithdrawBatch is in the reporter')
	const body = src.slice(start, src.indexOf('\n}\n', start))
	assert.match(body, /readClWithdrawProof\(/)
	assert.match(body, /withdrawProofEvents\(/)
	assert.match(body, /proofToStatus\(read\)/)
	assert.doesNotMatch(body, /statusClWithdraw\(/)
	assert.doesNotMatch(src, /\bstatusClWithdraw\b/, 'the reporter imports no status method')
})
