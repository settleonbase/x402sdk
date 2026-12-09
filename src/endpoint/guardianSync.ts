import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Interface, keccak256, type Result } from 'ethers'
import { ZERO_ADDRESS, recordGuardianIdsChanged, type BoundaryH, type GuardianChange, type GuardianStore } from './guardianDb'
import { GUARDIAN_EVENT_TOPICS, decodeGuardianEvent, type GuardianEventDelta, type GuardianLog } from './guardianEvents'

/**
 * Guardian cold-start snapshot and incremental follow over HTTP.
 *
 * Only HTTP JSON-RPC and the Beacon REST API are used. No protocol upgrade of any kind.
 *
 * Invariants:
 * - Every read for one commit is pinned to one block (the boundary H for the snapshot, the window end for a
 *   follow window). The block hash is checked before and after the reads, so a reorg makes the commit fail.
 * - A commit writes the guardian bindings and the guardian cursor (with cursorHash) together, through
 *   GuardianStore.commit. A failure before the commit writes nothing. The cursor never moves on failure.
 * - Read failures, Beacon failures and mismatches are failures, never unbindings. A Beacon miss (null) leaves
 *   the existing binding untouched and is listed in `unindexed`.
 * - Events only name the guardian ids and pubkeys that may have changed. The state of those ids is re-read at
 *   the window end. A transfer-market change of an active validator emits NodeValidatorBeneficiaryUpdated and is
 *   followed. The only changes that emit no guardian-level event are market transfers of non-active or unregistered
 *   guardian ids (EVENT-CATALOG.md). reconcileGuardians (patrol) and refreshGuardian re-read the allocated ids
 *   (scope 'all') or the given ids at the persisted cursor and commit the differences. They never move the cursor.
 * - Staleness: a silent change (a market transfer of a non-active or unregistered guardian id) is not in any event.
 *   Until the next patrol or refresh, the store can hold the previous beneficiary. The recorded limitations, all bounded
 *   and all corrected by the next patrol or refresh (tests named "recorded limitation"):
 *   (1) A silent change after the last event window of its guardian id stays stale until the caller's next patrol.
 *   (2) A silent change in the same window as an event for another guardian id is not seen by that window. The window
 *       end re-reads only the guardian ids that have events in the window.
 *   (3) A read failure or a Beacon miss keeps the last known value.
 *   Mitigation: before it pays, the caller refreshes the guardian (refreshGuardian) or compares guardianIdBeneficiary
 *   on chain. The guarded payment contract also checks expectedBeneficiary and skips a row that does not match.
 * - Accepted windows. The reporter's pre-send recheck makes no chain read for an id
 *   with no journal entry, so the two windows below stand, and tests fix them:
 *   (a) event window: an event reaches the store when its window is followed. The follow reads up to the finalized head (confirmation depth
 *       GUARDIAN_CONFIRMATION_DEPTH = 0) on a timer of GUARDIAN_FOLLOW_TICK_MS (15 s). The gap is the finalized lag plus at most one tick.
 *   (b) silent window: a silent change reaches the store at the next full patrol, every GUARDIAN_PATROL_EVERY_MS (6 h). Its correction is
 *       journalled through the same commit, so the reporter reads the new answer after the patrol and not before.
 * - Operations that write one store (snapshot, follow, patrol, refresh) are serialized in this process. See Concurrency.
 *
 * H semantics:
 * - H is the boundary of the cold-start snapshot. It is persisted with the store and does not change for that DB file.
 * - A restart resumes from the persisted guardian cursor. It does not take a new snapshot.
 * - A different H is accepted only when the store's H is null (a fresh file). A store that holds an H refuses another one
 *   with boundary_changed, so a rebuild uses a new file. The caller switches readers after reconciliation.
 * - A second snapshot with the same H is skipped. A different H is refused with boundary_changed.
 *
 * Cadence: this module has no timers. The caller decides when to run follow and patrol.
 *
 * Reorg of the cursor block:
 * - There is no rollback. The guardian store keeps no undo log, so a bound change cannot be taken back by this module.
 * - The protection is confirmationDepth: only blocks below tip - confirmationDepth are applied. A persisted cursor block
 *   that is no longer canonical is detected by its hash and fails with cursor_hash_mismatch. The module then stops, and
 *   the caller decides what to do (see the test "a reorg of the persisted cursor block fails the follow").
 *
 * Two store instances on one file:
 * - The lock is keyed by the store instance. Two instances opened on the same file are not serialized against each
 *   other, so their commits can interleave. Callers must share one instance per file.
 *
 * Unindexed pubkeys (the Beacon has no index for them yet):
 * - They are not stored. GuardianStore keeps only indexed bindings, keyed by validatorIndex, with pubkey hashes, and
 *   it cannot list pubkeys. So no pending table exists.
 * - The patrol re-derives them from the chain on every run: each registered guardian id at the cursor gives its
 *   pubkey, and the project list (projectPubkeys) gives the rest. Every such pubkey is asked of the Beacon again.
 *   A pubkey indexed later is bound by that patrol. Until then resolve returns validator_pubkey_unknown, which fails
 *   closed.
 * - A patrol run reads each id in its scope once (scope 'all': every allocated id), and asks the Beacon in requests of
 *   BATCH pubkeys. Its cost is the same on every run, so no per-pubkey queue or backoff is needed. Its frequency is the
 *   caller's choice.
 * - Coverage ends where the chain and the project list end. A pubkey that is neither registered nor in the project list
 *   is not tracked, and it stays fail-closed.
 * - Recorded limitation (not fixed): a pubkey that is replaced after its exit is queried by every window that affects its
 *   guardian id while it is the current pubkey (the exit window included), and once more by the window that replaces it,
 *   as the old pubkey. No patrol queries it after the replacement. If the Beacon misses it in the replacing window, or it
 *   was never indexed, no later patrol asks about it again unless it is in the project list. Its validator index then stays
 *   validator_pubkey_unknown. If it was bound before the replacement, the replacement window reclassifies it as
 *   stale_reverse_mapping. Both are fail-closed: the reporter does not pay the row. Impact: an exited validator's final
 *   withdrawal still appears on chain and is attributed by validator index, so it depends on that index's binding.
 *   Adding the pubkey to the project list makes the patrol observe it again, but the result stays fail-closed: the
 *   reverse mapping still points at the guardian, whose current pubkey differs, so it is stale. No beneficiary-at-exit
 *   is kept, so this needs a decision (see the tests named "recorded limitation").
 *
 * Pruning and state availability:
 * - Every snapshot read is an eth_call at H. Nothing reads "latest" or a later block to fill a gap.
 * - A node that no longer holds the state of H (pruned, missing trie node) must make the RPC adapter throw
 *   ChainStateUnavailableError. A message that matches the state patterns is treated the same way. Both map to
 *   state_unavailable, and the snapshot is abandoned.
 * - A snapshot writes once, at the end, with snapshotComplete true. Nothing is stored before that commit. An abandoned
 *   snapshot leaves H null, snapshotComplete false and the cursor at -1, so resolve returns db_not_synced.
 * - commit_failed is unknown: the line may or may not have reached the file. Reopen the store file and read status()
 *   before deciding what to do.
 * - probeBoundaryState(deps, H) reads the state of H once and writes nothing. Use it to choose H before a snapshot.
 *
 * Read volume and time:
 * - Reads run in batches of BATCH (100). The eth_calls of one batch run concurrently; the batches run one after
 *   another. At most 100 requests are in flight per snapshot.
 * - One snapshot costs about 2 calls per guardian id (node and beneficiary), 1 reverse-mapping call per registered
 *   pubkey, and a node read for each reverse-mapped id not already read. For 2000 ids that is about 6000 calls,
 *   roughly 60 batches.
 * - The snapshot must finish before the node prunes H. Measure the wall time on the node and choose H with margin
 *   before its pruning horizon. A pruned read fails the snapshot. It never splices in data from later blocks.
 * - A full patrol (scope 'all') reads every allocated id in [guardianAllocStartId, nextGuardianAllocId) at the cursor,
 *   and asks the Beacon about every such pubkey and every project pubkey, in requests of BATCH. The project list is
 *   verified (SHA256 and count) before this runs. If it fails, the registered-id part still runs, the result carries
 *   projectListError, and no binding derived from the list is written (see Project pubkey list).
 * - MAX_GID_SPAN (1,000,000) bounds the id range. A larger range is refused before any read of the ids, with reason
 *   gid_span_too_large (see Id range).
 *
 * Id range (guardianAllocStartId, nextGuardianAllocId):
 * - Both are read at the same block tag: H for the snapshot, the persisted cursor for a patrol. The range is
 *   [start, next) at that block.
 * - nextGuardianAllocId is not checked against the chain's current value. An id allocated after H arrives through its
 *   GuardianNodeAllocated event in a follow window, so the snapshot does not need the current value.
 * - A range above MAX_GID_SPAN (1,000,000) fails with gid_span_too_large before any read of the ids, and nothing is
 *   written. Manual handling: do not raise the constant without review. The operator confirms the range at a chosen H,
 *   the constant is changed in a reviewed commit, and the store is rebuilt with a new H and a new file (see Rebuild).
 *
 * Rebuild with a new H (the only way to change H):
 * 1. Leave the old store file untouched. Its H does not change.
 * 2. Choose the new H with probeBoundaryState on the local node. Open a new store file with FileGuardianStore.open.
 * 3. Run syncGuardianAtBoundary on the new store, then followGuardianChanges from H + 1 until the cursor reaches
 *    tip - confirmationDepth.
 * 4. Run reconcileGuardians once at the cursor, then check isGuardianSyncedThrough.
 * 5. Switch the readers to the new file in one step. Keep the old file until the switch is confirmed, then retire it.
 *
 * Concurrency:
 * - The reporter and this module may share one FileGuardianStore instance in the same process. Writes through this
 *   module are serialized per store instance. The module does not open files, and it does not assume that another
 *   process writes the same file. Open one store instance per file.
 */

export type { GuardianLog }

/** HTTP JSON-RPC subset. blockTag is a block number. The implementation converts it to a hex quantity. */
export interface GuardianRpc {
	getBlockHash(n: number): Promise<string | null>
	callAt(blockTag: number | string, to: string, data: string): Promise<string>
	getLogs(filter: { fromBlock: number; toBlock: number; address: string; topics?: (string | string[] | null)[] }): Promise<GuardianLog[]>
}

/**
 * Validator index lookup by pubkey. For each pubkey the map holds the index (number), or null when a valid read
 * says the pubkey is not in the state. A failed read is thrown (BeaconReadError), never returned as null.
 */
export interface BeaconIndexSource {
	indexByPubkeys(pubkeys: string[], atState: string): Promise<Map<string, number | null>>
}

/** Read-only VDR interface used by the sync. Names and selectors come from the source at d33236549068e353dacfd7aece599cf0bce8b61e. */
export const GUARDIAN_VDR_ABI = new Interface([
	'function guardianAllocStartId() view returns (uint256)',
	'function nextGuardianAllocId() view returns (uint256)',
	'function guardianIdBeneficiary(uint256 guardianId) view returns (address)',
	'function getNodeValidator(uint256 guardianId) view returns (bytes pubkey, address withdrawalBeneficiary, uint64 registeredAt, uint64 exitedAt, bool active)',
	'function getNodeByValidatorPubkeyHash(bytes32 pubkeyHash) view returns (uint256 guardianId)',
])

/** A project validator pubkey list on disk. It is verified against sha256 and count on every use. */
export interface ProjectPubkeySource {
	file: string
	sha256: string
	count: number
}

export interface SyncDeps {
	rpc: GuardianRpc
	beacon: BeaconIndexSource
	store: GuardianStore
	/** ValidatorDepositRedeem proxy address. */
	vdr: string
	/** Beacon state id for index lookups. Default 'finalized'. The mapping from H to a Beacon state is not verified. */
	beaconState?: string
	/**
	 * Project validator pubkeys (for example the lab pool). Verified with loadProjectPubkeys on every snapshot and every
	 * full patrol. A mismatch fails the snapshot before any write. A full patrol skips the list, reports projectListError
	 * and still runs its registered-id part. A pubkey with no guardian id becomes validUnbound.
	 */
	projectPubkeys?: ProjectPubkeySource
}

export type SyncFailure =
	| 'malformed'
	| 'boundary_changed'
	| 'boundary_hash_mismatch'
	| 'read_failed'
	| 'beacon_unavailable'
	| 'commit_failed'
	| 'not_snapshotted'
	| 'gap'
	| 'cursor_hash_mismatch'
	| 'window_end_unavailable'
	| 'boundary_moved'
	| 'log_removed'
	| 'log_out_of_window'
	| 'log_address_mismatch'
	| 'log_block_hash_mismatch'
	| 'log_unknown_topic'
	| 'log_decode_failed'
	| 'reconcile_block_mismatch'
	| 'state_unavailable'
	| 'gid_span_too_large'

export type SyncResult =
	| { ok: true; skipped: boolean; changes: number; unindexed: string[] }
	| { ok: false; reason: SyncFailure; detail: string }

export type FollowResult =
	| { ok: true; cursor: number; windows: number; changes: number; unindexed: string[] }
	| { ok: false; reason: SyncFailure; detail: string; cursor: number; windows: number; changes: number; unindexed: string[] }

export interface FollowOpts {
	/** First block the caller expects to follow (H + 1 on a fresh start). Must not be above the persisted cursor + 1. */
	from: number
	/** Blocks below tip - confirmationDepth are the only ones applied. */
	confirmationDepth: number
	windowSize: number
	/**
	 * Chain head, read by the caller from the local RPC first. GuardianRpc has no head call, so the caller passes it.
	 */
	tip: number
}

/** Beacon read failed on every configured base. The caller treats it as unknown and retries. */
export class BeaconReadError extends Error {}

/** A chain read returned an empty, malformed or undecodable result. */
export class ChainReadError extends Error {}

/**
 * The node no longer holds the state of the requested block (pruned, or a missing trie node). The RPC adapter should
 * throw this when it can recognise the condition. Messages that match STATE_GONE_RE are mapped the same way.
 */
export class ChainStateUnavailableError extends Error {}

const STATE_GONE_RE = /missing trie node|pruned|historical state|state (?:is )?(?:not available|unavailable|missing)|state (?:has been )?discarded/i

class SyncError extends Error {
	constructor(
		readonly reason: SyncFailure,
		detail: string
	) {
		super(detail)
	}
}

/** Reads per batch. The eth_calls of one batch run concurrently, so this is also the in-flight limit. Beacon ids use the same limit. */
const BATCH = 100
const MAX_GID_SPAN = 1_000_000
const HASH32_RE = /^0x[0-9a-fA-F]{64}$/
const PUBKEY48_RE = /^0x[0-9a-fA-F]{96}$/
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/

interface NodeRead {
	/** Lowercase 0x pubkey of the guardian's validator, or '' when none is registered. */
	pubkey: string
	/** Lowercase address of guardianIdBeneficiary. ZERO_ADDRESS when released. */
	beneficiary: string
}

interface Classified {
	guardianId: bigint
	beneficiary: string
	stale: boolean
}

function fail(reason: SyncFailure, detail: string): SyncResult & { ok: false } {
	return { ok: false, reason, detail }
}

function sameHash(a: string | null, b: string): boolean {
	return a !== null && a.toLowerCase() === b.toLowerCase()
}

function sameBoundary(a: BoundaryH, b: BoundaryH): boolean {
	return a.blockNumber === b.blockNumber && a.blockHash.toLowerCase() === b.blockHash.toLowerCase()
}

function validBoundary(h: BoundaryH): boolean {
	return Number.isSafeInteger(h.blockNumber) && h.blockNumber >= 0 && HASH32_RE.test(h.blockHash)
}

async function batched<T, R>(items: readonly T[], fn: (x: T) => Promise<R>): Promise<R[]> {
	const out: R[] = []
	for (let i = 0; i < items.length; i += BATCH) {
		out.push(...(await Promise.all(items.slice(i, i + BATCH).map(fn))))
	}
	return out
}

function unique<T>(xs: Iterable<T>): T[] {
	return [...new Set(xs)]
}

async function vdrCall(
	rpc: GuardianRpc,
	tag: number,
	vdr: string,
	fn: 'guardianAllocStartId' | 'nextGuardianAllocId' | 'guardianIdBeneficiary' | 'getNodeValidator' | 'getNodeByValidatorPubkeyHash',
	args: unknown[] = []
): Promise<Result> {
	const data = GUARDIAN_VDR_ABI.encodeFunctionData(fn, args)
	let raw: string
	try {
		raw = await rpc.callAt(tag, vdr, data)
	} catch (e) {
		const msg = (e as Error)?.message ?? String(e)
		if (e instanceof ChainStateUnavailableError || STATE_GONE_RE.test(msg)) {
			throw new SyncError('state_unavailable', `${fn} at block ${tag}: ${msg}`)
		}
		throw e
	}
	if (typeof raw !== 'string' || !/^0x([0-9a-fA-F]{2})+$/.test(raw)) {
		throw new ChainReadError(`${fn}: empty or malformed result`)
	}
	try {
		return GUARDIAN_VDR_ABI.decodeFunctionResult(fn, raw)
	} catch (e) {
		throw new ChainReadError(`${fn}: undecodable result: ${(e as Error).message}`)
	}
}

async function readNode(rpc: GuardianRpc, tag: number, vdr: string, gid: bigint): Promise<NodeRead> {
	const v = await vdrCall(rpc, tag, vdr, 'getNodeValidator', [gid])
	const pubkey = String(v[0]).toLowerCase()
	if (pubkey !== '0x' && !PUBKEY48_RE.test(pubkey)) throw new ChainReadError(`guardian ${gid}: pubkey length`)
	const b = await vdrCall(rpc, tag, vdr, 'guardianIdBeneficiary', [gid])
	const beneficiary = String(b[0]).toLowerCase()
	if (!ADDR_RE.test(beneficiary)) throw new ChainReadError(`guardian ${gid}: beneficiary`)
	return { pubkey: pubkey === '0x' ? '' : pubkey, beneficiary }
}

async function readReverse(rpc: GuardianRpc, tag: number, vdr: string, pubkey: string): Promise<bigint> {
	const r = await vdrCall(rpc, tag, vdr, 'getNodeByValidatorPubkeyHash', [keccak256(pubkey)])
	return BigInt(r[0])
}

/**
 * Classifies pubkeys at one block. 0 means no reverse mapping (validUnbound candidate). A reverse mapping whose
 * guardian no longer holds this pubkey is stale: it is stored as guardianId 0 with stale=true, so it neither
 * claims the guardian id nor produces a binding_conflict for the current holder.
 */
async function classifyAt(
	rpc: GuardianRpc,
	tag: number,
	vdr: string,
	pubkeys: string[],
	cache: Map<bigint, NodeRead>
): Promise<Map<string, Classified>> {
	const reverse = await batched(pubkeys, (p) => readReverse(rpc, tag, vdr, p))
	const missing = unique(reverse.filter((g) => g !== 0n && !cache.has(g)))
	const reads = await batched(missing, async (g) => [g, await readNode(rpc, tag, vdr, g)] as const)
	for (const [g, n] of reads) cache.set(g, n)
	const out = new Map<string, Classified>()
	pubkeys.forEach((p, i) => {
		const g = reverse[i]
		if (g === 0n) {
			out.set(p, { guardianId: 0n, beneficiary: '', stale: false })
			return
		}
		const node = cache.get(g)!
		if (node.pubkey === p) out.set(p, { guardianId: g, beneficiary: node.beneficiary, stale: false })
		else out.set(p, { guardianId: 0n, beneficiary: '', stale: true })
	})
	return out
}

function upsertFor(validatorIndex: number, pubkey: string, c: Classified): GuardianChange {
	return {
		kind: 'upsert',
		binding: {
			validatorIndex,
			pubkeyHash: keccak256(pubkey),
			guardianId: c.guardianId,
			beneficiary: c.beneficiary,
			stale: c.stale,
		},
	}
}

async function indexPubkeys(
	beacon: BeaconIndexSource,
	pubkeys: string[],
	atState: string
): Promise<{ indexed: Map<string, number>; unindexed: string[] }> {
	const indexed = new Map<string, number>()
	const unindexed: string[] = []
	if (pubkeys.length === 0) return { indexed, unindexed }
	const res = await beacon.indexByPubkeys(pubkeys, atState)
	for (const p of pubkeys) {
		const v = res.get(p)
		if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) indexed.set(p, v)
		else unindexed.push(p)
	}
	return { indexed, unindexed }
}

/**
 * The project pubkey list, verified on every use. A snapshot fails before any write on a mismatch. A full patrol skips
 * the list, reports projectListError and still runs its registered-id part (see patrolAt).
 */
function projectPubkeysOf(deps: SyncDeps): string[] {
	if (!deps.projectPubkeys) return []
	try {
		return loadProjectPubkeys(deps.projectPubkeys.file, deps.projectPubkeys.sha256, deps.projectPubkeys.count)
	} catch (e) {
		throw new SyncError('malformed', (e as Error).message)
	}
}

/** Errors from the RPC or Beacon are mapped to a failure reason. Nothing is written on failure. */
function toFailure(e: unknown): SyncResult & { ok: false } {
	if (e instanceof SyncError) return fail(e.reason, e.message)
	if (e instanceof BeaconReadError) return fail('beacon_unavailable', e.message)
	if (e instanceof ChainReadError) return fail('read_failed', e.message)
	return fail('read_failed', (e as Error)?.message ?? String(e))
}

/**
 * Cold-start snapshot at the boundary H. All reads are at block H. The bindings and the guardian cursor (= H, with
 * the H hash) are committed together. A second call with the same H returns skipped. A different H is refused.
 */
async function syncAtBoundaryLocked(deps: SyncDeps, H: BoundaryH): Promise<SyncResult> {
	const { rpc, store, vdr } = deps
	const atState = deps.beaconState ?? 'finalized'
	try {
		const st = store.status()
		if (st.H && !sameBoundary(st.H, H)) return fail('boundary_changed', 'the store holds a different boundary H')
		if (st.H && st.snapshotComplete) return { ok: true, skipped: true, changes: 0, unindexed: [] }
		if (!validBoundary(H)) throw new SyncError('malformed', 'boundary H')

		if (!sameHash(await rpc.getBlockHash(H.blockNumber), H.blockHash)) {
			return fail('boundary_hash_mismatch', 'H hash differs before the reads')
		}
		const projectPubkeys = projectPubkeysOf(deps)
		const tag = H.blockNumber
		const startId = BigInt((await vdrCall(rpc, tag, vdr, 'guardianAllocStartId'))[0])
		const nextId = BigInt((await vdrCall(rpc, tag, vdr, 'nextGuardianAllocId'))[0])
		if (startId < 1n || nextId < startId) throw new SyncError('malformed', 'guardian id range')
		if (nextId - startId > BigInt(MAX_GID_SPAN)) throw new SyncError('gid_span_too_large', 'guardian id range exceeds MAX_GID_SPAN')

		const gids: bigint[] = []
		for (let g = startId; g < nextId; g++) gids.push(g)
		const cache = new Map<bigint, NodeRead>()
		const nodes = await batched(gids, async (g) => [g, await readNode(rpc, tag, vdr, g)] as const)
		for (const [g, n] of nodes) cache.set(g, n)

		const pubkeys = unique([
			...nodes.map(([, n]) => n.pubkey).filter((p) => p !== ''),
			...projectPubkeys,
		])
		const { indexed, unindexed } = await indexPubkeys(deps.beacon, pubkeys, atState)
		const cls = await classifyAt(rpc, tag, vdr, [...indexed.keys()], cache)
		const changes = [...indexed].map(([p, v]) => upsertFor(v, p, cls.get(p)!))

		if (!sameHash(await rpc.getBlockHash(H.blockNumber), H.blockHash)) {
			return fail('boundary_hash_mismatch', 'H hash changed during the reads')
		}
		try {
			await store.commit({
				H: { blockNumber: H.blockNumber, blockHash: H.blockHash.toLowerCase() },
				snapshotComplete: true,
				changes,
				cursor: H.blockNumber,
				cursorHash: H.blockHash.toLowerCase(),
			})
		} catch (e) {
			throw new SyncError('commit_failed', (e as Error).message)
		}
		return { ok: true, skipped: false, changes: changes.length, unindexed }
	} catch (e) {
		return toFailure(e)
	}
}

const storeLocks = new WeakMap<GuardianStore, Promise<void>>()

/** Runs fn after every earlier write-capable operation on the same store instance in this process has finished. */
function withStoreLock<T>(store: GuardianStore, fn: () => Promise<T>): Promise<T> {
	const prev = storeLocks.get(store) ?? Promise.resolve()
	const run = prev.then(() => fn())
	storeLocks.set(
		store,
		run.then(
			() => undefined,
			() => undefined
		)
	)
	return run
}

/**
 * Cold-start snapshot at H, serialized with the other writers of the same store in this process. A state_unavailable
 * result writes nothing, and the store keeps H null (see the header).
 */
export function syncGuardianAtBoundary(deps: SyncDeps, H: BoundaryH): Promise<SyncResult> {
	return withStoreLock(deps.store, () => syncAtBoundaryLocked(deps, H))
}

export type ProbeResult = { ok: true } | (SyncResult & { ok: false })

/**
 * Reads the state of H once: the H hash check, then the guardian id range at H. Use it to choose H before a snapshot.
 * It writes nothing. A pruned state returns state_unavailable.
 */
export async function probeBoundaryState(deps: SyncDeps, H: BoundaryH): Promise<ProbeResult> {
	try {
		if (!validBoundary(H)) throw new SyncError('malformed', 'boundary H')
		if (!sameHash(await deps.rpc.getBlockHash(H.blockNumber), H.blockHash)) {
			return fail('boundary_hash_mismatch', 'H hash differs')
		}
		await vdrCall(deps.rpc, H.blockNumber, deps.vdr, 'guardianAllocStartId')
		await vdrCall(deps.rpc, H.blockNumber, deps.vdr, 'nextGuardianAllocId')
		return { ok: true }
	} catch (e) {
		return toFailure(e)
	}
}

/** True when the store has a complete snapshot and its guardian cursor has reached block B. */
export function isGuardianSyncedThrough(store: GuardianStore, B: number): boolean {
	const st = store.status()
	return st.H !== null && st.snapshotComplete && st.guardianCursor >= B
}

/**
 * Follows Guardian changes from the persisted cursor up to tip - confirmationDepth, one window per atomic commit.
 * A window is applied as: fetch logs; check removed, range, address and canonical block hash; decode; read the
 * affected ids and pubkeys at the window end; check the end hash again; commit changes and cursor together.
 * Any failure stops at the last good cursor. The next call resumes from there.
 */
async function followLocked(deps: SyncDeps, opts: FollowOpts): Promise<FollowResult> {
	const { rpc, store, vdr } = deps
	const atState = deps.beaconState ?? 'finalized'
	const progress = { windows: 0, changes: 0 }
	const unindexed = new Set<string>()
	const result = (): { cursor: number; windows: number; changes: number; unindexed: string[] } => ({
		cursor: store.status().guardianCursor,
		windows: progress.windows,
		changes: progress.changes,
		unindexed: [...unindexed],
	})
	try {
		if (!Number.isSafeInteger(opts.tip) || !Number.isSafeInteger(opts.confirmationDepth) || opts.confirmationDepth < 0) {
			throw new SyncError('malformed', 'tip or confirmationDepth')
		}
		if (!Number.isSafeInteger(opts.windowSize) || opts.windowSize < 1) throw new SyncError('malformed', 'windowSize')
		const st = store.status()
		if (!st.H || !st.snapshotComplete || st.guardianCursor < 0) {
			return { ok: false, reason: 'not_snapshotted', detail: 'no complete snapshot', ...result() }
		}
		if (opts.from > st.guardianCursor + 1) {
			return { ok: false, reason: 'gap', detail: `from ${opts.from} is above cursor+1 ${st.guardianCursor + 1}`, ...result() }
		}
		if (!sameHash(await rpc.getBlockHash(st.guardianCursor), st.cursorHash)) {
			return { ok: false, reason: 'cursor_hash_mismatch', detail: 'the persisted cursor block was reorged', ...result() }
		}

		let start = st.guardianCursor + 1
		const target = opts.tip - opts.confirmationDepth
		while (start <= target) {
			const end = Math.min(start + opts.windowSize - 1, target)
			const w = await processWindow(deps, start, end, atState)
			for (const p of w.unindexed) unindexed.add(p)
			try {
				await store.commit({ changes: w.changes, cursor: end, cursorHash: w.endHash })
			} catch (e) {
				throw new SyncError('commit_failed', (e as Error).message)
			}
			progress.windows++
			progress.changes += w.changes.length
			start = end + 1
		}
		return { ok: true, ...result() }
	} catch (e) {
		const f = toFailure(e)
		return { ok: false, reason: f.reason, detail: f.detail, ...result() }
	}
}

/**
 * Follows Guardian changes from the persisted cursor, serialized with the other writers of the same store in this
 * process. The contract is described on followLocked.
 */
export function followGuardianChanges(deps: SyncDeps, opts: FollowOpts): Promise<FollowResult> {
	return withStoreLock(deps.store, () => followLocked(deps, opts))
}

async function processWindow(
	deps: SyncDeps,
	start: number,
	end: number,
	atState: string
): Promise<{ changes: GuardianChange[]; unindexed: string[]; endHash: string }> {
	const { rpc, beacon, vdr } = deps
	const endHash = await rpc.getBlockHash(end)
	if (endHash === null || !HASH32_RE.test(endHash)) throw new SyncError('window_end_unavailable', `block ${end}`)

	const logs = await rpc.getLogs({ fromBlock: start, toBlock: end, address: vdr, topics: [[...GUARDIAN_EVENT_TOPICS]] })
	const canonical = new Map<number, string | null>()
	const deltas: GuardianEventDelta[] = []
	for (const log of logs) {
		if (log.removed === true) throw new SyncError('log_removed', `log in block ${log.blockNumber}`)
		if (!Number.isSafeInteger(log.blockNumber) || log.blockNumber < start || log.blockNumber > end) {
			throw new SyncError('log_out_of_window', `block ${log.blockNumber} outside ${start}..${end}`)
		}
		if (log.address.toLowerCase() !== vdr.toLowerCase()) throw new SyncError('log_address_mismatch', log.address)
		if (!canonical.has(log.blockNumber)) canonical.set(log.blockNumber, await rpc.getBlockHash(log.blockNumber))
		if (!sameHash(canonical.get(log.blockNumber)!, log.blockHash)) {
			throw new SyncError('log_block_hash_mismatch', `block ${log.blockNumber}`)
		}
		const d = decodeGuardianEvent(log)
		if (!d.ok) throw new SyncError(d.reason === 'unknown_topic' ? 'log_unknown_topic' : 'log_decode_failed', d.detail)
		deltas.push(d.delta)
	}

	const affected = unique(deltas.flatMap((d) => d.guardianIds))
	// Every id an event names may have changed active or the beneficiary, with or without a binding change. Recorded
	// before the commit: a window that fails later is applied again from the same cursor, so an extra mark costs one read at most.
	recordGuardianIdsChanged(affected)
	const eventPubkeys = deltas.flatMap((d) => d.pubkeys)
	// Old pubkeys are read at the cursor block (start - 1, verified by the caller). New ones are read at the window end.
	const oldNodes = await batched(affected, (g) => readNode(rpc, start - 1, vdr, g))
	const cache = new Map<bigint, NodeRead>()
	const newNodes = await batched(affected, async (g) => [g, await readNode(rpc, end, vdr, g)] as const)
	for (const [g, n] of newNodes) cache.set(g, n)

	const pubkeys = unique(
		[
			...oldNodes.map((n) => n.pubkey),
			...newNodes.map(([, n]) => n.pubkey),
			...eventPubkeys,
		].filter((p) => p !== '')
	)
	const { indexed, unindexed } = await indexPubkeys(beacon, pubkeys, atState)
	const cls = await classifyAt(rpc, end, vdr, [...indexed.keys()], cache)

	if (!sameHash(await rpc.getBlockHash(end), endHash)) throw new SyncError('boundary_moved', `window end ${end} changed`)
	const changes = [...indexed].map(([p, v]) => upsertFor(v, p, cls.get(p)!))
	return { changes, unindexed, endHash: endHash.toLowerCase() }
}

// ---------------------------------------------------------------------------------------------------------------------
// Patrol: re-read the registered guardian ids at the persisted cursor
// ---------------------------------------------------------------------------------------------------------------------

/** 'all' reads every allocated guardian id. A list reads only those ids, each of which must be allocated. */
export type PatrolScope = 'all' | bigint[]

export interface PatrolOpts {
	/** Must equal the persisted guardian cursor. A patrol reads the state the store already represents. */
	atBlock: number
	scope: PatrolScope
}

export type PatrolResult =
	| {
			ok: true
			checked: number
			withoutValidator: number
			changes: number
			unindexed: string[]
			cursor: number
			/** Set when the project list failed its check on a full patrol. The registered-id part still ran. */
			projectListError?: string
	  }
	| { ok: false; reason: SyncFailure; detail: string; cursor: number }

async function scopeGids(rpc: GuardianRpc, tag: number, vdr: string, scope: PatrolScope): Promise<bigint[]> {
	const startId = BigInt((await vdrCall(rpc, tag, vdr, 'guardianAllocStartId'))[0])
	const nextId = BigInt((await vdrCall(rpc, tag, vdr, 'nextGuardianAllocId'))[0])
	if (startId < 1n || nextId < startId) throw new SyncError('malformed', 'guardian id range')
	if (scope === 'all') {
		if (nextId - startId > BigInt(MAX_GID_SPAN)) throw new SyncError('gid_span_too_large', 'guardian id range exceeds MAX_GID_SPAN')
		const gids: bigint[] = []
		for (let g = startId; g < nextId; g++) gids.push(g)
		return gids
	}
	for (const g of scope) {
		if (g < startId || g >= nextId) throw new SyncError('malformed', `guardian ${g} is not allocated`)
	}
	return unique(scope)
}

/** Reads the given guardian ids at block tag, then looks their registered pubkeys up in the Beacon index. */
async function observe(
	deps: SyncDeps,
	tag: number,
	gids: bigint[],
	extras: string[]
): Promise<{ indexed: Map<string, number>; cls: Map<string, Classified>; unindexed: string[]; withoutValidator: number }> {
	const { rpc, beacon, vdr } = deps
	const atState = deps.beaconState ?? 'finalized'
	const nodes = await batched(gids, async (g) => [g, await readNode(rpc, tag, vdr, g)] as const)
	const cache = new Map<bigint, NodeRead>(nodes)
	const pubkeys = unique([...nodes.map(([, n]) => n.pubkey).filter((p) => p !== ''), ...extras])
	const withoutValidator = nodes.filter(([, n]) => n.pubkey === '').length
	const { indexed, unindexed } = await indexPubkeys(beacon, pubkeys, atState)
	const cls = await classifyAt(rpc, tag, vdr, [...indexed.keys()], cache)
	return { indexed, cls, unindexed, withoutValidator }
}

/** True when the store already holds what the chain says at the cursor for this validator index. */
async function bindingMatches(store: GuardianStore, validatorIndex: number, atBlock: number, c: Classified): Promise<boolean> {
	const r = await store.resolve(validatorIndex, atBlock)
	if (c.stale) return r.kind === 'unknown' && r.reason === 'stale_reverse_mapping'
	if (c.guardianId === 0n) return r.kind === 'validUnbound'
	if (c.beneficiary === ZERO_ADDRESS) return r.kind === 'unknown' && r.reason === 'zero_beneficiary'
	return r.kind === 'bound' && r.guardianId === c.guardianId && r.beneficiary === c.beneficiary
}

/**
 * Patrol core. Reads at the persisted cursor, commits only the bindings that differ from the store, and never moves the
 * cursor. Nothing is written on failure. The store is compared through resolve, which is the only read it offers.
 */
async function patrolAt(deps: SyncDeps, opts: PatrolOpts): Promise<PatrolResult> {
	const { rpc, store, vdr } = deps
	const st = store.status()
	const cursor = st.guardianCursor
	let projectListError: string | undefined
	try {
		if (!st.H || !st.snapshotComplete) throw new SyncError('not_snapshotted', 'no complete snapshot')
		if (opts.atBlock !== cursor) {
			throw new SyncError('reconcile_block_mismatch', `atBlock ${opts.atBlock} is not the persisted cursor ${cursor}`)
		}
		if (!sameHash(await rpc.getBlockHash(cursor), st.cursorHash)) {
			throw new SyncError('cursor_hash_mismatch', 'the persisted cursor block was reorged')
		}
		const gids = await scopeGids(rpc, cursor, vdr, opts.scope)
		// A failed project list does not stop the registered-id part. The list is skipped and reported, so no binding
		// derived from it is observed or written.
		let extras: string[] = []
		if (opts.scope === 'all') {
			try {
				extras = projectPubkeysOf(deps)
			} catch (e) {
				projectListError = (e as Error).message
			}
		}
		const o = await observe(deps, cursor, gids, extras)
		const changes: GuardianChange[] = []
		for (const [p, vi] of o.indexed) {
			const c = o.cls.get(p)!
			if (!(await bindingMatches(store, vi, cursor, c))) changes.push(upsertFor(vi, p, c))
		}
		if (!sameHash(await rpc.getBlockHash(cursor), st.cursorHash)) {
			throw new SyncError('boundary_moved', `cursor block ${cursor} changed during the patrol`)
		}
		if (changes.length > 0) {
			try {
				await store.commit({ changes, cursor, cursorHash: st.cursorHash })
			} catch (e) {
				throw new SyncError('commit_failed', (e as Error).message)
			}
		}
		return {
			ok: true,
			checked: gids.length,
			withoutValidator: o.withoutValidator,
			changes: changes.length,
			unindexed: o.unindexed,
			cursor,
			...(projectListError !== undefined ? { projectListError } : {}),
		}
	} catch (e) {
		const f = toFailure(e)
		return { ok: false, reason: f.reason, detail: f.detail, cursor }
	}
}

/**
 * Patrol over the guardian ids in scope (scope 'all': every allocated id). It covers the silent changes, which are market
 * transfers of non-active or unregistered ids (EVENT-CATALOG.md). A read
 * failure writes nothing and is retryable. A pubkey that is not in the Beacon index is listed in `unindexed` and its
 * binding is left as it was, and the next patrol asks the Beacon again (see Unindexed pubkeys in the header).
 */
export async function reconcileGuardians(deps: SyncDeps, opts: PatrolOpts): Promise<PatrolResult> {
	return withStoreLock(deps.store, () => patrolAt(deps, opts))
}

/** Targeted patrol for one guardian id, for example before a payment. It touches at most the binding of that id's pubkey. */
export async function refreshGuardian(deps: SyncDeps, gid: bigint, atBlock: number): Promise<PatrolResult> {
	return withStoreLock(deps.store, () => patrolAt(deps, { atBlock, scope: [gid] }))
}

// ---------------------------------------------------------------------------------------------------------------------
// Project pubkey list: loaded only when its SHA256 matches
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Loads the project validator pubkeys from a JSON file whose SHA256 must equal expectedSha256. The file needs a top-level
 * `count` equal to expectedCount and a top-level `pubkeys` array of exactly expectedCount unique 48-byte 0x hex strings.
 * Any mismatch throws. There is no default list and no partial result. Returned pubkeys are lowercase.
 */
export function loadProjectPubkeys(file: string, expectedSha256: string, expectedCount: number): string[] {
	if (!/^[0-9a-f]{64}$/i.test(expectedSha256)) throw new Error('loadProjectPubkeys: expectedSha256 is not a SHA256 hex digest')
	if (!Number.isSafeInteger(expectedCount) || expectedCount < 1) throw new Error('loadProjectPubkeys: expectedCount is invalid')
	const bytes = readFileSync(file)
	const sha = createHash('sha256').update(bytes).digest('hex')
	if (sha !== expectedSha256.toLowerCase()) throw new Error(`loadProjectPubkeys: SHA256 mismatch (file ${sha})`)
	let doc: unknown
	try {
		doc = JSON.parse(bytes.toString('utf8'))
	} catch {
		throw new Error('loadProjectPubkeys: file is not JSON')
	}
	if (typeof doc !== 'object' || doc === null) throw new Error('loadProjectPubkeys: top level is not an object')
	const obj = doc as { count?: unknown; pubkeys?: unknown }
	if (!Array.isArray(obj.pubkeys)) throw new Error('loadProjectPubkeys: top-level pubkeys array is missing')
	if (obj.count !== expectedCount) throw new Error(`loadProjectPubkeys: count ${String(obj.count)} is not ${expectedCount}`)
	if (obj.pubkeys.length !== expectedCount) {
		throw new Error(`loadProjectPubkeys: pubkeys has ${obj.pubkeys.length} entries, expected ${expectedCount}`)
	}
	const out: string[] = []
	const seen = new Set<string>()
	for (const p of obj.pubkeys) {
		if (typeof p !== 'string' || p.length !== 98 || !PUBKEY48_RE.test(p)) {
			throw new Error('loadProjectPubkeys: an entry is not a 48-byte 0x hex pubkey')
		}
		const k = p.toLowerCase()
		if (seen.has(k)) throw new Error('loadProjectPubkeys: duplicate pubkey')
		seen.add(k)
		out.push(k)
	}
	return out
}

// ---------------------------------------------------------------------------------------------------------------------
// HTTP Beacon index source
// ---------------------------------------------------------------------------------------------------------------------

export interface HttpBeaconOptions {
	/** Local Beacon REST base, tried first. Default http://127.0.0.1:4100. */
	primary?: string
	/** Optional configured backup base, used only when the primary read fails or does not validate. */
	fallback?: string
	/** Per request timeout in milliseconds. Default 5000. */
	timeoutMs?: number
}

/**
 * Beacon REST lookup: GET {base}/eth/v1/beacon/states/{stateId}/validators?id=<pubkey,...>, at most 100 ids per request.
 * One valid read from the first base that answers is enough. A timeout, an HTTP error, invalid JSON, an invalid index
 * or a pubkey that was not requested makes the read invalid. The next base is tried. When no base gives a valid read,
 * BeaconReadError is thrown, which the sync reads as unknown.
 */
export class HttpBeaconIndexSource implements BeaconIndexSource {
	private readonly primary: string
	private readonly fallback: string | undefined
	private readonly timeoutMs: number

	constructor(opts: HttpBeaconOptions = {}) {
		this.primary = opts.primary ?? 'http://127.0.0.1:4100'
		this.fallback = opts.fallback
		this.timeoutMs = opts.timeoutMs ?? 5000
	}

	async indexByPubkeys(pubkeys: string[], atState: string): Promise<Map<string, number | null>> {
		const keys = unique(pubkeys.map((p) => p.toLowerCase()))
		for (const k of keys) if (!PUBKEY48_RE.test(k)) throw new BeaconReadError('pubkey is not 48 bytes')
		const out = new Map<string, number | null>()
		for (let i = 0; i < keys.length; i += BATCH) {
			const batch = keys.slice(i, i + BATCH)
			const found = await this.readBatch(batch, atState)
			for (const k of batch) out.set(k, found.get(k) ?? null)
		}
		return out
	}

	private async readBatch(batch: string[], atState: string): Promise<Map<string, number>> {
		const bases = [this.primary, this.fallback].filter((b): b is string => typeof b === 'string' && b.length > 0)
		const errors: string[] = []
		for (const base of bases) {
			try {
				return await this.readFrom(base, batch, atState)
			} catch (e) {
				errors.push((e as Error).message)
			}
		}
		throw new BeaconReadError(`no valid Beacon read: ${errors.join('; ') || 'no base configured'}`)
	}

	private async readFrom(base: string, batch: string[], atState: string): Promise<Map<string, number>> {
		const url = `${base.replace(/\/+$/, '')}/eth/v1/beacon/states/${encodeURIComponent(atState)}/validators?id=${batch.join(',')}`
		const res = await fetch(url, { method: 'GET', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(this.timeoutMs) })
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const body = (await res.json()) as unknown
		const data = (body as { data?: unknown })?.data
		if (!Array.isArray(data)) throw new Error('response has no data array')
		const requested = new Set(batch)
		const found = new Map<string, number>()
		for (const item of data) {
			const index = (item as { index?: unknown })?.index
			const pubkey = String((item as { validator?: { pubkey?: unknown } })?.validator?.pubkey ?? '').toLowerCase()
			if (typeof index !== 'string' || !/^\d+$/.test(index)) throw new Error('invalid validator index')
			const n = Number(index)
			if (!Number.isSafeInteger(n)) throw new Error('validator index out of range')
			if (!requested.has(pubkey)) throw new Error('response names a pubkey that was not requested')
			found.set(pubkey, n)
		}
		return found
	}
}
