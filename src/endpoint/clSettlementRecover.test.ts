import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
	activeIntentEventKeys,
	applySettlementGasShrink,
	GAS_SHRINK_CAP_WEI,
	settlementRecoveryPlan,
	shrinkGasRefusedGroup,
	sliceGasRefusedGroup,
	type GasShrinkRow,
	type SettlementRecoveryCtx,
} from './clSettlementRecover.js'
import type { ClPaymentProof, ClPaymentProofRow } from './vdrPayoutSigner.js'

const HASH_A = `0x${'a'.repeat(64)}`
const HASH_B = `0x${'b'.repeat(64)}`
const HASH_C = `0x${'c'.repeat(64)}`

function row(eventKey: string, status: ClPaymentProofRow['status'], txHash?: string): ClPaymentProofRow {
	return txHash === undefined ? { eventKey, status } : { eventKey, status, txHash }
}

function proof(
	status: ClPaymentProof['status'],
	rows: ClPaymentProofRow[] = [],
	lastFailure?: ClPaymentProof['lastFailure'],
	gasLimitRefusals: ClPaymentProof['gasLimitRefusals'] = [],
): ClPaymentProof {
	return {
		status,
		settlementSelector: '0x00000000',
		rows,
		failures: [],
		cancelledFailures: [],
		gasLimitRefusals,
		...(lastFailure === undefined ? {} : { lastFailure }),
	}
}

function ctx(overrides: Partial<SettlementRecoveryCtx> = {}): SettlementRecoveryCtx {
	return { eventKeys: ['KEY-A'], paidKeys: [], standby: false, ...overrides }
}

const ONE_CNET = 1_000_000_000_000_000_000n

/** An amount in tenths of a CNET. */
function cnet(tenths: number): bigint {
	return (BigInt(tenths) * ONE_CNET) / 10n
}

function rowsOf(tenths: number[]): GasShrinkRow[] {
	return tenths.map((t, i) => ({ eventKey: `KEY-${i}`, amountWei: cnet(t) }))
}

function keysOf(rows: readonly GasShrinkRow[]): string[] {
	return rows.map((row) => row.eventKey)
}

test('gas-limit shrink: the cap is 4 CNET per batch', () => {
	assert.equal(GAS_SHRINK_CAP_WEI, 4n * ONE_CNET)
})

test('gas-limit shrink: an even group splits into two halves, each sent whole within the cap, with nothing left over', () => {
	const shrink = shrinkGasRefusedGroup(rowsOf([15, 15, 15, 15]), 10)
	assert.notEqual(shrink, null)
	if (shrink === null) return
	assert.deepEqual(shrink.sends.map(keysOf), [['KEY-0', 'KEY-1'], ['KEY-2', 'KEY-3']])
	assert.deepEqual(keysOf(shrink.successor), [])
})

test('gas-limit shrink: a half is sent as its longest FIFO prefix within 4 CNET; the rest of the left half leads the successor', () => {
	const shrink = shrinkGasRefusedGroup(rowsOf([30, 30, 10, 10]), 10)
	if (shrink === null) return assert.fail('a splittable group must shrink')
	assert.deepEqual(shrink.sends.map(keysOf), [['KEY-0'], ['KEY-2', 'KEY-3']], 'left 3 CNET then 6 would exceed 4: only KEY-0 goes')
	assert.deepEqual(keysOf(shrink.successor), ['KEY-1'])
})

test('gas-limit shrink: the row count caps a batch as well as the amount', () => {
	const shrink = shrinkGasRefusedGroup(rowsOf([10, 10, 10, 10]), 1)
	if (shrink === null) return assert.fail('a splittable group must shrink')
	assert.deepEqual(shrink.sends.map(keysOf), [['KEY-0'], ['KEY-2']])
	assert.deepEqual(keysOf(shrink.successor), ['KEY-1', 'KEY-3'], 'successor keeps the left remainder before the right remainder')
})

test('gas-limit shrink: an odd group takes floor(n/2) rows as the left half', () => {
	const shrink = shrinkGasRefusedGroup(rowsOf([50, 10, 10]), 10)
	if (shrink === null) return assert.fail('a splittable group must shrink')
	assert.deepEqual(shrink.sends.map(keysOf), [['KEY-1', 'KEY-2']])
	assert.deepEqual(keysOf(shrink.successor), ['KEY-0'], 'the left half of one row cannot be sent alone (5 CNET), so it stays as the successor')
})

test('gas-limit shrink: a single row and a group with nothing sendable do not shrink', () => {
	assert.equal(shrinkGasRefusedGroup(rowsOf([10]), 10), null, 'one row is a protocol anomaly: it is not split')
	assert.equal(shrinkGasRefusedGroup(rowsOf([50, 50]), 10), null, 'no half has a sendable prefix: the original keys keep their path')
})

test('gas-limit shrink: applying it hands the group off once, in memory; a repeat of the same group changes nothing', () => {
	const group = rowsOf([15, 15, 15, 15])
	const first = applySettlementGasShrink({}, group, 10)
	if (!first.ok) return assert.fail('a splittable group is handed off')
	assert.deepEqual(first.handedOffKeys, ['key-0', 'key-1', 'key-2', 'key-3'])
	assert.deepEqual(first.sends.map(keysOf), [['KEY-0', 'KEY-1'], ['KEY-2', 'KEY-3']])
	assert.deepEqual(applySettlementGasShrink({ handedOffKeys: first.handedOffKeys }, group, 10), { ok: false, reason: 'already_handed_off' })
})

test('gas-limit shrink: the input state is not mutated, and an unsplittable group is refused without a hand-off', () => {
	const before = ['key-9']
	const result = applySettlementGasShrink({ handedOffKeys: before }, rowsOf([15, 15, 15, 15]), 10)
	assert.equal(result.ok, true)
	assert.deepEqual(before, ['key-9'])
	assert.deepEqual(applySettlementGasShrink({}, rowsOf([10]), 10), { ok: false, reason: 'not_splittable' })
})

test('gas-limit shrink: the active intent keeps only the keys it has not handed off, compared without case', () => {
	assert.deepEqual(activeIntentEventKeys(['KEY-A', 'KEY-B'], ['key-a']), ['KEY-B'])
	assert.deepEqual(activeIntentEventKeys(['KEY-A'], undefined), ['KEY-A'])
})

test('a signer on standby still credits a proven payment and lists its paid and skipped rows', () => {
	const paid = proof('PENDING', [row('KEY-A', 'PAID', HASH_A)])
	const held = settlementRecoveryPlan(paid, ctx({ standby: true }))
	assert.equal(held.kind, 'credit')
	assert.deepEqual(held.evidence, [{ eventKey: 'key-a', txHash: HASH_A }])
	assert.deepEqual(held.skips, [])
	assert.equal(
		settlementRecoveryPlan(paid, ctx({ standby: false })).kind,
		'credit',
		'the same proof credits once the signer is not on standby',
	)
	const skipped = settlementRecoveryPlan(proof('SETTLED', [row('KEY-B', 'SKIPPED', HASH_B)]), ctx({ eventKeys: ['KEY-B'], standby: true }))
	assert.equal(skipped.kind, 'credit')
	assert.deepEqual(skipped.skips, [{ eventKey: 'key-b', txHash: HASH_B }])
})

test('a signer on standby holds a reoffer at wait, while without standby the same proof is a reoffer', () => {
	assert.equal(settlementRecoveryPlan(proof('UNKNOWN'), ctx({ standby: true })).kind, 'wait')
	assert.equal(settlementRecoveryPlan(proof('UNKNOWN'), ctx({ standby: false })).kind, 'reoffer')
})

test('a signer on standby still reads an untrusted proof as a fault and credits nothing', () => {
	const plan = settlementRecoveryPlan(proof('UNKNOWN_UNTRUSTED', [row('KEY-A', 'PAID', HASH_A)]), ctx({ standby: true }))
	assert.equal(plan.kind, 'fault')
	assert.deepEqual(plan.evidence, [])
	assert.deepEqual(plan.skips, [])
})

test('a mined execution failure remains an exception and is never credited as paid', () => {
	const failed = proof('HELD', [{ eventKey: 'KEY-A', status: 'HELD', txHash: HASH_A, reason: 'reverted' }])
	const plan = settlementRecoveryPlan(failed, ctx())
	assert.equal(plan.kind, 'wait')
	assert.equal(plan.complete, false)
	assert.deepEqual(plan.evidence, [])
	assert.deepEqual(plan.skips, [])
})

test('an unknown or untrusted proof is a fault and never credits a row, even a row that reads paid', () => {
	const paid = [row('KEY-A', 'PAID', HASH_A)]
	const plans = [
		settlementRecoveryPlan(proof('UNKNOWN_UNTRUSTED', paid), ctx()),
		settlementRecoveryPlan(proof('UNKNOWN', paid), ctx()),
		settlementRecoveryPlan(proof('PENDING', [], { reason: 'stopped', at: 1 }), ctx()),
	]
	for (const plan of plans) {
		assert.equal(plan.kind, 'fault')
		assert.deepEqual(plan.evidence, [])
		assert.deepEqual(plan.skips, [])
	}
})

test('an empty unknown proof with no last failure is a reoffer; with a last failure it is a fault', () => {
	assert.equal(settlementRecoveryPlan(proof('UNKNOWN'), ctx()).kind, 'reoffer')
	assert.equal(settlementRecoveryPlan(proof('UNKNOWN', [], { reason: 'stopped', at: 1 }), ctx()).kind, 'fault')
})

test('rows the intent has not observed are credited with their transaction hashes; observed and open rows are not', () => {
	const plan = settlementRecoveryPlan(
		proof('PENDING', [
			row('KEY-A', 'PAID', HASH_A),
			row('KEY-B', 'PAID', HASH_B),
			row('KEY-C', 'SKIPPED', HASH_C),
			row('KEY-D', 'SIGNED'),
		]),
		ctx({ eventKeys: ['KEY-A', 'KEY-B', 'KEY-C', 'KEY-D'], paidKeys: ['key-b'] }),
	)
	assert.equal(plan.kind, 'credit')
	assert.deepEqual(plan.evidence, [{ eventKey: 'key-a', txHash: HASH_A }])
	assert.deepEqual(plan.skips, [{ eventKey: 'key-c', txHash: HASH_C }])
	assert.equal(plan.complete, false)
})

test('complete is true only when every intent row is paid or skipped in the proof', () => {
	const both = proof('SETTLED', [row('KEY-A', 'PAID', HASH_A), row('KEY-B', 'SKIPPED', HASH_B)])
	assert.equal(settlementRecoveryPlan(both, ctx({ eventKeys: ['KEY-A', 'KEY-B'] })).complete, true)
	assert.equal(settlementRecoveryPlan(both, ctx({ eventKeys: ['KEY-A', 'KEY-B', 'KEY-C'] })).complete, false)
	const partial = proof('PENDING', [row('KEY-A', 'PAID', HASH_A), row('KEY-B', 'PENDING')])
	assert.equal(settlementRecoveryPlan(partial, ctx({ eventKeys: ['KEY-A', 'KEY-B'] })).complete, false)
})

test('a proof with nothing new to credit waits', () => {
	const observed = settlementRecoveryPlan(proof('PENDING', [row('KEY-A', 'PAID', HASH_A)]), ctx({ paidKeys: ['KEY-A'] }))
	assert.equal(observed.kind, 'wait')
	assert.deepEqual(observed.evidence, [])
	assert.deepEqual(observed.skips, [])
	const open = settlementRecoveryPlan(proof('HELD', [row('KEY-A', 'HELD')]), ctx())
	assert.equal(open.kind, 'wait')
})

test('gas-limit slices: each half is cut into consecutive FIFO slices within the row count and the cap; every row is kept, left before right', () => {
	assert.deepEqual(sliceGasRefusedGroup(rowsOf([15, 15, 15, 15]), 10)?.map(keysOf), [['KEY-0', 'KEY-1'], ['KEY-2', 'KEY-3']])
	assert.deepEqual(sliceGasRefusedGroup(rowsOf([30, 30, 30, 30]), 10)?.map(keysOf), [['KEY-0'], ['KEY-1'], ['KEY-2'], ['KEY-3']], 'two 3 CNET rows exceed 4 CNET together')
	assert.deepEqual(sliceGasRefusedGroup(rowsOf([10, 10, 10, 10]), 1)?.map(keysOf), [['KEY-0'], ['KEY-1'], ['KEY-2'], ['KEY-3']], 'the row count caps a slice')
	assert.deepEqual(sliceGasRefusedGroup(rowsOf([10, 10, 10]), 10)?.map(keysOf), [['KEY-0'], ['KEY-1', 'KEY-2']], 'floor(n/2) rows on the left')
})

test('gas-limit slices: nothing to split, a row above the cap, or a zero row count returns null', () => {
	assert.equal(sliceGasRefusedGroup(rowsOf([10]), 10), null, 'one row is an anomaly, not split')
	assert.equal(sliceGasRefusedGroup(rowsOf([50, 10]), 10), null, 'a row above the cap has no slice')
	assert.equal(sliceGasRefusedGroup(rowsOf([10, 10]), 0), null)
})

test('a gas-limit refused group of two held rows is a shrink batch, with its keys in the order the proof lists them', () => {
	const refused = proof('PENDING', [row('KEY-A', 'HELD'), row('KEY-B', 'HELD')], undefined, [
		{ code: -32003, reason: 'gas_limit_exceeded', eventKeys: ['KEY-B', 'KEY-A'] },
	])
	const plan = settlementRecoveryPlan(refused, ctx({ eventKeys: ['KEY-A', 'KEY-B'] }))
	assert.equal(plan.kind, 'shrink_gas_batch')
	assert.deepEqual(plan.shrinkGroups, [['key-b', 'key-a']])
	assert.deepEqual(plan.evidence, [])
	assert.deepEqual(plan.skips, [])
	assert.equal(plan.singleRowGasAnomalyKeys, undefined)
})

test('a single held row refused for its gas limit waits and is named as an anomaly; it is never split', () => {
	const refused = proof('PENDING', [row('KEY-A', 'HELD'), row('KEY-B', 'HELD')], undefined, [
		{ code: -32003, reason: 'gas_limit_exceeded', eventKeys: ['KEY-A'] },
	])
	const plan = settlementRecoveryPlan(refused, ctx({ eventKeys: ['KEY-A', 'KEY-B'] }))
	assert.equal(plan.kind, 'wait')
	assert.deepEqual(plan.singleRowGasAnomalyKeys, ['key-a'])
	assert.equal(plan.shrinkGroups, undefined)
})

test('rows handed off, paid or skipped by the intent and rows it does not own are left out of a gas-limit group', () => {
	const refused = proof('PENDING', [row('KEY-A', 'HELD'), row('KEY-B', 'HELD'), row('KEY-C', 'HELD'), row('KEY-D', 'HELD'), row('KEY-X', 'HELD')], undefined, [
		{ code: -32003, reason: 'gas_limit_exceeded', eventKeys: ['KEY-A', 'KEY-B', 'KEY-C', 'KEY-D', 'KEY-X'] },
	])
	const plan = settlementRecoveryPlan(refused, ctx({ eventKeys: ['KEY-A', 'KEY-B', 'KEY-C', 'KEY-D'], handedOffKeys: ['key-a'], paidKeys: ['KEY-D'] }))
	assert.equal(plan.kind, 'shrink_gas_batch')
	assert.deepEqual(plan.shrinkGroups, [['key-b', 'key-c']])
	const onlyOne = settlementRecoveryPlan(refused, ctx({ eventKeys: ['KEY-A', 'KEY-B'], handedOffKeys: ['key-a'] }))
	assert.equal(onlyOne.kind, 'wait', 'one row of its own left is an anomaly, not a shrink')
	assert.deepEqual(onlyOne.singleRowGasAnomalyKeys, ['key-b'])
})

test('a group whose rows were all handed off already waits; nothing is shrunk twice', () => {
	const refused = proof('PENDING', [row('KEY-A', 'HELD'), row('KEY-B', 'HELD')], undefined, [
		{ code: -32003, reason: 'gas_limit_exceeded', eventKeys: ['KEY-A', 'KEY-B'] },
	])
	const plan = settlementRecoveryPlan(refused, ctx({ eventKeys: ['KEY-A', 'KEY-B'], handedOffKeys: ['key-a', 'key-b'] }))
	assert.equal(plan.kind, 'wait')
	assert.equal(plan.shrinkGroups, undefined)
	assert.equal(plan.singleRowGasAnomalyKeys, undefined)
})

test('credit comes before any gas-limit shrink: a row the proof pays is credited first', () => {
	const mixed = proof('PENDING', [row('KEY-A', 'PAID', HASH_A), row('KEY-B', 'HELD'), row('KEY-C', 'HELD')], undefined, [
		{ code: -32003, reason: 'gas_limit_exceeded', eventKeys: ['KEY-B', 'KEY-C'] },
	])
	const plan = settlementRecoveryPlan(mixed, ctx({ eventKeys: ['KEY-A', 'KEY-B', 'KEY-C'] }))
	assert.equal(plan.kind, 'credit')
	assert.deepEqual(plan.evidence, [{ eventKey: 'key-a', txHash: HASH_A }])
})

test('the reporter wires the gas-limit shrink into its entry points, and its new helpers stay module-private', () => {
	const source = readFileSync(path.join(__dirname, 'validatorClRewardPayoutReporter.ts'), 'utf8')
	const immediateFlush = source.match(/function requestImmediateFlush\(\): void \{[\s\S]*?\n\}/)?.[0] ?? ''
	const immediateWork = source.match(/function flushHasImmediateWork\(\): boolean \{[\s\S]*?\n\}/)?.[0] ?? ''
	assert.match(immediateFlush, /flushRerunDelayMs\(signerBackoffUntil, Date\.now\(\)\)/)
	assert.match(immediateWork, /intent\.status !== 'review_hold'/)
	assert.match(immediateWork, /record\.status === 'OPEN' \|\| record\.status === 'CONFIRMED'/)
	for (const anchor of [
		"case 'shrink_gas_batch': {",
		'handedOffKeys: job.handedOffKeys,',
		"if (outcome === 'gas_shrunk') return 'busy'",
		"return 'gas_shrunk'",
		'pendingShrinkChildren.push(...shrunk.children)',
		"if (completeProof && committed?.status === 'confirmed') {",
		'const OPEN_INTENT_RECOVERY_CONCURRENCY = 8',
	'selectCursorBatch(open, openIntentRecoveryCursor, OPEN_INTENT_RECOVERY_BATCH_SIZE)',
	'runWithConcurrency(batch.items, OPEN_INTENT_RECOVERY_CONCURRENCY',
	'signerFactCanEnableFlush(event.type)',
	'const budget: FlushRoundBudget = { batchesOffered: 0 }',
	"if (context && !canApplyLeaseCompletion(ticket.finished, context.isCurrent() && !context.signal?.aborted)) return 'failed_before_post'",
	'pumpSettlementPool(() => flushRoundStopped || signerFaultPauseNow() || !isCurrent(), context)',
	]) {
		assert.ok(source.includes(anchor), `reporter wiring is missing: ${anchor}`)
	}
	for (const helper of ['intentActiveEventKeys', 'alertGasLimitSingleRowAnomaly', 'shrinkSettlementIntentOnGasLimit']) {
		assert.equal(new RegExp(`export\\s+(async\\s+)?function\\s+${helper}\\b`).test(source), false, `${helper} must stay module-private`)
	}
})
