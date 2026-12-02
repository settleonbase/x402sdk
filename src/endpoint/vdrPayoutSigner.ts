import { request as httpRequest } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { ethers } from 'ethers'

/** Live reporter settle signature. View calls are not signed. */
const SETTLE_IFACE = new ethers.Interface([
	'function settleNodeRewards(uint256[] guardianIds, uint256[] amounts, bytes32[] eventKeys)',
])

export const VDR_CHAIN_ID = 224422 as const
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
	/** Source reward blocks retained for Claim's pre-sign per-block gate; not a signer_sendTransaction field. */
	sourceBlocks?: number[]
}

/** Method exposed by the verified 579 wallet-signer service. */
export const SIGNER_TRANSACTION_METHOD = 'signer_sendTransaction'

/**
 * One ticket per persisted intent. intentId is unique in the ledger, so a ticket is never offered for a second
 * payment; after a ledger rollback the same batch derives the same ticket and the signer refuses it.
 */
export function claimTicketRef(intentId: string): string {
	return `claim:${intentId}`
}

export class SignerOutcomeUnknownError extends Error {
	/**
	 * Set only when the signer answered this request with an error that says nothing was or will be signed for its
	 * ticket (data.clNotSigned). Every other failure leaves the outcome unknown.
	 */
	readonly notSignedCode: number | null
	constructor(reason: string, notSignedCode: number | null = null) {
		super(`signer outcome unknown: ${reason}`)
		this.name = 'SignerOutcomeUnknownError'
		this.notSignedCode = notSignedCode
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
		// The code is for operator alerts only (for example the per-block cap). Every error stays an unknown outcome.
		const error = body.error as { code?: unknown; data?: { clNotSigned?: unknown } } | null
		const code = error?.code
		if (typeof code !== 'number' || !Number.isInteger(code)) throw new SignerOutcomeUnknownError('rpc_error')
		// A reply that carries an error and also a result or a transaction hash contradicts itself.
		if (Object.hasOwn(body, 'result') || carriesTxHash(body) || carriesTxHash(error) || carriesTxHash(error?.data)) {
			throw new SignerOutcomeUnknownError('contradictory_response')
		}
		throw new SignerOutcomeUnknownError(`rpc_error code=${code}`, error?.data?.clNotSigned === true ? code : null)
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
	return { socketPath, keyArray }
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
	// Do not send Claim-only local fields to the generic signer API. The reporter has already applied its own
	// source-block and amount caps; wallet-signer enforces its existing client/array policy on this exact request.
	const params = {
		keyArray: tx.keyArray,
		chainId: tx.chainId,
		to: tx.to,
		data: tx.data,
		value: tx.value,
		gasLimit: tx.gasLimit,
		idempotencyKey: tx.idempotencyKey,
	}
	return JSON.stringify({ jsonrpc: '2.0', id: 1, method: SIGNER_TRANSACTION_METHOD, params })
}

/** Existing read-only route in wallet-signer 579. */
export const SIGNER_STATUS_METHOD = 'signer_status'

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
