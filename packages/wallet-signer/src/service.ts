import { runPmGrantAdmin, reconcilePmGrant, PM_GRANT_CHAIN_ID, PM_GRANT_CLIENT, type PmGrantDeps } from './pmGrantAdmin'
import { join } from 'node:path'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { FunctionFragment, Interface, Transaction, TypedDataEncoder, getAddress, isAddress, keccak256, type TypedDataField } from 'ethers'
import { DefaultAlerter, type Alerter } from './alerts'
import { AuditLog } from './audit'
import { canonicalHash } from './canonical'
import { paths, type Config } from './config'
import { ErrorCode, SignerError, denied } from './errors'
import { GasKeeper } from './gasKeeper'
import { createLabInitialGasReadProvider, PM_LAB_INITIAL_GAS_CHAIN_ID, readLabInitialGasPendingNonce, readLabInitialGasSnapshot, runPmLabInitialGas } from './pmLabInitialGas'
import { HdRoot } from './hd'
import { Keyring } from './keyring'
import { Policy } from './policy'
import {
	abortPmOneShotIfUnsent,
	pmOneShotStatus as readPmOneShotStatus,
	runPmOneShotVdrGas0_1,
	PM_ONESHOT_CHAIN_ID,
	PM_ONESHOT_FROM,
} from './pmOneShotTopup'
import { RateLimiter } from './rateLimit'
import {
	addArray,
	bodyOf,
	emptyRegistry,
	growArray,
	loadRegistry,
	rotateArray,
	saveRegistry,
	signRegistry,
	verifyRegistry,
	type RegistryFile,
} from './registry'
import { TxManager, type SendRequest, type SendResult, type TxRecord } from './txManager'
import { TypedDataReplayLog, resolveTypedDataNonce } from './typedDataReplay'
import { openVault, readVaultFile } from './vault'

import { openClaimStopObservation, type ClaimStopObservationLease } from './claimStopObservation'
import { ClSignerPool } from './clSignerPool'
import { CL_CHAIN_ID, CL_GUARDED_SELECTOR, CL_JOB_VERSION, ClAdmission, clChildCalldata, clJobFingerprint, clJobSourceRows, isClSettlement, isGuardedClSettlement, isLegacyLabSettlement, type ClJobCall, type ClJobChild, type ClReservation } from './clAdmission'

export type ServiceState = 'locked' | 'unlocked' | 'registry_mismatch'

export type SendParams = {
	keyArray: string
	chainId?: number
	from?: string
	to: string
	data: string
	value?: string
	gasLimit?: string
	idempotencyKey?: string
	/** Optional CL reporter correlation; it does not create or broaden signer permission. */
	ticketRef?: string
	clSourceRows?: unknown
}

export const VERSION = '0.1.0'
const CL_OBSERVATION_VERSION = 'claim-p4-observation-v1'
const CL_BENEFICIARY = new Interface(['function guardianIdBeneficiary(uint256) view returns (address)'])

export class SignerService {
	state: ServiceState = 'locked'
	readonly keyring = new Keyring()
	readonly audit: AuditLog
	readonly alerter: Alerter
	readonly txm: TxManager
	readonly typedDataReplay: TypedDataReplayLog
	readonly gasKeeper: GasKeeper
	policy: Policy
	private hd: HdRoot | null = null
	private registry: RegistryFile | null = null
	private denied = new Set<string>()
	private disabledClients = new Set<string>()
	private rate = new RateLimiter()
	private failedUnlocks = 0
	private nextUnlockAt = 0
	private readonly clAdmission?: ClAdmission
	private readonly clPool?: ClSignerPool
	private clWorker?: ReturnType<typeof setInterval>
	private clWorkerCursor = 0
	private readonly clActiveChildren = new Set<string>()
	private readonly p: ReturnType<typeof paths>

	constructor(readonly config: Config, alerter?: Alerter) {
		this.p = paths(config)
		this.alerter = alerter ?? new DefaultAlerter(config.alerts)
		this.audit = new AuditLog(this.p.audit)
		this.policy = Policy.load(config.policyFile)
		this.loadDenied()
		if (existsSync(this.p.clientState)) {
			for (const c of JSON.parse(readFileSync(this.p.clientState, 'utf8')) as string[]) this.disabledClients.add(c)
		}
		this.registry = loadRegistry(this.p.registry)
		this.txm = new TxManager(config.chains, this.keyring, this.audit, this.alerter, this.p.journal, config.keyWaitMs)
		if (config.clAdmission) {
			try { this.clAdmission = new ClAdmission(config.dataDir, config.clAdmission) }
			catch (error) { this.audit.write({ event: 'cl.admission.unavailable', reason: (error as Error).message }) }
		}
		this.txm.setClAdmission(this.clAdmission, (request) => this.openClStop(request), async (request) => {
			if (!request.clReservation?.childId) return
			const verified = await this.readCurrentJobPayees(request.clReservation,request.to)
			if (verified.some((row) => row.state !== 'same')) throw denied('CL beneficiary changed or cannot be verified at signing')
		})
		const pool = config.clSignerPool
		if (pool) {
			const activeArray = () => {
				const arr = this.requireUnlocked().arrays.find((a) => a.name === pool.keyArray && a.status === 'active')
				if (!arr || !arr.chains.includes(CL_CHAIN_ID)) throw denied('CL signing wallet array is not available')
				return arr
			}
			this.clPool = new ClSignerPool(pool, join(config.dataDir, 'cl-wallet-pool.jsonl'), {
				registry: activeArray,
				derive: (account, index) => this.mutable().hd.address(account, index),
				activate: ({ account, index, address }) => {
					const { hd, reg } = this.mutable()
					const arr = activeArray()
					if (arr.account !== account || arr.addresses.length !== index || hd.address(account, index) !== address) {
						throw denied('CL signing wallet derivation does not match the next registry slot')
					}
					this.commitRegistry(growArray(bodyOf(reg), hd, pool.keyArray, index + 1), 'cl.pool.activate', pool.keyArray)
				},
				provider: () => this.txm.provider(CL_CHAIN_ID),
				pm: () => {
					const pm = getAddress(this.requireUnlocked().pm)
					if (this.keyring.info(pm)?.role !== 'pm') throw denied('CL wallet pool PM key is not present')
					return pm
				},
				getGrant: (client, key) => this.txm.getTrustedTransaction(client, key),
				sendGrant: (request) => this.txm.send(request),
				inflight: (address) => this.txm.inflightCount(CL_CHAIN_ID, address),
				queuedJobs: () => this.clAdmission?.queuedChildCount() ?? 0,
				checkEnrollment: async () => {
					const stop = this.openClStop({ client: pool.client, array: pool.keyArray, chainId: CL_CHAIN_ID, to: pool.contract,
						idempotencyKey: 'vdr-settle:cl-pool-stop-check' })
					try { await stop.recheck() }
					finally { stop.close() }
				},
				canManage: () => {
					if (!this.clAdmission || this.state !== 'unlocked' || this.config.claimStopObservation?.client !== pool.client ||
						this.config.claimStopObservation.array !== pool.keyArray || this.config.claimStopObservation.chainId !== CL_CHAIN_ID) return false
					try {
						this.authorizeClient(pool.client)
						this.policy.grant(pool.client, pool.keyArray, CL_CHAIN_ID)
						activeArray()
						return true
					} catch { return false }
				},
				audit: (event) => this.audit.write(event as never),
			})
		}
		this.typedDataReplay = new TypedDataReplayLog(this.p.typedDataReplay)
		const refusedOwners = config.gasKeeper.refusedOwners.map((a) => a.toLowerCase())
		this.gasKeeper = new GasKeeper(
			config.gasKeeper.chains,
			config.gasKeeper.intervalMs,
			this.txm,
			this.keyring,
			() => (this.registry ? bodyOf(this.registry) : null),
			() => new Set([...this.denied, ...refusedOwners]),
			this.alerter,
			this.audit,
			this.p.gasState,
			config.gasKeeper.postSignEnabled === true,
		)
		this.txm.setPostSignHook(async (_client, address, internal) => {
			if (!internal) await this.postSignBalanceCheck(address)
		})
		this.audit.write({ event: 'service.start', version: VERSION, policyHash: this.policy.hash })
	}

	start(): void {
		// Poll receipts only. Rebroadcast and the gas keeper stay off until unlock().
		this.txm.start()
		this.clPool?.start()
		if (this.clPool && this.clAdmission && !this.clWorker) {
			this.clWorker = setInterval(() => this.dispatchClJobs(), 500)
			this.clWorker.unref()
		}
		this.alerter.send('warn', 'locked', 'wallet-signer started LOCKED; run wsctl unlock')
	}

	stop(): void {
		this.txm.stop()
		this.clPool?.stop()
		if (this.clWorker) clearInterval(this.clWorker)
		this.clWorker = undefined
		this.gasKeeper.stop()
		this.lock('shutdown')
	}

	// ---------- admin ----------

	status(): Record<string, unknown> {
		return {
			version: VERSION,
			state: this.state,
			pm: this.registry?.pm ?? null,
			registryHash: this.registry ? canonicalHash(this.registry) : null,
			policyHash: this.policy.hash,
			arrays: (this.registry?.arrays ?? []).map((a) => ({ name: a.name, account: a.account, count: a.count, chains: a.chains, status: a.status })),
			disabledClients: [...this.disabledClients],
			deniedCount: this.denied.size,
			compromisedCount: this.denied.size,
			stuckTx: this.txm.stuck().map((r) => ({ id: r.id, hash: r.hash, array: r.array })),
		}
	}

	async unlock(password: string): Promise<Record<string, unknown>> {
		if (this.state === 'unlocked') return { ...this.fingerprint(), already: true }
		const now = Date.now()
		if (now < this.nextUnlockAt) throw new SignerError(ErrorCode.RATE_LIMITED, `retry after ${Math.ceil((this.nextUnlockAt - now) / 1000)}s`)
		if (!existsSync(this.p.vault)) throw new SignerError(ErrorCode.NOT_FOUND, 'no vault; run wsctl init')
		let opened
		try {
			opened = await openVault(readVaultFile(this.p.vault), password)
		} catch {
			this.failedUnlocks++
			this.nextUnlockAt = Date.now() + Math.min(300_000, 1000 * 2 ** (this.failedUnlocks - 1))
			this.audit.write({ event: 'unlock.fail', failures: this.failedUnlocks })
			if (this.failedUnlocks >= 3) this.alerter.send('critical', 'unlock-fail', `${this.failedUnlocks} failed unlock attempts`)
			throw new SignerError(ErrorCode.UNAUTHORIZED, 'wrong password')
		}
		const hd = HdRoot.fromEntropy(opened.entropy)
		opened.entropy.fill(0)
		let reg = this.registry
		if (reg) {
			const problems = verifyRegistry(reg, hd)
			if (problems.length > 0) {
				hd.wipe()
				this.state = 'registry_mismatch'
				this.audit.write({ event: 'unlock.registry_mismatch', problems })
				this.alerter.send('critical', 'registry-mismatch', `registry does not match vault: ${problems.join('; ')}`)
				throw new SignerError(ErrorCode.REGISTRY_MISMATCH, 'registry does not match the vault', problems)
			}
		}
		this.keyring.load(hd, reg)
		if (!reg) {
			reg = signRegistry(this.keyring, emptyRegistry(this.keyring.pmAddress, this.keyring.attestorAddress))
			saveRegistry(this.p.registry, reg)
			this.registry = reg
		}
		this.hd = hd
		this.state = 'unlocked'
		this.failedUnlocks = 0
		this.nextUnlockAt = 0
		this.audit.write({ event: 'unlock.ok', pm: reg.pm, registryHash: canonicalHash(reg) })
		this.alerter.send('info', 'unlocked', `wallet-signer unlocked (PM ${reg.pm})`)
		if (this.config.gasKeeper.enabled) this.gasKeeper.start()
		return this.fingerprint()
	}

	lock(reason = 'admin'): void {
		this.gasKeeper.stop()
		this.keyring.wipe()
		this.hd?.wipe()
		this.hd = null
		if (this.state === 'unlocked') this.state = 'locked'
		this.audit.write({ event: 'lock', reason })
	}

	fingerprint(): Record<string, unknown> {
		return { pm: this.registry?.pm, attestor: this.registry?.attestor, registryHash: this.registry ? canonicalHash(this.registry) : null }
	}

	clPoolStatus(): unknown { return this.clPool?.status() ?? { enabled: false } }

	listArrays(): unknown {
		return (this.registry?.arrays ?? []).map((a) => ({ ...a }))
	}

	arrayAdd(name: string, count: number, chains: number[]): unknown {
		const { hd, reg } = this.mutable()
		const body = addArray(bodyOf(reg), hd, name, count, chains)
		return this.commitRegistry(body, 'array.add', name)
	}

	arrayGrow(name: string, count: number): unknown {
		if (this.clPool?.managesArray(name)) throw denied('CL wallet pool grows only after confirmed redeemAdmin authorization')
		const { hd, reg } = this.mutable()
		return this.commitRegistry(growArray(bodyOf(reg), hd, name, count), 'array.grow', name)
	}

	arrayRotate(name: string): unknown {
		if (this.clPool?.managesArray(name)) throw denied('CL wallet pool wallets cannot be rotated without a verified replacement')
		const { hd, reg } = this.mutable()
		return this.commitRegistry(rotateArray(bodyOf(reg), hd, name), 'array.rotate', name)
	}

	reloadPolicy(): unknown {
		const next = Policy.load(this.config.policyFile)
		const prev = this.policy.hash
		this.policy = next
		this.loadDenied()
		this.audit.write({ event: 'policy.reload', prev, next: next.hash, clients: next.clients() })
		return { prev, next: next.hash, clients: next.clients(), denied: this.denied.size }
	}

	setClientDisabled(name: string, disabled: boolean): unknown {
		if (disabled) this.disabledClients.add(name)
		else this.disabledClients.delete(name)
		writeFileSync(this.p.clientState, JSON.stringify([...this.disabledClients]), { mode: 0o640 })
		this.audit.write({ event: disabled ? 'client.disable' : 'client.enable', client: name })
		return { disabled: [...this.disabledClients] }
	}

	private mutable(): { hd: HdRoot; reg: RegistryFile } {
		if (this.state !== 'unlocked' || !this.hd || !this.registry) throw new SignerError(ErrorCode.LOCKED, 'unlock first')
		return { hd: this.hd, reg: this.registry }
	}

	private commitRegistry(body: ReturnType<typeof bodyOf>, event: string, name: string): unknown {
		const file = signRegistry(this.keyring, body)
		saveRegistry(this.p.registry, file)
		this.registry = file
		this.keyring.load(this.hd!, file)
		this.audit.write({ event, name, registryHash: canonicalHash(file) })
		return file.arrays.filter((a) => a.name === name)
	}

	private loadDenied(): void {
		this.denied.clear()
		if (!existsSync(this.config.deniedAddressesFile)) return
		const list = JSON.parse(readFileSync(this.config.deniedAddressesFile, 'utf8')) as { addresses?: string[] } | string[]
		const arr = Array.isArray(list) ? list : (list.addresses ?? [])
		for (const a of arr) if (isAddress(a)) this.denied.add(a.toLowerCase())
	}

	deniedList(): string[] {
		return [...this.denied].map((a) => getAddress(a))
	}

	/** Legacy name for the same deny list; this does not create a second state source. */
	compromisedList(): string[] {
		return this.deniedList()
	}

	pmOneShotStatus(): Record<string, unknown> {
		return readPmOneShotStatus(this.p.pmOneShotState, this.config.pmOneShot?.enabled === true, this.config.pmOneShot?.maxGasPriceWei)
	}

	async assertPmOneShotOwnerAuth(ownerPassword: string): Promise<void> {
		if (typeof ownerPassword !== 'string' || !ownerPassword) {
			throw new SignerError(ErrorCode.INVALID_PARAMS, 'ownerPassword required for pm oneshot')
		}
		let pmFromVault: string
		try {
			const opened = await openVault(readVaultFile(this.p.vault), ownerPassword)
			pmFromVault = opened.pmAddress
			opened.entropy.fill(0)
		} catch {
			this.audit.write({ event: 'pm.oneshot.owner_auth', ok: false })
			throw new SignerError(ErrorCode.UNAUTHORIZED, 'project-owner authorization failed')
		}
		const expected = getAddress(this.registry?.pm || this.keyring.pmAddress || PM_ONESHOT_FROM)
		if (getAddress(pmFromVault) !== expected) {
			this.audit.write({ event: 'pm.oneshot.owner_auth', ok: false, reason: 'pm_mismatch' })
			throw denied('vault password ok but PM address mismatch', { vaultPm: getAddress(pmFromVault), expected })
		}
		this.audit.write({ event: 'pm.oneshot.owner_auth', ok: true })
	}

	async pmOneShotVdrGas0_1(ownerPassword: string): Promise<Record<string, unknown>> {
		await this.assertPmOneShotOwnerAuth(ownerPassword)
		const provider = this.txm.provider(PM_ONESHOT_CHAIN_ID)
		return runPmOneShotVdrGas0_1({
			enabled: this.config.pmOneShot?.enabled === true,
			maxGasPriceWei: this.config.pmOneShot?.maxGasPriceWei ?? '0',
			statePath: this.p.pmOneShotState,
			unlocked: this.state === 'unlocked',
			ownerAuthVerified: true,
			pmAddress: this.registry?.pm ?? this.keyring.pmAddress,
			keyring: this.keyring,
			txm: this.txm,
			reader: {
				getBalance: (address) => provider.getBalance(address),
				getTransactionCount: (address, tag) => provider.getTransactionCount(address, tag),
				getCode: (address) => provider.getCode(address),
				getFeeData: async () => {
					const fee = await provider.getFeeData()
					return { gasPrice: fee.gasPrice ?? null, maxFeePerGas: fee.maxFeePerGas ?? null }
				},
			},
			audit: this.audit,
		})
	}

	async pmOneShotAbortUnsent(ownerPassword: string): Promise<Record<string, unknown>> {
		await this.assertPmOneShotOwnerAuth(ownerPassword)
		const result = abortPmOneShotIfUnsent(this.p.pmOneShotState)
		this.audit.write({ event: 'pm.oneshot.abort', aborted: result.aborted === true, safeToResend: false })
		return result
	}

	// ---------- client ops ----------

	authorizeClient(name: string): void {
		const cp = this.policy.client(name)
		if (!cp || cp.disabled || this.disabledClients.has(name)) throw new SignerError(ErrorCode.UNAUTHORIZED, 'client not allowed')
	}

	private requireUnlocked(): RegistryFile {
		if (this.state === 'registry_mismatch') throw new SignerError(ErrorCode.REGISTRY_MISMATCH, 'registry mismatch; signer refuses to sign')
		if (this.state !== 'unlocked' || !this.registry) throw new SignerError(ErrorCode.LOCKED, 'signer locked')
		return this.registry
	}

	private activeAddresses(array: string): string[] {
		const arr = this.registry?.arrays.find((a) => a.name === array && a.status === 'active')
		if (!arr) throw denied(`key array ${array} does not exist in the registry`)
		return arr.addresses.map((a) => getAddress(a))
	}

	private registrySet(): Set<string> {
		return new Set((this.registry?.arrays ?? []).filter((a) => a.status === 'active').flatMap((a) => a.addresses.map((x) => x.toLowerCase())))
	}

	private takeRate(client: string, array: string, rate?: { perMinute?: number; perDay?: number }): void {
		if (!this.rate.take(`${client}/${array}`, rate?.perMinute, rate?.perDay)) {
			this.audit.write({ event: 'deny', client, array, reason: 'rate' })
			throw new SignerError(ErrorCode.RATE_LIMITED, 'rate limit')
		}
	}

	/** Addresses of a key array this client may use. Works while locked (registry is public). */
	accounts(client: string, keyArray?: string, chainId?: number): string[] {
		if (keyArray) {
			this.policy.grant(client, keyArray, chainId)
			return this.activeAddresses(keyArray)
		}
		return this.policy.arraysOf(client).flatMap((a) => {
			try {
				return this.activeAddresses(a)
			} catch {
				return []
			}
		})
	}

	/**
	 * Read-only: the single key address this client is bound to. Never signs and needs no unlock
	 * (the registry is public). Refused unless exactly one key array is granted to the client
	 * and that array holds exactly one active address.
	 */
	boundAddress(client: string, keyArray?: string): string {
		const arrays = keyArray !== undefined ? [keyArray] : this.policy.arraysOf(client)
		if (arrays.length !== 1) throw denied(`client ${client} must be bound to exactly one key array`)
		const array = arrays[0]!
		this.policy.grant(client, array)
		const addrs = this.activeAddresses(array)
		if (addrs.length !== 1) throw denied(`key array ${array} must hold exactly one active address`)
		return addrs[0]!
	}

	/** Dependencies for PM grant commands. Admin-socket only. */
	private pmGrantDeps(): PmGrantDeps {
		const reg = this.requireUnlocked()
		const pm = getAddress(reg.pm)
		if (this.keyring.info(pm)?.role !== 'pm') throw denied('PM key not present in the signer')
		const provider = this.txm.provider(PM_GRANT_CHAIN_ID)
		return {
			cfg: this.config.pmGrantAdmin,
			statePath: join(this.config.dataDir, 'pm-grant-admin.json'),
			pmAddress: pm,
			reader: {
				call: (to: string, data: string, from?: string) => provider.call({ to, data, from }),
				getBalance: (a: string) => provider.getBalance(a),
				feeData: async () => {
					const f = await provider.getFeeData()
					if (f.maxFeePerGas === null || f.maxPriorityFeePerGas === null) throw new SignerError(ErrorCode.UPSTREAM, 'fee data unavailable')
					return { maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas }
				},
				estimateGas: (tx: { from: string; to: string; data: string }) => provider.estimateGas(tx),
				receipt: async (hash: string) => {
					const r = await provider.getTransactionReceipt(hash)
					return r ? { status: r.status === null ? null : '0x' + r.status.toString(16) } : null
				},
			},
			send: async (req) => {
				const r = await this.txm.send({ ...req, from: pm })
				return { hash: r.hash ?? null, from: r.from, status: r.status }
			},
			journalHash: (key: string) => this.txm.get({ idempotencyKey: key, client: PM_GRANT_CLIENT })?.hash ?? null,
			audit: (e: Record<string, unknown>) => this.audit.write(e as never),
		}
	}

	/** Admin-socket only. Issues the fixed addAdmin(target) from the PM key. See pmGrantAdmin.ts. */
	async pmGrantAdmin(target: unknown): Promise<{ target: string; hash: string | null; status: string }> {
		return runPmGrantAdmin(this.pmGrantDeps(), target)
	}

	/** Admin-socket only. Fixed Lab recipient and chain; never accepts a caller-supplied target or amount. */
	async pmLabInitialGas(): Promise<unknown> {
		if (!this.config.pmLabInitialGas.enabled) return { status: 'disabled' }
		const reg = this.requireUnlocked()
		const pm = getAddress(reg.pm)
		if (this.keyring.info(pm)?.role !== 'pm') throw denied('Lab initial Gas requires the registered PM key')
		const provider = this.txm.provider(PM_LAB_INITIAL_GAS_CHAIN_ID)
		const readProvider = createLabInitialGasReadProvider(provider)
		const audit = this.audit
		return runPmLabInitialGas({
			cfg: this.config.pmLabInitialGas,
			registryPm: pm,
			keyringPm: this.keyring.pmAddress,
			unlocked: this.keyring.unlocked,
			reader: {
				async snapshot() {
					const snapshot = await readLabInitialGasSnapshot(readProvider, pm)
					audit.write({ event: 'pm.labInitialGas.preflight', chainId: snapshot.chainId.toString(), chainIdSemantics: 'same configured provider, not block-hash anchored', blockNumber: snapshot.blockNumber.toString(), blockHash: snapshot.blockHash, baseFeePerGasWei: snapshot.baseFeePerGas.toString(), minedNonce: snapshot.minedNonce.toString(), minedNonceSemantics: 'EIP-1898 canonical block-hash anchored', pmAdmin: snapshot.pmAdmin, labAdmin: snapshot.labAdmin, pmBalanceWei: snapshot.pmBalance.toString(), labBalanceWei: snapshot.labBalance.toString(), reader: 'single configured chain RPC; state reads use EIP-1898 requireCanonical; header number/hash checked before and after reads' })
					return snapshot
				},
				pendingNonce: (address) => readLabInitialGasPendingNonce(readProvider, address),
			},
			txm: this.txm,
			send: (req) => this.txm.send({ ...req, skipPostSignCheck: true }),
			audit: (event) => this.audit.write(event as never),
		})
	}

	/** Admin-socket only. Reads chain state for a target and never signs. */
	async pmReconcile(target: unknown): Promise<{ target: string; status: string }> {
		return reconcilePmGrant(this.pmGrantDeps(), target)
	}

	private openClStop(request: Pick<SendRequest, 'client' | 'array' | 'chainId' | 'to' | 'idempotencyKey' | 'method'>, forSigning = true): ClaimStopObservationLease {
		const observation = this.config.claimStopObservation
		const pool = this.config.clSignerPool
		if (!observation || !pool || !this.clAdmission || (forSigning && this.state !== 'unlocked')) throw denied('CL route or STOP observation is unavailable')
		this.authorizeClient(pool.client)
		this.policy.grant(pool.client, pool.keyArray, CL_CHAIN_ID)
		const identity = request.method === 'clPool.addRedeemAdmin' && request.client === 'cl-pool-redeem-admin' && request.array === 'PM' &&
			request.chainId === CL_CHAIN_ID && request.to.toLowerCase() === pool.contract.toLowerCase()
			? { client: pool.client, array: pool.keyArray, chainId: CL_CHAIN_ID, idempotencyKey: 'vdr-settle:cl-pool-stop-check' }
			: request
		const lease = openClaimStopObservation(identity, observation)
		if (!lease) throw denied('CL STOP state binding is unknown')
		return lease
	}

	async acceptClPayment(client: string, p: SendParams & { admissionVersion: unknown }, trustedUnix: boolean) {
		if (!trustedUnix || p.admissionVersion !== CL_JOB_VERSION || !this.clAdmission || !this.clPool) throw denied('unified CL admission is unavailable')
		this.authorizeClient(client)
		const chainId = p.chainId === undefined ? CL_CHAIN_ID : Number(p.chainId)
		const value = BigInt(p.value ?? '0')
		if (typeof p.keyArray !== 'string' || typeof p.to !== 'string' || typeof p.data !== 'string' ||
			!isGuardedClSettlement(p.data) || value !== 0n || p.from !== undefined || !this.clPool.matches(client,p.keyArray,chainId,p.to) ||
			p.idempotencyKey !== `vdr-settle:${keccak256(p.data)}`) throw denied('CL intent does not match the configured settlement route')
		const decision = this.policy.checkCall({ client, array: p.keyArray, chainId, to: p.to, data: p.data, value },
			{ denied: this.denied, registry: this.registrySet() })
		if (!decision.maxGas) throw denied('CL signer policy must define a positive maximum gas')
		const { rows, sources } = clJobSourceRows(p.data,p.clSourceRows)
		const call: ClJobCall = { array: p.keyArray, to: getAddress(p.to), data: p.data.toLowerCase(), sources }
		const reservation = { client, paymentKey: p.idempotencyKey, fingerprint: clJobFingerprint(call) }
		if (this.txm.getTrustedTransaction(client,reservation.paymentKey)) throw denied('CL payment key has legacy signer history')
		const stop = this.openClStop({ client, array: p.keyArray, chainId, to: p.to, idempotencyKey: p.idempotencyKey },false)
		try { await stop.recheck() }
		finally { stop.close() }
		this.clAdmission.acceptJob(reservation,call,rows,() => this.takeRate(client,p.keyArray,decision.grant.rate))
		return { admissionVersion: CL_JOB_VERSION, paymentKey: reservation.paymentKey, requestFingerprint: reservation.fingerprint, status: 'ACCEPTED' }
	}

	getClPayment(client: string, p: { paymentKey: unknown; requestFingerprint: unknown }, trustedUnix: boolean) {
		if (!trustedUnix || this.config.clSignerPool?.client !== client || !this.clAdmission) throw denied('unified CL observation is unavailable')
		this.authorizeClient(client)
		if (!p || Object.keys(p).sort().join() !== 'paymentKey,requestFingerprint' ||
			typeof p.paymentKey !== 'string' || !/^vdr-settle:0x[0-9a-f]{64}$/.test(p.paymentKey) ||
			typeof p.requestFingerprint !== 'string' || !/^0x[0-9a-f]{64}$/.test(p.requestFingerprint)) {
			throw new SignerError(ErrorCode.INVALID_PARAMS,'invalid CL parent request identity')
		}
		const result = this.clAdmission.jobStatus({ client, paymentKey: p.paymentKey, fingerprint: p.requestFingerprint })
		return {
			admissionVersion: CL_JOB_VERSION, paymentKey: p.paymentKey, requestFingerprint: p.requestFingerprint, ...result,
			...(this.hasGuardedClPolicy() ? { settlementSelector: CL_GUARDED_SELECTOR } : {}),
		}
	}

	private hasGuardedClPolicy(): boolean {
		const route = this.config.clSignerPool
		if (!route) return false
		const grant = this.policy.client(route.client)?.arrays[route.keyArray]
		return grant?.chains.includes(CL_CHAIN_ID) === true && grant.allow.some((rule) =>
			rule.to.toLowerCase() === route.contract.toLowerCase() && (rule.maxGas ?? 0) > 0 &&
			rule.selectors.some((signature) => FunctionFragment.from(signature).selector === CL_GUARDED_SELECTOR))
	}

	private dispatchClJobs(): void {
		if (!this.clWorker || this.state !== 'unlocked' || !this.clPool || !this.clAdmission) return
		const parallelism = Math.min(32, Math.max(this.clPool.config.maxWallets, this.clPool.config.growAtPending))
		if (this.clActiveChildren.size >= parallelism) return
		try {
			const jobs = this.clAdmission.nextJobs(parallelism,this.clWorkerCursor)
			if (jobs.length === 0) this.clWorkerCursor = 0
			for (const { sequence, job } of jobs) {
				if (this.clActiveChildren.size >= parallelism) break
				this.clWorkerCursor = sequence
				if (this.clActiveChildren.has(job.childId)) continue
				this.clActiveChildren.add(job.childId)
				void this.runClChild(job).catch((error: unknown) => {
					this.audit.write({ event: 'cl.job.wait', paymentKey: job.paymentKey, child: job.childId, reason: (error as Error).message })
				}).finally(() => this.clActiveChildren.delete(job.childId))
			}
		} catch (error) {
			this.audit.write({ event: 'cl.job.unavailable', reason: (error as Error).message })
		}
	}

	private async readCurrentJobPayees(reservation: ClReservation, contract: string): Promise<{ index: number; state: 'same' | 'changed' | 'unknown' }[]> {
		const rows = this.clAdmission!.childPayees(reservation)
		const provider = this.txm.provider(CL_CHAIN_ID)
		return Promise.all(rows.map(async (row) => {
			try {
				const raw = await provider.call({ to: contract, data: CL_BENEFICIARY.encodeFunctionData('guardianIdBeneficiary',[row.guardianId]) })
				if (!/^0x0{24}[0-9a-f]{40}$/i.test(raw)) return { index: row.index, state: 'unknown' as const }
				const observed = CL_BENEFICIARY.decodeFunctionResult('guardianIdBeneficiary',raw)[0]
				return { index: row.index, state: observed.toLowerCase() === row.beneficiary.toLowerCase() ? 'same' as const : 'changed' as const }
			} catch {
				return { index: row.index, state: 'unknown' as const }
			}
		}))
	}

	private async runClChild(job: ClJobChild): Promise<void> {
		const { array, to } = job.call
		// Never carry an incomplete legacy parent across the guarded boundary.
		const legacy = !isGuardedClSettlement(job.call.data)
		const prior = this.txm.getTrustedTransaction(job.client,job.childId)
		try {
			if (prior || !isClSettlement(job.call.data) || clJobFingerprint(job.call) !== job.fingerprint) {
				throw denied('CL child has unresolved history or an incomplete original intent')
			}
			clJobSourceRows(job.call.data,job.call.sources)
		} catch (error) {
			if (!legacy || prior) throw error
			this.clAdmission!.partitionChild(job,[],[],job.indexes)
			return
		}
		const data = clChildCalldata(job.call.data,job.indexes,job.call.sources.map((row) => row.beneficiary))
		if (!isGuardedClSettlement(data)) throw denied('CL child requires protected settlement calldata')
		const chainId = CL_CHAIN_ID
		const check = this.policy.checkCall({ client: job.client, array, chainId, to, data, value: 0n },
			{ denied: this.denied, registry: this.registrySet() })
		if (!check.maxGas) throw denied('CL signer policy must define a positive maximum gas')
		const ceiling = BigInt(check.maxGas)
		const request: SendRequest = {
			client: job.client, array, chainId, to, data, value: 0n, gasLimit: ceiling, maxGas: ceiling, candidates: [],
			idempotencyKey: job.childId, clReservation: { client: job.client, paymentKey: job.paymentKey, fingerprint: job.fingerprint, childId: job.childId },
			maxInflightPerKey: check.grant.maxInflightPerKey ?? 1, method: check.method, args: check.args,
			maxGasPriceWei: check.grant.maxGasPriceGwei?.[String(chainId)] === undefined ? undefined : BigInt(Math.round(check.grant.maxGasPriceGwei[String(chainId)]! * 1e9)),
			dailyBudgetWei: check.grant.dailyGasBudgetWei?.[String(chainId)] === undefined ? undefined : BigInt(check.grant.dailyGasBudgetWei[String(chainId)]!),
		}
		const stop = this.openClStop(request)
		try {
			await stop.recheck()
			const payees = await this.readCurrentJobPayees(job,to)
			if (payees.some((row) => row.state !== 'same')) {
				await stop.recheck()
				const byState = (state: typeof payees[number]['state']) => payees.filter((row) => row.state === state).map((row) => row.index)
				this.clAdmission!.partitionChild(job,byState('same'),byState('unknown'),byState('changed'))
				return
			}
			await this.clPool!.withCandidates(job.childId, async (wallets,complete) => {
				const { limits, allOverCap } = await this.txm.estimateClGas(request,wallets)
				if (!limits.size) {
					if (complete && allOverCap && this.txm.canCloseClGas(request.clReservation!)) {
						await stop.recheck()
						this.clAdmission!.splitOrHold(job)
						return
					}
					throw new SignerError(ErrorCode.UPSTREAM,'CL estimate awaits an eligible signing wallet')
				}
				let available = wallets.filter((wallet) => limits.has(wallet))
				for (;;) {
					try {
						await this.txm.send({ ...request, candidates: available, clGasLimits: limits })
						return
					} catch (error) {
						const wallet = error instanceof SignerError ? (error.data as { preSignWallet?: unknown } | undefined)?.preSignWallet : undefined
						if (typeof wallet !== 'string' || available.length < 2 || !available.includes(wallet)) throw error
						available = available.filter((address) => address !== wallet)
					}
				}
			})
		} finally { stop.close() }
	}

	async sendTransaction(client: string, p: SendParams): Promise<SendResult> {
		this.requireUnlocked()
		if (typeof p.data === 'string' && isClSettlement(p.data)) throw denied('CL payment admission requires the guarded job protocol; query legacy transactions by their original key')
		const chainId = Number(p.chainId)
		const value = BigInt(p.value ?? '0')
		const gasLimit = p.gasLimit !== undefined ? BigInt(p.gasLimit) : undefined
		if (typeof p.keyArray !== 'string' || typeof p.to !== 'string' || typeof p.data !== 'string') throw new SignerError(ErrorCode.INVALID_PARAMS, 'keyArray, to, data required')
		if (p.idempotencyKey !== undefined && (typeof p.idempotencyKey !== 'string' || p.idempotencyKey.length > 200)) throw new SignerError(ErrorCode.INVALID_PARAMS, 'bad idempotencyKey')
		let decision
		try {
			decision = this.policy.checkCall(
				{ client, array: p.keyArray, chainId, to: p.to, data: p.data, value, gasLimit },
				{ denied: this.denied, registry: this.registrySet() },
			)
		} catch (e) {
			this.audit.write({ event: 'deny', client, array: p.keyArray, chainId, to: p.to, selector: p.data?.slice(0, 10), reason: (e as Error).message })
			throw e
		}
		// Hard rule: never send value to a denied address.
		if (value > 0n && this.denied.has(p.to.toLowerCase())) throw denied('value transfer to a denied address')
		const g = decision.grant
		this.takeRate(client, p.keyArray, g.rate)
		const capGwei = g.maxGasPriceGwei?.[String(chainId)]
		if (isLegacyLabSettlement(chainId, p.to, p.data)) throw denied('legacy Lab settlement is disabled; use the unified CL route')
		if (p.clSourceRows !== undefined) throw denied('source rows are only accepted on the unified CL route')
		if (this.clPool?.managesArray(p.keyArray)) throw denied('CL wallet pool is reserved for its configured settlement route')
		const send: SendRequest = {
			client,
			ticketRef: p.ticketRef,
			array: p.keyArray,
			chainId,
			candidates: this.activeAddresses(p.keyArray),
			from: p.from,
			to: p.to,
			data: p.data,
			value,
			gasLimit,
			maxGas: decision.maxGas !== undefined ? BigInt(decision.maxGas) : undefined,
			idempotencyKey: p.idempotencyKey,
			maxGasPriceWei: capGwei !== undefined ? BigInt(Math.round(capGwei * 1e9)) : undefined,
			maxInflightPerKey: g.maxInflightPerKey ?? 1,
			dailyBudgetWei: g.dailyGasBudgetWei?.[String(chainId)] !== undefined ? BigInt(g.dailyGasBudgetWei[String(chainId)]!) : undefined,
			method: decision.method,
			args: decision.args,
		}
		return this.txm.send(send)
	}

	async fenceClTicket(client: string, p: { ticketRef: string; paymentKey: string; requestFingerprint: string; proofVersion?: string }) {
		if (this.policy.client(client)?.allowClTicketFence !== true) throw new SignerError(ErrorCode.UNAUTHORIZED, 'CL ticket fence capability not granted')
		if (p.proofVersion === undefined) return this.txm.fenceClTicket(client, p.ticketRef, p.paymentKey, p.requestFingerprint)
		if (p.proofVersion !== CL_OBSERVATION_VERSION) throw new SignerError(ErrorCode.METHOD_NOT_FOUND, 'CL observation version is unsupported')
		if (Object.keys(p).sort().join() !== 'paymentKey,proofVersion,requestFingerprint,ticketRef' ||
			typeof p.ticketRef !== 'string' || p.ticketRef.length > 200 || !/^claim:intent:[0-9a-f]{16}(?:\.r[1-9][0-9]*)?$/.test(p.ticketRef) ||
			typeof p.paymentKey !== 'string' || !/^vdr-settle:0x[0-9a-f]{64}$/.test(p.paymentKey) ||
			typeof p.requestFingerprint !== 'string' || !/^0x[0-9a-f]{64}$/.test(p.requestFingerprint)) {
			throw new SignerError(ErrorCode.INVALID_PARAMS, 'invalid versioned CL observation identity')
		}
		const observed = await this.txm.fenceClTicket(client, p.ticketRef, p.paymentKey, p.requestFingerprint, false)
		let status: typeof observed.status | 'ADMITTED_WAITING' | 'PREFLIGHT_RETRY' | 'GAS_CAP_CLOSED' = observed.status
		if (status === 'UNKNOWN' && this.config.clSignerPool?.client === client) {
			this.txm.getTrustedTransaction(client, p.paymentKey)
			status = this.clAdmission?.waiting({ client, paymentKey: p.paymentKey, fingerprint: p.requestFingerprint }) ?? 'UNKNOWN'
		}
		return { ...observed, status, proofVersion: CL_OBSERVATION_VERSION }
	}

	private async postSignBalanceCheck(address: string): Promise<void> {
		try {
			await this.gasKeeper.afterSuccessfulSignature(address)
		} catch (e) {
			// The signature is already complete; a follow-up RPC failure cannot revoke it.
			process.stderr.write(`[signer] post-sign check unavailable for ${address}\n`)
		}
	}

	/** Sign-only: the caller owns nonce and fees. Needs allowSignOnly in policy. */
	async signTransaction(client: string, txReq: Record<string, unknown>): Promise<string> {
		this.requireUnlocked()
		const from = String(txReq.from ?? '')
		const info = isAddress(from) ? this.keyring.info(from) : undefined
		if (!info || info.role !== 'array' || !info.array) throw denied('from is not a key array address')
		if (this.clPool?.managesArray(info.array)) throw denied('CL wallet pool only signs admitted settlement transactions')
		const tx = Transaction.from({ ...(txReq as object), from: undefined } as never)
		const chainId = Number(tx.chainId)
		if (isClSettlement(tx.data) || isLegacyLabSettlement(chainId, tx.to ?? '', tx.data)) throw denied('CL settlement requires durable admission')
		const g = this.policy.grant(client, info.array, chainId)
		if (!g.allowSignOnly) throw denied('sign-only transactions are not enabled for this array')
		if (!this.activeAddresses(info.array).includes(getAddress(from))) throw denied('key array retired')
		this.policy.checkCall(
			{ client, array: info.array, chainId, to: tx.to ?? '', data: tx.data, value: tx.value, gasLimit: tx.gasLimit },
			{ denied: this.denied, registry: this.registrySet() },
		)
		this.takeRate(client, info.array, g.rate)
		const raw = this.keyring.signTransaction(from, tx)
		this.audit.write({ event: 'sign.tx', client, array: info.array, chainId, from, to: tx.to, nonce: tx.nonce, hash: Transaction.from(raw).hash })
		await this.postSignBalanceCheck(from)
		return raw
	}

	async signTypedData(client: string, address: string, typed: { domain: Record<string, unknown>; types: Record<string, TypedDataField[]>; primaryType?: string; message: Record<string, unknown> }): Promise<string> {
		this.requireUnlocked()
		const info = isAddress(address) ? this.keyring.info(address) : undefined
		if (!info || info.role !== 'array' || !info.array) throw denied('address is not a key array address')
		if (this.clPool?.managesArray(info.array)) throw denied('CL wallet pool only signs admitted settlement transactions')
		if (!this.activeAddresses(info.array).includes(getAddress(address))) throw denied('key array retired')
		const types = { ...typed.types }
		delete (types as Record<string, unknown>).EIP712Domain
		let derived: string
		try {
			derived = TypedDataEncoder.getPrimaryType(types)
		} catch {
			this.audit.write({ event: 'deny', client, array: info.array, reason: 'typed data types do not define a single root' })
			throw denied('typed data types do not define a single root')
		}
		if (typed.primaryType !== undefined && typed.primaryType !== derived) {
			this.audit.write({ event: 'deny', client, array: info.array, primaryType: typed.primaryType, reason: 'primaryType does not match the type definition' })
			throw denied('primaryType does not match the type definition')
		}
		let g
		try {
			g = this.policy.checkTypedData(client, info.array, typed.domain, types, derived, typed.message)
		} catch (e) {
			this.audit.write({ event: 'deny', client, array: info.array, primaryType: derived, reason: (e as Error).message })
			throw e
		}
		const binding = resolveTypedDataNonce(address, typed.domain, derived, typed.message)
		if (!binding) {
			this.audit.write({ event: 'deny', client, array: info.array, primaryType: derived, reason: 'typed data nonce namespace is not verified' })
			throw denied('typed data nonce namespace is not verified for this schema')
		}
		const reserved = this.typedDataReplay.reserve(binding)
		if (reserved.mode === 'replay') {
			this.audit.write({ event: 'sign.typed.replay', client, array: info.array, address, primaryType: derived, verifyingContract: typed.domain.verifyingContract, chainId: typed.domain.chainId })
			return reserved.signature
		}
		if (reserved.mode === 'wait') {
			const sig = await reserved.promise
			this.audit.write({ event: 'sign.typed.replay', client, array: info.array, address, primaryType: derived, verifyingContract: typed.domain.verifyingContract, chainId: typed.domain.chainId })
			return sig
		}
		try {
			this.takeRate(client, info.array, g.rate)
			const sig = this.keyring.signTypedData(address, typed.domain, types, typed.message)
			this.typedDataReplay.commit(binding, reserved.token, sig)
			reserved.resolve(sig)
			this.audit.write({ event: 'sign.typed', client, array: info.array, address, primaryType: derived, verifyingContract: typed.domain.verifyingContract, chainId: typed.domain.chainId })
			await this.postSignBalanceCheck(address)
			return sig
		} catch (e) {
			this.typedDataReplay.abort(binding.id, reserved.token)
			reserved.reject(e)
			throw e
		}
	}

	async personalSign(client: string, message: string, address: string): Promise<string> {
		this.requireUnlocked()
		const info = isAddress(address) ? this.keyring.info(address) : undefined
		if (!info || info.role !== 'array' || !info.array) throw denied('address is not a key array address')
		if (this.clPool?.managesArray(info.array)) throw denied('CL wallet pool only signs admitted settlement transactions')
		const g = this.policy.grant(client, info.array)
		if (!g.allowPersonalSign) throw denied('personal_sign is not enabled for this array')
		this.takeRate(client, info.array, g.rate)
		const sig = this.keyring.signMessage(address, message.startsWith('0x') ? Buffer.from(message.slice(2), 'hex') : message)
		this.audit.write({ event: 'sign.message', client, array: info.array, address })
		await this.postSignBalanceCheck(address)
		return sig
	}

	getTransaction(client: string, q: { idempotencyKey?: string; hash?: string }): Partial<TxRecord> | null {
		const r = this.txm.get({ ...q, client })
		if (!r || r.client !== client) return null
		const { raw: _raw, data: _data, ...rest } = r
		return rest
	}
}
