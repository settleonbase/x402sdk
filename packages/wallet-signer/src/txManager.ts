import { existsSync, readFileSync } from 'node:fs'
import { JsonRpcProvider, Network, Transaction, getAddress, getCreateAddress, type TransactionRequest } from 'ethers'
import { canonicalHash } from './canonical'
import { scopeOf, type ClScopeStop, type ScopeCoverage, type ScopeWork } from './clScopeStop'
import type { Alerter } from './alerts'
import type { AuditLog } from './audit'
import { bigintReplacer } from './audit'
import type { ChainConfig } from './config'
import { ErrorCode, SignerError } from './errors'
import type { Keyring } from './keyring'
import { errorMessage } from './redact'
import { appendDurableJournalLine, parseJournal } from './txJournal'

import {
	claimRewardLibOperation, makeRewardLibTransaction, persistRewardLibRaw, PM_REWARD_LIB_CHAIN, PM_REWARD_LIB_FROM,
	PM_REWARD_LIB_OPERATION, PM_VDR_IMPLEMENTATION_OPERATION, rewardLibStorageMayContain, sameRewardLibArchive,
	verifiedRewardLibRaw, type FixedPmOperation, type RewardLibApproval,
} from './pmRewardLibCreate'
import {
	FINALIZED_VDR_IMPLEMENTATION, PM_VDR_UPGRADE_OPERATION, requireLiveVdrUpgrade, VDR_NEXT_IMPLEMENTATION,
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
	/** Internal-only: do not run the post-sign wallet check for the check's own PM transfer. */
	skipPostSignCheck?: boolean
	/** Internal-only preflight assertion used by fixed, reviewed PM send flows. */
	expectedNonce?: number
	/** Internal-only, canonical-header-derived EIP-1559 fees for the fixed Lab initial-Gas route. */
	fixedEip1559Fees?: { baseFeePerGas: bigint; maxPriorityFeePerGas: bigint; maxFeePerGas: bigint }
}

export type TxStatus = 'sent' | 'mined' | 'reverted' | 'stuck' | 'rejected'

export type TxRecord = {
	id: string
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

const BUMP_NUM = 1125n
const BUMP_DEN = 1000n

export class TxManager {
	private chains = new Map<number, ChainCtx>()
	private addr = new Map<string, AddrState>()
	private records = new Map<string, TxRecord>()
	private byKey = new Map<string, string>()
	private pending = new Map<string, { fingerprint: string; promise: Promise<SendResult> }>()
	private spent = new Map<string, bigint>()
	/** Today's pending rows whose gas price cannot be rebuilt. Key is chain:from. */
	private unpriced = new Set<string>()
	private timer?: ReturnType<typeof setInterval>
	private ticking = false
	private readonly fixedCreateStorage: Record<FixedPmOperation, FixedCreateStorage>
	private readonly rewardLibFrom: string
	private postSignHook?: (client: string, address: string, internal: boolean) => Promise<void>

	constructor(
		chainCfg: Record<string, ChainConfig>,
		private readonly keyring: Keyring,
		private readonly audit: AuditLog,
		private readonly alerter: Alerter,
		private readonly journalPath: string,
		private readonly keyWaitMs: number,
		private readonly clStop?: ClScopeStop,
		rewardLib?: { archive: string; implementationArchive?: string; upgradeArchive?: string; testOnlyFrom?: string },
	) {
		const storage = (archive: string): FixedCreateStorage => ({
			archive, claim: archive + '.claim', reservationUncertain: false, archiveUncertain: false,
		})
		this.fixedCreateStorage = {
			[PM_REWARD_LIB_OPERATION]: storage(rewardLib?.archive ?? this.journalPath + '.rewardlib-create.signed'),
			[PM_VDR_IMPLEMENTATION_OPERATION]: storage(rewardLib?.implementationArchive ?? this.journalPath + '.vdr-implementation-create.signed'),
			[PM_VDR_UPGRADE_OPERATION]: storage(rewardLib?.upgradeArchive ?? this.journalPath + '.vdr-proxy-upgrade.signed'),
		}
		this.rewardLibFrom = rewardLib?.testOnlyFrom ?? PM_REWARD_LIB_FROM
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

	setPostSignHook(hook: (client: string, address: string, internal: boolean) => Promise<void>): void {
		this.postSignHook = hook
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
		return this.requireFinalizedCreation(provider, from, PM_REWARD_LIB_OPERATION, {
			nonce: 10,
			hash: '0x391d3592aa36221349010913d8281fda6487d27c76a3a0e39d3f703fe8b92fb7',
			address: '0x618Bc02d5232e85fAfce64596d414Ccf3CB39f62',
			blockNumber: 2422442,
			blockHash: '0x83248d7287ddb8954f5dd6e8c9d6af1f60136ab5d4dca0b08e92a643a26813aa',
			codeBytes: 3158,
			codeSha256: 'f4699c1ce109b3f08235d59c7b3d540ed7202ab3ef863f7d308459369208ff63',
		})
	}

	private async requireFinalizedCreation(provider: JsonRpcProvider, from: string,
		operation: typeof PM_REWARD_LIB_OPERATION | typeof PM_VDR_IMPLEMENTATION_OPERATION,
		expected: { nonce: number; hash: string; address: string; blockNumber: number; blockHash: string; codeBytes: number; codeSha256: string },
	): Promise<string> {
		const { nonce, hash, address, blockNumber, blockHash, codeBytes, codeSha256 } = expected
		const label = operation === PM_REWARD_LIB_OPERATION ? 'RewardLib' : 'VDR implementation'
		const record = this.pendingRewardLib(operation)
		const status = this.rewardLibStatus(operation)
		const id = PM_REWARD_LIB_CHAIN + ':' + from.toLowerCase() + ':' + nonce
		if (!record || record.id !== id || record.from !== from || record.chainId !== PM_REWARD_LIB_CHAIN || record.nonce !== nonce ||
			record.rewardLib?.phase !== 'signed' || record.hash !== hash || status.stage !== 'signed' ||
			status.hash !== hash || status.expectedCreate !== address) {
			throw new SignerError(ErrorCode.POLICY_DENIED, 'original ' + label + ' signed record could not be bound')
		}
		let terminal = false
		try {
			const [receipt, block, finalized, code] = await Promise.all([
				provider.getTransactionReceipt(hash), provider.getBlock(blockNumber), provider.getBlock('finalized'),
				provider.getCode(address, blockNumber),
			])
			terminal = receipt?.hash === hash && receipt.from === from && receipt.to === null && receipt.status === 1 &&
				receipt.contractAddress === address && receipt.blockNumber === blockNumber &&
				receipt.blockHash === blockHash && block?.hash === blockHash && block.number === blockNumber &&
				finalized?.hash != null && finalized.number >= blockNumber && matchesRuntime(code, codeBytes, codeSha256)
		} catch {
			throw new SignerError(ErrorCode.UPSTREAM, 'original ' + label + ' canonical receipt or runtime is unavailable')
		}
		if (!terminal) throw new SignerError(ErrorCode.POLICY_DENIED, 'original ' + label + ' finality could not be verified')
		return record.id
	}

	async send(req: SendRequest): Promise<SendResult> {
		return this.clStop?.withWork(req, (work) => this.sendWithin(req, work)) ?? this.sendWithin(req)
	}

	private async sendWithin(req: SendRequest, work?: ScopeWork): Promise<SendResult> {
		if (req.fixedEip1559Fees) {
			const fee = req.fixedEip1559Fees
			const fixedLabRoute = req.client === 'pm-lab-initial-gas' && req.method === 'pm.labInitialGas' && req.chainId === 224422 && req.array === 'PM' && req.to.toLowerCase() === '0xcfaf85e6c1765da01a4dc58c81b28cd572067135' && req.data === '0x'
			if (!fixedLabRoute || fee.baseFeePerGas < 0n || fee.maxPriorityFeePerGas < 0n || fee.maxFeePerGas <= 0n || fee.maxPriorityFeePerGas > fee.maxFeePerGas || fee.baseFeePerGas + fee.maxPriorityFeePerGas > fee.maxFeePerGas || req.maxGasPriceWei !== fee.maxFeePerGas) {
				throw new SignerError(ErrorCode.INVALID_PARAMS, 'fixed EIP-1559 fee override is invalid or outside the fixed Lab initial-Gas route')
			}
		}
		const key = req.idempotencyKey
		if (!key) return this.doSend(req, work)
		const scope = idempotencyScopeId(req.client, key)
		const fingerprint = requestFingerprint(req)
		const existing = this.get({ idempotencyKey: key, client: req.client })
		// Reverted and explicitly rejected attempts had no effect, so the same key may try again.
		// stuck means another transaction occupies the nonce: keep the key and the reservation.
		if (existing && existing.status !== 'reverted' && existing.status !== 'rejected') {
			assertSameIdempotentRequest(existing, req, fingerprint)
			return { ...summary(existing), duplicate: true }
		}
		const inFlight = this.pending.get(scope)
		if (inFlight) {
			if (inFlight.fingerprint !== fingerprint) throw differentRequest()
			return { ...(await inFlight.promise), duplicate: true }
		}
		let resolveInflight!: (value: SendResult) => void
		let rejectInflight!: (reason: unknown) => void
		const promise = new Promise<SendResult>((resolve, reject) => {
			resolveInflight = resolve
			rejectInflight = reject
		})
		void promise.catch(() => undefined)
		this.pending.set(scope, { fingerprint, promise })
		const run = this.doSend(req, work)
		void run.then(resolveInflight, rejectInflight)
		try {
			return await run
		} finally {
			if (this.pending.get(scope)?.promise === promise) this.pending.delete(scope)
		}
	}

	private async doSend(req: SendRequest, work?: ScopeWork): Promise<SendResult> {
		const ctx = this.chain(req.chainId)
		const reservation = `reserve:${Math.random().toString(36).slice(2)}`
		const from = await this.reserveKey(req, reservation)
		const st = this.state(req.chainId, from)
		let reserved = true
		try {
			const base: TransactionRequest = { from, to: req.to, data: req.data, value: req.value, chainId: req.chainId }
			if (!req.skipSimulation) await this.simulate(ctx, { ...base, gasLimit: req.gasLimit })
			let gasLimit = req.gasLimit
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
			const fees = await this.fees(ctx, req.maxGasPriceWei, req.fixedEip1559Fees)
			const priceForBudget = fees.maxFeePerGas ?? fees.gasPrice ?? 0n
			const budgetCost = gasLimit * priceForBudget
			const worstCaseWei = gasLimit * priceForBudget + req.value
			let balance: bigint
			try {
				balance = await ctx.provider.getBalance(from)
			} catch (e) {
				throw new SignerError(ErrorCode.UPSTREAM, `balance read failed: ${errorMessage(e)}`)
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
				throw new SignerError(ErrorCode.RATE_LIMITED, reason)
			}
			let budgetHeld = 0n
			if (req.dailyBudgetWei !== undefined) {
				const block = this.reserveOrExplain(req.chainId, from, budgetCost, req.dailyBudgetWei)
				if (block) {
					this.alerter.send('warn', `budget:${req.chainId}:${from}`, `${block} for ${req.array} ${from}`)
					throw new SignerError(ErrorCode.RATE_LIMITED, block)
				}
				budgetHeld = budgetCost
			}
			try {
				const rec = await this.withLock(st, async () => {
					if (req.chainId === PM_REWARD_LIB_CHAIN && from === this.rewardLibFrom &&
						(this.pendingRewardLib() || this.rewardLibMayHaveStarted() ||
							this.pendingRewardLib(PM_VDR_IMPLEMENTATION_OPERATION) || this.rewardLibMayHaveStarted(PM_VDR_IMPLEMENTATION_OPERATION) ||
							this.pendingRewardLib(PM_VDR_UPGRADE_OPERATION) || this.rewardLibMayHaveStarted(PM_VDR_UPGRADE_OPERATION))) {
						throw new SignerError(ErrorCode.POLICY_DENIED, 'PM nonce is held by the dedicated RewardLib operation')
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
					} else if (st.next === null) st.next = await ctx.provider.getTransactionCount(from, 'pending')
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
					const persistSigned = (): TxRecord => {
						st.next = nonce + 1
						const raw = this.keyring.signTransaction(from, tx)
						const hash = Transaction.from(raw).hash!
						const now = new Date().toISOString()
						const signed: TxRecord = {
							id: `${req.chainId}:${from.toLowerCase()}:${nonce}`,
							idempotencyKey: req.idempotencyKey,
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
							st.inflight.delete(signed.id)
							st.next = nonce
							throw err
						}
						budgetHeld = 0n
						return signed
					}
					const signed = work ? await work.effect(`tx:${req.chainId}:${from.toLowerCase()}:${nonce}`, persistSigned) : persistSigned()
					await this.notifyPostSign(req.client, from, signed.skipPostSignCheck === true)
					await this.broadcastOrRecover(ctx, st, signed, work)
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
			if (reserved) st.inflight.delete(reservation)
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

	private async broadcastOnce(ctx: ChainCtx, rec: TxRecord): Promise<'accepted' | 'absent-reject' | 'keep'> {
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
				const n = this.state(req.chainId, a).inflight.size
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
				await this.track(rec).catch((e: unknown) => {
					process.stderr.write(`[tx] track ${rec.id}: ${errorMessage(e)}\n`)
				})
			}
		} finally {
			this.ticking = false
		}
	}

	private async track(rec: TxRecord): Promise<void> {
		const ctx = this.chains.get(rec.chainId)
		if (!ctx) return
		for (const h of rec.hashes) {
			const r = await ctx.provider.getTransactionReceipt(h)
			if (!r) continue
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
			this.refreshUnpriced(rec.chainId, rec.from)
			this.audit.write({ event: `tx.${updated.status}`, client: rec.client, array: rec.array, chainId: rec.chainId, from: rec.from, hash: h, nonce: rec.nonce, gasUsed: updated.gasUsed, blockNumber: r.blockNumber })
			return
		}
		if (this.clStop) await this.clStop.withWork(rec, (work) => this.trackAfterReceipt(ctx, rec, work))
		else await this.trackAfterReceipt(ctx, rec)
	}

	private async trackAfterReceipt(ctx: ChainCtx, rec: TxRecord, work?: ScopeWork): Promise<void> {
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
		const latest = await ctx.provider.getTransactionCount(rec.from, 'latest')
		if (latest > rec.nonce) {
			const who = await this.identifyNonce(ctx, rec)
			if (who === 'original' || who === 'replacement' || who === 'unknown') return
			const updated: TxRecord = { ...rec, status: 'stuck', updatedAt: new Date().toISOString() }
			this.state(rec.chainId, rec.from).inflight.delete(rec.id)
			this.state(rec.chainId, rec.from).next = null
			this.save(updated)
			this.audit.write({ event: 'tx.stuck', client: rec.client, array: rec.array, chainId: rec.chainId, from: rec.from, nonce: rec.nonce, hash: rec.hash, reason: 'unidentified nonce occupant' })
			this.alerter.send('critical', `replaced:${rec.id}`, `nonce ${rec.nonce} of ${rec.from} was consumed by a transaction that is not this task`)
			return
		}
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
					const raw = this.keyring.signTransaction(rec.from, tx)
					const hash = Transaction.from(raw).hash!
					const updated = this.replacementRecord(rec, tx, raw, hash, deltaHeld)
					this.save(updated)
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
		const raw = this.keyring.signTransaction(rec.from, tx)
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
			if (rec.status !== 'sent' && rec.status !== 'stuck') continue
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
		let text: string
		try { text = readFileSync(this.journalPath, 'utf8') }
		catch (error) {
			const pendingHere = [...this.records.values()].some((record) =>
				scopeOf(record) !== 'other' && (record.status === 'sent' || record.status === 'stuck'))
			return { pending: 0, unknown: (error as NodeJS.ErrnoException).code === 'ENOENT' && !pendingHere ? 0 : 1 }
		}
		if (text && !text.endsWith('\n')) return { pending: 0, unknown: 1 }
		const current = new Map<string, TxRecord>()
		let unknown = 0
		for (const line of text.split('\n')) {
			if (!line.trim()) continue
			try {
				const row = JSON.parse(line) as TxRecord
				if (typeof row.id !== 'string' || !['sent', 'stuck', 'mined', 'reverted', 'rejected'].includes(row.status)) {
					unknown++
					continue
				}
				current.set(row.id, row)
			} catch { unknown++ }
		}
		let pending = 0
		for (const record of current.values()) {
			if (record.status !== 'sent' && record.status !== 'stuck') continue
			const scope = scopeOf(record)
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
		if (!existsSync(this.journalPath)) return
		const today = new Date().toISOString().slice(0, 10)
		for (const rec of parseJournal(readFileSync(this.journalPath, 'utf8')) as TxRecord[]) {
			this.records.set(rec.id, rec)
			if (rec.idempotencyKey && rec.client) this.byKey.set(idempotencyScopeId(rec.client, rec.idempotencyKey), rec.id)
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
				if (rec.status === 'sent' || rec.status === 'stuck') this.unpriced.add(unpricedKey(rec.chainId, rec.from))
				continue
			}
			if (hold > 0n) this.addSpend(rec.chainId, rec.from, hold)
		}
	}
}

/**
 * Conservative wei to count for a journal row.
 * Pending rows without budgetWei use gasLimit times the highest stored price.
 * 'unknown' means a pending row cannot be priced and must block that key.
 */
export function journalReservationWei(rec: TxRecord): bigint | 'unknown' {
	if (rec.budgetWei !== undefined && rec.budgetWei !== '') {
		try {
			return BigInt(rec.budgetWei)
		} catch {
			return 'unknown'
		}
	}
	if ((rec.status === 'mined' || rec.status === 'reverted') && rec.feeWei) {
		try {
			return BigInt(rec.feeWei)
		} catch {
			return 'unknown'
		}
	}
	if (rec.status !== 'sent' && rec.status !== 'stuck') return 0n
	const price = conservativeGasPrice(rec)
	if (price === undefined || rec.gasLimit === undefined || rec.gasLimit === '') return 'unknown'
	try {
		return BigInt(rec.gasLimit) * price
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

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms))
}

function isBytesHash(hash: unknown): hash is string {
	return typeof hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(hash)
}
