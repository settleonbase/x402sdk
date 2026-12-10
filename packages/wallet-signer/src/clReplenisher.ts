/**
 * Cold-start CL replenisher: after unlock, raise usable wallets to minWallets, then open CL listeners.
 * Uses a 60s setTimeout chain while not ready (no setInterval). STOP / PM-lock / fee-cap wait without signing.
 */
import type { ClSignerPool } from './clSignerPool'
import { ErrorCode, SignerError } from './errors'
import { errorMessage } from './redact'

export type ReplenishState = 'checking' | 'ready' | 'replenishing' | 'waiting' | 'blocked'

export type ClReplenisherDeps = {
	pool: ClSignerPool
	/** Throws POLICY_DENIED with reason stop when Claim STOP is active. */
	checkEnrollment(): Promise<void>
	/** True while the fixed PM lock is held (retirement in progress). */
	pmLockActive(): boolean
	/** Retry held cluster gas funding when an enrollment is waiting for its first top-up. */
	retryFundPending(): void
	/** Open deferred CL payment listeners once (idempotent). */
	openClListeners(): void
	/** Reconcile uncertain/sent/pending PM grants for pool members; never signs. */
	reconcilePending(): Promise<void>
	audit(event: { event: string; [key: string]: unknown }): void
	alert(level: 'info' | 'warn' | 'critical', code: string, message: string): void
	now?(): number
	intervalMs?: number
}

const DEFAULT_INTERVAL_MS = 60_000
const STALE_ALERT_MS = 10 * 60_000

function isStopDenied(error: unknown): boolean {
	if (!(error instanceof SignerError) || error.code !== ErrorCode.POLICY_DENIED) return false
	const data = error.data as { reason?: unknown; clFailureKind?: unknown } | undefined
	return data?.reason === 'stop' && data?.clFailureKind === 'STOP'
}

export class ClReplenisher {
	private state: ReplenishState = 'checking'
	private waitReason: string | null = null
	private timer: ReturnType<typeof setTimeout> | undefined
	private running = false
	private readyLocked = false
	private inFlight = false
	private startedAt = 0
	private lastStaleAlertAt = 0
	private readonly intervalMs: number

	constructor(private readonly deps: ClReplenisherDeps) {
		this.intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS
	}

	status(): { state: ReplenishState; waitReason: string | null; readyLocked: boolean } {
		return { state: this.state, waitReason: this.waitReason, readyLocked: this.readyLocked }
	}

	/** Start after unlock + syncClWallets. Idempotent while running. */
	start(): void {
		if (this.running) return
		this.running = true
		if (this.readyLocked) {
			this.setState('ready', null)
			return
		}
		this.state = 'checking'
		this.waitReason = null
		this.startedAt = this.now()
		this.lastStaleAlertAt = 0
		// Recheck readiness before applying gates that matter only while replenishment is needed.
		this.schedule(0)
	}

	/** Stop on lock / shutdown. Clears the timer. */
	stop(): void {
		this.running = false
		this.clearTimer()
		if (this.state !== 'ready') {
			this.state = 'checking'
			this.waitReason = null
		}
	}

	/** Event kick (PM grant terminal, STOP clear, fund complete). */
	kick(): void {
		if (!this.running || this.readyLocked) return
		this.schedule(0)
	}

	private now(): number {
		return this.deps.now?.() ?? Date.now()
	}

	private clearTimer(): void {
		if (this.timer !== undefined) {
			clearTimeout(this.timer)
			this.timer = undefined
		}
	}

	private schedule(delayMs: number): void {
		this.clearTimer()
		if (!this.running || this.readyLocked) return
		this.timer = setTimeout(() => {
			this.timer = undefined
			void this.tick()
		}, delayMs)
		this.timer.unref?.()
	}

	private setState(next: ReplenishState, reason: string | null): void {
		const changed = this.state !== next || this.waitReason !== reason
		this.state = next
		this.waitReason = reason
		if (!changed) return
		this.deps.audit({
			event: `cl.replenish.${next}`,
			...(reason === null ? {} : { reason }),
		})
		if (next === 'replenishing') {
			this.deps.alert('info', 'cl-replenish-start', 'CL wallet replenish in progress')
		} else if (next === 'ready') {
			this.deps.alert('info', 'cl-replenish-ready', 'CL wallet pool reached minWallets; listeners opened')
		} else if (next === 'blocked') {
			this.deps.alert('critical', `cl-replenish-blocked:${reason ?? 'unknown'}`, `CL replenish blocked: ${reason ?? 'unknown'}`)
		} else if (next === 'waiting' && reason === 'stop') {
			this.deps.alert('warn', 'cl-replenish-waiting-stop', 'CL replenish waiting for Claim STOP clear')
		}
	}

	private maybeStaleAlert(): void {
		if (this.readyLocked || this.state === 'ready') return
		const elapsed = this.now() - this.startedAt
		if (elapsed < STALE_ALERT_MS) return
		if (this.lastStaleAlertAt !== 0 && this.now() - this.lastStaleAlertAt < STALE_ALERT_MS) return
		this.lastStaleAlertAt = this.now()
		this.deps.alert('warn', 'cl-replenish-stale', `CL replenish still ${this.state}${this.waitReason ? ` (${this.waitReason})` : ''} after ${Math.floor(elapsed / 60_000)}m`)
	}

	private async tick(): Promise<void> {
		if (!this.running || this.readyLocked || this.inFlight) return
		this.inFlight = true
		try {
			await this.stepOnce()
		} catch (error) {
			this.setState('blocked', errorMessage(error))
			this.deps.audit({ event: 'cl.replenish.error', reason: errorMessage(error) })
		} finally {
			this.inFlight = false
			this.maybeStaleAlert()
			if (this.running && !this.readyLocked) this.schedule(this.intervalMs)
		}
	}

	private async stepOnce(): Promise<void> {
		try { this.deps.pool.verifyRegistryHistory() }
		catch {
			this.setState('blocked', 'registry-rollback-detected')
			return
		}
		if (!this.deps.pool.grantScopeValid()) {
			this.setState('blocked', 'authorization-scope')
			return
		}
		if (!this.deps.pool.factsPending() && this.deps.pool.usableCount() >= this.deps.pool.config.minWallets) {
			this.enterReady()
			return
		}

		if (this.deps.pmLockActive()) {
			this.setState('waiting', 'pm-lock')
			return
		}

		try {
			await this.deps.checkEnrollment()
		} catch (error) {
			if (isStopDenied(error)) {
				this.setState('waiting', 'stop')
				return
			}
			this.setState('blocked', errorMessage(error))
			return
		}

		const min = this.deps.pool.config.minWallets
		if (!this.deps.pool.factsPending() && this.deps.pool.usableCount() >= min) {
			this.enterReady()
			return
		}

		try {
			await this.deps.reconcilePending()
		} catch (error) {
			this.setState('waiting', `reconcile:${errorMessage(error)}`)
			return
		}

		if (!this.deps.pool.factsPending() && this.deps.pool.usableCount() >= min) {
			this.enterReady()
			return
		}

		this.setState('replenishing', null)
		let next
		try {
			next = await this.deps.pool.advanceReplenish()
		} catch (error) {
			if (error instanceof SignerError && error.code === ErrorCode.GAS_PRICE_TOO_HIGH) {
				this.setState('waiting', 'fee-cap')
				return
			}
			if (error instanceof SignerError && error.code === ErrorCode.UPSTREAM) {
				const msg = error.message.toLowerCase()
				if (msg.includes('nonce')) {
					this.setState('waiting', 'nonce')
					return
				}
				if (msg.includes('uncertain')) {
					this.setState('replenishing', 'uncertain')
					return
				}
			}
			if (isStopDenied(error)) {
				this.setState('waiting', 'stop')
				return
			}
			this.setState('blocked', errorMessage(error))
			return
		}

		if (next.kind === 'blocked') {
			this.setState('blocked', next.reason)
			return
		}
		if (next.kind === 'wait') {
			if (next.reason === 'fund-pending') {
				this.deps.retryFundPending()
				this.setState('waiting', 'fund-pending')
			}
			else if (next.reason === 'pm-short') this.setState('blocked', 'pm-short')
			else if (next.reason === 'at-max-wallets') this.setState('blocked', 'at-max-wallets')
			else if (next.reason === 'at-min-wallets') this.enterReady()
			else if (next.reason.includes('pending') || next.reason.includes('not-final') || next.reason === 'readback') {
				this.setState('waiting', next.reason)
			} else {
				this.setState('waiting', next.reason)
			}
			return
		}

		if (!this.deps.pool.factsPending() && this.deps.pool.usableCount() >= min) this.enterReady()
		else this.setState('replenishing', null)
	}

	private enterReady(): void {
		if (this.readyLocked) return
		this.readyLocked = true
		this.clearTimer()
		this.deps.openClListeners()
		this.setState('ready', null)
	}
}
