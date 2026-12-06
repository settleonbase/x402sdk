/**
 * r2.7 B5a: the CL route shape (clRouteShape) decides which CL routes are open. Settle needs guarded settle rules only; batch withdraw needs the
 * canonical batch rule. Every variant below that breaks the canonical form, or adds any other selector, must close the route (both false).
 * Synthetic fixtures only; no network, no keyring.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CL_WITHDRAW_BATCH_SIGNATURE, CL_WITHDRAW_RECIPIENTS, clRouteShape, type ClPolicyRuleShape } from '../src/clAdmission'

const CONTRACT = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const POOL = CL_WITHDRAW_RECIPIENTS[0]!
const PROJECT = CL_WITHDRAW_RECIPIENTS[1]!
const SETTLE = 'settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])'
const WITHDRAW_NATIVE = 'withdrawNative(address,uint256)'
// Synthetic third recipient (0x...dead), not a real account.
const OUTSIDER = '0x000000000000000000000000000000000000dEaD'

function batch(over: Record<string, unknown> = {}): ClPolicyRuleShape {
	return {
		to: CONTRACT, selectors: [CL_WITHDRAW_BATCH_SIGNATURE], maxValueWei: '0', maxGas: 1000000, equalArrays: [0, 1],
		args: { '0': { itemsIn: [POOL, PROJECT], minItems: 1, maxItems: 50 }, '1': { minItems: 1, maxItems: 50 } },
		...over,
	} as ClPolicyRuleShape
}

function settle(over: Record<string, unknown> = {}): ClPolicyRuleShape {
	return { to: CONTRACT, selectors: [SETTLE], maxValueWei: '0', maxGas: 2000000, equalArrays: [0, 1, 2, 3], ...over } as ClPolicyRuleShape
}

const shape = (rules: ClPolicyRuleShape[]) => clRouteShape(rules, CONTRACT)

test('B5a route shape: a settle-only route is guarded and not batch, as before', () => {
	assert.deepEqual(shape([settle()]), { guarded: true, batch: false })
})

test('B5a route shape: the canonical batch rule alone opens the batch route and not the settle route', () => {
	assert.deepEqual(shape([batch()]), { guarded: false, batch: true })
})

test('B5a route shape: settle and the canonical batch rule together open both', () => {
	assert.deepEqual(shape([settle(), batch()]), { guarded: true, batch: true })
})

test('B5a route shape: a single-recipient withdrawNative rule closes the whole route (fail closed)', () => {
	const single = { to: CONTRACT, selectors: [WITHDRAW_NATIVE], maxValueWei: '0', maxGas: 150000 } as ClPolicyRuleShape
	assert.deepEqual(shape([settle(), batch(), single]), { guarded: false, batch: false })
	assert.deepEqual(shape([batch(), single]), { guarded: false, batch: false })
})

test('B5a route shape: a third recipient in itemsIn is not canonical and closes the route', () => {
	const third = batch({ args: { '0': { itemsIn: [POOL, PROJECT, OUTSIDER], minItems: 1, maxItems: 50 }, '1': { minItems: 1, maxItems: 50 } } })
	assert.deepEqual(shape([third]), { guarded: false, batch: false })
	assert.deepEqual(shape([settle(), third]), { guarded: false, batch: false })
})

test('B5a route shape: a recipient list missing either fixed address is not canonical', () => {
	const onlyPool = batch({ args: { '0': { itemsIn: [POOL], minItems: 1, maxItems: 50 }, '1': { minItems: 1, maxItems: 50 } } })
	assert.deepEqual(shape([onlyPool]), { guarded: false, batch: false })
})

test('B5a route shape: a batch rule without equalArrays [0,1] is not canonical (negative control N-c)', () => {
	assert.deepEqual(shape([batch({ equalArrays: undefined })]), { guarded: false, batch: false })
	assert.deepEqual(shape([batch({ equalArrays: [1, 0] })]), { guarded: false, batch: false })
})

test('B5a route shape: a batch rule with a non-zero value cap is not canonical', () => {
	assert.deepEqual(shape([batch({ maxValueWei: '1' })]), { guarded: false, batch: false })
})

test('B5a route shape: a batch rule with no positive gas cap closes the route', () => {
	assert.deepEqual(shape([batch({ maxGas: 0 })]), { guarded: false, batch: false })
	assert.deepEqual(shape([settle(), batch({ maxGas: undefined })]), { guarded: false, batch: false })
})

test('B5a route shape: maxItems above the gas-bounded cap of 50, or missing, is not canonical', () => {
	assert.deepEqual(shape([batch({ args: { '0': { itemsIn: [POOL, PROJECT], minItems: 1, maxItems: 51 }, '1': { minItems: 1, maxItems: 50 } } })]), { guarded: false, batch: false })
	assert.deepEqual(shape([batch({ args: { '0': { itemsIn: [POOL, PROJECT], minItems: 1 }, '1': { minItems: 1, maxItems: 50 } } })]), { guarded: false, batch: false })
})

test('B5a route shape: a batch rule that uses in instead of itemsIn is not canonical', () => {
	const viaIn = batch({ args: { '0': { in: [POOL, PROJECT], minItems: 1, maxItems: 50 }, '1': { minItems: 1, maxItems: 50 } } })
	assert.deepEqual(shape([viaIn]), { guarded: false, batch: false })
})

test('B5a route shape: a rule that mixes the settle and batch selectors is refused', () => {
	const mixed = { to: CONTRACT, selectors: [SETTLE, CL_WITHDRAW_BATCH_SIGNATURE], maxValueWei: '0', maxGas: 1000000 } as ClPolicyRuleShape
	assert.deepEqual(shape([mixed]), { guarded: false, batch: false })
})

test('B5a route shape: any other selector on the same contract closes the route', () => {
	const other = { to: CONTRACT, selectors: ['foo()'], maxValueWei: '0', maxGas: 1000 } as ClPolicyRuleShape
	assert.deepEqual(shape([settle(), other]), { guarded: false, batch: false })
})

test('B5a route shape: rules for other contracts are ignored; no rule on the route gives nothing', () => {
	const elsewhere = { ...batch(), to: '0x648f1a17269627C3d465fEa40b3C229f7CacE5cA' }
	assert.deepEqual(shape([elsewhere]), { guarded: false, batch: false })
	assert.deepEqual(shape([]), { guarded: false, batch: false })
})

test('B5a route shape: a settle rule with no positive gas cap closes the route, as before', () => {
	assert.deepEqual(shape([settle({ maxGas: 0 })]), { guarded: false, batch: false })
})
