/**
 * r2.7 B5a (outline v2.1 problem 2): itemsIn checks every element of an address[] input, and eq or in written on an array input is refused when the
 * policy is compiled. Synthetic addresses only. The policy gate runs before any signing: a refused call throws here and never reaches the keyring.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Interface, getAddress, zeroPadValue } from 'ethers'
import { Policy } from '../src/policy'

const CHAIN = 224422
const ROUTE = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const POOL = '0x32bE583C8e778FFfC5107BF34820c2B225336201'
const PROJECT = '0x12621b7b90d2a8b1911eEA9B1755C78D7D213464'
// Synthetic outsider (0x...dead), not a real account.
const OUTSIDER = getAddress(zeroPadValue('0xdead', 20))
const iface = new Interface(['function withdrawNativeBatch(address[] recipients,uint256[] amounts)'])
const lists = { denied: new Set<string>(), registry: new Set<string>() }
const base = { client: 'pay', array: 'PM', chainId: CHAIN, to: ROUTE, value: 0n }

/** One batch rule, with the given argument rules replacing the canonical ones. */
function policyWithArgs(args: Record<string, unknown>): Policy {
	return new Policy({
		version: 1,
		clients: {
			pay: {
				arrays: {
					PM: {
						chains: [CHAIN],
						allow: [{
							to: ROUTE, selectors: ['withdrawNativeBatch(address[],uint256[])'], maxValueWei: '0', maxGas: 1000000, equalArrays: [0, 1], args,
						}],
					},
				},
			},
		},
	} as never)
}

const canonicalArgs = () => ({ '0': { itemsIn: [POOL, PROJECT], minItems: 1, maxItems: 50 }, '1': { minItems: 1, maxItems: 50 } })
const batchData = (recipients: string[], amounts: bigint[]) => iface.encodeFunctionData('withdrawNativeBatch', [recipients, amounts])

test('B5a itemsIn: a batch whose every element is a listed address passes, and reports the batch selector', () => {
	const p = policyWithArgs(canonicalArgs())
	const decision = p.checkCall({ ...base, data: batchData([POOL, PROJECT, POOL], [1n, 2n, 3n]) }, lists)
	assert.equal(decision.method, 'withdrawNativeBatch(address[],uint256[])')
})

test('B5a itemsIn: one outsider element refuses the whole batch, wherever it sits, and names the element', () => {
	const p = policyWithArgs(canonicalArgs())
	assert.throws(() => p.checkCall({ ...base, data: batchData([POOL, OUTSIDER], [1n, 2n]) }, lists), /element 1 not in allowed list/)
	assert.throws(() => p.checkCall({ ...base, data: batchData([OUTSIDER, PROJECT], [1n, 2n]) }, lists), /element 0 not in allowed list/)
})

test('B5a equalArrays: a recipient list and an amount list of different lengths are refused', () => {
	const p = policyWithArgs(canonicalArgs())
	assert.throws(() => p.checkCall({ ...base, data: batchData([POOL, PROJECT], [1n]) }, lists), /same length/)
})

test('B5a compile: eq written on an array input is refused when the policy is built', () => {
	assert.throws(() => policyWithArgs({ '0': { eq: POOL }, '1': { minItems: 1, maxItems: 50 } }), /use itemsIn, eq and in are scalar-only/)
})

test('B5a compile: in written on an array input is refused when the policy is built', () => {
	assert.throws(() => policyWithArgs({ '0': { in: [POOL] }, '1': { minItems: 1, maxItems: 50 } }), /use itemsIn, eq and in are scalar-only/)
})

test('B5a compile: itemsIn on a non-address input is refused', () => {
	assert.throws(() => policyWithArgs({ '0': { itemsIn: [POOL], minItems: 1, maxItems: 50 }, '1': { itemsIn: [POOL] } }), /itemsIn needs an address\[\] input/)
})

test('B5a compile: itemsIn must be a non-empty list of literal addresses (no @-lists)', () => {
	assert.throws(() => policyWithArgs({ '0': { itemsIn: [] }, '1': { minItems: 1, maxItems: 50 } }), /non-empty address list/)
	assert.throws(() => policyWithArgs({ '0': { itemsIn: ['@denied'] }, '1': { minItems: 1, maxItems: 50 } }), /not a literal address/)
})

test('B5a scalar rules are unchanged: eq and in still compile and check on a bool and an address input', () => {
	const epoch = '0x648f1a17269627C3d465fEa40b3C229f7CacE5cA'
	const changeIface = new Interface(['function changeAddressInAdminlist(address,bool)'])
	const denied = '0x5a1ab0000000000000000000000000000000f4f4'
	const p = new Policy({
		version: 1,
		clients: { dl: { arrays: { epochManagre: { chains: [CHAIN], allow: [{ to: epoch, selectors: ['changeAddressInAdminlist(address,bool)'], args: { '0': { in: '@denied' }, '1': { eq: false } } }] } } } },
	} as never)
	const scalarBase = { client: 'dl', array: 'epochManagre', chainId: CHAIN, to: epoch, value: 0n }
	assert.ok(p.checkCall({ ...scalarBase, data: changeIface.encodeFunctionData('changeAddressInAdminlist', [denied, false]) }, { denied: new Set([denied]), registry: new Set<string>() }))
	assert.throws(() => p.checkCall({ ...scalarBase, data: changeIface.encodeFunctionData('changeAddressInAdminlist', [denied, true]) }, { denied: new Set([denied]), registry: new Set<string>() }))
})
