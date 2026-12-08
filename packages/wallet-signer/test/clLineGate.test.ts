import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ClLineGate,
  LINE_REASON_PAYMENT_EVIDENCE,
  LINE_RECHECK_INTERVAL_MS,
  triggersLineGate,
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
const MIN = LINE_RECHECK_INTERVAL_MS
const SETTLE_CONFLICT: FaultEvidence = { lane: 'settlement', cause: 'conflicting_event' }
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

test('(protocol 43, case 7a) settlement evidence conflicts trigger; valid PAID, SKIPPED and no-event PAID do not', () => {
  for (const cause of [
    'duplicate_event',
    'conflicting_event',
    'decode_or_field_invalid',
    'suspicious_attribution',
    'binding_conflict',
    'two_final_settled',
  ] as const) {
    assert.equal(triggersLineGate({ lane: 'settlement', cause }), true, cause)
  }
  for (const cause of ['valid_paid', 'no_event_paid', 'valid_skipped'] as const) {
    assert.equal(triggersLineGate({ lane: 'settlement', cause }), false, cause)
  }
})

test('(plan case 7b) withdraw mismatches of hash, from, to and block each trigger', () => {
  for (const cause of ['hash_mismatch', 'from_mismatch', 'to_mismatch', 'block_mismatch', 'block_field_invalid'] as const) {
    assert.equal(triggersLineGate({ lane: 'withdraw', cause }), true, cause)
  }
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
    gate.releaseCancelUnproven({ line: LINE, recordId: 'rec-A', identity: 'rec-A/cancel' }),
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
    gate.releaseCancelUnproven({ line: LINE, recordId: 'rec-A', identity: 'rec-OTHER' }),
    { released: false, lineReopened: false },
  )
  assert.equal(gate.isHeld(LINE), true)
  assert.deepEqual(
    gate.releaseCancelUnproven({ line: LINE, recordId: 'rec-A', identity: 'rec-A/cancel' }),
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
