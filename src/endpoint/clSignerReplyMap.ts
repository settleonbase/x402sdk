// Pure mapping from one classified signer answer to the standby driver's events (the three standby classes).
// Nothing here does I/O or keeps state. The caller reads the wire reply, classifies it with the shared table
// (vdrPayoutSigner.ts, clWithdrawSigner.ts) and passes the class, the code and the reason. The reducer
// (clSignerStandby.ts) decides what the events do; this module only says which event, if any, each answer means.
import type { ParentRef, Lane, Target } from './clSignerStandby.js'
import type { SignerEvent } from './clSignerStandbyDriver.js'
import { classifyLaneReadiness, type ClLaneReadinessRead } from './clLaneReadiness.js'
import {
	ClPaymentProofStructureError,
	ClSignerReplyError,
	signerFaultCategory,
	type ClPaymentProof,
	type SignerReplyCategory,
} from './vdrPayoutSigner.js'

/** Wallet-signer codes whose answer is a counted transport-side failure (send_failed). Every other counted code is cannot_pay. */
const SEND_FAILED_CODES: ReadonlySet<number> = new Set([-32011, -32603, -32010, -32005])

/** One admission answer: its class, its code (null when the reply was not a correlated answer) and its data reason. */
export type OfferReply = { category: SignerReplyCategory; code: number | null; reason: unknown }

/** One status read the caller has classified. `hashes` is the parent's terminal failures (failures and cancelledFailures). */
export type StatusRead = {
	category: SignerReplyCategory
	code?: number | null
	reason?: unknown
	hashes?: readonly string[]
	lastFailure?: boolean
}

/** One readiness read of a lane. `line` is true when the signer names the line as the reason it is not ready. */
export type ReadinessRead =
	| { kind: 'ready' }
	| { kind: 'unreadable'; reason: string }
	| { kind: 'not_ready'; line: boolean; reason: string }
	/** The signer does not know the readiness request: the lane stands by at once (a keyless intake fault). */
	| { kind: 'signer_at_once'; reason: string }

function describe(category: string, code: number | null | undefined, reason: unknown): string {
	return `class=${category} code=${code ?? 'none'} reason=${typeof reason === 'string' ? reason : 'none'}`
}

function parentOf(target: Target): ParentRef | null {
	return target.key === null ? null : { lane: target.lane, key: target.key }
}

/**
 * The signer's fixed isolation refusal: exactly -32003 with reason 'isolated'. Pure; it is the only answer the isolation fence gives.
 * A withdraw answer of this kind stands no lane by (its key is isolated); every other lane and every other answer is unchanged.
 */
export function isIsolatedRefusal(code: number | null | undefined, reason: unknown): boolean {
	return code === -32003 && reason === 'isolated'
}

/** The event of one admission answer. A counted answer is send_failed for a transport or a listed transport code, else cannot_pay. */
export function offerReplyEvent(target: Target, reply: OfferReply): SignerEvent | null {
	const text = describe(reply.category, reply.code, reply.reason)
	// An isolated withdraw key is not a global standby: its block stays in place on the line (the line never passes it), and no lane stands by.
	if (target.lane === 'withdraw' && isIsolatedRefusal(reply.code, reply.reason)) return null
	switch (reply.category) {
		case 'accepted':
			return target.key === null ? null : { type: 'accepted', target: { lane: target.lane, key: target.key } }
		case 'busy':
			return { type: 'busy', target }
		// A same-key resend, a wait, a book or a skip alert is not a standby: the lease waits, or is resent under its own key.
		case 'resend': case 'resend_counted': case 'wait': case 'book': case 'skip_alert':
			return null
		case 'gas': case 'generation_retry': case 'return_rows': case 'restructure':
			return null
		case 'counted': {
			const kind = reply.code === null || SEND_FAILED_CODES.has(reply.code) ? 'send_failed' : 'cannot_pay'
			return { type: 'failure', target, kind, reason: text }
		}
		case 'line_evidence':
			return { type: 'fault', fault: { mode: 'lineProofProbe', target, reason: text } }
		default:
			// lane_at_once, signer_at_once, and any class an admission answer should not carry: the line stands by at once.
			return { type: 'fault', fault: { mode: 'intakeProbe', target, reason: text } }
	}
}

/** The events of one signer status read. A read that cannot be trusted or a lastFailure is a signer fault at once. */
export function statusReadEvents(target: Target, read: StatusRead): SignerEvent[] {
	const text = describe(read.category, read.code, read.reason)
	if (read.lastFailure === true) return [{ type: 'fault', fault: { mode: 'statusProbe', target, reason: text } }]
	switch (read.category) {
		case 'busy':
			return [{ type: 'busy', target }]
		case 'wait':
		case 'book':
			return [{ type: 'trustedRead', target }]
		case 'resend':
		case 'return_rows':
			return []
		case 'gas':
			// A price wait is the readiness read's signal: on the status path it never stands the line by.
			return []
		case 'resend_counted': {
			const parent = parentOf(target)
			const hashes = read.hashes ?? []
			if (!parent || hashes.length === 0) return []
			return [{ type: 'terminalFailures', parent, hashes: [...hashes] }]
		}
		case 'counted':
			return [{ type: 'failure', target, kind: 'status_read_failed', reason: text }]
		case 'line_evidence':
			return [{ type: 'fault', fault: { mode: 'lineProofProbe', target, reason: text } }]
		default:
			return [{ type: 'fault', fault: { mode: 'statusProbe', target, reason: text } }]
	}
}

/** A settlement proof that shows no payment record at all: the signer has no row, no failure and no last failure. */
export function trustedNoPaymentRecord(proof: ClPaymentProof): boolean {
	return proof.status === 'UNKNOWN' && proof.rows.length === 0 && proof.lastFailure === undefined
}

// The full trusted-empty condition for a resend: UNKNOWN, no row, no last failure, no failure or cancelled hash, no gas-limit refusal.
// This is the same predicate as trustedEmptyUnknown in vdrPayoutSigner.ts, which is not imported here (a value import would pull the whole
// signer module into this pure map). vdrPayoutSigner.test.ts pins the two to agree.
export function trustedEmptyProof(proof: ClPaymentProof): boolean {
	return proof.status === 'UNKNOWN' && proof.rows.length === 0 && proof.lastFailure === undefined && proof.failures.length === 0 &&
		proof.cancelledFailures.length === 0 && proof.gasLimitRefusals.length === 0
}

/**
 * The events of one settlement proof read. A last failure or an untrusted log is a signer fault; the terminal failure hashes of the parent
 * (failures and cancelledFailures, each hash once) count toward its standby.
 */
export function proofReadEvents(target: Target, proof: ClPaymentProof): SignerEvent[] {
	if (proof.lastFailure !== undefined) return statusReadEvents(target, { category: 'wait', lastFailure: true })
	if (proof.status === 'UNKNOWN_UNTRUSTED') return statusReadEvents(target, { category: 'signer_at_once' })
	const hashes = [...new Set([...proof.failures, ...proof.cancelledFailures])]
	return [
		...statusReadEvents(target, { category: trustedNoPaymentRecord(proof) ? 'resend' : 'wait' }),
		...statusReadEvents(target, { category: 'resend_counted', hashes }),
	]
}

/** The events of one failed settlement proof read: a structural proof failure stands by at once; any other failure keeps its class. */
export function proofFailureEvents(target: Target, error: unknown): SignerEvent[] {
	const category: SignerReplyCategory = error instanceof ClPaymentProofStructureError ? 'signer_at_once' : signerFaultCategory(error)
	return statusReadEvents(target, { category })
}

/**
 * Transport failures of a proof read in which the signer sent no answer at all. Source: vdrPayoutSigner.ts callClJobRpc (about :596–630):
 * 'CL job RPC timed out' (the deadline destroys the request), 'incomplete CL job response' (the response ended or was aborted before
 * its end), and a Node socket error, which carries a string `code` (ECONNREFUSED, ENOENT, ECONNRESET, EPIPE, …). A non-200 HTTP
 * status, an oversized body and every parse or correlation failure are not transport failures: the signer answered.
 */
export const PROOF_TRANSPORT_MESSAGES: ReadonlySet<string> = new Set(['CL job RPC timed out', 'incomplete CL job response'])

/**
 * Node socket error codes that a proof read can raise before any answer arrives. Source: vdrPayoutSigner.ts callClJobRpc: the request
 * error (`req.once('error', fail)`, :627) and the response error (`res.once('error', fail)`, :614) pass Node's socket errors through,
 * and Node sets their `code`: ECONNREFUSED (no listener), ENOENT (socket path missing), ECONNRESET (peer reset), EPIPE (write to a closed
 * socket), ETIMEDOUT, ECONNABORTED, EHOSTUNREACH. Library errors that also carry a string code (ethers' BAD_DATA and the like) are not here.
 */
export const PROOF_TRANSPORT_SOCKET_CODES: ReadonlySet<string> = new Set([
	'ECONNREFUSED', 'ENOENT', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED', 'EHOSTUNREACH',
])

export function isProofTransportFailure(error: unknown): boolean {
	if (!(error instanceof Error)) return false
	if (error instanceof ClSignerReplyError || error instanceof ClPaymentProofStructureError) return false
	if (PROOF_TRANSPORT_MESSAGES.has(error.message)) return true
	const code = (error as { code?: unknown }).code
	return typeof code === 'string' && PROOF_TRANSPORT_SOCKET_CODES.has(code)
}

/**
 * S53-A addendum (Peter 2026-12-18, d85cc9d2「批准这一窄项，仅本地验证」): a retained settlement proof read that the signer refuses with
 * exactly -32603 and data.reason 'proof_too_large'. The signer's answer is parsed by parseClPaymentProof (vdrPayoutSigner.ts:505), which
 * calls statusErrorClass (:313), then classifyStatusRequestError (:261-273) that takes reason from data (:262), into ClSignerReplyError
 * (:282-294), whose `code` and `reason` fields carry both values. Only the three together match. Nothing else is covered.
 */
export const PROOF_TOO_LARGE_CODE = -32603
export const PROOF_TOO_LARGE_REASON = 'proof_too_large'

export function isRetainedProofTooLarge(error: unknown): boolean {
	return error instanceof ClSignerReplyError && error.code === PROOF_TOO_LARGE_CODE && error.reason === PROOF_TOO_LARGE_REASON
}

/**
 * Alert once per intent and a reread time that is interval ms after each read. The reporter keeps the reread time in proofRereadAt and
 * refuses to read before it. Only the key is used internally; the alert carries the class name, never the key.
 */
export function createProofTooLargeGate(intervalMs: number): { note(key: string, now: number): { alertNow: boolean; rereadAt: number } } {
	const seen = new Set<string>()
	return {
		note(key, now) {
			const alertNow = !seen.has(key)
			seen.add(key)
			return { alertNow, rereadAt: now + intervalMs }
		},
	}
}

/** The class of a failed retained proof read, for the observation count: proof_too_large, transport, structure, the signer's own answer, or other. */
export function retainedReadCategory(error: unknown): 'too_large' | 'transport' | 'structure' | 'signer_answer' | 'parse_or_other' {
	if (isRetainedProofTooLarge(error)) return 'too_large'
	if (error instanceof ClPaymentProofStructureError) return 'structure'
	if (error instanceof ClSignerReplyError) return 'signer_answer'
	if (isProofTransportFailure(error)) return 'transport'
	return 'parse_or_other'
}

/**
 * The events of one failed read of a retained settlement intent (an intent already sent, read again for its outcome). Only a transport
 * failure with no signer answer is observation: no standby obligation, read again on the next minute. Every other failure keeps the class
 * proofFailureEvents gives it (structure stands by at once; the signer's own answer keeps its class; a parse failure counts).
 */
export function retainedProofFailureEvents(target: Target, error: unknown): SignerEvent[] {
	if (isProofTransportFailure(error)) return []
	if (isRetainedProofTooLarge(error)) return []
	return proofFailureEvents(target, error)
}

/** The class, the code and the data reason of one failed settlement post. A signer answer keeps its class; any other failure counts, with no code. */
export function settlementReplyOf(error: unknown): OfferReply {
	if (error instanceof ClSignerReplyError) return { category: error.category, code: error.code, reason: error.reason }
	return { category: signerFaultCategory(error), code: null, reason: undefined }
}

/** The event sent by the daemon's own ledger after it has committed a parent as paid. Reads never send it. */
export function parentCommittedEvent(parent: ParentRef): SignerEvent {
	return { type: 'parentCommitted', parent }
}

/** The readiness read of the withdraw lane in the terms of the standby classes (classifyLaneReadiness): accepted is ready, the line is named by the signer. */
export function readinessReadOf(read: ClLaneReadinessRead, lane: Lane = 'withdraw'): ReadinessRead {
	if (read.kind === 'unavailable') {
		if (read.category === 'signer_at_once') return { kind: 'signer_at_once', reason: read.reason }
		return { kind: 'unreadable', reason: read.reason }
	}
	// The settlement lane is not gated by withdrawReady: a readable answer is ready for it.
	if (lane === 'settlement') return { kind: 'ready' }
	const cls = classifyLaneReadiness(read, 'withdraw')
	if (cls === 'accepted') return { kind: 'ready' }
	return {
		kind: 'not_ready',
		line: cls === 'line_evidence',
		reason: read.readiness.reasons.join(',') || 'not ready',
	}
}

/** The events of one readiness read of a lane. Unreadable is a counted lane-level failure; not ready is a counted failure unless the line is named. */
export function readinessEvents(lane: Lane, read: ReadinessRead): SignerEvent[] {
	const target: Target = { lane, key: null }
	switch (read.kind) {
		case 'ready':
			return [{ type: 'trustedRead', target }]
		case 'unreadable':
			return [{ type: 'failure', target, kind: 'send_failed', reason: 'readiness unreadable: ' + read.reason }]
		case 'not_ready':
			if (read.line) return [{ type: 'fault', fault: { mode: 'lineProofProbe', target, reason: read.reason } }]
			return [{ type: 'failure', target, kind: 'cannot_pay', reason: read.reason }]
		// A signer that does not know the readiness request stands the lane by at once: a single keyless intake fault.
		case 'signer_at_once':
			return [{ type: 'fault', fault: { mode: 'intakeProbe', target, reason: read.reason } }]
	}
}
