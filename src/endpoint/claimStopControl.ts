/**
 * Operator entry for the business STOP of the resident Claim reporter, served by the resident process itself.
 * Access control is the file system: the socket lives in a directory owned by the service user with mode 0700 and
 * is 0600, so only that user (or root) reaches it. This module has no way to change payment state by itself; the
 * reporter passes in the handler. Audit lines are appended and fsynced before the caller continues.
 */
import fs from 'node:fs'
import net from 'node:net'
import { performance } from 'node:perf_hooks'
import path from 'node:path'

export const OPS_SOCKET_ENV = 'CONET_VALIDATOR_CL_REWARD_PAYOUT_OPS_SOCKET'
const MAX_REQUEST_BYTES = 2048
const IDLE_MS = 5_000

export type StopControlCommand =
	| { cmd: 'status'; paymentKey?: string }
	| { cmd: 'release' | 'stop'; operator: string; reason: string }

function uid(): number {
	if (typeof process.geteuid !== 'function') throw new Error('CLAIM_OPS_UID_UNAVAILABLE')
	return process.geteuid()
}

/** Validate the configured socket path. Throws before the reporter takes any lease when it is untrusted. */
export function resolveOpsSocketPath(configured: string | undefined): string | null {
	const raw = configured?.trim() ?? ''
	if (!raw) return null
	if (!path.isAbsolute(raw) || path.resolve(raw) !== raw) throw new Error('CLAIM_OPS_SOCKET_PATH_MUST_BE_ABSOLUTE')
	const parent = path.dirname(raw)
	const st = fs.lstatSync(parent)
	if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(parent) !== parent || st.uid !== uid() || (st.mode & 0o077) !== 0) {
		throw new Error('CLAIM_OPS_SOCKET_DIRECTORY_UNTRUSTED: need a directory owned by the service user with mode 0700')
	}
	return raw
}

function printable(value: unknown, max: number): value is string {
	return typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value)
}

export function parseStopControlRequest(raw: string): StopControlCommand {
	const body = JSON.parse(raw) as Record<string, unknown>
	if (!body || typeof body !== 'object' || Array.isArray(body) || body.v !== 1) throw new Error('CLAIM_OPS_REQUEST_INVALID')
	const keys = Object.keys(body).sort().join()
	if (body.cmd === 'status' && keys === 'cmd,v') return { cmd: 'status' }
	if (body.cmd === 'status' && keys === 'cmd,paymentKey,v' &&
		typeof body.paymentKey === 'string' && /^vdr-settle:0x[0-9a-f]{64}$/.test(body.paymentKey)) {
		return { cmd: 'status', paymentKey: body.paymentKey }
	}
	if ((body.cmd === 'release' || body.cmd === 'stop') && keys === 'cmd,operator,reason,v' && printable(body.operator, 128) && printable(body.reason, 300)) {
		return { cmd: body.cmd, operator: body.operator.trim(), reason: body.reason.trim() }
	}
	throw new Error('CLAIM_OPS_REQUEST_INVALID')
}

/** Append one audit line durably. Throws when it cannot be proven written; callers decide what that blocks. */
export function appendStopAudit(file: string, record: Record<string, unknown>): void {
	let existed = true
	try {
		const st = fs.lstatSync(file)
		if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.uid !== uid()) throw new Error('CLAIM_OPS_AUDIT_FILE_UNTRUSTED')
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
		existed = false
	}
	const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600)
	try {
		const bytes = Buffer.from(`${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, 'utf8')
		let offset = 0
		while (offset < bytes.length) {
			const n = fs.writeSync(fd, bytes, offset, bytes.length - offset, null)
			if (n <= 0) throw new Error('CLAIM_OPS_AUDIT_SHORT_WRITE')
			offset += n
		}
		fs.fsyncSync(fd)
	} finally {
		fs.closeSync(fd)
	}
	if (existed) return
	const dir = fs.openSync(path.dirname(file), 'r')
	try { fs.fsyncSync(dir) } finally { fs.closeSync(dir) }
}

export type StopControlServer = { isReady(): boolean; close(): Promise<void> }

/**
 * One request line per connection, one reply line. Commands run one at a time. The caller must already hold the
 * ledger writer lease, so a socket file left by a dead predecessor of this user can be replaced.
 */
export function startStopControlServer(
	socketPath: string,
	handle: (command: StopControlCommand, receivedAt: number) => Promise<Record<string, unknown>>,
	holdStop: () => () => void,
	onFailure: (error: unknown) => void
): StopControlServer {
	try {
		const st = fs.lstatSync(socketPath)
		if (!st.isSocket() || st.uid !== uid()) throw new Error('CLAIM_OPS_SOCKET_PATH_OCCUPIED')
		fs.unlinkSync(socketPath)
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
	}
	const STATUS_DEADLINE_MS = 15_000
	const RELEASE_DEADLINE_MS = 30_000
	const MAX_CONCURRENT_READS = 8
	const TAIL_KEY = Symbol.for('claimOps.stopControl.tail')
	// Bumped by every validated STOP. Work admitted before a bump is stale.
	let stopEpoch = 0
	// Read-only work still running. A timed-out read keeps its slot until it really settles.
	let readSlots = 0
	const errorText = (error: unknown) => String((error as Error)?.message ?? error).slice(0, 200)
	const outcomeOf = (error: unknown) => {
		const text = errorText(error)
		if (text.startsWith('CLAIM_OPS_READ_DEADLINE')) return 'deadline'
		if (text.startsWith('CLAIM_OPS_READ_STALE')) return 'stale'
		return 'error'
	}
	// Fixed keys and milliseconds only. A logging failure never blocks the control queue.
	const logTiming = (fields: Record<string, unknown>) => {
		try { console.log('[claimStopControl] timing ' + JSON.stringify(fields)) } catch { /* ignored */ }
	}
	// Writes one reply line while the client is connected. replied=false means nothing was written.
	const respond = (socket: net.Socket, reply: Record<string, unknown>, start: number, timing: Record<string, unknown>) => {
		let replied = false
		try {
			if (!socket.destroyed) { socket.end(`${JSON.stringify(reply)}\n`); replied = true }
		} catch { /* a dead socket gets no reply */ }
		logTiming({ ...timing, replyAtMs: Math.round(performance.now() - start), replied })
	}
	// One hard deadline counted from the first byte. A late or stale result is discarded.
	const settleBy = (work: Promise<Record<string, unknown>>, start: number, budgetMs: number, admittedEpoch: number) =>
		new Promise<Record<string, unknown>>((resolve, reject) => {
			let done = false
			let timer: ReturnType<typeof setTimeout> | undefined
			const settle = (finish: () => void) => {
				if (done) return
				done = true
				if (timer !== undefined) clearTimeout(timer)
				finish()
			}
			timer = setTimeout(() => settle(() => reject(new Error('CLAIM_OPS_READ_DEADLINE'))), Math.max(0, budgetMs - (performance.now() - start)))
			work.then(
				(value) => settle(() => {
					// Checked again at success: the timer can be late even when the clock has passed the deadline.
					const age = performance.now() - start
					if (!Number.isFinite(age) || age < 0 || age >= budgetMs || admittedEpoch !== stopEpoch) reject(new Error('CLAIM_OPS_READ_STALE'))
					else resolve(value)
				}),
				(error) => settle(() => reject(error))
			)
		})
	// Read-only work runs beside the control queue, in one of MAX_CONCURRENT_READS slots.
	const runRead = (command: StopControlCommand, start: number) => {
		readSlots++
		const work = Promise.resolve().then(() => handle(command, start))
		const free = () => { readSlots-- }
		work.then(free, free)
		return settleBy(work, start, STATUS_DEADLINE_MS, stopEpoch)
	}
	let chain: Promise<unknown> = Promise.resolve()
	let ready = false
	const server = net.createServer((socket) => {
		socket.setEncoding('utf8')
		socket.on('error', () => undefined)
		let raw = ''
		let taken = false
		let receivedAt: number | undefined
		const idle = setTimeout(() => socket.destroy(), IDLE_MS)
		socket.on('close', () => clearTimeout(idle))
		socket.on('data', (chunk: string) => {
			if (taken) return
			const start = receivedAt ??= performance.now()
			raw += chunk
			if (raw.length > MAX_REQUEST_BYTES) { socket.destroy(); return }
			const end = raw.indexOf('\n')
			if (end < 0) return
			taken = true
			clearTimeout(idle)
			// Validate before admission. A valid STOP must block the lane even while
			// another command is waiting. Its durable commit still uses the same writer.
			let command: StopControlCommand
			let unhold: (() => void) | undefined
			try {
				command = parseStopControlRequest(raw.slice(0, end))
				if (command.cmd === 'stop') { stopEpoch++; unhold = holdStop() }
			} catch (error) {
				socket.end(JSON.stringify({ ok: false, error: String((error as Error)?.message ?? error).slice(0, 200) }) + '\n')
				return
			}
			const validatedAt = performance.now()
			const admitted = stopEpoch
			const timing = { cmd: command.cmd, validateMs: Math.round(validatedAt - start) }
			if (command.cmd === 'status') {
				if (readSlots >= MAX_CONCURRENT_READS) {
					respond(socket, { ok: false, error: 'CLAIM_OPS_STATUS_BUSY' }, start, { ...timing, outcome: 'busy' })
					return
				}
				runRead(command, start).then(
					(value) => respond(socket, { ok: true, ...value }, start, { ...timing, outcome: 'ok' }),
					(error) => respond(socket, { ok: false, error: errorText(error) }, start, { ...timing, outcome: outcomeOf(error) })
				)
				return
			}
			chain = chain.then(async () => {
				const dequeuedAt = performance.now()
				let reply: Record<string, unknown>
				let tail: (() => Promise<Record<string, unknown>>) | undefined
				let failure: unknown
				let failed = false
				try {
					const result = await handle(command, start)
					const deferred: unknown = Reflect.get(result, TAIL_KEY)
					if (typeof deferred === 'function') tail = deferred as () => Promise<Record<string, unknown>>
					reply = { ok: true, ...result }
				} catch (e) {
					failed = true
					failure = e
					reply = { ok: false, error: errorText(e) }
				} finally { unhold?.() }
				const handled = { ...timing, queueMs: Math.round(dequeuedAt - validatedAt), handleMs: Math.round(performance.now() - dequeuedAt) }
				if (!failed && tail) {
					// Commit and audit are done and the queue is free. The signer wait runs outside it, still bounded from the first byte.
					const tailStart = performance.now()
					settleBy(Promise.resolve().then(tail), start, RELEASE_DEADLINE_MS, admitted).then(
						(extra) => respond(socket, { ...reply, ...extra }, start, { ...handled, tailMs: Math.round(performance.now() - tailStart), outcome: 'ok' }),
						(error) => respond(socket, { ok: false, error: errorText(error) }, start, { ...handled, outcome: outcomeOf(error) })
					)
					return
				}
				respond(socket, reply, start, { ...handled, outcome: failed ? outcomeOf(failure) : 'ok' })
			}).catch(() => undefined)
		})
	})
	server.on('error', (error) => { ready = false; onFailure(error) })
	server.listen(socketPath, () => {
		try {
			fs.chmodSync(socketPath, 0o600)
			const st = fs.lstatSync(socketPath)
			if (!st.isSocket() || st.uid !== uid() || (st.mode & 0o777) !== 0o600) throw new Error('CLAIM_OPS_SOCKET_UNTRUSTED')
			ready = true
		} catch (e) {
			server.close()
			onFailure(e)
		}
	})
	return {
		isReady: () => ready && server.listening,
		close: async () => {
			ready = false
			await new Promise<void>((resolve) => (server.listening ? server.close(() => resolve()) : resolve()))
			await chain
			try { fs.unlinkSync(socketPath) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
		},
	}
}
