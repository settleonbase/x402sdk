import { normalizeClPaymentTls, type ClPaymentTls } from './clPaymentIngress'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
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
	/** audit.jsonl and txjournal.jsonl. Defaults to dataDir. */
	logDir: string
	/**
	 * Mount point of the encrypted volume. If set, the daemon and `wsctl init` refuse to run unless
	 * it is mounted and dataDir / logDir live under it, so nothing lands on the root disk.
	 * A directory that merely exists on the parent filesystem does not pass.
	 */
	requireMountPoint?: string
	/** Expected mount source, such as /dev/mapper/securedata. A different device does not pass. */
	requireMountSource?: string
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
	/** Enables the cl-withdraw-v1 batch intake (r2.7 B5b). Off by default; needs clScopeStop and clSignerPool. */
	clWithdrawBatch?: boolean
	alerts: { webhookUrl?: string; host?: string }
	/** Fresh vaults use this scrypt N. 2^18 in production. */
	scryptN: number
	/** Wait this long for an idle key before NO_IDLE_KEY. */
	keyWaitMs: number
	// @qa-begin
	/** Allows `wsctl init --unsafe-test-init` (no mnemonic display). Never set in production. */
	allowUnsafeTestInit?: boolean
	// @qa-end
}

/** Top-level keys this loader consumes. Any other key is refused at load time. */
const KNOWN_CONFIG_KEYS: ReadonlySet<string> = new Set([
	'dataDir', 'logDir', 'requireMountPoint', 'requireMountSource', 'adminSocket', 'adminSocketMode', 'policyFile',
	'deniedAddressesFile', 'compromisedFile', 'rpc', 'chains', 'gasKeeper', 'pmGrantAdmin', 'clSignerPool', 'registryAllocation', 'clAdmission', 'claimStopObservation', 'pmLabInitialGas', 'pmOneShot', 'pmRewardLibCreate', 'pmVdrImplementationCreate', 'pmVdrProxyUpgrade', 'clScopeStop', 'clWithdrawBatch', 'alerts', 'scryptN', 'keyWaitMs',
	// @qa-begin
	'allowUnsafeTestInit',
	// @qa-end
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
	const legacyDenied = (raw as { compromisedFile?: unknown }).compromisedFile
	const modernDenied = raw.deniedAddressesFile
	if (typeof legacyDenied === 'string' && typeof modernDenied === 'string' && legacyDenied !== modernDenied) {
		throw new Error('config: compromisedFile and deniedAddressesFile disagree; refusing to start')
	}
	const deniedAddressesFile = (typeof modernDenied === 'string' ? modernDenied : undefined)
		?? (typeof legacyDenied === 'string' ? legacyDenied : undefined)
		?? join(raw.dataDir, 'denied-addresses.json')
	return {
		dataDir: raw.dataDir,
		logDir: raw.logDir ?? raw.dataDir,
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
		clAdmission,
		claimStopObservation,
		pmLabInitialGas: normalizePmLabInitialGas(raw.pmLabInitialGas),
		clScopeStop: raw.clScopeStop === true,
		clWithdrawBatch: raw.clWithdrawBatch === true,
		pmOneShot: normalizePmOneShot((raw as { pmOneShot?: unknown }).pmOneShot),
		pmRewardLibCreate: raw.pmRewardLibCreate === true,
		pmVdrImplementationCreate: raw.pmVdrImplementationCreate === true,
		pmVdrProxyUpgrade: raw.pmVdrProxyUpgrade === true,
		alerts: raw.alerts ?? {},
		scryptN: raw.scryptN ?? 2 ** 18,
		keyWaitMs: raw.keyWaitMs ?? 30_000,
		// @qa-begin
		allowUnsafeTestInit: raw.allowUnsafeTestInit === true,
		// @qa-end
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
	for (const [name, dir] of [['dataDir', c.dataDir], ['logDir', c.logDir]] as const) {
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
	if (existsSync('/proc/self/mountinfo')) return linuxMountSource(root)
	return posixMountSource(root)
}

function linuxMountSource(target: string): string | undefined {
	const lines = readFileSync('/proc/self/mountinfo', 'utf8').split('\n')
	let best: { len: number; source: string } | undefined
	for (const line of lines) {
		const parts = line.split(' ')
		const sep = parts.indexOf('-')
		if (sep < 5 || !parts[sep + 2]) continue
		const mnt = unescapeMount(parts[4] ?? '')
		if (target !== mnt && !(mnt !== '/' && target.startsWith(`${mnt}/`))) continue
		if (!best || mnt.length >= best.len) best = { len: mnt.length, source: unescapeMount(parts[sep + 2]) }
	}
	return best?.source
}

function posixMountSource(target: string): string | undefined {
	const text = execFileSync('mount', { encoding: 'utf8' })
	let best: { len: number; source: string } | undefined
	for (const line of text.split('\n')) {
		const match = /^(.*) on (.*) \([^)]*\)$/.exec(line)
		if (!match) continue
		const source = match[1] ?? ''
		const mnt = match[2] ?? ''
		if (target !== mnt && !(mnt !== '/' && target.startsWith(`${mnt}/`))) continue
		if (!best || mnt.length >= best.len) best = { len: mnt.length, source }
	}
	return best?.source
}

function unescapeMount(value: string): string {
	return value.replace(/\\040/g, ' ').replace(/\\011/g, '\t').replace(/\\012/g, '\n').replace(/\\134/g, '\\')
}

export const paths = (c: Config) => ({
	vault: join(c.dataDir, 'vault.json'),
	registry: join(c.dataDir, 'registry.json'),
	audit: join(c.logDir, 'audit.jsonl'),
	journal: join(c.logDir, 'txjournal.jsonl'),
	typedDataReplay: join(c.logDir, 'typed-data-replay.jsonl'),
	gasState: join(c.dataDir, 'gaskeeper-state.json'),
	clientState: join(c.dataDir, 'clients-disabled.json'),
	pmOneShotState: join(c.dataDir, 'pm-oneshot-vdr-gas-0.1.json'),
})
