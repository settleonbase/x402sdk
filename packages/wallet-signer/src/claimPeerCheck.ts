/**
 * Resident peer-check helper for the claim STOP challenge (CL-PERF-02 addendum 2157).
 *
 * One python3 process, started by the signer before unlock. Each request carries a monotonic id and a fresh nonce. The helper
 * opens a new connection to the CL socket for that request, reads the peer's kernel identity, and only then sends the nonce.
 * Node checks the answer again. No request spawns a process. A helper that dies is restarted in the background, never by a
 * request, and at most one helper exists at any time.
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'

export const PEER_CHECK_PYTHON = '/usr/bin/python3'
export const PEER_CHECK_MAX_IN_FLIGHT = 256
/** Node-side total budget for one request, from send to answer. */
export const PEER_CHECK_TOTAL_MS = 1500
export const PEER_CHECK_RESTART_MIN_MS = 1_000
export const PEER_CHECK_RESTART_MAX_MS = 30_000
/** The backoff resets only after the helper has stayed up this long. */
const PEER_CHECK_STABLE_MS = 30_000
const LINE_MAX = 4096
const PEER_CHECK_KILL_MS = 2_000
const RETIRED_MAX = 65_536

export const PEER_CHECK_NOT_READY = 'challenge helper not ready'
export const PEER_CHECK_EXITED = 'challenge helper exited'
export const PEER_CHECK_BUSY = 'challenge helper busy'
export const PEER_CHECK_PROTOCOL = 'challenge helper protocol'

export type PeerAnswer = Readonly<{ peerPid: number; peerUid: number; peerGid: number; reply: Record<string, unknown> }>
export type PeerRequest = Readonly<{ socketPath: string; nonce: string; cfg: Readonly<Record<string, unknown>> }>
type Child = ChildProcessByStdio<Writable, Readable, null>
type Pending = { nonce: string; resolve: (answer: PeerAnswer) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }

let running = false
let child: Child | undefined
let ready = false
let buffered = ''
let nextId = 1
let spawns = 0
let restartDelay = PEER_CHECK_RESTART_MIN_MS
let restartTimer: ReturnType<typeof setTimeout> | undefined
let stableTimer: ReturnType<typeof setTimeout> | undefined
const pending = new Map<number, Pending>()
/** Ids already settled: 'timeout' answers that arrive late are dropped; a duplicate answer is a protocol violation. */
const retired = new Map<number, 'timeout' | 'answered'>()
/** Children whose exit is expected (stop): their output is ignored. */
const stopping = new WeakSet<Child>()
/** Children whose protocol is broken: their output is ignored, and they are killed. */
const violated = new WeakSet<Child>()
export type ClaimPeerCheckEvent = 'challenge.helper_exit' | 'challenge.protocol'
let sink: ((event: ClaimPeerCheckEvent) => void) | undefined
/** Audit and alert hook for a helper exit or a protocol violation. Fixed codes only, no peer data. Set by the signer. */
export function setClaimPeerCheckSink(fn: ((event: ClaimPeerCheckEvent) => void) | undefined): void {
	sink = fn
}
function emitEvent(event: ClaimPeerCheckEvent): void {
	try {
		sink?.(event)
	} catch {
		// A failed audit write never changes a refusal.
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function retire(id: number, kind: 'timeout' | 'answered'): void {
	retired.set(id, kind)
	if (retired.size > RETIRED_MAX) {
		const oldest = retired.keys().next().value
		if (oldest !== undefined) retired.delete(oldest)
	}
}

function rejectAll(message: string): void {
	for (const [id, entry] of pending) {
		clearTimeout(entry.timer)
		pending.delete(id)
		retire(id, 'timeout')
		entry.reject(new Error(message))
	}
}

/** Maps a helper verdict onto the fixed messages that challengeReporter already classifies. */
function errorFor(code: string, errnoName: string | undefined, syscall: string | undefined): Error {
	switch (code) {
		case 'timeout': return new Error('challenge timeout')
		case 'peer': return new Error('challenge peer credentials mismatch')
		case 'reply': return new Error('reporter challenge identity mismatch')
		case 'live': return new Error('challenge live is false')
		case 'oversized': return new Error('challenge response oversized')
		case 'format':
		case 'short': return new Error('challenge response invalid')
		case 'busy': return new Error(PEER_CHECK_BUSY)
		case 'io': return Object.assign(new Error('challenge io'), { code: errnoName ?? 'EIO', syscall: syscall ?? 'unknown' })
		default: return new Error(PEER_CHECK_PROTOCOL)
	}
}

/** A protocol violation ends the helper. Every pending request is refused, and the backoff restart runs after its exit. */
function violate(c: Child): void {
	if (violated.has(c)) return
	violated.add(c)
	if (child === c) {
		ready = false
		emitEvent('challenge.protocol')
		c.kill('SIGKILL')
	}
	rejectAll(PEER_CHECK_PROTOCOL)
}

function armStable(): void {
	if (stableTimer) clearTimeout(stableTimer)
	stableTimer = setTimeout(() => {
		stableTimer = undefined
		restartDelay = PEER_CHECK_RESTART_MIN_MS
	}, PEER_CHECK_STABLE_MS)
	stableTimer.unref()
}

function handleLine(c: Child, line: string): void {
	if (violated.has(c)) return
	let msg: unknown
	try { msg = JSON.parse(line) } catch { return violate(c) }
	if (!isRecord(msg)) return violate(c)
	if (!ready) {
		if (msg.ready === true && msg.v === 1 && Object.keys(msg).length === 2) {
			ready = true
			armStable()
			return
		}
		return violate(c)
	}
	const id = msg.id
	if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return violate(c)
	const known = pending.get(id)
	if (known === undefined) {
		const kind = retired.get(id)
		if (kind === 'timeout') return
		if (kind === 'answered' || id >= nextId) return violate(c)
		return
	}
	clearTimeout(known.timer)
	pending.delete(id)
	retire(id, 'answered')
	if (msg.nonce !== known.nonce) {
		known.reject(new Error(PEER_CHECK_PROTOCOL))
		return violate(c)
	}
	if (msg.ok !== true) {
		const code = typeof msg.code === 'string' ? msg.code : ''
		const errnoName = typeof msg.errno === 'string' ? msg.errno : undefined
		const syscall = typeof msg.syscall === 'string' ? msg.syscall : undefined
		known.reject(errorFor(code, errnoName, syscall))
		return
	}
	const peer = msg.peer
	const reply = msg.reply
	if (!Array.isArray(peer) || peer.length !== 3 || !peer.every((n) => typeof n === 'number' && Number.isSafeInteger(n)) || !isRecord(reply)) {
		known.reject(new Error(PEER_CHECK_PROTOCOL))
		return violate(c)
	}
	known.resolve({ peerPid: peer[0] as number, peerUid: peer[1] as number, peerGid: peer[2] as number, reply })
}

function onOutput(c: Child, chunk: string): void {
	if (child !== c || stopping.has(c) || violated.has(c)) return
	buffered += chunk
	for (;;) {
		const i = buffered.indexOf('\n')
		if (i < 0) break
		const line = buffered.slice(0, i)
		buffered = buffered.slice(i + 1)
		handleLine(c, line)
		if (child !== c) return
	}
	if (buffered.length > LINE_MAX) violate(c)
}

function exited(c: Child): void {
	if (child !== c) return
	if (running && !violated.has(c)) emitEvent('challenge.helper_exit')
	child = undefined
	ready = false
	buffered = ''
	if (stableTimer) {
		clearTimeout(stableTimer)
		stableTimer = undefined
	}
	rejectAll(PEER_CHECK_EXITED)
	if (!running) return
	const delay = restartDelay
	restartDelay = Math.min(restartDelay * 2, PEER_CHECK_RESTART_MAX_MS)
	restartTimer = setTimeout(() => {
		restartTimer = undefined
		spawnHelper()
	}, delay)
	restartTimer.unref()
}

function spawnHelper(): void {
	if (!running || child !== undefined) return
	spawns += 1
	const c = spawn(PEER_CHECK_PYTHON, ['-I', '-S', '-c', PEER_CHECK_PY], {
		stdio: ['pipe', 'pipe', 'ignore'],
		env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', PYTHONIOENCODING: 'utf-8' },
	})
	child = c
	ready = false
	buffered = ''
	c.stdin.on('error', () => undefined)
	c.stdout.setEncoding('utf8')
	c.stdout.on('data', (chunk: string) => onOutput(c, chunk))
	// 'error' ends the helper only when no process was created (spawn failure). Otherwise 'exit' follows.
	c.on('error', () => {
		if (c.pid === undefined) exited(c)
	})
	c.on('exit', () => exited(c))
}

/** Starts the helper. Called by the signer at start, before unlock. Idempotent. */
export function startClaimPeerCheck(): void {
	if (running) return
	running = true
	spawnHelper()
}

/** Stops the helper. Pending requests are refused; no restart follows. */
export function stopClaimPeerCheck(): void {
	running = false
	if (restartTimer) clearTimeout(restartTimer)
	restartTimer = undefined
	if (stableTimer) clearTimeout(stableTimer)
	stableTimer = undefined
	restartDelay = PEER_CHECK_RESTART_MIN_MS
	ready = false
	rejectAll(PEER_CHECK_EXITED)
	// The old process stays the only one until its exit is seen. exited() clears it; a start() before that schedules the next spawn.
	const c = child
	if (c) {
		stopping.add(c)
		c.kill('SIGTERM')
		const killer = setTimeout(() => {
			if (child === c) c.kill('SIGKILL')
		}, PEER_CHECK_KILL_MS)
		killer.unref()
	}
}

/** One peer check over the resident helper. Never spawns. Refused at once when the helper is not ready or is full. */
export function claimPeerCheckAsk(request: PeerRequest): Promise<PeerAnswer> {
	return new Promise<PeerAnswer>((resolve, reject) => {
		const c = child
		if (!running || c === undefined || !ready || !c.stdin.writable) {
			reject(new Error(PEER_CHECK_NOT_READY))
			return
		}
		if (pending.size >= PEER_CHECK_MAX_IN_FLIGHT) {
			reject(new Error(PEER_CHECK_BUSY))
			return
		}
		const id = nextId++
		const timer = setTimeout(() => {
			if (pending.delete(id)) retire(id, 'timeout')
			reject(new Error('challenge timeout'))
		}, PEER_CHECK_TOTAL_MS)
		pending.set(id, { nonce: request.nonce, resolve, reject, timer })
		c.stdin.write(JSON.stringify({ id, path: request.socketPath, nonce: request.nonce, cfg: request.cfg }) + '\n')
	})
}

/** Resolves once the helper has reported ready. Used by start-up code and tests; requests never wait for it. */
export async function waitClaimPeerCheckReady(timeoutMs = 2_000): Promise<void> {
	const until = Date.now() + timeoutMs
	while (!ready) {
		if (Date.now() > until) throw new Error('claim peer check helper did not become ready')
		await new Promise<void>((resolve) => setTimeout(resolve, 10))
	}
}

/** Observation for tests and the audit: the helper's state and how many times it has been spawned. */
export function claimPeerCheckStatus(): Readonly<{ running: boolean; ready: boolean; spawns: number; inFlight: number; pid: number | undefined }> {
	return { running, ready, spawns, inFlight: pending.size, pid: child?.pid }
}

/*
 * The helper script. Reads one JSON request per line on stdin, and writes one JSON answer per line on stdout. Sockets are
 * non-blocking and multiplexed with selectors, so a slow peer does not hold up the others. A malformed request exits the helper.
 */
const PEER_CHECK_PY = `import errno, json, os, selectors, socket, struct, sys, time
MAX_IN_FLIGHT = 256
IO_S = 0.75
RETRY_S = 0.01
LINE_MAX_PY = 4096
TOTAL_S = 1.5
MAX_LINE = 2048
IN_MAX = 65536
NLS = chr(10)
NL = NLS.encode('ascii')
FIELDS = ('bootId', 'pid', 'startTicks', 'uid', 'generation', 'lockDev', 'lockIno', 'witnessDev', 'witnessIno')
HEX = '0123456789abcdef'
sel = None
jobs = {}

def emit(obj):
    sys.stdout.write(json.dumps(obj, separators=(',', ':')) + NLS)
    sys.stdout.flush()

def errname(exc):
    return errno.errorcode.get(exc.errno or 0, 'EIO')

def peer_of(s):
    if hasattr(socket, 'SO_PEERCRED'):
        return struct.unpack('3i', s.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
    import ctypes
    uid = ctypes.c_uint()
    gid = ctypes.c_uint()
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.getpeereid(s.fileno(), ctypes.byref(uid), ctypes.byref(gid)) != 0:
        raise OSError(ctypes.get_errno(), 'getpeereid')
    pid = struct.unpack('i', s.getsockopt(getattr(socket, 'SOL_LOCAL', 0), 0x002, struct.calcsize('i')))[0]
    return (pid, uid.value, gid.value)

def watch(job, mask):
    if job['reg']:
        sel.modify(job['sock'], mask, job['id'])
    else:
        sel.register(job['sock'], mask, job['id'])
        job['reg'] = True

def close_job(job):
    if job['reg']:
        try:
            sel.unregister(job['sock'])
        except (KeyError, ValueError):
            pass
        job['reg'] = False
    try:
        job['sock'].close()
    except OSError:
        pass
    jobs.pop(job['id'], None)

def done(job, body):
    close_job(job)
    body['id'] = job['id']
    body['nonce'] = job['nonce']
    emit(body)

def fail(job, code, **extra):
    body = {'ok': False, 'code': code}
    body.update(extra)
    done(job, body)

def connected(job):
    try:
        pid, uid, gid = peer_of(job['sock'])
    except OSError:
        fail(job, 'peer')
        return
    cfg = job['cfg']
    if pid != cfg['pid'] or uid != cfg['uid'] or gid < 0:
        fail(job, 'peer')
        return
    job['peer'] = [pid, uid, gid]
    job['out'] = (json.dumps({'v': 1, 'nonce': job['nonce']}, separators=(',', ':')) + NLS).encode('utf-8')
    job['stage'] = 'send'
    job['io'] = time.monotonic() + IO_S
    watch(job, selectors.EVENT_WRITE)

def start_job(msg):
    jid = msg['id']
    if len(jobs) >= MAX_IN_FLIGHT:
        emit({'id': jid, 'nonce': msg['nonce'], 'ok': False, 'code': 'busy'})
        return
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.setblocking(False)
    now = time.monotonic()
    job = {'id': jid, 'nonce': msg['nonce'], 'path': msg['path'], 'cfg': msg['cfg'], 'sock': sock, 'reg': False,
           'stage': 'connect', 't0': now, 'io': now + IO_S, 'out': b'', 'buf': b'', 'peer': None}
    jobs[jid] = job
    try:
        rc = sock.connect_ex(msg['path'])
    except OSError as exc:
        fail(job, 'io', errno=errname(exc), syscall='connect')
        return
    if rc == 0 or rc == errno.EISCONN:
        connected(job)
    elif rc == errno.EAGAIN:
        job['retry'] = now + RETRY_S
    elif rc in (errno.EINPROGRESS, errno.EALREADY):
        watch(job, selectors.EVENT_WRITE)
    else:
        fail(job, 'io', errno=errno.errorcode.get(rc, 'EIO'), syscall='connect')

def judge(job):
    buf = job['buf']
    i = buf.find(NL)
    if i < 0:
        if len(buf) > MAX_LINE:
            fail(job, 'oversized')
        return
    if i > MAX_LINE:
        fail(job, 'oversized')
        return
    try:
        reply = json.loads(buf[:i].decode('utf-8'))
    except ValueError:
        fail(job, 'format')
        return
    if not isinstance(reply, dict):
        fail(job, 'format')
        return
    cfg = job['cfg']
    if reply.get('v') != 1 or reply.get('nonce') != job['nonce'] or any(reply.get(k) != cfg[k] for k in FIELDS):
        fail(job, 'reply')
        return
    if reply.get('live') is not True:
        fail(job, 'live')
        return
    done(job, {'ok': True, 'peer': job['peer'], 'reply': reply})

def step(job):
    sock = job['sock']
    stage = job['stage']
    try:
        if stage == 'connect':
            rc = sock.connect_ex(job['path'])
            if rc == 0 or rc == errno.EISCONN:
                connected(job)
            elif rc == errno.EAGAIN:
                job['retry'] = time.monotonic() + RETRY_S
            elif rc not in (errno.EINPROGRESS, errno.EALREADY):
                fail(job, 'io', errno=errno.errorcode.get(rc, 'EIO'), syscall='connect')
        elif stage == 'send':
            n = sock.send(job['out'])
            job['out'] = job['out'][n:]
            if not job['out']:
                job['stage'] = 'read'
                job['io'] = time.monotonic() + IO_S
                watch(job, selectors.EVENT_READ)
        else:
            chunk = sock.recv(512)
            if not chunk:
                fail(job, 'short')
                return
            job['buf'] += chunk
            job['io'] = time.monotonic() + IO_S
            judge(job)
    except BlockingIOError:
        return
    except OSError as exc:
        fail(job, 'io', errno=errname(exc), syscall=stage)

def handle(line):
    try:
        msg = json.loads(line.decode('utf-8'))
    except ValueError:
        raise SystemExit(4)
    if not isinstance(msg, dict):
        raise SystemExit(4)
    jid = msg.get('id')
    nonce = msg.get('nonce')
    cfg = msg.get('cfg')
    path = msg.get('path')
    if type(jid) is not int or jid < 1 or jid in jobs or not isinstance(path, str) or not isinstance(nonce, str) or len(nonce) != 48 \\
            or any(c not in HEX for c in nonce) or not isinstance(cfg, dict) or any(k not in cfg for k in FIELDS):
        raise SystemExit(4)
    start_job({'id': jid, 'nonce': nonce, 'path': path, 'cfg': cfg})

def expire(now):
    for job in list(jobs.values()):
        if now - job['t0'] >= TOTAL_S or now >= job['io']:
            fail(job, 'timeout')
        elif job.get('retry') is not None and now >= job['retry']:
            job['retry'] = None
            step(job)

def next_wait(now):
    if not jobs:
        return None
    due = min(min(j['t0'] + TOTAL_S, j['io']) for j in jobs.values())
    for j in jobs.values():
        if j.get('retry') is not None and j['retry'] < due:
            due = j['retry']
    return max(0.0, due - now)

def main():
    global sel
    sel = selectors.DefaultSelector()
    fd = sys.stdin.fileno()
    os.set_blocking(fd, False)
    sel.register(fd, selectors.EVENT_READ, -1)
    emit({'ready': True, 'v': 1})
    inbuf = b''
    while True:
        expire(time.monotonic())
        for key, mask in sel.select(next_wait(time.monotonic())):
            if key.data == -1:
                try:
                    data = os.read(fd, 65536)
                except BlockingIOError:
                    continue
                if not data:
                    return 0
                inbuf += data
                while NL in inbuf:
                    i = inbuf.index(NL)
                    line = inbuf[:i]
                    inbuf = inbuf[i + 1:]
                    handle(line)
                if len(inbuf) > LINE_MAX_PY:
                    return 3
            else:
                job = jobs.get(key.data)
                if job is not None:
                    step(job)

if __name__ == '__main__':
    sys.exit(main())
`
