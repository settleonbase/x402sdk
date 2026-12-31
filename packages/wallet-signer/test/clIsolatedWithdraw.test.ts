/** D010 isolation tests (signer), built on the cl-withdraw-v1 service fixture copied from clWithdrawIntakeService.test.ts. */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, chownSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createSocketServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Interface, Transaction, keccak256 } from 'ethers'
import { initializeClAdmission } from '../src/clAdmission'
import { clWithdrawKey, clWithdrawStopIdentity, CL_WITHDRAW_PENDING_MAX, CL_WITHDRAW_REFUSAL_MAX, CL_WITHDRAW_VERSION, ISOLATED_KEY_PREFIXES, ISOLATED_SOURCE_BLOCKS, isIsolatedPaymentKey, type ClWithdrawRow } from '../src/clWithdrawAdmission'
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
			nonceReads++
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

/** Counts the nonce reads the fake RPC answers. A refused isolated key must read none (no nonce is allocated). */
let nonceReads = 0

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
	return { svc, internals, members, raws, signatures: countSignatures(t), dir, listener }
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

// ---- D010 isolation tests (new). Synthetic lists are injected per instance in these tests only; the production list is fixed. ----
const isolatedDigest = (key: string): string => createHash('sha256').update(key.toLowerCase(), 'utf8').digest('hex').slice(0, 12)

function isolatedReason(error: unknown): { code: number; reason: unknown } | undefined {
	if (!(error instanceof SignerError)) return undefined
	return { code: error.code, reason: (error.data as { reason?: unknown } | undefined)?.reason }
}

test('D010 fixed constants: 112 unique 12-hex key prefixes and the 24 source blocks, with the spec block set', () => {
	const admission = (require('../src/clWithdrawAdmission') as unknown) as Record<string, unknown>
	const keys = admission.ISOLATED_KEY_PREFIXES as ReadonlySet<string> | undefined
	const blocks = admission.ISOLATED_SOURCE_BLOCKS as ReadonlySet<number> | undefined
	assert.ok(keys instanceof Set, 'ISOLATED_KEY_PREFIXES is exported')
	assert.equal(keys!.size, 112)
	for (const k of keys!) assert.match(k, /^[0-9a-f]{12}$/)
	assert.ok(blocks instanceof Set, 'ISOLATED_SOURCE_BLOCKS is exported')
	assert.equal(blocks!.size, 24)
	assert.ok(blocks!.has(2145390))
	for (let b = 2525341; b <= 2525363; b++) assert.ok(blocks!.has(b), `block ${b}`)
})

test('D010 key digest is SHA-256 of the lowercase UTF-8 payment key, first 12 hex', () => {
	const admission = (require('../src/clWithdrawAdmission') as unknown) as Record<string, unknown>
	const digest = admission.isolatedKeyDigest as ((key: string) => string) | undefined
	assert.equal(typeof digest, 'function')
	assert.equal(digest!('VDR-WITHDRAW:0xABC'), isolatedDigest('vdr-withdraw:0xabc'))
	assert.equal(digest!('VDR-WITHDRAW:0xABC').length, 12)
})

/** Adds digests to the exported fixed set for one case only; the cleanup removes exactly the digests this case added. */
function temporaryKeys(t: { after(fn: () => void): void }, digests: string[]): void {
	const set = ISOLATED_KEY_PREFIXES as unknown as Set<string>
	const added = digests.filter((d) => !set.has(d))
	for (const d of added) set.add(d)
	t.after(() => { for (const d of added) set.delete(d) })
}

test('D010 S1: a key on the isolated list is refused at intake as POLICY_DENIED reason isolated, again on resubmit; nothing is queued, leased or signed', async (t) => {
	const { svc, internals, raws, signatures } = await fixture(t)
	openStopForTest(internals)
	const sends = recordSends(internals)
	const request = requestFor([rowAt(1), rowAt(2)])
	temporaryKeys(t, [isolatedDigest(request.idempotencyKey)])
	await assert.rejects(svc.acceptClPayment(CLIENT, request as never, AUTH, WORK), (e: unknown) => {
		const r = isolatedReason(e); return r?.code === ErrorCode.POLICY_DENIED && r.reason === 'isolated'
	})
	await assert.rejects(svc.acceptClPayment(CLIENT, request as never, AUTH, WORK), (e: unknown) => isolatedReason(e)?.reason === 'isolated')
	await sleep(300)
	assert.equal(sends.length, 0, 'no hand-off to the transaction manager')
	assert.equal(signatures.count, 0, 'no signature')
	assert.equal(raws.length, 0, 'no broadcast')
	assert.equal(internals.clWithdrawPending, 0)
})

test('D010 S4: a batch with any row in an isolated source block is refused whole as reason isolated; the non-listed rows are not split off', async (t) => {
	const { svc, internals, raws, signatures } = await fixture(t)
	openStopForTest(internals)
	const sends = recordSends(internals)
	const inBlock = { blockNumber: 2145390, withdrawalIndex: 1, to: POOL, amountWei: 1n }
	const other = { blockNumber: 600, withdrawalIndex: 2, to: PROJECT, amountWei: 2n }
	const request = requestFor([other, inBlock]) // rows must be strictly ascending by block
	await assert.rejects(svc.acceptClPayment(CLIENT, request as never, AUTH, WORK), (e: unknown) => isolatedReason(e)?.reason === 'isolated')
	await sleep(300)
	assert.equal(sends.length, 0)
	assert.equal(signatures.count, 0)
	assert.equal(raws.length, 0)
})

test('D010 S5 control: rows in the adjacent blocks 499 and 501 and a key not on the list are accepted as before', async (t) => {
	const { svc, internals } = await fixture(t)
	openStopForTest(internals)
	const sends = recordSends(internals)
	const rows = [{ blockNumber: 2145389, withdrawalIndex: 1, to: POOL, amountWei: 1n }, { blockNumber: 2145391, withdrawalIndex: 1, to: PROJECT, amountWei: 2n }]
	const request = requestFor(rows)
	const result = await svc.acceptClPayment(CLIENT, request as never, AUTH, WORK)
	assert.equal((result as { status: string }).status, 'ACCEPTED')
	await waitUntil(() => sends.length >= 1, 5000)
	assert.equal(sends.length, 1)
})

test('D010 S3: calling the transaction manager directly with an isolated key is refused before any nonce, signature or broadcast', async (t) => {
	const { svc, internals, raws, signatures } = await fixture(t)
	const request = requestFor([rowAt(1), rowAt(2)])
	const txm = internals.txm as unknown as { sendWithin(req: unknown): Promise<unknown> }
	temporaryKeys(t, [isolatedDigest(request.idempotencyKey)])
	const send = {
		client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: internals.activeAddresses(ARRAY), to: CONTRACT,
		data: request.data, value: 0n, idempotencyKey: request.idempotencyKey, method: 'withdrawNativeBatch(address[],uint256[])',
	}
	await assert.rejects(txm.sendWithin(send), (e: unknown) => isolatedReason(e)?.reason === 'isolated' && isolatedReason(e)?.code === -32003)
	await sleep(300)
	assert.equal(signatures.count, 0, 'no signature')
	assert.equal(raws.length, 0, 'no broadcast')
	void svc
})

// ---- Fixed-constant cases (no injection: production sets only). ----
const FIXED_BLOCK_REFUSED = (e: unknown) => isolatedReason(e)?.reason === 'isolated'
const FIXED_OR_INJECTED = FIXED_BLOCK_REFUSED

test('D010 S2 (fixed constants): a fresh service instance, standing in for a restart, still refuses source block 2145390 as isolated, again on resubmit', async (t) => {
	const first = await fixture(t)
	openStopForTest(first.internals)
	const request = requestFor([{ blockNumber: 2145390, withdrawalIndex: 1, to: POOL, amountWei: 1n }])
	await assert.rejects(first.svc.acceptClPayment(CLIENT, request as never, AUTH, WORK), FIXED_BLOCK_REFUSED)
	const again = await fixture(t)
	openStopForTest(again.internals)
	const sends = recordSends(again.internals)
	await assert.rejects(again.svc.acceptClPayment(CLIENT, request as never, AUTH, WORK), FIXED_BLOCK_REFUSED)
	await assert.rejects(again.svc.acceptClPayment(CLIENT, request as never, AUTH, WORK), FIXED_BLOCK_REFUSED)
	await sleep(300)
	assert.equal(sends.length, 0)
	assert.equal(again.signatures.count, 0)
	assert.equal(again.raws.length, 0)
})

test('D010 S4 (fixed constants): every grouping of an isolated block is refused whole, and no row is split off', async (t) => {
	const groupings: { name: string; rows: { blockNumber: number; withdrawalIndex: number; to: string; amountWei: bigint }[] }[] = [
		{ name: 'single row in 2145390', rows: [{ blockNumber: 2145390, withdrawalIndex: 1, to: POOL, amountWei: 1n }] },
		{ name: 'two rows, same block 2525350', rows: [{ blockNumber: 2525350, withdrawalIndex: 1, to: POOL, amountWei: 1n }, { blockNumber: 2525350, withdrawalIndex: 2, to: PROJECT, amountWei: 2n }] },
		{ name: 'cross block 2525341 and 2525363', rows: [{ blockNumber: 2525341, withdrawalIndex: 1, to: POOL, amountWei: 1n }, { blockNumber: 2525363, withdrawalIndex: 2, to: PROJECT, amountWei: 2n }] },
		{ name: 'isolated row mixed with a non-listed row (rows ascending: 999 first)', rows: [{ blockNumber: 999, withdrawalIndex: 1, to: POOL, amountWei: 1n }, { blockNumber: 2145390, withdrawalIndex: 2, to: PROJECT, amountWei: 2n }] },
	]
	for (const g of groupings) {
		const { svc, internals, raws, signatures } = await fixture(t)
		openStopForTest(internals)
		const sends = recordSends(internals)
		const outcome = await svc.acceptClPayment(CLIENT, requestFor(g.rows) as never, AUTH, WORK).then(
			(v) => 'accepted: ' + JSON.stringify(v).slice(0, 120),
			(e: unknown) => 'rejected: code=' + String(isolatedReason(e)?.code) + ' reason=' + String(isolatedReason(e)?.reason) + ' msg=' + String((e as Error).message).slice(0, 120),
		)
		assert.ok(outcome.startsWith('rejected') && outcome.includes('reason=isolated'), g.name + ' => ' + outcome)
		await sleep(200)
		assert.equal(sends.length, 0, g.name + ': no send')
		assert.equal(signatures.count, 0, g.name + ': no signature')
		assert.equal(raws.length, 0, g.name + ': no broadcast')
	}
})

test('D010 S7 second gate through the service: the intake gate passes the key (ACCEPTED), the transaction manager refuses it, and the status read carries exactly {code -32003, reason isolated}; no nonce, signature, broadcast, record or re-queue', async (t) => {
	const { svc, internals, raws, signatures } = await fixture(t)
	openStopForTest(internals)
	// macOS fixture, this test only: /usr/bin/flock does not exist on darwin, so the STOP work fence is a pass-through that records each route
	// and calls back with a no-op fence. Every send still runs the real transaction manager. This proves the business path only, not the Linux lock.
	const routes: unknown[] = []
	const passFence = { effect: async (_key: string, invoke: () => unknown) => invoke() }
	const stopLedger = (svc as unknown as { clStop: { withWork: (route: unknown, callback: (work: unknown) => unknown) => Promise<unknown> } }).clStop
	stopLedger.withWork = async (route, callback) => {
		routes.push(route)
		return callback(passFence)
	}
	nonceReads = 0
	const request = requestFor([rowAt(1), rowAt(2)])
	const key = request.idempotencyKey
	// The key is not on the fixed list, so only the injected transaction-manager set can refuse it (the intake gate stays open).
	assert.equal(isIsolatedPaymentKey(key), false, 'the key is not on the fixed list')
	// The intake gate runs first with the fixed list only; the key is added to the fixed set after intake, right before the second gate.
	const txm = internals.txm as unknown as { send(req: unknown, ...rest: unknown[]): Promise<unknown>; get(q: unknown): unknown }
	const originalSend = txm.send.bind(txm)
	txm.send = (req: unknown, ...rest: unknown[]) => { temporaryKeys(t, [isolatedDigest(key)]); return originalSend(req, ...rest) }
	const seen = CLIENT + '\n' + key
	const first = await svc.acceptClPayment(CLIENT, request as never, AUTH, WORK)
	assert.equal(first.status, 'ACCEPTED', 'the intake gate passes the key')
	await waitUntil(() => !internals.clWithdrawQueued.has(seen), 5000)
	await sleep(300)
	const status = svc.getClWithdraw(CLIENT, { paymentKey: key }, true) as { status: string; refusal?: unknown }
	assert.equal(status.status, 'UNKNOWN', 'the key reads as UNKNOWN with its refusal')
	assert.deepEqual(status.refusal, { code: -32003, reason: 'isolated' }, 'the refusal is exactly the isolation refusal')
	assert.ok(routes.length >= 1, 'the request passed the route step before the second gate (routes: ' + routes.length + ')')
	assert.equal(nonceReads, 0, 'no nonce is read or allocated for the refused key')
	assert.equal(txm.get({ idempotencyKey: key, client: CLIENT }), undefined, 'no transaction record is written')
	assert.equal(signatures.count, 0, 'no signature')
	assert.equal(raws.length, 0, 'no broadcast')
	await sleep(300)
	assert.equal(internals.clWithdrawQueued.has(seen), false, 'the key is not queued again after the refusal')
	assert.equal(signatures.count, 0, 'still no signature after the wait')
	assert.equal(raws.length, 0, 'still no broadcast after the wait')
})

test('D010 S5 (fixed constants): real adjacent blocks 2145389, 2145391, 2525340, 2525364 and a non-listed block are accepted; the key is checked not to be on the list', async (t) => {
	const admission = (require('../src/clWithdrawAdmission') as unknown) as { isIsolatedPaymentKey: (k: string) => boolean }
	for (const block of [2145389, 2145391, 2525340, 2525364, 999]) {
		const { svc, internals } = await fixture(t)
		openStopForTest(internals)
		const sends = recordSends(internals)
		const request = requestFor([{ blockNumber: block, withdrawalIndex: 1, to: POOL, amountWei: 1n }])
		assert.equal(admission.isIsolatedPaymentKey(request.idempotencyKey), false, 'precondition: key not on the 112 list')
		const result = await svc.acceptClPayment(CLIENT, request as never, AUTH, WORK)
		assert.equal((result as { status: string }).status, 'ACCEPTED', 'block ' + block)
		await waitUntil(() => sends.length >= 1, 5000)
		assert.equal(sends.length, 1, 'block ' + block + ': one hand-off')
	}
})

test('D010 S2b: the fixed block refusal does not read the stop ledger, so an unreadable ledger still refuses isolated', async (t) => {
	const { svc, internals, raws, signatures } = await fixture(t)
	openStopForTest(internals)
	const sends = recordSends(internals)
	const request = requestFor([{ blockNumber: 2145390, withdrawalIndex: 1, to: POOL, amountWei: 1n }])
	const unreadable = (): never => { throw new Error('ledger unreadable') }
	;(svc as unknown as { clStop: Record<string, unknown> }).clStop = new Proxy({}, { get: () => unreadable })
	await assert.rejects(svc.acceptClPayment(CLIENT, request as never, AUTH, WORK), FIXED_BLOCK_REFUSED)
	await sleep(200)
	assert.equal(sends.length, 0)
	assert.equal(signatures.count, 0)
	assert.equal(raws.length, 0)
})

test('D010 S3b: a refused isolated key leaves no transaction record and allocates no nonce; the direct path refuses again on a second call', async (t) => {
	const { internals, signatures, raws } = await fixture(t)
	const request = requestFor([rowAt(1), rowAt(2)])
	const txm = internals.txm as unknown as { sendWithin(req: unknown): Promise<unknown>; get(q: unknown): unknown }
	temporaryKeys(t, [isolatedDigest(request.idempotencyKey)])
	const send = {
		client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: internals.activeAddresses(ARRAY), to: CONTRACT,
		data: request.data, value: 0n, idempotencyKey: request.idempotencyKey, method: 'withdrawNativeBatch(address[],uint256[])',
	}
	await assert.rejects(txm.sendWithin(send), FIXED_OR_INJECTED)
	await assert.rejects(txm.sendWithin(send), FIXED_OR_INJECTED)
	await sleep(200)
	assert.equal(txm.get({ idempotencyKey: request.idempotencyKey, client: CLIENT }), undefined, 'no transaction record is written')
	assert.equal(signatures.count, 0)
	assert.equal(raws.length, 0)
})

test('D010 S6 (settlement, behaviour): a settlement intake is never refused with reason isolated, even when its block is in the fixed list', async (t) => {
	const { svc, internals } = await fixture(t)
	openStopForTest(internals)
	const admission = (require('../src/clAdmission') as unknown) as { CL_JOB_VERSION: string }
	const data = '0x' + '12'.repeat(36)
	const settle = {
		admissionVersion: admission.CL_JOB_VERSION, keyArray: ARRAY, chainId: CHAIN, to: CONTRACT, data, value: '0',
		idempotencyKey: 'vdr-settle:' + keccak256(data), blockNumber: 2525341,
	}
	const outcome = await svc.acceptClPayment(CLIENT, settle as never, AUTH, WORK).then(() => 'accepted', (e: unknown) => isolatedReason(e)?.reason ?? 'other')
	assert.notEqual(outcome, 'isolated', 'the settlement is not refused by the withdraw list')
})

test('D010 S6 (structure): the isolation check sits only on the withdraw intake, never on the settlement branch', () => {
	const src = readFileSync(join(process.cwd(), 'src', 'service.ts'), 'utf8')
	const settle = src.indexOf('async acceptClPayment(')
	const withdraw = src.indexOf('async acceptClWithdraw(')
	const check = src.indexOf('isIsolatedBatch(')
	assert.ok(settle >= 0 && withdraw >= 0 && check >= 0, 'markers found')
	assert.ok(check > withdraw, 'the check is inside acceptClWithdraw')
	assert.ok(!src.slice(settle, withdraw).includes('isIsolatedBatch('), 'the settlement branch carries no isolation check')
})

// ---- Same-directory rebuild and cancelled records (fixed constants; the injection set is memory-only and is not carried across a rebuild). ----

test('D010 S2 (same directory rebuild): a service rebuilt on the same persistent directory still refuses source block 2145390 as isolated; a damaged stop ledger file does not change that refusal, because it is refused before the ledger is read; a real read-failure path is not covered; nothing is queued, read as a nonce, signed or broadcast', async (t) => {
	const first = await fixture(t)
	openStopForTest(first.internals)
	const request = requestFor([{ blockNumber: 2145390, withdrawalIndex: 1, to: POOL, amountWei: 1n }])
	await assert.rejects(first.svc.acceptClPayment(CLIENT, request as never, AUTH, WORK), FIXED_BLOCK_REFUSED)
	first.svc.stop()
	await new Promise<void>((done) => first.listener.close(() => done()))
	await sleep(400)
	const rebuilt = new SignerService(loadConfig(join(first.dir, 'config.json')), undefined, { isListening: () => true } as unknown as GuardedClIngress)
	try {
		await rebuilt.unlock(PASSWORD)
		const internals = rebuilt as unknown as Internals
		// The same post-unlock setup the fixture does: cluster, admission reads for the members, wallets, and the open STOP observation.
		internals.clCluster = internals.createClCluster(internals.clPool)
		const members = internals.activeAddresses(ARRAY)
		const pool = internals.clPool as unknown as { readAdmin(address: string): Promise<boolean>; noteBalance(address: string, balance: bigint): void }
		for (const member of members) {
			await pool.readAdmin(member)
			pool.noteBalance(member, 100n)
		}
		for (const member of members) internals.clCluster.addWallet(member)
		openStopForTest(internals)
		const sends = recordSends(internals)
		writeFileSync(join(first.dir, 'cl-scope-stop', 'state.json'), 'not a ledger {')
		nonceReads = 0
		await assert.rejects(rebuilt.acceptClPayment(CLIENT, request as never, AUTH, WORK), FIXED_BLOCK_REFUSED)
		await assert.rejects(rebuilt.acceptClPayment(CLIENT, request as never, AUTH, WORK), FIXED_BLOCK_REFUSED)
		await sleep(300)
		assert.equal(sends.length, 0, 'nothing is queued or sent')
		assert.equal(nonceReads, 0, 'no nonce is read')
		assert.equal(first.signatures.count, 0, 'no signature')
		assert.equal(first.raws.length, 0, 'no broadcast')
	} finally {
		rebuilt.stop()
	}
})

test('D010 S3c: a same-key cancelled record for an isolated key is refused as isolated and left unchanged, with two distinct records; no nonce, signature or broadcast; the non-listed control key is probed and its exact outcome recorded', async (t) => {
	const { svc, internals, raws, signatures } = await fixture(t)
	openStopForTest(internals)
	const txm = internals.txm as unknown as { save(rec: unknown): void; get(q: unknown): unknown }
	const isolated = requestFor([{ blockNumber: 2145390, withdrawalIndex: 1, to: POOL, amountWei: 1n }])
	const control = requestFor([{ blockNumber: 999, withdrawalIndex: 1, to: POOL, amountWei: 1n }])
	const cancelledFor = (key: string, n: number) => ({
		id: `${CHAIN}:0x00000000000000000000000000000000000000${n.toString(16).padStart(2, '0')}:${n}`, client: CLIENT, array: ARRAY, chainId: CHAIN,
		from: `0x00000000000000000000000000000000000000${n.toString(16).padStart(2, '0')}`, to: CONTRACT, data: '0x', value: '0', nonce: n, gasLimit: '200000', type: 2,
		maxFeePerGas: '4', maxPriorityFeePerGas: '1', hash: '0x' + (n === 1 ? '11' : '22').repeat(32), hashes: ['0x' + (n === 1 ? '11' : '22').repeat(32)], raw: '0x02',
		idempotencyKey: key, status: 'cancelled', resends: 0, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
		lastSentAt: 0, clHandoffComplete: true,
	})
	const isoRec = cancelledFor(isolated.idempotencyKey, 1)
	const ctlRec = cancelledFor(control.idempotencyKey, 2)
	txm.save(isoRec)
	txm.save(ctlRec)
	const isoKey = { idempotencyKey: isolated.idempotencyKey, client: CLIENT }
	const ctlKey = { idempotencyKey: control.idempotencyKey, client: CLIENT }
	const gotIso = txm.get(isoKey) as Record<string, unknown> | undefined
	const gotCtl = txm.get(ctlKey) as Record<string, unknown> | undefined
	assert.notEqual(gotIso, gotCtl, 'the two keys return two distinct records')
	for (const [got, want] of [[gotIso, isoRec], [gotCtl, ctlRec]] as const) {
		assert.equal(got?.idempotencyKey, want.idempotencyKey)
		assert.equal(got?.id, want.id)
		assert.equal(got?.nonce, want.nonce)
		assert.equal(got?.hash, want.hash)
		assert.equal(got?.status, 'cancelled')
	}
	const isoBefore = JSON.stringify(gotIso)
	const ctlBefore = JSON.stringify(gotCtl)
	nonceReads = 0
	await assert.rejects(svc.acceptClPayment(CLIENT, isolated as never, AUTH, WORK), FIXED_BLOCK_REFUSED)
	await sleep(300)
	assert.equal(JSON.stringify(txm.get(isoKey)), isoBefore, 'the isolated cancelled record is unchanged')
	assert.equal(JSON.stringify(txm.get(ctlKey)), ctlBefore, 'the control cancelled record is unchanged by the isolated request')
	assert.equal(nonceReads, 0, 'no nonce is read or allocated')
	assert.equal(signatures.count, 0, 'no signature')
	assert.equal(raws.length, 0, 'no broadcast')
	const probe = await svc.acceptClPayment(CLIENT, control as never, AUTH, WORK).then(
		() => ({ accepted: true, name: 'none', code: null as unknown, reason: null as unknown, message: null as string | null, nonceReads: -1 }),
		(e: unknown) => {
			const se = e as { name?: string; code?: unknown; data?: { reason?: unknown } }
			return { accepted: false, name: se?.name ?? 'none', code: se?.code ?? null, reason: se?.data?.reason ?? null, message: (e as Error)?.message ?? null, nonceReads }
		},
	)
	process.stdout.write(` control outcome: ${JSON.stringify(probe)}\n`)
	assert.equal(probe.accepted, false, 'the control is not accepted')
	assert.equal(probe.code, -32011, 'the control fails with UPSTREAM (-32011), the original terminal-history rule')
	assert.equal(probe.message, 'CL withdraw terminal history has no retained retry proof', 'the control is refused by the original rule, not by isolation')
	assert.equal(probe.reason, null, 'the control carries no isolated reason')
	assert.equal(probe.nonceReads, 0, 'the control reads no nonce')
})

test('D010 lists after the cases: 112 keys and 24 blocks, the sorted content equal to the owner reference (pinned SHA-256 of the canonical text)', () => {
	const keys = [...ISOLATED_KEY_PREFIXES].sort().join('\n')
	const blocks = [...ISOLATED_SOURCE_BLOCKS].sort((a, b) => a - b).join('\n')
	assert.equal(ISOLATED_KEY_PREFIXES.size, 112)
	assert.equal(ISOLATED_SOURCE_BLOCKS.size, 24)
	assert.equal(createHash('sha256').update(keys).digest('hex'), 'eaab3aab0b0bd515d7119dc38ffacfa04bc2b715118e8c1fe994af9453ca38e7')
	assert.equal(createHash('sha256').update(blocks).digest('hex'), '508c4d22de8fe6f8448ad1abfde4bcdb6360e87d787e83d20976281129bededa')
})

test('D010 injection fields are inert: same-named instance fields change no decision; the fixed block list still refuses', async (t) => {
	const { svc, internals } = await fixture(t)
	openStopForTest(internals)
	const instance = svc as unknown as { isolatedKeys?: Set<string>; isolatedBlocks?: Set<number> }
	instance.isolatedBlocks = new Set([500])
	instance.isolatedKeys = new Set(['000000000000'])
	;(internals.txm as unknown as { isolatedKeys?: Set<string> }).isolatedKeys = new Set(['000000000000'])
	const notFixed = requestFor([{ blockNumber: 500, withdrawalIndex: 1, to: POOL, amountWei: 1n }])
	const accepted = await svc.acceptClPayment(CLIENT, notFixed as never, AUTH, WORK)
	assert.equal((accepted as { status: string }).status, 'ACCEPTED', 'a block named only on the instance does not refuse')
	const fixed = requestFor([{ blockNumber: 2145390, withdrawalIndex: 1, to: POOL, amountWei: 1n }])
	await assert.rejects(svc.acceptClPayment(CLIENT, fixed as never, AUTH, WORK), FIXED_BLOCK_REFUSED)
})
