import { CL_SCOPE, ClScopeStop, type ScopeLease, type ScopeWork } from './clScopeStop'

import type { GuardedClIngress, VerifiedClRequest } from './clPaymentIngress'

import {
	getProtectedRewardLibApproval, newRewardLibInstance, PM_REWARD_LIB_FROM, PM_REWARD_LIB_OPERATION,
	PM_VDR_IMPLEMENTATION_OPERATION, type FixedPmOperation,
} from './pmRewardLibCreate'
import { PM_VDR_UPGRADE_OPERATION } from './pmVdrUpgrade'
import { runPmGrantAdmin, runRegisteredPmGrantAdmin, reconcilePmGrant, grantedAdminTarget, PM_GRANT_CHAIN_ID, PM_GRANT_CLIENT, PM_GRANT_SELECTOR, PM_GRANT_VDR, type DerivedEnrollmentFact, type DerivedTargetFacts, type PmGrantDeps } from './pmGrantAdmin'
import { basename, dirname, join } from 'node:path'
import { existsSync, readFileSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { FunctionFragment, Interface, Transaction, TypedDataEncoder, getAddress, isAddress, keccak256, type TypedDataField } from 'ethers'
import { DefaultAlerter, type Alerter } from './alerts'
import { AuditLog } from './audit'
import { canonicalHash } from './canonical'
import { paths, type Config } from './config'
import { ErrorCode, SignerError, denied } from './errors'
import { CL_CLUSTER_CHAIN_ID, clusterTopUpNeeded, GasKeeper, normalizeKeeperState } from './gasKeeper'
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
	bodyOf,
	emptyRegistry,
	loadRegistry,
	saveRegistry,
	signRegistry,
	verifyRegistry,
	type RegistryFile,
} from './registry'
import { WalletAllocator } from './walletAllocation'
import { TxManager, verifiedClWithdrawGasRefusal, type SendRequest, type SendResult, type TxRecord, type VerifiedClWithdrawGasRefusal } from './txManager'
import { TypedDataReplayLog, resolveTypedDataNonce } from './typedDataReplay'
import { openVault, readVaultFile } from './vault'

import { assertClaimStopActive, holdClaimIntake, openClaimStopObservation, type ClaimStopObservationLease } from './claimStopObservation'
import { ClSignerPool, parseNewAdminArgs, type ClLaneReadiness } from './clSignerPool'
import { ClReplenisher } from './clReplenisher'
import { ClGasStandbyGate, clGasRequestIdOf } from './clGasStandby'
import { WalletCluster, type ClusterGas, type ClusterLease } from './walletCluster'
import { CL_WITHDRAW_PENDING_MAX, CL_WITHDRAW_REFUSAL_MAX, CL_WITHDRAW_VERSION, classifyClWithdrawFailure, clWithdrawRequeues, clWithdrawStopIdentity, parseClWithdrawRequest, withdrawDenied } from './clWithdrawAdmission'
import { CL_PAYMENT_LINE, ClLineGate } from './clLineGate'

const CL_CHILD_ROLE_VIEW = new Interface([
	'function admins(address) view returns (bool)',
	'function redeemAdmins(address) view returns (bool)',
])

/** A settlement child prepared inside the job scope and ready for a cluster lease. */
type ClSendPlan = { request: SendRequest; limits: ReadonlyMap<string, bigint>; qualificationVersion: number; atCeiling?: boolean }

function matchesVerifiedClWithdrawRefusal(evidence: VerifiedClWithdrawGasRefusal, client: string, identity: ReturnType<typeof parseClWithdrawRequest>): boolean {
	return evidence.client === client && evidence.paymentKey === identity.key && evidence.requestFingerprint === identity.fingerprint &&
		evidence.rowCount === identity.rows.length && identity.rows.length > 1
}

/** Only a structured STOP observation proves the queue-wait condition; a generic POLICY_DENIED from an overridden or broken opener is reported. */
function isStructuredStopObservationFailure(error: unknown): boolean {
	if (!(error instanceof SignerError) || error.code !== ErrorCode.POLICY_DENIED || !error.data || typeof error.data !== 'object') return false
	return (error.data as { reason?: unknown; clFailureKind?: unknown }).reason === 'stop' &&
		(error.data as { clFailureKind?: unknown }).clFailureKind === 'STOP'
}
import { CL_CHAIN_ID, CL_GUARDED_SELECTOR, CL_JOB_VERSION, ClAdmission, ClAdmissionNoCommit, ClIntakeBlocked, clBatchPriceCapOk, clChildCalldata, clJobFingerprint, clJobSourceRows, clBatchMaxItems, clParentFailureReason, clGasLimitRefusal, CL_WITHDRAW_MAX_GAS_PRICE_GWEI, CL_WITHDRAW_MAX_ITEMS, clRouteShape, isClSettlement, isClWithdrawBatchCall, isGuardedClSettlement, isUnifiedClTarget, type ClJobCall, type ClJobChild, type ClReservation } from './clAdmission'
import { ClCompletionWaiters } from './clCompletionWaiters'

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

/** pm.fixedOps.retire arguments: exactly { action, operator, reason }. Anything else is INVALID_PARAMS. */
function parseFixedOpsRetireArgs(args: unknown): { action: 'preview' | 'apply'; operator: string; reason: string } {
	if (!args || typeof args !== 'object' || Array.isArray(args)) {
		throw new SignerError(ErrorCode.INVALID_PARAMS, 'pm.fixedOps.retire arguments must be an object')
	}
	const a = args as Record<string, unknown>
	if (Object.keys(a).sort().join(',') !== 'action,operator,reason') {
		throw new SignerError(ErrorCode.INVALID_PARAMS, 'pm.fixedOps.retire takes action, operator and reason only')
	}
	if (a.action !== 'preview' && a.action !== 'apply') throw new SignerError(ErrorCode.INVALID_PARAMS, 'action must be preview or apply')
	if (typeof a.operator !== 'string' || !/^[A-Za-z0-9_.:@-]{1,64}$/.test(a.operator)) {
		throw new SignerError(ErrorCode.INVALID_PARAMS, 'operator is invalid')
	}
	if (typeof a.reason !== 'string' || a.reason.length < 1 || a.reason.length > 200 || /[\u0000-\u001f\u007f]/.test(a.reason)) {
		throw new SignerError(ErrorCode.INVALID_PARAMS, 'reason is invalid')
	}
	return { action: a.action, operator: a.operator, reason: a.reason }
}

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
	private readonly clAdmission?: ClAdmission
	private readonly clPool?: ClSignerPool
	private clReplenisher?: ClReplenisher
	/** Opens the paired CL listeners after two usable wallets are confirmed. */
	private clListenerOpener?: () => void
	private clListenersOpened = false
	private clListenerGeneration = 0
	private clWorker?: ReturnType<typeof setInterval>
	private clWorkerCursor = 0
	private clDispatchStarted = false
	private clDispatchRunning = false
	private clDispatchPending = false
	private clDispatchQueued = false
	private clStopWatcher?: FSWatcher
	private clStopWatchRebuildTimer?: ReturnType<typeof setTimeout>
	private clStopFallbackTimer?: ReturnType<typeof setTimeout>
	private clStopWatchBackoffMs = 1_000
	private clStopWatchDegraded = false
	private clStopWatchDegradedReason?: string
	private clStopWatchLastDegradedReportAt?: number
	private clStopWatchGeneration = 0
	private readonly clStopBlockedJobs = new Set<string>()
	/** Unified CL payment line gate (protocol 49). Memory only: a new service is a process restart and holds nothing. */
	private readonly clLineGate = new ClLineGate()
	private readonly clActiveChildren = new Set<string>()
	private readonly clGasRefusalRecovery = new Set<string>()
	/** FIFO lease of settlement wallets. Completion is watched in the cluster, not inside the job scope. */
	private clCluster?: WalletCluster
	/**cl-withdraw-v1 requests not yet finished, by (client, key). Dedupes queued and sending requests; an entry leaves when its run ends. */
	/** Queued cl-withdraw-v1 requests by client and key. phase is 'signing' once a wallet is leased. */
	private readonly clWithdrawQueued = new Map<string, { fingerprint: string; phase: 'queued' | 'signing'; client: string; paymentKey: string }>()
	/**cl-withdraw-v1 requests waiting for a wallet (not yet leased). Intake answers QUEUE_FULL at CL_WITHDRAW_PENDING_MAX. */
	private clWithdrawPending = 0
	/** Admin-role reads are requested once per active member, only when a withdrawal needs a complete assessment. */
	private readonly clWithdrawAdminReads = new Set<string>()
	/**
	 * The PM address, cached at unlock. The cluster excludes it even while locked, so a wallet admitted across a lock cannot be the PM.
	 * It is a public address from the registry, and it is never cleared.
	 */
	private pmAddress?: string
	/** Cluster wallets waiting for their in-flight transactions to end. Woken by txManager events, not by a timer. */
	private readonly clCompletion = new ClCompletionWaiters((wallet) => this.txm.inflightCount(CL_CHAIN_ID, wallet))
	/** Last failure per withdraw key before a transaction record exists, shown as `refusal` on UNKNOWN. Bounded by CL_WITHDRAW_REFUSAL_MAX. */
	private readonly clWithdrawRefusals = new Map<string, { code: number; reason: string }>()
	private readonly clWithdrawLastFailures = new Map<string, { reason: string; at: number }>()
	private readonly p: ReturnType<typeof paths>
	private readonly clStop: ClScopeStop
	private readonly walletAllocator: WalletAllocator
	/**
	 * One random id per service start (128 bits from the crypto source). The daemon resends UNKNOWN requests only when this
	 * changes. Cluster membership changes do not change it; they are exposed separately as membershipVersion.
	 */
	readonly readinessEpoch: string = randomBytes(16).toString('hex')

	constructor(readonly config: Config, alerter?: Alerter, readonly guardedClIngress?: GuardedClIngress) {
		this.p = paths(config)
		this.walletAllocator = new WalletAllocator(this.p.registry,config.registryAllocation)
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
			implementationArchive: join(config.dataDir, 'vdr-implementation-create.signed'),
			upgradeArchive: join(config.dataDir, 'vdr-proxy-upgrade.signed'),
		})
		this.txm.setWalletOwnership(
			(array,address,recovery) => this.walletBelongsToLine(array,address,recovery),
			(array,address,sign) => this.withActiveArrayWallet(array,address,sign),
		)
		if (config.clAdmission) {
			try { this.clAdmission = new ClAdmission(config.dataDir, config.clAdmission) }
			catch (error) { this.audit.write({ event: 'cl.admission.unavailable', reason: (error as Error).message }) }
		}
		this.txm.setClAdmission(this.clAdmission, (request) => this.openClStop(request), config.clScopeStop === true)
		// Gate reopened: the cluster re-evaluates its FIFO at once (protocol 49: reopening resumes the queue).
		this.txm.setClLineGate(this.clLineGate, () => {
			this.clCluster?.wake()
			this.scheduleClDispatch()
		})
		this.txm.setClDailyBudgetResolver((record) => {
			const grant = this.policy.grant(record.client, record.array, record.chainId)
			const configured = grant.dailyGasBudgetWei?.[String(record.chainId)]
			return configured === undefined ? null : BigInt(configured)
		})
		const pool = config.clSignerPool
		if (pool) {
			const activeArray = () => {
				const arr = this.requireUnlocked().arrays.find((a) => a.name === pool.keyArray && a.status === 'active')
				if (!arr || !arr.chains.includes(CL_CHAIN_ID)) throw denied('CL signing wallet array is not available')
				return arr
			}
			// Pool and manual enrollment steps require the full live Claim STOP observation.
			const checkEnrollment = async () => {
				const lease = this.openClStop({
					client: 'cl-pool-redeem-admin', array: 'PM', chainId: CL_CHAIN_ID, to: pool.contract,
					idempotencyKey: 'cl-redeem-admin:' + CL_CHAIN_ID + ':' + pool.contract.toLowerCase() + ':stop-check',
					method: 'clPool.addRedeemAdmin',
				})
				try { await lease.recheck() }
				finally { lease.close() }
			}

			this.clPool = new ClSignerPool(pool, join(config.dataDir, 'cl-wallet-pool.jsonl'), {
				registry: activeArray,
				registryEvidence: () => {
					if (!this.registry) throw denied('CL registry evidence is unavailable')
					return this.registry
				},
				clJournalEvidence: () => this.txm.clJournalSenderAddresses(pool.client,pool.keyArray,CL_CHAIN_ID),
				pmGrantTargets: () => this.readPmGrantTargets(),
				pmGrantHistoryTargets: () => this.readPoolPmGrantHistoryTargets(),
				derive: (account, child) => this.mutable().hd.address(account,child),
				reserve: (account,position,legacyAddress) => this.clStop.withWork(CL_SCOPE, async (work) => {
					if (!work) throw denied('CL wallet occupation requires the live stop scope')
					await checkEnrollment()
					const { hd } = this.mutable()
					const requestId = 'cl:'+account+':'+position
					const safeChildren = legacyAddress === undefined ? await this.findSafeChildren(account,hd) : undefined
					const issued = this.walletAllocator.reserve(requestId,{operation:'cl',name:pool.keyArray,account,position,...(legacyAddress === undefined ? {} : { legacyAddress })},hd,this.keyring,safeChildren)
					this.applyRegistry(issued.file,'cl.pool.reserve',pool.keyArray)
					return { requestId,...issued.result.members[0]! }
				}),
				confirm: ({ account,index,child,address,requestId }) => {
					const { hd } = this.mutable()
					if (requestId === undefined || child === undefined) throw denied('CL grant lacks a signed wallet occupation')
					this.walletAllocator.confirm(requestId,{name:pool.keyArray,account,position:index,child,address},hd,this.keyring)
				},
				activate: ({ account,index,child,address,requestId }) => this.clStop.withWork(CL_SCOPE, async (work) => {
					if (!work) throw denied('CL wallet activation requires the live stop scope')
					await checkEnrollment()
					const { hd } = this.mutable()
					if (requestId === undefined || child === undefined) throw denied('legacy CL wallet occupation must be corroborated before activation')
					const activated = this.walletAllocator.activate(requestId,{name:pool.keyArray,account,position:index,child,address},hd,this.keyring)
					this.applyRegistry(activated.file,'cl.pool.activate',pool.keyArray)
				}),
				provider: () => this.txm.provider(CL_CHAIN_ID),
				pm: () => {
					const pm = getAddress(this.requireUnlocked().pm)
					if (this.keyring.info(pm)?.role !== 'pm') throw denied('CL wallet pool PM key is not present')
					return pm
				},
				getGrant: (client, key) => this.txm.getTrustedTransaction(client, key),
				sendGrant: (request) => this.txm.send(request),
				signQueue: () => this.signQueueDepth(),
				// addAdmin for a registered derived target, through the PM grant path. The facts are the pool's enrollment row and local keyring
				// facts only; no chain read here, and the grant path keeps its own checks.
				grantAdmin: async (address, enrollment) => {
					const result = await runRegisteredPmGrantAdmin(this.pmGrantDeps(), address, () => ({
						enrollment,
						deriveAddress: (account, child) => this.mutable().hd.address(account, child),
						keyRole: (addr) => this.keyring.info(addr)?.role,
						inPoolArray: (addr) => this.keyring.info(addr)?.array === pool.keyArray,
					}))
					return { hash: result.hash, status: result.status }
				},
				// The gas keeper's cluster top-up. It resolves once the wallet holds at least the cluster threshold.
				fund: (address) => this.gasKeeper.holdClusterWallet(address),
				// The amount an open top-up row would be reused for, so the preview shows the amount the keeper transfers (no chain read).
				fundOpenAmountWei: (address) => this.gasKeeper.openTopupAmountWei(address),
				// Admission of an ACTIVE wallet, the way a grant admits it. It reads the redeem role once and tops up before queueing.
				onActive: (address) => this.admitClWallet(address),
				onFactLaneReady: (lane) => this.onClLaneReady(lane),
				onFactsChanged: () => {
					this.clCluster?.wake()
					this.scheduleClDispatch()
				},
				checkEnrollment,
				canManage: () => {
					// isListening is intentionally not required: cold-start defers CL listeners until minWallets.
					// Payment dispatch still gates on isListening separately.
					if (!this.guardedClIngress || !this.clAdmission || this.state !== 'unlocked' || this.config.claimStopObservation?.client !== pool.client ||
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
			this.clReplenisher = new ClReplenisher({
				pool: this.clPool,
				checkEnrollment,
				pmLockActive: () => this.txm.fixedPmLockActive(PM_REWARD_LIB_FROM),
				retryFundPending: () => this.gasKeeper.retryClusterHoldsNow(),
				openClListeners: () => this.openClListeners(),
				isClListenersReady: () => this.clListenersOpened,
				reconcilePending: () => this.reconcileClPendingGrants(),
				audit: (event) => this.audit.write(event as never),
				alert: (level, code, message) => this.alerter.send(level, code, message),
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
		// CL cluster wallets are the ACTIVE members of the CL pool array. Their top-up is separate from the Lab post-sign path.
		// Every Gas read of a cluster wallet, at its signing read and at its admission, feeds the pool's recorded balance. The pool reads nothing per request.
		// The cluster top-up switch gates every cluster top-up attempt (the switch is clSignerPool.clusterTopUp). Off means no
		// wallet is funded from the PM. The switch is independent of gasKeeper.enabled and starts no timer.
		if (config.clSignerPool) this.gasKeeper.enableClusterGas(config.clSignerPool.keyArray, (address, balance) => {
			this.clPool?.noteBalance(address, balance)
			this.clCluster?.unpark?.(address)
			this.clCluster?.wake()
			this.scheduleClDispatch()
			// A completed keeper read may settle a funding fact; this lifecycle wakeup is never coalesced.
			this.clReplenisher?.kick('fund-settled')
		}, config.clSignerPool.clusterTopUp === true)
		// The payment path reports each balance its signing read finds, before the signature. A cluster member's top-up is requested unawaited there.
		this.txm.setBalanceObserver((chainId, from, balanceWei) => this.observeSigningBalance(chainId, from, balanceWei))
		// A PM grant mined on chain admits its wallet at once, as an unlock would. Memory-only listener: no timer, no chain read here.
		// Both events are memory-only: a terminal save, or a pre-signature release, may end a cluster wallet's in-flight transactions.
		this.txm.onTerminal((rec) => {
			this.onPmGrantTerminal(rec)
			this.clCompletion.notify()
			this.clCluster?.wake()
			this.scheduleClDispatch()
		})
		this.txm.onInflightRelease(() => {
			this.clCompletion.notify()
			this.clCluster?.wake()
			this.scheduleClDispatch()
		})
		this.txm.setPostSignHook(async (_client, address, internal) => {
			// A cluster member is not read after its signature: its balance was recorded at the signing read.
			if (!internal && !this.isClusterMember(address)) await this.postSignBalanceCheck(address)
		})
		this.audit.write({ event: 'service.start', version: VERSION, policyHash: this.policy.hash })
	}

	start(): void {
		// Poll receipts only. Rebroadcast and the gas keeper stay off until unlock().
		this.txm.start()
		this.clLineGate.invalidateInFlight(Date.now())
		if (this.guardedClIngress) this.clPool?.start()
		if (this.guardedClIngress && this.clPool && this.clAdmission && !this.clDispatchStarted) {
			this.clCluster ??= this.createClCluster(this.clPool)
			this.clDispatchStarted = true
			this.startClStopWatcher()
			this.scheduleClDispatch()
		}
		this.alerter.send('warn', 'locked', 'wallet-signer started LOCKED; run wsctl unlock')
	}

	stop(): void {
		this.txm.stop()
		// Lifecycle reset (protocol 49): in-flight rechecks are discarded and the next one is a minute away. Held faults stay held.
		this.clLineGate.invalidateInFlight(Date.now())
		this.clPool?.stop()
		this.clDispatchStarted = false
		this.clDispatchPending = false
		this.clDispatchQueued = false
		this.clStopWatchGeneration++
		if (this.clStopWatchRebuildTimer) clearTimeout(this.clStopWatchRebuildTimer)
		this.clStopWatchRebuildTimer = undefined
		this.clearClStopFallbackTimer()
		this.clStopBlockedJobs.clear()
		this.clStopWatchBackoffMs = 1_000
		this.clStopWatchDegraded = false
		this.clStopWatchDegradedReason = undefined
		this.clStopWatchLastDegradedReportAt = undefined
		const stopWatcher = this.clStopWatcher
		this.clStopWatcher = undefined
		stopWatcher?.close()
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
		if (!reg && this.config.registryAllocation) {
			hd.wipe()
			throw denied('wallet allocation requires the original signed registry')
		}
		this.keyring.load(hd, reg)
		if (!reg) {
			reg = signRegistry(this.keyring, emptyRegistry(this.keyring.pmAddress, this.keyring.attestorAddress))
			saveRegistry(this.p.registry, reg)
			this.registry = reg
		}
		reg = this.walletAllocator.initialize(hd)
		this.keyring.load(hd,reg)
		this.registry = reg
		this.hd = hd
		this.pmAddress = getAddress(reg.pm)
		this.state = 'unlocked'
		this.clListenerGeneration++
		this.clLineGate.invalidateInFlight(Date.now())
		this.failedUnlocks = 0
		this.nextUnlockAt = 0
		this.audit.write({ event: 'unlock.ok', pm: reg.pm, registryHash: canonicalHash(reg) })
		this.alerter.send('info', 'unlocked', `wallet-signer unlocked (PM ${reg.pm})`)
		if (this.config.gasKeeper.enabled) this.gasKeeper.start()
		// Unlock is a one-time event for the cluster: each member is read once and held top-ups get one attempt.
		this.syncClWallets()
		const activeSigningLines = reg.arrays.filter((array) => array.status === 'active' && array.name !== 'PM')
		for (const array of activeSigningLines) {
			if (this.clPool?.managesArray(array.name)) continue
			this.audit.write({ event: 'line.minWallets:not-configured', array: array.name })
		}
		this.clReplenisher?.start()
		this.scheduleClDispatch()
		return this.fingerprint()
	}

	lock(reason = 'admin'): void {
		this.clListenerGeneration++
		this.clReplenisher?.stop()
		this.gasKeeper.stop()
		this.keyring.wipe()
		this.clPool?.clearQualificationCache?.()
		this.clWithdrawAdminReads.clear()
		this.hd?.wipe()
		this.hd = null
		if (this.state === 'unlocked') this.state = 'locked'
		this.clLineGate.invalidateInFlight(Date.now())
		this.audit.write({ event: 'lock', reason })
	}

	fingerprint(): Record<string, unknown> {
		return { pm: this.registry?.pm, attestor: this.registry?.attestor, registryHash: this.registry ? canonicalHash(this.registry) : null }
	}

	clPoolStatus(): unknown { return this.clPool?.status() ?? { enabled: false } }

	/**
	 * Local readiness and cluster status: per-role readiness of the active CL wallets, the per-start readiness epoch, the cluster
	 * membershipVersion and queue counts, and the signer pool expansion status (mode, state and cooldown). Read-only; served on the Unix socket by getClReadiness.
	 */
	clReadinessStatus(): unknown {
		const pool = this.clPool
		if (!pool) return { enabled: false }
		// Locked: the pool reads its registry, which is refused while locked. The answer is then not ready, carries the reason `locked`,
		// and reads no pool state, so the locked answer never throws. The expansion block is null, since it also needs the registry.
		const locked = this.state !== 'unlocked'
		const readiness = locked ? { withdrawReady: false, fullyReady: false, wallets: [] } : pool.readiness()
		const cluster = this.clCluster?.status()
		// Hard public blockers invalidate all lanes; recovery/non-blocking explanations inform without blocking already-qualified healthy wallets.
		const hardBlockers: string[] = []
		if (locked) hardBlockers.push('locked')
		if (this.config.clSignerPool?.clusterTopUp !== true) hardBlockers.push('cluster-topup-disabled')
		if (this.config.clWithdrawBatch !== true) hardBlockers.push('withdraw-batch-disabled')
		if (this.config.clScopeStop !== true) hardBlockers.push('scope-stop-disabled')
		if (!this.clPolicyShape().batch) hardBlockers.push('batch-policy-not-canonical')
		if (cluster === undefined) hardBlockers.push('cluster-not-started')
		// Protocol 49: a held payment line adds reason 'line' (withdrawReady and fullyReady already require no hard blockers). No top-level field.
		hardBlockers.push(...this.clLineGate.readinessReasons(CL_PAYMENT_LINE))
		const replenish = this.clReplenisher?.status()
		if (this.guardedClIngress && !this.clListenersOpened) hardBlockers.push('cl-listeners-deferred')
		if (replenish?.waitReason === 'registry-rollback-detected') hardBlockers.push('registry-rollback-detected')
		if (replenish?.state === 'blocked' && replenish.waitReason === 'authorization-scope') {
			hardBlockers.push('replenish-blocked:authorization-scope')
		}

		const reasons: string[] = [...hardBlockers]
		const pushReason = (reason: string) => { if (!reasons.includes(reason)) reasons.push(reason) }
		const ingressGateClosed = this.guardedClIngress ? !this.clListenersOpened : !replenish?.readyLocked
		const diagnostics = locked ? [] : pool.walletFactDiagnostics()
		const hasUnknownOrFailed = diagnostics.some((row) => row.unknown.length > 0 || row.failures.length > 0)
		if (replenish && (ingressGateClosed || !readiness.withdrawReady || !readiness.fullyReady || hasUnknownOrFailed)) {
			if (replenish.state === 'replenishing' || replenish.state === 'checking') pushReason('replenishing')
			else if (replenish.state === 'blocked') pushReason(`replenish-blocked:${replenish.waitReason ?? 'unknown'}`)
			else if (replenish.state === 'waiting') pushReason(`replenish-waiting:${replenish.waitReason ?? 'unknown'}`)
		}
		if (!locked && (hasUnknownOrFailed || !readiness.withdrawReady)) {
			if (pool.hasInFlightHydration()) pushReason('replenishing')
			else if (hasUnknownOrFailed) pushReason('replenish-waiting:admin-read')
			else if (!readiness.withdrawReady && reasons.length === 0) pushReason('replenish-blocked:redeem-admin-missing')
		}
		if (replenish?.waitReason === 'registry-rollback-detected') pushReason('registry-rollback-detected')
		return {
			wallets: readiness.wallets,
			withdrawReady: readiness.withdrawReady && hardBlockers.length === 0,
			fullyReady: readiness.fullyReady && hardBlockers.length === 0 && replenish?.state !== 'blocked',
			reasons,
			epoch: this.readinessEpoch,
			withdrawMaxItems: this.clWithdrawMaxItems(),
			cluster: cluster ?? { queued: 0, idle: 0, members: 0, parked: 0, completing: 0, membershipVersion: 0 },
			expansion: locked ? null : pool.expansionStatus(),
		}
	}

	listArrays(): unknown {
		return (this.registry?.arrays ?? []).map((a) => ({ ...a }))
	}

	arrayAdd(name: string, count: number, chains: number[], requestId: string): unknown {
		if (this.clPool?.managesArray(name)) throw denied('CL wallet pool must originate from its authorized registered array')
		const { hd } = this.mutable()
		const issued = this.walletAllocator.reserve(requestId,{operation:'add',name,count,chains},hd,this.keyring)
		this.applyRegistry(issued.file,'array.add',name)
		return issued.result
	}

	arrayGrow(name: string, count: number, requestId: string): unknown {
		if (this.clPool?.managesArray(name)) throw denied('CL wallet pool grows only after confirmed redeemAdmin authorization')
		const { hd } = this.mutable()
		const issued = this.walletAllocator.reserve(requestId,{operation:'grow',name,count},hd,this.keyring)
		this.applyRegistry(issued.file,'array.grow',name)
		return issued.result
	}

	arrayRotate(name: string, requestId: string): unknown {
		if (this.clPool?.managesArray(name)) throw denied('CL wallet pool wallets cannot be rotated without a verified replacement')
		const { hd } = this.mutable()
		const issued = this.walletAllocator.reserve(requestId,{operation:'rotate',name},hd,this.keyring)
		this.applyRegistry(issued.file,'array.rotate',name)
		return issued.result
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

	private applyRegistry(file: RegistryFile, event: string, name: string): void {
		if (this.registry?.attestation === file.attestation) return
		this.keyring.load(this.hd!,file)
		this.registry = file
		this.audit.write({ event,name,registryHash:canonicalHash(file) })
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
		return this.fixedCreateStatus(PM_REWARD_LIB_OPERATION, this.config.pmRewardLibCreate === true)
	}

	pmVdrImplementationStatus(): Record<string, unknown> {
		return this.fixedCreateStatus(PM_VDR_IMPLEMENTATION_OPERATION, this.config.pmVdrImplementationCreate === true)
	}

	pmVdrUpgradeStatus(): Record<string, unknown> {
		return this.fixedCreateStatus(PM_VDR_UPGRADE_OPERATION, this.config.pmVdrProxyUpgrade === true)
	}

	private fixedCreateStatus(operation: FixedPmOperation, configured: boolean): Record<string, unknown> {
		const authorityAvailable = this.config.clScopeStop === true
		const blockedReason = !configured ? 'disabled' : !authorityAvailable ? 'continuous_cl_quiescence_unavailable' : undefined
		return { ...this.txm.rewardLibStatus(operation), enabled: configured && authorityAvailable, instance: this.rewardLibInstance,
			...(blockedReason ? { blockedReason } : {}) }
	}

	/** The durable CL stop controller consults this while still holding its exclusive lease. */
	pmRewardLibStopReleaseBlocked(): boolean {
		return this.txm.rewardLibBlocksClStopRelease() ||
			this.txm.rewardLibBlocksClStopRelease(PM_VDR_IMPLEMENTATION_OPERATION) ||
			this.txm.rewardLibBlocksClStopRelease(PM_VDR_UPGRADE_OPERATION)
	}

	async pmRewardLibSign(): Promise<Record<string, unknown>> {
		return this.signFixedCreate(PM_REWARD_LIB_OPERATION, this.config.pmRewardLibCreate === true)
	}

	async pmVdrImplementationSign(): Promise<Record<string, unknown>> {
		return this.signFixedCreate(PM_VDR_IMPLEMENTATION_OPERATION, this.config.pmVdrImplementationCreate === true)
	}

	async pmVdrUpgradeSign(): Promise<Record<string, unknown>> {
		return this.signFixedCreate(PM_VDR_UPGRADE_OPERATION, this.config.pmVdrProxyUpgrade === true)
	}

	private async signFixedCreate(operation: FixedPmOperation, enabled: boolean): Promise<Record<string, unknown>> {
		if (!enabled) {
			if (operation === PM_REWARD_LIB_OPERATION) throw denied('RewardLib creation is disabled')
			if (operation === PM_VDR_UPGRADE_OPERATION) throw denied('VDR proxy upgrade is disabled')
			throw denied('VDR implementation creation is disabled')
		}
		if (this.config.clScopeStop !== true) throw denied('continuous CL quiescence is unavailable for RewardLib signing')
		const status = this.txm.rewardLibStatus(operation)
		if (status.stage !== 'unattempted' && !this.txm.rewardLibMayRecoverReceipt(operation)) return status
		const approval = getProtectedRewardLibApproval(this.rewardLibInstance, operation)
		const consumed = await this.withAcquiredClStop(approval.stopGeneration, async (lease) => {
			const recheck = () => {
				lease.assertCurrent()
				const reg = this.requireUnlocked()
				if (getAddress(reg.pm) !== PM_REWARD_LIB_FROM || this.keyring.info(PM_REWARD_LIB_FROM)?.role !== 'pm') {
					throw denied('fixed RewardLib PM account is unavailable')
				}
				if (getProtectedRewardLibApproval(this.rewardLibInstance, operation).fileSha256 !== approval.fileSha256) {
					throw denied('trusted RewardLib approval changed during preflight')
				}
			}
			try {
				recheck()
				const result = await this.txm.signRewardLib(approval, recheck, operation)
				if (result.stage === 'unknown' && !this.txm.rewardLibHasDurableIntent(operation)) {
					throw denied('RewardLib outcome has no confirmed durable signing intent')
				}
				return { result }
			} catch (failure) {
				// A proved pre-key refusal can finish this consumer intent. A durable
				// specialist intent carries its own release block and exact-raw recovery.
				// With neither proof, leave the general scope consumer intent unfinished.
				if (this.txm.rewardLibStatus(operation).stage === 'unattempted' || this.txm.rewardLibHasDurableIntent(operation)) return { failure }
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

	private async findSafeChildren(account: number, hd: HdRoot): Promise<number[]> {
		const candidates = this.walletAllocator.nextChildWindow(hd,16)
		const provider = this.txm.provider(CL_CHAIN_ID)
		const occupied = new Set(this.txm.journalSenderAddresses())
		for (const address of this.txm.journalPmTargetAddresses(this.requireUnlocked().pm)) occupied.add(address)
		for (const address of this.readPmGrantTargets()) occupied.add(address)
		for (const address of this.readGasKeeperTargets()) occupied.add(address)
		for (const row of this.clPool?.stages() ?? []) occupied.add(row.address.toLowerCase())
		for (const child of candidates) {
			const address = hd.address(account,child)
			if (occupied.has(address.toLowerCase())) continue
			const poolContract = this.config.clSignerPool?.contract
			if (!poolContract) throw denied('CL child role probe contract is unavailable')
			const [nonce, code, balance, adminRaw, redeemRaw] = await Promise.all([
				provider.send('eth_getTransactionCount',[address,'latest']),
				provider.send('eth_getCode',[address,'latest']),
				provider.send('eth_getBalance',[address,'latest']),
				provider.send('eth_call',[{ to: poolContract, data: CL_CHILD_ROLE_VIEW.encodeFunctionData('admins',[address]) },'latest']),
				provider.send('eth_call',[{ to: poolContract, data: CL_CHILD_ROLE_VIEW.encodeFunctionData('redeemAdmins',[address]) },'latest']),
			])
			if (typeof nonce !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(nonce) ||
				typeof code !== 'string' || !/^0x(?:[0-9a-f]{2})*$/i.test(code) ||
				typeof balance !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(balance) ||
				typeof adminRaw !== 'string' || !/^0x0{63}[01]$/i.test(adminRaw) ||
				typeof redeemRaw !== 'string' || !/^0x0{63}[01]$/i.test(redeemRaw)) {
				throw denied('CL child occupation probe returned an invalid response')
			}
			if (BigInt(nonce) === 0n && code === '0x' && BigInt(balance) === 0n &&
				adminRaw.endsWith('0') && redeemRaw.endsWith('0')) return [child]
		}
		throw denied('CL safe child probe window is exhausted or unavailable')
	}

	private readPmGrantTargets(): ReadonlySet<string> {
		const path = join(this.config.dataDir, 'pm-grant-admin.json')
		if (!existsSync(path)) return new Set()
		const state = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
		const targets = new Set<string>()
		for (const address of Object.keys(state)) {
			if (!isAddress(address)) throw denied('PM grant state contains an invalid target address')
			targets.add(address.toLowerCase())
		}
		return targets
	}

	private readGasKeeperTargets(): ReadonlySet<string> {
		if (!existsSync(this.p.gasState)) return new Set()
		const state = normalizeKeeperState(JSON.parse(readFileSync(this.p.gasState, 'utf8')))
		if (!state) throw denied('Gas keeper state is unreadable for child allocation')
		const targets = new Set<string>()
		for (const row of state.spend) {
			if (row.address === '' && row.idempotencyKey.startsWith('migrated-global:')) continue
			if (!isAddress(row.address)) throw denied('Gas keeper state contains an invalid target address')
			targets.add(row.address.toLowerCase())
		}
		return targets
	}

	private readPoolPmGrantHistoryTargets(): ReadonlySet<string> {
		const path = join(this.config.dataDir, 'pm-grant-admin.json')
		if (!existsSync(path)) return new Set()
		const state = JSON.parse(readFileSync(path, 'utf8')) as Record<string, { status?: unknown }>
		const external = new Set((this.config.pmGrantAdmin?.targets ?? []).map((address) => getAddress(address).toLowerCase()))
		const targets = new Set<string>()
		for (const [target, record] of Object.entries(state)) {
			if (!isAddress(target)) throw denied('PM grant state contains an invalid target address')
			const key = getAddress(target).toLowerCase()
			if (record?.status === 'aborted' || external.has(key)) continue
			targets.add(key)
		}
		return targets
	}

	private walletBelongsToLine(array: string, address: string, recovery: boolean): boolean {
		const owner = this.keyring.info(address)
		if (!owner || this.state === 'locked' || this.state === 'registry_mismatch') return false
		if (array === 'PM') return owner.role === 'pm'
		if (owner.role !== 'array' || owner.array !== array) return false
		if (recovery) return true
		try { return this.activeAddresses(array).includes(getAddress(address)) }
		catch { return false }
	}

	private withActiveArrayWallet<T>(array: string, address: string, sign: () => T): T {
		if (!this.walletBelongsToLine(array,address,false)) throw denied('address is not an active wallet of this signing line')
		if (array === 'PM') return sign()
		// Both registry formats verify through the shared registry lock. No external anchorFile is required.
		return this.walletAllocator.withCurrentRegistry((file) => {
			const actual = file.arrays.find((entry) => entry.name === array && entry.status === 'active')
			if (!actual?.addresses.includes(getAddress(address))) throw denied('address is no longer active in the current signing line')
			return sign()
		})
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

	/**
	 * Admin-socket only: `pm.newAdmin`. `preview` and `status` take no other key; `step` takes `approvedStepId` only. Any `target` or other
	 * key is refused. Needs the unlocked signer. A step is signed only when its id matches the next step (see ClSignerPool.step).
	 */
	async pmNewAdmin(args: unknown): Promise<unknown> {
		const command = parseNewAdminArgs(args)
		this.requireUnlocked()
		const pool = this.clPool
		if (!pool) throw denied('CL wallet pool is not configured')
		if (command.action === 'preview') return pool.preview()
		if (command.action === 'step') return pool.step(command.approvedStepId)
		return { expansion: pool.expansionStatus(), enrollments: pool.stages() }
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
			// Trusted journal only: throws when untrusted, so reconcile can never read an absent record as proof of no transaction.
			journalLookup: (key: string) => {
				const record = this.txm.getTrustedTransaction(PM_GRANT_CLIENT, key)
				return record === undefined ? undefined : { hash: record.hash ?? null }
			},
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

	/**
	 * The facts a registered derived target is checked against: the pool's enrollment fact and the local keyring and HD facts. Read locally
	 * only; no chain read here.
	 */
	private derivedTargetFacts(enrollment: DerivedEnrollmentFact | undefined, keyArray: string): DerivedTargetFacts {
		return {
			enrollment,
			deriveAddress: (account, child) => this.mutable().hd.address(account, child),
			keyRole: (addr) => this.keyring.info(addr)?.role,
			inPoolArray: (addr) => this.keyring.info(addr)?.array === keyArray,
		}
	}

	/** Admin-socket only. Reads chain state for a target and never signs. */
	async pmReconcile(target: unknown): Promise<{ target: string; status: string }> {
		// A registered derived member of the pool is reconciled with the same enrollment fact the grant step uses. Any other target keeps
		// the reviewed allowlist, as before.
		const pool = this.clPool
		const fact = pool !== undefined && typeof target === 'string' && isAddress(target) ? pool.registeredFact(target) : undefined
		const facts = pool !== undefined && fact !== undefined ? () => this.derivedTargetFacts(fact, pool.config.keyArray) : undefined
		const result = await reconcilePmGrant(this.pmGrantDeps(), target, facts)
		// A grant the chain now shows as confirmed admits its wallet, as a mined grant does.
		if (result.status === 'confirmed') {
			this.clPool?.invalidateFact(result.target, 'admin-role-read')
			this.admitClWallet(result.target)
		}
		return result
	}

	/**
	 * Admin-socket only. pm.fixedOps.retire: preview reads (no journal, no state) and audits; apply writes one durable append
	 * of three marked copies after every gate passes. Both need conet-cl STOP (read, never set).
	 */
	async pmFixedOpsRetire(args: unknown): Promise<Record<string, unknown>> {
		const cmd = parseFixedOpsRetireArgs(args)
		const reg = this.requireUnlocked()
		if (getAddress(reg.pm) !== PM_REWARD_LIB_FROM || this.keyring.info(PM_REWARD_LIB_FROM)?.role !== 'pm') {
			throw denied('fixed PM account is unavailable')
		}
		const stopGate = () => this.assertFixedOpsRetireStop()
		const operations = (ops: Awaited<ReturnType<TxManager['fixedOpsRetirePreview']>>['operations']) =>
			ops.map(({ operation, id, nonce, hash, checks }) => ({ operation, id, nonce, hash, checks }))
		if (cmd.action === 'preview') {
			const check = await this.txm.fixedOpsRetirePreview(PM_REWARD_LIB_FROM, stopGate)
			const pmLock = { active: this.txm.fixedPmLockActive(PM_REWARD_LIB_FROM) }
			this.audit.write({ event: 'pm.fixedOps.retire.preview', operator: cmd.operator, retired: check.retired, partial: check.partial,
				eligible: check.eligible, stopActive: check.stopActive, pmLockActive: pmLock.active, pmLatestNonce: check.pmLatestNonce ?? null,
				pmPendingNonce: check.pmPendingNonce ?? null, blockers: check.blockers, operations: operations(check.operations) })
			return { retired: check.retired, partial: check.partial, eligible: check.eligible, stopActive: check.stopActive, pmLock,
				pmLatestNonce: check.pmLatestNonce, pmPendingNonce: check.pmPendingNonce, operations: operations(check.operations),
				blockers: check.blockers, ...(check.meta ? { retiredMeta: check.meta } : {}) }
		}
		const applied = await this.txm.fixedOpsRetireApply(PM_REWARD_LIB_FROM, { operator: cmd.operator, reason: cmd.reason, stopGate })
		const retiredAt = applied.meta?.retiredAt ?? null
		this.audit.write({ event: 'pm.fixedOps.retire.applied', operator: cmd.operator, reason: cmd.reason, retiredAt,
			operations: operations(applied.operations), idempotent: applied.idempotent })
		return { retired: applied.retired, idempotent: applied.idempotent, alreadyRetired: applied.idempotent, retiredAt,
			operator: cmd.operator, reason: cmd.reason, operations: operations(applied.operations),
			pmLock: { active: this.txm.fixedPmLockActive(PM_REWARD_LIB_FROM) } }
	}

	/** The STOP that retire needs: the shared projection must say STOP now, with the challenge socket. Reads only, never sets STOP. */
	private assertFixedOpsRetireStop(): void {
		const observation = this.config.claimStopObservation
		if (this.config.clScopeStop !== true || !observation) throw denied('CL STOP observation is unavailable', { reason: 'stop', clFailureKind: 'STOP' })
		assertClaimStopActive(observation)
	}

	private openClStop(request: Pick<SendRequest, 'client' | 'array' | 'chainId' | 'to' | 'idempotencyKey' | 'method'> & { data?: string }, forSigning = true): ClaimStopObservationLease {
		const observation = this.config.claimStopObservation
		const pool = this.config.clSignerPool
		if (this.config.clScopeStop !== true || !observation || !pool || !this.clAdmission || (forSigning && this.state !== 'unlocked')) throw denied('CL route or STOP observation is unavailable',{ reason:'stop',clFailureKind:'STOP' })
		this.authorizeClient(pool.client)
		// A missing grant is a policy refusal, not a STOP refusal.
		this.withdrawPolicy(() => this.policy.grant(pool.client, pool.keyArray, CL_CHAIN_ID))
		const identity = request.method === 'clPool.addRedeemAdmin' && request.client === 'cl-pool-redeem-admin' && request.array === 'PM' &&
			request.chainId === CL_CHAIN_ID && request.to.toLowerCase() === pool.contract.toLowerCase()
			? { client: pool.client, array: pool.keyArray, chainId: CL_CHAIN_ID, idempotencyKey: 'vdr-settle:cl-pool-stop-check' }
			// The batch withdraw reads the same pool STOP observation at intake, before each send, before signing and before broadcast.
			: clWithdrawStopIdentity(request, pool) ?? request
		const lease = openClaimStopObservation(identity, observation)
		if (!lease) throw denied('CL STOP state binding is unknown',{ reason:'stop', clFailureKind:'STOP' })
		return lease
	}

	/** Called only for new work, after the original history and replay checks. */
	private assertClIntake(pool: ClSignerPool, auth: VerifiedClRequest, epoch?: number): void {
		if (epoch !== undefined && (!this.clListenersReady() || epoch !== this.clListenerGeneration)) {
			throw denied('unified CL ingress changed while request was being admitted', { reason: 'route' })
		}
		const generation = this.clStop.admissionGeneration()
		if (generation === null || generation !== auth.generation) {
			throw denied('CL admission generation is not open', { reason: 'stop', clFailureKind: 'STOP' })
		}
		if (!this.clLineGate.decide(CL_PAYMENT_LINE, 'intake').allow) {
			throw denied('CL payment line is held; new intake is refused', { reason: 'line' })
		}
		if (pool !== this.clPool || !this.clCapacityReady(pool)) throw new ClIntakeBlocked()
	}

	async acceptClPayment(client: string, p: SendParams & { admissionVersion: unknown }, authentication: VerifiedClRequest | null, work?: ScopeWork, listenerEpoch?: number) {
		if (listenerEpoch !== undefined && (!this.clListenersOpened || listenerEpoch !== this.clListenerGeneration)) throw denied('unified CL ingress changed while request was being admitted', { reason: 'route' })
		if (this.clListenersOpened && this.clPool) {
			if (this.clReplenisher?.status().waitReason === 'registry-rollback-detected') {
				throw denied('registry-rollback-detected', { reason: 'registry-rollback-detected' })
			}
			try { this.clPool.verifyRegistryHistory() }
			catch {
				this.clReplenisher?.block('registry-rollback-detected')
				throw denied('registry-rollback-detected', { reason: 'registry-rollback-detected' })
			}
		}
		if (p.admissionVersion === CL_WITHDRAW_VERSION) return this.acceptClWithdraw(client, p, authentication, work, listenerEpoch)
		if (!authentication || !this.guardedClIngress || !work || p.admissionVersion !== CL_JOB_VERSION || !this.clAdmission || !this.clPool || !this.hasGuardedClPolicy()) throw denied('unified CL admission is unavailable', { reason: 'policy' })
		this.authorizeClient(client)
		const chainId = p.chainId === undefined ? CL_CHAIN_ID : Number(p.chainId)
		const value = BigInt(p.value ?? '0')
		if (typeof p.keyArray !== 'string' || typeof p.to !== 'string' || typeof p.data !== 'string' ||
			!isGuardedClSettlement(p.data) || value !== 0n || p.from !== undefined || !this.clPool.matches(client,p.keyArray,chainId,p.to)) {
			throw denied('CL intent does not match the configured settlement route', { reason: 'route' })
		}
		// The key is the hash of the calldata. A key that does not match its calldata is a malformed request, which regrouping can fix.
		if (p.idempotencyKey !== `vdr-settle:${keccak256(p.data)}`) throw denied('CL intent does not match the configured settlement route', { reason: 'format' })
		const policyRequest = { client, array: p.keyArray, chainId, to: p.to, data: p.data, value }
		// A policy refusal of a settlement is tagged `policy`, as the withdraw route tags its own.
		const decision = this.withdrawPolicy(() => this.policy.checkCall(policyRequest,
			{ denied: this.denied, registry: this.registrySet() }))
		if (!decision.maxGas) throw denied('CL signer policy must define a positive maximum gas', { reason: 'policy' })
		const { rows, sources } = clJobSourceRows(p.data,p.clSourceRows)
		const call: ClJobCall = { array: p.keyArray, to: getAddress(p.to), data: p.data.toLowerCase(), sources }
		const reservation = { client, paymentKey: p.idempotencyKey, fingerprint: clJobFingerprint(call) }
		const stopRequest = { client, array: p.keyArray, chainId, to: p.to, idempotencyKey: p.idempotencyKey }
		// Any STOP-observation failure is refused as policy with reason stop, as on the withdraw route.
		const stop = this.withdrawStop(() => this.openClStop(stopRequest,false))
		try { await this.recheckStop(stop) }
		finally { stop.close() }
		if (listenerEpoch !== undefined && (!this.clListenersOpened || listenerEpoch !== this.clListenerGeneration)) throw denied('unified CL ingress changed while request was being admitted', { reason: 'route' })
		// Protocol 49, reject_intake: a new settlement is refused while the payment line is held. A job the admission ledger already knows is a replay.
		if (!this.clLineGate.decide(CL_PAYMENT_LINE, 'intake').allow && this.clAdmission!.jobStatus(reservation).status === 'UNKNOWN') {
			throw denied('CL payment line is held; new intake is refused', { reason: 'line' })
		}
		const intakePool = this.clPool
		const refusal = await work.effect('cl-admission:' + reservation.paymentKey, () => {
			try {
				if (listenerEpoch !== undefined && (!this.clListenersOpened || listenerEpoch !== this.clListenerGeneration)) {
					return denied('unified CL ingress changed while request was being admitted', { reason: 'route' })
				}
				const releaseIntake = this.withdrawStop(() => holdClaimIntake(this.config.claimStopObservation))
				try {
					this.clAdmission!.acceptJob(reservation,call,rows,() => this.takeRate(client,p.keyArray,decision.grant.rate),authentication,
						(childId, hash) => this.txm.isCurrentClTerminal(client, reservation.paymentKey, reservation.fingerprint, childId, hash, ['cancelled', 'reverted']),
						(legacy) => {
							const prior = this.txm.getTrustedTransaction(client,reservation.paymentKey)
							return Boolean(prior && legacy.wallet && legacy.nonce !== null && legacy.hash &&
								prior.from.toLowerCase() === legacy.wallet && prior.nonce === legacy.nonce && prior.hash.toLowerCase() === legacy.hash.toLowerCase() &&
								prior.clReservation?.fingerprint === reservation.fingerprint && prior.clReservation.childId === undefined &&
								(prior.status === 'cancelled' || prior.status === 'reverted') &&
								this.txm.isCurrentClTerminal(client,reservation.paymentKey,reservation.fingerprint,undefined,legacy.hash,['cancelled','reverted']))
						},
						() => this.txm.hasClJournalHistory(client, reservation.paymentKey),
						() => {
							// Metadata acquisition can yield after the earlier STOP challenge.
							this.withdrawStop(() => this.openClStop(stopRequest, false)).close()
							this.assertClIntake(intakePool, authentication, listenerEpoch)
						})
				} finally { releaseIntake() }
				this.clPool?.noteQueue()
				this.scheduleClDispatch()
				return null
			} catch (error) {
				// A policy or rate refusal returned by the database is already rolled back.
				// Any unconfirmed SQLite outcome keeps the durable scope intent retained.
				// A definitely rolled-back refusal is returned as the effect's result, so no intent stays behind; it is thrown after the effect.
				if (error instanceof ClAdmissionNoCommit || error instanceof ClIntakeBlocked) return error
				if (error instanceof SignerError &&
					(error.code === ErrorCode.POLICY_DENIED || error.code === ErrorCode.RATE_LIMITED || error.code === ErrorCode.INVALID_PARAMS)) return error
				throw error
			}
		})
		if (refusal) throw refusal
		// A newly admitted signing request is an event: held cluster top-ups get one retry each.
		this.gasKeeper.retryClusterHolds()
		return { admissionVersion: CL_JOB_VERSION, paymentKey: reservation.paymentKey, requestFingerprint: reservation.fingerprint, status: 'ACCEPTED' }
	}

	/**
	 * cl-withdraw-v1 batch intake. Every refusal happens before a wallet is leased: the stateless request check,
	 * the batch route shape, the policy (itemsIn, equalArrays, maxItems), then the CL STOP observation. A request whose (client, key) is already
	 * queued or sending gets the same ACCEPTED answer and is not queued twice. Above CL_WITHDRAW_PENDING_MAX waiting requests the answer is
	 * QUEUE_FULL and nothing is queued. An accepted request joins the cluster FIFO with the settlement work.
	 */
	async acceptClWithdraw(client: string, p: SendParams & { admissionVersion: unknown }, authentication: VerifiedClRequest | null, work?: ScopeWork, listenerEpoch?: number) {
		if (listenerEpoch !== undefined && (!this.clListenersOpened || listenerEpoch !== this.clListenerGeneration)) throw denied('unified CL ingress changed while request was being admitted', { reason: 'route' })
		const cluster = this.clCluster
		const pool = this.clPool
		if (!authentication || !this.guardedClIngress || !work || !this.clAdmission || !pool || !cluster || this.config.clWithdrawBatch !== true || this.config.clScopeStop !== true) {
			throw denied('CL withdraw admission is unavailable', { reason: 'policy' })
		}
		// Without the cluster top-up switch no cluster wallet is topped up, so a withdraw could never be paid. Refused before any other step (the switch is
		// clSignerPool.clusterTopUp).
		if (this.config.clSignerPool?.clusterTopUp !== true) throw denied('CL withdraw requires the cluster top-up switch', { reason: 'policy' })
		this.authorizeClient(client)
		const chainId = p.chainId === undefined ? CL_CHAIN_ID : Number(p.chainId)
		const identity = parseClWithdrawRequest(p, pool.config.contract, chainId)
		if (!pool.matches(client, identity.array, chainId, identity.to)) throw denied('CL withdraw does not match the configured route', { reason: 'route' })
		if (!this.clPolicyShape().batch) throw denied('CL withdraw requires the canonical batch policy rule', { reason: 'policy' })
		const decision = this.withdrawPolicy(() => this.policy.checkCall({ client, array: identity.array, chainId, to: identity.to, data: identity.data, value: 0n },
			{ denied: this.denied, registry: this.registrySet() }))
		if (!decision.maxGas) throw denied('CL signer policy must define a positive maximum gas', { reason: 'policy' })
		const seen = client + '\n' + identity.key
		const refusalIntent = 'cl-withdraw-gas-refusal:' + identity.key
		const recoverDurableRefusalIntent = async () => {
			let pending: boolean
			try { pending = this.clStop.hasIntent(refusalIntent) }
			catch { throw new SignerError(ErrorCode.UPSTREAM,'CL durable gas-refusal intent is unreadable; the original key must wait',{ clGasRefusalPending:true }) }
			if (pending) {
				let outcome: 'committed' | 'not-committed' | 'unknown'
				try {
					outcome = await this.clStop.recoverIntent(CL_SCOPE,refusalIntent,() =>
						this.txm.clWithdrawGasRefusalIntentOutcome(client,identity.key,identity.fingerprint))
				} catch { outcome = 'unknown' }
				if (outcome === 'unknown') throw new SignerError(ErrorCode.UPSTREAM,'CL durable gas-refusal intent is unresolved; the original key must wait',{ clGasRefusalPending:true })
			}
			const state = this.txm.clWithdrawGasRefusalState(client,identity.key,identity.fingerprint)
			if (state === 'unknown') throw new SignerError(ErrorCode.UPSTREAM,'CL durable gas-refusal status is unresolved; the original key must wait',{ clGasRefusalPending:true })
			if (state === 'closed') throw clGasLimitRefusal({ client, paymentKey: identity.key, fingerprint: identity.fingerprint })
		}
		await recoverDurableRefusalIntent()
		if (listenerEpoch !== undefined && (!this.clListenersOpened || listenerEpoch !== this.clListenerGeneration)) throw denied('unified CL ingress changed while request was being admitted', { reason: 'route' })
		const checkPersistentGasRefusal = () => {
			const state = this.txm.clWithdrawGasRefusalState(client,identity.key,identity.fingerprint)
			if (state === 'unknown') throw new SignerError(ErrorCode.UPSTREAM,'CL durable gas-refusal status is unreadable or unresolved; the original key must wait',{ clGasRefusalPending:true })
			if (state === 'open') return
			const refusal = this.clAdmission?.gasLimitWithdrawRefusal(client,identity.key)
			if (!refusal || refusal.requestFingerprint !== identity.fingerprint) throw new SignerError(ErrorCode.UPSTREAM,'CL durable gas-refusal evidence is inconsistent',{ clGasRefusalPending:true })
			throw clGasLimitRefusal({ client, paymentKey: identity.key, fingerprint: identity.fingerprint })
		}
		checkPersistentGasRefusal()
		const answer = { admissionVersion: CL_WITHDRAW_VERSION, paymentKey: identity.key, requestFingerprint: identity.fingerprint, status: 'ACCEPTED' }
		const sameRequest = (known: { fingerprint: string }) => {
			if (known.fingerprint !== identity.fingerprint) throw denied('CL withdraw key is already bound to a different request', { reason: 'key_conflict' })
			return answer
		}
		const known = this.clWithdrawQueued.get(seen)
		if (known) {
			if (this.state === 'unlocked' && !pool.withdrawWalletAssessment().complete) this.ensureClWithdrawAdminFacts(pool, cluster)
			this.reassessCancelledWithdraws()
			return sameRequest(known)
		}
		const stop = this.withdrawStop(() => this.openClStop({ client, array: identity.array, chainId, to: identity.to, idempotencyKey: identity.key, data: identity.data }, false))
		try { await stop.recheck().catch((error: unknown) => { throw withdrawDenied('stop', error) }) }
		finally { stop.close() }
		if (listenerEpoch !== undefined && (!this.clListenersOpened || listenerEpoch !== this.clListenerGeneration)) throw denied('unified CL ingress changed while request was being admitted', { reason: 'route' })
		checkPersistentGasRefusal()
		// The STOP check awaited, so duplicate and capacity are decided again on the synchronous path that queues the request.
		const again = this.clWithdrawQueued.get(seen)
		if (again) {
			if (this.state === 'unlocked' && !pool.withdrawWalletAssessment().complete) this.ensureClWithdrawAdminFacts(pool, cluster)
			return sameRequest(again)
		}
		// Protocol 49, reject_intake: a new withdrawal is refused while the payment line is held. The replays above were answered before this point.
		if (!this.clLineGate.decide(CL_PAYMENT_LINE, 'intake').allow) throw denied('CL payment line is held; new intake is refused', { reason: 'line' })
		if (this.clWithdrawPending >= CL_WITHDRAW_PENDING_MAX) throw new SignerError(ErrorCode.QUEUE_FULL, 'CL withdraw queue is full; retry the same key later')
		const ceiling = BigInt(decision.maxGas)
		const price = decision.grant.maxGasPriceGwei?.[String(chainId)]
		const priorInfo = this.txm.clWithdrawRecord(client, identity.key)
		if (!priorInfo.trusted) throw new SignerError(ErrorCode.UPSTREAM, 'CL withdraw transaction history is not trusted')
		const priorRecord = priorInfo.record
		// Current terminal record authorizes this same-key retry; the bounded proof history is reporting only.
		const retryableTerminal = Boolean(priorRecord && (priorRecord.status === 'cancelled' || priorRecord.status === 'reverted') &&
			this.txm.isCurrentClWithdrawTerminal(client, identity.key, identity.fingerprint, priorRecord.hash))
		if (priorRecord && (priorRecord.status === 'cancelled' || priorRecord.status === 'reverted') && !retryableTerminal) {
			// Missing current terminal evidence is unknown, not a claim that request contents conflict.
			throw new SignerError(ErrorCode.UPSTREAM, 'CL withdraw terminal history has no retained retry proof')
		}
		const request: SendRequest = {
			client, array: identity.array, chainId, to: identity.to, data: identity.data, value: 0n, gasLimit: ceiling, maxGas: ceiling, candidates: [],
			uncappedSimulation: true, clWithdrawBatchCount: identity.rows.length, clRequestFingerprint: identity.fingerprint,
			idempotencyKey: identity.key, clPaymentFingerprint: identity.fingerprint,
			maxInflightPerKey: decision.grant.maxInflightPerKey ?? 1, method: decision.method, args: decision.args,
			maxGasPriceWei: price === undefined ? undefined : BigInt(Math.round(price * 1e9)),
			dailyBudgetWei: decision.grant.dailyGasBudgetWei?.[String(chainId)] === undefined ? undefined : BigInt(decision.grant.dailyGasBudgetWei[String(chainId)]!),
		}
		const entry: { fingerprint: string; phase: 'queued' | 'signing'; client: string; paymentKey: string } = { fingerprint: identity.fingerprint, phase: 'queued', client, paymentKey: identity.key }
		const releaseIntake = this.withdrawStop(() => holdClaimIntake(this.config.claimStopObservation))
		try {
			this.withdrawStop(() => this.openClStop(request, false)).close()
			this.assertClIntake(pool, authentication, listenerEpoch)
			this.clWithdrawQueued.set(seen, entry)
		} finally {
			try { releaseIntake() }
			catch (error) {
				// No handoff has occurred. Do not leave an unserviceable ACCEPTED replay entry.
				if (this.clWithdrawQueued.get(seen) === entry) this.clWithdrawQueued.delete(seen)
				throw error
			}
		}
		this.clWithdrawRefusals.delete(seen)
		this.clWithdrawPending++
		let waiting = true
		let reuseAlerted = false
		let withdrawQualificationVersion: number | undefined
		const acceptsWallet = (wallet: string): boolean => {
			try {
				const eligible = pool.withdrawWalletAssessment()
				withdrawQualificationVersion = eligible.version ?? pool.qualificationVersion()
				if (!eligible.wallets.some((candidate) => candidate.toLowerCase() === wallet.toLowerCase())) return false
				// Terminal cancellation keeps its existing alternative-wallet and same-wallet reuse rules.
				if (!retryableTerminal || priorRecord?.status !== 'cancelled') return true
				const alternatives = eligible.wallets.filter((candidate) => candidate.toLowerCase() !== priorRecord!.from.toLowerCase())
				if (alternatives.length > 0) return wallet.toLowerCase() !== priorRecord!.from.toLowerCase()
				if (eligible.complete && eligible.wallets.some((candidate) => candidate.toLowerCase() === priorRecord!.from.toLowerCase())) {
					if (!reuseAlerted) {
						reuseAlerted = true
						this.alerter.send('warn', `cl-cancel-wallet-reuse:${identity.key}`, `no other eligible CL wallet is available; reusing ${priorRecord!.from} after terminal cancellation`)
					}
					return wallet.toLowerCase() === priorRecord!.from.toLowerCase()
				}
				return false
			} catch { return false }
		}
		if (retryableTerminal && priorRecord?.status === 'cancelled') {
			request.clRetryGuard = async (wallet) => {
				if (!acceptsWallet(wallet)) throw new SignerError(ErrorCode.NO_IDLE_KEY, 'CL withdrawal retry wallet is no longer eligible', { preSignWallet: wallet })
			}
			request.clRetryGuardSync = (wallet) => {
				const snapshot = withdrawQualificationVersion
				if (snapshot === undefined || this.clPool!.qualificationVersion() !== snapshot) return false
				const accepted = acceptsWallet(wallet)
				return accepted && withdrawQualificationVersion === snapshot && this.clPool!.qualificationVersion() === snapshot
			}
		}
		// Final durable refusal check after every preceding await and immediately before queue publication.
		try { checkPersistentGasRefusal() }
		catch (error) {
			if (waiting) this.clWithdrawPending--
			if (this.clWithdrawQueued.get(seen) === entry) this.clWithdrawQueued.delete(seen)
			throw error
		}
		if (listenerEpoch !== undefined && (!this.clListenersOpened || listenerEpoch !== this.clListenerGeneration)) {
			if (waiting) this.clWithdrawPending--
			if (this.clWithdrawQueued.get(seen) === entry) this.clWithdrawQueued.delete(seen)
			throw denied('unified CL ingress changed while request was being admitted', { reason: 'route' })
		}
		void cluster.run(identity.key, async (wallet: string, lease: ClusterLease) => {
			if (!acceptsWallet(wallet)) throw new SignerError(ErrorCode.NO_IDLE_KEY, 'CL withdrawal wallet readiness changed before signing', { preSignWallet: wallet })
			if (waiting) { waiting = false; this.clWithdrawPending-- }
			entry.phase = 'signing'
			const recheckDurableRefusal = () => {
				try { checkPersistentGasRefusal() }
				catch (error) {
					const reason = error instanceof SignerError ? (error.data as { reason?: unknown; clGasRefusalPending?: unknown } | undefined) : undefined
					if (reason?.reason === 'gas_limit_exceeded' || reason?.clGasRefusalPending === true) {
						throw this.confirmedUnsentError(error,wallet,lease,reason.reason === 'gas_limit_exceeded' ? 'gas-limit-refusal' : 'durability-unknown')
					}
					throw error
				}
			}
			try {
				recheckDurableRefusal()
				// Each send is checked against STOP before any signature state can change.
				let sendStop: ClaimStopObservationLease
				try { sendStop = this.withdrawStop(() => this.openClStop(request)) }
				catch (error) {
					if (isStructuredStopObservationFailure(error)) throw this.confirmedUnsentError(error,wallet,lease,'stop-wait')
					throw error
				}
				try {
					try { await this.recheckStop(sendStop) }
					catch (error) {
						if (isStructuredStopObservationFailure(error)) throw this.confirmedUnsentError(error,wallet,lease,'stop-wait')
						throw error
					}
					let readiness: { wallets:string[]; complete:boolean; readFailures?: { wallet:string; stage:string }[] } | undefined
					let readinessError: unknown
					try { readiness = await this.clPool!.assessWithdrawWallets() }
					catch (error) { readinessError = error }
					try { await this.recheckStop(sendStop) }
					catch (error) {
						if (isStructuredStopObservationFailure(error)) throw this.confirmedUnsentError(error,wallet,lease,'stop-wait')
						throw error
					}
					recheckDurableRefusal()
					if (readinessError !== undefined) {
						const data = readinessError instanceof SignerError && readinessError.data && typeof readinessError.data === 'object'
							? readinessError.data as Record<string,unknown> : {}
						const delivered = new SignerError(readinessError instanceof SignerError ? readinessError.code : ErrorCode.UPSTREAM,
							(readinessError as Error).message,{ ...data,clLastFailure:true,clFailureKind:'O1',wallet })
						throw this.confirmedUnsentError(delivered,wallet,lease,'pre-sign-fault')
					}
					if (readiness && readiness.wallets.length > 0 && !readiness.wallets.some((candidate) => candidate.toLowerCase() === wallet.toLowerCase())) {
						throw new SignerError(ErrorCode.NO_IDLE_KEY,'leased CL wallet is not currently eligible; wait on the original withdrawal key',{ preSignWallet:wallet })
					}
					await this.txm.send({ ...request, candidates: [wallet], clRetryLease: lease })
				} finally { sendStop.close() }
				lease.occupy()
				this.clearWithdrawLastFailure(client,identity.key)
			} catch (error) {
				const refusalData = error instanceof SignerError && error.data && typeof error.data === 'object'
					? error.data as { reason?: unknown; gasLimitRefusal?: unknown; clGasRefusalPending?: unknown; clPreSignStop?: unknown; paymentKey?: unknown; requestFingerprint?: unknown; clLastFailure?: unknown; clFailureKind?: unknown; wallet?: unknown }
					: undefined
				if (refusalData?.clLastFailure === true && refusalData.clFailureKind === 'O1' && refusalData.wallet === wallet) {
					throw this.confirmedUnsentError(error,wallet,lease,'pre-sign-fault')
				}
				if (refusalData?.clPreSignStop === true && refusalData.reason === 'stop') {
					waiting = true
					entry.phase = 'queued'
					this.clWithdrawQueued.set(seen,entry)
					this.clWithdrawPending++
					throw this.confirmedUnsentError(error,wallet,lease,'stop-wait')
				}
				if (refusalData?.clGasRefusalPending === true) {
					if (!waiting) { waiting = true; entry.phase = 'queued'; this.clWithdrawQueued.set(seen,entry); this.clWithdrawPending++ }
					throw this.confirmedUnsentError(error,wallet,lease,'durability-unknown')
				}
				const verifiedRefusal = verifiedClWithdrawGasRefusal(error)
				if (!verifiedRefusal && refusalData?.reason === 'gas_limit_exceeded' && refusalData.paymentKey === identity.key &&
					refusalData.requestFingerprint === identity.fingerprint && refusalData.gasLimitRefusal === true) {
					let existing: { code:number; reason:string; requestFingerprint:string } | null | undefined
					try { existing = this.clAdmission?.gasLimitWithdrawRefusal(client,identity.key) }
					catch { existing = undefined }
					if (existing?.requestFingerprint === identity.fingerprint) {
						if (this.clWithdrawQueued.get(seen) === entry) this.clWithdrawQueued.delete(seen)
						throw this.confirmedUnsentError(error,wallet,lease,'gas-limit-refusal')
					}
					if (!waiting) { waiting = true; entry.phase = 'queued'; this.clWithdrawQueued.set(seen,entry); this.clWithdrawPending++ }
					throw this.confirmedUnsentError(new SignerError(ErrorCode.UPSTREAM,'CL gas-limit refusal lacks its private verified registration and durable closure',{ clGasRefusalPending:true }),wallet,lease,'durability-unknown')
				}
				if (verifiedRefusal) {
					if (!(error instanceof SignerError) || error.code !== ErrorCode.POLICY_DENIED || !matchesVerifiedClWithdrawRefusal(verifiedRefusal,client,identity) ||
						refusalData?.paymentKey !== identity.key || refusalData.requestFingerprint !== identity.fingerprint) {
						if (!waiting) { waiting = true; entry.phase = 'queued'; this.clWithdrawQueued.set(seen,entry); this.clWithdrawPending++ }
						throw this.confirmedUnsentError(new SignerError(ErrorCode.UPSTREAM, 'CL withdrawal gas-limit refusal identity does not match the queued request', { clGasRefusalPending: true }),wallet,lease,'durability-unknown')
					}
					let persisted = false
					let persistError: unknown
					let persistStop: ClaimStopObservationLease | undefined
					try {
						persistStop = this.withdrawStop(() => this.openClStop(request))
						persisted = await this.clStop.withWork(CL_SCOPE, async (scopeWork) => {
							if (!scopeWork || !this.clAdmission || !verifiedRefusal || !matchesVerifiedClWithdrawRefusal(verifiedRefusal,client,identity) ||
								!this.txm.canCloseClGas({ client, paymentKey: identity.key, fingerprint: identity.fingerprint })) return false
						await this.recheckStop(persistStop!)
						return scopeWork.effect(refusalIntent, async () => {
							await this.recheckStop(persistStop!)
							if (!matchesVerifiedClWithdrawRefusal(verifiedRefusal,client,identity)) return false
							const durable = this.clAdmission!.gasLimitWithdrawRefusal(client,identity.key)
							if (durable) return durable.requestFingerprint === identity.fingerprint
							if (!this.txm.canCloseClGas({ client, paymentKey: identity.key, fingerprint: identity.fingerprint })) return false
							return this.clAdmission!.recordGasLimitRefusal({ client, paymentKey: identity.key, fingerprint: identity.fingerprint }, [])
						}, (result) => result === true, true)
						})
					} catch (errorDuringPersistence) { persistError = errorDuringPersistence }
					finally { persistStop?.close() }
					if (!persisted) {
						try {
							persisted = this.clAdmission?.gasLimitWithdrawIntentOutcome(client,identity.key,identity.fingerprint) === 'committed'
						} catch { /* unreadable SQLite outcome stays unknown and retains the intent */ }
					}
					if (!persisted) {
						const detail = persistError instanceof SignerError ? persistError.data as { reason?: unknown } | undefined : undefined
						const stopWait = detail?.reason === 'stop'
						const waitError = stopWait
							? new SignerError(ErrorCode.POLICY_DENIED, persistError instanceof Error ? persistError.message : 'Claim STOP prevents durable gas refusal', { reason: 'stop', clGasRefusalPending: true })
							: new SignerError(ErrorCode.UPSTREAM, 'CL withdrawal gas-limit refusal persistence is not confirmed; retrying the same key', { clGasRefusalPending: true })
						// This throw is inside the gas-refusal catch, so it cannot reach the later outer-catch state update.
						// Publish the waiting entry before handing this exact lease back to the cluster FIFO.
						waiting = true
						entry.phase = 'queued'
						this.clWithdrawQueued.set(seen,entry)
						this.clWithdrawPending++
						throw this.confirmedUnsentError(waitError,wallet,lease,stopWait ? 'stop-wait' : 'durability-unknown')
					}
					if (this.clWithdrawQueued.get(seen) === entry) this.clWithdrawQueued.delete(seen)
					throw this.confirmedUnsentError(error,wallet,lease,'gas-limit-refusal')
				}
				const unconfirmed = error instanceof SignerError && error.data && typeof error.data === 'object'
					? (error.data as { clConfirmedUnsent?: unknown }).clConfirmedUnsent as { stage?: unknown } | undefined : undefined
				if (unconfirmed?.stage === 'stop-wait' || unconfirmed?.stage === 'durability-unknown') {
					waiting = true
					entry.phase = 'queued'
					this.clWithdrawQueued.set(seen,entry)
					this.clWithdrawPending++
				} else if (clWithdrawRequeues(error, wallet)) {
					// The cluster runs this request again at its head, so it is waiting again.
					waiting = true
					entry.phase = 'queued'
					this.clWithdrawPending++
				} else if (this.clWithdrawQueued.get(seen) === entry) this.clWithdrawQueued.delete(seen)
				throw error
			}
			if (this.clWithdrawQueued.get(seen) === entry) this.clWithdrawQueued.delete(seen)
		}, acceptsWallet, undefined, () => this.txm.clWithdrawGasRefusalState(client,identity.key,identity.fingerprint),
			this.clRunGas(clGasRequestIdOf({ client, paymentKey: identity.key }), this.txm.clWithdrawRecord(client, identity.key).record)).catch((error: unknown) => {
			if (waiting) { waiting = false; this.clWithdrawPending-- }
			if (this.clWithdrawQueued.get(seen) === entry) this.clWithdrawQueued.delete(seen)
			const data = error instanceof SignerError && error.data && typeof error.data === 'object' ? error.data as {
				reason?: unknown; clLastFailure?: unknown; clFailureKind?: unknown; clPreLeaseReadFailure?: unknown; clConfirmedUnsent?: unknown
			} : undefined
			const confirmation = data?.clConfirmedUnsent && typeof data.clConfirmedUnsent === 'object'
				? data.clConfirmedUnsent as { stage?: unknown } : undefined
			const failureKind = classifyClWithdrawFailure(error)
			if ((failureKind === 'O1' && confirmation?.stage === 'pre-sign-fault') ||
				(failureKind === 'O1' && data?.clPreLeaseReadFailure === true && data.clLastFailure === true)) {
				this.noteWithdrawLastFailure(client,identity.key,(error as Error).message)
			}
			const message = error instanceof Error ? error.message : String(error)
			let noDurableTransaction = false
			if (failureKind === 'STOP' && confirmation?.stage !== 'durability-unknown' && confirmation?.stage !== 'stop-wait') {
				try {
					const observed = this.txm.clWithdrawRecord(client,identity.key)
					noDurableTransaction = observed.trusted && observed.record === undefined
				} catch { /* an unreadable journal cannot establish a terminal unsigned STOP refusal */ }
			}
			const reportStopRefusal = failureKind === 'STOP' && noDurableTransaction
			const reportRefusal = reportStopRefusal || (failureKind === undefined && data?.reason !== 'gas_limit_exceeded' && data?.reason !== 'stop' &&
				confirmation?.stage !== 'durability-unknown' && confirmation?.stage !== 'stop-wait')
			if (reportRefusal) this.noteWithdrawRefusal(client, identity.key, error)
			this.audit.write({ event: 'cl.withdraw.refused', paymentKey: identity.key, reason: message } as never)
		})
		// An accepted withdrawal is an event: when unlocked, resolve unknown admin facts once so FIFO predicates distinguish false from unknown.
		if (this.state === 'unlocked' && !pool.withdrawWalletAssessment().complete) this.ensureClWithdrawAdminFacts(pool, cluster)
		this.reportQueuedWithdrawReadFault()
		// A new signing request arriving is an event: held top-ups get one retry each. No timer is involved.
		this.gasKeeper.retryClusterHolds()
		return answer
	}

	/**
	 * Local status of one cl-withdraw-v1 key. Read-only; a local Unix socket caller only. MINED is reported after
	 * the successful receipt is checked against its canonical block and the terminal journal entry is saved.
	 */
	getClWithdraw(client: string, p: { paymentKey: unknown }, trustedUnix: boolean) {
		if (!trustedUnix || this.config.clSignerPool?.client !== client) throw denied('CL withdraw observation is unavailable', { reason: 'route' })
		if (!this.clPool || this.config.clWithdrawBatch !== true) throw denied('CL withdraw observation is unavailable', { reason: 'policy' })
		this.authorizeClient(client)
		if (!p || Object.keys(p).join() !== 'paymentKey' || typeof p.paymentKey !== 'string' || !/^vdr-withdraw:0x[0-9a-f]{64}$/.test(p.paymentKey)) {
			throw new SignerError(ErrorCode.INVALID_PARAMS, 'invalid CL withdraw identity')
		}
		const base = { admissionVersion: CL_WITHDRAW_VERSION, paymentKey: p.paymentKey, epoch: this.readinessEpoch }
		const { trusted, record } = this.txm.clWithdrawRecord(client, p.paymentKey)
		if (!trusted) return { ...base, status: 'UNKNOWN_UNTRUSTED' as const }
		if (record) {
			const status = record.status === 'sent' ? 'SENT' : record.status === 'mined' ? 'MINED' : record.status === 'reverted' ? 'REVERTED' : record.status === 'stuck' ? 'STUCK' : 'UNKNOWN'
			return { ...base, status, hash: record.hash, from: record.from, nonce: record.nonce, blockNumber: record.blockNumber ?? null,
				...(status === 'UNKNOWN' && record.status !== 'cancelled' && record.status !== 'reverted' ? this.withdrawRefusalField(client, p.paymentKey) : {}) }
		}
		const queued = this.clWithdrawQueued.get(client + '\n' + p.paymentKey)
		if (queued) return { ...base, status: queued.phase === 'signing' ? 'SIGNING' as const : 'QUEUED' as const }
		return { ...base, status: 'UNKNOWN' as const, ...this.withdrawRefusalField(client, p.paymentKey) }
	}

	/**
	 * Local cluster readiness over the Unix socket. It answers from the facts the events recorded and reads no chain state. It does not
	 * depend on cl-withdraw-v1 being enabled: while it is off, withdrawReady is false. It triggers no retry sweep, so a read never starts a chain read.
	 */
	getClReadiness(client: string, trustedUnix: boolean) {
		if (!trustedUnix || this.config.clSignerPool?.client !== client) throw denied('CL readiness observation is unavailable', { reason: 'route' })
		this.authorizeClient(client)
		return this.clReadinessStatus()
	}

	/** The `refusal` field of an UNKNOWN status, when the key has a recorded failure before send. */
	private withdrawRefusalField(client: string, paymentKey: string): { refusal?: { code: number; reason: string } } {
		const refusal = this.clWithdrawRefusals.get(client + '\n' + paymentKey)
		return refusal === undefined ? {} : { refusal: { ...refusal } }
	}

	private noteWithdrawLastFailure(client: string, paymentKey: string, reason: string): void {
		const name = client + '\n' + paymentKey
		this.clWithdrawLastFailures.delete(name)
		this.clWithdrawLastFailures.set(name, { reason: reason.slice(0, 200), at: Date.now() })
		while (this.clWithdrawLastFailures.size > CL_WITHDRAW_REFUSAL_MAX) this.clWithdrawLastFailures.delete(this.clWithdrawLastFailures.keys().next().value!)
	}

	private clearWithdrawLastFailure(client: string, paymentKey: string): void {
		this.clWithdrawLastFailures.delete(client + '\n' + paymentKey)
	}

	private withdrawLastFailureField(client: string, paymentKey: string): { lastFailure?: { reason: string; at: number } } {
		const lastFailure = this.clWithdrawLastFailures.get(client + '\n' + paymentKey)
		return lastFailure === undefined ? {} : { lastFailure: { ...lastFailure } }
	}

	getClWithdrawProof(client: string, p: { paymentKey: unknown }, trustedUnix: boolean) {
		if (!trustedUnix || this.config.clSignerPool?.client !== client) throw denied('CL withdraw proof is unavailable', { reason: 'route' })
		if (!this.clPool || !this.clAdmission || this.config.clWithdrawBatch !== true) throw denied('CL withdraw proof is unavailable', { reason: 'policy' })
		this.authorizeClient(client)
		if (!p || Object.keys(p).join() !== 'paymentKey' || typeof p.paymentKey !== 'string' || !/^vdr-withdraw:0x[0-9a-f]{64}$/.test(p.paymentKey)) {
			throw new SignerError(ErrorCode.INVALID_PARAMS, 'invalid CL withdraw identity')
		}
		const { trusted, record } = this.txm.clWithdrawRecord(client, p.paymentKey)
		const failure = trusted ? this.txm.clWithdrawFailureOf(client, p.paymentKey) : { failures: [], cancelledFailures: [] }
		const gasLimitRefusal = trusted ? this.clAdmission.gasLimitWithdrawRefusal(client,p.paymentKey) : null
		const queued = this.clWithdrawQueued.get(client + '\n' + p.paymentKey)
		if (trusted && gasLimitRefusal && (queued || (record && ['sent','mined','stuck'].includes(record.status)))) {
			throw new SignerError(ErrorCode.UPSTREAM,'CL withdrawal gas-limit proof conflicts with a current queue or transaction')
		}
		let status: string
		if (!trusted) status = 'UNKNOWN_UNTRUSTED'
		else if (gasLimitRefusal) status = 'UNKNOWN'
		else if (record?.status === 'sent') status = 'SENT'
		else if (record?.status === 'mined') status = 'MINED'
		else if (record?.status === 'stuck') status = 'STUCK'
		else if (queued) status = queued.phase === 'signing' ? 'SIGNING' : 'QUEUED'
		else if (record?.status === 'cancelled' || record?.status === 'reverted' || record?.status === 'rejected') status = 'UNKNOWN'
		else status = 'UNKNOWN'
		const body = {
			admissionVersion: CL_WITHDRAW_VERSION, paymentKey: p.paymentKey, epoch: this.readinessEpoch, status,
			gasLimitRefusal,
			failures: failure.failures, cancelledFailures: failure.cancelledFailures,
			...(trusted ? this.withdrawLastFailureField(client,p.paymentKey) : {}),
			...(trusted && record && (status === 'SENT' || status === 'MINED' || status === 'STUCK')
				? { hash: record.hash, from: record.from, nonce: record.nonce } : {}),
			...(trusted && status === 'UNKNOWN' && !gasLimitRefusal && failure.failures.length === 0 && record?.status !== 'cancelled' && record?.status !== 'reverted'
				? this.withdrawRefusalField(client, p.paymentKey) : {}),
		}
		if (Buffer.byteLength(JSON.stringify(body), 'utf8') > 15 * 1024) {
			throw new SignerError(ErrorCode.INTERNAL, 'CL withdraw proof exceeds its size limit', { reason: 'proof_too_large' })
		}
		return body
	}

	/**
	 * Keeps the last failure of a withdraw key that ended without a transaction record. The map is bounded by CL_WITHDRAW_REFUSAL_MAX: the
	 * oldest key is dropped first. The reason is the POLICY_DENIED reason when there is one, otherwise the error message.
	 */
	private noteWithdrawRefusal(client: string, paymentKey: string, error: unknown): void {
		const name = client + '\n' + paymentKey
		const data = error instanceof SignerError ? (error.data as { reason?: unknown } | undefined) : undefined
		const message = error instanceof Error ? error.message : String(error)
		const reason = classifyClWithdrawFailure(error) === 'STOP' ? 'stop' : typeof data?.reason === 'string' ? data.reason : message.slice(0, 200)
		this.clWithdrawRefusals.delete(name)
		this.clWithdrawRefusals.set(name, { code: error instanceof SignerError ? error.code : ErrorCode.INTERNAL, reason })
		while (this.clWithdrawRefusals.size > CL_WITHDRAW_REFUSAL_MAX) this.clWithdrawRefusals.delete(this.clWithdrawRefusals.keys().next().value!)
	}

	private confirmedUnsentError(error: unknown, wallet: string, lease: ClusterLease, stage: 'gas-limit-refusal' | 'pre-sign-fault' | 'stop-wait' | 'durability-unknown'): SignerError {
		const original = error instanceof SignerError ? error : new SignerError(ErrorCode.UPSTREAM, (error as Error)?.message ?? String(error))
		const data = original.data && typeof original.data === 'object' ? original.data as Record<string, unknown> : {}
		return new SignerError(original.code, original.message, {
			...data, clConfirmedUnsent: { stage, wallet, leaseId: lease.id },
		})
	}

	/** Runs one STOP-observation step of a CL route; a failure is refused as POLICY_DENIED with reason stop. */
	private withdrawStop<T>(step: () => T): T {
		try { return step() } catch (error) { throw withdrawDenied('stop', error) }
	}

	/** Rechecks a STOP lease; a failure is refused as POLICY_DENIED with reason stop, the same refusal at every CL STOP check. */
	private async recheckStop(lease: ClaimStopObservationLease): Promise<void> {
		await lease.recheck().catch((error: unknown) => { throw withdrawDenied('stop', error) })
	}

	/** Runs the policy check of cl-withdraw-v1; a failure is refused as POLICY_DENIED with reason policy. */
	private withdrawPolicy<T>(check: () => T): T {
		try { return check() } catch (error) { throw withdrawDenied('policy', error) }
	}

	/** withdrawMaxItems: the canonical batch bound of the route, capped at CL_WITHDRAW_MAX_ITEMS. 0 when the rule is not canonical. */
	private clWithdrawMaxItems(): number {
		const route = this.config.clSignerPool
		if (!route) return 0
		const grant = this.policy.client(route.client)?.arrays[route.keyArray]
		if (grant?.chains.includes(CL_CHAIN_ID) !== true) return 0
		// A route that does not offer the canonical batch (including a missing fee ceiling) has no bound to report.
		if (!this.clPolicyShape().batch) return 0
		return Math.min(CL_WITHDRAW_MAX_ITEMS, clBatchMaxItems(grant.allow, route.contract))
	}

	/**
	 * signer_getClPaymentProof: the status of a parent request with its failure record. It reads no chain and reports no
	 * block number or hash. An untrusted journal answers UNKNOWN_UNTRUSTED with no optimistic row. An answer over 15 KB fails closed and is never cut.
	 */
	getClPaymentProof(client: string, p: { paymentKey: unknown; requestFingerprint: unknown }, trustedUnix: boolean) {
		if (!trustedUnix || this.config.clSignerPool?.client !== client || !this.clAdmission) throw denied('unified CL observation is unavailable')
		this.authorizeClient(client)
		if (!p || Object.keys(p).sort().join() !== 'paymentKey,requestFingerprint' ||
			typeof p.paymentKey !== 'string' || !/^vdr-settle:0x[0-9a-f]{64}$/.test(p.paymentKey) ||
			typeof p.requestFingerprint !== 'string' || !/^0x[0-9a-f]{64}$/.test(p.requestFingerprint)) {
			throw new SignerError(ErrorCode.INVALID_PARAMS,'invalid CL parent request identity')
		}
		const reservation = { client, paymentKey: p.paymentKey, fingerprint: p.requestFingerprint }
		const status = this.clAdmission.jobStatus({ client, paymentKey: p.paymentKey, fingerprint: p.requestFingerprint })
		const trusted = this.txm.clJournalTrustedNow()
		const projectedStatus = this.clPaymentStatusAfterJournal(reservation,status,trusted)
		const failure = this.clAdmission.failureOf(client, p.paymentKey)
		// A settled parent, or one whose rows are all paid or skipped, is finished only after the journal handoff commits.
		// An untrusted journal reports its last failure, and a parent with no rows is not finished.
		const handoffPending = trusted && this.txm.clTerminalHandoffPending(client, p.paymentKey)
		const finished = trusted && !handoffPending &&
			(projectedStatus.status === 'SETTLED' || (projectedStatus.rows.length > 0 && projectedStatus.rows.every((row) => row.status === 'PAID' || row.status === 'SKIPPED')))
		const reported = handoffPending ? {} : finished && failure.lastFailure !== undefined ? {
			...(failure.failures !== undefined ? { failures: failure.failures } : {}),
			...(failure.cancelledFailures !== undefined ? { cancelledFailures: failure.cancelledFailures } : {}),
		} : failure
		// A HELD row gets a reason only from the current trusted terminal transaction, never from an evictable history cache.
		const rows = handoffPending
			? projectedStatus.rows.map((row) => ({ eventKey: row.eventKey, status: 'UNKNOWN' }))
			: trusted
			? projectedStatus.rows.map((row) => {
				if (row.status !== 'HELD' || row.txHash === undefined) return row
				const reservation = { client, paymentKey: p.paymentKey as string, fingerprint: p.requestFingerprint as string }
				let childId: string | undefined
				try { childId = this.clAdmission!.currentChildForEvent(reservation, row.eventKey, row.txHash) } catch { return row }
				if (!this.txm.isCurrentClTerminal(client, reservation.paymentKey, reservation.fingerprint, childId, row.txHash, ['cancelled', 'reverted'])) return row
				const record = this.txm.getTrustedTransaction(client, childId ?? reservation.paymentKey)
				if (!record) return row
				return { ...row, reason: record.status === 'cancelled' ? 'cancelled' : 'reverted' }
			})
			: projectedStatus.rows.map((row) => ({ eventKey: row.eventKey, status: 'UNKNOWN' }))
		const gasLimitRefusals = trusted ? this.clAdmission!.gasLimitRefusals(client,p.paymentKey,p.requestFingerprint) : []
		if (trusted && gasLimitRefusals.length > 0) {
			const rowsByKey = new Map(projectedStatus.rows.map((row) => [row.eventKey,row.status === 'HELD' && row.txHash === undefined] as const))
			if (projectedStatus.status === 'SETTLED' || gasLimitRefusals.some((group) => group.eventKeys.some((eventKey) => rowsByKey.get(eventKey) !== true))) {
				throw new SignerError(ErrorCode.UPSTREAM,'CL gas-limit proof conflicts with the current settlement row status')
			}
		}
		const body = {
			admissionVersion: CL_JOB_VERSION, paymentKey: p.paymentKey, requestFingerprint: p.requestFingerprint,
			status: !trusted ? 'UNKNOWN_UNTRUSTED' : handoffPending ? 'UNKNOWN' : projectedStatus.status, rows, gasLimitRefusals, ...reported,
			failures: reported.failures ?? [], cancelledFailures: reported.cancelledFailures ?? [],
			...(this.hasGuardedClPolicy() ? { settlementSelector: CL_GUARDED_SELECTOR } : {}),
		}
		// 15 KB is the bound the daemon can read (its own limit is 16 KiB, with headroom). Over it, the answer fails closed.
		if (Buffer.byteLength(JSON.stringify(body), 'utf8') > 15 * 1024) {
			throw new SignerError(ErrorCode.INTERNAL, 'CL payment proof exceeds its size limit', { reason: 'proof_too_large' })
		}
		return body
	}

	private clPaymentStatusAfterJournal(reservation: ClReservation, result: ReturnType<ClAdmission['jobStatus']>, trusted: boolean): ReturnType<ClAdmission['jobStatus']> {
		if (!result.rows.some((row) => row.status === 'PAID' || row.status === 'SKIPPED')) return result
		try {
			const rows = result.rows.map((row) => {
				if (row.status !== 'PAID' && row.status !== 'SKIPPED') return row
				if (!row.txHash) return {eventKey:row.eventKey,status:'UNKNOWN' as const}
				const evidence = this.clAdmission!.jobRowProjectionEvidence(reservation,row.eventKey,row.txHash)
				if (evidence.source === 'missing' || evidence.owner.client !== reservation.client || evidence.owner.paymentKey !== reservation.paymentKey) {
					return {eventKey:row.eventKey,status:'UNKNOWN' as const}
				}
				if (evidence.source === 'legacy') return row
					// Every other PAID or SKIPPED row depends on the journal, so an untrusted journal reports it as UNKNOWN and never as optimistic.
					if (!trusted) return {eventKey:row.eventKey,status:'UNKNOWN' as const}
				if (evidence.source === 'observed_legacy_parent') {
					const record = this.txm.getTrustedTransaction(reservation.client,reservation.paymentKey)
					if (!record || record.client !== reservation.client || record.idempotencyKey !== reservation.paymentKey || record.status !== 'mined' ||
						record.hash.toLowerCase() !== row.txHash.toLowerCase() || record.clReservation?.client !== reservation.client ||
						record.clReservation.paymentKey !== reservation.paymentKey || record.clReservation.fingerprint !== reservation.fingerprint || record.clReservation.childId !== undefined) {
						return {eventKey:row.eventKey,status:'UNKNOWN' as const}
					}
					const raw = Transaction.from(record.raw)
					if (!raw.from || !raw.to || !raw.hash || raw.hash.toLowerCase() !== record.hash.toLowerCase() || Number(raw.chainId) !== record.chainId ||
						raw.from.toLowerCase() !== record.from.toLowerCase() || raw.to.toLowerCase() !== record.to.toLowerCase() || raw.nonce !== record.nonce ||
						raw.value.toString() !== BigInt(record.value).toString() || raw.data.toLowerCase() !== record.data.toLowerCase()) {
						return {eventKey:row.eventKey,status:'UNKNOWN' as const}
					}
					const identity = {chainId:Number(raw.chainId),from:raw.from,to:raw.to,nonce:raw.nonce,value:raw.value.toString(),data:raw.data,hash:raw.hash}
					if (!this.clAdmission!.legacyReceiptBinding(reservation,record.from,record.nonce,record.hash,identity)) return {eventKey:row.eventKey,status:'UNKNOWN' as const}
					return row
				}
				if (evidence.source !== 'row' || evidence.owner.childId !== evidence.childId) return {eventKey:row.eventKey,status:'UNKNOWN' as const}
				const record = this.txm.getTrustedTransaction(reservation.client,evidence.childId)
				if (!record || record.status !== 'mined' || record.hash.toLowerCase() !== row.txHash.toLowerCase()) return {eventKey:row.eventKey,status:'UNKNOWN' as const}
				return row
			})
			const status = rows.length > 0 && rows.every((row) => row.status === 'PAID') ? 'SETTLED' :
				rows.some((row) => row.status === 'UNKNOWN') ? 'UNKNOWN' :
				rows.some((row) => row.status === 'PENDING' || row.status === 'SIGNED') ? 'PENDING' : 'HELD'
			return {status,rows}
		} catch {
			return {status:'UNKNOWN',rows:result.rows.map((row) => row.status === 'PAID' || row.status === 'SKIPPED' ? {eventKey:row.eventKey,status:'UNKNOWN' as const} : row)}
		}
	}

	getClPayment(client: string, p: { paymentKey: unknown; requestFingerprint: unknown }, trustedUnix: boolean) {
		if (!trustedUnix || this.config.clSignerPool?.client !== client || !this.clAdmission) throw denied('unified CL observation is unavailable')
		this.authorizeClient(client)
		if (!p || Object.keys(p).sort().join() !== 'paymentKey,requestFingerprint' ||
			typeof p.paymentKey !== 'string' || !/^vdr-settle:0x[0-9a-f]{64}$/.test(p.paymentKey) ||
			typeof p.requestFingerprint !== 'string' || !/^0x[0-9a-f]{64}$/.test(p.requestFingerprint)) {
			throw new SignerError(ErrorCode.INVALID_PARAMS,'invalid CL parent request identity')
		}
		const reservation = { client, paymentKey: p.paymentKey, fingerprint: p.requestFingerprint }
		const result = this.clAdmission.jobStatus({ client, paymentKey: p.paymentKey, fingerprint: p.requestFingerprint })
		const visible = this.txm.clTerminalHandoffPending(client, p.paymentKey)
		const projectedResult = this.clPaymentStatusAfterJournal(reservation,result,this.txm.clJournalTrustedNow())
		return {
			admissionVersion: CL_JOB_VERSION, paymentKey: p.paymentKey, requestFingerprint: p.requestFingerprint,
			...(visible ? { status: 'UNKNOWN', rows: result.rows.map((row) => ({ eventKey: row.eventKey, status: 'UNKNOWN' })) } : projectedResult),
			...(this.hasGuardedClPolicy() ? { settlementSelector: CL_GUARDED_SELECTOR } : {}),
		}
	}

	/** Shape of the CL route's rules on the settlement contract: guarded settle rules and the canonical batch withdraw rule. */
	private clPolicyShape(): { guarded: boolean; batch: boolean } {
		const route = this.config.clSignerPool
		const none = { guarded: false, batch: false }
		if (!route) return none
		const grant = this.policy.client(route.client)?.arrays[route.keyArray]
		if (grant?.chains.includes(CL_CHAIN_ID) !== true) return none
		const shape = clRouteShape(grant.allow, route.contract)
		// The batch rule also needs the 0.03 Gwei fee ceiling on chain 224422. Without it batch is false and withdraw is not offered.
		return { guarded: shape.guarded, batch: shape.batch && clBatchPriceCapOk(grant.maxGasPriceGwei) }
	}

	private hasGuardedClPolicy(): boolean {
		return this.clPolicyShape().guarded
	}

	/** Q_sign: children queued for a signing wallet plus cluster requests still waiting for one. Local counts only; no chain read. */
	private signQueueDepth(): number {
		// A child that waits in the cluster is still `queued` in the admission ledger until it signs. It is counted once, as the cluster request.
		const waiting = this.clCluster?.pendingKeys() ?? []
		return (this.clAdmission?.queuedChildCountExcept(waiting) ?? 0) + waiting.length
	}

	/**
	 * Gas standby descriptor of one CL run. No earlier trusted record means a first hand-off. A cancelled (terminal) record is a
	 * reissue of a first hand-off. Any other record is a replay or a replacement, which the gate does not judge.
	 */
	private clRunGas(gasRequestId: string, prior: { status: string } | undefined): ClusterGas {
		const capWei = BigInt(Math.round(CL_WITHDRAW_MAX_GAS_PRICE_GWEI * 1e9))
		if (!prior) return { gasRequestId, capWei, hand: 'first' }
		if (prior.status === 'cancelled') return { gasRequestId, capWei, hand: 'first', reissue: true }
		return { gasRequestId, capWei, hand: 'replacement' }
	}

	/** Check at allocation, including reissues already waiting in the FIFO. Missing facts never open the gate. */
	private clCapacityReady(pool: ClSignerPool): boolean {
		if (!this.clListenersReady()) return false
		try {
			const usable = pool.usableCount()
			return Number.isSafeInteger(usable) && usable >= 2
		} catch { return false }
	}

	private canTakeClLease(pool: ClSignerPool): boolean {
		if (this.state !== 'unlocked' || !this.clDispatchEnabled() || this.clStop.admissionGeneration() === null ||
			this.config.clSignerPool?.clusterTopUp !== true || !this.clLineGate.decide(CL_PAYMENT_LINE, 'lease').allow ||
			pool !== this.clPool || !this.clCapacityReady(pool)) return false
		try {
			// Check the same projection as the send path before reserving a Gas slot.
			this.openClStop({ client: pool.config.client, array: pool.config.keyArray, chainId: CL_CHAIN_ID,
				to: pool.config.contract, idempotencyKey: 'vdr-settle:cl-pool-stop-check' }).close()
			return true
		} catch { return false }
	}

	private createClCluster(pool: ClSignerPool): WalletCluster {
		return new WalletCluster({
			completion: (wallet) => this.clWalletCompletion(wallet),
			// The PM, the settlement contract and denied addresses are never signing wallets.
			forbidden: () => {
				const list = [pool.config.contract, ...this.denied]
				// The PM comes from the cache taken at unlock: it stays excluded while locked, including across the await in admitClWallet.
				if (this.pmAddress !== undefined) list.push(this.pmAddress)
				return list
			},
			// Queued requests are not leased while the CL scope is stopped. The admission generation is null unless the fence is open.
			// No wallet is leased while the cluster top-up switch is off, since no cluster wallet could be topped up.
			mayLease: () => this.canTakeClLease(pool),
			stateVersion: () => `${this.clListenerGeneration}:${pool.qualificationVersion()}:${this.clCluster?.status().membershipVersion ?? 0}:${this.clLineGate.decide(CL_PAYMENT_LINE, 'lease').allow}:${this.clStop.admissionGeneration() ?? ''}`,
			audit: (event) => this.audit.write(event as never),
			// Q_sign is evaluated on queue events only: every enqueue and lease of a cluster request reports here.
			queueChanged: () => pool.noteQueue(),
			parkMs: 60_000,
			priceBackoffMs: 1_000,
			// Gas standby gate for first hand-offs. The market price is read through the signer's own provider on the gate's 10-second cadence.
			gasStandby: new ClGasStandbyGate({ lineId: CL_PAYMENT_LINE }),
			readMarketPrice: async () => (await this.txm.provider(CL_CHAIN_ID).getFeeData()).gasPrice ?? null,
		})
	}

	/**
	 * Resolves once the wallet has no unfinished signed transaction (the txManager record is terminal and the receipt finalized).
	 * The wallet then returns to the queue. Its Gas is not read here: a low balance was requested at its signing read.
	 */
	private async clWalletCompletion(wallet: string): Promise<void> {
		// Event-driven: no timer. A terminal save or a pre-signature release re-reads the wallet's in-flight count.
		await this.clCompletion.untilIdle(wallet)
		// Another wallet's completion is an event: held top-ups get one retry each.
		this.gasKeeper.retryClusterHolds(wallet)
		// No balance read and no top-up wait at completion: the signing read already requested any top-up.
	}

	/**
	 * Admits ACTIVE settlement wallets to the cluster. It runs once per unlock, never on a timer: a member not yet
	 * in the cluster is checked once for its redeem role, then its balance is read once and recorded. A low balance requests its top-up, and
	 * a wallet below the minimum Gas joins only after that top-up is confirmed. A wallet with an open signed transaction joins after its completion.
	 * With the cluster top-up switch off, nothing is admitted.
	 */
	private syncClWallets(): void {
		const pool = this.clPool
		const cluster = this.clCluster
		if (!pool || !cluster || this.state !== 'unlocked') return
		// Unlock is a one-time operator event, so its sweep is never merged into the window of an earlier event.
		this.gasKeeper.retryClusterHoldsNow()
		void this.rehydrateClPool(pool, cluster)
		this.reassessCancelledWithdraws()
	}

	private async rehydrateClPool(pool: ClSignerPool, cluster: WalletCluster): Promise<void> {
		const epoch = pool.currentCacheEpoch()
		await pool.rehydratePendingFacts(
			() => this.clReplenisher?.kick('unlock-hydrated'),
			{ onLaneReady: (lane) => this.onClLaneReady(lane, epoch) },
		)
		if (this.state !== 'unlocked' || pool.currentCacheEpoch() !== epoch) return
		for (const wallet of pool.activeAddresses()) {
			this.onClLaneReady(pool.laneReadiness(wallet), epoch)
		}
		cluster.wake()
		this.reassessCancelledWithdraws()
		this.reportQueuedWithdrawReadFault()
		this.scheduleClDispatch()
		this.clReplenisher?.kick('unlock-hydrated')
	}

	private onClLaneReady(lane: ClLaneReadiness, expectedEpoch?: number): void {
		const pool = this.clPool
		const cluster = this.clCluster
		if (!pool || !cluster || this.state !== 'unlocked') return
		if (expectedEpoch !== undefined && pool.currentCacheEpoch() !== expectedEpoch) return
		if (!lane.withdraw && !lane.settlement) return
		cluster.unpark?.(lane.wallet)
		if (!cluster.hasMember(lane.wallet)) {
			void this.admitClusterWallet(pool, cluster, lane.wallet).catch((error: unknown) => {
				this.audit.write({ event: 'cl.cluster.admit_wait', wallet: lane.wallet, reason: (error as Error).message } as never)
			})
		} else {
			cluster.wake()
			this.reassessCancelledWithdraws()
			this.scheduleClDispatch()
			this.clReplenisher?.kick('unlock-hydrated')
		}
	}

	/** Reads one member's admin fact after an admission or grant event. A failed read is audited and leaves the member's admin fact unknown. */
	private noteClAdmin(pool: ClSignerPool, wallet: string, kickSource: 'unlock-hydrated' | 'grant-terminal' = 'unlock-hydrated'): void {
		const epoch = pool.currentCacheEpoch()
		pool.readAdmin(wallet).then(() => {
			if (this.state !== 'unlocked' || pool.currentCacheEpoch() !== epoch) return
			this.clCluster?.unpark?.(wallet)
			this.clCluster?.wake()
			this.reassessCancelledWithdraws()
			this.scheduleClDispatch()
			this.clReplenisher?.kick(kickSource)
		}).catch((error: unknown) => {
			if (this.state !== 'unlocked' || pool.currentCacheEpoch() !== epoch) return
			this.clCluster?.wake()
			this.audit.write({ event: 'cl.pool.admin_read_failed', reason: (error as Error).message } as never)
			this.reportQueuedWithdrawReadFault()
			this.clReplenisher?.kick(kickSource)
		})
	}

	/** Reassesses queued cancellation retries and hydrates unknown withdrawal facts only on explicit readiness events. */
	private reassessCancelledWithdraws(): void {
		const pool = this.clPool
		const cluster = this.clCluster
		if (!pool || !cluster || this.state !== 'unlocked') return
		for (const [seen, entry] of this.clWithdrawQueued) {
			if (entry.phase !== 'queued') continue
			if (!pool.withdrawWalletAssessment().complete) this.ensureClWithdrawAdminFacts(pool, cluster)
			const split = seen.indexOf('\n')
			if (split < 0) continue
			const client = seen.slice(0, split)
			const key = seen.slice(split + 1)
			if (this.txm.clWithdrawRecord(client, key).record?.status === 'cancelled') this.ensureClWithdrawAdminFacts(pool, cluster)
		}
		cluster.wake()
	}

	/** Sends a required pre-lease pool read fault to each still-waiting accepted withdraw whose proof is blocked by that read. */
	private reportQueuedWithdrawReadFault(): void {
		const pool = this.clPool
		const cluster = this.clCluster
		if (!pool || !cluster) return
		if (pool.hasInFlightAdminRead()) return
		for (const entry of this.clWithdrawQueued.values()) {
			if (entry.phase !== 'queued') continue
			void pool.assessWithdrawWallets().then(() => undefined).catch((error: unknown) => {
				if (!(error instanceof SignerError)) return
				const data = error.data && typeof error.data === 'object' ? error.data as Record<string,unknown> : {}
				if (data.clLastFailure !== true || data.clFailureKind !== 'O1') return
				const delivered = new SignerError(error.code,error.message,{ ...data,clPreLeaseReadFailure:true })
				cluster.failQueued?.(entry.paymentKey,delivered)
			})
		}
	}

	/**
	 * Admits one ACTIVE pool member to the cluster, the way the unlock sync does: a member not yet in the cluster is checked once
	 * for its redeem role; if it has the role, its balance is recorded and a low balance requests its top-up. It then joins the
	 * queue. Other addresses, and members already in the cluster, are ignored. It runs on an event (unlock or a mined grant), never on a timer.
	 */
	private admitClWallet(wallet: string): void {
		const pool = this.clPool
		const cluster = this.clCluster
		if (!pool || !cluster || this.state !== 'unlocked') return
		if (!pool.activeAddresses().some((member) => member.toLowerCase() === wallet.toLowerCase())) return
		const epoch = pool.currentCacheEpoch()
		void pool.rehydrateWalletFacts(wallet, (lane) => this.onClLaneReady(lane, epoch)).then(() => {
			if (this.state !== 'unlocked' || pool.currentCacheEpoch() !== epoch) return
			this.onClLaneReady(pool.laneReadiness(wallet), epoch)
			this.reportQueuedWithdrawReadFault()
			this.clReplenisher?.kick('unlock-hydrated')
		}).catch((error: unknown) => {
			if (this.state !== 'unlocked' || pool.currentCacheEpoch() !== epoch) return
			this.audit.write({ event: 'cl.cluster.admit_read_failed', reason: (error as Error).message } as never)
			this.reportQueuedWithdrawReadFault()
			this.clReplenisher?.kick('unlock-hydrated')
		})
	}

	/** Reads unknown withdrawal admin facts only on an accepted withdrawal event; no role sweep is added to unlock or dispatch ticks. */
	private ensureClWithdrawAdminFacts(pool: ClSignerPool, cluster: WalletCluster): void {
		const epoch = pool.currentCacheEpoch()
		for (const wallet of pool.activeAddresses()) {
			const key = `${epoch}:${wallet.toLowerCase()}`
			if (pool.adminFactKnown(wallet) || this.clWithdrawAdminReads.has(key)) continue
			this.clWithdrawAdminReads.add(key)
			void pool.readAdmin(wallet).then(async (admin) => {
				if (this.state !== 'unlocked' || pool.currentCacheEpoch() !== epoch) return
				if (admin && !cluster.hasMember(wallet)) await this.admitClusterWallet(pool, cluster, wallet)
			}).catch((error: unknown) => {
				if (this.state !== 'unlocked' || pool.currentCacheEpoch() !== epoch) return
				this.audit.write({ event: 'cl.pool.admin_read_failed', reason: (error as Error).message } as never)
				this.reportQueuedWithdrawReadFault()
			}).finally(() => {
				this.clWithdrawAdminReads.delete(key)
				if (this.state !== 'unlocked' || pool.currentCacheEpoch() !== epoch) return
				cluster.wake()
				this.scheduleClDispatch()
				this.reportQueuedWithdrawReadFault()
			})
		}
	}

	/**
	 * A PM grant of addAdmin(wallet) to the VDR, mined successfully and signed by the PM, admits the wallet at once. Records of any
	 * other client, status, target or selector are ignored. The PM itself is never admitted: it is not an ACTIVE pool member.
	 */
	private onPmGrantTerminal(rec: TxRecord): void {
		if (rec.status !== 'mined' || rec.client !== PM_GRANT_CLIENT || rec.chainId !== PM_GRANT_CHAIN_ID) return
		if (rec.to.toLowerCase() !== PM_GRANT_VDR.toLowerCase() || rec.data.slice(0, 10) !== PM_GRANT_SELECTOR) return
		let pm: string
		try { pm = getAddress(this.requireUnlocked().pm) } catch { return }
		if (rec.from.toLowerCase() !== pm.toLowerCase()) return
		const target = grantedAdminTarget(rec.data)
		if (target === null || target.toLowerCase() === pm.toLowerCase()) return
		this.clPool?.invalidateFact(target, 'admin-role-read')
		this.admitClWallet(target)
		this.clReplenisher?.kick('grant-terminal')
	}

	/** Registers the deferred CL listener opener (rpcServer). Idempotent replace. */
	registerClListenerOpener(opener: () => void): void {
		this.clListenerOpener = opener
	}

	/** The paired Unix and loopback TLS listeners are healthy only as a group. */
	setClListenersReady(ready: boolean, unexpectedClose = false): void {
		const lostReady = this.clListenersOpened && !ready
		const changed = this.clListenersOpened !== ready
		if (changed) this.clListenerGeneration++
		this.clListenersOpened = ready
		this.guardedClIngress?.setListening(ready)
		if (ready && changed) this.audit.write({ event: 'cl.listeners.opened' })
		if (ready && changed) {
			this.clReplenisher?.kick('event')
			this.clCluster?.wake()
			this.scheduleClDispatch()
		}
		if (!ready) {
			this.clLineGate.invalidateInFlight(Date.now())
			if (unexpectedClose && lostReady) this.clReplenisher?.kick('listener-down')
		}
	}

	clListenersReady(): boolean { return this.clListenersOpened }
	clListenerEpoch(): number { return this.clListenerGeneration }

	/** Attempts to open both deferred CL listeners. Safe to retry after a bind failure. */
	openClListeners(): void {
		if (this.clListenersOpened) return
		try {
			this.clListenerOpener?.()
		} catch (error: unknown) {
			this.audit.write({ event: 'cl.listeners.open_failed', reason: (error as Error).message })
		}
	}

	/**
	 * Reconciles pending/sent/uncertain PM grants for pool-related targets. Read-only; never signs.
	 * Confirmed grants admit the wallet the same way a mined grant does.
	 */
	private async reconcileClPendingGrants(): Promise<void> {
		if (this.state !== 'unlocked' || !this.clPool) return
		const path = join(this.config.dataDir, 'pm-grant-admin.json')
		let state: Record<string, { status?: string }>
		try {
			state = JSON.parse(readFileSync(path, 'utf8')) as Record<string, { status?: string }>
		} catch {
			return
		}
		for (const [target, rec] of Object.entries(state)) {
			const status = rec?.status
			if (status !== 'pending' && status !== 'sent' && status !== 'uncertain') continue
			try {
				await this.pmReconcile(target)
			} catch {
				// Leave for the next tick; do not block replenish on a single bad record.
			}
		}
	}

	/**
	 * Admits one member whose wallet has no unfinished transaction. Its Gas is read once and recorded. Below the threshold a top-up is requested. A wallet
	 * below the minimum Gas joins only once that top-up is confirmed; a wallet at or above the minimum joins at once, its top-up running beside it.
	 */
	private async admitClusterWallet(pool: ClSignerPool, cluster: WalletCluster, wallet: string): Promise<void> {
		// With the switch off, admission reads no balance, requests no top-up and adds no wallet.
		if (this.config.clSignerPool?.clusterTopUp !== true) {
			this.audit.write({ event: 'cl.cluster.topup.disabled', chainId: CL_CLUSTER_CHAIN_ID, address: wallet.toLowerCase() })
			return
		}
		const epoch = pool.currentCacheEpoch()
		await this.clWalletCompletion(wallet)
		if (this.state !== 'unlocked' || pool.currentCacheEpoch() !== epoch) return
		let balance = pool.knownBalance(wallet)
		if (balance === undefined) {
			try { balance = await this.gasKeeper.readClusterBalance(wallet) }
			catch (error) {
				if (this.state === 'unlocked' && pool.currentCacheEpoch() === epoch) {
					pool.noteRequiredReadFailure(wallet,'admission-balance-read')
					this.reportQueuedWithdrawReadFault()
				}
				throw error
			}
			if (this.state !== 'unlocked' || pool.currentCacheEpoch() !== epoch) return
			pool.noteBalance(wallet, balance)
		}
		if (clusterTopUpNeeded(balance)) {
			const funded = this.gasKeeper.holdClusterWallet(wallet)
			if (balance < BigInt(pool.config.minGasBalanceWei)) {
				await funded
				if (this.state !== 'unlocked' || pool.currentCacheEpoch() !== epoch) return
			}
		}
		cluster.addWallet(wallet)
		this.scheduleClDispatch()
	}

	/**
	 * Observes a balance that the payment path read for a signing wallet, before its signature. A cluster member's balance is recorded, and below the
	 * threshold its top-up is requested without awaiting it, so the payment never waits for the PM. It acts only for an unlocked signer with the cluster
	 * top-up switch on, on the CL chain, and only for cluster members.
	 */
	private observeSigningBalance(chainId: number, from: string, balanceWei: bigint): void {
		const pool = this.clPool
		const cluster = this.clCluster
		if (!pool || !cluster || this.state !== 'unlocked' || chainId !== CL_CLUSTER_CHAIN_ID || this.config.clSignerPool?.clusterTopUp !== true) return
		const wallet = this.clusterMemberOf(from)
		if (wallet === undefined) return
		pool.noteBalance(wallet, balanceWei)
		cluster.wake()
		this.scheduleClDispatch()
		this.clReplenisher?.kick('balance')
		if (!clusterTopUpNeeded(balanceWei)) return
		this.audit.write({ event: 'cl.cluster.gas.low', chainId, address: wallet.toLowerCase(), balanceWei: balanceWei.toString() } as never)
		void this.gasKeeper.holdClusterWallet(wallet)
	}

	/**
	 * The cluster member that this address names, in the exact form the cluster holds it: the registry form, found by a case-insensitive match. Undefined
	 * when the address is not a member in any state. Reads memory only.
	 */
	private clusterMemberOf(address: string): string | undefined {
		const pool = this.clPool
		const cluster = this.clCluster
		if (!pool || !cluster) return undefined
		let members: string[]
		try {
			members = pool.activeAddresses()
		} catch {
			return undefined
		}
		const lower = address.toLowerCase()
		const member = members.find((candidate) => candidate.toLowerCase() === lower)
		return member !== undefined && cluster.hasMember(member) ? member : undefined
	}

	/** True when the address is a cluster member in any state. Reads memory only. */
	private isClusterMember(address: string): boolean {
		try {
			return this.clusterMemberOf(address) !== undefined
		} catch {
			return false
		}
	}

	private recoverClGasRefusalIntents(): void {
		const admission = this.clAdmission
		if (!admission) return
		let keys: string[]
		try { keys = this.clStop.pendingIntentKeys() }
		catch (error) {
			this.audit.write({ event: 'cl.gas-refusal.recovery-unavailable', reason: (error as Error).message })
			return
		}
		for (const key of keys) {
			const withdrawPrefix = 'cl-withdraw-gas-refusal:'
			const settlementPrefix = 'cl-gas-refusal:'
			if (!key.startsWith(withdrawPrefix) && !key.startsWith(settlementPrefix)) continue
			if (this.clGasRefusalRecovery.has(key)) continue
			this.clGasRefusalRecovery.add(key)
			void this.clStop.recoverIntent(CL_SCOPE,key,() => {
				if (key.startsWith(settlementPrefix)) return admission.gasLimitRefusalIntentOutcomeByChild(key.slice(settlementPrefix.length))
				const paymentKey = key.slice(withdrawPrefix.length)
				const refusal = admission.gasLimitWithdrawRefusal(CL_SCOPE.client,paymentKey)
				if (refusal) return admission.gasLimitWithdrawIntentOutcome(CL_SCOPE.client,paymentKey,refusal.requestFingerprint)
				const prior = this.txm.clWithdrawRecord(CL_SCOPE.client,paymentKey)
				return prior.trusted && !prior.record ? 'not-committed' : 'unknown'
			}).then((outcome) => {
				if (outcome === 'unknown') this.audit.write({ event: 'cl.gas-refusal.recovery-wait', key })
			}).catch((error: unknown) => {
				this.audit.write({ event: 'cl.gas-refusal.recovery-wait', key, reason: (error as Error).message })
			}).finally(() => this.clGasRefusalRecovery.delete(key))
		}
	}

	private resumeClGasRefusalIntents(): void {
		const admission = this.clAdmission
		if (!admission) return
		let jobs: ClJobChild[]
		try { jobs = admission.gasLimitRefusalJobs() }
		catch (error) {
			this.audit.write({ event: 'cl.gas-refusal.recovery-unavailable', reason: (error as Error).message })
			return
		}
		for (const job of jobs) {
			const effectKey = 'cl-gas-refusal:' + job.childId
			try { if (!this.clStop.hasIntent(effectKey)) continue }
			catch (error) {
				this.audit.write({ event: 'cl.gas-refusal.recovery-unavailable', paymentKey: job.paymentKey, reason: (error as Error).message })
				continue
			}
			if (this.clGasRefusalRecovery.has(effectKey)) continue
			this.clGasRefusalRecovery.add(effectKey)
			const data = clChildCalldata(job.call.data,job.indexes,job.call.sources.map((row) => row.beneficiary))
			const request: SendRequest = {
				client: job.client, array: job.call.array, chainId: CL_CHAIN_ID, to: job.call.to, data, value: 0n, candidates: [], maxInflightPerKey: 1,
				idempotencyKey: job.childId, clReservation: { client: job.client, paymentKey: job.paymentKey, fingerprint: job.fingerprint, childId: job.childId },
			}
			void this.clStop.withWork(CL_SCOPE, async (work) => {
				if (!work) throw denied('CL scope is stopped, changing or cannot be verified')
				const stop = this.withdrawStop(() => this.openClStop(request))
				try {
					await this.recheckStop(stop)
					await work.effect(effectKey, async () => {
						await this.recheckStop(stop)
						return admission.recordGasLimitRefusal(job,admission.childPayees(job).map((row) => row.eventKey))
					}, (result) => result === true, true)
				} finally { stop.close() }
		}).catch((error: unknown) => {
			this.audit.write({ event: 'cl.gas-refusal.recovery-wait', paymentKey: job.paymentKey, child: job.childId, reason: (error as Error).message })
		}).finally(() => this.clGasRefusalRecovery.delete(effectKey))
		}
	}

	private sanitizeClStopWatchReason(prefix: 'create' | 'runtime_error' | 'abnormal_close', error?: unknown): string {
		if (prefix === 'abnormal_close') return 'abnormal_close'
		const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
		if (typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code)) return `${prefix}:${code}`
		return prefix === 'create' ? 'create_failed' : 'runtime_error'
	}

	private clearClStopWatchRebuildTimer(): void {
		if (this.clStopWatchRebuildTimer) clearTimeout(this.clStopWatchRebuildTimer)
		this.clStopWatchRebuildTimer = undefined
	}

	private clearClStopFallbackTimer(): void {
		if (this.clStopFallbackTimer) clearTimeout(this.clStopFallbackTimer)
		this.clStopFallbackTimer = undefined
	}

	private syncClStopFallbackTimer(): void {
		const shouldArm = this.clDispatchEnabled() && (this.clStopWatchDegraded || this.clStopBlockedJobs.size > 0)
		if (!shouldArm) {
			this.clearClStopFallbackTimer()
			return
		}
		if (!this.clStopFallbackTimer) this.armClStopFallbackTimer(this.clStopWatchGeneration)
	}

	private armClStopFallbackTimer(generation: number): void {
		if (!this.clDispatchEnabled() || this.clStopWatchGeneration !== generation || this.clStopFallbackTimer) return
		const timer = setTimeout(() => {
			if (this.clStopFallbackTimer === timer) this.clStopFallbackTimer = undefined
			void this.runClStopFallbackCheck(generation)
		}, 60_000)
		timer.unref?.()
		this.clStopFallbackTimer = timer
	}

	private async runClStopFallbackCheck(generation: number): Promise<void> {
		if (!this.clDispatchEnabled() || this.clStopWatchGeneration !== generation) return
		if (this.state === 'unlocked' && this.guardedClIngress?.isListening()) {
			try {
				const lease = this.openClStop({
					client: CL_SCOPE.client,
					array: CL_SCOPE.array,
					chainId: CL_CHAIN_ID,
					to: this.config.clSignerPool?.contract ?? PM_GRANT_VDR,
					idempotencyKey: 'cl-stop-fallback-recheck',
					method: 'clStopFallback.recheck',
				})
				try { await lease.recheck() }
				finally { lease.close() }
			} catch { /* STOP active or observation unavailable; re-evaluate existing jobs below */ }
			if (!this.clDispatchEnabled() || this.clStopWatchGeneration !== generation) return
			this.clCluster?.wake()
			this.scheduleClDispatch()
			this.clReplenisher?.kick('event')
		}
		if (!this.clDispatchQueued && !this.clDispatchRunning) this.syncClStopFallbackTimer()
	}

	private reportClStopWatchDegraded(reason: string): void {
		const now = Date.now()
		const shouldReport = !this.clStopWatchDegraded ||
			this.clStopWatchDegradedReason !== reason ||
			this.clStopWatchLastDegradedReportAt === undefined ||
			now - this.clStopWatchLastDegradedReportAt >= 600_000
		this.clStopWatchDegraded = true
		this.clStopWatchDegradedReason = reason
		if (!shouldReport) return
		this.clStopWatchLastDegradedReportAt = now
		this.audit.write({ event: 'cl.stop.watch_degraded', reason })
		this.alerter.send('warn', 'cl-stop-watch-degraded', `CL STOP projection watcher degraded (${reason})`)
	}

	private scheduleClStopWatchRebuild(generation: number): void {
		if (!this.clDispatchEnabled() || this.clStopWatchGeneration !== generation || this.clStopWatchRebuildTimer) return
		const delayMs = this.clStopWatchBackoffMs
		this.clStopWatchBackoffMs = Math.min(60_000, this.clStopWatchBackoffMs * 2)
		const timer = setTimeout(() => {
			if (this.clStopWatchRebuildTimer === timer) this.clStopWatchRebuildTimer = undefined
			if (!this.clDispatchEnabled() || this.clStopWatchGeneration !== generation || this.clStopWatcher) return
			this.attemptStartClStopWatcher(generation, true)
		}, delayMs)
		timer.unref?.()
		this.clStopWatchRebuildTimer = timer
	}

	private handleClStopWatchFailure(generation: number, prefix: 'create' | 'runtime_error' | 'abnormal_close', error?: unknown): void {
		if (!this.clDispatchEnabled() || this.clStopWatchGeneration !== generation) return
		const existing = this.clStopWatcher
		this.clStopWatcher = undefined
		if (existing) {
			try { existing.close() } catch { /* ignore close error on degraded watcher */ }
		}
		this.reportClStopWatchDegraded(this.sanitizeClStopWatchReason(prefix, error))
		this.syncClStopFallbackTimer()
		this.scheduleClStopWatchRebuild(generation)
	}

	private async recheckClStopAndSchedule(generation: number): Promise<void> {
		try {
			const lease = this.openClStop({
				client: CL_SCOPE.client,
				array: CL_SCOPE.array,
				chainId: CL_CHAIN_ID,
				to: this.config.clSignerPool?.contract ?? PM_GRANT_VDR,
				idempotencyKey: 'cl-stop-watcher-recheck',
				method: 'clStopWatcher.recheck',
			})
			try { await lease.recheck() }
			finally { lease.close() }
		} catch { /* STOP active or observation unavailable; dispatch still re-evaluates */ }
		if (!this.clDispatchEnabled() || this.clStopWatchGeneration !== generation) return
		this.clCluster?.wake()
		this.scheduleClDispatch()
		this.clReplenisher?.kick('event')
	}

	private attemptStartClStopWatcher(generation: number, fromRebuild: boolean): void {
		const projectionFile = this.config.claimStopObservation?.projectionFile
		if (!projectionFile || this.clStopWatcher || !this.clDispatchEnabled() || this.clStopWatchGeneration !== generation) return
		const dir = dirname(projectionFile)
		const target = basename(projectionFile)
		try {
			const watcher = watch(dir, (_eventType, filename) => {
				if (filename && filename !== target) return
				this.clCluster?.wake()
				this.scheduleClDispatch()
				this.clReplenisher?.kick('event')
			})
			watcher.on('error', (error: unknown) => {
				if (this.clStopWatcher !== watcher) return
				this.handleClStopWatchFailure(generation, 'runtime_error', error)
			})
			watcher.on('close', () => {
				if (this.clStopWatcher !== watcher) return
				this.handleClStopWatchFailure(generation, 'abnormal_close')
			})
			watcher.unref?.()
			this.clStopWatcher = watcher
			this.clearClStopWatchRebuildTimer()
			const wasDegraded = this.clStopWatchDegraded
			this.clStopWatchDegraded = false
			this.clStopWatchDegradedReason = undefined
			this.clStopWatchLastDegradedReportAt = undefined
			this.clStopWatchBackoffMs = 1_000
			this.syncClStopFallbackTimer()
			if (fromRebuild || wasDegraded) {
				this.audit.write({ event: 'cl.stop.watch_restored' })
				void this.recheckClStopAndSchedule(generation)
			}
		} catch (error: unknown) {
			this.handleClStopWatchFailure(generation, 'create', error)
		}
	}

	private startClStopWatcher(): void {
		if (!this.config.claimStopObservation?.projectionFile || this.clStopWatcher) return
		this.attemptStartClStopWatcher(this.clStopWatchGeneration, false)
	}

	private clDispatchEnabled(): boolean {
		return this.clDispatchStarted || this.clWorker !== undefined
	}

	private scheduleClDispatch(): void {
		if (!this.clDispatchEnabled()) return
		if (this.clDispatchRunning) {
			this.clDispatchPending = true
			return
		}
		if (this.clDispatchQueued) return
		this.clDispatchQueued = true
		queueMicrotask(() => {
			this.clDispatchQueued = false
			this.runClDispatchLoop()
		})
	}

	private runClDispatchLoop(): void {
		for (let pass = 0; pass < 8; pass++) {
			this.clDispatchPending = false
			this.dispatchClJobs()
			if (!this.clDispatchPending || !this.clDispatchEnabled()) break
		}
		this.syncClStopFallbackTimer()
	}

	private isDispatchBlockingError(error: unknown): boolean {
		if (isStructuredStopObservationFailure(error)) return true
		if (!(error instanceof SignerError)) return false
		const data = error.data as { reason?: unknown; clFailureKind?: unknown } | undefined
		if (data?.clFailureKind === 'STOP' || data?.clFailureKind === 'O1' || data?.reason === 'stop' || data?.reason === 'line') return true
		return error.code === ErrorCode.NO_IDLE_KEY || error.message.includes('awaits an eligible signing wallet') ||
			error.message.includes('waits for a fully qualified signing wallet')
	}

	private dispatchClJobs(): void {
		if (!this.guardedClIngress?.isListening() || !this.clDispatchEnabled() || this.state !== 'unlocked' || !this.clPool || !this.clAdmission) return
		if (this.clDispatchRunning) {
			this.clDispatchPending = true
			return
		}
		this.clDispatchRunning = true
		try {
			this.recoverClGasRefusalIntents()
			this.resumeClGasRefusalIntents()
			// Re-evaluate the queue on event dispatch so requests resume as soon as STOP or line gates open.
			this.clCluster?.wake()
			const parallelism = Math.min(32, Math.max(this.clPool.config.maxWallets, this.clPool.config.growAtPending))
			if (this.clActiveChildren.size >= parallelism) return
			try {
				let jobs = this.clAdmission.nextJobs(parallelism, this.clWorkerCursor)
				if (this.clWorkerCursor !== 0 && jobs.length < parallelism) {
					this.clWorkerCursor = 0
					const wrapped = this.clAdmission.nextJobs(parallelism, 0)
					const seen = new Set(jobs.map((entry) => entry.job.childId))
					for (const entry of wrapped) {
						if (jobs.length >= parallelism) break
						if (!seen.has(entry.job.childId)) {
							seen.add(entry.job.childId)
							jobs = [...jobs, entry]
						}
					}
				}
				// Settlement children leave the admission queue here: a queue event for Q_sign.
				if (jobs.length > 0) this.clPool.noteQueue()
				if (jobs.length === 0) this.clWorkerCursor = 0
				for (const { sequence, job } of jobs) {
					if (this.clActiveChildren.size >= parallelism) break
					this.clWorkerCursor = sequence
					if (this.clActiveChildren.has(job.childId)) continue
					this.clActiveChildren.add(job.childId)
					let madeProgress = false
					// The job scope covers preparation only. Waiting for a wallet and sending run outside it.
					void this.clStop.withWork(CL_SCOPE, async (work) => {
						if (!work) throw denied('CL background work requires the durable stop scope')
						return this.runClChild(job, work)
					}).then(async (plan) => {
						if (plan) await this.sendClChild(job, plan)
						this.clStopBlockedJobs.delete(job.childId)
						madeProgress = true
					}).catch((error: unknown) => {
						// Only explicit real pre-sign RPC failures and durable policy refusals enter lastFailure; waits never do.
						const data = error instanceof SignerError ? error.data as { clLastFailure?: unknown; clFailureKind?: unknown } | undefined : undefined
						const failure = data?.clLastFailure === true && data.clFailureKind === 'O1' ? (error as Error).message : clParentFailureReason(error)
						if (failure !== undefined) this.clAdmission?.noteFailure(job, failure)
						if (this.isDispatchBlockingError(error)) this.clStopBlockedJobs.add(job.childId)
						else this.clStopBlockedJobs.delete(job.childId)
						madeProgress = false
						this.audit.write({ event: 'cl.job.wait', paymentKey: job.paymentKey, child: job.childId, reason: (error as Error).message })
					}).finally(() => {
						this.clActiveChildren.delete(job.childId)
						this.syncClStopFallbackTimer()
						if (madeProgress || this.clDispatchPending) this.scheduleClDispatch()
					})
				}
				if (this.clActiveChildren.size < parallelism) {
					const legacyParents = this.clAdmission.nextLegacyParentJobs(512)
					if (jobs.length === 0 && legacyParents.length === 0 && this.clActiveChildren.size === 0) {
						this.clStopBlockedJobs.clear()
						this.syncClStopFallbackTimer()
					}
					for (const legacy of legacyParents) {
						if (this.clActiveChildren.size >= parallelism) break
						const activeId = 'legacy-parent:' + legacy.reservation.paymentKey
						if (this.clActiveChildren.has(activeId)) continue
						this.clActiveChildren.add(activeId)
						let madeProgress = false
						void this.clStop.withWork(CL_SCOPE, async (work) => {
							if (!work) throw denied('CL background work requires the durable stop scope')
							return this.runClLegacyParent(legacy.reservation, legacy.call, work)
						}).then(async (plan) => {
							if (plan) await this.sendClLegacyParent(legacy.reservation, plan)
							this.clStopBlockedJobs.delete(activeId)
							madeProgress = true
						}).catch((error: unknown) => {
							const failure = clParentFailureReason(error)
							if (failure !== undefined) this.clAdmission?.noteFailure(legacy.reservation, failure)
							if (this.isDispatchBlockingError(error)) this.clStopBlockedJobs.add(activeId)
							else this.clStopBlockedJobs.delete(activeId)
							madeProgress = false
							this.audit.write({ event: 'cl.legacy_parent.wait', paymentKey: legacy.reservation.paymentKey, reason: (error as Error).message })
						}).finally(() => {
							this.clActiveChildren.delete(activeId)
							this.syncClStopFallbackTimer()
							if (madeProgress || this.clDispatchPending) this.scheduleClDispatch()
						})
					}
				}
			} catch (error) {
				this.audit.write({ event: 'cl.job.unavailable', reason: (error as Error).message })
			}
		} finally {
			this.clDispatchRunning = false
		}
	}

	/** A pre-child legacy parent resumes under its original payment key; no synthetic child id is created. */
	private async runClLegacyParent(reservation: ClReservation, call: ClJobCall, _work: ScopeWork): Promise<ClSendPlan> {
		if (reservation.childId || !this.clAdmission?.jobOwned(reservation.client,reservation.paymentKey) ||
			this.clAdmission.state(reservation) !== 'queued' || !isGuardedClSettlement(call.data) || clJobFingerprint(call) !== reservation.fingerprint) {
			throw new SignerError(ErrorCode.UPSTREAM,'legacy parent continuation is not durably queued under its original key')
		}
		const prior = this.txm.getTrustedTransaction(reservation.client,reservation.paymentKey)
		const retryable = Boolean(prior && (prior.status === 'cancelled' || prior.status === 'reverted') &&
			this.txm.isCurrentClTerminal(reservation.client,reservation.paymentKey,reservation.fingerprint,undefined,prior.hash,['cancelled','reverted']))
		if (!retryable || prior === undefined || !this.clAdmission.hasLegacyParentRetry(reservation, prior.hash)) throw new SignerError(ErrorCode.UPSTREAM,'legacy parent has no exact terminal retry credential')
		const check = this.policy.checkCall({ client: reservation.client, array: call.array, chainId: CL_CHAIN_ID, to: call.to, data: call.data, value: 0n },
			{ denied: this.denied, registry: this.registrySet() })
		if (!check.maxGas) throw denied('CL signer policy must define a positive maximum gas')
		const ceiling = BigInt(check.maxGas)
		const request: SendRequest = {
			client: reservation.client, array: call.array, chainId: CL_CHAIN_ID, to: call.to, data: call.data, value: 0n,
			gasLimit: ceiling, maxGas: ceiling, candidates: [], idempotencyKey: reservation.paymentKey, clReservation: { ...reservation, legacyRetryOf: prior!.hash },
			maxInflightPerKey: check.grant.maxInflightPerKey ?? 1, method: check.method, args: check.args,
			maxGasPriceWei: check.grant.maxGasPriceGwei?.[String(CL_CHAIN_ID)] === undefined ? undefined : BigInt(Math.round(check.grant.maxGasPriceGwei[String(CL_CHAIN_ID)]! * 1e9)),
			dailyBudgetWei: check.grant.dailyGasBudgetWei?.[String(CL_CHAIN_ID)] === undefined ? undefined : BigInt(check.grant.dailyGasBudgetWei[String(CL_CHAIN_ID)]!),
		}
		const stop = this.withdrawStop(() => this.openClStop(request))
		try {
			await this.recheckStop(stop)
			const eligible = await this.clPool!.assessWallets()
			const estimated = await this.txm.estimateClGas(request,eligible.wallets)
			let limits = estimated.limits
			// Only a cancelled original payment excludes its wallet; a reverted one competes with every qualified wallet.
			const alternatives = new Map(prior!.status === 'cancelled' ? [...limits].filter(([wallet]) => wallet.toLowerCase() !== prior!.from.toLowerCase()) : [...limits])
			if (alternatives.size) limits = alternatives
			else if (eligible.complete && estimated.complete && limits.has(prior!.from)) {
				this.alerter.send('warn',`cl-cancel-wallet-reuse:${reservation.paymentKey}`,`no other eligible CL wallet is available; reusing ${prior!.from} after terminal cancellation`)
			} else limits = new Map()
			if (!limits.size) throw new SignerError(ErrorCode.UPSTREAM,'legacy parent waits for a fully qualified signing wallet')
			return { request, limits, qualificationVersion: eligible.version ?? this.clPool!.qualificationVersion() }
		} finally { stop.close() }
	}

	private async sendClLegacyParent(reservation: ClReservation, plan: ClSendPlan): Promise<void> {
		const prior = this.txm.getTrustedTransaction(reservation.client,reservation.paymentKey)
		if (prior === undefined) throw new SignerError(ErrorCode.UPSTREAM,'legacy parent send refused: no prior terminal record to retry')
		let currentLimits = new Map(plan.limits)
		let qualificationVersion = plan.qualificationVersion
		const refreshPlan = async () => {
			let eligible = await this.clPool!.assessWallets()
			let estimated = await this.txm.estimateClGas(plan.request,eligible.wallets)
			let currentVersion = eligible.version ?? this.clPool!.qualificationVersion()
			// Converge on the current qualification version with a finite bound so continuous events never spin infinitely.
			for (let attempt = 0; attempt < 3 && currentVersion !== this.clPool!.qualificationVersion(); attempt++) {
				eligible = await this.clPool!.assessWallets()
				estimated = await this.txm.estimateClGas(plan.request,eligible.wallets)
				currentVersion = eligible.version ?? this.clPool!.qualificationVersion()
			}
			if (currentVersion !== this.clPool!.qualificationVersion()) {
				throw new SignerError(ErrorCode.UPSTREAM, 'CL wallet qualification changed during gas estimation; awaiting next event')
			}
			qualificationVersion = currentVersion
			const alternatives = new Map(prior?.status === 'cancelled'
				? [...estimated.limits].filter(([wallet]) => wallet.toLowerCase() !== prior.from.toLowerCase())
				: [...estimated.limits])
			if (alternatives.size) currentLimits = alternatives
			else if (eligible.complete && estimated.complete && estimated.limits.has(prior!.from)) currentLimits = new Map([[prior!.from,estimated.limits.get(prior!.from)!]])
			else currentLimits = new Map()
		}
		const guard = prior?.status === 'cancelled' ? async (wallet: string) => {
			await refreshPlan()
			if (!currentLimits.has(wallet)) throw new SignerError(ErrorCode.NO_IDLE_KEY,'legacy CL parent retry plan changed before signing; refresh the FIFO lease',{preSignWallet:wallet})
		} : undefined
		const guardSync = prior?.status === 'cancelled' ? (wallet: string) => qualificationVersion === this.clPool!.qualificationVersion() &&
			currentLimits.has(wallet) && this.clPool!.isEligibleAtVersion(wallet,'settlement',qualificationVersion) : undefined
		await this.clCluster!.run('legacy-parent:' + reservation.paymentKey, async (wallet: string, lease: ClusterLease) => {
			// The gas snapshot this lease simulates with. A refresh replaces currentLimits, so the key-use gate reads the live Map.
			const leasedLimits = currentLimits
			const stop = await this.checkSettlementLease(plan.request, wallet, lease)
			try {
				await this.txm.send({ ...plan.request, candidates: [wallet], clGasLimits: leasedLimits, clRetryLease: lease,
					...(guard ? { clRetryGuard: guard } : {}),
					...(guardSync ? { clRetryGuardSync: guardSync, clRetryGasLimitSync: (from, gasLimit) => currentLimits.get(from) === gasLimit } : {}) })
			} catch (error) {
				const data = error instanceof SignerError ? error.data as { clPreSignStop?: unknown; reason?: unknown } | undefined : undefined
				if (data?.clPreSignStop === true && data.reason === 'stop') throw this.confirmedUnsentError(error, wallet, lease, 'stop-wait')
				throw error
			} finally { stop.close() }
			lease.occupy()
		}, (wallet) => currentLimits.has(wallet), refreshPlan, undefined,
			this.clRunGas(clGasRequestIdOf({ client: reservation.client, paymentKey: reservation.paymentKey }), prior))
	}

	private async checkSettlementLease(request: SendRequest, wallet: string, lease: ClusterLease, job?: ClJobChild): Promise<ClaimStopObservationLease> {
		let observation: ClaimStopObservationLease | undefined
		const checkRefusal = () => {
			if (!job) return
			let state: 'open' | 'closed'
			try { state = this.clSettlementGasRefusalState(job) }
			catch (error) { throw this.confirmedUnsentError(error, wallet, lease, 'durability-unknown') }
			if (state === 'closed') throw this.confirmedUnsentError(
				new SignerError(ErrorCode.POLICY_DENIED, 'CL child already durably closed', { reason: 'gas_limit_exceeded' }),
				wallet, lease, 'gas-limit-refusal')
		}
		try {
			checkRefusal()
			observation = this.withdrawStop(() => this.openClStop(request))
			await this.recheckStop(observation)
			checkRefusal()
			return observation
		} catch (error) {
			observation?.close()
			if (isStructuredStopObservationFailure(error)) throw this.confirmedUnsentError(error, wallet, lease, 'stop-wait')
			throw error
		}
	}

	private clSettlementGasRefusalState(job: ClJobChild): 'open' | 'closed' {
		if (!Array.isArray(job.indexes) || job.indexes.length < 2) return 'open'
		try {
			const outcome = this.clAdmission!.gasLimitRefusalIntentOutcome(job.client,job.paymentKey,job.childId,job.fingerprint)
			if (outcome === 'committed') return 'closed'
			if (outcome === 'not-committed') return 'open'
		} catch { /* unreadable evidence is not permission to compare or sign */ }
		throw new SignerError(ErrorCode.UPSTREAM,'CL durable settlement gas-refusal state is unknown; retain the original child key')
	}

	/** Prepares one settlement child inside the job scope. Returns the cluster send plan, or undefined when the child finished here. */
	private async runClChild(job: ClJobChild, work: ScopeWork): Promise<ClSendPlan | undefined> {
		const { array, to } = job.call
		if (this.clSettlementGasRefusalState(job) === 'closed') return
		// Never carry an incomplete legacy parent across the guarded boundary.
		const legacy = !isGuardedClSettlement(job.call.data)
		const prior = this.txm.getTrustedTransaction(job.client,job.childId)
		const retryingTerminal = Boolean(prior && (prior.status === 'cancelled' || prior.status === 'reverted') &&
			this.txm.isCurrentClTerminal(job.client, job.paymentKey, job.fingerprint, job.childId, prior.hash, ['cancelled', 'reverted']) &&
			this.clAdmission?.isQueued({ client: job.client, paymentKey: job.paymentKey, fingerprint: job.fingerprint, childId: job.childId }))
		try {
			if ((prior && !retryingTerminal) || !isClSettlement(job.call.data) || clJobFingerprint(job.call) !== job.fingerprint) {
				throw denied('CL child has unresolved history or an incomplete original intent')
			}
			clJobSourceRows(job.call.data,job.call.sources)
		} catch (error) {
			if (!legacy || prior) throw error
			await work.effect('cl-partition:' + job.childId, () => this.clAdmission!.partitionChild(job, [], [], job.indexes))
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
			...(job.indexes.length === 1 ? { uncappedSimulation: true } : {}),
			idempotencyKey: job.childId, clReservation: { client: job.client, paymentKey: job.paymentKey, fingerprint: job.fingerprint, childId: job.childId },
			maxInflightPerKey: check.grant.maxInflightPerKey ?? 1, method: check.method, args: check.args,
			maxGasPriceWei: check.grant.maxGasPriceGwei?.[String(chainId)] === undefined ? undefined : BigInt(Math.round(check.grant.maxGasPriceGwei[String(chainId)]! * 1e9)),
			dailyBudgetWei: check.grant.dailyGasBudgetWei?.[String(chainId)] === undefined ? undefined : BigInt(check.grant.dailyGasBudgetWei[String(chainId)]!),
		}
		// A STOP observation failure here is refused as reason stop: the parent waits and is not recorded.
		const stop = this.withdrawStop(() => this.openClStop(request))
		try {
			await this.recheckStop(stop)
			if (this.clSettlementGasRefusalState(job) === 'closed') return
			// The estimate covers the eligible set; the cluster then leases one wallet from the estimated set.
			// A partial successful set remains usable and never grounds a batch refusal.
			let eligible = await this.clPool!.assessWallets()
			let estimated = await this.txm.estimateClGas(request,eligible.wallets)
			let qualificationVersion = eligible.version ?? this.clPool!.qualificationVersion()
			for (let attempt = 0; attempt < 3 && qualificationVersion !== this.clPool!.qualificationVersion(); attempt++) {
				eligible = await this.clPool!.assessWallets()
				estimated = await this.txm.estimateClGas(request,eligible.wallets)
				qualificationVersion = eligible.version ?? this.clPool!.qualificationVersion()
			}
			if (qualificationVersion !== this.clPool!.qualificationVersion()) {
				throw new SignerError(ErrorCode.UPSTREAM,'CL wallet qualification changed during gas estimation; awaiting next event')
			}
			if (this.clSettlementGasRefusalState(job) === 'closed') return
			let limits = estimated.limits
			if (prior?.status === 'cancelled') {
				const alternatives = new Map([...limits].filter(([wallet]) => wallet.toLowerCase() !== prior.from.toLowerCase()))
				if (alternatives.size) limits = alternatives
				else if (eligible.complete && estimated.complete && limits.has(prior.from)) {
					this.alerter.send('warn', `cl-cancel-wallet-reuse:${job.childId}`, `no other eligible CL wallet is available; reusing ${prior.from} after terminal cancellation`)
				} else {
					limits = new Map()
				}
			}
			if (!limits.size && ((estimated.failedCandidates ?? 0) > 0 || estimated.allEstimateFailed === true)) {
				throw new SignerError(ErrorCode.UPSTREAM, `CL wallet gas estimation failed: ${estimated.failureReason ?? 'candidate estimate unavailable'}`, {
					clLastFailure: true, clFailureKind: 'O1', clFailureStage: 'estimate',
				})
			}
			if (!limits.size && (eligible.readFailures?.length ?? 0) > 0) {
				const failed = eligible.readFailures![0]!
				throw new SignerError(ErrorCode.UPSTREAM, `CL required wallet ${failed.stage} failed`, {
					clLastFailure:true, clFailureKind:'O1', clFailureStage:failed.stage, wallet:failed.wallet,
				})
			}
			let atCeiling = false
			if (!limits.size && eligible.complete && eligible.wallets.length > 0 && estimated.allOverCap) {
				if (job.indexes.length === 1) {
					limits = new Map(eligible.wallets.map((wallet) => [getAddress(wallet), ceiling]))
					atCeiling = true
				} else if (job.indexes.length > 1 && this.txm.canCloseClGas(request.clReservation!)) {
					await this.recheckStop(stop)
					if (this.clSettlementGasRefusalState(job) === 'closed') return
					const eventKeys = this.clAdmission!.childPayees(request.clReservation!).map((row) => row.eventKey)
					const closed = await work.effect('cl-gas-refusal:' + job.childId, async () => {
						if (!this.txm.canCloseClGas(request.clReservation!)) return false
						await this.recheckStop(stop)
						if (this.clSettlementGasRefusalState(job) === 'closed') return true
						if (!this.txm.canCloseClGas(request.clReservation!)) return false
						return this.clAdmission!.recordGasLimitRefusal(request.clReservation!,eventKeys)
					}, (result) => result === true, true)
					if (!closed) throw new SignerError(ErrorCode.UPSTREAM,'CL gas-limit closure could not be confirmed safely')
					return undefined
				}
			}
			if (!limits.size) throw new SignerError(ErrorCode.UPSTREAM,'CL estimate awaits an eligible signing wallet')
			return { request, limits, qualificationVersion, ...(atCeiling ? { atCeiling: true } : {}) }
		} finally { stop.close() }
	}

	/**
	 * Sends one settlement child on a wallet leased from the cluster. The STOP lease covers only this send. The cluster
	 * returns the wallet after the signed transaction completes.
	 */
	private async sendClChild(job: ClJobChild, plan: ClSendPlan): Promise<void> {
		const prior = this.txm.getTrustedTransaction(job.client, job.childId)
		let currentLimits = new Map(plan.limits)
		let qualificationVersion = plan.qualificationVersion
		const refreshPlan = async () => {
			let eligible = await this.clPool!.assessWallets()
			let estimated = await this.txm.estimateClGas(plan.request, eligible.wallets)
			let currentVersion = eligible.version ?? this.clPool!.qualificationVersion()
			for (let attempt = 0; attempt < 3 && currentVersion !== this.clPool!.qualificationVersion(); attempt++) {
				eligible = await this.clPool!.assessWallets()
				estimated = await this.txm.estimateClGas(plan.request, eligible.wallets)
				currentVersion = eligible.version ?? this.clPool!.qualificationVersion()
			}
			if (currentVersion !== this.clPool!.qualificationVersion()) {
				throw new SignerError(ErrorCode.UPSTREAM, 'CL wallet qualification changed during plan refresh; awaiting next event')
			}
			qualificationVersion = currentVersion
			const alternatives = new Map(prior?.status === 'cancelled'
				? [...estimated.limits].filter(([candidate]) => candidate.toLowerCase() !== prior.from.toLowerCase())
				: [...estimated.limits])
			const ceiling = plan.request.maxGas !== undefined && plan.request.maxGas < plan.request.gasLimit!
				? plan.request.maxGas : plan.request.gasLimit!
			if (alternatives.size > 0) currentLimits = alternatives
			else if (plan.atCeiling && eligible.complete && eligible.wallets.length > 0 && estimated.allOverCap) {
				const ceilingWallets = prior?.status === 'cancelled'
					? eligible.wallets.filter((candidate) => candidate.toLowerCase() !== prior.from.toLowerCase()) : eligible.wallets
				if (ceilingWallets.length === 0 && prior?.status === 'cancelled' &&
					eligible.wallets.some((candidate) => candidate.toLowerCase() === prior.from.toLowerCase())) {
					currentLimits = new Map([[getAddress(prior.from), ceiling]])
					this.alerter.send('warn', `cl-cancel-wallet-reuse:${job.childId}`, `no other eligible CL wallet is available; reusing ${prior.from} after terminal cancellation`)
				} else currentLimits = new Map(ceilingWallets.map((candidate) => [getAddress(candidate), ceiling]))
			} else if (prior?.status === 'cancelled' && eligible.complete && estimated.complete && estimated.limits.has(prior.from)) {
				currentLimits = new Map([[prior.from, estimated.limits.get(prior.from)!]])
				this.alerter.send('warn', `cl-cancel-wallet-reuse:${job.childId}`, `no other eligible CL wallet is available; reusing ${prior.from} after terminal cancellation`)
			} else currentLimits = new Map()
		}
		const guard = prior?.status === 'cancelled' ? async (wallet: string) => {
			await refreshPlan()
			if (!currentLimits.has(wallet)) {
				throw new SignerError(ErrorCode.NO_IDLE_KEY, 'CL cancellation retry plan changed before signing; refresh the FIFO lease', { preSignWallet: wallet })
			}
		} : undefined
		const guardSync = prior?.status === 'cancelled' ? (wallet: string) =>
			qualificationVersion === this.clPool!.qualificationVersion() && currentLimits.has(wallet) &&
			this.clPool!.isEligibleAtVersion(wallet, 'settlement', qualificationVersion) : undefined
		await this.clCluster!.run(job.childId, async (wallet: string, lease: ClusterLease) => {
			const leasedLimits = currentLimits
			const stop = await this.checkSettlementLease(plan.request, wallet, lease, job)
			try {
				try { await this.txm.send({ ...plan.request, candidates: [wallet], clGasLimits: leasedLimits, clRetryLease: lease,
					...(guard ? { clRetryGuard: guard } : {}),
					...(guardSync ? { clRetryGuardSync: guardSync, clRetryGasLimitSync: (from, gasLimit) => currentLimits.get(from) === gasLimit } : {}) }) }
				catch (error) {
					const data = error instanceof SignerError && error.data && typeof error.data === 'object'
						? error.data as { clLastFailure?: unknown; clFailureKind?: unknown; clPreSignStop?: unknown; reason?: unknown; wallet?: unknown } : undefined
					if (data?.clPreSignStop === true && data.reason === 'stop') {
						throw this.confirmedUnsentError(error,wallet,lease,'stop-wait')
					}
					if (data?.clLastFailure === true && data.clFailureKind === 'O1' && data.wallet === wallet) {
						throw this.confirmedUnsentError(error,wallet,lease,'pre-sign-fault')
					}
					throw error
				}
			} finally { stop.close() }
			lease.occupy()
		}, (wallet) => currentLimits.has(wallet), refreshPlan, undefined,
			this.clRunGas(clGasRequestIdOf({ client: job.client, paymentKey: job.paymentKey, childId: job.childId }), prior))
	}

	async sendTransaction(client: string, p: SendParams): Promise<SendResult> {
		this.requireUnlocked()
		const chainId = Number(p.chainId)
		const value = BigInt(p.value ?? '0')
		const gasLimit = p.gasLimit !== undefined ? BigInt(p.gasLimit) : undefined
		if (typeof p.keyArray !== 'string' || typeof p.to !== 'string' || typeof p.data !== 'string') throw new SignerError(ErrorCode.INVALID_PARAMS, 'keyArray, to, data required')
		// The batch withdraw selector is refused whatever the STOP switch says. The other settlement targets keep the switch, as before.
		// The refusal text is the existing one (a test pins it), so the batch refusal reads the same as the switched-on refusal.
		if (isClWithdrawBatchCall(chainId, p.to, p.data) || (this.config?.clScopeStop === true && isUnifiedClTarget(chainId, p.to, p.data))) throw denied('CL payment requires authenticated guarded admission; query legacy transactions by their original key')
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
		// The batch withdraw selector is refused whatever the STOP switch says, as in sendTransaction. The text is the existing one.
		if ((tx.to && isClWithdrawBatchCall(chainId, tx.to, tx.data)) || (this.config?.clScopeStop === true && tx.to && isUnifiedClTarget(chainId, tx.to, tx.data))) throw denied('CL settlement requires durable admission')
		const g = this.policy.grant(client, info.array, chainId)
		if (!g.allowSignOnly) throw denied('sign-only transactions are not enabled for this array')
		if (!this.activeAddresses(info.array).includes(getAddress(from))) throw denied('key array retired')
		this.policy.checkCall(
			{ client, array: info.array, chainId, to: tx.to ?? '', data: tx.data, value: tx.value, gasLimit: tx.gasLimit },
			{ denied: this.denied, registry: this.registrySet() },
		)
		return this.withClSign(client, info.array, chainId, async (work) => {
			this.takeRate(client, info.array!, g.rate)
			const sign = () => this.withActiveArrayWallet(info.array!,from,() => this.keyring.signTransaction(from,tx))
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
				const sign = () => this.withActiveArrayWallet(info.array!,address,() => {
					const result = this.keyring.signTypedData(address,typed.domain,types,typed.message)
					this.typedDataReplay.commit(binding,reserved.token,result)
					return result
				})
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
		if (this.clPool?.managesArray(info.array)) throw denied('CL wallet pool only signs admitted settlement transactions')
		const g = this.policy.grant(client, info.array)
		if (!g.allowPersonalSign) throw denied('personal_sign is not enabled for this array')
		return this.withClSign(client, info.array, undefined, async (work) => {
			this.takeRate(client, info.array!, g.rate)
			const sign = () => this.withActiveArrayWallet(info.array!,address,() =>
				this.keyring.signMessage(address,message.startsWith('0x') ? Buffer.from(message.slice(2),'hex') : message))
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
	requestClScopeStop() {
		// STOP switch: in-flight line rechecks from before it are discarded (protocol 49 lifecycle reset).
		this.clLineGate.invalidateInFlight(Date.now())
		return this.requireClScopeStop().request(() => this.txm.clScopeCoverage())
	}
	releaseClScopeStop(generation: string) {
		this.clLineGate.invalidateInFlight(Date.now())
		if (this.config.clAdmission && (!this.clAdmission || !this.guardedClIngress?.isListening() || !this.hasGuardedClPolicy())) throw denied('CL payment ingress is unverified; scope remains stopped')
		return this.requireClScopeStop().release(generation, async () => {
			const evidence = await this.txm.clScopeCoverage()
			return { ...evidence, unknown: evidence.unknown + (this.pmRewardLibStopReleaseBlocked() ? 1 : 0) }
		}).then((result) => {
			this.clCluster?.wake()
			this.scheduleClDispatch()
			this.clReplenisher?.kick('event')
			return result
		})
	}

	withAcquiredClStop<T>(generation: string, run: (lease: ScopeLease) => Promise<T>): Promise<T> {
		return this.requireClScopeStop().withAcquired(generation, () => this.txm.clScopeCoverage(), run)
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
