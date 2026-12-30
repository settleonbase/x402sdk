import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync, type BigIntStats, type Stats } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { denied, SignerError, ErrorCode } from './errors'

const stopDenied = (message: string) => denied(message,{ reason:'stop', clFailureKind:'STOP' })
const isStopDenied = (error: unknown): boolean => error instanceof SignerError && error.code === ErrorCode.POLICY_DENIED &&
	(error.data as { reason?: unknown; clFailureKind?: unknown } | undefined)?.reason === 'stop' &&
	(error.data as { clFailureKind?: unknown } | undefined)?.clFailureKind === 'STOP'
/**
 * Fixed sub-cause tokens for the "Claim STOP state unavailable" exits. Only these whitelisted constants, an errno code and a
 * simple syscall name leave this module: never a path, key, address or raw message. The refusal itself is unchanged.
 */
const FAULT_TOKENS: ReadonlyMap<string, string> = new Map([
	['projection changed before open', 'generation.before_open'],
	['projection changed during read', 'generation.read'],
	['projection changed during open read', 'generation.open_read'],
	['projection generation changed', 'generation.recheck'],
	['projection bytes changed', 'generation.bytes'],
	['projection path rebound', 'path.rebound'],
	['writer generation changed', 'writer.generation'],
	['writer changed after challenge', 'writer.after_challenge'],
	['final projection generation changed', 'generation.final'],
	['final projection bytes or path changed', 'generation.final_bytes'],
	['projection metadata invalid', 'metadata'],
	['projection size invalid', 'metadata.size'],
	['projection bounded read invalid', 'read.bounded'],
	['projection not canonical', 'parse.canonical'],
	['projection control invalid', 'parse.control'],
	['projection stop invalid', 'parse.stop'],
	['legacy open projection refused', 'parse.legacy_open'],
	['projection schema invalid', 'parse.schema'],
	['writer projection invalid', 'writer.projection'],
	['projection group binding invalid', 'binding.group'],
	['shared observation directory invalid', 'binding.directory'],
	['linux process identity unavailable', 'writer.platform'],
	['boot identity mismatch', 'writer.boot'],
	['proc stat invalid', 'writer.proc_stat'],
	['process generation mismatch', 'writer.process'],
	['process uid mismatch', 'writer.uid'],
	['writer lease fd invalid', 'writer.lease_fd'],
	['writer kernel lease unavailable', 'writer.flock'],
	['writer kernel lease rebound', 'writer.lease_rebound'],
	['challenge socket binding invalid', 'challenge.socket'],
	['challenge timeout', 'challenge.parent_timeout'],
	['challenge live is false', 'challenge.live_false'],
	['challenge peer credentials mismatch', 'challenge.peer_credentials'],
	['challenge child exited', 'challenge.child_exit'],
	['challenge child signaled', 'challenge.child_signal'],
	['challenge child spawn failed', 'challenge.spawn'],
	['challenge response oversized', 'challenge.oversized'],
	['challenge peer authentication failed', 'challenge.auth'],
	['challenge response invalid', 'challenge.response'],
	['reporter challenge identity mismatch', 'challenge.identity'],
])

export type ClaimStopFaultEvent = Readonly<{
	/** Exit 95 has its own event name: it is a reverse check, not a payment recheck. */
	event: 'cl.stop.recheck_failed' | 'cl.stop.assert_failed'
	site: 95 | 126 | 177 | 188
	cause: string
	errno?: string
	syscall?: string
	exitCode?: number
	signal?: string
}>

let faultSink: ((event: ClaimStopFaultEvent) => void) | undefined

/** Optional audit sink. A failing sink never relaxes the refusal. */
export function setClaimStopFaultSink(sink: ((event: ClaimStopFaultEvent) => void) | undefined): void {
	faultSink = sink
}

/** A challenge failure: a fixed token message, and for a child process only its exit code or signal. No stderr, path or payload is carried. */
class ChallengeFault extends Error {
	constructor(message: string, readonly exitCode?: number, readonly signal?: string) { super(message) }
}

function faultCause(error: unknown): { cause: string; errno?: string; syscall?: string; exitCode?: number; signal?: string } {
	if (!error || typeof error !== 'object') return { cause: 'other' }
	if (error instanceof ChallengeFault) {
		return { cause: FAULT_TOKENS.get(error.message) ?? 'challenge.other', ...(error.exitCode !== undefined ? { exitCode: error.exitCode } : {}), ...(error.signal !== undefined ? { signal: error.signal } : {}) }
	}
	const { message, code, syscall } = error as { message?: unknown; code?: unknown; syscall?: unknown }
	if (typeof message === 'string' && FAULT_TOKENS.has(message)) return { cause: FAULT_TOKENS.get(message)! }
	if (typeof code === 'string' && /^E[A-Z0-9]{1,20}$/.test(code)) {
		return { cause: 'io', errno: code, ...(typeof syscall === 'string' && /^[a-z]{1,20}$/.test(syscall) ? { syscall } : {}) }
	}
	return { cause: 'other' }
}

/** The four unavailable exits: same refusal class and message as before, with the real sub-cause kept in data and the audit sink. */
function unavailableAt(site: ClaimStopFaultEvent['site'], error: unknown): SignerError {
	const fault = faultCause(error)
	try { faultSink?.({ event: site === 95 ? 'cl.stop.assert_failed' : 'cl.stop.recheck_failed', site, ...fault }) } catch { /* audit loss keeps the refusal */ }
	return denied('Claim STOP state unavailable', {
		reason: 'stop', clFailureKind: 'STOP', clSite: site, clCause: fault.cause,
		...(fault.errno ? { clErrno: fault.errno } : {}), ...(fault.syscall ? { clSyscall: fault.syscall } : {}),
	})
}

export type ClaimStopObservation = Readonly<{
	client: string
	array: string
	chainId: number
	projectionFile: string
	writerLeaseFile: string
	challengeSocket: string
	/** Trusted configured UID for the reporter process. Missing disables this Claim route. */
	expectedUid?: number
	expectedGid?: number
}>

type ClaimRecordIdentity = Readonly<{
	client: string
	array: string
	chainId: number
	idempotencyKey?: string
}>

export type ClaimStopWriterIdentity = Readonly<{
	bootId: string
	pid: number
	startTicks: string
	uid: number
	generation: string
	lockDev: number
	lockIno: number
	witnessDev: number
	witnessIno: number
}>

export type ClaimStopObservationLease = Readonly<{
	recheck(): Promise<void>
	close(): void
}>

const MAX_STATE_BYTES = 64 * 1024
const BOOT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** A one-shot convenience check. The transport path should retain a lease and recheck its original FD. */
export function assertClaimBackgroundNotStopped(record: ClaimRecordIdentity, observation?: ClaimStopObservation): void {
	const lease = openClaimStopObservation(record, observation)
	lease?.close()
}

/**
 * pm.fixedOps.retire gate: the shared CL projection must say STOP now, with no fence. Reads only; it never sets STOP.
 * Uses the same path binding, stat, bounded read and projection parser as the lease, and the challenge socket check.
 * Any read or binding problem fails closed.
 */
export function assertClaimStopActive(observation: ClaimStopObservation): void {
	if (!observation.projectionFile || !observation.writerLeaseFile || !observation.challengeSocket ||
		typeof observation.expectedUid !== 'number' || !Number.isSafeInteger(observation.expectedUid) || observation.expectedUid < 0 ||
		typeof observation.expectedGid !== 'number' || !Number.isSafeInteger(observation.expectedGid) || observation.expectedGid < 0) {
		throw stopDenied('Claim STOP state binding unknown')
	}
	const absolute = resolve(observation.projectionFile)
	const parent = dirname(absolute)
	const writerLeaseFile = resolve(observation.writerLeaseFile)
	const challengeSocket = resolve(observation.challengeSocket)
	let fd: number | undefined
	try {
		if (realpathSync(parent) !== parent || absolute !== observation.projectionFile ||
			dirname(writerLeaseFile) !== parent || dirname(challengeSocket) !== parent ||
			writerLeaseFile !== observation.writerLeaseFile || challengeSocket !== observation.challengeSocket) {
			throw stopDenied('Claim STOP path binding unknown')
		}
		assertSharedObservationPaths(observation, absolute, writerLeaseFile, challengeSocket)
		assertNoStopFence(absolute)
		const beforePath = lstatSync(absolute)
		assertProjectionStat(beforePath, observation.expectedUid!, observation.expectedGid!)
		fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
		const beforeFd = fstatSync(fd)
		if (!sameFile(beforePath, beforeFd)) throw new Error('projection changed before open')
		const bytes = readBounded(fd, beforeFd.size)
		const afterFd = fstatSync(fd)
		const afterPath = lstatSync(absolute)
		if (!sameStableFile(beforeFd, afterFd) || !sameStableFile(beforeFd, afterPath)) throw new Error('projection changed during read')
		const parsed = parseProjection(bytes, observation, writerLeaseFile)
		if (!parsed.stop) throw stopDenied('Claim STOP is not active')
		assertNoStopFence(absolute)
	} catch (error) {
		if (isStopDenied(error)) throw error
		throw unavailableAt(95, error)
	} finally {
		if (fd !== undefined) closeSync(fd)
	}
}

/** Keep the exact projection FD open through the final transport handoff. */
export function openClaimStopObservation(record: ClaimRecordIdentity, observation?: ClaimStopObservation): ClaimStopObservationLease | undefined {
	const claimKey = record.idempotencyKey?.startsWith('vdr-settle:') === true
	const routeMatches = observation !== undefined && observation.client === record.client &&
		observation.array === record.array && observation.chainId === record.chainId
	if (!claimKey && !routeMatches) return undefined
	const expectedUid = observation?.expectedUid
	if (!claimKey || !observation || !routeMatches || !observation.projectionFile || !observation.writerLeaseFile || !observation.challengeSocket ||
		typeof expectedUid !== 'number' || !Number.isSafeInteger(expectedUid) || expectedUid < 0 ||
		typeof observation.expectedGid !== 'number' || !Number.isSafeInteger(observation.expectedGid) || observation.expectedGid < 0) {
		throw stopDenied('Claim STOP state binding unknown')
	}
	const absolute = resolve(observation.projectionFile)
	const parent = dirname(absolute)
	const writerLeaseFile = resolve(observation.writerLeaseFile)
	const challengeSocket = resolve(observation.challengeSocket)
	try {
		if (realpathSync(parent) !== parent || absolute !== observation.projectionFile ||
			dirname(writerLeaseFile) !== parent || dirname(challengeSocket) !== parent ||
			writerLeaseFile !== observation.writerLeaseFile || challengeSocket !== observation.challengeSocket) {
			throw stopDenied('Claim STOP path binding unknown')
		}
		assertSharedObservationPaths(observation, absolute, writerLeaseFile, challengeSocket)
	} catch (error) {
		if (isStopDenied(error)) throw error
		throw unavailableAt(126, error)
	}
	let fd: number | undefined
	try {
		assertNoStopFence(absolute)
		const beforePath = lstatSync(absolute)
		assertProjectionStat(beforePath, expectedUid, observation.expectedGid!)
		const openedFd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
		fd = openedFd
		const beforeFd = fstatSync(openedFd)
		if (!sameFile(beforePath, beforeFd)) throw new Error('projection changed before open')
		const originalBytes = readBounded(openedFd, beforeFd.size)
		const afterReadFd = fstatSync(openedFd)
		const afterReadPath = lstatSync(absolute)
		if (!sameStableFile(beforeFd, afterReadFd) || !sameStableFile(beforeFd, afterReadPath)) throw new Error('projection changed during open read')
		const initial = parseProjection(originalBytes, observation, writerLeaseFile)
		if (initial.stop) throw stopDenied('Claim STOP is active')
		const heldFd = openedFd
		fd = undefined
		let closed = false
		return Object.freeze({
				async recheck(): Promise<void> {
				if (closed) throw stopDenied('Claim STOP observation closed')
				try {
					assertNoStopFence(absolute)
					const pathBefore = lstatSync(absolute)
					const fdBefore = fstatSync(heldFd)
					if (!sameStableFile(beforeFd, pathBefore) || !sameStableFile(beforeFd, fdBefore)) throw new Error('projection generation changed')
					const bytes = readBounded(heldFd, fdBefore.size)
					if (!bytes.equals(originalBytes)) throw new Error('projection bytes changed')
					const fdAfter = fstatSync(heldFd)
					const pathAfter = lstatSync(absolute)
					if (!sameStableFile(beforeFd, fdAfter) || !sameStableFile(beforeFd, pathAfter)) throw new Error('projection path rebound')
					const parsed = parseProjection(bytes, observation, writerLeaseFile)
					if (parsed.stop) throw stopDenied('Claim STOP is active')
						if (!sameWriter(parsed.writer, initial.writer)) throw new Error('writer generation changed')
					const socketBefore = assertChallengeSocket(challengeSocket, observation.expectedUid!, observation.expectedGid!)
					await challengeReporter(challengeSocket, initial.writer!, observation.expectedGid!)
					assertChallengeSocket(challengeSocket, observation.expectedUid!, observation.expectedGid!, socketBefore)
					const finalLive = parseProjection(originalBytes, observation, writerLeaseFile)
					if (finalLive.stop) throw stopDenied('Claim STOP is active')
						if (!sameWriter(finalLive.writer, initial.writer)) throw new Error('writer changed after challenge')
					assertNoStopFence(absolute)
					const finalFdBefore = fstatSync(heldFd)
					const finalPathBefore = lstatSync(absolute)
					if (!sameStableFile(beforeFd, finalFdBefore) || !sameStableFile(beforeFd, finalPathBefore)) throw new Error('final projection generation changed')
					const finalBytes = readBounded(heldFd, finalFdBefore.size)
					const finalFdAfter = fstatSync(heldFd)
					const finalPathAfter = lstatSync(absolute)
					if (!finalBytes.equals(originalBytes) || !sameStableFile(beforeFd, finalFdAfter) || !sameStableFile(beforeFd, finalPathAfter)) {
						throw new Error('final projection bytes or path changed')
					}
				} catch (error) {
						if (isStopDenied(error)) throw error
						throw unavailableAt(177, error)
				}
			},
			close(): void {
				if (closed) return
				closed = true
				closeSync(heldFd)
			},
		})
	} catch (error) {
		if (isStopDenied(error)) throw error
		throw unavailableAt(188, error)
	} finally {
		if (fd !== undefined) closeSync(fd)
	}
}

function assertNoStopFence(stateFile: string): void {
	try {
		lstatSync(`${stateFile}.fence`)
		throw stopDenied('Claim STOP fence is active')
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return
		if (isStopDenied(error)) throw error
		throw stopDenied('Claim STOP fence state unavailable')
	}
}

function assertProjectionStat(stat: Stats, expectedUid: number, expectedGid: number): void {
	if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size <= 0 || stat.size > MAX_STATE_BYTES ||
		(stat.mode & 0o777) !== 0o640 || stat.uid !== expectedUid || stat.gid !== expectedGid) throw new Error('projection metadata invalid')
}

function readBounded(fd: number, size: number): Buffer {
	if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_STATE_BYTES) throw new Error('projection size invalid')
	const bounded = Buffer.alloc(MAX_STATE_BYTES + 1)
	let offset = 0
	while (offset < bounded.length) {
		const count = readSync(fd, bounded, offset, bounded.length - offset, offset)
		if (count === 0) break
		offset += count
	}
	if (offset !== size || offset > MAX_STATE_BYTES) throw new Error('projection bounded read invalid')
	return Buffer.from(bounded.subarray(0, offset))
}

function sameStableFile(a: Stats, b: Stats): boolean {
	return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
}

function sameFile(pathStat: Stats, fdStat: Stats): boolean {
	return pathStat.isFile() && !pathStat.isSymbolicLink() && sameStableFile(pathStat, fdStat)
}

function parseProjection(bytes: Buffer, observation: ClaimStopObservation, writerLeaseFile: string): { stop: boolean; writer?: ClaimStopWriterIdentity } {
	const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
	const parsed: unknown = JSON.parse(text)
	if (JSON.stringify(parsed, null, 2) + '\n' !== text || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('projection not canonical')
	const root = parsed as Record<string, unknown>
	if (!root.signerControl || typeof root.signerControl !== 'object' || Array.isArray(root.signerControl)) throw new Error('projection control invalid')
	const control = root.signerControl as Record<string, unknown>
	if (Object.keys(control).length !== 1 || typeof control.stop !== 'boolean') throw new Error('projection stop invalid')
	if (root.version === 2 && Object.keys(root).length === 2) {
		// Legacy projections may only preserve a STOP. They cannot authorize OPEN.
		if (control.stop !== true) throw new Error('legacy open projection refused')
		return { stop: true }
	}
	if (root.version !== 4 || Object.keys(root).length !== 3 || !root.writer || typeof root.writer !== 'object' || Array.isArray(root.writer)) {
		throw new Error('projection schema invalid')
	}
	const raw = root.writer as Record<string, unknown>
	if (Object.keys(raw).length !== 9 || typeof raw.bootId !== 'string' || !BOOT_ID_RE.test(raw.bootId) ||
		typeof raw.pid !== 'number' || !Number.isSafeInteger(raw.pid) || raw.pid <= 0 ||
		typeof raw.startTicks !== 'string' || !/^\d+$/.test(raw.startTicks) ||
		typeof raw.uid !== 'number' || !Number.isSafeInteger(raw.uid) || raw.uid !== observation.expectedUid ||
		typeof raw.generation !== 'string' || !/^[0-9a-f]{32}$/.test(raw.generation) ||
		typeof raw.lockDev !== 'number' || !Number.isSafeInteger(raw.lockDev) || raw.lockDev < 0 ||
		typeof raw.lockIno !== 'number' || !Number.isSafeInteger(raw.lockIno) || raw.lockIno <= 0 ||
		typeof raw.witnessDev !== 'number' || !Number.isSafeInteger(raw.witnessDev) || raw.witnessDev < 0 ||
		typeof raw.witnessIno !== 'number' || !Number.isSafeInteger(raw.witnessIno) || raw.witnessIno <= 0) throw new Error('writer projection invalid')
	const writer: ClaimStopWriterIdentity = Object.freeze({
		bootId: raw.bootId, pid: raw.pid, startTicks: raw.startTicks, uid: raw.uid, generation: raw.generation,
		lockDev: raw.lockDev, lockIno: raw.lockIno, witnessDev: raw.witnessDev, witnessIno: raw.witnessIno,
	})
	if (!control.stop) {
		assertProjectionGroup(observation.projectionFile, observation.expectedUid!, observation.expectedGid!)
		assertLiveWriter(writer, observation.expectedUid!, observation.expectedGid!, writerLeaseFile)
	}
	return { stop: control.stop, writer }
}

function sameWriter(a?: ClaimStopWriterIdentity, b?: ClaimStopWriterIdentity): boolean {
	return Boolean(a && b && a.bootId === b.bootId && a.pid === b.pid && a.startTicks === b.startTicks && a.uid === b.uid &&
		a.generation === b.generation && a.lockDev === b.lockDev && a.lockIno === b.lockIno && a.witnessDev === b.witnessDev && a.witnessIno === b.witnessIno)
}

function assertProjectionGroup(filePath: string, expectedUid: number, expectedGid: number): void {
	const parent = lstatSync(dirname(filePath))
	const projection = lstatSync(filePath)
	if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== expectedUid || parent.gid !== expectedGid || (parent.mode & 0o7777) !== 0o2710 ||
		!projection.isFile() || projection.isSymbolicLink() || projection.gid !== expectedGid || (projection.mode & 0o777) !== 0o640) {
		throw new Error('projection group binding invalid')
	}
}

function assertSharedObservationPaths(observation: ClaimStopObservation, projection: string, writerLeaseFile: string, challengeSocket: string): void {
	const parent = lstatSync(dirname(projection))
	const lease = lstatSync(writerLeaseFile)
	if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== observation.expectedUid || parent.gid !== observation.expectedGid ||
		(parent.mode & 0o7777) !== 0o2710 || !lease.isFile() || lease.isSymbolicLink() || lease.uid !== observation.expectedUid ||
		lease.gid !== observation.expectedGid || (lease.mode & 0o777) !== 0o640) throw new Error('shared observation directory invalid')
	assertChallengeSocket(challengeSocket, observation.expectedUid!, observation.expectedGid!)
}

function assertLiveWriter(writer: ClaimStopWriterIdentity, expectedUid: number, expectedGid: number, writerLeaseFile: string): void {
	if (process.platform !== 'linux') throw new Error('linux process identity unavailable')
	const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim().toLowerCase()
	if (!BOOT_ID_RE.test(bootId) || bootId !== writer.bootId) throw new Error('boot identity mismatch')
	const statText = readFileSync(`/proc/${writer.pid}/stat`, 'utf8')
	const close = statText.lastIndexOf(')')
	if (close < 0) throw new Error('proc stat invalid')
	const procPidText = statText.slice(0, statText.indexOf(' '))
	const fields = statText.slice(close + 1).trim().split(/\s+/)
	const procState = fields[0]
	const startTicks = fields[19]
	if (!/^\d+$/.test(procPidText) || Number(procPidText) !== writer.pid || !['R', 'S', 'D'].includes(procState) ||
		!startTicks || !/^\d+$/.test(startTicks) || startTicks !== writer.startTicks) throw new Error('process generation mismatch')
	const proc = statSync(`/proc/${writer.pid}`)
	if (proc.uid !== expectedUid || writer.uid !== expectedUid) throw new Error('process uid mismatch')
	const lease = lstatSync(writerLeaseFile)
	if (!lease.isFile() || lease.isSymbolicLink() || lease.nlink !== 1 || lease.uid !== expectedUid || lease.gid !== expectedGid || (lease.mode & 0o777) !== 0o640) throw new Error('writer lease metadata mismatch')
	const witnessFd = openSync(writerLeaseFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
	let stat: BigIntStats
	try {
		stat = fstatSync(witnessFd, { bigint: true })
		if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(expectedUid) || stat.gid !== BigInt(expectedGid) ||
			(stat.mode & 0o777n) !== 0o640n || stat.dev !== BigInt(writer.witnessDev) || stat.ino !== BigInt(writer.witnessIno) ||
			Number(stat.dev) !== lease.dev || Number(stat.ino) !== lease.ino) throw new Error('writer lease fd invalid')
	} catch (error) {
		closeSync(witnessFd)
		throw error
	}
	const dev = stat.dev
	const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn)
	const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn)
	const locks = readFileSync('/proc/locks', 'utf8').split('\n')
	const owned = locks.some(line => {
		const match = /^\s*\d+: FLOCK\s+ADVISORY\s+WRITE\s+(\d+)\s+([0-9a-f]+):([0-9a-f]+):(\d+)/i.exec(line)
		return Boolean(match && Number(match[1]) === writer.pid && BigInt(`0x${match[2]}`) === major &&
			BigInt(`0x${match[3]}`) === minor && BigInt(match[4]) === stat.ino)
	})
	const fdAfter = fstatSync(witnessFd, { bigint: true })
	closeSync(witnessFd)
	if (!owned || fdAfter.dev !== stat.dev || fdAfter.ino !== stat.ino || fdAfter.size !== stat.size ||
		fdAfter.mtimeNs !== stat.mtimeNs || fdAfter.ctimeNs !== stat.ctimeNs) throw new Error('writer kernel lease unavailable')
	const after = lstatSync(writerLeaseFile)
	if (!sameStableFile(lease, after) || Number(stat.ino) !== after.ino || Number(stat.dev) !== after.dev) throw new Error('writer kernel lease rebound')
}

function assertChallengeSocket(socketPath: string, expectedUid: number, expectedGid: number, expected?: { dev: number; ino: number }): { dev: number; ino: number } {
	const parent = lstatSync(dirname(socketPath))
	const socket = lstatSync(socketPath)
	if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== expectedUid || parent.gid !== expectedGid ||
		(parent.mode & 0o7777) !== 0o2710 || !socket.isSocket() || socket.isSymbolicLink() || socket.uid !== expectedUid ||
		socket.gid !== expectedGid || (socket.mode & 0o777) !== 0o620 ||
		(expected && (socket.dev !== expected.dev || socket.ino !== expected.ino))) throw new Error('challenge socket binding invalid')
	return { dev: socket.dev, ino: socket.ino }
}

const SO_PEERCRED_CHALLENGE_PY = `import json,socket,struct,sys
cfg=json.loads(sys.stdin.read(4096))
s=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
s.settimeout(0.75)
s.connect(sys.argv[1])
if hasattr(socket,'SO_PEERCRED'):
 peer=struct.unpack('3i',s.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,struct.calcsize('3i')))
else:
 import ctypes
 uid=ctypes.c_uint(); gid=ctypes.c_uint()
 libc=ctypes.CDLL(None,use_errno=True)
 if libc.getpeereid(s.fileno(),ctypes.byref(uid),ctypes.byref(gid))!=0: raise SystemExit(20)
 pid=struct.unpack('i',s.getsockopt(getattr(socket,'SOL_LOCAL',0),0x002,struct.calcsize('i')))[0]
 peer=(pid,uid.value,gid.value)
if peer[0] != cfg['pid'] or peer[1] != cfg['uid'] or peer[2] < 0: raise SystemExit(21)
s.sendall((json.dumps({'v':1,'nonce':cfg['nonce']},separators=(',',':'))+'\\n').encode())
b=b''
while b'\\n' not in b and len(b)<=2048:
 c=s.recv(512)
 if not c: break
 b+=c
if len(b)>2048 or b'\\n' not in b: raise SystemExit(22)
r=json.loads(b.split(b'\\n',1)[0])
if r.get('v')!=1 or r.get('nonce')!=cfg['nonce'] or r.get('pid')!=cfg['pid'] or r.get('uid')!=cfg['uid'] or r.get('bootId')!=cfg['bootId'] or r.get('startTicks')!=cfg['startTicks'] or r.get('generation')!=cfg['generation'] or r.get('lockDev')!=cfg['lockDev'] or r.get('lockIno')!=cfg['lockIno'] or r.get('witnessDev')!=cfg['witnessDev'] or r.get('witnessIno')!=cfg['witnessIno'] or r.get('live') is not True: raise SystemExit(23)
print(json.dumps({'peerPid':peer[0],'peerUid':peer[1],'peerGid':peer[2],'reply':r},separators=(',',':')))
`

export async function challengeReporter(socketPath: string, writer: ClaimStopWriterIdentity, expectedGid: number): Promise<void> {
	const nonce = randomBytes(24).toString('hex')
	const cfg = { ...writer, nonce }
	const response = await new Promise<Record<string, unknown>>((resolvePromise, reject) => {
		const child = spawn('/usr/bin/python3', ['-I', '-S', '-c', SO_PEERCRED_CHALLENGE_PY, socketPath], {
			stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', PYTHONIOENCODING: 'utf-8' },
		})
		const chunks: Buffer[] = []
		let total = 0
		const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new ChallengeFault('challenge timeout')) }, 1500)
		child.on('error', () => { clearTimeout(timer); reject(new ChallengeFault('challenge child spawn failed')) })
		child.stdin.on('error', () => undefined)
		child.stdout.on('data', chunk => {
			const bytes = Buffer.from(chunk); total += bytes.length
			if (total > 4096) { child.kill('SIGKILL'); clearTimeout(timer); reject(new Error('challenge response oversized')); return }
			chunks.push(bytes)
		})
		child.on('close', (code, signal) => {
			clearTimeout(timer)
			if (code === null) { reject(new ChallengeFault('challenge child signaled', undefined, signal ?? undefined)); return }
			if (code === 21) { reject(new ChallengeFault('challenge peer credentials mismatch', code)); return }
			if (code !== 0) { reject(new ChallengeFault('challenge child exited', code)); return }
			try { resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { reject(new Error('challenge response invalid')) }
		})
		child.stdin.end(JSON.stringify(cfg))
	})
	const reply = response.reply as Record<string, unknown> | undefined
	if (response.peerPid !== writer.pid || response.peerUid !== writer.uid || typeof response.peerGid !== 'number' || response.peerGid < 0 || !reply ||
		reply.v !== 1 || reply.nonce !== nonce || reply.pid !== writer.pid || reply.uid !== writer.uid ||
		reply.bootId !== writer.bootId || reply.startTicks !== writer.startTicks || reply.generation !== writer.generation ||
		reply.lockDev !== writer.lockDev || reply.lockIno !== writer.lockIno || reply.witnessDev !== writer.witnessDev ||
		reply.witnessIno !== writer.witnessIno) throw new Error('reporter challenge identity mismatch')
	if (reply.live !== true) throw new ChallengeFault('challenge live is false')
}
