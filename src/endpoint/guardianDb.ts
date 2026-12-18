import fs from 'node:fs'

/**
 * Unified Guardian store for the CL payout protocol.
 *
 * Maps a validator index (from the withdrawal bill) to its Guardian binding: guardianId and the current beneficiary.
 * Every answer is a Resolution. Anything that cannot be read with certainty is `unknown` with a reason, and the caller
 * must not pay, must not consume the event key, and must not treat it as an unbinding.
 *
 * The production store is FileGuardianStore (append-only JSONL, one line per commit, fsync before the commit is
 * reported as done). A torn last line, which is
 * what an interrupted commit leaves, is ignored and therefore not committed. Any other damage makes the store
 * unavailable: every resolution is then unknown(db_unavailable).
 */

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const HASH32_RE = /^0x[0-9a-fA-F]{64}$/

export type UnknownReason =
	| 'db_unavailable'
	| 'db_not_synced'
	| 'validator_pubkey_unknown'
	| 'zero_beneficiary'
	| 'stale_reverse_mapping'
	| 'binding_conflict'
	| 'malformed'
	/** Direct path (clDirectResolution.ts): the chain read failed or timed out. Retry, never paid. */
	| 'chain_read_failed'
	/** Direct path: the key was not prefetched, or its snapshot answer expired. Retry, never paid. */
	| 'not_prefetched'

export type Resolution =
	| { kind: 'bound'; guardianId: bigint; beneficiary: string }
	| { kind: 'validUnbound'; reason: 'unregistered_gid0' }
	| { kind: 'unknown'; reason: UnknownReason }

export interface BoundaryH {
	blockNumber: number
	blockHash: string
}

export interface ValidatorBinding {
	validatorIndex: number
	/** keccak256 of the validator pubkey, lowercase 0x-prefixed. */
	pubkeyHash: string
	/** 0 means the reverse mapping returned 0 at the snapshot or replay point. */
	guardianId: bigint
	/** Current holder of guardianId. Empty when guardianId is 0. */
	beneficiary: string
	/** True when the reverse mapping does not point back to this validator. */
	stale: boolean
}

export type GuardianChange = { kind: 'upsert'; binding: ValidatorBinding } | { kind: 'remove'; validatorIndex: number }

export interface GuardianStatus {
	H: BoundaryH | null
	/** The H snapshot is complete. Replay from H+1 may still be running. */
	snapshotComplete: boolean
	guardianCursor: number
	cursorHash: string
}

export interface GuardianCommit {
	/** Set on the first commit of a sync. Later commits must not change it. */
	H?: BoundaryH
	/** Set when the H snapshot has been fully applied. */
	snapshotComplete?: boolean
	changes: GuardianChange[]
	cursor: number
	cursorHash: string
}

export interface GuardianStore {
	resolve(validatorIndex: number, atBlock: number): Promise<Resolution>
	/**
	 * Raw binding for a validator index, or null when absent / store failure.
	 * Used by CL pay classification for in-list membership; does not change resolveIn kinds.
	 */
	peekBinding(validatorIndex: number): ValidatorBinding | null
	/**
	 * Resolution and binding for one validator, read in one synchronous step: both describe the same snapshot.
	 * Read-only: resolveIn's answer kinds and the library format are unchanged.
	 */
	resolveWithBinding(validatorIndex: number, atBlock: number): { resolution: Resolution; binding: ValidatorBinding | null }
	status(): GuardianStatus
	commit(batch: GuardianCommit): Promise<void>
}

interface State {
	H: BoundaryH | null
	snapshotComplete: boolean
	guardianCursor: number
	cursorHash: string
	bindings: Map<number, ValidatorBinding>
	/**
	 * Index for the binding_conflict check: non-zero guardianId -> validator indices whose binding currently carries it.
	 * applyCommit keeps it in step with bindings, so resolving one validator never scans the others.
	 */
	holders: Map<bigint, Set<number>>
}

function emptyState(): State {
	return { H: null, snapshotComplete: false, guardianCursor: -1, cursorHash: '', bindings: new Map(), holders: new Map() }
}

function validateBinding(b: ValidatorBinding): boolean {
	if (!Number.isSafeInteger(b.validatorIndex) || b.validatorIndex < 0) return false
	if (!HASH32_RE.test(b.pubkeyHash)) return false
	if (typeof b.guardianId !== 'bigint' || b.guardianId < 0n) return false
	if (typeof b.stale !== 'boolean') return false
	if (b.guardianId === 0n) return b.beneficiary === ''
	return ADDRESS_RE.test(b.beneficiary)
}

function validateChanges(changes: GuardianChange[]): void {
	for (const c of changes) {
		if (c.kind === 'upsert') {
			if (!validateBinding(c.binding)) throw new Error('GUARDIAN_BINDING_MALFORMED')
		} else if (c.kind === 'remove') {
			if (!Number.isSafeInteger(c.validatorIndex) || c.validatorIndex < 0) throw new Error('GUARDIAN_CHANGE_MALFORMED')
		} else {
			throw new Error('GUARDIAN_CHANGE_MALFORMED')
		}
	}
}

/** Applies a commit to a state copy and returns it. Throws on a rule break, and the caller keeps the old state. */
function applyCommit(prev: State, batch: GuardianCommit): State {
	if (!Number.isSafeInteger(batch.cursor) || batch.cursor < 0) throw new Error('GUARDIAN_CURSOR_INVALID')
	if (!HASH32_RE.test(batch.cursorHash)) throw new Error('GUARDIAN_CURSOR_HASH_INVALID')
	if (batch.cursor < prev.guardianCursor) throw new Error('GUARDIAN_CURSOR_REGRESSED')
	validateChanges(batch.changes)
	let H = prev.H
	if (batch.H !== undefined) {
		if (prev.H !== null && (prev.H.blockNumber !== batch.H.blockNumber || prev.H.blockHash.toLowerCase() !== batch.H.blockHash.toLowerCase())) {
			throw new Error('GUARDIAN_H_CHANGED')
		}
		if (!Number.isSafeInteger(batch.H.blockNumber) || batch.H.blockNumber < 0 || !HASH32_RE.test(batch.H.blockHash)) {
			throw new Error('GUARDIAN_H_INVALID')
		}
		H = { blockNumber: batch.H.blockNumber, blockHash: batch.H.blockHash.toLowerCase() }
	}
	const bindings = new Map(prev.bindings)
	// Copy-on-write: a holder set is copied once per commit, and only when this commit changes it.
	const holders = new Map(prev.holders)
	const ownedGids = new Set<bigint>()
	const ownHolders = (gid: bigint): Set<number> => {
		const cur = holders.get(gid)
		if (cur && ownedGids.has(gid)) return cur
		const next = new Set<number>(cur ?? [])
		holders.set(gid, next)
		ownedGids.add(gid)
		return next
	}
	const drop = (b: ValidatorBinding): void => {
		if (b.guardianId === 0n) return
		const set = ownHolders(b.guardianId)
		set.delete(b.validatorIndex)
		if (set.size === 0) holders.delete(b.guardianId)
	}
	const add = (b: ValidatorBinding): void => {
		if (b.guardianId !== 0n) ownHolders(b.guardianId).add(b.validatorIndex)
	}
	for (const c of batch.changes) {
		const index = c.kind === 'upsert' ? c.binding.validatorIndex : c.validatorIndex
		const old = bindings.get(index)
		if (old) drop(old)
		if (c.kind === 'upsert') {
			const next = { ...c.binding }
			bindings.set(index, next)
			add(next)
		} else {
			bindings.delete(index)
		}
	}
	return {
		H,
		snapshotComplete: batch.snapshotComplete ?? prev.snapshotComplete,
		guardianCursor: batch.cursor,
		cursorHash: batch.cursorHash.toLowerCase(),
		bindings,
		holders,
	}
}

/**
 * The guardian ids whose binding or chain answer may have changed, kept in this process only (the library file
 * format is unchanged). A commit records the old and the new guardian id of every change it applies. The follow records the ids of
 * the events it decodes: an event can change active or the beneficiary with no binding change. A reopen after a failed commit
 * records every id, because the file may hold a commit this process did not apply. The reporter takes the journal in a pass.
 */
let changedGuardianIds = new Set<string>()
let changedGuardianAll = false

/** Records guardian ids as changed. Id 0 (unregistered) has no chain answer to refresh and is not recorded. */
export function recordGuardianIdsChanged(gids: Iterable<bigint>): void {
	for (const g of gids) if (g !== 0n) changedGuardianIds.add(g.toString())
}

/** Records that every guardian id must be treated as changed (used after a reopen). */
export function recordAllGuardianIdsChanged(): void {
	changedGuardianAll = true
}

/** Takes and clears the journal. `all` means every cached id must be treated as changed. */
export function takeChangedGuardianIds(): { gids: string[]; all: boolean } {
	const out = { gids: [...changedGuardianIds], all: changedGuardianAll }
	changedGuardianIds = new Set<string>()
	changedGuardianAll = false
	return out
}

/** The old and the new guardian id of each change, read against the state before the commit is applied. */
function guardianIdsTouchedBy(prev: State, changes: readonly GuardianChange[]): bigint[] {
	const gids: bigint[] = []
	for (const c of changes) {
		const index = c.kind === 'upsert' ? c.binding.validatorIndex : c.validatorIndex
		const old = prev.bindings.get(index)
		if (old) gids.push(old.guardianId)
		if (c.kind === 'upsert') gids.push(c.binding.guardianId)
	}
	return gids
}

function resolveIn(state: State, failure: string | null, validatorIndex: number, atBlock: number): Resolution {
	if (failure !== null) return { kind: 'unknown', reason: 'db_unavailable' }
	if (!Number.isSafeInteger(validatorIndex) || validatorIndex < 0 || !Number.isSafeInteger(atBlock) || atBlock < 0) {
		return { kind: 'unknown', reason: 'malformed' }
	}
	if (state.H === null || !state.snapshotComplete || atBlock > state.guardianCursor) {
		return { kind: 'unknown', reason: 'db_not_synced' }
	}
	const b = state.bindings.get(validatorIndex)
	if (!b) return { kind: 'unknown', reason: 'validator_pubkey_unknown' }
	if (!validateBinding(b)) return { kind: 'unknown', reason: 'malformed' }
	if (b.stale) return { kind: 'unknown', reason: 'stale_reverse_mapping' }
	if (b.guardianId === 0n) return { kind: 'validUnbound', reason: 'unregistered_gid0' }
	if (b.beneficiary.toLowerCase() === ZERO_ADDRESS) return { kind: 'unknown', reason: 'zero_beneficiary' }
	// b itself is in its holder set, so a second member means another validator claims the same guardianId.
	const claimants = state.holders.get(b.guardianId)
	if (claimants && claimants.size > 1) return { kind: 'unknown', reason: 'binding_conflict' }
	return { kind: 'bound', guardianId: b.guardianId, beneficiary: b.beneficiary.toLowerCase() }
}

function statusOf(state: State): GuardianStatus {
	return {
		H: state.H ? { ...state.H } : null,
		snapshotComplete: state.snapshotComplete,
		guardianCursor: state.guardianCursor,
		cursorHash: state.cursorHash,
	}
}


interface StoredLine {
	v: 1
	H: { blockNumber: number; blockHash: string } | null
	snapshotComplete: boolean | null
	cursor: number
	cursorHash: string
	changes: Array<
		| { kind: 'upsert'; binding: { validatorIndex: number; pubkeyHash: string; guardianId: string; beneficiary: string; stale: boolean } }
		| { kind: 'remove'; validatorIndex: number }
	>
}

function encodeCommit(batch: GuardianCommit): StoredLine {
	return {
		v: 1,
		H: batch.H ? { blockNumber: batch.H.blockNumber, blockHash: batch.H.blockHash.toLowerCase() } : null,
		snapshotComplete: batch.snapshotComplete ?? null,
		cursor: batch.cursor,
		cursorHash: batch.cursorHash.toLowerCase(),
		changes: batch.changes.map((c) =>
			c.kind === 'upsert'
				? {
						kind: 'upsert' as const,
						binding: {
							validatorIndex: c.binding.validatorIndex,
							pubkeyHash: c.binding.pubkeyHash.toLowerCase(),
							guardianId: c.binding.guardianId.toString(10),
							beneficiary: c.binding.beneficiary.toLowerCase(),
							stale: c.binding.stale,
						},
					}
				: { kind: 'remove' as const, validatorIndex: c.validatorIndex }
		),
	}
}

function decodeCommit(line: StoredLine): GuardianCommit {
	if (line.v !== 1) throw new Error('GUARDIAN_LINE_VERSION')
	const changes: GuardianChange[] = line.changes.map((c) => {
		if (c.kind === 'upsert') {
			if (!/^\d+$/.test(c.binding.guardianId)) throw new Error('GUARDIAN_LINE_MALFORMED')
			return {
				kind: 'upsert' as const,
				binding: {
					validatorIndex: c.binding.validatorIndex,
					pubkeyHash: c.binding.pubkeyHash,
					guardianId: BigInt(c.binding.guardianId),
					beneficiary: c.binding.beneficiary,
					stale: c.binding.stale,
				},
			}
		}
		return { kind: 'remove' as const, validatorIndex: c.validatorIndex }
	})
	const commit: GuardianCommit = {
		changes,
		cursor: line.cursor,
		cursorHash: line.cursorHash,
	}
	if (line.H) commit.H = { blockNumber: line.H.blockNumber, blockHash: line.H.blockHash }
	if (line.snapshotComplete !== null) commit.snapshotComplete = line.snapshotComplete
	return commit
}

let sharedStore: { file: string; store: FileGuardianStore } | null = null

/**
 * The one store instance per process and file. The reporter and the guardian sync both take their store from here, so a
 * commit made by one is seen by the other in the same process. Nobody else opens the file for reading or writing.
 */
export function getGuardianStoreInstance(file: string): FileGuardianStore {
	if (!sharedStore || sharedStore.file !== file) sharedStore = { file, store: FileGuardianStore.open(file) }
	return sharedStore.store
}

/**
 * Replaces this process's shared instance of the file with one read from disk. Used after a commit_failed: the line may or
 * may not have reached the file, so memory is rebuilt from the file (torn tail removed) before anything is decided.
 */
export function reopenGuardianStoreInstance(file: string): FileGuardianStore {
	const store = FileGuardianStore.open(file)
	sharedStore = { file, store }
	// The file may hold a commit this process did not apply, so every guardian id is treated as changed.
	recordAllGuardianIdsChanged()
	return store
}

/**
 * Append-only JSONL store. Each commit is one line, written and fsync'd before it is applied in memory.
 * Opening replays every complete line. A final line without a newline is a torn commit and is ignored.
 * Any other unreadable line makes the store unavailable rather than guessing.
 */
export class FileGuardianStore implements GuardianStore {
	private state: State = emptyState()
	private failure: string | null = null

	private constructor(private readonly filePath: string) {}

	static open(filePath: string): FileGuardianStore {
		const store = new FileGuardianStore(filePath)
		if (!fs.existsSync(filePath)) return store
		let text: string
		try {
			text = fs.readFileSync(filePath, 'utf8')
		} catch (e) {
			store.failure = `read: ${(e as Error).message}`
			return store
		}
		const parts = text.split('\n')
		const complete = parts.slice(0, -1)
		for (const [i, line] of complete.entries()) {
			try {
				store.state = applyCommit(store.state, decodeCommit(JSON.parse(line) as StoredLine))
			} catch (e) {
				store.failure = `line ${i + 1}: ${(e as Error).message}`
				store.state = emptyState()
				return store
			}
		}
		const torn = parts[parts.length - 1] ?? ''
		if (torn.length > 0) {
			// An interrupted commit: never committed. Remove it so the next append is not buried behind it.
			const keepBytes = Buffer.byteLength(complete.map((l) => l + '\n').join(''), 'utf8')
			try {
				fs.truncateSync(filePath, keepBytes)
			} catch (e) {
				store.failure = `truncate torn tail: ${(e as Error).message}`
				store.state = emptyState()
			}
		}
		return store
	}

	get unavailable(): string | null {
		return this.failure
	}

	async resolve(validatorIndex: number, atBlock: number): Promise<Resolution> {
		return resolveIn(this.state, this.failure, validatorIndex, atBlock)
	}

	peekBinding(validatorIndex: number): ValidatorBinding | null {
		if (this.failure !== null) return null
		const b = this.state.bindings.get(validatorIndex)
		return b ? { ...b } : null
	}

	resolveWithBinding(validatorIndex: number, atBlock: number): { resolution: Resolution; binding: ValidatorBinding | null } {
		// One synchronous step: both answers come from this.state and this.failure as they are at this instant.
		const resolution = resolveIn(this.state, this.failure, validatorIndex, atBlock)
		return { resolution, binding: this.peekBinding(validatorIndex) }
	}

	status(): GuardianStatus {
		return statusOf(this.state)
	}

	async commit(batch: GuardianCommit): Promise<void> {
		if (this.failure !== null) throw new Error('GUARDIAN_DB_UNAVAILABLE')
		const next = applyCommit(this.state, batch)
		const touched = guardianIdsTouchedBy(this.state, batch.changes)
		const bytes = Buffer.from(JSON.stringify(encodeCommit(batch)) + '\n', 'utf8')
		const fd = fs.openSync(this.filePath, 'a', 0o600)
		let before = -1
		try {
			before = fs.fstatSync(fd).size
			let off = 0
			while (off < bytes.length) off += fs.writeSync(fd, bytes, off, bytes.length - off)
			fs.fsyncSync(fd)
		} catch (e) {
			this.rollbackFailedCommit(fd, before, e as Error)
			throw e
		} finally {
			fs.closeSync(fd)
		}
		this.state = next
		recordGuardianIdsChanged(touched)
	}

	/**
	 * A commit that failed after its write began may have left bytes in the file. Cut the file back to its size before the
	 * commit and fsync the cut, so a later append never lands after a fragment. If the cut cannot be made, this instance is
	 * marked failed: it refuses further commits, and the file must be reopened, which reads the file as it is.
	 */
	private rollbackFailedCommit(fd: number, before: number, cause: Error): void {
		try {
			if (before < 0) throw new Error('size before the write is unknown')
			fs.ftruncateSync(fd, before)
			fs.fsyncSync(fd)
		} catch (e) {
			this.failure = `commit failed and the file could not be cut back (${cause.message}; ${(e as Error).message}); reopen required`
		}
	}
}
