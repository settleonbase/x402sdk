import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
	closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync,
	renameSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { canonicalHash } from './canonical'
import { ErrorCode, SignerError } from './errors'
import type { HdRoot } from './hd'
import type { Keyring } from './keyring'
import {
	activeArray, ARRAY_NAME_RE, bodyOf, checkChains, checkCount, childAt, MAX_HD_CHILD, nextAccount,
	signRegistry, validChild, verifyRegistry, type KeyArray, type RegistryBody, type RegistryFile, type WalletAllocation,
} from './registry'

export type AllocationConfig = { anchorFile: string }
type Head = { generation: number; digest: string }
type Anchor = { v: 1; legacyHighWater: number; head: Head; pending?: Head }
type Command =
	| { operation: 'add'; name: string; count: number; chains: number[] }
	| { operation: 'grow'; name: string; count: number }
	| { operation: 'rotate'; name: string }
	| { operation: 'cl'; name: string; account: number; position: number; legacyAddress?: string }
type ClOccupation = { name:string; account:number; position:number; child:number; address:string }
type Change<T> = (file: RegistryFile, floor: number) => { body?: RegistryBody; result: T }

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

function promote(file: RegistryFile, legacyHighWater: number): RegistryBody {
	const body = bodyOf(file)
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

export class WalletAllocator {
	private readonly staged: string
	private readonly lock: string

	constructor(private readonly registry: string, private readonly config?: AllocationConfig) {
		this.staged = registry + '.allocation-next'
		this.lock = registry + '.allocation-lock'
	}

	private withRegistryLock<T>(exclusive: boolean, invoke: (anchorFile:string) => T): T {
		const anchorFile = this.config?.anchorFile
		if (!anchorFile || dirname(anchorFile) === dirname(this.registry)) refused('wallet allocation authority is not configured')
		privateDirectory(this.registry)
		privateDirectory(anchorFile)
		const lock = openSync(this.lock,constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,0o600)
		try {
			secureDescriptor(lock,0o077)
			const obtained = spawnSync('/usr/bin/flock',['-w','2','-E','73',exclusive ? '-x' : '-s','3'],{
				stdio:['ignore','ignore','ignore',lock],env:{PATH:'/usr/bin:/bin',LC_ALL:'C'},timeout:3000,
			})
			if (obtained.status !== 0) refused('wallet allocation lock is unavailable')
			const currentLock = lstatSync(this.lock)
			const held = fstatSync(lock)
			if (currentLock.dev !== held.dev || currentLock.ino !== held.ino) refused('wallet allocation lock identity changed')
			return invoke(anchorFile)
		} finally { closeSync(lock) }
	}

	withCurrentRegistry<T>(invoke: (file: RegistryFile) => T): T {
		try {
			return this.withRegistryLock(false,(anchorFile) => {
				const anchor = this.readAnchor(anchorFile)
				const file = read<RegistryFile>(this.registry,false)
				if (anchor.pending || !match(file,anchor.head)) refused('active wallet registry generation is uncertain')
				return invoke(file)
			})
		} catch (error) {
			if (error instanceof SignerError) throw error
			refused('active wallet registry authority is unavailable')
		}
	}

	private transaction<T>(hd: HdRoot, keyring: Keyring, change: Change<T>): { file: RegistryFile; result: T } {
		try {
			return this.withRegistryLock(true,(anchorFile) => {
				const { file, anchor } = this.recover(anchorFile,hd)
				const { body, result } = change(file,anchor.legacyHighWater)
				if (!body) return { file,result }
				const ledger = body.allocation!
				ledger.generation = anchor.head.generation+1
				ledger.parent = anchor.head.digest
				body.updatedAt = new Date().toISOString()
				const next = signRegistry(keyring,body)
				this.verify(next,hd)
				const head = { generation:ledger.generation,digest:canonicalHash(next) }
				writeNew(this.staged,next)
				this.commitPrepared(anchorFile,anchor,head)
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

	private readAnchor(anchorFile: string): Anchor {
		const anchor = read<Anchor>(anchorFile,true)
		if (!anchor || anchor.v !== 1 || !validChild(anchor.legacyHighWater) || !validHead(anchor.head) ||
			(anchor.pending !== undefined && (!validHead(anchor.pending) || anchor.pending.generation !== anchor.head.generation+1))) {
			refused('wallet allocation generation anchor is invalid')
		}
		return anchor
	}

	private recover(anchorFile: string, hd: HdRoot): { file: RegistryFile; anchor: Anchor } {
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
			// If the prior process stopped before writing the anchor, no caller
			// saw the result. Finish the same signed, durable state without reallocation.
			syncFile(this.staged)
			syncDirectory(dirname(this.staged))
			this.commitPrepared(anchorFile,anchor,head)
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

	private commitPrepared(anchorFile: string, anchor: Anchor, head: Head): void {
		if (!anchor.pending) writeAnchor(anchorFile,{ ...anchor,pending:head })
		renameSync(this.staged,this.registry)
		syncDirectory(dirname(this.registry))
		writeAnchor(anchorFile,{ v:1,legacyHighWater:anchor.legacyHighWater,head })
	}

	reserve(requestId: string, command: Command, hd: HdRoot, keyring: Keyring) {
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
				(legacyAddress === undefined && ledger.highWater+count > MAX_HD_CHILD)) {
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
				for (let offset = 0; offset < count; offset++) {
					const child = ++ledger.highWater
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
			const body = bodyOf(file)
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
