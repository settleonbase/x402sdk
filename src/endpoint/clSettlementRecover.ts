// Pure settlement recovery plan: what one settlement proof means for an open intent.
// Nothing here does I/O or keeps state. The reporter (validatorClRewardPayoutReporter.ts) reads the proof, holds the
// intent and the standby state, and applies the plan: it drops rows that another open intent owns, honours a freeze at
// the commit point, commits the credit, and logs the newly skipped rows. This module only says what the proof shows.
import type { ClPaymentProof } from './vdrPayoutSigner.js'

/**
 * What the caller knows beside the proof: the intent's event keys, the keys already observed (paid or skipped), standby, and the keys
 * the intent has handed off to successor intents after a gas-limit refusal (protocol 56).
 */
export type SettlementRecoveryCtx = {
	eventKeys: readonly string[]
	paidKeys: readonly string[]
	standby: boolean
	handedOffKeys?: readonly string[]
}

/** One row the proof adds to the intent: its lowercased event key and its transaction hash. */
export type SettlementRecoveryRow = { eventKey: string; txHash: string }

/**
 * reoffer: the signer has no record of the payment, so the same key is offered again.
 * wait: nothing to credit yet, or a reoffer that standby holds back. A single held row refused for its gas limit is reported in
 *   singleRowGasAnomalyKeys: a protocol anomaly that is alerted, never split and never resent.
 * credit: rows the intent has not observed are paid or skipped; evidence holds the paid rows, skips the skipped rows.
 * fault: the proof is not a trusted terminal answer (unknown, untrusted, or carrying a last failure).
 * shrink_gas_batch: gas-limit refused groups of two or more held rows; shrinkGroups lists each group's event keys in order (protocol 56).
 * complete: every event key of the intent is paid or skipped in this proof. Computed for every kind.
 */
export type SettlementRecoveryPlan = {
	kind: 'reoffer' | 'wait' | 'credit' | 'fault' | 'shrink_gas_batch'
	evidence: SettlementRecoveryRow[]
	skips: SettlementRecoveryRow[]
	complete: boolean
	shrinkGroups?: string[][]
	singleRowGasAnomalyKeys?: string[]
}

const TERMINAL_PARENT_STATES: ReadonlySet<string> = new Set(['PENDING', 'HELD', 'SETTLED'])

/** The parent is UNKNOWN with no row and no last failure: the signer holds no record of this payment. */
function trustedNoPaymentRecord(proof: ClPaymentProof): boolean {
	return proof.status === 'UNKNOWN' && proof.rows.length === 0 && proof.lastFailure === undefined
}

function planOf(
	kind: SettlementRecoveryPlan['kind'],
	complete: boolean,
	evidence: SettlementRecoveryRow[] = [],
	skips: SettlementRecoveryRow[] = [],
): SettlementRecoveryPlan {
	return { kind, evidence, skips, complete }
}

/**
 * The plan for one settlement proof. Standby changes only a reoffer, which waits: a proven payment is still credited, so
 * the caller can record it before any restart. A no-payment record is a reoffer. An unknown, untrusted or failed proof is
 * a fault and credits nothing. Otherwise the rows the intent has not observed are credited: a paid row as evidence, a
 * skipped row as a skip. A row without a transaction hash is never credited.
 */
export function settlementRecoveryPlan(proof: ClPaymentProof, ctx: SettlementRecoveryCtx): SettlementRecoveryPlan {
	const complete = proof.rows.length === ctx.eventKeys.length && proof.rows.every((row) => row.status === 'PAID' || row.status === 'SKIPPED')
	if (trustedNoPaymentRecord(proof)) return planOf(ctx.standby ? 'wait' : 'reoffer', complete)
	if (proof.status === 'UNKNOWN_UNTRUSTED' || proof.status === 'UNKNOWN' || proof.lastFailure !== undefined || !TERMINAL_PARENT_STATES.has(proof.status)) {
		return planOf('fault', complete)
	}
	const observed = new Set(ctx.paidKeys.map((key) => key.toLowerCase()))
	const evidence: SettlementRecoveryRow[] = []
	const skips: SettlementRecoveryRow[] = []
	for (const row of proof.rows) {
		const key = row.eventKey.toLowerCase()
		if (observed.has(key) || !row.txHash) continue
		if (row.status === 'PAID') evidence.push({ eventKey: key, txHash: row.txHash })
		if (row.status === 'SKIPPED') skips.push({ eventKey: key, txHash: row.txHash })
	}
	if (evidence.length || skips.length) return planOf('credit', complete, evidence, skips)
	return gasLimitRecoveryPlan(proof, ctx, observed, complete)
}

/**
 * Gas-limit refused groups (protocol 56), read only once nothing is left to credit. Each group keeps the rows of this intent that are
 * neither credited nor handed off and that the proof lists as held without a transaction hash. Two or more such rows make a shrink
 * group; a single one is a protocol anomaly, alerted and left in place.
 */
function gasLimitRecoveryPlan(proof: ClPaymentProof, ctx: SettlementRecoveryCtx, observed: ReadonlySet<string>, complete: boolean): SettlementRecoveryPlan {
	const owned = new Set(ctx.eventKeys.map((key) => key.toLowerCase()))
	const handed = new Set((ctx.handedOffKeys ?? []).map((key) => key.toLowerCase()))
	const heldUnhanded = new Set(proof.rows.filter((row) => row.status === 'HELD' && row.txHash === undefined).map((row) => row.eventKey.toLowerCase()))
	const shrinkGroups: string[][] = []
	const singleRowGasAnomalyKeys: string[] = []
	for (const group of proof.gasLimitRefusals) {
		const keys: string[] = []
		for (const raw of group.eventKeys) {
			const key = raw.toLowerCase()
			if (!owned.has(key) || observed.has(key) || handed.has(key) || !heldUnhanded.has(key) || keys.includes(key)) continue
			keys.push(key)
		}
		if (keys.length >= 2) shrinkGroups.push(keys)
		else if (keys.length === 1) singleRowGasAnomalyKeys.push(...keys)
	}
	if (shrinkGroups.length > 0) {
		return {
			kind: 'shrink_gas_batch', evidence: [], skips: [], complete, shrinkGroups,
			...(singleRowGasAnomalyKeys.length ? { singleRowGasAnomalyKeys } : {}),
		}
	}
	if (singleRowGasAnomalyKeys.length > 0) return { ...planOf('wait', complete), singleRowGasAnomalyKeys }
	return planOf('wait', complete)
}

/** One row of a gas-limit refused group: its event key and its amount in wei. */
export type GasShrinkRow = { eventKey: string; amountWei: bigint }

/** The settlement lane's cap on one batch: 4 CNET in wei (protocol 54 and 56). */
export const GAS_SHRINK_CAP_WEI = 4_000_000_000_000_000_000n

/** The longest FIFO prefix whose amounts stay within the cap and whose count stays within maxRows. */
function fifoPrefix(rows: readonly GasShrinkRow[], maxRows: number): GasShrinkRow[] {
	const out: GasShrinkRow[] = []
	let sum = 0n
	for (const row of rows) {
		if (out.length >= maxRows || sum + row.amountWei > GAS_SHRINK_CAP_WEI) break
		out.push(row)
		sum += row.amountWei
	}
	return out
}

/**
 * Splits a gas-limit refused group (protocol 56): the first floor(n/2) rows form the left half, the rest the right half. Each half
 * is sent as its longest FIFO prefix within the cap and the row count; the remainder is the successor, left before right, in order.
 * Null when the group has fewer than two rows, or no half has a sendable row: the original keys then keep their original path.
 */
export function shrinkGasRefusedGroup(rows: readonly GasShrinkRow[], maxRows: number): { sends: GasShrinkRow[][]; successor: GasShrinkRow[] } | null {
	if (rows.length < 2) return null
	const half = Math.floor(rows.length / 2)
	const left = rows.slice(0, half)
	const right = rows.slice(half)
	const leftSend = fifoPrefix(left, maxRows)
	const rightSend = fifoPrefix(right, maxRows)
	const sends = [leftSend, rightSend].filter((batch) => batch.length > 0)
	if (sends.length === 0) return null
	return { sends, successor: [...left.slice(leftSend.length), ...right.slice(rightSend.length)] }
}

/** Consecutive FIFO slices of rows: each holds at most maxRows rows and at most the cap in total. One row always fits the cap. */
function consecutiveSlices(rows: readonly GasShrinkRow[], maxRows: number): GasShrinkRow[][] {
	const slices: GasShrinkRow[][] = []
	let current: GasShrinkRow[] = []
	let sum = 0n
	for (const row of rows) {
		if (current.length > 0 && (current.length >= maxRows || sum + row.amountWei > GAS_SHRINK_CAP_WEI)) {
			slices.push(current)
			current = []
			sum = 0n
		}
		current.push(row)
		sum += row.amountWei
	}
	if (current.length) slices.push(current)
	return slices
}

/**
 * Splits a gas-limit refused group into FIFO slices (protocol 56): the first floor(n/2) rows form the left half, the rest the right half.
 * Each half is cut into consecutive slices of at most maxRows rows and at most the cap in total. The slices run left before right and cover
 * every input row, so nothing is lost. Null when the group has fewer than two rows, maxRows is below 1, or one row alone exceeds the cap.
 */
export function sliceGasRefusedGroup(rows: readonly GasShrinkRow[], maxRows: number): GasShrinkRow[][] | null {
	if (rows.length < 2 || maxRows < 1 || rows.some((row) => row.amountWei > GAS_SHRINK_CAP_WEI)) return null
	const half = Math.floor(rows.length / 2)
	return [...consecutiveSlices(rows.slice(0, half), maxRows), ...consecutiveSlices(rows.slice(half), maxRows)]
}

/** The event keys an intent still holds: keys it has handed off are no longer its own (compared without case). */
export function activeIntentEventKeys(eventKeys: readonly string[], handedOffKeys: readonly string[] | undefined): string[] {
	const handed = new Set((handedOffKeys ?? []).map((key) => key.toLowerCase()))
	return eventKeys.filter((key) => !handed.has(key.toLowerCase()))
}

/** The in-memory state a hand-off reads: the optional handedOffKeys of the existing state (no new persistent file). */
export type GasShrinkState = { handedOffKeys?: readonly string[] }

export type GasShrinkResult =
	| { ok: true; handedOffKeys: string[]; sends: GasShrinkRow[][]; successor: GasShrinkRow[] }
	| { ok: false; reason: 'not_splittable' | 'already_handed_off' }

/**
 * Hands a gas-limit refused group off, once, in memory. Pure: the state is not changed; the caller stores the returned handedOffKeys.
 * A group that touches a key already handed off is refused whole, so a repeat never splits the same rows twice.
 */
export function applySettlementGasShrink(state: GasShrinkState, group: readonly GasShrinkRow[], maxRows: number): GasShrinkResult {
	const handed = new Set((state.handedOffKeys ?? []).map((key) => key.toLowerCase()))
	if (group.some((row) => handed.has(row.eventKey.toLowerCase()))) return { ok: false, reason: 'already_handed_off' }
	const shrink = shrinkGasRefusedGroup(group, maxRows)
	if (shrink === null) return { ok: false, reason: 'not_splittable' }
	const moved = group.map((row) => row.eventKey.toLowerCase())
	return { ok: true, handedOffKeys: [...(state.handedOffKeys ?? []), ...moved], sends: shrink.sends, successor: shrink.successor }
}
