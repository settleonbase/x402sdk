import assert from 'node:assert/strict'
import test from 'node:test'
import * as chainAddresses from '../chainAddresses.js'
import { GENESIS_NODE_SEAT_TEST_CODE, GENESIS_NODE_SEAT_TEST_USDC6 } from './genesisSeatTestChannel.js'

// The two constants moved verbatim. Their values, types and the call-site comparison are the same as before the move.

test('the Genesis test-channel code and settle amount keep their values and types', () => {
	assert.equal(GENESIS_NODE_SEAT_TEST_CODE, '332266')
	assert.equal(GENESIS_NODE_SEAT_TEST_USDC6, 4_000_000n)
	assert.equal(typeof GENESIS_NODE_SEAT_TEST_USDC6, 'bigint')
})

test('the call-site comparison of beamioServer still matches a trimmed test code', () => {
	assert.equal(String(' 332266 ').trim() === GENESIS_NODE_SEAT_TEST_CODE, true)
	assert.equal(String('332267').trim() === GENESIS_NODE_SEAT_TEST_CODE, false)
})

test('the constants are no longer exported by the shared chain address module', () => {
	assert.equal('GENESIS_NODE_SEAT_TEST_CODE' in chainAddresses, false)
	assert.equal('GENESIS_NODE_SEAT_TEST_USDC6' in chainAddresses, false)
})
