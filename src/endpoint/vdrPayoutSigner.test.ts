import { setClAttemptSealEnabled, setClAttemptSealClock, clAttemptSealWindowOpen } from './vdrPayoutSigner.js'
import { spawnSync } from 'node:child_process'
import { join as pathJoin } from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
	ClSettleHold,
	VDR_CHAIN_ID,
	appendSettleRecord,
	CL_PROCESS_RUN,
	permitClSettlement,
	readSettleRecords,
	recordSettleAttemptAtLeave,
	recordSettleResult,
	recordSettleResultSafe,
	intentKeyOf,
	probeSealAndCertify,
	PROBE_SEAL_WINDOW_MS,
	type ProbeSealDeps,
	acceptedByProof,
	type ClPaymentProof,
	type SettleGrant,
	settleReplyResult,
	type ClAttemptSealAnswer,
	type ClSealParams,
	type SettleGateDeps,
	assertSettleBatchShape,
	buildSignerClRequestBody,
	buildVdrSignerTx,
	classifySignerError,
	classifyStatusRequestError,
	clSealWaitReasons,
	type ClSealWaitInput,
	parseClAttemptSeal,
	baselineFromAnswer,
	sealAnswerAgrees,
	readVdrSignerConfig,
	sendClJobPayment,
	SETTLE_SELECTOR,
	type ClJobPayment,
	type VdrSignerTx,
} from './vdrPayoutSigner.js'
import { withdrawalEventKeyFor } from './clRewardBill.js'

const HASH = '0x' + 'ab'.repeat(32)
const VDR = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const KEY_ARRAY = 'vdr-payout-test'
const SKIP_REASON = '目标符号 sendConfiguredSettle 自 9dc154c2 起不存在，覆盖由已移出主线的 v3 用例承接（逐条见上方注释）'

function clPayment(): ClJobPayment {
	return { keyArray: KEY_ARRAY, chainId: 224422, to: VDR, data: SETTLE_SELECTOR, value: '0', idempotencyKey: `vdr-settle:${HASH}`, clSourceRows: [] }
}

// Skipped. Original assertions and their v3 coverage:
//  - the reporter has no withSettleWallet / shiftSettleConet path: vdrPayoutJoint.test.ts, 'v3 reporter reaches the signer only through sendClJobPayment'.
//  - no socket or keyArray gives no config, and the send fails closed: 'v3 signer boundary' below.
test('missing socket or keyArray fails closed and does not call withSettleWallet', { skip: SKIP_REASON }, () => {})

// Skipped. Original assertions and their v3 coverage:
//  - the signer receives signer_sendTransaction with value 0, chainId 224422, keyArray, gasLimit and the settleNodeRewards selector: 'v3 settle request body' below.
//  - the signer refuses a non-zero value, 0 or 30 entries, and unequal arrays: 'v3 settle request body' and 'v3 batch shape' below.
test('fake socket accepts only settleNodeRewards with value 0', { skip: SKIP_REASON }, () => {})

test('a line refusal is line evidence on both signer reads; route, policy, a missing reason and stop keep their classes', () => {
	assert.equal(classifySignerError(-32003, 'line closed', { reason: 'line' }).category, 'line_evidence')
	assert.equal(classifyStatusRequestError(-32003, 'line closed', { reason: 'line' }).category, 'line_evidence')
	assert.equal(classifySignerError(-32003, 'route', { reason: 'route' }).category, 'lane_at_once')
	assert.equal(classifySignerError(-32003, 'policy', { reason: 'policy' }).category, 'lane_at_once')
	assert.equal(classifySignerError(-32003, 'refused', undefined).category, 'lane_at_once')
	assert.equal(classifyStatusRequestError(-32003, 'route', { reason: 'route' }).category, 'lane_at_once')
	assert.equal(classifyStatusRequestError(-32003, 'refused', undefined).category, 'lane_at_once')
	assert.equal(classifySignerError(-32003, 'payments stopped', { reason: 'stop' }).category, 'counted')
	assert.equal(classifySignerError(-32001, 'locked', undefined).category, 'counted')
	assert.equal(classifySignerError(-32006, 'over price', undefined).category, 'gas')
})

test('a gas-limit refusal of a multi-row batch is restructured: it is not a fault and is not counted', () => {
	assert.equal(classifySignerError(-32003, 'over gas limit', { reason: 'gas_limit_exceeded' }).category, 'restructure')
	assert.equal(classifySignerError(-32003, 'other reason', { reason: 'unlisted' }).category, 'signer_at_once')
})

test('v3 signer boundary: no socket or keyArray gives no config;an empty keyArray and a missing payment channel are refused', async () => {
	assert.equal(readVdrSignerConfig({}), null)
	assert.equal(readVdrSignerConfig({ CONET_VALIDATOR_CL_REWARD_PAYOUT_SIGNER_SOCKET: '/tmp/unused.sock' }), null)
	assert.throws(
		() => buildVdrSignerTx({ keyArray: ' ', to: VDR, guardianIds: [1n], amounts: [1n], eventKeys: [HASH], gasLimit: 21_000 }),
		/keyArray is not configured/
	)
	await assert.rejects(() => sendClJobPayment({ socketPath: '/tmp/unused.sock', keyArray: KEY_ARRAY }, clPayment(), () => false), /authenticated guarded CL payment is unavailable/)
})

test('v3 settle request body: value 0, chainId 224422, the settleNodeRewards selector and the keyArray; a non-zero value and an undecodable batch are refused', () => {
	const built = buildVdrSignerTx({ keyArray: KEY_ARRAY, to: VDR, guardianIds: [7n], amounts: [9n], eventKeys: [HASH], gasLimit: 1_695_000 })
	const tx: VdrSignerTx = { ...built, ticketRef: 'ticket-1', sourceBlocks: [100], clSourceRows: [{ blockNumber: 100, withdrawalIndex: 7 }] }
	const body = JSON.parse(buildSignerClRequestBody(tx)) as { method: string; params: Record<string, unknown> }
	assert.equal(body.method, 'signer_sendTransaction')
	assert.equal(body.params.value, '0')
	assert.equal(body.params.chainId, 224422)
	assert.equal(body.params.keyArray, KEY_ARRAY)
	assert.equal(body.params.gasLimit, '1695000')
	assert.equal(String(body.params.data).slice(0, 10).toLowerCase(), SETTLE_SELECTOR)
	assert.throws(() => buildSignerClRequestBody({ ...tx, value: '1' } as unknown as VdrSignerTx), /native value must be 0/)
	assert.throws(() => buildSignerClRequestBody({ ...tx, data: SETTLE_SELECTOR + '00' }))
})

test('v3 batch shape: zero entries, 30 entries and unequal arrays are refused; 1 and 29 entries are accepted', () => {
	assert.throws(() => assertSettleBatchShape([], [], []), /got 0/)
	const thirty = Array.from({ length: 30 }, (_, i) => BigInt(i + 1))
	assert.throws(() => assertSettleBatchShape(thirty, thirty, thirty.map(() => HASH)), /got 30/)
	assert.throws(() => assertSettleBatchShape([1n], [1n, 2n], [HASH]), /equal length/)
	assert.doesNotThrow(() => assertSettleBatchShape([1n], [1n], [HASH]))
	const twentyNine = thirty.slice(0, 29)
	assert.doesNotThrow(() => assertSettleBatchShape(twentyNine, twentyNine, twentyNine.map(() => HASH)))
})

// Attempt seal, CL side. Counter-proofs for the six proofs and the seal reply. Not compiled or run in this seat.
const SEAL_INSTANCE = '123e4567-e89b-42d3-a456-426614174000'
function sealReply(id: string, result: Record<string, unknown>): string {
	return JSON.stringify({ jsonrpc: '2.0', id, result })
}
const HOLDING: ClSealWaitInput = {
	intentVerified: true,
	attemptsComplete: true,
	sentBeforeSwitch: false,
	priorProcessUnsealed: false,
	baseline: { instanceId: SEAL_INSTANCE, empty: false, maxNonceRowid: 7 },
	eventKeyUnresolvedElsewhere: false,
}

test('the six proofs all holding leave no wait reason', () => {
	assert.deepEqual(clSealWaitReasons(HOLDING), [])
})

test('each of the six proofs, removed alone, makes the key wait with its own reason', () => {
	const cases: [Partial<ClSealWaitInput>, string][] = [
		[{ intentVerified: false }, 'intent_unverified'],
		[{ attemptsComplete: false }, 'attempt_incomplete'],
		[{ sentBeforeSwitch: true }, 'sent_before_switch'],
		[{ priorProcessUnsealed: true }, 'prior_unsealed'],
		[{ baseline: null }, 'no_signer_baseline'],
		[{ eventKeyUnresolvedElsewhere: true }, 'cross_key_unresolved'],
	]
	for (const [change, reason] of cases) {
		assert.deepEqual(clSealWaitReasons({ ...HOLDING, ...change }), [reason], `removing ${reason} must wait with only that reason`)
	}
})

test('a seal reply is accepted only as a correlated result with exact fields', () => {
	const id = 'seal-1'
	assert.deepEqual(parseClAttemptSeal(sealReply(id, { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 8, crossKeyClear: true }), id),
		{ outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 8, crossKeyClear: true })
	assert.throws(() => parseClAttemptSeal(sealReply('other', { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 8, crossKeyClear: true }), id), /correlated/)
	assert.throws(() => parseClAttemptSeal(sealReply(id, { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 8, extra: 1 }), id), /fields/)
	assert.throws(() => parseClAttemptSeal(sealReply(id, { outcome: 'maybe', instanceId: SEAL_INSTANCE, maxNonceRowid: 8, crossKeyClear: true }), id), /outcome/)
	assert.throws(() => parseClAttemptSeal(sealReply(id, { outcome: 'sealed', instanceId: 'not-a-uuid', maxNonceRowid: 8, crossKeyClear: true }), id), /instance/)
	assert.throws(() => parseClAttemptSeal(sealReply(id, { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: -1, crossKeyClear: true }), id), /rowid/)
	assert.throws(() => parseClAttemptSeal(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32011 } }), id), /correlated/)
})

test('a seal from another instance, or a rowid that went backwards, does not agree with the baseline', () => {
	const baseline = baselineFromAnswer({ outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 7, crossKeyClear: true })
	assert.equal(sealAnswerAgrees(baseline, { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 8, crossKeyClear: true }), true)
	assert.equal(sealAnswerAgrees(baseline, { outcome: 'sealed', instanceId: '00000000-0000-4000-8000-000000000000', maxNonceRowid: 8, crossKeyClear: true }), false,
		'an instance change means wait')
	assert.equal(sealAnswerAgrees(baseline, { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 6, crossKeyClear: true }), false,
		'a rowid regression means wait')
	assert.equal(sealAnswerAgrees(baseline, { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: true }), false,
		'a non-empty baseline that now reads an empty table is a regression')
})

test('no baseline never agrees; an empty-table baseline is explicit and agrees with a later rowid', () => {
	const answer = { outcome: 'sealed' as const, instanceId: SEAL_INSTANCE, maxNonceRowid: 1, crossKeyClear: true }
	assert.equal(sealAnswerAgrees(null, answer), false, 'a missing baseline is not agreement')
	const empty = baselineFromAnswer({ outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: true })
	assert.equal(empty.empty, true, 'a null rowid is recorded as an empty table')
	assert.equal(sealAnswerAgrees(empty, answer), true, 'an empty table at baseline agrees with a later rowid')
	assert.equal(sealAnswerAgrees(empty, { outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: true }), true)
	const nonEmpty = baselineFromAnswer({ outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: 4, crossKeyClear: true })
	assert.equal(nonEmpty.empty, false)
})

test('a baseline with no row number, or whose empty flag contradicts its row number, is never agreement', () => {
	const answer = { outcome: 'sealed' as const, instanceId: SEAL_INSTANCE, maxNonceRowid: 2, crossKeyClear: true }
	const missingRow = { instanceId: SEAL_INSTANCE, empty: false, maxNonceRowid: undefined } as unknown as Parameters<typeof sealAnswerAgrees>[0]
	assert.equal(sealAnswerAgrees(missingRow, answer), false, 'an absent row number is not an empty table')
	assert.equal(sealAnswerAgrees({ instanceId: SEAL_INSTANCE, empty: true, maxNonceRowid: 5 }, answer), false,
		'empty set with a row number contradicts itself')
	assert.equal(sealAnswerAgrees({ instanceId: SEAL_INSTANCE, empty: false, maxNonceRowid: null }, answer), false,
		'not empty with no row number contradicts itself')
})

// ---- Settlement attempt log and gate (C3–C6). Each test runs in its own temporary directory. ----

const GATE_DATA = '0xdeadbeef'
// Derived from the calldata, as production derives it: vdr-settle:keccak256(data).
const GATE_KEY = intentKeyOf(GATE_DATA)
const GATE_GEN = '11111111-1111-4111-8111-111111111111'
const NONCE_A = 'a'.repeat(48)
const NONCE_B = 'b'.repeat(48)
const DIGEST = 'c'.repeat(64)

// The gate's one expected row, as the reporter derives it from clSourceRows.
const GATE_ROW_KEY = withdrawalEventKeyFor(7, 0).toLowerCase()

/** A signer proof of the gate's key: one row in the given state, no failure, no gas-limit refusal, unless overridden. */
function proofOf(over: Partial<ClPaymentProof> = {}, rowStatus: 'SIGNED' | 'PENDING' | 'HELD' = 'SIGNED'): ClPaymentProof {
	return { status: 'PENDING', settlementSelector: SETTLE_SELECTOR, rows: [{ eventKey: GATE_ROW_KEY, status: rowStatus }],
		failures: [], cancelledFailures: [], gasLimitRefusals: [], ...over }
}

/** A grant that is a send: asserts it is not an accepted grant, then returns its attempt number. */
function numberOf(grant: SettleGrant): number {
	if ('accepted' in grant) assert.fail('an accepted grant where a send was expected')
	return grant.attemptNo
}

function gatePayment(): ClJobPayment {
	return { keyArray: KEY_ARRAY, chainId: VDR_CHAIN_ID, to: VDR, data: GATE_DATA, value: '0', idempotencyKey: GATE_KEY,
		clSourceRows: [{ blockNumber: 7, withdrawalIndex: 0, beneficiary: VDR }] }
}

function gateDeps(file: string, over: Partial<SettleGateDeps> = {}): SettleGateDeps {
	let t = 1_000
	return {
		file, switchOn: true, run: 'run-a', payment: gatePayment(), now: () => t++,
		generation: async () => GATE_GEN,
		seal: async (): Promise<ClAttemptSealAnswer> => ({ outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: true }),
		eventKeys: [GATE_ROW_KEY],
		proof: async () => proofOf(),
		baselineProof: async () => unknownProof(),
		sleep: async () => {},
		...over,
	}
}

/** A signer proof of a key it does not hold: UNKNOWN, no row, no failure, no refusal. */
function unknownProof(): ClPaymentProof {
	return { status: 'UNKNOWN', settlementSelector: SETTLE_SELECTOR, rows: [], failures: [], cancelledFailures: [], gasLimitRefusals: [] }
}

function inDir<T>(body: (file: string, dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-settle-gate-'))
	return body(path.join(dir, 'state.settle-attempts.jsonl'), dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

async function holdOf(promise: Promise<unknown>): Promise<ClSettleHold> {
	try {
		await promise
	} catch (error) {
		if (error instanceof ClSettleHold) return error
		throw error
	}
	assert.fail('expected a settlement hold')
}

test('settle gate: the first send writes the key record before any send, mode 0600', () => inDir(async (file) => {
	const grant = await permitClSettlement(gateDeps(file))
	assert.deepEqual(grant, { attemptNo: 1, first: true })
	const read = readSettleRecords(file)
	assert.equal(read.ok, true)
	assert.equal(read.ok && read.records[0]?.t, 'key')
	assert.equal(statSync(file).mode & 0o777, 0o600)
}))

test('settle gate: no baseline means no first send; an accepted answer with no record advances only with the proof', () => inDir(async (file) => {
	const failed = await holdOf(permitClSettlement(gateDeps(file, { seal: async () => { throw new Error('timeout') } })))
	assert.deepEqual(failed.reasons, ['seal_failed'])
	assert.equal(failed.alert, true)
	assert.equal(existsSync(file), false, 'no record without a baseline')
	assert.deepEqual(await permitClSettlement(gateDeps(file, { seal: async () => ({ outcome: 'accepted', instanceId: SEAL_INSTANCE, maxNonceRowid: 3, crossKeyClear: true }) })), { accepted: true })
	assert.equal(existsSync(file), false, 'an accepted answer with no record writes nothing')
}))

test('settle gate: switch off with no record is the baseline send; with a record it holds', () => inDir(async (file) => {
	assert.deepEqual(await permitClSettlement(gateDeps(file, { switchOn: false })), { attemptNo: 1, first: true })
	assert.equal(existsSync(file), false, 'switch off writes nothing')
	await permitClSettlement(gateDeps(file))
	const held = await holdOf(permitClSettlement(gateDeps(file, { switchOn: false })))
	assert.deepEqual(held.reasons, ['switch_off'])
}))

test('settle gate: a crash after the key record and before any leave sends once more with the same baseline', () => inDir(async (file) => {
	await permitClSettlement(gateDeps(file))
	const grant = await permitClSettlement(gateDeps(file))
	assert.deepEqual(grant, { attemptNo: 1, first: false })
}))

test('settle gate: an unknown attempt is sealed first; the same key may be retried once; a second unknown stops', () => inDir(async (file) => {
	let seals = 0
	const sealed: ClAttemptSealAnswer = { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 9, crossKeyClear: true }
	const seal = async (params: ClSealParams): Promise<ClAttemptSealAnswer> => {
		seals++
		return params.attempts.length === 0 ? { outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: true } : sealed
	}
	await permitClSettlement(gateDeps(file, { seal }))
	const sendA = await permitClSettlement(gateDeps(file, { seal }))
	assert.equal(numberOf(sendA), 1)
	assert.equal(recordSettleAttemptAtLeave(file, GATE_KEY, 1, { nonce: NONCE_A, generation: GATE_GEN, digest: DIGEST, signedAt: 5 }, () => 0), true)
	const retry = await permitClSettlement(gateDeps(file, { seal }))
	assert.deepEqual(retry, { attemptNo: 2, first: false }, 'sealed, then one retry')
	assert.ok(seals >= 2, 'the seal ran before the retry')
	assert.equal(recordSettleAttemptAtLeave(file, GATE_KEY, 2, { nonce: NONCE_B, generation: GATE_GEN, digest: DIGEST, signedAt: 6 }, () => 0), true)
	const stopped = await holdOf(permitClSettlement(gateDeps(file, { seal })))
	assert.deepEqual(stopped.reasons, ['retry_exhausted'])
}))

const ACCEPTED_SEAL = async (): Promise<ClAttemptSealAnswer> => ({ outcome: 'accepted', instanceId: SEAL_INSTANCE, maxNonceRowid: 4, crossKeyClear: true })

/** Writes the key, one attempt, and its accepted result, as a process that was accepted before a restart left them. */
async function acceptedRecord(file: string): Promise<void> {
	await permitClSettlement(gateDeps(file))
	recordSettleAttemptAtLeave(file, GATE_KEY, 1, { nonce: NONCE_A, generation: GATE_GEN, digest: DIGEST, signedAt: 5 }, () => 0)
	recordSettleResult(file, GATE_KEY, NONCE_A, 'accepted', () => 0)
}

/**
 * A restart: the signer module is loaded again from disk, so every in-process cursor and switch is gone. Only the log file survives,
 * which is what a real process restart keeps.
 */
let restartSeq = 0
async function restartedSigner(): Promise<typeof import('./vdrPayoutSigner.js')> {
	// A query string makes Node load a second, independent module instance: its module state starts empty.
	const specifier = `./vdrPayoutSigner.js?restart=${++restartSeq}`
	return (await import(specifier)) as typeof import('./vdrPayoutSigner.js')
}

test('settle gate: an accepted answer advances with zero POST only when the proof confirms it; a restart reads the same and writes nothing', () => inDir(async (file) => {
	await acceptedRecord(file)
	const before = readFileSync(file, 'utf8')
	assert.deepEqual(await permitClSettlement(gateDeps(file, { seal: ACCEPTED_SEAL })), { accepted: true })
	const restarted = await restartedSigner()
	assert.deepEqual(await restarted.permitClSettlement(gateDeps(file, { seal: ACCEPTED_SEAL })), { accepted: true }, 'after a restart the same answer advances again')
	assert.equal(readFileSync(file, 'utf8'), before, 'nothing is written: no POST and no new attempt')
}))

test('settle gate: an accepted answer the proof does not confirm holds and alerts: all-gas refusal, last failure, missing row, unreadable proof', () => inDir(async (file) => {
	await acceptedRecord(file)
	const cases: Array<[string, () => Promise<ClPaymentProof>, string]> = [
		['all-gas refusal', async () => proofOf({ gasLimitRefusals: [{ code: -32003, reason: 'gas_limit_exceeded', eventKeys: [GATE_ROW_KEY] }] }), 'accept_unproven'],
		['last failure', async () => proofOf({ lastFailure: { reason: 'reverted', at: 1 } }), 'accept_unproven'],
		['missing row', async () => proofOf({ rows: [] }), 'accept_unproven'],
		['unreadable proof', async () => { throw new Error('socket') }, 'proof_unavailable'],
	]
	for (const [name, proof, code] of cases) {
		const held = await holdOf(permitClSettlement(gateDeps(file, { seal: ACCEPTED_SEAL, proof })))
		assert.deepEqual(held.reasons, [code], name)
		assert.equal(held.alert, true, name)
	}
}))

test('settle gate: a held child is suspended: it alerts and nothing is replayed', () => inDir(async (file) => {
	await acceptedRecord(file)
	const held = await holdOf(permitClSettlement(gateDeps(file, { seal: ACCEPTED_SEAL, proof: async () => proofOf({}, 'HELD') })))
	assert.deepEqual(held.reasons, ['children_suspended'])
	assert.equal(held.alert, true)
}))

test('settle gate: a refused attempt, then a signer accepted answer: the line advances only on the proof, and an all-gas refusal holds', () => inDir(async (file) => {
	await permitClSettlement(gateDeps(file))
	recordSettleAttemptAtLeave(file, GATE_KEY, 1, { nonce: NONCE_A, generation: GATE_GEN, digest: DIGEST, signedAt: 5 }, () => 0)
	recordSettleResult(file, GATE_KEY, NONCE_A, 'refused', () => 0)
	assert.deepEqual(await permitClSettlement(gateDeps(file, { seal: ACCEPTED_SEAL })), { accepted: true })
	const allGas = async () => proofOf({ gasLimitRefusals: [{ code: -32003, reason: 'gas_limit_exceeded', eventKeys: [GATE_ROW_KEY] }] })
	const held = await holdOf(permitClSettlement(gateDeps(file, { seal: ACCEPTED_SEAL, proof: allGas })))
	assert.deepEqual(held.reasons, ['accept_unproven'])
}))

test('settle gate: an accepted answer with no key record advances only on a proof; an unproven one is a hold and writes nothing', () => inDir(async (file) => {
	const held = await holdOf(permitClSettlement(gateDeps(file, { seal: ACCEPTED_SEAL, proof: async () => proofOf({ lastFailure: { reason: 'reverted', at: 1 } }, 'PENDING') })))
	assert.deepEqual(held.reasons, ['accept_unproven'])
	assert.equal(existsSync(file), false, 'an unproven acceptance writes nothing')
	assert.deepEqual(await permitClSettlement(gateDeps(file, { seal: ACCEPTED_SEAL })), { accepted: true })
	assert.equal(existsSync(file), false, 'a proven acceptance with no record writes nothing and posts nothing')
}))

test('settle gate: explicit refusals do not count toward the two-send cap', () => inDir(async (file) => {
	await permitClSettlement(gateDeps(file))
	recordSettleAttemptAtLeave(file, GATE_KEY, 1, { nonce: NONCE_A, generation: GATE_GEN, digest: DIGEST, signedAt: 5 }, () => 0)
	recordSettleResult(file, GATE_KEY, NONCE_A, 'refused', () => 0)
	assert.equal(numberOf(await permitClSettlement(gateDeps(file))), 2)
	recordSettleAttemptAtLeave(file, GATE_KEY, 2, { nonce: NONCE_B, generation: GATE_GEN, digest: DIGEST, signedAt: 6 }, () => 0)
	recordSettleResult(file, GATE_KEY, NONCE_B, 'refused', () => 0)
	assert.equal(numberOf(await permitClSettlement(gateDeps(file))), 3, 'two refusals do not use up the cap')
}))

test('settle gate: an explicit refusal may be sent again under the original rule', () => inDir(async (file) => {
	await permitClSettlement(gateDeps(file))
	recordSettleAttemptAtLeave(file, GATE_KEY, 1, { nonce: NONCE_A, generation: GATE_GEN, digest: DIGEST, signedAt: 5 }, () => 0)
	recordSettleResult(file, GATE_KEY, NONCE_A, 'refused', () => 0)
	assert.deepEqual(await permitClSettlement(gateDeps(file)), { attemptNo: 2, first: false })
}))

test('settle gate: an instance change or a rowid regression holds and alerts', () => inDir(async (file) => {
	await permitClSettlement(gateDeps(file))
	recordSettleAttemptAtLeave(file, GATE_KEY, 1, { nonce: NONCE_A, generation: GATE_GEN, digest: DIGEST, signedAt: 5 }, () => 0)
	recordSettleResult(file, GATE_KEY, NONCE_A, 'refused', () => 0)
	const other = '22222222-2222-4222-8222-222222222222'
	const changed = await holdOf(permitClSettlement(gateDeps(file, { seal: async () => ({ outcome: 'unknown', instanceId: other, maxNonceRowid: null, crossKeyClear: true }) })))
	assert.deepEqual(changed.reasons, ['instance_or_rowid'])
	assert.equal(changed.alert, true)
}))

test('settle gate: a generation change holds with the attempt unsealed', () => inDir(async (file) => {
	await permitClSettlement(gateDeps(file))
	recordSettleAttemptAtLeave(file, GATE_KEY, 1, { nonce: NONCE_A, generation: GATE_GEN, digest: DIGEST, signedAt: 5 }, () => 0)
	const held = await holdOf(permitClSettlement(gateDeps(file, { generation: async () => '33333333-3333-4333-8333-333333333333' })))
	assert.deepEqual(held.reasons, ['generation_changed'])
}))

test('settle gate: a broken tail, a bad line or a tampered record holds, and nothing is written', () => inDir(async (file) => {
	await permitClSettlement(gateDeps(file))
	writeFileSync(file, readFileSync(file, 'utf8') + '{"v":1', { mode: 0o600 })
	const tail = await holdOf(permitClSettlement(gateDeps(file)))
	assert.deepEqual(tail.reasons, ['log_broken_tail'])
	writeFileSync(file, readFileSync(file, 'utf8').replace('{"v":1', '') + '\n', { mode: 0o600 })
	const badLine = await holdOf(permitClSettlement(gateDeps(file)))
	assert.deepEqual(badLine.reasons, ['log_bad_line'])
	const original = readFileSync(file, 'utf8')
	writeFileSync(file, original.replace('"run":"run-a"', '"run":"run-z"'), { mode: 0o600 })
	const tampered = readSettleRecords(file)
	assert.equal(tampered.ok, false)
	assert.equal(tampered.ok === false && tampered.reason, 'bad_line')
	assert.equal(readFileSync(file, 'utf8'), original.replace('"run":"run-a"', '"run":"run-z"'), 'the gate wrote nothing')
}))

test('settle gate: a symlink is refused for both the append and the read', () => inDir(async (file, dir) => {
	const target = path.join(dir, 'elsewhere.jsonl')
	writeFileSync(target, '', { mode: 0o600 })
	symlinkSync(target, file)
	assert.throws(() => appendSettleRecord(file, { t: 'result', key: GATE_KEY, nonce: NONCE_A, result: 'unknown', at: 1 }))
	const read = readSettleRecords(file)
	assert.equal(read.ok, false)
	assert.equal(readFileSync(target, 'utf8'), '', 'the target is never written through the link')
}))

test('settle gate: 1,000 rounds of waiting on a held key grant nothing and write nothing', () => inDir(async (file) => {
	await permitClSettlement(gateDeps(file))
	recordSettleAttemptAtLeave(file, GATE_KEY, 1, { nonce: NONCE_A, generation: GATE_GEN, digest: DIGEST, signedAt: 5 }, () => 0)
	// Reachable cap state: attempt 1 was sealed (it counts), attempt 2 is open. Attempt 2 can only be written once attempt 1 is final.
	appendSettleRecord(file, { t: 'result', key: GATE_KEY, nonce: NONCE_A, result: 'sealed', at: 1 })
	recordSettleAttemptAtLeave(file, GATE_KEY, 2, { nonce: NONCE_B, generation: GATE_GEN, digest: DIGEST, signedAt: 6 }, () => 0)
	const before = readFileSync(file, 'utf8')
	let seals = 0
	const seal = async () => { seals++; return { outcome: 'unknown' as const, instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: true } }
	for (let round = 0; round < 1_000; round++) {
		const held = await holdOf(permitClSettlement(gateDeps(file, { seal })))
		assert.deepEqual(held.reasons, ['retry_exhausted'])
	}
	assert.equal(seals, 0, 'a stopped key never reaches the seal')
	assert.equal(readFileSync(file, 'utf8'), before, 'the log is unchanged after 1,000 rounds')
}))

test('settle gate: a leave that takes longer than one second, or cannot write, does not permit the POST', () => inDir(async (file) => {
	await permitClSettlement(gateDeps(file))
	let t = 0
	const slow = () => (t += 1_500)
	assert.equal(recordSettleAttemptAtLeave(file, GATE_KEY, 1, { nonce: NONCE_A, generation: GATE_GEN, digest: DIGEST, signedAt: 5 }, slow), false)
	assert.equal(recordSettleAttemptAtLeave(path.join(path.dirname(file), 'missing', 'x.jsonl'), GATE_KEY, 1, { nonce: NONCE_B, generation: GATE_GEN, digest: DIGEST, signedAt: 5 }, () => 0), false)
}))

test('settle gate: an explicit not-signed answer is a refusal, and the real probe proves from it without asking the seal', () => inDir(async (file) => {
	assert.equal(settleReplyResult(new Error('timeout')), 'unknown')
	await permitClSettlement(gateDeps(file))
	assert.deepEqual(await probeSealAndCertify(probeDeps(file, { seal: async () => { throw new Error('no attempt: no seal') } })),
		{ outcome: 'wait', reasons: ['no_attempt'] })
	recordSettleAttemptAtLeave(file, GATE_KEY, 1, { nonce: NONCE_A, generation: GATE_GEN, digest: DIGEST, signedAt: 5 }, () => 0)
	recordSettleResult(file, GATE_KEY, NONCE_A, 'refused', () => 0)
	let asked = 0
	const proven = await probeSealAndCertify(probeDeps(file, { seal: async (params) => {
		// The empty-attempt cross-key read is allowed: it writes nothing. A seal of an attempt is not.
		if (params.attempts.length > 0) { asked++; throw new Error('a final result needs no seal') }
		return { outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: true }
	} }))
	assert.equal(proven.outcome, 'proven')
	assert.equal(asked, 0, 'the seal is not asked for a final result')
	assert.deepEqual(await probeSealAndCertify(probeDeps(file, { switchOn: false })), { outcome: 'wait', reasons: ['switch_off'] })
}))

// ---- Probe seal and certificates (5+1). The probe never sends a payment: its only signer calls are the seal and the generation read. ----

const GATE_KEY_B = intentKeyOf('0xcafe')

function probeDeps(file: string, over: Partial<ProbeSealDeps> = {}): ProbeSealDeps {
	let clock = 10_000
	return {
		file, switchOn: true, run: 'run-a', payment: gatePayment(), now: () => clock++,
		generation: async () => GATE_GEN,
		// The empty-attempt baseline ask answers unknown with the scan clear (the signer contract); an open attempt answers sealed.
		seal: async (params: ClSealParams): Promise<ClAttemptSealAnswer> => params.attempts.length === 0
			? { outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: true }
			: { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 9, crossKeyClear: true },
		eventKeys: [GATE_ROW_KEY],
		proof: async () => proofOf(),
		baselineProof: async () => unknownProof(),
		rowsUnpaid: async () => true,
		sleep: async () => {},
		alert: () => {},
		...over,
	}
}

/** Writes the key record through the gate, then one attempt at leave. */
async function openAttempt(file: string, payment: ClJobPayment = gatePayment(), nonce = NONCE_A): Promise<void> {
	await permitClSettlement(gateDeps(file, { payment }))
	assert.equal(recordSettleAttemptAtLeave(file, payment.idempotencyKey, 1, { nonce, generation: GATE_GEN, digest: DIGEST, signedAt: 5 }, () => 0), true)
}

function isFixedCode(code: string): boolean {
	return /^[a-z_]+$/.test(code)
}

test('probe: an unknown seal is asked again, a sealed answer proves the resend and records the sealed attempt', () => inDir(async (file) => {
	await openAttempt(file)
	let seals = 0
	const alerts: string[] = []
	const outcome = await probeSealAndCertify(probeDeps(file, {
		seal: async (params) => {
			if (params.attempts.length === 0) return { outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: true }
			seals++
			assert.equal(params.attempts.length, 1, 'the probe asks about the open attempt only')
			return seals === 1
				? { outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: false }
				: { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 9, crossKeyClear: true }
		},
		alert: (code) => alerts.push(code),
	}))
	assert.equal(outcome.outcome, 'proven')
	assert.deepEqual(outcome.outcome === 'proven' ? outcome.evidence : null, {
		rowsUnpaidLineByLine: true, noInFlight: true, lateSuccessExcluded: true,
		priorResultKnown: true, historyContinuous: true, noSideEffectOrTrustedFailure: true,
	})
	assert.equal(seals, 2)
	assert.deepEqual(alerts, [])
	const read = readSettleRecords(file)
	assert.equal(read.ok && read.records[read.records.length - 1]?.t, 'result')
	assert.equal(read.ok && (read.records[read.records.length - 1] as { result?: string }).result, 'sealed')
}))

test('probe: a seal that throws stops at once with a fixed code and is not asked again', () => inDir(async (file) => {
	await openAttempt(file)
	let seals = 0
	const alerts: string[] = []
	const outcome = await probeSealAndCertify(probeDeps(file, {
		seal: async () => { seals++; throw new Error('signer reply /private/var/x not json') },
		alert: (code) => alerts.push(code),
	}))
	assert.deepEqual(outcome, { outcome: 'wait', reasons: ['seal_failed'] })
	assert.equal(seals, 1)
	assert.deepEqual(alerts, ['seal_failed'])
	assert.ok(alerts.every(isFixedCode), 'an alert is a fixed code only')
}))

test('probe: a lost seal reply after an unknown answer stops at once', () => inDir(async (file) => {
	await openAttempt(file)
	let seals = 0
	const outcome = await probeSealAndCertify(probeDeps(file, {
		seal: async () => {
			seals++
			if (seals === 1) return { outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: false }
			throw new Error('socket closed')
		},
	}))
	assert.deepEqual(outcome, { outcome: 'wait', reasons: ['seal_failed'] })
	assert.equal(seals, 2)
}))

test('probe: unknown with the scan not clear is asked again once per second for 45 seconds, then the probe waits with a fixed code', () => inDir(async (file) => {
	await openAttempt(file)
	assert.equal(PROBE_SEAL_WINDOW_MS, 45_000)
	let clock = 0
	let seals = 0
	const alerts: string[] = []
	const outcome = await probeSealAndCertify(probeDeps(file, {
		now: () => clock,
		sleep: async (ms) => { assert.equal(ms, 1_000); clock += ms },
		seal: async () => { seals++; return { outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: false } },
		alert: (code) => alerts.push(code),
	}))
	assert.deepEqual(outcome, { outcome: 'wait', reasons: ['cross_key_unclear'] })
	assert.equal(seals, 46, 'one ask at 0 s and one per second through 45 s')
	assert.deepEqual(alerts, ['cross_key_unclear'])
}))

test('probe: unknown with the scan clear for an open attempt is a wait with a fixed code, not a re-ask', () => inDir(async (file) => {
	await openAttempt(file)
	let seals = 0
	const alerts: string[] = []
	const outcome = await probeSealAndCertify(probeDeps(file, {
		seal: async () => { seals++; return { outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: true } },
		alert: (code) => alerts.push(code),
	}))
	assert.deepEqual(outcome, { outcome: 'wait', reasons: ['seal_unknown'] })
	assert.equal(seals, 1)
	assert.deepEqual(alerts, ['seal_unknown'])
}))

test('probe: a stop request during the re-asking ends it at once; the seal is not asked again', () => inDir(async (file) => {
	await openAttempt(file)
	let seals = 0
	let stop = false
	const outcome = await probeSealAndCertify(probeDeps(file, {
		seal: async () => { seals++; stop = true; return { outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: false } },
		stopped: () => stop,
	}))
	assert.deepEqual(outcome, { outcome: 'wait', reasons: ['probe_aborted'] })
	assert.equal(seals, 1)
}))

test('probe: switch off waits and asks nothing; no record means no_record and nothing is asked', () => inDir(async (file) => {
	let seals = 0
	const counting = async (): Promise<ClAttemptSealAnswer> => { seals++; return { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 9, crossKeyClear: true } }
	assert.deepEqual(await probeSealAndCertify(probeDeps(file, { switchOn: false, seal: counting })), { outcome: 'wait', reasons: ['switch_off'] })
	assert.equal(seals, 0)
	await openAttempt(file, { ...gatePayment(), idempotencyKey: GATE_KEY_B, data: '0xcafe' }, NONCE_B)
	assert.deepEqual(await probeSealAndCertify(probeDeps(file, { seal: counting })), { outcome: 'no_record' })
	assert.equal(seals, 0)
}))

test('probe: an intent mismatch is an alert before any seal is asked', () => inDir(async (file) => {
	await openAttempt(file)
	let seals = 0
	const alerts: string[] = []
	const outcome = await probeSealAndCertify(probeDeps(file, {
		payment: { ...gatePayment(), data: '0xbeef' },
		seal: async () => { seals++; return { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 9, crossKeyClear: true } },
		alert: (code) => alerts.push(code),
	}))
	assert.deepEqual(outcome, { outcome: 'wait', reasons: ['intent_mismatch'] })
	assert.equal(seals, 0)
	assert.deepEqual(alerts, ['intent_mismatch'])
}))

test('probe: another key still unresolved on the same event row keeps this key waiting', () => inDir(async (file) => {
	await openAttempt(file)
	// Key B is written directly, attempt included: a leave of B is itself held while A is unresolved on the same row (see verifyLeave),
	// so B's attempt cannot be written through the leave here. What this test checks is the probe's hold on A.
	const paymentB = { ...gatePayment(), idempotencyKey: GATE_KEY_B, data: '0xcafe' }
	appendSettleRecord(file, { t: 'key', key: GATE_KEY_B, payment: paymentB, baseline: baselineFromAnswer({ outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: true }), switchOn: true, run: 'run-a', at: 1 })
	appendSettleRecord(file, { t: 'attempt', key: GATE_KEY_B, n: 1, run: CL_PROCESS_RUN, nonce: NONCE_B, generation: GATE_GEN, signedAt: 6, digest: DIGEST, at: 1 })
	const outcome = await probeSealAndCertify(probeDeps(file))
	assert.equal(outcome.outcome, 'wait')
	assert.ok(outcome.outcome === 'wait' && outcome.reasons.includes('cross_key_unresolved'), 'the other key holds the event row')
}))

test('probe: a result write that fails keeps the attempt open with a fixed alert; the next probe seals it again', () => inDir(async (file) => {
	await openAttempt(file)
	let seals = 0
	const alerts: string[] = []
	const outcome = await probeSealAndCertify(probeDeps(file, {
		seal: async () => {
			seals++
			if (seals === 1) chmodSync(file, 0o400)
			return { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 9, crossKeyClear: true }
		},
		alert: (code) => alerts.push(code),
	}))
	assert.deepEqual(outcome, { outcome: 'wait', reasons: ['result_write_failed'] })
	assert.deepEqual(alerts, ['result_write_failed'])
	chmodSync(file, 0o600)
	const again = await probeSealAndCertify(probeDeps(file))
	assert.equal(again.outcome, 'proven')
	assert.equal(seals, 1, 'the second probe uses the default seal, not the failing one')
}))

test('recordSettleResultSafe reports a write failure as false and never throws', () => inDir(async (file) => {
	await openAttempt(file)
	chmodSync(file, 0o400)
	assert.equal(recordSettleResultSafe(file, GATE_KEY, NONCE_A, 'refused', () => 0), false)
	chmodSync(file, 0o600)
	assert.equal(recordSettleResultSafe(file, GATE_KEY, NONCE_A, 'refused', () => 0), true)
}))

test('probe: a replaced log file is a sticky wait; the probe does not rebuild or ask the signer', () => inDir(async (file) => {
	await openAttempt(file)
	assert.equal((await probeSealAndCertify(probeDeps(file))).outcome, 'proven')
	copyFileSync(file, `${file}.copy`)
	renameSync(`${file}.copy`, file)
	let seals = 0
	const alerts: string[] = []
	const seal = async (): Promise<ClAttemptSealAnswer> => { seals++; return { outcome: 'sealed', instanceId: SEAL_INSTANCE, maxNonceRowid: 9, crossKeyClear: true } }
	assert.deepEqual(await probeSealAndCertify(probeDeps(file, { seal, alert: (c) => alerts.push(c) })), { outcome: 'wait', reasons: ['log_replaced'] })
	assert.deepEqual(await probeSealAndCertify(probeDeps(file, { seal, alert: (c) => alerts.push(c) })), { outcome: 'wait', reasons: ['log_replaced'] })
	assert.equal(seals, 0)
	assert.deepEqual(alerts, ['log_replaced', 'log_replaced'])
}))

test('probe: an accepted seal needs the proof; without it the probe waits with the fixed code and writes no result', () => inDir(async (file) => {
	await openAttempt(file)
	const alerts: string[] = []
	const outcome = await probeSealAndCertify(probeDeps(file, {
		seal: async () => ({ outcome: 'accepted', instanceId: SEAL_INSTANCE, maxNonceRowid: 9, crossKeyClear: true }),
		proof: async () => proofOf({ lastFailure: { reason: 'reverted', at: 1 } }),
		alert: (code) => alerts.push(code),
	}))
	assert.deepEqual(outcome, { outcome: 'wait', reasons: ['accept_unproven'] })
	assert.deepEqual(alerts, ['accept_unproven'])
	const read = readSettleRecords(file)
	assert.equal(read.ok && read.records[read.records.length - 1]?.t, 'attempt', 'no result is written')
}))

test('probe: a proven acceptance writes the accepted result and stops the key with already_accepted', () => inDir(async (file) => {
	await openAttempt(file)
	const outcome = await probeSealAndCertify(probeDeps(file, {
		seal: async () => ({ outcome: 'accepted', instanceId: SEAL_INSTANCE, maxNonceRowid: 9, crossKeyClear: true }),
	}))
	assert.deepEqual(outcome, { outcome: 'wait', reasons: ['already_accepted'] })
	const read = readSettleRecords(file)
	const last = read.ok ? read.records[read.records.length - 1] as { t: string; result?: string } : undefined
	assert.equal(last?.t, 'result')
	assert.equal(last?.result, 'accepted')
}))

test('probe: without the signer per-row read the unpaid-row fact is not proven', () => inDir(async (file) => {
	await openAttempt(file)
	const outcome = await probeSealAndCertify(probeDeps(file, { rowsUnpaid: undefined }))
	assert.equal(outcome.outcome, 'proven')
	assert.equal(outcome.outcome === 'proven' && outcome.evidence.rowsUnpaidLineByLine, false)
}))


// ---- 14:44 order: startup window, cross-key clear, accepted-by-proof rules, seal field strictness, CLI switch combinations. ----

/** Runs fn with a switch that started at clock time 0, then puts the real monotonic clock back. */
async function withSwitchClock(fn: (clock: { t: number }) => Promise<void>): Promise<void> {
	const clock = { t: 0 }
	setClAttemptSealClock(() => clock.t)
	setClAttemptSealEnabled(true)
	try {
		await fn(clock)
	} finally {
		setClAttemptSealEnabled(false)
		setClAttemptSealClock(() => performance.now())
	}
}

test('startup window: for 60 monotonic seconds from the switch nothing is authorized, posted or written; then the gate opens', () => inDir(async (file) => {
	await withSwitchClock(async (clock) => {
		let sealed = 0
		const seal = async (): Promise<ClAttemptSealAnswer> => { sealed++; return { outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: true } }
		clock.t = 59_999
		assert.equal(clAttemptSealWindowOpen(), true)
		assert.deepEqual((await holdOf(permitClSettlement(gateDeps(file, { seal })))).reasons, ['startup_window'])
		assert.equal(sealed, 0, 'no seal inside the window')
		assert.equal(existsSync(file), false, 'no key record inside the window')
		assert.equal(recordSettleAttemptAtLeave(file, GATE_KEY, 1, { nonce: NONCE_A, generation: GATE_GEN, digest: DIGEST, signedAt: 5 }, () => 0), false)
		assert.equal(existsSync(file), false, 'no attempt written inside the window')
		clock.t = 60_000
		assert.equal(clAttemptSealWindowOpen(), false)
		assert.equal(numberOf(await permitClSettlement(gateDeps(file, { seal }))), 1)
	})
}))

test('startup window: the probe waits and asks the seal for nothing', () => inDir(async (file) => {
	await withSwitchClock(async () => {
		let asked = 0
		const outcome = await probeSealAndCertify(probeDeps(file, { seal: async () => { asked++; throw new Error('no ask inside the window') } }))
		assert.deepEqual(outcome, { outcome: 'wait', reasons: ['startup_window'] })
		assert.equal(asked, 0)
	})
}))

test('switch revocation: switching off ends the window at once and the gate sends the baseline; switching on again opens a new 60 s window', () => inDir(async (file) => {
	await withSwitchClock(async (clock) => {
		let sealed = 0
		const seal = async (): Promise<ClAttemptSealAnswer> => { sealed++; return { outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: true } }
		clock.t = 10_000
		setClAttemptSealEnabled(false)
		assert.equal(clAttemptSealWindowOpen(), false, 'revoked switch closes the window')
		assert.deepEqual(await permitClSettlement(gateDeps(file, { switchOn: false, seal })), { attemptNo: 1, first: true })
		assert.equal(sealed, 0, 'switch off asks the seal for nothing')
		assert.equal(existsSync(file), false, 'switch off writes nothing')
		clock.t = 20_000
		setClAttemptSealEnabled(true)
		assert.equal(clAttemptSealWindowOpen(), true, 'a new switch-on starts a new window')
		clock.t = 79_999
		assert.deepEqual((await holdOf(permitClSettlement(gateDeps(file, { seal })))).reasons, ['startup_window'])
		clock.t = 80_000
		assert.equal(clAttemptSealWindowOpen(), false)
		assert.equal(numberOf(await permitClSettlement(gateDeps(file, { seal }))), 1)
		assert.equal(sealed, 1, 'only the window-closed gate asks the seal')
	})
}))

test('cross-key: a first send needs the signer clear in the same answer; an unclear answer is a hold and writes nothing', () => inDir(async (file) => {
	const unclear = await holdOf(permitClSettlement(gateDeps(file, { seal: async () => ({ outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: false }) })))
	assert.deepEqual(unclear.reasons, ['cross_key_unclear'])
	assert.equal(existsSync(file), false, 'no key record without the clear answer')
}))

test('cross-key: a resend proof waits, and alerts, while the signer scan stays unclear; it asks no attempt seal', () => inDir(async (file) => {
	await permitClSettlement(gateDeps(file))
	recordSettleAttemptAtLeave(file, GATE_KEY, 1, { nonce: NONCE_A, generation: GATE_GEN, digest: DIGEST, signedAt: 5 }, () => 0)
	recordSettleResult(file, GATE_KEY, NONCE_A, 'refused', () => 0)
	const alerts: string[] = []
	let t = 0
	const outcome = await probeSealAndCertify(probeDeps(file, {
		now: () => (t += 20_000),
		seal: async (params) => {
			if (params.attempts.length > 0) throw new Error('no attempt seal for a refused attempt')
			return { outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: false }
		},
		alert: (code) => alerts.push(code),
	}))
	assert.deepEqual(outcome, { outcome: 'wait', reasons: ['cross_key_unclear'] })
	assert.deepEqual(alerts, ['cross_key_unclear'])
}))

test('acceptedByProof: PENDING, SIGNED, PAID and SKIPPED rows are accepted; only PAID counts as paid; failure hashes, an unfinished parent HELD, a last failure, a refusal, a held row or a missing row never advance', () => {
	const row = (status: ClPaymentProof['rows'][number]['status']): ClPaymentProof['rows'] => [{ eventKey: GATE_ROW_KEY, status }]
	const withHistory = { failures: ['0x' + '11'.repeat(32)], cancelledFailures: ['0x' + '22'.repeat(32)] }
	const verdict = (proof: ClPaymentProof): string => acceptedByProof(proof, [GATE_ROW_KEY]).verdict
	assert.deepEqual(acceptedByProof(proofOf({ rows: row('PAID') }), [GATE_ROW_KEY]), { verdict: 'accepted', paid: 1, skipped: 0 }, 'paid row')
	assert.equal(verdict(proofOf({ ...withHistory, rows: row('PAID') })), 'unproven', 'a finished batch whose parent is PENDING with history waits')
	assert.equal(verdict(proofOf({ ...withHistory, status: 'SETTLED', rows: row('PAID') })), 'accepted', 'a finished batch with parent SETTLED advances whatever its history')
	assert.equal(verdict(proofOf({ ...withHistory, status: 'HELD', rows: row('PAID') })), 'accepted', 'a finished batch with parent HELD advances whatever its history')
	assert.deepEqual(acceptedByProof(proofOf({ status: 'HELD', rows: row('PAID') }), [GATE_ROW_KEY]), { verdict: 'accepted', paid: 1, skipped: 0 }, 'finished, parent HELD: advances')
	assert.equal(verdict(proofOf({ status: 'HELD', rows: row('SIGNED') })), 'suspended', 'unfinished parent HELD waits')
	const ROW_2 = withdrawalEventKeyFor(7, 1).toLowerCase()
	const twoRows: ClPaymentProof['rows'] = [{ eventKey: GATE_ROW_KEY, status: 'PAID' }, { eventKey: ROW_2, status: 'SKIPPED' }]
	assert.deepEqual(acceptedByProof(proofOf({ status: 'HELD', rows: twoRows }), [GATE_ROW_KEY, ROW_2]), { verdict: 'accepted', paid: 1, skipped: 1 }, 'PAID+SKIPPED, parent HELD: advances; SKIPPED is not paid')
	assert.deepEqual(acceptedByProof(proofOf({ status: 'HELD', rows: row('SKIPPED') }), [GATE_ROW_KEY]), { verdict: 'accepted', paid: 0, skipped: 1 }, 'all SKIPPED, parent HELD: advances; nothing is paid')
	assert.equal(verdict(proofOf({ rows: row('PAID'), lastFailure: { reason: 'x', at: 1 } })), 'unproven', 'last failure')
	assert.equal(verdict(proofOf({ rows: row('PAID'), gasLimitRefusals: [{} as never] })), 'unproven', 'all-gas refusal')
	assert.equal(verdict(proofOf({ ...withHistory, rows: row('SIGNED') })), 'unproven', 'signed row with a historical hash')
	assert.equal(verdict(proofOf({ ...withHistory, rows: row('PENDING') })), 'unproven', 'pending with a historical hash still waits')
	assert.equal(verdict(proofOf({ rows: row('SIGNED') })), 'accepted', 'signed row, clean history')
	assert.deepEqual(acceptedByProof(proofOf({ rows: row('PENDING') }), [GATE_ROW_KEY]), { verdict: 'accepted', paid: 0, skipped: 0 }, 'pending is accepted by the signer, never counted as paid')
	assert.deepEqual(acceptedByProof(proofOf({ rows: row('SKIPPED') }), [GATE_ROW_KEY]), { verdict: 'accepted', paid: 0, skipped: 1 }, 'skipped is accepted, with one skipped row to alert')
	assert.equal(verdict(proofOf({ ...withHistory, rows: row('SKIPPED') })), 'unproven', 'a finished skipped batch whose parent is PENDING with history waits')
	assert.equal(verdict(proofOf({ ...withHistory, status: 'SETTLED', rows: row('SKIPPED') })), 'accepted', 'a finished skipped batch with parent SETTLED advances whatever its history')
	assert.equal(verdict(proofOf({ rows: row('HELD') })), 'suspended', 'held row suspends')
	assert.equal(verdict(proofOf({ rows: row('UNKNOWN') })), 'suspended', 'unknown row suspends')
	assert.equal(verdict(proofOf({ rows: [] })), 'unproven', 'missing row')
	assert.equal(verdict(proofOf({ rows: row('PAID'), status: 'UNKNOWN_UNTRUSTED' })), 'unproven', 'an untrusted parent state waits')
})

test('settle gate: a PENDING row is accepted with zero POST when the seal answers accepted and the proof is complete', () => inDir(async (file) => {
	await acceptedRecord(file)
	const before = readFileSync(file, 'utf8')
	assert.deepEqual(await permitClSettlement(gateDeps(file, { seal: ACCEPTED_SEAL, proof: async () => proofOf({}, 'PENDING') })), { accepted: true })
	assert.equal(readFileSync(file, 'utf8'), before, 'nothing is written')
}))

test('settle gate: a SKIPPED row is accepted with zero POST and a fixed alert; a skipped row with a failure hash holds', () => inDir(async (file) => {
	await acceptedRecord(file)
	const before = readFileSync(file, 'utf8')
	const alerts: string[] = []
	const skipped = { rows: [{ eventKey: GATE_ROW_KEY, status: 'SKIPPED' as const }] }
	assert.deepEqual(await permitClSettlement(gateDeps(file, { seal: ACCEPTED_SEAL, proof: async () => proofOf(skipped), alert: (c) => alerts.push(c) })), { accepted: true })
	assert.deepEqual(alerts, ['skipped_row_accepted'])
	assert.equal(readFileSync(file, 'utf8'), before, 'nothing is written')
	// A finished skipped batch advances whatever its history, when the parent is SETTLED or HELD. A PENDING parent with history still waits.
	const alertsH: string[] = []
	assert.deepEqual(await permitClSettlement(gateDeps(file, { seal: ACCEPTED_SEAL, proof: async () => proofOf({ ...skipped, failures: ['0x' + '33'.repeat(32)], status: 'SETTLED' }), alert: (c) => alertsH.push(c) })), { accepted: true })
	assert.deepEqual(alertsH, ['skipped_row_accepted'])
	const held = await holdOf(permitClSettlement(gateDeps(file, { seal: ACCEPTED_SEAL, proof: async () => proofOf({ ...skipped, failures: ['0x' + '33'.repeat(32)] }) })))
	assert.deepEqual(held.reasons, ['accept_unproven'])
	assert.equal(readFileSync(file, 'utf8'), before, 'nothing is written by either answer')
}))

test('settle gate: two keys on one event row: when the other key takes the row during the wait, this key holds at leave and writes no attempt', () => inDir(async (file) => {
	await permitClSettlement(gateDeps(file))
	const paymentB = { ...gatePayment(), idempotencyKey: GATE_KEY_B, data: '0xcafe' }
	appendSettleRecord(file, { t: 'key', key: GATE_KEY_B, payment: paymentB, baseline: baselineFromAnswer({ outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: true }), switchOn: true, run: 'run-a', at: 1 })
	assert.equal(recordSettleAttemptAtLeave(file, GATE_KEY_B, 1, { nonce: NONCE_B, generation: GATE_GEN, digest: DIGEST, signedAt: 6 }, () => 0), true)
	const before = readFileSync(file, 'utf8')
	assert.equal(recordSettleAttemptAtLeave(file, GATE_KEY, 1, { nonce: NONCE_A, generation: GATE_GEN, digest: DIGEST, signedAt: 5 }, () => 0), false, 'key A holds at leave')
	assert.equal(readFileSync(file, 'utf8'), before, 'key A writes no attempt while key B is unresolved on the same row')
}))

test('settle gate: an unfinished parent HELD holds the accepted line as a suspended child, and nothing is replayed', () => inDir(async (file) => {
	await acceptedRecord(file)
	const held = await holdOf(permitClSettlement(gateDeps(file, { seal: ACCEPTED_SEAL, proof: async () => proofOf({ status: 'HELD' }, 'PENDING') })))
	assert.deepEqual(held.reasons, ['children_suspended'])
	assert.equal(held.alert, true)
}))

test('settle gate: a first send with a baseline that is not a trusted empty UNKNOWN holds and writes no key record', () => inDir(async (file) => {
	const held = await holdOf(permitClSettlement(gateDeps(file, { baselineProof: async () => proofOf({ failures: ['0x' + '44'.repeat(32)] }) })))
	assert.deepEqual(held.reasons, ['baseline_untrusted'])
	assert.equal(existsSync(file), false, 'no key record')
}))

test('settle gate: a first send re-asks once a second while the scan is unclear, sends when it clears, and asks nothing more', () => inDir(async (file) => {
	let asks = 0
	let t = 0
	const seal = async (): Promise<ClAttemptSealAnswer> => {
		asks++
		return { outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: asks >= 4 }
	}
	assert.equal(numberOf(await permitClSettlement(gateDeps(file, { seal, now: () => (t += 1_000) }))), 1)
	assert.equal(asks, 4, 'three unclear asks, then the clear one')
}))

test('settle gate: a scan that never clears is asked once a second for 45 seconds at most, then holds with an alert; no record, no POST', () => inDir(async (file) => {
	let asks = 0
	let sleeps = 0
	let t = 0
	const alerts: string[] = []
	const seal = async (): Promise<ClAttemptSealAnswer> => {
		asks++
		return { outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: false }
	}
	const held = await holdOf(permitClSettlement(gateDeps(file, {
		seal, now: () => (t += 1_000), sleep: async (ms) => { assert.equal(ms, 1_000); sleeps++ }, alert: (c) => alerts.push(c),
	})))
	assert.deepEqual(held.reasons, ['cross_key_unclear'])
	assert.equal(held.alert, true)
	assert.equal(asks, 45, 'one ask at 0 s, then one per second up to the 45 s window')
	assert.equal(sleeps, 44)
	assert.equal(existsSync(file), false, 'no key record, no POST')
}))

test('settle gate: a stop request during the re-asking holds the first send at once; no key record and no POST', () => inDir(async (file) => {
	let asks = 0
	let stop = false
	const seal = async (): Promise<ClAttemptSealAnswer> => {
		asks++
		stop = true
		return { outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: false }
	}
	const held = await holdOf(permitClSettlement(gateDeps(file, { seal, stopped: () => stop })))
	assert.deepEqual(held.reasons, ['probe_aborted'])
	assert.equal(asks, 1, 'no ask after the stop request')
	assert.equal(existsSync(file), false)
}))

test('settle gate: a ten-key queue runs one key at a time; each key gets its own first send, one key record and one attempt, with no cross-key hold', () => inDir(async (file) => {
	const grants: SettleGrant[] = []
	for (let i = 0; i < 10; i++) {
		const data = '0x' + (i + 1).toString(16).padStart(64, '0')
		const payment = { ...gatePayment(), data, idempotencyKey: intentKeyOf(data), clSourceRows: [{ blockNumber: 200 + i, withdrawalIndex: 0, beneficiary: VDR }] }
		const grant = await permitClSettlement(gateDeps(file, { payment, eventKeys: [withdrawalEventKeyFor(200 + i, 0).toLowerCase()] }))
		assert.ok(!('accepted' in grant))
		assert.equal(recordSettleAttemptAtLeave(file, payment.idempotencyKey, 1, { nonce: String(i).padStart(48, 'e'), generation: GATE_GEN, digest: DIGEST, signedAt: 5 }, () => 0), true)
		grants.push(grant)
	}
	assert.equal(grants.length, 10)
	assert.ok(grants.every((g) => 'attemptNo' in g && g.attemptNo === 1 && g.first === true))
	const read = readSettleRecords(file)
	assert.equal(read.ok, true)
	if (!read.ok) return
	assert.equal(read.records.filter((r) => r.t === 'key').length, 10)
	assert.equal(read.records.filter((r) => r.t === 'attempt').length, 10)
}))

test('settle gate: after a restart the switch-on window is closed, so a recorded key is read from disk and gated as before', () => inDir(async (file) => {
	await permitClSettlement(gateDeps(file))
	const restarted = await restartedSigner()
	assert.equal(restarted.clAttemptSealWindowOpen(), false, 'a fresh process has no switch time')
	assert.equal(numberOf(await restarted.permitClSettlement(gateDeps(file))), 1)
}))

test('seal reply: crossKeyClear must be a boolean; a missing field is a field error', () => {
	const id = 'seal-2'
	assert.throws(() => parseClAttemptSeal(sealReply(id, { outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null }), id), /fields/)
	assert.throws(() => parseClAttemptSeal(sealReply(id, { outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: 'yes' }), id), /cross-key/)
	assert.equal(parseClAttemptSeal(sealReply(id, { outcome: 'unknown', instanceId: SEAL_INSTANCE, maxNonceRowid: null, crossKeyClear: false }), id).crossKeyClear, false)
})

test('legacy line (static source check, not a behaviour test): postAutonomousPayment refuses before any send while the switch is on, and keeps its one send site', () => {
	const src = readFileSync(path.resolve(process.cwd(), 'src/endpoint/validatorClRewardPayoutReporter.ts'), 'utf8')
	const start = src.indexOf('async function postAutonomousPayment(')
	assert.ok(start >= 0, 'function found')
	const fn = src.slice(start, src.indexOf('\n}\n', start))
	const guard = fn.indexOf('if (clAttemptSealEnabled()) throw new SignerStandbyRefused()')
	const send = fn.indexOf('sendClJobPayment(')
	assert.ok(guard > 0, 'switch-on refusal present')
	assert.ok(send > guard, 'the refusal precedes the only send')
	assert.equal(fn.split('sendClJobPayment(').length - 1, 1, 'one send site in the legacy path')
	assert.ok(fn.indexOf('realTransportAllowed()') < guard, 'the transport check stays first, unchanged')
})

test('startup switch: --cl-attempt-seal accepts only on or =on; bad, repeated or valueless forms exit 2 before anything starts', (t) => {
	const dir = process.env.CL_PACKAGING_DIR
	if (!dir) { t.skip('CL_PACKAGING_DIR not set: the entry lives in the repo packaging folder, outside this build tree'); return }
	const entry = pathJoin(dir, 'resident-entry.mjs')
	const run = (args: string[]) => spawnSync(process.execPath, [entry, ...args], {
		encoding: 'utf8', env: { ...process.env, CONET_VALIDATOR_DEPOSIT_RPC_URL: 'http://127.0.0.1:9' },
	})
	const refused = (args: string[], message: RegExp) => {
		const r = run(args)
		assert.equal(r.status, 2, args.join(' '))
		assert.match(r.stderr, message, args.join(' '))
	}
	refused(['--cl-attempt-seal', 'maybe'], /accepts only 'on'/)
	refused(['--cl-attempt-seal=off'], /accepts only 'on'/)
	refused(['--cl-attempt-seal'], /needs a value/)
	refused(['--cl-attempt-seal', 'on', '--cl-attempt-seal', 'on'], /more than once/)
	refused(['--cl-attempt-seal=on', '--cl-attempt-seal', 'on'], /more than once/)
	// Valid forms and the absent form pass the parse and stop at the preload check, with no attempt-switch message.
	for (const args of [[], ['--cl-attempt-seal', 'on'], ['--cl-attempt-seal=on']]) {
		const r = run(args)
		assert.equal(r.status, 2)
		assert.match(r.stderr, /noWebSocket preload missing/, args.join(' '))
		assert.doesNotMatch(r.stderr, /cl-attempt-seal/, args.join(' '))
	}
})

/** A stub reporter: it records the options it was started with, and prints them. No signer, no RPC, no network. */
const STUB_REPORTER = [
	"exports.startValidatorClRewardPayoutReporter = (opts) => { console.log('STUB_START ' + JSON.stringify(opts === undefined ? null : opts)); };",
	"exports.stopValidatorClRewardPayoutReporter = async () => { console.log('STUB_STOP'); };",
].join('\n')

test('startup switch, stub reporter: default and both on forms reach the reporter as specified, the log line matches, and refusals start nothing', (t) => {
	const packaging = process.env.CL_PACKAGING_DIR
	if (!packaging) { t.skip('CL_PACKAGING_DIR not set: the stub copies the entry from the repo packaging folder'); return }
	const work = mkdtempSync(path.join(tmpdir(), 'cl-entry-stub-'))
	try {
		// A copy of the real entry in a stub tree: its dist reporter and its preload are stubs, so only the argument handling is under test.
		copyFileSync(path.join(packaging, 'resident-entry.mjs'), path.join(work, 'resident-entry.mjs'))
		mkdirSync(path.join(work, 'dist', 'endpoint'), { recursive: true })
		mkdirSync(path.join(work, 'signer', 'dist', 'src'), { recursive: true })
		writeFileSync(path.join(work, 'dist', 'endpoint', 'validatorClRewardPayoutReporter.js'), STUB_REPORTER)
		writeFileSync(path.join(work, 'signer', 'dist', 'src', 'noWebSocket.js'), 'globalThis.__conetWebSocketBan = true\n')
		const run = (args: string[]) => spawnSync(process.execPath, ['-r', path.join(work, 'signer', 'dist', 'src', 'noWebSocket.js'), path.join(work, 'resident-entry.mjs'), ...args], {
			encoding: 'utf8', timeout: 20_000,
			env: { ...process.env, CONET_VALIDATOR_DEPOSIT_RPC_URL: 'http://127.0.0.1:9', RESIDENT_RUN_MS: '50' },
		})
		const startedWith = (stdout: string): Record<string, unknown> | null => {
			const line = stdout.split('\n').find((l) => l.startsWith('STUB_START '))
			return line === undefined ? null : JSON.parse(line.slice('STUB_START '.length)) as Record<string, unknown> | null
		}
		const accepted: { args: string[]; state: 'on' | 'off' }[] = [
			{ args: [], state: 'off' },
			{ args: ['--cl-attempt-seal', 'on'], state: 'on' },
			{ args: ['--cl-attempt-seal=on'], state: 'on' },
		]
		for (const { args, state } of accepted) {
			const r = run(args)
			assert.equal(r.status, 0, `${args.join(' ') || '(default)'} exits 0`)
			assert.ok(r.stdout.includes(`[resident-entry] CL_ATTEMPT_SEAL ${state}\n`), `${args.join(' ') || '(default)'} logs ${state}`)
			const opts = startedWith(r.stdout)
			assert.ok(opts !== null, 'the reporter is started once')
			assert.equal(r.stdout.split('\n').filter((l) => l.startsWith('STUB_START ')).length, 1, 'started once')
			if (state === 'off') assert.equal('clAttemptSeal' in opts, false, 'switch off: the field is not passed')
			else assert.equal(opts.clAttemptSeal, true, 'switch on: the field is passed as true')
		}
		for (const args of [['--cl-attempt-seal', 'maybe'], ['--cl-attempt-seal=off'], ['--cl-attempt-seal'], ['--cl-attempt-seal', 'on', '--cl-attempt-seal', 'on'], ['--cl-attempt-seal=on', '--cl-attempt-seal', 'on']]) {
			const r = run(args)
			assert.equal(r.status, 2, `${args.join(' ')} exits 2`)
			assert.equal(startedWith(r.stdout), null, `${args.join(' ')} starts nothing`)
		}
	} finally {
		rmSync(work, { recursive: true, force: true })
	}
})
