/**
 * Per-block 4 CNET admission (clBlockCap.ts), pure cases. Decisions depend on the block alone, so a shuffled input, a
 * rescan and a different route give the same answer. Mutation notes name the line that the case kills.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { CL_BLOCK_CAP_ROW_MAX_WEI, blockCapAdmit, blockCapAdmittedIndexes, type BlockCapRow } from './clBlockCap'

const CNET = 10n ** 18n
const CAP = 4n * CNET

function rows(amounts: bigint[], firstIndex = 1): BlockCapRow[] {
	return amounts.map((amountWei, i) => ({ withdrawalIndex: firstIndex + i, amountWei }))
}

function admittedIndexes(rs: BlockCapRow[]): number[] {
	return blockCapAdmit(rs)
		.filter((d) => d.admitted)
		.map((d) => d.withdrawalIndex)
}

test('twelve rows of 0.4 CNET: the first ten are admitted (4.0 exactly), the eleventh and twelfth are block_cap', () => {
	const r = rows(Array(12).fill((4n * CNET) / 10n))
	const d = blockCapAdmit(r)
	assert.deepEqual(
		d.map((x) => x.admitted),
		[true, true, true, true, true, true, true, true, true, true, false, false]
	)
	assert.equal(d.filter((x) => x.counted).length, 10)
	// MUTATION kill: dropping the cut (admitting every row) would admit the eleventh and twelfth rows.
})

test('exactly 4.0 CNET is admitted; one wei more is refused at the cut', () => {
	const exact = blockCapAdmit(rows([CNET, CNET, CNET, CNET]))
	assert.ok(exact.every((x) => x.admitted), 'four rows of one CNET sum to exactly the cap and are all admitted')
	const under = blockCapAdmit(rows([CNET, CNET, CNET, CNET - 1n]))
	assert.ok(under.every((x) => x.admitted), 'a sum one wei below the cap is admitted')
	const plusOneWei = blockCapAdmit(rows([CNET, CNET, CNET, CNET, 1n]))
	assert.deepEqual(
		plusOneWei.map((x) => x.admitted),
		[true, true, true, true, false],
		'the fifth row takes the total one wei above the cap and is refused'
	)
	// MUTATION kill: using >= instead of > at the cap admits nothing at exactly 4.0 and would fail the first assertion.
})

test('rows above 1 CNET never count and never move the cut; their own route decides them', () => {
	const big = CNET + 1n
	const d = blockCapAdmit(rows([big, CNET, CNET, CNET, CNET, big]))
	// The two big rows are not counted: the four 1 CNET rows fill the cap exactly and all stay admitted.
	assert.deepEqual(
		d.map((x) => x.admitted),
		[true, true, true, true, true, true],
		'a row above 1 CNET is not counted, so it cannot push a later row over the cap'
	)
	assert.equal(d.filter((x) => x.counted).length, 4)
	// MUTATION kill: counting the big rows would cut the fourth 1 CNET row.
})

test('a zero row before the cut is not a cut point; after the cut every row is block_cap (prefix rule), big or small', () => {
	// Indexes 1..8: 1, 0, 1, 1, 1, 1 (the cut), then 2 CNET and 100 wei.
	const d = blockCapAdmit(rows([CNET, 0n, CNET, CNET, CNET, CNET, 2n * CNET, 100n]))
	assert.deepEqual(
		d.map((x) => x.admitted),
		[true, true, true, true, true, false, false, false],
		'the zero row at index 2 is not counted and does not cut; the fifth counted row would take the total past the cap'
	)
	// A later small row does not fill the gap left by the cut: 100 wei after the cut is refused, as is the 2 CNET row.
	assert.equal(d[6]!.admitted, false, 'after the cut, a row above 1 CNET is block_cap as well')
	assert.equal(d[7]!.admitted, false, 'a small row after the cut does not fill the gap')
})

test('input order does not matter: the decision follows withdrawalIndex, so a shuffled or rescanned block gives the same set', () => {
	const base = rows(Array(12).fill((4n * CNET) / 10n), 10)
	const shuffled = [...base].reverse()
	assert.deepEqual(admittedIndexes(base), admittedIndexes(shuffled))
	assert.deepEqual(admittedIndexes(base), Array.from({ length: 10 }, (_, i) => 10 + i))
})

test('the indexed map agrees with the decision list', () => {
	const m = blockCapAdmittedIndexes(rows([CNET, CNET, CNET, CNET, CNET]))
	assert.equal(m.get(1), true)
	assert.equal(m.get(4), true)
	assert.equal(m.get(5), false)
	assert.equal(m.get(99), undefined, 'a row outside the block set has no decision')
})

test('a duplicate withdrawalIndex in one block is refused, never admitted twice', () => {
	assert.throws(() => blockCapAdmit([{ withdrawalIndex: 3, amountWei: 1n }, { withdrawalIndex: 3, amountWei: 2n }]), /BLOCK_CAP_DUPLICATE_WITHDRAWAL_INDEX/)
})

test('the row ceiling constant is one CNET and the cap is four', () => {
	assert.equal(CL_BLOCK_CAP_ROW_MAX_WEI, CNET)
	assert.equal(CAP, 4n * CNET)
})
