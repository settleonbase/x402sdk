/**
 * The withdraw intent engine: the persistence order of one batch, and the signer's status and refusal rules.
 *
 * The engine drives the withdraw intents through the durable steps. Every outside effect is a dependency: the signer's offer and status,
 * the holds write and the ledger view of the holds. The engine reads no chain and opens no socket, so the crash table can be tested step
 * by step with synthetic answers.
 *
 *   appendOpen (OPEN, fsync)                     the batch is durable before it is offered
 *   offer (cl-withdraw-v1 admission)             accepted, waiting, refused, returned, rejected, or unknown
 *   status MINED                                 setStatus CONFIRMED (durable), from the signer's answer alone
 *   writeHolds (one atomic write)                all N keys in one write; a failure leaves the intent CONFIRMED
 *   setStatus CLOSED                             after the holds are durable
 *
 * A returned batch is not paid and holds nothing: its rows are rolled back into the scan (releaseRows) first, and only then is the record
 * CLOSED with no holds. The rows are read again and may be offered under a new key. A failed rollback leaves the record OPEN.
 *
 * Each pass (advanceWithdrawIntents) reads the signer's status of every OPEN record and acts on it:
 *  - QUEUED, SIGNING, SENT: wait. No timer; the next pass reads again. The UNKNOWN run of the key is cleared.
 *  - MINED: the batch is booked from the answer. Nothing is read from the chain.
 *  - REVERTED: only a failure matching the current accepted attempt and its observed SENT hash can permit another offer.
 *  - UNKNOWN: query only unless the current run knows the last attempt was not admitted. A recovered OPEN alone is not proof.
 *  - STUCK: waits, as QUEUED does: no hold, no resend, not counted. UNKNOWN_UNTRUSTED: alert, no resend.
 * At intake nothing is queued or signed. A waiting answer keeps the key. A refusal with reason route or policy keeps the record OPEN and waits. A refusal
 * without a reason (an older signer) is retried, and the count has no limit and holds nothing. A returned answer closes the record without
 * holds (returnRecord). A rejection keeps the record OPEN and waits. Nothing in this engine writes HELD; a HELD record of an older sidecar is read as OPEN (clWithdrawIntents.ts).
 *
 * Only an offer or a reoffer is a send. Without allowSend (the lane readiness is not withdrawReady) the pass reads and settles only.
 */
import type { WithdrawBatchRow } from './clWithdrawBatch'
import { withdrawalEventKey } from './vdrDualCursor'
import type { WithdrawIntentRecord, WithdrawIntentSidecar } from './clWithdrawIntents'
import type { SignerReplyCategory } from './vdrPayoutSigner'

/** The POLICY_DENIED reasons (error.data.reason, and the refusal of an UNKNOWN status). */
export type WithdrawRefusalReason = 'stop' | 'route' | 'policy' | 'key_conflict'

/**
 * The signer's answer to one offer (cl-withdraw-v1 admission), as the withdraw lane reads it. The outcome follows the error code and, for
 * POLICY_DENIED, data.reason. The class from the shared table (vdrPayoutSigner.ts) is for the log only and never changes the outcome.
 *  - `accepted`: ACCEPTED with the same key.
 *  - `waiting`: QUEUE_FULL (-32012), LOCKED (-32001), and POLICY_DENIED with reason `stop`. The same key is offered again later.
 *  - `refused`: POLICY_DENIED with reason `route` or `policy`, or with no reason at all (data absent, not an object, or without a reason).
 *    `reason` is `route`, `policy` or null. Nothing was queued or signed.
 *  - `returned`: the signer refused the request as a whole, so its rows are offered again under a new key: INVALID_PARAMS (-32602), a parse error
 *    (-32700), an invalid request (-32600), and POLICY_DENIED with reason `key_conflict` or `format`. `reason` is the signer's reason, or null.
 *  - `rejected`: the unknown method (-32601), and POLICY_DENIED with any other reason: null, a non-string, `line`, or any other text.
 *  - `gas`: GAS_PRICE_TOO_HIGH (-32006): the gas price is above the cap, nothing signed. The gas standby is raised; the record stays OPEN with
 *    its key and rows, is not held and counts nothing.
 *  - `unknown`: a reply that is not a correlated answer, a reply that contradicts itself, an error without an integer code, a transport failure,
 *    and every other code: -32002, -32004, -32005, -32007, -32009, -32010, -32011, -32603 and any unlisted code. The record stays OPEN.
 */
export type WithdrawOfferOutcome =
	| { kind: 'accepted' }
	| { kind: 'waiting' }
	| { kind: 'refused'; code: number; message: string; reason: 'route' | 'policy' | null }
	| { kind: 'returned'; code: number; message: string; reason: string | null }
	| { kind: 'rejected'; code: number; message: string }
	| { kind: 'gas'; code: number; message: string }
	| { kind: 'unknown'; reason: string }

export type WithdrawSignerStatus = 'QUEUED' | 'SIGNING' | 'SENT' | 'MINED' | 'REVERTED' | 'STUCK' | 'UNKNOWN' | 'UNKNOWN_UNTRUSTED'

/**
 * The last intake refusal the signer names with an UNKNOWN status. A reason outside the four known reasons is `other`:
 * an ordinary UNKNOWN for the count, with its text in `detail` for the alert.
 */
export type WithdrawStatusRefusal = { code: number; reason: WithdrawRefusalReason | 'other'; detail?: string }

/** The signer's local status of one key (signer_getClWithdraw), or unavailable when no answer was read. */
export type WithdrawStatusAnswer =
	| { kind: 'status'; status: WithdrawSignerStatus; epoch: string; hash?: string; refusal?: WithdrawStatusRefusal }
	/** `category` is the status table's class of a refused status request; the engine acts on unavailable the same either way. */
	| { kind: 'unavailable'; reason: string; category?: SignerReplyCategory }

/** Consecutive status reads that could not be read, for one OPEN key, before one critical alert. */
export const WITHDRAW_STATUS_UNREADABLE_ALERT = 3

/**
 * Per-process memory (never persisted). The counts that must survive a restart are in the sidecar: unknownRun, reverts and revertHash.
 *  - epoch: the signer epoch last read. A change clears retry evidence.
 *  - acceptedAfter: last failure hash (or null) at local acceptance. The same failure cannot authorize a second retry.
 *  - noReasonRefusals: consecutive refusals without a reason, per key. The UNKNOWN answer that follows such a refusal is the same event, so
 *    the refusal count governs it and the UNKNOWN run is not counted.
 *  - statusUnreadable: consecutive status reads of one OPEN key that gave no answer. Reset by any readable answer.
 *  - returnRun: batches returned in a row, since the last accepted offer. The return alerts follow it.
 *  - returnedSkip: event keys of the rows of returned batches that the next batch leaves out once (the caller adds and consumes them).
 */
export type WithdrawEngineMemo = {
	epoch: string | null
	acceptedAfter: Map<string, string | null>
	sent: Map<string, { hash: string; epoch: string }>
	/** Positive evidence of non-admission. Never inferred from a missing status or restored after restart. */
	notAdmitted: Set<string>
	pendingReturns: Map<string, string | null>
	noReasonRefusals: Map<string, number>
	statusUnreadable: Map<string, number>
	/** Alerts already raised, so a standing condition is reported once. */
	alerted: Set<string>
	returnRun: number
	returnedSkip: Set<string>
}

export function newWithdrawEngineMemo(): WithdrawEngineMemo {
	return {
		epoch: null,
		acceptedAfter: new Map(),
		sent: new Map(),
		notAdmitted: new Set(),
		pendingReturns: new Map(),
		noReasonRefusals: new Map(),
		statusUnreadable: new Map(),
		alerted: new Set(),
		returnRun: 0,
		returnedSkip: new Set(),
	}
}

export type WithdrawEngineDeps = {
	sidecar: WithdrawIntentSidecar
	keyArray: string
	/** Stops work owned by an expired reporter generation before it applies a late answer. */
	isCurrent?: () => boolean
	/** Offers the record's batch under its key. Only called for OPEN records. */
	offer: (record: WithdrawIntentRecord, terminalRetry?: boolean) => Promise<WithdrawOfferOutcome>
	/** Recover the observation slot, never a send permission. */
	observeOpen?: (record: WithdrawIntentRecord) => void
	/** The signer's status of one key. */
	status: (key: string) => Promise<WithdrawStatusAnswer>
	/** Writes the holds of these event keys in one atomic write. Throws when the write is not certain. */
	writeHolds: (eventKeys: readonly string[]) => Promise<void>
	/** Whether the ledger already holds every one of these event keys (the state after writeHolds). */
	holdsContain: (eventKeys: readonly string[]) => boolean
	/**
	 * Optional: one read of the held event keys (lower case). One judgement reads it once; the next judgement after an await reads it again.
	 * Without it each key is asked through holdsContain, one read per key.
	 */
	holdsSnapshot?: () => ReadonlySet<string>
	/**
	 * Returns these rows to the lane: the scan is rolled back so the rows are read again. Called for a returned record while it is OPEN, and
	 * the record is CLOSED only after it returns. Throws when the rollback does not happen.
	 */
	releaseRows: (rows: readonly WithdrawBatchRow[]) => Promise<void>
	alert: (message: string) => void
	/** Raises (true) or ends (false) the gas standby the signer's gas-price refusals and accepted offers report. */
	gasSignal?: (active: boolean) => void
	/**
	 * Observes the engine's facts for the standby observer. Only observed: the return is ignored and a throw is swallowed, so a pass
	 * never changes because of it.
	 */
	report?: (observation: WithdrawObservation) => void
	/**
	 * Tells the signer that a withdraw's record is CLOSED (booked or returned): its parent is committed, so the payment hook held for it closes.
	 * Awaited. A throw is swallowed: the close is already written, and the reporter logs its own failure.
	 */
	parentCommitted?: (key: string) => Promise<void>
	memo: WithdrawEngineMemo
}

/** A fact the engine observed in a pass: an UNKNOWN answer, a new REVERTED hash, a STUCK answer, or an intake refusal. */
export type WithdrawObservation = { key: string; kind: 'unknown' | 'reverted' | 'stuck' | 'refused' }

/**
 * The redacted log line for one observation: the kind and a short prefix of the intent key, nothing else (no rows, addresses, amounts or hashes).
 * It is a record for readers of the log. No decision reads it, and no count is kept from it.
 */
export function withdrawObservationLine(observation: WithdrawObservation): string {
	return 'withdraw observation kind=' + observation.kind + ' key=' + String(observation.key).slice(0, 10)
}

export type WithdrawAdvanceReport = { offered: number; settled: number; held: number; returned: number }

/** The event keys of a batch's rows: the holds keys, the same keys the lane and the ledger use. */
export function withdrawEventKeysOf(rows: readonly WithdrawBatchRow[]): string[] {
	return rows.map((row) => withdrawalEventKey(row.block, row.idx).toLowerCase())
}

/** The held state of these keys from one read: every key held, and at least one key held. An empty list is neither. */
function holdsOf(deps: WithdrawEngineDeps, keys: readonly string[]): { all: boolean, some: boolean } {
	if (keys.length === 0) return { all: false, some: false }
	const snapshot = deps.holdsSnapshot?.()
	const held = (key: string): boolean => snapshot ? snapshot.has(key.toLowerCase()) : deps.holdsContain([key])
	return { all: keys.every(held), some: keys.some(held) }
}

/** appendOpen, then offer, for a newly assembled batch. Throws, before any offer, when the record cannot be made durable. */
export async function startWithdrawIntent(deps: WithdrawEngineDeps, rows: readonly WithdrawBatchRow[]): Promise<WithdrawIntentRecord> {
	if (deps.isCurrent?.() === false) throw new Error('CL_WORKER_GENERATION_STALE')
	if (!deps.keyArray?.trim()) throw new Error('WITHDRAW_ROUTE_UNKNOWN')
	if (holdsOf(deps, withdrawEventKeysOf(rows)).some) throw new Error('WITHDRAW_EVENT_ALREADY_PAID')
	const record = deps.sidecar.appendOpen(rows, deps.keyArray)
	await offerRecord(deps, record)
	return deps.sidecar.get(record.key) ?? record
}

function alertOnce(deps: WithdrawEngineDeps, key: string, tag: string, message: string): void {
	const id = key + '|' + tag
	if (deps.memo.alerted.has(id)) return
	deps.memo.alerted.add(id)
	deps.alert(message)
}

/** Observes one fact for the standby observer. The return is ignored and a throw is swallowed: the observer never changes a pass. */
function observe(deps: WithdrawEngineDeps, key: string, kind: WithdrawObservation['kind']): void {
	try {
		deps.report?.({ key, kind })
	} catch {
		// The observer cannot change the outcome of a pass.
	}
}

/** Reports the parent committed for a CLOSED record. The close is already written, so a throw here changes nothing and is swallowed. */
async function reportParentCommitted(deps: WithdrawEngineDeps, key: string): Promise<void> {
	try {
		await deps.parentCommitted?.(key)
	} catch {
		// The close stands; the reporter logs its own signer-fact failure.
	}
}

/** One offer under the record's key, and the answer's effect. Nothing is sent again from here. Returns the outcome. */
async function offerRecord(deps: WithdrawEngineDeps, record: WithdrawIntentRecord, terminalRetry = false): Promise<WithdrawOfferOutcome> {
	if (deps.isCurrent?.() === false) return { kind: 'waiting' }
	const key = record.key
	let outcome: WithdrawOfferOutcome
	deps.sidecar.assertOffer(record, deps.keyArray)
	if (holdsOf(deps, withdrawEventKeysOf(record.rows)).some) throw new Error('WITHDRAW_EVENT_ALREADY_PAID')
	deps.memo.sent.delete(key)
	try {
		deps.memo.notAdmitted.delete(key)
		deps.memo.acceptedAfter.delete(key)
		outcome = await deps.offer(record, terminalRetry)
	} catch {
		outcome = { kind: 'unknown', reason: 'offer_threw' }
	}
	if (deps.isCurrent?.() === false) return { kind: 'waiting' }
	if (outcome.kind === 'waiting' || outcome.kind === 'gas' || outcome.kind === 'refused') deps.memo.notAdmitted.add(key)
	switch (outcome.kind) {
		case 'accepted':
			deps.memo.acceptedAfter.set(key, record.revertHash ?? null)
			deps.memo.noReasonRefusals.delete(key)
			deps.memo.returnRun = 0
			// An accepted offer never lowers the gas standby: only the readiness read ends it.
			break
		case 'gas':
			deps.gasSignal?.(true)
			break
		case 'waiting':
			break
		case 'unknown':
			alertOnce(deps, key, 'offer_unknown', 'withdraw offer outcome unknown (' + outcome.reason + '); the record stays OPEN key=' + key)
			break
		case 'returned':
			await returnRecord(deps, record, outcome.reason)
			break
		case 'rejected':
			alertOnce(deps, key, 'rejected', 'withdraw offer rejected by the signer (code=' + outcome.code + ' ' + outcome.message + '); the record stays OPEN and waits key=' + key)
			break
		case 'refused':
			refuseAtIntake(deps, record, outcome)
			break
	}
	return outcome
}

/** The intake refusal: nothing was queued or signed. */
function refuseAtIntake(deps: WithdrawEngineDeps, record: WithdrawIntentRecord, refusal: Extract<WithdrawOfferOutcome, { kind: 'refused' }>): void {
	const key = record.key
	const detail = 'refused at intake code=' + refusal.code + ' reason=' + (refusal.reason ?? 'absent') + ' ' + refusal.message
	observe(deps, key, 'refused')
	if (refusal.reason === null) {
		// An older signer gives no reason. Retried on the next pass with the rows kept; the count is kept, with no limit and no hold.
		const refusals = (deps.memo.noReasonRefusals.get(key) ?? 0) + 1
		deps.memo.noReasonRefusals.set(key, refusals)
		return
	}
	// A route or policy refusal keeps the record OPEN and waits; nothing is queued or signed, so nothing is held for a person.
	alertOnce(deps, key, 'refused', 'withdraw intake refused (' + detail + '); the record stays OPEN and waits key=' + key)
}

/**
 * A returned batch: its rows go back to the lane. releaseRows rolls the scan back first, so the rows are read again, and only then is the
 * record CLOSED, with no holds, and its per-key counts cleared. A failed rollback keeps the record OPEN; only the local release is retried after a trusted missing status.
 * The returns in a row are alerted on the first three and then on every fifteenth (1, 2, 3, 18, 33, ...). Returns whether the record was closed.
 */
async function returnRecord(deps: WithdrawEngineDeps, record: WithdrawIntentRecord, reason: string | null): Promise<boolean> {
	const key = record.key
	try {
		await deps.releaseRows(record.rows)
	} catch (e) {
		deps.memo.pendingReturns.set(key, reason)
		alertOnce(deps, key, 'return_failed', 'critical: withdraw batch could not be returned to the lane (' + (e as Error).message + '); the record stays OPEN and is returned again key=' + key)
		return false
	}
	if (deps.isCurrent?.() === false) return false
	deps.sidecar.setStatus(key, 'CLOSED', {}, true)
	deps.memo.pendingReturns.delete(key)
	deps.memo.notAdmitted.delete(key)
	deps.memo.noReasonRefusals.delete(key)
	deps.memo.acceptedAfter.delete(key)
	clearStatusUnreadable(deps, key)
	await reportParentCommitted(deps, key)
	if (deps.isCurrent?.() === false) return true
	const run = deps.memo.returnRun + 1
	deps.memo.returnRun = run
	if (run <= 3 || (run - 3) % 15 === 0) {
		const total = record.rows.reduce((sum, row) => sum + row.amountWei, 0n)
		deps.alert(
			'withdraw batch returned by the signer (reason=' + (reason ?? 'absent') + '): its rows go back to the lane and are offered again under a new key; ' +
				'returned key=' + key + ' rows=' + record.rows.length + ' total_wei=' + total + '; returned ' + run + ' times in a row'
		)
	}
	return true
}

async function readStatus(deps: WithdrawEngineDeps, key: string): Promise<WithdrawStatusAnswer> {
	try {
		return await deps.status(key)
	} catch {
		return { kind: 'unavailable', reason: 'status_threw' }
	}
}

/**
 * A status that cannot be read is no verdict, and nothing is resent for it. The third read in a row that fails, for one
 * OPEN key, raises one critical alert for that streak; a readable answer ends the streak and allows the next alert.
 */
function noteStatusUnreadable(deps: WithdrawEngineDeps, key: string, reason: string): void {
	const run = (deps.memo.statusUnreadable.get(key) ?? 0) + 1
	deps.memo.statusUnreadable.set(key, run)
	if (run === WITHDRAW_STATUS_UNREADABLE_ALERT) {
		alertOnce(deps, key, 'status_unreadable', 'critical: withdraw status unreadable ' + run + ' times in a row (' + reason + '); the record stays OPEN, nothing is resent key=' + key)
	}
}

function clearStatusUnreadable(deps: WithdrawEngineDeps, key: string): void {
	deps.memo.statusUnreadable.delete(key)
	deps.memo.alerted.delete(key + '|status_unreadable')
}

/**
 * writeHolds and setStatus CLOSED for a CONFIRMED record. When the holds already contain every key (a crash after writeHolds), only setStatus CLOSED is written. A failed or uncertain
 * holds write leaves the record CONFIRMED; the next pass writes the holds again. Nothing is offered again on this path.
 */
export async function settleConfirmed(deps: WithdrawEngineDeps, record: WithdrawIntentRecord): Promise<WithdrawIntentRecord> {
	if (deps.isCurrent?.() === false) return deps.sidecar.get(record.key) ?? record
	const keys = withdrawEventKeysOf(record.rows)
	if (!deps.holdsContain(keys)) {
		try {
			await deps.writeHolds(keys)
		} catch (e) {
			deps.alert('withdraw holds write uncertain (' + (e as Error).message + '); intent stays CONFIRMED and the holds are written again key=' + record.key)
			return deps.sidecar.get(record.key) ?? record
		}
	}
	if (deps.isCurrent?.() === false) return deps.sidecar.get(record.key) ?? record
	const closed = deps.sidecar.setStatus(record.key, 'CLOSED')
	// The unreadable-status streak of a closed key ends with it.
	clearStatusUnreadable(deps, record.key)
	await reportParentCommitted(deps, record.key)
	return closed
}

/** An epoch change revokes in-memory retry evidence. */
function noteEpoch(deps: WithdrawEngineDeps, epoch: string): void {
	const previous = deps.memo.epoch
	deps.memo.epoch = epoch
	if (previous !== null && previous !== epoch) {
		deps.memo.sent.clear()
		deps.memo.pendingReturns.clear()
		deps.memo.acceptedAfter.clear()
		deps.memo.notAdmitted.clear()
		deps.alert('signer epoch changed (' + previous + ' -> ' + epoch + '): query open intents without carrying send permissions forward')
	}
}

/** A status other than UNKNOWN ends the run of consecutive UNKNOWN answers. Written only when the count is not already zero. */
function clearUnknownRun(deps: WithdrawEngineDeps, record: WithdrawIntentRecord): void {
	if (record.unknownRun !== 0) deps.sidecar.setStatus(record.key, 'OPEN', { unknownRun: 0 })
}

function refusalText(refusal: WithdrawStatusRefusal | undefined): string {
	if (!refusal) return 'none'
	// The reason text the signer gave is kept in the alert, even when it is outside the four known reasons.
	const reason = refusal.reason === 'other' ? 'other: ' + (refusal.detail ?? '') : refusal.reason
	return 'code=' + refusal.code + ' reason=' + reason
}

/**
 * REVERTED: a distinct hash counts once and is persisted before any resend; nothing holds the intent. The same hash is not counted
 * again. A disabled pass may defer a proven retry; an old hash alone never authorizes a new send.
 */
async function advanceReverted(deps: WithdrawEngineDeps, record: WithdrawIntentRecord, hash: string, allowSend: boolean): Promise<'offered' | null> {
	const key = record.key
	const memo = deps.memo
	let current = record
	if (record.revertHash !== hash) {
		const reverts = record.reverts + 1
		current = deps.sidecar.setStatus(key, 'OPEN', { reverts, revertHash: hash, unknownRun: 0 })
		observe(deps, key, 'reverted')
	} else {
		clearUnknownRun(deps, record)
	}
	// A failure hash already recorded before a send cannot clear uncertainty about that later send.
	const sent = memo.sent.get(key)
	if (!allowSend || !memo.acceptedAfter.has(key) || memo.acceptedAfter.get(key) === hash ||
		!sent || sent.epoch !== memo.epoch || sent.hash !== hash) return null
	await offerRecord(deps, current, true)
	if (deps.isCurrent?.() === false) return null
	return 'offered'
}

// A status read cannot disprove a late acceptance. Only a known non-admission can resume the original offer.
async function advanceUnknown(deps: WithdrawEngineDeps, record: WithdrawIntentRecord, refusal: WithdrawStatusRefusal | undefined, allowSend: boolean): Promise<'offered' | 'returned' | null> {
	observe(deps, record.key, 'unknown')
	if (!allowSend) return null
	if (deps.memo.pendingReturns.has(record.key)) {
		return await returnRecord(deps, record, deps.memo.pendingReturns.get(record.key) ?? null) ? 'returned' : null
	}
	if (!deps.memo.notAdmitted.has(record.key)) {
		alertOnce(deps, record.key, 'unknown_observe', 'withdraw admission unresolved (' + refusalText(refusal) + '); observing original key=' + record.key)
		return null
	}
	if (refusal?.reason === 'key_conflict') {
		return (await returnRecord(deps, record, refusal.reason)) ? 'returned' : null
	}
	const outcome = await offerRecord(deps, record)
	if (deps.isCurrent?.() === false) return null
	if (outcome.kind === 'returned' && deps.sidecar.get(record.key)?.status === 'CLOSED') return 'returned'
	return 'offered'
}

/** One OPEN record in one pass: the signer's status decides. Returns what the pass did, or null when it only waited. */
async function advanceOpen(deps: WithdrawEngineDeps, record: WithdrawIntentRecord, allowSend: boolean): Promise<'offered' | 'settled' | 'returned' | null> {
	const key = record.key
	const memo = deps.memo
	// The holds list is the lane's whole held set, not a ledger of payments: it also carries historical frozen and held keys that were never paid.
	// A record whose rows all sit in it is therefore NOT paid by that fact. Only a MINED answer for the original key pays (it closes through
	// settleConfirmed, which writes no holds that are already there). Until then the record is query-only: nothing is offered, held or closed.
	const keys = withdrawEventKeysOf(record.rows)
	// One read of the holds serves both judgements below; it is read again on the next pass, after the awaits.
	const holds = holdsOf(deps, keys)
	if (holds.all) {
		allowSend = false
		alertOnce(deps, key, 'held_unproven', 'withdraw rows all sit in the held set but are not proven paid; query only, never offered or closed without a MINED answer key=' + key)
	}
	// Partial holds are not a verdict on the other rows. Query the original batch but never replay it.
	const partial = holds.some
	if (partial || !record.first) {
		allowSend = false
		alertOnce(deps, key, 'unproven', 'withdraw rows partially held or first request not bound; query only key=' + key)
	}
	if (!memo.notAdmitted.has(key)) deps.observeOpen?.(record)
	const answer = await readStatus(deps, key)
	if (deps.isCurrent?.() === false) return null
	if (answer.kind === 'unavailable') {
		noteStatusUnreadable(deps, key, answer.reason)
		return null
	}
	clearStatusUnreadable(deps, key)
	noteEpoch(deps, answer.epoch)
	if (answer.status !== 'UNKNOWN') {
		memo.notAdmitted.delete(key)
		memo.pendingReturns.delete(key)
	}
	switch (answer.status) {
		case 'QUEUED':
		case 'SIGNING':
			memo.sent.delete(key)
			clearUnknownRun(deps, record)
			return null
		case 'SENT':
			if (answer.hash && memo.acceptedAfter.has(key)) memo.sent.set(key, { hash: answer.hash, epoch: answer.epoch })
			else memo.sent.delete(key)
			clearUnknownRun(deps, record)
			return null
		case 'STUCK':
			memo.sent.delete(key)
			// STUCK waits, as QUEUED does: no hold, no resend, not counted; the next pass reads it again.
			observe(deps, key, 'stuck')
			clearUnknownRun(deps, record)
			return null
		case 'UNKNOWN_UNTRUSTED':
			memo.sent.delete(key)
			clearUnknownRun(deps, record)
			alertOnce(deps, key, 'untrusted', 'signer journal is not trusted (UNKNOWN_UNTRUSTED); no resend key=' + key)
			return null
		case 'MINED': {
			// Booked from the signer's answer alone: no chain read, and no block number or hash is stored. The counts end with a settled
			// batch, so a crash after this line writes only the holds on restart.
			memo.acceptedAfter.delete(key)
			memo.sent.delete(key)
			const confirmed = deps.sidecar.setStatus(key, 'CONFIRMED', { unknownRun: 0, reverts: 0, revertHash: null })
			await settleConfirmed(deps, confirmed)
			return 'settled'
		}
		case 'REVERTED': {
			if (answer.hash === undefined) return null
			const result = await advanceReverted(deps, record, answer.hash, allowSend)
			return result === 'offered' ? 'offered' : null
		}
		case 'UNKNOWN':
			return advanceUnknown(deps, record, answer.refusal, allowSend)
	}
}

/**
 * The part of a pass that needs no signer: the holds of CONFIRMED records. Run before any readiness gate, because a confirmed batch's holds
 * are written whatever the gates say.
 */
export async function settleWithdrawHolds(deps: WithdrawEngineDeps): Promise<number> {
	// Only the unfinished records can be acted on here (CONFIRMED); a CLOSED record is never copied.
	const records = deps.sidecar.unfinished()
	let settled = 0
	for (const record of records) {
		if (deps.isCurrent?.() === false) break
		if (record.status !== 'CONFIRMED') continue
		settled += 1
		await settleConfirmed(deps, record)
	}
	return settled
}

/**
 * One pass over the intents: settleWithdrawHolds, then each OPEN record is read and acted on by advanceOpen. Only allowSend lets a pass
 * offer a batch.
 */
export async function advanceWithdrawIntents(deps: WithdrawEngineDeps, allowSend: boolean): Promise<WithdrawAdvanceReport> {
	const report: WithdrawAdvanceReport = { offered: 0, settled: 0, held: 0, returned: 0 }
	if (deps.isCurrent?.() === false) return report
	report.settled = await settleWithdrawHolds(deps)
	if (deps.isCurrent?.() === false) return report
	// Only OPEN records are offered or read here, and each is unfinished.
	for (const record of deps.sidecar.unfinished()) {
		if (deps.isCurrent?.() === false) break
		if (record.status !== 'OPEN') continue
		const result = await advanceOpen(deps, record, allowSend)
		if (result === 'offered') report.offered += 1
		if (result === 'settled') report.settled += 1
		if (result === 'returned') report.returned += 1
	}
	return report
}
