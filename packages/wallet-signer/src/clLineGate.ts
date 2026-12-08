// Line gate for the unified CL payment line (protocol 43, 46, 47, 49; S5).
//
// Skeleton: exported signatures only. Every body returns a wrong value on purpose, so the
// behaviour cases in test/clLineGate.test.ts fail on their assertions before the implementation lands.

/** Minimum wait before the first read-only recheck of a fault, and again after each finished recheck. */
export const LINE_RECHECK_INTERVAL_MS = 60_000

/** Reason value carried by a refused intake (POLICY_DENIED, data.reason) and by readiness.reasons. */
export const LINE_REFUSAL_REASON = 'line' as const

/** Line reason opened by real payment evidence conflicts (protocol 49, S5). */
export const LINE_REASON_PAYMENT_EVIDENCE = 'S5_PAYMENT_EVIDENCE' as const

/** Line reason opened by an unprovable finalized nonce advance (protocol 47, S3). */
export const LINE_REASON_CANCEL_UNPROVEN = 'S3_CANCEL_UNPROVEN' as const

export type LineReason = typeof LINE_REASON_PAYMENT_EVIDENCE | typeof LINE_REASON_CANCEL_UNPROVEN

export type SettlementCause =
	| 'valid_paid'
	| 'no_event_paid'
	| 'valid_skipped'
	| 'duplicate_event'
	| 'conflicting_event'
	| 'decode_or_field_invalid'
	| 'suspicious_attribution'
	| 'binding_conflict'
	| 'two_final_settled'

export type WithdrawCause =
	| 'success_matched'
	| 'not_finalized'
	| 'receipt_missing'
	| 'block_missing'
	| 'canonical_empty'
	| 'read_failure'
	| 'valid_rollback'
	| 'hash_mismatch'
	| 'from_mismatch'
	| 'to_mismatch'
	| 'block_mismatch'
	| 'block_field_invalid'

export type FaultEvidence =
	| { readonly lane: 'settlement'; readonly cause: SettlementCause }
	| { readonly lane: 'withdraw'; readonly cause: WithdrawCause }

/** True only for the evidence conflicts that protocol 43 and the withdraw mismatches list as real. */
export function triggersLineGate(_evidence: FaultEvidence): boolean {
	return false
}

export type GateAction = 'intake' | 'lease' | 'sign' | 'broadcast' | 'replace' | 'observe'

export type DenyOutcome = 'reject_intake' | 'keep_queued' | 'requeue_unsigned' | 'hold_signed' | 'hold_record'

export type GateDecision =
	| { readonly allow: true }
	| {
			readonly allow: false
			readonly refusalReason: typeof LINE_REFUSAL_REASON
			readonly outcome: DenyOutcome
			readonly countsAsFailure: false
	  }

export type RecheckVerdict = 'pending' | 'proven' | 'reverted' | 'evidence_conflict'

export interface LineFaultView {
	readonly key: string
	readonly line: string
	readonly reason: LineReason
	readonly recordId: string
	readonly identity: string
	readonly openedAt: number
	/** Next allowed recheck time in Unix milliseconds; null for S3 entries, which their owner releases. */
	readonly nextCheckAt: number | null
	readonly checking: boolean
	readonly proofSaving: boolean
}

export interface OpenFaultInput {
	readonly line: string
	readonly evidence: FaultEvidence
	readonly recordId: string
	readonly identity: string
	readonly signedByThisProcess: boolean
	readonly now: number
}

export type OpenResult =
	| { readonly held: true; readonly created: boolean; readonly alert: boolean; readonly fault: LineFaultView }
	| {
			readonly held: false
			readonly reason: 'not_triggering' | 'not_signed_by_this_process'
			readonly alert: boolean
	  }

export interface CheckTicket {
	readonly key: string
	readonly generation: number
	readonly epoch: number
	readonly recordId: string
	readonly identity: string
}

export type FinishResult =
	| { readonly kind: 'discarded' }
	| { readonly kind: 'kept'; readonly verdict: Exclude<RecheckVerdict, 'proven'> }
	| { readonly kind: 'save_required' }

export type SaveResult =
	| { readonly kind: 'discarded' }
	| { readonly kind: 'kept' }
	| { readonly kind: 'cleared'; readonly lineReopened: boolean }

const EMPTY_VIEW: LineFaultView = {
	key: '',
	line: '',
	reason: LINE_REASON_PAYMENT_EVIDENCE,
	recordId: '',
	identity: '',
	openedAt: 0,
	nextCheckAt: null,
	checking: false,
	proofSaving: false,
}

/** In-memory only. A new instance is a process restart: nothing is restored from journal or disk. */
export class ClLineGate {
	open(_input: OpenFaultInput): OpenResult {
		return { held: false, reason: 'not_triggering', alert: false }
	}

	openCancelUnproven(_input: { line: string; recordId: string; identity: string; now: number }): {
		created: boolean
		fault: LineFaultView
	} {
		return { created: false, fault: EMPTY_VIEW }
	}

	releaseCancelUnproven(_input: { line: string; recordId: string; identity: string }): {
		released: boolean
		lineReopened: boolean
	} {
		return { released: false, lineReopened: false }
	}

	decide(_line: string, _action: GateAction): GateDecision {
		return { allow: true }
	}

	isHeld(_line: string): boolean {
		return false
	}

	readinessReasons(_line: string): readonly 'line'[] {
		return []
	}

	views(_line?: string): readonly LineFaultView[] {
		return []
	}

	dueFaultKeys(_now: number): string[] {
		return []
	}

	beginCheck(_key: string, _now: number): CheckTicket | null {
		return null
	}

	finishCheck(_ticket: CheckTicket, _verdict: RecheckVerdict, _now: number): FinishResult {
		return { kind: 'discarded' }
	}

	confirmSaved(_ticket: CheckTicket): SaveResult {
		return { kind: 'discarded' }
	}

	saveFailed(_ticket: CheckTicket, _now: number): SaveResult {
		return { kind: 'discarded' }
	}

	invalidateInFlight(_now: number): void {
		return
	}
}
