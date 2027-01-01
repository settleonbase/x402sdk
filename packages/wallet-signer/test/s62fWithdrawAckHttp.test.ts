// S62-F: HTTP-level check of the cl-withdraw-v1 committed ACK. Harness copied from clAdmissionAck.test.ts (not edited).
// Positive: the exact ACCEPTED answer goes out without an rpc-delivery intent. Control: a non-exact answer keeps one.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, ServerResponse } from 'node:http'
import { request as tlsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CL_WITHDRAW_VERSION } from '../src/clWithdrawAdmission'
import { CL_PAYMENT_PATH, createGuardedClIngress } from '../src/clPaymentIngress'
import type { ScopeWork } from '../src/clScopeStop'
import { startRpcServers } from '../src/rpcServer'
import type { SignerService } from '../src/service'

const generation = '2e4c580d-313f-49ac-82ce-8b1937761a28'
const fingerprint = '0x' + '12'.repeat(32)
const withdrawKey = 'vdr-withdraw:0x' + '34'.repeat(32)

function tlsFixture(dir: string) {
	const filename = (file: string) => join(dir, file)
	const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' })
	const newKey = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes']
	openssl('req', '-new', '-x509', ...newKey, '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '1', '-subj', '/CN=admission-test-ca')
	for (const [name, cn] of [['server', 'localhost'], ['client', 'vdr-payout']]) {
		openssl('req', '-new', ...newKey, '-keyout', name + '.key', '-out', name + '.csr', '-subj', '/CN=' + cn)
		openssl('x509', '-req', '-in', name + '.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', name + '.crt', '-days', '1')
	}
	const identity = generateKeyPairSync('ed25519')
	writeFileSync(filename('request.pub'), identity.publicKey.export({ type: 'spki', format: 'pem' }))
	const ca = filename('ca.crt')
	const client = readFileSync(filename('client.crt'))
	const cl = {
		key: filename('server.key'), cert: filename('server.crt'), ca,
		clientCertSha256: new X509Certificate(client).fingerprint256.replaceAll(':', '').toLowerCase(),
		requestPublicKey: filename('request.pub'),
	}
	const signerHeaders = (body: string) => {
		const time = String(Date.now())
		const nonce = randomBytes(24).toString('hex')
		const prefix = ['conet-cl-request-v1', 'POST', CL_PAYMENT_PATH, generation, time, nonce, ''].join('\n')
		return {
			'x-conet-cl-generation': generation, 'x-conet-cl-time': time, 'x-conet-cl-nonce': nonce,
			'x-conet-cl-signature': sign(null, Buffer.from(prefix + body), identity.privateKey).toString('base64url'),
		}
	}
	return { cl, tls: { ca: readFileSync(ca), key: readFileSync(filename('client.key')), cert: client }, signerHeaders }
}

async function reservePort(): Promise<number> {
	const reservation = createServer()
	reservation.listen(0, '127.0.0.1')
	await once(reservation, 'listening')
	const address = reservation.address()
	assert.ok(address && typeof address === 'object')
	await new Promise<void>((resolve) => reservation.close(() => resolve()))
	return address.port
}

test('S62-F: a cl-withdraw-v1 committed ACK over HTTP leaves no rpc-delivery intent; a non-exact answer keeps one (control)', { timeout: 15000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), 's62f-ack-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const { cl, tls, signerHeaders } = tlsFixture(dir)
	const port = await reservePort()
	const socketPath = join(dir, 'signer.sock')
	const guardedClIngress = createGuardedClIngress({ ...cl, port })
	const retained = new Set<string>()
	const acceptedAnswer = { admissionVersion: CL_WITHDRAW_VERSION, paymentKey: withdrawKey, requestFingerprint: fingerprint, status: 'ACCEPTED' }
	let nonExact = false
	const work = {
		effect: async (key: string, perform: () => unknown, verified: (value: unknown) => boolean = () => true) => {
			retained.add(key)
			const result = await perform()
			if (verified(result)) retained.delete(key)
			return result
		},
	} as unknown as ScopeWork
	const svc = {
		guardedClIngress,
		authorizeClient() {},
		audit: { write() {} },
		policy: { client() { return undefined } },
		clRpcAdmissionGeneration() { return generation },
		async withClRpcDelivery(_client: string, _method: string, _params: unknown, _generation: string, respond: (work: ScopeWork) => Promise<void>) {
			return respond(work)
		},
		async acceptClPayment() {
			return nonExact ? { ...acceptedAnswer, raw: 'opaque fixture' } : { ...acceptedAnswer }
		},
		// The committed ACK is answered with its terminal receipt (addendum 2208 C.1): SETTLED here.
		async waitClTerminal() { return { admissionVersion: CL_WITHDRAW_VERSION, paymentKey: withdrawKey, requestFingerprint: fingerprint, status: 'SETTLED', reason: null } },
	} as unknown as SignerService
	const servers = startRpcServers(svc, {
		clPaymentTls: { ...cl, port }, unix: [{ client: 'vdr-payout', path: socketPath, mode: 0o600 }],
	})
	t.after(() => Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve())))))
	await Promise.all(servers.map(server => server.listening ? Promise.resolve() : once(server, 'listening')))

	const post = (method: string, params: object) => {
		const body = JSON.stringify({ jsonrpc: '2.0', id: 'test', method, params })
		const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }
		return new Promise<{ result?: { status: string }; error?: { message: string } }>((resolve, reject) => {
			const accept = (response: import('node:http').IncomingMessage) => {
				const chunks: Buffer[] = []
				response.on('data', (bytes: Buffer) => chunks.push(bytes))
				response.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
				response.on('error', reject)
			}
			const req = tlsRequest({ ...tls, host: '127.0.0.1', port, servername: 'localhost', method: 'POST', path: CL_PAYMENT_PATH, agent: false,
				headers: { ...headers, ...signerHeaders(body) } }, accept)
			req.setTimeout(2000, () => req.destroy(new Error('fixture timed out')))
			req.on('error', reject)
			req.end(body)
		})
	}
	const end = ServerResponse.prototype.end
	t.after(() => { ServerResponse.prototype.end = end })
	const params = { admissionVersion: CL_WITHDRAW_VERSION, idempotencyKey: withdrawKey }

	// Positive: the committed ACK is delivered as its SETTLED receipt; no rpc-delivery intent is created or left behind.
	const ok = await post('signer_sendTransaction', params)
	assert.equal(ok.result?.status, 'SETTLED')
	await new Promise<void>(resolve => setImmediate(resolve))
	assert.deepEqual([...retained].filter(key => key.startsWith('rpc-delivery:')), [], 'no rpc-delivery intent for a committed cl-withdraw-v1 ACK')

	// Control: a non-exact answer (extra field) is not a committed ACK, so the rpc-delivery intent is kept and the socket is cut.
	nonExact = true
	ServerResponse.prototype.end = function (this: ServerResponse, ...args: Parameters<ServerResponse['end']>) {
		if (typeof args[0] === 'string' && JSON.parse(args[0]).result?.status === 'ACCEPTED') { this.destroy(); return this }
		return Reflect.apply(end, this, args)
	} as ServerResponse['end']
	await assert.rejects(post('signer_sendTransaction', params), /socket hang up/)
	assert.ok([...retained].some(key => key.startsWith('rpc-delivery:')), 'control: the non-exact answer keeps an rpc-delivery intent')
})
