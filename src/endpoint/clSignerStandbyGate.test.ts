import assert from 'node:assert/strict'
import test from 'node:test'
import { CL_WITHDRAW_CHAIN_ID, withdrawBusinessKey, type WithdrawBatchRow } from './clWithdrawBatch'
import type { WithdrawIntentRecord } from './clWithdrawIntents'
import type { ClPaymentHttps } from './clPaymentHttps'
import type { ClPaymentProof, ClJobPayment } from './vdrPayoutSigner'
import { buildClJobPayment, GUARDED_SETTLE_SELECTOR, postClJobProbe, sendClJobPayment } from './vdrPayoutSigner'
import { offerClWithdraw, postClWithdrawProbe, type WithdrawProof } from './clWithdrawSigner'
import { withdrawProbeStatus } from './clWithdrawProofStatus'
import { settlementProbeStatus } from './clSignerProbe'
import { SignerStandbyRefused } from './clSignerStandbyRuntime'

const VDR = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const POOL = '0x32bE583C8e778FFfC5107BF34820c2B225336201'
const PROJECT = '0x12621b7b90d2a8b1911eEA9B1755C78D7D213464'
const ROWS: WithdrawBatchRow[] = [
	{ block: 2_200_000, idx: 3, to: POOL, amountWei: 5n * 10n ** 17n },
	{ block: 2_200_000, idx: 4, to: PROJECT, amountWei: 25n * 10n ** 16n },
]
const KEY = withdrawBusinessKey(CL_WITHDRAW_CHAIN_ID, VDR, ROWS)
const RECORD: WithdrawIntentRecord = { key: KEY, rows: ROWS, status: 'OPEN', unknownRun: 0, reverts: 0, revertHash: null }
const EPOCH = 'e1'.repeat(16)
const hashOf = (n: number) => '0x' + n.toString(16).padStart(64, '0')

// A guarded route that is never reached: the gate refuses before the raw send, so no socket is opened.
const GUARDED: ClPaymentHttps = {
	port: 1, serverName: 'gate.invalid', serverCertSha256: 'x', ca: 'x', cert: 'x', key: 'x', requestKey: 'x',
}

const SETTLE_PAYMENT: ClJobPayment = buildClJobPayment({
	keyArray: 'test-key-array', to: VDR, guardianIds: [1n], amounts: [1n], eventKeys: [hashOf(7)],
	clSourceRows: [{ blockNumber: 2_200_000, withdrawalIndex: 3, beneficiary: POOL }],
})

const PROOF: ClPaymentProof = { status: 'PENDING', settlementSelector: GUARDED_SETTLE_SELECTOR, rows: [], failures: [], cancelledFailures: [], gasLimitRefusals: [] }

function withdrawProof(patch: Partial<WithdrawProof>): WithdrawProof {
	return { status: 'QUEUED', epoch: EPOCH, failures: [], cancelledFailures: [], gasLimitRefusal: null, ...patch }
}

test('a settlement offer is refused in standby before any request leaves, and is not reported as a signer answer', async () => {
	const config = { socketPath: '/tmp/unused.sock', keyArray: 'test-key-array', guardedPayment: GUARDED }
	await assert.rejects(() => sendClJobPayment(config, SETTLE_PAYMENT, () => true), (error: unknown) => error instanceof SignerStandbyRefused)
})

test('a withdraw offer is refused in standby before any request leaves', async () => {
	await assert.rejects(() => offerClWithdraw(GUARDED, 'test-key-array', VDR, RECORD, () => true), (error: unknown) => error instanceof SignerStandbyRefused)
})

test('a settlement proof with no record is a resend for an intake, a wait for a status read, and a record in flight is accepted only for a POST', () => {
	const none = { ...PROOF, status: 'UNKNOWN' as const }
	assert.deepEqual(settlementProbeStatus(none, true), { category: 'resend' })
	assert.deepEqual(settlementProbeStatus(none, false), { category: 'resend' })
	assert.deepEqual(settlementProbeStatus(PROOF, true), { category: 'accepted' })
	assert.deepEqual(settlementProbeStatus(PROOF, false), { category: 'wait' })
})

test('a settlement proof with a last failure or an untrusted log is a signer fault at once', () => {
	const failed = { ...PROOF, status: 'UNKNOWN' as const, lastFailure: { reason: 'simulation failed', at: 1 } }
	assert.deepEqual(settlementProbeStatus(failed, false), { category: 'wait', lastFailure: true })
	const untrusted = { ...PROOF, status: 'UNKNOWN_UNTRUSTED' as const }
	assert.deepEqual(settlementProbeStatus(untrusted, false), { category: 'signer_at_once' })
})

test('a withdraw proof read carries its class: unavailable keeps the class, a queued record is accepted only for a POST', () => {
	assert.deepEqual(withdrawProbeStatus({ kind: 'unavailable', reason: 'gas', category: 'restructure' }, false), { category: 'restructure' })
	assert.deepEqual(withdrawProbeStatus({ kind: 'proof', proof: withdrawProof({ status: 'QUEUED' }) }, true), { category: 'accepted' })
	assert.deepEqual(withdrawProbeStatus({ kind: 'proof', proof: withdrawProof({ status: 'QUEUED' }) }, false), { category: 'wait' })
	assert.deepEqual(withdrawProbeStatus({ kind: 'proof', proof: withdrawProof({ status: 'UNKNOWN' }) }, true), { category: 'resend' })
})

test('a withdraw proof with failure hashes carries them, and a last failure is a signer fault', () => {
	const hash = hashOf(9)
	const reverted = withdrawProbeStatus({ kind: 'proof', proof: withdrawProof({ status: 'UNKNOWN', failures: [hash] }) }, false)
	assert.deepEqual(reverted, { category: 'resend_counted', hashes: [hash] })
	const failed = withdrawProbeStatus({ kind: 'proof', proof: withdrawProof({ status: 'QUEUED', lastFailure: { reason: 'x', at: 1 } }) }, true)
	assert.deepEqual(failed, { category: 'wait', lastFailure: true })
})

function reflect(fields: Record<string, unknown>): (body: Buffer) => Promise<string> {
	return async (body) => JSON.stringify({ jsonrpc: '2.0', id: (JSON.parse(body.toString('utf8')) as { id: string }).id, ...fields })
}

test('a settlement probe POST gives the class of the signer answer, and a transport failure is counted with no code', async () => {
	const line = await postClJobProbe(reflect({ error: { code: -32003, message: 'refused', data: { reason: 'line' } } }), SETTLE_PAYMENT)
	assert.equal(line.category, 'line_evidence')
	assert.equal(line.code, -32003)
	const transport = await postClJobProbe(async () => { throw new Error('socket reset') }, SETTLE_PAYMENT)
	assert.equal(transport.code, null)
})

test('a withdraw probe POST gives the class of the signer answer', async () => {
	const line = await postClWithdrawProbe(reflect({ error: { code: -32003, message: 'refused', data: { reason: 'line' } } }), 'test-key-array', VDR, RECORD)
	assert.equal(line.category, 'line_evidence')
	assert.equal(line.code, -32003)
})
