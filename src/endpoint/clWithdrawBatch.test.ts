/**
 * Pure batch assembly, N, business key and calldata (clWithdrawBatch.ts). Synthetic values only.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { ethers } from 'ethers'
import { blockCapAdmittedIndexes } from './clBlockCap'
import {
	batchBlockCapViolation,
	CL_WITHDRAW_BATCH_SELECTOR,
	CL_WITHDRAW_CHAIN_ID,
	CL_WITHDRAW_GAS_COLD_ALLOWANCE,
	CL_WITHDRAW_GAS_BASE,
	CL_WITHDRAW_GAS_PER_ROW,
	CL_WITHDRAW_INTAKE_MAX_ROWS,
	CL_WITHDRAW_MAX_GAS,
	dropRowsUntilFreshKey,
	encodeWithdrawNativeBatch,
	planWithdrawBatch,
	selectBatchCandidates,
	withdrawBusinessKey,
	withdrawGasRowBound,
	withdrawRowLimit,
	type WithdrawBatchRow,
	type WithdrawCandidate,
} from './clWithdrawBatch'

const VDR = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const POOL = '0x32bE583C8e778FFfC5107BF34820c2B225336201'
const PROJECT = '0x12621b7b90d2a8b1911eEA9B1755C78D7D213464'
const WALLET = '0x1111111111111111111111111111111111111111'
const CNET = 10n ** 18n
/** Golden business key of the synthetic batch in the cross-repository test (see GOLDEN_ROWS). Computed once from the reference algorithm. */
const GOLDEN_KEY = 'vdr-withdraw:0x906b4ee1077a2781524a97259e4c1f1924df3ac0e65a73c31726e4c16c87b75c'

const ALL_TRUE = (rows: readonly WithdrawBatchRow[]): ReadonlyMap<number, boolean> =>
	new Map(rows.map((row) => [row.idx, true] as const))

function candidate(block: number, idx: number, to: string, amountWei: bigint, sourceSame = true): WithdrawCandidate {
	return { block, idx, to: ethers.getAddress(to), amountWei, sourceSame }
}

/** The signer's clWithdrawKey, re-implemented here from its published algorithm (wallet-signer clWithdrawAdmission.ts @ 0740ffd). Not imported. */
function signerKeyReference(chainId: number, vdr: string, rows: readonly WithdrawBatchRow[]): string {
	const selector = ethers.id('withdrawNativeBatch(address[],uint256[])').slice(0, 10)
	const encoded = ethers.AbiCoder.defaultAbiCoder().encode(
		['uint256', 'address', 'bytes4', 'tuple(uint256,uint256,address,uint256)[]'],
		[chainId, ethers.getAddress(vdr), selector, rows.map((row) => [row.block, row.idx, ethers.getAddress(row.to), row.amountWei])]
	)
	return 'vdr-withdraw:' + ethers.keccak256(encoded)
}

const GOLDEN_ROWS: WithdrawBatchRow[] = [
	{ block: 2_200_000, idx: 3, to: POOL, amountWei: 5n * 10n ** 17n },
	{ block: 2_200_000, idx: 4, to: PROJECT, amountWei: 25n * 10n ** 16n },
	{ block: 2_200_001, idx: 0, to: POOL, amountWei: 1n },
]

test('withdrawRowLimit: N is the smallest of config, signer, intake ceiling and gas bound; an unknown signer limit is 0', () => {
	assert.equal(withdrawRowLimit({ configRows: 50, signerMaxItems: 50 }), 50)
	assert.equal(withdrawRowLimit({ configRows: 50, signerMaxItems: 30 }), 30)
	assert.equal(withdrawRowLimit({ configRows: 80, signerMaxItems: 80 }), CL_WITHDRAW_INTAKE_MAX_ROWS)
	assert.equal(withdrawRowLimit({ configRows: 50, signerMaxItems: null }), 0, 'signer limit unknown: nothing is assembled')
	assert.equal(withdrawRowLimit({ configRows: 50, signerMaxItems: 0 }), 0)
	assert.equal(withdrawRowLimit({ configRows: 0, signerMaxItems: 50 }), 0)
	assert.equal(withdrawRowLimit({ configRows: 50, signerMaxItems: 50, maxGas: 300_000n }), 19, 'gas bound under maxGas 300000')
})

test('withdrawGasRowBound: the default maxGas 1,000,000 bounds N at 73 under the assumed gas model', () => {
	assert.equal(withdrawGasRowBound(CL_WITHDRAW_MAX_GAS), 73)
	assert.equal(withdrawGasRowBound(CL_WITHDRAW_MAX_GAS), Number((CL_WITHDRAW_MAX_GAS - CL_WITHDRAW_GAS_BASE - CL_WITHDRAW_GAS_COLD_ALLOWANCE) / CL_WITHDRAW_GAS_PER_ROW))
	assert.equal(withdrawGasRowBound(10_000n), 0)
	// 50 elements at the assumed model stay under the policy ceiling (about 0.69 M against 1 M)
	assert.ok(CL_WITHDRAW_GAS_BASE + 50n * CL_WITHDRAW_GAS_PER_ROW + CL_WITHDRAW_GAS_COLD_ALLOWANCE < CL_WITHDRAW_MAX_GAS)
})

test('selector: the batch selector is the keccak selector of withdrawNativeBatch(address[],uint256[])', () => {
	assert.equal(CL_WITHDRAW_BATCH_SELECTOR, ethers.id('withdrawNativeBatch(address[],uint256[])').slice(0, 10).toLowerCase())
})

test('business key: byte-identical to the signer algorithm on synthetic rows (cross-repository consistency)', () => {
	const mine = withdrawBusinessKey(CL_WITHDRAW_CHAIN_ID, VDR, GOLDEN_ROWS)
	assert.equal(mine, signerKeyReference(CL_WITHDRAW_CHAIN_ID, VDR, GOLDEN_ROWS))
	assert.equal(mine, GOLDEN_KEY, 'golden value from the reference algorithm')
	assert.match(mine, /^vdr-withdraw:0x[0-9a-f]{64}$/)
})

test('business key: chainId, vdr, any row field, and the row set each change the key', () => {
	const base = withdrawBusinessKey(CL_WITHDRAW_CHAIN_ID, VDR, GOLDEN_ROWS)
	assert.notEqual(withdrawBusinessKey(CL_WITHDRAW_CHAIN_ID + 1, VDR, GOLDEN_ROWS), base)
	assert.notEqual(withdrawBusinessKey(CL_WITHDRAW_CHAIN_ID, WALLET, GOLDEN_ROWS), base)
	assert.notEqual(withdrawBusinessKey(CL_WITHDRAW_CHAIN_ID, VDR, GOLDEN_ROWS.slice(0, 2)), base)
	const flipped = GOLDEN_ROWS.map((row, i) => (i === 0 ? { ...row, to: PROJECT } : row))
	assert.notEqual(withdrawBusinessKey(CL_WITHDRAW_CHAIN_ID, VDR, flipped), base, 'the recipient is part of the key')
	const bumped = GOLDEN_ROWS.map((row, i) => (i === 2 ? { ...row, amountWei: 2n } : row))
	assert.notEqual(withdrawBusinessKey(CL_WITHDRAW_CHAIN_ID, VDR, bumped), base, 'the amount is part of the key')
})

test('business key: unsorted, duplicate or malformed rows are refused', () => {
	const reversed = [...GOLDEN_ROWS].reverse()
	assert.throws(() => withdrawBusinessKey(CL_WITHDRAW_CHAIN_ID, VDR, reversed), /WITHDRAW_ROWS_NOT_STRICTLY_ASCENDING/)
	const duplicate = [GOLDEN_ROWS[0]!, GOLDEN_ROWS[0]!]
	assert.throws(() => withdrawBusinessKey(CL_WITHDRAW_CHAIN_ID, VDR, duplicate), /WITHDRAW_ROWS_NOT_STRICTLY_ASCENDING/)
	assert.throws(() => withdrawBusinessKey(CL_WITHDRAW_CHAIN_ID, VDR, [{ ...GOLDEN_ROWS[0]!, idx: -1 }]), /WITHDRAW_ROW_INDEX_INVALID/)
})

test('calldata: recipients[i] and amounts[i] are row i, mixed recipients keep their own address, and it decodes back', () => {
	const data = encodeWithdrawNativeBatch(GOLDEN_ROWS)
	assert.ok(data.toLowerCase().startsWith(CL_WITHDRAW_BATCH_SELECTOR))
	const [recipients, amounts] = ethers.AbiCoder.defaultAbiCoder().decode(['address[]', 'uint256[]'], '0x' + data.slice(10))
	assert.deepEqual([...recipients].map((a: string) => a.toLowerCase()), GOLDEN_ROWS.map((row) => row.to.toLowerCase()))
	assert.deepEqual([...amounts], GOLDEN_ROWS.map((row) => row.amountWei))
	assert.throws(() => encodeWithdrawNativeBatch([]), /WITHDRAW_BATCH_EMPTY/)
})

test('plan: a single row forms a one-element batch', () => {
	const rows = [candidate(100, 0, POOL, 4n * 10n ** 17n)]
	const plan = planWithdrawBatch(rows, 50, new Map([[100, ALL_TRUE([{ block: 100, idx: 0, to: POOL, amountWei: 1n }])]]))
	assert.equal(plan.rows.length, 1)
	assert.equal(plan.rows[0]!.block, 100)
	assert.equal(plan.violation, null)
})

test('plan: N elements are taken and the scan stops at the cut, so the rest is not touched', () => {
	const cands: WithdrawCandidate[] = []
	const admission = new Map<number, ReadonlyMap<number, boolean>>()
	for (let i = 0; i < 60; i++) {
		cands.push(candidate(1000 + i, 0, POOL, CNET / 100n))
		admission.set(1000 + i, new Map([[0, true]]))
	}
	const plan = planWithdrawBatch(cands, 50, admission)
	assert.equal(plan.rows.length, 50)
	assert.equal(plan.rows[49]!.block, 1049, 'the 50th row in order')
	assert.equal(plan.retry.length, 0, 'rows beyond the cut are not evaluated')
	assert.equal(plan.blockCap.length, 0)
})

test('plan: mixed recipients in one array, in (block, idx) order regardless of the input order', () => {
	const cands = [
		candidate(200, 2, PROJECT, 1n),
		candidate(199, 9, POOL, 2n),
		candidate(200, 1, POOL, 3n),
	]
	const plan = planWithdrawBatch(cands, 50, new Map([[199, new Map([[9, true]])], [200, new Map([[1, true], [2, true]])]]))
	assert.deepEqual(plan.rows.map((r) => [r.block, r.idx, r.to]), [[199, 9, POOL], [200, 1, POOL], [200, 2, PROJECT]])
})

test('plan: one block split across two consecutive batches keeps the block total within 4 CNET', () => {
	const rows: WithdrawBatchRow[] = []
	for (let i = 0; i < 12; i++) rows.push({ block: 300, idx: i, to: POOL, amountWei: 4n * 10n ** 17n })
	const admission = new Map([[300, blockCapAdmittedIndexes(rows.map((r) => ({ withdrawalIndex: r.idx, amountWei: r.amountWei })))]])
	let pending: WithdrawCandidate[] = rows.map((r) => ({ ...r, sourceSame: true }))
	const batches: WithdrawBatchRow[][] = []
	for (let round = 0; round < 3; round++) {
		const plan = planWithdrawBatch(pending, 5, admission)
		assert.equal(plan.violation, null)
		if (plan.rows.length) batches.push(plan.rows)
		const taken = new Set(plan.rows.map((r) => r.idx))
		const refused = new Set(plan.blockCap.map((r) => r.idx))
		pending = pending.filter((c) => !taken.has(c.idx) && !refused.has(c.idx))
	}
	assert.deepEqual(batches.map((b) => b.map((r) => r.idx)), [[0, 1, 2, 3, 4], [5, 6, 7, 8, 9]])
	const total = batches.flat().reduce((sum, r) => sum + r.amountWei, 0n)
	assert.equal(total, 4n * CNET, 'the two batches together carry exactly the block cap')
})

test('plan: the rows the block cap refuses (10th onward) are block_cap, not batch rows', () => {
	const rows: WithdrawBatchRow[] = []
	for (let i = 0; i < 12; i++) rows.push({ block: 301, idx: i, to: POOL, amountWei: 4n * 10n ** 17n })
	const admission = new Map([[301, blockCapAdmittedIndexes(rows.map((r) => ({ withdrawalIndex: r.idx, amountWei: r.amountWei })))]])
	const plan = planWithdrawBatch(rows.map((r) => ({ ...r, sourceSame: true })), 50, admission)
	assert.equal(plan.rows.length, 10)
	assert.deepEqual(plan.blockCap.map((r) => r.idx), [10, 11])
	assert.equal(plan.violation, null)
})

test('plan: a block total above 4 CNET in the batch refuses the whole batch (the batch check, not the admission map, decides)', () => {
	const rows: WithdrawBatchRow[] = []
	for (let i = 0; i < 12; i++) rows.push({ block: 302, idx: i, to: POOL, amountWei: 4n * 10n ** 17n })
	const everyoneAdmitted = new Map([[302, new Map(rows.map((r) => [r.idx, true] as const))]])
	const plan = planWithdrawBatch(rows.map((r) => ({ ...r, sourceSame: true })), 50, everyoneAdmitted)
	assert.deepEqual(plan.rows, [], 'the batch is refused as a whole')
	assert.deepEqual(plan.violation, { block: 302, reason: 'block_cap_batch_sum_exceeds_cap' })
})

test('plan: exactly 4 CNET is admitted; 4 CNET plus one wei is refused', () => {
	const four: WithdrawBatchRow[] = [0, 1, 2, 3].map((i) => ({ block: 303, idx: i, to: POOL, amountWei: CNET }))
	assert.equal(batchBlockCapViolation(four), null)
	const fourPlusWei: WithdrawBatchRow[] = [...four, { block: 303, idx: 4, to: POOL, amountWei: 1n }]
	assert.deepEqual(batchBlockCapViolation(fourPlusWei), { block: 303, reason: 'block_cap_batch_sum_exceeds_cap' })
})

test('plan: an unreadable block, a missing admission, a changed source all wait for retry; a refused row is block_cap', () => {
	const cands = [
		candidate(400, 0, POOL, 1n),
		candidate(401, 0, POOL, 1n),
		candidate(402, 0, POOL, 1n),
		candidate(403, 0, POOL, 1n, false),
		candidate(404, 0, POOL, 1n),
	]
	const admission = new Map<number, ReadonlyMap<number, boolean> | null>([
		[400, null],
		[401, new Map<number, boolean>()],
		[402, new Map([[0, false]])],
		[403, new Map([[0, true]])],
		[404, new Map([[0, true]])],
	])
	const plan = planWithdrawBatch(cands, 50, admission)
	assert.deepEqual(plan.retry.map((r) => r.block), [400, 401, 403])
	assert.deepEqual(plan.blockCap.map((r) => r.block), [402])
	assert.deepEqual(plan.rows.map((r) => r.block), [404])
})

test('plan: limit 0 assembles nothing and touches nothing; duplicate candidates are refused', () => {
	const cands = [candidate(500, 0, POOL, 1n)]
	const plan = planWithdrawBatch(cands, 0, new Map([[500, new Map([[0, true]])]]))
	assert.deepEqual(plan.rows, [])
	assert.deepEqual(plan.retry, [])
	assert.throws(() => planWithdrawBatch([candidate(500, 0, POOL, 1n), candidate(500, 0, POOL, 2n)], 5, new Map()), /WITHDRAW_ROWS_NOT_STRICTLY_ASCENDING/)
})

test('plan: a row whose recipient is the zero address is never offered and never retried; the other rows go on', () => {
	const cands = [candidate(400, 0, ethers.ZeroAddress, 1n), candidate(401, 0, POOL, 2n)]
	const admission = new Map<number, ReadonlyMap<number, boolean>>([
		[400, new Map([[0, true]])],
		[401, new Map([[0, true]])],
	])
	const plan = planWithdrawBatch(cands, 50, admission)
	assert.deepEqual(plan.rows.map((r) => [r.block, r.idx, r.to]), [[401, 0, POOL]], 'only the good row is offered')
	assert.deepEqual(plan.invalid.map((r) => [r.block, r.idx]), [[400, 0]], 'the zero-recipient row is in the invalid bucket')
	assert.deepEqual(plan.retry, [], 'the zero-recipient row is not retried')
	assert.equal(plan.violation, null)
})

test('a batch whose key is on record is re-keyed: the last row is dropped until the key is free; a single taken row gives null', () => {
	const rows: WithdrawBatchRow[] = [
		{ block: 2_200_000, idx: 1, to: POOL, amountWei: 1n },
		{ block: 2_200_000, idx: 2, to: PROJECT, amountWei: 2n },
	]
	const full = withdrawBusinessKey(CL_WITHDRAW_CHAIN_ID, VDR, rows)
	assert.deepEqual(dropRowsUntilFreshKey(rows, CL_WITHDRAW_CHAIN_ID, VDR, () => false), { rows, key: full, dropped: 0 }, 'a free key is kept')
	const oneDropped = dropRowsUntilFreshKey(rows, CL_WITHDRAW_CHAIN_ID, VDR, (k) => k === full)
	assert.equal(oneDropped?.dropped, 1)
	assert.deepEqual(oneDropped?.rows, [rows[0]], 'the last row is left out')
	assert.equal(oneDropped?.key, withdrawBusinessKey(CL_WITHDRAW_CHAIN_ID, VDR, [rows[0]!]))
	const single = withdrawBusinessKey(CL_WITHDRAW_CHAIN_ID, VDR, [rows[0]!])
	assert.equal(dropRowsUntilFreshKey([rows[0]!], CL_WITHDRAW_CHAIN_ID, VDR, (k) => k === single), null, 'a single row whose key is taken gives null')
	assert.equal(dropRowsUntilFreshKey(rows, CL_WITHDRAW_CHAIN_ID, VDR, () => true), null, 'every prefix taken gives null')
})

test('rows of a returned batch sit out of the next batch once, only when other rows wait with them', () => {
	const key = (c: { id: string }) => c.id
	const a = { id: 'a' }
	const b = { id: 'b' }
	const r = { id: 'r' }
	const skip = new Set(['r'])
	assert.deepEqual(selectBatchCandidates([r, a, b], skip, key), { candidates: [a, b], skipped: ['r'] }, 'mixed: the returned row is left out')
	assert.deepEqual(selectBatchCandidates([r], skip, key), { candidates: [r], skipped: [] }, 'only returned rows: nothing is skipped')
	assert.deepEqual(selectBatchCandidates([a, b], skip, key), { candidates: [a, b], skipped: [] }, 'no returned row: nothing is skipped')
	assert.deepEqual(selectBatchCandidates([a, b], new Set(['zz']), key), { candidates: [a, b], skipped: [] }, 'a skipped key that is not a candidate is not consumed')
	assert.deepEqual([...skip], ['r'], 'the set is not changed by the selection')
})

