/**
 * The daemon's cl-withdraw-v1 transport (clWithdrawSigner.ts), the shared signer reply table (vdrPayoutSigner.ts) and the lane readiness read
 * (clLaneReadiness.ts). The request body, the reply classes and the parsers are pure. The socket reads run against a local fake signer, and
 * the CL payment route runs through a scripted exchange. Synthetic values only.
 */
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { ethers } from 'ethers'
import { CL_WITHDRAW_CHAIN_ID, withdrawBusinessKey, type WithdrawBatchRow } from './clWithdrawBatch'
import { ClSubmissionPool, type SubmissionDraft, type SubmissionKey } from './clSubmissionPool'
import { finishTimedOutLease } from './clWorkerSchedule'
import { settlementRecoveryPlan } from './clSettlementRecover'
import type { WithdrawIntentRecord } from './clWithdrawIntents'
import { statusReadEvents } from './clSignerReplyMap'
import { classifyLaneReadiness, parseClLaneReadiness, readClLaneReadiness, CL_READINESS_METHOD, type ClLaneReadinessRead } from './clLaneReadiness'
import { ClScopeStoppedError, sendAuthenticatedClPaymentVia, type ClPaymentExchange, type ClPaymentHttps } from './clPaymentHttps'
import type { WithdrawOfferOutcome, WithdrawSignerStatus, WithdrawStatusAnswer, WithdrawStatusRefusal } from './clWithdrawEngine'
import {
	classifyClWithdrawOffer,
	classifyClWithdrawReply,
	classifyWithdrawStatusAnswer,
	clWithdrawAdmissionBody,
	CL_WITHDRAW_STATUS_METHOD,
	offerClWithdraw,
	offerClWithdrawVia,
	parseClWithdrawStatus,
	postClWithdrawProbe,
	statusClWithdraw,
} from './clWithdrawSigner'
import {
	buildClJobPayment,
	classifySettlementObservation,
	classifySettlementRow,
	classifySignerError,
	classifyStatusRequestError,
	clJobIdentity,
	ClSignerReplyError,
	offerMarkedLeaving,
	parseClJobAcceptance,
	parseClJobObservation,
	parseClPaymentProof,
	postClJobProbe,
	readClPaymentProof,
	readClJobPayment,
	requireGuardedSettlement,
	GUARDED_SETTLE_SELECTOR,
	sendClJobPaymentVia,
	signerFaultCategory,
	type ClJobPayment,
	type SignerReplyCategory,
} from './vdrPayoutSigner'

const VDR = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const POOL = '0x32bE583C8e778FFfC5107BF34820c2B225336201'
const PROJECT = '0x12621b7b90d2a8b1911eEA9B1755C78D7D213464'
const WALLET = '0x1111111111111111111111111111111111111111'
const EPOCH = 'e1'.repeat(16)
const GEN_A = '11111111-1111-4111-8111-111111111111'
const GEN_B = '22222222-2222-4222-8222-222222222222'
const ROWS: WithdrawBatchRow[] = [
	{ block: 2_200_000, idx: 3, to: POOL, amountWei: 5n * 10n ** 17n },
	{ block: 2_200_000, idx: 4, to: PROJECT, amountWei: 25n * 10n ** 16n },
]
const KEY = withdrawBusinessKey(CL_WITHDRAW_CHAIN_ID, VDR, ROWS)
const RECORD: WithdrawIntentRecord = { key: KEY, rows: ROWS, status: 'OPEN', unknownRun: 0, reverts: 0, revertHash: null }
const ID = 'req-1'
const expectedFingerprint = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
	['string', 'address', 'bytes'], ['test-key-array', VDR, JSON.parse(clWithdrawAdmissionBody(RECORD, 'test-key-array', VDR, ID).toString()).params.data]
))
const hashOf = (n: number) => '0x' + n.toString(16).padStart(64, '0')

test('the offer observer is awaited with the class of each answer and of a transport failure; the outcome is the same as without it', async () => {
	const idOf = (body: Buffer): string => (JSON.parse(body.toString('utf8')) as { id: string }).id
	const seen: Array<{ category: string; code: number | null }> = []
	const observe = async (cls: { category: string; code: number | null }): Promise<void> => {
		await Promise.resolve()
		seen.push({ category: cls.category, code: cls.code })
	}
	const accepted = (body: Buffer) => JSON.stringify({
		jsonrpc: '2.0', id: idOf(body),
		result: { admissionVersion: 'cl-withdraw-v1', paymentKey: RECORD.key, requestFingerprint: expectedFingerprint, status: 'SETTLED', reason: null },
	})
	assert.deepEqual(await offerClWithdrawVia(async (body) => accepted(body), 'test-key-array', VDR, RECORD, undefined, observe), { kind: 'accepted' })
	const locked = (body: Buffer) => JSON.stringify({ jsonrpc: '2.0', id: idOf(body), error: { code: -32001, message: 'locked' } })
	assert.deepEqual(await offerClWithdrawVia(async (body) => locked(body), 'test-key-array', VDR, RECORD, undefined, observe), { kind: 'waiting' })
	assert.deepEqual(await offerClWithdrawVia(async () => { throw new Error('socket closed') }, 'test-key-array', VDR, RECORD, undefined, observe), { kind: 'unknown', reason: 'transport: socket closed' })
	assert.deepEqual(seen, [
		{ category: 'accepted', code: null },
		{ category: 'counted', code: -32001 },
		{ category: 'counted', code: null },
	])
})

const dirs: string[] = []
after(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const reply = (body: Record<string, unknown>, id = ID): string => JSON.stringify({ jsonrpc: '2.0', id, ...body })
const bodyOf = (body: Buffer) => JSON.parse(body.toString('utf8')) as { id: string; params: { idempotencyKey: string } }
const withdrawAccepted = (id: string): string => reply({ result: { admissionVersion: 'cl-withdraw-v1', paymentKey: KEY, requestFingerprint: expectedFingerprint, status: 'SETTLED', reason: null } }, id)

const SETTLE_PAYMENT: ClJobPayment = buildClJobPayment({
	keyArray: 'test-key-array', to: VDR, guardianIds: [1n], amounts: [1n], eventKeys: [hashOf(7)],
	clSourceRows: [{ blockNumber: 2_200_000, withdrawalIndex: 3, beneficiary: POOL }],
})
const SETTLE_IDENTITY = clJobIdentity(SETTLE_PAYMENT)
const settleAccepted = (id: string): string => reply({ result: { admissionVersion: 'cl-job-v1', paymentKey: SETTLE_IDENTITY.paymentKey, requestFingerprint: SETTLE_IDENTITY.requestFingerprint, status: 'SETTLED', reason: null } }, id)
const settleProof = (extra: Record<string, unknown> = {}, id = ID): string => reply({ result: {
	admissionVersion: 'cl-job-v1', paymentKey: SETTLE_IDENTITY.paymentKey, requestFingerprint: SETTLE_IDENTITY.requestFingerprint,
	settlementSelector: GUARDED_SETTLE_SELECTOR, status: 'UNKNOWN', rows: [], failures: [], cancelledFailures: [], gasLimitRefusals: [], ...extra,
} }, id)
const generationConflict = (body: Buffer): string => reply({ error: { code: -32002, message: 'generation changed' } }, bodyOf(body).id)

/** The class of a refusal thrown by a parser: a signer answer keeps its class; any other failure counts. */
function thrownCategory(fn: () => unknown): SignerReplyCategory {
	try {
		fn()
	} catch (error) {
		return signerFaultCategory(error)
	}
	throw new Error('the reply was not refused')
}

type Scripted = string | Error
type RouteCall = { method: 'GET' | 'POST'; id?: string; key?: string; generation?: string }

/**
 * A scripted CL payment route. Each GET answers the next generation reply, and each POST the next answer, in turn. An Error is thrown in
 * place of the answer. Every call is recorded, with the generation header a POST carried.
 */
function scriptedRoute(gets: Scripted[], posts: Array<((body: Buffer) => string) | Error>) {
	const calls: RouteCall[] = []
	const exchange: ClPaymentExchange = async (method, _key, body, headers) => {
		if (method === 'GET') {
			calls.push({ method })
			const next = gets.shift()
			if (next === undefined) throw new Error('no generation scripted')
			if (next instanceof Error) throw next
			return next
		}
		const parsed = bodyOf(body!)
		calls.push({ method, id: parsed.id, key: parsed.params.idempotencyKey, generation: headers?.['x-conet-cl-generation'] })
		const answer = posts.shift()
		if (answer === undefined) throw new Error('no answer scripted')
		if (answer instanceof Error) throw answer
		return answer(body!)
	}
	return {
		exchange,
		gets: () => calls.filter((call) => call.method === 'GET').length,
		posts: () => calls.filter((call) => call.method === 'POST'),
	}
}

/** Two Ed25519 PEM key files with the owner-only mode the route reads. With sameKey, the request key is the TLS key again. */
function routeKeys(sameKey = false): ClPaymentHttps {
	const dir = mkdtempSync(path.join(tmpdir(), 'wpk'))
	dirs.push(dir)
	const pem = (): string => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
	const tls = path.join(dir, 'tls.pem')
	const request = path.join(dir, 'request.pem')
	const tlsPem = pem()
	writeFileSync(tls, tlsPem, { mode: 0o600 })
	writeFileSync(request, sameKey ? tlsPem : pem(), { mode: 0o600 })
	return {
		port: 1, serverName: 'cl.invalid', serverCertSha256: '0'.repeat(64),
		ca: path.join(dir, 'ca.pem'), cert: path.join(dir, 'cert.pem'), key: tls, requestKey: sameKey ? tls : request,
	}
}

const OFFER_BODY = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: ID, method: 'signer_sendTransaction', params: { idempotencyKey: KEY } }), 'utf8')

/** The class of one failed send on the route, classed the way the lanes class it. */
async function sendFailure(gets: Scripted[], posts: Array<((body: Buffer) => string) | Error>, payment: ClPaymentHttps = routeKeys()): Promise<SignerReplyCategory> {
	const route = scriptedRoute(gets, posts)
	try {
		await sendAuthenticatedClPaymentVia(route.exchange, payment, OFFER_BODY)
	} catch (error) {
		return signerFaultCategory(error)
	}
	throw new Error('the route accepted the offer; a failure was expected')
}

test('admission body: exactly the fields the signer accepts, the business key, and the rows in order', () => {
	const body = JSON.parse(clWithdrawAdmissionBody(RECORD, 'test-key-array', VDR, ID).toString('utf8')) as { id: string; method: string; params: Record<string, unknown> }
	assert.equal(body.id, ID)
	assert.equal(body.method, 'signer_sendTransaction')
	assert.deepEqual(Object.keys(body.params).sort(), ['admissionVersion', 'chainId', 'clWithdrawRows', 'data', 'idempotencyKey', 'keyArray', 'to', 'value'])
	assert.equal(body.params.admissionVersion, 'cl-withdraw-v1')
	assert.equal(body.params.chainId, CL_WITHDRAW_CHAIN_ID)
	assert.equal(body.params.to, VDR)
	assert.equal(body.params.value, '0')
	assert.equal(body.params.idempotencyKey, KEY)
	assert.deepEqual(body.params.clWithdrawRows, [
		{ blockNumber: 2_200_000, withdrawalIndex: 3, to: POOL, amountWei: String(5n * 10n ** 17n) },
		{ blockNumber: 2_200_000, withdrawalIndex: 4, to: PROJECT, amountWei: String(25n * 10n ** 16n) },
	])
	const iface = new ethers.Interface(['function withdrawNativeBatch(address[] recipients,uint256[] amounts)'])
	const [recipients, amounts] = iface.decodeFunctionData('withdrawNativeBatch', body.params.data as string)
	assert.deepEqual([...recipients], [POOL, PROJECT])
	assert.deepEqual(amounts.map((a: bigint) => a.toString()), ROWS.map((r) => r.amountWei.toString()))
})

test('a reply SETTLED requires the expected fingerprint of this request', () => {
	const ok = reply({ result: { admissionVersion: 'cl-withdraw-v1', paymentKey: KEY, requestFingerprint: expectedFingerprint, status: 'SETTLED', reason: null } })
	assert.deepEqual(classifyClWithdrawOffer(ok, ID, KEY, false, expectedFingerprint), { kind: 'accepted' })
	assert.equal(classifyClWithdrawOffer(ok, ID, KEY, false, hashOf(9)).kind, 'unknown')
	assert.equal(classifyClWithdrawOffer(ok, ID, KEY).kind, 'unknown')
})

test('QUEUE_FULL is waiting; an element refusal with no reason is a refusal without a reason; INVALID_PARAMS returns the batch; other errors are unknown', () => {
	assert.deepEqual(classifyClWithdrawOffer(reply({ error: { code: -32012, message: 'full' } }), ID, KEY), { kind: 'waiting' })
	assert.deepEqual(classifyClWithdrawOffer(reply({ error: { code: -32003, message: 'CL withdraw row recipient is outside the reviewed set' } }), ID, KEY), {
		kind: 'refused',
		code: -32003,
		message: 'CL withdraw row recipient is outside the reviewed set',
		reason: null,
	})
	// A POLICY_DENIED without data.reason is an unsigned refusal too (an older signer), not unknown.
	assert.deepEqual(classifyClWithdrawOffer(reply({ error: { code: -32003, message: 'CL withdraw does not match the configured route' } }), ID, KEY), {
		kind: 'refused', code: -32003, message: 'CL withdraw does not match the configured route', reason: null,
	})
	// INVALID_PARAMS refuses the request as a whole: its rows go back to the lane, under a new key.
	assert.deepEqual(classifyClWithdrawOffer(reply({ error: { code: -32602, message: 'CL withdraw rows must be strictly ascending' } }), ID, KEY), {
		kind: 'returned', code: -32602, message: 'CL withdraw rows must be strictly ascending', reason: null,
	})
	assert.equal(classifyClWithdrawOffer(reply({ error: { code: -32002, message: 'bad token' } }), ID, KEY).kind, 'unknown')
})

test('a reply that is not a correlated answer, or contradicts itself, or names another key, is unknown', () => {
	assert.equal(classifyClWithdrawOffer('not json', ID, KEY).kind, 'unknown')
	assert.equal(classifyClWithdrawOffer(reply({ error: { code: -32012, message: 'x' } }, 'other'), ID, KEY).kind, 'unknown', 'uncorrelated id')
	assert.equal(classifyClWithdrawOffer(reply({ result: { admissionVersion: 'cl-withdraw-v1' }, error: { code: -32012, message: 'x' } }), ID, KEY).kind, 'unknown')
	const other = reply({ result: { admissionVersion: 'cl-withdraw-v1', paymentKey: 'vdr-withdraw:0x' + 'aa'.repeat(32), requestFingerprint: hashOf(9), status: 'SETTLED', reason: null } })
	assert.equal(classifyClWithdrawOffer(other, ID, KEY).kind, 'unknown', 'acceptance names another key')
	const notAccepted = reply({ result: { admissionVersion: 'cl-withdraw-v1', paymentKey: KEY, requestFingerprint: hashOf(9), status: 'QUEUED' } })
	assert.equal(classifyClWithdrawOffer(notAccepted, ID, KEY).kind, 'unknown')
})

test('POLICY_DENIED is classified by error.data.reason: stop waits; route and policy refuse, naming an element when the message does; key_conflict and format return the batch; line and an unknown reason are rejected', () => {
	const element = 'CL withdraw array element is outside the reviewed set'
	const policyDenied = (data: unknown, message = 'denied') => reply({ error: { code: -32003, message, data } })
	// The withdraw lane keeps its outcome from before the shared table: a stop waits.
	assert.equal(classifyClWithdrawOffer(policyDenied({ reason: 'stop' }), ID, KEY).kind, 'waiting')
	// A line reason is a rejection on the withdraw lane.
	assert.deepEqual(classifyClWithdrawOffer(policyDenied({ reason: 'line' }, 'line closed'), ID, KEY), { kind: 'rejected', code: -32003, message: 'line closed' })
	assert.deepEqual(classifyClWithdrawOffer(policyDenied({ reason: 'route' }, element), ID, KEY), { kind: 'refused', code: -32003, message: element, reason: 'route' })
	assert.deepEqual(classifyClWithdrawOffer(policyDenied({ reason: 'policy' }, 'CL withdraw does not match the route'), ID, KEY), {
		kind: 'refused', code: -32003, message: 'CL withdraw does not match the route', reason: 'policy',
	}, 'a route or policy refusal that names no element is still a refusal')
	assert.deepEqual(classifyClWithdrawOffer(policyDenied({ reason: 'key_conflict' }, 'already bound to a different request'), ID, KEY), {
		kind: 'returned', code: -32003, message: 'already bound to a different request', reason: 'key_conflict',
	})
	assert.deepEqual(classifyClWithdrawOffer(policyDenied({ reason: 'format' }, 'bad format'), ID, KEY), {
		kind: 'returned', code: -32003, message: 'bad format', reason: 'format',
	})
	assert.equal(classifyClWithdrawOffer(policyDenied({ reason: 'some-future-reason' }), ID, KEY).kind, 'rejected', 'an unknown reason is a contract mismatch: held')
})

test('LOCKED waits on the withdraw lane; the parse and request errors return the batch; the unknown method is a rejection', () => {
	assert.equal(classifyClWithdrawOffer(reply({ error: { code: -32001, message: 'locked' } }), ID, KEY).kind, 'waiting')
	for (const code of [-32700, -32600]) {
		assert.deepEqual(classifyClWithdrawOffer(reply({ error: { code, message: 'x' } }), ID, KEY), { kind: 'returned', code, message: 'x', reason: null }, String(code))
	}
	assert.equal(classifyClWithdrawOffer(reply({ error: { code: -32601, message: 'x' } }), ID, KEY).kind, 'rejected')
})

test('the refusals that send the batch back are returned, every other reply keeps its outcome', () => {
	const policy = (message: string, data: unknown) => reply({ error: { code: -32003, message, data } })
	const returnedRows: Array<[string, unknown, object]> = [
		['INVALID_PARAMS', reply({ error: { code: -32602, message: 'm' } }), { kind: 'returned', code: -32602, message: 'm', reason: null }],
		['parse error', reply({ error: { code: -32700, message: 'm' } }), { kind: 'returned', code: -32700, message: 'm', reason: null }],
		['invalid request', reply({ error: { code: -32600, message: 'm' } }), { kind: 'returned', code: -32600, message: 'm', reason: null }],
		['key_conflict', policy('m',{ reason: 'key_conflict' }), { kind: 'returned', code: -32003, message: 'm', reason: 'key_conflict' }],
		['format', policy('m',{ reason: 'format' }), { kind: 'returned', code: -32003, message: 'm', reason: 'format' }],
	]
	for (const [name, raw, outcome] of returnedRows) assert.deepEqual(classifyClWithdrawOffer(raw as string, ID, KEY), outcome, name)
	const kept: Array<[string, unknown, string]> = [
		['unknown method', reply({ error: { code: -32601, message: 'm' } }), 'rejected'],
		['line', policy('m',{ reason: 'line' }), 'rejected'],
		['no reason', policy('m',undefined), 'refused'],
		['route', policy('m',{ reason: 'route' }), 'refused'],
		['policy', policy('m',{ reason: 'policy' }), 'refused'],
		['stop', policy('m',{ reason: 'stop' }), 'waiting'],
		['queue full', reply({ error: { code: -32012, message: 'm' } }), 'waiting'],
		['locked', reply({ error: { code: -32001, message: 'm' } }), 'waiting'],
	]
	for (const [name, raw, kind] of kept) assert.equal(classifyClWithdrawOffer(raw as string, ID, KEY).kind, kind, name)
})

test('an UNKNOWN status may carry its refusal {code, reason}; a refusal on any other status, or a malformed one, throws; UNKNOWN reads no hash', () => {
	const status = (fields: Record<string, unknown>) => reply({ result: { admissionVersion: 'cl-withdraw-v1', paymentKey: KEY, epoch: EPOCH, ...fields } })
	assert.deepEqual(parseClWithdrawStatus(status({ status: 'UNKNOWN', refusal: { code: -32003, reason: 'stop' } }), ID, KEY), {
		kind: 'status', status: 'UNKNOWN', epoch: EPOCH, refusal: { code: -32003, reason: 'stop' },
	})
	assert.throws(() => parseClWithdrawStatus(status({ status: 'QUEUED', refusal: { code: -32003, reason: 'stop' } }), ID, KEY), /refusal/)
	// A reason outside the four known reasons is 'other': it counts like an ordinary UNKNOWN, and its text is kept for the alert.
	assert.deepEqual(parseClWithdrawStatus(status({ status: 'UNKNOWN', refusal: { code: -32011, reason: 'send refused by test' } }), ID, KEY), {
		kind: 'status', status: 'UNKNOWN', epoch: EPOCH, refusal: { code: -32011, reason: 'other', detail: 'send refused by test' },
	})
	assert.deepEqual(parseClWithdrawStatus(status({ status: 'UNKNOWN', refusal: { code: -32011, reason: 'a\tb' } }), ID, KEY).refusal, { code: -32011, reason: 'other', detail: 'a b' }, 'control characters are blanked')
	assert.deepEqual(parseClWithdrawStatus(status({ status: 'UNKNOWN', refusal: { code: -32011, reason: 'x'.repeat(200) } }), ID, KEY).refusal, { code: -32011, reason: 'other', detail: 'x'.repeat(200) }, 'exactly 200 characters is allowed')
	assert.throws(() => parseClWithdrawStatus(status({ status: 'UNKNOWN', refusal: { code: -32011, reason: 'x'.repeat(201) } }), ID, KEY), /refusal/, 'over 200 characters is malformed')
	assert.throws(() => parseClWithdrawStatus(status({ status: 'UNKNOWN', refusal: { code: 1.5, reason: 'policy' } }), ID, KEY), /refusal/, 'the code is an integer')
	assert.throws(() => parseClWithdrawStatus(status({ status: 'UNKNOWN', refusal: { code: -32011, reason: 7 } }), ID, KEY), /refusal/, 'the reason is a string')
	assert.throws(() => parseClWithdrawStatus(status({ status: 'UNKNOWN', refusal: { code: -32003 } }), ID, KEY), /refusal/)
	assert.throws(() => parseClWithdrawStatus(status({ status: 'UNKNOWN', refusal: { code: -32003, reason: 'route', extra: 1 } }), ID, KEY), /refusal/)
	assert.deepEqual(parseClWithdrawStatus(status({ status: 'UNKNOWN', hash: hashOf(7), from: WALLET, nonce: 3 }), ID, KEY), { kind: 'status', status: 'UNKNOWN', epoch: EPOCH })
	assert.throws(() => parseClWithdrawStatus(status({ status: 'QUEUED', epoch: 'e1'.repeat(17) }), ID, KEY), /epoch/, 'the epoch is exactly 32 hex digits')
})

test('a MINED status is booked without a block number: its hash is enough, whatever block number it carries', () => {
	const status = (fields: Record<string, unknown>) => reply({ result: { admissionVersion: 'cl-withdraw-v1', paymentKey: KEY, epoch: EPOCH, ...fields } })
	assert.deepEqual(parseClWithdrawStatus(status({ status: 'MINED', hash: hashOf(1) }), ID, KEY), { kind: 'status', status: 'MINED', epoch: EPOCH, hash: hashOf(1) })
	assert.deepEqual(parseClWithdrawStatus(status({ status: 'MINED', hash: hashOf(1), blockNumber: null }), ID, KEY), { kind: 'status', status: 'MINED', epoch: EPOCH, hash: hashOf(1) })
})

test('block fields in a status are accepted and ignored: a block number or a block hash, of any value, changes nothing', () => {
	const status = (fields: Record<string, unknown>) => reply({ result: { admissionVersion: 'cl-withdraw-v1', paymentKey: KEY, epoch: EPOCH, ...fields } })
	const plain = { kind: 'status', status: 'MINED', epoch: EPOCH, hash: hashOf(1) }
	assert.deepEqual(parseClWithdrawStatus(status({ status: 'MINED', hash: hashOf(1), blockNumber: 7, blockHash: hashOf(2) }), ID, KEY), plain)
	assert.deepEqual(parseClWithdrawStatus(status({ status: 'MINED', hash: hashOf(1), blockNumber: 'not a number', blockHash: 'x' }), ID, KEY), plain, 'their values are not checked')
	assert.deepEqual(parseClWithdrawStatus(status({ status: 'QUEUED', blockNumber: null }), ID, KEY), { kind: 'status', status: 'QUEUED', epoch: EPOCH })
})

test('status: each status parses; a hashed status needs its hash; any extra or missing field, or a wrong identity, throws', () => {
	const status = (fields: Record<string, unknown>) => reply({ result: { admissionVersion: 'cl-withdraw-v1', paymentKey: KEY, epoch: EPOCH, ...fields } })
	assert.deepEqual(parseClWithdrawStatus(status({ status: 'MINED', hash: hashOf(1), blockNumber: 7 }), ID, KEY), { kind: 'status', status: 'MINED', epoch: EPOCH, hash: hashOf(1) })
	assert.deepEqual(parseClWithdrawStatus(status({ status: 'QUEUED' }), ID, KEY), { kind: 'status', status: 'QUEUED', epoch: EPOCH })
	assert.deepEqual(parseClWithdrawStatus(status({ status: 'UNKNOWN' }), ID, KEY), { kind: 'status', status: 'UNKNOWN', epoch: EPOCH })
	assert.deepEqual(parseClWithdrawStatus(status({ status: 'UNKNOWN_UNTRUSTED' }), ID, KEY), { kind: 'status', status: 'UNKNOWN_UNTRUSTED', epoch: EPOCH })
	assert.throws(() => parseClWithdrawStatus(status({ status: 'REVERTED' }), ID, KEY), /hash/)
	assert.throws(() => parseClWithdrawStatus(status({ status: 'MINED', hash: '0x1234' }), ID, KEY), /hash/)
	assert.throws(() => parseClWithdrawStatus(status({ status: 'DONE' }), ID, KEY), /unknown/)
	assert.throws(() => parseClWithdrawStatus(status({ status: 'QUEUED', secret: 'x' }), ID, KEY), /fields/)
	assert.throws(() => parseClWithdrawStatus(status({ status: 'QUEUED', epoch: 'XYZ' }), ID, KEY), /epoch/)
	assert.throws(() => parseClWithdrawStatus(reply({ result: { admissionVersion: 'cl-withdraw-v1', paymentKey: KEY, status: 'QUEUED' } }), ID, KEY), /fields/)
	assert.throws(() => parseClWithdrawStatus(reply({ result: { admissionVersion: 'cl-withdraw-v1', paymentKey: 'vdr-withdraw:0x' + 'aa'.repeat(32), epoch: EPOCH, status: 'QUEUED' } }), ID, KEY), /identity/)
	// A correlated status error is thrown as its class by the status table.
	assert.throws(() => parseClWithdrawStatus(reply({ error: { code: -32601, message: 'unknown method' } }), ID, KEY), (error: unknown) => error instanceof ClSignerReplyError && error.category === 'signer_at_once')
})

test('readiness: a complete answer parses; withdrawMaxItems is required; the field sets are exact; a zero limit, a bad address or a non-32-hex epoch throws', () => {
	const ready = (fields: Record<string, unknown>) => reply({
		result: { withdrawReady: true, fullyReady: false, epoch: EPOCH, wallets: [{ address: WALLET, roles: { admin: true, redeemAdmin: false }, balance: '1000' }], ...fields },
	})
	const parsed = parseClLaneReadiness(ready({ withdrawMaxItems: 50 }), ID)
	assert.equal(parsed.withdrawReady, true)
	assert.equal(parsed.withdrawMaxItems, 50)
	assert.equal(parsed.wallets[0]!.address, ethers.getAddress(WALLET))
	assert.throws(() => parseClLaneReadiness(ready({}), ID), /fields/, 'withdrawMaxItems absent is a malformed answer, not a null limit')
	assert.deepEqual(parseClLaneReadiness(ready({ withdrawMaxItems: 50, reasons: [], cluster: {}, expansion: {} }), ID).withdrawMaxItems, 50, 'the optional fields are allowed')
	assert.throws(() => parseClLaneReadiness(ready({ withdrawMaxItems: 50, extra: true }), ID), /fields/, 'an extra field is malformed')
	assert.throws(() => parseClLaneReadiness(ready({ withdrawMaxItems: 50, wallets: [{ address: WALLET, roles: { admin: true, redeemAdmin: false }, balance: '1', label: 'x' }] }), ID), /wallet/)
	assert.throws(() => parseClLaneReadiness(ready({ withdrawMaxItems: 50, wallets: [{ address: WALLET, roles: { admin: true }, balance: '1' }] }), ID), /roles/)
	assert.throws(() => parseClLaneReadiness(ready({ withdrawMaxItems: 50, epoch: 'e1'.repeat(17) }), ID), /epoch/, 'a 34-digit epoch is not the 32-digit form')
	assert.throws(() => parseClLaneReadiness(ready({ withdrawMaxItems: '50' }), ID), /withdrawMaxItems/)
	assert.throws(() => parseClLaneReadiness(ready({ withdrawMaxItems: 0 }), ID), /withdrawMaxItems/)
	assert.throws(() => parseClLaneReadiness(ready({ withdrawMaxItems: 50, wallets: [{ address: '0x123', roles: { admin: true, redeemAdmin: false }, balance: '1' }] }), ID), /address/)
	assert.throws(() => parseClLaneReadiness(ready({ withdrawMaxItems: 50, epoch: 'not-hex' }), ID), /epoch/)
	assert.throws(() => parseClLaneReadiness(reply({ error: { code: -32601, message: 'x' } }), ID), (error: unknown) => error instanceof ClSignerReplyError && error.category === 'signer_at_once')
})

test('without a configured socket or payment route, both reads are unavailable and nothing is sent', async () => {
	assert.deepEqual(await readClLaneReadiness(), { kind: 'unavailable', reason: 'signer_socket_not_configured' })
	assert.equal((await statusClWithdraw(undefined, KEY)).kind, 'unavailable')
	assert.equal((await statusClWithdraw('relative.sock', KEY)).kind, 'unavailable', 'a relative socket path is refused')
	assert.deepEqual(await offerClWithdraw(undefined, 'test-key-array', VDR, RECORD, () => false), { kind: 'unknown', reason: 'guarded_payment_unavailable' })
})

async function listenFake(socketPath: string, answer: (method: string, params: Record<string, unknown>, id: string) => Record<string, unknown>): Promise<http.Server> {
	const server = http.createServer((req, res) => {
		let data = ''
		req.on('data', (chunk: Buffer) => (data += chunk.toString('utf8')))
		req.on('end', () => {
			const body = JSON.parse(data) as { id: string; method: string; params: Record<string, unknown> }
			res.writeHead(200, { 'content-type': 'application/json' })
			res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, ...answer(body.method, body.params, body.id) }))
		})
	})
	await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()))
	return server
}

async function listenFakeRaw(socketPath: string, response: (body: { id: string; method: string; params: Record<string, unknown> }) => string): Promise<http.Server> {
	const server = http.createServer((req, res) => {
		let data = ''
		req.on('data', (chunk: Buffer) => (data += chunk.toString('utf8')))
		req.on('end', () => {
			const body = JSON.parse(data) as { id: string; method: string; params: Record<string, unknown> }
			const text = response(body)
			res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
			res.end(text)
		})
	})
	await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()))
	return server
}

test('legacy whole replies retain their 16 KiB bound while proof results fail closed above 15 KiB', async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-size'))
	dirs.push(dir)
	const oldSocket = path.join(dir, 'old.sock')
	const oldServer = await listenFakeRaw(oldSocket, (request) => {
		const core = JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
			admissionVersion: 'cl-job-v1', paymentKey: SETTLE_IDENTITY.paymentKey,
			requestFingerprint: SETTLE_IDENTITY.requestFingerprint, status: 'UNKNOWN', rows: [],
		} })
		const length = 15 * 1024 + 200
		return core + ' '.repeat(length - Buffer.byteLength(core))
	})
	try {
		const old = await readClJobPayment(oldSocket, SETTLE_IDENTITY, [hashOf(7)])
		assert.equal(old.status, 'UNKNOWN', 'the old whole-response ceiling remains 16 KiB')
	} finally { oldServer.close() }
	const oversizedOldSocket = path.join(dir, 'old-oversized.sock')
	const oversizedOldServer = await listenFakeRaw(oversizedOldSocket, (request) => {
		const core = JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
			admissionVersion: 'cl-job-v1', paymentKey: SETTLE_IDENTITY.paymentKey,
			requestFingerprint: SETTLE_IDENTITY.requestFingerprint, status: 'UNKNOWN', rows: [],
		} })
		const length = 16 * 1024 + 200
		return core + ' '.repeat(length - Buffer.byteLength(core))
	})
	try {
		await assert.rejects(readClJobPayment(oversizedOldSocket, SETTLE_IDENTITY, [hashOf(7)]), /oversized CL job response/)
	} finally { oversizedOldServer.close() }

	const proofSocket = path.join(dir, 'proof.sock')
	const seen: string[] = []
	const oversizedRow = { eventKey: hashOf(7), status: 'UNKNOWN', padding: 'x'.repeat(15_500) }
	const proofServer = await listenFakeRaw(proofSocket, (request) => {
		seen.push(request.method)
		return JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
			admissionVersion: 'cl-job-v1', paymentKey: SETTLE_IDENTITY.paymentKey,
			requestFingerprint: SETTLE_IDENTITY.requestFingerprint, settlementSelector: GUARDED_SETTLE_SELECTOR,
			status: 'UNKNOWN', rows: [oversizedRow], failures: [], cancelledFailures: [], gasLimitRefusals: [],
		} })
	})
	try {
		await assert.rejects(readClPaymentProof(proofSocket, SETTLE_IDENTITY, [hashOf(7)]), /oversized CL payment proof/)
		assert.deepEqual(seen, ['signer_getClPaymentProof'], 'over-limit proof is not truncated or downgraded to the old query')
	} finally { proofServer.close() }
})

test('the payment proof uses the local proof method and sends only its two identity fields', async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-proof'))
	dirs.push(dir)
	const socket = path.join(dir, 'proof.sock')
	const seen: Array<{ method: string; params: Record<string, unknown> }> = []
	const server = await listenFake(socket, (method, params) => {
		seen.push({ method, params })
		return { result: JSON.parse(settleProof()).result }
	})
	try {
		const proof = await readClPaymentProof(socket, { ...SETTLE_IDENTITY, extra: 'must not cross the wire' } as typeof SETTLE_IDENTITY, [hashOf(7)])
		assert.equal(proof.status, 'UNKNOWN')
		assert.deepEqual(seen, [{ method: 'signer_getClPaymentProof', params: {
			paymentKey: SETTLE_IDENTITY.paymentKey, requestFingerprint: SETTLE_IDENTITY.requestFingerprint,
		} }])
	} finally {
		server.close()
	}
})

test('the proof wire accepts both in-flight SIGNED row shapes', async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-proof-signed-shapes'))
	dirs.push(dir)
	const socket = path.join(dir, 'proof.sock')
	const noHashKey = hashOf(7)
	const hashKey = hashOf(8)
	const server = await listenFake(socket, () => ({ result: JSON.parse(settleProof({
		status: 'PENDING',
		rows: [
			{ eventKey: noHashKey, status: 'SIGNED' },
			{ eventKey: hashKey, status: 'SIGNED', txHash: hashOf(4) },
		],
	})).result }))
	try {
		const proof = await readClPaymentProof(socket, SETTLE_IDENTITY, [noHashKey, hashKey])
		assert.equal(proof.status, 'PENDING')
		assert.deepEqual(proof.rows, [
			{ eventKey: noHashKey, status: 'SIGNED' },
			{ eventKey: hashKey, status: 'SIGNED', txHash: hashOf(4) },
		])
	} finally { server.close() }
})

test('the proof wire accepts terminal rows without lastFailure and rejects the contradictory pair', async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-proof-terminal-failure'))
	dirs.push(dir)
	const socket = path.join(dir, 'proof.sock')
	let calls = 0
	const terminal = {
		status: 'SETTLED',
		rows: [{ eventKey: hashOf(7), status: 'PAID', txHash: hashOf(3) }],
	}
	const server = await listenFake(socket, () => {
		calls++
		return { result: JSON.parse(settleProof({
			...terminal,
			...(calls === 1 ? {} : { lastFailure: { reason: 'contradictory terminal failure', at: 1 } }),
		})).result }
	})
	try {
		const valid = await readClPaymentProof(socket, SETTLE_IDENTITY, [hashOf(7)])
		assert.equal(valid.status, 'SETTLED')
		await assert.rejects(readClPaymentProof(socket, SETTLE_IDENTITY, [hashOf(7)]), /terminal CL payment proof carries lastFailure/)
		assert.equal(calls, 2, 'both paired responses were parsed from the local proof wire')
	} finally { server.close() }
})

test('a missing payment proof method is not downgraded to the legacy status query', async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-proof-missing'))
	dirs.push(dir)
	const socket = path.join(dir, 'missing.sock')
	const seen: string[] = []
	const server = await listenFake(socket, (method) => {
		seen.push(method)
		return method === 'signer_getClPaymentProof'
			? { error: { code: -32601, message: 'method not found' } }
			: { result: { admissionVersion: 'cl-job-v1', paymentKey: SETTLE_IDENTITY.paymentKey,
				requestFingerprint: SETTLE_IDENTITY.requestFingerprint, status: 'UNKNOWN', rows: [] } }
	})
	try {
		await assert.rejects(readClPaymentProof(socket, SETTLE_IDENTITY, [hashOf(7)]),
			(error: unknown) => error instanceof ClSignerReplyError && error.code === -32601 && error.category === 'signer_at_once')
		assert.deepEqual(seen, ['signer_getClPaymentProof'])
	} finally { server.close() }
})

test('the local status socket: a MINED answer for the key is read; the method and its single parameter are the signer’s', async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'wsg'))
	dirs.push(dir)
	const socket = path.join(dir, 's.sock')
	const seen: Array<{ method: string; params: Record<string, unknown> }> = []
	const server = await listenFake(socket, (method, params) => {
		seen.push({ method, params })
		return { result: { admissionVersion: 'cl-withdraw-v1', paymentKey: KEY, epoch: EPOCH, status: 'MINED', hash: hashOf(1) } }
	})
	try {
		const answer = await statusClWithdraw(socket, KEY)
		assert.deepEqual(answer, { kind: 'status', status: 'MINED', epoch: EPOCH, hash: hashOf(1) })
		assert.deepEqual(seen, [{ method: CL_WITHDRAW_STATUS_METHOD, params: { paymentKey: KEY } }])
	} finally {
		server.close()
	}
})

test('the local status socket: a signer that answers an error is unavailable, never a guessed status', async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'wsg'))
	dirs.push(dir)
	const socket = path.join(dir, 's.sock')
	const server = await listenFake(socket, () => ({ error: { code: -32601, message: 'unknown method' } }))
	try {
		const answer = await statusClWithdraw(socket, KEY)
		assert.equal(answer.kind, 'unavailable')
	} finally {
		server.close()
	}
})

test('the readiness socket: an unimplemented method (the signer today) is unavailable, so the lanes stay closed; a complete answer is ready', async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'wsg'))
	dirs.push(dir)
	const absent = path.join(dir, 'absent.sock')
	const absentServer = await listenFake(absent, () => ({ error: { code: -32601, message: 'unknown method' } }))
	try {
		const read = await readClLaneReadiness(absent)
		assert.equal(read.kind, 'unavailable')
	} finally {
		absentServer.close()
	}
	const present = path.join(dir, 'present.sock')
	let asked = ''
	const presentServer = await listenFake(present, (method) => {
		asked = method
		return { result: { withdrawReady: true, fullyReady: true, epoch: EPOCH, wallets: [{ address: WALLET, roles: { admin: true, redeemAdmin: true }, balance: '5' }], withdrawMaxItems: 40 } }
	})
	try {
		const read = await readClLaneReadiness(present)
		assert.equal(asked, CL_READINESS_METHOD)
		assert.equal(read.kind, 'ready')
		if (read.kind === 'ready') assert.equal(read.readiness.withdrawMaxItems, 40)
	} finally {
		presentServer.close()
	}
})

test('signer refusals are classed the same on both lanes', () => {
	const element = 'CL withdraw row recipient is outside the reviewed set'
	const cases: Array<{ code: number; message: string; data?: { reason: string }; category: SignerReplyCategory }> = [
		{ code: -32003, message: 'CL withdraw does not match the configured route', data: { reason: 'route' }, category: 'lane_at_once' },
		{ code: -32003, message: element, category: 'lane_at_once' },
		{ code: -32003, message: 'already bound', data: { reason: 'key_conflict' }, category: 'return_rows' },
		{ code: -32003, message: 'bad format', data: { reason: 'format' }, category: 'return_rows' },
		{ code: -32003, message: 'line closed', data: { reason: 'line' }, category: 'line_evidence' },
		{ code: -32003, message: 'payments stopped', data: { reason: 'stop' }, category: 'counted' },
		{ code: -32003, message: 'unknown reason', data: { reason: 'some-future-reason' }, category: 'signer_at_once' },
		{ code: -32001, message: 'locked', category: 'counted' },
		{ code: -32601, message: 'unknown method', category: 'signer_at_once' },
		{ code: -32602, message: 'rows must ascend', category: 'return_rows' },
		{ code: -32011, message: 'send refused', category: 'counted' },
		{ code: -32006, message: 'over price', category: 'gas' },
		{ code: -32012, message: 'queue full', category: 'busy' },
	]
	for (const c of cases) {
		assert.equal(classifySignerError(c.code, c.message, c.data).category, c.category, 'table ' + c.code + ' ' + c.message)
		const raw = reply({ error: c.data === undefined ? { code: c.code, message: c.message } : { code: c.code, message: c.message, data: c.data } })
		assert.throws(
			() => parseClJobAcceptance(raw, ID, SETTLE_IDENTITY),
			(error: unknown) => error instanceof ClSignerReplyError && error.category === c.category && error.code === c.code &&
				error.signerMessage === c.message && error.reason === c.data?.reason,
			'the settlement lane keeps the error body: ' + c.code + ' ' + c.message
		)
		assert.equal(classifyClWithdrawReply(raw, ID, KEY).category, c.category, 'the withdraw lane: ' + c.code + ' ' + c.message)
	}
})

test('busy is not counted', () => {
	assert.equal(classifySignerError(-32012, 'queue full', undefined).category, 'busy')
	assert.equal(thrownCategory(() => parseClJobAcceptance(reply({ error: { code: -32012, message: 'queue full' } }), ID, SETTLE_IDENTITY)), 'busy')
	assert.equal(classifyStatusRequestError(-32012, 'queue full', undefined).category, 'busy')
	assert.deepEqual(classifyClWithdrawOffer(reply({ error: { code: -32012, message: 'queue full' } }), ID, KEY), { kind: 'waiting' })
	// A stop and a lock are signer faults that count. They are not busy.
	assert.equal(classifySignerError(-32001, 'payments stopped', { reason: 'stop' }).category, 'counted')
	assert.equal(classifySignerError(-32001, 'locked', undefined).category, 'counted')
	assert.equal(classifySignerError(-32003, 'payments stopped', { reason: 'stop' }).category, 'counted')
})

test('rate limit is busy in the table; the withdraw lane outcome for it stays unknown', () => {
	assert.equal(classifySignerError(-32004, 'rate limited', undefined).category, 'busy')
	assert.deepEqual(classifyClWithdrawOffer(reply({ error: { code: -32004, message: 'rate limited' } }), ID, KEY), { kind: 'unknown', reason: 'rpc_error code=-32004 rate limited' }, 'withdraw lane: unchanged')
	assert.equal(thrownCategory(() => parseClJobAcceptance(reply({ error: { code: -32004, message: 'rate limited' } }), ID, SETTLE_IDENTITY)), 'busy', 'settlement lane')
	assert.equal(classifyStatusRequestError(-32004, 'rate limited', undefined).category, 'busy', 'status read')
})

test('unlisted signer code stands by at once in the table; the withdraw lane keeps its unknown outcome', () => {
	for (const code of [-32007, -32009, -32099]) {
		assert.equal(classifySignerError(code, 'x', undefined).category, 'signer_at_once', String(code))
		assert.equal(classifyClWithdrawOffer(reply({ error: { code, message: 'x' } }), ID, KEY).kind, 'unknown', 'withdraw lane ' + code)
		assert.equal(thrownCategory(() => parseClJobAcceptance(reply({ error: { code, message: 'x' } }), ID, SETTLE_IDENTITY)), 'signer_at_once', 'settlement lane ' + code)
	}
	assert.equal(classifySignerError(-32601, 'unknown method', undefined).category, 'signer_at_once')
	assert.equal(classifySignerError(-32003, 'unknown reason', { reason: 'some-future-reason' }).category, 'signer_at_once')
})

test('refused status read never returns rows', async () => {
	const cases: Array<{ code: number; message: string; data?: { reason: string }; category: SignerReplyCategory }> = [
		{ code: -32003, message: 'already bound', data: { reason: 'key_conflict' }, category: 'signer_at_once' },
		{ code: -32003, message: 'bad format', data: { reason: 'format' }, category: 'signer_at_once' },
		{ code: -32602, message: 'rows must ascend', category: 'signer_at_once' },
		{ code: -32700, message: 'parse error', category: 'signer_at_once' },
		{ code: -32600, message: 'invalid request', category: 'signer_at_once' },
		{ code: -32601, message: 'unknown method', category: 'signer_at_once' },
		{ code: -32003, message: 'does not match the route', data: { reason: 'route' }, category: 'lane_at_once' },
		{ code: -32003, message: 'line closed', data: { reason: 'line' }, category: 'line_evidence' },
		{ code: -32003, message: 'refused', category: 'lane_at_once' },
		{ code: -32003, message: 'payments stopped', data: { reason: 'stop' }, category: 'counted' },
		{ code: -32001, message: 'locked', category: 'counted' },
		{ code: -32002, message: 'generation', category: 'counted' },
		{ code: -32011, message: 'send refused', category: 'counted' },
		{ code: -32012, message: 'queue full', category: 'busy' },
		{ code: -32004, message: 'rate limited', category: 'busy' },
	]
	for (const c of cases) {
		const raw = reply({ error: c.data === undefined ? { code: c.code, message: c.message } : { code: c.code, message: c.message, data: c.data } })
		assert.equal(classifyStatusRequestError(c.code, c.message, c.data).category, c.category, 'table ' + c.code + ' ' + c.message)
		assert.equal(thrownCategory(() => parseClJobObservation(raw, ID, SETTLE_IDENTITY, [hashOf(7)])), c.category, 'settlement status ' + c.code + ' ' + c.message)
		assert.equal(thrownCategory(() => parseClWithdrawStatus(raw, ID, KEY)), c.category, 'withdraw status ' + c.code + ' ' + c.message)
		assert.notEqual(c.category, 'return_rows')
	}
	// The socket read keeps the class of a refused status request: a key_conflict answer is a signer fault at once, never rows.
	const dir = mkdtempSync(path.join(tmpdir(), 'wsg'))
	dirs.push(dir)
	const socket = path.join(dir, 's.sock')
	const server = await listenFake(socket, () => ({ error: { code: -32003, message: 'already bound', data: { reason: 'key_conflict' } } }))
	try {
		const answer = await statusClWithdraw(socket, KEY)
		assert.equal(answer.kind, 'unavailable')
		assert.equal(classifyWithdrawStatusAnswer(answer), 'signer_at_once')
	} finally {
		server.close()
	}
})

test('status request errors keep the class of their code in the status table', () => {
	const cases: Array<{ code: number; category: SignerReplyCategory }> = [
		{ code: -32005, category: 'counted' },
		{ code: -32006, category: 'gas' },
		{ code: -32010, category: 'counted' },
		{ code: -32603, category: 'counted' },
		{ code: -32007, category: 'signer_at_once' },
		{ code: -32009, category: 'signer_at_once' },
	]
	for (const c of cases) {
		const raw = reply({ error: { code: c.code, message: 'x' } })
		assert.equal(classifyStatusRequestError(c.code, 'x', undefined).category, c.category, 'status table ' + c.code)
		assert.equal(thrownCategory(() => parseClJobObservation(raw, ID, SETTLE_IDENTITY, [hashOf(7)])), c.category, 'settlement status ' + c.code)
		assert.equal(thrownCategory(() => parseClWithdrawStatus(raw, ID, KEY)), c.category, 'withdraw status ' + c.code)
	}
})

test('settlement without a record is offered again and a signing row waits', () => {
	const answer = (result: Record<string, unknown>) => reply({ result: { admissionVersion: 'cl-job-v1', paymentKey: SETTLE_IDENTITY.paymentKey, requestFingerprint: SETTLE_IDENTITY.requestFingerprint, ...result } })
	const observe = (result: Record<string, unknown>) => parseClJobObservation(answer(result), ID, SETTLE_IDENTITY, [hashOf(7)])
	// No record: the signer answers an unknown job with no rows. The same key is offered again.
	assert.equal(classifySettlementObservation(observe({ status: 'UNKNOWN', rows: [] })), 'resend')
	// A signing row: the job is unknown and names its row. It waits; the same key is not sent again while the signer is signing.
	const signing = observe({ status: 'UNKNOWN', rows: [{ eventKey: hashOf(7), status: 'UNKNOWN' }] })
	assert.equal(classifySettlementObservation(signing), 'wait')
	assert.equal(classifySettlementRow(signing.rows[0]!), 'wait')
	// A pending job with its row signed waits.
	assert.equal(classifySettlementObservation(observe({ status: 'PENDING', rows: [{ eventKey: hashOf(7), status: 'SIGNED', txHash: hashOf(3) }] })), 'wait')
})

test('the payment proof recognizes trusted empty absence and terminal paid or skipped rows', () => {
	const unknown = parseClPaymentProof(settleProof(), ID, SETTLE_IDENTITY, [hashOf(7)])
	assert.equal(unknown.status, 'UNKNOWN')
	assert.deepEqual(unknown.rows, [])
	const mixed = parseClPaymentProof(settleProof({
		status: 'PENDING', rows: [
			{ eventKey: hashOf(7), status: 'PAID', txHash: hashOf(3) },
			{ eventKey: hashOf(8), status: 'SIGNED', txHash: hashOf(4) },
		],
	}), ID, SETTLE_IDENTITY, [hashOf(7), hashOf(8)])
	assert.deepEqual(mixed.rows.map((row) => row.status), ['PAID', 'SIGNED'], 'PENDING + SIGNED with a valid transaction hash is a legal in-flight proof')
	const untrusted = parseClPaymentProof(settleProof({
		status: 'UNKNOWN_UNTRUSTED', rows: [{ eventKey: hashOf(7), status: 'UNKNOWN' }],
	}), ID, SETTLE_IDENTITY, [hashOf(7)])
	assert.equal(untrusted.status, 'UNKNOWN_UNTRUSTED')
	assert.throws(() => parseClPaymentProof(settleProof({ settlementSelector: '0x12345678' }), ID, SETTLE_IDENTITY, [hashOf(7)]),
		(error: unknown) => error instanceof ClSignerReplyError && error.code === -32601 && error.category === 'signer_at_once')
	assert.throws(() => parseClPaymentProof(reply({ error: { code: -32601, message: 'method not found' } }), ID, SETTLE_IDENTITY, [hashOf(7)]),
		(error: unknown) => error instanceof ClSignerReplyError && error.code === -32601 && error.category === 'signer_at_once')
	assert.throws(() => parseClPaymentProof(settleProof({ status: 'SETTLED', rows: [] }), ID, SETTLE_IDENTITY, [hashOf(7)]), /empty CL payment proof/)
	assert.throws(() => parseClPaymentProof(settleProof({ status: 'SETTLED', rows: [] }), ID, SETTLE_IDENTITY, []), /empty CL payment proof/)
})

test('mismatched status fingerprint blocks payment', () => {
	let caught: unknown
	try { parseClPaymentProof(settleProof({ requestFingerprint: hashOf(99) }), ID, SETTLE_IDENTITY, [hashOf(7)]) } catch (error) { caught = error }
	assert.equal((caught as { proofCategory?: string } | undefined)?.proofCategory, 'fingerprint_mismatch')
})

test('a payment proof limits each parent to ten distinct failure hashes', () => {
	const failures = Array.from({ length: 11 }, (_, index) => hashOf(index + 100))
	assert.throws(() => parseClPaymentProof(settleProof({ failures }), ID, SETTLE_IDENTITY, [hashOf(7)]), /failure/)
})

test('terminal proof states cannot carry lastFailure', () => {
	const lastFailure = { reason: 'temporary RPC failure', at: 1 }
	assert.throws(() => parseClPaymentProof(settleProof({ status: 'SETTLED', rows: [{ eventKey: hashOf(7), status: 'PAID', txHash: hashOf(3) }], lastFailure }), ID, SETTLE_IDENTITY, [hashOf(7)]), /lastFailure/)
	assert.throws(() => parseClPaymentProof(settleProof({ status: 'PENDING', rows: [{ eventKey: hashOf(7), status: 'SKIPPED', txHash: hashOf(3) }], lastFailure }), ID, SETTLE_IDENTITY, [hashOf(7)]), /lastFailure/)
})

test('a settlement proof without gasLimitRefusals lacks the capability and is refused at once; a listed held group is kept in order, and any other shape refuses the proof', () => {
	const expected = [hashOf(7), hashOf(8)]
	const rows = [{ eventKey: hashOf(7), status: 'HELD' }, { eventKey: hashOf(8), status: 'HELD' }]
	const withoutField = JSON.parse(settleProof({ status: 'PENDING', rows })) as { result: Record<string, unknown> }
	delete withoutField.result.gasLimitRefusals
	assert.throws(() => parseClPaymentProof(JSON.stringify(withoutField), ID, SETTLE_IDENTITY, expected),
		(error: unknown) => error instanceof ClSignerReplyError && error.code === -32601 && error.category === 'signer_at_once')
	const listed = parseClPaymentProof(settleProof({ status: 'PENDING', rows, gasLimitRefusals: [{ code: -32003, reason: 'gas_limit_exceeded', eventKeys: [hashOf(8), hashOf(7)] }] }), ID, SETTLE_IDENTITY, expected)
	assert.deepEqual(listed.gasLimitRefusals, [{ code: -32003, reason: 'gas_limit_exceeded', eventKeys: [hashOf(8), hashOf(7)] }])
	const none = parseClPaymentProof(settleProof({ status: 'PENDING', rows, gasLimitRefusals: [] }), ID, SETTLE_IDENTITY, expected)
	assert.deepEqual(none.gasLimitRefusals, [], 'an empty list is the capability with nothing refused')
	assert.throws(() => parseClPaymentProof(settleProof({ status: 'PENDING', rows, gasLimitRefusals: [{ code: -32006, reason: 'gas_limit_exceeded', eventKeys: [hashOf(7)] }] }), ID, SETTLE_IDENTITY, expected), /gas-limit refusal/)
	assert.throws(() => parseClPaymentProof(settleProof({ status: 'PENDING', rows, gasLimitRefusals: [{ code: -32003, reason: 'gas_limit_exceeded', eventKeys: [] }] }), ID, SETTLE_IDENTITY, expected), /gas-limit refusal/)
	assert.throws(() => parseClPaymentProof(settleProof({ status: 'PENDING', rows, gasLimitRefusals: [{ code: -32003, reason: 'gas_limit_exceeded', eventKeys: [hashOf(9)] }] }), ID, SETTLE_IDENTITY, expected), /non-held/)
	assert.throws(() => parseClPaymentProof(settleProof({ status: 'PENDING', rows, gasLimitRefusals: [{ code: -32003, reason: 'gas_limit_exceeded', eventKeys: [hashOf(7), hashOf(7)] }] }), ID, SETTLE_IDENTITY, expected), /duplicate/)
	const paid = [{ eventKey: hashOf(7), status: 'PAID', txHash: hashOf(3) }, { eventKey: hashOf(8), status: 'HELD' }]
	assert.throws(() => parseClPaymentProof(settleProof({ status: 'PENDING', rows: paid, gasLimitRefusals: [{ code: -32003, reason: 'gas_limit_exceeded', eventKeys: [hashOf(7)] }] }), ID, SETTLE_IDENTITY, expected), /non-held/)
	assert.throws(() => parseClPaymentProof(settleProof({ status: 'PENDING', rows, gasLimitRefusals: 'none' }), ID, SETTLE_IDENTITY, expected), /gas-limit refusals/)
})

test('payment proof identity mismatches have independent structured categories', () => {
	let fingerprintError: unknown
	try { parseClPaymentProof(settleProof({ requestFingerprint: hashOf(99) }), ID, SETTLE_IDENTITY, [hashOf(7)]) } catch (error) { fingerprintError = error }
	assert.equal((fingerprintError as { proofCategory?: string } | undefined)?.proofCategory, 'fingerprint_mismatch')
	let versionError: unknown
	try { parseClPaymentProof(settleProof({ admissionVersion: 'cl-job-v2' }), ID, SETTLE_IDENTITY, [hashOf(7)]) } catch (error) { versionError = error }
	assert.equal((versionError as { proofCategory?: string } | undefined)?.proofCategory, 'version_mismatch')
})

test('the payment proof rejects unrelated, incomplete, optimistic, malformed and oversized evidence', () => {
	const expected = [hashOf(7), hashOf(8)]
	const call = (raw: string, keys = expected) => parseClPaymentProof(raw, ID, SETTLE_IDENTITY, keys)
	assert.throws(() => parseClPaymentProof(settleProof(), 'another-id', SETTLE_IDENTITY, expected), /uncorrelated/)
	assert.throws(() => call(settleProof({ requestFingerprint: hashOf(99) })), /fingerprint_mismatch/)
	assert.throws(() => call(settleProof({ extra: true })), /invalid CL payment proof/)
	assert.throws(() => call(settleProof({ rows: [{ eventKey: hashOf(9), status: 'UNKNOWN' }] })), /foreign, duplicate/)
	assert.throws(() => parseClPaymentProof(settleProof({ rows: [{ eventKey: hashOf(9), status: 'UNKNOWN' }] }), ID, SETTLE_IDENTITY, []), /foreign, duplicate/)
	assert.throws(() => call(settleProof({ rows: [
		{ eventKey: hashOf(7), status: 'UNKNOWN' }, { eventKey: hashOf(7), status: 'UNKNOWN' },
	] })), /foreign, duplicate/)
	assert.throws(() => call(settleProof({ rows: [{ eventKey: hashOf(7), status: 'UNKNOWN' }] })), /incomplete/)
	assert.throws(() => call(settleProof({ rows: [
		{ eventKey: hashOf(7), status: 'PAID', txHash: '0x1234' }, { eventKey: hashOf(8), status: 'UNKNOWN' },
	] })), /transaction hash/)
	assert.throws(() => call(settleProof({
		status: 'UNKNOWN_UNTRUSTED', rows: [
			{ eventKey: hashOf(7), status: 'PAID', txHash: hashOf(3) }, { eventKey: hashOf(8), status: 'UNKNOWN' },
		],
	})), /optimistic row evidence/)
	const oversizedKeys = Array.from({ length: 300 }, (_, index) => hashOf(index + 1_000))
	const oversizedRows = oversizedKeys.map((eventKey) => ({ eventKey, status: 'UNKNOWN' }))
	assert.throws(() => parseClPaymentProof(settleProof({ status: 'PENDING', rows: oversizedRows }), ID, SETTLE_IDENTITY, oversizedKeys), /oversized CL payment proof/)
})

test('signer that is not ready is counted', async () => {
	const notReady = (reasons: unknown[]) => parseClLaneReadiness(reply({ result: { withdrawReady: false, fullyReady: false, epoch: EPOCH, wallets: [], withdrawMaxItems: 50, reasons } }), ID)
	const readOf = (readiness: ReturnType<typeof notReady>): ClLaneReadinessRead => ({ kind: 'ready', readiness })
	// withdrawReady false counts on the withdraw lane, whatever its reasons; an unreadable answer counts too
	assert.equal(classifyLaneReadiness(readOf(notReady([])), 'withdraw'), 'counted')
	assert.equal(classifyLaneReadiness(readOf(notReady(['locked'])), 'withdraw'), 'counted')
	assert.equal(classifyLaneReadiness({ kind: 'unavailable', reason: 'readiness: timeout' }, 'withdraw'), 'counted')
	const ready = parseClLaneReadiness(reply({ result: { withdrawReady: true, fullyReady: true, epoch: EPOCH, wallets: [], withdrawMaxItems: 50 } }), ID)
	assert.equal(classifyLaneReadiness(readOf(ready), 'withdraw'), 'accepted')
	// the settlement lane is not gated by withdrawReady
	assert.equal(classifyLaneReadiness(readOf(notReady(['locked'])), 'settlement'), null)
})

test('generation conflict is retried once', async () => {
	const payment = routeKeys()
	const offer = (route: ReturnType<typeof scriptedRoute>) =>
		offerClWithdrawVia((body, beforePost) => sendAuthenticatedClPaymentVia(route.exchange, payment, body, beforePost), 'test-key-array', VDR, RECORD)

	// One conflict, then SETTLED: the whole send runs again, reading a new generation and signing under it.
	const once = scriptedRoute([JSON.stringify({ generation: GEN_A }), JSON.stringify({ generation: GEN_B })], [generationConflict, (body) => withdrawAccepted(bodyOf(body).id)])
	assert.deepEqual(await offer(once), { kind: 'accepted' })
	assert.equal(once.gets(), 2, 'the generation is read again for the retry')
	const onceSends = once.posts()
	assert.equal(onceSends.length, 2, 'one retry after the conflict')
	assert.deepEqual(onceSends.map((call) => call.generation), [GEN_A, GEN_B], 'the retry is signed under the new generation')
	assert.notEqual(onceSends[1]!.id, onceSends[0]!.id, 'the retry carries a new id')
	assert.equal(onceSends[1]!.key, KEY, 'the business key is unchanged')

	// A second conflict is not retried again.
	const twice = scriptedRoute([JSON.stringify({ generation: GEN_A }), JSON.stringify({ generation: GEN_B })], [generationConflict, generationConflict])
	assert.equal((await offer(twice)).kind, 'unknown')
	assert.equal(twice.posts().length, 2, 'a second conflict is not retried again')

	// The settlement lane retries once through the same whole send.
	const settle = scriptedRoute([JSON.stringify({ generation: GEN_A }), JSON.stringify({ generation: GEN_B })], [generationConflict, (body) => settleAccepted(bodyOf(body).id)])
	await sendClJobPaymentVia((body, beforePost) => sendAuthenticatedClPaymentVia(settle.exchange, payment, body, beforePost), SETTLE_PAYMENT)
	assert.deepEqual(settle.posts().map((call) => call.generation), [GEN_A, GEN_B], 'the settlement retry is signed under the new generation')
	assert.equal(settle.posts()[1]!.key, SETTLE_PAYMENT.idempotencyKey)

	const settleTwice = scriptedRoute([JSON.stringify({ generation: GEN_A }), JSON.stringify({ generation: GEN_B })], [generationConflict, generationConflict])
	await assert.rejects(
		() => sendClJobPaymentVia((body, beforePost) => sendAuthenticatedClPaymentVia(settleTwice.exchange, payment, body, beforePost), SETTLE_PAYMENT),
		(error: unknown) => error instanceof ClSignerReplyError && error.category === 'counted'
	)
	assert.equal(settleTwice.posts().length, 2)
})

test('a generation retry posts the same body, except its JSON-RPC id', async () => {
	const payment = routeKeys()
	const bodies: Buffer[] = []
	const route = scriptedRoute([JSON.stringify({ generation: GEN_A }), JSON.stringify({ generation: GEN_B })], [generationConflict, (body) => withdrawAccepted(bodyOf(body).id)])
	const recording: ClPaymentExchange = (method, key, body, headers) => {
		if (method === 'POST') bodies.push(Buffer.from(body!))
		return route.exchange(method, key, body, headers)
	}
	assert.deepEqual(await offerClWithdrawVia((body, beforePost) => sendAuthenticatedClPaymentVia(recording, payment, body, beforePost), 'test-key-array', VDR, RECORD), { kind: 'accepted' })
	assert.equal(bodies.length, 2, 'one retry after the conflict')
	const ids = bodies.map((body) => bodyOf(body))
	assert.notEqual(ids[0]!.id, ids[1]!.id, 'the retry carries a new id')
	assert.equal(bodies[0]!.toString('utf8').replace(ids[0]!.id, 'ID'), bodies[1]!.toString('utf8').replace(ids[1]!.id, 'ID'), 'the retry body differs only in its id')
	assert.equal(ids[1]!.params.idempotencyKey, KEY, 'the business key is unchanged')
})

test('offer is marked sent before it leaves', async () => {
	// The mark is process-wide, so each check uses keys that no earlier case has offered.
	const withdrawRecord: WithdrawIntentRecord = { ...RECORD, key: 'withdraw-mark-check-key' }
	const settlePayment = buildClJobPayment({
		keyArray: 'test-key-array', to: VDR, guardianIds: [1n], amounts: [1n], eventKeys: [hashOf(8)],
		clSourceRows: [{ blockNumber: 2_200_001, withdrawalIndex: 3, beneficiary: POOL }],
	})
	const settleIdentity = clJobIdentity(settlePayment)
	assert.equal(offerMarkedLeaving('withdraw', withdrawRecord.key), false, 'a fresh withdraw key starts unmarked')
	assert.equal(offerMarkedLeaving('settlement', settlePayment.idempotencyKey), false, 'a fresh settlement key starts unmarked')

	const atPost: boolean[] = []
	const withdrawSend = async (body: Buffer, beforePost: () => void): Promise<string> => {
		const parsed = bodyOf(body)
		beforePost()
		atPost.push(offerMarkedLeaving('withdraw', withdrawRecord.key))
		return reply({ result: { admissionVersion: 'cl-withdraw-v1', paymentKey: withdrawRecord.key, requestFingerprint: expectedFingerprint, status: 'SETTLED', reason: null } }, parsed.id)
	}
	const settleSend = async (body: Buffer, beforePost: () => void): Promise<string> => {
		const parsed = bodyOf(body)
		beforePost()
		atPost.push(offerMarkedLeaving('settlement', settlePayment.idempotencyKey))
		return reply({ result: { admissionVersion: 'cl-job-v1', paymentKey: settleIdentity.paymentKey, requestFingerprint: settleIdentity.requestFingerprint, status: 'SETTLED', reason: null } }, parsed.id)
	}
	assert.deepEqual(await offerClWithdrawVia(withdrawSend, 'test-key-array', VDR, withdrawRecord), { kind: 'accepted' })
	await sendClJobPaymentVia(settleSend, settlePayment)
	assert.deepEqual(atPost, [true, true], 'both lanes mark the offer before the request leaves')

	// A transport failure after the request left keeps the mark: the outcome is unknown, and the offer is not treated as unsent.
	const brokenRecord: WithdrawIntentRecord = { ...RECORD, key: 'withdraw-mark-broken-key' }
	const broken = async (_body: Buffer, beforePost: () => void): Promise<string> => {
		beforePost()
		throw new Error('socket hang up')
	}
	assert.equal((await offerClWithdrawVia(broken, 'test-key-array', VDR, brokenRecord)).kind, 'unknown')
	assert.equal(offerMarkedLeaving('withdraw', brokenRecord.key), true)
})

test('the offer is marked after its generation is read and before its POST, on the real route', async () => {
	const payment = routeKeys()
	const record: WithdrawIntentRecord = { ...RECORD, key: 'route-mark-sent-key' }
	const seen: Array<{ method: 'GET' | 'POST'; marked: boolean }> = []
	const route = scriptedRoute([JSON.stringify({ generation: GEN_A })], [(body) => reply({ result: { admissionVersion: 'cl-withdraw-v1', paymentKey: record.key, requestFingerprint: expectedFingerprint, status: 'SETTLED', reason: null } }, bodyOf(body).id)])
	const recording: ClPaymentExchange = (method, key, body, headers) => {
		seen.push({ method, marked: offerMarkedLeaving('withdraw', record.key) })
		return route.exchange(method, key, body, headers)
	}
	const offer = (exchange: ClPaymentExchange, offered: WithdrawIntentRecord) =>
		offerClWithdrawVia((body, beforePost) => sendAuthenticatedClPaymentVia(exchange, payment, body, beforePost), 'test-key-array', VDR, offered)
	assert.deepEqual(await offer(recording, record), { kind: 'accepted' })
	assert.deepEqual(seen, [{ method: 'GET', marked: false }, { method: 'POST', marked: true }], 'marked after the generation read and before the POST')

	// Without a generation the request never leaves, so the offer stays unmarked.
	const unread: WithdrawIntentRecord = { ...RECORD, key: 'route-mark-no-generation-key' }
	assert.equal((await offer(scriptedRoute([new Error('CL payment TLS request unavailable')], []).exchange, unread)).kind, 'unknown')
	assert.equal(offerMarkedLeaving('withdraw', unread.key), false, 'no generation, no mark')
	const stopped: WithdrawIntentRecord = { ...RECORD, key: 'route-mark-scope-stopped-key' }
	assert.equal((await offer(scriptedRoute([JSON.stringify({})], []).exchange, stopped)).kind, 'unknown')
	assert.equal(offerMarkedLeaving('withdraw', stopped.key), false, 'a stopped scope, no mark')
})

test('a stale generation fails the synchronous POST fence before the offer is marked leaving', async () => {
	const record: WithdrawIntentRecord = { ...RECORD, key: 'generation-fence-before-leaving-key' }
	let posts = 0
	const outcome = await offerClWithdrawVia(async (body, beforePost) => {
		beforePost()
		posts += 1
		return withdrawAccepted(bodyOf(body).id)
	}, 'test-key-array', VDR, record, () => { throw new Error('stale generation') })
	assert.equal(outcome.kind, 'unknown')
	assert.equal(posts, 0)
	assert.equal(offerMarkedLeaving('withdraw', record.key), false)
})

test('withdraw engine outcomes keep their kinds and reasons; the refusals that send the batch back are returned', () => {
	// Each reply keeps the outcome the withdraw engine had before the shared table. Only the log carries the class.
	const error = (code: number, message: string, data?: unknown): string => reply({ error: data === undefined ? { code, message } : { code, message, data } })
	const element = 'CL withdraw array element is outside the reviewed set'
	const cases: Array<{ name: string; raw: string; outcome: WithdrawOfferOutcome }> = [
		{ name: '-32012 QUEUE_FULL', raw: error(-32012, 'queue full'), outcome: { kind: 'waiting' } },
		{ name: '-32001 LOCKED', raw: error(-32001, 'locked'), outcome: { kind: 'waiting' } },
		{ name: '-32003 without data', raw: error(-32003, 'refused'), outcome: { kind: 'refused', code: -32003, message: 'refused', reason: null } },
		{ name: '-32003 without reason, naming an element', raw: error(-32003, element), outcome: { kind: 'refused', code: -32003, message: element, reason: null } },
		{ name: '-32003 with reason null', raw: error(-32003, 'refused', { reason: null }), outcome: { kind: 'rejected', code: -32003, message: 'refused' } },
		{ name: '-32003 stop', raw: error(-32003, 'stopped', { reason: 'stop' }), outcome: { kind: 'waiting' } },
		{ name: '-32003 route', raw: error(-32003, 'route', { reason: 'route' }), outcome: { kind: 'refused', code: -32003, message: 'route', reason: 'route' } },
		{ name: '-32003 policy', raw: error(-32003, element, { reason: 'policy' }), outcome: { kind: 'refused', code: -32003, message: element, reason: 'policy' } },
		{ name: '-32003 line', raw: error(-32003, 'line closed', { reason: 'line' }), outcome: { kind: 'rejected', code: -32003, message: 'line closed' } },
		{ name: '-32003 key_conflict', raw: error(-32003, 'bound', { reason: 'key_conflict' }), outcome: { kind: 'returned', code: -32003, message: 'bound', reason: 'key_conflict' } },
		{ name: '-32602 INVALID_PARAMS', raw: error(-32602, 'bad params'), outcome: { kind: 'returned', code: -32602, message: 'bad params', reason: null } },
		{ name: '-32700 parse error', raw: error(-32700, 'parse error'), outcome: { kind: 'returned', code: -32700, message: 'parse error', reason: null } },
		{ name: '-32600 invalid request', raw: error(-32600, 'invalid request'), outcome: { kind: 'returned', code: -32600, message: 'invalid request', reason: null } },
		{ name: '-32601 unknown method', raw: error(-32601, 'unknown method'), outcome: { kind: 'rejected', code: -32601, message: 'unknown method' } },
		{ name: '-32004 rate limit', raw: error(-32004, 'rate limited'), outcome: { kind: 'unknown', reason: 'rpc_error code=-32004 rate limited' } },
		{ name: '-32002 generation conflict', raw: error(-32002, 'generation'), outcome: { kind: 'unknown', reason: 'rpc_error code=-32002 generation' } },
		{ name: '-32006', raw: error(-32006, 'over price'), outcome: { kind: 'gas', code: -32006, message: 'over price' } },
		{ name: '-32007', raw: error(-32007, 'x'), outcome: { kind: 'unknown', reason: 'rpc_error code=-32007 x' } },
		{ name: '-32009', raw: error(-32009, 'x'), outcome: { kind: 'unknown', reason: 'rpc_error code=-32009 x' } },
		{ name: '-32011 send refused', raw: error(-32011, 'send refused'), outcome: { kind: 'unknown', reason: 'rpc_error code=-32011 send refused' } },
		{ name: 'an unlisted code', raw: error(-32099, 'x'), outcome: { kind: 'unknown', reason: 'rpc_error code=-32099 x' } },
	]
	for (const c of cases) assert.deepEqual(classifyClWithdrawOffer(c.raw, ID, KEY), c.outcome, c.name)
})

test('withdraw engine outcomes keep the data-shape and error-shape classes', () => {
	// Each shape keeps the withdraw lane's outcome: a data that is not an object refuses with reason null, a reason that is not a string is a
	// rejection, and an error that is not an object with an integer code is unknown.
	const policy = (data: unknown): string => reply({ error: { code: -32003, message: 'refused', data } })
	const refusedNoReason: WithdrawOfferOutcome = { kind: 'refused', code: -32003, message: 'refused', reason: null }
	const rejectedPolicy: WithdrawOfferOutcome = { kind: 'rejected', code: -32003, message: 'refused' }
	const shapeUnknown: WithdrawOfferOutcome = { kind: 'unknown', reason: 'rpc_error_shape' }
	const cases: Array<{ name: string; raw: string; outcome: WithdrawOfferOutcome }> = [
		{ name: 'POLICY_DENIED with an array data', raw: policy([1, 2]), outcome: refusedNoReason },
		{ name: 'POLICY_DENIED with a string data', raw: policy('stop'), outcome: refusedNoReason },
		{ name: 'POLICY_DENIED with null data', raw: policy(null), outcome: refusedNoReason },
		{ name: 'POLICY_DENIED with a numeric reason', raw: policy({ reason: 7 }), outcome: rejectedPolicy },
		{ name: 'POLICY_DENIED with an object reason', raw: policy({ reason: { route: true } }), outcome: rejectedPolicy },
		{ name: 'POLICY_DENIED with an array reason', raw: policy({ reason: ['route'] }), outcome: rejectedPolicy },
		{ name: 'an error that is an array', raw: reply({ error: [{ code: -32012, message: 'queue full' }] }), outcome: shapeUnknown },
		{ name: 'an error that is a string', raw: reply({ error: 'queue full' }), outcome: shapeUnknown },
		{ name: 'an error without a code', raw: reply({ error: { message: 'queue full' } }), outcome: shapeUnknown },
		{ name: 'an error with a string code', raw: reply({ error: { code: '-32012', message: 'queue full' } }), outcome: shapeUnknown },
		{ name: 'an error with a fractional code', raw: reply({ error: { code: 1.5, message: 'queue full' } }), outcome: shapeUnknown },
		{ name: 'an error without a message', raw: reply({ error: { code: -32011 } }), outcome: { kind: 'unknown', reason: 'rpc_error code=-32011 ' } },
		{ name: 'jsonrpc other than 2.0', raw: JSON.stringify({ jsonrpc: '1.0', id: ID, error: { code: -32012, message: 'queue full' } }), outcome: { kind: 'unknown', reason: 'uncorrelated_reply' } },
	]
	for (const c of cases) assert.deepEqual(classifyClWithdrawOffer(c.raw, ID, KEY), c.outcome, c.name)
})

test('an older signer whose settlement status has no guarded selector stands by at once', () => {
	const status = (fields: Record<string, unknown>) => reply({
		result: { admissionVersion: 'cl-job-v1', paymentKey: SETTLE_IDENTITY.paymentKey, requestFingerprint: SETTLE_IDENTITY.requestFingerprint, status: 'UNKNOWN', rows: [], ...fields },
	})
	const older = parseClJobObservation(status({}), ID, SETTLE_IDENTITY, [hashOf(7)])
	assert.equal(older.settlementSelector, undefined)
	assert.equal(thrownCategory(() => requireGuardedSettlement(older)), 'signer_at_once', 'a signer fault at once, not a count')
	const guarded = parseClJobObservation(status({ settlementSelector: GUARDED_SETTLE_SELECTOR }), ID, SETTLE_IDENTITY, [hashOf(7)])
	assert.doesNotThrow(() => requireGuardedSettlement(guarded))
})

test('a settlement status that names another selector stands by at once; a missing one is refused by the guard', () => {
	const status = (fields: Record<string, unknown>) => reply({
		result: { admissionVersion: 'cl-job-v1', paymentKey: SETTLE_IDENTITY.paymentKey, requestFingerprint: SETTLE_IDENTITY.requestFingerprint, status: 'UNKNOWN', rows: [], ...fields },
	})
	// A selector with another value is a signer fault at once, not a count.
	assert.equal(thrownCategory(() => parseClJobObservation(status({ settlementSelector: '0x12345678' }), ID, SETTLE_IDENTITY, [hashOf(7)])), 'signer_at_once', 'another selector')
	assert.equal(thrownCategory(() => parseClJobObservation(status({ settlementSelector: null }), ID, SETTLE_IDENTITY, [hashOf(7)])), 'signer_at_once', 'a null selector')
	// A missing selector keeps the old path: the status parses with no capability, and the guard refuses it at once.
	const older = parseClJobObservation(status({}), ID, SETTLE_IDENTITY, [hashOf(7)])
	assert.equal(older.settlementSelector, undefined)
	assert.equal(thrownCategory(() => requireGuardedSettlement(older)), 'signer_at_once', 'a missing selector')
})

test('locked readiness answer is accepted', () => {
	const locked = reply({ result: { withdrawReady: false, fullyReady: false, epoch: EPOCH, wallets: [], withdrawMaxItems: 50, expansion: null } })
	const parsed = parseClLaneReadiness(locked, ID)
	assert.equal(parsed.withdrawMaxItems, 50)
	assert.equal(parsed.withdrawReady, false)
	assert.throws(
		() => parseClLaneReadiness(reply({ result: { withdrawReady: false, fullyReady: false, epoch: EPOCH, wallets: [], withdrawMaxItems: 50, expansion: 'x' } }), ID),
		/expansion/,
		'a non-null expansion that is not a record is still malformed'
	)
})

test('the three class tables are asserted row by row', async () => {
	// Admission rows
	assert.equal(classifyClWithdrawOffer(withdrawAccepted(ID), ID, KEY, false, expectedFingerprint).kind, 'accepted')
	assert.equal(classifySignerError(-32012, 'queue full', undefined).category, 'busy')
	assert.equal(classifySignerError(-32004, 'rate limited', undefined).category, 'busy')
	assert.equal(classifySignerError(-32001, 'stopped', { reason: 'stop' }).category, 'counted')
	assert.equal(classifySignerError(-32001, 'locked', undefined).category, 'counted')
	assert.equal(classifySignerError(-32002, 'generation', undefined).category, 'generation_retry')
	assert.equal(classifySignerError(-32002, 'generation', undefined, true).category, 'counted')
	for (const code of [-32011, -32603, -32010, -32005]) {
		assert.equal(classifySignerError(code, 'x', undefined).category, 'counted', String(code))
	}
	assert.equal(classifySignerError(-32006, 'x', undefined).category, 'gas', 'the gas price refusal is its own class, not a counted fault')
	assert.equal(classifySignerError(-32601, 'x', undefined).category, 'signer_at_once')
	for (const code of [-32007, -32009]) assert.equal(classifySignerError(code, 'x', undefined).category, 'signer_at_once', String(code))
	assert.equal(classifySignerError(-32003, 'x', { reason: 'future' }).category, 'signer_at_once')
	assert.equal(classifySignerError(-32003, 'x', undefined).category, 'lane_at_once')
	for (const reason of ['route', 'policy']) {
		assert.equal(classifySignerError(-32003, 'x', { reason }).category, 'lane_at_once', reason)
	}
	assert.equal(classifySignerError(-32003, 'x', { reason: 'line' }).category, 'line_evidence', 'line is line evidence, not a lane refusal')
	assert.equal(classifySignerError(-32003, 'x', { reason: 'stop' }).category, 'counted')
	for (const reason of ['key_conflict', 'format']) {
		assert.equal(classifySignerError(-32003, 'x', { reason }).category, 'return_rows', reason)
	}
	for (const code of [-32602, -32700, -32600]) {
		assert.equal(classifySignerError(code, 'x', undefined).category, 'return_rows', String(code))
	}

	// Transport failures on admission, through the real send: each one is classed, not only asserted unknown
	const generation = JSON.stringify({ generation: GEN_A })
	assert.equal(await sendFailure([JSON.stringify({})], []), 'counted', 'no generation')
	assert.equal(await sendFailure([generation], [], routeKeys(true)), 'counted', 'TLS or identity refused')
	assert.equal(await sendFailure([new Error('CL payment TLS response unavailable')], []), 'counted', 'non-200, including 403')
	assert.equal(await sendFailure([new Error('CL payment TLS request timed out')], []), 'counted', 'timeout')
	assert.equal(await sendFailure([generation], [new Error('CL payment TLS response interrupted')]), 'counted', 'connection cut')
	// An answer that does not correlate
	assert.equal(thrownCategory(() => parseClJobAcceptance(reply({ result: {} }, 'someone-else'), ID, SETTLE_IDENTITY)), 'counted', 'uncorrelated answer (settlement)')
	assert.equal(classifyClWithdrawReply(reply({ result: {} }, 'someone-else'), ID, KEY).category, 'counted', 'uncorrelated answer (withdraw)')
	// A failed send after the answer is lost is unknown, and the record stays open.
	const lost = scriptedRoute([generation], [new Error('connection reset')])
	assert.equal((await offerClWithdrawVia((body, beforePost) => sendAuthenticatedClPaymentVia(lost.exchange, routeKeys(), body, beforePost), 'test-key-array', VDR, RECORD)).kind, 'unknown')

	// Withdraw status rows
	const status = (value: WithdrawSignerStatus, refusal?: WithdrawStatusRefusal): WithdrawStatusAnswer =>
		({ kind: 'status', status: value, epoch: EPOCH, ...(refusal ? { refusal } : {}) })
	assert.equal(classifyWithdrawStatusAnswer(status('QUEUED')), 'wait')
	assert.equal(classifyWithdrawStatusAnswer(status('SIGNING')), 'wait')
	assert.equal(classifyWithdrawStatusAnswer(status('SENT')), 'wait')
	assert.equal(classifyWithdrawStatusAnswer(status('MINED')), 'book')
	assert.equal(classifyWithdrawStatusAnswer(status('REVERTED')), 'resend_counted')
	assert.equal(classifyWithdrawStatusAnswer(status('STUCK')), 'wait', 'a STUCK status waits: it is not a lane fault')
	// Over any number of passes a STUCK status maps to no standby or failure event: the lane does not stand by because of it.
	for (let pass = 0; pass < 5; pass++) {
		const events = statusReadEvents({ lane: 'withdraw', key: hashOf(70) }, { category: classifyWithdrawStatusAnswer(status('STUCK')) })
		assert.deepEqual(events.filter((e) => e.type === 'fault' || e.type === 'failure'), [], 'STUCK is never a lane fault or a failure')
	}
	// No record, a displaced transaction and a refused broadcast all answer UNKNOWN with no refusal: the input has the same shape, so it is asserted once
	assert.equal(classifyWithdrawStatusAnswer(status('UNKNOWN')), 'resend', 'no record, displaced or refused broadcast')
	assert.equal(classifyWithdrawStatusAnswer(status('UNKNOWN', { code: -32003, reason: 'route' })), 'lane_at_once')
	assert.equal(classifyWithdrawStatusAnswer(status('UNKNOWN', { code: -32003, reason: 'policy' })), 'lane_at_once')
	assert.equal(classifyWithdrawStatusAnswer(status('UNKNOWN', { code: -32001, reason: 'stop' })), 'counted')
	assert.equal(classifyWithdrawStatusAnswer(status('UNKNOWN', { code: -32003, reason: 'key_conflict' })), 'return_rows')
	assert.equal(classifyWithdrawStatusAnswer(status('UNKNOWN', { code: -32011, reason: 'other', detail: 'simulation failed' })), 'signer_at_once')
	assert.equal(classifyWithdrawStatusAnswer(status('UNKNOWN_UNTRUSTED')), 'signer_at_once')
	assert.equal(classifyWithdrawStatusAnswer({ kind: 'unavailable', reason: 'socket' }), 'counted', 'status unreadable on both lanes')
	assert.equal(classifyWithdrawStatusAnswer({ kind: 'unavailable', reason: 'status: rate limited', category: 'busy' }), 'busy', 'status request busy')

	// Settlement status rows
	assert.equal(classifySettlementObservation({ status: 'UNKNOWN', rows: [] }), 'resend', 'no record')
	assert.equal(classifySettlementObservation({ status: 'UNKNOWN', rows: [{ eventKey: hashOf(1), status: 'UNKNOWN' }] }), 'wait', 'signing')
	assert.equal(classifySettlementObservation({ status: 'PENDING', rows: [] }), 'wait')
	assert.equal(classifySettlementRow({ status: 'PENDING' }), 'wait')
	assert.equal(classifySettlementRow({ status: 'SIGNED' }), 'wait')
	assert.equal(classifySettlementRow({ status: 'PAID' }), 'book')
	assert.equal(classifySettlementRow({ status: 'SKIPPED' }), 'skip_alert')
	// Jobs that are not HELD: proof unavailable, with lastFailure, or an untrusted log (the HELD classes have their own tests below)
	assert.equal(classifySettlementObservation({ status: 'SETTLED', proofUnavailable: true, rows: [{ eventKey: hashOf(1), status: 'PAID' }] }), 'lane_at_once', 'proof unavailable')
	assert.equal(classifySettlementObservation({ status: 'UNKNOWN', rows: [], lastFailure: { code: -32011 } }), 'signer_at_once', 'with lastFailure')
	assert.equal(classifySettlementObservation({ status: 'UNKNOWN_UNTRUSTED', rows: [] }), 'signer_at_once', 'untrusted log')
})

test('a HELD reply is a fault of this signer line: the line stands by and the row is not resent', () => {
	assert.equal(classifySettlementRow({ status: 'HELD', reason: 'reverted' }), 'lane_at_once', 'a reverted row stands the line by at once')
	assert.equal(classifySettlementRow({ status: 'HELD' }), 'lane_at_once', 'a HELD row with no reason')
	assert.equal(classifySettlementObservation({ status: 'HELD', rows: [] }), 'lane_at_once', 'a HELD job with no rows')
	assert.equal(classifySettlementObservation({ status: 'HELD', reason: 'reverted', rows: [] }), 'lane_at_once', 'a HELD job, reverted')
})

test('a displaced transaction (HELD with cancelled) is resent under the same key and content', () => {
	assert.equal(classifySettlementRow({ status: 'HELD', reason: 'cancelled' }), 'resend', 'the original transaction was displaced')
	assert.equal(classifySettlementObservation({ status: 'HELD', reason: 'cancelled', rows: [] }), 'resend', 'a displaced job')
})

test('a displacement is answered resend at each count; the three-in-a-row standby is not yet in the classifier', () => {
	// The rule: the same key displaced three times in a row counts as three chain failures and stands the line by. The classifier is
	// stateless and sees one answer at a time, so it answers resend for each; no count is kept anywhere on the settlement path.
	for (let n = 1; n <= 3; n += 1) assert.equal(classifySettlementRow({ status: 'HELD', reason: 'cancelled' }), 'resend', `displacement ${n}`)
})

test('a status refusal of format or line is read as other; key_conflict keeps its meaning', () => {
	const read = (fields: Record<string, unknown>) => parseClWithdrawStatus(reply({ result: { admissionVersion: 'cl-withdraw-v1', paymentKey: KEY, epoch: EPOCH, ...fields } }), ID, KEY)
	const format = read({ status: 'UNKNOWN', refusal: { code: -32003, reason: 'format' } })
	assert.deepEqual(format.refusal, { code: -32003, reason: 'other', detail: 'format' })
	assert.equal(classifyWithdrawStatusAnswer(format), 'signer_at_once')
	assert.deepEqual(read({ status: 'UNKNOWN', refusal: { code: -32003, reason: 'line' } }).refusal, { code: -32003, reason: 'other', detail: 'line' })
	const conflict = read({ status: 'UNKNOWN', refusal: { code: -32003, reason: 'key_conflict' } })
	assert.deepEqual(conflict.refusal, { code: -32003, reason: 'key_conflict' })
	assert.equal(classifyWithdrawStatusAnswer(conflict), 'return_rows')
})

test('a status that carries a hash is unreadable without one, for each of the four', () => {
	const read = (status: string) => reply({ result: { admissionVersion: 'cl-withdraw-v1', paymentKey: KEY, epoch: EPOCH, status } })
	for (const status of ['SENT', 'MINED', 'REVERTED', 'STUCK']) {
		assert.throws(() => parseClWithdrawStatus(read(status), ID, KEY), /hash/, status)
	}
})

test('the status table never returns rows: a refused status request of any reason is not a return', () => {
	for (const [code, data] of [[-32602, undefined], [-32700, undefined], [-32600, undefined], [-32003, { reason: 'key_conflict' }], [-32003, { reason: 'format' }]] as const) {
		assert.notEqual(classifyStatusRequestError(code, 'm', data).category, 'return_rows', String(code) + ' ' + JSON.stringify(data))
	}
})

test('an aborted generation GET cannot proceed to a stale POST; the next pass can post once', async () => {
	const payment = routeKeys()
	const controller = new AbortController()
	let releaseGeneration!: () => void
	let generationRead!: () => void
	const generationStarted = new Promise<void>((resolve) => { generationRead = resolve })
	const delayedGeneration = new Promise<void>((resolve) => { releaseGeneration = resolve })
	let posts = 0
	let firstGeneration = true
	const exchange: ClPaymentExchange = async (method, _key, _body) => {
		if (method === 'GET') {
			if (firstGeneration) {
				firstGeneration = false
				generationRead()
				await delayedGeneration // Deliberately ignore abort, then return as a late socket implementation might.
				return JSON.stringify({ generation: GEN_A })
			}
			return JSON.stringify({ generation: GEN_B })
		}
		posts += 1
		return settleAccepted(bodyOf(_body!).id)
	}
	const send = sendClJobPaymentVia(
		(body, beforePost, signal) => sendAuthenticatedClPaymentVia(exchange, payment, body, beforePost, signal),
		SETTLE_PAYMENT,
		undefined,
		controller.signal,
	)
	await generationStarted
	controller.abort()
	releaseGeneration()
	await assert.rejects(send, /aborted/)
	assert.equal(posts, 0, 'the old generation never crosses the POST fence')
	await sendClJobPaymentVia(
		(body, beforePost, signal) => sendAuthenticatedClPaymentVia(exchange, payment, body, beforePost, signal),
		SETTLE_PAYMENT,
	)
	assert.equal(posts, 1, 'the next generation acquires a fresh lease and posts once')
})

test('a POST already handed off is aborted once and is never resent under the same run', async () => {
	const payment = routeKeys()
	const controller = new AbortController()
	let posts = 0
	let postStarted!: () => void
	const posted = new Promise<void>((resolve) => { postStarted = resolve })
	const exchange: ClPaymentExchange = async (method, _key, _body, _headers, signal) => {
		if (method === 'GET') return JSON.stringify({ generation: GEN_A })
		posts += 1
		postStarted()
		await new Promise<void>((_resolve, reject) => {
			signal?.addEventListener('abort', () => reject(new Error('CL payment request aborted')), { once: true })
		})
		return settleAccepted(ID)
	}
	const send = sendClJobPaymentVia(
		(body, beforePost, signal) => sendAuthenticatedClPaymentVia(exchange, payment, body, beforePost, signal),
		SETTLE_PAYMENT,
		undefined,
		controller.signal,
	)
	await posted
	controller.abort()
	await assert.rejects(send, /aborted/)
	assert.equal(posts, 1, 'an unknown POST stays observing for proof reconciliation')
})

test('settlement POST timeout stays observing across proof rounds including UNKNOWN', async () => {
	const payment = routeKeys()
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-proof-cross-round'))
	dirs.push(dir)
	const socket = path.join(dir, 'proof.sock')
	let proofStatus = 'PENDING'
	const proofServer = await listenFake(socket, () => {
		const rows = proofStatus === 'SETTLED'
			? [{ eventKey: hashOf(7), status: 'PAID', txHash: hashOf(42) }]
			: proofStatus === 'PENDING' ? [{ eventKey: hashOf(7), status: 'SIGNED', txHash: hashOf(41) }] : []
		return { result: JSON.parse(settleProof({ status: proofStatus, rows })).result }
	})
	const pool = new ClSubmissionPool<string>()
	const submissionKey: SubmissionKey = { lane: 'settlement', paymentKey: SETTLE_IDENTITY.paymentKey, fingerprint: SETTLE_IDENTITY.requestFingerprint }
	const draft: SubmissionDraft<string> = { lane: 'settlement', route: 'cl', rowKeys: [hashOf(7)], data: 'intent', contentFingerprint: SETTLE_IDENTITY.requestFingerprint }
	assert.notEqual(pool.enqueue(draft, 0), null)
	const lease = pool.pumpOne(pool.beginRound())!
	pool.bind(lease, submissionKey)
	const controller = new AbortController()
	let leaving = false
	let posts = 0
	let postStarted!: () => void
	const posted = new Promise<void>((resolve) => { postStarted = resolve })
	const exchange: ClPaymentExchange = async (method, _key, _body, _headers, signal) => {
		if (method === 'GET') return JSON.stringify({ generation: GEN_A })
		posts += 1
		postStarted()
		await new Promise<void>((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('CL payment request aborted')), { once: true }))
		return settleAccepted(bodyOf(_body!).id)
	}
	const send = sendClJobPaymentVia((body, beforePost, signal) => sendAuthenticatedClPaymentVia(exchange, payment, body, () => {
		beforePost?.()
		pool.markPostLeaving(lease)
		leaving = true
	}, signal), SETTLE_PAYMENT, undefined, controller.signal)
	try {
		await posted
		controller.abort()
		await assert.rejects(send, /aborted/)
		finishTimedOutLease((outcome) => pool.finish(lease, outcome, 1), leaving, () => undefined)
		assert.equal(pool.pumpOne(pool.beginRound()), null, 'an uncertain POST remains observing')
		const ctx = { eventKeys: [hashOf(7)], paidKeys: [], standby: false }
		const pending = settlementRecoveryPlan(await readClPaymentProof(socket, SETTLE_IDENTITY, ctx.eventKeys), ctx)
		assert.equal(pending.kind, 'wait')
		assert.equal(posts, 1, 'PENDING proof does not duplicate the POST')
		proofStatus = 'SETTLED'
		const settled = settlementRecoveryPlan(await readClPaymentProof(socket, SETTLE_IDENTITY, ctx.eventKeys), ctx)
		assert.equal(settled.kind, 'credit')
		assert.equal(settled.complete, true)
		assert.equal(pool.observeTerminal(submissionKey, 2), true)
		assert.equal(posts, 1, 'SETTLED proof closes the original request without another POST')
		proofStatus = 'UNKNOWN'
		const unknown = settlementRecoveryPlan(await readClPaymentProof(socket, SETTLE_IDENTITY, ctx.eventKeys), ctx)
		assert.equal(unknown.kind, 'wait')
		const secondPool = new ClSubmissionPool<string>()
		secondPool.trackOutstanding(submissionKey, 3)
		assert.equal(secondPool.hydrateOutstanding(submissionKey, { ...draft, data: 'intent' }, 3), true)
		assert.equal(secondPool.requestReoffer(submissionKey, 'trusted_missing', 4), false)
		assert.equal(secondPool.pumpOne(secondPool.beginRound()), null)
		assert.equal(secondPool.depth(), 1)
		assert.equal(posts, 1)
	} finally {
		proofServer.close()
	}
})

test('addendum 2208 ruling 3: a GET answer with generation null is a stopped scope (ClScopeStoppedError), sends nothing, and is observed as stopped; other malformed GET answers stay plain errors', async () => {
	const stopped = scriptedRoute(['{"generation":null}'], [])
	await assert.rejects(sendAuthenticatedClPaymentVia(stopped.exchange, routeKeys(), OFFER_BODY), (e: unknown) => e instanceof ClScopeStoppedError)
	assert.equal(stopped.posts().length, 0)
	const extra = scriptedRoute(['{"generation":null,"note":"x"}'], [])
	await assert.rejects(sendAuthenticatedClPaymentVia(extra.exchange, routeKeys(), OFFER_BODY), (e: unknown) => !(e instanceof ClScopeStoppedError))
	const seen: unknown[] = []
	assert.deepEqual(
		await offerClWithdrawVia(async () => { throw new ClScopeStoppedError() }, 'test-key-array', VDR, RECORD, undefined, (cls) => { seen.push(cls) }),
		{ kind: 'unknown', reason: 'transport: CL payment scope is stopped (generation null)' },
	)
	assert.deepEqual(seen, [{ category: 'counted', code: null, message: 'CL payment scope is stopped (generation null)', reason: undefined, stopped: true }])
})

test('addendum 2208 ruling 3: a POLICY_DENIED with the structured reason stop is observed with its code and reason, so the port can defer it', async () => {
	const seen: Array<{ code: number | null; reason: unknown }> = []
	const stop = (body: Buffer) => JSON.stringify({ jsonrpc: '2.0', id: bodyOf(body).id, error: { code: -32003, message: 'stopped', data: { reason: 'stop' } } })
	assert.deepEqual(
		await offerClWithdrawVia(async (body) => stop(body), 'test-key-array', VDR, RECORD, undefined, (cls) => { seen.push({ code: cls.code, reason: cls.reason }) }),
		{ kind: 'waiting' },
	)
	assert.deepEqual(seen, [{ code: -32003, reason: 'stop' }])
})

/** PM-02 item 3: the one probe table. Each case is a five-field answer and the category both probes must give for it. */
const PROBE_CASES: Array<{ name: string; status: 'SETTLED' | 'FAILED' | 'PENDING'; reason: string | null; category: 'accepted' | 'wait' }> = [
	{ name: 'SETTLED', status: 'SETTLED', reason: null, category: 'accepted' },
	{ name: 'FAILED held', status: 'FAILED', reason: 'held', category: 'accepted' },
	{ name: 'PENDING timeout', status: 'PENDING', reason: 'timeout', category: 'accepted' },
	{ name: 'PENDING busy', status: 'PENDING', reason: 'busy', category: 'wait' },
]

test('PM-02 item 3: the withdraw probe maps five-field answers through the shared table (SETTLED, FAILED, PENDING/timeout accept; other PENDING waits)', async () => {
	for (const probe of PROBE_CASES) {
		const send = async (body: Buffer) => reply({ result: { admissionVersion: 'cl-withdraw-v1', paymentKey: KEY, requestFingerprint: expectedFingerprint, status: probe.status, reason: probe.reason } }, bodyOf(body).id)
		const out = await postClWithdrawProbe(send, 'test-key-array', VDR, RECORD)
		assert.equal(out.category, probe.category, probe.name)
	}
})

test('PM-02 item 3: the settlement probe maps five-field answers through the same table', async () => {
	for (const probe of PROBE_CASES) {
		const send = async (body: Buffer) => reply({ result: { admissionVersion: 'cl-job-v1', paymentKey: SETTLE_IDENTITY.paymentKey, requestFingerprint: SETTLE_IDENTITY.requestFingerprint, status: probe.status, reason: probe.reason } }, bodyOf(body).id)
		const out = await postClJobProbe(send, SETTLE_PAYMENT)
		assert.equal(out.category, probe.category, probe.name)
	}
})

test('PM-02 item 2: a withdraw transport failure after the TLS handshake is observed written; a failure before it is not', async () => {
	const seen: Array<{ category: string; written?: true }> = []
	const observe = (cls: { category: string; written?: true }) => { seen.push({ category: cls.category, ...(cls.written ? { written: cls.written } : {}) }) }
	const after = Object.assign(new Error('socket reset after handshake'), { clTls: { written: true } })
	const written = await offerClWithdrawVia(async () => { throw after }, 'test-key-array', VDR, RECORD, undefined, observe)
	assert.equal(written.kind, 'unknown')
	const before = Object.assign(new Error('refused before handshake'), { clTls: { written: false } })
	const notWritten = await offerClWithdrawVia(async () => { throw before }, 'test-key-array', VDR, RECORD, undefined, observe)
	assert.equal(notWritten.kind, 'unknown')
	assert.deepEqual(seen, [{ category: 'counted', written: true }, { category: 'counted' }])
})
