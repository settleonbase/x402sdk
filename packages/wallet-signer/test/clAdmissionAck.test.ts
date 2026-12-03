import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as unixRequest, ServerResponse } from 'node:http'
import { request as tlsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CL_JOB_VERSION } from '../src/clAdmission'
import { CL_PAYMENT_PATH, createGuardedClIngress } from '../src/clPaymentIngress'
import type { ScopeWork } from '../src/clScopeStop'
import { startRpcServers } from '../src/rpcServer'
import type { SignerService } from '../src/service'

const generation = '2e4c580d-313f-49ac-82ce-8b1937761a28'
const fingerprint = '0x' + '12'.repeat(32)
const paymentKey = 'vdr-settle:0x' + '34'.repeat(32)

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

test('only a committed admission ACK can lose delivery without a retained RPC fault', { timeout: 12000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'admission-ack-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const { cl, tls, signerHeaders } = tlsFixture(dir)
	const port = await reservePort()
	const socketPath = join(dir, 'signer.sock')
	const guardedClIngress = createGuardedClIngress({ ...cl, port })
	const retained = new Set<string>()
	const resultShape = { admissionVersion: CL_JOB_VERSION, paymentKey, requestFingerprint: fingerprint, status: 'ACCEPTED' }
	let active = 0
	let admitCalls = 0
	let outcome: 'committed' | 'commit-unknown' | 'nonqueue' = 'committed'
	const work: ScopeWork = {
		effect: async (key, perform, verified = () => true) => {
			retained.add(key)
			const result = await perform()
			if (verified(result)) retained.delete(key)
			return result
		},
	}
	const svc = {
		guardedClIngress,
		authorizeClient() {},
		audit: { write() {} },
		policy: { client() { return undefined } },
		clRpcAdmissionGeneration() { return generation },
		async withClRpcDelivery(_client: string, _method: string, _params: unknown, _generation: string, respond: (work: ScopeWork) => Promise<void>) {
			active++
			try { return await respond(work) } finally { active-- }
		},
		async acceptClPayment() {
			admitCalls++
			return work.effect('cl-admission:fixture', () => {
				if (outcome === 'commit-unknown') throw new Error('test commit is unconfirmed')
				if (outcome === 'nonqueue') return { ...resultShape, raw: 'opaque fixture' }
				return resultShape
			})
		},
		async signTransaction() { return { ...resultShape } },
	} as unknown as SignerService
	const servers = startRpcServers(svc, {
		clPaymentTls: { ...cl, port }, unix: [{ client: 'vdr-payout', path: socketPath, mode: 0o600 }],
	})
	t.after(() => Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve())))))
	await Promise.all(servers.map(server => server.listening ? Promise.resolve() : once(server, 'listening')))

	const post = (backend: 'tls' | 'unix', method: string, params: object, authenticated = true) => {
		const body = JSON.stringify({ jsonrpc: '2.0', id: 'test', method, params })
		const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }
		return new Promise<{ result?: { status: string }; error?: { message: string } }>((resolve, reject) => {
			const accept = (response: import('node:http').IncomingMessage) => {
				const chunks: Buffer[] = []
				response.on('data', (bytes: Buffer) => chunks.push(bytes))
				response.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
				response.on('error', reject)
			}
			const req = backend === 'tls'
				? tlsRequest({ ...tls, host: '127.0.0.1', port, servername: 'localhost', method: 'POST', path: CL_PAYMENT_PATH, agent: false,
					headers: { ...headers, ...(authenticated ? signerHeaders(body) : {}) } }, accept)
				: unixRequest({ socketPath, method: 'POST', path: '/rpc', headers }, accept)
			req.setTimeout(2000, () => req.destroy(new Error('fixture timed out')))
			req.on('error', reject)
			req.end(body)
		})
	}

	// Response-end interception is only a transport fault; admission and RPC routing still execute.
	const end = ServerResponse.prototype.end
	let pendingResponse: ServerResponse | undefined
	const interceptAck = (hold: boolean) => {
		ServerResponse.prototype.end = function (this: ServerResponse, ...args: Parameters<ServerResponse['end']>) {
			if (typeof args[0] === 'string' && JSON.parse(args[0]).result?.status === 'ACCEPTED') {
				if (hold) pendingResponse = this
				else this.destroy()
				return this
			}
			return Reflect.apply(end, this, args)
		} as ServerResponse['end']
	}
	t.after(() => { ServerResponse.prototype.end = end })
	const params = { admissionVersion: CL_JOB_VERSION, idempotencyKey: paymentKey }
	const rejected = await post('tls', 'signer_sendTransaction', params, false)
	assert.match(rejected.error?.message ?? '', /signature/)
	assert.equal(admitCalls, 0)

	interceptAck(true)
	const interrupted = post('tls', 'signer_sendTransaction', params)
	const disconnected = assert.rejects(interrupted, /socket hang up/)
	for (let attempt = 0; attempt < 100 && !pendingResponse; attempt++) {
		await new Promise(resolve => setTimeout(resolve, 10))
	}
	assert.ok(pendingResponse)
	assert.equal(active, 1)
	assert.equal(retained.size, 0)
	const responseClosed = once(pendingResponse, 'close')
	pendingResponse.destroy()
	await Promise.all([disconnected, responseClosed])
	await new Promise<void>(resolve => setImmediate(resolve))
	assert.equal(active, 0)
	assert.equal(retained.size, 0)
	ServerResponse.prototype.end = end
	assert.equal((await post('tls', 'signer_sendTransaction', params)).result?.status, 'ACCEPTED')

	outcome = 'commit-unknown'
	const unconfirmed = await post('tls', 'signer_sendTransaction', params)
	assert.match(unconfirmed.error?.message ?? '', /unconfirmed/)
	assert.deepEqual([...retained], ['cl-admission:fixture'])
	retained.clear()

	outcome = 'nonqueue'
	interceptAck(false)
	await assert.rejects(post('tls', 'signer_sendTransaction', params), /socket hang up/)
	assert.ok([...retained].some(key => key.startsWith('rpc-delivery:')))
	retained.clear()

	// An ordinary signature response merely shaped like ACCEPTED never takes the authenticated admission branch.
	await assert.rejects(post('unix', 'eth_signTransaction', {}), /socket hang up/)
	assert.ok([...retained].some(key => key.startsWith('rpc-delivery:')))
})
