/**
 * Pure gas-standby gate for the unified CL signing queue (S7a).
 *
 * Pure logic only: no imports of txManager, service or walletCluster, no network,
 * no file system, no global timers. The caller passes `now` (Unix milliseconds) and
 * the RPC price readings. Every decision is returned to the caller; the only state is
 * the in-memory state of this instance, which a restart discards.
 *
 * Protocol basis: CL payment protocol articles 50 and 58, and the signer development
 * guideline (使用签字机开发, section 3). Gas standby relaxes the gas price cap only.
 * STOP, lock, line standby, simulation, gas usage, balance and daily budget are not relaxed.
 *
 * Caller rules (full wiring in the S7p-2 receipt, section 六):
 * - The queue order is the cluster's seq. The cluster's seq is the only order; `admit` mirrors it
 *   through the optional `seq` and the gate never invents a different position.
 * - STOP is not an input of `recheckBeforeSign`. A sign-time STOP stays on the existing checkClStop path.
 * - Higher gates (STOP, lock, line standby) are judged before gas standby is entered.
 */

/** Force-release window: one head-of-queue gas-price relaxation per 5 minutes. */
export const GAS_STANDBY_SLOT_MS = 300_000
/** Price read cadence while in standby. */
export const GAS_STANDBY_PRICE_READ_MS = 10_000
/** Ongoing alert cadence, first ongoing alert at 10 minutes of standby. */
export const GAS_STANDBY_ALERT_MS = 600_000

/** Only `cl_queue` is inside this gate. Other lanes keep their existing behaviour. */
export type GasStandbyLane = 'cl_queue' | 'cl_direct' | 'oracle' | 'topup' | 'pm_admin'

/** Only a CL normal payment's real market price can trigger standby. */
export type GasStandbySource = 'cl_normal' | 'other'

/** Higher gates that veto a lease. STOP and lock outrank line standby, which outranks gas standby. */
export interface GasStandbyHold {
	readonly stop?: boolean
	readonly locked?: boolean
	readonly lineStandby?: boolean
}

/**
 * Hold for the sign-time recheck (J983 ①). STOP is deliberately absent: a sign-time STOP is
 * handled by the existing checkClStop path, so the gas gate is never handed one.
 */
export interface GasStandbySignHold {
	readonly locked?: boolean
	readonly lineStandby?: boolean
}

/** `first` is the original payment's first hand-off to the local RPC. Replays and replacements never consume a window. */
export type GasStandbyBroadcastPurpose = 'first' | 'replay' | 'replacement'

/** The only relaxation a force-release can grant. */
export type GasStandbyRelax = 'gas_price_cap'

export interface GasStandbyOptions {
	readonly lineId: string
	readonly slotMs?: number
	readonly priceReadMs?: number
	readonly alertMs?: number
}

export interface GasStandbyQueueItem {
	readonly requestId: string
	readonly capWei: bigint | null
	readonly seq: number
}

/** Alert payload. It never carries request ids, signatures or payment content. */
export interface GasStandbyAlert {
	readonly kind: 'enter' | 'resume' | 'ongoing'
	readonly lineId: string
	readonly durationMs: number
	readonly knownPriceWei: bigint | null
	readonly capWei: bigint | null
	readonly queueDepth: number
}

export interface GasStandbyPriceRead {
	readonly readId: number
	readonly generation: number
}

export type GasStandbyAdmitResult =
	| { accepted: true; seq: number }
	| { accepted: false; reason: 'lane_not_queued' | 'duplicate' | 'seq_conflict' | 'invalid_seq' }

export type GasStandbyHoldReason =
	| 'gas_standby_entered'
	| 'gas_standby'
	| 'slot_reserved'
	| 'not_head'
	| 'stop'
	| 'locked'
	| 'line_standby'

export type GasStandbyLeaseDecision =
	| { action: 'lease'; slot: 'none' | 'reserved'; relaxes: GasStandbyRelax[]; alerts: GasStandbyAlert[] }
	| { action: 'hold'; reason: GasStandbyHoldReason; nextSlotAt: number | null; alerts: GasStandbyAlert[] }
	| { action: 'reject'; reason: 'not_waiting'; alerts: GasStandbyAlert[] }
	| { action: 'outside_gate'; reason: 'lane_not_queued'; alerts: GasStandbyAlert[] }

export type GasStandbySignRecheck =
	| { action: 'sign'; slot: 'none' | 'reserved'; relaxes: GasStandbyRelax[]; alerts: GasStandbyAlert[] }
	| {
			action: 'requeue'
			reason: 'gas_standby' | 'gas_standby_entered' | 'locked' | 'line_standby'
			consumesNonce: false
			countsFailure: false
			withdrawn: false
			alerts: GasStandbyAlert[]
	  }
	| { action: 'reject'; reason: 'not_leased' | 'already_broadcast'; alerts: GasStandbyAlert[] }
	| { action: 'outside_gate'; reason: 'lane_not_queued'; alerts: GasStandbyAlert[] }

export interface GasStandbyBroadcastResult {
	readonly consumed: boolean
	readonly reason: 'consumed' | 'not_first_broadcast' | 'no_reservation'
	readonly nextSlotAt: number | null
}

export interface GasStandbyReleaseResult {
	readonly released: boolean
	readonly reason: 'released' | 'no_reservation' | 'already_broadcast'
}

export interface GasStandbyReturnResult {
	readonly returned: boolean
	readonly reason: 'requeued' | 'not_leased' | 'already_broadcast'
}

export interface GasStandbyReadResult {
	readonly resumed: boolean
	readonly reason: 'resumed' | 'stale' | 'no_price' | 'above_threshold'
	readonly alerts: GasStandbyAlert[]
}

export interface GasStandbySnapshot {
	readonly active: boolean
	readonly since: number | null
}

/** A force-release window belongs to one request. It is consumed by the first broadcast to the RPC. */
interface Reservation {
	readonly requestId: string
	readonly consumed: boolean
}

/**
 * Gate identity of one CL request. It is built only from the service's own record: `client`, `paymentKey` and the child id.
 * It is never read from an RPC request body, so the public request shape does not change.
 */
export function clGasRequestIdOf(parts: { client: string; paymentKey: string; childId?: string }): string {
	return `${String(parts.client ?? '').toLowerCase()}|${String(parts.paymentKey ?? '')}|${parts.childId ?? ''}`
}

const NO_HOLD: GasStandbyHold = {}
const NO_SIGN_HOLD: GasStandbySignHold = {}

function vetoReason(hold: GasStandbyHold): 'stop' | 'locked' | 'line_standby' | null {
	if (hold.stop) return 'stop'
	if (hold.locked) return 'locked'
	if (hold.lineStandby) return 'line_standby'
	return null
}

function signVetoReason(hold: GasStandbySignHold): 'locked' | 'line_standby' | null {
	if (hold.locked) return 'locked'
	if (hold.lineStandby) return 'line_standby'
	return null
}

export class ClGasStandbyGate {
	private readonly lineId: string
	private readonly slotMs: number
	private readonly priceReadMs: number
	private readonly alertMs: number

	/** Highest queue seq seen so far. Automatic seq is this plus one. */
	private maxSeq = 0
	/** Waiting requests, sorted by queue seq. */
	private waiting: GasStandbyQueueItem[] = []
	/** Requests taken out of the waiting queue and not yet completed or returned. */
	private readonly leased = new Map<string, GasStandbyQueueItem>()
	/** Leased requests already handed to the local RPC. Such a request is never returned or released. */
	private readonly broadcast = new Set<string>()

	private active = false
	private since: number | null = null
	private triggerCapWei: bigint | null = null
	private knownPriceWei: bigint | null = null
	private nextSlotAt: number | null = null
	private nextPriceReadAt: number | null = null
	private nextAlertAt: number | null = null
	private reservation: Reservation | null = null
	/** Bumped whenever the head or the standby state changes; price readings from an older generation are void. */
	private generation = 0
	private readId = 0
	private lastHeadId: string | null = null

	constructor(options: GasStandbyOptions) {
		this.lineId = options.lineId
		this.slotMs = options.slotMs ?? GAS_STANDBY_SLOT_MS
		this.priceReadMs = options.priceReadMs ?? GAS_STANDBY_PRICE_READ_MS
		this.alertMs = options.alertMs ?? GAS_STANDBY_ALERT_MS
		if (!(this.slotMs > 0) || !(this.priceReadMs > 0) || !(this.alertMs > 0)) {
			throw new Error('clGasStandby: intervals must be positive')
		}
	}

	/**
	 * Queues a CL request. Without `seq` it takes the next position after the highest seq seen.
	 * With `seq` it takes the cluster's original position, for example an S3 re-presentation back
	 * to the head. A seq held by a waiting or leased request is refused.
	 */
	admit(input: { requestId: string; lane: GasStandbyLane; capWei: bigint | null; seq?: number }): GasStandbyAdmitResult {
		if (input.lane !== 'cl_queue') return { accepted: false, reason: 'lane_not_queued' }
		if (this.indexOfWaiting(input.requestId) >= 0 || this.leased.has(input.requestId)) {
			return { accepted: false, reason: 'duplicate' }
		}
		if (input.seq !== undefined && (!Number.isSafeInteger(input.seq) || input.seq < 1)) {
			return { accepted: false, reason: 'invalid_seq' }
		}
		const seq = input.seq ?? this.maxSeq + 1
		if (this.seqInUse(seq)) return { accepted: false, reason: 'seq_conflict' }
		this.maxSeq = Math.max(this.maxSeq, seq)
		this.insertSorted({ requestId: input.requestId, capWei: input.capWei, seq })
		this.touchHead()
		return { accepted: true, seq }
	}

	/**
	 * Decides whether the head request may be leased to a wallet now.
	 * Higher gates are judged first: a request they hold back is not judged for standby and changes nothing.
	 * Entry to standby is judged on the request's own market price. Release needs the head,
	 * no higher gate held and, in standby, an unused window that has come due.
	 * In standby an uncapped head is released at once, without a window (J985 H5③).
	 */
	decideLease(input: {
		now: number
		requestId: string
		lane: GasStandbyLane
		source: GasStandbySource
		capWei: bigint | null
		marketPriceWei: bigint | null
		hold?: GasStandbyHold
	}): GasStandbyLeaseDecision {
		if (input.lane !== 'cl_queue') return { action: 'outside_gate', reason: 'lane_not_queued', alerts: [] }
		if (this.indexOfWaiting(input.requestId) < 0) return { action: 'reject', reason: 'not_waiting', alerts: [] }

		const veto = vetoReason(input.hold ?? NO_HOLD)
		if (veto !== null) return { action: 'hold', reason: veto, nextSlotAt: this.nextSlotAt, alerts: [] }

		if (!this.active) {
			const over = this.overCapTrigger(input.source, input.capWei, input.marketPriceWei)
			if (over !== null) {
				const alerts = this.enter(input.now, over.capWei, over.priceWei)
				return { action: 'hold', reason: 'gas_standby_entered', nextSlotAt: this.nextSlotAt, alerts }
			}
		}

		if (this.waiting[0].requestId !== input.requestId) {
			return { action: 'hold', reason: 'not_head', nextSlotAt: this.nextSlotAt, alerts: [] }
		}

		if (!this.active) {
			this.lease(input.requestId)
			return { action: 'lease', slot: 'none', relaxes: [], alerts: [] }
		}

		// J985 H5③: an uncapped head (capWei null, stored at admit) is released in standby at once.
		// It takes no window and changes no state. Vetoes above and the FIFO check already came first.
		if (this.waiting[0].capWei === null) {
			this.lease(input.requestId)
			return { action: 'lease', slot: 'none', relaxes: [], alerts: [] }
		}

		if (this.reservation !== null && !this.reservation.consumed) {
			return { action: 'hold', reason: 'slot_reserved', nextSlotAt: this.nextSlotAt, alerts: [] }
		}
		if (this.nextSlotAt !== null && input.now >= this.nextSlotAt) {
			this.reservation = { requestId: input.requestId, consumed: false }
			this.lease(input.requestId)
			return { action: 'lease', slot: 'reserved', relaxes: ['gas_price_cap'], alerts: [] }
		}
		return { action: 'hold', reason: 'gas_standby', nextSlotAt: this.nextSlotAt, alerts: [] }
	}

	/**
	 * Re-judges a leased request right before its signature. Nothing is signed without a
	 * current decision. A request that cannot sign goes back to its original queue position
	 * without consuming a nonce, counting as a failure or being withdrawn.
	 * STOP is not accepted here (see GasStandbySignHold).
	 */
	recheckBeforeSign(input: {
		now: number
		requestId: string
		lane: GasStandbyLane
		source: GasStandbySource
		capWei: bigint | null
		marketPriceWei: bigint | null
		hold?: GasStandbySignHold
	}): GasStandbySignRecheck {
		if (input.lane !== 'cl_queue') return { action: 'outside_gate', reason: 'lane_not_queued', alerts: [] }
		if (!this.leased.has(input.requestId)) return { action: 'reject', reason: 'not_leased', alerts: [] }
		// The broadcast mark lives on the lease, so it holds even after the window has moved on.
		if (this.broadcast.has(input.requestId)) return { action: 'reject', reason: 'already_broadcast', alerts: [] }
		const own = this.reservation !== null && this.reservation.requestId === input.requestId ? this.reservation : null

		const veto = signVetoReason(input.hold ?? NO_SIGN_HOLD)
		if (veto !== null) {
			this.requeue(input.requestId)
			return { action: 'requeue', reason: veto, consumesNonce: false, countsFailure: false, withdrawn: false, alerts: [] }
		}

		if (!this.active) {
			const over = this.overCapTrigger(input.source, input.capWei, input.marketPriceWei)
			if (over !== null) {
				const alerts = this.enter(input.now, over.capWei, over.priceWei)
				this.requeue(input.requestId)
				return {
					action: 'requeue',
					reason: 'gas_standby_entered',
					consumesNonce: false,
					countsFailure: false,
					withdrawn: false,
					alerts,
				}
			}
			return { action: 'sign', slot: 'none', relaxes: [], alerts: [] }
		}

		// J985 H5③: an uncapped leased request signs in standby at once, without a window.
		// The vetoes above (locked, line standby) still come first.
		if (this.leased.get(input.requestId)?.capWei === null) return { action: 'sign', slot: 'none', relaxes: [], alerts: [] }
		if (own !== null) return { action: 'sign', slot: 'reserved', relaxes: ['gas_price_cap'], alerts: [] }
		this.requeue(input.requestId)
		return { action: 'requeue', reason: 'gas_standby', consumesNonce: false, countsFailure: false, withdrawn: false, alerts: [] }
	}

	/**
	 * Records a hand-off to the local RPC. A first or replayed hand-off of a leased request marks it
	 * broadcast, whether or not it holds a window. Only the first broadcast of the window's holder
	 * consumes the window; replays and replacements never do. The next window starts from this
	 * broadcast, not from the response.
	 */
	markBroadcast(input: { now: number; requestId: string; purpose: GasStandbyBroadcastPurpose }): GasStandbyBroadcastResult {
		if ((input.purpose === 'first' || input.purpose === 'replay') && this.leased.has(input.requestId)) {
			this.broadcast.add(input.requestId)
		}
		if (input.purpose !== 'first') return { consumed: false, reason: 'not_first_broadcast', nextSlotAt: this.nextSlotAt }
		const r = this.reservation
		if (r === null || r.requestId !== input.requestId || r.consumed) {
			return { consumed: false, reason: 'no_reservation', nextSlotAt: this.nextSlotAt }
		}
		this.reservation = { requestId: input.requestId, consumed: true }
		this.nextSlotAt = input.now + this.slotMs
		return { consumed: true, reason: 'consumed', nextSlotAt: this.nextSlotAt }
	}

	/** Gives back a window reserved for a request that was blocked before its broadcast. */
	releaseUnused(requestId: string): GasStandbyReleaseResult {
		if (this.broadcast.has(requestId)) return { released: false, reason: 'already_broadcast' }
		const r = this.reservation
		if (r === null || r.requestId !== requestId) return { released: false, reason: 'no_reservation' }
		if (r.consumed) return { released: false, reason: 'already_broadcast' }
		this.reservation = null
		return { released: true, reason: 'released' }
	}

	/** Puts a leased, not yet broadcast request back at its original position. */
	returnLease(requestId: string): GasStandbyReturnResult {
		if (!this.leased.has(requestId)) return { returned: false, reason: 'not_leased' }
		if (this.broadcast.has(requestId)) return { returned: false, reason: 'already_broadcast' }
		this.requeue(requestId)
		return { returned: true, reason: 'requeued' }
	}

	/**
	 * Removes a request the cluster has rejected while it was still waiting, the head included.
	 * Leased and broadcast state is untouched, and the other requests keep their order.
	 * Returns false when the request is not waiting here.
	 */
	cancelWaiting(requestId: string): boolean {
		const index = this.indexOfWaiting(requestId)
		if (index < 0) return false
		if (index === 0) this.waiting.shift()
		else this.waiting.splice(index, 1)
		this.touchHead()
		return true
	}

	/** Drops a leased request once it has finished. */
	complete(requestId: string): boolean {
		const r = this.reservation
		if (r !== null && r.requestId === requestId && !r.consumed) this.reservation = null
		this.broadcast.delete(requestId)
		return this.leased.delete(requestId)
	}

	/** Emits the ongoing alert when due. Missed periods are not back-filled. */
	tick(now: number): GasStandbyAlert[] {
		if (!this.active || this.since === null || this.nextAlertAt === null) return []
		if (now < this.nextAlertAt) return []
		const elapsed = now - this.since
		const periods = Math.floor(elapsed / this.alertMs) + 1
		this.nextAlertAt = this.since + periods * this.alertMs
		return [this.makeAlert('ongoing', now, this.knownPriceWei)]
	}

	/** Returns a read token at most once per interval. Only the newest token is accepted. */
	beginPriceRead(now: number): GasStandbyPriceRead | null {
		// Reads keep their own 10-second cadence, in standby or not. Only the newest token is accepted.
		if (this.nextPriceReadAt !== null && now < this.nextPriceReadAt) return null
		this.nextPriceReadAt = now + this.priceReadMs
		this.readId++
		return { readId: this.readId, generation: this.generation }
	}

	/**
	 * Judges a price reading against the current head's cap (or the trigger cap when the
	 * queue is empty). A head without a cap ends the price gate. Failed reads never resume.
	 */
	finishPriceRead(read: GasStandbyPriceRead, input: { now: number; priceWei: bigint | null }): GasStandbyReadResult {
		if (!this.active || read.readId !== this.readId || read.generation !== this.generation) {
			return { resumed: false, reason: 'stale', alerts: [] }
		}
		if (input.priceWei === null || input.priceWei < 0n) return { resumed: false, reason: 'no_price', alerts: [] }
		this.knownPriceWei = input.priceWei
		const head = this.waiting.length > 0 ? this.waiting[0] : null
		const threshold = head !== null ? head.capWei : this.triggerCapWei
		if (threshold !== null && input.priceWei > threshold) {
			return { resumed: false, reason: 'above_threshold', alerts: [] }
		}
		return this.resume(input.now, input.priceWei)
	}

	/** Readiness view for `cluster.gasStandby`. Reads memory only. */
	snapshot(): GasStandbySnapshot {
		return { active: this.active, since: this.active ? this.since : null }
	}

	head(): GasStandbyQueueItem | null {
		return this.waiting.length > 0 ? { ...this.waiting[0] } : null
	}

	waitingOrder(): string[] {
		return this.waiting.map((item) => item.requestId)
	}

	/** Highest queue seq the gate has seen, so the queue tail as the gate mirrors it. Read-only. */
	peekSeq(): number {
		return this.maxSeq
	}

	/** Seq held by a waiting or leased request with this id, or null. Read-only. */
	pendingSeq(requestId: string): number | null {
		const waiting = this.waiting.find((item) => item.requestId === requestId)
		if (waiting !== undefined) return waiting.seq
		return this.leased.get(requestId)?.seq ?? null
	}

	private enter(now: number, capWei: bigint, priceWei: bigint): GasStandbyAlert[] {
		this.active = true
		this.since = now
		this.triggerCapWei = capWei
		this.knownPriceWei = priceWei
		this.nextSlotAt = now + this.slotMs
		this.nextPriceReadAt = now + this.priceReadMs
		this.nextAlertAt = now + this.alertMs
		this.reservation = null
		this.generation++
		return [this.makeAlert('enter', now, priceWei)]
	}

	private resume(now: number, priceWei: bigint): GasStandbyReadResult {
		const alerts = [this.makeAlert('resume', now, priceWei)]
		this.active = false
		this.since = null
		this.triggerCapWei = null
		this.nextSlotAt = null
		this.nextAlertAt = null
		this.reservation = null
		this.generation++
		return { resumed: true, reason: 'resumed', alerts }
	}

	private makeAlert(kind: GasStandbyAlert['kind'], now: number, priceWei: bigint | null): GasStandbyAlert {
		return {
			kind,
			lineId: this.lineId,
			durationMs: this.since === null ? 0 : now - this.since,
			knownPriceWei: priceWei,
			capWei: this.triggerCapWei,
			queueDepth: this.waiting.length,
		}
	}

	private overCapTrigger(
		source: GasStandbySource,
		capWei: bigint | null,
		priceWei: bigint | null,
	): { capWei: bigint; priceWei: bigint } | null {
		if (source !== 'cl_normal' || capWei === null || priceWei === null) return null
		return priceWei > capWei ? { capWei, priceWei } : null
	}

	private indexOfWaiting(requestId: string): number {
		return this.waiting.findIndex((item) => item.requestId === requestId)
	}

	/** A seq is in use while any waiting or leased request holds it. */
	private seqInUse(seq: number): boolean {
		return this.waiting.some((item) => item.seq === seq) || Array.from(this.leased.values()).some((item) => item.seq === seq)
	}

	private insertSorted(item: GasStandbyQueueItem): void {
		let i = 0
		while (i < this.waiting.length && this.waiting[i].seq < item.seq) i++
		this.waiting.splice(i, 0, item)
	}

	private lease(requestId: string): void {
		const index = this.indexOfWaiting(requestId)
		const [item] = this.waiting.splice(index, 1)
		this.leased.set(requestId, item)
		this.touchHead()
	}

	/** Returns a leased request to its arrival position and drops its own unused window. */
	private requeue(requestId: string): void {
		const item = this.leased.get(requestId)
		if (item === undefined) return
		const r = this.reservation
		if (r !== null && r.requestId === requestId && !r.consumed) this.reservation = null
		this.leased.delete(requestId)
		this.insertSorted(item)
		this.touchHead()
	}

	private touchHead(): void {
		const id = this.waiting.length > 0 ? this.waiting[0].requestId : null
		if (id !== this.lastHeadId) {
			this.lastHeadId = id
			this.generation++
		}
	}
}
