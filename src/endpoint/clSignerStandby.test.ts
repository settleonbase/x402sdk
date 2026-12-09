import assert from 'node:assert/strict'
import test from 'node:test'
import {
	initialStandby,
	reduceStandby,
	type Fault,
	type ParentRef,
	type StandbyAction,
	type StandbyState,
} from './clSignerStandby.js'

function reduce(state: StandbyState, event: Parameters<typeof reduceStandby>[1], nowMs: number) {
	if (event.type === 'probeResult') {
		const active = activeTicket(state)
		if (active?.phase === 'authorized' && active.ticket.epoch === event.epoch &&
			active.ticket.attemptId === event.attemptId && active.ticket.mode === event.fault.mode &&
			active.ticket.lane === event.fault.target.lane && active.ticket.key === event.fault.target.key) {
			state = reduceStandby(state, {
				type: 'probeStarted', epoch: event.epoch, attemptId: event.attemptId, fault: event.fault,
			}, nowMs).state
		}
	}
	return reduceStandby(state, event, nowMs)
}

function reduceWithNewEvent(
	state: StandbyState,
	event: unknown,
	nowMs: number,
): ReturnType<typeof reduceStandby> {
	const result = reduceStandby(state, event as Parameters<typeof reduceStandby>[1], nowMs)
	assert.ok(result, 'the reducer must handle the physical probe lifecycle event')
	return result
}

function copyRuns(runs: StandbyState['runs']): StandbyState['runs'] {
	return new Map([...runs].map(([id, run]) => [id, { ...run }]))
}

function busyFor(state: StandbyState, target: { lane: 'withdraw' | 'settlement'; key: string | null }):
	{ since: number; alerted: boolean; target: { lane: 'withdraw' | 'settlement'; key: string | null } } | undefined {
	for (const record of state.busy.values()) {
		if (record.target.lane === target.lane) return record
	}
	return undefined
}

function runKey(
	kind: 'send_failed' | 'cannot_pay' | 'status_read_failed',
	target: { lane: 'withdraw' | 'settlement'; key: string | null },
): string {
	return JSON.stringify([kind, target.lane, target.key])
}

function activeTicket(state: StandbyState): {
	ticket: { epoch: number; attemptId: number; mode: string; lane: string; key: string | null }
	phase: string
	revoked?: boolean
} | null | undefined {
	return (state as StandbyState & {
		activeTicket?: {
			ticket: { epoch: number; attemptId: number; mode: string; lane: string; key: string | null }
			phase: string
			revoked?: boolean
		} | null
	}).activeTicket
}

function faultReady(fault: Fault, nowMs: number): StandbyState {
	const pending = reduceStandby(initialStandby(), { type: 'fault', fault }, nowMs)
	return reduceStandby(pending.state, { type: 'entryCommitted', epoch: pending.state.epoch }, nowMs + 1).state
}

function issueProbe(state: StandbyState, nowMs: number): { state: StandbyState; action: Extract<StandbyAction, { type: 'probe' }> } {
	const issued = reduceStandby(state, { type: 'tick', permitted: true }, nowMs)
	const action = issued.actions[0]
	if (action?.type !== 'probe') assert.fail('a due standby obligation must receive a probe ticket')
	return { state: issued.state, action }
}

function resolveStartedProbe(
	state: StandbyState,
	action: Extract<StandbyAction, { type: 'probe' }>,
	result: 'accepted' | 'busy' | 'returned' | 'trusted_ready' | 'line_clear' | 'wait',
	nowMs: number,
) {
	const started = reduceStandby(state, {
		type: 'probeStarted', epoch: action.epoch, attemptId: action.attemptId, fault: action.fault,
	}, nowMs)
	return reduceStandby(started.state, {
		type: 'probeResult', epoch: action.epoch, attemptId: action.attemptId, fault: action.fault, result,
	}, nowMs)
}

test('a lane-level readiness success breaks the counted run of its lane', () => {
	const laneTarget = { lane: 'settlement' as const, key: null }
	let state = reduce(initialStandby(), { type: 'failure', target: laneTarget, kind: 'send_failed', reason: 'one' }, 0).state
	state = reduce(state, { type: 'failure', target: laneTarget, kind: 'send_failed', reason: 'two' }, 10_000).state
	state = reduce(state, { type: 'trustedRead', target: laneTarget }, 15_000).state
	state = reduce(state, { type: 'failure', target: laneTarget, kind: 'send_failed', reason: 'three' }, 20_000).state
	assert.equal(state.mode, 'running', 'the lane-level success ends the run: the third failure starts a new one')
	assert.equal(state.runs.get(runKey('send_failed', laneTarget))?.count, 1)

	let control = reduce(initialStandby(), { type: 'failure', target: laneTarget, kind: 'send_failed', reason: 'one' }, 0).state
	control = reduce(control, { type: 'failure', target: laneTarget, kind: 'send_failed', reason: 'two' }, 10_000).state
	control = reduce(control, { type: 'failure', target: laneTarget, kind: 'send_failed', reason: 'three' }, 20_000).state
	assert.equal(control.entry, 'pending', 'without a lane-level success three counted failures a counted interval apart enter standby')
})

test('busy is neutral and acceptance clears the intake run', () => {
	const target: ParentRef = { lane: 'withdraw', key: 'withdraw-a' }

	for (const [kind, key] of [
		['send_failed', 'send-a'],
		['cannot_pay', 'cannot-a'],
		['status_read_failed', 'status-a'],
	] as const) {
		const currentTarget = { lane: 'withdraw' as const, key }
		const newStandby = initialStandby()
		let state = reduce(newStandby, {
			type: 'failure', target: currentTarget, kind, reason: 'first',
		}, 0).state
		assert.deepEqual(state.runs.get(runKey(kind, currentTarget)), { count: 1, nextAt: 10_000 })
		assert.equal(state.mode, 'running', 'the first failure does not enter standby')
		assert.deepEqual(reduce(state, { type: 'tick', permitted: true }, 0).actions, [], 'the first failure emits no entry action')
		state = reduce(state, { type: 'failure', target: currentTarget, kind, reason: 'too soon' }, 9_999).state
		assert.deepEqual(state.runs.get(runKey(kind, currentTarget)), { count: 1, nextAt: 10_000 })
		assert.equal(state.mode, 'running', 'the second early failure remains running')
		assert.deepEqual(reduce(state, { type: 'tick', permitted: true }, 9_999).actions, [], 'the second early failure emits no entry action')
		state = reduce(state, { type: 'failure', target: currentTarget, kind, reason: 'second' }, 10_000).state
		assert.deepEqual(state.runs.get(runKey(kind, currentTarget)), { count: 2, nextAt: 20_000 })
		state = reduce(state, { type: 'failure', target: currentTarget, kind, reason: 'early third' }, 19_999).state
		assert.equal(state.runs.get(runKey(kind, currentTarget))?.count, 2)
		const third = reduce(state, { type: 'failure', target: currentTarget, kind, reason: 'third' }, 20_000)
		assert.equal(third.state.runs.get(runKey(kind, currentTarget))?.count, 3)
		assert.equal(third.state.mode, kind === 'status_read_failed' ? 'statusProbe' : 'intakeProbe')
		assert.equal(third.state.entry, 'pending')
	}

	const readA: ParentRef = { lane: 'withdraw', key: 'read-a' }
	const readB: ParentRef = { lane: 'settlement', key: 'read-b' }
	let readRuns = initialStandby()
	readRuns = reduce(readRuns, { type: 'failure', target: readA, kind: 'status_read_failed', reason: 'read A one' }, 0).state
	readRuns = reduce(readRuns, { type: 'failure', target: readA, kind: 'status_read_failed', reason: 'read A two' }, 10_000).state
	readRuns = reduce(readRuns, { type: 'failure', target: readB, kind: 'status_read_failed', reason: 'read B one' }, 1).state
	readRuns = reduce(readRuns, { type: 'failure', target: readB, kind: 'status_read_failed', reason: 'read B two' }, 10_001).state
	assert.equal(readRuns.mode, 'running', 'different parent read failures cannot combine into one standby threshold')
	readRuns = reduce(readRuns, { type: 'trustedRead', target: readA }, 10_002).state
	assert.equal(readRuns.runs.has(runKey('status_read_failed', readA)), false, 'a relevant trusted read clears its own read-failure run')
	assert.deepEqual(readRuns.runs.get(runKey('status_read_failed', readB)), { count: 2, nextAt: 20_001 })

	const sameLaneA: ParentRef = { lane: 'settlement', key: 'same-lane-a' }
	const sameLaneB: ParentRef = { lane: 'settlement', key: 'same-lane-b' }
	let sameLaneRuns = initialStandby()
	sameLaneRuns = reduce(sameLaneRuns, { type: 'failure', target: sameLaneA, kind: 'send_failed', reason: 'A1' }, 0).state
	sameLaneRuns = reduce(sameLaneRuns, { type: 'failure', target: sameLaneA, kind: 'send_failed', reason: 'A2' }, 10_000).state
	sameLaneRuns = reduce(sameLaneRuns, { type: 'failure', target: sameLaneB, kind: 'send_failed', reason: 'B1' }, 1).state
	sameLaneRuns = reduce(sameLaneRuns, { type: 'failure', target: sameLaneB, kind: 'send_failed', reason: 'B2' }, 10_001).state
	assert.equal(sameLaneRuns.mode, 'running', 'different parents in the same lane cannot combine failure runs')
	assert.equal(sameLaneRuns.runs.get(runKey('send_failed', sameLaneA))?.count, 2)
	assert.equal(sameLaneRuns.runs.get(runKey('send_failed', sameLaneB))?.count, 2)

	let busyState = initialStandby()
	busyState = reduceWithNewEvent(busyState, { type: 'busy', target }, 0).state
	busyState = reduce(busyState, { type: 'failure', target, kind: 'send_failed', reason: 'first' }, 590_000).state
	const copiedRuns = copyRuns(busyState.runs)
	busyState = reduce(busyState, {
		type: 'trustedRead', target: { lane: 'withdraw', key: 'unrelated' },
	}, 590_001).state
	busyState = reduce(busyState, {
		type: 'terminalFailures', parent: { lane: 'settlement', key: 'unrelated-parent' }, hashes: ['h1'],
	}, 590_002).state
	busyState = reduce(busyState, {
		type: 'parentCommitted', parent: { lane: 'withdraw', key: 'unrelated' },
	}, 590_003).state
	busyState = reduce(busyState, { type: 'entryCommitted', epoch: 99 }, 590_004).state
	busyState = reduce(busyState, {
		type: 'failure', target, kind: 'send_failed', reason: 'ignored before nextAt',
	}, 599_999).state
	assert.deepEqual(busyState.runs, copiedRuns, 'unrelated observations and an ignored early failure do not alter the busy snapshot')
	assert.deepEqual(busyFor(busyState, target), { since: 0, alerted: false, target })
	assert.deepEqual(reduceWithNewEvent(busyState, { type: 'busy', target }, 599_999).actions, [], 'busy is not alerted before ten minutes')
	const tenMinuteBusy = reduceWithNewEvent(busyState, { type: 'busy', target }, 600_000)
	assert.deepEqual(tenMinuteBusy.actions, [{ type: 'alert', code: 'busy_ten_minutes' }])
	busyState = tenMinuteBusy.state
	assert.deepEqual(reduceWithNewEvent(busyState, { type: 'busy', target }, 610_000).actions, [], 'one continuous busy period alerts once')
	busyState = reduce(busyState, { type: 'accepted', target }, 610_001).state
	assert.equal(busyFor(busyState, target), undefined, 'a related acceptance ends the busy period')
	busyState = reduceWithNewEvent(busyState, { type: 'busy', target }, 700_000).state
	assert.deepEqual(reduceWithNewEvent(busyState, { type: 'busy', target }, 1_300_000).actions, [
		{ type: 'alert', code: 'busy_ten_minutes' },
	], 'a new busy period can alert again')

	let state = initialStandby()
	state = reduce(state, { type: 'failure', target, kind: 'send_failed', reason: 'first' }, 0).state
	state = reduceWithNewEvent(state, { type: 'busy', target }, 1).state
	const runsBeforeBusy = copyRuns(state.runs)
	state = reduceWithNewEvent(state, { type: 'busy', target }, 9_999).state
	assert.deepEqual(state.runs, runsBeforeBusy, 'busy does not increment or clear the failure run')
	state = reduce(state, { type: 'failure', target, kind: 'send_failed', reason: 'second' }, 10_000).state
	assert.deepEqual(state.runs.get(runKey('send_failed', target)), { count: 2, nextAt: 20_000 })
	state = reduce(state, { type: 'failure', target, kind: 'cannot_pay', reason: 'first cannot-pay' }, 10_000).state
	assert.deepEqual(state.runs.get(runKey('cannot_pay', target)), { count: 1, nextAt: 20_000 })
	const noKeyWithdraw = { lane: 'withdraw' as const, key: null }
	state = reduce(state, {
		type: 'failure', target: noKeyWithdraw, kind: 'cannot_pay', reason: 'ready not known',
	}, 10_000).state
	assert.equal(state.runs.has(runKey('cannot_pay', noKeyWithdraw)), true)
	state = reduce(state, { type: 'accepted', target }, 10_001).state
	assert.equal(state.runs.has(runKey('send_failed', target)), false)
	assert.equal(state.runs.has(runKey('cannot_pay', target)), false)
	assert.equal(state.runs.has(runKey('cannot_pay', noKeyWithdraw)), false)
	assert.equal(busyFor(state, target), undefined)

	state = reduce(state, { type: 'failure', target, kind: 'send_failed', reason: 'first' }, 700_000).state
	state = reduce(state, { type: 'failure', target, kind: 'send_failed', reason: 'second' }, 710_000).state
	const third = reduce(state, { type: 'failure', target, kind: 'send_failed', reason: 'third' }, 720_000)
	assert.equal(third.state.mode, 'intakeProbe')
	assert.equal(third.state.entry, 'pending')
	assert.deepEqual(third.actions, [{ type: 'enter', epoch: third.state.epoch }])
	const busyBeforeEntry = reduceWithNewEvent(third.state, { type: 'busy', target }, 720_000).state

	state = reduce(busyBeforeEntry, { type: 'entryCommitted', epoch: busyBeforeEntry.epoch + 1 }, 720_001).state
	assert.equal(state.entry, 'pending', 'a different epoch cannot commit standby entry')
	state = reduce(state, { type: 'entryCommitted', epoch: state.epoch }, 720_002).state
	assert.equal(state.entry, 'ready')
	assert.deepEqual(busyFor(state, target), { since: 720_000, alerted: false, target }, 'a real entry commit does not end an unrelated busy period')
	assert.deepEqual(reduce(state, { type: 'tick', permitted: true }, 779_999).actions, [])
	assert.deepEqual(reduce(state, { type: 'tick', permitted: false }, 780_000).actions, [], 'a business stop blocks the due probe')
	const due = reduce(state, { type: 'tick', permitted: true }, 780_000)
	assert.equal(due.actions[0]?.type, 'probe')
	if (due.actions[0]?.type !== 'probe') assert.fail('a due intake probe must be emitted')
	assert.deepEqual(due.actions[0].fault, { mode: 'intakeProbe', target, reason: 'third' })
	const started = reduceWithNewEvent(due.state, {
		type: 'probeStarted', epoch: due.actions[0].epoch,
		attemptId: due.actions[0].attemptId, fault: due.actions[0].fault,
	}, 780_000)
	assert.equal(activeTicket(started.state)?.phase, 'started')
	assert.deepEqual(activeTicket(started.state)?.ticket, {
		epoch: due.actions[0].epoch,
		attemptId: due.actions[0].attemptId,
		mode: 'intakeProbe',
		lane: 'withdraw',
		key: 'withdraw-a',
	})
	const result = reduce(started.state, {
		type: 'probeResult',
		epoch: due.actions[0].epoch,
		attemptId: due.actions[0].attemptId,
		fault: due.actions[0].fault,
		result: 'busy',
	}, 780_001)
	assert.equal(result.state.mode, 'running', 'busy is a valid neutral intake-probe exit')
	assert.equal(result.state.inFlight, false, 'the physical request releases its ticket only when the result arrives')
	assert.equal(activeTicket(result.state), null)
	assert.deepEqual(result.state.runs.get(runKey('send_failed', target)), { count: 3, nextAt: 730_000 })
	assert.equal(busyFor(result.state, target)?.since, 720_000)
	state = reduce(result.state, { type: 'accepted', target }, 780_002).state
	assert.equal(state.runs.has(runKey('send_failed', target)), false)
	assert.equal(busyFor(state, target), undefined)

	let longBusy = reduceWithNewEvent(initialStandby(), { type: 'busy', target }, 0).state
	longBusy = reduce(longBusy, {
		type: 'fault', fault: { mode: 'intakeProbe', target, reason: 'long busy hook' },
	}, 0).state
	longBusy = reduce(longBusy, { type: 'entryCommitted', epoch: longBusy.epoch }, 1).state
	const longBusyDue = reduce(longBusy, { type: 'tick', permitted: true }, 60_000)
	if (longBusyDue.actions[0]?.type !== 'probe') assert.fail('the long-busy intake probe must be issued')
	const n1BusyAtDeadline = reduce(longBusyDue.state, {
		type: 'probeResult', epoch: longBusyDue.actions[0].epoch,
		attemptId: longBusyDue.actions[0].attemptId, fault: longBusyDue.actions[0].fault, result: 'busy',
	}, 600_000)
	assert.deepEqual(n1BusyAtDeadline.actions, [
		{ type: 'alert', code: 'busy_ten_minutes' },
		{ type: 'alert', code: 'recovered' },
	], 'the N1 busy result preserves its due alert while closing the intake obligation')
	assert.equal(n1BusyAtDeadline.actions.filter((action) => action.type === 'alert' && action.code === 'busy_ten_minutes').length, 1)
	assert.deepEqual(reduceWithNewEvent(n1BusyAtDeadline.state, { type: 'busy', target }, 600_001).actions, [],
		'the same continuous busy segment does not alert twice')
	assert.equal(busyFor(reduce(n1BusyAtDeadline.state, { type: 'trustedRead', target }, 600_002).state, target)?.since, 0,
		'a same-key read-only success cannot end an acceptance-busy period')
	assert.equal(busyFor(reduce(n1BusyAtDeadline.state, { type: 'accepted', target }, 600_003).state, target), undefined,
		'a same-key accepted result ends the acceptance-busy period')

	let busyAcrossAttempts = reduceWithNewEvent(initialStandby(), { type: 'busy', target }, 0).state
	busyAcrossAttempts = reduce(busyAcrossAttempts, {
		type: 'fault', fault: { mode: 'intakeProbe', target, reason: 'first intake obligation' },
	}, 0).state
	busyAcrossAttempts = reduce(busyAcrossAttempts, { type: 'entryCommitted', epoch: busyAcrossAttempts.epoch }, 1).state
	const firstBusyTicket = reduce(busyAcrossAttempts, { type: 'tick', permitted: true }, 60_000)
	if (firstBusyTicket.actions[0]?.type !== 'probe') assert.fail('the first N1 ticket must be issued')
	busyAcrossAttempts = reduce(firstBusyTicket.state, {
		type: 'probeResult', epoch: firstBusyTicket.actions[0].epoch,
		attemptId: firstBusyTicket.actions[0].attemptId, fault: firstBusyTicket.actions[0].fault, result: 'busy',
	}, 60_001).state
	busyAcrossAttempts = reduce(busyAcrossAttempts, {
		type: 'fault', fault: { mode: 'intakeProbe', target, reason: 'next intake obligation' },
	}, 60_002).state
	busyAcrossAttempts = reduce(busyAcrossAttempts, { type: 'entryCommitted', epoch: busyAcrossAttempts.epoch }, 60_003).state
	const secondBusyTicket = reduce(busyAcrossAttempts, { type: 'tick', permitted: true }, 120_002)
	if (secondBusyTicket.actions[0]?.type !== 'probe') assert.fail('a later N1 ticket for the same target must be issued')
	assert.notEqual(secondBusyTicket.actions[0].attemptId, firstBusyTicket.actions[0].attemptId)
	busyAcrossAttempts = secondBusyTicket.state
	const acceptedSecondTicket = reduce(busyAcrossAttempts, {
		type: 'probeResult', epoch: secondBusyTicket.actions[0].epoch,
		attemptId: secondBusyTicket.actions[0].attemptId, fault: secondBusyTicket.actions[0].fault, result: 'accepted',
	}, 120_003)
	assert.equal(busyFor(acceptedSecondTicket.state, target), undefined,
		'a current acceptance for the same target clears busy even when it has a new attempt id')

	const acceptedProbeTarget: ParentRef = { lane: 'settlement', key: 'accepted-probe' }
	let acceptedProbeState = initialStandby()
	for (const nowMs of [0, 10_000, 20_000]) {
		acceptedProbeState = reduce(acceptedProbeState, {
			type: 'failure', target: acceptedProbeTarget, kind: 'send_failed', reason: 'no response',
		}, nowMs).state
	}
	acceptedProbeState = reduce(acceptedProbeState, {
		type: 'entryCommitted', epoch: acceptedProbeState.epoch,
	}, 20_001).state
	const acceptedProbeDue = reduce(acceptedProbeState, { type: 'tick', permitted: true }, 80_000)
	if (acceptedProbeDue.actions[0]?.type !== 'probe') assert.fail('a failed intake run must receive its authorized probe')
	const acceptedProbeResult = reduce(acceptedProbeDue.state, {
		type: 'probeResult', epoch: acceptedProbeDue.actions[0].epoch,
		attemptId: acceptedProbeDue.actions[0].attemptId, fault: acceptedProbeDue.actions[0].fault,
		result: 'accepted',
	}, 80_001)
	assert.equal(acceptedProbeResult.state.runs.has(runKey('send_failed', acceptedProbeTarget)), false,
		'a probe ACCEPTED result clears the corresponding intake failure run')
	assert.equal(acceptedProbeResult.state.mode, 'running')

	const noOriginal: { lane: 'settlement'; key: null } = { lane: 'settlement', key: null }
	let noOriginalState = initialStandby()
	for (const nowMs of [0, 10_000, 20_000]) {
		noOriginalState = reduce(noOriginalState, {
			type: 'failure', target: noOriginal, kind: 'cannot_pay', reason: 'signer not ready',
		}, nowMs).state
	}
	noOriginalState = reduce(noOriginalState, {
		type: 'entryCommitted', epoch: noOriginalState.epoch,
	}, 20_001).state
	const readDue = reduce(noOriginalState, { type: 'tick', permitted: true }, 80_000)
	if (readDue.actions[0]?.type !== 'probe') assert.fail('no-original readiness must get a read-only probe')
	assert.deepEqual(readDue.actions[0].fault.target, noOriginal, 'no-original readiness must not fabricate a payment key')
	const keylessAck = reduce(readDue.state, {
		type: 'probeResult', epoch: readDue.actions[0].epoch, attemptId: readDue.actions[0].attemptId,
		fault: readDue.actions[0].fault, result: 'accepted',
	}, 80_000)
	assert.equal(keylessAck.state.obligations.length, 1, 'a key:null N1 acceptance cannot release the no-original obligation')
	const keylessReturn = reduce(readDue.state, {
		type: 'probeResult', epoch: readDue.actions[0].epoch, attemptId: readDue.actions[0].attemptId,
		fault: readDue.actions[0].fault, result: 'returned',
	}, 80_000)
	assert.equal(keylessReturn.state.obligations.length, 1, 'a key:null N1 return cannot release the no-original obligation')
	const ready = reduce(readDue.state, {
		type: 'probeResult',
		epoch: readDue.actions[0].epoch,
		attemptId: readDue.actions[0].attemptId,
		fault: readDue.actions[0].fault,
		result: 'trusted_ready',
	}, 80_001)
	assert.equal(ready.state.mode, 'running', 'only a trusted read can clear the no-original readiness obligation')
	assert.equal(ready.state.runs.has(runKey('cannot_pay', noOriginal)), false)

	const probeA: ParentRef = { lane: 'withdraw', key: 'probe-a' }
	const probeB: ParentRef = { lane: 'settlement', key: 'probe-b' }
	let multiple = initialStandby()
	multiple = reduce(multiple, {
		type: 'fault', fault: { mode: 'intakeProbe', target: probeA, reason: 'A unavailable' },
	}, 0).state
	multiple = reduce(multiple, {
		type: 'fault', fault: { mode: 'intakeProbe', target: probeB, reason: 'B unavailable' },
	}, 1).state
	multiple = reduce(multiple, { type: 'entryCommitted', epoch: multiple.epoch }, 1).state
	const firstProbe = reduce(multiple, { type: 'tick', permitted: true }, 60_000)
	if (firstProbe.actions[0]?.type !== 'probe') assert.fail('the first intake obligation should be selected')
	assert.deepEqual(firstProbe.actions[0].fault.target, probeA)
	multiple = reduce(firstProbe.state, {
		type: 'probeResult', epoch: firstProbe.actions[0].epoch,
		attemptId: firstProbe.actions[0].attemptId, fault: firstProbe.actions[0].fault, result: 'accepted',
	}, 60_001).state
	const secondProbe = reduce(multiple, { type: 'tick', permitted: true }, 120_000)
	if (secondProbe.actions[0]?.type !== 'probe') assert.fail('the next intake obligation must rotate into the probe slot')
	assert.deepEqual(secondProbe.actions[0].fault.target, probeB)
	const returned = reduce(secondProbe.state, {
		type: 'probeResult', epoch: secondProbe.actions[0].epoch,
		attemptId: secondProbe.actions[0].attemptId, fault: secondProbe.actions[0].fault, result: 'returned',
	}, 120_001)
	assert.equal(returned.state.mode, 'running', 'an associated explicit return is a valid intake-probe exit')
})

test('terminal failures count once per parent after the first read', () => {
	const parentA: ParentRef = { lane: 'settlement', key: 'same-key' }
	const parentB: ParentRef = { lane: 'settlement', key: 'parent-b' }
	const sameKeyOtherLane: ParentRef = { lane: 'withdraw', key: 'same-key' }
	const idA = JSON.stringify([parentA.lane, parentA.key])
	const idB = JSON.stringify([parentB.lane, parentB.key])
	const idOtherLane = JSON.stringify([sameKeyOtherLane.lane, sameKeyOtherLane.key])
	let state = initialStandby()

	state = reduce(state, { type: 'terminalFailures', parent: parentA, hashes: ['old-a', 'old-b'] }, 0).state
	state = reduce(state, { type: 'terminalFailures', parent: parentB, hashes: [] }, 1).state
	state = reduce(state, { type: 'terminalFailures', parent: sameKeyOtherLane, hashes: ['old-withdraw'] }, 2).state
	state = reduce(state, { type: 'terminalFailures', parent: parentA, hashes: ['new-a'] }, 3).state
	assert.equal(state.mode, 'running', 'baseline hashes are not counted as new failures')
	state = reduce(state, { type: 'terminalFailures', parent: parentA, hashes: [] }, 4).state
	state = reduce(state, { type: 'terminalFailures', parent: parentA, hashes: ['old-a', 'new-b'] }, 5).state
	state = reduce(state, { type: 'terminalFailures', parent: parentB, hashes: ['new-b-parent'] }, 6).state
	state = reduce(state, { type: 'terminalFailures', parent: sameKeyOtherLane, hashes: ['new-withdraw'] }, 7).state
	assert.equal(state.mode, 'running', 'A two times plus B once cannot form a cross-parent threshold')
	assert.deepEqual(state.terminal.get(idA), { seen: new Set(['old-a', 'old-b', 'new-a', 'new-b']), count: 2 }, 'the first read is only a baseline and a disappeared hash is not new when it reappears')
	assert.equal(state.terminal.get(idB)?.count, 1, 'a different parent has an independent count')
	assert.equal(state.terminal.get(idOtherLane)?.count, 1, 'the same key on another lane has an independent count')
	const third = reduce(state, { type: 'terminalFailures', parent: parentA, hashes: ['new-c'] }, 8)
	state = third.state
	assert.equal(state.terminal.get(idA)?.count, 3)
	assert.equal(state.mode, 'paymentHook')
	assert.equal(state.entry, 'pending')
	assert.deepEqual(third.actions, [{ type: 'enter', epoch: state.epoch }])
	const terminalBeforeProcessingObservation = state.terminal.get(idA)
	state = reduce(state, { type: 'trustedRead', target: parentA }, 8_001).state
	assert.deepEqual(state.terminal.get(idA), terminalBeforeProcessingObservation,
		'a trusted processing observation does not truncate the terminal failure run')
	const unrelatedParentCommit = reduce(state, { type: 'parentCommitted', parent: parentB }, 8_002).state
	assert.equal(unrelatedParentCommit.terminal.get(idA)?.count, 3,
		'a different parent commit cannot clear the target parent failure count')
	assert.equal(unrelatedParentCommit.obligations.some((fault) => fault.mode === 'paymentHook' && fault.target.key === parentA.key), true,
		'a different parent commit cannot release the target payment hook')

	const parentC: ParentRef = { lane: 'settlement', key: 'parent-c' }
	state = reduce(state, { type: 'terminalFailures', parent: parentC, hashes: [] }, 9).state
	state = reduce(state, { type: 'terminalFailures', parent: parentC, hashes: ['c-1'] }, 10).state
	const twoAtOnce = reduce(state, {
		type: 'terminalFailures', parent: parentC, hashes: ['c-2', 'c-3'],
	}, 11)
	state = twoAtOnce.state
	assert.equal(state.terminal.get(JSON.stringify([parentC.lane, parentC.key]))?.count, 3)
	assert.equal(state.obligations.filter((fault) => fault.mode === 'paymentHook').length, 2)

	let earlyClear = initialStandby()
	const earlyParent: ParentRef = { lane: 'withdraw', key: 'cleared-during-entry' }
	earlyClear = reduce(earlyClear, {
		type: 'fault', fault: { mode: 'paymentHook', target: earlyParent, reason: 'terminal failure' },
	}, 0).state
	earlyClear = reduce(earlyClear, { type: 'parentCommitted', parent: earlyParent }, 1).state
	assert.equal(earlyClear.entry, 'pending')
	assert.notEqual(earlyClear.mode, 'running', 'a same-epoch hook commit cannot report running before entry is committed')
	const wrongEntry = reduce(earlyClear, { type: 'entryCommitted', epoch: earlyClear.epoch + 1 }, 2)
	assert.equal(wrongEntry.state.entry, 'pending')
	assert.deepEqual(wrongEntry.actions, [])
	const correctEntry = reduce(earlyClear, { type: 'entryCommitted', epoch: earlyClear.epoch }, 3)
	assert.equal(correctEntry.state.mode, 'running')
	assert.equal(correctEntry.state.entry, 'none')
	assert.deepEqual(correctEntry.actions, [
		{ type: 'alert', code: 'entered' },
		{ type: 'alert', code: 'recovered' },
	], 'a fault cleared during entry reports the closed gate and subsequent recovery in order')
	assert.deepEqual(reduce(correctEntry.state, { type: 'entryCommitted', epoch: earlyClear.epoch }, 4).actions, [], 'a duplicate entry confirmation does not alert twice')

	const hookA: ParentRef = { lane: 'settlement', key: 'hook-a' }
	const hookB: ParentRef = { lane: 'settlement', key: 'hook-b' }
	let hooks = initialStandby()
	for (const parent of [hookA, hookB]) {
		hooks = reduce(hooks, { type: 'terminalFailures', parent, hashes: [] }, 0).state
		hooks = reduce(hooks, { type: 'terminalFailures', parent, hashes: ['one', 'two', 'three'] }, 1).state
	}
	hooks = reduce(hooks, { type: 'entryCommitted', epoch: hooks.epoch }, 2).state
	const due = reduce(hooks, { type: 'tick', permitted: true }, 60_001)
	if (due.actions[0]?.type !== 'probe') assert.fail('the first committed payment hook must be probed')
	assert.deepEqual(due.actions[0].fault.target, hookA)
	const ticket = activeTicket(due.state)
	assert.deepEqual(ticket?.ticket, {
		epoch: due.state.epoch,
		attemptId: due.actions[0].attemptId,
		mode: 'paymentHook',
		lane: 'settlement',
		key: 'hook-a',
	}, 'a ticket identifies its exact epoch, attempt, mode, lane and key')
	const startedDue = reduceWithNewEvent(due.state, {
		type: 'probeStarted', epoch: due.actions[0].epoch, attemptId: due.actions[0].attemptId,
		fault: due.actions[0].fault,
	}, 60_001).state
	const ticketMismatchEvents: unknown[] = [
		{ type: 'probeResult', epoch: due.actions[0].epoch, attemptId: due.actions[0].attemptId + 1, fault: due.actions[0].fault, result: 'returned' },
		{ type: 'probeResult', epoch: due.actions[0].epoch + 1, attemptId: due.actions[0].attemptId, fault: due.actions[0].fault, result: 'returned' },
		{ type: 'probeResult', epoch: due.actions[0].epoch, attemptId: due.actions[0].attemptId, fault: { ...due.actions[0].fault, mode: 'intakeProbe' }, result: 'returned' },
		{ type: 'probeResult', epoch: due.actions[0].epoch, attemptId: due.actions[0].attemptId, fault: { ...due.actions[0].fault, target: { lane: 'withdraw', key: 'hook-a' } }, result: 'returned' },
	]
	for (const mismatch of ticketMismatchEvents) {
		const rejected = reduceWithNewEvent(startedDue, mismatch, 60_002)
		assert.equal(rejected.state.inFlight, true, 'a result with only one wrong ticket dimension cannot release the physical slot')
		assert.equal(rejected.state.obligations.length, 2, 'a result with only one wrong ticket dimension cannot close an obligation')
		assert.deepEqual(rejected.actions, [])
	}
	const wrongTarget = reduce(startedDue, {
		type: 'probeResult', epoch: due.actions[0].epoch, attemptId: due.actions[0].attemptId,
		fault: { mode: 'paymentHook', target: hookB, reason: due.actions[0].fault.reason },
		result: 'returned',
	}, 60_002)
	assert.equal(wrongTarget.state.inFlight, true, 'a result for another hook cannot consume the active ticket')
	assert.equal(wrongTarget.state.obligations.length, 2)
	assert.deepEqual(reduce(wrongTarget.state, { type: 'tick', permitted: true }, 120_000).actions, [],
		'a physical probe remains single-flight one millisecond before its next deadline')
	assert.deepEqual(reduce(wrongTarget.state, { type: 'tick', permitted: true }, 120_001).actions, [],
		'a physical probe remains single-flight at the 120_001 retry cutoff')
	const acceptedA = reduce(wrongTarget.state, {
		type: 'probeResult', epoch: due.actions[0].epoch, attemptId: due.actions[0].attemptId,
		fault: due.actions[0].fault, result: 'accepted',
	}, 120_002)
	assert.equal(acceptedA.state.mode, 'paymentHook', 'acceptance alone cannot discharge a payment hook')
	assert.equal(acceptedA.state.obligations.length, 2)
	assert.equal(acceptedA.state.inFlight, false, 'the accepted request has physically ended')
	const dueBFirst = reduce(acceptedA.state, { type: 'tick', permitted: true }, 120_002)
	if (dueBFirst.actions[0]?.type !== 'probe') assert.fail('the next independent hook should rotate into the probe slot')
	assert.deepEqual(dueBFirst.actions, [{
		type: 'probe', epoch: dueBFirst.state.epoch, attemptId: dueBFirst.state.attemptId,
		fault: { mode: 'paymentHook', target: hookB, reason: 'three distinct terminal payment failures' },
	}], 'the positive rotation emits exactly one probe for the full expected hook')
	const waitingB = reduce(dueBFirst.state, {
		type: 'probeResult', epoch: dueBFirst.actions[0].epoch, attemptId: dueBFirst.actions[0].attemptId,
		fault: dueBFirst.actions[0].fault, result: 'wait',
	}, 120_003)
	const dueAAgain = reduce(waitingB.state, { type: 'tick', permitted: true }, 180_002)
	if (dueAAgain.actions[0]?.type !== 'probe') assert.fail('the accepted hook remains due until committed terminal proof')
	assert.deepEqual(dueAAgain.actions[0].fault.target, hookA)

	const started = reduceWithNewEvent(dueAAgain.state, {
		type: 'probeStarted', epoch: dueAAgain.actions[0].epoch,
		attemptId: dueAAgain.actions[0].attemptId, fault: dueAAgain.actions[0].fault,
	}, 180_002)
	assert.equal(activeTicket(started.state)?.phase, 'started')
	const parentCommitted = reduce(started.state, { type: 'parentCommitted', parent: hookA }, 180_003)
	assert.equal(parentCommitted.state.mode, 'paymentHook')
	assert.equal(parentCommitted.state.entry, 'ready')
	assert.equal(parentCommitted.state.inFlight, true, 'a started physical request retains its slot until it really finishes')
	assert.equal(parentCommitted.state.obligations.some((fault) => fault.mode === 'paymentHook' && fault.target.key === hookA.key), false)
	const earlyDeadline = reduce(parentCommitted.state, { type: 'tick', permitted: true }, 240_001)
	assert.deepEqual(earlyDeadline.actions, [], 'the next retry is not available one millisecond before 240_002')
	assert.deepEqual(reduce(earlyDeadline.state, { type: 'tick', permitted: true }, 240_002).actions, [],
		'a started request still occupies the slot at the first missed retry deadline')
	assert.deepEqual(reduce(earlyDeadline.state, { type: 'tick', permitted: true }, 360_002).actions, [],
		'a started request still occupies the slot after multiple missed retry periods')
	assert.deepEqual(reduce(earlyDeadline.state, { type: 'tick', permitted: true }, 420_001).actions, [],
		'a started request still occupies the slot immediately before its late physical return')
	const lateAResult = reduce(parentCommitted.state, {
		type: 'probeResult', epoch: dueAAgain.actions[0].epoch, attemptId: dueAAgain.actions[0].attemptId,
		fault: dueAAgain.actions[0].fault, result: 'returned',
	}, 420_002)
	assert.equal(lateAResult.state.inFlight, false, 'the exact late result releases its physical slot')
	assert.equal(lateAResult.state.mode, 'paymentHook', 'an old result cannot clear another live hook')
	assert.equal(lateAResult.state.obligations.length, 1)
	assert.equal(lateAResult.state.obligations[0]?.target.key, hookB.key)
	const dueB = reduce(lateAResult.state, { type: 'tick', permitted: true }, 420_002)
	if (dueB.actions[0]?.type !== 'probe') assert.fail('the next hook becomes probeable after A physically finishes')
	assert.equal(dueB.actions.length, 1, 'a delayed tick issues one probe rather than replaying missed intervals')
	assert.deepEqual(dueB.actions, [{
		type: 'probe', epoch: dueB.state.epoch, attemptId: dueB.state.attemptId,
		fault: { mode: 'paymentHook', target: hookB, reason: 'three distinct terminal payment failures' },
	}], 'the delayed positive result selects exactly the next hook')
	const duplicateOldResult = reduce(dueB.state, {
		type: 'probeResult', epoch: dueAAgain.actions[0].epoch, attemptId: dueAAgain.actions[0].attemptId,
		fault: dueAAgain.actions[0].fault, result: 'returned',
	}, 420_003)
	assert.equal(duplicateOldResult.state.inFlight, true, 'a duplicate result for an old attempt cannot release B\'s ticket')
	const provedB = reduce(duplicateOldResult.state, {
		type: 'parentCommitted', parent: hookB,
	}, 420_004)
	assert.equal(provedB.state.mode, 'running')
	assert.equal(provedB.state.terminal.has(idB), false)
	assert.deepEqual(provedB.actions, [{ type: 'alert', code: 'recovered' }])
	assert.deepEqual(reduce(provedB.state, {
		type: 'probeResult', epoch: dueB.actions[0].epoch, attemptId: dueB.actions[0].attemptId,
		fault: dueB.actions[0].fault, result: 'returned',
	}, 420_005).actions, [], 'a duplicate result cannot recover or alert twice')

	let authorized = initialStandby()
	authorized = reduce(authorized, {
		type: 'fault', fault: { mode: 'paymentHook', target: hookA, reason: 'authorized hook' },
	}, 200_000).state
	authorized = reduce(authorized, { type: 'entryCommitted', epoch: authorized.epoch }, 200_001).state
	const authorizedProbe = reduce(authorized, { type: 'tick', permitted: true }, 260_000)
	if (authorizedProbe.actions[0]?.type !== 'probe') assert.fail('an authorized hook ticket is required for the revocation test')
	const proofA: ParentRef = { lane: 'settlement', key: 'line-proof-a' }
	const proofB: ParentRef = { lane: 'settlement', key: 'line-proof-b' }
	authorized = reduce(authorizedProbe.state, {
		type: 'fault', fault: { mode: 'lineProofProbe', target: proofA, reason: 'line evidence A' },
	}, 260_001).state
	authorized = reduce(authorized, {
		type: 'fault', fault: { mode: 'lineProofProbe', target: proofB, reason: 'line evidence B' },
	}, 260_002).state
	authorized = reduce(authorized, { type: 'parentCommitted', parent: hookA }, 260_003).state
	assert.equal(activeTicket(authorized), null, 'line evidence revokes a payment ticket that has not physically started')
	assert.equal(authorized.inFlight, false)
	const lineFirst = reduce(authorized, { type: 'tick', permitted: true }, 320_000)
	if (lineFirst.actions[0]?.type !== 'probe') assert.fail('the first line evidence obligation must be read')
	assert.equal(lineFirst.actions[0].fault.mode, 'lineProofProbe')
	assert.deepEqual(lineFirst.actions[0].fault.target, proofA)
	const lineWait = reduce(lineFirst.state, {
		type: 'probeResult', epoch: lineFirst.actions[0].epoch, attemptId: lineFirst.actions[0].attemptId,
		fault: lineFirst.actions[0].fault, result: 'wait',
	}, 320_001).state
	assert.deepEqual(reduce(lineWait, { type: 'tick', permitted: true }, 379_999).actions, [],
		'the next line-proof retry respects its 60-second spacing')
	const lineSecond = reduce(lineWait, { type: 'tick', permitted: true }, 380_000)
	if (lineSecond.actions[0]?.type !== 'probe') assert.fail('a waiting first line proof cannot starve the next known proof')
	assert.deepEqual(lineSecond.actions[0].fault.target, proofB)
	const lineCleared = reduce(lineSecond.state, {
		type: 'probeResult', epoch: lineSecond.actions[0].epoch, attemptId: lineSecond.actions[0].attemptId,
		fault: lineSecond.actions[0].fault, result: 'line_clear',
	}, 380_001)
	assert.equal(lineCleared.state.obligations.length, 1)
	assert.equal(lineCleared.state.obligations[0]?.target.key, proofA.key)
	const lineThird = reduce(lineCleared.state, { type: 'tick', permitted: true }, 440_000)
	if (lineThird.actions[0]?.type !== 'probe') assert.fail('the remaining proof is retried after another obligation clears')
	assert.deepEqual(lineThird.actions[0].fault.target, proofA)
	const allLineClear = reduce(lineThird.state, {
		type: 'probeResult', epoch: lineThird.actions[0].epoch, attemptId: lineThird.actions[0].attemptId,
		fault: lineThird.actions[0].fault, result: 'line_clear',
	}, 440_001)
	assert.equal(allLineClear.state.mode, 'running')

	const lifecycleHook: ParentRef = { lane: 'settlement', key: 'lifecycle-hook' }
	let unstartedHook = initialStandby()
	unstartedHook = reduce(unstartedHook, {
		type: 'fault', fault: { mode: 'paymentHook', target: lifecycleHook, reason: 'must physically start' },
	}, 1_000).state
	unstartedHook = reduce(unstartedHook, { type: 'entryCommitted', epoch: unstartedHook.epoch }, 1_001).state
	const unstartedTicket = reduce(unstartedHook, { type: 'tick', permitted: true }, 61_000)
	if (unstartedTicket.actions[0]?.type !== 'probe') assert.fail('an unstarted hook ticket must be authorized')
	const fabricatedResult = reduceWithNewEvent(unstartedTicket.state, {
		type: 'probeResult', epoch: unstartedTicket.actions[0].epoch,
		attemptId: unstartedTicket.actions[0].attemptId, fault: unstartedTicket.actions[0].fault,
		result: 'returned',
	}, 61_001)
	assert.equal(fabricatedResult.state.obligations.length, 1,
		'a business result cannot discharge a hook before its physical request starts')
	assert.equal(activeTicket(fabricatedResult.state)?.phase, 'authorized',
		'an unstarted ticket remains an authorization, not a physical result')

	let staleHook = initialStandby()
	staleHook = reduce(staleHook, {
		type: 'fault', fault: { mode: 'paymentHook', target: lifecycleHook, reason: 'original hook instance' },
	}, 2_000).state
	staleHook = reduce(staleHook, { type: 'entryCommitted', epoch: staleHook.epoch }, 2_001).state
	const originalHookTicket = reduce(staleHook, { type: 'tick', permitted: true }, 62_000)
	if (originalHookTicket.actions[0]?.type !== 'probe') assert.fail('the original hook ticket must be authorized')
	staleHook = reduceWithNewEvent(originalHookTicket.state, {
		type: 'probeStarted', epoch: originalHookTicket.actions[0].epoch,
		attemptId: originalHookTicket.actions[0].attemptId, fault: originalHookTicket.actions[0].fault,
	}, 62_001).state
	staleHook = reduce(staleHook, { type: 'parentCommitted', parent: lifecycleHook }, 62_002).state
	assert.equal(staleHook.inFlight, true, 'a started old hook remains physically in flight after its business obligation closes')
	staleHook = reduce(staleHook, {
		type: 'fault', fault: { mode: 'paymentHook', target: lifecycleHook, reason: 'new same-key obligation' },
	}, 62_003).state
	const oldInstanceResult = reduce(staleHook, {
		type: 'probeResult', epoch: originalHookTicket.actions[0].epoch,
		attemptId: originalHookTicket.actions[0].attemptId, fault: originalHookTicket.actions[0].fault,
		result: 'returned',
	}, 62_004)
	assert.equal(oldInstanceResult.state.inFlight, false, 'the exact old physical request releases its slot')
	assert.equal(oldInstanceResult.state.obligations.length, 1,
		'an old ticket cannot discharge a newly-created obligation with the same key')
	assert.equal(oldInstanceResult.state.mode, 'paymentHook')

	const noPostN1: ParentRef = { lane: 'withdraw', key: 'line-revokes-n1' }
	let revokedN1 = initialStandby()
	revokedN1 = reduce(revokedN1, {
		type: 'fault', fault: { mode: 'intakeProbe', target: noPostN1, reason: 'N1 must not post after line fault' },
	}, 10_000).state
	revokedN1 = reduce(revokedN1, { type: 'entryCommitted', epoch: revokedN1.epoch }, 10_001).state
	const authorizedN1 = reduce(revokedN1, { type: 'tick', permitted: true }, 70_000)
	if (authorizedN1.actions[0]?.type !== 'probe') assert.fail('the keyed N1 ticket must be authorized before line evidence')
	revokedN1 = reduce(authorizedN1.state, {
		type: 'fault', fault: { mode: 'lineProofProbe', target: noPostN1, reason: 'line evidence' },
	}, 70_001).state
	assert.equal(activeTicket(revokedN1), null, 'line evidence revokes an unstarted keyed N1 payment permit')
	const staleN1Start = reduceWithNewEvent(revokedN1, {
		type: 'probeStarted', epoch: authorizedN1.actions[0].epoch,
		attemptId: authorizedN1.actions[0].attemptId, fault: authorizedN1.actions[0].fault,
	}, 70_002)
	assert.equal(staleN1Start.state.obligations.some((fault) => fault.mode === 'lineProofProbe'), true)
	assert.equal(staleN1Start.state.activeTicket, null, 'the revoked N1 ticket cannot start after line evidence')

	const noPostHook: ParentRef = { lane: 'settlement', key: 'line-revokes-hook' }
	let revokedHook = initialStandby()
	revokedHook = reduce(revokedHook, {
		type: 'fault', fault: { mode: 'paymentHook', target: noPostHook, reason: 'hook not yet posted' },
	}, 20_000).state
	revokedHook = reduce(revokedHook, { type: 'entryCommitted', epoch: revokedHook.epoch }, 20_001).state
	const authorizedHook = reduce(revokedHook, { type: 'tick', permitted: true }, 80_000)
	if (authorizedHook.actions[0]?.type !== 'probe') assert.fail('the payment hook ticket must be authorized')
	revokedHook = reduce(authorizedHook.state, {
		type: 'fault', fault: { mode: 'lineProofProbe', target: noPostHook, reason: 'line evidence' },
	}, 80_001).state
	assert.equal(activeTicket(revokedHook), null, 'line evidence revokes an unstarted payment-hook permit')

	const readBeforePost: ParentRef = { lane: 'settlement', key: 'read-before-post' }
	let revokedRead = initialStandby()
	revokedRead = reduce(revokedRead, {
		type: 'fault', fault: { mode: 'paymentHook', target: readBeforePost, reason: 'preflight is still read-only' },
	}, 30_000).state
	revokedRead = reduce(revokedRead, { type: 'entryCommitted', epoch: revokedRead.epoch }, 30_001).state
	const readTicket = reduce(revokedRead, { type: 'tick', permitted: true }, 90_000)
	if (readTicket.actions[0]?.type !== 'probe') assert.fail('the preflight ticket must be authorized')
	revokedRead = reduceWithNewEvent(readTicket.state, {
		type: 'probeStarted', epoch: readTicket.actions[0].epoch,
		attemptId: readTicket.actions[0].attemptId, fault: readTicket.actions[0].fault,
	}, 90_001).state
	revokedRead = reduce(revokedRead, {
		type: 'fault', fault: { mode: 'lineProofProbe', target: readBeforePost, reason: 'line evidence during preflight' },
	}, 90_002).state
	assert.equal(revokedRead.inFlight, true, 'a started read keeps its physical slot until it returns')
	assert.equal(activeTicket(revokedRead)?.phase, 'started', 'a read-started ticket is not equivalent to an issued payment POST')
	const forbiddenPostStart = reduceWithNewEvent(revokedRead, {
		type: 'probePostStarted', epoch: readTicket.actions[0].epoch,
		attemptId: readTicket.actions[0].attemptId, fault: readTicket.actions[0].fault,
	}, 90_003)
	assert.equal(activeTicket(forbiddenPostStart.state)?.phase, 'started', 'line evidence prevents consuming a POST permit')
	const latePreflightResult = reduce(forbiddenPostStart.state, {
		type: 'probeResult', epoch: readTicket.actions[0].epoch,
		attemptId: readTicket.actions[0].attemptId, fault: readTicket.actions[0].fault,
		result: 'returned',
	}, 90_004)
	assert.equal(latePreflightResult.state.inFlight, false)
	assert.equal(latePreflightResult.state.obligations.some((fault) => fault.mode === 'paymentHook'), true,
		'a preflight result after revocation cannot close its business obligation')
	assert.equal(latePreflightResult.state.obligations.some((fault) => fault.mode === 'lineProofProbe'), true)

	let postAlreadyStarted = initialStandby()
	postAlreadyStarted = reduce(postAlreadyStarted, {
		type: 'fault', fault: { mode: 'paymentHook', target: noPostHook, reason: 'payment already posted' },
	}, 40_000).state
	postAlreadyStarted = reduce(postAlreadyStarted, { type: 'entryCommitted', epoch: postAlreadyStarted.epoch }, 40_001).state
	const postedTicket = reduce(postAlreadyStarted, { type: 'tick', permitted: true }, 100_000)
	if (postedTicket.actions[0]?.type !== 'probe') assert.fail('the posted hook ticket must be authorized')
	postAlreadyStarted = reduceWithNewEvent(postedTicket.state, {
		type: 'probeStarted', epoch: postedTicket.actions[0].epoch,
		attemptId: postedTicket.actions[0].attemptId, fault: postedTicket.actions[0].fault,
	}, 100_001).state
	postAlreadyStarted = reduceWithNewEvent(postAlreadyStarted, {
		type: 'probePostStarted', epoch: postedTicket.actions[0].epoch,
		attemptId: postedTicket.actions[0].attemptId, fault: postedTicket.actions[0].fault,
	}, 100_002).state
	assert.equal(activeTicket(postAlreadyStarted)?.phase, 'postStarted')
	postAlreadyStarted = reduce(postAlreadyStarted, {
		type: 'fault', fault: { mode: 'lineProofProbe', target: noPostHook, reason: 'line evidence after POST' },
	}, 100_003).state
	assert.equal(activeTicket(postAlreadyStarted)?.phase, 'postStarted', 'line evidence does not pretend an already-posted request ended')
	const postedCommit = reduce(postAlreadyStarted, { type: 'parentCommitted', parent: noPostHook }, 100_004)
	const postedResult = reduce(postedCommit.state, {
		type: 'probeResult', epoch: postedTicket.actions[0].epoch,
		attemptId: postedTicket.actions[0].attemptId, fault: postedTicket.actions[0].fault,
		result: 'returned',
	}, 100_005)
	assert.equal(postedCommit.state.obligations.some((fault) => fault.mode === 'paymentHook'), false,
		'the parent commit releases an actually-posted hook')
	assert.equal(postedResult.state.inFlight, false, 'the posted request ends its physical slot when it returns')
	assert.equal(postedResult.state.obligations.some((fault) => fault.mode === 'lineProofProbe'), true,
		'line evidence remains outstanding after the pre-existing POST completes')

	const closedHook: ParentRef = { lane: 'withdraw', key: 'closed-then-new' }
	let closed = initialStandby()
	closed = reduce(closed, {
		type: 'fault', fault: { mode: 'paymentHook', target: closedHook, reason: 'closed hook' },
	}, 500_000).state
	closed = reduce(closed, { type: 'entryCommitted', epoch: closed.epoch }, 500_001).state
	const closedDue = reduce(closed, { type: 'tick', permitted: true }, 560_000)
	if (closedDue.actions[0]?.type !== 'probe') assert.fail('the hook must be probed before its parent commits')
	closed = reduce(closedDue.state, { type: 'parentCommitted', parent: closedHook }, 560_002).state
	assert.equal(closed.obligations.some((fault) => fault.mode === 'paymentHook'), false, 'the parent commit closes the hook')
	closed = reduce(closed, {
		type: 'fault', fault: { mode: 'paymentHook', target: closedHook, reason: 'new hook after closure' },
	}, 560_003).state
	closed = reduce(closed, { type: 'entryCommitted', epoch: closed.epoch }, 560_004).state
	const newDue = reduce(closed, { type: 'tick', permitted: true }, 620_003)
	if (newDue.actions[0]?.type !== 'probe') assert.fail('a genuinely new hook gets a new ticket after its closure')
	assert.equal(newDue.actions[0].fault.target.key, closedHook.key)

	assert.ok(state.terminal.size > 0, 'the live process has retained terminal history before restart')
	const restarted = initialStandby()
	assert.equal(restarted.terminal.size, 0, 'a real new process starts with no inherited terminal counter')
	state = reduce(state, { type: 'parentCommitted', parent: parentA }, 120_005).state
	assert.equal(state.terminal.has(idA), false, 'direct parentCommitted clears only that parent history')
})

test('read-only success does not end an acceptance busy period', () => {
	const target: ParentRef = { lane: 'withdraw', key: 'busy-target' }
	let state = reduceWithNewEvent(initialStandby(), { type: 'busy', target }, 0).state
	state = reduce(state, { type: 'trustedRead', target }, 1).state
	assert.deepEqual(busyFor(state, target), { since: 0, alerted: false, target },
		'a trusted read is not evidence that the signer accepted a request')
})

test('a later N1 acceptance ends busy across attempt ids', () => {
	const target: ParentRef = { lane: 'withdraw', key: 'busy-attempt-target' }
	let state = faultReady({ mode: 'intakeProbe', target, reason: 'first intake failure' }, 0)
	const first = issueProbe(state, 60_000)
	state = resolveStartedProbe(first.state, first.action, 'busy', 60_001).state
	assert.equal(busyFor(state, target)?.target.key, target.key)
	const nextFault = reduce(state, {
		type: 'fault', fault: { mode: 'intakeProbe', target, reason: 'new intake failure' },
	}, 60_002)
	state = reduce(nextFault.state, { type: 'entryCommitted', epoch: nextFault.state.epoch }, 60_003).state
	const second = issueProbe(state, 120_002)
	assert.notEqual(second.action.attemptId, first.action.attemptId)
	const accepted = resolveStartedProbe(second.state, second.action, 'accepted', 120_003)
	assert.equal(busyFor(accepted.state, target), undefined, 'a relevant current acceptance is not tied to the previous attempt id')
})

test('N1 busy emits its due ten-minute alert while closing the probe', () => {
	const target: ParentRef = { lane: 'settlement', key: 'busy-alert-target' }
	let state = reduceWithNewEvent(initialStandby(), { type: 'busy', target }, 0).state
	const pending = reduce(state, {
		type: 'fault', fault: { mode: 'intakeProbe', target, reason: 'intake fault' },
	}, 1)
	state = reduce(pending.state, { type: 'entryCommitted', epoch: pending.state.epoch }, 2).state
	const due = issueProbe(state, 60_001)
	const beforeDeadline = resolveStartedProbe(due.state, due.action, 'busy', 599_999)
	assert.equal(beforeDeadline.actions.filter((action) => action.type === 'alert' && action.code === 'busy_ten_minutes').length, 0,
		'an N1 busy result one millisecond before ten minutes does not alert')
	const result = resolveStartedProbe(due.state, due.action, 'busy', 600_000)
	assert.equal(result.actions.filter((action) => action.type === 'alert' && action.code === 'busy_ten_minutes').length, 1,
		'the probe completion must preserve the busy alert at the ten-minute deadline')
	assert.equal(busyFor(result.state, target)?.alerted, true)
	assert.deepEqual(reduce(result.state, { type: 'busy', target }, 610_000).actions, [],
		'a continuous busy period must not emit the same alert twice')
})

test('an unstarted hook ticket cannot apply a payment result', () => {
	const target: ParentRef = { lane: 'settlement', key: 'unstarted-hook' }
	const state = faultReady({ mode: 'paymentHook', target, reason: 'hook fault' }, 0)
	const due = issueProbe(state, 60_000)
	const result = reduceStandby(due.state, {
		type: 'probeResult', epoch: due.action.epoch, attemptId: due.action.attemptId,
		fault: due.action.fault, result: 'returned',
	}, 60_001)
	assert.equal(result.state.obligations.length, 1, 'authorization without physical start cannot settle the hook')
	assert.equal(activeTicket(result.state)?.phase, 'authorized')
})

test('an old hook ticket cannot settle a same-key recreated obligation', () => {
	const target: ParentRef = { lane: 'settlement', key: 'recreated-hook' }
	let state = faultReady({ mode: 'paymentHook', target, reason: 'old instance' }, 0)
	const oldTicket = issueProbe(state, 60_000)
	state = reduceWithNewEvent(oldTicket.state, {
		type: 'probeStarted', epoch: oldTicket.action.epoch,
		attemptId: oldTicket.action.attemptId, fault: oldTicket.action.fault,
	}, 60_001).state
	state = reduce(state, { type: 'parentCommitted', parent: target }, 60_002).state
	state = reduce(state, {
		type: 'fault', fault: { mode: 'paymentHook', target, reason: 'new instance same key' },
	}, 60_003).state
	const late = reduce(state, {
		type: 'probeResult', epoch: oldTicket.action.epoch, attemptId: oldTicket.action.attemptId,
		fault: oldTicket.action.fault, result: 'returned',
	}, 60_004)
	assert.equal(late.state.inFlight, false, 'the old physical result releases only its own occupied slot')
	assert.equal(late.state.obligations.length, 1, 'the old ticket cannot release a new same-key obligation')
})

test('line evidence revokes a keyed N1 payment permit before POST', () => {
	const target: ParentRef = { lane: 'withdraw', key: 'line-revokes-keyed-n1' }
	let state = faultReady({ mode: 'intakeProbe', target, reason: 'N1 fault' }, 0)
	const due = issueProbe(state, 60_000)
	state = reduce(due.state, {
		type: 'fault', fault: { mode: 'lineProofProbe', target, reason: 'line evidence' },
	}, 60_001).state
	assert.equal(activeTicket(state), null, 'line evidence cancels the unstarted keyed N1 ticket')
	const lateStart = reduceStandby(state, {
		type: 'probeStarted', epoch: due.action.epoch, attemptId: due.action.attemptId, fault: due.action.fault,
	}, 60_002)
	assert.equal(lateStart.state.activeTicket, null)
	assert.equal(lateStart.state.obligations.some((fault) => fault.mode === 'lineProofProbe'), true)
})

test('line evidence revokes an unstarted payment-hook permit', () => {
	const target: ParentRef = { lane: 'settlement', key: 'line-revokes-unstarted-hook' }
	let state = faultReady({ mode: 'paymentHook', target, reason: 'hook fault' }, 0)
	const due = issueProbe(state, 60_000)
	state = reduce(due.state, {
		type: 'fault', fault: { mode: 'lineProofProbe', target, reason: 'line evidence' },
	}, 60_001).state
	assert.equal(activeTicket(state), null)
	const lateStart = reduceStandby(state, {
		type: 'probeStarted', epoch: due.action.epoch, attemptId: due.action.attemptId, fault: due.action.fault,
	}, 60_002)
	assert.equal(lateStart.state.activeTicket, null)
})

test('line evidence revokes a started read before POST but keeps it in flight', () => {
	const target: ParentRef = { lane: 'settlement', key: 'line-revokes-preflight' }
	let state = faultReady({ mode: 'paymentHook', target, reason: 'hook fault' }, 0)
	const due = issueProbe(state, 60_000)
	state = reduceWithNewEvent(due.state, {
		type: 'probeStarted', epoch: due.action.epoch, attemptId: due.action.attemptId, fault: due.action.fault,
	}, 60_001).state
	state = reduce(state, {
		type: 'fault', fault: { mode: 'lineProofProbe', target, reason: 'line evidence during read' },
	}, 60_002).state
	assert.equal(state.inFlight, true, 'the started physical read remains occupied until it returns')
	assert.equal(activeTicket(state)?.revoked, true, 'the read does not retain authority to start a payment POST')
	const postStart = reduceWithNewEvent(state, {
		type: 'probePostStarted', epoch: due.action.epoch, attemptId: due.action.attemptId, fault: due.action.fault,
	}, 60_003)
	assert.equal(activeTicket(postStart.state)?.phase, 'started')
	const late = reduceStandby(postStart.state, {
		type: 'probeResult', epoch: due.action.epoch, attemptId: due.action.attemptId,
		fault: due.action.fault, result: 'returned',
	}, 60_004)
	assert.equal(late.state.obligations.some((fault) => fault.mode === 'paymentHook'), true)
	assert.equal(late.state.obligations.some((fault) => fault.mode === 'lineProofProbe'), true)
})

test('keyless intake probes only exit through trusted readiness', () => {
	const target: { lane: 'withdraw'; key: null } = { lane: 'withdraw', key: null }
	let state = initialStandby()
	for (const nowMs of [0, 10_000, 20_000]) {
		state = reduce(state, { type: 'failure', target, kind: 'cannot_pay', reason: 'no original request' }, nowMs).state
	}
	state = reduce(state, { type: 'entryCommitted', epoch: state.epoch }, 20_001).state
	const due = issueProbe(state, 80_000)
	for (const result of ['accepted', 'returned'] as const) {
		const outcome = resolveStartedProbe(due.state, due.action, result, 80_001)
		assert.equal(outcome.state.obligations.length, 1, `keyless ${result} cannot release the intake obligation`)
	}
	assert.equal(resolveStartedProbe(due.state, due.action, 'trusted_ready', 80_001).state.obligations.length, 0)
})

test('same-lane failures remain isolated by parent', () => {
	const first: ParentRef = { lane: 'settlement', key: 'same-lane-first' }
	const second: ParentRef = { lane: 'settlement', key: 'same-lane-second' }
	let state = initialStandby()
	for (const [target, nowMs] of [[first, 0], [first, 10_000], [second, 1], [second, 10_001]] as const) {
		state = reduce(state, { type: 'failure', target, kind: 'send_failed', reason: 'failure' }, nowMs).state
	}
	assert.equal(state.mode, 'running')
	assert.equal(state.runs.get(runKey('send_failed', first))?.count, 2)
	assert.equal(state.runs.get(runKey('send_failed', second))?.count, 2)
})

test('parent observations do not truncate terminal runs or release another hook', () => {
	const target: ParentRef = { lane: 'settlement', key: 'target-hook' }
	const other: ParentRef = { lane: 'settlement', key: 'other-parent' }
	let state = initialStandby()
	state = reduce(state, { type: 'terminalFailures', parent: target, hashes: [] }, 0).state
	state = reduce(state, { type: 'terminalFailures', parent: target, hashes: ['one', 'two'] }, 1).state
	const terminalBefore = state.terminal.get(JSON.stringify([target.lane, target.key]))
	state = reduce(state, { type: 'trustedRead', target }, 2).state
	assert.deepEqual(state.terminal.get(JSON.stringify([target.lane, target.key])), terminalBefore)
	state = reduce(state, { type: 'terminalFailures', parent: target, hashes: ['three'] }, 3).state
	state = reduce(state, { type: 'parentCommitted', parent: other }, 4).state
	assert.equal(state.obligations.some((fault) => fault.mode === 'paymentHook' && fault.target.key === target.key), true)
	assert.equal(state.terminal.get(JSON.stringify([target.lane, target.key]))?.count, 3)
})

test('only the exact current ticket can release a probe slot', () => {
	const target: ParentRef = { lane: 'settlement', key: 'ticket-dimensions' }
	const state = faultReady({ mode: 'paymentHook', target, reason: 'hook' }, 0)
	const due = issueProbe(state, 60_000)
	const started = reduceStandby(due.state, {
		type: 'probeStarted', epoch: due.action.epoch, attemptId: due.action.attemptId, fault: due.action.fault,
	}, 60_001).state
	const mismatches: unknown[] = [
		{ type: 'probeResult', epoch: due.action.epoch, attemptId: due.action.attemptId + 1, fault: due.action.fault, result: 'returned' },
		{ type: 'probeResult', epoch: due.action.epoch + 1, attemptId: due.action.attemptId, fault: due.action.fault, result: 'returned' },
		{ type: 'probeResult', epoch: due.action.epoch, attemptId: due.action.attemptId, fault: { ...due.action.fault, mode: 'intakeProbe' }, result: 'returned' },
		{ type: 'probeResult', epoch: due.action.epoch, attemptId: due.action.attemptId, fault: { ...due.action.fault, target: { lane: 'withdraw', key: target.key } }, result: 'returned' },
	]
	for (const mismatch of mismatches) {
		const rejected = reduceStandby(started, mismatch as Parameters<typeof reduceStandby>[1], 60_002)
		assert.equal(rejected.state.inFlight, true)
		assert.equal(rejected.state.obligations.length, 1)
	}
})

test('entry cleared during persistence reports entry before recovery', () => {
	const target: ParentRef = { lane: 'withdraw', key: 'clear-during-entry' }
	let state = reduce(initialStandby(), {
		type: 'fault', fault: { mode: 'paymentHook', target, reason: 'hook' },
	}, 0).state
	state = reduce(state, { type: 'parentCommitted', parent: target }, 1).state
	const wrongEpoch = reduce(state, { type: 'entryCommitted', epoch: state.epoch + 1 }, 2)
	assert.deepEqual(wrongEpoch.actions, [])
	const committed = reduce(wrongEpoch.state, { type: 'entryCommitted', epoch: state.epoch }, 3)
	assert.deepEqual(committed.actions, [
		{ type: 'alert', code: 'entered' },
		{ type: 'alert', code: 'recovered' },
	])
	assert.equal(committed.state.mode, 'running')
	assert.deepEqual(reduce(committed.state, { type: 'entryCommitted', epoch: state.epoch }, 4).actions, [])
})

test('a delayed physical probe does not replay missed retry cycles', () => {
	const first: ParentRef = { lane: 'settlement', key: 'delayed-first' }
	const next: ParentRef = { lane: 'settlement', key: 'delayed-next' }
	let state = reduce(initialStandby(), {
		type: 'fault', fault: { mode: 'paymentHook', target: first, reason: 'first hook' },
	}, 0).state
	state = reduce(state, {
		type: 'fault', fault: { mode: 'paymentHook', target: next, reason: 'next hook' },
	}, 1).state
	state = reduce(state, { type: 'entryCommitted', epoch: state.epoch }, 2).state
	const firstProbe = issueProbe(state, 60_000)
	state = reduceStandby(firstProbe.state, {
		type: 'probeStarted', epoch: firstProbe.action.epoch,
		attemptId: firstProbe.action.attemptId, fault: firstProbe.action.fault,
	}, 60_001).state
	for (const nowMs of [120_000, 120_001, 240_001, 300_000]) {
		assert.deepEqual(reduce(state, { type: 'tick', permitted: true }, nowMs).actions, [],
			`the active probe blocks another ticket at ${nowMs}`)
	}
	state = reduce(state, {
		type: 'probeResult', epoch: firstProbe.action.epoch,
		attemptId: firstProbe.action.attemptId, fault: firstProbe.action.fault, result: 'wait',
	}, 300_001).state
	const afterMissedCycles = issueProbe(state, 300_001)
	assert.deepEqual(afterMissedCycles.action.fault, {
		mode: 'paymentHook', target: next, reason: 'next hook',
	}, 'one delayed tick selects exactly the next obligation after the physical slot returns')
	assert.equal(afterMissedCycles.state.retryAt, 360_001,
		'missed cycles are not replayed; the next deadline is measured from the new ticket')
})

test('a closed hook cannot start a payment POST after its parent commits', () => {
	const target: ParentRef = { lane: 'settlement', key: 'closed-before-post' }
	let state = faultReady({ mode: 'paymentHook', target, reason: 'hook fault' }, 0)
	const due = issueProbe(state, 60_000)
	state = reduceWithNewEvent(due.state, {
		type: 'probeStarted', epoch: due.action.epoch, attemptId: due.action.attemptId, fault: due.action.fault,
	}, 60_001).state
	state = reduce(state, { type: 'parentCommitted', parent: target }, 60_002).state
	const postAttempt = reduceWithNewEvent(state, {
		type: 'probePostStarted', epoch: due.action.epoch, attemptId: due.action.attemptId, fault: due.action.fault,
	}, 60_003)
	assert.equal(activeTicket(postAttempt.state)?.phase, 'started', 'a closed hook cannot enter the POST phase')
	assert.equal(postAttempt.state.inFlight, true, 'the started read keeps its physical slot until it returns')
	const settled = reduceWithNewEvent(postAttempt.state, {
		type: 'probeResult', epoch: due.action.epoch, attemptId: due.action.attemptId,
		fault: due.action.fault, result: 'returned',
	}, 60_004)
	assert.equal(settled.state.inFlight, false)
	assert.equal(settled.state.obligations.length, 0)
	assert.deepEqual(settled.actions, [{ type: 'alert', code: 'recovered' }])
})

test('a parent commit releases an unstarted hook ticket', () => {
	const target: ParentRef = { lane: 'settlement', key: 'release-unstarted' }
	const state = faultReady({ mode: 'paymentHook', target, reason: 'hook fault' }, 0)
	const due = issueProbe(state, 60_000)
	const closed = reduce(due.state, { type: 'parentCommitted', parent: target }, 60_001)
	assert.equal(activeTicket(closed.state), null, 'a parent commit releases its unstarted payment ticket')
	assert.equal(closed.state.inFlight, false)
	const lateStart = reduceStandby(closed.state, {
		type: 'probeStarted', epoch: due.action.epoch, attemptId: due.action.attemptId, fault: due.action.fault,
	}, 60_002)
	assert.equal(activeTicket(lateStart.state), null, 'a late physical start cannot revive the released ticket')
	assert.deepEqual(closed.actions, [{ type: 'alert', code: 'recovered' }])
})

test('only payment tickets can enter the POST phase', () => {
	const cases: Fault[] = [
		{ mode: 'statusProbe', target: { lane: 'withdraw', key: 'post-status' }, reason: 'status read' },
		{ mode: 'lineProofProbe', target: { lane: 'settlement', key: 'post-proof' }, reason: 'line proof' },
		{ mode: 'intakeProbe', target: { lane: 'withdraw', key: null }, reason: 'keyless readiness' },
	]
	for (const fault of cases) {
		const due = issueProbe(faultReady(fault, 0), 60_000)
		const started = reduceWithNewEvent(due.state, {
			type: 'probeStarted', epoch: due.action.epoch, attemptId: due.action.attemptId, fault: due.action.fault,
		}, 60_001).state
		const post = reduceWithNewEvent(started, {
			type: 'probePostStarted', epoch: due.action.epoch, attemptId: due.action.attemptId, fault: due.action.fault,
		}, 60_002)
		assert.equal(activeTicket(post.state)?.phase, 'started', `a ${fault.mode} ticket cannot enter the POST phase`)
		assert.deepEqual(post.actions, [])
	}
})

test('an unstarted ticket can be abandoned without a business effect', () => {
	const target: ParentRef = { lane: 'withdraw', key: 'abandon-unstarted' }
	let state = reduceWithNewEvent(initialStandby(), { type: 'busy', target }, 0).state
	state = reduce(state, { type: 'fault', fault: { mode: 'intakeProbe', target, reason: 'intake fault' } }, 1).state
	state = reduce(state, { type: 'entryCommitted', epoch: state.epoch }, 2).state
	const due = issueProbe(state, 60_001)
	const abandoned = reduceStandby(due.state, {
		type: 'probeResult', epoch: due.action.epoch, attemptId: due.action.attemptId,
		fault: due.action.fault, result: 'wait',
	}, 60_002)
	assert.equal(abandoned.state.inFlight, false, 'abandoning an unstarted ticket releases the physical slot')
	assert.equal(activeTicket(abandoned.state), null)
	assert.equal(abandoned.state.obligations.length, 1, 'abandoning an unstarted ticket keeps its business obligation')
	assert.deepEqual(abandoned.state.runs, due.state.runs, 'abandoning an unstarted ticket does not change failure counts')
	assert.deepEqual(busyFor(abandoned.state, target), { since: 0, alerted: false, target },
		'abandoning an unstarted ticket does not change the busy period')
	assert.deepEqual(abandoned.actions, [], 'abandoning an unstarted ticket emits no alert')
	const businessResult = reduceStandby(due.state, {
		type: 'probeResult', epoch: due.action.epoch, attemptId: due.action.attemptId,
		fault: due.action.fault, result: 'returned',
	}, 60_002)
	assert.equal(activeTicket(businessResult.state)?.phase, 'authorized',
		'a business result still cannot act on an unstarted ticket')
	assert.equal(businessResult.state.inFlight, true)
	assert.equal(businessResult.state.obligations.length, 1)
	assert.deepEqual(businessResult.actions, [])
})

test('a lane with several busy keys reports one busy period', () => {
	const keyA: ParentRef = { lane: 'withdraw', key: 'lane-busy-a' }
	const keyB: ParentRef = { lane: 'withdraw', key: 'lane-busy-b' }
	let state = reduceWithNewEvent(initialStandby(), { type: 'busy', target: keyA }, 0).state
	state = reduceWithNewEvent(state, { type: 'busy', target: keyB }, 0).state
	const first = reduceWithNewEvent(state, { type: 'busy', target: keyA }, 600_000)
	const second = reduceWithNewEvent(first.state, { type: 'busy', target: keyB }, 600_000)
	assert.deepEqual([...first.actions, ...second.actions], [{ type: 'alert', code: 'busy_ten_minutes' }],
		'simultaneous busy keys in one lane share a single period and alert once')
})

test('a same-lane acceptance for another key ends the busy period', () => {
	const busyKey: ParentRef = { lane: 'withdraw', key: 'lane-busy-first' }
	const acceptedKey: ParentRef = { lane: 'withdraw', key: 'lane-busy-second' }
	let state = reduceWithNewEvent(initialStandby(), { type: 'busy', target: busyKey }, 0).state
	state = reduce(state, { type: 'accepted', target: acceptedKey }, 1).state
	assert.equal(busyFor(state, busyKey), undefined, 'an acceptance of any key in the lane ends the lane busy period')
})

test('an unrelated lane acceptance does not end the busy period', () => {
	const withdrawKey: ParentRef = { lane: 'withdraw', key: 'lane-busy-withdraw' }
	const settlementKey: ParentRef = { lane: 'settlement', key: 'lane-busy-settlement' }
	let state = reduceWithNewEvent(initialStandby(), { type: 'busy', target: withdrawKey }, 0).state
	state = reduce(state, { type: 'accepted', target: settlementKey }, 1).state
	assert.deepEqual(busyFor(state, withdrawKey), { since: 0, alerted: false, target: withdrawKey })
})

test("an acceptance in one lane keeps another lane's busy period", () => {
	const withdrawKey: ParentRef = { lane: 'withdraw', key: 'two-lane-withdraw' }
	const settlementKey: ParentRef = { lane: 'settlement', key: 'two-lane-settlement' }
	let state = reduceWithNewEvent(initialStandby(), { type: 'busy', target: withdrawKey }, 0).state
	state = reduceWithNewEvent(state, { type: 'busy', target: settlementKey }, 0).state
	assert.deepEqual(busyFor(state, withdrawKey), { since: 0, alerted: false, target: withdrawKey })
	assert.deepEqual(busyFor(state, settlementKey), { since: 0, alerted: false, target: settlementKey })
	state = reduce(state, { type: 'accepted', target: settlementKey }, 1).state
	assert.equal(busyFor(state, settlementKey), undefined, 'an acceptance ends the settlement lane busy period')
	assert.deepEqual(busyFor(state, withdrawKey), { since: 0, alerted: false, target: withdrawKey },
		'an acceptance in the settlement lane leaves the withdraw busy period unchanged')
})

test('a keyless busy period is ended by a same-lane acceptance', () => {
	const keyless: { lane: 'withdraw'; key: null } = { lane: 'withdraw', key: null }
	const keyed: ParentRef = { lane: 'withdraw', key: 'lane-keyless-cleared' }
	let state = reduceWithNewEvent(initialStandby(), { type: 'busy', target: keyless }, 0).state
	assert.deepEqual(busyFor(state, keyed), { since: 0, alerted: false, target: keyless })
	state = reduce(state, { type: 'accepted', target: keyed }, 1).state
	assert.equal(busyFor(state, keyed), undefined, 'a same-lane keyed acceptance ends a keyless busy period')
})

test('a keyless N1 acceptance ends its lane busy period without releasing the obligation', () => {
	const keyless: { lane: 'withdraw'; key: null } = { lane: 'withdraw', key: null }
	let state = reduceWithNewEvent(initialStandby(), { type: 'busy', target: keyless }, 0).state
	state = reduce(state, {
		type: 'fault', fault: { mode: 'intakeProbe', target: keyless, reason: 'no original request' },
	}, 1).state
	state = reduce(state, { type: 'entryCommitted', epoch: state.epoch }, 2).state
	const due = issueProbe(state, 60_001)
	const accepted = resolveStartedProbe(due.state, due.action, 'accepted', 60_002)
	assert.equal(accepted.state.obligations.length, 1, 'a keyless acceptance cannot release the readiness obligation')
	assert.equal(busyFor(accepted.state, keyless), undefined, 'a keyless acceptance ends the lane busy period')
})

test('a status probe leaves standby only through trusted readiness', () => {
	const target: ParentRef = { lane: 'settlement', key: 'status-probe-exit' }
	let state = initialStandby()
	for (const nowMs of [0, 10_000, 20_000]) {
		state = reduce(state, { type: 'failure', target, kind: 'status_read_failed', reason: 'status unreadable' }, nowMs).state
	}
	state = reduce(state, { type: 'entryCommitted', epoch: state.epoch }, 20_001).state
	assert.equal(state.mode, 'statusProbe')
	const due = issueProbe(state, 80_000)
	for (const result of ['accepted', 'busy', 'returned', 'line_clear', 'wait'] as const) {
		const outcome = resolveStartedProbe(due.state, due.action, result, 80_001)
		assert.equal(outcome.state.obligations.length, 1, `a ${result} result cannot release a status probe`)
		assert.equal(outcome.state.inFlight, false, `a ${result} result releases the physical slot`)
		assert.equal(outcome.state.runs.get(runKey('status_read_failed', target))?.count, 3)
	}
	const ready = resolveStartedProbe(due.state, due.action, 'trusted_ready', 80_001)
	assert.equal(ready.state.obligations.length, 0)
	assert.equal(ready.state.mode, 'running')
	assert.equal(ready.state.entry, 'none')
	assert.equal(ready.state.runs.has(runKey('status_read_failed', target)), false)
	assert.deepEqual(ready.actions, [{ type: 'alert', code: 'recovered' }])
})

test('a keyed intake probe posts at most once and only an acceptance releases it', () => {
	const target: ParentRef = { lane: 'withdraw', key: 'keyed-n1-post' }
	const due = issueProbe(faultReady({ mode: 'intakeProbe', target, reason: 'resend rejected batch' }, 0), 60_000)
	const ticketEvent = { epoch: due.action.epoch, attemptId: due.action.attemptId, fault: due.action.fault }
	const started = reduceStandby(due.state, { type: 'probeStarted', ...ticketEvent }, 60_001).state
	const readiness = reduceStandby(started, { type: 'probeResult', ...ticketEvent, result: 'trusted_ready' }, 60_002)
	assert.equal(readiness.state.obligations.length, 1, 'a readiness result cannot release a keyed payment obligation')
	const posting = reduceStandby(started, { type: 'probePostStarted', ...ticketEvent }, 60_002).state
	assert.equal(activeTicket(posting)?.phase, 'postStarted', 'a current keyed intake obligation may start its POST')
	const accepted = reduceStandby(posting, { type: 'probeResult', ...ticketEvent, result: 'accepted' }, 60_003)
	assert.equal(accepted.state.obligations.length, 0)
	assert.equal(accepted.state.entry, 'none')
	assert.equal(accepted.state.mode, 'running')
	assert.deepEqual(accepted.actions, [{ type: 'alert', code: 'recovered' }])
})

test('a keyless readiness probe that meets busy keeps its obligation', () => {
	const keyless: { lane: 'withdraw'; key: null } = { lane: 'withdraw', key: null }
	const due = issueProbe(faultReady({ mode: 'intakeProbe', target: keyless, reason: 'no original request' }, 0), 60_000)
	const busy = resolveStartedProbe(due.state, due.action, 'busy', 60_002)
	assert.equal(busy.state.obligations.length, 1, 'busy is not readiness')
	assert.equal(busy.state.inFlight, false)
	assert.deepEqual(busyFor(busy.state, keyless), { since: 60_002, alerted: false, target: keyless })
	assert.deepEqual(busy.actions, [])
})
