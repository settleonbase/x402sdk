// Line gate for the unified CL payment line (protocol 43, 46, 47, 49; S5).
//
// Pure module: no I/O, no timers, no imports of transaction, service or cluster code.
// Callers pass time as Unix milliseconds and act on the returned decisions; the gate itself
// never signs, broadcasts, persists or changes wallets. State lives in memory only, so a new
// instance is a process restart.

/** Minimum wait before the first read-only recheck of a fault, and again after each finished recheck. */
export const LINE_RECHECK_INTERVAL_MS = 60_000

/** A recheck whose result has not arrived this long after it started is lost and is reclaimed (review M2). */
export const LINE_CHECK_TIMEOUT_MS = 5 * 60_000

/** Cap of the not-signed alert de-duplication set, FIFO eviction (review O8). 告警去重集量级，复核席取值，不影响持门与放行。 */
export const ALERTED_DEDUPE_CAP = 4096

/** The unified CL payment line: settlements and withdrawals share this one signing line (protocol 49). Internal name, one constant. */
export const CL_PAYMENT_LINE = 'cl-unified' as const

/** Reason value carried by a refused intake (POLICY_DENIED, data.reason) and by readiness.reasons. */
export const LINE_REFUSAL_REASON = 'line' as const

/** Line reason opened by real payment evidence conflicts (protocol 49, S5). */
export const LINE_REASON_PAYMENT_EVIDENCE = 'S5_PAYMENT_EVIDENCE' as const

/** Line reason opened by an unprovable finalized nonce advance (protocol 47, S3). */
export const LINE_REASON_CANCEL_UNPROVEN = 'S3_CANCEL_UNPROVEN' as const

/**
 * Terminal outcomes that may release an S3 cancel-unproven entry (protocol 47, note under line 84, Peter 2026-12-08):
 * - own_cancel_final: the own zero-value cancellation is valid, on the canonical chain and finalized;
 * - original_final: the original payment reached a final outcome, success or revert alike.
 */
export const CANCEL_RELEASE_EVIDENCE = ['own_cancel_final', 'original_final'] as const

export type CancelReleaseEvidence = (typeof CANCEL_RELEASE_EVIDENCE)[number]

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

/**
 * Settlement: only the row-level evidence conflicts of protocol 43 trigger. The tables are typed as Record over the
 * cause unions, so a cause added without a row is a compile error (ruling J983 3).
 */
const SETTLEMENT_TRIGGERS: Record<SettlementCause, boolean> = {
	valid_paid: false,
	no_event_paid: false,
	valid_skipped: false,
	// Duplicate, conflicting, field-invalid and suspicious-attribution rows are payment_unproven, not a trigger (protocol 43 narrowing).
	duplicate_event: false,
	conflicting_event: false,
	decode_or_field_invalid: false,
	suspicious_attribution: false,
	binding_conflict: true,
	two_final_settled: true,
}

/**
 * Waiting, missing data, read failure, a real rollback and a canonical block mismatch (an unfinal wait, rechecked next minute) never trigger.
 * A receipt status, block number or block hash that is not a valid value is an RPC reply field failure, not a receipt mismatch: it never triggers.
 */
const WITHDRAW_TRIGGERS: Record<WithdrawCause, boolean> = {
	success_matched: false,
	not_finalized: false,
	receipt_missing: false,
	block_missing: false,
	canonical_empty: false,
	read_failure: false,
	valid_rollback: false,
	hash_mismatch: true,
	from_mismatch: true,
	to_mismatch: true,
	block_mismatch: false,
	block_field_invalid: false,
}

/** True only for the evidence conflicts that protocol 43 and the withdraw mismatches list as real. */
export function triggersLineGate(evidence: FaultEvidence): boolean {
	return evidence.lane === 'settlement' ? SETTLEMENT_TRIGGERS[evidence.cause] : WITHDRAW_TRIGGERS[evidence.cause]
}

export type GateAction = 'intake' | 'lease' | 'sign' | 'broadcast' | 'replace' | 'observe'

/**
 * What the caller does with work refused by the gate:
 * - reject_intake: the new intake is refused with POLICY_DENIED, data.reason 'line'; nothing is queued.
 * - keep_queued: a queued job is not leased.
 * - requeue_unsigned: a leased job that is not yet signed goes back to the queue head and the wallet is parked by the cluster.
 * - hold_signed: an already signed record is kept for observation; never rebroadcast, never resigned, never swapped.
 * - hold_record: a replacement is not signed; the original record stays as it is.
 */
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
	readonly checkSeq: number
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

interface Fault {
	readonly key: string
	readonly line: string
	readonly reason: LineReason
	readonly recordId: string
	readonly identity: string
	readonly openedAt: number
	readonly generation: number
	/** Sequence of the recheck in flight: bumped when a recheck starts, so a ticket from an earlier check fails live(). */
	checkSeq: number
	checkStartedAt: number
	nextCheckAt: number | null
	checking: boolean
	proofSaving: boolean
}

const DENY_OUTCOME: Record<Exclude<GateAction, 'observe'>, DenyOutcome> = {
	intake: 'reject_intake',
	lease: 'keep_queued',
	sign: 'requeue_unsigned',
	broadcast: 'hold_signed',
	replace: 'hold_record',
}

function faultKey(line: string, reason: LineReason, recordId: string, identity: string): string {
	return JSON.stringify([line, reason, recordId, identity])
}

function viewOf(fault: Fault): LineFaultView {
	return {
		key: fault.key,
		line: fault.line,
		reason: fault.reason,
		recordId: fault.recordId,
		identity: fault.identity,
		openedAt: fault.openedAt,
		nextCheckAt: fault.nextCheckAt,
		checking: fault.checking,
		proofSaving: fault.proofSaving,
	}
}

/** Rejects a non-finite time at each entry point that takes one (review O4): NaN fails every comparison and would poison nextCheckAt. */
function requireFiniteTime(where: string, now: number): void {
	if (!Number.isFinite(now)) throw new RangeError(`${where}: now must be a finite Unix millisecond value, got ${String(now)}`)
}

/**
 * In-memory line gate. Faults are keyed by line, reason, record and evidence identity, so the same fault
 * is idempotent and different faults are kept apart. Lines are independent of each other.
 */
export class ClLineGate {
	private readonly faults = new Map<string, Fault>()
	private readonly alerted = new Set<string>()
	private generationSeq = 0

	/**
	 * Opens a payment-evidence fault. Only a real trigger holds the line, and only for a payment this process signed.
	 * A trigger on a record signed elsewhere (an old journal record) is alerted once and holds nothing.
	 */
	open(input: OpenFaultInput): OpenResult {
		requireFiniteTime('open', input.now)
		if (!triggersLineGate(input.evidence)) return { held: false, reason: 'not_triggering', alert: false }
		const key = faultKey(input.line, LINE_REASON_PAYMENT_EVIDENCE, input.recordId, input.identity)
		if (!input.signedByThisProcess) {
			return { held: false, reason: 'not_signed_by_this_process', alert: this.firstAlert(key) }
		}
		const existing = this.faults.get(key)
		if (existing) return { held: true, created: false, alert: false, fault: viewOf(existing) }
		const fault = this.add(key, input.line, LINE_REASON_PAYMENT_EVIDENCE, input.recordId, input.identity, input.now, input.now + LINE_RECHECK_INTERVAL_MS)
		// A new hold always alerts. It does not go through the de-duplication set (review O8).
		return { held: true, created: true, alert: true, fault: viewOf(fault) }
	}

	/** Opens an S3 cancel-unproven entry (protocol 47). It is not rechecked by the minute tick; its owner releases it. */
	openCancelUnproven(input: { line: string; recordId: string; identity: string; now: number }): {
		created: boolean
		/** Severe alert flag, the same contract as open(): true exactly when this call created the entry (review O1). */
		alert: boolean
		fault: LineFaultView
	} {
		requireFiniteTime('openCancelUnproven', input.now)
		const key = faultKey(input.line, LINE_REASON_CANCEL_UNPROVEN, input.recordId, input.identity)
		const existing = this.faults.get(key)
		if (existing) return { created: false, alert: false, fault: viewOf(existing) }
		const fault = this.add(key, input.line, LINE_REASON_CANCEL_UNPROVEN, input.recordId, input.identity, input.now, null)
		return { created: true, alert: true, fault: viewOf(fault) }
	}

	/**
	 * Releases one S3 cancel-unproven entry by its own identity (protocol 47 note, Peter 2026-12-08). Only the two terminal
	 * outcomes named by `evidence` release it, and only once S3 has durably saved that outcome (`terminalPersisted`;
	 * protocol 48: save first). This module does not verify the evidence itself. A payment-evidence proof never
	 * reaches here.
	 */
	releaseCancelUnproven(input: {
		readonly line: string
		readonly recordId: string
		readonly identity: string
		readonly evidence: CancelReleaseEvidence
		readonly terminalPersisted: boolean
	}): { released: boolean; lineReopened: boolean } {
		if (!input.terminalPersisted) return { released: false, lineReopened: false }
		if (!CANCEL_RELEASE_EVIDENCE.includes(input.evidence)) return { released: false, lineReopened: false }
		const key = faultKey(input.line, LINE_REASON_CANCEL_UNPROVEN, input.recordId, input.identity)
		if (!this.faults.has(key)) return { released: false, lineReopened: false }
		this.faults.delete(key)
		return { released: true, lineReopened: !this.isHeld(input.line) }
	}

	/** Decision for one action on a line. Read-only observation is always allowed; every other action is refused while held. */
	decide(line: string, action: GateAction): GateDecision {
		if (action === 'observe' || !this.isHeld(line)) return { allow: true }
		return {
			allow: false,
			refusalReason: LINE_REFUSAL_REASON,
			outcome: DENY_OUTCOME[action],
			countsAsFailure: false,
		}
	}

	isHeld(line: string): boolean {
		for (const fault of this.faults.values()) {
			if (fault.line === line) return true
		}
		return false
	}

	/** Readiness reasons for a line: 'line' while held, which also makes the line not ready. */
	readinessReasons(line: string): readonly 'line'[] {
		return this.isHeld(line) ? [LINE_REFUSAL_REASON] : []
	}

	views(line?: string): readonly LineFaultView[] {
		const out: LineFaultView[] = []
		for (const fault of this.faults.values()) {
			if (line === undefined || fault.line === line) out.push(viewOf(fault))
		}
		return out
	}

	/** Payment-evidence entries whose recheck is due and which have no recheck in flight. */
	dueFaultKeys(now: number): string[] {
		requireFiniteTime('dueFaultKeys', now)
		const keys: string[] = []
		for (const fault of this.faults.values()) {
			this.reclaimIfLost(fault, now)
			if (fault.reason !== LINE_REASON_PAYMENT_EVIDENCE || fault.checking || fault.nextCheckAt === null) continue
			if (now >= fault.nextCheckAt) keys.push(fault.key)
		}
		return keys
	}

	/** Starts one read-only recheck if the entry is due and idle. At most one recheck per entry is in flight. */
	beginCheck(key: string, now: number): CheckTicket | null {
		requireFiniteTime('beginCheck', now)
		const fault = this.faults.get(key)
		if (!fault) return null
		this.reclaimIfLost(fault, now)
		if (fault.checking || fault.nextCheckAt === null || now < fault.nextCheckAt) return null
		fault.checking = true
		fault.checkSeq++
		fault.checkStartedAt = now
		return {
			key,
			generation: fault.generation,
			checkSeq: fault.checkSeq,
			recordId: fault.recordId,
			identity: fault.identity,
		}
	}

	/**
	 * Applies a recheck result. A proof does not clear the entry yet: the caller must persist the proof and then
	 * call confirmSaved (or saveFailed). Other results keep the entry; the next recheck is a minute after this one ends.
	 */
	finishCheck(ticket: CheckTicket, verdict: RecheckVerdict, now: number): FinishResult {
		requireFiniteTime('finishCheck', now)
		const fault = this.live(ticket)
		if (!fault || fault.proofSaving) return { kind: 'discarded' }
		if (verdict === 'proven') {
			fault.proofSaving = true
			return { kind: 'save_required' }
		}
		fault.checking = false
		fault.nextCheckAt = now + LINE_RECHECK_INTERVAL_MS
		return { kind: 'kept', verdict }
	}

	/** The proof was persisted: clear this entry only. The line reopens when no entry remains. */
	confirmSaved(ticket: CheckTicket): SaveResult {
		const fault = this.live(ticket)
		if (!fault || !fault.proofSaving) return { kind: 'discarded' }
		this.faults.delete(fault.key)
		this.alerted.delete(fault.key)
		return { kind: 'cleared', lineReopened: !this.isHeld(fault.line) }
	}

	/** Saving the proof failed: the entry stays held and is rechecked a minute after this failure. */
	saveFailed(ticket: CheckTicket, now: number): SaveResult {
		requireFiniteTime('saveFailed', now)
		const fault = this.live(ticket)
		if (!fault || !fault.proofSaving) return { kind: 'discarded' }
		fault.proofSaving = false
		fault.checking = false
		fault.nextCheckAt = now + LINE_RECHECK_INTERVAL_MS
		return { kind: 'kept' }
	}

	/**
	 * Service lifecycle reset (timer stop, lock, STOP switch). In-flight results from before the reset are
	 * discarded and the next recheck is a minute later. Faults are not cleared: this is not a process restart.
	 */
	invalidateInFlight(now: number): void {
		requireFiniteTime('invalidateInFlight', now)
		for (const fault of this.faults.values()) {
			fault.checking = false
			fault.proofSaving = false
			if (fault.nextCheckAt !== null) fault.nextCheckAt = now + LINE_RECHECK_INTERVAL_MS
		}
	}

	private add(
		key: string,
		line: string,
		reason: LineReason,
		recordId: string,
		identity: string,
		openedAt: number,
		nextCheckAt: number | null,
	): Fault {
		this.generationSeq++
		const fault: Fault = {
			key,
			line,
			reason,
			recordId,
			identity,
			openedAt,
			generation: this.generationSeq,
			checkSeq: 0,
			checkStartedAt: 0,
			nextCheckAt,
			checking: false,
			proofSaving: false,
		}
		this.faults.set(key, fault)
		return fault
	}

	/**
	 * Reclaims a recheck whose result never came back (the read threw without finishing, or hung). Once it is
	 * LINE_CHECK_TIMEOUT_MS old it is dropped, its ticket dies with it, and the next recheck is a minute after the reclaim.
	 * A proof still waiting to be saved is dropped with it, so the entry can prove again (review R1).
	 */
	private reclaimIfLost(fault: Fault, now: number): void {
		if (!fault.checking || now - fault.checkStartedAt < LINE_CHECK_TIMEOUT_MS) return
		fault.checking = false
		fault.proofSaving = false
		fault.nextCheckAt = now + LINE_RECHECK_INTERVAL_MS
	}

	/**
	 * Returns the entry only if the ticket is still the one in flight: same entry, generation, check and identity.
	 * A lifecycle reset or a reclaim clears `checking`, and every new check bumps `checkSeq`, so an older ticket fails here.
	 */
	private live(ticket: CheckTicket): Fault | undefined {
		const fault = this.faults.get(ticket.key)
		if (!fault || !fault.checking) return undefined
		if (ticket.generation !== fault.generation || ticket.checkSeq !== fault.checkSeq) return undefined
		if (ticket.recordId !== fault.recordId || ticket.identity !== fault.identity) return undefined
		return fault
	}

	/**
	 * De-duplicates the not-signed alert only. Held faults are never capped or evicted, and this set does not affect holding or
	 * releasing (review O8). Once more than ALERTED_DEDUPE_CAP keys are recorded, the oldest key is dropped; if it reappears it
	 * alerts once more.
	 */
	private firstAlert(key: string): boolean {
		if (this.alerted.has(key)) return false
		this.alerted.add(key)
		if (this.alerted.size > ALERTED_DEDUPE_CAP) {
			const oldest = this.alerted.values().next().value
			if (oldest !== undefined) this.alerted.delete(oldest)
		}
		return true
	}
}
