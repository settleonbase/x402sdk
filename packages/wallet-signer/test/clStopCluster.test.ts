/**
 * Service-level coverage for the CL cluster under STOP. The local RPC is a fake that answers eth_* only.
 * The Claim STOP observation is a real file-based observation. The baseline tests use an active STOP projection;
 * a separate Linux-only test below drives the real service pool through the live challenge socket.
 * The cluster worker is attached the way start() attaches it, but the pool's own enrollment loop is not started.
 */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, chownSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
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

type LiveChallengeMode = 'good' | 'wrong' | 'silent'

// Linux-only fixture peer: it holds the writer lease and answers each real challenge with its current identity.
// In wrong/silent modes it authenticates the connecting peer but deliberately fails to return a valid challenge.
const LIVE_WRITER_PY = `import fcntl, json, os, socket, sys
lease, sock_path, generation, mode, marker = sys.argv[1:]
fd = os.open(lease, os.O_RDONLY)
fcntl.flock(fd, fcntl.LOCK_EX)
boot = open('/proc/sys/kernel/random/boot_id').read().strip()
stat = open('/proc/self/stat').read()
start = stat[stat.rindex(')') + 2:].split()[19]
st = os.stat(lease)
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(sock_path)
os.chmod(sock_path, 0o620)
srv.listen(8)
print(json.dumps({'pid':os.getpid(), 'uid':os.getuid(), 'bootId':boot, 'startTicks':start,
    'generation':generation, 'lockDev':st.st_dev, 'lockIno':st.st_ino, 'witnessDev':st.st_dev, 'witnessIno':st.st_ino}), flush=True)
while True:
    conn, _ = srv.accept()
    with open(marker, 'a') as f: f.write('x')
    data = b''
    while b'\\n' not in data and len(data) <= 2048:
        part = conn.recv(512)
        if not part: break
        data += part
    req = json.loads(data.split(b'\\n', 1)[0])
    if mode != 'silent':
        reply = {'v':1, 'nonce':req['nonce'] if mode == 'good' else 'wrong', 'pid':os.getpid(), 'uid':os.getuid(),
            'bootId':boot, 'startTicks':start, 'generation':generation, 'lockDev':st.st_dev, 'lockIno':st.st_ino,
            'witnessDev':st.st_dev, 'witnessIno':st.st_ino, 'live':True}
        conn.sendall((json.dumps(reply, separators=(',', ':')) + '\\n').encode())
    conn.close()
`

type LiveWriter = { child: ChildProcess; identity: { pid: number; uid: number; bootId: string; startTicks: string; generation: string; lockDev: number; lockIno: number; witnessDev: number; witnessIno: number } }

async function startLiveWriter(lease: string, socket: string, generation: string, mode: LiveChallengeMode, marker: string): Promise<LiveWriter> {
	const child = spawn('/usr/bin/python3', ['-I', '-S', '-c', LIVE_WRITER_PY, lease, socket, generation, mode, marker], {
		stdio: ['ignore', 'pipe', 'pipe'],
	})
	const identity = await new Promise<LiveWriter['identity']>((resolve, reject) => {
		let out = ''
		child.stdout!.on('data', (chunk: Buffer) => {
			out += chunk.toString('utf8')
			const line = out.split('\n')[0]
			if (line.startsWith('{')) {
				try { resolve(JSON.parse(line) as LiveWriter['identity']) } catch (error) { reject(error) }
			}
		})
		child.on('error', reject)
		child.on('exit', (code) => reject(new Error(`live writer exited before ready: ${code}`)))
	})
	return { child, identity }
}

// Canonical one-word boolean reads for the two role getters the pool uses (clSignerPool.ts role()/adminRole()); selectors come from the ABI.
const ROLE_ABI = new Interface(['function admins(address) view returns (bool)', 'function redeemAdmins(address) view returns (bool)'])
const ROLE_SELECTORS = [ROLE_ABI.getFunction('admins')!.selector, ROLE_ABI.getFunction('redeemAdmins')!.selector]

function answer(method: string, params: unknown[], roleRead: boolean | 'roles-true' = false): unknown {
	switch (method) {
		case 'eth_chainId':
			return '0x36ca6'
		case 'eth_blockNumber':
			return '0x10'
		case 'eth_gasPrice':
		case 'eth_maxPriorityFeePerGas':
			return '0x3b9aca00'
		case 'eth_getBalance':
			return '0x3635c9adc5dea00000'
		case 'eth_getTransactionCount':
			return '0x0'
		case 'eth_call': {
			if (roleRead === 'roles-true') {
				const data = String((params[0] as { data?: unknown } | undefined)?.data ?? '')
				return ROLE_SELECTORS.some((selector) => data.startsWith(selector)) ? '0x' + '0'.repeat(63) + '1' : '0x'
			}
			return roleRead ? '0x' + '0'.repeat(64) : '0x'
		}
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

async function startRpc(raws: string[], roleRead: boolean | 'roles-true' = false): Promise<{ url: string; close(): Promise<void> }> {
	const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = []
		req.on('data', (chunk: Buffer) => chunks.push(chunk))
		req.on('end', () => {
			const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params?: unknown[] }
			if (msg.method === 'eth_sendRawTransaction') raws.push(String(msg.params?.[0]))
			const body = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: answer(msg.method, msg.params ?? [], roleRead) })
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
async function fixture(t: TestContext, options: { liveChallenge?: LiveChallengeMode; growPool?: boolean; rolesTrue?: boolean } = {}) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'stop-cluster-')))
	const uid = process.getuid!()
	const gid = process.getgid!()
	const raws: string[] = []
	const rpc = await startRpc(raws, options.rolesTrue === true ? 'roles-true' : options.growPool === true)
	const obs = join(dir, 'cs')
	mkdirSync(obs, { mode: 0o700 })
	const challenge = join(obs, 'c.sock')
	const challengeMarker = join(obs, 'challenge-count')
	const lease = join(obs, 'lease')
	const projection = join(obs, 'stop.json')
	const listener: Server = createSocketServer()
	let svc: SignerService | undefined
	let writer: ChildProcess | undefined
	let worker: ReturnType<typeof setInterval> | undefined
	// One teardown: stop the worker and service first, let the timers settle, then remove the directory they write to.
	t.after(async () => {
		if (worker) clearInterval(worker)
		svc?.stop()
		writer?.kill('SIGKILL')
		await sleep(400)
		if (!options.liveChallenge) await new Promise<void>((done) => listener.close(() => done()))
		await rpc.close()
		rmSync(dir, { recursive: true, force: true })
	})
	writeFileSync(lease, '', { mode: 0o640 })
	chownSync(lease, uid, gid)
	chmodSync(lease, 0o640)
	chownSync(dir, uid, gid)
	chmodSync(dir, 0o700)
	chownSync(obs, uid, gid)
	chmodSync(obs, 0o2710)
	let liveIdentity: LiveWriter['identity'] | undefined
	if (options.liveChallenge) {
		const live = await startLiveWriter(lease, challenge, randomBytes(16).toString('hex'), options.liveChallenge, challengeMarker)
		writer = live.child
		liveIdentity = live.identity
	} else {
		await new Promise<void>((resolve) => listener.listen(challenge, () => resolve()))
		chmodSync(challenge, 0o620)
		chownSync(challenge, uid, gid)
	}
	writeFileSync(projection, options.liveChallenge
		? JSON.stringify({ version: 4, signerControl: { stop: false }, writer: liveIdentity }, null, 2) + '\n'
		: stopProjection(uid), { mode: 0o640 })
	chownSync(projection, uid, gid)
	chmodSync(projection, 0o640)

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
			client: CLIENT, keyArray: ARRAY, contract: CONTRACT, minWallets: options.growPool ? 3 : 2, maxWallets: options.growPool ? 3 : 2, growAtPending: 2,
			minGasBalanceWei: '1', maxGrantGasPriceWei: '20000000',
		},
		claimStopObservation: {
			client: CLIENT, array: ARRAY, chainId: CHAIN, projectionFile: projection, writerLeaseFile: lease,
			challengeSocket: challenge, expectedUid: uid, expectedGid: gid,
		},
	}))
	// Stands in for the guarded CL ingress: only isListening() is consulted by the worker. setListening is a no-op so that
	// the service's own setClListenersReady() (the normal readiness entry) can run against this stand-in; isListening stays true.
	const ingress = { isListening: () => true, setListening: () => undefined } as unknown as GuardedClIngress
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
	return { svc, internals, wallets, raws, challengeMarker, setFence: (phase: 'open' | 'acquired') => writeFence(phase, generation) }
}

test('a request queued while the CL scope is stopped is not leased, and resumes after STOP with no new event', {
	// Claim STOP must be legitimately clear here (live writer, stop:false); that identity check exists only on Linux.
	skip: process.platform !== 'linux' || typeof process.getuid !== 'function' || typeof process.getgid !== 'function',
}, async (t) => {
	const { svc, internals, wallets, setFence } = await fixture(t, { liveChallenge: 'good', rolesTrue: true })
	// Synthetic readiness for this case only, through the normal entries: the role facts are real reads answered with canonical booleans by the RPC stand-in (rolesTrue), the Gas fact is recorded as the keeper does, and the
	// service's own listener-ready switch. canTakeClLease() needs clListenersReady() and usableCount() >= 2; nothing is faked past them.
	const pool = internals.clPool as { isRedeemAdmin(wallet: string): Promise<boolean>; readAdmin(wallet: string): Promise<boolean>; noteBalance(wallet: string, balance: bigint): void }
	for (const wallet of wallets) {
		await pool.isRedeemAdmin(wallet)
		await pool.readAdmin(wallet)
		pool.noteBalance(wallet, 2n)
	}
	svc.setClListenersReady(true)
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

test('the real SignerService CL pool gates enrollment on a live Claim STOP challenge', {
	skip: process.platform !== 'linux' || typeof process.getuid !== 'function' || typeof process.getgid !== 'function',
}, async (t) => {
	for (const mode of ['wrong', 'silent'] as const) {
		const { internals, wallets, challengeMarker } = await fixture(t, { liveChallenge: mode, growPool: true })
		const writes: unknown[] = []
		const sends: unknown[] = []
		let checkEnrollmentCalls = 0
		const pool = internals.clPool as {
			advanceReplenish(): Promise<unknown>
			factsPending(): boolean
			isRedeemAdmin(wallet: string): Promise<boolean>
			readAdmin(wallet: string): Promise<boolean>
			noteBalance(wallet: string, balance: bigint): void
			deps: {
				checkEnrollment(): Promise<void>
				grantAdmin: (...args: unknown[]) => Promise<unknown>
				sendGrant: (...args: unknown[]) => Promise<unknown>
				reserve: (...args: unknown[]) => Promise<unknown>
			}
		}
		for (const wallet of wallets) {
			await pool.isRedeemAdmin(wallet)
			await pool.readAdmin(wallet)
			pool.noteBalance(wallet, 2n)
		}
		assert.equal(pool.factsPending(), false, `${mode}: the fixture must provide all existing-wallet facts before replenish`)
		const checkEnrollment = pool.deps.checkEnrollment.bind(pool.deps)
		pool.deps.checkEnrollment = async () => {
			checkEnrollmentCalls++
			await checkEnrollment()
		}
		pool.deps.grantAdmin = async () => { writes.push('grantAdmin'); return { hash: null, status: 'simulated' } }
		pool.deps.sendGrant = async () => { sends.push('sendGrant'); return {} }
		pool.deps.reserve = async () => { writes.push('reserve'); return { child: 0, address: '0x0000000000000000000000000000000000000001', requestId: 'simulated' } }
		await assert.rejects(pool.advanceReplenish(), /Claim STOP state unavailable/)
		assert.ok(checkEnrollmentCalls > 0, `${mode}: the live challenge must be checked at the enrollment gate`)
		assert.deepEqual(writes, [], `${mode}: failed challenge must not write enrollment state`)
		assert.deepEqual(sends, [], `${mode}: failed challenge must not send a simulated grant`)
		assert.ok(readFileSync(challengeMarker, 'utf8').length > 0, `${mode}: the live challenge peer was reached after projection, lock, and UID checks`)
	}

	const { internals, wallets, challengeMarker } = await fixture(t, { liveChallenge: 'good', growPool: true })
	const sends: unknown[] = []
	const writes: unknown[] = []
	let checkEnrollmentCalls = 0
	const pool = internals.clPool as {
		advanceReplenish(): Promise<unknown>
		factsPending(): boolean
		isRedeemAdmin(wallet: string): Promise<boolean>
		readAdmin(wallet: string): Promise<boolean>
		noteBalance(wallet: string, balance: bigint): void
		deps: {
			checkEnrollment(): Promise<void>
			grantAdmin: (...args: unknown[]) => Promise<unknown>
			sendGrant: (...args: unknown[]) => Promise<unknown>
			reserve: (...args: unknown[]) => Promise<unknown>
		}
	}
	for (const wallet of wallets) {
		await pool.isRedeemAdmin(wallet)
		await pool.readAdmin(wallet)
		pool.noteBalance(wallet, 2n)
	}
	assert.equal(pool.factsPending(), false, 'good: the fixture must provide all existing-wallet facts before replenish')
	const checkEnrollment = pool.deps.checkEnrollment.bind(pool.deps)
	pool.deps.checkEnrollment = async () => {
		checkEnrollmentCalls++
		await checkEnrollment()
	}
	pool.deps.grantAdmin = async () => { writes.push('grantAdmin'); return { hash: null, status: 'simulated' } }
	pool.deps.sendGrant = async () => { sends.push('sendGrant'); return {} }
	pool.deps.reserve = async () => { writes.push('reserve'); return { child: 0, address: '0x0000000000000000000000000000000000000001', requestId: 'simulated' } }
	await assert.doesNotReject(pool.advanceReplenish())
	assert.ok(checkEnrollmentCalls > 0, 'good: the live challenge gate must be checked')
	assert.deepEqual(writes, ['grantAdmin'], 'a matching live challenge passes the service-pool gate and reaches the simulated write seam')
	assert.deepEqual(sends, [], 'the regression does not perform or simulate a transaction send')
	assert.ok(readFileSync(challengeMarker, 'utf8').length > 0, 'the matching live challenge peer was reached')
})
