import { readClPaymentHttps, sendAuthenticatedClPayment, type ClPaymentHttps, type ClPostContext } from './clPaymentHttps'
import { request as httpRequest } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { ethers } from 'ethers'
import { gatedSignerIo, SignerStandbyRefused } from './clSignerStandbyRuntime'
import type { OfferReply } from './clSignerReplyMap'

/** Live reporter settle signature. View calls are not signed. */
const SETTLE_IFACE = new ethers.Interface([
	'function settleNodeRewards(uint256[] guardianIds, uint256[] amounts, bytes32[] eventKeys)',
])

export const VDR_CHAIN_ID = 224422 as const
const GUARDED_SETTLE_IFACE = new ethers.Interface([
	'function settleNodeRewardsGuarded(uint256[] guardianIds,uint256[] amounts,bytes32[] eventKeys,address[] expectedBeneficiaries)',
])
export const GUARDED_SETTLE_SELECTOR = GUARDED_SETTLE_IFACE.getFunction('settleNodeRewardsGuarded')!.selector.toLowerCase()
export function isGuardedSettlement(data: string): boolean { return data.slice(0,10).toLowerCase() === GUARDED_SETTLE_SELECTOR }
export function encodeGuardedSettlement(guardians: bigint[], amounts: bigint[], keys: string[], recipients: readonly string[]): string {
	assertSettleBatchShape(guardians,amounts,keys)
	if (recipients.length !== guardians.length || recipients.some((address) => ethers.getAddress(address) === ethers.ZeroAddress)) {
		throw new Error('guarded settlement needs one nonzero recipient per event')
	}
	return GUARDED_SETTLE_IFACE.encodeFunctionData('settleNodeRewardsGuarded',[guardians,amounts,keys,recipients])
}

export const SETTLE_SELECTOR = SETTLE_IFACE.getFunction('settleNodeRewards')!.selector.toLowerCase()
export const SETTLE_ENTRY_MIN = 1
export const SETTLE_ENTRY_MAX = 29

/** Strict ABI: three equal-length arrays, and only 1..29 entries. Refused before any socket write. */
export function assertSettleBatchShape(
	guardianIds: readonly bigint[],
	amounts: readonly bigint[],
	eventKeys: readonly string[]
): void {
	const count = guardianIds.length
	if (amounts.length !== count || eventKeys.length !== count) {
		throw new Error('settleNodeRewards ABI requires three arrays of equal length')
	}
	if (count < SETTLE_ENTRY_MIN || count > SETTLE_ENTRY_MAX) {
		throw new Error(`settleNodeRewards entry count must be 1..29, got ${count}`)
	}
}

export type VdrSignerConfig = {
	guardedPayment?: ClPaymentHttps
	socketPath: string
	keyArray: string
}

export type VdrSignerTx = {
	keyArray: string
	chainId: typeof VDR_CHAIN_ID
	to: string
	data: string
	value: '0'
	gasLimit: string
	idempotencyKey: string
	/** Claim ledger identity retained locally; the standard 579 RPC schema does not accept this field. */
	ticketRef?: string
	/** Local block list, checked against the source rows serialized onto the wire. */
	sourceBlocks?: number[]
	clSourceRows?: { blockNumber: number; withdrawalIndex: number }[]
}

/** Method exposed by the verified 579 wallet-signer service. */
export const SIGNER_TRANSACTION_METHOD = 'signer_sendTransaction'

export const CL_JOB_VERSION = 'cl-job-v1'
const CL_PAYMENT_STATUS_METHOD = 'signer_getClPayment'
const CL_PAYMENT_PROOF_METHOD = 'signer_getClPaymentProof'
const CL_JOB_HASH = /^0x[0-9a-f]{64}$/
const CL_JOB_PAYMENT_KEY = /^vdr-settle:0x[0-9a-f]{64}$/
const CL_JOB_PARENT_STATES = ['PENDING', 'SETTLED', 'HELD', 'UNKNOWN'] as const
const CL_JOB_PROOF_PARENT_STATES = ['PENDING', 'SETTLED', 'HELD', 'UNKNOWN', 'UNKNOWN_UNTRUSTED'] as const
const CL_JOB_ROW_STATES = ['PENDING', 'SIGNED', 'PAID', 'SKIPPED', 'HELD', 'UNKNOWN'] as const
const MAX_CL_JOB_RESPONSE_BYTES = 16 * 1024
const MAX_CL_PAYMENT_PROOF_BYTES = 15 * 1024

export type ClSourceRow = { blockNumber: number; withdrawalIndex: number; beneficiary: string }
export type ClJobIdentity = { paymentKey: string; requestFingerprint: string }
export type ClJobPayment = {
	keyArray: string
	chainId: typeof VDR_CHAIN_ID
	to: string
	data: string
	value: '0'
	idempotencyKey: string
	clSourceRows: ClSourceRow[]
}
export type ClJobObservation = {
	status: typeof CL_JOB_PARENT_STATES[number]
	settlementSelector?: string
	rows: Array<{ eventKey: string; status: typeof CL_JOB_ROW_STATES[number]; txHash?: string }>
}
export type ClPaymentProofRow = {
	eventKey: string
	status: typeof CL_JOB_ROW_STATES[number]
	txHash?: string
	reason?: 'reverted' | 'cancelled'
}
export type ClPaymentProof = {
	status: typeof CL_JOB_PROOF_PARENT_STATES[number]
	settlementSelector: string
	rows: ClPaymentProofRow[]
	failures: string[]
	cancelledFailures: string[]
	lastFailure?: { hash?: string; reason: string; at: number }
	/** Required of the guarded proof (protocol 55): a proof without this field lacks the gas-limit capability and is refused at once. */
	gasLimitRefusals: ClGasLimitRefusalGroup[]
}

/** One settlement group the signer refused for its gas limit (protocol 54): the listed held rows, in order. */
export type ClGasLimitRefusalGroup = { code: number; reason: 'gas_limit_exceeded'; eventKeys: string[] }

/** The gas-limit refusal group of a settlement proof, under its protocol name (protocol 56). */
export type ClPaymentProofGasLimitRefusal = ClGasLimitRefusalGroup

export type ClPaymentProofFailureCategory = 'version_mismatch' | 'fingerprint_mismatch'

/** Structural proof failures carry a stable category; the standby policy decides the action for either category. */
export class ClPaymentProofStructureError extends Error {
	readonly proofCategory: ClPaymentProofFailureCategory
	constructor(proofCategory: ClPaymentProofFailureCategory) {
		super(`CL payment proof ${proofCategory}`)
		this.name = 'ClPaymentProofStructureError'
		this.proofCategory = proofCategory
	}
}

export function buildClJobPayment(input: {
	keyArray: string; to: string; guardianIds: bigint[]; amounts: bigint[]; eventKeys: string[]; clSourceRows: ClSourceRow[]
}): ClJobPayment {
	const data = encodeGuardedSettlement(input.guardianIds,input.amounts,input.eventKeys,input.clSourceRows.map((row) => row.beneficiary))
	if (input.clSourceRows.length !== input.eventKeys.length) throw new Error('one source row is required per CL event')
	return {
		keyArray: input.keyArray,
		chainId: VDR_CHAIN_ID,
		to: ethers.getAddress(input.to),
		data,
		value: '0',
		idempotencyKey: `vdr-settle:${ethers.keccak256(data)}`,
		clSourceRows: input.clSourceRows.map(({ blockNumber, withdrawalIndex, beneficiary }) => {
			const address = ethers.getAddress(beneficiary)
			if (address === ethers.ZeroAddress) throw new Error('CL source beneficiary is required')
			return { blockNumber, withdrawalIndex, beneficiary: address }
		}),
	}
}

export function clJobIdentity(payment: ClJobPayment): ClJobIdentity {
	const request = [
		CL_JOB_VERSION, payment.keyArray, payment.chainId, ethers.getAddress(payment.to).toLowerCase(),
		payment.data.toLowerCase(), payment.value, payment.clSourceRows.map((row) => [row.blockNumber, row.withdrawalIndex, ethers.getAddress(row.beneficiary).toLowerCase()]),
	]
	return { paymentKey: payment.idempotencyKey, requestFingerprint: ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(request))) }
}

function hasFields(value: unknown, fields: string): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join() === fields
}

function clJobResult(raw: string, id: string, identity: ClJobIdentity, structuredProofMismatch = false): Record<string, unknown> {
	const reply: unknown = JSON.parse(raw)
	if (!hasFields(reply, 'id,jsonrpc,result') || reply.jsonrpc !== '2.0' || reply.id !== id ||
		!reply.result || typeof reply.result !== 'object' || Array.isArray(reply.result)) throw new Error('uncorrelated CL job reply')
	const result = reply.result as Record<string, unknown>
	if (result.admissionVersion !== CL_JOB_VERSION) {
		if (structuredProofMismatch) throw new ClPaymentProofStructureError('version_mismatch')
		throw new Error('CL job identity mismatch')
	}
	if (result.paymentKey !== identity.paymentKey) throw new Error('CL job identity mismatch')
	if (result.requestFingerprint !== identity.requestFingerprint) {
		if (structuredProofMismatch) throw new ClPaymentProofStructureError('fingerprint_mismatch')
		throw new Error('CL job identity mismatch')
	}
	return result
}

/** The lane a signer offer belongs to. Both lanes read the signer's errors through the same table. */
export type SignerLane = 'withdraw' | 'settlement'

/**
 * The class of one signer answer. Busy answers wait without counting. Counted answers are signer faults that count toward standby.
 * At-once answers stand by at once. Lane answers refuse one lane's batch. Return answers send the rows back to the queue. Generation
 * conflict is retried once under a new id. Status rows use the same names for the wait, book, resend and skip classes.
 */
export type SignerReplyCategory =
	| 'accepted'
	| 'gas'
	| 'wait'
	| 'book'
	| 'resend'
	| 'resend_counted'
	| 'skip_alert'
	| 'busy'
	| 'counted'
	| 'signer_at_once'
	| 'lane_at_once'
	| 'line_evidence'
	| 'return_rows'
	| 'generation_retry'
	| 'restructure'

export type SignerErrorClass = { category: SignerReplyCategory; code: number; message: string; reason: unknown }

const SIGNER_QUEUE_FULL = -32012
const SIGNER_RATE_LIMIT = -32004
const SIGNER_LOCKED = -32001
const SIGNER_GENERATION_CONFLICT = -32002
const SIGNER_POLICY_DENIED = -32003
const SIGNER_METHOD_NOT_FOUND = -32601
/**
 * GAS_PRICE_TOO_HIGH (errors.ts): the gas price is above the policy cap and nothing was signed. It is the gas class, not a counted fault:
 * the daemon raises the gas standby signal and keeps the record as it is.
 */
const SIGNER_GAS_PRICE = -32006
const SIGNER_COUNTED_CODES: ReadonlySet<number> = new Set([-32011, -32603, -32010, -32005])
/** Status requests: the same counted codes, without the intake-only generation conflict. */
const STATUS_COUNTED_CODES: ReadonlySet<number> = new Set([SIGNER_LOCKED, SIGNER_GENERATION_CONFLICT, -32011, -32603, -32010, -32005])
const SIGNER_DETERMINISTIC_CODES: ReadonlySet<number> = new Set([-32602, -32700, -32600])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value)
}

function signerErrorCategory(code: number, reason: unknown, retried: boolean): SignerReplyCategory {
	if (code === SIGNER_QUEUE_FULL || code === SIGNER_RATE_LIMIT) return 'busy'
	if (code === SIGNER_LOCKED) return 'counted'
	if (code === SIGNER_GENERATION_CONFLICT) return retried ? 'counted' : 'generation_retry'
	if (code === SIGNER_GAS_PRICE) return 'gas'
	if (SIGNER_COUNTED_CODES.has(code)) return 'counted'
	if (code === SIGNER_METHOD_NOT_FOUND) return 'signer_at_once'
	if (code === SIGNER_POLICY_DENIED) {
		if (reason === undefined) return 'lane_at_once'
		if (reason === 'stop') return 'counted'
		if (reason === 'line') return 'line_evidence'
		if (reason === 'route' || reason === 'policy') return 'lane_at_once'
		if (reason === 'key_conflict' || reason === 'format') return 'return_rows'
		// A multi-row batch over the gas limit. The batch is cut smaller; the line does not stand by and nothing is counted.
		if (reason === 'gas_limit_exceeded') return 'restructure'
		return 'signer_at_once'
	}
	if (SIGNER_DETERMINISTIC_CODES.has(code)) return 'return_rows'
	return 'signer_at_once'
}

/** Classifies one signer error answer. Both lanes read the same table: the rate limit is busy on both, and every code the table does not list stands by at once. */
export function classifySignerError(code: number, message: string, data: unknown, retried = false): SignerErrorClass {
	const reason = isPlainRecord(data) ? data.reason : undefined
	return { category: signerErrorCategory(code, reason, retried), code, message, reason }
}

/**
 * Classifies one status request the signer refused. Busy answers wait; a lane refusal refuses one lane's batch; a counted code counts;
 * every other answer, including key_conflict and format, is a signer fault at once. A status request never returns rows.
 */
export function classifyStatusRequestError(code: number, message: string, data: unknown): SignerErrorClass {
	const reason = isPlainRecord(data) ? data.reason : undefined
	let category: SignerReplyCategory
	if (code === SIGNER_QUEUE_FULL || code === SIGNER_RATE_LIMIT) category = 'busy'
	else if (code === SIGNER_POLICY_DENIED) {
		if (reason === undefined || reason === 'route' || reason === 'policy') category = 'lane_at_once'
		else if (reason === 'line') category = 'line_evidence'
		else if (reason === 'stop') category = 'counted'
		else category = 'signer_at_once'
	} else if (code === SIGNER_GAS_PRICE) category = 'gas'
	else if (STATUS_COUNTED_CODES.has(code)) category = 'counted'
	else category = 'signer_at_once'
	return { category, code, message, reason }
}

/** The class of a failure seen by a signer lane. A signer answer keeps its class; any other failure (transport, an uncorrelated reply) counts. */
export function signerFaultCategory(error: unknown): SignerReplyCategory {
	return error instanceof ClSignerReplyError ? error.category : 'counted'
}

/** The settlement lane keeps the signer's error body: the class, the code, the data reason and the message. */
export class ClSignerReplyError extends Error {
	readonly category: SignerReplyCategory
	readonly code: number
	readonly reason: unknown
	readonly signerMessage: string
	constructor(cls: SignerErrorClass) {
		super(`signer refused the CL job: ${cls.category} code=${cls.code}`)
		this.name = 'ClSignerReplyError'
		this.category = cls.category
		this.code = cls.code
		this.reason = cls.reason
		this.signerMessage = cls.message
	}
}

/** A correlated JSON-RPC error answer: its code, message and data. Any other reply is null, and is read as a parse or correlation failure. */
function correlatedErrorBody(raw: string, id: string): { code: number; message: string; data: unknown } | null {
	let reply: unknown
	try {
		reply = JSON.parse(raw)
	} catch {
		return null
	}
	if (!isPlainRecord(reply) || reply.jsonrpc !== '2.0' || reply.id !== id || !Object.hasOwn(reply, 'error') || Object.hasOwn(reply, 'result')) return null
	const error = reply.error
	const code = isPlainRecord(error) ? error.code : undefined
	if (!isPlainRecord(error) || typeof code !== 'number' || !Number.isInteger(code)) return null
	return { code, message: typeof error.message === 'string' ? error.message : '', data: error.data }
}

/** The class of a correlated status error answer, or null for any other reply. Status reads use their own table. */
export function statusErrorClass(raw: string, id: string): SignerErrorClass | null {
	const body = correlatedErrorBody(raw, id)
	return body ? classifyStatusRequestError(body.code, body.message, body.data) : null
}

/** The class of one settlement row. Pending and signed rows wait, and so does an unknown row (the signer is still signing it). A held row
 * is a fault of this signer line: the line stands by, and the row is not resent. The one exception is a displaced
 * transaction (cancelled): the same key and content are resent. */
export type SettlementHoldReason = 'reverted' | 'cancelled'
export type SettlementRowInput = { eventKey?: string; status: 'PENDING' | 'SIGNED' | 'PAID' | 'SKIPPED' | 'HELD' | 'UNKNOWN'; reason?: SettlementHoldReason }

/**
 * The input of the settlement classes. It carries the fields the wire parser reads today, and the fields the proof method adds
 * (the hold reason, lastFailure, UNKNOWN_UNTRUSTED and the proof that cannot be established). The parser sets the proof fields only when the
 * signer answers the proof method. The classes are the same whichever source sets them.
 */
export type SettlementStatusInput = {
	status: 'PENDING' | 'SETTLED' | 'HELD' | 'UNKNOWN' | 'UNKNOWN_UNTRUSTED'
	reason?: SettlementHoldReason
	lastFailure?: unknown
	proofUnavailable?: boolean
	rows: readonly SettlementRowInput[]
}

export function classifySettlementRow(row: SettlementRowInput): SignerReplyCategory {
	switch (row.status) {
		case 'PENDING':
		case 'SIGNED':
		case 'UNKNOWN':
			return 'wait'
		case 'PAID':
			return 'book'
		case 'SKIPPED':
			return 'skip_alert'
		case 'HELD':
			if (row.reason === 'cancelled') return 'resend'
			return 'lane_at_once'
		default:
			return 'signer_at_once'
	}
}

/**
 * The class of a settlement job. A last failure, or an untrusted log, is a signer fault at once. A proof that cannot establish the payment
 * refuses the line. An unknown job with no rows has no record: it is offered again under the same key. An unknown job that names rows waits.
 */
export function classifySettlementObservation(observation: SettlementStatusInput): SignerReplyCategory {
	if (observation.status === 'UNKNOWN_UNTRUSTED' || observation.lastFailure !== undefined) return 'signer_at_once'
	if (observation.proofUnavailable === true) return 'lane_at_once'
	if (observation.rows.length > 0 && observation.rows.every((row) => row.status === 'PAID' || row.status === 'SKIPPED')) {
		return observation.rows.some((row) => row.status === 'SKIPPED') ? 'skip_alert' : 'book'
	}
	switch (observation.status) {
		case 'PENDING':
			return 'wait'
		case 'SETTLED':
			return 'book'
		case 'HELD':
			return classifySettlementRow({ status: 'HELD', reason: observation.reason })
		case 'UNKNOWN':
			return observation.rows.length === 0 ? 'resend' : 'wait'
		default:
			return 'signer_at_once'
	}
}

/** Per-process memory of offers that have left for the signer (never persisted). Set just before each POST, so a lost answer still counts as sent. */
const offersLeftInMemory = new Set<string>()

export function markOfferLeaving(lane: SignerLane, key: string): void {
	offersLeftInMemory.add(lane + ':' + key)
}

export function offerMarkedLeaving(lane: SignerLane, key: string): boolean {
	return offersLeftInMemory.has(lane + ':' + key)
}

/** Sends one signed offer body and returns the raw answer. `beforePost` is called once the request is about to leave. */
export type ClOfferSend = (body: Buffer, beforePost: (ctx?: ClPostContext) => void, signal?: AbortSignal) => Promise<string>
export type ClOfferReply = { raw: string; id: string; retried: boolean }

function isGenerationConflict(raw: string, id: string): boolean {
	let reply: unknown
	try {
		reply = JSON.parse(raw)
	} catch {
		return false
	}
	if (!isPlainRecord(reply) || reply.jsonrpc !== '2.0' || reply.id !== id || Object.hasOwn(reply, 'result')) return false
	const error = reply.error
	return isPlainRecord(error) && error.code === SIGNER_GENERATION_CONFLICT
}

/**
 * Posts one offer. A generation conflict (-32002) is retried once under a new id: the body is rebuilt with the new id, and the business key is
 * unchanged. A second conflict is returned as it is, and the caller classes it as counted.
 */
export async function postClOffer(send: ClOfferSend, lane: SignerLane, key: string, body: (id: string) => Buffer, onLeave?: (ctx?: ClPostContext) => void, signal?: AbortSignal): Promise<ClOfferReply> {
	const beforePost = (ctx?: ClPostContext): void => {
		onLeave?.(ctx)
		markOfferLeaving(lane, key)
	}
	const firstId = randomUUID()
	if (signal?.aborted) throw new Error('CL signer request aborted')
	const first = await send(body(firstId), beforePost, signal)
	if (!isGenerationConflict(first, firstId)) return { raw: first, id: firstId, retried: false }
	const retryId = randomUUID()
	// The first offer has left: a second attempt refused by the standby gate leaves the result unknown, never not-sent.
	if (signal?.aborted) throw new SignerOutcomeUnknownError('generation retry cancelled after the first offer left')
	const second = await send(body(retryId), beforePost, signal).catch((error: unknown) => {
		if (error instanceof SignerStandbyRefused) throw new SignerOutcomeUnknownError('generation retry refused in standby after the first offer left')
		throw error
	})
	return { raw: second, id: retryId, retried: true }
}

export function parseClJobAcceptance(raw: string, id: string, identity: ClJobIdentity, retried = false): void {
	const refused = correlatedErrorBody(raw, id)
	if (refused) throw new ClSignerReplyError(classifySignerError(refused.code, refused.message, refused.data, retried))
	const result = clJobResult(raw, id, identity)
	if (!hasFields(result, 'admissionVersion,paymentKey,requestFingerprint,status') || result.status !== 'ACCEPTED') {
		throw new Error('invalid CL job acceptance')
	}
}

export function parseClJobObservation(raw: string, id: string, identity: ClJobIdentity, expectedKeys: readonly string[]): ClJobObservation {
	// A status error keeps the signer's error body: the reader classes it by the status table, and never reads it as rows.
	const refused = statusErrorClass(raw, id)
	if (refused) throw new ClSignerReplyError(refused)
	const result = clJobResult(raw, id, identity)
	// A selector with another value is a signer that does not know this request: it stands by at once, as a missing selector does.
	if (Object.hasOwn(result, 'settlementSelector') && result.settlementSelector !== GUARDED_SETTLE_SELECTOR) throw guardedCapabilityUnavailable()
	const status = result.status as ClJobObservation['status']
	const guarded = hasFields(result,'admissionVersion,paymentKey,requestFingerprint,rows,settlementSelector,status') &&
		result.settlementSelector === GUARDED_SETTLE_SELECTOR
	if ((!guarded && !hasFields(result, 'admissionVersion,paymentKey,requestFingerprint,rows,status')) ||
		!CL_JOB_PARENT_STATES.includes(status) || !Array.isArray(result.rows)) throw new Error('invalid CL job status')
	const capability = guarded ? { settlementSelector: GUARDED_SETTLE_SELECTOR } : {}
	if (status === 'UNKNOWN' && result.rows.length === 0) return { status, rows: [], ...capability }
	if (result.rows.length !== expectedKeys.length) throw new Error('incomplete CL job event coverage')
	const remaining = new Set(expectedKeys)
	const rows = result.rows.map((row: unknown): ClJobObservation['rows'][number] => {
		if (!hasFields(row, 'eventKey,status') && !hasFields(row, 'eventKey,status,txHash')) throw new Error('invalid CL job event')
		const eventStatus = row.status as ClJobObservation['rows'][number]['status']
		if (typeof row.eventKey !== 'string' || !remaining.delete(row.eventKey) || !CL_JOB_ROW_STATES.includes(eventStatus)) {
			throw new Error('unrecognized CL job event')
		}
		const txHash = row.txHash
		if (txHash !== undefined && (typeof txHash !== 'string' || !CL_JOB_HASH.test(txHash) || txHash === ethers.ZeroHash)) {
			throw new Error('invalid CL job transaction hash')
		}
		if ((eventStatus === 'PAID' || eventStatus === 'SIGNED' || eventStatus === 'SKIPPED') && txHash === undefined) throw new Error('CL job event is missing its transaction hash')
		return txHash === undefined ? { eventKey: row.eventKey, status: eventStatus } : { eventKey: row.eventKey, status: eventStatus, txHash }
	})
	if (status === 'SETTLED' && rows.some((row) => row.status !== 'PAID')) throw new Error('settled CL job has unresolved events')
	return { status, rows, ...capability }
}

/**
 * The guarded settlement capability of a status read. A signer whose status carries no guarded selector is another version: it does not know
 * this request, so the lane stands by at once, as the table gives an unknown request. The error carries that class, not a plain failure.
 */
function isProofHash(value: unknown): value is string {
	return typeof value === 'string' && CL_JOB_HASH.test(value) && value !== ethers.ZeroHash
}

/**
 * The gas-limit refusal groups of a settlement proof (protocol 55): each group is the policy refusal with its reason, listing held rows
 * that carry no transaction hash, each row once, in order. Any other shape refuses the whole proof.
 */
function parseGasLimitRefusalGroups(value: unknown, rows: readonly ClPaymentProofRow[], wanted: ReadonlySet<string>): ClGasLimitRefusalGroup[] {
	if (!Array.isArray(value)) throw new Error('invalid CL payment proof gas-limit refusals')
	const byKey = new Map(rows.map((row) => [row.eventKey, row] as const))
	const grouped = new Set<string>()
	return value.map((rawGroup: unknown): ClGasLimitRefusalGroup => {
		if (!hasFields(rawGroup, 'code,eventKeys,reason') || rawGroup.code !== SIGNER_POLICY_DENIED || rawGroup.reason !== 'gas_limit_exceeded' ||
			!Array.isArray(rawGroup.eventKeys) || rawGroup.eventKeys.length < 1) throw new Error('invalid CL payment proof gas-limit refusal')
		const eventKeys = rawGroup.eventKeys.map((key: unknown) => {
			const row = typeof key === 'string' ? byKey.get(key) : undefined
			if (typeof key !== 'string' || !wanted.has(key) || grouped.has(key) || row?.status !== 'HELD' || row.txHash !== undefined) {
				throw new Error('foreign, duplicate, or non-held CL payment proof gas-limit refusal row')
			}
			grouped.add(key)
			return key
		})
		return { code: SIGNER_POLICY_DENIED, reason: 'gas_limit_exceeded', eventKeys }
	})
}

/** Parse the dedicated proof response. Unlike the legacy status parser, every field is an explicit allowlist. */
export function parseClPaymentProof(raw: string, id: string, identity: ClJobIdentity, expectedKeys: readonly string[]): ClPaymentProof {
	const refused = statusErrorClass(raw, id)
	if (refused) throw new ClSignerReplyError(refused)
	const result = clJobResult(raw, id, identity, true)
	const selector = result.settlementSelector
	if (selector !== GUARDED_SETTLE_SELECTOR) throw guardedCapabilityUnavailable()
	// The gas-limit field is the capability itself: a proof without it comes from a signer that cannot report a gas-limit refusal, so it is refused at once.
	if (!Object.hasOwn(result, 'gasLimitRefusals')) throw guardedCapabilityUnavailable()
	// hasFields compares the sorted key set, so the allowlist is sorted as well.
	const allowed = ['admissionVersion', 'cancelledFailures', 'failures', 'gasLimitRefusals', 'paymentKey', 'requestFingerprint', 'rows', 'settlementSelector', 'status',
		...(Object.hasOwn(result, 'lastFailure') ? ['lastFailure'] : [])].sort().join()
	if (!hasFields(result, allowed) || !Array.isArray(result.rows) ||
		!CL_JOB_PROOF_PARENT_STATES.includes(result.status as typeof CL_JOB_PROOF_PARENT_STATES[number]) ||
		!Array.isArray(result.failures) || !Array.isArray(result.cancelledFailures)) throw new Error('invalid CL payment proof')
	if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_CL_PAYMENT_PROOF_BYTES) throw new Error('oversized CL payment proof')
	const wanted = new Set<string>()
	for (const key of expectedKeys) {
		if (typeof key !== 'string' || !CL_JOB_HASH.test(key) || key === ethers.ZeroHash || wanted.has(key)) throw new Error('invalid expected CL payment proof keys')
		wanted.add(key)
	}
	if (result.failures.length > 10) throw new Error('too many CL payment proof failure hashes')
	const failures = result.failures.map((hash: unknown) => {
		if (!isProofHash(hash)) throw new Error('invalid CL payment proof failure hash')
		return hash
	})
	if (new Set(failures).size !== failures.length) throw new Error('duplicate CL payment proof failure hash')
	const cancelledFailures = result.cancelledFailures.map((hash: unknown) => {
		if (!isProofHash(hash) || !failures.includes(hash)) throw new Error('invalid CL payment proof cancelled failure hash')
		return hash
	})
	if (new Set(cancelledFailures).size !== cancelledFailures.length) throw new Error('duplicate CL payment proof cancelled failure hash')
	let lastFailure: ClPaymentProof['lastFailure']
	if (Object.hasOwn(result, 'lastFailure')) {
		const rawFailure = result.lastFailure
		if (!rawFailure || typeof rawFailure !== 'object' || Array.isArray(rawFailure)) throw new Error('invalid CL payment proof last failure')
		const failure = rawFailure as Record<string, unknown>
		if (!['at,reason', 'at,hash,reason'].includes(Object.keys(failure).sort().join(',')) ||
			typeof failure.reason !== 'string' || failure.reason.length < 1 || failure.reason.length > 200 ||
			!Number.isSafeInteger(failure.at) || (failure.at as number) < 0 ||
			(failure.hash !== undefined && !isProofHash(failure.hash))) throw new Error('invalid CL payment proof last failure')
		lastFailure = { ...(failure.hash !== undefined ? { hash: failure.hash as string } : {}), reason: failure.reason, at: failure.at as number }
	}
	const remaining = new Set(wanted)
	const seen = new Set<string>()
	const rows: ClPaymentProofRow[] = result.rows.map((rawRow: unknown) => {
		if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)) throw new Error('invalid CL payment proof row')
		const row = rawRow as Record<string, unknown>
		if (!hasFields(row, 'eventKey,status') && !hasFields(row, 'eventKey,status,txHash') &&
			!hasFields(row, 'eventKey,reason,status') && !hasFields(row, 'eventKey,reason,status,txHash')) throw new Error('invalid CL payment proof row fields')
		if (typeof row.eventKey !== 'string' || !wanted.has(row.eventKey) || seen.has(row.eventKey) ||
			!CL_JOB_ROW_STATES.includes(row.status as typeof CL_JOB_ROW_STATES[number])) throw new Error('foreign, duplicate, or invalid CL payment proof row')
		seen.add(row.eventKey)
		remaining.delete(row.eventKey)
		const status = row.status as ClPaymentProofRow['status']
		const txHash = row.txHash
		const reason = row.reason
		if (txHash !== undefined && !isProofHash(txHash)) throw new Error('invalid CL payment proof transaction hash')
		if ((status === 'PAID' || status === 'SKIPPED') && txHash === undefined) throw new Error('CL payment proof row is missing its transaction hash')
		if (reason !== undefined && (status !== 'HELD' || !txHash || (reason !== 'reverted' && reason !== 'cancelled'))) throw new Error('invalid CL payment proof row reason')
		if (status === 'HELD' && txHash !== undefined && reason === undefined) throw new Error('held CL payment proof row is missing its failure reason')
		if ((status === 'UNKNOWN' || status === 'PENDING') && (txHash !== undefined || reason !== undefined)) throw new Error('optimistic credentials on a nonterminal CL payment proof row')
		return { eventKey: row.eventKey, status, ...(txHash !== undefined ? { txHash: txHash as string } : {}),
			...(reason !== undefined ? { reason: reason as 'reverted' | 'cancelled' } : {}) }
	})
	const parentStatus = result.status as ClPaymentProof['status']
	const terminalRows = rows.length > 0 && rows.every((row) => row.status === 'PAID' || row.status === 'SKIPPED')
	if (lastFailure && (parentStatus === 'SETTLED' || terminalRows)) throw new Error('terminal CL payment proof carries lastFailure')
	const emptyUnknown = parentStatus === 'UNKNOWN' && rows.length === 0
	if (rows.length === 0 && !emptyUnknown) throw new Error('empty CL payment proof is not completion evidence')
	if (remaining.size !== 0 && !emptyUnknown) throw new Error('incomplete CL payment proof row coverage')
	if (parentStatus === 'SETTLED' && !rows.every((row) => row.status === 'PAID' || row.status === 'SKIPPED')) throw new Error('settled CL payment proof has unresolved rows')
	if (parentStatus === 'UNKNOWN_UNTRUSTED' && rows.some((row) => row.status !== 'UNKNOWN' || row.txHash !== undefined || row.reason !== undefined)) {
		throw new Error('untrusted CL payment proof carries optimistic row evidence')
	}
	const gasLimitRefusals = parseGasLimitRefusalGroups(result.gasLimitRefusals, rows, wanted)
	// A terminal or untrusted parent has no gas-limit refusal to shrink: a listed group there is a contradiction and refuses the proof.
	if ((parentStatus === 'SETTLED' || parentStatus === 'UNKNOWN_UNTRUSTED') && gasLimitRefusals.length > 0) {
		throw new Error('terminal or untrusted CL payment proof cannot carry gas-limit refusals')
	}
	return { status: parentStatus, settlementSelector: GUARDED_SETTLE_SELECTOR, rows, failures, cancelledFailures, ...(lastFailure ? { lastFailure } : {}),
		gasLimitRefusals }
}

export function requireGuardedSettlement(observed: { settlementSelector?: string }): void {
	if (observed.settlementSelector !== GUARDED_SETTLE_SELECTOR) throw guardedCapabilityUnavailable()
}

/** The refusal for a status without the guarded settlement capability. The signer does not know this request, so the lane stands by at once. */
function guardedCapabilityUnavailable(): ClSignerReplyError {
	return new ClSignerReplyError({ category: 'signer_at_once', code: SIGNER_METHOD_NOT_FOUND, message: 'guarded CL settlement capability unavailable', reason: undefined })
}

/** Bounded Unix HTTP. A transport error never authorizes another initial offer. */
export function callClJobRpc<T>(socketPath: string, method: string, params: object, parse: (raw: string, id: string) => T, timeoutMs: number, maxResponseBytes = MAX_CL_JOB_RESPONSE_BYTES): Promise<T> {
	if (!path.isAbsolute(socketPath)) return Promise.reject(new Error('CL job socket is not an absolute path'))
	const id = randomUUID()
	const body = JSON.stringify({ jsonrpc: '2.0', id, method, params })
	return new Promise((resolve, reject) => {
		const req = httpRequest({
			socketPath, path: '/rpc', method: 'POST', agent: false,
			headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
		}, (res) => {
			if (res.statusCode !== 200) { fail(new Error('CL job HTTP response unavailable')); res.destroy(); return }
			const chunks: Buffer[] = []
			let length = 0
			res.on('data', (chunk: Buffer) => {
				length += chunk.length
				if (length > maxResponseBytes) { fail(new Error('oversized CL job response')); res.destroy(); return }
				chunks.push(chunk)
			})
			res.once('aborted', () => fail(new Error('incomplete CL job response')))
			res.once('error', fail)
			res.once('end', () => {
				clearTimeout(deadline)
				try {
					if (!res.complete) throw new Error('incomplete CL job response')
					resolve(parse(Buffer.concat(chunks).toString('utf8'), id))
				} catch (error) {
					reject(error)
				}
			})
		})
		const fail = (error: Error) => { clearTimeout(deadline); reject(error) }
		const deadline = setTimeout(() => req.destroy(new Error('CL job RPC timed out')), timeoutMs)
		req.once('error', fail)
		req.end(body)
	})
}

/** The signer's answer to signer_sealClAttempt. The instance and the max nonce rowid are the ledger identity the seal was taken against. */
export type ClAttemptSealAnswer = { outcome: 'accepted' | 'sealed' | 'unknown'; instanceId: string; maxNonceRowid: number | null }
/** The signer identity seen at startup (or the last correlated seal). A seal from another instance, or a lower rowid, means wait. */
export type ClSealBaseline = { instanceId: string; maxNonceRowid: number | null }

const SEAL_REPLY_FIELDS = 'instanceId,maxNonceRowid,outcome'
const SEAL_INSTANCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** Strict parse of one correlated seal reply. Any other shape throws, and the caller waits. */
export function parseClAttemptSeal(raw: string, id: string): ClAttemptSealAnswer {
	const reply: unknown = JSON.parse(raw)
	if (!isPlainRecord(reply) || reply.jsonrpc !== '2.0' || reply.id !== id || Object.hasOwn(reply, 'error') || !isPlainRecord(reply.result)) {
		throw new Error('seal reply is not a correlated result')
	}
	const result = reply.result
	if (Object.keys(result).sort().join(',') !== SEAL_REPLY_FIELDS) throw new Error('seal reply fields are not the signer seal')
	if (result.outcome !== 'accepted' && result.outcome !== 'sealed' && result.outcome !== 'unknown') throw new Error('seal outcome is unknown')
	if (typeof result.instanceId !== 'string' || !SEAL_INSTANCE_ID.test(result.instanceId)) throw new Error('seal instance is malformed')
	const rowid = result.maxNonceRowid
	if (rowid !== null && (typeof rowid !== 'number' || !Number.isSafeInteger(rowid) || rowid < 0)) throw new Error('seal rowid is malformed')
	return { outcome: result.outcome, instanceId: result.instanceId, maxNonceRowid: rowid }
}

/** The seal call over the trusted Unix channel. A rejection (timeout, refusal, malformed reply) means unknown: the caller keeps waiting. */
export function sealClAttempt(socketPath: string, params: { paymentKey: string; requestFingerprint: string; generation: string; eventKeys: string[]; attempts: { nonce: string; signedAt: number; generation: string }[] }): Promise<ClAttemptSealAnswer> {
	return callClJobRpc(socketPath, 'signer_sealClAttempt', params, parseClAttemptSeal, 2_000)
}

/** True when a seal answer agrees with the baseline: same instance, and the rowid has not gone backwards. */
export function sealAnswerAgrees(baseline: ClSealBaseline, answer: ClAttemptSealAnswer): boolean {
	if (answer.instanceId !== baseline.instanceId) return false
	if (baseline.maxNonceRowid === null) return true
	return answer.maxNonceRowid !== null && answer.maxNonceRowid >= baseline.maxNonceRowid
}

/**
 * The six proofs before a settlement key may be sent again. Each field is one proof; any failing one adds a fixed reason code and the key waits.
 * An empty list means every proof holds. The reasons carry no key, address, nonce or raw error.
 */
export type ClSealWaitInput = {
	/** The intent record is present, complete and verified. */
	intentVerified: boolean
	/** Every recorded attempt carries its nonce, generation and digest. */
	attemptsComplete: boolean
	/** The key was not sent before the seal switch was on. */
	sentBeforeSwitch: boolean
	/** No unsealed attempt is left over from a prior process. */
	priorProcessUnsealed: boolean
	/** A signer instance baseline was read at startup; null means none. */
	baseline: ClSealBaseline | null
	/** No event key of this key is still unresolved under another payment key. */
	eventKeyUnresolvedElsewhere: boolean
}
export function clSealWaitReasons(input: ClSealWaitInput): string[] {
	const reasons: string[] = []
	if (!input.intentVerified) reasons.push('intent_unverified')
	if (!input.attemptsComplete) reasons.push('attempt_incomplete')
	if (input.sentBeforeSwitch) reasons.push('sent_before_switch')
	if (input.priorProcessUnsealed) reasons.push('prior_unsealed')
	if (input.baseline === null) reasons.push('no_signer_baseline')
	if (input.eventKeyUnresolvedElsewhere) reasons.push('cross_key_unresolved')
	return reasons
}

export async function sendClJobPayment(config: VdrSignerConfig, payment: ClJobPayment, standby: () => boolean, onLeave?: () => void, signal?: AbortSignal): Promise<void> {
	const guarded = config.guardedPayment
	if (!guarded || !isGuardedSettlement(payment.data)) throw new Error('authenticated guarded CL payment is unavailable')
	// Every non-probe offer leaves through the gate: in a signer fault standby it is refused before the request is written.
	const io = gatedSignerIo((body, beforePost, requestSignal) => sendAuthenticatedClPayment(guarded, body, beforePost, requestSignal), standby)
	await sendClJobPaymentVia(io.send, payment, onLeave, signal)
}

/**
 * The probe port of the settlement route: exempt from the standby gate, used only by the standby driver's probes.
 * attemptSeal (off by default) passes the probe's abort signal through to the POST, so a cancelled probe is not sent. Off, the call is the baseline call.
 */
export function settlementProbeSend(config: VdrSignerConfig, standby: () => boolean, attemptSeal = false): ClOfferSend {
	const guarded = config.guardedPayment
	if (!guarded) throw new Error('authenticated guarded CL payment is unavailable')
	return gatedSignerIo((body, beforePost, signal) => sendAuthenticatedClPayment(guarded, body, beforePost, attemptSeal ? signal : undefined), standby).probe
}

/**
 * One probe POST of a settlement offer, classed by the shared table. Nothing is thrown: the answer, or a transport failure, is the result.
 * A probe never reports to the lanes; the standby driver takes the class as its probe result.
 */
export async function postClJobProbe(send: ClOfferSend, payment: ClJobPayment, onLeave?: (ctx?: ClPostContext) => void, signal?: AbortSignal): Promise<OfferReply> {
	if (!isGuardedSettlement(payment.data)) throw new Error('authenticated guarded CL payment is unavailable')
	const identity = clJobIdentity(payment)
	let offer: ClOfferReply
	try {
		// onLeave is the probe's persistence entry (the seal needs it before the POST leaves). postClOffer re-checks signal before sending.
		offer = await postClOffer(send, 'settlement', payment.idempotencyKey, (id) => clJobBody(payment, id), onLeave, signal)
	} catch (error) {
		return { category: signerFaultCategory(error), code: null, reason: undefined }
	}
	try {
		parseClJobAcceptance(offer.raw, offer.id, identity, offer.retried)
		return { category: 'accepted', code: null, reason: undefined }
	} catch (error) {
		if (error instanceof ClSignerReplyError) return { category: error.category, code: error.code, reason: error.reason }
		return { category: signerFaultCategory(error), code: null, reason: undefined }
	}
}

/** The wire body of one settlement offer under one request id. */
function clJobBody(payment: ClJobPayment, id: string): Buffer {
	return Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method: SIGNER_TRANSACTION_METHOD, params: { admissionVersion: CL_JOB_VERSION, ...payment } }), 'utf8')
}

/**
 * Sends one settlement offer over the given send function. The public sendClJobPayment passes the real CL payment route.
 * `onLeave` runs once the request is about to leave, on each attempt; the caller keeps the first call only.
 */
export async function sendClJobPaymentVia(send: ClOfferSend, payment: ClJobPayment, onLeave?: () => void, signal?: AbortSignal): Promise<void> {
	if (!isGuardedSettlement(payment.data)) throw new Error('authenticated guarded CL payment is unavailable')
	const identity = clJobIdentity(payment)
	const offer = await postClOffer(send, 'settlement', payment.idempotencyKey, (id) => clJobBody(payment, id), onLeave, signal)
	parseClJobAcceptance(offer.raw, offer.id, identity, offer.retried)
}

export function readClJobPayment(socketPath: string, identity: ClJobIdentity, expectedKeys: readonly string[]): Promise<ClJobObservation> {
	if (!CL_JOB_PAYMENT_KEY.test(identity.paymentKey) || !CL_JOB_HASH.test(identity.requestFingerprint)) {
		return Promise.reject(new Error('invalid CL job identity'))
	}
	return callClJobRpc(socketPath, CL_PAYMENT_STATUS_METHOD, identity, (raw, id) => parseClJobObservation(raw, id, identity, expectedKeys), 2_000)
}

/** Reads the trusted, local proof method. The request intentionally contains only the two bound identity fields. */
export function readClPaymentProof(socketPath: string, identity: ClJobIdentity, expectedKeys: readonly string[]): Promise<ClPaymentProof> {
	if (!CL_JOB_PAYMENT_KEY.test(identity.paymentKey) || !CL_JOB_HASH.test(identity.requestFingerprint)) {
		return Promise.reject(new Error('invalid CL job identity'))
	}
	return callClJobRpc(socketPath, CL_PAYMENT_PROOF_METHOD, {
		paymentKey: identity.paymentKey,
		requestFingerprint: identity.requestFingerprint,
	}, (raw, id) => parseClPaymentProof(raw, id, identity, expectedKeys), 2_000)
}

/**
 * One ticket per persisted intent. intentId is unique in the ledger, so a ticket is never offered for a second
 * payment; after a ledger rollback the same batch derives the same ticket and the signer refuses it.
 */
export function claimTicketRef(intentId: string): string {
	return `claim:${intentId}`
}

export type SignerGasCapClosure = { paymentKey: string; requestFingerprint: string }

export class SignerOutcomeUnknownError extends Error {
	/**
	 * Set only when the signer answered this request with an error that says nothing was or will be signed for its
	 * ticket (data.clNotSigned). Every other failure leaves the outcome unknown.
	 */
	readonly notSignedCode: number | null
	readonly admissionRejected?: readonly number[]
	readonly sameRequestRetry: boolean
	readonly gasCapClosure?: SignerGasCapClosure
	constructor(reason: string, notSignedCode: number | null = null, admissionRejected?: readonly number[], sameRequestRetry = false, gasCapClosure?: SignerGasCapClosure) {
		super(`signer outcome unknown: ${reason}`)
		this.name = 'SignerOutcomeUnknownError'
		this.notSignedCode = notSignedCode
		this.admissionRejected = admissionRejected
		this.sameRequestRetry = sameRequestRetry
		this.gasCapClosure = gasCapClosure
	}
}

function carriesTxHash(value: unknown): boolean {
	return !!value && typeof value === 'object' && (Object.hasOwn(value, 'hash') || Object.hasOwn(value, 'txHash'))
}

/** Parse only a complete, correlated JSON-RPC success. Any other reply may follow an accepted send. */
export function parseSignerSendResponse(raw: string): { hash: string } {
	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch {
		throw new SignerOutcomeUnknownError('malformed_json')
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new SignerOutcomeUnknownError('invalid_shape')
	const body = parsed as Record<string, unknown>
	if (body.jsonrpc !== '2.0' || body.id !== 1) throw new SignerOutcomeUnknownError('uncorrelated_response')
	if (Object.hasOwn(body, 'error')) {
		// Only narrow, correlated signer states can guide a same-request retry or a source-block refusal.
		const error = body.error as { code?: unknown; data?: { clNotSigned?: unknown; clAdmissionRejected?: unknown; clAdmissionWaiting?: unknown; sourceBlocks?: unknown; clGasCapClosed?: unknown } } | null
		const code = error?.code
		if (typeof code !== 'number' || !Number.isInteger(code)) throw new SignerOutcomeUnknownError('rpc_error')
		// A reply that carries an error and also a result or a transaction hash contradicts itself.
		if (Object.hasOwn(body, 'result') || carriesTxHash(body) || carriesTxHash(error) || carriesTxHash(error?.data)) {
			throw new SignerOutcomeUnknownError('contradictory_response')
		}
		const blocks = error?.data?.sourceBlocks
		const admissionRejected = code === -32003 && error?.data?.clAdmissionRejected === true &&
			Array.isArray(blocks) && blocks.length > 0 && blocks.length <= SETTLE_ENTRY_MAX &&
			blocks.every((block) => Number.isSafeInteger(block) && block >= 0) ? blocks as number[] : undefined
		const candidate = error?.data?.clGasCapClosed as Partial<SignerGasCapClosure> | undefined
		const gasCapClosure = code === -32003 && candidate && typeof candidate === 'object' && Object.keys(error!.data!).join() === 'clGasCapClosed' &&
			Object.keys(candidate).sort().join() === 'paymentKey,requestFingerprint' &&
			typeof candidate.paymentKey === 'string' && /^vdr-settle:0x[0-9a-f]{64}$/.test(candidate.paymentKey) &&
			typeof candidate.requestFingerprint === 'string' && /^0x[0-9a-f]{64}$/.test(candidate.requestFingerprint) &&
			!admissionRejected ? candidate as SignerGasCapClosure : undefined
		const sameRequestRetry = code === -32011 &&
			(error?.data?.clAdmissionWaiting === 'ADMITTED_WAITING' || error?.data?.clAdmissionWaiting === 'PREFLIGHT_RETRY')
		throw new SignerOutcomeUnknownError(`rpc_error code=${code}`, error?.data?.clNotSigned === true ? code : null, admissionRejected, sameRequestRetry, gasCapClosure)
	}
	if (!body.result || typeof body.result !== 'object' || Array.isArray(body.result)) throw new SignerOutcomeUnknownError('missing_result')
	const hash = (body.result as Record<string, unknown>).hash
	if (typeof hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new SignerOutcomeUnknownError('invalid_tx_hash')
	return { hash }
}

/** Settle one complete HTTP response; disconnects and partial replies stay UNKNOWN. */
export function readSignerHttpResponse(res: IncomingMessage): Promise<{ hash: string }> {
	return new Promise((resolve, reject) => {
		let settled = false
		const chunks: Buffer[] = []
		const fail = (reason: string, original?: SignerOutcomeUnknownError) => {
			if (settled) return
			settled = true
			reject(original ?? new SignerOutcomeUnknownError(reason))
		}
		res.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
		res.on('aborted', () => fail('response_aborted'))
		res.on('error', () => fail('response_error'))
		res.on('end', () => {
			if (res.statusCode === undefined || res.statusCode < 200 || res.statusCode >= 300) {
				fail('http_status_unknown')
				return
			}
			let result: { hash: string }
			try {
				result = parseSignerSendResponse(Buffer.concat(chunks).toString('utf8'))
			} catch (error) {
				if (error instanceof SignerOutcomeUnknownError) fail(error.message, error)
				else fail('response_parse_error')
				return
			}
			if (settled) return
			settled = true
			resolve(result)
		})
	})
}

export function readVdrSignerConfig(
	env: NodeJS.ProcessEnv = process.env
): VdrSignerConfig | null {
	const socketPath = env.CONET_VALIDATOR_CL_REWARD_PAYOUT_SIGNER_SOCKET?.trim() ?? ''
	const keyArray = env.CONET_VALIDATOR_CL_REWARD_PAYOUT_KEY_ARRAY?.trim() ?? ''
	if (!socketPath || !keyArray) return null
	return { socketPath, keyArray, guardedPayment: readClPaymentHttps(env) }
}

export function encodeSettleNodeRewards(
	guardianIds: bigint[],
	amounts: bigint[],
	eventKeys: string[]
): string {
	assertSettleBatchShape(guardianIds, amounts, eventKeys)
	const data = SETTLE_IFACE.encodeFunctionData('settleNodeRewards', [guardianIds, amounts, eventKeys])
	if (!data.toLowerCase().startsWith(SETTLE_SELECTOR)) {
		throw new Error('settleNodeRewards selector drifted')
	}
	return data
}

export function buildVdrSignerTx(input: {
	keyArray: string
	to: string
	guardianIds: bigint[]
	amounts: bigint[]
	eventKeys: string[]
	gasLimit: number
}): VdrSignerTx {
	if (!input.keyArray.trim()) throw new Error('vdr payout signer keyArray is not configured')
	if (!Number.isInteger(input.gasLimit) || input.gasLimit < 1) {
		throw new Error('gasLimit must be a positive integer')
	}
	const data = encodeSettleNodeRewards(input.guardianIds, input.amounts, input.eventKeys)
	return {
		keyArray: input.keyArray,
		chainId: VDR_CHAIN_ID,
		to: ethers.getAddress(input.to),
		data,
		value: '0',
		gasLimit: String(input.gasLimit),
		idempotencyKey: `vdr-settle:${ethers.keccak256(data)}`,
	}
}

/**
 * Check and serialise one CL payout request. Pure: nothing here opens a socket. The only code that sends this body
 * is the reporter's private transport, which exists only for a released resident.
 * There is no Settle_ConetPool fallback. Native value other than "0" is refused here; the signer is still expected
 * to refuse it.
 */
export function buildSignerClRequestBody(tx: VdrSignerTx): string {
	if (tx.value !== '0') throw new Error('native value must be 0')
	if (tx.chainId !== VDR_CHAIN_ID) throw new Error('chainId must be 224422')
	if (!tx.data.toLowerCase().startsWith(SETTLE_SELECTOR)) throw new Error(`refusing selector ${tx.data.slice(0, 10)}`)
	if (typeof tx.ticketRef !== 'string' || !tx.ticketRef) throw new Error('refusing to send without a payout ticket')
	const amountCount = (SETTLE_IFACE.decodeFunctionData('settleNodeRewards', tx.data)[1] as unknown[]).length
	if (!Array.isArray(tx.sourceBlocks) || tx.sourceBlocks.length !== amountCount || !tx.sourceBlocks.every((b) => Number.isSafeInteger(b) && b >= 0)) {
		throw new Error('refusing to send without one source block per amount')
	}
	// Explicit provenance accompanies the exact authenticated settlement calldata.
	if (!tx.clSourceRows || tx.clSourceRows.length !== amountCount ||
		!tx.clSourceRows.every((row, i) => row.blockNumber === tx.sourceBlocks![i] &&
			Number.isSafeInteger(row.withdrawalIndex) && row.withdrawalIndex >= 0)) {
		throw new Error('refusing to send without one source event per amount')
	}
	const params = {
		keyArray: tx.keyArray,
		chainId: tx.chainId,
		to: tx.to,
		data: tx.data,
		value: tx.value,
		gasLimit: tx.gasLimit,
		idempotencyKey: tx.idempotencyKey,
		clSourceRows: tx.clSourceRows,
	}
	return JSON.stringify({ jsonrpc: '2.0', id: 1, method: SIGNER_TRANSACTION_METHOD, params })
}

/** Existing read-only route in wallet-signer 579. */
export const SIGNER_STATUS_METHOD = 'signer_status'
export const SIGNER_BATCH_OBSERVATION_METHOD = 'signer_fenceClTicket'
const BATCH_OBSERVATION_VERSION = 'claim-p4-observation-v1'
const MAX_BATCH_OBSERVATION_BYTES = 4 * 1024

/** A signer observation never grants permission to release a batch. */
export type SignerBatchObservation = 'ADMITTED_WAITING' | 'PREFLIGHT_RETRY' | 'GAS_CAP_CLOSED' | 'UNKNOWN' | 'SIGNED_OR_IN_FLIGHT' | 'UNSUPPORTED' | 'DENIED' | 'UNAVAILABLE'

export function signerRequestFingerprint(tx: VdrSignerTx): string {
	// wallet-signer hashes sorted JSON, independently of the Claim ledger's requestFingerprint.
	return ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify({
		array: tx.keyArray,
		chainId: tx.chainId,
		data: tx.data.toLowerCase(),
		from: null,
		gasLimit: tx.gasLimit,
		to: ethers.getAddress(tx.to),
		value: tx.value,
	})))
}

/** Query the existing signer RPC through the configured Unix socket. This method never sends a payment or asks to close a ticket. */
export function readSignerBatchObservation(config: VdrSignerConfig, tx: VdrSignerTx, ticketRef: string, timeoutMs = 2_000): Promise<SignerBatchObservation> {
	if (!path.isAbsolute(config.socketPath) || config.keyArray !== tx.keyArray) return Promise.resolve('UNAVAILABLE')
	const id = randomUUID()
	const params = {
		proofVersion: BATCH_OBSERVATION_VERSION,
		ticketRef,
		paymentKey: tx.idempotencyKey,
		requestFingerprint: signerRequestFingerprint(tx),
	}
	const body = JSON.stringify({ jsonrpc: '2.0', id, method: SIGNER_BATCH_OBSERVATION_METHOD, params })
	return new Promise((resolve) => {
		const done = (value: SignerBatchObservation) => { clearTimeout(deadline); resolve(value) }
		const req = httpRequest({
			socketPath: config.socketPath, path: '/rpc', method: 'POST', agent: false,
			headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
		}, (res) => {
			if (res.statusCode === 401 || res.statusCode === 403) { done('DENIED'); res.destroy(); return }
			if (res.statusCode !== 200) { done('UNAVAILABLE'); res.destroy(); return }
			const chunks: Buffer[] = []
			let length = 0
			res.on('data', (chunk: Buffer) => {
				length += chunk.length
				if (length > MAX_BATCH_OBSERVATION_BYTES) { done('UNAVAILABLE'); res.destroy(); return }
				chunks.push(chunk)
			})
			res.on('aborted', () => done('UNAVAILABLE'))
			res.on('error', () => done('UNAVAILABLE'))
			res.on('end', () => {
				if (!res.complete) return done('UNAVAILABLE')
				try {
					const response = JSON.parse(Buffer.concat(chunks).toString('utf8'))
					if (!response || response.jsonrpc !== '2.0' || response.id !== id) return done('UNAVAILABLE')
					if (Object.hasOwn(response, 'error')) {
						if (Object.hasOwn(response, 'result')) return done('UNAVAILABLE')
						if (response.error?.code === -32601) return done('UNSUPPORTED')
						if (response.error?.code === -32002) return done('DENIED')
						return done('UNAVAILABLE')
					}
					if (Object.keys(response).sort().join() !== 'id,jsonrpc,result') return done('UNAVAILABLE')
					const observed = response.result
					if (!observed || observed.proofVersion !== params.proofVersion ||
						observed.ticketRef !== params.ticketRef || observed.paymentKey !== params.paymentKey ||
						observed.requestFingerprint !== params.requestFingerprint ||
						Object.keys(observed).sort().join() !== 'paymentKey,proofVersion,requestFingerprint,status,ticketRef') return done('UNAVAILABLE')
					if (observed.status !== 'SIGNED_OR_IN_FLIGHT' && observed.status !== 'UNKNOWN' && observed.status !== 'ADMITTED_WAITING' && observed.status !== 'PREFLIGHT_RETRY' && observed.status !== 'GAS_CAP_CLOSED') return done('UNAVAILABLE')
					return done(observed.status)
				} catch {
					return done('UNAVAILABLE')
				}
			})
		})
		const deadline = setTimeout(() => { done('UNAVAILABLE'); req.destroy() }, timeoutMs)
		req.once('error', () => done('UNAVAILABLE'))
		req.end(body)
	})
}

export type SignerReadiness = { ready: boolean; reason: string }

/** Ready only when the authorized client is unlocked and the configured Claim array is available. */
export function parseSignerStatus(raw: string, keyArray: string): SignerReadiness {
	try {
		const body = JSON.parse(raw) as { jsonrpc?: unknown; id?: unknown; error?: { code?: unknown }; result?: Record<string, unknown> }
		if (body.jsonrpc !== '2.0' || body.id !== 1) return { ready: false, reason: 'uncorrelated_response' }
		if (body.error) return { ready: false, reason: `rpc_error code=${String(body.error.code)}` }
		const r = body.result
		if (!r) return { ready: false, reason: 'missing_result' }
		if (r.state !== 'unlocked') return { ready: false, reason: `signer_state=${String(r.state)}` }
		if (!Array.isArray(r.arrays) || !r.arrays.every((name) => typeof name === 'string')) return { ready: false, reason: 'malformed_array_list' }
		if (!r.arrays.includes(keyArray)) return { ready: false, reason: 'claim_key_array_not_authorized' }
		return { ready: true, reason: 'ok' }
	} catch {
		return { ready: false, reason: 'malformed_response' }
	}
}

/** One read-only standard signer_status call. It proves only unlocked state and client array visibility, not payment outcome. */
export function signerReadiness(config: VdrSignerConfig, timeoutMs = 10_000): Promise<SignerReadiness> {
	const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: SIGNER_STATUS_METHOD, params: {} })
	return new Promise((resolve) => {
		const done = (value: SignerReadiness) => resolve(value)
		const req = httpRequest(
			{ socketPath: config.socketPath, path: '/rpc', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } },
			(res) => {
				const chunks: Buffer[] = []
				let size = 0
				res.on('data', (chunk: Buffer) => {
					size += chunk.length
					if (size <= 64 * 1024) chunks.push(chunk)
				})
				res.on('aborted', () => done({ ready: false, reason: 'response_aborted' }))
				res.on('end', () => done(res.statusCode === 200 ? parseSignerStatus(Buffer.concat(chunks).toString('utf8'), config.keyArray) : { ready: false, reason: `http_status=${res.statusCode}` }))
			}
		)
		req.setTimeout(timeoutMs, () => {
			done({ ready: false, reason: 'request_timeout' })
			req.destroy()
		})
		req.on('error', () => done({ ready: false, reason: 'signer_unreachable' }))
		req.end(body)
	})
}
