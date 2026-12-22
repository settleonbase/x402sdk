/**
 * S62-C tests: fsyncNew cleanup, transient storage faults on the cl-withdraw-v1 path, the committed ACK rule, and the rpc-delivery residue judge.
 * The fixture is copied verbatim from clWithdrawIntakeService.test.ts (not edited). The rpc-delivery residue cases are pure file fixtures.
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { ClScopeStop } from '../src/clScopeStop'
import { isTransientWithdrawFault, withdrawDenied } from '../src/clWithdrawAdmission'
import { isCommittedAdmissionAck } from '../src/rpcServer'
import { applyStaleResidues, judgeResidues } from '../src/rpcDeliveryResidue'
import { CL_JOB_VERSION } from '../src/clAdmission'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, chownSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createSocketServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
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
	writeFileSync(projection, stopProjection(uid, stop), { mode: 0o640 })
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
	const ingress = { isListening: () => true } as unknown as GuardedClIngress
	svc = new SignerService(loadConfig(join(dir, 'config.json')), undefined, ingress)
	await svc.unlock(PASSWORD)
	// darwin has no /usr/bin/flock, so the fence is written with the same durable format the product writes (0600 temp file, then rename).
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


// ---------------------------------------------------------------------------------------------------------------------------------------------
// S62-C tests. The helpers above are copied verbatim from clWithdrawIntakeService.test.ts (the fixture is the same; that file is not edited).
// ---------------------------------------------------------------------------------------------------------------------------------------------

const realFs = require('node:fs') as Record<string, (...args: unknown[]) => unknown>

function eio(): Error {
	return Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
}

/** Replaces fs.fsyncSync for this test only. The product calls it through the fs module object, so the replacement is seen. */
function withFsyncHook(t: TestContext, hook: () => void): void {
	const original = realFs.fsyncSync
	realFs.fsyncSync = () => hook()
	t.after(() => { realFs.fsyncSync = original })
}

type BeginCapable = { begin(path: string, generation: string, key: string, resumeExactIntent?: boolean): void }

function intentFixture(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cl-s62c-fsync-')))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const stop = new ClScopeStop(dir)
	const path = join(dir, 'cl-scope-stop', 'intents', 'a'.repeat(64))
	return { stop: stop as unknown as BeginCapable, path }
}

test('fsyncNew: a zero-byte file created by the call is removed when its fsync fails (provisioning lock, empty body)', (t) => {
	// The provisioning path writes activity.lock with an empty body, so a failed fsync leaves a zero-byte file that this call created.
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cl-s62c-fsync0-')))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	withFsyncHook(t, () => { throw eio() })
	// The constructor swallows provisioning errors by design; only the file state is asserted.
	new ClScopeStop(dir)
	assert.equal(existsSync(join(dir, 'cl-scope-stop', 'activity.lock')), false, 'the zero-byte lock this call created is removed')
})

test('fsyncNew: a pre-existing intent is never opened for writing or removed on a failed create', async (t) => {
	const { stop, path } = intentFixture(t)
	writeFileSync(path, 'keep', { mode: 0o600 })
	withFsyncHook(t, () => { throw eio() })
	assert.throws(() => stop.begin(path, randomUUID(), 'consume:s62c-a2'))
	assert.equal(readFileSync(path, 'utf8'), 'keep', 'the pre-existing file is untouched')
})

test('fsyncNew: a file this call created with bytes already written is kept when its fsync fails', async (t) => {
	const { stop, path } = intentFixture(t)
	const generation = randomUUID()
	withFsyncHook(t, () => { throw eio() })
	assert.throws(() => stop.begin(path, generation, 'consume:s62c-a3'))
	assert.equal(existsSync(path), true, 'a non-zero file is not removed')
	assert.equal(readFileSync(path, 'utf8'), JSON.stringify({ generation, key: 'consume:s62c-a3' }))
})

test('fsyncNew: a path replaced by another inode before the failure is not removed', async (t) => {
	const { stop, path } = intentFixture(t)
	withFsyncHook(t, () => {
		realFs.unlinkSync(path)
		writeFileSync(path, '', { mode: 0o600 })
		throw eio()
	})
	assert.throws(() => stop.begin(path, randomUUID(), 'consume:s62c-a4'))
	assert.equal(existsSync(path), true, 'a different inode at the path is kept')
})

// ---- withdrawDenied and transient storage faults -------------------------------------------------------------------------------------------

test('a transient storage errno on the STOP path is a retryable UPSTREAM answer; a plain error stays a stop refusal (control)', () => {
	const transient = withdrawDenied('stop', eio())
	assert.ok(transient instanceof SignerError)
	assert.equal(transient.code, ErrorCode.UPSTREAM, 'retryable, not POLICY_DENIED')
	assert.equal(isTransientWithdrawFault(transient), true)
	const plain = withdrawDenied('stop', new Error('observation unreadable'))
	assert.ok(plain instanceof SignerError)
	assert.equal(plain.code, ErrorCode.POLICY_DENIED)
	assert.deepEqual(plain.data, { reason: 'stop' }, 'control: a non-transient STOP-path error keeps the stop reason')
	assert.equal(isTransientWithdrawFault(plain), false)
	assert.equal(isTransientWithdrawFault(new Error('x')), false)
})

// ---- committed admission ACK predicate (both versions) -----------------------------------------------------------------------------------

test('the committed ACK rule accepts the cl-withdraw-v1 answer exactly as produced and refuses any other shape', () => {
	const key = 'vdr-withdraw:0x' + 'ab'.repeat(32)
	const fp = '0x' + '12'.repeat(32)
	const params = { admissionVersion: CL_WITHDRAW_VERSION, idempotencyKey: key }
	const ack = { admissionVersion: CL_WITHDRAW_VERSION, paymentKey: key, requestFingerprint: fp, status: 'ACCEPTED' }
	assert.equal(isCommittedAdmissionAck(ack, params), true, 'the withdraw ACK goes through the committed receipt')
	assert.equal(isCommittedAdmissionAck(ack, { ...params, idempotencyKey: 'vdr-withdraw:0x' + 'cd'.repeat(32) }), false, 'key mismatch')
	assert.equal(isCommittedAdmissionAck({ ...ack, admissionVersion: CL_JOB_VERSION }, params), false, 'version of the answer must be the version of the request')
	assert.equal(isCommittedAdmissionAck({ ...ack, status: 'QUEUED' }, params), false)
	assert.equal(isCommittedAdmissionAck({ ...ack, requestFingerprint: '0x12' }, params), false, 'fingerprint must be 0x plus 32 bytes')
	assert.equal(isCommittedAdmissionAck({ ...ack, extra: 1 } as never, params), false, 'an extra field is not the committed ACK')
	const settlement = { admissionVersion: CL_JOB_VERSION, paymentKey: paymentKeyOf(), requestFingerprint: fp, status: 'ACCEPTED' }
	assert.equal(isCommittedAdmissionAck(settlement, { admissionVersion: CL_JOB_VERSION, idempotencyKey: paymentKeyOf() }), true, 'the settlement ACK is unchanged')
})

function paymentKeyOf(): string {
	return 'vdr-settle:0x' + '34'.repeat(32)
}

// ---- service level: transient faults are never kept as a key refusal; the same key then goes through once ----------------------------

test('a transient storage fault on the send is not kept as the key refusal; the same key is then handed over exactly once', async (t) => {
	const { svc, internals, raws, signatures } = await fixture(t)
	openStopForTest(internals)
	let failing = true
	const sends: unknown[] = []
	internals.txm.send = async (request: unknown) => {
		if (failing) throw eio()
		sends.push(request)
		return {}
	}
	const request = requestFor([rowAt(70), rowAt(71)])
	const seen = CLIENT + '\n' + request.idempotencyKey
	const first = await svc.acceptClPayment(CLIENT, request as never, AUTH, WORK)
	assert.equal(first.status, 'ACCEPTED')
	assert.equal(isCommittedAdmissionAck(first, { admissionVersion: CL_WITHDRAW_VERSION, idempotencyKey: request.idempotencyKey }), true)
	await waitUntil(() => !internals.clWithdrawQueued.has(seen), 5000)
	await sleep(200)
	assert.equal(internals.clWithdrawRefusals.has(seen), false, 'a transient fault is not written as the key refusal')
	const status = svc.getClWithdraw(CLIENT, { paymentKey: request.idempotencyKey }, true) as { refusal?: unknown }
	assert.equal(status.refusal, undefined, 'the status carries no refusal for a transient fault')
	failing = false
	const again = await svc.acceptClPayment(CLIENT, request as never, AUTH, WORK)
	assert.equal(again.status, 'ACCEPTED', 'the same key is accepted again')
	await waitUntil(() => sends.length >= 1, 5000)
	await sleep(200)
	assert.equal(sends.length, 1, 'exactly one hand-off for the key: the failed attempt recorded nothing')
	assert.equal(raws.length, 0)
	assert.equal(signatures.count, 0)
})

test('control: a plain (non-storage) send failure is still kept as the key refusal', async (t) => {
	const { svc, internals } = await fixture(t)
	openStopForTest(internals)
	internals.txm.send = async () => { throw new Error('plain send failure') }
	const request = requestFor([rowAt(72), rowAt(73)])
	const seen = CLIENT + '\n' + request.idempotencyKey
	await svc.acceptClPayment(CLIENT, request as never, AUTH, WORK)
	await waitUntil(() => internals.clWithdrawRefusals.has(seen), 5000)
	assert.ok(internals.clWithdrawRefusals.get(seen)!.reason.includes('plain send failure'))
})

test('a transient storage fault at the STOP observation is refused retryable with nothing queued; a plain error is still a stop refusal (control)', async (t) => {
	const { svc, internals, raws, signatures } = await fixture(t)
	internals.openClStop = (_request: unknown, forSigning?: boolean) => {
		if (forSigning === false) throw eio()
		throw new SignerError(ErrorCode.POLICY_DENIED, 'Claim STOP is active')
	}
	await assert.rejects(svc.acceptClPayment(CLIENT, requestFor([rowAt(74)]) as never, AUTH, WORK), (error: unknown) =>
		error instanceof SignerError && error.code === ErrorCode.UPSTREAM)
	assert.equal(internals.clWithdrawPending, 0)
	assert.equal(internals.clCluster!.pendingRequests(), 0)
	assert.equal(signatures.count, 0)
	assert.equal(raws.length, 0)
	internals.openClStop = () => { throw new Error('observation unreadable') }
	await assert.rejects(svc.acceptClPayment(CLIENT, requestFor([rowAt(75)]) as never, AUTH, WORK), (error: unknown) =>
		error instanceof SignerError && error.code === ErrorCode.POLICY_DENIED && (error.data as { reason?: unknown } | undefined)?.reason === 'stop')
})

// ---- rpc-delivery residue judge and apply ---------------------------------------------------------------------------------------------

function sha256Hex(text: string): string {
	return createHash('sha256').update(text).digest('hex')
}

function residueFixture(t: TestContext, phase: string = 'open') {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'cl-s62c-residue-')))
	t.after(() => rmSync(root, { recursive: true, force: true }))
	const scope = join(root, 'cl-scope-stop')
	const intents = join(scope, 'intents')
	mkdirSync(intents, { recursive: true, mode: 0o700 })
	const current = randomUUID()
	writeFileSync(join(scope, 'state.json'), JSON.stringify({ generation: current, phase }))
	const old = randomUUID()
	const put = (key: string, generation: string, name: string = sha256Hex(key)) => {
		writeFileSync(join(intents, name), JSON.stringify({ generation, key }))
		return name
	}
	const rd = (seed: string) => 'rpc-delivery:' + sha256Hex(seed)
	return { scope, intents, current, old, put, rd }
}

test('rpc-delivery residue: stale entries are counted, judged without removal, and cleared only after a clean second pass', (t) => {
	const f = residueFixture(t)
	const a = f.put(f.rd('r1'), f.old)
	const b = f.put(f.rd('r2'), f.old)
	const judged = judgeResidues(f.scope)
	assert.equal(judged.counts.STALE_RPC_DELIVERY, 2)
	assert.equal(judged.anomalies, 0)
	assert.equal(existsSync(join(f.intents, a)) && existsSync(join(f.intents, b)), true, 'judging removes nothing')
	const applied = applyStaleResidues(f.scope, judged)
	assert.deepEqual(applied, { applied: true, removed: 2, anomalies: 0 })
	assert.deepEqual(readdirSync(f.intents), [])
	assert.equal(judgeResidues(f.scope).counts.STALE_RPC_DELIVERY, 0)
})

test('rpc-delivery residue: a current-generation entry is an anomaly, so nothing is cleared, not even the stale ones', (t) => {
	const f = residueFixture(t)
	const stale = f.put(f.rd('s1'), f.old)
	f.put(f.rd('c1'), f.current)
	const judged = judgeResidues(f.scope)
	assert.equal(judged.counts.CURRENT_GENERATION_RPC_DELIVERY, 1)
	assert.equal(judged.anomalies, 1)
	assert.deepEqual(applyStaleResidues(f.scope, judged), { applied: false, reason: 'anomalies', anomalies: 1, removed: 0 })
	assert.equal(existsSync(join(f.intents, stale)), true)
})

test('rpc-delivery residue: an entry of another key family is an anomaly and blocks clearing', (t) => {
	const f = residueFixture(t)
	const stale = f.put(f.rd('s2'), f.old)
	f.put('vdr-settle:0x' + '55'.repeat(32), f.old)
	const judged = judgeResidues(f.scope)
	assert.equal(judged.counts.NON_RPC_DELIVERY_KEY, 1)
	assert.equal(judged.anomalies, 1)
	assert.equal(applyStaleResidues(f.scope, judged).applied, false)
	assert.equal(existsSync(join(f.intents, stale)), true)
})

test('rpc-delivery residue: a scope that is not open is an anomaly, so nothing is cleared', (t) => {
	const f = residueFixture(t, 'acquired')
	const stale = f.put(f.rd('s3'), f.old)
	const judged = judgeResidues(f.scope)
	assert.equal(judged.counts.STATE_NOT_OPEN, 1)
	assert.equal(applyStaleResidues(f.scope, judged).applied, false)
	assert.equal(existsSync(join(f.intents, stale)), true)
})

test('rpc-delivery residue: a name that is not sha256(key) is an anomaly, and so is a bare-UUID body', (t) => {
	const f = residueFixture(t)
	const stale = f.put(f.rd('s4'), f.old)
	writeFileSync(join(f.intents, sha256Hex('other key')), JSON.stringify({ generation: f.old, key: f.rd('s5') }))
	const bare = sha256Hex(f.rd('s6'))
	writeFileSync(join(f.intents, bare), f.old)
	const judged = judgeResidues(f.scope)
	assert.equal(judged.counts.BAD_IDENTITY, 1)
	assert.equal(judged.counts.BAD_BODY, 1)
	assert.equal(judged.anomalies, 2)
	assert.equal(applyStaleResidues(f.scope, judged).applied, false)
	assert.equal(existsSync(join(f.intents, stale)), true)
})

test('rpc-delivery residue: a non-hex file name is an anomaly', (t) => {
	const f = residueFixture(t)
	f.put(f.rd('s7'), f.old)
	writeFileSync(join(f.intents, 'NOT-A-HASH'), '{}')
	const judged = judgeResidues(f.scope)
	assert.equal(judged.counts.BAD_NAME, 1)
	assert.equal(applyStaleResidues(f.scope, judged).applied, false)
})

test('rpc-delivery residue: a new anomaly that appears between the judge and the apply stops the apply before any removal', (t) => {
	const f = residueFixture(t)
	const stale = f.put(f.rd('s8'), f.old)
	const judged = judgeResidues(f.scope)
	assert.equal(judged.anomalies, 0)
	f.put(f.rd('c2'), f.current)
	assert.deepEqual(applyStaleResidues(f.scope, judged), { applied: false, reason: 'anomalies', anomalies: 1, removed: 0 })
	assert.equal(existsSync(join(f.intents, stale)), true)
})

test('rpc-delivery residue: no residue means nothing to clear, and an empty directory is clean', (t) => {
	const f = residueFixture(t)
	const judged = judgeResidues(f.scope)
	assert.equal(judged.anomalies, 0)
	assert.deepEqual(applyStaleResidues(f.scope, judged), { applied: false, reason: 'nothing_to_clear', anomalies: 0, removed: 0 })
})
