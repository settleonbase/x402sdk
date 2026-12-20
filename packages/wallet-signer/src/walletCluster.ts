import { ErrorCode, SignerError, denied } from './errors'
import { GAS_STANDBY_PRICE_READ_MS, type ClGasStandbyGate, type GasStandbyAlert, type GasStandbySnapshot } from './clGasStandby'

/**
 * CL signing-wallet cluster. Requests and wallets are each served first in, first out.
 * - A request leases the first idle wallet, in queue order, that it accepts. Skipped wallets keep their place.
 * - A pre-signing failure tagged with that wallet (preSignWallet) parks only that wallet, and the request returns to its original FIFO place.
 * - GAS_PRICE_TOO_HIGH is a wait: the wallet returns at once and the request retries at the head after a jittered backoff.
 * - Any other failure, or a run that called lease.occupy(), keeps the wallet occupied until completion. Completion means the
 *   txManager has no unfinished signed transaction for the wallet, and the wallet then returns to the queue tail.
 * - A request resolves when its run function returns (after broadcast). It never waits for completion itself.
 * - Forbidden addresses (the PM, the settlement contract, denied addresses) are never members and never leased.
 * - Idle queues arm no timers. A request with no accepted wallet waits without a timeout; wake() or addWallet() resumes it.
 * - With a gas gate, a first hand-off is judged after a wallet is available and before the wallet is taken. A replay or a
 *   replacement is never judged by the gate. The gate's price read is armed only while the gate holds queued requests.
 */
/**
 * occupy() keeps the wallet until its signed transaction completes. isCurrent() is true only while the run function is in progress,
 * so a send that outlives its lease can be refused at the key-use boundary. id is the lease identity that a confirmed-unsent proof must carry.
 */
export type ClusterLease = { readonly id: string; occupy(): void; isCurrent(): boolean; signRecheck?(): 'sign' | 'hold' }

/**
 * Gas standby descriptor of one CL run. `hand` says what the run is: only a `first` hand-off is judged by the gate.
 * `reissue` is set only when the caller has a terminal record for the same key, which lets a stale gate entry be replaced.
 */
export type ClusterGas = {
	readonly gasRequestId: string
	readonly capWei: bigint
	readonly hand: 'first' | 'replay' | 'replacement'
	readonly reissue?: boolean
}

export type WalletClusterDeps = {
	/** Resolves when the wallet has no unfinished signed transaction (txManager record terminal and receipt finalized). */
	completion(wallet: string): Promise<void>
	/** Addresses that must never be cluster members. */
	forbidden?(): readonly string[]
	/** When it returns false no request is leased (locked signer or STOP). Queued requests wait. */
	mayLease?(): boolean
	now?(): number
	schedule?(ms: number, fn: () => void): { cancel(): void }
	audit?(event: Record<string, unknown>): void
	parkMs?: number
	priceBackoffMs?: number
	completionRetryMs?: number
	random?(): number
	/** Called after the request queue changes, on enqueue and on lease. Q_sign is evaluated on these events only; no timer. */
	queueChanged?(): void
	/** Optional CL gas standby gate. It judges only first hand-offs that carry a gas descriptor. */
	gasStandby?: ClGasStandbyGate
	/** Market gas price in wei for the gate, or null when unknown. Read on the gate's cadence while the gate holds queued requests. */
	readMarketPrice?(): Promise<bigint | null>
}

type Request = {
	key: string
	accepts: (wallet: string) => boolean
	gasRefusalGate: () => 'closed' | 'open' | 'unknown'
	run: (wallet: string, lease: ClusterLease) => Promise<unknown>
	resolve: (value: unknown) => void
	reject: (reason: unknown) => void
	notBefore: number
	refresh?: () => Promise<void>
	refreshRequired: boolean
	refreshing?: boolean
	/** Token of the estimate in progress or last started for this request. A requeue clears it, so a stale estimate is never applied. */
	estimate?: object
	/** Enqueue order. A request that returns to the queue is placed by this number, so concurrent returns keep FIFO. */
	seq: number
	gas?: ClusterGas
	/** True while the gate holds this request as leased. */
	gateLeased?: boolean
	/** The lease kind the gate reported. A reserved lease owns the force-release window. */
	gateSlot?: 'none' | 'reserved'
}

function preSignWalletOf(error: unknown): string | undefined {
	if (!(error instanceof SignerError)) return undefined
	const wallet = (error.data as { preSignWallet?: unknown } | undefined)?.preSignWallet
	return typeof wallet === 'string' ? wallet : undefined
}

const isPriceWait = (error: unknown): boolean => error instanceof SignerError && error.code === ErrorCode.GAS_PRICE_TOO_HIGH

/** A head that has waited longer than this is reported in cl.cluster.head_wait, at most once per interval for the same head. */
const HEAD_WAIT_LOG_MS = 60_000

export class WalletCluster {
	private readonly requests: Request[] = []
	private readonly wallets: string[] = []
	private readonly members = new Set<string>()
	private readonly parked = new Set<string>()
	private readonly completing = new Set<string>()
	/** Membership changes (adds and forbidden removals). Exposed as membershipVersion; it is not the readiness epoch. */
	private membershipVersion = 0
	private wakeTimer?: { cancel(): void }
	private lastRefreshHead?: Request
	private pumping = false
	private nextSeq = 0
	private leaseSequence = 0
	private readonly parkMs: number
	private readonly priceBackoffMs: number
	private readonly completionRetryMs: number
	/** Latest market price read for the gate. Null until the first successful read. */
	private marketPriceWei: bigint | null = null
	private priceTimer?: { cancel(): void }
	/** Wait of the current head, for cl.cluster.head_wait. Set when a head is first seen, cleared on a lease. Driven by pump only. */
	private headWait?: { head: Request; since: number; lastLogAt?: number; refreshes: number; lastRefreshMs?: number }

	constructor(private readonly deps: WalletClusterDeps) {
		this.parkMs = deps.parkMs ?? 60_000
		this.priceBackoffMs = deps.priceBackoffMs ?? 1_000
		this.completionRetryMs = deps.completionRetryMs ?? 1_000
		for (const [name, value] of [['parkMs', this.parkMs], ['priceBackoffMs', this.priceBackoffMs], ['completionRetryMs', this.completionRetryMs]] as const) {
			if (!Number.isSafeInteger(value) || value < 0) throw new Error(`wallet cluster ${name} must be a non-negative integer`)
		}
	}

	/** Adds a wallet to the queue tail. Returns false when it is already a member (queued, leased, parked or completing). */
	addWallet(address: string): boolean {
		if (this.isForbidden(address)) throw denied('CL wallet cluster refuses the PM, the settlement contract and denied addresses')
		if (this.members.has(address)) return false
		this.members.add(address)
		this.membershipVersion++
		this.wallets.push(address)
		this.requestRefresh()
		this.pump()
		return true
	}

	/** Requests that have not yet leased a wallet. */
	pendingRequests(): number {
		return this.requests.length
	}

	/** Keys of the requests that have not yet leased a wallet, in queue order. Local only. */
	pendingKeys(): string[] {
		return this.requests.map((request) => request.key)
	}

	/** True when the address is a member in any state (queued, leased, parked or completing). Read-only. */
	hasMember(address: string): boolean {
		return this.members.has(address)
	}

	idleWallets(): number {
		return this.wallets.length
	}

	/**
	 * Counts and membership version. With a gas gate it also states `gasStandby` (protocol 50): the gate snapshot, read from memory only.
	 * A cluster built without a gate carries no such field, and the readiness answer reads that as not stated.
	 */
	status(): { queued: number; idle: number; members: number; parked: number; completing: number; membershipVersion: number; gasStandby?: GasStandbySnapshot } {
		const counts = { queued: this.requests.length, idle: this.wallets.length, members: this.members.size, parked: this.parked.size, completing: this.completing.size, membershipVersion: this.membershipVersion }
		const gate = this.deps.gasStandby
		return gate === undefined ? counts : { ...counts, gasStandby: gate.snapshot() }
	}

	/** Re-evaluates the queue after an external change, such as STOP ending or a gate opening. */
	wake(): void {
		this.requestRefresh()
		this.pump()
	}

	run<T>(key: string, run: (wallet: string, lease: ClusterLease) => Promise<T>, accepts: (wallet: string) => boolean = () => true,
		refresh?: () => Promise<void>, gasRefusalGate: () => 'closed' | 'open' | 'unknown' = () => 'open', gas?: ClusterGas): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			const seq = this.nextSeq++
			const gate = this.deps.gasStandby
			if (gas !== undefined && gas.hand === 'first' && gate !== undefined) {
				const stale = gate.pendingSeq(gas.gasRequestId)
				// A stale gate entry for the same key is replaced only for a terminal re-presentation (reissue) and only while it still waits.
				// Otherwise the run is refused.
				const replaceable = stale !== null && gas.reissue === true && gate.waitingOrder().includes(gas.gasRequestId)
				if (stale !== null && (!replaceable || !this.supersedeWaiting(gas.gasRequestId))) {
					this.deps.audit?.({ event: 'cl.cluster.gas_entry_refused', reason: 'duplicate_gate_entry' })
					reject(denied('CL gas gate already holds this request; the re-presentation is refused'))
					return
				}
				// The gate mirrors the cluster seq (the gate counts from 1). Any other position means the two orders have diverged, so the run is refused.
				const admitted = gate.admit({ requestId: gas.gasRequestId, lane: 'cl_queue', capWei: gas.capWei, seq: seq + 1 })
				if (!admitted.accepted || admitted.seq !== seq + 1 || gate.pendingSeq(gas.gasRequestId) !== seq + 1) {
					this.deps.audit?.({ event: 'cl.cluster.gas_seq_mismatch', accepted: admitted.accepted })
					reject(denied('CL gas gate and cluster queue disagree on the position; the run is refused'))
					return
				}
			}
			this.requests.push({ key, accepts, gasRefusalGate, run, resolve: resolve as (value: unknown) => void, reject, notBefore: 0, refresh, refreshRequired: false, seq, gas })
			this.deps.queueChanged?.()
			this.armPriceRead()
			this.pump()
		})
	}

	private requestRefresh(): void {
		const head = this.requests[0]
		if (head?.refresh) head.refreshRequired = true
	}

	/** Rejects an accepted request only while it is still waiting in the FIFO and has no leased wallet. */
	failQueued(key: string, error: unknown): boolean {
		const index = this.requests.findIndex((request) => request.key === key)
		if (index < 0) return false
		const [request] = this.requests.splice(index,1)
		this.deps.queueChanged?.()
		this.cancelGateWaiting(request!)
		request!.reject(error)
		this.pump()
		return true
	}

	/**
	 * `reuse` is the estimate that has just finished for a head. Its result is applied to that same head once, on the first pass only,
	 * so a wake that arrived during the estimate does not discard it. Any other pass estimates again when the head needs it.
	 */
	private pump(reuse?: { request: Request; token: object }): void {
		if (this.pumping) return
		this.pumping = true
		try {
			let reusable = reuse
			for (;;) {
				const head = this.requests[0]
				if (head !== this.lastRefreshHead) {
					this.lastRefreshHead = head
					if (head?.refresh) head.refreshRequired = true
				}
				const now = this.now()
				this.trackHeadWait(head, now)
				if (!head || this.deps.mayLease?.() === false) return
				const reused = reusable !== undefined && head === reusable.request && head.estimate === reusable.token
				reusable = undefined
				if (reused) {
					head.estimate = undefined
					head.refreshRequired = false
				}
				if (head.refreshRequired && head.refresh) {
					if (head.refreshing) return
					head.refreshRequired = false
					head.refreshing = true
					const token: object = {}
					head.estimate = token
					const startedAt = this.now()
					void head.refresh().then(() => {
						head.refreshing = false
						this.settleRefresh(head, startedAt)
						// An estimate that finishes while leasing is not allowed is not used: the head is estimated again once leasing resumes.
						if (this.deps.mayLease?.() === false) {
							head.refreshRequired = true
							return
						}
						this.pump({ request: head, token })
					}).catch((error: unknown) => {
						head.refreshing = false
						this.settleRefresh(head, startedAt)
						this.deps.audit?.({ event: 'cl.cluster.plan_refresh_wait', key: head.key, reason: (error as Error).message })
					})
					return
				}
				let gate: 'closed' | 'open' | 'unknown'
				try { gate = head.gasRefusalGate() } catch { gate = 'unknown' }
				if (gate === 'closed') {
					this.requests.shift()
					this.deps.queueChanged?.()
					this.cancelGateWaiting(head)
					head.reject(new SignerError(ErrorCode.POLICY_DENIED,'CL withdrawal was already durably closed for gas-limit refusal',{ reason:'gas_limit_exceeded' }))
					continue
				}
				if (gate === 'unknown') {
					head.notBefore = Math.max(head.notBefore,now + Math.max(1,this.priceBackoffMs))
					this.wakeAt(head.notBefore)
					return
				}
				if (head.notBefore > now) {
					this.wakeAt(head.notBefore)
					return
				}
				const index = this.findLeasable(head)
				if (index < 0) return
				// The gas gate is asked only now: after a wallet is available and before the wallet is taken.
				const judged = this.judgeGate(head, now)
				if (judged === 'wait') return
				if (judged === 'dropped') continue
				const [wallet] = this.wallets.splice(index, 1)
				this.requests.shift()
				this.headWait = undefined
				this.deps.queueChanged?.()
				void this.execute(head, wallet!)
			}
		} finally {
			this.pumping = false
		}
	}

	private findLeasable(head: Request): number {
		for (let index = 0; index < this.wallets.length; index++) {
			const wallet = this.wallets[index]!
			if (this.isForbidden(wallet)) {
				// Fail closed: a forbidden address that reached the queue is dropped and never leased.
				this.wallets.splice(index, 1)
				this.members.delete(wallet)
				this.membershipVersion++
				this.deps.audit?.({ event: 'cl.cluster.forbidden_removed', wallet })
				index--
				continue
			}
			if (this.accepted(head, wallet)) return index
		}
		return -1
	}

	private accepted(request: Request, wallet: string): boolean {
		try {
			return request.accepts(wallet)
		} catch {
			return false
		}
	}

	private async execute(request: Request, wallet: string): Promise<void> {
		let occupied = false
		let current = true
		let heldLease: 'requeue' | 'refuse' | undefined
		const lease: ClusterLease = { id: `${++this.leaseSequence}`, occupy: () => { occupied = true }, isCurrent: () => current }
		// Only a gated first hand is re-judged at the key-use boundary (protocol 50). A replacement or replay never passes the gate.
		if (request.gas?.hand === 'first' && this.deps.gasStandby !== undefined) {
			lease.signRecheck = () => {
				const decision = this.signRecheck(request)
				if (decision === 'sign') return 'sign'
				heldLease = decision
				return 'hold'
			}
		}
		try {
			const value = await request.run(wallet, lease)
			current = false
			this.markGateFirstBroadcast(request)
			this.gateDone(request)
			this.release(wallet, occupied)
			request.resolve(value)
		} catch (error) {
			current = false
			const clData = error instanceof SignerError && error.data && typeof error.data === 'object'
				? error.data as { clLastFailure?: unknown; gasLimitRefusal?: unknown; clConfirmedUnsent?: unknown }
				: undefined
			const confirmation = clData?.clConfirmedUnsent && typeof clData.clConfirmedUnsent === 'object'
				? clData.clConfirmedUnsent as { stage?: unknown; wallet?: unknown; leaseId?: unknown }
				: undefined
			if (heldLease !== undefined) {
					// A refused request the gate cannot judge (not leased, or already broadcast) is rejected, never requeued.
					if (heldLease === 'refuse') {
						this.gateDone(request)
						this.release(wallet, false)
						request.reject(error)
						return
					}
					// Held before key use by the gate's re-judgement (protocol 50): nothing was signed, so no broadcast is marked and no failure is counted.
					if (!this.gateReturn(request)) {
						this.gateDone(request)
						this.release(wallet, false)
						request.reject(error)
						return
					}
					this.requeue(request, this.priceBackoffMs + this.jitter())
					this.release(wallet, false)
					return
				}
				const confirmedForLease = confirmation?.wallet === wallet && confirmation.leaseId === lease.id &&
				(['gas-limit-refusal','pre-sign-fault','stop-wait','durability-unknown'] as unknown[]).includes(confirmation.stage)
			if (confirmedForLease) {
				if (confirmation?.stage === 'stop-wait' || confirmation?.stage === 'durability-unknown') {
					// Restore the waiting request at the FIFO head before making its wallet visible again.
					if (!this.gateReturn(request)) {
						this.gateDone(request)
						this.release(wallet, false)
						request.reject(error)
						return
					}
					this.requeue(request, this.priceBackoffMs + this.jitter())
					this.release(wallet, false)
					return
				}
				this.gateDone(request)
				this.release(wallet, false)
				request.reject(error)
				return
			}
			if (preSignWalletOf(error) === wallet) {
				if (!this.gateReturn(request)) {
					this.gateDone(request)
					this.park(wallet)
					request.reject(error)
					return
				}
				this.park(wallet)
				this.requeue(request, 0)
				return
			}
			if (isPriceWait(error)) {
				// The request returns to its FIFO place before its wallet is released, so no later request can take the wallet first.
				if (!this.gateReturn(request)) {
					this.gateDone(request)
					this.release(wallet, false)
					request.reject(error)
					return
				}
				this.requeue(request, this.priceBackoffMs + this.jitter())
				this.release(wallet, false)
				return
			}
			// Untagged: the failure may follow signing, so the wallet waits for completion.
			this.markGateFirstBroadcast(request)
			this.gateDone(request)
			this.release(wallet, true)
			request.reject(error)
		}
	}

	private release(wallet: string, occupied: boolean): void {
		if (!occupied) {
			this.wallets.push(wallet)
			this.pump()
			return
		}
		this.completing.add(wallet)
		void this.watchCompletion(wallet)
	}

	private async watchCompletion(wallet: string): Promise<void> {
		for (;;) {
			try {
				await this.deps.completion(wallet)
				break
			} catch (error) {
				this.deps.audit?.({ event: 'cl.cluster.completion_retry', wallet, reason: (error as Error).message })
				await new Promise<void>((resolve) => { this.schedule(this.completionRetryMs, resolve) })
			}
		}
		this.completing.delete(wallet)
		this.wallets.push(wallet)
		this.pump()
	}

	private park(wallet: string): void {
		this.parked.add(wallet)
		this.deps.audit?.({ event: 'cl.cluster.parked', wallet, parkMs: this.parkMs })
		this.schedule(this.parkMs, () => {
			this.parked.delete(wallet)
			this.wallets.push(wallet)
			this.pump()
		})
	}

	private requeue(request: Request, delayMs: number): void {
		request.notBefore = this.now() + delayMs
		if (request.refresh) request.refreshRequired = true
		request.estimate = undefined
		// Back to its enqueue place, ahead of every later request. Requests that return out of order therefore keep their relative order.
		const index = this.requests.findIndex((queued) => queued.seq > request.seq)
		if (index < 0) this.requests.push(request)
		else this.requests.splice(index, 0, request)
		this.pump()
	}

	/** Counts a finished estimate for the current head. A stale head (already replaced) is not counted. */
	private settleRefresh(head: Request, startedAt: number): void {
		const wait = this.headWait
		if (wait?.head !== head) return
		wait.refreshes++
		wait.lastRefreshMs = this.now() - startedAt
	}

	/**
	 * Starts or continues the head's wait record, and writes cl.cluster.head_wait once the head has waited over HEAD_WAIT_LOG_MS,
	 * at most once per interval for that head. Fields are counts, flags and durations only: no addresses, amounts, payment ids or keys.
	 */
	private trackHeadWait(head: Request | undefined, now: number): void {
		if (head === undefined) {
			this.headWait = undefined
			return
		}
		if (this.headWait?.head !== head) this.headWait = { head, since: now, refreshes: 0 }
		const wait = this.headWait
		const waitedMs = now - wait.since
		if (waitedMs <= HEAD_WAIT_LOG_MS) return
		if (wait.lastLogAt !== undefined && now - wait.lastLogAt < HEAD_WAIT_LOG_MS) return
		wait.lastLogAt = now
		try {
			const accepted = this.wallets.filter((wallet) => !this.isForbidden(wallet) && this.accepted(head, wallet)).length
			this.deps.audit?.({
				event: 'cl.cluster.head_wait',
				waitedMs,
				idle: this.wallets.length,
				accepted,
				refreshes: wait.refreshes,
				lastRefreshMs: wait.lastRefreshMs ?? null,
				refreshing: head.refreshing === true,
				queued: this.requests.length,
				mayLease: this.deps.mayLease?.() !== false,
			})
		} catch {
			// This line is diagnostic only. It runs inside wake(), which is called from an unguarded interval, so a failed write
			// is dropped here instead of stopping the signer. lastLogAt is already set, so the line is not retried within the interval.
		}
	}

	private wakeAt(at: number): void {
		if (this.wakeTimer) return
		this.wakeTimer = this.schedule(Math.max(0, at - this.now()), () => {
			this.wakeTimer = undefined
			this.pump()
		})
	}

	/**
	 * Asks the gas gate about the head. Only a first hand-off with a gas descriptor is judged. Returns `lease` when the request may
	 * take its wallet, `wait` when standby holds it, and `dropped` when the gate no longer has it: the request is then rejected
	 * instead of blocking the queue.
	 */
	private judgeGate(head: Request, now: number): 'lease' | 'wait' | 'dropped' {
		const gas = head.gas
		const gate = this.deps.gasStandby
		if (gas === undefined || gas.hand !== 'first' || gate === undefined) return 'lease'
		// Entry is judged on the latest known price. Before the first reading the gate does not enter standby; the txManager price cap
		// (GAS_PRICE_TOO_HIGH, a price wait) is the backstop until the first reading arrives.
		const decision = gate.decideLease({ now, requestId: gas.gasRequestId, lane: 'cl_queue', source: 'cl_normal', capWei: gas.capWei, marketPriceWei: this.marketPriceWei })
		this.auditGate(decision.alerts)
		if (decision.action === 'lease') {
			head.gateLeased = true
			head.gateSlot = decision.slot
			return 'lease'
		}
		if (decision.action === 'hold') {
			if (decision.nextSlotAt !== null) this.wakeAt(decision.nextSlotAt)
			this.armPriceRead()
			return 'wait'
		}
		this.requests.shift()
		this.deps.queueChanged?.()
		this.deps.audit?.({ event: 'cl.cluster.gas_gate_not_waiting', action: decision.action })
		head.reject(new SignerError(ErrorCode.POLICY_DENIED, 'CL request is no longer waiting at the gas standby gate', { reason: 'gas_gate_not_waiting' }))
		return 'dropped'
	}

	/**
	 * On a terminal re-presentation, removes the stale waiting entry of the same request from the gate and from the cluster queue.
	 * The superseded run is rejected. False when the gate no longer holds the request as waiting.
	 */
	private supersedeWaiting(gasRequestId: string): boolean {
		const gate = this.deps.gasStandby
		if (gate === undefined || !gate.cancelWaiting(gasRequestId)) return false
		const index = this.requests.findIndex((request) => request.gas?.gasRequestId === gasRequestId && request.gas.hand === 'first' && !request.gateLeased)
		if (index >= 0) {
			const [superseded] = this.requests.splice(index, 1)
			this.deps.queueChanged?.()
			superseded!.reject(denied('CL request superseded by a terminal re-presentation'))
		}
		return true
	}

	/** Removes a request from the gate's waiting queue when the cluster rejects it while it still waits. */
	private cancelGateWaiting(request: Request): void {
		const gas = request.gas
		if (gas === undefined || gas.hand !== 'first' || this.deps.gasStandby === undefined || request.gateLeased) return
		this.deps.gasStandby.cancelWaiting(gas.gasRequestId)
	}

	/**
	 * Returns a leased request to the gate's waiting queue at its arrival place. Only used on paths that did not reach the RPC.
	 * A window reserved for such a run goes back first. False when the gate refuses (already broadcast).
	 */
	private gateReturn(request: Request): boolean {
		const gas = request.gas
		const gate = this.deps.gasStandby
		if (!request.gateLeased || gas === undefined || gate === undefined) return true
		gate.releaseUnused(gas.gasRequestId)
		const result = gate.returnLease(gas.gasRequestId)
		if (!result.returned) return false
		request.gateLeased = false
		request.gateSlot = undefined
		return true
	}

	/**
	 * Gas standby re-judgement right before key use (protocol 50). A request that cannot sign goes back to the gate's waiting queue at its
	 * arrival place; a reject is refused, never requeued.
	 */
	private signRecheck(request: Request): 'sign' | 'requeue' | 'refuse' {
		const gas = request.gas
		const gate = this.deps.gasStandby
		if (gas === undefined || gate === undefined) return 'refuse'
		const result = gate.recheckBeforeSign({ now: this.now(), requestId: gas.gasRequestId, lane: 'cl_queue', source: 'cl_normal', capWei: gas.capWei, marketPriceWei: this.marketPriceWei })
		this.auditGate(result.alerts)
		if (result.action === 'sign') return 'sign'
		if (result.action === 'requeue') { request.gateLeased = false; request.gateSlot = undefined; return 'requeue' }
		return 'refuse'
	}

	private gateDone(request: Request): void {
		const gas = request.gas
		const gate = this.deps.gasStandby
		if (!request.gateLeased || gas === undefined || gate === undefined) return
		gate.complete(gas.gasRequestId)
		request.gateLeased = false
		request.gateSlot = undefined
	}

	/**
	 * Records the first hand-off of a gate-leased request. Called only where the run may have reached the RPC: a success, or an untagged
	 * failure. Every such lease is marked broadcast; only the holder of a reserved window consumes it, and the next window starts here.
	 */
	private markGateFirstBroadcast(request: Request): void {
		const gas = request.gas
		const gate = this.deps.gasStandby
		if (!request.gateLeased || gas === undefined || gate === undefined) return
		gate.markBroadcast({ now: this.now(), requestId: gas.gasRequestId, purpose: 'first' })
	}

	/** Arms the gate's price read while the gate holds queued requests or stands by. Idle queues arm no timer. */
	private armPriceRead(): void {
		const gate = this.deps.gasStandby
		if (this.priceTimer !== undefined || gate === undefined || this.deps.readMarketPrice === undefined) return
		if (gate.head() === null && !gate.snapshot().active) return
		this.priceTimer = this.schedule(GAS_STANDBY_PRICE_READ_MS, () => {
			this.priceTimer = undefined
			void this.readPriceTick()
		})
	}

	private async readPriceTick(): Promise<void> {
		const gate = this.deps.gasStandby
		const read = this.deps.readMarketPrice
		if (gate === undefined || read === undefined) return
		const token = gate.beginPriceRead(this.now())
		if (token !== null) {
			let price: bigint | null = null
			try { price = await read() } catch { price = null }
			if (price !== null && price >= 0n) this.marketPriceWei = price
			this.auditGate(gate.finishPriceRead(token, { now: this.now(), priceWei: price }).alerts)
		}
		this.auditGate(gate.tick(this.now()))
		this.armPriceRead()
		this.pump()
	}

	/** Gate alerts carry no request ids, signatures or payment content. */
	private auditGate(alerts: readonly GasStandbyAlert[]): void {
		for (const alert of alerts) {
			this.deps.audit?.({
				event: 'cl.gas_standby',
				kind: alert.kind,
				lineId: alert.lineId,
				durationMs: alert.durationMs,
				knownPriceWei: alert.knownPriceWei?.toString() ?? null,
				capWei: alert.capWei?.toString() ?? null,
				queueDepth: alert.queueDepth,
			})
		}
	}

	private isForbidden(address: string): boolean {
		const low = address.toLowerCase()
		return (this.deps.forbidden?.() ?? []).some((forbidden) => forbidden.toLowerCase() === low)
	}

	private jitter(): number {
		return Math.floor((this.deps.random ?? Math.random)() * this.priceBackoffMs)
	}

	private now(): number {
		return this.deps.now?.() ?? Date.now()
	}

	private schedule(ms: number, fn: () => void): { cancel(): void } {
		if (this.deps.schedule) return this.deps.schedule(ms, fn)
		const timer = setTimeout(fn, ms)
		timer.unref?.()
		return { cancel: () => clearTimeout(timer) }
	}
}
