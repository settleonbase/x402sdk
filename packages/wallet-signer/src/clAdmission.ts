import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, linkSync, openSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AbiCoder, FunctionFragment, Interface, getAddress, id, keccak256, toUtf8Bytes } from 'ethers'
import { ErrorCode, SignerError } from './errors'
import type { VerifiedClRequest } from './clPaymentIngress'

const settle = new Interface(['function settleNodeRewards(uint256[] guardianIds,uint256[] amounts,bytes32[] eventKeys)'])
const selector = settle.getFunction('settleNodeRewards')!.selector
const guarded = new Interface(['function settleNodeRewardsGuarded(uint256[] guardianIds,uint256[] amounts,bytes32[] eventKeys,address[] expectedBeneficiaries)'])
export const CL_GUARDED_SELECTOR = guarded.getFunction('settleNodeRewardsGuarded')!.selector
export const isGuardedClSettlement = (data: string): boolean => data.slice(0,10).toLowerCase() === CL_GUARDED_SELECTOR
function paymentAbi(data: string) {
	return isGuardedClSettlement(data) ? { abi: guarded, name: 'settleNodeRewardsGuarded' } as const : { abi: settle, name: 'settleNodeRewards' } as const
}
function decodePayment(data: string) {
	const { abi,name } = paymentAbi(data)
	return abi.decodeFunctionData(name,data)
}
const legacyLabSelector = id('withdrawNative(address,uint256)').slice(0, 10)
export const CL_WITHDRAW_TARGET = '0xc71e246dd78b37c2fabc905d340932f28f503433'
const legacyLabTarget = CL_WITHDRAW_TARGET
export const CL_CHAIN_ID = 224422
const CL_REWARD_WEI = 400_000_000_000_000_000n

export const isClSettlement = (data: string): boolean => data.slice(0, 10).toLowerCase() === selector || isGuardedClSettlement(data)
export const isLegacyLabSettlement = (chainId: number, to: string, data: string): boolean =>
	chainId === CL_CHAIN_ID && to.toLowerCase() === legacyLabTarget && data.slice(0, 10).toLowerCase() === legacyLabSelector

export function isUnifiedClTarget(chainId: number, to: string, data: string): boolean {
	return chainId === CL_CHAIN_ID && to.toLowerCase() === legacyLabTarget &&
		(isClSettlement(data) || isLegacyLabSettlement(chainId, to, data) || isClWithdrawBatchCall(chainId, to, data))
}

/** The batch withdraw call on the CL route: chain 224422, the VDR and the withdrawNativeBatch selector. STOP, replay and sends see it. */
export function isClWithdrawBatchCall(chainId: number, to: string, data: string): boolean {
	return chainId === CL_CHAIN_ID && to.toLowerCase() === legacyLabTarget && data.slice(0, 10).toLowerCase() === CL_WITHDRAW_BATCH_SELECTOR.toLowerCase()
}

/**
 * Batch withdraw route: one VDR.withdrawNativeBatch call pays an array of recipients and amounts. The signer checks no recipient
 * set on this route: the policy rule must carry no itemsIn list. N_max is the gas-bounded cap of one batch.
 */
const batchIface = new Interface(['function withdrawNativeBatch(address[] recipients,uint256[] amounts)'])
export const CL_WITHDRAW_BATCH_SIGNATURE = 'withdrawNativeBatch(address[],uint256[])'
export const CL_WITHDRAW_BATCH_SELECTOR = batchIface.getFunction('withdrawNativeBatch')!.selector
export const CL_WITHDRAW_MAX_ITEMS = 50

/** Structural view of one policy rule, as the route shape check reads it. Rules come from the compiled policy. */
export type ClPolicyRuleShape = {
	to: string
	selectors: readonly string[]
	maxGas?: number
	maxValueWei?: string
	args?: Readonly<Record<string, { itemsIn?: readonly string[]; eq?: unknown; in?: unknown; minItems?: number; maxItems?: number }>>
	equalArrays?: readonly number[]
}
export type ClRouteShape = { guarded: boolean; batch: boolean }

function selectorOfSignature(signature: string): string | null {
	try {
		return FunctionFragment.from(signature).selector.toLowerCase()
	} catch {
		return null
	}
}

/** guarded = every selector is the guarded settlement; batch = every selector is the batch withdraw; null = any other shape (fail closed). */
function ruleFamily(rule: ClPolicyRuleShape): 'guarded' | 'batch' | null {
	if (rule.selectors.length === 0) return null
	const selectors = rule.selectors.map(selectorOfSignature)
	if (selectors.every((s) => s === CL_GUARDED_SELECTOR.toLowerCase())) return 'guarded'
	if (selectors.every((s) => s === CL_WITHDRAW_BATCH_SELECTOR.toLowerCase())) return 'batch'
	return null
}

/** The canonical batch rule: exactly the batch selector, zero value, positive gas, [0,1] equal lengths, no recipient list (itemsIn), bounded items. */
function isCanonicalBatchRule(rule: ClPolicyRuleShape): boolean {
	if (rule.selectors.length !== 1 || selectorOfSignature(rule.selectors[0]!) === null) return false
	let value: bigint
	try { value = BigInt(rule.maxValueWei ?? '0') } catch { return false }
	if (value !== 0n) return false
	if (!(Number.isSafeInteger(rule.maxGas) && rule.maxGas! > 0)) return false
	if (rule.equalArrays?.length !== 2 || rule.equalArrays[0] !== 0 || rule.equalArrays[1] !== 1) return false
	const args = rule.args ?? {}
	if (Object.keys(args).some((key) => key !== '0' && key !== '1')) return false
	const recipients = args['0']
	const amounts = args['1']
	if (!recipients || !amounts) return false
	if (recipients.eq !== undefined || recipients.in !== undefined || amounts.eq !== undefined || amounts.in !== undefined) return false
	// The signer checks no recipient set on this route (CL line rule): a rule that still lists recipients is not the canonical rule.
	if (recipients.itemsIn !== undefined) return false
	for (const bound of [recipients, amounts]) {
		if (!(Number.isSafeInteger(bound.minItems) && bound.minItems! >= 1)) return false
		if (!(Number.isSafeInteger(bound.maxItems) && bound.maxItems! >= 1 && bound.maxItems! <= CL_WITHDRAW_MAX_ITEMS)) return false
	}
	return true
}

/**
 * Shape of the CL route's rules on the settlement contract. Every rule must be a guarded settle rule or a batch rule, with a positive
 * gas cap and no mixed selectors. Any other selector, including a single-recipient withdrawNative rule, fails the whole route closed.
 * guarded: at least one settle rule. batch: at least one batch rule, all of them canonical.
 */
export function clRouteShape(rules: readonly ClPolicyRuleShape[], contract: string): ClRouteShape {
	const route = rules.filter((rule) => rule.to.toLowerCase() === contract.toLowerCase())
	const none: ClRouteShape = { guarded: false, batch: false }
	if (route.length === 0) return none
	const families = route.map(ruleFamily)
	if (families.some((family) => family === null)) return none
	if (route.some((rule) => !(Number.isSafeInteger(rule.maxGas) && rule.maxGas! > 0))) return none
	const batchRules = route.filter((_, i) => families[i] === 'batch')
	if (!batchRules.every(isCanonicalBatchRule)) return none
	return { guarded: families.includes('guarded'), batch: batchRules.length > 0 }
}

/**
 * The item bound of the route's canonical batch rules (withdrawMaxItems before the CL_WITHDRAW_MAX_ITEMS cap): the smaller of the two
 * maxItems bounds of each batch rule, and the smallest across the rules. 0 when the route has no batch rule or any rule is not canonical.
 */
export function clBatchMaxItems(rules: readonly ClPolicyRuleShape[], contract: string): number {
	if (!clRouteShape(rules, contract).batch) return 0
	const bounds = rules
		.filter((rule) => rule.to.toLowerCase() === contract.toLowerCase() && ruleFamily(rule) === 'batch')
		.map((rule) => [rule.args?.['0']?.maxItems, rule.args?.['1']?.maxItems])
	if (bounds.length === 0) return 0
	const items = bounds.map(([recipients, amounts]) => (recipients === undefined || amounts === undefined ? 0 : Math.min(recipients, amounts)))
	return Math.min(...items)
}

/** Fee ceiling of the batch withdraw on chain 224422, in Gwei. The canonical batch rule must carry it. */
export const CL_WITHDRAW_MAX_GAS_PRICE_GWEI = 0.03

/**
 * True when the grant carries the batch withdraw fee ceiling on chain 224422: present, positive and at most 0.03 Gwei. Without it the
 * batch rule is not offered, so withdraw is refused and readiness reports batch-policy-not-canonical.
 */
export function clBatchPriceCapOk(maxGasPriceGwei: Readonly<Record<string, number>> | undefined): boolean {
	const cap = maxGasPriceGwei?.[String(CL_CHAIN_ID)]
	return typeof cap === 'number' && Number.isFinite(cap) && cap > 0 && cap <= CL_WITHDRAW_MAX_GAS_PRICE_GWEI
}

const settledEvent = new Interface(['event NodeRewardSettled(uint256 indexed guardianId,address indexed beneficiary,uint256 amount,bytes32 indexed eventKey)'])
const skippedEvent = new Interface(['event NodeRewardBeneficiaryMismatch(uint256 indexed guardianId,bytes32 indexed eventKey,address expectedBeneficiary,address actualBeneficiary)'])
const settledTopic = settledEvent.getEvent('NodeRewardSettled')!.topicHash
const skippedTopic = skippedEvent.getEvent('NodeRewardBeneficiaryMismatch')!.topicHash
export function clReceiptPaymentKeys(to: string, data: string, logs: readonly { address: string; topics: readonly string[]; data: string }[], beneficiaries?: ReadonlyMap<string,string>): string[] | undefined {
	try {
		const [ids, amounts, keys] = decodePayment(data)
		const expected = new Map<string, { guardian: bigint; amount: bigint }>(
			keys.map((key: string, i: number) => [key.toLowerCase(), { guardian: ids[i], amount: amounts[i] }]),
		)
		const seen = new Set<string>()
		const proven = new Set<string>()
		for (const log of logs) {
			if (log.address.toLowerCase() !== to.toLowerCase() || log.topics[0] !== settledTopic) continue
			const key = log.topics[3]?.toLowerCase()
			const row = key && expected.get(key)
			if (!row || !key) continue
			if (seen.has(key)) {
				proven.delete(key)
				continue
			}
			seen.add(key)
			try {
				const event = settledEvent.decodeEventLog('NodeRewardSettled',log.data,log.topics)
				if (row.guardian !== event.guardianId || row.amount !== event.amount || BigInt(event.beneficiary) === 0n) continue
				if (!beneficiaries || beneficiaries.get(key)?.toLowerCase() === String(event.beneficiary).toLowerCase()) proven.add(key)
			} catch { /* This event is not proven; other receipt events can still be verified. */ }
		}
		if (isGuardedClSettlement(data)) {
			for (const log of logs) {
				if (log.address.toLowerCase() === to.toLowerCase() && log.topics[0] === skippedTopic) proven.delete(log.topics[2]?.toLowerCase())
			}
		}
		return [...proven]
	} catch { return undefined }
}

export function clReceiptSkippedKeys(to: string, data: string, logs: readonly { address: string; topics: readonly string[]; data: string }[]): string[] {
	if (!isGuardedClSettlement(data)) return []
	const [guardians,,events,recipients] = decodePayment(data)
	const wanted = new Map<string,{ guardian:bigint; recipient:string }>(events.map((key:string,i:number) =>
		[key.toLowerCase(),{ guardian:guardians[i],recipient:String(recipients[i]).toLowerCase() }]))
	const seen = new Set<string>()
	const skipped = new Set<string>()
	for (const log of logs) {
		const key = log.topics[2]?.toLowerCase()
		if (log.address.toLowerCase() !== to.toLowerCase() || log.topics[0] !== skippedTopic || !key || !wanted.has(key)) continue
		if (seen.has(key)) { skipped.delete(key); continue }
		seen.add(key)
		try {
			const event = skippedEvent.decodeEventLog('NodeRewardBeneficiaryMismatch',log.data,log.topics)
			const row = wanted.get(key)!
			if (event.guardianId === row.guardian && String(event.expectedBeneficiary).toLowerCase() === row.recipient &&
				String(event.actualBeneficiary).toLowerCase() !== row.recipient) skipped.add(key)
		} catch { /* Malformed receipt evidence cannot confirm a skip. */ }
	}
	for (const log of logs) {
		if (log.address.toLowerCase() === to.toLowerCase() && log.topics[0] === settledTopic) skipped.delete(log.topics[3]?.toLowerCase())
	}
	return [...skipped]
}
export function clReceiptMatches(to: string, data: string, logs: readonly { address: string; topics: readonly string[]; data: string }[]): boolean {
	const proven = clReceiptPaymentKeys(to,data,logs)
	return proven !== undefined && proven.length === decodePayment(data)[2].length
}

export type ClAdmissionConfig = { ledgerId: string; ledgerInstanceId?: string; firstSourceBlock?: number; checkpointSha256?: string }
export type ClAdmissionInitConfig = { ledgerId: string }
type ClAdmissionOpenMode = 'runtime' | 'import'
type ClAdmissionInitMode = 'new' | 'import-pending'
type ImportedClRow = Row & { client: string; paymentKey: string; fingerprint: string; status: 'paid' | 'held'; txHash?: string }
type SourceRow = { blockNumber: number; withdrawalIndex: number }
type JobSourceRow = SourceRow & { beneficiary: string }
type Row = { blockNumber: number; eventKey: string; amount: bigint }
type Prior = { fingerprint: string; state: 'queued' | 'signing' | 'signed' | 'paid'; wallet: string | null; nonce: number | null; hash: string | null }
export type ClReservation = { client: string; paymentKey: string; fingerprint: string; childId?: string }
export const CL_JOB_VERSION = 'cl-job-v1'
export type ClJobCall = { array: string; to: string; data: string; sources: JobSourceRow[] }
export type ClJobChild = ClReservation & { childId: string; indexes: number[]; call: ClJobCall }
type ClChildRow = { child_id: string; indexes: string; state: 'queued' | 'signing' | 'signed' | 'paid' | 'held' | 'unknown' | 'split'; wallet: string | null; nonce: number | null; hash: string | null }
type ClJobStatus = 'PENDING' | 'SETTLED' | 'HELD' | 'UNKNOWN'
type ClJobRowStatus = 'PENDING' | 'SIGNED' | 'PAID' | 'SKIPPED' | 'HELD' | 'UNKNOWN'

export function clJobFingerprint(call: ClJobCall): string {
	return keccak256(toUtf8Bytes(JSON.stringify([CL_JOB_VERSION, call.array, CL_CHAIN_ID, getAddress(call.to).toLowerCase(),
		call.data.toLowerCase(), '0', call.sources.map(({ blockNumber, withdrawalIndex, beneficiary }) => [blockNumber, withdrawalIndex, getAddress(beneficiary).toLowerCase()])])))
}

export function clJobSourceRows(data: string, raw: unknown): { rows: Row[]; sources: JobSourceRow[] } {
	if (!Array.isArray(raw)) throw refusal('format', 'CL source rows and beneficiaries are required')
	const sources = raw.map((row: Partial<JobSourceRow> | null) => {
		if (!row || Object.keys(row).sort().join(',') !== 'beneficiary,blockNumber,withdrawalIndex' ||
			typeof row.beneficiary !== 'string' || !/^0x[0-9a-f]{40}$/i.test(row.beneficiary) || BigInt(row.beneficiary) === 0n) {
			throw refusal('format', 'valid CL source beneficiary is required')
		}
		return { blockNumber: row.blockNumber!, withdrawalIndex: row.withdrawalIndex!, beneficiary: getAddress(row.beneficiary.toLowerCase()) }
	})
	if (isGuardedClSettlement(data)) {
		const addresses = decodePayment(data)[3]
		if (addresses.length !== sources.length || !sources.every((row,i) => getAddress(addresses[i]) === row.beneficiary)) {
			throw refusal('format', 'guarded CL calldata beneficiary does not match the authenticated source row')
		}
	}
	return { rows: clSourceRows(data,sources.map(({ blockNumber,withdrawalIndex }) => ({ blockNumber,withdrawalIndex }))), sources }
}

export function clChildCalldata(data: string, indexes: readonly number[], originalPayees?: readonly string[]): string {
	const columns = Array.from(decodePayment(data))
	const { abi,name } = paymentAbi(data)
	if (!isGuardedClSettlement(data) && originalPayees) {
		if (originalPayees.length !== columns[0].length) throw new Error('legacy CL parent is missing original recipients')
		return guarded.encodeFunctionData('settleNodeRewardsGuarded',[...columns,originalPayees].map((column) => indexes.map((index) => column[index])))
	}
	return abi.encodeFunctionData(name,columns.map((column) => indexes.map((index) => column[index])))
}

function childKey(paymentKey: string, indexes: readonly number[]): string {
	return `vdr-settle:${keccak256(toUtf8Bytes(JSON.stringify([CL_JOB_VERSION, paymentKey, indexes])))}`
}


export function normalizeClAdmission(raw: unknown): ClAdmissionConfig | undefined {
	if (raw === undefined) return undefined
	const c = raw as Partial<ClAdmissionConfig> | null
	const fields = c ? Object.keys(c).sort().join(',') : ''
	if (!c || !['ledgerId','firstSourceBlock,ledgerId','ledgerId,ledgerInstanceId','checkpointSha256,firstSourceBlock,ledgerId'].includes(fields) ||
		(c.checkpointSha256 !== undefined && !/^[0-9a-f]{64}$/.test(c.checkpointSha256)) ||
		typeof c.ledgerId !== 'string' || !/^[0-9a-f]{32,64}$/.test(c.ledgerId) ||
		(c.firstSourceBlock !== undefined && (!Number.isSafeInteger(c.firstSourceBlock) || c.firstSourceBlock < 0)) ||
		(c.ledgerInstanceId !== undefined && !CL_INSTANCE_ID.test(c.ledgerInstanceId)) ||
		(c.checkpointSha256 !== undefined && c.firstSourceBlock === undefined)) {
		throw new Error('config: clAdmission ledger identity or legacy checkpoint fields are invalid')
	}
	return { ledgerId: c.ledgerId, ...(c.ledgerInstanceId !== undefined ? { ledgerInstanceId: c.ledgerInstanceId } : {}),
		...(c.firstSourceBlock !== undefined ? { firstSourceBlock: c.firstSourceBlock } : {}),
		...(c.checkpointSha256 !== undefined ? { checkpointSha256: c.checkpointSha256 } : {}) }
}

/**
 * Reason of a settlement refusal, as the daemon classifies it. format: the request is malformed and may succeed when regrouped. key_conflict: the
 * key is bound to other content. policy: the policy or the nonce rule refused it. route: the route does not match. stop: the STOP observation refused it.
 */
export type ClSettlementRefusalReason = 'format' | 'key_conflict' | 'policy' | 'route' | 'stop'

function refusal(reason: ClSettlementRefusalReason, message: string, blocks: readonly number[] = []): SignerError {
	return new SignerError(ErrorCode.POLICY_DENIED, message, { clAdmissionRejected: true, sourceBlocks: blocks, reason })
}

export function clGasCapRefusal(reservation: ClReservation): SignerError {
	return new SignerError(ErrorCode.POLICY_DENIED, 'CL payment permanently closed before admission: all gas estimates exceeded the effective cap', {
		clGasCapClosed: { paymentKey: reservation.paymentKey, requestFingerprint: reservation.fingerprint },
	})
}

export const CL_GAS_LIMIT_REFUSAL_MESSAGE = 'CL batch exceeds the policy gas limit; submit smaller batches'
export function clGasLimitRefusal(reservation: ClReservation): SignerError {
	return new SignerError(ErrorCode.POLICY_DENIED, CL_GAS_LIMIT_REFUSAL_MESSAGE, {
		reason: 'gas_limit_exceeded', paymentKey: reservation.paymentKey, requestFingerprint: reservation.fingerprint,
	})
}

export function clSourceRows(data: string, source: unknown): Row[] {
	if (!Array.isArray(source) || source.length < 1 || source.length > 29) throw refusal('format', 'CL source rows are required')
	try {
		const columns = decodePayment(data)
		const [ids,amounts,keys] = columns
		const { abi,name } = paymentAbi(data)
		if (ids.length !== source.length || amounts.length !== source.length || keys.length !== source.length ||
			abi.encodeFunctionData(name,columns).toLowerCase() !== data.toLowerCase()) {
			throw refusal('format', 'noncanonical CL calldata or source row count')
		}
		const seen = new Set<string>()
		return source.map((row: SourceRow, i) => {
			if (!row || typeof row !== 'object' || Object.keys(row).sort().join(',') !== 'blockNumber,withdrawalIndex' ||
				!Number.isSafeInteger(row.blockNumber) || row.blockNumber < 0 ||
				!Number.isSafeInteger(row.withdrawalIndex) || row.withdrawalIndex < 0) throw refusal('format', 'invalid CL source row')
			const eventKey = keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [row.blockNumber, row.withdrawalIndex]))
			if (eventKey !== keys[i].toLowerCase() || seen.has(eventKey)) throw refusal('format', 'CL event key does not bind a unique source row', [row.blockNumber])
			if (amounts[i] <= 0n) throw refusal('format', 'CL calldata amount must be positive', [row.blockNumber])
			seen.add(eventKey)
			return { blockNumber: row.blockNumber, eventKey, amount: amounts[i] }
		})
	} catch (error) {
		if (error instanceof SignerError) throw error
		throw refusal('format', 'invalid CL settlement calldata')
	}
}

const location = (dataDir: string): string => join(dataDir, 'cl-admission.sqlite')
const CL_INSTANCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export function initializeClAdmission(dataDir: string, config: ClAdmissionInitConfig, mode: ClAdmissionInitMode = 'new'): string {
	if (!/^[0-9a-f]{32,64}$/.test(config.ledgerId)) throw new Error('CL new ledger ID is invalid')
	const file = location(dataDir)
	const staging = `${file}.init-${randomUUID()}`
	closeSync(openSync(staging, 'wx', 0o600))
	const instanceId = randomUUID()
	let db: DatabaseSync | undefined
	try {
		db = new DatabaseSync(staging)
		db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;
			BEGIN IMMEDIATE;
			CREATE TABLE identity (ledger_id TEXT NOT NULL, reward_wei TEXT NOT NULL, first_block INTEGER, instance_id TEXT NOT NULL, legacy_floor INTEGER, provisioning_state TEXT NOT NULL);
			CREATE TABLE requests (client TEXT NOT NULL, payment_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
				state TEXT NOT NULL CHECK(state IN ('queued','signing','signed','paid')),
				wallet TEXT, nonce INTEGER, hash TEXT, PRIMARY KEY(client, payment_key), UNIQUE(wallet, nonce));
			CREATE TABLE preflights (client TEXT NOT NULL, payment_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
				closed INTEGER NOT NULL DEFAULT 0 CHECK(closed IN (0,1)),
				PRIMARY KEY(client, payment_key));
			CREATE TABLE events (event_key TEXT PRIMARY KEY, block_number INTEGER NOT NULL, amount TEXT NOT NULL,
				client TEXT NOT NULL, payment_key TEXT NOT NULL, FOREIGN KEY(client,payment_key) REFERENCES requests(client,payment_key));
			CREATE INDEX events_block ON events(block_number);
			CREATE TABLE jobs (client TEXT NOT NULL, payment_key TEXT NOT NULL, payload TEXT NOT NULL,
				PRIMARY KEY(client,payment_key), FOREIGN KEY(client,payment_key) REFERENCES requests(client,payment_key));
			CREATE TABLE children (client TEXT NOT NULL, payment_key TEXT NOT NULL, child_id TEXT NOT NULL, indexes TEXT NOT NULL,
				state TEXT NOT NULL CHECK(state IN ('queued','signing','signed','paid','held','unknown','split')), wallet TEXT, nonce INTEGER, hash TEXT,
				PRIMARY KEY (client,payment_key,child_id), UNIQUE(wallet,nonce),
				FOREIGN KEY(client,payment_key) REFERENCES jobs(client,payment_key));
			CREATE INDEX child_dispatch ON children(state);
			CREATE TABLE paid_events (event_key TEXT PRIMARY KEY, tx_hash TEXT NOT NULL,
				FOREIGN KEY(event_key) REFERENCES events(event_key));
			CREATE TABLE migration_checkpoint (digest TEXT PRIMARY KEY);
			CREATE TABLE blocked_sources (block_number INTEGER PRIMARY KEY);
			CREATE TABLE migrated_holds (event_key TEXT PRIMARY KEY, tx_hash TEXT, FOREIGN KEY(event_key) REFERENCES events(event_key));
			CREATE TABLE request_nonces (nonce TEXT PRIMARY KEY, signed_at INTEGER NOT NULL);
			CREATE TABLE skipped_events (event_key TEXT PRIMARY KEY, tx_hash TEXT NOT NULL, FOREIGN KEY(event_key) REFERENCES events(event_key));
			CREATE TABLE cl_gas_limit_refusals (client TEXT NOT NULL, payment_key TEXT NOT NULL, child_id TEXT NOT NULL,
				request_fingerprint TEXT NOT NULL, event_keys TEXT NOT NULL, PRIMARY KEY(client,payment_key,child_id));
			CREATE TABLE cl_gas_limit_refusal_schema (enabled INTEGER NOT NULL CHECK(enabled=1));
			INSERT INTO cl_gas_limit_refusal_schema VALUES(1);`)
		db.prepare('INSERT INTO identity VALUES (?,?,?,?,?,?)').run(config.ledgerId, CL_REWARD_WEI.toString(), null, instanceId, null,
			mode === 'new' ? 'ready-new' : 'pending-import')
		db.exec('COMMIT')
	} catch (error) {
		db?.close()
		db = undefined
		for (const path of [staging, `${staging}-wal`, `${staging}-shm`]) {
			try { unlinkSync(path) } catch { /* Preserve the initialization failure. */ }
		}
		throw error
	} finally {
		db?.close()
	}
	try {
		const fd = openSync(staging, 'r')
		try { fsyncSync(fd) } finally { closeSync(fd) }
		linkSync(staging, file)
		unlinkSync(staging)
		const dirFd = openSync(dataDir, 'r')
		try { fsyncSync(dirFd) } finally { closeSync(dirFd) }
	} catch (error) {
		try { unlinkSync(staging) } catch { /* Keep the original initialization error. */ }
		throw error
	}
	return instanceId
}

export function readClAdmissionSetup(dataDir: string, ledgerId: string): { ledgerInstanceId: string; provisioningState: string } {
	const file = location(dataDir)
	if (!existsSync(file)) throw new Error('CL admission ledger has not been initialized')
	const db = new DatabaseSync(file, { readOnly: true })
	try {
		const columns = new Set((db.prepare('PRAGMA table_info(identity)').all() as { name: string }[]).map((row) => row.name))
		if (!columns.has('instance_id') || !columns.has('provisioning_state')) throw new Error('CL ledger setup binding is incomplete')
		const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((row) => row.name))
		if (!['identity','requests','preflights','events','jobs','children','paid_events','migration_checkpoint','blocked_sources','migrated_holds','request_nonces','skipped_events']
			.every((name) => tables.has(name))) throw new Error('CL ledger setup schema is incomplete')
		const rows = db.prepare('SELECT ledger_id,reward_wei,first_block,instance_id,legacy_floor,provisioning_state FROM identity').all()
		const row = rows[0]
		if (rows.length !== 1 || row!.ledger_id !== ledgerId || row!.reward_wei !== CL_REWARD_WEI.toString() ||
			typeof row!.instance_id !== 'string' || !CL_INSTANCE_ID.test(row!.instance_id) || typeof row!.provisioning_state !== 'string') {
			throw new Error('CL ledger setup identity does not match the configured ID')
		}
		const state = String(row!.provisioning_state)
		if (!['ready-new','pending-import','ready-imported','ready-bound'].includes(state)) {
			throw new Error('CL ledger setup state is unknown')
		}
		const markers = db.prepare('SELECT digest FROM migration_checkpoint').all()
		const markerValid = markers.length === 1 && typeof markers[0]?.digest === 'string' && /^[0-9a-f]{64}$/.test(markers[0].digest)
		if (((state === 'ready-imported' || (state === 'ready-bound' && markers.length > 0)) && !markerValid) ||
			((state === 'ready-new' || state === 'pending-import' || state === 'ready-bound') && markers.length > 0 && !markerValid) ||
			((state === 'ready-new' || state === 'pending-import') && markers.length !== 0)) {
			throw new Error('CL ledger setup marker does not match its committed state')
		}
		const floor = row!.legacy_floor
		if (((state === 'ready-new' || state === 'pending-import') && floor !== null) ||
			(state === 'ready-bound' && (typeof floor !== 'number' || !Number.isSafeInteger(floor) || floor !== row!.first_block)) ||
			(state === 'ready-imported' && (typeof floor !== 'number' || !Number.isSafeInteger(floor) || floor < 0))) {
			throw new Error('CL ledger setup legacy source boundary does not match its committed state')
		}
		return { ledgerInstanceId: row!.instance_id, provisioningState: state }
	} finally { db.close() }
}

/** Offline, one-writer identity binding for a known legacy ledger; never called by service startup. */
export function bindClAdmissionInstance(dataDir: string, legacy: ClAdmissionConfig): string {
	if (!/^[0-9a-f]{32,64}$/.test(legacy.ledgerId) || legacy.firstSourceBlock === undefined) {
		throw new Error('CL legacy identity binding requires the recorded legacy identity and source floor')
	}
	const file = location(dataDir)
	if (!existsSync(file)) throw new Error('CL legacy admission ledger is missing')
	const db = new DatabaseSync(file)
	try {
		db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE;')
		try {
			const columns = new Set((db.prepare('PRAGMA table_info(identity)').all() as { name: string }[]).map((row) => row.name))
			if (!['ledger_id','reward_wei','first_block'].every((name) => columns.has(name))) throw new Error('CL legacy identity schema is unknown')
			const rows = db.prepare(`SELECT ledger_id,reward_wei,first_block${columns.has('instance_id') ? ',instance_id' : ''}${columns.has('legacy_floor') ? ',legacy_floor' : ''}${columns.has('provisioning_state') ? ',provisioning_state' : ''} FROM identity`).all()
			const row = rows[0]
			if (rows.length !== 1 || row!.ledger_id !== legacy.ledgerId || row!.reward_wei !== CL_REWARD_WEI.toString() ||
				row!.first_block !== legacy.firstSourceBlock) throw new Error('CL legacy identity does not match the protected config')
			const tableNames = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((x) => x.name))
			const core = ['identity','requests','preflights','events','jobs','children','paid_events']
			if (!core.every((name) => tableNames.has(name))) throw new Error('CL legacy accounting schema is incomplete')
			const hasCheckpoint = tableNames.has('migration_checkpoint')
			if (hasCheckpoint) {
				const markers = db.prepare('SELECT digest FROM migration_checkpoint').all()
				if (markers.length !== 1 || typeof markers[0]?.digest !== 'string' || !/^[0-9a-f]{64}$/.test(markers[0].digest) ||
					legacy.checkpointSha256 === undefined || markers[0].digest !== legacy.checkpointSha256) {
					throw new Error('CL legacy checkpoint binding does not match the protected config')
				}
				if (!['blocked_sources','migrated_holds','request_nonces','skipped_events'].every((name) => tableNames.has(name))) {
					throw new Error('CL legacy checkpoint accounting schema is incomplete')
				}
			} else {
				if (legacy.checkpointSha256 !== undefined) throw new Error('CL configured checkpoint is missing from the legacy ledger')
				for (const table of ['requests','preflights','events','jobs','children','paid_events','request_nonces','skipped_events','blocked_sources','migrated_holds']) {
					if (!tableNames.has(table)) continue
					if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) throw new Error('CL nonempty legacy ledger requires verified checkpoint continuity')
				}
			}
			if (columns.has('instance_id')) {
				const existing = row!.instance_id
				if (typeof existing !== 'string' || !CL_INSTANCE_ID.test(existing)) throw new Error('CL legacy instance binding is malformed')
				if (!columns.has('legacy_floor') || row!.legacy_floor !== legacy.firstSourceBlock ||
					!columns.has('provisioning_state') || row!.provisioning_state !== 'ready-bound') {
					throw new Error('CL legacy identity binding was not completed')
				}
				if (!['migration_checkpoint','blocked_sources','migrated_holds','request_nonces','skipped_events'].every((name) => tableNames.has(name))) {
					throw new Error('CL existing instance accounting schema is incomplete')
				}
				db.exec('COMMIT')
				return existing
			}
			if (legacy.checkpointSha256 !== undefined && !hasCheckpoint) throw new Error('CL legacy checkpoint is unavailable')
			if (!columns.has('instance_id')) db.exec('ALTER TABLE identity ADD COLUMN instance_id TEXT')
			if (!columns.has('legacy_floor')) db.exec('ALTER TABLE identity ADD COLUMN legacy_floor INTEGER')
			if (!columns.has('provisioning_state')) db.exec('ALTER TABLE identity ADD COLUMN provisioning_state TEXT')
			db.exec('CREATE TABLE IF NOT EXISTS migration_checkpoint (digest TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS blocked_sources (block_number INTEGER PRIMARY KEY); CREATE TABLE IF NOT EXISTS migrated_holds (event_key TEXT PRIMARY KEY, tx_hash TEXT, FOREIGN KEY(event_key) REFERENCES events(event_key)); CREATE TABLE IF NOT EXISTS request_nonces (nonce TEXT PRIMARY KEY, signed_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS skipped_events (event_key TEXT PRIMARY KEY, tx_hash TEXT NOT NULL, FOREIGN KEY(event_key) REFERENCES events(event_key));')
			const instanceId = randomUUID()
			const changed = db.prepare("UPDATE identity SET instance_id=?,legacy_floor=first_block,provisioning_state='ready-bound' WHERE ledger_id=? AND reward_wei=? AND first_block=? AND instance_id IS NULL")
				.run(instanceId, legacy.ledgerId, CL_REWARD_WEI.toString(), legacy.firstSourceBlock)
			if (changed.changes !== 1) throw new Error('CL legacy instance binding did not update exactly one identity')
			db.exec('COMMIT')
			return instanceId
		} catch (error) {
			db.exec('ROLLBACK')
			throw error
		}
	} finally {
		db.close()
	}
}

/** Caps of the in-memory failure record of settlement parents. */
export const CL_FAILURE_PARENTS_MAX = 512
export const CL_FAILURE_HASHES_MAX = 10
export const CL_FAILURE_REASON_MAX = 200
/** The last failure of a parent. `hash` is present only for a failure that has a transaction. */
export type ClFailureNote = { hash?: string; reason: string; at: number }

/**
 * The reason a settlement failure records, or undefined when the error is not a failure of the parent. Only a refusal (POLICY_DENIED) is one:
 * gas price, rate, budget and STOP observation waits are retried in the cluster and never reach the record.
 */
export function clParentFailureReason(error: unknown): string | undefined {
	if (!(error instanceof SignerError) || error.code !== ErrorCode.POLICY_DENIED) return undefined
	const reason = (error.data as { reason?: unknown } | undefined)?.reason
	// A STOP observation failure met in the background is a wait: the parent is retried, and nothing is recorded.
	if (reason === 'stop' || reason === 'gas_limit_exceeded') return undefined
	if (typeof reason === 'string') return reason
	return error.message
}

export class ClAdmission {
	private readonly db: DatabaseSync
	/** Failure record per parent, keyed by client and payment key. Memory only: a restart forgets it. */
	private readonly failures = new Map<string, { hashes: string[]; cancelledHashes: string[]; lastFailure?: ClFailureNote }>()
	private migrationWrite = false
	private readonly importMode: boolean
	private readonly legacyFloor?: number
	constructor(dataDir: string, private readonly config: ClAdmissionConfig, mode: ClAdmissionOpenMode = 'runtime') {
		this.importMode = mode === 'import'
		const file = location(dataDir)
		if (!existsSync(file)) throw new Error('CL admission ledger has not been provisioned')
		this.db = new DatabaseSync(file)
		try {
			this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;')
			const identityColumns = new Set((this.db.prepare('PRAGMA table_info(identity)').all() as { name: string }[]).map((row) => row.name))
			const records = this.db.prepare(`SELECT ledger_id,reward_wei,first_block${identityColumns.has('instance_id') ? ',instance_id' : ''}${identityColumns.has('legacy_floor') ? ',legacy_floor' : ''}${identityColumns.has('provisioning_state') ? ',provisioning_state' : ''} FROM identity`).all()
			const record = records[0]
			if (records.length !== 1 || record!.ledger_id !== config.ledgerId ||
				record!.reward_wei !== CL_REWARD_WEI.toString() ||
				(identityColumns.has('instance_id') && (!config.ledgerInstanceId || !CL_INSTANCE_ID.test(config.ledgerInstanceId) || record!.instance_id !== config.ledgerInstanceId)) ||
				(!identityColumns.has('instance_id') && (config.ledgerInstanceId !== undefined || config.firstSourceBlock === undefined ||
					record!.first_block !== config.firstSourceBlock))) {
				throw new Error('CL admission ledger identity or denomination does not match configured identity')
			}
			if (identityColumns.has('instance_id')) {
				const state = String(record!.provisioning_state)
				const permittedStates = this.importMode ? ['ready-new','ready-imported','ready-bound','pending-import'] : ['ready-new','ready-imported','ready-bound']
				if (!identityColumns.has('provisioning_state') || !permittedStates.includes(state)) {
					throw new Error('CL admission initialization or migration is incomplete')
				}
				const marker = this.db.prepare('SELECT digest FROM migration_checkpoint').all()
				const markerValid = marker.length === 1 && typeof marker[0]?.digest === 'string' && /^[0-9a-f]{64}$/.test(marker[0].digest)
				if ((state === 'ready-new' && marker.length !== 0) ||
					(state === 'pending-import' && marker.length !== 0) ||
					(state === 'ready-imported' && !markerValid) ||
					(state === 'ready-bound' && marker.length !== 0 && !markerValid)) {
					throw new Error('CL admission initialization marker does not match its committed state')
				}
				const inherited = identityColumns.has('legacy_floor') ? record!.legacy_floor : undefined
				if (((state === 'ready-new' || state === 'pending-import') && inherited !== null) ||
					(state === 'ready-bound' && (typeof inherited !== 'number' || !Number.isSafeInteger(inherited) || inherited < 0 || inherited !== record!.first_block)) ||
					(state === 'ready-imported' && (typeof inherited !== 'number' || !Number.isSafeInteger(inherited) || inherited < 0))) {
					throw new Error('CL admission legacy source boundary does not match its committed state')
				}
			}
			const inheritedFloor = identityColumns.has('legacy_floor') ? record!.legacy_floor : record!.first_block
			if (inheritedFloor !== null && inheritedFloor !== undefined &&
				(typeof inheritedFloor !== 'number' || !Number.isSafeInteger(inheritedFloor) || inheritedFloor < 0)) {
				throw new Error('CL admission legacy source boundary is malformed')
			}
			if (typeof inheritedFloor === 'number') this.legacyFloor = inheritedFloor
			const migrationTables = new Set((this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[])
				.map((row) => row.name))
			if (!this.importMode && !['migration_checkpoint','blocked_sources','migrated_holds','request_nonces','skipped_events'].every((name) => migrationTables.has(name))) {
				throw new Error('CL admission accounting schema is incomplete')
			}
			if (!identityColumns.has('instance_id') && !this.importMode) {
				const marker = this.db.prepare('SELECT digest FROM migration_checkpoint').all()
				if (!config.checkpointSha256 || marker.length !== 1 || typeof marker[0]?.digest !== 'string' ||
					!/^[0-9a-f]{64}$/.test(marker[0].digest) || marker[0].digest !== config.checkpointSha256) {
					throw new Error('CL admission legacy identity binding is not complete')
				}
			}
			if (!this.importMode) {
				const integrity = this.db.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined
				if (integrity?.integrity_check !== 'ok') throw new Error('CL admission ledger integrity check failed')
				const hasRefusalTable = migrationTables.has('cl_gas_limit_refusals')
				const hasActivationMarker = migrationTables.has('cl_gas_limit_refusal_schema')
				if (hasActivationMarker && !hasRefusalTable) throw new Error('CL gas-limit refusal evidence table is missing after S6 activation')
				if (!hasActivationMarker) {
					// No marker and no table is a genuine pre-S6 ledger. A table without the marker is preserved, never cleared.
					// Recheck under the SQLite writer lock so concurrent first-open upgrades remain idempotent.
					this.db.exec('BEGIN IMMEDIATE')
					try {
						const lockedTables = new Set((this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((row) => row.name))
						const lockedHasRefusalTable = lockedTables.has('cl_gas_limit_refusals')
						const lockedHasActivationMarker = lockedTables.has('cl_gas_limit_refusal_schema')
						if (lockedHasActivationMarker && !lockedHasRefusalTable) throw new Error('CL gas-limit refusal evidence table is missing after S6 activation')
						if (!lockedHasRefusalTable) this.db.exec('CREATE TABLE IF NOT EXISTS cl_gas_limit_refusals (client TEXT NOT NULL, payment_key TEXT NOT NULL, child_id TEXT NOT NULL, request_fingerprint TEXT NOT NULL, event_keys TEXT NOT NULL, PRIMARY KEY(client,payment_key,child_id))')
						if (!lockedHasActivationMarker) {
							this.db.exec('CREATE TABLE IF NOT EXISTS cl_gas_limit_refusal_schema (enabled INTEGER NOT NULL CHECK(enabled=1))')
							this.db.prepare('INSERT INTO cl_gas_limit_refusal_schema VALUES(1)').run()
						}
						this.db.exec('COMMIT')
					} catch (error) {
						try { this.db.exec('ROLLBACK') } catch { /* preserve the original migration failure */ }
						throw error
					}
				}
				const markers = this.db.prepare('SELECT enabled FROM cl_gas_limit_refusal_schema').all() as { enabled: number }[]
				if (markers.length !== 1 || markers[0]?.enabled !== 1) throw new Error('CL gas-limit refusal activation marker is malformed')
				const columns = this.db.prepare('PRAGMA table_info(cl_gas_limit_refusals)').all() as { name: string; pk: number }[]
				if (columns.map((column) => column.name).join(',') !== 'client,payment_key,child_id,request_fingerprint,event_keys' ||
					columns.map((column) => column.pk).join(',') !== '1,2,3,0,0') throw new Error('CL gas-limit refusal schema is incompatible')
			}
		} catch (error) {
			this.db.close()
			throw error
		}
	}

	close(): void { this.db.close() }

	/** Offline one-writer import only. Empty new ledgers use the separate explicit O_EXCL initializer. */
	importCheckpoint(config: ClAdmissionConfig, document: Uint8Array): void {
		const digest = createHash('sha256').update(document).digest('hex')
		const floor = config.firstSourceBlock
		if (!this.importMode || floor === undefined || config.checkpointSha256 !== digest || this.config.ledgerId !== config.ledgerId ||
			(this.config.firstSourceBlock !== undefined && this.config.firstSourceBlock !== config.firstSourceBlock)) throw new Error('CL checkpoint digest or identity mismatch')
		const root = JSON.parse(Buffer.from(document).toString('utf8'))
		if (!root || typeof root !== 'object' || Object.keys(root).sort().join(',') !== 'blockedBlocks,firstSourceBlock,ledgerId,rows,v' ||
			root.v !== 1 || root.ledgerId !== config.ledgerId || root.firstSourceBlock !== config.firstSourceBlock ||
			!Array.isArray(root.rows) || !Array.isArray(root.blockedBlocks) ||
			root.blockedBlocks.some((n: unknown) => typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) ||
			new Set(root.blockedBlocks).size !== root.blockedBlocks.length || (root.rows.length === 0 && root.blockedBlocks.length === 0)) {
			throw new Error('CL checkpoint format, scope, or accounting evidence is invalid')
		}
		const seen = new Set<string>()
		const rows: ImportedClRow[] = root.rows.map((raw: Record<string, unknown>) => {
			if (!raw || typeof raw !== 'object' ||
				!['amount,blockNumber,client,eventKey,fingerprint,paymentKey,status,withdrawalIndex',
					'amount,blockNumber,client,eventKey,fingerprint,paymentKey,status,txHash,withdrawalIndex'].includes(Object.keys(raw).sort().join(',')) ||
				typeof raw.client !== 'string' || !/^[a-z0-9-]{1,64}$/.test(raw.client) ||
				typeof raw.paymentKey !== 'string' || !/^[a-zA-Z0-9:_-]{1,200}$/.test(raw.paymentKey) ||
				typeof raw.fingerprint !== 'string' || !/^0x[0-9a-f]{64}$/.test(raw.fingerprint) ||
				typeof raw.blockNumber !== 'number' || !Number.isSafeInteger(raw.blockNumber) || raw.blockNumber < floor ||
				typeof raw.withdrawalIndex !== 'number' || !Number.isSafeInteger(raw.withdrawalIndex) || raw.withdrawalIndex < 0 ||
				typeof raw.amount !== 'string' || !/^[1-9][0-9]{0,77}$/.test(raw.amount) ||
				(raw.status !== 'paid' && raw.status !== 'held') ||
				(raw.status === 'paid' && raw.txHash === undefined) ||
				(raw.txHash !== undefined && (typeof raw.txHash !== 'string' || !/^0x[0-9a-f]{64}$/.test(raw.txHash)))) {
				throw new Error('Invalid CL checkpoint row')
			}
			const expectedKey = keccak256(AbiCoder.defaultAbiCoder().encode(['uint256','uint256'], [raw.blockNumber, raw.withdrawalIndex]))
			if (raw.eventKey !== expectedKey || seen.has(expectedKey)) throw new Error('CL checkpoint source row does not bind a unique event key')
			seen.add(expectedKey)
			return { client: raw.client, paymentKey: raw.paymentKey, fingerprint: raw.fingerprint, blockNumber: raw.blockNumber,
				eventKey: expectedKey, amount: BigInt(raw.amount), status: raw.status, txHash: raw.txHash }
		})
		this.migrationWrite = true
		try { this.write(() => {
			const tables = new Set((this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((row) => row.name))
			const identityColumns = new Set((this.db.prepare('PRAGMA table_info(identity)').all() as { name: string }[]).map((row) => row.name))
			const coreTables = ['identity','requests','preflights','events','jobs','children','paid_events']
			if (!coreTables.every((name) => tables.has(name))) throw new Error('CL checkpoint import found an incomplete legacy accounting schema')
			const migrationTables = ['migration_checkpoint','blocked_sources','migrated_holds','request_nonces','skipped_events']
			const migrationPresent = migrationTables.filter((name) => tables.has(name)).length
			if (identityColumns.has('instance_id') && migrationPresent !== migrationTables.length) {
				throw new Error('CL pending import schema is incomplete; refusing to recreate missing accounting tables')
			}
			if (!identityColumns.has('instance_id') && migrationPresent !== 0 && migrationPresent !== migrationTables.length) {
				throw new Error('CL legacy checkpoint schema is partially upgraded; refusing to fill missing accounting tables')
			}
			if (!identityColumns.has('instance_id') && migrationPresent === 0) {
				this.db.exec('CREATE TABLE migration_checkpoint (digest TEXT PRIMARY KEY); CREATE TABLE blocked_sources (block_number INTEGER PRIMARY KEY); CREATE TABLE migrated_holds (event_key TEXT PRIMARY KEY, tx_hash TEXT, FOREIGN KEY(event_key) REFERENCES events(event_key)); CREATE TABLE request_nonces (nonce TEXT PRIMARY KEY, signed_at INTEGER NOT NULL); CREATE TABLE skipped_events (event_key TEXT PRIMARY KEY, tx_hash TEXT NOT NULL, FOREIGN KEY(event_key) REFERENCES events(event_key));')
			}
			const prior = this.db.prepare('SELECT digest FROM migration_checkpoint').all()
			const state = identityColumns.has('provisioning_state')
				? (this.db.prepare('SELECT provisioning_state FROM identity').get() as { provisioning_state: string } | undefined)?.provisioning_state
				: undefined
			if (prior.length === 1 && prior[0]?.digest === digest) {
				if (state === 'ready-imported' || state === undefined) return
				throw new Error('CL checkpoint marker exists but initialization did not commit')
			}
			if (state !== undefined && state !== 'pending-import') throw new Error('CL checkpoint import is not in its explicit pending state')
			if (prior.length || ['requests','preflights','events','jobs','children','paid_events','request_nonces','skipped_events','blocked_sources','migrated_holds']
				.some((table) => this.db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get())) {
				throw new Error('CL checkpoint requires an unused admission store')
			}
			const addRequest = this.db.prepare("INSERT OR IGNORE INTO requests (client,payment_key,fingerprint,state) VALUES (?,?,?,'queued')")
			const addEvent = this.db.prepare('INSERT INTO events VALUES (?,?,?,?,?)')
			const paid = this.db.prepare('INSERT INTO paid_events VALUES (?,?)')
			const held = this.db.prepare('INSERT INTO migrated_holds VALUES (?,?)')
			for (const row of rows) {
				addRequest.run(row.client,row.paymentKey,row.fingerprint)
				this.prior(row)
				addEvent.run(row.eventKey,row.blockNumber,row.amount.toString(),row.client,row.paymentKey)
				if (row.status === 'paid') paid.run(row.eventKey,row.txHash!)
				else held.run(row.eventKey,row.txHash ?? null)
			}
			const addBlock = this.db.prepare('INSERT INTO blocked_sources VALUES (?)')
			for (const block of root.blockedBlocks) addBlock.run(block)
			this.db.prepare('INSERT INTO migration_checkpoint VALUES (?)').run(digest)
			if (identityColumns.has('legacy_floor')) {
				const identity = this.db.prepare('SELECT legacy_floor FROM identity').get() as { legacy_floor: number | null } | undefined
				if (!identity || (identity.legacy_floor !== null && identity.legacy_floor !== floor)) {
					throw new Error('CL checkpoint legacy source boundary conflicts with the initialized ledger')
				}
				this.db.prepare('UPDATE identity SET legacy_floor=? WHERE ledger_id=?').run(floor, config.ledgerId)
			}
			if (identityColumns.has('instance_id') && identityColumns.has('provisioning_state')) {
				const changed = this.db.prepare("UPDATE identity SET provisioning_state='ready-imported' WHERE ledger_id=? AND provisioning_state='pending-import'").run(config.ledgerId)
				if (changed.changes !== 1) throw new Error('CL checkpoint initialization state did not commit exactly once')
			}
		}) } finally { this.migrationWrite = false }
	}

	private prior(reservation: ClReservation): Prior | undefined {
		const row = this.db.prepare('SELECT fingerprint,state,wallet,nonce,hash FROM requests WHERE client=? AND payment_key=?')
			.get(reservation.client, reservation.paymentKey) as Prior | undefined
		if (row && row.fingerprint !== reservation.fingerprint) throw refusal('key_conflict', 'CL payment key already binds a different request')
		return row
	}

	private write<T>(action: () => T): T {
		if (this.importMode && !this.migrationWrite) throw new Error('CL migration-only handle cannot perform runtime admission')
		try {
			this.db.exec('BEGIN IMMEDIATE')
			try {
				const result = action()
				this.db.exec('COMMIT')
				return result
			} catch (error) {
				this.db.exec('ROLLBACK')
				throw error
			}
		} catch (error) {
			if (error instanceof SignerError) throw error
			throw new SignerError(ErrorCode.UPSTREAM, 'CL admission ledger unavailable; retry status is unknown')
		}
	}

	admit(reservation: ClReservation, rows: readonly Row[]): Prior['state'] {
		return this.write(() => {
			const prior = this.prior(reservation)
			if (prior) return prior.state
			if (this.preflightState(reservation) === 'closed') throw clGasCapRefusal(reservation)
			this.checkRows(rows)
			this.db.prepare("INSERT INTO requests (client,payment_key,fingerprint,state) VALUES (?,?,?,'queued')")
				.run(reservation.client, reservation.paymentKey, reservation.fingerprint)
			const add = this.db.prepare('INSERT INTO events VALUES (?,?,?,?,?)')
			for (const row of rows) add.run(row.eventKey, row.blockNumber, row.amount.toString(), reservation.client, reservation.paymentKey)
			this.clearPreflight(reservation)
			return 'queued'
		})
	}

	jobOwned(client: string, paymentKey: string): boolean {
		return this.db.prepare('SELECT 1 FROM jobs WHERE client=? AND payment_key=?').get(client, paymentKey) !== undefined
	}

	acceptJob(reservation: ClReservation, call: ClJobCall, rows: readonly Row[], takeRate?: () => void, authentication?: VerifiedClRequest): void {
		this.write(() => {
			if (authentication) {
				const added = this.db.prepare('INSERT OR IGNORE INTO request_nonces VALUES (?,?)').run(authentication.nonce, authentication.signedAt)
				if (added.changes !== 1) throw refusal('policy', 'CL payment request nonce was already used')
			}
			const prior = this.prior(reservation)
			if (prior) {
				if (!this.jobOwned(reservation.client, reservation.paymentKey)) throw refusal('key_conflict', 'CL key belongs to a legacy signer request')
				if (this.allGasLimitRefused(reservation)) throw clGasLimitRefusal(reservation)
				this.requeueTerminalChildren(reservation)
				return
			}
			if (this.preflightState(reservation)) throw refusal('key_conflict', 'CL key has a legacy preflight requiring review')
			this.checkRows(rows)
			takeRate?.()
			const { client, paymentKey, fingerprint } = reservation
			this.db.prepare("INSERT INTO requests (client,payment_key,fingerprint,state) VALUES (?,?,?,'queued')").run(client,paymentKey,fingerprint)
			this.db.prepare('INSERT INTO jobs VALUES (?,?,?)').run(client,paymentKey,JSON.stringify(call))
			const add = this.db.prepare('INSERT INTO events VALUES (?,?,?,?,?)')
			for (const row of rows) add.run(row.eventKey,row.blockNumber,row.amount.toString(),client,paymentKey)
			this.addChild(reservation, rows.map((_row, i) => i))
		})
	}

	private addChild(reservation: ClReservation, indexes: readonly number[]): void {
		this.db.prepare("INSERT INTO children (client,payment_key,child_id,indexes,state) VALUES (?,?,?,?,'queued')")
			.run(reservation.client,reservation.paymentKey,childKey(reservation.paymentKey,indexes),JSON.stringify(indexes))
	}

	unresolvedSigningClaims(hasJournal: (wallet: string, nonce: number, hash: string, childId: string) => boolean): number {
		const children = this.db.prepare("SELECT child_id,wallet,nonce,hash,state FROM children WHERE state IN ('signing','signed')").all()
		const legacy = this.db.prepare("SELECT COUNT(*) AS count FROM requests WHERE state IN ('signing','signed')").get()
		return Number(legacy?.count ?? 0) + children.filter((row) =>
			row.state !== 'signed' || typeof row.wallet !== 'string' || !Number.isSafeInteger(row.nonce) ||
			typeof row.hash !== 'string' || !hasJournal(row.wallet, Number(row.nonce), row.hash, String(row.child_id))).length
	}

	queuedChildCount(): number {
		const row = this.db.prepare("SELECT COUNT(*) AS count FROM children WHERE state='queued'").get()
		return Number(row?.count)
	}

	/**
	 * Queued children whose child id is not in `waiting`. A child that already waits in the cluster is one queued child and one cluster
	 * request; the caller counts it once, as the request. The ids are matched in chunks, so a long queue stays within the statement parameter limit.
	 */
	queuedChildCountExcept(waiting: readonly string[]): number {
		let overlap = 0
		for (let start = 0; start < waiting.length; start += 500) {
			const chunk = waiting.slice(start, start + 500)
			const row = this.db.prepare(`SELECT COUNT(*) AS count FROM children WHERE state='queued' AND child_id IN (${chunk.map(() => '?').join(',')})`).get(...chunk)
			overlap += Number(row?.count ?? 0)
		}
		return this.queuedChildCount() - overlap
	}

	nextJobs(limit: number, after = 0): { sequence: number; job: ClJobChild }[] {
		const candidates = this.db.prepare(`SELECT c.rowid AS sequence,c.client,c.payment_key,c.child_id,c.indexes,j.payload,r.fingerprint
			FROM children c JOIN jobs j USING(client,payment_key) JOIN requests r USING(client,payment_key)
			WHERE c.state='queued' AND c.rowid>? ORDER BY c.rowid LIMIT ?`).all(after,limit)
		return candidates.map((r) => ({
			sequence: Number(r.sequence),
			job: {
				client: String(r.client), paymentKey: String(r.payment_key), fingerprint: String(r.fingerprint), childId: String(r.child_id),
				indexes: JSON.parse(String(r.indexes)) as number[], call: JSON.parse(String(r.payload)) as ClJobCall,
			},
		}))
	}

	private child(reservation: ClReservation): ClChildRow | undefined {
		if (!this.prior(reservation)) return undefined
		return this.db.prepare('SELECT child_id,indexes,state,wallet,nonce,hash FROM children WHERE client=? AND payment_key=? AND child_id=?')
			.get(reservation.client,reservation.paymentKey,reservation.childId!) as ClChildRow | undefined
	}

	private requeueTerminalChildren(reservation: ClReservation): void {
		const failure = this.failures.get(reservation.client + '\n' + reservation.paymentKey)
		if (!failure?.hashes.length) return
		const parent = this.db.prepare('SELECT payload FROM jobs WHERE client=? AND payment_key=?').get(reservation.client,reservation.paymentKey)
		if (!parent) return
		const call = JSON.parse(String(parent.payload)) as ClJobCall
		const [, , eventKeys] = decodePayment(call.data)
		const children = this.db.prepare("SELECT child_id,indexes,hash FROM children WHERE client=? AND payment_key=? AND state='held'")
			.all(reservation.client,reservation.paymentKey) as { child_id: string; indexes: string; hash: string | null }[]
		for (const child of children) {
			if (typeof child.hash !== 'string' || !failure.hashes.includes(child.hash)) continue
			const keys = (JSON.parse(child.indexes) as number[]).map((index) => String(eventKeys[index]).toLowerCase())
			const resolved = keys.some((eventKey) => this.db.prepare('SELECT 1 FROM paid_events WHERE event_key=? UNION ALL SELECT 1 FROM skipped_events WHERE event_key=? LIMIT 1')
				.get(eventKey,eventKey) !== undefined)
			if (resolved) continue
			this.db.prepare("UPDATE children SET state='queued',wallet=NULL,nonce=NULL,hash=NULL WHERE client=? AND payment_key=? AND child_id=?")
				.run(reservation.client,reservation.paymentKey,child.child_id)
		}
	}

	splitOrHold(job: ClJobChild): boolean {
		return this.write(() => {
			const row = this.child(job)
			if (!row || row.state !== 'queued') return false
			const indexes = JSON.parse(row.indexes) as number[]
			if (indexes.length === 1) this.updateChild(job,'held')
			else {
				this.updateChild(job,'split')
				const mid = Math.floor(indexes.length / 2)
				this.addChild(job,indexes.slice(0,mid))
				this.addChild(job,indexes.slice(mid))
			}
			return true
		})
	}

	/** Durable handoff evidence. Settlement rows and the held child transition commit atomically; withdrawal uses child_id='' for the whole request. */
	recordGasLimitRefusal(reservation: ClReservation, eventKeys: readonly string[]): boolean {
		return this.write(() => {
			const childId = reservation.childId ?? ''
			const normalized = eventKeys.map((key) => key.toLowerCase())
			if (normalized.some((key) => !/^0x[0-9a-f]{64}$/.test(key)) || new Set(normalized).size !== normalized.length) {
				throw new SignerError(ErrorCode.UPSTREAM, 'CL gas-limit refusal event keys are malformed')
			}
			const existing = this.db.prepare('SELECT request_fingerprint,event_keys FROM cl_gas_limit_refusals WHERE client=? AND payment_key=? AND child_id=?')
				.get(reservation.client,reservation.paymentKey,childId) as { request_fingerprint: string; event_keys: string } | undefined
			if (existing) {
				if (existing.request_fingerprint !== reservation.fingerprint || existing.event_keys !== JSON.stringify(normalized)) {
					throw new SignerError(ErrorCode.UPSTREAM, 'CL gas-limit refusal conflicts with durable evidence')
				}
				if (childId) {
					const verified = this.gasLimitRefusals(reservation.client,reservation.paymentKey,reservation.fingerprint)
					if (!verified.some((group) => JSON.stringify(group.eventKeys) === JSON.stringify(normalized))) {
						throw new SignerError(ErrorCode.UPSTREAM, 'CL gas-limit refusal durable child evidence is inconsistent')
					}
				} else if (normalized.length !== 0) {
					throw new SignerError(ErrorCode.UPSTREAM, 'CL withdrawal gas-limit refusal must bind the entire request')
				}
				return true
			}
			if (reservation.childId) {
				const parent = this.db.prepare('SELECT r.fingerprint,j.payload FROM requests r JOIN jobs j USING(client,payment_key) WHERE r.client=? AND r.payment_key=?')
					.get(reservation.client,reservation.paymentKey) as { fingerprint: string; payload: string } | undefined
				const row = this.db.prepare('SELECT indexes,state FROM children WHERE client=? AND payment_key=? AND child_id=?')
					.get(reservation.client,reservation.paymentKey,reservation.childId) as { indexes: string; state: string } | undefined
				if (!parent || parent.fingerprint !== reservation.fingerprint || !row || row.state !== 'queued') return false
				const indexes = JSON.parse(row.indexes) as number[]
				if (indexes.length < 2 || childKey(reservation.paymentKey,indexes) !== reservation.childId) return false
				const call = JSON.parse(parent.payload) as ClJobCall
				if (clJobFingerprint(call) !== reservation.fingerprint) return false
				const [, , allKeys] = decodePayment(call.data)
				const expected = indexes.map((index) => String(allKeys[index]).toLowerCase())
				if (JSON.stringify(expected) !== JSON.stringify(normalized)) return false
				this.db.prepare('INSERT INTO cl_gas_limit_refusals VALUES (?,?,?,?,?)')
					.run(reservation.client,reservation.paymentKey,childId,reservation.fingerprint,JSON.stringify(normalized))
				const changed = this.db.prepare("UPDATE children SET state='held',wallet=NULL,nonce=NULL,hash=NULL WHERE client=? AND payment_key=? AND child_id=? AND state='queued'")
					.run(reservation.client,reservation.paymentKey,reservation.childId)
				if (changed.changes !== 1) throw new SignerError(ErrorCode.UPSTREAM, 'CL gas-limit child changed during durable closure')
				return true
			}
			if (normalized.length !== 0) throw new SignerError(ErrorCode.UPSTREAM, 'CL withdrawal gas-limit refusal must bind the entire request')
			this.db.prepare('INSERT INTO cl_gas_limit_refusals VALUES (?,?,?,?,?)')
				.run(reservation.client,reservation.paymentKey,'',reservation.fingerprint,'[]')
			return true
		})
	}

	private allGasLimitRefused(reservation: ClReservation): boolean {
		const events = this.db.prepare('SELECT event_key FROM events WHERE client=? AND payment_key=?')
			.all(reservation.client,reservation.paymentKey) as { event_key: string }[]
		if (!events.length) return false
		const refusals = this.gasLimitRefusals(reservation.client,reservation.paymentKey,reservation.fingerprint)
		const refused = new Set(refusals.flatMap((row) => row.eventKeys))
		return events.every((row) => refused.has(row.event_key.toLowerCase()))
	}

	gasLimitRefusals(client: string, paymentKey: string, fingerprint: string): { code: number; reason: 'gas_limit_exceeded'; eventKeys: string[] }[] {
		const rows = this.db.prepare("SELECT child_id,event_keys,request_fingerprint FROM cl_gas_limit_refusals WHERE client=? AND payment_key=? AND child_id<>'' ORDER BY rowid")
			.all(client,paymentKey) as { child_id: string; event_keys: string; request_fingerprint: string }[]
		if (!rows.length) return []
		const parent = this.db.prepare('SELECT r.fingerprint,j.payload FROM requests r JOIN jobs j USING(client,payment_key) WHERE r.client=? AND r.payment_key=?')
			.get(client,paymentKey) as { fingerprint: string; payload: string } | undefined
		if (!parent || parent.fingerprint !== fingerprint) throw new SignerError(ErrorCode.UPSTREAM, 'CL gas-limit proof has no matching durable parent')
		const call = JSON.parse(parent.payload) as ClJobCall
		if (clJobFingerprint(call) !== fingerprint) throw new SignerError(ErrorCode.UPSTREAM, 'CL gas-limit proof parent fingerprint is inconsistent')
		const [, , allKeys] = decodePayment(call.data)
		const expectedKeys = allKeys.map((key: unknown) => String(key).toLowerCase())
		const seen = new Set<string>()
		return rows.map((marker) => {
			let eventKeys: string[]
			let indexes: number[]
			try {
				if (marker.request_fingerprint !== fingerprint) throw new Error('gas-limit refusal fingerprint does not match')
				eventKeys = JSON.parse(marker.event_keys) as string[]
				const child = this.db.prepare('SELECT indexes,state,hash FROM children WHERE client=? AND payment_key=? AND child_id=?')
					.get(client,paymentKey,marker.child_id) as { indexes: string; state: string; hash: string | null } | undefined
				if (!child || child.state !== 'held' || child.hash !== null) throw new Error('closed child no longer matches refusal')
				indexes = JSON.parse(child.indexes) as number[]
				if (indexes.length < 2 || childKey(paymentKey,indexes) !== marker.child_id ||
					JSON.stringify(indexes.map((index) => expectedKeys[index])) !== JSON.stringify(eventKeys) ||
					eventKeys.some((key: unknown) => typeof key !== 'string' || seen.has(key) ||
						this.db.prepare('SELECT 1 FROM paid_events WHERE event_key=? UNION ALL SELECT 1 FROM skipped_events WHERE event_key=? LIMIT 1').get(key,key) !== undefined)) {
					throw new Error('refusal rows do not match the current held child')
				}
			} catch {
				throw new SignerError(ErrorCode.UPSTREAM, 'CL gas-limit proof does not match durable uncompleted child evidence')
			}
			for (const key of eventKeys) seen.add(key)
			return { code: ErrorCode.POLICY_DENIED, reason: 'gas_limit_exceeded', eventKeys }
		})
	}

	gasLimitRefusalJobs(): ClJobChild[] {
		const rows = this.db.prepare(`SELECT r.client,r.payment_key,r.fingerprint,j.payload,c.child_id,c.indexes
			FROM cl_gas_limit_refusals g JOIN requests r USING(client,payment_key) JOIN jobs j USING(client,payment_key)
			JOIN children c ON c.client=g.client AND c.payment_key=g.payment_key AND c.child_id=g.child_id
			WHERE g.child_id<>'' ORDER BY g.rowid`).all() as {
			client: string; payment_key: string; fingerprint: string; payload: string; child_id: string; indexes: string
		}[]
		return rows.map((row) => {
			const child: ClJobChild = {
				client: row.client, paymentKey: row.payment_key, fingerprint: row.fingerprint, childId: row.child_id,
				indexes: JSON.parse(row.indexes) as number[], call: JSON.parse(row.payload) as ClJobCall,
			}
			const groups = this.gasLimitRefusals(child.client,child.paymentKey,child.fingerprint)
			if (!groups.some((group) => JSON.stringify(group.eventKeys) === JSON.stringify(this.childPayees(child).map((payee) => payee.eventKey)))) {
				throw new SignerError(ErrorCode.UPSTREAM,'CL gas-limit recovery intent lacks matching durable child evidence')
			}
			return child
		})
	}

	gasLimitRefusalIntentOutcomeByChild(childId: string): 'committed' | 'not-committed' | 'unknown' {
		const parent = this.db.prepare('SELECT c.client,c.payment_key,r.fingerprint FROM children c JOIN requests r USING(client,payment_key) WHERE c.child_id=? LIMIT 1')
			.get(childId) as { client: string; payment_key: string; fingerprint: string } | undefined
		if (!parent) return 'unknown'
		return this.gasLimitRefusalIntentOutcome(parent.client,parent.payment_key,childId,parent.fingerprint)
	}

	gasLimitRefusalIntentOutcome(client: string, paymentKey: string, childId: string, fingerprint: string): 'committed' | 'not-committed' | 'unknown' {
		const marker = this.db.prepare('SELECT request_fingerprint,event_keys FROM cl_gas_limit_refusals WHERE client=? AND payment_key=? AND child_id=?')
			.get(client,paymentKey,childId) as { request_fingerprint: string; event_keys: string } | undefined
		if (marker) {
			if (marker.request_fingerprint !== fingerprint) return 'unknown'
			try {
				const groups = this.gasLimitRefusals(client,paymentKey,fingerprint)
				const keys = JSON.parse(marker.event_keys) as string[]
				return groups.some((group) => JSON.stringify(group.eventKeys) === JSON.stringify(keys)) ? 'committed' : 'unknown'
			} catch { return 'unknown' }
		}
		const parent = this.db.prepare(`SELECT r.fingerprint,j.payload,c.indexes,c.state,c.hash FROM requests r JOIN jobs j USING(client,payment_key)
			JOIN children c ON c.client=r.client AND c.payment_key=r.payment_key AND c.child_id=? WHERE r.client=? AND r.payment_key=?`)
			.get(childId,client,paymentKey) as { fingerprint: string; payload: string; indexes: string; state: string; hash: string | null } | undefined
		if (!parent || parent.fingerprint !== fingerprint || parent.state !== 'queued' || parent.hash !== null) return 'unknown'
		try {
			const call = JSON.parse(parent.payload) as ClJobCall
			const indexes = JSON.parse(parent.indexes) as number[]
			return clJobFingerprint(call) === fingerprint && indexes.length > 1 && childKey(paymentKey,indexes) === childId ? 'not-committed' : 'unknown'
		} catch { return 'unknown' }
	}

	gasLimitWithdrawIntentOutcome(client: string, paymentKey: string, fingerprint: string): 'committed' | 'not-committed' | 'unknown' {
		const row = this.db.prepare("SELECT request_fingerprint,event_keys FROM cl_gas_limit_refusals WHERE client=? AND payment_key=? AND child_id=''")
			.get(client,paymentKey) as { request_fingerprint: string; event_keys: string } | undefined
		if (!row) return 'not-committed'
		return row.request_fingerprint === fingerprint && row.event_keys === '[]' ? 'committed' : 'unknown'
	}

	gasLimitWithdrawRefusal(client: string, paymentKey: string, fingerprint?: string): { code: number; reason: 'gas_limit_exceeded'; requestFingerprint: string } | null {
		const row = fingerprint === undefined
			? this.db.prepare("SELECT request_fingerprint,event_keys FROM cl_gas_limit_refusals WHERE client=? AND payment_key=? AND child_id='' LIMIT 1").get(client,paymentKey)
			: this.db.prepare("SELECT request_fingerprint,event_keys FROM cl_gas_limit_refusals WHERE client=? AND payment_key=? AND child_id='' AND request_fingerprint=?").get(client,paymentKey,fingerprint)
		if (!row) return null
		const refusal = row as { request_fingerprint: string; event_keys: string }
		if (refusal.event_keys !== '[]') throw new SignerError(ErrorCode.UPSTREAM,'CL withdrawal gas-limit proof does not bind the entire request')
		return { code: ErrorCode.POLICY_DENIED, reason: 'gas_limit_exceeded', requestFingerprint: refusal.request_fingerprint }
	}

	/** Retain any changed beneficiary without blocking independently verified siblings. */
	partitionChild(job: ClJobChild, approved: readonly number[], waiting: readonly number[], held: readonly number[]): void {
		this.write(() => {
			const row = this.child(job)
			if (!row || row.state !== 'queued') return
			const original = JSON.parse(row.indexes) as number[]
			const result = [...approved,...waiting,...held]
			if (result.length !== original.length || new Set(result).size !== original.length || result.some((index) => !original.includes(index))) {
				throw new SignerError(ErrorCode.UPSTREAM,'CL child beneficiary partition is inconsistent')
			}
			if (!approved.length && !waiting.length) return this.updateChild(job,'held')
			if (!approved.length && !held.length) return
			this.updateChild(job,'split')
			for (const indexes of [approved,waiting,held]) {
				if (!indexes.length) continue
				this.addChild(job,indexes)
				if (indexes === held) this.updateChild({ ...job, childId: childKey(job.paymentKey,indexes) },'held')
			}
		})
	}

	childPayees(reservation: ClReservation): { index: number; guardianId: bigint; beneficiary: string; eventKey: string }[] {
		const child = this.child(reservation)
		const parent = this.db.prepare('SELECT payload FROM jobs WHERE client=? AND payment_key=?').get(reservation.client,reservation.paymentKey)
		if (!child || !parent) throw new SignerError(ErrorCode.UPSTREAM,'CL child and parent binding unavailable')
		const call = JSON.parse(String(parent.payload)) as ClJobCall
		const [ids,,keys] = decodePayment(call.data)
		return (JSON.parse(child.indexes) as number[]).map((index) => ({
			index, guardianId: ids[index], beneficiary: call.sources[index]!.beneficiary, eventKey: String(keys[index]).toLowerCase(),
		}))
	}

	private updateChild(reservation: ClReservation, state: ClChildRow['state'], hash?: string): void {
		this.db.prepare('UPDATE children SET state=?,hash=COALESCE(?,hash) WHERE client=? AND payment_key=? AND child_id=?')
			.run(state,hash ?? null,reservation.client,reservation.paymentKey,reservation.childId!)
	}

	jobStatus(reservation: ClReservation): { status: ClJobStatus; rows: { eventKey: string; status: ClJobRowStatus; txHash?: string }[] } {
		const empty = { status: 'UNKNOWN' as const, rows: [] }
		if (!this.prior(reservation)) return empty
		const job = this.db.prepare('SELECT payload FROM jobs WHERE client=? AND payment_key=?').get(reservation.client,reservation.paymentKey)
		if (!job) {
			const migrated = this.db.prepare(`SELECT e.event_key,p.tx_hash AS paid_hash,h.event_key AS hold_key,h.tx_hash AS held_hash
				FROM events e LEFT JOIN paid_events p USING(event_key) LEFT JOIN migrated_holds h USING(event_key)
				WHERE e.client=? AND e.payment_key=? ORDER BY e.event_key`).all(reservation.client,reservation.paymentKey)
			if (!migrated.length) return empty
			const rows = migrated.map((row) => {
				const hash = row.paid_hash ?? row.held_hash
				return { eventKey: String(row.event_key), status: row.paid_hash ? 'PAID' as const : row.hold_key ? 'HELD' as const : 'UNKNOWN' as const,
					...(typeof hash === 'string' ? { txHash: hash } : {}) }
			})
			return { status: rows.every((row) => row.status === 'PAID') ? 'SETTLED' : 'HELD', rows }
		}
		const call = JSON.parse(String(job.payload)) as ClJobCall
		const [, , eventKeys] = decodePayment(call.data)
		const projected = new Map<number,{ status: ClJobRowStatus; txHash?: string }>()
		const children = this.db.prepare("SELECT indexes,state,hash FROM children WHERE client=? AND payment_key=? AND state<>'split'")
			.all(reservation.client,reservation.paymentKey)
		for (const child of children) {
			const state = String(child.state)
			const status: ClJobRowStatus = state === 'paid' ? 'PAID' : state === 'signed' ? 'SIGNED' : (state === 'signing' || state === 'unknown') ? 'UNKNOWN' :
				state === 'held' ? 'HELD' : 'PENDING'
			for (const index of JSON.parse(String(child.indexes)) as number[]) {
				if (projected.has(index)) return empty
				projected.set(index,{ status, txHash: typeof child.hash === 'string' ? child.hash : undefined })
			}
		}
		if (projected.size !== eventKeys.length) return empty
		const confirmed = new Map(this.db.prepare(`SELECT p.event_key,p.tx_hash FROM paid_events p JOIN events e USING(event_key)
			WHERE e.client=? AND e.payment_key=?`).all(reservation.client,reservation.paymentKey).map((row) => [String(row.event_key),String(row.tx_hash)]))
		const skipped = new Map(this.db.prepare(`SELECT p.event_key,p.tx_hash FROM skipped_events p JOIN events e USING(event_key)
			WHERE e.client=? AND e.payment_key=?`).all(reservation.client,reservation.paymentKey).map((row) => [String(row.event_key),String(row.tx_hash)]))
		const rows = Array.from(eventKeys, (key, i) => {
			const eventKey = String(key)
			const paidHash = confirmed.get(eventKey)
			const skippedHash = skipped.get(eventKey)
			if (paidHash && !skippedHash) return { eventKey, status: 'PAID' as const, txHash: paidHash }
			if (skippedHash && !paidHash) return { eventKey, status: 'SKIPPED' as const, txHash: skippedHash }
			return { eventKey, ...projected.get(i)! }
		})
		const status = rows.every((row) => row.status === 'PAID') ? 'SETTLED' : rows.some((row) => row.status === 'UNKNOWN') ? 'UNKNOWN' :
			rows.some((row) => row.status === 'PENDING' || row.status === 'SIGNED') ? 'PENDING' : 'HELD'
		return { status, rows }
	}

	private checkRows(rows: readonly Row[]): void {
		const blocked = this.db.prepare('SELECT 1 FROM blocked_sources WHERE block_number=?')
		const unavailable = [...new Set(rows.map((row) => row.blockNumber))].filter((block) => blocked.get(block))
		if (unavailable.length) throw refusal('key_conflict', 'CL source blocks have unresolved baseline reservations', unavailable)
		const duplicate = this.db.prepare('SELECT 1 FROM events WHERE event_key=?')
		// The signer keeps no per-block amount cap. The daemon's block admission is the authority.
		for (const row of rows) {
			if (this.legacyFloor !== undefined && row.blockNumber < this.legacyFloor) {
				throw refusal('key_conflict', 'CL legacy source prefix remains unaccounted', [row.blockNumber])
			}
			if (duplicate.get(row.eventKey)) throw refusal('key_conflict', 'CL source event already reserved or paid', [row.blockNumber])
		}
	}

	private preflightState(reservation: ClReservation): 'open' | 'closed' | undefined {
		const marker = this.db.prepare('SELECT fingerprint,closed FROM preflights WHERE client=? AND payment_key=?')
			.get(reservation.client, reservation.paymentKey)
		if (marker && marker.fingerprint !== reservation.fingerprint) throw refusal('key_conflict', 'CL payment key already binds a different preflight')
		return marker ? (marker.closed === 1 ? 'closed' : 'open') : undefined
	}

	private clearPreflight(reservation: ClReservation): void {
		this.db.prepare('DELETE FROM preflights WHERE client=? AND payment_key=? AND fingerprint=? AND closed=0')
			.run(reservation.client, reservation.paymentKey, reservation.fingerprint)
	}

	/** A preflight marker preserves same-request retry eligibility only. It does not reserve events or funds. */
	startPreflight(reservation: ClReservation, rows: readonly Row[]): void {
		this.write(() => {
			if (this.prior(reservation)) return
			const marker = this.preflightState(reservation)
			if (marker === 'closed') throw clGasCapRefusal(reservation)
			this.checkRows(rows)
			if (!marker) this.db.prepare('INSERT INTO preflights (client,payment_key,fingerprint) VALUES (?,?,?)')
				.run(reservation.client, reservation.paymentKey, reservation.fingerprint)
		})
	}

	discardPreflight(reservation: ClReservation): void {
		this.write(() => this.clearPreflight(reservation))
	}

	/** Fences the exact request forever. An existing admission wins any race with a gas refusal. */
	closeGasCap(reservation: ClReservation): boolean {
		return this.write(() => {
			if (this.prior(reservation)) return false
			const marker = this.preflightState(reservation)
			if (!marker) return false
			if (marker === 'open') this.db.prepare('UPDATE preflights SET closed=1 WHERE client=? AND payment_key=? AND fingerprint=?')
				.run(reservation.client, reservation.paymentKey, reservation.fingerprint)
			return true
		})
	}

	waiting(reservation: ClReservation): 'ADMITTED_WAITING' | 'PREFLIGHT_RETRY' | 'GAS_CAP_CLOSED' | undefined {
		const prior = this.prior(reservation)
		// Imported legacy rows can be represented as queued for fingerprint continuity without
		// owning a signer job. Never report those historical rows as live admitted work.
		if (prior) return prior.state === 'queued' && this.jobOwned(reservation.client,reservation.paymentKey) ? 'ADMITTED_WAITING' : undefined
		const marker = this.preflightState(reservation)
		return marker === 'closed' ? 'GAS_CAP_CLOSED' : marker === 'open' ? 'PREFLIGHT_RETRY' : undefined
	}

	state(reservation: ClReservation): Prior['state'] | undefined { return this.prior(reservation)?.state }

	isQueued(reservation: ClReservation): boolean {
		return reservation.childId ? this.child(reservation)?.state === 'queued' : this.state(reservation) === 'queued'
	}

	walletHasUncertainClaim(wallet: string): boolean {
		const normalized = wallet.toLowerCase()
		return this.db.prepare("SELECT 1 FROM requests WHERE wallet=? AND state='signing' UNION ALL SELECT 1 FROM children WHERE wallet=? AND state='signing' LIMIT 1")
			.get(normalized,normalized) !== undefined
	}

	beginSigning(reservation: ClReservation, wallet: string, nonce: number): void {
		this.write(() => {
			const address = wallet.toLowerCase()
			if (reservation.childId) {
				if (this.child(reservation)?.state !== 'queued' || this.db.prepare('SELECT 1 FROM requests WHERE wallet=? AND nonce=?').get(address,nonce)) {
					throw new SignerError(ErrorCode.UPSTREAM, 'CL child already claimed or wallet nonce previously bound')
				}
				this.db.prepare("UPDATE children SET state='signing',wallet=?,nonce=? WHERE client=? AND payment_key=? AND child_id=?")
					.run(address,nonce,reservation.client,reservation.paymentKey,reservation.childId)
				return
			}
			if (this.jobOwned(reservation.client,reservation.paymentKey) || this.db.prepare('SELECT 1 FROM children WHERE wallet=? AND nonce=?').get(address,nonce) ||
				this.prior(reservation)?.state !== 'queued') throw new SignerError(ErrorCode.UPSTREAM, 'CL request already claimed; signature outcome may be unknown')
			this.db.prepare("UPDATE requests SET state='signing',wallet=?,nonce=? WHERE client=? AND payment_key=?")
				.run(wallet.toLowerCase(), nonce, reservation.client, reservation.paymentKey)
		})
	}

	/**
	 * Records one failure of a settlement parent in memory. The hash is kept only when the failure has a transaction, and the reason is cut to
	 * CL_FAILURE_REASON_MAX. Price, balance and budget waits are not failures and never reach this method.
	 */
	noteFailure(reservation: Pick<ClReservation, 'client' | 'paymentKey'>, reason: string, hash?: string): void {
		const record = this.failureRecord(reservation)
		if (hash !== undefined) this.keepHash(record, hash)
		record.lastFailure = { ...(hash !== undefined ? { hash } : {}), reason: reason.slice(0, CL_FAILURE_REASON_MAX), at: Date.now() }
	}

	/**
	 * Records the hash of a reverted child in memory. It joins the failure hashes only and never sets lastFailure: a revert is counted by its hash,
	 * and the held row carries its reason. Only an error text of the parent is a last failure.
	 */
	noteRevertedHash(reservation: Pick<ClReservation, 'client' | 'paymentKey'>, hash: string): void {
		this.keepHash(this.failureRecord(reservation), hash)
	}

	noteCancelledHash(reservation: Pick<ClReservation, 'client' | 'paymentKey'>, hash: string): void {
		const record = this.failureRecord(reservation)
		this.keepHash(record, hash)
		if (record.hashes.includes(hash) && !record.cancelledHashes.includes(hash)) record.cancelledHashes.push(hash)
	}

	/** The failure record of one parent, created on first use. The oldest parent is dropped first, so the record stays bounded. */
	private failureRecord(reservation: Pick<ClReservation, 'client' | 'paymentKey'>): { hashes: string[]; cancelledHashes: string[]; lastFailure?: ClFailureNote } {
		const name = reservation.client + '\n' + reservation.paymentKey
		let record = this.failures.get(name)
		if (!record) {
			record = { hashes: [], cancelledHashes: [] }
			this.failures.set(name, record)
			while (this.failures.size > CL_FAILURE_PARENTS_MAX) this.failures.delete(this.failures.keys().next().value!)
		}
		return record
	}

	/** Keeps one distinct hash, dropping the oldest when the parent holds more than CL_FAILURE_HASHES_MAX. A repeat does not move it. */
	private keepHash(record: { hashes: string[]; cancelledHashes: string[] }, hash: string): void {
		if (record.hashes.includes(hash)) return
		record.hashes.push(hash)
		if (record.hashes.length > CL_FAILURE_HASHES_MAX) {
			const removed = record.hashes.shift()!
			record.cancelledHashes = record.cancelledHashes.filter((value) => value !== removed)
		}
	}

	/** A successful send of the parent clears its lastFailure. The recorded hashes stay: they are facts of the record. */
	clearLastFailure(reservation: Pick<ClReservation, 'client' | 'paymentKey'>): void {
		const record = this.failures.get(reservation.client + '\n' + reservation.paymentKey)
		if (record) delete record.lastFailure
	}

	/** The failure record of one parent. Each field is present only when it has a value. */
	failureOf(client: string, paymentKey: string): { failures?: string[]; cancelledFailures?: string[]; lastFailure?: ClFailureNote } {
		const record = this.failures.get(client + '\n' + paymentKey)
		if (!record) return {}
		return {
			...(record.hashes.length > 0 ? { failures: [...record.hashes] } : {}),
			...(record.cancelledHashes.length > 0 ? { cancelledFailures: [...record.cancelledHashes] } : {}),
			...(record.lastFailure ? { lastFailure: { ...record.lastFailure } } : {}),
		}
	}

	/** Accept only the same durable transaction's first signature or its same-nonce replacement. */
	recordSigned(reservation: ClReservation, wallet: string, nonce: number, hash: string): void {
		this.write(() => {
			const row = reservation.childId ? this.child(reservation) : this.prior(reservation)
			if (!row || (row.state !== 'signing' && row.state !== 'signed') || row.wallet !== wallet.toLowerCase() || row.nonce !== nonce || (row.state === 'signed' && row.hash !== hash)) {
				throw new SignerError(ErrorCode.UPSTREAM, 'CL signature does not match its durable claim')
			}
			if (reservation.childId) return this.updateChild(reservation,'signed',hash)
			this.db.prepare("UPDATE requests SET state='signed',hash=? WHERE client=? AND payment_key=?")
				.run(hash, reservation.client, reservation.paymentKey)
		})
	}

	recordChildReverted(reservation: ClReservation, wallet: string, nonce: number, hash: string): void {
		this.write(() => {
			const child = this.child(reservation)
			if (!child || (child.state !== 'signing' && child.state !== 'signed' && child.state !== 'held') ||
				child.wallet !== wallet.toLowerCase() || child.nonce !== nonce || (child.hash && child.hash !== hash)) {
				throw new SignerError(ErrorCode.UPSTREAM,'CL reverted transaction does not match its durable child')
			}
			this.updateChild(reservation,'held',hash)
		})
		this.noteRevertedHash(reservation, hash)
	}

	recordChildCancelled(reservation: ClReservation, wallet: string, nonce: number, paymentHash: string): void {
		this.write(() => {
			const child = this.child(reservation)
			if (!child || (child.state !== 'signing' && child.state !== 'signed' && child.state !== 'held') ||
				child.wallet !== wallet.toLowerCase() || child.nonce !== nonce || (child.hash && child.hash !== paymentHash)) {
				throw new SignerError(ErrorCode.UPSTREAM,'CL cancelled transaction does not match its durable child')
			}
			this.updateChild(reservation,'held',paymentHash)
		})
		this.noteCancelledHash(reservation, paymentHash)
	}

	recordChildPayments(reservation: ClReservation, wallet: string, nonce: number, hash: string, provenKeys: readonly string[], skippedKeys: readonly string[] = [], executedData?: string): void {
		this.write(() => {
			const child = this.child(reservation)
			if (!child || !['signing','signed','paid','unknown','held'].includes(child.state) || child.wallet !== wallet.toLowerCase() ||
				child.nonce !== nonce || (child.hash && child.hash !== hash)) {
				throw new SignerError(ErrorCode.UPSTREAM,'CL settlement does not match the durable child')
			}
			const job = this.db.prepare('SELECT payload FROM jobs WHERE client=? AND payment_key=?').get(reservation.client,reservation.paymentKey)!
			const call = JSON.parse(String(job.payload)) as ClJobCall
			const [, , keys] = decodePayment(call.data)
			const childKeys = (JSON.parse(child.indexes) as number[]).map((index) => String(keys[index]).toLowerCase())
			const proof = new Set(provenKeys)
			const skips = new Set(skippedKeys)
			if (proof.size !== provenKeys.length || skips.size !== skippedKeys.length ||
				[...proof,...skips].some((key) => !childKeys.includes(key)) || [...proof].some((key) => skips.has(key)) ||
				(skips.size > 0 && (!executedData || !isGuardedClSettlement(executedData) ||
					executedData !== clChildCalldata(call.data,JSON.parse(child.indexes),call.sources.map((row) => row.beneficiary))))) {
				throw new SignerError(ErrorCode.UPSTREAM,'CL settlement evidence does not belong to this durable child')
			}
			const get = this.db.prepare('SELECT tx_hash FROM paid_events WHERE event_key=?')
			const add = this.db.prepare('INSERT INTO paid_events VALUES (?,?)')
			for (const key of proof) {
				const prior = get.get(key)
				if (prior && prior.tx_hash !== hash) throw new SignerError(ErrorCode.UPSTREAM,'CL event already has a different confirmed payment')
				if (!prior) add.run(key,hash)
			}
			const getSkip = this.db.prepare('SELECT tx_hash FROM skipped_events WHERE event_key=?')
			const addSkip = this.db.prepare('INSERT INTO skipped_events VALUES (?,?)')
			for (const key of proof) if (getSkip.get(key)) throw new SignerError(ErrorCode.UPSTREAM,'CL event already has confirmed skip evidence')
			for (const key of skips) {
				const prior = getSkip.get(key)
				if (get.get(key) || (prior && prior.tx_hash !== hash)) throw new SignerError(ErrorCode.UPSTREAM,'CL skip conflicts with previous finalized evidence')
				if (!prior) addSkip.run(key,hash)
			}
			const complete = childKeys.every((key) => get.get(key)?.tx_hash === hash)
			const resolved = childKeys.every((key) => get.get(key)?.tx_hash === hash || getSkip.get(key)?.tx_hash === hash)
			this.updateChild(reservation,complete ? 'paid' : resolved ? 'held' : 'unknown',hash)
		})
	}

	recordPaid(reservation: ClReservation, wallet: string, nonce: number, hash: string): void {
		this.write(() => {
			const row = reservation.childId ? undefined : this.prior(reservation)
			if (!row || (row.state !== 'signing' && row.state !== 'signed' && row.state !== 'paid') || row.wallet !== wallet.toLowerCase() || row.nonce !== nonce) {
				throw new SignerError(ErrorCode.UPSTREAM, 'CL settlement does not match its durable claim')
			}
			this.db.prepare("UPDATE requests SET state='paid',hash=? WHERE client=? AND payment_key=?")
				.run(hash, reservation.client, reservation.paymentKey)
		})
	}
}
