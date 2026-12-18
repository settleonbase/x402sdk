/**
 * S55 (Peter 2026-12-18, C11 L685 narrowed scope; outline present-s55-outline-r1 第 3 节): a withdraw proof read that the signer never
 * answered (timeout, incomplete response, socket error) is observation: no standby event, the key stays open. Every other failure keeps its
 * class. The stub signer is a local Unix socket in an OS temp directory; nothing reaches a real signer or the network.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { initialStandby, reduceStandby, type StandbyState } from './clSignerStandby.js'
import { withdrawProofEvents } from './clWithdrawProofStatus.js'
import { CL_WITHDRAW_PROOF_MAX_BYTES, readClWithdrawProof, type WithdrawProofAnswer } from './clWithdrawSigner.js'

const KEY = 'vdr-withdraw:0x' + 'cd'.repeat(32)
const TARGET = { lane: 'withdraw' as const, key: KEY }
const COUNTED_LITERAL = { type: 'failure', target: TARGET, kind: 'status_read_failed', reason: 'class=counted code=none reason=none' }

/** The flag is read through a cast so the same test compiles against the baseline type, where the field does not exist. */
function transportFlag(read: WithdrawProofAnswer): unknown {
	return (read as { transport?: unknown }).transport
}

type Behaviour = (req: IncomingMessage, res: ServerResponse) => void

async function withStub(behaviour: Behaviour, run: (socketPath: string) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(path.join(tmpdir(), 's55-'))
	const socketPath = path.join(dir, 'vdr.sock')
	const server: Server = createServer(behaviour)
	await new Promise<void>((resolve) => server.listen(socketPath, resolve))
	try {
		await run(socketPath)
	} finally {
		server.closeAllConnections()
		await new Promise<void>((resolve) => server.close(() => resolve()))
		rmSync(dir, { recursive: true, force: true })
	}
}

/** Echoes the request id, so the client's correlation check passes and the stub's body is the answer under test. */
function answerWith(body: (id: string) => string, status = 200): Behaviour {
	return (req, res) => {
		const chunks: Buffer[] = []
		req.on('data', (chunk: Buffer) => chunks.push(chunk))
		req.on('end', () => {
			const id = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: string }).id
			res.writeHead(status)
			res.end(body(id))
		})
	}
}

function reduceAll(reads: readonly WithdrawProofAnswer[]): StandbyState {
	let state = initialStandby()
	let now = 0
	for (const read of reads) {
		for (const event of withdrawProofEvents(TARGET, read)) {
			state = reduceStandby(state, event, now).state
			now += 10_000 // the reducer counts one failure per 10 s of a key (clSignerStandby.ts enterFaultForFailure)
		}
	}
	return state
}

test('an unconfigured socket is counted, never flagged: the same counted event as before', async () => {
	const read = await readClWithdrawProof(undefined, KEY)
	assert.deepEqual({ kind: read.kind, reason: (read as { reason?: unknown }).reason, category: (read as { category?: unknown }).category }, { kind: 'unavailable', reason: 'signer_socket_not_configured', category: 'counted' })
	assert.equal(transportFlag(read), undefined, 'an unconfigured socket carries no transport flag')
	assert.equal('transport' in read, false, 'the key is absent, not undefined')
	assert.deepEqual(withdrawProofEvents(TARGET, read), [COUNTED_LITERAL])
})

test('a missing socket is a transport failure: unavailable, counted, flagged', async () => {
	const read = await readClWithdrawProof(path.join(tmpdir(), 's55-no-such-dir', 'vdr.sock'), KEY)
	assert.equal(read.kind, 'unavailable')
	assert.equal(transportFlag(read), true)
	assert.deepEqual(withdrawProofEvents(TARGET, read), [])
})

test('a silent signer (timeout) is a transport failure: flagged, and no standby event', async () => {
	await withStub(() => undefined, async (socketPath) => {
		const read = await readClWithdrawProof(socketPath, KEY)
		assert.equal(read.kind, 'unavailable')
		assert.equal(transportFlag(read), true, 'a timed-out read is flagged as transport')
		assert.deepEqual(withdrawProofEvents(TARGET, read), [], 'a timed-out read takes no standby event')
	})
})

test('an incomplete response is a transport failure: flagged, and no standby event', async () => {
	await withStub((req, res) => {
		req.resume()
		res.writeHead(200, { 'content-length': '1000' })
		res.write('{"jsonrpc"')
		setTimeout(() => res.socket?.destroy(), 20)
	}, async (socketPath) => {
		const read = await readClWithdrawProof(socketPath, KEY)
		assert.equal(transportFlag(read), true, 'an incomplete response is flagged as transport')
		assert.deepEqual(withdrawProofEvents(TARGET, read), [])
	})
})

test('three consecutive transport failures leave the standby running with no obligation', async () => {
	const timedOut: WithdrawProofAnswer = { kind: 'unavailable', reason: 'proof: CL job RPC timed out', category: 'counted', transport: true } as WithdrawProofAnswer
	const state = reduceAll([timedOut, timedOut, timedOut])
	assert.equal(state.mode, 'running')
	assert.equal(state.entry, 'none')
	assert.equal(state.obligations.length, 0)
})

test('control: three consecutive counted (non-transport) failures do raise a status probe obligation', () => {
	const counted: WithdrawProofAnswer = { kind: 'unavailable', reason: 'proof: socket reset', category: 'counted' }
	const state = reduceAll([counted, counted, counted])
	assert.equal(state.obligations.length, 1)
	assert.equal(state.obligations[0]?.mode, 'statusProbe')
})

test('a non-200 answer, an oversized answer and an unparsable answer keep their class: no flag, the same counted events', async () => {
	const cases: Array<{ name: string; behaviour: Behaviour }> = [
		{ name: 'non-200', behaviour: (_req, res) => { res.writeHead(500); res.end('x') } },
		{ name: 'oversized', behaviour: (req, res) => { req.resume(); res.writeHead(200); res.end('x'.repeat(CL_WITHDRAW_PROOF_MAX_BYTES + 1)) } },
		{ name: 'unparsable', behaviour: answerWith(() => 'not json') },
	]
	for (const { name, behaviour } of cases) {
		await withStub(behaviour, async (socketPath) => {
			const read = await readClWithdrawProof(socketPath, KEY)
			assert.equal(read.kind, 'unavailable', name)
			assert.equal(transportFlag(read), undefined, `${name} carries no transport flag`)
			assert.deepEqual(withdrawProofEvents(TARGET, read), [COUNTED_LITERAL], `${name} keeps its counted event`)
		})
	}
})

test('a signer answer (-32601 method not found) keeps its class: no flag, a statusProbe fault at once', async () => {
	await withStub(answerWith((id) => JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } })), async (socketPath) => {
		const read = await readClWithdrawProof(socketPath, KEY)
		assert.equal(transportFlag(read), undefined)
		assert.deepEqual(withdrawProofEvents(TARGET, read), [
			{ type: 'fault', fault: { mode: 'statusProbe', target: TARGET, reason: 'class=signer_at_once code=none reason=none' } },
		])
	})
})
