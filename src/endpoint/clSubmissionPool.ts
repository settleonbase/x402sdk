export type SubmissionLane = 'settlement' | 'withdraw'

export type SubmissionKey = Readonly<{
	lane: SubmissionLane
	paymentKey: string
	fingerprint: string
}>

export type RegroupOrder = Readonly<{
	anchorSlotId: number
	anchorRow: number
	part: number
	anchorSourceKey: string
}>

export type SubmissionDraft<T> = Readonly<{
	lane: SubmissionLane
	route: string
	rowKeys: readonly string[]
	data: T
	/** Caller-computed identity of this payload; required when hydrating legacy ownership. */
	contentFingerprint?: string
	/** Explicit production exclusion for work that must not be beneficiary-merged. */
	regroupable?: boolean
	/** Helper-provided ordering contract for grouped overflow fragments. */
	regroupOrder?: RegroupOrder
}>

export type SameKeyPermit = 'trusted_missing' | 'terminal_retry_allowed' | 'unsigned_price_reply'

export type PoolPauseState = Readonly<{
	paused: boolean
	epoch: number
	sinceMs: number | null
	nextAlertAtMs: number | null
}>

export type PoolNotice = 'paused' | 'still_paused' | 'resumed'
export type GasStandbySignal = (Readonly<{ active: true; since: number }> | Readonly<{ active: false; since: null }>) & Readonly<{ revision?: number }>
export type GasSignal = GasStandbySignal
export type GasState = Readonly<{ active: boolean; since: number | null; revision: number }>

let sharedGasState: GasState = { active: false, since: null, revision: 0 }

export function noteGasSignal(signal: GasSignal | undefined): boolean {
	if (signal === undefined) return false
	if (signal.active ? !Number.isSafeInteger(signal.since) || signal.since < 0 : signal.since !== null) return false
	if (signal.revision !== undefined && (!Number.isSafeInteger(signal.revision) || signal.revision <= sharedGasState.revision)) return false
	sharedGasState = {
		active: signal.active,
		since: signal.since,
		revision: signal.revision ?? sharedGasState.revision + 1
	}
	return true
}

export function gasState(): GasState {
	return { ...sharedGasState }
}

export type SlotId = number
export type RoundId = number
export type LeaseKind = 'ordinary' | 'tail_prepare' | 'probe_readonly' | 'probe_obligation'

export type OfferLease<T> = Readonly<{
	id: number
	attempt: number
	slotId: SlotId | null
	draft: SubmissionDraft<T> | null
	key: SubmissionKey | null
	probe: boolean
	postable: boolean
	kind: LeaseKind
	roundId: RoundId | null
}>

export type PoolOfferOutcome = 'accepted' | 'uncertain' | 'busy' | 'transport_timeout' | 'price_wait' | 'yield_head' | 'failed_before_post' | 'prepared' | 'probe_complete'

export type UnboundSnapshotEntry<T> = Readonly<{
	slotId: SlotId
	seq: number
	draft: SubmissionDraft<T>
}>

export type UnboundSnapshot<T> = Readonly<{
	version: number
	depth: number
	ownerToken: symbol
	entries: readonly UnboundSnapshotEntry<T>[]
	/**
	 * Unbound offers temporarily out of `entries`: leased for preparation, or waiting on price. They are still live,
	 * so a gas projection keeps their original boundaries; only handed or removed offers drop out.
	 */
	deferred: readonly UnboundSnapshotEntry<T>[]
}>

type SlotPhase = 'draft' | 'ready' | 'preparing' | 'bound' | 'posting' | 'observing' | 'price_wait'

type Slot<T> = {
	id: SlotId
	seq: number
	tieOrder: number
	partOrder: number
	draft: SubmissionDraft<T>
	rowKeys: readonly string[]
	key: SubmissionKey | undefined
	phase: SlotPhase
	attempt: number
	handed: boolean
	protected: boolean
	leaseId: number | null
	preparingFrom: SlotPhase | null
}

type Round = {
	candidates: readonly SlotId[]
	attempted: Set<SlotId>
	yieldIndex: number | null
	tailIds: readonly SlotId[] | null
	tailCursor: number
}

/** Position of one source row in the pool queue. */
type SourceOrigin = Readonly<{ seq: number; rowIndex: number }>

/** Projection-time record of one candidate source row, used only while a projection is being validated. */
type ProjectionOrigin = Readonly<{
	seq: number
	rowIndex: number
	lane: SubmissionLane
	route: string
	draftIndex: number
	pinned: boolean
}>

const ALERT_INTERVAL_MS = 600_000
let nextPoolToken = 1

function identityOf(key: SubmissionKey): string {
	return `${key.lane}\u0000${key.paymentKey}`
}

function sameKey(a: SubmissionKey, b: SubmissionKey): boolean {
	return a.lane === b.lane && a.paymentKey === b.paymentKey && a.fingerprint === b.fingerprint
}

function validDraft<T>(draft: SubmissionDraft<T>): boolean {
	return (draft.lane === 'settlement' || draft.lane === 'withdraw') &&
		typeof draft.route === 'string' && Array.isArray(draft.rowKeys) && draft.rowKeys.length > 0 &&
		new Set(draft.rowKeys).size === draft.rowKeys.length && draft.rowKeys.every((key) => typeof key === 'string' && key.length > 0) &&
		(draft.contentFingerprint === undefined || typeof draft.contentFingerprint === 'string')
}

function copyDraft<T>(draft: SubmissionDraft<T>): SubmissionDraft<T> {
	return { ...draft, rowKeys: [...draft.rowKeys], ...(draft.regroupOrder === undefined ? {} : { regroupOrder: { ...draft.regroupOrder } }) }
}

function compareSlots<T>(a: Slot<T>, b: Slot<T>): number {
	return a.seq - b.seq || a.tieOrder - b.tieOrder || a.partOrder - b.partOrder || a.id - b.id
}

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((key, index) => key === b[index])
}

/** A fragment with part 0 starts with its anchor row; every later part excludes the anchor row. */
function fragmentPlacesAnchor(rowKeys: readonly string[], anchorSourceKey: string, part: number): boolean {
	return part === 0 ? rowKeys[0] === anchorSourceKey : !rowKeys.includes(anchorSourceKey)
}

/** Parts of each anchor must be exactly 0..n-1 with no gap and no repeat. */
function partsContiguous(partsByAnchor: ReadonlyMap<string, ReadonlySet<number>>): boolean {
	for (const parts of partsByAnchor.values()) {
		for (let part = 0; part < parts.size; part++) {
			if (!parts.has(part)) return false
		}
	}
	return true
}

const NO_SLOT = Symbol('no-slot')

export class ClSubmissionPool<T> {
	private readonly slots = new Map<SlotId, Slot<T>>()
	private readonly sourceOwners = new Map<string, SlotId>()
	/** Original queue position of each source row; kept for ordinary admission and for gas exit. */
	private readonly sourceOrigins = new Map<string, SourceOrigin>()
	/** Live gas-group position of each grouped source row; set only by gas projection, cleared on exit. */
	private readonly groupOrders = new Map<string, SourceOrigin>()
	private readonly boundOwners = new Map<string, SlotId>()
	private readonly rounds = new Map<RoundId, Round>()
	private readonly notices: PoolNotice[] = []
	private readonly ownerToken = Symbol(`cl-submission-pool-${nextPoolToken++}`)
	private nextSlotId = 1
	private nextSeq = 1
	private nextLeaseId = 1
	private nextRoundId = 1
	private mutationVersion = 0
	private activeLease: OfferLease<T> | null = null
	private postLeftLease: OfferLease<T> | null = null
	private pressure: PoolPauseState = { paused: false, epoch: 0, sinceMs: null, nextAlertAtMs: null }

	enqueue(draft: SubmissionDraft<T>, nowMs: number): SlotId | null {
		return this.admit([draft], nowMs, undefined)?.[0] ?? null
	}

	/**
	 * Gas first projection. The original candidate drafts are mandatory. Every check runs before the first write,
	 * so a rejected projection reserves no source and changes no ownership, round, pressure or notice.
	 */
	enqueueProjected(
		drafts: readonly SubmissionDraft<T>[],
		nowMs: number,
		originals?: readonly SubmissionDraft<T>[]
	): readonly SlotId[] | null {
		if (originals === undefined) return null
		return this.admit(drafts, nowMs, originals)
	}

	private admit(
		drafts: readonly SubmissionDraft<T>[],
		nowMs: number,
		originals: readonly SubmissionDraft<T>[] | undefined
	): readonly SlotId[] | null {
		if (drafts.length === 0) return originals === undefined || originals.length === 0 ? [] : null
		if (originals === undefined && drafts.some((draft) => draft.regroupOrder !== undefined)) return null

		const sourceDrafts = originals ?? drafts
		const origins = new Map<string, ProjectionOrigin>()
		let sourceSeq = this.nextSeq
		let draftIndex = 0
		for (const sourceDraft of sourceDrafts) {
			if (!validDraft(sourceDraft)) return null
			for (let rowIndex = 0; rowIndex < sourceDraft.rowKeys.length; rowIndex++) {
				const rowKey = sourceDraft.rowKeys[rowIndex]!
				if (origins.has(rowKey) || this.sourceOwners.has(rowKey)) return null
				origins.set(rowKey, {
					seq: sourceSeq, rowIndex, lane: sourceDraft.lane, route: sourceDraft.route,
					draftIndex, pinned: sourceDraft.regroupable === false
				})
			}
			sourceSeq++
			draftIndex++
		}

		const seen = new Set<string>()
		const fragments = new Set<string>()
		const partsByAnchor = new Map<string, Set<number>>()
		const placements: Array<{ draft: SubmissionDraft<T>; seq: number; tieOrder: number; partOrder: number; grouped: boolean }> = []
		for (const draft of drafts) {
			if (!validDraft(draft)) return null
			const contributors = new Set<number>()
			let pinned = false
			let earliest: SourceOrigin | null = null
			for (const rowKey of draft.rowKeys) {
				const origin = origins.get(rowKey)
				if (origin === undefined || seen.has(rowKey) || origin.lane !== draft.lane || origin.route !== draft.route) return null
				seen.add(rowKey)
				contributors.add(origin.draftIndex)
				pinned = pinned || origin.pinned
				if (earliest === null || origin.seq < earliest.seq || (origin.seq === earliest.seq && origin.rowIndex < earliest.rowIndex)) {
					earliest = { seq: origin.seq, rowIndex: origin.rowIndex }
				}
			}
			if (earliest === null) return null
			if (pinned || draft.regroupable === false) {
				// A non-regroupable source re-enters only as its own untouched original draft: never merged, split or unmarked.
				if (!pinned || draft.regroupable !== false || draft.regroupOrder !== undefined || contributors.size !== 1) return null
				const onlyDraft = [...contributors][0]!
				if (!sameKeys(sourceDrafts[onlyDraft]!.rowKeys, draft.rowKeys)) return null
			}
			let placement: { seq: number; tieOrder: number; partOrder: number } = { seq: earliest.seq, tieOrder: earliest.rowIndex, partOrder: 0 }
			let grouped = false
			if (draft.regroupOrder !== undefined) {
				const order = draft.regroupOrder
				if (!Number.isSafeInteger(order.anchorSlotId) || !Number.isSafeInteger(order.anchorRow) || order.anchorRow < 0 ||
					!Number.isSafeInteger(order.part) || order.part < 0 || typeof order.anchorSourceKey !== 'string' || order.anchorSourceKey.length === 0) return null
				const anchor = origins.get(order.anchorSourceKey)
				if (anchor === undefined || anchor.lane !== draft.lane || anchor.route !== draft.route || anchor.rowIndex !== order.anchorRow) return null
				if (!fragmentPlacesAnchor(draft.rowKeys, order.anchorSourceKey, order.part)) return null
				const fragment = `${order.anchorSourceKey}\u0000${order.part}`
				if (fragments.has(fragment)) return null
				fragments.add(fragment)
				const parts = partsByAnchor.get(order.anchorSourceKey) ?? new Set<number>()
				parts.add(order.part)
				partsByAnchor.set(order.anchorSourceKey, parts)
				placement = { seq: anchor.seq, tieOrder: anchor.rowIndex, partOrder: order.part }
				grouped = true
			}
			placements.push({ draft, ...placement, grouped })
		}
		if (seen.size !== origins.size || !partsContiguous(partsByAnchor)) return null

		for (const [rowKey, origin] of origins) {
			this.sourceOrigins.set(rowKey, { seq: origin.seq, rowIndex: origin.rowIndex })
		}
		this.nextSeq = sourceSeq
		const ids: SlotId[] = []
		for (const placement of placements) {
			const id = this.nextSlotId++
			const storedDraft = copyDraft(placement.draft)
			const slot: Slot<T> = {
				id, seq: placement.seq, tieOrder: placement.tieOrder, partOrder: placement.partOrder,
				draft: storedDraft, rowKeys: [...storedDraft.rowKeys], key: undefined, phase: 'draft', attempt: 0,
				handed: false, protected: false, leaseId: null, preparingFrom: null
			}
			this.slots.set(id, slot)
			for (const rowKey of slot.rowKeys) {
				this.sourceOwners.set(rowKey, id)
				this.setGroupOrder(rowKey, placement.grouped ? { seq: placement.seq, rowIndex: placement.tieOrder } : null)
			}
			ids.push(id)
		}
		this.mutationVersion++
		this.refreshCurrentPressure(nowMs)
		return ids
	}

	beginRound(): RoundId {
		if (this.activeLease !== null) return this.activeLease.roundId ?? 0
		this.rounds.clear()
		const id = this.nextRoundId++
		const candidates = [...this.slots.values()].sort(compareSlots).map((slot) => slot.id)
		this.rounds.set(id, { candidates, attempted: new Set(), yieldIndex: null, tailIds: null, tailCursor: 0 })
		return id
	}

	pumpOne(roundId: RoundId): OfferLease<T> | null {
		if (this.activeLease !== null) return null
		const round = this.rounds.get(roundId)
		if (round === undefined) return null
		if (round.yieldIndex !== null) return this.pumpTailPreparation(roundId, round)

		for (const id of round.candidates) {
			const slot = this.slots.get(id)
			if (slot === undefined || round.attempted.has(id)) continue
			const eligible = slot.phase === 'draft' || slot.phase === 'ready' || (slot.phase === 'price_wait' && slot.key === undefined)
			if (!eligible) continue
			round.attempted.add(id)
			return this.leaseSlotForRound(slot, roundId, 'ordinary', true)
		}
		this.rounds.delete(roundId)
		return null
	}

	bind(lease: OfferLease<T>, key: SubmissionKey): void {
		if (this.activeLease === lease && !lease.postable && lease.kind === 'tail_prepare') throw new Error('POOL_PREPARATION_ONLY')
		const slot = this.leaseSlot(lease)
		if (slot === null || !lease.postable || this.postLeftLease === lease || (lease.kind !== 'ordinary' && lease.kind !== 'probe_obligation')) throw new Error('POOL_STALE_LEASE')
		if (slot.draft.lane !== key.lane) throw new Error('POOL_KEY_LANE_MISMATCH')
		const identity = identityOf(key)
		const ownerId = this.boundOwners.get(identity)
		if (ownerId !== undefined && ownerId !== slot.id) {
			const owner = this.slots.get(ownerId)
			if (owner?.key !== undefined && !sameKey(owner.key, key)) throw new Error('POOL_KEY_FINGERPRINT_CONFLICT')
			throw new Error('POOL_KEY_ALREADY_OWNED')
		}
		if (slot.key !== undefined && !sameKey(slot.key, key)) throw new Error('POOL_KEY_FINGERPRINT_CONFLICT')
		slot.key = { ...key }
		slot.phase = 'bound'
		this.boundOwners.set(identity, slot.id)
		this.mutationVersion++
	}

	markPostLeaving(lease: OfferLease<T>): void {
		if (this.activeLease !== lease || !lease.postable || lease.kind === 'tail_prepare') throw new Error('POOL_STALE_LEASE')
		if (lease.kind === 'probe_readonly') throw new Error('POOL_PROBE_READ_ONLY')
		if (this.postLeftLease === lease) throw new Error('POOL_POST_ALREADY_LEFT')
		const slot = this.leaseSlot(lease)
		if (slot === null) throw new Error('POOL_STALE_LEASE')
		if (slot.key === undefined) throw new Error('POOL_UNBOUND_POST')
		if (slot.phase !== 'preparing' && slot.phase !== 'bound') throw new Error('POOL_NOT_PREPARED')
		slot.phase = 'posting'
		slot.handed = true
		this.postLeftLease = lease
		this.mutationVersion++
	}

	finish(lease: OfferLease<T>, outcome: PoolOfferOutcome, nowMs: number): void {
		if (this.activeLease !== lease) return
		const slot = lease.slotId === null ? undefined : this.slots.get(lease.slotId)
		if (lease.kind === 'probe_readonly') {
			if (outcome !== 'probe_complete' || this.postLeftLease === lease) throw new Error('POOL_PROBE_READ_ONLY')
		} else if (outcome === 'probe_complete') {
			throw new Error('POOL_INVALID_PROBE_FINISH')
		} else if (outcome === 'prepared') {
			if (lease.kind !== 'tail_prepare' || slot === undefined || slot.handed || this.postLeftLease === lease) throw new Error('POOL_INVALID_PREPARE_FINISH')
		} else if (outcome === 'yield_head') {
			// A keyed ordinary retry may yield on price before its own POST: its key, position and historical obligation stay.
			if (lease.kind !== 'ordinary' || slot === undefined || this.postLeftLease === lease) throw new Error('POOL_INVALID_PRICE_YIELD')
		} else if (outcome === 'failed_before_post') {
			if (this.postLeftLease === lease) throw new Error('POOL_POST_ALREADY_LEFT')
		} else if (outcome === 'price_wait' || outcome === 'accepted' || outcome === 'uncertain' || outcome === 'transport_timeout') {
			if (this.postLeftLease !== lease) throw new Error('POOL_NOT_HANDED_THIS_ATTEMPT')
		}

		if (slot !== undefined) {
			slot.leaseId = null
			if (outcome === 'prepared') {
				slot.phase = slot.preparingFrom ?? 'draft'
				slot.preparingFrom = null
			} else {
				slot.preparingFrom = null
				switch (outcome) {
					case 'accepted':
					case 'uncertain':
					case 'transport_timeout': slot.phase = 'observing'; break
					case 'busy': slot.phase = slot.key === undefined ? 'draft' : 'ready'; break
					case 'price_wait': slot.phase = 'price_wait'; break
					case 'yield_head': slot.phase = 'price_wait'; break
					case 'failed_before_post': slot.phase = slot.key === undefined ? 'draft' : 'ready'; break
				}
			}
		}

		if (outcome === 'yield_head' && lease.roundId !== null) {
			const round = this.rounds.get(lease.roundId)
			if (round !== undefined && slot !== undefined) {
				const index = round.candidates.indexOf(slot.id)
				if (index >= 0) {
					round.yieldIndex = index
					round.tailIds = round.candidates.slice(index + 1)
					round.tailCursor = 0
				}
			}
		}
		this.activeLease = null
		this.postLeftLease = null
		this.mutationVersion++
		this.refreshCurrentPressure(nowMs)
	}

	tryProbe(key: SubmissionKey, obligation?: SubmissionDraft<T>, nowMs = 0): OfferLease<T> | null {
		if (this.activeLease !== null) return null
		if (obligation !== undefined && (obligation.lane !== key.lane || obligation.contentFingerprint !== key.fingerprint)) return null
		const identity = identityOf(key)
		let slot: Slot<T> | undefined
		if (obligation !== undefined) {
			const ownerId = this.boundOwners.get(identity)
			if (ownerId !== undefined) {
				slot = this.slots.get(ownerId)
				if (slot?.key === undefined || !sameKey(slot.key, key)) return null
				if (slot.rowKeys.length === 0) {
					if (!this.attachDraftToSlot(slot, obligation, nowMs)) return null
					this.mutationVersion++
				}
				if (slot.draft.lane !== obligation.lane || slot.draft.route !== obligation.route || !sameKeys(slot.rowKeys, obligation.rowKeys)) return null
			} else {
				if (!validDraft(obligation) || obligation.rowKeys.some((rowKey) => this.sourceOwners.has(rowKey))) return null
				const id = this.nextSlotId++
				const seq = this.nextSeq++
				const stored = copyDraft(obligation)
				slot = {
					id, seq, tieOrder: 0, partOrder: 0, draft: stored, rowKeys: [...stored.rowKeys], key: { ...key },
					phase: 'preparing', attempt: 0, handed: false, protected: true, leaseId: null, preparingFrom: null
				}
				this.slots.set(id, slot)
				this.boundOwners.set(identity, id)
				stored.rowKeys.forEach((rowKey, rowIndex) => {
					this.sourceOwners.set(rowKey, id)
					this.sourceOrigins.set(rowKey, { seq, rowIndex })
				})
				this.mutationVersion++
				this.refreshCurrentPressure(nowMs)
			}
			slot.protected = true
		}

		const lease: OfferLease<T> = {
			id: this.nextLeaseId++, attempt: slot === undefined ? 1 : ++slot.attempt,
			slotId: slot?.id ?? null, draft: slot?.draft ?? null, key: { ...key }, probe: true,
			postable: slot !== undefined, kind: slot === undefined ? 'probe_readonly' : 'probe_obligation', roundId: null
		}
		if (slot !== undefined) {
			slot.phase = 'preparing'
			slot.leaseId = lease.id
		}
		this.activeLease = lease
		return lease
	}

	trackOutstanding(key: SubmissionKey, nowMs: number): void {
		const identity = identityOf(key)
		const ownerId = this.boundOwners.get(identity)
		if (ownerId !== undefined) {
			const owner = this.slots.get(ownerId)
			if (owner?.key !== undefined && !sameKey(owner.key, key)) throw new Error('POOL_KEY_FINGERPRINT_CONFLICT')
			return
		}
		const id = this.nextSlotId++
		const seq = this.nextSeq++
		const draft: SubmissionDraft<T> = { lane: key.lane, route: '', rowKeys: [], data: undefined as T }
		const slot: Slot<T> = {
			id, seq, tieOrder: 0, partOrder: 0, draft, rowKeys: [], key: { ...key }, phase: 'observing',
			attempt: 0, handed: true, protected: false, leaseId: null, preparingFrom: null
		}
		this.slots.set(id, slot)
		this.boundOwners.set(identity, id)
		this.mutationVersion++
		this.refreshCurrentPressure(nowMs)
	}

	/** Attach verified payload and source ownership to the already-registered key-only slot. */
	hydrateOutstanding(key: SubmissionKey, draft: SubmissionDraft<T>, nowMs: number): boolean {
		const id = this.boundOwners.get(identityOf(key))
		if (id === undefined) return false
		const slot = this.slots.get(id)
		if (slot === undefined || slot.key === undefined || !sameKey(slot.key, key) || slot.rowKeys.length !== 0 || slot.leaseId !== null) return false
		if (!this.attachDraftToSlot(slot, draft, nowMs)) return false
		this.mutationVersion++
		this.refreshCurrentPressure(nowMs)
		return true
	}

	requestReoffer(key: SubmissionKey, permit: SameKeyPermit, nowMs: number): boolean {
		if (permit === 'trusted_missing') return false
		const id = this.boundOwners.get(identityOf(key))
		if (id === undefined) return false
		const slot = this.slots.get(id)
		if (slot === undefined || slot.key === undefined || !sameKey(slot.key, key) || slot.rowKeys.length === 0) return false
		if (slot.leaseId !== null || this.activeLease?.slotId === slot.id) return false
		if (slot.phase !== 'observing' && slot.phase !== 'price_wait') return false
		slot.phase = 'ready'
		this.rounds.clear()
		this.mutationVersion++
		this.refreshCurrentPressure(nowMs)
		return true
	}

	resumePriceYield(slotId: SlotId): boolean {
		const slot = this.slots.get(slotId)
		if (slot === undefined || slot.key !== undefined || slot.phase !== 'price_wait' || slot.leaseId !== null) return false
		slot.phase = 'draft'
		this.mutationVersion++
		return true
	}

	observeTerminal(key: SubmissionKey, nowMs: number): boolean {
		const id = this.boundOwners.get(identityOf(key))
		if (id === undefined) return false
		const slot = this.slots.get(id)
		if (slot === undefined || slot.key === undefined || !sameKey(slot.key, key)) return false
		if (slot.leaseId !== null || this.activeLease?.slotId === slot.id) return false
		this.removeSlot(slot, true)
		this.mutationVersion++
		this.refreshCurrentPressure(nowMs)
		return true
	}

	/**
	 * Fault clearing. Never-handed work is removed. Protected obligation slots keep their key, payload, sources and
	 * historical obligation, but every unposted ordinary ticket and pending ordinary grant is revoked. A POST that has
	 * already left and a live probe keep their lease.
	 */
	clearNeverHanded(nowMs: number): void {
		let changed = false
		for (const slot of [...this.slots.values()]) {
			if (!slot.protected && !slot.handed) {
				this.removeSlot(slot, true)
				changed = true
				continue
			}
			const active = this.activeLease !== null && this.activeLease.slotId === slot.id ? this.activeLease : null
			if (active !== null && (this.postLeftLease === active || active.kind === 'probe_obligation')) continue
			if (slot.leaseId === null && slot.phase !== 'ready' && slot.phase !== 'price_wait') continue
			slot.leaseId = null
			slot.phase = 'observing'
			slot.preparingFrom = null
			if (active !== null) {
				this.activeLease = null
				this.postLeftLease = null
			}
			changed = true
		}
		if (changed) {
			this.rounds.clear()
			this.mutationVersion++
			this.refreshCurrentPressure(nowMs)
		}
	}

	depth(): number {
		return this.slots.size
	}

	pauseState(): PoolPauseState {
		return { ...this.pressure }
	}

	tick(nowMs: number): void {
		if (!this.pressure.paused || this.pressure.nextAlertAtMs === null) return
		if (nowMs < this.pressure.nextAlertAtMs) return
		this.notices.push('still_paused')
		this.pressure = { ...this.pressure, nextAlertAtMs: nowMs + ALERT_INTERVAL_MS }
	}

	takeNotices(): readonly PoolNotice[] {
		const notices = [...this.notices]
		this.notices.length = 0
		return notices
	}

	snapshotUnbound(): UnboundSnapshot<T> {
		const ordered = [...this.slots.values()].sort(compareSlots)
		const entries = ordered
			.filter((slot) => slot.phase === 'draft' && slot.key === undefined && !slot.handed && slot.leaseId === null && slot.draft.regroupable !== false)
			.map((slot) => ({ slotId: slot.id, seq: slot.seq, draft: copyDraft(slot.draft) }))
		const deferred = ordered
			.filter((slot) => slot.key === undefined && !slot.handed && slot.draft.regroupable !== false && (slot.leaseId !== null || slot.phase === 'price_wait'))
			.map((slot) => ({ slotId: slot.id, seq: slot.seq, draft: copyDraft(slot.draft) }))
		return { version: this.mutationVersion, depth: this.depth(), ownerToken: this.ownerToken, entries, deferred }
	}

	replaceUnbound(snapshot: UnboundSnapshot<T>, plan: readonly SubmissionDraft<T>[], nowMs: number): boolean {
		if (snapshot.ownerToken !== this.ownerToken || snapshot.version !== this.mutationVersion || snapshot.depth !== this.depth()) return false
		const liveEntries = this.snapshotUnbound().entries
		if (!this.snapshotMatchesLive(snapshot.entries, liveEntries)) return false

		const liveById = new Map<SlotId, Slot<T>>()
		for (const entry of liveEntries) {
			const slot = this.slots.get(entry.slotId)
			if (slot === undefined || slot.phase !== 'draft' || slot.key !== undefined || slot.handed || slot.leaseId !== null || slot.draft.regroupable === false) return false
			liveById.set(slot.id, slot)
		}

		const sources = new Map<string, { lane: SubmissionLane; route: string; owner: Slot<T>; origin: SourceOrigin }>()
		for (const slot of liveById.values()) {
			for (const rowKey of slot.rowKeys) {
				const origin = this.sourceOrigins.get(rowKey)
				if (this.sourceOwners.get(rowKey) !== slot.id || origin === undefined || sources.has(rowKey)) return false
				sources.set(rowKey, { lane: slot.draft.lane, route: slot.draft.route, owner: slot, origin })
			}
		}

		const seen = new Set<string>()
		const fragments = new Set<string>()
		const partsByAnchor = new Map<string, Set<number>>()
		const replacements: Array<{ draft: SubmissionDraft<T>; seq: number; tieOrder: number; partOrder: number; grouped: boolean }> = []
		for (const draft of plan) {
			if (!validDraft(draft) || draft.regroupable === false) return false
			let fallback: SourceOrigin | null = null
			for (const rowKey of draft.rowKeys) {
				const source = sources.get(rowKey)
				if (source === undefined || seen.has(rowKey) || source.lane !== draft.lane || source.route !== draft.route) return false
				seen.add(rowKey)
				if (fallback === null || source.origin.seq < fallback.seq || (source.origin.seq === fallback.seq && source.origin.rowIndex < fallback.rowIndex)) fallback = source.origin
			}
			if (fallback === null) return false
			let placement = { seq: fallback.seq, tieOrder: fallback.rowIndex, partOrder: 0 }
			let grouped = false
			if (draft.regroupOrder !== undefined) {
				const order = draft.regroupOrder
				if (!Number.isSafeInteger(order.anchorSlotId) || !Number.isSafeInteger(order.anchorRow) || order.anchorRow < 0 ||
					!Number.isSafeInteger(order.part) || order.part < 0 || typeof order.anchorSourceKey !== 'string' || order.anchorSourceKey.length === 0) return false
				const anchor = liveById.get(order.anchorSlotId)
				const source = sources.get(order.anchorSourceKey)
				// The live gas-group position wins, so a fragment keeps its place after the group's first source was handed.
				const position = this.groupOrders.get(order.anchorSourceKey) ?? source?.origin
				if (anchor === undefined || source === undefined || position === undefined || source.owner !== anchor ||
					anchor.rowKeys[order.anchorRow] !== order.anchorSourceKey ||
					anchor.draft.lane !== draft.lane || anchor.draft.route !== draft.route ||
					!fragmentPlacesAnchor(draft.rowKeys, order.anchorSourceKey, order.part)) return false
				const fragment = `${order.anchorSourceKey}\u0000${order.part}`
				if (fragments.has(fragment)) return false
				fragments.add(fragment)
				const parts = partsByAnchor.get(order.anchorSourceKey) ?? new Set<number>()
				parts.add(order.part)
				partsByAnchor.set(order.anchorSourceKey, parts)
				placement = { seq: position.seq, tieOrder: position.rowIndex, partOrder: order.part }
				grouped = true
			}
			replacements.push({ draft, ...placement, grouped })
		}
		if (seen.size !== sources.size || !partsContiguous(partsByAnchor)) return false

		for (const slot of liveById.values()) this.removeSlot(slot, false)
		for (const replacement of replacements) {
			const id = this.nextSlotId++
			const storedDraft = copyDraft(replacement.draft)
			const slot: Slot<T> = {
				id, seq: replacement.seq, tieOrder: replacement.tieOrder, partOrder: replacement.partOrder,
				draft: storedDraft, rowKeys: [...storedDraft.rowKeys], key: undefined, phase: 'draft', attempt: 0,
				handed: false, protected: false, leaseId: null, preparingFrom: null
			}
			this.slots.set(id, slot)
			for (const rowKey of slot.rowKeys) {
				this.sourceOwners.set(rowKey, id)
				this.setGroupOrder(rowKey, replacement.grouped ? { seq: replacement.seq, rowIndex: replacement.tieOrder } : null)
			}
		}
		this.rounds.clear()
		this.mutationVersion++
		this.refreshCurrentPressure(nowMs)
		return true
	}

	private pumpTailPreparation(roundId: RoundId, round: Round): OfferLease<T> | null {
		const tail = round.tailIds ?? []
		while (round.tailCursor < tail.length) {
			const id = tail[round.tailCursor++]!
			const slot = this.slots.get(id)
			if (slot === undefined || round.attempted.has(id)) continue
			if (slot.phase !== 'draft' && slot.phase !== 'ready') continue
			if (slot.key !== undefined || slot.handed || slot.draft.regroupable === false || slot.leaseId !== null) continue
			round.attempted.add(id)
			slot.preparingFrom = slot.phase
			return this.leaseSlotForRound(slot, roundId, 'tail_prepare', false)
		}
		this.rounds.delete(roundId)
		return null
	}

	private leaseSlotForRound(slot: Slot<T>, roundId: RoundId, kind: 'ordinary' | 'tail_prepare', postable: boolean): OfferLease<T> {
		slot.preparingFrom = kind === 'tail_prepare' ? slot.phase : null
		slot.phase = 'preparing'
		const lease: OfferLease<T> = {
			id: this.nextLeaseId++, attempt: ++slot.attempt, slotId: slot.id, draft: slot.draft,
			key: slot.key ?? null, probe: false, postable, kind, roundId
		}
		slot.leaseId = lease.id
		this.activeLease = lease
		this.mutationVersion++
		return lease
	}

	private leaseSlot(lease: OfferLease<T>): Slot<T> | null {
		if (this.activeLease !== lease || lease.slotId === null) return null
		const slot = this.slots.get(lease.slotId)
		if (slot === undefined || slot.leaseId !== lease.id || slot.attempt !== lease.attempt) return null
		return slot
	}

	private attachDraftToSlot(slot: Slot<T>, draft: SubmissionDraft<T>, nowMs: number): boolean {
		if (!validDraft(draft) || slot.key === undefined || slot.key.lane !== draft.lane || draft.contentFingerprint !== slot.key.fingerprint || draft.rowKeys.some((rowKey) => this.sourceOwners.has(rowKey))) return false
		slot.draft = copyDraft(draft)
		slot.rowKeys = [...draft.rowKeys]
		slot.phase = 'observing'
		slot.handed = true
		draft.rowKeys.forEach((rowKey, rowIndex) => {
			this.sourceOwners.set(rowKey, slot.id)
			this.sourceOrigins.set(rowKey, { seq: slot.seq, rowIndex })
		})
		this.refreshCurrentPressure(nowMs)
		return true
	}

	private snapshotMatchesLive(snapshot: readonly UnboundSnapshotEntry<T>[], live: readonly UnboundSnapshotEntry<T>[]): boolean {
		if (snapshot.length !== live.length) return false
		const liveById = new Map(live.map((entry) => [entry.slotId, entry]))
		const seen = new Set<SlotId>()
		for (const entry of snapshot) {
			const current = liveById.get(entry.slotId)
			if (current === undefined || seen.has(entry.slotId) || entry.seq !== current.seq) return false
			seen.add(entry.slotId)
			if (entry.draft.data !== current.draft.data || entry.draft.lane !== current.draft.lane || entry.draft.route !== current.draft.route || entry.draft.contentFingerprint !== current.draft.contentFingerprint || entry.draft.regroupable !== current.draft.regroupable) return false
			if (!sameKeys(entry.draft.rowKeys, current.draft.rowKeys)) return false
			if (!sameOrder(entry.draft.regroupOrder, current.draft.regroupOrder)) return false
		}
		return seen.size === live.length
	}

	private setGroupOrder(rowKey: string, origin: SourceOrigin | null): void {
		if (origin === null) this.groupOrders.delete(rowKey)
		else this.groupOrders.set(rowKey, origin)
	}

	private removeSlot(slot: Slot<T>, clearOrigins: boolean): void {
		this.slots.delete(slot.id)
		for (const rowKey of slot.rowKeys) {
			if (this.sourceOwners.get(rowKey) === slot.id) this.sourceOwners.delete(rowKey)
			if (clearOrigins) {
				this.sourceOrigins.delete(rowKey)
				this.groupOrders.delete(rowKey)
			}
		}
		if (slot.key !== undefined) {
			const identity = identityOf(slot.key)
			if (this.boundOwners.get(identity) === slot.id) this.boundOwners.delete(identity)
		}
		if (this.activeLease?.slotId === slot.id) {
			this.activeLease = null
			this.postLeftLease = null
		}
	}

	private refreshCurrentPressure(nowMs: number): void {
		this.refreshPressure(this.pressureWatermark(), nowMs)
	}

	/** Slots that carry source rows or hold a lease. Key-only history slots are excluded; each slot counts once. */
	private pressureWatermark(): number {
		let count = 0
		for (const slot of this.slots.values()) if (slot.rowKeys.length > 0 || slot.leaseId !== null) count++
		return count
	}

	private refreshPressure(depth: number, nowMs: number): void {
		if (!this.pressure.paused && depth > 500) {
			this.pressure = { paused: true, epoch: this.pressure.epoch + 1, sinceMs: nowMs, nextAlertAtMs: nowMs + ALERT_INTERVAL_MS }
			this.notices.push('paused')
			return
		}
		if (this.pressure.paused && depth < 400) {
			this.pressure = { paused: false, epoch: this.pressure.epoch + 1, sinceMs: null, nextAlertAtMs: null }
			this.notices.push('resumed')
		}
	}
}

function sameOrder(a: RegroupOrder | undefined, b: RegroupOrder | undefined): boolean {
	if (a === undefined || b === undefined) return a === b
	return a.anchorSlotId === b.anchorSlotId && a.anchorRow === b.anchorRow && a.part === b.part && a.anchorSourceKey === b.anchorSourceKey
}
