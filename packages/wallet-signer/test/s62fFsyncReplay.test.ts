// S62-F. Question 2.5 of the merge brief: a journal line that was written but whose fsync failed.
// Helpers are copied from clS62CFaults.test.ts (same fixture; that file is not edited).
import { existsSync, readFileSync, realpathSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, renameSync, chmodSync, chownSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createSocketServer, type Server } from 'node:net'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Interface, keccak256 } from 'ethers'
import { initializeClAdmission } from '../src/clAdmission'
import { clWithdrawKey, CL_WITHDRAW_VERSION } from '../src/clWithdrawAdmission'
import type { GuardedClIngress, VerifiedClRequest } from '../src/clPaymentIngress'
import { loadConfig } from '../src/config'
import { HdRoot, mnemonicToEntropyBytes, newMnemonic } from '../src/hd'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, saveRegistry, signRegistry } from '../src/registry'
import { SignerService } from '../src/service'
import { TxManager } from '../src/txManager'
import { AuditLog } from '../src/audit'
import { createVaultJson } from '../src/vault'
import type { ScopeWork } from '../src/clScopeStop'

const CLIENT = 'vdr-payout'
const ARRAY = 'beamio_vdr_payout'
const CHAIN = 224422
const CONTRACT = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const POOL = '0x32bE583C8e778FFfC5107BF34820c2B225336201'
const PROJECT = '0x12621b7b90d2a8b1911eEA9B1755C78D7D213464'
const PASSWORD = 'withdraw-intake-service-password-123'
const batch = new Interface(['function withdrawNativeBatch(address[] recipients,uint256[] amounts)'])
const poolRoles = new Interface(['function admins(address) view returns (bool)','function redeemAdmins(address) view returns (bool)'])
const AUTH = {} as VerifiedClRequest
const WORK = {} as ScopeWork

function answer(method: string, params: unknown[]): unknown {
	switch (method) {
		case 'eth_chainId': return '0x36ca6'
		case 'eth_blockNumber': return '0x10'
		case 'eth_gasPrice':
		case 'eth_maxPriorityFeePerGas': return '0x989680'
		case 'eth_getBalance': return '0x3635c9adc5dea00000'
		case 'eth_getTransactionCount': return '0x0'
		case 'eth_call': {
			const data = String((params[0] as {data?:string}).data ?? '')
			if (data.slice(0,10) === poolRoles.getFunction('admins')!.selector || data.slice(0,10) === poolRoles.getFunction('redeemAdmins')!.selector) {
				return `0x${'0'.repeat(63)}1`
			}
			return '0x'
		}
		case 'eth_estimateGas': return '0x7a120'
		case 'eth_sendRawTransaction': return keccak256(String(params[0]))
		case 'eth_getBlockByNumber':
			return {
				hash: '0x' + '22'.repeat(32), parentHash: '0x' + '22'.repeat(32), number: '0x10', timestamp: '0x65',
				nonce: '0x0000000000000000', difficulty: '0x0', gasLimit: '0x1c9c380', gasUsed: '0x0',
				miner: '0x' + '00'.repeat(20), extraData: '0x', baseFeePerGas: '0x1', transactions: [],
			}
		default: return null
	}
}

async function startRpc(raws: string[]): Promise<{ url: string; close(): Promise<void> }> {
	const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = []
		req.on('data', (chunk: Buffer) => chunks.push(chunk))
		req.on('end', () => {
			const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params?: unknown[] }
			if (msg.method === 'eth_sendRawTransaction') raws.push(String(msg.params?.[0]))
			const body = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: answer(msg.method, msg.params ?? []) })
			res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
			res.end(body)
		})
	})
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
	const address = server.address()
	if (!address || typeof address === 'string') throw new Error('rpc mock did not bind')
	return { url: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>((done) => server.close(() => done())) }
}

function stopProjection(uid: number, stop: boolean): string {
	const projection = {
		version: 4,
		signerControl: { stop },
		writer: {
			bootId: '00000000-0000-4000-8000-000000000000', pid: 1, startTicks: '1', uid,
			generation: '0'.repeat(32), lockDev: 0, lockIno: 1, witnessDev: 0, witnessIno: 1,
		},
	}
	return JSON.stringify(projection, null, 2) + '\n'
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitUntil(condition: () => boolean, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (!condition()) {
		if (Date.now() > deadline) throw new Error('condition not reached in time')
		await sleep(25)
	}
}

const batchRule = (maxItems = 50) => ({
	to: CONTRACT,
	selectors: ['withdrawNativeBatch(address[],uint256[])'],
	maxValueWei: '0',
	maxGas: 1000000,
	args: { '0': { minItems: 1, maxItems }, '1': { minItems: 1, maxItems } },
	equalArrays: [0, 1],
})

function countSignatures(t: TestContext, onSign?: () => void): { count: number } {
	const counter = { count: 0 }
	const original = Keyring.prototype.signDigest
	Keyring.prototype.signDigest = function (this: Keyring, address: string, digest: string) {
		counter.count++
		onSign?.()
		return original.call(this, address, digest)
	}
	t.after(() => { Keyring.prototype.signDigest = original })
	return counter
}

async function fixture(t: TestContext, onSign?: () => void) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 's62f-fsync-')))
	const uid = process.getuid!()
	const gid = process.getgid!()
	const raws: string[] = []
	const rpc = await startRpc(raws)
	const obs = join(dir, 'cs')
	mkdirSync(obs, { mode: 0o700 })
	const challenge = join(obs, 'c.sock')
	const lease = join(obs, 'lease')
	const projection = join(obs, 'stop.json')
	const listener: Server = createSocketServer()
	let svc: SignerService | undefined
	let worker: ReturnType<typeof setInterval> | undefined
	t.after(async () => {
		if (worker) clearInterval(worker)
		svc?.stop()
		await sleep(400)
		await new Promise<void>((done) => listener.close(() => done()))
		await rpc.close()
		rmSync(dir, { recursive: true, force: true })
	})
	await new Promise<void>((resolve) => listener.listen(challenge, () => resolve()))
	chmodSync(challenge, 0o620)
	writeFileSync(lease, '', { mode: 0o640 })
	writeFileSync(projection, stopProjection(uid, true), { mode: 0o640 })
	for (const file of [challenge, lease, projection]) {
		chownSync(file, uid, gid)
		if (file !== challenge) chmodSync(file, 0o640)
	}
	chownSync(dir, uid, gid)
	chmodSync(dir, 0o700)
	chownSync(obs, uid, gid)
	chmodSync(obs, 0o2710)

	const phrase = newMnemonic()
	const hd = HdRoot.fromEntropy(mnemonicToEntropyBytes(phrase))
	const keyring = new Keyring()
	keyring.load(hd, null)
	const body = addArray(emptyRegistry(keyring.pmAddress, keyring.attestorAddress), hd, ARRAY, 2, [CHAIN])
	saveRegistry(join(dir, 'registry.json'), signRegistry(keyring, body))
	keyring.wipe()
	hd.wipe()
	writeFileSync(join(dir, 'vault.json'), await createVaultJson(mnemonicToEntropyBytes(phrase), PASSWORD, 2 ** 12), { mode: 0o600 })
	writeFileSync(join(dir, 'policy.json'), JSON.stringify({
		version: 1,
		clients: { [CLIENT]: { arrays: { [ARRAY]: { chains: [CHAIN], maxInflightPerKey: 8, allow: [batchRule(50)], maxGasPriceGwei: { [String(CHAIN)]: 0.03 } } } } },
	}))
	const ledgerId = 'cd'.repeat(16)
	const ledgerInstanceId = initializeClAdmission(dir, { ledgerId })
	writeFileSync(join(dir, 'config.json'), JSON.stringify({
		dataDir: dir,
		logDir: dir,
		adminSocket: join(dir, 'admin.sock'),
		policyFile: join(dir, 'policy.json'),
		rpc: {},
		chains: { [String(CHAIN)]: { rpcUrls: [rpc.url] } },
		gasKeeper: { enabled: false, intervalMs: 60000, chains: {} },
		clScopeStop: true,
		clWithdrawBatch: true,
		clAdmission: { ledgerId, ledgerInstanceId },
		clSignerPool: { clusterTopUp: true,
			client: CLIENT, keyArray: ARRAY, contract: CONTRACT, minWallets: 2, maxWallets: 2, growAtPending: 2,
			minGasBalanceWei: '1', maxGrantGasPriceWei: '20000000',
		},
		claimStopObservation: {
			client: CLIENT, array: ARRAY, chainId: CHAIN, projectionFile: projection, writerLeaseFile: lease,
			challengeSocket: challenge, expectedUid: uid, expectedGid: gid,
		},
	}))
	const ingress = { isListening: () => true } as unknown as GuardedClIngress
	svc = new SignerService(loadConfig(join(dir, 'config.json')), undefined, ingress)
	await svc.unlock(PASSWORD)
	const generation = randomUUID()
	const writeFence = (phase: 'open' | 'acquired') => {
		const temp = join(dir, 'cl-scope-stop', `state-${randomUUID()}.tmp`)
		writeFileSync(temp, JSON.stringify({ generation, phase }), { mode: 0o600 })
		renameSync(temp, join(dir, 'cl-scope-stop', 'state.json'))
	}
	writeFence('open')
	const internals = svc as unknown as Internals
	internals.clCluster = internals.createClCluster(internals.clPool)
	const members = internals.activeAddresses(ARRAY)
	assert.equal(members.length, 2)
	const pool = internals.clPool as unknown as {readAdmin(address:string):Promise<boolean>;noteBalance(address:string,balance:bigint):void}
	for (const member of members) {
		await pool.readAdmin(member)
		pool.noteBalance(member,100n)
	}
	for (const member of members) internals.clCluster.addWallet(member)
	worker = setInterval(() => internals.dispatchClJobs(), 500)
	worker.unref()
	internals.clWorker = worker
	return { svc, internals, members, raws, dir, signatures: countSignatures(t, onSign) }
}

type Internals = {
	clPool: unknown
	clCluster?: { addWallet(address: string): boolean }
	clWorker?: unknown
	createClCluster(pool: unknown): { addWallet(address: string): boolean }
	dispatchClJobs(): void
	activeAddresses(array: string): string[]
	openClStop(request: unknown, forSigning?: boolean): { recheck(): Promise<void>; close(): void }
	clWithdrawQueued: Map<string, { fingerprint: string; phase: string }>
	txm: { send(request: unknown): Promise<unknown> }
}

function rowAt(i: number) {
	return { blockNumber: 500, withdrawalIndex: i, to: i % 2 === 0 ? POOL : PROJECT, amountWei: BigInt(i + 1) }
}

function requestFor(rows: ReturnType<typeof rowAt>[]) {
	const data = batch.encodeFunctionData('withdrawNativeBatch', [rows.map((row) => row.to), rows.map((row) => row.amountWei)])
	return {
		admissionVersion: CL_WITHDRAW_VERSION, keyArray: ARRAY, chainId: CHAIN, to: CONTRACT, data, value: '0',
		idempotencyKey: clWithdrawKey(CHAIN, CONTRACT, rows),
		clWithdrawRows: rows.map((row) => ({ blockNumber: row.blockNumber, withdrawalIndex: row.withdrawalIndex, to: row.to, amountWei: row.amountWei.toString() })),
	}
}

const realFs = require('node:fs') as Record<string, (...args: unknown[]) => unknown>

// ---- fsync fault after a signature: the line is in the file, the fsync reports EIO -----------------------------------------------------

test('S62-F observe: fsync fails right after the signature; same-key retry and the journal on disk (characterization, not a fix)', async (t) => {
	let armOnSign = false
	let failNextFsync = false
	let fsyncFailures = 0
	const originalFsync = realFs.fsyncSync
	realFs.fsyncSync = (...args: unknown[]) => {
		if (failNextFsync) {
			failNextFsync = false
			fsyncFailures++
			throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
		}
		return originalFsync(...args)
	}
	t.after(() => { realFs.fsyncSync = originalFsync })
	// darwin has no /usr/bin/flock (ClScopeStop spawns it). Test-only stand-in: that one command reports "acquired" (exit 0);
	// every other spawn is the real one. A single test process holds the lock, so this does not change what is observed.
	const childProcess = require('node:child_process') as { spawn: (...args: unknown[]) => unknown }
	const realSpawn = childProcess.spawn
	childProcess.spawn = (command: unknown, ...rest: unknown[]) => {
		if (command !== '/usr/bin/flock') return realSpawn(command, ...rest)
		const child = new EventEmitter()
		setImmediate(() => child.emit('close', 0))
		return child
	}
	t.after(() => { childProcess.spawn = realSpawn })
	const { svc, internals, raws, dir, signatures } = await fixture(t, () => {
		if (armOnSign) { armOnSign = false; failNextFsync = true }
	})
	// Open the stop observation for this instance (the real STOP lease is not available on darwin).
	internals.openClStop = () => ({ recheck: async () => {}, close: () => {} })
	const journal = join(dir, 'txjournal.jsonl')
	const sentRows = (key: string) => (existsSync(journal) ? readFileSync(journal, 'utf8').split('\n').filter((line) => line.includes(key)) : [])

	const rows = [rowAt(90), rowAt(91)]
	const request = requestFor(rows)
	const seen = CLIENT + '\n' + request.idempotencyKey
	armOnSign = true
	await svc.acceptClPayment(CLIENT, request as never, AUTH, WORK)
	await waitUntil(() => !internals.clWithdrawQueued.has(seen), 8000)
	await sleep(300)
	const diag = svc.getClWithdraw(CLIENT, { paymentKey: request.idempotencyKey }, true)
	// eslint-disable-next-line no-console
	console.log('S62F-DIAG status', JSON.stringify(diag, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)))
	const afterFirst = { signed: signatures.count, fsyncFailures, broadcast: raws.length, linesWithKey: sentRows(request.idempotencyKey).length }
	// eslint-disable-next-line no-console
	console.log('S62F-OBS after first attempt', JSON.stringify(afterFirst))

	// Same key again: fault cleared.
	await svc.acceptClPayment(CLIENT, request as never, AUTH, WORK)
	await waitUntil(() => !internals.clWithdrawQueued.has(seen), 8000)
	await sleep(300)
	const afterSecond = { signed: signatures.count, fsyncFailures, broadcast: raws.length, linesWithKey: sentRows(request.idempotencyKey).length }
	// eslint-disable-next-line no-console
	console.log('S62F-OBS after same-key retry', JSON.stringify(afterSecond))
	console.log('S62F-OBS journal bytes', readFileSync(journal).length, 'dir', dir)
	const rowsOf = (key: string) => readFileSync(journal, 'utf8').split('\n').filter((line) => line.includes(key) && line.trim())
		.map((line) => { const r = JSON.parse(line) as Record<string, unknown>; return { id: r.id, from: r.from, nonce: r.nonce, hash: r.hash, status: r.status } })
	// eslint-disable-next-line no-console
	console.log('S62F-ROWS', JSON.stringify(rowsOf(request.idempotencyKey)))
	const live = internals.txm as unknown as { clJournalTrusted: boolean }
	// eslint-disable-next-line no-console
	console.log('S62F-TRUST live', live.clJournalTrusted, 'fence-marker', existsSync(journal + '.cl-fence-unknown'))
	// Restart: a new TxManager loads the same journal (no compaction: default now off).
	const restarted = new TxManager({ 224422: { rpcUrls: ['http://127.0.0.1:1'] } }, new Keyring(), new AuditLog(join(dir, 'audit-s62f-restart.jsonl')),
		{ send() {} }, journal, 1, undefined, undefined, { legacyJournalPath: join(dir, 'txjournal-legacy-absent.jsonl') })
	// eslint-disable-next-line no-console
	console.log('S62F-TRUST after restart', restarted.clJournalTrustedNow(), 'rows', rowsOf(request.idempotencyKey).length)
	assert.equal(fsyncFailures, 1, 'exactly one fsync fault was injected')
})
