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
