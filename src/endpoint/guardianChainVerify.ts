/**
 * Chain check for validator_pubkey_unknown.
 *
 * The local guardian store stays the primary judgement. The chain is consulted only for a row the store cannot bind, and only
 * to confirm "no guardian binding at the finalized block". Steps for one validator index:
 * 1. Beacon (local 127.0.0.1:4100) finalized validators/{index} gives the pubkey. 404 means not yet finalized: retry.
 * 2. pubkeyHash = keccak256(pubkey). The pubkey of an index is immutable, so no block alignment is needed here.
 * 3. N_f = the finalized block number (eth_getBlockByNumber('finalized')). A failed read: retry.
 * 4. The local guardian cursor must be >= N_f. Otherwise the store has not seen N_f yet: retry.
 * 5. eth_call getNodeByValidatorPubkeyHash(pubkeyHash) at the explicit block number N_f (never the 'finalized' tag).
 *    A failed read: retry. guardianId > 0 means the chain binds this pubkey while the store does not: bound_on_chain (the
 *    caller runs a targeted patrol and keeps the row unconfirmed). guardianId == 0 is unbound.
 *
 * The caller re-reads the store after this verdict. A row joins the project wallet only if the store is still unknown at that
 * moment, so a late binding always wins and goes to settle.
 *
 * Retries are paced here: a per-index entry with exponential backoff (30 s initially, doubling, capped at 10 min). The set of
 * entries is rebuilt from the unresolved sidecar on every pass, so after a restart it matches the sidecar. Each flush checks at most
 * UNCONFIRMED_BATCH_MAX indexes, at most UNCONFIRMED_CONCURRENCY at a time. HTTP reads only; no WebSocket, no subscription RPC.
 */
import { ethers } from 'ethers'

export const UNCONFIRMED_BATCH_MAX = 64
export const UNCONFIRMED_CONCURRENCY = 4
export const UNCONFIRMED_BACKOFF_INITIAL_MS = 30_000
export const UNCONFIRMED_BACKOFF_CAP_MS = 600_000
/**
 * One chain check may take at most this long. An answer after the budget is a retry, so a hung read cannot hold the flush job past
 * its watchdog (a flush job that times out keeps the signing lane busy until it settles).
 */
export const UNCONFIRMED_CHECK_BUDGET_MS = 4_000

/** Beacon answered 404 for the index: the validator is not in the finalized state. Retry. */
export class BeaconNotFoundError extends Error {}
/** Beacon could not give a valid answer (timeout, error status, malformed body). Retry. */
export class BeaconUnavailableError extends Error {}

export interface ChainVerifyDeps {
	/** Finalized Beacon pubkey (0x-prefixed, 48 bytes) for a validator index. Throws BeaconNotFoundError or BeaconUnavailableError. */
	pubkeyByIndex(validatorIndex: number): Promise<string>
	/** The finalized block number of the node. Throws when it is unavailable. */
	finalizedBlock(): Promise<number>
	/** eth_call getNodeByValidatorPubkeyHash at this explicit block number. Returns the guardianId (0n when none). Throws on failure. */
	guardianIdByPubkeyHashAt(pubkeyHash: string, blockNumber: number): Promise<bigint>
	/** The local guardian store's cursor (guardianCursor). */
	localCursor(): number
}

export type UnconfirmedRetryReason = 'beacon_not_found' | 'beacon_unavailable' | 'finalized_unavailable' | 'cursor_below_finalized' | 'chain_read_failed'

export type UnconfirmedVerdict =
	| { kind: 'unbound'; atBlock: number; pubkeyHash: string }
	| { kind: 'bound_on_chain'; guardianId: bigint; atBlock: number; pubkeyHash: string }
	| { kind: 'retry'; reason: UnconfirmedRetryReason }

/** Runs the chain check for one validator index. Never throws: every failure is a retry verdict. */
export async function verifyUnknownValidatorOnChain(deps: ChainVerifyDeps, validatorIndex: number): Promise<UnconfirmedVerdict> {
	let pubkey: string
	try {
		pubkey = await deps.pubkeyByIndex(validatorIndex)
	} catch (e) {
		return { kind: 'retry', reason: e instanceof BeaconNotFoundError ? 'beacon_not_found' : 'beacon_unavailable' }
	}
	const pubkeyHash = ethers.keccak256(pubkey).toLowerCase()
	let nf: number
	try {
		nf = await deps.finalizedBlock()
	} catch {
		return { kind: 'retry', reason: 'finalized_unavailable' }
	}
	if (!Number.isSafeInteger(nf) || nf < 0) return { kind: 'retry', reason: 'finalized_unavailable' }
	if (deps.localCursor() < nf) return { kind: 'retry', reason: 'cursor_below_finalized' }
	let guardianId: bigint
	try {
		guardianId = await deps.guardianIdByPubkeyHashAt(pubkeyHash, nf)
	} catch {
		return { kind: 'retry', reason: 'chain_read_failed' }
	}
	if (guardianId > 0n) return { kind: 'bound_on_chain', guardianId, atBlock: nf, pubkeyHash }
	return { kind: 'unbound', atBlock: nf, pubkeyHash }
}

/** Exponential backoff after the n-th undecided attempt (n >= 1): 30 s, 60 s, 120 s, ... capped at 10 min. */
export function unconfirmedBackoffMs(attempts: number): number {
	if (attempts <= 0) return 0
	const exp = Math.min(attempts - 1, 30)
	return Math.min(UNCONFIRMED_BACKOFF_CAP_MS, UNCONFIRMED_BACKOFF_INITIAL_MS * 2 ** exp)
}

export interface UnconfirmedEntry {
	firstSeenMs: number
	attempts: number
	nextAtMs: number
}

/**
 * The pending check set, memory only. Keyed by validatorIndex: a parked unconfirmed row carries no pubkey, so its pubkeyHash is
 * known only after the Beacon read. The set is rebuilt from the unresolved sidecar on every pass (restart included).
 */
export class UnconfirmedChecks {
	private readonly entries = new Map<number, UnconfirmedEntry>()

	constructor(private readonly now: () => number = () => Date.now()) {}

	/** Makes the set equal to the given indexes: new ones are due at once, vanished ones are dropped. */
	rebuild(validatorIndexes: Iterable<number>): void {
		const want = new Set(validatorIndexes)
		for (const k of [...this.entries.keys()]) if (!want.has(k)) this.entries.delete(k)
		const t = this.now()
		for (const k of want) if (!this.entries.has(k)) this.entries.set(k, { firstSeenMs: t, attempts: 0, nextAtMs: t })
	}

	/** Indexes whose next attempt is due, oldest first, at most limit. */
	due(limit: number = UNCONFIRMED_BATCH_MAX): number[] {
		const t = this.now()
		return [...this.entries.entries()]
			.filter(([, e]) => e.nextAtMs <= t)
			.sort((a, b) => a[1].firstSeenMs - b[1].firstSeenMs || a[0] - b[0])
			.slice(0, limit)
			.map(([k]) => k)
	}

	/** Records an attempt that did not decide the row (retry, bound_on_chain, or the store still unknown): back off. */
	recordAttempt(validatorIndex: number): void {
		const e = this.entries.get(validatorIndex)
		if (!e) return
		e.attempts += 1
		e.nextAtMs = this.now() + unconfirmedBackoffMs(e.attempts)
	}

	/** Forgets an index once it is decided (the row left the sidecar or the store now binds it). */
	forget(validatorIndex: number): void {
		this.entries.delete(validatorIndex)
	}

	get(validatorIndex: number): UnconfirmedEntry | undefined {
		const e = this.entries.get(validatorIndex)
		return e ? { ...e } : undefined
	}

	size(): number {
		return this.entries.size
	}

	keys(): number[] {
		return [...this.entries.keys()].sort((a, b) => a - b)
	}
}

/** Runs fn over items with at most limit in flight. Results keep the input order. */
export async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length)
	let next = 0
	const worker = async (): Promise<void> => {
		while (next < items.length) {
			const i = next++
			out[i] = await fn(items[i]!)
		}
	}
	await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, () => worker()))
	return out
}

/** Beacon REST finalized validators/{index}. Local base only (127.0.0.1:4100 by default); no WebSocket and no fallback base. */
export class HttpBeaconPubkeySource {
	constructor(
		private readonly base: string = 'http://127.0.0.1:4100',
		private readonly timeoutMs: number = 5_000
	) {}

	async pubkeyByIndex(validatorIndex: number): Promise<string> {
		if (!Number.isSafeInteger(validatorIndex) || validatorIndex < 0) throw new BeaconUnavailableError('index')
		const url = this.base.replace(/\/+$/, '') + '/eth/v1/beacon/states/finalized/validators/' + String(validatorIndex)
		let res: Response
		try {
			res = await fetch(url, { method: 'GET', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(this.timeoutMs) })
		} catch {
			throw new BeaconUnavailableError('transport')
		}
		if (res.status === 404) throw new BeaconNotFoundError('404')
		if (!res.ok) throw new BeaconUnavailableError('HTTP ' + String(res.status))
		let body: unknown
		try {
			body = await res.json()
		} catch {
			throw new BeaconUnavailableError('json')
		}
		const pubkey = String((body as { data?: { validator?: { pubkey?: unknown } } })?.data?.validator?.pubkey ?? '')
		if (!/^0x[0-9a-fA-F]{96}$/.test(pubkey)) throw new BeaconUnavailableError('pubkey')
		return pubkey.toLowerCase()
	}
}
