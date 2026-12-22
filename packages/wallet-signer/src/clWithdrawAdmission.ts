import { AbiCoder, Interface, getAddress, isAddress, keccak256 } from 'ethers'
import { ErrorCode, SignerError, denied } from './errors'
import { CL_CHAIN_ID, CL_WITHDRAW_BATCH_SELECTOR, CL_WITHDRAW_MAX_ITEMS, isClWithdrawBatchCall } from './clAdmission'

/**
 * cl-withdraw-v1 batch intake. One request pays one VDR.withdrawNativeBatch call. recipients[i] and
 * amounts[i] are row i, and rows are strictly ascending by (blockNumber, withdrawalIndex). Every check in this file is stateless. The checks bind
 * the request to its business key and audit it. They are not an amount ledger: no per-row, per-block or daily amount limit applies.
 */
export const CL_WITHDRAW_VERSION = 'cl-withdraw-v1'
/** Withdraw requests waiting for a wallet. Above this count, intake answers QUEUE_FULL. */
export const CL_WITHDRAW_PENDING_MAX = 512
/** Last failure per withdraw key kept in memory for signer_getClWithdraw. The oldest key is dropped first. */
export const CL_WITHDRAW_REFUSAL_MAX = 512
/**
 * Reason of a POLICY_DENIED answer on cl-withdraw-v1. `stop` is the STOP observation (including an unknown STOP state); `route`
 * is the chain, target or wallet route; `policy` is the configuration or the canonical batch rule; `key_conflict` is a
 * key already bound to a different request.
 */
export type ClWithdrawDenialReason = 'stop' | 'route' | 'policy' | 'key_conflict'
export type ClWithdrawFailureKind = 'STOP' | 'PRICE' | 'BUDGET' | 'INSUFFICIENT_BALANCE' | 'BROADCAST_REJECTED' | 'S3_PENDING' | 'O1'

export function classifyClWithdrawFailure(error: unknown): ClWithdrawFailureKind | undefined {
	if (!(error instanceof SignerError)) return undefined
	const data = error.data && typeof error.data === 'object' ? error.data as Record<string, unknown> : {}
	if (data.clFailureKind === 'O1' && data.clLastFailure === true) return 'O1'
	if (error.code === ErrorCode.POLICY_DENIED && (data.reason === 'stop' || data.clFailureKind === 'STOP')) return 'STOP'
	if (error.code === ErrorCode.GAS_PRICE_TOO_HIGH || data.clFailureKind === 'PRICE') return 'PRICE'
	if (data.clFailureKind === 'BUDGET' || data.clFailureKind === 'INSUFFICIENT_BALANCE' ||
		data.clFailureKind === 'BROADCAST_REJECTED' || data.clFailureKind === 'S3_PENDING') return data.clFailureKind as Exclude<ClWithdrawFailureKind,'STOP'|'PRICE'|'O1'>
	return undefined
}

/**
 * Tags a POLICY_DENIED error with its reason. An error that already carries a reason is returned unchanged. For `stop`, any other error from the STOP
 * observation is refused as POLICY_DENIED too, because an unknown STOP state is refused the same way.
 */
export function withdrawDenied(reason: ClWithdrawDenialReason, error: unknown): unknown {
	if (error instanceof SignerError) {
		const data = error.data as { reason?: unknown } | undefined
		if (error.code !== ErrorCode.POLICY_DENIED || data?.reason !== undefined) return error
		return denied(error.message, { ...data, reason })
	}
	if (reason === 'stop' && isTransientStorageFault(error)) return transientWithdrawUnavailable()
	if (reason === 'stop' && error instanceof Error) return denied(error.message, { reason })
	return error
}

/**
 * Node errno codes of a storage fault that can clear on its own (full or failing disk, busy file, descriptor pressure). A fault with one of these codes
 * says nothing about the request, so it is answered as retryable and never kept as a refusal of the key.
 */
const TRANSIENT_STORAGE_ERRNO: ReadonlySet<string> = new Set(['EIO', 'ENOSPC', 'EDQUOT', 'EROFS', 'EAGAIN', 'EBUSY', 'EINTR', 'EMFILE', 'ENFILE', 'ENOMEM', 'ETIMEDOUT'])

/** True for a raw Node storage error (not a SignerError) carrying a transient errno. */
export function isTransientStorageFault(error: unknown): boolean {
	if (error === null || typeof error !== 'object' || error instanceof SignerError) return false
	const code = (error as { code?: unknown }).code
	return typeof code === 'string' && TRANSIENT_STORAGE_ERRNO.has(code)
}

/** Answers from the marked, retryable UPSTREAM error. Marks are kept in a WeakSet, so no wire field is added. */
const transientWithdrawErrors = new WeakSet<object>()
export function transientWithdrawUnavailable(): SignerError {
	const error = new SignerError(ErrorCode.UPSTREAM, 'CL withdraw storage is temporarily unavailable; retry the same key later')
	transientWithdrawErrors.add(error)
	return error
}

/** True for a transient fault that must not be kept as the key's refusal: a raw transient storage error, or the marked retryable answer. */
export function isTransientWithdrawFault(error: unknown): boolean {
	return (error !== null && typeof error === 'object' && transientWithdrawErrors.has(error)) || isTransientStorageFault(error)
}

/** The CL pool route the STOP observation is bound to: the configured client, key array and settlement contract. */
export type ClPoolStopRoute = { client: string; keyArray: string; contract: string }

/**
 * The STOP observation identity of one batch withdraw request. The observation reads the pool's CL projection and accepts only the
 * `vdr-settle:` key family, so a withdraw key has no identity of its own. The exact batch call on the configured route maps to the pool's STOP-check
 * identity, which is the one the redeem-admin check uses. Any other request (another key, another target, another route or selector) maps to nothing and
 * keeps its own identity, so the observation's checks for other keys are unchanged.
 */
export function clWithdrawStopIdentity(
	request: { client: string; array: string; chainId: number; to: string; idempotencyKey?: string; data?: string },
	pool: ClPoolStopRoute,
): { client: string; array: string; chainId: number; idempotencyKey: string } | undefined {
	if (typeof request.data !== 'string' || typeof request.idempotencyKey !== 'string' || !request.idempotencyKey.startsWith('vdr-withdraw:')) return undefined
	if (!isClWithdrawBatchCall(request.chainId, request.to, request.data) || request.to.toLowerCase() !== pool.contract.toLowerCase()) return undefined
	if (request.client !== pool.client || request.array !== pool.keyArray || request.chainId !== CL_CHAIN_ID) return undefined
	return { client: pool.client, array: pool.keyArray, chainId: CL_CHAIN_ID, idempotencyKey: 'vdr-settle:cl-pool-stop-check' }
}

export type ClWithdrawRow = { blockNumber: number; withdrawalIndex: number; to: string; amountWei: bigint }
export type ClWithdrawIdentity = {
	array: string
	to: string
	data: string
	recipients: readonly string[]
	amounts: readonly bigint[]
	rows: readonly ClWithdrawRow[]
	/** `vdr-withdraw:` + keccak256(abi.encode(chainId, vdr, selector, rows)). Identical rows give the identical key. */
	key: string
	/** keccak256(abi.encode(array, vdr, data)). Requests with the same route and calldata share it. */
	fingerprint: string
}

const batchIface = new Interface(['function withdrawNativeBatch(address[] recipients,uint256[] amounts)'])
const ALLOWED_FIELDS: ReadonlySet<string> = new Set(['admissionVersion', 'keyArray', 'chainId', 'to', 'data', 'value', 'idempotencyKey', 'clWithdrawRows'])
const ROW_FIELDS = 'amountWei,blockNumber,to,withdrawalIndex'
const UINT256_MAX = (1n << 256n) - 1n

const invalid = (message: string): SignerError => new SignerError(ErrorCode.INVALID_PARAMS, message)

/** The business key of one batch: the same rows give the same key on every restart, whichever wallet signs. */
export function clWithdrawKey(chainId: number, vdr: string, rows: readonly ClWithdrawRow[]): string {
	const encoded = AbiCoder.defaultAbiCoder().encode(
		['uint256', 'address', 'bytes4', 'tuple(uint256,uint256,address,uint256)[]'],
		[chainId, getAddress(vdr), CL_WITHDRAW_BATCH_SELECTOR, rows.map((row) => [row.blockNumber, row.withdrawalIndex, getAddress(row.to), row.amountWei])],
	)
	return 'vdr-withdraw:' + keccak256(encoded)
}

export function clWithdrawFingerprint(array: string, vdr: string, data: string): string {
	return keccak256(AbiCoder.defaultAbiCoder().encode(['string', 'address', 'bytes'], [array, getAddress(vdr), data.toLowerCase()]))
}

function parseRow(raw: unknown): ClWithdrawRow {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).sort().join(',') !== ROW_FIELDS) {
		throw invalid('CL withdraw row has an unexpected shape')
	}
	const row = raw as Record<string, unknown>
	if (!Number.isSafeInteger(row.blockNumber) || (row.blockNumber as number) < 0) throw invalid('CL withdraw row blockNumber is invalid')
	if (!Number.isSafeInteger(row.withdrawalIndex) || (row.withdrawalIndex as number) < 0) throw invalid('CL withdraw row withdrawalIndex is invalid')
	if (typeof row.to !== 'string' || !isAddress(row.to)) throw invalid('CL withdraw row to is not an address')
	if (typeof row.amountWei !== 'string' || !/^[1-9][0-9]*$/.test(row.amountWei) || BigInt(row.amountWei) > UINT256_MAX) {
		throw invalid('CL withdraw row amountWei must be a positive decimal string')
	}
	return { blockNumber: row.blockNumber as number, withdrawalIndex: row.withdrawalIndex as number, to: getAddress(row.to), amountWei: BigInt(row.amountWei) }
}

function precedes(a: ClWithdrawRow, b: ClWithdrawRow): boolean {
	return a.blockNumber < b.blockNumber || (a.blockNumber === b.blockNumber && a.withdrawalIndex < b.withdrawalIndex)
}

/**
 * Parses and checks one cl-withdraw-v1 request without any state. A refusal throws before a wallet is leased, so nothing is signed.
 * Checks: the field set; value 0 and no from; the VDR target; rows within [1, CL_WITHDRAW_MAX_ITEMS], strictly ascending and unique, each
 * recipient a valid address; calldata that decodes and re-encodes to itself; array length equal to the row count; each array element equal to its row;
 * and the business key.
 */
export function parseClWithdrawRequest(body: unknown, vdr: string, chainId: number): ClWithdrawIdentity {
	if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('CL withdraw requires a request object')
	const p = body as Record<string, unknown>
	for (const field of Object.keys(p)) {
		if (!ALLOWED_FIELDS.has(field)) throw invalid(`CL withdraw field ${field} is not allowed`)
	}
	if (p.chainId !== undefined && Number(p.chainId) !== chainId) throw denied('CL withdraw chainId does not match the configured route', { reason: 'route' })
	if (p.value !== '0') throw invalid('CL withdraw value must be "0"')
	if (typeof p.keyArray !== 'string' || p.keyArray.length === 0) throw invalid('CL withdraw keyArray is required')
	if (typeof p.to !== 'string' || p.to.toLowerCase() !== vdr.toLowerCase()) throw denied('CL withdraw target is not the configured VDR', { reason: 'route' })
	if (typeof p.data !== 'string' || !/^0x[0-9a-fA-F]*$/.test(p.data)) throw invalid('CL withdraw data must be hex calldata')
	if (!Array.isArray(p.clWithdrawRows)) throw invalid('CL withdraw clWithdrawRows must be an array')
	if (p.clWithdrawRows.length < 1 || p.clWithdrawRows.length > CL_WITHDRAW_MAX_ITEMS) {
		throw invalid(`CL withdraw row count must be within [1, ${CL_WITHDRAW_MAX_ITEMS}]`)
	}
	const rows = p.clWithdrawRows.map(parseRow)
	for (let i = 1; i < rows.length; i++) {
		if (!precedes(rows[i - 1]!, rows[i]!)) throw invalid('CL withdraw rows must be strictly ascending and unique')
	}
	const data = p.data.toLowerCase()
	let recipients: string[]
	let amounts: bigint[]
	try {
		const decoded = batchIface.decodeFunctionData('withdrawNativeBatch', data)
		recipients = (decoded[0] as string[]).map((address) => getAddress(address))
		amounts = (decoded[1] as bigint[]).map((amount) => BigInt(amount))
	} catch {
		throw invalid('CL withdraw data does not decode as withdrawNativeBatch')
	}
	if (recipients.length !== amounts.length || recipients.length !== rows.length) throw invalid('CL withdraw array lengths differ from the row count')
	if (batchIface.encodeFunctionData('withdrawNativeBatch', [recipients, amounts]).toLowerCase() !== data) {
		throw invalid('CL withdraw data is not the canonical batch encoding')
	}
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i]!
		if (recipients[i] !== row.to || amounts[i] !== row.amountWei || amounts[i]! <= 0n) {
			throw invalid('CL withdraw array element does not match its row')
		}
	}
	const key = clWithdrawKey(chainId, vdr, rows)
	if (p.idempotencyKey !== key) throw invalid('CL withdraw idempotencyKey is not the business key')
	return {
		array: p.keyArray, to: getAddress(vdr), data, recipients, amounts, rows, key,
		fingerprint: clWithdrawFingerprint(p.keyArray, vdr, data),
	}
}

/**
 * True when a failed run returns its request to the cluster head: a price wait, or a pre-signing failure tagged with this wallet. The cluster
 * then runs the request again, so it counts as waiting again. Any other failure ends the request.
 */
export function clWithdrawRequeues(error: unknown, wallet: string): boolean {
	if (!(error instanceof SignerError)) return false
	if (error.code === ErrorCode.GAS_PRICE_TOO_HIGH) return true
	return (error.data as { preSignWallet?: unknown } | undefined)?.preSignWallet === wallet
}