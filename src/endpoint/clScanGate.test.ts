import assert from 'node:assert/strict'
import test from 'node:test'
import { followPauseReason, scanPauseReason } from './clScanGate.js'

test('STOP pauses scans whatever the guardian state', () => {
	assert.equal(scanPauseReason({ stop: true, guardianReady: true }), 'stop')
	assert.equal(scanPauseReason({ stop: true, guardianReady: false }), 'stop')
})

test('an unready guardian pauses scans as a fault standby', () => {
	assert.equal(scanPauseReason({ stop: false, guardianReady: false }), 'guardian_not_ready')
})

test('with no STOP and a ready guardian the scans run', () => {
	assert.equal(scanPauseReason({ stop: false, guardianReady: true }), null)
})

test('a signer fault standby pauses scans; a gas standby is not an input and does not', () => {
	assert.equal(scanPauseReason({ stop: false, guardianReady: true, signerFaultStandby: true }), 'signer_fault_standby')
	assert.equal(scanPauseReason({ stop: false, guardianReady: true, signerFaultStandby: false }), null)
})

test('the follow pauses under STOP and under a signer fault standby, and runs otherwise', () => {
	assert.equal(followPauseReason({ stop: true, signerFaultStandby: false }), 'stop')
	assert.equal(followPauseReason({ stop: false, signerFaultStandby: true }), 'signer_fault_standby')
	assert.equal(followPauseReason({ stop: false, signerFaultStandby: false }), null)
})
