import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, linkSync, openSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AbiCoder, FunctionFragment, Interface, getAddress, id, keccak256, toUtf8Bytes } from 'ethers'
import { ErrorCode, SignerError } from './errors'
import type { VerifiedClRequest } from './clPaymentIngress'

/** One unsealed attempt of a parent key: the nonce it was signed under, its signing time, and the generation it was signed in. */
export type ClSealAttempt = { nonce: string; signedAt: number; generation: string }
export type ClAttemptSealInput = {
	client: string
	paymentKey: string
	fingerprint: string
	generation: string
	/** The generation the signer holds now (null when the scope is stopped or unavailable). */
	signerGeneration: string | null
	/** True when a cl-admission intent for this key is pending, read under the scope lock. A read error throws before this is set. */
	intentPending: boolean
	/** True when the signer journal holds any record of this key, or the journal is not trusted. Either one means unknown. */
	signerHistory: boolean
	/** KB-121: true only when the trusted journal and the ledger together prove this exact key fully paid. Absent means not proven. */
	signerSettled?: boolean
	/** The event rows the signer recomputed from the original payment content. The caller never supplies these. */
	rows: readonly Row[]
	attempts: readonly ClSealAttempt[]
}
export type ClAttemptSealReply = { outcome: 'accepted' | 'sealed' | 'unknown'; instanceId: string; maxNonceRowid: number | null; crossKeyClear: boolean }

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
export type ClEvidenceReason = 'duplicate' | 'conflict' | 'decode_failure' | 'field_mismatch' | 'suspicious_attribution' |
	'durable_child_conflict' | 'duplicate_terminal_settled' | 'missing_evidence' | 'key_set_unavailable' | 'transaction_mismatch' | 'journal_untrusted' | 'commit_failed' | 'legacy_reason_missing'
function isClEvidenceReason(value: unknown): value is ClEvidenceReason {
	switch (value) {
		case 'duplicate': case 'conflict': case 'decode_failure': case 'field_mismatch': case 'suspicious_attribution':
		case 'durable_child_conflict': case 'duplicate_terminal_settled': case 'missing_evidence': case 'key_set_unavailable':
		case 'transaction_mismatch': case 'journal_untrusted': case 'commit_failed': case 'legacy_reason_missing': return true
		default: return false
	}
}
const REPAIRABLE_CL_EVIDENCE_REASONS = new Set<ClEvidenceReason>([
	'decode_failure','field_mismatch','suspicious_attribution','missing_evidence','key_set_unavailable',
])
export type ClRowClassification =
	| { eventKey: string; result: 'PAID'; source: 'settled' | 'no_event' }
	| { eventKey: string; result: 'SKIPPED'; source: 'beneficiary_mismatch' }
	| { eventKey: string; result: 'UNPROVEN'; source: 'unproven'; reason: string; diagnosis?: string }

/** Keep raw stored evidence, this observation's diagnosis, and an irreversible conflict as separate facts. */
function decodeClEvidenceReason(storedValue: unknown, currentValue: unknown) {
	const storedReason = typeof storedValue === 'string' ? storedValue : undefined
	const currentReason = typeof currentValue === 'string' ? currentValue : undefined
	return {
		storedReason,
		storedValue,
		storedWasNull: storedValue === null,
		knownStoredReason: isClEvidenceReason(storedReason) ? storedReason : undefined,
		currentReason,
		confirmedConflict: storedReason === 'duplicate_terminal_settled' || currentReason === 'duplicate_terminal_settled',
	}
}
type ClReceiptLog = { address: string; topics: readonly string[]; data: string; removed?: boolean; transactionHash?: string; blockNumber?: number; blockHash?: string }
export type ClReceiptIdentity = { hash: string; blockNumber: number; blockHash: string }
export type ClExpectedChildRow = { eventKey: string; guardianId: bigint; amount: bigint; beneficiary: string }
type ClStoredChildRow = { eventKey: string; blockNumber: number; amount: bigint }
export type ClObservedTransactionIdentity = { chainId: number; from: string; to: string; nonce: number; value: string; data: string; hash: string }
export type ClObservationRecordIdentity = { recordId: string; originalHash: string; signedByProcess: boolean }
export type ClSettlementObservation = {
	status: 'waiting' | 'proven' | 'classified' | 'reverted' | 'evidence_conflict' | 'commit_failed'
	recordId: string
	originalHash: string
	signedByProcess: boolean
	parent: { client: string; paymentKey: string; fingerprint: string }
	child: { childId: string; indexes: number[] } | null
	transaction: ClObservedTransactionIdentity
	rows: readonly ClRowClassification[]
	disputedKeys: readonly string[]
	reason?: string
	keySetReason?: 'key_set_unavailable'
	conflicts?: readonly { client: string; paymentKey: string; childId: string; eventKey: string; transaction: ClObservedTransactionIdentity }[]
}

/** Pure classifier for one already-guarded, durable child execution. It never interprets a filtered log set as proof of silence. */
export function classifyClChildReceipt(
	to: string, data: string, logs: readonly ClReceiptLog[], expected: readonly ClExpectedChildRow[], receipt: ClReceiptIdentity,
): ClRowClassification[] {
	const failAll = (reason: ClEvidenceReason) => expected.map(({ eventKey }) => ({ eventKey, result: 'UNPROVEN' as const, source: 'unproven' as const, reason }))
	let ids: readonly bigint[], amounts: readonly bigint[], keys: readonly string[], recipients: readonly string[]
	try {
		if (!isGuardedClSettlement(data)) return failAll('field_mismatch')
		;[ids,amounts,keys,recipients] = decodePayment(data) as unknown as [readonly bigint[],readonly bigint[],readonly string[],readonly string[]]
	} catch { return failAll('decode_failure') }
	if (ids.length !== expected.length || amounts.length !== expected.length || keys.length !== expected.length || recipients.length !== expected.length ||
		expected.some((row,i) => String(keys[i]).toLowerCase() !== row.eventKey.toLowerCase() || ids[i] !== row.guardianId || amounts[i] !== row.amount ||
			String(recipients[i]).toLowerCase() !== row.beneficiary.toLowerCase())) return failAll('field_mismatch')
	const byKey = new Map(expected.map((row) => [row.eventKey.toLowerCase(),row]))
	const candidates = new Map<string,{ settled: Array<{ valid: boolean; reason?: ClEvidenceReason }>; skipped: Array<{ valid: boolean; reason?: ClEvidenceReason }> }>()
	const suspicious = new Set<string>()
	let unattributedSuspicion = false
	for (const log of logs) {
		if (log.address.toLowerCase() !== to.toLowerCase() || (log.topics[0]?.toLowerCase() !== settledTopic.toLowerCase() &&
			log.topics[0]?.toLowerCase() !== skippedTopic.toLowerCase())) continue
		const isSettled = log.topics[0]?.toLowerCase() === settledTopic.toLowerCase()
		const key = log.topics[isSettled ? 3 : 2]?.toLowerCase()
		if (!key || !byKey.has(key)) { unattributedSuspicion = true; continue }
		const row = byKey.get(key)!
		const eventRows = candidates.get(key) ?? { settled: [], skipped: [] }
		const bucket = isSettled ? eventRows.settled : eventRows.skipped
		candidates.set(key,eventRows)
		if (log.removed === true || log.transactionHash?.toLowerCase() !== receipt.hash.toLowerCase() ||
			log.blockNumber !== receipt.blockNumber || log.blockHash?.toLowerCase() !== receipt.blockHash.toLowerCase()) {
			suspicious.add(key)
			bucket.push({ valid:false,reason:'suspicious_attribution' })
			continue
		}
		try {
			if (isSettled) {
				const event = settledEvent.decodeEventLog('NodeRewardSettled',log.data,log.topics)
				const valid = event.guardianId === row.guardianId && event.amount === row.amount && BigInt(event.beneficiary) !== 0n &&
					String(event.beneficiary).toLowerCase() === row.beneficiary.toLowerCase()
				bucket.push(valid ? { valid:true } : { valid:false,reason:'field_mismatch' })
			} else {
				const event = skippedEvent.decodeEventLog('NodeRewardBeneficiaryMismatch',log.data,log.topics)
				const valid = event.guardianId === row.guardianId && String(event.expectedBeneficiary).toLowerCase() === row.beneficiary.toLowerCase() &&
					String(event.actualBeneficiary).toLowerCase() !== row.beneficiary.toLowerCase()
				bucket.push(valid ? { valid:true } : { valid:false,reason:'field_mismatch' })
			}
		} catch { bucket.push({ valid:false,reason:'decode_failure' }) }
	}
	return expected.map(({ eventKey }): ClRowClassification => {
		const key = eventKey.toLowerCase(), evidence = candidates.get(key)
		if (suspicious.has(key)) return { eventKey,result:'UNPROVEN',source:'unproven',reason:'suspicious_attribution' }
		if (!evidence) return unattributedSuspicion
			? {eventKey,result:'UNPROVEN',source:'unproven',reason:'suspicious_attribution'}
			: { eventKey,result:'PAID',source:'no_event' }
		if (evidence.settled.length && evidence.skipped.length) return { eventKey,result:'UNPROVEN',source:'unproven',reason:'conflict' }
		const bucket = evidence.settled.length ? evidence.settled : evidence.skipped
		if (bucket.length > 1) return { eventKey,result:'UNPROVEN',source:'unproven',reason:'duplicate' }
		if (!bucket[0]!.valid) return { eventKey,result:'UNPROVEN',source:'unproven',reason:bucket[0]!.reason ?? 'field_mismatch' }
		return evidence.settled.length
			? { eventKey,result:'PAID',source:'settled' }
			: { eventKey,result:'SKIPPED',source:'beneficiary_mismatch' }
	})
}

export function clReceiptMatches(to: string, data: string, logs: readonly { address: string; topics: readonly string[]; data: string }[]): boolean {
	const proven = clReceiptPaymentKeys(to,data,logs)
	return proven !== undefined && proven.length === decodePayment(data)[2].length
}

/**
 * dbDir is the directory of cl-admission.sqlite. loadConfig sets it to storeDir, so the production path never
 * opens the store from dataDir. It is not part of the configured identity and is never persisted.
 */
export type ClAdmissionConfig = { ledgerId: string; ledgerInstanceId?: string; firstSourceBlock?: number; checkpointSha256?: string; dbDir?: string }
export type ClAdmissionInitConfig = { ledgerId: string }
type ClAdmissionOpenMode = 'runtime' | 'import'
type ClAdmissionInitMode = 'new' | 'import-pending'
type ImportedClRow = Row & { client: string; paymentKey: string; fingerprint: string; status: 'paid' | 'held'; txHash?: string }
type SourceRow = { blockNumber: number; withdrawalIndex: number }
type JobSourceRow = SourceRow & { beneficiary: string }
type Row = { blockNumber: number; eventKey: string; amount: bigint }
type Prior = { fingerprint: string; state: 'queued' | 'signing' | 'signed' | 'paid'; wallet: string | null; nonce: number | null; hash: string | null }
export type ClReservation = { client: string; paymentKey: string; fingerprint: string; childId?: string; legacyRetryOf?: string }

/** A refusal the admission database has definitely rolled back: nothing was committed, so no scope intent may remain for it. */
export class ClAdmissionNoCommit extends SignerError {
	constructor(message: string) { super(ErrorCode.UPSTREAM, message) }
}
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
const CREATE_CL_REQUEST_ROWS = `CREATE TABLE cl_request_rows (
	client TEXT NOT NULL, payment_key TEXT NOT NULL, event_key TEXT NOT NULL, block_number INTEGER NOT NULL, amount TEXT NOT NULL,
	result TEXT CHECK(result IN ('PAID','SKIPPED','UNPROVEN')), source TEXT, tx_hash TEXT, reason TEXT,
	PRIMARY KEY(client,payment_key,event_key), FOREIGN KEY(client,payment_key) REFERENCES requests(client,payment_key))`
const CREATE_CL_REQUEST_ROWS_MARKER = `CREATE TABLE cl_request_rows_migration (
	marker INTEGER NOT NULL PRIMARY KEY CHECK(marker=1))`
const CREATE_CL_REQUEST_ROW_CONFLICTS = `CREATE TABLE cl_request_row_conflicts (
	candidate_client TEXT NOT NULL, candidate_payment_key TEXT NOT NULL, candidate_fingerprint TEXT NOT NULL, candidate_child_id TEXT NOT NULL,
	event_key TEXT NOT NULL, candidate_hash TEXT NOT NULL, candidate_transaction TEXT NOT NULL,
	prior_client TEXT NOT NULL, prior_payment_key TEXT NOT NULL, prior_fingerprint TEXT NOT NULL, prior_child_id TEXT NOT NULL,
	prior_hash TEXT NOT NULL, prior_transaction TEXT NOT NULL,
	PRIMARY KEY(candidate_client,candidate_payment_key,candidate_child_id,event_key,prior_client,prior_payment_key,prior_child_id,prior_hash,candidate_hash))`
const CREATE_CL_REQUEST_ROW_CONFLICTS_SEAL = `CREATE TABLE cl_request_row_conflicts_seal (
	marker INTEGER NOT NULL PRIMARY KEY CHECK(marker=1), row_count INTEGER NOT NULL CHECK(row_count>0), content_hash TEXT NOT NULL)`
const CONFLICT_COLUMNS = ['candidate_client','candidate_payment_key','candidate_fingerprint','candidate_child_id','event_key','candidate_hash','candidate_transaction',
	'prior_client','prior_payment_key','prior_fingerprint','prior_child_id','prior_hash','prior_transaction'] as const
const CONFLICT_PRIMARY_KEY = ['candidate_client','candidate_payment_key','candidate_child_id','event_key','prior_client','prior_payment_key','prior_child_id','prior_hash','candidate_hash'] as const
const CONFLICT_ORDER = CONFLICT_PRIMARY_KEY.join(',')
type ConflictRecord = Record<(typeof CONFLICT_COLUMNS)[number],string>
type ConflictStore = {state:'pristine'|'ready'|'untrusted';rows:ConflictRecord[]}
function conflictDigest(rows: readonly ConflictRecord[]): string {
	return createHash('sha256').update(JSON.stringify(rows.map((row) => CONFLICT_COLUMNS.map((column) => row[column])))).digest('hex')
}
// S1-R (CL 总PM-02, isolated signer only). The seal transaction never scans cl_request_rows in full. The cross-key check runs outside
// any transaction in rowid segments, one scan at a time; the seal re-checks only the rows added after the scan's high-water mark.
// No index is added, no table changes, and no check is relaxed. Precondition: cl_request_rows never loses a row and event_key never changes
// (a static test locks both), and the process never runs VACUUM.
export const S1R_LIMITS = { maxClients: 16, segmentRows: 2000, tailMaxRows: 5000, ttlMs: 60_000 } as const
type CrossKeyScan = {
	binding: string
	generation: string
	keys: ReadonlySet<string>
	/** KB-121: set only for a settled-key check. Rows of this exact client and key are then not a hit. Null keeps every row a hit. */
	own: { client: string; paymentKey: string } | null
	high: number
	cursor: number
	status: 'running' | 'clean' | 'hit' | 'error'
	completedAt: number
}
function crossKeyBinding(instanceId: string, generation: string, paymentKey: string, fingerprint: string, keys: readonly string[]): string {
	return createHash('sha256').update(JSON.stringify([instanceId, generation, paymentKey, fingerprint, [...keys].sort()])).digest('hex')
}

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
			CREATE INDEX requests_state ON requests(state);
			CREATE TABLE paid_events (event_key TEXT PRIMARY KEY, tx_hash TEXT NOT NULL,
				FOREIGN KEY(event_key) REFERENCES events(event_key));
			CREATE TABLE migration_checkpoint (digest TEXT PRIMARY KEY);
			CREATE TABLE blocked_sources (block_number INTEGER PRIMARY KEY);
			CREATE TABLE migrated_holds (event_key TEXT PRIMARY KEY, tx_hash TEXT, FOREIGN KEY(event_key) REFERENCES events(event_key));
			CREATE TABLE request_nonces (nonce TEXT PRIMARY KEY, signed_at INTEGER NOT NULL);
			CREATE TABLE skipped_events (event_key TEXT PRIMARY KEY, tx_hash TEXT NOT NULL, FOREIGN KEY(event_key) REFERENCES events(event_key));
			${CREATE_CL_REQUEST_ROWS};
			${CREATE_CL_REQUEST_ROWS_MARKER};
			INSERT INTO cl_request_rows_migration (marker) VALUES (1);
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

/** Index for the state-filtered admission scans (nextLegacyParentJobs, unresolvedSigningClaims). Additive: no table, row or pragma change. */
const REQUEST_STATE_INDEX = 'requests_state'
const CREATE_REQUEST_STATE_INDEX = `CREATE INDEX ${REQUEST_STATE_INDEX} ON requests(state)`
function ensureRequestStateIndex(db: DatabaseSync): void {
	const present = (): boolean => {
		const rows = db.prepare("SELECT tbl_name FROM sqlite_master WHERE type='index' AND name=?").all(REQUEST_STATE_INDEX) as { tbl_name: string }[]
		if (rows.length === 0) return false
		const columns = (db.prepare(`PRAGMA index_info(${REQUEST_STATE_INDEX})`).all() as { name: string }[]).map((row) => row.name)
		const entry = (db.prepare('PRAGMA index_list(requests)').all() as { name: string; unique: number; partial: number }[])
			.find((row) => row.name === REQUEST_STATE_INDEX)
		if (rows[0]!.tbl_name !== 'requests' || columns.join(',') !== 'state' || !entry || entry.unique !== 0 || entry.partial !== 0) {
			throw new Error('CL admission requests_state index does not match the supported definition')
		}
		return true
	}
	if (present()) return
	db.exec('BEGIN IMMEDIATE')
	try {
		if (!present()) db.exec(CREATE_REQUEST_STATE_INDEX)
		db.exec('COMMIT')
	} catch (error) { try { db.exec('ROLLBACK') } catch { /* The transaction may already be closed. */ } throw error }
}

function ensureClRequestRows(db: DatabaseSync, importMode: boolean): void {
	const validate = (): { rows: boolean; marker: boolean } => {
		const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((row) => row.name))
		const required = ['identity','requests','preflights','events','jobs','children','paid_events',
			...(importMode ? [] : ['migration_checkpoint','blocked_sources','migrated_holds','request_nonces','skipped_events'])]
		if (!required.every((name) => tables.has(name))) throw new Error('CL admission accounting schema is incomplete')
		const requestColumns = db.prepare('PRAGMA table_info(requests)').all() as { name: string; pk: number }[]
		const requestNames = new Set(requestColumns.map((column) => column.name))
		if (!['client','payment_key','fingerprint','state','wallet','nonce','hash'].every((name) => requestNames.has(name)) ||
			requestColumns.find((column) => column.name === 'client')?.pk !== 1 || requestColumns.find((column) => column.name === 'payment_key')?.pk !== 2) {
			throw new Error('CL legacy requests schema does not preserve the composite client/payment key')
		}
		const oldColumns: Record<string,string[]> = {
			events:['event_key','block_number','amount','client','payment_key'], paid_events:['event_key','tx_hash'],
			jobs:['client','payment_key','payload'], children:['client','payment_key','child_id','indexes','state','wallet','nonce','hash'],
		}
		for (const [table,names] of Object.entries(oldColumns)) {
			const actual = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((column) => column.name))
			if (!names.every((name) => actual.has(name))) throw new Error(`CL legacy ${table} schema is incomplete`)
		}
		const fkGroups = (table: string) => {
			const rows = db.prepare(`PRAGMA foreign_key_list(${table})`).all() as {id:number;seq:number;table:string;from:string;to:string}[]
			return new Map([...new Set(rows.map((row) => row.id))].map((id) => [id,rows.filter((row) => row.id === id).sort((a,b) => a.seq-b.seq)]))
		}
		const compositeFk = (table:string,target:string):boolean => {
			const groups = [...fkGroups(table).values()]
			return groups.length === 1 && groups[0]!.length === 2 && groups[0]![0]!.table === target && groups[0]![1]!.table === target &&
				groups[0]![0]!.seq === 0 && groups[0]![1]!.seq === 1 && groups[0]![0]!.from === 'client' && groups[0]![0]!.to === 'client' &&
				groups[0]![1]!.from === 'payment_key' && groups[0]![1]!.to === 'payment_key'
		}
		if (!compositeFk('events','requests') || !compositeFk('jobs','requests') || !compositeFk('children','jobs')) {
			throw new Error('CL legacy accounting composite foreign keys are invalid')
		}
		const markerExists = tables.has('cl_request_rows_migration')
		if (markerExists) {
			const markerColumns = db.prepare('PRAGMA table_info(cl_request_rows_migration)').all() as { name: string; type: string; notnull: number; pk: number }[]
			const markerDefinition = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='cl_request_rows_migration'").get() as { sql?: string } | undefined)?.sql ?? ''
			if (markerColumns.length !== 1 || markerColumns[0]?.name !== 'marker' || markerColumns[0]?.type !== 'INTEGER' ||
				markerColumns[0]?.notnull !== 1 || markerColumns[0]?.pk !== 1 || !markerDefinition.includes('CHECK(marker=1)') ||
				db.prepare('PRAGMA foreign_key_list(cl_request_rows_migration)').all().length !== 0) {
				throw new Error('CL request row migration marker schema is invalid')
			}
			const markerRows = db.prepare('SELECT marker FROM cl_request_rows_migration').all() as { marker: number }[]
			if (markerRows.length !== 1 || markerRows[0]?.marker !== 1) throw new Error('CL request row migration marker schema is invalid')
		}
		if (!tables.has('cl_request_rows')) {
			if (markerExists) throw new Error('CL S4 ledger has writes but its row evidence table is missing')
			return { rows: false, marker: false }
		}
		const columns = db.prepare('PRAGMA table_info(cl_request_rows)').all() as { name: string; type: string; notnull: number; pk: number }[]
		const expected = [
			['client','TEXT',1,1],['payment_key','TEXT',1,2],['event_key','TEXT',1,3],['block_number','INTEGER',1,0],['amount','TEXT',1,0],
			['result','TEXT',0,0],['source','TEXT',0,0],['tx_hash','TEXT',0,0],['reason','TEXT',0,0],
		]
		if (columns.length !== expected.length || expected.some(([name,type,notnull,pk],i) => {
			const actual = columns[i]
			return !actual || actual.name !== name || actual.type !== type || actual.notnull !== notnull || actual.pk !== pk
		})) throw new Error('CL request row schema does not match the supported layout')
		const foreignKeys = db.prepare('PRAGMA foreign_key_list(cl_request_rows)').all() as { id: number; seq: number; table: string; from: string; to: string }[]
		const owner = foreignKeys.filter((row) => row.table === 'requests').sort((a,b) => a.seq - b.seq)
		if (foreignKeys.length !== 2 || owner.length !== 2 || owner[0]?.id !== owner[1]?.id || owner[0]?.seq !== 0 || owner[1]?.seq !== 1 ||
			owner[0]?.from !== 'client' || owner[0]?.to !== 'client' || owner[1]?.from !== 'payment_key' || owner[1]?.to !== 'payment_key') {
			throw new Error('CL request row composite ownership foreign key is invalid')
		}
		const definition = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='cl_request_rows'").get() as { sql?: string } | undefined)?.sql ?? ''
		if (!definition.includes("CHECK(result IN ('PAID','SKIPPED','UNPROVEN'))")) throw new Error('CL request row result constraint is invalid')
		const uniqueIndexes = db.prepare('PRAGMA index_list(cl_request_rows)').all() as { name:string; unique:number; origin:string }[]
		const primaryIndexes = uniqueIndexes.filter((index) => index.unique === 1 && index.origin === 'pk')
		if (primaryIndexes.length !== 1) throw new Error('CL request row primary key index is invalid')
		const primaryColumns = (db.prepare(`PRAGMA index_info("${primaryIndexes[0]!.name.replaceAll('"','""')}")`).all() as {seqno:number;name:string}[])
			.sort((left,right) => left.seqno - right.seqno).map((column) => column.name)
		if (primaryColumns.join(',') !== 'client,payment_key,event_key' || uniqueIndexes.some((index) => index.unique === 1 && index.origin !== 'pk')) {
			throw new Error('CL request row has an unsupported extra unique index')
		}
		return { rows: true, marker: markerExists }
	}
	const initial = validate()
	if (initial.rows !== initial.marker) throw new Error('CL S4 row schema is partial: row evidence and migration marker must exist together')
	if (initial.rows && initial.marker) return
	if (importMode) return
	db.exec('BEGIN IMMEDIATE')
	try {
		const current = validate()
		if (current.rows !== current.marker) throw new Error('CL S4 row schema is partial inside migration lock')
		if (!current.rows && !current.marker) {
			db.exec(CREATE_CL_REQUEST_ROWS)
			db.exec(CREATE_CL_REQUEST_ROWS_MARKER)
			db.exec('INSERT INTO cl_request_rows_migration (marker) VALUES (1)')
		}
		db.exec('COMMIT')
	} catch (error) { try { db.exec('ROLLBACK') } catch { /* The transaction may already have committed. */ } throw error }
	const complete = validate()
	if (!complete.rows || !complete.marker) throw new Error('CL request row table was not created')
}

export class ClAdmission {
	private readonly db: DatabaseSync
	/** Failure record per parent, keyed by client and payment key. Memory only: a restart forgets it. */
	private readonly failures = new Map<string, { hashes: string[]; cancelledHashes: string[]; lastFailure?: ClFailureNote }>()
	/** Memory only: results of pure functions of raw text, used by gasLimitRefusalJobs and pruned to each round's rows. */
	private readonly gasLimitMemo = new Map<string, unknown>()
	private readonly unpersistedConflictLocks = new Set<string>()
	private readonly pendingConflictPairs = new Map<string,string[]>()
	private readonly conflictPairsAfterCommit = new Map<string,string[]>()
	private conflictStoreEverCommitted = false
	private writeDepth = 0
	/** S1-R: finished cross-key results by binding, at most maxClients. Memory only. A fresh unexpired result is never displaced by another key;
	 *  a successful seal releases its own result; a generation change voids every result of the old generation. */
	private readonly crossKeys = new Map<string, CrossKeyScan>()
	/** The one scan running now. Another binding asking meanwhile answers unknown and registers nothing. */
	private crossKeyRunning: CrossKeyScan | null = null
	private scanTimer: ReturnType<typeof setImmediate> | null = null
	private closed = false
	private migrationWrite = false
	private readonly importMode: boolean
	constructor(dataDir: string, private readonly config: ClAdmissionConfig, mode: ClAdmissionOpenMode = 'runtime') {
		this.importMode = mode === 'import'
		const file = location(config.dbDir ?? dataDir)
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
			ensureClRequestRows(this.db,this.importMode)
			if (!this.importMode) {
				const integrity = this.db.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined
				if (integrity?.integrity_check !== 'ok') throw new Error('CL admission ledger integrity check failed')
				ensureRequestStateIndex(this.db)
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

	close(): void {
		this.closed = true
		this.crossKeys.clear()
		this.crossKeyRunning = null
		if (this.scanTimer !== null) clearImmediate(this.scanTimer)
		this.scanTimer = null
		this.db.close()
	}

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
			this.writeDepth++
			try {
				const result = action()
				this.db.exec('COMMIT')
				this.writeDepth--
				this.releaseCommittedConflictPairs()
												return result
			} catch (error) {
				try { this.db.exec('ROLLBACK') } finally { this.writeDepth--; this.conflictPairsAfterCommit.clear() }
				throw error
			}
		} catch (error) {
			if (error instanceof SignerError) throw error
			throw new SignerError(ErrorCode.UPSTREAM, 'CL admission ledger unavailable; retry status is unknown')
		}
	}

	/** Called only after COMMIT: pairs persisted by that transaction leave the pending set, and a key stays locked while another pending pair holds it. */
	private releaseCommittedConflictPairs(): void {
		const committed = [...this.conflictPairsAfterCommit.keys()]
		const keys = new Set([...this.conflictPairsAfterCommit.values()].flat())
		this.conflictPairsAfterCommit.clear()
		if (committed.length) this.conflictStoreEverCommitted = true
		for (const pairId of committed) this.pendingConflictPairs.delete(pairId)
		const stillHeld = new Set([...this.pendingConflictPairs.values()].flat())
		for (const key of keys) if (!stillHeld.has(key)) this.unpersistedConflictLocks.delete(key)
	}

	private readConflictStore(): ConflictStore {
		let ownsSnapshot = false
		try {
			if (!this.writeDepth) { this.db.exec('BEGIN'); ownsSnapshot = true }
			const objects = this.db.prepare("SELECT name,type FROM sqlite_master WHERE name IN ('cl_request_row_conflicts','cl_request_row_conflicts_seal')").all() as {name:string;type:string}[]
			const names = new Set(objects.map((object) => object.name))
			if (!names.size) {
				if (ownsSnapshot) this.db.exec('COMMIT')
				return this.conflictStoreEverCommitted ? {state:'untrusted',rows:[]} : {state:'pristine',rows:[]}
			}
			if (objects.length !== 2 || objects.some((object) => object.type !== 'table') || !names.has('cl_request_row_conflicts') || !names.has('cl_request_row_conflicts_seal')) {
				if (ownsSnapshot) this.db.exec('COMMIT')
				return {state:'untrusted',rows:[]}
			}
			const columns = this.db.prepare('PRAGMA table_info(cl_request_row_conflicts)').all() as {name:string;type:string;notnull:number;pk:number}[]
			const primary = columns.filter((column) => column.pk > 0).sort((a,b) => a.pk-b.pk).map((column) => column.name)
			const sealColumns = this.db.prepare('PRAGMA table_info(cl_request_row_conflicts_seal)').all() as {name:string;type:string;notnull:number;pk:number}[]
			if (columns.map((column) => column.name).join(',') !== CONFLICT_COLUMNS.join(',') || primary.join(',') !== CONFLICT_PRIMARY_KEY.join(',') ||
				columns.some((column) => column.type.toUpperCase() !== 'TEXT' || column.notnull !== 1) ||
				sealColumns.map((column) => column.name).join(',') !== 'marker,row_count,content_hash' ||
				sealColumns.map((column) => column.type.toUpperCase()).join(',') !== 'INTEGER,INTEGER,TEXT' || sealColumns.some((column) => column.notnull !== 1) ||
				sealColumns.filter((column) => column.pk > 0).map((column) => column.name).join(',') !== 'marker') {
				if (ownsSnapshot) this.db.exec('COMMIT')
				return {state:'untrusted',rows:[]}
			}
			const rows = this.db.prepare(`SELECT ${CONFLICT_COLUMNS.join(',')} FROM cl_request_row_conflicts ORDER BY ${CONFLICT_ORDER}`).all() as ConflictRecord[]
			const seals = this.db.prepare('SELECT marker,row_count,content_hash FROM cl_request_row_conflicts_seal').all() as {marker:number;row_count:number;content_hash:string}[]
			const validRows = rows.length > 0 && rows.every((row) => CONFLICT_COLUMNS.every((column) => typeof row[column] === 'string' && row[column].length > 0) && (() => {
				try {
					const candidate = JSON.parse(row.candidate_transaction) as ClObservedTransactionIdentity
					const prior = JSON.parse(row.prior_transaction) as ClObservedTransactionIdentity
					return /^0x[0-9a-f]{64}$/i.test(row.candidate_hash) && /^0x[0-9a-f]{64}$/i.test(row.prior_hash) &&
						candidate.hash.toLowerCase() === row.candidate_hash.toLowerCase() && prior.hash.toLowerCase() === row.prior_hash.toLowerCase()
				} catch { return false }
			})())
			if (!validRows || seals.length !== 1 || seals[0]!.marker !== 1 || seals[0]!.row_count !== rows.length ||
				!/^([0-9a-f]{64})$/.test(seals[0]!.content_hash) || seals[0]!.content_hash !== conflictDigest(rows)) {
				if (ownsSnapshot) this.db.exec('COMMIT')
				return {state:'untrusted',rows:[]}
			}
			this.conflictStoreEverCommitted = true
			if (ownsSnapshot) this.db.exec('COMMIT')
			return {state:'ready',rows}
		} catch {
			if (ownsSnapshot) { try { this.db.exec('ROLLBACK') } catch { /* Snapshot was already aborted. */ } }
			return {state:'untrusted',rows:[]}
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
			const add = this.db.prepare('INSERT INTO cl_request_rows (client,payment_key,event_key,block_number,amount) VALUES (?,?,?,?,?)')
			for (const row of rows) add.run(reservation.client,reservation.paymentKey,row.eventKey,row.blockNumber,row.amount.toString())
			this.clearPreflight(reservation)
			return 'queued'
		})
	}

	jobOwned(client: string, paymentKey: string): boolean {
		return this.db.prepare('SELECT 1 FROM jobs WHERE client=? AND payment_key=?').get(client, paymentKey) !== undefined
	}

	acceptJob(reservation: ClReservation, call: ClJobCall, rows: readonly Row[], takeRate?: () => void, authentication?: VerifiedClRequest,
		isCurrentTerminal: (childId: string, hash: string) => boolean = () => false,
		isLegacyParentRetryable: (prior: Prior) => boolean = () => false,
		hasSignerHistory: () => boolean = () => false): void {
		this.write(() => {
			if (authentication) {
				const added = this.db.prepare('INSERT OR IGNORE INTO request_nonces VALUES (?,?)').run(authentication.nonce, authentication.signedAt)
				if (added.changes !== 1) throw refusal('policy', 'CL payment request nonce was already used')
			}
			const prior = this.prior(reservation)
			if (prior) {
				if (this.allGasLimitRefused(reservation)) throw clGasLimitRefusal(reservation)
				const owned = this.jobOwned(reservation.client, reservation.paymentKey)
				const hasChild = this.db.prepare('SELECT 1 FROM children WHERE client=? AND payment_key=?')
					.get(reservation.client, reservation.paymentKey) !== undefined
				if (!owned || !hasChild) {
					if (prior.fingerprint !== reservation.fingerprint) throw refusal('key_conflict', 'legacy CL parent binds different request content')
					if (owned && !hasChild && prior.state !== 'queued') return
					if (prior.state !== 'queued' || typeof prior.wallet !== 'string' || !Number.isSafeInteger(prior.nonce) ||
						typeof prior.hash !== 'string' || !isLegacyParentRetryable(prior)) {
						throw new ClAdmissionNoCommit('legacy CL parent continuation lacks an exact persisted terminal attempt')
					}
					const ownedRows = this.db.prepare('SELECT event_key,block_number,amount FROM events WHERE client=? AND payment_key=? ORDER BY block_number,event_key')
						.all(reservation.client,reservation.paymentKey) as { event_key: string; block_number: number; amount: string }[]
					const requestedRows = [...rows].sort((a,b) => a.blockNumber - b.blockNumber || a.eventKey.localeCompare(b.eventKey))
					if (ownedRows.length !== requestedRows.length || ownedRows.some((row,index) =>
						row.event_key !== requestedRows[index]!.eventKey || row.block_number !== requestedRows[index]!.blockNumber ||
						row.amount !== requestedRows[index]!.amount.toString())) {
						throw new ClAdmissionNoCommit('legacy CL parent source rows cannot be matched to the authenticated retry')
					}
					if (owned && this.hasLegacyParentRetry(reservation, prior.hash)) return
					takeRate?.()
					// Keep this as the old parent-key attempt: do not invent a child id or child row. The payload binds the one authorized terminal.
					this.db.prepare(`INSERT INTO jobs VALUES (?,?,?)
						ON CONFLICT(client,payment_key) DO UPDATE SET payload=excluded.payload`)
						.run(reservation.client,reservation.paymentKey,JSON.stringify({ ...call, legacyRetryOf: prior.hash }))
					return
				}
				this.requeueTerminalChildren(reservation, isCurrentTerminal)
				return
			}
			if (hasSignerHistory()) throw new ClAdmissionNoCommit('legacy CL signer history has no matching admission owner')
			if (this.preflightState(reservation)) throw refusal('key_conflict', 'CL key has a legacy preflight requiring review')
			this.checkRows(rows)
			takeRate?.()
			const { client, paymentKey, fingerprint } = reservation
			this.db.prepare("INSERT INTO requests (client,payment_key,fingerprint,state) VALUES (?,?,?,'queued')").run(client,paymentKey,fingerprint)
			this.db.prepare('INSERT INTO jobs VALUES (?,?,?)').run(client,paymentKey,JSON.stringify(call))
			const add = this.db.prepare('INSERT INTO cl_request_rows (client,payment_key,event_key,block_number,amount) VALUES (?,?,?,?,?)')
			for (const row of rows) add.run(client,paymentKey,row.eventKey,row.blockNumber,row.amount.toString())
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

	/**
	 * One authorization for one terminal: the re-admission binds the exact terminal hash it continues (payload.legacyRetryOf), and only the
	 * queued parent whose handoff hash is that same hash may sign. Signing clears the hash, so a later terminal needs a new submission.
	 */
	hasLegacyParentRetry(reservation: ClReservation, hash: string): boolean {
		if (reservation.childId) return false
		return this.db.prepare(`SELECT 1 FROM requests r JOIN jobs j USING(client,payment_key)
			WHERE r.client=? AND r.payment_key=? AND r.fingerprint=? AND r.state='queued' AND r.hash=?
			AND json_extract(j.payload,'$.legacyRetryOf')=r.hash AND NOT EXISTS (
				SELECT 1 FROM children c WHERE c.client=r.client AND c.payment_key=r.payment_key)`)
			.get(reservation.client,reservation.paymentKey,reservation.fingerprint,hash) !== undefined
	}

	/** Durable continuation queue for a pre-child parent whose exact terminal attempt was authenticated at re-admission. */
	nextLegacyParentJobs(limit: number, after = 0): { sequence: number; reservation: ClReservation; call: ClJobCall }[] {
		const rows = this.db.prepare(`SELECT r.rowid AS sequence,r.client,r.payment_key,r.fingerprint,j.payload
			FROM requests r JOIN jobs j USING(client,payment_key)
			WHERE r.state='queued' AND r.rowid>? AND json_extract(j.payload,'$.legacyRetryOf')=r.hash AND NOT EXISTS (
				SELECT 1 FROM children c WHERE c.client=r.client AND c.payment_key=r.payment_key)
			ORDER BY r.rowid LIMIT ?`).all(after,limit)
		return rows.map((row) => ({ sequence: Number(row.sequence),
			reservation: { client: String(row.client), paymentKey: String(row.payment_key), fingerprint: String(row.fingerprint) },
			call: JSON.parse(String(row.payload)) as ClJobCall,
		}))
	}

	private child(reservation: ClReservation): ClChildRow | undefined {
		if (!this.prior(reservation)) return undefined
		return this.db.prepare('SELECT child_id,indexes,state,wallet,nonce,hash FROM children WHERE client=? AND payment_key=? AND child_id=?')
			.get(reservation.client,reservation.paymentKey,reservation.childId!) as ClChildRow | undefined
	}

	private requeueTerminalChildren(reservation: ClReservation, isCurrentTerminal: (childId: string, hash: string) => boolean): void {
		const parent = this.db.prepare('SELECT payload FROM jobs WHERE client=? AND payment_key=?').get(reservation.client,reservation.paymentKey)
		if (!parent) return
		const call = JSON.parse(String(parent.payload)) as ClJobCall
		const [, , eventKeys] = decodePayment(call.data)
		const children = this.db.prepare("SELECT child_id,indexes,hash FROM children WHERE client=? AND payment_key=? AND state='held'")
			.all(reservation.client,reservation.paymentKey) as { child_id: string; indexes: string; hash: string | null }[]
		for (const child of children) {
			if (typeof child.hash !== 'string' || !isCurrentTerminal(child.child_id, child.hash)) continue
			const keys = (JSON.parse(child.indexes) as number[]).map((index) => String(eventKeys[index]).toLowerCase())
			const resolved = keys.some((eventKey) => {
				const rowEvidence = this.db.prepare("SELECT 1 FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=? AND result IS NOT NULL LIMIT 1")
					.get(reservation.client,reservation.paymentKey,eventKey)
				const oldOwnerEvidence = this.db.prepare(`SELECT 1 FROM events e LEFT JOIN paid_events p USING(event_key) LEFT JOIN skipped_events s USING(event_key)
					WHERE e.client=? AND e.payment_key=? AND e.event_key=? AND (p.event_key IS NOT NULL OR s.event_key IS NOT NULL) LIMIT 1`)
					.get(reservation.client,reservation.paymentKey,eventKey)
				return rowEvidence !== undefined || oldOwnerEvidence !== undefined
			})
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
		// Reads both stores: new admissions are written to cl_request_rows; `events` holds legacy rows.
		const events = this.db.prepare('SELECT event_key FROM cl_request_rows WHERE client=? AND payment_key=? UNION SELECT event_key FROM events WHERE client=? AND payment_key=?')
			.all(reservation.client,reservation.paymentKey,reservation.client,reservation.paymentKey) as { event_key: string }[]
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
		// Pure functions of raw text (payload JSON, indexes JSON, payment key) are memoized by that text and survive
		// rounds only while the round still uses them. Every mutable fact (markers, parent, child state and hash,
		// paid/skipped rows, duplicate keys) is read again each round; each parent is evaluated once per round.
		const memo = this.gasLimitMemo
		const used = new Set<string>()
		const memoized = <T>(key: string, compute: () => T): T => {
			used.add(key)
			if (memo.has(key)) return memo.get(key) as T
			const value = compute()
			memo.set(key, value)
			return value
		}
		// A throw is never memoized, so a malformed row fails in the same place and with the same error as before.
		const parsedCall = (payload: string): ClJobCall => memoized(`C\u0000${payload}`, () => JSON.parse(payload) as ClJobCall)
		const fingerprintOf = (payload: string, call: ClJobCall): string => memoized(`F\u0000${payload}`, () => clJobFingerprint(call))
		const decodedKeys = (payload: string, call: ClJobCall): { keys: readonly unknown[]; lower: string[] } => memoized(`D\u0000${payload}`, () => {
			const [, , keys] = decodePayment(call.data) as unknown as [unknown, unknown, readonly unknown[]]
			return { keys, lower: keys.map((key) => String(key).toLowerCase()) }
		})
		const childKeyOf = (paymentKey: string, indexesText: string, indexes: number[]): string =>
			memoized(`K\u0000${paymentKey}\u0000${indexesText}`, () => childKey(paymentKey, indexes))
		// The event keys childPayees would report for this child. It also reads each source beneficiary, as childPayees does.
		// Stored as the JSON text that the comparison below uses, so each row is compared in constant time.
		const payeeKeys = (payload: string, call: ClJobCall, indexesText: string, indexes: number[]): string =>
			memoized(`E\u0000${payload}\u0000${indexesText}`, () => {
				const { keys } = decodedKeys(payload, call)
				return JSON.stringify(indexes.map((index) => {
					void call.sources[index]!.beneficiary
					return String(keys[index]).toLowerCase()
				}))
			})
		const statements = {
			markers: this.db.prepare("SELECT child_id,event_keys,request_fingerprint FROM cl_gas_limit_refusals WHERE client=? AND payment_key=? AND child_id<>'' ORDER BY rowid"),
			parent: this.db.prepare('SELECT r.fingerprint,j.payload FROM requests r JOIN jobs j USING(client,payment_key) WHERE r.client=? AND r.payment_key=?'),
			child: this.db.prepare('SELECT indexes,state,hash FROM children WHERE client=? AND payment_key=? AND child_id=?'),
			settled: this.db.prepare('SELECT 1 FROM paid_events WHERE event_key=? UNION ALL SELECT 1 FROM skipped_events WHERE event_key=? LIMIT 1'),
		}
		// Same result, order and throws as gasLimitRefusals(client, paymentKey, fingerprint), with the pure parts memoized.
		const evaluateParent = (client: string, paymentKey: string, fingerprint: string): { code: number; reason: 'gas_limit_exceeded'; eventKeys: string[] }[] => {
			const markers = statements.markers.all(client,paymentKey) as { child_id: string; event_keys: string; request_fingerprint: string }[]
			if (!markers.length) return []
			const parent = statements.parent.get(client,paymentKey) as { fingerprint: string; payload: string } | undefined
			if (!parent || parent.fingerprint !== fingerprint) throw new SignerError(ErrorCode.UPSTREAM, 'CL gas-limit proof has no matching durable parent')
			const call = parsedCall(parent.payload)
			if (fingerprintOf(parent.payload,call) !== fingerprint) throw new SignerError(ErrorCode.UPSTREAM, 'CL gas-limit proof parent fingerprint is inconsistent')
			const expectedKeys = decodedKeys(parent.payload,call).lower
			const seen = new Set<string>()
			return markers.map((marker) => {
				let eventKeys: string[]
				try {
					if (marker.request_fingerprint !== fingerprint) throw new Error('gas-limit refusal fingerprint does not match')
					eventKeys = JSON.parse(marker.event_keys) as string[]
					const child = statements.child.get(client,paymentKey,marker.child_id) as { indexes: string; state: string; hash: string | null } | undefined
					if (!child || child.state !== 'held' || child.hash !== null) throw new Error('closed child no longer matches refusal')
					const indexes = JSON.parse(child.indexes) as number[]
					if (indexes.length < 2 || childKeyOf(paymentKey,child.indexes,indexes) !== marker.child_id ||
						JSON.stringify(indexes.map((index) => expectedKeys[index])) !== JSON.stringify(eventKeys) ||
						eventKeys.some((key: unknown) => typeof key !== 'string' || seen.has(key) ||
							statements.settled.get(key,key) !== undefined)) {
						throw new Error('refusal rows do not match the current held child')
					}
				} catch {
					throw new SignerError(ErrorCode.UPSTREAM, 'CL gas-limit proof does not match durable uncompleted child evidence')
				}
				for (const key of eventKeys) seen.add(key)
				return { code: ErrorCode.POLICY_DENIED, reason: 'gas_limit_exceeded', eventKeys }
			})
		}
		const parentGroups = new Map<string, Set<string>>()
		try {
			return rows.map((row) => {
				// Same order as before: the child's indexes, then its parent payload, then the parent proof, then the child's payee keys.
				const indexes = JSON.parse(row.indexes) as number[]
				const call = parsedCall(row.payload)
				const parentKey = `${row.client}\u0000${row.payment_key}`
				let groupKeys = parentGroups.get(parentKey)
				if (!groupKeys) {
					groupKeys = new Set(evaluateParent(row.client,row.payment_key,row.fingerprint).map((group) => JSON.stringify(group.eventKeys)))
					parentGroups.set(parentKey,groupKeys)
				}
				const payees = payeeKeys(row.payload,call,row.indexes,indexes)
				if (!groupKeys.has(payees)) {
					throw new SignerError(ErrorCode.UPSTREAM,'CL gas-limit recovery intent lacks matching durable child evidence')
				}
				return {
					client: row.client, paymentKey: row.payment_key, fingerprint: row.fingerprint, childId: row.child_id, indexes, call,
				}
			})
		} finally {
			for (const key of memo.keys()) if (!used.has(key)) memo.delete(key)
		}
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

	currentChildForEvent(reservation: ClReservation, eventKey: string, hash: string): string | undefined {
		const prior = this.prior(reservation)
		if (!prior) return undefined
		const parent = this.db.prepare('SELECT payload FROM jobs WHERE client=? AND payment_key=?').get(reservation.client,reservation.paymentKey)
		if (!parent) return undefined
		const call = JSON.parse(String(parent.payload)) as ClJobCall
		const [, , eventKeys] = decodePayment(call.data)
		const index = eventKeys.findIndex((value: unknown) => String(value).toLowerCase() === eventKey.toLowerCase())
		if (index < 0) return undefined
		const matches = (this.db.prepare("SELECT child_id,indexes,hash FROM children WHERE client=? AND payment_key=? AND state<>'split'")
			.all(reservation.client,reservation.paymentKey) as { child_id: string; indexes: string; hash: string | null }[])
			.filter((child) => child.hash?.toLowerCase() === hash.toLowerCase() && (JSON.parse(child.indexes) as number[]).includes(index))
		return matches.length === 1 ? matches[0]!.child_id : undefined
	}

	childPayees(reservation: ClReservation): { index: number; guardianId: bigint; amount: bigint; beneficiary: string; eventKey: string }[] {
		const child = this.child(reservation)
		const parent = this.db.prepare('SELECT payload FROM jobs WHERE client=? AND payment_key=?').get(reservation.client,reservation.paymentKey)
		if (!child || !parent) throw new SignerError(ErrorCode.UPSTREAM,'CL child and parent binding unavailable')
		const call = JSON.parse(String(parent.payload)) as ClJobCall
		const [ids,amounts,keys] = decodePayment(call.data)
		return (JSON.parse(child.indexes) as number[]).map((index) => ({
			index, guardianId: ids[index], amount: amounts[index], beneficiary: call.sources[index]!.beneficiary, eventKey: String(keys[index]).toLowerCase(),
		}))
	}

	private updateChild(reservation: ClReservation, state: ClChildRow['state'], hash?: string): void {
		this.db.prepare('UPDATE children SET state=?,hash=COALESCE(?,hash) WHERE client=? AND payment_key=? AND child_id=?')
			.run(state,hash ?? null,reservation.client,reservation.paymentKey,reservation.childId!)
	}

	/** Legacy rows that pair a paid and a skipped row for one key, or a local UNPROVEN row, bypass the S3 parent answer and go to S4's classification. */
	private legacyRowsDiverge(reservation: ClReservation): boolean {
		const migrated = this.db.prepare(`SELECT p.tx_hash AS paid_hash,s.tx_hash AS skipped_hash
			FROM events e LEFT JOIN paid_events p USING(event_key) LEFT JOIN skipped_events s USING(event_key)
			WHERE e.client=? AND e.payment_key=?`).all(reservation.client,reservation.paymentKey) as { paid_hash: unknown; skipped_hash: unknown }[]
		if (migrated.some((row) => typeof row.paid_hash === 'string' && typeof row.skipped_hash === 'string')) return true
		const local = this.db.prepare('SELECT result FROM cl_request_rows WHERE client=? AND payment_key=?')
			.all(reservation.client,reservation.paymentKey) as { result: unknown }[]
		return local.some((row) => row.result === 'UNPROVEN')
	}

	jobStatus(reservation: ClReservation): { status: ClJobStatus; rows: { eventKey: string; status: ClJobRowStatus; txHash?: string }[] } {
		const empty = { status: 'UNKNOWN' as const, rows: [] }
		if (!this.prior(reservation)) return empty
		const job = this.db.prepare('SELECT payload FROM jobs WHERE client=? AND payment_key=?').get(reservation.client,reservation.paymentKey)
		if (!job) {
			const prior = this.prior(reservation)
			const parentEvents = this.db.prepare('SELECT event_key FROM events WHERE client=? AND payment_key=? ORDER BY block_number,event_key')
				.all(reservation.client,reservation.paymentKey) as { event_key: string }[]
			// A signed legacy parent is not answered as in flight here: its rows are classified below, so a row without proof stays UNKNOWN.
			if (prior && parentEvents.length && prior.hash && prior.state !== 'signed' && !this.legacyRowsDiverge(reservation)) {
				if (prior.state === 'queued') return { status: 'HELD', rows: parentEvents.map((row) => ({ eventKey: row.event_key, status: 'HELD' as const, txHash: prior.hash! })) }
				if (prior.state === 'paid') return { status: 'SETTLED', rows: parentEvents.map((row) => ({ eventKey: row.event_key, status: 'PAID' as const, txHash: prior.hash! })) }
			}
			const migrated = this.db.prepare(`SELECT e.event_key,p.tx_hash AS paid_hash,s.tx_hash AS skipped_hash,h.event_key AS hold_key,h.tx_hash AS held_hash
				FROM events e LEFT JOIN paid_events p USING(event_key) LEFT JOIN skipped_events s USING(event_key) LEFT JOIN migrated_holds h USING(event_key)
				WHERE e.client=? AND e.payment_key=? ORDER BY e.event_key`).all(reservation.client,reservation.paymentKey)
			const local = this.db.prepare('SELECT event_key,result,tx_hash FROM cl_request_rows WHERE client=? AND payment_key=? ORDER BY rowid')
				.all(reservation.client,reservation.paymentKey)
			const old = new Map(migrated.map((row) => [String(row.event_key),row]))
			const current = new Map(local.map((row) => [String(row.event_key),row]))
			const keys = [...new Set([...migrated.map((row) => String(row.event_key)),...local.map((row) => String(row.event_key))])]
			if (!keys.length) return empty
			const rows = keys.map((eventKey) => {
				const localRow = current.get(eventKey), oldRow = old.get(eventKey)
				const oldPaid = typeof oldRow?.paid_hash === 'string', oldSkipped = typeof oldRow?.skipped_hash === 'string'
				if (oldPaid || oldSkipped) {
					if (oldPaid && oldSkipped) return {eventKey,status:'UNKNOWN' as const,txHash:String(oldRow!.paid_hash)}
					const result = oldPaid ? 'PAID' as const : 'SKIPPED' as const
					if (localRow?.result !== result || localRow.tx_hash !== (oldPaid ? oldRow!.paid_hash : oldRow!.skipped_hash)) {
						return {eventKey,status:result,txHash:String(oldPaid ? oldRow!.paid_hash : oldRow!.skipped_hash)}
					}
				}
				if (localRow?.result === 'PAID' || localRow?.result === 'SKIPPED') return { eventKey,status:localRow.result as 'PAID'|'SKIPPED',
					...(typeof localRow.tx_hash === 'string' ? {txHash:localRow.tx_hash} : {}) }
				if (localRow?.result === 'UNPROVEN') return { eventKey,status:'UNKNOWN' as const,...(typeof localRow.tx_hash === 'string' ? {txHash:localRow.tx_hash} : {}) }
				if (oldRow) {
					const hash = oldRow.paid_hash ?? oldRow.skipped_hash ?? oldRow.held_hash
					return { eventKey,status:oldRow.paid_hash ? 'PAID' as const : oldRow.skipped_hash ? 'SKIPPED' as const : oldRow.hold_key ? 'HELD' as const : 'UNKNOWN' as const,
						...(typeof hash === 'string' ? {txHash:hash} : {}) }
				}
				return {eventKey,status:'UNKNOWN' as const}
			})
			return { status: rows.every((row) => row.status === 'PAID') ? 'SETTLED' : 'HELD', rows }
		}
		const call = JSON.parse(String(job.payload)) as ClJobCall
		const [, , eventKeys] = decodePayment(call.data)
		const projected = new Map<number,{ status: ClJobRowStatus; txHash?: string }>()
		const children = this.db.prepare("SELECT indexes,state,hash FROM children WHERE client=? AND payment_key=? AND state<>'split'")
			.all(reservation.client,reservation.paymentKey)
		if (children.length === 0) {
			const parent = this.prior(reservation)
			if (!parent || parent.state === 'signing' || (parent.state === 'signed' && typeof parent.hash !== 'string')) {
				return { status: 'UNKNOWN', rows: Array.from(eventKeys, (key) => ({ eventKey: String(key), status: 'UNKNOWN' as const })) }
			}
			if (parent.state === 'paid') return { status: 'SETTLED', rows: Array.from(eventKeys, (key) => ({ eventKey: String(key), status: 'PAID' as const,
				...(parent.hash ? { txHash: parent.hash } : {}) })) }
			if (parent.state === 'signed') return { status: 'PENDING', rows: Array.from(eventKeys, (key) => ({ eventKey: String(key), status: 'SIGNED' as const,
				...(parent.hash ? { txHash: parent.hash } : {}) })) }
			if (parent.hash) return { status: 'HELD', rows: Array.from(eventKeys, (key) => ({ eventKey: String(key), status: 'HELD' as const, txHash: parent.hash! })) }
			return { status: 'PENDING', rows: Array.from(eventKeys, (key) => ({ eventKey: String(key), status: 'PENDING' as const })) }
		}
		for (const child of children) {
			const state = String(child.state)
			const status: ClJobRowStatus = state === 'paid' ? 'UNKNOWN' : state === 'signed' ? 'SIGNED' : (state === 'signing' || state === 'unknown') ? 'UNKNOWN' :
				state === 'held' ? 'HELD' : 'PENDING'
			for (const index of JSON.parse(String(child.indexes)) as number[]) {
				if (projected.has(index)) return empty
				projected.set(index,{ status, txHash: typeof child.hash === 'string' ? child.hash : undefined })
			}
		}
		if (projected.size !== eventKeys.length) return empty
		const recorded = new Map(this.db.prepare('SELECT event_key,result,tx_hash FROM cl_request_rows WHERE client=? AND payment_key=?')
			.all(reservation.client,reservation.paymentKey).map((row) => [String(row.event_key),{ result: row.result, hash: row.tx_hash }]))
		// Historical global evidence is considered only through the original request's events ownership row.
		const confirmed = new Map(this.db.prepare(`SELECT p.event_key,p.tx_hash FROM paid_events p JOIN events e USING(event_key)
			WHERE e.client=? AND e.payment_key=?`).all(reservation.client,reservation.paymentKey).map((row) => [String(row.event_key),String(row.tx_hash)]))
		const skipped = new Map(this.db.prepare(`SELECT p.event_key,p.tx_hash FROM skipped_events p JOIN events e USING(event_key)
			WHERE e.client=? AND e.payment_key=?`).all(reservation.client,reservation.paymentKey).map((row) => [String(row.event_key),String(row.tx_hash)]))
		const rows = Array.from(eventKeys, (key, i) => {
			const eventKey = String(key), local = recorded.get(eventKey)
			const paidHash = confirmed.get(eventKey), skippedHash = skipped.get(eventKey)
			if (paidHash && skippedHash) return { eventKey,status:'UNKNOWN' as const,txHash:paidHash }
			if (paidHash && (local?.result !== 'PAID' || local.hash !== paidHash)) return { eventKey,status:'PAID' as const,txHash:paidHash }
			if (skippedHash && (local?.result !== 'SKIPPED' || local.hash !== skippedHash)) return { eventKey,status:'SKIPPED' as const,txHash:skippedHash }
			if (local?.result === 'PAID') return { eventKey,status:'PAID' as const,...(typeof local.hash === 'string' ? { txHash:local.hash } : {}) }
			if (local?.result === 'SKIPPED') return { eventKey,status:'SKIPPED' as const,...(typeof local.hash === 'string' ? { txHash:local.hash } : {}) }
			if (local?.result === 'UNPROVEN') return { eventKey,status:'UNKNOWN' as const,...(typeof local.hash === 'string' ? { txHash:local.hash } : {}) }
			return { eventKey,...projected.get(i)! }
		})
		const status = rows.every((row) => row.status === 'PAID') ? 'SETTLED' : rows.some((row) => row.status === 'UNKNOWN') ? 'UNKNOWN' :
			rows.some((row) => row.status === 'PENDING' || row.status === 'SIGNED') ? 'PENDING' : 'HELD'
		return { status, rows }
	}

	private checkRows(rows: readonly Row[]): void {
		// Cross-application source overlap is deliberately allowed. Batch-local uniqueness, amount and calldata binding are checked by clSourceRows.
		const seen = new Set<string>()
		for (const row of rows) {
			if (seen.has(row.eventKey) || row.amount <= 0n || !Number.isSafeInteger(row.blockNumber) || row.blockNumber < 0) {
				throw refusal('format','CL request rows are not a unique valid batch',[row.blockNumber])
			}
			seen.add(row.eventKey)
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

	/** S1-R: one bounded segment of the cross-key scan, run outside any transaction. True while rows up to the high-water mark remain. */
	pumpCrossKeyScan(): boolean {
		const scan = this.crossKeyRunning
		if (this.closed || scan === null || scan.status !== 'running') return false
		try {
			const rows = this.db.prepare('SELECT rowid AS r,event_key AS k FROM cl_request_rows WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT ?')
				.all(scan.cursor, scan.high, S1R_LIMITS.segmentRows) as { r: number; k: unknown }[]
			for (const row of rows) {
				if (typeof row.k === 'string' && scan.keys.has(row.k) && !this.ownCrossKeyRow(scan, row.r)) return this.finishCrossKeyScan(scan, 'hit')
				scan.cursor = row.r
			}
			if (rows.length < S1R_LIMITS.segmentRows || scan.cursor >= scan.high) return this.finishCrossKeyScan(scan, 'clean')
			return true
		} catch {
			return this.finishCrossKeyScan(scan, 'error')
		}
	}

	/** KB-121: whether one matching row belongs to the settled key being checked. Always false for the seal and baseline scans. */
	private ownCrossKeyRow(scan: CrossKeyScan, rowid: number): boolean {
		if (scan.own === null) return false
		const row = this.db.prepare('SELECT client,payment_key FROM cl_request_rows WHERE rowid=?').get(rowid) as { client: unknown; payment_key: unknown } | undefined
		return row !== undefined && row.client === scan.own.client && row.payment_key === scan.own.paymentKey
	}

	private finishCrossKeyScan(scan: CrossKeyScan, status: 'clean' | 'hit' | 'error'): false {
		scan.status = status
		scan.completedAt = Date.now()
		if (this.crossKeyRunning === scan) this.crossKeyRunning = null
		return false
	}

	/** Event-loop driver: one segment per turn, so the main thread serves other work between segments. */
	private scheduleCrossKeyScan(): void {
		if (this.scanTimer !== null || this.closed) return
		this.scanTimer = setImmediate(() => {
			this.scanTimer = null
			if (this.pumpCrossKeyScan()) this.scheduleCrossKeyScan()
		})
	}

	/** Runs the scan to its end in one call. Production uses the event loop. */
	drainCrossKeyScan(): void {
		while (this.pumpCrossKeyScan()) { /* one segment per pass */ }
	}

	/** S1-R: the other client names, found by skipping on the primary key of requests and preflights. Null over the limit. */
	private otherClientsOf(client: string): string[] | null {
		// The client itself counts toward the cap: its own name plus at most maxClients - 1 others.
		const names = new Set<string>([client])
		for (const table of ['requests', 'preflights']) {
			const next = this.db.prepare(`SELECT client FROM ${table} WHERE client>? ORDER BY client LIMIT 1`)
			let cursor = ''
			for (;;) {
				const row = next.get(cursor) as { client: unknown } | undefined
				if (row === undefined) break
				if (typeof row.client !== 'string') return null
				cursor = row.client
				names.add(cursor)
				if (names.size > S1R_LIMITS.maxClients) return null
			}
		}
		names.delete(client)
		return [...names]
	}

	/**
	 * S1-R, inside the seal transaction. Returns the binding when the finished scan of this exact binding is fresh, clean, and its tail (rows after
	 * its high-water mark, at most S1R_LIMITS.tailMaxRows) holds none of the event keys; the caller releases that binding after its seal commits.
	 * Otherwise null. A request with no usable result registers a scan and gets null; the answer comes from a later request. A running, failed,
	 * expired or overflowed result is never read as "no match". A fresh unexpired result of another key is never displaced: when the table is
	 * full, or another scan is running, the request answers null and registers nothing.
	 * KB-121: with settled = true, rows of this exact client and key are not a hit. That result has its own binding and never serves a seal.
	 */
	private crossKeyClear(instanceId: string, input: ClAttemptSealInput, keys: readonly string[], settled = false): string | null {
		const base = crossKeyBinding(instanceId, input.generation, input.paymentKey, input.fingerprint, keys)
		const binding = settled ? 'settled:' + base : base
		if (this.crossKeyRunning !== null && this.crossKeyRunning.generation !== input.generation) this.finishCrossKeyScan(this.crossKeyRunning, 'error')
		const now = Date.now()
		for (const [id, scan] of this.crossKeys) {
			if (scan.generation !== input.generation) this.crossKeys.delete(id)
			else if (scan.status !== 'running' && now - scan.completedAt > S1R_LIMITS.ttlMs) this.crossKeys.delete(id)
		}
		const current = this.crossKeys.get(binding)
		if (current !== undefined) {
			if (current.status !== 'clean') return null
			const top = (this.db.prepare('SELECT max(rowid) AS m FROM cl_request_rows').get() as { m: number | null }).m ?? 0
			if (top < current.high) { this.crossKeys.delete(binding); return null }
			// At most tailMaxRows + 1 rowid seeks; the count is taken in memory, so no subquery plans as a SCAN.
			const tail = (this.db.prepare('SELECT rowid AS r FROM cl_request_rows WHERE rowid>? ORDER BY rowid LIMIT ?')
				.all(current.high, S1R_LIMITS.tailMaxRows + 1) as unknown[]).length
			if (tail > S1R_LIMITS.tailMaxRows) { this.crossKeys.delete(binding); return null }
			if (tail === 0) return binding
			const marks = keys.map(() => '?').join(',')
			if (settled) {
				const rows = this.db.prepare(`SELECT client,payment_key FROM cl_request_rows WHERE rowid>? AND event_key IN (${marks})`)
					.all(current.high, ...keys) as { client: unknown; payment_key: unknown }[]
				return rows.every((row) => row.client === input.client && row.payment_key === input.paymentKey) ? binding : null
			}
			return this.db.prepare(`SELECT 1 FROM cl_request_rows WHERE rowid>? AND event_key IN (${marks}) LIMIT 1`).get(current.high, ...keys) === undefined ? binding : null
		}
		if (this.crossKeyRunning !== null) return null
		if (this.crossKeys.size >= S1R_LIMITS.maxClients) return null
		const high = (this.db.prepare('SELECT max(rowid) AS m FROM cl_request_rows').get() as { m: number | null }).m ?? 0
		const own = settled ? { client: input.client, paymentKey: input.paymentKey } : null
		const scan: CrossKeyScan = { binding, generation: input.generation, keys: new Set(keys), own, high, cursor: 0, status: 'running', completedAt: 0 }
		this.crossKeys.set(binding, scan)
		this.crossKeyRunning = scan
		this.scheduleCrossKeyScan()
		return null
	}

	/**
	 * Attempt seal (signer_sealClAttempt). All ledger checks and the nonce writes run in one BEGIN IMMEDIATE transaction.
	 * The caller checks the cl-admission intent while it holds the scope lock, so no admission can begin between that check and this call.
	 * Any doubt answers 'unknown' and writes nothing. request_nonces has no delete or update statement, so a sealed nonce stays used.
	 * This method never touches preflights writes; closeGasCap and startPreflight are unchanged.
	 */
	sealAttempt(input: ClAttemptSealInput): ClAttemptSealReply {
		return this.write(() => {
			const identity = this.db.prepare('SELECT instance_id,provisioning_state FROM identity').get() as
				{ instance_id: unknown; provisioning_state: unknown } | undefined
			const maxRow = (): number | null =>
				(this.db.prepare('SELECT max(rowid) AS m FROM request_nonces').get() as { m: number | null }).m
			const instanceId = typeof identity?.instance_id === 'string' ? identity.instance_id : ''
			// crossKeyClear is true only when this call ran the S1-R scan and it came back clean (sealed, or the baseline read).
			const reply = (outcome: ClAttemptSealReply['outcome'], crossKeyClear = false): ClAttemptSealReply => ({ outcome, instanceId, maxNonceRowid: maxRow(), crossKeyClear })
			const unknown = () => reply('unknown')
			// Only a ready-new ledger is provably free of legacy history. ready-bound, pending-import and ready-imported stay unknown.
			if (!identity || !CL_INSTANCE_ID.test(instanceId) || identity.provisioning_state !== 'ready-new') return unknown()
			if (input.signerGeneration === null || input.generation !== input.signerGeneration) return unknown()
			if (input.intentPending) return unknown()
			if (input.signerHistory && input.signerSettled !== true) return unknown()
			// Another client holding this payment key is never this client's history to seal over. S1-R: the client names come from a skip on the
			// primary key of requests and preflights; then one primary-key lookup per client and table. No payment_key-only scan remains.
			const others = this.otherClientsOf(input.client)
			if (others === null) return unknown()
			for (const other of others) {
				for (const table of ['requests', 'jobs', 'children', 'preflights']) {
					if (this.db.prepare(`SELECT 1 FROM ${table} WHERE client=? AND payment_key=? LIMIT 1`).get(other, input.paymentKey) !== undefined) return unknown()
				}
			}
			const requested = this.db.prepare('SELECT fingerprint FROM requests WHERE client=? AND payment_key=?')
				.get(input.client, input.paymentKey) as { fingerprint: string } | undefined
			if (requested && requested.fingerprint !== input.fingerprint) return unknown()
			if (input.signerHistory) {
				// KB-121: a key with journal history answers accepted or unknown here and never reaches the seal or the baseline release below.
				if (!requested || input.rows.length === 0) return unknown()
				const settledKeys = input.rows.map((row) => row.eventKey)
				if (new Set(settledKeys).size !== settledKeys.length || settledKeys.some((key) => !/^0x[0-9a-f]{64}$/.test(key))) return unknown()
				const settledMarks = settledKeys.map(() => '?').join(',')
				const owners = this.db.prepare(`SELECT client,payment_key FROM events WHERE event_key IN (${settledMarks})`)
					.all(...settledKeys) as { client: unknown; payment_key: unknown }[]
				if (owners.some((row) => row.client !== input.client || row.payment_key !== input.paymentKey)) return unknown()
				// The ledger rows of this key are exactly the recomputed rows, each recorded PAID. A missing, extra, malformed or unpaid row is a doubt.
				const expected = new Map(input.rows.map((row) => [row.eventKey, row]))
				const stored = this.db.prepare('SELECT event_key,block_number,amount,result FROM cl_request_rows WHERE client=? AND payment_key=?')
					.all(input.client, input.paymentKey) as { event_key: unknown; block_number: unknown; amount: unknown; result: unknown }[]
				if (stored.length !== expected.size) return unknown()
				for (const row of stored) {
					const want = expected.get(String(row.event_key))
					if (want === undefined || row.block_number !== want.blockNumber || row.amount !== want.amount.toString() || row.result !== 'PAID') return unknown()
				}
				// A held or skipped record of any of these events contradicts a full payment.
				for (const table of ['migrated_holds', 'skipped_events']) {
					if (this.db.prepare(`SELECT 1 FROM ${table} WHERE event_key IN (${settledMarks}) LIMIT 1`).get(...settledKeys) !== undefined) return unknown()
				}
				const settledClear = this.crossKeyClear(instanceId, input, settledKeys, true)
				if (settledClear === null) return unknown()
				this.crossKeys.delete(settledClear)
				return reply('accepted')
			}
			if (requested) return reply('accepted')
			for (const table of ['jobs', 'children', 'preflights']) {
				if (this.db.prepare(`SELECT 1 FROM ${table} WHERE client=? AND payment_key=? LIMIT 1`).get(input.client, input.paymentKey) !== undefined) return unknown()
			}
			// No acceptance record for this key. Any row of these event keys, whoever owns it, makes the seal unknown. Every query in this
			// transaction is a primary-key lookup or a bounded rowid tail: the events table by event_key, cl_request_rows by (client, payment_key)
			// here, and the cross-key part through the S1-R scan (crossKeyClear, below). No full-table scan remains.
			if (this.db.prepare('SELECT 1 FROM cl_request_rows WHERE client=? AND payment_key=? LIMIT 1').get(input.client, input.paymentKey) !== undefined) return unknown()
			if (input.rows.length === 0) return unknown()
			for (const row of input.rows) if (!/^0x[0-9a-f]{64}$/.test(row.eventKey)) return unknown()
			const keys = input.rows.map((row) => row.eventKey)
			const keyMarks = keys.map(() => '?').join(',')
			if (this.db.prepare(`SELECT 1 FROM events WHERE event_key IN (${keyMarks}) LIMIT 1`).get(...keys) !== undefined) return unknown()
			// A source block listed as blocked is never sealed over.
			const blocks = [...new Set(input.rows.map((row) => row.blockNumber))]
			const blockMarks = blocks.map(() => '?').join(',')
			if (this.db.prepare(`SELECT 1 FROM blocked_sources WHERE block_number IN (${blockMarks}) LIMIT 1`).get(...blocks) !== undefined) return unknown()
			// The empty attempt list is the baseline read. After every other check it runs the S1-R cross-key scan, and answers unknown with the
			// instance, the rowid and crossKeyClear. It writes nothing. A clear result is released at once, so the scan is not held for 60 seconds.
			if (input.attempts.length === 0) {
				const baseline = this.crossKeyClear(instanceId, input, keys)
				if (baseline === null) return reply('unknown', false)
				this.crossKeys.delete(baseline)
				return reply('unknown', true)
			}
			const seen = new Set<string>()
			for (const attempt of input.attempts) {
				if (attempt.generation !== input.generation || !/^[0-9a-f]{48}$/.test(attempt.nonce) || seen.has(attempt.nonce) ||
					!Number.isSafeInteger(attempt.signedAt) || attempt.signedAt < 0) return unknown()
				seen.add(attempt.nonce)
				if (this.db.prepare('SELECT 1 FROM request_nonces WHERE nonce=? LIMIT 1').get(attempt.nonce) !== undefined) return unknown()
			}
			const cleared = this.crossKeyClear(instanceId, input, keys)
			if (cleared === null) return unknown()
			const insert = this.db.prepare('INSERT INTO request_nonces (nonce,signed_at) VALUES (?,?)')
			for (const attempt of input.attempts) {
				// A duplicate or missing row here would be a broken invariant. Throwing rolls the whole seal back.
				if (insert.run(attempt.nonce, attempt.signedAt).changes !== 1) throw new SignerError(ErrorCode.UPSTREAM, 'CL attempt seal did not persist every nonce')
			}
			// The seal is written: its cross-key result is released at once, so the next seal of this binding scans again.
			this.crossKeys.delete(cleared)
			return reply('sealed', true)
		})
	}

	waiting(reservation: ClReservation): 'ADMITTED_WAITING' | 'PREFLIGHT_RETRY' | 'GAS_CAP_CLOSED' | undefined {
		const prior = this.prior(reservation)
		// Imported legacy rows can be represented as queued for fingerprint continuity without
		// owning a signer job. Never report those historical rows as live admitted work.
		if (prior) {
				if (prior.state !== 'queued' || !this.jobOwned(reservation.client,reservation.paymentKey)) return undefined
				// A pre-child parent waits only while its one authorized terminal is pending; a later terminal awaits a new submission.
				const hasChild = this.db.prepare('SELECT 1 FROM children WHERE client=? AND payment_key=?').get(reservation.client,reservation.paymentKey) !== undefined
				return hasChild || (prior.hash !== null && this.hasLegacyParentRetry(reservation, prior.hash)) ? 'ADMITTED_WAITING' : undefined
			}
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
			const legacyParentContinuation = this.jobOwned(reservation.client,reservation.paymentKey) &&
				this.db.prepare('SELECT 1 FROM children WHERE client=? AND payment_key=?').get(reservation.client,reservation.paymentKey) === undefined
			if (legacyParentContinuation && (reservation.legacyRetryOf === undefined || !this.hasLegacyParentRetry(reservation, reservation.legacyRetryOf))) {
				throw new SignerError(ErrorCode.UPSTREAM, 'legacy CL parent has no authorization for this attempt')
			}
			if ((this.jobOwned(reservation.client,reservation.paymentKey) && !legacyParentContinuation) ||
				this.db.prepare('SELECT 1 FROM children WHERE wallet=? AND nonce=?').get(address,nonce) ||
				this.prior(reservation)?.state !== 'queued') throw new SignerError(ErrorCode.UPSTREAM, 'CL request already claimed; signature outcome may be unknown')
			this.db.prepare("UPDATE requests SET state='signing',wallet=?,nonce=?,hash=NULL WHERE client=? AND payment_key=?")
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

	/** Older S3 journals have a parent reservation without a child row; reopen only that bound parent attempt. */
	recordParentRetryableFailure(reservation: ClReservation, wallet: string, nonce: number, paymentHash: string, cancelled: boolean): void {
		this.write(() => {
			const prior = this.prior(reservation)
			if (!prior) throw new SignerError(ErrorCode.UPSTREAM, 'legacy CL parent attempt is missing')
			if (prior.state === 'queued' && prior.wallet === wallet.toLowerCase() && prior.nonce === nonce && prior.hash === paymentHash) return
			if ((prior.state !== 'signing' && prior.state !== 'signed') || prior.wallet !== wallet.toLowerCase() || prior.nonce !== nonce ||
				(prior.hash !== null && prior.hash !== paymentHash)) {
				throw new SignerError(ErrorCode.UPSTREAM, `legacy CL ${cancelled ? 'cancelled' : 'reverted'} attempt does not match its parent record`)
			}
			// Keep the exact old wallet/nonce/hash as durable handoff evidence while the same parent key waits.
			this.db.prepare("UPDATE requests SET state='queued',hash=? WHERE client=? AND payment_key=?")
				.run(paymentHash,reservation.client,reservation.paymentKey)
		})
		if (cancelled) this.noteCancelledHash(reservation, paymentHash)
		else this.noteRevertedHash(reservation, paymentHash)
	}

	private persistChildClassifications(reservation: ClReservation, child: ClChildRow, hash: string, classifications: readonly ClRowClassification[], storedRows: readonly ClStoredChildRow[], wallet: string, to: string,
		transaction: ClObservedTransactionIdentity, conflicts: { client: string; paymentKey: string; childId: string; eventKey: string; transaction: ClObservedTransactionIdentity }[] = [], strictSettled = true): ClRowClassification[] {
		if (child.child_id !== reservation.childId) return classifications.map(({eventKey}) => ({
			eventKey,result:'UNPROVEN',source:'unproven',reason:'durable_child_conflict',
		}))
		const results: ClRowClassification[] = []
		const conflictStore = this.readConflictStore()
		if (conflictStore.state === 'untrusted') throw new SignerError(ErrorCode.UPSTREAM,'conflict_store_untrusted')
		const persistConflictBindings = () => {
			if (!conflicts.length) return
			const pending: {row:ConflictRecord;keys:string[];pairId:string}[] = []
			for (const other of conflicts) {
				const candidateLock = `${reservation.client}\u0000${reservation.paymentKey}\u0000${reservation.childId}\u0000${hash.toLowerCase()}\u0000${other.eventKey.toLowerCase()}`
				const priorLock = `${other.client}\u0000${other.paymentKey}\u0000${other.childId}\u0000${other.transaction.hash.toLowerCase()}\u0000${other.eventKey.toLowerCase()}`
				const priorOwner = this.db.prepare('SELECT fingerprint FROM requests WHERE client=? AND payment_key=?')
					.get(other.client,other.paymentKey) as {fingerprint:string}|undefined
				if (!priorOwner || other.transaction.hash.toLowerCase() === hash.toLowerCase()) continue
				pending.push({row:{candidate_client:reservation.client,candidate_payment_key:reservation.paymentKey,candidate_fingerprint:reservation.fingerprint,
					candidate_child_id:reservation.childId!,event_key:other.eventKey.toLowerCase(),candidate_hash:hash,candidate_transaction:JSON.stringify(transaction),
					prior_client:other.client,prior_payment_key:other.paymentKey,prior_fingerprint:priorOwner.fingerprint,prior_child_id:other.childId,
					prior_hash:other.transaction.hash,prior_transaction:JSON.stringify(other.transaction)},keys:[candidateLock,priorLock],pairId:`${candidateLock}\u0001${priorLock}`})
			}
			if (!pending.length) return
			this.db.exec(CREATE_CL_REQUEST_ROW_CONFLICTS.replace('CREATE TABLE cl_request_row_conflicts','CREATE TABLE IF NOT EXISTS cl_request_row_conflicts'))
			this.db.exec(CREATE_CL_REQUEST_ROW_CONFLICTS_SEAL.replace('CREATE TABLE cl_request_row_conflicts_seal','CREATE TABLE IF NOT EXISTS cl_request_row_conflicts_seal'))
			const byPrimaryKey = this.db.prepare(`SELECT ${CONFLICT_COLUMNS.join(',')} FROM cl_request_row_conflicts WHERE candidate_client=? AND candidate_payment_key=? AND candidate_child_id=? AND event_key=? AND prior_client=? AND prior_payment_key=? AND prior_child_id=? AND prior_hash=? AND candidate_hash=?`)
			const insertConflict = this.db.prepare(`INSERT INTO cl_request_row_conflicts (${CONFLICT_COLUMNS.join(',')}) VALUES (${CONFLICT_COLUMNS.map(() => '?').join(',')})`)
			for (const item of pending) {
				const row = item.row
				const existing = byPrimaryKey.get(row.candidate_client,row.candidate_payment_key,row.candidate_child_id,row.event_key,row.prior_client,row.prior_payment_key,row.prior_child_id,row.prior_hash,row.candidate_hash) as ConflictRecord|undefined
				if (existing) {
					if (CONFLICT_COLUMNS.some((column) => existing[column] !== row[column])) throw new Error('conflict evidence binding changed on duplicate append')
				} else insertConflict.run(...CONFLICT_COLUMNS.map((column) => row[column]))
				this.conflictPairsAfterCommit.set(item.pairId,item.keys)
			}
			const stored = this.db.prepare(`SELECT ${CONFLICT_COLUMNS.join(',')} FROM cl_request_row_conflicts ORDER BY ${CONFLICT_ORDER}`).all() as ConflictRecord[]
			if (!stored.length) throw new Error('conflict evidence append produced an empty store')
			this.db.prepare(`INSERT INTO cl_request_row_conflicts_seal (marker,row_count,content_hash) VALUES (1,?,?)
				ON CONFLICT(marker) DO UPDATE SET row_count=excluded.row_count,content_hash=excluded.content_hash`).run(stored.length,conflictDigest(stored))
		}
		// Every cross-transaction Settled conflict is detected and locked in memory before any row is written. A failed row write rolls the rows back, but the disputed pair stays read-only until a commit persists it.
		for (const proposed of classifications) {
			if (!strictSettled || proposed.result !== 'PAID' || proposed.source !== 'settled') continue
			const candidates = this.db.prepare(`SELECT r.client,r.payment_key,r.fingerprint,j.payload,c.child_id,c.indexes,c.wallet,c.nonce,c.hash,rr.tx_hash
				FROM cl_request_rows rr JOIN requests r USING(client,payment_key) JOIN jobs j USING(client,payment_key)
				JOIN children c ON c.client=rr.client AND c.payment_key=rr.payment_key
				WHERE rr.event_key=? AND rr.result='PAID' AND rr.source='settled' AND rr.tx_hash<>? AND c.hash=rr.tx_hash`)
				.all(proposed.eventKey,hash) as { client: string; payment_key: string; fingerprint: string; payload: string; child_id: string; indexes: string; wallet: string | null; nonce: number | null; hash: string; tx_hash: string }[]
			for (const other of candidates) {
				try {
					const call = JSON.parse(other.payload) as ClJobCall
					const indexes = JSON.parse(other.indexes) as number[]
					const [, , keys] = decodePayment(call.data)
					const belongs = indexes.some((index) => String(keys[index]).toLowerCase() === proposed.eventKey.toLowerCase())
					if (other.nonce !== null && other.wallet && getAddress(call.to) === getAddress(to) &&
						clJobFingerprint(call) === other.fingerprint && belongs) {
						conflicts.push({client:other.client,paymentKey:other.payment_key,childId:other.child_id,eventKey:proposed.eventKey,
							transaction:{chainId:CL_CHAIN_ID,from:other.wallet,to:call.to,nonce:other.nonce,value:'0',
								data:clChildCalldata(call.data,indexes,call.sources.map((source) => source.beneficiary)),hash:other.tx_hash}})
					}
				} catch { /* Unverifiable stored rows are not promoted to a cross-transaction Settled conflict. */ }
			}
		}
		for (const other of conflicts) {
			const candidateLock = `${reservation.client}\u0000${reservation.paymentKey}\u0000${reservation.childId}\u0000${hash.toLowerCase()}\u0000${other.eventKey.toLowerCase()}`
			const priorLock = `${other.client}\u0000${other.paymentKey}\u0000${other.childId}\u0000${other.transaction.hash.toLowerCase()}\u0000${other.eventKey.toLowerCase()}`
			this.pendingConflictPairs.set(`${candidateLock}\u0001${priorLock}`,[candidateLock,priorLock])
			this.unpersistedConflictLocks.add(candidateLock)
			this.unpersistedConflictLocks.add(priorLock)
		}
		const get = this.db.prepare('SELECT result,source,tx_hash,reason FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?')
		const insert = this.db.prepare(`INSERT INTO cl_request_rows (client,payment_key,event_key,block_number,amount,result,source,tx_hash,reason)
			VALUES (?,?,?,?,?,?,?,?,?)`)
		for (const proposed of classifications) {
			let row: ClRowClassification = { ...proposed }
			const lockKey = `${reservation.client}\u0000${reservation.paymentKey}\u0000${reservation.childId}\u0000${hash.toLowerCase()}\u0000${row.eventKey.toLowerCase()}`
			const lockedConflict = conflictStore.rows.find((entry) => entry.event_key.toLowerCase() === row.eventKey.toLowerCase() &&
				((entry.candidate_client === reservation.client && entry.candidate_payment_key === reservation.paymentKey && entry.candidate_child_id === reservation.childId && entry.candidate_hash.toLowerCase() === hash.toLowerCase()) ||
				 (entry.prior_client === reservation.client && entry.prior_payment_key === reservation.paymentKey && entry.prior_child_id === reservation.childId && entry.prior_hash.toLowerCase() === hash.toLowerCase())))
			if (strictSettled && proposed.result === 'PAID' && proposed.source === 'settled') {
				if (conflicts.some((entry) => entry.eventKey.toLowerCase() === row.eventKey.toLowerCase())) {
					row = { eventKey:row.eventKey,result:'UNPROVEN',source:'unproven',reason:'duplicate_terminal_settled' }
				}
			}
			if (this.unpersistedConflictLocks.has(lockKey) || lockedConflict) {
				row = {eventKey:row.eventKey,result:'UNPROVEN',source:'unproven',reason:'duplicate_terminal_settled'}
			}
			const prior = get.get(reservation.client,reservation.paymentKey,row.eventKey) as { result: string | null; source: string | null; tx_hash: string | null; reason: string | null } | undefined
			const legacy = this.db.prepare(`SELECT p.tx_hash AS paid_hash,s.tx_hash AS skipped_hash FROM events e
				LEFT JOIN paid_events p USING(event_key) LEFT JOIN skipped_events s USING(event_key)
				WHERE e.client=? AND e.payment_key=? AND e.event_key=?`).get(reservation.client,reservation.paymentKey,row.eventKey) as { paid_hash: string | null; skipped_hash: string | null } | undefined
			const legacyTerminal = legacy && (legacy.paid_hash !== null || legacy.skipped_hash !== null)
			if (legacyTerminal && (legacy!.paid_hash !== null && legacy!.skipped_hash !== null ||
				(legacy!.paid_hash !== null && (row.result !== 'PAID' || row.source !== 'settled' || hash !== legacy!.paid_hash)) ||
				(legacy!.skipped_hash !== null && (row.result !== 'SKIPPED' || hash !== legacy!.skipped_hash)))) {
				row = {eventKey:row.eventKey,result:'UNPROVEN',source:'unproven',reason:'durable_child_conflict'}
			}
			let storedSource = !strictSettled && row.result === 'PAID' && row.source === 'settled' ? 'legacy_settled' : row.source
			const decodedReason = decodeClEvidenceReason(prior?.reason,'reason' in row ? row.reason : undefined)
			const storedReason = decodedReason.knownStoredReason ?? decodedReason.storedReason
			const currentReason = decodedReason.currentReason
			const confirmedConflict = row.result === 'UNPROVEN' && (decodedReason.confirmedConflict || currentReason === 'durable_child_conflict')
			if (prior && prior.result !== null && prior.result !== 'UNPROVEN') {
				if (prior.result !== row.result || prior.source !== storedSource || prior.tx_hash !== hash) {
					row = { eventKey:row.eventKey,result:'UNPROVEN',source:'unproven',reason:confirmedConflict ? currentReason ?? 'durable_child_conflict' : 'durable_child_conflict' }
				}
			} else if (prior && prior.result === 'UNPROVEN') {
				if (storedReason === 'duplicate_terminal_settled' || confirmedConflict) {
					row = {eventKey:row.eventKey,result:'UNPROVEN',source:'unproven',
						reason:confirmedConflict ? currentReason ?? 'duplicate_terminal_settled' : storedReason ?? 'duplicate_terminal_settled',
						...(currentReason && !confirmedConflict ? {diagnosis:currentReason} : {})}
				} else if (prior.tx_hash !== hash || (!strictSettled && row.result !== 'UNPROVEN')) {
					row = {eventKey:row.eventKey,result:'UNPROVEN',source:'unproven',reason:'durable_child_conflict',
						...(currentReason ? {diagnosis:currentReason} : {})}
				} else if (!decodedReason.knownStoredReason) {
					// NULL/missing and unknown historical reasons remain distinct from this tick's diagnosis and are never repaired by guesswork.
					row = {eventKey:row.eventKey,result:'UNPROVEN',source:'unproven',
						reason:decodedReason.storedWasNull ? 'legacy_reason_missing' : storedReason!,
						...(currentReason ? {diagnosis:currentReason} : {})}
				} else if (row.result === 'UNPROVEN') {
					row = {eventKey:row.eventKey,result:'UNPROVEN',source:'unproven',reason:storedReason!,
						...(currentReason ? {diagnosis:currentReason} : {})}
				} else if (!REPAIRABLE_CL_EVIDENCE_REASONS.has(decodedReason.knownStoredReason)) {
					row = {eventKey:row.eventKey,result:'UNPROVEN',source:'unproven',reason:storedReason!,
						...(currentReason ? {diagnosis:currentReason} : {})}
				}
			}
			if (!prior) {
				const sourceRow = this.db.prepare('SELECT block_number,amount FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?')
					.get(reservation.client,reservation.paymentKey,row.eventKey) as { block_number: number; amount: string } | undefined
				const reconstructed = storedRows.find((candidate) => candidate.eventKey.toLowerCase() === row.eventKey.toLowerCase())
				if (sourceRow && reconstructed && (sourceRow.block_number !== reconstructed.blockNumber || sourceRow.amount !== reconstructed.amount.toString())) {
					row = {eventKey:row.eventKey,result:'UNPROVEN',source:'unproven',reason:'durable_child_conflict'}
					storedSource = 'unproven'
				}
				if (sourceRow) insert.run(reservation.client,reservation.paymentKey,row.eventKey,sourceRow.block_number,sourceRow.amount,row.result,storedSource,hash,('reason' in row ? row.reason : null) ?? null)
				else if (reconstructed) insert.run(reservation.client,reservation.paymentKey,row.eventKey,reconstructed.blockNumber,reconstructed.amount.toString(),row.result,storedSource,hash,('reason' in row ? row.reason : null) ?? null)
				else row = { eventKey:row.eventKey,result:'UNPROVEN',source:'unproven',reason:'durable_child_conflict' }
			} else if (prior.result === null || (prior.result === 'UNPROVEN' && row.result !== 'UNPROVEN' && strictSettled) ||
				(prior.result === 'UNPROVEN' && strictSettled && confirmedConflict && prior.tx_hash === hash && storedReason !== currentReason)) {
				this.db.prepare('UPDATE cl_request_rows SET result=?,source=?,tx_hash=?,reason=? WHERE client=? AND payment_key=? AND event_key=?')
					.run(row.result,storedSource,prior.result === 'UNPROVEN' && prior.tx_hash !== hash ? prior.tx_hash : hash,
						('reason' in row ? row.reason : null) ?? null,reservation.client,reservation.paymentKey,row.eventKey)
			}
			results.push(row)
		}
		persistConflictBindings()
		const all = this.db.prepare('SELECT result,tx_hash FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key IN ('+
			classifications.map(() => '?').join(',')+')').all(reservation.client,reservation.paymentKey,...classifications.map((row) => row.eventKey))
		const complete = classifications.length > 0 && all.length === classifications.length && all.every((row) => row.result === 'PAID' && row.tx_hash === hash)
		const resolved = classifications.length > 0 && all.length === classifications.length && all.every((row) => (row.result === 'PAID' || row.result === 'SKIPPED') && row.tx_hash === hash)
		this.updateChild(reservation,complete ? 'paid' : resolved ? 'held' : 'unknown',hash)
		return results
	}

	recordChildReceiptOutcome(reservation: ClReservation, wallet: string, nonce: number, hash: string, to: string, data: string, logs: readonly ClReceiptLog[], receipt: ClReceiptIdentity,
		transaction: ClObservedTransactionIdentity, recordIdentity: ClObservationRecordIdentity = {recordId:`${CL_CHAIN_ID}:${wallet.toLowerCase()}:${nonce}`,originalHash:hash,signedByProcess:false}): ClSettlementObservation {
		const base = {...recordIdentity,parent:{client:reservation.client,paymentKey:reservation.paymentKey,fingerprint:reservation.fingerprint},
			child:reservation.childId ? {childId:reservation.childId,indexes:[]} : null,transaction,disputedKeys:[] as string[]}
		const failed = (rows: readonly ClExpectedChildRow[], reason: ClEvidenceReason = 'durable_child_conflict'): ClRowClassification[] => rows.map(({eventKey}) => ({
			eventKey,result:'UNPROVEN',source:'unproven',reason,
		}))
		let childIndexes: number[] = []
		let durableRows: ClExpectedChildRow[] | undefined
		const persistedConflicts: { client: string; paymentKey: string; childId: string; eventKey: string; transaction: ClObservedTransactionIdentity }[] = []
		try {
			const rows = this.write(() => {
				const parentRow = this.db.prepare('SELECT fingerprint FROM requests WHERE client=? AND payment_key=?')
					.get(reservation.client,reservation.paymentKey) as { fingerprint: string } | undefined
				if (!parentRow || parentRow.fingerprint !== reservation.fingerprint) return failed([])
				const child = this.db.prepare('SELECT child_id,indexes,state,wallet,nonce,hash FROM children WHERE client=? AND payment_key=? AND child_id=?')
					.get(reservation.client,reservation.paymentKey,reservation.childId!) as ClChildRow | undefined
				if (!child || !['signing','signed','paid','unknown','held'].includes(child.state) || child.wallet !== wallet.toLowerCase() ||
					child.nonce !== nonce || (child.hash && child.hash !== hash)) return failed([])
				const job = this.db.prepare('SELECT payload FROM jobs WHERE client=? AND payment_key=?').get(reservation.client,reservation.paymentKey) as {payload:string}|undefined
				if (!job) return failed([])
				let call: ClJobCall, indexes: number[], expected: ClExpectedChildRow[], storedRows: ClStoredChildRow[], expectedData: string
				try {
					call = JSON.parse(String(job.payload)) as ClJobCall
					indexes = JSON.parse(child.indexes) as number[]
					childIndexes = indexes
					if (!Array.isArray(indexes) || new Set(indexes).size !== indexes.length || indexes.some((index) => !Number.isSafeInteger(index) || index < 0)) throw new Error('invalid child indexes')
					const [ids,amounts,keys] = decodePayment(call.data)
					if (call.sources.length !== ids.length || clJobFingerprint(call) !== reservation.fingerprint || child.child_id !== childKey(reservation.paymentKey,indexes)) throw new Error('parent or child fingerprint mismatch')
					expected = indexes.map((index) => {
						if (index >= ids.length || !call.sources[index]) throw new Error('child index out of range')
						return {eventKey:String(keys[index]).toLowerCase(),guardianId:ids[index],amount:amounts[index],beneficiary:call.sources[index]!.beneficiary}
					})
					storedRows = indexes.map((index) => ({eventKey:String(keys[index]).toLowerCase(),blockNumber:call.sources[index]!.blockNumber,amount:amounts[index]}))
					durableRows = expected
					expectedData = clChildCalldata(call.data,indexes,call.sources.map((row) => row.beneficiary)).toLowerCase()
				} catch { return failed(durableRows ?? []) }
				let signedValue = false
				try { signedValue = BigInt(transaction.value) === 0n } catch { signedValue = false }
				const exactExecution = transaction.chainId === CL_CHAIN_ID && transaction.from.toLowerCase() === wallet.toLowerCase() &&
					transaction.to.toLowerCase() === to.toLowerCase() && transaction.nonce === nonce && transaction.hash.toLowerCase() === hash.toLowerCase() &&
					signedValue && transaction.data.toLowerCase() === data.toLowerCase() && hash.toLowerCase() === receipt.hash.toLowerCase() &&
					to.toLowerCase() === call.to.toLowerCase() && isGuardedClSettlement(data) && data.toLowerCase() === expectedData
				if (!exactExecution) return this.persistChildClassifications(reservation,child,hash,failed(expected,'transaction_mismatch'),storedRows,wallet,to,transaction,persistedConflicts)
				const classified = classifyClChildReceipt(to,data,logs,expected,receipt)
				return this.persistChildClassifications(reservation,child,hash,classified,storedRows,wallet,to,transaction,persistedConflicts)
			})
			const disputedKeys = rows.filter((row) => row.result === 'UNPROVEN').map((row) => row.eventKey)
			const conflictKeys = [...new Set(persistedConflicts.map((entry) => entry.eventKey.toLowerCase()))]
			const conflicts = conflictKeys.flatMap((key) => [
				{client:reservation.client,paymentKey:reservation.paymentKey,childId:reservation.childId!,eventKey:key,transaction},
				...persistedConflicts.filter((entry) => entry.eventKey.toLowerCase() === key),
			])
			const emptyKeySet = durableRows !== undefined && durableRows.length === 0
			return {...base,child:reservation.childId ? {childId:reservation.childId,indexes:childIndexes} : null,rows,
				disputedKeys,status:disputedKeys.length || !durableRows || emptyKeySet ? 'evidence_conflict' : rows.every((row) => row.result === 'PAID') ? 'proven' : 'classified',
				...(!durableRows ? {keySetReason:'key_set_unavailable' as const,reason:'durable_child_binding_unavailable'} : emptyKeySet ? {reason:'empty_child_key_set'} : {}),
				...(conflicts.length ? {conflicts} : {})}
		} catch (error) {
			const rows = failed(durableRows ?? [],'commit_failed')
			const reason = error instanceof SignerError && error.message === 'conflict_store_untrusted' ? 'conflict_store_untrusted' : 'row_commit_failed'
			return {...base,child:reservation.childId ? {childId:reservation.childId,indexes:childIndexes} : null,rows,status:'commit_failed',reason,...(!durableRows ? {keySetReason:'key_set_unavailable' as const} : {})}
		}
	}

	recordChildReceipt(reservation: ClReservation, wallet: string, nonce: number, hash: string, to: string, data: string, logs: readonly ClReceiptLog[], receipt: ClReceiptIdentity): ClRowClassification[] {
		const observation = this.recordChildReceiptOutcome(reservation,wallet,nonce,hash,to,data,logs,receipt,
			{chainId:CL_CHAIN_ID,from:wallet,to,nonce,value:'0',data,hash})
		return [...observation.rows]
	}

	/** Compatibility seam for the legacy non-guarded child observer; guarded receipts use recordChildReceipt above. */
	recordChildPayments(reservation: ClReservation, wallet: string, nonce: number, hash: string, provenKeys: readonly string[], skippedKeys: readonly string[] = [], executedData?: string,
		transaction?: ClObservedTransactionIdentity): ClRowClassification[] {
		return this.write(() => {
			const child = this.child(reservation)
			if (!child || !['signing','signed','paid','unknown','held'].includes(child.state) || child.wallet !== wallet.toLowerCase() ||
				child.nonce !== nonce || (child.hash && child.hash !== hash)) throw new SignerError(ErrorCode.UPSTREAM,'CL settlement does not match the durable child')
			const job = this.db.prepare('SELECT payload FROM jobs WHERE client=? AND payment_key=?').get(reservation.client,reservation.paymentKey)
			if (!job) throw new SignerError(ErrorCode.UPSTREAM,'CL child parent binding unavailable')
			const call = JSON.parse(String(job.payload)) as ClJobCall
			const indexes = JSON.parse(child.indexes) as number[]
			const [, amounts, keys] = decodePayment(call.data)
			if (clJobFingerprint(call) !== reservation.fingerprint || !Array.isArray(indexes) || !indexes.length ||
				new Set(indexes).size !== indexes.length || indexes.some((index) => !Number.isSafeInteger(index) || index < 0 || index >= keys.length || !call.sources[index])) {
				throw new SignerError(ErrorCode.UPSTREAM,'CL child durable obligation is malformed')
			}
			const expectedData = clChildCalldata(call.data,indexes,isGuardedClSettlement(call.data) ? call.sources.map((row) => row.beneficiary) : undefined).toLowerCase()
			const childKeys = indexes.map((index) => String(keys[index]).toLowerCase())
			const storedRows = indexes.map((index) => ({eventKey:String(keys[index]).toLowerCase(),blockNumber:call.sources[index]!.blockNumber,amount:amounts[index]}))
			const proof = new Set(provenKeys), skips = new Set(skippedKeys)
			let zeroValue = false
			try { zeroValue = transaction !== undefined && BigInt(transaction.value) === 0n } catch { zeroValue = false }
			if (!transaction || transaction.chainId !== CL_CHAIN_ID || transaction.from.toLowerCase() !== wallet.toLowerCase() ||
				transaction.to.toLowerCase() !== call.to.toLowerCase() || transaction.nonce !== nonce || transaction.hash.toLowerCase() !== hash.toLowerCase() ||
				!zeroValue || transaction.data.toLowerCase() !== executedData?.toLowerCase() ||
				!executedData || executedData.toLowerCase() !== expectedData ||
				proof.size !== provenKeys.length || skips.size !== skippedKeys.length || [...proof,...skips].some((key) => !childKeys.includes(key)) ||
				[...proof].some((key) => skips.has(key))) {
				throw new SignerError(ErrorCode.UPSTREAM,'CL settlement evidence does not belong to this durable child')
			}
			const classifications: ClRowClassification[] = childKeys.map((eventKey) => proof.has(eventKey)
				? {eventKey,result:'PAID',source:'settled'} : skips.has(eventKey)
					? {eventKey,result:'SKIPPED',source:'beneficiary_mismatch'}
					: {eventKey,result:'UNPROVEN',source:'unproven',reason:'missing_evidence'})
			return this.persistChildClassifications(reservation,child,hash,classifications,storedRows,wallet,call.to,transaction!,[],false)
		})
	}

	/** Bind an old no-child receipt to the durable owner before any evidence-based branch can terminalize its journal record. */
	legacyReceiptBinding(reservation: ClReservation, wallet: string, nonce: number, hash: string, transaction: ClObservedTransactionIdentity): boolean {
		if (reservation.childId) return false
		try {
			const owner = this.db.prepare('SELECT fingerprint,state,wallet,nonce,hash FROM requests WHERE client=? AND payment_key=?')
				.get(reservation.client,reservation.paymentKey) as {fingerprint:string;state:string;wallet:string|null;nonce:number|null;hash:string|null}|undefined
			if (!owner || owner.fingerprint !== reservation.fingerprint || !['signing','signed','paid'].includes(owner.state) ||
				owner.wallet !== wallet.toLowerCase() || owner.nonce !== nonce || (owner.hash !== null && owner.hash !== hash) ||
				this.db.prepare('SELECT 1 FROM jobs WHERE client=? AND payment_key=?').get(reservation.client,reservation.paymentKey) ||
				this.db.prepare('SELECT 1 FROM children WHERE client=? AND payment_key=?').get(reservation.client,reservation.paymentKey)) return false
			if (transaction.chainId !== CL_CHAIN_ID || transaction.from.toLowerCase() !== wallet.toLowerCase() ||
				transaction.to.toLowerCase() !== CL_WITHDRAW_TARGET.toLowerCase() || transaction.nonce !== nonce || transaction.hash.toLowerCase() !== hash.toLowerCase() ||
				BigInt(transaction.value) !== 0n || transaction.data.slice(0,10).toLowerCase() !== selector.toLowerCase() ||
				reservation.fingerprint.toLowerCase() !== keccak256(transaction.data).toLowerCase()) return false
			const {abi,name} = paymentAbi(transaction.data)
			if (name !== 'settleNodeRewards' || abi.encodeFunctionData(name,decodePayment(transaction.data)).toLowerCase() !== transaction.data.toLowerCase()) return false
			const [,amounts,keys] = decodePayment(transaction.data)
			const rows = this.db.prepare('SELECT event_key,amount FROM events WHERE client=? AND payment_key=? ORDER BY rowid')
				.all(reservation.client,reservation.paymentKey) as {event_key:string;amount:string}[]
			if (rows.length !== keys.length || new Set(rows.map((row) => row.event_key.toLowerCase())).size !== rows.length) return false
			const expected = new Map(rows.map((row) => [row.event_key.toLowerCase(),row.amount]))
			return keys.every((key:string,index:number) => expected.get(key.toLowerCase()) === amounts[index]!.toString())
		} catch { return false }
	}

	/** Persisted disputes and row commits not yet confirmed by a terminal journal are read-only obligations. */
	hasUnresolvedChildEvidence(reservation: ClReservation, hash: string): boolean {
		if (!reservation.childId) return false
		const conflictPrefix = `${reservation.client}\u0000${reservation.paymentKey}\u0000${reservation.childId}\u0000${hash.toLowerCase()}\u0000`
		if ([...this.unpersistedConflictLocks].some((key) => key.startsWith(conflictPrefix))) return true
		if (this.db.prepare("SELECT 1 FROM cl_request_rows WHERE client=? AND payment_key=? AND result='UNPROVEN' AND tx_hash=? LIMIT 1")
			.get(reservation.client,reservation.paymentKey,hash) !== undefined) return true
		if (this.db.prepare(`SELECT 1 FROM cl_request_rows r JOIN children c USING(client,payment_key)
			WHERE r.client=? AND r.payment_key=? AND c.child_id=? AND c.hash=? AND r.tx_hash=? AND r.result IN ('PAID','SKIPPED') LIMIT 1`)
			.get(reservation.client,reservation.paymentKey,reservation.childId,hash,hash) !== undefined) return true
		const store = this.readConflictStore()
		if (store.state === 'untrusted') return true
		if (store.state === 'pristine') return false
		return store.rows.some((row) =>
			(row.candidate_client === reservation.client && row.candidate_payment_key === reservation.paymentKey && row.candidate_child_id === reservation.childId && row.candidate_hash.toLowerCase() === hash.toLowerCase()) ||
			(row.prior_client === reservation.client && row.prior_payment_key === reservation.paymentKey && row.prior_child_id === reservation.childId && row.prior_hash.toLowerCase() === hash.toLowerCase()))
	}

	/** Transaction identities backing terminal row projections, for the service to suppress rows whose journal is still nonterminal. */
	jobTransactionBindings(reservation: ClReservation): { idempotencyKey: string; hash: string }[] {
		if (!this.prior(reservation)) return []
		if (!this.jobOwned(reservation.client,reservation.paymentKey)) {
			const parent = this.db.prepare('SELECT hash FROM requests WHERE client=? AND payment_key=?').get(reservation.client,reservation.paymentKey) as {hash:string|null}|undefined
			return parent?.hash ? [{idempotencyKey:reservation.paymentKey,hash:parent.hash}] : []
		}
		return (this.db.prepare("SELECT child_id,hash FROM children WHERE client=? AND payment_key=? AND state<>'split' AND hash IS NOT NULL")
			.all(reservation.client,reservation.paymentKey) as {child_id:string;hash:string}[]).map((row) => ({idempotencyKey:row.child_id,hash:row.hash}))
	}

	/** Internal source and exact child owner for a terminal row; callers must not expose these fields in either proof shape. */
	jobRowProjectionEvidence(reservation: ClReservation,eventKey: string,hash: string):
		{source:'legacy';owner:{client:string;paymentKey:string}}|{source:'observed_legacy_parent';owner:{client:string;paymentKey:string}}|
		{source:'row';rowSource:string|null;owner:{client:string;paymentKey:string;childId:string};childId:string}|{source:'missing'} {
		if (!this.prior(reservation)) return {source:'missing'}
		const local = this.db.prepare('SELECT result,source,tx_hash FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?')
			.get(reservation.client,reservation.paymentKey,eventKey) as {result:string|null;source:string|null;tx_hash:string|null}|undefined
		const legacy = this.db.prepare(`SELECT p.tx_hash AS paid_hash,s.tx_hash AS skipped_hash FROM events e
			LEFT JOIN paid_events p USING(event_key) LEFT JOIN skipped_events s USING(event_key)
			WHERE e.client=? AND e.payment_key=? AND e.event_key=?`).get(reservation.client,reservation.paymentKey,eventKey) as
			{paid_hash:string|null;skipped_hash:string|null}|undefined
		if (legacy && !(legacy.paid_hash !== null && legacy.skipped_hash !== null) &&
			((legacy.paid_hash?.toLowerCase() === hash.toLowerCase() && (!local || local.result !== 'PAID' || local.tx_hash?.toLowerCase() !== hash.toLowerCase() || local.source === 'legacy_settled')) ||
			 (legacy.skipped_hash?.toLowerCase() === hash.toLowerCase() && (!local || local.result !== 'SKIPPED' || local.tx_hash?.toLowerCase() !== hash.toLowerCase())))) {
			return {source:'legacy',owner:{client:reservation.client,paymentKey:reservation.paymentKey}}
		}
		if (!local || (local.result !== 'PAID' && local.result !== 'SKIPPED') || local.tx_hash?.toLowerCase() !== hash.toLowerCase()) return {source:'missing'}
		const job = this.db.prepare('SELECT payload FROM jobs WHERE client=? AND payment_key=?').get(reservation.client,reservation.paymentKey) as {payload:string}|undefined
		if (!job) {
			const parent = this.prior(reservation)
			const ownedEvent = this.db.prepare('SELECT 1 FROM events WHERE client=? AND payment_key=? AND lower(event_key)=? LIMIT 1')
				.get(reservation.client,reservation.paymentKey,eventKey.toLowerCase()) !== undefined
			const hasChildren = this.db.prepare('SELECT 1 FROM children WHERE client=? AND payment_key=? LIMIT 1').get(reservation.client,reservation.paymentKey) !== undefined
			const contradicted = Boolean(legacy && (legacy.skipped_hash !== null || (legacy.paid_hash !== null && legacy.paid_hash.toLowerCase() !== hash.toLowerCase())))
			if (parent?.state === 'paid' && parent.hash?.toLowerCase() === hash.toLowerCase() && ownedEvent && !hasChildren &&
				local.result === 'PAID' && local.source === 'legacy_settled' && local.tx_hash?.toLowerCase() === hash.toLowerCase() && !contradicted) {
				return {source:'observed_legacy_parent',owner:{client:reservation.client,paymentKey:reservation.paymentKey}}
			}
			return {source:'missing'}
		}
		try {
			const call = JSON.parse(job.payload) as ClJobCall
			const [, , keys] = decodePayment(call.data)
			const index = keys.findIndex((key:string) => key.toLowerCase() === eventKey.toLowerCase())
			if (index < 0) return {source:'missing'}
			const children = this.db.prepare("SELECT child_id,indexes,hash FROM children WHERE client=? AND payment_key=? AND state<>'split'")
				.all(reservation.client,reservation.paymentKey) as {child_id:string;indexes:string;hash:string|null}[]
			const owners = children.filter((child) => (JSON.parse(child.indexes) as number[]).includes(index))
			if (owners.length !== 1 || owners[0]!.hash?.toLowerCase() !== hash.toLowerCase()) return {source:'missing'}
			return {source:'row',rowSource:local.source,owner:{client:reservation.client,paymentKey:reservation.paymentKey,childId:owners[0]!.child_id},childId:owners[0]!.child_id}
		} catch { return {source:'missing'} }
	}

	/** Only original-owner legacy paid/skipped rows may bypass a new child journal binding. */
	isLegacyOwnedTerminalEvidence(reservation: ClReservation, eventKey: string, hash: string): boolean {
		if (!this.prior(reservation)) return false
		const row = this.db.prepare(`SELECT p.tx_hash AS paid_hash,s.tx_hash AS skipped_hash FROM events e
			LEFT JOIN paid_events p USING(event_key) LEFT JOIN skipped_events s USING(event_key)
			WHERE e.client=? AND e.payment_key=? AND e.event_key=?`).get(reservation.client,reservation.paymentKey,eventKey) as
			{paid_hash:string|null;skipped_hash:string|null}|undefined
		if (!row || (row.paid_hash !== null && row.skipped_hash !== null)) return false
		return row.paid_hash === hash || row.skipped_hash === hash
	}

	recordPaid(reservation: ClReservation, wallet: string, nonce: number, hash: string): void {
		this.write(() => {
			const row = reservation.childId ? undefined : this.prior(reservation)
			if (!row || (row.state !== 'signing' && row.state !== 'signed' && row.state !== 'paid') || row.wallet !== wallet.toLowerCase() || row.nonce !== nonce) {
				throw new SignerError(ErrorCode.UPSTREAM, 'CL settlement does not match its durable claim')
			}
			if (row.hash !== null && row.hash !== hash) throw new SignerError(ErrorCode.UPSTREAM,'CL legacy settlement conflicts with its durable claim hash')
			const legacyRows = this.db.prepare('SELECT e.event_key,e.block_number,e.amount,p.tx_hash AS paid_hash,s.tx_hash AS skipped_hash FROM events e LEFT JOIN paid_events p USING(event_key) LEFT JOIN skipped_events s USING(event_key) WHERE e.client=? AND e.payment_key=?')
				.all(reservation.client,reservation.paymentKey) as {event_key:string;block_number:number;amount:string;paid_hash:string|null;skipped_hash:string|null}[]
			for (const legacy of legacyRows) {
				if ((legacy.paid_hash !== null || legacy.skipped_hash !== null) &&
					(legacy.paid_hash !== hash || legacy.skipped_hash !== null)) throw new SignerError(ErrorCode.UPSTREAM,'CL observed receipt conflicts with original owner evidence')
				const prior = this.db.prepare('SELECT result,source,tx_hash FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?')
					.get(reservation.client,reservation.paymentKey,legacy.event_key) as {result:string|null;source:string|null;tx_hash:string|null}|undefined
				if (prior && prior.result !== null && (prior.result !== 'PAID' || prior.source !== 'legacy_settled' || prior.tx_hash !== hash)) {
					throw new SignerError(ErrorCode.UPSTREAM,'CL observed receipt conflicts with durable owner row evidence')
				}
				if (prior) this.db.prepare("UPDATE cl_request_rows SET result='PAID',source='legacy_settled',tx_hash=?,reason=NULL WHERE client=? AND payment_key=? AND event_key=? AND result IS NULL")
					.run(hash,reservation.client,reservation.paymentKey,legacy.event_key)
				else this.db.prepare("INSERT INTO cl_request_rows (client,payment_key,event_key,block_number,amount,result,source,tx_hash,reason) VALUES (?,?,?,?,?,'PAID','legacy_settled',?,NULL)")
					.run(reservation.client,reservation.paymentKey,legacy.event_key,legacy.block_number,legacy.amount,hash)
			}
			const rows = this.db.prepare('SELECT event_key,result,source,tx_hash FROM cl_request_rows WHERE client=? AND payment_key=?')
				.all(reservation.client,reservation.paymentKey) as { event_key: string; result: string | null; source: string | null; tx_hash: string | null }[]
			for (const item of rows) {
				if (item.result !== null && (item.result !== 'PAID' || item.source !== 'legacy_settled' || item.tx_hash !== hash)) {
					throw new SignerError(ErrorCode.UPSTREAM,'CL legacy settlement conflicts with its durable row result')
				}
				if (item.result === null) this.db.prepare("UPDATE cl_request_rows SET result='PAID',source='legacy_settled',tx_hash=?,reason=NULL WHERE client=? AND payment_key=? AND event_key=?")
					.run(hash,reservation.client,reservation.paymentKey,item.event_key)
			}
			this.db.prepare("UPDATE requests SET state='paid',hash=? WHERE client=? AND payment_key=?")
				.run(hash, reservation.client, reservation.paymentKey)
		})
	}

	recordLegacyPaidOutcome(reservation: ClReservation, wallet: string, nonce: number, hash: string, transaction: ClObservedTransactionIdentity,
		recordIdentity: ClObservationRecordIdentity = {recordId:`${CL_CHAIN_ID}:${wallet.toLowerCase()}:${nonce}`,originalHash:hash,signedByProcess:false}): ClSettlementObservation {
		const parent = {client:reservation.client,paymentKey:reservation.paymentKey,fingerprint:reservation.fingerprint}
		try {
			this.recordPaid(reservation,wallet,nonce,hash)
			const stored = this.db.prepare('SELECT event_key,result,source,tx_hash,reason FROM cl_request_rows WHERE client=? AND payment_key=? ORDER BY rowid')
				.all(reservation.client,reservation.paymentKey) as {event_key:string;result:string|null;source:string|null;tx_hash:string|null;reason:string|null}[]
			const rows: ClRowClassification[] = stored.map((row) => row.result === 'PAID'
				? {eventKey:row.event_key,result:'PAID',source:row.source === 'no_event' ? 'no_event' : 'settled'}
				: row.result === 'SKIPPED' ? {eventKey:row.event_key,result:'SKIPPED',source:'beneficiary_mismatch'}
					: {eventKey:row.event_key,result:'UNPROVEN',source:'unproven',reason:decodeClEvidenceReason(row.reason,'missing_evidence').knownStoredReason ?? decodeClEvidenceReason(row.reason,'missing_evidence').storedReason ?? 'missing_evidence'})
			const disputedKeys = rows.filter((row) => row.result === 'UNPROVEN').map((row) => row.eventKey)
			const status = disputedKeys.length || !rows.length ? 'evidence_conflict' : rows.every((row) => row.result === 'PAID') ? 'proven' : 'classified'
			return {...recordIdentity,status,parent,child:null,transaction,rows,disputedKeys,
				...(!rows.length ? {keySetReason:'key_set_unavailable' as const,reason:'key_set_unavailable'} : {})}
		} catch (error) {
			const conflict = error instanceof SignerError && /(conflicts with (original owner|durable owner row|its durable row|durable claim hash)|does not match its durable claim)/i.test(error.message)
			try {
				const keys = new Set<string>([
					...(this.db.prepare('SELECT event_key FROM events WHERE client=? AND payment_key=?').all(reservation.client,reservation.paymentKey) as {event_key:string}[]).map((row) => row.event_key),
					...(this.db.prepare('SELECT event_key FROM cl_request_rows WHERE client=? AND payment_key=?').all(reservation.client,reservation.paymentKey) as {event_key:string}[]).map((row) => row.event_key),
				])
				const disputedKeys = [...keys]
				const storedRows = new Map((this.db.prepare('SELECT event_key,result,reason FROM cl_request_rows WHERE client=? AND payment_key=?')
					.all(reservation.client,reservation.paymentKey) as {event_key:string;result:string|null;reason:string|null}[])
					.map((row) => [row.event_key,row]))
				const rows: ClRowClassification[] = disputedKeys.map((eventKey) => {
					const prior = storedRows.get(eventKey)
					const decoded = decodeClEvidenceReason(prior?.reason,undefined)
					return {eventKey,result:'UNPROVEN',source:'unproven',reason:prior?.result === 'UNPROVEN'
						? decoded.knownStoredReason ?? decoded.storedReason ?? (conflict ? 'durable_child_conflict' : 'commit_failed')
						: conflict ? 'durable_child_conflict' : 'commit_failed'}
				})
				return {...recordIdentity,status:conflict ? 'evidence_conflict' : 'commit_failed',parent,child:null,transaction,rows,disputedKeys,
					...(disputedKeys.length ? {} : {keySetReason:'key_set_unavailable' as const}),reason:conflict ? 'durable_owner_evidence_conflict' : 'row_commit_failed'}
			} catch {
				return {...recordIdentity,status:conflict ? 'evidence_conflict' : 'commit_failed',parent,child:null,transaction,rows:[],disputedKeys:[],
					keySetReason:'key_set_unavailable',reason:conflict ? 'durable_owner_evidence_conflict' : 'row_commit_failed'}
			}
		}
	}
}
