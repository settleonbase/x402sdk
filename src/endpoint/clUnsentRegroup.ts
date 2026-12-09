export const CL_GAS_OFFER_CAP_WEI = 4_000_000_000_000_000_000n

export type RegroupRow<T> = Readonly<{
	sourceKey: string
	beneficiary: string
	amountWei: bigint
	source: T
}>

export type UnsentDraft<T> = Readonly<{
	slot: number
	lane: 'settlement' | 'withdraw'
	route: string
	rows: readonly RegroupRow<T>[]
	/** Queue sequence of the source slot. A carried row that returns is placed by it; a draft without it is appended. */
	seq?: number
}>

export type RegroupBlockReason = 'invalid_beneficiary' | 'invalid_amount' | 'source_already_used' | 'row_limit'

export type RegroupBatch<T> = Readonly<{
	/** First source slot represented by this fragment. */
	slot: number
	part: number
	lane: UnsentDraft<T>['lane']
	route: string
	beneficiary: string | null
	rows: readonly RegroupRow<T>[]
	sourceSlots: readonly number[]
	/** Stable ordering anchor shared by all overflow fragments of this group. */
	anchorSlot: number
	/** Source-row order within anchorSlot; the pool uses it before part. */
	anchorRow: number
	/** Stable original source identity used to retain the full queue position across projections. */
	anchorSourceKey: string
}>

export type RegroupBlocked<T> = Readonly<{
	slot: number
	row: RegroupRow<T>
	reason: RegroupBlockReason
}>

export type RegroupPlan<T> = Readonly<{
	batches: readonly RegroupBatch<T>[]
	blocked: readonly RegroupBlocked<T>[]
	/**
	 * Original FIFO batch boundaries, carried across projections. Pass them back as `carriedOriginals`, with the
	 * snapshot's deferred rows as `deferred`, to the next projection; a gas exit restores the still-live rows from these,
	 * not from the last projected batches.
	 */
	originals: readonly UnsentDraft<T>[]
}>

type PositionedRow<T> = Readonly<{ row: RegroupRow<T>; slot: number; rowIndex: number; position: number }>

type Group<T> = {
	key: string
	lane: UnsentDraft<T>['lane']
	route: string
	beneficiary: string
	firstPosition: number
	anchorSlot: number
	anchorRow: number
	rows: PositionedRow<T>[]
}

function normalizedBeneficiary(value: string): string | null {
	const normalized = value.trim().toLowerCase()
	if (normalized.length === 0 || /^0x0+$/.test(normalized)) return null
	return normalized
}

function originalsOf<T>(fifo: readonly UnsentDraft<T>[]): readonly UnsentDraft<T>[] {
	return fifo.map((draft) => ({ ...draft, rows: [...draft.rows] }))
}

/**
 * Keep the carried original boundaries for rows still live: in the unbound snapshot (`fifo`) or temporarily out of it
 * (`deferred`: leased or price-waiting). Rows already handed or removed drop out. Rows new since the earlier projection
 * are inserted among the carried originals by queue sequence; a draft without a sequence is appended.
 */
function carriedOriginalsFor<T>(
	carried: readonly UnsentDraft<T>[],
	fifo: readonly UnsentDraft<T>[],
	deferred: readonly UnsentDraft<T>[]
): readonly UnsentDraft<T>[] {
	const live = new Set([...fifo, ...deferred].flatMap((draft) => draft.rows.map((entry) => entry.sourceKey)))
	const known = new Set(carried.flatMap((draft) => draft.rows.map((entry) => entry.sourceKey)))
	const merged: UnsentDraft<T>[] = []
	for (const draft of carried) {
		const rows = draft.rows.filter((entry) => live.has(entry.sourceKey))
		if (rows.length > 0) merged.push({ ...draft, rows })
	}
	for (const draft of fifo) {
		const rows = draft.rows.filter((entry) => !known.has(entry.sourceKey))
		if (rows.length > 0) insertBySeq(merged, { ...draft, rows })
	}
	return merged
}

function insertBySeq<T>(list: UnsentDraft<T>[], draft: UnsentDraft<T>): void {
	const seq = draft.seq
	const at = seq === undefined ? -1 : list.findIndex((entry) => entry.seq !== undefined && entry.seq > seq)
	if (at < 0) list.push(draft)
	else list.splice(at, 0, draft)
}

function originalPlan<T>(fifo: readonly UnsentDraft<T>[]): RegroupPlan<T> {
	return {
		batches: fifo.map((draft) => ({
			slot: draft.slot,
			part: 0,
			lane: draft.lane,
			route: draft.route,
			beneficiary: null,
			rows: [...draft.rows],
			sourceSlots: [draft.slot],
			anchorSlot: draft.slot,
			anchorRow: 0,
			anchorSourceKey: draft.rows[0]?.sourceKey ?? ''
		})),
		blocked: [],
		originals: originalsOf(fifo)
	}
}

export function regroupUnsent<T>(
	fifo: readonly UnsentDraft<T>[],
	active: boolean,
	capWei: bigint,
	rowLimit: (lane: UnsentDraft<T>['lane'], route: string) => number,
	carriedOriginals?: readonly UnsentDraft<T>[],
	deferred: readonly UnsentDraft<T>[] = []
): RegroupPlan<T> {
	const provenance = carriedOriginals === undefined ? fifo : carriedOriginalsFor(carriedOriginals, fifo, deferred)
	if (!active) return originalPlan(provenance)

	const groupsByKey = new Map<string, Group<T>>()
	const blocked: RegroupBlocked<T>[] = []
	const seenSourceKeys = new Set<string>()
	let position = 0

	for (const draft of fifo) {
		for (let rowIndex = 0; rowIndex < draft.rows.length; rowIndex++) {
			const row = draft.rows[rowIndex]!
			const rowPosition = position++
			if (seenSourceKeys.has(row.sourceKey)) {
				blocked.push({ slot: draft.slot, row, reason: 'source_already_used' })
				continue
			}
			seenSourceKeys.add(row.sourceKey)
			const beneficiary = normalizedBeneficiary(row.beneficiary)
			if (beneficiary === null) {
				blocked.push({ slot: draft.slot, row, reason: 'invalid_beneficiary' })
				continue
			}
			if (row.amountWei <= 0n || capWei <= 0n || row.amountWei > capWei) {
				blocked.push({ slot: draft.slot, row, reason: 'invalid_amount' })
				continue
			}

			const key = JSON.stringify([draft.lane, draft.route, beneficiary])
			let group = groupsByKey.get(key)
			if (group === undefined) {
				group = {
					key,
					lane: draft.lane,
					route: draft.route,
					beneficiary,
					firstPosition: rowPosition,
					anchorSlot: draft.slot,
					anchorRow: rowIndex,
					rows: []
				}
				groupsByKey.set(key, group)
			}
			group.rows.push({ row, slot: draft.slot, rowIndex, position: rowPosition })
		}
	}

	const groups = [...groupsByKey.values()].sort((a, b) => a.firstPosition - b.firstPosition)
	const limitCache = new Map<string, number>()
	const batches: RegroupBatch<T>[] = []

	for (const group of groups) {
		const cacheKey = JSON.stringify([group.lane, group.route])
		let limit = limitCache.get(cacheKey)
		if (limit === undefined) {
			const requested = rowLimit(group.lane, group.route)
			limit = Number.isFinite(requested) ? Math.floor(requested) : 0
			limitCache.set(cacheKey, limit)
		}
		if (limit < 1) {
			for (const source of group.rows) blocked.push({ slot: source.slot, row: source.row, reason: 'row_limit' })
			continue
		}

		const parts: PositionedRow<T>[][] = []
		let current: PositionedRow<T>[] = []
		let totalWei = 0n
		for (const source of group.rows) {
			const row = source.row
			if (current.length > 0 && (current.length >= limit || totalWei + row.amountWei > capWei)) {
				parts.push(current)
				current = []
				totalWei = 0n
			}
			current.push(source)
			totalWei += row.amountWei
		}
		if (current.length > 0) parts.push(current)

		parts.forEach((part, partIndex) => {
			const first = part[0]!
			batches.push({
				slot: first.slot,
				part: partIndex,
				lane: group.lane,
				route: group.route,
				beneficiary: group.beneficiary,
				rows: part.map((source) => source.row),
				sourceSlots: [...new Set(part.map((source) => source.slot))],
				anchorSlot: group.anchorSlot,
				anchorRow: group.anchorRow,
				anchorSourceKey: group.rows[0]!.row.sourceKey
			})
		})
	}

	return { batches, blocked, originals: originalsOf(provenance) }
}

/** Restore original offer boundaries and FIFO, excluding rows already handed to the signer. */
export function restoreOriginalUnsent<T>(
	plan: RegroupPlan<T>,
	handedSourceKeys: readonly string[] = []
): readonly UnsentDraft<T>[] {
	const handed = new Set(handedSourceKeys)
	return plan.originals
		.map((draft) => ({ ...draft, rows: draft.rows.filter((row) => !handed.has(row.sourceKey)) }))
		.filter((draft) => draft.rows.length > 0)
}
