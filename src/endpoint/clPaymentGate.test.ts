/**
 * POST gate for the CL payment path. Runs the real sendAuthenticatedClPaymentVia with an injected exchange, so the GET, the
 * generation, the signature and the beforePost hook are the production ones. The POST count is the outcome that matters: a refused
 * leave must leave it at zero. No network, chain or signer socket is used.
 */
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { awaitLeaveCell } from './clCatchupWorker.js'
import { sendAuthenticatedClPaymentVia, type ClPaymentExchange, type ClPaymentHttps } from './clPaymentHttps.js'
import { SignerStandbyRefused } from './clSignerStandbyRuntime.js'

const GENERATION = '123e4567-e89b-42d3-a456-426614174000'

function pemKey(): string {
	return generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
}

/** Two distinct Ed25519 keys in owner-only files, as readPrivateKey requires. The folder is removed by the caller. */
function identity(dir: string): ClPaymentHttps {
	const tls = path.join(dir, 'tls.pem')
	const req = path.join(dir, 'request.pem')
	writeFileSync(tls, pemKey())
	writeFileSync(req, pemKey())
	chmodSync(tls, 0o600)
	chmodSync(req, 0o600)
	return { port: 443, serverName: 'test.invalid', serverCertSha256: '', ca: '', cert: '', key: tls, requestKey: req }
}

/** A scripted exchange: the GET waits on the gate, the POST is counted. */
function scripted(gate: Promise<void>): { exchange: ClPaymentExchange; posts: () => number } {
	let posts = 0
	const exchange: ClPaymentExchange = async (method) => {
		if (method === 'GET') {
			await gate
			return JSON.stringify({ generation: GENERATION })
		}
		posts += 1
		return 'ok'
	}
	return { exchange, posts: () => posts }
}

function refused(e: unknown): boolean {
	return e instanceof SignerStandbyRefused
}

test('beforePost receives the nonce, generation and body digest, and the POST carries the same nonce', async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-gate-ctx-'))
	try {
		const config = identity(dir)
		const body = Buffer.from('{"key":"s59-context"}')
		const postHeaders: Record<string, string>[] = []
		const exchange: ClPaymentExchange = async (method, _key, _payload, authHeaders) => {
			if (method === 'GET') return JSON.stringify({ generation: GENERATION })
			postHeaders.push(authHeaders ?? {})
			return 'ok'
		}
		const seen: { nonce: string; generation: string; digest: string; signedAt: number }[] = []
		await sendAuthenticatedClPaymentVia(exchange, config, body, (ctx) => {
			seen.push(ctx)
		})
		assert.equal(seen.length, 1, 'beforePost runs once per POST')
		assert.equal(seen[0].generation, GENERATION)
		assert.match(seen[0].nonce, /^[0-9a-f]{48}$/)
		assert.equal(seen[0].digest, createHash('sha256').update(body).digest('hex'), 'the digest is the SHA-256 of the posted body')
		assert.equal(postHeaders[0]['x-conet-cl-nonce'], seen[0].nonce, 'the POST carries the nonce the context names')
		assert.equal(Number.isSafeInteger(seen[0].signedAt), true, 'signedAt is a safe integer of milliseconds')
		assert.equal(seen[0].signedAt, Number(postHeaders[0]['x-conet-cl-time']), 'signedAt is the same instant as the time header')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('STOP during the GET: no POST leaves, and after release the same key is sent exactly once', async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-gate-'))
	try {
		const config = identity(dir)
		const body = Buffer.from('{"key":"s59-stop-during-get"}')
		let stop = false
		const leave = (): boolean => !stop
		const beforePost = (): void => {
			if (!leave()) throw new SignerStandbyRefused()
		}
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const first = scripted(gate)
		const sending = sendAuthenticatedClPaymentVia(first.exchange, config, body, beforePost)
		stop = true
		release()
		const firstOutcome = await sending.then(() => 'sent', (e: unknown) => (refused(e) ? 'refused' : 'other'))
		assert.equal(first.posts(), 0, 'no POST after STOP during the GET')
		assert.equal(firstOutcome, 'refused')

		stop = false
		const second = scripted(Promise.resolve())
		await sendAuthenticatedClPaymentVia(second.exchange, config, body, beforePost)
		assert.equal(second.posts(), 1, 'after release the same key is sent exactly once')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('an unanswered leave gives up within its wait: refused, and no POST leaves', async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-gate-'))
	try {
		const config = identity(dir)
		const stuck = new Int32Array(new SharedArrayBuffer(4))
		const beforePost = (): void => {
			if (!awaitLeaveCell(stuck, 5)) throw new SignerStandbyRefused()
		}
		const run = scripted(Promise.resolve())
		const outcome = await sendAuthenticatedClPaymentVia(run.exchange, config, Buffer.from('{"key":"s59-timeout"}'), beforePost).then(
			() => 'sent',
			(e: unknown) => (refused(e) ? 'refused' : 'other')
		)
		assert.equal(run.posts(), 0, 'no POST without an answer')
		assert.equal(outcome, 'refused')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('a permitted leave sends the POST once', async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-gate-'))
	try {
		const config = identity(dir)
		const answered = new Int32Array(new SharedArrayBuffer(4))
		Atomics.store(answered, 0, 1)
		const run = scripted(Promise.resolve())
		await sendAuthenticatedClPaymentVia(run.exchange, config, Buffer.from('{"key":"s59-permitted"}'), () => {
			if (!awaitLeaveCell(answered, 5)) throw new SignerStandbyRefused()
		})
		assert.equal(run.posts(), 1)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})
