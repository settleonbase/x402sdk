import assert from 'node:assert/strict'
import test from 'node:test'
import { initialStandby, reduceStandby, type StandbyState, type Target } from './clSignerStandby.js'
import { signerFaultStandby, type SignerEvent } from './clSignerStandbyDriver.js'
import {
	offerReplyEvent,
	parentCommittedEvent,
	proofFailureEvents,
	proofReadEvents,
	readinessEvents,
	readinessReadOf,
	settlementReplyOf,
	statusReadEvents,
	type OfferReply,
	type StatusRead,
} from './clSignerReplyMap.js'
import type { ClLaneReadinessRead } from './clLaneReadiness.js'
import {
	ClPaymentProofStructureError,
	ClSignerReplyError,
	classifySignerError,
	type ClPaymentProof,
} from './vdrPayoutSigner.js'

const KEYED: Target = { lane: 'settlement', key: 's-1' }
const LANE: Target = { lane: 'settlement', key: null }

type Shape = { type: string; kind?: string; mode?: string } | null

function shape(event: SignerEvent | null): Shape {
	if (event === null) return null
	if (event.type === 'fault') return { type: 'fault', mode: event.fault.mode }
	if (event.type === 'failure') return { type: 'failure', kind: event.kind }
	return { type: event.type }
}

/** An admission answer as the shared table classes it: the code and the data reason go through classifySignerError. */
function offer(code: number | null, data?: unknown, retried = false): OfferReply {
	if (code === null) return { category: 'counted', code: null, reason: undefined }
	const cls = classifySignerError(code, 'signer message', data, retried)
	return { category: cls.category, code, reason: cls.reason }
}

function step(state: StandbyState, event: SignerEvent | null, nowMs: number): StandbyState {
	return event === null ? state : reduceStandby(state, event, nowMs).state
}

test('every admission answer maps to its standby event', () => {
	const rows: Array<[string, OfferReply, Shape]> = [
		['accepted', { category: 'accepted', code: null, reason: undefined }, { type: 'accepted' }],
		['busy -32012', offer(-32012), { type: 'busy' }],
		['busy -32004', offer(-32004), { type: 'busy' }],
		['gas -32006', offer(-32006), null],
		['locked -32001', offer(-32001), { type: 'failure', kind: 'cannot_pay' }],
		['generation conflict after retry -32002', offer(-32002, undefined, true), { type: 'failure', kind: 'cannot_pay' }],
		['stop -32003', offer(-32003, { reason: 'stop' }), { type: 'failure', kind: 'cannot_pay' }],
		['upstream -32011', offer(-32011), { type: 'failure', kind: 'send_failed' }],
		['internal -32603', offer(-32603), { type: 'failure', kind: 'send_failed' }],
		['registry -32010', offer(-32010), { type: 'failure', kind: 'send_failed' }],
		['no idle key -32005', offer(-32005), { type: 'failure', kind: 'send_failed' }],
		['transport failure (no code)', offer(null), { type: 'failure', kind: 'send_failed' }],
		['policy with no reason', offer(-32003), { type: 'fault', mode: 'intakeProbe' }],
		['policy route', offer(-32003, { reason: 'route' }), { type: 'fault', mode: 'intakeProbe' }],
		['policy policy', offer(-32003, { reason: 'policy' }), { type: 'fault', mode: 'intakeProbe' }],
		['policy line', offer(-32003, { reason: 'line' }), { type: 'fault', mode: 'lineProofProbe' }],
		['policy unlisted reason', offer(-32003, { reason: 'xyz' }), { type: 'fault', mode: 'intakeProbe' }],
		['invalid params -32602', offer(-32602), null],
		['parse error -32700', offer(-32700), null],
		['invalid request -32600', offer(-32600), null],
		['policy key_conflict', offer(-32003, { reason: 'key_conflict' }), null],
		['policy format', offer(-32003, { reason: 'format' }), null],
		['policy gas_limit_exceeded', offer(-32003, { reason: 'gas_limit_exceeded' }), null],
		['method not found -32601', offer(-32601), { type: 'fault', mode: 'intakeProbe' }],
		['unlisted code -32007', offer(-32007), { type: 'fault', mode: 'intakeProbe' }],
		['unlisted code -32009', offer(-32009), { type: 'fault', mode: 'intakeProbe' }],
	]
	for (const [name, reply, want] of rows) {
		assert.deepEqual(shape(offerReplyEvent(KEYED, reply)), want, name)
	}
	assert.equal(offerReplyEvent(LANE, { category: 'accepted', code: null, reason: undefined }), null, 'a lane-level acceptance has no key to clear')
})

test('status reads and readiness reads map to their standby events', () => {
	const statusRows: Array<[string, StatusRead, Shape[]]> = [
		['wait', { category: 'wait' }, [{ type: 'trustedRead' }]],
		['book', { category: 'book' }, [{ type: 'trustedRead' }]],
		['resend (no record)', { category: 'resend' }, []],
		['resend_counted with a hash', { category: 'resend_counted', hashes: ['0x' + 'aa'.repeat(32)] }, [{ type: 'terminalFailures' }]],
		['resend_counted without a hash', { category: 'resend_counted', hashes: [] }, []],
		['return_rows (key_conflict)', { category: 'return_rows' }, []],
		['busy', { category: 'busy' }, [{ type: 'busy' }]],
		['counted', { category: 'counted' }, [{ type: 'failure', kind: 'status_read_failed' }]],
		['lane_at_once', { category: 'lane_at_once' }, [{ type: 'fault', mode: 'statusProbe' }]],
		['signer_at_once (untrusted or proof defect)', { category: 'signer_at_once' }, [{ type: 'fault', mode: 'statusProbe' }]],
		['line_evidence', { category: 'line_evidence' }, [{ type: 'fault', mode: 'lineProofProbe' }]],
		['wait with lastFailure', { category: 'wait', lastFailure: true }, [{ type: 'fault', mode: 'statusProbe' }]],
		['gas -32006 on a status read: a price wait, never a standby', { category: 'gas', code: -32006 }, []],
	]
	for (const [name, read, want] of statusRows) {
		assert.deepEqual(statusReadEvents(KEYED, read).map(shape), want, name)
	}
	assert.deepEqual(shape(parentCommittedEvent({ lane: 'settlement', key: 's-1' })), { type: 'parentCommitted' })

	const readinessRows: Array<[string, Parameters<typeof readinessEvents>[1], Shape[]]> = [
		['ready', { kind: 'ready' }, [{ type: 'trustedRead' }]],
		['unreadable', { kind: 'unreadable', reason: 'no socket' }, [{ type: 'failure', kind: 'send_failed' }]],
		['not ready, line named', { kind: 'not_ready', line: true, reason: 'line' }, [{ type: 'fault', mode: 'lineProofProbe' }]],
		['not ready, no line', { kind: 'not_ready', line: false, reason: 'closed' }, [{ type: 'failure', kind: 'cannot_pay' }]],
	]
	for (const [name, read, want] of readinessRows) {
		assert.deepEqual(readinessEvents('settlement', read).map(shape), want, name)
	}
})

test('a gas-limit refusal of a multi-row batch is restructured, never a standby, and writes no counted run', () => {
	assert.equal(classifySignerError(-32003, 'over gas limit', { reason: 'gas_limit_exceeded' }).category, 'restructure')
	let state = initialStandby()
	for (const nowMs of [0, 10_000, 20_000, 30_000]) {
		state = step(state, offerReplyEvent(KEYED, offer(-32003, { reason: 'gas_limit_exceeded' })), nowMs)
	}
	assert.equal(signerFaultStandby(state), false, 'four restructure answers do not enter standby')
	assert.equal(state.runs.size, 0, 'nothing is counted')
})

test('a line refusal stands by at once through the line proof probe and writes no counted run', () => {
	const event = offerReplyEvent(KEYED, offer(-32003, { reason: 'line' }))
	assert.deepEqual(shape(event), { type: 'fault', mode: 'lineProofProbe' })
	const state = step(initialStandby(), event, 0)
	assert.equal(state.entry, 'pending', 'the first line refusal enters standby')
	assert.equal(state.obligations.some((fault) => fault.mode === 'lineProofProbe'), true)
	assert.equal(state.runs.size, 0, 'a line refusal is not a counted failure')
})

test('three transport failures a counted interval apart enter standby; an early repeat does not count and a receipt breaks the run', () => {
	const transport = offerReplyEvent(KEYED, offer(null))
	let state = step(initialStandby(), transport, 0)
	state = step(state, transport, 9_999)
	state = step(state, transport, 10_000)
	assert.equal(signerFaultStandby(state), false, 'two counted failures and an early repeat do not enter standby')
	state = step(state, offerReplyEvent(KEYED, offer(-32601)), 10_001)
	assert.equal(signerFaultStandby(state), true, 'control: an unlisted fault enters at once')

	let run = step(initialStandby(), transport, 0)
	run = step(run, transport, 10_000)
	run = step(run, offerReplyEvent(KEYED, { category: 'accepted', code: null, reason: undefined }), 15_000)
	run = step(run, transport, 20_000)
	run = step(run, transport, 30_000)
	assert.equal(signerFaultStandby(run), false, 'an acceptance between the failures starts the count again')

	let three = step(initialStandby(), transport, 0)
	three = step(three, transport, 10_000)
	three = step(three, transport, 20_000)
	assert.equal(three.entry, 'pending', 'three counted failures a counted interval apart enter standby')
})

test('three cannot_pay answers enter standby; cannot_pay and send_failed never share one count', () => {
	const locked = offerReplyEvent(KEYED, offer(-32001))
	let state = initialStandby()
	for (const nowMs of [0, 10_000, 20_000]) state = step(state, locked, nowMs)
	assert.equal(state.entry, 'pending', 'three locked answers enter standby')

	let mixed = step(initialStandby(), offerReplyEvent(KEYED, offer(null)), 0)
	mixed = step(mixed, locked, 10_000)
	mixed = step(mixed, offerReplyEvent(KEYED, offer(null)), 20_000)
	assert.equal(signerFaultStandby(mixed), false, 'two transport failures and one lock do not add up to three')
})

test('busy answers never stand by; the lane alerts once after ten minutes, and an acceptance ends the busy period', () => {
	const busy = offerReplyEvent(KEYED, offer(-32012))
	assert.ok(busy)
	let state = initialStandby()
	let alerts = 0
	for (let nowMs = 0; nowMs <= 660_000; nowMs += 66_000) {
		const result = reduceStandby(state, busy, nowMs)
		state = result.state
		alerts += result.actions.filter((action) => action.type === 'alert' && action.code === 'busy_ten_minutes').length
	}
	assert.equal(signerFaultStandby(state), false, 'busy never enters standby')
	assert.equal(alerts, 1, 'the lane alerts exactly once')
	state = step(state, offerReplyEvent(KEYED, { category: 'accepted', code: null, reason: undefined }), 700_000)
	assert.equal(state.busy.size, 0, 'an acceptance ends the busy period')
})

test('route, policy, an unknown method and unlisted codes stand by at once; a return of rows does not', () => {
	const standsAtOnce: Array<[string, OfferReply]> = [
		['route', offer(-32003, { reason: 'route' })],
		['policy', offer(-32003, { reason: 'policy' })],
		['no reason', offer(-32003)],
		['method not found', offer(-32601)],
		['unlisted code', offer(-32007)],
	]
	for (const [name, reply] of standsAtOnce) {
		assert.equal(signerFaultStandby(step(initialStandby(), offerReplyEvent(KEYED, reply), 0)), true, name)
	}
	const returnsRows: Array<[string, OfferReply]> = [
		['invalid params', offer(-32602)],
		['key_conflict', offer(-32003, { reason: 'key_conflict' })],
		['format', offer(-32003, { reason: 'format' })],
	]
	for (const [name, reply] of returnsRows) {
		assert.equal(signerFaultStandby(step(initialStandby(), offerReplyEvent(KEYED, reply), 0)), false, name)
	}
})

test('readiness: a lane-level acceptance of the readiness read ends the lane run in the reducer', () => {
	const ready = readinessEvents('settlement', { kind: 'ready' })
	let state = step(initialStandby(), readinessEvents('settlement', { kind: 'unreadable', reason: 'no socket' })[0] ?? null, 0)
	state = step(state, readinessEvents('settlement', { kind: 'unreadable', reason: 'no socket' })[0] ?? null, 10_000)
	state = step(state, ready[0] ?? null, 15_000)
	state = step(state, readinessEvents('settlement', { kind: 'unreadable', reason: 'no socket' })[0] ?? null, 20_000)
	assert.equal(signerFaultStandby(state), false, 'a readiness success between the unreadable reads breaks the count')
})

test('readiness: a signer that does not know the readiness request stands the lane by at once; the settlement lane is not gated by withdrawReady', () => {
	const unknown: ClLaneReadinessRead = { kind: 'unavailable', reason: 'readiness: signer refused', category: 'signer_at_once' }
	assert.deepEqual(readinessReadOf(unknown), { kind: 'signer_at_once', reason: 'readiness: signer refused' })
	assert.deepEqual(readinessReadOf(unknown, 'settlement'), { kind: 'signer_at_once', reason: 'readiness: signer refused' })
	assert.deepEqual(shape(readinessEvents('withdraw', readinessReadOf(unknown))[0] ?? null), { type: 'fault', mode: 'intakeProbe' })
	const standby = step(initialStandby(), readinessEvents('settlement', readinessReadOf(unknown))[0] ?? null, 0)
	assert.equal(signerFaultStandby(standby), true, 'one readiness answer of the signer-at-once class is enough: no count of three')
	const notReady: ClLaneReadinessRead = { kind: 'ready', readiness: { ...READINESS_FIELDS, withdrawReady: false, reasons: ['paused'] } }
	assert.deepEqual(readinessReadOf(notReady, 'settlement'), { kind: 'ready' }, 'the settlement lane is not gated by withdrawReady')
	assert.deepEqual(readinessReadOf(notReady), { kind: 'not_ready', line: false, reason: 'paused' }, 'the withdraw lane is still gated')
	const routeRefused: ClLaneReadinessRead = { kind: 'unavailable', reason: 'readiness: route' }
	assert.deepEqual(readinessReadOf(routeRefused), { kind: 'unreadable', reason: 'readiness: route' }, 'a refusal with no signer-at-once class stays a counted unreadable read')
})

test('readiness: a -32003 route refusal of the readiness read is a counted read (three a counted interval apart stand the lane by); -32601 stands it by on one read', () => {
	// readClLaneReadiness turns a -32003 route refusal into an unavailable read with no category, so it reaches here as a counted unreadable read.
	const route: ClLaneReadinessRead = { kind: 'unavailable', reason: 'readiness: route' }
	const routeEvent = readinessEvents('withdraw', readinessReadOf(route))[0] ?? null
	let counted = step(initialStandby(), routeEvent, 0)
	counted = step(counted, routeEvent, 10_000)
	assert.equal(signerFaultStandby(counted), false, 'two route refusals of the readiness read do not enter standby')
	counted = step(counted, routeEvent, 20_000)
	assert.equal(signerFaultStandby(counted), true, 'three route refusals of the readiness read a counted interval apart enter standby')

	// readClLaneReadiness turns a -32601 answer into an unavailable read of the signer-at-once class: one read is enough.
	const unknown: ClLaneReadinessRead = { kind: 'unavailable', reason: 'readiness: signer refused', category: 'signer_at_once' }
	const onceEvent = readinessEvents('withdraw', readinessReadOf(unknown))[0] ?? null
	assert.equal(signerFaultStandby(step(initialStandby(), onceEvent, 0)), true, 'one -32601 readiness read enters standby at once')
})

const READINESS_FIELDS = { withdrawReady: true, fullyReady: true, wallets: [], epoch: '0'.repeat(32), withdrawMaxItems: 1, reasons: [] as string[] }

test('the withdraw lane readiness maps to the readiness reads; the line is named by the signer', () => {
	const unavailable: ClLaneReadinessRead = { kind: 'unavailable', reason: 'no socket' }
	const ready: ClLaneReadinessRead = { kind: 'ready', readiness: { ...READINESS_FIELDS } }
	const line: ClLaneReadinessRead = { kind: 'ready', readiness: { ...READINESS_FIELDS, withdrawReady: false, reasons: ['line'] } }
	const other: ClLaneReadinessRead = { kind: 'ready', readiness: { ...READINESS_FIELDS, withdrawReady: false, reasons: ['paused', 'x'] } }
	assert.deepEqual(readinessReadOf(unavailable), { kind: 'unreadable', reason: 'no socket' })
	assert.deepEqual(readinessReadOf(ready), { kind: 'ready' })
	assert.deepEqual(readinessReadOf(line), { kind: 'not_ready', line: true, reason: 'line' })
	assert.deepEqual(readinessReadOf(other), { kind: 'not_ready', line: false, reason: 'paused,x' })
	assert.deepEqual(shape(readinessEvents('withdraw', readinessReadOf(line))[0] ?? null), { type: 'fault', mode: 'lineProofProbe' })
})

test('a structural proof failure stands by at once through the status probe; any other read failure counts', () => {
	assert.deepEqual(
		proofFailureEvents(KEYED, new ClPaymentProofStructureError('version_mismatch')).map(shape),
		[{ type: 'fault', mode: 'statusProbe' }],
		'a structural failure is not dropped',
	)
	assert.deepEqual(proofFailureEvents(KEYED, new Error('socket reset')).map(shape), [{ type: 'failure', kind: 'status_read_failed' }])
})

/** A settlement proof with no payment record and the given terminal failure hashes (the status is not a payment record). */
function proofWith(failures: string[], cancelled: string[] = []): ClPaymentProof {
	return { status: 'UNKNOWN', settlementSelector: '0x', rows: [], failures, cancelledFailures: cancelled, gasLimitRefusals: [] }
}

test('a settlement proof read counts each terminal failure hash once; three distinct hashes stand the parent by', () => {
	const feed = (state: ReturnType<typeof initialStandby>, events: SignerEvent[]): ReturnType<typeof initialStandby> =>
		events.reduce((acc, event) => step(acc, event, 0), state)
	let state = initialStandby()
	state = feed(state, proofReadEvents(KEYED, proofWith(['h1'])))
	state = feed(state, proofReadEvents(KEYED, proofWith(['h1', 'h2'])))
	state = feed(state, proofReadEvents(KEYED, proofWith(['h1', 'h2', 'h3'])))
	assert.equal(state.obligations.some((fault) => fault.mode === 'paymentHook'), false, 'two new hashes after the baseline do not stand the parent by')
	state = feed(state, proofReadEvents(KEYED, proofWith(['h1', 'h2', 'h3', 'h4'], ['h4'])))
	assert.equal(state.obligations.some((fault) => fault.mode === 'paymentHook'), true, 'the third new hash stands the parent by')
})

test('a settlement post failure keeps the class and the code of a signer answer; any other failure counts with no code', () => {
	const cls = classifySignerError(-32011, 'upstream', undefined, false)
	const signerRefusal = new ClSignerReplyError(cls)
	assert.equal(settlementReplyOf(signerRefusal).code, -32011)
	assert.deepEqual(shape(offerReplyEvent(KEYED, settlementReplyOf(signerRefusal))), { type: 'failure', kind: 'send_failed' })
	assert.deepEqual(shape(offerReplyEvent(KEYED, settlementReplyOf(new Error('socket reset')))), { type: 'failure', kind: 'send_failed' })
})

test('a resend class is resent under its key, never a standby; a class the table does not know still stands by at once', () => {
	for (const category of ['resend', 'resend_counted', 'wait', 'book', 'skip_alert'] as const) {
		assert.equal(offerReplyEvent(KEYED, { category, code: null, reason: undefined }), null, `${category} is not a standby`)
	}
	const unknown = offerReplyEvent(KEYED, { category: 'not_a_class' as OfferReply['category'], code: null, reason: undefined })
	assert.deepEqual(shape(unknown), { type: 'fault', mode: 'intakeProbe' }, 'an unknown class stands by at once')
})
