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

/** The event of one admission answer. A counted answer is send_failed for a transport or a listed transport code, else cannot_pay. */
export function offerReplyEvent(target: Target, reply: OfferReply): SignerEvent | null {
	const text = describe(reply.category, reply.code, reply.reason)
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
 * The events of one failed read of a retained settlement intent (an intent already sent, read again for its outcome). A read that fails
 * with no signer answer (a timeout, a socket error, a malformed reply: a plain error, not a signer reply) is observation only: it raises no
 * standby obligation and the caller retries it on its own minute. A structural proof failure, or the signer's own answer, keeps the class
 * proofFailureEvents gives it, so a real signer fault still stands the line by.
 */
export function retainedProofFailureEvents(target: Target, error: unknown): SignerEvent[] {
	if (error instanceof ClPaymentProofStructureError || error instanceof ClSignerReplyError) return proofFailureEvents(target, error)
	return []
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
