import { existsSync, readFileSync } from 'node:fs'
import { validChild } from './registry'
import { getAddress, Interface, isAddress, type JsonRpcProvider } from 'ethers'
import { ErrorCode, SignerError, denied } from './errors'
import { ARRAY_NAME_RE } from './registry'
import { errorMessage } from './redact'
import { appendDurableJournalLine } from './txJournal'
import type { SendRequest, TxRecord } from './txManager'

export const CL_POOL_CHAIN_ID = 224422
const GRANT_CLIENT = 'cl-pool-redeem-admin'
const GRANT_METHOD = 'clPool.addRedeemAdmin'
const GRANT_GAS_CAP = 150_000n
const VDR = new Interface([
	'function addRedeemAdmin(address)',
	'function admins(address) view returns (bool)',
	'function redeemAdmins(address) view returns (bool)',
	'event RedeemAdminAdded(address indexed account)',
])

export function isFixedClPoolGrant(request: SendRequest, pm: string, contract: string): boolean {
	const candidate = request.clPoolGrantCandidate
	return candidate !== undefined && isAddress(candidate) && candidate !== pm &&
		request.client === GRANT_CLIENT && request.method === GRANT_METHOD && request.array === 'PM' &&
		request.chainId === CL_POOL_CHAIN_ID && request.to === contract && request.value === 0n &&
		request.from === pm && request.candidates.length === 1 && request.candidates[0] === pm &&
		request.data === VDR.encodeFunctionData('addRedeemAdmin', [candidate]) &&
		request.idempotencyKey === `cl-redeem-admin:${CL_POOL_CHAIN_ID}:${contract.toLowerCase()}:${candidate.toLowerCase()}` &&
		request.gasLimit !== undefined && request.gasLimit > 0n && request.gasLimit <= GRANT_GAS_CAP &&
		request.maxGas === GRANT_GAS_CAP && request.maxInflightPerKey === 1 &&
		request.maxGasPriceWei !== undefined && request.maxGasPriceWei > 0n && request.maxGasPriceWei < 2n ** 256n &&
		!request.skipSimulation && request.fixedEip1559Fees === undefined && request.expectedNonce === undefined
}

export type ClSignerPoolConfig = {
	client: string
	keyArray: string
	contract: string
	minWallets: number
	maxWallets: number
	growAtPending: number
	growAfterMs: number
	cooldownMs: number
	minGasBalanceWei: string
	maxGrantGasPriceWei: string
	/** manual (default): no wallet is created from pressure. auto: growth runs on its own (r2.7 B4b1, outline v2.1 problem 3). */
	expansion: { mode: 'manual' | 'auto' }
}

export function normalizeClSignerPoolConfig(raw: unknown): ClSignerPoolConfig | undefined {
	if (raw === undefined) return undefined
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('config: clSignerPool must be an object')
	const r = raw as Record<string, unknown>
	if (typeof r.client !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(r.client) || r.client === GRANT_CLIENT) {
		throw new Error('config: clSignerPool.client must be a dedicated caller')
	}
	if (typeof r.keyArray !== 'string' || !ARRAY_NAME_RE.test(r.keyArray) || r.keyArray === 'PM') {
		throw new Error('config: clSignerPool.keyArray must be a dedicated key array')
	}
	if (typeof r.contract !== 'string' || !isAddress(r.contract) || BigInt(r.contract) === 0n) {
		throw new Error('config: clSignerPool.contract must be the VDR address')
	}
	const integer = (key: string, min: number, max = Number.MAX_SAFE_INTEGER): number => {
		const value = r[key]
		if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
			throw new Error(`config: clSignerPool.${key} is outside its valid integer range`)
		}
		return value
	}
	const wei = (key: string): string => {
		const value = r[key]
		if (typeof value !== 'string' || !/^[0-9]{1,78}$/.test(value) || BigInt(value) <= 0n || BigInt(value) >= 2n ** 256n) {
			throw new Error(`config: clSignerPool.${key} must be a positive wei value`)
		}
		return value
	}
	const minWallets = integer('minWallets', 2, 64)
	const expansionRaw: unknown = r.expansion === undefined ? { mode: 'manual' } : r.expansion
	if (!expansionRaw || typeof expansionRaw !== 'object' || Array.isArray(expansionRaw)) {
		throw new Error('config: clSignerPool.expansion must be an object')
	}
	const mode = (expansionRaw as { mode?: unknown }).mode ?? 'manual'
	if (mode !== 'manual' && mode !== 'auto') throw new Error('config: clSignerPool.expansion.mode must be manual or auto')
	return {
		client: r.client,
		keyArray: r.keyArray,
		contract: getAddress(r.contract),
		minWallets,
		maxWallets: integer('maxWallets', minWallets, 64),
		growAtPending: integer('growAtPending', 2),
		growAfterMs: integer('growAfterMs', 0),
		cooldownMs: integer('cooldownMs', 1),
		minGasBalanceWei: wei('minGasBalanceWei'),
		maxGrantGasPriceWei: wei('maxGrantGasPriceWei'),
		expansion: { mode },
	}
}

type Anchor = { number: string; hash: string }
type GrantProof = { block: Anchor; transactionHash: string }
type Stage = 'planned' | 'armed' | 'authorized' | 'active'

// index is the position within this pool, not the HD child index.
export type ClPoolWallet = { account: number; index: number; address: string; child?: number; requestId?: string }
type Enrollment = ClPoolWallet & { pm: string; stage: Stage; proof?: GrantProof; activatedAt?: number }
type GrantRecord = Pick<TxRecord, 'hash' | 'from' | 'to' | 'data' | 'value' | 'chainId' | 'array' | 'method'>
type PoolProvider = Pick<JsonRpcProvider, 'send' | 'estimateGas' | 'getTransactionReceipt'>

export type ClSignerPoolDeps = {
	registry(): { account: number; addresses: string[] }
	derive(account: number, child: number): string
	reserve(account: number, position: number, legacyAddress?: string): Promise<{ child:number; address:string; requestId:string }>
	confirm(wallet: ClPoolWallet): void
	activate(wallet: ClPoolWallet): Promise<void>
	provider(): PoolProvider
	pm(): string
	/** Undefined means the trusted TxManager journal has no transaction for this key. A journal failure throws. */
	getGrant(client: string, key: string): GrantRecord | undefined
	sendGrant(request: SendRequest): Promise<unknown>
	/** Q_sign (r2.7 B4b1): children queued for a signing wallet plus cluster requests still waiting for one. Read locally, never from the chain. */
	signQueue(): number
	checkEnrollment?(): Promise<void>
	canManage(): boolean
	audit(event: { event: string; [key: string]: unknown }): void
	now?(): number
}

const QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i
const HASH = /^0x[0-9a-f]{64}$/i
const STAGES: readonly Stage[] = ['planned', 'armed', 'authorized', 'active']

function isAnchor(value: unknown): value is Anchor {
	const block = value as Partial<Anchor> | null
	return !!block && typeof block.number === 'string' && QUANTITY.test(block.number) &&
		typeof block.hash === 'string' && HASH.test(block.hash)
}

function assertUsableEnrollment(row: Enrollment): void {
	const proof = row.proof
	if (!Number.isSafeInteger(row.account) || row.account < 0 ||
		!Number.isSafeInteger(row.index) || row.index < 0 || row.index >= 64 ||
		((row.child === undefined) !== (row.requestId === undefined)) ||
		(row.child !== undefined && (!validChild(row.child) || row.requestId !== 'cl:'+row.account+':'+row.index)) ||
		!isAddress(row.address) || !isAddress(row.pm) || !STAGES.includes(row.stage) ||
		((row.stage === 'active' || row.stage === 'authorized') &&
			(!proof || !isAnchor(proof.block) || !HASH.test(proof.transactionHash))) ||
		(row.stage === 'active' && !Number.isSafeInteger(row.activatedAt))) {
		throw new Error('CL wallet-pool journal contains an invalid enrollment')
	}
}

export class ClSignerPool {
	private readonly route: string
	/** Known facts per member, keyed by lowercase address (r2.7 B4b1): the redeem role from an unlock or grant read, the Gas from the last post-use check. */
	private readonly known = new Map<string, { redeemAdmin?: boolean; balance?: bigint }>()
	private readonly enrollments = new Map<number, Enrollment>()
	private timer?: ReturnType<typeof setInterval>
	private managing = false
	private pressureAt?: number
	private lastAttemptAt?: number
	private journalAvailable = true

	constructor(
		readonly config: ClSignerPoolConfig,
		private readonly journalPath: string,
		private readonly deps: ClSignerPoolDeps,
	) {
		this.route = [CL_POOL_CHAIN_ID, config.client, config.keyArray, config.contract.toLowerCase()].join(':')
		try {
			this.load()
		} catch (e) {
			this.journalAvailable = false
			this.deps.audit({ event: 'cl.pool.journal_unavailable', reason: errorMessage(e) })
		}
	}

	managesArray(array: string): boolean {
		return this.config.keyArray === array
	}

	matches(client: string, array: string, chainId: number, to: string): boolean {
		return this.config.client === client && this.managesArray(array) &&
			chainId === CL_POOL_CHAIN_ID && getAddress(to) === this.config.contract
	}

	start(): void {
		if (this.timer) return
		const intervalMs = Math.min(1000, Math.max(100, this.config.growAfterMs))
		this.timer = setInterval(() => { void this.tick() }, intervalMs)
		this.timer.unref()
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer)
		this.timer = undefined
	}

	status(): unknown {
		const enrollments = [...this.enrollments.values()].map((row) => {
			try {
				return { ...row, transactionHash: this.deps.getGrant(GRANT_CLIENT, this.grantKey(row.address))?.hash ?? null }
			} catch {
				return { ...row, transactionHash: null }
			}
		})
		return { route: this.route, journalAvailable: this.journalAvailable, pendingRequests: this.deps.signQueue(), enrollments }
	}

	async eligibleWallets(): Promise<string[]> {
		return (await this.assessWallets()).wallets
	}

	/**
	 * ACTIVE registry members, the set `assessWallets` reads (r2.7 B4a-fix2). Synchronous and read-free: it only inspects the registry and the
	 * enrollment rows.
	 */
	activeAddresses(): string[] {
		const registry = this.registry()
		return registry.addresses.filter((_address, index) => {
			const row = this.enrollments.get(index)
			return !row || (row.stage === 'active' && row.account === registry.account && row.address === registry.addresses[index])
		})
	}

	/**
	 * Redeem role of one member at the latest block (r2.7 B4a-fix2). Read on unlock, admission and grant events only, never on a timer.
	 * The result is recorded for `assessWallets` (r2.7 B4b1).
	 */
	async isRedeemAdmin(address: string): Promise<boolean> {
		await this.checkChain()
		const redeemAdmin = await this.role(address, 'latest')
		this.known.set(address.toLowerCase(), { ...this.known.get(address.toLowerCase()), redeemAdmin })
		return redeemAdmin
	}

	/** Records the Gas balance of one member after its use (r2.7 B4b1). The gas keeper reports each post-use read here; this reads nothing. */
	noteBalance(address: string, balanceWei: bigint): void {
		this.known.set(address.toLowerCase(), { ...this.known.get(address.toLowerCase()), balance: balanceWei })
	}

	/**
	 * Signing wallets for one settlement estimate (r2.7 B4b1). Read-free: the redeem role comes from the unlock or grant event and the Gas from
	 * the last post-use check, both already recorded. Only the estimate itself reads the chain. `complete` means every ACTIVE member has both facts,
	 * so a split is decided only on a full picture.
	 */
	async assessWallets(): Promise<{ wallets: string[]; complete: boolean }> {
		if (!this.journalAvailable) throw new SignerError(ErrorCode.UPSTREAM, 'CL wallet-pool journal unavailable')
		if (!this.deps.canManage()) throw denied('CL wallet pool is not available for signing')
		const minimum = BigInt(this.config.minGasBalanceWei)
		const members = this.activeAddresses().map((address) => ({ address, known: this.known.get(address.toLowerCase()) }))
		// A member without the redeem role is fully known once its role is read; a member with it also needs its recorded Gas.
		const complete = members.every(({ known }) => known?.redeemAdmin === false || (known?.redeemAdmin === true && known.balance !== undefined))
		const usable = members.filter(({ known }) => known?.redeemAdmin === true && known.balance !== undefined && known.balance >= minimum).map(({ address }) => address)
		if (!usable.length) {
			if (!complete) {
				throw new SignerError(ErrorCode.UPSTREAM, 'CL signing wallet readiness unavailable')
			}
			throw new SignerError(ErrorCode.NO_IDLE_KEY, 'no authorized CL signing wallet with configured Gas')
		}
		return { wallets: usable, complete }
	}

	/**
	 * Per-role readiness of the ACTIVE registry members (r2.7 B4a). Read-only: no transaction and no state change.
	 * withdrawReady: some wallet holds admin with at least the minimum Gas. fullyReady: the pool has minWallets, every member is active,
	 * and every member holds admin and redeemAdmin with at least the minimum Gas.
	 */
	async readiness(): Promise<{ withdrawReady: boolean; fullyReady: boolean; wallets: { address: string; roles: { admin: boolean; redeemAdmin: boolean }; balance: string }[] }> {
		if (!this.journalAvailable) throw new SignerError(ErrorCode.UPSTREAM, 'CL wallet-pool journal unavailable')
		await this.checkChain()
		const registry = this.registry()
		const active = registry.addresses.filter((_address, index) => {
			const row = this.enrollments.get(index)
			return !row || (row.stage === 'active' && row.account === registry.account && row.address === registry.addresses[index])
		})
		const minimum = BigInt(this.config.minGasBalanceWei)
		const rows = await Promise.all(active.map(async (address) => {
			const [admin, redeemAdmin, balance] = await Promise.all([this.adminRole(address, 'latest'), this.role(address, 'latest'), this.balance(address)])
			return { address, roles: { admin, redeemAdmin }, balance }
		}))
		const funded = (row: (typeof rows)[number]) => row.balance >= minimum
		return {
			withdrawReady: rows.some((row) => row.roles.admin && funded(row)),
			fullyReady: registry.addresses.length >= this.config.minWallets && active.length === registry.addresses.length &&
				rows.every((row) => row.roles.admin && row.roles.redeemAdmin && funded(row)),
			wallets: rows.map((row) => ({ address: row.address, roles: row.roles, balance: row.balance.toString() })),
		}
	}

	private async tick(): Promise<void> {
		if (this.managing || !this.journalAvailable || !this.deps.canManage()) return
		this.managing = true
		try {
			const registry = this.registry()
			const now = this.now()
			const pressure = this.deps.signQueue()
			if (pressure >= this.config.growAtPending) this.pressureAt ??= now
			else this.pressureAt = undefined
			const pending = [...this.enrollments.values()].find((row) => row.stage !== 'active' || registry.addresses.length <= row.index)
			if (this.lastAttemptAt !== undefined && now - this.lastAttemptAt < this.config.cooldownMs) return
			if (pending) {
				this.lastAttemptAt = now
				await this.advance(pending)
				return
			}
			// Growth creates a wallet and then a grant that spends PM gas, so only the explicit auto mode grows on its own (R-PET22, r2.7 B4b1).
			if (this.config.expansion.mode !== 'auto' || pressure === 0 || registry.addresses.length >= this.config.maxWallets) return
			const sustained = this.pressureAt !== undefined && now - this.pressureAt >= this.config.growAfterMs
			if (!sustained && registry.addresses.length >= this.config.minWallets) return
			const index = registry.addresses.length
			const pm = getAddress(this.deps.pm())
			await this.deps.checkEnrollment?.()
			const allocation = await this.deps.reserve(registry.account,index)
			const address = getAddress(allocation.address)
			if ([pm, this.config.contract, ...registry.addresses].includes(address) || BigInt(address) === 0n) {
				throw denied('invalid derived CL signing wallet')
			}
			const row: Enrollment = { account:registry.account,index,...allocation,address,pm,stage:'planned' }
			this.store(row)
			this.lastAttemptAt = now
			this.pressureAt = undefined
			await this.advance(row)
		} catch (e) {
			this.deps.audit({ event: 'cl.pool.paused', reason: errorMessage(e) })
		} finally {
			this.managing = false
		}
	}

	private async advance(row: Enrollment): Promise<void> {
		const registry = this.registry()
		if (registry.account !== row.account || registry.addresses.length < row.index ||
			(registry.addresses.length > row.index && registry.addresses[row.index] !== row.address) ||
			getAddress(this.deps.derive(row.account,row.child ?? row.index)) !== row.address || getAddress(this.deps.pm()) !== row.pm) {
			throw denied('CL pool staged wallet no longer matches the signer registry')
		}
		if (row.requestId === undefined) {
			await this.deps.checkEnrollment?.()
			const allocation = await this.deps.reserve(row.account,row.index,row.address)
			if (allocation.child !== row.index || allocation.address !== row.address) {
				throw denied('legacy CL wallet occupation disagrees with its original coordinate')
			}
			row = { ...row,...allocation }
			this.store(row)
		}
		this.deps.confirm(row)
		await this.checkChain()
		const anchor = await this.finalized()
		const key = this.grantKey(row.address)
		const data = VDR.encodeFunctionData('addRedeemAdmin', [row.address])
		const record = this.deps.getGrant(GRANT_CLIENT, key)
		if (record && (getAddress(record.from) !== row.pm || getAddress(record.to) !== this.config.contract ||
			record.chainId !== CL_POOL_CHAIN_ID || record.array !== 'PM' || record.method !== GRANT_METHOD ||
			record.data.toLowerCase() !== data.toLowerCase() || record.value !== '0' || !HASH.test(record.hash))) {
			throw denied('CL pool grant journal identity mismatch')
		}
		const onChain = await this.role(row.address, anchor)
		const priorProof = row.proof
		let proof: GrantProof | undefined
		if (onChain) {
			if (priorProof) proof = priorProof
			else if (record && await this.finalizedGrant(record.hash, row.pm, row.address, anchor)) proof = { block: anchor, transactionHash: record.hash }
		}
		if (proof) {
			if (!priorProof) this.store({ ...row, stage: 'authorized', proof })
			const balance = await this.balance(row.address)
			if (balance < BigInt(this.config.minGasBalanceWei) || !this.deps.canManage()) return
			const [latestRole, latestPmRole] = await Promise.all([this.role(row.address, 'latest'), this.role(row.pm, 'latest')])
			if (!latestRole || !latestPmRole || !this.deps.canManage()) return
			await this.deps.checkEnrollment?.()
			if (registry.addresses.length === row.index) await this.deps.activate(row)
			this.store({ ...row, stage: 'active', proof, activatedAt: row.activatedAt ?? this.now() })
			// Activation is the event that proves the redeem role and the Gas read just above (r2.7 B4b1).
			this.known.set(row.address.toLowerCase(), { redeemAdmin: true, balance })
			return
		}
		if (record || row.stage === 'authorized' || row.stage === 'active' || this.deps.signQueue() === 0) return
		// A just-mined role may not yet be finalized. Wait for it, without submitting another grant.
		if (await this.role(row.address, 'latest')) return
		if (!(await this.role(row.pm, anchor)) || !(await this.role(row.pm, 'latest'))) throw denied('CL signer PM lacks redeemAdmin')
		const gasLimit = await this.deps.provider().estimateGas({ from: row.pm, to: this.config.contract, data, value: 0n })
		if (gasLimit <= 0n || gasLimit > GRANT_GAS_CAP) throw denied('CL pool grant gas estimate outside allowed range')
		if (!this.deps.canManage() || this.deps.signQueue() === 0) return
		await this.deps.checkEnrollment?.()
		this.deps.confirm(row)
		if (row.stage !== 'armed') this.store({ ...row, stage: 'armed' })
		// TxManager persists signed bytes before broadcast and owns the PM nonce. On restart
		// a trusted journal shows whether the grant was written, regardless of its lost ACK.
		await this.deps.sendGrant({
			client: GRANT_CLIENT, array: 'PM', chainId: CL_POOL_CHAIN_ID, to: this.config.contract,
			clPoolGrantCandidate: row.address,
			candidates: [row.pm], from: row.pm, data, value: 0n, gasLimit, maxGas: GRANT_GAS_CAP,
			idempotencyKey: key, maxInflightPerKey: 1, method: GRANT_METHOD,
			maxGasPriceWei: BigInt(this.config.maxGrantGasPriceWei), skipPostSignCheck: true,
		})
	}

	private registry(): { account: number; addresses: string[] } {
		const registry = this.deps.registry()
		if (registry.addresses.length > this.config.maxWallets) {
			throw denied('CL signer registry exceeds the configured pool size')
		}
		return registry
	}

	private grantKey(address: string): string {
		return `cl-redeem-admin:${CL_POOL_CHAIN_ID}:${this.config.contract.toLowerCase()}:${address.toLowerCase()}`
	}

	private async checkChain(): Promise<void> {
		const raw: unknown = await this.deps.provider().send('eth_chainId', [])
		if (typeof raw !== 'string' || !QUANTITY.test(raw) || BigInt(raw) !== BigInt(CL_POOL_CHAIN_ID)) {
			throw new SignerError(ErrorCode.UPSTREAM, 'CL pool RPC chain identity mismatch')
		}
	}

	private async finalized(): Promise<Anchor> {
		const raw: unknown = await this.deps.provider().send('eth_getBlockByNumber', ['finalized', false])
		if (!isAnchor(raw)) throw new SignerError(ErrorCode.UPSTREAM, 'CL pool has no usable finalized block')
		return { number: raw.number, hash: raw.hash }
	}

	private async finalizedGrant(hash: string, pm: string, target: string, anchor: Anchor): Promise<boolean> {
		const receipt = await this.deps.provider().getTransactionReceipt(hash)
		if (!receipt) return false
		if (receipt.hash.toLowerCase() !== hash.toLowerCase() || !receipt.to ||
			getAddress(receipt.to) !== this.config.contract || getAddress(receipt.from) !== pm ||
			!Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0 || !HASH.test(receipt.blockHash)) {
			throw new SignerError(ErrorCode.UPSTREAM, 'CL pool grant receipt mismatch')
		}
		if (BigInt(receipt.blockNumber) > BigInt(anchor.number)) return false
		const canonical: unknown = await this.deps.provider().send('eth_getBlockByNumber', [`0x${receipt.blockNumber.toString(16)}`, false])
		if (!isAnchor(canonical) || BigInt(canonical.number) !== BigInt(receipt.blockNumber) ||
			canonical.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) {
			throw new SignerError(ErrorCode.UPSTREAM, 'CL pool grant receipt block is not canonical')
		}
		if (receipt.status !== 1) return false
		const added = VDR.encodeEventLog(VDR.getEvent('RedeemAdminAdded')!, [target])
		if (!receipt.logs.some((log) => getAddress(log.address) === this.config.contract && log.data === added.data &&
			log.topics.length === added.topics.length && log.topics.every((topic, index) => topic.toLowerCase() === added.topics[index]))) {
			throw new SignerError(ErrorCode.UPSTREAM, 'CL pool grant receipt omits the exact RedeemAdminAdded event')
		}
		return true
	}

	private async role(address: string, at: Anchor | 'latest'): Promise<boolean> {
		const raw: unknown = await this.deps.provider().send('eth_call', [
			{ to: this.config.contract, data: VDR.encodeFunctionData('redeemAdmins', [address]) },
			at === 'latest' ? at : { blockHash: at.hash, requireCanonical: true },
		])
		if (typeof raw !== 'string' || !/^0x0{63}[01]$/i.test(raw)) {
			throw new SignerError(ErrorCode.UPSTREAM, 'CL pool redeemAdmin read is not a canonical boolean')
		}
		return raw.endsWith('1')
	}

	/** Admin (withdrawNativeBatch) role, read with the same canonical-boolean rule as `role`. */
	private async adminRole(address: string, at: Anchor | 'latest'): Promise<boolean> {
		const raw: unknown = await this.deps.provider().send('eth_call', [
			{ to: this.config.contract, data: VDR.encodeFunctionData('admins', [address]) },
			at === 'latest' ? at : { blockHash: at.hash, requireCanonical: true },
		])
		if (typeof raw !== 'string' || !/^0x0{63}[01]$/i.test(raw)) {
			throw new SignerError(ErrorCode.UPSTREAM, 'CL pool admin read is not a canonical boolean')
		}
		return raw.endsWith('1')
	}

	private async balance(address: string): Promise<bigint> {
		const raw: unknown = await this.deps.provider().send('eth_getBalance', [address, 'latest'])
		if (typeof raw !== 'string' || !QUANTITY.test(raw)) {
			throw new SignerError(ErrorCode.UPSTREAM, 'CL pool Gas balance is unavailable')
		}
		return BigInt(raw)
	}

	private store(row: Enrollment): void {
		appendDurableJournalLine(this.journalPath, `${JSON.stringify({ route: this.route, row })}\n`)
		this.enrollments.set(row.index, row)
		this.deps.audit({ event: `cl.pool.${row.stage}`, index: row.index, address: row.address, transactionHash: row.proof?.transactionHash })
	}

	private load(): void {
		if (!existsSync(this.journalPath)) return
		const text = readFileSync(this.journalPath, 'utf8')
		if (!text.endsWith('\n')) throw new Error('CL wallet-pool journal has an incomplete tail')
		for (const line of text.trimEnd().split('\n')) {
			const event = JSON.parse(line) as { route?: string; row?: Enrollment }
			if (event.route !== this.route || !event.row) throw new Error('CL wallet-pool journal route mismatch')
			const row = event.row
			assertUsableEnrollment(row)
			const prior = this.enrollments.get(row.index)
			if ((!prior && row.stage !== 'planned') || (prior && (row.address !== prior.address || row.pm !== prior.pm ||
				row.account !== prior.account || (prior.requestId !== undefined &&
					(row.requestId !== prior.requestId || row.child !== prior.child)) || STAGES.indexOf(row.stage) < STAGES.indexOf(prior.stage)))) {
				throw new Error('CL wallet-pool journal enrollment mismatch')
			}
			this.enrollments.set(row.index, row)
			if (row.stage === 'active') this.lastAttemptAt = row.activatedAt
		}
	}

	private now(): number {
		return this.deps.now?.() ?? Date.now()
	}
}
