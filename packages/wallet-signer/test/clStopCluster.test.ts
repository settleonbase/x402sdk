/**
 * Service-level coverage for the CL cluster under STOP. The local RPC is a fake that answers eth_* only.
 * The Claim STOP observation is a real file-based observation. Its open path needs a live Linux reporter, so these
 * tests use a stop projection, which the real observation refuses before any challenge (runs on darwin too).
 * The cluster worker is attached the way start() attaches it, but the pool's own enrollment loop is not started.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, chownSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createSocketServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Interface, keccak256 } from 'ethers'
import { initializeClAdmission } from '../src/clAdmission'
import type { GuardedClIngress } from '../src/clPaymentIngress'
import { loadConfig } from '../src/config'
import { HdRoot, mnemonicToEntropyBytes, newMnemonic } from '../src/hd'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, saveRegistry, signRegistry } from '../src/registry'
import { SignerService } from '../src/service'
import { createVaultJson } from '../src/vault'

const CLIENT = 'vdr-payout'
const ARRAY = 'beamio_vdr_payout'
const CHAIN = 224422
const CONTRACT = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const PASSWORD = 'stop-cluster-service-password-123'
const settle = new Interface(['function settleNodeRewards(uint256[] ids, uint256[] amounts, bytes32[] roots)'])
type Lease = { occupy(): void }
type Cluster = {
	addWallet(address: string): boolean
	run<T>(key: string, run: (wallet: string, lease: Lease) => Promise<T>, accepts?: (wallet: string) => boolean): Promise<T>
}
type Internals = {
	clPool: unknown
	clCluster?: Cluster
	clWorker?: unknown
	createClCluster(pool: unknown): Cluster
	dispatchClJobs(): void
	activeAddresses(array: string): string[]
	sendClChild(job: unknown, plan: unknown): Promise<void>
	txm: { send(request: unknown): Promise<unknown> }
}

function answer(method: string, params: unknown[]): unknown {
	switch (method) {
		case 'eth_chainId':
			return '0x36d06'
		case 'eth_blockNumber':
			return '0x10'
		case 'eth_gasPrice':
		case 'eth_maxPriorityFeePerGas':
			return '0x3b9aca00'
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
		case 'eth_getBlockByNumber':
			return {
				hash: '0x' + '22'.repeat(32), parentHash: '0x' + '22'.repeat(32), number: '0x10', timestamp: '0x65',
				nonce: '0x0000000000000000', difficulty: '0x0', gasLimit: '0x1c9c380', gasUsed: '0x0',
				miner: '0x' + '00'.repeat(20), extraData: '0x', baseFeePerGas: '0x1', transactions: [],
			}
		default:
			// Receipts stay absent, so a broadcast is never mined in these fixtures.
			return null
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

function stopProjection(uid: number): string {
	const projection = {
		version: 4,
		signerControl: { stop: true },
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

/** Builds an unlocked service with the CL cluster attached, the CL STOP fence open, and two array wallets in the cluster. */
async function fixture(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'stop-cluster-')))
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
	// One teardown: stop the worker and service first, let the timers settle, then remove the directory they write to.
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
	writeFileSync(projection, stopProjection(uid), { mode: 0o640 })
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
		clients: {
			[CLIENT]: {
				arrays: {
					[ARRAY]: {
						chains: [CHAIN],
						maxInflightPerKey: 8,
						allow: [{
							to: CONTRACT,
							selectors: ['settleNodeRewards(uint256[],uint256[],bytes32[])'],
							maxValueWei: '0',
							maxGas: 2000000,
							equalArrays: [0, 1, 2],
							args: { '0': { minItems: 1, maxItems: 29 }, '1': { minItems: 1, maxItems: 29 }, '2': { minItems: 1, maxItems: 29 } },
						}],
					},
				},
			},
		},
	}))
	// The service opens the CL admission ledger only when it was initialized first (as wsctl cl-init does).
	const ledgerId = 'ab'.repeat(16)
	const ledgerInstanceId = initializeClAdmission(dir, { ledgerId })
	writeFileSync(join(dir, 'config.json'), JSON.stringify({
		dataDir: dir,
		logDir: dir,
		adminSocket: join(dir, 'admin.sock'),
		policyFile: join(dir, 'policy.json'),
		rpc: {},
		chains: { [String(CHAIN)]: { rpcUrls: [rpc.url] } },
		gasKeeper: { enabled: false, refusedOwners: ['0x000000000000000000000000000000000000dead'], intervalMs: 60000, chains: {} }, // The cluster switch is clSignerPool.clusterTopUp; the keeper's own timer stays off.
		clScopeStop: true,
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
	// Stands in for the guarded CL ingress: only isListening() is consulted by the worker.
	const ingress = { isListening: () => true } as unknown as GuardedClIngress
	svc = new SignerService(loadConfig(join(dir, 'config.json')), undefined, ingress)
	await svc.unlock(PASSWORD)
	// darwin has no /usr/bin/flock, so ClScopeStop.request()/release() cannot run here. The phase is switched with the
	// same durable format the product writes (0600 temp file, then rename). admissionGeneration() only reads that file.
	const generation = randomUUID()
	const writeFence = (phase: 'open' | 'acquired', current: string) => {
		const temp = join(dir, 'cl-scope-stop', `state-${randomUUID()}.tmp`)
		writeFileSync(temp, JSON.stringify({ generation: current, phase }), { mode: 0o600 })
		renameSync(temp, join(dir, 'cl-scope-stop', 'state.json'))
	}
	writeFence('open', generation)
	const internals = svc as unknown as Internals

	internals.clCluster = internals.createClCluster(internals.clPool)
	const wallets = internals.activeAddresses(ARRAY)
	assert.equal(wallets.length, 2)
	for (const wallet of wallets) internals.clCluster.addWallet(wallet)
	worker = setInterval(() => internals.dispatchClJobs(), 500)
	worker.unref()
	internals.clWorker = worker
	return { svc, internals, wallets, raws, setFence: (phase: 'open' | 'acquired') => writeFence(phase, generation) }
}

test('a request queued while the CL scope is stopped is not leased, and resumes after STOP with no new event', async (t) => {
	const { internals, wallets, setFence } = await fixture(t)
	setFence('acquired')
	const leased: string[] = []
	const job = internals.clCluster!.run('stop-cluster-queued-1', async (wallet) => { leased.push(wallet) })
	await sleep(300)
	assert.deepEqual(leased, [], 'no wallet may be leased while the CL scope is stopped')
	setFence('open')
	// No add, run or completion event follows the release. Only the worker tick can resume the queue.
	await waitUntil(() => leased.length === 1, 3000)
	await job
	assert.ok(wallets.includes(leased[0]!))
})

test('while the Claim STOP observation is active, cluster sends never reach the transaction manager', async (t) => {
	const { internals, wallets } = await fixture(t)
	const sends: unknown[] = []
	internals.txm.send = async (request: unknown) => { sends.push(request); return {} }
	const childId = 'vdr-settle:0x' + '11'.repeat(32)
	const job = { childId }
	const limits = new Map(wallets.map((wallet) => [wallet, 1n] as const))
	const plan = {
		request: {
			client: CLIENT, array: ARRAY, chainId: CHAIN, to: CONTRACT, data: '0x', value: 0n,
			idempotencyKey: childId, method: 'settleNodeRewards',
		},
		limits,
	}
	for (let i = 0; i < 2; i++) {
		await assert.rejects(internals.sendClChild(job, plan), (error: Error) => /Claim STOP is active/.test(error.message))
	}
	assert.deepEqual(sends, [], 'no transaction may be handed to the manager while the observation reports STOP')
})
