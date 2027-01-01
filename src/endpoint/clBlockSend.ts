/**
 * Single-batch sender for the unified CL block line (P2 contract, PM-02 2026-12-31; addendum 2208 D.1).
 *
 * Pure control flow. Every side effect is passed in by the caller. A settlement batch is accepted when the signer accepts its
 * request. A withdraw batch is accepted only when the five-field offer reply is SETTLED: the receipt is final and the flow handoff is committed.
 * The signer holds the POST until it has a terminal answer (its wait is SIGNER_WITHDRAW_WAIT_MS, a test value). The sender never
 * reads the signer's status: not before an offer, not after a timeout, not after a delivery. A resubmission is the signer's
 * business on the original request.
 *
 * Verdicts for a withdraw batch:
 * - paid: accepted.
 * - FAILED, refused, old-format ACCEPTED: not_accepted, counted.
 * - PENDING with reason timeout or busy: unknown, counted (the signer may hold the request).
 * - PENDING with reason stop, locked, shutdown or listener: deferred, not counted.
 * - a send error after bytes of the request left this process: unknown, counted; before that: not_accepted, counted.
 * - ready or balance not met: deferred, not counted.
 * - isolated (D010 POLICY_DENIED with reason isolated): not_accepted, the key is never offered again in this process.
 *
 * Nothing here reads a file or an environment variable, keeps module state, or starts a timer of its own.
 */
import type { ClJobPayment } from './vdrPayoutSigner'
import type { WithdrawBatchRow } from './clWithdrawBatch'
import type { BlockSendVerdict } from './clBlockLoop'
import { createHash } from 'node:crypto'

export type SendableBatch =
	| { lane: 'settlement'; payment: ClJobPayment }
	| { lane: 'withdraw'; key: string; rows: readonly WithdrawBatchRow[] }

/** The signer's record of one withdraw key. Used by the wiring to classify a status answer. The sender never reads it (addendum 2208 D.1). */
export type WithdrawSignerStatus =
	| 'QUEUED'
	| 'SIGNING'
	| 'SENT'
	| 'MINED'
	| 'REVERTED'
	| 'STUCK'
	| 'UNKNOWN'
	| 'UNAVAILABLE'

/** The verdict of one batch. See BlockSendVerdict in clBlockLoop.ts ('deferred' is not counted, and the batch is sent again). */
export type BlockSendOutcome = BlockSendVerdict

/**
 * The signer's reply to one withdraw offer, classed by the sender. The five-field answer (admissionVersion, paymentKey,
 * requestFingerprint, status, reason) gives SETTLED, FAILED or PENDING; nothing else is a success.
 */
export type WithdrawOfferReply =
	/** SETTLED: the receipt is final and the flow handoff is committed. The only success. */
	| { kind: 'settled' }
	/** FAILED with its reason (held, skipped, reverted, cancelled, refused). Counted. */
	| { kind: 'failed'; reason: string }
	/** PENDING. timeout and busy are counted as unknown; stop, locked, shutdown and listener are not counted. */
	| { kind: 'pending'; reason: 'timeout' | 'busy' | 'stop' | 'locked' | 'shutdown' | 'listener' }
	/** Signer ready or balance not met: not counted. */
	| { kind: 'deferred' }
	/** D010 POLICY_DENIED with reason isolated: no POST is repeated for this key in this process. */
	| { kind: 'isolated' }
	/** The request may have left this process (the TLS handshake completed, then a failure). Counted as unknown on both lanes (PM-02 item 2). */
	| { kind: 'unknown'; reason: string }
	/** Any other refusal, or the old-format ACCEPTED reply (not a success under P2). Counted. */
	| { kind: 'refused'; reason: string }

/** The message of the error a main thread throws for an isolated withdraw key (permitWithdraw). The port maps it to 'isolated' with no POST. */
export const CL_WITHDRAW_ISOLATED_ERROR = 'CL_WITHDRAW_ISOLATED'

/** The signer holds an offer until its terminal answer, for at most this long (test value; configured on the signer). */
export const SIGNER_WITHDRAW_WAIT_MS = 90_000
/** The CL POST waits longer than the signer: the exchange's POST budget (clPaymentHttps.CL_POST_TOTAL_MS). */
export const CL_WITHDRAW_POST_TIMEOUT_MS = 120_000

/** First 12 hex of SHA-256 of the lowercase key: the only form of the key that may be logged. */
export function keyDigest(key: string): string {
	return createHash('sha256').update(key.toLowerCase(), 'utf8').digest('hex').slice(0, 12)
}

export type BlockSendDeps = {
	/** Non-null means nothing may be sent now. */
	paused: () => string | null
	/** Resolves only when the signer accepted the settlement request. Any other outcome throws. */
	sendSettlement: (payment: ClJobPayment, signal: AbortSignal) => Promise<WithdrawOfferReply>
	/** True when the withdraw lane may send now (readiness read by the caller). */
	withdrawReady: (signal: AbortSignal) => Promise<boolean>
	/** True when the contract balance covers the total. */
	withdrawFunded: (totalWei: bigint, signal: AbortSignal) => Promise<boolean>
	/** Offers the batch with its key and rows. The POST waits at most CL_WITHDRAW_POST_TIMEOUT_MS. */
	offerWithdraw: (batch: { key: string; rows: readonly WithdrawBatchRow[] }, signal: AbortSignal) => Promise<WithdrawOfferReply>
	log: (line: string) => void
}

const MESSAGE_MAX_CHARS = 120

function errorText(e: unknown): string {
	const raw = (e instanceof Error ? e.message : String(e)).replace(/[\u0000-\u001f\u007f]/g, ' ')
	return Array.from(raw).slice(0, MESSAGE_MAX_CHARS).join('')
}

/** True when the failure came after some bytes of the request left this process (addendum 2208 item 5). */
function sentBytes(e: unknown): boolean {
	return (e as { clTls?: { written?: boolean } } | null)?.clTls?.written === true
}

/**
 * Addendum 2208 item 2 (PM-02 ruling): a send during which a STOP hold began, or the standby epoch moved, is not a refusal of the
 * signer. `marks` is read before and after the send. When the marks changed and the verdict is not_accepted, unknown or a throw, the
 * verdict is deferred. A verdict that is accepted, paused or deferred stands, and a send whose signal was aborted keeps its verdict.
 */
export function guardSendAcrossStop<T>(
	send: (batch: T, signal: AbortSignal) => Promise<BlockSendOutcome>,
	marks: () => string,
): (batch: T, signal: AbortSignal) => Promise<BlockSendOutcome> {
	return async (batch, signal) => {
		const before = marks()
		let verdict: BlockSendOutcome
		try {
			verdict = await send(batch, signal)
		} catch (e) {
			if (!signal.aborted && marks() !== before) return 'deferred'
			throw e
		}
		if (signal.aborted) return verdict
		if (verdict !== 'not_accepted' && verdict !== 'unknown') return verdict
		return marks() !== before ? 'deferred' : verdict
	}
}

/** Builds the sender. It takes no options and reads no status. */
export function createBlockSender(deps: BlockSendDeps): (batch: SendableBatch, signal: AbortSignal) => Promise<BlockSendOutcome> {
	/** Keys the signer refused as isolated in this process. Never offered again here; the alert is written once per key. */
	const isolatedKeys = new Set<string>()

	/** One verdict table for both lanes (addendum 2208 D.2): the same five-field reply gives the same verdict on either lane. */
	const verdictOf = (reply: WithdrawOfferReply, lane: 'settlement' | 'withdraw', key: string, rows: readonly WithdrawBatchRow[]): BlockSendOutcome => {
		// Same field order as the base log lines: lane, outcome, key. Log monitors match `lane=<lane> outcome=<outcome>`.
		const line = (outcome: string): string => `[cl-send] lane=${lane} outcome=${outcome} key=${keyDigest(key)}`
		switch (reply.kind) {
			case 'settled':
				return 'accepted'
			case 'failed':
				deps.log(`${line('failed')} reason=${reply.reason.slice(0, MESSAGE_MAX_CHARS)}`)
				return 'not_accepted'
			case 'isolated':
				isolatedKeys.add(key)
				deps.log(`${line('isolated')} block=${(rows[0] as { block?: number } | undefined)?.block ?? 'none'}`)
				return 'not_accepted'
			case 'refused':
				deps.log(`${line('refused')} reason=${reply.reason.slice(0, MESSAGE_MAX_CHARS)}`)
				return 'not_accepted'
			case 'deferred':
				return 'deferred'
			case 'unknown':
				deps.log(`${line('unknown')} reason=${reply.reason.slice(0, MESSAGE_MAX_CHARS)}`)
				return 'unknown'
			case 'pending':
				// Timeout and busy: the signer may hold the request, so the result is unknown. Counted; the same key is offered again.
				if (reply.reason === 'timeout' || reply.reason === 'busy') {
					deps.log(`${line('unknown')} reason=${reply.reason}`)
					return 'unknown'
				}
				// stop, locked, shutdown and listener are not counted.
				return 'deferred'
		}
	}

	const sendSettlementBatch = async (payment: ClJobPayment, signal: AbortSignal): Promise<BlockSendOutcome> => {
		if (deps.paused() !== null) return 'paused'
		let reply: WithdrawOfferReply
		try {
			reply = await deps.sendSettlement(payment, signal)
		} catch (e) {
			const sent = sentBytes(e)
			deps.log(`[cl-send] lane=settlement outcome=${sent ? 'unknown' : 'error'} msg=${errorText(e)}`)
			return sent ? 'unknown' : 'not_accepted'
		}
		return verdictOf(reply, 'settlement', payment.idempotencyKey, [])
	}

	const offerWithdraw = async (key: string, rows: readonly WithdrawBatchRow[], signal: AbortSignal): Promise<BlockSendOutcome> => {
		if (isolatedKeys.has(key)) return 'not_accepted'
		let reply: WithdrawOfferReply
		try {
			// Readiness and funding are global conditions: not counted, the batch waits and is offered again.
			if (!(await deps.withdrawReady(signal))) return 'deferred'
			const total = rows.reduce((sum, row) => sum + row.amountWei, 0n)
			if (!(await deps.withdrawFunded(total, signal))) {
				deps.log(`[cl-send] lane=withdraw outcome=shortfall key=${keyDigest(key)}`)
				return 'deferred'
			}
			reply = await deps.offerWithdraw({ key, rows }, signal)
		} catch (e) {
			const sent = sentBytes(e)
			deps.log(`[cl-send] lane=withdraw outcome=${sent ? 'unknown' : 'error'} key=${keyDigest(key)} msg=${errorText(e)}`)
			return sent ? 'unknown' : 'not_accepted'
		}
		return verdictOf(reply, 'withdraw', key, rows)
	}

	return async (batch: SendableBatch, signal: AbortSignal): Promise<BlockSendOutcome> => {
		if (signal.aborted) return 'not_accepted'
		if (deps.paused() !== null) return 'paused'
		if (batch.lane === 'settlement') return sendSettlementBatch(batch.payment, signal)
		return offerWithdraw(batch.key, batch.rows, signal)
	}
}
