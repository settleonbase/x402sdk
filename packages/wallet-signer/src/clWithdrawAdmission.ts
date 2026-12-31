import { createHash } from 'node:crypto'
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
export type ClWithdrawDenialReason = 'stop' | 'route' | 'policy' | 'key_conflict' | 'isolated'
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

/** D010 fixed isolation list: first 12 hex of SHA-256 of the lowercase UTF-8 payment key. Fixed constant; not configurable. */
export const ISOLATED_KEY_PREFIXES: ReadonlySet<string> = new Set([
	'02313cc481aa',
	'07ecb0cb2e7b',
	'099ad0e1cc67',
	'0b61e192852d',
	'0c67d79a44fe',
	'0d07990c3269',
	'0f7bcbd992e7',
	'136585451d28',
	'150714ff16a4',
	'15a474aa9ee2',
	'16cf63f3ea1e',
	'1856c6b04d52',
	'18e026f54880',
	'1ce95f03bd99',
	'1e53f22b6dbc',
	'1eb144470e5a',
	'20269a72b191',
	'20f88bcc7117',
	'22b75f2ee545',
	'22c17169f0f0',
	'24f3751ad99a',
	'267fa23d4b03',
	'29a7b1a46985',
	'2d62a69c6185',
	'2da6e170b533',
	'307c7fcc26df',
	'36bd12c9434d',
	'36cff7c74271',
	'3a3fc142bbc0',
	'3cc420794386',
	'3fb94074d055',
	'3fea1d2b9eda',
	'454babe40bb6',
	'45a8ebd920c3',
	'47a23d3404b1',
	'4872ba98087f',
	'4b77f36519f2',
	'4f4c9c756d1b',
	'515cc00b1a41',
	'5169f2663e11',
	'520fa562d727',
	'52289779f1f5',
	'53302db47228',
	'5fc98dbd5faa',
	'6029a9f71319',
	'60f914a29813',
	'636f76965d37',
	'6857a95da65f',
	'72ed8622e33e',
	'76076b91d38a',
	'76211e689f5f',
	'76b7e058102f',
	'77b7bbd6a24e',
	'7ddfed1c6bc9',
	'7eaf7ab4847c',
	'7f0b16646490',
	'835090e87e95',
	'847800ceae42',
	'89986d3fff0d',
	'8c4cc3b35ed6',
	'8fc721eef21f',
	'91a9b5caa20a',
	'9579d63ffa7c',
	'95e35599154e',
	'9bd0bd1a9792',
	'a2c5efd8a57c',
	'a2d1fb6ff2aa',
	'a430289a26d7',
	'a4b39c051dfb',
	'a6873035fab2',
	'ab5f3b1da0ae',
	'ab630184079c',
	'ac3db69b5de0',
	'ad26791e2391',
	'adbd239b9c85',
	'b02c4d8e9dd5',
	'b26bdd84cc08',
	'b3626227db5e',
	'b6b8c8b8dcfe',
	'b6f4179c9e24',
	'b82d133db9dd',
	'b84475103314',
	'b9bba206e113',
	'bb4a372dd450',
	'bc632acb577b',
	'be5448b25257',
	'bf70a05c5694',
	'c2ded2f61a8c',
	'c83676c8b757',
	'c8e611cb43a2',
	'cb96f424c122',
	'd016ef75fdd2',
	'd650730c8eb8',
	'd719ed63b875',
	'd76f7161144d',
	'd969a195c34c',
	'db78795bf0ca',
	'dbf630c42d68',
	'dd2395fb1818',
	'e02b9740ddea',
	'e1dc55d1b506',
	'e2cdeb5acb93',
	'e3cf74e16c2e',
	'e454661e27fd',
	'e7d1a16232b9',
	'e84bae3624ea',
	'e8f3141f54a1',
	'ecdf4b82609f',
	'edc134bbc753',
	'f0aa21a285ff',
	'fa422921483c',
	'fd07690fda85',
]) as ReadonlySet<string>
/** D010 fixed isolation list: source blocks of rows that must never be paid by the cl-withdraw-v1 batch. */
export const ISOLATED_SOURCE_BLOCKS: ReadonlySet<number> = new Set([
	2145390,
	2525341,
	2525342,
	2525343,
	2525344,
	2525345,
	2525346,
	2525347,
	2525348,
	2525349,
	2525350,
	2525351,
	2525352,
	2525353,
	2525354,
	2525355,
	2525356,
	2525357,
	2525358,
	2525359,
	2525360,
	2525361,
	2525362,
	2525363,
]) as ReadonlySet<number>

/** Digest of a payment key as the fixed list keys it: first 12 hex of SHA-256 of the lowercase UTF-8 text. */
export function isolatedKeyDigest(key: string): string {
	return createHash('sha256').update(key.toLowerCase(), 'utf8').digest('hex').slice(0, 12)
}

/** True when the payment key is on the isolated list. Lists are parameters for tests only; production calls pass nothing. */
export function isIsolatedPaymentKey(key: string, keys: ReadonlySet<string> = ISOLATED_KEY_PREFIXES): boolean {
	return keys.has(isolatedKeyDigest(key))
}

/** True when any row of the batch lies in an isolated source block. A batch is refused whole, never split. */
export function isIsolatedBatch(rows: readonly ClWithdrawRow[], key: string,
	keys: ReadonlySet<string> = ISOLATED_KEY_PREFIXES, blocks: ReadonlySet<number> = ISOLATED_SOURCE_BLOCKS): boolean {
	return isIsolatedPaymentKey(key, keys) || rows.some((row) => blocks.has(row.blockNumber))
}

/** Test injections can only add to the fixed list, never replace or shrink it: the union of the fixed list and the injected set. */
export function withIsolationUnion<T>(extra: ReadonlySet<T> | undefined, fixed: ReadonlySet<T>): ReadonlySet<T> {
	if (extra === undefined) return fixed
	return new Set<T>([...fixed, ...extra])
}
