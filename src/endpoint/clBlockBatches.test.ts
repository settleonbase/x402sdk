/**
 * Unit tests for the per-block batch planner (clBlockBatches.ts). Every read is an injected synthetic stub; no file, chain or
 * network access. Addresses are synthetic 20-byte values; amounts are small decimals in gwei.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
	BLOCK_BATCH_DEFAULTS,
	planBlockBatches,
	type BlockBatchDeps,
	type BlockBatchInput,
	type BlockRow,
	type BlockWithdrawalInput,
	type RowJudgement,
} from './clBlockBatches.js'
import { withdrawalEventKeyFor } from './clRewardBill.js'
import { buildClJobPayment } from './vdrPayoutSigner.js'
import { withdrawBusinessKey, type WithdrawBatchRow } from './clWithdrawBatch.js'

const BLOCK = 2_000_000
const CHAIN = 224422
const KEY_ARRAY = 'synthetic-key-array'
const ZERO = '0x' + '00'.repeat(20)
// 1 CNET is 1e9 gwei. 1_000_000 gwei is 0.001 CNET.
const MILLI = '1000000'
const ONE_CNET = '1000000000'

function addr(b: number): string {
	return '0x' + b.toString(16).padStart(2, '0').repeat(20)
}
const VDR = addr(0x11)
const POOL = addr(0x22)
const PROJ = addr(0x33)

function wd(index: number | string, amount: string, over: Partial<BlockWithdrawalInput> = {}): BlockWithdrawalInput {
	return {
		index,
		validatorIndex: over.validatorIndex ?? 1000 + Number(index),
		address: over.address ?? VDR,
		amount,
	}
}

function settleAll(rows: readonly BlockRow[]): RowJudgement[] {
	return rows.map((r): RowJudgement => ({ kind: 'settlement', guardianId: BigInt(r.validatorIndex) }))
}

function beneAll(ids: readonly bigint[]): string[] {
	return ids.map((_, i) => addr(0x40 + i))
}

function makeDeps(over: Partial<BlockBatchDeps> = {}): BlockBatchDeps {
	return {
		vdr: VDR,
		keyArray: KEY_ARRAY,
		chainId: CHAIN,
		poolAddress: POOL,
		projectWalletAddress: PROJ,
		judge: async (rows) => settleAll(rows),
		beneficiaries: async (ids) => beneAll(ids),
		excluded: () => false,
		...over,
	}
}

function judgeBy(table: Record<number, RowJudgement>): BlockBatchDeps['judge'] {
	return async (rows) =>
		rows.map((r): RowJudgement => {
			const j = table[r.withdrawalIndex]
			if (!j) throw new Error(`test: no judgement for ${r.withdrawalIndex}`)
			return j
		})
}

function keyOf(index: number): string {
	return withdrawalEventKeyFor(BLOCK, index).toLowerCase()
}

const EMPTY_COUNTS = {
	rows: 0,
	capIgnored: 0,
	ignored: 0,
	excluded: 0,
	zeroBeneficiary: 0,
	settlementRows: 0,
	withdrawRows: 0,
}

// P1 empty block and block without VDR rows

test('P1 an empty block and a block without VDR rows give no batches', async () => {
	const empty = await planBlockBatches({ number: BLOCK, withdrawals: [] }, makeDeps())
	assert.deepEqual(empty, { batches: [], counts: EMPTY_COUNTS })
	const other = await planBlockBatches({ number: BLOCK, withdrawals: [wd(0, MILLI, { address: POOL })] }, makeDeps())
	assert.deepEqual(other, { batches: [], counts: EMPTY_COUNTS })
})

// P2 row intake filters, checked against the admission input

test('P2 row intake drops a zero amount and another address, and keeps the rest', async () => {
	const seen: BlockRow[][] = []
	const deps = makeDeps({
		judge: async (rows) => {
			seen.push([...rows])
			return settleAll(rows)
		},
	})
	const block: BlockBatchInput = {
		number: BLOCK,
		withdrawals: [
			wd(0, '0'),
			wd(1, MILLI, { address: POOL }),
			wd(2, MILLI),
			wd(3, '2000000'),
		],
	}
	const plan = await planBlockBatches(block, deps)
	assert.equal(plan.counts.rows, 2)
	assert.equal(plan.counts.capIgnored, 0)
	assert.equal(seen.length, 1)
	assert.deepEqual(seen[0]!.map((r) => r.withdrawalIndex), [2, 3])
	assert.deepEqual(seen[0]!.map((r) => r.amountWei), [1_000_000_000_000_000n, 2_000_000_000_000_000n])
	assert.deepEqual(seen[0]!.map((r) => r.eventKey), [keyOf(2), keyOf(3)])
})

test('P2b a VDR row with an unusable validator index throws CL_BLOCK_ROW_INVALID', async () => {
	const block: BlockBatchInput = { number: BLOCK, withdrawals: [{ index: 0, validatorIndex: 'bad', address: VDR, amount: MILLI }] }
	await assert.rejects(planBlockBatches(block, makeDeps()), (e: Error) => e.message.startsWith('CL_BLOCK_ROW_INVALID: '))
})

// P3 per-block 4 CNET cap

test('P2c an unusable withdrawal index (negative, fractional, beyond the safe integer range) throws CL_BLOCK_ROW_INVALID before any read', async () => {
	for (const bad of [-1, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
		let judgeCalls = 0
		let beneficiaryCalls = 0
		const deps = makeDeps({
			judge: async (rows) => {
				judgeCalls += 1
				return settleAll(rows)
			},
			beneficiaries: async (ids) => {
				beneficiaryCalls += 1
				return beneAll(ids)
			},
		})
		const block: BlockBatchInput = { number: BLOCK, withdrawals: [wd(0, MILLI), wd(bad, MILLI)] }
		await assert.rejects(planBlockBatches(block, deps), (e: Error) => e.message.startsWith('CL_BLOCK_ROW_INVALID: '))
		assert.equal(judgeCalls, 0)
		assert.equal(beneficiaryCalls, 0)
	}
})

test('P3 five 1 CNET rows: the first four are batched, the fifth is capped', async () => {
	const block: BlockBatchInput = { number: BLOCK, withdrawals: [0, 1, 2, 3, 4].map((i) => wd(i, ONE_CNET)) }
	const plan = await planBlockBatches(block, makeDeps())
	assert.equal(plan.counts.capIgnored, 1)
	assert.equal(plan.counts.rows, 5)
	assert.equal(plan.counts.settlementRows, 4)
	assert.equal(plan.batches.length, 1)
	const only = plan.batches[0]!
	assert.equal(only.lane, 'settlement')
	assert.deepEqual(only.lane === 'settlement' ? only.eventKeys : [], [keyOf(0), keyOf(1), keyOf(2), keyOf(3)])
})

// P4 a retry anywhere in the block throws before any beneficiary read

test('P4 a retry row throws CL_BLOCK_RETRY and beneficiaries is not called', async () => {
	let beneficiaryCalls = 0
	const deps = makeDeps({
		judge: async (rows) =>
			rows.map((r): RowJudgement =>
				r.withdrawalIndex === 1 ? { kind: 'retry', reason: 'direct_read_retry' } : { kind: 'settlement', guardianId: BigInt(r.validatorIndex) }
			),
		beneficiaries: async (ids) => {
			beneficiaryCalls++
			return beneAll(ids)
		},
	})
	const block: BlockBatchInput = { number: BLOCK, withdrawals: [wd(0, MILLI), wd(1, MILLI), wd(2, MILLI)] }
	await assert.rejects(planBlockBatches(block, deps), (e: Error) => {
		return e.message.startsWith('CL_BLOCK_RETRY: ') && e.message.includes('direct_read_retry') && e.message.includes(`block=${BLOCK}`)
	})
	assert.equal(beneficiaryCalls, 0)
})

// P5 settlement batches of settleMaxRows, payment equal to a direct buildClJobPayment call

test('P5 thirty settlement rows make a batch of 29 and a batch of 1, each equal to buildClJobPayment', async () => {
	const block: BlockBatchInput = { number: BLOCK, withdrawals: Array.from({ length: 30 }, (_, i) => wd(i, MILLI)) }
	const plan = await planBlockBatches(block, makeDeps())
	assert.equal(plan.batches.length, 2)
	const ids = Array.from({ length: 30 }, (_, i) => BigInt(1000 + i))
	const amounts = Array.from({ length: 30 }, () => 1_000_000_000_000_000n)
	const beneficiaries = beneAll(ids)
	const sourceRow = (i: number) => ({ blockNumber: BLOCK, withdrawalIndex: i, beneficiary: beneficiaries[i]! })
	const expectFirst = buildClJobPayment({
		keyArray: KEY_ARRAY,
		to: VDR,
		guardianIds: ids.slice(0, 29),
		amounts: amounts.slice(0, 29),
		eventKeys: Array.from({ length: 29 }, (_, i) => keyOf(i)),
		clSourceRows: Array.from({ length: 29 }, (_, i) => sourceRow(i)),
	})
	const expectSecond = buildClJobPayment({
		keyArray: KEY_ARRAY,
		to: VDR,
		guardianIds: ids.slice(29),
		amounts: amounts.slice(29),
		eventKeys: [keyOf(29)],
		clSourceRows: [sourceRow(29)],
	})
	const first = plan.batches[0]!
	const second = plan.batches[1]!
	assert.equal(first.lane, 'settlement')
	assert.equal(second.lane, 'settlement')
	assert.equal(first.lane === 'settlement' ? first.payment.idempotencyKey : '', expectFirst.idempotencyKey)
	assert.equal(second.lane === 'settlement' ? second.payment.idempotencyKey : '', expectSecond.idempotencyKey)
	assert.deepEqual(first.lane === 'settlement' ? first.payment : null, expectFirst)
	assert.deepEqual(second.lane === 'settlement' ? second.payment : null, expectSecond)
	assert.equal(plan.counts.settlementRows, 30)
})

// P6 zero beneficiary rows

test('P6 zero-beneficiary rows are dropped and counted; all zero gives no settlement batch', async () => {
	const block: BlockBatchInput = { number: BLOCK, withdrawals: [wd(0, MILLI), wd(1, MILLI), wd(2, MILLI)] }
	const some = await planBlockBatches(
		block,
		makeDeps({ beneficiaries: async () => [ZERO, addr(0x41), ZERO] })
	)
	assert.equal(some.counts.zeroBeneficiary, 2)
	assert.equal(some.counts.settlementRows, 1)
	assert.equal(some.batches.length, 1)
	const only = some.batches[0]!
	assert.deepEqual(only.lane === 'settlement' ? only.eventKeys : [], [keyOf(1)])

	const block2: BlockBatchInput = { number: BLOCK, withdrawals: [wd(0, MILLI), wd(1, MILLI)] }
	const none = await planBlockBatches(block2, makeDeps({ beneficiaries: async () => [ZERO, ZERO] }))
	assert.equal(none.counts.zeroBeneficiary, 2)
	assert.equal(none.counts.settlementRows, 0)
	assert.deepEqual(none.batches, [])
})

// P7 pool and project-wallet lanes, withdrawal batches of withdrawMaxRows

test('P7 pool and project-wallet rows form their own batches, 51 pool rows give 50 plus 1, keys match withdrawBusinessKey', async () => {
	const judgeTable: Record<number, RowJudgement> = {}
	const withdrawals: BlockWithdrawalInput[] = []
	for (let i = 0; i <= 50; i++) {
		judgeTable[i] = { kind: 'withdraw', lane: 'pool' }
		withdrawals.push(wd(i, MILLI))
	}
	for (let i = 51; i <= 52; i++) {
		judgeTable[i] = { kind: 'withdraw', lane: 'project_wallet' }
		withdrawals.push(wd(i, MILLI))
	}
	const plan = await planBlockBatches({ number: BLOCK, withdrawals }, makeDeps({ judge: judgeBy(judgeTable) }))
	assert.equal(plan.counts.withdrawRows, 53)
	assert.equal(plan.batches.length, 3)
	const rowsOf = (from: number, to: number, dest: string): WithdrawBatchRow[] =>
		Array.from({ length: to - from + 1 }, (_, k) => ({ block: BLOCK, idx: from + k, to: dest, amountWei: 1_000_000_000_000_000n }))
	const expected = [
		{ pay: 'pool', rows: rowsOf(0, 49, POOL) },
		{ pay: 'pool', rows: rowsOf(50, 50, POOL) },
		{ pay: 'project_wallet', rows: rowsOf(51, 52, PROJ) },
	] as const
	plan.batches.forEach((b, i) => {
		assert.equal(b.lane, 'withdraw')
		if (b.lane !== 'withdraw') return
		const want = expected[i]!
		assert.equal(b.pay, want.pay)
		assert.deepEqual(b.rows, want.rows)
		assert.equal(b.key, withdrawBusinessKey(CHAIN, VDR, want.rows))
	})
	assert.equal(BLOCK_BATCH_DEFAULTS.withdrawMaxRows, 50)
})

// P8 excluded rows are paid by neither lane

test('P8 an excluded row is in no batch on either lane, is counted, and is not in the beneficiary input', async () => {
	const excludedKeys = new Set([keyOf(0), keyOf(1)])
	let beneficiaryInput: readonly bigint[] = []
	const judgeTable: Record<number, RowJudgement> = {
		0: { kind: 'settlement', guardianId: 1000n },
		1: { kind: 'withdraw', lane: 'pool' },
		2: { kind: 'settlement', guardianId: 1002n },
		3: { kind: 'settlement', guardianId: 1003n },
	}
	const plan = await planBlockBatches(
		{ number: BLOCK, withdrawals: [wd(0, MILLI), wd(1, MILLI), wd(2, MILLI), wd(3, MILLI)] },
		makeDeps({
			judge: judgeBy(judgeTable),
			excluded: (k) => excludedKeys.has(k),
			beneficiaries: async (ids) => {
				beneficiaryInput = ids
				return beneAll(ids)
			},
		})
	)
	assert.equal(plan.counts.excluded, 2)
	assert.deepEqual(beneficiaryInput, [1002n, 1003n])
	assert.equal(plan.batches.length, 1)
	const only = plan.batches[0]!
	assert.deepEqual(only.lane === 'settlement' ? only.eventKeys : [], [keyOf(2), keyOf(3)])
	for (const b of plan.batches) {
		const keys = b.lane === 'settlement' ? b.eventKeys : []
		for (const k of keys) assert.equal(excludedKeys.has(k), false)
	}
})

// P9 deterministic: input order and repeated calls give deep-equal plans

test('P9 a shuffled input and a repeated call give deep-equal plans, batch keys included', async () => {
	const judgeTable: Record<number, RowJudgement> = {
		0: { kind: 'settlement', guardianId: 1000n },
		1: { kind: 'withdraw', lane: 'pool' },
		2: { kind: 'settlement', guardianId: 1002n },
		3: { kind: 'withdraw', lane: 'project_wallet' },
		4: { kind: 'withdraw', lane: 'pool' },
		5: { kind: 'settlement', guardianId: 1005n },
	}
	const withdrawals = [0, 1, 2, 3, 4, 5].map((i) => wd(i, MILLI))
	const deps = makeDeps({ judge: judgeBy(judgeTable) })
	const plan1 = await planBlockBatches({ number: BLOCK, withdrawals }, deps)
	const plan2 = await planBlockBatches({ number: BLOCK, withdrawals: [...withdrawals].reverse() }, deps)
	const plan3 = await planBlockBatches({ number: BLOCK, withdrawals }, deps)
	assert.deepEqual(plan2, plan1)
	assert.deepEqual(plan3, plan1)
})

// P10 settlement batches before withdrawal batches; pool before project wallet

test('P10 settlement batches come before withdrawal batches, and pool before project wallet', async () => {
	const judgeTable: Record<number, RowJudgement> = {
		0: { kind: 'withdraw', lane: 'project_wallet' },
		1: { kind: 'withdraw', lane: 'pool' },
		2: { kind: 'settlement', guardianId: 1002n },
	}
	const plan = await planBlockBatches(
		{ number: BLOCK, withdrawals: [wd(0, MILLI), wd(1, MILLI), wd(2, MILLI)] },
		makeDeps({ judge: judgeBy(judgeTable) })
	)
	assert.deepEqual(
		plan.batches.map((b) => (b.lane === 'settlement' ? 'settlement' : b.pay)),
		['settlement', 'pool', 'project_wallet']
	)
})

// P11 shape errors from injected reads

test('P11 a judge answer of the wrong length throws CL_BLOCK_JUDGE_SHAPE', async () => {
	const block: BlockBatchInput = { number: BLOCK, withdrawals: [wd(0, MILLI)] }
	await assert.rejects(
		planBlockBatches(block, makeDeps({ judge: async () => [] })),
		(e: Error) => e.message.startsWith('CL_BLOCK_JUDGE_SHAPE: ')
	)
})

test('P11b a beneficiary answer of the wrong length throws CL_BLOCK_BENEFICIARY_SHAPE', async () => {
	const block: BlockBatchInput = { number: BLOCK, withdrawals: [wd(0, MILLI), wd(1, MILLI)] }
	await assert.rejects(
		planBlockBatches(block, makeDeps({ beneficiaries: async () => [addr(0x41)] })),
		(e: Error) => e.message.startsWith('CL_BLOCK_BENEFICIARY_SHAPE: ')
	)
})

test('P11c a judge or beneficiary error is thrown unchanged', async () => {
	const block: BlockBatchInput = { number: BLOCK, withdrawals: [wd(0, MILLI)] }
	await assert.rejects(
		planBlockBatches(block, makeDeps({ judge: async () => { throw new Error('synthetic judge failure') } })),
		(e: Error) => e.message === 'synthetic judge failure'
	)
	await assert.rejects(
		planBlockBatches(block, makeDeps({ beneficiaries: async () => { throw new Error('synthetic beneficiary failure') } })),
		(e: Error) => e.message === 'synthetic beneficiary failure'
	)
})

// P12 limits

test('P12 out-of-range batch limits throw CL_BLOCK_BATCH_LIMIT', async () => {
	const block: BlockBatchInput = { number: BLOCK, withdrawals: [wd(0, MILLI)] }
	const bad: Array<Partial<BlockBatchDeps>> = [
		{ settleMaxRows: 0 },
		{ settleMaxRows: 30 },
		{ settleMaxRows: 1.5 },
		{ withdrawMaxRows: 0 },
		{ withdrawMaxRows: 51 },
	]
	for (const over of bad) {
		await assert.rejects(
			planBlockBatches(block, makeDeps(over)),
			(e: Error) => e.message.startsWith('CL_BLOCK_BATCH_LIMIT: ')
		)
	}
})

// P13 source checks

test('P13 the module source has no synchronous file call and does not import the reporter', () => {
	const src = readFileSync(path.join(__dirname, 'clBlockBatches.ts'), 'utf8')
	const needle = 'Sync' + '('
	assert.equal(src.split(needle).length - 1, 0)
	assert.equal(src.includes("from './validatorClRewardPayoutReporter'"), false)
	assert.equal(src.includes('validatorClRewardPayoutReporter.js'), false)
})
