/**
 * Pure wiring helpers for the unified CL block lines: the exclusion snapshot, the withdraw status mapping for the sender,
 * and a bounded book of offered-but-unaccepted payments. Nothing here reads or writes a file, starts a timer, reads an
 * environment variable or imports the reporter. Every value is passed in by the caller.
 */
import type { WithdrawStatusAnswer } from './clWithdrawEngine'
import { explicitHoldSets, type DualCursorState } from './vdrDualCursor'
import type { WithdrawSignerStatus } from './clBlockSend'

/**
 * Takes one snapshot of the explicit holds of the state (frozen and held keys) and returns a lookup by event key.
 * Later changes to the passed state do not change the answers of the returned function.
 */
export function excludedFromLedger(state: Pick<DualCursorState, 'metrics'>): (eventKey: string) => boolean {
	const snapshot = new Set(explicitHoldSets(state).all)
	return (eventKey: string) => snapshot.has(eventKey.toLowerCase())
}

/**
 * Maps the engine's withdraw status answer to the status the block sender waits on. Only the signer's own verdicts pass
 * through; an unreadable answer, an UNKNOWN that carries a refusal, an untrusted verdict and any other value are UNAVAILABLE.
 */
export function withdrawStatusForSender(answer: WithdrawStatusAnswer): WithdrawSignerStatus {
	if (answer.kind !== 'status') return 'UNAVAILABLE'
	switch (answer.status) {
		case 'QUEUED':
		case 'SIGNING':
		case 'SENT':
		case 'MINED':
		case 'STUCK':
		case 'REVERTED':
			return answer.status
		case 'UNKNOWN':
			return answer.refusal === undefined ? 'UNKNOWN' : 'UNAVAILABLE'
		default:
			return 'UNAVAILABLE'
	}
}

export type OfferBook<T> = {
	/** Records the value under the key. A key already recorded keeps its first value. When full, the oldest entry is dropped. */
	remember(key: string, value: T): void
	get(key: string): T | undefined
	forget(key: string): void
	readonly size: number
}

/**
 * A bounded, memory-only book of the payments handed to the signer that the signer has not yet accepted. The oldest entry
 * goes first when the book is full. Build it once per line with a positive safe integer capacity.
 */
export function createOfferBook<T>(cap: number): OfferBook<T> {
	if (!Number.isSafeInteger(cap) || cap <= 0) throw new Error('CL_BLOCK_WIRING_OPTION: cap must be a positive safe integer')
	const entries = new Map<string, T>()
	return {
		remember(key, value) {
			if (entries.has(key)) return
			if (entries.size >= cap) {
				const oldest = entries.keys().next()
				if (!oldest.done) entries.delete(oldest.value)
			}
			entries.set(key, value)
		},
		get(key) {
			return entries.get(key)
		},
		forget(key) {
			entries.delete(key)
		},
		get size() {
			return entries.size
		},
	}
}
