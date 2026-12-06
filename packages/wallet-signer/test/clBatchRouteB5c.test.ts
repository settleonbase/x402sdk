/**
 * r2.7 B5c route-level coverage. The batch selector on the CL VDR is a unified CL target, so STOP, replay and the plain-send refusal see it. The
 * single-recipient withdrawNative stays a unified target and is still refused. The CL policy fragment in deploy/ is the canonical batch rule and
 * carries no single-recipient rule.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Interface, id } from 'ethers'
import { CL_CHAIN_ID, CL_WITHDRAW_BATCH_SIGNATURE, clRouteShape, isClWithdrawBatchCall, isUnifiedClTarget } from '../src/clAdmission'

const VDR = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const OUTSIDE = '0x000000000000000000000000000000000000dead'
const batch = new Interface(['function withdrawNativeBatch(address[] recipients,uint256[] amounts)'])
const single = new Interface(['function withdrawNative(address to,uint256 amount)'])
const guarded = new Interface(['function settleNodeRewardsGuarded(uint256[] guardianIds,uint256[] amounts,bytes32[] eventKeys,address[] expectedBeneficiaries)'])
const batchData = batch.encodeFunctionData('withdrawNativeBatch', [[], []])
const singleData = single.encodeFunctionData('withdrawNative', [OUTSIDE, 1n])
const settleData = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[], [], [], []])

test('B5c: the batch selector on the CL VDR is a unified CL target, so STOP, replay and plain sends see it', () => {
	assert.equal(CL_WITHDRAW_BATCH_SIGNATURE, 'withdrawNativeBatch(address[],uint256[])')
	assert.equal(isClWithdrawBatchCall(CL_CHAIN_ID, VDR, batchData), true)
	assert.equal(isUnifiedClTarget(CL_CHAIN_ID, VDR, batchData), true)
	// Matching is case-insensitive on the address and the selector.
	assert.equal(isUnifiedClTarget(CL_CHAIN_ID, VDR.toLowerCase(), batchData.toUpperCase().replace('0X', '0x')), true)
})

test('B5c: the batch selector is not a CL target on another chain or another contract', () => {
	assert.equal(isClWithdrawBatchCall(1, VDR, batchData), false)
	assert.equal(isUnifiedClTarget(1, VDR, batchData), false)
	assert.equal(isClWithdrawBatchCall(CL_CHAIN_ID, OUTSIDE, batchData), false)
	assert.equal(isUnifiedClTarget(CL_CHAIN_ID, OUTSIDE, batchData), false)
})

test('B5c: the single-recipient withdrawNative stays a unified target and is still refused (not released by B5c)', () => {
	assert.equal(isClWithdrawBatchCall(CL_CHAIN_ID, VDR, singleData), false)
	assert.equal(isUnifiedClTarget(CL_CHAIN_ID, VDR, singleData), true)
	assert.equal(isUnifiedClTarget(CL_CHAIN_ID, VDR, id('withdrawNative(address,uint256)').slice(0, 10)), true)
})

test('B5c: an ordinary guarded settlement is still a unified target', () => {
	assert.equal(isClWithdrawBatchCall(CL_CHAIN_ID, VDR, settleData), false)
	assert.equal(isUnifiedClTarget(CL_CHAIN_ID, VDR, settleData), true)
})

test('B5c: the CL policy fragment in deploy/ is the canonical batch rule and carries no single-recipient rule', () => {
	// The compiled test lives in dist/test, so the package root is two levels up.
	const fragment = JSON.parse(readFileSync(join(__dirname, '..', '..', 'deploy', 'cl-vdr-payout', 'policy.fragment.json'), 'utf8')) as {
		'vdr-payout': { arrays: Record<string, { chains: number[]; allow: { to: string; selectors: string[]; maxGas: number; maxValueWei: string; equalArrays: number[]; args: Record<string, { itemsIn?: string[]; minItems: number; maxItems: number }> }[] }> }
	}
	const grant = fragment['vdr-payout'].arrays['beamio_vdr_payout']!
	assert.deepEqual(grant.chains, [CL_CHAIN_ID])
	assert.equal(grant.allow.length, 1, 'one rule only')
	const shape = clRouteShape(grant.allow, VDR)
	assert.deepEqual(shape, { guarded: false, batch: true }, 'the route is the canonical batch shape')
	const rule = grant.allow[0]!
	assert.deepEqual(rule.selectors, [CL_WITHDRAW_BATCH_SIGNATURE])
	assert.equal(rule.maxValueWei, '0')
	assert.deepEqual(rule.equalArrays, [0, 1])
	assert.equal(rule.args['0']!.maxItems, 50)
	assert.equal(rule.args['0']!.itemsIn?.length, 2)
	assert.equal(JSON.stringify(fragment).includes('withdrawNative(address,uint256)'), false, 'no single-recipient selector')
})
