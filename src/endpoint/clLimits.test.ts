import assert from 'node:assert/strict'
import test from 'node:test'
import { CL_SOURCE_BLOCK_CAP_WEI } from './clLimits'
import * as limits from './clLimits'

test('the only payout limit is the 4 CNET per-block cap, and no per-row limit is exported', () => {
	assert.equal(CL_SOURCE_BLOCK_CAP_WEI, 4000000000000000000n)
	assert.equal('CL_REWARD_MAX_WEI' in limits, false)
})
