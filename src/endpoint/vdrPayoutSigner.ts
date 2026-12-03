import { readClPaymentHttps, sendAuthenticatedClPayment, type ClPaymentHttps } from './clPaymentHttps'
import { request as httpRequest } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { ethers } from 'ethers'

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
const CL_JOB_HASH = /^0x[0-9a-f]{64}$/
const CL_JOB_PAYMENT_KEY = /^vdr-settle:0x[0-9a-f]{64}$/
const CL_JOB_PARENT_STATES = ['PENDING', 'SETTLED', 'HELD', 'UNKNOWN'] as const
const CL_JOB_ROW_STATES = ['PENDING', 'SIGNED', 'PAID', 'SKIPPED', 'HELD', 'UNKNOWN'] as const
const MAX_CL_JOB_RESPONSE_BYTES = 16 * 1024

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

function clJobResult(raw: string, id: string, identity: ClJobIdentity): Record<string, unknown> {
	const reply: unknown = JSON.parse(raw)
	if (!hasFields(reply, 'id,jsonrpc,result') || reply.jsonrpc !== '2.0' || reply.id !== id ||
		!reply.result || typeof reply.result !== 'object' || Array.isArray(reply.result)) throw new Error('uncorrelated CL job reply')
	const result = reply.result as Record<string, unknown>
	if (result.admissionVersion !== CL_JOB_VERSION || result.paymentKey !== identity.paymentKey ||
		result.requestFingerprint !== identity.requestFingerprint) throw new Error('CL job identity mismatch')
	return result
}

export function parseClJobAcceptance(raw: string, id: string, identity: ClJobIdentity): void {
	const result = clJobResult(raw, id, identity)
	if (!hasFields(result, 'admissionVersion,paymentKey,requestFingerprint,status') || result.status !== 'ACCEPTED') {
		throw new Error('invalid CL job acceptance')
	}
}

export function parseClJobObservation(raw: string, id: string, identity: ClJobIdentity, expectedKeys: readonly string[]): ClJobObservation {
	const result = clJobResult(raw, id, identity)
	const status = result.status as ClJobObservation['status']
	const guarded = hasFields(result, 'admissionVersion,paymentKey,requestFingerprint,rows,settlementSelector,status') &&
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

/** Bounded Unix HTTP. A transport error never authorizes another initial offer. */
function callClJobRpc<T>(socketPath: string, method: string, params: object, parse: (raw: string, id: string) => T, timeoutMs: number): Promise<T> {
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
				if (length > MAX_CL_JOB_RESPONSE_BYTES) { fail(new Error('oversized CL job response')); res.destroy(); return }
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

export async function sendClJobPayment(config: VdrSignerConfig, payment: ClJobPayment): Promise<void> {
	if (!config.guardedPayment || !isGuardedSettlement(payment.data)) throw new Error('authenticated guarded CL payment is unavailable')
	const identity = clJobIdentity(payment)
	const id = randomUUID()
	const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method: SIGNER_TRANSACTION_METHOD,
		params: { admissionVersion: CL_JOB_VERSION, ...payment } }), 'utf8')
	parseClJobAcceptance(await sendAuthenticatedClPayment(config.guardedPayment,body),id,identity)
}

export function readClJobPayment(socketPath: string, identity: ClJobIdentity, expectedKeys: readonly string[]): Promise<ClJobObservation> {
	if (!CL_JOB_PAYMENT_KEY.test(identity.paymentKey) || !CL_JOB_HASH.test(identity.requestFingerprint)) {
		return Promise.reject(new Error('invalid CL job identity'))
	}
	return callClJobRpc(socketPath, CL_PAYMENT_STATUS_METHOD, identity, (raw, id) => parseClJobObservation(raw, id, identity, expectedKeys), 2_000)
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
export const SIGNER_P4_OBSERVATION_METHOD = 'signer_fenceClTicket'
const P4_OBSERVATION_VERSION = 'claim-p4-observation-v1'
const MAX_P4_OBSERVATION_BYTES = 4 * 1024

/** A signer observation never grants permission to release a batch. */
export type SignerP4Observation = 'ADMITTED_WAITING' | 'PREFLIGHT_RETRY' | 'GAS_CAP_CLOSED' | 'UNKNOWN' | 'SIGNED_OR_IN_FLIGHT' | 'UNSUPPORTED' | 'DENIED' | 'UNAVAILABLE'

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
export function readSignerP4Observation(config: VdrSignerConfig, tx: VdrSignerTx, ticketRef: string, timeoutMs = 2_000): Promise<SignerP4Observation> {
	if (!path.isAbsolute(config.socketPath) || config.keyArray !== tx.keyArray) return Promise.resolve('UNAVAILABLE')
	const id = randomUUID()
	const params = {
		proofVersion: P4_OBSERVATION_VERSION,
		ticketRef,
		paymentKey: tx.idempotencyKey,
		requestFingerprint: signerRequestFingerprint(tx),
	}
	const body = JSON.stringify({ jsonrpc: '2.0', id, method: SIGNER_P4_OBSERVATION_METHOD, params })
	return new Promise((resolve) => {
		const done = (value: SignerP4Observation) => { clearTimeout(deadline); resolve(value) }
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
				if (length > MAX_P4_OBSERVATION_BYTES) { done('UNAVAILABLE'); res.destroy(); return }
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
