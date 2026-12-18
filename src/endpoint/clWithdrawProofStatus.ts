/**
 * Pure mapping of one withdraw proof read (readClWithdrawProof) to the status the withdraw engine reads, and to the standby events of that
 * read. Nothing here does I/O. The reporter reads the proof, reports the events, and hands the status to the engine.
 *
 * - A proof has no REVERTED. A key whose proof lists failure hashes, with an UNKNOWN status and no other verdict, is REVERTED, and its hash is
 *   the last failure hash (the signer's failure order is to be confirmed by the PM).
 * - Two verdict fields at once (a refusal, a gas-limit refusal, failure hashes) are no single verdict: UNKNOWN_UNTRUSTED, which waits for no resend.
 * - A last failure is a signer fault: UNKNOWN_UNTRUSTED as well.
 * - A gas-limit refusal is no verdict on the key: it reads as unavailable with the class restructure. The engine resends nothing for it.
 */
import type { WithdrawStatusAnswer } from './clWithdrawEngine'
import { classifyWithdrawStatusAnswer, type WithdrawProofAnswer } from './clWithdrawSigner'
import { statusReadEvents, type StatusRead } from './clSignerReplyMap'
import type { Target } from './clSignerStandby.js'
import type { SignerEvent } from './clSignerStandbyDriver.js'

/** The status of one proof read, in the shape the withdraw engine reads. */
export function proofToStatus(read: WithdrawProofAnswer): WithdrawStatusAnswer {
	if (read.kind === 'unavailable') return { kind: 'unavailable', reason: read.reason, category: read.category }
	const proof = read.proof
	const untrusted: WithdrawStatusAnswer = { kind: 'status', status: 'UNKNOWN_UNTRUSTED', epoch: proof.epoch }
	if (proof.lastFailure !== undefined) return untrusted
	const verdicts = [proof.refusal !== undefined, proof.gasLimitRefusal !== null, proof.failures.length > 0].filter(Boolean).length
	if (verdicts > 1) return untrusted
	if (proof.status === 'UNKNOWN_UNTRUSTED') return untrusted
	if (proof.gasLimitRefusal !== null) return { kind: 'unavailable', reason: 'gas_limit_exceeded', category: 'restructure' }
	if (proof.status === 'UNKNOWN') {
		if (proof.failures.length > 0) {
			return { kind: 'status', status: 'REVERTED', epoch: proof.epoch, hash: proof.failures[proof.failures.length - 1] }
		}
		return proof.refusal !== undefined
			? { kind: 'status', status: 'UNKNOWN', epoch: proof.epoch, refusal: proof.refusal }
			: { kind: 'status', status: 'UNKNOWN', epoch: proof.epoch }
	}
	return proof.hash !== undefined
		? { kind: 'status', status: proof.status, epoch: proof.epoch, hash: proof.hash }
		: { kind: 'status', status: proof.status, epoch: proof.epoch }
}

/**
 * The standby events of one withdraw proof read. An unavailable read keeps its class, and a restructure takes no event on the withdraw lane.
 * S55 (Peter 2026-12-18, C11 L685 narrowed scope): a transport failure (the signer sent no answer: timeout, incomplete response, socket
 * error) is observation only and takes no event; the key stays open and is read again, and the engine's own alert still fires.
 * A last failure is a signer fault at once. An untrusted proof is a signer fault at once and counts nothing. Otherwise the status keeps its
 * class and the failure hashes (failures and cancelledFailures, each hash once) count toward the standby of the key.
 */
export function withdrawProofEvents(target: Target, read: WithdrawProofAnswer): SignerEvent[] {
	if (read.kind === 'unavailable') {
		if (read.transport === true) return []
		return read.category === 'restructure' ? [] : statusReadEvents(target, { category: read.category })
	}
	const proof = read.proof
	if (proof.lastFailure !== undefined) return statusReadEvents(target, { category: 'wait', lastFailure: true })
	const answer = proofToStatus(read)
	if (answer.kind === 'status' && answer.status === 'UNKNOWN_UNTRUSTED') return statusReadEvents(target, { category: 'signer_at_once' })
	const category = classifyWithdrawStatusAnswer(answer)
	const hashes = [...new Set([...proof.failures, ...proof.cancelledFailures])]
	const primary = category === 'resend_counted' || category === 'restructure' ? [] : statusReadEvents(target, { category })
	return [...primary, ...statusReadEvents(target, { category: 'resend_counted', hashes })]
}

/**
 * The status of one withdraw proof read, for the probe steps. An unavailable read keeps its class. A last failure is a signer fault. Failure
 * hashes are counted with their class. A record the signer holds is accepted for a POST and waits for a status read.
 */
export function withdrawProbeStatus(read: WithdrawProofAnswer, post: boolean): StatusRead {
	if (read.kind === 'unavailable') return { category: read.category }
	if (read.proof.lastFailure !== undefined) return { category: 'wait', lastFailure: true }
	const category = classifyWithdrawStatusAnswer(proofToStatus(read))
	if (category === 'resend_counted') {
		return { category, hashes: [...new Set([...read.proof.failures, ...read.proof.cancelledFailures])] }
	}
	if (category === 'wait' || category === 'book') return { category: post ? 'accepted' : 'wait' }
	return { category }
}
