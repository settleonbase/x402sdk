import { existsSync, readFileSync } from 'node:fs'
import { Interface, JsonRpcProvider, Network, Transaction, getAddress, getCreateAddress, keccak256, toQuantity, toUtf8Bytes, type TransactionReceipt, type TransactionRequest } from 'ethers'
import { randomBytes } from 'node:crypto'
import { canonicalHash } from './canonical'
import { CL_SCOPE, scopeOf, type ClScopeStop, type ScopeCoverage, type ScopeWork } from './clScopeStop'
import type { Alerter } from './alerts'
import type { AuditLog } from './audit'
import { bigintReplacer } from './audit'
import type { ChainConfig } from './config'
import { ErrorCode, SignerError } from './errors'
import type { Keyring } from './keyring'
import { errorMessage } from './redact'
import { appendDurableJournalLine } from './txJournal'
import type { ClaimStopObservationLease } from './claimStopObservation'
import { clReceiptMatches, clReceiptPaymentKeys, clReceiptSkippedKeys, isClSettlement, isClWithdrawBatchCall, isGuardedClSettlement, isLegacyLabSettlement, isUnifiedClTarget, type ClAdmission, type ClReservation } from './clAdmission'
import { isFixedClPoolGrant } from './clSignerPool'

import {
	claimRewardLibOperation, makeRewardLibTransaction, persistRewardLibRaw, PM_REWARD_LIB_CHAIN, PM_REWARD_LIB_FROM,
	PM_REWARD_LIB_OPERATION, PM_VDR_IMPLEMENTATION_OPERATION, requireRewardLibClaim, rewardLibStorageMayContain, sameRewardLibArchive,
	verifiedRewardLibRaw, type FixedPmOperation, type RewardLibApproval,
} from './pmRewardLibCreate'
import {
	FINALIZED_VDR_IMPLEMENTATION, FINALIZED_VDR_UPGRADE, PM_VDR_UPGRADE_OPERATION, requireLiveVdrUpgrade, VDR_NEXT_IMPLEMENTATION,
	VDR_PROXY, VDR_UPGRADE_CALLDATA,
} from './pmVdrUpgrade'
import { matchesRuntime } from './runtimeCode'

type RewardLibJournalState = {
	phase: 'signing' | 'signed'
	unsignedHash: string
	expectedCreate: string
	ticketId: string
	stopGeneration: string
	operator: string
	instance: string
	evidenceSha256: string
	approvedAt: number
	expiresAt: number
}

type FixedCreateStorage = {
	archive: string
	claim: string
	reservationUncertain: boolean
	archiveUncertain: boolean
}

type PmTerminal = { nonce: number; hash: string; address: string; blockNumber: number; blockHash: string }
type PmCreationTerminal = PmTerminal & { codeBytes: number; codeSha256: string }
type PoolTerminals = { rewardLib: PmCreationTerminal; implementation: PmCreationTerminal; upgrade: PmTerminal }
const FINALIZED_REWARD_LIB: PmCreationTerminal = {
	nonce: 10,
	hash: '0x391d3592aa36221349010913d8281fda6487d27c76a3a0e39d3f703fe8b92fb7',
	address: '0x618Bc02d5232e85fAfce64596d414Ccf3CB39f62',
	blockNumber: 2422442,
	blockHash: '0x83248d7287ddb8954f5dd6e8c9d6af1f60136ab5d4dca0b08e92a643a26813aa',
	codeBytes: 3158,
	codeSha256: 'f4699c1ce109b3f08235d59c7b3d540ed7202ab3ef863f7d308459369208ff63',
}
const upgradedEvent = new Interface(['event Upgraded(address indexed implementation)'])

type RewardLibResult = {
	operation: string
	stage: 'unattempted' | 'unknown' | 'signed'
	nonce?: number
	expectedCreate?: string
	expectedImplementation?: string
	hash?: string
}

export type SendRequest = {
	client: string
	/** Internal-only: the next derived wallet validated by ClSignerPool. */
	clPoolGrantCandidate?: string
	clReservation?: ClReservation
	clGasLimits?: ReadonlyMap<string, bigint>
	/** Optional reporter ticket correlation; observation never grants signing permission. */
	ticketRef?: string
	array: string
	chainId: number
	/** Keys the service may pick from (the array's active addresses). */
	candidates: string[]
	/** Pin one key (must be a candidate). */
	from?: string
	to: string
	data: string
	value: bigint
	gasLimit?: bigint
	/** Policy gas ceiling, applied after estimation too. */
	maxGas?: bigint
	idempotencyKey?: string
	maxGasPriceWei?: bigint
	maxInflightPerKey: number
	dailyBudgetWei?: bigint
	method?: string
	args?: string[]
	/** Skip eth_call simulation (plain value transfers from the gas keeper). */
	skipSimulation?: boolean
	/** Internal-only: CL signing simulations intentionally omit the policy gas cap. Never serialized or included in request identity. */
	uncappedSimulation?: boolean
	/** Internal-only: multi-row CL withdrawal comparison metadata. */
	clWithdrawBatchCount?: number
	clRequestFingerprint?: string
	/** Internal-only: do not run the post-sign wallet check for the check's own PM transfer. */
	skipPostSignCheck?: boolean
	/** Internal-only preflight assertion used by fixed, reviewed PM send flows. */
	expectedNonce?: number
	/** Internal-only, canonical-header-derived EIP-1559 fees for the fixed Lab initial-Gas route. */
	fixedEip1559Fees?: { baseFeePerGas: bigint; maxPriorityFeePerGas: bigint; maxFeePerGas: bigint }
}

export type VerifiedClWithdrawGasRefusal = Readonly<{
	client: string
	paymentKey: string
	requestFingerprint: string
	rowCount: number
}>
type ClWithdrawRefusalRegistration = { evidence: VerifiedClWithdrawGasRefusal; request: SendRequest; attempt: object }
const clWithdrawGasRefusals = new WeakMap<SignerError, ClWithdrawRefusalRegistration>()

export function verifiedClWithdrawGasRefusal(error: unknown): VerifiedClWithdrawGasRefusal | undefined {
	if (!(error instanceof SignerError)) return undefined
	const registration = clWithdrawGasRefusals.get(error)
	if (!registration || !registration.attempt || typeof registration.attempt !== 'object') return undefined
	const { evidence, request } = registration
	const data = error.data && typeof error.data === 'object' ? error.data as { reason?: unknown; paymentKey?: unknown; requestFingerprint?: unknown } : undefined
	if (error.code !== ErrorCode.POLICY_DENIED || data?.reason !== 'gas_limit_exceeded' ||
		request.client !== evidence.client || request.idempotencyKey !== evidence.paymentKey ||
		request.clRequestFingerprint !== evidence.requestFingerprint || request.clWithdrawBatchCount !== evidence.rowCount ||
		data.paymentKey !== evidence.paymentKey || data.requestFingerprint !== evidence.requestFingerprint ||
		!Number.isSafeInteger(evidence.rowCount) || evidence.rowCount <= 1) return undefined
	return evidence
}

export type TxStatus = 'sent' | 'mined' | 'reverted' | 'stuck' | 'rejected' | 'cancelled'
/** Statuses that end a transaction's life in the journal: the listeners of onTerminal hear every save into one of them. */
const TERMINAL_TX_STATUSES: ReadonlySet<TxStatus> = new Set<TxStatus>(['mined', 'reverted', 'rejected', 'cancelled'])

type CancelRecord = {
	hash: string
	raw: string
	createdAt: string
	lastSentAt: number
	gasLimit: string
	type: number
	gasPrice?: string
	maxFeePerGas?: string
	maxPriorityFeePerGas?: string
	budgetWei?: string
	feeWei?: string
}

export type TxRecord = {
	id: string
	clReservation?: ClReservation
	idempotencyKey?: string
	client: string
	array: string
	chainId: number
	from: string
	to: string
	data: string
	value: string
	nonce: number
	gasLimit: string
	type: number
	gasPrice?: string
	maxFeePerGas?: string
	maxPriorityFeePerGas?: string
	hash: string
	hashes: string[]
	/**
	 * keccak256 of the canonical send request. Absent on journals written before
	 * the request was bound to the idempotency key; those rows match the fields
	 * they stored and ignore a later gasLimit.
	 */
	requestHash?: string
	/** Latest signed tx (public data) so it can be rebroadcast after a restart. */
	raw: string
	/**
	 * Dedicated fixed PM CREATE reservation. Keep the historical marker on both
	 * operations so returning to 6266 still excludes these records from TxManager sends.
	 */
	rewardLib?: RewardLibJournalState
	status: TxStatus
	/** A zero-value, same-nonce CL replacement; deliberately excluded from hashes. */
	cancel?: CancelRecord
	resends: number
	createdAt: string
	updatedAt: string
	lastSentAt: number
	blockNumber?: number
	gasUsed?: string
	feeWei?: string
	/**
	 * Wei reserved against the UTC day of updatedAt.
	 * Absent on journals written before reservation; those pending rows are
	 * rebuilt from gasLimit and the stored gas price, or they block the key.
	 */
	budgetWei?: string
	/** Policy max fee copied so a restarted resend still obeys maxGasPriceGwei. */
	feeCapWei?: string
	dailyBudgetWei?: string
	method?: string
	/** Internal-only durable marker preventing a GasKeeper transfer from recursively triggering itself. */
	skipPostSignCheck?: boolean
}

export type SendResult = Pick<TxRecord, 'hash' | 'from' | 'nonce' | 'chainId' | 'status' | 'idempotencyKey' | 'raw'> & {
	duplicate?: boolean
}

type AddrState = { next: number | null; floor: number; inflight: Set<string>; lock: Promise<unknown> }
type ChainCtx = { chainId: number; provider: JsonRpcProvider; cfg: Required<Omit<ChainConfig, 'rpcUrls'>> }
type ClTicket = { client: string; trackingId: string; ticketRef: string; paymentKey: string; requestFingerprint: string; legacyHistory: boolean; attempts: Map<number, 'open' | 'no_signature' | 'signing' | 'signed'> }
type ClTicketEvent = {
	type: 'cl_ticket_observed' | 'cl_ticket_attempt_begin' | 'cl_ticket_attempt_no_signature' | 'cl_ticket_attempt_signing' | 'cl_ticket_attempt_signed'
	client: string
	trackingId?: string
	legacyHistory?: boolean
	ticketRef: string
	paymentKey: string
	requestFingerprint: string
	attempt?: number
}
function clTxScope(route: Pick<TxRecord, 'client' | 'array' | 'chainId' | 'to' | 'method' | 'data'>) {
	// cl-withdraw-v1 batches are inside the CL STOP scope whatever client or array carried them.
	if (isClWithdrawBatchCall(route.chainId, route.to, route.data)) return CL_SCOPE
	return route.client === 'cl-pool-redeem-admin' && route.array === 'PM' && route.chainId === CL_SCOPE.chainId &&
		route.method === 'clPool.addRedeemAdmin' && route.to.toLowerCase() === '0xc71e246dd78b37c2fabc905d340932f28f503433'
		? CL_SCOPE : route
}

type ClAttempt = { signingStarted: boolean; beginSigning(): void; finish(status: 'signed' | 'no_signature'): void }

/** The opted-in, policy-checked Claim request carries enough identity to observe a fresh base ticket. */
export function claimFirstObservationTicket(req: Pick<SendRequest, 'array' | 'chainId' | 'to' | 'data' | 'value' | 'gasLimit' | 'from' | 'idempotencyKey'>): string | undefined {
	if (req.chainId !== 224422 || req.value !== 0n || req.from !== undefined || req.gasLimit === undefined ||
		req.data.slice(0, 10).toLowerCase() !== '0x21c7587a' || req.idempotencyKey !== `vdr-settle:${keccak256(req.data)}`) return undefined
	const reporterIdentity = [String(req.chainId), req.to.toLowerCase(), req.data.toLowerCase(), req.value.toString(), req.gasLimit.toString(), req.array].join('|')
	return `claim:intent:${keccak256(toUtf8Bytes(reporterIdentity)).slice(2, 18)}`
}

const BUMP_NUM = 1125n
const BUMP_DEN = 1000n

function withdrawalRevertData(error: unknown): 'absent' | 'empty' | 'nonempty' | 'invalid' {
	if (!error || typeof error !== 'object') return 'invalid'
	const outer = error as { info?: unknown; error?: unknown; data?: unknown }
	const infoError = outer.info && typeof outer.info === 'object' ? (outer.info as { error?: unknown }).error : undefined
	const candidates = [infoError, outer.error, outer]
	let sawEmpty = false
	for (const candidate of candidates) {
		if (!candidate || typeof candidate !== 'object') continue
		const data = (candidate as { data?: unknown }).data
		if (data === undefined) continue
		if (data === '0x') { sawEmpty = true; continue }
		if (typeof data !== 'string' || !/^0x(?:[0-9a-fA-F]{2})+$/.test(data)) return 'invalid'
		return 'nonempty'
	}
	return sawEmpty ? 'empty' : 'absent'
}

function withdrawalHasStructuredExecutionFailure(error: unknown): boolean {
	if (!error || typeof error !== 'object') return false
	const outer = error as { info?: unknown; error?: unknown }
	const infoError = outer.info && typeof outer.info === 'object' ? (outer.info as { error?: unknown }).error : undefined
	const nested = [infoError, outer.error].filter((candidate): candidate is object => candidate !== null && typeof candidate === 'object')
	// An ethers CALL_EXCEPTION wrapper cannot overrule a concrete RPC/internal error carried inside it.
	if (nested.some((candidate) => {
		const code = (candidate as { code?: unknown }).code
		return code !== undefined && code !== 'CALL_EXCEPTION'
	})) return false
	return [infoError, outer.error, error].some((candidate) => candidate !== null && typeof candidate === 'object' &&
		(candidate as { code?: unknown }).code === 'CALL_EXCEPTION')
}

function validRpcQuantity(value: unknown): value is string {
	return typeof value === 'string' && /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value)
}

function validEthCallResult(result: unknown): result is string {
	return typeof result === 'string' && /^0x(?:[0-9a-fA-F]{2})*$/.test(result)
}

function rpcFailureDetails(error: unknown): Record<string, unknown> {
	if (!error || typeof error !== 'object') return {}
	const outer = error as { info?: unknown; error?: unknown; code?: unknown; data?: unknown }
	const candidates = [outer.info && typeof outer.info === 'object' ? (outer.info as { error?: unknown }).error : undefined, outer.error, error]
	for (const candidate of candidates) {
		if (!candidate || typeof candidate !== 'object') continue
		const detail = candidate as { code?: unknown; data?: unknown }
		const code = detail.code
		const data = detail.data
		if ((typeof code === 'string' || typeof code === 'number') && typeof data === 'string' && /^0x(?:[0-9a-fA-F]{2})*$/.test(data)) {
			return { rpcCode: code, revertData: data }
		}
	}
	return {}
}

export class TxManager {
	private chains = new Map<number, ChainCtx>()
	private addr = new Map<string, AddrState>()
	private records = new Map<string, TxRecord>()
	private byKey = new Map<string, string>()
	private pending = new Map<string, { fingerprint: string; promise: Promise<SendResult> }>()
	private clTickets = new Map<string, ClTicket>()
	private keyLocks = new Map<string, Promise<void>>()
	private clJournalTrusted = true
	private clAdmission?: ClAdmission
	private protectedClSettlements = false
	private openClStop?: (request: Pick<SendRequest, 'client' | 'array' | 'chainId' | 'to' | 'idempotencyKey' | 'method'>) => ClaimStopObservationLease
	private spent = new Map<string, bigint>()
	/** Today's pending rows whose gas price cannot be rebuilt. Key is chain:from. */
	private unpriced = new Set<string>()
	private timer?: ReturnType<typeof setInterval>
	private ticking = false
	private readonly fixedCreateStorage: Record<FixedPmOperation, FixedCreateStorage>
	private readonly rewardLibFrom: string
	private readonly poolTerminals: PoolTerminals
	private ownsWallet?: (array:string,address:string,recovery:boolean) => boolean
	private walletSigning?: <T>(array:string,address:string,sign:()=>T) => T
	private postSignHook?: (client: string, address: string, internal: boolean) => Promise<void>
	/** Receives the balance that a signing read found, before the worst-case check. It only observes and never blocks a send. */
	private balanceObserver?: (chainId: number, from: string, balanceWei: bigint) => void
	/** Terminal-save listeners. In memory only: no timer, no chain read. */
	private readonly terminalListeners = new Set<(rec: TxRecord) => void>()
	private readonly inflightReleaseListeners = new Set<(chainId: number, address: string) => void>()
	private readonly clWithdrawFailures = new Map<string, { hashes: string[]; cancelled: string[] }>()

	constructor(
		chainCfg: Record<string, ChainConfig>,
		private readonly keyring: Keyring,
		private readonly audit: AuditLog,
		private readonly alerter: Alerter,
		private readonly journalPath: string,
		private readonly keyWaitMs: number,
		private readonly clStop?: ClScopeStop,
		rewardLib?: {
			archive: string
			implementationArchive?: string
			upgradeArchive?: string
			// @qa-begin
			testOnlyFrom?: string
			testOnlyPoolTerminals?: PoolTerminals
			// @qa-end
		},
	) {
		const storage = (archive: string): FixedCreateStorage => ({
			archive, claim: archive + '.claim', reservationUncertain: false, archiveUncertain: false,
		})
		this.fixedCreateStorage = {
			[PM_REWARD_LIB_OPERATION]: storage(rewardLib?.archive ?? this.journalPath + '.rewardlib-create.signed'),
			[PM_VDR_IMPLEMENTATION_OPERATION]: storage(rewardLib?.implementationArchive ?? this.journalPath + '.vdr-implementation-create.signed'),
			[PM_VDR_UPGRADE_OPERATION]: storage(rewardLib?.upgradeArchive ?? this.journalPath + '.vdr-proxy-upgrade.signed'),
		}
		this.rewardLibFrom = PM_REWARD_LIB_FROM
		this.poolTerminals = { rewardLib: FINALIZED_REWARD_LIB, implementation: FINALIZED_VDR_IMPLEMENTATION, upgrade: FINALIZED_VDR_UPGRADE }
		// @qa-begin
		this.rewardLibFrom = rewardLib?.testOnlyFrom ?? this.rewardLibFrom
		this.poolTerminals = (rewardLib?.testOnlyFrom && rewardLib.testOnlyPoolTerminals) || this.poolTerminals
		// @qa-end
		for (const [idStr, cfg] of Object.entries(chainCfg)) {
			const chainId = Number(idStr)
			const url = cfg.rpcUrls[0]
			if (!url) throw new Error(`chain ${chainId}: rpcUrls required`)
			const provider = new JsonRpcProvider(url, chainId, { staticNetwork: Network.from(chainId), batchMaxCount: 1 })
			this.chains.set(chainId, {
				chainId,
				provider,
				cfg: { resendAfterMs: cfg.resendAfterMs ?? 60_000, maxResends: cfg.maxResends ?? 3, receiptPollMs: cfg.receiptPollMs ?? 2_000 },
			})
		}
		this.loadJournal()
	}

	setWalletOwnership(check: (array:string,address:string,recovery:boolean) => boolean, sign: NonNullable<TxManager['walletSigning']>): void {
		this.ownsWallet = check
		this.walletSigning = sign
	}

	private requireWalletOwner(array: string, from: string, recovery: boolean): void {
		if (this.ownsWallet && !this.ownsWallet(array,from,recovery)) {
			throw new SignerError(ErrorCode.POLICY_DENIED,'wallet is not authorized for this signing line')
		}
	}

	private verifyPreviousTransaction(record: TxRecord): void {
		if (!this.ownsWallet) return
		this.requireWalletOwner(record.array,record.from,true)
		const signed = Transaction.from(record.raw)
		if (signed.hash !== record.hash || signed.from !== getAddress(record.from) ||
			signed.chainId !== BigInt(record.chainId) || signed.nonce !== record.nonce ||
			signed.to !== getAddress(record.to) || signed.data !== record.data.toLowerCase() || signed.value !== BigInt(record.value)) {
			throw new SignerError(ErrorCode.POLICY_DENIED,'journal transaction does not match its signed wallet and line')
		}
	}

	setClAdmission(ledger: ClAdmission | undefined, openClStop: NonNullable<TxManager['openClStop']>, protectedClSettlements = false): void {
		this.clAdmission = ledger
		this.protectedClSettlements = protectedClSettlements
		this.openClStop = openClStop
	}

	setPostSignHook(hook: (client: string, address: string, internal: boolean) => Promise<void>): void {
		this.postSignHook = hook
	}

	setBalanceObserver(observer: (chainId: number, from: string, balanceWei: bigint) => void): void {
		this.balanceObserver = observer
	}

	private async notifyPostSign(client: string, address: string, internal = false): Promise<void> {
		try {
			await this.postSignHook?.(client, address, internal)
		} catch (e) {
			// A completed signature remains valid if the follow-up balance read is unavailable.
			process.stderr.write(`[tx] post-sign check unavailable for ${address}: ${errorMessage(e)}\n`)
		}
	}

	provider(chainId: number): JsonRpcProvider {
		return this.chain(chainId).provider
	}

	chainIds(): number[] {
		return [...this.chains.keys()]
	}

	start(): void {
		if (this.timer) return
		const poll = Math.min(...[...this.chains.values()].map((c) => c.cfg.receiptPollMs))
		this.timer = setInterval(() => void this.tick(), poll)
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer)
		this.timer = undefined
	}

	inflightCount(chainId: number, address: string): number {
		return this.state(chainId, address).inflight.size
	}

	/** Journal trust and the record of one idempotency key for a client. Read-only; used by the CL withdraw status socket. */
	clWithdrawRecord(client: string, key: string): { trusted: boolean; record?: TxRecord } {
		return { trusted: this.clJournalTrusted, record: this.get({ idempotencyKey: key, client }) }
	}

	clWithdrawFailureOf(client: string, key: string): { failures: string[]; cancelledFailures: string[] } {
		const failure = this.clWithdrawFailures.get(client + '\n' + key)
		return failure ? { failures: [...failure.hashes], cancelledFailures: [...failure.cancelled] } : { failures: [], cancelledFailures: [] }
	}

	/** Whether the journal is trusted now. Read-only: the CL payment proof reports UNKNOWN_UNTRUSTED while it is not. */
	clJournalTrustedNow(): boolean {
		return this.clJournalTrusted
	}

	/**
	 * Subscribes to every save of a record into a terminal status (mined, reverted or rejected). The listener runs inside save(), after the
	 * record is in memory, so it must only read memory and must not await. Returns the unsubscribe function. No timer is involved.
	 */
	onTerminal(listener: (rec: TxRecord) => void): () => void {
		this.terminalListeners.add(listener)
		return () => { this.terminalListeners.delete(listener) }
	}

	/**
	 * Subscribes to the release of a pre-signature reservation. A reservation that ends before it signs lowers the in-flight count of its
	 * wallet without any terminal save, so onTerminal alone cannot announce it. The listener runs inside doSend and must only read memory. No timer.
	 */
	onInflightRelease(listener: (chainId: number, address: string) => void): () => void {
		this.inflightReleaseListeners.add(listener)
		return () => { this.inflightReleaseListeners.delete(listener) }
	}

	private notifyInflightRelease(chainId: number, address: string): void {
		for (const listener of [...this.inflightReleaseListeners]) {
			try { listener(chainId, address) } catch { /* isolated: the reservation is already released */ }
		}
	}

	spentToday(chainId: number, address: string): bigint {
		return this.spent.get(spendKey(chainId, address)) ?? 0n
	}

	get(query: { idempotencyKey?: string; hash?: string; client?: string }): TxRecord | undefined {
		if (query.idempotencyKey) {
			if (query.client) {
				const id = this.byKey.get(idempotencyScopeId(query.client, query.idempotencyKey))
				const record = id ? this.records.get(id) : undefined
				return record?.rewardLib ? undefined : record
			}
			for (const rec of this.records.values()) {
				if (!rec.rewardLib && rec.idempotencyKey === query.idempotencyKey) return rec
			}
			return undefined
		}
		if (query.hash) {
			const h = query.hash.toLowerCase()
			for (const r of this.records.values()) if (!r.rewardLib && r.hashes.some((x) => x.toLowerCase() === h)) return r
		}
		return undefined
	}

	recent(limit: number): TxRecord[] {
		return [...this.records.values()].filter((r) => !r.rewardLib).sort((a, b) => b.lastSentAt - a.lastSentAt).slice(0, limit)
	}

	async estimateClGas(request: SendRequest, candidates: readonly string[]): Promise<{
		limits: ReadonlyMap<string, bigint>; allOverCap: boolean; allEstimateFailed?: boolean; failureReason?: string; failedCandidates?: number
	}> {
		const configured = request.gasLimit
		if (configured === undefined || configured <= 0n) throw new SignerError(ErrorCode.INVALID_PARAMS, 'CL gas ceiling is required')
		const ceiling = request.maxGas !== undefined && request.maxGas < configured ? request.maxGas : configured
		const provider = this.chain(request.chainId).provider
		const observations = await Promise.allSettled(candidates.map(async (from) => {
			const estimate = await provider.estimateGas({ from, to: request.to, data: request.data, value: request.value, chainId: request.chainId })
			if (estimate <= 0n) throw new SignerError(ErrorCode.UPSTREAM, 'CL wallet estimate is invalid')
			return [getAddress(from), (estimate * 120n) / 100n + 50_000n] as const
		}))
		const eligible = new Map<string, bigint>()
		const failures: string[] = []
		let allSuccessful = candidates.length > 0
		for (const observation of observations) {
			if (observation.status !== 'fulfilled') {
				allSuccessful = false
				failures.push(errorMessage(observation.reason))
				continue
			}
			const [from, limit] = observation.value
			if (limit <= ceiling) eligible.set(from, limit)
		}
		return {
			limits: eligible,
			allOverCap: allSuccessful && observations.length > 0 && observations.every((observation) => observation.status === 'fulfilled' && observation.value[1] > ceiling),
			allEstimateFailed: candidates.length > 0 && failures.length === candidates.length,
			...(failures.length ? { failureReason: failures.join('; ').slice(0, 200), failedCandidates:failures.length } : {}),
		}
	}

	getTrustedTransaction(client: string, key: string): TxRecord | undefined {
		if (!this.clJournalTrusted) throw new SignerError(ErrorCode.UPSTREAM, 'transaction journal is not trusted')
		return this.get({ client, idempotencyKey: key })
	}

	clWithdrawGasRefusalIntentOutcome(client: string, paymentKey: string, fingerprint: string): 'committed' | 'not-committed' | 'unknown' {
		try { return this.clAdmission?.gasLimitWithdrawIntentOutcome(client,paymentKey,fingerprint) ?? 'unknown' }
		catch { return 'unknown' }
	}

	clWithdrawGasRefusalState(client: string, paymentKey: string, fingerprint: string): 'closed' | 'open' | 'unknown' {
		const outcome = this.clWithdrawGasRefusalIntentOutcome(client,paymentKey,fingerprint)
		if (outcome === 'committed') return 'closed'
		if (outcome === 'unknown') return 'unknown'
		try {
			if (this.clStop?.hasIntent('cl-withdraw-gas-refusal:' + paymentKey)) return 'unknown'
		} catch { return 'unknown' }
		return 'open'
	}

	canCloseClGas(reservation: ClReservation): boolean {
		const key = reservation.childId ?? reservation.paymentKey
		const scope = idempotencyScopeId(reservation.client, key)
		return this.clJournalTrusted && !this.pending.has(scope) && !this.keyLocks.has(scope) &&
			!this.get({ client: reservation.client, idempotencyKey: key }) && !this.clTicketForPayment(reservation.client, key)
	}

	private assertNoDurableGasRefusal(req: SendRequest): void {
		if (!req.clReservation && !req.clRequestFingerprint) return
		if (!this.clAdmission) throw new SignerError(ErrorCode.UPSTREAM,'CL durable gas-refusal ledger is unavailable',{ clGasRefusalPending:true })
		try {
			if (req.clReservation) {
				if (!req.clReservation.childId || this.clAdmission.childPayees(req.clReservation).length < 2) return
				const outcome = this.clAdmission.gasLimitRefusalIntentOutcome(req.clReservation.client,req.clReservation.paymentKey,req.clReservation.childId ?? '',req.clReservation.fingerprint)
				if (outcome === 'unknown') throw new SignerError(ErrorCode.UPSTREAM,'CL durable gas-refusal status is unreadable or inconsistent',{ clGasRefusalPending:true })
				if (outcome === 'committed') throw new SignerError(ErrorCode.POLICY_DENIED,'CL batch was durably closed for gas-limit refusal',{ reason:'gas_limit_exceeded',gasLimitRefusal:true,paymentKey:req.idempotencyKey,requestFingerprint:req.clReservation.fingerprint })
				return
			}
			const paymentKey = req.idempotencyKey ?? ''
			const fingerprint = req.clRequestFingerprint ?? ''
			const state = this.clWithdrawGasRefusalState(req.client,paymentKey,fingerprint)
			if (state === 'unknown') throw new SignerError(ErrorCode.UPSTREAM,'CL durable gas-refusal intent is unresolved; the original key must wait',{ clGasRefusalPending:true })
			if (state === 'open') return
			const refusal = this.clAdmission.gasLimitWithdrawRefusal(req.client,paymentKey)
			if (!refusal || refusal.requestFingerprint !== fingerprint) throw new SignerError(ErrorCode.UPSTREAM,'CL durable gas-refusal evidence is inconsistent',{ clGasRefusalPending:true })
			throw new SignerError(ErrorCode.POLICY_DENIED,'CL withdrawal was durably closed for gas-limit refusal',{ reason:'gas_limit_exceeded',gasLimitRefusal:true,paymentKey,requestFingerprint:refusal.requestFingerprint })
		} catch (error) {
			if (error instanceof SignerError && (error.data as { reason?: unknown } | undefined)?.reason === 'gas_limit_exceeded') throw error
			if (error instanceof SignerError && (error.data as { reason?: unknown } | undefined)?.reason === 'key_conflict') throw error
			if (error instanceof SignerError && (error.data as { clGasRefusalPending?: unknown } | undefined)?.clGasRefusalPending === true) throw error
			throw new SignerError(ErrorCode.UPSTREAM,'CL durable gas-refusal status could not be verified',{ clGasRefusalPending:true })
		}
	}

	stuck(): TxRecord[] {
		const now = Date.now()
		return [...this.records.values()].filter((r) => r.status === 'sent' && now - r.lastSentAt > 120_000)
	}

	private pendingRewardLib(operation: FixedPmOperation = PM_REWARD_LIB_OPERATION): TxRecord | undefined {
		for (const record of this.records.values()) if (record.rewardLib && record.client === operation) return record
	}

	private rewardLibMayHaveStarted(operation: FixedPmOperation = PM_REWARD_LIB_OPERATION): boolean {
		const storage = this.fixedCreateStorage[operation]
		return storage.reservationUncertain || rewardLibStorageMayContain(storage.claim) || rewardLibStorageMayContain(storage.archive)
	}

	rewardLibStatus(operation: FixedPmOperation = PM_REWARD_LIB_OPERATION): RewardLibResult {
		const storage = this.fixedCreateStorage[operation]
		const record = this.pendingRewardLib(operation)
		if (!record?.rewardLib) return { operation, stage: this.rewardLibMayHaveStarted(operation) ? 'unknown' : 'unattempted' }
		const address = record.rewardLib.expectedCreate
		const status = operation === PM_VDR_UPGRADE_OPERATION
			? { operation, nonce: record.nonce, expectedImplementation: address }
			: { operation, nonce: record.nonce, expectedCreate: address }
		if (storage.archiveUncertain || record.from !== this.rewardLibFrom || record.chainId !== PM_REWARD_LIB_CHAIN) {
			return { ...status, stage: 'unknown' }
		}
		try {
			const hash = sameRewardLibArchive(storage.archive, record.from, record.rewardLib.unsignedHash, record.hash || undefined, false, operation)
			return { ...status, stage: 'signed', hash }
		} catch {
			return { ...status, stage: 'unknown' }
		}
	}

	rewardLibBlocksClStopRelease(operation: FixedPmOperation = PM_REWARD_LIB_OPERATION): boolean {
		const status = this.rewardLibStatus(operation)
		return status.stage === 'unknown' ||
			(status.stage === 'signed' && this.pendingRewardLib(operation)?.rewardLib?.phase !== 'signed')
	}

	rewardLibHasDurableIntent(operation: FixedPmOperation = PM_REWARD_LIB_OPERATION): boolean {
		const record = this.pendingRewardLib(operation)
		return record?.client === operation && record.from === this.rewardLibFrom &&
			record.chainId === PM_REWARD_LIB_CHAIN && (record.rewardLib?.phase === 'signing' || record.rewardLib?.phase === 'signed')
	}

	rewardLibMayRecoverReceipt(operation: FixedPmOperation = PM_REWARD_LIB_OPERATION): boolean {
		const storage = this.fixedCreateStorage[operation]
		return this.pendingRewardLib(operation)?.rewardLib?.phase === 'signing' && rewardLibStorageMayContain(storage.archive)
	}

	private finishRewardLibReceipt(record: TxRecord, hash: string): void {
		this.save({ ...record, hash, hashes: [hash], rewardLib: { ...record.rewardLib!, phase: 'signed' } })
	}

	private recoverRewardLibReceipt(operation: FixedPmOperation, record: TxRecord, approval: RewardLibApproval,
		recheck: () => void): RewardLibResult {
		const storage = this.fixedCreateStorage[operation]
		const evidence = record.rewardLib!
		makeRewardLibTransaction(approval, operation)
		if (record.from !== this.rewardLibFrom || record.chainId !== PM_REWARD_LIB_CHAIN || evidence.stopGeneration !== approval.stopGeneration || evidence.expectedCreate !== approval.expectedCreate ||
			evidence.unsignedHash !== approval.unsignedHash || record.nonce !== approval.nonce) {
			throw new SignerError(ErrorCode.POLICY_DENIED, 'existing RewardLib signing intent does not match this approval')
		}
		recheck()
		storage.archiveUncertain = true
		try {
			const hash = sameRewardLibArchive(storage.archive, record.from, evidence.unsignedHash, record.hash || undefined, true, operation)
			this.finishRewardLibReceipt(record, hash)
			storage.archiveUncertain = false
		} catch { /* A missing or unverifiable archived transaction remains UNKNOWN. */ }
		return this.rewardLibStatus(operation)
	}

	async signRewardLib(approval: RewardLibApproval, recheck: () => void,
		operation: FixedPmOperation = PM_REWARD_LIB_OPERATION): Promise<RewardLibResult> {
		const storage = this.fixedCreateStorage[operation]
		const from = this.rewardLibFrom
		const st = this.state(PM_REWARD_LIB_CHAIN, from)
		return this.withLock(st, async () => {
			const prior = this.pendingRewardLib(operation)
			if (prior && this.rewardLibMayRecoverReceipt(operation)) return this.recoverRewardLibReceipt(operation, prior, approval, recheck)
			if (prior || this.rewardLibMayHaveStarted(operation)) return this.rewardLibStatus(operation)
			if (!this.keyring.unlocked || this.keyring.info(from)?.role !== 'pm') {
				throw new SignerError(ErrorCode.POLICY_DENIED, 'registered PM signer is unavailable')
			}
			const upgrading = operation === PM_VDR_UPGRADE_OPERATION
			const expectedAddress = upgrading ? VDR_NEXT_IMPLEMENTATION : getCreateAddress({ from, nonce: approval.nonce })
			if (expectedAddress !== approval.expectedCreate) {
				throw new SignerError(ErrorCode.POLICY_DENIED, 'RewardLib CREATE address does not match')
			}
			const tx = makeRewardLibTransaction(approval, operation)
			const provider = this.chain(PM_REWARD_LIB_CHAIN).provider
			const priorSettled = new Set<string>()
			if (operation === PM_VDR_IMPLEMENTATION_OPERATION || upgrading) {
				priorSettled.add(await this.requireFinalizedRewardLib(provider, from))
			}
			if (upgrading) {
				priorSettled.add(await this.requireFinalizedCreation(provider, from, PM_VDR_IMPLEMENTATION_OPERATION, FINALIZED_VDR_IMPLEMENTATION))
			}
			let live: { chain: unknown; latest: number; pending: number; code: string; estimate: bigint; balance: bigint; baseFee: bigint | null }
			try {
				const [chain, latest, pending, code, estimate, balance, block] = await Promise.all([
					provider.send('eth_chainId', []), provider.getTransactionCount(from, 'latest'),
					provider.getTransactionCount(from, 'pending'), provider.getCode(approval.expectedCreate, 'latest'),
					provider.estimateGas({ from, data: tx.data, value: 0n, type: 2, chainId: PM_REWARD_LIB_CHAIN,
						maxFeePerGas: approval.maxFeePerGas, maxPriorityFeePerGas: approval.maxPriorityFeePerGas,
						...(tx.to === null ? {} : { to: tx.to }) }),
					provider.getBalance(from, 'pending'), provider.getBlock('latest'),
				])
				live = { chain, latest, pending, code, estimate, balance, baseFee: block?.baseFeePerGas ?? null }
			} catch {
				throw new SignerError(ErrorCode.UPSTREAM, 'RewardLib code, nonce, gas or balance could not be verified')
			}
			// Selecting a candidate is a soft lease before the nonce lock. Once
			// an ordinary request assigns its nonce, that request must finish first.
			const hasAssignedNonce = [...st.inflight].some((id) => !id.startsWith('reserve:') && !priorSettled.has(id))
			if (live.chain !== '0x36ca6' || live.latest !== approval.nonce || live.pending !== approval.nonce ||
				(st.next !== null && st.next !== approval.nonce) || st.floor > approval.nonce || hasAssignedNonce ||
				(upgrading
					? !matchesRuntime(live.code, FINALIZED_VDR_IMPLEMENTATION.codeBytes, FINALIZED_VDR_IMPLEMENTATION.codeSha256)
					: live.code !== '0x') || live.estimate <= 0n || live.estimate > approval.gasLimit ||
				live.balance < approval.gasLimit * approval.maxFeePerGas || live.baseFee === null || live.baseFee < 0n ||
				live.baseFee + approval.maxPriorityFeePerGas > approval.maxFeePerGas) {
				throw new SignerError(ErrorCode.POLICY_DENIED, 'live RewardLib nonce, address or fee envelope differs from the approval')
			}
			if (upgrading) {
				await requireLiveVdrUpgrade(provider, from)
				const [latest, pending] = await Promise.all([provider.getTransactionCount(from, 'latest'), provider.getTransactionCount(from, 'pending')])
				if (latest !== approval.nonce || pending !== approval.nonce) {
					throw new SignerError(ErrorCode.POLICY_DENIED, 'live VDR upgrade nonce changed during preflight')
				}
			}
			recheck()
			const now = new Date().toISOString()
			const record: TxRecord = {
				id: PM_REWARD_LIB_CHAIN + ':' + from.toLowerCase() + ':' + approval.nonce,
				client: operation, array: 'PM', chainId: PM_REWARD_LIB_CHAIN, from, to: tx.to ?? '', data: '',
				value: '0', nonce: approval.nonce, gasLimit: approval.gasLimit.toString(), type: 2,
				maxFeePerGas: approval.maxFeePerGas.toString(), maxPriorityFeePerGas: approval.maxPriorityFeePerGas.toString(),
				hash: '', hashes: [], raw: '', status: 'stuck', resends: 0, createdAt: now, updatedAt: now, lastSentAt: 0,
				rewardLib: {
					phase: 'signing', unsignedHash: approval.unsignedHash, expectedCreate: approval.expectedCreate,
					ticketId: approval.ticketId, stopGeneration: approval.stopGeneration, operator: approval.operator, instance: approval.instance,
					evidenceSha256: approval.scope.evidenceSha256, approvedAt: approval.scope.observedAt, expiresAt: approval.expiresAt,
				},
			}
			// The old journal status preserves the nonce floor during rollback and is not ticked.
			// If fsync fails its outcome is ambiguous: block this PM nonce in process even before restart.
			storage.reservationUncertain = true
			try {
				claimRewardLibOperation(storage.claim)
				this.save(record)
			} catch {
				return this.rewardLibStatus(operation)
			}
			storage.reservationUncertain = false
			st.inflight.add(record.id)
			st.floor = approval.nonce + 1
			st.next = st.floor
			try {
				recheck()
				const raw = this.keyring.signTransaction(from, tx)
				const hash = verifiedRewardLibRaw(raw, from, approval.unsignedHash, operation).hash!
				persistRewardLibRaw(storage.archive, raw)
				this.finishRewardLibReceipt(record, hash)
			} catch {
				storage.archiveUncertain = true
				// The durable signing row is never removed or retried. A complete archived
				// signature can be recovered by hash; a missing one remains unknown.
				return this.rewardLibStatus(operation)
			}
			return this.rewardLibStatus(operation)
		})
	}

	/** Confirm the only old RewardLib reservation that a successor may disregard. */
	private requireFinalizedRewardLib(provider: JsonRpcProvider, from: string): Promise<string> {
		return this.requireFinalizedCreation(provider, from, PM_REWARD_LIB_OPERATION, FINALIZED_REWARD_LIB)
	}

	private async requireFinalizedCreation(provider: JsonRpcProvider, from: string,
		operation: typeof PM_REWARD_LIB_OPERATION | typeof PM_VDR_IMPLEMENTATION_OPERATION,
		expected: PmCreationTerminal,
	): Promise<string> {
		const { nonce, hash, address } = expected
		const label = operation === PM_REWARD_LIB_OPERATION ? 'RewardLib' : 'VDR implementation'
		const record = this.pendingRewardLib(operation)
		const status = this.rewardLibStatus(operation)
		const id = PM_REWARD_LIB_CHAIN + ':' + from.toLowerCase() + ':' + nonce
		if (!record || record.id !== id || record.from !== from || record.chainId !== PM_REWARD_LIB_CHAIN || record.nonce !== nonce ||
			record.rewardLib?.phase !== 'signed' || record.hash !== hash || status.stage !== 'signed' ||
			status.hash !== hash || status.expectedCreate !== address) {
			throw new SignerError(ErrorCode.POLICY_DENIED, 'original ' + label + ' signed record could not be bound')
		}
		await this.requireCreationReceipt(provider, from, label, expected)
		return record.id
	}

	private async requireCreationReceipt(provider: JsonRpcProvider, from: string, label: string, expected: PmCreationTerminal): Promise<void> {
		const { hash, address, blockNumber, blockHash, codeBytes, codeSha256 } = expected
		let terminal: boolean
		try {
			const [receipt, block, finalized, code] = await Promise.all([
				provider.getTransactionReceipt(hash), provider.getBlock(blockNumber), provider.getBlock('finalized'),
				provider.getCode(address, blockNumber),
			])
			terminal = receipt?.hash === hash && receipt.from === from && receipt.to === null && receipt.status === 1 &&
				receipt.contractAddress === address && receipt.blockNumber === blockNumber &&
				receipt.blockHash === blockHash && block?.hash === blockHash && block.number === blockNumber &&
				typeof finalized?.hash === 'string' && /^0x[0-9a-f]{64}$/.test(finalized.hash) &&
				Number.isSafeInteger(finalized.number) && finalized.number >= blockNumber && matchesRuntime(code, codeBytes, codeSha256)
		} catch {
			throw new SignerError(ErrorCode.UPSTREAM, 'original ' + label + ' canonical receipt or runtime is unavailable')
		}
		if (!terminal) throw new SignerError(ErrorCode.POLICY_DENIED, 'original ' + label + ' finality could not be verified')
	}

	private verifyPoolGrantArchive(operation: FixedPmOperation, from: string, expected: PmTerminal): string {
		const { nonce, hash, address } = expected
		const record = this.pendingRewardLib(operation)
		const storage = this.fixedCreateStorage[operation]
		const id = `${PM_REWARD_LIB_CHAIN}:${from.toLowerCase()}:${nonce}`
		const to = operation === PM_VDR_UPGRADE_OPERATION ? VDR_PROXY : ''
		if (!record || record.id !== id || record.from !== from || record.chainId !== PM_REWARD_LIB_CHAIN ||
			record.nonce !== nonce || record.array !== 'PM' || record.status !== 'stuck' || record.to !== to ||
			record.type !== 2 || record.value !== '0' || record.data !== '' || record.raw !== '' ||
			record.hash !== hash || record.hashes?.length !== 1 || record.hashes[0] !== hash ||
			record.rewardLib?.phase !== 'signed' || record.rewardLib.expectedCreate !== address ||
			storage.reservationUncertain || storage.archiveUncertain) {
			throw new SignerError(ErrorCode.POLICY_DENIED, 'fixed PM archive cannot be bound to its journal')
		}
		requireRewardLibClaim(storage.claim)
		sameRewardLibArchive(storage.archive, from, record.rewardLib.unsignedHash, hash, false, operation, nonce)
		return record.id
	}

	private async requireFinalizedPoolUpgrade(provider: JsonRpcProvider, from: string, upgrade: PmTerminal): Promise<void> {
		const { hash, nonce, address, blockNumber, blockHash } = upgrade
		const expectedLog = upgradedEvent.encodeEventLog(upgradedEvent.getEvent('Upgraded')!, [address])
		let terminal: boolean
		try {
			const [tx, receipt, block, finalized] = await Promise.all([
				provider.getTransaction(hash), provider.getTransactionReceipt(hash),
				provider.getBlock(blockNumber), provider.getBlock('finalized'),
			])
			const log = receipt?.logs[0]
			terminal = tx?.hash === hash && tx.from === from && tx.to === VDR_PROXY && tx.nonce === nonce &&
				tx.type === 2 && tx.chainId === BigInt(PM_REWARD_LIB_CHAIN) && tx.value === 0n && tx.data === VDR_UPGRADE_CALLDATA &&
				tx.blockNumber === blockNumber && tx.blockHash === blockHash && receipt?.hash === hash &&
				receipt.from === from && receipt.to === VDR_PROXY && receipt.contractAddress === null && receipt.status === 1 &&
				receipt.blockNumber === blockNumber && receipt.blockHash === blockHash &&
				block?.number === blockNumber && block.hash === blockHash && typeof finalized?.hash === 'string' &&
				/^0x[0-9a-f]{64}$/.test(finalized.hash) && Number.isSafeInteger(finalized.number) && finalized.number >= blockNumber &&
				receipt.logs.length === 1 && log?.address === VDR_PROXY && log.data === expectedLog.data &&
				log.transactionHash === hash && log.blockHash === blockHash && log.blockNumber === blockNumber && !log.removed &&
				log.topics.length === expectedLog.topics.length && log.topics.every((topic, i) => topic === expectedLog.topics[i])
		} catch {
			throw new SignerError(ErrorCode.UPSTREAM, 'fixed VDR upgrade finality or event is unavailable')
		}
		if (!terminal) throw new SignerError(ErrorCode.POLICY_DENIED, 'fixed VDR upgrade finality or event did not match')
	}

	private async requirePoolGrantNonce(ctx: ChainCtx, req: SendRequest, from: string, st: AddrState, work?: ScopeWork): Promise<number> {
		if (!work || !this.clJournalTrusted || !this.keyring.unlocked || this.keyring.info(from)?.role !== 'pm' ||
			!isFixedClPoolGrant(req, from, VDR_PROXY)) {
			throw new SignerError(ErrorCode.POLICY_DENIED, 'PM nonce is held by the dedicated RewardLib operation')
		}
		const { rewardLib, implementation, upgrade } = this.poolTerminals
		const settled = new Set([
			this.verifyPoolGrantArchive(PM_REWARD_LIB_OPERATION, from, rewardLib),
			this.verifyPoolGrantArchive(PM_VDR_IMPLEMENTATION_OPERATION, from, implementation),
			this.verifyPoolGrantArchive(PM_VDR_UPGRADE_OPERATION, from, upgrade),
		])
		const { provider } = ctx
		await Promise.all([
			this.requireCreationReceipt(provider, from, 'RewardLib', rewardLib),
			this.requireCreationReceipt(provider, from, 'VDR implementation', implementation),
			this.requireFinalizedPoolUpgrade(provider, from, upgrade),
		])
		let chain: unknown, latest: number, pending: number
		try {
			[chain, latest, pending] = await Promise.all([
				provider.send('eth_chainId', []), this.readPoolNonce(provider, from, 'latest'), this.readPoolNonce(provider, from, 'pending'),
			])
		} catch {
			throw new SignerError(ErrorCode.UPSTREAM, 'CL pool grant PM nonce is unavailable')
		}
		const pmRows = [...this.records.values()].filter((row) => row.chainId === req.chainId && row.from === from)
		const later = pmRows.filter((row) => row.nonce > upgrade.nonce && row.nonce < latest && (row.status === 'mined' || row.status === 'reverted'))
			.sort((a, b) => a.nonce - b.nonce)
		const first = upgrade.nonce + 1
		if (chain !== '0x36ca6' || !Number.isSafeInteger(latest) || latest >= Number.MAX_SAFE_INTEGER || latest < first || latest !== pending ||
			st.floor > latest || (st.next !== null && st.next > latest) ||
			pmRows.some((row) => (row.status === 'sent' || row.status === 'stuck') && !settled.has(row.id)) ||
			later.length !== latest - first || later.some((row, i) => row.nonce !== first + i) ||
			[...st.inflight].some((id) => !id.startsWith('reserve:') && !settled.has(id))) {
			throw new SignerError(ErrorCode.UPSTREAM, 'CL pool grant has unexplained PM nonce occupancy')
		}
		// A later canonical nonce is usable only when the intervening durable attempts
		// are the transactions actually recorded by the chain. Never skip an unknown.
		try {
			for (const row of later) {
				const [tx, receipt] = await Promise.all([provider.getTransaction(row.hash), provider.getTransactionReceipt(row.hash)])
				if (!receipt || tx?.from !== from || tx.chainId !== BigInt(req.chainId) || tx.nonce !== row.nonce ||
					tx.hash !== row.hash || receipt.hash !== row.hash || receipt.from !== from ||
					receipt.status !== (row.status === 'mined' ? 1 : 0) || tx.blockHash !== receipt.blockHash ||
					tx.blockNumber !== receipt.blockNumber || !Number.isSafeInteger(receipt.blockNumber) ||
					receipt.blockNumber < 1 || typeof receipt.blockHash !== 'string' || !/^0x[0-9a-f]{64}$/.test(receipt.blockHash)) {
					throw new Error('intervening PM attempt could not be bound')
				}
				const canonical = await provider.getBlock(receipt.blockNumber)
				if (canonical?.number !== receipt.blockNumber || canonical.hash !== receipt.blockHash) {
					throw new Error('intervening PM block is not canonical')
				}
			}
		} catch {
			throw new SignerError(ErrorCode.UPSTREAM, 'CL pool grant intervening PM attempts are not canonical')
		}
		return latest
	}

	private async readPoolNonce(provider: JsonRpcProvider, from: string, tag: 'latest' | 'pending'): Promise<number> {
		// An uncached read is required just before key use.
		const value: unknown = await provider.send('eth_getTransactionCount', [from, tag])
		if (typeof value !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(value)) throw new Error('invalid PM nonce')
		const nonce = Number(BigInt(value))
		if (!Number.isSafeInteger(nonce)) throw new Error('invalid PM nonce')
		return nonce
	}

	private async confirmPoolNonce(provider: JsonRpcProvider, from: string, nonce: number): Promise<void> {
		try {
			const [latest, pending] = await Promise.all([this.readPoolNonce(provider, from, 'latest'), this.readPoolNonce(provider, from, 'pending')])
			if (latest === nonce && pending === nonce) return
		} catch { /* Refuse before key use even if the second read only failed to decode. */ }
		throw new SignerError(ErrorCode.UPSTREAM, 'CL pool grant PM nonce changed or could not be reconfirmed')
	}

	async send(req: SendRequest): Promise<SendResult> {
		const dispatch = (work?: ScopeWork) => req.idempotencyKey
			? this.withKeyLock(idempotencyScopeId(req.client, req.idempotencyKey), () => this.sendWithin(req, work))
			: this.sendWithin(req, work)
		return this.clStop?.withWork(clTxScope(req), dispatch) ?? dispatch()
	}

	/** Report signer-observed suffix state. This baseline has no authority to prove the prefix. */
	async fenceClTicket(client: string, ticketRef: string, paymentKey: string, fingerprint: string, waitForKey = true): Promise<{ status: 'SIGNED_OR_IN_FLIGHT' | 'UNKNOWN'; ticketRef: string; paymentKey: string; requestFingerprint: string }> {
		const scope = idempotencyScopeId(client, paymentKey)
		if (!waitForKey && this.keyLocks.has(scope)) return { status: 'UNKNOWN', ticketRef, paymentKey, requestFingerprint: fingerprint }
		return this.withKeyLock(scope, async () => {
			if (!this.clJournalTrusted) return { status: 'UNKNOWN', ticketRef, paymentKey, requestFingerprint: fingerprint }
			const ticket = this.clTickets.get(clTicketId(client, ticketRef))
			if (!ticket || ticket.paymentKey !== paymentKey || ticket.requestFingerprint !== fingerprint) {
				return { status: 'UNKNOWN', ticketRef, paymentKey, requestFingerprint: fingerprint }
			}
			const records = [...this.records.values()].filter((r) => r.client === client && r.idempotencyKey === paymentKey)
			if (records.length) {
				const status = records.some((record) => record.requestHash === fingerprint &&
					['sent', 'mined', 'reverted', 'rejected', 'stuck', 'cancelled'].includes(record.status) &&
					/^0x[0-9a-f]{64}$/i.test(record.hash) && !/^0x0{64}$/i.test(record.hash)) ? 'SIGNED_OR_IN_FLIGHT' : 'UNKNOWN'
				return { status, ticketRef, paymentKey, requestFingerprint: fingerprint }
			}
			if ([...ticket.attempts.values()].some((s) => s === 'signed' || s === 'signing')) return { status: 'SIGNED_OR_IN_FLIGHT', ticketRef, paymentKey, requestFingerprint: fingerprint }
			if (ticket.attempts.size === 0 || [...ticket.attempts.values()].some((s) => s !== 'no_signature')) {
				return { status: 'UNKNOWN', ticketRef, paymentKey, requestFingerprint: fingerprint }
			}
			// This signer baseline has no trusted reporter issuance/all-attempts proof. A
			// first-seen window is only an observed suffix, never a complete negative proof.
			return { status: 'UNKNOWN', ticketRef, paymentKey, requestFingerprint: fingerprint }
		})
	}

	private async sendWithin(req: SendRequest, work?: ScopeWork): Promise<SendResult> {
		if (req.ticketRef !== undefined && !req.idempotencyKey) {
			throw new SignerError(ErrorCode.INVALID_PARAMS, 'ticketRef requires an idempotency key')
		}
		if (req.fixedEip1559Fees) {
			const fee = req.fixedEip1559Fees
			const fixedLabRoute = req.client === 'pm-lab-initial-gas' && req.method === 'pm.labInitialGas' && req.chainId === 224422 && req.array === 'PM' && req.to.toLowerCase() === '0xcfaf85e6c1765da01a4dc58c81b28cd572067135' && req.data === '0x'
			if (!fixedLabRoute || fee.baseFeePerGas < 0n || fee.maxPriorityFeePerGas < 0n || fee.maxFeePerGas <= 0n || fee.maxPriorityFeePerGas > fee.maxFeePerGas || fee.baseFeePerGas + fee.maxPriorityFeePerGas > fee.maxFeePerGas || req.maxGasPriceWei !== fee.maxFeePerGas) {
				throw new SignerError(ErrorCode.INVALID_PARAMS, 'fixed EIP-1559 fee override is invalid or outside the fixed Lab initial-Gas route')
			}
		}
		const key = req.idempotencyKey
		if (!key) return this.doSend(req, work, undefined, Object.freeze({}))
		const scope = idempotencyScopeId(req.client, key)
		const fingerprint = requestFingerprint(req)
		const ticketForKey = this.clTicketForPayment(req.client, key)
		let ticket = req.ticketRef === undefined ? ticketForKey : this.clTickets.get(clTicketId(req.client, req.ticketRef))
		if (req.ticketRef !== undefined && ticketForKey && ticketForKey.ticketRef !== req.ticketRef) {
			throw new SignerError(ErrorCode.POLICY_DENIED, 'paymentKey is already bound to a different ticketRef')
		}
		if (ticket && (!req.ticketRef || ticket.ticketRef !== req.ticketRef || ticket.paymentKey !== key)) {
			throw new SignerError(ErrorCode.POLICY_DENIED, 'ticketRef/paymentKey binding mismatch')
		}
		if (ticket && ticket.requestFingerprint !== fingerprint) throw new SignerError(ErrorCode.POLICY_DENIED, 'ticket request fingerprint mismatch')
		if (req.ticketRef !== undefined && !validClTicketPart(req.ticketRef)) throw new SignerError(ErrorCode.INVALID_PARAMS, 'invalid ticketRef')
		const existing = this.get({ idempotencyKey: key, client: req.client })
		if (existing && req.clPoolGrantCandidate && (existing.status === 'reverted' || existing.status === 'rejected')) {
			throw new SignerError(ErrorCode.POLICY_DENIED, 'CL pool grant already reached a terminal signing attempt')
		}
		const clRetryableTerminal = Boolean(req.clReservation && existing &&
			(existing.status === 'cancelled' || existing.status === 'reverted') && this.clAdmission?.isQueued(req.clReservation))
		if (req.clReservation && existing && (existing.clReservation?.fingerprint !== req.clReservation.fingerprint ||
			((existing.status === 'reverted' || existing.status === 'rejected' || existing.status === 'cancelled') && !clRetryableTerminal) ||
			(clRetryableTerminal && existing.requestHash !== undefined && existing.requestHash !== fingerprint))) {
			throw new SignerError(ErrorCode.UPSTREAM, 'CL request has unresolved or terminal previously signed history', { clFailureKind: 'S3_PENDING' })
		}
		const existingCanReply = existing && existing.status !== 'reverted' && existing.status !== 'rejected' && existing.status !== 'cancelled'
		if (existing && (existingCanReply || (req.ticketRef !== undefined && existing.requestHash !== undefined))) {
			assertSameIdempotentRequest(existing, req, fingerprint)
		}
		if (req.ticketRef !== undefined && !ticket && !this.clJournalTrusted) {
			// Cannot persist an observation; refuse this opted-in request before signing.
			throw new SignerError(ErrorCode.UPSTREAM, 'UNKNOWN: signer journal state is not trusted')
		}
		if (req.ticketRef !== undefined && !ticket && (!existing || existing.requestHash === fingerprint)) {
			const legacyHistory = [...this.records.values()].some((r) => r.client === req.client && r.idempotencyKey === key)
			const observed: ClTicket = {
				client: req.client, trackingId: randomBytes(24).toString('hex'), ticketRef: req.ticketRef, paymentKey: key,
				requestFingerprint: fingerprint, legacyHistory, attempts: new Map(),
			}
			this.appendClTicketEvent({ type: 'cl_ticket_observed', client: req.client, trackingId: observed.trackingId, legacyHistory, ticketRef: req.ticketRef, paymentKey: key, requestFingerprint: fingerprint })
			this.clTickets.set(clTicketId(req.client, req.ticketRef), observed)
			ticket = observed
		}
		if (existingCanReply) {
			this.verifyPreviousTransaction(existing)
			return { ...summary(existing), duplicate: true }
		}
		if (ticket && req.clReservation && !existing && this.clJournalTrusted && !ticket.legacyHistory &&
			this.clAdmission?.isQueued(req.clReservation) && !this.pending.has(scope) &&
			[...ticket.attempts.values()].every((state) => state === 'open' || state === 'no_signature')) {
			// The signing transition is persisted before either the keyring or the journal
			// signing marker. A matching queued row proves these open attempts stopped
			// while waiting for a wallet; a claim, even with no raw transaction, never does.
			for (const [attempt, state] of ticket.attempts) {
				if (state !== 'open') continue
				this.appendClTicketEvent({
					type: 'cl_ticket_attempt_no_signature', client: ticket.client, trackingId: ticket.trackingId,
					ticketRef: ticket.ticketRef, paymentKey: key, requestFingerprint: fingerprint, attempt,
				})
				ticket.attempts.set(attempt, 'no_signature')
			}
		}
		if (ticket && [...ticket.attempts.values()].some((state) =>
			state === 'open' || state === 'signing' || (state === 'signed' && existing?.requestHash !== fingerprint))) {
			throw new SignerError(ErrorCode.UPSTREAM, 'UNKNOWN: a prior CL attempt is signed or could have signed')
		}
		const inFlight = this.pending.get(scope)
		if (inFlight) {
			if (inFlight.fingerprint !== fingerprint) throw differentRequest()
			return { ...(await inFlight.promise), duplicate: true }
		}
		// A known reverted or rejected record with the exact request digest can follow the existing retry path.
		const attempt = ticket ? this.openClAttempt(ticket) : undefined
		const refusalAttempt = Object.freeze({})
		let resolveInflight!: (value: SendResult) => void
		let rejectInflight!: (reason: unknown) => void
		const promise = new Promise<SendResult>((resolve, reject) => {
			resolveInflight = resolve
			rejectInflight = reject
		})
		void promise.catch(() => undefined)
		this.pending.set(scope, { fingerprint, promise })
		const run = this.doSend(req, work, attempt, refusalAttempt)
		void run.then(resolveInflight, rejectInflight)
		try {
			const result = await run
			attempt?.finish('signed')
			return result
		} catch (err) {
			if (attempt) {
				// A thrown signing call or a failed signed-row append can still follow actual signing.
				if (!attempt.signingStarted) {
					try {
						attempt.finish('no_signature')
					} catch { /* leave durable open event; a later fence returns UNKNOWN */ }
				}
			}
			throw err
		} finally {
			if (this.pending.get(scope)?.promise === promise) this.pending.delete(scope)
		}
	}

	private async doSend(req: SendRequest, work?: ScopeWork, attempt?: ClAttempt, refusalAttempt: object = Object.freeze({})): Promise<SendResult> {
		const ctx = this.chain(req.chainId)
		const reservation = `reserve:${Math.random().toString(36).slice(2)}`
		const from = await this.reserveKey(req, reservation)
		const st = this.state(req.chainId, from)
		let reserved = true
		try {
			const base: TransactionRequest = { from, to: req.to, data: req.data, value: req.value, chainId: req.chainId }
			let gasLimit = req.clReservation ? req.clGasLimits?.get(from) : req.gasLimit
			if (req.clReservation && gasLimit === undefined) {
				throw new SignerError(ErrorCode.UPSTREAM, 'selected CL wallet lacks an accepted gas estimate', { preSignWallet: from })
			}
			this.assertNoDurableGasRefusal(req)
			let comparisonSimulated = false
			if (req.clWithdrawBatchCount !== undefined && req.clWithdrawBatchCount > 1) {
				const comparison = await this.simulateClWithdrawGasComparison(ctx, req, from, gasLimit!, refusalAttempt)
				comparisonSimulated = comparison === 'simulation-completed'
			}
			try {
				if (!req.skipSimulation && !comparisonSimulated) {
					await this.simulate(ctx, { ...base, ...(!req.uncappedSimulation && gasLimit !== undefined ? { gasLimit } : {}) })
				}
			} catch (error) {
				if (req.clReservation || req.clWithdrawBatchCount !== undefined || req.clRequestFingerprint) throw this.clSigningFailure(error, from, 'simulation')
				throw error
			}
			if (gasLimit === undefined) {
				try {
					gasLimit = ((await ctx.provider.estimateGas(base)) * 120n) / 100n
				} catch (e) {
					throw new SignerError(ErrorCode.EXECUTION_REVERTED, `estimateGas failed: ${errorMessage(e)}`)
				}
			}
			if (req.maxGas !== undefined && gasLimit > req.maxGas) {
				throw new SignerError(ErrorCode.POLICY_DENIED, `gas ${gasLimit} above policy max ${req.maxGas}`)
			}
			let fees: { type: number; gasPrice?: bigint; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint }
			try { fees = await this.fees(ctx, req.maxGasPriceWei, req.fixedEip1559Fees) }
			catch (error) {
				if ((req.clReservation || req.clWithdrawBatchCount !== undefined || req.clRequestFingerprint) && error instanceof SignerError && error.code === ErrorCode.UPSTREAM) {
					throw this.clSigningFailure(error, from, 'fee-data')
				}
				throw error
			}
			const priceForBudget = fees.maxFeePerGas ?? fees.gasPrice ?? 0n
			const budgetCost = gasLimit * priceForBudget
			const worstCaseWei = gasLimit * priceForBudget + req.value
			let balance: bigint
			try {
				balance = await ctx.provider.getBalance(from)
			} catch (e) {
				const failure = new SignerError(ErrorCode.UPSTREAM, `balance read failed: ${errorMessage(e)}`)
				if (req.clReservation || req.clWithdrawBatchCount !== undefined || req.clRequestFingerprint) throw this.clSigningFailure(failure, from, 'balance-read')
				throw failure
			}
			// The observer sees the balance this signing read found, before the worst-case check. Its failure is contained and never blocks the payment.
			try {
				this.balanceObserver?.(req.chainId, from, balance)
			} catch {
				// Observation only: a failing observer leaves the payment as it was.
			}
			if (balance < worstCaseWei) {
				const reason = `skip: balance ${balance} below worst-case gas ${worstCaseWei} (gasLimit ${gasLimit} * gasPrice ${priceForBudget} + value ${req.value})`
				this.audit.write({
					event: 'tx.skip',
					client: req.client,
					array: req.array,
					chainId: req.chainId,
					from,
					to: getAddress(req.to),
					reason,
					balanceWei: balance.toString(),
					worstCaseWei: worstCaseWei.toString(),
					gasLimit: gasLimit.toString(),
					gasPrice: priceForBudget.toString(),
					value: req.value.toString(),
				})
				this.alerter.send('warn', `gas-skip:${from}`, reason)
				throw new SignerError(ErrorCode.RATE_LIMITED, reason, { preSignWallet: from, clFailureKind: 'INSUFFICIENT_BALANCE' })
			}
			let budgetHeld = 0n
			if (req.dailyBudgetWei !== undefined) {
				const block = this.reserveOrExplain(req.chainId, from, budgetCost, req.dailyBudgetWei)
				if (block) {
					this.alerter.send('warn', `budget:${req.chainId}:${from}`, `${block} for ${req.array} ${from}`)
					throw new SignerError(ErrorCode.RATE_LIMITED, block, { preSignWallet: from, clFailureKind: 'BUDGET' })
				}
				budgetHeld = budgetCost
			}
			try {
				const rec = await this.withLock(st, async () => {
					const fixedPoolGrant = req.chainId === PM_REWARD_LIB_CHAIN && from === this.rewardLibFrom && req.method === 'clPool.addRedeemAdmin'
					if (req.chainId === PM_REWARD_LIB_CHAIN && from === this.rewardLibFrom &&
						(req.method === 'clPool.addRedeemAdmin' || this.pendingRewardLib() || this.rewardLibMayHaveStarted() ||
							this.pendingRewardLib(PM_VDR_IMPLEMENTATION_OPERATION) || this.rewardLibMayHaveStarted(PM_VDR_IMPLEMENTATION_OPERATION) ||
							this.pendingRewardLib(PM_VDR_UPGRADE_OPERATION) || this.rewardLibMayHaveStarted(PM_VDR_UPGRADE_OPERATION))) {
						st.next = await this.requirePoolGrantNonce(ctx, req, from, st, work)
					}
					if (req.expectedNonce !== undefined) {
						if (!Number.isSafeInteger(req.expectedNonce) || req.expectedNonce < 0) throw new SignerError(ErrorCode.INVALID_PARAMS, 'expected nonce is invalid')
						const pendingNonce = await ctx.provider.getTransactionCount(from, 'pending')
						if (pendingNonce !== req.expectedNonce || (st.next !== null && st.next !== req.expectedNonce)) {
							throw new SignerError(ErrorCode.UPSTREAM, 'PM nonce changed after Lab initial-Gas preflight; refusing to sign')
						}
						if (st.floor > req.expectedNonce) {
							throw new SignerError(ErrorCode.UPSTREAM, 'PM journal nonce floor is newer than Lab initial-Gas preflight; refusing to sign')
						}
						st.next = pendingNonce
					} else if (st.next === null) {
						try { st.next = await ctx.provider.getTransactionCount(from, 'pending') }
						catch (error) {
							if (req.clReservation || req.clWithdrawBatchCount !== undefined || req.clRequestFingerprint) {
								throw this.clSigningFailure(new SignerError(ErrorCode.UPSTREAM, `nonce read failed: ${errorMessage(error)}`), from, 'nonce-read')
							}
							throw error
						}
					}
					if (st.next < st.floor) st.next = st.floor
					const nonce = st.next
					const tx = Transaction.from({
						type: fees.type,
						chainId: req.chainId,
						nonce,
						to: req.to,
						data: req.data,
						value: req.value,
						gasLimit,
						...(fees.type === 2
							? { maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas }
							: { gasPrice: fees.gasPrice }),
					})
					try { await this.checkClStop(req) }
					catch (error) {
						if (!req.clRequestFingerprint && !req.clReservation) throw error
						const original = error instanceof SignerError ? error : new SignerError(ErrorCode.POLICY_DENIED,errorMessage(error),{ reason:'stop',clFailureKind:'STOP' })
						const data = original.data && typeof original.data === 'object' ? original.data as Record<string,unknown> : {}
						throw new SignerError(original.code,original.message,{ ...data,clPreSignStop:true })
					}
					this.assertNoDurableGasRefusal(req)
					if (fixedPoolGrant) await this.confirmPoolNonce(ctx.provider, from, nonce)
					const persistSigned = (): TxRecord => {
						// This synchronous callback runs after the effect metadata lock and immediately before any signing-state mutation.
					this.assertNoDurableGasRefusal(req)
						if (req.clReservation) {
							if (!work || !this.clAdmission || !this.clJournalTrusted) {
								throw new SignerError(ErrorCode.UPSTREAM, 'CL signing journal or scope is unavailable')
							}
							this.clAdmission.beginSigning(req.clReservation, from, nonce)
						}
						attempt?.beginSigning()
						st.next = nonce + 1
						const raw = this.keyring.signTransaction(from, tx)
						const hash = Transaction.from(raw).hash!
						const now = new Date().toISOString()
						const signed: TxRecord = {
							id: `${req.chainId}:${from.toLowerCase()}:${nonce}`,
							idempotencyKey: req.idempotencyKey,
							clReservation: req.clReservation,
							client: req.client,
							array: req.array,
							chainId: req.chainId,
							from,
							to: getAddress(req.to),
							data: req.data,
							value: req.value.toString(),
							nonce,
							gasLimit: gasLimit.toString(),
							type: fees.type,
							gasPrice: fees.gasPrice?.toString(),
							maxFeePerGas: fees.maxFeePerGas?.toString(),
							maxPriorityFeePerGas: fees.maxPriorityFeePerGas?.toString(),
							hash,
							hashes: [hash],
							requestHash: requestFingerprint(req),
							raw,
							status: 'sent',
							resends: 0,
							createdAt: now,
							updatedAt: now,
							lastSentAt: Date.now(),
							budgetWei: req.dailyBudgetWei !== undefined ? budgetCost.toString() : undefined,
							feeCapWei: req.maxGasPriceWei?.toString(),
							dailyBudgetWei: req.dailyBudgetWei?.toString(),
							method: req.method,
							skipPostSignCheck: req.skipPostSignCheck,
						}
						st.inflight.delete(reservation)
						reserved = false
						st.inflight.add(signed.id)
						try {
							this.save(signed)
						} catch (err) {
							st.inflight.delete(signed.id); this.notifyInflightRelease(req.chainId, from)
							if (!req.clReservation && !attempt) st.next = nonce
							throw err
						}
						budgetHeld = 0n
						if (req.clReservation) this.clAdmission!.recordSigned(req.clReservation, from, nonce, hash)
						return signed
					}
					const seal = () => this.walletSigning ? this.walletSigning(req.array,from,persistSigned) : persistSigned()
					const signed = work ? await work.effect(`tx:${req.chainId}:${from.toLowerCase()}:${nonce}`,seal) : seal()
					await this.notifyPostSign(req.client, from, signed.skipPostSignCheck === true)
					await this.broadcastOrRecover(ctx, st, signed, work)
					// Broadcast accepted: the successful send clears the parent's lastFailure.
					if (req.clReservation) this.clAdmission!.clearLastFailure(req.clReservation)
					return signed
				})
				this.audit.write({
					event: 'tx.sent',
					client: req.client,
					array: req.array,
					chainId: req.chainId,
					from,
					to: rec.to,
					method: req.method,
					args: req.args,
					nonce: rec.nonce,
					gasLimit: rec.gasLimit,
					hash: rec.hash,
					idempotencyKey: req.idempotencyKey,
				})
				return summary(rec)
			} finally {
				if (budgetHeld !== 0n) this.releaseSpend(req.chainId, from, budgetHeld)
			}
		} finally {
			if (reserved) { st.inflight.delete(reservation); this.notifyInflightRelease(req.chainId, from) }
		}
	}

	/**
	 * A JSON-RPC error does not prove the node dropped the tx. already known, nonce too low,
	 * and gateway failures keep the saved task. The nonce is reused only after the hash is
	 * absent, the account nonce is still available, the error is a definite refusal, and no
	 * later task holds a higher nonce.
	 */
	private async broadcastOrRecover(ctx: ChainCtx, st: AddrState, rec: TxRecord, work?: ScopeWork): Promise<void> {
		const first = work ? await work.effect('tx:' + rec.id, () => this.broadcastOnce(ctx, rec), (result) => result !== 'keep') :
			await this.broadcastOnce(ctx, rec)
		if (first === 'accepted') return
		if (first === 'absent-reject') {
			if (rec.clReservation || isClWithdrawBatchCall(rec.chainId, rec.to, rec.data)) {
				throw new SignerError(ErrorCode.UPSTREAM, 'CL signed transaction remains reserved after broadcast rejection', { clFailureKind: 'BROADCAST_REJECTED' })
			}
			this.abandonRejected(st, rec)
			throw new SignerError(ErrorCode.UPSTREAM, 'broadcast rejected')
		}
		if (work) throw new SignerError(ErrorCode.UPSTREAM, 'CL broadcast outcome is unknown')
		const second = await this.broadcastOnce(ctx, rec)
		if (second === 'accepted') return
		// The first attempt was already uncertain. A later miss or insufficient funds
		// does not prove the earlier broadcast was dropped.
		throw new SignerError(ErrorCode.UPSTREAM, 'broadcast uncertain')
	}

	private async checkClStop(request: Pick<SendRequest, 'client' | 'array' | 'chainId' | 'to' | 'idempotencyKey' | 'method' | 'clReservation' | 'data'>): Promise<void> {
		// A batch withdraw is checked at signing and again at broadcast, like a settlement.
		if (!request.clReservation && request.method !== 'clPool.addRedeemAdmin' && !isClWithdrawBatchCall(request.chainId, request.to, request.data)) return
		if (!this.openClStop) throw new SignerError(ErrorCode.POLICY_DENIED, 'CL STOP observation unavailable',{ reason:'stop',clFailureKind:'STOP' })
		const lease = this.openClStop(request)
		try { await lease.recheck() }
		finally { lease.close() }
	}

	private async broadcastOnce(ctx: ChainCtx, rec: TxRecord): Promise<'accepted' | 'absent-reject' | 'keep'> {
		await this.checkClStop(rec)
		this.verifyPreviousTransaction(rec)
		try {
			await ctx.provider.broadcastTransaction(rec.raw)
			return 'accepted'
		} catch (e) {
			if (rpcText(e).includes('already known')) return 'accepted'
			const seen = await this.reconcileNonce(ctx, rec)
			if (seen === 'ours') return 'accepted'
			if (seen === 'absent' && isDefiniteReject(e)) {
				if (rpcText(e).includes('insufficient funds')) {
					this.alerter.send('warn', `funds:${rec.from}`, `broadcast rejected: insufficient funds for ${rec.from}`)
				}
				return 'absent-reject'
			}
			return 'keep'
		}
	}

	/**
	 * After latest nonce moves and none of our receipts are visible: original hash,
	 * a later hash we signed, an unidentified occupant, or an RPC lookup that failed.
	 * A failed lookup does not become "other".
	 */
	private async identifyNonce(ctx: ChainCtx, rec: TxRecord): Promise<'original' | 'replacement' | 'other' | 'unknown'> {
		if (rec.hashes.length === 0) return 'unknown'
		let missing = 0
		for (let i = 0; i < rec.hashes.length; i++) {
			try {
				const tx = await ctx.provider.getTransaction(rec.hashes[i]!)
				if (tx) return i === 0 ? 'original' : 'replacement'
				missing++
			} catch {
				return 'unknown'
			}
		}
		return missing === rec.hashes.length ? 'other' : 'unknown'
	}

	/**
	 * The stuck identification of a record whose nonce the account has used. Shared by the batch replay and the generic path, and run before either
	 * replays. Returns true when the nonce is taken, so the caller must not replay. When no known transaction holds the nonce, a receipt of the record's
	 * own hashes that passes the track checks settles it; otherwise the record is STUCK, including when a receipt is visible but does not match the record.
	 */
	private async markStuckIfNonceTaken(ctx: ChainCtx, rec: TxRecord): Promise<boolean> {
		const latest = await ctx.provider.getTransactionCount(rec.from, 'latest')
		if (latest <= rec.nonce) return false
		const who = await this.identifyNonce(ctx, rec)
		if (who === 'original' || who === 'replacement' || who === 'unknown') return true
		// A node that is behind, or has pruned its transaction index, can report a mined transaction as absent. A receipt that passes the track checks
		// settles the record, so no STUCK mark is made. A receipt that fails them does not settle it: the record becomes STUCK, and it is never resent.
		const receipt = await this.ownReceipt(ctx, rec)
		if (receipt === 'settles') return true
		const mismatch = receipt === 'mismatch'
		const updated: TxRecord = { ...rec, status: 'stuck', updatedAt: new Date().toISOString() }
		this.state(rec.chainId, rec.from).inflight.delete(rec.id)
		this.state(rec.chainId, rec.from).next = null
		try {
			this.save(updated)
		} finally {
			// STUCK is not a terminal status, so onTerminal does not hear it. The in-flight count fell, so the completion waiters are told, even when the save throws.
			this.notifyInflightRelease(rec.chainId, rec.from)
		}
		this.audit.write({ event: 'tx.stuck', client: rec.client, array: rec.array, chainId: rec.chainId, from: rec.from, nonce: rec.nonce, hash: rec.hash, reason: mismatch ? 'receipt does not match the record' : 'unidentified nonce occupant' })
		if (mismatch) this.alerter.send('critical', `receipt:${rec.id}`, `receipt of ${rec.id} does not match its record (nonce ${rec.nonce} of ${rec.from}); the record is STUCK and is not resent`)
		else this.alerter.send('critical', `replaced:${rec.id}`, `nonce ${rec.nonce} of ${rec.from} was consumed by a transaction that is not this task`)
		return true
	}

	/**
	 * The receipts of the record's own hashes, read as track reads them. 'settles': one passes the track checks. 'mismatch': a receipt exists but fails
	 * them, so it cannot settle the record. 'none': no receipt. A failed read settles, so an unknown answer never becomes STUCK.
	 */
	private async ownReceipt(ctx: ChainCtx, rec: TxRecord): Promise<'settles' | 'mismatch' | 'none'> {
		let found: 'mismatch' | 'none' = 'none'
		for (const hash of rec.hashes) {
			let receipt: TransactionReceipt | null
			try {
				receipt = await ctx.provider.getTransactionReceipt(hash)
			} catch {
				return 'settles'
			}
			if (!receipt) continue
			if (receiptPassesChecks(rec, hash, receipt)) return 'settles'
			found = 'mismatch'
		}
		return found
	}

	/** ours: this hash is in the pool or a block. nonce-used: the account nonce moved on. absent: still free. */
	private async reconcileNonce(ctx: ChainCtx, rec: TxRecord): Promise<'ours' | 'nonce-used' | 'absent' | 'unknown'> {
		try {
			const tx = await ctx.provider.getTransaction(rec.hash)
			if (tx) return 'ours'
		} catch {
			return 'unknown'
		}
		try {
			const pending = await ctx.provider.getTransactionCount(rec.from, 'pending')
			const latest = await ctx.provider.getTransactionCount(rec.from, 'latest')
			if (pending > rec.nonce || latest > rec.nonce) return 'nonce-used'
			return 'absent'
		} catch {
			return 'unknown'
		}
	}

	/** The node refused this raw. Free the tip nonce so the next send is not stuck behind it. */
	private abandonRejected(st: AddrState, rec: TxRecord): void {
		this.releaseCounted(rec)
		st.inflight.delete(rec.id)
		const higher = [...this.records.values()].some(
			(row) => row.id !== rec.id && row.status === 'sent' && row.chainId === rec.chainId && row.from.toLowerCase() === rec.from.toLowerCase() && row.nonce > rec.nonce,
		)
		if (!higher && st.next === rec.nonce + 1) st.next = rec.nonce
		this.save({
			...rec,
			status: 'rejected',
			budgetWei: '0',
			updatedAt: new Date().toISOString(),
		})
	}

	private async reserveKey(req: SendRequest, reservation: string): Promise<string> {
		const candidates = req.candidates.map((a) => getAddress(a))
		for (const candidate of candidates) this.requireWalletOwner(req.array,candidate,false)
		if (candidates.length === 0) throw new SignerError(ErrorCode.POLICY_DENIED, 'no keys in array')
		let pool = candidates
		if (req.from) {
			const want = getAddress(req.from)
			if (!candidates.includes(want)) throw new SignerError(ErrorCode.POLICY_DENIED, `from ${want} is not in ${req.array}`)
			pool = [want]
		}
		const max = Math.max(1, req.maxInflightPerKey)
		const deadline = Date.now() + this.keyWaitMs
		for (;;) {
			let best: string | undefined
			let bestN = Infinity
			for (const a of pool) {
				if (req.clReservation && this.clAdmission?.walletHasUncertainClaim(a)) continue
				const inflight = this.state(req.chainId, a).inflight
				const n = a === this.rewardLibFrom && isFixedClPoolGrant(req, a, VDR_PROXY)
					? [...inflight].filter((id) => ![this.poolTerminals.rewardLib, this.poolTerminals.implementation, this.poolTerminals.upgrade]
						.some(({ nonce }) => id === `${req.chainId}:${a.toLowerCase()}:${nonce}`)).length
					: inflight.size
				if (n < max && n < bestN) {
					best = a
					bestN = n
				}
			}
			if (best) {
				this.state(req.chainId, best).inflight.add(reservation)
				return best
			}
			if (Date.now() >= deadline) throw new SignerError(ErrorCode.NO_IDLE_KEY, `all keys of ${req.array} busy`)
			await sleep(200)
		}
	}

	private clSigningFailure(error: unknown, wallet: string, stage: string): SignerError {
		const original = error instanceof SignerError ? error : new SignerError(ErrorCode.UPSTREAM, errorMessage(error))
		const data = original.data && typeof original.data === 'object' ? original.data as Record<string, unknown> : {}
		return new SignerError(original.code, original.message, { ...data, clLastFailure: true, clFailureKind: 'O1', clFailureStage: stage, wallet })
	}

	private canCloseClWithdrawGasDuringAttempt(req: SendRequest): boolean {
		const key = req.idempotencyKey
		if (!key || !this.clJournalTrusted) return false
		return !this.get({ client:req.client,idempotencyKey:key }) && !this.clTicketForPayment(req.client,key)
	}

	private async simulateClWithdrawGasComparison(ctx: ChainCtx, req: SendRequest, from: string, ceiling: bigint, attempt: object): Promise<'simulation-completed' | 'resume-original-simulation'> {
		// This probe is evidence gathering only. Every non-conclusive branch resumes the ordinary
		// signing simulation with the original key; probe failures are not payment failures.
		if (!attempt || typeof attempt !== 'object' || ceiling <= 0n || req.maxGas !== ceiling || !req.clRequestFingerprint || !req.idempotencyKey ||
			typeof req.clWithdrawBatchCount !== 'number' || req.clWithdrawBatchCount <= 1) return 'resume-original-simulation'
		let snapshot
		try { snapshot = await ctx.provider.getBlock('latest') } catch { return 'resume-original-simulation' }
		if (!snapshot || !Number.isSafeInteger(snapshot.number) || snapshot.number < 0 || typeof snapshot.hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(snapshot.hash)) return 'resume-original-simulation'
		const blockRef = { blockHash: snapshot.hash, requireCanonical: true }
		const baseRequest = () => ({ from: getAddress(from), to: getAddress(req.to), data: req.data, value: toQuantity(req.value) })
		let estimateResult: unknown
		try { estimateResult = await ctx.provider.send('eth_estimateGas', [baseRequest(), blockRef]) } catch { return 'resume-original-simulation' }
		if (!validRpcQuantity(estimateResult)) return 'resume-original-simulation'
		const estimate = BigInt(estimateResult)
		if (estimate <= 0n || estimate <= ceiling) return 'resume-original-simulation'

		const cappedRequest = { ...baseRequest(), gas: toQuantity(ceiling) }
		let cappedResult: unknown
		let cappedError: unknown
		try { cappedResult = await ctx.provider.send('eth_call', [cappedRequest, blockRef]) } catch (error) { cappedError = error }
		if (cappedError === undefined) return validEthCallResult(cappedResult) ? 'simulation-completed' : 'resume-original-simulation'
		const revertData = withdrawalRevertData(cappedError)
		if ((revertData !== 'absent' && revertData !== 'empty') || !withdrawalHasStructuredExecutionFailure(cappedError)) return 'resume-original-simulation'

		const base = estimate > ceiling ? estimate : ceiling
		const higher = base + (base > 50_000n ? base / 2n : 50_001n)
		if (higher <= ceiling) return 'resume-original-simulation'
		let higherResult: unknown
		try { higherResult = await ctx.provider.send('eth_call', [{ ...baseRequest(), gas: toQuantity(higher) }, blockRef]) }
		catch { return 'resume-original-simulation' }
		if (!validEthCallResult(higherResult) || !this.canCloseClWithdrawGasDuringAttempt(req)) return 'resume-original-simulation'
		const evidence: VerifiedClWithdrawGasRefusal = Object.freeze({
			client: req.client, paymentKey: req.idempotencyKey, requestFingerprint: req.clRequestFingerprint,
			rowCount: req.clWithdrawBatchCount,
		})
		const refusalData: Record<string,unknown> = {
			reason: 'gas_limit_exceeded', gasLimitRefusal: true, paymentKey: req.idempotencyKey,
			requestFingerprint: req.clRequestFingerprint, cappedRevertData: revertData === 'empty' ? '0x' : undefined, estimate: estimateResult,
		}
		const refusal = new SignerError(ErrorCode.POLICY_DENIED, 'CL batch exceeds the policy gas limit; submit smaller batches', refusalData)
		clWithdrawGasRefusals.set(refusal,{ evidence,request:req,attempt })
		throw refusal
	}

	private async simulate(ctx: ChainCtx, tx: TransactionRequest): Promise<void> {
		try {
			await ctx.provider.call(tx)
		} catch (e) {
			const err = e as { code?: string; data?: string; reason?: string }
			if (err.code === 'CALL_EXCEPTION') {
				throw new SignerError(ErrorCode.EXECUTION_REVERTED, `simulation reverted: ${errorMessage(e)}`, { data: err.data })
			}
			throw new SignerError(ErrorCode.UPSTREAM, `simulation failed: ${errorMessage(e)}`)
		}
	}

	private async fees(
		ctx: ChainCtx,
		cap?: bigint,
		fixed?: { baseFeePerGas: bigint; maxPriorityFeePerGas: bigint; maxFeePerGas: bigint },
	): Promise<{ type: number; gasPrice?: bigint; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint }> {
		if (fixed) {
			if (cap === undefined || fixed.maxFeePerGas > cap || fixed.baseFeePerGas + fixed.maxPriorityFeePerGas > fixed.maxFeePerGas) throw new SignerError(ErrorCode.GAS_PRICE_TOO_HIGH, 'fixed EIP-1559 fee is incompatible with canonical base fee or configured cap')
			return { type: 2, maxFeePerGas: fixed.maxFeePerGas, maxPriorityFeePerGas: fixed.maxPriorityFeePerGas }
		}
		let fee
		try {
			fee = await ctx.provider.getFeeData()
		} catch (e) {
			throw new SignerError(ErrorCode.UPSTREAM, `fee data: ${errorMessage(e)}`)
		}
		const market = fee.gasPrice ?? fee.maxFeePerGas ?? 0n
		if (cap !== undefined && market > cap) {
			throw new SignerError(ErrorCode.GAS_PRICE_TOO_HIGH, `gas price ${market} above cap ${cap}`)
		}
		if (fee.maxFeePerGas != null && fee.maxPriorityFeePerGas != null) {
			let maxFee = fee.maxFeePerGas
			if (cap !== undefined && maxFee > cap) maxFee = cap
			const prio = fee.maxPriorityFeePerGas > maxFee ? maxFee : fee.maxPriorityFeePerGas
			return { type: 2, maxFeePerGas: maxFee, maxPriorityFeePerGas: prio }
		}
		return { type: 0, gasPrice: market }
	}

	private async tick(): Promise<void> {
		if (this.ticking) return
		this.ticking = true
		try {
			for (const rec of [...this.records.values()]) {
				if (rec.status !== 'sent') continue
				const ticket = rec.idempotencyKey ? this.clTicketForPayment(rec.client, rec.idempotencyKey) : undefined
				const tracked = ticket ? this.withKeyLock(idempotencyScopeId(ticket.client, ticket.paymentKey), async () => {
					const current = this.records.get(rec.id)
					if (current?.status === 'sent') await this.track(current, ticket)
				}) : this.track(rec)
				await tracked.catch((e: unknown) => {
					process.stderr.write(`[tx] track ${rec.id}: ${errorMessage(e)}\n`)
				})
			}
		} finally {
			this.ticking = false
		}
	}

	private async track(rec: TxRecord, ticket?: ClTicket): Promise<void> {
		const ctx = this.chains.get(rec.chainId)
		if (!ctx) return
		for (const h of rec.hashes) {
			const r = await ctx.provider.getTransactionReceipt(h)
			if (!r) continue
			if (!receiptPassesChecks(rec, h, r)) continue
			if (isClWithdrawBatchCall(rec.chainId, rec.to, rec.data)) {
				// A batch receipt is terminal only once its canonical block is finalized, so the wallet stays busy until then.
				const finalized = await ctx.provider.getBlock('finalized')
				if (!finalized || r.blockNumber > finalized.number) return
				const canonical = await ctx.provider.getBlock(r.blockNumber)
				if (!canonical || canonical.number !== r.blockNumber || canonical.hash !== r.blockHash) return
			}
			if (rec.clReservation && (r.status === 1 || rec.clReservation.childId)) {
				// Keep the reservation until this exact canonical receipt is finalized.
				const finalized = await ctx.provider.getBlock('finalized')
				if (!finalized || r.blockNumber > finalized.number) return
				const canonical = await ctx.provider.getBlock(r.blockNumber)
				if (!canonical || canonical.number !== r.blockNumber || canonical.hash !== r.blockHash || !this.clAdmission || !this.clJournalTrusted) return
				if (r.status === 0) this.clAdmission.recordChildReverted(rec.clReservation,rec.from,rec.nonce,h)
				else if (rec.clReservation.childId) {
					const payees = this.clAdmission.childPayees(rec.clReservation)
					const logs = isGuardedClSettlement(rec.data) ? r.logs.filter((log) =>
						!log.removed && log.transactionHash === h && log.blockNumber === r.blockNumber && log.blockHash === r.blockHash) : r.logs
					const proven = clReceiptPaymentKeys(rec.to,rec.data,logs,new Map(payees.map((row) => [row.eventKey,row.beneficiary])))
					const skipped = clReceiptSkippedKeys(rec.to,rec.data,logs)
					this.clAdmission.recordChildPayments(rec.clReservation,rec.from,rec.nonce,h,proven ?? [],skipped,rec.data)
					if (!proven?.length && !skipped.length) this.audit.write({ event: 'cl.receipt.payment_unproven', client: rec.client, hash: h })
				}
				else if (clReceiptMatches(rec.to, rec.data, r.logs)) this.clAdmission.recordPaid(rec.clReservation, rec.from, rec.nonce, h)
				else this.audit.write({ event: 'cl.receipt.payment_unproven', client: rec.client, hash: h })
			}
			const fee = r.gasUsed * (r.gasPrice ?? 0n)
			this.releaseCounted(rec)
			this.addSpend(rec.chainId, rec.from, fee)
			const updated: TxRecord = {
				...rec,
				hash: h,
				status: r.status === 1 ? 'mined' : 'reverted',
				blockNumber: r.blockNumber,
				gasUsed: r.gasUsed.toString(),
				feeWei: fee.toString(),
				budgetWei: fee.toString(),
				updatedAt: new Date().toISOString(),
			}
			this.state(rec.chainId, rec.from).inflight.delete(rec.id)
			this.save(updated)
			if (updated.status === 'reverted') this.noteClWithdrawFailure(updated, h, false)
			this.refreshUnpriced(rec.chainId, rec.from)
			this.audit.write({ event: `tx.${updated.status}`, client: rec.client, array: rec.array, chainId: rec.chainId, from: rec.from, hash: h, nonce: rec.nonce, gasUsed: updated.gasUsed, blockNumber: r.blockNumber })
			return
		}
		if (this.isClCancellationCandidate(rec)) {
			if (this.clStop) await this.clStop.withWork(clTxScope(rec), (work) => this.trackClCancellation(ctx, rec, work, ticket))
			return
		}
		if (this.clStop) await this.clStop.withWork(clTxScope(rec), (work) => this.trackAfterReceipt(ctx, rec, work, ticket))
		else await this.trackAfterReceipt(ctx, rec, undefined, ticket)
	}

	private isClCancellationCandidate(rec: TxRecord): boolean {
		return isClWithdrawBatchCall(rec.chainId, rec.to, rec.data) ||
			(this.protectedClSettlements && isGuardedClSettlement(rec.data) && rec.clReservation !== undefined)
	}

	private async trackClCancellation(ctx: ChainCtx, rec: TxRecord, work?: ScopeWork, ticket?: ClTicket): Promise<void> {
		if (!work || !this.keyring.unlocked || !this.clJournalTrusted) return
		if (rec.clReservation && (!this.clAdmission || !isGuardedClSettlement(rec.data))) return
		if (this.records.get(rec.id) !== rec) return
		this.verifyPreviousTransaction(rec)

		if (rec.cancel) {
			let cancelTx: Transaction
			try { cancelTx = Transaction.from(rec.cancel.raw) }
			catch { this.alerter.send('critical', `cl-cancel-journal:${rec.id}`, 'CL cancellation journal raw is invalid; the signed record remains reserved'); return }
			if (cancelTx.hash !== rec.cancel.hash || cancelTx.from !== getAddress(rec.from) || cancelTx.to !== getAddress(rec.from) ||
				cancelTx.value !== 0n || cancelTx.data !== '0x' || cancelTx.nonce !== rec.nonce || cancelTx.chainId !== BigInt(rec.chainId)) {
				this.alerter.send('critical', `cl-cancel-journal:${rec.id}`, 'CL cancellation does not match its wallet, nonce, or zero-value self-transfer; the record remains reserved')
				return
			}
			const receipt = await ctx.provider.getTransactionReceipt(rec.cancel.hash).catch(() => null)
			if (receipt) {
				if (receipt.hash.toLowerCase() !== rec.cancel.hash.toLowerCase() || receipt.from.toLowerCase() !== rec.from.toLowerCase() || receipt.to?.toLowerCase() !== rec.from.toLowerCase()) {
					this.alerter.send('critical', `cl-cancel-receipt:${rec.id}`, 'CL cancellation receipt does not match its signed zero-value transaction; the record remains STUCK')
					return
				}
				const finalized = await ctx.provider.getBlock('finalized').catch(() => null)
				if (!finalized || receipt.blockNumber > finalized.number) return
				const canonical = await ctx.provider.getBlock(receipt.blockNumber).catch(() => null)
				if (!canonical || canonical.number !== receipt.blockNumber || canonical.hash !== receipt.blockHash) return
				if (receipt.status !== 1) {
					this.alerter.send('critical', `cl-cancel-reverted:${rec.id}`, 'CL zero-value cancellation was finalized as reverted; the original record remains STUCK')
					return
				}
				this.finishClCancellation(rec, receipt)
				return
			}
			const latest = await ctx.provider.getTransactionCount(rec.from, 'latest').catch(() => rec.nonce)
			if (latest > rec.nonce) {
				this.alerter.send('critical', `cl-cancel-unproven:${rec.id}`, 'CL nonce advanced without a verifiable finalized cancellation; the original record remains STUCK')
				await this.markStuckIfNonceTaken(ctx, rec)
				return
			}
			if (Date.now() - rec.cancel.lastSentAt < ctx.cfg.resendAfterMs) return
			await this.checkClStop(rec)
			const replay = { ...rec, cancel: { ...rec.cancel, lastSentAt: Date.now() }, updatedAt: new Date().toISOString() }
			this.save(replay)
			await this.broadcastClCancel(ctx, replay, work)
			return
		}

		const age = Date.now() - Date.parse(rec.createdAt)
		if (!Number.isFinite(age)) return
		if (age < 60_000) {
			if (Date.now() - rec.lastSentAt < ctx.cfg.resendAfterMs || await this.markStuckIfNonceTaken(ctx, rec)) return
			await this.checkClStop(rec)
			if (rec.clReservation) this.clAdmission!.recordSigned(rec.clReservation, rec.from, rec.nonce, rec.hash)
			const replay = { ...rec, lastSentAt: Date.now(), updatedAt: new Date().toISOString() }
			this.save(replay)
			try {
				await work.effect('cl-payment-replay:' + rec.id, async () => {
					try { await ctx.provider.broadcastTransaction(rec.raw) }
					catch (error) { if (!rpcText(error).includes('already known')) throw error }
				})
			} catch (error) {
				this.audit.write({ event: 'tx.cl_payment.replay_wait', client: rec.client, nonce: rec.nonce, id: rec.id, reason: errorMessage(error) })
			}
			return
		}
		const originalReceipt = await this.ownReceipt(ctx, rec)
		if (originalReceipt !== 'none') {
			if (originalReceipt === 'mismatch') await this.markStuckIfNonceTaken(ctx, rec)
			return
		}
		const latest = await ctx.provider.getTransactionCount(rec.from, 'latest').catch(() => rec.nonce)
		if (latest > rec.nonce) {
			await this.markStuckIfNonceTaken(ctx, rec)
			return
		}
		await this.checkClStop(rec)
		if (ticket && [...ticket.attempts.values()].some((state) => state === 'open' || state === 'signing')) return
		const fee = await this.fees(ctx)
		const gasLimit = 21_000n
		const oldPrice = rec.type === 2 ? BigInt(rec.maxFeePerGas ?? '0') : BigInt(rec.gasPrice ?? '0')
		const market = fee.maxFeePerGas ?? fee.gasPrice ?? 0n
		let maxFee: bigint | undefined
		let priority: bigint | undefined
		let gasPrice: bigint | undefined
		if (rec.type === 2) {
			maxFee = market > cappedBump(oldPrice) ? market : cappedBump(oldPrice)
			const oldPriority = BigInt(rec.maxPriorityFeePerGas ?? '0')
			priority = fee.maxPriorityFeePerGas !== undefined && fee.maxPriorityFeePerGas > cappedBump(oldPriority)
				? fee.maxPriorityFeePerGas : cappedBump(oldPriority)
			if (priority > maxFee) maxFee = priority
		} else {
			const oldGas = BigInt(rec.gasPrice ?? '0')
			gasPrice = market > cappedBump(oldGas) ? market : cappedBump(oldGas)
		}
		const unitPrice = maxFee ?? gasPrice ?? 0n
		if (unitPrice <= 0n) {
			this.alerter.send('warn', `cl-cancel-fee:${rec.id}`, 'CL cancellation waits because no usable gas price is available')
			return
		}
		const reserveCost = gasLimit * unitPrice
		const originalHold = journalReservationWei(rec)
		if (rec.dailyBudgetWei !== undefined) {
			if (originalHold === 'unknown') {
				this.alerter.send('warn', `cl-cancel-budget:${rec.id}`, 'CL cancellation waits because the original daily-budget reservation is unknown')
				return
			}
			const additional = reserveCost > originalHold ? reserveCost - originalHold : 0n
			if (additional && !this.tryReserve(rec.chainId, rec.from, additional, BigInt(rec.dailyBudgetWei))) {
				this.audit.write({ event: 'tx.cl_cancel.budget', client: rec.client, from: rec.from, nonce: rec.nonce, id: rec.id })
				this.alerter.send('warn', `cl-cancel-budget:${rec.id}`, `CL cancellation waits because the daily gas budget is reached for ${rec.from}`)
				return
			}
		}
		const tx = Transaction.from({
			type: rec.type, chainId: rec.chainId, nonce: rec.nonce, to: rec.from, data: '0x', value: 0n, gasLimit,
			...(rec.type === 2 ? { maxFeePerGas: maxFee!, maxPriorityFeePerGas: priority! } : { gasPrice: gasPrice! }),
		})
		await this.checkClStop(rec)
		let persisted = false
		let signed: TxRecord
		try {
			signed = await work.effect('cl-cancel-sign:' + rec.id, () => {
				this.requireWalletOwner(rec.array, rec.from, true)
				const raw = this.walletSigning ? this.walletSigning(rec.array, rec.from, () => this.keyring.signTransaction(rec.from, tx)) : this.keyring.signTransaction(rec.from, tx)
				const hash = Transaction.from(raw).hash!
				const cancel: CancelRecord = {
					hash, raw, createdAt: new Date().toISOString(), lastSentAt: Date.now(), gasLimit: gasLimit.toString(), type: rec.type,
					gasPrice: gasPrice?.toString(), maxFeePerGas: maxFee?.toString(), maxPriorityFeePerGas: priority?.toString(),
					budgetWei: rec.dailyBudgetWei !== undefined ? (reserveCost > (originalHold as bigint) ? reserveCost - (originalHold as bigint) : 0n).toString() : undefined,
				}
				const updated = { ...rec, cancel, updatedAt: new Date().toISOString() }
				this.save(updated)
				persisted = true
				return updated
			})
		} catch (error) {
			if (!persisted && rec.dailyBudgetWei !== undefined && originalHold !== 'unknown' && reserveCost > originalHold) this.releaseSpend(rec.chainId, rec.from, reserveCost - originalHold)
			throw error
		}
		await this.notifyPostSign(rec.client, rec.from, rec.skipPostSignCheck === true)
		await this.broadcastClCancel(ctx, signed, work)
	}

	private async broadcastClCancel(ctx: ChainCtx, rec: TxRecord, work: ScopeWork): Promise<void> {
		if (!rec.cancel) return
		await this.checkClStop(rec)
		try {
			await work.effect('cl-cancel-broadcast:' + rec.id, async () => {
				try { await ctx.provider.broadcastTransaction(rec.cancel!.raw) }
				catch (error) { if (!rpcText(error).includes('already known')) throw error }
			})
		} catch (error) {
			this.audit.write({ event: 'tx.cl_cancel.wait', client: rec.client, nonce: rec.nonce, id: rec.id, reason: errorMessage(error) })
		}
	}

	private finishClCancellation(rec: TxRecord, receipt: TransactionReceipt): void {
		if (!rec.cancel) return
		const actualFee = receipt.gasPrice === null || receipt.gasPrice === undefined ? undefined : receipt.gasUsed * receipt.gasPrice
		const oldHold = journalReservationWei({ ...rec, cancel: undefined })
		const cancelExtra = rec.cancel.budgetWei === undefined ? 0n : BigInt(rec.cancel.budgetWei)
		const updated: TxRecord = {
			...rec, status: 'cancelled', blockNumber: undefined, gasUsed: receipt.gasUsed.toString(),
			feeWei: actualFee?.toString(), budgetWei: actualFee?.toString() ?? (oldHold === 'unknown' ? undefined : (oldHold + cancelExtra).toString()),
			cancel: { ...rec.cancel, feeWei: actualFee?.toString() }, updatedAt: new Date().toISOString(),
		}
		this.save(updated)
		if (actualFee !== undefined) {
			if (oldHold !== 'unknown' && oldHold > 0n) this.releaseSpend(rec.chainId, rec.from, oldHold)
			if (cancelExtra > 0n) this.releaseSpend(rec.chainId, rec.from, cancelExtra)
			this.addSpend(rec.chainId, rec.from, actualFee)
		}
		this.state(rec.chainId, rec.from).inflight.delete(rec.id)
		this.refreshUnpriced(rec.chainId, rec.from)
		if (rec.clReservation) this.clAdmission?.recordChildCancelled(rec.clReservation, rec.from, rec.nonce, rec.hash)
		else this.noteClWithdrawFailure(rec, rec.hash, true)
		this.notifyInflightRelease(rec.chainId, rec.from)
		this.audit.write({ event: 'tx.cancelled', client: rec.client, chainId: rec.chainId, from: rec.from, nonce: rec.nonce, paymentHash: rec.hash, cancelHash: rec.cancel.hash })
	}

	private noteClWithdrawFailure(rec: TxRecord, hash: string, cancelled: boolean): void {
		if (!isClWithdrawBatchCall(rec.chainId, rec.to, rec.data)) return
		const name = rec.client + '\n' + rec.idempotencyKey
		let failure = this.clWithdrawFailures.get(name)
		if (!failure) {
			failure = { hashes: [], cancelled: [] }
			this.clWithdrawFailures.set(name, failure)
			while (this.clWithdrawFailures.size > 512) this.clWithdrawFailures.delete(this.clWithdrawFailures.keys().next().value!)
		}
		if (!failure.hashes.includes(hash)) {
			failure.hashes.push(hash)
			if (failure.hashes.length > 10) {
				const removed = failure.hashes.shift()!
				failure.cancelled = failure.cancelled.filter((value) => value !== removed)
			}
		}
		if (cancelled && failure.hashes.includes(hash) && !failure.cancelled.includes(hash)) failure.cancelled.push(hash)
	}

	private async trackAfterReceipt(ctx: ChainCtx, rec: TxRecord, work?: ScopeWork, ticket?: ClTicket): Promise<void> {
		if (work && this.records.get(rec.id) !== rec) return
		const rebroadcast = async (raw: string) => {
			if (work) await work.effect('tx:' + rec.id, async () => {
				try { await ctx.provider.broadcastTransaction(raw) }
				catch (error) { if (!rpcText(error).includes('already known')) throw error }
			})
			else await ctx.provider.broadcastTransaction(raw).catch(() => undefined)
		}
		const age = Date.now() - rec.lastSentAt
		if (age < ctx.cfg.resendAfterMs) return
		if (this.ownsWallet) {
			if (!this.keyring.unlocked) return
			this.verifyPreviousTransaction(rec)
		}
		if (isClWithdrawBatchCall(rec.chainId, rec.to, rec.data)) {
			// cl.withdrawNativeBatch: only the durable original raw is rebroadcast, under the STOP check. No new nonce, no new price,
			// and never the generic resend below. Without a trusted journal and an unlocked keyring the record waits. The stuck check runs first
			// A nonce that another transaction took makes the record STUCK, and the replay never returns before that.
			if (await this.markStuckIfNonceTaken(ctx, rec)) return
			if (!this.keyring.unlocked || !this.clJournalTrusted || !work) return
			await this.checkClStop(rec)
			await rebroadcast(rec.raw)
			return
		}
		if (this.protectedClSettlements && isUnifiedClTarget(rec.chainId, rec.to, rec.data)) {
			if (!isGuardedClSettlement(rec.data) || !rec.clReservation || !this.clAdmission || !this.clJournalTrusted || !this.keyring.unlocked || !work) return
			// Only rebroadcast the durable original. A retry never signs a new nonce or reprices this payment.
			this.clAdmission.recordSigned(rec.clReservation, rec.from, rec.nonce, rec.hash)
			await this.checkClStop(rec)
			if (!work) return
			await rebroadcast(rec.raw)
			return
		}
		if (rec.method === 'clPool.addRedeemAdmin') {
			if (!this.keyring.unlocked || !this.clJournalTrusted) return
			await this.checkClStop(rec)
			if (!work) return
			await rebroadcast(rec.raw)
			return
		}
		if (await this.markStuckIfNonceTaken(ctx, rec)) return
		if (!this.keyring.unlocked) {
			// Receipt reads above are allowed while locked. Do not rebroadcast or reprice.
			if (age > ctx.cfg.resendAfterMs * (ctx.cfg.maxResends + 2)) {
				this.alerter.send('warn', `stuck:${rec.id}`, `${rec.array} tx nonce ${rec.nonce} pending for ${Math.round(age / 1000)}s`)
			}
			return
		}
		if (rec.resends >= ctx.cfg.maxResends) {
			// Keep the same signed tx. This is not a new task.
			await rebroadcast(rec.raw)
			if (age > ctx.cfg.resendAfterMs * (ctx.cfg.maxResends + 2)) {
				this.alerter.send('warn', `stuck:${rec.id}`, `${rec.array} tx nonce ${rec.nonce} pending for ${Math.round(age / 1000)}s`)
			}
			return
		}
		const cap = rec.feeCapWei !== undefined ? BigInt(rec.feeCapWei) : undefined
		const oldPrice = rec.type === 2 ? BigInt(rec.maxFeePerGas ?? '0') : BigInt(rec.gasPrice ?? '0')
		const nextPrice = cappedBump(oldPrice, cap)
		if (nextPrice <= oldPrice) {
			await rebroadcast(rec.raw)
			return
		}
		if (ticket && [...ticket.attempts.values()].some((state) => state === 'open' || state === 'signing')) return
		const gasLimit = BigInt(rec.gasLimit)
		const delta = gasLimit * (nextPrice - oldPrice)
		let deltaHeld = 0n
		if (rec.dailyBudgetWei !== undefined) {
			if (!this.tryReserve(rec.chainId, rec.from, delta, BigInt(rec.dailyBudgetWei))) {
				this.audit.write({ event: 'tx.resend.budget', client: rec.client, array: rec.array, from: rec.from, nonce: rec.nonce, id: rec.id })
				this.save({ ...rec, lastSentAt: Date.now(), updatedAt: new Date().toISOString() })
				return
			}
			deltaHeld = delta
		}
		const nextPriority = rec.type === 2 ? cappedBump(BigInt(rec.maxPriorityFeePerGas ?? '0'), nextPrice) : undefined
		const tx = Transaction.from({
			type: rec.type,
			chainId: rec.chainId,
			nonce: rec.nonce,
			to: rec.to,
			data: rec.data,
			value: BigInt(rec.value),
			gasLimit,
			...(rec.type === 2
				? { maxFeePerGas: nextPrice, maxPriorityFeePerGas: nextPriority }
				: { gasPrice: nextPrice }),
		})
		if (work) {
			let signed: TxRecord
			try {
				signed = await work.effect('tx:' + rec.id, () => {
					const attempt = ticket ? this.openClAttempt(ticket) : undefined
					attempt?.beginSigning()
					this.requireWalletOwner(rec.array,rec.from,true)
					const raw = this.keyring.signTransaction(rec.from, tx)
					const hash = Transaction.from(raw).hash!
					const updated = this.replacementRecord(rec, tx, raw, hash, deltaHeld)
					this.save(updated)
					attempt?.finish('signed')
					return updated
				})
			} catch (error) {
				if (deltaHeld !== 0n) this.releaseSpend(rec.chainId, rec.from, deltaHeld)
				throw error
			}
			await this.notifyPostSign(rec.client, rec.from, rec.skipPostSignCheck === true)
			await rebroadcast(signed.raw)
			this.audit.write({ event: 'tx.resent', client: rec.client, array: rec.array, from: rec.from, nonce: rec.nonce, hash: signed.hash, resends: signed.resends })
			return
		}
		const attempt = ticket ? this.openClAttempt(ticket) : undefined
		attempt?.beginSigning()
		this.requireWalletOwner(rec.array,rec.from,true)
		const raw = this.keyring.signTransaction(rec.from, tx)
		attempt?.finish('signed')
		const hash = Transaction.from(raw).hash!
		await this.notifyPostSign(rec.client, rec.from, rec.skipPostSignCheck === true)
		try {
			await ctx.provider.broadcastTransaction(raw)
		} catch (e) {
			if (deltaHeld !== 0n) this.releaseSpend(rec.chainId, rec.from, deltaHeld)
			process.stderr.write(`[tx] resend ${rec.id}: ${errorMessage(e)}\n`)
			return
		}
		const updated = this.replacementRecord(rec, tx, raw, hash, deltaHeld)
		this.save(updated)
		this.audit.write({ event: 'tx.resent', client: rec.client, array: rec.array, from: rec.from, nonce: rec.nonce, hash, resends: updated.resends })
	}

	private replacementRecord(rec: TxRecord, tx: Transaction, raw: string, hash: string, deltaHeld: bigint): TxRecord {
		return {
			...rec,
			hash,
			hashes: [...rec.hashes, hash],
			raw,
			resends: rec.resends + 1,
			gasPrice: tx.gasPrice?.toString() ?? rec.gasPrice,
			maxFeePerGas: tx.maxFeePerGas?.toString() ?? rec.maxFeePerGas,
			maxPriorityFeePerGas: tx.maxPriorityFeePerGas?.toString() ?? rec.maxPriorityFeePerGas,
			budgetWei: rec.dailyBudgetWei !== undefined ? ((rec.budgetWei ? BigInt(rec.budgetWei) : 0n) + deltaHeld).toString() : rec.budgetWei,
			lastSentAt: Date.now(),
			updatedAt: new Date().toISOString(),
		}
	}

	private chain(chainId: number): ChainCtx {
		const c = this.chains.get(chainId)
		if (!c) throw new SignerError(ErrorCode.POLICY_DENIED, `chain ${chainId} not configured`)
		return c
	}

	private async withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
		const previous = this.keyLocks.get(key) ?? Promise.resolve()
		let release!: () => void
		const current = new Promise<void>((resolve) => { release = resolve })
		this.keyLocks.set(key, current)
		await previous
		try {
			return await fn()
		} finally {
			release()
			if (this.keyLocks.get(key) === current) this.keyLocks.delete(key)
		}
	}

	private appendClTicketEvent(event: ClTicketEvent): void {
		if (!this.clJournalTrusted) throw new SignerError(ErrorCode.UPSTREAM, 'UNKNOWN: CL journal coverage is unavailable')
		try {
			appendDurableJournalLine(this.journalPath, `${JSON.stringify(event)}\n`)
		} catch (err) {
			this.markClJournalUnknown()
			throw new SignerError(ErrorCode.UPSTREAM, `CL journal persist failed; result UNKNOWN: ${errorMessage(err)}`)
		}
	}

	private openClAttempt(ticket: ClTicket): ClAttempt {
		const sequence = ticket.attempts.size + 1
		const event = { client: ticket.client, trackingId: ticket.trackingId, ticketRef: ticket.ticketRef,
			paymentKey: ticket.paymentKey, requestFingerprint: ticket.requestFingerprint, attempt: sequence }
		this.appendClTicketEvent({ ...event, type: 'cl_ticket_attempt_begin' })
		ticket.attempts.set(sequence, 'open')
		const attempt: ClAttempt = {
			signingStarted: false,
			beginSigning: () => {
				attempt.signingStarted = true
				this.appendClTicketEvent({ ...event, type: 'cl_ticket_attempt_signing' })
				ticket.attempts.set(sequence, 'signing')
			},
			finish: (status) => {
				this.appendClTicketEvent({ ...event, type: status === 'signed' ? 'cl_ticket_attempt_signed' : 'cl_ticket_attempt_no_signature' })
				ticket.attempts.set(sequence, status)
			},
		}
		return attempt
	}

	private clTicketForPayment(client: string, paymentKey: string): ClTicket | undefined {
		return [...this.clTickets.values()].find((ticket) => ticket.client === client && ticket.paymentKey === paymentKey)
	}

	private markClJournalUnknown(): void {
		this.clJournalTrusted = false
		// Keep an unknown tail/append failure from being forgotten if ordinary journal
		// recovery later truncates that tail. This marker only disables the new CL fence
		// protocol; legacy sends retain their existing journal path.
		try {
			appendDurableJournalLine(`${this.journalPath}.cl-fence-unknown`, '{"type":"cl_fence_unknown"}\n')
		} catch { /* remain fail-closed in this process; the original journal error is retained */ }
	}

	private state(chainId: number, address: string): AddrState {
		const k = `${chainId}:${address.toLowerCase()}`
		let s = this.addr.get(k)
		if (!s) {
			s = { next: null, floor: 0, inflight: new Set(), lock: Promise.resolve() }
			this.addr.set(k, s)
		}
		return s
	}

	private async withLock<T>(st: AddrState, fn: () => Promise<T>): Promise<T> {
		const run = st.lock.then(fn, fn)
		st.lock = run.catch(() => undefined)
		return run
	}

	private save(rec: TxRecord): void {
		// Durable intent first. A failed fsync must not publish the idempotency key or broadcast.
		try {
			appendDurableJournalLine(this.journalPath, `${JSON.stringify(rec, bigintReplacer)}\n`)
		} catch (err) {
			throw new SignerError(ErrorCode.UPSTREAM, `tx journal persist failed: ${errorMessage(err)}`)
		}
		this.records.set(rec.id, rec)
		if (rec.idempotencyKey) this.byKey.set(idempotencyScopeId(rec.client, rec.idempotencyKey), rec.id)
		if (TERMINAL_TX_STATUSES.has(rec.status)) {
			// A listener cannot change the saved record, so a failing listener cannot affect the journal or the receipt handling.
			for (const listener of [...this.terminalListeners]) {
				try { listener(rec) } catch { /* isolated: the record is already durable and in memory */ }
			}
		}
	}

	private addSpend(chainId: number, address: string, wei: bigint): void {
		const k = spendKey(chainId, address)
		this.spent.set(k, (this.spent.get(k) ?? 0n) + wei)
	}

	/** Check and add with no await between them, so concurrent sends cannot both pass. */
	private tryReserve(chainId: number, address: string, cost: bigint, budget: bigint): boolean {
		if (this.unpriced.has(unpricedKey(chainId, address))) return false
		if (cost < 0n) return false
		if (this.spentToday(chainId, address) + cost > budget) return false
		this.addSpend(chainId, address, cost)
		return true
	}

	private reserveOrExplain(chainId: number, address: string, cost: bigint, budget: bigint): string | undefined {
		if (this.unpriced.has(unpricedKey(chainId, address))) return 'pending transaction gas price cannot be reconstructed'
		if (!this.tryReserve(chainId, address, cost, budget)) return 'daily gas budget reached'
		return undefined
	}

	private refreshUnpriced(chainId: number, from: string): void {
		const key = unpricedKey(chainId, from)
		const today = new Date().toISOString().slice(0, 10)
		let blocked = false
		for (const rec of this.records.values()) {
			if (rec.chainId !== chainId || rec.from.toLowerCase() !== from.toLowerCase()) continue
			if (rec.updatedAt.slice(0, 10) !== today) continue
			if (rec.status !== 'sent' && rec.status !== 'stuck' && rec.status !== 'cancelled') continue
			if (journalReservationWei(rec) === 'unknown') blocked = true
		}
		if (blocked) this.unpriced.add(key)
		else this.unpriced.delete(key)
	}

	/** Drop the wei loadJournal or tryReserve already added for this row. */
	private releaseCounted(rec: TxRecord): void {
		if (rec.updatedAt.slice(0, 10) !== new Date().toISOString().slice(0, 10)) return
		const hold = journalReservationWei(rec)
		if (typeof hold === 'bigint' && hold > 0n) this.releaseSpend(rec.chainId, rec.from, hold)
	}

	private releaseSpend(chainId: number, address: string, cost: bigint): void {
		const k = spendKey(chainId, address)
		const next = (this.spent.get(k) ?? 0n) - cost
		this.spent.set(k, next > 0n ? next : 0n)
	}

	async clScopeCoverage(): Promise<ScopeCoverage> {
		const sqliteUnknown = () => {
			try {
				return this.clAdmission?.unresolvedSigningClaims((wallet, nonce, hash, childId) => {
					const record = this.records.get(`224422:${wallet}:${nonce}`)
					return record?.clReservation?.childId === childId && record.hash === hash
				}) ?? 0
			} catch { return 1 }
		}
		let text: string
		try { text = readFileSync(this.journalPath, 'utf8') }
		catch (error) {
			const pendingHere = [...this.records.values()].some((record) =>
				scopeOf(record) !== 'other' && (record.status === 'sent' || record.status === 'stuck'))
			const unknown = (error as NodeJS.ErrnoException).code === 'ENOENT' && !pendingHere ? 0 : 1
			return { pending: 0, unknown: unknown + sqliteUnknown() }

		}
		if (text && !text.endsWith('\n')) return { pending: 0, unknown: 1 }
		const current = new Map<string, TxRecord>()
		let unknown = (this.clJournalTrusted ? 0 : 1) + sqliteUnknown()
		for (const line of text.split('\n')) {
			if (!line.trim()) continue
			try {
				const parsed = JSON.parse(line) as unknown
				if (isClTicketEvent(parsed)) continue
				const row = parsed as TxRecord
				if (typeof row.id !== 'string' || !['sent', 'stuck', 'mined', 'reverted', 'rejected', 'cancelled'].includes(row.status)) {
					unknown++
					continue
				}
				current.set(row.id, row)
			} catch { unknown++ }
		}
		let pending = 0
		for (const record of current.values()) {
			if (record.status !== 'sent' && record.status !== 'stuck') continue
			const scope = scopeOf(clTxScope(record))
			if (scope === 'other') continue
			if (scope !== 'target' || !await this.hasOriginalChainEvidence(record)) unknown++
			else pending++
		}
		return { pending, unknown }
	}

	private async hasOriginalChainEvidence(record: TxRecord): Promise<boolean> {
		const ctx = this.chains.get(record.chainId)
		if (!ctx || !Array.isArray(record.hashes) || !isBytesHash(record.hash) || !record.hashes.includes(record.hash)) return false
		try {
			const chain = await ctx.provider.send('eth_chainId', [])
			if (typeof chain !== 'string' || !/^0x[0-9a-f]+$/i.test(chain) || BigInt(chain) !== BigInt(record.chainId)) return false
			const transaction = await ctx.provider.getTransaction(record.hash)
			if (transaction && transaction.hash === record.hash && transaction.chainId === BigInt(record.chainId) &&
				transaction.from.toLowerCase() === record.from.toLowerCase() && transaction.to?.toLowerCase() === record.to.toLowerCase() &&
				transaction.nonce === record.nonce && transaction.data.toLowerCase() === record.data.toLowerCase() &&
				transaction.value === BigInt(record.value)) return true
			const receipt = await ctx.provider.getTransactionReceipt(record.hash)
			return Boolean(receipt && receipt.hash === record.hash && receipt.from.toLowerCase() === record.from.toLowerCase() &&
				receipt.to?.toLowerCase() === record.to.toLowerCase() && (receipt.status === 0 || receipt.status === 1))
		} catch {
			return false
		}
	}

	private loadJournal(): void {
		if (existsSync(`${this.journalPath}.cl-fence-unknown`)) this.clJournalTrusted = false
		if (!existsSync(this.journalPath)) return
		const today = new Date().toISOString().slice(0, 10)
		const text = readFileSync(this.journalPath, 'utf8')
		if (text && !text.endsWith('\n')) this.markClJournalUnknown()
		const completeText = text.endsWith('\n') ? text : text.slice(0, text.lastIndexOf('\n') + 1)
		for (const line of completeText.split('\n')) {
			if (!line.trim()) continue
			let row: unknown
			try { row = JSON.parse(line) as unknown } catch { this.markClJournalUnknown(); continue }
			if (isTxRecord(row)) {
				const rec = row
				this.records.set(rec.id, rec)
				if (rec.idempotencyKey && rec.client) this.byKey.set(idempotencyScopeId(rec.client, rec.idempotencyKey), rec.id)
				continue
			}
			if (isClTicketEvent(row)) this.loadClTicketEvent(row)
			else this.markClJournalUnknown()
		}
		for (const rec of this.records.values()) {
			if (rec.status === 'sent' || rec.status === 'stuck') {
				const st = this.state(rec.chainId, rec.from)
				if (rec.status === 'sent') st.inflight.add(rec.id)
				const floor = rec.nonce + 1
				if (floor > st.floor) st.floor = floor
			}
			if (rec.updatedAt.slice(0, 10) !== today) continue
			const hold = journalReservationWei(rec)
			if (hold === 'unknown') {
				if (rec.status === 'sent' || rec.status === 'stuck' || rec.status === 'cancelled') this.unpriced.add(unpricedKey(rec.chainId, rec.from))
				continue
			}
			if (hold > 0n) this.addSpend(rec.chainId, rec.from, hold)
		}
	}

	private loadClTicketEvent(event: ClTicketEvent): void {
		const id = clTicketId(event.client, event.ticketRef)
		if (event.type === 'cl_ticket_observed') {
			if (this.clTickets.has(id) || !event.trackingId || typeof event.legacyHistory !== 'boolean') { this.markClJournalUnknown(); return }
			this.clTickets.set(id, { client: event.client, trackingId: event.trackingId, ticketRef: event.ticketRef, paymentKey: event.paymentKey, requestFingerprint: event.requestFingerprint, legacyHistory: event.legacyHistory, attempts: new Map() })
			return
		}
		const ticket = this.clTickets.get(id)
		if (!ticket || ticket.trackingId !== event.trackingId || ticket.paymentKey !== event.paymentKey || ticket.requestFingerprint !== event.requestFingerprint) { this.markClJournalUnknown(); return }
		if (!Number.isSafeInteger(event.attempt) || event.attempt! < 1) { this.markClJournalUnknown(); return }
		const expected = ticket.attempts.size + 1
		if (event.type === 'cl_ticket_attempt_begin') {
			if (event.attempt !== expected) { this.markClJournalUnknown(); return }
			ticket.attempts.set(event.attempt, 'open')
			return
		}
		const prior = ticket.attempts.get(event.attempt!)
		if (event.type === 'cl_ticket_attempt_signing' && prior === 'open') {
			ticket.attempts.set(event.attempt!, 'signing')
		} else if (event.type === 'cl_ticket_attempt_signed' && (prior === 'open' || prior === 'signing')) {
			// Earlier journal versions could move straight from open to signed.
			ticket.attempts.set(event.attempt!, 'signed')
		} else if (event.type === 'cl_ticket_attempt_no_signature' && prior === 'open') {
			ticket.attempts.set(event.attempt!, 'no_signature')
		} else {
			this.markClJournalUnknown()
		}
	}
}

function isTxRecord(value: unknown): value is TxRecord {
	if (!value || typeof value !== 'object') return false
	const r = value as Partial<TxRecord>
	return typeof r.id === 'string' && typeof r.client === 'string' && typeof r.status === 'string' && typeof r.hash === 'string'
}

function isClTicketEvent(value: unknown): value is ClTicketEvent {
	if (!value || typeof value !== 'object') return false
	const e = value as Partial<ClTicketEvent>
	if (typeof e.type !== 'string' || !['cl_ticket_observed', 'cl_ticket_attempt_begin', 'cl_ticket_attempt_no_signature', 'cl_ticket_attempt_signing', 'cl_ticket_attempt_signed'].includes(e.type)) return false
	if (typeof e.client !== 'string' || typeof e.ticketRef !== 'string' || typeof e.paymentKey !== 'string' || typeof e.requestFingerprint !== 'string') return false
	if (e.type === 'cl_ticket_observed') return typeof e.trackingId === 'string' && typeof e.legacyHistory === 'boolean'
	return typeof e.trackingId === 'string'
}

function clTicketId(client: string, ticketRef: string): string { return `${client}\n${ticketRef}` }
function validClTicketPart(value: string): boolean { return typeof value === 'string' && value.length > 0 && value.length <= 200 && /^[A-Za-z0-9._:-]+$/.test(value) }
function validFingerprint(value: string): boolean { return /^0x[0-9a-f]{64}$/i.test(value) }

/**
 * Conservative wei to count for a journal row.
 * Pending rows without budgetWei use gasLimit times the highest stored price.
 * 'unknown' means a pending row cannot be priced and must block that key.
 */
export function journalReservationWei(rec: TxRecord): bigint | 'unknown' {
	if (rec.budgetWei !== undefined && rec.budgetWei !== '') {
		try {
			const base = BigInt(rec.budgetWei)
			if (rec.status === 'sent' && rec.cancel?.budgetWei !== undefined) return base + BigInt(rec.cancel.budgetWei)
			return base
		} catch {
			return 'unknown'
		}
	}
	if ((rec.status === 'mined' || rec.status === 'reverted' || rec.status === 'cancelled') && rec.feeWei) {
		try {
			return BigInt(rec.feeWei)
		} catch {
			return 'unknown'
		}
	}
	if (rec.status === 'cancelled') return 'unknown'
	if (rec.status !== 'sent' && rec.status !== 'stuck') return 0n
	const price = conservativeGasPrice(rec)
	if (price === undefined || rec.gasLimit === undefined || rec.gasLimit === '') return 'unknown'
	try {
		const base = BigInt(rec.gasLimit) * price
		return rec.cancel?.budgetWei !== undefined ? base + BigInt(rec.cancel.budgetWei) : base
	} catch {
		return 'unknown'
	}
}

function conservativeGasPrice(rec: TxRecord): bigint | undefined {
	const prices: bigint[] = []
	for (const raw of [rec.gasPrice, rec.maxFeePerGas]) {
		if (raw === undefined || raw === '') continue
		try {
			prices.push(BigInt(raw))
		} catch {
			/* ignore a corrupt field and keep a usable sibling */
		}
	}
	if (prices.length === 0) return undefined
	return prices.reduce((highest, price) => (price > highest ? price : highest))
}

function unpricedKey(chainId: number, address: string): string {
	return `${chainId}:${address.toLowerCase()}`
}

function rpcText(e: unknown): string {
	const err = e as {
		error?: { message?: string }
		info?: { error?: { message?: string } }
		shortMessage?: string
		message?: string
	}
	return `${err.error?.message ?? ''} ${err.info?.error?.message ?? ''} ${err.shortMessage ?? ''} ${err.message ?? ''}`.toLowerCase()
}

/** Permanent node refusals. already known, nonce too low, and gateway errors are not in this list. */
function isDefiniteReject(e: unknown): boolean {
	const msg = rpcText(e)
	if (!msg.trim()) return false
	if (msg.includes('already known') || msg.includes('nonce too low') || msg.includes('nonce has already been used')) return false
	if (msg.includes('gateway') || msg.includes('timeout') || msg.includes('temporarily') || msg.includes('bad gateway')) return false
	return (
		msg.includes('insufficient funds') ||
		msg.includes('intrinsic gas too low') ||
		msg.includes('exceeds block gas limit') ||
		msg.includes('invalid chain id') ||
		msg.includes('invalid sender')
	)
}

function cappedBump(current: bigint, cap?: bigint): bigint {
	let next = (current * BUMP_NUM) / BUMP_DEN + 1n
	if (cap !== undefined && next > cap) next = cap
	return next
}

function spendKey(chainId: number, address: string): string {
	return `${new Date().toISOString().slice(0, 10)}:${chainId}:${address.toLowerCase()}`
}

/** Caller identity plus the key. Another client reusing the same string is a different slot. */
export function idempotencyScopeId(client: string, key: string): string {
	return `${client}\n${key}`
}

/** Canonical request bound to an idempotency key. gasLimit is null when the caller omitted it. */
export function requestFingerprint(req: {
	array: string
	chainId: number
	to: string
	data: string
	value: bigint
	gasLimit?: bigint
	from?: string
}): string {
	return canonicalHash({
		array: req.array,
		chainId: req.chainId,
		to: getAddress(req.to),
		data: req.data.toLowerCase(),
		value: req.value.toString(),
		gasLimit: req.gasLimit === undefined ? null : req.gasLimit.toString(),
		from: req.from ? getAddress(req.from) : null,
	})
}

function differentRequest(): SignerError {
	return new SignerError(ErrorCode.POLICY_DENIED, 'idempotency key already used for a different request')
}

function assertSameIdempotentRequest(existing: TxRecord, req: SendRequest, fingerprint: string): void {
	if (existing.client !== req.client) throw differentRequest()
	if (existing.requestHash) {
		if (existing.requestHash !== fingerprint) throw differentRequest()
		return
	}
	if (existing.array !== req.array || existing.chainId !== req.chainId) throw differentRequest()
	if (getAddress(existing.to) !== getAddress(req.to)) throw differentRequest()
	if (existing.data.toLowerCase() !== req.data.toLowerCase()) throw differentRequest()
	if (BigInt(existing.value) !== req.value) throw differentRequest()
	if (req.from && getAddress(existing.from) !== getAddress(req.from)) throw differentRequest()
}

function summary(r: TxRecord): SendResult {
	return { hash: r.hash, from: r.from, nonce: r.nonce, chainId: r.chainId, status: r.status, idempotencyKey: r.idempotencyKey, raw: r.raw }
}

/**
 * The checks that track applies to a receipt of the record's own hash before the receipt may settle the record: a final status, and for a CL
 * reservation or a batch withdraw, the same hash, sender and recipient and a safe block number. The STUCK check uses the same checks, so a receipt
 * that track would skip never holds the record in sent.
 */
function receiptPassesChecks(rec: TxRecord, hash: string, r: TransactionReceipt): boolean {
	if (r.status !== 0 && r.status !== 1) return false
	const fieldsMatch = r.hash.toLowerCase() === hash.toLowerCase() && r.from.toLowerCase() === rec.from.toLowerCase() &&
		r.to?.toLowerCase() === rec.to.toLowerCase() && Number.isSafeInteger(r.blockNumber)
	if (rec.clReservation && !fieldsMatch) return false
	if (isClWithdrawBatchCall(rec.chainId, rec.to, rec.data) && !fieldsMatch) return false
	return true
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms))
}

function isBytesHash(hash: unknown): hash is string {
	return typeof hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(hash)
}
