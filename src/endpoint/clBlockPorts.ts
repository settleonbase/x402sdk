/**
 * Shared CL block-line ports: the Claim RPC endpoints and provider, the block read, the judgement and the planning of one block.
 *
 * Moved unchanged from validatorClRewardPayoutReporter.ts, except planLineBlock, which takes its addresses and excluded-key test as
 * explicit deps (the only signature change). The module reads no file except the pinned project pubkey list, and it does not import the
 * reporter. It holds no STOP, ledger or standby driver.
 */
import fs from 'node:fs'
import net from 'node:net'
import { request as httpRequest } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { ethers } from 'ethers'
import Colors from 'colors/safe'
import { logger } from '../logger'
import { defaultProjectPubkeysFile, GUARDIAN_PROJECT_PUBKEYS_COUNT, GUARDIAN_PROJECT_PUBKEYS_SHA256, loadProjectPubkeys } from './clProjectPubkeys'
import { directChainDeps, judgeDirectRow, prefetchDirectResolutions, type DirectKey } from './clDirectResolution'
import { planBlockBatches, type BlockBatch, type BlockRow, type RowJudgement } from './clBlockBatches'
import { readVdrSignerConfig } from './vdrPayoutSigner'
import { CL_WITHDRAW_CHAIN_ID } from './clWithdrawBatch'
import type { ClPayLane } from './clPayClassify'
import { ClSignerReplyError, sendClJobPayment, type ClJobPayment, type ClTerminalReply } from './vdrPayoutSigner'
import { ClScopeStoppedError, type ClPostContext } from './clPaymentHttps'
import { offerClWithdraw } from './clWithdrawSigner'
import { isIsolatedRefusal, offerReplyEvent, settlementReplyOf } from './clSignerReplyMap'
import { readClLaneReadiness, laneMaySend, type ClLaneReadinessRead } from './clLaneReadiness'
import { SignerStandbyRefused } from './clSignerStandbyRuntime'
import type { SignerEvent } from './clSignerStandbyDriver'
import type { WithdrawBatchRow } from './clWithdrawBatch'
import type { WithdrawIntentRecord } from './clWithdrawIntents'
import type { BlockSendDeps, WithdrawOfferReply } from './clBlockSend'
import { CL_WITHDRAW_ISOLATED_ERROR } from './clBlockSend'

/** True once the TLS handshake of a failed request completed (clTls.written, addendum 2208 ruling 1). */
function transportWritten(error: unknown): boolean {
	return (error as { clTls?: { written?: boolean } } | null)?.clTls?.written === true
}

/** The signer's POLICY_DENIED code (-32003). */
const SIGNER_POLICY_DENIED_CODE = -32003

/**
 * A STOP refusal of the signer, or the stopped-scope GET (addendum 2208 ruling 3): the send is deferred and not counted on either lane.
 * Only the structured reason `stop` counts here; an unstructured POLICY_DENIED is a refusal as before.
 */
function isStopRefusal(error: unknown): boolean {
	if (error instanceof ClScopeStoppedError) return true
	return error instanceof ClSignerReplyError && error.code === SIGNER_POLICY_DENIED_CODE && error.reason === 'stop'
}

/** The five-field terminal answer as the sender's offer reply (addendum 2208 D.2): one mapping for both lanes. */
function terminalReply(terminal: ClTerminalReply): WithdrawOfferReply {
	if (terminal.status === 'SETTLED') return { kind: 'settled' }
	if (terminal.status === 'FAILED') return { kind: 'failed', reason: terminal.reason }
	return { kind: 'pending', reason: terminal.reason }
}

/** The message of a thrown value, as the worker hands it over (a worker error is its text). */
function errorMessageOf(e: unknown): string {
	return e instanceof Error ? e.message : String(e)
}

/** Pure env config (no ../util, no ~/.master.json). Fail closed when missing or not http(s). Never echo the raw URL. */
export function requireClaimRpcUrlEnv(): string {
	const raw = process.env.CONET_VALIDATOR_DEPOSIT_RPC_URL?.trim() ?? ''
	if (!raw) throw new Error('CONET_VALIDATOR_DEPOSIT_RPC_URL is required (master.json is not read)')
	if (!/^https?:\/\//i.test(raw)) throw new Error('CONET_VALIDATOR_DEPOSIT_RPC_URL must be http(s); ws/wss refused')
	return raw
}

export const CLAIM_RPC_FALLBACK_ENV = 'CONET_VALIDATOR_DEPOSIT_RPC_FALLBACK_URLS'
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


export function classifyClaimRpcFailure(error: unknown): string {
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

export function claimRpcFallbacksConfigured(): boolean {
	return (process.env[CLAIM_RPC_FALLBACK_ENV]?.trim() ?? '') !== ''
}

export function resolveClaimRpcHttpTimeoutMs(): number {
	const n = Number(process.env.CONET_RPC_HTTP_TIMEOUT_MS || 60_000)
	return Number.isFinite(n) && n >= 5_000 ? Math.min(300_000, Math.floor(n)) : 60_000
}

let projectPubkeyHashesCache: Set<string> | null = null

/**
 * The judgement of one row, synchronous: the direct snapshot answer (clDirectResolution.ts) classified by the lane rules. Callers await
 * prefetchJudgements for their keys first. A key the snapshot does not hold, or holds as a fault, is retry: it is never paid. No chain read here.
 */
export function judgeRowNow(validatorIndex: number, blockNumber: number, amountWei: bigint, projectHashes: ReadonlySet<string> | null): ClPayLane {
	return judgeDirectRow(validatorIndex, blockNumber, amountWei, projectHashes)
}

/** Loads the pinned project list as keccak256 hashes. Throws on any SHA256, count or format failure. Used at startup, where it refuses the start. */
export function loadProjectPubkeyHashes(): Set<string> {
	const keys = loadProjectPubkeys(defaultProjectPubkeysFile(), GUARDIAN_PROJECT_PUBKEYS_SHA256, GUARDIAN_PROJECT_PUBKEYS_COUNT)
	return new Set(keys.map((pk) => ethers.keccak256(pk).toLowerCase()))
}

/**
 * The project list for judgement, or null when it is not loaded (CLS6). null makes every row of the round retry (judgeDirectRow),
 * nothing is paid, and the failure is alerted. A loaded set is cached; a failed load is tried again on the next call.
 */
export function projectPubkeyHashSet(): ReadonlySet<string> | null {
	if (projectPubkeyHashesCache) return projectPubkeyHashesCache
	try {
		projectPubkeyHashesCache = loadProjectPubkeyHashes()
	} catch (e) {
		logger(Colors.red(`[validatorClRewardPayout] ALERT project_list_unavailable: ${(e as Error).message}; gid 0 rows retry, nothing is paid`))
		return null
	}
	return projectPubkeyHashesCache
}

export function makeReadContract(addr: string, provider: ethers.JsonRpcProvider): ethers.Contract {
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

export async function requireClaimChain(provider: ethers.JsonRpcProvider): Promise<void> {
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

export type RpcBlock = {
	number?: string
	hash?: string
	timestamp?: string
	withdrawals?: BlockWithdrawal[]
}

export async function fetchBlockWithWithdrawals(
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

/** Awaited before the synchronous judgement of these keys. Never throws: a failed read is a retry for its row. */
export async function prefetchJudgements(readContract: ethers.Contract, keys: readonly DirectKey[]): Promise<void> {
	await prefetchDirectResolutions(keys, directChainDeps(readContract))
}

/** One judgement per row, from the direct snapshot. A read failure is retry, so no batch of the block is built. */
async function clLinesJudge(readContract: ethers.Contract, rows: readonly BlockRow[]): Promise<RowJudgement[]> {
	const projectHashes = projectPubkeyHashSet()
	await prefetchJudgements(readContract, rows.map((r) => ({ validatorIndex: r.validatorIndex, blockNumber: r.blockNumber })))
	return rows.map((r): RowJudgement => {
		const lane: ClPayLane = judgeRowNow(r.validatorIndex, r.blockNumber, r.amountWei, projectHashes)
		if (lane.lane === 'bound') return { kind: 'settlement', guardianId: lane.guardianId }
		if (lane.lane === 'pool' || lane.lane === 'project_wallet') return { kind: 'withdraw', lane: lane.lane }
		if (lane.lane === 'ignore') return { kind: 'ignore', reason: lane.reason }
		return { kind: 'retry', reason: lane.reason }
	})
}

/** The same guardianIdBeneficiary read as populateSettlementBeneficiaries. A failed read throws, so the block is retried. */
async function clLinesBeneficiaries(readContract: ethers.Contract, guardianIds: readonly bigint[]): Promise<string[]> {
	const out: string[] = []
	for (const id of guardianIds) {
		const raw: unknown = await readContract.guardianIdBeneficiary!(id)
		if (typeof raw !== 'string') throw new Error('CL_LINES_BENEFICIARY_NOT_ADDRESS')
		out.push(ethers.getAddress(raw))
	}
	return out
}

export function clLinesSleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		if (signal.aborted) {
			reject(new Error('aborted'))
			return
		}
		const onAbort = (): void => {
			clearTimeout(timer)
			reject(new Error('aborted'))
		}
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', onAbort)
			resolve()
		}, ms)
		signal.addEventListener('abort', onAbort, { once: true })
	})
}

export type LinePlanDeps = {
	vdr: string
	rpc: ethers.JsonRpcProvider
	pool: string
	project: string
	excluded: (eventKey: string) => boolean
}

export async function planLineBlock(deps: LinePlanDeps, blockNumber: number, block: RpcBlock, signal: AbortSignal): Promise<readonly BlockBatch[]> {
	const config = readVdrSignerConfig()
	if (!config) throw new Error('CL_LINES_SIGNER_NOT_CONFIGURED')
	const vdr = deps.vdr
	const readContract = makeReadContract(vdr, deps.rpc)
	const plan = await planBlockBatches(
		{ number: blockNumber, withdrawals: block.withdrawals ?? [] },
		{
			vdr,
			keyArray: config.keyArray,
			chainId: CL_WITHDRAW_CHAIN_ID,
			poolAddress: deps.pool,
			projectWalletAddress: deps.project,
			judge: (rows) => clLinesJudge(readContract, rows),
			beneficiaries: (ids) => clLinesBeneficiaries(readContract, ids),
			excluded: (eventKey) => deps.excluded(eventKey),
		},
		signal
	)
	return plan.batches
}


/** Setters for the claim RPC state, so the reporter (and its tests) never assign the module variables directly. */
export function setClaimRpcActiveEndpoints(value: ClaimRpcTrackedEndpoint[] | null): void {
	claimRpcActiveEndpoints = value
}

export function setClaimRpcSourceLabel(value: string): void {
	claimRpcSourceLabel = value
}

export function claimRpcSourceLabelNow(): string {
	return claimRpcSourceLabel
}

export function setProjectPubkeyHashesCache(value: Set<string> | null): void {
	projectPubkeyHashesCache = value
}

// ---------- send ports: the body of the line sender, with its main-thread capabilities passed in ----------

/** The signer key a send is about: a settlement payment key or a withdraw business key. */
export type LineTarget = { lane: 'settlement' | 'withdraw'; key: string }

/** What a send reports back to its host once the signer has answered. The host applies the book and memo changes. */
export type OfferDone =
	| { lane: 'settlement'; key: string; accepted: boolean }
	| { lane: 'withdraw'; key: string; outcome: string }

/**
 * The capabilities a send needs from its host. The main thread implements each one directly. The catch-up thread implements them by
 * messages: permit and fact are answered by the main thread before the send goes on, and leave is answered synchronously (see clCatchupWorker.ts).
 */
export type LineSendHost = {
	/** Non-null means nothing may be sent now. */
	paused: () => string | null
	/** True while the signer fault standby is in force. */
	standby: () => boolean
	/** Asked before a settlement offer, asynchronously. Throws when the main thread refuses. The answer is always 'send' (D010 3.5: no seal gate). */
	permitSettlement: (payment: ClJobPayment) => Promise<'send'>
	/** Asked before a withdraw offer. Returns the record to offer, registered by the main thread. Throws when refused. */
	permitWithdraw: (key: string, rows: readonly WithdrawBatchRow[]) => Promise<WithdrawIntentRecord>
	/** Asked at the moment the request is about to leave, synchronously. ctx carries the attempt (nonce, generation, digest, signing time) for a settlement. False means the POST must not happen. */
	leave: (target: LineTarget, ctx?: ClPostContext) => boolean
	/** Reports signer events to the main thread's standby driver and resolves once they are processed. */
	fact: (events: ReadonlyArray<SignerEvent | null | undefined>) => Promise<void>
	/** Reports one readiness read for a lane (the main thread reports its events and notes gas standby). */
	readiness: (lane: 'withdraw' | 'settlement', read: ClLaneReadinessRead) => Promise<void>
	/** Applies the outcome of one send to the main thread's books. */
	offerDone: (done: OfferDone) => Promise<void>
	rpc: () => ethers.JsonRpcProvider
	vdr: () => string
}

/** Thrown from the leave check when the main thread does not allow the POST. The sender reads it as "not sent". */
export function leaveRefused(): never {
	throw new SignerStandbyRefused()
}

/** The send ports of one line, with the same order of checks as the reporter's sender before the catch-up thread was added. */
export function createLineSendDeps(host: LineSendHost, log: BlockSendDeps['log']): BlockSendDeps {
	return {
		paused: () => host.paused(),
		sendSettlement: async (payment, signal): Promise<WithdrawOfferReply> => {
			const config = readVdrSignerConfig()
			if (!config) throw new Error('CL_LINES_SIGNER_NOT_CONFIGURED')
			const target: LineTarget = { lane: 'settlement', key: payment.idempotencyKey }
			await host.permitSettlement(payment)
			let terminal: ClTerminalReply
			try {
				terminal = await sendClJobPayment(config, payment, host.standby, (ctx) => {
					if (!host.leave(target, ctx)) leaveRefused()
				}, signal, async () => {
					// The first offer was refused with -32002 before acceptance: the next attempt is authorized again.
					await host.permitSettlement(payment)
				})
			} catch (error) {
				// A standby refusal is no signer answer: nothing is reported, and the sender takes it as not accepted.
				if (error instanceof SignerStandbyRefused) throw error
				await host.fact([offerReplyEvent(target, settlementReplyOf(error))])
				if (isStopRefusal(error)) return { kind: 'deferred' }
				// The request may have left this process (the handshake completed): unknown, the same rule as the withdraw lane.
				if (transportWritten(error)) return { kind: 'unknown', reason: 'transport: ' + errorMessageOf(error) }
				throw error
			}
			// D.2 and D.3: only SETTLED forgets the ledger and counts as accepted. FAILED and PENDING raise no standby failure event.
			if (terminal.status !== 'SETTLED') return terminalReply(terminal)
			await host.offerDone({ lane: 'settlement', key: target.key, accepted: true })
			await host.fact([offerReplyEvent(target, { category: 'accepted', code: null, reason: undefined })])
			return { kind: 'settled' }
		},
		withdrawReady: async () => {
			const read = await readClLaneReadiness(readVdrSignerConfig()?.socketPath)
			await host.readiness('withdraw', read)
			return laneMaySend(read, host.standby())
		},
		withdrawFunded: async (totalWei) => (await host.rpc().getBalance(host.vdr())) >= totalWei,
		offerWithdraw: async ({ key, rows }, signal): Promise<WithdrawOfferReply> => {
			const config = readVdrSignerConfig()
			if (!config) return { kind: 'refused', reason: 'signer not configured' }
			let record: WithdrawIntentRecord
			try {
				record = await host.permitWithdraw(key, rows)
			} catch (e) {
				// An isolated key is refused in the main thread before any POST: no request leaves, nothing is recorded.
				if (errorMessageOf(e) === CL_WITHDRAW_ISOLATED_ERROR) return { kind: 'isolated' }
				throw e
			}
			const target: LineTarget = { lane: 'withdraw', key }
			let isolated = false
			const observed: { terminal?: ClTerminalReply; stopped?: boolean; written?: string } = {}
			const outcome = await offerClWithdraw(
				config.guardedPayment,
				config.keyArray,
				host.vdr(),
				record,
				host.standby,
				() => {
					if (!host.leave(target)) leaveRefused()
				},
				(cls) => {
					if (isIsolatedRefusal(cls.code, cls.reason)) isolated = true
					if (cls.terminal) observed.terminal = cls.terminal
					if (cls.stopped || (cls.code === SIGNER_POLICY_DENIED_CODE && cls.reason === 'stop')) observed.stopped = true
					if (cls.written) observed.written = cls.message
					// D.3: FAILED and PENDING raise no standby failure event; SETTLED and error classes keep theirs.
					if (cls.terminal && cls.terminal.status !== 'SETTLED') return undefined
					return host.fact([offerReplyEvent(target, cls)])
				},
				signal
			)
			// The dispositions follow the engine (clWithdrawEngine.ts offerRecord and returnRecord), without its sidecar.
			if (isolated) {
				await host.offerDone({ lane: 'withdraw', key, outcome: 'isolated' })
				return { kind: 'isolated' }
			}
			await host.offerDone({ lane: 'withdraw', key, outcome: outcome.kind })
			// The five-field answer decides; only SETTLED forgets the record (offerDone 'accepted'). FAILED and PENDING keep it as unknown.
			if (observed.terminal) return terminalReply(observed.terminal)
			// A STOP refusal or a stopped scope: deferred, and not counted by the block loop (addendum 2208 ruling 3).
			if (observed.stopped) return { kind: 'deferred' }
			// The request may have left this process (the handshake completed): unknown, the same rule as the settlement lane.
			if (observed.written !== undefined) return { kind: 'unknown', reason: 'transport: ' + observed.written }
			switch (outcome.kind) {
				case 'accepted':
					return { kind: 'refused', reason: 'accepted without a five-field terminal answer' }
				case 'waiting':
					return { kind: 'refused', reason: 'error class: waiting' }
				case 'refused':
				case 'returned':
				case 'rejected':
				case 'gas':
					return { kind: 'refused', reason: outcome.message }
				case 'unknown':
					return { kind: 'refused', reason: outcome.reason }
			}
		},
		log,
	}
}
