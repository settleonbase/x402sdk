/**
 * The daemon's transport
 * to the signer for cl-withdraw-v1.
 *
 * - The offer is one signed admission on the CL payment TLS route (sendAuthenticatedClPayment, the settle path's route). The body carries
 *   exactly the fields the signer's parseClWithdrawRequest accepts. The reply is classed by the signer reply table shared with the
 *   settlement lane (vdrPayoutSigner.ts), then read as the engine's outcome: ACCEPTED, waiting, a refusal with its reason, a deterministic
 *   rejection, or unknown.
 * - The status is one local Unix socket read (signer_getClWithdraw, with the daemon's trusted Unix client).
 * Parsing and classifying are pure. A reply that is not a correlated JSON-RPC answer is unknown, never a refusal.
 */
import { ethers } from 'ethers'
import { withdrawRequest } from './clWithdrawBatch'
import type { WithdrawIntentRecord } from './clWithdrawIntents'
import type { WithdrawOfferOutcome, WithdrawRefusalReason, WithdrawSignerStatus, WithdrawStatusAnswer, WithdrawStatusRefusal } from './clWithdrawEngine'
import { ClScopeStoppedError, sendAuthenticatedClPayment, type ClPaymentHttps } from './clPaymentHttps'
import {
	callClJobRpc,
	ClSignerReplyError,
	classifySignerError,
	parseClTerminalResult,
	postClOffer,
	probeReplyOfTerminal,
	signerFaultCategory,
	statusErrorClass,
	type ClOfferReply,
	type ClOfferSend,
	type ClTerminalReply,
	type SignerReplyCategory,
} from './vdrPayoutSigner'
import { gatedSignerIo, SignerStandbyRefused } from './clSignerStandbyRuntime'
import { isProofTransportFailure, type OfferReply } from './clSignerReplyMap'

export const CL_WITHDRAW_ADMISSION_VERSION = 'cl-withdraw-v1'
export const CL_WITHDRAW_STATUS_METHOD = 'signer_getClWithdraw'
const SEND_METHOD = 'signer_sendTransaction'
/** Wallet-signer ErrorCode values this module reads (errors.ts). */
const LOCKED = -32001
const POLICY_DENIED = -32003
/** GAS_PRICE_TOO_HIGH: the gas price is above the cap, nothing signed. The gas class (see vdrPayoutSigner.ts). */
const GAS_PRICE_TOO_HIGH = -32006
const QUEUE_FULL = -32012
/** The unknown method: a rejection that holds the intent (the signer does not know the method, so no batch can be read). */
const UNKNOWN_METHOD = -32601
const HASH32 = /^0x[0-9a-f]{64}$/
const EPOCH = /^[0-9a-f]{32}$/
const STATUSES: ReadonlySet<string> = new Set(['QUEUED', 'SIGNING', 'SENT', 'MINED', 'REVERTED', 'STUCK', 'UNKNOWN', 'UNKNOWN_UNTRUSTED'])
const REFUSAL_REASONS: ReadonlySet<string> = new Set<WithdrawRefusalReason>(['stop', 'route', 'policy', 'key_conflict'])
/** The statuses that carry the transaction hash. */
const WITH_HASH: ReadonlySet<string> = new Set(['SENT', 'MINED', 'REVERTED', 'STUCK'])
const STATUS_REQUIRED = ['admissionVersion', 'epoch', 'paymentKey', 'status']
const STATUS_ALLOWED = [...STATUS_REQUIRED, 'hash', 'blockHash', 'from', 'nonce', 'blockNumber', 'refusal']

/**
 * The class of one admission reply. A reply that is not a correlated answer has no code: its class is counted, and its reason is in message.
 */
/** `terminal` is set only for a five-field answer (addendum 2208 D.1): SETTLED, FAILED or PENDING, with its reason. */
export type OfferReplyClass = { category: SignerReplyCategory; code: number | null; message: string; reason: unknown; terminal?: ClTerminalReply; stopped?: true; written?: true }

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Bind both attempts and the reply to one snapshot, even if the caller later updates its record. */
function prepareWithdrawOffer(record: WithdrawIntentRecord, keyArray: string, vdr: string) {
	const { params, fingerprint } = withdrawRequest(record, keyArray, vdr)
	if (record.first && (record.first.canonical !== JSON.stringify(params) || record.first.fingerprint !== fingerprint))
		throw new Error('WITHDRAW_FIRST_REQUEST_MISMATCH')
	const body = (id: string) => Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method: SEND_METHOD, params }), 'utf8')
	return { key: params.idempotencyKey, fingerprint, body }
}

export function clWithdrawAdmissionBody(record: WithdrawIntentRecord, keyArray: string, vdr: string, id: string): Buffer {
	return prepareWithdrawOffer(record, keyArray, vdr).body(id)
}

/**
 * The withdraw lane's outcome of one reply. The shared table's class decides the batch's rows: return_rows sends them back (returned). Then,
 * by code: QUEUE_FULL and LOCKED wait; the unknown method is a rejection; POLICY_DENIED waits on reason stop, refuses on route, policy or no
 * reason, and is a rejection on any other reason; every other code, the rate limit included, is unknown with its code and message. A reply
 * without a code stays unknown, with its reason.
 */
function legacyWithdrawOutcome(cls: OfferReplyClass): WithdrawOfferOutcome {
	if (cls.category === 'accepted') return { kind: 'accepted' }
	const { code, message, reason } = cls
	if (code === null) return { kind: 'unknown', reason: message }
	if (code === QUEUE_FULL || code === LOCKED) return { kind: 'waiting' }
	if (cls.category === 'return_rows') return { kind: 'returned', code, message, reason: typeof reason === 'string' ? reason : null }
	if (code === UNKNOWN_METHOD) return { kind: 'rejected', code, message }
	if (code === POLICY_DENIED) {
		if (reason === undefined) return { kind: 'refused', code, message, reason: null }
		if (reason === 'stop') return { kind: 'waiting' }
		if (reason === 'route' || reason === 'policy') return { kind: 'refused', code, message, reason }
		return { kind: 'rejected', code, message }
	}
	if (code === GAS_PRICE_TOO_HIGH) return { kind: 'gas', code, message }
	return { kind: 'unknown', reason: 'rpc_error code=' + code + ' ' + message.slice(0, 120) }
}

const notCorrelated = (message: string): OfferReplyClass => ({ category: 'counted', code: null, message, reason: undefined })

/**
 * Classes one admission reply. ACCEPTED with the same key is accepted. An error is classed by the shared table (vdrPayoutSigner.ts). A
 * generation conflict (-32002) is generation_retry, and counted once it has been retried. Every other reply, including any other error, is
 * counted: the record stays OPEN and nothing about it changes.
 */
export function classifyClWithdrawReply(raw: string, id: string, key: string, retried = false, expectedFingerprint?: string): OfferReplyClass {
	let reply: unknown
	try {
		reply = JSON.parse(raw)
	} catch {
		return notCorrelated('malformed_json')
	}
	if (!isRecord(reply) || reply.jsonrpc !== '2.0' || reply.id !== id) return notCorrelated('uncorrelated_reply')
	if (Object.hasOwn(reply, 'error')) {
		if (Object.hasOwn(reply, 'result')) return notCorrelated('contradictory_reply')
		const error = reply.error
		const code = isRecord(error) ? error.code : undefined
		if (!isRecord(error) || typeof code !== 'number' || !Number.isInteger(code)) return notCorrelated('rpc_error_shape')
		const message = typeof error.message === 'string' ? error.message : ''
		return classifySignerError(code, message, error.data, retried)
	}
	const result = reply.result
	if (!isRecord(result)) return notCorrelated('invalid_result')
	if (result.paymentKey !== key || typeof expectedFingerprint !== 'string' || !HASH32.test(expectedFingerprint) ||
		result.requestFingerprint !== expectedFingerprint) {
		return notCorrelated('acceptance_mismatch')
	}
	let terminal: ClTerminalReply
	try {
		terminal = parseClTerminalResult(result, CL_WITHDRAW_ADMISSION_VERSION, { paymentKey: key, requestFingerprint: expectedFingerprint })
	} catch {
		// The old four-field ACCEPTED and any other shape are not an answer to this request: counted, never a success.
		return notCorrelated('invalid_result')
	}
	// SETTLED is the only success. FAILED and PENDING keep their reason in `terminal`; the port maps them, and the engine sees them as unknown.
	if (terminal.status === 'SETTLED') return { category: 'accepted', code: null, message: '', reason: undefined, terminal }
	return { category: 'counted', code: null, message: terminal.reason, reason: terminal.reason, terminal }
}

/** Classifies one admission reply as the withdraw engine's outcome. See classifyClWithdrawReply for the class. */
export function classifyClWithdrawOffer(raw: string, id: string, key: string, retried = false, expectedFingerprint?: string): WithdrawOfferOutcome {
	return legacyWithdrawOutcome(classifyClWithdrawReply(raw, id, key, retried, expectedFingerprint))
}

/**
 * The class of one signer status read, by the status rows of the table. A status that cannot be read is counted, unless its read already
 * carries a class (a refused status request). An UNKNOWN status with no refusal is a resend; its refusal decides the rest (route or policy:
 * lane; stop: counted; key_conflict: return; any other text: signer fault at once).
 */
export function classifyWithdrawStatusAnswer(answer: WithdrawStatusAnswer): SignerReplyCategory {
	if (answer.kind === 'unavailable') return answer.category ?? 'counted'
	switch (answer.status) {
		case 'QUEUED':
		case 'SIGNING':
		case 'SENT':
			return 'wait'
		case 'MINED':
			return 'book'
		case 'REVERTED':
			return 'resend_counted'
		case 'STUCK':
			// A STUCK status waits. It is not a lane fault and is not counted as a failure.
			return 'wait'
		case 'UNKNOWN_UNTRUSTED':
			return 'signer_at_once'
		case 'UNKNOWN': {
			const refusal = answer.refusal
			if (!refusal) return 'resend'
			if (refusal.reason === 'route' || refusal.reason === 'policy') return 'lane_at_once'
			if (refusal.reason === 'stop') return 'counted'
			if (refusal.reason === 'key_conflict') return 'return_rows'
			// The isolation refusal of the signer's second gate arrives as {code -32003, reason other, detail 'isolated'} only: the rows return.
			if (refusal.code === -32003 && refusal.reason === 'other' && refusal.detail === 'isolated') return 'return_rows'
			return 'signer_at_once'
		}
		default:
			return 'signer_at_once'
	}
}

/**
 * The refusal an UNKNOWN status may carry: exactly {code, reason}, with reason a string of at most 200
 * characters. The four known reasons keep their meaning. Any other text is `other`: it counts like an ordinary UNKNOWN, and its text (control
 * characters blanked) is kept for the alert. The signer's own text is free (signer service.ts: data.reason, else the message).
 */
function parseRefusal(raw: unknown): WithdrawStatusRefusal {
	if (!isRecord(raw) || Object.keys(raw).sort().join() !== 'code,reason') throw new Error('status refusal is malformed')
	if (!Number.isInteger(raw.code) || typeof raw.reason !== 'string' || Array.from(raw.reason).length > 200) throw new Error('status refusal is malformed')
	const code = raw.code as number
	if (REFUSAL_REASONS.has(raw.reason)) return { code, reason: raw.reason as WithdrawRefusalReason }
	return { code, reason: 'other', detail: raw.reason.replace(/[\u0000-\u001f\u007f]/g, ' ') }
}

/**
 * Parses one signer status reply. A correlated error answer is thrown as a class by the status table, so the caller reads its class.
 * Any other defect throws, so the caller reads the answer as unavailable: a status is never guessed. The hash,
 * from and nonce of an UNKNOWN status are not read.
 */
export function parseClWithdrawStatus(raw: string, id: string, key: string): Extract<WithdrawStatusAnswer, { kind: 'status' }> {
	const refused = statusErrorClass(raw, id)
	if (refused) throw new ClSignerReplyError(refused)
	const reply: unknown = JSON.parse(raw)
	if (!isRecord(reply) || reply.jsonrpc !== '2.0' || reply.id !== id || Object.hasOwn(reply, 'error') || !isRecord(reply.result)) {
		throw new Error('status reply is not a correlated result')
	}
	const result = reply.result
	const fields = Object.keys(result)
	if (!STATUS_REQUIRED.every((field) => fields.includes(field)) || fields.some((field) => !STATUS_ALLOWED.includes(field))) {
		throw new Error('status fields are not the signer status')
	}
	if (result.admissionVersion !== CL_WITHDRAW_ADMISSION_VERSION || result.paymentKey !== key) throw new Error('status identity mismatch')
	if (typeof result.epoch !== 'string' || !EPOCH.test(result.epoch)) throw new Error('status epoch is malformed')
	if (typeof result.status !== 'string' || !STATUSES.has(result.status)) throw new Error('status value is unknown')
	const status = result.status as WithdrawSignerStatus
	if (result.refusal !== undefined && status !== 'UNKNOWN') throw new Error('status refusal is given only for UNKNOWN')
	const refusal = result.refusal === undefined ? undefined : parseRefusal(result.refusal)
	const refusalField = refusal ? { refusal } : {}
	if (!WITH_HASH.has(status)) return { kind: 'status', status, epoch: result.epoch, ...refusalField }
	if (typeof result.hash !== 'string' || !HASH32.test(result.hash)) throw new Error('status hash is missing')
	return { kind: 'status', status, epoch: result.epoch, hash: result.hash, ...refusalField }
}

/**
 * Offers one record over the given send function. The admission is posted under a new id; a generation conflict is retried once through the
 * whole send (a new generation, a new id, a new signature). A transport failure after the request left is unknown.
 */
export async function offerClWithdrawVia(
	send: ClOfferSend,
	keyArray: string,
	vdr: string,
	record: WithdrawIntentRecord,
	onLeave?: () => void,
	observe?: (cls: OfferReplyClass) => Promise<void> | void,
	signal?: AbortSignal,
): Promise<WithdrawOfferOutcome> {
	let offer: ClOfferReply
	let request: ReturnType<typeof prepareWithdrawOffer>
	try {
		request = prepareWithdrawOffer(record, keyArray, vdr)
		offer = await postClOffer(send, 'withdraw', request.key, request.body, onLeave, signal)
	} catch (e) {
		// A standby refusal is no signer answer: nothing left, so nothing is observed or counted. It reaches the caller as it is.
		if (e instanceof SignerStandbyRefused) throw e
		// A transport failure is a counted answer with no code. The observer is awaited before the outcome is returned.
		// A stopped scope (generation null) is flagged: the port defers it and it is not counted (addendum 2208 ruling 3).
		const message = (e as Error).message
		// A failure after the TLS handshake (written) is flagged: the port returns unknown on both lanes (PM-02 item 2).
		const written = (e as { clTls?: { written?: boolean } } | null)?.clTls?.written === true
		await observe?.({
			category: 'counted', code: null, message, reason: undefined,
			...(e instanceof ClScopeStoppedError ? { stopped: true as const } : {}),
			...(written ? { written: true as const } : {}),
		})
		return { kind: 'unknown', reason: 'transport: ' + message }
	}
	const cls = classifyClWithdrawReply(offer.raw, offer.id, request.key, offer.retried, request.fingerprint)
	await observe?.(cls)
	return legacyWithdrawOutcome(cls)
}

/**
 * Offers one record over the signed CL payment route. A transport failure after the request left is unknown. `onLeave` is called once the
 * request is about to leave (the lease's markPostLeaving).
 */
export async function offerClWithdraw(
	payment: ClPaymentHttps | undefined,
	keyArray: string,
	vdr: string,
	record: WithdrawIntentRecord,
	standby: () => boolean,
	onLeave?: () => void,
	observe?: (cls: OfferReplyClass) => Promise<void> | void,
	signal?: AbortSignal,
): Promise<WithdrawOfferOutcome> {
	if (!payment) return { kind: 'unknown', reason: 'guarded_payment_unavailable' }
	const guarded: ClPaymentHttps = payment
	// Every non-probe admission leaves through the gate: in a signer fault standby it is refused before the request is written.
	const io = gatedSignerIo((body, beforePost, requestSignal) => sendAuthenticatedClPayment(guarded, body, beforePost, requestSignal), standby)
	return offerClWithdrawVia(io.send, keyArray, vdr, record, onLeave, observe, signal)
}

/** The probe port of the withdraw route: exempt from the standby gate, used only by the standby driver's probes. */
export function withdrawProbeSend(payment: ClPaymentHttps, standby: () => boolean): ClOfferSend {
	return gatedSignerIo((body, beforePost, signal) => sendAuthenticatedClPayment(payment, body, beforePost, signal), standby).probe
}

/**
 * One probe POST of a withdraw admission, classed by the shared table. Nothing is thrown: the answer, or a transport failure, is the result.
 * A probe never reports to the lane; the standby driver takes the class as its probe result.
 */
export async function postClWithdrawProbe(send: ClOfferSend, keyArray: string, vdr: string, record: WithdrawIntentRecord, onLeave?: () => void, signal?: AbortSignal): Promise<OfferReply> {
	let offer: ClOfferReply
	let request: ReturnType<typeof prepareWithdrawOffer>
	try {
		request = prepareWithdrawOffer(record, keyArray, vdr)
		offer = await postClOffer(send, 'withdraw', request.key, request.body, onLeave, signal)
	} catch (error) {
		return { category: signerFaultCategory(error), code: null, reason: undefined }
	}
	if (signal?.aborted) return { category: 'counted', code: null, reason: undefined }
	const cls = classifyClWithdrawReply(offer.raw, offer.id, request.key, offer.retried, request.fingerprint)
	// Addendum 2208 item 3: a five-field answer maps through the one probe table shared with the settlement probe.
	if (cls.terminal) {
		const mapped = probeReplyOfTerminal(cls.terminal)
		return { category: mapped.category, code: null, reason: mapped.reason }
	}
	return { category: cls.category, code: cls.code, reason: cls.reason }
}

/**
 * Reads the signer's local status of one key over its Unix socket. Unavailable on any failure, never a guessed status. A refused status
 * request keeps its class (the status table), so the caller never reads it as rows.
 */
export async function statusClWithdraw(socketPath: string | undefined, key: string): Promise<WithdrawStatusAnswer> {
	if (!socketPath) return { kind: 'unavailable', reason: 'signer_socket_not_configured' }
	try {
		return await callClJobRpc(socketPath, CL_WITHDRAW_STATUS_METHOD, { paymentKey: key }, (raw, id) => parseClWithdrawStatus(raw, id, key), 2_000)
	} catch (e) {
		return { kind: 'unavailable', reason: 'status: ' + (e as Error).message, category: signerFaultCategory(e) }
	}
}

/** The signer's proof method for one withdraw key (service.ts getClWithdrawProof). It carries the failure hashes that the status method does not. */
export const CL_WITHDRAW_PROOF_METHOD = 'signer_getClWithdrawProof'
/** The largest proof answer the daemon reads: the signer caps its body at 15 KiB. */
export const CL_WITHDRAW_PROOF_MAX_BYTES = 15 * 1024
/** The statuses the proof answers. REVERTED is not one: a reverted key answers UNKNOWN with its failure hashes. */
const PROOF_STATUSES: ReadonlySet<string> = new Set(['QUEUED', 'SIGNING', 'SENT', 'MINED', 'STUCK', 'UNKNOWN', 'UNKNOWN_UNTRUSTED'])
const PROOF_REQUIRED = ['admissionVersion', 'paymentKey', 'epoch', 'status', 'gasLimitRefusal', 'failures', 'cancelledFailures']
const PROOF_ALLOWED = [...PROOF_REQUIRED, 'lastFailure', 'hash', 'from', 'nonce', 'refusal']
const ADDRESS = /^0x[0-9a-fA-F]{40}$/

export type WithdrawProof = {
	status: 'QUEUED' | 'SIGNING' | 'SENT' | 'MINED' | 'STUCK' | 'UNKNOWN' | 'UNKNOWN_UNTRUSTED'
	epoch: string
	failures: readonly string[]
	cancelledFailures: readonly string[]
	gasLimitRefusal: { code: number; reason: 'gas_limit_exceeded'; requestFingerprint: string } | null
	lastFailure?: { reason: string; at: number }
	hash?: string
	from?: string
	nonce?: number
	refusal?: WithdrawStatusRefusal
}

/**
 * `transport: true` is present only when the read failed with no signer answer at all (isProofTransportFailure, clSignerReplyMap.ts).
 * The withdraw lane's events take it as observation (clWithdrawProofStatus.ts). Its absence means nothing: every other failure keeps its class.
 */
export type WithdrawProofAnswer = { kind: 'proof'; proof: WithdrawProof } | { kind: 'unavailable'; reason: string; category: SignerReplyCategory; transport?: true }

function proofHashes(value: unknown, name: string): string[] {
	if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && HASH32.test(item))) throw new Error(`proof ${name} is malformed`)
	return [...value]
}

function proofGasLimitRefusal(value: unknown): WithdrawProof['gasLimitRefusal'] {
	if (value === null) return null
	if (!isRecord(value) || Object.keys(value).sort().join() !== 'code,reason,requestFingerprint') throw new Error('proof gas-limit refusal is malformed')
	if (!Number.isInteger(value.code) || value.reason !== 'gas_limit_exceeded' || typeof value.requestFingerprint !== 'string' || !HASH32.test(value.requestFingerprint)) {
		throw new Error('proof gas-limit refusal is malformed')
	}
	return { code: value.code as number, reason: 'gas_limit_exceeded', requestFingerprint: value.requestFingerprint }
}

/**
 * Parses one correlated proof answer, strictly: every required field, no field outside the allow-list, the identity and the epoch, a status the proof
 * answers, and each optional field only where its status allows it. A correlated error answer is thrown as its class (the status table), so a
 * signer without the method (-32601) is a signer fault at once. Any other defect throws, and the caller reads the answer as unavailable.
 */
export function parseClWithdrawProof(raw: string, id: string, key: string): WithdrawProof {
	if (Buffer.byteLength(raw, 'utf8') > CL_WITHDRAW_PROOF_MAX_BYTES) throw new Error('proof answer exceeds its size limit')
	const refused = statusErrorClass(raw, id)
	if (refused) throw new ClSignerReplyError(refused)
	const reply: unknown = JSON.parse(raw)
	if (!isRecord(reply) || reply.jsonrpc !== '2.0' || reply.id !== id || Object.hasOwn(reply, 'error') || !isRecord(reply.result)) {
		throw new Error('proof reply is not a correlated result')
	}
	const result = reply.result
	const fields = Object.keys(result)
	if (!PROOF_REQUIRED.every((field) => fields.includes(field)) || fields.some((field) => !PROOF_ALLOWED.includes(field))) {
		throw new Error('proof fields are not the signer proof')
	}
	if (result.admissionVersion !== CL_WITHDRAW_ADMISSION_VERSION || result.paymentKey !== key) throw new Error('proof identity mismatch')
	if (typeof result.epoch !== 'string' || !EPOCH.test(result.epoch)) throw new Error('proof epoch is malformed')
	if (typeof result.status !== 'string' || !PROOF_STATUSES.has(result.status)) throw new Error('proof status is unknown')
	const status = result.status as WithdrawProof['status']
	const gasLimitRefusal = proofGasLimitRefusal(result.gasLimitRefusal)
	if (gasLimitRefusal !== null && status !== 'UNKNOWN') throw new Error('proof gas-limit refusal is given only for UNKNOWN')
	if (result.refusal !== undefined && status !== 'UNKNOWN') throw new Error('proof refusal is given only for UNKNOWN')
	const proof: WithdrawProof = {
		status,
		epoch: result.epoch,
		failures: proofHashes(result.failures, 'failures'),
		cancelledFailures: proofHashes(result.cancelledFailures, 'cancelledFailures'),
		gasLimitRefusal,
	}
	if (result.refusal !== undefined) proof.refusal = parseRefusal(result.refusal)
	if (result.lastFailure !== undefined) {
		const last = result.lastFailure
		if (!isRecord(last) || Object.keys(last).sort().join() !== 'at,reason' || typeof last.reason !== 'string' || !Number.isSafeInteger(last.at)) {
			throw new Error('proof last failure is malformed')
		}
		proof.lastFailure = { reason: last.reason, at: last.at as number }
	}
	const withTransaction = status === 'SENT' || status === 'MINED' || status === 'STUCK'
	const transactionFields = result.hash !== undefined || result.from !== undefined || result.nonce !== undefined
	if (!withTransaction) {
		if (transactionFields) throw new Error('proof carries a transaction field without a transaction')
		return proof
	}
	if (typeof result.hash !== 'string' || !HASH32.test(result.hash) || typeof result.from !== 'string' || !ADDRESS.test(result.from) ||
		typeof result.nonce !== 'number' || !Number.isSafeInteger(result.nonce) || result.nonce < 0) {
		throw new Error('proof transaction fields are malformed')
	}
	proof.hash = result.hash
	proof.from = result.from
	proof.nonce = result.nonce
	return proof
}

/** Reads the signer's proof of one withdraw key over its Unix socket. Unavailable on any failure, with the class the table gives it. */
export async function readClWithdrawProof(socketPath: string | undefined, key: string): Promise<WithdrawProofAnswer> {
	if (!socketPath) return { kind: 'unavailable', reason: 'signer_socket_not_configured', category: 'counted' }
	try {
		const proof = await callClJobRpc(socketPath, CL_WITHDRAW_PROOF_METHOD, { paymentKey: key }, (raw, id) => parseClWithdrawProof(raw, id, key), 2_000, CL_WITHDRAW_PROOF_MAX_BYTES)
		return { kind: 'proof', proof }
	} catch (e) {
		const transport = isProofTransportFailure(e)
		return transport
			? { kind: 'unavailable', reason: 'proof: ' + (e as Error).message, category: signerFaultCategory(e), transport: true }
			: { kind: 'unavailable', reason: 'proof: ' + (e as Error).message, category: signerFaultCategory(e) }
	}
}
