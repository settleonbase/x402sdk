import { CL_PAYMENT_PATH, type ClPaymentTls, type VerifiedClRequest } from './clPaymentIngress'
import type { ScopeWork } from './clScopeStop'
import { CL_JOB_VERSION } from './clAdmission'
import { CL_WITHDRAW_VERSION } from './clWithdrawAdmission'
import { createHash, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { TLSSocket } from 'node:tls'
import { bigintReplacer } from './audit'
import type { ProxiedListen, TlsListen, UnixListen } from './config'
import { ErrorCode, SignerError } from './errors'
import { gasTopupRpcRefusal } from './gasKeeper'
import { errorMessage } from './redact'
import type { SignerService } from './service'

const MAX_BODY = 256 * 1024

type RpcRequest = { jsonrpc?: string; id?: unknown; method?: string; params?: unknown }

/** Identity headers nginx sets on the proxied listener. Lower-case, as Node reports them. */
export const PROXY_HEADERS = {
	cn: 'x-ws-client-cn',
	verify: 'x-ws-client-verify',
	fingerprint: 'x-ws-client-fingerprint',
	serial: 'x-ws-client-serial',
	remoteAddr: 'x-ws-remote-addr',
	proxyAuth: 'x-ws-proxy-auth',
} as const
const PROXY_HEADER_PREFIX = 'x-ws-'
const KNOWN_PROXY_HEADERS = new Set<string>(Object.values(PROXY_HEADERS))
/** Client names are certificate CNs; anything outside this set is refused, whatever nginx sent. */
const CN_PATTERN = /^[A-Za-z0-9._-]{1,64}$/

type Via = 'tls' | 'unix' | 'proxied' | 'cl-payment-tls'
type Identity = { client: string; via: Via; fingerprint?: string; serial?: string; remoteAddr?: string }

/**
 * Client JSON-RPC listeners.
 *  - tls: direct TLS. A client certificate signed by the configured CA is required (requestCert +
 *    rejectUnauthorized: a handshake without one fails before any HTTP). Client name = cert CN.
 *  - proxied: behind a local nginx that terminates TLS and verifies the client certificate. The
 *    client name comes from X-WS-Client-CN, trusted only here and only with X-WS-Client-Verify:
 *    SUCCESS. Unix socket preferred; loopback TCP needs the X-WS-Proxy-Auth secret.
 *  - unix: a fixed client per socket (local tools).
 * Any X-WS-* header arriving on tls or unix is a forgery attempt and the request is refused.
 * Optional second factor everywhere: `Authorization: Bearer <token>` against policy tokenSha256.
 */
/** Listener events go to stderr and to the audit log. Nothing is dropped. */
export function makeListenerSink(svc: SignerService, write: (s: string) => void = (s) => void process.stderr.write(s)): (e: ListenerEvent) => void {
	return (e) => {
		write(`[listener] ${e.client} ${e.event} ${e.path}${e.detail ? ` ${e.detail}` : ''}\n`)
		svc.audit.write({ event: `listener.${e.event}`, client: e.client, path: e.path, detail: e.detail })
	}
}

/** Per-listener events. A failure is reported and contained to its own listener. */
export type ListenerEvent = { client: string; path: string; event: 'listening' | 'bind_failed' | 'group_mismatch' | 'runtime_error'; detail?: string }

export function startRpcServers(
	svc: SignerService,
	cfg: { tls?: TlsListen; unix?: UnixListen[]; proxied?: ProxiedListen; clPaymentTls?: ClPaymentTls },
	onEvent: (e: ListenerEvent) => void = () => undefined,
	opts?: { deferClListeners?: boolean },
): Server[] {
	const servers: Server[] = []
	const deferCl = opts?.deferClListeners === true
	const deferredClBinds: Array<(attemptId?: number) => void> = []
	const pairedCl = deferCl && cfg.clPaymentTls !== undefined
	let clUnixBound = false
	let clTlsBound = false
	let clPairClosing = false
	let clPairOpening = false
	let clAttemptId = 0
	let clTlsAvailable = false
	let clPairServiceEpoch: number | undefined
	const clPairServers: Server[] = []
	const serverAttempt = new WeakMap<Server, number>()
	const closingServers = new WeakSet<Server>()
	const clPairEpochCurrent = () => clPairServiceEpoch === undefined ||
		(typeof svc.clListenerEpoch !== 'function' || svc.clListenerEpoch() === clPairServiceEpoch)
	const updateClHealth = (attemptId: number) => {
		if (pairedCl && attemptId === clAttemptId) {
			const ready = clUnixBound && clTlsBound
			if (ready) clPairOpening = false
			svc.setClListenersReady(ready)
			if (ready && typeof svc.clListenerEpoch === 'function') clPairServiceEpoch = svc.clListenerEpoch()
		}
	}
	const failClPair = (attemptId = clAttemptId, runtime = false) => {
		if (!pairedCl) return
		if (attemptId !== clAttemptId) return
		const wasReady = typeof svc.clListenersReady === 'function' && svc.clListenersReady()
		clAttemptId++
		clPairClosing = true
		clPairOpening = false
		clUnixBound = false
		clTlsBound = false
		svc.setClListenersReady(false, runtime && wasReady)
		for (const server of clPairServers) if (server.listening) {
			closingServers.add(server)
			server.close()
		}
	}
	if (cfg.tls) {
		const t = cfg.tls
		const srv = createHttpsServer(
			{
				key: readFileSync(t.key),
				cert: readFileSync(t.cert),
				ca: readFileSync(t.ca),
				requestCert: true,
				rejectUnauthorized: true,
				minVersion: 'TLSv1.3',
			},
			(req, res) => {
				if (rejectForgedProxyHeaders(svc, req, res, 'tls')) return
				const sock = req.socket as TLSSocket
				const cert = sock.getPeerCertificate()
				const cn = sock.authorized && cert?.subject?.CN ? String(cert.subject.CN) : ''
				void handle(svc, { client: cn, via: 'tls', fingerprint: cert?.fingerprint256 }, req, res)
			},
		)
		srv.listen(t.port, t.host)
		servers.push(srv)
	}
	if (cfg.clPaymentTls && svc.guardedClIngress) {
		const cl = cfg.clPaymentTls
		try {
			const srv = createHttpsServer({
				key: readFileSync(cl.key), cert: readFileSync(cl.cert), ca: readFileSync(cl.ca),
				requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3',
			}, (req, res) => {
				if (rejectForgedProxyHeaders(svc, req, res, 'cl-payment-tls')) return
				const socket = req.socket as TLSSocket
				const cert = socket.getPeerCertificate()
				const identity = socket.authorized && cert?.subject?.CN ? String(cert.subject.CN) : ''
				if (socket.localAddress !== '127.0.0.1' || socket.remoteFamily !== 'IPv4' ||
					socket.remoteAddress !== '127.0.0.1' || req.url !== CL_PAYMENT_PATH ||
					!svc.guardedClIngress?.matchClient(identity, cert?.fingerprint256 ?? '')) {
					return send(res, 403, { error: 'CL TLS identity or path refused' })
				}
				if (req.method === 'GET' && typeof svc.clListenersReady === 'function' && !svc.clListenersReady()) {
					return send(res, 503, { error: 'unified CL ingress is unavailable' })
				}
				if (req.method === 'GET') return send(res, 200, { generation: svc.clRpcAdmissionGeneration() })
				void handle(svc, { client: identity, via: 'cl-payment-tls', fingerprint: cert.fingerprint256 }, req, res)
			})
			clTlsAvailable = true
			srv.on('error', () => {
				if (pairedCl) failClPair(serverAttempt.get(srv) ?? clAttemptId, true)
				else {
					svc.guardedClIngress?.setListening(false)
					svc.setClListenersReady?.(false)
				}
				onEvent({ client: 'vdr-payout', path: CL_PAYMENT_PATH, event: 'bind_failed' })
			})
			srv.on('close', () => {
					closingServers.delete(srv)
				if (!pairedCl) {
					svc.guardedClIngress?.setListening(false)
					svc.setClListenersReady?.(false)
				}
				else if (!clPairClosing) failClPair(serverAttempt.get(srv) ?? clAttemptId, true)
			})
			const bindClPaymentTls = (attemptId = clAttemptId) => {
				if (pairedCl && attemptId !== clAttemptId) { if (srv.listening) srv.close(); return }
				if (closingServers.has(srv)) { srv.once('close', () => bindClPaymentTls(attemptId)); return }
				if (srv.listening) {
					if (pairedCl) {
						const address = srv.address()
						if (!address || typeof address === 'string' || address.address !== '127.0.0.1' || address.family !== 'IPv4') { failClPair(attemptId); return }
						serverAttempt.set(srv, attemptId)
						clTlsBound = true
						updateClHealth(attemptId)
					} else srv.once('close', () => bindClPaymentTls(attemptId))
					return
				}
				if (pairedCl) serverAttempt.set(srv, attemptId)
				try { srv.listen(cl.port, '127.0.0.1', () => {
					if (pairedCl && attemptId !== clAttemptId) { srv.close(); return }
					if (pairedCl && !clPairEpochCurrent()) { failClPair(attemptId); return }
					const address = srv.address()
					if (!address || typeof address === 'string' || address.address !== '127.0.0.1' || address.family !== 'IPv4') {
						if (pairedCl) failClPair(attemptId)
						else srv.close()
						return
					}
					if (pairedCl) {
						clTlsBound = true
						updateClHealth(attemptId)
					} else {
						svc.guardedClIngress?.setListening(true)
						svc.setClListenersReady?.(true)
					}
					onEvent({ client: 'vdr-payout', path: CL_PAYMENT_PATH, event: 'listening' })
				}) } catch {
					if (pairedCl) failClPair(attemptId)
					else {
						svc.guardedClIngress?.setListening(false)
						svc.setClListenersReady?.(false)
					}
				}
			}
			if (deferCl) deferredClBinds.push(bindClPaymentTls)
			else bindClPaymentTls()
			servers.push(srv)
			if (pairedCl) clPairServers.push(srv)
		} catch {
			clTlsAvailable = false
			if (pairedCl) failClPair()
			onEvent({ client: 'vdr-payout', path: CL_PAYMENT_PATH, event: 'bind_failed' })
		}
	}
	if (cfg.proxied) {
		const p = cfg.proxied
		const secret = p.secretSha256 ? Buffer.from(p.secretSha256.replace(/^0x/, ''), 'hex') : undefined
		const srv = createHttpServer((req, res) => {
			const id = proxiedIdentity(svc, req, res, secret)
			if (id) void handle(svc, id, req, res)
		})
		if (p.path) {
			if (existsSync(p.path)) unlinkSync(p.path)
			srv.listen(p.path, () => chmodSync(p.path!, p.mode ?? 0o660))
		} else {
			srv.listen(p.port, p.host)
		}
		servers.push(srv)
	}
	// Each unix listener is isolated: its bind or runtime errors close only that listener.
	// The group comes from the setgid directory the socket is created in; there is no chown.
	// If a declared gid does not match after listen, only this listener is closed.
	// When deferred, the vdr-payout unix socket waits for cold-start readiness.
	for (const u of cfg.unix ?? []) {
		const srv = createHttpServer((req, res) => {
			if (rejectForgedProxyHeaders(svc, req, res, 'unix')) return
			handle(svc, { client: u.client, via: 'unix' }, req, res).catch((err: unknown) => {
				onEvent({ client: u.client, path: u.path, event: 'runtime_error', detail: errorMessage(err) })
				if (!res.headersSent) res.destroy()
			})
		})
		srv.on('error', (err: Error) => {
			if (pairedCl && u.client === 'vdr-payout') {
				clUnixBound = false
				failClPair(serverAttempt.get(srv) ?? clAttemptId, true)
			} else if (u.client === 'vdr-payout') {
				svc.setClListenersReady?.(false, true)
			}
			onEvent({ client: u.client, path: u.path, event: 'bind_failed', detail: err.message })
			if (srv.listening) srv.close()
		})
		if (pairedCl && u.client === 'vdr-payout') srv.on('close', () => {
			closingServers.delete(srv)
			if (!clPairClosing) failClPair(serverAttempt.get(srv) ?? clAttemptId, true)
		})
		else if (u.client === 'vdr-payout') srv.on('close', () => svc.setClListenersReady?.(false, true))
		const bindUnix = (attemptId = clAttemptId) => {
			if (pairedCl && u.client === 'vdr-payout' && attemptId !== clAttemptId) { if (srv.listening) srv.close(); return }
			if (pairedCl && u.client === 'vdr-payout' && closingServers.has(srv)) { srv.once('close', () => bindUnix(attemptId)); return }
			if (srv.listening) {
				if (pairedCl && u.client === 'vdr-payout') {
					if (!existsSync(u.path) || (u.gid !== undefined && statSync(u.path).gid !== u.gid)) { failClPair(attemptId); return }
					serverAttempt.set(srv, attemptId)
					clUnixBound = true
					updateClHealth(attemptId)
				} else srv.once('close', () => bindUnix(attemptId))
				return
			}
			try {
				if (pairedCl && u.client === 'vdr-payout') serverAttempt.set(srv, attemptId)
				if (existsSync(u.path)) unlinkSync(u.path)
				srv.listen(u.path, () => {
					try {
						if (pairedCl && u.client === 'vdr-payout' && attemptId !== clAttemptId) { srv.close(); return }
						if (pairedCl && u.client === 'vdr-payout' && !clPairEpochCurrent()) { failClPair(attemptId); return }
						chmodSync(u.path, u.mode ?? 0o660)
						if (u.gid !== undefined && statSync(u.path).gid !== u.gid) {
							onEvent({ client: u.client, path: u.path, event: 'group_mismatch', detail: `expected gid ${u.gid}, socket gid ${statSync(u.path).gid}` })
							srv.close()
							return
						}
						if (pairedCl && u.client === 'vdr-payout') {
							clUnixBound = true
							updateClHealth(attemptId)
						} else if (u.client === 'vdr-payout') {
							svc.setClListenersReady?.(true)
						}
						onEvent({ client: u.client, path: u.path, event: 'listening' })
					} catch (err) {
						if (pairedCl && u.client === 'vdr-payout') failClPair(attemptId)
						onEvent({ client: u.client, path: u.path, event: 'bind_failed', detail: errorMessage(err) })
						srv.close()
					}
				})
			} catch (err) {
				if (pairedCl && u.client === 'vdr-payout') failClPair(attemptId)
				onEvent({ client: u.client, path: u.path, event: 'bind_failed', detail: errorMessage(err) })
			}
		}
		if (deferCl && u.client === 'vdr-payout') deferredClBinds.push(bindUnix)
		else bindUnix()
		servers.push(srv)
		if (pairedCl && u.client === 'vdr-payout') clPairServers.push(srv)
	}
	if (deferCl) {
		svc.registerClListenerOpener(() => {
			if (pairedCl) {
				if (clPairOpening && clPairEpochCurrent()) return
				if (clUnixBound && clTlsBound && clPairServers.every((server) => server.listening) && clPairEpochCurrent()) return
				if (clPairOpening) failClPair(clAttemptId)
				clAttemptId++
				clPairClosing = false
				clUnixBound = false
				clTlsBound = false
				clPairOpening = true
				clPairServiceEpoch = typeof svc.clListenerEpoch === 'function' ? svc.clListenerEpoch() : undefined
				updateClHealth(clAttemptId)
			}
			if (pairedCl && (!svc.guardedClIngress || !clTlsAvailable)) { failClPair(clAttemptId); return }
			for (const bind of deferredClBinds) bind(clAttemptId)
		})
	}
	return servers
}

function proxyHeaderNames(req: IncomingMessage): string[] {
	return Object.keys(req.headersDistinct).filter((h) => h.startsWith(PROXY_HEADER_PREFIX))
}

/** On listeners that are not behind nginx, an X-WS-* header can only be a forgery. */
function rejectForgedProxyHeaders(svc: SignerService, req: IncomingMessage, res: ServerResponse, via: Via): boolean {
	const forged = proxyHeaderNames(req)
	if (forged.length === 0) return false
	svc.audit.write({ event: 'deny', via, reason: 'forged_proxy_header', headers: forged })
	send(res, 400, { error: 'identity headers are not accepted on this listener' })
	return true
}

/** One value per header; duplicates mean something upstream passed a client copy through. */
function single(req: IncomingMessage, name: string): string | undefined | null {
	const v = req.headersDistinct[name]
	if (!v) return undefined
	return v.length === 1 ? v[0]! : null
}

function proxiedIdentity(svc: SignerService, req: IncomingMessage, res: ServerResponse, secret?: Buffer): Identity | null {
	const deny = (status: number, reason: string, extra: Record<string, unknown> = {}) => {
		svc.audit.write({ event: 'deny', via: 'proxied', reason, ...extra })
		send(res, status, { error: status === 401 ? 'client certificate required' : 'bad proxy headers' })
		return null
	}
	const unknown = proxyHeaderNames(req).filter((h) => !KNOWN_PROXY_HEADERS.has(h))
	if (unknown.length) return deny(400, 'unknown_proxy_header', { headers: unknown })
	for (const h of KNOWN_PROXY_HEADERS) if (single(req, h) === null) return deny(400, 'duplicate_proxy_header', { header: h })
	if (secret) {
		const got = createHash('sha256').update(single(req, PROXY_HEADERS.proxyAuth) ?? '').digest()
		if (!timingSafeEqual(got, secret)) return deny(403, 'bad_proxy_secret')
	}
	const verify = single(req, PROXY_HEADERS.verify)
	const cn = single(req, PROXY_HEADERS.cn) ?? ''
	const remoteAddr = single(req, PROXY_HEADERS.remoteAddr) ?? undefined
	if (verify !== 'SUCCESS') return deny(401, 'client_cert_not_verified', { verify: verify?.slice(0, 64), remoteAddr })
	if (!CN_PATTERN.test(cn)) return deny(401, 'bad_client_cn', { remoteAddr })
	return {
		client: cn,
		via: 'proxied',
		fingerprint: single(req, PROXY_HEADERS.fingerprint) ?? undefined,
		serial: single(req, PROXY_HEADERS.serial) ?? undefined,
		remoteAddr,
	}
}

/**
 * True when an admission answer is the committed ACK of the request: the four fields exactly, the version of the request, ACCEPTED, the same key and a
 * 0x-prefixed 32-byte fingerprint. Any other shape goes through the ordinary delivery path.
 */
export function isCommittedAdmissionAck(committed: { admissionVersion?: unknown; paymentKey?: unknown; requestFingerprint?: unknown; status?: unknown }, params: { admissionVersion?: unknown; idempotencyKey?: unknown }): boolean {
	const version = params.admissionVersion
	return Object.keys(committed).sort().join() === 'admissionVersion,paymentKey,requestFingerprint,status' &&
		(version === CL_JOB_VERSION || version === CL_WITHDRAW_VERSION) && committed.admissionVersion === version &&
		committed.status === 'ACCEPTED' && committed.paymentKey === params.idempotencyKey &&
		typeof committed.requestFingerprint === 'string' && /^0x[0-9a-f]{64}$/.test(committed.requestFingerprint)
}

/** The committed ACK, as returned out of the lock (C.1). It carries the key the terminal wait needs, and the request id. */
type CommittedAdmissionMarker = { committedAdmission: true; admissionVersion: string; paymentKey: string; requestFingerprint: string; id: string | number | null }

function isCommittedAdmissionMarker(value: unknown): value is CommittedAdmissionMarker {
	return typeof value === 'object' && value !== null && (value as { committedAdmission?: unknown }).committedAdmission === true
}

/**
 * Waits for the terminal answer of a committed admission (C.1, C.2). A close of the HTTP response ends only this waiter, with no write.
 * Any other end is answered PENDING with its reason, as the wait decides.
 */
async function answerCommittedAdmission(svc: SignerService, client: string, ack: CommittedAdmissionMarker, res: ServerResponse): Promise<void> {
	const abort = new AbortController()
	const gone = () => { if (!res.writableFinished) abort.abort() }
	res.once('close', gone)
	let reply: Awaited<ReturnType<SignerService['waitClTerminal']>>
	try {
		reply = await svc.waitClTerminal(client, ack.paymentKey, ack.requestFingerprint, ack.admissionVersion, abort.signal)
	} catch {
		// The admission is already committed (PM-02 item 4): an internal fault is never a JSON-RPC refusal. It is PENDING/timeout.
		reply = { admissionVersion: ack.admissionVersion, paymentKey: ack.paymentKey, requestFingerprint: ack.requestFingerprint, status: 'PENDING', reason: 'timeout' }
	} finally {
		res.off('close', gone)
	}
	if (abort.signal.aborted) return
	await sendCommittedAdmissionReceipt(res, { jsonrpc: '2.0', id: ack.id, result: reply })
}

function sendCommittedAdmissionReceipt(res: ServerResponse, delivery: unknown): Promise<void> {
	return new Promise<void>((resolve) => {
		const terminal = () => {
			res.off('finish', terminal)
			res.off('close', terminal)
			resolve()
		}
		res.once('finish', terminal)
		res.once('close', terminal)
		if (res.writableFinished || res.destroyed) { terminal(); return }
		try { send(res, 200, delivery) }
		catch { res.destroy() }
	})
}

async function handle(svc: SignerService, id: Identity, req: IncomingMessage, res: ServerResponse): Promise<void> {
	const client = id.client
	try {
		if (!client) return send(res, 401, { error: 'client certificate required' })
		if ((id.via === 'cl-payment-tls' || client === 'vdr-payout') &&
			typeof svc.clListenersReady === 'function' && !svc.clListenersReady()) {
			return send(res, 503, { error: 'unified CL ingress is unavailable' })
		}
		try {
			svc.authorizeClient(client)
			checkToken(svc, client, req)
		} catch (e) {
			svc.audit.write({ event: 'deny', client, via: id.via, fingerprint: id.fingerprint, serial: id.serial, remoteAddr: id.remoteAddr, reason: 'unauthorized' })
			return send(res, 403, rpcError(null, e))
		}
		if (req.method === 'GET' && req.url === '/healthz') return send(res, 200, { state: svc.state })
		if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
		const listenerEpoch = typeof svc.clListenerEpoch === 'function' ? svc.clListenerEpoch() : undefined
		const generation = svc.clRpcAdmissionGeneration()
		const body = await readBody(req)
		let parsed: RpcRequest
		try {
			parsed = JSON.parse(body.toString('utf8')) as RpcRequest
		} catch {
			return send(res, 200, rpcError(null, new SignerError(ErrorCode.PARSE_ERROR, 'parse error')))
		}
		try {
			if ((id.via === 'cl-payment-tls' || client === 'vdr-payout') && typeof svc.clListenersReady === 'function' &&
				(!svc.clListenersReady() || listenerEpoch !== svc.clListenerEpoch())) {
				throw new SignerError(ErrorCode.POLICY_DENIED, 'unified CL ingress changed while request was being read')
			}
			const admission = String(parsed.method) === 'signer_sendTransaction' &&
				parsed.params !== null && typeof parsed.params === 'object' && Object.hasOwn(parsed.params, 'admissionVersion')
			let authenticatedIngress: VerifiedClRequest | null = null
			if (id.via === 'cl-payment-tls' && !admission) {
				throw new SignerError(ErrorCode.UNAUTHORIZED, 'dedicated CL payment TLS route accepts only guarded admission')
			}
			if (admission) {
				const ingress = svc.guardedClIngress
				if (!ingress || id.via !== 'cl-payment-tls' || !id.fingerprint || req.url !== ingress.path) {
					throw new SignerError(ErrorCode.UNAUTHORIZED, 'CL payment ingress requires loopback mTLS and a verified request')
				}
				authenticatedIngress = ingress.verify(client, id.fingerprint, 'POST', req.url, body, req.headersDistinct)
				if (!authenticatedIngress || (generation !== null && authenticatedIngress.generation !== generation)) throw new SignerError(ErrorCode.UNAUTHORIZED, 'CL payment request signature, freshness or generation refused')
			}
			const respond = async (work?: ScopeWork): Promise<void | CommittedAdmissionMarker> => {
				let result: unknown
				if (authenticatedIngress) {
					const params = parsed.params as Record<string, unknown>
					if (parsed.jsonrpc !== '2.0' || (typeof parsed.id !== 'string' && typeof parsed.id !== 'number') || Array.isArray(params)) {
						throw new SignerError(ErrorCode.INVALID_PARAMS,'CL admission requires a correlated request object')
					}
					if (!work) throw new SignerError(ErrorCode.POLICY_DENIED, 'unified CL admission is unavailable')
					const committed = await svc.acceptClPayment(client, params as never, authenticatedIngress, work, listenerEpoch)
					// Admission committed and its durable effect completed. Keep the activity lock
					// through delivery, without treating an undelivered queue-only ACK as a signature.
					if (isCommittedAdmissionAck(committed, params)) {
						// C.1: the lock is released before the answer is awaited; the terminal answer is sent after withClRpcDelivery returns.
						return { committedAdmission: true, admissionVersion: committed.admissionVersion, paymentKey: committed.paymentKey, requestFingerprint: committed.requestFingerprint, id: parsed.id ?? null }
					}
					result = committed
				} else {
					result = await dispatch(svc, client, parsed, id.via, req.url === '/rpc')
				}
				const delivery = { jsonrpc: '2.0', id: parsed.id ?? null, result }
				if (!work) return send(res, 200, delivery)
				const digest = createHash('sha256').update(JSON.stringify(result)).digest('hex')
				await work.effect('rpc-delivery:' + digest, () => new Promise<void>((resolve, reject) => {
					const finish = () => { res.off('close', closed); resolve() }
					const closed = () => { res.off('finish', finish); reject(new Error('CL response delivery interrupted')) }
					res.once('finish', finish)
					res.once('close', closed)
					if (res.destroyed) { closed(); return }
					send(res, 200, delivery)
				}), () => parsed.method === 'signer_sendTransaction')
			}
			const guarded = ['signer_sendTransaction', 'eth_signTransaction', 'eth_signTypedData_v4', 'personal_sign'].includes(String(parsed.method))
			const outcome = guarded ? await svc.withClRpcDelivery(client, String(parsed.method), parsed.params, generation, respond) : await respond()
			if (isCommittedAdmissionMarker(outcome)) return await answerCommittedAdmission(svc, client, outcome, res)
			return outcome
		} catch (e) {
			if (res.headersSent || res.destroyed) return
			return send(res, 200, rpcError(parsed.id ?? null, e))
		}
	} catch (e) {
		return send(res, 500, rpcError(null, e))
	}
}

function checkToken(svc: SignerService, client: string, req: IncomingMessage): void {
	const want = svc.policy.client(client)?.tokenSha256
	if (!want) return
	const header = String(req.headers.authorization ?? '')
	const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
	const got = createHash('sha256').update(token).digest()
	const exp = Buffer.from(want.replace(/^0x/, ''), 'hex')
	if (exp.length !== got.length || !timingSafeEqual(exp, got)) throw new SignerError(ErrorCode.UNAUTHORIZED, 'bad token')
}

async function dispatch(svc: SignerService, client: string, r: RpcRequest, via: Via, rpcPath: boolean): Promise<unknown> {
	const refusal = gasTopupRpcRefusal(String(r.method ?? ''), client)
	if (refusal === 'oracle-daemon') throw new SignerError(ErrorCode.UNAUTHORIZED, 'oracle-daemon cannot call the gas keeper')
	if (refusal === 'client-rpc') throw new SignerError(ErrorCode.METHOD_NOT_FOUND, 'gas top-up is not a client RPC method')
	const p = r.params
	const obj = (Array.isArray(p) ? p[0] : p) as Record<string, unknown> | undefined
	switch (r.method) {
		case 'signer_status': {
			const denied = svc.deniedList()
			return { state: svc.state, version: svc.status().version, arrays: svc.policy.arraysOf(client), denied, compromised: denied }
		}
		case 'signer_accounts':
			return svc.accounts(client, obj?.keyArray as string | undefined, obj?.chainId !== undefined ? Number(obj.chainId) : undefined)
		case 'eth_accounts':
			return svc.accounts(client)
		case 'signer_denied':
			return svc.deniedList()
		case 'signer_compromised':
			return svc.compromisedList()
		case 'signer_getAddress':
			return svc.boundAddress(client, obj?.keyArray as string | undefined)
		case 'signer_sendTransaction':
			if (!obj) throw new SignerError(ErrorCode.INVALID_PARAMS, 'params object required')
			if (Object.hasOwn(obj, 'admissionVersion')) {
				throw new SignerError(ErrorCode.INVALID_PARAMS, 'CL admission requires a correlated request object')
			}
			return svc.sendTransaction(client, obj as never)
		case 'signer_getClPayment':
			if (!obj || r.jsonrpc !== '2.0' || (typeof r.id !== 'string' && typeof r.id !== 'number') || Array.isArray(p)) {
				throw new SignerError(ErrorCode.INVALID_PARAMS,'CL status requires a correlated request object')
			}
			return svc.getClPayment(client,obj as never,via === 'unix' && rpcPath)
		case 'signer_getClPaymentProof':
			if (!obj || r.jsonrpc !== '2.0' || (typeof r.id !== 'string' && typeof r.id !== 'number') || Array.isArray(p)) {
				throw new SignerError(ErrorCode.INVALID_PARAMS,'CL payment proof requires a correlated request object')
			}
			return svc.getClPaymentProof(client,obj as never,via === 'unix' && rpcPath)
		case 'signer_getClWithdraw':
			if (!obj || r.jsonrpc !== '2.0' || (typeof r.id !== 'string' && typeof r.id !== 'number') || Array.isArray(p)) {
				throw new SignerError(ErrorCode.INVALID_PARAMS,'CL withdraw status requires a correlated request object')
			}
			return svc.getClWithdraw(client,obj as never,via === 'unix' && rpcPath)
		case 'signer_getClWithdrawProof':
			if (!obj || r.jsonrpc !== '2.0' || (typeof r.id !== 'string' && typeof r.id !== 'number') || Array.isArray(p)) {
				throw new SignerError(ErrorCode.INVALID_PARAMS,'CL withdraw proof requires a correlated request object')
			}
			return svc.getClWithdrawProof(client,obj as never,via === 'unix' && rpcPath)
			case 'signer_getClReadiness':
				if (!obj || Object.keys(obj).length !== 0 || r.jsonrpc !== '2.0' || (typeof r.id !== 'string' && typeof r.id !== 'number') || Array.isArray(p)) {
					throw new SignerError(ErrorCode.INVALID_PARAMS, 'CL readiness requires a correlated request with empty params')
				}
				return svc.getClReadiness(client, via === 'unix' && rpcPath)
		case 'signer_fenceClTicket':
			if (!obj) throw new SignerError(ErrorCode.INVALID_PARAMS, 'params object required')
			if (Object.hasOwn(obj, 'proofVersion')) {
				if (via !== 'unix') throw new SignerError(ErrorCode.UNAUTHORIZED, 'CL observation requires the Unix listener')
				if (r.jsonrpc !== '2.0' || typeof r.id !== 'string' || !r.id || Array.isArray(p)) {
					throw new SignerError(ErrorCode.INVALID_PARAMS, 'CL observation requires a correlated JSON-RPC request')
				}
			}
			return svc.fenceClTicket(client, obj as never)
		case 'signer_getTransaction':
			return svc.getTransaction(client, (obj ?? {}) as { idempotencyKey?: string; hash?: string })
		case 'eth_signTransaction':
			if (!obj) throw new SignerError(ErrorCode.INVALID_PARAMS, 'tx object required')
			return svc.signTransaction(client, obj)
		case 'eth_signTypedData_v4': {
			if (!Array.isArray(p) || p.length < 2) throw new SignerError(ErrorCode.INVALID_PARAMS, '[address, typedData] required')
			const typed = typeof p[1] === 'string' ? JSON.parse(p[1]) : p[1]
			return svc.signTypedData(client, String(p[0]), typed)
		}
		case 'personal_sign':
			if (!Array.isArray(p) || p.length < 2) throw new SignerError(ErrorCode.INVALID_PARAMS, '[message, address] required')
			return svc.personalSign(client, String(p[0]), String(p[1]))
		case 'eth_sign':
			throw new SignerError(ErrorCode.METHOD_NOT_FOUND, 'eth_sign is disabled')
		default:
			throw new SignerError(ErrorCode.METHOD_NOT_FOUND, `unknown method ${String(r.method)}`)
	}
}

function rpcError(id: unknown, e: unknown): Record<string, unknown> {
	const se = e instanceof SignerError ? e : new SignerError(ErrorCode.INTERNAL, errorMessage(e))
	return { jsonrpc: '2.0', id, error: { code: se.code, message: se.message, data: se.data } }
}

function send(res: ServerResponse, status: number, body: unknown): void {
	if (res.headersSent) return
	const text = JSON.stringify(body, bigintReplacer)
	res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
	res.end(text)
}

function readBody(req: IncomingMessage): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		let size = 0
		const chunks: Buffer[] = []
		req.on('data', (c: Buffer) => {
			size += c.length
			if (size > MAX_BODY) {
				reject(new SignerError(ErrorCode.INVALID_REQUEST, 'body too large'))
				req.destroy()
				return
			}
			chunks.push(c)
		})
		req.on('end', () => resolve(Buffer.concat(chunks)))
		req.on('error', reject)
	})
}
