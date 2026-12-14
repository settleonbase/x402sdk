/**
 * Service-level coverage for cl-withdraw-v1 intake. The local RPC answers eth_* only, and every broadcast is recorded. Every keyring
 * signature goes through Keyring.prototype.signDigest, so a counter on that method is the signing count. The CL STOP observation is the real one
 * where a test says so. Positive tests replace only the instance's openClStop with an open lease, because the real observation needs a live
 * challenge reporter (Linux only). The transaction manager is real in every test.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createSocketServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test, type TestContext } from 'node:test'
import { Interface, Transaction, keccak256 } from 'ethers'
import { initializeClAdmission } from '../src/clAdmission'
import { clWithdrawKey, clWithdrawStopIdentity, CL_WITHDRAW_PENDING_MAX, CL_WITHDRAW_REFUSAL_MAX, CL_WITHDRAW_VERSION, type ClWithdrawRow } from '../src/clWithdrawAdmission'
import type { GuardedClIngress, VerifiedClRequest } from '../src/clPaymentIngress'
import { loadConfig } from '../src/config'
import { ErrorCode, SignerError } from '../src/errors'
import { HdRoot, mnemonicToEntropyBytes, newMnemonic } from '../src/hd'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, saveRegistry, signRegistry } from '../src/registry'
import { SignerService } from '../src/service'
import { createVaultJson } from '../src/vault'
import type { ScopeWork } from '../src/clScopeStop'

const CLIENT = 'vdr-payout'
// The configuration check requires the durable CL scope names (CL_SCOPE), as the stop-cluster fixture uses.
const ARRAY = 'beamio_vdr_payout'
const CHAIN = 224422
const CONTRACT = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const POOL = '0x32bE583C8e778FFfC5107BF34820c2B225336201'
const PROJECT = '0x12621b7b90d2a8b1911eEA9B1755C78D7D213464'
const OUTSIDE = '0x000000000000000000000000000000000000dead'
const PASSWORD = 'withdraw-intake-service-password-123'
const batch = new Interface(['function withdrawNativeBatch(address[] recipients,uint256[] amounts)'])
const poolRoles = new Interface(['function admins(address) view returns (bool)','function redeemAdmins(address) view returns (bool)'])
const AUTH = {} as VerifiedClRequest
const WORK = {} as ScopeWork

type Lease = { occupy(): void }
type Cluster = {
	addWallet(address: string): boolean
	run<T>(key: string, run: (wallet: string, lease: Lease) => Promise<T>, accepts?: (wallet: string) => boolean): Promise<T>
	pendingRequests(): number
}
type Internals = {
	clPool: unknown
	clCluster?: Cluster
	clWorker?: unknown
	clWithdrawPending: number
	createClCluster(pool: unknown): Cluster
	dispatchClJobs(): void
	activeAddresses(array: string): string[]
	openClStop(request: unknown, forSigning?: boolean): { recheck(): Promise<void>; close(): void }
	txm: { send(request: unknown): Promise<unknown> }
	// The refusal map and the queue of accepted keys, read or seeded by the refusal tests.
	clWithdrawRefusals: Map<string, { code: number; reason: string }>
	clWithdrawQueued: Map<string, { fingerprint: string; phase: string }>
	noteWithdrawRefusal(client: string, paymentKey: string, error: unknown): void
}

function answer(method: string, params: unknown[]): unknown {
	switch (method) {
		// Chain 224422 is 0x36ca6. The checkChain path reads this value.
		case 'eth_chainId':
			return '0x36ca6'
		case 'eth_blockNumber':
			return '0x10'
		case 'eth_gasPrice':
		case 'eth_maxPriorityFeePerGas':
			return '0x989680' // 0.01 Gwei, under the 0.03 Gwei batch fee ceiling. Was 1 Gwei (0x3b9aca00).
		case 'eth_getBalance':
			return '0x3635c9adc5dea00000'
		case 'eth_getTransactionCount':
			return '0x0'
		case 'eth_call': {
			const data = String((params[0] as {data?:string}).data ?? '')
			if (data.slice(0,10) === poolRoles.getFunction('admins')!.selector || data.slice(0,10) === poolRoles.getFunction('redeemAdmins')!.selector) {
				return `0x${'0'.repeat(63)}1`
			}
			return '0x'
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

/** The canonical batch rule. `maxItems` bounds both arrays; the default 50 is the policy bound (the withdrawMaxItems tests use a smaller one). */
const batchRule = (maxItems = 50) => ({
	to: CONTRACT,
	selectors: ['withdrawNativeBatch(address[],uint256[])'],
	maxValueWei: '0',
	maxGas: 1000000,
	args: { '0': { minItems: 1, maxItems }, '1': { minItems: 1, maxItems } },
	equalArrays: [0, 1],
})
const singleRule = { to: CONTRACT, selectors: ['withdrawNative(address,uint256)'], maxValueWei: '0', maxGas: 200000, args: { '0': { in: [POOL, PROJECT] } } }

/** The final intake pins the identity of the first commit lock it sees for the life of the process, so every fixture of this file shares one
 * observation directory and its one lock file (replacing it mid-run is refused by design). The other files of the directory are rebuilt per fixture. */
let sharedObs: string | undefined
function sharedObservationDir(): string {
	if (!sharedObs) sharedObs = join(realpathSync(mkdtempSync(join(tmpdir(), 'withdraw-obs-'))), 'cs')
	if (!existsSync(sharedObs)) mkdirSync(sharedObs, { mode: 0o700 })
	for (const name of readdirSync(sharedObs)) if (name !== 'stop.json.commit.lock') rmSync(join(sharedObs, name), { force: true })
	return sharedObs
}
after(() => { if (sharedObs) rmSync(join(sharedObs, '..'), { recursive: true, force: true }) })

/** The gas keeper timer stays off (config.gasKeeper.enabled false); the cluster switch is the topUp option. `price` is the chain 224422 fee ceiling of the grant; null omits it. */
type Opts = { wallets?: boolean; mixed?: boolean; stop?: boolean; withdrawBatch?: boolean; maxItems?: number; price?: number | null; topUp?: boolean }

/** An unlocked service with the CL cluster attached and the CL STOP fence open. Wallets join the cluster only when `wallets` is true. */
async function fixture(t: TestContext, opts: Opts = {}) {
	const { wallets = true, mixed = false, stop = true, withdrawBatch = true, maxItems = 50, price = 0.03, topUp = true } = opts
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'withdraw-intake-')))
	const uid = process.getuid!()
	const gid = process.getgid!()
	const raws: string[] = []
	const rpc = await startRpc(raws)
	const obs = sharedObservationDir()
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
	writeFileSync(projection, stopProjection(uid, stop), { mode: 0o640 })
	// The final intake holds the shared commit lock: the file sits next to the projection, 0640, owned by the expected uid and gid, one link.
	const commitLock = projection + '.commit.lock'
	if (!existsSync(commitLock)) writeFileSync(commitLock, '', { mode: 0o640 })
	for (const file of [challenge, lease, projection, commitLock]) {
		chownSync(file, uid, gid)
		if (file !== challenge) chmodSync(file, 0o640)
	}
	// macOS has no util-linux flock. Only the /usr/bin/flock command is replaced, by a shared non-blocking kernel flock on the inherited fd 3;
	// every other child process runs as it is. Linux runs the real command.
	if (process.platform === 'darwin') {
		const cp = require('node:child_process') as typeof import('node:child_process')
		const run = cp.spawnSync
		t.mock.method(cp, 'spawnSync', (exe: string, args: string[], opts: any) => {
			if (exe !== '/usr/bin/flock') return (run as any)(exe, args, opts)
			assert.deepEqual(args, ['-s', '-n', '3'])
			return run('/usr/bin/python3', ['-I', '-S', '-c', 'import fcntl; fcntl.flock(3,fcntl.LOCK_SH|fcntl.LOCK_NB)'], opts)
		})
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
	const rules = mixed ? [batchRule(maxItems), singleRule] : [batchRule(maxItems)]
	writeFileSync(join(dir, 'policy.json'), JSON.stringify({
		version: 1,
		clients: { [CLIENT]: { arrays: { [ARRAY]: { chains: [CHAIN], maxInflightPerKey: 8, allow: rules, maxGasPriceGwei: price === null ? undefined : { [String(CHAIN)]: price } } } } },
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
		clWithdrawBatch: withdrawBatch,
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
	const ingress = { isListening: () => true, setListening: () => {} } as unknown as GuardedClIngress
	svc = new SignerService(loadConfig(join(dir, 'config.json')), undefined, ingress)
	await svc.unlock(PASSWORD)
	// Both CL listeners are reported healthy, as the server does once they are bound: capacity and lease checks require it.
	svc.setClListenersReady(true)
	// darwin has no /usr/bin/flock, so the fence is written with the same durable format the product writes (0600 temp file, then rename).
	const generation = randomUUID()
	const writeFence = (phase: 'open' | 'acquired') => {
		const temp = join(dir, 'cl-scope-stop', `state-${randomUUID()}.tmp`)
		writeFileSync(temp, JSON.stringify({ generation, phase }), { mode: 0o600 })
		renameSync(temp, join(dir, 'cl-scope-stop', 'state.json'))
	}
	writeFence('open')
	// Final intake binds the request to the open fence generation; the verified request carries the generation the fence was opened with.
	Object.assign(AUTH, { generation })
	const internals = svc as unknown as Internals & { clReplenisher?: { inFlight?: boolean; stop?(): void } }
	const members = internals.activeAddresses(ARRAY)
	assert.equal(members.length, 2)
	const pool = internals.clPool as unknown as {readAdmin(address:string):Promise<boolean>;noteBalance(address:string,balance:bigint):void;hasInFlightHydration():boolean;noteFacts(address:string,facts:{redeemAdmin?:boolean}):void}
	if (!wallets) {
		internals.clReplenisher?.stop?.()
		await waitUntil(() => !internals.clReplenisher?.inFlight && !pool.hasInFlightHydration(), 5000)
	}
	for (const member of members) {
		await pool.readAdmin(member)
		// A usable wallet needs the redeem role fact too. The replenisher that reads it is stopped here, so it is recorded the way the mock chain answers it (true).
		pool.noteFacts(member, { redeemAdmin: true })
		pool.noteBalance(member,100n)
	}
	internals.clCluster = internals.createClCluster(internals.clPool)
	if (wallets) for (const member of members) internals.clCluster.addWallet(member)
	worker = setInterval(() => internals.dispatchClJobs(), 500)
	worker.unref()
	internals.clWorker = worker
	return { svc, internals, members, raws, signatures: countSignatures(t) }
}

/** Replaces only the STOP observation of this instance with an open lease. Positive tests use it; refusal tests keep the real one. */
function openStopForTest(internals: Internals): void {
	internals.openClStop = () => ({ recheck: async () => {}, close: () => {} })
}

/** Replaces the transaction manager's send with a recorder: the request is recorded, and nothing is signed or broadcast. darwin needs this (no flock). */
function recordSends(internals: Internals): unknown[] {
	const sends: unknown[] = []
	internals.txm.send = async (request: unknown) => {
		sends.push(request)
		return {}
	}
	return sends
}

function rowAt(i: number): ClWithdrawRow {
	return { blockNumber: 500, withdrawalIndex: i, to: i % 2 === 0 ? POOL : PROJECT, amountWei: BigInt(i + 1) }
}

/** A request body the way the daemon builds it. Overrides replace or add fields. */
function requestFor(rows: readonly ClWithdrawRow[], overrides: Record<string, unknown> = {}, recipients?: readonly string[], amounts?: readonly bigint[]) {
	const data = batch.encodeFunctionData('withdrawNativeBatch', [recipients ?? rows.map((row) => row.to), amounts ?? rows.map((row) => row.amountWei)])
	return {
		admissionVersion: CL_WITHDRAW_VERSION, keyArray: ARRAY, chainId: CHAIN, to: CONTRACT, data, value: '0',
		idempotencyKey: clWithdrawKey(CHAIN, CONTRACT, rows),
		clWithdrawRows: rows.map((row) => ({ blockNumber: row.blockNumber, withdrawalIndex: row.withdrawalIndex, to: row.to, amountWei: row.amountWei.toString() })),
		...overrides,
	}
}

function refusal(code: number) {
	return (error: unknown) => error instanceof SignerError && error.code === code
}

test('an accepted batch is queued, leased to one cluster wallet, and handed to the transaction manager once in canonical form', async (t) => {
	const { svc, internals, members } = await fixture(t)
	openStopForTest(internals)
	const sends = recordSends(internals)
	const request = requestFor([rowAt(1), rowAt(2)])
	const result = await svc.acceptClPayment(CLIENT, request as never, AUTH, WORK)
	assert.deepEqual(result, { admissionVersion: CL_WITHDRAW_VERSION, paymentKey: request.idempotencyKey, requestFingerprint: result.requestFingerprint, status: 'ACCEPTED' })
	await waitUntil(() => sends.length >= 1, 5000)
	await sleep(200)
	assert.equal(sends.length, 1, 'exactly one hand-off to the transaction manager')
	const sent = sends[0] as { to: string; data: string; value: bigint; idempotencyKey: string; candidates: string[]; method: string; clReservation?: unknown }
	assert.equal(sent.to, CONTRACT)
	assert.equal(sent.data.toLowerCase(), request.data.toLowerCase(), 'the calldata is the canonical batch')
	assert.equal(sent.value, 0n)
	assert.equal(sent.idempotencyKey, request.idempotencyKey, 'the business key is the transaction key')
	assert.equal(sent.method, 'withdrawNativeBatch(address[],uint256[])')
	assert.equal(sent.clReservation, undefined, 'a batch is not a settlement child')
	assert.equal(sent.candidates.length, 1)
	assert.ok(members.map((m) => m.toLowerCase()).includes(sent.candidates[0]!.toLowerCase()), 'the wallet is a cluster member, never the PM')
	assert.equal(internals.clWithdrawPending, 0)
})

// Linux only: the real transaction manager needs /usr/bin/flock for the scope fence, which darwin lacks. Evidence stays pending on a Linux host.
test('on Linux the real transaction manager signs once and broadcasts the canonical batch once',
	{ skip: process.platform === 'linux' ? false : 'needs /usr/bin/flock; pending Linux evidence' }, async (t) => {
	const { svc, internals, members, raws, signatures } = await fixture(t)
	openStopForTest(internals)
	const request = requestFor([rowAt(1), rowAt(2)])
	await svc.acceptClPayment(CLIENT, request as never, AUTH, WORK)
	await waitUntil(() => raws.length >= 1, 5000)
	await sleep(200)
	assert.equal(raws.length, 1, 'exactly one broadcast')
	assert.equal(signatures.count, 1, 'exactly one keyring signature')
	const tx = Transaction.from(raws[0]!)
	assert.equal(tx.to?.toLowerCase(), CONTRACT.toLowerCase())
	assert.equal(tx.data.toLowerCase(), request.data.toLowerCase(), 'the broadcast calldata is the canonical batch')
	assert.ok(members.map((m) => m.toLowerCase()).includes(tx.from!.toLowerCase()), 'the signer is a cluster member, never the PM')
	assert.equal(internals.clWithdrawPending, 0)
})

test('a duplicate of a queued key is answered ACCEPTED and is not queued or handed over twice', async (t) => {
	const { svc, internals, members } = await fixture(t, { wallets: false })
	openStopForTest(internals)
	const sends = recordSends(internals)
	const request = requestFor([rowAt(3), rowAt(4)])
	await svc.acceptClPayment(CLIENT, request as never, AUTH, WORK)
	assert.equal(internals.clWithdrawPending, 1)
	const again = await svc.acceptClPayment(CLIENT, request as never, AUTH, WORK)
	assert.equal(again.status, 'ACCEPTED')
	assert.equal(internals.clWithdrawPending, 1, 'the duplicate is not a second waiting request')
	assert.equal(internals.clCluster!.pendingRequests(), 1)
	await sleep(200)
	assert.equal(sends.length, 0, 'nothing is handed over while no wallet is in the cluster')
	for (const member of members) internals.clCluster!.addWallet(member)
	await waitUntil(() => sends.length >= 1, 5000)
	await sleep(300)
	assert.equal(sends.length, 1, 'one hand-off for the key')
})

test('a price wait returns the request to the head and it counts as waiting again until it is handed over', async (t) => {
	const { svc, internals, members } = await fixture(t)
	openStopForTest(internals)
	const sends: unknown[] = []
	let refuseOnce = true
	internals.txm.send = async (request: unknown) => {
		sends.push(request)
		if (refuseOnce) {
			refuseOnce = false
			// A price wait before signing: the cluster returns the wallet at once and runs the request again after a jittered backoff.
			throw new SignerError(ErrorCode.GAS_PRICE_TOO_HIGH, 'gas price above the cap')
		}
		return {}
	}
	await svc.acceptClPayment(CLIENT, requestFor([rowAt(70), rowAt(71)]) as never, AUTH, WORK)
	await waitUntil(() => sends.length === 1, 5000)
	await sleep(50)
	assert.equal(internals.clWithdrawPending, 1, 'the price-waited request is waiting again')
	await waitUntil(() => sends.length === 2, 5000)
	await sleep(50)
	assert.equal(internals.clWithdrawPending, 0, 'the handed-over request is no longer waiting')
	assert.equal(members.length, 2)
})

test('waiting requests above the limit are refused with QUEUE_FULL and nothing is signed', async (t) => {
	const { svc, internals, raws, signatures } = await fixture(t, { wallets: false })
	openStopForTest(internals)
	for (let i = 0; i < CL_WITHDRAW_PENDING_MAX; i++) {
		await svc.acceptClPayment(CLIENT, requestFor([rowAt(10 + i)]) as never, AUTH, WORK)
	}
	assert.equal(internals.clWithdrawPending, CL_WITHDRAW_PENDING_MAX)
	await assert.rejects(svc.acceptClPayment(CLIENT, requestFor([rowAt(10 + CL_WITHDRAW_PENDING_MAX)]) as never, AUTH, WORK), refusal(ErrorCode.QUEUE_FULL))
	assert.equal(internals.clWithdrawPending, CL_WITHDRAW_PENDING_MAX, 'the refused request is not counted')
	assert.equal(raws.length, 0)
	assert.equal(signatures.count, 0, 'no keyring signature for a queue-full refusal')
})

test('a recipient outside the old reviewed set is accepted and handed over once (the signer checks no recipient set)', async (t) => {
	const { svc, internals, raws, signatures } = await fixture(t)
	openStopForTest(internals)
	const rows = [rowAt(20), rowAt(21)]
	const request = requestFor([{ ...rows[0]!, to: OUTSIDE }, rows[1]!])
	const sends = recordSends(internals)
	const result = await svc.acceptClPayment(CLIENT, request as never, AUTH, WORK)
	assert.equal((result as { status?: unknown }).status, 'ACCEPTED')
	await waitUntil(() => sends.length >= 1, 5000)
	assert.equal(sends.length, 1, 'exactly one hand-off to the transaction manager')
	assert.equal(signatures.count, 0, 'keyring signature count stays 0')
	assert.equal(raws.length, 0)
	assert.equal(internals.clWithdrawPending, 0)
})

test('an array whose length differs from its rows is refused before any signature', async (t) => {
	const { svc, internals, raws, signatures } = await fixture(t)
	openStopForTest(internals)
	const rows = [rowAt(30), rowAt(31)]
	await assert.rejects(svc.acceptClPayment(CLIENT, requestFor(rows, {}, [POOL], [rows[0]!.amountWei]) as never, AUTH, WORK), refusal(ErrorCode.INVALID_PARAMS))
	assert.equal(signatures.count, 0, 'keyring signature count stays 0')
	assert.equal(raws.length, 0)
	assert.equal(internals.clWithdrawPending, 0)
})

test('a route with a single-recipient withdrawNative rule beside the batch rule is refused before any signature', async (t) => {
	const { svc, internals, raws, signatures } = await fixture(t, { mixed: true })
	openStopForTest(internals)
	await assert.rejects(svc.acceptClPayment(CLIENT, requestFor([rowAt(40)]) as never, AUTH, WORK), refusal(ErrorCode.POLICY_DENIED))
	assert.equal(signatures.count, 0, 'keyring signature count stays 0')
	assert.equal(raws.length, 0)
	assert.equal(internals.clWithdrawPending, 0)
})

/** The real CL STOP observation reads the Linux fence and the challenge socket, so the tests that open it run on Linux. darwin keeps the mapping and the gates. */
const linuxOnly = process.platform === 'linux' ? {} : { skip: 'the real CL STOP observation needs Linux (fence and challenge socket)' }

/** A batch withdraw request in the shape acceptClWithdraw hands to openClStop: the business key and the calldata on the configured route. */
const withdrawRequest = () => ({
	client: CLIENT, array: ARRAY, chainId: CHAIN, to: CONTRACT,
	idempotencyKey: 'vdr-withdraw:0x' + '33'.repeat(32),
	data: batch.encodeFunctionData('withdrawNativeBatch', [[POOL], [1n]]),
})

test('while the CL STOP observation reports STOP, a batch is refused at intake and nothing is queued', linuxOnly, async (t) => {
	const { svc, internals, raws, signatures } = await fixture(t, { stop: true })
	await assert.rejects(svc.acceptClPayment(CLIENT, requestFor([rowAt(50)]) as never, AUTH, WORK), (error: unknown) => {
		// Tightened from /STOP/, which the former binding-unknown refusal also satisfied. The reason is the STOP observation's.
		assert.match((error as Error).message, /Claim STOP is active/)
		assert.equal((error as { data?: { reason?: unknown } }).data?.reason, 'stop')
		return true
	})
	assert.equal(internals.clWithdrawPending, 0)
	assert.equal(internals.clCluster!.pendingRequests(), 0)
	assert.equal(signatures.count, 0)
	assert.equal(raws.length, 0)
})

// The withdraw key has no identity of its own on the pool observation; the batch call maps to the pool STOP identity.
test('the batch withdraw maps to the pool STOP identity; every other request keeps its own identity', () => {
	const pool = { client: CLIENT, keyArray: ARRAY, contract: CONTRACT }
	const request = withdrawRequest()
	assert.deepEqual(clWithdrawStopIdentity(request, pool), { client: CLIENT, array: ARRAY, chainId: CHAIN, idempotencyKey: 'vdr-settle:cl-pool-stop-check' })
	const single = new Interface(['function withdrawNative(address,uint256)']).encodeFunctionData('withdrawNative', [POOL, 1n])
	assert.equal(clWithdrawStopIdentity({ ...request, idempotencyKey: 'vdr-settle:0x' + '33'.repeat(32) }, pool), undefined, 'a settle key is not mapped')
	assert.equal(clWithdrawStopIdentity({ ...request, data: single }, pool), undefined, 'a non-batch call is not mapped')
	assert.equal(clWithdrawStopIdentity({ ...request, to: OUTSIDE }, pool), undefined, 'a target other than the configured VDR is not mapped')
	assert.equal(clWithdrawStopIdentity({ ...request, array: 'other_array' }, pool), undefined, 'another array is not mapped')
	assert.equal(clWithdrawStopIdentity({ ...request, client: 'other-client' }, pool), undefined, 'another client is not mapped')
	assert.equal(clWithdrawStopIdentity({ ...request, chainId: 1 }, pool), undefined, 'another chain is not mapped')
})

test('the withdraw key no longer fails on the binding; only the observation itself can refuse it', async (t) => {
	const { internals } = await fixture(t, { stop: false })
	assert.throws(() => internals.openClStop(withdrawRequest(), false).close(), (error: unknown) =>
		error instanceof SignerError && error.code === ErrorCode.POLICY_DENIED && error.message === 'Claim STOP state unavailable')
})

test('on the open projection the batch withdraw key opens the real CL STOP observation (Linux)', linuxOnly, async (t) => {
	const { internals } = await fixture(t, { stop: false })
	openStopForTest(internals)
	const lease = internals.openClStop(withdrawRequest(), false)
	await lease.recheck()
	lease.close()
})

test('on the STOP projection the batch withdraw key is refused by the real CL STOP observation (Linux)', linuxOnly, async (t) => {
	const { internals } = await fixture(t, { stop: true })
	assert.throws(() => internals.openClStop(withdrawRequest(), false), (error: unknown) => /Claim STOP is active/.test((error as Error).message))
})

// With clSignerPool.clusterTopUp off, no cluster wallet is leased and no withdraw is admitted.
test('with the cluster top-up switch off a withdraw is refused at intake as POLICY_DENIED with reason policy, and nothing is queued or signed', async (t) => {
	const { svc, internals, raws, signatures } = await fixture(t, { topUp: false })
	openStopForTest(internals)
	await assert.rejects(svc.acceptClPayment(CLIENT, requestFor([rowAt(90)]) as never, AUTH, WORK), reasonOf(ErrorCode.POLICY_DENIED, 'policy'))
	assert.equal(internals.clWithdrawPending, 0)
	assert.equal(internals.clCluster!.pendingRequests(), 0)
	assert.equal(signatures.count, 0)
	assert.equal(raws.length, 0)
	assert.ok((svc.clReadinessStatus() as { reasons: string[] }).reasons.includes('cluster-topup-disabled'), 'the readiness reason is the switch')
})

test('with the cluster top-up switch off no cluster wallet is leased, so a queued job waits', async (t) => {
	const { internals } = await fixture(t, { topUp: false })
	let leased = false
	void internals.clCluster!.run('withdraw-intake-probe-off', async () => { leased = true })
	await sleep(300)
	assert.equal(leased, false)
})

test('control: with the cluster top-up switch on the same cluster probe is leased', async (t) => {
	const { internals } = await fixture(t)
	// The lease probe reads the real STOP observation, which needs Linux; the switch under test is not the STOP, so it is open here.
	openStopForTest(internals)
	let leased = false
	void internals.clCluster!.run('withdraw-intake-probe-on', async () => { leased = true })
	await waitUntil(() => leased, 5000)
})

// The gate is the switch, not config.gasKeeper.enabled. With the gas keeper disabled (no timer loop) and the switch on, the cluster leases.
test('with the gas keeper disabled and the cluster top-up switch on, the cluster still leases (the two switches are independent)', async (t) => {
	const { internals } = await fixture(t, { topUp: true })
	openStopForTest(internals)
	let leased = false
	void internals.clCluster!.run('withdraw-intake-probe-independent', async () => { leased = true })
	await waitUntil(() => leased, 5000)
})

// The canonical batch rule needs the 0.03 Gwei fee ceiling on chain 224422, or batch is not canonical.
test('without a fee ceiling on chain 224422 the batch rule is not canonical: withdraw is refused as policy and readiness says so', async (t) => {
	const { svc, internals, raws, signatures } = await fixture(t, { price: null })
	openStopForTest(internals)
	await assert.rejects(svc.acceptClPayment(CLIENT, requestFor([rowAt(91)]) as never, AUTH, WORK), reasonOf(ErrorCode.POLICY_DENIED, 'policy'))
	assert.equal(internals.clWithdrawPending, 0)
	assert.equal(signatures.count, 0)
	assert.equal(raws.length, 0)
	const readiness = svc.clReadinessStatus() as { withdrawReady: boolean; withdrawMaxItems: number; reasons: string[] }
	assert.equal(readiness.withdrawReady, false)
	assert.equal(readiness.withdrawMaxItems, 0)
	assert.ok(readiness.reasons.includes('batch-policy-not-canonical'))
})

test('a fee ceiling above 0.03 Gwei, or of zero, does not make the batch rule canonical', async (t) => {
	for (const price of [0.031, 0]) {
		const { svc, internals, signatures } = await fixture(t, { price })
		openStopForTest(internals)
		await assert.rejects(svc.acceptClPayment(CLIENT, requestFor([rowAt(92)]) as never, AUTH, WORK), reasonOf(ErrorCode.POLICY_DENIED, 'policy'), `fee ceiling ${price}`)
		assert.equal(signatures.count, 0, `fee ceiling ${price}: nothing is signed`)
		assert.equal((svc.clReadinessStatus() as { withdrawMaxItems: number }).withdrawMaxItems, 0, `fee ceiling ${price}`)
	}
})

test('an intake whose STOP recheck reports STOP is refused, so the recheck is consulted at intake and nothing is queued', async (t) => {
	// The real open path refuses first when the projection says STOP. This replaces only the lease's recheck, so the intake check itself is isolated.
	const { svc, internals, raws, signatures } = await fixture(t, { stop: false })
	let rechecks = 0
	internals.openClStop = () => ({
		recheck: async () => { rechecks++; throw new Error('Claim STOP is active') },
		close: () => {},
	})
	await assert.rejects(svc.acceptClPayment(CLIENT, requestFor([rowAt(80)]) as never, AUTH, WORK), /Claim STOP is active/)
	assert.equal(rechecks, 1, 'the intake consults the STOP observation once')
	assert.equal(internals.clWithdrawPending, 0)
	assert.equal(internals.clCluster!.pendingRequests(), 0)
	assert.equal(signatures.count, 0)
	assert.equal(raws.length, 0)
})

test('safe child probing skips every candidate occupied by txjournal or any CL pool journal stage', async (t) => {
	const { svc, internals } = await fixture(t)
	const service = internals as unknown as {
		config: { dataDir: string }
		registry: { arrays: Array<{ name: string; account: number }> }
		mutable(): { hd: HdRoot }
		findSafeChildren(account: number, hd: HdRoot): Promise<number[]>
		walletAllocator: { nextChildWindow(hd: HdRoot, size: number): number[] }
		clPool: { stages(): Array<{ index: number; address: string; stage: string }> }
		txm: {
			journalSenderAddresses(): ReadonlySet<string>
			journalPmTargetAddresses(): ReadonlySet<string>
			provider(chainId: number): { send(method: string, params: unknown[]): Promise<unknown> }
		}
	}
	const hd = service.mutable().hd
	const account = service.registry.arrays.find((array) => array.name === ARRAY)!.account
	const pmGrantOccupied = hd.address(account, 1).toLowerCase()
	const txOccupied = hd.address(account, 2).toLowerCase()
	const poolOccupied = hd.address(account, 3).toLowerCase()
	const safeAddress = hd.address(account, 4).toLowerCase()
	service.walletAllocator.nextChildWindow = () => [1, 2, 3, 4]
	service.txm.journalSenderAddresses = () => new Set([txOccupied])
	service.txm.journalPmTargetAddresses = () => new Set()
	service.clPool.stages = () => [{ index: 99, address: poolOccupied, stage: 'planned' }]
	writeFileSync(join(service.config.dataDir, 'pm-grant-admin.json'), JSON.stringify({ [pmGrantOccupied]: { status: 'pending' } }))
	const queried: Array<{ method: string; address: string }> = []
	let occupiedRole = false
	const roleProbe = new Interface(['function admins(address) view returns (bool)', 'function redeemAdmins(address) view returns (bool)'])
	service.txm.provider = () => ({ send: async (method, params) => {
		let address: string
		if (method === 'eth_call') {
			const data = String((params[0] as { data: string }).data)
			const name = data.slice(0, 10).toLowerCase() === roleProbe.getFunction('admins')!.selector.toLowerCase() ? 'admins' : 'redeemAdmins'
			address = String(roleProbe.decodeFunctionData(name, data)[0]).toLowerCase()
		} else address = String(params[0]).toLowerCase()
		queried.push({ method, address })
		if (method === 'eth_getTransactionCount') return '0x0'
		if (method === 'eth_getCode') return '0x'
		if (method === 'eth_call') return '0x' + (occupiedRole ? '0'.repeat(63) + '1' : '0'.repeat(64))
		return '0x0'
	} })
	assert.deepEqual(await service.findSafeChildren(account, hd), [4])
	assert.deepEqual(new Set(queried.map(({ address }) => address)), new Set([safeAddress]), 'RPC occupation reads run only for the unjournaled child')
	assert.equal(queried.length, 5)
	queried.length = 0
	occupiedRole = true
	await assert.rejects(service.findSafeChildren(account, hd), /CL safe child probe window is exhausted or unavailable/, 'either on-chain role makes the only unoccupied child unavailable')
	assert.deepEqual(new Set(queried.map(({ address }) => address)), new Set([safeAddress]), 'both role reads target only the unoccupied child')
	assert.equal(queried.length, 5)
	void svc
})

test('clWithdrawBatch is off by default, so every batch is refused before any signature', async (t) => {
	const { svc, internals, raws, signatures } = await fixture(t, { withdrawBatch: false })
	openStopForTest(internals)
	await assert.rejects(svc.acceptClPayment(CLIENT, requestFor([rowAt(60)]) as never, AUTH, WORK), refusal(ErrorCode.POLICY_DENIED))
	assert.equal(internals.clWithdrawPending, 0)
	assert.equal(signatures.count, 0)
	assert.equal(raws.length, 0)
})

/** The reason of a POLICY_DENIED answer: the code and the data.reason both match. */
function reasonOf(code: number, reason: string) {
	return (error: unknown) => error instanceof SignerError && error.code === code && (error.data as { reason?: unknown } | undefined)?.reason === reason
}

test('a batch refused by the STOP observation at entry is POLICY_DENIED with reason stop, and nothing is signed', async (t) => {
	const { svc, internals, raws, signatures } = await fixture(t, { stop: true })
	await assert.rejects(svc.acceptClPayment(CLIENT, requestFor([rowAt(50)]) as never, AUTH, WORK), reasonOf(ErrorCode.POLICY_DENIED, 'stop'))
	assert.equal(internals.clWithdrawPending, 0)
	assert.equal(signatures.count, 0)
	assert.equal(raws.length, 0)
})

test('a request on another chain is POLICY_DENIED with reason route, and nothing is signed', async (t) => {
	const { svc, internals, signatures } = await fixture(t)
	openStopForTest(internals)
	const rows = [rowAt(51)]
	// The key is bound to chain 1, so the parser passes the request on to the route check.
	const request = requestFor(rows, { chainId: 1, idempotencyKey: clWithdrawKey(1, CONTRACT, rows) })
	await assert.rejects(svc.acceptClPayment(CLIENT, request as never, AUTH, WORK), reasonOf(ErrorCode.POLICY_DENIED, 'route'))
	assert.equal(signatures.count, 0)
	assert.equal(internals.clWithdrawPending, 0)
})

test('a request whose target is not the configured VDR is POLICY_DENIED with reason route, and nothing is signed', async (t) => {
	const { svc, internals, signatures } = await fixture(t)
	openStopForTest(internals)
	await assert.rejects(svc.acceptClPayment(CLIENT, requestFor([rowAt(52)], { to: OUTSIDE }) as never, AUTH, WORK), reasonOf(ErrorCode.POLICY_DENIED, 'route'))
	assert.equal(signatures.count, 0)
	assert.equal(internals.clWithdrawPending, 0)
})

test('an array element that differs from its row is INVALID_PARAMS at intake, and nothing is signed', async (t) => {
	const { svc, internals, signatures } = await fixture(t)
	openStopForTest(internals)
	const rows = [rowAt(20), rowAt(21)]
	await assert.rejects(svc.acceptClPayment(CLIENT, requestFor(rows, {}, [POOL, OUTSIDE]) as never, AUTH, WORK), refusal(ErrorCode.INVALID_PARAMS))
	assert.equal(signatures.count, 0)
	assert.equal(internals.clWithdrawPending, 0)
})

test('a key already queued under another fingerprint is POLICY_DENIED with reason key_conflict', async (t) => {
	const { svc, internals, signatures } = await fixture(t, { wallets: false })
	openStopForTest(internals)
	const request = requestFor([rowAt(60)])
	// The parser binds the calldata to the rows, so a wire request cannot differ in fingerprint from its key. The branch is reached by seeding the queue.
	internals.clWithdrawQueued.set(CLIENT + '\n' + request.idempotencyKey, { fingerprint: '0x' + '99'.repeat(32), phase: 'queued' })
	await assert.rejects(svc.acceptClPayment(CLIENT, request as never, AUTH, WORK), reasonOf(ErrorCode.POLICY_DENIED, 'key_conflict'))
	assert.equal(signatures.count, 0)
})

test('a send refused by the STOP observation is UNKNOWN with refusal reason stop, and nothing is signed', async (t) => {
	const { svc, internals, raws, signatures } = await fixture(t)
	// The entry observation (forSigning false) passes. Every observation made for the send is refused as STOP.
	// The lease probe (its own fixed key) passes so the request is leased and sent; the send's own observation is the one refused.
	internals.openClStop = (request: { idempotencyKey?: string }, forSigning?: boolean) => {
		if (forSigning === false || request.idempotencyKey === 'vdr-settle:cl-pool-stop-check') return { recheck: async () => {}, close: () => {} }
		throw new SignerError(ErrorCode.POLICY_DENIED, 'Claim STOP is active')
	}
	const request = requestFor([rowAt(61), rowAt(62)])
	await svc.acceptClPayment(CLIENT, request as never, AUTH, WORK)
	await waitUntil(() => internals.clWithdrawRefusals.has(CLIENT + '\n' + request.idempotencyKey), 5000)
	const status = svc.getClWithdraw(CLIENT, { paymentKey: request.idempotencyKey }, true) as { status: string; refusal?: unknown }
	assert.equal(status.status, 'UNKNOWN')
	assert.deepEqual(status.refusal, { code: ErrorCode.POLICY_DENIED, reason: 'stop' })
	assert.equal(signatures.count, 0)
	assert.equal(raws.length, 0)
})

test('a send that fails before signing is UNKNOWN with its failure code and message as the refusal', async (t) => {
	const { svc, internals, raws, signatures } = await fixture(t)
	openStopForTest(internals)
	internals.txm.send = async () => { throw new SignerError(ErrorCode.UPSTREAM, 'send refused by test') }
	const request = requestFor([rowAt(63), rowAt(64)])
	await svc.acceptClPayment(CLIENT, request as never, AUTH, WORK)
	await waitUntil(() => internals.clWithdrawRefusals.has(CLIENT + '\n' + request.idempotencyKey), 5000)
	const status = svc.getClWithdraw(CLIENT, { paymentKey: request.idempotencyKey }, true) as { status: string; refusal?: unknown }
	assert.equal(status.status, 'UNKNOWN')
	assert.deepEqual(status.refusal, { code: ErrorCode.UPSTREAM, reason: 'send refused by test' })
	assert.equal(raws.length, 0)
	assert.equal(signatures.count, 0)
})

test('the refusal map holds at most CL_WITHDRAW_REFUSAL_MAX keys and drops the oldest first', async (t) => {
	const { internals } = await fixture(t, { wallets: false })
	const key = (i: number) => 'vdr-withdraw:0x' + i.toString(16).padStart(64, '0')
	const last = CL_WITHDRAW_REFUSAL_MAX + 2
	for (let i = 0; i <= last; i++) internals.noteWithdrawRefusal(CLIENT, key(i), new SignerError(ErrorCode.UPSTREAM, 'refused ' + i))
	assert.equal(internals.clWithdrawRefusals.size, CL_WITHDRAW_REFUSAL_MAX)
	assert.equal(internals.clWithdrawRefusals.has(CLIENT + '\n' + key(0)), false, 'the oldest key is dropped first')
	assert.equal(internals.clWithdrawRefusals.has(CLIENT + '\n' + key(3)), true, 'the key after the dropped ones is kept')
	assert.deepEqual(internals.clWithdrawRefusals.get(CLIENT + '\n' + key(last)), { code: ErrorCode.UPSTREAM, reason: 'refused ' + last })
})

test('local readiness answers its fields to the local Unix caller only; any other route is POLICY_DENIED with reason route', async (t) => {
	const { svc } = await fixture(t)
	const status = svc.getClReadiness(CLIENT, true) as Record<string, unknown>
	assert.deepEqual(Object.keys(status).sort(), ['cluster', 'epoch', 'expansion', 'fullyReady', 'reasons', 'wallets', 'withdrawMaxItems', 'withdrawReady'])
	assert.equal(Object.hasOwn(status, 'replenish'), false)
	assert.equal(status.withdrawMaxItems, 50, 'the canonical batch bound of this route')
	assert.throws(() => svc.getClReadiness(CLIENT, false), reasonOf(ErrorCode.POLICY_DENIED, 'route'))
	assert.throws(() => svc.getClReadiness('other-client', true), reasonOf(ErrorCode.POLICY_DENIED, 'route'))
})

test('withdrawMaxItems follows the canonical batch rule of the route: a maxItems 20 policy answers 20', async (t) => {
	const { svc } = await fixture(t, { maxItems: 20 })
	assert.equal((svc.getClReadiness(CLIENT, true) as { withdrawMaxItems: number }).withdrawMaxItems, 20)
})
