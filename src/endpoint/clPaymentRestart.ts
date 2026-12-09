export type TerminalRow =
	| { eventKey: string; outcome: 'paid' | 'skipped'; txHash: string }
	| { eventKey: string; outcome: 'legacy_paid'; txHash?: string }
	| { eventKey: string; outcome: 'consumed' | 'ignored_unlocated' }

export type LegacyLocation = {
	eventKey: string
	blockNumber: number
	withdrawalIndex: number
}

export type RestartRecords = {
	version: 2
	terminal: readonly TerminalRow[]
	reread: readonly LegacyLocation[]
}

export type LegacyRestartInput = {
	paidThrough: number
	paidRanges: readonly { from: number; to: number }[]
	provedRows: readonly TerminalRow[]
	frozenOrHeldKeys: readonly string[]
	abandonedOwnerKeys: readonly string[]
	locations: readonly LegacyLocation[]
}

export type RestartPlan = {
	records: RestartRecords
	releasedCount: number
	targetedRereadCount: number
	ignoredUnlocatedCount: number
}

function normalizedKey(eventKey: string): string {
	return eventKey.toLowerCase()
}

function normalizedTerminal(row: TerminalRow): TerminalRow {
	const eventKey = normalizedKey(row.eventKey)
	if (row.outcome === 'paid' || row.outcome === 'skipped') return { ...row, eventKey, txHash: row.txHash.toLowerCase() }
	if (row.outcome === 'legacy_paid' && row.txHash !== undefined) return { ...row, eventKey, txHash: row.txHash.toLowerCase() }
	return { ...row, eventKey }
}

function mergeTerminalRows(prior: TerminalRow, next: TerminalRow): TerminalRow | null {
	const priorPaid = prior.outcome === 'paid' || prior.outcome === 'legacy_paid'
	const nextPaid = next.outcome === 'paid' || next.outcome === 'legacy_paid'
	if (priorPaid && nextPaid) {
		const priorHash = prior.outcome === 'paid' ? prior.txHash.toLowerCase() : prior.txHash?.toLowerCase()
		const nextHash = next.outcome === 'paid' ? next.txHash.toLowerCase() : next.txHash?.toLowerCase()
		if (priorHash && nextHash && priorHash !== nextHash) return null
		if (prior.outcome === 'paid') return prior
		if (next.outcome === 'paid') return next
		if (!priorHash && nextHash) return next
		return prior
	}
	if (prior.outcome === 'skipped' && next.outcome === 'skipped') return prior.txHash.toLowerCase() === next.txHash.toLowerCase() ? prior : null
	if (prior.outcome === 'consumed' && next.outcome === 'consumed') return prior
	if (prior.outcome === 'ignored_unlocated' && next.outcome === 'ignored_unlocated') return prior
	return null
}

function mergeProvedRows(rows: readonly TerminalRow[]): Map<string, TerminalRow> {
	const terminal = new Map<string, TerminalRow>()
	for (const row of rows) {
		const normalized = normalizedTerminal(row)
		const prior = terminal.get(normalized.eventKey)
		if (!prior) {
			terminal.set(normalized.eventKey, normalized)
			continue
		}
		const merged = mergeTerminalRows(prior, normalized)
		if (!merged) throw new Error(`CL_RESTART_TERMINAL_CONFLICT:${normalized.eventKey}`)
		terminal.set(normalized.eventKey, merged)
	}
	return terminal
}

export function isPaidSourceBlock(
	block: number, paidThrough: number,
	ranges: readonly { from: number; to: number }[]
): boolean {
	return block <= paidThrough || ranges.some(({ from, to }) => from <= block && block <= to)
}

export function planLegacyRestart(input: LegacyRestartInput): RestartPlan {
	const terminal = mergeProvedRows(input.provedRows)
	const locationByKey = new Map<string, LegacyLocation>()
	for (const location of input.locations) {
		const key = normalizedKey(location.eventKey)
		const prior = locationByKey.get(key)
		if (prior && (prior.blockNumber !== location.blockNumber || prior.withdrawalIndex !== location.withdrawalIndex)) {
			throw new Error(`CL_RESTART_LOCATION_CONFLICT:${key}`)
		}
		if (!prior) locationByKey.set(key, { ...location, eventKey: key })
	}

	const heldKeys = new Set(input.frozenOrHeldKeys.map(normalizedKey))
	const ownerKeys = new Set(input.abandonedOwnerKeys.map(normalizedKey))
	const keys = [...new Set([...heldKeys, ...ownerKeys])].sort()
	const reread = new Map<string, LegacyLocation>()
	let releasedCount = 0
	let ignoredUnlocatedCount = 0

	for (const key of keys) {
		if (terminal.has(key)) continue
		const location = locationByKey.get(key)
		if (!location) {
			if (heldKeys.has(key)) {
				terminal.set(key, { eventKey: key, outcome: 'ignored_unlocated' })
				ignoredUnlocatedCount += 1
			} else {
				// An OPEN owner without a source position is discarded, not made into a permanent hold.
				releasedCount += 1
			}
			continue
		}
		releasedCount += 1
		if (isPaidSourceBlock(location.blockNumber, input.paidThrough, input.paidRanges)) reread.set(key, location)
	}

	return {
		records: {
			version: 2,
			terminal: [...terminal.values()].sort((a, b) => a.eventKey.localeCompare(b.eventKey)),
			reread: [...reread.values()].sort((a, b) => a.eventKey.localeCompare(b.eventKey)),
		},
		releasedCount,
		targetedRereadCount: reread.size,
		ignoredUnlocatedCount,
	}
}
