/**
 * CL consensus-layer skim payout reporter (VDR production dual-cursor).
 *
 * Dual-line scan (PM-VDR-DUAL-CURSOR-H-2026-11-10):
 * - Lock H = tip−depth once (blockNumber + blockHash); history scans cursor+1…H;
 *   realtime scans H+1…safeTip filling every missing block.
 * - Shared pending + same on-chain eventKey namespace; single settler lane.
 * - Realtime flush priority + historical floor so backlog cannot starve either line.
 * - Enqueue+cursor and settle intents persist via atomic fsync rename.
 * - ACK-lost recovery reuses signer idempotencyKey + request fingerprint (no blind resend).
 *
 * The resident offers a business job after persisting its original key. The signer owns
 * gas, child transactions and execution. Amount qualification remains per reward, and
 * the signer enforces the 4 CNET source-block budget across wallets and beneficiary classes.
 * The existing first-batch release budget remains independent of that admission cap.
 *
 * This code does not perform a live cutover; enablement is controlled by environment configuration.
 */

import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import { request as httpRequest } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { ethers } from 'ethers'
import Colors from 'colors/safe'
import { logger } from '../logger'
import { CONET_VALIDATOR_NODE_ONCHAIN_LANE, enqueueOnchainTxWork } from '../onchainTxSerialQueue'
import {
	CONET_VALIDATOR_DEPOSIT_REDEEM,
} from '../chainAddresses'
/** Pure env config (no ../util, no ~/.master.json). Fail closed when missing or not http(s). Never echo the raw URL. */
function requireClaimRpcUrlEnv(): string {
	const raw = process.env.CONET_VALIDATOR_DEPOSIT_RPC_URL?.trim() ?? ''
	if (!raw) throw new Error('CONET_VALIDATOR_DEPOSIT_RPC_URL is required (master.json is not read)')
	if (!/^https?:\/\//i.test(raw)) throw new Error('CONET_VALIDATOR_DEPOSIT_RPC_URL must be http(s); ws/wss refused')
	return raw
}

const CLAIM_RPC_FALLBACK_ENV = 'CONET_VALIDATOR_DEPOSIT_RPC_FALLBACK_URLS'
const CLAIM_RPC_FALLBACK_HOSTS = new Set(['rpc1.conet.network', 'publicrpc.conet.network'])

export type ClaimRpcEndpointTag = 'local' | 'rpc1' | 'publicrpc'
export type ClaimRpcEndpoint = { url: string; tag: ClaimRpcEndpointTag }
/** Process-local endpoint slot: only chainId MISMATCH is permanently dropped; UNKNOWN stays unverified. */
export type ClaimRpcTrackedEndpoint = ClaimRpcEndpoint & { verified: boolean }
export type ClaimRpcProbeOutcome = 'ok' | 'mismatch' | 'unknown'
export type ClaimRpcFallbackRefusalCategory =
	| 'not_a_url'
	| 'ws_refused'
	| 'not_https'
	| 'userinfo_refused'
	| 'port_refused'
	| 'host_not_allowed'
	| 'path_refused'
	| 'order'
	| 'duplicate'

/** Refusal text carries reason code + segment + category only — never the raw URL / userinfo / path / query. */
export function claimRpcFallbackRefusalMessage(segment: number, category: ClaimRpcFallbackRefusalCategory): string {
	return `DEPOSIT_RPC_FALLBACK_URL_INVALID segment ${segment}: ${category}`
}

function throwClaimRpcFallbackRefusal(segment: number, category: ClaimRpcFallbackRefusalCategory): never {
	throw new Error(claimRpcFallbackRefusalMessage(segment, category))
}

/**
 * Optional public HTTPS fallbacks (comma-separated).
 * Whitelist hosts only; ws/wss, userinfo, non-default ports, non-root path/query/hash refused.
 * When both hosts appear, rpc1 must precede publicrpc; each host at most once.
 * Errors never embed the raw URL.
 */
export function parseClaimRpcFallbackUrls(raw: string | undefined): ClaimRpcEndpoint[] {
	const text = raw?.trim() ?? ''
	if (!text) return []
	const parts = text.split(',').map((p) => p.trim()).filter(Boolean)
	const out: ClaimRpcEndpoint[] = []
	const seen = new Set<Exclude<ClaimRpcEndpointTag, 'local'>>()
	let segment = 0
	for (const part of parts) {
		segment += 1
		// K1 review M1: an empty query ("?") or an empty fragment ("#") is still a query or a fragment. The URL parser reports
		// both as empty strings, so the raw segment is checked here, before parsing.
		if (part.includes('?') || part.includes('#')) throwClaimRpcFallbackRefusal(segment, 'path_refused')
		let parsed: URL
		try {
			parsed = new URL(part)
		} catch {
			throwClaimRpcFallbackRefusal(segment, 'not_a_url')
		}
		const protocol = parsed.protocol.toLowerCase()
		if (protocol === 'ws:' || protocol === 'wss:') {
			throwClaimRpcFallbackRefusal(segment, 'ws_refused')
		}
		if (protocol !== 'https:') {
			throwClaimRpcFallbackRefusal(segment, 'not_https')
		}
		if (parsed.username !== '' || parsed.password !== '') {
			throwClaimRpcFallbackRefusal(segment, 'userinfo_refused')
		}
		if (parsed.port !== '' && parsed.port !== '443') {
			throwClaimRpcFallbackRefusal(segment, 'port_refused')
		}
		const pathOk = parsed.pathname === '' || parsed.pathname === '/'
		if (!pathOk || parsed.search !== '' || parsed.hash !== '') {
			throwClaimRpcFallbackRefusal(segment, 'path_refused')
		}
		const host = parsed.hostname.toLowerCase()
		if (host === 'rpc.conet.network' || !CLAIM_RPC_FALLBACK_HOSTS.has(host)) {
			throwClaimRpcFallbackRefusal(segment, 'host_not_allowed')
		}
		const tag: Exclude<ClaimRpcEndpointTag, 'local'> = host === 'rpc1.conet.network' ? 'rpc1' : 'publicrpc'
		if (seen.has(tag)) {
			throwClaimRpcFallbackRefusal(segment, 'duplicate')
		}
		// publicrpc before rpc1 → order refusal (rpc1 must come first when both appear).
		if (tag === 'rpc1' && seen.has('publicrpc')) {
			throwClaimRpcFallbackRefusal(segment, 'order')
		}
		seen.add(tag)
		out.push({ url: `https://${host}/`, tag })
	}
	return out
}

export function resolveClaimRpcEndpointConfig(): { local: ClaimRpcEndpoint; fallbacks: ClaimRpcEndpoint[] } {
	return {
		local: { url: requireClaimRpcUrlEnv(), tag: 'local' },
		fallbacks: parseClaimRpcFallbackUrls(process.env[CLAIM_RPC_FALLBACK_ENV]),
	}
}

let claimRpcActiveEndpoints: ClaimRpcTrackedEndpoint[] | null = null
let claimRpcSourceLabel = 'local'

/** rpcSource format: verified tag as-is; unverified as `tag?` (e.g. `local?,rpc1,publicrpc`). */
export function formatClaimRpcSourceLabel(endpoints: readonly ClaimRpcTrackedEndpoint[]): string {
	if (endpoints.length === 0) return 'none'
	return endpoints.map((e) => (e.verified ? e.tag : `${e.tag}?`)).join(',')
}

export function claimRpcSource(): string {
	return claimRpcSourceLabel
}

function refreshClaimRpcSourceLabel(): void {
	claimRpcSourceLabel = formatClaimRpcSourceLabel(claimRpcActiveEndpoints ?? [])
}

function classifyClaimRpcProbeError(error: unknown): ClaimRpcProbeOutcome {
	const message = (error as Error)?.message ?? String(error)
	if (message === 'RPC_CHAIN_ID_MISMATCH' || /\bRPC_CHAIN_ID_MISMATCH\b/.test(message)) return 'mismatch'
	return 'unknown'
}

// @qa-begin
let claimRpcProbeHook: ((ep: ClaimRpcEndpoint) => Promise<void>) | null = null

/** Test harness: clear the process-local Claim RPC bootstrap so the next start/probe rebuilds the list. */
export function __engHarnessResetClaimRpcBootstrap(): void {
	claimRpcActiveEndpoints = null
	claimRpcSourceLabel = 'local'
	claimRpcProbeHook = null
	// Clear bootstrap-refusal flags so product tests can isolate handleClaimRpcBootstrapFailure.
	reporterStopping = false
	residentWriterAcceptingMutations = false
	stateWriteUncertain = null
}

/** Test harness: replace the startup/lazy chainId probe (no live RPC). */
export function __engHarnessSetClaimRpcProbe(fn: ((ep: ClaimRpcEndpoint) => Promise<void>) | null): void {
	claimRpcProbeHook = fn
}

/** Test harness: inspect retained slots (verified / unverified). */
export function __engHarnessClaimRpcActiveEndpoints(): ClaimRpcTrackedEndpoint[] | null {
	return claimRpcActiveEndpoints?.map((e) => ({ ...e })) ?? null
}
// @qa-end

function classifyClaimRpcFailure(error: unknown): string {
	const e = error as { code?: string; message?: string; info?: { responseStatus?: number } } | null | undefined
	if (e?.code === 'TIMEOUT' || (typeof e?.message === 'string' && /timeout/i.test(e.message))) return 'timeout'
	if (e?.code === 'SERVER_ERROR') {
		const status = e.info?.responseStatus
		return typeof status === 'number' ? `http_${status}` : 'http_error'
	}
	if (typeof e?.message === 'string' && /json[_ -]?rpc/i.test(e.message)) return 'json_rpc_error'
	return 'transport_error'
}

function logClaimRpcFallback(from: ClaimRpcEndpointTag, to: ClaimRpcEndpointTag, reason: string): void {
	logger(Colors.yellow(`[validatorClRewardPayout] rpc_fallback {from:${from},to:${to},reason:${reason}}`))
}

type ClaimRpcSendOne = (url: string, body: string) => Promise<{ ok: boolean; status: number; json: unknown }>
type ClaimRpcVerifyOne = (ep: ClaimRpcTrackedEndpoint) => Promise<ClaimRpcProbeOutcome>

async function defaultClaimRpcSendOne(url: string, body: string, timeoutMs: number): Promise<{ ok: boolean; status: number; json: unknown }> {
	const req = new ethers.FetchRequest(url)
	req.timeout = timeoutMs
	req.body = body
	req.setHeader('content-type', 'application/json')
	const response = await req.send()
	return { ok: response.ok(), status: response.statusCode, json: response.bodyJson }
}

async function probeClaimRpcEndpoint(ep: ClaimRpcEndpoint, timeoutMs: number): Promise<void> {
	// @qa-begin
	if (claimRpcProbeHook) {
		await claimRpcProbeHook(ep)
		return
	}
	// @qa-end
	const req = new ethers.FetchRequest(ep.url)
	req.timeout = timeoutMs
	const provider = new ethers.JsonRpcProvider(req, undefined, { staticNetwork: true, batchMaxCount: 1 })
	await requireClaimChain(provider)
}

async function verifyClaimRpcEndpointLazy(ep: ClaimRpcTrackedEndpoint): Promise<ClaimRpcProbeOutcome> {
	try {
		await probeClaimRpcEndpoint(ep, resolveClaimRpcHttpTimeoutMs())
		return 'ok'
	} catch (error) {
		return classifyClaimRpcProbeError(error)
	}
}

/**
 * Local-first JSON-RPC: fall back only on transport / timeout / HTTP non-200 / JSON-RPC error.
 * Unverified slots must pass verifyOne before any result is returned to callers.
 * MISMATCH drops the slot permanently from the mutable endpoints array.
 */
export async function sendJsonRpcWithClaimFallback(
	endpoints: ClaimRpcTrackedEndpoint[],
	payload: unknown,
	opts?: {
		sendOne?: ClaimRpcSendOne
		verifyOne?: ClaimRpcVerifyOne
		timeoutMs?: number
		onFallback?: (from: ClaimRpcEndpointTag, to: ClaimRpcEndpointTag, reason: string) => void
		onSourceChange?: () => void
	},
): Promise<unknown[]> {
	if (endpoints.length === 0) throw new Error('CLAIM_RPC_ENDPOINTS_EMPTY')
	const timeoutMs = opts?.timeoutMs ?? resolveClaimRpcHttpTimeoutMs()
	const sendOne = opts?.sendOne ?? ((url, body) => defaultClaimRpcSendOne(url, body, timeoutMs))
	const verifyOne = opts?.verifyOne
	const onFallback = opts?.onFallback ?? logClaimRpcFallback
	const onSourceChange = opts?.onSourceChange ?? refreshClaimRpcSourceLabel
	const body = JSON.stringify(payload)
	let lastError: unknown
	// K1 review M2: the walk is by object identity, not by index. Each round takes the first untried object of the current
	// array, so a drop or a verify by a concurrent request cannot skip or repeat a slot.
	const tried = new Set<ClaimRpcTrackedEndpoint>()
	const nextUntried = (): ClaimRpcTrackedEndpoint | undefined => endpoints.find((e) => !tried.has(e))
	for (let ep = nextUntried(); ep !== undefined; ep = nextUntried()) {
		tried.add(ep)
		if (!ep.verified) {
			if (!verifyOne) {
				lastError = new Error('CLAIM_RPC_ENDPOINT_UNVERIFIED')
				const next = nextUntried()
				if (next) {
					onFallback(ep.tag, next.tag, 'unverified')
					continue
				}
				throw lastError
			}
			const outcome = await verifyOne(ep)
			if (outcome === 'ok') {
				ep.verified = true
				onSourceChange()
			} else if (outcome === 'mismatch') {
				logger(Colors.yellow(`[validatorClRewardPayout] dropping Claim RPC endpoint tag=${ep.tag} after lazy chain probe: RPC_CHAIN_ID_MISMATCH`))
				// Drop by object identity so concurrent lazy verifies cannot splice the next slot by stale index.
				const idx = endpoints.indexOf(ep)
				if (idx >= 0) endpoints.splice(idx, 1)
				onSourceChange()
				if (endpoints.length === 0) throw new Error('CLAIM_RPC_ALL_ENDPOINTS_FAILED')
				if (idx < 0) continue
				const next = nextUntried()
				if (!next) throw new Error('CLAIM_RPC_ALL_ENDPOINTS_FAILED')
				onFallback(ep.tag, next.tag, 'chain_mismatch')
				continue
			} else {
				lastError = new Error('RPC_CHAIN_ID_UNKNOWN')
				const next = nextUntried()
				if (next) {
					onFallback(ep.tag, next.tag, 'unverified_probe')
					continue
				}
				throw lastError
			}
		}
		try {
			const response = await sendOne(ep.url, body)
			if (!response.ok) {
				const reason = `http_${response.status || 0}`
				lastError = new Error(`CLAIM_RPC_HTTP_${response.status || 0}`)
				const next = nextUntried()
				if (next) {
					onFallback(ep.tag, next.tag, reason)
					continue
				}
				throw lastError
			}
			let resp = response.json
			if (!Array.isArray(resp)) resp = [resp]
			const rows = resp as unknown[]
			const rpcError = rows.find((row) => row != null && typeof row === 'object' && 'error' in (row as object) && (row as { error?: unknown }).error != null)
			if (rpcError) {
				lastError = new Error('CLAIM_RPC_JSON_RPC_ERROR')
				const next = nextUntried()
				if (next) {
					onFallback(ep.tag, next.tag, 'json_rpc_error')
					continue
				}
				return rows
			}
			return rows
		} catch (error) {
			lastError = error
			const next = nextUntried()
			if (next) {
				onFallback(ep.tag, next.tag, classifyClaimRpcFailure(error))
				continue
			}
			throw error
		}
	}
	throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

class ClaimRpcFallbackProvider extends ethers.JsonRpcProvider {
	readonly #timeoutMs: number

	constructor(seedUrl: string, timeoutMs: number) {
		const req = new ethers.FetchRequest(seedUrl)
		req.timeout = timeoutMs
		super(req, undefined, { staticNetwork: true, batchMaxCount: 1 })
		this.#timeoutMs = timeoutMs
	}

	override async _send(payload: ethers.JsonRpcPayload | Array<ethers.JsonRpcPayload>): Promise<Array<ethers.JsonRpcResult>> {
		const endpoints = claimRpcActiveEndpoints
		if (!endpoints || endpoints.length === 0) throw new Error('CLAIM_RPC_ENDPOINTS_EMPTY')
		return (await sendJsonRpcWithClaimFallback(endpoints, payload, {
			timeoutMs: this.#timeoutMs,
			verifyOne: verifyClaimRpcEndpointLazy,
		})) as Array<ethers.JsonRpcResult>
	}
}

/**
 * Startup probe: MISMATCH permanently drops; UNKNOWN keeps the slot unverified (local stays first).
 * Allows start with zero verified slots so a temporary local outage does not force public-only for the process life.
 */
export async function bootstrapClaimRpcEndpoints(config?: { local: ClaimRpcEndpoint; fallbacks: ClaimRpcEndpoint[] }): Promise<ClaimRpcTrackedEndpoint[]> {
	const resolved = config ?? resolveClaimRpcEndpointConfig()
	const candidates = [resolved.local, ...resolved.fallbacks]
	const timeoutMs = resolveClaimRpcHttpTimeoutMs()
	const kept: ClaimRpcTrackedEndpoint[] = []
	for (const ep of candidates) {
		try {
			await probeClaimRpcEndpoint(ep, timeoutMs)
			kept.push({ ...ep, verified: true })
		} catch (error) {
			const outcome = classifyClaimRpcProbeError(error)
			const failureClass = classifyClaimRpcFailure(error)
			if (outcome === 'mismatch') {
				if (ep.tag === 'local') {
					logger(Colors.red(`[validatorClRewardPayout] local Claim RPC chain mismatch (reason=${failureClass}); dropping local for this process`))
				} else {
					logger(Colors.yellow(`[validatorClRewardPayout] dropping Claim RPC endpoint tag=${ep.tag} after chain probe: reason=${failureClass}`))
				}
				continue
			}
			kept.push({ ...ep, verified: false })
			if (ep.tag === 'local') {
				logger(Colors.yellow(`[validatorClRewardPayout] local Claim RPC unverified at startup (reason=${failureClass}); retaining local-first order for lazy verify`))
			} else {
				logger(Colors.yellow(`[validatorClRewardPayout] Claim RPC endpoint tag=${ep.tag} unverified at startup (reason=${failureClass}); retained for lazy verify`))
			}
		}
	}
	if (kept.length === 0) throw new Error('CLAIM_RPC_ALL_ENDPOINTS_FAILED')
	claimRpcActiveEndpoints = kept
	refreshClaimRpcSourceLabel()
	return kept
}

function resolveValidatorDepositRedeemAddress(): string | null {
	// r2.6 §1 / review M1: the VDR address is the canonical constant. The environment is checked at start (pinClPayRoutingAtStart),
	// so a different value never reaches the scan or the collection filter.
	const a = ethers.getAddress(CONET_VALIDATOR_DEPOSIT_REDEEM)
	return a === ethers.ZeroAddress ? null : a
}
import {
	buildVdrSignerTx,
	buildClJobPayment,
	clJobIdentity,
	encodeSettleNodeRewards,
	encodeGuardedSettlement,
	GUARDED_SETTLE_SELECTOR,
	isGuardedSettlement,
	readClJobPayment,
	sendClJobPayment,
	SETTLE_ENTRY_MAX,
	claimTicketRef,
	readVdrSignerConfig,
	readSignerP4Observation,
	signerRequestFingerprint,
	signerReadiness,
	buildSignerClRequestBody,
	readSignerHttpResponse,
	SignerOutcomeUnknownError,
	type SignerReadiness,
	type SignerP4Observation,
	type VdrSignerConfig,
	type VdrSignerTx,
	type ClJobIdentity,
	type ClJobObservation,
	type ClJobPayment,
} from './vdrPayoutSigner'
import {
	type DualCursorState,
	type PendingEntryJson,
	type ScanLine,
	type SignerControlState,
	type SettleIntent,
	type ClJobPaidRow,
	StateWriteUncertainError,
	applyReorgRollback,
	applyStartupHolds,
	assertHoldsNotShrunk,
	attachIntentToState,
	commitScanProgress,
	creditClJobRows,
	explicitHoldSets,
	explicitHoldsDigest,
	fixBoundaryAtStart,
	holdEventKeys,
	isUnverifiedFinalRefusalNote,
	isP4ReconciledIntent,
	isRetryableRefusal,
	noteOpenIntent,
	NOT_SIGNED_RETRY_NOTE_PREFIX,
	SIGNER_ADMISSION_RETRY_NOTE,
	dispatchClWorkWindow,
	SIGNER_ADMISSION_OFFER_NOTE,
	TRANSIENT_NOT_SIGNED_CODES,
	isHistoricalComplete,
	needsSpanSkip,
	skipHistoricalOverSpans,
	markIntentBroadcast,
	markIntentConfirmed,
	markIntentUncertain,
	migrateLegacyToDualCursor,
	planFlushOrder,
	planScanRanges,
	prepareSettleIntent,
	prepareClJobIntent,
	rebuildSignerTxFromIntent,
	recordRealtimeLatency,
	remainingFirstBatchBudgetWei,
	removePendingKeys,
	resolveConfirmationDepth,
	resolveHistoricalFlushFloor,
	resolveRealtimeFlushQuota,
	UNVERIFIED_FINAL_REFUSAL_NOTE_PREFIX,
	withdrawalEventKey,
	type LegacyClPayoutState,
	foldStateV3,
	toDiskV3,
	diskViewV3,
	fromDiskV3,
	startRunV3,
	reorgRollbackV3,
	planScanRangesV3,
	commitScanProgressV3,
	recordExceptionsV3,
} from './vdrDualCursor'
import {
	checkExceptionRows,
	checkIntentRows,
	checkPendingRows,
	checkSignerControl,
	checkSignerControlBinding,
	checkSpanMetrics,
	checkUnknownKeys,
	CL_LEDGER_REFUSE_SCAN_BYTES,
	CL_LEDGER_WARN_BYTES,
	isDecPositive,
	isHex32NonZero,
	isIntAtLeast,
	isPlainRecord,
	ledgerSizeStatus,
	retireConsumedFinal,
	STATE_ADDR_RE,
	STATE_DEC_RE,
	STATE_HEX32_RE,
	STATE_HEX_RE,
	STATE_SETTLE_SELECTOR,
	stateRefuse,
} from './vdrDualCursor'
import type { ClExceptionRow } from './clIntervalModel'
import {
	applyP4DispositionAtomically,
	captureP4CommitSnapshot,
	classifyP4Rows,
	retainP4OriginalSignerAck,
	type P4RowEvidence,
	type P4UnsignedEvidence,
} from './p4ReviewDisposition'
import {
	OPS_SOCKET_ENV,
	appendStopAudit,
	resolveOpsSocketPath,
	startStopControlServer,
	type StopControlCommand,
	type StopControlServer,
} from './claimStopControl'
import { CL_SOURCE_BLOCK_CAP_WEI } from './clLimits'
import { getGuardianStoreInstance, type GuardianStatus, type GuardianStore, type Resolution, type ValidatorBinding } from './guardianDb'
import { UnresolvedSidecar, unresolvedSidecarPath } from './unresolvedSidecar'
import {
	activeGuardianLibraryFile,
	defaultProjectPubkeysFile,
	ethersFinalizedTip,
	ethersGuardianRpc,
	GUARDIAN_PROJECT_PUBKEYS_COUNT,
	GUARDIAN_PROJECT_PUBKEYS_SHA256,
	guardianLibraryStep,
	// @qa-begin
	guardianLibraryStepWithKeysForTest,
	// @qa-end
	refreshGuardianForPayee,
	// @qa-begin
	resetGuardianLibraryDriverForTest,
	// @qa-end
	type GuardianLibraryConfig,
} from './clGuardianDriver'
import { HttpBeaconIndexSource, loadProjectPubkeys, type ProjectPubkeySource } from './guardianSync'
import type { UnresolvedRowJson } from './vdrDualCursor'
import {
	CL_MINING_POOL_ADDRESS,
	CL_PROJECT_WALLET_ADDRESS,
	assertPayQueueThresholds,
	classifyClPay,
	miningPoolFromEnvOrCanonical,
	projectWalletFromEnvOrCanonical,
	vdrRedeemFromEnvOrCanonical,
	type ClPayChainRead,
	type ClPayIgnoreReason,
} from './clPayClassify'
import { CL_EXCEPTIONS_REFUSE_ROWS } from './clIntervalModel'
import { IgnoredSidecar, ignoredSidecarPath, type IgnoredRow } from './ignoredSidecar'

const PAYOUT_ABI = [
	'function settleNodeRewards(uint256[] guardianIds, uint256[] amounts, bytes32[] eventKeys) external',
	'function withdrawNative(address to, uint256 amount) external',
	'function getNodeByValidatorPubkeyHash(bytes32 pubkeyHash) view returns (uint256 guardianId)',
	'function guardianIdBeneficiary(uint256 guardianId) view returns (address)',
	'function consumedRewardEventKey(bytes32 key) view returns (bool)',
	'function getNodeValidator(uint256 guardianId) view returns (bytes pubkey, address withdrawalBeneficiary, uint64 registeredAt, uint64 exitedAt, bool active)',
] as const
const SETTLED_EVENT = new ethers.Interface([
	'event NodeRewardSettled(uint256 indexed guardianId,address indexed beneficiary,uint256 amount,bytes32 indexed eventKey)',
])

function resolveClaimRpcUrl(): string {
	return requireClaimRpcUrlEnv()
}

function claimRpcFallbacksConfigured(): boolean {
	return (process.env[CLAIM_RPC_FALLBACK_ENV]?.trim() ?? '') !== ''
}

function resolveClaimRpcHttpTimeoutMs(): number {
	const n = Number(process.env.CONET_RPC_HTTP_TIMEOUT_MS || 60_000)
	return Number.isFinite(n) && n >= 5_000 ? Math.min(300_000, Math.floor(n)) : 60_000
}

function resolveClaimTxWaitTimeoutMs(): number {
	const n = Number(process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_TX_WAIT_MS || 120_000)
	return Number.isFinite(n) && n >= 15_000 ? Math.min(600_000, Math.floor(n)) : 120_000
}

// @qa-begin
/** Test-only seams (unit/integration tests inject stub provider, read contract and signer). Empty in production. */
export type FlushTestHooks = {
	provider?: unknown
	contract?: (addr: string) => unknown
	signerConfig?: { socketPath: string; keyArray: string }
	signerSend?: (tx: VdrSignerTx) => Promise<{ hash: string }>
	clJob?: {
		beneficiary?: (entry: PayoutEntry) => string
		send: (payment: ClJobPayment) => Promise<void>
		read: (identity: ClJobIdentity, expectedKeys: readonly string[]) => Promise<ClJobObservation>
	}
	beforeSignerDispatch?: () => Promise<void>
	/** Readiness stand-in. Without signerSend it does not open any transport. */
	signerStatus?: () => Promise<SignerReadiness>
	/** Local harness injection only; production has no provider until an approved signer/ledger interface exists. */
	p4EvidenceProvider?: (intent: SettleIntent, snapshot: ReturnType<typeof captureP4CommitSnapshot>) => Promise<{
		ledgerId: string
		evidence: P4UnsignedEvidence
		rows: P4RowEvidence[]
		release: () => void | Promise<void>
	} | null>
	workerTimeoutMs?: number
	/** Flush job watchdog cap in ms (test only; production reads CONET_VALIDATOR_CL_FLUSH_JOB_WATCHDOG_MS). */
	flushJobWatchdogMs?: number
	/** The judgement's rules and chain reads (test only). Without it a test build treats queued rows as cleared. */
	guardianStore?: GuardianStore
	/** Test-only: the guardian library step with explicit config and project keys (the pinned list cannot be a test fixture). */
	guardianLibrary?: { cfg: GuardianLibraryConfig; keys: ProjectPubkeySource }
	/** Observe every committed scan window (test only). */
	onScanCommit?: (rec: { line: ScanLine; from: number; okThrough: number }) => void
	/** Observe a history skip over a realtime span (test only). */
	onSpanSkip?: (rec: { from: number; to: number }) => void
	/** r2.6: inject project-list pubkeyHash set (keccak256 of each pubkey). */
	projectPubkeyHashes?: Set<string>
	/** r2.6: override getNodeValidator(...).active for a guardianId (null = read failed). */
	nodeValidator?: (guardianId: bigint) => ClPayChainRead | null
	/** r2.6: treat old Lab holds as imported (opens withdrawNative broadcast gate). */
	oldLabHoldsImported?: boolean
	/** r2.6: treat withdrawNative as signer-admitted. */
	withdrawNativeAdmitted?: boolean
	/** r2.6 review M4: the next N holds writes for receipted lane rows throw (test only). */
	failLaneHoldWrites?: number
	/** r2.6: stand-in for withdrawNative broadcast (pool / project wallet lanes). */
	withdrawNativeSend?: (args: {
		to: string
		amount: bigint
		eventKeys: readonly string[]
		lane: 'pool' | 'project_wallet'
	}) => Promise<{ hash: string; status?: number }>
}
let flushTestHooks: FlushTestHooks = {}
// @qa-end

/** Memory-only pool / project-wallet lanes (r2.6). Not persisted; unpaid blocks keep watermark B. */
type LaneQueueRow = {
	eventKey: string
	amount: bigint
	blockNumber: number
	withdrawalIndex: number
	validatorIndex: number
	scanLine: ScanLine
	enqueuedAtMs: number
}
const poolLaneQueue = new Map<string, LaneQueueRow>()
const projectLaneQueue = new Map<string, LaneQueueRow>()
let projectPubkeyHashesCache: Set<string> | null = null
let ignoredSidecarCache: { file: string; sidecar: IgnoredSidecar } | null = null
/** Gate: no pool/project withdrawNative until old Lab paid keys are imported (the import sets this flag). */
let oldLabHoldsImported = false
/** Gate: no pool/project withdrawNative until signer admits admins[signer] for withdrawNative. */
let withdrawNativeAdmitted = false
/** Mining-pool gas soft cap: 0.03 Gwei. Above → pause; at 0.03 continue; high ≥300s → force once. */
const LANE_MAX_GAS_PRICE_WEI = 30_000_000n
const LANE_HIGH_GAS_FORCE_MS = 300_000
let laneHighGasSinceMs: number | null = null
/** PM 2026-12-06 ruling 5: one forced send per continuous high-gas span; cleared when gas returns to 0.03 Gwei or below. */
let laneHighGasForcedInSpan = false
let pinnedMiningPoolAddress = CL_MINING_POOL_ADDRESS
let pinnedProjectWalletAddress = CL_PROJECT_WALLET_ADDRESS

/**
 * Lane rows whose withdrawNative receipt is in (status 1) but whose holds are not yet written (r2.6 review M4). They are never
 * broadcast again; only the holds write is retried. They keep their block above the watermark until the holds are written.
 */
const laneReceiptHolds = new Map<string, LaneQueueRow>()

function unpaidLaneBlocks(): number[] {
	const blocks: number[] = []
	for (const row of poolLaneQueue.values()) blocks.push(row.blockNumber)
	for (const row of projectLaneQueue.values()) blocks.push(row.blockNumber)
	for (const row of laneReceiptHolds.values()) blocks.push(row.blockNumber)
	return blocks
}

function projectPubkeyHashSet(): Set<string> {
	// @qa-begin
	if (flushTestHooks.projectPubkeyHashes) return flushTestHooks.projectPubkeyHashes
	// @qa-end
	if (projectPubkeyHashesCache) return projectPubkeyHashesCache
	const file = defaultProjectPubkeysFile()
	const keys = loadProjectPubkeys(file, GUARDIAN_PROJECT_PUBKEYS_SHA256, GUARDIAN_PROJECT_PUBKEYS_COUNT)
	projectPubkeyHashesCache = new Set(keys.map((pk) => ethers.keccak256(pk).toLowerCase()))
	return projectPubkeyHashesCache
}

/**
 * Startup pins (r2.6 §7 + Peter project-wallet lane): mining pool, project wallet, and 2000 pubkeys.
 * Env overrides must equal the canonical constants or start is refused.
 */
function pinClPayRoutingAtStart(): void {
	try {
		// r2.6 §1 / review M1: the VDR proxy environment may only confirm the canonical address; another value refuses start.
		vdrRedeemFromEnvOrCanonical(process.env.CONET_VALIDATOR_DEPOSIT_REDEEM)
		pinnedMiningPoolAddress = miningPoolFromEnvOrCanonical(process.env.CONET_CL_MINING_POOL)
		pinnedProjectWalletAddress = projectWalletFromEnvOrCanonical(process.env.CONET_CL_PROJECT_WALLET)
		projectPubkeyHashesCache = null
		projectPubkeyHashSet()
	} catch (e) {
		const message = (e as Error).message
		const reason = /DEPOSIT_REDEEM/.test(message)
			? message.startsWith('CONET_VALIDATOR_DEPOSIT_REDEEM')
				? message
				: 'CONET_VALIDATOR_DEPOSIT_REDEEM_PIN_FAILED'
			: /PROJECT_WALLET/.test(message)
				? message.startsWith('CL_PROJECT_WALLET')
					? message
					: 'CL_PROJECT_WALLET_PIN_FAILED'
				: /MINING_POOL/.test(message)
					? message.startsWith('CL_MINING_POOL')
						? message
						: 'CL_MINING_POOL_PIN_FAILED'
					: 'CL_PROJECT_PUBKEYS_PIN_FAILED'
		throw startupRefusalError(`[reason=${reason}] ${message}`)
	}
}

function ignoredSidecarForState(): IgnoredSidecar {
	const file = ignoredSidecarPath(resolveStateFile())
	if (ignoredSidecarCache?.file === file) return ignoredSidecarCache.sidecar
	const sidecar = IgnoredSidecar.open(file)
	ignoredSidecarCache = { file, sidecar }
	if (sidecar.unavailable) {
		logger(Colors.red(`[validatorClRewardPayout] ALERT ignored_sidecar_unusable: ${sidecar.unavailable}`))
	}
	return sidecar
}

function isOldLabHoldsImported(): boolean {
	// @qa-begin
	if (flushTestHooks.oldLabHoldsImported !== undefined) return flushTestHooks.oldLabHoldsImported
	// @qa-end
	return oldLabHoldsImported
}

function isWithdrawNativeAdmitted(): boolean {
	// @qa-begin
	if (flushTestHooks.withdrawNativeAdmitted !== undefined) return flushTestHooks.withdrawNativeAdmitted
	// @qa-end
	return withdrawNativeAdmitted
}

// @qa-begin
/** Test-only gate setter: marks that old Lab paid-key import completed. No production caller; production stays fail-closed. */
export function markOldLabHoldsImported(): void {
	oldLabHoldsImported = true
}
// @qa-end

// @qa-begin
/** Test-only gate setter for signer admission of withdrawNative. No production caller; production stays fail-closed. */
export function markWithdrawNativeAdmitted(): void {
	withdrawNativeAdmitted = true
}
// @qa-end

// @qa-begin
/**
 * Test-only: import of previously paid event keys into explicitHolds.held, then opens the broadcast gate. No production caller
 * (the production opening mechanism waits for the signer-admission and legacy-key batch). Never embeds real key material.
 */
export async function importOldLabPaidEventKeys(eventKeys: readonly string[]): Promise<void> {
	const keys = [...new Set(eventKeys.map((k) => k.toLowerCase()).filter((k) => /^0x[0-9a-f]{64}$/.test(k)))]
	if (keys.length) {
		await mutateState((s) => holdEventKeys(s, keys))
	}
	oldLabHoldsImported = true
}
// @qa-end

// @qa-begin
export function __engHarnessPeekLaneQueues(): {
	pool: LaneQueueRow[]
	project: LaneQueueRow[]
	receiptHolds: string[]
	oldLabImported: boolean
	withdrawNativeAdmitted: boolean
} {
	return {
		pool: [...poolLaneQueue.values()],
		project: [...projectLaneQueue.values()],
		receiptHolds: [...laneReceiptHolds.keys()],
		oldLabImported: isOldLabHoldsImported(),
		withdrawNativeAdmitted: isWithdrawNativeAdmitted(),
	}
}

export function __engHarnessResetLaneQueuesForTest(): void {
	poolLaneQueue.clear()
	projectLaneQueue.clear()
	laneReceiptHolds.clear()
	projectPubkeyHashesCache = null
	ignoredSidecarCache = null
	oldLabHoldsImported = false
	withdrawNativeAdmitted = false
	laneHighGasSinceMs = null
	laneHighGasForcedInSpan = false
	payQueueCatchupPaused = false
	payQueueStartGateApplied = false
	pinnedMiningPoolAddress = CL_MINING_POOL_ADDRESS
	pinnedProjectWalletAddress = CL_PROJECT_WALLET_ADDRESS
}

/** Startup pin for mining pool / project wallet / 2000 pubkeys (r2.6). */
export function __engHarnessPinClPayRoutingAtStart(): void {
	pinClPayRoutingAtStart()
}

export function __engHarnessPeekIgnoredSidecar(): { keys: string[]; reasons: Record<string, string> } {
	const sidecar = ignoredSidecarForState()
	const keys = sidecar.keys()
	const reasons: Record<string, string> = {}
	for (const k of keys) {
		const r = sidecar.reasonOf(k)
		if (r) reasons[k] = r
	}
	return { keys, reasons }
}

export function __engHarnessRefreshPayQueueGate(q: number, source: 'historical-scan' | 'realtime' | 'flush' | 'start'): boolean {
	return refreshPayQueueCatchupGate(q, source)
}

export function __engHarnessPayQueuePaused(): boolean {
	return payQueueCatchupPaused
}

export async function __engHarnessFlushLanesForTest(provider: ethers.JsonRpcProvider, contractAddr: string): Promise<void> {
	await flushLaneQueues(provider, contractAddr)
}

export async function __engHarnessReclassifyIgnoredForTest(readContract: ethers.Contract): Promise<void> {
	await reclassifyIgnoredAboveWatermark(readContract)
}

export async function __engHarnessScanLineStepForTest(
	kind: 'historical' | 'realtime',
	provider: ethers.JsonRpcProvider,
	readContract: ethers.Contract,
	proxyAddr: string
): Promise<void> {
	await scanLineStep(kind, provider, readContract, proxyAddr)
}

export function __engHarnessResolveVdrRedeemAddress(): string | null {
	return resolveValidatorDepositRedeemAddress()
}

export function __engHarnessPinnedLaneAddresses(): { miningPool: string; projectWallet: string } {
	return { miningPool: pinnedMiningPoolAddress, projectWallet: pinnedProjectWalletAddress }
}
// @qa-end

/** r2.6 §8.2: Q pause/resume for historical catch-up (memory only; fail-closed at start). */
const CL_PAY_QUEUE_PAUSE_ROWS = 5000
const CL_PAY_QUEUE_RESUME_ROWS = 4000
let payQueueCatchupPaused = false

/**
 * Count rows that occupy the pay queue Q (r2.6 §8.2).
 * Includes payment-array pending, pool/project lanes under 1 CNET floor, retry parked, and open settle intents.
 * Excludes ignore sidecar, explicit holds, and parked exception mirrors (sidecar is the owner).
 */
export function countPayQueue(state: DualCursorState = peekLatestState()): number {
	const held = explicitHoldSets(state).all
	let n = 0
	for (const p of state.pending) {
		if (!held.has(p.eventKey.toLowerCase())) n += 1
	}
	for (const row of poolLaneQueue.values()) {
		if (!held.has(row.eventKey.toLowerCase())) n += 1
	}
	for (const row of projectLaneQueue.values()) {
		if (!held.has(row.eventKey.toLowerCase())) n += 1
	}
	const sidecar = (() => {
		try {
			return sidecarForState()
		} catch {
			return null
		}
	})()
	if (sidecar) {
		for (const key of sidecar.keys()) {
			if (!held.has(key.toLowerCase())) n += 1
		}
	}
	for (const intent of state.settleIntents ?? []) {
		// r2.6 §8.2: every unclosed settle intent counts, review_hold included (PM ruling 7).
		if (!OPEN_INTENT_STATUSES.has(intent.status)) continue
		n += 1
	}
	return n
}

function refreshPayQueueCatchupGate(q: number, source: 'historical' | 'historical-scan' | 'realtime' | 'flush' | 'start'): boolean {
	if (q >= CL_PAY_QUEUE_PAUSE_ROWS) {
		if (!payQueueCatchupPaused) {
			payQueueCatchupPaused = true
			logger(Colors.yellow(`[validatorClRewardPayout] pay_queue catch-up paused Q=${q} >= ${CL_PAY_QUEUE_PAUSE_ROWS}`))
		}
		if (source === 'realtime' && q >= CL_PAY_QUEUE_PAUSE_ROWS) {
			logger(Colors.red(`[validatorClRewardPayout] ALERT pay_queue_realtime_over_cap Q=${q}`))
		}
	} else if (q < CL_PAY_QUEUE_RESUME_ROWS) {
		if (payQueueCatchupPaused) {
			payQueueCatchupPaused = false
			logger(Colors.cyan(`[validatorClRewardPayout] pay_queue catch-up resumed Q=${q} < ${CL_PAY_QUEUE_RESUME_ROWS}`))
		}
	}
	return payQueueCatchupPaused
}

/**
 * Catch-up gate at process start (PM ruling 6): a queue at or above the resume line starts paused (the conservative side of the
 * hysteresis); below it, the catch-up starts running. A count that cannot be read fails closed (paused).
 */
export function payQueueGateAtStartFor(q: number): boolean {
	return q >= CL_PAY_QUEUE_RESUME_ROWS
}

/**
 * Applied once, on the first historical pass, which already holds the writer lease. Reading the ledger before the lease is taken
 * would throw, and that throw must not be read as a count failure.
 */
let payQueueStartGateApplied = false
function applyPayQueueStartGateOnce(): void {
	if (payQueueStartGateApplied) return
	payQueueStartGateApplied = true
	try {
		payQueueCatchupPaused = payQueueGateAtStartFor(countPayQueue())
	} catch (e) {
		payQueueCatchupPaused = true
		logger(Colors.red(`[validatorClRewardPayout] ALERT pay_queue_start_count_failed: ${(e as Error).message}; catch-up starts paused`))
	}
	logger(Colors.cyan(`[validatorClRewardPayout] pay_queue gate at start paused=${payQueueCatchupPaused ? 1 : 0}`))
}

async function readLaneGasPriceWei(provider: ethers.JsonRpcProvider): Promise<bigint> {
	try {
		const fee = await provider.getFeeData()
		if (fee.gasPrice != null && fee.gasPrice > 0n) return fee.gasPrice
	} catch {
		/* fall through */
	}
	const hex = (await provider.send('eth_gasPrice', [])) as string
	return BigInt(hex)
}

async function recordLaneHolds(eventKeys: readonly string[]): Promise<void> {
	// @qa-begin
	if (flushTestHooks.failLaneHoldWrites && flushTestHooks.failLaneHoldWrites > 0) {
		flushTestHooks.failLaneHoldWrites -= 1
		throw new Error('LANE_HOLD_WRITE_FAILED')
	}
	// @qa-end
	const keys = [...new Set(eventKeys.map((k) => k.toLowerCase()).filter((k) => /^0x[0-9a-f]{64}$/.test(k)))]
	if (!keys.length) return
	await mutateState((s) => holdEventKeys(s, keys))
}

/**
 * Writes the holds of receipted lane rows. It never broadcasts: a failed write keeps the rows in laneReceiptHolds and the next pass
 * retries the write only (r2.6 review M4). The rows are not in any queue, so a failure cannot resend the batch.
 */
async function retryLaneReceiptHolds(): Promise<void> {
	if (!laneReceiptHolds.size) return
	const keys = [...laneReceiptHolds.keys()]
	try {
		await recordLaneHolds(keys)
	} catch (e) {
		logger(Colors.red(`[validatorClRewardPayout] ALERT lane_holds_write_failed n=${keys.length}: ${(e as Error).message}; the receipted rows wait for their holds and are not sent again`))
		return
	}
	for (const k of keys) laneReceiptHolds.delete(k)
}

/**
 * One withdrawNative per lane (pool / project wallet). Shared 0.03 Gwei gas gate with 300s force.
 * Broadcast only after old-Lab holds import + withdrawNative admission. Holds written only after receipt status==1.
 */
async function flushLaneQueues(provider: ethers.JsonRpcProvider, contractAddr: string): Promise<void> {
	// Holds of receipted rows are written first, whatever the gates say: a write never broadcasts (r2.6 review M4).
	await retryLaneReceiptHolds()
	if (!paymentLaneOpen(peekLatestState())) return
	if (!poolLaneQueue.size && !projectLaneQueue.size) return
	if (!isOldLabHoldsImported() || !isWithdrawNativeAdmitted()) {
		logger(
			Colors.yellow(
				`[validatorClRewardPayout] lane flush deferred: oldLabImported=${isOldLabHoldsImported() ? 1 : 0} withdrawNativeAdmitted=${isWithdrawNativeAdmitted() ? 1 : 0} pool=${poolLaneQueue.size} project=${projectLaneQueue.size}`
			)
		)
		return
	}

	let gasPrice: bigint
	try {
		gasPrice = await readLaneGasPriceWei(provider)
	} catch (e) {
		const category = classifyClaimRpcFailure(e)
		logger(Colors.red(`[validatorClRewardPayout] lane gasPrice read failed reason=${category}; keep lane queues`))
		return
	}
	const now = Date.now()
	if (gasPrice > LANE_MAX_GAS_PRICE_WEI) {
		if (laneHighGasForcedInSpan) {
			logger(Colors.yellow(`[validatorClRewardPayout] lane flush paused: this high-gas span was already forced once; gasPriceWei=${gasPrice}`))
			return
		}
		if (laneHighGasSinceMs === null) laneHighGasSinceMs = now
		const waited = now - laneHighGasSinceMs
		if (waited < LANE_HIGH_GAS_FORCE_MS) {
			logger(
				Colors.yellow(
					`[validatorClRewardPayout] lane flush paused: gasPriceWei=${gasPrice} > ${LANE_MAX_GAS_PRICE_WEI}; waitedMs=${waited}`
				)
			)
			return
		}
		// PM 2026-12-06 ruling 5: the forced send resets the high-gas timer and marks this span as forced (once per span).
		laneHighGasSinceMs = null
		laneHighGasForcedInSpan = true
		logger(
			Colors.yellow(
				`[validatorClRewardPayout] lane flush force after high gas waitedMs=${waited} gasPriceWei=${gasPrice}`
			)
		)
	} else {
		laneHighGasSinceMs = null
		laneHighGasForcedInSpan = false
	}

	let balance: bigint
	try {
		balance = await provider.getBalance(contractAddr)
	} catch (e) {
		const category = classifyClaimRpcFailure(e)
		logger(Colors.red(`[validatorClRewardPayout] lane VDR balance read failed reason=${category}; keep lane queues`))
		return
	}

	const lanes: Array<{ lane: 'pool' | 'project_wallet'; to: string; queue: Map<string, LaneQueueRow> }> = [
		{ lane: 'pool', to: pinnedMiningPoolAddress, queue: poolLaneQueue },
		{ lane: 'project_wallet', to: pinnedProjectWalletAddress, queue: projectLaneQueue },
	]
	// r2.6 review M4: a row whose key became blocked after it joined (held, credited, or in flight) is dropped here, never sent.
	const blockedNow = laneBlockedKeySet(peekLatestState())
	for (const { queue } of lanes) for (const k of [...queue.keys()]) if (blockedNow.has(k)) queue.delete(k)
	const batches = lanes
		.filter(({ queue }) => queue.size > 0)
		.map(({ lane, to, queue }) => {
			const rows = [...queue.values()]
			return { lane, to, queue, rows, amount: rows.reduce((sum, r) => sum + r.amount, 0n) }
		})
	if (!batches.length) return
	// PM 2026-12-06 ruling 4: the two lanes are judged once, together. Above the VDR balance neither is sent and no holds are written.
	const total = batches.reduce((sum, b) => sum + b.amount, 0n)
	if (total > balance) {
		logger(
			Colors.yellow(
				`[validatorClRewardPayout] lanes combined shortfall total=${total} balance=${balance}; neither lane sent, holds not written`
			)
		)
		return
	}

	for (const { lane, to, queue, rows, amount } of batches) {
		if (amount === 0n) {
			for (const r of rows) queue.delete(r.eventKey)
			continue
		}
		const eventKeys = rows.map((r) => r.eventKey)
		// Typed through the assertion, not by narrowing: with the send removed from the formal build, a plain `= null` would narrow to never.
		let receipt = null as { hash: string; status?: number } | null
		// @qa-begin
		if (flushTestHooks.withdrawNativeSend) {
			try {
				receipt = await flushTestHooks.withdrawNativeSend({ to, amount, eventKeys, lane })
			} catch (e) {
				logger(Colors.red(`[validatorClRewardPayout] lane ${lane} withdrawNative send failed: ${(e as Error).message}; keep queue`))
				continue
			}
		}
		// @qa-end
		if (!receipt) {
			// Signing-host withdrawNative transport is a separate batch; keep memory queue until wired.
			logger(
				Colors.yellow(
					`[validatorClRewardPayout] lane ${lane} admitted but withdrawNative transport not wired; keep queue n=${rows.length}`
				)
			)
			continue
		}
		if (receipt.status !== 1) {
			logger(Colors.red(`[validatorClRewardPayout] lane ${lane} withdrawNative receipt status!=1 hash=${receipt.hash}; keep queue, holds not written`))
			continue
		}
		// r2.6 review M4: the receipt is in. The rows leave the queue now, so they are never broadcast again. Their holds are written by
		// retryLaneReceiptHolds, and until then they wait in laneReceiptHolds (kept above the watermark).
		for (const r of rows) {
			const k = r.eventKey.toLowerCase()
			queue.delete(k)
			laneReceiptHolds.set(k, { ...r, eventKey: k })
		}
		await retryLaneReceiptHolds()
		logger(Colors.green(`[validatorClRewardPayout] lane ${lane} withdrawNative ok hash=${receipt.hash} n=${eventKeys.length} amount=${amount}`))
	}
}
/**
 * The one writer of the ledger file. Not exported: nothing outside this module can replace the ledger through it.
 */
function atomicWriteState(filePath: string, state: object): void {
	const dir = path.dirname(filePath)
	fs.mkdirSync(dir, { recursive: true })
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
	const body = Buffer.from(JSON.stringify(state, null, 2) + '\n', 'utf8')
	let fd: number | undefined
	let tempCreated = false
	let renamed = false
	try {
		fd = fs.openSync(tmp, 'wx')
		tempCreated = true
		const written = fs.writeSync(fd, body, 0, body.length, null)
		if (written !== body.length) throw new Error(`short state write: ${written}/${body.length}`)
		fs.fsyncSync(fd)
		fs.closeSync(fd)
		fd = undefined
		fs.renameSync(tmp, filePath)
		renamed = true
		const dirFd = fs.openSync(dir, 'r')
		try {
			fs.fsyncSync(dirFd)
		} finally {
			fs.closeSync(dirFd)
		}
	} catch (error) {
		if (fd !== undefined) {
			try { fs.closeSync(fd) } catch { /* preserve the original write error */ }
		}
		if (tempCreated && !renamed) {
			try { fs.unlinkSync(tmp) } catch { /* best-effort cleanup of this call's exclusive temp */ }
		}
		throw new StateWriteUncertainError(
			`state write durability uncertain (renamed=${renamed})`,
			renamed,
			{ cause: error }
		)
	}
}
// @qa-begin
export function __setFlushTestHooks(h: FlushTestHooks | null): void {
	refuseInResident('__setFlushTestHooks')
	flushTestHooks = h ?? {}
	if (h) clearSignerBackoff()
}
// @qa-end

// @qa-begin
/**
 * Set only by the test harness session below; production never sets it, so the guard is unchanged in production.
 * While a test session holds the resident writer, the harness entries may run against it, as they run against the in-process ledger.
 */
let testResidentSession = false

/** Test and harness entry points must not reach a resident writer: it is controlled only through the ops entry. */
function refuseInResident(name: string): void {
	if ((residentStateWriterLease || residentClaimStopProjection) && !testResidentSession) throw new Error(`CLAIM_TEST_ENTRY_REFUSED_IN_RESIDENT ${name}`)
}
// @qa-end

function signerTransportAvailable(): boolean {
	// @qa-begin
	if (typeof flushTestHooks.signerSend === 'function' || flushTestHooks.clJob) return true
	// @qa-end
	return realTransportAllowed()
}

function usesAutonomousSigner(): boolean {
	// @qa-begin
	if (flushTestHooks.clJob) return true
	// @qa-end
	return realTransportAllowed()
}

class SyntheticSignerDispatchBlocked extends Error {}

function resolveSignerConfig(): VdrSignerConfig | null {
	// @qa-begin
	if (flushTestHooks.signerConfig) return flushTestHooks.signerConfig
	// @qa-end
	return readVdrSignerConfig()
}

async function sendSignerTx(tx: VdrSignerTx): Promise<{ hash: string }> {
	// @qa-begin
	if (flushTestHooks.signerSend) {
		assertReporterStopProjectionOpen()
		const latest = peekLatestState()
		const intent = latest.settleIntents.find((item) => item.idempotencyKey === tx.idempotencyKey)
		if (stateWriteUncertain || intent?.status !== 'prepared' || !ownsPayment(latest, intent)) {
			throw new SyntheticSignerDispatchBlocked('CLAIM_SYNTHETIC_DISPATCH_BLOCKED_AFTER_COMMIT')
		}
		return flushTestHooks.signerSend(tx)
	}
	// @qa-end
	throw new SyntheticSignerDispatchBlocked('CLAIM_LEGACY_SEND_UNAVAILABLE')
}

// @qa-begin
/** Test-only transport for legacy wire response and hold fixtures. */
function postSignerClRequest(tx: VdrSignerTx, socketPath: string, timeoutMs = 60_000): Promise<{ hash: string }> {
	if (!socketPath.trim()) return Promise.reject(new Error('vdr payout signer socket is not configured'))
	let body: string
	try {
		body = buildSignerClRequestBody(tx)
	} catch (e) {
		return Promise.reject(e)
	}
	return new Promise((resolve, reject) => {
		let settled = false
		const fail = (reason: string) => {
			if (settled) return
			settled = true
			reject(new SignerOutcomeUnknownError(reason))
		}
		const req = httpRequest(
			{ socketPath, path: '/rpc', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } },
			(res) => { void readSignerHttpResponse(res).then(resolve, reject) }
		)
		req.setTimeout(timeoutMs, () => {
			fail('request_timeout')
			req.destroy()
		})
		req.on('error', () => fail('request_error'))
		req.on('abort', () => fail('request_aborted'))
		req.end(body)
	})
}
// @qa-end

// @qa-begin
/** Transport check for test builds only; the production package is built without it. */
/** Test builds only: one scan of a block range, as a scan worker reads it (no ledger write). */
/** Test seam (stripped from the production closure): the persist step before a signature, run on its own. */
export function __engHarnessPersistIntentBeforeSign(intent: SettleIntent, entries: Array<{ guardianId: bigint; amount: bigint; eventKey: string; blockNumber: number; withdrawalIndex: number; scanLine?: ScanLine }>): Promise<'persisted' | 'conflict' | 'uncertain' | 'blocked'> {
	return persistIntentBeforeSign(intent, entries)
}

export function __engHarnessScanBlocks(provider: unknown, contract: unknown, proxy: string, from: number, to: number, line: ScanLine = 'historical') {
	refuseInResident('__engHarnessScanBlocks')
	return scanBlocksIntoPending(provider as ethers.JsonRpcProvider, contract as ethers.Contract, proxy, from, to, line)
}

export function __engHarnessSignerSendOnce(tx: VdrSignerTx, socketPath: string, timeoutMs?: number): Promise<{ hash: string }> {
	refuseInResident('__engHarnessSignerSendOnce')
	return postSignerClRequest(tx, socketPath, timeoutMs)
}
// @qa-end

/** The real signer transport exists only for a resident writer whose STOP was released through the ops entry. */
function realTransportAllowed(): boolean {
	return residentStateWriterLease !== null && residentClaimStopProjection !== null && residentStopReleased
}

async function readSignerReadiness(config: VdrSignerConfig): Promise<SignerReadiness> {
	// @qa-begin
	if (flushTestHooks.signerStatus) return flushTestHooks.signerStatus()
	if (flushTestHooks.signerSend) return { ready: true, reason: 'test stand-in' }
	// @qa-end
	if (!realTransportAllowed()) return { ready: false, reason: 'not_a_released_resident' }
	return signerReadiness(config)
}

/** Refusals that pass by themselves (locked, rate or budget, busy keys, fee cap, registry, upstream). */
const SIGNER_BACKOFF_MAX_MS = 600_000
/** Reasons that hold for every batch alike (locked, no free key, fee cap, registry): a repeat refused so ends the round. */
const SHARED_REFUSAL_CODES: ReadonlySet<number> = new Set([-32001, -32005, -32006, -32010])
/** With this many batches waiting as refused-and-not-signed, every round says so. It stops nothing. */
const WAITING_NOT_SIGNED_ALERT = 8
/** In-memory order of repeat turns: the intent that has waited longest for one goes next. */
const repeatTurns = new Map<string, number>()
let repeatTurnCounter = 0
let roundRepeatRefused = false
let roundSigned = false
let signerBackoffUntil = 0
let signerBackoffMs = 0
/** Set by a signer failure that ends the round: no further batch is offered in the same round. */
let flushRoundStopped = false

function stopFlushRound(reason: string): void {
	flushRoundStopped = true
	extendSignerBackoff(`flush round stopped (${reason})`)
}

function extendSignerBackoff(what: string): void {
	signerBackoffMs = Math.min(SIGNER_BACKOFF_MAX_MS, Math.max(resolveTickMs(), signerBackoffMs * 2))
	signerBackoffUntil = Date.now() + signerBackoffMs
	logger(Colors.yellow(`[validatorClRewardPayout] ${what}; next attempt in ${Math.round(signerBackoffMs / 1000)}s`))
}

function clearSignerBackoff(): void {
	signerBackoffMs = 0
	signerBackoffUntil = 0
}

function assertReporterStopProjectionOpen(): void {
	const paths = residentClaimStopProjection
	if (!paths) return
	try {
		if (!residentStopReleased || readStopProjection(paths) !== false) throw new Error('CLAIM_STOP_PROJECTION_CLOSED')
	} catch {
		throw new SyntheticSignerDispatchBlocked('CLAIM_STOP_PROJECTION_NOT_OPEN')
	}
}

function makeReadContract(addr: string, provider: ethers.JsonRpcProvider): ethers.Contract {
	// @qa-begin
	if (flushTestHooks.contract) return flushTestHooks.contract(addr) as ethers.Contract
	// @qa-end
	return new ethers.Contract(addr, PAYOUT_ABI, provider)
}

// @qa-begin
/** True when the Claim path wraps public HTTPS fallbacks (observable for tests without reading URLs). Used by the test suite only. */
export function isClaimRpcFallbackProvider(provider: ethers.JsonRpcProvider): boolean {
	return provider instanceof ClaimRpcFallbackProvider
}
// @qa-end

export function createClaimRpcProvider(): ethers.JsonRpcProvider {
	// @qa-begin
	if (flushTestHooks.provider) return flushTestHooks.provider as ethers.JsonRpcProvider
	// @qa-end
	const timeoutMs = resolveClaimRpcHttpTimeoutMs()
	if (!claimRpcFallbacksConfigured()) {
		const req = new ethers.FetchRequest(resolveClaimRpcUrl())
		req.timeout = timeoutMs
		return new ethers.JsonRpcProvider(req, undefined, { staticNetwork: true, batchMaxCount: 1 })
	}
	const seedUrl = claimRpcActiveEndpoints?.[0]?.url ?? resolveClaimRpcEndpointConfig().local.url
	return new ClaimRpcFallbackProvider(seedUrl, timeoutMs)
}

async function requireClaimChain(provider: ethers.JsonRpcProvider): Promise<void> {
	let network: ethers.Network
	try {
		network = await provider.getNetwork()
	} catch {
		throw new Error('RPC_CHAIN_ID_UNKNOWN')
	}
	if (network.chainId !== 224422n) throw new Error('RPC_CHAIN_ID_MISMATCH')
}

type BlockWithdrawal = {
	index: string
	validatorIndex: string
	address: string
	amount: string
}

type RpcBlock = {
	number?: string
	hash?: string
	timestamp?: string
	withdrawals?: BlockWithdrawal[]
}

type PayoutEntry = {
	expectedBeneficiary?: string
	guardianId: bigint
	amount: bigint
	eventKey: string
	blockNumber: number
	withdrawalIndex: number
	scanLine?: ScanLine
	enqueuedAtMs?: number
}

function batchSumWei(entries: PayoutEntry[]): bigint {
	return entries.reduce((a, e) => a + e.amount, 0n)
}

/** Below/equal CAP → ok; above → amount_cap_block (caller must not sign/broadcast/split). */
function assertAmountCapOrAbort(entries: PayoutEntry[]): {
	ok: true
	batchSumWei: string
	capWei: string
} | {
	ok: false
	reason: 'amount_cap_block'
	batchSumWei: string
	capWei: string
} {
	const capWei = CL_SOURCE_BLOCK_CAP_WEI
	const sum = batchSumWei(entries)
	const blockTotals = new Map<number, bigint>()
	for (const entry of entries) blockTotals.set(entry.blockNumber, (blockTotals.get(entry.blockNumber) ?? 0n) + entry.amount)
	if ([...blockTotals.values()].some((amount) => amount > capWei)) {
		return {
			ok: false,
			reason: 'amount_cap_block',
			batchSumWei: sum.toString(),
			capWei: capWei.toString(),
		}
	}
	return { ok: true, batchSumWei: sum.toString(), capWei: capWei.toString() }
}

let payoutStarted = false
/**
 * Committed-state cache: the last state written by mutateState, or the ledger file loaded once.
 * It is never rebuilt from the in-memory pending Map; pending lives only in state.pending.
 */
let stateCache: { file: string; state: DualCursorState } | null = null
let stateWriteUncertain: StateWriteUncertainError | null = null
// Process-local cache version only. It is not a durable commit credential.
let reporterCacheVersion = 0
// True only when this process's latest cached object came from a successful atomicWriteState return.
let reporterCacheHasDurableWriteProof = false
/** Merge queue: every ledger write runs one at a time, each on the latest committed state. */
let stateQueue: Promise<unknown> = Promise.resolve()
type StateWriterLease = {
	readonly filePath: string
	readonly parentPath: string
	readonly parentDev: number
	readonly parentIno: number
	readonly lockDev: number
	readonly lockIno: number
	readonly lockFd: number
	readonly generation: string
	readonly ownerDev: number
	readonly ownerIno: number
	ledgerDev: number | null
	ledgerIno: number | null
	updateLedgerIdentity(): void
	readonly lockDir: string
	readonly ownerPath: string
	readonly ownerText: string
	release(): void
}
let residentStateWriterLease: StateWriterLease | null = null
let activeStateWriterLease: StateWriterLease | null = null
let residentWriterAcceptingMutations = false
const activeReporterJobs = new Set<Promise<void>>()
let reporterStopPromise: Promise<void> | null = null
let reporterStopping = false
type ClaimStopProjectionPaths = Readonly<{ filePath: string; fencePath: string; parentPath: string; parentDev: number; parentIno: number; gid: number; writerLeaseFile: string; challengeSocket: string }>
type ClaimWriterProjectionIdentity = Readonly<{
	bootId: string
	pid: number
	startTicks: string
	uid: number
	generation: string
	lockDev: number
	lockIno: number
	witnessDev: number
	witnessIno: number
}>
const CLAIM_STOP_PROJECTION_ENV = 'CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_PROJECTION'
const CLAIM_STOP_PROJECTION_GID_ENV = 'CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_PROJECTION_GID'
const CLAIM_WRITER_LEASE_FILE_ENV = 'CONET_VALIDATOR_CL_REWARD_PAYOUT_WRITER_LEASE_FILE'
const CLAIM_STOP_CHALLENGE_SOCKET_ENV = 'CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_CHALLENGE_SOCKET'
const CLAIM_STOP_FENCE_BYTES = Buffer.from('CONET_CLAIM_STOP_FENCE_V1\n', 'utf8')
/**
 * Set only by a committed release through the ops entry and cleared by every committed STOP. A resident never
 * pays while it is false, whatever the cached ledger object says. It does not survive the process.
 */
let residentStopReleased = false
let stopControlServer: StopControlServer | null = null
let residentClaimStopProjection: ClaimStopProjectionPaths | null = null
let claimStopFenceOwned = false

function resolveClaimStopProjection(stateFile: string, required = false): ClaimStopProjectionPaths | null {
	const configured = process.env[CLAIM_STOP_PROJECTION_ENV]?.trim() ?? ''
	if (!configured) {
		if (required) throw startupRefusalError('CLAIM_STOP_PROJECTION_PATH_REQUIRED')
		return null
	}
	if (!path.isAbsolute(configured)) throw startupRefusalError('CLAIM_STOP_PROJECTION_PATH_MUST_BE_ABSOLUTE')
	const leaseFile = process.env[CLAIM_WRITER_LEASE_FILE_ENV]?.trim() ?? ''
	const challengeSocket = process.env[CLAIM_STOP_CHALLENGE_SOCKET_ENV]?.trim() ?? ''
	const gidText = process.env[CLAIM_STOP_PROJECTION_GID_ENV]?.trim() ?? ''
	if (!path.isAbsolute(leaseFile) || !path.isAbsolute(challengeSocket) || !/^\d+$/.test(gidText)) throw startupRefusalError('CLAIM_STOP_SHARED_BINDING_REQUIRED')
	const ledger = path.resolve(stateFile)
	const filePath = path.resolve(configured)
	const parentPath = path.dirname(filePath)
	const resolvedLease = path.resolve(leaseFile)
	const resolvedSocket = path.resolve(challengeSocket)
	const names = [path.basename(filePath), path.basename(`${filePath}.fence`), path.basename(resolvedLease), path.basename(resolvedSocket)]
	if (new Set(names).size !== names.length || filePath === ledger || `${filePath}.fence` === ledger || parentPath === path.dirname(ledger) ||
		path.dirname(resolvedLease) !== parentPath || path.dirname(resolvedSocket) !== parentPath || resolvedLease === resolvedSocket) {
		throw new Error('CLAIM_STOP_PROJECTION_DIRECTORY_BINDING_INVALID')
	}
	const parent = fs.lstatSync(parentPath)
	const uid = typeof process.geteuid === 'function' ? process.geteuid() : -1
	const gid = Number(gidText)
	if (!parent.isDirectory() || parent.isSymbolicLink() || fs.realpathSync(parentPath) !== parentPath ||
		parent.uid !== uid || parent.gid !== gid || (parent.mode & 0o7777) !== 0o2710) {
		throw new Error('CLAIM_STOP_PROJECTION_PARENT_UNTRUSTED')
	}
	const lease = fs.lstatSync(resolvedLease)
	if (!lease.isFile() || lease.isSymbolicLink() || lease.nlink !== 1 || lease.uid !== uid || lease.gid !== gid || (lease.mode & 0o777) !== 0o640) {
		throw new Error('CLAIM_WRITER_FLOCK_FILE_UNTRUSTED')
	}
	return Object.freeze({
		filePath,
		fencePath: `${filePath}.fence`,
		parentPath,
		parentDev: parent.dev,
		parentIno: parent.ino,
		gid,
		writerLeaseFile: resolvedLease,
		challengeSocket: resolvedSocket,
	})
}

function assertStopProjectionParent(paths: ClaimStopProjectionPaths): void {
	const current = fs.lstatSync(paths.parentPath)
	if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== paths.parentDev || current.ino !== paths.parentIno ||
		current.uid !== currentUid() || current.gid !== paths.gid || (current.mode & 0o7777) !== 0o2710 ||
		fs.realpathSync(paths.parentPath) !== paths.parentPath) throw new Error('CLAIM_STOP_PROJECTION_PARENT_CHANGED')
}

function currentUid(): number {
	if (typeof process.geteuid !== 'function') throw new Error('CLAIM_UID_UNAVAILABLE')
	return process.geteuid()
}

const BOOT_ID_ENV = 'CONET_CLAIM_BOOT_ID'

/** 32 hex digits, with or without the dashes of the kernel file, as the dashed lower-case form. */
function bootIdForm(raw: string): string | null {
	const text = raw.trim().toLowerCase()
	if (!/^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(text)) return null
	const hex = text.replace(/-/g, '')
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * The id of the present boot. A unit hardened with ProcSubset=pid hides /proc/sys, so the unit passes the same id
 * from the service manager (Environment=CONET_CLAIM_BOOT_ID=%b). Where the kernel file can be read it decides, and a
 * unit value that differs from it refuses. With neither there is no identity.
 */
export function resolveBootId(readKernel: () => string, fromUnit: string | undefined): string {
	let kernel: string | null = null
	try {
		kernel = readKernel()
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code
		if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM') throw e
	}
	const unit = fromUnit === undefined || fromUnit.trim() === '' ? null : bootIdForm(fromUnit)
	if (fromUnit !== undefined && fromUnit.trim() !== '' && unit === null) throw new Error('CLAIM_WRITER_BOOT_ID_INVALID')
	if (kernel !== null) {
		const seen = bootIdForm(kernel)
		if (seen === null) throw new Error('CLAIM_WRITER_BOOT_ID_INVALID')
		if (unit !== null && unit !== seen) throw new Error('CLAIM_WRITER_BOOT_ID_MISMATCH')
		return seen
	}
	if (unit === null) throw new Error('CLAIM_WRITER_BOOT_ID_UNAVAILABLE')
	return unit
}

function linuxProcessStartTicks(pid: number): { bootId: string; startTicks: string; uid: number } {
	if (process.platform !== 'linux' || !Number.isSafeInteger(pid) || pid <= 0) throw new Error('CLAIM_WRITER_IDENTITY_UNSUPPORTED')
	const bootId = resolveBootId(() => fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8'), process.env[BOOT_ID_ENV])
	const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
	const close = stat.lastIndexOf(')')
	if (close < 0) throw new Error('CLAIM_WRITER_PROC_STAT_INVALID')
	const fields = stat.slice(close + 1).trim().split(/\s+/)
	const startTicks = fields[19]
	if (!startTicks || !/^\d+$/.test(startTicks)) throw new Error('CLAIM_WRITER_START_TICKS_INVALID')
	const procStat = fs.statSync(`/proc/${pid}`)
	if (!Number.isSafeInteger(procStat.uid) || procStat.uid < 0) throw new Error('CLAIM_WRITER_PROC_UID_INVALID')
	return { bootId, startTicks, uid: procStat.uid }
}

function currentClaimWriterIdentity(): ClaimWriterProjectionIdentity {
	const lease = activeStateWriterLease ?? residentStateWriterLease
	if (!lease || typeof process.geteuid !== 'function') throw new Error('CLAIM_WRITER_LEASE_IDENTITY_UNAVAILABLE')
	const kernel = linuxProcessStartTicks(process.pid)
	const lockFdStat = fs.fstatSync(lease.lockFd)
	const lockPathStat = fs.lstatSync(lease.lockDir)
	const uid = process.geteuid()
	if (kernel.uid !== uid || lockFdStat.dev !== lease.lockDev || lockFdStat.ino !== lease.lockIno ||
		!lockPathStat.isDirectory() || lockPathStat.isSymbolicLink() || lockPathStat.dev !== lease.lockDev ||
		lockPathStat.ino !== lease.lockIno || lockPathStat.uid !== uid || (lockPathStat.mode & 0o777) !== 0o700) {
		throw new Error('CLAIM_WRITER_LEASE_IDENTITY_CHANGED')
	}
	const projection = residentClaimStopProjection
	if (!projection) throw new Error('CLAIM_STOP_PROJECTION_REQUIRED')
	const witness = assertKernelFlockHeld(projection.writerLeaseFile, process.pid, uid, projection.gid)
	return Object.freeze({ bootId: kernel.bootId, pid: process.pid, startTicks: kernel.startTicks, uid, generation: lease.generation,
		lockDev: lease.lockDev, lockIno: lease.lockIno, witnessDev: witness.dev, witnessIno: witness.ino })
}

function linuxDeviceParts(dev: number): { major: bigint; minor: bigint } {
	const value = BigInt(dev)
	return { major: ((value >> 8n) & 0xfffn) | ((value >> 32n) & ~0xfffn), minor: (value & 0xffn) | ((value >> 12n) & ~0xffn) }
}

/** True if one of the fdinfo texts shows an exclusive flock of this pid on exactly this device and inode. */
export function fdinfoShowsLock(fdinfos: readonly string[], pid: number, dev: number, ino: number): boolean {
	const { major, minor } = linuxDeviceParts(dev)
	return fdinfos.some((text) => text.split('\n').some((line) => {
		const m = /^lock:\s*\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+(\d+)\s+([0-9a-f]+):([0-9a-f]+):(\d+)\s/i.exec(`${line} `)
		return !!m && Number(m[1]) === pid && BigInt(`0x${m[2]}`) === major && BigInt(`0x${m[3]}`) === minor && BigInt(m[4]!) === BigInt(ino)
	}))
}

function ownFdinfos(): string[] {
	const out: string[] = []
	for (const fd of fs.readdirSync('/proc/self/fdinfo')) {
		try {
			out.push(fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))
		} catch {
			// a descriptor that closed since the listing, such as the one used to list
		}
	}
	return out
}

function assertKernelFlockHeld(file: string, pid: number, uid: number, expectedGid: number): { dev: number; ino: number } {
	if (!file || process.platform !== 'linux') throw new Error('CLAIM_WRITER_FLOCK_UNAVAILABLE')
	const before = fs.lstatSync(file)
	if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.uid !== uid ||
		before.gid !== expectedGid || (before.mode & 0o777) !== 0o640) {
		throw new Error('CLAIM_WRITER_FLOCK_PATH_UNTRUSTED')
	}
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
	let st: fs.Stats
	try {
		st = fs.fstatSync(fd)
		if (!st.isFile() || st.dev !== before.dev || st.ino !== before.ino || st.nlink !== 1) throw new Error('CLAIM_WRITER_FLOCK_FD_REBOUND')
	} finally { fs.closeSync(fd) }
	if (pid !== process.pid) throw new Error('CLAIM_WRITER_FLOCK_UNAVAILABLE')
	// The lock is listed under this process's own descriptor inherited from flock --no-fork; unlike /proc/locks that
	// stays visible in a unit hardened with ProcSubset=pid.
	const held = fdinfoShowsLock(ownFdinfos(), pid, st.dev, st.ino)
	const after = fs.lstatSync(file)
	if (!held || after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mode !== before.mode ||
		after.uid !== before.uid || after.gid !== before.gid) throw new Error('CLAIM_WRITER_FLOCK_NOT_HELD_BY_PROCESS')
	return { dev: before.dev, ino: before.ino }
}

function statOptional(file: string): fs.Stats | null {
	try { return fs.lstatSync(file) } catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
		throw error
	}
}

function assertProjectionFileStat(stat: fs.Stats, maxBytes = 1024): void {
	const euid = typeof process.geteuid === 'function' ? process.geteuid() : -1
	if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size <= 0 || stat.size > maxBytes ||
	(stat.mode & 0o777) !== 0o640 || (euid >= 0 && stat.uid !== euid) || !residentClaimStopProjection || stat.gid !== residentClaimStopProjection.gid) {
		throw new Error('CLAIM_STOP_PROJECTION_FILE_UNTRUSTED')
	}
}

function assertProjectionGroup(filePath: string, expectedGid: number): void {
	const parent = fs.lstatSync(path.dirname(filePath))
	const file = fs.lstatSync(filePath)
	if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== currentUid() || parent.gid !== expectedGid ||
		(parent.mode & 0o7777) !== 0o2710 || !file.isFile() || file.isSymbolicLink() || file.uid !== currentUid() ||
		file.gid !== expectedGid || (file.mode & 0o777) !== 0o640) throw new Error('CLAIM_STOP_PROJECTION_GROUP_INVALID')
}

function projectionFencePresent(paths: ClaimStopProjectionPaths): boolean {
	assertStopProjectionParent(paths)
	const stat = statOptional(paths.fencePath)
	if (!stat) return false
	const euid = typeof process.geteuid === 'function' ? process.geteuid() : -1
	if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size < 0 || stat.size > CLAIM_STOP_FENCE_BYTES.length ||
		(stat.mode & 0o022) !== 0 || (euid >= 0 && stat.uid !== euid && stat.uid !== 0)) throw new Error('CLAIM_STOP_FENCE_INVALID')
	let fd: number | undefined
	try {
		fd = fs.openSync(paths.fencePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
		const beforeFd = fs.fstatSync(fd)
		if (!beforeFd.isFile() || beforeFd.dev !== stat.dev || beforeFd.ino !== stat.ino || beforeFd.size !== stat.size) throw new Error('CLAIM_STOP_FENCE_CHANGED_BEFORE_READ')
		const bytes = Buffer.alloc(CLAIM_STOP_FENCE_BYTES.length + 1)
		let length = 0
		while (length < bytes.length) {
			const count = fs.readSync(fd, bytes, length, bytes.length - length, null)
			if (count === 0) break
			length += count
		}
		const afterFd = fs.fstatSync(fd)
		const afterPath = fs.lstatSync(paths.fencePath)
		if (length !== CLAIM_STOP_FENCE_BYTES.length || !bytes.subarray(0, length).equals(CLAIM_STOP_FENCE_BYTES) ||
			afterFd.dev !== beforeFd.dev || afterFd.ino !== beforeFd.ino || afterFd.size !== beforeFd.size ||
			afterFd.mtimeMs !== beforeFd.mtimeMs || afterFd.ctimeMs !== beforeFd.ctimeMs ||
			afterPath.dev !== beforeFd.dev || afterPath.ino !== beforeFd.ino) throw new Error('CLAIM_STOP_FENCE_INVALID')
	} finally {
		if (fd !== undefined) fs.closeSync(fd)
	}
	return true
}

function assertNoProjectionFence(paths: ClaimStopProjectionPaths): void {
	if (projectionFencePresent(paths)) throw new Error('CLAIM_STOP_FENCE_ACTIVE')
}

function syncProjectionParent(paths: ClaimStopProjectionPaths): void {
	assertStopProjectionParent(paths)
	const fd = fs.openSync(paths.parentPath, 'r')
	try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}

function installProjectionFence(paths: ClaimStopProjectionPaths): void {
	assertStopProjectionParent(paths)
	if (claimStopFenceOwned) {
		if (!projectionFencePresent(paths)) throw new Error('CLAIM_STOP_FENCE_OWNERSHIP_LOST')
		return
	}
	if (projectionFencePresent(paths)) throw new Error('CLAIM_STOP_FENCE_UNRESOLVED')
	let fd: number | undefined
	try {
		fd = fs.openSync(paths.fencePath, 'wx', 0o600)
		claimStopFenceOwned = true
		const stat = fs.fstatSync(fd)
		const euid = typeof process.geteuid === 'function' ? process.geteuid() : -1
		if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size !== 0 || (stat.mode & 0o022) !== 0 ||
			(euid >= 0 && stat.uid !== euid && stat.uid !== 0)) throw new Error('CLAIM_STOP_FENCE_FILE_UNTRUSTED')
		let offset = 0
		while (offset < CLAIM_STOP_FENCE_BYTES.length) {
			const count = fs.writeSync(fd, CLAIM_STOP_FENCE_BYTES, offset, CLAIM_STOP_FENCE_BYTES.length - offset, null)
			if (count <= 0) throw new Error('CLAIM_STOP_FENCE_SHORT_WRITE')
			offset += count
		}
		fs.fsyncSync(fd)
		fs.closeSync(fd)
		fd = undefined
		syncProjectionParent(paths)
		if (!projectionFencePresent(paths)) throw new Error('CLAIM_STOP_FENCE_NOT_VISIBLE')
	} catch (error) {
		if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* retain original failure */ } }
		throw new Error('CLAIM_STOP_FENCE_DURABILITY_UNKNOWN', { cause: error })
	}
}

function readStopProjection(paths: ClaimStopProjectionPaths, checkFence = true): boolean {
	let fd: number | undefined
	try {
		assertStopProjectionParent(paths)
		assertProjectionGroup(paths.filePath, paths.gid)
		if (checkFence) assertNoProjectionFence(paths)
		const beforePath = fs.lstatSync(paths.filePath)
		assertProjectionFileStat(beforePath)
		fd = fs.openSync(paths.filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
		const beforeFd = fs.fstatSync(fd)
		if (!beforeFd.isFile() || beforeFd.dev !== beforePath.dev || beforeFd.ino !== beforePath.ino || beforeFd.size !== beforePath.size) {
			throw new Error('CLAIM_STOP_PROJECTION_CHANGED_BEFORE_READ')
		}
		const bounded = Buffer.alloc(1025)
		let length = 0
		while (length < bounded.length) {
			const count = fs.readSync(fd, bounded, length, bounded.length - length, null)
			if (count === 0) break
			length += count
		}
		if (length > 1024 || length !== beforeFd.size) throw new Error('CLAIM_STOP_PROJECTION_SIZE_CHANGED')
		const afterFd = fs.fstatSync(fd)
		const afterPath = fs.lstatSync(paths.filePath)
		if (afterFd.dev !== beforeFd.dev || afterFd.ino !== beforeFd.ino || afterFd.size !== beforeFd.size ||
			afterFd.mtimeMs !== beforeFd.mtimeMs || afterFd.ctimeMs !== beforeFd.ctimeMs ||
			afterPath.dev !== beforeFd.dev || afterPath.ino !== beforeFd.ino) throw new Error('CLAIM_STOP_PROJECTION_CHANGED_DURING_READ')
		const text = new TextDecoder('utf-8', { fatal: true }).decode(bounded.subarray(0, length))
		const parsed: unknown = JSON.parse(text)
		if (JSON.stringify(parsed, null, 2) + '\n' !== text || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			throw new Error('CLAIM_STOP_PROJECTION_NOT_CANONICAL')
		}
		const root = parsed as Record<string, unknown>
		if (!root.signerControl || typeof root.signerControl !== 'object' || Array.isArray(root.signerControl)) throw new Error('CLAIM_STOP_PROJECTION_SCHEMA_INVALID')
		const control = root.signerControl as Record<string, unknown>
		if (Object.keys(control).length !== 1 || typeof control.stop !== 'boolean') throw new Error('CLAIM_STOP_PROJECTION_SCHEMA_INVALID')
		if (root.version === 2 && Object.keys(root).length === 2) {
			if (control.stop !== true) throw new Error('CLAIM_STOP_LEGACY_OPEN_UNTRUSTED')
		} else if (root.version === 4 && Object.keys(root).length === 3 && root.writer && typeof root.writer === 'object' && !Array.isArray(root.writer)) {
			const writer = root.writer as Record<string, unknown>
			if (Object.keys(writer).length !== 9 || typeof writer.bootId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(writer.bootId) ||
				typeof writer.pid !== 'number' || !Number.isSafeInteger(writer.pid) || writer.pid <= 0 ||
				typeof writer.startTicks !== 'string' || !/^\d+$/.test(writer.startTicks) ||
				typeof writer.uid !== 'number' || !Number.isSafeInteger(writer.uid) || writer.uid < 0 ||
				typeof writer.generation !== 'string' || !/^[0-9a-f]{32}$/.test(writer.generation) ||
				typeof writer.lockDev !== 'number' || !Number.isSafeInteger(writer.lockDev) || writer.lockDev < 0 ||
				typeof writer.lockIno !== 'number' || !Number.isSafeInteger(writer.lockIno) || writer.lockIno <= 0 ||
				typeof writer.witnessDev !== 'number' || !Number.isSafeInteger(writer.witnessDev) || writer.witnessDev < 0 ||
				typeof writer.witnessIno !== 'number' || !Number.isSafeInteger(writer.witnessIno) || writer.witnessIno <= 0) {
				throw new Error('CLAIM_STOP_PROJECTION_WRITER_INVALID')
			}
			if (!control.stop) {
				if (residentClaimStopProjection?.filePath !== paths.filePath) throw new Error('CLAIM_STOP_PROJECTION_RESIDENT_PATH_MISMATCH')
				const current = currentClaimWriterIdentity()
				if (writer.bootId !== current.bootId || writer.pid !== current.pid || writer.startTicks !== current.startTicks ||
					writer.uid !== current.uid || writer.generation !== current.generation || writer.lockDev !== current.lockDev ||
					writer.lockIno !== current.lockIno || writer.witnessDev !== current.witnessDev || writer.witnessIno !== current.witnessIno) {
					throw new Error('CLAIM_STOP_PROJECTION_WRITER_IDENTITY_MISMATCH')
				}
			}
		} else throw new Error('CLAIM_STOP_PROJECTION_SCHEMA_INVALID')
		const finalFd = fs.fstatSync(fd)
		const finalPath = fs.lstatSync(paths.filePath)
		if (finalFd.dev !== beforeFd.dev || finalFd.ino !== beforeFd.ino || finalFd.size !== beforeFd.size ||
			finalFd.mtimeMs !== beforeFd.mtimeMs || finalFd.ctimeMs !== beforeFd.ctimeMs || finalPath.dev !== beforeFd.dev || finalPath.ino !== beforeFd.ino) {
			throw new Error('CLAIM_STOP_PROJECTION_CHANGED_AFTER_PARSE')
		}
		if (checkFence) assertNoProjectionFence(paths)
		return control.stop
	} catch {
		throw new Error('CLAIM_STOP_PROJECTION_UNKNOWN')
	} finally {
		if (fd !== undefined) fs.closeSync(fd)
	}
}

function writeStopProjection(paths: ClaimStopProjectionPaths, stop: boolean): void {
	assertStopProjectionParent(paths)
	const existing = statOptional(paths.filePath)
	if (existing) assertProjectionFileStat(existing)
	const value = stop
		? { version: 2, signerControl: { stop: true } }
		: { version: 4, signerControl: { stop: false }, writer: currentClaimWriterIdentity() }
	const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8')
	const temp = `${paths.filePath}.${process.pid}.${randomBytes(12).toString('hex')}.tmp`
	let fd: number | undefined
	let renamed = false
	try {
		fd = fs.openSync(temp, 'wx', 0o600)
		let offset = 0
		while (offset < bytes.length) {
			const count = fs.writeSync(fd, bytes, offset, bytes.length - offset, null)
			if (count <= 0) throw new Error('CLAIM_STOP_PROJECTION_SHORT_WRITE')
			offset += count
		}
		fs.fchmodSync(fd, 0o640)
		const writtenStat = fs.fstatSync(fd)
		if (!writtenStat.isFile() || writtenStat.nlink !== 1 || writtenStat.uid !== currentUid() || writtenStat.gid !== paths.gid ||
			(writtenStat.mode & 0o777) !== 0o640 || writtenStat.size !== bytes.length) throw new Error('CLAIM_STOP_PROJECTION_TEMP_UNTRUSTED')
		fs.fsyncSync(fd)
		fs.closeSync(fd)
		fd = undefined
		const tempStat = fs.lstatSync(temp)
		if (!tempStat.isFile() || tempStat.isSymbolicLink() || tempStat.uid !== currentUid() || tempStat.gid !== paths.gid ||
			(tempStat.mode & 0o777) !== 0o640 || tempStat.nlink !== 1 || tempStat.dev !== writtenStat.dev || tempStat.ino !== writtenStat.ino ||
			tempStat.size !== writtenStat.size || tempStat.mtimeMs !== writtenStat.mtimeMs || tempStat.ctimeMs !== writtenStat.ctimeMs) throw new Error('CLAIM_STOP_PROJECTION_TEMP_REBOUND')
		assertStopProjectionParent(paths)
		const current = statOptional(paths.filePath)
		if (current) {
			assertProjectionFileStat(current)
			if (!existing || current.dev !== existing.dev || current.ino !== existing.ino) throw new Error('CLAIM_STOP_PROJECTION_REBOUND')
		} else if (existing) throw new Error('CLAIM_STOP_PROJECTION_REMOVED')
		fs.renameSync(temp, paths.filePath)
		renamed = true
		syncProjectionParent(paths)
		if (readStopProjection(paths, false) !== stop) throw new Error('CLAIM_STOP_PROJECTION_READBACK_MISMATCH')
	} catch (error) {
		throw new Error(`CLAIM_STOP_PROJECTION_WRITE_UNCERTAIN; renamed=${renamed}`, { cause: error })
	} finally {
		if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* preserve write failure */ } }
		if (!renamed) { try { fs.unlinkSync(temp) } catch { /* best effort for only this exclusive temporary */ } }
	}
}

let claimChallengeServer: net.Server | null = null
let claimChallengeSocketIdentity: { dev: number; ino: number } | null = null

function startClaimChallengeServer(paths: ClaimStopProjectionPaths, onReady: () => void): void {
	if (claimChallengeServer) throw new Error('CLAIM_CHALLENGE_ALREADY_RUNNING')
	const existing = statOptional(paths.challengeSocket)
	if (existing) throw new Error('CLAIM_CHALLENGE_SOCKET_ALREADY_EXISTS')
	const server = net.createServer((socket) => {
		socket.setEncoding('utf8')
		socket.on('error', () => undefined)
		let raw = ''
		const timer = setTimeout(() => socket.destroy(), 750)
		socket.on('data', (chunk: string) => {
			raw += chunk
			if (raw.length > 512) { socket.destroy(); return }
			const end = raw.indexOf('\n')
			if (end < 0) return
			clearTimeout(timer)
			try {
				const request = JSON.parse(raw.slice(0, end)) as Record<string, unknown>
				if (request.v !== 1 || typeof request.nonce !== 'string' || !/^[0-9a-f]{48}$/.test(request.nonce)) throw new Error('challenge request invalid')
				if (reporterStopping || stateWriteUncertain) throw new Error('challenge reporter unavailable')
				assertStateWriterLeaseCurrent()
				const writer = currentClaimWriterIdentity()
				const projection = residentClaimStopProjection
				if (!projection || projection.filePath !== paths.filePath) throw new Error('challenge projection changed')
				assertChallengeSocketIdentity(paths)
				const stop = readStopProjection(paths)
				if (stop) throw new Error('challenge stop active')
				socket.end(JSON.stringify({ v: 1, nonce: request.nonce, pid: writer.pid, uid: writer.uid, bootId: writer.bootId,
					startTicks: writer.startTicks, generation: writer.generation, lockDev: writer.lockDev, lockIno: writer.lockIno,
					witnessDev: writer.witnessDev, witnessIno: writer.witnessIno, live: true }) + '\n')
			} catch {
				socket.end('{"v":1,"live":false}\n')
			}
		})
		socket.on('close', () => clearTimeout(timer))
	})
	server.on('error', () => {
		claimChallengeServer = null; claimChallengeSocketIdentity = null; reporterStopping = true; residentWriterAcceptingMutations = false
		stateWriteUncertain = new StateWriteUncertainError('Claim challenge endpoint failed', false)
	})
	server.listen(paths.challengeSocket, () => {
		try {
			fs.chmodSync(paths.challengeSocket, 0o620)
			const st = fs.lstatSync(paths.challengeSocket)
			if (!st.isSocket() || st.isSymbolicLink() || st.uid !== currentUid() || st.gid !== paths.gid || (st.mode & 0o777) !== 0o620) {
				throw new Error('CLAIM_CHALLENGE_SOCKET_UNTRUSTED')
			}
			claimChallengeSocketIdentity = { dev: st.dev, ino: st.ino }
			assertChallengeSocketIdentity(paths)
			onReady()
		} catch {
			reporterStopping = true
			residentWriterAcceptingMutations = false
			stateWriteUncertain = new StateWriteUncertainError('Claim challenge endpoint could not be safely bound', false)
			try { server.close() } catch { /* retain STOP and original writer lease */ }
		}
	})
	claimChallengeServer = server
}

function assertChallengeSocketIdentity(paths: ClaimStopProjectionPaths): void {
	const expected = claimChallengeSocketIdentity
	if (!expected) throw new Error('CLAIM_CHALLENGE_SOCKET_IDENTITY_UNAVAILABLE')
	const parent = fs.lstatSync(paths.parentPath)
	const socket = fs.lstatSync(paths.challengeSocket)
	if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== currentUid() || parent.gid !== paths.gid ||
		(parent.mode & 0o7777) !== 0o2710 || !socket.isSocket() || socket.isSymbolicLink() || socket.uid !== currentUid() ||
		socket.gid !== paths.gid || (socket.mode & 0o777) !== 0o620 || socket.dev !== expected.dev || socket.ino !== expected.ino) {
		throw new Error('CLAIM_CHALLENGE_SOCKET_REBOUND')
	}
}

async function stopClaimChallengeServer(paths: ClaimStopProjectionPaths): Promise<void> {
	const server = claimChallengeServer
	if (!server) return
	assertChallengeSocketIdentity(paths)
	await new Promise<void>((resolvePromise, reject) => server.close(error => error ? reject(error) : resolvePromise()))
	claimChallengeServer = null
	const expected = claimChallengeSocketIdentity
	claimChallengeSocketIdentity = null
	const afterClose = statOptional(paths.challengeSocket)
	if (afterClose) {
		if (!expected || !afterClose.isSocket() || afterClose.dev !== expected.dev || afterClose.ino !== expected.ino ||
			afterClose.uid !== currentUid() || afterClose.gid !== paths.gid || (afterClose.mode & 0o777) !== 0o620) {
			throw new Error('CLAIM_CHALLENGE_SOCKET_CLEANUP_UNKNOWN')
		}
		fs.unlinkSync(paths.challengeSocket)
		const dirFd = fs.openSync(paths.parentPath, 'r')
		try { fs.fsyncSync(dirFd) } finally { fs.closeSync(dirFd) }
	}
}

function clearProjectionFence(paths: ClaimStopProjectionPaths): void {
	assertStopProjectionParent(paths)
	if (!claimStopFenceOwned || !projectionFencePresent(paths)) throw new Error('CLAIM_STOP_FENCE_OWNERSHIP_UNKNOWN')
	fs.unlinkSync(paths.fencePath)
	try {
		syncProjectionParent(paths)
	} catch (error) {
		// Re-close the projection first, then restore the fence if possible. An OPEN
		// projection must never be the only surviving state after uncertain fence removal.
		try { writeStopProjection(paths, true) } catch { /* retain the durable/visible fence where possible */ }
		try {
			const fd = fs.openSync(paths.fencePath, 'wx', 0o600)
			try {
				let offset = 0
				while (offset < CLAIM_STOP_FENCE_BYTES.length) {
					const count = fs.writeSync(fd, CLAIM_STOP_FENCE_BYTES, offset, CLAIM_STOP_FENCE_BYTES.length - offset, null)
					if (count <= 0) throw new Error('CLAIM_STOP_FENCE_RESTORE_SHORT_WRITE')
					offset += count
				}
				fs.fsyncSync(fd)
			} finally { fs.closeSync(fd) }
			try { syncProjectionParent(paths) } catch { /* still report the original durability failure */ }
		} catch { /* absent marker remains an explicit durability unknown to the owning process */ }
		throw new Error('CLAIM_STOP_FENCE_CLEAR_DURABILITY_UNKNOWN', { cause: error })
	}
	if (projectionFencePresent(paths)) throw new Error('CLAIM_STOP_FENCE_STILL_PRESENT')
	claimStopFenceOwned = false
}

/** Removes temporary files left by a crashed ledger write (atomicWriteState naming only). Call only while the state-writer lease is held. */
function removeStaleLedgerTemps(parent: string, ledgerBase: string): string[] {
	const escaped = ledgerBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
	const pattern = new RegExp(`^${escaped}\\.\\d+\\.\\d+\\.tmp$`)
	const removed: string[] = []
	for (const name of fs.readdirSync(parent)) {
		if (!pattern.test(name)) continue
		const full = path.join(parent, name)
		const st = fs.lstatSync(full)
		if (!st.isFile() || st.isSymbolicLink()) continue
		fs.unlinkSync(full)
		removed.push(name)
	}
	if (removed.length > 0) {
		logger(Colors.yellow(`[validatorClRewardPayout] removed ${removed.length} stale ledger temp file(s) from a crashed write: ${removed.join(', ')}`))
	}
	return removed
}

/**
 * Candidate-local cross-process writer exclusion. The lock directory is adjacent to the canonical ledger path,
 * created atomically and deliberately left behind after a crash or uncertain write; stale locks require manual
 * recovery. Older binaries do not honor this lock, so this is not evidence that an uncoordinated old writer is absent.
 */
function acquireStateWriterLease(filePath: string): StateWriterLease {
	const absolute = path.resolve(filePath)
	const parent = fs.realpathSync(path.dirname(absolute))
	const parentStat = fs.statSync(parent)
	const canonicalFile = path.join(parent, path.basename(absolute))
	let ledgerIdentity: { dev: number; ino: number } | null = null
	try {
		const fileStat = fs.lstatSync(canonicalFile)
		if (!fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.nlink !== 1) throw new Error('STATE_PATH_NOT_REGULAR_OR_UNIQUE')
		ledgerIdentity = { dev: fileStat.dev, ino: fileStat.ino }
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
	}
	const lockDir = path.join(parent, `.${path.basename(canonicalFile)}.claim-writer-lock`)
	try {
		fs.mkdirSync(lockDir, { mode: 0o700 })
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
			throw new Error('STATE_WRITER_LOCKED; existing lock is never auto-cleared')
		}
		throw error
	}
	const token = randomBytes(32).toString('hex')
	const generation = randomBytes(16).toString('hex')
	const ownerPath = path.join(lockDir, 'owner.json')
	const ownerText = JSON.stringify({ pid: process.pid, token, ledger: canonicalFile }) + '\n'
	let fd: number | undefined
	let lockFd: number | undefined
	let lockIdentity: { dev: number; ino: number } | undefined
	let ownerIdentity: { dev: number; ino: number } | undefined
	try {
		lockFd = fs.openSync(lockDir, 'r')
		const lockFdStat = fs.fstatSync(lockFd)
		lockIdentity = { dev: lockFdStat.dev, ino: lockFdStat.ino }
		fd = fs.openSync(ownerPath, 'wx', 0o600)
		const ownerStat = fs.fstatSync(fd)
		ownerIdentity = { dev: ownerStat.dev, ino: ownerStat.ino }
		const lockStat = fs.lstatSync(lockDir)
		const euid = typeof process.geteuid === 'function' ? process.geteuid() : -1
		if (!ownerStat.isFile() || ownerStat.nlink !== 1 || (ownerStat.mode & 0o777) !== 0o600 ||
			(euid >= 0 && ownerStat.uid !== euid) || lockStat.isSymbolicLink() || !lockStat.isDirectory() ||
			(lockStat.mode & 0o777) !== 0o700 || (euid >= 0 && lockStat.uid !== euid)) {
			throw new Error('STATE_WRITER_LOCK_MODE_OR_IDENTITY_INVALID')
		}
		fs.writeFileSync(fd, ownerText, 'utf8')
		fs.fsyncSync(fd)
		fs.closeSync(fd)
		fd = undefined
		fs.fsyncSync(lockFd)
		const parentFd = fs.openSync(parent, 'r')
		try { fs.fsyncSync(parentFd) } finally { fs.closeSync(parentFd) }
	} catch (error) {
		if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* preserve cause */ } }
		if (lockFd !== undefined) { try { fs.closeSync(lockFd) } catch { /* preserve cause */ } }
		// Keep the exclusive directory as a fail-closed recovery marker.
		throw new Error('STATE_WRITER_LOCK_SETUP_UNCERTAIN; lock retained', { cause: error })
	}
	let released = false
	if (lockFd === undefined || !lockIdentity || !ownerIdentity) throw new Error('STATE_WRITER_LOCK_IDENTITY_UNAVAILABLE; lock retained')
	const assertOwned = (): void => {
		if (fs.realpathSync(path.dirname(canonicalFile)) !== parent) throw new Error('STATE_WRITER_PARENT_REBOUND; lock retained')
		const currentParent = fs.statSync(parent)
		const lockNow = fs.lstatSync(lockDir)
		const ownerNow = fs.lstatSync(ownerPath)
		const openLock = fs.fstatSync(lockFd!)
		if (currentParent.dev !== parentStat.dev || currentParent.ino !== parentStat.ino ||
			openLock.dev !== lockIdentity!.dev || openLock.ino !== lockIdentity!.ino ||
			lockNow.dev !== lockIdentity.dev || lockNow.ino !== lockIdentity.ino || !lockNow.isDirectory() || lockNow.isSymbolicLink() || (lockNow.mode & 0o777) !== 0o700 ||
			ownerNow.dev !== ownerIdentity.dev || ownerNow.ino !== ownerIdentity.ino || !ownerNow.isFile() || ownerNow.isSymbolicLink() || (ownerNow.mode & 0o777) !== 0o600 ||
			fs.readFileSync(ownerPath, 'utf8') !== ownerText) {
			throw new Error('STATE_WRITER_OWNERSHIP_UNKNOWN; lock retained')
		}
		try {
			const ledgerNow = fs.lstatSync(canonicalFile)
			if (!ledgerNow.isFile() || ledgerNow.isSymbolicLink() || ledgerNow.nlink !== 1 ||
				ledgerNow.dev !== ledgerIdentity?.dev || ledgerNow.ino !== ledgerIdentity?.ino) {
				throw new Error('STATE_WRITER_LEDGER_IDENTITY_CHANGED; lock retained')
			}
		} catch (error) {
			if (!ledgerIdentity && (error as NodeJS.ErrnoException)?.code === 'ENOENT') return
			throw error
		}
	}
	// Framework 5 P6: a writer that died mid-write leaves its temporary file beside the ledger. The lease is held here, so no live
	// writer can own a temp file; only this writer's naming (<ledger>.<pid>.<ms>.tmp, see atomicWriteState) is removed.
	removeStaleLedgerTemps(parent, path.basename(canonicalFile))
	return {
		filePath: canonicalFile,
		parentPath: parent,
		parentDev: parentStat.dev,
		parentIno: parentStat.ino,
		lockDev: lockIdentity.dev,
		lockIno: lockIdentity.ino,
		lockFd,
		generation,
		ownerDev: ownerIdentity.dev,
		ownerIno: ownerIdentity.ino,
		ledgerDev: ledgerIdentity?.dev ?? null,
		ledgerIno: ledgerIdentity?.ino ?? null,
		updateLedgerIdentity(): void {
			const st = fs.lstatSync(canonicalFile)
			if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw new Error('STATE_WRITER_LEDGER_NOT_REGULAR_OR_UNIQUE')
			ledgerIdentity = { dev: st.dev, ino: st.ino }
			this.ledgerDev = st.dev
			this.ledgerIno = st.ino
		},
		lockDir,
		ownerPath,
		ownerText,
		release(): void {
			if (released) throw new Error('STATE_WRITER_LOCK_RELEASE_DUPLICATE')
			assertOwned()
			const lockStat = fs.lstatSync(lockDir)
			const ownerStat = fs.lstatSync(ownerPath)
			if (!lockStat.isDirectory() || lockStat.isSymbolicLink() || (lockStat.mode & 0o777) !== 0o700 ||
				!ownerStat.isFile() || ownerStat.isSymbolicLink() || ownerStat.nlink !== 1 || (ownerStat.mode & 0o777) !== 0o600 ||
				fs.readFileSync(ownerPath, 'utf8') !== ownerText) {
				throw new Error('STATE_WRITER_LOCK_OWNERSHIP_UNKNOWN; lock retained')
			}
			fs.unlinkSync(ownerPath)
			fs.rmdirSync(lockDir)
			released = true
			const parentFd = fs.openSync(parent, 'r')
			try { fs.fsyncSync(parentFd) } finally { fs.closeSync(parentFd) }
			fs.closeSync(lockFd!)
		},
	}
}

function assertStateWriterLeaseCurrent(): void {
	const lease = activeStateWriterLease ?? residentStateWriterLease
	if (!lease) return
	const parent = fs.realpathSync(path.dirname(lease.filePath))
	const parentStat = fs.statSync(lease.parentPath)
	const lockStat = fs.lstatSync(lease.lockDir)
	const openLockStat = fs.fstatSync(lease.lockFd)
	const ownerStat = fs.lstatSync(lease.ownerPath)
	const euid = typeof process.geteuid === 'function' ? process.geteuid() : -1
	if (parent !== lease.parentPath || parentStat.dev !== lease.parentDev || parentStat.ino !== lease.parentIno ||
		openLockStat.dev !== lease.lockDev || openLockStat.ino !== lease.lockIno ||
		lockStat.dev !== lease.lockDev || lockStat.ino !== lease.lockIno || !lockStat.isDirectory() || lockStat.isSymbolicLink() || (lockStat.mode & 0o777) !== 0o700 ||
		(euid >= 0 && lockStat.uid !== euid) || ownerStat.dev !== lease.ownerDev || ownerStat.ino !== lease.ownerIno || !ownerStat.isFile() || ownerStat.isSymbolicLink() ||
		(ownerStat.mode & 0o777) !== 0o600 || (euid >= 0 && ownerStat.uid !== euid) ||
		fs.readFileSync(lease.ownerPath, 'utf8') !== lease.ownerText) {
		throw new Error('STATE_WRITER_OWNERSHIP_UNKNOWN')
	}
	try {
		const ledgerStat = fs.lstatSync(lease.filePath)
		if (!ledgerStat.isFile() || ledgerStat.isSymbolicLink() || ledgerStat.nlink !== 1 ||
			ledgerStat.dev !== lease.ledgerDev || ledgerStat.ino !== lease.ledgerIno) {
			throw new Error('STATE_WRITER_LEDGER_IDENTITY_CHANGED')
		}
	} catch (error) {
		if (lease.ledgerDev === null && (error as NodeJS.ErrnoException)?.code === 'ENOENT') return
		throw error
	}
}

/** The canonical state path: the configured file name inside its real parent directory. Performs no validation. */
function canonicalStatePath(): string {
	const configured = process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE?.trim() ||
		path.join(homedir(), '.conet-validator-cl-reward-payout-state.json')
	const absolute = path.resolve(configured)
	const directory = path.dirname(absolute)
	let parent: string
	try {
		parent = fs.realpathSync(directory)
	} catch (error) {
		// The state directory is never created here: a missing one refuses the start before any write.
		if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
			throw startupRefusalError(`[reason=STATE_DIR_MISSING] the state directory must exist before start (it is not created): ${directory}`, { cause: error })
		}
		throw new Error(`[reason=STATE_PATH_UNREADABLE] cannot resolve the state directory ${directory}: ${(error as Error)?.message ?? error}`, { cause: error })
	}
	return path.join(parent, path.basename(absolute))
}

function resolveStateFile(): string {
	if (residentStateWriterLease) return residentStateWriterLease.filePath
	const canonical = canonicalStatePath()
	try {
		const st = fs.lstatSync(canonical)
		if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw new Error('STATE_PATH_NOT_REGULAR_OR_UNIQUE')
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
	}
	return canonical
}

function resolveBeaconRestUrl(): string {
	return (process.env.CONET_VALIDATOR_BEACON_REST_URL?.trim() || 'http://127.0.0.1:4100').replace(/\/$/, '')
}

function resolveTickMs(): number {
	const n = Number(process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_TICK_MS || 60_000)
	return Number.isFinite(n) && n >= 15_000 ? Math.floor(n) : 60_000
}

function resolveChunkBlocks(): number {
	const n = Number(process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_CHUNK_BLOCKS || 32)
	return Number.isFinite(n) && n >= 1 ? Math.min(512, Math.floor(n)) : 32
}

function resolveChunksPerTick(): number {
	const n = Number(process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_CHUNKS_PER_TICK || 1)
	return Number.isFinite(n) && n >= 1 ? Math.min(64, Math.floor(n)) : 1
}

function resolveMaxEntriesPerTx(): number {
	const n = Number(process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_MAX_ENTRIES || 29)
	return Number.isFinite(n) && n >= 1 ? Math.min(256, Math.floor(n)) : 29
}

/** Default gasLimit ceiling (unchanged from .77 baseline). Raised only when CONET_VALIDATOR_CL_REWARD_PAYOUT_GAS_LIMIT is set explicitly. */
const VDR_PAYOUT_GAS_LIMIT_DEFAULT = 800_000
/** Maximum ceiling for an explicit tier; signer policy maxGas must be set to the same value. */
const VDR_PAYOUT_GAS_LIMIT_TIER_MAX = 2_000_000

function resolveGasLimit(): number {
	const raw = process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_GAS_LIMIT?.trim()
	if (!raw) return VDR_PAYOUT_GAS_LIMIT_DEFAULT
	const n = Number(raw)
	return Number.isFinite(n) && n >= 100_000
		? Math.min(VDR_PAYOUT_GAS_LIMIT_TIER_MAX, Math.floor(n))
		: VDR_PAYOUT_GAS_LIMIT_DEFAULT
}

/**
 * Pack-hash allowlist (1712Z): listHash = sha256(utf8(newline-joined lowercase eventKeys)).
 * CONET_VALIDATOR_CL_REWARD_PAYOUT_PACK_HASH + CONET_VALIDATOR_CL_REWARD_PAYOUT_ALLOWLIST_FILE.
 * Out-of-list pending keys are NOT issued and remain in the queue unchanged.
 */
function sha256HexUtf8(text: string): string {
	return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function computeAllowlistPackHash(keys: readonly string[]): string {
	const normalized = keys.map((k) => String(k).trim().toLowerCase()).filter(Boolean)
	return sha256HexUtf8(normalized.join('\n'))
}

function resolveConfiguredPackHash(): string | null {
	const raw = process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_PACK_HASH?.trim().toLowerCase() ?? ''
	if (!raw) return null
	if (!/^[0-9a-f]{64}$/.test(raw)) {
		throw new Error(`invalid CONET_VALIDATOR_CL_REWARD_PAYOUT_PACK_HASH=${raw}`)
	}
	return raw
}

function resolveAllowlistFilePath(): string | null {
	const raw = process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_ALLOWLIST_FILE?.trim() ?? ''
	return raw || null
}

function loadAllowlistKeysFromFileSync(filePath: string): string[] {
	const text = fs.readFileSync(filePath, 'utf8')
	return text
		.split(/\r?\n/)
		.map((line) => line.trim().toLowerCase())
		.filter((line) => line.length > 0 && !line.startsWith('#'))
}

/**
 * estimateGas `from` — required (1712Z fail-closed). Catch must NOT return cap.
 * CONET_VALIDATOR_CL_REWARD_PAYOUT_ESTIMATE_FROM or CONET_VALIDATOR_CL_REWARD_PAYOUT_FROM.
 */
function resolveEstimateGasFrom(): string | null {
	const raw =
		process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_ESTIMATE_FROM?.trim() ||
		process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_FROM?.trim() ||
		''
	if (!raw) return null
	try {
		return ethers.getAddress(raw)
	} catch {
		throw new Error(`invalid estimateGas from address=${raw}`)
	}
}

type SubmitGasResolve =
	| { ok: true; gasLimit: number }
	| { ok: false; reason: 'over_cap'; estimate: bigint; gasLimit: number }
	| { ok: false; reason: 'estimate_failed'; message: string }
	| { ok: false; reason: 'missing_from' }

/**
 * Load allowlist when PACK_HASH is set. File hash must equal env hash or flush aborts.
 * Returns null when allowlist gating is off (no PACK_HASH).
 */
function loadRuntimeAllowlistOrAbort():
	| { gated: false }
	| { gated: true; allowSet: Set<string>; packHash: string }
	| { gated: true; abort: true; reason: string } {
	const packHash = resolveConfiguredPackHash()
	if (!packHash) return { gated: false }
	const filePath = resolveAllowlistFilePath()
	if (!filePath) {
		return { gated: true, abort: true, reason: 'PACK_HASH set but ALLOWLIST_FILE missing' }
	}
	if (!fs.existsSync(filePath)) {
		return { gated: true, abort: true, reason: `ALLOWLIST_FILE not found: ${filePath}` }
	}
	const keys = loadAllowlistKeysFromFileSync(filePath)
	const fileHash = computeAllowlistPackHash(keys)
	if (fileHash !== packHash) {
		return {
			gated: true,
			abort: true,
			reason: `pack hash mismatch file=${fileHash} env=${packHash}`,
		}
	}
	return { gated: true, allowSet: new Set(keys), packHash }
}

/**
 * First-batch cumulative wei budget (settled + in-flight reserve).
 * Applied only when an explicit positive release-specific limit was configured.
 */
function resolveFirstBatchBudgetWei(): bigint | null {
	const raw = process.env.CONET_VDR_FIRST_BATCH_BUDGET_WEI?.trim()
	if (raw === undefined || raw === '') return null
	try {
		const v = BigInt(raw)
		if (v === 0n) return null
		return v > 0n ? v : null
	} catch {
		return null
	}
}

/**
 * Take payable rows that fit remaining first-batch budget; deferred stay in pending.
 * Does not wipe the pool. Empty selected when budget exhausted.
 */
function selectEntriesUnderFirstBatchBudget(
	entries: PayoutEntry[],
	state: DualCursorState,
	budgetWei: bigint
): { selected: PayoutEntry[]; deferred: PayoutEntry[]; remainingWei: string } {
	let remaining = remainingFirstBatchBudgetWei(state, budgetWei)
	const selected: PayoutEntry[] = []
	const deferred: PayoutEntry[] = []
	for (const e of entries) {
		if (e.amount <= remaining) {
			selected.push(e)
			remaining -= e.amount
		} else {
			deferred.push(e)
		}
	}
	return { selected, deferred, remainingWei: remaining.toString() }
}

function resolveGasBase(): number {
	const n = Number(process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_GAS_BASE || 100_000)
	return Number.isFinite(n) && n >= 21_000 ? Math.floor(n) : 100_000
}

function resolveGasPerEntry(): number {
	const n = Number(process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_GAS_PER_ENTRY || 55_000)
	return Number.isFinite(n) && n >= 1_000 ? Math.floor(n) : 55_000
}

function resolveMaxCalldataBytes(): number {
	const n = Number(process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_MAX_CALLDATA_BYTES || 48_000)
	return Number.isFinite(n) && n >= 2_000 ? Math.min(100_000, Math.floor(n)) : 48_000
}

function resolveCalldataBytesPerEntry(): number {
	const n = Number(process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_CALLDATA_PER_ENTRY || 128)
	return Number.isFinite(n) && n >= 64 ? Math.floor(n) : 128
}

function payoutDryRun(): boolean {
	const v = (process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_DRY_RUN || process.env.CONET_VALIDATOR_DRY_RUN || '').trim().toLowerCase()
	return v === '1' || v === 'true' || v === 'yes'
}

function payoutEnabled(): boolean {
	if (process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT === '0') return false
	if (process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT === '1') return true
	return process.env.CONET_VALIDATOR_REDEEM_LISTENER === '1'
}

const DEPLOY_BLOCK_ENV = 'CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK'
const DEPLOY_BLOCK_SHARED_ENV = 'CONET_VALIDATOR_DEPOSIT_REDEEM_DEPLOY_BLOCK'
const FRESH_START_B_ENV = 'CONET_VALIDATOR_CL_REWARD_PAYOUT_FRESH_START_B'
/** The only accepted value of the one-shot fresh-start switch: the last settled block B. */
export const FRESH_START_B_VALUE = 2009199

/**
 * A configuration refusal raised before any write at start. The embedded listener helper reads only the startupRefusal
 * property, never the message text.
 */
function startupRefusalError(message: string, options?: { cause?: unknown }): Error & { startupRefusal: true } {
	return Object.assign(new Error(message, options), { startupRefusal: true as const })
}

/** A plain decimal block number. Signs, decimal points, hex, exponents, spaces and unsafe integers are refused. */
function parseBlockNumberStrict(raw: string, reason: string): number {
	if (!/^\d+$/.test(raw)) throw startupRefusalError(`[reason=${reason}] not a plain decimal block number: ${JSON.stringify(raw)}`)
	const n = Number(raw)
	if (!Number.isSafeInteger(n)) throw startupRefusalError(`[reason=${reason}] block number out of range: ${raw}`)
	return n
}

/**
 * Deploy floor from the environment only. There is no default: a missing or invalid value refuses the start.
 * CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK takes precedence over the shared variable.
 */
export function deployBlockFloorFrom(env: NodeJS.ProcessEnv): number {
	const primary = (env[DEPLOY_BLOCK_ENV] ?? '').trim()
	const shared = (env[DEPLOY_BLOCK_SHARED_ENV] ?? '').trim()
	const raw = primary || shared
	if (!raw) throw startupRefusalError(`[reason=DEPLOY_BLOCK_MISSING] ${DEPLOY_BLOCK_ENV} is required; there is no default floor`)
	return parseBlockNumberStrict(raw, 'DEPLOY_BLOCK_INVALID')
}

function resolveDeployBlockFloor(): number {
	return deployBlockFloorFrom(process.env)
}

function entryToJson(e: PayoutEntry): PendingEntryJson {
	return {
		guardianId: e.guardianId.toString(),
		amount: e.amount.toString(),
		eventKey: e.eventKey.toLowerCase(),
		blockNumber: e.blockNumber,
		withdrawalIndex: e.withdrawalIndex,
		scanLine: e.scanLine,
		enqueuedAtMs: e.enqueuedAtMs,
	}
}

function entryFromJson(raw: PendingEntryJson): PayoutEntry | null {
	try {
		const eventKey = String(raw.eventKey || '').toLowerCase()
		if (!eventKey || eventKey === ethers.ZeroHash) return null
		const guardianId = BigInt(raw.guardianId)
		const amount = BigInt(raw.amount)
		if (guardianId <= 0n || amount <= 0n) return null
		const blockNumber = Number(raw.blockNumber)
		const withdrawalIndex = Number(raw.withdrawalIndex)
		if (!Number.isFinite(blockNumber) || !Number.isFinite(withdrawalIndex)) return null
		const scanLine: ScanLine | undefined =
			raw.scanLine === 'historical' || raw.scanLine === 'realtime' ? raw.scanLine : undefined
		return {
			guardianId,
			amount,
			eventKey,
			blockNumber,
			withdrawalIndex,
			scanLine,
			enqueuedAtMs: Number.isFinite(Number(raw.enqueuedAtMs)) ? Number(raw.enqueuedAtMs) : undefined,
		}
	} catch {
		return null
	}
}

/**
 * Pure, fail-closed schema check run before any migration. Throws `[reason=CODE] ...` on the first problem.
 * cursorMin = deploy floor − 1 (never below −1); cursors below it are refused, not clamped.
 * Legacy single-cursor shape is accepted only when it has no version and only recognised fields.
 */
export function assertLoadableState(raw: unknown, cursorMin = -1): void {
	if (!isPlainRecord(raw)) stateRefuse('STATE_ROOT_NOT_OBJECT', 'state root is not a JSON object')
	if (raw.version !== 3) {
		stateRefuse('STATE_VERSION_UNSUPPORTED', `version=${String(raw.version)}: this build reads CL ledger v3 only; migrate a v2 ledger offline with scripts/cl-ledger-migrate-v3.ts`)
	}
	if (isPlainRecord(raw.metrics) && raw.metrics.unresolved !== undefined && !(Array.isArray(raw.metrics.unresolved) && raw.metrics.unresolved.length === 0)) {
		stateRefuse('STATE_UNRESOLVED_IN_LEDGER', 'metrics.unresolved is retired; parked rows live in the unresolved sidecar beside the ledger')
	}
	try {
		fromDiskV3(raw, cursorMin + 1)
	} catch (e: unknown) {
		stateRefuse('STATE_SCHEMA_INVALID', (e as Error)?.message ?? String(e))
	}
}

/** A fresh v3 ledger: every block at or below floor − 1 is settled by definition, so the catch-up starts at the deploy floor. */
export function freshStateV3(deployFloor: number, nowIso: string): DualCursorState {
	return fromDiskV3({
		version: 3,
		catchupPaidThrough: { block: deployFloor - 1 },
		followPaidRanges: [],
		settleIntents: [],
		exceptions: [],
		metrics: {},
		updatedAt: nowIso,
	}, deployFloor)
}

/** Where the state of the current start came from. Written to the start receipt and to the start log. */
let stateLoadSource: 'file'
	// @qa-begin
	| 'allow_fresh_state'
	// @qa-end
	| 'fresh_start_b' | null = null

/** Source of the state loaded at start, or null before any load. */
export function currentStateLoadSource(): 'file'
	// @qa-begin
	| 'allow_fresh_state'
	// @qa-end
	| 'fresh_start_b' | null {
	return stateLoadSource
}

/**
 * The one-shot fresh-start switch. Null when the switch is not set. Refuses on any inconsistency with the rest of the
 * configuration. The state files themselves are checked by loadState.
 */
export function freshStartPlanFrom(env: NodeJS.ProcessEnv): { b: number; deployFloor: number; source: 'fresh_start_b' } | null {
	const raw = env[FRESH_START_B_ENV]
	if (raw === undefined) return null
	// @qa-begin
	if (env.CONET_VALIDATOR_CL_REWARD_PAYOUT_ALLOW_FRESH_STATE === '1') {
		throw startupRefusalError(`[reason=FRESH_START_WITH_ALLOW_FRESH_STATE] ${FRESH_START_B_ENV} and ALLOW_FRESH_STATE=1 cannot be set together`)
	}
	// @qa-end
	if (raw !== String(FRESH_START_B_VALUE)) {
		throw startupRefusalError(`[reason=FRESH_START_B_INVALID] ${FRESH_START_B_ENV} accepts only ${FRESH_START_B_VALUE}: ${JSON.stringify(raw)}`)
	}
	const deployFloor = FRESH_START_B_VALUE + 1
	const primary = (env[DEPLOY_BLOCK_ENV] ?? '').trim()
	if (!primary) {
		throw startupRefusalError(`[reason=FRESH_START_DEPLOY_BLOCK_REQUIRED] ${DEPLOY_BLOCK_ENV} must be set explicitly to ${deployFloor}`)
	}
	const shared = (env[DEPLOY_BLOCK_SHARED_ENV] ?? '').trim()
	const primaryValue = parseBlockNumberStrict(primary, 'DEPLOY_BLOCK_INVALID')
	const sharedMismatch = shared !== '' && parseBlockNumberStrict(shared, 'DEPLOY_BLOCK_INVALID') !== deployFloor
	if (primaryValue !== deployFloor || sharedMismatch) {
		throw startupRefusalError(`[reason=FRESH_START_DEPLOY_BLOCK_MISMATCH] the deploy floor must equal ${deployFloor} (B + 1) when the fresh-start switch is used`)
	}
	return { b: FRESH_START_B_VALUE, deployFloor, source: 'fresh_start_b' }
}

/** True only when nothing exists at the path. Only ENOENT means absent; any other error refuses the start. */
function pathAbsentOrRefuse(target: string): boolean {
	try {
		fs.lstatSync(target)
		return false
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return true
		throw new Error(`[reason=STATE_PATH_UNREADABLE] ${(error as Error)?.message ?? error} path=${target}`)
	}
}

/**
 * Names that make the state directory non-empty for a fresh start: anything named after the state file followed by a dot,
 * plus the known sidecars. A directory that cannot be listed refuses the start.
 */
function stateSidecarsPresent(file: string): string[] {
	const dir = path.dirname(file)
	const base = path.basename(file)
	let names: string[]
	try {
		names = fs.readdirSync(dir)
	} catch (error) {
		throw new Error(`[reason=STATE_PATH_UNREADABLE] cannot list ${dir}: ${(error as Error)?.message ?? error}`)
	}
	const present = new Set(names.filter((name) => name.startsWith(`${base}.`)))
	for (const known of [stopAuditFile(file), unresolvedSidecarPath(file)]) {
		if (!pathAbsentOrRefuse(known)) present.add(path.basename(known))
	}
	return [...present].sort()
}

/** Fail-closed state load. Never resets: an absent file becomes a fresh state only through the one-shot switch or the ALLOW flag. */
export function loadState(): DualCursorState {
	assertStateWriterLeaseCurrent()
	const floor = resolveDeployBlockFloor()
	const plan = freshStartPlanFrom(process.env)
	// Existence is decided on the state path itself, before the path is validated: an entry that exists (a symlink,
	// dangling or not, included) counts as present. Only ENOENT means absent; any other lstat error refuses the start.
	const file = residentStateWriterLease ? residentStateWriterLease.filePath : canonicalStatePath()
	if (pathAbsentOrRefuse(file)) {
		if (plan) {
			const present = stateSidecarsPresent(file)
			if (present.length) {
				throw startupRefusalError(`[reason=FRESH_START_SIDECAR_EXISTS] a fresh start needs no state sidecars; present: ${present.join(', ')} beside ${file}`)
			}
			logger(Colors.yellow(`[validatorClRewardPayout] fresh start B=${plan.b} source=${plan.source} deployFloor=${plan.deployFloor} file=${file}`))
			const fresh = freshStateV3(plan.deployFloor, new Date().toISOString())
			durableDiskView = null
			assertStateWriterLeaseCurrent()
			stateLoadSource = plan.source
			return fresh
		}
		// @qa-begin
		if (process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_ALLOW_FRESH_STATE === '1') {
			logger(Colors.yellow(`[validatorClRewardPayout] fresh state allowed (ALLOW_FRESH_STATE=1) file=${file}`))
			const fresh = freshStateV3(floor, new Date().toISOString())
			durableDiskView = null
			assertStateWriterLeaseCurrent()
			stateLoadSource = 'allow_fresh_state'
			return fresh
		}
		// @qa-end
		throw new Error(`[reason=STATE_MISSING] state file missing: ${file}`)
	}
	if (plan) {
		throw startupRefusalError(`[reason=FRESH_START_STATE_EXISTS] the fresh-start switch is set but the state file exists; remove the one-shot switch before any restart: ${file}`)
	}
	// Validates the entry (regular, unique, not a symlink) before it is read; refuses here as before.
	resolveStateFile()
	let text: string
	try {
		text = fs.readFileSync(file, 'utf8')
	} catch (e: unknown) {
		throw new Error(`[reason=STATE_READ_FAILED] ${(e as Error)?.message ?? e} file=${file}`)
	}
	let raw: unknown
	try {
		raw = JSON.parse(text)
	} catch (e: unknown) {
		throw new Error(`[reason=STATE_PARSE_FAILED] ${(e as Error)?.message ?? e} file=${file}`)
	}
	try {
		assertLoadableState(raw, Math.max(-1, floor - 1))
	} catch (e: unknown) {
		throw new Error(`${(e as Error)?.message ?? e} file=${file}`)
	}
	const loaded = fromDiskV3(raw as Record<string, unknown>, floor)
	// The loaded persisted view is the baseline: the first commit writes only if it changes something.
	durableDiskView = { file, view: diskViewV3(loaded) }
	noteLedgerBytes(Buffer.byteLength(text))
	assertStateWriterLeaseCurrent()
	stateLoadSource = 'file'
	return loaded
}

/** Latest committed state. Synchronous: never hold the returned object across an await. */
function latestStateSync(): DualCursorState {
	assertStateWriterLeaseCurrent()
	const file = resolveStateFile()
	if (!stateCache || stateCache.file !== file) {
		stateCache = { file, state: loadState() }
		reporterCacheVersion += 1
		reporterCacheHasDurableWriteProof = false
		// @qa-begin
		invalidatePreaggregatedProjection('cache-load')
		// @qa-end
	}
	return stateCache.state
}

/** Synchronous read of the latest committed state, for decisions with no await before their use. */
export function peekLatestState(): DualCursorState {
	return latestStateSync()
}

/** Run one job after every earlier job has settled; a rejected job does not block the queue. */
function enqueueStateJob<T>(job: () => T): Promise<T> {
	const run = stateQueue.then(job)
	stateQueue = run.catch(() => undefined)
	return run
}

/**
 * Serial state merge: the only writer of the ledger file.
 * `fn` is synchronous (no await, no RPC): it receives the latest committed state and returns the next one.
 * Returning the same object means "no change" and skips the write. Callers do RPC / sign / broadcast
 * outside and merge the result here, so no state is held across an await.
 */
export function mutateState(fn: (latest: DualCursorState) => DualCursorState): Promise<DualCursorState> {
	return commitStateMutation(fn, false)
}

/**
 * How many ledger writes of this process have moved a line cursor back. Every reorganisation rollback does: the ledger keeps
 * the realtime cursor at or above the boundary, and a rollback cuts below the block it found replaced. A scan notes the
 * number when it plans its range. Kept in memory: scans and rollbacks run in the one process that holds the ledger.
 */
let cursorRollbacks = 0

/** Why a scan may not write what it read: a cursor went back while it read, or, without that, its line is elsewhere. */
export type ScanDiscardReason = 'rollback' | 'cursor_mismatch'
/** One scan as planned. `refused` is set by the commit that may not write. */
type ScanTicket = { rollbacks: number; refused?: ScanDiscardReason }

/**
 * Null when the scan may write, asked inside that very write: no cursor has gone back since the range was planned, and the
 * cursor of its line is still the expected one. The cursor alone is not enough: a rollback of the other line may leave it
 * where it was, and after a rollback it can be brought back to the same height over blocks read before the chain changed.
 */
function scanRefusal(state: DualCursorState, line: ScanLine, cursor: number, ticket: ScanTicket): ScanDiscardReason | null {
	if (cursorRollbacks !== ticket.rollbacks) return 'rollback'
	return (line === 'historical' ? state.historicalCursor : state.realtimeCursor) === cursor ? null : 'cursor_mismatch'
}

/** This many discarded steps in a row on one line turn the alert red. */
const SCAN_DISCARD_RED_AFTER = 3
type LineDiscards = { inARow: number; rollback: number; cursorMismatch: number }
const noDiscards = (): Record<ScanLine, LineDiscards> => ({ historical: { inARow: 0, rollback: 0, cursorMismatch: 0 }, realtime: { inARow: 0, rollback: 0, cursorMismatch: 0 } })
/** Since this process started; read through the ops entry's status. Not part of the ledger. */
let scanDiscards = noDiscards()

function noteScanDiscarded(line: ScanLine, from: number, to: number, reason: ScanDiscardReason): void {
	const count = scanDiscards[line]
	count.inARow++
	if (reason === 'rollback') count.rollback++
	else count.cursorMismatch++
	const why = reason === 'rollback'
		? 'reason=rollback: the ledger was rolled back while the range was read'
		: 'reason=cursor_mismatch: ABNORMAL, no rollback, yet the cursor of this line is not where the range was planned (a late step of this line, or a defect)'
	const text = `[validatorClRewardPayout] ALERT ${line} scan ${from}..${to} discarded, nothing of it is written, the range is read again; ${why}; ` +
		`discarded_in_a_row=${count.inARow} after_rollback=${count.rollback} cursor_mismatch=${count.cursorMismatch}`
	logger(count.inARow >= SCAN_DISCARD_RED_AFTER ? Colors.red(text) : Colors.yellow(text))
}

/** A step that wrote what it read, with nothing discarded, ends the run of discards of its line. */
function noteScanWritten(line: ScanLine): void {
	scanDiscards[line].inARow = 0
}

function scanDiscardStatus(): { alert: boolean; redAfter: number; historical: LineDiscards; realtime: LineDiscards } {
	const { historical, realtime } = scanDiscards
	return { alert: historical.inARow >= SCAN_DISCARD_RED_AFTER || realtime.inARow >= SCAN_DISCARD_RED_AFTER, redAfter: SCAN_DISCARD_RED_AFTER, historical: { ...historical }, realtime: { ...realtime } }
}

/** allowStopRelease is passed only by the ops entry's release command. */
/** The persisted view (framework §5) last written or loaded for a ledger file. A commit whose view is unchanged does not write. */
let durableDiskView: { file: string; view: string } | null = null

/** Write the v3 disk image only when the persisted view changes. Returns whether a write happened. Throws on write failure. */
function writeLedgerIfChanged(file: string, state: DualCursorState): boolean {
	const view = diskViewV3(state)
	if (durableDiskView !== null && durableDiskView.file === file && durableDiskView.view === view) return false
	durableDiskView = null
	const disk = toDiskV3(state)
	atomicWriteState(file, disk)
	durableDiskView = { file, view }
	noteLedgerBytes(Buffer.byteLength(JSON.stringify(disk)))
	return true
}

/** Size of the persisted ledger as last read or written (framework 6). Above 4 MB it warns; above 64 MB new scans are refused. */
let ledgerDiskBytes = 0
function noteLedgerBytes(bytes: number): void {
	ledgerDiskBytes = bytes
	const status = ledgerSizeStatus(bytes)
	if (status === 'warn') logger(Colors.yellow(`[validatorClRewardPayout] ledger is ${bytes} bytes, above ${CL_LEDGER_WARN_BYTES}: compact it before it reaches ${CL_LEDGER_REFUSE_SCAN_BYTES}`))
}

function commitStateMutation(fn: (latest: DualCursorState) => DualCursorState, allowStopRelease: boolean): Promise<DualCursorState> {
	return enqueueStateJob(() => {
		const resident = residentStateWriterLease
		if (resident && !residentWriterAcceptingMutations) throw new Error('STATE_WRITER_DRAINING')
		const transient = resident === null
		const lease = resident ?? acquireStateWriterLease(resolveStateFile())
		if (transient) activeStateWriterLease = lease
		let preserveLease = false
		let primaryError: unknown
		let projectionFailure = false
		let projectionTransitionStarted = false
		let activeProjection: ClaimStopProjectionPaths | null = null
		try {
			if (stateWriteUncertain) throw stateWriteUncertain
			assertStateWriterLeaseCurrent()
			const configuredProjection = resolveClaimStopProjection(lease.filePath, residentClaimStopProjection !== null)
			const projection = residentClaimStopProjection ?? configuredProjection
			activeProjection = projection
			if (residentClaimStopProjection && configuredProjection?.filePath !== residentClaimStopProjection.filePath) {
				projectionFailure = true
				throw new Error('CLAIM_STOP_PROJECTION_PATH_CHANGED')
			}
			if (projection) {
				try {
					assertStopProjectionParent(projection)
					if (claimStopFenceOwned) {
						if (!projectionFencePresent(projection)) throw new Error('CLAIM_STOP_FENCE_OWNERSHIP_LOST')
					} else assertNoProjectionFence(projection)
				} catch (error) {
				projectionFailure = true
				throw error
				}
			}
			// One-off harness writers reload under the cross-process lock; the resident owns the ledger for its full life.
			if (transient) {
				stateCache = null
				// @qa-begin
				invalidatePreaggregatedProjection('cross-process-lock-refresh')
				// @qa-end
			}
			// Any mutator entry may alter the current object; revoke preaggregation before calling it.
			reporterCacheHasDurableWriteProof = false
			reporterCacheVersion += 1
			// @qa-begin
			invalidatePreaggregatedProjection('mutation-start')
			// @qa-end
			const base = latestStateSync()
			let next = fn(base)
			if (projection && reporterStopping && next.signerControl?.stop !== true) {
				next = { ...next, signerControl: { ...(next.signerControl ?? {}), stop: true } }
			}
			// Framework §3: every mutation folds the watermarks before it is written (a no-op before this run's boundary is set).
			// r2.6: unpaid pool / project-wallet lane blocks also keep watermark B from advancing.
			if (next.version === 3) next = foldStateV3(next, unpaidLaneBlocks())
			if (next === base) return base
			assertHoldsNotShrunk(base, next)
			// Every ledger write passes here. Counted before the write: a failed write only costs one more reading of a range.
			if (next.historicalCursor < base.historicalCursor || next.realtimeCursor < base.realtimeCursor) {
				cursorRollbacks++
			}
			// In the resident only the ops entry opens the business STOP; no other writer can, directly or by
			// first editing the cached object.
			const opensStop = next.signerControl?.stop === false
			if (projection && residentClaimStopProjection && opensStop && !residentStopReleased && !allowStopRelease) {
				throw new Error('CLAIM_STOP_RELEASE_ONLY_VIA_OPS_ENTRY')
			}
			if (!opensStop) residentStopReleased = false
			// Every durable ledger mutation closes the signer projection first. A
			// projection that remains OPEN while an ordinary cursor/queue write is
			// in progress could otherwise authorize a background send across a
			// failed or interrupted commit.
			const projectionWrite = projection !== null
			if (projectionWrite) {
				projectionTransitionStarted = true
				try {
					installProjectionFence(projection!)
					writeStopProjection(projection!, true)
				} catch (error) {
					projectionFailure = true
					throw error
				}
			}
			const file = lease.filePath
			const committed: DualCursorState = {
				...next,
				lastProcessedBlock: next.historicalCursor,
				updatedAt: new Date().toISOString(),
			}
			try {
				// Only a changed persisted view writes. A signer receipt's terminal row and the recomputed watermark share this one atomic write.
				writeLedgerIfChanged(file, committed)
				lease.updateLedgerIdentity()
			} catch (error) {
				reporterCacheHasDurableWriteProof = false
				// @qa-begin
				invalidatePreaggregatedProjection('write-uncertain')
				// @qa-end
				stateWriteUncertain = error instanceof StateWriteUncertainError
					? error
					: new StateWriteUncertainError('state write failed; future writes are blocked', false, { cause: error })
				preserveLease = true
				if (transient) residentStateWriterLease = lease
				throw stateWriteUncertain
			}
			if (projectionWrite) {
				try {
					assertStateWriterLeaseCurrent()
					if (allowStopRelease && committed.signerControl?.stop === false) residentStopReleased = true
					writeStopProjection(projection!, committed.signerControl?.stop !== false)
					clearProjectionFence(projection!)
					projectionTransitionStarted = false
				} catch (error) {
					projectionFailure = true
					throw error
				}
			}
			stateCache = { file, state: committed }
			reporterCacheVersion += 1
			reporterCacheHasDurableWriteProof = true
			// @qa-begin
			invalidatePreaggregatedProjection('commit')
			// @qa-end
			return committed
		} catch (error) {
			primaryError = error
			if (allowStopRelease) residentStopReleased = false
			if (projectionFailure || projectionTransitionStarted) {
				stateWriteUncertain = stateWriteUncertain ?? new StateWriteUncertainError('Claim STOP projection or ledger ordering is uncertain; writer lease retained', false, { cause: error })
				preserveLease = true
				if (transient) residentStateWriterLease = lease
				// If neither a durable STOP projection nor a visible fence can be
				// established, keeping this process alive would leave an old OPEN
				// projection as the signer's only authorization signal. Exit without
				// running graceful cleanup; the writer lease is intentionally left.
				let blocked = false
				if (activeProjection) {
					try { blocked = projectionFencePresent(activeProjection) || readStopProjection(activeProjection, false) } catch { blocked = false }
				}
				if (!blocked) process.exit(2)
			}
			throw error
		} finally {
			if (transient && !preserveLease) {
				try {
					lease.release()
				} catch (releaseError) {
					stateWriteUncertain = new StateWriteUncertainError('writer lock release uncertain; future writes are blocked', true, { cause: releaseError })
					residentStateWriterLease = lease
					if (primaryError === undefined) throw stateWriteUncertain
				} finally {
					activeStateWriterLease = null
				}
			}
		}
	})
}

/**
 * The only payment admission: the business STOP is open (in a resident, opened through the ops entry in this
 * process). Whether a payment may be signed once or at all is the signer's one-use ticket and per-block cap.
 */
function paymentLaneOpen(state: DualCursorState): boolean {
	return signerTransportAvailable() && state.signerControl?.stop === false &&
		(residentClaimStopProjection === null || residentStopReleased)
}

/** Bookkeeping for a payment is written only while the lane is open and the durable intent still matches. */
function ownsPayment(state: DualCursorState, expected: SettleIntent): boolean {
	if (!paymentLaneOpen(state)) return false
	const live = state.settleIntents.find((item) => item.idempotencyKey === expected.idempotencyKey)
	return Boolean(live && live.status !== 'review_hold' && live.intentId === expected.intentId && live.requestFingerprint === expected.requestFingerprint)
}

async function mutatePaymentState(
	fn: (latest: DualCursorState) => DualCursorState,
	intent: SettleIntent,
	requirePreparedDispatch = false
): Promise<{ state: DualCursorState; allowed: boolean }> {
	let allowed = false
	const state = await mutateState((latest) => {
		if (!ownsPayment(latest, intent)) return latest
		if (requirePreparedDispatch && !stillPreparedForDispatch(latest, intent)) return latest
		allowed = true
		return fn(latest)
	})
	return { state, allowed }
}

/** Re-read the ledger file inside the queue (tick start). Fail-closed: loadState throws on any problem. */
function refreshStateFromDisk(): Promise<DualCursorState> {
	return enqueueStateJob(() => {
		const resident = residentStateWriterLease
		const transient = resident === null
		const lease = resident ?? acquireStateWriterLease(resolveStateFile())
		if (transient) activeStateWriterLease = lease
		let result: DualCursorState | undefined
		let primaryError: unknown
		try {
			assertStateWriterLeaseCurrent()
			stateCache = null
			// @qa-begin
			invalidatePreaggregatedProjection('refresh')
			// @qa-end
			result = latestStateSync()
		} catch (error) {
			primaryError = error
		}
		if (transient) {
			try {
				lease.release()
			} catch (error) {
				stateWriteUncertain = new StateWriteUncertainError('writer lock release uncertain after refresh', false, { cause: error })
				residentStateWriterLease = lease
				primaryError ??= stateWriteUncertain
			} finally {
				activeStateWriterLease = null
			}
		}
		if (primaryError !== undefined) throw primaryError
		if (!result) throw new Error('STATE_REFRESH_RESULT_UNKNOWN')
		return result
	})
}

// @qa-begin
/**
 * Bounded, read-only projection for isolated engineering proof only. This is not a
 * service endpoint and deliberately refuses cache misses: its queue callback must
 * never call loadState()/latestStateSync(), perform disk I/O, or touch RPC/signer.
 */
const QUEUE_PROJECTION_MAX_PENDING = 4096
const QUEUE_PROJECTION_MAX_INTENTS = 4096
const QUEUE_PROJECTION_MAX_OWNER_KEYS = 4096
let engProjectionExpiredLateCallbacks = 0

type QueueProjectionLane = {
	pending: number
	openOwned: number
	structurallyAvailable: number
	selectedWithinQuota: number
	outsideQuota: number
	quotaSlots: number
	postPlanUnselectableCount: null
	postPlanUnselectableStatus: 'unknown'
}

export type ClaimQueueProjection =
	| {
			status: 'ok'
			source: 'reporter_state_queue_cache' | 'reporter_preaggregated_synthetic_snapshot'
			generation: number
			committedAt: string
			boundaryBlockNumber: number | null
			boundaryHashPresent: boolean
			historicalCursor: number
			realtimeCursor: number
			pendingCount: number
			openIntentCount: number
			realtime: QueueProjectionLane
			historical: QueueProjectionLane
			legacyPaymentFinality: 'unknown_hold'
		}
	| { status: 'unknown'; reason: string }

type SyntheticProjectionProof = {
	file: string
	stateRef: DualCursorState
	cacheVersion: number
	processGeneration: number
	epoch: number
	quotaVersion: string
	identity: string
	sha256: string
	token: string
}

type PreaggregateCapture = {
	proof: SyntheticProjectionProof
	stateRef: DualCursorState
}

type PreaggregateResponse =
	| { status: 'ok'; versionToken: string; projection: ClaimQueueProjection; payability: 'unknown'; legacyPaymentFinality: 'unknown_hold' }
	| { status: 'sealed'; versionToken: string }
	| { status: 'unknown'; reason: string }
type PreaggregateResult = PreaggregateResponse | { status: 'capture'; value: PreaggregateCapture }

const PREAGGREGATE_SYNTHETIC_MAX_BYTES = 1_048_576
const PREAGGREGATE_SYNTHETIC_MAX_MS = 250
let preaggregateSyntheticMode = false
let preaggregateEpoch = 0
let preaggregateProof: SyntheticProjectionProof | null = null
let preaggregateSummary: { token: string; value: ClaimQueueProjection } | null = null
let preaggregateFlight: { token: string; promise: Promise<PreaggregateResponse> } | null = null
let preaggregateBuildGateForTest: (() => Promise<void>) | null = null

function invalidatePreaggregatedProjection(_reason: string): void {
	preaggregateEpoch += 1
	preaggregateProof = null
	preaggregateSummary = null
}

function syntheticProjectionPath(file: string): boolean {
	const root = path.resolve(tmpdir())
	const full = path.resolve(file)
	const relative = path.relative(root, full)
	return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative) &&
		path.basename(full) === 'synthetic-state.json' &&
		path.basename(path.dirname(full)).startsWith('claim-reporter-preaggregate-')
}

function statIdentity(stat: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint; uid: bigint; nlink: bigint; mode: bigint }): string {
	return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.uid, stat.nlink, stat.mode].map(String).join(':')
}

function currentProjectionQuotaVersion(): string {
	return `${resolveMaxEntriesPerTx()}|${resolveRealtimeFlushQuota()}|${resolveHistoricalFlushFloor()}`
}

function withinSyntheticProjectionBudget(state: DualCursorState): boolean {
	// CL v3 is not projected; false makes the caller report unknown.
	if (state.version === 3) return false
	if (state.pending.length > QUEUE_PROJECTION_MAX_PENDING || state.settleIntents.length > QUEUE_PROJECTION_MAX_INTENTS) return false
	let estimatedBytes = 1024
	let nodes = 0
	const stack: unknown[] = [state]
	while (stack.length > 0) {
		if (++nodes > 20_000) return false
		const value = stack.pop()
		if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') {
			estimatedBytes += 16
		} else if (typeof value === 'string') {
			estimatedBytes += value.length * 6 + 8
		} else if (Array.isArray(value)) {
			if (value.length > QUEUE_PROJECTION_MAX_PENDING + QUEUE_PROJECTION_MAX_INTENTS + QUEUE_PROJECTION_MAX_OWNER_KEYS) return false
			for (const item of value) stack.push(item)
		} else if (typeof value === 'object') {
			for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
				estimatedBytes += key.length * 6 + 8
				stack.push(item)
			}
		} else return false
		if (estimatedBytes > PREAGGREGATE_SYNTHETIC_MAX_BYTES) return false
	}
	return true
}

function deepFreezeSyntheticJson(value: unknown, seen = new WeakSet<object>()): boolean {
	if (value === null || typeof value !== 'object') return true
	if (seen.has(value)) return false
	seen.add(value)
	const proto = Object.getPrototypeOf(value)
	if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) return false
	for (const child of Object.values(value as Record<string, unknown>)) {
		if (!deepFreezeSyntheticJson(child, seen)) return false
	}
	Object.freeze(value)
	return true
}

function readSyntheticSnapshot(file: string): { status: 'ok'; bytes: Buffer; identity: string; sha256: string } | { status: 'unknown'; reason: string } {
	if (!syntheticProjectionPath(file)) return { status: 'unknown', reason: 'synthetic_path_rejected' }
	const noFollow = fs.constants.O_NOFOLLOW
	if (typeof noFollow !== 'number') return { status: 'unknown', reason: 'nofollow_unavailable' }
	let fd: number | undefined
	try {
		const canonicalParent = fs.realpathSync(path.dirname(file))
		if (canonicalParent !== path.resolve(path.dirname(file))) return { status: 'unknown', reason: 'synthetic_parent_rebound' }
		const parentStat = fs.statSync(canonicalParent, { bigint: true })
		const uid = typeof process.getuid === 'function' ? BigInt(process.getuid()) : -1n
		if (uid < 0n || parentStat.uid !== uid || (parentStat.mode & 0o077n) !== 0n) return { status: 'unknown', reason: 'synthetic_parent_owner_or_mode' }
		const pathBefore = fs.lstatSync(file, { bigint: true })
		if (!pathBefore.isFile() || pathBefore.isSymbolicLink() || pathBefore.nlink !== 1n || pathBefore.uid !== uid ||
			(pathBefore.mode & 0o022n) !== 0n || pathBefore.size < 1n || pathBefore.size > BigInt(PREAGGREGATE_SYNTHETIC_MAX_BYTES)) {
			return { status: 'unknown', reason: 'snapshot_metadata_unknown' }
		}
		fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow)
		const fdBefore = fs.fstatSync(fd, { bigint: true })
		if (!fdBefore.isFile() || fdBefore.nlink !== 1n || fdBefore.uid !== uid || (fdBefore.mode & 0o022n) !== 0n ||
			statIdentity(fdBefore) !== statIdentity(pathBefore)) return { status: 'unknown', reason: 'snapshot_identity_mismatch' }
		const capacity = Number(fdBefore.size) + 1
		const buffer = Buffer.alloc(capacity)
		let length = 0
		while (length < capacity) {
			const read = fs.readSync(fd, buffer, length, capacity - length, null)
			if (read === 0) break
			length += read
		}
		if (length !== Number(fdBefore.size) || length > PREAGGREGATE_SYNTHETIC_MAX_BYTES) return { status: 'unknown', reason: 'snapshot_size_changed' }
		const fdAfter = fs.fstatSync(fd, { bigint: true })
		const pathAfter = fs.lstatSync(file, { bigint: true })
		if (statIdentity(fdBefore) !== statIdentity(fdAfter) || statIdentity(fdBefore) !== statIdentity(pathAfter) || pathAfter.isSymbolicLink()) {
			return { status: 'unknown', reason: 'snapshot_changed_or_rebound' }
		}
		const bytes = buffer.subarray(0, length)
		const result = { status: 'ok' as const, bytes, identity: statIdentity(fdAfter), sha256: createHash('sha256').update(bytes).digest('hex') }
		fs.closeSync(fd)
		fd = undefined
		return result
	} catch {
		return { status: 'unknown', reason: 'snapshot_read_failed' }
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd) } catch { /* a close failure is handled below by the next read gate */ }
		}
	}
}

function preaggregateUnknown(reason: string): PreaggregateResponse {
	return { status: 'unknown', reason }
}

function preaggregateOk(versionToken: string, projection: ClaimQueueProjection): PreaggregateResponse {
	return {
		status: 'ok',
		versionToken,
		projection,
		payability: 'unknown',
		legacyPaymentFinality: 'unknown_hold',
	}
}

/**
 * Test-only synthetic commit seal. The default mode remains off. It accepts no path
 * argument and only seals a just-committed file in the fixed task-temp namespace.
 */
export async function __engHarnessEnableSyntheticPreaggregationForTest(): Promise<PreaggregateResponse> {
	refuseInResident('__engHarnessEnableSyntheticPreaggregationForTest')
	const captured = await enqueueStateJob(() => {
		if (stateWriteUncertain) return preaggregateUnknown('state_write_uncertain')
		if (!reporterCacheHasDurableWriteProof) return preaggregateUnknown('durable_write_proof_missing')
		const cache = stateCache
		if (!cache) return preaggregateUnknown('cache_cold')
		if (cache.file !== resolveStateFile() || !syntheticProjectionPath(cache.file)) return preaggregateUnknown('synthetic_path_rejected')
		return {
			status: 'capture' as const,
			file: cache.file,
			stateRef: cache.state,
			cacheVersion: reporterCacheVersion,
			processGeneration: bootGen,
			epoch: preaggregateEpoch,
		}
	})
	if (captured.status !== 'capture') return captured
	if (!withinSyntheticProjectionBudget(captured.stateRef)) return preaggregateUnknown('resource_bound_exceeded')
	const fileSnapshot = readSyntheticSnapshot(captured.file)
	if (fileSnapshot.status !== 'ok') return fileSnapshot
	const quotaVersion = currentProjectionQuotaVersion()
	let expectedBytes: Buffer
	try {
		expectedBytes = Buffer.from(`${JSON.stringify(captured.stateRef, null, 2)}\n`, 'utf8')
	} catch {
		return preaggregateUnknown('snapshot_serialize_failed')
	}
	if (expectedBytes.length > PREAGGREGATE_SYNTHETIC_MAX_BYTES || !expectedBytes.equals(fileSnapshot.bytes)) {
		return preaggregateUnknown('snapshot_not_same_commit')
	}
	const token = createHash('sha256')
		.update(`${fileSnapshot.identity}|${fileSnapshot.sha256}|${captured.cacheVersion}|${captured.processGeneration}|${captured.epoch + 1}|${quotaVersion}`)
		.digest('hex')
	return enqueueStateJob(() => {
		if (stateWriteUncertain) return preaggregateUnknown('state_write_uncertain')
		if (currentProjectionQuotaVersion() !== quotaVersion) return preaggregateUnknown('quota_changed')
		if (preaggregateFlight) return preaggregateUnknown('rebuild_busy')
		const current = stateCache
		if (preaggregateEpoch !== captured.epoch || bootGen !== captured.processGeneration || reporterCacheVersion !== captured.cacheVersion ||
			!current || current.state !== captured.stateRef || current.file !== captured.file || current.file !== resolveStateFile()) {
			return preaggregateUnknown('commit_changed_during_seal')
		}
		preaggregateEpoch += 1
		preaggregateSyntheticMode = true
		const proof: SyntheticProjectionProof = {
			file: captured.file,
			stateRef: captured.stateRef,
			cacheVersion: captured.cacheVersion,
			processGeneration: captured.processGeneration,
			epoch: preaggregateEpoch,
			quotaVersion,
			identity: fileSnapshot.identity,
			sha256: fileSnapshot.sha256,
			token,
		}
		preaggregateProof = proof
		preaggregateSummary = null
		return { status: 'sealed', versionToken: token }
	})
}

/** Test-only global gate for proving default-off and revocation behavior. */
export function __engHarnessDisablePreaggregationForTest(): void {
	refuseInResident('__engHarnessDisablePreaggregationForTest')
	preaggregateSyntheticMode = false
	invalidatePreaggregatedProjection('disabled')
}

/** Test-only barrier runs outside the writer queue before bounded snapshot work. */
export function __engHarnessSetPreaggregateBuildGateForTest(gate: (() => Promise<void>) | null): void {
	refuseInResident('__engHarnessSetPreaggregateBuildGateForTest')
	preaggregateBuildGateForTest = gate
}

async function buildAndPublishPreaggregate(
	capture: PreaggregateCapture,
	deadline: number,
	isExpired: () => boolean,
): Promise<PreaggregateResponse> {
	const proof = capture.proof
	const gate = preaggregateBuildGateForTest
	preaggregateBuildGateForTest = null
	const fileSnapshot = readSyntheticSnapshot(proof.file)
	if (fileSnapshot.status !== 'ok') return fileSnapshot
	if (fileSnapshot.identity !== proof.identity || fileSnapshot.sha256 !== proof.sha256) return preaggregateUnknown('snapshot_changed_or_rebound')
	let parsed: DualCursorState
	try {
		parsed = JSON.parse(fileSnapshot.bytes.toString('utf8')) as DualCursorState
	} catch {
		return preaggregateUnknown('snapshot_parse_failed')
	}
	if (!withinSyntheticProjectionBudget(parsed)) return preaggregateUnknown('resource_bound_exceeded')
	if (!deepFreezeSyntheticJson(parsed)) return preaggregateUnknown('snapshot_not_freezable')
	if (parsed.boundaryH === null && parsed.pending.some((row) => row.scanLine === undefined)) {
		return preaggregateUnknown('boundary_inference_unknown')
	}
	if (currentProjectionQuotaVersion() !== proof.quotaVersion) return preaggregateUnknown('quota_changed')
	const computed = projectCommittedQueueState({ file: proof.file, state: parsed })
	if (computed.status !== 'ok') return computed
	if (isExpired() || performance.now() >= deadline) return preaggregateUnknown('queue_timeout')
	if (gate) await gate()
	if (isExpired() || performance.now() >= deadline) return preaggregateUnknown('queue_timeout')
	const projection = Object.freeze({
		...computed,
		source: 'reporter_preaggregated_synthetic_snapshot' as const,
		realtime: Object.freeze({ ...computed.realtime }),
		historical: Object.freeze({ ...computed.historical }),
	})
	return enqueueStateJob(() => {
		if (isExpired() || performance.now() >= deadline) return preaggregateUnknown('queue_timeout')
		if (!preaggregateSyntheticMode || preaggregateEpoch !== proof.epoch) return preaggregateUnknown('projection_revoked')
		if (stateWriteUncertain) return preaggregateUnknown('state_write_uncertain')
		if (currentProjectionQuotaVersion() !== proof.quotaVersion) return preaggregateUnknown('quota_changed')
		const current = stateCache
		if (!current || current.state !== proof.stateRef || current.file !== proof.file || current.file !== resolveStateFile() ||
			reporterCacheVersion !== proof.cacheVersion || bootGen !== proof.processGeneration || preaggregateProof?.token !== proof.token) {
			return preaggregateUnknown('commit_changed_during_rebuild')
		}
		preaggregateSummary = { token: proof.token, value: projection }
		return preaggregateOk(proof.token, projection)
	})
}

/**
 * Test-only read path: stateQueue captures/checks the version in O(1); bytes are
 * read and summarized outside that queue; publication returns through a version CAS.
 */
export async function __engHarnessReadPreaggregatedProjectionForTest(opts: {
	timeoutMs?: number
	expectedVersionToken?: string
} = {}): Promise<PreaggregateResponse> {
	refuseInResident('__engHarnessReadPreaggregatedProjectionForTest')
	const requested = opts.timeoutMs ?? 100
	if (!Number.isFinite(requested) || requested < 0) return preaggregateUnknown('timeout_invalid')
	const timeoutMs = Math.max(1, Math.min(PREAGGREGATE_SYNTHETIC_MAX_MS, Math.floor(requested)))
	const deadline = performance.now() + timeoutMs
	let expired = false
	let timer: NodeJS.Timeout | undefined
	const work = (async (): Promise<PreaggregateResponse> => {
		const captured: PreaggregateResult = await enqueueStateJob(() => {
			if (expired || performance.now() >= deadline) return preaggregateUnknown('queue_timeout')
			if (!preaggregateSyntheticMode) return preaggregateUnknown('projection_disabled')
			if (stateWriteUncertain) return preaggregateUnknown('state_write_uncertain')
			const cache = stateCache
			const proof = preaggregateProof
			if (!cache || !proof) return preaggregateUnknown('snapshot_credential_missing')
			if (proof.processGeneration !== bootGen || proof.cacheVersion !== reporterCacheVersion || proof.epoch !== preaggregateEpoch ||
				proof.stateRef !== cache.state || proof.file !== cache.file || cache.file !== resolveStateFile()) {
				return preaggregateUnknown('commit_identity_unknown')
			}
		if (currentProjectionQuotaVersion() !== proof.quotaVersion) return preaggregateUnknown('quota_changed')
		if (opts.expectedVersionToken && opts.expectedVersionToken !== proof.token) return preaggregateUnknown('version_mismatch')
		if (preaggregateSummary?.token === proof.token) {
			return preaggregateOk(proof.token, preaggregateSummary.value)
		}
		if (preaggregateFlight && preaggregateFlight.token !== proof.token) return preaggregateUnknown('rebuild_busy')
		return { status: 'capture', value: { proof, stateRef: cache.state } }
		})
		if (captured.status !== 'capture') return captured
		const capture = captured.value
		if (preaggregateFlight) {
			if (preaggregateFlight.token === capture.proof.token) return preaggregateFlight.promise
			return preaggregateUnknown('rebuild_busy')
		}
		const task = buildAndPublishPreaggregate(capture, deadline, () => expired).catch(() => preaggregateUnknown('projection_build_failed'))
		preaggregateFlight = { token: capture.proof.token, promise: task }
		try {
			return await task
		} finally {
			if (preaggregateFlight?.promise === task) preaggregateFlight = null
		}
	})()
	const timeout = new Promise<PreaggregateResponse>((resolve) => {
		timer = setTimeout(() => {
			expired = true
			resolve(preaggregateUnknown('queue_timeout'))
		}, timeoutMs)
	})
	const result = await Promise.race([work, timeout])
	if (result.status !== 'ok') {
		if (timer) clearTimeout(timer)
		return result
	}
	// A shared single-flight build can finish before this caller's own timer callback
	// gets an event-loop turn. Re-check this waiter's deadline and proof at delivery.
	const delivery = enqueueStateJob(() => {
		if (expired || performance.now() >= deadline) return preaggregateUnknown('queue_timeout')
		const proof = preaggregateProof
		if (!preaggregateSyntheticMode || !proof || proof.token !== result.versionToken || preaggregateEpoch !== proof.epoch) {
			return preaggregateUnknown('projection_revoked')
		}
		if (currentProjectionQuotaVersion() !== proof.quotaVersion) return preaggregateUnknown('quota_changed')
		return result
	})
	return Promise.race([delivery, timeout]).finally(() => { if (timer) clearTimeout(timer) })
}

type SyntheticUnixReaderStart =
	| { status: 'started'; close: () => Promise<void> }
	| { status: 'unknown'; reason: string }

/**
 * Test-only, default-off Unix framing around the same reporter projection.
 * A caller must explicitly opt into synthetic mode and provide a peer verifier;
 * no production startup path calls this function.
 */
export async function __engHarnessStartSyntheticProjectionUnixReaderForTest(opts: {
	enabled: boolean
	socketPath: string
	peerVerifier: (socket: net.Socket) => boolean | Promise<boolean>
}): Promise<SyntheticUnixReaderStart> {
	refuseInResident('__engHarnessStartSyntheticProjectionUnixReaderForTest')
	if (opts.enabled !== true) return { status: 'unknown', reason: 'reader_disabled' }
	if (typeof opts.peerVerifier !== 'function') return { status: 'unknown', reason: 'peer_verifier_missing' }
	const socketPath = path.resolve(opts.socketPath)
	const parent = path.dirname(socketPath)
	const root = path.resolve(tmpdir())
	const relative = path.relative(root, parent)
	if (path.basename(socketPath) !== 'projection.sock' || relative === '' || relative.startsWith('..') || path.isAbsolute(relative) ||
		!path.basename(parent).startsWith('claim-reporter-preaggregate-')) {
		return { status: 'unknown', reason: 'synthetic_socket_path_rejected' }
	}
	try {
		if (fs.realpathSync(parent) !== parent) return { status: 'unknown', reason: 'synthetic_socket_parent_rebound' }
		const parentStat = fs.lstatSync(parent, { bigint: true })
		const uid = typeof process.getuid === 'function' ? BigInt(process.getuid()) : -1n
		if (uid < 0n || !parentStat.isDirectory() || parentStat.isSymbolicLink() || parentStat.uid !== uid ||
			(parentStat.mode & 0o077n) !== 0n) return { status: 'unknown', reason: 'synthetic_socket_parent_owner_or_mode' }
		try {
			fs.lstatSync(socketPath)
			return { status: 'unknown', reason: 'synthetic_socket_path_exists' }
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { status: 'unknown', reason: 'synthetic_socket_path_unreadable' }
		}
	} catch {
		return { status: 'unknown', reason: 'synthetic_socket_parent_unavailable' }
	}

	let active = false
	const server = net.createServer({ allowHalfOpen: true }, (socket) => {
		if (active) {
			socket.destroy()
			return
		}
		active = true
		let finished = false
		let request = Buffer.alloc(0)
		const finish = (response: Record<string, unknown>) => {
			if (finished) return
			finished = true
			clearTimeout(timer)
			const body = Buffer.from(`${JSON.stringify(response)}\n`, 'utf8')
			if (body.length > 4096) socket.end('{"status":"unknown","reason":"response_bound_exceeded"}\n')
			else socket.end(body)
		}
		const timer = setTimeout(() => {
			finish({ status: 'unknown', reason: 'request_timeout' })
			socket.destroy()
		}, 250)
		socket.on('error', () => finish({ status: 'unknown', reason: 'socket_error' }))
		void Promise.resolve().then(() => opts.peerVerifier(socket)).then((peerOk) => {
			if (!peerOk) {
				finish({ status: 'unknown', reason: 'peer_rejected' })
				socket.destroy()
				return
			}
			socket.on('data', (chunk: Buffer) => {
				if (request.length + chunk.length > 256) {
					finish({ status: 'unknown', reason: 'request_bound_exceeded' })
					socket.destroy()
					return
				}
				request = Buffer.concat([request, chunk])
			})
			socket.on('end', () => {
				if (finished) return
				if (request.length < 2 || request[request.length - 1] !== 0x0a || request.subarray(0, -1).includes(0x0a)) {
					finish({ status: 'unknown', reason: 'request_frame_invalid' })
					return
				}
				let frame: unknown
				try { frame = JSON.parse(request.toString('utf8').slice(0, -1)) } catch {
					finish({ status: 'unknown', reason: 'request_json_invalid' })
					return
				}
				if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
					finish({ status: 'unknown', reason: 'request_shape_invalid' })
					return
				}
				const value = frame as Record<string, unknown>
				const keys = Object.keys(value).sort().join(',')
				if ((keys !== 'op,v' && keys !== 'expectedVersionToken,op,v') || value.v !== 1 || value.op !== 'read' ||
					(value.expectedVersionToken !== undefined && (typeof value.expectedVersionToken !== 'string' || !/^[0-9a-f]{64}$/.test(value.expectedVersionToken)))) {
					finish({ status: 'unknown', reason: 'request_schema_invalid' })
					return
				}
				void __engHarnessReadPreaggregatedProjectionForTest({
					timeoutMs: 200,
					expectedVersionToken: value.expectedVersionToken as string | undefined,
				}).then((result) => {
					if (result.status !== 'ok') {
						const reason = result.status === 'unknown' ? result.reason : 'projection_not_available'
						finish({ status: 'unknown', reason: /^[a-z0-9_]{1,48}$/.test(reason) ? reason : 'projection_unknown' })
						return
					}
					const p = result.projection
					if (p.status !== 'ok') {
						finish({ status: 'unknown', reason: /^[a-z0-9_]{1,48}$/.test(p.reason) ? p.reason : 'projection_unknown' })
						return
					}
					finish({
						status: 'consistent', versionToken: result.versionToken, generation: p.generation, committedAt: p.committedAt,
						boundaryBlockNumber: p.boundaryBlockNumber, boundaryHashPresent: p.boundaryHashPresent,
						historicalCursor: p.historicalCursor, realtimeCursor: p.realtimeCursor, pendingCount: p.pendingCount,
						openIntentCount: p.openIntentCount, realtime: p.realtime, historical: p.historical,
						payability: 'unknown', legacyPaymentFinality: 'unknown_hold',
					})
				}).catch(() => finish({ status: 'unknown', reason: 'projection_failed' }))
			})
		}).catch(() => finish({ status: 'unknown', reason: 'peer_verification_failed' }))
		socket.on('close', () => {
			active = false
			clearTimeout(timer)
		})
	})
	server.maxConnections = 1
	try {
		await new Promise<void>((resolve, reject) => {
			server.once('error', reject)
			server.listen(socketPath, resolve)
		})
		fs.chmodSync(socketPath, 0o600)
		const socketStat = fs.lstatSync(socketPath, { bigint: true })
		const uid = BigInt(process.getuid!())
		if (!socketStat.isSocket() || socketStat.uid !== uid || (socketStat.mode & 0o077n) !== 0n) throw new Error('socket_identity')
		return {
			status: 'started',
			close: async () => {
				await new Promise<void>((resolve) => server.close(() => resolve()))
				try {
					const current = fs.lstatSync(socketPath, { bigint: true })
					if (current.dev === socketStat.dev && current.ino === socketStat.ino && current.isSocket()) fs.unlinkSync(socketPath)
				} catch { /* leave unknown replacements untouched */ }
			},
		}
	} catch {
		await new Promise<void>((resolve) => server.close(() => resolve()))
		return { status: 'unknown', reason: 'socket_start_failed' }
	}
}

function unknownQueueProjection(reason: string): ClaimQueueProjection {
	return { status: 'unknown', reason }
}

function projectCommittedQueueState(cache: { file: string; state: DualCursorState }): ClaimQueueProjection {
	const state = cache.state
	// CL v3 ledgers are not projected yet: the claim queue reads them as unknown, never as an empty queue.
	if (state.version === 3) return unknownQueueProjection('ledger_v3_not_projected')
	if (state.version !== 2 || !Array.isArray(state.pending) || !Array.isArray(state.settleIntents)) {
		return unknownQueueProjection('state_shape_unknown')
	}
	if (state.pending.length > QUEUE_PROJECTION_MAX_PENDING || state.settleIntents.length > QUEUE_PROJECTION_MAX_INTENTS) {
		return unknownQueueProjection('projection_bound_exceeded')
	}
	if (!Number.isSafeInteger(state.historicalCursor) || !Number.isSafeInteger(state.realtimeCursor) ||
		(state.boundaryH !== null && (!Number.isSafeInteger(state.boundaryH?.blockNumber) || state.boundaryH.blockNumber < 0 ||
			typeof state.boundaryH.blockHash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(state.boundaryH.blockHash)))) {
		return unknownQueueProjection('cursor_or_boundary_unknown')
	}
	if (typeof state.updatedAt !== 'string' || !Number.isFinite(Date.parse(state.updatedAt))) {
		return unknownQueueProjection('commit_time_unknown')
	}

	const owned = new Set<string>()
	let openIntentCount = 0
	let ownerKeyCount = 0
	for (const intent of state.settleIntents) {
		if (!intent || typeof intent.status !== 'string' || !['prepared', 'broadcast', 'uncertain', 'review_hold', 'reconciled', 'gas_refused', 'confirmed', 'failed'].includes(intent.status)) {
			return unknownQueueProjection('intent_shape_unknown')
		}
		if (!OPEN_INTENT_STATUSES.has(intent.status)) continue
		openIntentCount += 1
		if (!Array.isArray(intent.eventKeys)) return unknownQueueProjection('intent_owner_unknown')
		for (const rawKey of intent.eventKeys) {
			if (typeof rawKey !== 'string' || !/^0x[0-9a-f]{64}$/i.test(rawKey)) return unknownQueueProjection('intent_owner_unknown')
			ownerKeyCount += 1
			if (ownerKeyCount > QUEUE_PROJECTION_MAX_OWNER_KEYS) return unknownQueueProjection('projection_bound_exceeded')
			owned.add(rawKey.toLowerCase())
		}
	}

	const lanes: Record<ScanLine, { pending: number; openOwned: number; structurallyAvailable: number }> = {
	realtime: { pending: 0, openOwned: 0, structurallyAvailable: 0 },
	historical: { pending: 0, openOwned: 0, structurallyAvailable: 0 },
	}
	const seen = new Set<string>()
	for (const row of state.pending) {
		if (!row || typeof row.eventKey !== 'string' || !/^0x[0-9a-f]{64}$/i.test(row.eventKey) ||
			typeof row.guardianId !== 'string' || !/^[1-9][0-9]*$/.test(row.guardianId) ||
			typeof row.amount !== 'string' || !/^[1-9][0-9]*$/.test(row.amount) ||
			!Number.isSafeInteger(row.blockNumber) || row.blockNumber < 0 ||
			!Number.isSafeInteger(row.withdrawalIndex) || row.withdrawalIndex < 0 ||
			(row.scanLine !== undefined && row.scanLine !== 'historical' && row.scanLine !== 'realtime')) {
			return unknownQueueProjection('pending_shape_unknown')
		}
		const key = row.eventKey.toLowerCase()
		if (seen.has(key)) return unknownQueueProjection('pending_key_duplicate')
		seen.add(key)
		const line: ScanLine = row.scanLine ?? (!state.boundaryH || row.blockNumber <= state.boundaryH.blockNumber ? 'historical' : 'realtime')
		const lane = lanes[line]
		lane.pending += 1
		if (owned.has(key)) lane.openOwned += 1
		else lane.structurallyAvailable += 1
	}

	const maxEntries = resolveMaxEntriesPerTx()
	const realtimeQuota = resolveRealtimeFlushQuota()
	const historicalFloor = resolveHistoricalFlushFloor()
	const realtimeSlots = maxEntries * realtimeQuota
	const historicalSlots = maxEntries * historicalFloor
	const laneProjection = (line: ScanLine, slots: number): QueueProjectionLane => {
		const lane = lanes[line]
		const selectedWithinQuota = Math.min(lane.structurallyAvailable, slots)
		return {
			pending: lane.pending,
			openOwned: lane.openOwned,
			structurallyAvailable: lane.structurallyAvailable,
			selectedWithinQuota,
			outsideQuota: lane.structurallyAvailable - selectedWithinQuota,
			quotaSlots: slots,
			postPlanUnselectableCount: null,
			postPlanUnselectableStatus: 'unknown',
		}
	}
	return {
		status: 'ok',
		source: 'reporter_state_queue_cache',
		generation: bootGen,
		committedAt: state.updatedAt,
		boundaryBlockNumber: state.boundaryH?.blockNumber ?? null,
		boundaryHashPresent: Boolean(state.boundaryH?.blockHash),
		historicalCursor: state.historicalCursor,
		realtimeCursor: state.realtimeCursor,
		pendingCount: state.pending.length,
		openIntentCount,
		realtime: laneProjection('realtime', realtimeSlots),
		historical: laneProjection('historical', historicalSlots),
		legacyPaymentFinality: 'unknown_hold',
	}
}

/**
 * Isolated proof hook: one aggregate-only read through the actual reporter queue.
 * A timeout result is immutable; a late queued callback notices its deadline and
 * cannot return a stale projection. No public listener or production caller exists.
 */
function beginQueueProjection(opts: { timeoutMs?: number } = {}): {
	caller: Promise<ClaimQueueProjection>
	queued: Promise<ClaimQueueProjection>
} {
	const requestedGeneration = bootGen
	const requestedTimeout = opts.timeoutMs ?? 100
	if (!Number.isFinite(requestedTimeout) || requestedTimeout < 0) {
		const invalid = Promise.resolve(unknownQueueProjection('timeout_invalid'))
		return { caller: invalid, queued: invalid }
	}
	const timeoutMs = Math.max(1, Math.min(250, Math.floor(requestedTimeout)))
	const deadline = performance.now() + timeoutMs
	let expired = false
	const queued = enqueueStateJob((): ClaimQueueProjection => {
		if (expired || performance.now() >= deadline) {
			engProjectionExpiredLateCallbacks += 1
			return unknownQueueProjection('expired_in_queue')
		}
		if (bootGen !== requestedGeneration) return unknownQueueProjection('generation_changed')
		if (stateWriteUncertain) return unknownQueueProjection('state_write_uncertain')
		const cache = stateCache
		if (!cache) return unknownQueueProjection('cache_cold')
		if (cache.file !== resolveStateFile()) return unknownQueueProjection('cache_file_drift')
		const projection = projectCommittedQueueState(cache)
		if (expired || performance.now() >= deadline) {
			engProjectionExpiredLateCallbacks += 1
			return unknownQueueProjection('expired_in_queue')
		}
		return projection
	}).catch(() => unknownQueueProjection('state_queue_error'))
	let timer: NodeJS.Timeout | undefined
	const timeout = new Promise<ClaimQueueProjection>((resolve) => {
		timer = setTimeout(() => {
			expired = true
			resolve(unknownQueueProjection('queue_timeout'))
		}, timeoutMs)
	})
	const caller = Promise.race([queued, timeout]).finally(() => {
		if (timer) clearTimeout(timer)
	})
	return { caller, queued }
}

export function __engHarnessReadQueueProjection(opts: { timeoutMs?: number } = {}): Promise<ClaimQueueProjection> {
	refuseInResident('__engHarnessReadQueueProjection')
	return beginQueueProjection(opts).caller
}

/** Test-only view of the discarded queue result, to prove a late callback returns UNKNOWN. */
export async function __engHarnessReadQueueProjectionWithLateForTest(opts: { timeoutMs?: number } = {}): Promise<{
	caller: ClaimQueueProjection
	queued: ClaimQueueProjection
}> {
	refuseInResident('__engHarnessReadQueueProjectionWithLateForTest')
	const attempt = beginQueueProjection(opts)
	return { caller: await attempt.caller, queued: await attempt.queued }
}

/** Test-only queue barrier used to verify timeout/late-callback behavior without I/O. */
export function __engHarnessHoldStateQueueForTest(ms: number): Promise<void> {
	refuseInResident('__engHarnessHoldStateQueueForTest')
	const boundedMs = Math.max(1, Math.min(100, Math.floor(ms)))
	const run = stateQueue.then(() => new Promise<void>((resolve) => setTimeout(resolve, boundedMs)))
	stateQueue = run.catch(() => undefined)
	return run
}

/** Test-only diagnostic proving that a timed-out late callback was discarded. */
export function __engHarnessProjectionExpiredLateCount(): number {
	refuseInResident('__engHarnessProjectionExpiredLateCount')
	return engProjectionExpiredLateCallbacks
}
// @qa-end

/** Derived view of state.pending keyed by eventKey. Read-only: it is never written back. */
function pendingMapFromState(state: DualCursorState): Map<string, PayoutEntry> {
	const map = new Map<string, PayoutEntry>()
	for (const raw of state.pending) {
		const e = entryFromJson(raw)
		if (!e) continue
		map.set(e.eventKey, e)
	}
	return map
}

const OPEN_INTENT_STATUSES: ReadonlySet<string> = new Set(['prepared', 'broadcast', 'uncertain', 'review_hold'])

/**
 * Keys that may be issued now: pending in the latest state, not explicitly held and not owned by an open intent.
 * Applied before the flush window is cut, so held rows never occupy a quota slot.
 */
/**
 * Rows the chain showed as consumed at a finalized block while an open intent of this ledger still holds their key. Those
 * rows are not retired (framework 3): the intent's own recovery decides them, and until then the row stays in pending but
 * takes no place in the payment window. Remembered per ledger file. Value: the number of rollbacks when it was seen.
 */
const seenUsedOnChain = new Map<string, number>()

/**
 * consumed_final (framework 3): retire the pending rows the chain showed consumed at a finalized block, in one mutation that
 * re-checks the open intents. Rows an open intent holds stay. Returns how many rows left pending.
 */
async function retireConsumedFinalRows(eventKeys: readonly string[]): Promise<number> {
	if (eventKeys.length === 0) return 0
	let removed = 0
	await mutateState((latest) => {
		const next = retireConsumedFinal(latest, eventKeys)
		removed = latest.pending.length - next.pending.length
		return next
	})
	return removed
}

/** Neither can ever be paid as things are, so neither may take a place at the head of the window. */
function takesNoPlaceInWindow(p: PendingEntryJson, key: string): boolean {
	return seenUsedOnChain.get(seenUsedKey(key)) === cursorRollbacks || BigInt(p.amount) > CL_SOURCE_BLOCK_CAP_WEI
}
const seenUsedKey = (eventKey: string): string => `${stateCache?.file ?? ''}\n${eventKey}`

/** A row alone above the per-block cap can never be signed (the signer refuses any block past the cap): it is said so, apart from the rest. */
function alertRowsAboveSingleLimit(state: DualCursorState): void {
	const capWei = CL_SOURCE_BLOCK_CAP_WEI
	const above = state.pending.filter((p) => BigInt(p.amount) > capWei)
	if (above.length) logger(Colors.red(`[validatorClRewardPayout] ALERT reason=exceeds_block_cap rows_above_the_source_block_cap=${above.length} wei=${above.reduce((a, p) => a + BigInt(p.amount), 0n)} capWei=${capWei}; they stay pending, are not signed and take no place in the payment window`))
}

function signableKeySet(state: DualCursorState): Set<string> {
	const inflight = new Set(
		state.settleIntents
			.filter((i) => OPEN_INTENT_STATUSES.has(i.status))
			.flatMap((i) => i.eventKeys.map((k) => k.toLowerCase()))
	)
	const holds = explicitHoldSets(state).all
	return new Set(state.pending.filter((p) => { const k = p.eventKey.toLowerCase(); return !inflight.has(k) && !holds.has(k) && (waitingOutsideWindow.get(k) ?? 0) <= judgingPass && !takesNoPlaceInWindow(p, k) }).map((p) => p.eventKey.toLowerCase()))
}

function stateForFlushPlan(state: DualCursorState): DualCursorState {
	const eligible = signableKeySet(state)
	return { ...state, pending: state.pending.filter((row) => eligible.has(row.eventKey.toLowerCase())) }
}

function selectedPendingMatches(latest: DualCursorState, entries: PayoutEntry[]): boolean {
	const wanted = new Map(entries.map((entry) => [entry.eventKey.toLowerCase(), entry]))
	if (!entries.length || wanted.size !== entries.length) return false
	let matched = 0
	for (const row of latest.pending) {
		const entry = wanted.get(row.eventKey.toLowerCase())
		if (!entry) continue
		const parsed = entryFromJson(row)
		if (!parsed) return false
		const line = parsed.scanLine ?? (!latest.boundaryH || parsed.blockNumber <= latest.boundaryH.blockNumber ? 'historical' : 'realtime')
		if (
			parsed.guardianId !== entry.guardianId ||
			parsed.amount !== entry.amount ||
			parsed.eventKey !== entry.eventKey.toLowerCase() ||
			parsed.blockNumber !== entry.blockNumber ||
			parsed.withdrawalIndex !== entry.withdrawalIndex ||
			line !== (entry.scanLine ?? line)
		) return false
		matched += 1
	}
	return matched === entries.length
}

function removePendingEntriesIfCurrent(state: DualCursorState, entries: PayoutEntry[], applied?: { value: boolean }): DualCursorState {
	if (!selectedPendingMatches(state, entries)) return state
	const keys = new Set(entries.map((entry) => entry.eventKey.toLowerCase()))
	if (state.settleIntents.some((intent) => OPEN_INTENT_STATUSES.has(intent.status) && intent.eventKeys.some((key) => keys.has(key.toLowerCase())))) return state
	if (applied) applied.value = true
	return removePendingKeys(state, [...keys])
}

/** Retire only the original prepared payment after the signer has permanently closed its exact key. */
async function closeGasRefusedIntent(expected: SettleIntent, signerDigest: string): Promise<boolean> {
	let closed = false
	await mutatePaymentState((latest) => {
		if (!stillPreparedForDispatch(latest, expected) || hasOtherOpenOwner(latest, expected)) return latest
		if (expected.eventKeys.some((key) => explicitHoldSets(latest).all.has(key.toLowerCase()))) return latest
		closed = true
		const state: DualCursorState = { ...latest, settleIntents: latest.settleIntents.map((row) =>
			row.idempotencyKey === expected.idempotencyKey ? {
				...row, status: 'gas_refused', note: `signer_gas_cap_closed:${signerDigest}`, updatedAt: new Date().toISOString(),
			} : row) }
		return expected.eventKeys.length === 1 ? holdEventKeys(state, expected.eventKeys) : state
	}, expected, true)
	return closed
}

function intentMatchesEntries(intent: SettleIntent, entries: PayoutEntry[]): boolean {
	if (intent.eventKeys.length !== entries.length || intent.guardianIds.length !== entries.length || intent.amounts.length !== entries.length || intent.scanLines.length !== entries.length) return false
	return entries.every((entry, index) =>
		intent.eventKeys[index]?.toLowerCase() === entry.eventKey.toLowerCase() &&
		BigInt(intent.guardianIds[index] ?? '-1') === entry.guardianId &&
		BigInt(intent.amounts[index] ?? '-1') === entry.amount &&
		intent.scanLines[index] === (entry.scanLine ?? 'historical')
	)
}


async function persistIntentBeforeSign(
	intent: SettleIntent,
	entries: PayoutEntry[]
): Promise<'persisted' | 'conflict' | 'uncertain' | 'blocked'> {
	if (stateWriteUncertain) return 'uncertain'
	let eligible = false
	let blocked = false
	try {
		await mutateState((latest) => {
			if (!paymentLaneOpen(latest)) {
				blocked = true
				return latest
			}
			if (!selectedPendingMatches(latest, entries) || !intentMatchesEntries(intent, entries)) return latest
			const selectedKeys = new Set(entries.map((entry) => entry.eventKey.toLowerCase()))
			const holds = explicitHoldSets(latest).all
			if ([...selectedKeys].some((key) => holds.has(key))) return latest
			for (const item of latest.settleIntents) {
				if (OPEN_INTENT_STATUSES.has(item.status) && item.eventKeys.some((key) => selectedKeys.has(key.toLowerCase()))) return latest
			}
			if (intent.eventKeys.length !== entries.length || !intent.eventKeys.every((key, index) => key.toLowerCase() === entries[index]?.eventKey.toLowerCase())) {
				return latest
			}
			// Any existing key, including failed, stays held until an explicit recovery decision.
			if (latest.settleIntents.some((item) => item.idempotencyKey === intent.idempotencyKey)) return latest
			const budgetWei = resolveFirstBatchBudgetWei()
			if (budgetWei != null) {
				try {
					if (remainingFirstBatchBudgetWei(latest, budgetWei) < batchSumWei(entries)) return latest
				} catch {
					return latest
				}
			}
			try {
				eligible = true
				return attachIntentToState(latest, intent)
			} catch {
				eligible = false
				return latest
			}
		})
	} catch (error) {
		if (stateWriteUncertain || error instanceof StateWriteUncertainError) return 'uncertain'
		throw error
	}
	return stateWriteUncertain ? 'uncertain' : eligible ? 'persisted' : blocked ? 'blocked' : 'conflict'
}

function splitEntriesForOnchain(entries: PayoutEntry[]): PayoutEntry[][] {
	if (!entries.length) return []
	const maxEntries = resolveMaxEntriesPerTx()
	if (usesAutonomousSigner()) return chunkPaymentEntries(entries, Math.min(maxEntries, SETTLE_ENTRY_MAX))
	const gasLimit = resolveGasLimit()
	const gasBase = resolveGasBase()
	const gasPer = resolveGasPerEntry()
	const maxCalldata = resolveMaxCalldataBytes()
	const calldataPer = resolveCalldataBytesPerEntry()
	const gasBudget = Math.floor(gasLimit * 0.85)
	const maxByGas = Math.max(1, Math.floor((gasBudget - gasBase) / gasPer))
	const maxByCalldata = Math.max(1, Math.floor((maxCalldata - 512) / calldataPer))
	const chunkSize = Math.max(1, Math.min(maxEntries, maxByGas, maxByCalldata))
	return chunkPaymentEntries(entries, chunkSize)
}

function chunkPaymentEntries(entries: PayoutEntry[], maxEntries: number): PayoutEntry[][] {
	const batches: PayoutEntry[][] = []
	for (let offset = 0; offset < entries.length; offset += maxEntries) batches.push(entries.slice(offset, offset + maxEntries))
	return batches
}

/**
 * Fail-closed estimateGas (1712Z): `from` required; buffer = floor(est×1.2)+50000.
 * Catch MUST NOT return cap — abort / do not sign (estimate_failed).
 * over_cap → needs_split path; estimate_failed → leave pending, no bisect.
 */
async function resolveSubmitGasLimit(
	contract: ethers.Contract,
	guardianIds: bigint[],
	amounts: bigint[],
	eventKeys: string[]
): Promise<SubmitGasResolve> {
	const from = resolveEstimateGasFrom()
	if (!from) return { ok: false, reason: 'missing_from' }
	const cap = resolveGasLimit()
	try {
		const est = await contract.settleNodeRewards!.estimateGas(guardianIds, amounts, eventKeys, {
			from,
		})
		const buffered = (est * 120n) / 100n + 50_000n
		if (buffered > BigInt(cap)) {
			return { ok: false, reason: 'over_cap', estimate: est, gasLimit: cap }
		}
		return { ok: true, gasLimit: Number(buffered) }
	} catch (e: unknown) {
		// Never embed raw ethers/HTTP error text (often contains URLs); classify for logs/metrics only.
		return { ok: false, reason: 'estimate_failed', message: classifyClaimRpcFailure(e) }
	}
}

async function fetchBlockWithWithdrawals(
	provider: ethers.JsonRpcProvider,
	blockNumber: number
): Promise<RpcBlock | null> {
	try {
		const hex = ethers.toQuantity(blockNumber)
		const block = (await provider.send('eth_getBlockByNumber', [hex, false])) as RpcBlock | null
		return block
	} catch {
		return null
	}
}

// ---------- reward payee resolution (CL-1204D): block withdrawal -> validatorIndex -> unified GuardianStore ----------

/**
 * The guardian store of this process is the file named by CONET_CL_GUARDIAN_DB_FILE.
 * Neither means the store is unavailable: every row is unknown and nothing is paid.
 */
function guardianStoreForResolution(): GuardianStore | null {
	// @qa-begin
	if (flushTestHooks.guardianStore) return flushTestHooks.guardianStore
	// @qa-end
	const file = activeGuardianLibraryFile() ?? process.env.CONET_CL_GUARDIAN_DB_FILE?.trim() ?? ''
	if (!file) return null
	return getGuardianStoreInstance(file)
}

/** One validator, resolved at the block that paid it. Without a store the answer is unknown(db_unavailable). */
async function resolveGuardianRow(validatorIndex: number, blockNumber: number): Promise<Resolution> {
	const store = guardianStoreForResolution()
	if (!store) return { kind: 'unknown', reason: 'db_unavailable' }
	return store.resolve(validatorIndex, blockNumber)
}

/**
 * One validator, resolved and read for its binding in one synchronous step: both describe the same store snapshot
 * (r2.6 review M2). Nothing may await between the two reads, so a commit cannot land between them.
 */
function resolveGuardianRowWithBinding(validatorIndex: number, blockNumber: number): { resolution: Resolution; binding: ValidatorBinding | null } {
	const store = guardianStoreForResolution()
	if (!store) return { resolution: { kind: 'unknown', reason: 'db_unavailable' }, binding: null }
	return store.resolveWithBinding(validatorIndex, blockNumber)
}

/**
 * One fresh getNodeValidator(guardianId) answer for pay-time classification (PM 2026-12-06 ruling 3): the pubkey (as keccak256),
 * active and withdrawalBeneficiary come from the same read. null = the read failed, and the row retries.
 */
async function readNodeChain(contract: ethers.Contract, guardianId: bigint): Promise<ClPayChainRead | null> {
	// @qa-begin
	if (flushTestHooks.nodeValidator) {
		try {
			return flushTestHooks.nodeValidator(guardianId)
		} catch {
			return null
		}
	}
	// @qa-end
	try {
		const row = await contract.getNodeValidator!(guardianId)
		const pubkey = String(row.pubkey ?? row[0])
		return {
			pubkeyHash: ethers.keccak256(pubkey).toLowerCase(),
			active: Boolean(row.active ?? row[4]),
			beneficiary: String(row.withdrawalBeneficiary ?? row[1]).toLowerCase(),
		}
	} catch {
		return null
	}
}

/**
 * Keys a lane row must not join (r2.6 review M4): held or frozen keys, non-parked exception keys, pending keys, and keys of intents
 * that are confirmed or still in flight. Parked mirrors are not listed: a parked row promoted into a lane must still be able to join.
 */
function laneBlockedKeySet(state: DualCursorState): Set<string> {
	const blocked = new Set<string>(explicitHoldSets(state).all)
	for (const e of state.exceptions ?? []) if (e.reason !== 'parked') blocked.add(e.eventKey.toLowerCase())
	for (const p of state.pending) blocked.add(p.eventKey.toLowerCase())
	for (const i of state.settleIntents) {
		if (i.status === 'confirmed' || OPEN_INTENT_STATUSES.has(i.status)) for (const k of i.eventKeys) blocked.add(k.toLowerCase())
	}
	return blocked
}

/** Keys that commitScanProgressV3 refuses to add again: pending, every exception, and confirmed intents (review S3). */
function commitBlockedKeySet(state: DualCursorState): Set<string> {
	const blocked = new Set<string>()
	for (const p of state.pending) blocked.add(p.eventKey.toLowerCase())
	for (const e of state.exceptions ?? []) blocked.add(e.eventKey.toLowerCase())
	for (const i of state.settleIntents) {
		if (i.status === 'confirmed') for (const k of i.eventKeys) blocked.add(k.toLowerCase())
	}
	return blocked
}

/** Joins a lane unless the key is blocked (laneBlockedKeySet) or its holds are still being written. Returns whether it joined. */
function enqueueLaneRow(
	lane: 'pool' | 'project_wallet',
	row: LaneQueueRow,
	blocked: ReadonlySet<string>
): boolean {
	const key = row.eventKey.toLowerCase()
	if (blocked.has(key) || laneReceiptHolds.has(key)) return false
	const map = lane === 'pool' ? poolLaneQueue : projectLaneQueue
	if (map.has(key)) return true
	// Drop from the other lane if a prior classification had parked it there.
	const other = lane === 'pool' ? projectLaneQueue : poolLaneQueue
	other.delete(key)
	map.set(key, { ...row, eventKey: key })
	return true
}

function applyIgnoreMark(row: IgnoredRow): void {
	try {
		ignoredSidecarForState().mark([row])
	} catch (e) {
		logger(Colors.red(`[validatorClRewardPayout] ALERT ignored_sidecar_mark_failed: ${(e as Error).message}`))
	}
	poolLaneQueue.delete(row.eventKey.toLowerCase())
	projectLaneQueue.delete(row.eventKey.toLowerCase())
}

function clearIgnoreIfPresent(eventKey: string): void {
	try {
		ignoredSidecarForState().clear([eventKey])
	} catch (e) {
		logger(Colors.red(`[validatorClRewardPayout] ALERT ignored_sidecar_clear_failed: ${(e as Error).message}`))
	}
}

/**
 * Rewards of one block for the pending / lane queues (r2.6).
 * Bound active rows enter the guarded payment array. Pool / project-wallet rows enter memory lanes.
 * Ignore rows go to the ignore sidecar (do not block B). Retry reasons park in unresolvedOut.
 */
async function collectPayoutEntriesForBlock(
	contract: ethers.Contract,
	proxyLower: string,
	blockNumber: number,
	block: RpcBlock,
	scanLine: ScanLine,
	unresolvedOut: UnresolvedRowJson[]
): Promise<PayoutEntry[]> {
	// @qa-begin
	if (flushTestHooks.contract && !flushTestHooks.guardianStore && !flushTestHooks.guardianLibrary) return standInEntries(contract, proxyLower, blockNumber, block, scanLine)
	// @qa-end
	const entries: PayoutEntry[] = []
	const nowMs = Date.now()
	const projectHashes = projectPubkeyHashSet()
	const laneBlocked = laneBlockedKeySet(peekLatestState())
	for (const w of block.withdrawals ?? []) {
		if (String(w.address ?? '').toLowerCase() !== proxyLower) continue
		const amountWei = BigInt(String(w.amount ?? '0')) * 1_000_000_000n
		if (amountWei === 0n) continue
		const withdrawalIndex = Number(w.index)
		const validatorIndex = Number(w.validatorIndex)
		if (!Number.isSafeInteger(withdrawalIndex) || withdrawalIndex < 0 || !Number.isSafeInteger(validatorIndex) || validatorIndex < 0) {
			logger(
				Colors.red(
					`[validatorClRewardPayout] ALERT withdrawal_without_usable_indexes block=${blockNumber} withdrawalIndex=${String(w.index)} validatorIndex=${String(w.validatorIndex)}: the history cursor does not pass this block until its indexes are readable`
				)
			)
			const lastAt = new Date().toISOString()
			await mutateState((s) => ({
				...s,
				metrics: { ...s.metrics, unusableIndexRows: { count: (s.metrics.unusableIndexRows?.count ?? 0) + 1, lastBlock: blockNumber, lastAt } },
			}))
			throw new Error('withdrawal_without_usable_indexes')
		}
		const eventKey = withdrawalEventKey(blockNumber, withdrawalIndex).toLowerCase()
		const { resolution, binding } = resolveGuardianRowWithBinding(validatorIndex, blockNumber)
		const rowPubkeyHash = binding?.pubkeyHash ? binding.pubkeyHash.toLowerCase() : null
		const inProjectList = rowPubkeyHash !== null && projectHashes.has(rowPubkeyHash)
		const chain = resolution.kind === 'bound' ? await readNodeChain(contract, resolution.guardianId) : null
		const lane = classifyClPay({ resolution, rowPubkeyHash, inProjectList, chain, amountWei })
		if (lane.lane === 'bound') {
			clearIgnoreIfPresent(eventKey)
			poolLaneQueue.delete(eventKey)
			projectLaneQueue.delete(eventKey)
			entries.push({
				guardianId: lane.guardianId,
				amount: amountWei,
				eventKey,
				blockNumber,
				withdrawalIndex,
				scanLine,
				enqueuedAtMs: nowMs,
			})
			continue
		}
		if (lane.lane === 'pool' || lane.lane === 'project_wallet') {
			clearIgnoreIfPresent(eventKey)
			enqueueLaneRow(lane.lane, {
				eventKey,
				amount: amountWei,
				blockNumber,
				withdrawalIndex,
				validatorIndex,
				scanLine,
				enqueuedAtMs: nowMs,
			}, laneBlocked)
			continue
		}
		if (lane.lane === 'ignore') {
			applyIgnoreMark({
				eventKey,
				blockNumber,
				withdrawalIndex,
				validatorIndex,
				amount: amountWei.toString(),
				reason: lane.reason,
				scanLine,
			})
			continue
		}
		// retry
		const reason =
			resolution.kind === 'validUnbound'
				? `validUnbound:${resolution.reason}`
				: resolution.kind === 'unknown'
					? resolution.reason
					: lane.reason
		unresolvedOut.push({ eventKey, blockNumber, withdrawalIndex, validatorIndex, amount: amountWei.toString(), scanLine, reason })
	}
	return entries
}

/**
 * Rows held out of the window for some passes: the present beneficiary differs from the one found at the reward
 * block, or the batch they were in could not be estimated. They stay in pending and are asked again later.
 */
const waitingOutsideWindow = new Map<string, number>()

function leaveWindowForAWhile(entries: readonly PayoutEntry[]): void {
	for (const e of entries) waitingOutsideWindow.set(e.eventKey.toLowerCase(), judgingPass + UNDECIDED_RETRY_PASSES)
}

/**
 * The reward's own withdrawal, read again at its block (that one block, no range): the same index paying the proxy and the
 * same amount. The validator is not compared here: the guardian check at the same block (resolveGuardianRow) must give the
 * queued guardian, and a guardian has one validator (binding_conflict), so the validator follows from that check. The
 * boundary check does not see a block replaced above it.
 */
function sourceWithdrawal(block: RpcBlock | null, proxyLower: string, entry: PayoutEntry): 'same' | 'changed' | 'unreadable' {
	if (!block || !Array.isArray(block.withdrawals) || !blockHashAtHeight(block, entry.blockNumber)) return 'unreadable'
	const w = block.withdrawals.find((x) => Number(x.index) === entry.withdrawalIndex && String(x.address ?? '').toLowerCase() === proxyLower)
	return w && BigInt(String(w.amount ?? '0')) * 1_000_000_000n === entry.amount ? 'same' : 'changed'
}

/**
 * Asked right before a batch is offered (and before a repeat): settleNodeRewards pays whoever the contract holds now.
 * Each row is checked against its own block (the same withdrawal, validator and amount) and against the guardian store
 * (the same guardian, bound at the block). The chain's current beneficiary must equal the store's. A row that fails a
 * check leaves the window for a while. A row that cannot be read waits. Nothing that was not read is signed.
 */
async function rowsWithCurrentPayee(entries: PayoutEntry[], provider: ethers.JsonRpcProvider, contract: ethers.Contract, proxy: string): Promise<PayoutEntry[]> {
	// @qa-begin
	if (flushTestHooks.provider && !flushTestHooks.guardianStore && !flushTestHooks.guardianLibrary) {
		const payee = flushTestHooks.clJob?.beneficiary
		return payee ? entries.map((entry) => ({ ...entry, expectedBeneficiary: payee(entry) })) : entries
	}
	// @qa-end
	const proxyLower = proxy.toLowerCase()
	const kept: PayoutEntry[] = []
	const blocks = new Map<number, RpcBlock | null>()
	for (const entry of entries) {
		const key = entry.eventKey.toLowerCase()
		if (!blocks.has(entry.blockNumber)) blocks.set(entry.blockNumber, await fetchBlockWithWithdrawals(provider, entry.blockNumber))
		const block = blocks.get(entry.blockNumber) ?? null
		if (!block || !Array.isArray(block.withdrawals)) {
			logger(Colors.yellow(`[validatorClRewardPayout] source block ${entry.blockNumber} unreadable; its reward is not signed this round eventKey=${key}`))
			continue
		}
		const w = block.withdrawals.find((x) => Number(x.index) === entry.withdrawalIndex && String(x.address ?? '').toLowerCase() === proxyLower)
		if (!w) {
			leaveWindowForAWhile([entry])
			logger(Colors.red(`[validatorClRewardPayout] ALERT source_withdrawal_changed block=${entry.blockNumber}: it is not in its block as it was queued; row held eventKey=${key}`))
			continue
		}
		const validatorIndex = Number(w.validatorIndex)
		const source = sourceWithdrawal(block, proxyLower, entry)
		if (source === 'unreadable') {
			logger(Colors.yellow(`[validatorClRewardPayout] source block ${entry.blockNumber} unreadable; its reward is not signed this round eventKey=${key}`))
			continue
		}
		if (source === 'changed') {
			leaveWindowForAWhile([entry])
			logger(Colors.red(`[validatorClRewardPayout] ALERT source_withdrawal_changed block=${entry.blockNumber}: it is not in its block as it was queued; row held eventKey=${key}`))
			continue
		}
		const resolution = await resolveGuardianRow(validatorIndex, entry.blockNumber)
		if (resolution.kind === 'unknown') {
			logger(Colors.yellow(`[validatorClRewardPayout] guardian store unknown (${resolution.reason}); not signed this round eventKey=${key}`))
			continue
		}
		if (resolution.kind !== 'bound' || resolution.guardianId !== entry.guardianId) {
			leaveWindowForAWhile([entry])
			logger(Colors.red(`[validatorClRewardPayout] ALERT guardian_binding_changed validator=${validatorIndex}: the store no longer binds this row to its guardian; row held eventKey=${key}`))
			continue
		}
		let current: string
		try {
			current = String(await contract.guardianIdBeneficiary!(entry.guardianId))
		} catch {
			logger(Colors.yellow(`[validatorClRewardPayout] chain beneficiary read failed; not signed this round eventKey=${key}`))
			continue
		}
		let beneficiary = resolution.beneficiary
		if (current.toLowerCase() !== beneficiary.toLowerCase()) {
			// The store can lag a beneficiary change that emitted no event. Refresh this guardian (targeted, atomic) and judge again.
			// No library to refresh from: the row is held as before. A refresh read failure: wait, sign nothing this round.
			const refreshed = await refreshGuardianForPayee(entry.guardianId)
			if (!refreshed.ok && refreshed.reason !== 'guardian_library_not_ready') {
				logger(Colors.yellow(`[validatorClRewardPayout] guardian refresh failed (${refreshed.reason}); waiting, not signed this round eventKey=${key}`))
				continue
			}
			const again = refreshed.ok ? await resolveGuardianRow(validatorIndex, entry.blockNumber) : resolution
			if (again.kind !== 'bound' || again.guardianId !== entry.guardianId || again.beneficiary.toLowerCase() !== current.toLowerCase()) {
				leaveWindowForAWhile([entry])
				logger(Colors.red(`[validatorClRewardPayout] ALERT beneficiary_mismatch guardian=${entry.guardianId}: the chain and the store disagree; row held eventKey=${key}`))
				continue
			}
			beneficiary = again.beneficiary
		}
		kept.push({ ...entry, expectedBeneficiary: ethers.getAddress(beneficiary) })
	}
	return kept
}

/** Judging passes so far (one per flush tick). A held row is asked again once the pass counter reaches its mark. */
let judgingPass = 0
const UNDECIDED_RETRY_PASSES = 20
/** Unknown-class parked rows at or above this count raise an ALERT on every tick (data problem). Rows are never dropped. */
const UNRESOLVED_ALERT_ROWS = 1000
/** validUnbound-class rows (no default guardian configured, the expected backlog) alert only past these bounds (R33, suggested). */
const UNRESOLVED_VALID_UNBOUND_ALERT_ROWS = 50_000
const UNRESOLVED_VALID_UNBOUND_ALERT_BYTES = 16 * 1024 * 1024
let unresolvedSummary: { total: number; unknown: number; validUnbound: number; bytes: number; reasons: Record<string, number> } = {
	total: 0,
	unknown: 0,
	validUnbound: 0,
	bytes: 0,
	reasons: {},
}

/** Keys that already have a home in the ledger: pending, any settle intent, and explicit holds. A parked row with a home is never parked. */
function homeKeySet(state: DualCursorState): Set<string> {
	const homes = new Set<string>()
	for (const p of state.pending) homes.add(p.eventKey.toLowerCase())
	for (const i of state.settleIntents) for (const k of i.eventKeys) homes.add(k.toLowerCase())
	for (const k of explicitHoldSets(state).all) homes.add(k)
	// v3: rows moved to the exceptions ledger (explicit hold, overcap, parked) already have a home.
	// A parked row is a mirror: its owner is the unresolved sidecar, which promotes it. Other exception reasons are homes.
	for (const row of state.exceptions ?? []) if (row.reason !== 'parked') homes.add(row.eventKey.toLowerCase())
	return homes
}

/**
 * Keys that are still owed a payment decision: pending, keys of open intents, explicit holds and exceptions.
 * Settled (confirmed or failed) intents are not homes: their sidecar rows wait for the on-chain check to tombstone them.
 */
function openHomeKeySet(state: DualCursorState): Set<string> {
	const homes = new Set<string>()
	for (const p of state.pending) homes.add(p.eventKey.toLowerCase())
	for (const i of state.settleIntents) if (OPEN_INTENT_STATUSES.has(i.status)) for (const k of i.eventKeys) homes.add(k.toLowerCase())
	for (const k of explicitHoldSets(state).all) homes.add(k)
	// A parked row is a mirror: its owner is the unresolved sidecar, which promotes it. Other exception reasons are homes.
	for (const row of state.exceptions ?? []) if (row.reason !== 'parked') homes.add(row.eventKey.toLowerCase())
	return homes
}

let unresolvedSidecarCache: { file: string; sidecar: UnresolvedSidecar } | null = null

/** The sidecar beside the current ledger file, opened once per file. Its load drops rows that already have a home. */
function sidecarForState(): UnresolvedSidecar {
	const file = unresolvedSidecarPath(resolveStateFile())
	if (unresolvedSidecarCache?.file === file) return unresolvedSidecarCache.sidecar
	const homes = homeKeySet(peekLatestState())
	const { sidecar, report } = UnresolvedSidecar.open(file, (k) => homes.has(k))
	unresolvedSidecarCache = { file, sidecar }
	if (report.tornBytes || report.duplicates || report.deduped || report.staleTemps.length) {
		logger(
			Colors.yellow(
				`[validatorClRewardPayout] unresolved sidecar loaded file=${file} tornBytes=${report.tornBytes} duplicates=${report.duplicates} deduped=${report.deduped} staleTemps=${report.staleTemps.length}`
			)
		)
	}
	return sidecar
}

/** Parked rows are durable in the sidecar before the cursor that depends on them is written (fsync inside park). */
function parkRows(rows: readonly UnresolvedRowJson[]): void {
	if (!rows.length) return
	const homes = homeKeySet(peekLatestState())
	sidecarForState().park(rows, (k) => homes.has(k))
}

/** Parked rows, read from the sidecar, for ops status and tests. */
export function peekUnresolvedRows(): UnresolvedRowJson[] {
	const sidecar = sidecarForState()
	return sidecar.keys().map((k) => sidecar.readRow(k) as UnresolvedRowJson)
}

/** Operator wording for a parked reason. The stored token is unchanged; only the log and status text read differently. */
function parkedReasonWording(reason: string): string {
	if (reason === 'validUnbound:unregistered_gid0') return 'validUnbound: awaiting default Guardian G_d (not configured)'
	return reason
}

/** Count and reason breakdown of the parked rows, logged on every tick, with the two threshold classes. */
function reportUnresolvedMetrics(sidecar: UnresolvedSidecar): void {
	const c = sidecar.counts()
	const reasons: Record<string, number> = {}
	for (const [reason, n] of Object.entries(c.byReason)) reasons[parkedReasonWording(reason)] = n
	unresolvedSummary = { total: c.total, unknown: c.unknown, validUnbound: c.validUnbound, bytes: c.bytes, reasons }
	logger(
		Colors.cyan(
			`[validatorClRewardPayout] unresolved total=${c.total} unknown=${c.unknown} validUnbound=${c.validUnbound} bytes=${c.bytes} reasons=${JSON.stringify(reasons)}`
		)
	)
	if (c.unknown >= UNRESOLVED_ALERT_ROWS) {
		logger(
			Colors.red(
				`[validatorClRewardPayout] ALERT unresolved_rows_over_threshold total=${c.unknown} threshold=${UNRESOLVED_ALERT_ROWS} class=unknown reasons=${JSON.stringify(reasons)}: data problem (library gap, read failure or missing index); parked rows are kept, none is paid`
			)
		)
	}
	if (c.validUnbound >= UNRESOLVED_VALID_UNBOUND_ALERT_ROWS || c.bytes >= UNRESOLVED_VALID_UNBOUND_ALERT_BYTES) {
		logger(
			Colors.red(
				`[validatorClRewardPayout] ALERT unresolved_validunbound_over_threshold rows=${c.validUnbound} bytes=${c.bytes} thresholdRows=${UNRESOLVED_VALID_UNBOUND_ALERT_ROWS} thresholdBytes=${UNRESOLVED_VALID_UNBOUND_ALERT_BYTES}: waiting for the default Guardian G_d (not configured); parked, not paid`
			)
		)
	}
}

/** Process-level view of the parked rows for ops status. */
export function unresolvedMetricsStatus(): {
	total: number
	unknown: number
	validUnbound: number
	bytes: number
	reasons: Record<string, number>
	alertThreshold: number
	validUnboundAlertRows: number
	validUnboundAlertBytes: number
} {
	return {
		total: unresolvedSummary.total,
		unknown: unresolvedSummary.unknown,
		validUnbound: unresolvedSummary.validUnbound,
		bytes: unresolvedSummary.bytes,
		reasons: { ...unresolvedSummary.reasons },
		alertThreshold: UNRESOLVED_ALERT_ROWS,
		validUnboundAlertRows: UNRESOLVED_VALID_UNBOUND_ALERT_ROWS,
		validUnboundAlertBytes: UNRESOLVED_VALID_UNBOUND_ALERT_BYTES,
	}
}

/**
 * Every parked row is re-classified on every tick (r2.6 §8.7). Bound active → payment array;
 * pool / project_wallet → memory lanes; ignore → ignore sidecar; retry → stay parked.
 * Consumed-on-chain rows are tombstoned. No per-tick row cap.
 */
async function promoteUnresolved(readContract: ethers.Contract): Promise<void> {
	judgingPass++
	const sidecar = sidecarForState()
	reportUnresolvedMetrics(sidecar)
	if (sidecar.counts().total === 0) return
	const store = guardianStoreForResolution()
	if (!store) return
	const projectHashes = projectPubkeyHashSet()
	const homes = openHomeKeySet(peekLatestState())
	const moved: PendingEntryJson[] = []
	const laneBlocked = laneBlockedKeySet(peekLatestState())
	const leavingKeys: string[] = []
	const consumed: string[] = []
	const nowMs = Date.now()
	for (const key of sidecar.keys()) {
		const loc = sidecar.locator(key)
		if (!loc || !Number.isSafeInteger(loc.validatorIndex) || loc.validatorIndex < 0) continue
		if (homes.has(key.toLowerCase())) continue
		let used: unknown
		try {
			used = await readContract.consumedRewardEventKey!(key)
		} catch {
			continue
		}
		if (typeof used !== 'boolean') continue
		if (used) {
			consumed.push(key)
			leavingKeys.push(key)
			continue
		}
		const r = sidecar.readRow(key)
		const amountWei = BigInt(r.amount)
		const { resolution, binding } = store.resolveWithBinding(loc.validatorIndex, loc.blockNumber)
		const rowPubkeyHash = binding?.pubkeyHash ? binding.pubkeyHash.toLowerCase() : null
		const inProjectList = rowPubkeyHash !== null && projectHashes.has(rowPubkeyHash)
		const chain = resolution.kind === 'bound' ? await readNodeChain(readContract, resolution.guardianId) : null
		const lane = classifyClPay({ resolution, rowPubkeyHash, inProjectList, chain, amountWei })
		if (lane.lane === 'bound') {
			clearIgnoreIfPresent(key)
			poolLaneQueue.delete(key.toLowerCase())
			projectLaneQueue.delete(key.toLowerCase())
			moved.push({
				guardianId: String(lane.guardianId),
				amount: r.amount,
				eventKey: key,
				blockNumber: r.blockNumber,
				withdrawalIndex: r.withdrawalIndex,
				scanLine: r.scanLine,
			})
			leavingKeys.push(key)
			continue
		}
		if (lane.lane === 'pool' || lane.lane === 'project_wallet') {
			clearIgnoreIfPresent(key)
			enqueueLaneRow(lane.lane, {
				eventKey: key,
				amount: amountWei,
				blockNumber: r.blockNumber,
				withdrawalIndex: r.withdrawalIndex,
				validatorIndex: loc.validatorIndex,
				scanLine: r.scanLine,
				enqueuedAtMs: nowMs,
			}, laneBlocked)
			leavingKeys.push(key)
			continue
		}
		if (lane.lane === 'ignore') {
			applyIgnoreMark({
				eventKey: key,
				blockNumber: r.blockNumber,
				withdrawalIndex: r.withdrawalIndex,
				validatorIndex: loc.validatorIndex,
				amount: r.amount,
				reason: lane.reason,
				scanLine: r.scanLine,
			})
			leavingKeys.push(key)
			continue
		}
		// retry: stay parked
	}
	if (moved.length || leavingKeys.length) {
		const leaving = new Set(leavingKeys.map((k) => k.toLowerCase()))
		if (moved.length) {
			await mutateState((s) => {
				const present = new Set(s.pending.map((p) => p.eventKey.toLowerCase()))
				const pending = [...s.pending, ...moved.filter((p) => !present.has(p.eventKey.toLowerCase()))]
				const exceptions = (s.exceptions ?? []).filter((e) => e.reason !== 'parked' || !leaving.has(e.eventKey.toLowerCase()))
				return { ...s, pending, exceptions }
			})
		} else if (leaving.size) {
			await mutateState((s) => {
				const exceptions = (s.exceptions ?? []).filter((e) => e.reason !== 'parked' || !leaving.has(e.eventKey.toLowerCase()))
				return exceptions === s.exceptions ? s : { ...s, exceptions }
			})
		}
	}
	if (moved.length) logger(Colors.cyan(`[validatorClRewardPayout] unresolved rows bound and queued=${moved.length}`))
	const laneLeft = leavingKeys.filter((k) => !moved.some((m) => m.eventKey.toLowerCase() === k.toLowerCase()) && !consumed.includes(k))
	if (laneLeft.length) {
		sidecar.tombstone(laneLeft, 'promoted_to_lane_or_ignore')
		logger(Colors.cyan(`[validatorClRewardPayout] unresolved rows promoted to lane/ignore=${laneLeft.length}`))
	}
	if (consumed.length) {
		sidecar.tombstone(consumed, 'consumed_on_chain')
		logger(Colors.yellow(`[validatorClRewardPayout] unresolved rows already consumed on chain, not queued: ${consumed.length}`))
	}
	sidecar.compactIfWorthwhile()
}

// @qa-begin
/** Test builds only: the earlier resolution, for tests that are not about the judgement. */
async function standInEntries(contract: ethers.Contract, proxyLower: string, blockNumber: number, block: RpcBlock, scanLine: ScanLine): Promise<PayoutEntry[]> {
	const entries: PayoutEntry[] = []
	for (const w of block.withdrawals ?? []) {
		if (String(w.address ?? '').toLowerCase() !== proxyLower || BigInt(String(w.amount ?? '0')) <= 0n) continue
		const res = await fetch(`${resolveBeaconRestUrl()}/eth/v1/beacon/states/head/validators/${Number(w.validatorIndex)}`, { signal: AbortSignal.timeout(20_000) })
		const pk = res.ok ? ((await res.json()) as { data?: { validator?: { pubkey?: string } } })?.data?.validator?.pubkey : undefined
		if (!pk) continue
		const guardianId = BigInt(await contract.getNodeByValidatorPubkeyHash!(ethers.keccak256(pk)))
		if (guardianId <= 0n || String(await contract.guardianIdBeneficiary!(guardianId)) === ethers.ZeroAddress) continue
		const withdrawalIndex = Number(w.index)
		entries.push({ guardianId, amount: BigInt(String(w.amount)) * 1_000_000_000n, eventKey: withdrawalEventKey(blockNumber, withdrawalIndex).toLowerCase(), blockNumber, withdrawalIndex, scanLine, enqueuedAtMs: Date.now() })
	}
	return entries
}
// @qa-end

type StrictReceiptStatus = 0 | 1
const BLOCK_HASH_RE = /^0x[0-9a-f]{64}$/i
type FinalizedReceiptEvidence = { status: StrictReceiptStatus; blockNumber: number; blockHash: string }

async function getFinalizedReceiptEvidence(
	provider: ethers.JsonRpcProvider,
	receipt: ethers.TransactionReceipt,
	expectedHash: string,
	expectedTo: string
): Promise<FinalizedReceiptEvidence | null> {
	if (receipt.status !== 0 && receipt.status !== 1) return null
	if (!Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0 || typeof receipt.blockHash !== 'string' || !BLOCK_HASH_RE.test(receipt.blockHash)) return null
	if (typeof receipt.hash !== 'string' || !BLOCK_HASH_RE.test(receipt.hash) || receipt.hash.toLowerCase() !== expectedHash.toLowerCase()) return null
	if (typeof receipt.to !== 'string' || receipt.to.toLowerCase() !== expectedTo.toLowerCase()) return null
	try {
		const [finalized, canonical] = await Promise.all([
			provider.getBlock('finalized'),
			provider.getBlock(receipt.blockNumber),
		])
		if (!finalized || !canonical || !Number.isSafeInteger(finalized.number) || !Number.isSafeInteger(canonical.number) || finalized.number < receipt.blockNumber || canonical.number !== receipt.blockNumber) return null
		if (!canonical.hash || !BLOCK_HASH_RE.test(canonical.hash) || canonical.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) return null
		return { status: receipt.status, blockNumber: receipt.blockNumber, blockHash: receipt.blockHash.toLowerCase() }
	} catch {
		return null
	}
}

async function intentConsumedAtFinalizedBlock(
	provider: ethers.JsonRpcProvider,
	to: string,
	eventKeys: string[],
	blockNumber: number,
	blockHash: string
): Promise<'consumed' | 'open' | 'partial' | 'unknown'> {
	if (!eventKeys.length) return 'unknown'
	try {
		const [headBefore, canonicalBefore] = await Promise.all([
			provider.getBlock('finalized'),
			provider.getBlock(blockNumber),
		])
		if (!headBefore || !Number.isSafeInteger(headBefore.number) || headBefore.number < blockNumber || !canonicalBefore || !Number.isSafeInteger(canonicalBefore.number) || canonicalBefore.number !== blockNumber || !canonicalBefore.hash || !BLOCK_HASH_RE.test(canonicalBefore.hash) || canonicalBefore.hash.toLowerCase() !== blockHash.toLowerCase()) return 'unknown'
		const contract = makeReadContract(to, provider)
		let allConsumed = true
		let anyConsumed = false
		for (const key of eventKeys) {
			const raw: unknown = await contract.consumedRewardEventKey!(key, { blockTag: blockNumber })
			if (typeof raw !== 'boolean') return 'unknown'
			if (raw) anyConsumed = true
			else allConsumed = false
		}
		const [headAfter, canonicalAfter] = await Promise.all([
			provider.getBlock('finalized'),
			provider.getBlock(blockNumber),
		])
		if (!headAfter || !Number.isSafeInteger(headAfter.number) || headAfter.number < blockNumber || !canonicalAfter || !Number.isSafeInteger(canonicalAfter.number) || canonicalAfter.number !== blockNumber || !canonicalAfter.hash || !BLOCK_HASH_RE.test(canonicalAfter.hash) || canonicalAfter.hash.toLowerCase() !== blockHash.toLowerCase()) return 'unknown'
		if (allConsumed) return 'consumed'
		return anyConsumed ? 'partial' : 'open'
	} catch {
		return 'unknown'
	}
}

async function intentConsumedOnChain(
	provider: ethers.JsonRpcProvider,
	to: string,
	eventKeys: string[]
): Promise<'consumed' | 'open' | 'partial' | 'unknown'> {
	try {
		const finalized = await provider.getBlock('finalized')
		if (!finalized?.hash || !BLOCK_HASH_RE.test(finalized.hash) || !Number.isSafeInteger(finalized.number) || finalized.number < 0) return 'unknown'
		return intentConsumedAtFinalizedBlock(provider, to, eventKeys, finalized.number, finalized.hash)
	} catch {
		return 'unknown'
	}
}

class ReceiptQueryUnknownError extends Error {
	constructor(cause: unknown) { super('receipt query failed', { cause }); this.name = 'ReceiptQueryUnknownError' }
}

async function waitForSignerReceipt(
	provider: ethers.JsonRpcProvider,
	hash: string,
	timeoutMs: number
): Promise<ethers.TransactionReceipt> {
	const started = Date.now()
	while (Date.now() - started < timeoutMs) {
		let receipt: ethers.TransactionReceipt | null
		try {
			receipt = await provider.getTransactionReceipt(hash)
		} catch (error) {
			throw new ReceiptQueryUnknownError(error)
		}
		if (receipt) return receipt
		await new Promise((resolve) => setTimeout(resolve, 1_500))
	}
	throw new Error(`signer tx receipt timed out hash=${hash}`)
}

/**
 * Per-batch pre-sign check (replaces the former whole-queue serial sweep).
 * Only the keys of the batch about to be signed are read. A read that throws is
 * UNKNOWN: the key is never treated as unconsumed, is not signed this tick, and stays pending.
 * The on-chain consumedRewardEventKey guard in ValidatorDepositRedeemRewardLib is unchanged.
 */
export async function checkBatchUnconsumed(
	readContract: ethers.Contract,
	entries: PayoutEntry[]
): Promise<{ payable: PayoutEntry[]; consumed: PayoutEntry[]; unknown: PayoutEntry[] }> {
	const payable: PayoutEntry[] = []
	const consumed: PayoutEntry[] = []
	const unknown: PayoutEntry[] = []
	for (const e of entries) {
		let raw: unknown
		try {
			raw = await readContract.consumedRewardEventKey!(e.eventKey)
		} catch {
			unknown.push(e)
			continue
		}
		// Only a real boolean may enter the consumed / unconsumed branches (R4 B3).
		if (typeof raw !== 'boolean') {
			unknown.push(e)
			continue
		}
		if (raw) consumed.push(e)
		else payable.push(e)
	}
	return { payable, consumed, unknown }
}

/**
 * Flush gate: only a key proven consumed at one stable canonical finalized block may be removed.
 * A latest=true/finalized=false disagreement is UNKNOWN and is never signed this tick.
 */
async function checkBatchUnconsumedFinalized(
	provider: ethers.JsonRpcProvider,
	readContract: ethers.Contract,
	entries: PayoutEntry[]
): Promise<{ payable: PayoutEntry[]; consumed: PayoutEntry[]; unknown: PayoutEntry[] }> {
	const payable: PayoutEntry[] = []
	const consumed: PayoutEntry[] = []
	const unknown: PayoutEntry[] = []
	if (!entries.length) return { payable, consumed, unknown }
	let finalized: ethers.Block | null
	let canonical: ethers.Block | null
	try {
	finalized = await provider.getBlock('finalized')
	canonical = finalized && Number.isSafeInteger(finalized.number) ? await provider.getBlock(finalized.number) : null
	} catch {
		return { payable, consumed, unknown: [...entries] }
	}
	if (!finalized || !canonical || !Number.isSafeInteger(finalized.number) || finalized.number < 0 || canonical.number !== finalized.number || !finalized.hash || !canonical.hash || !BLOCK_HASH_RE.test(finalized.hash) || !BLOCK_HASH_RE.test(canonical.hash) || canonical.hash.toLowerCase() !== finalized.hash.toLowerCase()) {
		return { payable, consumed, unknown: [...entries] }
	}
	const blockNumber = finalized.number
	const blockHash = finalized.hash.toLowerCase()
	for (const entry of entries) {
		let latestRaw: unknown
		let finalizedRaw: unknown
		try {
			latestRaw = await readContract.consumedRewardEventKey!(entry.eventKey)
			finalizedRaw = await readContract.consumedRewardEventKey!(entry.eventKey, { blockTag: blockNumber })
		} catch {
			unknown.push(entry)
			continue
		}
		if (typeof latestRaw !== 'boolean' || typeof finalizedRaw !== 'boolean') {
			unknown.push(entry)
			continue
		}
		if (latestRaw !== finalizedRaw) {
			unknown.push(entry)
			continue
		}
		if (finalizedRaw) {
			consumed.push(entry)
			continue
		}
		if (latestRaw) {
			unknown.push(entry)
			continue
		}
		payable.push(entry)
	}
	try {
		const [headAfter, canonicalAfter] = await Promise.all([provider.getBlock('finalized'), provider.getBlock(blockNumber)])
		if (!headAfter || !Number.isSafeInteger(headAfter.number) || headAfter.number < blockNumber || !canonicalAfter || canonicalAfter.number !== blockNumber || !canonicalAfter.hash || !BLOCK_HASH_RE.test(canonicalAfter.hash) || canonicalAfter.hash.toLowerCase() !== blockHash) {
			return { payable: [], consumed: [], unknown: [...entries] }
		}
	} catch {
		return { payable: [], consumed: [], unknown: [...entries] }
	}
	return { payable, consumed, unknown }
}

type SubmitOutcome =
	| 'ok'
	| 'accepted'
	| 'dry_run_no_send'
	| 'needs_split'
	| 'gas_cap_held'
	| 'failed'
	| 'uncertain'
	| 'amount_blocked'
	| 'estimate_failed'
	| 'signer_blocked'
	| 'state_conflict'
	| 'state_write_uncertain'
	| 'receipt_unknown'
	| 'reverted'
	| 'signer_refused_retry'
	| 'source_not_current'

/**
 * Pending rows that belong to the intent, judged against the intent's own record.
 * Returns -1 when a present row disagrees with the intent (guardian, amount or scan line); otherwise the number of rows present.
 * Absent rows are not counted as a mismatch: CL v3 keeps pending in memory only.
 */
function intentPendingMatch(state: DualCursorState, intent: SettleIntent): number {
	const wanted = new Map(intent.eventKeys.map((key, index) => [key.toLowerCase(), index]))
	let present = 0
	for (const raw of state.pending) {
		const index = wanted.get(raw.eventKey.toLowerCase())
		if (index === undefined) continue
		const entry = entryFromJson(raw)
		if (!entry || entry.guardianId !== BigInt(intent.guardianIds[index] ?? '-1') || entry.amount !== BigInt(intent.amounts[index] ?? '-1') || (entry.scanLine ?? 'historical') !== intent.scanLines[index]) return -1
		present += 1
	}
	return present
}

/** Pure: credit an intent confirmed with receipt status 1 once, and clear its pending keys. */
function creditConfirmedIntent(state: DualCursorState, intent: SettleIntent): DualCursorState {
	return removePendingKeys(markIntentConfirmed(state, intent.idempotencyKey, 1), intent.eventKeys)
}

function sameLiveIntent(live: SettleIntent | undefined, expected: SettleIntent, expectedTxHash = expected.txHash): live is SettleIntent {
	const sameStatus = live?.status === expected.status ||
		(expected.status === 'prepared' && live?.status === 'broadcast' && expectedTxHash !== undefined)
	return Boolean(live && live.status !== 'review_hold' && sameStatus && live.txHash === expectedTxHash && live.requestFingerprint === expected.requestFingerprint && live.data === expected.data && live.eventKeys.length === expected.eventKeys.length && live.eventKeys.every((key, index) => key.toLowerCase() === expected.eventKeys[index]?.toLowerCase()))
}

function stillPreparedForDispatch(state: DualCursorState, expected: SettleIntent): boolean {
	const live = state.settleIntents.find((item) => item.idempotencyKey === expected.idempotencyKey)
	return sameLiveIntent(live, expected) && live.status === 'prepared' && live.intentId === expected.intentId &&
		live.note === expected.note && live.updatedAt === expected.updatedAt
}

function readAutonomousPayment(config: VdrSignerConfig, intent: SettleIntent): Promise<ClJobObservation> {
	const identity = { paymentKey: intent.idempotencyKey, requestFingerprint: intent.requestFingerprint }
	// @qa-begin
	if (flushTestHooks.clJob) return flushTestHooks.clJob.read(identity, intent.eventKeys)
	// @qa-end
	return readClJobPayment(config.socketPath, identity, intent.eventKeys)
}

function postAutonomousPayment(config: VdrSignerConfig, payment: ClJobPayment): Promise<void> {
	// @qa-begin
	if (flushTestHooks.clJob) return flushTestHooks.clJob.send(payment)
	// @qa-end
	if (!realTransportAllowed()) throw new SyntheticSignerDispatchBlocked('CLAIM_DISPATCH_ONLY_FROM_RELEASED_RESIDENT')
	return sendClJobPayment(config, payment)
}

async function dispatchAutonomousPayment(
	config: VdrSignerConfig, intent: SettleIntent, payment: ClJobPayment, previouslyObserved: boolean
): Promise<SubmitOutcome> {
	const state = peekLatestState()
	if (stateWriteUncertain || !ownsPayment(state, intent) || !stillPreparedForDispatch(state, intent)) return 'state_conflict'
	try {
		if (!previouslyObserved) {
			assertReporterStopProjectionOpen()
			await postAutonomousPayment(config, payment)
		}
		await mutatePaymentState((latest) => markIntentBroadcast(latest, intent.idempotencyKey, undefined), intent, true)
		return 'accepted'
	} catch {
		logger(Colors.yellow(`[validatorClRewardPayout] CL job acceptance unknown; retain original key for read-only recovery idem=${intent.idempotencyKey.slice(0, 24)}…`))
		return 'uncertain'
	}
}

async function recordSignerAcknowledgement(expected: SettleIntent, hash: string): Promise<boolean> {
	let recorded = false
	await mutateState((latest) => {
		if (!paymentLaneOpen(latest)) return latest
		const next = stillPreparedForDispatch(latest, expected)
			? markIntentBroadcast(latest, expected.idempotencyKey, hash)
			: retainP4OriginalSignerAck(latest, expected, hash)
		recorded = next !== latest
		return next
	})
	return recorded
}

function hasOtherOpenOwner(state: DualCursorState, expected: SettleIntent): boolean {
	const keys = new Set(expected.eventKeys.map((key) => key.toLowerCase()))
	return state.settleIntents.some((item) => item.idempotencyKey !== expected.idempotencyKey && OPEN_INTENT_STATUSES.has(item.status) && item.eventKeys.some((key) => keys.has(key.toLowerCase())))
}

function creditCurrentIntent(state: DualCursorState, expected: SettleIntent, applied?: { value: boolean }, expectedTxHash = expected.txHash): DualCursorState {
	const live = state.settleIntents.find((item) => item.idempotencyKey === expected.idempotencyKey)
	if (!sameLiveIntent(live, expected, expectedTxHash) || hasOtherOpenOwner(state, expected)) return state
	if (!OPEN_INTENT_STATUSES.has(live.status) && live.status !== 'confirmed') return state
	// The intent's own record is the authority for the credit. Pending is memory-only in CL v3, so after a restart it is empty:
	// absence of a pending row is not a mismatch; a present row that disagrees with the intent is.
	const present = intentPendingMatch(state, expected)
	if (present < 0) return state
	if (present === 0 && live.status === 'confirmed') return state
	if (applied) applied.value = true
	return creditConfirmedIntent(state, live)
}

function markCurrentIntentReverted(state: DualCursorState, expected: SettleIntent, applied?: { value: boolean }, expectedTxHash = expected.txHash): DualCursorState {
	const live = state.settleIntents.find((item) => item.idempotencyKey === expected.idempotencyKey)
	if (!sameLiveIntent(live, expected, expectedTxHash) || hasOtherOpenOwner(state, expected) || !OPEN_INTENT_STATUSES.has(live.status)) return state
	if (applied) applied.value = true
	// Known unpaid, but its idempotency key stays taken; hold the rows so they cannot block the head of the queue.
	return holdEventKeys(markIntentConfirmed(state, live.idempotencyKey, 0), live.eventKeys)
}

/**
 * Persist settle intent BEFORE broadcast. On ACK loss, rebuild the same
 * idempotencyKey + fingerprint — never invent a new batch.
 * Every state change is its own serial merge; signer and receipt awaits run outside the queue.
 */
async function submitPayoutBatchOnchain(
	contractAddr: string,
	entries: PayoutEntry[],
	provider: ethers.JsonRpcProvider,
	readContract: ethers.Contract
): Promise<SubmitOutcome> {
	if (!entries.length) return 'ok'
	const guardianIds = entries.map((e) => e.guardianId)
	const amounts = entries.map((e) => e.amount)
	const eventKeys = entries.map((e) => e.eventKey)
	const scanLines = entries.map((e) => e.scanLine ?? 'historical') as ScanLine[]

	if (payoutDryRun()) {
		logger(
			Colors.cyan(
				`[validatorClRewardPayout] dry-run settleNodeRewards n=${entries.length} total=${ethers.formatEther(
					amounts.reduce((a, b) => a + b, 0n)
				)} CNET`
			)
		)
		return 'dry_run_no_send'
	}

	const amountGate = assertAmountCapOrAbort(entries)
	if (!amountGate.ok) {
		logger(
			Colors.red(
				`[validatorClRewardPayout] FORCE_BLOCK amount_cap_block n=${entries.length} batchSumWei=${amountGate.batchSumWei} capWei=${amountGate.capWei} — no sign/broadcast`
			)
		)
		return 'amount_blocked'
	}

	const config = resolveSignerConfig()
	if (!config) {
		logger(
			Colors.red(
				'[validatorClRewardPayout] refuse settleNodeRewards: signer socket or keyArray is not configured'
			)
		)
		return 'failed'
	}

	// The standalone regression harness retains the old estimator; a resident only creates a business job.
	let intent: SettleIntent
	let payment: ClJobPayment | undefined
	let previouslyObserved = false
	if (usesAutonomousSigner()) {
		payment = buildClJobPayment({
			keyArray: config.keyArray, to: contractAddr, guardianIds, amounts, eventKeys,
			clSourceRows: entries.map(({ blockNumber, withdrawalIndex, expectedBeneficiary }) => ({
				blockNumber, withdrawalIndex, beneficiary: expectedBeneficiary ?? ethers.ZeroAddress,
			})),
		})
		intent = prepareClJobIntent(payment, entries.map(entryToJson))
		try {
			// Positive protocol negotiation prevents an older signer from interpreting this as a legacy transaction.
			const observed = await readAutonomousPayment(config, intent)
			if (observed.settlementSelector !== GUARDED_SETTLE_SELECTOR) throw new Error('guarded CL settlement capability unavailable')
			previouslyObserved = observed.status !== 'UNKNOWN' || observed.rows.length !== 0
		} catch {
			logger(Colors.yellow('[validatorClRewardPayout] autonomous CL signer unavailable; no payment offer'))
			return 'signer_blocked'
		}
	} else {
		const gasResolve = await resolveSubmitGasLimit(readContract, guardianIds, amounts, eventKeys)
		if (!gasResolve.ok) {
			if (gasResolve.reason === 'over_cap') {
				logger(
					Colors.yellow(
						`[validatorClRewardPayout] estimateGas+20% exceeds gasLimit=${gasResolve.gasLimit} for n=${entries.length} est=${gasResolve.estimate.toString()} — will auto-split`
					)
				)
				return 'needs_split'
			}
			if (gasResolve.reason === 'missing_from') {
				logger(
					Colors.red(
						'[validatorClRewardPayout] estimateGas missing from — set CONET_VALIDATOR_CL_REWARD_PAYOUT_ESTIMATE_FROM; abort sign'
					)
				)
				return 'estimate_failed'
			}
			logger(
				Colors.red(
					`[validatorClRewardPayout] estimateGas failed (fail-closed, no cap fallback) n=${entries.length} endpoint=${claimRpcSourceLabel} reason=${gasResolve.message} — leave pending, do not sign`
				)
			)
			return 'estimate_failed'
		}
		intent = prepareSettleIntent({ to: contractAddr, guardianIds, amounts, eventKeys, gasLimit: gasResolve.gasLimit, keyArray: config.keyArray, scanLines })
	}
	// Recheck chain state after estimateGas and immediately before the serialized durable guard.
	const finalGate = await checkBatchUnconsumedFinalized(provider, readContract, entries)
	if (finalGate.consumed.length) {
		// Nothing is signed. A row the finalized chain shows consumed, and no open intent holds, is retired from pending (framework 3);
		// the check and the removal happen in one mutation, and the rows an open intent holds wait for its exact recovery.
		for (const e of finalGate.consumed) seenUsedOnChain.set(seenUsedKey(e.eventKey.toLowerCase()), cursorRollbacks)
		await retireConsumedFinalRows(finalGate.consumed.map((e) => e.eventKey))
		return 'state_conflict'
	}
	if (finalGate.unknown.length || finalGate.payable.length !== entries.length) return 'receipt_unknown'
	// Asked again here, next to the signature: since the round's reading, earlier batches may have waited for their
	// receipts and this one for the lane. Unless every row still stands, nothing is written down or signed.
	const checkedPayees = await rowsWithCurrentPayee(entries, provider, readContract, contractAddr)
	if (checkedPayees.length !== entries.length || (payment && checkedPayees.some((entry, i) =>
		entry.expectedBeneficiary?.toLowerCase() !== payment.clSourceRows[i]!.beneficiary.toLowerCase()))) return 'source_not_current'
	// Persist against the latest state after every RPC/estimate await; signer is unreachable on a conflict or uncertain commit.
	const persisted = await persistIntentBeforeSign(intent, entries)
	if (persisted === 'blocked') return 'signer_blocked'
	if (persisted === 'conflict') return 'state_conflict'
	if (persisted === 'uncertain') return 'state_write_uncertain'

	return payment
		? dispatchAutonomousPayment(config, intent, payment, previouslyObserved)
		: dispatchPersistedIntent(contractAddr, intent, entries, provider, config, amountGate)
}

/**
 * Offer one durable open intent to the signer once and book the answer. The ticket and content are fixed by the
 * intent, so offering it again can never produce a second signature.
 */
async function dispatchPersistedIntent(
	contractAddr: string,
	intent: SettleIntent,
	entries: PayoutEntry[],
	provider: ethers.JsonRpcProvider,
	config: VdrSignerConfig,
	amountGate: { batchSumWei: string; capWei: string },
	repeat = false
): Promise<SubmitOutcome> {
	const eventKeys = entries.map((e) => e.eventKey)
	// The source blocks come from the scanned rows of this batch, in calldata order (checked against the intent).
	const tx: VdrSignerTx = {
		...rebuildSignerTxFromIntent(intent, config.keyArray),
		ticketRef: claimTicketRef(intent.intentId),
		sourceBlocks: entries.map((e) => e.blockNumber),
		clSourceRows: entries.map(({ blockNumber, withdrawalIndex }) => ({ blockNumber, withdrawalIndex })),
	}

	logger(
		Colors.cyan(
			`[validatorClRewardPayout] PRE_SIGN ACCEPT eventKeys=${eventKeys.join(',')} batchSumWei=${amountGate.batchSumWei} capWei=${amountGate.capWei} n=${entries.length} sourceBlocks=${tx.sourceBlocks!.join(',')} ticket=${tx.ticketRef}`
		)
	)

	try {
		// @qa-begin
		await flushTestHooks.beforeSignerDispatch?.()
		// @qa-end
		if (stateWriteUncertain || flushRoundStopped || !stillPreparedForDispatch(peekLatestState(), intent)) return 'state_conflict'
		const { hash } = await sendSignerTx(tx)
		clearSignerBackoff()
		roundSigned = true
		if (!await recordSignerAcknowledgement(intent, hash)) {
			logger(Colors.yellow(`[validatorClRewardPayout] correlated signer ACK deferred by ledger gate tx=${hash} idem=${intent.idempotencyKey.slice(0, 24)}…`))
			return 'state_conflict'
		}
		logger(
			Colors.cyan(
				`[validatorClRewardPayout] settleNodeRewards sent via signer tx=${hash} waiting≤${resolveClaimTxWaitTimeoutMs()}ms n=${entries.length} eventKeys=${eventKeys.join(',')} idem=${intent.idempotencyKey.slice(0, 24)}…`
			)
		)
		const receipt = await waitForSignerReceipt(provider, hash, resolveClaimTxWaitTimeoutMs())
		const receiptEvidence = await getFinalizedReceiptEvidence(provider, receipt, hash, contractAddr)
		if (!receiptEvidence) return 'receipt_unknown'
		const consumed = await intentConsumedAtFinalizedBlock(provider, intent.to, intent.eventKeys, receiptEvidence.blockNumber, receiptEvidence.blockHash)
		if (receiptEvidence.status === 1 && consumed !== 'consumed') return 'receipt_unknown'
		if (receiptEvidence.status === 0 && consumed !== 'open') return 'receipt_unknown'
		const applied = { value: false }
		const settled = await mutatePaymentState((s) => receiptEvidence.status === 1 ? creditCurrentIntent(s, intent, applied, hash) : markCurrentIntentReverted(s, intent, applied, hash), intent)
		if (!settled.allowed || !applied.value) return 'state_conflict'
		if (receiptEvidence.status === 0) return 'reverted'
		logger(Colors.green(`[validatorClRewardPayout] settleNodeRewards ok tx=${hash} n=${entries.length}`))
		return 'ok'
	} catch (e: unknown) {
		if (e instanceof SyntheticSignerDispatchBlocked) {
			logger(Colors.yellow('[validatorClRewardPayout] dispatch blocked after durable commit; intent held'))
			stopFlushRound('dispatch blocked')
			return 'signer_blocked'
		}
		if (stateWriteUncertain || e instanceof StateWriteUncertainError) return 'state_write_uncertain'
		if (e instanceof ReceiptQueryUnknownError) return 'receipt_unknown'
		const reason = ((e as Error)?.message ?? String(e)).slice(0, 80)
		const blocks = entries.map((x) => x.blockNumber).join(',')
		if (realTransportAllowed() && e instanceof SignerOutcomeUnknownError && e.gasCapClosure?.paymentKey === intent.idempotencyKey &&
			e.gasCapClosure.requestFingerprint === signerRequestFingerprint(tx)) {
			if (!await closeGasRefusedIntent(intent, e.gasCapClosure.requestFingerprint)) return 'state_conflict'
			logger(Colors.yellow(`[validatorClRewardPayout] signer closed over-gas request before admission n=${entries.length}`))
			return entries.length > 1 ? 'needs_split' : 'gas_cap_held'
		}
		if (e instanceof SignerOutcomeUnknownError && e.admissionRejected &&
			entries.every((entry) => e.admissionRejected!.includes(entry.blockNumber))) {
			// Correlated refusal admits no new signer work. Keep the original intent and every old hold,
			// and continue with independently authorized source blocks.
			const note = 'signer_source_block_refused'
			const noted = await mutatePaymentState((s) => markIntentUncertain(s, intent.idempotencyKey, note), intent, true)
			if (!noted.allowed) return 'state_conflict'
			logger(Colors.yellow(`[validatorClRewardPayout] source block refused before admission sourceBlocks=${blocks}`))
			return 'source_not_current'
		}
		if (e instanceof SignerOutcomeUnknownError && e.sameRequestRetry) {
			const noted = await mutatePaymentState((s) => noteOpenIntent(s, intent.idempotencyKey, SIGNER_ADMISSION_RETRY_NOTE), intent, true)
			if (!noted.allowed) return 'state_conflict'
			roundRepeatRefused = true
			return 'signer_refused_retry'
		}
		const refusedCode = e instanceof SignerOutcomeUnknownError ? e.notSignedCode : null
		if (refusedCode !== null && TRANSIENT_NOT_SIGNED_CODES.has(refusedCode)) {
			// Nothing was signed and the reason passes: keep the intent open and offer the same ticket and content later.
			const noted = await mutatePaymentState((s) => noteOpenIntent(s, intent.idempotencyKey, `${NOT_SIGNED_RETRY_NOTE_PREFIX}${refusedCode}`), intent, true)
			if (!noted.allowed) return 'state_conflict'
			if (repeat && !SHARED_REFUSAL_CODES.has(refusedCode)) {
				// The refusal may concern this batch alone. It keeps its place and later batches get their turn; a new
				// batch that is refused too ends the round as usual.
				roundRepeatRefused = true
				logger(Colors.yellow(`[validatorClRewardPayout] repeat refused before signing, code=${refusedCode}; batch keeps waiting, later batches are not blocked idem=${intent.idempotencyKey.slice(0, 24)}…`))
			} else {
				stopFlushRound(`signer refused before signing, code=${refusedCode}; same ticket will be offered again`)
			}
			return 'signer_refused_retry'
		}
		// A final refusal is not enough to prove every ticket/key attempt was unsigned. Keep
		// that new batch open with its original idempotency key and reserve, but do not add
		// irreversible event-key holds; a future ticket-scoped proof gate may classify it.
		if (refusedCode !== null) {
			const note = `${UNVERIFIED_FINAL_REFUSAL_NOTE_PREFIX}${refusedCode}`
			const noted = await mutatePaymentState((s) => markIntentUncertain(s, intent.idempotencyKey, note), intent, true)
			if (!noted.allowed) return 'state_conflict'
			logger(Colors.yellow(`[validatorClRewardPayout] final refusal lacks ticket-scoped unsigned proof (${reason}); original batch remains open idem=${intent.idempotencyKey.slice(0, 24)}… sourceBlocks=${blocks}`))
			stopFlushRound(note)
			return 'uncertain'
		}
		// A transport/response with no correlated clNotSigned proof keeps the established
		// permanent hold behavior; its outcome may include an already-signed transaction.
		const note = 'signer_outcome_unknown'
		const candidateOffer = realTransportAllowed() && (intent.note === SIGNER_ADMISSION_OFFER_NOTE || intent.note === SIGNER_ADMISSION_RETRY_NOTE)
		const noted = await mutatePaymentState((s) => candidateOffer
			? noteOpenIntent(s, intent.idempotencyKey, SIGNER_ADMISSION_OFFER_NOTE)
			: holdEventKeys(markIntentUncertain(s, intent.idempotencyKey, note), intent.eventKeys), intent, true)
		if (!noted.allowed) return 'state_conflict'
		logger(Colors.yellow(`[validatorClRewardPayout] signer outcome unknown after invocation (${reason}); batch held idem=${intent.idempotencyKey.slice(0, 24)}… sourceBlocks=${blocks}`))
		stopFlushRound(note)
		return 'uncertain'
	}
}

/** Intents the signer refused as not signed and that no hold covers. */
function waitingNotSigned(state: DualCursorState): SettleIntent[] {
	const holds = explicitHoldSets(state).all
	return state.settleIntents.filter((i) => isRetryableRefusal(i) && !i.eventKeys.some((k) => holds.has(k.toLowerCase())))
}

/**
 * Offer one not-signed intent again, taking turns: same persisted ticket and content. Before the call its note is changed,
 * so a process that dies during the call treats the outcome as unknown after restart.
 */
async function retryRefusedIntent(
	contractAddr: string,
	provider: ethers.JsonRpcProvider,
	config: VdrSignerConfig,
	issueAllowSet: Set<string> | null
): Promise<void> {
	const state = peekLatestState()
	const turn = (i: SettleIntent): number => repeatTurns.get(i.idempotencyKey) ?? 0
	// A stable sort keeps ledger order among intents that have had no turn.
	const intent = waitingNotSigned(state)
		.filter((i) => !issueAllowSet || i.eventKeys.every((k) => issueAllowSet.has(k.toLowerCase())))
		.sort((a, b) => turn(a) - turn(b))[0]
	if (!intent) return
	// The turn is used even if a check below skips the call, so one intent cannot take every round.
	repeatTurns.set(intent.idempotencyKey, ++repeatTurnCounter)
	const pending = pendingMapFromState(state)
	const entries = intent.eventKeys.map((k) => pending.get(k.toLowerCase())).filter((e): e is PayoutEntry => Boolean(e))
	if (entries.length !== intent.eventKeys.length || !intentMatchesEntries(intent, entries)) return
	// A repeat is a new offer: every row must still be cleared for Claim under the rules in force.
	if (!intent.eventKeys.every((k) => { const row = state.pending.find((p) => p.eventKey.toLowerCase() === k.toLowerCase()); return !!row })) return
	const amountGate = assertAmountCapOrAbort(entries)
	if (!amountGate.ok) return
	const check = await checkBatchUnconsumedFinalized(provider, makeReadContract(intent.to, provider), entries)
	if (check.payable.length !== entries.length || check.consumed.length || check.unknown.length) return
	await enqueueOnchainTxWork(
		CONET_VALIDATOR_NODE_ONCHAIN_LANE,
		`settleNodeRewards retry n=${entries.length}`,
		async () => {
			// inside the lane job: a wait for the lane does not lie between this reading and the signature
			if ((await rowsWithCurrentPayee(entries, provider, makeReadContract(intent.to, provider), intent.to)).length !== entries.length) return 'source_not_current' as const
			const marked = await mutatePaymentState((s) => noteOpenIntent(s, intent.idempotencyKey, intent.note === SIGNER_ADMISSION_RETRY_NOTE ? SIGNER_ADMISSION_OFFER_NOTE : 'signer_retry_in_flight'), intent)
			if (!marked.allowed) return 'state_conflict' as const
			const live = peekLatestState().settleIntents.find((i) => i.idempotencyKey === intent.idempotencyKey)
			if (!live || live.status !== 'prepared' || (live.note !== 'signer_retry_in_flight' && live.note !== SIGNER_ADMISSION_OFFER_NOTE)) return 'state_conflict' as const
			return dispatchPersistedIntent(contractAddr, live, entries, provider, config, amountGate, true)
		},
		'[validatorClRewardPayout]'
	)
}

async function submitPayoutBatch(
	contractAddr: string,
	entries: PayoutEntry[],
	provider: ethers.JsonRpcProvider,
	readContract: ethers.Contract
): Promise<SubmitOutcome> {
	if (!entries.length) return 'ok'
	if (usesAutonomousSigner()) return submitPayoutBatchOnchain(contractAddr, entries, provider, readContract)
	const outcome = await enqueueOnchainTxWork(
		CONET_VALIDATOR_NODE_ONCHAIN_LANE,
		`settleNodeRewards n=${entries.length}`,
		async () => submitPayoutBatchOnchain(contractAddr, entries, provider, readContract),
		'[validatorClRewardPayout]'
	)
	return outcome ?? 'failed'
}

/**
 * Drop rows that alone exceed the per-block cap (reason exceeds_block_cap) out of the signer path. They stay in `pending`.
 * Does not split one row's amount.
 */
function peelIndividuallyOverCap(entries: PayoutEntry[]): { payable: PayoutEntry[]; blocked: PayoutEntry[] } {
	const capWei = CL_SOURCE_BLOCK_CAP_WEI
	const payable: PayoutEntry[] = []
	const blocked: PayoutEntry[] = []
	for (const e of entries) {
		if (e.amount > capWei) blocked.push(e)
		else payable.push(e)
	}
	return { payable, blocked }
}

/**
 * Limit each source block's contribution and the ABI entry count of a business offer.
 */
function packEntriesUnderAmountCap(entries: PayoutEntry[]): PayoutEntry[][] {
	const capWei = CL_SOURCE_BLOCK_CAP_WEI
	const maxN = resolveMaxEntriesPerTx()
	const packs: PayoutEntry[][] = []
	let cur: PayoutEntry[] = []
	const blockSums = new Map<number, bigint>()
	for (const e of entries) {
		const prior = blockSums.get(e.blockNumber) ?? 0n
		if (cur.length > 0 && (cur.length >= maxN || prior + e.amount > capWei)) {
			packs.push(cur)
			cur = []
			blockSums.clear()
		}
		cur.push(e)
		blockSums.set(e.blockNumber, (blockSums.get(e.blockNumber) ?? 0n) + e.amount)
	}
	if (cur.length) packs.push(cur)
	return packs
}

async function submitPayableBatch(
	contractAddr: string,
	entries: PayoutEntry[],
	provider: ethers.JsonRpcProvider,
	readContract: ethers.Contract
): Promise<void> {
	if (!entries.length) return

	// Defense in depth: a pack that still exceeds CAP is not signed and is not
	// amount-bisected (that would be an over-cap bypass).
	const preGate = assertAmountCapOrAbort(entries)
	if (!preGate.ok) {
		logger(
			Colors.red(
				`[validatorClRewardPayout] FORCE_BLOCK amount_cap_block (pre-sign pack) n=${entries.length} batchSumWei=${preGate.batchSumWei} capWei=${preGate.capWei} — leave pending, no broadcast`
			)
		)
		return
	}

	const outcome = await submitPayoutBatch(contractAddr, entries, provider, readContract)
	if (outcome === 'accepted') return
	if (outcome === 'ok') {
		// Status=1 receipt credit and pending removal were committed atomically with the live intent check.
		// @qa-begin
		// 1712Z Anvil mid-restart: optional abort after N successful settles.
		if (engAbortAfterSuccessfulSettles != null) {
			engSuccessfulSettles += 1
			if (engSuccessfulSettles >= engAbortAfterSuccessfulSettles) {
				throw new Error(
					`ENG_ABORT_AFTER_SUCCESSFUL_SETTLES n=${engSuccessfulSettles} limit=${engAbortAfterSuccessfulSettles}`
				)
			}
		}
		// @qa-end
		return
	}
	if (outcome === 'dry_run_no_send') {
		logger(Colors.yellow(`[validatorClRewardPayout] dry-run accepted no transaction; leave pending unchanged n=${entries.length}`))
		return
	}

	if (outcome === 'uncertain') {
		logger(
			Colors.yellow(
				`[validatorClRewardPayout] leave batch in pending (ACK uncertain); keys stay owned by the open intent, held with no resend n=${entries.length}`
			)
		)
		return
	}

	if (outcome === 'amount_blocked') {
		logger(
			Colors.red(
				`[validatorClRewardPayout] leave batch in pending after amount_cap_block; no amount auto-split n=${entries.length}`
			)
		)
		return
	}

	// 1712Z: estimate_failed must NOT auto-bisect (distinct from over_cap → needs_split).
	if (outcome === 'signer_refused_retry') return

	if (outcome === 'estimate_failed') {
		// A payee that refuses the transfer reverts the whole batch. Its rows must not hold the window every round.
		leaveWindowForAWhile(entries)
		logger(Colors.red(`[validatorClRewardPayout] ALERT batch could not be estimated; its ${entries.length} rows wait outside the window eventKeys=${entries.map((e) => e.eventKey).join(',')}`))
	}

	if (outcome === 'gas_cap_held' || outcome === 'estimate_failed' || outcome === 'signer_blocked' || outcome === 'state_conflict' || outcome === 'state_write_uncertain' || outcome === 'receipt_unknown' || outcome === 'reverted' || outcome === 'source_not_current') {
		logger(
			Colors.red(
				`[validatorClRewardPayout] leave batch in pending after ${outcome}; no auto-split n=${entries.length}`
			)
		)
		return
	}

	// Production hands the whole job to the signer and never reacts to fees or an unknown offer by creating child offers.
	if (usesAutonomousSigner()) return
	if (entries.length === 1) {
		logger(
			Colors.yellow(
				`[validatorClRewardPayout] singleton settle failed (${outcome}); leave in pending and continue (eventKey=${entries[0]!.eventKey.slice(0, 18)}…)`
			)
		)
		return
	}

	const mid = Math.max(1, Math.floor(entries.length / 2))
	const left = entries.slice(0, mid)
	const right = entries.slice(mid)
	logger(
		Colors.yellow(
			`[validatorClRewardPayout] gas/calldata auto-split n=${entries.length} → ${left.length}+${right.length} (reason=${outcome})`
		)
	)
	await submitPayoutBatchAutoSplit(contractAddr, left, provider, readContract)
	await submitPayoutBatchAutoSplit(contractAddr, right, provider, readContract)
}

async function submitPayoutBatchAutoSplit(
	contractAddr: string,
	entries: PayoutEntry[],
	provider: ethers.JsonRpcProvider,
	readContract: ethers.Contract
): Promise<void> {
	if (!entries.length) return

	// Rows alone above the block cap stay pending; the per-tick alert (alertRowsAboveSingleLimit) reports them.
	const { payable } = peelIndividuallyOverCap(entries)
	if (!payable.length) return

	const budgetWei = resolveFirstBatchBudgetWei()
	let toPack = payable
	if (budgetWei != null) {
		// Synchronous read of the latest committed state; the decision is taken before any await.
		const { selected, deferred, remainingWei } = selectEntriesUnderFirstBatchBudget(
			payable,
			peekLatestState(),
			budgetWei
		)
		if (deferred.length) {
			logger(
				Colors.magenta(
					`[validatorClRewardPayout] first_batch_budget_hold deferred=${deferred.length} selected=${selected.length} ` +
						`budgetWei=${budgetWei} remainingWei=${remainingWei} — deferred stay pending (no pool wipe)`
				)
			)
		}
		if (!selected.length) return
		toPack = selected
	}

	for (const pack of packEntriesUnderAmountCap(toPack)) {
		if (flushRoundStopped) return
		await submitPayableBatch(contractAddr, pack, provider, readContract)
	}
}

/**
 * Fetch and collect payout rows for a block range. Read-only: returns rows instead of touching state.
 * The caller merges rows through commitScanRange, which is the only path that moves a cursor.
 */
async function scanBlocksIntoPending(
	provider: ethers.JsonRpcProvider,
	readContract: ethers.Contract,
	proxyAddr: string,
	fromBlock: number,
	toBlock: number,
	scanLine: ScanLine
): Promise<{ okThrough: number | null; okThroughHash?: string; scanned: PayoutEntry[]; fetchFailed: boolean; unresolved: UnresolvedRowJson[] }> {
	const proxyLower = proxyAddr.toLowerCase()
	let okThrough: number | null = null
	let okThroughHash: string | undefined
	const scanned: PayoutEntry[] = []
	const unresolved: UnresolvedRowJson[] = []
	for (let bn = fromBlock; bn <= toBlock; bn++) {
		const block = await fetchBlockWithWithdrawals(provider, bn)
		if (!block) {
			return { okThrough, okThroughHash, scanned, fetchFailed: true, unresolved }
		}
		let entries: PayoutEntry[]
		try {
			entries = await collectPayoutEntriesForBlock(readContract, proxyLower, bn, block, scanLine, unresolved)
		} catch (e) {
			logger(Colors.yellow(`[validatorClRewardPayout] scan ${scanLine} stops before block ${bn}: ${(e as Error).message}`))
			return { okThrough, okThroughHash, scanned, fetchFailed: true, unresolved }
		}
		scanned.push(...entries)
		okThrough = bn
		okThroughHash = typeof block.hash === 'string' ? block.hash.toLowerCase() : undefined
	}
	return { okThrough, okThroughHash, scanned, fetchFailed: false, unresolved }
}

/**
 * Recover open intents after power-loss / ACK loss using persisted idempotencyKey + fingerprint.
 * Does NOT invent a new batch; rebuilds the original signer tx.
 */
/**
 * Replace/drop judgment for an intent whose txHash has no receipt (R4 B2 follow-up).
 * Provable only when the signer account's on-chain finalized nonce has moved past the tx nonce while
 * our hash still has no receipt: then another tx consumed that nonce (replacement) or ours was
 * dropped. A same-nonce tx mined elsewhere implies latest > nonce, so this single check covers both.
 * Any missing data or RPC error => 'wait'. Rebuild still requires finalized nonce advancement and intentConsumedOnChain === 'open'.
 */
export async function judgeTxReplacedOrDropped(
	provider: ethers.JsonRpcProvider,
	intent: Pick<SettleIntent, 'txHash' | 'to' | 'data'>
): Promise<'replaced_or_dropped' | 'wait'> {
	if (!intent.txHash) return 'wait'
	let tx: { hash?: string; from?: string | null; nonce?: number | null; to?: string | null; data?: string } | null
	try {
		tx = (await provider.getTransaction(intent.txHash)) as { hash?: string; from?: string | null; nonce?: number | null; to?: string | null; data?: string } | null
	} catch {
		return 'wait'
	}
	if (!tx || tx.hash?.toLowerCase() !== intent.txHash.toLowerCase() || !tx.from || typeof tx.nonce !== 'number' || !Number.isSafeInteger(tx.nonce) || tx.to?.toLowerCase() !== intent.to.toLowerCase() || tx.data?.toLowerCase() !== intent.data.toLowerCase()) return 'wait'
	let latest: number
	try {
		latest = Number(await provider.getTransactionCount(tx.from, 'finalized'))
	} catch {
		return 'wait'
	}
	if (!Number.isSafeInteger(latest)) return 'wait'
	return latest > tx.nonce ? 'replaced_or_dropped' : 'wait'
}

const intentWaitSince = new Map<string, number>()
const intentWaitAlerted = new Set<string>()

/** Record waiting time for an intent; alert once past the limit. Never resends. */
function noteIntentWaiting(intent: Pick<SettleIntent, 'idempotencyKey'>): void {
	const now = Date.now()
	const first = intentWaitSince.get(intent.idempotencyKey) ?? now
	intentWaitSince.set(intent.idempotencyKey, first)
	const limitRaw = Number(process.env.CONET_VALIDATOR_CL_INTENT_WAIT_ALERT_MS || 1_800_000)
	const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 1_800_000
	if (now - first >= limit && !intentWaitAlerted.has(intent.idempotencyKey)) {
		intentWaitAlerted.add(intent.idempotencyKey)
		logger(
			Colors.red(
				`[validatorClRewardPayout] ALERT intent still without receipt after ${Math.floor((now - first) / 1000)}s; not resending idem=${intent.idempotencyKey.slice(0, 24)}…`
			)
		)
	}
}

const intentReplaceAlerted = new Set<string>()

/** One ALERT per replaced intent (txHash without receipt, signer nonce consumed). It is never re-sent. */
function alertReplacedOnce(intent: Pick<SettleIntent, 'idempotencyKey' | 'txHash'>): void {
	if (intentReplaceAlerted.has(intent.idempotencyKey)) return
	intentReplaceAlerted.add(intent.idempotencyKey)
	logger(
		Colors.red(
			`[validatorClRewardPayout] ALERT intent replaced/dropped: txHash=${intent.txHash} has no receipt and its nonce was consumed; held for manual handling idem=${intent.idempotencyKey.slice(0, 24)}…`
		)
	)
}

/**
 * A replaced or dropped transaction (its nonce was consumed without our receipt) is held: no rebuild, no new
 * idempotencyKey, no new signature. A second signature for the same rows could pay twice; manual handling only.
 */
function holdReplacedIntent(prev: SettleIntent): void {
	noteIntentWaiting(prev)
	logger(Colors.yellow(`[validatorClRewardPayout] replaced/dropped intent held: no rebuild, no new signature idem=${prev.idempotencyKey.slice(0, 24)}…`))
}

// @qa-begin
/** Test-only evidence lease path into the same serialized durable state writer. No production evidence provider exists. */
async function applyInjectedP4Evidence(intent: SettleIntent): Promise<boolean> {
	const source = flushTestHooks.p4EvidenceProvider
	const gasLimit = intent.gasLimit
	if (!source || gasLimit === undefined) return false
	const before = peekLatestState()
	const snapshot = captureP4CommitSnapshot(before, intent)
	let lease: Awaited<ReturnType<NonNullable<FlushTestHooks['p4EvidenceProvider']>>> | null = null
	try {
		lease = await source(intent, snapshot)
		if (!lease) return false
		const rows = snapshot.pending
		const decision = classifyP4Rows(intent, rows, lease.evidence, lease.rows, lease.ledgerId)
		if (!decision.ready) {
			logger(Colors.yellow(`[validatorClRewardPayout] P-4 evidence remains unknown for target batch: ${decision.reason} idem=${intent.idempotencyKey.slice(0, 24)}…`))
			return false
		}
		const signerConfig = readVdrSignerConfig() ?? flushTestHooks.signerConfig
		if (!signerConfig) return false
		let applied = false
		await mutateState((latest) => {
			if (!paymentLaneOpen(latest)) return latest
			const next = applyP4DispositionAtomically(latest, intent, snapshot, decision, (row, reason) => {
				const hold = prepareSettleIntent({
					to: intent.to,
					guardianIds: [BigInt(row.guardianId)],
					amounts: [BigInt(row.amount)],
					eventKeys: [row.eventKey],
					gasLimit,
					keyArray: signerConfig.keyArray,
					scanLines: [row.scanLine ?? 'historical'],
				})
				hold.status = 'review_hold'
				hold.note = `review_hold:${reason.replace(/[\r\n]+/g, ' ').slice(0, 240) || 'evidence_pending'}`
				return hold
			}, (reason) => logger(Colors.yellow(`[validatorClRewardPayout] P-4 target batch remains unchanged at commit: ${reason} idem=${intent.idempotencyKey.slice(0, 24)}…`)))
			applied = next !== latest
			return next
		})
		return applied
	} finally {
		await lease?.release()
	}
}
// @qa-end

function receiptProvesClJobRow(
	receipt: ethers.TransactionReceipt, intent: SettleIntent, eventKey: string
): boolean {
	const index = intent.eventKeys.indexOf(eventKey)
	if (index < 0 || !Array.isArray(receipt.logs)) return false
	if (receipt.logs.some((log) => log.address.toLowerCase() === intent.to.toLowerCase() &&
		log.topics[0] === MISMATCH_EVENT.getEvent('NodeRewardBeneficiaryMismatch')!.topicHash && log.topics[2] === eventKey)) return false
	const matching = receipt.logs.filter((log) =>
		typeof log.address === 'string' && log.address.toLowerCase() === intent.to.toLowerCase() &&
		Array.isArray(log.topics) && log.topics[0] === SETTLED_EVENT.getEvent('NodeRewardSettled')!.topicHash && log.topics[3] === eventKey)
	if (matching.length !== 1) return false
	const log = matching[0]!
	if (log.removed || typeof log.transactionHash !== 'string' || log.transactionHash.toLowerCase() !== receipt.hash.toLowerCase() ||
		log.blockNumber !== receipt.blockNumber || typeof log.blockHash !== 'string' ||
		log.blockHash.toLowerCase() !== receipt.blockHash.toLowerCase() || log.topics.length !== 4) return false
	try {
		const decoded = SETTLED_EVENT.parseLog(log)
		return decoded !== null && decoded.args.guardianId === BigInt(intent.guardianIds[index]!) &&
			decoded.args.amount === BigInt(intent.amounts[index]!) && decoded.args.eventKey.toLowerCase() === eventKey &&
			ethers.getAddress(decoded.args.beneficiary) === ethers.getAddress(intent.clJob!.sourceRows[index]!.beneficiary)
	} catch {
		return false
	}
}

const MISMATCH_EVENT = new ethers.Interface(['event NodeRewardBeneficiaryMismatch(uint256 indexed guardianId,bytes32 indexed eventKey,address expectedBeneficiary,address actualBeneficiary)'])

function receiptProvesClJobSkip(receipt: ethers.TransactionReceipt, intent: SettleIntent, eventKey: string): boolean {
	const index = intent.eventKeys.indexOf(eventKey)
	if (index < 0 || !Array.isArray(receipt.logs)) return false
	const target = (log: ethers.Log) => typeof log.address === 'string' && log.address.toLowerCase() === intent.to.toLowerCase()
	const topic = MISMATCH_EVENT.getEvent('NodeRewardBeneficiaryMismatch')!.topicHash
	if (receipt.logs.some((log) => target(log) && log.topics[0] === SETTLED_EVENT.getEvent('NodeRewardSettled')!.topicHash && log.topics[3] === eventKey)) return false
	const valid = receipt.logs.filter((log) => target(log) && log.topics[0] === topic && log.topics[2] === eventKey)
	if (valid.length !== 1) return false
	const log = valid[0]!
	if (log.removed || log.transactionHash?.toLowerCase() !== receipt.hash.toLowerCase() || log.blockNumber !== receipt.blockNumber ||
		log.blockHash?.toLowerCase() !== receipt.blockHash.toLowerCase() || log.topics.length !== 3) return false
	try {
		const event = MISMATCH_EVENT.parseLog(log)
		const expected = ethers.getAddress(intent.clJob!.sourceRows[index]!.beneficiary)
		return event !== null && event.args.guardianId === BigInt(intent.guardianIds[index]!) &&
			ethers.getAddress(event.args.expectedBeneficiary) === expected && ethers.getAddress(event.args.actualBeneficiary) !== expected
	} catch { return false }
}

async function recoverAutonomousPayment(provider: ethers.JsonRpcProvider, intent: SettleIntent): Promise<void> {
	const config = resolveSignerConfig()
	const job = intent.clJob
	if (!config || !job) return
	let observation: ClJobObservation
	try {
		observation = await readAutonomousPayment(config, intent)
	} catch {
		noteIntentWaiting(intent)
		return
	}
	const observedKeys = new Set([...job.paidRows,...(job.skippedRows ?? [])].map((row) => row.eventKey))
	const receipts = new Map<string, { receipt: ethers.TransactionReceipt; blockNumber: number; blockHash: string } | null>()
	const evidence: ClJobPaidRow[] = []
	const skips: ClJobPaidRow[] = []
	for (const row of observation.rows) {
		const txHash = row.txHash
		if ((row.status !== 'PAID' && row.status !== 'SKIPPED') || !txHash || observedKeys.has(row.eventKey)) continue
		if (!receipts.has(txHash)) {
			try {
				const receipt = await provider.getTransactionReceipt(txHash)
				const finalized = receipt && await getFinalizedReceiptEvidence(provider, receipt, txHash, intent.to)
				receipts.set(txHash, receipt && finalized?.status === 1 ? { receipt, ...finalized } : null)
			} catch {
				receipts.set(txHash, null)
			}
		}
		const confirmed = receipts.get(txHash)
		if (!confirmed) continue
		const proof = { eventKey: row.eventKey, txHash, blockNumber: confirmed.blockNumber, blockHash: confirmed.blockHash }
		if (row.status === 'PAID' && receiptProvesClJobRow(confirmed.receipt,intent,row.eventKey)) evidence.push(proof)
		if (row.status === 'SKIPPED' && receiptProvesClJobSkip(confirmed.receipt,intent,row.eventKey)) skips.push(proof)
	}
	if (!evidence.length && !skips.length) {
		noteIntentWaiting(intent)
		return
	}
	await mutatePaymentState((state) => {
		const live = state.settleIntents.find((item) => item.idempotencyKey === intent.idempotencyKey)
		if (!sameLiveIntent(live, intent) || !OPEN_INTENT_STATUSES.has(live.status)) return state
		const otherOwners = new Set(state.settleIntents
			.filter((item) => item !== live && OPEN_INTENT_STATUSES.has(item.status))
			.flatMap((item) => item.eventKeys.map((key) => key.toLowerCase())))
		return creditClJobRows(state,live,evidence.filter((row) => !otherOwners.has(row.eventKey)),skips.filter((row) => !otherOwners.has(row.eventKey)))
	}, intent)
}

async function recoverOpenIntents(provider: ethers.JsonRpcProvider): Promise<void> {
	if (!paymentLaneOpen(peekLatestState())) return
	const open = peekLatestState().settleIntents.filter((i) => OPEN_INTENT_STATUSES.has(i.status))
	if (!open.length) return

	for (const snapshot of open) {
		// Re-read this intent from the latest state: an earlier step may already have settled it.
		const latestForGate = peekLatestState()
		const intent = latestForGate.settleIntents.find((i) => i.idempotencyKey === snapshot.idempotencyKey)
		if (!intent || !OPEN_INTENT_STATUSES.has(intent.status)) continue
		if (!paymentLaneOpen(latestForGate)) return
		// P-4 review holds await the dedicated per-row classifier. Generic ACK-lost,
		// receipt, retry, and rebuild recovery must never consume or send them.
		if (intent.status === 'review_hold') continue
		// Frozen payments (unknown outcome from before this code) are not touched at all: no credit, no status change.
		const frozen = explicitHoldSets(latestForGate).frozen
		if (intent.eventKeys.some((key) => frozen.has(key.toLowerCase()))) continue
		if (intent.clJob) {
			await recoverAutonomousPayment(provider, intent)
			continue
		}
		// @qa-begin
		// Only the local harness currently has a complete test evidence lease.
		if (isP4ObservationTarget(intent) && await applyInjectedP4Evidence(intent)) continue
		// @qa-end

		// Only a present pending row that disagrees with the intent holds here. Absent rows (memory-only pending after a restart)
		// fall through to the on-chain ACK-lost check below, which credits, holds on unknown or partial, or resumes the normal path.
		if (intent.status === 'prepared' && intentPendingMatch(peekLatestState(), intent) < 0) {
			// A prepared write may have reached the signer before its status update; partial pending mismatch is never auto-dropped.
			const onChainPrep = await intentConsumedOnChain(provider, intent.to, intent.eventKeys)
			if (onChainPrep === 'unknown' || onChainPrep === 'partial') {
				logger(Colors.yellow(`[validatorClRewardPayout] prepared intent on-chain status unknown; hold (no resend, no drop) idem=${intent.idempotencyKey.slice(0, 24)}…`))
				continue
			}
			if (onChainPrep === 'consumed') {
				const applied = { value: false }
				const credited = await mutatePaymentState((s) => creditCurrentIntent(s, intent, applied), intent)
				logger(Colors[credited.allowed && applied.value ? 'green' : 'yellow'](`[validatorClRewardPayout] prepared intent ${credited.allowed && applied.value ? 'credited from finalized chain state' : 'credit held: live record changed or permit closed'} idem=${intent.idempotencyKey.slice(0, 24)}…`))
				continue
			}
			logger(Colors.yellow(`[validatorClRewardPayout] prepared intent pending row conflicts with the intent; hold, do not drop/re-sign idem=${intent.idempotencyKey.slice(0, 24)}…`))
			continue
		}

		if (intent.txHash) {
			let receipt: ethers.TransactionReceipt | null
			try {
				receipt = await provider.getTransactionReceipt(intent.txHash)
			} catch {
				noteIntentWaiting(intent)
				logger(Colors.yellow(`[validatorClRewardPayout] receipt query failed; hold (no rebuild) idem=${intent.idempotencyKey.slice(0, 24)}…`))
				continue
			}
			if (receipt) {
				const receiptEvidence = await getFinalizedReceiptEvidence(provider, receipt, intent.txHash, intent.to)
				if (!receiptEvidence) {
					noteIntentWaiting(intent)
					logger(Colors.yellow(`[validatorClRewardPayout] receipt status/finality unknown; hold (no rebuild) idem=${intent.idempotencyKey.slice(0, 24)}…`))
					continue
				}
				const consumed = await intentConsumedAtFinalizedBlock(provider, intent.to, intent.eventKeys, receiptEvidence.blockNumber, receiptEvidence.blockHash)
				if ((receiptEvidence.status === 1 && consumed !== 'consumed') || (receiptEvidence.status === 0 && consumed !== 'open')) {
					noteIntentWaiting(intent)
					logger(Colors.yellow(`[validatorClRewardPayout] receipt/event state inconsistent or unknown; hold idem=${intent.idempotencyKey.slice(0, 24)}…`))
					continue
				}
				const applied = { value: false }
				const recovered = await mutatePaymentState((s) => receiptEvidence.status === 1 ? creditCurrentIntent(s, intent, applied) : markCurrentIntentReverted(s, intent, applied), intent)
				logger(Colors[recovered.allowed && applied.value ? 'green' : 'yellow'](`[validatorClRewardPayout] ${recovered.allowed && applied.value ? 'recovered intent' : 'receipt credit held: live record changed or permit closed'} via finalized receipt status=${receiptEvidence.status} idem=${intent.idempotencyKey.slice(0, 24)}…`))
				continue
			}
			// No receipt was returned; replacement logic below additionally requires finalized nonce advancement.
			const verdict = await judgeTxReplacedOrDropped(provider, intent)
			if (verdict !== 'replaced_or_dropped') {
				noteIntentWaiting(intent)
				logger(Colors.yellow(`[validatorClRewardPayout] intent txHash has no receipt; wait (no rebuild, no resend) idem=${intent.idempotencyKey.slice(0, 24)}…`))
				continue
			}
			alertReplacedOnce(intent)
			const onChainR = await intentConsumedOnChain(provider, intent.to, intent.eventKeys)
			if (onChainR === 'unknown' || onChainR === 'partial') {
				logger(Colors.yellow(`[validatorClRewardPayout] replaced intent on-chain status ${onChainR}; hold (no rebuild, no resend) idem=${intent.idempotencyKey.slice(0, 24)}…`))
				continue
			}
			if (onChainR === 'consumed') {
				const applied = { value: false }
				const credited = await mutatePaymentState((s) => creditCurrentIntent(s, intent, applied), intent)
				logger(Colors[credited.allowed && applied.value ? 'green' : 'yellow'](`[validatorClRewardPayout] replaced intent ${credited.allowed && applied.value ? 'credited from finalized chain state; no rebuild' : 'credit held: live record changed or permit closed'} idem=${intent.idempotencyKey.slice(0, 24)}…`))
				continue
			}
			holdReplacedIntent(intent)
			continue
		}

		// Chain already settled this intent (ACK lost / SIGKILL before broadcast mark) — credit once, do not resend.
		const onChainAck = await intentConsumedOnChain(provider, intent.to, intent.eventKeys)
		if (onChainAck === 'unknown' || onChainAck === 'partial') {
			logger(Colors.yellow(`[validatorClRewardPayout] ACK-lost on-chain status unknown; hold (no resend) idem=${intent.idempotencyKey.slice(0, 24)}…`))
			continue
		}
		if (onChainAck === 'consumed') {
			const applied = { value: false }
			const credited = await mutatePaymentState((s) => creditCurrentIntent(s, intent, applied), intent)
			logger(Colors[credited.allowed && applied.value ? 'green' : 'yellow'](`[validatorClRewardPayout] ACK-lost intent ${credited.allowed && applied.value ? 'credited from finalized chain state; skip resend' : 'credit held: live record changed or permit closed'} idem=${intent.idempotencyKey.slice(0, 24)}…`))
			continue
		}

		if (realTransportAllowed() && intent.status === 'prepared' && intent.note === SIGNER_ADMISSION_OFFER_NOTE &&
			!intent.eventKeys.some((key) => explicitHoldSets(latestForGate).all.has(key.toLowerCase()))) {
			const config = readVdrSignerConfig()
			if (config) {
				const tx = rebuildSignerTxFromIntent(intent, config.keyArray)
				const status = await readSignerP4Observation(config, tx, claimTicketRef(intent.intentId), 750)
				if (status === 'GAS_CAP_CLOSED' && await closeGasRefusedIntent(intent, signerRequestFingerprint(tx))) continue
				if (status === 'ADMITTED_WAITING' || status === 'PREFLIGHT_RETRY') {
					await mutatePaymentState((s) => noteOpenIntent(s, intent.idempotencyKey, SIGNER_ADMISSION_RETRY_NOTE), intent)
					continue
				}
			}
		}
		// A certified queue admission can repeat only as the original ticket and request.
		if (isRetryableRefusal(intent)) continue

		// ACK lost and no txHash in hand: the daemon cannot tell whether the signer already signed this batch, and it
		// does not rely on the signer to dedupe a repeated idempotencyKey. Resending here could sign a second tx, so
		// the intent is HELD: no send, its keys stay owned, and the on-chain check above credits it once consumed.
		// A hold that lasts past the wait limit is reported once by noteIntentWaiting (ALERT). Manual handling only.
		noteIntentWaiting(intent)
		logger(
			Colors.yellow(
				`[validatorClRewardPayout] ACK-lost intent without txHash: hold (no resend; keys stay owned) idem=${intent.idempotencyKey.slice(0, 24)}… status=${intent.status}`
			)
		)
	}
}

/**
 * One guardian library step per flush pass. Not configured (no CONET_CL_GUARDIAN_DB_FILE) means no step: rows stay unresolved.
 * A failed step is logged and pays nothing; its rows are judged against whatever the store holds (db_not_synced at worst).
 */
async function guardianStepForFlush(provider: ethers.JsonRpcProvider, vdr: string): Promise<void> {
	const file = process.env.CONET_CL_GUARDIAN_DB_FILE?.trim() ?? ''
	if (!file) return
	try {
		// @qa-begin
		if (flushTestHooks.guardianStore) return
		if (flushTestHooks.guardianLibrary) {
			await guardianLibraryStepWithKeysForTest(flushTestHooks.guardianLibrary.cfg, file, flushTestHooks.guardianLibrary.keys, logger)
			return
		}
		// @qa-end
		await guardianLibraryStep(
			{
				rpc: ethersGuardianRpc(provider),
				beacon: new HttpBeaconIndexSource(),
				vdr,
				projectPubkeysFile: defaultProjectPubkeysFile(),
				readTip: ethersFinalizedTip(provider),
			},
			file,
			logger
		)
	} catch (e) {
		logger(Colors.red(`[validatorClRewardPayout] ALERT guardian_library_step_failed: ${(e as Error).message}; nothing is paid on this pass`))
	}
}

/**
 * Ignore marks above the paid prefix B are re-judged on every pass (PM ruling 8). A row whose class changed is routed by its new
 * class; a row that stays ignored may get a new reason. Rows at or below B are never re-judged. Order (plan A): the destination
 * (pending or parked sidecar) is written first, the ignore mark is cleared after it.
 */
async function reclassifyIgnoredAboveWatermark(readContract: ethers.Contract): Promise<void> {
	const state = peekLatestState()
	if (state.version !== 3 || !state.catchupPaidThrough) return
	const paidThrough = state.catchupPaidThrough.block
	const sidecar = ignoredSidecarForState()
	const rows = sidecar.rows().filter((row) => row.blockNumber > paidThrough)
	if (!rows.length) return
	const store = guardianStoreForResolution()
	if (!store) return
	const projectHashes = projectPubkeyHashSet()
	const moved: PendingEntryJson[] = []
	const parked: UnresolvedRowJson[] = []
	const toClear: string[] = []
	const laneBlocked = laneBlockedKeySet(peekLatestState())
	const commitBlocked = commitBlockedKeySet(peekLatestState())
	const nowMs = Date.now()
	for (const row of rows) {
		const key = row.eventKey.toLowerCase()
		let used: unknown
		try {
			used = await readContract.consumedRewardEventKey!(key)
		} catch {
			continue
		}
		if (typeof used !== 'boolean') continue
		if (used) {
			toClear.push(key)
			continue
		}
		const amountWei = BigInt(row.amount)
		const { resolution, binding } = store.resolveWithBinding(row.validatorIndex, row.blockNumber)
		const rowPubkeyHash = binding?.pubkeyHash ? binding.pubkeyHash.toLowerCase() : null
		const inProjectList = rowPubkeyHash !== null && projectHashes.has(rowPubkeyHash)
		const chain = resolution.kind === 'bound' ? await readNodeChain(readContract, resolution.guardianId) : null
		const lane = classifyClPay({ resolution, rowPubkeyHash, inProjectList, chain, amountWei })
		if (lane.lane === 'ignore') {
			if (lane.reason !== row.reason) {
				try {
					sidecar.remark({ ...row, eventKey: key, reason: lane.reason })
				} catch (e) {
					logger(Colors.red(`[validatorClRewardPayout] ALERT ignored_sidecar_remark_failed: ${(e as Error).message}`))
				}
			}
			continue
		}
		if (lane.lane === 'bound') {
			// review S3: the same refusal commitScanProgressV3 applies (pending, exceptions, confirmed intents). A row already
			// credited there is not added again; its ignore mark is cleared because its home is elsewhere.
			if (commitBlocked.has(key)) {
				toClear.push(key)
				continue
			}
			moved.push({
				guardianId: String(lane.guardianId),
				amount: row.amount,
				eventKey: key,
				blockNumber: row.blockNumber,
				withdrawalIndex: row.withdrawalIndex,
				scanLine: row.scanLine,
			})
			toClear.push(key)
			continue
		}
		if (lane.lane === 'pool' || lane.lane === 'project_wallet') {
			enqueueLaneRow(lane.lane, {
				eventKey: key,
				amount: amountWei,
				blockNumber: row.blockNumber,
				withdrawalIndex: row.withdrawalIndex,
				validatorIndex: row.validatorIndex,
				scanLine: row.scanLine,
				enqueuedAtMs: nowMs,
			}, laneBlocked)
			toClear.push(key)
			continue
		}
		parked.push({
			eventKey: key,
			blockNumber: row.blockNumber,
			withdrawalIndex: row.withdrawalIndex,
			validatorIndex: row.validatorIndex,
			amount: row.amount,
			scanLine: row.scanLine,
			reason: lane.reason,
		})
		toClear.push(key)
	}
	if (moved.length) {
		await mutateState((s) => {
			const present = new Set(s.pending.map((p) => p.eventKey.toLowerCase()))
			return { ...s, pending: [...s.pending, ...moved.filter((p) => !present.has(p.eventKey.toLowerCase()))] }
		})
		logger(Colors.cyan(`[validatorClRewardPayout] ignored rows above B re-judged into the payment array=${moved.length}`))
	}
	if (parked.length) parkRows(parked)
	const cleared = toClear.filter((k) => ignoredSidecarForState().has(k))
	if (cleared.length) {
		try {
			ignoredSidecarForState().clear(cleared)
		} catch (e) {
			logger(Colors.red(`[validatorClRewardPayout] ALERT ignored_sidecar_clear_failed: ${(e as Error).message}`))
		}
	}
}

/**
 * STOP path (r2.6 §8.1): guardian sync + promote only. Never withdrawNative / settle while closed.
 */
async function syncAndPromoteWhileStopped(provider: ethers.JsonRpcProvider, readContract: ethers.Contract, contractAddr: string): Promise<void> {
	await guardianStepForFlush(provider, contractAddr)
	await promoteUnresolved(readContract)
	await reclassifyIgnoredAboveWatermark(readContract)
	refreshPayQueueCatchupGate(countPayQueue(), 'flush')
}

async function flushPendingBatches(
	provider: ethers.JsonRpcProvider,
	readContract: ethers.Contract,
	contractAddr: string
): Promise<void> {
	// Guardian sync + promote always run (even while STOP), so parked rows can enter lanes / payment array.
	if (!paymentLaneOpen(peekLatestState())) {
		await syncAndPromoteWhileStopped(provider, readContract, contractAddr)
		return
	}
	// The guardian library step comes first, so promotion and judging read a library that is as current as this pass can make it.
	await guardianStepForFlush(provider, contractAddr)
	// Promotion is bookkeeping only and pays nothing. It runs before the idle and backoff returns, so parked rows are never stuck.
	await promoteUnresolved(readContract)
	await reclassifyIgnoredAboveWatermark(readContract)
	await flushLaneQueues(provider, contractAddr)
	refreshPayQueueCatchupGate(countPayQueue(), 'flush')
	flushRoundStopped = false
	roundRepeatRefused = false
	roundSigned = false
	if (Date.now() < signerBackoffUntil) return
	if (!peekLatestState().pending.length) {
		return
	}

	// 1712Z pack-hash allowlist: out-of-list keys stay in pending unchanged (not issued).
	const allowGate = loadRuntimeAllowlistOrAbort()
	let issueAllowSet: Set<string> | null = null
	if (allowGate.gated) {
		if ('abort' in allowGate && allowGate.abort) {
			logger(
				Colors.red(
					`[validatorClRewardPayout] allowlist abort flush (${allowGate.reason}); leave all pending unchanged`
				)
			)
			return
		}
		if ('allowSet' in allowGate) {
			issueAllowSet = allowGate.allowSet
			const outOfList = [...pendingMapFromState(peekLatestState()).keys()].filter(
				(k) => !issueAllowSet!.has(k.toLowerCase())
			)
			if (outOfList.length) {
				logger(
					Colors.yellow(
						`[validatorClRewardPayout] allowlist skip issue outOfList=${outOfList.length} (retain pending); packHash=${allowGate.packHash.slice(0, 16)}…`
					)
				)
			}
		}
	}

	const autonomous = usesAutonomousSigner()
	const maxEntries = resolveMaxEntriesPerTx()
	const configured = Number(process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_SIGNER_CONCURRENCY ?? 2)
	const concurrency = realTransportAllowed()
		? (Number.isSafeInteger(configured) && configured >= 2 && configured <= 32 ? configured : 2)
		: 1
	const flushPlan = planFlushOrder(stateForFlushPlan(peekLatestState()), {
		maxEntriesPerTx: autonomous ? Math.min(maxEntries, SETTLE_ENTRY_MAX) : maxEntries,
		realtimeQuota: resolveRealtimeFlushQuota(),
		historicalFloor: resolveHistoricalFlushFloor(),
		minBatches: concurrency > 1 ? concurrency : undefined,
	})
	const recorded = peekLatestState()

	const latencyAvg =
		flushPlan.realtimeLatencyMs.length > 0
			? Math.round(flushPlan.realtimeLatencyMs.reduce((a, b) => a + b, 0) / flushPlan.realtimeLatencyMs.length)
			: 0
	logger(
		Colors.cyan(
			`[validatorClRewardPayout] flush plan rtBatches=${flushPlan.realtimeBatchCount} histBatches=${flushPlan.historicalBatchCount} ` +
				`historyProgressing=${flushPlan.historyStillProgressing ? 1 : 0} rtLatencyAvgMs=${latencyAvg} ` +
				`pending=${recorded.pending.length} histCursor=${recorded.historicalCursor} rtCursor=${recorded.realtimeCursor}`
		)
	)

	const waitingCount = waitingNotSigned(peekLatestState()).length
	if (waitingCount >= WAITING_NOT_SIGNED_ALERT) {
		logger(Colors.red(`[validatorClRewardPayout] ALERT ${waitingCount} batches are waiting after being refused before signing; check the signer (balance, limits, upstream)`))
	}
	alertRowsAboveSingleLimit(recorded)
	const retryable = !autonomous && peekLatestState().settleIntents.some(isRetryableRefusal)
	if (!flushPlan.batches.length && !retryable) return
	const signer = resolveSignerConfig()
	if (signer && !payoutDryRun() && !autonomous) {
		// Nothing is written down for a payment the signer could not take now.
		const readiness = await readSignerReadiness(signer)
		if (!readiness.ready) {
			stopFlushRound(`signer not ready: ${readiness.reason}`)
			return
		}
		if (retryable) await retryRefusedIntent(contractAddr, provider, signer, issueAllowSet)
	}

	const work = flushPlan.batches.flatMap((batchJson) => {
		const live = signableKeySet(peekLatestState())
		const batch = batchJson.flatMap((row) => {
			const entry = entryFromJson(row)
			return entry && live.has(entry.eventKey) && (!issueAllowSet || issueAllowSet.has(entry.eventKey.toLowerCase())) ? [entry] : []
		})
		return splitEntriesForOnchain(batch).flatMap(packEntriesUnderAmountCap)
	})
	const handle = async (sub: PayoutEntry[]): Promise<void> => {
		const chk = await checkBatchUnconsumedFinalized(provider, readContract, sub)
		for (const e of chk.consumed) seenUsedOnChain.set(seenUsedKey(e.eventKey.toLowerCase()), cursorRollbacks)
		if (chk.consumed.length) {
			const retired = await retireConsumedFinalRows(chk.consumed.map((e) => e.eventKey))
			logger(Colors.yellow(`[validatorClRewardPayout] batch pre-check: ${chk.consumed.length} finalized consumed; ${retired} retired from pending, the rest wait for their open intent's recovery`))
		}
		if (chk.unknown.length) logger(Colors.yellow(`[validatorClRewardPayout] batch pre-check: ${chk.unknown.length} unknown (RPC error); not signed this tick`))
		if (!chk.payable.length || flushRoundStopped) return
		const live = signableKeySet(peekLatestState())
		const payable = await rowsWithCurrentPayee(chk.payable.filter((e) => live.has(e.eventKey)), provider, readContract, contractAddr)
		if (payable.length && !flushRoundStopped) await submitPayoutBatchAutoSplit(contractAddr, payable, provider, readContract)
	}

	await dispatchClWorkWindow(work, concurrency, handle, () => flushRoundStopped)

	// A repeat was refused and nothing was signed in the whole round: wait longer, as after a stopped round.
	if (!flushRoundStopped && roundRepeatRefused && !roundSigned) extendSignerBackoff('no batch was signed this round')
}

/**
 * Merge one scanned range into the latest state (cursor advance plus new rows). Returns the count of rows newly added, or
 * null when the scan may not write: then nothing of it is written, and the range is read again.
 */
async function commitScanRange(
	line: ScanLine,
	from: number,
	okThrough: number,
	okThroughHash: string | undefined,
	scanned: PayoutEntry[],
	ticket: ScanTicket,
	unresolved: readonly UnresolvedRowJson[] = []
): Promise<number | null> {
	const inWindow = scanned.filter((e) => e.scanLine === line && e.blockNumber >= from && e.blockNumber <= okThrough)
	// A row above the per-block cap can never be signed: it goes to exceptions (reason overcap), not to pending (framework §9-1 default).
	const overCap = inWindow.filter((e) => e.amount > CL_SOURCE_BLOCK_CAP_WEI)
	const rows = inWindow.filter((e) => e.amount <= CL_SOURCE_BLOCK_CAP_WEI).map(entryToJson)
	const parked = unresolved.filter((r) => r.scanLine === line && r.blockNumber >= from && r.blockNumber <= okThrough)
	// Parked rows are written to the sidecar first, then the cursor (plan A order). The sidecar stays the promotable store.
	parkRows(parked)
	let added = 0
	await mutateState((s) => {
		const refused = scanRefusal(s, line, from - 1, ticket)
		if (refused) {
			ticket.refused = refused
			return s
		}
		const exceptionRows: ClExceptionRow[] = [
			...overCap.map((e) => ({ eventKey: e.eventKey, blockNumber: e.blockNumber, withdrawalIndex: e.withdrawalIndex, reason: 'overcap' as const })),
			...parked.map((r) => ({ eventKey: r.eventKey, blockNumber: r.blockNumber, withdrawalIndex: r.withdrawalIndex, reason: 'parked' as const })),
		]
		const recorded = recordExceptionsV3(s, exceptionRows)
		const next = commitScanProgressV3(recorded, { line, okThrough, entries: rows, okThroughHash })
		added = next.pending.length - s.pending.length
		return next
	})
	if (ticket.refused) return null
	// @qa-begin
	flushTestHooks.onScanCommit?.({ line, from, okThrough })
	// @qa-end
	return added
}


type WorkerKind = 'historical' | 'realtime' | 'flush'
const WORKER_KINDS: readonly WorkerKind[] = ['historical', 'realtime', 'flush']
/** Independent workers: historical scan line, realtime scan line, and one flush (signing) lane. */
const workerBusy: Record<WorkerKind, boolean> = { historical: false, realtime: false, flush: false }
const workerRun: Record<WorkerKind, number> = { historical: 0, realtime: 0, flush: 0 }
const workerTimers: Partial<Record<WorkerKind, ReturnType<typeof setTimeout>>> = {}

function resolveWorkerRpcTimeoutMs(): number {
	// @qa-begin
	if (flushTestHooks.workerTimeoutMs != null) return flushTestHooks.workerTimeoutMs
	// @qa-end
	return resolveClaimRpcHttpTimeoutMs()
}

/**
 * Flush job watchdog. A flush job that is still unsettled after the cap is ALERTed and counted, and the ALERT repeats
 * every cap while the job stays open. The watchdog only observes: it never releases the signing lane and never starts
 * a new job or re-signs a batch (a second signature for the same keys could pay twice). Manual handling only.
 * Default cap = 1 200 000 ms = 5 x one batch budget (flush 60 s + sign 60 s + receipt 120 s). A normal job takes seconds.
 */
const FLUSH_JOB_WATCHDOG_DEFAULT_MS = 1_200_000
type FlushJobWatch = {
	startedAt: number
	capMs: number
	alerts: number
	settled: boolean
	timer?: ReturnType<typeof setTimeout>
}
/** At most one flush job exists at a time (the flush lane), so one record is enough. */
let flushJobWatch: FlushJobWatch | null = null
/** ALERTs raised since process start (in memory; the ledger format is not changed). */
let flushWatchdogAlerts = 0

function resolveFlushJobWatchdogMs(): number {
	// @qa-begin
	if (flushTestHooks.flushJobWatchdogMs !== undefined) return flushTestHooks.flushJobWatchdogMs
	// @qa-end
	const n = Number(process.env.CONET_VALIDATOR_CL_FLUSH_JOB_WATCHDOG_MS || FLUSH_JOB_WATCHDOG_DEFAULT_MS)
	return Number.isFinite(n) && n >= 60_000 ? Math.min(86_400_000, Math.floor(n)) : FLUSH_JOB_WATCHDOG_DEFAULT_MS
}

function formatWatchMs(ms: number): string {
	return ms < 1_000 ? `${Math.floor(ms)}ms` : `${Math.floor(ms / 1_000)}s`
}

function armFlushJobWatch(w: FlushJobWatch): void {
	w.timer = setTimeout(() => {
		if (w.settled) return
		w.alerts += 1
		flushWatchdogAlerts += 1
		logger(
			Colors.red(
				`[validatorClRewardPayout] ALERT flush job unsettled for ${formatWatchMs(Date.now() - w.startedAt)} ` +
					`(cap ${formatWatchMs(w.capMs)}; alert #${w.alerts}, total ${flushWatchdogAlerts}). ` +
					'Signing lane stays busy: not released, not re-signed. Manual check required.'
			)
		)
		armFlushJobWatch(w)
	}, w.capMs)
	w.timer.unref()
}

/** Read-only status for ops and tests: ALERT count since process start, and whether a flush job is open. */
export function flushWatchdogStatus(): { alerts: number; jobOpen: boolean; jobAgeMs: number; capMs: number | null } {
	return {
		alerts: flushWatchdogAlerts,
		jobOpen: flushJobWatch !== null,
		jobAgeMs: flushJobWatch ? Date.now() - flushJobWatch.startedAt : 0,
		capMs: flushJobWatch ? flushJobWatch.capMs : null,
	}
}

/** H is fixed once per process start. A new test generation mirrors a process restart. */
let bootFixed = false
let bootFixing: Promise<boolean> | null = null
let bootGen = 0

/** Hash of the block at height `n`, or '' when the block is missing, has another height, or its hash is malformed. */
function blockHashAtHeight(block: RpcBlock | null, n: number): string {
	if (!block || typeof block.number !== 'string' || typeof block.hash !== 'string') return ''
	let height: bigint
	try {
		height = BigInt(block.number)
	} catch {
		return ''
	}
	if (height !== BigInt(n)) return ''
	const hash = block.hash.toLowerCase()
	return /^0x[0-9a-f]{64}$/.test(hash) ? hash : ''
}

/**
 * Fix H for this process start from the live confirmed block (candidate = liveHead − depth). The block number and its
 * hash come from the same block. If that block cannot be read, or reports another height, the result is UNKNOWN:
 * nothing changes and nothing falls back to the tip hash.
 */
/** Framework §4/§6 bounds (detail, chosen by the engineering seat): pending is memory-only, so scanning pauses at this queue size. */
const PENDING_SCAN_CAP = 600
/** Framework §4/§6 bounds (detail): the catch-up runs at most this many blocks ahead of the paid prefix B. */
const SCAN_LOOKAHEAD_MAX = 8192

/**
 * Framework §6, at start: the paid prefix B and each hashed follow range end must still be on the live chain. A mismatch on B
 * steps it down by 64 blocks until it matches (the one exception to B only moving forward), with an alert. A mismatched follow
 * range is dropped and is rescanned by the catch-up line. An unreadable hash is UNKNOWN: the start is deferred, nothing changes.
 */
async function verifyPaidLedgerAtStart(provider: ethers.JsonRpcProvider): Promise<boolean> {
	const floorBlock = Math.max(-1, resolveDeployBlockFloor() - 1)
	for (let step = 0; step < 1_000_000; step++) {
		const paid = peekLatestState().catchupPaidThrough
		if (!paid || paid.hash === undefined || paid.block <= floorBlock) break
		const block = await fetchBlockWithWithdrawals(provider, paid.block)
		const hash = blockHashAtHeight(block, paid.block)
		if (!hash) {
			logger(Colors.yellow(`[validatorClRewardPayout] paid prefix B=${paid.block}: hash unavailable or height mismatch; UNKNOWN, start deferred`))
			return false
		}
		if (hash === paid.hash) break
		const cut = Math.max(floorBlock, paid.block - 64)
		const cutBlock = cut >= 0 ? await fetchBlockWithWithdrawals(provider, cut) : null
		const cutHash = cut >= 0 ? blockHashAtHeight(cutBlock, cut) : ''
		if (!cutHash) {
			logger(Colors.yellow(`[validatorClRewardPayout] paid prefix step-down to ${cut}: hash unavailable or height mismatch; UNKNOWN, rollback deferred`))
			return false
		}
		await mutateState((s) => reorgRollbackV3(s, { blockNumber: cut, blockHash: cutHash }))
		logger(Colors.red(`[validatorClRewardPayout] ALERT paid prefix B=${paid.block} hash mismatch; stepped down to ${cut} hash=${cutHash.slice(0, 14)}… (audit)`))
	}
	for (const range of peekLatestState().followPaidRanges ?? []) {
		if (range.toHash === undefined) continue
		const block = await fetchBlockWithWithdrawals(provider, range.to)
		const hash = blockHashAtHeight(block, range.to)
		if (!hash) {
			logger(Colors.yellow(`[validatorClRewardPayout] follow range ${range.from}..${range.to}: hash unavailable or height mismatch; UNKNOWN, start deferred`))
			return false
		}
		if (hash === range.toHash) continue
		await mutateState((s) => ({
			...s,
			followPaidRanges: (s.followPaidRanges ?? []).filter((r) => r.from !== range.from || r.to !== range.to),
		}))
		logger(Colors.red(`[validatorClRewardPayout] ALERT follow range ${range.from}..${range.to} hash mismatch; dropped and rescanned (audit)`))
	}
	return true
}

async function fixBoundaryFromLiveHead(
	provider: ethers.JsonRpcProvider,
	liveHead: number,
	depth: number,
	gen: number
): Promise<boolean> {
	const n = Math.max(0, liveHead - depth)
	const block = await fetchBlockWithWithdrawals(provider, n)
	const hash = blockHashAtHeight(block, n)
	if (!hash) {
		logger(
			Colors.yellow(
				`[validatorClRewardPayout] A candidate ${n}: hash unavailable or height mismatch; UNKNOWN, boundary unchanged this step`
			)
		)
		return false
	}
	if (!(await verifyPaidLedgerAtStart(provider))) return false
	let held = false
	await mutateState((s) => {
		const started = startRunV3(s, { blockNumber: n, blockHash: hash })
		held = started.held
		return started.state
	})
	if (held) {
		logger(
			Colors.yellow(
				`[validatorClRewardPayout] A candidate ${n} is below the paid prefix B; held until the head moves past it (A never goes backward)`
			)
		)
		return false
	}
	const after = peekLatestState()
	if (gen === bootGen) bootFixed = true
	logger(
		Colors.cyan(
			`[validatorClRewardPayout] fixed A=${n} hash=${hash.slice(0, 14)}… B=${after.catchupPaidThrough?.block ?? 'none'} ` +
				`Sc=${after.historicalCursor} Sf=${after.realtimeCursor} depth=${depth}`
		)
	)
	return true
}


/**
 * Every scan step: (1) reorg check of the current boundary H. An unreadable block or a wrong height is UNKNOWN, never a
 * reorg. (2) Fix H once per process start, single-flight, so no line scans before H is fixed.
 * Returns false when H is not fixed yet; the step then does nothing.
 */
async function checkAndLockBoundary(provider: ethers.JsonRpcProvider, liveHead: number, depth: number): Promise<boolean> {
	const boundary = peekLatestState().boundaryH
	if (boundary) {
		const hBlock = await fetchBlockWithWithdrawals(provider, boundary.blockNumber)
		const hHash = blockHashAtHeight(hBlock, boundary.blockNumber)
		if (!hHash) {
			logger(
				Colors.yellow(
					`[validatorClRewardPayout] reorg check H=${boundary.blockNumber}: hash unavailable or height mismatch; UNKNOWN, not a reorg`
				)
			)
		} else if (hHash !== boundary.blockHash) {
			logger(
				Colors.yellow(
					`[validatorClRewardPayout] reorg vs H=${boundary.blockNumber}: stored=${boundary.blockHash.slice(0, 12)}… live=${hHash.slice(0, 12)}…`
				)
			)
			// Roll back only the boundary this mismatch was detected on; otherwise leave the latest state alone.
			// Roll back to the safe point H-1: its hash is read from the live chain now. Unreadable => UNKNOWN, no rollback.
			const cut = boundary.blockNumber - 1
			const cutBlock = cut >= 0 ? await fetchBlockWithWithdrawals(provider, cut) : null
			const cutHash = cut >= 0 ? blockHashAtHeight(cutBlock, cut) : ''
			if (!cutHash) {
				logger(
					Colors.yellow(
						`[validatorClRewardPayout] reorg safe point ${cut}: hash unavailable or height mismatch; UNKNOWN, rollback deferred`
					)
				)
			} else {
				await mutateState((s) =>
					s.boundaryH &&
					s.boundaryH.blockNumber === boundary.blockNumber &&
					s.boundaryH.blockHash === boundary.blockHash
						? reorgRollbackV3(s, { blockNumber: cut, blockHash: cutHash })
						: s
				)
				logger(
					Colors.yellow(
						`[validatorClRewardPayout] rolled back to safe point H=${cut} hash=${cutHash.slice(0, 14)}…; rows above it are rescanned`
					)
				)
			}
		}
	}
	if (bootFixed) return true
	if (!bootFixing) {
		const gen = bootGen
		bootFixing = fixBoundaryFromLiveHead(provider, liveHead, depth, gen).finally(() => {
			bootFixing = null
		})
	}
	return bootFixing
}

/** One scan step of one line. Its RPC reads run outside the queue; the result is merged as one serial commit. */
async function scanLineStep(
	kind: 'historical' | 'realtime',
	provider: ethers.JsonRpcProvider,
	readContract: ethers.Contract,
	proxyAddr: string
): Promise<void> {
	const floor = resolveDeployBlockFloor()
	const liveHead = Number(await provider.getBlockNumber())
	if (!Number.isFinite(liveHead) || liveHead < floor) return
	const depth = resolveConfirmationDepth()
	if (!(await checkAndLockBoundary(provider, liveHead, depth))) return

	// Framework §6 bounds, both checked before any read: a full pending queue stops scanning (it still never pays while STOP is
	// closed), and the catch-up never runs more than SCAN_LOOKAHEAD_MAX blocks ahead of its paid prefix B.
	const bounded = peekLatestState()
	// r2.6 §8.2: the 600 cap stops the historical scan only. The realtime scan ignores it (and the 5000 pause) and never stops;
	// it only refreshes the queue gate, so that pay_queue_realtime_over_cap can be raised (PM ruling 6).
	if (kind === 'realtime') {
		refreshPayQueueCatchupGate(countPayQueue(), 'realtime')
	} else if (bounded.pending.length >= PENDING_SCAN_CAP) {
		logger(Colors.yellow(`[validatorClRewardPayout] ${kind} scan paused: pending=${bounded.pending.length} reached cap=${PENDING_SCAN_CAP}`))
		return
	}
	// r2.6 Q pause: historical catch-up pauses when pay-queue ≥5000 and resumes only after ≤4000. The start gate is applied first.
	if (kind === 'historical') {
		applyPayQueueStartGateOnce()
		refreshPayQueueCatchupGate(countPayQueue(), 'historical-scan')
		if (payQueueCatchupPaused) {
			logger(
				Colors.yellow(
					`[validatorClRewardPayout] historical scan paused: payQueue≥${CL_PAY_QUEUE_PAUSE_ROWS} (resume≤${CL_PAY_QUEUE_RESUME_ROWS})`
				)
			)
			return
		}
	}
	if (kind === 'historical' && bounded.catchupPaidThrough && bounded.historicalCursor - bounded.catchupPaidThrough.block > SCAN_LOOKAHEAD_MAX) {
		logger(Colors.yellow(`[validatorClRewardPayout] historical scan paused: Sc=${bounded.historicalCursor} is more than ${SCAN_LOOKAHEAD_MAX} ahead of B=${bounded.catchupPaidThrough.block}`))
		return
	}

	if (ledgerSizeStatus(ledgerDiskBytes) === 'refuse_scan') {
		logger(Colors.red(`[validatorClRewardPayout] ${kind} scan refused: ledger ${ledgerDiskBytes} bytes is above ${CL_LEDGER_REFUSE_SCAN_BYTES}; compact or migrate it, the cap is not raised here`))
		return
	}
	const chunk = resolveChunkBlocks() * resolveChunksPerTick()
	const plan = planScanRangesV3(peekLatestState(), liveHead, {
		confirmationDepth: depth,
		historicalChunk: chunk,
		realtimeChunk: chunk,
	})
	// Paid ranges are jumped without a read (framework §4): the line's cursor moves to the plan's position before the window is read.
	const cursorBefore = kind === 'historical' ? peekLatestState().historicalCursor : peekLatestState().realtimeCursor
	const cursorAfter = kind === 'historical' ? plan.historicalCursor : plan.realtimeCursor
	if (cursorAfter !== cursorBefore) {
		await mutateState((s) => (kind === 'historical' ? { ...s, historicalCursor: plan.historicalCursor } : { ...s, realtimeCursor: plan.realtimeCursor }))
		// @qa-begin
		flushTestHooks.onSpanSkip?.({ from: cursorBefore + 1, to: cursorAfter })
		// @qa-end
	}

	const range = kind === 'historical' ? plan.historical : plan.realtime
	if (!range) return
	const { from, to } = range
	// Noted in the same turn as the plan, before anything is read.
	const ticket: ScanTicket = { rollbacks: cursorRollbacks }
	let written = false
	const { okThrough, okThroughHash, scanned, fetchFailed, unresolved } = await scanBlocksIntoPending(
		provider,
		readContract,
		proxyAddr,
		from,
		to,
		kind
	)
	if (okThrough != null) {
		const added = await commitScanRange(kind, from, okThrough, okThroughHash, scanned, ticket, unresolved)
		if (added === null) return noteScanDiscarded(kind, from, to, ticket.refused!)
		written = true
		if (added > 0) {
			logger(
				Colors.cyan(
					`[validatorClRewardPayout] ${kind} +${added} pending=${peekLatestState().pending.length} through ${from}..${okThrough}`
				)
			)
		}
	}
	if (written) noteScanWritten(kind)
	if (fetchFailed || okThrough == null || okThrough < to) {
		logger(
			Colors.yellow(
				`[validatorClRewardPayout] ${kind} scan stop at ${okThrough ?? from - 1}; retry next step`
			)
		)
	}
}

/**
 * Run one step of one worker under its own RPC timeout. A step that exceeds the timeout is logged as UNKNOWN
 * and released at once, so the worker retries on its next schedule; the other workers never wait for it.
 * A stale step that finishes later merges through the same serial queue, and cursors never move backward.
 */
async function runWorkerStep(kind: WorkerKind): Promise<'done' | 'busy' | 'timeout'> {
	if (reporterStopping) return 'busy'
	if (workerBusy[kind]) return 'busy'
	if (kind === 'flush') {
		const state = peekLatestState()
		scheduleRetainedP4Observation(state)
		if (!paymentLaneOpen(state)) return 'done'
	}
	workerBusy[kind] = true
	const run = ++workerRun[kind]
	// The flush job is watched from its start. The watchdog observes only (see armFlushJobWatch).
	const watch: FlushJobWatch | null =
		kind === 'flush' ? { startedAt: Date.now(), capMs: resolveFlushJobWatchdogMs(), alerts: 0, settled: false } : null
	if (watch) {
		flushJobWatch = watch
		armFlushJobWatch(watch)
	}
	const job = (async () => {
		const proxyAddr = resolveValidatorDepositRedeemAddress()
		if (!proxyAddr) {
			logger(Colors.yellow('[validatorClRewardPayout] CONET_VALIDATOR_DEPOSIT_REDEEM not configured — skip'))
			return
		}
		const provider = createClaimRpcProvider()
		await requireClaimChain(provider)
		const readContract = makeReadContract(proxyAddr, provider)
		if (kind === 'flush') {
			await recoverOpenIntents(provider)
			await flushPendingBatches(provider, readContract, proxyAddr)
		} else {
			await scanLineStep(kind, provider, readContract, proxyAddr)
		}
	})().catch((e: unknown) => {
		logger(Colors.red(`[validatorClRewardPayout] ${kind} worker error: ${(e as Error)?.message ?? e}`))
	})
	activeReporterJobs.add(job)
	void job.then(() => activeReporterJobs.delete(job), () => activeReporterJobs.delete(job))
	if (watch) {
		void job.then(() => {
			watch.settled = true
			if (watch.timer !== undefined) clearTimeout(watch.timer)
			if (flushJobWatch === watch) flushJobWatch = null
			if (watch.alerts > 0) {
				logger(
					Colors.cyan(
						`[validatorClRewardPayout] flush job settled after ${formatWatchMs(Date.now() - watch.startedAt)} (ALERTed ${watch.alerts} time(s) before settling)`
					)
				)
			}
		})
	}
	const timeoutMs = resolveWorkerRpcTimeoutMs()
	let timer: ReturnType<typeof setTimeout> | undefined
	const outcome = await Promise.race<'done' | 'timeout'>([
		job.then(() => 'done' as const),
		new Promise<'timeout'>((resolve) => {
			timer = setTimeout(() => resolve('timeout'), timeoutMs)
		}),
	])
	if (timer !== undefined) clearTimeout(timer)
	if (outcome === 'timeout' && kind === 'flush') {
		// The signing lane is never released while a batch may still be in the signer: the next flush step waits
		// for this job to settle (a timed-out batch is still signing or waiting for its receipt, so a second batch
		// must not start and must not take another nonce).
		void job.then(() => {
			workerBusy[kind] = false
			logger(Colors.cyan(`[validatorClRewardPayout] flush job settled after timeout; signing lane released`))
		})
		logger(
			Colors.yellow(
				`[validatorClRewardPayout] flush step exceeded ${timeoutMs}ms: signing lane stays busy until the job settles (no overlapping batch)`
			)
		)
	} else if (outcome === 'timeout') {
		workerRun[kind]++
		workerBusy[kind] = false
		logger(
			Colors.yellow(
				`[validatorClRewardPayout] ${kind} step exceeded ${timeoutMs}ms: UNKNOWN, deferred to next step (other workers unaffected)`
			)
		)
	} else if (workerRun[kind] === run) {
		workerBusy[kind] = false
	}
	return outcome
}

// @qa-begin
/** Sequential runner (harness / tests): one step of each worker in order. The timers never use it. */
async function payoutTick(): Promise<void> {
	await runWorkerStep('historical')
	await runWorkerStep('realtime')
	await runWorkerStep('flush')
}
// @qa-end

function scheduleWorker(kind: WorkerKind): void {
	if (!payoutStarted) return
	workerTimers[kind] = setTimeout(async () => {
		await runWorkerStep(kind)
		scheduleWorker(kind)
	}, resolveTickMs())
}

// @qa-begin
/** Test/ops harness: run one step of a single worker (used to drive workers concurrently in tests). */
export async function __engHarnessRunWorkerOnce(kind: WorkerKind, opsServer?: StopControlServer): Promise<'done' | 'busy' | 'timeout'> {
	refuseInResident('__engHarnessRunWorkerOnce')
	if (!opsServer) return runWorkerStep(kind)
	stopControlServer = opsServer
	try {
		return await runWorkerStep(kind)
	} finally {
		await Promise.all(activeReporterJobs)
		nextP4ObservationAt = 0
		stopControlServer = null
	}
}
// @qa-end

/** A permit left over from the earlier permit gate is removed: nothing may become payable through it later. */
function retireAvailablePermit(control: SignerControlState): { control: SignerControlState; permit: { id: string; intentId: string; idempotencyKey: string } | null } {
	const permit = control.permit
	if (!permit || permit.status !== 'available') return { control, permit: null }
	const rest: SignerControlState = { stop: control.stop }
	return { control: rest, permit: { id: permit.id, intentId: permit.intentId, idempotencyKey: permit.idempotencyKey } }
}

function stopAuditFile(ledgerFile: string): string {
	return `${ledgerFile}.stop-audit.jsonl`
}

function writerAuditIdentity(): Record<string, unknown> {
	return { pid: process.pid, writerGeneration: residentStateWriterLease?.generation ?? null }
}

function stopControlSummary(state: DualCursorState): Record<string, unknown> {
	const holds = explicitHoldSets(state)
	const byStatus: Record<string, number> = {}
	for (const intent of state.settleIntents) byStatus[intent.status] = (byStatus[intent.status] ?? 0) + 1
	return {
		stop: state.signerControl?.stop !== false,
		pending: state.pending.length,
		pendingHeld: state.pending.filter((row) => holds.all.has(row.eventKey.toLowerCase())).length,
		intents: byStatus,
		holds: { frozen: holds.frozen.size, held: holds.held.size, digest: explicitHoldsDigest(state) },
		availablePermit: state.signerControl?.permit?.status === 'available',
		waitingNotSigned: waitingNotSigned(state).length,
	}
}

async function engageStop(): Promise<DualCursorState> {
	return mutateState((latest) => latest.signerControl?.stop === true
		? latest
		: { ...latest, signerControl: { ...(latest.signerControl ?? {}), stop: true } })
}

/** Asked for the operator's information from the resident's ops entry; the read-only call carries no payment. */
async function operatorSignerReadiness(): Promise<SignerReadiness> {
	const config = readVdrSignerConfig()
	return config ? signerReadiness(config) : { ready: false, reason: 'signer_not_configured' }
}

/** An owner-only observation is bound to a live retained Claim intent. It does not permit any ledger mutation. */
function isP4ObservationTarget(intent: SettleIntent): boolean {
	return intent.txHash === undefined && intent.receiptStatus === undefined &&
		(intent.status === 'review_hold' || (intent.status === 'uncertain' && isUnverifiedFinalRefusalNote(intent.note ?? '')))
}

async function inspectRetainedP4Intent(paymentKey: string): Promise<SignerP4Observation> {
	if (stateWriteUncertain) return 'UNAVAILABLE'
	const before = peekLatestState()
	const intent = before.settleIntents.find((item) => item.idempotencyKey === paymentKey)
	if (!intent || !isP4ObservationTarget(intent)) return 'UNKNOWN'
	const snapshot = captureP4CommitSnapshot(before, intent)
	if (snapshot.frozen.length || snapshot.held.length || snapshot.owners.length !== 1 || snapshot.pending.length !== intent.eventKeys.length) return 'UNKNOWN'
	const config = readVdrSignerConfig()
	if (!config) return 'UNAVAILABLE'
	let signerObservation: SignerP4Observation
	try {
		const tx = rebuildSignerTxFromIntent(intent, config.keyArray)
		signerObservation = await readSignerP4Observation(config, tx, claimTicketRef(intent.intentId), 750)
	} catch {
		return 'UNAVAILABLE'
	}
	if (stateWriteUncertain) return 'UNAVAILABLE'
	const latest = peekLatestState()
	const current = latest.settleIntents.find((item) => item.idempotencyKey === paymentKey)
	if (!current || JSON.stringify(captureP4CommitSnapshot(latest, current)) !== JSON.stringify(snapshot)) return 'UNKNOWN'
	return signerObservation
}

let p4ObservationInFlight = false
let nextP4ObservationAt = 0
let p4ObservationCursor = 0
const MAX_P4_OBSERVATION_SCAN = 64

function scheduleRetainedP4Observation(state: DualCursorState): void {
	// Observation has the same owner-only access prerequisite as targeted ops status, including during STOP.
	if (!stopControlServer?.isReady() || stateWriteUncertain || p4ObservationInFlight || Date.now() < nextP4ObservationAt) return
	nextP4ObservationAt = Date.now() + resolveTickMs()
	const intents = state.settleIntents
	let paymentKey: string | undefined
	for (let count = 0; count < Math.min(MAX_P4_OBSERVATION_SCAN, intents.length); count++) {
		p4ObservationCursor %= intents.length
		const intent = intents[p4ObservationCursor++]!
		if (isP4ObservationTarget(intent)) {
			paymentKey = intent.idempotencyKey
			break
		}
	}
	if (!paymentKey) return
	p4ObservationInFlight = true
	const job = inspectRetainedP4Intent(paymentKey)
		.catch(() => 'UNAVAILABLE' as const)
		.then((status) => {
			logger(Colors.yellow(`[validatorClRewardPayout] P-4 signer observation=${status}; no unsigned proof idem=${paymentKey.slice(0, 24)}…`))
		})
		.finally(() => { p4ObservationInFlight = false })
	activeReporterJobs.add(job)
	void job.then(() => activeReporterJobs.delete(job), () => activeReporterJobs.delete(job))
}

/** The ops entry: status, release of the business STOP, and engaging it again. */
async function handleStopControl(command: StopControlCommand, ledgerFile: string): Promise<Record<string, unknown>> {
	const audit = stopAuditFile(ledgerFile)
	if (command.cmd === 'status') {
		if (command.paymentKey) {
			const p4SignerObservation = await inspectRetainedP4Intent(command.paymentKey)
			return { lane: paymentLaneOpen(peekLatestState()) ? 'open' : 'stopped', p4SignerObservation }
		}
		return { lane: paymentLaneOpen(peekLatestState()) ? 'open' : 'stopped', writeUncertain: Boolean(stateWriteUncertain), signer: await operatorSignerReadiness(), rpcSource: claimRpcSource(), ...stopControlSummary(peekLatestState()), scanDiscards: scanDiscardStatus() }
	}
	const who = { operator: command.operator, reason: command.reason, ...writerAuditIdentity() }
	if (command.cmd === 'stop') {
		const stopped = await engageStop()
		appendStopAudit(audit, { event: 'stop.engaged', ...who, ...stopControlSummary(stopped) })
		return { lane: 'stopped', ...stopControlSummary(stopped) }
	}
	if (!payoutStarted || reporterStopping || stateWriteUncertain || !residentClaimStopProjection || !claimChallengeServer) {
		throw new Error('CLAIM_OPS_RELEASE_REFUSED_RESIDENT_NOT_READY')
	}
	assertStateWriterLeaseCurrent()
	if (paymentLaneOpen(peekLatestState())) return { lane: 'open', alreadyReleased: true, ...stopControlSummary(peekLatestState()) }
	// No release without a durable line saying who asked for it and why.
	appendStopAudit(audit, { event: 'release.requested', ...who, ...stopControlSummary(peekLatestState()) })
	let retired: ReturnType<typeof retireAvailablePermit>['permit'] = null
	const released = await commitStateMutation((latest) => {
		const cleared = retireAvailablePermit({ ...(latest.signerControl ?? {}), stop: false })
		retired = cleared.permit
		return { ...latest, signerControl: cleared.control }
	}, true)
	try {
		if (!paymentLaneOpen(released) || readStopProjection(residentClaimStopProjection!) !== false) throw new Error('CLAIM_OPS_RELEASE_NOT_VISIBLE')
		appendStopAudit(audit, { event: 'release.applied', ...who, retiredPermit: retired, ...stopControlSummary(released) })
	} catch (e) {
		await engageStop()
		throw new Error(`CLAIM_OPS_RELEASE_ROLLED_BACK: ${(e as Error).message}`)
	}
	clearSignerBackoff()
	logger(Colors.yellow(`[validatorClRewardPayout] business STOP released through the ops entry operator=${command.operator} reason=${command.reason}`))
	// Reported to the operator. A signer that is not ready does not block the release: each round checks it again.
	return { lane: 'open', signer: await operatorSignerReadiness(), ...stopControlSummary(released) }
}

export type GuardianStartAssessment =
	| { ok: true; guardianCursor: number }
	| { ok: false; reason: 'guardian_db_not_configured' | 'guardian_db_missing' | 'db_unavailable' | 'db_not_synced'; detail: string }

let guardianStartAssessment: GuardianStartAssessment | null = null

/** The result of the once-per-start check, or null before the resident start. */
export function guardianStartStatus(): GuardianStartAssessment | null {
	return guardianStartAssessment
}

function assessGuardianStatusAt(status: GuardianStatus, scanStart: number): GuardianStartAssessment {
	if (status.H === null || !status.snapshotComplete) return { ok: false, reason: 'db_not_synced', detail: 'snapshot is not complete' }
	if (status.guardianCursor < scanStart) {
		return { ok: false, reason: 'db_not_synced', detail: `guardianCursor ${status.guardianCursor} is below the scan start ${scanStart}` }
	}
	return { ok: true, guardianCursor: status.guardianCursor }
}

/**
 * Checked once at start, before any tick: a missing, unreadable or unsynced guardian store is reported at once. The check does not
 * stop the daemon. Until the store is ready every row stays unresolved and none is paid.
 */
export function assessGuardianStoreForStart(scanStart: number): GuardianStartAssessment {
	// @qa-begin
	if (flushTestHooks.guardianStore) return assessGuardianStatusAt(flushTestHooks.guardianStore.status(), scanStart)
	// @qa-end
	const file = process.env.CONET_CL_GUARDIAN_DB_FILE?.trim() ?? ''
	if (!file) return { ok: false, reason: 'guardian_db_not_configured', detail: 'CONET_CL_GUARDIAN_DB_FILE is unset' }
	if (!fs.existsSync(file)) return { ok: false, reason: 'guardian_db_missing', detail: `no guardian store file at ${file}` }
	const store = getGuardianStoreInstance(file)
	if (store.unavailable !== null) return { ok: false, reason: 'db_unavailable', detail: store.unavailable }
	return assessGuardianStatusAt(store.status(), scanStart)
}

/**
 * The startup ALERT for a guardian store that is not ready: pure, so the text is tested without starting the resident writer.
 * The caller logs it. Null when the store is ready.
 */
export function guardianStoreNotReadyAlert(a: GuardianStartAssessment): string | null {
	if (a.ok) return null
	return `[validatorClRewardPayout] ALERT guardian_store_not_ready reason=${a.reason} ${a.detail}; rows stay unresolved and none is paid until it is ready`
}

/** Bootstrap failure after challenge ready: keep STOP + writer lease; do not rethrow (avoids unhandledRejection). */
export function handleClaimRpcBootstrapFailure(error: unknown): void {
	const code = (error as Error)?.message?.startsWith('CLAIM_RPC_')
		? (error as Error).message
		: classifyClaimRpcFailure(error)
	logger(Colors.red(`[validatorClRewardPayout] refusing to start: Claim RPC bootstrap failed: reason=${code}`))
	reporterStopping = true
	residentWriterAcceptingMutations = false
	stateWriteUncertain = new StateWriteUncertainError('Claim RPC bootstrap failed; retaining STOP and writer lease', false, { cause: error })
}

/**
 * Production onChallengeReady continuation when public fallbacks are configured.
 * Tests must exercise this path: removing `.catch` must surface unhandledRejection / fail the suite.
 */
export function scheduleClaimRpcBootstrapAfterChallenge(
	claimRpcConfig: { local: ClaimRpcEndpoint; fallbacks: ClaimRpcEndpoint[] },
	beginWorkers: () => void,
): void {
	void bootstrapClaimRpcEndpoints(claimRpcConfig).then(() => {
		beginWorkers()
	}).catch((error) => {
		handleClaimRpcBootstrapFailure(error)
	})
}

export function startValidatorClRewardPayoutReporter(): void {
	if (payoutStarted) return
	if (reporterStopping || reporterStopPromise) throw new Error('STATE_WRITER_STOP_DRAIN_IN_PROGRESS')
	if (residentStateWriterLease) throw new Error('STATE_WRITER_LEASE_RETAINED; manual review required before restart')
	// @qa-begin
	if (Object.keys(flushTestHooks).length) throw new Error('CLAIM_TEST_HOOKS_INSTALLED_BEFORE_RESIDENT_START')
	// @qa-end
	if (!payoutEnabled()) {
		logger(Colors.yellow('[validatorClRewardPayout] disabled (set CONET_VALIDATOR_CL_REWARD_PAYOUT=1)'))
		return
	}
	// Refuses before any write: a missing or invalid deploy floor, or an inconsistent one-shot fresh-start switch.
	resolveDeployBlockFloor()
	freshStartPlanFrom(process.env)
	// r2.6 + Peter: pin mining pool / project wallet / 2000 pubkeys before any writer lease.
	try {
		pinClPayRoutingAtStart()
	} catch (e) {
		const message = (e as Error).message
		logger(Colors.red(`[validatorClRewardPayout] refusing to start: ${message}`))
		throw e
	}
	// r2.6 §8.2 startup assertion: resume strictly below pause, and pause within the exception refuse cap. Violation refuses to start.
	try {
		assertPayQueueThresholds(CL_PAY_QUEUE_PAUSE_ROWS, CL_PAY_QUEUE_RESUME_ROWS, CL_EXCEPTIONS_REFUSE_ROWS)
	} catch (e) {
		const message = (e as Error).message
		logger(Colors.red(`[validatorClRewardPayout] refusing to start: ${message}`))
		throw startupRefusalError(`[reason=PAY_QUEUE_THRESHOLDS_INVALID] ${message}`)
	}
	const stateFile = resolveStateFile()
	const projection = resolveClaimStopProjection(stateFile, true)
	if (!projection) throw new Error('CLAIM_STOP_PROJECTION_REQUIRED')
	// A previous unresolved transaction is a manual-review stop. Never reclaim or clear it at startup.
	assertNoProjectionFence(projection)
	// Fail closed at start when the RPC env is missing or not http(s); never fall back to master.json.
	// Optional public fallbacks are validated here too (whitelist hosts / https only).
	try {
		requireClaimRpcUrlEnv()
		parseClaimRpcFallbackUrls(process.env[CLAIM_RPC_FALLBACK_ENV])
	} catch (e) {
		const message = (e as Error).message
		logger(Colors.red(`[validatorClRewardPayout] refusing to start: ${message}`))
		// A marked refusal, so the embedded helper returns false. The stand-alone entry checks the same variable before it loads
		// this module and exits non-zero, so its exit code does not change.
		const reason = message.startsWith('DEPOSIT_RPC_FALLBACK_URL_INVALID')
			? 'DEPOSIT_RPC_FALLBACK_URL_INVALID'
			: /is required/.test(message)
				? 'DEPOSIT_RPC_URL_MISSING'
				: 'DEPOSIT_RPC_URL_INVALID'
		throw startupRefusalError(`[reason=${reason}] ${message}`)
	}
	claimRpcActiveEndpoints = null
	// @qa-begin
	__engHarnessResetClaimRpcBootstrap()
	// @qa-end
	const claimRpcConfig = resolveClaimRpcEndpointConfig()
	claimRpcSourceLabel = [claimRpcConfig.local, ...claimRpcConfig.fallbacks].map((e) => e.tag).join(',')
	assertKernelFlockHeld(projection.writerLeaseFile, process.pid, currentUid(), projection.gid)
	// The writer identity is needed at the first release. A unit that cannot give it is refused now, before any state.
	linuxProcessStartTicks(process.pid)
	const opsSocket = resolveOpsSocketPath(process.env[OPS_SOCKET_ENV])
	// Fail closed when the state file is missing or unreadable/corrupt.
	// Throws so the resident entry exits non-zero; the state file is never written on this path.
	const lease = acquireStateWriterLease(stateFile)
	residentStateWriterLease = lease
	residentClaimStopProjection = projection
	residentStopReleased = false
	let startupReport: Record<string, unknown> = {}
	try {
		// The read-only state and start checks run before the fence is installed. A refusal here leaves no fence behind,
		// so the next start is not stopped by CLAIM_STOP_FENCE_ACTIVE. The lease acquired above is held here.
		const initialState = loadState()
		// Startup remains stopped until the durable ledger and the external projection agree.
		installProjectionFence(projection)
		writeStopProjection(projection, true)
		const retired = retireAvailablePermit({ ...(initialState.signerControl ?? {}), stop: true })
		const held = applyStartupHolds({ ...initialState, signerControl: retired.control }, OPEN_INTENT_STATUSES)
		let stoppedState = initialState
		if (initialState.signerControl?.stop !== true || retired.permit || held.metrics !== initialState.metrics) {
			stoppedState = {
				...held,
				lastProcessedBlock: initialState.historicalCursor,
				updatedAt: new Date().toISOString(),
			}
			writeLedgerIfChanged(lease.filePath, stoppedState)
			lease.updateLedgerIdentity()
		}
		startupReport = {
			previousStop: initialState.signerControl?.stop ?? null,
			retiredPermit: retired.permit,
			stateSource: stateLoadSource,
			catchupB: initialState.catchupPaidThrough?.block ?? null,
			rpcSource: claimRpcSourceLabel,
			...stopControlSummary(stoppedState),
		}
		stateCache = { file: lease.filePath, state: stoppedState }
		guardianStartAssessment = assessGuardianStoreForStart(stoppedState.historicalCursor)
		const notReadyAlert = guardianStoreNotReadyAlert(guardianStartAssessment)
		if (notReadyAlert) logger(Colors.red(notReadyAlert))
		reporterCacheVersion += 1
		reporterCacheHasDurableWriteProof = false
		// @qa-begin
		invalidatePreaggregatedProjection('resident-start')
		// @qa-end
		writeStopProjection(projection, true)
		clearProjectionFence(projection)
	} catch (e) {
		logger(Colors.red(`[validatorClRewardPayout] refusing to start: ${(e as Error).message} (writer remains stopped)`))
		if (claimStopFenceOwned) {
			stateWriteUncertain = new StateWriteUncertainError('startup STOP projection/ledger ordering uncertain; lease and fence retained', false, { cause: e })
		} else {
			try {
				lease.release()
				residentStateWriterLease = null
				residentClaimStopProjection = null
			} catch {
				// Preserve the lease if its ownership or cleanup is uncertain.
			}
		}
		throw e
	}
	const beginWorkers = (): void => {
		startupReport = { ...startupReport, rpcSource: claimRpcSourceLabel }
		residentWriterAcceptingMutations = true
		payoutStarted = true
		try {
			appendStopAudit(stopAuditFile(lease.filePath), { event: 'startup.stop', ...writerAuditIdentity(), ...startupReport })
		} catch (e) {
			// STOP is already durable. A release needs a working audit file, so nothing can open without it.
			logger(Colors.red(`[validatorClRewardPayout] stop audit unavailable at startup: ${(e as Error).message}`))
		}
		logger(Colors.cyan(`[validatorClRewardPayout] STOP engaged at startup ${JSON.stringify(startupReport)}`))
		if (opsSocket) {
			try {
				stopControlServer = startStopControlServer(opsSocket, (command) => handleStopControl(command, lease.filePath), (error) => {
					logger(Colors.red(`[validatorClRewardPayout] ops entry unavailable; STOP stays: ${(error as Error)?.message ?? error}`))
				})
			} catch (e) {
				logger(Colors.red(`[validatorClRewardPayout] ops entry unavailable; STOP stays: ${(e as Error).message}`))
			}
		} else logger(Colors.yellow('[validatorClRewardPayout] no ops entry configured; STOP cannot be released'))
		const proxy = resolveValidatorDepositRedeemAddress() || CONET_VALIDATOR_DEPOSIT_REDEEM
		logger(Colors.cyan(`[validatorClRewardPayout] starting dual-cursor proxy=${proxy || 'unset'} floor=${resolveDeployBlockFloor()} tick=${resolveTickMs()}ms ` +
			`maxEntries=${resolveMaxEntriesPerTx()} rtQuota=${resolveRealtimeFlushQuota()} histFloor=${resolveHistoricalFlushFloor()} ` +
			`confirmDepth=${resolveConfirmationDepth()} pendingPool=on rpcSource=${claimRpcSourceLabel}`))
		for (const kind of WORKER_KINDS) void runWorkerStep(kind).finally(() => scheduleWorker(kind))
	}
	const onChallengeReady = (): void => {
		if (!claimRpcFallbacksConfigured()) {
			claimRpcSourceLabel = 'local'
			beginWorkers()
			return
		}
		scheduleClaimRpcBootstrapAfterChallenge(claimRpcConfig, beginWorkers)
	}
	try { startClaimChallengeServer(projection, onChallengeReady) } catch (error) {
		stateWriteUncertain = new StateWriteUncertainError('Claim challenge endpoint startup failed; retaining STOP and writer lease', false, { cause: error })
		throw error
	}
}

export async function stopValidatorClRewardPayoutReporter(): Promise<void> {
	if (reporterStopPromise) return reporterStopPromise
	reporterStopping = true
	payoutStarted = false
	for (const kind of WORKER_KINDS) {
		const t = workerTimers[kind]
		if (t !== undefined) clearTimeout(t)
		delete workerTimers[kind]
	}
	reporterStopPromise = (async () => {
		const ops = stopControlServer
		stopControlServer = null
		if (ops) await ops.close()
		const projection = residentClaimStopProjection
		if (projection) {
			// Fence signer-side background work before waiting for existing reporter jobs to drain.
			await mutateState((latest) => latest.signerControl?.stop === true
				? latest
				: { ...latest, signerControl: { ...(latest.signerControl ?? {}), stop: true } })
		}
		while (activeReporterJobs.size > 0) await Promise.all([...activeReporterJobs])
		residentWriterAcceptingMutations = false
		await stateQueue
		if (stateWriteUncertain) throw new Error('STATE_WRITE_UNCERTAIN; resident writer lease retained')
		const lease = residentStateWriterLease
		if (projection) await stopClaimChallengeServer(projection)
		if (lease) {
			lease.release()
			residentStateWriterLease = null
			residentClaimStopProjection = null
		}
	})()
	try {
		await reporterStopPromise
	} finally {
		if (!residentStateWriterLease && !stateWriteUncertain) {
			reporterStopping = false
			reporterStopPromise = null
		}
	}
}

// @qa-begin
/** Test/ops helper: load migrated dual-cursor state without starting the daemon. */
/**
 * The latest committed state, as the writer holds it. CL v3 keeps pending and scan positions in memory, so a disk reread would
 * not show them; the disk view is loadState's job.
 */
export function peekValidatorClRewardPayoutState(): DualCursorState {
	return latestStateSync()
}

/** 1712Z Anvil/eng: abort flush after N successful on-chain settles (simulate power-cut). */
let engAbortAfterSuccessfulSettles: number | null = null
let engSuccessfulSettles = 0

export function __engHarnessSetAbortAfterSuccessfulSettles(n: number | null): void {
	refuseInResident('__engHarnessSetAbortAfterSuccessfulSettles')
	engAbortAfterSuccessfulSettles = n === null ? null : Math.max(0, Math.floor(n))
	engSuccessfulSettles = 0
}

export type EngHarnessPendingSeed = {
	guardianId: string
	amount: string
	eventKey: string
	blockNumber: number
	withdrawalIndex: number
	scanLine?: ScanLine
}

/**
 * 1712Z Anvil harness: seed pending (or resume from state file) and run one flushPendingBatches.
 * Does not start the background tick loop. productionMutate=false (local only).
 */
export async function __engHarnessFlushPendingOnce(opts: {
	contractAddr: string
	seeds?: EngHarnessPendingSeed[]
	/** When true, do not replace pending — resume from durable state file (mid-restart). */
	resumeFromState?: boolean
	/** Reset firstBatchSettledWei to 0 when seeding (default true for fresh seed). */
	resetFirstBatchSettled?: boolean
	/**
	 * Seed firstBatchSettledWei to a prior paid cumulative (wei string).
	 * Takes precedence over resetFirstBatchSettled when seeding.
	 * Resume path ignores this and keeps durable state.
	 */
	initialFirstBatchSettledWei?: string
}): Promise<{
	pendingKeys: string[]
	pendingCount: number
	aborted: boolean
	firstBatchSettledWei: string
}> {
	refuseInResident('__engHarnessFlushPendingOnce')
	let aborted = false
	if (opts.resumeFromState) {
		// A resident test session is the truth for memory-only fields: a restart is modelled by __engHarnessResetStateCache, not a reload.
		if (!testResidentSession) await refreshStateFromDisk()
	} else {
		// Seeds replace the ledger's pending rows and intents (harness only); rows are kept in ledger order.
		const seeded = new Map<string, PayoutEntry>()
		for (const s of opts.seeds ?? []) {
			const e = entryFromJson({
				guardianId: s.guardianId,
				amount: s.amount,
				eventKey: s.eventKey,
				blockNumber: s.blockNumber,
				withdrawalIndex: s.withdrawalIndex,
				scanLine: s.scanLine ?? 'historical',
				enqueuedAtMs: Date.now(),
			})
			if (!e) continue
			seeded.set(e.eventKey, e)
		}
		const rows = [...seeded.values()]
			.sort((a, b) => a.blockNumber - b.blockNumber || a.withdrawalIndex - b.withdrawalIndex)
			.map(entryToJson)
		const initialSettled = opts.initialFirstBatchSettledWei?.trim() ?? ''
		const settledPatch =
			initialSettled.length > 0
				? { firstBatchSettledWei: initialSettled }
				: opts.resetFirstBatchSettled !== false
					? { firstBatchSettledWei: '0' }
					: {}
		// A resident test session is the truth for memory-only fields: a restart is modelled by __engHarnessResetStateCache, not a reload.
		if (!testResidentSession) await refreshStateFromDisk()
		await mutateState((s) => ({
			...s,
			pending: rows,
			settleIntents: [],
			...settledPatch,
			updatedAt: new Date().toISOString(),
		}))
	}
	const provider = createClaimRpcProvider()
	await requireClaimChain(provider)
	if (opts.resumeFromState) {
		// Mid-restart / ACK-loss path: rebuild original idempotencyKey batches before flush.
		await recoverOpenIntents(provider)
	}
	const readContract = makeReadContract(opts.contractAddr, provider)
	try {
		await flushPendingBatches(provider, readContract, opts.contractAddr)
	} catch (e: unknown) {
		const msg = e instanceof Error ? e.message : String(e)
		if (!msg.includes('ENG_ABORT_AFTER_SUCCESSFUL_SETTLES')) throw e
		aborted = true
		logger(Colors.yellow(`[validatorClRewardPayout] eng harness power-cut: ${msg}`))
	}
	// Always re-read after flush/recover so firstBatchSettledWei reflects confirm credits.
	const after = peekValidatorClRewardPayoutState()
	const keys = after.pending.map((p) => String(p.eventKey || '').toLowerCase()).filter(Boolean)
	return {
		pendingKeys: keys,
		pendingCount: keys.length,
		aborted,
		firstBatchSettledWei: String(after.firstBatchSettledWei ?? '0'),
	}
}

/** Test/ops harness: run one full tick (scan + flush) without the background timer. */
export async function __engHarnessRunTickOnce(): Promise<void> {
	refuseInResident('__engHarnessRunTickOnce')
	await payoutTick()
}

/**
 * Test harness: simulate a process restart by dropping the committed-state cache; the next read reloads the ledger file.
 * A restart also starts a new generation, so the next scan step fixes H again (as a new process does).
 */
/** Test only: the reply the ops entry gives to its status command. */
export function __engHarnessOpsStatus(paymentKey?: string): Promise<Record<string, unknown>> {
	refuseInResident('__engHarnessOpsStatus')
	return handleStopControl({ cmd: 'status', paymentKey }, resolveStateFile())
}

/**
 * Test harness: a resident-like session for in-process tests. A resident keeps pending and scan positions in memory between
 * mutations (framework §1); a transient writer reloads the ledger on every mutation and would drop them. This session takes the
 * same writer lease and skips the claim STOP projection, which only the ops entry drives. Test processes only.
 */
/** The lease records the canonical path (realpath of the parent); the state file may be named through a symlink such as /var. */
function sameLedgerPath(leasePath: string, file: string): boolean {
	const abs = path.resolve(file)
	try {
		return leasePath === path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs))
	} catch {
		return false
	}
}

export function __engHarnessEnterResidentSession(): void {
	if (testResidentSession && residentStateWriterLease && sameLedgerPath(residentStateWriterLease.filePath, resolveStateFile())) return
	__engHarnessLeaveResidentSession()
	const lease = acquireStateWriterLease(resolveStateFile())
	residentStateWriterLease = lease
	residentClaimStopProjection = null
	residentStopReleased = false
	residentWriterAcceptingMutations = true
	testResidentSession = true
	stateCache = null
	reporterCacheHasDurableWriteProof = false
	invalidatePreaggregatedProjection('resident-test-enter')
	latestStateSync()
}

/** Test harness: end the resident-like session and release its writer lease (a new session loads the ledger from disk). */
export function __engHarnessLeaveResidentSession(): void {
	const lease = residentStateWriterLease
	if (!testResidentSession) return
	testResidentSession = false
	residentStateWriterLease = null
	residentWriterAcceptingMutations = false
	stateCache = null
	reporterCacheHasDurableWriteProof = false
	invalidatePreaggregatedProjection('resident-test-leave')
	lease?.release()
}

export function __engHarnessResetStateCache(): void {
	__engHarnessLeaveResidentSession()
	refuseInResident('__engHarnessResetStateCache')
	clearSignerBackoff()
	resetGuardianLibraryDriverForTest()
	unresolvedSidecarCache?.sidecar.close()
	unresolvedSidecarCache = null
	// as a new process: nothing discarded yet, nothing yet seen as used or held out of the window, no deposit history yet
	scanDiscards = noDiscards()
	seenUsedOnChain.clear()
	waitingOutsideWindow.clear()
	stateCache = null
	stateWriteUncertain = null // as a new process: no earlier write is uncertain
	reporterCacheHasDurableWriteProof = false
	reporterCacheVersion += 1
	preaggregateSyntheticMode = false
	preaggregateBuildGateForTest = null
	invalidatePreaggregatedProjection('cache-reset')
	bootGen += 1
	bootFixed = false
	bootFixing = null
	// r2.6 lanes / ignore sidecar / pin caches are also process-local.
	__engHarnessResetLaneQueuesForTest()
}
// @qa-end
