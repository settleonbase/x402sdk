// Addendum 2208 ruling 1: clTls.written is true once the TLS handshake completed, false before it. Local TLS only (127.0.0.1).
// The budgets are shortened through exchangeWithBudgets; production callers keep the fixed values.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createTcpServer, type Server as TcpServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer as createTlsServer, type Server as TlsServer } from 'node:https'
import { after, before, test } from 'node:test'
import { exchangeWithBudgets, type ClPaymentHttps } from './clPaymentHttps'

let dir = ''
let KEY = Buffer.alloc(0)
let config: ClPaymentHttps
let tlsServer: TlsServer | undefined
let tcpServer: TcpServer | undefined
const tcpSockets = new Set<Socket>()

function fixture(directory: string): ClPaymentHttps {
	const file = (name: string) => join(directory, name)
	const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: directory, stdio: 'ignore' })
	const newKey = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes']
	openssl('req', '-new', '-x509', ...newKey, '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '1', '-subj', '/CN=written-test-ca')
	// The client checks the server's subjectAltName (checkHost with subject: 'never'), so the server certificate carries DNS:localhost.
	writeFileSync(file('server.ext'), 'subjectAltName=DNS:localhost\n')
	for (const [name, cn] of [['server', 'localhost'], ['client', 'vdr-payout']]) {
		openssl('req', '-new', ...newKey, '-keyout', name + '.key', '-out', name + '.csr', '-subj', '/CN=' + cn)
		const extra = name === 'server' ? ['-extfile', file('server.ext')] : []
		openssl('x509', '-req', '-in', name + '.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', name + '.crt', '-days', '1', ...extra)
	}
	const serverCert = readFileSync(file('server.crt'))
	// exchange() needs no request key file; the field is set to a placeholder path the test never reads.
	writeFileSync(file('key.txt'), 'unused\n')
	return {
		port: 0,
		serverName: 'localhost',
		serverCertSha256: new X509Certificate(serverCert).fingerprint256.replaceAll(':', '').toLowerCase(),
		ca: file('ca.crt'),
		cert: file('client.crt'),
		key: file('client.key'),
		requestKey: file('key.txt'),
	}
}

before(async () => {
	dir = mkdtempSync(join(tmpdir(), 'cl-tls-written-'))
	config = fixture(dir)
	KEY = readFileSync(join(dir, 'client.key'))
	// A TLS server that completes the handshake, reads the request body and never answers.
	tlsServer = createTlsServer({
		key: readFileSync(join(dir, 'server.key')), cert: readFileSync(join(dir, 'server.crt')), ca: readFileSync(join(dir, 'ca.crt')),
		requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3',
	}, (req) => { req.resume() })
	tlsServer.listen(0, '127.0.0.1')
	await once(tlsServer, 'listening')
	// A TCP server that accepts and never speaks TLS.
	tcpServer = createTcpServer((socket) => {
		tcpSockets.add(socket)
		socket.on('error', () => undefined)
		socket.on('close', () => tcpSockets.delete(socket))
	})
	tcpServer.listen(0, '127.0.0.1')
	await once(tcpServer, 'listening')
})

after(async () => {
	tlsServer?.closeAllConnections()
	for (const socket of tcpSockets) socket.destroy()
	await Promise.all([tlsServer, tcpServer].map((s) => s ? new Promise<void>((resolve) => s.close(() => resolve())) : undefined))
	if (dir) rmSync(dir, { recursive: true, force: true })
})

function portOf(server: TlsServer | TcpServer | undefined): number {
	const address = server?.address()
	assert.ok(address && typeof address === 'object')
	return address.port
}

test('a failure after the TLS handshake is written=true: the request may have left this process', async () => {
	const body = Buffer.from('{"probe":true}')
	const error = await exchangeWithBudgets({ ...config, port: portOf(tlsServer) }, 'POST', KEY, body, { handshakeMs: 5000, totalMs: 400 })
		.then(() => assert.fail('the silent server must not answer'), (e: unknown) => e as Error & { clTls?: { written: boolean; phase: string; code: string } })
	assert.equal(error.clTls?.written, true)
	assert.equal(error.clTls?.code, 'timeout')
	assert.ok(error.clTls?.phase === 'request' || error.clTls?.phase === 'response', 'phase: ' + error.clTls?.phase)
})

test('PM-01 item 1: a GET that fails after the TLS handshake is written=false: no payment request was sent', async () => {
	const error = await exchangeWithBudgets({ ...config, port: portOf(tlsServer) }, 'GET', KEY, undefined, { handshakeMs: 5000, totalMs: 400 })
		.then(() => assert.fail('the silent server must not answer'), (e: unknown) => e as Error & { clTls?: { written: boolean; code: string } })
	assert.equal(error.clTls?.written, false)
	assert.equal(error.clTls?.code, 'timeout')
})

test('a failure before the TLS handshake is written=false: nothing was sent', async () => {
	const body = Buffer.from('{"probe":true}')
	const error = await exchangeWithBudgets({ ...config, port: portOf(tcpServer) }, 'POST', KEY, body, { handshakeMs: 400, totalMs: 5000 })
		.then(() => assert.fail('a server without TLS must not answer'), (e: unknown) => e as Error & { clTls?: { written: boolean; phase: string; code: string } })
	assert.equal(error.clTls?.written, false)
	assert.equal(error.clTls?.code, 'timeout')
	assert.equal(error.clTls?.phase, 'tls')
})
