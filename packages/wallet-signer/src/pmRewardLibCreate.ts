import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { getAddress, getCreateAddress, Transaction } from 'ethers'
import { denied } from './errors'
import { REWARD_LIB_INITCODE } from './rewardLibInitcode'
import { VDR_IMPLEMENTATION_INITCODE } from './vdrImplementationInitcode'
import {
	PM_VDR_UPGRADE_OPERATION, VDR_NEXT_IMPLEMENTATION, VDR_PREVIOUS_IMPLEMENTATION, VDR_PROXY,
	VDR_UPGRADE_CALLDATA, VDR_UPGRADE_CALLDATA_SHA256,
} from './pmVdrUpgrade'

export const PM_REWARD_LIB_OPERATION = 'vdr-rewardlib-create-d3323654'
export const PM_REWARD_LIB_FROM = '0xc3d6d244c2833817210F6894C987fB129e731391'
export const PM_REWARD_LIB_CHAIN = 224422
export const PM_REWARD_LIB_INITCODE_SHA256 = '16c57a7792c13d82e9a943d4c19e2a505e07179a145abe9be87fe8c12fd56634'
export const PM_VDR_IMPLEMENTATION_OPERATION = 'vdr-implementation-create-d3323654'
export const PM_VDR_IMPLEMENTATION_INITCODE_SHA256 = 'a5c0df1b2ab9cc23ab7250751fc4eecd8b1d88d6a2bc7aa9e2804de1924fba41'
export type FixedPmOperation = typeof PM_REWARD_LIB_OPERATION | typeof PM_VDR_IMPLEMENTATION_OPERATION | typeof PM_VDR_UPGRADE_OPERATION
const FIXED_PM = {
	[PM_REWARD_LIB_OPERATION]: {
		label: 'RewardLib', approvalPath: '/etc/wallet-signer/vdr-rewardlib-create/sign.json',
		to: null, data: REWARD_LIB_INITCODE, length: 3191, sha256: PM_REWARD_LIB_INITCODE_SHA256,
	},
	[PM_VDR_IMPLEMENTATION_OPERATION]: {
		label: 'VDR implementation', approvalPath: '/etc/wallet-signer/vdr-implementation-create/sign.json',
		to: null, data: VDR_IMPLEMENTATION_INITCODE, length: 24804, sha256: PM_VDR_IMPLEMENTATION_INITCODE_SHA256,
	},
	[PM_VDR_UPGRADE_OPERATION]: {
		label: 'VDR proxy upgrade', approvalPath: '/etc/wallet-signer/vdr-proxy-upgrade/sign.json',
		to: VDR_PROXY, data: VDR_UPGRADE_CALLDATA, length: 100, sha256: VDR_UPGRADE_CALLDATA_SHA256,
	},
} as const
const APPROVAL_LIMIT = 8192
const MAX_AGE_MS = 5 * 60 * 1000
const HASH = /^0x[0-9a-fA-F]{64}$/
const SHA256 = /^[0-9a-f]{64}$/
const LABEL = /^[A-Za-z0-9_.:@/-]{1,160}$/

export const newRewardLibInstance = randomUUID

type Scope = {
	client: string
	array: string
	chainId: number
	stop: true
	quiescent: true
	evidenceSha256: string
	observedAt: number
}

export type RewardLibApproval = {
	ticketId: string
	stopGeneration: string
	operator: string
	instance: string
	expiresAt: number
	scope: Scope
	unsignedHash: string
	expectedCreate: string
	nonce: number
	gasLimit: bigint
	maxFeePerGas: bigint
	maxPriorityFeePerGas: bigint
	maxTotalFee: bigint
	/** Digest of the root-installed file read before the RPC checks. */
	fileSha256: string
}

function shape(value: unknown, keys: string[]): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw denied('invalid RewardLib approval object')
	const row = value as Record<string, unknown>
	const names = Object.keys(row)
	if (names.length !== keys.length || !keys.every((key) => Object.hasOwn(row, key))) {
		throw denied('invalid RewardLib approval fields')
	}
	return row
}

function label(value: unknown): string {
	if (typeof value !== 'string' || !LABEL.test(value)) throw denied('invalid RewardLib approval identity')
	return value
}

function uint(value: unknown, field: string): bigint {
	if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,77})$/.test(value)) throw denied('invalid RewardLib approval amount: ' + field)
	const parsed = BigInt(value)
	if (parsed >= 2n ** 256n) throw denied('invalid RewardLib approval amount: ' + field)
	return parsed
}

export function parseRewardLibApproval(bytes: Buffer, instance: string, now = Date.now(),
	operation: FixedPmOperation = PM_REWARD_LIB_OPERATION): RewardLibApproval {
	const fixed = FIXED_PM[operation]
	let parsed: unknown
	try { parsed = JSON.parse(bytes.toString('utf8')) } catch { throw denied('invalid RewardLib approval JSON') }
	const row = shape(parsed, [
		'operation', 'action', 'ticketId', 'stopGeneration', 'operator', 'instance', 'expiresAt', 'scope', 'from', 'chainId',
		'type', 'to', 'valueWei', 'unsignedHash', 'nonce', 'gasLimit',
		...(operation === PM_VDR_UPGRADE_OPERATION
			? ['calldataSha256', 'expectedPreviousImplementation', 'expectedImplementation']
			: ['initcodeSha256', 'expectedCreate']),
		'maxFeePerGas', 'maxPriorityFeePerGas', 'maxTotalFee',
	])
	if (row.operation !== operation || row.action !== 'sign' || row.instance !== instance ||
		row.from !== PM_REWARD_LIB_FROM || row.chainId !== PM_REWARD_LIB_CHAIN || row.type !== 2 ||
		row.to !== fixed.to || row.valueWei !== '0' ||
		(operation === PM_VDR_UPGRADE_OPERATION
			? row.calldataSha256 !== fixed.sha256 || row.expectedPreviousImplementation !== VDR_PREVIOUS_IMPLEMENTATION ||
				row.expectedImplementation !== VDR_NEXT_IMPLEMENTATION
			: row.initcodeSha256 !== fixed.sha256)) {
		throw denied('RewardLib approval is outside the fixed transaction scope')
	}
	const scope = shape(row.scope, ['client', 'array', 'chainId', 'stop', 'quiescent', 'evidenceSha256', 'observedAt'])
	if (scope.client !== 'vdr-payout' || scope.array !== 'beamio_vdr_payout' || scope.chainId !== PM_REWARD_LIB_CHAIN ||
		scope.stop !== true || scope.quiescent !== true || typeof scope.evidenceSha256 !== 'string' ||
		!SHA256.test(scope.evidenceSha256) || /^0+$/.test(scope.evidenceSha256)) {
		throw denied('RewardLib approval is missing authoritative CL stop and quiescence evidence')
	}
	if (typeof scope.observedAt !== 'number' || !Number.isSafeInteger(scope.observedAt) ||
		typeof row.expiresAt !== 'number' || !Number.isSafeInteger(row.expiresAt) ||
		scope.observedAt > now || row.expiresAt <= now || row.expiresAt - scope.observedAt > MAX_AGE_MS) {
		throw denied('RewardLib CL stop approval has expired or is not current')
	}
	if (typeof row.nonce !== 'number' || !Number.isSafeInteger(row.nonce) || row.nonce < 0 || row.nonce >= Number.MAX_SAFE_INTEGER ||
		typeof row.unsignedHash !== 'string' || !HASH.test(row.unsignedHash) ||
		(operation !== PM_VDR_UPGRADE_OPERATION && getCreateAddress({ from: PM_REWARD_LIB_FROM, nonce: row.nonce }) !== row.expectedCreate)) {
		throw denied('RewardLib approval nonce, unsigned hash or CREATE address does not match')
	}
	return {
		ticketId: label(row.ticketId), stopGeneration: label(row.stopGeneration), operator: label(row.operator), instance, expiresAt: row.expiresAt,
		scope: { client: 'vdr-payout', array: 'beamio_vdr_payout', chainId: PM_REWARD_LIB_CHAIN, stop: true,
			quiescent: true, evidenceSha256: scope.evidenceSha256, observedAt: scope.observedAt },
		unsignedHash: row.unsignedHash.toLowerCase(),
		// The historical journal uses this field for the resulting address.
		expectedCreate: operation === PM_VDR_UPGRADE_OPERATION ? VDR_NEXT_IMPLEMENTATION : row.expectedCreate as string, nonce: row.nonce,
		gasLimit: uint(row.gasLimit, 'gasLimit'), maxFeePerGas: uint(row.maxFeePerGas, 'maxFeePerGas'),
		maxPriorityFeePerGas: uint(row.maxPriorityFeePerGas, 'maxPriorityFeePerGas'), maxTotalFee: uint(row.maxTotalFee, 'maxTotalFee'),
		fileSha256: createHash('sha256').update(bytes).digest('hex'),
	}
}

export function getProtectedRewardLibApproval(instance: string,
	operation: FixedPmOperation = PM_REWARD_LIB_OPERATION): RewardLibApproval {
	const approvalPath = FIXED_PM[operation].approvalPath
	// Only the host operator can publish this ticket. The admin RPC never accepts it
	// or its quiescence evidence in request arguments.
	try {
		for (let dir = dirname(approvalPath); ; dir = dirname(dir)) {
			const stat = lstatSync(dir)
			if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o022) !== 0) {
				throw denied('untrusted RewardLib approval directory')
			}
			if (dir === '/') break
		}
		const fd = openSync(approvalPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
		try {
			const stat = fstatSync(fd)
			if (!stat.isFile() || stat.uid !== 0 || stat.nlink !== 1 || (stat.mode & 0o022) !== 0 ||
				stat.size <= 0 || stat.size > APPROVAL_LIMIT) throw denied('untrusted RewardLib approval file')
			const bytes = Buffer.alloc(APPROVAL_LIMIT + 1)
			let offset = 0
			while (offset < bytes.length) {
				const count = readSync(fd, bytes, offset, bytes.length - offset, offset)
				if (count === 0) break
				offset += count
			}
			const after = fstatSync(fd)
			if (offset !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
				throw denied('RewardLib approval changed while being read')
			}
			return parseRewardLibApproval(bytes.subarray(0, offset), instance, Date.now(), operation)
		} finally { closeSync(fd) }
	} catch {
		throw denied('trusted, current RewardLib approval with CL stop evidence is unavailable')
	}
}

export function rewardLibStorageMayContain(path: string): boolean {
	try {
		lstatSync(path)
		return true
	} catch (error) {
		// Only a missing entry in an observable parent proves absence.
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true
		try { return !statSync(dirname(path)).isDirectory() } catch { return true }
	}
}

export function makeRewardLibTransaction(approval: Pick<RewardLibApproval,
	'nonce' | 'unsignedHash' | 'gasLimit' | 'maxFeePerGas' | 'maxPriorityFeePerGas' | 'maxTotalFee'>,
	operation: FixedPmOperation = PM_REWARD_LIB_OPERATION): Transaction {
	const fixed = FIXED_PM[operation]
	const bytes = Buffer.from(fixed.data.slice(2), 'hex')
	if (bytes.length !== fixed.length || createHash('sha256').update(bytes).digest('hex') !== fixed.sha256) {
		throw denied('frozen RewardLib initcode does not match')
	}
	if (approval.gasLimit <= 0n || approval.maxFeePerGas <= 0n ||
		approval.maxPriorityFeePerGas < 0n || approval.maxPriorityFeePerGas > approval.maxFeePerGas ||
		approval.gasLimit * approval.maxFeePerGas > approval.maxTotalFee) throw denied('RewardLib fees exceed the approval')
	const tx = Transaction.from({
		type: 2, chainId: PM_REWARD_LIB_CHAIN, to: fixed.to, value: 0n, nonce: approval.nonce,
		data: fixed.data, accessList: [], gasLimit: approval.gasLimit,
		maxFeePerGas: approval.maxFeePerGas, maxPriorityFeePerGas: approval.maxPriorityFeePerGas,
	})
	if (tx.unsignedHash.toLowerCase() !== approval.unsignedHash) throw denied('RewardLib unsigned transaction digest mismatch')
	return tx
}

/** Internal only: archive the transaction after recovering its exact production signer. */
export function verifiedRewardLibRaw(raw: string, expectedSigner: string, unsignedHash: string,
	operation: FixedPmOperation = PM_REWARD_LIB_OPERATION): Transaction {
	try {
		const tx = Transaction.from(raw)
		if (tx.isSigned() && tx.from === getAddress(expectedSigner) && tx.type === 2 && tx.chainId === BigInt(PM_REWARD_LIB_CHAIN) &&
			tx.to === FIXED_PM[operation].to && tx.value === 0n && tx.data === FIXED_PM[operation].data && tx.accessList?.length === 0 &&
			tx.unsignedHash.toLowerCase() === unsignedHash) return tx
	} catch { /* Never copy a parser's input-dependent diagnostics into an admin reply. */ }
	throw denied('signed RewardLib transaction failed local verification')
}

function fsyncParent(path: string): void {
	const parent = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY)
	try { fsyncSync(parent) } finally { closeSync(parent) }
}

/** Prevent duplicate key use by two candidate processes; the journal owns the nonce. */
export function claimRewardLibOperation(path: string): void {
	const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
	try { fsyncSync(fd) } finally { closeSync(fd) }
	fsyncParent(path)
}

export function requireRewardLibClaim(path: string): void {
	try {
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
		try {
			const marker = fstatSync(fd)
			if (marker.isFile() && marker.uid === process.getuid?.() && (marker.mode & 0o077) === 0 &&
				marker.nlink === 1 && marker.size === 0) return
		} finally { closeSync(fd) }
	} catch { /* Paths and file diagnostics are private. */ }
	throw denied('fixed PM claim marker is untrusted')
}

/** Separate from the shared transaction journal so legacy tooling cannot read signed bytes. */
export function persistRewardLibRaw(path: string, raw: string): void {
	const temporary = path + '.' + randomUUID()
	try {
		const fd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
		try {
			writeFileSync(fd, raw + '\n')
			fsyncSync(fd)
		} finally { closeSync(fd) }
		// The final name is write-once. Unlike rename, link refuses to replace it.
		linkSync(temporary, path)
		unlinkSync(temporary)
		fsyncParent(path)
	} catch {
		try { unlinkSync(temporary) } catch { /* the state remains UNKNOWN */ }
		throw denied('signed RewardLib transaction could not be archived')
	}
}

export function sameRewardLibArchive(path: string, from: string, unsignedHash: string, hash?: string, durable = false,
	operation: FixedPmOperation = PM_REWARD_LIB_OPERATION, nonce?: number): string {
	// The implementation is much larger than the RewardLib. Keep the old archive
	// limit and use a narrowly bounded size for this second fixed transaction.
	const archiveLimit = operation === PM_VDR_IMPLEMENTATION_OPERATION ? 2 * FIXED_PM[operation].length + 1024 : APPROVAL_LIMIT
	try {
		const fd = openSync(path, (durable ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK)
		try {
			const stat = fstatSync(fd)
			if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 ||
				stat.nlink !== 1 || stat.size <= 0 || stat.size > archiveLimit) throw denied('untrusted signed archive')
			const bytes = Buffer.alloc(stat.size + 1)
			let offset = 0
			while (offset < bytes.length) {
				const count = readSync(fd, bytes, offset, bytes.length - offset, offset)
				if (count === 0) break
				offset += count
			}
			const after = fstatSync(fd)
			if (offset !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
				throw denied('signed archive changed while being read')
			}
			const raw = bytes.subarray(0, offset).toString('utf8').trim()
			const tx = verifiedRewardLibRaw(raw, from, unsignedHash, operation)
			if (!tx.hash || (hash && tx.hash !== hash) || (nonce !== undefined && tx.nonce !== nonce)) {
				throw denied('signed archive hash or nonce does not match')
			}
			if (durable) {
				fsyncSync(fd)
				fsyncParent(path)
				const entry = lstatSync(path)
				if (entry.dev !== stat.dev || entry.ino !== stat.ino || entry.size !== stat.size ||
					entry.mtimeMs !== stat.mtimeMs || entry.ctimeMs !== stat.ctimeMs) throw denied('signed archive changed while syncing')
			}
			return tx.hash
		} finally { closeSync(fd) }
	} catch {
		throw denied('signed RewardLib transaction is unavailable or cannot be recovered')
	}
}
