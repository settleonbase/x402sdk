/**
 * S53-A r3: standbyCounts (clSignerStandbyDriver.ts:231) is the read-only decision-log accessor. Positive case plus a negative control:
 * a deliberately wrong accessor must make the same assertion fail, so the test is not vacuous.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { initialStandby, type Fault, type StandbyState } from './clSignerStandby.js'
import { standbyCounts } from './clSignerStandbyDriver.js'

const TARGET = { lane: 'pool', kind: 'intake', id: 'x' } as unknown as Fault extends { target: infer T } ? T : never

function withObligations(faults: Fault[], mode: StandbyState['mode'] = 'intakeProbe'): StandbyState {
	return { ...initialStandby(), mode, obligations: faults }
}

function expectCounts(actual: { mode: string; obligations: number; byMode: Record<string, number> }, mode: string, obligations: number, byMode: Record<string, number>): void {
	assert.equal(actual.mode, mode)
	assert.equal(actual.obligations, obligations)
	assert.deepEqual({ ...actual.byMode }, byMode)
}

const ZERO = { running: 0, intakeProbe: 0, paymentHook: 0, statusProbe: 0, lineProofProbe: 0 }

test('standbyCounts: an empty standby reports running with zero obligations in every mode', () => {
	expectCounts(standbyCounts(initialStandby()), 'running', 0, ZERO)
})

test('standbyCounts positive: two intake faults and one payment-hook fault count per mode and in total', () => {
	const faults: Fault[] = [
		{ mode: 'intakeProbe', target: TARGET, reason: 'r1' },
		{ mode: 'intakeProbe', target: TARGET, reason: 'r2' },
		{ mode: 'paymentHook', target: { ...TARGET } as never, reason: 'r3' },
	]
	expectCounts(standbyCounts(withObligations(faults, 'paymentHook')), 'paymentHook', 3, { ...ZERO, intakeProbe: 2, paymentHook: 1 })
})

test('standbyCounts negative control: a wrong accessor (total off by one) fails the same assertion', () => {
	const faults: Fault[] = [{ mode: 'statusProbe', target: TARGET, reason: 'r1' }]
	const real = standbyCounts(withObligations(faults, 'statusProbe'))
	const broken = { ...real, obligations: real.obligations + 1 }
	assert.throws(() => expectCounts(broken, 'statusProbe', 1, { ...ZERO, statusProbe: 1 }), /AssertionError|expected|actual/)
})

test('standbyCounts negative control: a per-mode miscount fails the same assertion', () => {
	const faults: Fault[] = [{ mode: 'lineProofProbe', target: TARGET, reason: 'r1' }]
	const real = standbyCounts(withObligations(faults, 'lineProofProbe'))
	const broken = { ...real, byMode: { ...real.byMode, lineProofProbe: 0, running: 1 } }
	assert.throws(() => expectCounts(broken, 'lineProofProbe', 1, { ...ZERO, lineProofProbe: 1 }))
})
