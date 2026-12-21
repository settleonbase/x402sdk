/**
 * Service-level checks: the settlement eligibility is read-free once unlock has recorded each member's role and Gas, and the queue
 * pressure (Q_sign) counts cluster requests that still wait for a wallet. The local RPC is a fake that answers eth_* only and records every
 * call. Synthetic fixtures only: no network, no real account. The fixture mirrors clusterGasReads.test.ts.
 */
import assert from 'node:assert/strict'
import { chmodSync, chownSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createSocketServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Interface } from 'ethers'
import { initializeClAdmission } from '../src/clAdmission'
import type { GuardedClIngress } from '../src/clPaymentIngress'
import { loadConfig } from '../src/config'
import { HdRoot, mnemonicToEntropyBytes, newMnemonic } from '../src/hd'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, saveRegistry, signRegistry } from '../src/registry'
import { SignerService } from '../src/service'
import { createVaultJson } from '../src/vault'

const ARRAY = 'beamio_vdr_payout'
const CHAIN = 224422
const CONTRACT = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const CLIENT = 'vdr-payout'
const PASSWORD = 'pool-read-service-password-123'
const FULL = '0x3635c9adc5dea00000' // 1000 CNET: synthetic, no top-up for any wallet
const redeemAdmins = new Interface(['function redeemAdmins(address) view returns (bool)'])
const admins = new Interface(['function admins(address) view returns (bool)'])

type Call = { method: string; params: unknown[] }
type Pool = {
	assessWallets(): Promise<{ wallets: string[]; complete: boolean }>
	status(): { pendingRequests: number }
}
type Internals = {
	clPool: Pool
	clCluster?: { run(key: string, run: () => Promise<unknown>, accepts: () => boolean): Promise<unknown>; hasMember(address: string): boolean; pendingRequests(): number }
	clWorker?: unknown
	createClCluster(pool: unknown): unknown
	dispatchClJobs(): void
	activeAddresses(array: string): string[]
	signQueueDepth(): number
	requireUnlocked(): { pm: string }
}

/** Members in `redeemable` answer redeemAdmins = true; every other address answers false. */
function answer(method: string, params: unknown[], redeemable: Set<string>): unknown {
	switch (method) {
		case 'eth_chainId':
			return '0x36ca6' // 224422
		case 'eth_blockNumber':
			return '0x10'
		case 'eth_gasPrice':
		case 'eth_maxPriorityFeePerGas':
			return '0x3b9aca00'
		case 'eth_getBalance':
			return FULL
		case 'eth_getCode':
			return '0x'
		case 'eth_getTransactionCount':
			return '0x0'
		case 'eth_call': {
			const data = String((params[0] as { data?: string }).data ?? '')
			if (data.startsWith(redeemAdmins.getFunction('redeemAdmins')!.selector)) {
				const who = '0x' + data.slice(-40)
				return redeemable.has(who.toLowerCase()) ? '0x' + '0'.repeat(63) + '1' : '0x' + '0'.repeat(64)
			}
			if (data.startsWith(admins.getFunction('admins')!.selector)) return '0x' + '0'.repeat(63) + '1'
			return '0x'
		}
		case 'eth_getBlockByNumber':
			return {
				hash: '0x' + '22'.repeat(32), parentHash: '0x' + '22'.repeat(32), number: '0x10', timestamp: '0x65',
				nonce: '0x0000000000000000', difficulty: '0x0', gasLimit: '0x1c9c380', gasUsed: '0x0',
				miner: '0x' + '00'.repeat(20), extraData: '0x', baseFeePerGas: '0x1', transactions: [],
			}
		default:
			return null
	}
}

async function startRpc(calls: Call[], redeemable: Set<string>): Promise<{ url: string; close(): Promise<void> }> {
	const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = []
		req.on('data', (chunk: Buffer) => chunks.push(chunk))
		req.on('end', () => {
			const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params?: unknown[] }
			calls.push({ method: msg.method, params: msg.params ?? [] })
			const body = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: answer(msg.method, msg.params ?? [], redeemable) })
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

async function waitUntil(check: () => boolean, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms
	while (!check() && Date.now() < deadline) await sleep(25)
	return check()
}

/** Builds an unlocked service with three ACTIVE members: two redeemable, one not. Mirrors the read-count fixture. */
async function fixture(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pool-read-')))
	const uid = process.getuid!()
	const gid = process.getgid!()
	const calls: Call[] = []
	const phrase = newMnemonic()
	const hd = HdRoot.fromEntropy(mnemonicToEntropyBytes(phrase))
	const keyring = new Keyring()
	keyring.load(hd, null)
	const body = addArray(emptyRegistry(keyring.pmAddress, keyring.attestorAddress), hd, ARRAY, 3, [CHAIN])
	const members = body.arrays.find((array) => array.name === ARRAY)!.addresses
	const redeemable = new Set([members[0]!.toLowerCase(), members[1]!.toLowerCase()])
	const rpc = await startRpc(calls, redeemable)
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
	writeFileSync(projection, stopProjection(uid), { mode: 0o640 })
	for (const file of [challenge, lease, projection]) {
		chownSync(file, uid, gid)
		if (file !== challenge) chmodSync(file, 0o640)
	}
	chownSync(dir, uid, gid)
	chmodSync(dir, 0o700)
	chownSync(obs, uid, gid)
	chmodSync(obs, 0o2710)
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
	const ledgerId = 'ef'.repeat(16)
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
			client: CLIENT, keyArray: ARRAY, contract: CONTRACT, minWallets: 3, maxWallets: 3, growAtPending: 3,
			minGasBalanceWei: '1', maxGrantGasPriceWei: '20000000',
		},
		claimStopObservation: {
			client: CLIENT, array: ARRAY, chainId: CHAIN, projectionFile: projection, writerLeaseFile: lease,
			challengeSocket: challenge, expectedUid: uid, expectedGid: gid,
		},
	}))
	const ingress = { isListening: () => true } as unknown as GuardedClIngress
	svc = new SignerService(loadConfig(join(dir, 'config.json')), undefined, ingress)
	const internals = svc as unknown as Internals
	// As start() does: the cluster exists before unlock, so the unlock-time sync has something to admit into.
	internals.clCluster = internals.createClCluster(internals.clPool) as Internals['clCluster']
	await svc.unlock(PASSWORD)
	worker = setInterval(() => internals.dispatchClJobs(), 500)
	worker.unref()
	internals.clWorker = worker
	return { svc, internals, members, calls }
}

/** Calls that touch one member: its balance reads, and its redeem-role reads. */
function touches(calls: Call[], wallet: string) {
	const lower = wallet.toLowerCase()
	const balance = calls.filter((c) => c.method === 'eth_getBalance' && String(c.params[0]).toLowerCase() === lower).length
	const roleCalls = calls.filter((c) => c.method === 'eth_call' && String((c.params[0] as { data?: string }).data ?? '').toLowerCase().endsWith(lower.slice(2)))
	return { balance, role:roleCalls.length, selectors:roleCalls.map((c) => String((c.params[0] as {data?:string}).data).slice(0,10)) }
}

test('service: after unlock records the role and Gas of each member, the eligible set is read-free', async (t) => {
	const f = await fixture(t)
	const [w1, w2, w3] = f.members as [string, string, string]
	// Unlock is the event: wait until both redeemable members are admitted and the third member's role was read once.
	assert.ok(await waitUntil(() => f.internals.clCluster!.hasMember(w1) && f.internals.clCluster!.hasMember(w2) && touches(f.calls, w3).role === 1, 5_000),
		`unlock admits the redeemable members and reads the third role once; observed ${JSON.stringify(touches(f.calls,w3))}`)
	const pool = f.internals.clPool
	const before = f.calls.length
	const first = await pool.assessWallets()
	const second = await pool.assessWallets()
	assert.deepEqual(first.wallets, [w1, w2], 'the eligible set is the redeemable members, in registry order')
	assert.deepEqual(second, first)
	assert.equal(first.complete, true, 'every ACTIVE member is fully known: the third by its role, the others by role and Gas')
	assert.equal(f.calls.length - before, 0, 'assessing the eligible set reads no chain state on any request')
})

test('service: queue pressure Q_sign counts cluster requests that still wait for a wallet', async (t) => {
	const f = await fixture(t)
	const [w1, w2] = f.members as [string, string, string]
	assert.ok(await waitUntil(() => f.internals.clCluster!.hasMember(w1) && f.internals.clCluster!.hasMember(w2), 5_000), 'unlock admits the redeemable members')
	const cluster = f.internals.clCluster!
	assert.equal(f.internals.signQueueDepth(), 0, 'no settlement child and no waiting request yet')
	// A request that no wallet accepts stays in the cluster queue, waiting for a wallet (not leased).
	void cluster.run('pool-read-held', async () => undefined, () => false)
	assert.equal(cluster.pendingRequests(), 1)
	assert.equal(f.internals.signQueueDepth(), 1, 'Q_sign includes the cluster request still waiting')
	assert.equal(f.internals.clPool.status().pendingRequests, 1, 'the pool reports the same Q_sign')
})
