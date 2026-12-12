import { existsSync, readFileSync } from 'node:fs'
import { validChild } from './registry'
import { AbiCoder, getAddress, Interface, isAddress, keccak256, type JsonRpcProvider } from 'ethers'
import { ErrorCode, SignerError, denied } from './errors'
import { ARRAY_NAME_RE } from './registry'
import type { RegistryFile } from './registry'
import { errorMessage } from './redact'
import { appendDurableJournalLine } from './txJournal'
import { PM_GRANT_VDR, type DerivedEnrollmentFact } from './pmGrantAdmin'
import { CL_CLUSTER_GAS_TOPUP_WEI, clusterTopUpAmountWei, clusterTopUpNeeded } from './gasKeeper'
import type { SendRequest, TxRecord } from './txManager'

export const CL_POOL_CHAIN_ID = 224422
const GRANT_CLIENT = 'cl-pool-redeem-admin'
/** The PM grant client of pmGrantAdmin.ts. Kept as a literal so this module does not import the grant path. */
const PM_GRANT_CLIENT = 'pm-grant-admin'
const GRANT_METHOD = 'clPool.addRedeemAdmin'
const GRANT_GAS_CAP = 150_000n
const DEFAULT_MAX_WALLETS = 8
const MAX_REHYDRATE_CONCURRENCY = 4
const DEFAULT_REHYDRATE_READ_TIMEOUT_MS = 5_000
const VDR = new Interface([
	'function addRedeemAdmin(address)',
	'function admins(address) view returns (bool)',
	'function redeemAdmins(address) view returns (bool)',
	'event RedeemAdminAdded(address indexed account)',
	// Signature as in the VDR source (line 259). Not verifiable from this worktree; the PM checks it against the deployed source.
	'event AdminAdded(address indexed account)',
])
const PM_ADD_ADMIN = new Interface(['function addAdmin(address account)'])

export function isFixedClPoolGrant(request: SendRequest, pm: string, contract: string): boolean {
	const candidate = request.clPoolGrantCandidate
	return candidate !== undefined && isAddress(candidate) && candidate !== pm &&
		contract.toLowerCase() === PM_GRANT_VDR.toLowerCase() && request.to.toLowerCase() === PM_GRANT_VDR.toLowerCase() &&
		request.client === GRANT_CLIENT && request.method === GRANT_METHOD && request.array === 'PM' &&
		request.chainId === CL_POOL_CHAIN_ID && request.to === contract && request.value === 0n &&
		request.from === pm && request.candidates.length === 1 && request.candidates[0] === pm &&
		request.data === VDR.encodeFunctionData('addRedeemAdmin', [candidate]) &&
		request.idempotencyKey === `cl-redeem-admin:${CL_POOL_CHAIN_ID}:${contract.toLowerCase()}:${candidate.toLowerCase()}` &&
		request.gasLimit !== undefined && request.gasLimit > 0n && request.gasLimit <= GRANT_GAS_CAP &&
		request.maxGas === GRANT_GAS_CAP && request.maxInflightPerKey === 1 &&
		request.maxGasPriceWei !== undefined && request.maxGasPriceWei > 0n && request.maxGasPriceWei <= 30_000_000n &&
		!request.skipSimulation && request.fixedEip1559Fees === undefined && request.expectedNonce === undefined
}

/** Expansion engine settings. manual is the default; auto is an explicit configuration switch. */
export type ClExpansionConfig = {
	mode: 'manual' | 'auto'
	/** Q_sign must be strictly above this count to trigger. */
	queueAbove: number
	/** Q_sign must stay above queueAbove for this long, by timestamp. */
	sustainMs: number
	/** Minimum time after the last activation before the next wallet is started. */
	cooldownMs: number
}

export type ClSignerPoolConfig = {
	client: string
	keyArray: string
	contract: string
	minWallets: number
	maxWallets: number
	/** Dispatch parallelism floor only (the growth trigger is expansion.queueAbove). */
	growAtPending: number
	minGasBalanceWei: string
	maxGrantGasPriceWei: string
	expansion: ClExpansionConfig
	/**
	 * The cluster Gas top-up switch. Off by default: while it is off no cluster wallet is leased, admitted or topped up.
	 * It is independent of config.gasKeeper.enabled and starts no timer.
	 */
	clusterTopUp: boolean
}

/** The keys the pool config accepts. A key outside these is refused at startup, not ignored: a stale key would otherwise fall back to its default silently. */
const CL_POOL_CONFIG_KEYS: ReadonlySet<string> = new Set([
	'client', 'keyArray', 'contract', 'minWallets', 'maxWallets', 'growAtPending', 'minGasBalanceWei', 'maxGrantGasPriceWei', 'expansion', 'clusterTopUp',
])
const CL_EXPANSION_CONFIG_KEYS: ReadonlySet<string> = new Set(['mode', 'queueAbove', 'sustainMs', 'cooldownMs'])

/** Names the first key that is not in `known`, so the startup error points at the stale key. */
function rejectUnknownKeys(object: Record<string, unknown>, known: ReadonlySet<string>, path: string): void {
	for (const key of Object.keys(object)) {
		if (!known.has(key)) throw new Error(`config: ${path}.${key} is not a known key`)
	}
}

function expansionConfig(raw: unknown): ClExpansionConfig {
	if (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw))) {
		throw new Error('config: clSignerPool.expansion must be an object')
	}
	const e = (raw ?? {}) as Record<string, unknown>
	rejectUnknownKeys(e, CL_EXPANSION_CONFIG_KEYS, 'clSignerPool.expansion')
	const mode = e.mode ?? 'manual'
	if (mode !== 'manual' && mode !== 'auto') throw new Error('config: clSignerPool.expansion.mode must be manual or auto')
	const integer = (key: string, fallback: number): number => {
		const value = e[key] ?? fallback
		if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
			throw new Error(`config: clSignerPool.expansion.${key} must be a non-negative integer`)
		}
		return value
	}
	return {
		mode,
		queueAbove: integer('queueAbove', 2000),
		sustainMs: integer('sustainMs', 30_000),
		cooldownMs: integer('cooldownMs', 600_000),
	}
}

export function normalizeClSignerPoolConfig(raw: unknown): ClSignerPoolConfig | undefined {
	if (raw === undefined) return undefined
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('config: clSignerPool must be an object')
	const r = raw as Record<string, unknown>
	rejectUnknownKeys(r, CL_POOL_CONFIG_KEYS, 'clSignerPool')
	if (typeof r.client !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(r.client) || r.client === GRANT_CLIENT) {
		throw new Error('config: clSignerPool.client must be a dedicated caller')
	}
	if (typeof r.keyArray !== 'string' || !ARRAY_NAME_RE.test(r.keyArray) || r.keyArray === 'PM') {
		throw new Error('config: clSignerPool.keyArray must be a dedicated key array')
	}
	if (typeof r.contract !== 'string' || !isAddress(r.contract) || BigInt(r.contract) === 0n) {
		throw new Error('config: clSignerPool.contract must be the VDR address')
	}
	if (r.clusterTopUp !== undefined && typeof r.clusterTopUp !== 'boolean') throw new Error('config: clSignerPool.clusterTopUp must be a boolean')
	const integer = (key: string, min: number, max = Number.MAX_SAFE_INTEGER): number => {
		const value = r[key]
		if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
			throw new Error(`config: clSignerPool.${key} is outside its valid integer range`)
		}
		return value
	}
	const wei = (key: string): string => {
		const value = r[key]
		if (typeof value !== 'string' || !/^[0-9]{1,78}$/.test(value) || BigInt(value) <= 0n || BigInt(value) >= 2n ** 256n) {
			throw new Error(`config: clSignerPool.${key} must be a positive wei value`)
		}
		return value
	}
	const minWallets = integer('minWallets', 2, 64)
	return {
		client: r.client,
		keyArray: r.keyArray,
		contract: getAddress(r.contract),
		minWallets,
		maxWallets: r.maxWallets === undefined ? Math.max(DEFAULT_MAX_WALLETS, minWallets) : integer('maxWallets', minWallets, 64),
		growAtPending: integer('growAtPending', 2),
		minGasBalanceWei: wei('minGasBalanceWei'),
		maxGrantGasPriceWei: wei('maxGrantGasPriceWei'),
		expansion: expansionConfig(r.expansion),
		clusterTopUp: r.clusterTopUp === true,
	}
}

type Anchor = { number: string; hash: string }
type GrantProof = { block: Anchor; transactionHash: string }
export type Stage = 'planned' | 'armed' | 'authorized' | 'admin-armed' | 'admin-authorized' | 'funded' | 'active'

// index is the position within this pool, not the HD child index.
export type ClPoolWallet = { account: number; index: number; address: string; child?: number; requestId?: string }
type Enrollment = ClPoolWallet & {
	pm: string
	stage: Stage
	proof?: GrantProof
	/** The addAdmin transaction hash, once the PM has signed it. */
	adminTx?: string
	adminProof?: GrantProof
	activatedAt?: number
}
type GrantRecord = Pick<TxRecord, 'hash' | 'from' | 'to' | 'data' | 'value' | 'chainId' | 'array' | 'method'> & { status?: TxRecord['status'] }
type PoolProvider = Pick<JsonRpcProvider, 'send' | 'estimateGas' | 'getTransactionReceipt'>

export type ClSignerPoolDeps = {
	/** `children` is the HD child of each member (same order as `addresses`); it lets an existing member be re-derived. */
	registry(): { account: number; addresses: string[]; children?: number[] }
	registryEvidence?(): RegistryFile
	clJournalEvidence?(): ReadonlySet<string>
	pmGrantTargets?(): ReadonlySet<string>
	/** PM grant history that belongs to pool-derived children (not external allowlisted targets or aborted grants). */
	pmGrantHistoryTargets?(): ReadonlySet<string>
	derive(account: number, child: number): string
	reserve(account: number, position: number, legacyAddress?: string): Promise<{ child: number; address: string; requestId: string }>
	confirm(wallet: ClPoolWallet): void
	activate(wallet: ClPoolWallet): Promise<void>
	provider(): PoolProvider
	pm(): string
	/** Undefined means the trusted TxManager journal has no transaction for this key. A journal failure throws. */
	getGrant(client: string, key: string): GrantRecord | undefined
	sendGrant(request: SendRequest): Promise<unknown>
	/** Signs addAdmin for a registered derived target through the PM grant path. `enrollment` is the pool's own fact for it. */
	grantAdmin(address: string, enrollment: DerivedEnrollmentFact): Promise<{ hash: string | null; status: string }>
	/** Starts a gas top-up of one cluster wallet. Resolves when the gas keeper reports it funded; it may never resolve while held. */
	fund(address: string): Promise<void>
	/**
	 * The amount an open top-up row of this wallet would be reused for, or undefined when no row is reused. Memory and the keeper state file only, no chain
	 * read. The preview of a fund step uses it, so the shown amount is the amount the keeper transfers.
	 */
	fundOpenAmountWei?(address: string): string | undefined
	/** Admits an ACTIVE wallet to the cluster, the way a grant admits it. */
	onActive(address: string): void
	/** Q_sign: children queued for a signing wallet plus cluster requests still waiting for one. Read locally, never from the chain. */
	signQueue(): number
	/** Test-only injection for the bounded CL wallet fact hydration reads. */
	rehydrateReadTimeoutMs?: number
	checkEnrollment?(): Promise<void>
	canManage(): boolean
	audit(event: { event: string; [key: string]: unknown }): void
	alert?(level: 'info' | 'warn' | 'critical', key: string, message: string): void
	now?(): number
}

const QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i
const HASH = /^0x[0-9a-f]{64}$/i
const STAGES: readonly Stage[] = ['planned', 'armed', 'authorized', 'admin-armed', 'admin-authorized', 'funded', 'active']

function isAnchor(value: unknown): value is Anchor {
	const block = value as Partial<Anchor> | null
	return !!block && typeof block.number === 'string' && QUANTITY.test(block.number) &&
		typeof block.hash === 'string' && HASH.test(block.hash)
}

function assertUsableEnrollment(row: Enrollment): void {
	const proof = row.proof
	const proofOk = (p: GrantProof | undefined) => !!p && isAnchor(p.block) && HASH.test(p.transactionHash)
	const pastRedeem = row.stage !== 'planned' && row.stage !== 'armed'
	const pastAdmin = row.stage === 'admin-authorized' || row.stage === 'funded' || row.stage === 'active'
	if (!Number.isSafeInteger(row.account) || row.account < 0 ||
		!Number.isSafeInteger(row.index) || row.index < 0 || row.index >= 64 ||
		((row.child === undefined) !== (row.requestId === undefined)) ||
		(row.child !== undefined && (!validChild(row.child) || row.requestId !== 'cl:'+row.account+':'+row.index)) ||
		!isAddress(row.address) || !isAddress(row.pm) || !STAGES.includes(row.stage) ||
		(pastRedeem && !proofOk(proof)) ||
		(pastAdmin && !proofOk(row.adminProof)) ||
		(row.adminTx !== undefined && !HASH.test(row.adminTx)) ||
		(row.stage === 'active' && !Number.isSafeInteger(row.activatedAt))) {
		throw new Error('CL wallet-pool journal contains an invalid enrollment')
	}
}

/** One step the engine may take next. `kind` says whether it signs; `stage` is the stage it leads to. */
type Action = {
	kind: 'reserve' | 'redeem' | 'authorize-redeem' | 'enroll' | 'admin' | 'authorize-admin' | 'fund' | 'funded' | 'activate'
	stage: Stage
	address: string
	key: string
	/** Canonical calldata for a signing step, or null for a local step. */
	calldata: string | null
	signs: boolean
	/** The enrollment row this step belongs to. Undefined for a new growth step. */
	row?: Enrollment
	index?: number
	account?: number
	legacy?: boolean
	data?: string
	gasLimit?: bigint
	proof?: GrantProof
	adminProof?: GrantProof
	enrollment?: DerivedEnrollmentFact
	ensure?: boolean
	amountWei?: string
}
type Wait = { kind: 'wait' | 'blocked'; reason: string }
type NextStep = Action | Wait

/** Public wait/blocked result from {@link ClSignerPool.advanceReplenish}. */
export type ClPoolWait = Wait
/** Result of one replenish advance: wait/blocked, or one action already executed. */
export type ClReplenishAdvance = Wait | { kind: 'advanced' }

function isWait(step: NextStep): step is Wait {
	return step.kind === 'wait' || step.kind === 'blocked'
}

/**
 * Step identity (step id rule): keccak256(abi.encode(string stage, address address, string key, bytes calldata)). A local
 * step has no calldata and hashes as `0x`. `kind` and `amountWei` are not part of it (the step id rule names exactly these four fields).
 */
export function clStepId(step: { stage: Stage; address: string; key: string; calldata: string | null }): string {
	return keccak256(AbiCoder.defaultAbiCoder().encode(
		['string', 'address', 'string', 'bytes'], [step.stage, getAddress(step.address), step.key, step.calldata ?? '0x'],
	))
}

/** Accepts `0x` plus 64 hex, or the 64 hex without `0x` (the earlier form). Returns the lowercase `0x` form, or undefined when malformed. */
function normalizeStepId(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined
	const hex = /^(?:0x)?([0-9a-f]{64})$/i.exec(value)
	return hex ? `0x${hex[1]!.toLowerCase()}` : undefined
}

/** The operator-facing kind of a step. Local steps keep their internal names; the step id rule lists only the signing kinds. */
function operatorKind(kind: Action['kind']): string {
	switch (kind) {
		case 'redeem': return 'addRedeemAdmin'
		case 'admin': return 'addAdmin'
		default: return kind
	}
}

/** The three `pm.newAdmin` actions. Any other key, a `target`, or a missing `approvedStepId` is refused before anything runs. */
export type NewAdminCommand = { action: 'preview' } | { action: 'step'; approvedStepId: unknown } | { action: 'status' }
export function parseNewAdminArgs(args: unknown): NewAdminCommand {
	if (!args || typeof args !== 'object' || Array.isArray(args)) {
		throw new SignerError(ErrorCode.INVALID_PARAMS, 'pm.newAdmin arguments must be an object')
	}
	const a = args as Record<string, unknown>
	const keys = Object.keys(a)
	switch (a.action) {
		case 'preview':
			if (keys.length !== 1) throw new SignerError(ErrorCode.INVALID_PARAMS, 'preview takes no other arguments')
			return { action: 'preview' }
		case 'status':
			if (keys.length !== 1) throw new SignerError(ErrorCode.INVALID_PARAMS, 'status takes no other arguments')
			return { action: 'status' }
		case 'step':
			if (keys.length !== 2 || !Object.hasOwn(a, 'approvedStepId')) throw new SignerError(ErrorCode.INVALID_PARAMS, 'step takes approvedStepId only')
			return { action: 'step', approvedStepId: a.approvedStepId }
		default:
			throw new SignerError(ErrorCode.INVALID_PARAMS, 'pm.newAdmin action must be preview, step or status')
	}
}

/**
 * The `pm.newAdmin` preview of one step, in the step preview shape. `to`, `calldata`, `gasCap` and `maxGasPriceWei` are null where the step has none.
 * `amountWei` is shown for a fund step only, and is not part of `stepId`.
 */
export type PreviewStep = {
	state: 'step'
	mode: 'manual' | 'auto'
	kind: string
	stage: Stage
	address: string
	to: string | null
	calldata: string | null
	key: string
	gasCap: string | null
	maxGasPriceWei: string | null
	stepId: string
	amountWei?: string
}

/** The answer when no signing step ran: the same shape as a preview without a step, so `kind` is `none`. */
export type NoneStep = { state: 'wait' | 'blocked'; mode: 'manual' | 'auto'; kind: 'none'; reason: string }

/** One local step that a step call ran: its kind, the wallet it concerns and the step id it was run under. */
export type LocalStepReport = { kind: string; address: string; stepId: string }

/** Local steps one `step` call may run ahead of the signing step. Each local step moves the stage on, so the bound is small. */
const LOCAL_STEP_PASSES = 8

/** Minimum spacing of event-driven passes. An event inside the window is coalesced: it is not queued, and the first event after the window runs one pass. There is no timer. */
const KICK_MIN_INTERVAL_MS = 5_000

export type ClExpansionState = 'idle' | 'wouldExpand' | 'in-progress' | 'blocked' | 'capped'
export type ClExpansionStatus = {
	mode: 'manual' | 'auto'
	state: ClExpansionState
	stage: Stage | null
	address: string | null
	queue: number
	wallets: number
	max: number
	nextEligibleAt: number | null
	atMaxWallets: boolean
}

export class ClSignerPool {
	private readonly route: string
	/**
	 * Known facts per member, keyed by lowercase address: the admin and redeem roles from an unlock, grant or activation event, and the
	 * Gas from the last event read or signing-time record. The readiness answer reads only these facts, never the chain.
	 */
	private readonly known = new Map<string, { admin?: boolean; redeemAdmin?: boolean; balance?: bigint }>()
	private qualificationVersionValue = 0
	private cacheEpoch = 0
	private readonly walletReadEpochs = new Map<string, number>()
	private readonly inFlightWalletHydrations = new Map<string, Promise<void>>()
	private readonly inFlightAdminReads = new Map<string, Promise<boolean>>()
	private activeQualificationReads = 0
	private readonly qualificationReadWaiters: Array<(release: () => void) => void> = []
	private rehydratingPass?: Promise<void>
	private readonly rehydrateReadTimeoutMs: number
	/** Failed required reads are distinct from a confirmed missing role or a known low balance. */
	private readonly readFailures = new Map<string,Set<'redeem-role-read'|'admin-role-read'|'admission-balance-read'>>()
	private readonly redeemReads = new Map<string, Promise<boolean>>()
	private readonly enrollments = new Map<number, Enrollment>()
	private managing = false
	private running = false
	/** When Q_sign first went above queueAbove, by timestamp. Cleared the moment it does not. */
	private pressureSince?: number
	/** Set when a step reported a refusal that needs an operator (revert, or Gas still below target after a top-up). Recomputed from state. */
	private blockedReason?: string
	private readonly fundPending = new Set<string>()
	private readonly fundSettled = new Set<string>()
	/**
	 * The fund amount that `preview` showed for each fund step, keyed by its step id. Memory only: a restart empties it, so a
	 * fund step is then refused until it is previewed again. The step id does not carry the amount, so this record is what binds it.
	 */
	private readonly fundPreviews = new Map<string, string>()
	private journalAvailable = true
	/** When the last event-driven pass started. An event inside the window after it is coalesced. */
	private lastKickAt?: number

	constructor(
		readonly config: ClSignerPoolConfig,
		private readonly journalPath: string,
		private readonly deps: ClSignerPoolDeps,
	) {
		this.route = [CL_POOL_CHAIN_ID, config.client, config.keyArray, config.contract.toLowerCase()].join(':')
		this.rehydrateReadTimeoutMs = deps.rehydrateReadTimeoutMs ?? DEFAULT_REHYDRATE_READ_TIMEOUT_MS
		try {
			this.load()
		} catch (e) {
			this.journalAvailable = false
			this.deps.audit({ event: 'cl.pool.journal_unavailable', reason: errorMessage(e) })
		}
	}

	managesArray(array: string): boolean {
		return this.config.keyArray === array
	}

	matches(client: string, array: string, chainId: number, to: string): boolean {
		return this.config.client === client && this.managesArray(array) &&
			chainId === CL_POOL_CHAIN_ID && getAddress(to) === this.config.contract
	}

	/** Enables event handling and runs one pass. There is no timer: each step follows an event. */
	start(): void {
		if (this.running) return
		this.running = true
		void this.kick()
	}

	stop(): void {
		this.running = false
	}

	status(): unknown {
		const enrollments = [...this.enrollments.values()].map((row) => {
			try {
				return { ...row, transactionHash: this.deps.getGrant(GRANT_CLIENT, this.grantKey(row.address))?.hash ?? null }
			} catch {
				return { ...row, transactionHash: null }
			}
		})
		return { route: this.route, journalAvailable: this.journalAvailable, pendingRequests: this.deps.signQueue(), enrollments }
	}

	/** Monotone version of event-maintained role and balance facts used by send-time qualification snapshots. */
	qualificationVersion(): number { return this.qualificationVersionValue }

	async eligibleWallets(): Promise<string[]> {
		return (await this.assessWallets()).wallets
	}

	/**
	 * ACTIVE registry members, the set `assessWallets` reads. Synchronous and read-free: it only inspects the registry and the
	 * enrollment rows.
	 */
	activeAddresses(): string[] {
		const registry = this.registry()
		return registry.addresses.filter((_address, index) => {
			const row = this.enrollments.get(index)
			return !row || (row.stage === 'active' && row.account === registry.account && row.address === registry.addresses[index])
		})
	}

	registryAddressCount(): number { return this.registry().addresses.length }

	/**
	 * Reads the redeem role of one member at the latest block. Read on unlock, admission and grant events only, never on a timer.
	 * The result is recorded for `assessWallets`.
	 */
	async isRedeemAdmin(address: string): Promise<boolean> {
		const key = address.toLowerCase()
		const pending = this.redeemReads.get(key)
		if (pending) return pending
		const epoch = this.captureWalletReadEpoch(key)
		const read = this.readRedeemAdmin(address, key, epoch)
		this.redeemReads.set(key, read)
		try { return await read }
		finally { if (this.redeemReads.get(key) === read) this.redeemReads.delete(key) }
	}

	private async readRedeemAdmin(address: string, key: string, epoch: { cache: number; wallet: number }): Promise<boolean> {
		try {
			await this.checkChain()
			const redeemAdmin = await this.role(address, 'latest')
			if (!this.walletReadEpochCurrent(key, epoch)) return redeemAdmin
			const prior = this.known.get(key)
			this.known.set(key, { ...prior, redeemAdmin })
			if (prior?.redeemAdmin !== redeemAdmin) this.qualificationVersionValue++
			this.clearReadFailure(key, 'redeem-role-read')
			return redeemAdmin
		} catch (error) {
			if (this.walletReadEpochCurrent(key, epoch)) {
				this.noteRequiredReadFailure(address, 'redeem-role-read')
				this.forgetRole(address, 'redeemAdmin')
			}
			throw error
		}
	}

	adminFactKnown(address: string): boolean {
		return this.known.get(address.toLowerCase())?.admin !== undefined
	}

	/** Records a confirmed required-read failure; never use this for a missing role or a known low balance. */
	noteRequiredReadFailure(address: string, stage: 'redeem-role-read' | 'admin-role-read' | 'admission-balance-read'): void {
		const key = address.toLowerCase()
		this.noteReadFailure(key, stage)
		if (stage === 'admission-balance-read') this.forgetBalance(address)
	}

	/** Records a successful balance read. The gas keeper reports each such read here; this reads nothing. */
	noteBalance(address: string, balanceWei: bigint): void {
		const key = address.toLowerCase()
		const prior = this.known.get(key)
		this.known.set(key, { ...prior, balance: balanceWei })
		if (prior?.balance !== balanceWei) this.qualificationVersionValue++
		this.clearReadFailure(key, 'admission-balance-read')
	}

	/**
	 * Signing wallets for one settlement estimate. Read-free: the redeem role comes from the unlock or grant event and the Gas from
	 * the last signing-time record, both already recorded. Only the estimate itself reads the chain. `complete` means every ACTIVE member has both facts,
	 * so a split is decided only on a full picture.
	 */
	async assessWallets(): Promise<{ wallets: string[]; complete: boolean; version: number; readFailures?: { wallet: string; stage: 'redeem-role-read' | 'admission-balance-read' }[] }> {
		if (!this.journalAvailable) throw new SignerError(ErrorCode.UPSTREAM, 'CL wallet-pool journal unavailable')
		if (!this.deps.canManage()) throw denied('CL wallet pool is not available for signing')
		const assessment = this.settlementWalletAssessment()
		if (!assessment.wallets.length) {
			const failedRead = assessment.readFailures?.[0]
			if (failedRead) {
				throw new SignerError(ErrorCode.UPSTREAM, `CL required wallet ${failedRead.stage} failed`, {
					clLastFailure: true, clFailureKind: 'O1', clFailureStage: failedRead.stage, wallet: failedRead.wallet,
				})
			}
			if (!assessment.complete) throw new SignerError(ErrorCode.UPSTREAM, 'CL signing wallet readiness unavailable')
			throw new SignerError(ErrorCode.NO_IDLE_KEY, 'no authorized CL signing wallet with configured Gas')
		}
		return assessment
	}

	/** Final synchronous qualification check for the specified fact version; it performs no RPC or await. */
	isEligibleAtVersion(address: string, lane: 'settlement' | 'withdraw', version: number): boolean {
		if (version !== this.qualificationVersionValue) return false
		const current = lane === 'settlement' ? this.settlementWalletAssessment() : this.withdrawWalletAssessment()
		return current.version === version && current.wallets.some((wallet) => wallet.toLowerCase() === address.toLowerCase())
	}

	/** WithdrawNativeBatch requires the admin role, not the settlement redeem role. The read-free assessment is re-evaluated by FIFO predicates. */
	async assessWithdrawWallets(): Promise<{ wallets: string[]; complete: boolean; version: number; readFailures?: { wallet: string; stage: 'admin-role-read'|'admission-balance-read' }[] }> {
		if (!this.journalAvailable) throw new SignerError(ErrorCode.UPSTREAM, 'CL wallet-pool journal unavailable')
		if (!this.deps.canManage()) throw denied('CL wallet pool is not available for signing')
		const assessment = this.withdrawWalletAssessment()
		if (!assessment.wallets.length) {
			const failedRead = assessment.readFailures?.[0]
			if (failedRead) {
				throw new SignerError(ErrorCode.UPSTREAM, `CL required wallet ${failedRead.stage} failed`, {
					clLastFailure: true, clFailureKind: 'O1', clFailureStage: failedRead.stage, wallet: failedRead.wallet,
				})
			}
			if (!assessment.complete) throw new SignerError(ErrorCode.UPSTREAM, 'CL withdrawal wallet readiness unavailable')
			throw new SignerError(ErrorCode.NO_IDLE_KEY, 'no authorized CL withdrawal wallet with configured Gas')
		}
		return assessment
	}

	withdrawWalletAssessment(): { wallets: string[]; complete: boolean; version: number; readFailures?: { wallet: string; stage: 'admin-role-read'|'admission-balance-read' }[] } {
		const minimum = BigInt(this.config.minGasBalanceWei)
		const members = this.activeAddresses().map((address) => ({ address, known: this.known.get(address.toLowerCase()), failures: this.readFailures.get(address.toLowerCase()) }))
		const failed = (failures: Set<'redeem-role-read'|'admin-role-read'|'admission-balance-read'> | undefined) => failures?.has('admin-role-read') || failures?.has('admission-balance-read')
		const complete = members.every(({ known, failures }) => !failed(failures) && (known?.admin === false || (known?.admin === true && known.balance !== undefined)))
		const wallets = members.filter(({ known, failures }) => !failed(failures) && known?.admin === true && known.balance !== undefined && known.balance >= minimum).map(({ address }) => address)
		const readFailures = members.flatMap(({ address, failures }) => (['admin-role-read','admission-balance-read'] as const)
			.filter((stage) => failures?.has(stage)).map((stage) => ({ wallet: address, stage })))
		return { wallets, complete, version: this.qualificationVersionValue, ...(readFailures.length ? { readFailures } : {}) }
	}

	private settlementWalletAssessment(): { wallets: string[]; complete: boolean; version: number; readFailures?: { wallet: string; stage: 'redeem-role-read' | 'admission-balance-read' }[] } {
		const minimum = BigInt(this.config.minGasBalanceWei)
		const members = this.activeAddresses().map((address) => ({ address, known: this.known.get(address.toLowerCase()), readFailure: this.readFailures.get(address.toLowerCase()) }))
		// A failed required read keeps its member out of completeness and eligibility; a member with the redeem role also needs its recorded Gas.
		const complete = members.every(({ known, readFailure }) => !readFailure?.has('redeem-role-read') && !readFailure?.has('admission-balance-read') &&
			(known?.redeemAdmin === false || (known?.redeemAdmin === true && known.balance !== undefined)))
		const wallets = members.filter(({ known, readFailure }) => !readFailure?.has('redeem-role-read') && !readFailure?.has('admission-balance-read') && known?.redeemAdmin === true &&
			known.balance !== undefined && known.balance >= minimum).map(({ address }) => address)
		const readFailures = members.flatMap(({ address, readFailure }) => (['redeem-role-read','admission-balance-read'] as const)
			.filter((stage) => readFailure?.has(stage)).map((stage) => ({ wallet: address, stage })))
		return { wallets, complete, version: this.qualificationVersionValue, ...(readFailures.length ? { readFailures } : {}) }
	}

	/**
	 * Reads the admin role of one member at the latest block and records it. It runs on admission and grant events only, for a member that
	 * holds the redeem role or is already in the cluster. A failed read invalidates the cached fact but does not prove the member lacks admin.
	 */
	async readAdmin(address: string): Promise<boolean> {
		const key = address.toLowerCase()
		const existing = this.inFlightAdminReads.get(key)
		if (existing) return existing
		const epoch = this.captureWalletReadEpoch(key)
		let operation!: Promise<boolean>
		operation = this.readAdminBounded(address, key, epoch, () => {
			if (this.inFlightAdminReads.get(key) === operation) this.inFlightAdminReads.delete(key)
		})
		this.inFlightAdminReads.set(key, operation)
		return operation
	}

	private async acquireQualificationRead(): Promise<() => void> {
		if (this.activeQualificationReads < MAX_REHYDRATE_CONCURRENCY) {
			this.activeQualificationReads++
			return this.makeQualificationReadRelease()
		}
		return new Promise((resolve) => this.qualificationReadWaiters.push(resolve))
	}

	private makeQualificationReadRelease(): () => void {
		let released = false
		return () => {
			if (released) return
			released = true
			const next = this.qualificationReadWaiters.shift()
			if (next) next(this.makeQualificationReadRelease())
			else this.activeQualificationReads--
		}
	}

	private async readAdminBounded(address: string, key: string, epoch: { cache: number; wallet: number }, onPhysicalSettled: () => void): Promise<boolean> {
		const release = await this.acquireQualificationRead()
		let settled = false
		let timedOut = false
		let timer: ReturnType<typeof setTimeout> | undefined
		const physical = Promise.resolve().then(async () => {
			if (!this.walletReadEpochCurrent(key, epoch)) throw new Error('CL admin read became stale before start')
			await this.checkChain()
			const admin = await this.adminRole(address, 'latest')
			if (!this.walletReadEpochCurrent(key, epoch)) throw new Error('CL admin read became stale')
			this.noteFacts(address, { admin })
			this.clearReadFailure(key, 'admin-role-read')
			return admin
		})
		const settledPhysical = physical.then(() => {
			settled = true
			release()
			onPhysicalSettled()
		}, () => {
			settled = true
			release()
			onPhysicalSettled()
		})
		void settledPhysical
		const timeout = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				timedOut = true
				reject(new Error('CL wallet admin-role-read timed out'))
			}, this.rehydrateReadTimeoutMs)
			timer.unref?.()
		})
		try {
			return await Promise.race([physical, timeout])
		} catch (error) {
			if (this.walletReadEpochCurrent(key, epoch)) {
				if (timedOut) this.advanceWalletReadEpoch(key)
				this.noteRequiredReadFailure(address, 'admin-role-read')
				this.forgetRole(address, 'admin')
			}
			throw error
		} finally {
			if (timer) clearTimeout(timer)
			if (!settled) { /* capacity remains held until the underlying RPC settles */ }
		}
	}

	private forgetRole(address: string, role: 'admin' | 'redeemAdmin'): void {
		const lower = address.toLowerCase()
		const facts = { ...this.known.get(lower) }
		const changed = facts[role] !== undefined
		delete facts[role]
		this.known.set(lower, facts)
		if (changed) this.qualificationVersionValue++
	}

	private forgetBalance(address: string): void {
		const lower = address.toLowerCase()
		const facts = { ...this.known.get(lower) }
		if (facts.balance === undefined) return
		delete facts.balance
		this.known.set(lower, facts)
		this.qualificationVersionValue++
	}

	/** Records facts that an event has just proved, such as a finalized grant event. Reads nothing. */
	private noteFacts(address: string, facts: { admin?: boolean; redeemAdmin?: boolean; balance?: bigint }): void {
		const lower = address.toLowerCase()
		const prior = this.known.get(lower)
		const changed = Object.entries(facts).some(([key, value]) => prior?.[key as 'admin' | 'redeemAdmin' | 'balance'] !== value)
		this.known.set(lower, { ...prior, ...facts })
		if (facts.admin !== undefined) this.clearReadFailure(lower, 'admin-role-read')
		if (facts.redeemAdmin !== undefined) this.clearReadFailure(lower, 'redeem-role-read')
		if (changed) this.qualificationVersionValue++
	}

	private noteReadFailure(address: string, stage: 'redeem-role-read'|'admin-role-read'|'admission-balance-read'): void {
		const stages = this.readFailures.get(address) ?? new Set<'redeem-role-read'|'admin-role-read'|'admission-balance-read'>()
		if (!stages.has(stage)) this.qualificationVersionValue++
		stages.add(stage)
		this.readFailures.set(address, stages)
	}

	private clearReadFailure(address: string, stage: 'redeem-role-read'|'admin-role-read'|'admission-balance-read'): void {
		const stages = this.readFailures.get(address)
		if (stages?.delete(stage)) this.qualificationVersionValue++
		if (stages?.size === 0) this.readFailures.delete(address)
	}

	/**
	 * Per-role readiness of the ACTIVE registry members (event-maintained). Read-free: it reads the registry, enrollment rows and recorded facts,
	 * never the chain, and starts no pass. `unknown` identifies facts absent or invalidated by a required read failure; legacy display fields stay unchanged.
	 */
	readiness(): { withdrawReady: boolean; fullyReady: boolean; wallets: { address: string; roles: { admin: boolean; redeemAdmin: boolean }; balance: string }[] } {
		if (!this.journalAvailable) throw new SignerError(ErrorCode.UPSTREAM, 'CL wallet-pool journal unavailable')
		const registry = this.registry()
		const active = this.activeAddresses()
		const minimum = BigInt(this.config.minGasBalanceWei)
		const rows = active.map((address) => {
			const key = address.toLowerCase()
			const known = this.known.get(key)
			const failures = this.readFailures.get(key)
			const unknown: ('admin' | 'redeemAdmin' | 'balance')[] = []
			if (known?.admin === undefined || failures?.has('admin-role-read')) unknown.push('admin')
			if (known?.redeemAdmin === undefined || failures?.has('redeem-role-read')) unknown.push('redeemAdmin')
			if (known?.balance === undefined || failures?.has('admission-balance-read')) unknown.push('balance')
			return { address, roles: { admin: known?.admin === true, redeemAdmin: known?.redeemAdmin === true }, balance: known?.balance ?? 0n,
				known, failures, unknown }
		})
		const funded = (row: (typeof rows)[number]) => row.known?.balance !== undefined && row.known.balance >= minimum
		return {
			withdrawReady: rows.some((row) => row.roles.admin && !row.failures?.has('admin-role-read') &&
				!row.failures?.has('admission-balance-read') && funded(row)),
			fullyReady: registry.addresses.length >= this.config.minWallets && active.length === registry.addresses.length &&
				rows.every((row) => row.roles.admin && row.roles.redeemAdmin && !row.failures?.size && funded(row)),
			wallets: rows.map((row) => ({ address: row.address, roles: row.roles, balance: row.balance.toString() })),
		}
	}

	/** Local diagnostics for internal recovery only; never included in readiness/status RPC output. */
	walletFactDiagnostics(): { address: string; unknown: ('admin' | 'redeemAdmin' | 'balance')[]; failures: string[] }[] {
		return this.activeAddresses().map((address) => {
			const key = address.toLowerCase()
			const known = this.known.get(key)
			const failures = this.readFailures.get(key)
			const unknown: ('admin' | 'redeemAdmin' | 'balance')[] = []
			if (known?.admin === undefined || failures?.has('admin-role-read')) unknown.push('admin')
			if (known?.redeemAdmin === undefined || failures?.has('redeem-role-read')) unknown.push('redeemAdmin')
			if (known?.balance === undefined || failures?.has('admission-balance-read')) unknown.push('balance')
			return { address, unknown, failures: [...(failures ?? [])] }
		})
	}

	hasInFlightAdminRead(): boolean { return this.inFlightAdminReads.size > 0 }

	/**
	 * Count of ACTIVE wallets that already hold admin + redeemAdmin with balance ≥ minGasBalanceWei.
	 * Event-maintained only (fail closed when a fact is missing). Used by cold-start replenish.
	 */
	usableCount(): number {
		if (!this.journalAvailable) return 0
		const minimum = BigInt(this.config.minGasBalanceWei)
		let count = 0
		for (const address of this.activeAddresses()) {
			const key = address.toLowerCase()
			const known = this.known.get(key)
			const failures = this.readFailures.get(key)
			if (!failures?.size && known?.admin === true && known.redeemAdmin === true && known.balance !== undefined && known.balance >= minimum) count += 1
		}
		return count
	}

	private captureWalletReadEpoch(key: string): { cache: number; wallet: number } {
		return { cache: this.cacheEpoch, wallet: this.walletReadEpochs.get(key) ?? 0 }
	}

	private walletReadEpochCurrent(key: string, epoch: { cache: number; wallet: number }): boolean {
		return epoch.cache === this.cacheEpoch && epoch.wallet === (this.walletReadEpochs.get(key) ?? 0)
	}

	private advanceWalletReadEpoch(key: string): void {
		this.walletReadEpochs.set(key, (this.walletReadEpochs.get(key) ?? 0) + 1)
	}

	/** Clear process-local qualification cache after the signer locks and invalidate all earlier asynchronous reads. */
	clearQualificationCache(): void {
		this.cacheEpoch++
		this.walletReadEpochs.clear()
		this.known.clear()
		this.readFailures.clear()
		this.redeemReads.clear()
		this.qualificationVersionValue++
	}

	private async readHydrationValue<T>(
		address: string,
		stage: 'redeem-role-read' | 'admin-role-read' | 'admission-balance-read',
		epoch: { cache: number; wallet: number },
		read: () => Promise<T>,
	): Promise<{ kind: 'value'; value: T } | { kind: 'failed' | 'stale' | 'in-flight' }> {
		const key = address.toLowerCase()
		if (this.inFlightWalletHydrations.has(key) || this.inFlightWalletHydrations.size >= MAX_REHYDRATE_CONCURRENCY) return { kind: 'in-flight' }
		const release = await this.acquireQualificationRead()
		if (this.inFlightWalletHydrations.has(key)) { release(); return { kind: 'in-flight' } }
		if (!this.walletReadEpochCurrent(key, epoch)) { release(); return { kind: 'stale' } }
		let settled = false
		let timedOut = false
		let timer: ReturnType<typeof setTimeout> | undefined
		const operation = Promise.resolve().then(read)
		const tracked = operation.then(() => {
			settled = true
			if (this.inFlightWalletHydrations.get(key) === tracked) this.inFlightWalletHydrations.delete(key)
			release()
		}, () => {
			settled = true
			if (this.inFlightWalletHydrations.get(key) === tracked) this.inFlightWalletHydrations.delete(key)
			release()
		})
		this.inFlightWalletHydrations.set(key, tracked)
		const timeout = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				timedOut = true
				reject(new Error(`CL wallet ${stage} timed out`))
			}, this.rehydrateReadTimeoutMs)
			timer.unref?.()
		})
		try {
			const value = await Promise.race([operation, timeout])
			if (!this.walletReadEpochCurrent(key, epoch)) return { kind: 'stale' }
			return { kind: 'value', value }
		} catch {
			if (this.walletReadEpochCurrent(key, epoch)) {
				if (timedOut) this.advanceWalletReadEpoch(key)
				this.noteRequiredReadFailure(address, stage)
				if (stage === 'redeem-role-read') this.forgetRole(address, 'redeemAdmin')
				else if (stage === 'admin-role-read') this.forgetRole(address, 'admin')
			}
			return { kind: this.walletReadEpochCurrent(key, epoch) ? 'failed' : timedOut ? 'failed' : 'stale' }
		} finally {
			if (timer) clearTimeout(timer)
			if (settled && this.inFlightWalletHydrations.get(key) === tracked) this.inFlightWalletHydrations.delete(key)
		}
	}

	private needsHydration(address: string): boolean {
		const key = address.toLowerCase()
		const known = this.known.get(key)
		if (known?.admin === false || known?.redeemAdmin === false) return false
		const minimum = BigInt(this.config.minGasBalanceWei)
		if (known?.balance !== undefined && known.balance < minimum) return false
		return Boolean(this.readFailures.get(key)?.size) || known?.redeemAdmin === undefined ||
			known?.admin === undefined || known?.balance === undefined
	}

	private async rehydrateWallet(address: string, onWalletReady?: () => void): Promise<void> {
		const key = address.toLowerCase()
		if (this.inFlightWalletHydrations.has(key)) return
		const epoch = this.captureWalletReadEpoch(key)
		let known = this.known.get(key)
		let failures = this.readFailures.get(key)
		if (failures?.has('redeem-role-read') || known?.redeemAdmin === undefined) {
			const result = await this.readHydrationValue(address, 'redeem-role-read', epoch, () => this.isRedeemAdmin(address))
			if (result.kind !== 'value' || !this.walletReadEpochCurrent(key, epoch)) return
		}
		known = this.known.get(key)
		failures = this.readFailures.get(key)
		if (known?.redeemAdmin === false || known?.admin === false) return
		if (failures?.has('admission-balance-read') ||
			((known?.redeemAdmin === true || known?.admin === true) && known.balance === undefined)) {
			const result = await this.readHydrationValue(address, 'admission-balance-read', epoch, () => this.balance(address))
			if (result.kind !== 'value' || !this.walletReadEpochCurrent(key, epoch)) return
			this.noteBalance(address, result.value)
		}
		known = this.known.get(key)
		failures = this.readFailures.get(key)
		if (failures?.has('admin-role-read') || (known?.redeemAdmin === true && known.admin === undefined)) {
			try { await this.readAdmin(address) }
			catch { return }
			if (!this.walletReadEpochCurrent(key, epoch)) return
		}
		if (!this.walletReadEpochCurrent(key, epoch)) return
		const admitted = this.known.get(key)
		if (!this.readFailures.get(key)?.size && admitted?.admin === true && admitted.redeemAdmin === true &&
			admitted.balance !== undefined && admitted.balance >= BigInt(this.config.minGasBalanceWei)) {
			this.deps.onActive(address)
			onWalletReady?.()
		}
	}

	private async runRehydratePass(onWalletReady?: () => void): Promise<void> {
		if (!this.journalAvailable || !this.deps.canManage()) return
		const targets = this.activeAddresses().filter((address) => this.needsHydration(address))
		let next = 0
		const worker = async (): Promise<void> => {
			for (;;) {
				const address = targets[next++]
				if (!address) return
				try { await this.rehydrateWallet(address, onWalletReady) }
				catch { /* per-wallet read failures never abort the rest of this pass */ }
			}
		}
		await Promise.all(Array.from({ length: Math.min(targets.length, MAX_REHYDRATE_CONCURRENCY) }, () => worker()))
	}

	/** One bounded hydration pass: only members with an unknown or failed fact are read. */
	async rehydratePendingFacts(onWalletReady?: () => void): Promise<void> {
		if (this.rehydratingPass) {
			await this.rehydratingPass
			return
		}
		const pass = this.runRehydratePass(onWalletReady)
		this.rehydratingPass = pass
		try { await pass }
		finally { if (this.rehydratingPass === pass) this.rehydratingPass = undefined }
	}

	factsPending(): boolean {
		if (!this.journalAvailable) return true
		const minimum = BigInt(this.config.minGasBalanceWei)
		return this.activeAddresses().some((address) => {
			const key = address.toLowerCase()
			const known = this.known.get(key)
			if (known?.admin === false || known?.redeemAdmin === false) return false
			if (this.readFailures.has(key)) return true
			if (known?.balance !== undefined && known.balance < minimum) return false
			return known?.admin === undefined || known?.redeemAdmin === undefined || known?.balance === undefined
		})
	}

	grantScopeValid(): boolean {
		return this.config.contract.toLowerCase() === PM_GRANT_VDR.toLowerCase() &&
			BigInt(this.config.maxGrantGasPriceWei) > 0n && BigInt(this.config.maxGrantGasPriceWei) <= 30_000_000n
	}

	verifyRegistryHistory(): void {
		const file = this.deps.registryEvidence?.()
		if (!file) return
		const array = file.arrays.find((entry) => entry.name === this.config.keyArray && entry.status === 'active')
		if (!array) this.registryRollback()
		for (const sender of this.deps.clJournalEvidence?.() ?? []) {
			if (!array.addresses.some((address) => address.toLowerCase() === sender.toLowerCase())) this.registryRollback()
		}
		const registered = new Set(file.arrays.flatMap((entry) => entry.addresses.map((address) => address.toLowerCase())))
		for (const target of this.deps.pmGrantHistoryTargets?.() ?? []) if (!registered.has(target.toLowerCase())) this.registryRollback()
		for (const row of this.enrollments.values()) {
			let allocationActive = false
			if (row.requestId) {
				const issued = file.allocation?.requests.find((request) => request.requestId === row.requestId)
				const member = issued?.members[0]
				if (!member || member.child !== row.child || member.address.toLowerCase() !== row.address.toLowerCase() ||
					issued?.account !== row.account || issued.position !== row.index || issued.name !== this.config.keyArray) this.registryRollback()
				allocationActive = issued.state === 'active'
			}
			const allocationEnrolled = row.stage === 'admin-armed' || row.stage === 'admin-authorized' || row.stage === 'funded' || row.stage === 'active'
			const slot = array.addresses[row.index]?.toLowerCase()
			const slotMatches = slot === row.address.toLowerCase()
			if (allocationActive || allocationEnrolled || slotMatches) {
				if ((row.requestId && !allocationActive) || slot !== row.address.toLowerCase()) this.registryRollback()
			} else if (array.addresses.length !== row.index) {
				// A retained allocation is pre-enrollment only while its exact append slot is still unused.
				this.registryRollback()
			}
			if (row.proof) {
				const record = this.deps.getGrant(GRANT_CLIENT,this.grantKey(row.address))
				if (!record || record.hash.toLowerCase() !== row.proof.transactionHash.toLowerCase()) this.registryRollback()
			}
			if (row.adminTx) {
				const record = this.deps.getGrant(PM_GRANT_CLIENT,this.adminKey(row.address))
				if (!record || record.hash.toLowerCase() !== row.adminTx.toLowerCase()) this.registryRollback()
			}
		}
	}

	private registryRollback(): never {
		this.deps.audit({ event: 'registry-rollback-detected', line: this.config.keyArray })
		throw denied('registry-rollback-detected')
	}

	/**
	 * Queue event: Q_sign moved. Only timestamps and local counts; no chain read happens here. A sustained crossing above queueAbove
	 * is what starts growth in auto mode.
	 */
	noteQueue(): void {
		if (!this.running) return
		const now = this.now()
		if (this.deps.signQueue() > this.config.expansion.queueAbove) this.pressureSince ??= now
		else this.pressureSince = undefined
		this.requestKick()
	}

	/**
	 * Starts an event-driven pass unless one started within KICK_MIN_INTERVAL_MS. An event inside that window is coalesced: it starts nothing, and
	 * the first queue event after the window runs one pass over the state as it is then, so a burst costs at most one pass per window.
	 * Read entry points never call this. A read starts no pass and reads no chain state, so a pass that a coalesced event leaves waits for the
	 * next queue event (noteQueue). No timer is armed. A clock that ran backwards gives a negative difference, which is outside the window,
	 * so the event runs now.
	 */
	private requestKick(): void {
		const now = this.now()
		if (this.lastKickAt !== undefined) {
			const elapsed = now - this.lastKickAt
			if (elapsed >= 0 && elapsed < KICK_MIN_INTERVAL_MS) return
		}
		this.lastKickAt = now
		void this.kick()
	}

	/** Manual preview: the next step in the step preview shape, with its id. It may read the chain to decide the step, and it signs nothing. */
	async preview(): Promise<PreviewStep | NoneStep> {
		this.assertIdle()
		this.managing = true
		try {
			const next = await this.operatorStep()
			if (isWait(next)) return { state: next.kind, mode: this.config.expansion.mode, kind: 'none', reason: next.reason }
			// The amount shown here is the one the fund step must still match when it is approved.
			if (next.kind === 'fund') this.fundPreviews.set(clStepId(next), next.amountWei!)
			return this.describe(next)
		} finally {
			this.managing = false
		}
	}

	/**
	 * Manual step (admin socket). `approvedStepId` must equal the id of the step that is next now, or nothing runs. The id may be `0x`
	 * plus 64 hex, or 64 hex. A missing, malformed or different id refuses before any signature.
	 * - A signing head runs exactly once, as before. A fund head also needs the amount that preview showed: refused with `fund-not-previewed`
	 *   when there is no such preview (including after a restart), and with `fund-amount-changed` when the balance moved since it. Both refusals sign nothing.
	 * - A local head (reserve, enroll, ...) and the local steps behind it run in this call; they sign nothing. The next signing step then
	 *   needs its own approval, so this call executes no signing step. It reports `kind: none` and the local steps it ran, never a local step as executed.
	 */
	async step(approvedStepId: unknown): Promise<{ executed: PreviewStep | NoneStep; localSteps: LocalStepReport[] }> {
		const approved = normalizeStepId(approvedStepId)
		if (approved === undefined) throw new SignerError(ErrorCode.INVALID_PARAMS, 'approvedStepId must be 0x plus 64 hex, or 64 hex, from preview')
		if (!this.journalAvailable) throw new SignerError(ErrorCode.UPSTREAM, 'CL wallet-pool journal unavailable')
		if (!this.deps.canManage()) throw denied('CL wallet pool is not available for signing')
		this.assertIdle()
		this.managing = true
		try {
			const head = await this.operatorStep()
			if (isWait(head)) throw denied(`no step to execute (${head.reason}); nothing was signed`)
			if (clStepId(head) !== approved) throw denied('approved step id does not match the next step; nothing was signed')
			if (head.signs && head.kind === 'fund') this.checkFundPreview(approved, head)
			this.deps.audit({ event: 'cl.expand.approved', stepId: approved, kind: operatorKind(head.kind), stage: head.stage, address: head.address })
			if (head.signs) {
				await this.execute(head)
				return { executed: this.describe(head), localSteps: [] }
			}
			const localSteps: LocalStepReport[] = []
			let next: NextStep = head
			for (let pass = 0; pass < LOCAL_STEP_PASSES && !isWait(next) && !next.signs; pass++) {
				await this.execute(next)
				localSteps.push({ kind: operatorKind(next.kind), address: next.address, stepId: clStepId(next) })
				next = await this.operatorStep()
			}
			if (isWait(next)) return { executed: { state: next.kind, mode: this.config.expansion.mode, kind: 'none', reason: next.reason }, localSteps }
			return {
				executed: { state: 'wait', mode: this.config.expansion.mode, kind: 'none', reason: next.signs ? 'signing-step-next' : 'local-steps-pending' },
				localSteps,
			}
		} finally {
			this.managing = false
		}
	}

	/**
	 * Refuses a fund step unless `preview` recorded the same amount for this id. The record is consumed when it matches, so a replay of the
	 * same id finds no record and is refused. Runs before any signature.
	 */
	private checkFundPreview(approved: string, head: Action): void {
		const previewed = this.fundPreviews.get(approved)
		if (previewed === undefined) {
			throw denied('fund step was not previewed by this process; nothing was signed', { reason: 'fund-not-previewed' })
		}
		if (previewed !== head.amountWei) {
			throw denied('fund amount changed since preview; nothing was signed; preview again', { reason: 'fund-amount-changed' })
		}
		this.fundPreviews.delete(approved)
	}

	/** Enrollment stage per pool index for the operator status. No proofs or transaction data. */
	stages(): { index: number; address: string; stage: Stage; activatedAt?: number }[] {
		return [...this.enrollments.values()].map(({ index, address, stage, activatedAt }) => ({
			index, address, stage, ...(activatedAt === undefined ? {} : { activatedAt }),
		}))
	}

	/** Operator state for the status socket. Read from memory and the registry only; it starts no pass (see requestKick). */
	expansionStatus(): ClExpansionStatus {
		const now = this.now()
		const registry = this.registry()
		const pending = this.pendingRow()
		const atMax = registry.addresses.length >= this.config.maxWallets
		let state: ClExpansionState = 'idle'
		if (this.blockedReason !== undefined) state = 'blocked'
		else if (pending) state = 'in-progress'
		else if (atMax && this.wantsGrowth(now)) state = 'capped'
		else if (this.config.expansion.mode === 'manual' && this.wantsGrowth(now) && this.growthBlock(now) === undefined) state = 'wouldExpand'
		const last = this.lastActivatedAt()
		return {
			mode: this.config.expansion.mode,
			state,
			stage: pending?.stage ?? null,
			address: pending?.address ?? null,
			queue: this.deps.signQueue(),
			wallets: registry.addresses.length,
			max: this.config.maxWallets,
			nextEligibleAt: last === undefined ? null : last + this.config.expansion.cooldownMs,
			atMaxWallets: atMax,
		}
	}

	/**
	 * One event pass. Auto mode advances an in-flight enrollment and starts growth when the trigger holds. Manual mode signs nothing here.
	 * At most one wallet is in flight; a pass ends at the first wait, block or refusal.
	 */
	async kick(): Promise<void> {
		if (!this.running || this.managing || !this.journalAvailable || !this.deps.canManage()) return
		this.managing = true
		try {
			for (let pass = 0; pass < 32; pass++) {
				const pending = this.pendingRow()
				if (this.config.expansion.mode !== 'auto') return
				if (pending === undefined && !this.mayStartGrowth()) return
				const next = await this.nextStep(pending)
				if (isWait(next)) {
					this.noteWait(next)
					return
				}
				await this.execute(next)
			}
		} catch (e) {
			this.deps.audit({ event: 'cl.pool.paused', reason: errorMessage(e) })
		} finally {
			this.managing = false
		}
	}

	private assertIdle(): void {
		if (this.managing) throw new SignerError(ErrorCode.UPSTREAM, 'CL wallet pool is busy; retry')
	}

	/** Operator's next step: an in-flight enrollment first, then ensure roles for existing members, then growth. */
	private async operatorStep(): Promise<NextStep> {
		return this.selectStepInternal({})
	}

	/**
	 * Select the next pool step. When `replenish` is true, growth bypasses cooldown while usableCount &lt; minWallets
	 * and registry length &lt; maxWallets (cold-start). expansion.mode stays unchanged for operator UI.
	 */
	private async selectStepInternal(opts: { replenish?: boolean }): Promise<NextStep> {
		if (!this.journalAvailable) return { kind: 'blocked', reason: 'journal-unavailable' }
		const pending = this.pendingRow()
		if (pending !== undefined) return this.nextStep(pending)
		if (opts.replenish && this.factsPending()) return { kind: 'wait', reason: 'admin-read' }
		const ensure = await this.ensureStep()
		if (ensure !== undefined) return ensure
		if (opts.replenish) {
			if (this.usableCount() >= this.config.minWallets) return { kind: 'wait', reason: 'at-min-wallets' }
			if (this.factsPending()) return { kind: 'wait', reason: 'admin-read' }
			if (this.registry().addresses.length >= this.config.minWallets) {
				const minimum = BigInt(this.config.minGasBalanceWei)
				const facts = this.activeAddresses().map((address) => this.known.get(address.toLowerCase()))
				if (facts.some((known) => known?.redeemAdmin === false)) return { kind: 'blocked', reason: 'redeem-admin-missing' }
				if (facts.some((known) => known?.redeemAdmin === true && known.balance !== undefined && known.balance < minimum)) {
					return { kind: 'wait', reason: 'fund-pending' }
				}
				return { kind: 'blocked', reason: 'redeem-admin-missing' }
			}
			if (this.registry().addresses.length >= this.config.maxWallets) {
				return { kind: 'blocked', reason: 'at-max-wallets' }
			}
			// Bypass cooldown only; in-flight is already covered by pendingRow above.
			return this.nextStep(undefined)
		}
		const block = this.growthBlock(this.now())
		if (block !== undefined) return { kind: 'wait', reason: block }
		return this.nextStep(undefined)
	}

	/**
	 * One cold-start replenish advance under the managing mutex: select (replenish) then execute if Action.
	 * Returns wait/blocked without signing, or `{ kind: 'advanced' }` after a successful Action.
	 */
	async advanceReplenish(): Promise<ClReplenishAdvance> {
		this.assertIdle()
		if (!this.deps.canManage()) throw denied('CL wallet pool is not available for signing')
		this.managing = true
		try {
			const step = await this.selectStepInternal({ replenish: true })
			if (isWait(step)) return step
			await this.execute(step)
			return { kind: 'advanced' }
		} finally {
			this.managing = false
			this.requestKick()
		}
	}

	/** Existing members that lack the admin role: only addAdmin, through the same registered-target path. */
	private async ensureStep(): Promise<NextStep | undefined> {
		const registry = this.registry()
		const pm = getAddress(this.deps.pm())
		for (let index = 0; index < registry.addresses.length; index++) {
			const address = getAddress(registry.addresses[index]!)
			const row = this.enrollments.get(index)
			if (row !== undefined && row.stage !== 'active') continue
			if (address === pm || address === this.config.contract) continue
			// Soft-wait on a transient admin eth_call (fixture race / RPC glitch): do not block replenish.
			let isAdmin: boolean
			try {
				isAdmin = await this.adminRole(address, 'latest')
			} catch (error) {
				if (error instanceof SignerError && error.code === ErrorCode.UPSTREAM) {
					return { kind: 'wait', reason: 'admin-read' }
				}
				throw error
			}
			if (isAdmin) continue
			const key = this.adminKey(address)
			const record = this.deps.getGrant(PM_GRANT_CLIENT, key)
			if (record?.status === 'reverted') return { kind: 'blocked', reason: 'admin-grant-reverted' }
			if (record !== undefined) return { kind: 'wait', reason: 'admin-grant-pending' }
			const child = registry.children?.[index]
			return {
				kind: 'admin', stage: 'active', address, key, calldata: PM_ADD_ADMIN.encodeFunctionData('addAdmin', [address]), signs: true,
				ensure: true, account: registry.account, index,
				enrollment: { account: registry.account, index, ...(child === undefined ? {} : { child }), address, pm, stage: 'active' },
			}
		}
		return undefined
	}

	/** The next step for an enrollment row, or for a new growth wallet (row undefined). Reads the chain only to decide the step. */
	private async nextStep(row: Enrollment | undefined): Promise<NextStep> {
		const registry = this.registry()
		const pm = getAddress(this.deps.pm())
		if (row === undefined) {
			const index = registry.addresses.length
			// Do not pre-derive by array position: the shared registry highWater may skip and differs from addresses.length.
			const required = CL_CLUSTER_GAS_TOPUP_WEI + 3n * GRANT_GAS_CAP * BigInt(this.config.maxGrantGasPriceWei)
			if (await this.balance(pm) < required) return { kind: 'wait', reason: 'pm-short' }
			return {
				kind: 'reserve', stage: 'planned', address: '0x0000000000000000000000000000000000000000',
				key: `cl:${registry.account}:${index}`, calldata: null, signs: false,
				index, account: registry.account,
			}
		}
		if (registry.account !== row.account || registry.addresses.length < row.index ||
			(registry.addresses.length > row.index && registry.addresses[row.index] !== row.address) ||
			getAddress(this.deps.derive(row.account, row.child ?? row.index)) !== row.address || pm !== row.pm) {
			throw denied('CL pool staged wallet no longer matches the signer registry')
		}
		if (row.requestId === undefined) {
			return { kind: 'reserve', stage: 'planned', address: row.address, key: 'legacy', calldata: null, signs: false, row, index: row.index, account: row.account, legacy: true }
		}
		await this.checkChain()
		const anchor = await this.finalized()
		const key = this.grantKey(row.address)
		const data = VDR.encodeFunctionData('addRedeemAdmin', [row.address])
		const record = this.deps.getGrant(GRANT_CLIENT, key)
		if (record && (getAddress(record.from) !== row.pm || getAddress(record.to) !== this.config.contract ||
			record.chainId !== CL_POOL_CHAIN_ID || record.array !== 'PM' || record.method !== GRANT_METHOD ||
			record.data.toLowerCase() !== data.toLowerCase() || record.value !== '0' || !HASH.test(record.hash))) {
			throw denied('CL pool grant journal identity mismatch')
		}
		if (row.proof === undefined) {
			// A grant that is on chain and finalized is the proof. Anything else waits or is refused; nothing is signed here.
			let proof: GrantProof | undefined
			if (record && await this.role(row.address, anchor) && await this.finalizedEvent(record.hash, row.pm, row.address, anchor, 'RedeemAdminAdded')) {
				proof = { block: anchor, transactionHash: record.hash }
			}
			if (proof) return this.action('authorize-redeem', 'authorized', row, key, null, false, { proof })
			if (record?.status === 'reverted') return { kind: 'blocked', reason: 'redeem-grant-reverted' }
			if (record) return { kind: 'wait', reason: 'redeem-grant-pending' }
			// A just-mined role may not yet be finalized. Wait for it, without submitting another grant.
			if (await this.role(row.address, 'latest')) return { kind: 'wait', reason: 'redeem-role-not-final' }
			if (!(await this.role(row.pm, anchor)) || !(await this.role(row.pm, 'latest'))) throw denied('CL signer PM lacks redeemAdmin')
			const gasLimit = await this.deps.provider().estimateGas({ from: row.pm, to: this.config.contract, data, value: 0n })
			if (gasLimit <= 0n || gasLimit > GRANT_GAS_CAP) throw denied('CL pool grant gas estimate outside allowed range')
			return this.action('redeem', 'armed', row, key, data, true, { data, gasLimit })
		}
		// Array registration precedes addAdmin: the registered-target check needs the derived key in the keyring, which only a registry load gives
		// It signs nothing and does not change the stage; a crash after it is resumed by the length check.
		if (registry.addresses.length === row.index) {
			return this.action('enroll', row.stage, row, `cl-enroll:${registry.account}:${row.index}`, null, false)
		}
		const adminKey = this.adminKey(row.address)
		if (row.adminProof === undefined) {
			const adminRecord = this.deps.getGrant(PM_GRANT_CLIENT, adminKey)
			const hash = row.adminTx ?? adminRecord?.hash
			if (hash !== undefined && await this.adminRole(row.address, anchor) && await this.finalizedEvent(hash, row.pm, row.address, anchor, 'AdminAdded')) {
				return this.action('authorize-admin', 'admin-authorized', row, adminKey, null, false, { adminProof: { block: anchor, transactionHash: hash } })
			}
			if (adminRecord?.status === 'reverted') return { kind: 'blocked', reason: 'admin-grant-reverted' }
			if (adminRecord !== undefined || row.adminTx !== undefined) return { kind: 'wait', reason: 'admin-grant-pending' }
			if (await this.adminRole(row.address, 'latest')) return { kind: 'wait', reason: 'admin-role-not-final' }
			return {
				...this.action('admin', 'admin-armed', row, adminKey, PM_ADD_ADMIN.encodeFunctionData('addAdmin', [row.address]), true),
				enrollment: this.enrollmentFact(row),
			}
		}
		const balance = await this.balance(row.address)
		// Funded means at least the cluster threshold, the one rule the gas keeper also uses. A wallet below it is topped up by the gas keeper with the fixed top-up amount.
		const lower = row.address.toLowerCase()
		if (clusterTopUpNeeded(balance)) {
			if (this.fundSettled.has(lower)) return { kind: 'blocked', reason: 'gas-below-target' }
			if (this.fundPending.has(lower)) return { kind: 'wait', reason: 'fund-pending' }
			// The same function the gas keeper uses for its transfer, so the approved amount is the transferred amount (no configured value).
			const amount = clusterTopUpAmountWei(this.deps.fundOpenAmountWei?.(row.address))
			return this.action('fund', 'funded', row, `gas-topup:${lower}`, null, true, { amountWei: amount.toString() })
		}
		if (row.stage !== 'funded') return this.action('funded', 'funded', row, 'funded', null, false)
		const [latestRedeem, latestPm, latestAdmin, anchoredAdmin] = await Promise.all([
			this.role(row.address, 'latest'), this.role(row.pm, 'latest'), this.adminRole(row.address, 'latest'), this.adminRole(row.address, anchor),
		])
		if (!latestRedeem || !latestPm || !latestAdmin || !anchoredAdmin || clusterTopUpNeeded(balance)) return { kind: 'wait', reason: 'readback' }
		return this.action('activate', 'active', row, 'activate', null, false)
	}

	private action(kind: Action['kind'], stage: Stage, row: Enrollment | undefined, key: string, calldata: string | null, signs: boolean, extra: Partial<Action> = {}): Action {
		return {
			kind, stage, address: (row?.address ?? '0x'), key, calldata, signs, row, ...extra,
			...(row !== undefined ? {} : {}),
		} as Action
	}

	private enrollmentFact(row: Enrollment): DerivedEnrollmentFact {
		return { account: row.account, index: row.index, child: row.child, address: row.address, pm: row.pm, stage: row.stage }
	}

	/**
	 * The enrollment fact of a registry member of this pool: the same fact the pool's own grant step passes to the grant path. It is the
	 * enrollment row when one exists, otherwise the registry coordinate of an existing member. Undefined when the address is not a registry member. Reads nothing.
	 */
	registeredFact(address: string): DerivedEnrollmentFact | undefined {
		const registry = this.registry()
		const lower = address.toLowerCase()
		const index = registry.addresses.findIndex((member) => member.toLowerCase() === lower)
		if (index < 0) return undefined
		const row = this.enrollments.get(index)
		if (row !== undefined) return this.enrollmentFact(row)
		const child = registry.children?.[index]
		return {
			account: registry.account, index, ...(child === undefined ? {} : { child }),
			address: getAddress(registry.addresses[index]!), pm: getAddress(this.deps.pm()), stage: 'active',
		}
	}

	/** The step preview of one step. The id is the one the operator approves; target, calldata and caps are the ones the step signs. */
	private describe(step: Action): PreviewStep {
		const grant = step.kind === 'redeem' || step.kind === 'admin'
		return {
			state: 'step',
			mode: this.config.expansion.mode,
			kind: operatorKind(step.kind),
			stage: step.stage,
			address: step.address,
			to: grant ? this.config.contract : step.kind === 'fund' ? step.address : null,
			calldata: step.calldata,
			key: step.key,
			gasCap: grant ? GRANT_GAS_CAP.toString() : null,
			maxGasPriceWei: grant ? this.config.maxGrantGasPriceWei : null,
			stepId: clStepId(step),
			...(step.kind === 'fund' ? { amountWei: step.amountWei } : {}),
		}
	}

	private noteWait(next: Wait): void {
		if (next.kind !== 'blocked') return
		this.blockedReason = next.reason
		this.deps.audit({ event: 'cl.expand.blocked', reason: next.reason })
		this.deps.alert?.('critical', `cl-expand-blocked:${next.reason}`, `CL wallet expansion blocked: ${next.reason}`)
	}

	/** Runs one step. Every signing step is preceded by its checks; local steps only record a fact that was just read. */
	private async execute(step: Action): Promise<void> {
		this.blockedReason = undefined
		switch (step.kind) {
			case 'reserve': {
				await this.deps.checkEnrollment?.()
				const registry = this.registry()
				if (step.legacy) {
					const row = step.row!
					const allocation = await this.deps.reserve(row.account, row.index, row.address)
					if (allocation.child !== row.index || allocation.address !== row.address) {
						throw denied('legacy CL wallet occupation disagrees with its original coordinate')
					}
					const next = { ...row, ...allocation }
					this.store(next)
					this.deps.confirm(next)
					return
				}
				const allocation = await this.deps.reserve(registry.account, step.index!)
				const address = getAddress(allocation.address)
				const pm = getAddress(this.deps.pm())
				if ([pm, this.config.contract, ...registry.addresses].includes(address) || BigInt(address) === 0n) {
					throw denied('invalid derived CL signing wallet')
				}
				const row: Enrollment = { account: registry.account, index: step.index!, ...allocation, address, pm, stage: 'planned' }
				this.store(row)
				this.deps.confirm(row)
				return
			}
			case 'authorize-redeem':
				this.store({ ...step.row!, stage: 'authorized', proof: step.proof })
				// The finalized RedeemAdminAdded event is the grant confirmation.
				this.noteFacts(step.row!.address, { redeemAdmin: true })
				return
			case 'enroll': {
				// Local step: the wallet enters the pool array (allocation active, keyring reloaded). The stage does not change; `activate` is the
				// admission to the cluster. The walletAllocator call is idempotent for an already-active allocation.
				const row = step.row!
				await this.deps.checkEnrollment?.()
				if (this.registry().addresses.length !== row.index) throw denied('CL pool enrollment is out of order with the registry')
				await this.deps.activate(row)
				this.deps.audit({ event: 'cl.expand.step', kind: 'enroll', address: row.address, stage: row.stage })
				return
			}
			case 'redeem': {
				const row = step.row!
				await this.deps.checkEnrollment?.()
				this.deps.confirm(row)
				if (row.stage !== 'armed') this.store({ ...row, stage: 'armed' })
				// TxManager persists signed bytes before broadcast and owns the PM nonce. On restart a trusted journal shows whether the grant was written.
				await this.deps.sendGrant({
					client: GRANT_CLIENT, array: 'PM', chainId: CL_POOL_CHAIN_ID, to: this.config.contract,
					clPoolGrantCandidate: row.address,
					candidates: [row.pm], from: row.pm, data: step.data!, value: 0n, gasLimit: step.gasLimit!, maxGas: GRANT_GAS_CAP,
					idempotencyKey: step.key, maxInflightPerKey: 1, method: GRANT_METHOD,
					maxGasPriceWei: BigInt(this.config.maxGrantGasPriceWei), skipPostSignCheck: true,
				})
				this.deps.audit({ event: 'cl.expand.step', kind: 'redeem', address: step.address, stage: 'armed' })
				return
			}
			case 'authorize-admin':
				this.store({ ...step.row!, stage: 'admin-authorized', adminProof: step.adminProof })
				// The finalized AdminAdded event is the grant confirmation.
				this.noteFacts(step.row!.address, { admin: true })
				return
			case 'admin': {
				await this.deps.checkEnrollment?.()
				const result = await this.deps.grantAdmin(step.address, step.enrollment!)
				this.deps.audit({ event: 'cl.expand.step', kind: 'admin', address: step.address, stage: step.stage, hash: result.hash })
				if (step.ensure) return
				const row = step.row!
				if (result.hash !== null) this.store({ ...row, stage: 'admin-armed', adminTx: result.hash })
				return
			}
			case 'fund': {
				await this.deps.checkEnrollment?.()
				const lower = step.address.toLowerCase()
				this.fundPending.add(lower)
				this.deps.audit({ event: 'cl.expand.step', kind: 'fund', address: step.address, stage: step.stage, amountWei: step.amountWei })
				void this.deps.fund(step.address).then(() => {
					this.fundPending.delete(lower)
					this.fundSettled.add(lower)
					void this.kick()
				}, (error: unknown) => {
					this.fundPending.delete(lower)
					this.deps.audit({ event: 'cl.expand.blocked', reason: 'fund-failed', detail: errorMessage(error) })
				})
				return
			}
			case 'funded':
				this.store({ ...step.row!, stage: 'funded' })
				return
			case 'activate': {
				const row = step.row!
				await this.deps.checkEnrollment?.()
				// The array entry came first (the `enroll` step). Admission to the cluster follows the readback, and only now.
				if (this.registry().addresses[row.index]?.toLowerCase() !== row.address.toLowerCase()) {
					throw denied('CL pool activation precedes its array entry')
				}
				// The Gas balance is read before anything is stored. A failed read stores nothing: the row stays `funded`, and the next pass retries.
				const balance = await this.balance(row.address)
				const activatedAt = row.activatedAt ?? this.now()
				this.store({ ...row, stage: 'active', activatedAt })
				this.noteFacts(row.address, { admin: true, redeemAdmin: true, balance })
				this.deps.onActive(row.address)
				this.deps.audit({ event: 'cl.expand.done', address: row.address, index: row.index })
				this.deps.alert?.('info', `cl-expand-done:${row.index}`, `CL wallet ${row.address} is active`)
				return
			}
		}
	}

	/** Start of a growth wallet, when growth is allowed: the cap, the single in-flight wallet and the cooldown. */
	private mayStartGrowth(): boolean {
		const now = this.now()
		return this.wantsGrowth(now) && this.growthBlock(now) === undefined
	}

	/** The trigger: registry below minWallets, or Q_sign sustained above queueAbove for sustainMs. */
	private wantsGrowth(now: number): boolean {
		const below = this.registry().addresses.length < this.config.minWallets
		const sustained = this.pressureSince !== undefined && now - this.pressureSince >= this.config.expansion.sustainMs &&
			this.deps.signQueue() > this.config.expansion.queueAbove
		return below || sustained
	}

	private growthBlock(now: number): string | undefined {
		if (this.registry().addresses.length >= this.config.maxWallets) return 'at-max-wallets'
		if (this.pendingRow() !== undefined) return 'in-flight'
		const last = this.lastActivatedAt()
		if (last !== undefined && now - last < this.config.expansion.cooldownMs) return 'cooldown'
		return undefined
	}

	private pendingRow(): Enrollment | undefined {
		const registry = this.registry()
		return [...this.enrollments.values()].find((row) => row.stage !== 'active' || registry.addresses.length <= row.index)
	}

	private lastActivatedAt(): number | undefined {
		let last: number | undefined
		for (const row of this.enrollments.values()) {
			if (row.stage === 'active' && row.activatedAt !== undefined) last = Math.max(last ?? 0, row.activatedAt)
		}
		return last
	}

	private registry(): { account: number; addresses: string[]; children?: number[] } {
		const registry = this.deps.registry()
		if (registry.addresses.length > this.config.maxWallets) {
			throw denied('CL signer registry exceeds the configured pool size')
		}
		return registry
	}

	private grantKey(address: string): string {
		return `cl-redeem-admin:${CL_POOL_CHAIN_ID}:${this.config.contract.toLowerCase()}:${address.toLowerCase()}`
	}

	private adminKey(address: string): string {
		return `pm-grant:${CL_POOL_CHAIN_ID}:${address.toLowerCase()}`
	}

	private async checkChain(): Promise<void> {
		const raw: unknown = await this.deps.provider().send('eth_chainId', [])
		if (typeof raw !== 'string' || !QUANTITY.test(raw) || BigInt(raw) !== BigInt(CL_POOL_CHAIN_ID)) {
			throw new SignerError(ErrorCode.UPSTREAM, 'CL pool RPC chain identity mismatch')
		}
	}

	private async finalized(): Promise<Anchor> {
		const raw: unknown = await this.deps.provider().send('eth_getBlockByNumber', ['finalized', false])
		if (!isAnchor(raw)) throw new SignerError(ErrorCode.UPSTREAM, 'CL pool has no usable finalized block')
		return { number: raw.number, hash: raw.hash }
	}

	/** True when the receipt is canonical, finalized under `anchor`, and carries the exact event for `target`. Refuses a mismatched receipt. */
	private async finalizedEvent(hash: string, pm: string, target: string, anchor: Anchor, event: 'RedeemAdminAdded' | 'AdminAdded'): Promise<boolean> {
		const receipt = await this.deps.provider().getTransactionReceipt(hash)
		if (!receipt) return false
		if (receipt.hash.toLowerCase() !== hash.toLowerCase() || !receipt.to ||
			getAddress(receipt.to) !== this.config.contract || getAddress(receipt.from) !== pm ||
			!Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0 || !HASH.test(receipt.blockHash)) {
			throw new SignerError(ErrorCode.UPSTREAM, 'CL pool grant receipt mismatch')
		}
		if (BigInt(receipt.blockNumber) > BigInt(anchor.number)) return false
		const canonical: unknown = await this.deps.provider().send('eth_getBlockByNumber', [`0x${receipt.blockNumber.toString(16)}`, false])
		if (!isAnchor(canonical) || BigInt(canonical.number) !== BigInt(receipt.blockNumber) ||
			canonical.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) {
			throw new SignerError(ErrorCode.UPSTREAM, 'CL pool grant receipt block is not canonical')
		}
		if (receipt.status !== 1) return false
		const expected = VDR.encodeEventLog(VDR.getEvent(event)!, [target])
		if (!receipt.logs.some((log) => getAddress(log.address) === this.config.contract && log.data === expected.data &&
			log.topics.length === expected.topics.length && log.topics.every((topic, index) => topic.toLowerCase() === expected.topics[index]))) {
			throw new SignerError(ErrorCode.UPSTREAM, `CL pool grant receipt omits the exact ${event} event`)
		}
		return true
	}

	private async role(address: string, at: Anchor | 'latest'): Promise<boolean> {
		const raw: unknown = await this.deps.provider().send('eth_call', [
			{ to: this.config.contract, data: VDR.encodeFunctionData('redeemAdmins', [address]) },
			at === 'latest' ? at : { blockHash: at.hash, requireCanonical: true },
		])
		if (typeof raw !== 'string' || !/^0x0{63}[01]$/i.test(raw)) {
			throw new SignerError(ErrorCode.UPSTREAM, 'CL pool redeemAdmin read is not a canonical boolean')
		}
		return raw.endsWith('1')
	}

	/** Admin (withdrawNativeBatch) role, read with the same canonical-boolean rule as `role`. */
	private async adminRole(address: string, at: Anchor | 'latest'): Promise<boolean> {
		const raw: unknown = await this.deps.provider().send('eth_call', [
			{ to: this.config.contract, data: VDR.encodeFunctionData('admins', [address]) },
			at === 'latest' ? at : { blockHash: at.hash, requireCanonical: true },
		])
		if (typeof raw !== 'string' || !/^0x0{63}[01]$/i.test(raw)) {
			throw new SignerError(ErrorCode.UPSTREAM, 'CL pool admin read is not a canonical boolean')
		}
		return raw.endsWith('1')
	}

	private async balance(address: string): Promise<bigint> {
		const raw: unknown = await this.deps.provider().send('eth_getBalance', [address, 'latest'])
		if (typeof raw !== 'string' || !QUANTITY.test(raw)) {
			throw new SignerError(ErrorCode.UPSTREAM, 'CL pool Gas balance is unavailable')
		}
		return BigInt(raw)
	}

	private store(row: Enrollment): void {
		appendDurableJournalLine(this.journalPath, `${JSON.stringify({ route: this.route, row })}\n`)
		this.enrollments.set(row.index, row)
		this.deps.audit({ event: `cl.pool.${row.stage}`, index: row.index, address: row.address, transactionHash: row.proof?.transactionHash })
	}

	private load(): void {
		if (!existsSync(this.journalPath)) return
		const text = readFileSync(this.journalPath, 'utf8')
		if (!text.endsWith('\n')) throw new Error('CL wallet-pool journal has an incomplete tail')
		for (const line of text.trimEnd().split('\n')) {
			const event = JSON.parse(line) as { route?: string; row?: Enrollment }
			if (event.route !== this.route || !event.row) throw new Error('CL wallet-pool journal route mismatch')
			const row = event.row
			assertUsableEnrollment(row)
			const prior = this.enrollments.get(row.index)
			if ((!prior && row.stage !== 'planned') || (prior && (row.address !== prior.address || row.pm !== prior.pm ||
				row.account !== prior.account || (prior.requestId !== undefined &&
					(row.requestId !== prior.requestId || row.child !== prior.child)) || STAGES.indexOf(row.stage) < STAGES.indexOf(prior.stage)))) {
				throw new Error('CL wallet-pool journal enrollment mismatch')
			}
			this.enrollments.set(row.index, row)
		}
	}

	private now(): number {
		return this.deps.now?.() ?? Date.now()
	}
}
