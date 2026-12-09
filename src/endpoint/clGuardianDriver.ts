/**
 * CL guardian library driver. The unified reward daemon calls guardianLibraryStep on every flush tick.
 *
 * The driver holds no chain state of its own. It chooses the boundary H, starts or resumes the library file, follows
 * windows, runs a patrol on a cadence, and refreshes one guardian for a payment. Every write goes through guardianSync,
 * and every decision reads the GuardianStore.
 *
 * Rules:
 * - A stored H means a complete snapshot (the snapshot is one commit). A restart resumes from the guardian cursor and takes no new snapshot.
 * - Cold start: H = the finalized tip minus confirmationDepth (depth 0). The block hash is read before the probe and again after the
 *   snapshot. A hash that moved after the snapshot poisons that file; it is never resumed.
 * - state_unavailable: the old file is not altered. The library is rebuilt on a new H in a new file (one rebuild per pass).
 * - commit_failed: the outcome is unknown. The shared instance is reopened from disk and the step reports not ready.
 * - Nothing here moves the cursor except guardianSync. Unready or failed steps pay nothing (the caller keeps rows parked).
 */
import { ethers } from 'ethers'
import path from 'node:path'
import { getGuardianStoreInstance, reopenGuardianStoreInstance, type BoundaryH } from './guardianDb'
import {
	followGuardianChanges,
	loadProjectPubkeys,
	probeBoundaryState,
	reconcileGuardians,
	refreshGuardian,
	syncGuardianAtBoundary,
	type BeaconIndexSource,
	type GuardianRpc,
	type ProjectPubkeySource,
	type SyncDeps,
} from './guardianSync'

/** The project pubkey list is pinned in code. The file must match this SHA256 and count on every use. */
export const GUARDIAN_PROJECT_PUBKEYS_SHA256 = '5aee231a3d9337cb6b65d6d4d0b39293fcdc475c89737d5ea147bace4cb2584d'
export const GUARDIAN_PROJECT_PUBKEYS_COUNT = 2000
/**
 * The tip is the node's finalized block (readTip), so no extra confirmation depth is applied. Finalized unavailable is a
 * failure, never a fall back to the head (a reorg below the cursor cannot be followed without a rebuild).
 */
export const GUARDIAN_CONFIRMATION_DEPTH = 0
/** The packaged project pubkey list, relative to the compiled module (dist/endpoint) or the source tree (src/endpoint). */
export const GUARDIAN_PROJECT_PUBKEYS_DEFAULT_RELATIVE = path.join('deployments', 'conet-lab-mining-pool-pubkeys.json')
/** Suggested: blocks per follow window (one atomic commit each). */
export const GUARDIAN_FOLLOW_WINDOW = 2000
/**
 * A full patrol runs once after the first catch-up since process start, then every 6 hours (in-process timestamp).
 * It no longer counts followed windows (the old window counter could stay below its threshold forever after a catch-up).
 */
export const GUARDIAN_PATROL_EVERY_MS = 6 * 60 * 60 * 1000
/** The follow runs on its own timer, every 15 s, over HTTP eth_getLogs only. It also runs while STOP is engaged. */
export const GUARDIAN_FOLLOW_TICK_MS = 15_000
/** Suggested: the guardian cursor may lag the confirmed head by this many blocks before an ALERT. */
export const GUARDIAN_UNSYNCED_ALERT_BLOCKS = 5000

const HASH32_RE = /^0x[0-9a-fA-F]{64}$/

export type Logger = (line: string) => void

export interface GuardianLibraryConfig {
	rpc: GuardianRpc
	beacon: BeaconIndexSource
	vdr: string
	/** Path of the project pubkey list. Unset means the library is not ready and nothing is paid. */
	projectPubkeysFile: string | null
	/** Local head, read fresh by the caller on every call. */
	readTip: () => Promise<number>
	confirmationDepth?: number
	followWindow?: number
	/** Patrol cadence after the first catch-up (default GUARDIAN_PATROL_EVERY_MS). Test seam; production keeps the default. */
	patrolEveryMs?: number
	/** Clock in milliseconds (default Date.now). Test seam for the patrol cadence. */
	now?: () => number
	unsyncedAlertBlocks?: number
}

export type EnsureResult =
	| { ok: true; mode: 'resumed' | 'cold_start' | 'rebuilt'; file: string; H: BoundaryH }
	| { ok: false; file: string; reason: string; detail: string }

export interface StepResult {
	ready: boolean
	file: string | null
	followed: number
	reconciled: boolean
	reason: string
}

interface Active {
	file: string
	cfg: GuardianLibraryConfig
	pk: ProjectPubkeySource
	H: BoundaryH
}

let active: Active | null = null
/** Library files whose boundary moved after their snapshot. They are never resumed. */
const poisoned = new Set<string>()
/**
 * True once a follow pass has reached the confirmed head in this process. Classification waits for it after a start
 * ("已同步"); the chain check needs the cursor at the finalized block as well.
 */
let caughtUpSinceStart = false
/** Time of the last successful full patrol in this process; null until the first one (which runs at the first catch-up). */
let lastPatrolAtMs: number | null = null

/** True once this process has followed the library up to the confirmed head at least once. */
export function isGuardianCaughtUpSinceStart(): boolean {
	return caughtUpSinceStart
}

/** The file the driver is using in this process, or null when it is not ready. */
export function activeGuardianLibraryFile(): string | null {
	return active?.file ?? null
}


/** ethers JSON-RPC adapter for GuardianRpc. A state that is no longer served surfaces as a thrown error, which guardianSync maps. */
export function ethersGuardianRpc(provider: ethers.JsonRpcProvider): GuardianRpc {
	return {
		async getBlockHash(n: number): Promise<string | null> {
			const b = await provider.getBlock(n)
			return b?.hash ?? null
		},
		async callAt(blockTag: number | string, to: string, data: string): Promise<string> {
			if (typeof blockTag !== 'number') throw new Error('guardian rpc: block tag must be a number')
			return provider.call({ to, data, blockTag })
		},
		async getLogs(filter) {
			const logs = await provider.getLogs({ fromBlock: filter.fromBlock, toBlock: filter.toBlock, address: filter.address, topics: filter.topics })
			return logs.map((l) => ({
				address: l.address,
				topics: [...l.topics],
				data: l.data,
				blockNumber: l.blockNumber,
				blockHash: l.blockHash,
				transactionHash: l.transactionHash,
				logIndex: l.index,
				removed: l.removed,
			}))
		},
	}
}

function depthOf(cfg: GuardianLibraryConfig): number {
	return cfg.confirmationDepth ?? GUARDIAN_CONFIRMATION_DEPTH
}

function notReady(file: string, reason: string, detail: string): EnsureResult {
	return { ok: false, file, reason, detail }
}

async function confirmedBoundary(rpc: GuardianRpc, n: number): Promise<BoundaryH | null> {
	if (!Number.isSafeInteger(n) || n < 0) return null
	const hash = await rpc.getBlockHash(n)
	if (hash === null || !HASH32_RE.test(hash)) return null
	return { blockNumber: n, blockHash: hash }
}

function depsOf(cfg: GuardianLibraryConfig, file: string, pk: ProjectPubkeySource): SyncDeps {
	return { rpc: cfg.rpc, beacon: cfg.beacon, store: getGuardianStoreInstance(file), vdr: cfg.vdr, projectPubkeys: pk }
}

async function openOrColdStart(
	cfg: GuardianLibraryConfig,
	file: string,
	pk: ProjectPubkeySource,
	log: Logger,
	depth: number
): Promise<EnsureResult> {
	if (poisoned.has(file)) return rebuild(cfg, file, pk, log, depth, 'poisoned_library')
	const store = getGuardianStoreInstance(file)
	if (store.unavailable !== null) return notReady(file, 'db_unavailable', store.unavailable)
	const st = store.status()
	if (st.H !== null) return { ok: true, mode: 'resumed', file, H: st.H }

	const tip = await cfg.readTip()
	const H = await confirmedBoundary(cfg.rpc, tip - depthOf(cfg))
	if (H === null) return notReady(file, 'boundary_unavailable', 'no block hash for the confirmed boundary')
	const deps = depsOf(cfg, file, pk)
	const probe = await probeBoundaryState(deps, H)
	if (!probe.ok) {
		if (probe.reason === 'state_unavailable') return rebuild(cfg, file, pk, log, depth, 'state_unavailable')
		return notReady(file, probe.reason, probe.detail)
	}
	const synced = await syncGuardianAtBoundary(deps, H)
	if (!synced.ok) {
		if (synced.reason === 'state_unavailable') return rebuild(cfg, file, pk, log, depth, 'state_unavailable')
		if (synced.reason === 'commit_failed') {
			reopenGuardianStoreInstance(file)
			return notReady(file, 'commit_failed', 'outcome unknown; the store was reopened from disk and is read again on the next step')
		}
		return notReady(file, synced.reason, synced.detail)
	}
	const after = await cfg.rpc.getBlockHash(H.blockNumber)
	if (after === null || after.toLowerCase() !== H.blockHash.toLowerCase()) {
		poisoned.add(file)
		return rebuild(cfg, file, pk, log, depth, 'boundary_changed_after_snapshot')
	}
	return { ok: true, mode: 'cold_start', file, H }
}

async function rebuild(
	cfg: GuardianLibraryConfig,
	oldFile: string,
	pk: ProjectPubkeySource,
	log: Logger,
	depth: number,
	why: string
): Promise<EnsureResult> {
	if (depth >= 1) return notReady(oldFile, 'rebuild_refused', `${why}: a second rebuild in one pass is refused; retried on the next step`)
	const tip = await cfg.readTip()
	const n = tip - depthOf(cfg)
	const newFile = `${oldFile}.H${n}.jsonl`
	log(
		`[validatorClRewardPayout] ALERT guardian_library_rebuild reason=${why} old=${oldFile} new=${newFile}: the old library is not altered; it is rebuilt on a new H in a new file`
	)
	const r = await openOrColdStart(cfg, newFile, pk, log, depth + 1)
	return r.ok ? { ...r, mode: 'rebuilt' } : r
}

type KeysResult = { ok: true; pk: ProjectPubkeySource } | { ok: false; reason: string; detail: string }

/** The pinned project list: the configured path, verified against the code constants (SHA256 and count). */
function pinnedKeys(cfg: GuardianLibraryConfig): KeysResult {
	if (!cfg.projectPubkeysFile) return { ok: false, reason: 'project_pubkeys_not_configured', detail: 'the project pubkey list path is unset' }
	const pk: ProjectPubkeySource = { file: cfg.projectPubkeysFile, sha256: GUARDIAN_PROJECT_PUBKEYS_SHA256, count: GUARDIAN_PROJECT_PUBKEYS_COUNT }
	try {
		loadProjectPubkeys(pk.file, pk.sha256, pk.count)
	} catch (e) {
		return { ok: false, reason: 'project_pubkeys_invalid', detail: (e as Error).message }
	}
	return { ok: true, pk }
}

/** Starts or resumes the library with the pinned project list. A ready library is kept for the life of the process. */
export async function ensureGuardianLibrary(cfg: GuardianLibraryConfig, file: string, log: Logger): Promise<EnsureResult> {
	if (active) return { ok: true, mode: 'resumed', file: active.file, H: active.H }
	const keys = pinnedKeys(cfg)
	if (!keys.ok) return notReady(file, keys.reason, keys.detail)
	return ensureWithKeys(cfg, file, keys.pk, log)
}

async function ensureWithKeys(cfg: GuardianLibraryConfig, file: string, pk: ProjectPubkeySource, log: Logger): Promise<EnsureResult> {
	if (active) return { ok: true, mode: 'resumed', file: active.file, H: active.H }
	const r = await openOrColdStart(cfg, file, pk, log, 0)
	if (r.ok) active = { file: r.file, cfg, pk, H: r.H }
	return r
}

/**
 * One flush-tick step. Not ready: ensure (cold start or resume). Ready: follow the windows up to the confirmed head,
 * run a patrol on cadence, and alert when the cursor lags. A failed follow keeps the last good cursor.
 */
export async function guardianLibraryStep(cfg: GuardianLibraryConfig, file: string, log: Logger): Promise<StepResult> {
	return stepWith(cfg, file, () => pinnedKeys(cfg), log)
}


async function stepWith(cfg: GuardianLibraryConfig, file: string, keysFor: () => KeysResult, log: Logger): Promise<StepResult> {
	if (!active) {
		const keys = keysFor()
		const r = keys.ok ? await ensureWithKeys(cfg, file, keys.pk, log) : notReady(file, keys.reason, keys.detail)
		if (!r.ok) {
			log(`[validatorClRewardPayout] guardian library not ready reason=${r.reason} ${r.detail}; rows stay unresolved and none is paid`)
			return { ready: false, file: null, followed: 0, reconciled: false, reason: r.reason }
		}
	}
	const a = active
	if (!a) return { ready: false, file: null, followed: 0, reconciled: false, reason: 'not_ready' }
	const depth = depthOf(a.cfg)
	const tip = await a.cfg.readTip()
	const confirmedHead = tip - depth
	const cursor = getGuardianStoreInstance(a.file).status().guardianCursor
	const res = await followGuardianChanges(depsOf(a.cfg, a.file, a.pk), {
		from: cursor + 1,
		confirmationDepth: depth,
		windowSize: a.cfg.followWindow ?? GUARDIAN_FOLLOW_WINDOW,
		tip,
	})
	let followed = 0
	if (res.ok) {
		followed = res.windows
	} else if (res.reason === 'commit_failed') {
		reopenGuardianStoreInstance(a.file)
		active = null
		log(`[validatorClRewardPayout] ALERT guardian_follow_commit_failed: outcome unknown; the store was reopened, nothing is paid until the next step reads it`)
		return { ready: false, file: null, followed: 0, reconciled: false, reason: 'commit_failed' }
	} else if (res.reason === 'state_unavailable') {
		active = null
		const r = await rebuild(a.cfg, a.file, a.pk, log, 0, 'follow_state_unavailable')
		if (!r.ok) return { ready: false, file: null, followed: 0, reconciled: false, reason: r.reason }
		active = { file: r.file, cfg: a.cfg, pk: a.pk, H: r.H }
		return { ready: true, file: r.file, followed: 0, reconciled: false, reason: 'rebuilt' }
	} else {
		log(`[validatorClRewardPayout] guardian follow stopped reason=${res.reason} ${res.detail} cursor=${res.cursor}; retried on the next step`)
	}

	const clock = a.cfg.now ?? (() => Date.now())
	const everyMs = a.cfg.patrolEveryMs ?? GUARDIAN_PATROL_EVERY_MS
	const cursorNow = getGuardianStoreInstance(a.file).status().guardianCursor
	if (res.ok && cursorNow >= confirmedHead) caughtUpSinceStart = true
	let reconciled = false
	// The first patrol runs at the first catch-up after start; then one every 6 hours. Only the catch-up gates it.
	const patrolDue = caughtUpSinceStart && (lastPatrolAtMs === null || clock() - lastPatrolAtMs >= everyMs)
	if (patrolDue) {
		const now = getGuardianStoreInstance(a.file).status().guardianCursor
		const p = await reconcileGuardians(depsOf(a.cfg, a.file, a.pk), { atBlock: now, scope: 'all' })
		if (p.ok) {
			// The registered guardians are reconciled. A project list that could not be read is not: it raises an ALERT with a fixed
			// text, and the patrol clock is not advanced, so the next step retries the whole patrol. Nothing derived from it was written.
			if (p.projectListError !== undefined) {
				log(`[validatorClRewardPayout] ALERT guardian_project_list_unreadable reason=project_list_error; the registered guardians are reconciled, the project list is retried on the next patrol`)
			} else {
				lastPatrolAtMs = clock()
			}
			reconciled = true
			log(`[validatorClRewardPayout] guardian patrol checked=${p.checked} changes=${p.changes} unindexed=${p.unindexed.length} cursor=${p.cursor}`)
		} else {
			log(`[validatorClRewardPayout] ALERT guardian_reconcile_failed reason=${p.reason} ${p.detail}; retried on the next step`)
		}
	}

	const lag = confirmedHead - getGuardianStoreInstance(a.file).status().guardianCursor
	if (lag > (a.cfg.unsyncedAlertBlocks ?? GUARDIAN_UNSYNCED_ALERT_BLOCKS)) {
		log(`[validatorClRewardPayout] ALERT guardian_unsynced lag=${lag} blocks behind the confirmed head; rows of later blocks stay db_not_synced`)
	}
	return { ready: true, file: a.file, followed, reconciled, reason: res.ok ? 'ok' : res.reason }
}

/**
 * Targeted patrol of one guardian before its payment. Atomic, and the cursor does not move. A failure means the row waits:
 * the caller signs nothing for it this round.
 */
export async function refreshGuardianForPayee(gid: bigint): Promise<{ ok: true } | { ok: false; reason: string }> {
	const a = active
	if (!a) return { ok: false, reason: 'guardian_library_not_ready' }
	try {
		const cur = getGuardianStoreInstance(a.file).status().guardianCursor
		const p = await refreshGuardian(depsOf(a.cfg, a.file, a.pk), gid, cur)
		if (p.ok) return { ok: true }
		if (p.reason === 'commit_failed') {
			reopenGuardianStoreInstance(a.file)
			active = null
		}
		return { ok: false, reason: p.reason }
	} catch (e) {
		return { ok: false, reason: (e as Error).message }
	}
}

/** Finalized block number from the local node. A missing finalized block throws: the caller reports and pays nothing. */
export function ethersFinalizedTip(provider: ethers.JsonRpcProvider): () => Promise<number> {
	return async () => {
		const block = await provider.getBlock('finalized')
		if (!block) throw new Error('finalized block unavailable (fail closed; the guardian library does not advance)')
		return block.number
	}
}

/**
 * Path of the project pubkey list. CONET_CL_PROJECT_PUBKEYS_FILE may point elsewhere, but the list is still checked against
 * the pinned SHA256 and count on every use: the environment selects a path, never a check.
 */
export function defaultProjectPubkeysFile(): string {
	const fromEnv = process.env.CONET_CL_PROJECT_PUBKEYS_FILE?.trim() ?? ''
	if (fromEnv) return fromEnv
	return path.join(__dirname, '..', '..', GUARDIAN_PROJECT_PUBKEYS_DEFAULT_RELATIVE)
}
