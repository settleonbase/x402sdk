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

// Driver for the signer fault standby. The pure reducer (clSignerStandby.ts) decides; this module executes its
// actions. Every rule is taken from the driver contract: one serial queue (read, reduce, replace, run actions in
// order), one monotonic clock, a probe ticket that always ends in exactly one probeResult, and a payment POST only
// after the reducer has confirmed the ticket. Standby state is not persisted: a restart begins with initialStandby().

export type ProbeResult = Extract<StandbyEvent, { type: 'probeResult' }>['result']
export type ReadStep = ProbeResult | 'continue'
export type AlertCode = Extract<StandbyAction, { type: 'alert' }>['code']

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
	alert(code: AlertCode): void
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

	// Serial queue: a job starts only after the previous job has returned, so read, reduce and replace are never
	// interleaved with another event.
	function enqueue<T>(job: () => T): Promise<T> {
		const run = tail.then(job)
		tail = run.catch(() => undefined)
		return run
	}

	function reduceWith(build: () => StandbyEvent): Promise<StandbyState> {
		return enqueue(() => {
			const event = build()
			const reduced = reduceStandby(state, event, deps.nowMs())
			state = reduced.state
			for (const action of reduced.actions) execute(action)
			return state
		})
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

	function execute(action: StandbyAction): void {
		switch (action.type) {
			case 'enter':
				startEnter(action.epoch)
				return
			case 'probe':
				void runProbe(action).catch(() => undefined)
				return
			case 'alert':
				try {
					deps.alert(action.code)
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
		const settle = async (result: ProbeResult): Promise<void> => {
			if (settled) return
			settled = true
			await dispatchEvent({ type: 'probeResult', epoch, attemptId, fault, result })
		}
		const timer = setTimeout(() => {
			controller.abort()
			settle('wait').catch(() => undefined)
		}, deps.probeTimeoutMs)
		try {
			// Step 1: STOP re-check before anything starts. The ticket has not started, so 'wait' only releases it.
			if (!deps.permitted()) {
				await settle('wait')
				return
			}
			// Step 2: announce the start, then read the state. A ticket that is no longer the active one, or that is
			// not in the started phase, makes no physical request.
			await dispatchEvent({ type: 'probeStarted', epoch, attemptId, fault })
			const started = await snapshot()
			const active = started.activeTicket
			if (!active || !sameTicket(active.ticket, ticket) || active.phase !== 'started') return
			if (active.revoked) {
				await settle('wait')
				return
			}
			// Step 3: read-only physical request.
			const read = await deps.read(ticket, fault, controller.signal)
			if (read !== 'continue') {
				await settle(read)
				return
			}
			if (!isPostTicket(fault)) {
				await settle('wait')
				return
			}
			// Step 4: the POST gate. The POST happens only if the reducer now shows postStarted and not revoked.
			await dispatchEvent({ type: 'probePostStarted', epoch, attemptId, fault })
			const gated = await snapshot()
			const post = gated.activeTicket
			if (!post || !sameTicket(post.ticket, ticket) || post.phase !== 'postStarted' || post.revoked) {
				await settle('wait')
				return
			}
			if (!deps.permitted()) {
				await settle('wait')
				return
			}
			const result = await deps.post(ticket, fault, controller.signal)
			// Step 5: exactly one result.
			await settle(result)
		} catch {
			await settle('wait').catch(() => undefined)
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
