/**
 * Explicit payment holds, the signer request binding and the ops entry plumbing. Synthetic ledger and stub chain;
 * the resident writer (kernel flock) and the release path through it are covered by the Linux run.
 */
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ethers } from 'ethers'
import { applyStartupHolds, explicitHoldSets, inFlightFirstBatchReserveWei, prepareSettleIntent, UNVERIFIED_FINAL_REFUSAL_NOTE_PREFIX, type PendingEntryJson, type SettleIntent } from './vdrDualCursor.js'
import { SignerOutcomeUnknownError, buildVdrSignerTx, parseSignerStatus, signerReadiness } from './vdrPayoutSigner.js'
import { applyP4DispositionAtomically, applyP4ReviewHoldResolution, captureP4CommitSnapshot, classifyP4Rows, type P4RowEvidence, type P4UnsignedEvidence } from './p4ReviewDisposition.js'
import { createServer } from 'node:http'
import { appendStopAudit, parseStopControlRequest, resolveOpsSocketPath, startStopControlServer } from './claimStopControl.js'
import {
	__engHarnessFlushPendingOnce,
	__engHarnessSignerSendOnce,
	__engHarnessResetStateCache,
	__setFlushTestHooks,
	type FlushTestHooks,
	assertLoadableState,
	fdinfoShowsLock,
	resolveBootId,
	mutateState,
	peekValidatorClRewardPayoutState,
} from './validatorClRewardPayoutReporter.js'

const PROXY = ethers.getAddress('0x' + '5a'.repeat(20))
const KEY_ARRAY = 'test-key-array'
const AMT = 16_000_000_000n
const IFACE = new ethers.Interface(['function settleNodeRewards(uint256[] guardianIds, uint256[] amounts, bytes32[] eventKeys)'])
const OPEN = new Set(['prepared', 'broadcast', 'uncertain', 'review_hold'])

const keyOf = (label: string) => ethers.id(`holds:${label}`).toLowerCase()
const row = (label: string, block: number): PendingEntryJson => ({ guardianId: '1', amount: AMT.toString(), eventKey: keyOf(label), blockNumber: block, withdrawalIndex: 0, scanLine: 'historical' })

function intentOf(labels: string[], status: SettleIntent['status'], note?: string): SettleIntent {
	const base = prepareSettleIntent({ to: PROXY, guardianIds: labels.map(() => 1n), amounts: labels.map(() => AMT), eventKeys: labels.map(keyOf), gasLimit: 170000, keyArray: KEY_ARRAY, scanLines: labels.map(() => 'historical' as const) })
	return { ...base, status, note, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }
}

/** Negative evidence fixtures intentionally violate proof literal types without weakening production interfaces. */
function unsafeP4EvidenceFixture(value: unknown): P4UnsignedEvidence {
	return value as P4UnsignedEvidence
}

function ledger(pending: PendingEntryJson[], settleIntents: SettleIntent[], stop = false): Record<string, unknown> {
	return {
		version: 2, signerControl: { stop }, boundaryH: { blockNumber: 5000, blockHash: '0x' + 'ab'.repeat(32) },
		historicalCursor: 100, realtimeCursor: 5000, pending, settleIntents, firstBatchSettledWei: '0', updatedAt: '2026-01-01T00:00:00.000Z',
	}
}

/** The ledger as a first start of this code leaves it, with the business STOP opened again for the harness. */
function startedLedger(file: string, pending: PendingEntryJson[], intents: SettleIntent[]): void {
	writeFileSync(file, JSON.stringify(ledger(pending, intents)))
	const state = applyStartupHolds(peekFrom(file), OPEN)
	writeFileSync(file, JSON.stringify({ ...ledger(pending, intents), metrics: state.metrics }))
}

function peekFrom(file: string) {
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE = file
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK = '0'
	return peekValidatorClRewardPayoutState()
}

type Sent = { keys: string[]; sourceBlocks?: number[]; ticketRef?: string }

type Opts = {
	consumed?: Set<string>
	fail?: string
	revert?: boolean
	/** Historical batches per round (default 1). */
	floor?: number
	/** Readiness stand-in and a refusal the signer states as not signed. */
	status?: () => { ready: boolean; reason: string }
	refuse?: (n: number, keys: string[]) => number | null
	real?: { socketPath: string }
	p4EvidenceProvider?: NonNullable<FlushTestHooks['p4EvidenceProvider']>
	/** Replaces the stand-in with a call through the real client transport. */
	send?: (tx: Parameters<typeof __engHarnessSignerSendOnce>[0]) => Promise<{ hash: string }>
	/** Pauses a synthetic consumed read so tests can mutate durable state during the RPC await. */
	beforeConsumedRead?: () => Promise<void>
}

function install(file: string, opts: Opts = {}): { sent: Sent[] } {
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE = file
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK = '0'
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_ESTIMATE_FROM = '0x' + '11'.repeat(20)
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_MAX_ENTRIES = '2'
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_TX_WAIT_MS = '15000'
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_HISTORICAL_FLUSH_FLOOR = String(opts.floor ?? 1)
	delete process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_PACK_HASH
	const consumed = opts.consumed ?? new Set<string>()
	const receipts = new Map<string, unknown>()
	const sent: Sent[] = []
	const blockHash = (n: number) => ethers.id(`holds-block:${n}`)
	const provider = {
		async getNetwork() { return { chainId: 224422n } },
		async getFeeData() { return { gasPrice: 1_000_000n, maxFeePerGas: null } },
		async getTransactionReceipt(hash: string) { return receipts.get(hash) ?? null },
		async getTransaction() { return null },
		async getTransactionCount() { return 0 },
		async getBlock(tag: string | number) {
			const number = tag === 'finalized' ? 9000 : Number(tag)
			return { number, hash: blockHash(number) }
		},
	}
	__setFlushTestHooks({
		provider,
		contract: () => ({ consumedRewardEventKey: async (k: string) => { await opts.beforeConsumedRead?.(); return consumed.has(k.toLowerCase()) }, settleNodeRewards: { estimateGas: async () => 100000n } }),
		signerConfig: { socketPath: opts.real?.socketPath ?? '/nonexistent-test-socket', keyArray: KEY_ARRAY },
		signerStatus: opts.status ? async () => opts.status!() : undefined,
		p4EvidenceProvider: opts.p4EvidenceProvider,
		signerSend: opts.real ? undefined : opts.send ?? (async (tx) => {
			const keys = (IFACE.decodeFunctionData('settleNodeRewards', tx.data)[2] as string[]).map((k) => k.toLowerCase())
			sent.push({ keys, sourceBlocks: tx.sourceBlocks, ticketRef: tx.ticketRef })
			if (opts.fail) throw new Error(opts.fail)
			const code = opts.refuse?.(sent.length, keys) ?? null
			if (code !== null) throw new SignerOutcomeUnknownError(`rpc_error code=${code}`, code)
			const hash = ethers.id(`holds-tx:${keys.join()}`)
			receipts.set(hash, { status: opts.revert ? 0 : 1, hash, to: PROXY, blockNumber: 8000, blockHash: blockHash(8000) })
			if (!opts.revert) for (const k of keys) consumed.add(k)
			return { hash }
		}),
	})
	return { sent }
}

async function flush(file: string, opts: Opts = {}): Promise<Sent[]> {
	const env = install(file, opts)
	try {
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
	} finally {
		__setFlushTestHooks(null)
	}
	return env.sent
}

const freshFile = () => path.join(mkdtempSync(path.join(tmpdir(), 'claim-holds-')), 'state.json')

test('startup holds: the first start freezes open and signer_failed payments; later opens and reverted ones are held; lists never shrink', () => {
	const file = freshFile()
	const intents = [intentOf(['six1'], 'uncertain'), intentOf(['p1'], 'prepared'), intentOf(['b1'], 'broadcast'), intentOf(['sf1', 'sf2'], 'failed', 'signer_failed:broadcast uncertain'), intentOf(['rv1'], 'failed', 'receipt status 0')]
	writeFileSync(file, JSON.stringify(ledger([], intents)))
	const first = applyStartupHolds(peekFrom(file), OPEN)
	const sets = explicitHoldSets(first)
	assert.deepEqual([...sets.frozen].sort(), ['six1', 'p1', 'b1', 'sf1', 'sf2'].map(keyOf).sort())
	assert.deepEqual([...sets.held], [keyOf('rv1')])
	assert.equal(applyStartupHolds(first, OPEN), first, 'a second start with nothing new changes nothing')
	const later = applyStartupHolds({ ...first, settleIntents: [...first.settleIntents.filter((i) => !i.eventKeys.includes(keyOf('six1'))), intentOf(['new1'], 'uncertain'), intentOf(['sf3'], 'failed', 'signer_failed:x')] }, OPEN)
	const after = explicitHoldSets(later)
	assert.ok(after.frozen.has(keyOf('six1')), 'a hold stays when its intent is gone')
	assert.ok(after.held.has(keyOf('new1')) && !after.frozen.has(keyOf('new1')))
	assert.ok(after.frozen.has(keyOf('sf3')))
})

test('malformed hold lists refuse the ledger', () => {
	const base = ledger([], [])
	const metrics = (explicitHolds: unknown) => ({ ...base, metrics: { explicitHolds } })
	assert.doesNotThrow(() => assertLoadableState(metrics({ version: 1, frozen: [keyOf('a')], held: [] })))
	for (const bad of [{ version: 2, frozen: [], held: [] }, { version: 1, frozen: 'x', held: [] }, { version: 1, frozen: [keyOf('a')], held: [keyOf('a')] }, { version: 1, frozen: ['0x12'], held: [] }, { version: 1, frozen: [], held: [], extra: 1 }]) {
		assert.throws(() => assertLoadableState(metrics(bad)), /STATE_HOLDS_INVALID/, JSON.stringify(bad))
	}
})

test('window: held rows filling the whole flush window do not block the next free batch, which is sent with ticket and source blocks', async () => {
	const file = freshFile()
	// Window = 1 historical batch of 2 rows. Four held rows come first: two from a signer_failed record of a
	// different composition (no open intent), two from an open one.
	const pending = [row('sf1', 10), row('sf2', 11), row('sf3', 11), row('open1', 12), row('free1', 700), row('free2', 701)]
	startedLedger(file, pending, [intentOf(['sf1', 'sf2', 'sf3'], 'failed', 'signer_failed:broadcast uncertain'), intentOf(['open1'], 'uncertain')])
	const sent = await flush(file)
	assert.equal(sent.length, 1, 'the next qualified batch is accepted')
	assert.deepEqual(sent[0]!.keys, [keyOf('free1'), keyOf('free2')])
	assert.deepEqual(sent[0]!.sourceBlocks, [700, 701], 'source blocks come from the same ledger rows, in calldata order')
	const state = peekValidatorClRewardPayoutState()
	const intent = state.settleIntents.find((i) => i.eventKeys.includes(keyOf('free1')))!
	assert.equal(sent[0]!.ticketRef, `claim:${intent.intentId}`)
	assert.deepEqual(state.pending.map((p) => p.eventKey), ['sf1', 'sf2', 'sf3', 'open1'].map(keyOf), 'held rows stay pending and untouched')
})

test('holds do not depend on intent status: an old open payment later marked failed is still never selected', async () => {
	const file = freshFile()
	const pending = [row('six1', 20), row('six2', 21), row('free1', 800)]
	startedLedger(file, pending, [intentOf(['six1', 'six2'], 'uncertain')])
	const raw = JSON.parse(readFileSync(file, 'utf8')) as { settleIntents: SettleIntent[] }
	raw.settleIntents[0]!.status = 'failed'
	raw.settleIntents[0]!.note = 'manual edit'
	writeFileSync(file, JSON.stringify(raw))
	const sent = await flush(file)
	assert.deepEqual(sent.map((s) => s.keys), [[keyOf('free1')]])
})

test('review_hold is a single-row open reserve across startup and generic recovery without blocking an unrelated eligible payment', async () => {
	const file = freshFile()
	const review = intentOf(['review1'], 'review_hold', 'review_hold:source_evidence_pending')
	startedLedger(file, [row('review1', 20), row('free1', 21)], [review])
	let state = peekFrom(file)
	assertLoadableState(state)
	assert.deepEqual([...explicitHoldSets(state).all], [], 'startup must not convert the reversible review hold into a permanent hold')
	assert.equal(inFlightFirstBatchReserveWei(state), AMT, 'the review-held row remains in the cap reserve')

	const sent = await flush(file, { consumed: new Set([keyOf('review1')]) })
	assert.deepEqual(sent.map((batch) => batch.keys), [[keyOf('free1')]], 'an unrelated qualified row follows the ordinary payment path')
	state = peekValidatorClRewardPayoutState()
	assert.equal(state.settleIntents.find((i) => i.idempotencyKey === review.idempotencyKey)?.status, 'review_hold', 'generic recovery must not credit, retry, or rebuild the review-held intent')
	assert.ok(state.pending.some((p) => p.eventKey === keyOf('review1')), 'review-held row remains in the pending ledger')
	assert.equal(inFlightFirstBatchReserveWei(state), AMT, 'unresolved review hold keeps its reserve after the unrelated payment')

	const invalidMultiRow = intentOf(['multi1', 'multi2'], 'review_hold', 'review_hold:bad_shape')
	assert.throws(() => assertLoadableState(ledger([row('multi1', 22), row('multi2', 22)], [invalidMultiRow])), /review_hold must be a single unsent row/)
})

test('generic recovery does not credit an intent changed to review_hold while its chain read is pending', async () => {
	const file = freshFile()
	const uncertain = intentOf(['race1'], 'uncertain', 'signer_outcome_unknown')
	writeFileSync(file, JSON.stringify({ ...ledger([row('race1', 30)], [uncertain]), metrics: { explicitHolds: { version: 1, frozen: [], held: [] } } }))
	let markReadStarted!: () => void
	const readStarted = new Promise<void>((resolve) => { markReadStarted = resolve })
	let releaseRead!: () => void
	const readGate = new Promise<void>((resolve) => { releaseRead = resolve })
	install(file, { consumed: new Set([keyOf('race1')]), beforeConsumedRead: async () => { markReadStarted(); await readGate } })
	const run = __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true }).finally(() => __setFlushTestHooks(null))
	await readStarted
	await mutateState((state) => ({
		...state,
		settleIntents: state.settleIntents.map((intent) => intent.idempotencyKey === uncertain.idempotencyKey
			? { ...intent, status: 'review_hold', note: 'review_hold:recovery_race', updatedAt: new Date().toISOString() }
			: intent),
	}))
	releaseRead()
	await run
	const state = peekValidatorClRewardPayoutState()
	assert.equal(state.settleIntents.find((intent) => intent.idempotencyKey === uncertain.idempotencyKey)?.status, 'review_hold')
	assert.ok(state.pending.some((pending) => pending.eventKey === keyOf('race1')), 'the concurrent review hold keeps its row')
	assert.equal(inFlightFirstBatchReserveWei(state), AMT, 'the concurrent review hold keeps its reserve')
})

test('a new final refusal without ticket-scoped proof stays whole-batch open without a permanent key hold', async () => {
	const file = freshFile()
	startedLedger(file, [row('unverified1', 40)], [])
	const firstAttempt = await flush(file, { refuse: () => -32012 })
	assert.equal(firstAttempt.length, 1)
	let state = peekValidatorClRewardPayoutState()
	const refused = state.settleIntents.find((intent) => intent.eventKeys.includes(keyOf('unverified1')))
	assert.ok(refused)
	assert.equal(refused.status, 'uncertain')
	assert.ok(refused.note?.startsWith(UNVERIFIED_FINAL_REFUSAL_NOTE_PREFIX))
	assert.deepEqual([...explicitHoldSets(state).all], [], 'new unverified final refusal must not be written to irreversible key holds')
	assert.equal(inFlightFirstBatchReserveWei(state), AMT, 'the original batch retains its reserve')

	state = applyStartupHolds(state, OPEN)
	assert.deepEqual([...explicitHoldSets(state).all], [], 'restart keeps the batch unresolved without creating a permanent hold')
	assert.equal((await flush(file)).length, 0, 'generic recovery never resends the unverified final refusal')
	state = peekValidatorClRewardPayoutState()
	assert.equal(state.settleIntents.find((intent) => intent.idempotencyKey === refused.idempotencyKey)?.idempotencyKey, refused.idempotencyKey)
	assert.equal(inFlightFirstBatchReserveWei(state), AMT)

	const oldKey = keyOf('old-final')
	const old = intentOf(['old-final'], 'uncertain', 'signer_refused_final:-32012')
	const legacy = { ...ledger([row('old-final', 41)], [old]), metrics: { explicitHolds: { version: 1, frozen: [], held: [oldKey] } } }
	assert.deepEqual([...explicitHoldSets(applyStartupHolds(legacy as unknown as ReturnType<typeof peekValidatorClRewardPayoutState>, OPEN)).all], [oldKey], 'a preexisting final-refusal hold remains permanent')

	const malformed = intentOf(['malformed'], 'uncertain', `${UNVERIFIED_FINAL_REFUSAL_NOTE_PREFIX}-32012.trailing`)
	const malformedState = { ...ledger([row('malformed', 42)], [malformed]), metrics: { explicitHolds: { version: 1, frozen: [], held: [] } } }
	assert.throws(() => assertLoadableState(malformedState), /invalid unverified final refusal marker/)
	assert.ok(explicitHoldSets(applyStartupHolds(malformedState as unknown as ReturnType<typeof peekValidatorClRewardPayoutState>, OPEN)).held.has(keyOf('malformed')), 'malformed markers take the conservative legacy hold path')

	const transient = intentOf(['transient-marker'], 'uncertain', `${UNVERIFIED_FINAL_REFUSAL_NOTE_PREFIX}-32001`)
	assert.throws(() => assertLoadableState(ledger([row('transient-marker', 43)], [transient])), /invalid unverified final refusal marker/)
	const negativeZero = intentOf(['negative-zero-marker'], 'uncertain', `${UNVERIFIED_FINAL_REFUSAL_NOTE_PREFIX}-0`)
	assert.throws(() => assertLoadableState(ledger([row('negative-zero-marker', 44)], [negativeZero])), /invalid unverified final refusal marker/)
})

test('P-4 pure evidence classifier rejects incomplete batch proof and separates mixed row dispositions', () => {
	const intent = intentOf(['p4-gone', 'p4-normal', 'p4-unknown'], 'uncertain')
	const rows = [row('p4-gone', 50), row('p4-normal', 51), row('p4-unknown', 52)]
	const blockHash = ethers.id('p4-canonical-block').toLowerCase()
	const request = { intentId: intent.intentId, idempotencyKey: intent.idempotencyKey, requestFingerprint: intent.requestFingerprint }
	const evidence: P4UnsignedEvidence = {
		request: { ...request, ticketRef: `claim:${intent.intentId}` },
		currentAttemptId: 'attempt-current', attemptsComplete: true,
		attempts: [{ attemptId: 'attempt-current', intentId: intent.intentId, ticketRef: `claim:${intent.intentId}`, idempotencyKey: intent.idempotencyKey, requestFingerprint: intent.requestFingerprint, rpcId: 1, clNotSigned: true, resultPresent: false, txHashPresent: false }],
		signer: { request: { intentId: intent.intentId, ticketRef: `claim:${intent.intentId}`, idempotencyKey: intent.idempotencyKey, requestFingerprint: intent.requestFingerprint }, journalIntegrity: 'ok', ticketUsed: false, ticketInFlight: false, paymentKeyUsed: false, paymentKeyInFlight: false, paymentHistoryComplete: true, snapshotBefore: 'signer-snapshot-1', snapshotAfter: 'signer-snapshot-1' },
		reporter: { request: { ledgerId: 'ledger:test', intentId: intent.intentId, idempotencyKey: intent.idempotencyKey, requestFingerprint: intent.requestFingerprint, eventKeys: [...intent.eventKeys] }, checkpointBefore: 'reporter-checkpoint-1', checkpointAfter: 'reporter-checkpoint-1', writerGenerationBefore: 'writer-1', writerGenerationAfter: 'writer-1', continuous: true, noRollback: true, exclusiveWriterHeldThroughCommit: true },
		chain: { request: { ...request, eventKeys: [...intent.eventKeys] }, chainId: 224422, contract: PROXY, blockNumber: 1000, finalizedHashBefore: blockHash, finalizedHashAfter: blockHash, canonicalHashBefore: blockHash, canonicalHashAfter: blockHash },
	}
	const dispositions: P4RowEvidence[] = [
		{ eventKey: keyOf('p4-gone'), guardianId: '1', amount: AMT.toString(), blockNumber: 50, withdrawalIndex: 0, disposition: 'not_present', source: 'terminal_absent', beneficiary: 'unknown', judgement: 'unknown', consumed: 'open_stable', chainId: 224422, contract: PROXY, blockHashBefore: blockHash, blockHashAfter: blockHash, canonicalHash: blockHash, reason: 'terminal source proves sequence absent' },
		{ eventKey: keyOf('p4-normal'), guardianId: '1', amount: AMT.toString(), blockNumber: 51, withdrawalIndex: 0, disposition: 'normal', source: 'finalized_match', beneficiary: 'current_match', judgement: 'payable', consumed: 'open_stable', chainId: 224422, contract: PROXY, blockHashBefore: blockHash, blockHashAfter: blockHash, canonicalHash: blockHash, reason: 'all row checks match' },
		{ eventKey: keyOf('p4-unknown'), guardianId: '1', amount: AMT.toString(), blockNumber: 52, withdrawalIndex: 0, disposition: 'unknown', source: 'unknown', beneficiary: 'unknown', judgement: 'unknown', consumed: 'unknown', chainId: 224422, contract: PROXY, blockHashBefore: blockHash, blockHashAfter: blockHash, canonicalHash: blockHash, reason: 'payee evidence missing' },
	]
	const result = classifyP4Rows(intent, rows, evidence, dispositions, 'ledger:test')
	assert.equal(result.ready, true)
	if (result.ready) assert.deepEqual(result.rows.map((item) => item.disposition), ['not_present', 'normal', 'unknown'])
	assert.equal(classifyP4Rows(intent, rows, { ...evidence, signer: { ...evidence.signer, request: { ...evidence.signer.request, intentId: 'intent:other' } } }, dispositions, 'ledger:test').ready, false, 'signer proof from a different request cannot be reused')
	assert.equal(classifyP4Rows(intent, rows, { ...evidence, reporter: { ...evidence.reporter, request: { ...evidence.reporter.request, eventKeys: [...intent.eventKeys].reverse() } } }, dispositions, 'ledger:test').ready, false, 'ledger proof cannot be spliced from a different ordered batch')
	assert.equal(classifyP4Rows(intent, rows, evidence, dispositions, 'ledger:other').ready, false, 'checkpoint from another ledger cannot be reused')
	assert.equal(classifyP4Rows(intent, rows, evidence, [{ ...dispositions[0]!, blockHashAfter: ethers.id('other-block').toLowerCase() }, ...dispositions.slice(1)], 'ledger:test').ready, false, 'row source evidence must share the fixed block anchor')
	const shuffled = classifyP4Rows(intent, rows, evidence, [...dispositions].reverse(), 'ledger:test')
	assert.equal(shuffled.ready, true)
	if (shuffled.ready) assert.deepEqual(shuffled.rows.map((item) => item.eventKey), intent.eventKeys, 'classification order follows original intent order')

	assert.equal(classifyP4Rows(intent, rows, null, dispositions, 'ledger:test').ready, false, 'clNotSigned alone does not provide ticket-scoped proof')
	assert.equal(classifyP4Rows(intent, rows, unsafeP4EvidenceFixture({ ...evidence, signer: { ...evidence.signer, paymentHistoryComplete: false } }), dispositions, 'ledger:test').ready, false)
	assert.equal(classifyP4Rows(intent, rows, { ...evidence, signer: { ...evidence.signer, snapshotAfter: 'changed' } }, dispositions, 'ledger:test').ready, false)
	assert.equal(classifyP4Rows(intent, rows, { ...evidence, reporter: { ...evidence.reporter, checkpointAfter: 'changed' } }, dispositions, 'ledger:test').ready, false)
	assert.equal(classifyP4Rows(intent, rows, unsafeP4EvidenceFixture({ ...evidence, reporter: { ...evidence.reporter, exclusiveWriterHeldThroughCommit: false } }), dispositions, 'ledger:test').ready, false, 'a reporter lease that does not cover the serialized commit is not sufficient')
	assert.equal(classifyP4Rows(intent, rows, { ...evidence, chain: { ...evidence.chain, canonicalHashAfter: ethers.id('changed').toLowerCase() } }, dispositions, 'ledger:test').ready, false)
	assert.equal(classifyP4Rows(intent, rows.slice(0, 2), evidence, dispositions, 'ledger:test').ready, false, 'incomplete row coverage is all-or-none')
	assert.equal(classifyP4Rows(intent, rows, evidence, [{ ...dispositions[0]!, disposition: 'not_present', source: 'unknown' }, ...dispositions.slice(1)], 'ledger:test').ready, false, 'unknown source cannot be treated as terminal absence')
})

test('P-4 serialized disposition closes the batch once, preserves normal queue rows, and isolates unknown reserves', () => {
	const intent = intentOf(['p4-close-consumed', 'p4-close-normal', 'p4-close-absent', 'p4-close-unknown'], 'uncertain', 'signer_refused_unverified:-32012')
	const originalRows = intent.eventKeys.map((eventKey, index) => ({ ...row(`p4-close-${index}`, 70 + index), eventKey }))
	const baseState = ledger(originalRows, [intent]) as ReturnType<typeof peekValidatorClRewardPayoutState>
	const initial = { ...baseState, firstBatchSettledWei: '0', metrics: { realtimeLatencyMsSamples: [], historicalBlocksScannedTotal: 0, realtimeBlocksScannedTotal: 0, historicalPendingFlushed: 0, realtimePendingFlushed: 0, lastHistoryCursor: 100, lastRealtimeCursor: 5000, updatedAt: '2026-01-01T00:00:00.000Z', explicitHolds: { version: 1 as const, frozen: [], held: [] } } }
	const snapshot = captureP4CommitSnapshot(initial, intent)
	const hash = ethers.id('p4-commit-block').toLowerCase()
	const request = { intentId: intent.intentId, idempotencyKey: intent.idempotencyKey, requestFingerprint: intent.requestFingerprint }
	const evidence: P4UnsignedEvidence = {
		request: { ...request, ticketRef: `claim:${intent.intentId}` }, currentAttemptId: 'attempt', attemptsComplete: true,
		attempts: [{ attemptId: 'attempt', ...request, ticketRef: `claim:${intent.intentId}`, rpcId: 1, clNotSigned: true, resultPresent: false, txHashPresent: false }],
		signer: { request: { ...request, ticketRef: `claim:${intent.intentId}` }, journalIntegrity: 'ok', ticketUsed: false, ticketInFlight: false, paymentKeyUsed: false, paymentKeyInFlight: false, paymentHistoryComplete: true, snapshotBefore: 's', snapshotAfter: 's' },
		reporter: { request: { ledgerId: 'ledger:test', ...request, eventKeys: [...intent.eventKeys] }, checkpointBefore: 'c', checkpointAfter: 'c', writerGenerationBefore: 'w', writerGenerationAfter: 'w', continuous: true, noRollback: true, exclusiveWriterHeldThroughCommit: true },
		chain: { request: { ...request, eventKeys: [...intent.eventKeys] }, chainId: 224422, contract: PROXY, blockNumber: 1000, finalizedHashBefore: hash, finalizedHashAfter: hash, canonicalHashBefore: hash, canonicalHashAfter: hash },
	}
	const rowEvidence: P4RowEvidence[] = intent.eventKeys.map((eventKey, index) => ({
		eventKey, guardianId: '1', amount: AMT.toString(), blockNumber: 70 + index, withdrawalIndex: 0,
		disposition: (['consumed', 'normal', 'not_present', 'unknown'] as const)[index]!,
		source: index === 0 || index === 1 ? 'finalized_match' : index === 2 ? 'terminal_absent' : 'unknown',
		beneficiary: index < 2 ? 'current_match' : 'unknown', judgement: index < 2 ? 'payable' : 'unknown',
		consumed: index === 0 ? 'consumed_stable' : index < 3 ? 'open_stable' : 'unknown',
		chainId: 224422, contract: PROXY, blockHashBefore: hash, blockHashAfter: hash, canonicalHash: hash, reason: `fixture-${index}`,
	}))
	const decision = classifyP4Rows(intent, originalRows, evidence, rowEvidence, 'ledger:test')
	assert.equal(decision.ready, true)
	if (!decision.ready) return
	assert.equal(applyP4DispositionAtomically(initial, intent, snapshot, { ready: false, reason: 'batch_proof_missing' }, () => { throw new Error('must not construct review hold without batch proof') }), initial, 'missing batch proof leaves original batch/reserve untouched')
	const unknownRow = originalRows[3]!
	const hold = prepareSettleIntent({ to: PROXY, guardianIds: [1n], amounts: [AMT], eventKeys: [unknownRow.eventKey], gasLimit: intent.gasLimit, keyArray: KEY_ARRAY, scanLines: ['historical'] })
	hold.status = 'review_hold'
	hold.note = 'review_hold:fixture_unknown'
	const applied = applyP4DispositionAtomically(initial, intent, snapshot, decision, () => hold)
	assertLoadableState(applied)
	assert.equal(applied.settleIntents.find((item) => item.idempotencyKey === intent.idempotencyKey)?.status, 'reconciled')
	assert.equal(applied.settleIntents.find((item) => item.idempotencyKey === intent.idempotencyKey)?.p4Closure?.requestFingerprint, intent.requestFingerprint)
	assert.deepEqual(applied.pending.map((item) => item.eventKey), [intent.eventKeys[1], intent.eventKeys[3]], 'normal returns to original queue; unknown remains pending')
	assert.ok(explicitHoldSets(applied).held.has(intent.eventKeys[2]!), 'terminal absent row is explicitly held')
	assert.equal(applied.settleIntents.find((item) => item.idempotencyKey === hold.idempotencyKey)?.status, 'review_hold')
	assert.equal(inFlightFirstBatchReserveWei(applied), AMT, 'only the single unknown row keeps a reserve')
	assert.equal(applied.firstBatchSettledWei, AMT.toString(), 'consumed row is counted once')
	const replay = applyP4DispositionAtomically(applied, intent, snapshot, decision, () => hold)
	assert.equal(replay, applied, 'closed marker prevents recount or second split')
	const restarted = applyStartupHolds(applied, OPEN)
	const restartedAgain = applyStartupHolds(restarted, OPEN)
	assert.ok(!explicitHoldSets(restarted).held.has(intent.eventKeys[1]!), 'closed batch does not permanently hold the normal row after restart')
	assert.ok(explicitHoldSets(restarted).held.has(intent.eventKeys[2]!), 'terminal-absent hold remains permanent after restart')
	assert.equal(inFlightFirstBatchReserveWei(restarted), AMT, 'unknown row remains reserved after restart')
	assert.equal(inFlightFirstBatchReserveWei(restartedAgain), AMT, 'second restart leaves exactly the same unknown reserve')
	const reviewSnapshot = captureP4CommitSnapshot(applied, hold)
	const resolvedProof: P4RowEvidence = {
		eventKey: unknownRow.eventKey, guardianId: '1', amount: AMT.toString(), blockNumber: unknownRow.blockNumber, withdrawalIndex: 0,
		disposition: 'normal', source: 'finalized_match', beneficiary: 'current_match', judgement: 'payable', consumed: 'open_stable',
		chainId: 224422, contract: PROXY, blockHashBefore: hash, blockHashAfter: hash, canonicalHash: hash, reason: 'single-row evidence now complete',
	}
	const resolved = applyP4ReviewHoldResolution(applied, hold, reviewSnapshot, resolvedProof)
	assert.equal(resolved.settleIntents.find((item) => item.idempotencyKey === hold.idempotencyKey)?.status, 'reconciled', 'complete single-row proof closes the hold durably')
	assert.ok(resolved.pending.some((item) => item.eventKey === unknownRow.eventKey), 'resolved normal row returns to pending')
	assert.equal(inFlightFirstBatchReserveWei(resolved), 0n, 'resolved review hold releases its target reserve')
	assert.equal(applyP4ReviewHoldResolution(resolved, hold, reviewSnapshot, resolvedProof), resolved, 'closed review hold cannot release or count twice')
	const changed = { ...initial, pending: initial.pending.map((item, index) => index === 0 ? { ...item, amount: (AMT + 1n).toString() } : item) }
	assert.equal(applyP4DispositionAtomically(changed, intent, snapshot, decision, () => hold), changed, 'commit-time row drift writes nothing')
	const changedReserve = { ...initial, settleIntents: initial.settleIntents.map((item) => ({ ...item, amounts: item.amounts.map((amount) => (BigInt(amount) + 1n).toString()) })) }
	assert.equal(applyP4DispositionAtomically(changedReserve, intent, snapshot, decision, () => hold), changedReserve, 'commit-time target reserve drift writes nothing')
	assert.equal(applyP4DispositionAtomically(initial, intent, snapshot, decision, (row) => ({ ...hold, eventKeys: [intent.eventKeys[0]!] })), initial, 'misbound review hold writes nothing')
	const oldPermanent = { ...initial, metrics: { ...initial.metrics, explicitHolds: { version: 1 as const, frozen: [], held: [intent.eventKeys[1]!] } } }
	assert.equal(applyP4DispositionAtomically(oldPermanent, intent, captureP4CommitSnapshot(oldPermanent, intent), decision, () => hold), oldPermanent, 'old permanent key prevents reconciliation from releasing legacy ownership')
	const forgedFailed = intentOf(['fake-closure'], 'failed')
	forgedFailed.note = `p4_reconciled:${forgedFailed.requestFingerprint}`
	const forgedOldMarker = { ...ledger([row('fake-closure', 88)], [forgedFailed]), metrics: { ...initial.metrics, explicitHolds: { version: 1 as const, frozen: [], held: [] } } } as unknown as ReturnType<typeof peekValidatorClRewardPayoutState>
	assert.ok(explicitHoldSets(applyStartupHolds(forgedOldMarker, OPEN)).held.has(keyOf('fake-closure')), 'a legacy failed note cannot masquerade as structured closure proof')
	assert.throws(() => assertLoadableState(forgedOldMarker), /cannot replace the structured P-4 closure record/)
})

test('P-4 recovery integration commits mixed rows through the durable writer while B_OTHER follows existing admission', async () => {
	const file = freshFile()
	const intent = intentOf(['p4-live-normal', 'p4-live-unknown'], 'uncertain', 'signer_refused_unverified:-32012')
	const rows = [row('p4-live-normal', 80), row('p4-live-unknown', 81), row('p4-live-other', 82)]
	rows[0]!.eventKey = intent.eventKeys[0]!
	rows[1]!.eventKey = intent.eventKeys[1]!
	startedLedger(file, rows, [intent])
	const blockHash = ethers.id('p4-live-finalized').toLowerCase()
	let released = false
	let providerCalled = false
	const request = { intentId: intent.intentId, idempotencyKey: intent.idempotencyKey, requestFingerprint: intent.requestFingerprint }
	const fixtureEvidence: P4UnsignedEvidence = {
		request: { ...request, ticketRef: `claim:${intent.intentId}` }, currentAttemptId: 'attempt-live', attemptsComplete: true,
		attempts: [{ attemptId: 'attempt-live', ...request, ticketRef: `claim:${intent.intentId}`, rpcId: 1, clNotSigned: true, resultPresent: false, txHashPresent: false }],
		signer: { request: { ...request, ticketRef: `claim:${intent.intentId}` }, journalIntegrity: 'ok', ticketUsed: false, ticketInFlight: false, paymentKeyUsed: false, paymentKeyInFlight: false, paymentHistoryComplete: true, snapshotBefore: 'signer-snapshot', snapshotAfter: 'signer-snapshot' },
		reporter: { request: { ledgerId: 'ledger:test', ...request, eventKeys: [...intent.eventKeys] }, checkpointBefore: 'ledger-checkpoint', checkpointAfter: 'ledger-checkpoint', writerGenerationBefore: 'writer-generation', writerGenerationAfter: 'writer-generation', continuous: true, noRollback: true, exclusiveWriterHeldThroughCommit: true },
		chain: { request: { ...request, eventKeys: [...intent.eventKeys] }, chainId: 224422, contract: PROXY, blockNumber: 1000, finalizedHashBefore: blockHash, finalizedHashAfter: blockHash, canonicalHashBefore: blockHash, canonicalHashAfter: blockHash },
	}
	const provider = async (): Promise<{ ledgerId: string; evidence: P4UnsignedEvidence; rows: P4RowEvidence[]; release: () => void }> => {
		providerCalled = true
		return {
		ledgerId: 'ledger:test', evidence: fixtureEvidence,
		rows: [
			{ eventKey: intent.eventKeys[0]!, guardianId: '1', amount: AMT.toString(), blockNumber: 80, withdrawalIndex: 0, disposition: 'normal', source: 'finalized_match', beneficiary: 'current_match', judgement: 'payable', consumed: 'open_stable', chainId: 224422, contract: PROXY, blockHashBefore: blockHash, blockHashAfter: blockHash, canonicalHash: blockHash, reason: 'target row is payable' },
			{ eventKey: intent.eventKeys[1]!, guardianId: '1', amount: AMT.toString(), blockNumber: 81, withdrawalIndex: 0, disposition: 'unknown', source: 'unknown', beneficiary: 'unknown', judgement: 'unknown', consumed: 'unknown', chainId: 224422, contract: PROXY, blockHashBefore: blockHash, blockHashAfter: blockHash, canonicalHash: blockHash, reason: 'target beneficiary evidence is incomplete' },
		],
		release: () => { released = true },
		}
	}
	const sent = await flush(file, { p4EvidenceProvider: provider })
	const after = peekValidatorClRewardPayoutState()
	assert.ok(providerCalled, 'local recovery integration calls the injected evidence source')
	assert.ok(released, 'evidence lease is released after the serialized mutation')
	assert.deepEqual(sent.map((batch) => batch.keys.sort()), [[intent.eventKeys[0]!, keyOf('p4-live-other')].sort()], `normal target row and B_OTHER retain original payment admission; pending=${after.pending.map((item) => item.eventKey).join(',')} holds=${[...explicitHoldSets(after).all].join(',')} batch=${after.settleIntents.find((item) => item.idempotencyKey === intent.idempotencyKey)?.status}`)
	assert.ok(!sent.flatMap((batch) => batch.keys).includes(intent.eventKeys[1]!), 'unknown row is never sent')
	assert.equal(after.settleIntents.find((item) => item.idempotencyKey === intent.idempotencyKey)?.status, 'reconciled')
	assert.equal(after.settleIntents.find((item) => item.eventKeys[0] === intent.eventKeys[1])?.status, 'review_hold')
	assert.deepEqual(after.pending.map((item) => item.eventKey), [intent.eventKeys[1]!])
	assert.equal(inFlightFirstBatchReserveWei(after), AMT)
	__engHarnessResetStateCache()
	const restartedSent = await flush(file)
	const afterRestart = peekValidatorClRewardPayoutState()
	assert.deepEqual(restartedSent, [], 'a fresh recovery pass does not resend or generic-credit the review_hold')
	assert.equal(afterRestart.settleIntents.find((item) => item.eventKeys[0] === intent.eventKeys[1])?.status, 'review_hold')
	assert.ok(afterRestart.pending.some((item) => item.eventKey === intent.eventKeys[1]), 'unknown remains pending after restart')
	assert.equal(inFlightFirstBatchReserveWei(afterRestart), AMT, 'unknown reserve survives restart')
})

test('P-4 same-ticket mutation during evidence lease loses commit CAS and preserves the original reserve', async () => {
	const file = freshFile()
	const intent = intentOf(['p4-race-target'], 'uncertain', 'signer_refused_unverified:-32012')
	const target = row('p4-race-target', 84)
	target.eventKey = intent.eventKeys[0]!
	startedLedger(file, [target], [intent])
	const blockHash = ethers.id('p4-race-finalized').toLowerCase()
	const request = { intentId: intent.intentId, idempotencyKey: intent.idempotencyKey, requestFingerprint: intent.requestFingerprint }
	let released = false
	const provider = async (): Promise<{ ledgerId: string; evidence: P4UnsignedEvidence; rows: P4RowEvidence[]; release: () => void }> => {
		await mutateState((latest) => ({
			...latest,
			settleIntents: latest.settleIntents.map((item) => item.idempotencyKey === intent.idempotencyKey ? { ...item, updatedAt: '2026-01-01T00:00:01.000Z' } : item),
		}))
		return {
			ledgerId: 'ledger:test',
			evidence: {
				request: { ...request, ticketRef: `claim:${intent.intentId}` }, currentAttemptId: 'attempt-race', attemptsComplete: true,
				attempts: [{ attemptId: 'attempt-race', ...request, ticketRef: `claim:${intent.intentId}`, rpcId: 1, clNotSigned: true, resultPresent: false, txHashPresent: false }],
				signer: { request: { ...request, ticketRef: `claim:${intent.intentId}` }, journalIntegrity: 'ok', ticketUsed: false, ticketInFlight: false, paymentKeyUsed: false, paymentKeyInFlight: false, paymentHistoryComplete: true, snapshotBefore: 'signer-race', snapshotAfter: 'signer-race' },
				reporter: { request: { ledgerId: 'ledger:test', ...request, eventKeys: [...intent.eventKeys] }, checkpointBefore: 'ledger-race', checkpointAfter: 'ledger-race', writerGenerationBefore: 'writer-race', writerGenerationAfter: 'writer-race', continuous: true, noRollback: true, exclusiveWriterHeldThroughCommit: true },
				chain: { request: { ...request, eventKeys: [...intent.eventKeys] }, chainId: 224422, contract: PROXY, blockNumber: 1000, finalizedHashBefore: blockHash, finalizedHashAfter: blockHash, canonicalHashBefore: blockHash, canonicalHashAfter: blockHash },
			},
			rows: [{ eventKey: intent.eventKeys[0]!, guardianId: '1', amount: AMT.toString(), blockNumber: 84, withdrawalIndex: 0, disposition: 'normal', source: 'finalized_match', beneficiary: 'current_match', judgement: 'payable', consumed: 'open_stable', chainId: 224422, contract: PROXY, blockHashBefore: blockHash, blockHashAfter: blockHash, canonicalHash: blockHash, reason: 'synthetic same-ticket race' }],
			release: () => { released = true },
		}
	}
	const sent = await flush(file, { p4EvidenceProvider: provider })
	const after = peekValidatorClRewardPayoutState()
	assert.deepEqual(sent, [], 'no stale proof may requeue or send after same-ticket state changed')
	assert.ok(released, 'lease is released after commit CAS rejects the stale snapshot')
	assert.equal(after.settleIntents.find((item) => item.idempotencyKey === intent.idempotencyKey)?.status, 'uncertain')
	assert.equal(after.settleIntents.find((item) => item.idempotencyKey === intent.idempotencyKey)?.updatedAt, '2026-01-01T00:00:01.000Z', 'competing ticket update remains durable')
	assert.deepEqual(after.pending.map((item) => item.eventKey), [intent.eventKeys[0]!])
	assert.equal(inFlightFirstBatchReserveWei(after), AMT, 'same-ticket race cannot release the original reserve')
})

test('P-4 disposition respects STOP and leaves the target batch unchanged until the existing control gate opens', async () => {
	const file = freshFile()
	const intent = intentOf(['p4-stop-target'], 'uncertain', 'signer_refused_unverified:-32012')
	const target = row('p4-stop-target', 85)
	target.eventKey = intent.eventKeys[0]!
	writeFileSync(file, JSON.stringify(ledger([target], [intent], true)))
	let providerCalled = false
	const sent = await flush(file, { p4EvidenceProvider: async () => { providerCalled = true; return null } })
	const after = peekValidatorClRewardPayoutState()
	assert.equal(providerCalled, false, 'P-4 evidence is not evaluated while STOP is closed')
	assert.deepEqual(sent, [], 'STOP continues to block payment sends')
	assert.equal(after.signerControl?.stop, true)
	assert.equal(after.settleIntents.find((item) => item.idempotencyKey === intent.idempotencyKey)?.status, 'uncertain')
	assert.deepEqual(after.pending.map((item) => item.eventKey), [intent.eventKeys[0]!])
	assert.equal(inFlightFirstBatchReserveWei(after), AMT, 'STOP does not release or rewrite the target reserve')
})

test('frozen payments are not touched by recovery, even when the chain shows them consumed; a later unknown payment is credited from proof', async () => {
	const file = freshFile()
	const pending = [row('old1', 30), row('late1', 31)]
	startedLedger(file, pending, [intentOf(['old1'], 'uncertain')])
	const raw = JSON.parse(readFileSync(file, 'utf8')) as { settleIntents: SettleIntent[]; metrics: { explicitHolds: { held: string[] } } }
	raw.settleIntents.push(intentOf(['late1'], 'uncertain', 'signer_outcome_unknown'))
	raw.metrics.explicitHolds.held.push(keyOf('late1'))
	writeFileSync(file, JSON.stringify(raw))
	const sent = await flush(file, { consumed: new Set([keyOf('old1'), keyOf('late1')]) })
	assert.equal(sent.length, 0)
	const state = peekValidatorClRewardPayoutState()
	assert.deepEqual(state.pending.map((p) => p.eventKey), [keyOf('old1')], 'old payment untouched; late one credited from finalized proof')
	assert.equal(state.settleIntents.find((i) => i.eventKeys[0] === keyOf('old1'))!.status, 'uncertain')
	assert.equal(state.settleIntents.find((i) => i.eventKeys[0] === keyOf('late1'))!.status, 'confirmed')
})

test('a refused signature (per-block cap) holds only that batch; the next block is accepted afterwards', async () => {
	const file = freshFile()
	startedLedger(file, [row('capped1', 900), row('capped2', 900), row('next1', 901), row('next2', 902)], [])
	const refused = await flush(file, { fail: 'signer outcome unknown: rpc_error code=-32012' })
	assert.equal(refused.length, 1)
	let state = peekValidatorClRewardPayoutState()
	assert.equal(state.settleIntents[0]!.status, 'uncertain')
	assert.deepEqual([...explicitHoldSets(state).held].sort(), [keyOf('capped1'), keyOf('capped2')].sort())
	assert.equal(state.pending.length, 4, 'refused rows are kept, not cut')
	const sent = await flush(file)
	assert.deepEqual(sent.map((s) => s.keys), [[keyOf('next1'), keyOf('next2')]])
	state = peekValidatorClRewardPayoutState()
	assert.deepEqual(state.pending.map((p) => p.eventKey), [keyOf('capped1'), keyOf('capped2')])
})

test('a reverted batch is held and the next block is accepted on the following pass', async () => {
	const file = freshFile()
	startedLedger(file, [row('rev1', 950), row('rev2', 950), row('after1', 951), row('after2', 952)], [])
	assert.equal((await flush(file, { revert: true })).length, 1)
	const state = peekValidatorClRewardPayoutState()
	assert.equal(state.settleIntents[0]!.status, 'failed')
	assert.deepEqual([...explicitHoldSets(state).held].sort(), [keyOf('rev1'), keyOf('rev2')].sort())
	const sent = await flush(file)
	assert.deepEqual(sent.map((s) => s.keys), [[keyOf('after1'), keyOf('after2')]])
})

test('stopped ledger: nothing is signed and nothing is written by the payment lane', async () => {
	const file = freshFile()
	writeFileSync(file, JSON.stringify(ledger([row('free1', 1)], [], true)))
	const before = readFileSync(file, 'utf8')
	const sent = await flush(file)
	assert.equal(sent.length, 0)
	assert.equal(readFileSync(file, 'utf8'), before)
})

test('ops entry plumbing: strict requests, owner-only directory and socket, one reply per command, durable audit', async () => {
	assert.deepEqual(parseStopControlRequest('{"v":1,"cmd":"status"}'), { cmd: 'status' })
	assert.deepEqual(parseStopControlRequest('{"v":1,"cmd":"release","operator":"op","reason":"why"}'), { cmd: 'release', operator: 'op', reason: 'why' })
	for (const bad of ['{"v":1,"cmd":"release"}', '{"v":1,"cmd":"release","operator":"","reason":"x"}', '{"v":1,"cmd":"release","operator":"a\\n","reason":"x"}', '{"v":1,"cmd":"status","x":1}', '{"v":2,"cmd":"status"}', '{"v":1,"cmd":"open"}']) {
		assert.throws(() => parseStopControlRequest(bad), bad)
	}
	const dir = mkdtempSync(path.join('/tmp', 'ops-'))
	chmodSync(dir, 0o750)
	assert.throws(() => resolveOpsSocketPath(path.join(dir, 'o.sock')), /UNTRUSTED/)
	chmodSync(dir, 0o700)
	const sock = resolveOpsSocketPath(path.join((await import('node:fs')).realpathSync(dir), 'o.sock'))!
	assert.equal(resolveOpsSocketPath(undefined), null)
	const seen: string[] = []
	const server = startStopControlServer(sock, async (c) => { seen.push(c.cmd); return { lane: 'stopped' } }, (e) => assert.fail(String(e)))
	for (let i = 0; i < 100; i++) {
		try { if ((statSync(sock).mode & 0o777) === 0o600) break } catch { /* not yet bound */ }
		await new Promise((r) => setTimeout(r, 10))
	}
	assert.equal(statSync(sock).mode & 0o777, 0o600)
	const call = (line: string) => new Promise<Record<string, unknown>>((resolve, reject) => {
		const c = createConnection(sock)
		let buf = ''
		c.on('error', reject)
		c.on('data', (d) => { buf += d })
		c.on('end', () => resolve(JSON.parse(buf)))
		c.on('connect', () => c.write(`${line}\n`))
	})
	assert.deepEqual(await call('{"v":1,"cmd":"status"}'), { ok: true, lane: 'stopped' })
	assert.equal((await call('{"v":1,"cmd":"release"}')).ok, false)
	assert.deepEqual(seen, ['status'])
	await server.close()
	const audit = path.join(dir, 'a.jsonl')
	appendStopAudit(audit, { event: 'x' })
	appendStopAudit(audit, { event: 'y' })
	assert.equal(readFileSync(audit, 'utf8').trim().split('\n').length, 2)
	assert.equal(statSync(audit).mode & 0o777, 0o600)
})

// ---------- signer refusals must not drain the queue into holds ----------

const twentyRows = () => Array.from({ length: 20 }, (_, i) => row(`q${i}`, 1000 + i))
const locked = () => ({ ready: false, reason: 'signer_state=locked' })
const ready = () => ({ ready: true, reason: 'ok' })

test('locked signer: nothing is written down for any batch over repeated rounds; after unlock every row is offered in order', async () => {
	const file = freshFile()
	startedLedger(file, twentyRows(), [])
	for (let round = 0; round < 3; round++) assert.equal((await flush(file, { floor: 3, status: locked })).length, 0)
	let state = peekValidatorClRewardPayoutState()
	assert.equal(state.settleIntents.length, 0)
	assert.equal(explicitHoldSets(state).all.size, 0)
	assert.equal(state.pending.length, 20)
	const paid: string[] = []
	for (let round = 0; round < 10 && peekValidatorClRewardPayoutState().pending.length; round++) {
		for (const s of await flush(file, { floor: 3, status: ready })) paid.push(...s.keys)
	}
	state = peekValidatorClRewardPayoutState()
	assert.equal(state.pending.length, 0)
	assert.deepEqual(paid, Array.from({ length: 20 }, (_, i) => keyOf(`q${i}`)))
	assert.equal(explicitHoldSets(state).all.size, 0)
})

test('a passing refusal ends the round and the same ticket and content are offered again; nothing is held', async () => {
	const file = freshFile()
	startedLedger(file, twentyRows(), [])
	const first = await flush(file, { floor: 3, status: ready, refuse: () => -32001 })
	assert.equal(first.length, 1, 'one offer, then the round stops')
	let state = peekValidatorClRewardPayoutState()
	assert.equal(state.settleIntents.length, 1)
	assert.equal(state.settleIntents[0]!.status, 'prepared')
	assert.equal(state.settleIntents[0]!.note, 'signer_refused_not_signed:-32001')
	assert.equal(explicitHoldSets(state).all.size, 0)
	assert.equal(applyStartupHolds(state, OPEN), state, 'a restart does not hold a payment the signer says it never signed')
	let noteDuringCall: string | undefined
	const again = await flush(file, { floor: 1, status: ready, refuse: (n) => {
		if (n === 1) noteDuringCall = (JSON.parse(readFileSync(file, 'utf8')) as { settleIntents: SettleIntent[] }).settleIntents[0]!.note
		return null
	} })
	assert.equal(noteDuringCall, 'signer_retry_in_flight', 'during the repeated call the durable note no longer permits a retry')
	assert.equal(again[0]!.ticketRef, first[0]!.ticketRef)
	assert.deepEqual(again[0]!.keys, first[0]!.keys)
	assert.deepEqual(again[0]!.sourceBlocks, first[0]!.sourceBlocks)
	state = peekValidatorClRewardPayoutState()
	assert.equal(state.settleIntents[0]!.status, 'confirmed')
	assert.ok(!state.pending.some((p) => first[0]!.keys.includes(p.eventKey)))
})

test('queue head: a batch refused in four rounds in a row does not stop later batches; an unknown one stays held', async () => {
	const file = freshFile()
	startedLedger(file, twentyRows(), [])
	// q0+q1: outcome unknown. It is held and must never be offered again.
	const lost = await flush(file, { floor: 3, status: ready, fail: 'socket hang up' })
	assert.deepEqual(lost.map((s) => s.keys), [[keyOf('q0'), keyOf('q1')]])
	// q2+q3: refused as not signed, for as long as the condition of this batch lasts.
	const stuck = (_n: number, keys: string[]) => (keys.includes(keyOf('q2')) ? -32011 : null)
	const offered: Sent[] = []
	for (let round = 0; round < 4; round++) offered.push(...(await flush(file, { floor: 3, status: ready, refuse: stuck })))
	const state = peekValidatorClRewardPayoutState()
	const confirmed = state.settleIntents.filter((i) => i.status === 'confirmed').flatMap((i) => i.eventKeys)
	assert.ok(confirmed.includes(keyOf('q4')) && confirmed.includes(keyOf('q5')), `the next batch was paid; confirmed=${confirmed.length}`)
	assert.ok(confirmed.length >= 8, `later batches keep advancing; confirmed=${confirmed.length}`)
	const head = offered.filter((s) => s.keys.includes(keyOf('q2')))
	assert.ok(head.length >= 2, 'the refused batch is still offered again')
	assert.equal(new Set(head.map((s) => `${s.ticketRef}|${s.keys.join()}|${s.sourceBlocks!.join()}`)).size, 1, 'same ticket and content')
	const open = state.settleIntents.filter((i) => i.eventKeys.includes(keyOf('q2')))
	assert.equal(open.length, 1)
	assert.equal(open[0]!.status, 'prepared')
	assert.ok(!offered.some((s) => s.keys.includes(keyOf('q0')) || s.keys.includes(keyOf('q1'))), 'the unknown batch is never offered or re-issued')
	assert.deepEqual([...explicitHoldSets(state).held].sort(), [keyOf('q0'), keyOf('q1')].sort(), 'only the unknown batch is held')
	// The condition passes: the refused batch is paid, once, with the ticket it always had.
	const after = await flush(file, { floor: 1, status: ready })
	assert.equal(after.filter((s) => s.keys.includes(keyOf('q2'))).length, 1)
	assert.equal(after.find((s) => s.keys.includes(keyOf('q2')))!.ticketRef, head[0]!.ticketRef)
})

test('queue head: two refused batches both get further turns and neither blocks the rest', async () => {
	const file = freshFile()
	startedLedger(file, twentyRows(), [])
	const stuck = (_n: number, keys: string[]) => (keys.includes(keyOf('q0')) || keys.includes(keyOf('q2')) ? -32004 : null)
	const offered: Sent[] = []
	for (let round = 0; round < 8; round++) offered.push(...(await flush(file, { floor: 3, status: ready, refuse: stuck })))
	const state = peekValidatorClRewardPayoutState()
	assert.equal(state.pending.length, 4, 'every other row was paid')
	for (const label of ['q0', 'q2']) assert.ok(offered.filter((s) => s.keys.includes(keyOf(label))).length >= 3, `${label} keeps getting turns`)
	assert.equal(explicitHoldSets(state).all.size, 0)
})

test('queue head: a reason shared by every batch ends the round at the repeat; nothing piles up and nothing is held', async () => {
	for (const code of [-32005, -32006, -32010]) {
		const file = freshFile()
		startedLedger(file, Array.from({ length: 60 }, (_, i) => row(`w${i}`, 3000 + i)), [])
		let most = 0
		for (let round = 0; round < 12; round++) most = Math.max(most, (await flush(file, { floor: 3, status: ready, refuse: () => code })).length)
		let state = peekValidatorClRewardPayoutState()
		assert.equal(most, 1, `${code}: one offer in a round`)
		assert.equal(state.settleIntents.length, 1, `${code}`)
		assert.equal(explicitHoldSets(state).all.size, 0)
		const paid: string[] = []
		for (let round = 0; round < 40 && peekValidatorClRewardPayoutState().pending.length; round++) for (const s of await flush(file, { floor: 3, status: ready })) paid.push(...s.keys)
		state = peekValidatorClRewardPayoutState()
		assert.equal(state.pending.length, 0)
		assert.equal(new Set(paid).size, 60)
		assert.equal(paid.length, 60, 'every row signed once')
	}
})

for (const stuckBatches of [8, 9]) {
	test(`queue head: with ${stuckBatches} batches each refused for its own condition, the next qualifying rows are still paid`, async () => {
		const file = freshFile()
		const total = stuckBatches * 2 + 8
		startedLedger(file, Array.from({ length: total }, (_, i) => row(`z${i}`, 5000 + i)), [])
		const stuckKeys = new Set(Array.from({ length: stuckBatches * 2 }, (_, i) => keyOf(`z${i}`)))
		const refuse = (_n: number, keys: string[]) => (keys.some((k) => stuckKeys.has(k)) ? -32004 : null)
		for (let round = 0; round < stuckBatches + 8; round++) await flush(file, { floor: 3, status: ready, refuse })
		const state = peekValidatorClRewardPayoutState()
		assert.equal(state.pending.length, stuckBatches * 2, 'all eight qualifying rows were paid')
		assert.ok(state.pending.every((p) => stuckKeys.has(p.eventKey)))
		assert.equal(state.settleIntents.filter((i) => i.status === 'prepared').length, stuckBatches)
		assert.equal(explicitHoldSets(state).all.size, 0)
	})
}

test('queue head: a batch-level code that hits every batch holds nothing and adds at most one waiting batch a round', async () => {
	const file = freshFile()
	startedLedger(file, Array.from({ length: 60 }, (_, i) => row(`y${i}`, 6000 + i)), [])
	for (let round = 1; round <= 12; round++) {
		const offered = await flush(file, { floor: 3, status: ready, refuse: () => -32004 })
		assert.ok(offered.length <= 2, 'at most one repeat and one new batch')
		assert.ok(peekValidatorClRewardPayoutState().settleIntents.length <= round)
	}
	let state = peekValidatorClRewardPayoutState()
	assert.equal(explicitHoldSets(state).all.size, 0)
	assert.ok(state.settleIntents.every((i) => i.status === 'prepared'))
	const paid: string[] = []
	for (let round = 0; round < 80 && peekValidatorClRewardPayoutState().pending.length; round++) for (const s of await flush(file, { floor: 3, status: ready })) paid.push(...s.keys)
	state = peekValidatorClRewardPayoutState()
	assert.equal(state.pending.length, 0)
	assert.equal(paid.length, 60)
	assert.equal(new Set(paid).size, 60)
})

test('queue head: a locked answer to the repeat ends the round before any new intent', async () => {
	const file = freshFile()
	startedLedger(file, twentyRows(), [])
	await flush(file, { status: ready, refuse: () => -32011 })
	const again = await flush(file, { floor: 3, status: ready, refuse: () => -32001 })
	assert.equal(again.length, 1)
	assert.equal(peekValidatorClRewardPayoutState().settleIntents.length, 1)
})

test('a refusal that would repeat holds only that batch and ends the round; an unknown outcome does the same', async () => {
	for (const opts of [{ refuse: () => -32012 }, { fail: 'socket hang up' }] as const) {
		const file = freshFile()
		startedLedger(file, twentyRows(), [])
		const offered = await flush(file, { floor: 3, status: ready, ...opts })
		assert.equal(offered.length, 1, 'no later batch in the same round')
		const state = peekValidatorClRewardPayoutState()
		assert.equal(state.settleIntents.length, 1)
		assert.equal(state.settleIntents[0]!.status, 'uncertain')
		assert.deepEqual([...explicitHoldSets(state).held].sort(), offered[0]!.keys.slice().sort())
		const next = await flush(file, { floor: 1, status: ready })
		assert.deepEqual(next.map((s) => s.keys), [[keyOf('q2'), keyOf('q3')]])
	}
})

test('a retry interrupted during the call is treated as unknown afterwards', async () => {
	const file = freshFile()
	startedLedger(file, twentyRows(), [])
	await flush(file, { status: ready, refuse: () => -32001 })
	const raw = JSON.parse(readFileSync(file, 'utf8')) as { settleIntents: SettleIntent[] }
	raw.settleIntents[0]!.note = 'signer_retry_in_flight'
	writeFileSync(file, JSON.stringify(raw))
	const restarted = applyStartupHolds(peekFrom(file), OPEN)
	assert.ok(explicitHoldSets(restarted).held.has(keyOf('q0')))
	const sent = await flush(file, { status: ready })
	assert.ok(!sent.some((s) => s.keys.includes(keyOf('q0'))), 'never offered again')
})

test('the signer client keeps refusals UNKNOWN without its explicit mark and readiness fails closed on status errors', async () => {
	const dir = mkdtempSync(path.join('/tmp', 'sg-'))
	const sock = path.join(dir, 's.sock')
	let reply: Record<string, unknown> = {}
	const server = createServer((req, res) => {
		req.resume()
		req.on('end', () => res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, ...reply })))
	})
	await new Promise<void>((resolve) => server.listen(sock, () => resolve()))
	const tx = { ...buildVdrSignerTx({ keyArray: KEY_ARRAY, to: PROXY, guardianIds: [1n], amounts: [1n], eventKeys: [keyOf('x')], gasLimit: 100000 }), ticketRef: 't', sourceBlocks: [1] }
	const send = () => __engHarnessSignerSendOnce(tx, sock).then(() => 'sent', (e: SignerOutcomeUnknownError) => e.notSignedCode)
	try {
		reply = { error: { code: -32001, message: 'signer locked', data: { clNotSigned: true } } }
		assert.equal(await send(), -32001)
		for (const unmarked of [{ error: { code: -32001, message: 'signer locked' } }, { error: { code: -32011, message: 'broadcast uncertain', data: {} } }, { result: {} }]) {
			reply = unmarked
			assert.equal(await send(), null, JSON.stringify(unmarked))
		}
		const good = { state: 'unlocked', arrays: [KEY_ARRAY] }
		reply = { result: good }
		assert.deepEqual(await signerReadiness({ socketPath: sock, keyArray: KEY_ARRAY }), { ready: true, reason: 'ok' })
		for (const [bad, why] of [[{ result: { ...good, state: 'locked' } }, /locked/], [{ result: { state: 'unlocked', arrays: ['other'] } }, /not_authorized/], [{ result: { state: 'unlocked', arrays: 'not-an-array' } }, /malformed_array_list/], [{ error: { code: -32601, message: 'unknown method' } }, /-32601/]] as const) {
			assert.match(parseSignerStatus(JSON.stringify({ jsonrpc: '2.0', id: 1, ...bad }), KEY_ARRAY).reason, why)
		}
		assert.equal((await signerReadiness({ socketPath: path.join(dir, 'none.sock'), keyArray: KEY_ARRAY })).ready, false)
	} finally {
		server.close()
	}
})

/** A socket that reads one request and then misbehaves as scripted. */
async function brokenSigner(script: (body: { id: number }, res: import('node:http').ServerResponse, socket: import('node:net').Socket) => void): Promise<{ socketPath: string; requests: () => number; close: () => void }> {
	const socketPath = path.join(mkdtempSync(path.join(tmpdir(), 'bs-')), 's.sock')
	let requests = 0
	const server = createServer((req, res) => {
		const chunks: Buffer[] = []
		req.on('data', (c: Buffer) => chunks.push(c))
		req.on('end', () => {
			requests++
			script(JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number }, res, req.socket)
		})
	})
	await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()))
	return { socketPath, requests: () => requests, close: () => { server.closeAllConnections(); server.close() } }
}

const marked = (id: number) => JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32001, message: 'locked', data: { clNotSigned: true } } })
const reply = (res: import('node:http').ServerResponse, status: number, body: string) => { res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }); res.end(body) }
const TX_HASH = '0x' + 'ee'.repeat(32)

const BROKEN: Array<[string, Parameters<typeof brokenSigner>[0]]> = [
	['no reply before the time limit', () => {}],
	['connection closed without a reply', (_b, _res, socket) => { socket.destroy() }],
	['a whole marked body in a reply that is cut short', (b, res, socket) => { const body = marked(b.id); res.writeHead(200, { 'content-length': Buffer.byteLength(body) + 10 }); res.write(body); setTimeout(() => socket.destroy(), 20) }],
	['a marked body with HTTP 500', (b, res) => reply(res, 500, marked(b.id))],
	['a marked body with HTTP 302', (b, res) => reply(res, 302, marked(b.id))],
	['half a JSON document', (b, res) => reply(res, 200, marked(b.id).slice(0, 40))],
	['a marked error beside a result with a hash', (b, res) => reply(res, 200, JSON.stringify({ ...JSON.parse(marked(b.id)), result: { hash: TX_HASH } }))],
	['a marked error beside an empty result', (b, res) => reply(res, 200, JSON.stringify({ ...JSON.parse(marked(b.id)), result: null }))],
	['a marked error beside a top-level txHash', (b, res) => reply(res, 200, JSON.stringify({ ...JSON.parse(marked(b.id)), txHash: TX_HASH }))],
	['a marked error whose data has a hash', (b, res) => reply(res, 200, JSON.stringify({ jsonrpc: '2.0', id: b.id, error: { code: -32001, data: { clNotSigned: true, hash: TX_HASH } } }))],
	['a marked error for another request', (b, res) => reply(res, 200, marked(b.id + 1))],
]

for (const [label, script] of [['control: a complete marked reply', (b: { id: number }, res: import('node:http').ServerResponse) => reply(res, 200, marked(b.id))] as const, ...BROKEN]) {
	const control = label.startsWith('control')
	test(`transport and reply: ${label} -> ${control ? 'not signed, kept for a repeat' : 'unknown, held'}`, async () => {
		const file = freshFile()
		startedLedger(file, twentyRows(), [])
		const signer = await brokenSigner(script)
		try {
			await flush(file, { floor: 3, status: ready, send: (tx) => __engHarnessSignerSendOnce(tx, signer.socketPath, 400) })
		} finally {
			signer.close()
		}
		assert.equal(signer.requests(), 1, 'one request, and the round ended')
		const state = peekValidatorClRewardPayoutState()
		assert.equal(state.settleIntents.length, 1)
		const intent = state.settleIntents[0]!
		assert.equal(intent.status, control ? 'prepared' : 'uncertain')
		assert.equal(intent.note, control ? 'signer_refused_not_signed:-32001' : 'signer_outcome_unknown')
		assert.equal(explicitHoldSets(state).all.size, control ? 0 : 2)
	})
}

test('a round in which only a repeat was refused makes the next one wait', async () => {
	const file = freshFile()
	startedLedger(file, [row('w0', 4000), row('w1', 4001)], [])
	await flush(file, { status: ready, refuse: () => -32011 })
	const env = install(file, { status: ready, refuse: () => -32011 })
	try {
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
	} finally {
		__setFlushTestHooks(null)
	}
	assert.equal(env.sent.length, 1, 'the second call is inside the waiting time')
})

test('without the test stand-in no transport exists outside a released resident: a real signer socket gets nothing', async () => {
	const dir = mkdtempSync(path.join('/tmp', 'b2-'))
	const sock = path.join(dir, 's.sock')
	const requests: string[] = []
	const server = createServer((req, res) => {
		const chunks: Buffer[] = []
		req.on('data', (c) => chunks.push(c))
		req.on('end', () => {
			requests.push(Buffer.concat(chunks).toString('utf8'))
			res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { state: 'unlocked', arrays: [KEY_ARRAY], hash: '0x' + '12'.repeat(32) } }))
		})
	})
	await new Promise<void>((resolve) => server.listen(sock, () => resolve()))
	try {
		const file = freshFile()
		// stop=false, never started by this code (no hold lists), with an old signer_failed record to bypass.
		writeFileSync(file, JSON.stringify(ledger([row('sf1', 10), row('free1', 700)], [intentOf(['sf1', 'gone'], 'failed', 'signer_failed:broadcast uncertain')])))
		await flush(file, { real: { socketPath: sock } })
		assert.deepEqual(requests, [])
		assert.equal(peekValidatorClRewardPayoutState().settleIntents.length, 1, 'no intent was written either')
		// Even with a readiness stand-in saying ready, the transport itself stays closed.
		await flush(file, { real: { socketPath: sock }, status: ready })
		assert.deepEqual(requests, [])
	} finally {
		server.close()
	}
})

test('the hold lists cannot shrink or be weakened by a ledger writer', async () => {
	const file = freshFile()
	startedLedger(file, [row('six1', 20)], [intentOf(['six1'], 'uncertain')])
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE = file
	const before = readFileSync(file, 'utf8')
	for (const change of [
		(m: any) => ({ ...m, explicitHolds: { version: 1, frozen: [], held: [] } }),
		(m: any) => ({ ...m, explicitHolds: { version: 1, frozen: [], held: [keyOf('six1')] } }),
		(m: any) => ({ ...m, explicitHolds: undefined }),
	]) {
		await assert.rejects(() => mutateState((s) => ({ ...s, metrics: change(s.metrics) })), /CLAIM_HOLDS_CANNOT_SHRINK/)
	}
	assert.equal(readFileSync(file, 'utf8'), before)
})

test('writer identity under a hardened unit: the lock proof from fdinfo and the boot id passed by the unit', () => {
	const dev = (253 << 8) | 1
	const line = (kind: string, mode: string, pid: number, where: string) => `pos:\t0\nlock:\t1: ${kind}  ADVISORY  ${mode} ${pid} ${where} 0 EOF\n`
	assert.equal(fdinfoShowsLock(['pos:\t0\n', line('FLOCK', 'WRITE', 42, 'fd:01:777')], 42, dev, 777), true)
	for (const text of [line('FLOCK', 'WRITE', 43, 'fd:01:777'), line('FLOCK', 'READ', 42, 'fd:01:777'), line('POSIX', 'WRITE', 42, 'fd:01:777'), line('FLOCK', 'WRITE', 42, 'fd:01:7770'), line('FLOCK', 'WRITE', 42, 'fd:02:777')]) {
		assert.equal(fdinfoShowsLock([text], 42, dev, 777), false, text)
	}
	const dashed = '0123abcd-4567-89ab-cdef-0123456789ab', plain = dashed.replace(/-/g, '')
	const hidden = () => { throw Object.assign(new Error('hidden'), { code: 'ENOENT' }) }
	assert.equal(resolveBootId(() => dashed + '\n', undefined), dashed)
	assert.equal(resolveBootId(() => dashed + '\n', plain), dashed)
	assert.equal(resolveBootId(hidden, plain), dashed)
	assert.equal(resolveBootId(hidden, plain.toUpperCase()), dashed)
	assert.throws(() => resolveBootId(() => dashed, 'f'.repeat(32)), /BOOT_ID_MISMATCH/)
	assert.throws(() => resolveBootId(hidden, undefined), /BOOT_ID_UNAVAILABLE/)
	assert.throws(() => resolveBootId(hidden, '%b'), /BOOT_ID_INVALID/)
	assert.throws(() => resolveBootId(() => 'junk', plain), /BOOT_ID_INVALID/)
	assert.throws(() => resolveBootId(() => { throw Object.assign(new Error('io'), { code: 'EIO' }) }, plain), /io/)
})
