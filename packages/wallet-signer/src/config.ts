import { normalizeClPaymentTls, type ClPaymentTls } from './clPaymentIngress'
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { getAddress, isAddress } from 'ethers'
import { CL_POOL_CHAIN_ID, normalizeClSignerPoolConfig, type ClSignerPoolConfig } from './clSignerPool'
import { CL_SCOPE } from './clScopeStop'
import type { ClaimStopObservation } from './claimStopObservation'
import { CL_CHAIN_ID, normalizeClAdmission, type ClAdmissionConfig } from './clAdmission'
import { normalizePmOneShot, type PmOneShotConfig } from './pmOneShotTopup'

export type ChainConfig = {
	rpcUrls: string[]
	/** Resend with the same nonce and a higher price after this long without a receipt. */
	resendAfterMs?: number
	maxResends?: number
	receiptPollMs?: number
}

export type GasKeeperChain = {
	minWei: string
	targetWei: string
	perAddressDailyWei: string
	/** UTC-day ceiling. Not a lifetime cap. */
	globalDailyWei: string
	pmWarnWei: string
	pmCriticalWei: string
	/**
	 * Business wallets this chain may top up. Missing or empty tops up nobody.
	 * Registry arrays are not an implicit list. Wide pool management is a later phase.
	 */
	wallets?: string[]
	/**
	 * Post-sign top-up only: ONE exact registry array name whose single-array, active, plain-account members (which must also be in `wallets`)
	 * the post-sign path may fund, in addition to the oracle-owner rule. Absent = the oracle-owner rule alone (current behaviour).
	 * The periodic keeper never funds these wallets. Wallets funded through this array have NO configured amount limit by design:
	 * `budgetWei`/`perAddressDailyWei`/`globalDailyWei`/`maxFeePerGasWei` are shared with the other keeper wallets and neither stop nor are consumed by them.
	 * They stay bounded by the fixed 0.1 CNET target, the 0.03 Gwei global fee ceiling, the PM balance and one open top-up row.
	 */
	postSignArray?: string
	/** Persistent total in wei. A new UTC day does not refill it. Missing refuses every top-up. */
	budgetWei?: string
	/**
	 * Optional oracle-only ceiling, in wei per gas. Absent means this authorization
	 * has no fee cap: fees() does not reject a high market price. A live fee above
	 * the ceiling blocks the top-up and leaves the shortfall visible.
	 */
	maxFeePerGasWei?: string
}

/** One fixed Lab initial-Gas operation. Disabled and dry-run by default; no caller target is accepted. */
export type PmLabInitialGasConfig = {
	enabled: boolean
	dryRun: boolean
	maxSpendWei: string
	dailyCapWei: string
	maxFeePerGasWei: string
	maxPriorityFeePerGasWei: string
}

export type TlsListen = { host: string; port: number; cert: string; key: string; ca: string }
/** gid: numeric group applied to the socket after listen. The process must already be a member of it. */
export type UnixListen = { path: string; client: string; mode?: number; gid?: number }
/**
 * Listener behind a local nginx that terminates TLS and checks the client certificate. Only here
 * are the X-WS-* identity headers trusted. Unix socket preferred; TCP only on loopback.
 */
export type ProxiedListen = {
	/** Unix socket path (preferred). */
	path?: string
	mode?: number
	/** Loopback TCP fallback: 127.0.0.1 or ::1 only. */
	host?: string
	port?: number
	/** sha256 (hex) of the X-WS-Proxy-Auth value nginx adds. Required for TCP, optional for a socket. */
	secretSha256?: string
}

import type { AllocationConfig } from './walletAllocation'

export type Config = {
	/** vault.json, registry.json, gas keeper and client state. Put it on the encrypted volume. */
	dataDir: string
	/** txjournal.jsonl (and audit.jsonl when auditDir is unset). Defaults to dataDir. */
	logDir: string
	/**
	 * Directory for audit.jsonl only, checked by assertAuditDir and never created. Absent = audit stays in logDir.
	 * txjournal.jsonl and typed-data-replay.jsonl always stay in logDir.
	 */
	auditDir?: string
	/** Mount source that auditDir must sit on, such as /dev/sdx9. Fail closed: an unknown source refuses to start. Needs auditDir. */
	requireAuditMountSource?: string
	/**
	 * Mount point of the encrypted volume. If set, the daemon and `wsctl init` refuse to run unless
	 * it is mounted and dataDir / logDir live under it, so nothing lands on the root disk.
	 * A directory that merely exists on the parent filesystem does not pass.
	 */
	requireMountPoint?: string
	/** Expected mount source, such as /dev/mapper/secure-x. A different device does not pass. */
	requireMountSource?: string
	/**
	 * Only directory for txjournal.jsonl, typed-data-replay.jsonl and cl-admission.sqlite (+ -wal, -shm), and for
	 * the journal compaction and archive temporaries. Required with requireMountPoint; must sit off the encrypted
	 * volume (see assertStoreDir). Absent without requireMountPoint = logDir (dataDir when logDir is absent).
	 */
	storeDir?: string
	/** Expected mount source of storeDir, such as /dev/md4. Required with requireMountPoint. Fail closed. */
	requireStoreMountSource?: string
	adminSocket: string
	/** Mode of admin.sock. 0o660 (default, wsadmin group) or 0o600 (owner only, for a dedicated service). */
	adminSocketMode?: number
	/** Unix group allowed to use admin.sock (chgrp is done by systemd / tmpfiles). */
	policyFile: string
	deniedAddressesFile: string
	rpc: { tls?: TlsListen; unix?: UnixListen[]; proxied?: ProxiedListen; clPaymentTls?: ClPaymentTls }
	chains: Record<string, ChainConfig>
	gasKeeper: { enabled: boolean; postSignEnabled?: boolean; intervalMs: number; chains: Record<string, GasKeeperChain>; refusedOwners: string[] }
	/** PM-issued addAdmin for reviewed dedicated wallets. Off by default. */
	pmGrantAdmin?: { enabled: boolean; targets: string[]; denyAddresses?: string[]; maxGasPriceWei?: string }
	/** Optional dedicated signer pool. Only this route can automatically enrol payment wallets. */
	clSignerPool?: ClSignerPoolConfig
	/** Separately protected rollback anchor for the only shared wallet allocation writer. */
	registryAllocation?: AllocationConfig
	clAdmission?: ClAdmissionConfig
	claimStopObservation?: ClaimStopObservation
	pmLabInitialGas: PmLabInitialGasConfig
	/** Legacy VDR 0.1 CNET one-shot. Omitted means disabled; its admin commands remain available. */
	pmOneShot?: PmOneShotConfig
	/** Enables only the locally approved fixed RewardLib operation under an acquired CL stop. */
	pmRewardLibCreate?: boolean
	/** Enables only the fixed, locally approved linked VDR implementation CREATE. */
	pmVdrImplementationCreate?: boolean
	/** Enables only the fixed, locally approved VDR proxy upgrade. */
	pmVdrProxyUpgrade?: boolean
	/** Enables the fixed, persistent CL stop control. New control stores start stopped. */
	clScopeStop?: boolean
	/** Enables the cl-withdraw-v1 batch intake. Off by default; needs clScopeStop and clSignerPool. */
	clWithdrawBatch?: boolean
	/** Enables the CL attempt seal (signer_sealClAttempt over the trusted Unix channel). Off by default; needs clScopeStop, clSignerPool and clAdmission. */
	clAttemptSeal?: boolean
	alerts: { webhookUrl?: string; host?: string }
	/** Fresh vaults use this scrypt N. 2^18 in production. */
	scryptN: number
	/** Wait this long for an idle key before NO_IDLE_KEY. */
	keyWaitMs: number
}

/** Top-level keys this loader consumes. Any other key is refused at load time. */
const KNOWN_CONFIG_KEYS: ReadonlySet<string> = new Set([
	'dataDir', 'logDir', 'requireMountPoint', 'requireMountSource', 'storeDir', 'requireStoreMountSource', 'adminSocket', 'adminSocketMode', 'policyFile',
	'deniedAddressesFile', 'compromisedFile', 'rpc', 'chains', 'gasKeeper', 'pmGrantAdmin', 'clSignerPool', 'registryAllocation', 'clAdmission', 'claimStopObservation', 'pmLabInitialGas', 'pmOneShot', 'pmRewardLibCreate', 'pmVdrImplementationCreate', 'pmVdrProxyUpgrade', 'clScopeStop', 'clWithdrawBatch', 'clAttemptSeal', 'alerts', 'scryptN', 'keyWaitMs', 'auditDir', 'requireAuditMountSource',
])

export function loadConfig(path: string): Config {
	const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<Config>
	// Unknown top-level keys are refused by name, so a stale key never silently changes behaviour (fail closed).
	for (const key of Object.keys(raw)) {
		if (!KNOWN_CONFIG_KEYS.has(key)) throw new Error(`config: unknown top-level key "${key}"; refusing to start (fail closed)`)
	}
	if (raw.pmVdrProxyUpgrade !== undefined && typeof raw.pmVdrProxyUpgrade !== 'boolean') throw new Error('config: pmVdrProxyUpgrade must be boolean')
	if (raw.pmVdrImplementationCreate !== undefined && typeof raw.pmVdrImplementationCreate !== 'boolean') throw new Error('config: pmVdrImplementationCreate must be boolean')
	if (raw.pmRewardLibCreate !== undefined && typeof raw.pmRewardLibCreate !== 'boolean') throw new Error('config: pmRewardLibCreate must be boolean')
	if (raw.clScopeStop !== undefined && typeof raw.clScopeStop !== 'boolean') throw new Error('config: clScopeStop must be boolean')
	if (raw.clWithdrawBatch !== undefined && typeof raw.clWithdrawBatch !== 'boolean') throw new Error('config: clWithdrawBatch must be boolean')
	if (raw.clAttemptSeal !== undefined && typeof raw.clAttemptSeal !== 'boolean') throw new Error('config: clAttemptSeal must be boolean')
	if (raw.auditDir !== undefined && typeof raw.auditDir !== 'string') throw new Error('config: auditDir must be a string')
	if (raw.requireAuditMountSource !== undefined && (typeof raw.requireAuditMountSource !== 'string' || raw.auditDir === undefined)) {
		throw new Error('config: requireAuditMountSource must be a string and needs auditDir (fail closed)')
	}
	if (raw.storeDir !== undefined && (typeof raw.storeDir !== 'string' || raw.storeDir === '')) throw new Error('config: storeDir must be a non-empty string')
	if (raw.requireStoreMountSource !== undefined && (typeof raw.requireStoreMountSource !== 'string' || raw.storeDir === undefined)) {
		throw new Error('[E_STORE_DIR_REQUIRED] config: requireStoreMountSource must be a string and needs storeDir (fail closed)')
	}
	if (raw.requireMountPoint) {
		// Fail closed: with the encrypted volume configured, the journal, replay and CL store must never fall back to it.
		if (raw.storeDir === undefined) throw new Error('[E_STORE_DIR_REQUIRED] config: storeDir is required with requireMountPoint')
		if (raw.requireStoreMountSource === undefined) throw new Error('[E_STORE_SOURCE_REQUIRED] config: requireStoreMountSource is required with requireMountPoint (fail closed)')
		if (raw.auditDir === undefined) throw new Error('[E_AUDIT_DIR_REQUIRED] config: auditDir is required with requireMountPoint, so audit.jsonl never lands on the encrypted volume')
	}
	if (!raw.dataDir) throw new Error('config: dataDir required')
	if (!raw.adminSocket) throw new Error('config: adminSocket required')
	if (!raw.policyFile) throw new Error('config: policyFile required')
	if (!raw.chains || Object.keys(raw.chains).length === 0) throw new Error('config: chains required')
	if (raw.rpc?.proxied) checkProxied(raw.rpc.proxied)
	const clAdmission = normalizeClAdmission(raw.clAdmission)
	if (clAdmission && !raw.chains[String(CL_CHAIN_ID)]) throw new Error('config: CL admission CoNET RPC is not configured')
	const clSignerPool = normalizeClSignerPoolConfig(raw.clSignerPool)
	const claimStopObservation = normalizeClaimStopObservation(raw.claimStopObservation, raw.chains)
	if (clAdmission || clSignerPool || claimStopObservation) {
		if (raw.clScopeStop !== true || !clAdmission || !clSignerPool || !claimStopObservation ||
			clSignerPool.client !== CL_SCOPE.client || clSignerPool.keyArray !== CL_SCOPE.array ||
			clSignerPool.contract.toLowerCase() !== '0xc71e246dd78b37c2fabc905d340932f28f503433' ||
			claimStopObservation.client !== CL_SCOPE.client || claimStopObservation.array !== CL_SCOPE.array ||
			claimStopObservation.chainId !== CL_SCOPE.chainId) {
			throw new Error('config: CL guarded admission requires the complete VDR durable scope and reporter binding')
		}
	}
	if (clSignerPool && !raw.chains[String(CL_POOL_CHAIN_ID)]) throw new Error('config: CL signer pool chain is not configured')
	if (raw.clWithdrawBatch === true && (raw.clScopeStop !== true || !clSignerPool)) throw new Error('config: clWithdrawBatch requires clScopeStop and clSignerPool')
	if (raw.clAttemptSeal === true && (raw.clScopeStop !== true || !clSignerPool || !clAdmission)) throw new Error('config: clAttemptSeal requires clScopeStop, clSignerPool and clAdmission')
	const legacyDenied = (raw as { compromisedFile?: unknown }).compromisedFile
	const modernDenied = raw.deniedAddressesFile
	if (typeof legacyDenied === 'string' && typeof modernDenied === 'string' && legacyDenied !== modernDenied) {
		throw new Error('config: compromisedFile and deniedAddressesFile disagree; refusing to start')
	}
	const deniedAddressesFile = (typeof modernDenied === 'string' ? modernDenied : undefined)
		?? (typeof legacyDenied === 'string' ? legacyDenied : undefined)
		?? join(raw.dataDir, 'denied-addresses.json')
	const storeDir = typeof raw.storeDir === 'string' ? raw.storeDir : (raw.logDir ?? raw.dataDir)
	return {
		dataDir: raw.dataDir,
		logDir: raw.logDir ?? raw.dataDir,
		storeDir,
		requireStoreMountSource: typeof raw.requireStoreMountSource === 'string' ? raw.requireStoreMountSource : undefined,
		auditDir: typeof raw.auditDir === 'string' ? raw.auditDir : undefined,
		requireAuditMountSource: typeof raw.requireAuditMountSource === 'string' ? raw.requireAuditMountSource : undefined,
		requireMountPoint: raw.requireMountPoint || undefined,
		requireMountSource: raw.requireMountSource || undefined,
		adminSocket: raw.adminSocket,
		adminSocketMode: normalizeAdminMode(raw.adminSocketMode),
		policyFile: raw.policyFile,
		deniedAddressesFile,
		rpc: { ...raw.rpc, clPaymentTls: normalizeClPaymentTls(raw.rpc?.clPaymentTls) },
		chains: raw.chains,
		gasKeeper: normalizeGasKeeper(raw.gasKeeper),
		pmGrantAdmin: normalizePmGrant(raw.pmGrantAdmin),
		clSignerPool,
		registryAllocation: normalizeRegistryAllocation(raw.registryAllocation),
		// The CL store lives in storeDir; the admission module receives it as dbDir and never builds a path of its own.
		clAdmission: clAdmission && { ...clAdmission, dbDir: storeDir },
		claimStopObservation,
		pmLabInitialGas: normalizePmLabInitialGas(raw.pmLabInitialGas),
		clScopeStop: raw.clScopeStop === true,
		clWithdrawBatch: raw.clWithdrawBatch === true,
		clAttemptSeal: raw.clAttemptSeal === true,
		pmOneShot: normalizePmOneShot((raw as { pmOneShot?: unknown }).pmOneShot),
		pmRewardLibCreate: raw.pmRewardLibCreate === true,
		pmVdrImplementationCreate: raw.pmVdrImplementationCreate === true,
		pmVdrProxyUpgrade: raw.pmVdrProxyUpgrade === true,
		alerts: raw.alerts ?? {},
		scryptN: raw.scryptN ?? 2 ** 18,
		keyWaitMs: raw.keyWaitMs ?? 30_000,
	}
}

function normalizeRegistryAllocation(raw: unknown): AllocationConfig | undefined {
	if (raw === undefined) return undefined
	const value = raw as Partial<AllocationConfig> | null
	if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).join() !== 'anchorFile' ||
		typeof value.anchorFile !== 'string' || !isAbsolute(value.anchorFile) || resolve(value.anchorFile) !== value.anchorFile) {
		throw new Error('config: registryAllocation requires an exact absolute anchorFile')
	}
	return Object.freeze({ anchorFile:value.anchorFile })
}

function normalizeClaimStopObservation(raw: unknown, chains: Config['chains']): ClaimStopObservation | undefined {
	if (raw === undefined) return undefined
	if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('config: invalid Claim STOP observation')
	const { client, array, chainId, projectionFile, writerLeaseFile, challengeSocket, expectedUid, expectedGid, ...unknown } = raw as Partial<ClaimStopObservation>
	if (Object.keys(unknown).length !== 0 || typeof client !== 'string' || !client || client.trim() !== client ||
		typeof array !== 'string' || !array || array.trim() !== array || typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0 ||
		!Object.hasOwn(chains, String(chainId)) || typeof projectionFile !== 'string' || !isAbsolute(projectionFile) ||
		typeof writerLeaseFile !== 'string' || !isAbsolute(writerLeaseFile) || typeof challengeSocket !== 'string' || !isAbsolute(challengeSocket) ||
		typeof expectedUid !== 'number' || !Number.isSafeInteger(expectedUid) || expectedUid < 0 ||
		typeof expectedGid !== 'number' || !Number.isSafeInteger(expectedGid) || expectedGid < 0) {
		throw new Error('config: invalid Claim STOP observation')
	}
	return Object.freeze({ client, array, chainId, projectionFile: resolve(projectionFile), writerLeaseFile: resolve(writerLeaseFile),
		challengeSocket: resolve(challengeSocket), expectedUid, expectedGid })
}

function normalizePmLabInitialGas(raw: unknown): PmLabInitialGasConfig {
	if (raw === undefined) return { enabled: false, dryRun: true, maxSpendWei: '0', dailyCapWei: '0', maxFeePerGasWei: '0', maxPriorityFeePerGasWei: '0' }
	const r = raw as Partial<PmLabInitialGasConfig>
	if (typeof r.enabled !== 'boolean' || typeof r.dryRun !== 'boolean') throw new Error('config: pmLabInitialGas.enabled and dryRun must be booleans')
	if ('readRpcUrls' in (raw as Record<string, unknown>)) throw new Error('config: pmLabInitialGas.readRpcUrls is obsolete; reads use the configured chain RPC')
	for (const field of ['maxSpendWei', 'dailyCapWei', 'maxFeePerGasWei', 'maxPriorityFeePerGasWei'] as const) {
		if (typeof r[field] !== 'string' || !/^\d+$/.test(r[field])) throw new Error(`config: pmLabInitialGas.${field} must be a wei integer string`)
	}
	const maxSpendWei = r.maxSpendWei!
	const dailyCapWei = r.dailyCapWei!
	const maxFeePerGasWei = r.maxFeePerGasWei!
	const maxPriorityFeePerGasWei = r.maxPriorityFeePerGasWei!
	const maxSpend = BigInt(maxSpendWei)
	const dailyCap = BigInt(dailyCapWei)
	const feeCap = BigInt(maxFeePerGasWei)
	const priorityFee = BigInt(maxPriorityFeePerGasWei)
	if (maxSpend > 100_000_000_000_000_000n) throw new Error('config: pmLabInitialGas.maxSpendWei exceeds fixed 0.1 CNET target')
	// Must equal PM_LAB_INITIAL_GAS_MAX_TOTAL_WEI (pmLabInitialGas.ts) = 1e17 + 21000 * 30,000,000 = 100_000_630_000_000_000.
	if (dailyCap > 100_000_630_000_000_000n) throw new Error('config: pmLabInitialGas.dailyCapWei exceeds fixed target plus hard worst-case fee')
	if (feeCap > 30_000_000n) throw new Error('config: pmLabInitialGas.maxFeePerGasWei exceeds hard 0.03 Gwei ceiling')
	if (priorityFee > feeCap) throw new Error('config: pmLabInitialGas.maxPriorityFeePerGasWei exceeds maxFeePerGasWei')
	if (r.enabled && !r.dryRun && (maxSpend === 0n || dailyCap === 0n || feeCap === 0n)) throw new Error('config: live pmLabInitialGas requires non-zero spend, daily, and fee caps')
	return { enabled: r.enabled, dryRun: r.dryRun, maxSpendWei, dailyCapWei, maxFeePerGasWei, maxPriorityFeePerGasWei }
}

function normalizeAdminMode(raw: unknown): number {
	if (raw === undefined) return 0o660
	if (raw !== 0o600 && raw !== 0o660) throw new Error('config: adminSocketMode must be 384 (0600) or 432 (0660)')
	return raw
}

function normalizePmGrant(raw: unknown): { enabled: boolean; targets: string[]; denyAddresses: string[]; maxGasPriceWei?: string } {
	if (raw === undefined) return { enabled: false, targets: [], denyAddresses: [] }
	const r = raw as { enabled?: unknown; targets?: unknown; denyAddresses?: unknown; maxGasPriceWei?: unknown }
	if (r.maxGasPriceWei !== undefined && (typeof r.maxGasPriceWei !== 'string' || !/^\d+$/.test(r.maxGasPriceWei))) throw new Error('config: pmGrantAdmin.maxGasPriceWei must be a wei integer string')
	if (typeof r.enabled !== 'boolean') throw new Error('config: pmGrantAdmin.enabled must be a boolean')
	const targets = Array.isArray(r.targets) ? r.targets : []
	const out: string[] = []
	for (const [i, t] of targets.entries()) {
		if (typeof t !== 'string' || !isAddress(t)) throw new Error(`config: pmGrantAdmin.targets[${i}] is not an address`)
		out.push(getAddress(t))
	}
	const denyRaw = Array.isArray(r.denyAddresses) ? r.denyAddresses : []
	const deny: string[] = []
	for (const [i, d] of denyRaw.entries()) {
		if (typeof d !== 'string' || !isAddress(d)) throw new Error(`config: pmGrantAdmin.denyAddresses[${i}] is not an address`)
		deny.push(getAddress(d))
	}
	if (r.enabled === true && deny.length === 0) throw new Error('config: pmGrantAdmin.denyAddresses is required when enabled (fail closed)')
	return { enabled: r.enabled, targets: out, denyAddresses: deny, ...(typeof r.maxGasPriceWei === 'string' ? { maxGasPriceWei: r.maxGasPriceWei } : {}) }
}

function normalizeGasKeeper(raw: Config['gasKeeper'] | undefined): Config['gasKeeper'] {
	const gk = raw ?? { enabled: false, intervalMs: 60_000, chains: {} }
	if ((gk as { postSignEnabled?: unknown }).postSignEnabled !== undefined && typeof (gk as { postSignEnabled?: unknown }).postSignEnabled !== 'boolean') {
		throw new Error('config: gasKeeper.postSignEnabled must be a boolean')
	}
	const chains: Record<string, GasKeeperChain> = {}
	for (const [id, chain] of Object.entries(gk.chains ?? {})) chains[id] = normalizeGasKeeperChain(id, chain)
	const refusedRaw = (gk as { refusedOwners?: unknown }).refusedOwners
	const refusedOwners: string[] = []
	if (refusedRaw !== undefined) {
		if (!Array.isArray(refusedRaw)) throw new Error('config: gasKeeper.refusedOwners must be an array of addresses')
		for (const [i, a] of refusedRaw.entries()) {
			if (typeof a !== 'string' || !isAddress(a)) throw new Error(`config: gasKeeper.refusedOwners[${i}] is not an address`)
			refusedOwners.push(getAddress(a))
		}
	}
	const enabled = gk.enabled === true
	if (enabled && refusedOwners.length === 0) throw new Error('config: gasKeeper.refusedOwners is required when gasKeeper is enabled (fail closed)')
	return {
		enabled,
		postSignEnabled: (gk as { postSignEnabled?: unknown }).postSignEnabled === true,
		intervalMs: gk.intervalMs ?? 60_000,
		chains,
		refusedOwners,
	}
}

function normalizeGasKeeperChain(id: string, chain: GasKeeperChain): GasKeeperChain {
	for (const field of ['minWei', 'targetWei', 'perAddressDailyWei', 'globalDailyWei', 'pmWarnWei', 'pmCriticalWei'] as const) {
		if (typeof chain[field] !== 'string' || !/^\d+$/.test(chain[field])) {
			throw new Error(`config: gasKeeper.chains.${id}.${field} must be a wei integer`)
		}
	}
	if (BigInt(chain.targetWei) <= BigInt(chain.minWei)) throw new Error(`config: gasKeeper.chains.${id}.targetWei must be above minWei`)
	const wallets: string[] = []
	const seen = new Set<string>()
	for (const [index, raw] of (chain.wallets ?? []).entries()) {
		if (typeof raw !== 'string' || !isAddress(raw)) throw new Error(`config: gasKeeper.chains.${id}.wallets[${index}] is not an address`)
		const addr = getAddress(raw)
		const key = addr.toLowerCase()
		if (seen.has(key)) throw new Error(`config: gasKeeper.chains.${id}.wallets repeats ${addr}`)
		seen.add(key)
		wallets.push(addr)
	}
	if (chain.postSignArray !== undefined && (typeof chain.postSignArray !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(chain.postSignArray))) {
		throw new Error(`config: gasKeeper.chains.${id}.postSignArray must be one registry array name (1-64 of A-Za-z0-9_.-)`)
	}
	if (chain.budgetWei !== undefined && !/^\d+$/.test(chain.budgetWei)) {
		throw new Error(`config: gasKeeper.chains.${id}.budgetWei must be a wei integer`)
	}
	if (chain.maxFeePerGasWei !== undefined && !/^\d+$/.test(chain.maxFeePerGasWei)) {
		throw new Error(`config: gasKeeper.chains.${id}.maxFeePerGasWei must be a wei integer`)
	}
	return { ...chain, wallets }
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost'])

function checkProxied(p: ProxiedListen): void {
	if (!!p.path === (p.port !== undefined)) throw new Error('config: rpc.proxied needs exactly one of path or port')
	if (p.port !== undefined) {
		if (!LOOPBACK.has(p.host ?? '')) throw new Error('config: rpc.proxied.host must be 127.0.0.1 or ::1')
		if (!p.secretSha256) throw new Error('config: rpc.proxied over TCP needs secretSha256')
	}
	if (p.secretSha256 && !/^(0x)?[0-9a-fA-F]{64}$/.test(p.secretSha256)) throw new Error('config: rpc.proxied.secretSha256 must be 32 bytes hex')
}

/**
 * Throws unless `requireMountPoint` is a mounted filesystem (different device from its parent)
 * and dataDir / logDir are inside it. Checked before anything is created or written.
 */
export function assertDataMount(c: Config): void {
	const mp = c.requireMountPoint
	if (!mp) return
	if (!isAbsolute(mp)) throw new Error('config: requireMountPoint must be absolute')
	const root = resolve(mp)
	// logDir is checked only while it is the audit fallback. With auditDir set, the signer writes nothing there.
	const checked: [string, string][] = c.auditDir === undefined ? [['dataDir', c.dataDir], ['logDir', c.logDir]] : [['dataDir', c.dataDir]]
	for (const [name, dir] of checked) {
		const d = resolve(dir)
		if (d !== root && !d.startsWith(`${root}/`)) throw new Error(`config: ${name} ${d} is not under requireMountPoint ${root}`)
	}
	if (!existsSync(root)) throw new Error(`encrypted volume not mounted: ${root} does not exist`)
	if (root !== '/' && statSync(root).dev === statSync(dirname(root)).dev) {
		throw new Error(`encrypted volume not mounted: ${root} is on the same filesystem as ${dirname(root)}`)
	}
	if (c.requireMountSource) {
		const actual = mountSourceOf(root)
		if (actual !== c.requireMountSource) {
			throw new Error(`encrypted volume source mismatch: ${root} is ${actual ?? 'unmounted'}, expected ${c.requireMountSource}`)
		}
	}
}

/** Longest matching mount's source device. A plain directory has no source of its own. */
export function mountSourceOf(target: string): string | undefined {
	const root = resolve(target)
	if (existsSync('/proc/self/mountinfo')) return mountSourceFromMountinfo(readFileSync('/proc/self/mountinfo', 'utf8'), root)
	return posixMountSource(root)
}

/**
 * Source of the longest mount point covering `target`, parsed from mountinfo text (proc(5) layout).
 * Undefined when no line covers the target, which is both "not mounted" and unparseable text; callers treat it as unknown.
 * `rootCovers` only matters for the root mount '/': the strict default (used by assertDataMount through mountSourceOf)
 * matches '/' for '/' alone. The audit-directory check passes true, because the audit directory may sit on the root
 * filesystem (separate non-encrypted volume), where the root mount is the only mount that covers it.
 */
export function mountSourceFromMountinfo(text: string, target: string, rootCovers = false): string | undefined {
	const want = resolve(target)
	let best: { len: number; source: string } | undefined
	for (const line of text.split('\n')) {
		const parts = line.split(' ')
		const sep = parts.indexOf('-')
		if (sep < 5 || !parts[sep + 2]) continue
		const mnt = unescapeMount(parts[4] ?? '')
		if (!mountCovers(mnt, want, rootCovers)) continue
		if (!best || mnt.length >= best.len) best = { len: mnt.length, source: unescapeMount(parts[sep + 2]) }
	}
	return best?.source
}

function mountCovers(mnt: string, target: string, rootCovers: boolean): boolean {
	return target === mnt || (mnt === '/' ? rootCovers : target.startsWith(`${mnt}/`))
}

function posixMountSource(target: string): string | undefined {
	const text = execFileSync('mount', { encoding: 'utf8' })
	let best: { len: number; source: string } | undefined
	for (const line of text.split('\n')) {
		const match = /^(.*) on (.*) \([^)]*\)$/.exec(line)
		if (!match) continue
		const source = match[1] ?? ''
		const mnt = match[2] ?? ''
		if (!mountCovers(mnt, target, false)) continue
		if (!best || mnt.length >= best.len) best = { len: mnt.length, source }
	}
	return best?.source
}

function unescapeMount(value: string): string {
	return value.replace(/\\040/g, ' ').replace(/\\011/g, '\t').replace(/\\012/g, '\n').replace(/\\134/g, '\\')
}

/** Filesystem calls assertAuditDir makes. Unit tests supply their own versions; the default is the real filesystem. */
export type AuditDirFs = {
	lstat(path: string): { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean; uid: number; mode: number }
	stat(path: string): { dev: number; uid: number }
	realpath(path: string): string
	readMountinfo(): string
}

const REAL_AUDIT_DIR_FS: AuditDirFs = {
	lstat: (path) => lstatSync(path),
	stat: (path) => statSync(path),
	realpath: (path) => realpathSync(path),
	readMountinfo: () => readFileSync('/proc/self/mountinfo', 'utf8'),
}

/** Audit must never live under home (encrypted data volume), root's home, or the cleared and in-memory temp areas. */
const AUDIT_DIR_FORBIDDEN_ROOTS = ['/home', '/root', '/tmp', '/var/tmp', '/run', '/dev/shm'] as const

function pathUnder(path: string, root: string): boolean {
	return path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`)
}

/**
 * Throws unless `auditDir` is a safe place for audit.jsonl. Does nothing when auditDir is unset.
 * The directory is never created here: a missing directory refuses to start.
 * Fail closed throughout: an unknown mount source refuses; so does any filesystem call that cannot answer.
 */
export function assertAuditDir(c: Config, fs: AuditDirFs = REAL_AUDIT_DIR_FS): void {
	const dir = c.auditDir
	if (dir === undefined) return
	const refuse = (why: string): Error => new Error(`config: auditDir ${dir} ${why}`)
	if (!isAbsolute(dir) || resolve(dir) !== dir) throw refuse('must be an absolute path with no trailing slash and no .. segment')
	let dirStat: ReturnType<AuditDirFs['lstat']>
	try {
		dirStat = fs.lstat(dir)
	} catch {
		throw refuse('must already exist (the daemon never creates it)')
	}
	if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw refuse('must be a real directory, not a file or a symbolic link')
	if (fs.realpath(dir) !== dir) throw refuse('has a symbolic link in its path')
	for (const root of AUDIT_DIR_FORBIDDEN_ROOTS) {
		if (pathUnder(dir, root)) throw refuse(`must not be under ${root}`)
	}
	if (c.requireMountPoint && pathUnder(dir, resolve(c.requireMountPoint))) throw refuse('must not be under requireMountPoint (the encrypted volume)')
	for (const [name, other] of [['dataDir', c.dataDir], ['logDir', c.logDir]] as const) {
		const o = resolve(other)
		if (pathUnder(dir, o) || pathUnder(o, dir)) throw refuse(`must not overlap ${name}`)
	}
	let dataStat: ReturnType<AuditDirFs['stat']>
	let auditDirStat: ReturnType<AuditDirFs['stat']>
	try {
		dataStat = fs.stat(c.dataDir)
		auditDirStat = fs.stat(dir)
	} catch {
		throw refuse('cannot be compared with dataDir (dataDir must exist)')
	}
	if (auditDirStat.dev === dataStat.dev) throw refuse('is on the same device as dataDir, so it is not off the encrypted volume')
	if (c.requireAuditMountSource !== undefined) {
		let source: string | undefined
		try {
			source = mountSourceFromMountinfo(fs.readMountinfo(), dir, true)
		} catch (e) {
			throw refuse(`mount source cannot be read (${(e as Error).message}); refusing (fail closed)`)
		}
		if (source === undefined) throw refuse('has no mount source in mountinfo; refusing (fail closed)')
		if (source !== c.requireAuditMountSource) throw refuse(`is on ${source}, expected ${c.requireAuditMountSource}`)
		if (c.requireMountSource !== undefined && source === c.requireMountSource) throw refuse('is on the encrypted volume source')
	}
	if (dirStat.uid !== dataStat.uid) throw refuse('owner differs from the dataDir owner')
	if ((dirStat.mode & 0o027) !== 0) throw refuse('mode must have no group write and no access for others (for example 0700 or 0750)')
	const file = join(dir, 'audit.jsonl')
	let fileStat: ReturnType<AuditDirFs['lstat']> | undefined
	try {
		fileStat = fs.lstat(file)
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw refuse(`audit.jsonl cannot be checked (${(e as Error).message})`)
	}
	if (fileStat && (!fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.uid !== dataStat.uid)) {
		throw refuse('holds an audit.jsonl that is not a regular file of the dataDir owner')
	}
}

/** The one directory for the journal, typed-data replay and CL store (see assertStoreDir and assertStoreMigration). */
export const storeDirOf = (c: Config): string => c.storeDir ?? c.logDir

/** Files that move from the legacy locations into storeDir. The CL store's -wal and -shm are sidecars of it. */
export const STORE_FILES = ['txjournal.jsonl', 'typed-data-replay.jsonl', 'cl-admission.sqlite'] as const
/**
 * Files the signer may find absent, both before and after the migration. typed-data-replay.jsonl does not exist on
 * the .77 host (measured 2026-12-22 05:29Z); the runtime creates it on its first write. Absent is never an error for these,
 * no empty file is ever created for them, and an unlisted copy that the runtime wrote later is accepted.
 * Legacy-only and both-present still refuse for every store file, these included.
 */
export const OPTIONAL_STORE_FILES: readonly string[] = ['typed-data-replay.jsonl']
const STORE_SIDECARS = ['cl-admission.sqlite-wal', 'cl-admission.sqlite-shm'] as const
/** Append-only files are proven by a prefix hash. The CL database is proven by presence and by its own identity check. */
const APPEND_ONLY: readonly string[] = ['txjournal.jsonl', 'typed-data-replay.jsonl']
/** Temporary names left by an interrupted migration. They are never store files: their presence refuses start. */
export const MIGRATION_PARTIAL_SUFFIX = '.migrating'
/** Migration proof on the encrypted volume next to the key material, so it does not depend on the store directory. */
export const MIGRATION_PROOF = 'MIGRATION-PROOF.json'

export type MigrationProofFile = { name: string; kind: 'append' | 'database'; bytes: number; sha256: string }
export type MigrationProof = { version: 1; mode: 'migrated' | 'fresh'; files: MigrationProofFile[] }

/** Legacy location of a store file: the CL database sat in dataDir, the other two in logDir. */
export const legacyPathOf = (c: Config, name: string): string => (name === 'cl-admission.sqlite' ? join(c.dataDir, name) : join(c.logDir, name))

/** Filesystem calls the storage checks make. Unit tests supply doubles; the default is the real filesystem. */
export type StoreFs = AuditDirFs & {
	exists(path: string): boolean
	readText(path: string): string
	sizeOf(path: string): number
	hashPrefix(path: string, bytes: number): string
	listDir(path: string): string[]
}

function hashFilePrefix(path: string, bytes: number): string {
	const hash = createHash('sha256')
	const fd = openSync(path, 'r')
	try {
		const buf = Buffer.alloc(1 << 20)
		let pos = 0
		while (pos < bytes) {
			const n = readSync(fd, buf, 0, Math.min(buf.length, bytes - pos), pos)
			if (n <= 0) throw new Error(`${path} is shorter than ${bytes} bytes`)
			hash.update(buf.subarray(0, n))
			pos += n
		}
	} finally {
		closeSync(fd)
	}
	return hash.digest('hex')
}

const REAL_STORE_FS: StoreFs = {
	...REAL_AUDIT_DIR_FS,
	exists: (path) => existsSync(path),
	readText: (path) => readFileSync(path, 'utf8'),
	sizeOf: (path) => statSync(path).size,
	hashPrefix: hashFilePrefix,
	listDir: (path) => readdirSync(path),
}

/**
 * Throws unless storeDir is a real directory that already exists, is off the encrypted volume, and sits on the
 * mount source requireStoreMountSource (read from the process's mountinfo, fail closed). Runs only when the
 * encrypted-volume or store checks are configured. The directory is never created here.
 */
export function assertStoreDir(c: Config, fs: StoreFs = REAL_STORE_FS): void {
	if (c.requireMountPoint === undefined && c.requireStoreMountSource === undefined) return
	const dir = storeDirOf(c)
	const refuse = (code: string, why: string): Error => new Error(`[${code}] config: storeDir ${dir} ${why}`)
	if (c.requireStoreMountSource === undefined) throw refuse('E_STORE_SOURCE_REQUIRED', 'needs requireStoreMountSource (fail closed)')
	if (!isAbsolute(dir) || resolve(dir) !== dir) throw refuse('E_STORE_DIR_INVALID', 'must be an absolute path with no trailing slash and no .. segment')
	let dirStat: ReturnType<AuditDirFs['lstat']>
	try {
		dirStat = fs.lstat(dir)
	} catch {
		throw refuse('E_STORE_DIR_INVALID', 'must already exist (the daemon never creates it)')
	}
	if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw refuse('E_STORE_DIR_INVALID', 'must be a real directory, not a file or a symbolic link')
	if (fs.realpath(dir) !== dir) throw refuse('E_STORE_DIR_INVALID', 'has a symbolic link in its path')
	for (const root of AUDIT_DIR_FORBIDDEN_ROOTS) {
		if (pathUnder(dir, root)) throw refuse('E_STORE_DIR_INVALID', `must not be under ${root}`)
	}
	if (c.requireMountPoint && pathUnder(dir, resolve(c.requireMountPoint))) throw refuse('E_STORE_DIR_INVALID', 'must not be under requireMountPoint (the encrypted volume)')
	const dataRoot = resolve(c.dataDir)
	if (pathUnder(dir, dataRoot) || pathUnder(dataRoot, dir)) throw refuse('E_STORE_DIR_INVALID', 'must not overlap dataDir')
	if (c.auditDir !== undefined && (pathUnder(dir, resolve(c.auditDir)) || pathUnder(resolve(c.auditDir), dir))) throw refuse('E_STORE_DIR_INVALID', 'must not overlap auditDir')
	let dataStat: ReturnType<AuditDirFs['stat']>
	let storeStat: ReturnType<AuditDirFs['stat']>
	try {
		dataStat = fs.stat(c.dataDir)
		storeStat = fs.stat(dir)
	} catch {
		throw refuse('E_STORE_DIR_INVALID', 'cannot be compared with dataDir (dataDir must exist)')
	}
	if (c.requireMountPoint !== undefined && storeStat.dev === dataStat.dev) throw refuse('E_STORE_DIR_INVALID', 'is on the same device as dataDir, so it is not off the encrypted volume')
	let source: string | undefined
	try {
		source = mountSourceFromMountinfo(fs.readMountinfo(), dir, true)
	} catch (e) {
		throw refuse('E_STORE_MOUNT_UNREADABLE', `mount source cannot be read (${(e as Error).message}); refusing (fail closed)`)
	}
	if (source === undefined) throw refuse('E_STORE_MOUNT_UNKNOWN', 'has no mount source in mountinfo; refusing (fail closed)')
	if (c.requireMountSource !== undefined && source === c.requireMountSource) throw refuse('E_STORE_ON_SECURE_VOLUME', 'is on the encrypted volume source')
	if (source !== c.requireStoreMountSource) throw refuse('E_STORE_MOUNT_MISMATCH', `is on ${source}, expected ${c.requireStoreMountSource}`)
	if (dirStat.uid !== dataStat.uid) throw refuse('E_STORE_PERMS', 'owner differs from the dataDir owner')
	if ((dirStat.mode & 0o077) !== 0) throw refuse('E_STORE_PERMS', 'mode must be 0700 (no group or other access)')
}

function parseMigrationProof(text: string, refuse: (code: string, why: string) => Error): MigrationProof {
	let raw: unknown
	try {
		raw = JSON.parse(text)
	} catch {
		throw refuse('E_STORE_PROOF_INVALID', `${MIGRATION_PROOF} is not valid JSON; refusing (fail closed)`)
	}
	const p = raw as Partial<MigrationProof>
	const shaOk = (v: unknown): boolean => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
	const fileOk = (f: MigrationProofFile): boolean => (STORE_FILES as readonly string[]).includes(f.name) &&
		f.kind === (APPEND_ONLY.includes(f.name) ? 'append' : 'database') && Number.isSafeInteger(f.bytes) && f.bytes >= 0 && shaOk(f.sha256)
	if (p.version !== 1 || (p.mode !== 'migrated' && p.mode !== 'fresh') || !Array.isArray(p.files) || !p.files.every(fileOk) ||
		(p.mode === 'fresh' && p.files.length !== 0) || new Set(p.files.map((f) => f.name)).size !== p.files.length) {
		throw refuse('E_STORE_PROOF_INVALID', `${MIGRATION_PROOF} has an unknown shape; refusing (fail closed)`)
	}
	return p as MigrationProof
}

/**
 * Startup state of the store, checked before any file is opened. Nothing here creates a file.
 * 1. A temporary name from an interrupted copy refuses start (nothing is deleted or promoted here).
 * 2. A legacy copy beside a store copy, or a legacy copy with no store copy, refuses start.
 * 3. Never-initialized (no vault.json in dataDir): only an empty store is allowed, so a new machine may create it.
 * 4. Initialized (vault.json present): MIGRATION-PROOF.json on the encrypted volume is required. Its "migrated"
 *    form lists every file; each must exist, append-only files must be at least their proven size and match the
 *    proven prefix hash, and no unlisted file may sit in storeDir. Its "fresh" form (written by wsctl init on an empty
 *    new machine) allows the files to be absent until the daemon creates them.
 * An initialized instance never starts on an empty store, a missing proof, or a partial state.
 */
export function assertStoreMigration(c: Config, fs: StoreFs = REAL_STORE_FS): void {
	if (c.requireMountPoint === undefined && c.requireStoreMountSource === undefined) return
	const store = storeDirOf(c)
	const refuse = (code: string, why: string): Error => new Error(`[${code}] config: store ${store} ${why}`)
	if (fs.listDir(store).some((name) => name.endsWith(MIGRATION_PARTIAL_SUFFIX))) {
		throw refuse('E_STORE_PARTIAL_LEFTOVER', 'holds a migration temporary; refusing until the runbook resolves it (nothing is deleted or promoted here)')
	}
	for (const name of STORE_FILES) {
		const legacy = legacyPathOf(c, name)
		const next = join(store, name)
		if (legacy === next) continue
		const legacyHere = fs.exists(legacy)
		const nextHere = fs.exists(next)
		if (legacyHere && nextHere) throw refuse('E_STORE_BOTH_PRESENT', `has ${name} and the legacy copy ${legacy}; refusing (two usable writers must never exist)`)
		if (legacyHere && !nextHere) throw refuse('E_STORE_LEGACY_ONLY', `lacks ${name} while the legacy copy ${legacy} holds data; refusing, no empty store is created`)
	}
	const present = STORE_FILES.filter((name) => fs.exists(join(store, name)))
	const sidecars = STORE_SIDECARS.filter((name) => fs.exists(join(store, name)))
	const proofPath = join(c.dataDir, MIGRATION_PROOF)
	const initialized = fs.exists(join(c.dataDir, 'vault.json'))
	if (!initialized) {
		if (fs.exists(proofPath) || present.length > 0 || sidecars.length > 0) {
			throw refuse('E_STORE_UNINITIALIZED_STATE', 'holds store data or a migration proof but dataDir has no key material (vault.json); refusing')
		}
		return
	}
	if (!fs.exists(proofPath)) throw refuse('E_STORE_PROOF_MISSING', `dataDir holds key material but no ${MIGRATION_PROOF}; refusing, no empty store is created`)
	const proof = parseMigrationProof(fs.readText(proofPath), refuse)
	if (proof.mode === 'fresh') return
	const listed = new Set(proof.files.map((f) => f.name))
	// Required files: the journal, and the CL database when CL admission is configured. Each must be listed in the proof.
	const required = STORE_FILES.filter((name) => !OPTIONAL_STORE_FILES.includes(name) && (name !== 'cl-admission.sqlite' || c.clAdmission !== undefined))
	for (const name of required) {
		if (!listed.has(name)) throw refuse('E_STORE_STATE_INCOMPLETE', `migration proof does not list ${name}, which this instance requires`)
	}
	for (const f of proof.files) {
		const path = join(store, f.name)
		if (!fs.exists(path)) throw refuse('E_STORE_STATE_INCOMPLETE', `lacks ${f.name} listed in the migration proof`)
		if (f.kind !== 'append') continue
		if (fs.sizeOf(path) < f.bytes) throw refuse('E_STORE_STATE_INCOMPLETE', `${f.name} is shorter than its proven ${f.bytes} bytes (truncated); refusing`)
		let digest: string
		try {
			digest = fs.hashPrefix(path, f.bytes)
		} catch (e) {
			throw refuse('E_STORE_PROOF_MISMATCH', `${f.name} cannot be hashed (${(e as Error).message}); refusing (fail closed)`)
		}
		if (digest !== f.sha256) throw refuse('E_STORE_PROOF_MISMATCH', `${f.name} prefix does not match the migration proof; refusing`)
	}
	for (const name of present) {
		if (!listed.has(name) && !OPTIONAL_STORE_FILES.includes(name)) throw refuse('E_STORE_STATE_INCOMPLETE', `holds ${name}, which the migration proof does not list`)
	}
	for (const side of sidecars) {
		const main = side.replace(/-(wal|shm)$/, '')
		if (!listed.has(main) || !present.includes(main as (typeof STORE_FILES)[number])) throw refuse('E_STORE_STATE_INCOMPLETE', `holds ${side} without its database`)
	}
}

/** Single entry for daemon and wsctl startup checks. Audit (assertAuditDir) stays a separate call. */
export function assertStorage(c: Config, fs: StoreFs = REAL_STORE_FS): void {
	assertDataMount(c)
	assertStoreDir(c, fs)
	assertStoreMigration(c, fs)
}

/**
 * Proof of the current store contents, for the runbook after the target check passes. Run only while the signer is
 * stopped. Append-only files are hashed over their current length; the CL database is recorded by presence.
 */
export function buildMigrationProof(c: Config, fs: StoreFs = REAL_STORE_FS): MigrationProof {
	const store = storeDirOf(c)
	const files: MigrationProofFile[] = []
	for (const name of STORE_FILES) {
		const path = join(store, name)
		if (!fs.exists(path)) continue
		const bytes = fs.sizeOf(path)
		files.push({ name, kind: APPEND_ONLY.includes(name) ? 'append' : 'database', bytes, sha256: fs.hashPrefix(path, bytes) })
	}
	return { version: 1, mode: 'migrated', files }
}

/** Writes the proof atomically on the encrypted volume: temporary name, fsync, rename, fsync of dataDir. */
export function writeMigrationProof(c: Config, proof: MigrationProof): void {
	const target = join(c.dataDir, MIGRATION_PROOF)
	const tmp = `${target}.tmp`
	const fd = openSync(tmp, 'w', 0o600)
	try {
		writeSync(fd, JSON.stringify(proof, null, 2) + '\n')
		fsyncSync(fd)
	} finally {
		closeSync(fd)
	}
	renameSync(tmp, target)
	const dirFd = openSync(c.dataDir, 'r')
	try {
		fsyncSync(dirFd)
	} finally {
		closeSync(dirFd)
	}
}

export const paths = (c: Config) => ({
	vault: join(c.dataDir, 'vault.json'),
	registry: join(c.dataDir, 'registry.json'),
	audit: join(c.auditDir ?? c.logDir, 'audit.jsonl'),
	storeDir: storeDirOf(c),
	journal: join(storeDirOf(c), 'txjournal.jsonl'),
	typedDataReplay: join(storeDirOf(c), 'typed-data-replay.jsonl'),
	clAdmissionDb: join(storeDirOf(c), 'cl-admission.sqlite'),
	gasState: join(c.dataDir, 'gaskeeper-state.json'),
	clientState: join(c.dataDir, 'clients-disabled.json'),
	pmOneShotState: join(c.dataDir, 'pm-oneshot-vdr-gas-0.1.json'),
})
