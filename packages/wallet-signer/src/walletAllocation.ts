import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
	closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync,
	renameSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { canonicalHash } from './canonical'
import { ErrorCode, SignerError } from './errors'
import type { HdRoot } from './hd'
import type { Keyring } from './keyring'
import {
	activeArray, ARRAY_NAME_RE, bodyOf, checkChains, checkCount, childAt, MAX_HD_CHILD, nextAccount,
	signRegistry, validChild, verifyRegistry, type KeyArray, type RegistryBody, type RegistryFile, type WalletAllocation,
} from './registry'

/** Optional external generation anchor. When omitted, the signed registry.json is the sole authority. */
export type AllocationConfig = {
	anchorFile?: string
	/** Override the Linux flock for unit tests / macOS. Production leaves this unset. */
	acquireLock?: RegistryLockFn
}
export type RegistryLockFn = (fd: number, exclusive: boolean) => void | (() => void)

type Head = { generation: number; digest: string }
type Anchor = { v: 1; legacyHighWater: number; head: Head; pending?: Head }
type Command =
	| { operation: 'add'; name: string; count: number; chains: number[] }
	| { operation: 'grow'; name: string; count: number }
	| { operation: 'rotate'; name: string }
	| { operation: 'cl'; name: string; account: number; position: number; legacyAddress?: string }
type ClOccupation = { name:string; account:number; position:number; child:number; address:string }
type Change<T> = (file: RegistryFile, floor: number) => { body?: RegistryBody; result: T }
type LockMode = 'registry-only' | 'anchored'

const DIGEST = /^0x[0-9a-f]{64}$/
const VALID_ID = /^[a-zA-Z0-9_-]{8,96}$/
const READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

function refused(message: string): never {
	throw new SignerError(ErrorCode.POLICY_DENIED,message)
}

function syncDirectory(dir: string): void {
	const fd = openSync(dir,READ | constants.O_DIRECTORY)
	try { fsyncSync(fd) } finally { closeSync(fd) }
}

function syncFile(path: string): void {
	const fd = openSync(path,READ)
	try { secureDescriptor(fd,0o077); fsyncSync(fd) } finally { closeSync(fd) }
}

function privateDirectory(file: string): void {
	const path = dirname(file)
	if (!isAbsolute(file) || realpathSync(path) !== path) refused('wallet allocation path is not canonical')
	const state = lstatSync(path)
	if (!state.isDirectory() || state.uid !== (process.geteuid?.() ?? -1) || (state.mode & 0o077) !== 0) {
		refused('wallet allocation directory is not private')
	}
}

function secureDescriptor(fd: number, mask: number): void {
	const state = fstatSync(fd)
	if (!state.isFile() || state.nlink !== 1 || state.uid !== (process.geteuid?.() ?? -1) || (state.mode & mask) !== 0) {
		refused('wallet allocation file is not private')
	}
}

function read<T>(file: string, exactPrivate: boolean): T {
	const fd = openSync(file,READ)
	try {
		secureDescriptor(fd,exactPrivate ? 0o077 : 0o037)
		if (fstatSync(fd).size > 64*1024*1024) refused('wallet allocation file exceeds its size limit')
		return JSON.parse(readFileSync(fd,'utf8')) as T
	} finally { closeSync(fd) }
}

function optional<T>(file: string, exactPrivate: boolean): T | undefined {
	try { return read<T>(file,exactPrivate) }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
		return undefined
	}
}

function writeNew(path: string, value: unknown): void {
	const fd = openSync(path,constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,0o600)
	try { writeFileSync(fd,JSON.stringify(value)+'\n'); fsyncSync(fd) }
	finally { closeSync(fd) }
	syncDirectory(dirname(path))
}

function writeAnchor(path: string, value: Anchor): void {
	const temp = path + '.' + randomUUID() + '.tmp'
	writeNew(temp,value)
	renameSync(temp,path)
	syncDirectory(dirname(path))
}

function match(file: RegistryFile, head: Head): boolean {
	return (file.allocation?.generation ?? 0) === head.generation && canonicalHash(file) === head.digest
}

function validHead(head: Head | undefined): boolean {
	return Boolean(head && Number.isSafeInteger(head.generation) && head.generation >= 0 && DIGEST.test(head.digest))
}

/** Max child across every array (active + retired). Used as V1→V2 floor when no external anchor is configured. */
export function registryFloor(file: RegistryFile): number {
	if (file.allocation) return file.allocation.legacyHighWater
	let max = -1
	for (const array of file.arrays) {
		for (let position = 0; position < array.count; position++) {
			const child = childAt(array,position)
			if (child > max) max = child
		}
	}
	return max < 0 ? 0 : max
}

function copyBody(file: RegistryFile | RegistryBody): RegistryBody {
	const body = bodyOf(file)
	return {
		...body,
		arrays: body.arrays.map((array) => ({
			...array,
			addresses: [...array.addresses],
			...(array.children ? { children: [...array.children] } : {}),
		})),
		...(body.allocation ? {
			allocation: { ...body.allocation, requests: body.allocation.requests.map((request) => ({
				...request,
				members: request.members.map((member) => ({ ...member })),
			})) },
		} : {}),
	}
}

function promote(file: RegistryFile, legacyHighWater: number): RegistryBody {
	const body = copyBody(file)
	if (body.allocation) return body
	const arrays = body.arrays.map((array) => ({ ...array, children: array.addresses.map((_address,index) => index) }))
	if (arrays.some((array) => array.count-1 > legacyHighWater)) refused('approved child watermark omits existing wallets')
	return {
		...body, version:2, arrays,
		allocation:{ generation:0, parent:canonicalHash(file), legacyHighWater, highWater:legacyHighWater, requests:[] },
	}
}

function activate(array: KeyArray, allocation: WalletAllocation): void {
	if (array.count !== allocation.position || array.account !== allocation.account || array.name !== allocation.name) {
		refused('wallet allocation no longer matches the array')
	}
	for (const { address, child } of allocation.members) {
		array.addresses.push(address)
		array.children!.push(child)
	}
	array.count = array.addresses.length
	allocation.state = 'active'
}

function linuxFlock(fd: number, exclusive: boolean, flockPath: string): void {
	const obtained = spawnSync(flockPath,['-w','2','-E','73',exclusive ? '-x' : '-s','3'],{
		stdio:['ignore','ignore','ignore',fd],env:{PATH:'/usr/bin:/bin',LC_ALL:'C'},timeout:3000,
	})
	if (obtained.status !== 0) refused('wallet allocation lock is unavailable')
}

/**
 * Process-local lock for unit tests (macOS / environments without /usr/bin/flock).
 * Production Linux keeps linuxFlock. Cross-process flock concurrency is exercised on .15.
 */
export function createProcessLocalLock(): RegistryLockFn {
	return (_fd: number, _exclusive: boolean) => {
		// Single-threaded Node serializes withRegistryLock bodies; fd close releases a real flock.
	}
}

function defaultAcquireLock(flockPath: string): RegistryLockFn {
	if (process.platform === 'linux') {
		if (!existsSync(flockPath)) return () => refused('wallet allocation lock is unavailable')
		return (fd,exclusive) => linuxFlock(fd,exclusive,flockPath)
	}
	return createProcessLocalLock()
}

export class WalletAllocator {
	private readonly staged: string
	private readonly lock: string
	private readonly acquireLock: RegistryLockFn
	/** Process-local monotonic high water for registry-only rollback detection (not persisted). */
	private seenGeneration = 0
	private seenHighWater = 0
	private seenDigest = ''

	private readonly registry: string
	private readonly flockPath: string
	constructor(registry: string, private readonly config?: AllocationConfig, options: { flockPath?: string } = {}) {
		this.registry = join(realpathSync(dirname(registry)),basename(registry))
		this.staged = this.registry + '.allocation-next'
		this.lock = this.registry + '.allocation-lock'
		this.flockPath = options.flockPath ?? '/usr/bin/flock'
		this.acquireLock = config?.acquireLock ?? defaultAcquireLock(this.flockPath)
	}

	initialize(hd: HdRoot): RegistryFile {
		try {
			return this.withRegistryLock(true,(mode,anchorFile) => {
				const file = mode === 'anchored' ? this.recoverAnchored(anchorFile!,hd).file : this.recoverRegistryOnly(hd).file
				this.noteSeen(file)
				return file
			})
		} catch (error) {
			if (error instanceof SignerError) throw error
			refused('wallet allocation registry could not be initialized')
		}
	}

	nextChildWindow(hd: HdRoot, size = 16): number[] {
		if (!Number.isInteger(size) || size < 1 || size > 16) refused('wallet allocation probe window is invalid')
		const file = this.withCurrentRegistry((current) => current)
		const floor = file.allocation?.highWater ?? registryFloor(file)
		return Array.from({ length: size }, (_unused,index) => floor + index + 1).filter((child) => child <= MAX_HD_CHILD)
	}

	private withRegistryLock<T>(exclusive: boolean, invoke: (mode: LockMode, anchorFile?: string) => T): T {
		const anchorFile = this.config?.anchorFile
		// Same-directory anchors are refused (they share the restore domain). Missing anchor is the registry-only path.
		if (anchorFile && dirname(anchorFile) === dirname(this.registry)) {
			refused('wallet allocation authority is not configured')
		}
		privateDirectory(this.registry)
		if (anchorFile) privateDirectory(anchorFile)
		const lock = openSync(this.lock,constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,0o600)
		let release: void | (() => void) = undefined
		try {
			secureDescriptor(lock,0o077)
			release = this.acquireLock(lock,exclusive)
			const currentLock = lstatSync(this.lock)
			const held = fstatSync(lock)
			if (currentLock.dev !== held.dev || currentLock.ino !== held.ino) refused('wallet allocation lock identity changed')
			return invoke(anchorFile ? 'anchored' : 'registry-only', anchorFile)
		} finally {
			try { if (typeof release === 'function') release() }
			finally { closeSync(lock) }
		}
	}

	withCurrentRegistry<T>(invoke: (file: RegistryFile) => T): T {
		try {
			return this.withRegistryLock(false,(mode,anchorFile) => {
				const file = read<RegistryFile>(this.registry,false)
				if (mode === 'anchored') {
					const anchor = this.readAnchor(anchorFile!)
					if (anchor.pending || !match(file,anchor.head)) refused('active wallet registry generation is uncertain')
				} else {
					this.assertNotRolledBack(file)
					this.noteSeen(file)
				}
				return invoke(file)
			})
		} catch (error) {
			if (error instanceof SignerError) throw error
			refused('active wallet registry authority is unavailable')
		}
	}

	private transaction<T>(hd: HdRoot, keyring: Keyring, change: Change<T>): { file: RegistryFile; result: T } {
		try {
			return this.withRegistryLock(true,(mode,anchorFile) => {
				if (mode === 'anchored') {
					const { file, anchor } = this.recoverAnchored(anchorFile!,hd)
					const { body, result } = change(file,anchor.legacyHighWater)
					if (!body) return { file,result }
					const ledger = body.allocation!
					ledger.generation = anchor.head.generation+1
					ledger.parent = anchor.head.digest
					body.updatedAt = new Date().toISOString()
					const next = signRegistry(keyring,body)
					this.verify(next,hd)
					const head = { generation:ledger.generation,digest:canonicalHash(next) }
					this.writeStagedAtomic(next)
					this.commitAnchored(anchorFile!,anchor,head)
					this.noteSeen(next)
					return { file:next,result }
				}
				const { file, floor } = this.recoverRegistryOnly(hd)
				// Parent digest must be taken before change(): grow/activate mutate array
				// copies; hashing afterwards would bind parent to a never-on-disk shape.
				const priorDigest = canonicalHash(file)
				const priorGeneration = file.allocation?.generation ?? 0
				const { body, result } = change(file,floor)
				if (!body) return { file,result }
				const ledger = body.allocation!
				ledger.generation = priorGeneration+1
				ledger.parent = priorDigest
				body.updatedAt = new Date().toISOString()
				const next = signRegistry(keyring,body)
				this.verify(next,hd)
				this.writeStagedAtomic(next)
				renameSync(this.staged,this.registry)
				syncDirectory(dirname(this.registry))
				this.noteSeen(next)
				return { file:next,result }
			})
		} catch (error) {
			if (error instanceof SignerError) throw error
			refused('wallet allocation state cannot be safely verified or written')
		}
	}

	private verify(file: RegistryFile, hd: HdRoot): void {
		if (verifyRegistry(file,hd).length !== 0) refused('wallet allocation registry signature or coordinates do not match')
	}

	private assertNotRolledBack(file: RegistryFile): void {
		const generation = file.allocation?.generation ?? 0
		const highWater = file.allocation?.highWater ?? registryFloor(file)
		const digest = canonicalHash(file)
		if (this.seenGeneration === 0 && this.seenHighWater === 0 && this.seenDigest === '') return
		if (generation < this.seenGeneration || highWater < this.seenHighWater) {
			refused('wallet allocation registry rollback detected')
		}
		if (generation === this.seenGeneration && this.seenDigest !== '' && digest !== this.seenDigest) {
			refused('wallet allocation registry rollback detected')
		}
	}

	private noteSeen(file: RegistryFile): void {
		const generation = file.allocation?.generation ?? 0
		const highWater = file.allocation?.highWater ?? registryFloor(file)
		const digest = canonicalHash(file)
		this.assertNotRolledBack(file)
		if (generation > this.seenGeneration || (generation === this.seenGeneration && highWater >= this.seenHighWater)) {
			this.seenGeneration = generation
			this.seenHighWater = highWater
			this.seenDigest = digest
		}
	}

	/** Atomically stage the next registry: temp → fsync → rename → directory fsync. */
	private writeStagedAtomic(value: unknown): void {
		const temp = this.staged + '.' + randomUUID() + '.tmp'
		writeNew(temp,value)
		renameSync(temp,this.staged)
		syncDirectory(dirname(this.staged))
	}

	private readAnchor(anchorFile: string): Anchor {
		const anchor = read<Anchor>(anchorFile,true)
		if (!anchor || anchor.v !== 1 || !validChild(anchor.legacyHighWater) || !validHead(anchor.head) ||
			(anchor.pending !== undefined && (!validHead(anchor.pending) || anchor.pending.generation !== anchor.head.generation+1))) {
			refused('wallet allocation generation anchor is invalid')
		}
		return anchor
	}

	private recoverAnchored(anchorFile: string, hd: HdRoot): { file: RegistryFile; anchor: Anchor } {
		let anchor = this.readAnchor(anchorFile)
		let file = read<RegistryFile>(this.registry,false)
		this.verify(file,hd)
		const staged = optional<RegistryFile>(this.staged,true)
		if (!match(file,anchor.head) && !(anchor.pending && match(file,anchor.pending))) {
			refused('wallet allocation registry has a stale or unknown generation')
		}
		if (staged) {
			this.verify(staged,hd)
			if (!match(file,anchor.head) || staged.allocation?.parent !== anchor.head.digest ||
				staged.allocation.generation !== anchor.head.generation+1 ||
				staged.allocation.legacyHighWater !== anchor.legacyHighWater) refused('staged wallet allocation has the wrong parent')
			const head = { generation:staged.allocation.generation,digest:canonicalHash(staged) }
			if (anchor.pending && !match(staged,anchor.pending)) refused('staged wallet allocation differs from its prepared anchor')
			syncFile(this.staged)
			syncDirectory(dirname(this.staged))
			this.commitAnchored(anchorFile,anchor,head)
			file = staged
			anchor = { v:1,legacyHighWater:anchor.legacyHighWater,head }
		} else if (anchor.pending) {
			if (!match(file,anchor.pending)) refused('prepared wallet allocation has no matching registry')
			syncDirectory(dirname(this.registry))
			anchor = { v:1,legacyHighWater:anchor.legacyHighWater,head:anchor.pending }
			writeAnchor(anchorFile,anchor)
		}
		if (file.version === 2 && file.allocation!.legacyHighWater !== anchor.legacyHighWater) {
			refused('wallet allocation generation has the wrong legacy watermark')
		}
		return { file,anchor }
	}

	private recoverRegistryOnly(hd: HdRoot): { file: RegistryFile; floor: number } {
		let file = read<RegistryFile>(this.registry,false)
		this.verify(file,hd)
		this.assertNotRolledBack(file)
		const staged = optional<RegistryFile>(this.staged,true)
		if (staged) {
			this.verify(staged,hd)
			const parentDigest = canonicalHash(file)
			const parentGeneration = file.allocation?.generation ?? 0
			if (staged.allocation?.parent !== parentDigest || staged.allocation.generation !== parentGeneration+1) {
				refused('staged wallet allocation has the wrong parent')
			}
			// Prior process stopped after staging: finish the durable rename without reallocating.
			syncFile(this.staged)
			syncDirectory(dirname(this.staged))
			renameSync(this.staged,this.registry)
			syncDirectory(dirname(this.registry))
			file = staged
		}
		this.noteSeen(file)
		return { file, floor: registryFloor(file) }
	}

	private commitAnchored(anchorFile: string, anchor: Anchor, head: Head): void {
		if (!anchor.pending) writeAnchor(anchorFile,{ ...anchor,pending:head })
		renameSync(this.staged,this.registry)
		syncDirectory(dirname(this.registry))
		writeAnchor(anchorFile,{ v:1,legacyHighWater:anchor.legacyHighWater,head })
	}

	reserve(requestId: string, command: Command, hd: HdRoot, keyring: Keyring, safeChildren?: number[]) {
		const internal = command.operation === 'cl'
		if (!(internal ? requestId === 'cl:'+command.account+':'+command.position : VALID_ID.test(requestId))) refused('a stable wallet allocation requestId is required')
		if (!ARRAY_NAME_RE.test(command.name)) refused('wallet array name is invalid')
		return this.transaction(hd,keyring,(file,floor) => {
			const body = promote(file,floor)
			const ledger = body.allocation!
			const fingerprint = canonicalHash(command.operation === 'add' ? { ...command,chains:checkChains(command.chains) } : command)
			const prior = ledger.requests.find((request) => request.requestId === requestId)
			if (prior) {
				if (prior.fingerprint !== fingerprint) refused('wallet allocation requestId has different parameters')
				return { result:prior }
			}
			const old = activeArray(body,command.name)
			let array = old
			let count: number
			if (command.operation === 'add' || command.operation === 'rotate') {
				if (command.operation === 'add' && old || command.operation === 'rotate' && !old) refused('wallet array lifecycle does not permit the operation')
				count = command.operation === 'add' ? checkCount(command.count) : old!.count
				const now = new Date().toISOString()
				array = {
					name:command.name,account:nextAccount(body),count:0,
					chains:command.operation === 'add' ? checkChains(command.chains) : old!.chains,
					addresses:[],children:[],status:'active',createdAt:now,
				}
				if (old) { old.status = 'retired'; old.retiredAt = now; array.replaces = old.account }
				body.arrays.push(array)
			} else {
				if (!array) refused('active wallet array is missing')
				if (command.operation === 'cl' && (array.account !== command.account || array.count !== command.position)) {
					refused('wallet allocation no longer matches the CL array')
				}
				count = command.operation === 'grow' ? checkCount(command.count)-array.count : 1
			}
			const legacyAddress = command.operation === 'cl' ? command.legacyAddress : undefined
			if (!array || !validChild(array.account) || count < 1 || array.count+count > 64 ||
				(legacyAddress === undefined && (safeChildren === undefined ? ledger.highWater+count > MAX_HD_CHILD : safeChildren.length < count))) {
				refused('wallet allocation exceeds the array or HD child limit')
			}
			const position = array.count
			const members = []
			if (legacyAddress !== undefined) {
				if (position > ledger.legacyHighWater || hd.address(array.account,position) !== legacyAddress) {
					refused('legacy CL wallet is outside the corroborated occupation')
				}
				members.push({ child:position,address:legacyAddress })
			} else {
				const candidates = safeChildren?.filter((child) => validChild(child) && child > ledger.highWater) ?? []
				if (safeChildren !== undefined && candidates.length < count) refused('safe wallet allocation probe became stale')
				for (let offset = 0; offset < count; offset++) {
					const child = safeChildren === undefined ? ledger.highWater + 1 : candidates[offset]!
					ledger.highWater = child
					const address = hd.address(array.account,child)
					members.push({ child,address })
				}
			}
			const result: WalletAllocation = {
				requestId,fingerprint,operation:command.operation,name:command.name,account:array.account,
				position,members,state:'reserved',...(legacyAddress === undefined ? {} : { legacy:true }),
			}
			if (!internal) activate(array,result)
			ledger.requests.push(result)
			return { body,result }
		})
	}

	private clOccupation(body: RegistryBody, requestId: string, subject: ClOccupation) {
		const result = body.allocation?.requests.find((request) => request.requestId === requestId)
		const array = activeArray(body,subject.name)
		if (!result || !array || result.operation !== 'cl' || result.name !== subject.name || result.account !== subject.account ||
			result.position !== subject.position || result.members[0]?.child !== subject.child ||
			result.members[0]?.address !== subject.address || array.account !== subject.account) {
			refused('CL wallet activation does not match its signed occupation')
		}
		return { result,array }
	}

	confirm(requestId: string, subject: ClOccupation, hd: HdRoot, keyring: Keyring): void {
		this.transaction(hd,keyring,(file) => ({ result:this.clOccupation(file,requestId,subject) }))
	}

	activate(requestId: string, subject: ClOccupation, hd: HdRoot, keyring: Keyring) {
		return this.transaction(hd,keyring,(file) => {
			const body = copyBody(file)
			const { result,array } = this.clOccupation(body,requestId,subject)
			if (result.state === 'active') {
				if (childAt(array,subject.position) !== subject.child || array.addresses[subject.position] !== subject.address) {
					refused('active CL wallet does not match its signed occupation')
				}
				return { result }
			}
			activate(array,result)
			return { body,result }
		})
	}
}
