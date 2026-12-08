import { ErrorCode, SignerError, denied } from './errors'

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
 */
/**
 * occupy() keeps the wallet until its signed transaction completes. isCurrent() is true only while the run function is in progress,
 * so a send that outlives its lease can be refused at the key-use boundary. id is the lease identity that a confirmed-unsent proof must carry.
 */
export type ClusterLease = { readonly id: string; occupy(): void; isCurrent(): boolean }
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
	/** Enqueue order. A request that returns to the queue is placed by this number, so concurrent returns keep FIFO. */
	seq: number
}

function preSignWalletOf(error: unknown): string | undefined {
	if (!(error instanceof SignerError)) return undefined
	const wallet = (error.data as { preSignWallet?: unknown } | undefined)?.preSignWallet
	return typeof wallet === 'string' ? wallet : undefined
}

const isPriceWait = (error: unknown): boolean => error instanceof SignerError && error.code === ErrorCode.GAS_PRICE_TOO_HIGH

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

	status(): { queued: number; idle: number; members: number; parked: number; completing: number; membershipVersion: number } {
		return { queued: this.requests.length, idle: this.wallets.length, members: this.members.size, parked: this.parked.size, completing: this.completing.size, membershipVersion: this.membershipVersion }
	}

	/** Re-evaluates the queue after an external change, such as STOP ending or a gate opening. */
	wake(): void {
		this.requestRefresh()
		this.pump()
	}

	run<T>(key: string, run: (wallet: string, lease: ClusterLease) => Promise<T>, accepts: (wallet: string) => boolean = () => true,
		refresh?: () => Promise<void>, gasRefusalGate: () => 'closed' | 'open' | 'unknown' = () => 'open'): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			this.requests.push({ key, accepts, gasRefusalGate, run, resolve: resolve as (value: unknown) => void, reject, notBefore: 0, refresh, refreshRequired: false, seq: this.nextSeq++ })
			this.deps.queueChanged?.()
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
		request!.reject(error)
		this.pump()
		return true
	}

	private pump(): void {
		if (this.pumping) return
		this.pumping = true
		try {
			for (;;) {
				const head = this.requests[0]
				if (head !== this.lastRefreshHead) {
					this.lastRefreshHead = head
					if (head?.refresh) head.refreshRequired = true
				}
				if (!head || this.deps.mayLease?.() === false) return
				if (head.refreshRequired && head.refresh) {
					if (head.refreshing) return
					head.refreshRequired = false
					head.refreshing = true
					void head.refresh().then(() => {
						head.refreshing = false
						this.pump()
					}).catch((error: unknown) => {
						head.refreshing = false
						this.deps.audit?.({ event: 'cl.cluster.plan_refresh_wait', key: head.key, reason: (error as Error).message })
					})
					return
				}
				const now = this.now()
				let gate: 'closed' | 'open' | 'unknown'
				try { gate = head.gasRefusalGate() } catch { gate = 'unknown' }
				if (gate === 'closed') {
					this.requests.shift()
					this.deps.queueChanged?.()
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
				const [wallet] = this.wallets.splice(index, 1)
				this.requests.shift()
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
		const lease: ClusterLease = { id: `${++this.leaseSequence}`, occupy: () => { occupied = true }, isCurrent: () => current }
		try {
			const value = await request.run(wallet, lease)
			current = false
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
			const confirmedForLease = confirmation?.wallet === wallet && confirmation.leaseId === lease.id &&
				(['gas-limit-refusal','pre-sign-fault','stop-wait','durability-unknown'] as unknown[]).includes(confirmation.stage)
			if (confirmedForLease) {
				if (confirmation?.stage === 'stop-wait' || confirmation?.stage === 'durability-unknown') {
					// Restore the waiting request at the FIFO head before making its wallet visible again.
					this.requeue(request, this.priceBackoffMs + this.jitter())
					this.release(wallet, false)
					return
				}
				this.release(wallet, false)
				request.reject(error)
				return
			}
			if (preSignWalletOf(error) === wallet) {
				this.park(wallet)
				this.requeue(request, 0)
				return
			}
			if (isPriceWait(error)) {
				this.release(wallet, false)
				this.requeue(request, this.priceBackoffMs + this.jitter())
				return
			}
			// Untagged: the failure may follow signing, so the wallet waits for completion.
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
		// Back to its enqueue place, ahead of every later request. Requests that return out of order therefore keep their relative order.
		const index = this.requests.findIndex((queued) => queued.seq > request.seq)
		if (index < 0) this.requests.push(request)
		else this.requests.splice(index, 0, request)
		this.pump()
	}

	private wakeAt(at: number): void {
		if (this.wakeTimer) return
		this.wakeTimer = this.schedule(Math.max(0, at - this.now()), () => {
			this.wakeTimer = undefined
			this.pump()
		})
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
