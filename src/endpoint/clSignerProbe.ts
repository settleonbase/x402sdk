// Signer probes for the standby driver: the read step and the payment POST of one probe ticket.
// The mapping is pure. Physical requests go through the io the caller passes in; this module declares only the members
// it uses. A probe POST sends the original body of its ticket (as first handed to the signer), never a body rebuilt
// from the ledger. A line proof probe is cleared only by a readiness answer. Anything not clearly trusted is answered
// as 'wait', so the fault stays and the next probe asks again.
import type { ClLaneReadinessRead } from './clLaneReadiness.js'
import type { Fault, ProbeTicket } from './clSignerStandby.js'
import type { ProbeResult, ReadStep } from './clSignerStandbyDriver.js'
import { isIsolatedRefusal, trustedNoPaymentRecord, type OfferReply, type StatusRead } from './clSignerReplyMap.js'
import type { ClPaymentProof } from './vdrPayoutSigner.js'

export type SignerProbeIo<B> = {
	// Read-only status request for one ticket. Honours the abort signal.
	status(ticket: ProbeTicket, fault: Fault, signal: AbortSignal): Promise<StatusRead>
	// Read-only lane readiness request, used by a line proof probe. Honours the abort signal.
	readiness(signal: AbortSignal): Promise<ClLaneReadinessRead>
	// The original body of the ticket, exactly as it was first handed to the signer.
	original(ticket: ProbeTicket): B
	// A body rebuilt from the ledger. A probe POST never sends it.
	rebuild(ticket: ProbeTicket): B
	// One POST of a body. The classified answer is the only report; there is no separate channel.
	postBody(body: B, signal: AbortSignal): Promise<OfferReply>
	// The article 31 facts for a resend of this ticket (S62 addendum one, §D). Read by the caller from the ledger and the signer's proof. Absent,
	// null, or a throw means not proven, so the resend waits. A bare 'no record' answer is never enough on its own.
	resendEvidence?(ticket: ProbeTicket, fault: Fault, read: StatusRead): ResendEvidence | null | Promise<ResendEvidence | null>
}

// The facts that article 31 of the withdraw protocol (CoNET CL 付款协议 ^cl-withdraw-31) requires before a same-key resend. Each one must be
// proven. A lost or unknown prior result, a possible late success, or a history that cannot show continuity are each a reason to stop.
export type ResendEvidence = {
	// The row is confirmed unpaid line by line.
	rowsUnpaidLineByLine: boolean
	// Nothing for this key is in flight.
	noInFlight: boolean
	// A late success is excluded: no acceptance receipt or signature for this key is known, or the signer proves it was never signed.
	lateSuccessExcluded: boolean
	// The prior result is known. A timeout, a broken connection, or an unknown answer is not known.
	priorResultKnown: boolean
	// The history is continuous: no gap after a restart, and no rollback.
	historyContinuous: boolean
	// Either the signer states the request was not accepted with no side effect, or a trusted failure or replacement proof shows the original cannot succeed.
	noSideEffectOrTrustedFailure: boolean
}

// True only when every article 31 fact is proven. Any missing or malformed field, and a missing object, is not proven.
export function resendPermitted(evidence: ResendEvidence | null | undefined): boolean {
	if (!evidence) return false
	return evidence.rowsUnpaidLineByLine === true &&
		evidence.noInFlight === true &&
		evidence.lateSuccessExcluded === true &&
		evidence.priorResultKnown === true &&
		evidence.historyContinuous === true &&
		evidence.noSideEffectOrTrustedFailure === true
}

export type SignerProbes = {
	read(ticket: ProbeTicket, fault: Fault, signal: AbortSignal): Promise<ReadStep>
	post(ticket: ProbeTicket, fault: Fault, signal: AbortSignal): Promise<ProbeResult>
}

// A payment ticket: a parent-level hook, or an intake fault on a keyed target. Its read may say 'continue'.
export function isPostFault(fault: Fault): boolean {
	return fault.mode === 'paymentHook' || (fault.mode === 'intakeProbe' && fault.target.key !== null)
}

// The status of one settlement proof read, for the probe steps. A last failure or an untrusted log is a signer fault. A proof with no record
// is a resend. A record the signer holds is accepted for a POST and waits for a status read; anything else waits.
export function settlementProbeStatus(proof: ClPaymentProof, post: boolean): StatusRead {
	if (proof.lastFailure !== undefined) return { category: 'wait', lastFailure: true }
	if (proof.status === 'UNKNOWN_UNTRUSTED') return { category: 'signer_at_once' }
	if (trustedNoPaymentRecord(proof)) return { category: 'resend' }
	if (post && (proof.status === 'PENDING' || proof.status === 'HELD' || proof.status === 'SETTLED')) return { category: 'accepted' }
	return { category: 'wait' }
}

// The step of one status answer. A line proof probe is never decided by a status answer; it is cleared only by a
// readiness answer (see probeLineStep). A read marked lastFailure is never trusted, whatever its category says.
export function probeReadStep(fault: Fault, ans: StatusRead): ReadStep {
	if (fault.mode === 'lineProofProbe') return 'wait'
	if (ans.lastFailure === true) return 'wait'
	if (ans.category === 'busy') return 'busy'
	if (isPostFault(fault)) {
		if (ans.category === 'resend') return 'continue'
		if (ans.category === 'accepted') return 'accepted'
		return 'wait'
	}
	if (ans.category === 'wait' || ans.category === 'book') return 'trusted_ready'
	return 'wait'
}

// The step of one lane readiness answer for a line proof probe. Only a readable answer with withdrawReady true and no
// line reason clears the line. Anything else, including a malformed field, is 'wait'.
export function probeLineStep(read: ClLaneReadinessRead): ReadStep {
	if (read.kind !== 'ready') return 'wait'
	const { withdrawReady, reasons } = read.readiness
	if (withdrawReady !== true) return 'wait'
	if (!Array.isArray(reasons) || reasons.includes('line')) return 'wait'
	return 'line_clear'
}

// The step of one readiness answer for a keyless intake probe, a lane-level fault. A readable answer that accepts the lane and names no line is
// trusted; anything else waits. The status is never read for such a probe.
export function probeIntakeStep(read: ClLaneReadinessRead): ReadStep {
	if (read.kind !== 'ready') return 'wait'
	const { withdrawReady, reasons } = read.readiness
	if (withdrawReady !== true || !Array.isArray(reasons) || reasons.includes('line')) return 'wait'
	return 'trusted_ready'
}

// The result of one payment POST. Only an accepted answer, a busy answer and a return of rows (return_rows or
// restructure) carry a result of their own. Every other answer is 'wait': the ticket is released, the fault and the
// standby stay, and the next probe asks again. A POST never yields line_clear; that result comes from the readiness read.
// An unknown category is 'wait' as well, so a value the table does not know can never return the request.
export function probePostResult(reply: OfferReply): ProbeResult {
	switch (reply.category) {
		case 'accepted':
			return 'accepted'
		case 'busy':
			return 'busy'
		case 'return_rows':
		case 'restructure':
			return 'returned'
		default:
			return 'wait'
	}
}

// The article 31 facts of one resend, or null when they cannot be read. A failure to read them is not proven.
async function resendEvidenceOf<B>(io: SignerProbeIo<B>, ticket: ProbeTicket, fault: Fault, ans: StatusRead): Promise<ResendEvidence | null> {
	try {
		return (await io.resendEvidence?.(ticket, fault, ans)) ?? null
	} catch {
		return null
	}
}

export function createSignerProbes<B>(io: SignerProbeIo<B>): SignerProbes {
	return {
		async read(ticket, fault, signal) {
			if (fault.mode === 'lineProofProbe' || (fault.mode === 'intakeProbe' && fault.target.key === null)) {
				let read: ClLaneReadinessRead
				try {
					read = await io.readiness(signal)
				} catch {
					return 'wait'
				}
				return fault.mode === 'lineProofProbe' ? probeLineStep(read) : probeIntakeStep(read)
			}
			const ans = await io.status(ticket, fault, signal)
			// A resend is acted on only when every article 31 fact is proven. Otherwise it waits: the fault and the standby stay, and the next
			// probe reads again. A payment ticket that is proven may POST the original body (the probe step is 'continue'); a status ticket
			// that is proven is cleared, and its same-key resend stays with the withdraw engine.
			if (ans.category === 'resend' && ans.lastFailure !== true) {
				const proven = resendPermitted(await resendEvidenceOf(io, ticket, fault, ans))
				if (!proven) return 'wait'
				if (!isPostFault(fault)) return 'trusted_ready'
			}
			return probeReadStep(fault, ans)
		},
		async post(ticket, _fault, signal) {
			const reply = await io.postBody(io.original(ticket), signal)
			// A withdraw key met by the isolation refusal returns at once: only this key's intake probe ends, and no lane stands by.
			if (ticket.lane === 'withdraw' && isIsolatedRefusal(reply.code, reply.reason)) return 'returned'
			return probePostResult(reply)
		},
	}
}
