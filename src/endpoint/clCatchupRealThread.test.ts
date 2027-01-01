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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ethers } from 'ethers'
import { createCatchupLine, type CatchupLine } from './clCatchupWorker'
import { createLineSendDeps, planLineBlock, type LineSendHost, type OfferDone, type LineTarget } from './clBlockPorts'
import { createBlockSender, CL_WITHDRAW_ISOLATED_ERROR } from './clBlockSend'
import { createOfferBook } from './clBlockWiring'
import { createBlockLines, CL_ISOLATION_FENCE, type BlockLines } from './clBlockLines'
import { createLightStateStore, type ClLightState, type LightStateStore } from './clLightState'
import { HttpBeaconPubkeySource } from './guardianChainVerify'
import { defaultProjectPubkeysFile, loadProjectPubkeys, GUARDIAN_PROJECT_PUBKEYS_SHA256, GUARDIAN_PROJECT_PUBKEYS_COUNT } from './clProjectPubkeys'
import { getEventListeners } from 'node:events'

/** The pubkey file of the source tree. A compiled tree has no deployments folder beside it, so CL_SRC_DIR names the source root (as LAB_SRC_DIR does in other suites). */
function projectPubkeysFile(): string {
	const fromTree = defaultProjectPubkeysFile()
	if (existsSync(fromTree)) return fromTree
	return path.join(process.env.CL_SRC_DIR || path.join(__dirname, '..', '..', '..'), 'deployments', 'conet-lab-mining-pool-pubkeys.json')
}

// The catch-up worker reads the same list through its own default path: the documented override makes the worker, and any thread it starts, read this file.
if (!process.env.CONET_CL_PROJECT_PUBKEYS_FILE) process.env.CONET_CL_PROJECT_PUBKEYS_FILE = projectPubkeysFile()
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
/** A synthetic beacon key bound to guardian 1, and a synthetic key outside the project list. */
const BOUND_KEY = '0x' + 'ab'.repeat(48)
const BOUND_HASH = ethers.keccak256(BOUND_KEY).toLowerCase()
const OUTSIDE_KEY = '0x' + 'cd'.repeat(48)
const payoutIface = new ethers.Interface([
	'function getNodeByValidatorPubkeyHash(bytes32 pubkeyHash) view returns (uint256 guardianId)',
	'function guardianIdBeneficiary(uint256 guardianId) view returns (address)',
	'function getNodeValidator(uint256 guardianId) view returns (bytes pubkey, address withdrawalBeneficiary, uint64 registeredAt, uint64 exitedAt, bool active)',
])
let rigPreload = ''
/** The payments the test built, by their idempotency key. The fake signer derives the identity from these, the same way the signer does. */
const knownPayments = new Map<string, ClJobPayment>()
/** The proof status the unix-socket fake reports per withdraw key. Absent keys read UNKNOWN (never admitted). */
const proofByKey = new Map<string, string>()
/** The withdraw rows the test built, by key, for the same reason. */
const knownWithdraws = new Map<string, WithdrawBatchRow[]>()
/** The batch fields the plan test reads, from the structured clone of a planned batch. */
type AnyBatch = { lane: string; blockNumber: number; payment?: ClJobPayment; key?: string; rows?: WithdrawBatchRow[] }
const PRELOAD_SOURCE = `
globalThis.__conetWebSocketBan = true
const http = require('http')
const mod = require(process.env.CATCHUP_TEST_TLS_MODULE)
const realSendOriginal = mod.sendAuthenticatedClPayment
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
if (process.env.CATCHUP_TEST_TLS_FAULT_AFTER_MS) {
  // One production payment call from inside the thread, against a closed port: the real exchange observes the connect fault.
  setTimeout(() => {
    realSendOriginal({ port: Number(process.env.CATCHUP_TEST_TLS_FAULT_PORT), serverName: "signer.test", serverCertSha256: "ab".repeat(32), ca: process.env.CONET_VALIDATOR_CL_PAYMENT_TLS_CA, cert: process.env.CONET_VALIDATOR_CL_PAYMENT_TLS_CERT, key: process.env.CONET_VALIDATOR_CL_PAYMENT_TLS_KEY, requestKey: process.env.CONET_VALIDATOR_CL_PAYMENT_REQUEST_KEY }, Buffer.from("{}")).then(() => undefined, () => undefined)
  }, Number(process.env.CATCHUP_TEST_TLS_FAULT_AFTER_MS))
}
if (process.env.CATCHUP_TEST_EXIT_AFTER_MS) setTimeout(() => process.exit(1), Number(process.env.CATCHUP_TEST_EXIT_AFTER_MS))
if (process.env.CATCHUP_TEST_BEACON_MAP) {
  const beaconMap = JSON.parse(process.env.CATCHUP_TEST_BEACON_MAP)
  const guardian = require(process.env.CATCHUP_TEST_GUARDIAN_MODULE)
  guardian.HttpBeaconPubkeySource.prototype.pubkeyByIndex = async function (validatorIndex) {
    const key = beaconMap[String(validatorIndex)]
    if (!key) throw new Error('test beacon has no key for this index')
    return key
  }
}
`

type Ctl = {
	gets: number
	posts: number
	postBodies: string[]
	/** Withdraw keys the fake signer refuses with its fixed isolation refusal (-32003, reason isolated). */
	isolatedKeys: Set<string>
	getHold: boolean
	heldGets: Array<{ end: (chunk: string) => unknown; destroy: () => unknown }>
	conflictFirstPost: boolean
	conflictDelayMs?: number
	/** The delay of the GET with this 1-based index; used to make completions come out of order. */
	getDelayMs?: (index: number) => number
	proofStatus: string
	afterGet?: () => void
	onPost?: (n: number) => void
}

function newCtl(): Ctl {
	return { gets: 0, posts: 0, postBodies: [], isolatedKeys: new Set<string>(), getHold: false, heldGets: [], conflictFirstPost: false, proofStatus: 'UNKNOWN' }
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
			if (ctl.isolatedKeys.has(key)) {
				res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32003, message: 'CL withdraw is on the isolation list', data: { reason: 'isolated' } } }))
				return
			}
			const rows = knownWithdraws.get(key)
			if (!rows) throw new Error(`fake signer has no withdraw for ${key}`)
			const fingerprint = withdrawRequest({ key, rows }, SIGNER_KEY_ARRAY, VDR).fingerprint
			// A key the signer admitted is on its way: the proof reads SENT from now on, as the signer reports it once it sends.
			proofByKey.set(key, 'SENT')
			res.end(JSON.stringify({
				jsonrpc: '2.0',
				id: request.id,
				result: { admissionVersion: 'cl-withdraw-v1', paymentKey: key, requestFingerprint: fingerprint, status: 'SETTLED', reason: null },
			}))
			return
		}
		const payment = knownPayments.get(key)
		if (!payment) throw new Error(`fake signer has no payment for ${key}`)
		const identity = clJobIdentity(payment)
		res.end(JSON.stringify({
			jsonrpc: '2.0',
			id: request.id,
			result: { admissionVersion: CL_JOB_VERSION, paymentKey: key, requestFingerprint: identity.requestFingerprint, status: 'SETTLED', reason: null },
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

/** The loopback RPC: chain id, balance, blocks, and the payout contract reads the plan makes. */
async function startRpcFake(): Promise<RpcFake> {
	const holdBlocks = { on: false, from: 0, held: 0 }
	const blocks = new Map<number, Record<string, unknown>>()
	const reads: number[] = []
	const server = http.createServer(async (req, res) => {
		const request = JSON.parse(await readBody(req)) as { id: number; method: string; params?: unknown[] }
		const reply = (result: unknown): void => { res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result })) }
		const fail = (code: number, message: string): void => { res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code, message } })) }
		if (request.method === 'eth_getBlockByNumber') {
			const raw = String(request.params?.[0])
			const n = /^0x[0-9a-fA-F]+$/.test(raw) ? Number(BigInt(raw)) : -1
			reads.push(n)
			if (holdBlocks.on && n >= holdBlocks.from) { holdBlocks.held++; return }
			reply(blocks.get(n) ?? { number: '0x' + n.toString(16), hash: '0x' + '00'.repeat(32), timestamp: '0x1', withdrawals: [] })
			return
		}
		if (request.method === 'eth_call') {
			const call = (request.params?.[0] ?? {}) as { to?: string; data?: string }
			if (String(call.to).toLowerCase() !== VDR.toLowerCase()) return fail(-32000, 'unknown contract')
			const tx = payoutIface.parseTransaction({ data: String(call.data) })
			if (!tx) return fail(-32000, 'unknown call')
			if (tx.name === 'getNodeByValidatorPubkeyHash') return reply(payoutIface.encodeFunctionResult(tx.name, [String(tx.args[0]).toLowerCase() === BOUND_HASH ? 1n : 0n]))
			if (tx.name === 'getNodeValidator') return reply(payoutIface.encodeFunctionResult(tx.name, [BOUND_KEY, BENEFICIARY, 1n, 0n, true]))
			if (tx.name === 'guardianIdBeneficiary') return reply(payoutIface.encodeFunctionResult(tx.name, [BENEFICIARY]))
			return fail(-32000, 'unhandled call')
		}
		const result = request.method === 'eth_chainId' ? CHAIN_HEX
			: request.method === 'net_version' ? String(VDR_CHAIN_ID)
			: request.method === 'eth_getBalance' ? '0x' + (10n ** 30n).toString(16)
			: request.method === 'eth_blockNumber' ? '0x1'
			: undefined
		if (result === undefined) return fail(-32601, 'method not found')
		reply(result)
	})
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
	const port = (server.address() as { port: number }).port
	return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())), holdBlocks, blocks, reads }
}

type RpcFake = {
	url: string
	close: () => Promise<void>
	holdBlocks: { on: boolean; from: number; held: number }
	blocks: Map<number, Record<string, unknown>>
	/** Every block number the thread asked for with eth_getBlockByNumber, in order. */
	reads: number[]
}

type Rig = {
	dir: string
	tls: Ctl
	tlsFake: { url: string; close: () => Promise<void> }
	rpc: RpcFake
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
		CATCHUP_TEST_GUARDIAN_MODULE: path.join(__dirname, 'guardianChainVerify.js'),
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
function mainHost(state: { paused: string | null; stopping: boolean; leaveAnswer: () => boolean; facts: unknown[]; done: OfferDone[]; isolated?: Set<string> }) {
	const book = createOfferBook<unknown>(64)
	const host: LineSendHost = {
		paused: () => state.paused,
		standby: () => state.paused === 'signer_fault_standby',
		permitSettlement: async (payment) => {
			book.remember(payment.idempotencyKey, payment)
			return 'send'
		},
		permitWithdraw: async (key, rows) => {
			// The reporter's rule: a key already answered isolated is refused here, before any POST.
			if (state.isolated?.has(key)) throw new Error(CL_WITHDRAW_ISOLATED_ERROR)
			const record: WithdrawIntentRecord = { key, rows: [...rows], status: 'OPEN', unknownRun: 0, reverts: 0, revertHash: null }
			book.remember(key, record)
			return record
		},
		leave: (target: LineTarget) => !state.stopping && state.paused === null && state.leaveAnswer(),
		fact: async (events) => { state.facts.push(events) },
		readiness: async () => undefined,
		offerDone: async (done) => {
			state.done.push(done)
			if (done.lane === 'withdraw' && done.outcome === 'isolated') state.isolated?.add(done.key)
			if (done.lane === 'settlement' && done.accepted) book.forget(done.key)
			if (done.lane === 'withdraw' && done.outcome === 'accepted') book.forget(done.key)
		},
		rpc: () => new ethers.JsonRpcProvider(process.env.CONET_VALIDATOR_DEPOSIT_RPC_URL ?? '', VDR_CHAIN_ID, { staticNetwork: true }),
		vdr: () => VDR,
	}
	return { host, book }
}

function lineFor(state: Parameters<typeof mainHost>[0], execArgv: string[] = [], canRead: (n: number) => boolean = () => true): { line: CatchupLine; logs: string[] } {
	const logs: string[] = []
	const { host } = mainHost(state)
	const line = createCatchupLine({
		data: { kind: 'cl-catchup', vdr: VDR, pool: POOL, project: PROJ, excludedKeys: [] },
		host,
		paused: () => state.paused,
		canRead,
		log: (l) => { logs.push(l) },
		execArgv: ['--require', rigPreload, ...execArgv],
	})
	return { line, logs }
}

function newState(): Parameters<typeof mainHost>[0] {
	return { paused: null, stopping: false, leaveAnswer: () => true, facts: [], done: [], isolated: new Set<string>() }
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

// ---------- real thread, one settlement and one withdraw batch ----------

test('a real thread sends one settlement and one withdraw batch, each POSTed once and removed after acceptance', async () => {
	const rig = await startRig()
	const state = newState()
	const { line, logs } = lineFor(state)
	try {
		line.start()
		const s = await within(line.send(settlementBatch('settle-first'), new AbortController().signal), HOLD_LIMIT_MS * 4, 'settlement send')
		assert.equal(s, 'accepted', `thread log: ${logs.join(' | ')} posts=${rig.tls.posts} gets=${rig.tls.gets} facts=${state.facts.length}`)
		assert.equal(rig.tls.posts, 1, 'settlement POST count')
		const w = await within(line.send(withdrawBatch('withdraw-first'), new AbortController().signal), HOLD_LIMIT_MS * 4, `withdraw send; log ${logs.join(' | ')}; facts ${JSON.stringify(state.facts).slice(0, 600)}`)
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

// ---------- a pause set while the signer GET hangs; the GET is released and the main thread refuses the leave; no POST, no fact ----------

async function pauseWhileGetHangs(kind: 'settlement' | 'withdraw', pausedValue: string): Promise<void> {
	const rig = await startRig()
	const state = newState()
	const { line } = lineFor(state)
	const batch = kind === 'settlement' ? settlementBatch(`settle-pause-${pausedValue}`) : withdrawBatch(`withdraw-pause-${pausedValue}`)
	try {
		rig.tls.getHold = true
		line.start()
		const pending = settle(line.send(batch, new AbortController().signal))
		await waitFor(() => rig.tls.gets >= 1, 2000, 'GET reached the fake signer')
		// a pause, not a stop: the thread stays alive and asks the main thread for leave before any POST
		state.paused = pausedValue
		rig.tls.getHold = false
		for (const res of rig.tls.heldGets.splice(0)) res.end(JSON.stringify({ generation: randomUUID() }))
		const outcome = await within(pending, 3000, 'pending send')
		assert.equal(rig.tls.posts, 0, 'the main thread refuses the leave: no POST')
		// 'paused' when the thread saw the pause before its check, a counted failure otherwise. Never accepted.
		assert.notEqual(outcome, 'accepted')
		assert.ok(outcome === 'paused' || outcome === 'not_accepted', `unexpected verdict ${String(outcome)}`)
		if (kind === 'settlement') assert.equal(state.facts.length, 0, 'no fact for a send that never reached the POST')
		// a withdraw first reads the signer's proof, which the line reports as a status observation; no offer answer is reported
		else assert.ok(!JSON.stringify(state.facts).includes('"accepted"'), `no offer answer reported: ${JSON.stringify(state.facts)}`)
		// the pause ends: the same line sends the same key exactly once
		state.paused = null
		assert.equal(await within(line.send(batch, new AbortController().signal), HOLD_LIMIT_MS * 4, 'resumed send'), 'accepted')
		assert.equal(rig.tls.posts, 1, 'the same key is POSTed exactly once after the pause ends')
	} finally {
		await line.stop()
		await closeRig(rig)
	}
}

test('a pause set while the settlement GET hangs sends no POST and reports no fact; the same key is POSTed once after the pause ends', async () => {
	await pauseWhileGetHangs('settlement', 'stop')
})

test('standby variant: a signer fault standby set while the settlement GET hangs sends no POST; the same key is POSTed once after it ends', async () => {
	await pauseWhileGetHangs('settlement', 'signer_fault_standby')
})

test('withdraw: a pause set while the GET hangs sends no POST and reports no offer answer; the same key is POSTed once after the pause ends', async () => {
	await pauseWhileGetHangs('withdraw', 'stop')
})

// ---------- generation conflict, then STOP before the second POST ----------

// ---------- verdict pass-through: the thread's 'paused' reaches the main thread unchanged; a sent batch is not re-counted ----------

test('the thread passes the sender verdict through unchanged: a batch sent while the pause is set returns paused, with no POST', async () => {
	const rig = await startRig()
	const state = newState()
	const { line } = lineFor(state)
	try {
		line.start()
		state.paused = 'stop'
		// the pause reaches the thread on the main thread's next poll; the thread then answers its own check before any POST
		await new Promise((resolve) => setTimeout(resolve, 300))
		const v = await within(settle(line.send(settlementBatch('settle-verdict-paused'), new AbortController().signal)), HOLD_LIMIT_MS * 4, 'paused send')
		assert.equal(v, 'paused', 'the thread must answer paused, not collapse it to not_accepted')
		assert.equal(rig.tls.posts, 0, 'a paused batch is never POSTed')
		state.paused = null
		assert.equal(await within(line.send(settlementBatch('settle-verdict-paused'), new AbortController().signal), HOLD_LIMIT_MS * 4, 'resumed send'), 'accepted')
		assert.equal(rig.tls.posts, 1, 'the same key is POSTed once after the pause')
	} finally {
		await line.stop()
		await closeRig(rig)
	}
})

// ---------- verdict pass-through: the thread's 'paused' reaches the main thread unchanged; the resumed key is POSTed once ----------

test('the thread passes the sender verdict through unchanged: a batch sent while the pause is set returns paused, with no POST', async () => {
	const rig = await startRig()
	const state = newState()
	const { line } = lineFor(state)
	try {
		line.start()
		state.paused = 'stop'
		// the pause reaches the thread on the main thread's next poll; the thread's own check then answers before any POST
		await new Promise((resolve) => setTimeout(resolve, 300))
		const v = await within(settle(line.send(settlementBatch('settle-verdict-paused'), new AbortController().signal)), HOLD_LIMIT_MS * 4, 'paused send')
		assert.equal(v, 'paused', 'the thread must answer paused, not collapse it to not_accepted')
		assert.equal(rig.tls.posts, 0, 'a paused batch is never POSTed')
		state.paused = null
		assert.equal(await within(line.send(settlementBatch('settle-verdict-paused'), new AbortController().signal), HOLD_LIMIT_MS * 4, 'resumed send'), 'accepted')
		assert.equal(rig.tls.posts, 1, 'the same key is POSTed once after the pause')
	} finally {
		await line.stop()
		await closeRig(rig)
	}
})

test('a generation conflict with a pause set before the second POST leaves exactly one POST and an outcome that is not accepted', async () => {
	const rig = await startRig()
	const state = newState()
	const { line } = lineFor(state)
	try {
		rig.tls.conflictFirstPost = true
		rig.tls.conflictDelayMs = 300
		line.start()
		const pending = settle(line.send(settlementBatch('settle-conflict'), new AbortController().signal))
		await waitFor(() => rig.tls.posts >= 1, 2000, 'first POST reached the fake signer')
		state.paused = 'stop' // a pause, not a stop: the retry under a new generation is refused by the leave
		const outcome = await within(pending, 3000, 'pending send')
		assert.notEqual(outcome, 'accepted', 'the conflict is no acceptance')
		assert.equal(rig.tls.posts, 1, 'the retry is refused before its POST: one POST in total')
	} finally {
		await line.stop()
		await closeRig(rig)
	}
})

// ---------- the main thread busy past the leave wait; no POST, and a late answer changes nothing ----------

test('a leave that the main thread answers after the thread gave up sends no POST, and the late answer does not send one either', async () => {
	const rig = await startRig()
	const state = newState()
	const { line } = lineFor(state)
	try {
		// the main thread blocks for 1200 ms right after it answers the GET; the thread waits 1000 ms for the leave answer
		rig.tls.afterGet = () => { const end = Date.now() + 1200; while (Date.now() < end) { /* main busy */ } }
		line.start()
		const outcome = await within(line.send(settlementBatch('settle-late-leave'), new AbortController().signal), 6000, 'send')
		await new Promise((resolve) => setTimeout(resolve, 100)) // let the late leave answer reach the thread
		assert.equal(outcome, 'not_accepted')
		assert.equal(rig.tls.gets, 1, 'one GET')
		assert.equal(rig.tls.posts, 0, 'no POST: the thread gave up before the leave answer came')
	} finally {
		await line.stop()
		await closeRig(rig)
	}
})

// ---------- the thread stuck in its leave wait when STOP comes; the stop ends within 1.5 s and the thread is gone ----------

test('a thread stuck in its leave wait ends within 1.5 s on STOP, and no thread is left', async () => {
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
		const outcome = await within(settle(made.line.send(settlementBatch('settle-stuck'), new AbortController().signal)), 6000, 'send')
		assert.notEqual(outcome, 'accepted')
		assert.ok(stopping !== null, 'the stop was started while the thread was stuck')
		await within(stopping as Promise<void>, 1500, 'stop')
		const elapsed = Date.now() - stopStarted
		assert.ok(elapsed <= 1500, `stop took ${elapsed} ms`)
		assert.equal(made.line.alive(), false, 'no thread is left')
		assert.equal(rig.tls.posts, 0, 'no POST')
		process.stdout.write(` measured stop elapsed ${elapsed} ms\n`)
	} finally {
		await made.line.stop()
		await closeRig(rig)
	}
})

// ---------- the thread forcibly ended with a send pending; trading goes on; a SENT item is completed without a POST ----------

test('a thread that ends unexpectedly logs an ALERT and rejects its send; the same line rebuilds the thread and sends the same key once; a SENT withdraw is POSTed once with its own key and answered by the signer', async () => {
	const rig = await startRig({ CATCHUP_TEST_EXIT_AFTER_MS: '300' })
	const state = newState()
	const made = lineFor(state)
	const signal = new AbortController().signal
	try {
		rig.tls.getHold = true
		made.line.start()
		const outcome = await within(settle(made.line.send(settlementBatch('settle-exit'), signal)), 3000, 'pending send')
		assert.notEqual(outcome, 'accepted')
		assert.ok(made.logs.some((l) => l.includes('ALERT')), `ALERT logged: ${made.logs.join(' | ')}`)
		assert.equal(rig.tls.posts, 0, 'no POST from the ended thread')
		assert.equal(made.line.alive(), false, 'no thread is left after the unexpected end')
		// the same line rebuilds its thread on the next send; the rebuilt thread does not end
		process.env.CATCHUP_TEST_EXIT_AFTER_MS = ''
		rig.tls.getHold = false
		for (const res of rig.tls.heldGets.splice(0)) res.destroy()
		assert.equal(await within(made.line.send(settlementBatch('settle-exit'), signal), 6000, 'send on the same line'), 'accepted')
		assert.equal(made.line.alive(), true, 'the thread was rebuilt by the same line')
		assert.equal(rig.tls.posts, 1, 'the rebuilt thread POSTs the key once')
		// a withdraw the signer already sent is POSTed once with the same key; the signer answers from its record (addendum 2208)
		proofByKey.set('withdraw-sent', 'SENT')
		assert.equal(await within(made.line.send(withdrawBatch('withdraw-sent'), signal), 6000, 'SENT withdraw'), 'accepted')
		assert.equal(rig.tls.posts, 2, 'the SENT withdraw is POSTed exactly once')
		const resent = JSON.parse(rig.tls.postBodies.at(-1)!) as { params: { idempotencyKey?: string; paymentKey?: string } }
		assert.equal(resent.params.idempotencyKey ?? resent.params.paymentKey, 'withdraw-sent', 'the POST carries the original key')
	} finally {
		await made.line.stop()
		await closeRig(rig)
	}
})

// ---------- D010 R5 on the real thread: the isolation fence, and an isolated withdraw across the thread boundary ----------
const FENCE_FIRST = CL_ISOLATION_FENCE.firstBlocked
const FENCED_BLOCKS = [FENCE_FIRST, FENCE_FIRST + 1, FENCE_FIRST + 2, FENCE_FIRST + 3, 2811208]

function blockHex(n: number, withdrawals: Record<string, string>[] = []): Record<string, unknown> {
	return { number: '0x' + n.toString(16), hash: '0x' + n.toString(16).padStart(2, '0').repeat(32), timestamp: '0x1', withdrawals }
}

test('D010 R5 (real thread) the fence: the block under 2145388 is read, planned and sent; 2145388 to 2145391 and 2811208 are refused by the thread with no RPC read and no POST', async () => {
	const projectKeys = loadProjectPubkeys(projectPubkeysFile(), GUARDIAN_PROJECT_PUBKEYS_SHA256, GUARDIAN_PROJECT_PUBKEYS_COUNT)
	const beacon: Record<string, string> = { '1': BOUND_KEY, '2': projectKeys[0], '3': OUTSIDE_KEY }
	const rig = await startRig({ CATCHUP_TEST_BEACON_MAP: JSON.stringify(beacon) })
	const restoreBeacon = patchBeaconInProcess(beacon)
	const state = newState()
	const { line } = lineFor(state, [], (n) => n < FENCE_FIRST)
	const signal = new AbortController().signal
	const inside = FENCE_FIRST - 1
	const withdrawals = [
		{ index: '0x0', validatorIndex: '0x1', address: VDR, amount: '0x3e8' },
		{ index: '0x1', validatorIndex: '0x2', address: VDR, amount: '0x7d0' },
		{ index: '0x2', validatorIndex: '0x3', address: VDR, amount: '0x7d0' },
	]
	rig.rpc.blocks.set(inside, blockHex(inside, withdrawals))
	// the fenced blocks have data: a read that the fence did not stop would succeed
	for (const n of FENCED_BLOCKS) rig.rpc.blocks.set(n, blockHex(n, withdrawals))
	try {
		line.start()
		const read = await within(line.readBlock(inside, signal), 5000, 'read under the fence')
		assert.ok(read, 'the block under the fence is read on the thread')
		const batches = await within(line.plan(inside, read), 5000, 'plan under the fence') as unknown as AnyBatch[]
		assert.ok(batches.length >= 2, `a settlement and a withdraw were planned: ${batches.map((b) => b.lane).join(',')}`)
		const outcomes: string[] = []
		for (const batch of batches) {
			if (batch.lane === 'settlement') knownPayments.set(batch.payment!.idempotencyKey, batch.payment!)
			else knownWithdraws.set(batch.key!, batch.rows!)
			outcomes.push(await within(line.send(batch as never, signal), 6000, `send ${batch.lane}`))
		}
		assert.deepEqual(outcomes, batches.map(() => 'accepted'), 'the block under the fence is sent and accepted')
		const postsBefore = rig.tls.posts
		const readsBefore = rig.rpc.reads.length
		for (const n of FENCED_BLOCKS) {
			assert.equal(await within(line.readBlock(n, signal), 5000, `fenced read ${n}`), null, `block ${n} is refused by the fence`)
		}
		assert.deepEqual(rig.rpc.reads.slice(readsBefore).filter((n) => FENCED_BLOCKS.includes(n)), [], 'no fenced block is requested from the RPC')
		assert.equal(rig.tls.posts, postsBefore, 'no POST for a fenced block')
	} finally {
		await line.stop()
		restoreBeacon()
		await closeRig(rig)
	}
})

test('D010 R5 (real thread) an isolated withdraw: the signer refusal crosses to the main thread as isolated and the key is POSTed once; the rebuilt thread refuses the same key on the main side with no POST', async () => {
	// the thread ends 2 s after it starts; the first send finishes well before that, the rebuilt thread is started with no end time
	const rig = await startRig({ CATCHUP_TEST_EXIT_AFTER_MS: '2000' })
	const state = newState()
	const { line, logs } = lineFor(state)
	const signal = new AbortController().signal
	const key = 'withdraw-isolated-real'
	rig.tls.isolatedKeys.add(key)
	try {
		// the thread's send answers the public BlockSendOutcome: an isolated refusal is not_accepted to the caller; the isolated outcome travels to the main side
		const first = await within(line.send(withdrawBatch(key), signal), 6000, 'isolated withdraw')
		assert.equal(first, 'not_accepted', 'the signer refusal is not accepted, and the caller is not told it is isolated')
		assert.equal(rig.tls.posts, 1, 'the isolated key is POSTed once')
		assert.ok(state.done.some((d) => d.lane === 'withdraw' && d.key === key && d.outcome === 'isolated'), 'the main side records the isolated outcome')
		await new Promise((resolve) => setTimeout(resolve, 2300))
		assert.equal(line.alive(), false, 'the thread has ended')
		process.env.CATCHUP_TEST_EXIT_AFTER_MS = ''
		const logsBeforeRebuild = logs.length
		const second = await within(line.send(withdrawBatch(key), signal), 6000, 'isolated withdraw after rebuild')
		assert.equal(second, 'not_accepted', 'the rebuilt thread does not accept the same key')
		assert.equal(line.alive(), true, 'the same line rebuilt its thread')
		assert.equal(rig.tls.posts, 1, 'the isolated key is not POSTed again after the rebuild')
		// the rebuilt send's own log lines: exactly one isolated outcome (the main side's exact match), and no error outcome
		const added = logs.slice(logsBeforeRebuild)
		const isolatedLines = added.filter((l) => l.includes('lane=withdraw outcome=isolated'))
		assert.equal(isolatedLines.length, 1, 'exactly one isolated outcome is logged for the rebuilt send: ' + JSON.stringify(added))
		assert.equal(added.filter((l) => l.includes('outcome=error')).length, 0, 'no error outcome for the rebuilt send')
		assert.equal(logs.some((l) => l.includes(key)), false, 'the full key never appears in any log line')
	} finally {
		await line.stop()
		await closeRig(rig)
	}
})

// ---------- D010 R5 two lanes through createBlockLines: the catch-up lane's readBlock, plan and send run on the real thread ----------

test('D010 R5 (real thread, two lanes) from 2145386 the catch-up lane reads 2145387, sends it and stops at the fence; 2145388 to 2145391 are never read, planned or POSTed; the follow lane pays 2811208 to 2811210 in order, each once, while the catch-up send is still pending', async () => {
	const projectKeys = loadProjectPubkeys(projectPubkeysFile(), GUARDIAN_PROJECT_PUBKEYS_SHA256, GUARDIAN_PROJECT_PUBKEYS_COUNT)
	const beacon: Record<string, string> = { '1': BOUND_KEY, '2': projectKeys[0], '3': OUTSIDE_KEY }
	const rig = await startRig({ CATCHUP_TEST_BEACON_MAP: JSON.stringify(beacon) })
	const restoreBeacon = patchBeaconInProcess(beacon)
	const state = newState()
	const { line } = lineFor(state, [], (n) => n < FENCE_FIRST)
	const signal = new AbortController().signal
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-two-lanes-'))
	const store = createLightStateStore({ path: path.join(dir, 'state.light.json'), minBlock: 0 })
	const withdrawals = [
		{ index: '0x0', validatorIndex: '0x1', address: VDR, amount: '0x3e8' },
		{ index: '0x1', validatorIndex: '0x2', address: VDR, amount: '0x7d0' },
		{ index: '0x2', validatorIndex: '0x3', address: VDR, amount: '0x7d0' },
	]
	const fencedBlocks = [FENCE_FIRST, FENCE_FIRST + 1, FENCE_FIRST + 2, FENCE_FIRST + 3]
	rig.rpc.blocks.set(FENCE_FIRST - 1, blockHex(FENCE_FIRST - 1, withdrawals))
	for (const n of fencedBlocks) rig.rpc.blocks.set(n, blockHex(n, withdrawals))
	const hashAt = (n: number): string => '0x' + n.toString(16).padStart(2, '0').repeat(32)
	const followReads: number[] = []
	const followSent: string[] = []
	const catchupReads: number[] = []
	const FOLLOW_BLOCKS = [2811208, 2811209, 2811210]
	const followKey = (n: number): string => 'vdr-withdraw:0x' + n.toString(16).padStart(64, '0')
	let releaseCatchup!: () => void
	const catchupGate = new Promise<void>((resolve) => { releaseCatchup = resolve })
	let catchupHeld = false
	let followWhileHeld: string[] = []
	const catchupPlanned: AnyBatch[] = []
	const lines = createBlockLines<unknown>({
		store,
		initial: { version: 2, catchupPointer: 2145386, followPointer: 2811207, inFlight: [], updatedAt: new Date(0).toISOString() },
		finalizedHead: async () => ({ block: 2811212, hash: hashAt(4) }),
		isolation: CL_ISOLATION_FENCE,
		readBlock: async (n: number) => { followReads.push(n); return { number: n } },
		plan: async (n: number) => (FOLLOW_BLOCKS.includes(n) ? [withdrawBatch(followKey(n), n)] : []),
		send: async (b: BlockBatch) => { if (b.lane === 'withdraw') followSent.push(b.key); return 'accepted' },
		pausedBy: () => null,
		sleep: async () => { await new Promise((resolve) => setTimeout(resolve, 1)) },
		log: () => {},
		catchupPorts: {
			readBlock: (n: number, s: AbortSignal) => { catchupReads.push(n); return line.readBlock(n, s) },
			plan: async (n: number, block: unknown) => {
				const batches = await line.plan(n, block as never) as unknown as AnyBatch[]
				for (const b of batches) {
					if (b.lane === 'settlement') knownPayments.set(b.payment!.idempotencyKey, b.payment!)
					else knownWithdraws.set(b.key!, b.rows!)
					catchupPlanned.push(b)
				}
				return batches as never
			},
			send: async (b: unknown, s: AbortSignal) => {
				catchupHeld = true
				await catchupGate
				return line.send(b as never, s)
			},
		} as never,
	} as never)
	try {
		line.start()
		lines.start()
		await waitFor(() => catchupHeld && followSent.length >= 1, 10000, 'the follow lane pays 2811208 while the catch-up send is held')
		followWhileHeld = followSent.slice()
		assert.ok(lines.view().state.catchupPointer < FENCE_FIRST - 1, 'the catch-up send is still pending when the follow lane has paid')
		releaseCatchup()
		await waitFor(() => lines.view().state.catchupPointer === FENCE_FIRST - 1 && followSent.length >= FOLLOW_BLOCKS.length, 10000, 'the catch-up lane reaches the fence and the follow lane pays all three blocks')
		await lines.stop()
		assert.ok(followWhileHeld.length >= 1, 'the follow lane paid at least one block while the catch-up send was pending')
		assert.deepEqual(followSent, FOLLOW_BLOCKS.map(followKey), 'the follow keys are sent once each, in block order')
		assert.deepEqual(catchupReads.filter((n) => n >= FENCE_FIRST), [], 'the catch-up readBlock is never called at 2145388 or above')
		assert.ok(catchupReads.includes(FENCE_FIRST - 1), 'the catch-up readBlock was called for 2145387')
		assert.ok(lines.view().state.followPointer >= 2811210, 'the follow pointer advanced past 2811210')
		assert.equal(lines.view().state.catchupPointer, FENCE_FIRST - 1, 'the catch-up pointer stops at 2145387')
		assert.ok(rig.rpc.reads.includes(FENCE_FIRST - 1), '2145387 is read on the thread')
		assert.deepEqual(rig.rpc.reads.filter((n) => fencedBlocks.includes(n)), [], 'no RPC read for 2145388 to 2145391')
		assert.ok(catchupPlanned.length >= 2, `2145387 was planned on the thread: ${catchupPlanned.map((b) => b.lane).join(',')}`)
		assert.equal(rig.tls.posts, catchupPlanned.length, 'the POST count is the batches of 2145387 only: no fenced block is POSTed')
		assert.deepEqual(followReads.slice(0, 3), [2811208, 2811209, 2811210], 'the follow lane walks 2811208, 2811209, 2811210 in order, with no gap')
		assert.ok(followReads.every((n) => n >= 2811208), 'the follow lane never reads below 2811208: ' + followReads.join(','))
		const top = lines.view().state.followPointer
		assert.ok(top >= 2811210, 'the follow pointer advanced to at least 2811210: ' + top)
	} finally {
		await lines.stop()
		await line.stop()
		restoreBeacon()
		rmSync(dir, { recursive: true, force: true })
		await closeRig(rig)
	}
})

// ---------- the thread busy computing while STOP is applied; the main thread stays responsive ----------

test('with the thread busy computing, STOP is applied and the main thread keeps answering timers; no POST afterward', async () => {
	const rig = await startRig({ CATCHUP_TEST_BUSY_ON_GET_MS: '1500' })
	const state = newState()
	const { line } = lineFor(state)
	try {
		line.start()
		const pending = settle(line.send(settlementBatch('settle-busy'), new AbortController().signal))
		await new Promise((resolve) => setTimeout(resolve, 100)) // the thread is inside its GET busy loop now
		let last = Date.now()
		let worst = 0
		const tick = setInterval(() => { const now = Date.now(); worst = Math.max(worst, now - last); last = now }, 10)
		const started = Date.now()
		await within(line.stop(), 2500, 'stop')
		const stopMs = Date.now() - started
		clearInterval(tick)
		await within(pending, 1500, 'pending send')
		await new Promise((resolve) => setTimeout(resolve, 1600)) // past the thread's busy computation
		process.stdout.write(` measured stop ${stopMs} ms, worst main timer gap ${worst} ms\n`)
		assert.ok(stopMs <= 1500, `stop took ${stopMs} ms`)
		assert.ok(worst <= 250, `main thread timer gap ${worst} ms`)
		assert.equal(rig.tls.posts, 0, 'no POST after the stop')
	} finally {
		await line.stop()
		await closeRig(rig)
	}
})

// ---------- the main side of a follow send; the GET hangs; STOP; no POST ----------

test('the follow lane on the main thread sends no POST when STOP lands during its GET', async () => {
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
		const sender = createBlockSender(createLineSendDeps(host, () => undefined))
		rig.tls.getHold = true
		const ac = new AbortController()
		const pending = sender(settlementBatch('settle-follow') as never, ac.signal)
		await waitFor(() => rig.tls.gets >= 1, 2000, 'GET reached the fake signer')
		state.paused = 'stop'
		for (const res of rig.tls.heldGets.splice(0)) res.end(JSON.stringify({ generation: randomUUID() }))
		assert.equal(await within(pending, 3000, 'follow send'), 'not_accepted')
		assert.equal(rig.tls.posts, 0, 'the follow line sends no POST once the leave is refused')
	} finally {
		tlsModule.sendAuthenticatedClPayment = original
		await closeRig(rig)
	}
})

// ---------- the real block lines and the catch-up thread stopped together, with a block read and a send pending; both end within 1.5 s ----------

test('stopping the block lines and the catch-up thread together, with a block read and a send pending, ends both within 1.5 s', async () => {
	const rig = await startRig()
	const state = newState()
	const made = lineFor(state)
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-stop-together-'))
	const store = createLightStateStore({ path: path.join(dir, 'state.light.json'), minBlock: 0 })
	rig.tls.getHold = true // the catch-up send for block 101 waits on its GET
	rig.rpc.holdBlocks.on = true // the catch-up read of block 102 or above waits on the RPC
	rig.rpc.holdBlocks.from = 102
	made.line.start()
	const hash = (n: number): string => '0x' + n.toString(16).padStart(2, '0').repeat(32)
	const lines: BlockLines = createBlockLines<unknown>({
		store,
		initial: { version: 2, catchupPointer: 100, followPointer: 100, inFlight: [], updatedAt: '2026-12-19T00:00:00.000Z' },
		finalizedHead: async () => ({ block: 200, hash: hash(200) }),
		readBlock: async (n) => ({ n }),
		plan: async (n) => [settlementBatch(`settle-follow-${n}`, n)],
		// the follow lane sends on the main thread and is not under test here
		send: async () => { await new Promise((resolve) => setTimeout(resolve, 600)); return 'accepted' as const },
		pausedBy: () => null,
		sleep: (ms, signal) => new Promise<void>((resolve, reject) => { const t = setTimeout(resolve, ms); signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')) }, { once: true }) }),
		log: () => undefined,
		catchupPorts: {
			readBlock: (n, signal) => made.line.readBlock(n, signal),
			plan: async (n) => (n === 101 ? [settlementBatch('settle-catchup-101', 101)] : []),
			send: (batch, signal) => made.line.send(batch, signal),
		},
	})
	try {
		lines.start()
		await waitFor(() => rig.tls.gets >= 1 && rig.rpc.holdBlocks.held >= 1, 4000, 'a send GET and a block read are pending')
		const started = Date.now()
		// the same order the reporter uses: both stops are issued together and both are awaited
		await within(Promise.all([lines.stop(), made.line.stop()]), 1500, 'block lines and thread stop')
		const elapsed = Date.now() - started
		assert.ok(elapsed <= 1500, `stop took ${elapsed} ms`)
		assert.equal(made.line.alive(), false, 'no catch-up thread is left')
		assert.equal(rig.tls.posts, 0, 'no POST after the stop')
		process.stdout.write(` measured block lines and thread stop ${elapsed} ms\n`)
	} finally {
		await made.line.stop()
		await closeRig(rig)
		rmSync(dir, { recursive: true, force: true })
	}
})

// ---------- the batches are built on the thread from a chain block; they match the main-thread plan; each is sent once ----------

test('the thread builds the batches from a block as the main thread does, and each batch is sent once with its own data', async () => {
	const projectKeys = loadProjectPubkeys(projectPubkeysFile(), GUARDIAN_PROJECT_PUBKEYS_SHA256, GUARDIAN_PROJECT_PUBKEYS_COUNT)
	const beacon: Record<string, string> = { '1': BOUND_KEY, '2': projectKeys[0], '3': OUTSIDE_KEY }
	const rig = await startRig({ CATCHUP_TEST_BEACON_MAP: JSON.stringify(beacon) })
	const restoreBeacon = patchBeaconInProcess(beacon)
	const state = newState()
	const { line } = lineFor(state)
	const signal = new AbortController().signal
	const blockNumber = 100
	rig.rpc.blocks.set(blockNumber, {
		number: '0x64',
		hash: '0x' + 'aa'.repeat(32),
		timestamp: '0x1',
		withdrawals: [
			{ index: '0x0', validatorIndex: '0x1', address: VDR, amount: '0x3e8' },
			{ index: '0x1', validatorIndex: '0x2', address: VDR, amount: '0x7d0' },
			{ index: '0x2', validatorIndex: '0x3', address: VDR, amount: '0x7d0' },
		],
	})
	try {
		line.start()
		// the thread reads the block and builds its batches (readBlock); plan returns those batches; the send follows
		const read = await within(line.readBlock(blockNumber, signal), 5000, 'thread block read')
		assert.ok(read, 'the block is read on the thread')
		const threadBatches = await within(line.plan(blockNumber, read), 5000, 'thread plan') as unknown as AnyBatch[]
		// one request per POST, as the claim provider in production; the fake answers single requests
		const mainRpc = new ethers.JsonRpcProvider(rig.rpc.url, VDR_CHAIN_ID, { staticNetwork: true, batchMaxCount: 1 })
		const mainBatches = await planLineBlock({ vdr: VDR, rpc: mainRpc, pool: POOL, project: PROJ, excluded: () => false }, blockNumber, rig.rpc.blocks.get(blockNumber) as never, signal) as unknown as AnyBatch[]
		assert.equal(stringify(threadBatches), stringify(mainBatches), 'the batches built on the thread equal the main-thread plan')
		assert.ok(threadBatches.length >= 2, `a settlement and a withdraw were planned: ${threadBatches.map((b) => b.lane).join(',')}`)
		const outcomes: string[] = []
		for (const batch of threadBatches) {
			// the fake signer answers from what the test built, keyed as the signer keys it
			if (batch.lane === 'settlement') knownPayments.set(batch.payment!.idempotencyKey, batch.payment!)
			else knownWithdraws.set(batch.key!, batch.rows!)
			outcomes.push(await within(line.send(batch as never, signal), 6000, `send ${batch.lane}`))
		}
		assert.deepEqual(outcomes, threadBatches.map(() => 'accepted'))
		assert.equal(rig.tls.posts, threadBatches.length, 'each planned batch is POSTed exactly once')
		const bound = threadBatches.find((b) => b.lane === 'settlement')
		assert.ok(bound && stringify(bound).includes(BENEFICIARY), 'the bound settlement pays the registered beneficiary')
		assert.ok(threadBatches.some((b) => b.lane === 'withdraw' && stringify(b).includes('2000000000000n')), 'a withdraw carries 2000 gwei in wei')
		process.stdout.write(` planned lanes ${threadBatches.map((b) => b.lane).join(',')}, POSTs ${rig.tls.posts}\n`)
	} finally {
		restoreBeacon()
		await line.stop()
		await closeRig(rig)
	}
})

// ---------- one signal across several catch-up calls: no abort listener is left on it ----------

test('a catch-up call leaves no abort listener on the caller signal, after completed, rejected and sent calls alike', async () => {
	const rig = await startRig()
	const state = newState()
	const { line } = lineFor(state)
	const signal = new AbortController().signal
	rig.rpc.blocks.set(100, { number: '0x64', hash: '0x' + 'aa'.repeat(32), timestamp: '0x1', withdrawals: [] })
	// block 777 has a withdrawal whose index is unusable: the thread's plan throws, so that read rejects its call
	rig.rpc.blocks.set(777, { number: '0x309', hash: '0x' + 'bb'.repeat(32), timestamp: '0x1', withdrawals: [{ index: 'not-an-index', validatorIndex: '0x1', address: VDR, amount: '0x3e8' }] })
	try {
		line.start()
		assert.equal(getEventListeners(signal, 'abort').length, 0, 'no listener before any call')
		rig.tls.getHold = true
		const pending = settle(line.send(settlementBatch('settle-listeners'), signal))
		await waitFor(() => rig.tls.gets >= 1, 2000, 'GET reached the fake signer')
		assert.equal(getEventListeners(signal, 'abort').length, 1, 'one listener while the call is pending')
		rig.tls.getHold = false
		for (const res of rig.tls.heldGets.splice(0)) res.end(JSON.stringify({ generation: randomUUID() }))
		assert.equal(await within(pending, 6000, 'completed send'), 'accepted')
		assert.ok(await within(line.readBlock(100, signal), 5000, 'completed read'), 'the block read completes')
		const failedRead = await within(line.readBlock(777, signal).then(() => 'answered', () => 'rejected'), 5000, 'rejected read')
		assert.equal(failedRead, 'rejected', 'the read whose RPC fails rejects its call')
		assert.equal(await within(line.send(settlementBatch('settle-listeners-2'), signal), 6000, 'second send'), 'accepted')
		assert.equal(getEventListeners(signal, 'abort').length, 0, 'no abort listener is left on the signal')
	} finally {
		await line.stop()
		await closeRig(rig)
	}
})

// ---------- wiring guard on the reporter: the isolation wiring, by source text ----------

test('the reporter source keeps the isolation wiring: the catch-up canRead stops below the fence, createBlockLines gets the fence, and an isolated key is refused on the main side', () => {
	const source = readFileSync(path.join(__dirname, 'validatorClRewardPayoutReporter.ts'), 'utf8')
	assert.ok(source.includes('blockNumber < CL_ISOLATION_FENCE.firstBlocked'), 'the catch-up canRead is below the fence')
	assert.ok(/createBlockLines(<[^>]*>)?\(\{[\s\S]*?isolation: CL_ISOLATION_FENCE,/.test(source), 'createBlockLines receives isolation: CL_ISOLATION_FENCE')
	assert.ok(source.includes('if (clLinesWithdrawIsolated.has(key)) throw new Error(CL_WITHDRAW_ISOLATED_ERROR)'), 'permitWithdraw refuses a recorded isolated key')
	assert.ok(source.includes('clLinesWithdrawIsolated.add(key)'), 'an isolated offer outcome is recorded on the main side')
})

// ---------- wiring guard on the reporter ----------

test('the reporter wires the catch-up port to the catch-up thread send, not to the main-thread sender', () => {
	const reporterSource = existsSync(path.join(__dirname, 'validatorClRewardPayoutReporter.ts')) ? path.join(__dirname, 'validatorClRewardPayoutReporter.ts') : path.join(__dirname, '..', '..', '..', 'src', 'endpoint', 'validatorClRewardPayoutReporter.ts')
	const source = readFileSync(reporterSource, 'utf8')
	const start = source.indexOf('function startClBlockLines(')
	assert.ok(start >= 0, 'startClBlockLines is present')
	const end = source.indexOf('\n}\n', start)
	const body = source.slice(start, end)
	const ports = body.slice(body.indexOf('catchupPorts: {'))
	const block = ports.slice(0, ports.indexOf('},') + 2)
	assert.ok(block.includes('send: guardSendAcrossStop<Parameters<typeof catchup.send>[0]>((batch, signal) => catchup.send(batch, signal), sendGuardMarks)'), 'the catch-up send is the thread send under the STOP guard')
	assert.ok(!block.includes('toBatchSend'), 'the catch-up ports do not use the main-thread sender')
})

async function waitFor(check: () => boolean, ms: number, what: string): Promise<void> {
	const until = Date.now() + ms
	while (!check()) {
		if (Date.now() > until) throw new Error(`timed out waiting for: ${what}`)
		await new Promise((resolve) => setTimeout(resolve, 10))
	}
}

/** Serves the beacon pubkey of each validator index in this process, as the thread's preload does in the thread. */
function patchBeaconInProcess(map: Record<string, string>): () => void {
	const proto = HttpBeaconPubkeySource.prototype
	const original = proto.pubkeyByIndex
	proto.pubkeyByIndex = async (validatorIndex: number): Promise<string> => {
		const key = map[String(validatorIndex)]
		if (!key) throw new Error('test beacon has no key for this index')
		return key
	}
	return () => { proto.pubkeyByIndex = original }
}

function stringify(value: unknown): string {
	return JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? `${v.toString()}n` : v))
}

// ---------- two lanes with two blocks in flight each; the catch-up sends run on the thread; peak 4; ordered writes on the main thread ----------

test('two lanes keep two blocks in flight each (peak exactly 4); the catch-up sends run on the thread; completions out of order are persisted in order; writes happen on the main thread', async () => {
	const rig = await startRig()
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-t8-'))
	const writes: { block: number; onMainThread: boolean }[] = []
	const base = createLightStateStore({ path: path.join(dir, 'state.light.json'), minBlock: 0 })
	const store: LightStateStore = {
		load: base.load,
		lastWritten: base.lastWritten,
		write: async (st: ClLightState) => {
			writes.push({ block: st.catchupPointer, onMainThread: isMainThread })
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
		// the old window of two blocks per line, given explicitly: the default limits are now 4 for follow and 6 for catch-up
		maxBlocksPerLine: 2,
		store,
		initial: { version: 2, catchupPointer: 100, followPointer: 100, inFlight: [], updatedAt: '2026-12-19T00:00:00.000Z' },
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
		await within(lines.stop(), 2000, 'lines stop')
		await within(made.line.stop(), 2000, 'thread stop')
		assert.equal(peak, 4, `peak in flight ${peak}; timeline ${timeline.join(' ')}`)
		const paid = writes.map((w) => w.block)
		assert.deepEqual(paid, [...paid].sort((a, b) => a - b), `writes are in block order: ${paid.join(',')}`)
		assert.ok(writes.every((w) => w.onMainThread), 'every state write happens on the main thread')
		assert.ok(rig.tls.posts >= 1, 'the catch-up sends reached the signer on the thread')
		process.stdout.write(` measured peak ${peak}, writes ${paid.join(',')}, POSTs ${rig.tls.posts}\n`)
	} finally {
		await made.line.stop()
		await closeRig(rig)
		rmSync(dir, { recursive: true, force: true })
	}
})

// ---------- item 5 (PM-01): a CL payment TLS fault raised inside the catch-up thread reaches the main logger once, as the fixed line ----------

test('a CL payment TLS fault raised inside the catch-up thread reaches the main logger once, as the fixed sanitized line', async () => {
	const rig = await startRig({ CATCHUP_TEST_TLS_FAULT_AFTER_MS: '300', CATCHUP_TEST_TLS_FAULT_PORT: '1' })
	const { execFileSync } = require('node:child_process') as typeof import('node:child_process')
	const certPath = path.join(rig.dir, 'cert.pem')
	execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', path.join(rig.dir, 'tls-key.pem'), '-out', certPath, '-days', '1', '-subj', '/CN=signer.test'], { stdio: 'ignore' })
	writeFileSync(path.join(rig.dir, 'ca.pem'), readFileSync(certPath))
	const state = newState()
	const { line, logs } = lineFor(state)
	try {
		line.start()
		const deadline = Date.now() + 8_000
		while (Date.now() < deadline && !logs.some((l) => l.includes('CL payment TLS fault'))) await new Promise((resolve) => setTimeout(resolve, 50))
		await new Promise((resolve) => setTimeout(resolve, 300))
		const faults = logs.filter((l) => l.includes('CL payment TLS fault'))
		assert.equal(faults.length, 1, `thread log: ${logs.join(' | ')}`)
		assert.match(faults[0] ?? '', /^\[validatorClRewardPayout\] CL payment TLS fault method=(GET|POST) phase=connect code=ECONNREFUSED$/)
	} finally {
		await line.stop()
		await closeRig(rig)
	}
})
