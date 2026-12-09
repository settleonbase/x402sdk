export type Lane = 'withdraw' | 'settlement'
export type ParentRef = Readonly<{ lane: Lane; key: string }>
export type Target = ParentRef | Readonly<{ lane: Lane; key: null }>
export type FailureKind = 'send_failed' | 'cannot_pay' | 'status_read_failed'
export type Mode = 'running' | 'intakeProbe' | 'paymentHook' | 'statusProbe' | 'lineProofProbe'

export type Fault =
	| { mode: 'intakeProbe' | 'statusProbe' | 'lineProofProbe'; target: Target; reason: string }
	| { mode: 'paymentHook'; target: ParentRef; reason: string }

export type ProbeTicket = Readonly<{
	epoch: number
	attemptId: number
	mode: Mode
	lane: Lane
	key: string | null
}>

export type StandbyState = Readonly<{
	mode: Mode
	epoch: number
	entry: 'none' | 'pending' | 'ready'
	obligations: readonly Fault[]
	retryAt: number | null
	attemptId: number
	inFlight: boolean
	activeTicket: Readonly<{
		ticket: ProbeTicket
		phase: 'authorized' | 'started' | 'postStarted'
		obligationId: number
		revoked: boolean
	}> | null
	obligationIds: ReadonlyMap<string, number>
	nextObligationId: number
	probeCursor: ReadonlyMap<Mode, string>
	runs: ReadonlyMap<string, { count: number; nextAt: number }>
	terminal: ReadonlyMap<string, { seen: ReadonlySet<string>; count: number }>
	busy: ReadonlyMap<string, Readonly<{ since: number; alerted: boolean; target: Target }>>
}>

export type StandbyEvent =
	| { type: 'failure'; target: Target; kind: FailureKind; reason: string }
	| { type: 'busy'; target: Target }
	| { type: 'accepted'; target: ParentRef }
	| { type: 'trustedRead'; target: Target }
	| { type: 'terminalFailures'; parent: ParentRef; hashes: readonly string[] }
	| { type: 'parentCommitted'; parent: ParentRef }
	| { type: 'fault'; fault: Fault }
	| { type: 'entryCommitted'; epoch: number }
	| { type: 'tick'; permitted: boolean }
	| { type: 'probeStarted'; epoch: number; attemptId: number; fault: Fault }
	| { type: 'probePostStarted'; epoch: number; attemptId: number; fault: Fault }
	| {
		type: 'probeResult'
		epoch: number
		attemptId: number
		fault: Fault
		result:
			| 'accepted'
			| 'busy'
			| 'returned'
			| 'trusted_ready'
			| 'line_clear'
			| 'wait'
	}

export type StandbyAction =
	| { type: 'enter'; epoch: number }
	| { type: 'probe'; epoch: number; attemptId: number; fault: Fault }
	| { type: 'alert'; code: 'entered' | 'recovered' | 'busy_ten_minutes' }

const FAILURE_LIMIT = 3
const PROBE_SPACING_MS = 60_000
const BUSY_ALERT_MS = 10 * 60_000

type Reduction = { state: StandbyState; actions: readonly StandbyAction[] }

export function initialStandby(): StandbyState {
	return {
		mode: 'running',
		epoch: 0,
		entry: 'none',
		obligations: [],
		retryAt: null,
		attemptId: 0,
		inFlight: false,
		activeTicket: null,
		obligationIds: new Map(),
		nextObligationId: 1,
		probeCursor: new Map(),
		runs: new Map(),
		terminal: new Map(),
		busy: new Map(),
	}
}

function unchanged(state: StandbyState): Reduction {
	return { state, actions: [] }
}

function targetId(target: Target): string {
	return JSON.stringify([target.lane, target.key])
}

function parentId(parent: ParentRef): string {
	return JSON.stringify([parent.lane, parent.key])
}

function runId(kind: FailureKind, target: Target): string {
	return JSON.stringify([kind, target.lane, target.key])
}

function faultId(fault: Fault): string {
	return JSON.stringify([fault.mode, targetId(fault.target)])
}

function sameFault(left: Fault, right: Fault): boolean {
	return faultId(left) === faultId(right)
}

function modeFor(obligations: readonly Fault[]): Mode {
	if (obligations.some((fault) => fault.mode === 'lineProofProbe')) return 'lineProofProbe'
	if (obligations.some((fault) => fault.mode === 'paymentHook')) return 'paymentHook'
	if (obligations.some((fault) => fault.mode === 'statusProbe')) return 'statusProbe'
	if (obligations.some((fault) => fault.mode === 'intakeProbe')) return 'intakeProbe'
	return 'running'
}

function ticketFor(epoch: number, attemptId: number, fault: Fault): ProbeTicket {
	return {
		epoch,
		attemptId,
		mode: fault.mode,
		lane: fault.target.lane,
		key: fault.target.key,
	}
}

function sameTicket(left: ProbeTicket, right: ProbeTicket): boolean {
	return left.epoch === right.epoch && left.attemptId === right.attemptId &&
		left.mode === right.mode && left.lane === right.lane && left.key === right.key
}

function activeTicketForEvent(state: StandbyState, event: {
	epoch: number
	attemptId: number
	fault: Fault
}): ProbeTicket | null {
	const active = state.activeTicket
	if (!active) return null
	const eventTicket = ticketFor(event.epoch, event.attemptId, event.fault)
	return sameTicket(active.ticket, eventTicket) ? active.ticket : null
}

function addFault(state: StandbyState, fault: Fault, nowMs: number): Reduction {
	const existing = state.obligations.find((item) => sameFault(item, fault))
	if (existing) return unchanged(state)

	const obligations = [...state.obligations, fault]
	const entering = state.entry === 'none'
	const epoch = entering ? state.epoch + 1 : state.epoch
	const obligationIds = new Map(state.obligationIds)
	const obligationId = state.nextObligationId
	obligationIds.set(faultId(fault), obligationId)
	let activeTicket = state.activeTicket
	let inFlight = state.inFlight
	const isPaymentPermit = activeTicket?.ticket.mode === 'paymentHook' ||
		(activeTicket?.ticket.mode === 'intakeProbe' && activeTicket.ticket.key !== null)
	if (fault.mode === 'lineProofProbe' && isPaymentPermit && activeTicket) {
		if (activeTicket.phase === 'authorized') {
			activeTicket = null
			inFlight = false
		} else if (activeTicket.phase === 'started') {
			activeTicket = { ...activeTicket, revoked: true }
		}
	}
	const next: StandbyState = {
		...state,
		mode: modeFor(obligations),
		epoch,
		entry: entering ? 'pending' : state.entry,
		obligations,
		obligationIds,
		nextObligationId: obligationId + 1,
		retryAt: state.retryAt ?? nowMs + PROBE_SPACING_MS,
		activeTicket,
		inFlight,
	}
	return {
		state: next,
		actions: entering ? [{ type: 'enter', epoch }] : [],
	}
}

function finishIfClear(state: StandbyState): Reduction {
	if (state.obligations.length > 0) {
		return { state: { ...state, mode: modeFor(state.obligations) }, actions: [] }
	}
	if (state.activeTicket !== null || state.inFlight) return { state, actions: [] }
	if (state.entry === 'none') return { state: { ...state, mode: 'running' }, actions: [] }
	if (state.entry === 'pending') return { state, actions: [] }
	return {
		state: {
			...state,
			mode: 'running',
			entry: 'none',
			retryAt: null,
			inFlight: false,
			activeTicket: null,
		},
		actions: [{ type: 'alert', code: 'recovered' }],
	}
}

function clearIntakeRuns(
	runs: StandbyState['runs'],
	target: Target,
): ReadonlyMap<string, { count: number; nextAt: number }> {
	const next = new Map(runs)
	for (const kind of ['send_failed', 'cannot_pay'] as const) {
		next.delete(runId(kind, target))
		next.delete(runId(kind, { lane: target.lane, key: null }))
	}
	return next
}

function clearReadRuns(
	runs: StandbyState['runs'],
	target: Target,
): ReadonlyMap<string, { count: number; nextAt: number }> {
	const next = new Map(runs)
	next.delete(runId('status_read_failed', target))
	return next
}

// A lane-level success (the readiness read says the lane is up) breaks the run of counted failures of that lane, so the
// three-in-a-row count starts again. Both keyed and lane-level runs of the lane end.
function clearLaneCountedRuns(
	runs: StandbyState['runs'],
	lane: Lane,
): ReadonlyMap<string, { count: number; nextAt: number }> {
	const next = new Map(runs)
	for (const id of runs.keys()) {
		const [kind, runLane] = JSON.parse(id) as [FailureKind, Lane, string | null]
		if ((kind === 'send_failed' || kind === 'cannot_pay') && runLane === lane) next.delete(id)
	}
	return next
}

function recordBusy(state: StandbyState, target: Target, nowMs: number): Reduction {
	const id = target.lane
	const previous = state.busy.get(id)
	const busy = previous ?? { since: nowMs, alerted: false, target }
	const shouldAlert = !busy.alerted && nowMs >= busy.since + BUSY_ALERT_MS
	const busyPeriods = new Map(state.busy)
	busyPeriods.set(id, shouldAlert ? { ...busy, alerted: true } : busy)
	return {
		state: { ...state, busy: busyPeriods },
		actions: shouldAlert ? [{ type: 'alert', code: 'busy_ten_minutes' }] : [],
	}
}

// A busy period belongs to a lane: keys in the same lane share one period,
// and an acceptance of any key in the lane ends it.
function clearBusyForLane(state: StandbyState, lane: Lane): StandbyState {
	if (!state.busy.has(lane)) return state
	const busyPeriods = new Map(state.busy)
	busyPeriods.delete(lane)
	return { ...state, busy: busyPeriods }
}

function enterFaultForFailure(
	state: StandbyState,
	event: Extract<StandbyEvent, { type: 'failure' }>,
	nowMs: number,
): Reduction {
	const id = runId(event.kind, event.target)
	const prior = state.runs.get(id)
	if (prior && nowMs < prior.nextAt) return unchanged(state)

	const count = Math.min(FAILURE_LIMIT, (prior?.count ?? 0) + 1)
	const runs = new Map(state.runs)
	runs.set(id, { count, nextAt: nowMs + 10_000 })
	const next = { ...state, runs }
	if (count >= 3) {
		const mode = event.kind === 'status_read_failed' ? 'statusProbe' : 'intakeProbe'
		return addFault(next, { mode, target: event.target, reason: event.reason }, nowMs)
	}
	return { state: next, actions: [] }
}

function probeFaultFor(state: StandbyState): Fault | undefined {
	const candidates = state.obligations.filter((fault) => fault.mode === state.mode)
	if (candidates.length === 0) return state.obligations[0]
	const previousId = state.probeCursor.get(state.mode)
	const previousIndex = candidates.findIndex((fault) => faultId(fault) === previousId)
	return candidates[(previousIndex + 1 + candidates.length) % candidates.length]
}

function finishProbe(
	state: StandbyState,
	fault: Fault,
	terminal: ReadonlyMap<string, { seen: ReadonlySet<string>; count: number }> = state.terminal,
): Reduction {
	const hadObligation = state.obligations.some((item) => sameFault(item, fault))
	const obligations = state.obligations.filter((item) => !sameFault(item, fault))
	const obligationIds = new Map(state.obligationIds)
	if (hadObligation) obligationIds.delete(faultId(fault))
	return finishIfClear({
		...state,
		obligations,
		obligationIds,
		terminal,
		mode: obligations.length > 0 ? modeFor(obligations) : state.mode,
	})
}

export function reduceStandby(
	state: StandbyState,
	event: StandbyEvent,
	nowMs: number,
): { state: StandbyState; actions: readonly StandbyAction[] } {
	switch (event.type) {
		case 'busy':
			return recordBusy(state, event.target, nowMs)

		case 'failure':
			return enterFaultForFailure(state, event, nowMs)

		case 'accepted': {
			const cleaned = clearBusyForLane(state, event.target.lane)
			return {
				state: { ...cleaned, runs: clearIntakeRuns(state.runs, event.target) },
				actions: [],
			}
		}

		case 'trustedRead': {
			const read = clearReadRuns(state.runs, event.target)
			return {
				state: { ...state, runs: event.target.key === null ? clearLaneCountedRuns(read, event.target.lane) : read },
				actions: [],
			}
		}

		case 'terminalFailures': {
			const id = parentId(event.parent)
			const prior = state.terminal.get(id)
			if (!prior) {
				const terminal = new Map(state.terminal)
				terminal.set(id, { seen: new Set(event.hashes), count: 0 })
				return { state: { ...state, terminal }, actions: [] }
			}
			const seen = new Set(prior.seen)
			let count = prior.count
			for (const hash of event.hashes) {
				if (seen.has(hash)) continue
				seen.add(hash)
				count += 1
			}
			const terminal = new Map(state.terminal)
			terminal.set(id, { seen, count })
			const next = { ...state, terminal }
			if (count < 3) return { state: next, actions: [] }
			return addFault(next, {
				mode: 'paymentHook',
				target: event.parent,
				reason: 'three distinct terminal payment failures',
			}, nowMs)
		}

		case 'parentCommitted': {
			const id = parentId(event.parent)
			const terminal = new Map(state.terminal)
			terminal.delete(id)
			const closedHooks = state.obligations.filter(
				(fault) => fault.mode === 'paymentHook' && parentId(fault.target) === id,
			)
			const obligations = state.obligations.filter(
				(fault) => !(fault.mode === 'paymentHook' && parentId(fault.target) === id),
			)
			const obligationIds = new Map(state.obligationIds)
			for (const fault of closedHooks) {
				obligationIds.delete(faultId(fault))
			}
			const active = state.activeTicket
			const closesActiveHook = active?.ticket.mode === 'paymentHook' &&
				active.ticket.lane === event.parent.lane && active.ticket.key === event.parent.key
			let activeTicket = active
			if (closesActiveHook && active?.phase === 'authorized') activeTicket = null
			return finishIfClear({
				...state,
				terminal,
				obligations,
				obligationIds,
				activeTicket,
				inFlight: activeTicket !== null,
				mode: obligations.length > 0 ? modeFor(obligations) : state.mode,
			})
		}

		case 'fault':
			return addFault(state, event.fault, nowMs)

		case 'entryCommitted': {
			if (state.entry !== 'pending' || event.epoch !== state.epoch) return unchanged(state)
			const committed = { ...state, entry: 'ready' as const }
			const result = finishIfClear(committed)
			return {
				state: result.state,
				actions: [{ type: 'alert', code: 'entered' }, ...result.actions],
			}
		}

		case 'tick': {
			if (!event.permitted) return unchanged(state)
			if (state.entry !== 'ready' || state.mode === 'running' || state.inFlight) return unchanged(state)
			if (state.retryAt !== null && nowMs < state.retryAt) return unchanged(state)
			const fault = probeFaultFor(state)
			if (!fault) return unchanged(state)
			const obligationId = state.obligationIds.get(faultId(fault))
			if (obligationId === undefined) return unchanged(state)
			const attemptId = state.attemptId + 1
			const ticket = ticketFor(state.epoch, attemptId, fault)
			const activeTicket = { ticket, phase: 'authorized' as const, obligationId, revoked: false }
			const probeCursor = new Map(state.probeCursor)
			probeCursor.set(fault.mode, faultId(fault))
			const next: StandbyState = {
				...state,
				attemptId,
				activeTicket,
				probeCursor,
				inFlight: true,
				retryAt: nowMs + PROBE_SPACING_MS,
			}
			return {
				state: next,
				actions: [{ type: 'probe', epoch: state.epoch, attemptId, fault }],
			}
		}

		case 'probeStarted': {
			const ticket = activeTicketForEvent(state, event)
			if (!ticket || state.activeTicket?.phase !== 'authorized') return unchanged(state)
			return {
				state: { ...state, activeTicket: { ...state.activeTicket, ticket, phase: 'started' }, inFlight: true },
				actions: [],
			}
		}

		case 'probePostStarted': {
			const ticket = activeTicketForEvent(state, event)
			const active = state.activeTicket
			if (!ticket || !active || active.phase !== 'started' || active.revoked) return unchanged(state)
			const permitIsCurrent = active.obligationId === state.obligationIds.get(faultId(event.fault)) &&
				state.obligations.some((item) => sameFault(item, event.fault))
			if (!permitIsCurrent) return unchanged(state)
			const canPost = ticket.mode === 'paymentHook' ||
				(ticket.mode === 'intakeProbe' && ticket.key !== null)
			if (!canPost) return unchanged(state)
			return {
				state: { ...state, activeTicket: { ...active, phase: 'postStarted' } },
				actions: [],
			}
		}

		case 'probeResult': {
			const ticket = activeTicketForEvent(state, event)
			const active = state.activeTicket
			if (!ticket || !active) return unchanged(state)
			if (active.phase === 'authorized') {
				if (event.result !== 'wait') return unchanged(state)
				return finishIfClear({ ...state, activeTicket: null, inFlight: false })
			}

			const cleaned: StandbyState = {
				...state,
				activeTicket: null,
				inFlight: false,
			}
			const currentObligationId = state.obligationIds.get(faultId(event.fault))
			const faultIsCurrent = !active.revoked && active.obligationId === currentObligationId &&
				state.obligations.some((item) => sameFault(item, event.fault))
			if (!faultIsCurrent || event.result === 'wait') return finishIfClear(cleaned)

			if (event.fault.mode === 'intakeProbe') {
				if (event.fault.target.key === null && event.result === 'trusted_ready') {
					return finishProbe({
						...cleaned,
						runs: clearIntakeRuns(cleaned.runs, event.fault.target),
					}, event.fault)
				}
				if (event.result === 'accepted') {
					const accepted = clearBusyForLane(cleaned, event.fault.target.lane)
					if (event.fault.target.key === null) return finishIfClear(accepted)
					return finishProbe({
						...accepted,
						runs: clearIntakeRuns(cleaned.runs, event.fault.target),
					}, event.fault)
				}
				if (event.result === 'busy') {
					const busy = recordBusy(cleaned, event.fault.target, nowMs)
					if (event.fault.target.key === null) return busy
					const finished = finishProbe(busy.state, event.fault)
					return { state: finished.state, actions: [...busy.actions, ...finished.actions] }
				}
				if (event.fault.target.key !== null && event.result === 'returned') {
					return finishProbe(cleaned, event.fault)
				}
				return finishIfClear(cleaned)
			}

			if (event.fault.mode === 'statusProbe') {
				if (event.result === 'trusted_ready') {
					return finishProbe({
						...cleaned,
						runs: clearReadRuns(cleaned.runs, event.fault.target),
					}, event.fault)
				}
				return finishIfClear(cleaned)
			}

			if (event.fault.mode === 'lineProofProbe') {
				if (event.result === 'line_clear') return finishProbe(cleaned, event.fault)
				return finishIfClear(cleaned)
			}
			return finishIfClear(cleaned)
		}
	}
}
