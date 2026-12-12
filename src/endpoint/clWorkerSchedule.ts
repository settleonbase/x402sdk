export type ClWorkerKind = 'historical' | 'realtime' | 'flush'

/** The pre-fast-flush cadence remains the scan and retry cadence. */
export function resolveClSteadyTickMs(raw: string | undefined): number {
	const n = Number(raw || 60_000)
	return Number.isFinite(n) && n >= 15_000 ? Math.floor(n) : 60_000
}

/** Fast cadence is only for flush work and never changes scans or retry backoff. */
export function resolveClFlushTickMs(raw: string | undefined): number {
	const n = Number(raw || 1_000)
	return Number.isFinite(n) && n >= 1_000 ? Math.min(60_000, Math.floor(n)) : 1_000
}

export function resolveClWorkerDelayMs(kind: ClWorkerKind, flushHasWork: boolean, raw: string | undefined): number {
	return kind === 'flush' && flushHasWork ? resolveClFlushTickMs(raw) : resolveClSteadyTickMs(raw)
}

/** Pass-based retry windows advance no faster than the unchanged steady cadence. */
export function shouldAdvanceClPass(nowMs: number, nextAtMs: number): boolean {
	return nextAtMs === 0 || nowMs >= nextAtMs
}

/** Tracks one active CL flush and remembers one coalesced rerun requested while it is active. */
export function createClFlushRunGate(): { tryStart(): boolean; finish(): boolean } {
	let active = false
	let pending = false
	return {
		tryStart(): boolean {
			if (active) {
				pending = true
				return false
			}
			active = true
			return true
		},
		finish(): boolean {
			active = false
			const shouldRerun = pending
			pending = false
			return shouldRerun
		},
	}
}

export function flushRerunDelayMs(backoffUntil: number, nowMs: number): number {
	return Math.max(0, backoffUntil - nowMs)
}

export function signerFactCanEnableFlush(type: string): boolean {
	return type === 'accepted' || type === 'parentCommitted' || type === 'terminalFailures'
}

export async function runWithConcurrency<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
	if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('concurrency limit must be a positive integer')
	let next = 0
	let failed = false
	let firstError: unknown
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (!failed && next < items.length) {
			const index = next++
			try {
				await work(items[index]!)
			} catch (error) {
				if (!failed) firstError = error
				failed = true
			}
		}
	})
	await Promise.all(workers)
	if (failed) throw firstError
}

export function selectCursorBatch<T>(items: readonly T[], cursor: number, batchSize: number): { items: T[]; nextCursor: number } {
	if (items.length === 0) return { items: [], nextCursor: 0 }
	if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new RangeError('batch size must be a positive integer')
	const start = ((Math.trunc(cursor) % items.length) + items.length) % items.length
	const count = Math.min(batchSize, items.length)
	const selected = Array.from({ length: count }, (_, offset) => items[(start + offset) % items.length]!)
	return { items: selected, nextCursor: (start + count) % items.length }
}

export function finishTimedOutLease(finish: (outcome: 'uncertain' | 'failed_before_post') => void, leaving: boolean, invalidate: () => void): void {
	try {
		finish(leaving ? 'uncertain' : 'failed_before_post')
	} catch {
		// A timed-out generation has already been detached. Cleanup is best-effort and must not keep its pump active.
	} finally {
		invalidate()
	}
}

export function canApplyLeaseCompletion(finished: boolean, isCurrent: boolean): boolean {
	return !finished && isCurrent
}
