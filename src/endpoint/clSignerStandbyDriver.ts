import {
	initialStandby,
	reduceStandby,
	type Fault,
	type Lane,
	type Mode,
	type ProbeTicket,
	type StandbyAction,
	type StandbyEvent,
	type StandbyState,
	type Target,
} from './clSignerStandby.js'
import type { SignerReplyCategory } from './vdrPayoutSigner'
import { createHash } from 'node:crypto'

// Driver for the signer fault standby. The pure reducer (clSignerStandby.ts) decides; this module executes its
// actions. Every rule is taken from the driver contract: one serial queue (read, reduce, replace, run actions in
// order), one monotonic clock, a probe ticket that always ends in exactly one probeResult, and a payment POST only
// after the reducer has confirmed the ticket. Standby state is not persisted: a restart begins with initialStandby().

export type ProbeResult = Extract<StandbyEvent, { type: 'probeResult' }>['result']
export type ReadStep = ProbeResult | 'continue'
export type AlertCode = Extract<StandbyAction, { type: 'alert' }>['code']
// Driver-only alert: a probe read that waited three times in a row for the same fault. It changes no standby state.
export type DriverAlertCode = AlertCode | 'probe_wait_repeated' | 'probe_failed'
export type AlertDetail = { mode: Fault['mode']; lane: Lane; reasonClass: string; keyHash: string }
const WAIT_REPEAT_ALERT_AT = 3

export type DriverDeps = {
	// Monotonic milliseconds. The same clock is used for every event; it must never run backwards.
	nowMs(): number
	// Enter action: stop the chain and follow reads, write their positions to disk, drop the unsent queue (sent
	// requests of unknown result stay in flight). Resolves only after the write succeeds; a rejection keeps the
	// standby pending and the driver retries on the next tick.
	enterStandby(epoch: number): Promise<void>
	// Enter action, after the positions are on disk: drop the requests not yet handed to the signer. Requests
	// already handed over (result unknown) are kept and are never dropped and re-sent here.
	dropUnsent(): void
	// Read-only physical request for a ticket (status read, pre-read, line gate read). For payment-type tickets it
	// returns 'continue' when the POST is still needed. It must honour the abort signal.
	read(ticket: ProbeTicket, fault: Fault, signal: AbortSignal): Promise<ReadStep>
	// Payment POST with the original request id and body. Called at most once per ticket, and only after the reducer
	// confirmed the POST gate for that ticket. It must honour the abort signal.
	post(ticket: ProbeTicket, fault: Fault, signal: AbortSignal): Promise<ProbeResult>
	// Business STOP and stop switch, evaluated now. Used by the tick and re-checked before the ticket starts and
	// before the POST.
	permitted(): boolean
	// Alert delivery. A failure here does not change the standby; state.entry is the only authority for recovery.
	alert(code: DriverAlertCode, detail?: AlertDetail): void
	// Hard limit for one probe ticket. On expiry the ticket is answered with 'wait' and released.
	probeTimeoutMs: number
}

// Events that the signer path sends. The driver itself sends tick, probe lifecycle events and entryCommitted.
export type SignerEvent = Exclude<StandbyEvent, { type: 'tick' | 'probeStarted' | 'probePostStarted' | 'probeResult' | 'entryCommitted' }>

export type SignerStandbyDriver = {
	// The last state committed by the queue. Synchronous; the scan gate reads it on every pass.
	current(): StandbyState
	// Sends a signer-path event through the queue.
	send(event: SignerEvent): Promise<void>
	// One periodic pass (about once per second). Evaluates permitted at the moment the reducer runs.
	tick(): Promise<void>
	// Resolves once every queued event has been reduced and its actions have been started.
	drain(): Promise<void>
}

export function createSignerStandbyDriver(deps: DriverDeps): SignerStandbyDriver {
	let state: StandbyState = initialStandby()
	let tail: Promise<unknown> = Promise.resolve()
	let enterInFlight: number | null = null
	// The fault that produced each entry, by epoch. The entered alert names it even when it has closed before the commit.
	const firstCauses = new Map<number, Fault>()

	// Serial queue: a job starts only after the previous job has returned, so read, reduce and replace are never
	// interleaved with another event.
	function enqueue<T>(job: () => T): Promise<T> {
		const run = tail.then(job)
		tail = run.catch(() => undefined)
		return run
	}

	// A probe answer counts only while its ticket is the active one, decided before the reduction in the same queue job.
	type WaitNote = 'count' | 'reset' | 'hold'
	type ProbeNote = { ticket: ProbeTicket; fault: Fault; note: WaitNote; result: ReadStep }
	function reduceWith(build: () => StandbyEvent, probe?: ProbeNote): Promise<StandbyState> {
		return enqueue(() => {
			const event = build()
			if (probe) noteIfActive(probe)
			const reduced = reduceStandby(state, event, deps.nowMs())
			state = reduced.state
			// The first cause of an entry is the fault that this reduction added: the last obligation of the new state.
			for (const action of reduced.actions) {
				if (action.type !== 'enter') continue
				const added = state.obligations[state.obligations.length - 1]
				if (added) firstCauses.set(action.epoch, added)
			}
			pruneWaits()
			const cause = event.type === 'entryCommitted' ? firstCauses.get(event.epoch) : undefined
			for (const action of reduced.actions) execute(action, cause)
			if (event.type === 'entryCommitted') firstCauses.delete(event.epoch)
			return state
		})
	}

	function noteIfActive(probe: ProbeNote): void {
		const active = state.activeTicket
		// A revoked ticket is stale: its late answer counts nothing.
		if (active && !active.revoked && sameTicket(active.ticket, probe.ticket)) noteProbe(probe.fault, probe.note, probe.result)
	}

	function noteIfCurrent(probe: ProbeNote): Promise<void> {
		return enqueue(() => noteIfActive(probe))
	}

	function dispatchEvent(event: StandbyEvent): Promise<StandbyState> {
		return reduceWith(() => event)
	}

	function snapshot(): Promise<StandbyState> {
		return enqueue(() => state)
	}

	function startEnter(epoch: number): void {
		if (enterInFlight === epoch) return
		enterInFlight = epoch
		deps.enterStandby(epoch).then(
			() => {
				enterInFlight = null
				deps.dropUnsent()
				return dispatchEvent({ type: 'entryCommitted', epoch })
			},
			() => {
				enterInFlight = null
			},
		).catch(() => undefined)
	}

	// Consecutive read waits per fault. Only physical read waits count; STOP re-check waits do not. Any other result clears the count, and so
	// does the fault leaving the obligations. The alert is sent once per run at WAIT_REPEAT_ALERT_AT.
	const waitRuns = new Map<string, number>()
	function faultKey(fault: Fault): string {
		return fault.mode + '|' + fault.target.lane + '|' + (fault.target.key ?? '')
	}
	function keyHash(key: string | null): string {
		return key === null ? 'none' : createHash('sha256').update(key).digest('hex').slice(0, 8)
	}
	function noteProbe(fault: Fault, note: WaitNote, result: ReadStep): void {
		const key = faultKey(fault)
		if (note === 'hold') return
		if (note === 'reset' || result !== 'wait') { waitRuns.delete(key); return }
		const runs = (waitRuns.get(key) ?? 0) + 1
		waitRuns.set(key, runs)
		if (runs !== WAIT_REPEAT_ALERT_AT) return
		try {
			deps.alert('probe_wait_repeated', { mode: fault.mode, lane: fault.target.lane, reasonClass: standbyClassKey(fault.reason), keyHash: keyHash(fault.target.key) })
		} catch {
			// Delivery may fail; the standby is unchanged.
		}
	}
	function pruneWaits(): void {
		const live = new Set(state.obligations.map(faultKey))
		for (const key of [...waitRuns.keys()]) if (!live.has(key)) waitRuns.delete(key)
	}

	// The entered alert takes its detail from the fault that produced the entry, not from the obligation list.
	function enteredDetail(fault: Fault | undefined): AlertDetail | undefined {
		if (!fault) return undefined
		return { mode: fault.mode, lane: fault.target.lane, reasonClass: standbyClassKey(fault.reason), keyHash: keyHash(fault.target.key) }
	}

	function execute(action: StandbyAction, cause: Fault | undefined): void {
		switch (action.type) {
			case 'enter':
				startEnter(action.epoch)
				return
			case 'probe':
				void runProbe(action).catch(() => undefined)
				return
			case 'alert':
				try {
					const detail = action.code === 'entered' ? enteredDetail(cause) : undefined
					if (detail === undefined) deps.alert(action.code)
					else deps.alert(action.code, detail)
				} catch {
					// Delivery may fail; recovery follows state.entry, not this alert.
				}
				return
		}
	}

	function isPostTicket(fault: Fault): boolean {
		return fault.mode === 'paymentHook' || (fault.mode === 'intakeProbe' && fault.target.key !== null)
	}

	function sameTicket(left: ProbeTicket, right: ProbeTicket): boolean {
		return left.epoch === right.epoch && left.attemptId === right.attemptId &&
			left.mode === right.mode && left.lane === right.lane && left.key === right.key
	}

	// One probe ticket, following the driver contract step by step. Exactly one probeResult is sent, unless the
	// ticket was already released by the reducer, in which case nothing is sent.
	async function runProbe(action: Extract<StandbyAction, { type: 'probe' }>): Promise<void> {
		const { epoch, attemptId, fault } = action
		const ticket: ProbeTicket = {
			epoch,
			attemptId,
			mode: fault.mode,
			lane: fault.target.lane,
			key: fault.target.key,
		}
		const controller = new AbortController()
		let settled = false
		const settle = async (result: ReadStep, note: WaitNote): Promise<void> => {
			if (settled) return
			settled = true
			// The result is the probe's one answer. Its note applies only while this ticket is still the active one.
			await reduceWith(() => ({ type: 'probeResult', epoch, attemptId, fault, result: result as ProbeResult }), { ticket, fault, note, result })
		}
		// Warning only: one fixed-field alert per ticket. It never changes the standby state.
		const warnFailure = (reasonClass: 'probe_timeout' | 'probe_exception'): void => {
			try {
				deps.alert('probe_failed', { mode: fault.mode, lane: fault.target.lane, reasonClass, keyHash: keyHash(fault.target.key) })
			} catch {
				// Delivery may fail; the standby is unchanged.
			}
		}
		const timer = setTimeout(() => {
			if (!settled) warnFailure('probe_timeout')
			controller.abort()
			settle('wait', 'reset').catch(() => undefined)
		}, deps.probeTimeoutMs)
		try {
			// Step 1: STOP re-check before anything starts. The ticket has not started, so 'wait' only releases it and counts nothing.
			if (!deps.permitted()) {
				await settle('wait', 'hold')
				return
			}
			// Step 2: announce the start, then read the state. A ticket that is no longer the active one, or that is
			// not in the started phase, makes no physical request.
			await dispatchEvent({ type: 'probeStarted', epoch, attemptId, fault })
			const started = await snapshot()
			const active = started.activeTicket
			if (!active || !sameTicket(active.ticket, ticket) || active.phase !== 'started') return
			if (active.revoked) {
				await settle('wait', 'hold')
				return
			}
			// Step 3: read-only physical request. A physical read wait counts; any other answer, including continue, clears the run.
			const read = await deps.read(ticket, fault, controller.signal)
			if (read !== 'continue') {
				await settle(read, read === 'wait' ? 'count' : 'reset')
				return
			}
			await noteIfCurrent({ ticket, fault, note: 'reset', result: 'continue' })
			if (!isPostTicket(fault)) {
				await settle('wait', 'hold')
				return
			}
			// Step 4: the POST gate. The POST happens only if the reducer now shows postStarted and not revoked.
			await dispatchEvent({ type: 'probePostStarted', epoch, attemptId, fault })
			const gated = await snapshot()
			const post = gated.activeTicket
			if (!post || !sameTicket(post.ticket, ticket) || post.phase !== 'postStarted' || post.revoked) {
				await settle('wait', 'hold')
				return
			}
			if (!deps.permitted()) {
				await settle('wait', 'hold')
				return
			}
			const result = await deps.post(ticket, fault, controller.signal)
			// Step 5: exactly one result. A non-wait POST answer clears the run; a POST wait is not a read wait and counts nothing.
			await settle(result, result === 'wait' ? 'hold' : 'reset')
		} catch {
			if (!settled) warnFailure('probe_exception')
			await settle('wait', 'reset').catch(() => undefined)
		} finally {
			clearTimeout(timer)
		}
	}
	return {
		current(): StandbyState {
			return state
		},
		send(event: SignerEvent): Promise<void> {
			return dispatchEvent(event).then(() => undefined)
		},
		tick(): Promise<void> {
			return reduceWith(() => ({ type: 'tick', permitted: deps.permitted() })).then((next) => {
				// Retry the entry write while the standby is still pending (a failed write sends no entryCommitted).
				if (next.entry === 'pending') startEnter(next.epoch)
			})
		},
		drain(): Promise<void> {
			return enqueue(() => undefined).then(() => undefined)
		},
	}
}

// Fault-standby gate for the scan. True from the moment a fault enters standby (pending or ready) until the
// reducer clears it. Gas standby is not an input: it never pauses scans.
export function signerFaultStandby(state: StandbyState): boolean {
	return state.entry !== 'none'
}

// Read-only counts for the decision log (S53-A): the mode the standby is in, the number of its obligations, and the obligations per mode.
// It reads the state and writes nothing; the log line carries these counts only, never a key, an address or an amount.
export function standbyCounts(state: StandbyState): { mode: Mode; obligations: number; byMode: Readonly<Record<Mode, number>> } {
	const byMode: Record<Mode, number> = { running: 0, intakeProbe: 0, paymentHook: 0, statusProbe: 0, lineProofProbe: 0 }
	for (const fault of state.obligations) byMode[fault.mode] += 1
	return { mode: state.mode, obligations: state.obligations.length, byMode }
}

// S55 (Peter 2026-12-18, outline present-s55-outline-r1 第 2 节): the read-only `standby` object of ops status. It is computed from the
// in-process state only: no I/O, no signer call, no write. A key, an address, an amount, a hash or an idempotencyKey never appears: an
// obligation's reason is cut to its class and code, and its free text is dropped. A class outside the known signer categories, or a reason
// of another shape, counts as `other`.
export type SignerStandbyView = {
	internal: boolean
	entry: StandbyState['entry']
	mode: Mode
	obligations: {
		count: number
		byMode: Record<Fault['mode'], number>
		byLane: Record<Lane, number>
		byClass: Record<string, number>
	}
	blocksFlush: boolean
}
export type SignerStandbyUnknown = { internal: null; reason: 'runtime_not_started' }

const SIGNER_REPLY_CATEGORY_LIST = [
	'accepted', 'gas', 'wait', 'book', 'resend', 'resend_counted', 'skip_alert', 'busy', 'counted', 'signer_at_once', 'lane_at_once',
	'line_evidence', 'return_rows', 'generation_retry', 'restructure',
] as const satisfies readonly SignerReplyCategory[]
// Compile-time check: every SignerReplyCategory is listed above. A category missing from the list makes this line a type error.
const signerReplyCategoryListComplete: [Exclude<SignerReplyCategory, (typeof SIGNER_REPLY_CATEGORY_LIST)[number]>] extends [never] ? true : false = true
const KNOWN_SIGNER_CATEGORIES: ReadonlySet<string> = new Set<string>(SIGNER_REPLY_CATEGORY_LIST)
// The reason text the standby events carry: `class=<category> code=<code or none> reason=<free text>`. Only class and code are kept.
const STANDBY_REASON_SHAPE = /^class=(\S+) code=(-?\d+|none) reason=/

const LOG_TOKEN = /^[A-Za-z0-9_./:-]{1,32}$/
function logToken(value: string | undefined, fallback: string): string {
	return typeof value === 'string' && LOG_TOKEN.test(value) ? value : fallback
}
/** The log line of a signer standby alert. The detail is the driver's own: mode, lane, reason class and key hash; never the key. */
export function signerStandbyAlertLine(code: DriverAlertCode, detail?: AlertDetail): string {
	const head = `[validatorClRewardPayout] ALERT signer_standby_${logToken(code, 'other')}`
	if (!detail) return head
	return `${head} mode=${logToken(detail.mode, 'other')} lane=${logToken(detail.lane, 'other')} reason=${logToken(detail.reasonClass, 'other')} key=${logToken(detail.keyHash, 'none')}`
}

/** The count key of one obligation's reason: `<class>/<code>` for a known class and a numeric or absent code, else `other`. */
export function standbyClassKey(reason: string): string {
	const match = STANDBY_REASON_SHAPE.exec(reason)
	if (!match) return 'other'
	const category = match[1] ?? ''
	const code = match[2] ?? ''
	return KNOWN_SIGNER_CATEGORIES.has(category) ? `${category}/${code}` : 'other'
}

/**
 * The `standby` object of ops status, from the driver state (null when the driver is not built yet). `blocksFlush` is the flush's own
 * standby judgement at the moment of the read. Unknown is never a zero: without a driver the object is { internal: null, reason }.
 */
export function signerStandbyView(state: StandbyState | null, blocksFlush: boolean): SignerStandbyView | SignerStandbyUnknown {
	if (state === null) return { internal: null, reason: 'runtime_not_started' }
	const byMode: Record<Fault['mode'], number> = { intakeProbe: 0, paymentHook: 0, statusProbe: 0, lineProofProbe: 0 }
	const byLane: Record<Lane, number> = { withdraw: 0, settlement: 0 }
	const byClass: Record<string, number> = {}
	for (const fault of state.obligations) {
		byMode[fault.mode] += 1
		byLane[fault.target.lane] += 1
		const key = standbyClassKey(fault.reason)
		byClass[key] = (byClass[key] ?? 0) + 1
	}
	return {
		internal: signerFaultStandby(state),
		entry: state.entry,
		mode: state.mode,
		obligations: { count: state.obligations.length, byMode, byLane, byClass },
		blocksFlush,
	}
}
