import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { formatEther, getAddress } from 'ethers'
import type { Alerter } from './alerts'
import type { AuditLog } from './audit'
import type { GasKeeperChain } from './config'
import type { Keyring } from './keyring'
import { PM_LAB_INITIAL_GAS_CLIENT, PM_LAB_INITIAL_GAS_IDEMPOTENCY_KEY } from './pmLabInitialGas'
import { errorMessage } from './redact'
import type { RegistryBody } from './registry'
import type { TxManager } from './txManager'

/** Plain native transfer gas. The PM must keep at least this times the worst fee. */
export const NATIVE_TOPUP_GAS_LIMIT = 21_000n

/**
 * Oracle quote authorization gas. Production policy maxGas is 200000 and has
 * no maxGasPriceGwei, so the live fee ceiling is whatever the network asks.
 * The keeper must not raise this number; a higher fee only raises quoteNeed.
 */
export const ORACLE_QUOTE_GAS_LIMIT = 200_000n

/** Internal role that signs PM top-ups. Not a daemon client and not an admin-socket identity. */
export const GAS_KEEPER_CLIENT = 'gas-keeper'

/** Quote daemon. It may use its own RPC socket. It cannot open the gas-keeper path. */
export const ORACLE_DAEMON_CLIENT = 'oracle-daemon'

/** BeamioOracle on CoNET. Native value must never be sent here. */
export const BEAMIO_ORACLE_CONTRACT = '0x77CB8358c5a37aB7190b0A2C7EaA7fEeDCF11008'

/**
 * Quote-signing owner wallet. Tests and the install example may name this address.
 * It is not a funding bypass: a top-up still requires the whitelist, the active
 * `beamio_oracle_owner` registration, and `owner()`.
 */
export const ORACLE_OWNER_WALLET_EXAMPLE = '0xccB259772944c1c8Ff9b3F877cD81519c33063EE'

/** Only this registry array may receive a top-up in this phase. */
export const ORACLE_OWNER_ARRAY = 'beamio_oracle_owner'

/** CoNET. Base (8453) and every other chain are refused. */
export const GAS_KEEPER_CHAIN_ID = 224422
export const LAB_POSTSIGN_CHAIN_ID = GAS_KEEPER_CHAIN_ID
export const LAB_POSTSIGN_THRESHOLD_WEI = 10_000_000_000_000_000n
export const LAB_POSTSIGN_TARGET_WEI = 100_000_000_000_000_000n
/**
 * Global Gas rule (conet-gas-policy): ordinary auto-pay pauses above 0.03 Gwei. A post-sign top-up of a `postSignArray` (Lab) wallet uses this fixed
 * ceiling as its fee cap; it does not read the shared per-chain `maxFeePerGasWei`, which belongs to the other keeper wallets.
 */
export const LAB_POSTSIGN_MAX_FEE_WEI = 30_000_000n
/**
 * CL signing-wallet cluster top-up. Separate from the Lab post-sign constants above, which are not changed.
 * A wallet below 0.01 CNET is topped up by a fixed 0.5 CNET, at no more than 0.03 Gwei, from the PM balance only. The top-up is requested while
 * the wallet signs a payment, beside that signature, and the PM sends one cluster top-up at a time.
 */
export const CL_CLUSTER_CHAIN_ID = GAS_KEEPER_CHAIN_ID
export const CL_CLUSTER_GAS_THRESHOLD_WEI = 10_000_000_000_000_000n
export const CL_CLUSTER_GAS_TOPUP_WEI = 500_000_000_000_000_000n
/** Minimum spacing of event-driven cluster retry sweeps. Inside it a sweep is coalesced away; there is no timer. */
export const CLUSTER_RETRY_MIN_INTERVAL_MS = 5_000
export const CL_CLUSTER_GAS_MAX_FEE_WEI = 30_000_000n
/** A top-up in flight that has held the PM lane for longer than this raises a critical alert. It arms no timer. */
export const CL_CLUSTER_LANE_BLOCKED_MS = 10 * 60 * 1000

/**
 * The amount one cluster top-up sends: the amount of an open top-up row when that row is reused, otherwise the fixed CL_CLUSTER_GAS_TOPUP_WEI. The
 * preview of a fund step and the keeper both call this function, so the amount a fund step shows is the amount the keeper transfers.
 */
export function clusterTopUpAmountWei(reusedRowAmountWei?: string): bigint {
	return reusedRowAmountWei === undefined ? CL_CLUSTER_GAS_TOPUP_WEI : BigInt(reusedRowAmountWei)
}

/** A cluster wallet needs a top-up while its balance is below the threshold. The preview of a fund step and the keeper both use this rule. */
export function clusterTopUpNeeded(balanceWei: bigint): boolean {
	return balanceWei < CL_CLUSTER_GAS_THRESHOLD_WEI
}

const OWNER_CALL = '0x8da5cb5b'

const GAS_TOPUP_RPC_METHODS = new Set(['gas.run', 'gas_run', 'signer_gasRun', 'signer_topup', 'signer_gasStatus'])

/** Client RPC has no gas-keeper method. oracle-daemon is refused by name. */
export function gasTopupRpcRefusal(method: string, client: string): 'oracle-daemon' | 'client-rpc' | null {
	if (!GAS_TOPUP_RPC_METHODS.has(method)) return null
	if (client === ORACLE_DAEMON_CLIENT) return 'oracle-daemon'
	return 'client-rpc'
}

/** Admin `gas run` takes no caller and no target. It cannot be aimed by oracle-daemon. */
export function adminGasRunRefusal(args: Record<string, unknown>): 'oracle-daemon' | 'caller-or-target' | null {
	if (args.client === ORACLE_DAEMON_CLIENT) return 'oracle-daemon'
	if ('client' in args || 'address' in args || 'to' in args || 'wallets' in args) return 'caller-or-target'
	return null
}

export function explicitBusinessWallets(cfg: GasKeeperChain): string[] {
	const out: string[] = []
	const seen = new Set<string>()
	for (const raw of cfg.wallets ?? []) {
		const addr = getAddress(raw)
		const key = addr.toLowerCase()
		if (seen.has(key)) continue
		seen.add(key)
		out.push(addr)
	}
	return out
}

export type TopupRefusalReason = 'contract' | 'code' | 'denied' | 'other-array' | 'unregistered' | 'inactive' | 'not-owner' | 'ineligible-pending'

export type TopupRefusal = { address: string; reason: TopupRefusalReason }

export type OwnerReader = {
	getCode(address: string): Promise<string>
	call(tx: { to: string; data: string }): Promise<string>
}

/**
 * Standard empty code is exactly `0x` after trimming. `0x00` and `0x0000` are
 * bytecode. A missing, non-hex, or odd-length value is not empty.
 */
export function isEmptyRuntimeCode(code: string | null | undefined): boolean {
	if (typeof code !== 'string') return false
	return code.trim().toLowerCase() === '0x'
}

/** ABI address word: exactly 32 bytes, high 12 bytes zero. Anything else is unreadable. */
export function decodeAddressWord(raw: string): string | null {
	if (typeof raw !== 'string') return null
	const trimmed = raw.trim().toLowerCase()
	const hex = trimmed.startsWith('0x') ? trimmed.slice(2) : trimmed
	if (!/^[0-9a-f]{64}$/.test(hex)) return null
	if (!/^0{24}/.test(hex)) return null
	try {
		return getAddress(`0x${hex.slice(24)}`)
	} catch {
		return null
	}
}

/**
 * Whitelist ∩ active `beamio_oracle_owner` on this chain ∩ `BeamioOracle.owner()`.
 * The oracle contract and any address with runtime code are refused even when the
 * other two sets name them. The example owner constant is not consulted.
 */
export async function selectOracleOwnerRecipients(
	chainId: number,
	whitelist: readonly string[],
	registry: RegistryBody,
	denied: ReadonlySet<string>,
	reader: OwnerReader,
): Promise<{ owner: string | null; fund: string[]; refused: TopupRefusal[] }> {
	const refused: TopupRefusal[] = []
	const fund: string[] = []
	let owner: string | null = null
	try {
		owner = decodeAddressWord(await reader.call({ to: BEAMIO_ORACLE_CONTRACT, data: OWNER_CALL }))
	} catch {
		owner = null
	}
	const active = new Set<string>()
	const retiredOracle = new Set<string>()
	const other = new Set<string>()
	for (const arr of registry.arrays) {
		if (!arr.chains.includes(chainId)) continue
		const addrs: string[] = []
		for (const raw of arr.addresses) {
			try {
				addrs.push(getAddress(raw).toLowerCase())
			} catch {
				// A malformed registry row cannot enter the intersection.
			}
		}
		if (arr.name === ORACLE_OWNER_ARRAY && arr.status === 'active') {
			for (const addr of addrs) active.add(addr)
		} else if (arr.name === ORACLE_OWNER_ARRAY) {
			for (const addr of addrs) retiredOracle.add(addr)
		} else {
			for (const addr of addrs) other.add(addr)
		}
	}
	const seen = new Set<string>()
	for (const raw of whitelist) {
		const addr = getAddress(raw)
		const key = addr.toLowerCase()
		if (seen.has(key)) continue
		seen.add(key)
		if (key === BEAMIO_ORACLE_CONTRACT.toLowerCase()) {
			refused.push({ address: addr, reason: 'contract' })
			continue
		}
		if (denied.has(key)) {
			refused.push({ address: addr, reason: 'denied' })
			continue
		}
		let code = ''
		try {
			code = await reader.getCode(addr)
		} catch {
			refused.push({ address: addr, reason: 'code' })
			continue
		}
		if (!isEmptyRuntimeCode(code)) {
			refused.push({ address: addr, reason: 'code' })
			continue
		}
		if (!active.has(key)) {
			if (other.has(key)) refused.push({ address: addr, reason: 'other-array' })
			else if (retiredOracle.has(key)) refused.push({ address: addr, reason: 'inactive' })
			else refused.push({ address: addr, reason: 'unregistered' })
			continue
		}
		if (!owner || owner.toLowerCase() !== key) {
			refused.push({ address: addr, reason: 'not-owner' })
			continue
		}
		fund.push(addr)
	}
	return { owner, fund, refused }
}

/**
 * Post-sign eligibility through ONE configured registry array (config `postSignArray`), for wallets that already passed the explicit
 * `wallets` whitelist. The address must be in exactly one array on this chain and that array must be the named, ACTIVE one; it must not be
 * denied, not the oracle contract, and a plain account (empty runtime code). No `owner()` requirement. The oracle-owner array can never be
 * named here. A address that is also in any other array (active or retired) is refused.
 */
export async function isPostSignArrayTarget(
	chainId: number,
	address: string,
	registry: RegistryBody,
	denied: ReadonlySet<string>,
	reader: Pick<OwnerReader, 'getCode'>,
	arrayName: string | undefined,
): Promise<{ ok: boolean; reason?: string }> {
	if (!arrayName || arrayName === ORACLE_OWNER_ARRAY) return { ok: false, reason: 'not-configured' }
	const key = getAddress(address).toLowerCase()
	if (key === BEAMIO_ORACLE_CONTRACT.toLowerCase()) return { ok: false, reason: 'contract' }
	if (denied.has(key)) return { ok: false, reason: 'denied' }
	let named = false
	let namedActive = false
	let other = false
	for (const arr of registry.arrays) {
		if (!arr.chains.includes(chainId)) continue
		if (!arr.addresses.some((raw) => { try { return getAddress(raw).toLowerCase() === key } catch { return false } })) continue
		if (arr.name === arrayName) { named = true; if (arr.status === 'active') namedActive = true } else other = true
	}
	if (other) return { ok: false, reason: 'other-array' }
	if (!named) return { ok: false, reason: 'unregistered' }
	if (!namedActive) return { ok: false, reason: 'inactive' }
	let code = ''
	try { code = await reader.getCode(getAddress(address)) } catch { return { ok: false, reason: 'code' } }
	if (!isEmptyRuntimeCode(code)) return { ok: false, reason: 'code' }
	return { ok: true }
}

/** Active members of one registry array on a chain, lowercase (used to keep the periodic keeper off post-sign-only wallets). */
export function activeArrayAddresses(registry: RegistryBody, chainId: number, arrayName: string | undefined): Set<string> {
	const out = new Set<string>()
	if (!arrayName) return out
	for (const arr of registry.arrays) {
		if (arr.name !== arrayName || arr.status !== 'active' || !arr.chains.includes(chainId)) continue
		for (const raw of arr.addresses) { try { out.add(getAddress(raw).toLowerCase()) } catch { /* malformed row cannot enter */ } }
	}
	return out
}

/**
 * Eligibility of a CL cluster signing wallet for a top-up. It is deliberately not `isPostSignArrayTarget`: the wallet must be an
 * ACTIVE member of the named CL array, not the PM, not denied, and a plain account. The PM is refused even if it is in the array.
 */
export async function isClusterArrayTarget(
	chainId: number,
	address: string,
	registry: RegistryBody,
	pm: string,
	denied: ReadonlySet<string>,
	reader: Pick<OwnerReader, 'getCode'>,
	arrayName: string,
): Promise<{ ok: boolean; reason?: string }> {
	const key = getAddress(address).toLowerCase()
	if (key === getAddress(pm).toLowerCase()) return { ok: false, reason: 'pm' }
	if (denied.has(key)) return { ok: false, reason: 'denied' }
	if (!activeArrayAddresses(registry, chainId, arrayName).has(key)) return { ok: false, reason: 'not-active-member' }
	let code = ''
	try { code = await reader.getCode(getAddress(address)) } catch { return { ok: false, reason: 'code' } }
	if (!isEmptyRuntimeCode(code)) return { ok: false, reason: 'code' }
	return { ok: true }
}

export type SpendStatus = 'pending' | 'settled' | 'released'

export type SpendRow = {
	idempotencyKey: string
	chainId: string
	address: string
	amountWei: string
	recordedAt: string
	status: SpendStatus
	attempt: number
	hash?: string
}

type KeeperState = { version: 2; spend: SpendRow[] }

type TopupReceipt = { hash?: string; status?: string; duplicate?: boolean; createdAt?: string }
/** Statuses that settle a top-up row (settleOpenRow returns 'clear' for them); matches the txManager terminal statuses. */
const TERMINAL_TOPUP_STATUSES: ReadonlySet<string> = new Set(['mined', 'reverted', 'rejected'])

/**
 * Tops up the oracle owner wallet from the PM key only.
 * An address is funded only when it is on the explicit whitelist, in the active
 * `beamio_oracle_owner` array, and equal to `BeamioOracle.owner()`.
 * An empty whitelist tops up nobody. Other arrays are not scanned.
 * The oracle contract is never a recipient. Locked signers do not sign.
 * oracle-daemon cannot invoke this over RPC or the admin socket.
 */
export class GasKeeper {
	private timer?: ReturnType<typeof setTimeout>
	private stopped = true
	private running = false
	private queue: Promise<void> = Promise.resolve()
	private postSignActive = new Map<string, Promise<void>>()
	private clusterArray?: string
	/** Receives each balance a cluster wallet is read at: its signing read and admission read. Set by enableClusterGas; it only observes. */
	private clusterBalance?: (address: string, balanceWei: bigint) => void
	/**
	 * The cluster top-up switch (config.clSignerPool.clusterTopUp), given by enableClusterGas. False means no cluster top-up is attempted at all.
	 * It is independent of config.gasKeeper.enabled and starts no timer.
	 */
	private clusterTopUpEnabled = false
	/** When the last event-driven retry sweep started. */
	private lastSweepAt?: number
	/**
	 * Sweep events that arrived inside the window and were deferred, not dropped. `unscoped`: one of them named no wallet, so the next sweep covers every held
	 * wallet. `excepts`: the wallets the deferred events named; the next sweep still retries each of them.
	 */
	private deferredSweep?: { unscoped: boolean; excepts: Set<string> }
	/**
	 * The cluster top-up requests not yet funded, in request order. A request does not hold its wallet out of the queue: the wallet keeps signing while its request waits.
	 * `laneWait` = the attempt waits for the PM lane, and the lane's release retries it.
	 * `busy` = an attempt is queued or running.
	 * `again` = an event arrived meanwhile, so one more attempt follows (events are coalesced, never stacked).
	 * `watch` = the unsubscribe of the terminal-record listener that waits for a broadcast top-up.
	 */
	private readonly clusterHolds = new Map<string, { promise: Promise<void>; resolve: () => void; busy: boolean; again: boolean; watch?: () => void; laneWait?: boolean }>()
	/** The one terminal-record listener that waits for the top-up holding the PM lane, and that top-up's key. */
	private laneWatch?: () => void
	private laneWatchKey?: string

	constructor(
		private readonly chains: Record<string, GasKeeperChain>,
		private readonly intervalMs: number,
		private readonly txm: TxManager,
		private readonly keyring: Keyring,
		private readonly registry: () => RegistryBody | null,
		private readonly denied: () => Set<string>,
		private readonly alerter: Alerter,
		private readonly audit: AuditLog,
		private readonly statePath: string,
		private readonly postSignEnabled = false,
		/** Clock of the retry-sweep spacing. Injected by tests; the default is the wall clock. */
		private readonly clock: () => number = Date.now,
	) {}

	start(): void {
		if (this.timer !== undefined || !this.keyring.unlocked) return
		this.stopped = false
		const schedule = (): void => {
			if (this.stopped || !this.keyring.unlocked) return
			this.timer = setTimeout(() => {
				this.timer = undefined
				void this.runOnce().finally(() => schedule())
			}, this.intervalMs)
		}
		schedule()
		void this.runOnce()
	}

	stop(): void {
		this.stopped = true
		if (this.timer !== undefined) clearTimeout(this.timer)
		this.timer = undefined
		// The receipt watches of held cluster wallets end with the keeper; the next unlock requests a fresh attempt.
		for (const hold of this.clusterHolds.values()) this.cancelTopupWatch(hold)
		this.cancelLaneWatch()
	}

	private serialize<T>(task: () => Promise<T>): Promise<T> {
		const run = this.queue.then(task, task)
		this.queue = run.then(() => undefined, () => undefined)
		return run
	}

	/** Check every newly produced signing wallet against CoNET. Funding still uses the
	 * existing GasKeeper whitelist, active registry/owner checks, budgets, and durable rows. */
	async afterSuccessfulSignature(rawAddress: string): Promise<void> {
		let address: string
		try { address = getAddress(rawAddress) } catch { return }
		const key = address.toLowerCase()
		const active = this.postSignActive.get(key)
		if (active) return active
		const run = this.serialize(() => this.checkPostSign(address)).finally(() => this.postSignActive.delete(key))
		this.postSignActive.set(key, run)
		return run
	}

	/**
	 * Names the CL registry array whose ACTIVE members are cluster signing wallets. Without it, no cluster top-up runs.
	 * `observeBalance` gets every balance this keeper reads for a cluster wallet, the signing and admission reads.
	 * `topUpEnabled` is config.clSignerPool.clusterTopUp. It defaults to false: while it is false
	 * every cluster top-up attempt defers and funds nothing. Enabling it starts no timer.
	 */
	enableClusterGas(arrayName: string, observeBalance?: (address: string, balanceWei: bigint) => void, topUpEnabled = false): void {
		this.clusterArray = arrayName
		this.clusterBalance = observeBalance
		this.clusterTopUpEnabled = topUpEnabled
	}

	/**
	 * Requests one top-up for a cluster wallet, without holding it out of the queue. Resolves when the balance is at least
	 * CL_CLUSTER_GAS_THRESHOLD_WEI after confirmation. A failed or unconfirmed attempt keeps the request open for a later event.
	 * Each call requests one attempt: the caller is an event (a signing balance read, an admission, a completion, an unlock or a request), never a timer. One open row
	 * per wallet, so a repeated call never sends twice.
	 */
	holdClusterWallet(rawAddress: string): Promise<void> {
		const address = getAddress(rawAddress).toLowerCase()
		let hold = this.clusterHolds.get(address)
		if (!hold) {
			let resolve!: () => void
			const promise = new Promise<void>((res) => { resolve = res })
			hold = { promise, resolve, busy: false, again: false }
			this.clusterHolds.set(address, hold)
			this.audit.write({ event: 'cl.cluster.gas.hold', chainId: CL_CLUSTER_CHAIN_ID, address })
		}
		this.attemptClusterHold(address)
		return hold.promise
	}

	/**
	 * Event-driven retry: an admitted request, or another cluster wallet's completion, gives every held wallet one attempt. There is no timer and no
	 * periodic balance read. `except` is the wallet whose own event this is. An event inside the sweep window is deferred, not dropped: the next
	 * inbound event after the window runs one sweep that covers it. With no later event the deferred sweep waits, and nothing reads the chain meanwhile.
	 */
	retryClusterHolds(except?: string): void {
		const skip = except === undefined ? undefined : getAddress(except).toLowerCase()
		if (this.inSweepWindow()) {
			const deferred = this.deferredSweep ?? (this.deferredSweep = { unscoped: false, excepts: new Set<string>() })
			if (skip === undefined) deferred.unscoped = true
			else deferred.excepts.add(skip)
			return
		}
		this.runSweep(skip)
	}

	/**
	 * An operator event (an unlock, or the admin `gas run`) runs one sweep over the held wallets at once, even inside the window, and so covers any
	 * deferred event. It arms no timer.
	 */
	retryClusterHoldsNow(): void {
		this.runSweep(undefined)
	}

	/**
	 * The amount a fund step for this wallet would send when an open top-up row is reused, or undefined when the amount is the fixed top-up.
	 * It follows the same row gate as clusterAttempt. It reads the keeper state file and memory only, never the chain.
	 */
	openTopupAmountWei(rawAddress: string): string | undefined {
		const state = this.loadState()
		if (!state) return undefined
		const row = openRow(state, String(CL_CLUSTER_CHAIN_ID), getAddress(rawAddress).toLowerCase())
		if (!row) return undefined
		return this.settleOpenRow(row) === 'resume' ? row.amountWei : undefined
	}

	/** Reads one cluster wallet's Gas balance once, for admission. The read is recorded like every other cluster read; no top-up follows from it here. */
	async readClusterBalance(rawAddress: string): Promise<bigint> {
		const address = getAddress(rawAddress)
		const balance = await this.readBalance(this.txm.provider(CL_CLUSTER_CHAIN_ID), address)
		this.observeClusterBalance(address, balance)
		return balance
	}

	/**
	 * The first in-flight top-up row of another cluster wallet, or undefined when the PM lane is free. Only the rows of the active members of the cluster
	 * array count: Lab and other PM rows do not. Only a row whose txManager record is `sent` (broadcast, not yet terminal) holds the lane. A stuck row and a
	 * row with a hash but no record each raise a critical alert here and hold nothing: their own wallet keeps its state and sends nothing. A record in an unknown status raises the same kind of alert. A row never broadcast
	 * (no hash, no record) holds nothing either. Each row is settled from its txManager record first, so a row that has turned terminal frees the lane at once.
	 * It reads the keeper state and memory only, never the chain.
	 */
	private laneHolder(state: KeeperState, chainKey: string, self: string): SpendRow | undefined {
		const reg = this.registry()
		const members = reg ? activeArrayAddresses(reg, CL_CLUSTER_CHAIN_ID, this.clusterArray) : new Set<string>()
		let holder: SpendRow | undefined
		let settled = false
		for (const row of state.spend) {
			if (row.chainId !== chainKey || row.address === self || row.status !== 'pending' || !members.has(row.address)) continue
			const gate = this.settleOpenRow(row)
			if (gate === 'clear') {
				settled = true
				continue
			}
			// Never broadcast: no hash and no record. Its own wallet resumes it, and it holds nothing meanwhile.
			if (gate === 'resume') continue
			const record = this.lookup(row)
			if (record?.status === 'sent') {
				holder ??= row
				continue
			}
			this.alertBlockedTopup(row, record)
		}
		if (settled) this.saveState(state)
		return holder
	}

	/**
	 * Raises the critical alert of a top-up row that holds no lane and stops its own wallet's top-ups: a hash with no transaction record, a stuck
	 * record, or a record in a status that is neither sent nor terminal. It is called for another wallet's row in the lane check and for the wallet's
	 * own busy row. The alerter deduplicates each code. It reads memory only.
	 */
	private alertBlockedTopup(row: SpendRow, record: TopupReceipt | undefined): void {
		if (record === undefined) {
			this.alerter.send('critical', `cl-gas-topup-unrecorded:${row.chainId}:${row.address}`, `CL top-up ${row.idempotencyKey} for ${row.address} has a hash but no transaction record. Top-ups of that wallet stop, other cluster wallets continue, and no existing command clears the row. Handle it as a PM key or journal anomaly.`)
			return
		}
		if (record.status === 'stuck') {
			this.alerter.send('critical', `cl-gas-topup-stuck:${row.chainId}:${row.address}`, `CL top-up ${row.idempotencyKey} for ${row.address} is stuck. Top-ups of that wallet stop, other cluster wallets continue, and no existing command clears the row. Handle it as a PM key anomaly.`)
			return
		}
		if (record.status === 'sent' || (record.status !== undefined && TERMINAL_TOPUP_STATUSES.has(record.status))) return
		this.alerter.send('critical', `cl-gas-topup-unknown:${row.chainId}:${row.address}`, `CL top-up ${row.idempotencyKey} for ${row.address} has a transaction record in an unknown status. Top-ups of that wallet stop, other cluster wallets continue, and no existing command clears the row. Handle it as a PM key or journal anomaly.`)
	}

	/**
	 * The PM lane is held by `holder`, a top-up in flight: this request waits for the lane, the release watch is armed, and the lane-blocked alert is raised when due.
	 * It sends nothing and mints nothing. A wait has no deadline and no timer.
	 */
	private holdForLane(self: string, holder: SpendRow): void {
		const hold = this.clusterHolds.get(self)
		if (hold) hold.laneWait = true
		this.watchLane(holder)
		// Age runs from the creation of the holding transaction record, or from the row when the record has no usable creation time. Nothing re-checks it later.
		const createdMs = Date.parse(this.lookup(holder)?.createdAt ?? '')
		const startedMs = Number.isNaN(createdMs) ? Date.parse(holder.recordedAt) : createdMs
		if (this.clock() - startedMs > CL_CLUSTER_LANE_BLOCKED_MS) {
			this.alerter.send('critical', `cl-gas-lane-blocked:${holder.chainId}:${holder.address}`, `the PM top-up lane has been held by ${holder.address} for more than ten minutes`)
		}
	}

	/**
	 * Waits for the top-up holding the PM lane to turn terminal, or to turn stuck. A stuck record is not terminal, but it releases its PM nonce, and the
	 * transaction manager announces that release. One watch at a time, and no timer.
	 */
	private watchLane(holder: SpendRow): void {
		if (this.laneWatchKey === holder.idempotencyKey) return
		this.cancelLaneWatch()
		const key = holder.idempotencyKey
		this.laneWatchKey = key
		const unsubscribeTerminal = this.txm.onTerminal((rec) => {
			if (rec.client !== GAS_KEEPER_CLIENT || rec.idempotencyKey !== key) return
			this.cancelLaneWatch()
			this.wakeLaneWaiters()
		})
		const unsubscribeRelease = this.txm.onInflightRelease((chainId, address) => {
			if (chainId !== Number(holder.chainId) || address.toLowerCase() !== this.keyring.pmAddress.toLowerCase()) return
			if (this.lookup(holder)?.status !== 'stuck') return
			this.cancelLaneWatch()
			this.wakeLaneWaiters()
		})
		this.laneWatch = () => {
			unsubscribeTerminal()
			unsubscribeRelease()
		}
	}

	private cancelLaneWatch(): void {
		const unsubscribe = this.laneWatch
		this.laneWatch = undefined
		this.laneWatchKey = undefined
		unsubscribe?.()
	}

	/** Gives every request that waits for the lane one attempt, in request order. The serialized queue lets only the first one that reaches the send. */
	private wakeLaneWaiters(): void {
		for (const address of [...this.clusterHolds.keys()]) {
			const hold = this.clusterHolds.get(address)
			if (!hold?.laneWait) continue
			hold.laneWait = false
			this.attemptClusterHold(address)
		}
	}

	private inSweepWindow(): boolean {
		if (this.lastSweepAt === undefined) return false
		const elapsed = this.clock() - this.lastSweepAt
		// A clock that ran backwards gives a negative difference. That is outside the window, so the event runs now instead of waiting for the clock to catch up.
		return elapsed >= 0 && elapsed < CLUSTER_RETRY_MIN_INTERVAL_MS
	}

	/**
	 * Runs one sweep over the held wallets. Only the wallet of the current event is skipped, and only when no deferred event named that wallet:
	 * a deferred event still gets its retry, and a deferred unscoped event covers every wallet.
	 */
	private runSweep(skip: string | undefined): void {
		const deferred = this.deferredSweep
		this.deferredSweep = undefined
		this.lastSweepAt = this.clock()
		const exclude = deferred?.unscoped === true || (skip !== undefined && deferred?.excepts.has(skip) === true) ? undefined : skip
		for (const address of [...this.clusterHolds.keys()]) {
			if (address !== exclude) this.attemptClusterHold(address)
		}
	}

	/** Runs at most one attempt per wallet at a time, on the serialized queue. A request that arrives meanwhile is coalesced into one follow-up. */
	private attemptClusterHold(address: string): void {
		const hold = this.clusterHolds.get(address)
		if (!hold) return
		if (hold.busy) {
			hold.again = true
			return
		}
		hold.busy = true
		this.cancelTopupWatch(hold)
		void this.serialize(() => this.clusterAttempt(address))
			.then((funded) => this.settleClusterHold(address, funded))
			.catch(() => undefined)
			.finally(() => {
				const current = this.clusterHolds.get(address)
				if (!current) return
				current.busy = false
				if (current.again) {
					current.again = false
					this.attemptClusterHold(address)
				}
			})
	}

	private settleClusterHold(address: string, funded: boolean): void {
		if (!funded) return
		const hold = this.clusterHolds.get(address)
		if (!hold) return
		this.cancelTopupWatch(hold)
		this.clusterHolds.delete(address)
		this.audit.write({ event: 'cl.cluster.gas.ready', chainId: CL_CLUSTER_CHAIN_ID, address })
		hold.resolve()
	}

	private cancelTopupWatch(hold: { watch?: () => void }): void {
		const unsubscribe = hold.watch
		hold.watch = undefined
		unsubscribe?.()
	}

	/**
	 * Waits for the txManager to save the top-up record in a terminal status. There is no deadline and no timer: the txManager
	 * announces each terminal save from its own receipt handling, and that announcement gives one attempt. The wait reads no chain state and no
	 * balance. A stuck or unconfirmed record is not terminal, so the wallet stays held: a later event gives it one attempt, which finds the row still busy.
	 */
	private watchTopupReceipt(address: string, row: SpendRow): void {
		const hold = this.clusterHolds.get(address)
		if (!hold) return
		this.cancelTopupWatch(hold)
		const idempotencyKey = row.idempotencyKey
		hold.watch = this.txm.onTerminal((rec) => {
			if (rec.client !== GAS_KEEPER_CLIENT || rec.idempotencyKey !== idempotencyKey) return
			this.cancelTopupWatch(hold)
			if (this.clusterHolds.get(address) !== hold) return
			this.attemptClusterHold(address)
		})
		// A record that is already terminal when the watch starts is settled by one attempt, not by waiting for a later save.
		const current = this.lookup({ ...row })
		if (current?.status !== undefined && TERMINAL_TOPUP_STATUSES.has(current.status)) this.attemptClusterHold(address)
	}

	/**
	 * One top-up step for one cluster wallet. Returns true only when the balance is at least the threshold. A pending row is waited on, never
	 * re-sent. Every refusal or failure returns false: the request stays open for a later event, the wallet keeps signing meanwhile, and an audit event is written.
	 */
	private async clusterAttempt(rawAddress: string): Promise<boolean> {
		const chainId = CL_CLUSTER_CHAIN_ID
		const chainKey = String(chainId)
		const address = getAddress(rawAddress)
		const lower = address.toLowerCase()
		const defer = (reason: string, extra: Record<string, string> = {}): false => {
			this.audit.write({ event: 'cl.cluster.gas.defer', chainId, address: lower, reason, ...extra })
			return false
		}
		try {
			const reg = this.registry()
			const arrayName = this.clusterArray
			// A disabled keeper tops up no cluster wallet, so the PM funds nothing here.
			if (!this.clusterTopUpEnabled) return defer('cluster-topup-disabled')
			if (!arrayName || !reg || !this.keyring.pmAddress) return defer('registry-or-pm-unavailable')
			if (!this.keyring.unlocked) return defer('signer-locked')
			const provider = this.txm.provider(chainId)
			const pm = getAddress(reg.pm)
			if (pm !== getAddress(this.keyring.pmAddress)) return defer('pm-registry-binding')
			const eligible = await isClusterArrayTarget(chainId, address, reg, pm, this.denied(), provider, arrayName)
			if (!eligible.ok) {
				this.alerter.send('warn', `cl-gas-refused:${chainKey}:${lower}`, `CL wallet ${address} is not eligible for a top-up (${eligible.reason})`)
				return defer(eligible.reason ?? 'refused')
			}
			const state = this.loadState()
			if (!state) return false
			// The durable row is settled first. A busy row is watched by receipt only and reads no balance.
			let row = openRow(state, chainKey, lower)
			let resumable = false
			if (row) {
				const gate = this.settleOpenRow(row)
				this.saveState(state)
				if (gate === 'busy') {
					// A pending row from before (or from a broadcast that is still unconfirmed) is watched by receipt only, never re-sent.
					this.alertBlockedTopup(row, this.lookup(row))
					this.watchTopupReceipt(lower, row)
					return defer('pending-topup', { idempotencyKey: row.idempotencyKey })
				}
				if (gate === 'resume') resumable = true
				else row = undefined
			}
			// Exactly one balance read per attempt, after the row is settled: a confirmed top-up is read once more here.
			const balance = await this.readBalance(provider, address)
			this.observeClusterBalance(address, balance)
			if (!clusterTopUpNeeded(balance)) {
				// A resumable row was never broadcast and is no longer needed: release it so no late send can follow.
				if (resumable && row) { row.status = 'released'; this.saveState(state) }
				return true
			}
			const fee = await provider.getFeeData()
			const worstFee = worstFeeWei(fee.gasPrice, fee.maxFeePerGas)
			if (worstFee === undefined) throw new Error('fee response unavailable')
			if (worstFee > CL_CLUSTER_GAS_MAX_FEE_WEI) {
				this.alerter.send('warn', `cl-gas-fee:${chainKey}:${lower}`, `CL wallet ${address} top-up waits for the fee to fall under 0.03 Gwei`)
				return defer('fee-cap', { worstFeeWei: worstFee.toString() })
			}
			const amount = clusterTopUpAmountWei(row?.amountWei)
			const gasReserve = NATIVE_TOPUP_GAS_LIMIT * worstFee
			const pmBalance = await this.readBalance(provider, pm)
			if (pmBalance < amount + gasReserve) {
				this.alerter.send('critical', `pm-empty:${chainId}`, `PM cannot cover CL wallet top-up of ${address} plus gas`)
				return defer('pm-short', { amountWei: amount.toString() })
			}
			// The PM sends one cluster top-up at a time. A pending row of another cluster wallet holds the lane: this request waits, mints nothing and sends nothing.
			const holder = this.laneHolder(state, chainKey, lower)
			if (holder) {
				this.holdForLane(lower, holder)
				return defer('serial-wait', { idempotencyKey: holder.idempotencyKey })
			}
			const own = this.clusterHolds.get(lower)
			if (own) own.laneWait = false
			if (!row) {
				const attempt = nextAttempt(state, chainKey, lower)
				row = { idempotencyKey: gasKeeperTopupIdempotencyKey(chainId, lower, attempt), chainId: chainKey, address: lower, amountWei: amount.toString(), recordedAt: new Date().toISOString(), status: 'pending', attempt }
				state.spend.push(row)
				// Durable before broadcast, so a restart resumes the same key and does not mint a second attempt.
				this.saveState(state)
			}
			const sent = await this.broadcast(state, chainId, pm, address, row)
			if (!sent) return defer('broadcast-failed', { idempotencyKey: row.idempotencyKey })
			this.audit.write({ event: 'cl.cluster.gas.topup', chainId, address: lower, amountWei: row.amountWei, idempotencyKey: row.idempotencyKey })
			if (row.status !== 'settled') {
				// Broadcast but unconfirmed: the receipt alone is watched, with no deadline. No balance is read until it is confirmed.
				this.watchTopupReceipt(lower, row)
				// Requests still waiting for the lane now wait for this row: its terminal save or its stuck mark wakes them.
				if ([...this.clusterHolds.values()].some((hold) => hold.laneWait)) this.watchLane(row)
				return defer('topup-unconfirmed', { idempotencyKey: row.idempotencyKey })
			}
			const after = await this.readBalance(provider, address)
			this.observeClusterBalance(address, after)
			return !clusterTopUpNeeded(after)
		} catch (e) {
			this.alerter.send('warn', `cl-gas-unavailable:${chainKey}:${lower}`, `CL wallet top-up unavailable for ${address}: ${errorMessage(e)}`)
			this.audit.write({ event: 'cl.cluster.gas.unavailable', chainId, address: lower, reason: errorMessage(e) })
			return false
		}
	}

	/** Hands one balance read of a cluster wallet to its observer. Observation only; it never changes the top-up outcome. */
	private observeClusterBalance(address: string, balanceWei: bigint): void {
		this.clusterBalance?.(address, balanceWei)
	}

	private async readBalance(provider: { getBalance(address: string): Promise<bigint> }, address: string): Promise<bigint> {
		const balance = await provider.getBalance(address)
		if (typeof balance !== 'bigint' || balance < 0n) throw new Error('balance response is not a non-negative bigint')
		return balance
	}

	private async checkPostSign(address: string): Promise<void> {
		const chainId = LAB_POSTSIGN_CHAIN_ID
		const chainKey = String(chainId)
		try {
			const provider = this.txm.provider(chainId)
			let balance = await provider.getBalance(address)
			if (typeof balance !== 'bigint' || balance < 0n) throw new Error('balance response is not a non-negative bigint')
			this.audit.write({ event: 'gas.postsign.balance', chainId, address, balanceWei: balance.toString(), valid: true })
			const cfg = this.chains[chainKey]
			if (!this.postSignEnabled || !cfg) return
			const whitelist = explicitBusinessWallets(cfg)
			if (!whitelist.some((item) => item.toLowerCase() === address.toLowerCase())) {
				this.audit.write({ event: 'gas.postsign.defer', chainId, address, reason: 'not-in-existing-gasKeeper-wallets' })
				return
			}
			const reg = this.registry()
			if (!reg || !this.keyring.pmAddress || getAddress(reg.pm) !== getAddress(this.keyring.pmAddress)) {
				this.audit.write({ event: 'gas.postsign.defer', chainId, address, reason: 'pm-registry-binding-unavailable' })
				return
			}
			const picked = await selectOracleOwnerRecipients(chainId, whitelist, reg, this.denied(), provider)
			let eligible = picked.fund.some((item) => item.toLowerCase() === address.toLowerCase())
			// `viaLabArray`: eligible only through the dedicated post-sign array (the Lab payout wallet). Such a wallet has no configured amount limit
			// by design: the budget and daily caps below do not apply to it, and it is never counted against the shared caps.
			// It is still bounded by construction: one fixed target (0.1 CNET), the balance gap, the 0.03 Gwei global fee ceiling, the PM balance,
			// and one open row at a time. A missing or zero shared cap is not read as "unlimited" for any other wallet.
			let viaLabArray = false
			if (!eligible) {
				viaLabArray = (await isPostSignArrayTarget(chainId, address, reg, this.denied(), provider, cfg.postSignArray)).ok
				eligible = viaLabArray
			}
			if (!eligible) {
				this.audit.write({ event: 'gas.postsign.defer', chainId, address, reason: 'not-an-active-approved-gasKeeper-target' })
				return
			}
			if (balance >= LAB_POSTSIGN_THRESHOLD_WEI) return
			// Control point between the two Lab funding paths: while the one-shot initial Gas transfer is unconfirmed, this path must not add a second top-up.
			if (viaLabArray) {
				const initial = this.txm.get({ idempotencyKey: PM_LAB_INITIAL_GAS_IDEMPOTENCY_KEY, client: PM_LAB_INITIAL_GAS_CLIENT })
				if (initial && (initial.status === 'sent' || initial.status === 'stuck')) {
					this.audit.write({ event: 'gas.postsign.defer', chainId, address, reason: 'initial-gas-pending', hash: initial.hash })
					return
				}
			}
			if (!this.keyring.unlocked) {
				this.audit.write({ event: 'gas.postsign.defer', chainId, address, reason: 'signer-locked' })
				return
			}
			if (!viaLabArray && cfg.budgetWei === undefined) {
				this.audit.write({ event: 'gas.postsign.defer', chainId, address, reason: 'budget-unset' })
				return
			}
			const state = this.loadState()
			if (!state) return
			const lower = address.toLowerCase()
			let row = openRow(state, chainKey, lower)
			if (row) {
				const gate = this.settleOpenRow(row)
				this.saveState(state)
				if (gate === 'busy') {
					this.audit.write({ event: 'gas.postsign.defer', chainId, address, reason: 'pending-topup', idempotencyKey: row.idempotencyKey })
					return
				}
				if (gate === 'clear') row = undefined
				// Settlement can race the first balance read. Always refresh after a terminal
				// row before deciding whether a new attempt is necessary.
				const refreshedBalance = await provider.getBalance(address)
				if (typeof refreshedBalance !== 'bigint' || refreshedBalance < 0n) throw new Error('balance response is not a non-negative bigint')
				this.audit.write({ event: 'gas.postsign.balance', chainId, address, balanceWei: refreshedBalance.toString(), valid: true, refreshed: true })
				if (refreshedBalance >= LAB_POSTSIGN_THRESHOLD_WEI) {
					if (gate === 'resume' && row) {
						row.status = 'released'
						this.saveState(state)
					}
					return
				}
				balance = refreshedBalance
			}
			if (balance >= LAB_POSTSIGN_THRESHOLD_WEI) return
			const target = LAB_POSTSIGN_TARGET_WEI
			if (target <= balance) return
			const amount = row ? BigInt(row.amountWei) : target - balance
			const fee = await provider.getFeeData()
			const worstFee = worstFeeWei(fee.gasPrice, fee.maxFeePerGas)
			if (worstFee === undefined) throw new Error('fee response unavailable')
			const feeCap = viaLabArray ? LAB_POSTSIGN_MAX_FEE_WEI : cfg.maxFeePerGasWei === undefined ? undefined : BigInt(cfg.maxFeePerGasWei)
			if (feeCap !== undefined && worstFee > feeCap) {
				this.deferTopup(chainId, chainKey, address, 'fee-cap', { balanceWei: balance.toString(), worstFeeWei: worstFee.toString() })
				return
			}
			const pm = getAddress(reg.pm)
			const pmBalance = await provider.getBalance(pm)
			if (typeof pmBalance !== 'bigint' || pmBalance < 0n) throw new Error('PM balance response is invalid')
			const gasReserve = NATIVE_TOPUP_GAS_LIMIT * worstFee
			if (pmBalance < amount + gasReserve) {
				this.alerter.send('critical', `pm-empty:${chainId}`, `PM cannot cover post-sign top-up of ${address} plus gas`)
				return
			}
			if (!row) {
				const nowIso = new Date().toISOString()
				if (!viaLabArray) {
					// Shared caps: rows of the post-sign (Lab) array never count against them.
					const labRows = activeArrayAddresses(reg, chainId, cfg.postSignArray)
					const used = gasKeeperUsage(state.spend.filter((r) => !labRows.has(r.address)), chainKey, lower, nowIso)
					if (used.addressDaily + amount > BigInt(cfg.perAddressDailyWei)) return this.deferTopup(chainId, chainKey, address, 'address-cap', { amountWei: amount.toString() })
					if (used.globalDaily + amount > BigInt(cfg.globalDailyWei)) return this.deferTopup(chainId, chainKey, address, 'daily-cap', { amountWei: amount.toString() })
					if (used.globalTotal + amount > BigInt(cfg.budgetWei as string)) return this.deferTopup(chainId, chainKey, address, 'budget', { amountWei: amount.toString() })
				}
				const attempt = nextAttempt(state, chainKey, lower)
				row = { idempotencyKey: gasKeeperTopupIdempotencyKey(chainId, lower, attempt), chainId: chainKey, address: lower, amountWei: amount.toString(), recordedAt: nowIso, status: 'pending', attempt }
				state.spend.push(row)
				this.saveState(state)
			}
			const sent = await this.broadcast(state, chainId, pm, address, row)
			if (sent) this.audit.write({ event: 'gas.postsign.topup', chainId, address, amountWei: row.amountWei, idempotencyKey: row.idempotencyKey })
		} catch (e) {
			const message = errorMessage(e)
			this.audit.write({ event: 'gas.postsign.unavailable', chainId, address, reason: message })
			this.alerter.send('warn', `gas-postsign-unavailable:${address.toLowerCase()}`, `post-sign balance/top-up unavailable for ${address}`)
		}
	}

	async status(): Promise<Record<string, unknown>> {
		const out: Record<string, unknown> = {}
		const reg = this.registry()
		if (!reg) return out
		for (const idStr of Object.keys(this.chains)) {
			const chainId = Number(idStr)
			const p = this.txm.provider(chainId)
			const rows: Record<string, string> = { PM: formatEther(await p.getBalance(reg.pm)) }
			for (const arr of reg.arrays.filter((a) => a.status === 'active' && a.chains.includes(chainId))) {
				for (let i = 0; i < arr.addresses.length; i++) rows[`${arr.name}[${i}] ${arr.addresses[i]}`] = formatEther(await p.getBalance(arr.addresses[i]!))
			}
			out[idStr] = rows
		}
		return out
	}

	async runOnce(): Promise<void> {
		return this.serialize(() => this.runOnceSerialized())
	}

	private async runOnceSerialized(): Promise<void> {
		if (this.running || !this.keyring.unlocked) return
		const reg = this.registry()
		if (!reg) return
		this.running = true
		try {
			for (const [idStr, cfg] of Object.entries(this.chains)) {
				await this.runChain(Number(idStr), cfg, reg).catch((e: unknown) => {
					process.stderr.write(`[gas] chain ${idStr}: ${errorMessage(e)}\n`)
				})
			}
		} finally {
			this.running = false
		}
	}

	private async runChain(chainId: number, cfg: GasKeeperChain, reg: RegistryBody): Promise<void> {
		// The oracle contract address is the same on Base. This phase funds CoNET only.
		if (chainId !== GAS_KEEPER_CHAIN_ID) {
			this.alerter.send('warn', `topup-chain-refused:${chainId}`, `gas keeper does not top up chain ${chainId}`)
			return
		}
		const wallets = explicitBusinessWallets(cfg)
		if (wallets.length === 0) {
			this.alerter.send('warn', `topup-whitelist-empty:${chainId}`, `gas keeper chain ${chainId} has no business-wallet whitelist`)
			return
		}
		const p = this.txm.provider(chainId)
		const bad = this.denied()
		// Post-sign-only wallets (config `postSignArray`) are not periodic targets: keep them out of the oracle-owner selection so the periodic
		// keeper neither funds them nor writes a refusal audit and a warn alert for them every cycle.
		const postSignOnly = activeArrayAddresses(reg, chainId, cfg.postSignArray)
		// CL cluster wallets have their own top-up path: outside the periodic targets and the shared caps, as the post-sign array is.
		const clusterOnly = this.clusterArray ? activeArrayAddresses(reg, chainId, this.clusterArray) : new Set<string>()
		const periodicWallets = wallets.filter((w) => !postSignOnly.has(w.toLowerCase()) && !clusterOnly.has(w.toLowerCase()))
		const picked = await selectOracleOwnerRecipients(chainId, periodicWallets, reg, bad, p)
		if (picked.owner === null) {
			this.alerter.send('warn', `topup-owner-unread:${chainId}`, `gas keeper could not read BeamioOracle.owner on chain ${chainId}`)
		}
		for (const row of picked.refused) {
			this.audit.write({ event: 'gas.topup-refused', chainId, address: row.address, reason: row.reason })
			this.alerter.send('warn', `topup-refused:${chainId}:${row.reason}:${row.address.toLowerCase()}`, `${row.address} refused (${row.reason})`)
		}
		if (cfg.budgetWei === undefined) {
			this.alerter.send('warn', `topup-budget-unset:${chainId}`, `gas keeper chain ${chainId} has no explicit budget`)
			return
		}
		const budget = BigInt(cfg.budgetWei)
		const pm = getAddress(reg.pm)
		let pmBal = await p.getBalance(pm)
		if (pmBal < BigInt(cfg.pmCriticalWei)) this.alerter.send('critical', `pm-low:${chainId}`, `PM ${pm} balance ${formatEther(pmBal)} on chain ${chainId}`)
		else if (pmBal < BigInt(cfg.pmWarnWei)) this.alerter.send('warn', `pm-low:${chainId}`, `PM ${pm} balance ${formatEther(pmBal)} on chain ${chainId}`)

		const state = this.loadState()
		if (!state) return
		const chainKey = String(chainId)
		const allowed = new Set(picked.fund.map((addr) => addr.toLowerCase()))
		// Open rows of the post-sign (Lab) array belong to the post-sign path (settleOpenRow adopts the journal record); the periodic keeper must not release them.
		let dropped = false
		for (const row of state.spend) {
			if (row.chainId !== chainKey || row.status !== 'pending' || allowed.has(row.address) || postSignOnly.has(row.address) || clusterOnly.has(row.address) || row.hash) continue
			row.status = 'released'
			dropped = true
			this.audit.write({ event: 'gas.topup-refused', chainId, address: row.address, reason: 'ineligible-pending' })
		}
		if (dropped) this.saveState(state)
		if (picked.fund.length === 0) return

		let gasReserve: bigint
		let quoteNeed: bigint
		let worstFee: bigint
		try {
			const fee = await p.getFeeData()
			const worst = worstFeeWei(fee.gasPrice, fee.maxFeePerGas)
			if (worst === undefined) {
				this.alerter.send('critical', `pm-gas-unknown:${chainId}`, `PM top-up on chain ${chainId} needs a gas price before it can reserve gas`)
				return
			}
			worstFee = worst
			quoteNeed = ORACLE_QUOTE_GAS_LIMIT * worst
			gasReserve = NATIVE_TOPUP_GAS_LIMIT * worst
		} catch (e) {
			this.alerter.send('critical', `pm-gas-unknown:${chainId}`, `PM top-up on chain ${chainId} could not read the gas price: ${errorMessage(e)}`)
			return
		}

		const target = BigInt(cfg.targetWei)
		const feeCap = cfg.maxFeePerGasWei !== undefined ? BigInt(cfg.maxFeePerGasWei) : undefined
		const nowIso = new Date().toISOString()
		const targets = picked.fund
			.filter((addr) => addr.toLowerCase() !== pm.toLowerCase())
			.sort((x, y) => this.txm.inflightCount(chainId, y) - this.txm.inflightCount(chainId, x))

		for (const addr of targets) {
			if (!this.keyring.unlocked) return
			const address = addr.toLowerCase()
			const open = openRow(state, chainKey, address)
			if (open) {
				const gate = this.settleOpenRow(open)
				this.saveState(state)
				if (gate === 'busy') continue
				if (gate === 'resume') {
					if (pmBal < BigInt(open.amountWei) + gasReserve) {
						this.alerter.send('critical', `pm-empty:${chainId}`, `PM cannot cover top-up of ${addr} plus gas`)
						return
					}
					const sent = await this.broadcast(state, chainId, pm, addr, open)
					if (sent) pmBal -= BigInt(open.amountWei) + gasReserve
					continue
				}
			}
			if (bad.has(address)) {
				this.alerter.send('warn', `topup-rejected:${chainKey}:${address}`, `${addr} is on the denied list`)
				continue
			}
			const bal = await p.getBalance(addr)
			// Absent maxFeePerGasWei means the oracle grant has no fee ceiling.
			if (feeCap !== undefined && worstFee > feeCap) {
				if (bal < quoteNeed) this.deferTopup(chainId, chainKey, addr, 'fee-cap', { quoteNeedWei: quoteNeed.toString(), balanceWei: bal.toString(), worstFeeWei: worstFee.toString() })
				continue
			}
			if (bal >= quoteNeed) continue
			// A target below one quote cannot be topped up into a payable balance.
			if (target < quoteNeed) {
				this.deferTopup(chainId, chainKey, addr, 'target-short', { quoteNeedWei: quoteNeed.toString(), balanceWei: bal.toString(), targetWei: target.toString() })
				continue
			}
			const amount = target - bal
			// Rows of the post-sign (Lab) array are outside the shared caps: they are excluded from this usage.
			const used = gasKeeperUsage(state.spend.filter((r) => !postSignOnly.has(r.address) && !clusterOnly.has(r.address)), chainKey, address, nowIso)
			if (used.addressDaily + amount > BigInt(cfg.perAddressDailyWei)) {
				this.deferTopup(chainId, chainKey, addr, 'address-cap', { amountWei: amount.toString() })
				continue
			}
			// Today's window only. Settled spend from yesterday does not consume globalDailyWei.
			// An unconfirmed pending row still does, including one recorded before UTC midnight.
			if (used.globalDaily + amount > BigInt(cfg.globalDailyWei)) {
				this.deferTopup(chainId, chainKey, addr, 'daily-cap', { amountWei: amount.toString() })
				return
			}
			// All-time total. A new UTC day does not refill budgetWei. A higher fee cannot raise it.
			if (used.globalTotal + amount > budget) {
				this.deferTopup(chainId, chainKey, addr, 'budget', { amountWei: amount.toString() })
				return
			}
			if (pmBal < amount + gasReserve) {
				this.alerter.send('critical', `pm-empty:${chainId}`, `PM cannot cover top-up of ${addr} plus gas`)
				return
			}
			const attempt = nextAttempt(state, chainKey, address)
			const row: SpendRow = {
				idempotencyKey: gasKeeperTopupIdempotencyKey(chainId, address, attempt),
				chainId: chainKey,
				address,
				amountWei: amount.toString(),
				recordedAt: nowIso,
				status: 'pending',
				attempt,
			}
			state.spend.push(row)
			// Durable before broadcast so a restart cannot mint a second attempt.
			this.saveState(state)
			const sent = await this.broadcast(state, chainId, pm, addr, row)
			if (sent) pmBal -= amount + gasReserve
		}
	}

	/** Shortfall stays visible in the audit log. It does not reserve or raise an approved budget. */
	private deferTopup(chainId: number, chainKey: string, addr: string, reason: 'fee-cap' | 'target-short' | 'address-cap' | 'daily-cap' | 'budget', detail: Record<string, string>): void {
		const address = addr.toLowerCase()
		this.audit.write({ event: 'gas.topup-deferred', chainId, address, reason, ...detail })
		const code = reason === 'address-cap'
			? `topup-cap:${chainKey}:${address}`
			: reason === 'daily-cap'
				? `topup-global-cap:${chainId}`
				: reason === 'budget'
					? `topup-budget:${chainId}`
					: `topup-deferred:${chainId}:${reason}:${address}`
		this.alerter.send('warn', code, `top-up of ${addr} deferred (${reason})`)
	}

	/** 'busy' = unconfirmed, do not send. 'resume' = intent was saved but not broadcast. 'clear' = terminal. */
	private settleOpenRow(row: SpendRow): 'busy' | 'resume' | 'clear' {
		const rec = this.lookup(row)
		if (!rec) {
			if (row.hash) return 'busy'
			return 'resume'
		}
		if (rec.hash) row.hash = rec.hash
		if (rec.status === 'sent' || rec.status === 'stuck' || rec.status === undefined) return 'busy'
		if (rec.status === 'mined') {
			row.status = 'settled'
			return 'clear'
		}
		if (rec.status === 'reverted' || rec.status === 'rejected') {
			row.status = 'released'
			return 'clear'
		}
		return 'busy'
	}

	private lookup(row: SpendRow): TopupReceipt | undefined {
		const byKey = this.txm.get({ idempotencyKey: row.idempotencyKey, client: GAS_KEEPER_CLIENT })
		if (byKey) return byKey
		if (!row.hash) return undefined
		return this.txm.get({ hash: row.hash })
	}

	private async broadcast(state: KeeperState, chainId: number, pm: string, addr: string, row: SpendRow): Promise<boolean> {
		if (!this.keyring.unlocked) return false
		const source = getAddress(pm)
		try {
			const res = await this.txm.send({
				client: GAS_KEEPER_CLIENT,
				array: 'PM',
				chainId,
				candidates: [source],
				to: addr,
				data: '0x',
				value: BigInt(row.amountWei),
				gasLimit: NATIVE_TOPUP_GAS_LIMIT,
				maxInflightPerKey: 4,
				skipSimulation: true,
				skipPostSignCheck: true,
				idempotencyKey: row.idempotencyKey,
				method: 'topup',
			})
			if (res.hash) row.hash = res.hash
			if (res.status === 'mined') row.status = 'settled'
			else if (res.status === 'reverted' || res.status === 'rejected') row.status = 'released'
			else row.status = 'pending'
			this.saveState(state)
			if (row.status === 'released') return false
			if (!res.duplicate) {
				this.audit.write({ event: 'gas.topup', chainId, array: 'PM', to: addr, amountWei: row.amountWei, hash: res.hash, idempotencyKey: row.idempotencyKey })
			}
			return true
		} catch (e) {
			const rec = this.lookup(row)
			if (rec && (rec.status === 'sent' || rec.status === 'stuck' || rec.status === undefined) && rec.hash) {
				row.hash = rec.hash
				row.status = 'pending'
				this.saveState(state)
				this.alerter.send('warn', `topup-unconfirmed:${row.chainId}:${row.address}`, `top-up of ${addr} is still unconfirmed`)
				return true
			}
			if (!rec && !row.hash) {
				row.status = 'released'
				this.saveState(state)
			}
			this.alerter.send('warn', `topup-fail:${row.chainId}:${row.address}`, `top-up of ${addr} failed: ${errorMessage(e)}`)
			return false
		}
	}

	private loadState(): KeeperState | null {
		if (!existsSync(this.statePath)) return { version: 2, spend: [] }
		try {
			const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as unknown
			const state = normalizeKeeperState(parsed)
			if (!state) {
				this.alerter.send('critical', 'gas-state', 'gas keeper state is unreadable; top-ups paused')
				return null
			}
			return state
		} catch (e) {
			this.alerter.send('critical', 'gas-state', `gas keeper state is unreadable; top-ups paused: ${errorMessage(e)}`)
			return null
		}
	}

	private saveState(s: KeeperState): void {
		const tmp = `${this.statePath}.${process.pid}.tmp`
		writeFileSync(tmp, JSON.stringify(s), { mode: 0o640 })
		renameSync(tmp, this.statePath)
	}
}

/** Higher of maxFeePerGas and gasPrice. Zero or missing prices are ignored. */
export function worstFeeWei(gasPrice?: bigint | null, maxFeePerGas?: bigint | null): bigint | undefined {
	const prices = [gasPrice, maxFeePerGas].filter((price): price is bigint => typeof price === 'bigint' && price > 0n)
	if (prices.length === 0) return undefined
	return prices.reduce((highest, price) => (price > highest ? price : highest))
}

/** Native transfer reserve: 21000 times the current worst fee. */
export function worstCaseNativeTransferGasWei(gasPrice?: bigint | null, maxFeePerGas?: bigint | null): bigint | undefined {
	const worst = worstFeeWei(gasPrice, maxFeePerGas)
	return worst === undefined ? undefined : NATIVE_TOPUP_GAS_LIMIT * worst
}

/** Gas the oracle quote must be able to pay at the current worst fee. Does not raise approved spend. */
export function oracleQuoteNeedWei(gasPrice?: bigint | null, maxFeePerGas?: bigint | null): bigint | undefined {
	const worst = worstFeeWei(gasPrice, maxFeePerGas)
	return worst === undefined ? undefined : ORACLE_QUOTE_GAS_LIMIT * worst
}

/** Stable across restarts. The attempt number changes only after the previous top-up is terminal. */
export function gasKeeperTopupIdempotencyKey(chainId: number, address: string, attempt: number): string {
	if (!Number.isInteger(attempt) || attempt < 1) throw new Error('bad top-up attempt')
	return `topup:${chainId}:${address.toLowerCase()}:${attempt}`
}

export function gasKeeperUsage(rows: readonly SpendRow[], chainId: string, address: string, nowIso: string): { addressDaily: bigint; globalDaily: bigint; globalTotal: bigint } {
	const today = nowIso.slice(0, 10)
	let addressDaily = 0n
	let globalDaily = 0n
	let globalTotal = 0n
	for (const row of rows) {
		if (row.chainId !== chainId || row.status === 'released') continue
		const amount = BigInt(row.amountWei)
		globalTotal += amount
		const onToday = row.recordedAt.slice(0, 10) === today
		// Pending stays reserved after the UTC day changes. It is not a release.
		const reserved = row.status === 'pending'
		if (onToday || reserved) globalDaily += amount
		if (row.address === address && (onToday || reserved)) addressDaily += amount
	}
	return { addressDaily, globalDaily, globalTotal }
}

export function normalizeKeeperState(parsed: unknown): KeeperState | null {
	if (!parsed || typeof parsed !== 'object') return null
	const obj = parsed as Record<string, unknown>
	if (obj.version === 2 && Array.isArray(obj.spend)) {
		const spend: SpendRow[] = []
		for (const raw of obj.spend) {
			const row = parseSpendRow(raw)
			if (!row) return null
			spend.push(row)
		}
		return { version: 2, spend }
	}
	if (typeof obj.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(obj.day)) return migrateDayState(obj)
	return null
}

function openRow(state: KeeperState, chainId: string, address: string): SpendRow | undefined {
	return state.spend.find((row) => row.chainId === chainId && row.address === address && row.status === 'pending')
}

function nextAttempt(state: KeeperState, chainId: string, address: string): number {
	let max = 0
	for (const row of state.spend) {
		if (row.chainId === chainId && row.address === address && row.attempt > max) max = row.attempt
	}
	return max + 1
}

function migrateDayState(obj: Record<string, unknown>): KeeperState | null {
	const day = obj.day as string
	const recordedAt = `${day}T00:00:00.000Z`
	const spend: SpendRow[] = []
	const per = obj.perAddress
	if (per !== undefined && (typeof per !== 'object' || per === null || Array.isArray(per))) return null
	const byChain = new Map<string, bigint>()
	for (const [pk, raw] of Object.entries((per ?? {}) as Record<string, unknown>)) {
		const amount = parseWei(raw)
		const sep = pk.indexOf(':')
		if (amount === null || sep <= 0) return null
		const chainId = pk.slice(0, sep)
		const address = pk.slice(sep + 1).toLowerCase()
		spend.push({
			idempotencyKey: `migrated:${pk}`,
			chainId,
			address,
			amountWei: amount.toString(),
			recordedAt,
			status: 'settled',
			attempt: 0,
		})
		byChain.set(chainId, (byChain.get(chainId) ?? 0n) + amount)
	}
	const global = obj.global
	if (global !== undefined && (typeof global !== 'object' || global === null || Array.isArray(global))) return null
	for (const [chainId, raw] of Object.entries((global ?? {}) as Record<string, unknown>)) {
		const amount = parseWei(raw)
		if (amount === null) return null
		const already = byChain.get(chainId) ?? 0n
		if (amount > already) {
			spend.push({
				idempotencyKey: `migrated-global:${chainId}`,
				chainId,
				address: '',
				amountWei: (amount - already).toString(),
				recordedAt,
				status: 'settled',
				attempt: 0,
			})
		}
	}
	return { version: 2, spend }
}

function parseSpendRow(raw: unknown): SpendRow | null {
	if (!raw || typeof raw !== 'object') return null
	const row = raw as Record<string, unknown>
	const amount = parseWei(row.amountWei)
	if (amount === null) return null
	if (typeof row.idempotencyKey !== 'string' || row.idempotencyKey.length === 0 || row.idempotencyKey.length > 200) return null
	if (typeof row.chainId !== 'string' || typeof row.address !== 'string') return null
	if (typeof row.recordedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(row.recordedAt)) return null
	if (row.status !== 'pending' && row.status !== 'settled' && row.status !== 'released') return null
	if (typeof row.attempt !== 'number' || !Number.isInteger(row.attempt) || row.attempt < 0) return null
	if (row.hash !== undefined && typeof row.hash !== 'string') return null
	return {
		idempotencyKey: row.idempotencyKey,
		chainId: row.chainId,
		address: row.address.toLowerCase(),
		amountWei: amount.toString(),
		recordedAt: row.recordedAt,
		status: row.status,
		attempt: row.attempt,
		hash: row.hash,
	}
}

function parseWei(raw: unknown): bigint | null {
	if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null
	return BigInt(raw)
}
