/**
 * Single-batch sender for the unified CL block line.
 *
 * Pure control flow. Every side effect is passed in by the caller. A settlement batch is accepted when the signer accepts its
 * request. A withdraw batch is accepted only when the signer reports it SENT or MINED: after an offer is accepted, the sender
 * polls the signer's status for that key, at most withdrawMaxPolls times. If the status is still not settled after that, the
 * verdict is 'unknown' (the result is not known, not 'not paid'). An UNKNOWN key is offered again with the same batch object and
 * the same business key. A pause is reported as 'paused' and never as a failure. Nothing here reads a file or an environment
 * variable, keeps module state, or starts a timer of its own.
 */
import type { ClJobPayment } from './vdrPayoutSigner'
import type { WithdrawBatchRow } from './clWithdrawBatch'
import type { BlockSendVerdict } from './clBlockLoop'
import { createHash } from 'node:crypto'

export type SendableBatch =
	| { lane: 'settlement'; payment: ClJobPayment }
	| { lane: 'withdraw'; key: string; rows: readonly WithdrawBatchRow[] }

export type WithdrawSignerStatus = 'QUEUED' | 'SIGNING' | 'SENT' | 'MINED' | 'REVERTED' | 'STUCK' | 'UNKNOWN' | 'UNAVAILABLE'

/** The verdict of one offer. See BlockSendVerdict in clBlockLoop.ts ('deferred' is not counted, and the batch is sent again). */
export type BlockSendOutcome = BlockSendVerdict

/** The signer's answer to one offer. 'isolated' is the D010 POLICY_DENIED refusal with reason exactly isolated, on the withdraw lane only. */
export type OfferAnswer = 'accepted' | 'not_accepted' | 'isolated'

/** The message of the error a main thread throws for an isolated withdraw key (permitWithdraw). The port maps it to 'isolated' with no POST. */
export const CL_WITHDRAW_ISOLATED_ERROR = 'CL_WITHDRAW_ISOLATED'

/** First 12 hex of SHA-256 of the lowercase key: the only form of the key that may be logged. */
export function keyDigest(key: string): string {
	return createHash('sha256').update(key.toLowerCase(), 'utf8').digest('hex').slice(0, 12)
}

export type BlockSendDeps = {
	/** Non-null means nothing may be sent now. */
	paused: () => string | null
	/** Resolves only when the signer accepted the settlement request. Any other outcome throws. */
	sendSettlement: (payment: ClJobPayment, signal: AbortSignal) => Promise<void>
	/** The signer's record of one withdraw key. UNAVAILABLE means the read failed or cannot be trusted. */
	withdrawStatus: (key: string, signal: AbortSignal) => Promise<WithdrawSignerStatus>
	/** True when the withdraw lane may send now (readiness read by the caller). */
	withdrawReady: (signal: AbortSignal) => Promise<boolean>
	/** True when the contract balance covers the total. */
	withdrawFunded: (totalWei: bigint, signal: AbortSignal) => Promise<boolean>
	/** Offers the batch. 'accepted' only for the signer's accepted answer. */
	offerWithdraw: (batch: { key: string; rows: readonly WithdrawBatchRow[] }, signal: AbortSignal) => Promise<OfferAnswer>
	sleep: (ms: number, signal: AbortSignal) => Promise<void>
	log: (line: string) => void
}

export type BlockSendOptions = {
	withdrawPollMs?: number
	/** Non-terminal status polls allowed after an offer (or on a key found pending) before the verdict is 'unknown'. */
	withdrawMaxPolls?: number
}

export const BLOCK_SEND_DEFAULTS: Required<BlockSendOptions> = { withdrawPollMs: 2_000, withdrawMaxPolls: 15 }

const MESSAGE_MAX_CHARS = 120

function errorText(e: unknown): string {
	const raw = (e instanceof Error ? e.message : String(e)).replace(/[\u0000-\u001f\u007f]/g, ' ')
	return Array.from(raw).slice(0, MESSAGE_MAX_CHARS).join('')
}

/**
 * Builds the sender. Options are checked here: withdrawPollMs and withdrawMaxPolls must be positive safe integers, or the call
 * throws CL_BLOCK_SEND_OPTION before any batch is seen.
 */
export function createBlockSender(
	deps: BlockSendDeps,
	options: BlockSendOptions = {}
): (batch: SendableBatch, signal: AbortSignal) => Promise<BlockSendOutcome> {
	const pollMs = options.withdrawPollMs ?? BLOCK_SEND_DEFAULTS.withdrawPollMs
	const maxPolls = options.withdrawMaxPolls ?? BLOCK_SEND_DEFAULTS.withdrawMaxPolls
	if (!Number.isSafeInteger(pollMs) || pollMs < 1) throw new Error('CL_BLOCK_SEND_OPTION')
	if (!Number.isSafeInteger(maxPolls) || maxPolls < 1) throw new Error('CL_BLOCK_SEND_OPTION')

	const sendSettlementBatch = async (payment: ClJobPayment, signal: AbortSignal): Promise<BlockSendOutcome> => {
		if (deps.paused() !== null) return 'paused'
		try {
			await deps.sendSettlement(payment, signal)
			return 'accepted'
		} catch (e) {
			deps.log(`[cl-send] lane=settlement outcome=error msg=${errorText(e)}`)
			return 'not_accepted'
		}
	}

	const statusOf = async (key: string, signal: AbortSignal): Promise<WithdrawSignerStatus> => {
		try {
			return await deps.withdrawStatus(key, signal)
		} catch {
			return 'UNAVAILABLE'
		}
	}

	/**
	 * Polls the signer for one key until it reports SENT or MINED. At most maxPolls non-terminal polls; then 'unknown'.
	 * A pause returns 'paused' at once. UNKNOWN means the signer does not have the key: 'not_accepted' (the caller offers again).
	 */
	const waitWithdraw = async (key: string, signal: AbortSignal): Promise<BlockSendOutcome> => {
		let polls = 0
		for (;;) {
			if (signal.aborted) return 'not_accepted'
			if (deps.paused() !== null) return 'paused'
			try {
				await deps.sleep(pollMs, signal)
			} catch {
				return 'not_accepted'
			}
			if (signal.aborted) return 'not_accepted'
			const status = await statusOf(key, signal)
			switch (status) {
				case 'SENT':
				case 'MINED':
					return 'accepted'
				case 'REVERTED':
					deps.log(`[cl-send] lane=withdraw outcome=reverted key=${keyDigest(key)}`)
					return 'not_accepted'
				case 'UNKNOWN':
					// The signer does not have this key: the caller offers the same batch again.
					return 'not_accepted'
				case 'UNAVAILABLE':
					// The signer's answer cannot be trusted right now. Not counted: the batch waits and is sent again.
					return 'deferred'
				default:
					// QUEUED, SIGNING and STUCK keep polling, up to the budget.
					polls += 1
					if (polls >= maxPolls) return 'unknown'
			}
		}
	}

	/** Keys the signer refused as isolated in this process. Never offered again here; the alert is written once per key. */
	const isolatedKeys = new Set<string>()

	const offerWithdraw = async (key: string, rows: readonly WithdrawBatchRow[], signal: AbortSignal): Promise<BlockSendOutcome> => {
		if (isolatedKeys.has(key)) return 'not_accepted'
		try {
			// Readiness and funding are global conditions: not counted, the batch waits and is offered again.
			if (!(await deps.withdrawReady(signal))) return 'deferred'
			const total = rows.reduce((sum, row) => sum + row.amountWei, 0n)
			if (!(await deps.withdrawFunded(total, signal))) {
				deps.log(`[cl-send] lane=withdraw outcome=shortfall key=${keyDigest(key)}`)
				return 'deferred'
			}
			const answer = await deps.offerWithdraw({ key, rows }, signal)
			if (answer === 'isolated') {
				isolatedKeys.add(key)
				deps.log(`[cl-send] lane=withdraw outcome=isolated key=${keyDigest(key)} block=${(rows[0] as { block?: number } | undefined)?.block ?? 'none'}`)
				return 'not_accepted'
			}
			if (answer !== 'accepted') return 'not_accepted'
		} catch (e) {
			deps.log(`[cl-send] lane=withdraw outcome=error msg=${errorText(e)}`)
			return 'not_accepted'
		}
		return waitWithdraw(key, signal)
	}

	const sendWithdrawBatch = async (key: string, rows: readonly WithdrawBatchRow[], signal: AbortSignal): Promise<BlockSendOutcome> => {
		const first = await statusOf(key, signal)
		switch (first) {
			case 'SENT':
			case 'MINED':
				return 'accepted'
			case 'QUEUED':
			case 'SIGNING':
			case 'STUCK':
				// The key is already with the signer from an earlier offer: wait on it, never offer it again.
				return waitWithdraw(key, signal)
			case 'REVERTED':
				deps.log(`[cl-send] lane=withdraw outcome=reverted key=${keyDigest(key)}`)
				return 'not_accepted'
			case 'UNKNOWN':
				return offerWithdraw(key, rows, signal)
			case 'UNAVAILABLE':
				// Not counted: nothing is offered while the signer's answer cannot be trusted.
				return 'deferred'
			default:
				return 'not_accepted'
		}
	}

	return async (batch: SendableBatch, signal: AbortSignal): Promise<BlockSendOutcome> => {
		if (signal.aborted) return 'not_accepted'
		if (deps.paused() !== null) return 'paused'
		if (batch.lane === 'settlement') return sendSettlementBatch(batch.payment, signal)
		return sendWithdrawBatch(batch.key, batch.rows, signal)
	}
}
