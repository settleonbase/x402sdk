import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ClLineGate,
  LINE_REASON_CANCEL_UNPROVEN,
  LINE_REASON_PAYMENT_EVIDENCE,
  triggersLineGate,
  type CancelReleaseEvidence,
  type CheckTicket,
  type DenyOutcome,
  type FaultEvidence,
  type GateAction,
  type OpenResult,
} from '../src/clLineGate'

// Synthetic fixtures only: no provider, no RPC, no file system, no timer. Time is passed in as Unix milliseconds.
const LINE = 'cl-unified'
const OTHER = 'other-line'
const T0 = 1_800_000_000_000
/** One minute, written as a literal so the spec does not follow the constant under test (review R2). */
const MIN = 60_000
/** In-flight recheck timeout, five minutes (review M2), also a literal (review R2). */
const CHECK_TIMEOUT = 5 * 60_000
const SETTLE_CONFLICT: FaultEvidence = { lane: 'settlement', cause: 'binding_conflict' }
const WITHDRAW_HASH: FaultEvidence = { lane: 'withdraw', cause: 'hash_mismatch' }
const ALLOW = { allow: true } as const
const ACTIONS: readonly GateAction[] = ['intake', 'lease', 'sign', 'broadcast', 'replace', 'observe']

type Held = Extract<OpenResult, { held: true }>

function must<T>(value: T, message: string): NonNullable<T> {
  assert.ok(value !== null && value !== undefined, message)
  return value as NonNullable<T>
}

function deny(outcome: DenyOutcome) {
  return { allow: false, refusalReason: 'line', outcome, countsAsFailure: false }
}

/** Opens a payment-evidence fault for a record signed by this process. */
function holdS5(gate: ClLineGate, recordId: string, now: number, evidence: FaultEvidence = SETTLE_CONFLICT): Held {
  const opened = gate.open({
    line: LINE,
    evidence,
    recordId,
    identity: `${recordId}/evidence`,
    signedByThisProcess: true,
    now,
  })
  assert.equal(opened.held, true, `fault for ${recordId} must hold the line`)
  return opened as Held
}

/** Key of the payment-evidence entry for a record. Cancel entries of the same record are not matched. */
function keyOf(gate: ClLineGate, recordId: string): string {
  const view = must(
    gate.views(LINE).find(v => v.recordId === recordId && v.reason === LINE_REASON_PAYMENT_EVIDENCE),
    `payment-evidence view for ${recordId}`,
  )
  return view.key
}

function startCheck(gate: ClLineGate, recordId: string, now: number): CheckTicket {
  return must(gate.beginCheck(keyOf(gate, recordId), now), `check for ${recordId} at ${now} must start`)
}

/** An evidence value outside the two allowed kinds, to exercise the runtime guard of releaseCancelUnproven. */
function unknownEvidence(value: string): CancelReleaseEvidence {
  return value as unknown as CancelReleaseEvidence
}

// --- A. Gate decisions while held (protocol 49, case 1 and 2) ---

test('(protocol 49, case 1) while held, a new intake is refused with reason line and is not counted as a failure', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  assert.deepEqual(gate.decide(LINE, 'intake'), deny('reject_intake'))
})

test('(protocol 49, case 1) while held, no lease, no sign, no broadcast, no replay, no replacement; unsigned work goes back', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  assert.deepEqual(gate.decide(LINE, 'lease'), deny('keep_queued'))
  assert.deepEqual(gate.decide(LINE, 'sign'), deny('requeue_unsigned'))
  assert.deepEqual(gate.decide(LINE, 'broadcast'), deny('hold_signed'))
  assert.deepEqual(gate.decide(LINE, 'replace'), deny('hold_record'))
})

test('(protocol 49, case 2) the gate is per line: another line keeps every action while this line is held', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  assert.deepEqual(gate.decide(LINE, 'sign'), deny('requeue_unsigned'))
  for (const action of ACTIONS) {
    assert.deepEqual(gate.decide(OTHER, action), ALLOW, `${action} on the other line`)
  }
})

test('(protocol 49) while held, read-only observation is never refused', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  assert.deepEqual(gate.decide(LINE, 'observe'), ALLOW)
  assert.deepEqual(gate.decide(OTHER, 'observe'), ALLOW)
})

test('(protocol 49) readiness reasons carry line only for the held line, and that line is not ready', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  assert.deepEqual(gate.readinessReasons(LINE), ['line'])
  assert.deepEqual(gate.readinessReasons(OTHER), [])
})

// --- B. Trigger identification (protocol 43, plan case 7a and 7b) ---

test('(protocol 43, case 7a) settlement binding and terminal conflicts trigger; repeats, field and decode failures, suspicious attribution, valid PAID, SKIPPED and no-event PAID do not', () => {
  for (const cause of ['binding_conflict', 'two_final_settled'] as const) {
    assert.equal(triggersLineGate({ lane: 'settlement', cause }), true, cause)
  }
  for (const cause of [
    'duplicate_event',
    'conflicting_event',
    'decode_or_field_invalid',
    'suspicious_attribution',
    'valid_paid',
    'no_event_paid',
    'valid_skipped',
  ] as const) {
    assert.equal(triggersLineGate({ lane: 'settlement', cause }), false, cause)
  }
})

test('(plan case 7b) withdraw receipt and chain mismatches of hash, from and to trigger; a canonical block mismatch does not', () => {
  for (const cause of ['hash_mismatch', 'from_mismatch', 'to_mismatch'] as const) {
    assert.equal(triggersLineGate({ lane: 'withdraw', cause }), true, cause)
  }
  assert.equal(triggersLineGate({ lane: 'withdraw', cause: 'block_mismatch' }), false, 'block_mismatch is an unfinal wait, not a trigger')
})

test('(plan case 7c) a withdraw receipt field that is not a valid value is an RPC reply failure, not a receipt mismatch: it holds nothing', () => {
  const gate = new ClLineGate()
  assert.equal(triggersLineGate({ lane: 'withdraw', cause: 'block_field_invalid' }), false, 'block_field_invalid')
  const opened = gate.open({
    line: LINE,
    evidence: { lane: 'withdraw', cause: 'block_field_invalid' },
    recordId: 'rec-field',
    identity: 'rec-field/evidence',
    signedByThisProcess: true,
    now: T0,
  })
  assert.deepEqual(opened, { held: false, reason: 'not_triggering', alert: false })
  assert.equal(gate.views(LINE).length, 0, 'a field failure must not write a fault')
})

test('(plan case 7b) waiting, missing data, read failure, a successful match and a real rollback do not trigger', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  for (const cause of [
    'not_finalized',
    'receipt_missing',
    'block_missing',
    'canonical_empty',
    'read_failure',
    'valid_rollback',
    'success_matched',
    'block_mismatch',
  ] as const) {
    assert.equal(triggersLineGate({ lane: 'withdraw', cause }), false, cause)
    const opened = gate.open({
      line: LINE,
      evidence: { lane: 'withdraw', cause },
      recordId: 'rec-B',
      identity: 'rec-B/evidence',
      signedByThisProcess: true,
      now: T0,
    })
    assert.deepEqual(opened, { held: false, reason: 'not_triggering', alert: false }, cause)
  }
  assert.equal(gate.views(LINE).length, 1, 'a non-triggering row must not write a fault')
})

test('(protocol 49, case 6) a fault not signed by this process is alerted once and holds nothing', () => {
  const gate = new ClLineGate()
  const first = gate.open({
    line: LINE,
    evidence: WITHDRAW_HASH,
    recordId: 'rec-old',
    identity: 'rec-old/evidence',
    signedByThisProcess: false,
    now: T0,
  })
  assert.deepEqual(first, { held: false, reason: 'not_signed_by_this_process', alert: true })
  const again = gate.open({
    line: LINE,
    evidence: WITHDRAW_HASH,
    recordId: 'rec-old',
    identity: 'rec-old/evidence',
    signedByThisProcess: false,
    now: T0 + 2_000,
  })
  assert.deepEqual(again, { held: false, reason: 'not_signed_by_this_process', alert: false })
  assert.equal(gate.isHeld(LINE), false)
  assert.deepEqual(gate.decide(LINE, 'intake'), ALLOW)
})

// --- C. Idempotence and separate faults (protocol 49) ---

test('(protocol 49) the same record and cause is idempotent; a different record is kept as a separate fault', () => {
  const gate = new ClLineGate()
  const first = holdS5(gate, 'rec-A', T0)
  assert.equal(first.created, true)
  assert.equal(first.alert, true)
  const again = holdS5(gate, 'rec-A', T0 + 5_000)
  assert.equal(again.created, false)
  assert.equal(again.alert, false)
  assert.equal(gate.views(LINE).length, 1)
  holdS5(gate, 'rec-B', T0)
  assert.equal(gate.views(LINE).length, 2)
})

// --- D. Minute recheck (protocol 49, case 3) ---

test('(protocol 49, case 3) a fault is first rechecked a full minute after the hit, not at 59 seconds', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  assert.deepEqual(gate.dueFaultKeys(T0 + MIN - 1), [])
  assert.equal(gate.dueFaultKeys(T0 + MIN).length, 1)
  assert.equal(gate.beginCheck(keyOf(gate, 'rec-A'), T0 + MIN - 1), null)
  assert.ok(gate.beginCheck(keyOf(gate, 'rec-A'), T0 + MIN))
})

test('(protocol 49, case 3) at most one recheck of an entry is in flight; a running check is not re-entered', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  const ticket = startCheck(gate, 'rec-A', T0 + MIN)
  assert.equal(gate.beginCheck(ticket.key, T0 + 2 * MIN), null)
  assert.deepEqual(gate.dueFaultKeys(T0 + 2 * MIN), [])
  assert.deepEqual(gate.finishCheck(ticket, 'pending', T0 + 2 * MIN), { kind: 'kept', verdict: 'pending' })
})

test('(protocol 49, case 3) a slow read does not backfill: the next recheck is due a minute after the read ends', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  const ticket = startCheck(gate, 'rec-A', T0 + MIN)
  assert.deepEqual(gate.finishCheck(ticket, 'pending', T0 + 4 * MIN), { kind: 'kept', verdict: 'pending' })
  assert.deepEqual(gate.dueFaultKeys(T0 + 5 * MIN - 1), [])
  assert.equal(gate.dueFaultKeys(T0 + 5 * MIN).length, 1)
})

test('(protocol 49, case 3 and 4) pending, evidence_conflict and reverted never clear the line or release a signature', () => {
  for (const verdict of ['pending', 'evidence_conflict', 'reverted'] as const) {
    const gate = new ClLineGate()
    holdS5(gate, 'rec-A', T0)
    const ticket = startCheck(gate, 'rec-A', T0 + MIN)
    assert.deepEqual(gate.finishCheck(ticket, verdict, T0 + MIN + 1), { kind: 'kept', verdict }, verdict)
    assert.equal(gate.isHeld(LINE), true, verdict)
    assert.deepEqual(gate.decide(LINE, 'sign'), deny('requeue_unsigned'), verdict)
  }
})

test('(protocol 49, case 3) a running recheck of one entry does not hold back another entry', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  holdS5(gate, 'rec-B', T0)
  const a = startCheck(gate, 'rec-A', T0 + MIN)
  const b = startCheck(gate, 'rec-B', T0 + MIN)
  assert.equal(b.recordId, 'rec-B')
  assert.deepEqual(gate.finishCheck(b, 'pending', T0 + MIN + 1), { kind: 'kept', verdict: 'pending' })
  assert.deepEqual(gate.finishCheck(a, 'evidence_conflict', T0 + MIN + 2), { kind: 'kept', verdict: 'evidence_conflict' })
})

test('(protocol 49) a result from before a service lifecycle reset is discarded; the reset does not clear the line', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  const old = startCheck(gate, 'rec-A', T0 + MIN)
  gate.invalidateInFlight(T0 + MIN + 1)
  assert.equal(gate.isHeld(LINE), true)
  assert.deepEqual(gate.finishCheck(old, 'proven', T0 + MIN + 2), { kind: 'discarded' })
  assert.equal(gate.isHeld(LINE), true)
  const fresh = startCheck(gate, 'rec-A', T0 + 2 * MIN + 1)
  // The old ticket must stay dead even while a new check of the same entry is in flight.
  assert.deepEqual(gate.finishCheck(old, 'proven', T0 + 2 * MIN + 2), { kind: 'discarded' })
  assert.deepEqual(gate.finishCheck(fresh, 'proven', T0 + 2 * MIN + 2), { kind: 'save_required' })
  assert.deepEqual(gate.confirmSaved(fresh), { kind: 'cleared', lineReopened: true })
})

test('(protocol 49) a stale ticket from an earlier fault cannot confirm a later fault with the same key', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  const first = startCheck(gate, 'rec-A', T0 + MIN)
  assert.deepEqual(gate.finishCheck(first, 'proven', T0 + MIN), { kind: 'save_required' })
  assert.deepEqual(gate.confirmSaved(first), { kind: 'cleared', lineReopened: true })
  holdS5(gate, 'rec-A', T0 + 5 * MIN)
  const second = startCheck(gate, 'rec-A', T0 + 6 * MIN)
  assert.deepEqual(gate.finishCheck(second, 'proven', T0 + 6 * MIN), { kind: 'save_required' })
  assert.deepEqual(gate.confirmSaved(first), { kind: 'discarded' })
  assert.equal(gate.isHeld(LINE), true)
  assert.deepEqual(gate.confirmSaved(second), { kind: 'cleared', lineReopened: true })
})

// --- E. Proof, save and reopening (protocol 49, case 4) ---

test('(protocol 49, case 4) a proof that is not yet saved does not clear the line', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  const ticket = startCheck(gate, 'rec-A', T0 + MIN)
  assert.deepEqual(gate.finishCheck(ticket, 'proven', T0 + MIN), { kind: 'save_required' })
  assert.equal(gate.isHeld(LINE), true)
  assert.deepEqual(gate.decide(LINE, 'sign'), deny('requeue_unsigned'))
})

test('(protocol 49, case 4) a failed save keeps the fault and rechecks a minute after the failed save', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  const ticket = startCheck(gate, 'rec-A', T0 + MIN)
  assert.deepEqual(gate.finishCheck(ticket, 'proven', T0 + MIN), { kind: 'save_required' })
  assert.deepEqual(gate.saveFailed(ticket, T0 + MIN + 2), { kind: 'kept' })
  assert.equal(gate.isHeld(LINE), true)
  assert.deepEqual(gate.dueFaultKeys(T0 + 2 * MIN + 1), [])
  assert.equal(gate.dueFaultKeys(T0 + 2 * MIN + 2).length, 1)
})

test('(protocol 49, case 4) each fault clears on its own; the line reopens only after the last one is proven and saved', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  holdS5(gate, 'rec-B', T0)
  const a = startCheck(gate, 'rec-A', T0 + MIN)
  assert.deepEqual(gate.finishCheck(a, 'proven', T0 + MIN), { kind: 'save_required' })
  assert.deepEqual(gate.confirmSaved(a), { kind: 'cleared', lineReopened: false })
  assert.equal(gate.isHeld(LINE), true)
  assert.deepEqual(gate.decide(LINE, 'sign'), deny('requeue_unsigned'))
  const b = startCheck(gate, 'rec-B', T0 + MIN)
  assert.deepEqual(gate.finishCheck(b, 'proven', T0 + MIN), { kind: 'save_required' })
  assert.deepEqual(gate.confirmSaved(b), { kind: 'cleared', lineReopened: true })
  assert.equal(gate.isHeld(LINE), false)
  for (const action of ACTIONS) {
    assert.deepEqual(gate.decide(LINE, action), ALLOW, action)
  }
})

// --- F. Shared gate with S3 cancel-unproven (protocol 47 and 49, plan case 8) ---

test('(protocol 49, case 8) a payment proof never clears the S3 cancel-unproven entry of the same record', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  const s3 = gate.openCancelUnproven({ line: LINE, recordId: 'rec-A', identity: 'rec-A/cancel', now: T0 })
  assert.equal(s3.created, true)
  assert.equal(gate.isHeld(LINE), true)
  const ticket = startCheck(gate, 'rec-A', T0 + MIN)
  assert.deepEqual(gate.finishCheck(ticket, 'proven', T0 + MIN), { kind: 'save_required' })
  assert.deepEqual(gate.confirmSaved(ticket), { kind: 'cleared', lineReopened: false })
  assert.equal(gate.isHeld(LINE), true)
  assert.deepEqual(gate.decide(LINE, 'intake'), deny('reject_intake'))
  assert.deepEqual(
    gate.releaseCancelUnproven({ line: LINE, recordId: 'rec-A', identity: 'rec-A/cancel', evidence: 'own_cancel_final', terminalPersisted: true }),
    { released: true, lineReopened: true },
  )
  assert.deepEqual(gate.decide(LINE, 'intake'), ALLOW)
})

test('(protocol 47, 49) cancel-unproven is released only by its own identity and is never rechecked by the minute tick', () => {
  const gate = new ClLineGate()
  const s3 = gate.openCancelUnproven({ line: LINE, recordId: 'rec-A', identity: 'rec-A/cancel', now: T0 })
  assert.equal(s3.created, true)
  assert.equal(gate.isHeld(LINE), true)
  assert.deepEqual(gate.dueFaultKeys(T0 + 10 * MIN), [])
  assert.deepEqual(
    gate.releaseCancelUnproven({ line: LINE, recordId: 'rec-A', identity: 'rec-OTHER', evidence: 'own_cancel_final', terminalPersisted: true }),
    { released: false, lineReopened: false },
  )
  assert.equal(gate.isHeld(LINE), true)
  assert.deepEqual(
    gate.releaseCancelUnproven({ line: LINE, recordId: 'rec-A', identity: 'rec-A/cancel', evidence: 'own_cancel_final', terminalPersisted: true }),
    { released: true, lineReopened: true },
  )
})

// --- G. Restart and lifecycle (protocol 49, case 5) ---

test('(protocol 49, case 5) a restart clears the gate: a new instance holds nothing and allows intake', () => {
  const before = new ClLineGate()
  holdS5(before, 'rec-A', T0)
  const after = new ClLineGate()
  assert.equal(after.isHeld(LINE), false)
  assert.deepEqual(after.decide(LINE, 'intake'), ALLOW)
  assert.deepEqual(after.views(), [])
})

// --- H. Review M1: an alert re-arms once the fault has been cleared (protocol 49, severe alert) ---

test('(review M1) after a proof is saved and the fault is cleared, the same fault reopening alerts again', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  const ticket = startCheck(gate, 'rec-A', T0 + MIN)
  assert.deepEqual(gate.finishCheck(ticket, 'proven', T0 + MIN), { kind: 'save_required' })
  assert.deepEqual(gate.confirmSaved(ticket), { kind: 'cleared', lineReopened: true })
  const again = holdS5(gate, 'rec-A', T0 + 5 * MIN)
  assert.equal(again.created, true)
  assert.equal(again.alert, true)
})

// --- I. Review M2: a recheck whose result never arrives is reclaimed (protocol 49) ---

test('(review M2) a recheck whose result never arrives is reclaimed at the timeout; the next recheck is a minute later', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  startCheck(gate, 'rec-A', T0 + MIN)
  assert.deepEqual(gate.dueFaultKeys(T0 + MIN + CHECK_TIMEOUT - 1), [])
  assert.deepEqual(gate.dueFaultKeys(T0 + MIN + CHECK_TIMEOUT), [])
  assert.deepEqual(gate.dueFaultKeys(T0 + 2 * MIN + CHECK_TIMEOUT - 1), [])
  assert.equal(gate.dueFaultKeys(T0 + 2 * MIN + CHECK_TIMEOUT).length, 1)
  assert.equal(gate.isHeld(LINE), true)
})

test('(review M2) before the timeout the in-flight recheck still finishes normally', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  const ticket = startCheck(gate, 'rec-A', T0 + MIN)
  assert.deepEqual(gate.dueFaultKeys(T0 + MIN + CHECK_TIMEOUT - 1), [])
  assert.deepEqual(gate.finishCheck(ticket, 'pending', T0 + MIN + CHECK_TIMEOUT - 1), { kind: 'kept', verdict: 'pending' })
})

test('(review M2) a reclaimed recheck ticket stays dead after a new recheck of the same fault starts', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  const lost = startCheck(gate, 'rec-A', T0 + MIN)
  assert.deepEqual(gate.dueFaultKeys(T0 + MIN + CHECK_TIMEOUT), [])
  const fresh = startCheck(gate, 'rec-A', T0 + 2 * MIN + CHECK_TIMEOUT)
  assert.deepEqual(gate.finishCheck(lost, 'proven', T0 + 2 * MIN + CHECK_TIMEOUT), { kind: 'discarded' })
  assert.equal(gate.isHeld(LINE), true)
  assert.deepEqual(gate.finishCheck(fresh, 'pending', T0 + 2 * MIN + CHECK_TIMEOUT + 1), { kind: 'kept', verdict: 'pending' })
})

// --- J. Review M3: misuse paths (protocol 49: confirm, save failure, repeat results, lines, identity) ---

test('(review M3) confirming a save that was never proven is discarded and the line stays held', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  const ticket = startCheck(gate, 'rec-A', T0 + MIN)
  assert.deepEqual(gate.confirmSaved(ticket), { kind: 'discarded' })
  assert.equal(gate.isHeld(LINE), true)
  assert.equal(gate.views(LINE)[0].proofSaving, false)
})

test('(review M3) a save failure that was never proven is discarded and reschedules nothing', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  const ticket = startCheck(gate, 'rec-A', T0 + MIN)
  assert.deepEqual(gate.saveFailed(ticket, T0 + MIN + 2), { kind: 'discarded' })
  assert.equal(gate.isHeld(LINE), true)
  assert.equal(gate.views(LINE)[0].checking, true)
  assert.equal(gate.views(LINE)[0].nextCheckAt, T0 + MIN)
})

test('(review M3) a second recheck result arriving while a proof is being saved is discarded', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  const ticket = startCheck(gate, 'rec-A', T0 + MIN)
  assert.deepEqual(gate.finishCheck(ticket, 'proven', T0 + MIN), { kind: 'save_required' })
  assert.deepEqual(gate.finishCheck(ticket, 'pending', T0 + MIN + 1), { kind: 'discarded' })
  assert.equal(gate.views(LINE)[0].proofSaving, true)
  assert.deepEqual(gate.confirmSaved(ticket), { kind: 'cleared', lineReopened: true })
})

test('(review M3) the same record and identity on two lines are two faults; clearing one leaves the other held', () => {
  const gate = new ClLineGate()
  const openOn = (line: string): OpenResult =>
    gate.open({ line, evidence: SETTLE_CONFLICT, recordId: 'rec-A', identity: 'rec-A/evidence', signedByThisProcess: true, now: T0 })
  assert.equal(openOn(LINE).held, true)
  assert.equal(openOn(OTHER).held, true)
  assert.equal(gate.views(LINE).length, 1)
  assert.equal(gate.views(OTHER).length, 1)
  const ticket = startCheck(gate, 'rec-A', T0 + MIN)
  assert.deepEqual(gate.finishCheck(ticket, 'proven', T0 + MIN), { kind: 'save_required' })
  assert.deepEqual(gate.confirmSaved(ticket), { kind: 'cleared', lineReopened: true })
  assert.equal(gate.isHeld(LINE), false)
  assert.equal(gate.isHeld(OTHER), true)
})

test('(review M3) the same record with two evidence identities holds two separate faults', () => {
  const gate = new ClLineGate()
  for (const identity of ['rec-A/evidence-1', 'rec-A/evidence-2']) {
    const opened = gate.open({ line: LINE, evidence: SETTLE_CONFLICT, recordId: 'rec-A', identity, signedByThisProcess: true, now: T0 })
    assert.equal(opened.held, true, identity)
  }
  assert.equal(gate.views(LINE).length, 2)
})

// --- K. Review M4 and plan case 7: S3 cancel-unproven entries are not rechecked by the minute tick (protocol 47, 49) ---

test('(review M4, plan 7) an S3 cancel-unproven entry is never started by a recheck, even when the time has passed', () => {
  const gate = new ClLineGate()
  gate.openCancelUnproven({ line: LINE, recordId: 'rec-A', identity: 'rec-A/cancel', now: T0 })
  const s3Key = must(gate.views(LINE).find(v => v.reason === LINE_REASON_CANCEL_UNPROVEN), 'S3 view').key
  assert.equal(gate.beginCheck(s3Key, T0 + 10 * MIN), null)
})

test('(review M4, plan 7) a lifecycle reset leaves an S3 cancel-unproven entry off the minute tick', () => {
  const gate = new ClLineGate()
  gate.openCancelUnproven({ line: LINE, recordId: 'rec-A', identity: 'rec-A/cancel', now: T0 })
  gate.invalidateInFlight(T0 + MIN)
  const s3 = must(gate.views(LINE).find(v => v.reason === LINE_REASON_CANCEL_UNPROVEN), 'S3 view')
  assert.equal(s3.nextCheckAt, null)
  assert.deepEqual(gate.dueFaultKeys(T0 + 10 * MIN), [])
})

// --- L. S3 entry release (protocol 47): an S3 entry is released only by a persisted terminal outcome ---

test('(S3 entry, protocol 47) an S3 entry is not released unless its terminal outcome has been persisted', () => {
  const gate = new ClLineGate()
  gate.openCancelUnproven({ line: LINE, recordId: 'rec-A', identity: 'rec-A/cancel', now: T0 })
  assert.deepEqual(
    gate.releaseCancelUnproven({ line: LINE, recordId: 'rec-A', identity: 'rec-A/cancel', evidence: 'own_cancel_final', terminalPersisted: false }),
    { released: false, lineReopened: false },
  )
  assert.equal(gate.isHeld(LINE), true)
})

test('(S3 entry, protocol 47) the own cancellation or the original payment final outcome releases an S3 entry once persisted', () => {
  for (const evidence of ['own_cancel_final', 'original_final'] as const) {
    const gate = new ClLineGate()
    gate.openCancelUnproven({ line: LINE, recordId: 'rec-A', identity: 'rec-A/cancel', now: T0 })
    assert.deepEqual(
      gate.releaseCancelUnproven({ line: LINE, recordId: 'rec-A', identity: 'rec-A/cancel', evidence, terminalPersisted: true }),
      { released: true, lineReopened: true },
      evidence,
    )
    assert.equal(gate.isHeld(LINE), false, evidence)
  }
})

test('(S3 entry, protocol 47) any other evidence does not release an S3 entry, even when persisted', () => {
  const gate = new ClLineGate()
  gate.openCancelUnproven({ line: LINE, recordId: 'rec-A', identity: 'rec-A/cancel', now: T0 })
  assert.deepEqual(
    gate.releaseCancelUnproven({ line: LINE, recordId: 'rec-A', identity: 'rec-A/cancel', evidence: unknownEvidence('other'), terminalPersisted: true }),
    { released: false, lineReopened: false },
  )
  assert.equal(gate.isHeld(LINE), true)
})

// --- M. Reverted hold (protocol 49): reverted holds the line until restart, however many rechecks see it ---

test('(reverted hold, protocol 49) reverted keeps the line held across repeated rechecks and cannot be confirmed as saved', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  let now = T0 + MIN
  for (let round = 0; round < 4; round++) {
    const ticket = startCheck(gate, 'rec-A', now)
    assert.deepEqual(gate.finishCheck(ticket, 'reverted', now + 1), { kind: 'kept', verdict: 'reverted' }, `round ${round}`)
    assert.equal(gate.isHeld(LINE), true, `round ${round}`)
    assert.deepEqual(gate.decide(LINE, 'sign'), deny('requeue_unsigned'), `round ${round}`)
    now += 1 + MIN
  }
  const ticket = startCheck(gate, 'rec-A', now)
  assert.deepEqual(gate.confirmSaved(ticket), { kind: 'discarded' })
  assert.equal(gate.isHeld(LINE), true)
})

// --- N. Review #16 (NC32): a lifecycle reset schedules the next recheck a minute after the reset ---

test('(review #16, NC32) a lifecycle reset schedules the next recheck a minute after the reset, not earlier', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  gate.invalidateInFlight(T0 + MIN + 1)
  assert.deepEqual(gate.dueFaultKeys(T0 + 2 * MIN), [])
  assert.equal(gate.dueFaultKeys(T0 + 2 * MIN + 1).length, 1)
})

// --- O. Review R1 (a reclaim, a failed save and a reset all leave the entry able to prove again), R4 and O4 ---

test('(review R1) a recheck reclaimed while its proof was being saved does not leave the entry stuck: a new proof is saved', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  const lost = startCheck(gate, 'rec-A', T0 + MIN)
  assert.deepEqual(gate.finishCheck(lost, 'proven', T0 + MIN), { kind: 'save_required' })
  // The save never reports back; the check is reclaimed at the timeout.
  assert.deepEqual(gate.dueFaultKeys(T0 + MIN + CHECK_TIMEOUT), [])
  const fresh = startCheck(gate, 'rec-A', T0 + 2 * MIN + CHECK_TIMEOUT)
  assert.deepEqual(gate.finishCheck(fresh, 'proven', T0 + 2 * MIN + CHECK_TIMEOUT), { kind: 'save_required' })
  assert.deepEqual(gate.confirmSaved(fresh), { kind: 'cleared', lineReopened: true })
  assert.equal(gate.isHeld(LINE), false)
})

test('(review R1b) a failed save does not block the next proof: the next recheck proves again and saves', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  const first = startCheck(gate, 'rec-A', T0 + MIN)
  assert.deepEqual(gate.finishCheck(first, 'proven', T0 + MIN), { kind: 'save_required' })
  assert.deepEqual(gate.saveFailed(first, T0 + MIN + 2), { kind: 'kept' })
  const next = startCheck(gate, 'rec-A', T0 + 2 * MIN + 2)
  assert.deepEqual(gate.finishCheck(next, 'proven', T0 + 2 * MIN + 2), { kind: 'save_required' })
  assert.deepEqual(gate.confirmSaved(next), { kind: 'cleared', lineReopened: true })
})

test('(review R1c) a lifecycle reset during a proof save does not block the next proof after a minute', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  const first = startCheck(gate, 'rec-A', T0 + MIN)
  assert.deepEqual(gate.finishCheck(first, 'proven', T0 + MIN), { kind: 'save_required' })
  gate.invalidateInFlight(T0 + MIN + 1)
  const next = startCheck(gate, 'rec-A', T0 + 2 * MIN + 1)
  assert.deepEqual(gate.finishCheck(next, 'proven', T0 + 2 * MIN + 1), { kind: 'save_required' })
  assert.deepEqual(gate.confirmSaved(next), { kind: 'cleared', lineReopened: true })
})

test('(review R4, protocol 47) releasing an S3 entry while a payment fault still holds the line does not report a reopening', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  gate.openCancelUnproven({ line: LINE, recordId: 'rec-B', identity: 'rec-B/cancel', now: T0 })
  assert.deepEqual(
    gate.releaseCancelUnproven({ line: LINE, recordId: 'rec-B', identity: 'rec-B/cancel', evidence: 'original_final', terminalPersisted: true }),
    { released: true, lineReopened: false },
  )
  assert.equal(gate.isHeld(LINE), true)
  assert.deepEqual(gate.decide(LINE, 'intake'), deny('reject_intake'))
})

test('(review R4, protocol 47) opening the same S3 entry again is idempotent: created once, one entry kept', () => {
  const gate = new ClLineGate()
  const first = gate.openCancelUnproven({ line: LINE, recordId: 'rec-A', identity: 'rec-A/cancel', now: T0 })
  const again = gate.openCancelUnproven({ line: LINE, recordId: 'rec-A', identity: 'rec-A/cancel', now: T0 + 5_000 })
  assert.equal(first.created, true)
  assert.equal(again.created, false)
  assert.equal(again.fault.key, first.fault.key)
  assert.equal(gate.views(LINE).length, 1)
  const other = gate.openCancelUnproven({ line: LINE, recordId: 'rec-A', identity: 'rec-A/cancel-2', now: T0 })
  assert.equal(other.created, true)
  assert.equal(gate.views(LINE).length, 2)
})

test('(review O4) every entry point that takes a time rejects a non-finite value and changes no state', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-A', T0)
  const ticket = startCheck(gate, 'rec-A', T0 + MIN)
  const before = JSON.stringify(gate.views())
  const entries: Array<[string, (now: number) => unknown]> = [
    ['open', now => gate.open({ line: LINE, evidence: SETTLE_CONFLICT, recordId: 'rec-B', identity: 'rec-B/evidence', signedByThisProcess: true, now })],
    ['openCancelUnproven', now => gate.openCancelUnproven({ line: LINE, recordId: 'rec-C', identity: 'rec-C/cancel', now })],
    ['dueFaultKeys', now => gate.dueFaultKeys(now)],
    ['beginCheck', now => gate.beginCheck(ticket.key, now)],
    ['finishCheck', now => gate.finishCheck(ticket, 'pending', now)],
    ['saveFailed', now => gate.saveFailed(ticket, now)],
    ['invalidateInFlight', now => gate.invalidateInFlight(now)],
  ]
  for (const [name, call] of entries) {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.throws(() => call(bad), RangeError, `${name} with ${bad}`)
    }
  }
  assert.equal(JSON.stringify(gate.views()), before)
})

// --- J. Review O8, O9 and O1: alert de-duplication, held faults never evicted, S3 alert flag ---

test('(review O8) a key first alerted as not signed by this process, then opened by this process, holds and alerts', () => {
  const gate = new ClLineGate()
  const first = gate.open({ line: LINE, evidence: SETTLE_CONFLICT, recordId: 'rec-A', identity: 'rec-A/evidence', signedByThisProcess: false, now: T0 })
  assert.deepEqual(first, { held: false, reason: 'not_signed_by_this_process', alert: true })
  const held = holdS5(gate, 'rec-A', T0 + MIN)
  assert.equal(held.created, true)
  assert.equal(held.alert, true, 'a new hold always alerts; the earlier not-signed alert of the same key does not suppress it')
  assert.equal(gate.isHeld(LINE), true)
})

test('(review O8) the not-signed alert set is capped at 4096: a held fault keeps the gate closed and the decision is unchanged', () => {
  const gate = new ClLineGate()
  holdS5(gate, 'rec-HELD', T0)
  const before = gate.decide(LINE, 'intake')
  for (let i = 0; i <= 4096; i++) {
    const opened = gate.open({ line: LINE, evidence: SETTLE_CONFLICT, recordId: `old-${i}`, identity: `old-${i}/evidence`, signedByThisProcess: false, now: T0 })
    assert.deepEqual(opened, { held: false, reason: 'not_signed_by_this_process', alert: true }, `first sight of old-${i} alerts`)
  }
  assert.equal(gate.views(LINE).length, 1, 'not-signed keys open no entry, however many are evicted from the alert set')
  assert.equal(gate.isHeld(LINE), true)
  assert.deepEqual(gate.decide(LINE, 'intake'), before)
  assert.deepEqual(gate.decide(LINE, 'intake'), deny('reject_intake'))
})

test('(review O8) an evicted key that reappears alerts at most once more and opens no hold', () => {
  const gate = new ClLineGate()
  const notSigned = (recordId: string) => gate.open({
    line: LINE, evidence: SETTLE_CONFLICT, recordId, identity: `${recordId}/evidence`, signedByThisProcess: false, now: T0,
  })
  assert.equal(notSigned('old-0').alert, true)
  for (let i = 1; i <= 4096; i++) notSigned(`old-${i}`)
  assert.equal(notSigned('old-0').alert, true, 'the evicted key alerts once more')
  assert.equal(notSigned('old-0').alert, false, 'and is de-duplicated again after that')
  assert.equal(gate.isHeld(LINE), false)
  assert.deepEqual(gate.decide(LINE, 'intake'), ALLOW)
})

test('(review O9) held faults are never evicted: 5000 faults stay held and each clears only on its own proof', () => {
  const gate = new ClLineGate()
  for (let i = 0; i < 5000; i++) holdS5(gate, `rec-${i}`, T0)
  assert.equal(gate.views(LINE).length, 5000)
  assert.equal(gate.isHeld(LINE), true)
  const ticket = startCheck(gate, 'rec-0', T0 + MIN)
  assert.deepEqual(gate.finishCheck(ticket, 'proven', T0 + MIN), { kind: 'save_required' })
  assert.deepEqual(gate.confirmSaved(ticket), { kind: 'cleared', lineReopened: false })
  assert.equal(gate.views(LINE).length, 4999, 'only the proven fault leaves the table')
  assert.equal(gate.isHeld(LINE), true)
})

test('(review O1) openCancelUnproven reports its alert like open: a new S3 entry alerts once, a repeat does not', () => {
  const gate = new ClLineGate()
  const first = gate.openCancelUnproven({ line: LINE, recordId: 'rec-C', identity: 'rec-C/cancel', now: T0 })
  assert.equal(first.created, true)
  assert.equal(first.alert, true)
  const again = gate.openCancelUnproven({ line: LINE, recordId: 'rec-C', identity: 'rec-C/cancel', now: T0 + MIN })
  assert.equal(again.created, false)
  assert.equal(again.alert, false)
  assert.equal(gate.isHeld(LINE), true)
})
