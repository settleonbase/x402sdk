import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
	closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
	readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { ErrorCode, SignerError } from './errors'

export const CL_SCOPE = Object.freeze({ client: 'vdr-payout', array: 'beamio_vdr_payout', chainId: 224422 })
type Route = { client?: unknown; array?: unknown; chainId?: unknown }
type Phase = 'open' | 'requested' | 'acquired'
type State = { generation: string; phase: Phase }
type LockIdentity = { dev: number; ino: number }
export type ScopeLease = { assertCurrent(): void }
export type ScopeWork = {
	effect<T>(key: string, invoke: () => T | Promise<T>, verified?: (result: T) => boolean, resumeExactIntent?: boolean): Promise<T>
}
export type ScopeCoverage = { pending: number; unknown: number }
export type ScopeStatus = {
	scope: typeof CL_SCOPE
	phase: Phase | 'draining' | 'unknown'
	generation: string | null
	coverage?: ScopeCoverage
}
type CheckCoverage = () => Promise<ScopeCoverage>

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

/**
 * Generation recorded by one exact intent body. Accepts the legacy bare-UUID body and the current
 * {generation,key} body written by begin(); the JSON key must be the key this intent path was derived from.
 * Anything else returns null, which reconcile treats as unknown evidence.
 */
function intentGeneration(text: string, key: string): string | null {
	if (UUID.test(text)) return text
	try {
		const parsed = JSON.parse(text) as Partial<{ generation: string; key: string }>
		if (!parsed || Object.keys(parsed).sort().join(',') !== 'generation,key' || parsed.key !== key || typeof parsed.generation !== 'string') return null
		return parsed.generation
	} catch { return null }
}
const READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const CREATE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW

function denied(): SignerError {
	return new SignerError(ErrorCode.POLICY_DENIED, 'CL scope is stopped, changing or cannot be verified')
}

export function scopeOf(route: Route): 'target' | 'other' | 'unknown' {
	const named = route.client === CL_SCOPE.client || route.array === CL_SCOPE.array
	const chain = typeof route.chainId === 'number' && Number.isSafeInteger(route.chainId) && route.chainId > 0
	if (chain && route.chainId !== CL_SCOPE.chainId) return 'other'
	if (named) return 'target'
	if (typeof route.client === 'string' && route.client && typeof route.array === 'string' && route.array) return 'other'
	return 'unknown'
}

function checkedFile(fd: number, uid: number) {
	const st = fstatSync(fd)
	if (!st.isFile() || st.uid !== uid || st.nlink !== 1 || (st.mode & 0o777) !== 0o600) throw denied()
	return st
}

function syncDir(path: string): void {
	const fd = openSync(path, READ | constants.O_DIRECTORY)
	try { fsyncSync(fd) } finally { closeSync(fd) }
}

/**
 * Creates a new file and makes it durable. A failure removes only the file this call created when it is still zero bytes and is the same inode.
 * A pre-existing file (O_EXCL refuses it, so it is never opened here), a non-empty file, or a replaced path is kept untouched.
 */
function fsyncNew(path: string, value: string): void {
	const fd = openSync(path, CREATE, 0o600)
	let made: LockIdentity | undefined
	let synced = false
	try {
		const st = fstatSync(fd)
		made = { dev: st.dev, ino: st.ino }
		writeFileSync(fd, value)
		fsyncSync(fd)
		synced = true
	} finally {
		closeSync(fd)
		if (!synced && made) removeOwnEmptyFile(path, made)
	}
}

function removeOwnEmptyFile(path: string, made: LockIdentity): void {
	try {
		const st = lstatSync(path)
		if (st.isFile() && st.dev === made.dev && st.ino === made.ino && st.size === 0) unlinkSync(path)
	} catch {
		// Identity cannot be proven, so the file is kept.
	}
}

/** flock runs on an inherited copy of the same open file description. The parent FD
 * remains open and keeps the kernel lock after the helper exits. The helper executes
 * no command and the bounded -n acquisition cannot survive indefinitely on parent exit. */
function flock(fd: number, exclusive: boolean): Promise<boolean> {
	return new Promise((resolve, reject) => {
		const child = spawn('/usr/bin/flock', ['-n', '-E', '73', exclusive ? '-x' : '-s', '3'], {
			stdio: ['ignore', 'ignore', 'ignore', fd], env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
		})
		child.once('error', reject)
		child.once('close', (code) => {
			if (code === 0) resolve(true)
			else if (code === 73) resolve(false)
			else reject(denied())
		})
	})
}

export class ClScopeStop {
	private readonly dir: string
	private readonly intents: string
	private readonly stateFile: string
	private readonly uid = process.getuid?.() ?? -1
	private readonly identity?: LockIdentity
	private readonly lockIdentity?: Record<string, LockIdentity>

	constructor(dataDir: string, private readonly initialize = true) {
		this.dir = join(dataDir, 'cl-scope-stop')
		this.intents = join(this.dir, 'intents')
		this.stateFile = join(this.dir, 'state.json')
		if (!initialize) return
		try {
			let created = false
			try { mkdirSync(this.dir, { mode: 0o700 }); created = true }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
			this.identity = this.checkDir(this.dir)
			if (created) {
				mkdirSync(this.intents, { mode: 0o700 })
				fsyncNew(join(this.dir, 'activity.lock'), '')
				fsyncNew(join(this.dir, 'metadata.lock'), '')
				const lockset = Object.fromEntries(['activity.lock', 'metadata.lock'].map((name) => {
					const st = lstatSync(join(this.dir, name))
					return [name, { dev: st.dev, ino: st.ino }]
				}))
				fsyncNew(join(this.dir, 'lockset.json'), JSON.stringify(lockset))
				this.write({ generation: randomUUID(), phase: 'requested' })
				syncDir(dataDir)
			}
			this.checkDir(this.intents)
			const fd = openSync(join(this.dir, 'lockset.json'), READ)
			try {
				const st = checkedFile(fd, this.uid)
				if (st.size === 0 || st.size > 256) throw denied()
				const lockset = JSON.parse(readFileSync(fd, 'utf8')) as Record<string, LockIdentity>
				if (!lockset || Object.keys(lockset).length !== 2) throw denied()
				for (const name of ['activity.lock', 'metadata.lock']) {
					const id = lockset[name]
					if (!id || !Number.isSafeInteger(id.dev) || id.dev < 0 || !Number.isSafeInteger(id.ino) || id.ino < 1) throw denied()
				}
				this.lockIdentity = lockset
			} finally { closeSync(fd) }
		} catch {
			// Keep only this line unavailable if provisioning/transport fails.
			// A missing or torn existing state cannot be recreated as open.
		}
	}

	private checkDir(path: string) {
		const st = lstatSync(path)
		if (!st.isDirectory() || st.uid !== this.uid || (st.mode & 0o777) !== 0o700) throw denied()
		return st
	}

	private checkRoot(): void {
		const st = this.checkDir(this.dir)
		if (st.dev !== this.identity?.dev || st.ino !== this.identity.ino) throw denied()
	}

	private read(): State {
		this.checkRoot()
		const fd = openSync(this.stateFile, READ)
		try {
			const st = checkedFile(fd, this.uid)
			if (st.size === 0 || st.size > 256) throw denied()
			const parsed = JSON.parse(readFileSync(fd, 'utf8')) as Partial<State>
			if (!parsed || Object.keys(parsed).length !== 2 || typeof parsed.generation !== 'string' || !UUID.test(parsed.generation) ||
				(parsed.phase !== 'open' && parsed.phase !== 'requested' && parsed.phase !== 'acquired')) throw denied()
			return { generation: parsed.generation, phase: parsed.phase }
		} finally { closeSync(fd) }
	}

	private write(state: State): void {
		this.checkRoot()
		const file = join(this.dir, `state-${randomUUID()}.tmp`)
		fsyncNew(file, JSON.stringify(state))
		renameSync(file, this.stateFile)
		syncDir(this.dir)
	}

	private async withLock<T>(name: string, exclusive: boolean, run: (assertLock: () => void) => T | Promise<T>): Promise<{ value: T } | undefined> {
		this.checkRoot()
		const path = join(this.dir, name)
		const fd = openSync(path, READ)
		try {
			const assertLock = () => {
				this.checkRoot()
				const before = checkedFile(fd, this.uid)
				const named = lstatSync(path)
				const expected = this.lockIdentity?.[name]
				if (!named.isFile() || named.dev !== before.dev || named.ino !== before.ino ||
					before.dev !== expected?.dev || before.ino !== expected.ino) throw denied()
			}
			assertLock()
			if (!await flock(fd, exclusive)) return
			assertLock()
			return { value: await run(assertLock) }
		} finally { closeSync(fd) }
	}

	private async metadata<T>(run: () => T): Promise<T> {
		// Short arbitration only. No metadata lock waits for the activity lock.
		for (let i = 0; i < 50; i++) {
			const held = await this.withLock('metadata.lock', true, run)
			if (held) return held.value
			await new Promise<void>((resolve) => setTimeout(resolve, 10))
		}
		throw denied()
	}

	private intent(key: string): string {
		this.checkRoot()
		this.checkDir(this.intents)
		return join(this.intents, createHash('sha256').update(key).digest('hex'))
	}

	hasIntent(key: string): boolean {
		const path = this.intent(key)
		try { lstatSync(path); return true }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
			throw denied()
		}
	}

	pendingIntentKeys(): string[] {
		this.checkRoot()
		this.checkDir(this.intents)
		const keys: string[] = []
		for (const name of readdirSync(this.intents)) {
			if (!/^[a-f0-9]{64}$/.test(name)) throw denied()
			const fd = openSync(join(this.intents,name),READ)
			try {
				const st = checkedFile(fd,this.uid)
				if (st.size === 0 || st.size > 1024) throw denied()
				const text = readFileSync(fd,'utf8')
				if (/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(text)) continue
				const parsed = JSON.parse(text) as Partial<{ generation: string; key: string }>
				if (!parsed || Object.keys(parsed).sort().join(',') !== 'generation,key' || typeof parsed.generation !== 'string' ||
					!UUID.test(parsed.generation) || typeof parsed.key !== 'string' || createHash('sha256').update(parsed.key).digest('hex') !== name) throw denied()
				keys.push(parsed.key)
			} finally { closeSync(fd) }
		}
		return keys
	}

	async recoverIntent(
		route: Route,
		key: string,
		verify: () => Promise<'committed' | 'not-committed' | 'unknown'> | 'committed' | 'not-committed' | 'unknown',
	): Promise<'committed' | 'not-committed' | 'unknown'> {
		if (scopeOf(route) === 'other') return 'unknown'
		if (!this.initialize) throw denied()
		const admitted = this.read()
		const path = this.intent(key)
		try {
			const fd = openSync(path,READ)
			try {
				const st = checkedFile(fd,this.uid)
				if (st.size === 0 || st.size > 1024) throw denied()
				const text = readFileSync(fd,'utf8')
				if (!UUID.test(text)) {
					const parsed = JSON.parse(text) as Partial<{ generation: string; key: string }>
					if (!parsed || Object.keys(parsed).sort().join(',') !== 'generation,key' || parsed.key !== key || !UUID.test(String(parsed.generation))) throw denied()
				}
			} finally { closeSync(fd) }
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'unknown'
			throw denied()
		}
		const held = await this.withLock('activity.lock',true,async (assertLock) => {
			assertLock()
			const current = this.read()
			if (current.generation !== admitted.generation) return 'unknown' as const
			const result = await verify()
			if (result !== 'unknown') this.completed(path)
			return result
		})
		return held?.value ?? 'unknown'
	}

	private begin(path: string, generation: string, key: string, resumeExactIntent = false): void {
		const body = JSON.stringify({ generation, key })
		try {
			fsyncNew(path, body)
			syncDir(this.intents)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
			if (!resumeExactIntent) throw denied()
			// An existing intent is resumable only for the exact scope generation and operation key. Never unlink or overwrite unknown evidence.
			const fd = openSync(path, READ)
			try {
				const st = checkedFile(fd, this.uid)
				if (st.size === 0 || st.size > 1024) throw denied()
				const text = readFileSync(fd, 'utf8')
				if (text !== generation) {
					const parsed = JSON.parse(text) as Partial<{ generation: string; key: string }>
					if (!parsed || Object.keys(parsed).sort().join(',') !== 'generation,key' || parsed.generation !== generation || parsed.key !== key) throw denied()
				}
			} finally { closeSync(fd) }
		}
	}

	private completed(path: string): void {
		this.checkRoot()
		this.checkDir(this.intents)
		unlinkSync(path)
		syncDir(this.intents)
	}

	private unfinished(): number {
		this.checkRoot()
		this.checkDir(this.intents)
		return readdirSync(this.intents).length
	}

	admissionGeneration(): string | null {
		if (!this.initialize) return null
		try {
			const state = this.read()
			return state.phase === 'open' ? state.generation : null
		} catch { return null }
	}

	async withWork<T>(route: Route, callback: (work?: ScopeWork) => T | Promise<T>, expectedGeneration?: string | null): Promise<T> {
		if (scopeOf(route) === 'other') return callback()
		if (!this.initialize) {
			// A candidate launched without the flag cannot ignore a control store that another
			// process already provisioned on this data directory.
			try { lstatSync(this.dir) }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return callback()
				throw denied()
			}
			throw denied()
		}
		const admitted = this.read()
		if (admitted.phase !== 'open' || (expectedGeneration !== undefined && admitted.generation !== expectedGeneration)) throw denied()
		const held = await this.withLock('activity.lock', false, async (assertLock) => {
			const assertOpen = () => {
				assertLock()
				const current = this.read()
				if (current.phase !== 'open' || current.generation !== admitted.generation) throw denied()
			}
			assertOpen()
			return callback({
				effect: async <U>(key: string, invoke: () => U | Promise<U>, verified: (value: U) => boolean = () => true, resumeExactIntent = false) => {
					const path = this.intent(key)
					const entered = await this.metadata(() => {
						assertOpen()
						this.begin(path, admitted.generation, key, resumeExactIntent)
						// Capture invocation before releasing metadata, without waiting on external IO under it.
						const pending = Promise.resolve(invoke())
						void pending.catch(() => undefined)
						return { pending }
					})
					const value = await entered.pending
					if (verified(value)) this.completed(path)
					return value
				},
			})
		})
		if (!held) throw denied()
		return held.value
	}

	async status(coverage: CheckCoverage): Promise<ScopeStatus> {
		try {
			const state = this.read()
			if (state.phase === 'open') return { scope: CL_SCOPE, ...state }
			const held = await this.withLock('activity.lock', true, async () => {
				const now = this.read()
				const unknown = this.unfinished()
				if (unknown) return { scope: CL_SCOPE, generation: now.generation, phase: 'unknown', coverage: { pending: 0, unknown } } as const
				if (now.phase !== 'acquired') return { scope: CL_SCOPE, ...now }
				const evidence = await coverage()
				return { scope: CL_SCOPE, ...now, phase: evidence.unknown === 0 ? 'acquired' : 'unknown', coverage: evidence } as const
			})
			return held?.value ?? { scope: CL_SCOPE, generation: state.generation, phase: 'draining' }
		} catch {
			return { scope: CL_SCOPE, generation: null, phase: 'unknown' }
		}
	}

	async request(coverage: CheckCoverage): Promise<ScopeStatus> {
		try {
			const state = await this.metadata(() => {
				const now = this.read()
				if (now.phase !== 'open') return now
				const next = { phase: 'requested', generation: randomUUID() } as const
				this.write(next)
				return next
			})
			const held = await this.withLock('activity.lock', true, async (assertLock) => {
				const evidence = await coverage()
				const unknown = evidence.unknown + this.unfinished()
				return this.metadata(() => {
					assertLock()
					const now = this.read()
					if (now.generation !== state.generation || now.phase === 'open') throw denied()
					if (unknown) {
						if (now.phase === 'acquired') this.write({ ...now, phase: 'requested' })
						return { scope: CL_SCOPE, generation: now.generation, phase: 'unknown', coverage: { ...evidence, unknown } } as const
					}
					if (now.phase !== 'acquired') this.write({ ...now, phase: 'acquired' })
					return { scope: CL_SCOPE, generation: now.generation, phase: 'acquired', coverage: evidence } as const
				})
			})
			return held?.value ?? { scope: CL_SCOPE, generation: state.generation, phase: 'draining' }
		} catch {
			return { scope: CL_SCOPE, generation: null, phase: 'unknown' }
		}
	}

	async withAcquired<T>(generation: string, coverage: CheckCoverage, run: (lease: ScopeLease) => Promise<T>): Promise<T> {
		const held = await this.withLock('activity.lock', true, async (assertLock) => {
			let active = true
			const assertCurrent = () => {
				if (!active) throw denied()
				assertLock()
				const state = this.read()
				if (state.phase !== 'acquired' || state.generation !== generation) throw denied()
			}
			const key = 'consume:' + generation
			const path = this.intent(key)
			try {
				assertCurrent()
				if ((await coverage()).unknown !== 0 || this.unfinished() !== 0) throw denied()
				assertCurrent()
				this.begin(path, generation,key)
				const result = await run({ assertCurrent })
				this.completed(path)
				return result
			} finally { active = false }
		})
		if (!held) throw denied()
		return held.value
	}

	async reconcileEffects<T>(keys: readonly string[], verifyReadOnly: () => T | null | undefined | Promise<T | null | undefined>): Promise<
		{ kind: 'absent' | 'unknown' } | { kind: 'verified'; evidence: T }
	> {
		if (!this.initialize) return { kind: 'unknown' }
		const held = await this.withLock('activity.lock', true, async (assertLock) => {
			assertLock()
			const state = this.read()
			if (state.phase === 'open') return { kind: 'unknown' } as const
			const paths: string[] = []
			for (const key of keys) {
				const path = this.intent(key)
				let fd: number
				try { fd = openSync(path, READ) }
				catch (error) {
					if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
					return { kind: 'unknown' } as const
				}
				try {
					const st = checkedFile(fd, this.uid)
					if (st.size === 0 || st.size > 1024) return { kind: 'unknown' } as const
					const priorGeneration = intentGeneration(readFileSync(fd, 'utf8'), key)
					if (priorGeneration === null || !UUID.test(priorGeneration) || priorGeneration === state.generation) return { kind: 'unknown' } as const
					paths.push(path)
				} finally { closeSync(fd) }
			}
			if (paths.length === 0) return { kind: 'absent' } as const
			// One successful observation is shared by all exact intents. Unknown or failed reads preserve every intent.
			let evidence: T | null | undefined
			try { evidence = await verifyReadOnly() } catch { return { kind: 'unknown' } as const }
			if (evidence === null || evidence === undefined) return { kind: 'unknown' } as const
			assertLock()
			const current = this.read()
			if (current.phase === 'open' || current.generation !== state.generation) return { kind: 'unknown' } as const
			for (const path of paths) this.completed(path)
			return { kind: 'verified', evidence } as const
		})
		return held?.value ?? { kind: 'unknown' }
	}

	async reconcileEffect(key: string, verifyReadOnly: () => boolean | Promise<boolean>): Promise<boolean> {
		const result = await this.reconcileEffects([key], async () => await verifyReadOnly() ? true : null)
		return result.kind === 'verified'
	}

	async release(generation: string, coverage: CheckCoverage): Promise<ScopeStatus> {
		const held = await this.withLock('activity.lock', true, async (assertLock) => {
			if ((await coverage()).unknown !== 0 || this.unfinished() !== 0) throw denied()
			return this.metadata(() => {
				assertLock()
				const state = this.read()
				if (state.phase !== 'acquired' || state.generation !== generation) throw denied()
				const next = { generation: randomUUID(), phase: 'open' } as const
				this.write(next)
				return { scope: CL_SCOPE, ...next }
			})
		})
		if (!held) throw denied()
		return held.value
	}
}
