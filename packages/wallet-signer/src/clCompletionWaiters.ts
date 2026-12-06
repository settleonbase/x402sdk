/**
 * Waits until a cluster wallet has no in-flight transaction, woken by events instead of a timer (r2.7 B5g, S3-2, B0 H).
 *
 * The transaction manager announces each terminal save (onTerminal) and each release of a pre-signature reservation (onInflightRelease). Either one
 * calls `notify`, and every waiter then re-reads the in-flight count of its own wallet. Nothing here arms a timer, and nothing polls.
 */
export class ClCompletionWaiters {
	private readonly waiters = new Set<() => void>()

	/** `inflight` returns the in-flight count of a wallet. It is read from memory only. */
	constructor(private readonly inflight: (wallet: string) => number) {}

	/** Resolves at once when the wallet is idle; otherwise it resolves on the first event after which the wallet is idle. */
	untilIdle(wallet: string): Promise<void> {
		if (this.inflight(wallet) === 0) return Promise.resolve()
		return new Promise<void>((resolve) => {
			const wake = () => {
				if (this.inflight(wallet) !== 0) return
				this.waiters.delete(wake)
				resolve()
			}
			this.waiters.add(wake)
		})
	}

	/** Called on every event from the transaction manager. Each waiter re-checks its own wallet. */
	notify(): void {
		for (const wake of [...this.waiters]) wake()
	}

	/** Number of waiters not yet resolved. */
	get pending(): number {
		return this.waiters.size
	}
}
