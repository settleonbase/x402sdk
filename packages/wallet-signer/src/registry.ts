import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { TypedDataEncoder, getAddress, recoverAddress } from 'ethers'
import { canonicalHash } from './canonical'
import { ATTESTOR_ACCOUNT, FIRST_ARRAY_ACCOUNT, HdRoot, PM_ACCOUNT } from './hd'
import type { Keyring } from './keyring'

export type ArrayStatus = 'active' | 'retired'

/** One named key array, e.g. `settle_contractAdmin` → account 10, 4 keys. Names follow master.json. */
export const MAX_HD_CHILD = 2 ** 31 - 1

export type KeyArray = {
	name: string
	account: number
	count: number
	chains: number[]
	status: ArrayStatus
	addresses: string[]
	children?: number[]
	createdAt: string
	/** Account number this array replaced (rotation). */
	replaces?: number
	retiredAt?: string
}

export type WalletAssignment = { child: number; address: string }
export type WalletAllocation = {
	requestId: string
	fingerprint: string
	operation: 'add' | 'grow' | 'rotate' | 'cl'
	name: string
	account: number
	position: number
	members: WalletAssignment[]
	state: 'active' | 'reserved'
	legacy?: true
}
export type AllocationLedger = {
	generation: number
	parent: string
	legacyHighWater: number
	highWater: number
	requests: WalletAllocation[]
}

export type RegistryBody = {
	version: 1 | 2
	allocation?: AllocationLedger
	pm: string
	attestor: string
	arrays: KeyArray[]
	updatedAt: string
}

export type RegistryFile = RegistryBody & { attestation: string }

const DOMAIN = { name: 'wallet-signer-registry', version: '1' }
const TYPES = { Registry: [{ name: 'contentHash', type: 'bytes32' }] }
export const ARRAY_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

export function validChild(index: unknown): index is number {
	return typeof index === 'number' && Number.isInteger(index) && index >= 0 && index <= MAX_HD_CHILD
}

export function childAt(array: KeyArray, position: number): number {
	return array.children === undefined ? position : array.children[position]!
}

export function registryDigest(body: RegistryBody): string {
	return TypedDataEncoder.hash(DOMAIN, TYPES, { contentHash: canonicalHash(body) })
}

export function bodyOf(file: RegistryFile | RegistryBody): RegistryBody {
	const { attestation: _a, ...body } = file as RegistryFile
	return body as RegistryBody
}

export function signRegistry(keyring: Keyring, body: RegistryBody): RegistryFile {
	const sig = keyring.signDigest(keyring.attestorAddress, registryDigest(body)).serialized
	return { ...body, attestation: sig }
}

/** Returns a list of problems; empty means the registry matches this mnemonic. */
export function verifyRegistry(file: RegistryFile, hd: HdRoot): string[] {
	const problems: string[] = []
	const pm = hd.address(PM_ACCOUNT, 0)
	const attestor = hd.address(ATTESTOR_ACCOUNT, 0)
	if (getAddress(file.pm) !== pm) problems.push('pm address does not match mnemonic')
	if (getAddress(file.attestor) !== attestor) problems.push('attestor address does not match mnemonic')
	try {
		const signer = recoverAddress(registryDigest(bodyOf(file)), file.attestation)
		if (signer !== attestor) problems.push('attestation not signed by attestor')
	} catch {
		problems.push('attestation unreadable')
	}
	const seenNames = new Set<string>()
	const seenAccounts = new Set<number>()
	const seenAddresses = new Set([pm,attestor])
	if ((file.version !== 1 && file.version !== 2) || (file.version === 2) !== Boolean(file.allocation)) problems.push('unsupported registry version')
	for (const arr of file.arrays) {
		if (!ARRAY_NAME_RE.test(arr.name)) problems.push(`bad array name ${arr.name}`)
		if (seenNames.has(arr.name) && arr.status === 'active') problems.push(`duplicate active array ${arr.name}`)
		if (arr.status === 'active') seenNames.add(arr.name)
		if (!validChild(arr.account) || arr.account < FIRST_ARRAY_ACCOUNT) problems.push('array has a reserved or invalid account')
		if (seenAccounts.has(arr.account)) problems.push('array account repeated')
		seenAccounts.add(arr.account)
		if (!Number.isSafeInteger(arr.count) || arr.count < 1 || arr.count > 64 || !Array.isArray(arr.addresses) ||
			arr.addresses.length !== arr.count || (file.version === 2 &&
			(!Array.isArray(arr.children) || arr.children.length !== arr.count)) || (file.version === 1 && arr.children !== undefined)) {
			problems.push('array member count or child coordinates mismatch')
			continue
		}
		const localChildren = new Set<number>()
		for (let i = 0; i < arr.count; i++) {
			const child = childAt(arr,i)
			const address = getAddress(arr.addresses[i]!)
			if (!validChild(child) || localChildren.has(child) || seenAddresses.has(address) ||
				!validChild(arr.account) || hd.address(arr.account,child) !== address) {
				problems.push('array address or child does not match the original root')
			}
			localChildren.add(child)
			seenAddresses.add(address)
		}
	}
	if (file.version === 2 && file.allocation) verifyAllocation(file,hd,seenAddresses,problems)
	return problems
}

function verifyAllocation(file: RegistryFile, hd: HdRoot, registered: Set<string>, problems: string[]): void {
	const ledger = file.allocation!
	if (!Number.isSafeInteger(ledger.generation) || ledger.generation < 1 || !/^0x[0-9a-f]{64}$/.test(ledger.parent) ||
		!validChild(ledger.legacyHighWater) || !validChild(ledger.highWater) ||
		ledger.highWater < ledger.legacyHighWater || !Array.isArray(ledger.requests)) {
		problems.push('wallet allocation ledger invalid')
		return
	}
	const ids = new Set<string>()
	const assignedChildren = new Set<number>()
	const claimedCoordinates = new Set<string>()
	const reserved = new Set<string>()
	const activeCoordinates = new Set<string>()
	let last = ledger.legacyHighWater
	for (const item of ledger.requests) {
		const array = file.arrays.find((entry) => entry.account === item.account && entry.name === item.name)
		const idMatches = item.operation === 'cl' ? item.requestId === 'cl:'+item.account+':'+item.position
			: /^[a-zA-Z0-9_-]{8,96}$/.test(item.requestId)
		if (!array || !idMatches || ids.has(item.requestId) ||
			!/^0x[0-9a-f]{64}$/.test(item.fingerprint) || !['add','grow','rotate','cl'].includes(item.operation) ||
			!Number.isInteger(item.position) || item.position < 0 || !Array.isArray(item.members) || item.members.length === 0 ||
			!['active','reserved'].includes(item.state) || (item.state === 'reserved' &&
				(item.operation !== 'cl' || item.members.length !== 1 || item.position !== array.count || array.status !== 'active')) ||
			(item.legacy !== undefined && (item.legacy !== true || item.operation !== 'cl' || item.members.length !== 1))) {
			problems.push('wallet allocation request invalid')
			continue
		}
		ids.add(item.requestId)
		for (const [offset, member] of item.members.entries()) {
			const address = getAddress(member.address)
			const position = item.position + offset
			const coordinate = item.account+':'+member.child
			const occupiesSequence = item.legacy !== true
			// Strictly increasing child sequence: skips are legal; duplicates / regressions are not.
			const badNumber = occupiesSequence ? member.child <= last || assignedChildren.has(member.child)
				: member.child !== item.position || member.child > ledger.legacyHighWater
			if (!validChild(member.child) || badNumber || claimedCoordinates.has(coordinate) ||
				hd.address(item.account,member.child) !== address ||
				(item.state === 'active' ? childAt(array,position) !== member.child || array.addresses[position] !== address
					: registered.has(address) || reserved.has(address))) {
				problems.push('wallet allocation member conflict')
			}
			claimedCoordinates.add(coordinate)
			if (occupiesSequence) {
				assignedChildren.add(member.child)
				last = member.child
			}
			if (item.state === 'active') activeCoordinates.add(item.account+':'+position)
			else reserved.add(address)
		}
	}
	for (const array of file.arrays) {
		for (let position = 0; position < array.count; position++) {
			const child = childAt(array,position)
			if (child > ledger.legacyHighWater && !activeCoordinates.has(array.account+':'+position)) {
				problems.push('new member outside signed occupation ledger')
			}
		}
	}
	if (last !== ledger.highWater) problems.push('wallet allocation high water mismatch')
}

export function loadRegistry(path: string): RegistryFile | null {
	if (!existsSync(path)) return null
	return JSON.parse(readFileSync(path, 'utf8')) as RegistryFile
}

export function saveRegistry(path: string, file: RegistryFile): void {
	const tmp = `${path}.tmp`
	writeFileSync(tmp, `${JSON.stringify(file, null, '\t')}\n`, { mode: 0o640 })
	renameSync(tmp, path)
}

export function emptyRegistry(pm: string, attestor: string): RegistryBody {
	return { version: 1, pm, attestor, arrays: [], updatedAt: new Date().toISOString() }
}

export function activeArray(body: RegistryBody, name: string): KeyArray | undefined {
	return body.arrays.find((a) => a.name === name && a.status === 'active')
}

export function nextAccount(body: RegistryBody): number {
	return body.arrays.reduce((max, a) => Math.max(max, a.account + 1), FIRST_ARRAY_ACCOUNT)
}

export function checkChains(chains: number[]): number[] {
	if (!Array.isArray(chains) || chains.length === 0) throw new Error('chains required')
	for (const c of chains) if (!Number.isInteger(c) || c <= 0) throw new Error(`bad chain id ${c}`)
	return [...new Set(chains)].sort((a, b) => a - b)
}

export function checkCount(count: number): number {
	if (!Number.isInteger(count) || count < 1 || count > 64) throw new Error('count must be 1..64')
	return count
}

/** New array on the next free account. Returns the new body (input is not mutated). */
export function addArray(body: RegistryBody, hd: HdRoot, name: string, count: number, chains: number[]): RegistryBody {
	if (!ARRAY_NAME_RE.test(name)) throw new Error('bad array name')
	if (activeArray(body, name)) throw new Error(`array ${name} already exists`)
	const account = nextAccount(body)
	const n = checkCount(count)
	const addresses = Array.from({ length: n }, (_, i) => hd.address(account, i))
	const arr: KeyArray = { name, account, count: n, chains: checkChains(chains), status: 'active', addresses, createdAt: new Date().toISOString() }
	return { ...body, arrays: [...body.arrays, arr], updatedAt: new Date().toISOString() }
}

/** More keys in the same account. Indexes only grow, never reused. */
export function growArray(body: RegistryBody, hd: HdRoot, name: string, count: number): RegistryBody {
	const arr = activeArray(body, name)
	if (!arr) throw new Error(`no active array ${name}`)
	const n = checkCount(count)
	if (n <= arr.count) throw new Error('count can only grow')
	const addresses = [...arr.addresses]
	for (let i = arr.count; i < n; i++) addresses.push(hd.address(arr.account, i))
	const arrays = body.arrays.map((a) => (a === arr ? { ...a, count: n, addresses } : a))
	return { ...body, arrays, updatedAt: new Date().toISOString() }
}

/** Retire the array's account and give the name a fresh account (same count and chains). */
export function rotateArray(body: RegistryBody, hd: HdRoot, name: string): RegistryBody {
	const arr = activeArray(body, name)
	if (!arr) throw new Error(`no active array ${name}`)
	const now = new Date().toISOString()
	const account = nextAccount(body)
	const addresses = Array.from({ length: arr.count }, (_, i) => hd.address(account, i))
	const arrays = body.arrays.map((a) => (a === arr ? { ...a, status: 'retired' as const, retiredAt: now } : a))
	arrays.push({ name, account, count: arr.count, chains: arr.chains, status: 'active', addresses, createdAt: now, replaces: arr.account })
	return { ...body, arrays, updatedAt: now }
}
