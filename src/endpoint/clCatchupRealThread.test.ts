/**
 * The catch-up line on its real worker thread, against a loopback fake signer, a unix-socket fake for the signer's read methods and a
 * loopback fake RPC. The thread is started from the production module (createCatchupLine); the test writes only the preload that the
 * thread loads (it replaces the TLS exchange with a loopback one and can stall or end the thread on request), and the main side of the
 * line, which mirrors the judgments of the reporter's send host with the real offer book.
 *
 * Substitution: the batches are given to the line by the test (the send message is the production path). The plan that builds batches
 * from chain blocks is not run here, because it needs chain reads that these fakes do not serve.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ethers } from 'ethers'
import { createCatchupLine, type CatchupLine } from './clCatchupWorker'
import { createLineSendDeps, type LineSendHost, type OfferDone, type LineTarget } from './clBlockPorts'
import { createBlockSender } from './clBlockSend'
import { createOfferBook } from './clBlockWiring'
import { createBlockLines, type BlockLines } from './clBlockLines'
import { createLightStateStore, type ClLightState, type LightStateStore } from './clLightState'
import { isMainThread } from 'node:worker_threads'
import { clJobIdentity, CL_JOB_VERSION, encodeGuardedSettlement, VDR_CHAIN_ID, type ClJobPayment } from './vdrPayoutSigner'
import type { BlockBatch } from './clBlockBatches'
import type { BlockSendOutcome } from './clBlockSend'
import type { WithdrawIntentRecord } from './clWithdrawIntents'
import { withdrawRequest, type WithdrawBatchRow } from './clWithdrawBatch'

const VDR = '0x' + '11'.repeat(20)
const POOL = '0x' + '22'.repeat(20)
const PROJ = '0x' + '33'.repeat(20)
const BENEFICIARY = '0x' + '44'.repeat(20)
const SIGNER_KEY_ARRAY = 'synthetic-key-array'
const ZERO_EPOCH = '0'.repeat(32)
const CHAIN_HEX = '0x' + VDR_CHAIN_ID.toString(16)
const HOLD_LIMIT_MS = 1500
let rigPreload = ''
/** The payments the test built, by their idempotency key. The fake signer derives the identity from these, the same way the signer does. */
const knownPayments = new Map<string, ClJobPayment>()
/** The proof status the unix-socket fake reports per withdraw key. Absent keys read UNKNOWN (never admitted). */
const proofByKey = new Map<string, string>()
/** The withdraw rows the test built, by key, for the same reason. */
const knownWithdraws = new Map<string, WithdrawBatchRow[]>()
const PRELOAD_SOURCE = `
globalThis.__conetWebSocketBan = true
const http = require('http')
const mod = require(process.env.CATCHUP_TEST_TLS_MODULE)
const exchange = (method, key, body, authHeaders, signal) => new Promise((resolve, reject) => {
  const req = http.request(process.env.CATCHUP_TEST_TLS_URL + '/' + method.toLowerCase(), { method }, (res) => {
    let data = ''
    res.setEncoding('utf8')
    res.on('data', (chunk) => { data += chunk })
    res.on('end', () => resolve(data))
  })
  req.on('error', reject)
  const onAbort = () => req.destroy(new Error('CL payment request aborted'))
  if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }) }
  if (body) req.write(body)
  req.end()
})
mod.sendAuthenticatedClPayment = (config, body, beforePost, signal) => mod.sendAuthenticatedClPaymentVia(exchange, config, body, beforePost, signal)
if (process.env.CATCHUP_TEST_STALL_WAIT_MS) {
  const stallMs = Number(process.env.CATCHUP_TEST_STALL_WAIT_MS)
  Atomics.wait = () => { const end = Date.now() + stallMs; while (Date.now() < end) { /* the thread is stuck */ } return 'timed-out' }
}
if (process.env.CATCHUP_TEST_BUSY_ON_GET_MS) {
  const busyMs = Number(process.env.CATCHUP_TEST_BUSY_ON_GET_MS)
  const real = exchange
  mod.sendAuthenticatedClPayment = (config, body, beforePost, signal) => mod.sendAuthenticatedClPaymentVia((method, key, b, h, s) => {
    if (method === 'GET') { const end = Date.now() + busyMs; while (Date.now() < end) { /* busy computation */ } }
    return real(method, key, b, h, s)
  }, config, body, beforePost, signal)
}
if (process.env.CATCHUP_TEST_EXIT_AFTER_MS) setTimeout(() => process.exit(1), Number(process.env.CATCHUP_TEST_EXIT_AFTER_MS))
`

type Ctl = {
	gets: number
	posts: number
	postBodies: string[]
	getHold: boolean
	heldGets: ServerResponse[]
	conflictFirstPost: boolean
	conflictDelayMs?: number
	/** The delay of the GET with this 1-based index; used to make completions come out of order. */
	getDelayMs?: (index: number) => number
	proofStatus: string
	afterGet?: () => void
	onPost?: (n: number) => void
}

function newCtl(): Ctl {
	return { gets: 0, posts: 0, postBodies: [], getHold: false, heldGets: [], conflictFirstPost: false, proofStatus: 'UNKNOWN' }
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve) => {
		let data = ''
		req.setEncoding('utf8')
		req.on('data', (chunk: string) => { data += chunk })
		req.on('end', () => resolve(data))
	})
}

/** The loopback signer on the TLS route. GET returns a generation; POST admits the request with a correlated accepted answer. */
async function startTlsFake(ctl: Ctl): Promise<{ url: string; close: () => Promise<void> }> {
	const server = http.createServer(async (req, res) => {
		if (req.method === 'GET') {
			ctl.gets++
			if (ctl.getHold) { ctl.heldGets.push(res); return }
			const delay = ctl.getDelayMs?.(ctl.gets) ?? 0
			setTimeout(() => {
				res.end(JSON.stringify({ generation: randomUUID() }))
				ctl.afterGet?.()
			}, delay)
			return
		}
		const raw = await readBody(req)
		ctl.posts++
		ctl.postBodies.push(raw)
		ctl.onPost?.(ctl.posts)
		const request = JSON.parse(raw) as { id: string; params: { idempotencyKey?: string; paymentKey?: string } & Record<string, unknown> }
		if (ctl.conflictFirstPost && ctl.posts === 1) {
			setTimeout(() => res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32002, message: 'generation conflict' } })), ctl.conflictDelayMs ?? 0)
			return
		}
		const key = request.params.idempotencyKey ?? request.params.paymentKey ?? ''
		if (request.params.admissionVersion === 'cl-withdraw-v1') {
			const rows = knownWithdraws.get(key)
			if (!rows) throw new Error(`fake signer has no withdraw for ${key}`)
			const fingerprint = withdrawRequest({ key, rows }, SIGNER_KEY_ARRAY, VDR).fingerprint
			// A key the signer admitted is on its way: the proof reads SENT from now on, as the signer reports it once it sends.
			proofByKey.set(key, 'SENT')
			res.end(JSON.stringify({
				jsonrpc: '2.0',
				id: request.id,
				result: { admissionVersion: 'cl-withdraw-v1', paymentKey: key, requestFingerprint: fingerprint, status: 'ACCEPTED' },
			}))
			return
		}
		const payment = knownPayments.get(key)
		if (!payment) throw new Error(`fake signer has no payment for ${key}`)
		const identity = clJobIdentity(payment)
		res.end(JSON.stringify({
			jsonrpc: '2.0',
			id: request.id,
			result: { admissionVersion: CL_JOB_VERSION, paymentKey: key, requestFingerprint: identity.requestFingerprint, status: 'ACCEPTED' },
		}))
	})
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
	const port = (server.address() as { port: number }).port
	return {
		url: `http://127.0.0.1:${port}`,
		close: async () => {
			for (const res of ctl.heldGets.splice(0)) res.destroy()
			await new Promise<void>((resolve) => server.close(() => resolve()))
		},
	}
}

/** The unix-socket fake for the signer's read methods: the withdraw proof and the lane readiness. */
async function startSocketFake(socketPath: string): Promise<() => Promise<void>> {
	const server = http.createServer(async (req, res) => {
		const request = JSON.parse(await readBody(req)) as { id: string; method: string; params: { paymentKey?: string } }
		const reply = (result: unknown) => res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
		if (request.method === 'signer_getClWithdrawProof') {
			const status = proofByKey.get(request.params.paymentKey ?? '') ?? 'UNKNOWN'
			const transaction = status === 'SENT' || status === 'MINED' ? { hash: '0x' + 'cd'.repeat(32), from: VDR, nonce: 7 } : {}
			reply({
				admissionVersion: 'cl-withdraw-v1',
				paymentKey: request.params.paymentKey,
				epoch: ZERO_EPOCH,
				status,
				gasLimitRefusal: null,
				failures: [],
				cancelledFailures: [],
				...transaction,
			})
			return
		}
		if (request.method === 'signer_getClReadiness') {
			reply({ epoch: ZERO_EPOCH, fullyReady: true, wallets: [], withdrawMaxItems: 4, withdrawReady: true })
			return
		}
		res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'method not found' } }))
	})
	await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()))
	return () => new Promise<void>((resolve) => server.close(() => resolve()))
}

/** The loopback RPC: the chain id and the contract balance. */
async function startRpcFake(): Promise<{ url: string; close: () => Promise<void>; holdBlocks: { on: boolean } }> {
	const holdBlocks = { on: false }
	const server = http.createServer(async (req, res) => {
		const request = JSON.parse(await readBody(req)) as { id: number; method: string }
		if (request.method === 'eth_getBlockByNumber' && holdBlocks.on) return
		const result = request.method === 'eth_chainId' ? CHAIN_HEX
			: request.method === 'net_version' ? String(VDR_CHAIN_ID)
			: request.method === 'eth_getBalance' ? '0x' + (10n ** 30n).toString(16)
			: request.method === 'eth_blockNumber' ? '0x1'
			: undefined
		res.end(JSON.stringify(result === undefined
			? { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'method not found' } }
			: { jsonrpc: '2.0', id: request.id, result }))
	})
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
	const port = (server.address() as { port: number }).port
	return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())), holdBlocks }
}

type Rig = {
	dir: string
	tls: Ctl
	tlsFake: { url: string; close: () => Promise<void> }
	rpc: { url: string; close: () => Promise<void>; holdBlocks: { on: boolean } }
	closeSocket: () => Promise<void>
	restoreEnv: () => void
}

/** Starts the fakes and sets the environment the thread reads. Keys are real Ed25519 files with owner-only modes. */
async function startRig(preloadEnv: Record<string, string> = {}): Promise<Rig> {
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-real-thread-'))
	const pem = (): string => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
	const keyPath = path.join(dir, 'tls-key.pem')
	const requestPath = path.join(dir, 'request-key.pem')
	writeFileSync(keyPath, pem(), { mode: 0o600 })
	writeFileSync(requestPath, pem(), { mode: 0o600 })
	chmodSync(keyPath, 0o600)
	chmodSync(requestPath, 0o600)
	const tls = newCtl()
	const tlsFake = await startTlsFake(tls)
	const rpc = await startRpcFake()
	const socketPath = path.join(dir, 'signer.sock')
	const closeSocket = await startSocketFake(socketPath)
	const preloadPath = path.join(dir, 'preload.cjs')
	writeFileSync(preloadPath, PRELOAD_SOURCE)
	const env: Record<string, string> = {
		CONET_VALIDATOR_CL_REWARD_PAYOUT_SIGNER_SOCKET: socketPath,
		CONET_VALIDATOR_CL_REWARD_PAYOUT_KEY_ARRAY: SIGNER_KEY_ARRAY,
		CONET_VALIDATOR_CL_PAYMENT_TLS_PORT: '9443',
		CONET_VALIDATOR_CL_PAYMENT_TLS_SERVER_NAME: 'signer.test',
		CONET_VALIDATOR_CL_PAYMENT_TLS_SERVER_CERT_SHA256: 'ab'.repeat(32),
		CONET_VALIDATOR_CL_PAYMENT_TLS_CA: path.join(dir, 'ca.pem'),
		CONET_VALIDATOR_CL_PAYMENT_TLS_CERT: path.join(dir, 'cert.pem'),
		CONET_VALIDATOR_CL_PAYMENT_TLS_KEY: keyPath,
		CONET_VALIDATOR_CL_PAYMENT_REQUEST_KEY: requestPath,
		CONET_VALIDATOR_DEPOSIT_RPC_URL: rpc.url,
		CATCHUP_TEST_TLS_MODULE: path.join(__dirname, 'clPaymentHttps.js'),
		CATCHUP_TEST_TLS_URL: tlsFake.url,
		...preloadEnv,
	}
	const saved: Record<string, string | undefined> = {}
	for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v }
	const restoreEnv = (): void => {
		for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
	}
	rigPreload = preloadPath
	return { dir, tls, tlsFake, rpc, closeSocket, restoreEnv }
}

function settlementBatch(key: string, blockNumber = 100): BlockBatch {
	const data = encodeGuardedSettlement([1n], [1_000_000n], [ethers.id(key)], [BENEFICIARY])
	const payment: ClJobPayment = {
		keyArray: SIGNER_KEY_ARRAY,
		chainId: VDR_CHAIN_ID,
		to: VDR,
		data,
		value: '0',
		idempotencyKey: key,
		clSourceRows: [{ blockNumber, withdrawalIndex: 0, beneficiary: BENEFICIARY }],
	}
	knownPayments.set(key, payment)
	return { lane: 'settlement', blockNumber, payment, eventKeys: [key] }
}

function withdrawBatch(key: string, blockNumber = 101): BlockBatch {
	const rows: WithdrawBatchRow[] = [{ block: blockNumber, idx: 0, to: BENEFICIARY, amountWei: 1_000_000n }]
	knownWithdraws.set(key, rows)
	return { lane: 'withdraw', blockNumber, pay: 'pool', key, rows }
}

/**
 * The main side of the line: the judgments of the reporter's send host, with the real offer book. The leave answer is set by the test:
 * a function that returns the answer for the call, so a test can make the answer late, refused, or never given.
 */
function mainHost(state: { paused: string | null; stopping: boolean; leaveAnswer: () => boolean; facts: unknown[]; done: OfferDone[] }) {
	const book = createOfferBook<unknown>(64)
	const host: LineSendHost = {
		paused: () => state.paused,
		standby: () => state.paused === 'signer_fault_standby',
		permitSettlement: async (payment) => {
			book.remember(payment.idempotencyKey, payment)
		},
		permitWithdraw: async (key, rows) => {
			const record: WithdrawIntentRecord = { key, rows: [...rows], status: 'OPEN', unknownRun: 0, reverts: 0, revertHash: null }
			book.remember(key, record)
			return record
		},
		leave: (target: LineTarget) => !state.stopping && state.paused === null && state.leaveAnswer(),
		fact: async (events) => { state.facts.push(events) },
		readiness: async () => undefined,
		offerDone: async (done) => {
			state.done.push(done)
			if (done.lane === 'settlement' && done.accepted) book.forget(done.key)
			if (done.lane === 'withdraw' && done.outcome === 'accepted') book.forget(done.key)
		},
		rpc: () => new ethers.JsonRpcProvider(process.env.CONET_VALIDATOR_DEPOSIT_RPC_URL ?? '', VDR_CHAIN_ID, { staticNetwork: true }),
		vdr: () => VDR,
	}
	return { host, book }
}

function lineFor(state: Parameters<typeof mainHost>[0], execArgv: string[] = []): { line: CatchupLine; logs: string[] } {
	const logs: string[] = []
	const { host } = mainHost(state)
	const line = createCatchupLine({
		data: { kind: 'cl-catchup', vdr: VDR, pool: POOL, project: PROJ, excludedKeys: [] },
		host,
		paused: () => state.paused,
		canRead: () => true,
		log: (l) => { logs.push(l) },
		execArgv: ['--require', rigPreload, ...execArgv],
	})
	return { line, logs }
}

function newState(): Parameters<typeof mainHost>[0] {
	return { paused: null, stopping: false, leaveAnswer: () => true, facts: [], done: [] }
}

/** A pending send ends either with its outcome or, when the thread stops or ends, with a rejection. Both mean not accepted here. */
function settle(p: Promise<BlockSendOutcome>): Promise<BlockSendOutcome | 'rejected'> {
	return p.then((v) => v, () => 'rejected' as const)
}

async function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
	let timer: NodeJS.Timeout | undefined
	const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms) })
	try { return await Promise.race([p, limit]) } finally { clearTimeout(timer) }
}

async function closeRig(rig: Rig): Promise<void> {
	rig.restoreEnv()
	await rig.tlsFake.close()
	await rig.rpc.close()
	await rig.closeSocket()
	rmSync(rig.dir, { recursive: true, force: true })
	proofByKey.clear()
}

// ---------- T1: real thread, one settlement and one withdraw batch ----------

test('T1: a real thread sends one settlement and one withdraw batch, each POSTed once and removed after acceptance', async () => {
	const rig = await startRig()
	const state = newState()
	const { line, logs } = lineFor(state)
	try {
		line.start()
		const s = await within(line.send(settlementBatch('settle-t1'), new AbortController().signal), HOLD_LIMIT_MS * 4, 'T1 settlement send')
		assert.equal(s, 'accepted', `thread log: ${logs.join(' | ')} posts=${rig.tls.posts} gets=${rig.tls.gets} facts=${state.facts.length}`)
		assert.equal(rig.tls.posts, 1, 'settlement POST count')
		const w = await within(line.send(withdrawBatch('withdraw-t1'), new AbortController().signal), HOLD_LIMIT_MS * 4, `T1 withdraw send; log ${logs.join(' | ')}; facts ${JSON.stringify(state.facts).slice(0, 600)}`)
		assert.equal(w, 'accepted', `withdraw log: ${logs.join(' | ')} posts=${rig.tls.posts} facts=${JSON.stringify(state.facts).slice(0, 400)}`)
		assert.equal(rig.tls.posts, 2, 'one POST per batch in total')
		assert.ok(state.facts.length >= 2, 'facts reported on the main thread')
		assert.ok(state.done.some((d) => d.lane === 'settlement' && d.accepted), 'settlement reported accepted')
		assert.ok(state.done.some((d) => d.lane === 'withdraw' && d.outcome === 'accepted'), 'withdraw reported accepted')
	} finally {
		await line.stop()
		await closeRig(rig)
	}
})

// ---------- T2: STOP while the signer GET hangs; no POST and no fact; the same key is sent once after release ----------

async function stopWhileGetHangs(kind: 'settlement' | 'withdraw', pausedValue: string): Promise<void> {
	const rig = await startRig()
	const state = newState()
	const { line } = lineFor(state)
	try {
		rig.tls.getHold = true
		line.start()
		const batch = kind === 'settlement' ? settlementBatch(`settle-t2-${pausedValue}`) : withdrawBatch(`withdraw-t2-${pausedValue}`)
		const pending = settle(line.send(batch, new AbortController().signal))
		await waitFor(() => rig.tls.gets >= 1, 2000, 'GET reached the fake signer')
		state.paused = pausedValue
		await within(line.stop(), 1500, 'T2 stop')
		assert.notEqual(await within(pending, 1500, 'T2 pending send'), 'accepted')
		assert.equal(rig.tls.posts, 0, 'no POST after the stop during the GET')
		if (kind === 'settlement') assert.equal(state.facts.length, 0, 'no fact for a send that never reached the POST')
		// a withdraw first reads the signer's proof, which the line reports as a status observation; no offer answer is reported
		else assert.ok(!JSON.stringify(state.facts).includes('"accepted"'), `no offer answer reported: ${JSON.stringify(state.facts)}`)
		// release: the same key is sent exactly once by a new line
		rig.tls.getHold = false
		for (const res of rig.tls.heldGets.splice(0)) res.destroy()
		state.paused = null
		const again = lineFor(state).line
		again.start()
		const outcome = await within(again.send(batch, new AbortController().signal), HOLD_LIMIT_MS * 4, 'T2 resumed send')
		await again.stop()
		assert.equal(outcome, 'accepted')
		assert.equal(rig.tls.posts, 1, 'the same key is POSTed exactly once after release')
	} finally {
		await line.stop()
		await closeRig(rig)
	}
}

test('T2: STOP while the GET hangs sends no POST and reports no fact; the same settlement key is POSTed once after release', async () => {
	await stopWhileGetHangs('settlement', 'stop')
})

test('T2 (standby variant): a signer fault standby while the GET hangs sends no POST; the same settlement key is POSTed once after release', async () => {
	await stopWhileGetHangs('settlement', 'signer_fault_standby')
})

test('T2 (withdraw): STOP while the GET hangs sends no POST and reports no fact; the same withdraw key is POSTed once after release', async () => {
	await stopWhileGetHangs('withdraw', 'stop')
})

// ---------- T3: generation conflict, then STOP before the second POST ----------

test('T3: a generation conflict followed by STOP before the second POST leaves exactly one POST and an outcome that is not accepted', async () => {
	const rig = await startRig()
	const state = newState()
	const { line } = lineFor(state)
	try {
		rig.tls.conflictFirstPost = true
		rig.tls.conflictDelayMs = 300
		line.start()
		const pending = settle(line.send(settlementBatch('settle-t3'), new AbortController().signal))
		await waitFor(() => rig.tls.posts >= 1, 2000, 'first POST reached the fake signer')
		await within(line.stop(), 1500, 'T3 stop')
		const outcome = await within(pending, 1500, 'T3 pending send')
		assert.notEqual(outcome, 'accepted', 'the conflict is no acceptance')
		assert.equal(rig.tls.posts, 1, 'no second POST after the stop')
	} finally {
		await line.stop()
		await closeRig(rig)
	}
})

// ---------- T4: the main thread busy past the leave wait; no POST, and a late answer changes nothing ----------

test('T4: a leave that the main thread answers after the thread gave up sends no POST, and the late answer does not send one either', async () => {
	const rig = await startRig()
	const state = newState()
	const { line } = lineFor(state)
	try {
		// the main thread blocks for 1200 ms right after it answers the GET; the thread waits 1000 ms for the leave answer
		rig.tls.afterGet = () => { const end = Date.now() + 1200; while (Date.now() < end) { /* main busy */ } }
		line.start()
		const outcome = await within(line.send(settlementBatch('settle-t4'), new AbortController().signal), 6000, 'T4 send')
		await new Promise((resolve) => setTimeout(resolve, 100)) // let the late leave answer reach the thread
		assert.equal(outcome, 'not_accepted')
		assert.equal(rig.tls.gets, 1, 'one GET')
		assert.equal(rig.tls.posts, 0, 'no POST: the thread gave up before the leave answer came')
	} finally {
		await line.stop()
		await closeRig(rig)
	}
})

// ---------- T5: the thread stuck in its leave wait when STOP comes; the stop ends within 1.5 s and the thread is gone ----------

test('T5: a thread stuck in its leave wait ends within 1.5 s on STOP, and no thread is left', async () => {
	const rig = await startRig({ CATCHUP_TEST_STALL_WAIT_MS: '1200' })
	const state = newState()
	let stopStarted = 0
	let stopping: Promise<void> | null = null
	let lineRef: CatchupLine | null = null
	// the main thread receives the leave while the thread is stuck, and stops the line from there
	state.leaveAnswer = () => { if (stopping === null && lineRef) { stopStarted = Date.now(); stopping = lineRef.stop() } return false }
	const made = lineFor(state)
	lineRef = made.line
	try {
		made.line.start()
		const outcome = await within(settle(made.line.send(settlementBatch('settle-t5'), new AbortController().signal)), 6000, 'T5 send')
		assert.notEqual(outcome, 'accepted')
		assert.ok(stopping !== null, 'the stop was started while the thread was stuck')
		await within(stopping as Promise<void>, 1500, 'T5 stop')
		const elapsed = Date.now() - stopStarted
		assert.ok(elapsed <= 1500, `stop took ${elapsed} ms`)
		assert.equal(made.line.alive(), false, 'no thread is left')
		assert.equal(rig.tls.posts, 0, 'no POST')
		process.stdout.write(`T5 measured stop elapsed ${elapsed} ms\n`)
	} finally {
		await made.line.stop()
		await closeRig(rig)
	}
})

// ---------- T6: the thread forcibly ended with a send pending; trading goes on; a SENT item is completed without a POST ----------

test('T6: a thread that ends unexpectedly logs an ALERT, rejects its send, and a rebuilt thread sends the same key once; a SENT withdraw is completed without a POST', async () => {
	const rig = await startRig({ CATCHUP_TEST_EXIT_AFTER_MS: '300' })
	const state = newState()
	const first = lineFor(state)
	try {
		rig.tls.getHold = true
		first.line.start()
		const pending = settle(first.line.send(settlementBatch('settle-t6'), new AbortController().signal))
		const outcome = await within(pending, 3000, 'T6 pending send')
		assert.notEqual(outcome, 'accepted')
		assert.ok(first.logs.some((l) => l.includes('ALERT')), `ALERT logged: ${first.logs.join(' | ')}`)
		assert.equal(rig.tls.posts, 0, 'no POST from the ended thread')
		// rebuild: the same settlement key is sent once
		process.env.CATCHUP_TEST_EXIT_AFTER_MS = ''
		rig.tls.getHold = false
		for (const res of rig.tls.heldGets.splice(0)) res.destroy()
		const second = lineFor(state)
		second.line.start()
		assert.equal(await within(second.line.send(settlementBatch('settle-t6'), new AbortController().signal), 6000, 'T6 rebuilt send'), 'accepted')
		assert.equal(rig.tls.posts, 1, 'the rebuilt thread POSTs the key once')
		// a withdraw the signer already sent is completed from its proof, with no POST
		proofByKey.set('withdraw-t6', 'SENT')
		assert.equal(await within(second.line.send(withdrawBatch('withdraw-t6'), new AbortController().signal), 6000, 'T6 SENT withdraw'), 'accepted')
		assert.equal(rig.tls.posts, 1, 'the SENT withdraw needs no POST')
		await second.line.stop()
	} finally {
		await first.line.stop()
		await closeRig(rig)
	}
})

// ---------- T7: the thread busy computing while STOP is applied; the main thread stays responsive ----------

test('T7: with the thread busy computing, STOP is applied and the main thread keeps answering timers; no POST afterward', async () => {
	const rig = await startRig({ CATCHUP_TEST_BUSY_ON_GET_MS: '1500' })
	const state = newState()
	const { line } = lineFor(state)
	try {
		line.start()
		const pending = settle(line.send(settlementBatch('settle-t7'), new AbortController().signal))
		await new Promise((resolve) => setTimeout(resolve, 100)) // the thread is inside its GET busy loop now
		let last = Date.now()
		let worst = 0
		const tick = setInterval(() => { const now = Date.now(); worst = Math.max(worst, now - last); last = now }, 10)
		const t0 = Date.now()
		await within(line.stop(), 2500, 'T7 stop')
		const stopMs = Date.now() - t0
		clearInterval(tick)
		await within(pending, 1500, 'T7 pending send')
		await new Promise((resolve) => setTimeout(resolve, 1600)) // past the thread's busy computation
		process.stdout.write(`T7 measured stop ${stopMs} ms, worst main timer gap ${worst} ms\n`)
		assert.ok(stopMs <= 1500, `stop took ${stopMs} ms`)
		assert.ok(worst <= 250, `main thread timer gap ${worst} ms`)
		assert.equal(rig.tls.posts, 0, 'no POST after the stop')
	} finally {
		await line.stop()
		await closeRig(rig)
	}
})

// ---------- T9: the main side of a follow send; the GET hangs; STOP; no POST ----------

test('T9: the follow lane on the main thread sends no POST when STOP lands during its GET', async () => {
	const rig = await startRig()
	const tlsModule = require('./clPaymentHttps') as typeof import('./clPaymentHttps')
	const original = tlsModule.sendAuthenticatedClPayment
	const exchange = (method: 'GET' | 'POST', key: Buffer, body?: Buffer, authHeaders?: unknown, signal?: AbortSignal): Promise<string> => new Promise((resolve, reject) => {
		const req = http.request(rig.tlsFake.url + '/' + method.toLowerCase(), { method }, (res) => {
			let data = ''
			res.setEncoding('utf8')
			res.on('data', (chunk) => { data += chunk })
			res.on('end', () => resolve(data))
		})
		req.on('error', reject)
		const onAbort = (): void => { req.destroy(new Error('CL payment request aborted')) }
		if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }) }
		if (body) req.write(body)
		req.end()
	})
	tlsModule.sendAuthenticatedClPayment = (config, body, beforePost, signal) => tlsModule.sendAuthenticatedClPaymentVia(exchange as never, config, body, beforePost, signal)
	try {
		const state = newState()
		const { host } = mainHost(state)
		const sender = createBlockSender(createLineSendDeps(host, async () => undefined, () => undefined))
		rig.tls.getHold = true
		const ac = new AbortController()
		const pending = sender(settlementBatch('settle-t9') as never, ac.signal)
		await waitFor(() => rig.tls.gets >= 1, 2000, 'GET reached the fake signer')
		state.paused = 'stop'
		for (const res of rig.tls.heldGets.splice(0)) res.end(JSON.stringify({ generation: randomUUID() }))
		assert.equal(await within(pending, 3000, 'T9 follow send'), 'not_accepted')
		assert.equal(rig.tls.posts, 0, 'the follow line sends no POST once the leave is refused')
	} finally {
		tlsModule.sendAuthenticatedClPayment = original
		await closeRig(rig)
	}
})

// ---------- T10: STOP while a block read and a send are both pending; both finish within 1.5 s ----------

test('T10: STOP with a block read and a send pending finishes the lines and the thread together within 1.5 s', async () => {
	const rig = await startRig()
	const state = newState()
	const { line } = lineFor(state)
	try {
		rig.rpc.holdBlocks.on = true
		rig.tls.getHold = true
		line.start()
		const read = line.readBlock(100, new AbortController().signal)
		const send = settle(line.send(settlementBatch('settle-t10'), new AbortController().signal))
		await waitFor(() => rig.tls.gets >= 1, 2000, 'GET reached the fake signer')
		const t0 = Date.now()
		await within(line.stop(), 1500, 'T10 stop')
		const elapsed = Date.now() - t0
		assert.ok(elapsed <= 1500, `stop took ${elapsed} ms`)
		assert.notEqual(await within(send, 1500, 'T10 pending send'), 'accepted')
		await within(read.catch(() => null), 1500, 'T10 pending read')
		assert.equal(rig.tls.posts, 0, 'no POST')
		process.stdout.write(`T10 measured stop ${elapsed} ms\n`)
	} finally {
		await line.stop()
		await closeRig(rig)
	}
})

// ---------- T11: wiring guard on the reporter ----------

test('T11: the reporter wires the catch-up port to the catch-up thread send, not to the main-thread sender', () => {
	const source = readFileSync(path.join(__dirname, 'validatorClRewardPayoutReporter.ts'), 'utf8')
	const start = source.indexOf('function startClBlockLines(')
	assert.ok(start >= 0, 'startClBlockLines is present')
	const end = source.indexOf('\n}\n', start)
	const body = source.slice(start, end)
	const ports = body.slice(body.indexOf('catchupPorts: {'))
	const block = ports.slice(0, ports.indexOf('},') + 2)
	assert.ok(block.includes('send: (batch, signal) => catchup.send(batch, signal)'), 'the catch-up send is the thread send')
	assert.ok(!block.includes('toBatchSend'), 'the catch-up ports do not use the main-thread sender')
})

async function waitFor(check: () => boolean, ms: number, what: string): Promise<void> {
	const until = Date.now() + ms
	while (!check()) {
		if (Date.now() > until) throw new Error(`timed out waiting for: ${what}`)
		await new Promise((resolve) => setTimeout(resolve, 10))
	}
}

// ---------- T8: two lanes with two blocks in flight each; the catch-up sends run on the thread; peak 4; ordered writes on the main thread ----------

test('T8: two lanes keep two blocks in flight each (peak exactly 4); the catch-up sends run on the thread; completions out of order are persisted in order; writes happen on the main thread', async () => {
	const rig = await startRig()
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-t8-'))
	const writes: { block: number; onMainThread: boolean }[] = []
	const base = createLightStateStore({ path: path.join(dir, 'state.light.json'), minBlock: 0 })
	const store: LightStateStore = {
		load: base.load,
		lastWritten: base.lastWritten,
		write: async (st: ClLightState) => {
			writes.push({ block: st.catchupPaidThrough.block, onMainThread: isMainThread })
			await base.write(st)
		},
	}
	const state = newState()
	const made = lineFor(state)
	let inflight = 0
	let peak = 0
	let head = 110
	const timeline: string[] = []
	const counted = async <T>(work: () => Promise<T>, tag: string): Promise<T> => {
		inflight++
		peak = Math.max(peak, inflight)
		timeline.push(`+${tag}:${inflight}`)
		try { return await work() } finally { inflight--; timeline.push(`-${tag}:${inflight}`) }
	}
	// odd GETs are slow, so a later block's send can complete before an earlier one: the completions come out of order
	rig.tls.getDelayMs = (index) => (index % 2 === 1 ? 600 : 100)
	made.line.start()
	const hash = (n: number): string => '0x' + n.toString(16).padStart(2, '0').repeat(32)
	const lines: BlockLines = createBlockLines<unknown>({
		store,
		initial: { version: 1, catchupPaidThrough: { block: 100 }, followPaidRanges: [], startBoundary: null, updatedAt: '2026-12-19T00:00:00.000Z' },
		// the finalized head moves one block per read, so the follow lane always has the next block to send
		finalizedHead: async () => { head = Math.min(head + 10, 400); return { block: head, hash: hash(head) } },
		readBlock: async (n) => ({ n }),
		plan: async (n) => [settlementBatch(`settle-t8-follow-${n}`, n)],
		// the follow lane sends on the main thread; this stands in for its signer path and stays off the thread
		send: (batch) => counted(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); void batch; return 'accepted' as const }, 'follow'),
		pausedBy: () => null,
		sleep: (ms, signal) => new Promise<void>((resolve, reject) => { const t = setTimeout(resolve, ms); signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')) }, { once: true }) }),
		log: () => undefined,
		catchupPorts: {
			readBlock: async (n) => ({ n }),
			plan: async (n) => [settlementBatch(`settle-t8-catchup-${n}`, n)],
			send: (batch, signal) => counted(() => made.line.send(batch, signal), 'catchup'),
		},
	})
	try {
		lines.start()
		// run until both lanes have their two blocks in flight, or give up after 8 s and let the assertion report the peak
		await new Promise<void>((resolve) => { const until = Date.now() + 8000; const t = setInterval(() => { if (peak >= 4 || Date.now() > until) { clearInterval(t); resolve() } }, 20) })
		await within(lines.stop(), 2000, 'T8 lines stop')
		await within(made.line.stop(), 2000, 'T8 thread stop')
		assert.equal(peak, 4, `peak in flight ${peak}; timeline ${timeline.join(' ')}`)
		const paid = writes.map((w) => w.block)
		assert.deepEqual(paid, [...paid].sort((a, b) => a - b), `writes are in block order: ${paid.join(',')}`)
		assert.ok(writes.every((w) => w.onMainThread), 'every state write happens on the main thread')
		assert.ok(rig.tls.posts >= 1, 'the catch-up sends reached the signer on the thread')
		process.stdout.write(`T8 measured peak ${peak}, writes ${paid.join(',')}, POSTs ${rig.tls.posts}\n`)
	} finally {
		await made.line.stop()
		await closeRig(rig)
		rmSync(dir, { recursive: true, force: true })
	}
})
