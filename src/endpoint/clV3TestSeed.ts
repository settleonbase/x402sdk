/**
 * Test-only seeding of a CL ledger v3 file (framework §1). Not part of the production closure: no production module imports it.
 *
 * A v3 disk image carries no pending rows and no scan positions. A test that used to seed pending rows now seeds the paid
 * prefix B just below the earliest of those rows, so the catch-up scan re-derives them from the mock chain, as after a restart.
 */
export type V3SeedInput = {
	/** Paid prefix B: every block at or below it is settled, skipped or recorded in exceptions. */
	paidThrough: number
	stop?: boolean
	settleIntents?: unknown[]
	/** Explicit holds carried in metrics (framework §1); their pending rows leave pending for exceptions on the first fold. */
	explicitHolds?: { frozen?: string[]; held?: string[] }
	firstBatchSettledWei?: string
}

export function v3Disk(o: V3SeedInput): Record<string, unknown> {
	const disk: Record<string, unknown> = {
		version: 3,
		catchupPaidThrough: { block: o.paidThrough },
		followPaidRanges: [],
		settleIntents: o.settleIntents ?? [],
		exceptions: [],
		signerControl: { stop: o.stop ?? false },
		firstBatchSettledWei: o.firstBatchSettledWei ?? '0',
		metrics: {},
		updatedAt: new Date().toISOString(),
	}
	if (o.explicitHolds) {
		;(disk.metrics as Record<string, unknown>).explicitHolds = {
			version: 1,
			frozen: o.explicitHolds.frozen ?? [],
			held: o.explicitHolds.held ?? [],
		}
	}
	return disk
}

/** The paid prefix for a seed with pending rows at these blocks and a scan position: just below the earliest pending row. */
export function paidThroughFor(historicalCursor: number, pendingBlocks: readonly number[]): number {
	return Math.min(historicalCursor, ...pendingBlocks.map((b) => b - 1))
}
