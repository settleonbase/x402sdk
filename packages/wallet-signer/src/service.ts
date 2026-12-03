import { CL_SCOPE, ClScopeStop, type ScopeLease, type ScopeWork } from './clScopeStop'
import { getProtectedRewardLibApproval, newRewardLibInstance, PM_REWARD_LIB_FROM } from './pmRewardLibCreate'
import { runPmGrantAdmin, reconcilePmGrant, PM_GRANT_CHAIN_ID, PM_GRANT_CLIENT, type PmGrantDeps } from './pmGrantAdmin'
import { join } from 'node:path'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { Transaction, TypedDataEncoder, getAddress, isAddress, type TypedDataField } from 'ethers'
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
import { TxManager, type SendResult, type TxRecord } from './txManager'
import { TypedDataReplayLog, resolveTypedDataNonce } from './typedDataReplay'
import { openVault, readVaultFile } from './vault'

export type ServiceState = 'locked' | 'unlocked' | 'registry_mismatch'

export type SendParams = {
	keyArray: string
	chainId: number
	from?: string
	to: string
	data: string
	value?: string
	gasLimit?: string
	idempotencyKey?: string
}

export const VERSION = '0.1.0'

export class SignerService {
	private readonly rewardLibInstance = newRewardLibInstance()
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
	private readonly p: ReturnType<typeof paths>
	private readonly clStop: ClScopeStop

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
		this.clStop = new ClScopeStop(config.dataDir, config.clScopeStop === true)
		this.txm = new TxManager(config.chains, this.keyring, this.audit, this.alerter, this.p.journal, config.keyWaitMs, this.clStop, {
			archive: join(config.dataDir, 'vdr-rewardlib-create.signed'),
		})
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
		this.alerter.send('warn', 'locked', 'wallet-signer started LOCKED; run wsctl unlock')
	}

	stop(): void {
		this.txm.stop()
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

	async unlock(password: string, assertBeforeLoad?: () => void): Promise<Record<string, unknown>> {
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
		let hd: HdRoot
		try {
			assertBeforeLoad?.()
			hd = HdRoot.fromEntropy(opened.entropy)
		} finally { opened.entropy.fill(0) }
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
		this.operatorUnlockRevision++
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

	listArrays(): unknown {
		return (this.registry?.arrays ?? []).map((a) => ({ ...a }))
	}

	arrayAdd(name: string, count: number, chains: number[]): unknown {
		const { hd, reg } = this.mutable()
		const body = addArray(bodyOf(reg), hd, name, count, chains)
		return this.commitRegistry(body, 'array.add', name)
	}

	arrayGrow(name: string, count: number): unknown {
		const { hd, reg } = this.mutable()
		return this.commitRegistry(growArray(bodyOf(reg), hd, name, count), 'array.grow', name)
	}

	arrayRotate(name: string): unknown {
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

	pmRewardLibStatus(): Record<string, unknown> {
		const configured = this.config.pmRewardLibCreate === true
		const authorityAvailable = this.config.clScopeStop === true
		const blockedReason = !configured ? 'disabled' : !authorityAvailable ? 'continuous_cl_quiescence_unavailable' : undefined
		return { ...this.txm.rewardLibStatus(), enabled: configured && authorityAvailable, instance: this.rewardLibInstance,
			...(blockedReason ? { blockedReason } : {}) }
	}

	/** The durable CL stop controller consults this while still holding its exclusive lease. */
	pmRewardLibStopReleaseBlocked(): boolean {
		return this.txm.rewardLibBlocksClStopRelease()
	}

	async pmRewardLibSign(): Promise<Record<string, unknown>> {
		if (this.config.pmRewardLibCreate !== true) throw denied('RewardLib creation is disabled')
		if (this.config.clScopeStop !== true) throw denied('continuous CL quiescence is unavailable for RewardLib signing')
		const status = this.txm.rewardLibStatus()
		if (status.stage !== 'unattempted' && !this.txm.rewardLibMayRecoverReceipt()) return status
		const approval = getProtectedRewardLibApproval(this.rewardLibInstance)
		const consumed = await this.withAcquiredClStop(approval.stopGeneration, async (lease) => {
			const recheck = () => {
				lease.assertCurrent()
				const reg = this.requireUnlocked()
				if (getAddress(reg.pm) !== PM_REWARD_LIB_FROM || this.keyring.info(PM_REWARD_LIB_FROM)?.role !== 'pm') {
					throw denied('fixed RewardLib PM account is unavailable')
				}
				if (getProtectedRewardLibApproval(this.rewardLibInstance).fileSha256 !== approval.fileSha256) {
					throw denied('trusted RewardLib approval changed during preflight')
				}
			}
			try {
				recheck()
				const result = await this.txm.signRewardLib(approval, recheck)
				if (result.stage === 'unknown' && !this.txm.rewardLibHasDurableIntent()) {
					throw denied('RewardLib outcome has no confirmed durable signing intent')
				}
				return { result }
			} catch (failure) {
				// A proved pre-key refusal can finish this consumer intent. A durable
				// specialist intent carries its own release block and exact-raw recovery.
				// With neither proof, leave the general scope consumer intent unfinished.
				if (this.txm.rewardLibStatus().stage === 'unattempted' || this.txm.rewardLibHasDurableIntent()) return { failure }
				throw failure
			}
		})
		if ('failure' in consumed) throw consumed.failure
		return consumed.result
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

	async sendTransaction(client: string, p: SendParams): Promise<SendResult> {
		this.requireUnlocked()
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
		return this.txm.send({
			client,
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
		})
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
		const tx = Transaction.from({ ...(txReq as object), from: undefined } as never)
		const chainId = Number(tx.chainId)
		const g = this.policy.grant(client, info.array, chainId)
		if (!g.allowSignOnly) throw denied('sign-only transactions are not enabled for this array')
		if (!this.activeAddresses(info.array).includes(getAddress(from))) throw denied('key array retired')
		this.policy.checkCall(
			{ client, array: info.array, chainId, to: tx.to ?? '', data: tx.data, value: tx.value, gasLimit: tx.gasLimit },
			{ denied: this.denied, registry: this.registrySet() },
		)
		return this.withClSign(client, info.array, chainId, async (work) => {
			this.takeRate(client, info.array!, g.rate)
			const sign = () => this.keyring.signTransaction(from, tx)
			const raw = work ? await work.effect('sign-only:' + tx.unsignedHash + ':' + from, sign) : sign()
			this.audit.write({ event: 'sign.tx', client, array: info.array, chainId, from, to: tx.to, nonce: tx.nonce, hash: Transaction.from(raw).hash })
			await this.postSignBalanceCheck(from)
			return raw
		})
	}

	async signTypedData(client: string, address: string, typed: { domain: Record<string, unknown>; types: Record<string, TypedDataField[]>; primaryType?: string; message: Record<string, unknown> }): Promise<string> {
		this.requireUnlocked()
		const info = isAddress(address) ? this.keyring.info(address) : undefined
		if (!info || info.role !== 'array' || !info.array) throw denied('address is not a key array address')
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
		return this.withClSign(client, info.array, Number(typed.domain.chainId), async (work) => {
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
				this.takeRate(client, info.array!, g.rate)
				const sign = () => {
					const result = this.keyring.signTypedData(address, typed.domain, types, typed.message)
					this.typedDataReplay.commit(binding, reserved.token, result)
					return result
				}
				const sig = work ? await work.effect('typed:' + binding.id, sign) : sign()
				reserved.resolve(sig)
				this.audit.write({ event: 'sign.typed', client, array: info.array, address, primaryType: derived, verifyingContract: typed.domain.verifyingContract, chainId: typed.domain.chainId })
				await this.postSignBalanceCheck(address)
				return sig
			} catch (e) {
				this.typedDataReplay.abort(binding.id, reserved.token)
				reserved.reject(e)
				throw e
			}
		})
	}

	async personalSign(client: string, message: string, address: string): Promise<string> {
		this.requireUnlocked()
		const info = isAddress(address) ? this.keyring.info(address) : undefined
		if (!info || info.role !== 'array' || !info.array) throw denied('address is not a key array address')
		const g = this.policy.grant(client, info.array)
		if (!g.allowPersonalSign) throw denied('personal_sign is not enabled for this array')
		return this.withClSign(client, info.array, undefined, async (work) => {
			this.takeRate(client, info.array!, g.rate)
			const sign = () => this.keyring.signMessage(address, message.startsWith('0x') ? Buffer.from(message.slice(2), 'hex') : message)
			const sig = work ? await work.effect('personal:' + canonicalHash({ address, message }), sign) : sign()
			this.audit.write({ event: 'sign.message', client, array: info.array, address })
			await this.postSignBalanceCheck(address)
			return sig
		})
	}

	private requireClScopeStop(): ClScopeStop {
		if (!this.config.clScopeStop) throw denied('CL scope stop control is not enabled')
		return this.clStop
	}

	clScopeStopStatus() { return this.requireClScopeStop().status(() => this.txm.clScopeCoverage()) }
	requestClScopeStop() { return this.requireClScopeStop().request(() => this.txm.clScopeCoverage()) }
	releaseClScopeStop(generation: string) {
		return this.requireClScopeStop().release(generation, async () => {
			const evidence = await this.txm.clScopeCoverage()
			return { ...evidence, unknown: evidence.unknown + (this.pmRewardLibStopReleaseBlocked() ? 1 : 0) }
		})
	}

	withAcquiredClStop<T>(generation: string, run: (lease: ScopeLease) => Promise<T>): Promise<T> {
		return this.requireClScopeStop().withAcquired(generation, () => this.txm.clScopeCoverage(), run)
	}

	private operatorUnlockRevision = 0

	async operatorUnlockGeneration(): Promise<string | null> {
		if (!this.registry || this.state !== 'locked') return null
		const status = await this.clScopeStopStatus()
		return status.phase === 'acquired' && status.coverage?.unknown === 0 ? status.generation : null
	}

	async unlockForOperator(password: string, generation: string, operation: string): Promise<'UNLOCKED' | 'DENIED' | 'UNAVAILABLE' | 'UNKNOWN' | 'ALREADY'> {
		let entered = false
		let outcome: 'UNLOCKED' | 'DENIED' | 'UNAVAILABLE' | 'UNKNOWN' | 'ALREADY' = 'UNAVAILABLE'
		try {
			outcome = await this.requireClScopeStop().withHeldForOperatorUnlock(generation, () => this.txm.clScopeCoverage(), async ({ assertCurrent }) => {
				const revision = this.operatorUnlockRevision
				if (!this.registry) return 'UNAVAILABLE'
				if (this.state === 'unlocked') return 'ALREADY'
				if (this.state !== 'locked') return 'UNAVAILABLE'
				assertCurrent()
				entered = true
				try {
					const result = await this.unlock(password, () => {
						assertCurrent()
						if (this.operatorUnlockRevision !== revision || this.state !== 'locked') {
							throw new SignerError(ErrorCode.POLICY_DENIED, 'vault state changed')
						}
					})
					assertCurrent()
					return result.already === true ? 'ALREADY' : 'UNLOCKED'
				} catch (error) {
					if (error instanceof SignerError && (error.code === ErrorCode.UNAUTHORIZED || error.code === ErrorCode.RATE_LIMITED)) return 'DENIED'
					return 'UNKNOWN'
				}
			})
		} catch { outcome = entered ? 'UNKNOWN' : 'UNAVAILABLE' }
		try { this.audit.write({ event: 'unlock.operator.result', operation, generation, outcome }) }
		catch { return entered ? 'UNKNOWN' : 'UNAVAILABLE' }
		return outcome
	}

	/** Hold signature delivery to the requesting socket in the same admission generation. */
	clRpcAdmissionGeneration(): string | null {
		return this.clStop.admissionGeneration()
	}

	withClRpcDelivery<T>(client: string, method: string, params: unknown, generation: string | null, run: (work?: ScopeWork) => Promise<T>): Promise<T> {
		const first = Array.isArray(params) ? params[0] : params
		const fields = first && typeof first === 'object' ? first as { from?: string; keyArray?: string; chainId?: unknown } : undefined
		const address = method === 'personal_sign' && Array.isArray(params) ? params[1] : method === 'eth_signTypedData_v4' ? first : fields?.from
		const array = method === 'signer_sendTransaction' ? fields?.keyArray :
			typeof address === 'string' && isAddress(address) ? this.keyring.info(address)?.array : undefined
		if (client !== CL_SCOPE.client && array !== CL_SCOPE.array) return run()
		const chainId = method === 'signer_sendTransaction' || method === 'eth_signTransaction' ? Number(fields?.chainId) : undefined
		return this.clStop.withWork({ client, array, chainId }, run, generation)
	}

	private withClSign<T>(client: string, array: string, chainId: number | undefined, run: (work?: ScopeWork) => Promise<T>): Promise<T> {
		return this.clStop?.withWork({ client, array, chainId }, run) ?? run()
	}

	getTransaction(client: string, q: { idempotencyKey?: string; hash?: string }): Partial<TxRecord> | null {
		const r = this.txm.get({ ...q, client })
		if (!r || r.client !== client) return null
		const { raw: _raw, data: _data, ...rest } = r
		return rest
	}
}
