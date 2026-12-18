/**
 * S55 (outline present-s55-outline-r1 第 2 节): the `standby` object of ops status is a pure read of the driver state. Positive cases, the
 * unknown form before the driver exists, the no-leak rule (no key text, no free reason text), and a negative control: a wrong count fails
 * the same assertion, so the test is not vacuous.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { initialStandby, type Fault, type StandbyState } from './clSignerStandby.js'
import { signerStandbyView, standbyClassKey, type SignerStandbyView } from './clSignerStandbyDriver.js'

const WITHDRAW = { lane: 'withdraw' as const, key: null }
const SETTLEMENT = { lane: 'settlement' as const, key: null }
const SECRET = 'SECRETKEY-0xabc123'
const ZERO_MODES = { intakeProbe: 0, paymentHook: 0, statusProbe: 0, lineProofProbe: 0 }

function withObligations(faults: Fault[], entry: StandbyState['entry'], mode: StandbyState['mode']): StandbyState {
	return { ...initialStandby(), entry, mode, obligations: faults }
}

test('standbyClassKey keeps only class and code, and refuses an unknown class or another shape', () => {
	assert.equal(standbyClassKey('class=counted code=-32011 reason=none'), 'counted/-32011')
	assert.equal(standbyClassKey('class=wait code=none reason=' + SECRET), 'wait/none')
	assert.equal(standbyClassKey('class=bogus code=5 reason=x'), 'other')
	assert.equal(standbyClassKey('readiness unreadable: ' + SECRET), 'other')
	assert.equal(standbyClassKey('class=counted code=abc reason=x'), 'other')
})

test('before the driver is built the standby is unknown, never a zero', () => {
	assert.deepEqual(signerStandbyView(null, false), { internal: null, reason: 'runtime_not_started' })
	assert.deepEqual(signerStandbyView(null, true), { internal: null, reason: 'runtime_not_started' })
})

test('an empty running standby reports no fault and does not block the flush', () => {
	assert.deepEqual(signerStandbyView(initialStandby(), false), {
		internal: false,
		entry: 'none',
		mode: 'running',
		obligations: { count: 0, byMode: { ...ZERO_MODES }, byLane: { withdraw: 0, settlement: 0 }, byClass: {} },
		blocksFlush: false,
	})
})

test('a pending standby with obligations counts them by mode, lane and class, and passes blocksFlush through', () => {
	const faults: Fault[] = [
		{ mode: 'intakeProbe', target: WITHDRAW, reason: 'class=counted code=-32011 reason=none' },
		{ mode: 'intakeProbe', target: WITHDRAW, reason: 'class=counted code=-32011 reason=' + SECRET },
		{ mode: 'statusProbe', target: SETTLEMENT, reason: 'class=wait code=none reason=ok' },
		{ mode: 'paymentHook', target: { lane: 'settlement', key: SECRET }, reason: 'class=signer_at_once code=-32601 reason=x' },
		{ mode: 'lineProofProbe', target: WITHDRAW, reason: 'garbage ' + SECRET },
		{ mode: 'intakeProbe', target: WITHDRAW, reason: 'class=bogus_cat code=5 reason=x' },
		{ mode: 'statusProbe', target: WITHDRAW, reason: 'readiness unreadable: ' + SECRET },
	]
	const view = signerStandbyView(withObligations(faults, 'pending', 'intakeProbe'), true)
	assert.deepEqual(view, {
		internal: true,
		entry: 'pending',
		mode: 'intakeProbe',
		obligations: {
			count: 7,
			byMode: { intakeProbe: 3, paymentHook: 1, statusProbe: 2, lineProofProbe: 1 },
			byLane: { withdraw: 5, settlement: 2 },
			byClass: { 'counted/-32011': 2, 'wait/none': 1, 'signer_at_once/-32601': 1, other: 3 },
		},
		blocksFlush: true,
	})
	assert.equal(JSON.stringify(view).includes(SECRET), false, 'no key text, no free reason text')
})

test('a ready standby reports internal and the entry as ready', () => {
	const view = signerStandbyView(withObligations([], 'ready', 'running'), false) as SignerStandbyView
	assert.equal(view.internal, true)
	assert.equal(view.entry, 'ready')
})

test('negative control: a wrong count fails the same assertion', () => {
	const view = signerStandbyView(withObligations([{ mode: 'statusProbe', target: WITHDRAW, reason: 'class=wait code=none reason=x' }], 'pending', 'statusProbe'), false) as SignerStandbyView
	const broken = { ...view, obligations: { ...view.obligations, count: view.obligations.count + 1 } }
	assert.throws(() => assert.deepEqual(broken.obligations.count, 1), /AssertionError|expected|actual/)
	assert.equal(view.obligations.count, 1)
})
