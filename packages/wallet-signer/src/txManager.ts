import { existsSync, readFileSync } from 'node:fs'
import { Interface, JsonRpcProvider, Network, Transaction, getAddress, getCreateAddress, keccak256, toQuantity, toUtf8Bytes, type TransactionReceipt, type TransactionRequest } from 'ethers'
import { randomBytes } from 'node:crypto'
import { canonicalHash } from './canonical'
import { CL_SCOPE, scopeOf, type ClScopeStop, type ScopeCoverage, type ScopeWork } from './clScopeStop'
import { clWithdrawFingerprint } from './clWithdrawAdmission'
import type { Alerter } from './alerts'
import type { AuditLog } from './audit'
import { bigintReplacer } from './audit'
import type { ChainConfig } from './config'
import { ErrorCode, SignerError, denied } from './errors'
import { isIsolatedPaymentKey } from './clWithdrawAdmission'
import type { Keyring } from './keyring'
import { errorMessage } from './redact'
import { appendDurableJournalLine } from './txJournal'
import { classifyJournalTail, compactJournalFile, forEachJournalLine, journalBytes, journalStoreVerdict, type JournalRowInfo } from './txJournalStream'
import type { ClaimStopObservationLease } from './claimStopObservation'
import { clReceiptMatches, clReceiptPaymentKeys, clReceiptSkippedKeys, isClSettlement, isClWithdrawBatchCall, isGuardedClSettlement, isLegacyLabSettlement, isUnifiedClTarget, type ClAdmission, type ClReservation, type ClSettlementObservation, type ClObservedTransactionIdentity, type ClObservationRecordIdentity } from './clAdmission'
import { isFixedClPoolGrant } from './clSignerPool'
import { CL_PAYMENT_LINE, ClLineGate, LINE_REASON_PAYMENT_EVIDENCE, type CancelReleaseEvidence, type FaultEvidence, type GateAction, type RecheckVerdict, type SettlementCause, type WithdrawCause } from './clLineGate'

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

/**
 * Protocol 43 real evidence conflicts, by S4 reason. Each reason maps to one trigger cause; anything not listed (missing, unavailable,
 * canonical block mismatch, journal or admission problems) is not an S5 trigger and holds nothing.
 */
const SETTLEMENT_CONFLICT_CAUSE: Readonly<Record<string, SettlementCause | undefined>> = {
	duplicate: 'duplicate_event',
	conflict: 'conflicting_event',
	field_mismatch: 'decode_or_field_invalid',
	decode_failure: 'decode_or_field_invalid',
	suspicious_attribution: 'suspicious_attribution',
	durable_child_conflict: 'binding_conflict',
	durable_owner_evidence_conflict: 'binding_conflict',
	legacy_durable_binding_mismatch: 'binding_conflict',
	receipt_identity_mismatch: 'binding_conflict',
	transaction_mismatch: 'binding_conflict',
	duplicate_terminal_settled: 'two_final_settled',
	// Not listed, so no hold: commit, journal, missing-evidence, key-set and canonical-block reasons (protocol 43 no-trigger rows).
}

/** The original payment's observation result. `cause` is set only for a chain-evidence conflict of a withdrawal (protocol 43, withdraw list). */
type ClOriginalObservation = { kind: 'included' | 'none' | 'wait' | 'conflict' | 'error'; hash?: string; receipt?: TransactionReceipt; cause?: WithdrawCause }

function receiptConflictCause(signed: Transaction, receipt: TransactionReceipt): WithdrawCause {
	if (receipt.hash.toLowerCase() !== signed.hash!.toLowerCase()) return 'hash_mismatch'
	if (receipt.from.toLowerCase() !== signed.from!.toLowerCase()) return 'from_mismatch'
	if (receipt.to?.toLowerCase() !== signed.to?.toLowerCase()) return 'to_mismatch'
	// Status, block number or block hash is not a valid value.
	return 'block_field_invalid'
}

function chainConflictCause(signed: Transaction, chainTx: { hash: string; from: string; to: string | null }): WithdrawCause {
	if (chainTx.hash.toLowerCase() !== signed.hash!.toLowerCase()) return 'hash_mismatch'
	if (chainTx.from.toLowerCase() !== signed.from!.toLowerCase()) return 'from_mismatch'
	if (chainTx.to?.toLowerCase() !== signed.to?.toLowerCase()) return 'to_mismatch'
	// Nonce, chain id, value or data differ from the signed raw: the chain transaction is not ours.
	return 'hash_mismatch'
}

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
	stage: 'unattempted' | 'unknown' | 'signed' | 'retired'
	nonce?: number
	expectedCreate?: string
	expectedImplementation?: string
	hash?: string
}

/** pm.fixedOps.retire marker, written on a copy of each of the three original PM rows (no new event type). */
type FixedRetireMarker = { version: 1; retireId: string; operator: string; reason: string; retiredAt: string; ids: string[] }
const FIXED_PM_OPERATIONS: readonly FixedPmOperation[] = [PM_REWARD_LIB_OPERATION, PM_VDR_IMPLEMENTATION_OPERATION, PM_VDR_UPGRADE_OPERATION]

export type FixedRetireMeta = Omit<FixedRetireMarker, 'version' | 'ids'>
export type FixedRetireOperation = { operation: FixedPmOperation; id: string; nonce: number; hash: string; checks: { archive: boolean; chain: boolean } }
export type FixedRetireCheck = {
	retired: boolean
	partial: boolean
	eligible: boolean
	stopActive: boolean
	blockers: string[]
	pmLatestNonce?: number
	pmPendingNonce?: number
	operations: FixedRetireOperation[]
	meta?: FixedRetireMeta
}

/** Stable JSON: sorted object keys, bigint as the journal writes it. Used to compare a retire copy with its original row. */
function stableRetireJson(value: unknown): string {
	return JSON.stringify(value, (key, v: unknown) => {
		const plain = bigintReplacer(key, v)
		if (plain && typeof plain === 'object' && !Array.isArray(plain)) {
			const sorted: Record<string, unknown> = {}
			for (const k of Object.keys(plain).sort()) sorted[k] = (plain as Record<string, unknown>)[k]
			return sorted
		}
		return plain
	})
}

function withoutRetireMarker(row: TxRecord): TxRecord {
	const { fixedOpsRetired: _marker, ...base } = row as TxRecord & { fixedOpsRetired?: unknown }
	return base as TxRecord
}

/** Validates a retire marker against the three expected record ids. Anything else is not a retire marker. */
function parseFixedRetireMarker(raw: unknown, expectedIds: string[]): FixedRetireMarker | undefined {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
	const m = raw as Record<string, unknown>
	if (m.version !== 1 || typeof m.retireId !== 'string' || !/^[0-9a-f]{32}$/.test(m.retireId) ||
		typeof m.operator !== 'string' || !/^[A-Za-z0-9_.:@-]{1,64}$/.test(m.operator) ||
		typeof m.reason !== 'string' || m.reason.length < 1 || m.reason.length > 200 || /[\u0000-\u001f\u007f]/.test(m.reason) ||
		typeof m.retiredAt !== 'string' || !Number.isFinite(Date.parse(m.retiredAt)) || !Array.isArray(m.ids)) return undefined
	const ids = [...(m.ids as unknown[])].map(String).sort()
	const want = [...expectedIds].sort()
	if (ids.length !== want.length || ids.some((id, i) => id !== want[i])) return undefined
	return { version: 1, retireId: m.retireId, operator: m.operator, reason: m.reason, retiredAt: m.retiredAt, ids: want }
}

export type SendRequest = {
	client: string
	/** Internal-only: the next derived wallet validated by ClSignerPool. */
	clPoolGrantCandidate?: string
	clReservation?: ClReservation
	/** Stable CL business-request identity, distinct from the signed transaction digest. */
	clPaymentFingerprint?: string
	clGasLimits?: ReadonlyMap<string, bigint>
	/** Internal CL terminal-cancellation eligibility check, re-run by TxManager immediately before signature. */
	clRetryGuard?: (wallet: string) => Promise<void>
	/** Synchronous final qualification/version check at the exact key-use boundary, after the last STOP await. */
	clRetryGuardSync?: (wallet: string) => boolean
	/** Synchronous check at the same key-use boundary: the gas limit about to be signed must still be the live estimate for the wallet. */
	clRetryGasLimitSync?: (wallet: string, gasLimit: bigint) => boolean
	/** The FIFO lease this send runs under. Checked at the same boundary: a send whose lease has ended never reaches the key. */
	clRetryLease?: { isCurrent(): boolean; signRecheck?: () => 'sign' | 'hold' }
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

const CONFIRMED_NO_SIGNATURE = Symbol('confirmed-no-signature')
// Gas standby hold (protocol 50): the gate returned the leased request before key use; nothing is signed.
const CONFIRMED_GAS_STANDBY_HOLD = Symbol('confirmed-gas-standby-hold')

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

export type TxStatus = 'sent' | 'mined' | 'reverted' | 'stuck' | 'rejected' | 'cancelled' | 'signed' | 'delivering'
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
	budgetDay?: string
	feeWei?: string
	broadcastAttempts?: number
	broadcastOutcome?: 'accepted' | 'rejected' | 'unknown'
}

export type TxRecord = {
	id: string
	clReservation?: ClReservation
	/** Stable CL business-request identity, distinct from the signed transaction digest. */
	clPaymentFingerprint?: string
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
	/** A definite refusal of the first payment broadcast; never replay that original raw on a later tick. */
	firstBroadcastRejected?: boolean
	/** First accepted broadcast (ISO time), written once. Absent until the provider accepted the first raw; the observation clock starts at the later of createdAt and this time. */
	firstAcceptedAt?: string
	/** Fixed code of an unverified first broadcast. The row stays delivering and is never sent again automatically. */
	clDeliveryCode?: string
	/** False until the terminal journal row and CL admission row have both been handed off. */
	clHandoffComplete?: boolean
	resends: number
	createdAt: string
	updatedAt: string
	lastSentAt: number
	blockNumber?: number
	gasUsed?: string
	feeWei?: string
	/** True once a known terminal fee has replaced the reservation in the persisted budget ledger. */
	feeSettled?: boolean
	/**
	 * Wei reserved for the original transaction. budgetDay binds this amount to its UTC accounting day;
	 * older pending rows are reconstructed from gasLimit and the stored gas price.
	 */
	budgetWei?: string
	/** UTC day to which the original transaction reservation is charged. */
	budgetDay?: string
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

/** Startup options for the transaction journal (S62-A). A legacy path with data while the new path is empty refuses startup. */
export type TxJournalOptions = {
	legacyJournalPath?: string
	/** Startup compaction runs when the journal is at least this many bytes. */
	compactAtBytes?: number
}

/** Half of the V8 string ceiling (512 MiB): the journal is compacted at startup before it can get near it. */
export const JOURNAL_COMPACT_AT_BYTES = 256 * 1024 * 1024

const JOURNAL_ROW_STATUSES = ['sent', 'stuck', 'mined', 'reverted', 'rejected', 'cancelled', 'signed', 'delivering']

/** CL payment rows (settlement and award batch) are recorded signed, then delivering, and sent only after the provider accepted the raw. */
export function isClDeliveryRecord(rec: { chainId: number; to: string; data: string; clReservation?: unknown }): boolean {
	return rec.clReservation !== undefined || isClWithdrawBatchCall(rec.chainId, rec.to, rec.data)
}

/** The loader's acceptance of a journal line: a transaction row or a CL ticket event. */
function acceptJournalRow(value: unknown): boolean {
	return isTxRecord(value) || isClTicketEvent(value)
}

/**
 * Row info for compaction. Null for any row the summary-level checks would not treat as a plain transaction row,
 * so that compaction never drops a row that changes what a reload or a coverage check counts.
 */
function journalRowInfo(value: unknown): JournalRowInfo | null {
	if (!isTxRecord(value) || !JOURNAL_ROW_STATUSES.includes(value.status)) return null
	const scope = value.idempotencyKey && value.client ? idempotencyScopeId(value.client, value.idempotencyKey) : null
	return { id: value.id, scope }
}

type ClDeliveryAttempt = { kind: 'accepted' | 'held' | 'rejected' | 'keep' | 'unproven'; code: string }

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
	/** Original CL reservation actually saved for this signed row; aggregate wallet spend is not an ownership record. */
	private clOriginalBudgetHolds = new Map<string, { day: string; wei: bigint }>()
	/** Unified CL payment line gate (protocol 49). Memory only: a new TxManager is a process restart. */
	private clLineGate?: ClLineGate
	/** Record ids this process signed and saved. Only a fault on such a record holds the line; older records alert only. Memory only. */
	private readonly clSignedHere = new Set<string>()
	/** Record ids whose prior-process S3 STUCK was already alerted. Memory only. */
	private readonly clPriorS3Alerted = new Set<string>()
	/** Called when the line reopens so the cluster re-evaluates its queue (protocol 49). */
	private clLineReopened?: () => void
	/** Unpriced CL rows are day-scoped; non-CL legacy rows retain the original wallet-scoped gate. */
	private unpriced = new Set<string>()
	private timer?: ReturnType<typeof setInterval>
	private ticking = false
	private readonly fixedCreateStorage: Record<FixedPmOperation, FixedCreateStorage>
	private readonly rewardLibFrom: string
	private readonly poolTerminals: PoolTerminals
	/** pm.fixedOps.retire: record ids of the three fixed PM operations, once a complete retire group is in the trusted journal. */
	private fixedRetiredIds = new Set<string>()
	private fixedRetireMeta?: FixedRetireMeta
	/** A retire group that is present but incomplete (a crash between copies). Not retired; apply again to finish. */
	private fixedRetirePartial = false
	/** Latest retire marker per record id (loadJournal). Only a copy that equals its prior row apart from the marker is kept. */
	private readonly fixedRetireMarkers = new Map<string, FixedRetireMarker>()
	private ownsWallet?: (array:string,address:string,recovery:boolean) => boolean
	private walletSigning?: <T>(array:string,address:string,sign:()=>T) => T
	private postSignHook?: (client: string, address: string, internal: boolean) => Promise<void>
	/** Receives the balance that a signing read found, before the worst-case check. It only observes and never blocks a send. */
	private balanceObserver?: (chainId: number, from: string, balanceWei: bigint) => void
	/** Terminal-save listeners. In memory only: no timer, no chain read. */
	private readonly terminalListeners = new Set<(rec: TxRecord) => void>()
	private readonly clObservationListeners = new Set<(observation: ClSettlementObservation) => void>()
	private readonly processSignedClRecords = new Set<string>()
	private readonly inflightReleaseListeners = new Set<(chainId: number, address: string) => void>()
	private readonly clWithdrawFailures = new Map<string, { hashes: string[]; cancelled: string[] }>()
	/** Resolves current daily-budget policy only for legacy CL records that predate the persisted field. */
	private clDailyBudgetResolver?: (record: TxRecord) => bigint | null | undefined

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
		},
		journalOptions?: TxJournalOptions,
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
		this.checkJournalStore(journalOptions)
		// S62-F: startup compaction is OFF by default (capacity decision, store-contract r2: the migration proof pins the
		// journal prefix). Infinity never triggers. There is no runtime or offline trigger in this release.
		this.maybeCompactJournal(journalOptions?.compactAtBytes ?? Number.POSITIVE_INFINITY)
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

	/** Opens a payment-evidence line fault (protocol 43, 49). A new hold alerts; an earlier record alerts once and holds nothing. */
	private openClLineFault(evidence: FaultEvidence, rec: TxRecord, identity: string): void {
		if (!this.clLineGate) return
		const opened = this.clLineGate.open({ line: CL_PAYMENT_LINE, evidence, recordId: rec.id, identity, signedByThisProcess: this.clSignedHere.has(rec.id), now: Date.now() })
		if (!opened.alert) return
		const what = `${evidence.lane} ${evidence.cause} on record ${rec.id}`
		if (opened.held) this.alerter.send('critical', `cl-line:${rec.id}:${identity}`, `CL payment line held: ${what}; signing and broadcasting wait for a recheck that proves the payment`)
		else this.alerter.send('warn', `cl-line:${rec.id}:${identity}`, `CL payment evidence conflict on an earlier record (${what}); it was not signed by this process and holds nothing`)
	}

	/** Protocol 43 settlement evidence: only the listed S4 reasons of this record's own transaction open the line. */
	private openClSettlementFault(observation: ClSettlementObservation): void {
		if (!this.clLineGate || observation.status !== 'evidence_conflict') return
		const cause = observation.reason === undefined ? undefined : SETTLEMENT_CONFLICT_CAUSE[observation.reason]
		const hash = observation.transaction?.hash
		if (!cause || !hash) return
		const rec = [...this.records.values()].find((candidate) => candidate.clReservation !== undefined && candidate.hash.toLowerCase() === hash.toLowerCase())
		if (!rec) return
		this.openClLineFault({ lane: 'settlement', cause }, rec, `${observation.reason}|${hash.toLowerCase()}|${[...observation.disputedKeys].sort().join(',')}`)
	}

	/** Protocol 47: a finalized nonce advance without proof that our own replacement won opens an S3 cancel-unproven entry. */
	private openClS3Fault(rec: TxRecord): void {
		if (!this.clLineGate || !this.isClCancellationCandidate(rec)) return
		// Protocol 49: a record signed by an earlier process is structured alert only; a restart never re-holds it.
		if (!this.clSignedHere.has(rec.id)) {
			if (!this.clPriorS3Alerted.has(rec.id)) {
				this.clPriorS3Alerted.add(rec.id)
				this.alerter.send('warn', `cl-line-s3-prior:${rec.id}`, `CL S3 STUCK on record ${rec.id}, signed by an earlier process: finalized nonce ${rec.nonce} of ${rec.from} advanced; alert only, holds nothing`)
			}
			return
		}
		const opened = this.clLineGate.openCancelUnproven({ line: CL_PAYMENT_LINE, recordId: rec.id, identity: `${rec.from.toLowerCase()}:${rec.nonce}`, now: Date.now() })
		if (opened.alert) this.alerter.send('critical', `cl-line-s3:${rec.id}`, `CL payment line held: finalized nonce ${rec.nonce} of ${rec.from} advanced without proof of our own replacement (record ${rec.id}); S3 must prove the terminal outcome`)
	}

	/** Protocol 47, 48: the S3 entry is released only after its terminal outcome was durably saved (`rec` is the saved record). */
	private releaseClS3Fault(rec: TxRecord, evidence: CancelReleaseEvidence): void {
		if (!this.clLineGate) return
		const current = this.records.get(rec.id)
		const identityMatches = Boolean(current && current.id === rec.id && current.from.toLowerCase() === rec.from.toLowerCase() &&
			current.nonce === rec.nonce && current.hash.toLowerCase() === rec.hash.toLowerCase())
		let terminalPersisted = false
		if (identityMatches && current) {
			const evidenceMatches = evidence === 'own_cancel_final'
				? current.status === 'cancelled' && Boolean(current.cancel)
				: current.status === 'mined' || current.status === 'reverted'
			if (current.clReservation) {
				const reservationMatches = Boolean(rec.clReservation &&
					current.clReservation.client === rec.clReservation.client &&
					current.clReservation.paymentKey === rec.clReservation.paymentKey &&
					current.clReservation.fingerprint === rec.clReservation.fingerprint &&
					current.clReservation.childId === rec.clReservation.childId)
				terminalPersisted = reservationMatches && evidenceMatches && this.clJournalTrusted && current.clHandoffComplete === true
			} else {
				const terminalOrWireUnit = (current.status === 'mined' || current.status === 'reverted' || current.status === 'cancelled')
					? evidenceMatches
					: current.clHandoffComplete === undefined
				terminalPersisted = current.clHandoffComplete !== false && terminalOrWireUnit
			}
		}
		const released = this.clLineGate.releaseCancelUnproven({ line: CL_PAYMENT_LINE, recordId: rec.id, identity: `${rec.from.toLowerCase()}:${rec.nonce}`, evidence, terminalPersisted })
		if (released.lineReopened) this.clLineReopened?.()
	}

	/**
	 * Minute recheck of held payment-evidence faults (protocol 49). Reads are read-only; a proof is saved durably inside the check, and only
	 * then does the entry clear. A failed or unproven check keeps the entry held, and the next check is a minute after it ends.
	 */
	private async runClLineRechecks(now: number): Promise<void> {
		const gate = this.clLineGate
		if (!gate) return
		for (const key of gate.dueFaultKeys(now)) {
			const fault = gate.views(CL_PAYMENT_LINE).find((view) => view.key === key)
			const ticket = gate.beginCheck(key, now)
			if (!fault || !ticket) continue
			let verdict: RecheckVerdict = 'pending'
			try {
				const rec = this.records.get(fault.recordId)
				const ctx = rec ? this.chains.get(rec.chainId) : undefined
				if (rec && ctx) verdict = rec.clReservation ? await this.recheckClSettlementFault(ctx, rec) : await this.recheckClWithdrawFault(ctx, rec)
			} catch (error) {
				verdict = 'pending'
				process.stderr.write(`[tx] CL line recheck ${fault.recordId}: ${errorMessage(error)}\n`)
			}
			const finished = gate.finishCheck(ticket, verdict, Date.now())
			if (finished.kind !== 'save_required') continue
			// Confirm the record's durable terminal/handoff save is actually in place before clearing S5.
			const current = this.records.get(fault.recordId)
			const durablySaved = Boolean(current && (!this.clAdmission || !current.clReservation || current.clHandoffComplete === true) &&
				(current.status === 'mined' || (current.status === 'reverted' && !current.clReservation)))
			if (!durablySaved) {
				gate.saveFailed(ticket, Date.now())
				continue
			}
			// The proof was saved durably inside the check; only now does the entry clear.
			const cleared = gate.confirmSaved(ticket)
			if (cleared.kind === 'cleared' && cleared.lineReopened) this.clLineReopened?.()
		}
	}

	/** Settlement: the S4 classification of this record's own transaction. Proven only when S4 commits a proven row; the commit is the save. */
	private async recheckClSettlementFault(ctx: ChainCtx, rec: TxRecord): Promise<RecheckVerdict> {
		if (!rec.clReservation) return 'pending'
		const expectedOriginalHash = (rec.hashes[0] ?? rec.hash).toLowerCase()
		const expectedHash = rec.hash.toLowerCase()
		const reservation = rec.clReservation
		const seen: ClSettlementObservation[] = []
		let capturing = false
		const capture = (observation: ClSettlementObservation): void => {
			if (!capturing) return
			if (observation.recordId !== rec.id) return
			if (observation.originalHash.toLowerCase() !== expectedOriginalHash) return
			if (observation.transaction?.hash?.toLowerCase() !== expectedHash) return
			if (observation.parent !== undefined && (
				observation.parent.client !== reservation.client ||
				observation.parent.paymentKey !== reservation.paymentKey ||
				observation.parent.fingerprint !== reservation.fingerprint
			)) return
			if (observation.child !== undefined && (observation.child?.childId ?? undefined) !== reservation.childId) return
			seen.push(observation)
		}
		this.clObservationListeners.add(capture)
		try {
			const observed = await this.observeClOriginal(ctx, rec)
			if (observed.kind === 'conflict') return 'evidence_conflict'
			if (observed.kind !== 'included' || !observed.receipt) return 'pending'
			if (observed.receipt.status === 0) {
				await this.finishObservedClOriginal(ctx, rec, observed.receipt)
				return 'reverted'
			}
			capturing = true
			await this.finishObservedClOriginal(ctx, rec, observed.receipt)
		} finally {
			capturing = false
			this.clObservationListeners.delete(capture)
		}
		if (seen.some((observation) => observation.status === 'evidence_conflict')) return 'evidence_conflict'
		if (seen.some((observation) => observation.status === 'commit_failed')) return 'pending'
		if (seen.some((observation) => observation.status === 'reverted')) return 'reverted'
		if (seen.some((observation) => observation.status === 'proven')) {
			const latest = this.records.get(rec.id)
			if (!latest || latest.status !== 'mined' || latest.hash.toLowerCase() !== expectedHash || (this.clAdmission && latest.clHandoffComplete !== true)) return 'pending'
			return 'proven'
		}
		return 'pending'
	}

	/** Withdrawal: a canonical included receipt that matches the record proves the payment; the terminal save is the durable proof. */
	private async recheckClWithdrawFault(ctx: ChainCtx, rec: TxRecord): Promise<RecheckVerdict> {
		const observed = await this.observeClOriginal(ctx, rec)
		// Withdraw: a block mismatch is an unfinal wait, rechecked next minute; it does not trigger.
		if (observed.kind === 'conflict' && observed.cause !== 'block_mismatch') return 'evidence_conflict'
		if (observed.kind !== 'included' || !observed.receipt) return 'pending'
		const succeeded = observed.receipt.status === 1
		await this.finishObservedClOriginal(ctx, rec, observed.receipt)
		return succeeded ? 'proven' : 'reverted'
	}

	setClDailyBudgetResolver(resolve: (record: TxRecord) => bigint | null | undefined): void {
		this.clDailyBudgetResolver = resolve
	}

	/** Installs the unified CL payment line gate (protocol 49). The gate is shared with the service intake and lease decisions. */
	setClLineGate(gate: ClLineGate | undefined, onReopened?: () => void): void {
		this.clLineGate = gate
		this.clLineReopened = onReopened
	}

	/**
	 * Line-gate decision for one action on a CL payment-line request (settlement, withdrawal). Non-CL requests and read-only
	 * observation are never refused. Returns true when the action must not happen now (protocol 49).
	 */
	private clLineDenies(action: GateAction, request: { chainId: number; to: string; data: string; clReservation?: unknown }): boolean {
		if (!this.clLineGate || action === 'observe') return false
		if (!request.clReservation && !isClWithdrawBatchCall(request.chainId, request.to, request.data)) return false
		return !this.clLineGate.decide(CL_PAYMENT_LINE, action).allow
	}

	private dailyBudgetFor(record: TxRecord): bigint | null | undefined {
		if (!this.isClCancellationCandidate(record)) {
			if (record.dailyBudgetWei !== undefined) {
				try { return BigInt(record.dailyBudgetWei) } catch { return undefined }
			}
			return null
		}
		// A CL terminal's stored limit describes its historical reservation only. Any new cancellation
		// reservation or fee reconciliation must use the current policy; unavailable policy waits.
		try { return this.clDailyBudgetResolver?.(record) } catch { return undefined }
	}

	/** S5 consumes complete, in-memory observations; this is not a new RPC or query response field. */
	onClObservation(listener: (observation: ClSettlementObservation) => void): () => void {
		this.clObservationListeners.add(listener)
		return () => this.clObservationListeners.delete(listener)
	}

	private emitClObservation(observation: ClSettlementObservation): void {
		this.openClSettlementFault(observation)
		for (const listener of this.clObservationListeners) {
			try { listener(observation) } catch (error) { process.stderr.write(`[tx] CL observation listener: ${errorMessage(error)}\n`) }
		}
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

	clTerminalHandoffPending(client: string, paymentKey: string): boolean {
		return [...this.records.values()].some((record) => record.clReservation?.client === client &&
			record.clReservation.paymentKey === paymentKey && record.clHandoffComplete === false)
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

	/** Addresses that have signed a journaled transaction; an untrusted journal cannot certify a candidate child unused. */
	journalSenderAddresses(): ReadonlySet<string> {
		if (!this.clJournalTrusted) throw new SignerError(ErrorCode.POLICY_DENIED, 'transaction journal is not trusted')
		return new Set([...this.records.values()].filter((record) => !record.rewardLib).map((record) => record.from.toLowerCase()))
	}

	/** Targets of transactions signed by the PM key; these addresses are occupied for child allocation. */
	journalPmTargetAddresses(pm: string): ReadonlySet<string> {
		if (!this.clJournalTrusted) throw new SignerError(ErrorCode.POLICY_DENIED, 'transaction journal is not trusted')
		const owner = pm.toLowerCase()
		return new Set([...this.records.values()].filter((record) => !record.rewardLib && record.from.toLowerCase() === owner)
			.map((record) => record.to.toLowerCase()))
	}

	/** CL route senders are cold-start evidence for wallet registry history. */
	clJournalSenderAddresses(client: string, array: string, chainId: number): ReadonlySet<string> {
		if (!this.clJournalTrusted) throw new SignerError(ErrorCode.POLICY_DENIED, 'transaction journal is not trusted')
		return new Set([...this.records.values()].filter((record) => !record.rewardLib && record.client === client &&
			record.array === array && record.chainId === chainId).map((record) => record.from.toLowerCase()))
	}

	async estimateClGas(request: SendRequest, candidates: readonly string[]): Promise<{
		limits: ReadonlyMap<string, bigint>; allOverCap: boolean; complete: boolean; allEstimateFailed?: boolean; failureReason?: string; failedCandidates?: number
	}> {
		const configured = request.gasLimit
		if (configured === undefined || configured <= 0n) throw new SignerError(ErrorCode.INVALID_PARAMS, 'CL gas ceiling is required')
		const ceiling = request.maxGas !== undefined && request.maxGas < configured ? request.maxGas : configured
		const provider = this.chain(request.chainId).provider
		let nextGasPrice = request.maxGasPriceWei
		if (nextGasPrice === undefined) {
			const feeData = await provider.getFeeData()
			nextGasPrice = feeData.maxFeePerGas ?? feeData.gasPrice ?? undefined
		}
		if (nextGasPrice === null || nextGasPrice === undefined || nextGasPrice <= 0n) {
			throw new SignerError(ErrorCode.UPSTREAM, 'CL gas reserve cannot be assessed without a valid fee quote')
		}
		const observations = await Promise.all(candidates.map(async (from) => {
			try {
			const estimate = await provider.estimateGas({ from, to: request.to, data: request.data, value: request.value, chainId: request.chainId })
			if (estimate <= 0n) throw new SignerError(ErrorCode.UPSTREAM, 'CL wallet estimate is invalid')
			const address = getAddress(from)
			const limit = (estimate * 120n) / 100n + 50_000n
			const balance = await provider.getBalance(address)
			if (balance < this.unminedGasReserve(request.chainId, address) + limit * nextGasPrice + request.value) {
				return { kind: 'reserve-limited' as const }
			}
			return { kind: 'estimated' as const, address, limit }
			} catch (error) { return { kind: 'failed' as const, error } }
		}))
		const eligible = new Map<string, bigint>()
		const failures: string[] = []
		let allSuccessful = candidates.length > 0
		let reserveLimited = false
		for (const observation of observations) {
			if (observation.kind === 'failed') {
				allSuccessful = false
				failures.push(errorMessage(observation.error))
				continue
			}
			if (observation.kind === 'reserve-limited') {
				allSuccessful = false
				reserveLimited = true
				continue
			}
			const { address: from, limit } = observation
			if (limit <= ceiling) eligible.set(from, limit)
		}
		return {
			limits: eligible,
			allOverCap: allSuccessful && observations.length > 0 && observations.every((observation) => observation.kind === 'estimated' && observation.limit > ceiling),
			complete: observations.every((observation) => observation.kind === 'estimated') && !reserveLimited,
			allEstimateFailed: candidates.length > 0 && failures.length === candidates.length,
			...(failures.length ? { failureReason: failures.join('; ').slice(0, 200), failedCandidates:failures.length } : {}),
		}
	}

	/** Worst-case gas held by every signed transaction whose nonce has not been consumed by a mined receipt. */
	private unminedGasReserve(chainId: number, address: string): bigint {
		let total = 0n
		for (const record of this.records.values()) {
			if (record.chainId !== chainId || record.from.toLowerCase() !== address.toLowerCase() ||
				(record.status !== 'sent' && record.status !== 'stuck' && record.status !== 'signed' && record.status !== 'delivering')) continue
			const originalPrice = record.maxFeePerGas ?? record.gasPrice
			if (!originalPrice || !record.gasLimit) throw new SignerError(ErrorCode.UPSTREAM, 'unmined transaction gas reserve is unknown')
			let cost = BigInt(record.gasLimit) * BigInt(originalPrice)
			if (record.cancel) {
				const cancelPrice = record.cancel.maxFeePerGas ?? record.cancel.gasPrice
				if (!cancelPrice) throw new SignerError(ErrorCode.UPSTREAM, 'unmined replacement gas reserve is unknown')
				const cancelCost = BigInt(record.cancel.gasLimit) * BigInt(cancelPrice)
				if (cancelCost > cost) cost = cancelCost
			}
			total += cost
		}
		return total
	}

	/**
	 * Whether the signer journal holds any row for this client's payment key, as a parent or as its child. An untrusted journal answers yes:
	 * a fresh child is never created while the history cannot be read.
	 */
	hasClJournalHistory(client: string, key: string): boolean {
		if (!this.clJournalTrusted) return true
		for (const record of this.records.values()) {
			if (record.client === client && (record.idempotencyKey === key || record.clReservation?.paymentKey === key)) return true
		}
		return false
	}

	/**
	 * KB-121: the mined hashes of this key when every journal record of it, under any client, is this client's own mined payment with this
	 * fingerprint and a complete handoff. Null when the journal is untrusted, no record exists, or any record differs.
	 */
	clSettledRecordHashes(client: string, key: string, fingerprint: string): ReadonlySet<string> | null {
		if (!this.clJournalTrusted) return null
		const hashes = new Set<string>()
		for (const record of this.records.values()) {
			const owner = record.clReservation
			if (record.idempotencyKey !== key && owner?.paymentKey !== key) continue
			if (record.client !== client || owner === undefined || owner.client !== client || owner.paymentKey !== key || owner.fingerprint !== fingerprint) return null
			if (record.status !== 'mined' || record.clHandoffComplete === false) return null
			hashes.add(record.hash.toLowerCase())
		}
		return hashes.size > 0 ? hashes : null
	}

	/** A child retries while it is queued. A pre-child parent retries only under the one authorization bound to this exact terminal hash. */
	private clRetryAuthorized(reservation: ClReservation, hash: string): boolean {
		if (reservation.childId !== undefined) return Boolean(this.clAdmission?.isQueued(reservation))
		return reservation.legacyRetryOf === hash && Boolean(this.clAdmission?.hasLegacyParentRetry(reservation, hash))
	}

	getTrustedTransaction(client: string, key: string): TxRecord | undefined {
		if (!this.clJournalTrusted) throw new SignerError(ErrorCode.UPSTREAM, 'transaction journal is not trusted')
		return this.get({ client, idempotencyKey: key })
	}

	isCurrentClTerminal(client: string, paymentKey: string, fingerprint: string, childId: string | undefined, hash: string,
		statuses: readonly ('cancelled' | 'reverted')[]): boolean {
		let record: TxRecord | undefined
		try { record = this.getTrustedTransaction(client, childId ?? paymentKey) } catch { return false }
		return Boolean(record && record.client === client && record.idempotencyKey === (childId ?? paymentKey) &&
			record.clReservation?.client === client && record.clReservation.paymentKey === paymentKey &&
			record.clReservation.fingerprint === fingerprint && record.clReservation.childId === childId &&
			this.hasCurrentTerminalCredential(record, hash, statuses))
	}

	/** Validated same-content terminal credential for the CL withdraw lane; call under the payment-key send lock. */
	isCurrentClWithdrawTerminal(client: string, paymentKey: string, fingerprint: string, hash: string,
		statuses: readonly ('cancelled' | 'reverted')[] = ['cancelled', 'reverted']): boolean {
		let record: TxRecord | undefined
		try { record = this.getTrustedTransaction(client, paymentKey) } catch { return false }
		if (!record || record.client !== client || record.idempotencyKey !== paymentKey || record.clReservation || !this.isClCancellationCandidate(record)) return false
		// For pre-fingerprint withdrawals, derive the binding only from the trusted journal route and
		// calldata. The incoming request's self-reported values are never used to establish old content.
		let recordedFingerprint: string
		try { recordedFingerprint = record.clPaymentFingerprint ?? clWithdrawFingerprint(record.array, record.to, record.data) }
		catch { return false }
		return recordedFingerprint === fingerprint && this.hasCurrentTerminalCredential(record, hash, statuses)
	}

	private hasCurrentTerminalCredential(record: TxRecord, hash: string, statuses: readonly ('cancelled' | 'reverted')[]): boolean {
		if (record.clHandoffComplete === false || !statuses.includes(record.status as 'cancelled' | 'reverted') ||
			record.hash.toLowerCase() !== hash.toLowerCase() || !record.hashes.some((item) => item.toLowerCase() === hash.toLowerCase())) return false
		try {
			const signed = Transaction.from(record.raw)
			if (signed.hash?.toLowerCase() !== record.hash.toLowerCase() || signed.from?.toLowerCase() !== record.from.toLowerCase() ||
				signed.chainId !== BigInt(record.chainId) || signed.nonce !== record.nonce || signed.to?.toLowerCase() !== record.to.toLowerCase() ||
				signed.value !== BigInt(record.value) || signed.data.toLowerCase() !== record.data.toLowerCase() ||
				record.id !== `${record.chainId}:${record.from.toLowerCase()}:${record.nonce}`) return false
			if (record.status === 'cancelled') {
				if (!record.cancel) return false
				const cancel = Transaction.from(record.cancel.raw)
				if (cancel.hash?.toLowerCase() !== record.cancel.hash.toLowerCase() || cancel.from?.toLowerCase() !== record.from.toLowerCase() ||
					cancel.to?.toLowerCase() !== record.from.toLowerCase() || cancel.chainId !== BigInt(record.chainId) || cancel.nonce !== record.nonce ||
					cancel.value !== 0n || cancel.data !== '0x' || cancel.gasLimit !== BigInt(record.cancel.gasLimit) || cancel.type !== record.cancel.type ||
					(record.cancel.type === 2 && (cancel.maxFeePerGas !== BigInt(record.cancel.maxFeePerGas ?? '0') ||
						cancel.maxPriorityFeePerGas !== BigInt(record.cancel.maxPriorityFeePerGas ?? '0'))) ||
					(record.cancel.type === 0 && cancel.gasPrice !== BigInt(record.cancel.gasPrice ?? '0'))) return false
			}
			return true
		} catch { return false }
	}

	/**
	 * S6 handoff seam. The decision and callback run under the same per-key lock as send();
	 * settlement reads by childId and reports the parent paymentKey separately, withdrawal uses paymentKey as the whole key.
	 * `unknown` or `pending` is never permission to shrink/re-sign.
	 */
	async withClSendGate<T>(client: string, paymentKey: string, fingerprint: string, childId: string | undefined,
		callback: (decision: { paymentObligation: 'none' | 'pending' | 'unknown'; canResign: boolean; record?: TxRecord },
			sendLocked: (request: SendRequest) => Promise<SendResult>) => Promise<T>): Promise<T> {
		const key = childId ?? paymentKey
		const dispatch = (work?: ScopeWork) => this.withKeyLock(idempotencyScopeId(client, key), async () => {
			const sendLocked = async (request: SendRequest): Promise<SendResult> => {
				if (!this.clJournalTrusted) throw new SignerError(ErrorCode.UPSTREAM, 'CL transaction journal is not trusted')
				if (request.client !== client || request.idempotencyKey !== key ||
					(request.clReservation && (request.clReservation.paymentKey !== paymentKey || request.clReservation.fingerprint !== fingerprint || request.clReservation.childId !== childId))) {
					throw new SignerError(ErrorCode.POLICY_DENIED, 'S6 locked send request does not match its payment-key gate')
				}
				return this.sendWithin(request, work)
			}
			if (!this.clJournalTrusted) return callback({ paymentObligation: 'unknown', canResign: false }, sendLocked)
			const record = this.get({ client, idempotencyKey: key })
			const ticket = this.clTicketForPayment(client, key)
			const unresolvedTicket = ticket ? [...ticket.attempts.values()].some((state) => state === 'open' || state === 'signing' || (!record && state === 'signed')) : false
			const canResign = record?.clReservation
				? this.isCurrentClTerminal(client, paymentKey, fingerprint, childId, record.hash, ['cancelled', 'reverted']) && (record.clReservation.childId === undefined
						? Boolean(this.clAdmission?.hasLegacyParentRetry(record.clReservation, record.hash))
						: Boolean(this.clAdmission?.isQueued(record.clReservation)))
				: childId === undefined && this.isCurrentClWithdrawTerminal(client, paymentKey, fingerprint, record?.hash ?? '', ['cancelled', 'reverted'])
			const terminalRetry = record?.status === 'cancelled' || record?.status === 'reverted'
			const parentRecords = childId === undefined ? [] : [...this.records.values()].filter((item) =>
				item.clReservation?.client === client && item.clReservation.paymentKey === paymentKey)
			const parentPending = parentRecords.some((item) => item.status === 'sent' || item.status === 'stuck' || item.status === 'signed' || item.status === 'delivering' || item.clHandoffComplete === false)
			const parentTerminalUnknown = parentRecords.some((item) =>
				(item.status === 'cancelled' || item.status === 'reverted') &&
				!this.hasCurrentTerminalCredential(item, item.hash, ['cancelled', 'reverted']))
			let claimUnknown = false
			if (childId !== undefined && this.clAdmission) {
				try {
					claimUnknown = this.clAdmission.unresolvedSigningClaims((wallet, nonce, hash, claimChild) => {
						const signed = this.records.get(`${CL_SCOPE.chainId}:${wallet.toLowerCase()}:${nonce}`)
						return signed?.clReservation?.childId === claimChild && signed.hash === hash
					}) > 0
				} catch { claimUnknown = true }
			}
			const currentPending = record?.status === 'sent' || record?.status === 'stuck' || record?.status === 'signed' || record?.status === 'delivering' || record?.clHandoffComplete === false
			const currentTerminalUnknown = terminalRetry && !canResign
			const paymentObligation = unresolvedTicket || claimUnknown || parentTerminalUnknown || currentTerminalUnknown ? 'unknown' :
				currentPending || parentPending ? 'pending' : 'none'
			return callback({ paymentObligation, canResign, ...(record ? { record } : {}) }, sendLocked)
		})
		return this.clStop?.withWork(CL_SCOPE, dispatch) ?? dispatch()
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
		const admission = this.clAdmission
		if (!admission) throw new SignerError(ErrorCode.UPSTREAM,'CL durable gas-refusal ledger is unavailable',{ clGasRefusalPending:true })
		// Protocol 57 fault boundary: only the reads of durable refusal state are fail-closed (readDurableGasRefusalState).
		// The payee list and the decision itself stay outside it, so any other exception propagates in its original shape.
		if (req.clReservation) {
			const reservation = req.clReservation
			if (!reservation.childId || admission.childPayees(reservation).length < 2) return
			const outcome = this.readDurableGasRefusalState(() => admission.gasLimitRefusalIntentOutcome(reservation.client,reservation.paymentKey,reservation.childId ?? '',reservation.fingerprint))
			if (outcome === 'unknown') throw new SignerError(ErrorCode.UPSTREAM,'CL durable gas-refusal status is unreadable or inconsistent',{ clGasRefusalPending:true })
			if (outcome === 'committed') throw new SignerError(ErrorCode.POLICY_DENIED,'CL batch was durably closed for gas-limit refusal',{ reason:'gas_limit_exceeded',gasLimitRefusal:true,paymentKey:req.idempotencyKey,requestFingerprint:reservation.fingerprint })
			return
		}
		const paymentKey = req.idempotencyKey ?? ''
		const fingerprint = req.clRequestFingerprint ?? ''
		const state = this.readDurableGasRefusalState(() => this.clWithdrawGasRefusalState(req.client,paymentKey,fingerprint))
		if (state === 'unknown') throw new SignerError(ErrorCode.UPSTREAM,'CL durable gas-refusal intent is unresolved; the original key must wait',{ clGasRefusalPending:true })
		if (state === 'open') return
		const refusal = this.readDurableGasRefusalState(() => admission.gasLimitWithdrawRefusal(req.client,paymentKey))
		if (!refusal || refusal.requestFingerprint !== fingerprint) throw new SignerError(ErrorCode.UPSTREAM,'CL durable gas-refusal evidence is inconsistent',{ clGasRefusalPending:true })
		throw new SignerError(ErrorCode.POLICY_DENIED,'CL withdrawal was durably closed for gas-limit refusal',{ reason:'gas_limit_exceeded',gasLimitRefusal:true,paymentKey,requestFingerprint:refusal.requestFingerprint })
	}

	/** A read fault of durable refusal state fails closed as UPSTREAM; a SignerError that already carries a refusal verdict passes through unchanged. */
	private readDurableGasRefusalState<T>(read: () => T): T {
		try { return read() }
		catch (error) {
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

	/** The live fixed PM operation record. Retired operations are included here; `pendingRewardLib` excludes them. */
	private fixedOpRecord(operation: FixedPmOperation = PM_REWARD_LIB_OPERATION): TxRecord | undefined {
		for (const record of this.records.values()) if (record.rewardLib && record.client === operation) return record
	}

	private pendingRewardLib(operation: FixedPmOperation = PM_REWARD_LIB_OPERATION): TxRecord | undefined {
		if (this.fixedOpRetired(operation)) return undefined
		return this.fixedOpRecord(operation)
	}

	/** Record id of a fixed PM operation, from the pinned terminal (never from the caller). */
	private fixedOpId(operation: FixedPmOperation): string {
		const terminal = operation === PM_REWARD_LIB_OPERATION ? this.poolTerminals.rewardLib
			: operation === PM_VDR_IMPLEMENTATION_OPERATION ? this.poolTerminals.implementation : this.poolTerminals.upgrade
		return `${PM_REWARD_LIB_CHAIN}:${this.rewardLibFrom.toLowerCase()}:${terminal.nonce}`
	}

	private fixedOpIds(): string[] {
		return FIXED_PM_OPERATIONS.map((op) => this.fixedOpId(op))
	}

	private fixedOpRetired(operation: FixedPmOperation): boolean {
		return this.fixedRetiredIds.has(this.fixedOpId(operation))
	}

	private rewardLibMayHaveStarted(operation: FixedPmOperation = PM_REWARD_LIB_OPERATION): boolean {
		if (this.fixedOpRetired(operation)) return false
		const storage = this.fixedCreateStorage[operation]
		return storage.reservationUncertain || rewardLibStorageMayContain(storage.claim) || rewardLibStorageMayContain(storage.archive)
	}

	/**
	 * The single PM-lock judgement for the send path and for preview. Operations already retired are skipped.
	 * The caller keeps the chain check for the send path; preview passes the same PM address.
	 */
	fixedPmLockActive(from: string): boolean {
		if (from !== this.rewardLibFrom) return false
		return FIXED_PM_OPERATIONS.some((op) => this.pendingRewardLib(op) !== undefined || this.rewardLibMayHaveStarted(op))
	}

	rewardLibStatus(operation: FixedPmOperation = PM_REWARD_LIB_OPERATION): RewardLibResult {
		const storage = this.fixedCreateStorage[operation]
		const retired = this.fixedOpRetired(operation)
		const record = this.fixedOpRecord(operation)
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
			return { ...status, stage: retired ? 'retired' : 'signed', hash }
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
			// A retired operation is never signed again: its status is the answer (pm.fixedOps.retire).
			if (this.fixedOpRetired(operation)) return this.rewardLibStatus(operation)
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
		// fixedOpRecord, not pendingRewardLib: a retired row keeps its original status and still binds the pool grant (pm.fixedOps.retire).
		const record = this.fixedOpRecord(operation)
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

	/** Same rule as requirePoolGrantNonce for PM nonces above the fixed operations. Kept separate so that reviewed path is untouched. */
	private async requireRetireInterveningAttempts(provider: JsonRpcProvider, from: string, later: TxRecord[]): Promise<void> {
		for (const row of later) {
			const [tx, receipt] = await Promise.all([provider.getTransaction(row.hash), provider.getTransactionReceipt(row.hash)])
			if (!receipt || tx?.from !== from || tx.chainId !== BigInt(PM_REWARD_LIB_CHAIN) || tx.nonce !== row.nonce ||
				tx.hash !== row.hash || receipt.hash !== row.hash || receipt.from !== from ||
				receipt.status !== (row.status === 'mined' ? 1 : 0) || tx.blockHash !== receipt.blockHash ||
				tx.blockNumber !== receipt.blockNumber || !Number.isSafeInteger(receipt.blockNumber) ||
				receipt.blockNumber < 1 || typeof receipt.blockHash !== 'string' || !/^0x[0-9a-f]{64}$/.test(receipt.blockHash)) {
				throw new SignerError(ErrorCode.UPSTREAM, 'intervening PM attempt could not be bound')
			}
			const canonical = await provider.getBlock(receipt.blockNumber)
			if (canonical?.number !== receipt.blockNumber || canonical.hash !== receipt.blockHash) {
				throw new SignerError(ErrorCode.UPSTREAM, 'intervening PM block is not canonical')
			}
		}
	}

	/** Retire only: the creation transaction body must match the pinned terminal. requireCreationReceipt itself is unchanged. */
	private async requireRetireCreationTx(provider: JsonRpcProvider, from: string, label: string, expected: PmCreationTerminal): Promise<void> {
		let bound: boolean
		try {
			const tx = await provider.getTransaction(expected.hash)
			bound = tx?.hash === expected.hash && tx.from === from && tx.to === null && tx.nonce === expected.nonce &&
				tx.chainId === BigInt(PM_REWARD_LIB_CHAIN) && tx.value === 0n &&
				tx.blockNumber === expected.blockNumber && tx.blockHash === expected.blockHash
		} catch {
			throw new SignerError(ErrorCode.UPSTREAM, 'original ' + label + ' transaction is unavailable')
		}
		if (!bound) throw new SignerError(ErrorCode.POLICY_DENIED, 'original ' + label + ' transaction body could not be bound')
	}

	/**
	 * pm.fixedOps.retire gates, read-only. Blockers are collected rather than thrown, so a preview lists them all.
	 * Apply runs this under the PM nonce lock and writes only when no blocker is left.
	 */
	private async fixedRetireCheck(from: string, stopGate: () => void): Promise<FixedRetireCheck> {
		const blockers: string[] = []
		const { rewardLib, implementation, upgrade } = this.poolTerminals
		const plan: Array<{ operation: FixedPmOperation; terminal: PmCreationTerminal | PmTerminal; label: string }> = [
			{ operation: PM_REWARD_LIB_OPERATION, terminal: rewardLib, label: 'RewardLib' },
			{ operation: PM_VDR_IMPLEMENTATION_OPERATION, terminal: implementation, label: 'VDR implementation' },
			{ operation: PM_VDR_UPGRADE_OPERATION, terminal: upgrade, label: 'VDR upgrade' },
		]
		const operations: FixedRetireOperation[] = plan.map(({ operation, terminal }) => ({
			operation, id: this.fixedOpId(operation), nonce: terminal.nonce, hash: terminal.hash, checks: { archive: false, chain: false },
		}))
		const retired = this.fixedRetiredIds.size === plan.length && operations.every((op) => this.fixedRetiredIds.has(op.id))
		const out: FixedRetireCheck = {
			retired, partial: !retired && this.fixedRetirePartial, eligible: false, stopActive: false, blockers, operations,
			...(retired && this.fixedRetireMeta ? { meta: this.fixedRetireMeta } : {}),
		}
		if (!this.clJournalTrusted) blockers.push('transaction journal is not trusted')
		if (!this.keyring.unlocked || this.keyring.info(from)?.role !== 'pm') blockers.push('PM key is not unlocked with the pm role')
		for (const [i, { operation, terminal, label }] of plan.entries()) {
			try {
				this.verifyPoolGrantArchive(operation, from, terminal)
				operations[i]!.checks.archive = true
			} catch (error) {
				blockers.push(`${label} archive: ${errorMessage(error)}`)
			}
		}
		try { stopGate(); out.stopActive = true } catch { out.stopActive = false }
		if (retired) {
			// Already retired: the archives must still bind and each status must read as retired. No nonce or STOP gate applies to a no-op.
			for (const { operation, label } of plan) {
				if (this.rewardLibStatus(operation).stage !== 'retired') blockers.push(`${label} status is not retired`)
			}
			out.eligible = blockers.length === 0
			return out
		}
		if (!out.stopActive) blockers.push('conet-cl STOP is not active or its state cannot be read')
		let provider: JsonRpcProvider
		try { provider = this.chain(PM_REWARD_LIB_CHAIN).provider }
		catch { blockers.push('chain 224422 provider is unavailable'); return out }
		let chain: unknown, latest: number, pending: number
		try {
			[chain, latest, pending] = await Promise.all([
				provider.send('eth_chainId', []), this.readPoolNonce(provider, from, 'latest'), this.readPoolNonce(provider, from, 'pending'),
			])
		} catch {
			blockers.push('PM nonce or chain id is unavailable')
			return out
		}
		out.pmLatestNonce = Number.isSafeInteger(latest) ? latest : undefined
		out.pmPendingNonce = Number.isSafeInteger(pending) ? pending : undefined
		if (chain !== '0x36ca6') blockers.push('chain id is not 224422')
		for (const [i, { terminal, label }] of plan.entries()) {
			try {
				if (i === 2) await this.requireFinalizedPoolUpgrade(provider, from, terminal)
				else {
					await this.requireCreationReceipt(provider, from, label, terminal as PmCreationTerminal)
					await this.requireRetireCreationTx(provider, from, label, terminal as PmCreationTerminal)
				}
				operations[i]!.checks.chain = true
			} catch (error) {
				blockers.push(`${label} finality: ${errorMessage(error)}`)
			}
		}
		const nonceOk = Number.isSafeInteger(latest) && Number.isSafeInteger(pending) && latest > upgrade.nonce
		if (!nonceOk) {
			blockers.push('PM nonce has not passed the three fixed operations')
		} else {
			if (latest !== pending) blockers.push('PM latest and pending nonces differ')
			const settled = new Set(operations.map((op) => op.id))
			const st = this.state(PM_REWARD_LIB_CHAIN, from)
			const pmRows = [...this.records.values()].filter((row) => row.chainId === PM_REWARD_LIB_CHAIN && row.from === from)
			if (pmRows.some((row) => (row.status === 'sent' || row.status === 'stuck') && !settled.has(row.id))) {
				blockers.push('PM has sent or stuck records outside the three fixed operations')
			}
			if ([...st.inflight].some((id) => !id.startsWith('reserve:') && !settled.has(id))) {
				blockers.push('PM in-flight slot is held outside the three fixed operations')
			}
			if (st.floor > latest) blockers.push('PM journal nonce floor is ahead of the chain')
			if (st.next !== null && st.next > latest) blockers.push('PM next nonce is ahead of the chain')
			const first = upgrade.nonce + 1
			const later = pmRows.filter((row) => row.nonce > upgrade.nonce && row.nonce < latest && (row.status === 'mined' || row.status === 'reverted'))
				.sort((a, b) => a.nonce - b.nonce)
			if (later.length !== latest - first || later.some((row, i) => row.nonce !== first + i)) {
				blockers.push('PM nonces above the fixed operations are not all accounted for')
			} else {
				try { await this.requireRetireInterveningAttempts(provider, from, later) }
				catch (error) { blockers.push(errorMessage(error)) }
			}
		}
		out.eligible = blockers.length === 0
		return out
	}

	/** pm.fixedOps.retire preview: read-only (no journal, no state). The PM lock is read through the same function as the send path. */
	async fixedOpsRetirePreview(from: string, stopGate: () => void): Promise<FixedRetireCheck> {
		return this.withLock(this.state(PM_REWARD_LIB_CHAIN, from), () => this.fixedRetireCheck(from, stopGate))
	}

	/**
	 * pm.fixedOps.retire apply. Under the PM nonce lock: re-check every gate, read the STOP again in the same turn,
	 * then append the three copies in one durable write, and only then publish them in memory.
	 */
	async fixedOpsRetireApply(from: string, input: { operator: string; reason: string; stopGate: () => void }):
		Promise<FixedRetireCheck & { idempotent: boolean }> {
		return this.withLock(this.state(PM_REWARD_LIB_CHAIN, from), async () => {
			const check = await this.fixedRetireCheck(from, input.stopGate)
			if (!check.eligible) throw new SignerError(ErrorCode.POLICY_DENIED, 'fixed PM retire refused: ' + check.blockers.join('; '), { blockers: check.blockers })
			if (check.retired) return { ...check, idempotent: true }
			input.stopGate()
			const retiredAt = new Date().toISOString()
			const retireId = randomBytes(16).toString('hex')
			const ids = check.operations.map((op) => op.id)
			const marker: FixedRetireMarker = { version: 1, retireId, operator: input.operator, reason: input.reason, retiredAt, ids }
			const copies = check.operations.map((op) => {
				const record = this.records.get(op.id)
				if (!record) throw new SignerError(ErrorCode.POLICY_DENIED, 'fixed PM record is missing')
				return withoutRetireMarker(record)
			})
			const text = copies.map((copy) => `${JSON.stringify({ ...copy, fixedOpsRetired: marker }, bigintReplacer)}\n`).join('')
			try {
				appendDurableJournalLine(this.journalPath, text)
			} catch (err) {
				throw new SignerError(ErrorCode.UPSTREAM, `tx journal persist failed: ${errorMessage(err)}`)
			}
			// Published only after the durable write. The records keep their original shape; the marker lives in fixedRetireMarkers.
			for (const copy of copies) this.records.set(copy.id, copy)
			for (const id of ids) this.fixedRetireMarkers.set(id, marker)
			this.fixedRetiredIds = new Set(ids)
			this.fixedRetireMeta = { retireId, operator: input.operator, reason: input.reason, retiredAt }
			this.fixedRetirePartial = false
			return { ...check, retired: true, partial: false, meta: this.fixedRetireMeta, idempotent: false }
		})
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
					['sent', 'mined', 'reverted', 'rejected', 'stuck', 'cancelled', 'signed', 'delivering'].includes(record.status) &&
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
		// D010: an isolated key never reaches nonce allocation, signing, a new record or a broadcast, whatever the caller did before.
		if (isIsolatedPaymentKey(req.idempotencyKey ?? '')) {
			throw denied('CL withdraw is on the isolation list', { reason: 'isolated' })
		}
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
		const terminalStatus = existing?.status === 'cancelled' || existing?.status === 'reverted'
		const clRetryableSettlement = Boolean(req.clReservation && existing && terminalStatus &&
			existing.clReservation?.fingerprint === req.clReservation.fingerprint &&
			this.isCurrentClTerminal(req.clReservation.client, req.clReservation.paymentKey, req.clReservation.fingerprint,
				req.clReservation.childId, existing.hash, ['cancelled', 'reverted']) && this.clRetryAuthorized(req.clReservation, existing.hash))
		const clRetryableWithdraw = Boolean(!req.clReservation && req.clPaymentFingerprint && existing && terminalStatus &&
			isClWithdrawBatchCall(req.chainId, req.to, req.data) &&
			this.isCurrentClWithdrawTerminal(req.client, key, req.clPaymentFingerprint, existing.hash, ['cancelled', 'reverted']))
		const clRetryableTerminal = clRetryableSettlement || clRetryableWithdraw
		if (req.clReservation && existing && (existing.clReservation?.fingerprint !== req.clReservation.fingerprint ||
			((existing.status === 'reverted' || existing.status === 'rejected' || existing.status === 'cancelled') && !clRetryableTerminal) ||
			(clRetryableTerminal && existing.requestHash !== undefined && existing.requestHash !== fingerprint))) {
			throw new SignerError(ErrorCode.UPSTREAM, 'CL request has unresolved or terminal previously signed history', { clFailureKind: 'S3_PENDING' })
		}
		if (!req.clReservation && existing && isClWithdrawBatchCall(req.chainId, req.to, req.data) && terminalStatus && !clRetryableWithdraw) {
			throw new SignerError(ErrorCode.UPSTREAM, 'CL withdrawal has unresolved or untrusted terminal history')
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
		const clBudgetedRoute = isClWithdrawBatchCall(req.chainId, req.to, req.data) ||
			(req.clReservation !== undefined && isGuardedClSettlement(req.data))
		const reservation = `reserve:${Math.random().toString(36).slice(2)}`
		const from = await this.reserveKey(req, reservation)
		const st = this.state(req.chainId, from)
		let reserved = true
		let budgetReservationDay: string | undefined
		try {
			const base: TransactionRequest = { from, to: req.to, data: req.data, value: req.value, chainId: req.chainId }
			let gasLimit = req.clReservation ? req.clGasLimits?.get(from) : req.gasLimit
			if (req.clReservation && gasLimit === undefined) {
				// Key-use recheck first: a retry whose lease ended or whose live gas map was replaced has no current estimate
				// for this wallet, which is "changed before key use" (NO_IDLE_KEY, re-lease), not a missing-estimate fault.
				if (req.clRetryLease || req.clRetryGuardSync || req.clRetryGasLimitSync) {
					throw new SignerError(ErrorCode.NO_IDLE_KEY, 'CL retry qualification or gas estimate changed before key use', { preSignWallet: from })
				}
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
			if ((req.clReservation !== undefined || isClWithdrawBatchCall(req.chainId, req.to, req.data)) &&
				balance < this.unminedGasReserve(req.chainId, from) + worstCaseWei) {
				throw new SignerError(ErrorCode.RATE_LIMITED, 'CL wallet balance is below the cumulative reserve for unmined transactions and the next transaction',
					{ preSignWallet: from, clFailureKind: 'INSUFFICIENT_BALANCE' })
			}
			let budgetHeld = 0n
			if (req.dailyBudgetWei !== undefined) {
				budgetReservationDay = clBudgetedRoute ? utcDay() : undefined
				const block = this.reserveOrExplain(req.chainId, from, budgetCost, req.dailyBudgetWei, budgetReservationDay)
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
						(req.method === 'clPool.addRedeemAdmin' || this.fixedPmLockActive(from))) {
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
					const stopRecheck = async () => {
						try { await this.checkClStop(req) }
						catch (error) {
							if (!req.clRequestFingerprint && !req.clReservation) throw error
							const original = error instanceof SignerError ? error : new SignerError(ErrorCode.POLICY_DENIED,errorMessage(error),{ reason:'stop',clFailureKind:'STOP' })
							const data = original.data && typeof original.data === 'object' ? original.data as Record<string,unknown> : {}
							throw new SignerError(original.code,original.message,{ ...data,clPreSignStop:true })
						}
					}
					await req.clRetryGuard?.(from)
					await stopRecheck()
					this.assertNoDurableGasRefusal(req)
					if (fixedPoolGrant) await this.confirmPoolNonce(ctx.provider, from, nonce)
					// Recheck immediately before signing after every async preflight, retaining STOP as the final gate.
					if (req.clRetryGuard) {
						await req.clRetryGuard(from)
						await stopRecheck()
					}
					const persistSigned = (): TxRecord | typeof CONFIRMED_NO_SIGNATURE | typeof CONFIRMED_GAS_STANDBY_HOLD => {
							// Line gate (protocol 49, requeue_unsigned): a held line signs nothing; no nonce, intent, failure or wallet change.
							if (this.clLineDenies('sign', req)) return CONFIRMED_NO_SIGNATURE
								// Gas standby re-judgement (protocol 50) at the key-use boundary, before any nonce or key use: a hold consumes no nonce, counts no failure and changes no wallet.
								if (req.clRetryLease?.signRecheck?.() === 'hold') return CONFIRMED_GAS_STANDBY_HOLD
						const qualified = (req.clRetryLease?.isCurrent() ?? true) && (req.clRetryGuardSync?.(from) ?? true)
							// The gas limit being signed must equal the live estimate. Without a live check, a CL retry compares its own snapshot.
							const gasMatches = req.clRetryGasLimitSync?.(from, gasLimit) ??
								(!req.clRetryGuardSync || !req.clReservation || req.clGasLimits?.get(from) === gasLimit)
							if (!qualified || !gasMatches) {
																																				// The scope effect is still held and can safely complete because no key use occurred.
						return CONFIRMED_NO_SIGNATURE
						}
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
							clPaymentFingerprint: req.clPaymentFingerprint ?? req.clReservation?.fingerprint,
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
							status: isClDeliveryRecord({ chainId: req.chainId, to: req.to, data: req.data, clReservation: req.clReservation }) ? 'signed' : 'sent',
							resends: 0,
							createdAt: now,
							updatedAt: now,
							// A CL delivery row is written signed with lastSentAt 0: it has not been handed to the provider. Other records keep the send-time stamp.
							lastSentAt: isClDeliveryRecord({ chainId: req.chainId, to: req.to, data: req.data, clReservation: req.clReservation }) ? 0 : Date.now(),
							budgetWei: req.dailyBudgetWei !== undefined ? budgetCost.toString() : clBudgetedRoute ? '0' : undefined,
							budgetDay: clBudgetedRoute ? budgetReservationDay : undefined,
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
						if (clBudgetedRoute && budgetReservationDay !== undefined && budgetCost > 0n) {
							this.clOriginalBudgetHolds.set(signed.id, { day: budgetReservationDay, wei: budgetCost })
						}
						budgetHeld = 0n
						if (req.clReservation) this.processSignedClRecords.add(`${signed.id}\\n${hash}`)
						if (req.clReservation) this.clAdmission!.recordSigned(req.clReservation, from, nonce, hash)
							this.clSignedHere.add(signed.id)
						return signed
					}
					const seal = () => this.walletSigning ? this.walletSigning(req.array,from,persistSigned) : persistSigned()
					const signed = work ? await work.effect(`tx:${req.chainId}:${from.toLowerCase()}:${nonce}`,seal) : seal()
					if (signed === CONFIRMED_GAS_STANDBY_HOLD) {
							throw new SignerError(ErrorCode.UPSTREAM, 'CL gas standby held the request before key use', { clGasStandbyHold: true })
						}
						if (signed === CONFIRMED_NO_SIGNATURE) {
						throw new SignerError(ErrorCode.NO_IDLE_KEY, 'CL retry qualification or gas estimate changed before key use', { preSignWallet: from })
					}
					await this.notifyPostSign(req.client, from, signed.skipPostSignCheck === true)
					await this.broadcastOrRecover(ctx, st, signed, work)
					// Broadcast accepted: the successful send clears the parent's lastFailure.
					if (req.clReservation && this.records.get(signed.id)?.status === 'sent') this.clAdmission!.clearLastFailure(req.clReservation)
					return signed
				})
				if (!isClDeliveryRecord({ chainId: req.chainId, to: req.to, data: req.data, clReservation: req.clReservation })) this.audit.write({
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
				return summary(this.records.get(rec.id) ?? rec)
			} finally {
				if (budgetHeld !== 0n) this.releaseSpend(req.chainId, from, budgetHeld, budgetReservationDay)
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
		if (isClDeliveryRecord(rec)) return this.broadcastClDelivery(ctx, rec, work)
		const first = work ? await work.effect('tx:' + rec.id, () => this.broadcastOnce(ctx, rec), (result) => result !== 'keep') :
			await this.broadcastOnce(ctx, rec)
		if (first === 'accepted' || first === 'held') return
		if (first === 'absent-reject') {
			if (rec.clReservation || isClWithdrawBatchCall(rec.chainId, rec.to, rec.data)) {
				// Preserve the signed nonce, but remember that this raw was certainly rejected: the next tick observes it and goes straight to replacement.
				this.save({ ...rec, firstBroadcastRejected: true, updatedAt: new Date().toISOString() })
				throw new SignerError(ErrorCode.UPSTREAM, 'CL signed transaction remains reserved after broadcast rejection', { clFailureKind: 'BROADCAST_REJECTED' })
			}
			this.abandonRejected(st, rec)
			throw new SignerError(ErrorCode.UPSTREAM, 'broadcast rejected')
		}
		if (work) throw new SignerError(ErrorCode.UPSTREAM, 'CL broadcast outcome is unknown')
		const second = await this.broadcastOnce(ctx, rec)
		if (second === 'accepted' || second === 'held') return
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

	private async broadcastOnce(ctx: ChainCtx, rec: TxRecord): Promise<'accepted' | 'absent-reject' | 'keep' | 'held'> {
		// Line gate (protocol 49, hold_signed): a held line never hands the raw to the provider. The signed record is kept, is not counted, and waits.
		if (this.clLineDenies('broadcast', rec)) return 'held'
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
	 * CL first broadcast, under the 97fcb02 send protocol. With a scope work the first broadcast runs inside its effect: a keep outcome
	 * keeps the intent open and throws, with exactly one broadcast. Without a scope work, a keep outcome earns the single second broadcast
	 * of the same raw, as 97fcb02 has it. The row is saved as delivering just before the provider is called and becomes sent, with
	 * firstAcceptedAt, only on proof of acceptance. A held line, a stale row, a STOP failure and any unproven outcome never record sent.
	 */
	private async broadcastClDelivery(ctx: ChainCtx, rec: TxRecord, work?: ScopeWork): Promise<void> {
		const first = work ? await work.effect('tx:' + rec.id, () => this.clFirstAttempt(ctx, rec), (result) => result.kind !== 'keep') :
			await this.clFirstAttempt(ctx, rec)
		if (first.kind === 'accepted') { this.recordClAccepted(rec); return }
		if (first.kind === 'held') return
		if (first.kind === 'rejected') {
			if (this.recordClRejected(rec, first.code)) throw new SignerError(ErrorCode.UPSTREAM, 'CL signed transaction remains reserved after broadcast rejection', { clFailureKind: 'BROADCAST_REJECTED' })
			return
		}
		if (first.kind === 'unproven' || work) {
			if (this.recordClUnproven(rec, first.code)) throw new SignerError(ErrorCode.UPSTREAM, 'CL broadcast outcome is unknown')
			return
		}
		// 97fcb02 second broadcast of the same raw, without a scope work only, under its own STOP recheck, line gate and previous-transaction check.
		const second = await this.clSecondAttempt(ctx, rec)
		if (second.kind === 'accepted') { this.recordClAccepted(rec); return }
		if (second.kind === 'held') return
		// A later miss or refusal does not prove the earlier broadcast was dropped.
		if (this.recordClUnproven(rec, second.code)) throw new SignerError(ErrorCode.UPSTREAM, 'broadcast uncertain')
	}

	/**
	 * Replay of a parked signed row, reached only from the trackClCancellation replay branch under its gates. It makes one first broadcast under its
	 * own effect key and no second broadcast. A STOP failure or a held state before the send is a held outcome and the intent clears; a failure
	 * after the send, or any other error, is rethrown. A rejected outcome is recorded as unproven (delivering, PROVIDER_REJECTED) and is never replayed or cancelled here.
	 */
	private async replaySignedCl(ctx: ChainCtx, rec: TxRecord, work: ScopeWork): Promise<void> {
		const attempt = await work.effect('cl-payment-replay:' + rec.id, async (): Promise<ClDeliveryAttempt> => {
			try { return await this.clFirstAttempt(ctx, rec) }
			catch (error) {
				// Still this signed record, same raw and hash: nothing was sent, so the attempt is held and its intent clears normally. Any other failure is rethrown unchanged.
				const current = this.records.get(rec.id)
				if (current?.status === 'signed' && current.raw === rec.raw && current.hash === rec.hash) return { kind: 'held', code: '' }
				throw error
			}
		}, (result) => result.kind !== 'keep')
		if (attempt.kind === 'accepted') { this.recordClAccepted(rec); return }
		if (attempt.kind === 'held') return
		// A rejected outcome also lands here: the row stays delivering with its code and is only observed. The nonce stays occupied until a person handles it.
		if (this.recordClUnproven(rec, attempt.code)) this.audit.write({ event: 'tx.cl_payment.replay_wait', client: rec.client, nonce: rec.nonce, id: rec.id, reason: attempt.code })
	}

	/** The first broadcast: STOP recheck, then the line gate and the previous-transaction check synchronously before the provider is called, then the delivering save. */
	private async clFirstAttempt(ctx: ChainCtx, rec: TxRecord): Promise<ClDeliveryAttempt> {
		// Class 1: a STOP recheck failure throws and the row stays signed.
		await this.checkClStop(rec)
		// Class 4: a line held during the recheck sends nothing.
		if (this.clLineDenies('broadcast', rec)) return { kind: 'held', code: '' }
		this.verifyPreviousTransaction(rec)
		const current = this.records.get(rec.id)
		// Class 5: only a signed row with the same raw and hash is delivered; a concurrent delivery sends nothing.
		if (!current || current.status !== 'signed' || current.raw !== rec.raw || current.hash !== rec.hash) return { kind: 'held', code: '' }
		this.save({ ...current, status: 'delivering', lastSentAt: Date.now(), updatedAt: new Date().toISOString() })
		return this.clProviderCall(ctx, rec)
	}

	/**
	 * Gates of the signed first broadcast, in order. Any unmet or unreadable gate returns false: nothing is broadcast or cancelled and the row stays signed.
	 * Common gate: the record state, the payment line, the STOP recheck, and the latest and pending account nonces both equal the row's nonce.
	 * Then the in-memory identity recheck, then the business gate. A settlement (clReservation) needs no unresolved child evidence and a durable
	 * signed binding; a withdraw batch (no clReservation) needs only the common gate. The guarded settlement check is already at the entry of trackClCancellation.
	 */
	private async signedFirstBroadcastGates(ctx: ChainCtx, rec: TxRecord): Promise<boolean> {
		if (rec.firstAcceptedAt !== undefined || rec.cancel !== undefined || rec.firstBroadcastRejected === true) return false
		if (this.clLineDenies('broadcast', rec)) return false
		try { await this.checkClStop(rec) }
		catch { return false }
		try {
			const latest = await ctx.provider.getTransactionCount(rec.from, 'latest')
			const pending = await ctx.provider.getTransactionCount(rec.from, 'pending')
			if (latest !== rec.nonce || pending !== rec.nonce) return false
		} catch { return false }
		if (this.records.get(rec.id) !== rec || rec.status !== 'signed') return false
		if (!rec.clReservation) return true
		const admission = this.clAdmission
		if (!admission) return false
		try {
			if (admission.hasUnresolvedChildEvidence(rec.clReservation, rec.hash)) return false
			admission.recordSigned(rec.clReservation, rec.from, rec.nonce, rec.hash)
		} catch (error) {
			this.audit.write({ event: 'tx.cl_payment.replay_wait', client: rec.client, nonce: rec.nonce, id: rec.id, reason: errorMessage(error) })
			return false
		}
		return true
	}

	/** The second broadcast of the same raw, reached only without a scope work after a keep outcome. Same gates, in the same order, as the first. */
	private async clSecondAttempt(ctx: ChainCtx, rec: TxRecord): Promise<ClDeliveryAttempt> {
		await this.checkClStop(rec)
		if (this.clLineDenies('broadcast', rec)) return { kind: 'held', code: '' }
		this.verifyPreviousTransaction(rec)
		const current = this.records.get(rec.id)
		if (!current || current.status !== 'delivering' || current.raw !== rec.raw || current.hash !== rec.hash) return { kind: 'held', code: '' }
		return this.clProviderCall(ctx, rec)
	}

	/**
	 * One provider call of the signed raw. accepted needs a returned hash equal to the record's (class 2), or an already-known answer the pool
	 * confirms in full (class 3). An explicit refusal is 97fcb02's: the nonce is absent and the error is a definite reject. Any other answer is keep,
	 * the 97fcb02 outcome that earns the second broadcast; a wrong hash or an unverified already-known answer is unproven and is never sent again.
	 */
	private async clProviderCall(ctx: ChainCtx, rec: TxRecord): Promise<ClDeliveryAttempt> {
		try {
			const response = await ctx.provider.broadcastTransaction(rec.raw)
			const returned = (response as { hash?: unknown } | null | undefined)?.hash
			if (typeof returned === 'string' && returned.toLowerCase() === rec.hash.toLowerCase()) return { kind: 'accepted', code: '' }
			return { kind: 'unproven', code: 'HASH_MISMATCH' }
		} catch (e) {
			if (rpcText(e).includes('already known')) {
				return (await this.poolHoldsOriginal(ctx, rec)) ? { kind: 'accepted', code: '' } : { kind: 'unproven', code: 'ALREADY_KNOWN_UNVERIFIED' }
			}
			const copy = await this.clHashCopy(ctx, rec)
			if (copy === 'match') return { kind: 'accepted', code: '' }
			if (copy === 'mismatch') return { kind: 'unproven', code: 'HASH_MISMATCH' }
			const seen = await this.reconcileNonce(ctx, rec)
			// A reconciled 'ours' is accepted only when the node's copy under the original hash matches in full.
			if (seen === 'ours') return (await this.clHashCopy(ctx, rec)) === 'match' ? { kind: 'accepted', code: '' } : { kind: 'unproven', code: 'HASH_MISMATCH' }
			if (seen === 'absent' && isDefiniteReject(e)) {
				if (rpcText(e).includes('insufficient funds')) {
					this.alerter.send('warn', `funds:${rec.from}`, `broadcast rejected: insufficient funds for ${rec.from}`)
				}
				return { kind: 'rejected', code: 'PROVIDER_REJECTED' }
			}
			return { kind: 'keep', code: 'OUTCOME_UNKNOWN' }
		}
	}

	/** The row is still delivering: the only state from which the first broadcast's outcome is recorded. */
	private clDeliveringRow(rec: TxRecord): TxRecord | undefined {
		const latest = this.records.get(rec.id)
		return latest && latest.status === 'delivering' ? latest : undefined
	}

	private recordClAccepted(rec: TxRecord): void {
		const latest = this.clDeliveringRow(rec)
		if (!latest) return
		const now = new Date().toISOString()
		this.save({ ...latest, status: 'sent', firstAcceptedAt: latest.firstAcceptedAt ?? now, lastSentAt: Date.now(), updatedAt: now })
		this.audit.write({
			event: 'tx.sent', client: rec.client, array: rec.array, chainId: rec.chainId, from: rec.from, to: rec.to, method: rec.method,
			nonce: rec.nonce, gasLimit: rec.gasLimit, hash: rec.hash, idempotencyKey: rec.idempotencyKey,
		})
	}

	/** An explicit refusal of the first broadcast, recorded as 97fcb02 has it: firstBroadcastRejected, the nonce kept, no cancellation here. */
	private recordClRejected(rec: TxRecord, code: string): boolean {
		const latest = this.clDeliveringRow(rec)
		if (!latest) return false
		this.save({ ...latest, status: 'sent', firstBroadcastRejected: true, clDeliveryCode: code, updatedAt: new Date().toISOString() })
		return true
	}

	/** An outcome with no proof: the row stays delivering with its fixed code, and it is never sent again automatically. */
	private recordClUnproven(rec: TxRecord, code: string): boolean {
		const latest = this.clDeliveringRow(rec)
		if (!latest) return false
		this.save({ ...latest, clDeliveryCode: code, updatedAt: new Date().toISOString() })
		return true
	}

	/** Every field the record binds, as the node reports them: a copy under the original hash that differs in one field is not the original. */
	private matchesOriginal(tx: { hash: string; from: string; nonce: number; to: string | null; data: string; chainId: bigint; value: bigint; gasLimit: bigint }, rec: TxRecord): boolean {
		return tx.hash.toLowerCase() === rec.hash.toLowerCase() && tx.from.toLowerCase() === rec.from.toLowerCase() &&
			tx.nonce === rec.nonce && (tx.to ?? '').toLowerCase() === rec.to.toLowerCase() &&
			tx.data.toLowerCase() === rec.data.toLowerCase() && tx.chainId === BigInt(rec.chainId) &&
			tx.value === BigInt(rec.value) && tx.gasLimit === BigInt(rec.gasLimit)
	}

	/** CL only: what the node holds under the original hash, pooled or mined: a full-field match, a different copy, or none. */
	private async clHashCopy(ctx: ChainCtx, rec: TxRecord): Promise<'match' | 'mismatch' | 'none'> {
		try {
			const tx = await ctx.provider.getTransaction(rec.hash)
			if (!tx) return 'none'
			return this.matchesOriginal(tx, rec) ? 'match' : 'mismatch'
		} catch { return 'none' }
	}

	/** The node pool holds the original raw in full: hash, sender, nonce, recipient, value, gas limit, data and chain are the record's, and it is not mined. A lookup error is never proof. */
	private async poolHoldsOriginal(ctx: ChainCtx, rec: TxRecord): Promise<boolean> {
		try {
			const tx = await ctx.provider.getTransaction(rec.hash)
			if (!tx || tx.blockNumber !== null) return false
			return this.matchesOriginal(tx, rec)
		} catch { return false }
	}

	/**
	 * Tracking of a CL row with no proof of first acceptance: signed or delivering, or sent with neither firstAcceptedAt nor a cancellation.
	 * Chain reads only: no replay, no cancellation and no replacement. A delivering row whose pool holds the original in full becomes sent once,
	 * with firstAcceptedAt. A sent row without proof is reported, and an unproven nonce move keeps it stuck.
	 */
	private async trackUnprovenCl(ctx: ChainCtx, rec: TxRecord): Promise<void> {
		if (this.records.get(rec.id) !== rec) return
		const observed = await this.observeClOriginalRead(ctx, rec)
		if (observed.kind === 'included' && observed.receipt) {
			await this.finishObservedClOriginal(ctx, rec, observed.receipt)
			return
		}
		if (rec.status === 'delivering' && await this.poolHoldsOriginal(ctx, rec)) {
			const now = new Date().toISOString()
			this.save({ ...rec, status: 'sent', firstAcceptedAt: rec.firstAcceptedAt ?? now, lastSentAt: Date.now(), updatedAt: now })
			this.audit.write({
				event: 'tx.sent', client: rec.client, array: rec.array, chainId: rec.chainId, from: rec.from, to: rec.to, method: rec.method,
				nonce: rec.nonce, gasLimit: rec.gasLimit, hash: rec.hash, idempotencyKey: rec.idempotencyKey,
			})
			return
		}
		if (rec.status === 'sent') this.alerter.send('warn', 'cl-unproven:' + rec.id, 'CL sent row has no first accepted broadcast; no replay or cancellation is made')
		await this.markStuckIfNonceTaken(ctx, rec)
	}

	/** Baseline non-CL nonce ownership check: a failed transaction lookup is unknown, never proof of another occupant. */
	private async identifyNonce(ctx: ChainCtx, rec: TxRecord): Promise<'original' | 'replacement' | 'other' | 'unknown'> {
		if (rec.hashes.length === 0) return 'unknown'
		let missing = 0
		for (let i = 0; i < rec.hashes.length; i++) {
			try {
				const tx = await ctx.provider.getTransaction(rec.hashes[i]!)
				if (tx) return i === 0 ? 'original' : 'replacement'
				missing++
			} catch { return 'unknown' }
		}
		return missing === rec.hashes.length ? 'other' : 'unknown'
	}

	/**
	 * Finalized nonce movement without a trusted receipt of our own raw is a line fault. Latest is only a postponement hint; every read error waits.
	 * Returns true when the caller must not replay, and leaves the record occupied even when it saves the STUCK classification.
	 */
	private async markStuckIfNonceTaken(ctx: ChainCtx, rec: TxRecord): Promise<boolean> {
		// Non-CL callers retain the generic latest-nonce and transaction-index rule from 439da056.
		if (!this.isClCancellationCandidate(rec)) {
			const latest = await ctx.provider.getTransactionCount(rec.from, 'latest')
			if (latest <= rec.nonce) return false
			const who = await this.identifyNonce(ctx, rec)
			if (who === 'original' || who === 'replacement' || who === 'unknown') return true
			const receipt = await this.ownReceipt(ctx, rec)
			if (receipt === 'settles') return true
			const updated: TxRecord = { ...rec, status: 'stuck', updatedAt: new Date().toISOString() }
			const state = this.state(rec.chainId, rec.from)
			state.inflight.delete(rec.id)
			state.next = null
			try { this.save(updated) }
			finally { this.notifyInflightRelease(rec.chainId, rec.from) }
			this.audit.write({ event: 'tx.stuck', client: rec.client, array: rec.array, chainId: rec.chainId, from: rec.from, nonce: rec.nonce, hash: rec.hash, reason: receipt === 'mismatch' ? 'receipt does not match the record' : 'unidentified nonce occupant' })
			if (receipt === 'mismatch') this.alerter.send('critical', `receipt:${rec.id}`, `receipt of ${rec.id} does not match its record (nonce ${rec.nonce} of ${rec.from}); the record is STUCK and is not resent`)
			else this.alerter.send('critical', `replaced:${rec.id}`, `nonce ${rec.nonce} of ${rec.from} was consumed by a transaction that is not this task`)
			return true
		}
		let finalizedNonce: number
		try { finalizedNonce = await ctx.provider.getTransactionCount(rec.from, 'finalized') }
		catch { return true }
		if (!Number.isSafeInteger(finalizedNonce) || finalizedNonce < 0) return true
		// A latest-only advance may be reorganized or not yet final: consult it only when finalized did not advance.
		if (finalizedNonce <= rec.nonce) {
			let latest: number
			try { latest = await ctx.provider.getTransactionCount(rec.from, 'latest') } catch { return true }
			if (!Number.isSafeInteger(latest) || latest < 0) return true
			return latest > rec.nonce
		}
		// A trusted empty lookup is STUCK evidence only after finalized nonce movement; read errors and own receipts remain waits.
		const receipt = await this.ownReceipt(ctx, rec)
		// Read failure means the nonce evidence cannot be interpreted. A positively observed but
		// unfinalized original is different: it cannot hide an independent finalized nonce advance.
		if (receipt === 'settles' || receipt === 'error') return true
		const mismatch = receipt === 'mismatch'
		// Protocol 47: a finalized nonce advance without proof of our own replacement holds the line until S3 proves the outcome.
		// Opened on every such decision; openCancelUnproven is idempotent per process, so repeats never stack or error. A record signed by an earlier process only alerts (openClS3Fault), so a restart does not re-hold it.
		this.openClS3Fault(rec)
		if (rec.status !== 'stuck') {
			const updated: TxRecord = { ...rec, status: 'stuck', updatedAt: new Date().toISOString() }
			this.state(rec.chainId, rec.from).inflight.add(rec.id)
			this.save(updated)
			this.state(rec.chainId, rec.from).next = Math.max(this.state(rec.chainId, rec.from).next ?? 0, rec.nonce + 1)
			this.audit.write({ event: 'tx.stuck', client: rec.client, array: rec.array, chainId: rec.chainId, from: rec.from, nonce: rec.nonce, hash: rec.hash, reason: mismatch ? 'receipt does not match the record' : 'finalized nonce advanced without own evidence' })
			if (mismatch) this.alerter.send('critical', `receipt:${rec.id}`, `receipt of ${rec.id} does not match its record (nonce ${rec.nonce} of ${rec.from}); the record remains STUCK and occupied`)
			else this.alerter.send('critical', `replaced:${rec.id}`, `finalized nonce ${rec.nonce} of ${rec.from} advanced without verifiable own evidence; the record remains STUCK and occupied`)
		}
		return true
	}

	/**
	 * The receipts of the record's own hashes, read as track reads them. 'settles': one passes the track checks. 'mismatch': a receipt exists but fails
	 * them, so it cannot settle the record. 'none' is a trusted empty result; 'error' is an unavailable read and cannot prove absence.
	 */
	private async ownReceipt(ctx: ChainCtx, rec: TxRecord): Promise<'settles' | 'mismatch' | 'none' | 'wait' | 'error'> {
		if (this.isClCancellationCandidate(rec)) {
			const observed = await this.observeClOriginal(ctx, rec)
			return observed.kind === 'included' ? 'settles' : observed.kind === 'conflict' ? 'mismatch' :
				observed.kind === 'error' ? 'error' : observed.kind === 'wait' ? 'wait' : 'none'
		}
		let found: 'mismatch' | 'none' = 'none'
		for (const hash of rec.hashes) {
			let receipt: TransactionReceipt | null
			try { receipt = await ctx.provider.getTransactionReceipt(hash) }
			catch { return 'error' }
			if (!receipt) continue
			if (receiptPassesChecks(rec, hash, receipt)) return 'settles'
			found = 'mismatch'
		}
		return found
	}

	/** A CL original payment is trusted when the signed journal raw binds every transaction field and its receipt is canonical. */
	private async observeClOriginal(ctx: ChainCtx, rec: TxRecord): Promise<ClOriginalObservation> {
		const observed = await this.observeClOriginalRead(ctx, rec)
		// Protocol 43 withdraw list: a chain-evidence conflict of our own withdrawal opens the line for a signed record only.
		if (observed.kind === 'conflict' && observed.cause && !rec.clReservation && isClWithdrawBatchCall(rec.chainId, rec.to, rec.data)) {
			this.openClLineFault({ lane: 'withdraw', cause: observed.cause }, rec, `${observed.cause}|${rec.hash.toLowerCase()}`)
		}
		return observed
	}

	private async observeClOriginalRead(ctx: ChainCtx, rec: TxRecord): Promise<ClOriginalObservation> {
		let signed: Transaction
		try { signed = Transaction.from(rec.raw) } catch { return { kind: 'conflict' } }
		if (signed.hash?.toLowerCase() !== rec.hash.toLowerCase() || !rec.hashes.some((hash) => hash.toLowerCase() === rec.hash.toLowerCase()) ||
			signed.from?.toLowerCase() !== rec.from.toLowerCase() || signed.chainId !== BigInt(rec.chainId) || signed.nonce !== rec.nonce ||
			signed.to?.toLowerCase() !== rec.to.toLowerCase() || signed.value !== BigInt(rec.value) || signed.data.toLowerCase() !== rec.data.toLowerCase()) {
			return { kind: 'conflict' }
		}
		let receipt: TransactionReceipt | null
		try { receipt = await ctx.provider.getTransactionReceipt(rec.hash) }
		catch { return { kind: 'error' } }
		if (!receipt) return { kind: 'none' }
		if (receipt.hash.toLowerCase() !== signed.hash!.toLowerCase() || receipt.from.toLowerCase() !== signed.from!.toLowerCase() ||
			receipt.to?.toLowerCase() !== signed.to?.toLowerCase() || (receipt.status !== 0 && receipt.status !== 1) ||
			!Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0 || !/^0x[0-9a-f]{64}$/i.test(receipt.blockHash)) {
			return { kind: 'conflict', cause: receiptConflictCause(signed, receipt) }
		}
		try {
			const [chainTx, canonical] = await Promise.all([
				ctx.provider.getTransaction(rec.hash), ctx.provider.getBlock(receipt.blockNumber),
			])
			if (chainTx && (chainTx.hash.toLowerCase() !== signed.hash!.toLowerCase() ||
				chainTx.from.toLowerCase() !== signed.from!.toLowerCase() || chainTx.chainId !== signed.chainId ||
				chainTx.nonce !== signed.nonce || chainTx.to?.toLowerCase() !== signed.to?.toLowerCase() ||
				chainTx.value !== signed.value || chainTx.data.toLowerCase() !== signed.data.toLowerCase())) return { kind: 'conflict', cause: chainConflictCause(signed, chainTx) }
			if (!canonical) return { kind: 'wait' }
			if (canonical.number !== receipt.blockNumber || typeof canonical.hash !== 'string' || canonical.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) return { kind: 'conflict', cause: 'block_mismatch' }
			return { kind: 'included', hash: rec.hash, receipt }
		} catch { return { kind: 'error' } }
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
		const max = req.clReservation !== undefined || isClWithdrawBatchCall(req.chainId, req.to, req.data)
			? 1 : Math.max(1, req.maxInflightPerKey)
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

	private clObservationRecordIdentity(rec: TxRecord): ClObservationRecordIdentity {
		const originalHash = rec.hashes[0] ?? rec.hash
		return {recordId:rec.id,originalHash,signedByProcess:this.processSignedClRecords.has(`${rec.id}\\n${originalHash}`)}
	}

	private signedClTransaction(rec: TxRecord, hash: string): { identity: ClObservedTransactionIdentity; matches: boolean } | undefined {
		try {
			const signed = Transaction.from(rec.raw)
			if (!signed.from || !signed.to || signed.chainId === 0n || !signed.hash) return undefined
			const identity: ClObservedTransactionIdentity = {chainId:Number(signed.chainId),from:signed.from,to:signed.to,nonce:signed.nonce,
				value:signed.value.toString(),data:signed.data,hash:signed.hash}
			const matches = signed.hash.toLowerCase() === hash.toLowerCase() && hash.toLowerCase() === rec.hash.toLowerCase() &&
				signed.chainId === BigInt(rec.chainId) && signed.from.toLowerCase() === rec.from.toLowerCase() &&
				signed.to.toLowerCase() === rec.to.toLowerCase() && signed.nonce === rec.nonce && signed.value === BigInt(rec.value) &&
				signed.data.toLowerCase() === rec.data.toLowerCase()
			return {identity,matches}
		} catch { return undefined }
	}

	private makeClObservation(rec: TxRecord, status: ClSettlementObservation['status'], reason: string, transaction: ClObservedTransactionIdentity | null): ClSettlementObservation {
		const reservation = rec.clReservation!
		const recordIdentity = this.clObservationRecordIdentity(rec)
		transaction ??= this.signedClTransaction(rec,rec.hash)?.identity ?? {chainId:rec.chainId,from:rec.from,to:rec.to,nonce:rec.nonce,value:rec.value,data:rec.data,hash:rec.hash}
		let indexes: number[] = [], keys: string[] = [], unavailable = false
		if (reservation.childId && this.clAdmission) {
			try {
				const payees = this.clAdmission.childPayees(reservation)
				indexes = payees.map((row) => row.index)
				keys = payees.map((row) => row.eventKey)
			} catch { unavailable = true }
		} else unavailable = true
		return {...recordIdentity,status,parent:{client:reservation.client,paymentKey:reservation.paymentKey,fingerprint:reservation.fingerprint},
			child:reservation.childId ? {childId:reservation.childId,indexes} : null,transaction,rows:[],
			disputedKeys:keys.length && status === 'evidence_conflict' ? keys : [],reason,
			...(unavailable ? {keySetReason:'key_set_unavailable' as const} : {})}
	}

	private hasActiveClS5Fault(recordId: string): boolean {
		if (!this.clLineGate) return false
		return this.clLineGate.views(CL_PAYMENT_LINE).some((view) => view.reason === LINE_REASON_PAYMENT_EVIDENCE && view.recordId === recordId)
	}

	private async tick(): Promise<void> {
		if (this.ticking) return
		this.ticking = true
		try {
			// Protocol 49 minute rechecks run first, inside the same ticking guard; a failure is logged and never stops the tick (review O-3).
			try { await this.runClLineRechecks(Date.now()) }
			catch (error) { process.stderr.write(`[tx] CL line recheck: ${errorMessage(error)}\n`) }
			// The stop state is read at most once per tick, and only when a terminal CL record needs it. The value is reused for the
			// rest of this tick; the locked recheck below and track() still read it live.
			let tickStopped: boolean | undefined
			const stoppedThisTick = (): boolean => {
				if (tickStopped === undefined) {
					tickStopped = typeof this.clStop?.admissionGeneration === 'function' && this.clStop.admissionGeneration() === null
				}
				return tickStopped
			}
			for (const rec of [...this.records.values()]) {
				const clRecord = this.isClCancellationCandidate(rec)
				if (!clRecord && rec.status !== 'sent' && rec.status !== 'signed' && rec.status !== 'delivering') continue
				if (rec.clReservation && this.hasActiveClS5Fault(rec.id)) continue
				const terminal = rec.status === 'cancelled' || rec.status === 'reverted' || rec.status === 'mined'
				const stoppedTerminalClRecord = terminal && clRecord && stoppedThisTick()
				const needsFeeSettlement = terminal && clRecord && (rec.feeWei === undefined || rec.feeSettled === false)
				if (rec.status !== 'sent' && rec.status !== 'stuck' && rec.status !== 'signed' && rec.status !== 'delivering' && !(rec.clHandoffComplete === false) && !stoppedTerminalClRecord && !needsFeeSettlement) continue
				const ticket = rec.idempotencyKey ? this.clTicketForPayment(rec.client, rec.idempotencyKey) : undefined
				const keyScope = rec.idempotencyKey && this.isClCancellationCandidate(rec)
					? idempotencyScopeId(rec.client, rec.idempotencyKey) : ticket ? idempotencyScopeId(ticket.client, ticket.paymentKey) : undefined
				const tracked = keyScope ? this.withKeyLock(keyScope, async () => {
					const current = this.records.get(rec.id)
					if (!current) return
					if (current.clReservation && this.hasActiveClS5Fault(current.id)) return
					const curTerminal = current.status === 'cancelled' || current.status === 'reverted' || current.status === 'mined'
					const curStopped = curTerminal && this.isClCancellationCandidate(current) &&
						typeof this.clStop?.admissionGeneration === 'function' && this.clStop.admissionGeneration() === null
					const curNeedsFee = curTerminal && this.isClCancellationCandidate(current) && (current.feeWei === undefined || current.feeSettled === false)
					if (current.status !== 'sent' && current.status !== 'stuck' && current.status !== 'signed' && current.status !== 'delivering' && !(current.clHandoffComplete === false) && !curStopped && !curNeedsFee) return
					await this.track(current, ticket)
				}) : this.track(rec)
				await tracked.catch((e: unknown) => {
					if (rec.clReservation?.childId) this.emitClObservation(this.makeClObservation(rec,'waiting','observation_read_failed',null))
					process.stderr.write(`[tx] track ${rec.id}: ${errorMessage(e)}\n`)
				})
			}
		} finally {
			this.ticking = false
		}
	}

	private async track(rec: TxRecord, ticket?: ClTicket): Promise<void> {
		const ctx = this.chains.get(rec.chainId)
		if (!ctx) {
			if (rec.clReservation?.childId) this.emitClObservation(this.makeClObservation(rec,'waiting','chain_unavailable',null))
			return
		}
		// Before a waiting or conflict return on a candidate record, STUCK is checked as the S3 observer did.
		const stuckIfCandidate = async (): Promise<void> => {
			if (this.isClCancellationCandidate(rec)) await this.markStuckIfNonceTaken(ctx, rec)
		}
		if (this.isClCancellationCandidate(rec) && this.clStop &&
			typeof this.clStop.admissionGeneration === 'function' && this.clStop.admissionGeneration() === null) {
			if (rec.cancel) await this.recoverStoppedClCancellation(ctx, rec)
			else await this.recoverStoppedClPayment(ctx, rec)
			return
		}
		if (rec.status === 'cancelled' || rec.status === 'reverted' || rec.status === 'mined') {
			// A CL payment that has been durably handed off is complete. Do not poll for a post-mined
			// reorg or undo its nonce/idempotency result; the receipt was checked before handoff.
			if (this.isClCancellationCandidate(rec) && rec.clHandoffComplete === true) {
				await this.reconcileTerminalRecord(ctx, rec)
				return
			}
			let terminalEvidence: TransactionReceipt | undefined
			if (this.isClCancellationCandidate(rec)) {
				if (rec.status === 'cancelled') {
					let original: Transaction
					try { original = Transaction.from(rec.raw) } catch { return }
					if (original.hash?.toLowerCase() !== rec.hash.toLowerCase() || original.from?.toLowerCase() !== rec.from.toLowerCase() ||
						original.chainId !== BigInt(rec.chainId) || original.nonce !== rec.nonce || original.to?.toLowerCase() !== rec.to.toLowerCase() ||
						original.value !== BigInt(rec.value) || original.data.toLowerCase() !== rec.data.toLowerCase()) return
					terminalEvidence = await this.verifyFinalizedClCancellation(ctx, rec) ?? undefined
					if (!terminalEvidence) return
				} else {
					const observed = await this.observeClOriginalRead(ctx, rec)
					if (observed.kind !== 'included' || !observed.receipt ||
						(rec.status === 'mined' && observed.receipt.status !== 1) || (rec.status === 'reverted' && observed.receipt.status !== 0)) return
					terminalEvidence = observed.receipt
					if (rec.cancel && this.clStop && typeof this.clStop.reconcileEffects === 'function') {
						const keys = [`tx:${rec.id}`, `cl-payment-replay:${rec.id}`, `cl-cancel-broadcast:${rec.id}:${rec.cancel.hash.toLowerCase()}`]
						await this.clStop.reconcileEffects(keys, async () => observed)
					}
				}
			}
			await this.reconcileTerminalRecord(ctx, rec, terminalEvidence)
			return
		}
		let signedRecord: {identity:ClObservedTransactionIdentity;matches:boolean}|undefined
		if (rec.clReservation) {
			signedRecord = this.signedClTransaction(rec,rec.hash)
			if (!signedRecord?.matches) {
				this.emitClObservation(this.makeClObservation(rec,'evidence_conflict','transaction_mismatch',signedRecord?.identity ?? null))
				this.audit.write({event:'cl.receipt.transaction_mismatch',client:rec.client,paymentKey:rec.clReservation.paymentKey,childId:rec.clReservation.childId,hash:rec.hash,
					chainId:signedRecord?.identity.chainId,from:signedRecord?.identity.from,to:signedRecord?.identity.to,nonce:signedRecord?.identity.nonce,value:signedRecord?.identity.value})
				// A candidate returning here still holds its nonce: a taken nonce makes the record STUCK and raises the critical alarm.
				await stuckIfCandidate()
				return
			}
			if (!this.clJournalTrusted) {
				this.emitClObservation(this.makeClObservation(rec,'evidence_conflict','journal_untrusted',signedRecord!.identity))
				this.audit.write({event:'cl.receipt.journal_untrusted',client:rec.client,paymentKey:rec.clReservation.paymentKey,childId:rec.clReservation.childId,hash:rec.hash})
				return
			}
			// Only a non-guarded parent without a child is bound through the legacy binding; a guarded one is handed off by reconcile.
			if (!rec.clReservation.childId && !isGuardedClSettlement(rec.data) && (!this.clAdmission || !signedRecord ||
				!this.clAdmission.legacyReceiptBinding(rec.clReservation,rec.from,rec.nonce,rec.hash,signedRecord.identity))) {
				this.emitClObservation(this.makeClObservation(rec,'evidence_conflict','legacy_durable_binding_mismatch',signedRecord?.identity ?? null))
				this.audit.write({event:'cl.receipt.legacy_binding_mismatch',client:rec.client,paymentKey:rec.clReservation.paymentKey,hash:rec.hash,from:rec.from,nonce:rec.nonce})
				return
			}
		}
		let pendingProvenObservation: ClSettlementObservation | undefined
		// A withdrawal batch candidate has no child row: it keeps the S3 observer. Every other record is read inline.
		const withdrawCandidate = this.isClCancellationCandidate(rec) && !rec.clReservation
		for (const h of (withdrawCandidate ? [rec.hash] : rec.hashes)) {
			let r: TransactionReceipt | null
			let signedCandidate: {identity:ClObservedTransactionIdentity;matches:boolean}|undefined
			if (withdrawCandidate) {
				const observed = await this.observeClOriginalRead(ctx, rec)
				if (observed.kind === 'error') return
				if (observed.kind === 'wait') {
					await this.markStuckIfNonceTaken(ctx, rec)
					return
				}
				if (observed.kind === 'conflict') {
					await this.markStuckIfNonceTaken(ctx, rec)
					return
				}
				if (observed.kind === 'none') continue
				r = observed.receipt!
			} else {
				r = await ctx.provider.getTransactionReceipt(h)
				if (!r) {
					if (rec.clReservation?.childId) this.emitClObservation(this.makeClObservation(rec,'waiting','receipt_unavailable',null))
					await stuckIfCandidate()
					continue
				}
				if (r.status !== 0 && r.status !== 1) {
					if (rec.clReservation?.childId) this.emitClObservation(this.makeClObservation(rec,'waiting','receipt_status_unavailable',null))
					await stuckIfCandidate()
					return
				}
				if (!receiptPassesChecks(rec, h, r)) {
					if (rec.clReservation) {
						await stuckIfCandidate()
						this.emitClObservation(this.makeClObservation(rec,'evidence_conflict','receipt_identity_mismatch',null))
						this.audit.write({event:'cl.receipt.identity_mismatch',client:rec.client,paymentKey:rec.clReservation.paymentKey,childId:rec.clReservation.childId,hash:h})
						return
					}
					continue
				}
				signedCandidate = rec.clReservation ? this.signedClTransaction(rec,h) : undefined
				if (rec.clReservation && !signedCandidate?.matches) {
					await stuckIfCandidate()
					this.emitClObservation(this.makeClObservation(rec,'evidence_conflict','transaction_mismatch',signedCandidate?.identity ?? null))
					this.audit.write({event:'cl.receipt.transaction_mismatch',client:rec.client,paymentKey:rec.clReservation.paymentKey,childId:rec.clReservation.childId,hash:h,
						chainId:signedCandidate?.identity.chainId,from:signedCandidate?.identity.from,to:signedCandidate?.identity.to,nonce:signedCandidate?.identity.nonce,value:signedCandidate?.identity.value})
					return
				}
				if (signedCandidate && this.isClCancellationCandidate(rec)) {
					// Non-blocking cross-check: a read failure or a missing method is ignored; only a present answer that disagrees with the signed raw is a conflict.
					let onChain: { hash?: string | null; from?: string; to?: string | null; nonce?: number; data?: string } | null | undefined
					try { onChain = typeof ctx.provider.getTransaction === 'function' ? await ctx.provider.getTransaction(h) : undefined }
					catch { onChain = undefined }
					const id = signedCandidate.identity
					if (onChain && (onChain.hash?.toLowerCase() !== h.toLowerCase() || onChain.from?.toLowerCase() !== id.from.toLowerCase() ||
						onChain.to?.toLowerCase() !== id.to.toLowerCase() || onChain.nonce !== id.nonce || onChain.data?.toLowerCase() !== id.data.toLowerCase())) {
						await stuckIfCandidate()
						this.emitClObservation(this.makeClObservation(rec,'evidence_conflict','transaction_mismatch',id))
						this.audit.write({event:'cl.receipt.transaction_mismatch',client:rec.client,paymentKey:rec.clReservation!.paymentKey,childId:rec.clReservation!.childId,hash:h,
							chainId:id.chainId,from:id.from,to:id.to,nonce:id.nonce,value:id.value})
						return
					}
				}
			}
			if (!r) continue
			if (isClWithdrawBatchCall(rec.chainId, rec.to, rec.data)) {
				const canonical = await ctx.provider.getBlock(r.blockNumber)
				if (canonical === null || canonical.number !== r.blockNumber || canonical.hash !== r.blockHash) return
			}
			if (rec.clReservation) {
				let canonical
				try { canonical = await ctx.provider.getBlock(r.blockNumber) }
				catch {
					await stuckIfCandidate()
						if (rec.clReservation.childId) this.emitClObservation(this.makeClObservation(rec,'waiting','canonical_block_read_failed',null))
					return
				}
				if (!canonical) {
					await stuckIfCandidate()
						if (rec.clReservation.childId) this.emitClObservation(this.makeClObservation(rec,'waiting','canonical_block_unavailable',null))
					return
				}
				if (!canonical || canonical.number !== r.blockNumber || canonical.hash !== r.blockHash) {
					await stuckIfCandidate()
						if (rec.clReservation.childId) this.emitClObservation(this.makeClObservation(rec,'evidence_conflict','canonical_block_mismatch',null))
					this.audit.write({event:'cl.receipt.canonical_mismatch',client:rec.client,paymentKey:rec.clReservation.paymentKey,childId:rec.clReservation.childId,
						hash:h,receiptBlock:r.blockNumber,receiptBlockHash:r.blockHash,canonicalBlock:canonical.number,canonicalBlockHash:canonical.hash})
					return
				}
				if (!this.clAdmission) {
					if (rec.clReservation.childId) this.emitClObservation(this.makeClObservation(rec,'evidence_conflict','admission_unavailable',null))
					return
				}
				const guardedChild = Boolean(rec.clReservation.childId && signedCandidate && isGuardedClSettlement(signedCandidate.identity.data))
				const guardedSigned = guardedChild ? signedCandidate : undefined
				if (guardedChild && !this.clJournalTrusted) {
					this.emitClObservation(this.makeClObservation(rec,'evidence_conflict','journal_untrusted',guardedSigned!.identity))
					this.audit.write({event:'cl.receipt.journal_untrusted',client:rec.client,paymentKey:rec.clReservation.paymentKey,childId:rec.clReservation.childId,hash:h})
					return
				}
				if (r.status === 0) {
					if (rec.clReservation.childId) {
						try {
							this.clAdmission.recordChildReverted(rec.clReservation,rec.from,rec.nonce,h)
							this.emitClObservation(this.makeClObservation(rec,'reverted','receipt_reverted',guardedSigned?.identity ?? null))
						} catch (error) {
							const conflict = /does not match its durable child/i.test(errorMessage(error))
							this.emitClObservation(this.makeClObservation(rec,conflict ? 'evidence_conflict' : 'commit_failed',conflict ? 'durable_child_conflict' : 'terminal_commit_failed',guardedSigned?.identity ?? null))
							return
						}
					}
				} else if (rec.clReservation.childId) {
					if (isGuardedClSettlement(rec.data)) {
						const outcome = this.clAdmission.recordChildReceiptOutcome(rec.clReservation,rec.from,rec.nonce,h,rec.to,rec.data,r.logs,
							{hash:h,blockNumber:r.blockNumber,blockHash:r.blockHash},guardedSigned!.identity,this.clObservationRecordIdentity(rec))
						if (outcome.status === 'proven' || outcome.status === 'classified') pendingProvenObservation = outcome
						else this.emitClObservation(outcome)
						const unproven = outcome.rows.filter((row) => row.result === 'UNPROVEN')
						if (unproven.length || outcome.status === 'evidence_conflict' || outcome.status === 'commit_failed') this.audit.write({event:'cl.receipt.payment_unproven',client:rec.client,hash:h,
							rows:unproven.map((row) => ({eventKey:row.eventKey,result:row.result,reason:row.result === 'UNPROVEN' ? row.reason : 'field_mismatch'})),reason:outcome.reason ?? outcome.keySetReason,
							conflicts:outcome.conflicts})
						if (outcome.status === 'commit_failed' || outcome.status === 'evidence_conflict') return
					} else {
						let payees: ReturnType<ClAdmission['childPayees']>
						try { payees = this.clAdmission.childPayees(rec.clReservation) }
						catch {
							const unavailable = this.makeClObservation(rec,'evidence_conflict','key_set_unavailable',this.signedClTransaction(rec,h)?.identity ?? null)
							this.emitClObservation(unavailable)
							this.audit.write({event:'cl.receipt.payment_unproven',client:rec.client,hash:h,reason:'key_set_unavailable'})
							return
						}
						const proven = clReceiptPaymentKeys(rec.to,rec.data,r.logs,new Map(payees.map((row) => [row.eventKey,row.beneficiary])))
						const skipped = clReceiptSkippedKeys(rec.to,rec.data,r.logs)
						const signed = this.signedClTransaction(rec,h)
						const observedTransaction = signed?.identity ?? {chainId:rec.chainId,from:rec.from,to:rec.to,nonce:rec.nonce,value:rec.value,data:rec.data,hash:h}
						let classifications: ReturnType<ClAdmission['recordChildPayments']>
						try { classifications = this.clAdmission.recordChildPayments(rec.clReservation,rec.from,rec.nonce,h,proven ?? [],skipped,rec.data,observedTransaction) }
						catch (error) {
							const conflict = /does not match|binding unavailable|evidence does not belong/i.test(errorMessage(error))
							const reason = conflict ? 'durable_child_conflict' as const : 'commit_failed' as const
							const rows = payees.map((row) => ({eventKey:row.eventKey,result:'UNPROVEN' as const,source:'unproven' as const,reason}))
							const observation: ClSettlementObservation = {...this.clObservationRecordIdentity(rec),status:conflict ? 'evidence_conflict' : 'commit_failed',
								parent:{client:rec.clReservation.client,paymentKey:rec.clReservation.paymentKey,fingerprint:rec.clReservation.fingerprint},
								child:{childId:rec.clReservation.childId,indexes:payees.map((row) => row.index)},transaction:observedTransaction,
								rows,disputedKeys:payees.map((row) => row.eventKey),reason:conflict ? 'durable_child_conflict' : 'row_commit_failed'}
							this.emitClObservation(observation)
							this.audit.write({event:'cl.receipt.payment_unproven',client:rec.client,hash:h,rows,reason:observation.reason})
							return
						}
						const unproven = classifications.filter((row) => row.result === 'UNPROVEN')
						const observation: ClSettlementObservation = {...this.clObservationRecordIdentity(rec),status:unproven.length || !classifications.length ? 'evidence_conflict' : classifications.every((row) => row.result === 'PAID') ? 'proven' : 'classified',
							parent:{client:rec.clReservation.client,paymentKey:rec.clReservation.paymentKey,fingerprint:rec.clReservation.fingerprint},
							child:{childId:rec.clReservation.childId,indexes:payees.map((row) => row.index)},transaction:observedTransaction,
							rows:classifications,disputedKeys:unproven.map((row) => row.eventKey),
							...(!classifications.length ? {keySetReason:'key_set_unavailable' as const,reason:'key_set_unavailable'} : {})}
						if (observation.status === 'proven' || observation.status === 'classified') pendingProvenObservation = observation
						else this.emitClObservation(observation)
						if (unproven.length || !classifications.length) {
							this.audit.write({event:'cl.receipt.payment_unproven',client:rec.client,hash:h,
								rows:unproven.map((row) => ({eventKey:row.eventKey,reason:row.result === 'UNPROVEN' ? row.reason : 'field_mismatch'})),reason:classifications.length ? undefined : 'key_set_unavailable'})
							return
						}
					}
				} else if (!isGuardedClSettlement(rec.data)) {
					// A non-guarded parent without a child settles only through its own receipt. Without this branch it is saved and released with no PAID row.
					if (clReceiptMatches(rec.to,rec.data,r.logs)) {
						const outcome = this.clAdmission.recordLegacyPaidOutcome(rec.clReservation,rec.from,rec.nonce,h,signedCandidate!.identity,this.clObservationRecordIdentity(rec))
						if (outcome.status === 'proven') pendingProvenObservation = outcome
						else {
							this.emitClObservation(outcome)
							this.audit.write({event:'cl.receipt.payment_unproven',client:rec.client,hash:h,reason:outcome.reason ?? outcome.keySetReason,rows:outcome.rows})
							return
						}
					} else {
						this.emitClObservation({...this.makeClObservation(rec,'evidence_conflict','missing_evidence',null),rows:[],disputedKeys:[],keySetReason:'key_set_unavailable'})
						this.audit.write({event:'cl.receipt.payment_unproven',client:rec.client,hash:h,reason:'missing_evidence'})
					}
				}
			}
			if (!this.isClCancellationCandidate(rec)) {
				// Other lines keep 439da056 accounting in S4's order: the terminal is saved first, then the reservation is released and the observed fee is booked.
				const fee = r.gasUsed * (r.gasPrice ?? 0n)
				const previous = this.records.get(rec.id)
				const updated: TxRecord = { ...rec, hash: h, status: r.status === 1 ? 'mined' : 'reverted',
					blockNumber: r.blockNumber, gasUsed: r.gasUsed.toString(), feeWei: fee.toString(), budgetWei: fee.toString(),
					updatedAt: new Date().toISOString(), clHandoffComplete: true }
				try { this.save(updated,false) }
				catch (error) {
					if (!rec.clReservation) throw error
					const base = pendingProvenObservation ?? this.makeClObservation(rec,'commit_failed','journal_commit_failed',signedCandidate?.identity ?? null)
					this.emitClObservation({...base,status:'commit_failed',reason:'journal_commit_failed'})
					this.audit.write({event:'cl.receipt.payment_unproven',client:rec.client,hash:h,reason:'journal_commit_failed',rows:base.rows})
					return
				}
				this.releaseCounted(rec)
				this.addSpend(rec.chainId, rec.from, fee)
				this.state(rec.chainId, rec.from).inflight.delete(rec.id)
				this.refreshUnpriced(rec.chainId, rec.from)
				if (this.terminalPublicationDue(previous, updated)) this.notifyTerminal(updated)
				if (pendingProvenObservation) this.emitClObservation(pendingProvenObservation)
				this.audit.write({ event: `tx.${updated.status}`, client: rec.client, array: rec.array, chainId: rec.chainId,
					from: rec.from, hash: h, nonce: rec.nonce, gasUsed: updated.gasUsed, blockNumber: r.blockNumber })
				return
			}
			const actualFee = r.gasPrice === null || r.gasPrice === undefined ? undefined : r.gasUsed * r.gasPrice
			const feeSettled = actualFee !== undefined
			const originalHold = journalBudgetReservations({ ...rec, cancel: undefined }).filter((entry) => entry.day === journalDay(rec.budgetDay, rec.createdAt.slice(0, 10)))
			const originalDay = journalDay(rec.budgetDay, rec.createdAt.slice(0, 10))
			const updated: TxRecord = {
					...rec, hash: h, status: r.status === 1 ? 'mined' : 'reverted', blockNumber: r.blockNumber,
				gasUsed: r.gasUsed.toString(), feeWei: actualFee?.toString(), feeSettled,
				budgetWei: feeSettled ? actualFee!.toString() : (originalHold.every((entry) => typeof entry.amount === 'bigint') ? originalHold.reduce((sum, entry) => sum + (entry.amount as bigint), 0n).toString() : rec.budgetWei),
				budgetDay: feeSettled ? originalDay : rec.budgetDay,
				dailyBudgetWei: rec.dailyBudgetWei,
				cancel: rec.cancel ? { ...rec.cancel, budgetWei: feeSettled ? '0' : rec.cancel.budgetWei } : undefined,
				// A guarded parent without a child is not handed off here; reconcile completes its handoff. Other records hand off once their rows are saved.
				clHandoffComplete: !rec.clReservation || (!(!rec.clReservation.childId && isGuardedClSettlement(rec.data)) && (r.status === 1 || Boolean(rec.clReservation.childId))),
				updatedAt: new Date().toISOString(),
			}
			const recordIdentity = rec.clReservation ? this.clObservationRecordIdentity(rec) : undefined
			const previous = this.records.get(rec.id)
			try { this.save(updated,false) }
			catch (error) {
				if (!rec.clReservation) throw error
				const base = pendingProvenObservation ?? this.makeClObservation(rec,'commit_failed','journal_commit_failed',signedCandidate?.identity ?? null)
				const failed: ClSettlementObservation = {...base,status:'commit_failed',reason:'journal_commit_failed'}
				this.emitClObservation(failed)
				this.audit.write({event:'cl.receipt.payment_unproven',client:rec.client,hash:h,reason:'journal_commit_failed',rows:failed.rows})
				return
			}
			if (feeSettled) this.settleBudget(rec, updated, actualFee!, originalDay)
			this.refreshUnpriced(rec.chainId, rec.from)
			this.audit.write({ event: `tx.${updated.status}`, client: rec.client, array: rec.array, chainId: rec.chainId, from: rec.from, hash: h, nonce: rec.nonce, gasUsed: updated.gasUsed, blockNumber: r.blockNumber })
			await this.reconcileTerminalRecord(ctx, updated, r, { previous, pendingObservation: pendingProvenObservation, recordIdentity })
			if (rec.cancel && this.clStop && this.isClCancellationCandidate(rec) && typeof this.clStop.reconcileEffects === 'function') {
				const keys = [`tx:${rec.id}`, `cl-payment-replay:${rec.id}`, `cl-cancel-broadcast:${rec.id}:${rec.cancel.hash.toLowerCase()}`]
				await this.clStop.reconcileEffects(keys, async () => ({ kind: 'finalized' as const, hash: h, receipt: r }))
			}
			return
		}
		if (rec.cancel && this.clStop && this.isClCancellationCandidate(rec) &&
			typeof this.clStop.admissionGeneration === 'function' && this.clStop.admissionGeneration() === null) {
			if (await this.recoverStoppedClCancellation(ctx, rec)) return
		}
		if (isClDeliveryRecord(rec) && rec.status === 'signed') {
			// Parked signed row: tracked by the 97fcb02 replay branch of trackClCancellation, under the scope work, the unlocked keyring and
			// the trusted journal. It never enters cancellation here; a signed row past 60 s keeps its nonce.
			if (this.clStop) await this.clStop.withWork(clTxScope(rec), (work) => this.trackClCancellation(ctx, rec, work, ticket))
			return
		}
		if (isClDeliveryRecord(rec) && rec.status === 'delivering') {
			await this.trackUnprovenCl(ctx, rec)
			return
		}
		if (rec.status === 'stuck' && this.isClCancellationCandidate(rec)) {
			// The approved CL STUCK quarantine is read-only and keeps the nonce occupied.
			if (rec.cancel && this.clStop) await this.clStop.withWork(clTxScope(rec), (work) => this.trackClCancellation(ctx, rec, work, ticket))
			else await this.markStuckIfNonceTaken(ctx, rec)
			return
		}
		if (rec.status === 'stuck') {
			// Keep a legacy non-CL STUCK marker intact while retaining its generic same-raw replay path.
			await this.trackAfterReceipt(ctx, rec, undefined, ticket)
			return
		}
		if (rec.clReservation?.childId && typeof this.clAdmission?.hasUnresolvedChildEvidence === 'function' &&
			this.clAdmission.hasUnresolvedChildEvidence(rec.clReservation,rec.hash)) {
			// A durable row dispute is an obligation to observe only. A later missing receipt cannot authorize cancellation or replay.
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
		// A durable S3 intent remains under its original CL lifecycle even if a live feature gate changes after signing.
		return isClWithdrawBatchCall(rec.chainId, rec.to, rec.data) ||
			(isGuardedClSettlement(rec.data) && rec.clReservation !== undefined)
	}

	private signedClCancellation(rec: TxRecord): Transaction | null {
		if (!rec.cancel) return null
		try {
			const signed = Transaction.from(rec.cancel.raw)
			if (signed.hash?.toLowerCase() !== rec.cancel.hash.toLowerCase() || signed.from?.toLowerCase() !== rec.from.toLowerCase() ||
				signed.to?.toLowerCase() !== rec.from.toLowerCase() || signed.chainId !== BigInt(rec.chainId) || signed.nonce !== rec.nonce ||
				signed.value !== 0n || signed.data !== '0x' || signed.gasLimit !== BigInt(rec.cancel.gasLimit) || signed.type !== rec.cancel.type ||
				(signed.type === 2 && (signed.maxFeePerGas !== BigInt(rec.cancel.maxFeePerGas ?? '0') ||
					signed.maxPriorityFeePerGas !== BigInt(rec.cancel.maxPriorityFeePerGas ?? '0'))) ||
				(signed.type === 0 && signed.gasPrice !== BigInt(rec.cancel.gasPrice ?? '0'))) return null
			return signed
		} catch { return null }
	}

	private async verifyFinalizedClCancellation(ctx: ChainCtx, rec: TxRecord): Promise<TransactionReceipt | null> {
		const signed = this.signedClCancellation(rec)
		if (!rec.cancel || !signed) return null
		let receipt: TransactionReceipt | null
		try { receipt = await ctx.provider.getTransactionReceipt(rec.cancel.hash) } catch { return null }
		if (!receipt || receipt.hash.toLowerCase() !== signed.hash!.toLowerCase() || receipt.from.toLowerCase() !== signed.from!.toLowerCase() ||
			receipt.to?.toLowerCase() !== signed.to!.toLowerCase() || receipt.status !== 1 || !Number.isSafeInteger(receipt.blockNumber) ||
			!/^0x[0-9a-f]{64}$/i.test(receipt.blockHash)) return null
		try {
			const [tx, finalized, canonical] = await Promise.all([
				ctx.provider.getTransaction(rec.cancel.hash), ctx.provider.getBlock('finalized'), ctx.provider.getBlock(receipt.blockNumber),
			])
			if (tx && (tx.hash.toLowerCase() !== signed.hash!.toLowerCase() || tx.from.toLowerCase() !== signed.from!.toLowerCase() ||
				tx.chainId !== signed.chainId || tx.nonce !== signed.nonce || tx.to?.toLowerCase() !== signed.to!.toLowerCase() ||
				tx.value !== 0n || tx.data !== '0x' || tx.gasLimit !== signed.gasLimit || tx.type !== signed.type ||
				(signed.type === 2 && (tx.maxFeePerGas !== signed.maxFeePerGas || tx.maxPriorityFeePerGas !== signed.maxPriorityFeePerGas)) ||
				(signed.type === 0 && tx.gasPrice !== signed.gasPrice))) return null
			if (!finalized || receipt.blockNumber > finalized.number || canonical?.number !== receipt.blockNumber ||
				typeof canonical.hash !== 'string' || canonical.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) return null
			return receipt
		} catch { return null }
	}

	private async recoverStoppedClPayment(ctx: ChainCtx, rec: TxRecord): Promise<boolean> {
		if (!this.clStop || !this.isClCancellationCandidate(rec)) return false
		const observed = await this.observeClOriginalRead(ctx, rec)
		if (observed.kind !== 'included' || !observed.receipt) return false
		const terminalStatus = observed.receipt.status === 1 ? 'mined' : 'reverted'
		if (TERMINAL_TX_STATUSES.has(rec.status) && rec.status !== terminalStatus) return false
		const result = await this.clStop.reconcileEffects([`tx:${rec.id}`, `cl-payment-replay:${rec.id}`], async () => observed)
		if (result.kind === 'unknown') return false
		if (rec.status === terminalStatus) await this.reconcileTerminalRecord(ctx, rec, observed.receipt)
		else await this.finishObservedClOriginal(ctx, rec, observed.receipt)
		return true
	}

	private async recoverStoppedClCancellation(ctx: ChainCtx, rec: TxRecord): Promise<boolean> {
		if (!this.clJournalTrusted || !this.clStop || !this.isClCancellationCandidate(rec)) return false
		const current = this.records.get(rec.id) ?? rec
		if (!current.cancel || !this.signedClCancellation(current)) return false
		const keys = [
			`tx:${rec.id}`,
			`cl-payment-replay:${rec.id}`,
			`cl-cancel-sign:${rec.id}`,
			`cl-cancel-broadcast:${rec.id}:${current.cancel.hash.toLowerCase()}`,
		]
		// Prefer the original payment if its exact signed transaction is now included. The
		// same validated receipt is used both to reconcile old STOP intents and finish SQLite.
		const original = await this.observeClOriginalRead(ctx, current)
		if (original.kind === 'included' && original.receipt) {
			const terminalStatus = original.receipt.status === 1 ? 'mined' : 'reverted'
			if (TERMINAL_TX_STATUSES.has(current.status) && current.status !== terminalStatus) return false
			const result = await this.clStop.reconcileEffects(keys, async () => original)
			if (result.kind === 'unknown') return false
			if (current.status === terminalStatus) await this.reconcileTerminalRecord(ctx, current, original.receipt)
			else await this.finishObservedClOriginal(ctx, current, original.receipt)
			return true
		}
		if (original.kind === 'error' || original.kind === 'conflict' || original.kind === 'wait') return false
		if (TERMINAL_TX_STATUSES.has(current.status) && current.status !== 'cancelled') return false
		const receipt = await this.verifyFinalizedClCancellation(ctx, current)
		if (!receipt) return false
		const evidence = { kind: 'cancelled' as const, receipt }
		const result = await this.clStop.reconcileEffects(keys, async () => evidence)
		if (result.kind === 'unknown') return false
		if (current.status === 'cancelled') await this.reconcileTerminalRecord(ctx, current, receipt)
		else await this.finishClCancellation(current, receipt)
		return true
	}

	private async finishObservedClOriginal(ctx: ChainCtx, rec: TxRecord, receipt: TransactionReceipt): Promise<void> {
		const current = this.records.get(rec.id) ?? rec
		const expectedStatus = receipt.status === 1 ? 'mined' : 'reverted'
		if (current.status === 'cancelled') return
		if (current.status === 'mined' || current.status === 'reverted') {
			if (current.status !== expectedStatus) return
			await this.reconcileTerminalRecord(ctx, current, receipt)
			return
		}
		const recordIdentity = current.clReservation ? this.clObservationRecordIdentity(current) : undefined
		const previous = this.records.get(current.id)
		const actualFee = receipt.gasPrice === null || receipt.gasPrice === undefined ? undefined : receipt.gasUsed * receipt.gasPrice
		const originalHold = journalBudgetReservations({ ...current, cancel: undefined }).filter((entry) => entry.day === journalDay(current.budgetDay, current.createdAt.slice(0, 10)))
		const originalDay = journalDay(current.budgetDay, current.createdAt.slice(0, 10))
		const feeSettled = actualFee !== undefined
		const updated: TxRecord = {
			...current, hash: current.hash, status: expectedStatus, blockNumber: receipt.blockNumber,
			gasUsed: receipt.gasUsed.toString(), feeWei: actualFee?.toString(), feeSettled,
			budgetWei: feeSettled ? actualFee!.toString() : (originalHold.every((entry) => typeof entry.amount === 'bigint') ? originalHold.reduce((sum, entry) => sum + (entry.amount as bigint), 0n).toString() : current.budgetWei),
			budgetDay: feeSettled ? originalDay : current.budgetDay, dailyBudgetWei: current.dailyBudgetWei,
			cancel: current.cancel ? { ...current.cancel, budgetWei: feeSettled ? '0' : current.cancel.budgetWei } : undefined,
			clHandoffComplete: current.clReservation ? false : true, updatedAt: new Date().toISOString(),
		}
		try {
			this.save(updated, false)
		} catch (error) {
			if (!current.clReservation) throw error
			const base = this.makeClObservation(current, 'commit_failed', 'journal_commit_failed', this.signedClTransaction(current, current.hash)?.identity ?? null)
			const failed: ClSettlementObservation = { ...base, status: 'commit_failed', reason: 'journal_commit_failed' }
			this.emitClObservation(failed)
			this.audit.write({ event: 'cl.receipt.payment_unproven', client: current.client, hash: current.hash, reason: 'journal_commit_failed', rows: failed.rows })
			throw error
		}
		if (feeSettled && current.feeSettled !== true) this.settleBudget(current, updated, actualFee!, originalDay)
		this.refreshUnpriced(current.chainId, current.from)
		await this.reconcileTerminalRecord(ctx, updated, receipt, { previous, recordIdentity })
		this.audit.write({ event: `tx.${updated.status}`, client: current.client, array: current.array, chainId: current.chainId, from: current.from, hash: current.hash, nonce: current.nonce, gasUsed: updated.gasUsed, blockNumber: receipt.blockNumber })
	}

	private async trackClCancellation(ctx: ChainCtx, rec: TxRecord, work?: ScopeWork, ticket?: ClTicket): Promise<void> {
		if (!work || !this.keyring.unlocked || !this.clJournalTrusted) return
		if (rec.clReservation && (!this.clAdmission || !isGuardedClSettlement(rec.data))) return
		if (this.records.get(rec.id) !== rec) return
		this.verifyPreviousTransaction(rec)
		const included = await this.observeClOriginalRead(ctx, rec)
		if (included.kind === 'included' && included.receipt) {
			await this.finishObservedClOriginal(ctx, rec, included.receipt)
			return
		}

		if (rec.cancel) {
			let cancelTx: Transaction
			try { cancelTx = Transaction.from(rec.cancel.raw) }
			catch { this.alerter.send('critical', `cl-cancel-journal:${rec.id}`, 'CL cancellation journal raw is invalid; the signed record remains reserved'); return }
			if (cancelTx.hash !== rec.cancel.hash || cancelTx.from !== getAddress(rec.from) || cancelTx.to !== getAddress(rec.from) ||
				cancelTx.value !== 0n || cancelTx.data !== '0x' || cancelTx.nonce !== rec.nonce || cancelTx.chainId !== BigInt(rec.chainId)) {
				this.alerter.send('critical', `cl-cancel-journal:${rec.id}`, 'CL cancellation does not match its wallet, nonce, or zero-value self-transfer; the record remains reserved')
				return
			}
			const original = await this.observeClOriginalRead(ctx, rec)
			if (original.kind === 'included' && original.receipt) {
				await this.finishObservedClOriginal(ctx, rec, original.receipt)
				return
			}
			if (original.kind !== 'none') return
			let cancellationReceipt: TransactionReceipt | null
			try { cancellationReceipt = await ctx.provider.getTransactionReceipt(rec.cancel.hash) }
			catch (error) {
				this.audit.write({ event: 'tx.cl_cancel.observe_wait', client: rec.client, id: rec.id, reason: errorMessage(error) })
				return
			}
			if (cancellationReceipt) {
				const finalizedCancellation = await this.verifyFinalizedClCancellation(ctx, rec)
				if (finalizedCancellation) await this.finishClCancellation(rec, finalizedCancellation)
				else await this.markStuckIfNonceTaken(ctx, rec)
				return
			}
			if (await this.markStuckIfNonceTaken(ctx, rec) || rec.status === 'stuck') return
			if (Date.now() - rec.cancel.lastSentAt < ctx.cfg.resendAfterMs) return
			await this.checkClStop(rec)
			this.requireWalletOwner(rec.array, rec.from, true)
			const replay = { ...rec, cancel: { ...rec.cancel, lastSentAt: Date.now() }, updatedAt: new Date().toISOString() }
			this.save(replay)
			await this.broadcastClCancel(ctx, replay, work)
			return
		}

		// Observation basis: the later of createdAt and firstAcceptedAt, so a time never moves earlier and no cancel comes sooner than before.
		// An unparseable time (NaN) returns here: no replay and no cancellation.
		const basis = rec.firstAcceptedAt === undefined ? Date.parse(rec.createdAt) : Math.max(Date.parse(rec.createdAt), Date.parse(rec.firstAcceptedAt))
		const age = Date.now() - basis
		if (!Number.isFinite(age)) return
		const originalReceipt = await this.ownReceipt(ctx, rec)
		if (originalReceipt === 'error' || originalReceipt === 'settles') return
		if (originalReceipt === 'mismatch') {
			await this.markStuckIfNonceTaken(ctx, rec)
			return
		}
		if (originalReceipt === 'wait') {
			// An explicitly observed but not-yet-finalized original waits by itself. Still inspect
			// finalized nonce independently; if it moved, preserve the CL STUCK quarantine.
			await this.markStuckIfNonceTaken(ctx, rec)
			return
		}
		if (await this.markStuckIfNonceTaken(ctx, rec)) return
		// Signed first broadcast: a CL delivery row still signed has never been handed to the provider. lastSentAt and resendAfterMs are not read
		// here, and the observation age above does not gate it (an unparseable time has already returned). Every unmet gate returns without a broadcast or a cancellation; the row stays signed.
		if (rec.status === 'signed' && isClDeliveryRecord(rec)) {
			if (!await this.signedFirstBroadcastGates(ctx, rec)) return
			await this.replaySignedCl(ctx, rec, work)
			return
		}
		if (age < 60_000 && rec.firstBroadcastRejected !== true) {
			// Line gate (protocol 49): a held line does not replay the original raw.
			if (this.clLineDenies('broadcast', rec)) return
			if (Date.now() - rec.lastSentAt < ctx.cfg.resendAfterMs) return
			await this.checkClStop(rec)
			// A sent replay re-checks the line after the STOP review and again right before the provider call: a hold that arrives
			// in between sends nothing and writes no lastSentAt.
			if (this.clLineDenies('broadcast', rec)) return
			if (rec.clReservation) this.clAdmission!.recordSigned(rec.clReservation, rec.from, rec.nonce, rec.hash)
			try {
				await work.effect('cl-payment-replay:' + rec.id, async () => {
					// The row is saved and broadcast only while it is still this snapshot: a record that changed during the lock wait is left alone.
					if (this.records.get(rec.id) !== rec) return
					if (this.clLineDenies('broadcast', rec)) return
					this.save({ ...rec, lastSentAt: Date.now(), updatedAt: new Date().toISOString() })
					try { await ctx.provider.broadcastTransaction(rec.raw) }
					catch (error) { if (!rpcText(error).includes('already known')) throw error }
				})
			} catch (error) {
				this.audit.write({ event: 'tx.cl_payment.replay_wait', client: rec.client, nonce: rec.nonce, id: rec.id, reason: errorMessage(error) })
			}
			return
		}
		if (rec.status === 'signed') return
		// Line gate (protocol 49, hold_record): a held line signs no second transaction (the S3 replacement) and changes no wallet.
		if (this.clLineDenies('replace', rec)) return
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
		let balance: bigint
		try { balance = await ctx.provider.getBalance(rec.from) }
		catch (error) { throw new SignerError(ErrorCode.UPSTREAM, `CL cancellation balance read failed: ${errorMessage(error)}`) }
		try { this.balanceObserver?.(rec.chainId, rec.from, balance) } catch { /* observation must not change the existing balance gate */ }
		if (balance < reserveCost) {
			const reason = `CL cancellation cannot cover worst-case gas ${reserveCost}`
			this.alerter.send('warn', `gas-skip:${rec.from}`, reason)
			return
		}
		const originalHold = this.clOriginalBudgetHolds.get(rec.id)
		const cancellationDay = utcDay()
		const dailyBudget = this.dailyBudgetFor(rec)
		let additional = 0n
		if (dailyBudget === undefined) {
			this.alerter.send('warn', `cl-cancel-budget:${rec.id}`, 'CL cancellation waits because the applicable daily-budget configuration is unknown')
			return
		}
		if (dailyBudget !== null) {
			const originalToday = originalHold?.day === cancellationDay ? originalHold.wei : 0n
			additional = reserveCost > originalToday ? reserveCost - originalToday : 0n
			if (!this.tryReserve(rec.chainId, rec.from, additional, dailyBudget, cancellationDay)) {
				this.audit.write({ event: 'tx.cl_cancel.budget', client: rec.client, from: rec.from, nonce: rec.nonce, id: rec.id })
				this.alerter.send('warn', `cl-cancel-budget:${rec.id}`, `CL cancellation waits because the daily gas budget is reached for ${rec.from}`)
				return
			}
		}
		const tx = Transaction.from({
			type: rec.type, chainId: rec.chainId, nonce: rec.nonce, to: rec.from, data: '0x', value: 0n, gasLimit,
			...(rec.type === 2 ? { maxFeePerGas: maxFee!, maxPriorityFeePerGas: priority! } : { gasPrice: gasPrice! }),
		})
		let durableWriteAttempted = false
		let persisted = false
		let signed: TxRecord
		try {
			await this.checkClStop(rec)
			const result = await work.effect('cl-cancel-sign:' + rec.id, async () => {
				try {
					this.requireWalletOwner(rec.array, rec.from, true)
					await this.checkClStop(rec)
				} catch (error) {
					// This scope effect has not signed or broadcast; a STOP refusal is a completed, safe wait.
					return { kind: 'wait' as const, error }
				}
				let raw: string
				let hash: string
				try {
					raw = this.walletSigning ? this.walletSigning(rec.array, rec.from, () => this.keyring.signTransaction(rec.from, tx)) : this.keyring.signTransaction(rec.from, tx)
					hash = Transaction.from(raw).hash!
				} catch (error) {
					return { kind: 'wait' as const, error }
				}
				const cancel: CancelRecord = {
					hash, raw, createdAt: new Date().toISOString(), lastSentAt: Date.now(), gasLimit: gasLimit.toString(), type: rec.type,
					gasPrice: gasPrice?.toString(), maxFeePerGas: maxFee?.toString(), maxPriorityFeePerGas: priority?.toString(),
					budgetWei: dailyBudget !== null ? additional.toString() : '0',
					budgetDay: dailyBudget !== null ? cancellationDay : undefined,
				}
				const updated = { ...rec, cancel, updatedAt: new Date().toISOString() }
				durableWriteAttempted = true
				this.save(updated)
				persisted = true
				return { kind: 'signed' as const, record: updated }
			}, () => true)
			if (result.kind === 'wait') throw result.error
			signed = result.record
		} catch (error) {
			if (!durableWriteAttempted && !persisted && additional > 0n) this.releaseSpend(rec.chainId, rec.from, additional, cancellationDay)
			throw error
		}
		await this.notifyPostSign(rec.client, rec.from, rec.skipPostSignCheck === true)
		await this.broadcastClCancel(ctx, signed, work)
	}

	private async broadcastClCancel(ctx: ChainCtx, rec: TxRecord, work: ScopeWork): Promise<void> {
		if (!rec.cancel) return
		// Line gate (protocol 49): a held line does not broadcast the journaled cancellation; it is kept and not counted.
		if (this.clLineDenies('broadcast', rec)) return
		const cancel = Transaction.from(rec.cancel.raw)
		if (cancel.hash !== rec.cancel.hash || cancel.from !== getAddress(rec.from) || cancel.to !== getAddress(rec.from) ||
			cancel.value !== 0n || cancel.data !== '0x' || cancel.nonce !== rec.nonce || cancel.chainId !== BigInt(rec.chainId)) {
			this.alerter.send('critical', `cl-cancel-journal:${rec.id}`, 'CL cancellation raw no longer matches its signed wallet, nonce, or zero-value self-transfer')
			return
		}
		this.requireWalletOwner(rec.array, rec.from, true)
		await this.checkClStop(rec)
		const attempt = (rec.cancel.broadcastAttempts ?? 0) + 1
		const attemptRecord: TxRecord = { ...rec, cancel: { ...rec.cancel, broadcastAttempts: attempt, lastSentAt: Date.now(), broadcastOutcome: 'unknown' }, updatedAt: new Date().toISOString() }
		this.save(attemptRecord)
		let outcome: NonNullable<CancelRecord['broadcastOutcome']> = 'unknown'
		try {
			const result = await work.effect(`cl-cancel-broadcast:${rec.id}:${rec.cancel.hash.toLowerCase()}`, async () => {
				this.requireWalletOwner(rec.array, rec.from, true)
				await this.checkClStop(rec)
				try {
					await ctx.provider.broadcastTransaction(rec.cancel!.raw)
					return { kind: 'accepted' as const }
				} catch (error) {
					if (rpcText(error).includes('already known')) return { kind: 'accepted' as const }
					if (isDefiniteReject(error)) {
						try {
							const [seen, pending] = await Promise.all([
								ctx.provider.getTransaction(rec.cancel!.hash),
								ctx.provider.getTransactionCount(rec.from, 'pending'),
							])
							if (!seen && pending <= rec.nonce) return { kind: 'rejected' as const }
						} catch { /* absence is not established; preserve the unresolved intent */ }
					}
					throw error
				}
			}, () => true, true)
			// The stable key and raw hash bind this outcome to one replay-safe transaction effect.
			outcome = result.kind
		} catch (error) {
			this.audit.write({ event: 'tx.cl_cancel.wait', client: rec.client, nonce: rec.nonce, id: rec.id, reason: errorMessage(error) })
		}
		const current = this.records.get(rec.id) ?? attemptRecord
		this.save({ ...current, cancel: { ...current.cancel!, broadcastOutcome: outcome }, updatedAt: new Date().toISOString() })
	}

	private async finishClCancellation(rec: TxRecord, receipt: TransactionReceipt): Promise<void> {
		const current = this.records.get(rec.id) ?? rec
		if (!current.cancel) return
		if (current.status === 'cancelled') {
			await this.reconcileTerminalRecord(this.chain(current.chainId), current, receipt)
			return
		}
		const previous = this.records.get(current.id)
		const actualFee = receipt.gasPrice === null || receipt.gasPrice === undefined ? undefined : receipt.gasUsed * receipt.gasPrice
		const cancelDay = journalDay(current.cancel.budgetDay, current.cancel.createdAt.slice(0, 10))
		const originalEntries = journalBudgetReservations({ ...current, cancel: undefined })
		const originalKnown = originalEntries.every((entry) => typeof entry.amount === 'bigint')
		const feeSettled = actualFee !== undefined
		const updated: TxRecord = {
			...current, status: 'cancelled', blockNumber: undefined, gasUsed: receipt.gasUsed.toString(), feeWei: actualFee?.toString(), feeSettled,
			budgetWei: feeSettled ? actualFee!.toString() : (originalKnown ? originalEntries.reduce((sum, entry) => sum + (entry.amount as bigint), 0n).toString() : current.budgetWei),
			budgetDay: feeSettled ? cancelDay : current.budgetDay,
			dailyBudgetWei: current.dailyBudgetWei,
			cancel: { ...current.cancel, budgetWei: feeSettled ? '0' : current.cancel.budgetWei, budgetDay: cancelDay, feeWei: actualFee?.toString() },
			clHandoffComplete: current.clReservation ? false : true, updatedAt: new Date().toISOString(),
		}
		try {
			this.save(updated, false)
		} catch (error) {
			if (!current.clReservation) throw error
			const base = this.makeClObservation(current, 'commit_failed', 'journal_commit_failed', this.signedClTransaction(current, current.hash)?.identity ?? null)
			const failed: ClSettlementObservation = { ...base, status: 'commit_failed', reason: 'journal_commit_failed' }
			this.emitClObservation(failed)
			this.audit.write({ event: 'cl.receipt.payment_unproven', client: current.client, hash: current.hash, reason: 'journal_commit_failed', rows: failed.rows })
			throw error
		}
		if (actualFee !== undefined && current.feeSettled !== true) this.settleBudget(current, updated, actualFee, cancelDay)
		this.refreshUnpriced(current.chainId, current.from)
		await this.reconcileTerminalRecord(this.chain(current.chainId), updated, receipt, { previous })
		this.audit.write({ event: 'tx.cancelled', client: current.client, chainId: current.chainId, from: current.from, nonce: current.nonce, paymentHash: current.hash, cancelHash: current.cancel.hash })
	}

	private settleBudget(previous: TxRecord, terminal: TxRecord, actualFee: bigint, day: string): void {
		this.releaseCounted(previous)
		this.addSpend(terminal.chainId, terminal.from, actualFee, day)
	}

	private releaseCancellationHold(rec: TxRecord): void {
		const raw = rec.cancel?.budgetWei
		if (raw === undefined) return
		try {
			const amount = BigInt(raw)
			if (amount > 0n) this.releaseSpend(rec.chainId, rec.from, amount, journalDay(rec.cancel?.budgetDay, rec.cancel?.createdAt.slice(0, 10) ?? rec.createdAt.slice(0, 10)))
		} catch { /* unpriced reservation remains blocked; never synthesize a release */ }
	}

	private verifyClParentPayment(
		rec: TxRecord,
		receipt: TransactionReceipt,
		signedIdentity: ClObservedTransactionIdentity,
		recordIdentity: ClObservationRecordIdentity,
	): { ok: true; observation: ClSettlementObservation } | { ok: false } {
		if (!this.clAdmission || !this.clJournalTrusted || !rec.clReservation) return { ok: false }
		if (!clReceiptMatches(rec.to, rec.data, receipt.logs)) {
			const outcome = this.makeClObservation(rec, 'evidence_conflict', 'missing_evidence', signedIdentity)
			this.emitClObservation({ ...outcome, rows: [], disputedKeys: [], keySetReason: 'key_set_unavailable' })
			this.audit.write({ event: 'cl.receipt.payment_unproven', client: rec.client, hash: rec.hash, reason: 'missing_evidence' })
			return { ok: false }
		}
		const outcome = this.clAdmission.recordLegacyPaidOutcome(rec.clReservation, rec.from, rec.nonce, rec.hash, signedIdentity, recordIdentity)
		if (outcome.status !== 'proven') {
			this.emitClObservation(outcome)
			this.audit.write({ event: 'cl.receipt.payment_unproven', client: rec.client, hash: rec.hash, reason: outcome.reason ?? outcome.keySetReason, rows: outcome.rows })
			return { ok: false }
		}
		return { ok: true, observation: outcome }
	}

	private completeClTerminalHandoff(
		rec: TxRecord,
		cancelEvidence: CancelReleaseEvidence | undefined,
		options: { previous?: TxRecord; pendingObservation?: ClSettlementObservation } = {},
	): void {
		const current = this.records.get(rec.id)
		if (!current || current.id !== rec.id || current.hash.toLowerCase() !== rec.hash.toLowerCase()) return
		if (current.clReservation && current.clHandoffComplete !== true) return
		const state = this.state(current.chainId, current.from)
		if (state.inflight.delete(current.id)) this.notifyInflightRelease(current.chainId, current.from)
		if (cancelEvidence && this.isClCancellationCandidate(current)) {
			this.releaseClS3Fault(current, cancelEvidence)
		}
		if (options.pendingObservation) this.emitClObservation(options.pendingObservation)
		if (options.previous !== undefined && this.terminalPublicationDue(options.previous, current)) {
			this.notifyTerminal(current)
		}
	}

	/** Retry only durable terminal bookkeeping and fee observation; this method never signs or broadcasts. */
	private async reconcileTerminalRecord(
		ctx: ChainCtx,
		saved: TxRecord,
		observedReceipt?: TransactionReceipt,
		options: { previous?: TxRecord; pendingObservation?: ClSettlementObservation; recordIdentity?: ClObservationRecordIdentity } = {},
	): Promise<void> {
		let rec = this.records.get(saved.id) ?? saved
		const currentBudget = this.dailyBudgetFor(rec)
		const terminal = rec.status === 'mined' || rec.status === 'reverted' || rec.status === 'cancelled'
		if (terminal && currentBudget === undefined && (rec.feeWei === undefined || rec.feeSettled !== true)) {
			this.alerter.send('warn', `cl-cancel-budget:${rec.id}`, 'terminal CL fee reconciliation waits because the applicable daily-budget configuration is unknown')
		}
		if (terminal && rec.feeWei === undefined) {
			const feeHash = rec.status === 'cancelled' ? rec.cancel?.hash : rec.hash
			if (feeHash) {
				try {
					const receipt = observedReceipt ?? await ctx.provider.getTransactionReceipt(feeHash)
					if (receipt && receipt.gasPrice !== null && receipt.gasPrice !== undefined &&
						receipt.hash.toLowerCase() === feeHash.toLowerCase() && receipt.from.toLowerCase() === rec.from.toLowerCase() &&
						receipt.to?.toLowerCase() === (rec.status === 'cancelled' ? rec.from : rec.to).toLowerCase() &&
						receipt.status === (rec.status === 'reverted' ? 0 : 1)) {
						let finalizedAndCanonical = observedReceipt !== undefined
						if (!observedReceipt) {
							const canonical = await ctx.provider.getBlock(receipt.blockNumber)
							if ((rec.clReservation || this.isClCancellationCandidate(rec)) && rec.status !== 'cancelled') {
								finalizedAndCanonical = Boolean(canonical?.number === receipt.blockNumber && canonical.hash === receipt.blockHash)
							} else {
								const finalized = await ctx.provider.getBlock('finalized')
								finalizedAndCanonical = Boolean(finalized && receipt.blockNumber <= finalized.number && canonical?.number === receipt.blockNumber && canonical.hash === receipt.blockHash)
							}
						}
						if (finalizedAndCanonical) {
							const actualFee = receipt.gasUsed * receipt.gasPrice
							const day = rec.status === 'cancelled' ? journalDay(rec.cancel?.budgetDay, rec.cancel?.createdAt.slice(0, 10) ?? rec.createdAt.slice(0, 10)) : journalDay(rec.budgetDay, rec.createdAt.slice(0, 10))
							const updated = { ...rec, feeWei: actualFee.toString(), feeSettled: false, updatedAt: new Date().toISOString(),
								...(rec.cancel ? { cancel: { ...rec.cancel, feeWei: actualFee.toString() } } : {}) }
							this.save(updated, false)
							rec = updated
						}
					}
				} catch (error) {
					this.audit.write({ event: 'tx.terminal.fee_wait', client: rec.client, id: rec.id, reason: errorMessage(error) })
				}
			}
		}
		if (terminal && rec.feeWei !== undefined && rec.feeSettled === false) {
			try {
				const actualFee = BigInt(rec.feeWei)
				const day = rec.status === 'cancelled' ? journalDay(rec.cancel?.budgetDay, rec.cancel?.createdAt.slice(0, 10) ?? rec.createdAt.slice(0, 10)) : journalDay(rec.budgetDay, rec.createdAt.slice(0, 10))
				const updated = { ...rec, feeSettled: true, budgetWei: actualFee.toString(), budgetDay: day,
					dailyBudgetWei: rec.dailyBudgetWei,
					cancel: rec.cancel ? { ...rec.cancel, budgetWei: '0', feeWei: actualFee.toString() } : undefined,
					updatedAt: new Date().toISOString() }
				this.save(updated, false)
				this.settleBudget(rec, updated, actualFee, day)
				rec = updated
			} catch (error) {
				this.audit.write({ event: 'tx.terminal.fee_wait', client: rec.client, id: rec.id, reason: errorMessage(error) })
			}
		}
		const cancelEvidence: CancelReleaseEvidence | undefined = rec.status === 'cancelled'
			? 'own_cancel_final'
			: (rec.status === 'mined' || rec.status === 'reverted') && rec.hashes.some((hash) => hash.toLowerCase() === rec.hash.toLowerCase()) && rec.hash.toLowerCase() !== rec.cancel?.hash.toLowerCase()
				? 'original_final'
				: undefined
		if (rec.clReservation && rec.clHandoffComplete === false) {
			// The row observation is published only after the handoff's journal save (S4's publish-after-journal order).
			let handoffObservation: ClSettlementObservation | undefined = options.pendingObservation
			const recordIdentity = options.recordIdentity ?? this.clObservationRecordIdentity(rec)
			if (!this.clAdmission || !this.clJournalTrusted) return
			if (rec.status === 'cancelled') {
				if (!this.signedClCancellation(rec)) return
				try {
					if (rec.clReservation.childId) this.clAdmission.recordChildCancelled(rec.clReservation, rec.from, rec.nonce, rec.hash)
					else this.clAdmission.recordParentRetryableFailure(rec.clReservation, rec.from, rec.nonce, rec.hash, true)
				} catch (error) {
					const conflict = /does not match|binding unavailable|evidence does not belong/i.test(errorMessage(error))
					const reason = conflict ? (rec.clReservation.childId ? 'durable_child_conflict' : 'durable_owner_evidence_conflict') : 'terminal_commit_failed'
					this.emitClObservation(this.makeClObservation(rec, conflict ? 'evidence_conflict' : 'commit_failed', reason, this.signedClTransaction(rec, rec.hash)?.identity ?? null))
					this.audit.write({ event: 'cl.receipt.payment_unproven', client: rec.client, hash: rec.hash, reason })
					return
				}
			} else if (rec.status === 'reverted') {
				try {
					if (rec.clReservation.childId) {
						this.clAdmission.recordChildReverted(rec.clReservation, rec.from, rec.nonce, rec.hash)
						handoffObservation ??= this.makeClObservation(rec, 'reverted', 'receipt_reverted', this.signedClTransaction(rec, rec.hash)?.identity ?? null)
					} else {
						this.clAdmission.recordParentRetryableFailure(rec.clReservation, rec.from, rec.nonce, rec.hash, false)
					}
				} catch (error) {
					const conflict = /does not match|binding unavailable|evidence does not belong/i.test(errorMessage(error))
					const reason = conflict ? (rec.clReservation.childId ? 'durable_child_conflict' : 'durable_owner_evidence_conflict') : 'terminal_commit_failed'
					this.emitClObservation(this.makeClObservation(rec, conflict ? 'evidence_conflict' : 'commit_failed', reason, this.signedClTransaction(rec, rec.hash)?.identity ?? null))
					this.audit.write({ event: 'cl.receipt.payment_unproven', client: rec.client, hash: rec.hash, reason })
					return
				}
			} else if (rec.status === 'mined') {
				const receipt = observedReceipt ?? await ctx.provider.getTransactionReceipt(rec.hash)
				if (!receipt || receipt.status !== 1 || !receiptPassesChecks(rec, rec.hash, receipt)) return
				if (!observedReceipt) {
					const canonical = await ctx.provider.getBlock(receipt.blockNumber)
					if (canonical?.number !== receipt.blockNumber || canonical.hash !== receipt.blockHash) return
				}
				const signed = this.signedClTransaction(rec, rec.hash)
				if (!signed?.matches) {
					this.emitClObservation(this.makeClObservation(rec,'evidence_conflict','transaction_mismatch',signed?.identity ?? null))
					this.audit.write({ event: 'cl.receipt.transaction_mismatch', client: rec.client, paymentKey: rec.clReservation.paymentKey, childId: rec.clReservation.childId, hash: rec.hash,
						chainId: signed?.identity.chainId, from: signed?.identity.from, to: signed?.identity.to, nonce: signed?.identity.nonce, value: signed?.identity.value })
					return
				}
				if (rec.clReservation.childId) {
					// The child's result goes only through the S4 row model (cl_request_rows), with the signed transaction as its evidence.
					const payees = this.clAdmission.childPayees(rec.clReservation)
					const logs = isGuardedClSettlement(rec.data) ? receipt.logs.filter((log) =>
						!log.removed && log.transactionHash === rec.hash && log.blockNumber === receipt.blockNumber && log.blockHash === receipt.blockHash) : receipt.logs
					if (isGuardedClSettlement(rec.data)) {
						const outcome = this.clAdmission.recordChildReceiptOutcome(rec.clReservation, rec.from, rec.nonce, rec.hash, rec.to, rec.data, logs,
							{ hash: rec.hash, blockNumber: receipt.blockNumber, blockHash: receipt.blockHash }, signed.identity, recordIdentity)
						// A disputed or failed commit keeps the handoff open; the record stays UNKNOWN and is not handed off.
						if (outcome.status === 'commit_failed' || outcome.status === 'evidence_conflict') {
							this.emitClObservation(outcome)
							return
						}
						handoffObservation = outcome
					} else {
						const proven = clReceiptPaymentKeys(rec.to, rec.data, logs, new Map(payees.map((row) => [row.eventKey, row.beneficiary])))
						const skipped = clReceiptSkippedKeys(rec.to, rec.data, logs)
						this.clAdmission.recordChildPayments(rec.clReservation, rec.from, rec.nonce, rec.hash, proven ?? [], skipped, rec.data, signed.identity)
						if (!proven?.length && !skipped.length) this.audit.write({ event: 'cl.receipt.payment_unproven', client: rec.client, hash: rec.hash })
					}
				} else if (isGuardedClSettlement(rec.data)) {
					const verified = this.verifyClParentPayment(rec, receipt, signed.identity, recordIdentity)
					if (!verified.ok) return
					handoffObservation = verified.observation
				} else {
					if (!this.clAdmission.legacyReceiptBinding(rec.clReservation, rec.from, rec.nonce, rec.hash, signed.identity)) {
						this.emitClObservation(this.makeClObservation(rec, 'evidence_conflict', 'legacy_durable_binding_mismatch', signed.identity))
						this.audit.write({ event: 'cl.receipt.legacy_binding_mismatch', client: rec.client, paymentKey: rec.clReservation.paymentKey, hash: rec.hash, from: rec.from, nonce: rec.nonce })
						return
					}
					if (!clReceiptMatches(rec.to, rec.data, receipt.logs)) {
						const outcome = this.makeClObservation(rec, 'evidence_conflict', 'missing_evidence', signed.identity)
						this.emitClObservation({ ...outcome, rows: [], disputedKeys: [], keySetReason: 'key_set_unavailable' })
						this.audit.write({ event: 'cl.receipt.payment_unproven', client: rec.client, hash: rec.hash, reason: 'missing_evidence' })
						return
					}
					const outcome = this.clAdmission.recordLegacyPaidOutcome(rec.clReservation, rec.from, rec.nonce, rec.hash, signed.identity, recordIdentity)
					if (outcome.status !== 'proven') {
						this.emitClObservation(outcome)
						this.audit.write({ event: 'cl.receipt.payment_unproven', client: rec.client, hash: rec.hash, reason: outcome.reason ?? outcome.keySetReason, rows: outcome.rows })
						return
					}
					handoffObservation = outcome
				}
			} else return
			const handoffPrevious = this.records.get(rec.id)
			const handedOff: TxRecord = { ...rec, clHandoffComplete: true, updatedAt: new Date().toISOString() }
			try {
				this.save(handedOff, false)
			} catch (error) {
				const base = handoffObservation ?? this.makeClObservation(rec, 'commit_failed', 'journal_commit_failed', this.signedClTransaction(rec, rec.hash)?.identity ?? null)
				const failed: ClSettlementObservation = { ...base, status: 'commit_failed', reason: 'journal_commit_failed' }
				this.emitClObservation(failed)
				this.audit.write({ event: 'cl.receipt.payment_unproven', client: rec.client, hash: rec.hash, reason: 'journal_commit_failed', rows: failed.rows })
				throw error
			}
			rec = handedOff
			this.completeClTerminalHandoff(rec, cancelEvidence, { previous: handoffPrevious, pendingObservation: handoffObservation })
		} else {
			this.completeClTerminalHandoff(rec, cancelEvidence, { previous: options.previous, pendingObservation: options.pendingObservation })
		}
		this.refreshUnpriced(rec.chainId, rec.from)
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
			// Line gate (protocol 49): a held line replays no raw, including the protocol 46 pending replacement.
			if (this.clLineDenies('broadcast', rec)) return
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
		// Line gate (protocol 49, hold_record): a held line signs no replacement, reserves no budget and changes no wallet.
		if (this.clLineDenies('replace', rec)) return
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
		// Line gate (protocol 49, hold_signed): a replacement already signed is kept unbroadcast when the line is held meanwhile.
		if (this.clLineDenies('broadcast', rec)) {
			this.save(this.replacementRecord(rec, tx, raw, hash, deltaHeld))
			return
		}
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

	private save(rec: TxRecord, notifyTerminal = true): void {
		// A retired fixed PM row is final: a later write would be an unmarked row that drops the retire on restart.
		if (this.fixedRetiredIds.has(rec.id)) throw new SignerError(ErrorCode.POLICY_DENIED, 'retired fixed PM record is immutable')
		const previous = this.records.get(rec.id)
		// Durable intent first. A failed fsync must not publish the idempotency key or broadcast.
		try {
			appendDurableJournalLine(this.journalPath, `${JSON.stringify(rec, bigintReplacer)}\n`)
		} catch (err) {
			throw new SignerError(ErrorCode.UPSTREAM, `tx journal persist failed: ${errorMessage(err)}`)
		}
		this.records.set(rec.id, rec)
		if (rec.idempotencyKey) {
			const scope = idempotencyScopeId(rec.client, rec.idempotencyKey)
			const currentId = this.byKey.get(scope)
			// A later maintenance save for an older nonce must never reclaim the same key from its newer attempt.
			if (currentId === undefined || currentId === rec.id || (!previous && (rec.status === 'sent' || rec.status === 'signed' || rec.status === 'delivering'))) this.byKey.set(scope, rec.id)
		}
		const newTerminalPublication = TERMINAL_TX_STATUSES.has(rec.status) && (!previous || !TERMINAL_TX_STATUSES.has(previous.status))
		if (newTerminalPublication && !rec.clReservation && (rec.status === 'cancelled' || rec.status === 'reverted')) {
			this.noteClWithdrawFailure(rec, rec.hash, rec.status === 'cancelled')
		}
		if (TERMINAL_TX_STATUSES.has(rec.status) && rec.clReservation && rec.clHandoffComplete !== false) this.processSignedClRecords.delete(`${rec.id}\\n${rec.hashes[0] ?? rec.hash}`)
		// Listeners see a terminal record once, and a CL record only after its handoff has committed (terminalPublicationDue).
		if (notifyTerminal && this.terminalPublicationDue(previous, rec)) this.notifyTerminal(rec)
	}

	/** S3's handoff gate: a terminal record is published once, and a CL record only when its handoff is complete. */
	private terminalPublicationDue(previous: TxRecord | undefined, rec: TxRecord): boolean {
		return TERMINAL_TX_STATUSES.has(rec.status) && (!rec.clReservation || rec.clHandoffComplete === true) &&
			(!previous || !TERMINAL_TX_STATUSES.has(previous.status) || (rec.clReservation !== undefined && previous.clHandoffComplete !== true && rec.clHandoffComplete === true))
	}

	private notifyTerminal(rec: TxRecord): void {
		// The handoff gate lives in this method too, so no direct call can publish an unfinished CL handoff.
		if (rec.clReservation && rec.clHandoffComplete !== true) return
		for (const listener of [...this.terminalListeners]) {
			// A listener cannot change the saved record, so a failing listener cannot affect the journal or the receipt handling.
			try { listener(rec) } catch { /* isolated: the record is already durable and in memory */ }
		}
	}

	private addSpend(chainId: number, address: string, wei: bigint, day = utcDay()): void {
		const k = spendKey(chainId, address, day)
		this.spent.set(k, (this.spent.get(k) ?? 0n) + wei)
	}

	/** Check/add atomically. CL passes its captured day; ordinary paths retain wallet-scoped unpriced state and today's default bucket. */
	private tryReserve(chainId: number, address: string, cost: bigint, budget: bigint, day?: string): boolean {
		if (this.unpriced.has(unpricedKey(chainId, address, day))) return false
		if (cost < 0n) return false
		const bucketDay = day ?? utcDay()
		if ((this.spent.get(spendKey(chainId, address, bucketDay)) ?? 0n) + cost > budget) return false
		this.addSpend(chainId, address, cost, bucketDay)
		return true
	}

	private reserveOrExplain(chainId: number, address: string, cost: bigint, budget: bigint, day?: string): string | undefined {
		if (this.unpriced.has(unpricedKey(chainId, address, day))) return 'pending transaction gas price cannot be reconstructed'
		if (!this.tryReserve(chainId, address, cost, budget, day)) return 'daily gas budget reached'
		return undefined
	}

	private refreshUnpriced(chainId: number, from: string): void {
		const walletKey = unpricedKey(chainId, from)
		const suffix = `:${chainId}:${from.toLowerCase()}`
		for (const key of this.unpriced) {
			if (key === walletKey || key.endsWith(suffix)) this.unpriced.delete(key)
		}
		for (const rec of this.records.values()) {
			if (rec.chainId !== chainId || rec.from.toLowerCase() !== from.toLowerCase()) continue
			if (this.isClCancellationCandidate(rec)) {
				for (const entry of journalBudgetReservations(rec)) {
					if (entry.amount === 'unknown') this.unpriced.add(unpricedKey(chainId, from, entry.day))
				}
				continue
			}
			if (rec.status !== 'sent' && rec.status !== 'stuck' && rec.status !== 'cancelled' && rec.status !== 'signed' && rec.status !== 'delivering') continue
			if (journalReservationWei(rec) === 'unknown') this.unpriced.add(walletKey)
		}
	}

	/** Drop the reservation counted for this row, preserving the pre-S3 non-CL release rule. */
	private releaseCounted(rec: TxRecord): void {
		if (!this.isClCancellationCandidate(rec)) {
			if (rec.updatedAt.slice(0, 10) !== utcDay()) return
			const hold = journalReservationWei(rec)
			if (typeof hold === 'bigint' && hold > 0n) this.releaseSpend(rec.chainId, rec.from, hold)
			return
		}
		this.clOriginalBudgetHolds.delete(rec.id)
		for (const entry of journalBudgetReservations(rec)) {
			if (typeof entry.amount === 'bigint' && entry.amount > 0n) this.releaseSpend(rec.chainId, rec.from, entry.amount, entry.day)
		}
	}

	private releaseSpend(chainId: number, address: string, cost: bigint, day = utcDay()): void {
		const k = spendKey(chainId, address, day)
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
		const current = new Map<string, TxRecord>()
		let unknown = 0
		const addRow = (parsed: unknown) => {
			if (isClTicketEvent(parsed)) return
			if (parsed === null || typeof parsed !== 'object') { unknown++; return }
			const row = parsed as TxRecord
			if (typeof row.id !== 'string' || !['sent', 'stuck', 'mined', 'reverted', 'rejected', 'cancelled', 'signed', 'delivering'].includes(row.status)) {
				unknown++
				return
			}
			current.set(row.id, row)
		}
		let tail: Buffer | null
		try {
			tail = forEachJournalLine(this.journalPath, (line) => {
				if (!line.trim()) return
				let parsed: unknown
				try { parsed = JSON.parse(line) as unknown } catch { unknown++; return }
				addRow(parsed)
			}).tail
		} catch (error) {
			const pendingHere = [...this.records.values()].some((record) =>
				scopeOf(record) !== 'other' && (record.status === 'sent' || record.status === 'stuck' || record.status === 'signed' || record.status === 'delivering'))
			const missing = (error as NodeJS.ErrnoException).code === 'ENOENT' && !pendingHere ? 0 : 1
			return { pending: 0, unknown: missing + sqliteUnknown() }
		}
		if (tail) {
			// A residue (a truncated write) keeps the answer unknown; a whole record without its newline is counted.
			const verdict = classifyJournalTail(tail, acceptJournalRow)
			if (verdict.kind === 'residue') return { pending: 0, unknown: 1 }
			addRow(verdict.value)
		}
		unknown += (this.clJournalTrusted ? 0 : 1) + sqliteUnknown()
		let pending = 0
		for (const record of current.values()) {
			if (record.clReservation && record.clHandoffComplete === false) {
				unknown++
				continue
			}
			if (record.status !== 'sent' && record.status !== 'stuck' && record.status !== 'signed' && record.status !== 'delivering') continue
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

	/**
	 * A retire copy is trusted only when it is the three original rows' faithful copy: the same fields as the row before it,
	 * apart from the marker. Anything else (bad marker, wrong ids, no prior row) fails closed.
	 */
	private noteFixedRetireRow(rec: TxRecord, previous: TxRecord | undefined, raw: unknown): void {
		const ids = this.fixedOpIds()
		const parsed = parseFixedRetireMarker(raw, ids)
		const faithful = previous !== undefined && stableRetireJson(withoutRetireMarker(rec)) === stableRetireJson(withoutRetireMarker(previous))
		if (!parsed || !faithful || !ids.includes(rec.id)) {
			this.fixedRetireMarkers.delete(rec.id)
			this.markClJournalUnknown()
			return
		}
		this.fixedRetireMarkers.set(rec.id, parsed)
	}

	/** Retired only when all three ids carry the same valid retire. Some but not all: partial, not retired. */
	private refreshFixedRetire(): void {
		const ids = this.fixedOpIds()
		const present = ids.map((id) => this.fixedRetireMarkers.get(id)).filter((m): m is FixedRetireMarker => m !== undefined)
		const complete = present.length === ids.length && present.every((m) => m.retireId === present[0]!.retireId)
		const first = present[0]
		this.fixedRetiredIds = complete ? new Set(ids) : new Set<string>()
		this.fixedRetireMeta = complete && first
			? { retireId: first.retireId, operator: first.operator, reason: first.reason, retiredAt: first.retiredAt }
			: undefined
		this.fixedRetirePartial = !complete && present.length > 0
	}

	private checkJournalStore(options?: TxJournalOptions): void {
		const verdict = journalStoreVerdict(this.journalPath, options?.legacyJournalPath)
		if (verdict === 'ok') return
		// Codes match S62-B store-contract section 4: E_STORE_LEGACY_ONLY, E_STORE_BOTH_PRESENT.
		const code = verdict === 'legacy_data_new_empty' ? 'E_STORE_LEGACY_ONLY' : 'E_STORE_BOTH_PRESENT'
		throw new SignerError(ErrorCode.POLICY_DENIED, `[${code}] journal store refused at startup: ${this.journalPath}`)
	}

	/**
	 * Startup-only compaction (S62-A). It runs before the service accepts requests, so it is not on the signing path.
	 * A failure keeps the original journal, which stays authoritative, and raises an alert.
	 */
	private maybeCompactJournal(thresholdBytes: number): void {
		if (journalBytes(this.journalPath) < thresholdBytes) return
		const started = Date.now()
		const fixed = new Set(this.fixedOpIds())
		const protect = (value: unknown): boolean => {
			if (!value || typeof value !== 'object') return false
			const row = value as { id?: unknown; fixedOpsRetired?: unknown }
			if (row.fixedOpsRetired !== undefined) return true
			return typeof row.id === 'string' && fixed.has(row.id)
		}
		try {
			const result = compactJournalFile(this.journalPath, { accept: acceptJournalRow, describe: journalRowInfo, protect })
			this.audit.write({ event: 'cl.journal.compact', before: result.before, after: result.after, rowsIn: result.rowsIn, rowsDropped: result.rowsDropped, tailKept: result.tailKept, tailSealed: result.tailSealed, ms: Date.now() - started })
		} catch (err) {
			this.alerter.send('critical', 'tx-journal-compact', `journal compaction failed; the original journal is kept: ${errorMessage(err)}`)
		}
	}

	private loadJournal(): void {
		if (existsSync(`${this.journalPath}.cl-fence-unknown`)) this.clJournalTrusted = false
		if (!existsSync(this.journalPath)) return
		const today = new Date().toISOString().slice(0, 10)
		const { tail } = forEachJournalLine(this.journalPath, (line) => this.applyJournalLine(line))
		if (tail) {
			// A whole record without its newline is kept; a residue (truncated write) is kept in place and keeps the journal untrusted.
			const verdict = classifyJournalTail(tail, acceptJournalRow)
			if (verdict.kind === 'record') this.applyJournalRow(verdict.value)
			else this.markClJournalUnknown()
		}
		this.refreshFixedRetire()
		for (const rec of this.records.values()) {
			const clRecord = this.isClCancellationCandidate(rec)
			if (rec.status === 'sent' || rec.status === 'stuck' || rec.status === 'signed' || rec.status === 'delivering' || rec.clHandoffComplete === false) {
				const st = this.state(rec.chainId, rec.from)
				// Preserve the pre-S3 non-CL rule: only sent rows occupy an in-flight slot.
				if (rec.status === 'sent' || clRecord || rec.status === 'signed' || rec.status === 'delivering' || rec.clHandoffComplete === false) st.inflight.add(rec.id)
			}
			if (rec.status === 'sent' || rec.status === 'stuck' || rec.status === 'signed' || rec.status === 'delivering' || rec.status === 'mined' || rec.status === 'reverted' || rec.status === 'cancelled' || rec.clHandoffComplete === false) {
				const st = this.state(rec.chainId, rec.from)
				const floor = rec.nonce + 1
				if (floor > st.floor) st.floor = floor
			}
			if (clRecord) {
				for (const entry of journalBudgetReservations(rec)) {
					if (entry.amount === 'unknown') this.unpriced.add(unpricedKey(rec.chainId, rec.from, entry.day))
					else if (entry.amount > 0n) this.addSpend(rec.chainId, rec.from, entry.amount, entry.day)
				}
				if (rec.status === 'sent' || rec.status === 'stuck' || rec.status === 'signed' || rec.status === 'delivering') {
					const originalHold = journalBudgetReservations({ ...rec, cancel: undefined })
					const counted = originalHold.find((entry) => typeof entry.amount === 'bigint' && entry.amount > 0n)
					if (counted && typeof counted.amount === 'bigint') this.clOriginalBudgetHolds.set(rec.id, { day: counted.day, wei: counted.amount })
				}
				continue
			}
			// 439da056 reconstructs all non-CL entries only from the current UTC day using updatedAt.
			if (rec.updatedAt.slice(0, 10) !== today) continue
			const hold = journalReservationWei(rec)
			if (hold === 'unknown') {
				if (rec.status === 'sent' || rec.status === 'stuck' || rec.status === 'cancelled' || rec.status === 'signed' || rec.status === 'delivering') this.unpriced.add(unpricedKey(rec.chainId, rec.from))
				continue
			}
			if (hold > 0n) this.addSpend(rec.chainId, rec.from, hold)
		}
	}

	private applyJournalLine(line: string): void {
		if (!line.trim()) return
		let row: unknown
		try { row = JSON.parse(line) as unknown } catch { this.markClJournalUnknown(); return }
		this.applyJournalRow(row)
	}

	private applyJournalRow(row: unknown): void {
		if (isTxRecord(row)) {
			const rec = row
			const previous = this.records.get(rec.id)
			this.records.set(rec.id, rec)
			if (rec.idempotencyKey && rec.client) {
				const scope = idempotencyScopeId(rec.client, rec.idempotencyKey)
				const currentId = this.byKey.get(scope)
				if (currentId === undefined || currentId === rec.id || (!previous && (rec.status === 'sent' || rec.status === 'signed' || rec.status === 'delivering'))) this.byKey.set(scope, rec.id)
			}
			const marker = (row as TxRecord & { fixedOpsRetired?: unknown }).fixedOpsRetired
			if (marker === undefined) this.fixedRetireMarkers.delete(rec.id)
			else this.noteFixedRetireRow(rec, previous, marker)
			return
		}
		if (isClTicketEvent(row)) this.loadClTicketEvent(row)
		else this.markClJournalUnknown()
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
	const entries = journalBudgetReservations(rec)
	if (entries.some((entry) => entry.amount === 'unknown')) return 'unknown'
	return entries.reduce((sum, entry) => sum + (entry.amount as bigint), 0n)
}

/**
 * Rebuild the amount that was actually reserved or spent. `budgetWei: "0"` is the explicit new-format
 * marker for no reservation; a missing field is an old journal and must be conservatively reconstructed.
 */
function journalBudgetReservations(rec: TxRecord): { day: string; amount: bigint | 'unknown' }[] {
	const reservations: { day: string; amount: bigint | 'unknown' }[] = []
	const originalDay = journalDay(rec.budgetDay, rec.createdAt.slice(0, 10))
	const terminal = rec.status === 'mined' || rec.status === 'reverted' || rec.status === 'cancelled'
	let original: bigint | 'unknown' | undefined
	if (terminal && rec.feeWei !== undefined && rec.budgetWei === undefined) {
		try { original = BigInt(rec.feeWei) } catch { original = 'unknown' }
	} else if (rec.budgetWei !== undefined && rec.budgetWei !== '') {
		try { original = BigInt(rec.budgetWei) } catch { original = 'unknown' }
	} else if (rec.status === 'sent' || rec.status === 'stuck' || rec.status === 'signed' || rec.status === 'delivering') {
		const price = conservativeGasPrice(rec)
		try { original = price === undefined || !rec.gasLimit ? 'unknown' : BigInt(rec.gasLimit) * price } catch { original = 'unknown' }
	} else if (terminal && rec.feeWei !== undefined) {
		try { original = BigInt(rec.feeWei) } catch { original = 'unknown' }
	} else if (terminal && rec.budgetWei === undefined) {
		// A legacy terminal row with neither an actual fee nor a reservation amount is not zero-cost evidence.
		original = 'unknown'
	}
	if (original !== undefined && original !== 0n) reservations.push({ day: originalDay, amount: original })
	if (rec.cancel) {
		const cancelDay = journalDay(rec.cancel.budgetDay, rec.cancel.createdAt.slice(0, 10))
		let cancelAmount: bigint | 'unknown' | undefined
		if (rec.cancel.budgetWei !== undefined && rec.cancel.budgetWei !== '') {
			try { cancelAmount = BigInt(rec.cancel.budgetWei) } catch { cancelAmount = 'unknown' }
		} else if (rec.status === 'cancelled' && rec.cancel.feeWei !== undefined) {
			try { cancelAmount = BigInt(rec.cancel.feeWei) } catch { cancelAmount = 'unknown' }
		} else if (rec.dailyBudgetWei !== undefined && rec.status !== 'cancelled') {
			const price = conservativeCancelGasPrice(rec.cancel)
			try { cancelAmount = price === undefined || !rec.cancel.gasLimit ? 'unknown' : BigInt(rec.cancel.gasLimit) * price } catch { cancelAmount = 'unknown' }
		} else if (rec.dailyBudgetWei !== undefined && rec.status === 'cancelled') cancelAmount = 'unknown'
		if (cancelAmount !== undefined && cancelAmount !== 0n) reservations.push({ day: cancelDay, amount: cancelAmount })
	}
	return reservations
}

function conservativeCancelGasPrice(cancel: CancelRecord): bigint | undefined {
	const prices: bigint[] = []
	for (const raw of [cancel.gasPrice, cancel.maxFeePerGas]) {
		if (raw === undefined || raw === '') continue
		try { prices.push(BigInt(raw)) } catch { /* Ignore malformed sibling price. */ }
	}
	return prices.length ? prices.reduce((highest, price) => price > highest ? price : highest) : undefined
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

function unpricedKey(chainId: number, address: string, day?: string): string {
	return day === undefined ? `${chainId}:${address.toLowerCase()}` : `${day}:${chainId}:${address.toLowerCase()}`
}

function utcDay(date = new Date()): string { return date.toISOString().slice(0, 10) }
function journalDay(value: string | undefined, fallback: string): string {
	return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : fallback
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

function spendKey(chainId: number, address: string, day = utcDay()): string {
	return `${day}:${chainId}:${address.toLowerCase()}`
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
