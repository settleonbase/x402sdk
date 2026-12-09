import { explicitHoldSets, expectedIdempotencyKey, holdEventKeys, isUnverifiedFinalRefusalNote, removePendingKeys, type DualCursorState, type PendingEntryJson, type SettleIntent } from './vdrDualCursor'
import { claimTicketRef, encodeSettleNodeRewards } from './vdrPayoutSigner'

/**
 * Pure contract for the batch evidence gate and row classifier.
 * No production evidence provider is wired to this contract yet.
 */
export type BatchUnsignedEvidence = {
	request: { intentId: string; ticketRef: string; idempotencyKey: string; requestFingerprint: string }
	currentAttemptId: string
	attemptsComplete: true
	attempts: Array<{
		attemptId: string
		intentId: string
		ticketRef: string
		idempotencyKey: string
		requestFingerprint: string
		rpcId: 1
		clNotSigned: true
		resultPresent: false
		txHashPresent: false
	}>
	signer: {
		request: { intentId: string; ticketRef: string; idempotencyKey: string; requestFingerprint: string }
		journalIntegrity: 'ok'
		ticketUsed: false
		ticketInFlight: false
		paymentKeyUsed: false
		paymentKeyInFlight: false
		paymentHistoryComplete: true
		snapshotBefore: string
		snapshotAfter: string
	}
	reporter: {
		request: { ledgerId: string; intentId: string; idempotencyKey: string; requestFingerprint: string; eventKeys: string[] }
		checkpointBefore: string
		checkpointAfter: string
		writerGenerationBefore: string
		writerGenerationAfter: string
		continuous: true
		noRollback: true
		exclusiveWriterHeldThroughCommit: true
	}
	chain: {
		chainId: 224422
		contract: string
		blockNumber: number
		finalizedHashBefore: string
		finalizedHashAfter: string
		canonicalHashBefore: string
		canonicalHashAfter: string
		request: { intentId: string; idempotencyKey: string; requestFingerprint: string; eventKeys: string[] }
	}
}

export type BatchRowEvidence = {
	eventKey: string
	guardianId: string
	amount: string
	blockNumber: number
	withdrawalIndex: number
	disposition: 'normal' | 'not_present' | 'consumed' | 'unknown'
	source: 'finalized_match' | 'terminal_absent' | 'unknown'
	beneficiary: 'current_match' | 'unknown'
	judgement: 'payable' | 'not_payable' | 'unknown'
	consumed: 'open_stable' | 'consumed_stable' | 'unknown'
	chainId: number
	contract: string
	blockHashBefore: string
	blockHashAfter: string
	canonicalHash: string
	reason: string
}

export type BatchRowDecision =
	| { ready: false; reason: string }
	| { ready: true; rows: Array<{ eventKey: string; disposition: BatchRowEvidence['disposition']; reason: string }> }

const HEX32 = /^0x[0-9a-f]{64}$/
const IN_PLACE_REVIEW_NOTE = 'review_hold:original_refusal:'

export type BatchCommitSnapshot = {
	intent: SettleIntent
	pending: PendingEntryJson[]
	owners: Array<{ idempotencyKey: string; eventKeys: string[] }>
	frozen: string[]
	held: string[]
	targetReserveWei: string
}

function isBatchOpenOwner(status: SettleIntent['status']): boolean {
	return status === 'prepared' || status === 'broadcast' || status === 'uncertain' || status === 'review_hold'
}

function hasExistingFirstSubmitKey(state: DualCursorState, data: string): boolean {
	const key = expectedIdempotencyKey({ intentId: '' }, data)
	return state.settleIntents.some((item) => item.idempotencyKey === key)
}

/** Keep a correlated, already-received signer ACK on the original intent without creating a second owner. */
export function retainBatchOriginalSignerAck(state: DualCursorState, expected: SettleIntent, txHash: string): DualCursorState {
	if (!HEX32.test(txHash.toLowerCase()) || txHash.toLowerCase() === `0x${'0'.repeat(64)}`) return state
	const live = state.settleIntents.find((item) => item.idempotencyKey === expected.idempotencyKey)
	if (!live?.note || live.txHash !== undefined || live.receiptStatus !== undefined || live.intentId !== expected.intentId ||
		live.requestFingerprint !== expected.requestFingerprint || live.data !== expected.data ||
		live.to !== expected.to || live.gasLimit !== expected.gasLimit || live.eventKeys.length !== 1 ||
		expected.eventKeys.length !== 1 || live.eventKeys[0] !== expected.eventKeys[0] ||
		live.amounts[0] !== expected.amounts[0] || live.guardianIds[0] !== expected.guardianIds[0] || live.scanLines[0] !== expected.scanLines[0]) return state
	const originalRefusal = live.status === 'uncertain' && isUnverifiedFinalRefusalNote(live.note)
	const inPlaceReview = live.status === 'review_hold' && live.note.startsWith(IN_PLACE_REVIEW_NOTE)
	if (!originalRefusal && !inPlaceReview) return state
	const now = new Date().toISOString()
	const broadcast: SettleIntent = { ...live, txHash, status: 'broadcast', updatedAt: now,
		note: originalRefusal ? `signer_ack:original_refusal:${live.note}` : live.note }
	return { ...state, settleIntents: state.settleIntents.map((item) => item === live ? broadcast : item), updatedAt: now }
}

/** Capture the exact ledger ownership/reserve inputs before asynchronous evidence reads. */
export function captureBatchCommitSnapshot(state: DualCursorState, intent: SettleIntent): BatchCommitSnapshot {
	const live = state.settleIntents.find((item) => item.idempotencyKey === intent.idempotencyKey)
	const holds = explicitHoldSets(state)
	const keys = new Set(intent.eventKeys.map((key) => key.toLowerCase()))
	return {
		intent: structuredClone(live ?? intent),
		pending: state.pending.filter((row) => intent.eventKeys.some((key) => key.toLowerCase() === row.eventKey.toLowerCase())).map((row) => structuredClone(row)),
		owners: state.settleIntents.filter((item) => isBatchOpenOwner(item.status) && item.eventKeys.some((key) => intent.eventKeys.some((own) => own.toLowerCase() === key.toLowerCase())))
			.map((item) => ({ idempotencyKey: item.idempotencyKey, eventKeys: [...item.eventKeys] })),
		frozen: [...holds.frozen].filter((key) => keys.has(key)).sort(),
		held: [...holds.held].filter((key) => keys.has(key)).sort(),
		targetReserveWei: (intent.status === 'prepared' || intent.status === 'broadcast' || intent.status === 'uncertain' || intent.status === 'review_hold'
			? intent.amounts.reduce((sum, amount) => sum + BigInt(amount), 0n) : 0n).toString(),
	}
}

/** Pure serialized-commit transformation. Caller must invoke inside the ledger's existing serial mutation queue. */
export function applyBatchDispositionAtomically(
	state: DualCursorState,
	expected: SettleIntent,
	snapshot: BatchCommitSnapshot,
	decision: BatchRowDecision,
	makeReviewHold: (row: PendingEntryJson, reason: string) => SettleIntent,
	onReject?: (reason: string) => void
): DualCursorState {
	const reject = (reason: string): DualCursorState => { onReject?.(reason); return state }
	if (!decision.ready) return reject('batch_evidence_not_ready')
	const current = state.settleIntents.find((item) => item.idempotencyKey === expected.idempotencyKey)
	if (!current || JSON.stringify(current) !== JSON.stringify(snapshot.intent) || JSON.stringify(expected) !== JSON.stringify(snapshot.intent) || current.status !== 'uncertain' ||
		!isUnverifiedFinalRefusalNote(current.note ?? '') || current.txHash !== undefined || current.receiptStatus !== undefined ||
		current.intentId !== expected.intentId || current.requestFingerprint !== expected.requestFingerprint ||
		current.idempotencyKey !== expected.idempotencyKey || current.eventKeys.length !== expected.eventKeys.length ||
		!current.eventKeys.every((key, index) => key.toLowerCase() === expected.eventKeys[index]?.toLowerCase())) return reject('intent_or_close_state_changed')
	const nowRows = state.pending.filter((row) => expected.eventKeys.some((key) => key.toLowerCase() === row.eventKey.toLowerCase()))
	if (JSON.stringify(nowRows) !== JSON.stringify(snapshot.pending)) return reject('target_pending_rows_changed')
	const owners = state.settleIntents.filter((item) => isBatchOpenOwner(item.status) && item.eventKeys.some((key) => expected.eventKeys.some((own) => own.toLowerCase() === key.toLowerCase())))
	if (JSON.stringify(owners.map((item) => ({ idempotencyKey: item.idempotencyKey, eventKeys: [...item.eventKeys] }))) !== JSON.stringify(snapshot.owners) || owners.length !== 1) return reject('target_owner_changed')
	const holds = explicitHoldSets(state)
	const targetKeys = new Set(expected.eventKeys.map((key) => key.toLowerCase()))
	if (JSON.stringify([...holds.frozen].filter((key) => targetKeys.has(key)).sort()) !== JSON.stringify(snapshot.frozen) ||
		JSON.stringify([...holds.held].filter((key) => targetKeys.has(key)).sort()) !== JSON.stringify(snapshot.held)) return reject('target_hold_set_changed')
	if (snapshot.frozen.length > 0 || snapshot.held.length > 0) return reject('legacy_target_hold_present')
	const liveTargetReserve = current.amounts.reduce((sum, amount) => sum + BigInt(amount), 0n).toString()
	if (liveTargetReserve !== snapshot.targetReserveWei) return reject('target_reserve_changed')
	if (nowRows.length !== expected.eventKeys.length || decision.rows.length !== expected.eventKeys.length) return reject('target_row_coverage_changed')
	const rowsByKey = new Map(nowRows.map((row) => [row.eventKey.toLowerCase(), row]))
	const ordered = expected.eventKeys.map((key) => {
		const row = rowsByKey.get(key.toLowerCase())
		const classification = decision.rows.find((item) => item.eventKey.toLowerCase() === key.toLowerCase())
		return row && classification ? { row, classification } : undefined
	})
	if (ordered.some((item) => !item)) return reject('target_row_order_changed')
	const orderedPresent = ordered as Array<{ row: PendingEntryJson; classification: Extract<BatchRowDecision, { ready: true }>['rows'][number] }>
	if (orderedPresent.every(({ classification }) => classification.disposition === 'normal') && hasExistingFirstSubmitKey(state, current.data)) {
		return reject('p4_same_batch_first_submit_key_retained')
	}
	const unknownIntents: Array<{ row: PendingEntryJson; intent: SettleIntent }> = []
	let next = state
	const consumedKeys: string[] = []
	const absentKeys: string[] = []
	for (const item of orderedPresent) {
		if (item.classification.disposition === 'consumed') consumedKeys.push(item.row.eventKey)
		else if (item.classification.disposition === 'not_present') absentKeys.push(item.row.eventKey)
		else if (item.classification.disposition === 'unknown') unknownIntents.push({ row: item.row, intent: makeReviewHold(item.row, item.classification.reason) })
	}
	if (unknownIntents.some(({ row, intent }) => intent.status !== 'review_hold' || intent.eventKeys.length !== 1 ||
		intent.eventKeys[0]?.toLowerCase() !== row.eventKey.toLowerCase() || intent.guardianIds.length !== 1 || intent.guardianIds[0] !== row.guardianId ||
		intent.amounts.length !== 1 || intent.amounts[0] !== row.amount || intent.scanLines.length !== 1 ||
		intent.scanLines[0] !== (row.scanLine ?? 'historical') || intent.to.toLowerCase() !== current.to.toLowerCase() || intent.gasLimit !== current.gasLimit ||
		intent.data.toLowerCase() !== encodeSettleNodeRewards([BigInt(row.guardianId)], [BigInt(row.amount)], [row.eventKey]).toLowerCase() ||
		intent.idempotencyKey !== expectedIdempotencyKey(intent, intent.data) || !/^intent:[0-9a-f]{16}$/.test(intent.intentId) ||
		!/^0x[0-9a-f]{64}$/.test(intent.requestFingerprint) || intent.intentId !== `intent:${intent.requestFingerprint.slice(2, 18)}` ||
		!intent.note?.startsWith('review_hold:') || intent.note.length <= 'review_hold:'.length || intent.txHash !== undefined || intent.receiptStatus !== undefined)) return reject('generated_review_hold_mismatch')
	if (orderedPresent.length === 1 && unknownIntents.length === 1) {
		const { row, intent: candidate } = unknownIntents[0]!
		if (state.settleIntents.filter((item) => item.idempotencyKey === current.idempotencyKey).length !== 1 ||
			current.idempotencyKey !== expectedIdempotencyKey(current, candidate.data) ||
			current.intentId.replace(/\.r\d+$/, '') !== candidate.intentId || current.requestFingerprint !== candidate.requestFingerprint ||
			current.data.toLowerCase() !== candidate.data.toLowerCase() ||
			current.guardianIds.length !== 1 || current.guardianIds[0] !== row.guardianId ||
			current.amounts.length !== 1 || current.amounts[0] !== row.amount ||
			current.scanLines.length !== 1 || current.scanLines[0] !== (row.scanLine ?? 'historical')) return reject('original_review_hold_request_mismatch')
		const now = new Date().toISOString()
		const held: SettleIntent = {
			...current, status: 'review_hold', updatedAt: now,
			note: `${IN_PLACE_REVIEW_NOTE}${current.note}; ${candidate.note!.slice('review_hold:'.length)}`,
		}
		return { ...state, settleIntents: state.settleIntents.map((item) => item === current ? held : item), updatedAt: now }
	}
	if (new Set(unknownIntents.map(({ intent }) => intent.idempotencyKey)).size !== unknownIntents.length ||
		unknownIntents.some(({ intent }) => state.settleIntents.some((existing) => existing.idempotencyKey === intent.idempotencyKey))) return reject('generated_review_hold_key_conflict')
	if (consumedKeys.length) {
		const consumedWei = consumedKeys.reduce((sum, key) => {
			const index = expected.eventKeys.findIndex((own) => own.toLowerCase() === key.toLowerCase())
			return sum + BigInt(expected.amounts[index]!)
		}, 0n)
		next = { ...next, firstBatchSettledWei: (BigInt(next.firstBatchSettledWei ?? '0') + consumedWei).toString() }
		next = removePendingKeys(next, consumedKeys)
	}
	if (absentKeys.length) {
		next = holdEventKeys(next, absentKeys)
		const absentSet = new Set(absentKeys.map((key) => key.toLowerCase()))
		next = { ...next, pending: next.pending.filter((row) => !absentSet.has(row.eventKey.toLowerCase())) }
	}
	const closure = { version: 1 as const, requestFingerprint: current.requestFingerprint, eventKeys: [...current.eventKeys], outcomes: orderedPresent.map(({ row, classification }) => ({ eventKey: row.eventKey, disposition: classification.disposition, reason: classification.reason })), closedAt: new Date().toISOString() }
	const closed = { ...current, status: 'reconciled' as const, receiptStatus: undefined, txHash: undefined, note: undefined, p4Closure: closure, updatedAt: new Date().toISOString() }
	next = { ...next, settleIntents: [...next.settleIntents.map((item) => item.idempotencyKey === current.idempotencyKey ? closed : item), ...unknownIntents.map(({ intent }) => intent)], updatedAt: new Date().toISOString() }
	return next
}

/** Close one review_hold only after fresh single-row proof, inside the same serial state mutation. */
export function applyBatchReviewHoldResolution(
	state: DualCursorState,
	expected: SettleIntent,
	snapshot: BatchCommitSnapshot,
	proof: BatchRowEvidence
): DualCursorState {
	const live = state.settleIntents.find((item) => item.idempotencyKey === expected.idempotencyKey)
	if (!live || JSON.stringify(live) !== JSON.stringify(snapshot.intent) || JSON.stringify(expected) !== JSON.stringify(snapshot.intent) || live.status !== 'review_hold' ||
		live.eventKeys.length !== 1 || live.txHash !== undefined || live.receiptStatus !== undefined ||
		live.intentId !== expected.intentId || live.requestFingerprint !== expected.requestFingerprint ||
		live.idempotencyKey !== expected.idempotencyKey || live.eventKeys[0]?.toLowerCase() !== expected.eventKeys[0]?.toLowerCase()) return state
	const eventKey = live.eventKeys[0]!.toLowerCase()
	const pending = state.pending.filter((row) => row.eventKey.toLowerCase() === eventKey)
	if (pending.length !== 1 || JSON.stringify(pending) !== JSON.stringify(snapshot.pending)) return state
	const owners = state.settleIntents.filter((item) => isBatchOpenOwner(item.status) && item.eventKeys.some((key) => key.toLowerCase() === eventKey))
	if (owners.length !== 1 || JSON.stringify(owners.map((item) => ({ idempotencyKey: item.idempotencyKey, eventKeys: [...item.eventKeys] }))) !== JSON.stringify(snapshot.owners)) return state
	const holds = explicitHoldSets(state)
	if ([...holds.frozen].some((key) => key === eventKey) || [...holds.held].some((key) => key === eventKey) || snapshot.frozen.length || snapshot.held.length) return state
	const row = pending[0]!
	if (proof.eventKey.toLowerCase() !== eventKey || proof.guardianId !== live.guardianIds[0] || proof.amount !== live.amounts[0] ||
		proof.guardianId !== row.guardianId || proof.amount !== row.amount || proof.blockNumber !== row.blockNumber || proof.withdrawalIndex !== row.withdrawalIndex ||
		proof.chainId !== 224422 || proof.contract.toLowerCase() !== live.to.toLowerCase() || !HEX32.test(proof.blockHashBefore) ||
		proof.blockHashBefore !== proof.blockHashAfter || proof.canonicalHash !== proof.blockHashBefore || !proof.reason.trim()) return state
	if (proof.disposition === 'normal' && (proof.source !== 'finalized_match' || proof.beneficiary !== 'current_match' || proof.judgement !== 'payable' || proof.consumed !== 'open_stable')) return state
	if (proof.disposition === 'normal' && (live.note?.startsWith(IN_PLACE_REVIEW_NOTE) || hasExistingFirstSubmitKey(state, live.data))) return state
	if (proof.disposition === 'consumed' && (proof.source !== 'finalized_match' || proof.beneficiary !== 'current_match' || proof.judgement !== 'payable' || proof.consumed !== 'consumed_stable')) return state
	if (proof.disposition === 'not_present' && (proof.source !== 'terminal_absent' || proof.consumed !== 'open_stable')) return state
	if (proof.disposition !== 'normal' && proof.disposition !== 'consumed' && proof.disposition !== 'not_present') return state
	let next = state
	if (proof.disposition === 'consumed') {
		next = { ...next, firstBatchSettledWei: (BigInt(next.firstBatchSettledWei ?? '0') + BigInt(live.amounts[0]!)).toString() }
		next = removePendingKeys(next, [row.eventKey])
	} else if (proof.disposition === 'not_present') {
		next = holdEventKeys(next, [row.eventKey])
		next = { ...next, pending: next.pending.filter((item) => item.eventKey.toLowerCase() !== eventKey) }
	}
	const closure = { version: 1 as const, requestFingerprint: live.requestFingerprint, eventKeys: [...live.eventKeys], outcomes: [{ eventKey: row.eventKey, disposition: proof.disposition, reason: proof.reason }], closedAt: new Date().toISOString() }
	const closed = { ...live, status: 'reconciled' as const, receiptStatus: undefined, txHash: undefined,
		note: live.note?.startsWith(IN_PLACE_REVIEW_NOTE) ? live.note : undefined, p4Closure: closure, updatedAt: new Date().toISOString() }
	return { ...next, settleIntents: next.settleIntents.map((item) => item.idempotencyKey === live.idempotencyKey ? closed : item), updatedAt: new Date().toISOString() }
}

/** Fail closed unless the complete proof is bound to the exact persisted intent and stable anchors. */
export function classifyBatchRows(
	intent: SettleIntent,
	rows: readonly PendingEntryJson[],
	evidence: BatchUnsignedEvidence | null | undefined,
	rowEvidence: readonly BatchRowEvidence[],
	expectedLedgerId: string
): BatchRowDecision {
	if (!evidence) return { ready: false, reason: 'batch_unsigned_evidence_missing' }
	if (!evidence.request || !evidence.signer?.request || !evidence.reporter?.request || !evidence.chain?.request ||
		!Array.isArray(evidence.attempts) || !Array.isArray(rowEvidence) ||
		!Array.isArray(evidence.reporter.request.eventKeys) || !Array.isArray(evidence.chain.request.eventKeys)) {
		return { ready: false, reason: 'batch_unsigned_evidence_incomplete' }
	}
	const ticketRef = claimTicketRef(intent.intentId)
	const matchesRequest = (request: { intentId: string; idempotencyKey: string; requestFingerprint: string }) =>
		request.intentId === intent.intentId && request.idempotencyKey === intent.idempotencyKey && request.requestFingerprint === intent.requestFingerprint
	if (!matchesRequest(evidence.request) || evidence.request.ticketRef !== ticketRef ||
		!matchesRequest(evidence.signer.request) || evidence.signer.request.ticketRef !== ticketRef ||
		!expectedLedgerId || evidence.reporter.request.ledgerId !== expectedLedgerId || !matchesRequest(evidence.reporter.request) || evidence.reporter.request.eventKeys.length !== intent.eventKeys.length ||
		!evidence.reporter.request.eventKeys.every((key, index) => typeof key === 'string' && key.toLowerCase() === intent.eventKeys[index]?.toLowerCase()) ||
		!matchesRequest(evidence.chain.request) || evidence.chain.request.eventKeys.length !== intent.eventKeys.length ||
		!evidence.chain.request.eventKeys.every((key, index) => typeof key === 'string' && key.toLowerCase() === intent.eventKeys[index]?.toLowerCase())) {
		return { ready: false, reason: 'evidence_request_binding_mismatch' }
	}
	if (evidence.attemptsComplete !== true || evidence.attempts.length === 0 || !evidence.currentAttemptId) {
		return { ready: false, reason: 'attempt_history_incomplete' }
	}
	const attemptIds = new Set<string>()
	for (const attempt of evidence.attempts) {
		if (!attempt?.attemptId || attemptIds.has(attempt.attemptId) ||
			attempt.intentId !== intent.intentId || attempt.ticketRef !== ticketRef ||
			attempt.idempotencyKey !== intent.idempotencyKey || attempt.requestFingerprint !== intent.requestFingerprint ||
			attempt.rpcId !== 1 || attempt.clNotSigned !== true || attempt.resultPresent !== false || attempt.txHashPresent !== false) {
			return { ready: false, reason: 'attempt_identity_or_response_invalid' }
		}
		attemptIds.add(attempt.attemptId)
	}
	if (!attemptIds.has(evidence.currentAttemptId)) return { ready: false, reason: 'current_attempt_not_in_complete_history' }
	const signer = evidence.signer
	if (signer.journalIntegrity !== 'ok' || signer.ticketUsed !== false || signer.ticketInFlight !== false ||
		signer.paymentKeyUsed !== false || signer.paymentKeyInFlight !== false || signer.paymentHistoryComplete !== true ||
		!signer.snapshotBefore || signer.snapshotBefore !== signer.snapshotAfter) {
		return { ready: false, reason: 'signer_ticket_or_journal_not_proven' }
	}
	const reporter = evidence.reporter
	if (!reporter.checkpointBefore || reporter.checkpointBefore !== reporter.checkpointAfter ||
		!reporter.writerGenerationBefore || reporter.writerGenerationBefore !== reporter.writerGenerationAfter ||
		reporter.request.intentId !== intent.intentId ||
		reporter.continuous !== true || reporter.noRollback !== true || reporter.exclusiveWriterHeldThroughCommit !== true) {
		return { ready: false, reason: 'reporter_ledger_or_writer_not_proven' }
	}
	const chain = evidence.chain
	if (chain.chainId !== 224422 || typeof chain.contract !== 'string' || chain.contract.toLowerCase() !== intent.to.toLowerCase() ||
		!Number.isSafeInteger(chain.blockNumber) || chain.blockNumber < 0 ||
		!HEX32.test(chain.finalizedHashBefore) || chain.finalizedHashBefore !== chain.finalizedHashAfter ||
		chain.canonicalHashBefore !== chain.finalizedHashBefore || chain.canonicalHashAfter !== chain.finalizedHashBefore) {
		return { ready: false, reason: 'chain_anchor_not_stable' }
	}
	if (rows.length !== intent.eventKeys.length || rowEvidence.length !== rows.length) {
		return { ready: false, reason: 'row_set_incomplete' }
	}
	const rowsByKey = new Map<string, PendingEntryJson>()
	for (const row of rows) {
		const key = row.eventKey.toLowerCase()
		if (rowsByKey.has(key)) return { ready: false, reason: 'duplicate_pending_key' }
		rowsByKey.set(key, row)
	}
	const intentIndex = new Map(intent.eventKeys.map((key, index) => [key.toLowerCase(), index]))
	const evidenceKeys = new Set<string>()
	const decisions: Array<{ eventKey: string; disposition: BatchRowEvidence['disposition']; reason: string }> = []
	for (const proof of rowEvidence) {
		if (typeof proof?.eventKey !== 'string' || typeof proof.contract !== 'string' || typeof proof.reason !== 'string' ||
			!['normal', 'not_present', 'consumed', 'unknown'].includes(proof.disposition)) return { ready: false, reason: 'row_evidence_incomplete' }
		const key = proof.eventKey.toLowerCase()
		const index = intentIndex.get(key)
		const row = rowsByKey.get(key)
		if (index === undefined || !row || evidenceKeys.has(key)) return { ready: false, reason: 'row_identity_mismatch' }
		evidenceKeys.add(key)
		if (proof.guardianId !== intent.guardianIds[index] || proof.amount !== intent.amounts[index] ||
			proof.guardianId !== row.guardianId || proof.amount !== row.amount ||
			proof.blockNumber !== row.blockNumber || proof.withdrawalIndex !== row.withdrawalIndex) {
			return { ready: false, reason: 'row_payload_mismatch' }
		}
		if (proof.chainId !== chain.chainId || proof.contract.toLowerCase() !== chain.contract.toLowerCase() ||
			proof.blockHashBefore !== chain.finalizedHashBefore || proof.blockHashAfter !== chain.finalizedHashAfter || proof.canonicalHash !== chain.canonicalHashAfter) {
			return { ready: false, reason: 'row_chain_anchor_mismatch' }
		}
		if (!proof.reason.trim()) return { ready: false, reason: 'row_reason_missing' }
		if (proof.disposition === 'normal' && (proof.source !== 'finalized_match' || proof.beneficiary !== 'current_match' ||
			proof.judgement !== 'payable' || proof.consumed !== 'open_stable')) {
			return { ready: false, reason: 'normal_row_evidence_incomplete' }
		}
		if (proof.disposition === 'not_present' && (proof.source !== 'terminal_absent' || proof.consumed !== 'open_stable')) {
			return { ready: false, reason: 'not_present_not_final_or_consumption_unproven' }
		}
		if (proof.disposition === 'consumed' && (proof.source !== 'finalized_match' || proof.beneficiary !== 'current_match' || proof.judgement !== 'payable' || proof.consumed !== 'consumed_stable')) {
			return { ready: false, reason: 'consumed_not_stable' }
		}
		if (proof.disposition === 'unknown' && proof.consumed !== 'unknown' && proof.source !== 'unknown' &&
			proof.beneficiary !== 'unknown' && proof.judgement !== 'unknown') {
			return { ready: false, reason: 'unknown_row_has_no_unknown_evidence' }
		}
		decisions.push({ eventKey: row.eventKey, disposition: proof.disposition, reason: proof.reason })
	}
	if (evidenceKeys.size !== intent.eventKeys.length) return { ready: false, reason: 'row_set_incomplete' }
	return { ready: true, rows: intent.eventKeys.map((key) => decisions.find((item) => item.eventKey.toLowerCase() === key.toLowerCase())!) }
}
