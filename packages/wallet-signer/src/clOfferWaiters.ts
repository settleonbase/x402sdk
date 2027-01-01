/**
 * Waiters for the terminal answer of one cl-withdraw-v1 key (CL-PERF-02 addendum 2208 C.2, C.7, C.8).
 *
 * Keyed by client and paymentKey. A waiter registers first; the caller then re-reads the persisted state, so an event that
 * lands between the read and the wait is not lost. Only waiters of the same key are woken. Nothing here polls: each waiter
 * has one bounded wait, and the wake comes from an event the caller forwards with `wake`.
 *
 * The caller owns the deadline. It computes one absolute deadline for the whole request and passes the remaining time to each
 * `register`, so a wake followed by a re-registration never extends the total wait.
 *
 * Every end is one of these reasons. None of them is a terminal answer by itself; the caller re-reads the persisted state:
 * - 'wake': an event for the key arrived.
 * - 'timeout': the remaining time ran out.
 * - 'stop': the signer's own CL payment stop (admission generation ended).
 * - 'locked': the signer was locked.
 * - 'shutdown': the process is shutting down.
 * - 'listener': the CL listener closed or changed.
 * - 'gone': the HTTP caller went away (its signal aborted); only that waiter ends.
 * - 'full': the count is at the cap; the registration is not counted.
 */
export type WaitEnd = 'wake' | 'timeout' | 'stop' | 'locked' | 'shutdown' | 'listener' | 'gone' | 'full'

/** The reasons stopAll may carry. 'wake' and 'gone' are not stop reasons: a wake is per key and gone is per HTTP caller. */
export type StopReason = 'stop' | 'locked' | 'shutdown' | 'listener'

export type Registration = {
	/** Resolves once, with the reason the wait ended. */
	readonly done: Promise<WaitEnd>
	/** Removes this waiter without resolving it again. Called when the caller decided from the persisted state. */
	release(): void
}

type Entry = { key: string; resolve: (end: WaitEnd) => void; timer: ReturnType<typeof setTimeout> | undefined; onAbort: (() => void) | undefined; signal: AbortSignal | undefined }

export class ClOfferWaiters {
	private readonly byKey = new Map<string, Set<Entry>>()
	private count = 0

	/** `cap` is the most waiters at once (signer: 64). */
	constructor(private readonly cap: number) {
		if (!Number.isSafeInteger(cap) || cap < 1) throw new Error('ClOfferWaiters cap must be a positive integer')
	}

	/**
	 * Registers a waiter for `key` for `remainingMs` (the caller's absolute deadline minus now). Call it before the persisted state
	 * is read. Over the cap, `done` is 'full' at once. A remaining time of zero or less ends at once as 'timeout'.
	 */
	register(key: string, remainingMs: number, signal?: AbortSignal): Registration {
		if (!Number.isFinite(remainingMs)) throw new Error('ClOfferWaiters remaining time must be finite')
		if (this.count >= this.cap) return { done: Promise.resolve('full'), release: () => undefined }
		if (signal?.aborted) return { done: Promise.resolve('gone'), release: () => undefined }
		if (remainingMs <= 0) return { done: Promise.resolve('timeout'), release: () => undefined }
		let entry!: Entry
		const done = new Promise<WaitEnd>((resolve) => {
			entry = { key, resolve, timer: undefined, onAbort: undefined, signal }
		})
		let set = this.byKey.get(key)
		if (!set) {
			set = new Set()
			this.byKey.set(key, set)
		}
		set.add(entry)
		this.count += 1
		entry.timer = setTimeout(() => this.end(entry, 'timeout'), remainingMs)
		if (signal) {
			entry.onAbort = () => this.end(entry, 'gone')
			signal.addEventListener('abort', entry.onAbort, { once: true })
		}
		return { done, release: () => this.end(entry, 'stop', true) }
	}

	/** Wakes the waiters of one key. Other keys are untouched. */
	wake(key: string): void {
		const set = this.byKey.get(key)
		if (!set) return
		for (const entry of [...set]) this.end(entry, 'wake')
	}

	/** Ends every waiter with one stop reason (stop, locked, shutdown or listener), for every key. */
	stopAll(reason: StopReason): void {
		for (const set of [...this.byKey.values()]) {
			for (const entry of [...set]) this.end(entry, reason)
		}
	}

	/** Number of waiters not yet ended. */
	get pending(): number {
		return this.count
	}

	private end(entry: Entry, end: WaitEnd, silent = false): void {
		const set = this.byKey.get(entry.key)
		if (!set || !set.delete(entry)) return
		if (set.size === 0) this.byKey.delete(entry.key)
		this.count -= 1
		if (entry.timer !== undefined) clearTimeout(entry.timer)
		if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort)
		if (!silent) entry.resolve(end)
	}
}
