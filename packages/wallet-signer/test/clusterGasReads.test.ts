/**
 * Service-level read counts. The local RPC is a fake that answers eth_* only and records every call. Synthetic
 * fixtures only: no network, no real account. The cluster worker is attached the way start() attaches it.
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
const PASSWORD = 'cluster-gas-reads-service-password-123'
const FULL = '0x3635c9adc5dea00000' // 1000 CNET: no top-up for any wallet
const redeemAdmins = new Interface(['function redeemAdmins(address) view returns (bool)'])

type Call = { method: string; params: unknown[] }
type Internals = {
	clPool: unknown
	clCluster?: { addWallet(address: string): boolean; hasMember(address: string): boolean; status(): unknown }
	clWorker?: unknown
	createClCluster(pool: unknown): unknown
	dispatchClJobs(): void
	activeAddresses(array: string): string[]
	syncClWallets(): void
	requireUnlocked(): { pm: string }
	txm: { save(rec: unknown): void }
}

const grantIface = new Interface(['function addAdmin(address account)'])
/** A TxManager record for the PM's addAdmin(wallet) to the VDR, saved through the real save() path (synthetic; no chain). */
function grantRecord(pm: string, wallet: string, status: 'mined' | 'reverted') {
	const hash = '0x' + 'ab'.repeat(32)
	const at = '2026-12-06T00:00:00.000Z'
	return {
		id: `cluster-gas-reads-grant-${status}-${wallet.toLowerCase()}`, client: 'pm-grant-admin', array: 'PM', chainId: CHAIN, from: pm, to: CONTRACT,
		data: grantIface.encodeFunctionData('addAdmin', [wallet]), value: '0', nonce: 0, gasLimit: '150000', type: 2,
		hash, hashes: [hash], raw: '0x', status, resends: 0, createdAt: at, updatedAt: at, lastSentAt: 0,
		idempotencyKey: `pm-grant:${CHAIN}:${wallet.toLowerCase()}`,
	}
}

async function waitUntil(check: () => boolean, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms
	while (!check() && Date.now() < deadline) await sleep(25)
	return check()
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
			// admins(address) and other bool views: canonical true so replenish does not soft-wait forever.
			if (data.startsWith('0x') && data.length >= 10) return '0x' + '0'.repeat(63) + '1'
			return '0x' + '0'.repeat(64)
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

/** Builds an unlocked service whose cluster exists before unlock, as start() arranges, with three ACTIVE members: two redeemable, one not. */
async function fixture(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cluster-gas-reads-')))
	const uid = process.getuid!()
	const gid = process.getgid!()
	const calls: Call[] = []
	const phrase = newMnemonic()
	const hd = HdRoot.fromEntropy(mnemonicToEntropyBytes(phrase))
	const keyring = new Keyring()
	keyring.load(hd, null)
	const body = addArray(emptyRegistry(keyring.pmAddress, keyring.attestorAddress), hd, ARRAY, 3, [CHAIN])
	// Registry spelling (checksum) is kept for cluster membership; the RPC fake compares in lower case.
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
	const ledgerId = 'cd'.repeat(16)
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
	return { svc, internals, members, calls, redeemable }
}

/** Calls that touch one member: its balance reads, and its redeem-role reads. */
function touches(calls: Call[], wallet: string) {
	const lower = wallet.toLowerCase()
	const balance = calls.filter((c) => c.method === 'eth_getBalance' && String(c.params[0]).toLowerCase() === lower).length
	const role = calls.filter((c) => c.method === 'eth_call' && String((c.params[0] as { data?: string }).data ?? '').toLowerCase().endsWith(lower.slice(2))).length
	return { balance, role }
}

test('service: unlock reads each ACTIVE member once, and later dispatch ticks and keeper passes read no cluster balance', async (t) => {
	const f = await fixture(t)
	const [w1, w2, w3] = f.members as [string, string, string]
	assert.equal(f.internals.activeAddresses(ARRAY).length, 3)
	// Startup is an event: wait until the two redeemable members are admitted (each read once), with the worker ticking meanwhile.
	const deadline = Date.now() + 5_000
	while (!(f.internals.clCluster!.hasMember(w1) && f.internals.clCluster!.hasMember(w2)) && Date.now() < deadline) await sleep(25)
	assert.ok(f.internals.clCluster!.hasMember(w1) && f.internals.clCluster!.hasMember(w2), 'the redeemable members are admitted at unlock: ' + JSON.stringify(f.calls.map((c) => [c.method, c.params[0]]).slice(0, 40)) + ' status=' + JSON.stringify(f.internals.clCluster!.status()))
	assert.deepEqual([touches(f.calls, w1).balance, touches(f.calls, w2).balance], [1, 1], 'each admitted member is read exactly once at unlock')
	assert.equal(touches(f.calls, w3).balance, 0, 'a member without the redeem role is not balance-read at all')
	assert.equal(touches(f.calls, w3).role, 1, 'a member without the redeem role is checked once at unlock')
	const settle = Date.now() + 5_000
	// Admission also reads each member's admin fact without awaiting it. Wait until both admission role reads of each member have landed, so the baseline is complete.
	while (!([w1, w2].every((w) => touches(f.calls, w).role >= 2)) && Date.now() < settle) await sleep(25)
	assert.deepEqual([touches(f.calls, w1).role, touches(f.calls, w2).role], [2, 2], 'each admitted member has its two admission role reads: the redeem check and the admin fact')
	const before = [touches(f.calls, w1), touches(f.calls, w2), touches(f.calls, w3)]
	// Several dispatch ticks (500 ms worker) and a keeper pass, with no request and no completion event.
	await sleep(1_600)
	await f.svc.gasKeeper.runOnce()
	await sleep(200)
	await f.svc.gasKeeper.runOnce()
	const after = [touches(f.calls, w1), touches(f.calls, w2), touches(f.calls, w3)]
	assert.deepEqual(after, before, 'no cluster wallet balance or role read happens on ticks or keeper passes')
})

/**
 * Counts the timers that product code arms: a setTimeout or setInterval whose caller is compiled product code (dist/src). Timers armed by the test, by
 * the RPC client or by Node itself are not counted.
 */
/** The product's per-read timeout (clSignerPool rehydrateReadTimeoutMs default): one-shot, armed per read, cleared when the read settles. */
const READ_TIMEOUT_MS = 5_000

function countProductTimers() {
	const original = { setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval, clearTimeout: globalThis.clearTimeout }
	const readTimeouts = new Set<ReturnType<typeof setTimeout>>()
	const counter = {
		/** Timers from product code other than the one-shot read timeout, plus every setInterval. The budget is 0. */
		count: 0,
		/** One-shot 5 s read timeouts armed by clSignerPool that are neither cleared nor fired yet. The budget is 0 once reads settle. */
		pendingReadTimeouts(): number {
			return readTimeouts.size
		},
		restore() {
			globalThis.setTimeout = original.setTimeout
			globalThis.setInterval = original.setInterval
			globalThis.clearTimeout = original.clearTimeout
		},
	}
	// Called directly from the patched functions, so the caller sits at the same stack depth (index 3) in every case.
	const callerOf = (): string => (new Error().stack ?? '').split('\n')[3] ?? ''
	const fromProduct = (caller: string): boolean => {
		// ClReplenisher arms a deliberate 60s setTimeout chain (P1); exclude it from the cluster-path timer budget.
		return /\/dist\/src\//.test(caller) && !caller.includes('node_modules') && !caller.includes('clReplenisher')
	}
	globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
		const caller = callerOf()
		if (!fromProduct(caller)) return original.setTimeout(...args)
		const [callback, ms] = args
		if (args.length === 2 && ms === READ_TIMEOUT_MS && /clSignerPool/.test(caller)) {
			const handle: ReturnType<typeof setTimeout> = original.setTimeout(() => {
				readTimeouts.delete(handle)
				;(callback as () => void)()
			}, ms)
			readTimeouts.add(handle)
			return handle
		}
		counter.count++
		return original.setTimeout(...args)
	}) as unknown as typeof setTimeout
	globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
		if (fromProduct(callerOf())) counter.count++
		return original.setInterval(...args)
	}) as unknown as typeof setInterval
	globalThis.clearTimeout = ((handle?: Parameters<typeof clearTimeout>[0]) => {
		readTimeouts.delete(handle as ReturnType<typeof setTimeout>)
		return original.clearTimeout(handle)
	}) as unknown as typeof clearTimeout
	return counter
}

test('unlock, admission, a mined grant and a Gas check arm no timer from product code on the cluster path', async (t) => {
	const timers = countProductTimers()
	try {
		const f = await fixture(t)
		const [w1, w2, w3] = f.members as [string, string, string]
		const cluster = () => f.internals.clCluster!
		assert.ok(await waitUntil(() => cluster().hasMember(w1) && cluster().hasMember(w2), 5_000), 'unlock admits the redeemable members')
		const pm = f.internals.requireUnlocked().pm
		// The role is on chain before the grant is mined: a mined grant admits the wallet only when its redeem role reads true.
		f.redeemable.add(w3.toLowerCase())
		f.internals.txm.save(grantRecord(pm, w3, 'mined'))
		assert.ok(await waitUntil(() => cluster().hasMember(w3), 5_000), 'a mined grant admits its wallet')
		await f.svc.gasKeeper.holdClusterWallet(w1)
		// Only the one-shot 5 s read timeout may be armed here, and each must be cleared once its read settled: no interval, no other timer.
		assert.equal(timers.count, 0, 'the cluster path armed no timer from product code other than the one-shot 5 s read timeout')
		assert.equal(timers.pendingReadTimeouts(), 0, 'every 5 s read timeout armed on the cluster path was cleared when its read settled')
	} finally {
		timers.restore()
	}
})

test('service: a wallet is admitted when its PM grant is mined, never before, and never by a timer', async (t) => {
	const f = await fixture(t)
	const [w1, w2, w3] = f.members as [string, string, string]
	const cluster = () => f.internals.clCluster!
	assert.ok(await waitUntil(() => cluster().hasMember(w1) && cluster().hasMember(w2), 5_000), 'the redeemable members are admitted at unlock')
	assert.equal(cluster().hasMember(w3), false, 'a member without the redeem role is not admitted at unlock')
	// The role is on chain, but no grant is mined: worker ticks must not admit the wallet.
	f.redeemable.add(w3.toLowerCase())
	await sleep(1_600)
	assert.equal(cluster().hasMember(w3), false, 'no timer admits a wallet whose grant is not mined')
	// A reverted grant confirms nothing.
	const pm = f.internals.requireUnlocked().pm
	f.internals.txm.save(grantRecord(pm, w3, 'reverted'))
	await sleep(200)
	assert.equal(cluster().hasMember(w3), false, 'a reverted grant admits nothing')
	// The mined grant, saved through the real TxManager path, admits the wallet at once with one balance read.
	f.internals.txm.save(grantRecord(pm, w3, 'mined'))
	assert.ok(await waitUntil(() => cluster().hasMember(w3), 5_000), 'a mined grant admits its wallet')
	assert.equal(touches(f.calls, w3).balance, 1, 'the admitted wallet is balance-read once, through its admission read')
	assert.equal(touches(f.calls, w1).balance, 1, 'the wallet admitted at unlock is still read once only')
})
