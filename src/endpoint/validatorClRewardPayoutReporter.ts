/**
 * CL consensus-layer skim payout reporter (VDR production dual-cursor).
 *
 * Dual-line scan:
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
import { spawnSync } from 'node:child_process'
import net from 'node:net'
import { request as httpRequest } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { ethers } from 'ethers'
import Colors from 'colors/safe'
import {
	canApplyLeaseCompletion,
	createClFlushRunGate,
	finishTimedOutLease,
	flushRerunDelayMs,
	resolveClFlushTickMs,
	resolveClSteadyTickMs,
	resolveClWorkerDelayMs,
	runWithConcurrency,
	selectCursorBatch,
	shouldAdvanceClPass,
	signerFactCanEnableFlush,
} from './clWorkerSchedule.js'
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
		// An empty query ("?") or an empty fragment ("#") is still a query or a fragment. The URL parser reports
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
	// The walk is by object identity, not by index. Each round takes the first untried object of the current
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
	// The VDR address is the canonical constant. The environment is checked at start (pinClPayRoutingAtStart),
	// so a different value never reaches the scan or the collection filter.
	const a = ethers.getAddress(CONET_VALIDATOR_DEPOSIT_REDEEM)
	return a === ethers.ZeroAddress ? null : a
}
import {
	buildVdrSignerTx,
	buildClJobPayment,
	ClPaymentProofStructureError,
	clJobIdentity,
	encodeSettleNodeRewards,
	encodeGuardedSettlement,
	isGuardedSettlement,
	readClPaymentProof,
	sendClJobPayment,
	signerFaultCategory,
	type SignerReplyCategory,
	SETTLE_ENTRY_MAX,
	claimTicketRef,
	readVdrSignerConfig,
	readSignerBatchObservation,
	signerRequestFingerprint,
	signerReadiness,
	buildSignerClRequestBody,
	readSignerHttpResponse,
	SignerOutcomeUnknownError,
	type SignerReadiness,
	type SignerBatchObservation,
	type VdrSignerConfig,
	type VdrSignerTx,
	type ClJobIdentity,
	type ClPaymentProof,
	ClSignerReplyError,
	type ClJobObservation,
	type ClJobPayment,
} from './vdrPayoutSigner'
import { postClJobProbe, settlementProbeSend } from './vdrPayoutSigner'
import {
	type DualCursorState,
	type PendingEntryJson,
	type ScanLine,
	type SignerControlState,
	type SettleIntent,
	type ClJobPaidRow,
	StateWriteUncertainError,
	applyReorgRollback,
	assertHoldsNotShrunk,
	attachIntentToState,
	commitScanProgress,
	creditClJobRows,
	explicitHoldSets,
	explicitHoldsDigest,
	fixBoundaryAtStart,
	holdEventKeys,
	isUnverifiedFinalRefusalNote,
	isBatchReconciledIntent,
	isRetryableRefusal,
	noteOpenIntent,
	NOT_SIGNED_RETRY_NOTE_PREFIX,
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
	rollbackScanToV3,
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
	STATE_ADDR_RE,
	STATE_DEC_RE,
	STATE_HEX32_RE,
	STATE_HEX_RE,
	STATE_SETTLE_SELECTOR,
	stateRefuse,
} from './vdrDualCursor'
import type { ClExceptionRow } from './clIntervalModel'
import { followPauseReason, scanPauseReason, type FollowPauseReason, type ScanPauseReason } from './clScanGate'
import {
	applyBatchDispositionAtomically,
	captureBatchCommitSnapshot,
	classifyBatchRows,
	retainBatchOriginalSignerAck,
	type BatchRowEvidence,
	type BatchUnsignedEvidence,
} from './batchEvidenceGate'
import {
	OPS_SOCKET_ENV,
	appendStopAudit,
	resolveOpsSocketPath,
	startStopControlServer,
	type StopControlCommand,
	type StopControlServer,
} from './claimStopControl'
import { CL_SOURCE_BLOCK_CAP_WEI } from './clLimits'
import { ClSubmissionPool, gasState, noteGasSignal, type OfferLease, type PoolOfferOutcome, type SubmissionDraft, type SubmissionKey } from './clSubmissionPool'
import { signerFaultStandby, type DriverDeps, type SignerEvent, type SignerStandbyDriver } from './clSignerStandbyDriver'
import { blockCapAdmittedIndexes, CL_BLOCK_CAP_REASON, type BlockCapRow } from './clBlockCap'
import { gasStandbyOf, laneMaySend, readClLaneReadiness, type ClLaneReadinessRead } from './clLaneReadiness'
import { regroupSettlementDrafts } from './clRegroupWiring'
import { createSignerStandbyRuntime, SignerStandbyRefused, type SignerStandbyRuntime } from './clSignerStandbyRuntime'
import { createSignerProbes, isPostFault, settlementProbeStatus, type SignerProbeIo } from './clSignerProbe'
import {
	offerReplyEvent,
	parentCommittedEvent,
	proofFailureEvents,
	proofReadEvents,
	readinessEvents,
	readinessReadOf,
	settlementReplyOf,
	trustedNoPaymentRecord,
} from './clSignerReplyMap'
import { activeIntentEventKeys, settlementRecoveryPlan, sliceGasRefusedGroup, type GasShrinkRow } from './clSettlementRecover'
import type { ProbeTicket, Target } from './clSignerStandby'
import {
	CL_WITHDRAW_CHAIN_ID,
	CL_WITHDRAW_ROWS_DEFAULT,
	compareWithdrawRows,
	dropRowsUntilFreshKey,
	planWithdrawBatch,
	selectBatchCandidates,
	withdrawBusinessKey,
	withdrawRowLimit,
	type BlockAdmissionMap,
	type WithdrawCandidate,
	type WithdrawPlan,
	type WithdrawBatchRow,
} from './clWithdrawBatch'
import {
	advanceWithdrawIntents,
	newWithdrawEngineMemo,
	settleWithdrawHolds,
	startWithdrawIntent,
	withdrawEventKeysOf,
	withdrawObservationLine,
	type WithdrawEngineDeps,
	type WithdrawEngineMemo,
	type WithdrawOfferOutcome,
	type WithdrawStatusAnswer,
} from './clWithdrawEngine'
import { offerClWithdraw, postClWithdrawProbe, readClWithdrawProof, withdrawProbeSend } from './clWithdrawSigner'
import { proofToStatus, withdrawProbeStatus, withdrawProofEvents } from './clWithdrawProofStatus'
import {
	assertRebuiltWithdrawIdentity,
	decideWithdrawBinding,
	WithdrawIntentSidecar,
	withdrawIntentsPath,
	type WithdrawIntentRecord,
} from './clWithdrawIntents'
import {
	BeaconUnavailableError,
	HttpBeaconPubkeySource,
	mapWithConcurrency,
	UNCONFIRMED_BATCH_MAX,
	UNCONFIRMED_CHECK_BUDGET_MS,
	UNCONFIRMED_CONCURRENCY,
	UnconfirmedChecks,
	verifyUnknownValidatorOnChain,
	type ChainVerifyDeps,
	type UnconfirmedVerdict,
} from './guardianChainVerify'
import {
	getGuardianStoreInstance,
	takeChangedGuardianIds,
	type GuardianStatus,
	type GuardianStore,
	type Resolution,
	type ValidatorBinding,
} from './guardianDb'
import { UnresolvedSidecar, unresolvedSidecarPath } from './unresolvedSidecar'
import {
	activeGuardianLibraryFile,
	defaultProjectPubkeysFile,
	ethersFinalizedTip,
	ethersGuardianRpc,
	GUARDIAN_FOLLOW_TICK_MS,
	GUARDIAN_PROJECT_PUBKEYS_COUNT,
	isGuardianCaughtUpSinceStart,
	GUARDIAN_PROJECT_PUBKEYS_SHA256,
	guardianLibraryStep,
	refreshGuardianForPayee,
	type GuardianLibraryConfig,
} from './clGuardianDriver'
import { HttpBeaconIndexSource, loadProjectPubkeys, type ProjectPubkeySource } from './guardianSync'
import type { UnresolvedRowJson } from './vdrDualCursor'
import {
	CL_MINING_POOL_ADDRESS,
	CL_PROJECT_WALLET_ADDRESS,
	classifyClPay,
	miningPoolFromEnvOrCanonical,
	projectWalletFromEnvOrCanonical,
	vdrRedeemFromEnvOrCanonical,
	type ClPayChainRead,
	type ClPayIgnoreReason,
	type ClPayLane,
} from './clPayClassify'
import { IGNORED_UNKNOWN_AMOUNT, IgnoredSidecar, ignoredSidecarPath, isJudgeableIgnoredRow, type IgnoredRow } from './ignoredSidecar'
import { directChainDeps, directResolveWithBinding, prefetchDirectResolutions, type DirectKey } from './clDirectResolution'

const PAYOUT_ABI = [
	'function settleNodeRewards(uint256[] guardianIds, uint256[] amounts, bytes32[] eventKeys) external',
	'function withdrawNative(address to, uint256 amount) external',
	'function getNodeByValidatorPubkeyHash(bytes32 pubkeyHash) view returns (uint256 guardianId)',
	'function guardianIdBeneficiary(uint256 guardianId) view returns (address)',
	'function consumedRewardEventKey(bytes32 key) view returns (bool)',
	'function getNodeValidator(uint256 guardianId) view returns (bytes pubkey, address withdrawalBeneficiary, uint64 registeredAt, uint64 exitedAt, bool active)',
] as const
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


/** Memory-only pool / project-wallet lanes. Not persisted; unpaid blocks keep watermark B. */
type LaneQueueRow = {
	eventKey: string
	amount: bigint
	blockNumber: number
	withdrawalIndex: number
	validatorIndex: number
	scanLine: ScanLine
	enqueuedAtMs: number
	/**
	 * The chain check confirmed this unknown validator unbound when the row joined the project wallet lane. The
	 * pre-send recheck and the rejudgement keep that verdict, so the row is not dropped while its validator stays unknown in the store.
	 */
	unconfirmedUnbound?: boolean
}
const poolLaneQueue = new Map<string, LaneQueueRow>()
const projectLaneQueue = new Map<string, LaneQueueRow>()
let projectPubkeyHashesCache: Set<string> | null = null
let ignoredSidecarCache: { file: string; sidecar: IgnoredSidecar } | null = null
/**
 * the flushes still to skip after a shortfall (the two lanes together above the VDR balance). Counted per flush, with no timer,
 * so the next flushes read neither gas nor balance.
 */
let shortfallBackoffUntil = 0
const WITHDRAW_SHORTFALL_BACKOFF_FLUSHES = 3
/**
 * The blocks at or below the finalized head, keyed by chain id and block number (planBatchFromLanes). A finalized block does not change, so
 * every provider object and every flush reuses it. The cache is bounded; it is cleared when it is full.
 */
const finalizedBlockCache = new Map<string, RpcBlock>()
const settlementSourceBlockCache = new Map<string, RpcBlock>()
const FINALIZED_BLOCK_CACHE_MAX = 4096
function finalizedBlockKey(blockNumber: number): string {
	return `${CL_WITHDRAW_CHAIN_ID}:${blockNumber}`
}

/** Keep one complete finalized source record per height for the source-only commit fence. */
function rememberSettlementSourceBlock(blockNumber: number, block: RpcBlock): void {
	if (!blockHashAtHeight(block, blockNumber) || !Array.isArray(block.withdrawals)) return
	const key = finalizedBlockKey(blockNumber)
	if (!settlementSourceBlockCache.has(key) && settlementSourceBlockCache.size >= FINALIZED_BLOCK_CACHE_MAX) {
		const oldest = settlementSourceBlockCache.keys().next().value
		if (oldest !== undefined) settlementSourceBlockCache.delete(oldest)
	}
	settlementSourceBlockCache.set(key, block)
}
/** the intent sidecar is compacted once this many CLOSED records have accumulated (maybeCompactWithdrawIntents). */
const WITHDRAW_COMPACT_CLOSED_MIN = 256
/** Flushes to skip after a failed compaction while the sidecar stays usable. Counted per flush, with no timer. */
let compactBackoffFlushes = 0
const WITHDRAW_COMPACT_BACKOFF_FLUSHES = 3
/** Flushes left before the next critical stop alert while the intent record stops the lanes and settle signing (noteSidecarStopped). Counted per flush. */
let sidecarStopAlertFlushes = 0
const SIDECAR_STOP_ALERT_EVERY_FLUSHES = 20
let pinnedMiningPoolAddress = CL_MINING_POOL_ADDRESS
let pinnedProjectWalletAddress = CL_PROJECT_WALLET_ADDRESS

/**
 * the withdraw intent sidecar of the state file, with its binding to the ledger (laneIntentSidecarId). `bound` is set once the
 * binding is ok, so the binding is checked once per file, not on every pass. `resumed` is set after the one offer pass of this process.
 */
let withdrawIntentCache: { file: string; sidecar: WithdrawIntentSidecar; bound: boolean } | null = null
/**
 * The per-process memory of the withdraw engine (signer epoch, resends owed, refusals without a reason, alerts). Not
 * persisted; a restart clears it. The UNKNOWN run and the REVERTED count are persisted in the intent sidecar and survive a restart.
 */
let withdrawMemo: WithdrawEngineMemo = newWithdrawEngineMemo()

/** The withdraw intent sidecar of the state file, loaded once per file. Its unusable reason is logged on the first load. */
function withdrawIntentSidecarRaw(): WithdrawIntentSidecar {
	const file = withdrawIntentsPath(resolveStateFile())
	if (withdrawIntentCache?.file === file) return withdrawIntentCache.sidecar
	const sidecar = WithdrawIntentSidecar.open(file, CL_WITHDRAW_CHAIN_ID, CONET_VALIDATOR_DEPOSIT_REDEEM)
	withdrawIntentCache = { file, sidecar, bound: false }
	if (sidecar.unavailable) logger(Colors.red(`[validatorClRewardPayout] ALERT critical withdraw_intent_sidecar_unusable: ${sidecar.unavailable}; lane payments stay closed and the watermark stays frozen; repair the intent record file, then restart`))
	return sidecar
}

const NO_UNFINISHED_KEYS: ReadonlySet<string> = new Set()

/**
 * Event keys of withdraw intents that are not closed (OPEN, CONFIRMED or HELD). They count in Q, keep their blocks above the watermark and
 * never join a lane. An unusable sidecar still answers the keys it holds in memory: after a failed compaction that index matches the renamed
 * file, so the watermark keeps those blocks. A sidecar that cannot be read answers none. The result is a snapshot, not to be changed.
 */
function withdrawUnfinishedKeySet(): ReadonlySet<string> {
	let sidecar: WithdrawIntentSidecar
	try {
		sidecar = withdrawIntentSidecarRaw()
	} catch {
		return NO_UNFINISHED_KEYS
	}
	return sidecar.unfinishedEventKeys()
}

/**
 * True when the intent record did not load in full at open: its unfinished rows are then unknown, so the watermark fold is not run
 * (mutateState) until the file is repaired and the process restarted. A record that cannot be reached at all counts as failed.
 */
function withdrawIntentLoadFailed(): boolean {
	try {
		return withdrawIntentSidecarRaw().loadFailed !== null
	} catch {
		return true
	}
}

/** Why nothing is signable: the intent record is unbound, or unusable with its reason. */
function withdrawIntentStopReason(): string {
	const sidecar = withdrawIntentCache?.sidecar
	return sidecar?.unavailable ? `unusable (${sidecar.unavailable})` : 'unbound'
}

/**
 * One stop alert per SIDECAR_STOP_ALERT_EVERY_FLUSHES flushes while rows wait (pending, or a pool or project-wallet lane row) and the intent record
 * is unbound or unusable: no lane row is written and no settle is signed then, and only a repair of the record file and a restart lift it.
 * Counted per flush, with no timer; the count restarts once the record is bound again or no row waits.
 */
function noteSidecarStopped(state: DualCursorState): void {
	const waiting = state.pending.length + poolLaneQueue.size + projectLaneQueue.size
	if (!waiting || unfinishedWithdrawKeysOrNull() !== null) {
		sidecarStopAlertFlushes = 0
		return
	}
	if (sidecarStopAlertFlushes > 0) {
		sidecarStopAlertFlushes -= 1
		return
	}
	sidecarStopAlertFlushes = SIDECAR_STOP_ALERT_EVERY_FLUSHES - 1
	logger(
		Colors.red(
			`[validatorClRewardPayout] ALERT critical withdraw_intent_sidecar_stop: lanes and settle signing are stopped (a retry of a refused settle intent excepted), pending=${state.pending.length} pool=${poolLaneQueue.size} project=${projectLaneQueue.size}, reason=${withdrawIntentStopReason()}; restart or repair the intent record file (需重启或修复记录文件)`
		)
	)
}

/** The blocks of the unfinished withdraw rows, in the order withdrawUnfinishedRowsNow gives them. An unusable read answers none, as there. */
function withdrawUnfinishedBlocksNow(): number[] {
	let sidecar: WithdrawIntentSidecar
	try {
		sidecar = withdrawIntentSidecarRaw()
	} catch {
		return []
	}
	return sidecar.unfinishedBlocks()
}

/**
 * The event keys of the unfinished withdraw intents, read synchronously from the bound sidecar. null when the sidecar is unbound or
 * unusable, so every caller that gets null writes nothing and signs nothing (fail closed).
 */
function unfinishedWithdrawKeysOrNull(): ReadonlySet<string> | null {
	const cached = withdrawIntentCache
	if (!cached?.bound || cached.sidecar.unavailable) return null
	return cached.sidecar.unfinishedEventKeys()
}

/**
 * The event keys of the unfinished withdraw intents (OPEN, CONFIRMED or HELD), read
 * from the cached sidecar when it is bound and usable. It throws otherwise, so a settle path that calls it writes nothing: a sidecar it cannot
 * read is never an empty set (fail closed). Synchronous, so it may run inside a state mutation and see the latest intents.
 */
function unfinishedWithdrawKeysBoundOrThrow(): ReadonlySet<string> {
	const keys = unfinishedWithdrawKeysOrNull()
	if (keys === null) throw new Error('withdraw_intent_sidecar_not_bound: settle path paused')
	return keys
}

/**
 * Binds the intent sidecar (once per file) before a settle path writes a bound row. null when it is unusable or unbound: the caller
 * leaves the row where it is and writes nothing.
 */
async function unfinishedWithdrawKeysForSettle(): Promise<ReadonlySet<string> | null> {
	if (!(await bindWithdrawIntentSidecar())) return null
	return unfinishedWithdrawKeysBoundOrThrow()
}

/**
 * the pending entries a settle path may write: none of them belongs to an unfinished withdraw intent. Read inside the
 * state mutation that writes them. Empty input reads nothing.
 */
function pendingOutsideWithdrawIntents<T extends { eventKey: string }>(rows: readonly T[]): T[] {
	if (!rows.length) return []
	const owned = unfinishedWithdrawKeysBoundOrThrow()
	return rows.filter((row) => !owned.has(row.eventKey.toLowerCase()))
}

/**
 * the chain answer per guardian id, kept until the id is invalidated. A row judged on a cached answer reads nothing.
 * `gen` changes with every successful read, so a row memo can tell which answer it was judged on.
 */
type GuardianChainEntry = { chain: ClPayChainRead; gen: number }
const guardianChainCache = new Map<string, GuardianChainEntry>()
/** Ids whose cached answer may be stale. Value: a stamp, so a read that started before a new mark does not clear that mark. */
const guardianChainDirty = new Map<string, number>()
let guardianChainDirtyStamp = 0
let guardianChainGen = 0
/**
 * A judgement of one row: the local answer it was judged on (fingerprint), the chain generation used (-1 = none), the guardian id
 * it was judged by (null = none), and the result.
 */
type RowJudgementMemo = { fingerprint: string; gen: number; lane: ClPayLane; guardianId: bigint | null }
/** Judgement memos of lane rows and of ignored rows above B, keyed by event key. A row leaves its memo when it leaves its sidecar or lane. */
const laneRowMemo = new Map<string, RowJudgementMemo>()
const ignoredRowMemo = new Map<string, RowJudgementMemo>()
/** Chain answers read by one judgement pass. An id is read at most once per pass, failed reads included. */
type ChainReadPass = Map<string, ClPayChainRead | null>

/** Takes the guardianDb journal into the dirty set. A reopen after a failed commit marks every cached id. */
function absorbGuardianChanges(): void {
	const taken = takeChangedGuardianIds()
	guardianChainDirtyStamp += 1
	if (taken.all) for (const key of guardianChainCache.keys()) guardianChainDirty.set(key, guardianChainDirtyStamp)
	for (const key of taken.gids) guardianChainDirty.set(key, guardianChainDirtyStamp)
}

/**
 * the chain answer for one guardian id in one pass. A cached answer that is not dirty is used as it is. Otherwise the
 * id is read once for the pass, failed reads included. A successful read replaces the cache entry. A failed read is not a judgement:
 * the id is read again on the next pass, so a row never stays unjudged on a missing answer (the retry rule).
 */
async function guardianChainFor(readContract: ethers.Contract, pass: ChainReadPass, gid: bigint): Promise<ClPayChainRead | null> {
	const key = gid.toString()
	const seen = pass.get(key)
	if (seen !== undefined) return seen
	const cached = guardianChainCache.get(key)
	if (cached && !guardianChainDirty.has(key)) {
		pass.set(key, cached.chain)
		return cached.chain
	}
	const stampBefore = guardianChainDirty.get(key)
	const chain = await readNodeChainOrNull(readContract, gid)
	pass.set(key, chain)
	if (chain !== null) {
		guardianChainCache.set(key, { chain, gen: ++guardianChainGen })
		// A mark that arrived during the read keeps the id dirty: its answer may predate the change.
		if (guardianChainDirty.get(key) === stampBefore) guardianChainDirty.delete(key)
	}
	return chain
}

/** The local answer of a row, without any chain read: the row's resolution, its pubkey hash, the project-list flag and its amount. */
function localFingerprint(resolution: Resolution, rowPubkeyHash: string | null, inProjectList: boolean, amountWei: bigint): string {
	const detail = resolution.kind === 'bound' ? `${resolution.guardianId}|${resolution.beneficiary}` : resolution.reason
	return [resolution.kind, detail, rowPubkeyHash ?? '', inProjectList ? '1' : '0', amountWei.toString()].join('|')
}

/**
 * The local part of a row's judgement, synchronous and without any chain read: the pubkey hash, the project-list flag, and the fingerprint
 * of the local answer (localFingerprint, plus the unconfirmed-unbound verdict of a lane row). judgeRowMemo stores this fingerprint, and the
 * check before the intent write computes it again with this same function, so the two cannot drift apart.
 */
function localJudgement(
	input: { resolution: Resolution; binding: ValidatorBinding | null; amountWei: bigint; unconfirmedUnbound?: boolean },
	projectHashes: ReadonlySet<string>
): { fingerprint: string; rowPubkeyHash: string | null; inProjectList: boolean } {
	const rowPubkeyHash = input.binding?.pubkeyHash ? input.binding.pubkeyHash.toLowerCase() : null
	const inProjectList = rowPubkeyHash !== null && projectHashes.has(rowPubkeyHash)
	// The chain-check verdict of a lane row is part of its judgement, so a memo made without it is not reused for that row.
	const fingerprint = localFingerprint(input.resolution, rowPubkeyHash, inProjectList, input.amountWei) + (input.unconfirmedUnbound ? '|unbound' : '')
	return { fingerprint, rowPubkeyHash, inProjectList }
}

/**
 * the judgement of one row. The memo is reused while the row's local answer is unchanged and, for a bound row, while
 * its guardian id's chain answer is the one the memo was judged on and is not dirty. Otherwise the row is judged again, and the chain
 * answer is read only when the id has no cached answer or is dirty (guardianChainFor).
 */
async function judgeRowMemo(
	memos: Map<string, RowJudgementMemo>,
	eventKey: string,
	input: { resolution: Resolution; binding: ValidatorBinding | null; amountWei: bigint; unconfirmedUnbound?: boolean },
	projectHashes: ReadonlySet<string>,
	readContract: ethers.Contract,
	pass: ChainReadPass
): Promise<ClPayLane> {
	const { fingerprint, rowPubkeyHash, inProjectList } = localJudgement(input, projectHashes)
	const memo = memos.get(eventKey)
	if (input.resolution.kind !== 'bound') {
		if (memo && memo.fingerprint === fingerprint) return memo.lane
		const lane = classifyClPay({
			resolution: input.resolution,
			rowPubkeyHash,
			inProjectList,
			chain: null,
			amountWei: input.amountWei,
			unconfirmedUnbound: input.unconfirmedUnbound === true,
		})
		memos.set(eventKey, { fingerprint, gen: -1, lane, guardianId: null })
		return lane
	}
	const gidKey = input.resolution.guardianId.toString()
	const cached = guardianChainCache.get(gidKey)
	if (memo && memo.fingerprint === fingerprint && cached && memo.gen === cached.gen && !guardianChainDirty.has(gidKey)) return memo.lane
	const chain = await guardianChainFor(readContract, pass, input.resolution.guardianId)
	const after = guardianChainCache.get(gidKey)
	const lane = classifyClPay({ resolution: input.resolution, rowPubkeyHash, inProjectList, chain, amountWei: input.amountWei })
	memos.set(eventKey, { fingerprint, gen: chain !== null && after ? after.gen : -1, lane, guardianId: input.resolution.guardianId })
	return lane
}

/** Drops the memos of rows that are no longer in their sidecar or lane. */
function pruneMemo(memos: Map<string, RowJudgementMemo>, liveKeys: readonly string[]): void {
	const live = new Set(liveKeys)
	for (const key of [...memos.keys()]) if (!live.has(key)) memos.delete(key)
}

/**
 * a lane row is judged again before it is taken for a flush. When the store now binds its validator and the
 * classifier says bound, the row leaves its lane and joins the payment array (settle). A lane that stays a lane keeps its queue.
 * The row leaves memory only after the pending write is durable, so a failed write cannot drop it.
 */
async function rejudgeLaneRows(readContract: ethers.Contract, pass: ChainReadPass): Promise<void> {
	absorbGuardianChanges()
	if (!poolLaneQueue.size && !projectLaneQueue.size) {
		laneRowMemo.clear()
		return
	}
	const projectHashes = projectPubkeyHashSet()
	const laneBlocked = laneBlockedKeySet(peekLatestState())
	const bound: Array<{ row: LaneQueueRow; guardianId: bigint }> = []
	// a row whose judgement names the other lane (a project-lane row that is now zero-beneficiary or pool-judged, or the reverse)
	// changes lane here, before any intent is persisted. A non-bound row is judged too: judgeRowMemo reads no chain for it.
	const crossLane: Array<{ row: LaneQueueRow; lane: 'pool' | 'project_wallet' }> = []
	const lanes = [...poolLaneQueue.values(), ...projectLaneQueue.values()]
	await prefetchJudgements(readContract, lanes.map((r) => ({ validatorIndex: r.validatorIndex, blockNumber: r.blockNumber })))
	// a row is judged again only when its local answer changed or its guardian id's chain answer is missing or dirty.
	for (const row of lanes) {
		const key = row.eventKey.toLowerCase()
		const { resolution, binding } = resolveForJudgement(row.validatorIndex, row.blockNumber)
		const lane = await judgeRowMemo(
			laneRowMemo,
			key,
			{ resolution, binding, amountWei: row.amount, unconfirmedUnbound: row.unconfirmedUnbound === true },
			projectHashes,
			readContract,
			pass
		)
		if (lane.lane === 'bound') bound.push({ row, guardianId: lane.guardianId })
		else if ((lane.lane === 'pool' || lane.lane === 'project_wallet') && (lane.lane === 'pool') !== poolLaneQueue.has(key)) {
			crossLane.push({ row, lane: lane.lane })
		}
	}
	pruneMemo(laneRowMemo, lanes.map((r) => r.eventKey.toLowerCase()))
	let crossed = 0
	for (const { row, lane } of crossLane) if (enqueueLaneRow(lane, row, laneBlocked)) crossed += 1
	if (crossed > 0) logger(Colors.cyan(`[validatorClRewardPayout] lane rows moved to the lane their judgement names=${crossed}`))
	// A key that is blocked (held, credited or in flight) stays where it is: flushLaneQueues drops blocked rows on its own pass.
	const movable = bound.filter(({ row }) => !laneBlocked.has(row.eventKey.toLowerCase()))
	if (!movable.length) return
	// no pending write while the intent sidecar is unusable or unbound: the rows stay in their lanes.
	if ((await unfinishedWithdrawKeysForSettle()) === null) return
	await mutateState((s) => {
		const present = new Set(s.pending.map((p) => p.eventKey.toLowerCase()))
		const outside = new Set(pendingOutsideWithdrawIntents(movable.map(({ row }) => row)).map((row) => row.eventKey.toLowerCase()))
		const add: PendingEntryJson[] = movable
			.filter(({ row }) => !present.has(row.eventKey.toLowerCase()) && outside.has(row.eventKey.toLowerCase()))
			.map(({ row, guardianId }) => ({
				guardianId: String(guardianId),
				amount: row.amount.toString(),
				eventKey: row.eventKey.toLowerCase(),
				blockNumber: row.blockNumber,
				withdrawalIndex: row.withdrawalIndex,
				scanLine: row.scanLine,
			}))
		return { ...s, pending: [...s.pending, ...add] }
	}, 'rejudgeLaneRows')
	for (const { row } of movable) {
		poolLaneQueue.delete(row.eventKey.toLowerCase())
		projectLaneQueue.delete(row.eventKey.toLowerCase())
		laneRowMemo.delete(row.eventKey.toLowerCase())
	}
	// the row's home is the pending entry, written above; its sidecar copy can go now.
	tombstoneLaneSidecarCopies(
		movable.map(({ row }) => row.eventKey),
		'promoted_to_pending'
	)
	logger(Colors.cyan(`[validatorClRewardPayout] lane rows re-judged bound and moved to the payment array=${movable.length}`))
}

/**
 * A key a memory lane holds, or a row of an unfinished withdraw intent. The unfinished key set is
 * the caller's, read once per pass (withdrawUnfinishedKeySet), not rebuilt for each key.
 */
function laneHoldsKey(lowerKey: string, unfinished: ReadonlySet<string>): boolean {
	return poolLaneQueue.has(lowerKey) || projectLaneQueue.has(lowerKey) || unfinished.has(lowerKey)
}

function unpaidLaneBlocks(): number[] {
	const blocks: number[] = []
	for (const row of poolLaneQueue.values()) blocks.push(row.blockNumber)
	for (const row of projectLaneQueue.values()) blocks.push(row.blockNumber)
	for (const block of withdrawUnfinishedBlocksNow()) blocks.push(block)
	return blocks
}

/**
 * the unresolved-sidecar copy of a lane row is tombstoned only once the row has a durable home: its holds, a pending
 * row, or a blocked key. Until then the sidecar keeps the copy, so a restart rebuilds the lane from it.
 */
function tombstoneLaneSidecarCopies(keys: readonly string[], why: string): void {
	if (!keys.length) return
	sidecarForState().tombstone(
		keys.map((k) => k.toLowerCase()),
		why
	)
}

function projectPubkeyHashSet(): Set<string> {
	if (projectPubkeyHashesCache) return projectPubkeyHashesCache
	const file = defaultProjectPubkeysFile()
	const keys = loadProjectPubkeys(file, GUARDIAN_PROJECT_PUBKEYS_SHA256, GUARDIAN_PROJECT_PUBKEYS_COUNT)
	projectPubkeyHashesCache = new Set(keys.map((pk) => ethers.keccak256(pk).toLowerCase()))
	return projectPubkeyHashesCache
}

/**
 * Startup pins: mining pool, project wallet, and 2000 pubkeys.
 * Env overrides must equal the canonical constants or start is refused.
 */
function pinClPayRoutingAtStart(): void {
	try {
		// The VDR proxy environment may only confirm the canonical address; another value refuses start.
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


/**
 * Count rows that occupy the pay queue Q.
 * Includes payment-array pending, pool/project lanes under 1 CNET floor, retry parked, and open settle intents.
 * Excludes ignore sidecar, explicit holds, and parked exception mirrors (sidecar is the owner).
 */
export function countPayQueue(state: DualCursorState = peekLatestState()): number {
	const held = explicitHoldSets(state).all
	// one row is one unit of Q. A lane row keeps its sidecar copy until its holds are durable, and a row moved to pending
	// keeps its copy until the next load, so one key can sit in pending, a lane and the sidecar at once: count the keys once.
	const units = new Set<string>()
	for (const p of state.pending) units.add(p.eventKey.toLowerCase())
	for (const row of poolLaneQueue.values()) units.add(row.eventKey.toLowerCase())
	for (const row of projectLaneQueue.values()) units.add(row.eventKey.toLowerCase())
	// A row of an unfinished withdraw intent is still an unpaid lane row (unpaidLaneBlocks), so it counts in Q as well.
	for (const key of withdrawUnfinishedKeySet()) units.add(key)
	const sidecar = (() => {
		try {
			return sidecarForState()
		} catch {
			return null
		}
	})()
	if (sidecar) {
		for (const key of sidecar.keys()) units.add(key.toLowerCase())
	}
	let n = 0
	for (const key of units) {
		if (!held.has(key)) n += 1
	}
	for (const intent of state.settleIntents ?? []) {
		// every unclosed settle intent counts, review_hold included.
		if (!OPEN_INTENT_STATUSES.has(intent.status)) continue
		n += 1
	}
	return n
}


async function recordLaneHolds(eventKeys: readonly string[]): Promise<void> {
	const keys = [...new Set(eventKeys.map((k) => k.toLowerCase()).filter((k) => /^0x[0-9a-f]{64}$/.test(k)))]
	if (!keys.length) return
	await mutateState((s) => holdEventKeys(s, keys), 'recordLaneHolds')
}

/**
 * The holds writer of the withdraw engine. One atomic write of all the batch's keys. The sidecar copies go after the holds
 * are durable. A failed write throws: the intent stays CONFIRMED and the next pass writes the holds again. It never broadcasts.
 */
async function writeWithdrawHolds(keys: readonly string[]): Promise<void> {
	const unique = [...new Set(keys.map((k) => k.toLowerCase()))]
	await recordLaneHolds(unique)
	// The holds are durable, so the sidecar copies go after them. A failed tombstone leaves a copy that the next promotion pass tombstones.
	try {
		tombstoneLaneSidecarCopies(unique, 'lane_holds_written')
	} catch (e) {
		logger(Colors.red(`[validatorClRewardPayout] ALERT lane_sidecar_tombstone_failed n=${unique.length}: ${(e as Error).message}; the next pass tombstones the held copies`))
	}
}

/**
 * Returns the rows of a batch the signer refused (the engine's releaseRows). The scan goes back to the block below the lowest row, or to the
 * paid prefix B when that is higher, so the rows are read again. The rollback is one ledger write: a write that fails throws, and the engine
 * keeps the record OPEN. Once it is written, the rows' keys sit out of the next batch once (withdrawMemo.returnedSkip).
 */
async function releaseWithdrawRows(rows: readonly WithdrawBatchRow[]): Promise<void> {
	if (!rows.length) throw new Error('WITHDRAW_RETURN_ROWS_EMPTY')
	const cut = Math.min(...rows.map((row) => row.block)) - 1
	await mutateState((state) => rollbackScanToV3(state, cut), 'releaseWithdrawRows')
	scanInvalidations++
	for (const key of withdrawEventKeysOf(rows)) withdrawMemo.returnedSkip.add(key)
}

/**
 * The signer transport of the withdraw engine. The offer is one signed admission on the CL payment
 * route; the status is the signer's local socket status. Each has a test seam.
 */
function assertWithdrawSendable(record: WithdrawIntentRecord, keyArray: string): void {
	if (!withdrawSidecarRef || stateWriteUncertain || reporterStopping || pendingStopRequests ||
		(residentClaimStopProjection && !residentStopReleased)) throw new Error('WITHDRAW_SOURCE_UNAVAILABLE')
	withdrawSidecarRef.assertOffer(record, keyArray)
	const paid = explicitHoldSets(peekLatestState()).all
	if (withdrawEventKeysOf(record.rows).some(event => paid.has(event))) throw new Error('WITHDRAW_EVENT_ALREADY_PAID')
}

async function offerWithdrawBatch(record: WithdrawIntentRecord, onLeave?: () => void, signal?: AbortSignal, context?: FlushRunContext): Promise<WithdrawOfferOutcome> {
	const config = readVdrSignerConfig()
	if (!config) return { kind: 'unknown', reason: 'signer_not_configured' }
	try {
		assertWithdrawSendable(record, config.keyArray)
		return await offerClWithdraw(config.guardedPayment, config.keyArray, CONET_VALIDATOR_DEPOSIT_REDEEM, record, signerFaultPauseNow, () => {
			assertWithdrawSendable(record, config.keyArray)
			onLeave?.()
		},
			(cls) => context && (!context.isCurrent() || context.signal?.aborted) ? undefined : reportSignerFact(offerReplyEvent({ lane: 'withdraw', key: record.key }, cls)), signal)
	} catch (error) {
		// A standby refusal: nothing left, so the record stays OPEN and waits. It is no signer answer and is not reported.
		if (error instanceof SignerStandbyRefused) return { kind: 'waiting' }
		throw error
	}
}

/**
 * Withdraw offers leave through the unified CL pool (C2b), one lease at a time, with the settlement offers. A new batch and a same-key
 * reoffer both wait for their lease: the pump grants them in the pool's order. A lease binds its key before the POST, marks the POST as
 * leaving at the moment it is about to be sent, and is finished with the outcome mapped below. An offer that did not leave is never
 * handed to the signer.
 */
type FlushRunContext = { isCurrent(): boolean; signal?: AbortSignal }
type FlushRoundBudget = { batchesOffered: number }
type WithdrawTicket = { lease: OfferLease<ClPoolDatum>; leaving: boolean; finished: boolean }
type WithdrawWaiter = { record: WithdrawIntentRecord; context?: FlushRunContext; resolve: (outcome: WithdrawOfferOutcome) => void }

/** Withdraw offers waiting for their lease, in arrival order. A lease resolves the first waiter of its record. */
const withdrawWaiters: WithdrawWaiter[] = []
/** Keys this process has bound, by record key. Released by reconcile once the record is no longer OPEN. */
const withdrawBoundKeys = new Map<string, SubmissionKey>()
let withdrawSidecarRef: WithdrawIntentSidecar | null = null

function withdrawKeyOf(record: WithdrawIntentRecord): SubmissionKey {
	return { lane: 'withdraw', paymentKey: record.key, fingerprint: record.key }
}

function leaveWithdrawTicket(ticket: WithdrawTicket): void {
	if (ticket.leaving) return
	clPool.markPostLeaving(ticket.lease)
	ticket.leaving = true
}

/**
 * The gas standby follows the signer's readiness answer (cluster.gasStandby), with the signer's own since. Only a change of state is recorded,
 * so a repeated answer does not renew the revision. An unreadable answer, or one that states no gas standby, leaves the state as it is.
 */
function noteGasStandbyFromReadiness(read: ClLaneReadinessRead): void {
	const gas = gasStandbyOf(read)
	if (gas === null || gas.active === gasState().active) return
	noteGasSignal(gas.active ? { active: true, since: gas.since } : { active: false, since: null })
}

/**
 * Reads the cluster readiness for one lane, reports its events and notes the gas standby the signer states. The read is over the signer's
 * local socket; without one nothing is reported. A signer that does not know the request stands the lane by at once (readinessEvents).
 */
async function refreshLaneReadiness(lane: 'withdraw' | 'settlement'): Promise<ClLaneReadinessRead> {
	const readiness = await readClLaneReadiness(readVdrSignerConfig()?.socketPath)
	// A lane with no signer socket configured is not a signer fault: nothing is reported for it.
	if (!(readiness.kind === 'unavailable' && readiness.reason === 'signer_socket_not_configured')) {
		await reportSignerFact(...readinessEvents(lane, readinessReadOf(readiness, lane)))
	}
	noteGasStandbyFromReadiness(readiness)
	return readiness
}

/** The pool's outcome of a finished lease. A POST that never left is failed before it; a POST that left maps by the signer's answer. */
function mapWithdrawFinish(ticket: WithdrawTicket, outcome: WithdrawOfferOutcome): PoolOfferOutcome {
	if (!ticket.leaving) return 'failed_before_post'
	switch (outcome.kind) {
		case 'accepted':
			return 'accepted'
		case 'waiting':
		case 'refused':
		case 'returned':
		case 'gas':
			return 'busy'
		case 'rejected':
		case 'unknown':
			return 'uncertain'
	}
}

/** Releases bound keys whose record is no longer OPEN. Runs only while no lease is out. */
function reconcileWithdrawPool(sidecar: WithdrawIntentSidecar): void {
	for (const [recordKey, key] of withdrawBoundKeys) {
		const live = sidecar.get(recordKey)
		if (live !== undefined && live.status === 'OPEN') continue
		clPool.observeTerminal(key, Date.now())
		withdrawBoundKeys.delete(recordKey)
	}
}

/** One offer under its lease. The record is posted only while it is still OPEN at grant time. */
async function runWithdrawLease(record: WithdrawIntentRecord, ticket: WithdrawTicket, context?: FlushRunContext): Promise<WithdrawOfferOutcome> {
	if (context && !canApplyLeaseCompletion(ticket.finished, context.isCurrent() && !context.signal?.aborted)) return { kind: 'waiting' }
	const live = withdrawSidecarRef?.get(record.key)
	if (live === undefined || live.status !== 'OPEN' || stateWriteUncertain) return { kind: 'waiting' }
	const outcome = await offerWithdrawBatch(live, () => {
		if (context && !context.isCurrent()) throw new Error('CL_WORKER_GENERATION_STALE')
		if (context?.signal?.aborted) throw new Error('CL_WORKER_GENERATION_ABORTED')
		leaveWithdrawTicket(ticket)
	}, context?.signal, context)
	if (context && !canApplyLeaseCompletion(ticket.finished, context.isCurrent() && !context.signal?.aborted)) return { kind: 'waiting' }
	return outcome
}

/**
 * One granted lease of a withdraw slot. The first waiter of the record takes the outcome. A lease without a waiter is never posted. A lease
 * that is busy or failed before the POST gives its key back, so the engine offers the record again on its next pass.
 */
async function runWithdrawSlotLease(lease: OfferLease<ClPoolDatum>, fallbackContext?: FlushRunContext): Promise<void> {
	const datum = lease.draft?.data
	if (datum?.kind !== 'withdraw') {
		clPool.finish(lease, 'failed_before_post', Date.now())
		return
	}
	const record = datum.record
	const key = withdrawKeyOf(record)
	const index = withdrawWaiters.findIndex((w) => w.record.key === record.key)
	const waiter = index >= 0 ? withdrawWaiters.splice(index, 1)[0] : undefined
	const context = waiter?.context ?? fallbackContext
	const ticket: WithdrawTicket = { lease, leaving: false, finished: false }
	activePoolLeaseRelease = () => {
		if (ticket.finished) return
		finishTimedOutLease((outcome) => {
			clPool.finish(lease, outcome, Date.now())
			if (!ticket.leaving && outcome === 'failed_before_post') {
				clPool.observeTerminal(key, Date.now())
				withdrawBoundKeys.delete(record.key)
			}
		}, ticket.leaving, () => {
			ticket.finished = true
			waiter?.resolve(ticket.leaving ? { kind: 'unknown', reason: 'post_timeout' } : { kind: 'waiting' })
		})
	}
	let outcome: WithdrawOfferOutcome = { kind: 'waiting' }
	try {
		// Bound even without a waiter, so the finish below removes this slot by its own key and no other slot.
		clPool.bind(lease, key)
		withdrawBoundKeys.set(record.key, key)
		if (waiter !== undefined) outcome = await runWithdrawLease(waiter.record, ticket, context)
	} catch (error) {
		outcome = { kind: 'unknown', reason: 'offer_threw: ' + (error as Error).message }
	}
	if (!canApplyLeaseCompletion(ticket.finished, context ? context.isCurrent() && !context.signal?.aborted : true)) return
	const finalOutcome = mapWithdrawFinish(ticket, outcome)
	if (!ticket.finished) {
		clPool.finish(lease, finalOutcome, Date.now())
		ticket.finished = true
	}
	if (finalOutcome === 'busy' || finalOutcome === 'failed_before_post') {
		clPool.observeTerminal(key, Date.now())
		withdrawBoundKeys.delete(record.key)
		abandonWithdrawWaiters(record.key)
	} else {
		// A queued duplicate is not a new authorization. Keep the original binding under observation.
		abandonWithdrawWaiters(record.key, true)
	}
	waiter?.resolve(outcome)
}

/**
 * Answers the waiters not granted by the pump, with 'waiting', and removes them from the list. A waiter outlives no pump that could serve it, and a
 * waiter removed here is never posted by a later lease. The engine offers again on its next pass.
 */
function abandonWithdrawWaiters(recordKey?: string, observing = false): void {
	const kept: WithdrawWaiter[] = []
	for (const waiter of withdrawWaiters) {
		if (recordKey === undefined || waiter.record.key === recordKey) waiter.resolve(observing ? { kind: 'unknown', reason: 'already_bound' } : { kind: 'waiting' })
		else kept.push(waiter)
	}
	withdrawWaiters.length = 0
	withdrawWaiters.push(...kept)
}

/**
 * The offer of one record through the unified pool. A record not yet bound gets a slot; a bound record is reoffered under its key. The
 * caller gets the signer's outcome once its own lease has finished.
 */
async function offerWithdrawThroughPool(record: WithdrawIntentRecord, context?: FlushRunContext, terminalRetry = false): Promise<WithdrawOfferOutcome> {
	if (context && !context.isCurrent()) return { kind: 'waiting' }
	if (withdrawBoundKeys.has(record.key)) {
		if (!terminalRetry || !clPool.requestReoffer(withdrawKeyOf(record), 'terminal_retry_allowed', Date.now())) {
			return { kind: 'unknown', reason: 'already_bound' }
		}
	} else {
		const id = clPool.enqueue({ lane: 'withdraw', route: CONET_VALIDATOR_DEPOSIT_REDEEM, rowKeys: withdrawEventKeysOf(record.rows), data: { kind: 'withdraw', record }, regroupable: false }, Date.now())
		// The rows are owned by a slot still in the pool. Nothing has been posted, so the engine offers again on its next pass.
		if (id === null) return { kind: 'waiting' }
	}
	let resolveOutcome: (outcome: WithdrawOfferOutcome) => void = () => undefined
	const outcome = new Promise<WithdrawOfferOutcome>((resolve) => {
		resolveOutcome = resolve
	})
	withdrawWaiters.push({ record, context, resolve: resolveOutcome })
	// A pump already running on the pool takes this waiter in its next round; otherwise this call runs the pump. Waiters the pump does not grant are answered 'waiting' when it ends.
	settlementRerunRequested = true
	await pumpSettlementPool(() => signerFaultPauseNow(), context)
	return outcome
}

async function statusWithdrawBatch(key: string, isCurrent: () => boolean): Promise<WithdrawStatusAnswer> {
	// The status is read from the signer's proof (signer_getClWithdrawProof). Its standby events are reported as the settlement proof's are.
	const read = await readClWithdrawProof(readVdrSignerConfig()?.socketPath, key)
	if (!isCurrent()) return { kind: 'unavailable', reason: 'stale_worker' }
	await reportSignerFact(...withdrawProofEvents({ lane: 'withdraw', key }, read))
	return proofToStatus(read)
}

/**
 * the pre-send recheck of one batch (at most 50 rows). The guardianDb journal is taken again first, so an id invalidated since the
 * rejudge is read again here. This pass has its own chain-read map: each distinct guardian id is read at most once, and a clean cached answer
 * is used without a read (guardianChainFor). A row is sent only when its fresh judgement is the lane it sits in; any other row (bound, ignored,
 * retry, or not in a lane) is left out of this batch and stays where it is.
 *
 * This recheck makes no fresh chain read for a guardian id with no journal entry.
 * Two windows are accepted, and tests fix them:
 *  (a) event window: a change that emits an event reaches the store when its window is followed. The follow reads up to the finalized head
 *      (GUARDIAN_CONFIRMATION_DEPTH = 0) on a timer of GUARDIAN_FOLLOW_TICK_MS (15 s). The gap is the finalized lag plus at most one follow tick.
 *  (b) silent window: a market transfer of a non-active or unregistered guardian id emits no event. It reaches the store at the next full
 *      patrol, every GUARDIAN_PATROL_EVERY_MS (6 h). No send-time read is made for it.
 * Without a journal entry the cached answer is used and nothing is read. With one, the answer is read again (guardianChainFor).
 */
async function recheckBatchBeforeSend(rows: readonly WithdrawBatchRow[], readContract: ethers.Contract): Promise<WithdrawBatchRow[]> {
	absorbGuardianChanges()
	const projectHashes = projectPubkeyHashSet()
	const pass: ChainReadPass = new Map()
	const sendable: WithdrawBatchRow[] = []
	await prefetchJudgements(readContract, rows.flatMap((row) => {
		const lane = poolLaneQueue.get(withdrawalEventKey(row.block, row.idx).toLowerCase()) ?? projectLaneQueue.get(withdrawalEventKey(row.block, row.idx).toLowerCase())
		return lane ? [{ validatorIndex: lane.validatorIndex, blockNumber: lane.blockNumber }] : []
	}))
	for (const row of rows) {
		const key = withdrawalEventKey(row.block, row.idx).toLowerCase()
		const lane = poolLaneQueue.get(key) ?? projectLaneQueue.get(key)
		if (!lane) continue
		const expected = poolLaneQueue.has(key) ? 'pool' : 'project_wallet'
		const { resolution, binding } = resolveForJudgement(lane.validatorIndex, lane.blockNumber)
		// a row the chain check confirmed unbound keeps that verdict here, so it is not dropped as unconfirmed.
		const judged = await judgeRowMemo(
			laneRowMemo,
			key,
			{ resolution, binding, amountWei: row.amountWei, unconfirmedUnbound: lane.unconfirmedUnbound === true },
			projectHashes,
			readContract,
			pass
		)
		if (judged.lane === expected) sendable.push(row)
		else logger(Colors.yellow(`[validatorClRewardPayout] pre-send recheck left a row out of this batch: judged=${judged.lane} lane=${expected} key=${key}`))
	}
	return sendable
}

/**
 * The withdraw engine's gas signal only raises the gas standby on a gas-price refusal. Nothing here lowers it: the readiness read ends it, and an
 * accepted offer does not. A raise that is already standing keeps its since.
 */
function raiseWithdrawGasStandby(active: boolean): void {
	if (active && !gasState().active) noteGasSignal({ active: true, since: Date.now() })
}

/**
 * The withdraw engine's dependencies for this flush. The holds are read from the ledger, the same holds the lanes and the watermark read.
 */
function withdrawEngineFor(sidecar: WithdrawIntentSidecar, context?: FlushRunContext): WithdrawEngineDeps {
	const isCurrent = () => !context || context.isCurrent() && !context.signal?.aborted
	withdrawSidecarRef = sidecar
	return {
		sidecar,
		keyArray: readVdrSignerConfig()?.keyArray ?? '',
		isCurrent,
		offer: (record, terminalRetry) => offerWithdrawThroughPool(record, context, terminalRetry),
		observeOpen: (record) => {
			if (!isCurrent() || withdrawBoundKeys.has(record.key)) return
			const key = withdrawKeyOf(record)
			clPool.trackOutstanding(key, Date.now())
			withdrawBoundKeys.set(record.key, key)
		},
		status: (key) => statusWithdrawBatch(key, isCurrent),
		writeHolds: writeWithdrawHolds,
		holdsContain: (keys) => {
			const all = explicitHoldSets(peekLatestState()).all
			return keys.every((k) => all.has(k.toLowerCase()))
		},
		holdsSnapshot: () => explicitHoldSets(peekLatestState()).all,
		releaseRows: releaseWithdrawRows,
		gasSignal: raiseWithdrawGasStandby,
		parentCommitted: (key) => reportSignerFact(parentCommittedEvent({ lane: 'withdraw', key })),
		// Observation only: written to the existing log. A throw is swallowed by the engine; nothing reads it back and no count is kept.
		report: (observation) => { logger(`[validatorClRewardPayout] ${withdrawObservationLine(observation)}`) },
		alert: (message) => {
			logger(Colors.red(`[validatorClRewardPayout] ALERT ${message}`))
		},
		memo: withdrawMemo,
	}
}

/**
 * the sidecar is bound to the ledger's laneIntentSidecarId before any offer or new batch. An unusable or unbound sidecar gives
 * null and the lanes stay closed (fail closed). The binding is written once per file. A failed binding write leaves it unbound; the next pass
 * tries again and the header of an empty sidecar is adopted (decideWithdrawBinding).
 */
async function bindWithdrawIntentSidecar(): Promise<WithdrawIntentSidecar | null> {
	const sidecar = withdrawIntentSidecarRaw()
	// An unusable sidecar is never bound, whatever it was bound to before: it gives null, as an unbound sidecar does (fail closed).
	if (sidecar.unavailable) return null
	if (withdrawIntentCache?.bound) return sidecar
	const decision = decideWithdrawBinding({
		usable: sidecar.unavailable === null,
		headerId: sidecar.header,
		recordCount: sidecar.count(),
		ledgerId: peekLatestState().metrics.laneIntentSidecarId,
	})
	if (decision.verdict === 'unusable') {
		logger(Colors.red(`[validatorClRewardPayout] ALERT withdraw_intent_sidecar_unbound reason=${decision.reason}; lane payments stay closed`))
		return null
	}
	try {
		if (decision.verdict === 'init') sidecar.writeHeader(randomBytes(16).toString('hex'))
		const id = sidecar.header
		if (id === null) return null
		if (decision.verdict !== 'ok') {
			await mutateState((s) => ({ ...s, metrics: { ...s.metrics, laneIntentSidecarId: id } }), 'bindWithdrawIntentSidecar')
		}
	} catch (e) {
		logger(Colors.red(`[validatorClRewardPayout] ALERT withdraw_intent_binding_failed: ${(e as Error).message}; lane payments stay closed`))
		return null
	}
	if (withdrawIntentCache) withdrawIntentCache.bound = true
	return sidecar
}

/**
 * Compacts the intent sidecar once enough CLOSED records have accumulated. A record is dropped only when every one of its
 * rows is in the ledger holds (it is durable). The sidecar keeps the header and every unfinished record (WithdrawIntentSidecar.compact). A failure that leaves the sidecar unusable keeps the lanes closed (the caller stops the flush).
 */
function maybeCompactWithdrawIntents(sidecar: WithdrawIntentSidecar): void {
	// A sidecar that is unusable is not compacted. Nothing is compacted while a ledger write is uncertain: the holds read below could be
	// ahead of the disk.
	if (sidecar.unavailable || stateWriteUncertain) return
	// After a failed compaction that left the sidecar usable, the flushes of the backoff skip the attempt (counted per flush).
	if (compactBackoffFlushes > 0) {
		compactBackoffFlushes -= 1
		return
	}
	if (sidecar.closedCount() < WITHDRAW_COMPACT_CLOSED_MIN) return
	const held = explicitHoldSets(peekLatestState()).all
	try {
		const dropped = sidecar.compact((record) => record.rows.every((row) => held.has(withdrawalEventKey(row.block, row.idx).toLowerCase())))
		if (dropped > 0) logger(Colors.cyan(`[validatorClRewardPayout] withdraw intent sidecar compacted: dropped=${dropped} kept=${sidecar.count()}`))
	} catch (e) {
		compactBackoffFlushes = WITHDRAW_COMPACT_BACKOFF_FLUSHES
		logger(Colors.red(`[validatorClRewardPayout] ALERT withdraw_intent_compact_failed: ${(e as Error).message}; ${sidecar.unavailable ? 'lane payments stay closed while the sidecar is unusable' : `the sidecar stays usable, next attempt after ${WITHDRAW_COMPACT_BACKOFF_FLUSHES} flushes`}`))
	}
}

/** N's configured part: withdrawBatchRows from CONET_CL_WITHDRAW_BATCH_ROWS (default 50). A malformed value gives 0: nothing is assembled. */
function resolveWithdrawBatchRows(): number {
	const raw = (process.env.CONET_CL_WITHDRAW_BATCH_ROWS ?? '').trim()
	if (!raw) return CL_WITHDRAW_ROWS_DEFAULT
	return /^[1-9][0-9]*$/.test(raw) ? Number(raw) : 0
}

/** The source withdrawal is still the one queued (same index, same proxy, same amount) in its block. */
function withdrawalSourceSame(block: RpcBlock | null, proxyLower: string, row: { block: number; idx: number; amountWei: bigint }): boolean {
	if (!block || !Array.isArray(block.withdrawals) || !blockHashAtHeight(block, row.block)) return false
	const w = block.withdrawals.find((x) => Number(x.index) === row.idx && String(x.address ?? '').toLowerCase() === proxyLower)
	return !!w && BigInt(String(w.amount ?? '0')) * 1_000_000_000n === row.amountWei
}

/** the number of the finalized head, or -1 when it cannot be read. A block at or below it is final and may be cached. */
async function finalizedHeadNumberOrNegative(provider: ethers.JsonRpcProvider): Promise<number> {
	try {
		const head = await provider.getBlock('finalized')
		const n = head ? Number(head.number) : NaN
		return Number.isSafeInteger(n) ? n : -1
	} catch {
		return -1
	}
}

/**
 * the batch of the lanes. The candidates are read in (block, idx) order, and blocks are read only as far as the batch needs
 * (one pass when the first N rows already fit). Each block's admission is the block-cap rule of collect (blockCapAdmittedIndexes).
 */
async function planBatchFromLanes(provider: ethers.JsonRpcProvider, candidates: readonly WithdrawCandidate[], limit: number, vdr: string): Promise<WithdrawPlan> {
	const proxyLower = vdr.toLowerCase()
	const sorted = [...candidates].sort(compareWithdrawRows)
	const blocks = new Map<number, RpcBlock | null>()
	const admission = new Map<number, BlockAdmissionMap>()
	// A block at or below the finalized head is cached by chain id and block number, so later flushes use the cached copy.
	// The finalized head is read once per plan, lazily: just before the first block that is not cached, so a plan of cached blocks reads none. A block at or below it is final and may be cached.
	let finalizedHead: number | null = null
	let end = Math.min(sorted.length, limit)
	for (;;) {
		const head = sorted.slice(0, end)
		for (const c of head) {
			if (blocks.has(c.block)) continue
			let block: RpcBlock | null = finalizedBlockCache.get(finalizedBlockKey(c.block)) ?? null
			if (block === null) {
				finalizedHead ??= await finalizedHeadNumberOrNegative(provider)
				block = await fetchBlockWithWithdrawals(provider, c.block)
				if (block !== null && blockHashAtHeight(block, c.block) && finalizedHead >= 0 && c.block <= finalizedHead) {
					if (finalizedBlockCache.size >= FINALIZED_BLOCK_CACHE_MAX) finalizedBlockCache.clear()
					finalizedBlockCache.set(finalizedBlockKey(c.block), block)
				}
			}
			blocks.set(c.block, block)
			admission.set(c.block, block && Array.isArray(block.withdrawals) && blockHashAtHeight(block, c.block) ? blockCapAdmittedIndexes(blockCapRowsOf(block, proxyLower)) : null)
		}
		const judged = head.map((c) => ({ ...c, sourceSame: withdrawalSourceSame(blocks.get(c.block) ?? null, proxyLower, c) }))
		const plan = planWithdrawBatch(judged, limit, admission)
		if (plan.rows.length >= limit || end >= sorted.length) return plan
		end = Math.min(sorted.length, end + limit)
	}
}

/**
 * Whether the judgement a row was made on still stands. Its local answer is read again now, with no chain read, and must give the
 * fingerprint the memo holds: a validator whose binding changed in the store after the judgement fails here, even when the row was judged
 * without a guardian id. For a bound row, its guardian id is not dirty in the journal and the chain answer it was judged on is still the
 * cached one. A row judged without a chain answer has no such answer to check. Called after absorbGuardianChanges.
 */
function judgementStillStands(lowerKey: string, lane: LaneQueueRow, amountWei: bigint, projectHashes: ReadonlySet<string>): boolean {
	const memo = laneRowMemo.get(lowerKey)
	if (!memo) return false
	const { resolution, binding } = resolveForJudgement(lane.validatorIndex, lane.blockNumber)
	const local = localJudgement({ resolution, binding, amountWei, unconfirmedUnbound: lane.unconfirmedUnbound === true }, projectHashes)
	if (local.fingerprint !== memo.fingerprint) return false
	if (memo.guardianId === null) return true
	const gidKey = memo.guardianId.toString()
	if (guardianChainDirty.has(gidKey)) return false
	return guardianChainCache.get(gidKey)?.gen === memo.gen
}

/**
 * The rows of a batch that may still become an intent, judged synchronously against the lanes, the pending entries, the ledger holds and the
 * unfinished intents (laneBlockedKeySet, the predicate that also admits a row to a lane). A row stays only while it is in the lane it was judged for
 * and its judgement still stands (judgementStillStands, which reads the local answer again). The caller writes the intent with no await in
 * between. Fails closed: with the lanes stopped, or the intent sidecar unbound or unusable, no row is returned.
 */
function rowsStillInLanes(rows: readonly WithdrawBatchRow[]): WithdrawBatchRow[] {
	if (!paymentLaneOpen(peekLatestState())) return []
	if (unfinishedWithdrawKeysOrNull() === null) return []
	const blocked = laneBlockedKeySet(peekLatestState())
	const projectHashes = projectPubkeyHashSet()
	return rows.filter((row) => {
		const key = withdrawalEventKey(row.block, row.idx).toLowerCase()
		const lane = poolLaneQueue.get(key) ?? projectLaneQueue.get(key)
		if (!lane) return false
		const laneTo = poolLaneQueue.has(key) ? pinnedMiningPoolAddress : pinnedProjectWalletAddress
		if (row.to.toLowerCase() !== laneTo.toLowerCase()) return false
		if (blocked.has(key)) return false
		return judgementStillStands(key, lane, row.amountWei, projectHashes)
	})
}

/** The zero-recipient rows already alerted, by event key. One alert per row for the life of the process. */
const invalidRecipientAlerted = new Set<string>()

/**
 * One withdrawNativeBatch per flush (pool and project-wallet rows in one array). No gas gate here: gas is managed by the
 * signer alone, so a flush at any gas price offers its batch. broadcast only when the signer cluster reads withdrawReady (clLaneReadiness.ts); otherwise every lane row waits in its
 * lane and counts in Q (fail closed). the batch is persisted (OPEN) before it is offered, and its holds are written once the signer reports the batch mined
 * (withdraw engine, clWithdrawEngine.ts).
 */
async function flushLaneQueues(provider: ethers.JsonRpcProvider, contractAddr: string, readContract: ethers.Contract, budget: FlushRoundBudget,
	isCurrent: () => boolean = () => true, signal?: AbortSignal): Promise<boolean> {
	// Reports whether this pass read the cluster readiness (the withdraw lane's read), so the settlement pass need not read it again.
	let readinessRead = false
	await flushLaneQueuesPass(provider, contractAddr, readContract, () => {
		readinessRead = true
	}, budget, undefined, isCurrent, signal)
	return readinessRead
}

async function flushLaneQueuesPass(
	provider: ethers.JsonRpcProvider,
	contractAddr: string,
	readContract: ethers.Contract,
	onReadinessRead: () => void,
	budget: FlushRoundBudget,
	batchesLeft = Math.max(0, resolveMaxBatchesPerFlush() - budget.batchesOffered),
	isCurrent: () => boolean = () => true,
	signal?: AbortSignal
): Promise<void> {
	if (!isCurrent()) return
	// A confirmed batch's holds are written first, whatever the gates say: a write never broadcasts.
	const sidecar = await bindWithdrawIntentSidecar()
	// Keys whose record is closed are released while no lease is out.
	if (sidecar && !settlementLeaseActive) reconcileWithdrawPool(sidecar)
	if (sidecar) await settleWithdrawHolds(withdrawEngineFor(sidecar, { isCurrent, signal }))
	if (!paymentLaneOpen(peekLatestState())) return
	const offerPending = sidecar !== null && sidecar.unfinishedStatusCount('OPEN') > 0
	if (batchesLeft < 1 || (!poolLaneQueue.size && !projectLaneQueue.size && !offerPending)) return
	// A key that became blocked (held, pending, exception or intent) is dropped whatever the readiness says: its home is durable.
	const blockedNow = laneBlockedKeySet(peekLatestState())
	const droppedBlocked: string[] = []
	for (const queue of [poolLaneQueue, projectLaneQueue]) {
		for (const k of [...queue.keys()]) {
			if (!blockedNow.has(k)) continue
			queue.delete(k)
			droppedBlocked.push(k)
		}
	}
	// a blocked key's sidecar copy can go now.
	tombstoneLaneSidecarCopies(droppedBlocked, 'lane_blocked_home')
	// no bound intent sidecar (unusable, unbound or a failed binding write): nothing is offered and the rows keep their lanes.
	if (!sidecar) return
	// compaction of the CLOSED records, once enough have accumulated. A compaction that leaves the sidecar unusable stops the flush.
	maybeCompactWithdrawIntents(sidecar)
	if (sidecar.unavailable) return
	// Fail closed. The readiness is read only when this flush needs the signer. The pass reads the status of each OPEN
	// record and offers again only while the readiness allows it; with no readable answer nothing is sent and the rows keep their place.
	const readiness = await refreshLaneReadiness('withdraw')
	if (!isCurrent()) return
	onReadinessRead()
	// A signer fault standby closes the lane for sends: the pass only reads status until the standby ends.
	const allowSend = laneMaySend(readiness, signerFaultPauseNow())
	const engine = withdrawEngineFor(sidecar, { isCurrent, signal })
	try {
		await advanceWithdrawIntents(engine, allowSend)
	} catch (e) {
		logger(Colors.red(`[validatorClRewardPayout] ALERT withdraw_intent_pass_failed: ${(e as Error).message}; nothing new is offered this pass`))
		return
	}
	if (!allowSend) {
		const why = readiness.kind === 'unavailable' ? readiness.reason : signerFaultPauseNow() ? 'signer_fault_standby' : 'withdraw_not_ready'
		logger(
			Colors.yellow(
				`[validatorClRewardPayout] lane flush held: lane readiness ${why}; nothing is sent, rows kept pool=${poolLaneQueue.size} project=${projectLaneQueue.size}`
			)
		)
		return
	}

	// The candidates and the limit are judged before any balance read. With no row waiting, or no batch size, nothing
	// is read on the chain.
	const lanes: Array<{ lane: 'pool' | 'project_wallet'; to: string; queue: Map<string, LaneQueueRow> }> = [
		{ lane: 'pool', to: pinnedMiningPoolAddress, queue: poolLaneQueue },
		{ lane: 'project_wallet', to: pinnedProjectWalletAddress, queue: projectLaneQueue },
	]
	// The earlier records were offered, or waited, in the pass above. A new batch is assembled only when the signer states its item ceiling.
	const limit = withdrawRowLimit({
		configRows: resolveWithdrawBatchRows(),
		signerMaxItems: readiness.kind === 'ready' ? readiness.readiness.withdrawMaxItems : null,
	})
	const laneCandidates: WithdrawCandidate[] = []
	for (const { to, queue } of lanes) {
		for (const row of queue.values()) laneCandidates.push({ block: row.blockNumber, idx: row.withdrawalIndex, to, amountWei: row.amount, sourceSame: true })
	}
	// A returned row that is paid (its key is in the holds) leaves the skip set. The rows of a returned batch sit out of this batch once, when other
	// rows wait with them. The skip is consumed only after this batch's intent is durable.
	const heldNow = explicitHoldSets(peekLatestState()).all
	for (const key of [...withdrawMemo.returnedSkip]) if (heldNow.has(key)) withdrawMemo.returnedSkip.delete(key)
	const picked = selectBatchCandidates(laneCandidates, withdrawMemo.returnedSkip, (c) => withdrawalEventKey(c.block, c.idx).toLowerCase())
	const candidates = picked.candidates
	const skippedKeys = picked.skipped
	const consumeSkipped = (): void => {
		for (const k of skippedKeys) withdrawMemo.returnedSkip.delete(k)
	}
	if (!candidates.length) return
	if (limit < 1) {
		logger(
			Colors.yellow(
				`[validatorClRewardPayout] withdraw batch not assembled: N is 0 (signer withdrawMaxItems unknown or withdrawBatchRows invalid); rows kept pool=${poolLaneQueue.size} project=${projectLaneQueue.size}`
			)
		)
		return
	}
	// after a shortfall, the flushes of the backoff read neither gas nor balance (counted per flush, no timer).
	if (Date.now() < shortfallBackoffUntil) {
		logger(Colors.yellow(`[validatorClRewardPayout] lane flush waits after a shortfall: until=${shortfallBackoffUntil}; no gas or balance is read`))
		return
	}

	// The batch is reviewed and planned before any balance read: with an empty plan, a plan refused by the block cap, or a review
	// that leaves no row, the balance is not read. The pre-send review runs on the candidates before the batch is packed, so a row it
	// refuses takes no place under the limit. The block cap still counts the chain block's rows (planBatchFromLanes).
	const reviewedKeys = new Set((await recheckBatchBeforeSend(candidates, readContract)).map((row) => withdrawalEventKey(row.block, row.idx).toLowerCase()))
	if (!isCurrent()) return
	const reviewedCandidates = candidates.filter((c) => reviewedKeys.has(withdrawalEventKey(c.block, c.idx).toLowerCase()))
	const plan = await planBatchFromLanes(provider, reviewedCandidates, limit, contractAddr)
	if (plan.violation) {
		logger(Colors.red(`[validatorClRewardPayout] ALERT withdraw_batch_block_cap_violation block=${plan.violation.block}: nothing is offered, no intent is written`))
		return
	}
	// Zero-recipient rows are never offered and never retried. Each is alerted once and stays in its lane; the other rows go on.
	for (const row of plan.invalid) {
		const key = withdrawalEventKey(row.block, row.idx).toLowerCase()
		if (invalidRecipientAlerted.has(key)) continue
		invalidRecipientAlerted.add(key)
		const lane = poolLaneQueue.has(key) ? 'pool' : projectLaneQueue.has(key) ? 'project_wallet' : 'none'
		logger(Colors.red(`[validatorClRewardPayout] ALERT withdraw_row_recipient_zero block=${row.block} idx=${row.idx} lane=${lane}: the row is never offered and stays in its lane key=${key}`))
	}
	// block_cap rows: ignored, never offered (the same mark as collect).
	for (const row of plan.blockCap) {
		const key = withdrawalEventKey(row.block, row.idx).toLowerCase()
		const lane = poolLaneQueue.get(key) ?? projectLaneQueue.get(key)
		if (!lane) continue
		applyIgnoreMark({
			eventKey: key,
			blockNumber: row.block,
			withdrawalIndex: row.idx,
			validatorIndex: lane.validatorIndex,
			amount: row.amountWei.toString(),
			reason: CL_BLOCK_CAP_REASON,
			scanLine: lane.scanLine,
		})
	}
	// The rows of the plan were reviewed before the pack (above), so they are the rows sent.
	const sendRows = plan.rows
	if (!sendRows.length) return

	// Gas is not read: the signer alone manages gas. The seam sits before the balance read.

	let balance: bigint
	try {
		balance = await provider.getBalance(contractAddr)
	} catch (e) {
		const category = classifyClaimRpcFailure(e)
		logger(Colors.red(`[validatorClRewardPayout] lane VDR balance read failed reason=${category}; keep lane queues`))
		return
	}
	if (!isCurrent()) return

	// Checked synchronously just before the intent is written: nothing is awaited between this check and the durable write (appendOpen runs
	// first inside startWithdrawIntent). A row that left its lane since the recheck is not written; it stays where it is.
	// A guardian id marked during the balance read is taken here, so the memo check in rowsStillInLanes sees it. Each row's local answer is read again there too.
	await prefetchJudgements(readContract, sendRows.flatMap((row) => {
		const lane = poolLaneQueue.get(withdrawalEventKey(row.block, row.idx).toLowerCase()) ?? projectLaneQueue.get(withdrawalEventKey(row.block, row.idx).toLowerCase())
		return lane ? [{ validatorIndex: lane.validatorIndex, blockNumber: lane.blockNumber }] : []
	}))
	absorbGuardianChanges()
	const armed = rowsStillInLanes(sendRows)
	if (!armed.length) return
	// The key is the first of the rows' prefixes that has no record yet. A returned batch keeps its key on record, so its rows are offered again
	// under a new one. When no prefix is free, the rows keep their lanes, and the standing condition is alerted once per process.
	const fresh = dropRowsUntilFreshKey(armed, CL_WITHDRAW_CHAIN_ID, CONET_VALIDATOR_DEPOSIT_REDEEM, (k) => sidecar.get(k) !== undefined)
	if (!fresh) {
		const fullKey = withdrawBusinessKey(CL_WITHDRAW_CHAIN_ID, CONET_VALIDATOR_DEPOSIT_REDEEM, armed)
		const alertId = fullKey + '|returned_wait'
		if (!withdrawMemo.alerted.has(alertId)) {
			withdrawMemo.alerted.add(alertId)
			logger(
				Colors.yellow(
					`[validatorClRewardPayout] ALERT withdraw rows wait: every batch key of these rows is already on record (returned batch); nothing is offered, the rows keep their lanes n=${armed.length} key=${fullKey}`
				)
			)
		}
		return
	}
	const batchRows = fresh.rows
	const key = fresh.key
	const batchTotal = batchRows.reduce((sum, row) => sum + row.amountWei, 0n)
	// Only the final fresh-key prefix is offered, so only that exact batch is compared with the available balance.
	if (batchTotal > balance) {
		// the next flushes wait before they read the balance again (the backoff above).
		shortfallBackoffUntil = Date.now() + WITHDRAW_SHORTFALL_BACKOFF_FLUSHES * resolveClSteadyTickMs(process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_TICK_MS)
		logger(
			Colors.yellow(
				`[validatorClRewardPayout] lanes combined shortfall total=${batchTotal} balance=${balance}; no batch offered, holds not written; next flushes wait ${WITHDRAW_SHORTFALL_BACKOFF_FLUSHES}`
			)
		)
		return
	}
	if (fresh.dropped > 0) {
		logger(Colors.yellow(`[validatorClRewardPayout] withdraw batch re-keyed: ${fresh.dropped} row(s) left out, the key on record is taken; key=${key}`))
	}
	try {
		await startWithdrawIntent(engine, batchRows)
		if (!isCurrent() || signal?.aborted) return
	} catch (e) {
		// Once appendOpen has returned the OPEN record is durable, and the batch belongs to the intent engine. The forced slot then stays used.
		if (sidecar.get(key)) {
			logger(Colors.red(`[validatorClRewardPayout] ALERT withdraw intent is durable, its submit step failed: ${(e as Error).message}; no slot given back, the intent engine continues it key=${key}`))
			consumeSkipped()
			return
		}
		logger(Colors.red(`[validatorClRewardPayout] ALERT withdraw_intent_not_persisted: ${(e as Error).message}; no batch offered, rows kept in their lanes`))
		return
	}
	// The intent is durable: its rows leave the lanes now. From here the intent keeps them blocked (laneBlockedKeySet).
	consumeSkipped()
	if (sidecar.get(key)) {
		budget.batchesOffered += 1
		for (const r of batchRows) {
			const k = withdrawalEventKey(r.block, r.idx).toLowerCase()
			poolLaneQueue.delete(k)
			projectLaneQueue.delete(k)
		}
	}
	logger(Colors.green(`[validatorClRewardPayout] withdraw batch n=${batchRows.length} total=${batchTotal} key=${key}`))
	if (isCurrent() && !signal?.aborted && batchesLeft > 1 && budget.batchesOffered < resolveMaxBatchesPerFlush()) {
		await flushLaneQueuesPass(provider, contractAddr, readContract, onReadinessRead, budget,
			resolveMaxBatchesPerFlush() - budget.batchesOffered, isCurrent, signal)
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


function signerTransportAvailable(): boolean {
	return realTransportAllowed()
}

function usesAutonomousSigner(): boolean {
	return realTransportAllowed()
}

class SyntheticSignerDispatchBlocked extends Error {}

function resolveSignerConfig(): VdrSignerConfig | null {
	return readVdrSignerConfig()
}

async function sendSignerTx(tx: VdrSignerTx): Promise<{ hash: string }> {
	throw new SyntheticSignerDispatchBlocked('CLAIM_LEGACY_SEND_UNAVAILABLE')
}



/** The real signer transport exists only for a resident writer whose STOP was released through the ops entry. */
function realTransportAllowed(): boolean {
	return residentStateWriterLease !== null && residentClaimStopProjection !== null && residentStopReleased
}

async function readSignerReadiness(config: VdrSignerConfig): Promise<SignerReadiness> {
	if (!realTransportAllowed()) return { ready: false, reason: 'not_a_released_resident' }
	return signerReadiness(config)
}

/** Refusals that pass by themselves (locked, rate or budget, busy keys, fee cap, registry, upstream). */
const SIGNER_BACKOFF_MAX_MS = 600_000
let signerBackoffUntil = 0
let signerBackoffMs = 0
/** Set by a signer failure that ends the round: no further batch is offered in the same round. */
let flushRoundStopped = false

function stopFlushRound(reason: string): void {
	flushRoundStopped = true
	extendSignerBackoff(`flush round stopped (${reason})`)
}

function extendSignerBackoff(what: string): void {
	signerBackoffMs = Math.min(SIGNER_BACKOFF_MAX_MS, Math.max(resolveSteadyTickMs(), signerBackoffMs * 2))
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
	return new ethers.Contract(addr, PAYOUT_ABI, provider)
}


export function createClaimRpcProvider(): ethers.JsonRpcProvider {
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
	guardianId: bigint
	amount: bigint
	eventKey: string
	blockNumber: number
	withdrawalIndex: number
	scanLine?: ScanLine
	enqueuedAtMs?: number
}

type SettlementReadyRow = PayoutEntry & { expectedBeneficiary: string }
type SettlementSourceFenceEntry = {
	eventKey: string
	blockNumber: number
	withdrawalIndex: number
	amountWei: string
	guardianId: string
	validatorIndex: number
	blockVersion: string
}
type SettlementSourceFence = { proxyLower: string; entries: SettlementSourceFenceEntry[] }

function sourceBlockVersion(block: RpcBlock, blockNumber: number): string | null {
	const hash = blockHashAtHeight(block, blockNumber)
	if (!hash || !Array.isArray(block.withdrawals)) return null
	return JSON.stringify([hash, block.withdrawals.map((row) => [
		String(row.index ?? ''), String(row.validatorIndex ?? ''), String(row.address ?? '').toLowerCase(), String(row.amount ?? ''),
	])])
}

function sourceFenceEntry(entry: SettlementReadyRow, proxyLower: string): SettlementSourceFenceEntry | null {
	const refuse = (reason: string): null => {
		logger(Colors.yellow(`[validatorClRewardPayout] source fence refused ${reason} eventKey=${entry.eventKey.toLowerCase()} block=${entry.blockNumber}`))
		return null
	}
	const block = settlementSourceBlockCache.get(finalizedBlockKey(entry.blockNumber))
	if (!block) return refuse('finalized_source_missing')
	const blockVersion = sourceBlockVersion(block, entry.blockNumber)
	if (!blockVersion) return refuse('finalized_source_invalid')
	const source = block.withdrawals!.find((row) => Number(row.index) === entry.withdrawalIndex && String(row.address ?? '').toLowerCase() === proxyLower)
	if (!source) return refuse('source_row_missing')
	let amountWei: bigint
	const validatorIndex = Number(source.validatorIndex)
	try { amountWei = BigInt(String(source.amount ?? '0')) * 1_000_000_000n } catch { return refuse('source_amount_invalid') }
	if (!Number.isSafeInteger(validatorIndex) || validatorIndex < 0 || amountWei !== entry.amount) return refuse('source_row_changed')
	try {
		if (blockCapAdmittedIndexes(blockCapRowsOf(block, proxyLower)).get(entry.withdrawalIndex) !== true) return refuse('source_block_cap_changed')
	} catch { return refuse('source_block_cap_unreadable') }
	const { resolution } = resolveGuardianRowWithBinding(validatorIndex, entry.blockNumber)
	if (resolution.kind !== 'bound' || resolution.guardianId !== entry.guardianId) return refuse('source_binding_changed')
	return {
		eventKey: entry.eventKey.toLowerCase(), blockNumber: entry.blockNumber, withdrawalIndex: entry.withdrawalIndex,
		amountWei: entry.amount.toString(), guardianId: entry.guardianId.toString(), validatorIndex, blockVersion,
	}
}

function captureSettlementSourceFence(entries: readonly SettlementReadyRow[], proxy: string): SettlementSourceFence | null {
	const proxyLower = proxy.toLowerCase()
	const sourceEntries: SettlementSourceFenceEntry[] = []
	for (const entry of entries) {
		const source = sourceFenceEntry(entry, proxyLower)
		if (!source) return null
		sourceEntries.push(source)
	}
	return sourceEntries.length ? { proxyLower, entries: sourceEntries } : null
}

function settlementSourceFenceMatches(entries: readonly PayoutEntry[], fence: SettlementSourceFence): boolean {
	if (entries.length === 0) return false
	const expected = new Map(fence.entries.map((row) => [row.eventKey, row]))
	if (expected.size !== fence.entries.length) return false
	for (const entry of entries) {
		const snapshot = expected.get(entry.eventKey.toLowerCase())
		if (!snapshot || snapshot.blockNumber !== entry.blockNumber || snapshot.withdrawalIndex !== entry.withdrawalIndex ||
			snapshot.amountWei !== entry.amount.toString() || snapshot.guardianId !== entry.guardianId.toString()) return false
		const current = sourceFenceEntry(entry as SettlementReadyRow, fence.proxyLower)
		if (!current || current.validatorIndex !== snapshot.validatorIndex || current.blockVersion !== snapshot.blockVersion) return false
	}
	return true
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
let pendingStopRequests = 0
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

// Stable, pre-provisioned sibling, never the rotating projection or the lifetime writer lease.
// No create, chmod or fallback. The parent descriptor owns the lock after the child exits.
let commitLockIdentity: string | undefined
function lockStopPublication(paths: ClaimStopProjectionPaths): number {
	assertStopProjectionParent(paths)
	const file = paths.filePath + '.commit.lock'
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
	try {
		const st = fs.fstatSync(fd, { bigint: true })
		const id = st.dev + ':' + st.ino
		if (!st.isFile() || st.nlink !== 1n || st.uid !== BigInt(currentUid()) || st.gid !== BigInt(paths.gid) ||
			(st.mode & 0o7777n) !== 0o640n || st.dev !== BigInt(paths.parentDev) ||
			(commitLockIdentity !== undefined && commitLockIdentity !== id)) throw new Error('CLAIM_COMMIT_LOCK_IDENTITY')
		const result = spawnSync('/usr/bin/flock', ['-x', '-w', '2', '3'], { stdio: ['ignore','ignore','ignore',fd], timeout: 3000 })
		const named = fs.lstatSync(file, { bigint: true })
		if (result.error || result.status !== 0 || named.dev !== st.dev || named.ino !== st.ino || named.ctimeNs !== st.ctimeNs)
			throw new Error('CLAIM_COMMIT_LOCK_UNAVAILABLE')
		commitLockIdentity = id
		return fd
	} catch (error) { fs.closeSync(fd); throw error }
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
				if (reporterStopping || stateWriteUncertain || pendingStopRequests || !residentStopReleased) throw new Error('challenge reporter unavailable')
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

function clearProjectionFence(paths: ClaimStopProjectionPaths, beforeRemove?: () => boolean): boolean {
	assertStopProjectionParent(paths)
	if (!claimStopFenceOwned || !projectionFencePresent(paths)) throw new Error('CLAIM_STOP_FENCE_OWNERSHIP_UNKNOWN')
	if (beforeRemove && !beforeRemove()) return false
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
	return true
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
	// A writer that died mid-write leaves its temporary file beside the ledger. The lease is held here, so no live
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

function resolveSteadyTickMs(): number {
	return resolveClSteadyTickMs(process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_TICK_MS)
}

function resolveFlushTickMs(): number {
	// The fast timer only applies while there is work. New rows and signer replies also request an immediate flush.
	return resolveClFlushTickMs(process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_TICK_MS)
}

/** Four batches matches the four-wallet, one-block target; operators can bound each pass through config. */
function resolveMaxBatchesPerFlush(): number {
	const n = Number(process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_MAX_BATCHES_PER_FLUSH || 4)
	return Number.isFinite(n) && n >= 1 ? Math.min(64, Math.floor(n)) : 4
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

/**
 * Pack-hash allowlist: listHash = sha256(utf8(newline-joined lowercase eventKeys)).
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
	| 'fresh_start_b' | null = null

/** Source of the state loaded at start, or null before any load. */
export function currentStateLoadSource(): 'file'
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
	}
	return stateCache.state
}

/** Synchronous read of the latest committed state, for decisions with no await before their use. */
export function peekLatestState(): DualCursorState {
	return latestStateSync()
}

/** Jobs enqueued and not yet started. Incremented on enqueue, decremented when a job starts (the slow-commit log reads it). */
let queuedStateJobs = 0
/**
 * Run one job after every earlier job has settled; a rejected job does not block the queue. Each job first yields one macrotask,
 * so timers and socket callbacks run between queued writes. Jobs still run strictly in enqueue order.
 */
function enqueueStateJob<T>(job: () => T): Promise<T> {
	queuedStateJobs += 1
	const run = stateQueue
		.then(() => new Promise<void>((resolve) => setImmediate(resolve)))
		.then(() => {
			queuedStateJobs -= 1
			return job()
		})
	stateQueue = run.catch(() => undefined)
	return run
}

/** One line for a slow state commit (1000 ms or more): fixed labels and numbers only. A logging failure never blocks the commit. */
function logSlowStateCommit(label: string, startedAt: number, blocksMs: number, foldMs: number, writeMs: number, changed: boolean): void {
	const totalMs = Math.round(performance.now() - startedAt)
	if (totalMs < 1000) return
	try {
		logger(`[validatorClRewardPayout] slow state commit label=${label} totalMs=${totalMs} blocksMs=${blocksMs} foldMs=${foldMs} writeMs=${writeMs} queued=${queuedStateJobs} changed=${changed}`)
	} catch { /* ignored */ }
}

/**
 * Serial state merge: the only writer of the ledger file.
 * `fn` is synchronous (no await, no RPC): it receives the latest committed state and returns the next one.
 * Returning the same object means "no change" and skips the write. Callers do RPC / sign / broadcast
 * outside and merge the result here, so no state is held across an await.
 */
export function mutateState(fn: (latest: DualCursorState) => DualCursorState, label?: string): Promise<DualCursorState> {
	return commitStateMutation(fn, undefined, label)
}

/**
 * In-process scan invalidation generation: cursor-lowering writes increment it in commitStateMutation, and a boundary reorg
 * increments it even when both cursors stay put because paid ranges may be revoked. Scans note it when planning their range.
 * Kept in memory: scans and rollbacks run in the one process that holds the ledger.
 */
let cursorRollbacks = 0
/** Successful returned-row handoffs invalidate scans even when the rollback leaves both cursors unchanged. */
let scanInvalidations = 0

/** Why a scan may not write what it read: a cursor went back while it read, or, without that, its line is elsewhere. */
export type ScanDiscardReason = 'rollback' | 'cursor_mismatch' | 'stop'
/** One scan as planned. `refused` is set by the commit that may not write. */
type ScanTicket = { rollbacks: number; invalidations: number; refused?: ScanDiscardReason; poolEpoch?: number }

/**
 * Null when the scan may write, asked inside that very write: no cursor has gone back since the range was planned, and the
 * cursor of its line is still the expected one. The cursor alone is not enough: a rollback of the other line may leave it
 * where it was, and after a rollback it can be brought back to the same height over blocks read before the chain changed.
 */
function scanRefusal(state: DualCursorState, line: ScanLine, cursor: number, ticket: ScanTicket): ScanDiscardReason | null {
	if (cursorRollbacks !== ticket.rollbacks || scanInvalidations !== ticket.invalidations) return 'rollback'
	// STOP set while the range was read. The cursor does not move and nothing of the range is written.
	if (state.signerControl?.stop === true) return 'stop'
	return (line === 'historical' ? state.historicalCursor : state.realtimeCursor) === cursor ? null : 'cursor_mismatch'
}

/** This many discarded steps in a row on one line turn the alert red. */
const SCAN_DISCARD_RED_AFTER = 3
type LineDiscards = { inARow: number; rollback: number; cursorMismatch: number }
const noDiscards = (): Record<ScanLine, LineDiscards> => ({ historical: { inARow: 0, rollback: 0, cursorMismatch: 0 }, realtime: { inARow: 0, rollback: 0, cursorMismatch: 0 } })
/** Since this process started; read through the ops entry's status. Not part of the ledger. */
let scanDiscards = noDiscards()

function noteScanDiscarded(line: ScanLine, from: number, to: number, reason: ScanDiscardReason, paidRangeSkip = false): void {
	const count = scanDiscards[line]
	count.inARow++
	if (reason === 'rollback') count.rollback++
	else if (reason === 'cursor_mismatch') count.cursorMismatch++
	const why = reason === 'rollback'
		? paidRangeSkip
			? 'reason=rollback: an invalidation made the old paid-range plan stale before its skip could commit'
			: 'reason=rollback: the ledger was rolled back while the range was read'
		: reason === 'stop'
			? 'reason=stop: STOP was set while the range was read; nothing is written and the next step pauses'
			: 'reason=cursor_mismatch: ABNORMAL, no rollback, yet the cursor of this line is not where the range was planned (a late step of this line, or a defect)'
	const nextAction = paidRangeSkip ? 'the old paid-range plan is void; the next step replans' : 'the range is read again'
	const text = `[validatorClRewardPayout] ALERT ${line} scan ${from}..${to} discarded, nothing of it is written; ${nextAction}; ${why}; ` +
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

/** The persisted view last written or loaded for a ledger file. A commit whose view is unchanged does not write. */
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

/** Size of the persisted ledger as last read or written. Above 4 MB it warns; above 64 MB new scans are refused. */
let ledgerDiskBytes = 0
function noteLedgerBytes(bytes: number): void {
	ledgerDiskBytes = bytes
	const status = ledgerSizeStatus(bytes)
	if (status === 'warn') logger(Colors.yellow(`[validatorClRewardPayout] ledger is ${bytes} bytes, above ${CL_LEDGER_WARN_BYTES}: compact it before it reaches ${CL_LEDGER_REFUSE_SCAN_BYTES}`))
}

// Server-local monotonic time only. Never trust a timestamp supplied by the peer.
type ReleaseTiming = { receivedAt: number; stages: Record<string, number> }

function releaseAllowed(release: ReleaseTiming): boolean {
	const age = performance.now() - release.receivedAt
	return Number.isFinite(age) && age >= 0 && age < 30_000 && !pendingStopRequests &&
		!reporterStopping && !stateWriteUncertain && payoutStarted && !!claimChallengeServer && !!residentClaimStopProjection
}

function checkRelease(release: ReleaseTiming): void {
	if (!releaseAllowed(release)) throw new Error('CLAIM_OPS_RELEASE_REFUSED_RESIDENT_NOT_READY')
}

function commitStateMutation(fn: (latest: DualCursorState) => DualCursorState, release?: ReleaseTiming, label = 'unlabelled'): Promise<DualCursorState> {
	return enqueueStateJob(() => {
		const commitStart = performance.now()
		let blocksMs = 0
		let foldMs = 0
		let writeMs = 0
		if (release) {
			release.stages.writerMs = Math.round(performance.now() - release.receivedAt) - release.stages.queueMs
			checkRelease(release)
		}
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
		let publicationLock: number | undefined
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
			}
			// Any mutator entry may alter the current object; revoke preaggregation before calling it.
			reporterCacheHasDurableWriteProof = false
			reporterCacheVersion += 1
			const base = latestStateSync()
			if (release) {
				Object.assign(release.stages, {
					intents: base.settleIntents.length, pending: base.pending.length,
					exceptions: base.exceptions?.length ?? 0, ranges: base.followPaidRanges?.length ?? 0,
				})
			}
			let next = fn(base)
			if (projection && (reporterStopping || pendingStopRequests > 0) && next.signerControl?.stop !== true) {
				next = { ...next, signerControl: { ...(next.signerControl ?? {}), stop: true } }
			}
			// Every mutation folds the watermarks before it is written (a no-op before this run's boundary is set).
			// unpaid pool / project-wallet lane blocks also keep watermark B from advancing.
			// While the intent record did not load in full, the fold is not run: its unfinished rows are unknown, so the watermark stays where it is.
			if (next.version === 3 && !withdrawIntentLoadFailed()) {
				const started = release ? performance.now() : 0
				const newlyConfirmedProofs = next.settleIntents.filter((item) => item.status === 'confirmed' && item.clJob &&
					!base.settleIntents.some((prior) => prior.idempotencyKey === item.idempotencyKey && prior.status === 'confirmed'))
				if (release) {
					release.stages.compareMs = Math.round(performance.now() - started)
					checkRelease(release)
				}
				const blocksStart = performance.now()
				const laneBlocks = unpaidLaneBlocks()
				const foldStart = performance.now()
				blocksMs = Math.round(foldStart - blocksStart)
				next = foldStateV3(next, laneBlocks)
				foldMs = Math.round(performance.now() - foldStart)
				if (release) {
					release.stages.foldMs = Math.round(performance.now() - started) - release.stages.compareMs
					checkRelease(release)
				}
				if (newlyConfirmedProofs.length > 0) {
					const retained = new Set(next.settleIntents.map((item) => item.idempotencyKey))
					const proofRowsToPersist = newlyConfirmedProofs.filter((item) => !retained.has(item.idempotencyKey))
					if (proofRowsToPersist.length > 0) next = { ...next, settleIntents: [...next.settleIntents, ...proofRowsToPersist] }
				}
			}
			if (next === base) {
				logSlowStateCommit(label, commitStart, blocksMs, foldMs, 0, false)
				return base
			}
			assertHoldsNotShrunk(base, next)
			if (release) {
				const stats = release.stages
				stats.computeMs = Math.round(performance.now() - release.receivedAt) - stats.queueMs - stats.writerMs
				checkRelease(release)
			}
			// Every ledger write passes here. Counted before the write: a failed write only costs one more reading of a range.
			if (next.historicalCursor < base.historicalCursor || next.realtimeCursor < base.realtimeCursor) {
				cursorRollbacks++
			}
			// In the resident only the ops entry opens the business STOP; no other writer can, directly or by
			// first editing the cached object.
			const opensStop = next.signerControl?.stop === false
			if (projection && residentClaimStopProjection && opensStop && !residentStopReleased && !release) {
				throw new Error('CLAIM_STOP_RELEASE_ONLY_VIA_OPS_ENTRY')
			}
			if (!opensStop) residentStopReleased = false
			// Every durable ledger mutation closes the signer projection first. A
			// projection that remains OPEN while an ordinary cursor/queue write is
			// in progress could otherwise authorize a background send across a
			// failed or interrupted commit.
			const writeStart = performance.now()
			const projectionWrite = projection !== null
			if (projectionWrite) {
				projectionTransitionStarted = true
				try {
					publicationLock = lockStopPublication(projection!)
					installProjectionFence(projection!)
					writeStopProjection(projection!, true)
				} catch (error) {
					projectionFailure = true
					throw error
				}
			}
			if (release && !releaseAllowed(release)) {
				next = { ...next, signerControl: { ...base.signerControl, stop: true } }
			}
			const file = lease.filePath
			let committed: DualCursorState = {
				...next,
				lastProcessedBlock: next.historicalCursor,
				updatedAt: new Date().toISOString(),
			}
			try {
				// Only a changed persisted view writes. A signer-proof terminal row and the recomputed watermark share this one atomic write.
				writeLedgerIfChanged(file, committed)
				lease.updateLedgerIdentity()
			} catch (error) {
				reporterCacheHasDurableWriteProof = false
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
					if (release && committed.signerControl?.stop === false) {
						// The external projection is fenced and the publication lock is
						// still held. An expired write must never expose an open lane.
						const current = () => releaseAllowed(release)
						let opened = false
						if (current()) {
							writeStopProjection(projection!, false)
							opened = clearProjectionFence(projection!, current)
						}
						if (!opened || !current()) {
							residentStopReleased = false
							installProjectionFence(projection!)
							writeStopProjection(projection!, true)
							committed = { ...committed, signerControl: { ...base.signerControl, stop: true } }
							writeLedgerIfChanged(file, committed)
							lease.updateLedgerIdentity()
							clearProjectionFence(projection!)
						} else {
							residentStopReleased = true
						}
						release.stages.publishMs = Math.round(performance.now() - release.receivedAt) -
							release.stages.queueMs - release.stages.writerMs - release.stages.computeMs
					} else {
						writeStopProjection(projection!, committed.signerControl?.stop !== false)
						clearProjectionFence(projection!)
					}
					projectionTransitionStarted = false
				} catch (error) {
					projectionFailure = true
					throw error
				}
			}
			writeMs = Math.round(performance.now() - writeStart)
			stateCache = { file, state: committed }
			reporterCacheVersion += 1
			reporterCacheHasDurableWriteProof = true
			logSlowStateCommit(label, commitStart, blocksMs, foldMs, writeMs, true)
			return committed
		} catch (error) {
			primaryError = error
			if (release) residentStopReleased = false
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
			if (publicationLock !== undefined) fs.closeSync(publicationLock)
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
	}, 'payment')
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
/** A row alone above the per-block cap can never be signed (the signer refuses any block past the cap): it is said so, apart from the rest. */
function alertRowsAboveSingleLimit(state: DualCursorState): void {
	const capWei = CL_SOURCE_BLOCK_CAP_WEI
	const above = state.pending.filter((p) => BigInt(p.amount) > capWei)
	if (above.length) logger(Colors.red(`[validatorClRewardPayout] ALERT reason=exceeds_block_cap rows_above_the_source_block_cap=${above.length} wei=${above.reduce((a, p) => a + BigInt(p.amount), 0n)} capWei=${capWei}; they stay pending, are not signed and take no place in the payment window`))
}

function signableKeySet(state: DualCursorState): Set<string> {
	// Fail closed: while the intent sidecar is unusable or unbound, nothing is signable, and a row of an unfinished withdraw intent never is.
	const withdrawOpen = unfinishedWithdrawKeysOrNull()
	if (withdrawOpen === null) return new Set()
	const inflight = new Set(
		state.settleIntents
			.filter((i) => OPEN_INTENT_STATUSES.has(i.status))
			.flatMap((i) => intentActiveEventKeys(i).map((k) => k.toLowerCase()))
	)
	const holds = explicitHoldSets(state).all
	return new Set(state.pending.filter((p) => { const k = p.eventKey.toLowerCase(); return !inflight.has(k) && !holds.has(k) && !withdrawOpen.has(k) && (waitingOutsideWindow.get(k) ?? 0) <= judgingPass && BigInt(p.amount) <= CL_SOURCE_BLOCK_CAP_WEI }).map((p) => p.eventKey.toLowerCase()))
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
	if (state.settleIntents.some((intent) => OPEN_INTENT_STATUSES.has(intent.status) && intentActiveEventKeys(intent).some((key) => keys.has(key.toLowerCase())))) return state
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
	entries: PayoutEntry[],
	sourceFence?: SettlementSourceFence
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
			// Fail closed: an unusable or unbound intent sidecar signs nothing, and a row of an unfinished withdraw intent is never signed.
			const withdrawOpen = unfinishedWithdrawKeysOrNull()
			if (withdrawOpen === null) {
				blocked = true
				return latest
			}
			if (!selectedPendingMatches(latest, entries) || !intentMatchesEntries(intent, entries)) return latest
			if (sourceFence && !settlementSourceFenceMatches(entries, sourceFence)) return latest
			const selectedKeys = new Set(entries.map((entry) => entry.eventKey.toLowerCase()))
			const holds = explicitHoldSets(latest).all
			if ([...selectedKeys].some((key) => holds.has(key) || withdrawOpen.has(key))) return latest
			for (const item of latest.settleIntents) {
				if (OPEN_INTENT_STATUSES.has(item.status) && intentActiveEventKeys(item).some((key) => selectedKeys.has(key.toLowerCase()))) return latest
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
		}, 'persistIntentBeforeSign')
	} catch (error) {
		if (stateWriteUncertain || error instanceof StateWriteUncertainError) return 'uncertain'
		throw error
	}
	return stateWriteUncertain ? 'uncertain' : eligible ? 'persisted' : blocked ? 'blocked' : 'conflict'
}

function splitEntriesForOnchain(entries: PayoutEntry[]): PayoutEntry[][] {
	const maxEntries = usesAutonomousSigner() ? Math.min(resolveMaxEntriesPerTx(), SETTLE_ENTRY_MAX) : resolveMaxEntriesPerTx()
	return chunkPaymentEntries(entries, maxEntries)
}

function chunkPaymentEntries(entries: PayoutEntry[], maxEntries: number): PayoutEntry[][] {
	const batches: PayoutEntry[][] = []
	for (let offset = 0; offset < entries.length; offset += maxEntries) batches.push(entries.slice(offset, offset + maxEntries))
	return batches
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

// ---------- reward payee resolution: block withdrawal -> validatorIndex -> unified GuardianStore ----------

/**
 * The guardian store of this process is the file named by CONET_CL_GUARDIAN_DB_FILE.
 * Neither means the store is unavailable: every row is unknown and nothing is paid.
 */
function guardianStoreForResolution(): GuardianStore | null {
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
 * Nothing may await between the two reads, so a commit cannot land between them.
 */
function resolveGuardianRowWithBinding(validatorIndex: number, blockNumber: number): { resolution: Resolution; binding: ValidatorBinding | null } {
	const store = guardianStoreForResolution()
	if (!store) return { resolution: { kind: 'unknown', reason: 'db_unavailable' }, binding: null }
	return store.resolveWithBinding(validatorIndex, blockNumber)
}

/**
 * One fresh getNodeValidator(guardianId) answer for pay-time classification: the pubkey (as keccak256),
 * active and withdrawalBeneficiary come from the same read. null = the read failed, and the row retries.
 */
/**
 * the read itself. A failed read THROWS (it is no longer swallowed here); blockTag, when given, is an explicit block
 * number. Classification callers use readNodeChainOrNull, which turns a failure into null = retry.
 */
async function readNodeChain(contract: ethers.Contract, guardianId: bigint, blockTag?: number): Promise<ClPayChainRead> {
	const row = blockTag === undefined ? await contract.getNodeValidator!(guardianId) : await contract.getNodeValidator!(guardianId, { blockTag })
	const pubkey = String(row.pubkey ?? row[0])
	return {
		pubkeyHash: ethers.keccak256(pubkey).toLowerCase(),
		active: Boolean(row.active ?? row[4]),
		beneficiary: String(row.withdrawalBeneficiary ?? row[1]).toLowerCase(),
	}
}

/** Classification's chain answer: a failed read is null, and the row retries. */
async function readNodeChainOrNull(contract: ethers.Contract, guardianId: bigint): Promise<ClPayChainRead | null> {
	try {
		return await readNodeChain(contract, guardianId)
	} catch {
		return null
	}
}

/**
 * the store's answer for classification. Until this process has followed the guardian library up to the confirmed head
 * ("已同步"), every row is db_not_synced and retries.
 */
function guardianClassificationReady(): boolean {
	return isGuardianCaughtUpSinceStart()
}

/**
 * CL-SIMPLE direct path: the judgement reads only the prefetched snapshot (clDirectResolution.ts). A key that was not awaited through
 * prefetchJudgements first is unknown(not_prefetched) and retried. Never awaits.
 */
function resolveForJudgement(validatorIndex: number, blockNumber: number): { resolution: Resolution; binding: ValidatorBinding | null } {
	return directResolveWithBinding(validatorIndex, blockNumber)
}

/** Awaited before the synchronous judgement of these keys. Never throws: a failed read is a retry for its row. */
async function prefetchJudgements(readContract: ethers.Contract, keys: readonly DirectKey[]): Promise<void> {
	await prefetchDirectResolutions(keys, directChainDeps(readContract))
}

/**
 * Keys a lane row must not join: held or frozen keys, non-parked exception keys, pending keys, and keys of intents
 * that are confirmed or still in flight. Parked mirrors are not listed: a parked row promoted into a lane must still be able to join.
 */
function laneBlockedKeySet(state: DualCursorState): Set<string> {
	const blocked = new Set<string>(explicitHoldSets(state).all)
	for (const e of state.exceptions ?? []) if (e.reason !== 'parked') blocked.add(e.eventKey.toLowerCase())
	for (const p of state.pending) blocked.add(p.eventKey.toLowerCase())
	for (const i of state.settleIntents) {
		if (i.status === 'confirmed') for (const k of i.eventKeys) blocked.add(k.toLowerCase())
		else if (OPEN_INTENT_STATUSES.has(i.status)) for (const k of intentActiveEventKeys(i)) blocked.add(k.toLowerCase())
	}
	// a row of an OPEN, CONFIRMED or HELD withdraw intent is in a batch already and never joins a lane again.
	for (const k of withdrawUnfinishedKeySet()) blocked.add(k)
	return blocked
}

/** Keys that commitScanProgressV3 refuses to add again: pending, every exception, and confirmed intents. */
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
	// The caller's blocked set carries the keys of unfinished withdraw intents (laneBlockedKeySet).
	if (blocked.has(key)) return false
	const map = lane === 'pool' ? poolLaneQueue : projectLaneQueue
	if (map.has(key)) return true
	// Drop from the other lane if a prior classification had parked it there.
	const other = lane === 'pool' ? projectLaneQueue : poolLaneQueue
	other.delete(key)
	map.set(key, { ...row, eventKey: key })
	requestImmediateFlush()
	return true
}

function applyIgnoreMark(row: IgnoredRow): void {
	try {
		// A row written to the over-limit list for the first time is alerted here, once. A listed row is not written again (mark skips
		// it), so a restart does not alert it a second time.
		if (ignoredSidecarForState().mark([row]) === 1) {
			logger(Colors.red(`[validatorClRewardPayout] ALERT over_limit_listed reason=${row.reason} block=${row.blockNumber} eventKey=${row.eventKey} amount_wei=${row.amount}: listed in the over-limit list; not paid, does not hold B`))
		}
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
 * The block's VDR withdrawals with a positive amount, in wei, for the block-cap admission (clBlockCap.ts). The same
 * function feeds collect and the settle recheck, so both read one set. A row with an unusable index is left out here; the row
 * loop of collect refuses the whole block for it.
 */
function blockCapRowsOf(block: RpcBlock, proxyLower: string): BlockCapRow[] {
	const rows: BlockCapRow[] = []
	for (const w of block.withdrawals ?? []) {
		if (String(w.address ?? '').toLowerCase() !== proxyLower) continue
		const amountWei = BigInt(String(w.amount ?? '0')) * 1_000_000_000n
		if (amountWei === 0n) continue
		const withdrawalIndex = Number(w.index)
		if (!Number.isSafeInteger(withdrawalIndex) || withdrawalIndex < 0) continue
		rows.push({ withdrawalIndex, amountWei })
	}
	return rows
}

/**
 * Rewards of one block for the pending / lane queues.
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
	const entries: PayoutEntry[] = []
	const nowMs = Date.now()
	const projectHashes = projectPubkeyHashSet()
	const laneBlocked = laneBlockedKeySet(peekLatestState())
	// The 4 CNET per-block admission covers the block's whole VDR set, all routes together. It is
	// decided here, from the block alone, before any route. A refused row is ignored (block_cap) and never queued or parked.
	const capAdmitted = blockCapAdmittedIndexes(blockCapRowsOf(block, proxyLower))
	// the journal is taken before any cached answer is used, so an id changed since the last pass is read again here. The rows of
	// one block then share the guardian-id chain cache (guardianChainFor): an id is read at most once in this block.
	absorbGuardianChanges()
	const chainPass: ChainReadPass = new Map()
	// the unfinished withdraw intents, read once per block when the first bound row needs them (undefined: not read yet).
	let owned: ReadonlySet<string> | null | undefined
	const judgeKeys: DirectKey[] = []
	for (const w of block.withdrawals ?? []) {
		if (String(w.address ?? '').toLowerCase() !== proxyLower) continue
		if (BigInt(String(w.amount ?? '0')) === 0n) continue
		const wi = Number(w.index)
		const vi = Number(w.validatorIndex)
		if (!Number.isSafeInteger(wi) || wi < 0 || !Number.isSafeInteger(vi) || vi < 0 || capAdmitted.get(wi) === false) continue
		judgeKeys.push({ validatorIndex: vi, blockNumber })
	}
	await prefetchJudgements(contract, judgeKeys)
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
			}), 'collectPayoutEntriesForBlock')
			throw new Error('withdrawal_without_usable_indexes')
		}
		const eventKey = withdrawalEventKey(blockNumber, withdrawalIndex).toLowerCase()
		if (capAdmitted.get(withdrawalIndex) === false) {
			applyIgnoreMark({
				eventKey,
				blockNumber,
				withdrawalIndex,
				validatorIndex,
				amount: amountWei.toString(),
				reason: CL_BLOCK_CAP_REASON,
				scanLine,
			})
			continue
		}
		const { resolution, binding } = resolveForJudgement(validatorIndex, blockNumber)
		const rowPubkeyHash = binding?.pubkeyHash ? binding.pubkeyHash.toLowerCase() : null
		const inProjectList = rowPubkeyHash !== null && projectHashes.has(rowPubkeyHash)
		const chain = resolution.kind === 'bound' ? await guardianChainFor(contract, chainPass, resolution.guardianId) : null
		const lane = classifyClPay({ resolution, rowPubkeyHash, inProjectList, chain, amountWei })
		if (lane.lane === 'bound') {
			// a row of an unfinished withdraw intent is paid by that intent, never by a new entry. An unusable or unbound
			// intent sidecar stops the scan before this block is committed (fail closed).
			if (owned === undefined) owned = await unfinishedWithdrawKeysForSettle()
			if (owned === null) throw new Error('withdraw_intent_sidecar_not_bound: the scan stops before this block')
			if (owned.has(eventKey)) continue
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
		// retry: the classifier's retry token. validator_pubkey_unknown is 'unconfirmed' here, never a lane.
		const reason =
			resolution.kind === 'validUnbound'
				? `validUnbound:${resolution.reason}`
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

async function validateSettlementSources(entries: PayoutEntry[], provider: ethers.JsonRpcProvider, proxy: string): Promise<PayoutEntry[]> {
	const proxyLower = proxy.toLowerCase()
	const kept: PayoutEntry[] = []
	const capRefused: Array<{ entry: PayoutEntry; validatorIndex: number }> = []
	const blocks = new Map<number, RpcBlock | null>()
	for (const entry of entries) {
		const key = entry.eventKey.toLowerCase()
		if (!blocks.has(entry.blockNumber)) {
			const cached = settlementSourceBlockCache.get(finalizedBlockKey(entry.blockNumber)) ?? null
			blocks.set(entry.blockNumber, cached ?? await fetchBlockWithWithdrawals(provider, entry.blockNumber))
		}
		const block = blocks.get(entry.blockNumber) ?? null
		if (!block || !Array.isArray(block.withdrawals) || !blockHashAtHeight(block, entry.blockNumber)) {
			logger(Colors.yellow(`[validatorClRewardPayout] source block ${entry.blockNumber} unreadable; its reward is not signed this round eventKey=${key}`))
			continue
		}
		if (!settlementSourceBlockCache.has(finalizedBlockKey(entry.blockNumber))) rememberSettlementSourceBlock(entry.blockNumber, block)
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
		if (blockCapAdmittedIndexes(blockCapRowsOf(block, proxyLower)).get(entry.withdrawalIndex) !== true) {
			// listed by ignoreBlockCapRows, which alerts the row once (over_limit_listed)
			capRefused.push({ entry, validatorIndex })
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
		kept.push(entry)
	}
	if (capRefused.length) await ignoreBlockCapRows(capRefused)
	return kept
}

async function populateSettlementBeneficiaries(entries: PayoutEntry[], contract: ethers.Contract): Promise<SettlementReadyRow[]> {
	const ready: SettlementReadyRow[] = []
	for (const entry of entries) {
		const key = entry.eventKey.toLowerCase()
		let raw: unknown
		try {
			raw = await contract.guardianIdBeneficiary!(entry.guardianId)
		} catch {
			logger(Colors.yellow(`[validatorClRewardPayout] chain beneficiary read failed; not signed this round eventKey=${key}`))
			continue
		}
		if (typeof raw !== 'string') continue
		let beneficiary: string
		try {
			beneficiary = ethers.getAddress(raw)
		} catch {
			logger(Colors.yellow(`[validatorClRewardPayout] chain beneficiary is invalid; not signed this round eventKey=${key}`))
			continue
		}
		if (beneficiary === ethers.ZeroAddress) {
			logger(Colors.yellow(`[validatorClRewardPayout] chain beneficiary is zero; not signed this round eventKey=${key}`))
			continue
		}
		ready.push({ ...entry, expectedBeneficiary: beneficiary })
	}
	return ready
}

/**
 * rows the block cap refuses leave pending and are listed in the over-limit list (ignore sidecar, reason block_cap), alerted once. The
 * list is not paid by the daemon and does not hold B. The block total, not the queue, decides; a block_cap row is never re-judged and never retried.
 */
async function ignoreBlockCapRows(refused: ReadonlyArray<{ entry: PayoutEntry; validatorIndex: number }>): Promise<void> {
	const keys = new Set<string>()
	for (const { entry, validatorIndex } of refused) {
		const eventKey = entry.eventKey.toLowerCase()
		keys.add(eventKey)
		applyIgnoreMark({
			eventKey,
			blockNumber: entry.blockNumber,
			withdrawalIndex: entry.withdrawalIndex,
			validatorIndex,
			amount: entry.amount.toString(),
			reason: CL_BLOCK_CAP_REASON,
			scanLine: entry.scanLine ?? 'historical',
		})
	}
	await mutateState((s) => ({ ...s, pending: s.pending.filter((p) => !keys.has(p.eventKey.toLowerCase())) }), 'ignoreBlockCapRows')
}

/**
 * A legacy exceptions row with reason overcap (no writer remains) leaves exceptions for the over-limit list, so it stops holding B.
 * The list entry keeps the amount and validator index the old row stored. A row that stored neither is listed with amount 'unknown'
 * and validator index null: nothing is written as 0. Such a row is never judged and never paid.
 * The exceptions row is removed only after its list mark is written; an unusable sidecar leaves it in place and alerts.
 */
async function moveLegacyOvercapRows(): Promise<void> {
	const legacy = (peekLatestState().exceptions ?? []).filter((e) => e.reason === 'overcap') as Array<ClExceptionRow & { amount?: unknown; validatorIndex?: unknown }>
	if (!legacy.length) return
	try {
		for (const e of legacy) {
			const storedAmount = typeof e.amount === 'string' && /^(0|[1-9][0-9]*)$/.test(e.amount) ? e.amount : null
			const storedValidator = Number.isSafeInteger(e.validatorIndex) && (e.validatorIndex as number) >= 0 ? (e.validatorIndex as number) : null
			const written = ignoredSidecarForState().mark([{
				eventKey: e.eventKey,
				blockNumber: e.blockNumber,
				withdrawalIndex: e.withdrawalIndex,
				validatorIndex: storedValidator,
				amount: storedAmount ?? IGNORED_UNKNOWN_AMOUNT,
				reason: 'bound_over_1cnet',
				scanLine: 'historical',
			}])
			if (written === 1) {
				const note = storedAmount !== null && storedValidator !== null
					? 'listed with the amount and validator index it stored'
					: 'the old row stored no amount or validator index, so it is listed with amount unknown and validator index null'
				logger(Colors.red(`[validatorClRewardPayout] ALERT legacy_overcap_listed block=${e.blockNumber} eventKey=${e.eventKey}: ${note}; not paid, does not hold B`))
			}
		}
	} catch (err) {
		logger(Colors.red(`[validatorClRewardPayout] ALERT legacy_overcap_listed_failed: ${(err as Error).message}; the old rows keep holding B until the sidecar is usable`))
		return
	}
	await mutateState((s) => ({ ...s, exceptions: (s.exceptions ?? []).filter((e) => e.reason !== 'overcap') }), 'moveLegacyOvercapRows')
}

/** Judging passes so far (one per steady tick). A held row is asked again once the pass counter reaches its mark. */
let judgingPass = 0
let nextJudgingPassAtMs = 0
const UNDECIDED_RETRY_PASSES = 20
/** Unknown-class parked rows at or above this count raise an ALERT on every tick (data problem). Rows are never dropped. */
const UNRESOLVED_ALERT_ROWS = 1000
/** validUnbound-class rows (no default guardian configured, the expected backlog) alert only past these bounds (suggested values). */
const UNRESOLVED_VALID_UNBOUND_ALERT_ROWS = 50_000
const UNRESOLVED_VALID_UNBOUND_ALERT_BYTES = 16 * 1024 * 1024
let unresolvedSummary: { total: number; unknown: number; validUnbound: number; bytes: number; reasons: Record<string, number> } = {
	total: 0,
	unknown: 0,
	validUnbound: 0,
	bytes: 0,
	reasons: {},
}

function advanceJudgingPass(): void {
	const nowMs = Date.now()
	if (!shouldAdvanceClPass(nowMs, nextJudgingPassAtMs)) return
	judgingPass += 1
	nextJudgingPassAtMs = nowMs + resolveSteadyTickMs()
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
/** The rows the signer has reported terminal in any intent, whatever its status: PAID wins over SKIPPED for the same key. */
function signerReportedRows(state: DualCursorState): Map<string, 'paid' | 'skipped'> {
	const rows = new Map<string, 'paid' | 'skipped'>()
	for (const intent of state.settleIntents) {
		for (const row of intent.clJob?.skippedRows ?? []) rows.set(row.eventKey.toLowerCase(), 'skipped')
		for (const row of intent.clJob?.paidRows ?? []) rows.set(row.eventKey.toLowerCase(), 'paid')
	}
	return rows
}

function openHomeKeySet(state: DualCursorState): Set<string> {
	const homes = new Set<string>()
	for (const p of state.pending) homes.add(p.eventKey.toLowerCase())
	for (const i of state.settleIntents) if (OPEN_INTENT_STATUSES.has(i.status)) for (const k of intentActiveEventKeys(i)) homes.add(k.toLowerCase())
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
 * Every parked row is re-classified on every tick. Bound active → payment array;
 * pool / project_wallet → memory lanes; ignore → ignore sidecar; retry → stay parked.
 * Consumed-on-chain rows are tombstoned. No per-tick row cap.
 */
/** Chain-check deps for this process: local Beacon, the node's finalized block, and eth_call at an explicit block number. */
function chainVerifyDepsFor(readContract: ethers.Contract, provider: ethers.JsonRpcProvider): ChainVerifyDeps {
	const beacon = new HttpBeaconPubkeySource()
	const finalized = ethersFinalizedTip(provider)
	return {
		pubkeyByIndex: (validatorIndex) => beacon.pubkeyByIndex(validatorIndex),
		finalizedBlock: () => finalized(),
		guardianIdByPubkeyHashAt: async (pubkeyHash, blockNumber) => BigInt(await readContract.getNodeByValidatorPubkeyHash!(pubkeyHash, { blockTag: blockNumber })),
		// CL-SIMPLE: explicit-block direct reads replace the store, so the store-lag gate is retired.
		localCursor: () => Number.MAX_SAFE_INTEGER,
	}
}

/** Pending chain checks, memory only (guardianChainVerify.ts). Rebuilt from the unresolved sidecar on every pass. */
const unconfirmedChecks = new UnconfirmedChecks()

/** True while the validator's next chain-check attempt is not yet due, so its row is in backoff and reads nothing. */
function unconfirmedInBackoff(validatorIndex: number, nowMs: number): boolean {
	const e = unconfirmedChecks.get(validatorIndex)
	return e !== undefined && e.nextAtMs > nowMs
}

/** A chain check that does not answer within UNCONFIRMED_CHECK_BUDGET_MS is a retry: a hung read never holds the flush job. */
function withChainBudget(check: Promise<UnconfirmedVerdict>): Promise<UnconfirmedVerdict> {
	let timer: ReturnType<typeof setTimeout> | undefined
	const budget = new Promise<UnconfirmedVerdict>((resolve) => {
		timer = setTimeout(() => resolve({ kind: 'retry', reason: 'chain_read_failed' }), UNCONFIRMED_CHECK_BUDGET_MS)
	})
	return Promise.race([check, budget]).finally(() => {
		if (timer !== undefined) clearTimeout(timer)
	})
}

/**
 * For this pass, rebuild the pending set from the sidecar's validator_pubkey_unknown rows, then run the due checks
 * (at most UNCONFIRMED_BATCH_MAX, at most UNCONFIRMED_CONCURRENCY at once). Returns the indexes the chain confirmed unbound.
 * A bound_on_chain verdict runs a targeted patrol of that guardian and keeps the row unconfirmed. Every undecided verdict backs off.
 */
async function unconfirmedUnboundFor(
	sidecar: UnresolvedSidecar,
	readContract: ethers.Contract,
	provider: ethers.JsonRpcProvider,
	homes: ReadonlySet<string>,
	unfinished: ReadonlySet<string>
): Promise<{ unbound: Set<number>; boundOnChain: Set<number> }> {
	const unbound = new Set<number>()
	const boundOnChain = new Set<number>()
	const unknownIndexes = new Set<number>()
	for (const key of sidecar.keys()) {
		const loc = sidecar.locator(key)
		if (!loc || !Number.isSafeInteger(loc.validatorIndex) || loc.validatorIndex < 0) continue
		// a row already in a lane, or with a home (pending, open intent, hold, exception), is not checked on chain.
		const lowerKey = key.toLowerCase()
		if (homes.has(lowerKey) || laneHoldsKey(lowerKey, unfinished)) continue
		const { resolution } = resolveForJudgement(loc.validatorIndex, loc.blockNumber)
		if (resolution.kind === 'unknown' && resolution.reason === 'validator_pubkey_unknown') unknownIndexes.add(loc.validatorIndex)
	}
	unconfirmedChecks.rebuild(unknownIndexes)
	const due = unconfirmedChecks.due(UNCONFIRMED_BATCH_MAX)
	if (!due.length) return { unbound, boundOnChain }
	const deps = chainVerifyDepsFor(readContract, provider)
	const verdicts = await mapWithConcurrency(due, UNCONFIRMED_CONCURRENCY, async (validatorIndex) => ({
		validatorIndex,
		verdict: await withChainBudget(verifyUnknownValidatorOnChain(deps, validatorIndex)),
	}))
	for (const { validatorIndex, verdict } of verdicts) {
		unconfirmedChecks.recordAttempt(validatorIndex)
		if (verdict.kind === 'unbound') {
			unbound.add(validatorIndex)
			continue
		}
		if (verdict.kind === 'bound_on_chain') {
			// this pass leaves the row untouched even when the patrol succeeds; the next pass judges the store again.
			boundOnChain.add(validatorIndex)
			logger(Colors.yellow(`[validatorClRewardPayout] chain check binds a validator the store does not index validator=${validatorIndex} guardian=${verdict.guardianId}: targeted patrol, row stays unconfirmed`))
			const p = await refreshGuardianForPayee(verdict.guardianId)
			if (!p.ok) logger(Colors.yellow(`[validatorClRewardPayout] chain-check targeted patrol not complete (${p.reason}); row stays unconfirmed`))
			continue
		}
		logger(Colors.yellow(`[validatorClRewardPayout] chain check undecided validator=${validatorIndex} reason=${verdict.reason}; row stays unconfirmed, retried with backoff`))
	}
	return { unbound, boundOnChain }
}

async function promoteUnresolved(readContract: ethers.Contract, provider: ethers.JsonRpcProvider, chainPass: ChainReadPass = new Map()): Promise<void> {
	advanceJudgingPass()
	await moveLegacyOvercapRows()
	const sidecar = sidecarForState()
	reportUnresolvedMetrics(sidecar)
	if (sidecar.counts().total === 0) return
	const projectHashes = projectPubkeyHashSet()
	const homes = openHomeKeySet(peekLatestState())
	const moved: PendingEntryJson[] = []
	const laneBlocked = laneBlockedKeySet(peekLatestState())
	const leavingKeys: string[] = []
	const nowMs = Date.now()
	// the journal is taken first (as in the other passes). The parked rows read through the pass of the flush (chainPass), so an id
	// is read at most once in the flush across promotion, the ignored reclassification and the lane rejudgement (guardianChainFor).
	absorbGuardianChanges()
	// the unfinished key set of this pass, read once. No intent is written inside a promotion pass, so it holds for the pass.
	const unfinishedKeys = withdrawUnfinishedKeySet()
	await prefetchJudgements(readContract, [...sidecar.keys()].flatMap((key) => {
		const loc = sidecar.locator(key)
		return loc && Number.isSafeInteger(loc.validatorIndex) && loc.validatorIndex >= 0 ? [{ validatorIndex: loc.validatorIndex, blockNumber: loc.blockNumber }] : []
	}))
	const { unbound, boundOnChain } = await unconfirmedUnboundFor(sidecar, readContract, provider, homes, unfinishedKeys)
	// a lane row's sidecar copy stays until its holds are durable. A copy whose holds are already written is tombstoned
	// here (the load does the same after a restart), and a copy whose row is already in a lane is not judged again (no chain read).
	const heldNow = explicitHoldSets(peekLatestState()).all
	const heldCopies: string[] = []
	// the rows the signer has reported terminal (PAID or SKIPPED): final, so a copy of one is dropped rather than promoted again.
	const signerReported = signerReportedRows(peekLatestState())
	const signerPaid: string[] = []
	const signerSkipped: string[] = []
	const laneDeferred = new Set<string>()
	// the unfinished withdraw intents, read once per pass when the first bound row needs them (undefined: not read yet).
	let ownedW: ReadonlySet<string> | null | undefined
	for (const key of sidecar.keys()) {
		const loc = sidecar.locator(key)
		if (!loc || !Number.isSafeInteger(loc.validatorIndex) || loc.validatorIndex < 0) continue
		const lowerKey = key.toLowerCase()
		const reported = signerReported.get(lowerKey)
		if (reported === 'paid') {
			signerPaid.push(key)
			continue
		}
		if (reported === 'skipped') {
			signerSkipped.push(key)
			continue
		}
		if (homes.has(lowerKey)) {
			if (heldNow.has(lowerKey)) heldCopies.push(key)
			continue
		}
		if (boundOnChain.has(loc.validatorIndex)) continue
		if (laneHoldsKey(lowerKey, unfinishedKeys)) {
			laneDeferred.add(lowerKey)
			continue
		}
		// an unconfirmed row still inside its backoff is skipped before any chain read. A row the chain just confirmed
		// unbound in this pass is not in backoff for this purpose: it is judged below.
		if (!unbound.has(loc.validatorIndex) && unconfirmedInBackoff(loc.validatorIndex, nowMs)) continue
		const r = sidecar.readRow(key)
		const amountWei = BigInt(r.amount)
		const { resolution, binding } = resolveForJudgement(loc.validatorIndex, loc.blockNumber)
		const rowPubkeyHash = binding?.pubkeyHash ? binding.pubkeyHash.toLowerCase() : null
		const inProjectList = rowPubkeyHash !== null && projectHashes.has(rowPubkeyHash)
		const chain = resolution.kind === 'bound' ? await guardianChainFor(readContract, chainPass, resolution.guardianId) : null
		const lane = classifyClPay({ resolution, rowPubkeyHash, inProjectList, chain, amountWei, unconfirmedUnbound: unbound.has(loc.validatorIndex) })
		// No chain state is read here: the contract skips a consumed key at settlement, so the row goes on to its lane.
		if (lane.lane === 'retry') continue
		if (lane.lane === 'bound') {
			// an unusable or unbound intent sidecar leaves the row parked; a row an unfinished intent owns keeps its copy.
			if (ownedW === undefined) ownedW = await unfinishedWithdrawKeysForSettle()
			if (ownedW === null) continue
			if (ownedW.has(lowerKey)) {
				laneDeferred.add(lowerKey)
				continue
			}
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
			const joined = enqueueLaneRow(lane.lane, {
				eventKey: key,
				amount: amountWei,
				blockNumber: r.blockNumber,
				withdrawalIndex: r.withdrawalIndex,
				validatorIndex: loc.validatorIndex,
				scanLine: r.scanLine,
				enqueuedAtMs: nowMs,
				// The chain-check verdict this pass reached for the project wallet lane (a pool row never carries it).
				unconfirmedUnbound: lane.lane === 'project_wallet' && unbound.has(loc.validatorIndex),
			}, laneBlocked)
			leavingKeys.push(key)
			// a row that joined a lane keeps its copy until its holds are durable (tombstoneLaneSidecarCopies).
			if (joined) laneDeferred.add(lowerKey)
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
				// read inside the mutation, so an intent opened since the judgement is not paid again here.
				const outside = pendingOutsideWithdrawIntents(moved)
				const pending = [...s.pending, ...outside.filter((p) => !present.has(p.eventKey.toLowerCase()))]
				const exceptions = (s.exceptions ?? []).filter((e) => e.reason !== 'parked' || !leaving.has(e.eventKey.toLowerCase()))
				return { ...s, pending, exceptions }
			}, 'promoteUnresolved')
		} else if (leaving.size) {
			await mutateState((s) => {
				const exceptions = (s.exceptions ?? []).filter((e) => e.reason !== 'parked' || !leaving.has(e.eventKey.toLowerCase()))
				return exceptions === s.exceptions ? s : { ...s, exceptions }
			}, 'promoteUnresolved')
		}
	}
	if (moved.length) logger(Colors.cyan(`[validatorClRewardPayout] unresolved rows bound and queued=${moved.length}`))
	const movedKeys = new Set(moved.map((m) => m.eventKey.toLowerCase()))
	// Ignore rows and rows blocked by a durable home leave now. A row that joined a lane (laneDeferred) keeps its copy.
	const laneLeft = leavingKeys.filter((k) => !movedKeys.has(k.toLowerCase()) && !laneDeferred.has(k.toLowerCase()))
	if (laneLeft.length) {
		sidecar.tombstone(laneLeft, 'promoted_to_lane_or_ignore')
		logger(Colors.cyan(`[validatorClRewardPayout] unresolved rows promoted to lane/ignore=${laneLeft.length}`))
	}
	if (heldCopies.length) sidecar.tombstone(heldCopies, 'held_home')
	// A copy whose row the signer reported PAID or SKIPPED is final: it is dropped here and is not promoted again.
	if (signerPaid.length) sidecar.tombstone(signerPaid, 'signer_reported_paid')
	if (signerSkipped.length) sidecar.tombstone(signerSkipped, 'signer_reported_skipped')
	sidecar.compactIfWorthwhile()
}


type SubmitOutcome =
	| 'accepted'
	| 'dry_run_no_send'
	| 'uncertain'
	| 'amount_blocked'
	| 'signer_blocked'
	| 'state_conflict'
	| 'state_write_uncertain'
	| 'signer_refused_retry'
	| 'standby_refused'
	| 'gas_shrunk'

/**
 * Pending rows that belong to the intent, judged against the intent's own record.
 * Returns -1 when a present row disagrees with the intent (guardian, amount or scan line); otherwise the number of rows present.
 * Absent rows are not counted as a mismatch: CL v3 keeps pending in memory only.
 */
/** The keys an intent still holds as its own: not handed off after a gas-limit refusal (protocol 56), and not already paid or skipped. */
function intentActiveEventKeys(intent: SettleIntent): string[] {
	const job = intent.clJob
	const done = new Set([...(job?.paidRows ?? []), ...(job?.skippedRows ?? [])].map((row) => row.eventKey.toLowerCase()))
	return activeIntentEventKeys(intent.eventKeys, job?.handedOffKeys).filter((key) => !done.has(key.toLowerCase()))
}

function hasOtherOpenOwner(state: DualCursorState, expected: SettleIntent): boolean {
	const keys = new Set(intentActiveEventKeys(expected).map((key) => key.toLowerCase()))
	return state.settleIntents.some((item) => item.idempotencyKey !== expected.idempotencyKey && OPEN_INTENT_STATUSES.has(item.status) && intentActiveEventKeys(item).some((key) => keys.has(key.toLowerCase())))
}

/** Single rows refused for their gas limit: a protocol anomaly, alerted once per row. Never split, never resent. */
const gasLimitAnomalyAlerted = new Set<string>()
function alertGasLimitSingleRowAnomaly(intent: SettleIntent, keys: readonly string[]): void {
	for (const key of keys) {
		const id = `${intent.idempotencyKey}:${key.toLowerCase()}`
		if (gasLimitAnomalyAlerted.has(id)) continue
		gasLimitAnomalyAlerted.add(id)
		logger(Colors.yellow(`[validatorClRewardPayout] ALERT gas_limit_single_row_anomaly paymentKey=${intent.idempotencyKey} eventKey=${key.toLowerCase()}; a single held row refused for its gas limit is kept as it is, not split, not resent`))
	}
}

type GasShrinkOutcome = { outcome: 'shrunk' | 'single_row' | 'skip'; children: SettleIntent[]; singleAnomalyKeys: string[] }

/**
 * Hands the gas-limit refused groups of an open CL job off to successor intents (protocol 56), in one serial state change. The parent keeps
 * its calldata and its paid or skipped evidence; the moved rows leave its open set; each successor is a new prepared intent, left before right,
 * persisted in the same change. Nothing is written when the state moved on, a key collides, or a group cannot be split.
 */
async function shrinkSettlementIntentOnGasLimit(expected: SettleIntent, groups: readonly (readonly string[])[]): Promise<GasShrinkOutcome> {
	const config = resolveSignerConfig()
	let result: GasShrinkOutcome = { outcome: 'skip', children: [], singleAnomalyKeys: [] }
	if (!config || !expected.clJob) return result
	const keyArray = config.keyArray
	const maxEntries = Math.min(resolveMaxEntriesPerTx(), SETTLE_ENTRY_MAX)
	await mutatePaymentState((state) => {
		const live = state.settleIntents.find((item) => item.idempotencyKey === expected.idempotencyKey)
		if (!sameLiveIntent(live, expected) || !OPEN_INTENT_STATUSES.has(live.status) || !live.clJob || hasOtherOpenOwner(state, live)) return state
		const job = live.clJob
		if (job.sourceRows.length !== live.eventKeys.length) return state
		const indexOf = new Map(live.eventKeys.map((key, index) => [key.toLowerCase(), index] as const))
		const done = new Set([...job.paidRows, ...(job.skippedRows ?? [])].map((row) => row.eventKey.toLowerCase()))
		const handed = new Set((job.handedOffKeys ?? []).map((key) => key.toLowerCase()))
		const frozen = explicitHoldSets(state).all
		const otherOpen = new Set(state.settleIntents
			.filter((item) => item !== live && OPEN_INTENT_STATUSES.has(item.status))
			.flatMap((item) => intentActiveEventKeys(item).map((key) => key.toLowerCase())))
		const singleAnomalyKeys: string[] = []
		const splittable: GasShrinkRow[][] = []
		for (const group of groups) {
			const rows: GasShrinkRow[] = []
			const seen = new Set<string>()
			for (const raw of group) {
				const key = raw.toLowerCase()
				const index = indexOf.get(key)
				if (index === undefined || done.has(key) || handed.has(key) || frozen.has(key) || otherOpen.has(key) || seen.has(key)) continue
				seen.add(key)
				rows.push({ eventKey: key, amountWei: BigInt(live.amounts[index]!) })
			}
			if (rows.length === 1) singleAnomalyKeys.push(rows[0]!.eventKey)
			else if (rows.length >= 2) splittable.push(rows)
		}
		if (splittable.length === 0) {
			result = { outcome: singleAnomalyKeys.length ? 'single_row' : 'skip', children: [], singleAnomalyKeys }
			return state
		}
		const slices: GasShrinkRow[][] = []
		for (const rows of splittable) {
			const sliced = sliceGasRefusedGroup(rows, maxEntries)
			if (sliced === null) {
				result = { outcome: 'skip', children: [], singleAnomalyKeys }
				return state
			}
			slices.push(...sliced)
		}
		const existingKeys = new Set(state.settleIntents.map((item) => item.idempotencyKey))
		const children: SettleIntent[] = []
		const moved: string[] = []
		try {
			for (const slice of slices) {
				const indices = slice.map((row) => indexOf.get(row.eventKey)!)
				const payment = buildClJobPayment({
					keyArray, to: live.to,
					guardianIds: indices.map((index) => BigInt(live.guardianIds[index]!)),
					amounts: indices.map((index) => BigInt(live.amounts[index]!)),
					eventKeys: indices.map((index) => live.eventKeys[index]!.toLowerCase()),
					clSourceRows: indices.map((index) => ({
						blockNumber: job.sourceRows[index]!.blockNumber, withdrawalIndex: job.sourceRows[index]!.withdrawalIndex, beneficiary: job.sourceRows[index]!.beneficiary,
					})),
				})
				const entries: PendingEntryJson[] = indices.map((index) => ({
					guardianId: live.guardianIds[index]!, amount: live.amounts[index]!, eventKey: live.eventKeys[index]!.toLowerCase(),
					blockNumber: job.sourceRows[index]!.blockNumber, withdrawalIndex: job.sourceRows[index]!.withdrawalIndex,
					scanLine: live.scanLines[index] ?? 'historical',
				}))
				const child = { ...prepareClJobIntent(payment, entries), note: 'gas_shrink_child' }
				if (existingKeys.has(child.idempotencyKey)) return state
				existingKeys.add(child.idempotencyKey)
				children.push(child)
				moved.push(...slice.map((row) => row.eventKey))
			}
		} catch {
			result = { outcome: 'skip', children: [], singleAnomalyKeys }
			return state
		}
		const handedOffKeys = [...new Set([...(job.handedOffKeys ?? []), ...moved])]
		const updatedJob = { ...job, handedOffKeys }
		const remaining = intentActiveEventKeys({ ...live, clJob: updatedJob })
		const now = new Date().toISOString()
		// Nothing of its own left: the parent is failed. Still holding rows: a prepared parent may not hold handed-off rows, so it is broadcast.
		const parent: SettleIntent = remaining.length === 0
			? { ...live, status: 'failed', note: 'gas_limit_shrunk', clJob: updatedJob, updatedAt: now }
			: { ...live, status: live.status === 'prepared' ? 'broadcast' : live.status, clJob: updatedJob, updatedAt: now }
		result = { outcome: 'shrunk', children, singleAnomalyKeys }
		return {
			...state,
			settleIntents: [...state.settleIntents.map((item) => item === live ? parent : item), ...children],
			updatedAt: now,
		}
	}, expected)
	if (result.singleAnomalyKeys.length) alertGasLimitSingleRowAnomaly(expected, result.singleAnomalyKeys)
	return result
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

async function readAutonomousPayment(config: VdrSignerConfig, intent: SettleIntent): Promise<ClPaymentProof> {
	const identity = { paymentKey: intent.idempotencyKey, requestFingerprint: intent.requestFingerprint }
	const target: Target = { lane: 'settlement', key: intent.idempotencyKey }
	let proof: ClPaymentProof
	try {
		proof = await readClPaymentProof(config.socketPath, identity, intent.eventKeys)
	} catch (error) {
		await reportSignerFact(...proofFailureEvents(target, error))
		throw error
	}
	await reportSignerFact(...proofReadEvents(target, proof))
	return proof
}

function rebuildClJobPayment(config: VdrSignerConfig, intent: SettleIntent): ClJobPayment {
	const job = intent.clJob
	if (!job) throw new Error('CL job intent has no source rows')
	const payment = buildClJobPayment({
		keyArray: config.keyArray,
		to: intent.to,
		guardianIds: intent.guardianIds.map((value) => BigInt(value)),
		amounts: intent.amounts.map((value) => BigInt(value)),
		eventKeys: intent.eventKeys,
		clSourceRows: job.sourceRows,
	})
	const identity = clJobIdentity(payment)
	if (payment.data.toLowerCase() !== intent.data.toLowerCase() || payment.idempotencyKey !== intent.idempotencyKey ||
		identity.paymentKey !== intent.idempotencyKey || identity.requestFingerprint !== intent.requestFingerprint) {
		throw new Error('rebuilt CL job differs from its original payment identity')
	}
	return payment
}

async function postAutonomousPayment(config: VdrSignerConfig, payment: ClJobPayment, onLeave?: () => void, context?: FlushRunContext): Promise<void> {
	if (!realTransportAllowed()) throw new SyntheticSignerDispatchBlocked('CLAIM_DISPATCH_ONLY_FROM_RELEASED_RESIDENT')
	const target: Target = { lane: 'settlement', key: payment.idempotencyKey }
	const beforePost = (): void => {
		if (context && !canApplyLeaseCompletion(false, context.isCurrent() && !context.signal?.aborted)) throw new Error('CL_WORKER_GENERATION_STALE')
		onLeave?.()
	}
	try {
		await sendClJobPayment(config, payment, signerFaultPauseNow, beforePost, context?.signal)
	} catch (error) {
		// A standby refusal is no signer answer: nothing left, so nothing is reported. The caller takes it as not handed.
		if (error instanceof SignerStandbyRefused) throw error
		if (context && (!context.isCurrent() || context.signal?.aborted)) throw error
		// The signer's answer is reported before the caller's own handling runs: report, then the original error goes on.
		await reportSignerFact(offerReplyEvent(target, settlementReplyOf(error)))
		throw error
	}
	if (context && (!context.isCurrent() || context.signal?.aborted)) return
	await reportSignerFact(offerReplyEvent(target, { category: 'accepted', code: null, reason: undefined }))
}

let settlementReturnRun = 0
const settlementReturnedSkip = new Set<string>()

function paymentProofFailureCategory(error: unknown): string {
	return error instanceof ClPaymentProofStructureError ? error.proofCategory : signerFaultCategory(error)
}

function closeExplicitlyReturnedClJob(state: DualCursorState, expected: SettleIntent, note: string): DualCursorState {
	const live = state.settleIntents.find((item) => item.idempotencyKey === expected.idempotencyKey)
	if (!live || !sameLiveIntent(live, expected) || !OPEN_INTENT_STATUSES.has(live.status) || !live.clJob || hasOtherOpenOwner(state, live)) return state
	const sources = live.clJob.sourceRows
	if (sources.length !== live.eventKeys.length) return state
	const terminal = new Set([...live.clJob.paidRows, ...(live.clJob.skippedRows ?? [])].map((row) => row.eventKey.toLowerCase()))
	// Rows handed off to successor intents are not restored: their successor owns them.
	const handedOff = new Set((live.clJob.handedOffKeys ?? []).map((key) => key.toLowerCase()))
	const pendingByKey = new Map(state.pending.map((row) => [row.eventKey.toLowerCase(), row]))
	const restored: PendingEntryJson[] = []
	for (const [index, keyRaw] of live.eventKeys.entries()) {
		const key = keyRaw.toLowerCase()
		const source = sources[index]!
		const current = pendingByKey.get(key)
		if (current && (current.guardianId !== live.guardianIds[index] || current.amount !== live.amounts[index] ||
			current.blockNumber !== source.blockNumber || current.withdrawalIndex !== source.withdrawalIndex)) return state
		if (terminal.has(key) || handedOff.has(key)) continue
		if (!current) restored.push({
			guardianId: live.guardianIds[index]!, amount: live.amounts[index]!, eventKey: key,
			blockNumber: source.blockNumber, withdrawalIndex: source.withdrawalIndex, scanLine: live.scanLines[index] ?? 'historical',
		})
	}
	const settleIntents = state.settleIntents.map((item) => item === live ? { ...item, status: 'failed' as const, note, updatedAt: new Date().toISOString() } : item)
	const pending = [...state.pending.filter((row) => !terminal.has(row.eventKey.toLowerCase())), ...restored]
		.sort((a, b) => a.blockNumber - b.blockNumber || a.withdrawalIndex - b.withdrawalIndex)
	return { ...state, pending, settleIntents, updatedAt: new Date().toISOString() }
}

async function handleExplicitSettlementReturn(intent: SettleIntent, error: unknown): Promise<boolean> {
	if (!(error instanceof ClSignerReplyError) || error.category !== 'return_rows') return false
	const reason = typeof error.reason === 'string' ? error.reason : ''
	const note = `signer_returned:${error.code}:${reason.slice(0, 80)}`
	const result = await mutatePaymentState((latest) => closeExplicitlyReturnedClJob(latest, intent, note), intent)
	const returned = result.state.settleIntents.find((item) => item.idempotencyKey === intent.idempotencyKey)
	if (!result.allowed || returned?.status !== 'failed' || returned.note !== note) return false
	await reportSignerFact(parentCommittedEvent({ lane: 'settlement', key: intent.idempotencyKey }))
	for (const key of intent.eventKeys) settlementReturnedSkip.add(key.toLowerCase())
	settlementReturnRun += 1
	const run = settlementReturnRun
	if (run <= 3 || (run - 3) % 15 === 0) {
		const totalWei = intent.amounts.reduce((sum, amount) => sum + BigInt(amount), 0n).toString()
		logger(Colors.yellow(`[validatorClRewardPayout] ALERT settlement_returned paymentKey=${intent.idempotencyKey} rows=${intent.eventKeys.length} totalWei=${totalWei} returnCount=${run} code=${error.code}`))
	}
	return true
}

/**
 * Settlement offers leave through one in-process pool, one lease at a time (C2a). A batch lease carries the runner that
 * re-validates its rows when the lease is granted. A reoffer lease re-enters under the intent's own key and is posted
 * only if that intent is still open when the lease is granted.
 */
type SettlementDatum =
	| { kind: 'batch'; entries: PayoutEntry[]; afterReturned: boolean; run: (entries: PayoutEntry[], ticket: SettlementTicket, afterReturned: boolean) => Promise<PoolOfferOutcome> }
	| { kind: 'reoffer'; intent: SettleIntent; contractAddr: string }

/** A withdraw record's slot in the unified pool (C2b). Its lease runs the offer of the record, as the sidecar holds it when granted. */
type WithdrawSlotDatum = { kind: 'withdraw'; record: WithdrawIntentRecord }
type ClPoolDatum = SettlementDatum | WithdrawSlotDatum

type SettlementTicket = { lease: OfferLease<ClPoolDatum>; leaving: boolean; finished: boolean; context?: FlushRunContext }

/**
 * The unified CL submission pool: settlement offers and withdraw offers share it, one lease at a time, first in first out (C2b).
 */
let clPool = new ClSubmissionPool<ClPoolDatum>()
/** Keys this process has bound, by intent key. Released by reconcile once the intent is no longer open. */
const settlementBoundKeys = new Map<string, SubmissionKey>()
/** Same-key reoffers requested for an intent, by intent key. The lease for its bound slot runs the reoffer, not the batch. */
const settlementReofferRequests = new Map<string, SettleIntent>()
let settlementLeaseActive = false
let settlementPumpId = 0
let activePoolLeaseRelease: (() => void) | null = null
/** Set when a refused batch enqueued its re-batched rows; the pump then starts a fresh round for them. */
let settlementRerunRequested = false
/** Successor intents of a gas-limit shrink, offered once the lease that produced them has finished: left before right, each in its own slot. */
const pendingShrinkChildren: SettleIntent[] = []

/** Enqueues one batch as its own slot. Returns whether the pool accepted it (rows already owned by a slot are refused). */
function enqueueSettlementBatch(contractAddr: string, entries: PayoutEntry[], afterReturned: boolean, run: (entries: PayoutEntry[], ticket: SettlementTicket, afterReturned: boolean) => Promise<PoolOfferOutcome>): boolean {
	const id = clPool.enqueue({
		lane: 'settlement', route: contractAddr, rowKeys: entries.map((entry) => entry.eventKey.toLowerCase()),
		data: { kind: 'batch', entries, afterReturned, run },
	}, Date.now())
	if (id !== null && afterReturned) settlementRerunRequested = true
	return id !== null
}

function settlementKeyOf(intent: Pick<SettleIntent, 'idempotencyKey' | 'requestFingerprint'>): SubmissionKey {
	return { lane: 'settlement', paymentKey: intent.idempotencyKey, fingerprint: intent.requestFingerprint }
}

function bindSettlementTicket(ticket: SettlementTicket, intent: Pick<SettleIntent, 'idempotencyKey' | 'requestFingerprint'>): void {
	const key = settlementKeyOf(intent)
	clPool.bind(ticket.lease, key)
	settlementBoundKeys.set(intent.idempotencyKey, key)
}

/** Called once the request is about to leave. The pool records it once per lease; a retry on the same lease is a no-op. */
function leaveSettlementTicket(ticket: SettlementTicket): void {
	if (ticket.leaving) return
	clPool.markPostLeaving(ticket.lease)
	ticket.leaving = true
}

/** Releases bound keys whose intent is no longer open. Runs only while no lease is out. */
function reconcileSettlementPool(): void {
	const state = peekLatestState()
	for (const [intentKey, key] of settlementBoundKeys) {
		const intent = state.settleIntents.find((item) => item.idempotencyKey === intentKey)
		if (intent && OPEN_INTENT_STATUSES.has(intent.status)) continue
		clPool.observeTerminal(key, Date.now())
		settlementBoundKeys.delete(intentKey)
		settlementReofferRequests.delete(intentKey)
	}
}

/**
 * Start of each flush, with no lease out: release keys whose intents closed, and drop never-handed offers left by an earlier
 * flush. The flush derives its batches again, so a stale draft must not keep its rows owned.
 */
function refreshSettlementPool(): void {
	if (settlementLeaseActive) return
	reconcileSettlementPool()
	clPool.clearNeverHanded(Date.now())
}

/** Only newly created successors of an explicit gas-limit refusal enter here. */
function requestSettlementReoffer(intent: SettleIntent, contractAddr: string): void {
	const key = settlementKeyOf(intent)
	const now = Date.now()
	clPool.trackOutstanding(key, now)
	clPool.hydrateOutstanding(key, {
		lane: 'settlement', route: contractAddr, rowKeys: intent.eventKeys.map((row) => row.toLowerCase()),
		contentFingerprint: intent.requestFingerprint, data: { kind: 'reoffer', intent, contractAddr },
	}, now)
	if (clPool.requestReoffer(key, 'terminal_retry_allowed', now)) settlementReofferRequests.set(intent.idempotencyKey, intent)
}

/** Hands out leases one at a time. A second pump while one is out does nothing; the first pump keeps going. */
async function pumpSettlementPool(stopped: () => boolean, context?: FlushRunContext): Promise<void> {
	if (settlementLeaseActive) return
	const pumpId = ++settlementPumpId
	settlementLeaseActive = true
	try {
		reconcileSettlementPool()
		let round = clPool.beginRound()
		while (pumpId === settlementPumpId && !stopped() && !signerFaultPauseNow() && (!context || context.isCurrent() && !context.signal?.aborted)) {
			const lease = clPool.pumpOne(round)
			if (lease === null) {
				// Rows re-batched after a refusal are new slots that the finished round does not list: they get a fresh round.
				if (!settlementRerunRequested) break
				settlementRerunRequested = false
				round = clPool.beginRound()
				continue
			}
			await runSettlementLease(lease, context)
			if (pumpId !== settlementPumpId) break
		}
	} finally {
		if (pumpId === settlementPumpId) {
			settlementLeaseActive = false
			settlementRerunRequested = false
			activePoolLeaseRelease = null
			abandonWithdrawWaiters()
		}
	}
}

async function runSettlementLease(lease: OfferLease<ClPoolDatum>, context?: FlushRunContext): Promise<void> {
	// A withdraw slot of the unified pool runs its own lease (C2b).
	if (lease.draft?.data.kind === 'withdraw') return runWithdrawSlotLease(lease, context)
	const datum = lease.draft?.data
	const ticket: SettlementTicket = { lease, leaving: false, finished: false, context }
	activePoolLeaseRelease = () => {
		if (ticket.finished) return
		finishTimedOutLease((outcome) => {
			clPool.finish(lease, outcome, Date.now())
			if (!ticket.leaving && outcome === 'failed_before_post' && lease.key !== null) {
				clPool.observeTerminal(lease.key, Date.now())
				settlementBoundKeys.delete(lease.key.paymentKey)
				settlementReofferRequests.delete(lease.key.paymentKey)
			}
		}, ticket.leaving, () => { ticket.finished = true })
	}
	// A same-key reoffer requested for a slot that already carries its batch goes to the reoffer runner, never to the batch runner.
	const reofferIntent = lease.key === null ? undefined : settlementReofferRequests.get(lease.key.paymentKey)
	if (lease.key !== null) settlementReofferRequests.delete(lease.key.paymentKey)
	let outcome: PoolOfferOutcome = 'failed_before_post'
	let failure: { error: unknown } | null = null
	try {
		if (reofferIntent !== undefined) outcome = await runSettlementReoffer(reofferIntent, ticket, context)
		else if (datum?.kind === 'batch') outcome = await datum.run(datum.entries, ticket, datum.afterReturned)
		else if (datum?.kind === 'reoffer') outcome = await runSettlementReoffer(datum.intent, ticket, context)
	} catch (error) {
		failure = { error }
	}
	// The pool accepts a result only for a POST that left. Anything else that did not finish the POST is failed before it.
	if (!canApplyLeaseCompletion(ticket.finished, context ? context.isCurrent() && !context.signal?.aborted : true)) return
	const finalOutcome: PoolOfferOutcome = !ticket.leaving ? 'failed_before_post' : outcome === 'failed_before_post' ? 'uncertain' : outcome
	const wasReleasedByTimeout = ticket.finished
	if (!ticket.finished) {
		clPool.finish(lease, finalOutcome, Date.now())
		ticket.finished = true
	}
	// A refused batch's intent is closed by the explicit return: its slot is released here, so its rows can be re-batched.
	if (finalOutcome === 'busy') reconcileSettlementPool()
	if (datum?.kind === 'reoffer') {
		const live = peekLatestState().settleIntents.find((item) => item.idempotencyKey === datum.intent.idempotencyKey)
		if (!live || !OPEN_INTENT_STATUSES.has(live.status)) {
			clPool.observeTerminal(settlementKeyOf(datum.intent), Date.now())
			settlementBoundKeys.delete(datum.intent.idempotencyKey)
		}
	}
	// Successors of a gas-limit shrink are offered after this lease, in their own slots; the pump starts a fresh round for them.
	if (pendingShrinkChildren.length > 0) {
		reconcileSettlementPool()
		for (const child of pendingShrinkChildren.splice(0)) {
			requestSettlementReoffer(child, child.to)
			settlementRerunRequested = true
		}
	}
	if (failure !== null && !wasReleasedByTimeout) throw failure.error
}

async function runSettlementReoffer(intent: SettleIntent, ticket: SettlementTicket, context?: FlushRunContext): Promise<PoolOfferOutcome> {
	if (context && !canApplyLeaseCompletion(ticket.finished, context.isCurrent() && !context.signal?.aborted)) return 'failed_before_post'
	const config = resolveSignerConfig()
	if (!config || !intent.clJob) return 'failed_before_post'
	// Checked again at grant time: the intent may have closed, or a freeze or STOP may have landed, while this offer waited.
	const latest = peekLatestState()
	const live = latest.settleIntents.find((item) => item.idempotencyKey === intent.idempotencyKey)
	if (stateWriteUncertain || !paymentLaneOpen(latest) || !sameLiveIntent(live, intent) || !OPEN_INTENT_STATUSES.has(live.status)) return 'failed_before_post'
	// A parent that handed rows off must never be posted again: its calldata still names the handed-off rows.
	if ((live.clJob?.handedOffKeys ?? []).length > 0) return 'failed_before_post'
	bindSettlementTicket(ticket, intent)
	try {
		const payment = rebuildClJobPayment(config, intent)
		await postAutonomousPayment(config, payment, () => leaveSettlementTicket(ticket), context)
		if (context && !canApplyLeaseCompletion(ticket.finished, context.isCurrent() && !context.signal?.aborted)) return 'failed_before_post'
		settlementReturnRun = 0
	} catch (error) {
		if (context && !canApplyLeaseCompletion(ticket.finished, context.isCurrent() && !context.signal?.aborted)) return 'failed_before_post'
		if (error instanceof SignerStandbyRefused) return 'failed_before_post'
		if (await handleExplicitSettlementReturn(intent, error)) return ticket.leaving ? 'busy' : 'failed_before_post'
		if (error instanceof ClSignerReplyError && error.category === 'restructure') {
			const shrunk = await shrinkSettlementIntentOnGasLimit(intent, [intentActiveEventKeys(intent)])
			if (shrunk.outcome !== 'shrunk') return 'failed_before_post'
			pendingShrinkChildren.push(...shrunk.children)
			return 'busy'
		}
		noteIntentWaiting(intent, signerFaultCategory(error))
		logger(Colors.yellow(`[validatorClRewardPayout] same-key settlement resend unavailable class=${paymentProofFailureCategory(error)}; original rows remain open`))
		return 'failed_before_post'
	}
	await mutatePaymentState((state) => !ticket.finished && (!ticket.context || (ticket.context.isCurrent() && !ticket.context.signal?.aborted)) ? markIntentBroadcast(state, intent.idempotencyKey, undefined) : state, intent)
	return 'accepted'
}

async function dispatchAutonomousPayment(
	config: VdrSignerConfig,
	intent: SettleIntent,
	payment: ClJobPayment,
	previouslyObserved: boolean,
	ticket: SettlementTicket,
	isCurrent: () => boolean = () => true
): Promise<SubmitOutcome> {
	if (!isCurrent()) return 'state_conflict'
	const state = peekLatestState()
	if (stateWriteUncertain || !ownsPayment(state, intent) || !stillPreparedForDispatch(state, intent)) return 'state_conflict'
	bindSettlementTicket(ticket, intent)
	let posted = false
	try {
		if (!previouslyObserved) {
			if (!isCurrent()) return 'state_conflict'
			assertReporterStopProjectionOpen()
			if (!isCurrent()) return 'state_conflict'
			await postAutonomousPayment(config, payment, () => leaveSettlementTicket(ticket), ticket.context)
			if (ticket.context && !canApplyLeaseCompletion(ticket.finished, ticket.context.isCurrent() && !ticket.context.signal?.aborted)) return 'uncertain'
			posted = true
		}
		const current = () => !ticket.finished && (!ticket.context || (ticket.context.isCurrent() && !ticket.context.signal?.aborted))
		await mutatePaymentState((latest) => current() ? markIntentBroadcast(latest, intent.idempotencyKey, undefined) : latest, intent, true)
		if (!current()) return ticket.leaving ? 'uncertain' : 'state_conflict'
		if (posted) settlementReturnRun = 0
		return 'accepted'
	} catch (error) {
		if (ticket.context && !canApplyLeaseCompletion(ticket.finished, ticket.context.isCurrent() && !ticket.context.signal?.aborted)) {
			return ticket.leaving ? 'uncertain' : 'state_conflict'
		}
		if (error instanceof SignerStandbyRefused) return 'standby_refused'
		if (await handleExplicitSettlementReturn(intent, error)) return 'signer_refused_retry'
		// A gas-limit refusal of the whole batch: its rows are split into successor intents. It is not a signer failure: no standby count.
		if (error instanceof ClSignerReplyError && error.category === 'restructure') {
			const shrunk = await shrinkSettlementIntentOnGasLimit(intent, [intentActiveEventKeys(intent)])
			if (shrunk.outcome !== 'shrunk') return 'signer_blocked'
			pendingShrinkChildren.push(...shrunk.children)
			return 'gas_shrunk'
		}
		logger(Colors.yellow(`[validatorClRewardPayout] CL job acceptance unknown class=${paymentProofFailureCategory(error)}; retain original key for read-only recovery idem=${intent.idempotencyKey.slice(0, 24)}…`))
		return 'uncertain'
	}
}

/**
 * Persist settle intent BEFORE broadcast. On ACK loss, rebuild the same
 * idempotencyKey + fingerprint — never invent a new batch.
 * Every state change is its own serial merge; signer proof and guarded offers run outside the queue.
 */
async function submitPayoutBatchOnchain(
	contractAddr: string,
	entries: SettlementReadyRow[],
	sourceFence: SettlementSourceFence,
	ticket: SettlementTicket,
	isCurrent: () => boolean = () => true
): Promise<SubmitOutcome> {
	if (!isCurrent()) return 'state_conflict'
	if (!entries.length) return 'accepted'
	if (payoutDryRun()) {
		logger(Colors.cyan('[validatorClRewardPayout] dry-run settleNodeRewards n=' + entries.length + ' total=' + ethers.formatEther(entries.reduce((sum, entry) => sum + entry.amount, 0n)) + ' CNET'))
		return 'dry_run_no_send'
	}
	const amountGate = assertAmountCapOrAbort(entries)
	if (!amountGate.ok) {
		logger(Colors.red('[validatorClRewardPayout] FORCE_BLOCK amount_cap_block n=' + entries.length + ' batchSumWei=' + amountGate.batchSumWei + ' capWei=' + amountGate.capWei + ' — no sign/broadcast'))
		return 'amount_blocked'
	}
	const config = resolveSignerConfig()
	if (!config || !usesAutonomousSigner()) {
		logger(Colors.red('[validatorClRewardPayout] refuse settlement: current guarded signer proof transport is unavailable'))
		return 'signer_blocked'
	}
	let selected = entries
	const existingKeys = new Set(peekLatestState().settleIntents.map((item) => item.idempotencyKey))
	while (selected.length > 0) {
		const candidate = buildClJobPayment({
			keyArray: config.keyArray,
			to: contractAddr,
			guardianIds: selected.map((entry) => entry.guardianId),
			amounts: selected.map((entry) => entry.amount),
			eventKeys: selected.map((entry) => entry.eventKey),
			clSourceRows: selected.map(({ blockNumber, withdrawalIndex, expectedBeneficiary }) => ({ blockNumber, withdrawalIndex, beneficiary: expectedBeneficiary })),
		})
		if (!existingKeys.has(candidate.idempotencyKey)) break
		selected = selected.slice(0, -1)
	}
	if (!selected.length) {
		logger(Colors.yellow('[validatorClRewardPayout] settlement key awaits regrouping under an unused key'))
		return 'signer_blocked'
	}
	const payment = buildClJobPayment({
		keyArray: config.keyArray,
		to: contractAddr,
		guardianIds: selected.map((entry) => entry.guardianId),
		amounts: selected.map((entry) => entry.amount),
		eventKeys: selected.map((entry) => entry.eventKey),
		clSourceRows: selected.map(({ blockNumber, withdrawalIndex, expectedBeneficiary }) => ({ blockNumber, withdrawalIndex, beneficiary: expectedBeneficiary })),
	})
	const intent = prepareClJobIntent(payment, selected.map(entryToJson))
	let previouslyObserved: boolean
	try {
		const observed = await readAutonomousPayment(config, intent)
		previouslyObserved = !trustedNoPaymentRecord(observed)
	} catch (error) {
		logger(Colors.yellow('[validatorClRewardPayout] autonomous CL signer unavailable class=' + paymentProofFailureCategory(error) + '; no payment offer'))
		return 'signer_blocked'
	}
	if (!isCurrent()) return 'state_conflict'
	const persisted = await persistIntentBeforeSign(intent, selected, sourceFence)
	if (persisted === 'blocked') return 'signer_blocked'
	if (persisted === 'conflict') return 'state_conflict'
	if (persisted === 'uncertain') return 'state_write_uncertain'
	if (!isCurrent()) return 'state_conflict'
	return dispatchAutonomousPayment(config, intent, payment, previouslyObserved, ticket, isCurrent)
}

async function submitPayoutBatch(
	contractAddr: string,
	entries: SettlementReadyRow[],
	sourceFence: SettlementSourceFence,
	ticket: SettlementTicket,
	isCurrent: () => boolean = () => true
): Promise<SubmitOutcome> {
	return submitPayoutBatchOnchain(contractAddr, entries, sourceFence, ticket, isCurrent)
}

/** Refused intents remain observable but are not sent through a legacy transaction retry path. */
function waitingNotSigned(state: DualCursorState): SettleIntent[] {
	const holds = explicitHoldSets(state).all
	return state.settleIntents.filter((intent) => isRetryableRefusal(intent) && !intent.eventKeys.some((key) => holds.has(key.toLowerCase())))
}

async function submitPayableBatch(
	contractAddr: string,
	entries: SettlementReadyRow[],
	sourceFence: SettlementSourceFence,
	ticket: SettlementTicket,
	isCurrent: () => boolean = () => true
): Promise<SubmitOutcome | undefined> {
	if (!isCurrent()) return undefined
	if (!entries.length) return undefined
	const preGate = assertAmountCapOrAbort(entries)
	if (!preGate.ok) {
		logger(Colors.red('[validatorClRewardPayout] FORCE_BLOCK amount_cap_block (pre-sign pack) n=' + entries.length + ' batchSumWei=' + preGate.batchSumWei + ' capWei=' + preGate.capWei + ' — leave pending, no broadcast'))
		return 'amount_blocked'
	}
	const outcome = await submitPayoutBatch(contractAddr, entries, sourceFence, ticket, isCurrent)
	if (outcome !== 'accepted' && outcome !== 'dry_run_no_send' && outcome !== 'signer_refused_retry' && outcome !== 'gas_shrunk') {
		logger(Colors.yellow('[validatorClRewardPayout] leave batch in pending after ' + outcome + '; no alternate send or split n=' + entries.length))
	}
	return outcome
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
		// This scan range is bounded by the local finalized boundary; retain the complete block for the later source-only fence.
		if (blockHashAtHeight(block, bn) && Array.isArray(block.withdrawals)) rememberSettlementSourceBlock(bn, block)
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

const intentWaitSince = new Map<string, number>()
const intentWaitAlerted = new Set<string>()

/** Record waiting time for an intent; alert once past the limit. Never resends. */
function noteIntentWaiting(intent: Pick<SettleIntent, 'idempotencyKey'>, category?: SignerReplyCategory): void {
	const now = Date.now()
	const first = intentWaitSince.get(intent.idempotencyKey) ?? now
	intentWaitSince.set(intent.idempotencyKey, first)
	const limitRaw = Number(process.env.CONET_VALIDATOR_CL_INTENT_WAIT_ALERT_MS || 1_800_000)
	const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 1_800_000
	if (now - first >= limit && !intentWaitAlerted.has(intent.idempotencyKey)) {
		intentWaitAlerted.add(intent.idempotencyKey)
		logger(
			Colors.red(
				`[validatorClRewardPayout] ALERT intent still without terminal signer proof after ${Math.floor((now - first) / 1000)}s; not resending${category ? ' class=' + category : ''} idem=${intent.idempotencyKey.slice(0, 24)}…`
			)
		)
	}
}


async function recoverAutonomousPayment(intent: SettleIntent): Promise<'settled' | 'pending'> {
	const config = resolveSignerConfig()
	const job = intent.clJob
	if (!config || !job) return 'pending'
	const key = settlementKeyOf(intent)
	clPool.trackOutstanding(key, Date.now())
	settlementBoundKeys.set(intent.idempotencyKey, key)
	let proof: ClPaymentProof
	try {
		proof = await readAutonomousPayment(config, intent)
	} catch (error) {
		noteIntentWaiting(intent, signerFaultCategory(error))
		logger(Colors.yellow(`[validatorClRewardPayout] signer proof read unavailable class=${paymentProofFailureCategory(error)}; payment rows remain open`))
		return 'pending'
	}
	// A recovered intent retains its key even when the signer has no record. Do not schedule another POST.
	const plan = settlementRecoveryPlan(proof, {
		eventKeys: intent.eventKeys,
		paidKeys: [...job.paidRows, ...(job.skippedRows ?? [])].map((row) => row.eventKey),
		standby: signerFaultPauseNow(),
		handedOffKeys: job.handedOffKeys,
	})
	switch (plan.kind) {
		case 'wait':
			if (plan.singleRowGasAnomalyKeys?.length) alertGasLimitSingleRowAnomaly(intent, plan.singleRowGasAnomalyKeys)
			noteIntentWaiting(intent)
			return 'pending'
		case 'fault':
			noteIntentWaiting(intent)
			return 'pending'
		case 'shrink_gas_batch': {
			if (plan.singleRowGasAnomalyKeys?.length) alertGasLimitSingleRowAnomaly(intent, plan.singleRowGasAnomalyKeys)
			// Gas-limit refused groups are not a signer failure: successors are offered at once, and no standby or wait is counted.
			const shrunk = await shrinkSettlementIntentOnGasLimit(intent, plan.shrinkGroups ?? [])
			if (shrunk.outcome === 'shrunk') {
				reconcileSettlementPool()
				for (const child of shrunk.children) requestSettlementReoffer(child, child.to)
			}
			return 'pending'
		}
		case 'credit':
			break
	}
	const { evidence, skips, complete: completeProof } = plan
	let newlyCommittedSkips: Array<{ eventKey: string; nodeId: string }> = []
	const result = await mutatePaymentState((state) => {
		const live = state.settleIntents.find((item) => item.idempotencyKey === intent.idempotencyKey)
		if (!sameLiveIntent(live, intent) || !OPEN_INTENT_STATUSES.has(live.status)) return state
		// A freeze that landed after the entry check and the proof read is still honoured at the commit point.
			const frozen = explicitHoldSets(state).frozen
			if (live.eventKeys.some((key) => frozen.has(key.toLowerCase()))) return state
			const otherOwners = new Set(state.settleIntents
			.filter((item) => item !== live && OPEN_INTENT_STATUSES.has(item.status))
			.flatMap((item) => intentActiveEventKeys(item).map((key) => key.toLowerCase())))
		const before = new Set((live.clJob?.skippedRows ?? []).map((row) => row.eventKey.toLowerCase()))
		const next = creditClJobRows(state, live, evidence.filter((row) => !otherOwners.has(row.eventKey)),
			skips.filter((row) => !otherOwners.has(row.eventKey)))
		const committedIntent = next.settleIntents.find((item) => item.idempotencyKey === intent.idempotencyKey)
		const nodeByKey = new Map(live.eventKeys.map((key, index) => [key.toLowerCase(), live.guardianIds[index] ?? 'unknown']))
		newlyCommittedSkips = (committedIntent?.clJob?.skippedRows ?? [])
			.filter((row) => !before.has(row.eventKey.toLowerCase()))
			.map((row) => ({ eventKey: row.eventKey.toLowerCase(), nodeId: nodeByKey.get(row.eventKey.toLowerCase()) ?? 'unknown' }))
		return next
	}, intent)
	if (!result.allowed) return 'pending'
	for (const row of newlyCommittedSkips) {
		logger(Colors.yellow(`[validatorClRewardPayout] ALERT payee_changed_not_paid eventKey=${row.eventKey} nodeId=${row.nodeId}`))
	}
	const committed = result.state.settleIntents.find((item) => item.idempotencyKey === intent.idempotencyKey)
	if (completeProof && committed?.status === 'confirmed') {
		await reportSignerFact(parentCommittedEvent({ lane: 'settlement', key: intent.idempotencyKey }))
		return 'settled'
	}
	return 'pending'
}

const OPEN_INTENT_RECOVERY_BATCH_SIZE = 32
const OPEN_INTENT_RECOVERY_CONCURRENCY = 8
let openIntentRecoveryCursor = 0

async function recoverOpenIntents(): Promise<boolean> {
	if (!paymentLaneOpen(peekLatestState())) return false
	const queuedReoffersBefore = settlementReofferRequests.size
	const open = peekLatestState().settleIntents.filter((intent) => OPEN_INTENT_STATUSES.has(intent.status))
	const batch = selectCursorBatch(open, openIntentRecoveryCursor, OPEN_INTENT_RECOVERY_BATCH_SIZE)
	openIntentRecoveryCursor = batch.nextCursor
	const startedAt = Date.now()
	// The frozen set of this batch. A new holds object is written whenever the holds change (withHolds, vdrDualCursor.ts), so the set is
	// reused while the object is the same one, and rebuilt when it is not. Each callback reads the latest state, so a later intent sees a
	// frozen list that an earlier intent of the batch changed.
	let frozenMemo: { holds: unknown; frozen: ReadonlySet<string> } | null = null
	await runWithConcurrency(batch.items, OPEN_INTENT_RECOVERY_CONCURRENCY, async (snapshot) => {
		const latest = peekLatestState()
		const intent = latest.settleIntents.find((item) => item.idempotencyKey === snapshot.idempotencyKey)
		if (!intent || !OPEN_INTENT_STATUSES.has(intent.status) || !paymentLaneOpen(latest)) return
		if (intent.status === 'review_hold') return
		const holds = latest.metrics?.explicitHolds
		if (frozenMemo === null || frozenMemo.holds !== holds) frozenMemo = { holds, frozen: explicitHoldSets(latest).frozen }
		const frozen = frozenMemo.frozen
		if (intent.eventKeys.some((key) => frozen.has(key.toLowerCase()))) return
		if (!intent.clJob) return
		await recoverAutonomousPayment(intent)
	})
	logger(Colors.cyan(`[validatorClRewardPayout] read-only reconciliation complete intents=${batch.items.length}/${open.length} concurrency=${OPEN_INTENT_RECOVERY_CONCURRENCY} elapsedMs=${Date.now() - startedAt}`))
	return settlementReofferRequests.size > queuedReoffersBefore
}

/**
 * One guardian library step per flush pass. Not configured (no CONET_CL_GUARDIAN_DB_FILE) means no step: rows stay unresolved.
 * A failed step is logged and pays nothing; its rows are judged against whatever the store holds (db_not_synced at worst).
 */
async function guardianStepForFlush(provider: ethers.JsonRpcProvider, vdr: string): Promise<void> {
	const file = process.env.CONET_CL_GUARDIAN_DB_FILE?.trim() ?? ''
	if (!file) return
	try {
		// production does not follow here. The follow runs on its own timer (guardianFollowTick, 15 s, paused under STOP and under a signer fault standby), so
		// the flush judges with what the timer has written to the local library.
	} catch (e) {
		logger(Colors.red(`[validatorClRewardPayout] ALERT guardian_library_step_failed: ${(e as Error).message}; nothing is paid on this pass`))
	}
}

/** the follow timer (15 s, HTTP eth_getLogs only). Each tick is paused under STOP and under a signer fault standby (guardianFollowPausedBy); it writes only the local guardian library, never pays. */
let guardianFollowTimer: ReturnType<typeof setInterval> | null = null
/** the tick in flight. A new tick does not start while one runs, and STOP waits for it. */
let guardianFollowInFlight: Promise<void> | null = null
/** one provider for the follow ticks of this run. Created on the first tick; STOP drops the reference. */
let guardianFollowProvider: ethers.JsonRpcProvider | null = null

async function guardianFollowStepWith(provider: ethers.JsonRpcProvider, vdr: string, file: string): Promise<void> {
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
}

/** the follow provider is created once and reused by every tick until STOP drops it (no provider per tick). */
function guardianFollowProviderOnce(): ethers.JsonRpcProvider {
	if (guardianFollowProvider === null) guardianFollowProvider = createClaimRpcProvider()
	return guardianFollowProvider
}

async function guardianFollowTick(): Promise<void> {
	const file = process.env.CONET_CL_GUARDIAN_DB_FILE?.trim() ?? ''
	if (!file || reporterStopping || guardianFollowInFlight !== null) return
	// Paused under STOP and under a signer fault standby: no HTTP read and no library write. A gas standby keeps the follow running.
	if (guardianFollowPausedBy() !== null) return
	const run = (async (): Promise<void> => {
		try {
			const vdr = resolveValidatorDepositRedeemAddress()
			if (!vdr) return
			const provider = guardianFollowProviderOnce()
			await requireClaimChain(provider)
			await guardianFollowStepWith(provider, vdr, file)
		} catch (e) {
			logger(Colors.red(`[validatorClRewardPayout] ALERT guardian_follow_tick_failed: ${(e as Error).message}; the library keeps its last good cursor, nothing is paid on this pass`))
		}
	})()
	guardianFollowInFlight = run
	try {
		await run
	} finally {
		if (guardianFollowInFlight === run) guardianFollowInFlight = null
	}
}

/** STOP waits for a follow tick that is already in flight, then drops the shared provider. The timer is stopped first. */
async function settleGuardianFollow(): Promise<void> {
	const inFlight = guardianFollowInFlight
	if (inFlight !== null) await inFlight
	guardianFollowProvider = null
}

function startGuardianFollowTimer(): void {
	if (guardianFollowTimer !== null) return
	if (!(process.env.CONET_CL_GUARDIAN_DB_FILE?.trim() ?? '')) return
	guardianFollowTimer = setInterval(() => {
		void guardianFollowTick()
	}, GUARDIAN_FOLLOW_TICK_MS)
}

function stopGuardianFollowTimer(): void {
	if (guardianFollowTimer !== null) clearInterval(guardianFollowTimer)
	guardianFollowTimer = null
}


/**
 * Ignore marks above the paid prefix B are re-judged on every pass. A row whose class changed is routed by its new
 * class; a row that stays ignored may get a new reason. Rows at or below B are never re-judged. Order (plan A): the destination
 * (pending or parked sidecar) is written first, the ignore mark is cleared after it.
 */
async function reclassifyIgnoredAboveWatermark(readContract: ethers.Contract, pass: ChainReadPass): Promise<void> {
	absorbGuardianChanges()
	const state = peekLatestState()
	if (state.version !== 3 || !state.catchupPaidThrough) {
		ignoredRowMemo.clear()
		return
	}
	const paidThrough = state.catchupPaidThrough.block
	const sidecar = ignoredSidecarForState()
	// a block_cap row is never re-judged. Block admission is decided from the block alone, so re-judging it would revive a
	// row the cap refused (the negative control of this rule drops this filter and must fail).
	const rows = sidecar.rows().filter((row) => row.blockNumber > paidThrough && row.reason !== CL_BLOCK_CAP_REASON)
	pruneMemo(
		ignoredRowMemo,
		rows.map((r) => r.eventKey.toLowerCase())
	)
	if (!rows.length) return
	const projectHashes = projectPubkeyHashSet()
	const moved: PendingEntryJson[] = []
	const parked: UnresolvedRowJson[] = []
	const toClear: string[] = []
	const laneBlocked = laneBlockedKeySet(peekLatestState())
	const commitBlocked = commitBlockedKeySet(peekLatestState())
	// the unfinished withdraw intents, read once per pass when the first bound row needs them (undefined: not read yet).
	let owned: ReadonlySet<string> | null | undefined
	const nowMs = Date.now()
	await prefetchJudgements(readContract, rows.filter((r) => isJudgeableIgnoredRow(r)).map((r) => ({ validatorIndex: r.validatorIndex, blockNumber: r.blockNumber })))
	// A row with no stored amount or validator index (a legacy overcap row) is listed and stays listed: it is never judged or paid.
	for (const row of rows) {
		if (!isJudgeableIgnoredRow(row)) continue
		const key = row.eventKey.toLowerCase()
		const amountWei = BigInt(row.amount)
		const { resolution, binding } = resolveForJudgement(row.validatorIndex, row.blockNumber)
		// judged again only when its local answer changed or its id's chain answer is missing or dirty.
		const lane = await judgeRowMemo(ignoredRowMemo, key, { resolution, binding, amountWei }, projectHashes, readContract, pass)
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
		// No chain state is read for a row that leaves the ignore sidecar: it goes on to its lane, or to its home, because the
		// contract skips a consumed key at settlement. A row that stays ignored reads nothing. A row the commit set already holds
		// leaves without a read: both outcomes clear its ignore mark.
		ignoredRowMemo.delete(key)
		if (lane.lane === 'bound') {
			// a row an unfinished withdraw intent owns has its home elsewhere, so its ignore mark goes. An unusable or
			// unbound intent sidecar leaves the row ignored: nothing is written for it.
			if (owned === undefined) owned = await unfinishedWithdrawKeysForSettle()
			if (owned === null) continue
			if (commitBlocked.has(key) || owned.has(key)) {
				toClear.push(key)
				continue
			}
		}
		if (lane.lane === 'bound') {
			// The same refusal commitScanProgressV3 applies (pending, exceptions, confirmed intents). A row already
			// credited there is not added again; its ignore mark is cleared because its home is elsewhere.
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
			// read inside the mutation, so an intent opened since the judgement is not paid again here.
			const outside = pendingOutsideWithdrawIntents(moved)
			return { ...s, pending: [...s.pending, ...outside.filter((p) => !present.has(p.eventKey.toLowerCase()))] }
		}, 'reclassifyIgnoredAboveWatermark')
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
 * STOP path: guardian sync + promote only. Never withdrawNative / settle while closed.
 */
async function syncAndPromoteWhileStopped(provider: ethers.JsonRpcProvider, readContract: ethers.Contract, contractAddr: string, isCurrent: () => boolean): Promise<void> {
	await guardianStepForFlush(provider, contractAddr)
	if (!isCurrent()) return
	await promoteUnresolved(readContract, provider)
	await reclassifyIgnoredAboveWatermark(readContract, new Map())
}

/**
 * Regroups the settlement drafts this flush has put in the pool, while the signer reports a gas standby. Each guardian's beneficiary is read once,
 * before the snapshot the plan is built from. From that snapshot to the replacement nothing awaits, so the plan replaces the state it was built from.
 * A plan the pool refuses changes nothing: the original order is offered, and the next flush decides again.
 */
async function regroupSettlementForGas(
	readContract: ethers.Contract,
	runBatch: (entries: PayoutEntry[], ticket: SettlementTicket, afterReturned: boolean) => Promise<PoolOfferOutcome>,
	rowLimit: (route: string) => number
): Promise<void> {
	if (!gasState().active) return
	const guardianIds = new Set<bigint>()
	for (const entry of clPool.snapshotUnbound().entries) {
		const data = entry.draft.data
		if (data.kind !== 'batch') continue
		for (const row of data.entries) guardianIds.add(row.guardianId)
	}
	const beneficiaryOf = new Map<bigint, string>()
	for (const guardianId of guardianIds) {
		try {
			const raw: unknown = await readContract.guardianIdBeneficiary!(guardianId)
			const beneficiary = typeof raw === 'string' ? ethers.getAddress(raw) : ethers.ZeroAddress
			if (beneficiary !== ethers.ZeroAddress) beneficiaryOf.set(guardianId, beneficiary)
		} catch {
			// An unread beneficiary is not merged: its row is replayed alone and keeps its place.
		}
	}
	// No await from here to the replacement: the plan is built from the snapshot it replaces.
	const snapshot = clPool.snapshotUnbound()
	const plan = regroupSettlementDrafts<PayoutEntry, Extract<SettlementDatum, { kind: 'reoffer' }> | WithdrawSlotDatum>(snapshot, {
		gasActive: gasState().active,
		runBatch,
		factOf: (entry) => {
			const beneficiary = beneficiaryOf.get(entry.guardianId)
			return beneficiary === undefined ? undefined : { beneficiary, amountWei: entry.amount }
		},
		rowLimit,
	})
	if (plan === null) {
		logger(Colors.yellow('[validatorClRewardPayout] gas regroup skipped: a pool draft is not a settlement batch of this flush; the original order is offered'))
		return
	}
	if (!clPool.replaceUnbound(snapshot, plan as SubmissionDraft<ClPoolDatum>[], Date.now())) {
		logger(Colors.red('[validatorClRewardPayout] gas regroup plan refused by the pool; the original order is offered this round'))
	}
}

async function flushPendingBatches(
	provider: ethers.JsonRpcProvider,
	readContract: ethers.Contract,
	contractAddr: string,
	context: FlushRunContext
): Promise<void> {
	const budget: FlushRoundBudget = { batchesOffered: 0 }
	const isCurrent = () => context.isCurrent() && !context.signal?.aborted
	// Guardian sync + promote always run (even while STOP), so parked rows can enter lanes / payment array.
	if (!paymentLaneOpen(peekLatestState())) {
		await syncAndPromoteWhileStopped(provider, readContract, contractAddr, isCurrent)
		return
	}
	// A signer fault standby pauses the pass: no batch is assembled and nothing is offered. The STOP branch above keeps its own bookkeeping.
	if (signerFaultPauseNow()) return
	// The guardian library step comes first, so promotion and judging read a library that is as current as this pass can make it.
	await guardianStepForFlush(provider, contractAddr)
	// One chain-read pass for the judgements of this flush (promotion, ignored rows, lane rows), so an id is read
	// at most once in it.
	const chainPass: ChainReadPass = new Map()
	// Promotion is bookkeeping only and pays nothing. It runs before the idle and backoff returns, so parked rows are never stuck.
	await promoteUnresolved(readContract, provider, chainPass)
	if (!isCurrent()) return
	await reclassifyIgnoredAboveWatermark(readContract, chainPass)
	if (!isCurrent()) return
	await rejudgeLaneRows(readContract, chainPass)
	if (!isCurrent()) return
	const readinessRefreshed = await flushLaneQueues(provider, contractAddr, readContract, budget, isCurrent, context.signal)
	if (!isCurrent()) return
	flushRoundStopped = false
	noteSidecarStopped(peekLatestState())
	if (Date.now() < signerBackoffUntil) return

	// The settlement lane's readiness is read here, unless this pass already read the cluster readiness above.
	if (peekLatestState().pending.length > 0 && !readinessRefreshed) await refreshLaneReadiness('settlement')
	if (signerFaultPauseNow()) return

	// Pack-hash allowlist: out-of-list keys stay in pending unchanged (not issued).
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
	const batchBudget = Math.max(0, resolveMaxBatchesPerFlush() - budget.batchesOffered)
	if (!isCurrent()) return
	const flushPlan = planFlushOrder(stateForFlushPlan(peekLatestState()), {
		maxEntriesPerTx: autonomous ? Math.min(maxEntries, SETTLE_ENTRY_MAX) : maxEntries,
		realtimeQuota: resolveRealtimeFlushQuota(),
		historicalFloor: resolveHistoricalFlushFloor(),
		minBatches: Math.max(1, batchBudget),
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

	alertRowsAboveSingleLimit(recorded)
	// The signable set is read once, by the first planned batch that is mapped. The mapping below writes no state, so it holds for the pass.
	let signable: Set<string> | undefined
	const work = (batchBudget > 0 ? flushPlan.batches : []).flatMap((batchJson) => {
		const live = (signable ??= signableKeySet(peekLatestState()))
		const batch = batchJson.flatMap((row) => {
			const entry = entryFromJson(row)
			return entry && live.has(entry.eventKey) && (!issueAllowSet || issueAllowSet.has(entry.eventKey.toLowerCase())) ? [entry] : []
		})
		return splitEntriesForOnchain(batch).flatMap(packEntriesUnderAmountCap)
	}).slice(0, batchBudget)
	// One runner per flush. A lease grants the batch to it: it re-validates the rows, then sends them under that lease.
	const runBatch = async (sub: PayoutEntry[], ticket: SettlementTicket, afterReturned: boolean): Promise<PoolOfferOutcome> => {
		if (!isCurrent()) return 'failed_before_post'
		const state = peekLatestState()
		const pendingKeys = new Set(state.pending.map((row) => row.eventKey.toLowerCase()))
		for (const key of settlementReturnedSkip) if (!pendingKeys.has(key)) settlementReturnedSkip.delete(key)
		const live = signableKeySet(state)
		const returnedKeys = new Set([...settlementReturnedSkip].filter((key) => pendingKeys.has(key)))
		let candidates = sub.filter((entry) => live.has(entry.eventKey.toLowerCase()) && (!issueAllowSet || issueAllowSet.has(entry.eventKey.toLowerCase())))
		if (returnedKeys.size > 0) {
			candidates = candidates.filter((entry) => !returnedKeys.has(entry.eventKey.toLowerCase()))
			// Rows outside this lease's batch are never sent under it: the pool owns each row through one slot only.
			if (candidates.length === 0) {
				for (const key of returnedKeys) settlementReturnedSkip.delete(key)
				return 'failed_before_post'
			}
		}
		const admitted = await validateSettlementSources(candidates, provider, contractAddr)
		if (!isCurrent()) return 'failed_before_post'
		const ready = await populateSettlementBeneficiaries(admitted, readContract)
		if (!isCurrent()) return 'failed_before_post'
		const sourceFence = ready.length ? captureSettlementSourceFence(ready, contractAddr) : null
		if (!ready.length || flushRoundStopped) return 'failed_before_post'
		if (!sourceFence) {
			logger(Colors.yellow('[validatorClRewardPayout] local finalized source admission is unavailable or changed; candidate remains pending'))
			return 'failed_before_post'
		}
		if (returnedKeys.size > 0) for (const key of returnedKeys) settlementReturnedSkip.delete(key)
		const outcome = await submitPayableBatch(contractAddr, ready, sourceFence, ticket, isCurrent)
		// The batch was handed off to successor intents: the pool offers them, and this batch is not re-scanned.
		if (outcome === 'gas_shrunk') return 'busy'
		if (outcome === 'signer_refused_retry' && !afterReturned) {
			// Same flush, as before the pool: after a refused batch the next batch is the latest pending rows minus the returned ones.
			// It is offered once more, as its own slot; a second refusal in that batch is not re-batched again.
			const latest = peekLatestState()
			const latestLive = signableKeySet(latest)
			const skipped = new Set([...settlementReturnedSkip].filter((key) => latest.pending.some((row) => row.eventKey.toLowerCase() === key)))
			const nextBatch = latest.pending.map(entryFromJson).filter((entry): entry is PayoutEntry => entry !== null && latestLive.has(entry.eventKey.toLowerCase()) &&
				!skipped.has(entry.eventKey.toLowerCase()) && (!issueAllowSet || issueAllowSet.has(entry.eventKey.toLowerCase())))
				.sort((a, b) => a.blockNumber - b.blockNumber || a.withdrawalIndex - b.withdrawalIndex)
				.slice(0, autonomous ? Math.min(maxEntries, SETTLE_ENTRY_MAX) : maxEntries)
			if (nextBatch.length > 0) enqueueSettlementBatch(contractAddr, nextBatch, true, runBatch)
		}
		return outcome === 'accepted' ? 'accepted' : outcome === 'signer_refused_retry' ? 'busy' : 'failed_before_post'
	}
	refreshSettlementPool()
	for (const sub of work) {
		if (sub.length === 0) continue
		if (enqueueSettlementBatch(contractAddr, sub, false, runBatch)) budget.batchesOffered += 1
	}
	if (!isCurrent()) return
	if (work.length > 0) await regroupSettlementForGas(readContract, runBatch, () => (autonomous ? Math.min(maxEntries, SETTLE_ENTRY_MAX) : maxEntries))
	await pumpSettlementPool(() => flushRoundStopped || signerFaultPauseNow() || !isCurrent(), context)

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
	// C2c: a read that began while the pool was open commits nothing once the pool has paused or changed its pressure generation. The range is read again.
	if (poolGateMovedSince(ticket.poolEpoch)) return null
	const inWindow = scanned.filter((e) => e.scanLine === line && e.blockNumber >= from && e.blockNumber <= okThrough)
	// Classification sends every row above 1 CNET to the over-limit list before a commit, so no row above the source cap reaches here.
	const rows = inWindow.map(entryToJson)
	const parked = unresolved.filter((r) => r.scanLine === line && r.blockNumber >= from && r.blockNumber <= okThrough)
	// Parked rows are written to the sidecar first, then the cursor (plan A order). The sidecar stays the promotable store.
	// a commit with rows to write binds the intent sidecar itself. It does not rely on the collect that made the rows,
	// since rows may reach it by another route or be read after a reset. An unusable or unbound sidecar stops the commit before anything is written.
	if (rows.length && (await unfinishedWithdrawKeysForSettle()) === null) throw new Error('withdraw_intent_sidecar_not_bound: the scan commit is refused')
	parkRows(parked)
	let added = 0
	await mutateState((s) => {
		const refused = scanRefusal(s, line, from - 1, ticket)
		if (refused) {
			ticket.refused = refused
			return s
		}
		const exceptionRows: ClExceptionRow[] = parked.map((r) => ({ eventKey: r.eventKey, blockNumber: r.blockNumber, withdrawalIndex: r.withdrawalIndex, reason: 'parked' as const }))
		const recorded = recordExceptionsV3(s, exceptionRows)
		// a row of an unfinished withdraw intent never reaches pending from a scan. Read inside this mutation: an intent
		// opened after collect (or a sidecar that is no longer usable) refuses the write, and the range is read again.
		const next = commitScanProgressV3(recorded, { line, okThrough, entries: pendingOutsideWithdrawIntents(rows), okThroughHash })
		added = next.pending.length - s.pending.length
		return next
	}, 'commitScanRange')
	if (ticket.refused) return null
	return added
}


type WorkerKind = 'historical' | 'realtime' | 'flush'
const WORKER_KINDS: readonly WorkerKind[] = ['historical', 'realtime', 'flush']
/** Independent workers: historical scan line, realtime scan line, and one flush (signing) lane. */
const workerBusy: Record<WorkerKind, boolean> = { historical: false, realtime: false, flush: false }
const workerRun: Record<WorkerKind, number> = { historical: 0, realtime: 0, flush: 0 }
const flushRunGate = createClFlushRunGate()
const workerTimers: Partial<Record<WorkerKind, ReturnType<typeof setTimeout>>> = {}
let immediateFlushTimer: ReturnType<typeof setTimeout> | null = null
let intentReconciliationInFlight: Promise<void> | null = null

function releaseTimedOutPoolLease(): void {
	const release = activePoolLeaseRelease
	activePoolLeaseRelease = null
	try {
		if (release) release()
	} finally {
		settlementPumpId += 1
		settlementLeaseActive = false
	settlementRerunRequested = false
		abandonWithdrawWaiters()
	}
}

/** Coalesce signer replies and new lane rows into an immediate pass; the interval is only a recovery backstop. */
function requestImmediateFlush(): void {
	if (!payoutStarted || reporterStopping || immediateFlushTimer !== null) return
	immediateFlushTimer = setTimeout(() => {
		immediateFlushTimer = null
		void runWorkerStep('flush')
	}, flushRerunDelayMs(signerBackoffUntil, Date.now()))
	immediateFlushTimer.unref()
}

/** Keep proof reads single-flight and let the ordinary flush pump own every signer POST. */
function scheduleIntentReconciliation(): void {
	if (intentReconciliationInFlight !== null) return
	intentReconciliationInFlight = recoverOpenIntents()
		.then((queuedReoffer) => {
			if (queuedReoffer) requestImmediateFlush()
		})
		.catch((error) => logger(Colors.yellow(`[validatorClRewardPayout] background reconciliation failed: ${(error as Error).message}`)))
		.finally(() => {
			intentReconciliationInFlight = null
		})
}

function resolveWorkerRpcTimeoutMs(): number {
	return resolveClaimRpcHttpTimeoutMs()
}

/**
 * Flush job watchdog. A flush job that is still unsettled after the cap is ALERTed and counted, and the ALERT repeats
 * every cap while the job stays open. The watchdog only observes: it never releases the signing lane and never starts
 * a new job or re-signs a batch (a second signature for the same keys could pay twice). Manual handling only.
 * Default cap = 1 200 000 ms to cover a slow flush, signer-proof read, and guarded offer. A normal job takes seconds.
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
/** Bounds: the catch-up runs at most this many blocks ahead of the paid prefix B. */
const SCAN_LOOKAHEAD_MAX = 8192

/**
 * At start: the paid prefix B and each hashed follow range end must still be on the live chain. A mismatch on B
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
		await mutateState((s) => reorgRollbackV3(s, { blockNumber: cut, blockHash: cutHash }), 'verifyPaidLedgerAtStart')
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
		}), 'verifyPaidLedgerAtStart')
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
	}, 'fixBoundaryFromLiveHead')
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
				let rollbackApplied = false
				await mutateState((s) => {
					if (!s.boundaryH || s.boundaryH.blockNumber !== boundary.blockNumber || s.boundaryH.blockHash !== boundary.blockHash) return s
					// Reorg rollback can revoke paid ranges without moving either cursor; invalidate every in-flight old scan ticket anyway.
					const rolledBack = reorgRollbackV3(s, { blockNumber: cut, blockHash: cutHash })
					// Count before persistence, like cursorRollbacks in commitStateMutation: a failed write only causes a safe reread.
					cursorRollbacks++
					rollbackApplied = true
					return rolledBack
				}, 'checkAndLockBoundary')
				if (rollbackApplied) {
					logger(
						Colors.yellow(
							`[validatorClRewardPayout] rolled back to safe point H=${cut} hash=${cutHash.slice(0, 14)}…; rows above it are rescanned`
						)
					)
				}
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

/**
 * C2c: whether the unified pool's pressure gate is paused, or has changed its generation (pause or resume) since a scan read its epoch. A scan
 * that read under one generation writes nothing after the change.
 */
function poolGateMovedSince(epoch: number | undefined): boolean {
	const gate = clPool.pauseState()
	return gate.paused || (epoch !== undefined && gate.epoch !== epoch)
}

/** C2c: logs the pool's pressure notices (pause, still paused, resume). The scan that finds them logs them, so each reaches the log once. */
function logPoolNotices(): void {
	for (const notice of clPool.takeNotices()) {
		if (notice === 'paused') logger(Colors.yellow(`[validatorClRewardPayout] pool pressure: scans paused, depth=${clPool.depth()}`))
		else if (notice === 'still_paused') logger(Colors.red(`[validatorClRewardPayout] ALERT pool_pressure_still_paused depth=${clPool.depth()}`))
		else logger(Colors.cyan(`[validatorClRewardPayout] pool pressure: scans resumed, depth=${clPool.depth()}`))
	}
}

/** One scan step of one line. Its RPC reads run outside the queue; the result is merged as one serial commit. */
const pausedScanLogAt = new Map<string, number>()

/** A paused scan is logged at most once a minute per line and reason. It reads no block and moves no cursor. */
function notePausedScan(kind: 'historical' | 'realtime', reason: ScanPauseReason): void {
	const id = `${kind}:${reason}`
	const now = Date.now()
	if ((pausedScanLogAt.get(id) ?? 0) + 60_000 > now) return
	pausedScanLogAt.set(id, now)
	logger(Colors.yellow(`[validatorClRewardPayout] ${kind} scan paused: reason=${reason}; no block is read and no cursor moves; retried on a later step`))
}

/**
 * A configured guardian store that is not caught up puts the scans on standby. The standby is entered once with an ALERT.
 * Each full minute it writes one retry line; the follow timer (15 s) keeps trying meanwhile. The first scan step that passes the gate
 * again clears it with a recovery ALERT.
 */
const GUARDIAN_STANDBY_RETRY_MS = 60_000
let guardianStandby: { lastRetryAtMs: number; retries: number } | null = null

function noteGuardianStandby(): void {
	const now = Date.now()
	if (guardianStandby === null) {
		guardianStandby = { lastRetryAtMs: now, retries: 0 }
		logger(Colors.red('[validatorClRewardPayout] ALERT guardian_standby_entered: the guardian store is not caught up; scans pause, no block is read and no cursor moves'))
		return
	}
	if (now - guardianStandby.lastRetryAtMs < GUARDIAN_STANDBY_RETRY_MS) return
	guardianStandby.lastRetryAtMs = now
	guardianStandby.retries += 1
	logger(Colors.yellow(`[validatorClRewardPayout] guardian standby retry=${guardianStandby.retries}: still not caught up; scans stay paused`))
}

function clearGuardianStandby(): void {
	if (guardianStandby === null) return
	const { retries } = guardianStandby
	guardianStandby = null
	logger(Colors.cyan(`[validatorClRewardPayout] ALERT guardian_standby_recovered: caught up; scans resume after ${retries} retries`))
}

/**
 * Read-only input for the signer fault standby: the signer driver's state through signerFaultStandby(). Nothing is registered until the
 * driver is wired; with no source no signer fault is known, and neither the scans nor the guardian follow pause for one.
 */
let signerFaultStandbySource: (() => boolean) | null = null

export function registerSignerFaultStandbySource(source: (() => boolean) | null): void {
	signerFaultStandbySource = source
}

function signerFaultPauseNow(): boolean {
	return signerFaultStandbySource !== null && signerFaultStandbySource() === true
}

/**
 * Reports signer facts to the standby driver, in order, and resolves once each one has been reduced. A report never throws: a failed send is
 * logged and the caller's own result stands. With no driver wired (before the resident start) nothing is reported.
 */
async function reportSignerFact(...events: Array<SignerEvent | null | undefined>): Promise<void> {
	const driver = signerStandbyDriver
	if (!driver) return
	for (const event of events) {
		if (!event) continue
		try {
			await driver.send(event)
		} catch (error) {
			logger(Colors.red(`[validatorClRewardPayout] signer fact not reported: ${(error as Error).message}`))
		}
	}
	if (events.some((event) => event !== null && event !== undefined && signerFactCanEnableFlush(event.type))) requestImmediateFlush()
}

// The signer fault standby driver of this process. Wired once by the resident start, and its state is the fault source above.
let signerStandbyDriver: SignerStandbyDriver | null = null

/** The body of one probe POST: the ledger's own offer of the ticket. It is rebuilt and identity-checked, never taken from a stored copy. */
type SignerProbeBody =
	| { lane: 'settlement'; payment: ClJobPayment }
	| { lane: 'withdraw'; record: WithdrawIntentRecord; keyArray: string; vdr: string }

/** The ledger's own body of one ticket, for the probe POST and its rebuild. A missing intent or record is an error, so the ticket waits. */
function probeBodyOf(ticket: ProbeTicket): SignerProbeBody {
	const key = ticket.key
	if (key === null) throw new Error('SIGNER_PROBE_NO_KEY')
	if (ticket.lane === 'settlement') {
		const config = resolveSignerConfig()
		const intent = peekLatestState().settleIntents.find((item) => item.idempotencyKey === key)
		if (!config || !intent) throw new Error('SIGNER_PROBE_NO_SOURCE')
		return { lane: 'settlement', payment: rebuildClJobPayment(config, intent) }
	}
	const config = readVdrSignerConfig()
	const record = withdrawSidecarRef?.get(key)
	if (!config || !record) throw new Error('SIGNER_PROBE_NO_SOURCE')
	assertRebuiltWithdrawIdentity(record, CL_WITHDRAW_CHAIN_ID, CONET_VALIDATOR_DEPOSIT_REDEEM)
	return { lane: 'withdraw', record, keyArray: config.keyArray, vdr: CONET_VALIDATOR_DEPOSIT_REDEEM }
}

/**
 * The reporter's io for the standby probes. Reads are read-only and report nothing: a probe never reaches the lanes except through its
 * ticket. The POST goes through the exempt probe port of each route, the only send that the standby gate lets through.
 */
function signerProbeIo(): SignerProbeIo<SignerProbeBody> {
	return {
		status: async (ticket, fault) => {
			const post = isPostFault(fault)
			if (ticket.lane === 'settlement') {
				const config = resolveSignerConfig()
				const intent = config && ticket.key !== null ? peekLatestState().settleIntents.find((item) => item.idempotencyKey === ticket.key) : undefined
				if (!config || !intent) throw new Error('SIGNER_PROBE_NO_SOURCE')
				const proof = await readClPaymentProof(config.socketPath, { paymentKey: intent.idempotencyKey, requestFingerprint: intent.requestFingerprint }, intent.eventKeys)
				const answer = settlementProbeStatus(proof, post)
				return post && answer.category === 'resend' ? { category: 'wait' } : answer
			}
			const config = readVdrSignerConfig()
			if (!config || ticket.key === null) throw new Error('SIGNER_PROBE_NO_SOURCE')
			const answer = withdrawProbeStatus(await readClWithdrawProof(config.socketPath, ticket.key), post)
			return post && answer.category === 'resend' ? { category: 'wait' } : answer
		},
		readiness: () => readClLaneReadiness(readVdrSignerConfig()?.socketPath),
		original: (ticket) => probeBodyOf(ticket),
		rebuild: (ticket) => probeBodyOf(ticket),
		postBody: async (body, signal) => {
			if (body.lane === 'settlement') {
				const config = resolveSignerConfig()
				if (!config) throw new Error('SIGNER_PROBE_NO_SOURCE')
				return postClJobProbe(settlementProbeSend(config, signerFaultPauseNow), body.payment)
			}
			const config = readVdrSignerConfig()
			if (!config?.guardedPayment) throw new Error('SIGNER_PROBE_NO_SOURCE')
			assertWithdrawSendable(body.record, config.keyArray)
			if (body.keyArray !== config.keyArray || !withdrawMemo.notAdmitted.delete(body.record.key)) throw new Error('WITHDRAW_PROBE_NOT_AUTHORIZED')
			return postClWithdrawProbe(withdrawProbeSend(config.guardedPayment, signerFaultPauseNow), body.keyArray, body.vdr, body.record, signal)
		},
	}
}

/** The signer standby runtime of this process: the driver, its one-second tick, and its fault source. Wired by the resident start. */
let signerStandbyRuntime: SignerStandbyRuntime | null = null

/**
 * Wires the fault standby runtime into the reporter: the driver with its real probes, the tick, and the fault source the scans read. Enter writes
 * the positions and drops the requests not yet handed to the signer. A stop ends the tick and the source; a start builds a new driver.
 */
function wireSignerFaultStandby(): void {
	if (signerStandbyRuntime) return
	const probes = createSignerProbes(signerProbeIo())
	const deps: DriverDeps = {
		nowMs: () => performance.now(),
		enterStandby: () => writePositionsOnSignerStandbyEntry(),
		dropUnsent: () => clPool.clearNeverHanded(Date.now()),
		read: probes.read,
		post: probes.post,
		permitted: () => peekLatestState().signerControl?.stop !== true,
		alert: (code) => logger(Colors.red(`[validatorClRewardPayout] ALERT signer_standby_${code}`)),
		probeTimeoutMs: 60_000,
	}
	const runtime = createSignerStandbyRuntime(deps, {
		setIntervalFn: (fn, ms) => {
			const handle = setInterval(fn, ms)
			handle.unref()
			return handle
		},
		clearIntervalFn: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
		onSource: registerSignerFaultStandbySource,
	})
	signerStandbyRuntime = runtime
	signerStandbyDriver = runtime.driver
	runtime.start()
}
/** True once the positions of the current fault standby are on disk. Cleared when no fault standby is in force. */
let signerStandbyEntryWritten = false

/**
 * Entering a fault standby writes the scan positions before anything else is read, and logs the positions read back from the committed
 * state. Once per entry; the scans read nothing while the standby lasts.
 */
// The write in flight. The driver's entry and the scan both ask for it; the second caller waits on the first write instead of writing again.
let signerStandbyEntryWrite: Promise<void> | null = null

async function writePositionsOnSignerStandbyEntry(): Promise<void> {
	if (signerStandbyEntryWritten) return
	if (!signerStandbyEntryWrite) {
		signerStandbyEntryWrite = (async () => {
			const committed = await mutateState((s) => ({ ...s }), 'writePositionsOnSignerStandbyEntry')
			signerStandbyEntryWritten = true
			logger(Colors.yellow(`[validatorClRewardPayout] signer standby entry: positions written historicalCursor=${committed.historicalCursor} realtimeCursor=${committed.realtimeCursor}`))
		})().finally(() => {
			signerStandbyEntryWrite = null
		})
	}
	return signerStandbyEntryWrite
}

/** The guardian follow pause: STOP and a signer fault standby pause the follow; a gas standby does not. */
export function guardianFollowPausedBy(): FollowPauseReason | null {
	return followPauseReason({ stop: peekLatestState().signerControl?.stop === true, signerFaultStandby: signerFaultPauseNow() })
}

async function scanLineStep(
	kind: 'historical' | 'realtime',
	provider: ethers.JsonRpcProvider,
	readContract: ethers.Contract,
	proxyAddr: string
): Promise<void> {
	// C2c: both scans ask the unified pool's pressure before any read. A paused pool stops them with no RPC call, so no cursor moves and no row is dropped.
	clPool.tick(Date.now())
	logPoolNotices()
	const gate = clPool.pauseState()
	if (gate.paused) return
	// STOP and an unready guardian both pause the scans before any read. A paused scan moves no cursor and writes no row.
	// A signer fault standby pauses the scans as well. Its entry writes the positions before the pause is returned; a gas standby is not an input.
	const signerFault = signerFaultPauseNow()
	const pause = scanPauseReason({
		stop: peekLatestState().signerControl?.stop === true,
		guardianReady: guardianClassificationReady(),
		signerFaultStandby: signerFault,
	})
	if (!signerFault) signerStandbyEntryWritten = false
	if (pause === 'guardian_not_ready') noteGuardianStandby()
	if (pause === 'signer_fault_standby') {
		try {
			await writePositionsOnSignerStandbyEntry()
		} catch (e) {
			logger(Colors.red(`[validatorClRewardPayout] ALERT signer_standby_entry_write_failed: ${(e as Error).message}; no block is read, the write is retried on the next pass`))
			return
		}
	}
	if (pause) return notePausedScan(kind, pause)
	clearGuardianStandby()
	const readEpoch = gate.epoch
	const floor = resolveDeployBlockFloor()
	const liveHead = Number(await provider.getBlockNumber())
	if (!Number.isFinite(liveHead) || liveHead < floor) return
	const depth = resolveConfirmationDepth()
	if (!(await checkAndLockBoundary(provider, liveHead, depth))) return

	// Bounds, checked before any read: the catch-up never runs more than SCAN_LOOKAHEAD_MAX blocks ahead of its paid prefix B. The pending
	// count and the pay queue no longer gate the scans (C2c): the pool's pressure gate above is the only queue gate.
	const bounded = peekLatestState()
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
	// The ticket covers both the paid-range jump and its following read/commit.
	const ticket: ScanTicket = { rollbacks: cursorRollbacks, invalidations: scanInvalidations, poolEpoch: readEpoch }
	// Paid ranges are jumped without a read: the line's cursor moves to the plan's position before the window is read.
	const cursorBefore = kind === 'historical' ? peekLatestState().historicalCursor : peekLatestState().realtimeCursor
	const cursorAfter = kind === 'historical' ? plan.historicalCursor : plan.realtimeCursor
	// C2c: the pool may have paused while the bounds above were read. A paused pool moves no cursor, so nothing is written from here.
	if (poolGateMovedSince(readEpoch)) return
	if (cursorAfter !== cursorBefore) {
		await mutateState((s) => {
			const refused = scanRefusal(s, kind, cursorBefore, ticket)
			if (refused) {
				ticket.refused = refused
				return s
			}
			return kind === 'historical' ? { ...s, historicalCursor: plan.historicalCursor } : { ...s, realtimeCursor: plan.realtimeCursor }
		})
		if (ticket.refused) {
			// Report the paid-range jump interval, not the following read window; the latter was never started.
			return noteScanDiscarded(kind, cursorBefore + 1, cursorAfter, ticket.refused, true)
		}
	}

	const range = kind === 'historical' ? plan.historical : plan.realtime
	if (!range) return
	const { from, to } = range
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
		if (added === null) {
			// A commit refused by the pool gate (C2c) notes no discard: the range is read again on a later step.
			if (ticket.refused === undefined) return
			return noteScanDiscarded(kind, from, to, ticket.refused)
		}
		written = true
		if (added > 0) {
			logger(
				Colors.cyan(
					`[validatorClRewardPayout] ${kind} +${added} pending=${peekLatestState().pending.length} through ${from}..${okThrough}`
				)
			)
			requestImmediateFlush()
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
	if (kind === 'flush' && !flushRunGate.tryStart()) return 'busy'
	try {
	if (workerBusy[kind]) {
		return 'busy'
	}
	if (kind === 'flush') {
		const state = peekLatestState()
		scheduleRetainedBatchObservation(state)
		if (!paymentLaneOpen(state)) {
			return 'done'
		}
	}
	workerBusy[kind] = true
	const run = ++workerRun[kind]
	const flushController = kind === 'flush' ? new AbortController() : null
	const flushContext: FlushRunContext = { isCurrent: () => workerRun[kind] === run, signal: flushController?.signal }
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
		if (kind === 'flush') {
			// Proof reads are a read-only reconciliation lane; never serialize a new send behind every open intent.
			scheduleIntentReconciliation()
		}
		const providerStartedAt = Date.now()
		const provider = createClaimRpcProvider()
		await requireClaimChain(provider)
		logger(Colors.cyan(`[validatorClRewardPayout] flush phase provider+chain elapsedMs=${Date.now() - providerStartedAt}`))
		if (workerRun[kind] !== run) return
		const readContract = makeReadContract(proxyAddr, provider)
		if (kind === 'flush') {
			const flushStartedAt = Date.now()
			await flushPendingBatches(provider, readContract, proxyAddr, flushContext)
			logger(Colors.cyan(`[validatorClRewardPayout] flush phase batch-plan+offers elapsedMs=${Date.now() - flushStartedAt}`))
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
		// Persisted intents own their deterministic idempotency keys. Detach the hung read/offer; the next pass reconciles
		// signer state first, and an unknown result stays outstanding without a new key or an automatic duplicate.
		flushController?.abort()
		workerRun[kind]++
		workerBusy[kind] = false
		releaseTimedOutPoolLease()
		logger(
			Colors.yellow(
				`[validatorClRewardPayout] flush step exceeded ${timeoutMs}ms: job detached; idempotency-key reconciliation required before any retry`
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
	} finally {
		if (kind === 'flush' && flushRunGate.finish() && paymentLaneOpen(peekLatestState())) requestImmediateFlush()
	}
}


function flushHasImmediateWork(): boolean {
	const state = peekLatestState()
	if (!paymentLaneOpen(state) || signerFaultPauseNow()) return false
	if (signableKeySet(state).size > 0 || state.settleIntents.some((intent) => intent.status !== 'review_hold' && OPEN_INTENT_STATUSES.has(intent.status))) return true
	if (poolLaneQueue.size > 0 || projectLaneQueue.size > 0 || clPool.depth() > 0 || withdrawWaiters.length > 0) return true
	return withdrawSidecarRef?.someUnfinishedStatus((record) => record.status === 'OPEN' || record.status === 'CONFIRMED') === true
}

function scheduleWorker(kind: WorkerKind): void {
	if (!payoutStarted) return
	workerTimers[kind] = setTimeout(async () => {
		await runWorkerStep(kind)
		scheduleWorker(kind)
	}, Math.max(
		resolveClWorkerDelayMs(kind, kind === 'flush' && flushHasImmediateWork(), process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_TICK_MS),
		kind === 'flush' ? Math.max(0, signerBackoffUntil - Date.now()) : 0,
	))
}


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

// This guard covers the wait for the serial ops queue. The fence is
// idempotent when owned by this resident. Only the commit confirms STOP.
function holdStop(): () => void {
	pendingStopRequests++
	residentStopReleased = false
	try {
		if (residentClaimStopProjection) {
			assertStateWriterLeaseCurrent()
			installProjectionFence(residentClaimStopProjection)
		}
		return () => { pendingStopRequests-- }
	} catch (cause) {
		pendingStopRequests--
		stateWriteUncertain ??= new StateWriteUncertainError('STOP fence not confirmed', false, { cause })
		throw cause
	}
}

async function engageStop(): Promise<DualCursorState> {
	const unhold = holdStop()
	try {
		return await mutateState((latest) => ({ ...latest, signerControl: { ...(latest.signerControl ?? {}), stop: true } }), 'engageStop')
	} catch (error) {
		stateWriteUncertain ??= new StateWriteUncertainError('STOP not confirmed; keep writer closed', false, { cause: error })
		throw error
	} finally { unhold() }
}

/** Asked for the operator's information from the resident's ops entry; the read-only call carries no payment. */
async function operatorSignerReadiness(): Promise<SignerReadiness> {
	const config = readVdrSignerConfig()
	return config ? signerReadiness(config) : { ready: false, reason: 'signer_not_configured' }
}

/** An owner-only observation is bound to a live retained Claim intent. It does not permit any ledger mutation. */
function isBatchObservationTarget(intent: SettleIntent): boolean {
	return intent.txHash === undefined && intent.receiptStatus === undefined &&
		(intent.status === 'review_hold' || (intent.status === 'uncertain' && isUnverifiedFinalRefusalNote(intent.note ?? '')))
}

async function inspectRetainedBatchIntent(paymentKey: string): Promise<SignerBatchObservation> {
	if (stateWriteUncertain) return 'UNAVAILABLE'
	const before = peekLatestState()
	const intent = before.settleIntents.find((item) => item.idempotencyKey === paymentKey)
	if (!intent || !isBatchObservationTarget(intent)) return 'UNKNOWN'
	const snapshot = captureBatchCommitSnapshot(before, intent)
	if (snapshot.frozen.length || snapshot.held.length || snapshot.owners.length !== 1 || snapshot.pending.length !== intent.eventKeys.length) return 'UNKNOWN'
	const config = readVdrSignerConfig()
	if (!config) return 'UNAVAILABLE'
	let signerObservation: SignerBatchObservation
	try {
		const tx = rebuildSignerTxFromIntent(intent, config.keyArray)
		signerObservation = await readSignerBatchObservation(config, tx, claimTicketRef(intent.intentId), 750)
	} catch {
		return 'UNAVAILABLE'
	}
	if (stateWriteUncertain) return 'UNAVAILABLE'
	const latest = peekLatestState()
	const current = latest.settleIntents.find((item) => item.idempotencyKey === paymentKey)
	if (!current || JSON.stringify(captureBatchCommitSnapshot(latest, current)) !== JSON.stringify(snapshot)) return 'UNKNOWN'
	return signerObservation
}

let batchObservationInFlight = false
let nextBatchObservationAt = 0
let batchObservationCursor = 0
const MAX_BATCH_OBSERVATION_SCAN = 64

function scheduleRetainedBatchObservation(state: DualCursorState): void {
	// Observation has the same owner-only access prerequisite as targeted ops status, including during STOP.
	if (!stopControlServer?.isReady() || stateWriteUncertain || batchObservationInFlight || Date.now() < nextBatchObservationAt) return
	nextBatchObservationAt = Date.now() + resolveSteadyTickMs()
	const intents = state.settleIntents
	let paymentKey: string | undefined
	for (let count = 0; count < Math.min(MAX_BATCH_OBSERVATION_SCAN, intents.length); count++) {
		batchObservationCursor %= intents.length
		const intent = intents[batchObservationCursor++]!
		if (isBatchObservationTarget(intent)) {
			paymentKey = intent.idempotencyKey
			break
		}
	}
	if (!paymentKey) return
	batchObservationInFlight = true
	const job = inspectRetainedBatchIntent(paymentKey)
		.catch(() => 'UNAVAILABLE' as const)
		.then((status) => {
			logger(Colors.yellow(`[validatorClRewardPayout] batch signer observation=${status}; no unsigned proof idem=${paymentKey.slice(0, 24)}…`))
		})
		.finally(() => { batchObservationInFlight = false })
	activeReporterJobs.add(job)
	void job.then(() => activeReporterJobs.delete(job), () => activeReporterJobs.delete(job))
}

/** Internal marker for the signer wait after a committed release. Same key as the server's Symbol.for('claimOps.stopControl.tail'). */
const STOP_CONTROL_TAIL = Symbol.for('claimOps.stopControl.tail')

/** Timing line with fixed labels and milliseconds only. A logging failure never blocks the control queue. */
function logStopTiming(label: string, fields: Record<string, unknown>): void {
	try { logger(`[validatorClRewardPayout] ${label} timing ` + JSON.stringify(fields)) } catch { /* ignored */ }
}

/** Startup-only warm of the withdraw-intent index. Read-only; never throws; warms only when every gate holds. */
let sidecarWarmReport: { lease: StateWriterLease; generation: StateWriterLease['generation']; sidecar: WithdrawIntentSidecar; ms: number } | null = null
const sidecarStopHeld = (): boolean => residentClaimStopProjection != null && readStopProjection(residentClaimStopProjection) === true && peekLatestState().signerControl?.stop === true
function warmWithdrawIntentSidecarAtStartup(): void {
	sidecarWarmReport = null
	withdrawIntentCache = null
	const started = performance.now()
	try {
		const lease = residentStateWriterLease
		if (!lease || stateWriteUncertain || !sidecarStopHeld()) return
		assertStateWriterLeaseCurrent()
		const sidecar = WithdrawIntentSidecar.open(withdrawIntentsPath(lease.filePath), CL_WITHDRAW_CHAIN_ID, CONET_VALIDATOR_DEPOSIT_REDEEM)
		if (sidecar.unavailable !== null || sidecar.loadFailed !== null) return
		const binding = decideWithdrawBinding({ usable: true, headerId: sidecar.header, recordCount: sidecar.count(), ledgerId: peekLatestState().metrics.laneIntentSidecarId })
		if (binding.verdict !== 'ok') return
		assertStateWriterLeaseCurrent()
		if (!sidecarStopHeld()) return
		if (residentStateWriterLease !== lease || stateWriteUncertain) return
		withdrawIntentCache = { file: withdrawIntentsPath(lease.filePath), sidecar, bound: false }
		sidecarWarmReport = { lease, generation: lease.generation, sidecar, ms: Math.max(0, performance.now() - started) }
	} catch {
		sidecarWarmReport = null
		withdrawIntentCache = null
	}
}
/** Hot only for the same resident generation, a still-valid cache and a certain write state. */
function sidecarWarmNow(): boolean {
	try {
		const lease = residentStateWriterLease
		const warm = sidecarWarmReport
		if (!lease || !warm || lease !== warm.lease || lease.generation !== warm.generation || stateWriteUncertain) return false
		assertStateWriterLeaseCurrent()
		const cache = withdrawIntentCache
		return cache !== null && cache.sidecar === warm.sidecar && cache.file === withdrawIntentsPath(lease.filePath) && warm.sidecar.unavailable === null && warm.sidecar.loadFailed === null
	} catch {
		return false
	}
}
/** Read-only status. Nothing is written. The lane is checked again before the reply, so a stale answer is refused. */
async function statusReply(paymentKey: string | undefined): Promise<Record<string, unknown>> {
	const laneAtStart = paymentLaneOpen(peekLatestState()) ? 'open' : 'stopped'
	const writeAtStart = stateWriteUncertain
	const body: Record<string, unknown> = paymentKey
		? { lane: laneAtStart, p4SignerObservation: await inspectRetainedBatchIntent(paymentKey) }
		: { lane: laneAtStart, signer: await operatorSignerReadiness(), writeUncertain: Boolean(stateWriteUncertain), rpcSource: claimRpcSource(), ...stopControlSummary(peekLatestState()), scanDiscards: scanDiscardStatus() }
	const laneNow = paymentLaneOpen(peekLatestState()) ? 'open' : 'stopped'
	if (laneNow !== laneAtStart || pendingStopRequests || stateWriteUncertain !== writeAtStart) throw new Error('CLAIM_OPS_STATUS_STALE')
	const warmNow = sidecarWarmNow()
	body.sidecarWarm = warmNow
	body.sidecarWarmMs = warmNow && sidecarWarmReport ? sidecarWarmReport.ms : null
	return body
}

/** The ops entry: status, release of the business STOP, and engaging it again. */
async function handleStopControl(command: StopControlCommand, ledgerFile: string, receivedAt: number): Promise<Record<string, unknown>> {
	const audit = stopAuditFile(ledgerFile)
	if (command.cmd === 'status') return statusReply(command.paymentKey)
	const who = { operator: command.operator, reason: command.reason, ...writerAuditIdentity() }
	const marks: Record<string, number> = {}
	if (command.cmd === 'stop') {
		let outcome = 'error'
		try {
			const commitStart = performance.now()
			const stopped = await engageStop()
			marks.commitMs = Math.round(performance.now() - commitStart)
			const auditStart = performance.now()
			appendStopAudit(audit, { event: 'stop.engaged', ...who, ...stopControlSummary(stopped) })
			marks.auditMs = Math.round(performance.now() - auditStart)
			outcome = 'ok'
			return { lane: 'stopped', ...stopControlSummary(stopped) }
		} finally {
			logStopTiming('stop', { ...marks, outcome })
		}
	}
	const release: ReleaseTiming = { receivedAt, stages: { queueMs: Math.round(performance.now() - receivedAt) } }
	try {
		checkRelease(release)
		return await releaseStop(audit, who, release, marks)
	} finally {
		logStopTiming('release', { ...release.stages, ...marks, totalMs: Math.round(performance.now() - receivedAt) })
	}
}

async function releaseStop(audit: string, who: Record<string, unknown>, release: ReleaseTiming, marks: Record<string, number>): Promise<Record<string, unknown>> {
	assertStateWriterLeaseCurrent()
	if (paymentLaneOpen(peekLatestState())) return { lane: 'open', alreadyReleased: true, ...stopControlSummary(peekLatestState()) }
	// No release without a durable line saying who asked for it and why.
	const requestStart = performance.now()
	appendStopAudit(audit, { event: 'release.requested', ...who, ...stopControlSummary(peekLatestState()) })
	marks.requestAuditMs = Math.round(performance.now() - requestStart)
	let retired: ReturnType<typeof retireAvailablePermit>['permit'] = null
	const commitStart = performance.now()
	const released = await commitStateMutation((latest) => {
		const cleared = retireAvailablePermit({ ...(latest.signerControl ?? {}), stop: false })
		retired = cleared.permit
		return { ...latest, signerControl: cleared.control }
	}, release, 'release')
	marks.commitMs = Math.round(performance.now() - commitStart)
	if (released.signerControl?.stop !== false) throw new Error('CLAIM_OPS_RELEASE_REFUSED_RESIDENT_NOT_READY')
	try {
		if (!paymentLaneOpen(released) || readStopProjection(residentClaimStopProjection!) !== false) throw new Error('CLAIM_OPS_RELEASE_NOT_VISIBLE')
		const appliedStart = performance.now()
		appendStopAudit(audit, { event: 'release.applied', ...who, retiredPermit: retired, ...stopControlSummary(released) })
		marks.appliedAuditMs = Math.round(performance.now() - appliedStart)
	} catch (e) {
		await engageStop()
		throw new Error(`CLAIM_OPS_RELEASE_ROLLED_BACK: ${(e as Error).message}`)
	}
	clearSignerBackoff()
	logger(Colors.yellow(`[validatorClRewardPayout] business STOP released through the ops entry`))
	// The signer report is sent after the control queue is free. Non-enumerable, so it never serialises.
	const reply: Record<string, unknown> = { lane: 'open', ...stopControlSummary(released) }
	Object.defineProperty(reply, STOP_CONTROL_TAIL, { value: releaseReadinessTail })
	return reply
}

/** The signer wait after a committed release. The server runs it outside the control queue, under its deadline. */
async function releaseReadinessTail(): Promise<Record<string, unknown>> {
	// Reported to the operator. A signer that is not ready does not block the release: each round checks it again.
	const signer = await operatorSignerReadiness()
	if (!paymentLaneOpen(peekLatestState()) || pendingStopRequests || stateWriteUncertain) {
		throw new Error('CLAIM_OPS_RELEASE_NOT_VISIBLE')
	}
	return { signer }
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

/**
 * The state a resident start writes under STOP, from the state it read and the retired permit control. The start records no freeze and no
 * hold: the ledger is read as it stands, and a key is final only by the signer's paid or skipped report.
 */
export function startupStopState(state: DualCursorState, signerControl: DualCursorState['signerControl']): DualCursorState {
	return { ...state, signerControl }
}

export function startValidatorClRewardPayoutReporter(): void {
	if (payoutStarted) return
	if (reporterStopping || reporterStopPromise) throw new Error('STATE_WRITER_STOP_DRAIN_IN_PROGRESS')
	if (residentStateWriterLease) throw new Error('STATE_WRITER_LEASE_RETAINED; manual review required before restart')
	// The signer fault standby is wired before the payout is checked: a disabled payout runs no scan, and a later enabled one has its source.
	wireSignerFaultStandby()
	if (!payoutEnabled()) {
		logger(Colors.yellow('[validatorClRewardPayout] disabled (set CONET_VALIDATOR_CL_REWARD_PAYOUT=1)'))
		return
	}
	// Refuses before any write: a missing or invalid deploy floor, or an inconsistent one-shot fresh-start switch.
	resolveDeployBlockFloor()
	freshStartPlanFrom(process.env)
	// Pin mining pool / project wallet / 2000 pubkeys before any writer lease.
	try {
		pinClPayRoutingAtStart()
	} catch (e) {
		const message = (e as Error).message
		logger(Colors.red(`[validatorClRewardPayout] refusing to start: ${message}`))
		throw e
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
	// The guardian store is required. Without CONET_CL_GUARDIAN_DB_FILE the reporter refuses before any write, lease or fence,
	// and never idles with every row unresolved.
	if (!(process.env.CONET_CL_GUARDIAN_DB_FILE?.trim() ?? '')) {
		const message = '[reason=GUARDIAN_DB_NOT_CONFIGURED] CONET_CL_GUARDIAN_DB_FILE is unset; the reporter does not start without a guardian store'
		logger(Colors.red(`[validatorClRewardPayout] refusing to start: ${message}`))
		throw startupRefusalError(message)
	}
	claimRpcActiveEndpoints = null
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
	let startupLock: number | undefined
	try {
		// The read-only state and start checks run before the fence is installed. A refusal here leaves no fence behind,
		// so the next start is not stopped by CLAIM_STOP_FENCE_ACTIVE. The lease acquired above is held here.
		const initialState = loadState()
		// Startup remains stopped until the durable ledger and the external projection agree.
		startupLock = lockStopPublication(projection)
		installProjectionFence(projection)
		writeStopProjection(projection, true)
		const retired = retireAvailablePermit({ ...(initialState.signerControl ?? {}), stop: true })
		const stopBase = startupStopState(initialState, retired.control)
		let stoppedState = initialState
		if (initialState.signerControl?.stop !== true || retired.permit) {
			stoppedState = {
				...stopBase,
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
	} finally {
		if (startupLock !== undefined) fs.closeSync(startupLock)
	}
	const beginWorkers = (): void => {
		warmWithdrawIntentSidecarAtStartup()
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
				stopControlServer = startStopControlServer(opsSocket, (command, receivedAt) => handleStopControl(command, lease.filePath, receivedAt), holdStop, (error) => {
					logger(Colors.red(`[validatorClRewardPayout] ops entry unavailable; STOP stays: ${(error as Error)?.message ?? error}`))
				})
			} catch (e) {
				logger(Colors.red(`[validatorClRewardPayout] ops entry unavailable; STOP stays: ${(e as Error).message}`))
			}
		} else logger(Colors.yellow('[validatorClRewardPayout] no ops entry configured; STOP cannot be released'))
		const proxy = resolveValidatorDepositRedeemAddress() || CONET_VALIDATOR_DEPOSIT_REDEEM
		logger(Colors.cyan(`[validatorClRewardPayout] starting dual-cursor proxy=${proxy || 'unset'} floor=${resolveDeployBlockFloor()} flushTick=${resolveFlushTickMs()}ms scanTick=${resolveSteadyTickMs()}ms maxBatches=${resolveMaxBatchesPerFlush()} ` +
			`maxEntries=${resolveMaxEntriesPerTx()} rtQuota=${resolveRealtimeFlushQuota()} histFloor=${resolveHistoricalFlushFloor()} ` +
			`confirmDepth=${resolveConfirmationDepth()} pendingPool=on rpcSource=${claimRpcSourceLabel}`))
		for (const kind of WORKER_KINDS) void runWorkerStep(kind).finally(() => scheduleWorker(kind))
		// the guardian follow has its own 15 s timer; each tick is paused under STOP and under a signer fault standby, and never pays.
		startGuardianFollowTimer()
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
	stopGuardianFollowTimer()
	// The signer standby tick and its fault source end with the reporter. Standby is not persisted: a start builds a new driver.
	const standbyRuntime = signerStandbyRuntime
	signerStandbyRuntime = null
	signerStandbyDriver = null
	standbyRuntime?.stop()
	registerSignerFaultStandbySource(null)
	for (const kind of WORKER_KINDS) {
		const t = workerTimers[kind]
		if (t !== undefined) clearTimeout(t)
		delete workerTimers[kind]
	}
	if (immediateFlushTimer !== null) clearTimeout(immediateFlushTimer)
	immediateFlushTimer = null
	reporterStopPromise = (async () => {
		const ops = stopControlServer
		stopControlServer = null
		const projection = residentClaimStopProjection
		try {
			if (projection) await engageStop()
		} finally {
			if (ops) await ops.close()
		}
		// a follow tick in flight ends before the reporter's writer is released.
		await settleGuardianFollow()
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

