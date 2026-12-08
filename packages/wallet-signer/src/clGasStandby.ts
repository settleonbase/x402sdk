/**
 * Pure gas-standby gate for the unified CL signing queue (S7a).
 *
 * Pure logic only: no imports of txManager, service or walletCluster, no network,
 * no file system, no global timers. The caller passes `now` (Unix milliseconds) and
 * the RPC price readings. Every decision is returned to the caller; the only state is
 * the in-memory state of this instance, which a restart discards.
 *
 * Protocol basis: CL payment protocol articles 50 and 58, and the signer development guideline (section 3, 使用签字机开发).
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

/** Higher gates that veto a release. STOP and lock outrank line standby, which outranks gas standby. */
export interface GasStandbyHold {
	readonly stop?: boolean
	readonly locked?: boolean
	readonly lineStandby?: boolean
}

/** `first` is the original payment's first hand-off to the local RPC. Replays and replacements never consume a slot. */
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
	| { accepted: false; reason: 'lane_not_queued' | 'duplicate' }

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
			reason: 'gas_standby' | 'gas_standby_entered' | 'stop' | 'locked' | 'line_standby'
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

export class ClGasStandbyGate {
	constructor(options: GasStandbyOptions) {
		void options
		throw new Error('clGasStandby: not implemented')
	}

	admit(input: { requestId: string; lane: GasStandbyLane; capWei: bigint | null }): GasStandbyAdmitResult {
		void input
		throw new Error('clGasStandby: not implemented')
	}

	decideLease(input: {
		now: number
		requestId: string
		lane: GasStandbyLane
		source: GasStandbySource
		capWei: bigint | null
		marketPriceWei: bigint | null
		hold?: GasStandbyHold
	}): GasStandbyLeaseDecision {
		void input
		throw new Error('clGasStandby: not implemented')
	}

	recheckBeforeSign(input: {
		now: number
		requestId: string
		lane: GasStandbyLane
		source: GasStandbySource
		capWei: bigint | null
		marketPriceWei: bigint | null
		hold?: GasStandbyHold
	}): GasStandbySignRecheck {
		void input
		throw new Error('clGasStandby: not implemented')
	}

	markBroadcast(input: { now: number; requestId: string; purpose: GasStandbyBroadcastPurpose }): GasStandbyBroadcastResult {
		void input
		throw new Error('clGasStandby: not implemented')
	}

	releaseUnused(requestId: string): GasStandbyReleaseResult {
		void requestId
		throw new Error('clGasStandby: not implemented')
	}

	returnLease(requestId: string): GasStandbyReturnResult {
		void requestId
		throw new Error('clGasStandby: not implemented')
	}

	complete(requestId: string): boolean {
		void requestId
		throw new Error('clGasStandby: not implemented')
	}

	tick(now: number): GasStandbyAlert[] {
		void now
		throw new Error('clGasStandby: not implemented')
	}

	beginPriceRead(now: number): GasStandbyPriceRead | null {
		void now
		throw new Error('clGasStandby: not implemented')
	}

	finishPriceRead(read: GasStandbyPriceRead, input: { now: number; priceWei: bigint | null }): GasStandbyReadResult {
		void read
		void input
		throw new Error('clGasStandby: not implemented')
	}

	snapshot(): GasStandbySnapshot {
		throw new Error('clGasStandby: not implemented')
	}

	head(): GasStandbyQueueItem | null {
		throw new Error('clGasStandby: not implemented')
	}

	waitingOrder(): string[] {
		throw new Error('clGasStandby: not implemented')
	}
}
