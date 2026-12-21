import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Interface, Wallet, getAddress } from 'ethers'
import { isFixedClPoolGrant, CL_POOL_CHAIN_ID } from '../src/clSignerPool'
import type { SendRequest } from '../src/txManager'

const VDR = new Interface(['function addRedeemAdmin(address)'])
const CONTRACT = getAddress('0xc71e246DD78B37C2fABc905D340932F28F503433')
const PM = Wallet.createRandom().address
const TARGET = Wallet.createRandom().address

function baseGrant(overrides: Partial<SendRequest> = {}): SendRequest {
	const data = VDR.encodeFunctionData('addRedeemAdmin', [TARGET])
	return {
		client: 'cl-pool-redeem-admin',
		method: 'clPool.addRedeemAdmin',
		array: 'PM',
		chainId: CL_POOL_CHAIN_ID,
		to: CONTRACT,
		from: PM,
		candidates: [PM],
		data,
		value: 0n,
		idempotencyKey: `cl-redeem-admin:${CL_POOL_CHAIN_ID}:${CONTRACT.toLowerCase()}:${TARGET.toLowerCase()}`,
		gasLimit: 100_000n,
		maxGas: 150_000n,
		maxInflightPerKey: 1,
		maxGasPriceWei: 30_000_000n,
		skipSimulation: false,
		clPoolGrantCandidate: TARGET,
		...overrides,
	}
}

test('fixed CL pool grant accepts gasLimit within 150000 and rejects above', () => {
	assert.equal(isFixedClPoolGrant(baseGrant({ gasLimit: 150_000n }), PM, CONTRACT), true)
	assert.equal(isFixedClPoolGrant(baseGrant({ gasLimit: 150_001n }), PM, CONTRACT), false)
	assert.equal(isFixedClPoolGrant(baseGrant({ maxGas: 150_001n }), PM, CONTRACT), false)
})

test('wrong selector, contract, or non-pool HD target shape is refused', () => {
	const other = Wallet.createRandom().address
	assert.equal(isFixedClPoolGrant(baseGrant({ to: other }), PM, CONTRACT), false)
	assert.equal(isFixedClPoolGrant(baseGrant({ data: '0xdeadbeef' }), PM, CONTRACT), false)
	assert.equal(isFixedClPoolGrant(baseGrant({ value: 1n }), PM, CONTRACT), false)
	assert.equal(isFixedClPoolGrant(baseGrant({ clPoolGrantCandidate: PM }), PM, CONTRACT), false)
	assert.equal(isFixedClPoolGrant(baseGrant(), PM, other), false)
})

test('gas price must be present, positive, and within the configured cap', () => {
	assert.equal(isFixedClPoolGrant(baseGrant({ maxGasPriceWei: undefined }), PM, CONTRACT), false)
	assert.equal(isFixedClPoolGrant(baseGrant({ maxGasPriceWei: 0n }), PM, CONTRACT), false)
	assert.equal(isFixedClPoolGrant(baseGrant({ maxGasPriceWei: 30_000_000n }), PM, CONTRACT), true)
	assert.equal(isFixedClPoolGrant(baseGrant({ maxGasPriceWei: 30_000_001n }), PM, CONTRACT), false)
})
