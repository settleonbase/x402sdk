/**
 * CL 直读分类（CL-SIMPLE，取代已删除的守护库判定）。
 *
 * 依据：统一 CL 总 PM 架构概要（CLS4）；Peter 2026-12-17 18:03 批准「直读＋短 TTL 内存缓存」。
 * - 读链一律用显式块号（不用 finalized 标签）：validatorIndex → pubkey（现有 HttpBeaconPubkeySource）→ keccak → getNodeByValidatorPubkeyHash
 *   at block →（gid≠0 时）getNodeValidator(gid) at block，核回读 pubkey 的 keccak 与 pubkeyHash 是否一致。
 * - 异步预取 prefetchDirectResolutions 写入内存快照；同步查询 directResolveWithBinding 只读快照，绝不 await。
 * - 未预取、快照已过期、读链故障 三种情况一律得到 unknown，判定方走 retry，永不付款。
 * - 故障不写入成功缓存；仅本轮可见（faults），下一轮预取会重读。
 * 判定映射：stale 先于 gid0；gid0 → validUnbound；零受益人 → zero_beneficiary；其余 → bound。
 * 库判定的 binding_conflict（多个 validator 同 gid）在单键直读中不可判定，本模块不产生该理由（见回执）。
 */
import { ethers } from 'ethers'
import type { Resolution, UnknownReason, ValidatorBinding } from './clResolution'
import { ZERO_ADDRESS } from './clResolution'
import { classifyClPay, type ClPayChainRead, type ClPayLane } from './clPayClassify'
import { HttpBeaconPubkeySource, mapWithConcurrency, UNCONFIRMED_CONCURRENCY } from './guardianChainVerify'

/** Lifetime of a successful answer in the snapshot (memory only). The answer at an explicit block never changes; the TTL bounds memory. 待 Peter 定。 */
export const CL_DIRECT_RESOLUTION_TTL_MS = 60_000
/** One key's chain read may take at most this long; an answer after the budget is a fault. */
export const CL_DIRECT_READ_BUDGET_MS = 4_000

export type DirectKey = { validatorIndex: number; blockNumber: number }

/** The chain reads the direct path needs. All take an explicit block number. Every failure must throw. */
export interface DirectChainDeps {
	/** Finalized Beacon pubkey (0x-prefixed, 48 bytes) for a validator index. Throws on any failure. */
	pubkeyByIndex(validatorIndex: number): Promise<string>
	/** getNodeByValidatorPubkeyHash at this block. 0n means no guardian binding. Throws on failure. */
	guardianIdByPubkeyHashAt(pubkeyHash: string, blockNumber: number): Promise<bigint>
	/** getNodeValidator(guardianId) at this block: the pubkey, the withdrawal beneficiary and the active flag. Throws on failure. */
	nodeValidatorAt(guardianId: bigint, blockNumber: number): Promise<{ pubkey: string; beneficiary: string; active: boolean }>
	budgetMs?: number
	now?: () => number
}

/** chain: the chain answer of the same block read (pubkeyHash, active, beneficiary), null where no node was read (gid 0 or a fault). */
type SnapshotEntry = { resolution: Resolution; binding: ValidatorBinding | null; chain: ClPayChainRead | null; fetchedAtMs: number }
type FaultEntry = { reason: UnknownReason; fetchedAtMs: number }

/** Successful answers only. A value here is an answer, never a fault. */
const answers = new Map<string, SnapshotEntry>()
/** Faults of the latest prefetch. Visible to the synchronous lookup for the TTL, never served as an answer, and re-read next time. */
const faults = new Map<string, FaultEntry>()
/**
 * Keys whose validator pubkey hash changed between two reads (CLS6). A validator index maps to one beacon pubkey for good, so a change
 * is an integrity failure: sticky for the process, never re-read, never answered, always retry. Other changes between rounds (a stale
 * binding that becomes bound, a node beneficiary that changes) are legitimate state and are followed, not held.
 */
const conflicts = new Set<string>()

const BYTES48_RE = /^0x[0-9a-fA-F]{96}$/
const BYTES20_RE = /^0x[0-9a-fA-F]{40}$/

function keyOf(validatorIndex: number, blockNumber: number): string {
	return `${validatorIndex}:${blockNumber}`
}

function validKey(k: DirectKey): boolean {
	return Number.isSafeInteger(k.validatorIndex) && k.validatorIndex >= 0 && Number.isSafeInteger(k.blockNumber) && k.blockNumber >= 0
}

/** Chain deps for this process: the local Beacon, and the VDR's getNodeByValidatorPubkeyHash／getNodeValidator at an explicit block. */
export function directChainDeps(readContract: ethers.Contract): DirectChainDeps {
	const beacon = new HttpBeaconPubkeySource()
	return {
		pubkeyByIndex: (validatorIndex) => beacon.pubkeyByIndex(validatorIndex),
		guardianIdByPubkeyHashAt: async (pubkeyHash, blockNumber) =>
			BigInt(await readContract.getNodeByValidatorPubkeyHash!(pubkeyHash, { blockTag: blockNumber })),
		nodeValidatorAt: async (guardianId, blockNumber) => {
			const row = await readContract.getNodeValidator!(guardianId, { blockTag: blockNumber })
			return { pubkey: String(row.pubkey ?? row[0]), beneficiary: String(row.withdrawalBeneficiary ?? row[1]), active: Boolean(row.active ?? row[4]) }
		},
	}
}

function withBudget<T>(work: Promise<T>, budgetMs: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	const budget = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error('CL_DIRECT_READ_BUDGET')), budgetMs)
	})
	return Promise.race([work, budget]).finally(() => {
		if (timer !== undefined) clearTimeout(timer)
	})
}

/** One key's answer from the chain. Throws on any fault; the caller records the fault. */
async function readOne(deps: DirectChainDeps, k: DirectKey): Promise<SnapshotEntry> {
	const pubkey = await deps.pubkeyByIndex(k.validatorIndex)
	if (!BYTES48_RE.test(pubkey)) throw new Error('CL_DIRECT_PUBKEY_MALFORMED')
	const pubkeyHash = ethers.keccak256(pubkey).toLowerCase()
	const gid = await deps.guardianIdByPubkeyHashAt(pubkeyHash, k.blockNumber)
	const fetchedAtMs = (deps.now ?? Date.now)()
	if (gid === 0n) {
		return {
			resolution: { kind: 'validUnbound', reason: 'unregistered_gid0' },
			binding: { validatorIndex: k.validatorIndex, pubkeyHash, guardianId: 0n, beneficiary: '', stale: false },
			chain: null,
			fetchedAtMs,
		}
	}
	const row = await deps.nodeValidatorAt(gid, k.blockNumber)
	if (!BYTES48_RE.test(String(row.pubkey))) throw new Error('CL_DIRECT_NODE_PUBKEY_MALFORMED')
	if (!BYTES20_RE.test(String(row.beneficiary))) throw new Error('CL_DIRECT_NODE_BENEFICIARY_MALFORMED')
	const beneficiary = String(row.beneficiary).toLowerCase()
	const nodePubkeyHash = ethers.keccak256(String(row.pubkey)).toLowerCase()
	const stale = nodePubkeyHash !== pubkeyHash
	if (stale) {
		// CLS8b: stale is confirmed only when the replacing key maps back to the same guardian at the same block. Any other answer
		// (0, another id, or a failed read) throws: a fault, retried and holding B, never a stale and never an unbound.
		const back = await deps.guardianIdByPubkeyHashAt(nodePubkeyHash, k.blockNumber)
		if (back !== gid) throw new Error('CL_DIRECT_STALE_UNCONFIRMED')
	}
	const binding: ValidatorBinding = { validatorIndex: k.validatorIndex, pubkeyHash, guardianId: gid, beneficiary, stale }
	const chain: ClPayChainRead = { pubkeyHash: nodePubkeyHash, active: row.active, beneficiary }
	if (stale) return { resolution: { kind: 'unknown', reason: 'stale_reverse_mapping' }, binding, chain, fetchedAtMs }
	if (beneficiary === ZERO_ADDRESS) return { resolution: { kind: 'unknown', reason: 'zero_beneficiary' }, binding, chain, fetchedAtMs }
	return { resolution: { kind: 'bound', guardianId: gid, beneficiary }, binding, chain, fetchedAtMs }
}

/**
 * Asynchronous prefetch of the keys one judgement round will use. Never throws: a failed key becomes a fault for this round.
 * A key with a fresh successful answer is not read again. Must be awaited before the synchronous judgement section.
 */
export async function prefetchDirectResolutions(keys: readonly DirectKey[], deps: DirectChainDeps): Promise<void> {
	const now = deps.now ?? Date.now
	const budget = deps.budgetMs ?? CL_DIRECT_READ_BUDGET_MS
	const seen = new Set<string>()
	const todo: DirectKey[] = []
	for (const k of keys) {
		if (!validKey(k)) continue
		const key = keyOf(k.validatorIndex, k.blockNumber)
		if (seen.has(key)) continue
		seen.add(key)
		if (conflicts.has(key)) continue
		const a = answers.get(key)
		if (a && now() - a.fetchedAtMs < CL_DIRECT_RESOLUTION_TTL_MS) continue
		todo.push(k)
	}
	await mapWithConcurrency(todo, UNCONFIRMED_CONCURRENCY, async (k) => {
		const key = keyOf(k.validatorIndex, k.blockNumber)
		try {
			const entry = await withBudget(readOne(deps, k), budget)
			const prior = answers.get(key)
			if (prior && prior.binding && entry.binding && prior.binding.pubkeyHash !== entry.binding.pubkeyHash) {
				// CLS6: the beacon pubkey of this validator index changed. Hold the key as a data conflict; nothing is paid for it.
				conflicts.add(key)
				answers.delete(key)
				faults.set(key, { reason: 'data_conflict', fetchedAtMs: now() })
				return
			}
			answers.set(key, entry)
			faults.delete(key)
		} catch {
			answers.delete(key)
			faults.set(key, { reason: 'chain_read_failed', fetchedAtMs: now() })
		}
	})
}

/**
 * Synchronous lookup against the snapshot. Never awaits and never reads the chain. A key that was not prefetched, whose answer
 * has expired, or that is absent from the snapshot is unknown(not_prefetched); a faulted key is unknown(chain_read_failed).
 */
export interface DirectJudgement {
	resolution: Resolution
	binding: ValidatorBinding | null
	chain: ClPayChainRead | null
}

export function directResolveWithBinding(validatorIndex: number, blockNumber: number, nowMs: number = Date.now()): DirectJudgement {
	if (!validKey({ validatorIndex, blockNumber })) return { resolution: { kind: 'unknown', reason: 'malformed' }, binding: null, chain: null }
	const key = keyOf(validatorIndex, blockNumber)
	if (conflicts.has(key)) return { resolution: { kind: 'unknown', reason: 'data_conflict' }, binding: null, chain: null }
	const a = answers.get(key)
	if (a && nowMs - a.fetchedAtMs < CL_DIRECT_RESOLUTION_TTL_MS) {
		return { resolution: a.resolution, binding: a.binding ? { ...a.binding } : null, chain: a.chain ? { ...a.chain } : null }
	}
	const f = faults.get(key)
	if (f && nowMs - f.fetchedAtMs < CL_DIRECT_RESOLUTION_TTL_MS) {
		return { resolution: { kind: 'unknown', reason: f.reason }, binding: null, chain: null }
	}
	return { resolution: { kind: 'unknown', reason: 'not_prefetched' }, binding: null, chain: null }
}

/** Test seam: empties the snapshot. Production never calls this. */
export function resetDirectSnapshotForTest(): void {
	answers.clear()
	faults.clear()
	conflicts.clear()
}

/**
 * The judgement of one row for the synchronous sections: the snapshot answer (directResolveWithBinding) classified by the lane rules.
 * inProjectList is the pubkey hash of the row against the project list (projectHashes, lowercase keccak256 hashes). A key the snapshot
 * does not hold, or holds as a fault, is retry, never paid. No chain read here.
 * CLS6: projectHashes null means the project list is not loaded or failed its SHA256/count check. Then every row of the key is retry
 * with reason project_list_unavailable (fail closed: gid 0 cannot be split without the list, and nothing is paid meanwhile).
 */
export function judgeDirectRow(
	validatorIndex: number,
	blockNumber: number,
	amountWei: bigint,
	projectHashes: ReadonlySet<string> | null,
	nowMs: number = Date.now()
): ClPayLane {
	if (projectHashes === null) return { lane: 'retry', reason: 'project_list_unavailable' }
	const { resolution, binding, chain } = directResolveWithBinding(validatorIndex, blockNumber, nowMs)
	const rowPubkeyHash = binding?.pubkeyHash ? binding.pubkeyHash.toLowerCase() : null
	const inProjectList = rowPubkeyHash !== null && projectHashes.has(rowPubkeyHash)
	return classifyClPay({ resolution, rowPubkeyHash, inProjectList, chain: resolution.kind === 'bound' ? chain : null, amountWei })
}
