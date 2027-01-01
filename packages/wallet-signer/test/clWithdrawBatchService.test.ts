/**
 * Service-level coverage for the batch withdraw under CL STOP: the broadcast-time STOP check, the replay of the original raw, the CL scope,
 * the mined inclusion handoff, the local status socket, the readiness gate and the gas keeper wiring. darwin has no /usr/bin/flock, so the scope
 * fence (clStop.withWork) is replaced on the instance by a pass-through that records each route. Where a test expects a refusal, the STOP observation
 * is the real one (its projection branch runs on darwin). The transaction manager, keyring and cluster are real. Every keyring signature goes through
 * Keyring.prototype.signDigest, so a counter on that method is the signing count.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createSocketServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Interface, keccak256, Transaction } from 'ethers'
import { initializeClAdmission } from '../src/clAdmission'
import { clWithdrawFingerprint, clWithdrawKey, CL_WITHDRAW_VERSION, type ClWithdrawRow } from '../src/clWithdrawAdmission'
import { CL_SCOPE, type ScopeWork } from '../src/clScopeStop'
import type { GuardedClIngress, VerifiedClRequest } from '../src/clPaymentIngress'
import { loadConfig } from '../src/config'
import { ErrorCode, SignerError } from '../src/errors'
import { HdRoot, mnemonicToEntropyBytes, newMnemonic } from '../src/hd'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, saveRegistry, signRegistry } from '../src/registry'
import { SignerService } from '../src/service'
import { createVaultJson } from '../src/vault'
import { WalletCluster } from '../src/walletCluster'

const CLIENT = 'vdr-payout'
const ARRAY = 'beamio_vdr_payout'
const CHAIN = 224422
const CONTRACT = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const POOL = '0x32bE583C8e778FFfC5107BF34820c2B225336201'
const PROJECT = '0x12621b7b90d2a8b1911eEA9B1755C78D7D213464'
const OUTSIDE = '0x000000000000000000000000000000000000dead'
const PASSWORD = 'withdraw-batch-service-password-123'
const RECEIPT_BLOCK = 16
const batch = new Interface(['function withdrawNativeBatch(address[] recipients,uint256[] amounts)'])
const AUTH = {} as VerifiedClRequest
const WORK = {} as ScopeWork

type Cluster = { addWallet(address: string): boolean; pendingRequests(): number }
type Internals = {
	clPool: { readiness: () => unknown; noteBalance(address: string, balanceWei: bigint): void }
	clReplenisher?: { stop(): void }
	clCluster?: Cluster
	clWorker?: unknown
	clWithdrawPending: number
	createClCluster(pool: unknown): Cluster
	dispatchClJobs(): void
	activeAddresses(array: string): string[]
	clWalletCompletion(wallet: string): Promise<void>
	openClStop(request: unknown, forSigning?: boolean): { recheck(): Promise<void>; close(): void }
	gasKeeper: { holdClusterWallet(address: string): Promise<void>; retryClusterHolds(except?: string): void; readClusterBalance(address: string): Promise<bigint> }
	pmGrantDeps(): unknown
	pmReconcile(target: unknown): Promise<unknown>
	admitClWallet(address: string): void
	admitClusterWallet(pool: unknown, cluster: unknown, wallet: string): Promise<void>
	observeSigningBalance(chainId: number, from: string, balanceWei: bigint): void
	postSignBalanceCheck(address: string): Promise<void>
	txm: { clJournalTrusted: boolean; tick(): Promise<void>; records: Map<string, { lastSentAt: number; raw: string; nonce: number; hash: string; status: string; id: string }> }
	clStop: { withWork(route: unknown, callback: (work: ScopeWork) => unknown): Promise<unknown> }
}

/** The fake chain. Receipts are keyed by lowercase hash. receiptBlock is the block of every receipt; finalized remains independent. */
type Chain = { finalized: number; receiptBlock: number; blockHash: string; receipts: Map<string, Record<string, unknown>> }

function blockAt(n: number, hash: string) {
	return {
		hash, parentHash: '0x' + '22'.repeat(32), number: '0x' + n.toString(16), timestamp: '0x65', nonce: '0x0000000000000000', difficulty: '0x0',
		gasLimit: '0x1c9c380', gasUsed: '0x0', miner: '0x' + '00'.repeat(20), extraData: '0x', baseFeePerGas: '0x1', transactions: [],
	}
}

function answer(method: string, params: unknown[], chain: Chain): unknown {
	switch (method) {
		// Chain 224422 is 0x36ca6, as the other fixtures require.
		case 'eth_chainId':
			return '0x36ca6'
		case 'eth_blockNumber':
			return '0x' + RECEIPT_BLOCK.toString(16)
		case 'eth_gasPrice':
		case 'eth_maxPriorityFeePerGas':
			// 0.01 Gwei, under the 0.03 Gwei batch fee ceiling the canonical rule now requires. Was 1 Gwei (0x3b9aca00).
			return '0x989680'
		case 'eth_getBalance':
			return '0x3635c9adc5dea00000'
		case 'eth_getTransactionCount':
			return '0x0'
		case 'eth_call':
			return '0x'
		case 'eth_estimateGas':
			return '0x7a120'
		case 'eth_sendRawTransaction':
			return keccak256(String(params[0]))
		case 'eth_getTransactionReceipt':
			return chain.receipts.get(String(params[0]).toLowerCase()) ?? null
		case 'eth_getBlockByNumber': {
			const tag = String(params[0])
			const n = tag === 'finalized' ? chain.finalized : tag.startsWith('0x') ? parseInt(tag, 16) : RECEIPT_BLOCK
			return blockAt(n, n === chain.receiptBlock ? chain.blockHash : '0x' + n.toString(16).padStart(64, '0'))
		}
		default:
			return null
	}
}

async function startRpc(raws: string[], chain: Chain): Promise<{ url: string; close(): Promise<void> }> {
	const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = []
		req.on('data', (chunk: Buffer) => chunks.push(chunk))
		req.on('end', () => {
			const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params?: unknown[] }
			if (msg.method === 'eth_sendRawTransaction') raws.push(String(msg.params?.[0]))
			const body = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: answer(msg.method, msg.params ?? [], chain) })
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

/** Counts every keyring signature for the rest of the test. Restored in t.after. */
function countSignatures(t: TestContext): { count: number } {
	const counter = { count: 0 }
	const original = Keyring.prototype.signDigest
	Keyring.prototype.signDigest = function (this: Keyring, address: string, digest: string) {
		counter.count++
		return original.call(this, address, digest)
	}
	t.after(() => { Keyring.prototype.signDigest = original })
	return counter
}

const batchRule = {
	to: CONTRACT,
	selectors: ['withdrawNativeBatch(address[],uint256[])'],
	maxValueWei: '0',
	maxGas: 1000000,
	args: { '0': { minItems: 1, maxItems: 50 }, '1': { minItems: 1, maxItems: 50 } },
	equalArrays: [0, 1],
}

/** An unlocked service with the CL cluster attached. The fence is a pass-through that records routes. Wallets join the cluster only when `wallets` is true. */
/** The gas keeper timer stays off (config.gasKeeper.enabled false). The cluster leases and tops up through clSignerPool.clusterTopUp (the topUp option). */
async function fixture(t: TestContext, opts: { wallets?: boolean; realFence?: boolean; topUp?: boolean } = {}) {
	const { wallets = true, realFence = false, topUp = true } = opts
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'withdraw-batch-')))
	const uid = process.getuid!()
	const gid = process.getgid!()
	const raws: string[] = []
	const chain: Chain = { finalized: RECEIPT_BLOCK - 1, receiptBlock: RECEIPT_BLOCK, blockHash: '0x' + 'ab'.repeat(32), receipts: new Map() }
	const rpc = await startRpc(raws, chain)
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
	// The STOP projection is STOP, so the real observation refuses. A test that needs an open fence replaces the observation on the instance.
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
		clients: { [CLIENT]: { arrays: { [ARRAY]: { chains: [CHAIN], maxInflightPerKey: 8, allow: [batchRule], maxGasPriceGwei: { [String(CHAIN)]: 0.03 } } } } },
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
		gasKeeper: { enabled: false, refusedOwners: [OUTSIDE], intervalMs: 60000, chains: {} },
		clScopeStop: true,
		clWithdrawBatch: true,
		clAdmission: { ledgerId, ledgerInstanceId },
		clSignerPool: { clusterTopUp: topUp,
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
	// These tests install their own deterministic cluster worker. Stop the automatic replenish tick so its live STOP probe does not consume
	// the per-test observation sequence that is reserved for the payment path.
	;(svc as unknown as Internals).clReplenisher?.stop()
	// The cluster leases only while the CL fence is open. darwin cannot take the flock, so the open phase is written in the product's durable format
	// (a 0600 temp file, then rename), as the intake fixture does.
	const generation = randomUUID()
	const temp = join(dir, 'cl-scope-stop', `state-${randomUUID()}.tmp`)
	writeFileSync(temp, JSON.stringify({ generation, phase: 'open' }), { mode: 0o600 })
	renameSync(temp, join(dir, 'cl-scope-stop', 'state.json'))
	// darwin has no /usr/bin/flock. The fence becomes a pass-through that records routes, so every send still runs the transaction manager.
	const routes: unknown[] = []
	const passFence = { effect: async (_key: string, invoke: () => unknown) => invoke() } as unknown as ScopeWork
	const internals = svc as unknown as Internals
	if (!realFence) {
		internals.clStop.withWork = async (route: unknown, callback: (work: ScopeWork) => unknown) => {
			routes.push(route)
			return callback(passFence)
		}
	}
	internals.clCluster = internals.createClCluster(internals.clPool)
	const members = internals.activeAddresses(ARRAY)
	assert.equal(members.length, 2)
	if (wallets) {
		const pool = internals.clPool as unknown as { noteFacts(address:string, facts:{admin?:boolean;redeemAdmin?:boolean;balance?:bigint}):void }
		for (const member of members) pool.noteFacts(member, { admin:true, redeemAdmin:true, balance:10n ** 20n })
	}
	if (wallets) for (const member of members) internals.clCluster.addWallet(member)
	worker = setInterval(() => internals.dispatchClJobs(), 500)
	worker.unref()
	internals.clWorker = worker
	return { svc, internals, members, raws, routes, chain, dir, signatures: countSignatures(t) }
}

/** Every observation is an open lease. Positive tests use it, as the intake fixture does. */
function openStopForTest(internals: Internals): void {
	internals.openClStop = () => ({ recheck: async () => {}, close: () => {} })
}

/**
 * The first `open` observations are open leases: the admission check, the sender, and the signing check. Later observations are the real one,
 * which reads the STOP projection and refuses. The count lets a test prove each place read the observation.
 */
function stopAfter(internals: Internals, open: number): { calls: () => number } {
	const real = internals.openClStop.bind(internals)
	let calls = 0
	internals.openClStop = (request: unknown, forSigning?: boolean) => {
		calls++
		if (calls <= open) return { recheck: async () => {}, close: () => {} }
		return real(request, forSigning)
	}
	return { calls: () => calls }
}

test('withdraw send-time readiness accepts a funded admin wallet without redeemAdmin and does not park it', async (t) => {
	const { svc, internals, members, raws, signatures } = await fixture(t, { wallets: false })
	openStopForTest(internals)
	const target = members[0]!
	const settlementOnly = members[1]!
	const pool = internals.clPool as unknown as {
		noteFacts(address: string, facts: { admin?: boolean; redeemAdmin?: boolean; balance?: bigint }): void
		assessWallets(): Promise<{ wallets: string[]; complete: boolean; version: number }>
		withdrawWalletAssessment(): { wallets: string[]; complete: boolean; version: number }
	}
	const enoughGas = 10n ** 20n
	pool.noteFacts(target, { admin: true, redeemAdmin: false, balance: enoughGas })
	pool.noteFacts(settlementOnly, { admin: false, redeemAdmin: true, balance: enoughGas })
	assert.deepEqual((await pool.assessWallets()).wallets, [settlementOnly], 'the settlement assessment excludes the admin-only wallet')
	assert.deepEqual(pool.withdrawWalletAssessment().wallets, [target], 'the withdrawal assessment admits admin plus sufficient balance')
	const cluster = new WalletCluster({ completion: async () => undefined })
	cluster.addWallet(target)
	internals.clCluster = cluster
	const request = requestFor([rowAt(17), rowAt(18)])
	await svc.acceptClPayment(CLIENT, request as never, AUTH, WORK)
	await waitUntil(() => raws.length === 1, 5000)
	assert.equal(signatures.count, 1, 'the eligible withdrawal wallet reaches signing')
	assert.equal(Transaction.from(raws[0]!).from, target, 'the transaction uses the wallet with admin, not the settlement-only wallet')
	assert.equal(cluster.status().parked, 0, 'the pre-sign readiness check does not park an eligible withdrawal wallet')
})

async function refuseWithdrawReadiness(t: TestContext, reason: 'journal' | 'canManage') {
	const { svc, internals, members, raws, signatures } = await fixture(t, { wallets: true })
	openStopForTest(internals)
	const target = members[0]!
	const pool = internals.clPool as unknown as {
		journalAvailable: boolean
		deps: { canManage(): boolean }
		assessWithdrawWallets(): Promise<{ wallets: string[]; complete: boolean; version: number }>
		noteFacts(address: string, facts: { admin?: boolean; redeemAdmin?: boolean; balance?: bigint }): void
	}
	pool.noteFacts(target, { admin: true, redeemAdmin: false, balance: 10n ** 20n })
	if (reason === 'journal') pool.journalAvailable = false
	else pool.deps.canManage = () => false
	let assessments = 0
	const assess = pool.assessWithdrawWallets.bind(pool)
	pool.assessWithdrawWallets = async () => { assessments++; return assess() }
	const request = requestFor([rowAt(29), rowAt(30)])
	await svc.acceptClPayment(CLIENT, request as never, AUTH, WORK)
	await sleep(500)
	assert.equal(signatures.count, 0, 'a readiness refusal remains an unsent fault and opens no signature')
	assert.equal(raws.length, 0, 'a readiness refusal never broadcasts')
	assert.ok(assessments > 0, 'the withdraw send path evaluated the protected readiness gate')
	return { assessments, signatures: signatures.count, broadcasts: raws.length }
}

test('3C: withdraw refuses without signing or broadcasting when the pool journal is unavailable', async (t) => {
	const outcome = await refuseWithdrawReadiness(t, 'journal')
	assert.deepEqual(outcome, { assessments: outcome.assessments, signatures: 0, broadcasts: 0 })
})

test('3C: withdraw refuses without signing or broadcasting when canManage is false', async (t) => {
	const outcome = await refuseWithdrawReadiness(t, 'canManage')
	assert.deepEqual(outcome, { assessments: outcome.assessments, signatures: 0, broadcasts: 0 })
})

function rowAt(i: number): ClWithdrawRow {
	return { blockNumber: 500, withdrawalIndex: i, to: i % 2 === 0 ? POOL : PROJECT, amountWei: BigInt(i + 1) }
}

/** A request body the way the daemon builds it. */
function requestFor(rows: readonly ClWithdrawRow[]) {
	const data = batch.encodeFunctionData('withdrawNativeBatch', [rows.map((row) => row.to), rows.map((row) => row.amountWei)])
	return {
		admissionVersion: CL_WITHDRAW_VERSION, keyArray: ARRAY, chainId: CHAIN, to: CONTRACT, data, value: '0',
		idempotencyKey: clWithdrawKey(CHAIN, CONTRACT, rows),
		clWithdrawRows: rows.map((row) => ({ blockNumber: row.blockNumber, withdrawalIndex: row.withdrawalIndex, to: row.to, amountWei: row.amountWei.toString() })),
	}
}

/** Accepts one batch: the first three observations are open, the fourth (the broadcast check) is the real STOP. Returns the parked state. */
async function parkedBatch(t: TestContext, opts: { realFence?: boolean } = {}) {
	const f = await fixture(t, opts)
	const pool = f.internals.clPool as unknown as { noteFacts(address:string, facts:{admin?:boolean;redeemAdmin?:boolean;balance?:bigint}):void }
	for (const member of f.members) pool.noteFacts(member, { admin:true, redeemAdmin:true, balance:10n ** 20n })
	const observed = stopAfter(f.internals, 3)
	const request = requestFor([rowAt(1), rowAt(2)])
	await f.svc.acceptClPayment(CLIENT, request as never, AUTH, {} as ScopeWork)
	await waitUntil(() => f.signatures.count === 1, 5000)
	await sleep(300)
	const record = f.svc.txm.clWithdrawRecord(CLIENT, request.idempotencyKey).record!
	return { ...f, request, observed, record }
}

test('a batch that meets STOP after it is queued and signed is never broadcast (broadcast-time STOP check)', async (t) => {
	const { raws, signatures, observed, record } = await parkedBatch(t)
	assert.equal(raws.length, 0, 'zero broadcasts after STOP')
	assert.equal(signatures.count, 1, 'the signing check passed before STOP, so the one signature is the durable original')
	assert.equal(observed.calls(), 4, 'admission, sender, signing and broadcast each read the observation once')
	assert.equal(record.status, 'signed', 'the signed record waits for the replay and is not abandoned') // D007: zero broadcasts, so this record must never be recorded as sent
})

// Linux only: the real CL fence needs /usr/bin/flock, which darwin lacks. Evidence stays pending on a Linux host.
test('on Linux the real CL fence refuses the broadcast and the replay of a batch while STOP holds',
	{ skip: process.platform === 'linux' && existsSync('/usr/bin/flock') ? false : 'needs /usr/bin/flock; pending Linux evidence' }, async (t) => {
	const { svc, raws, signatures, request } = await parkedBatch(t, { realFence: true })
	const tx = svc.txm as unknown as Internals['txm']
	const record = svc.txm.clWithdrawRecord(CLIENT, request.idempotencyKey).record!
	tx.records.get(record.id)!.lastSentAt = 0
	await tx.tick()
	await sleep(100)
	assert.equal(raws.length, 0, 'no broadcast under the real STOP')
	assert.equal(signatures.count, 1)
})

test('a parked batch is not replayed while STOP holds', async (t) => {
	const { svc, raws, signatures, request } = await parkedBatch(t)
	const tx = svc.txm as unknown as Internals['txm']
	const record = svc.txm.clWithdrawRecord(CLIENT, request.idempotencyKey).record!
	tx.records.get(record.id)!.lastSentAt = 0
	await tx.tick()
	await sleep(100)
	assert.equal(raws.length, 0, 'the replay branch refuses under STOP')
	assert.equal(signatures.count, 1, 'no new signature')
})

test('once STOP is open a parked batch is rebroadcast only as its original raw, with the same nonce and hash', async (t) => {
	const { internals, svc, raws, signatures, request } = await parkedBatch(t)
	openStopForTest(internals)
	const tx = svc.txm as unknown as Internals['txm']
	const record = svc.txm.clWithdrawRecord(CLIENT, request.idempotencyKey).record!
	tx.records.get(record.id)!.lastSentAt = 0
	await tx.tick()
	await sleep(100)
	assert.equal(raws.length, 1, 'exactly one rebroadcast')
	assert.equal(raws[0]!.toLowerCase(), record.raw.toLowerCase(), 'the rebroadcast is the durable original raw')
	assert.equal(signatures.count, 1, 'no new signature: no new nonce and no repricing')
	const after = svc.txm.clWithdrawRecord(CLIENT, request.idempotencyKey).record!
	assert.equal(after.nonce, record.nonce)
	assert.equal(after.hash, record.hash)
})

test('an accepted batch is fenced on the CL scope object itself, whatever client or array it came with', async (t) => {
	const { svc, internals, routes, signatures } = await fixture(t)
	openStopForTest(internals)
	await svc.acceptClPayment(CLIENT, requestFor([rowAt(1), rowAt(2)]) as never, AUTH, {} as ScopeWork)
	await waitUntil(() => signatures.count === 1, 5000)
	assert.ok(routes.some((route) => route === CL_SCOPE), 'the send is fenced on the CL scope object')
})

test('a plain sendTransaction of the batch selector is refused before any signing', async (t) => {
	const { svc, signatures } = await fixture(t)
	const request = requestFor([rowAt(1), rowAt(2)])
	await assert.rejects(svc.sendTransaction(CLIENT, { keyArray: ARRAY, chainId: CHAIN, to: CONTRACT, data: request.data, value: '0' } as never), (error: unknown) =>
		error instanceof SignerError && error.code === ErrorCode.POLICY_DENIED && /authenticated guarded admission/.test(error.message))
	assert.equal(signatures.count, 0)
})

test('an accepted withdraw request retries held top-ups through the gas keeper (acceptClPayment → retryClusterHolds)', async (t) => {
	const { svc, internals, signatures } = await fixture(t)
	openStopForTest(internals)
	const retries: unknown[] = []
	internals.gasKeeper.retryClusterHolds = (except?: string) => { retries.push(except) }
	await svc.acceptClPayment(CLIENT, requestFor([rowAt(1), rowAt(2)]) as never, AUTH, {} as ScopeWork)
	assert.equal(retries.length, 1, 'one arrival event, one retry pass, no timer')
	await waitUntil(() => signatures.count === 1, 5000)
})

test('a completed wallet rejoins the cluster with no balance read and no top-up request (clWalletCompletion only waits for idle)', async (t) => {
	const { internals, members } = await fixture(t, { wallets: false })
	const held: string[] = []
	internals.gasKeeper.holdClusterWallet = async (address: string) => { held.push(address.toLowerCase()) }
	let reads = 0
	internals.gasKeeper.readClusterBalance = async () => { reads++; return 0n }
	await internals.clWalletCompletion(members[0]!)
	assert.deepEqual(held, [], 'the completed wallet requests no top-up: its signing read already did')
	assert.equal(reads, 0, 'and reads no balance at completion')
})

const flushTicks = async () => { for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve)) }

test('the signing read records a cluster member balance and requests its top-up without awaiting it', async (t) => {
	const { internals, members } = await fixture(t)
	const outsider = '0x' + '77'.repeat(20)
	const noted: Array<[string, bigint]> = []
	internals.clPool.noteBalance = (address, balance) => { noted.push([address.toLowerCase(), balance]) }
	const requested: string[] = []
	// The top-up never confirms here: the observer must still return at once.
	internals.gasKeeper.holdClusterWallet = (address: string) => {
		requested.push(address.toLowerCase())
		return new Promise<void>(() => undefined)
	}
	let returned = false
	void Promise.resolve(internals.observeSigningBalance(224422, members[0]!, 5n * 10n ** 15n)).then(() => { returned = true })
	await flushTicks()
	assert.equal(returned, true, 'the observer returns while the top-up is pending: the payment never waits for it')
	assert.deepEqual(noted, [[members[0]!.toLowerCase(), 5n * 10n ** 15n]])
	assert.deepEqual(requested, [members[0]!.toLowerCase()], 'a balance below 0.01 CNET requests one top-up')
	internals.observeSigningBalance(224422, members[1]!, 10n ** 16n)
	assert.equal(requested.length, 1, 'a balance of exactly 0.01 CNET requests nothing')
	internals.observeSigningBalance(224422, outsider, 0n)
	assert.equal(noted.length, 2, 'a non-member is not recorded')
	assert.equal(requested.length, 1, 'and requests nothing')
})

test('admission reads a member balance once: at or above the minimum it joins at once, below the minimum it waits for its top-up', async (t) => {
	const { internals, members } = await fixture(t, { wallets: false })
	const pool = { config: { minGasBalanceWei: (10n ** 15n).toString() } }
	const added: string[] = []
	const cluster = { addWallet: (wallet: string) => { added.push(wallet.toLowerCase()); return true } }
	const requests: Array<{ wallet: string; release: () => void }> = []
	internals.gasKeeper.holdClusterWallet = (address: string) => new Promise<void>((release) => { requests.push({ wallet: address.toLowerCase(), release }) })
	let balance = 0n
	let reads = 0
	internals.gasKeeper.readClusterBalance = async () => { reads++; return balance }
	// 0.005 CNET: below 0.01 and at or above the 0.001 minimum. It joins at once and requests its top-up.
	balance = 5n * 10n ** 15n
	void internals.admitClusterWallet(pool, cluster, members[0]!)
	await flushTicks()
	assert.deepEqual(added, [members[0]!.toLowerCase()], 'it joins without waiting for the top-up')
	assert.equal(requests.length, 1, 'and its 0.5 CNET top-up is requested')
	// 0.0005 CNET: below the minimum. It waits until the top-up is confirmed.
	balance = 5n * 10n ** 14n
	const waiting = internals.admitClusterWallet(pool, cluster, members[1]!)
	await flushTicks()
	assert.deepEqual(added, [members[0]!.toLowerCase()], 'it has not joined before its top-up is confirmed')
	requests[1]!.release()
	await waiting
	assert.deepEqual(added, [members[0]!.toLowerCase(), members[1]!.toLowerCase()])
	// 0.2 CNET: no top-up is requested.
	balance = 2n * 10n ** 17n
	await internals.admitClusterWallet(pool, cluster, '0x' + '77'.repeat(20))
	assert.equal(requests.length, 2, 'no top-up is requested at 0.2 CNET')
	assert.equal(reads, 3, 'one balance read per admission')
})

test('with the cluster top-up switch off, admission reads no balance, requests no top-up and adds no wallet', async (t) => {
	const { internals, members } = await fixture(t, { wallets: false, topUp: false })
	const audits: Record<string, unknown>[] = []
	const audited = internals as unknown as { audit: { write(event: Record<string, unknown>): void } }
	audited.audit = { write: (event) => { audits.push(event) } }
	const pool = { config: { minGasBalanceWei: (10n ** 15n).toString() } }
	const added: string[] = []
	const cluster = { addWallet: (wallet: string) => { added.push(wallet.toLowerCase()); return true } }
	const requests: string[] = []
	internals.gasKeeper.holdClusterWallet = (address: string) => { requests.push(address); return new Promise<void>(() => undefined) }
	let reads = 0
	internals.gasKeeper.readClusterBalance = async () => { reads++; return 5n * 10n ** 15n }
	// 0.005 CNET would join at once and request a top-up with the switch on. With the switch off, none of that happens.
	void internals.admitClusterWallet(pool, cluster, members[0]!)
	await flushTicks()
	assert.equal(reads, 0, 'no balance is read')
	assert.deepEqual(requests, [], 'no top-up is requested')
	assert.deepEqual(added, [], 'no wallet is added to the cluster')
	assert.ok(audits.some((e) => e.event === 'cl.cluster.topup.disabled' && e.address === members[0]!.toLowerCase()), 'the switch-off refusal is audited with its address')
})

test('a cluster member is not post-sign read after its signature, and a non-member still is', async (t) => {
	const { internals, members } = await fixture(t)
	const checked: string[] = []
	internals.postSignBalanceCheck = async (address: string) => { checked.push(address) }
	const txm = internals.txm as unknown as { notifyPostSign(client: string, address: string, internal: boolean): Promise<void> }
	const outsider = '0x' + '77'.repeat(20)
	await txm.notifyPostSign('cl-client', members[0]!, false)
	await txm.notifyPostSign('cl-client', outsider, false)
	await txm.notifyPostSign('cl-client', outsider, true)
	assert.deepEqual(checked, [outsider], 'only the non-member is read; internal sends are never read')
})

// The readiness gate is clSignerPool.clusterTopUp.
test('readiness is withheld without the cluster top-up switch, with a reason (fail closed)', async (t) => {
	const { svc, internals } = await fixture(t, { topUp: false })
	// Readiness is event-maintained and synchronous; the stub keeps the same answer shape.
	internals.clPool.readiness = () => ({ withdrawReady: true, fullyReady: true, wallets: [] })
	const status = await svc.clReadinessStatus() as { withdrawReady: boolean; fullyReady: boolean; reasons: string[] }
	assert.equal(status.withdrawReady, false)
	assert.equal(status.fullyReady, false)
	assert.ok(status.reasons.includes('cluster-topup-disabled'))
})

test('status is QUEUED for an accepted key with no wallet, and UNKNOWN for an unknown key', async (t) => {
	const { svc, internals } = await fixture(t, { wallets: false })
	openStopForTest(internals)
	const request = requestFor([rowAt(3), rowAt(4)])
	await svc.acceptClPayment(CLIENT, request as never, AUTH, {} as ScopeWork)
	const queued = svc.getClWithdraw(CLIENT, { paymentKey: request.idempotencyKey }, true) as { status: string; epoch: string; admissionVersion: unknown }
	assert.equal(queued.status, 'QUEUED')
	assert.equal(queued.epoch, svc.readinessEpoch, 'the status carries the per-start readiness epoch')
	assert.equal(queued.admissionVersion, CL_WITHDRAW_VERSION)
	const unknown = svc.getClWithdraw(CLIENT, { paymentKey: 'vdr-withdraw:0x' + '11'.repeat(32) }, true) as { status: string }
	assert.equal(unknown.status, 'UNKNOWN')
})

test('status is UNKNOWN_UNTRUSTED when the journal is not trusted, and only a local Unix caller may read it', async (t) => {
	const { svc, internals } = await fixture(t)
	internals.txm.clJournalTrusted = false
	const status = svc.getClWithdraw(CLIENT, { paymentKey: 'vdr-withdraw:0x' + '22'.repeat(32) }, true) as { status: string; epoch: string }
	assert.equal(status.status, 'UNKNOWN_UNTRUSTED')
	assert.equal(status.epoch, svc.readinessEpoch)
	assert.throws(() => svc.getClWithdraw(CLIENT, { paymentKey: 'vdr-withdraw:0x' + '22'.repeat(32) }, false), (error: unknown) =>
		error instanceof SignerError && error.code === ErrorCode.POLICY_DENIED)
})

test('CL MINED handoff follows verified inclusion without finalized polling', async (t) => {
	const { svc, internals, chain, raws, signatures, request } = await parkedBatch(t)
	openStopForTest(internals)
	const tx = svc.txm as unknown as Internals['txm']
	const record = svc.txm.clWithdrawRecord(CLIENT, request.idempotencyKey).record!
	tx.records.get(record.id)!.lastSentAt = 0
	await tx.tick()
	await sleep(100)
	assert.equal(raws.length, 1, 'the original raw is out again')
	assert.equal(signatures.count, 1)
	// The receipt lands in block 16 while the finalized block remains 15.
	await sleep(300)
	chain.receipts.set(record.hash.toLowerCase(), {
		transactionHash: record.hash, transactionIndex: '0x0', blockHash: chain.blockHash, blockNumber: '0x' + RECEIPT_BLOCK.toString(16),
		from: record.from, to: CONTRACT, cumulativeGasUsed: '0x5208', gasUsed: '0x5208', contractAddress: null, logs: [],
		logsBloom: '0x' + '00'.repeat(256), status: '0x1', type: '0x2', effectiveGasPrice: '0x3b9aca00',
	})
	await sleep(300)
	await tx.tick()
	await sleep(100)
	const before = svc.getClWithdraw(CLIENT, { paymentKey: request.idempotencyKey }, true) as { status: string; hash: string; blockNumber: number | null }
	assert.equal(before.status, 'MINED', 'a verified status=1 receipt in its canonical block completes CL payment')
	assert.equal(before.hash, record.hash)
	assert.equal(before.blockNumber, RECEIPT_BLOCK)
	const mined = tx.records.get(record.id)!
	assert.equal(mined.status, 'mined', 'the signed journal retains a terminal mined row after the wallet is released')
	// The latest P155 ruling treats mined as complete and does not poll for post-mined reorgs.
	await sleep(300)
	chain.receipts.delete(record.hash.toLowerCase())
	await tx.tick()
	await sleep(100)
	const after = svc.getClWithdraw(CLIENT, { paymentKey: request.idempotencyKey }, true) as { status: string; blockNumber: number | null }
	assert.equal(after.status, 'MINED', 'a post-mined receipt disappearance does not reverse the terminal payment record')
	assert.equal(after.blockNumber, RECEIPT_BLOCK)
	assert.equal(tx.records.get(record.id)?.status, 'mined', 'a terminal mined record is not polled again after a possible reorg')
})

test('KB-555: a withdraw record written by the real transaction manager answers its own key', async (t) => {
	const { svc, internals, chain, raws, signatures, request, dir } = await parkedBatch(t)
	const key = request.idempotencyKey
	const fingerprint = clWithdrawFingerprint(ARRAY, CONTRACT, request.data)
	const tx = svc.txm as unknown as Internals['txm']
	const txmRecord = svc.txm as unknown as { clWithdrawRecord(client: string, key: string): { trusted: boolean; record?: Record<string, unknown> } }
	const probe = internals as unknown as {
		clWithdrawQueued: Map<string, unknown>
		clTerminalDecision(client: string, paymentKey: string, fingerprint: string, version: string): unknown
		clTerminalWaiters: { pending: number }
	}
	const answered = async () => (await svc.acceptClPayment(CLIENT, request as never, AUTH, WORK)) as { status: string }
	const decide = () => probe.clTerminalDecision(CLIENT, key, fingerprint, CL_WITHDRAW_VERSION)

	// a. the real writer: no clReservation, the fingerprint sits in clPaymentFingerprint, in memory and in txjournal.jsonl.
	// The parked batch is signed and not broadcast (see the broadcast-time STOP test above), so its live status is 'signed'.
	const live = txmRecord.clWithdrawRecord(CLIENT, key).record!
	assert.equal(live.clReservation, undefined)
	assert.equal(live.clPaymentFingerprint, fingerprint)
	assert.equal(live.status, 'signed')
	const journal = readFileSync(join(dir, 'txjournal.jsonl'), 'utf8').split('\n').filter((line) => line.trim() !== '')
		.map((line) => JSON.parse(line) as Record<string, unknown>)
	const rows = journal.filter((row) => row.client === CLIENT && row.idempotencyKey === key)
	const durable = rows[rows.length - 1]
	assert.ok(durable, 'the real record is durable under its key')
	assert.equal(durable.clReservation, undefined)
	assert.equal(durable.clPaymentFingerprint, fingerprint)

	openStopForTest(internals)
	// The shared fixture's ingress has no setListening, and its config keeps the 90 s wait. Both are set for this test only.
	const own = svc as unknown as { guardedClIngress: { setListening(on: boolean): void }; config: { clTerminalWaitMs?: number } }
	own.guardedClIngress.setListening = () => {}
	own.config.clTerminalWaitMs = 8000
	svc.setClListenersReady(true)
	const rec = tx.records.get(String(live.id))!

	// b. same key, same fingerprint, sent or stuck: ACCEPTED, not queued, no second signature, terminal decision open.
	for (const status of ['sent', 'stuck']) {
		rec.status = status
		assert.equal((await answered()).status, 'ACCEPTED', `${status}: the same key answers ACCEPTED`)
		assert.equal(probe.clWithdrawQueued.size, 0, `${status}: not queued`)
		assert.equal(internals.clWithdrawPending, 0, `${status}: no pending slot`)
		assert.equal(signatures.count, 1, `${status}: no second signature`)
		assert.deepEqual(decide(), { kind: 'open' }, `${status}: not terminal yet`)
	}
	rec.status = 'sent'

	// c. a sent withdraw holds a terminal waiter; the original raw goes out again, the receipt lands and the waiter settles.
	const wait = svc.waitClTerminal(CLIENT, key, fingerprint, CL_WITHDRAW_VERSION)
	assert.equal(probe.clTerminalWaiters.pending, 1, 'one terminal waiter is held')
	const started = Date.now()
	rec.lastSentAt = 0
	await tx.tick()
	await sleep(100)
	assert.equal(raws.length, 1, 'the original raw is out again')
	assert.equal(signatures.count, 1)
	await sleep(300)
	chain.receipts.set(String(rec.hash).toLowerCase(), {
		transactionHash: rec.hash, transactionIndex: '0x0', blockHash: chain.blockHash, blockNumber: '0x' + RECEIPT_BLOCK.toString(16),
		from: live.from, to: CONTRACT, cumulativeGasUsed: '0x5208', gasUsed: '0x5208', contractAddress: null, logs: [],
		logsBloom: '0x' + '00'.repeat(256), status: '0x1', type: '0x2', effectiveGasPrice: '0x3b9aca00',
	})
	await sleep(300)
	await tx.tick()
	await sleep(100)
	const settled = await wait
	assert.deepEqual(settled, { admissionVersion: CL_WITHDRAW_VERSION, paymentKey: key, requestFingerprint: fingerprint, status: 'SETTLED', reason: null })
	assert.ok(Date.now() - started < 10000, 'the waiter settles within 10 s of inclusion')

	// d. mined: a new waiter answers at once, and the same key still answers ACCEPTED without queueing or re-signing.
	const rawsBefore = raws.length
	const t0 = Date.now()
	assert.deepEqual(await svc.waitClTerminal(CLIENT, key, fingerprint, CL_WITHDRAW_VERSION), settled)
	assert.ok(Date.now() - t0 < 1000, 'a mined record answers at once')
	assert.equal(tx.records.get(rec.id)?.status, 'mined')
	assert.equal((await answered()).status, 'ACCEPTED')
	assert.equal(probe.clWithdrawQueued.size, 0, 'mined: not queued')
	assert.equal(signatures.count, 1, 'mined: no second signature')
	assert.equal(raws.length, rawsBefore, 'mined: no broadcast')

	// e. counterexamples: each changes one field of the real mined record, or the trust flag, and must stay open.
	const original = txmRecord.clWithdrawRecord
	const mined = txmRecord.clWithdrawRecord(CLIENT, key).record!
	const serve = (trusted: boolean, record: Record<string, unknown>) => { txmRecord.clWithdrawRecord = () => ({ trusted, record }) }
	try {
		serve(true, { ...mined })
		assert.deepEqual(decide(), { kind: 'final', status: 'SETTLED', reason: null }, 'control: the untouched real record is final')
		const cases: Array<[string, (r: Record<string, unknown>) => void]> = [
			['fingerprint differs', (r) => { r.clPaymentFingerprint = '0x' + '99'.repeat(32) }],
			['fingerprint missing', (r) => { delete r.clPaymentFingerprint }],
			['client differs', (r) => { r.client = 'other-client' }],
			['idempotencyKey differs', (r) => { r.idempotencyKey = '0x' + '98'.repeat(32) }],
			['a bare clReservation marker is present', (r) => { r.clReservation = {} }],
		]
		for (const [label, mutate] of cases) {
			const copy: Record<string, unknown> = { ...mined }
			mutate(copy)
			serve(true, copy)
			assert.deepEqual(decide(), { kind: 'open' }, label)
		}
		serve(false, { ...mined })
		assert.deepEqual(decide(), { kind: 'open' }, 'an untrusted journal is open')
	} finally {
		txmRecord.clWithdrawRecord = original
	}
	assert.deepEqual(decide(), { kind: 'final', status: 'SETTLED', reason: null }, 'the real method is restored')
})

/**
 * The PM grant reconcile with its chain reads replaced. admins(target) is the only chain fact the path reads for the confirmed decision, and the
 * grant record is written to the state file the path reads. Nothing is sent.
 */
function grantDeps(statePath: string, member: string, pm: string, adminsWord: string) {
	return {
		cfg: { enabled: true, targets: [member], denyAddresses: [OUTSIDE] },
		statePath,
		pmAddress: pm,
		reader: { call: async () => adminsWord, receipt: async () => null, getBalance: async () => 0n, feeData: async () => ({}) },
		send: async () => { throw new Error('not used by reconcile') },
		journalLookup: () => undefined,
		audit: () => undefined,
	} as never
}

test('a pmReconcile that confirms a grant admits the wallet at once (pmReconcile confirmed → admitClWallet)', async (t) => {
	const { svc, internals, members, dir } = await fixture(t)
	const member = members[0]!
	const pm = (svc as unknown as { requireUnlocked(): { pm: string } }).requireUnlocked().pm
	const statePath = join(dir, 'pm-grant-admin.json')
	writeFileSync(statePath, JSON.stringify({ [member.toLowerCase()]: { status: 'sent', idempotencyKey: 'pm-grant:224422:' + member.toLowerCase(), hash: '0x' + 'cd'.repeat(32) } }))
	internals.pmGrantDeps = () => grantDeps(statePath, member, pm, '0x' + '00'.repeat(31) + '01')
	const admitted: string[] = []
	internals.admitClWallet = (wallet: string) => { admitted.push(wallet.toLowerCase()) }
	const result = await svc.pmReconcile(member) as { status: string; target: string }
	assert.equal(result.status, 'confirmed')
	assert.deepEqual(admitted, [member.toLowerCase()], 'the confirmed wallet is admitted once')
})

test('a pmReconcile that does not confirm the grant admits nothing', async (t) => {
	const { svc, internals, members, dir } = await fixture(t)
	const member = members[0]!
	const pm = (svc as unknown as { requireUnlocked(): { pm: string } }).requireUnlocked().pm
	const statePath = join(dir, 'pm-grant-admin.json')
	writeFileSync(statePath, JSON.stringify({ [member.toLowerCase()]: { status: 'sent', idempotencyKey: 'pm-grant:224422:' + member.toLowerCase(), hash: '0x' + 'cd'.repeat(32) } }))
	internals.pmGrantDeps = () => grantDeps(statePath, member, pm, '0x' + '00'.repeat(32))
	const admitted: string[] = []
	internals.admitClWallet = (wallet: string) => { admitted.push(wallet.toLowerCase()) }
	const result = await svc.pmReconcile(member) as { status: string }
	assert.equal(result.status, 'sent', 'no admins fact and no receipt: the grant stays sent')
	assert.deepEqual(admitted, [])
})
