import { constants, openSync, fstatSync, closeSync, readFileSync } from 'node:fs'
import { request } from 'node:https'
import { checkServerIdentity } from 'node:tls'
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, X509Certificate } from 'node:crypto'
import { isAbsolute } from 'node:path'

const PAYMENT_PATH = '/cl/v1/payment'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const MAX_REPLY = 256 * 1024
export type ClPaymentHttps = { port: number; serverName: string; serverCertSha256: string; ca: string; cert: string; key: string; requestKey: string }

export function readClPaymentHttps(env: NodeJS.ProcessEnv): ClPaymentHttps | undefined {
	const prefix = 'CONET_VALIDATOR_CL_PAYMENT_TLS_'
	const port = Number(env[prefix + 'PORT'])
	const serverName = env[prefix + 'SERVER_NAME'] ?? ''
	const serverCertSha256 = env[prefix + 'SERVER_CERT_SHA256'] ?? ''
	const ca = env[prefix + 'CA'] ?? '', cert = env[prefix + 'CERT'] ?? '', key = env[prefix + 'KEY'] ?? ''
	const requestKey = env.CONET_VALIDATOR_CL_PAYMENT_REQUEST_KEY ?? ''
	if (!Number.isSafeInteger(port) || port < 1024 || port > 65535 || !/^[a-z0-9.-]{1,253}$/i.test(serverName) ||
		!/^[0-9a-f]{64}$/.test(serverCertSha256) || ![ca,cert,key,requestKey].every(isAbsolute) || key === requestKey) return undefined
	return { port,serverName,serverCertSha256,ca,cert,key,requestKey }
}

function readPrivateKey(file: string): Buffer {
	const descriptor = openSync(file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
	try {
		const info = fstatSync(descriptor)
		if (!info.isFile() || info.uid !== process.geteuid?.() || info.nlink !== 1 || (info.mode & 0o077) !== 0 ||
			info.size === 0 || info.size > 65536) throw new Error('CL local identity file permission refused')
		return readFileSync(descriptor)
	} finally { closeSync(descriptor) }
}

/** Observe-only classification of a TLS exchange failure. Messages are unchanged; the sink receives only these fixed fields. */
export type ClTlsPhase = 'connect' | 'tls' | 'request' | 'response'
export type ClTlsFault = { method: 'GET' | 'POST'; phase: ClTlsPhase; code: string }
export type ClTlsSink = (fault: ClTlsFault) => void
const TLS_CODES: ReadonlySet<string> = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE',
	'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_TLS_HANDSHAKE_TIMEOUT', 'ERR_SSL_WRONG_VERSION_NUMBER', 'CERT_HAS_EXPIRED',
	'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'])
let clTlsSink: ClTlsSink | undefined
/** Installs the optional observer. Its exceptions are swallowed: observation never changes the exchange. */
export function setClPaymentTlsSink(sink: ClTlsSink | undefined): void { clTlsSink = sink }
function observeTls(fault: ClTlsFault): void { try { clTlsSink?.(fault) } catch { /* observation only */ } }
function tlsErrorCode(error: unknown): string {
	const code = (error as { code?: unknown } | null)?.code
	return typeof code === 'string' && TLS_CODES.has(code) ? code : 'other'
}
const LOG_TOKEN = /^[A-Za-z0-9_./:-]{1,32}$/
function logToken(value: string | undefined, fallback: string): string {
	return typeof value === 'string' && LOG_TOKEN.test(value) ? value : fallback
}
/** The log line of one TLS exchange failure: method, phase and fixed code. Any other text, such as a host or an address, is written as `other`. */
export function clTlsFaultLine(fault: ClTlsFault): string {
	return `[validatorClRewardPayout] CL payment TLS fault method=${logToken(fault.method, 'other')} phase=${logToken(fault.phase, 'other')} code=${logToken(fault.code, 'other')}`
}

/** Total budgets (addendum 2208 item 4): GET 5 s, POST 120 s. Connect plus TLS handshake share one 5 s budget for either method. */
export const CL_GET_TOTAL_MS = 5_000
export const CL_POST_TOTAL_MS = 120_000
export const CL_HANDSHAKE_MS = 5_000
const TIMEOUT_MARK = 'CL payment TLS timeout'

/** Start-up check: the POST budget must exceed the signer's own wait, so the signer's answer always arrives first. */
export function assertClTimeouts(signerWaitMs: number): void {
	if (!Number.isSafeInteger(signerWaitMs) || signerWaitMs <= 0) throw new Error('CL signer wait must be a positive integer')
	if (CL_POST_TOTAL_MS <= signerWaitMs) throw new Error('CL POST budget must exceed the signer wait')
}

/** Optional budgets for one exchange. Production passes none and gets the fixed values; only the local TLS tests shorten them. */
export type ClExchangeBudgets = { handshakeMs: number; totalMs: number }

/**
 * One TLS request. The phase is the socket's real progress: connect, tls (handshake), request (writing), response (waiting or
 * reading the answer). A timeout or a reset is recorded with the phase it happened in. `written` is true once the TLS handshake has
 * completed (addendum 2208 ruling 1): from then on the request may already be in the socket, so the caller treats a failure with
 * written=true as unknown, and one with written=false (failed before the handshake) as not accepted.
 */
function exchange(config: ClPaymentHttps, method: 'GET'|'POST', key: Buffer, body?: Buffer,
	authHeaders?: Record<string,string>, signal?: AbortSignal, budgets?: ClExchangeBudgets): Promise<string> {
	const handshakeMs = budgets?.handshakeMs ?? CL_HANDSHAKE_MS
	const totalMs = budgets?.totalMs ?? (method === 'POST' ? CL_POST_TOTAL_MS : CL_GET_TOTAL_MS)
	return new Promise((resolve, reject) => {
		let settled = false
		let phase: ClTlsPhase = 'connect'
		let secured = false
		let handshake: ReturnType<typeof setTimeout> | undefined
		let total: ReturnType<typeof setTimeout> | undefined
		let req: ReturnType<typeof request> | undefined
		const clear = (): void => {
			if (handshake !== undefined) clearTimeout(handshake)
			if (total !== undefined) clearTimeout(total)
		}
		const fail = (p: ClTlsPhase, code: string, message: string): void => {
			if (settled) return
			settled = true
			clear()
			// Only a POST can have left this process: a GET failure after the handshake sent no payment request (PM-01 item 1).
			const written = secured && method === 'POST'
			observeTls({ method, phase: p, code })
			reject(Object.assign(new Error(message), { clTls: { method, phase: p, code, written } }))
		}
		const succeed = (text: string): void => {
			if (settled) return
			settled = true
			clear()
			resolve(text)
		}
		req = request({
			host: '127.0.0.1', family: 4, port: config.port, path: PAYMENT_PATH, method, agent: false,
			signal,
			servername: config.serverName, minVersion: 'TLSv1.3', rejectUnauthorized: true,
			ca: readFileSync(config.ca), cert: readFileSync(config.cert), key,
			checkServerIdentity: (hostname,cert) => {
				const problem = checkServerIdentity(hostname,cert)
				if (problem) return problem
				const actual = new X509Certificate(cert.raw)
				if (actual.checkHost(hostname,{ subject: 'never', wildcards: false })?.toLowerCase() !== hostname.toLowerCase() ||
					cert.fingerprint256.replaceAll(':','').toLowerCase() !== config.serverCertSha256) {
					return new Error('CL payment server SAN or certificate pin mismatch')
				}
				return undefined
			},
			headers: body ? { 'content-type': 'application/json', 'content-length': String(body.length), ...authHeaders } : undefined,
		}, (res) => {
			if (settled) { res.destroy(); return }
			if (res.statusCode !== 200) { res.destroy(); fail('response', 'status', 'CL payment TLS response unavailable'); return }
			const chunks: Buffer[] = []
			let length = 0
			res.on('data', (part: Buffer) => {
				length += part.length
				if (length > MAX_REPLY) { res.destroy(); fail('response', 'limit', 'CL payment TLS response exceeds limit'); return }
				chunks.push(part)
			})
			res.on('aborted', () => fail('response', 'interrupted', 'CL payment TLS response interrupted'))
			res.on('error', (error) => fail('response', tlsErrorCode(error), 'CL payment TLS response unavailable'))
			res.on('end', () => res.complete ? succeed(Buffer.concat(chunks).toString('utf8')) :
				fail('response', 'incomplete', 'CL payment TLS response interrupted'))
		})
		req.on('socket', (socket) => {
			socket.once('connect', () => { if (!settled && phase === 'connect') phase = 'tls' })
			socket.once('secureConnect', () => {
				if (handshake !== undefined) clearTimeout(handshake)
				handshake = undefined
				secured = true
				phase = 'request'
			})
		})
		req.once('finish', () => { if (!settled) phase = 'response' })
		handshake = setTimeout(() => req?.destroy(new Error(TIMEOUT_MARK)), handshakeMs)
		total = setTimeout(() => req?.destroy(new Error(TIMEOUT_MARK)), totalMs)
		// A close that ends no request in any other way is a failure, never a silent hang.
		req.once('close', () => fail(phase, 'closed', 'CL payment TLS request unavailable'))
		req.once('error', (error) => {
			const message = (error as Error).message
			if (message === TIMEOUT_MARK) fail(phase, 'timeout', 'CL payment TLS request unavailable')
			else if (message === 'CL payment server SAN or certificate pin mismatch') fail('tls', 'identity', 'CL payment TLS request unavailable')
			else fail(phase, tlsErrorCode(error), 'CL payment TLS request unavailable')
		})
		req.end(body)
	})
}

/**
 * The same exchange with shortened budgets. Only the local TLS tests call it (a real handshake against a local server); production
 * callers go through sendAuthenticatedClPayment and readClPaymentGeneration, which keep the fixed values.
 */
export function exchangeWithBudgets(config: ClPaymentHttps, method: 'GET'|'POST', key: Buffer, body: Buffer | undefined, budgets: ClExchangeBudgets): Promise<string> {
	return exchange(config, method, key, body, undefined, undefined, budgets)
}

/** One request on the CL payment route: the TLS exchange, as exchange() runs it. */
export type ClPaymentExchange = (method: 'GET'|'POST', key: Buffer, body?: Buffer, authHeaders?: Record<string,string>, signal?: AbortSignal) => Promise<string>

/**
 * What beforePost receives the moment a POST is about to leave: the request nonce, the generation it was signed under, the SHA-256 (hex) of
 * the body, and the signing time in milliseconds (the same value as the x-conet-cl-time header). The seal needs all four; the wire bytes do
 * not depend on them.
 */
export type ClPostContext = { nonce: string; generation: string; digest: string; signedAt: number }

/**
 * The signer's GET answered with generation null: its CL scope is stopped (addendum 2208 ruling 3). This is not a refusal of the request,
 * so a send that meets it is deferred and not counted. Any other malformed answer stays a plain error and counts.
 */
export class ClScopeStoppedError extends Error {
	constructor() {
		super('CL payment scope is stopped (generation null)')
		this.name = 'ClScopeStoppedError'
	}
}

/** True for exactly the stopped answer: the single field `generation` with the value null. */
function isStoppedGeneration(ready: Record<string, unknown>): boolean {
	return Object.keys(ready).join(',') === 'generation' && ready.generation === null
}

/**
 * One complete signed offer over a given exchange: the generation is read, the request is signed under it, and the request is posted. Every
 * call reads the generation again. The public sendAuthenticatedClPayment passes the real TLS exchange.
 */
export async function sendAuthenticatedClPaymentVia(exchangeWith: ClPaymentExchange, config: ClPaymentHttps, body: Buffer, beforePost?: (ctx: ClPostContext) => void, signal?: AbortSignal): Promise<string> {
	const tlsKey = readPrivateKey(config.key)
	try {
		if (signal?.aborted) throw new Error('CL payment request aborted')
		const ready = JSON.parse(await exchangeWith('GET',tlsKey,undefined,undefined,signal)) as Record<string,unknown>
		if (signal?.aborted) throw new Error('CL payment request aborted')
		if (isStoppedGeneration(ready)) throw new ClScopeStoppedError()
		if (Object.keys(ready).join(',') !== 'generation' || typeof ready.generation !== 'string' || !UUID.test(ready.generation)) {
			throw new Error('CL payment scope is stopped or generation is unavailable')
		}
		const keyBytes = readPrivateKey(config.requestKey)
		try {
			const key = createPrivateKey(keyBytes)
			if (key.asymmetricKeyType !== 'ed25519' ||
				Buffer.from(createPublicKey(key).export({format:'der',type:'spki'}))
					.equals(createPublicKey(tlsKey).export({format:'der',type:'spki'}))) {
				throw new Error('CL request identity must be separate from the TLS client key and Ed25519')
			}
			const signedAt = Date.now()
			const time = signedAt.toString()
			const nonce = randomBytes(24).toString('hex')
			const prefix = Buffer.from(['conet-cl-request-v1','POST',PAYMENT_PATH,ready.generation,time,nonce,''].join('\n'),'ascii')
			const signature = sign(null,Buffer.concat([prefix,body]),key).toString('base64url')
			if (signal?.aborted) throw new Error('CL payment request aborted')
			beforePost?.({ nonce, generation: ready.generation, digest: createHash('sha256').update(body).digest('hex'), signedAt })
			if (signal?.aborted) throw new Error('CL payment request aborted')
			return await exchangeWith('POST',tlsKey,body,{
				'x-conet-cl-generation': ready.generation, 'x-conet-cl-time': time,
				'x-conet-cl-nonce': nonce, 'x-conet-cl-signature': signature,
			}, signal)
		} finally { keyBytes.fill(0) }
	} finally { tlsKey.fill(0) }
}

/**
 * Reads the signer's current generation over the same GET the offer uses. Only the generation field is returned; a stopped scope or a malformed
 * answer throws. Used before an attempt-seal baseline read, so the seal call is made under the live generation.
 */
export async function readClPaymentGenerationVia(exchangeWith: ClPaymentExchange, config: ClPaymentHttps, signal?: AbortSignal): Promise<string> {
	const tlsKey = readPrivateKey(config.key)
	try {
		if (signal?.aborted) throw new Error('CL payment generation read aborted')
		const ready = JSON.parse(await exchangeWith('GET', tlsKey, undefined, undefined, signal)) as Record<string, unknown>
		if (isStoppedGeneration(ready)) throw new ClScopeStoppedError()
		if (Object.keys(ready).join(',') !== 'generation' || typeof ready.generation !== 'string' || !UUID.test(ready.generation)) {
			throw new Error('CL payment scope is stopped or generation is unavailable')
		}
		return ready.generation
	} finally { tlsKey.fill(0) }
}

export function readClPaymentGeneration(config: ClPaymentHttps, signal?: AbortSignal): Promise<string> {
	return readClPaymentGenerationVia((method, key, payload, headers, requestSignal) => exchange(config, method, key, payload, headers, requestSignal), config, signal)
}

export function sendAuthenticatedClPayment(config: ClPaymentHttps, body: Buffer, beforePost?: (ctx: ClPostContext) => void, signal?: AbortSignal): Promise<string> {
	return sendAuthenticatedClPaymentVia((method, key, payload, headers, requestSignal) => exchange(config, method, key, payload, headers, requestSignal), config, body, beforePost, signal)
}
