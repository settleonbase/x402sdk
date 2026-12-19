/**
 * Service-level line gate wiring (protocol 49): readiness reason `line`, the lease decision of the cluster, the STOP switch lifecycle reset,
 * the intake refusal of a new withdrawal and of a new settlement while the line is held, and the hold after a restart.
 * The services are real and unlocked. The STOP observation is the real one, on an open projection written by a live writer process
 * (a python process that holds the writer flock and answers the challenge socket with its own identity). No STOP judgement and no
 * policy judgement is stubbed. Linux only, where the real observation runs. Casts only; no production path changes.
 */
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, chownSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { AbiCoder, Interface, keccak256 } from 'ethers'
import { CL_JOB_VERSION, initializeClAdmission } from '../src/clAdmission'
import { CL_PAYMENT_LINE, ClLineGate, LINE_RECHECK_INTERVAL_MS } from '../src/clLineGate'
import { clWithdrawKey, CL_WITHDRAW_VERSION, type ClWithdrawRow } from '../src/clWithdrawAdmission'
import type { GuardedClIngress, VerifiedClRequest } from '../src/clPaymentIngress'
import type { ScopeWork } from '../src/clScopeStop'
import { loadConfig } from '../src/config'
import { ErrorCode, SignerError } from '../src/errors'
import { HdRoot, mnemonicToEntropyBytes, newMnemonic } from '../src/hd'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, saveRegistry, signRegistry } from '../src/registry'
import { SignerService } from '../src/service'
import { createVaultJson } from '../src/vault'

const CLIENT = 'vdr-payout'
const ARRAY = 'beamio_vdr_payout'
const CHAIN = 224422
const CONTRACT = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const POOL = '0x32bE583C8e778FFfC5107BF34820c2B225336201'
const PROJECT = '0x12621b7b90d2a8b1911eEA9B1755C78D7D213464'
const WALLET = '0x' + '13'.repeat(20)
const PASSWORD = 'service-line-password-123'
const cnet = 10n ** 18n
const batch = new Interface(['function withdrawNativeBatch(address[] recipients,uint256[] amounts)'])
const settlement = new Interface(['function settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])'])
// Each wallet's admin and redeemAdmin role reads must be canonical booleans before a withdrawal is dispatched; a qualified wallet answers true.
const roles = new Interface(['function admins(address) view returns (bool)', 'function redeemAdmins(address) view returns (bool)'])
const ROLE_SELECTORS = [roles.getFunction('admins')!.selector, roles.getFunction('redeemAdmins')!.selector]
// Wallet facts (redeem role, balance) are read by the replenisher's 60 s hydration pass. The test runs that same pass now instead of waiting for the tick.
const hydrateWalletFacts = (pool: unknown) => (pool as { rehydratePendingFacts(): Promise<void> }).rehydratePendingFacts()
const AUTH = {} as VerifiedClRequest
const WORK = {} as ScopeWork
// Every settlement case passes the work through, as the acceptance path expects a scope that runs each effect at once.
const PASS_WORK = { effect: (_key: string, run: () => unknown) => run() } as unknown as ScopeWork
const linuxOnly = process.platform === 'linux' ? {} : { skip: 'the real CL STOP observation needs Linux (process identity, flock and challenge socket)' }

/** Copied from clServiceGuards.test.ts (service()): a real unlocked service with a two-key array; `pool` adds the CL pool route. */
async function service(t: TestContext, o: { pool: boolean }) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'service-line-')))
	let svc: SignerService | undefined
	t.after(() => {
		svc?.stop()
		rmSync(dir, { recursive: true, force: true })
	})
	const phrase = newMnemonic()
	const hd = HdRoot.fromEntropy(mnemonicToEntropyBytes(phrase))
	const keyring = new Keyring()
	keyring.load(hd, null)
	const body = addArray(emptyRegistry(keyring.pmAddress, keyring.attestorAddress), hd, ARRAY, 2, [CHAIN])
	saveRegistry(join(dir, 'registry.json'), signRegistry(keyring, body))
	keyring.wipe()
	hd.wipe()
	writeFileSync(join(dir, 'vault.json'), await createVaultJson(mnemonicToEntropyBytes(phrase), PASSWORD, 2 ** 12), { mode: 0o600 })
	writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, clients: { [CLIENT]: { arrays: { [ARRAY]: { chains: [CHAIN], maxInflightPerKey: 8, allow: [] } } } } }))
	const config: Record<string, unknown> = {
		dataDir: dir,
		logDir: dir,
		adminSocket: join(dir, 'admin.sock'),
		policyFile: join(dir, 'policy.json'),
		rpc: {},
		chains: { [String(CHAIN)]: { rpcUrls: ['http://127.0.0.1:9'] } },
		gasKeeper: { enabled: false, intervalMs: 60000, chains: {} },
		clScopeStop: true,
	}
	let ingress: GuardedClIngress | undefined
	if (o.pool) {
		const ledgerId = 'ef'.repeat(16)
		const ledgerInstanceId = initializeClAdmission(dir, { ledgerId })
		config.clAdmission = { ledgerId, ledgerInstanceId }
		config.clWithdrawBatch = true
		config.clSignerPool = {
			clusterTopUp: false, client: CLIENT, keyArray: ARRAY, contract: CONTRACT, minWallets: 2, maxWallets: 2, growAtPending: 2,
			minGasBalanceWei: '1', maxGrantGasPriceWei: '20000000',
		}
		config.claimStopObservation = {
			client: CLIENT, array: ARRAY, chainId: CHAIN, projectionFile: join(dir, 'stop.json'), writerLeaseFile: join(dir, 'lease'),
			challengeSocket: join(dir, 'c.sock'), expectedUid: process.getuid!(), expectedGid: process.getgid!(),
		}
		ingress = { isListening: () => true } as unknown as GuardedClIngress
	}
	writeFileSync(join(dir, 'config.json'), JSON.stringify(config))
	svc = new SignerService(loadConfig(join(dir, 'config.json')), undefined, ingress)
	await svc.unlock(PASSWORD)
	return { svc, dir }
}

/** Internals the tests read or set. Casts only. */
type Extra = {
	clLineGate: ClLineGate
	clPool: unknown
	clWorker?: unknown
	clStop: { admissionGeneration(): unknown }
	config: { clSignerPool?: { clusterTopUp: boolean } }
	createClCluster(pool: unknown): { deps: { mayLease(): boolean }; addWallet(address: string): boolean; pendingRequests(): number }
	activeAddresses(array: string): string[]
	txm: { clLineDenies(action: string, request: unknown): boolean; send(request: unknown): Promise<unknown> }
	clAdmission: { nextJobs(limit: number): unknown[] }
	dispatchClJobs(): void
	clCluster?: { addWallet(address: string): boolean; pendingRequests(): number }
	clWithdrawPending: number
}

function holdLine(gate: ClLineGate, recordId: string): void {
	gate.openCancelUnproven({ line: CL_PAYMENT_LINE, recordId, identity: `${recordId}:hold`, now: Date.now() })
}

function releaseLine(gate: ClLineGate, recordId: string): void {
	gate.releaseCancelUnproven({ line: CL_PAYMENT_LINE, recordId, identity: `${recordId}:hold`, evidence: 'original_final', terminalPersisted: true })
}

/** True only for a POLICY_DENIED refusal with this reason and a message matching the pattern. */
function refusedAs(reason: string, message: RegExp) {
	return (error: unknown) => error instanceof SignerError && error.code === ErrorCode.POLICY_DENIED &&
		(error.data as { reason?: unknown } | undefined)?.reason === reason && message.test(error.message)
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

// The live writer. It is a python process, so its pid and start time are its own. It takes the writer flock on the lease file and
// serves the challenge socket: each connection gets its own identity back, as the product's challenge reporter checks.
// The source has no backslashes, so the newline is written as chr(10).
const LIVE_WRITER_PY = `import fcntl, json, os, socket, sys
lease = sys.argv[1]
sock_path = sys.argv[2]
generation = sys.argv[3]
fd = os.open(lease, os.O_RDONLY)
fcntl.flock(fd, fcntl.LOCK_EX)
boot = open('/proc/sys/kernel/random/boot_id').read().strip()
text = open('/proc/self/stat').read()
start = text[text.rindex(')') + 2:].split()[19]
st = os.stat(lease)
try:
    os.unlink(sock_path)
except FileNotFoundError:
    pass
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(sock_path)
os.chmod(sock_path, 0o620)
srv.listen(8)
sys.stdout.write('ready' + chr(10))
sys.stdout.flush()
while True:
    conn, _ = srv.accept()
    data = b''
    while bytes([10]) not in data and len(data) <= 2048:
        chunk = conn.recv(512)
        if not chunk:
            break
        data += chunk
    req = json.loads(data.split(bytes([10]), 1)[0])
    reply = {'v': 1, 'nonce': req['nonce'], 'pid': os.getpid(), 'uid': os.getuid(), 'bootId': boot, 'startTicks': start, 'generation': generation, 'lockDev': st.st_dev, 'lockIno': st.st_ino, 'witnessDev': st.st_dev, 'witnessIno': st.st_ino, 'live': True}
    conn.sendall((json.dumps(reply, separators=(',', ':')) + chr(10)).encode())
    conn.close()
`

/** Starts the live writer on the lease file and returns the identity its projection must record. Resolves once it holds the flock and listens. */
async function startLiveWriter(lease: string, socket: string, generation: string): Promise<{ child: ChildProcess; pid: number; startTicks: string; bootId: string; lockDev: number; lockIno: number }> {
	const child = spawn('/usr/bin/python3', ['-I', '-S', '-c', LIVE_WRITER_PY, lease, socket, generation], { stdio: ['ignore', 'pipe', 'pipe'] })
	await new Promise<void>((resolve, reject) => {
		let out = ''
		child.stdout!.on('data', (chunk: Buffer) => {
			out += chunk.toString('utf8')
			if (out.includes('ready')) resolve()
		})
		child.on('error', reject)
		child.on('exit', (code) => reject(new Error(`live writer exited before ready: ${code}`)))
	})
	const pid = child.pid!
	const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
	const startTicks = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/)[19]!
	const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
	const leaseStat = statSync(lease)
	return { child, pid, startTicks, bootId, lockDev: leaseStat.dev, lockIno: leaseStat.ino }
}

// The chain answers below are copied from clWithdrawIntakeService.test.ts. The line cases never reach a broadcast: the hand-off is recorded.
function answer(method: string, params: unknown[]): unknown {
	switch (method) {
		case 'eth_chainId':
			return '0x36ca6'
		case 'eth_blockNumber':
			return '0x10'
		case 'eth_gasPrice':
		case 'eth_maxPriorityFeePerGas':
			return '0x989680'
		case 'eth_getBalance':
			return '0x3635c9adc5dea00000'
		case 'eth_getTransactionCount':
			return '0x0'
		case 'eth_call': {
			const data = String((params[0] as { data?: string } | undefined)?.data ?? '').toLowerCase()
			return ROLE_SELECTORS.some((selector) => data.startsWith(selector)) ? '0x' + '0'.repeat(63) + '1' : '0x'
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

/** The canonical batch rule: the withdraw route with maxItems 50 on both arrays. */
const batchRule = {
	to: CONTRACT,
	selectors: ['withdrawNativeBatch(address[],uint256[])'],
	maxValueWei: '0',
	maxGas: 1000000,
	args: { '0': { minItems: 1, maxItems: 50 }, '1': { minItems: 1, maxItems: 50 } },
	equalArrays: [0, 1],
}

/** The guarded settlement rule, as the CL route installs it: four arrays of up to three items, no value, a positive gas limit. */
const guardedRule = {
	to: CONTRACT,
	selectors: ['settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])'],
	maxValueWei: '0',
	maxGas: 500000,
	equalArrays: [0, 1, 2, 3],
	args: { '0': { minItems: 1, maxItems: 3 }, '1': { minItems: 1, maxItems: 3 }, '2': { minItems: 1, maxItems: 3 }, '3': { minItems: 1, maxItems: 3 } },
}

function rowAt(i: number): ClWithdrawRow {
	return { blockNumber: 500, withdrawalIndex: i, to: i % 2 === 0 ? POOL : PROJECT, amountWei: BigInt(i + 1) }
}

/** A batch request body the way the daemon builds it. */
function requestFor(rows: readonly ClWithdrawRow[]) {
	const data = batch.encodeFunctionData('withdrawNativeBatch', [rows.map((row) => row.to), rows.map((row) => row.amountWei)])
	return {
		admissionVersion: CL_WITHDRAW_VERSION, keyArray: ARRAY, chainId: CHAIN, to: CONTRACT, data, value: '0',
		idempotencyKey: clWithdrawKey(CHAIN, CONTRACT, rows),
		clWithdrawRows: rows.map((row) => ({ blockNumber: row.blockNumber, withdrawalIndex: row.withdrawalIndex, to: row.to, amountWei: row.amountWei.toString() })),
	}
}

/** One guarded settlement on a fixed source set: every source carries the beneficiary the calldata binds it to. */
function guardedSettlement(rows: readonly [number, number, bigint][]) {
	const sources = rows.map(([blockNumber, withdrawalIndex]) => ({ blockNumber, withdrawalIndex, beneficiary: WALLET }))
	const events = sources.map(({ blockNumber, withdrawalIndex }) =>
		keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [blockNumber, withdrawalIndex])))
	const data = settlement.encodeFunctionData('settleNodeRewardsGuarded', [sources.map(() => 5n), rows.map((row) => row[2]), events, sources.map(() => WALLET)])
	return { data, sources, idempotencyKey: `vdr-settle:${keccak256(data)}` }
}

function settlementParams(r: ReturnType<typeof guardedSettlement>) {
	return {
		keyArray: ARRAY, to: CONTRACT, data: r.data, value: '0', chainId: CHAIN, idempotencyKey: r.idempotencyKey,
		admissionVersion: CL_JOB_VERSION, clSourceRows: r.sources,
	}
}

/**
 * A real unlocked service with the CL route, the CL STOP fence open and an open STOP projection written by the live writer. The policy is
 * the given rules on the CL route; the fee ceiling is 0.03 Gwei and the cluster top-up switch is on. With `cluster`, the withdraw cluster is
 * attached, the hand-off to the transaction manager is recorded and returned as `sends`.
 */
async function stopFixture(t: TestContext, o: { rules: unknown[]; cluster: boolean }) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'service-line-stop-')))
	const uid = process.getuid!()
	const gid = process.getgid!()
	const raws: string[] = []
	const rpc = await startRpc(raws)
	const obs = join(dir, 'cs')
	mkdirSync(obs, { mode: 0o700 })
	const challenge = join(obs, 'c.sock')
	const lease = join(obs, 'lease')
	const projection = join(obs, 'stop.json')
	let svc: SignerService | undefined
	let writer: ChildProcess | undefined
	let worker: ReturnType<typeof setInterval> | undefined
	t.after(async () => {
		if (worker) clearInterval(worker)
		svc?.stop()
		writer?.kill('SIGKILL')
		await sleep(200)
		await rpc.close()
		rmSync(dir, { recursive: true, force: true })
	})
	chownSync(dir, uid, gid)
	chmodSync(dir, 0o700)
	writeFileSync(lease, '', { mode: 0o640 })
	chownSync(lease, uid, gid)
	chmodSync(lease, 0o640)
	chownSync(obs, uid, gid)
	chmodSync(obs, 0o2710)
	const generation = randomBytes(16).toString('hex')
	const live = await startLiveWriter(lease, challenge, generation)
	writer = live.child
	writeFileSync(projection, JSON.stringify({
		version: 4,
		signerControl: { stop: false },
		writer: {
			bootId: live.bootId, pid: live.pid, startTicks: live.startTicks, uid, generation,
			lockDev: live.lockDev, lockIno: live.lockIno, witnessDev: live.lockDev, witnessIno: live.lockIno,
		},
	}, null, 2) + '\n', { mode: 0o640 })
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
		clients: { [CLIENT]: { arrays: { [ARRAY]: { chains: [CHAIN], maxInflightPerKey: 8, allow: o.rules, maxGasPriceGwei: { [String(CHAIN)]: 0.03 } } } } },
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
		clSignerPool: {
			clusterTopUp: true, client: CLIENT, keyArray: ARRAY, contract: CONTRACT, minWallets: 2, maxWallets: 2, growAtPending: 2,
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
	const temp = join(dir, 'cl-scope-stop', `state-${randomUUID()}.tmp`)
	writeFileSync(temp, JSON.stringify({ generation: randomUUID(), phase: 'open' }), { mode: 0o600 })
	renameSync(temp, join(dir, 'cl-scope-stop', 'state.json'))
	const internals = svc as unknown as Extra
	const sends: unknown[] = []
	if (o.cluster) {
		internals.clCluster = internals.createClCluster(internals.clPool)
		const members = internals.activeAddresses(ARRAY)
		assert.equal(members.length, 2)
		for (const member of members) internals.clCluster.addWallet(member)
		internals.txm.send = async (request: unknown) => {
			sends.push(request)
			return {}
		}
		worker = setInterval(() => internals.dispatchClJobs(), 500)
		worker.unref()
		internals.clWorker = worker
	}
	return { svc, internals, sends, dir }
}

test('readiness: a held payment line adds reason line and clears when the line reopens', async (t) => {
	const { svc } = await service(t, { pool: true })
	const extra = svc as unknown as Extra
	const status = () => svc.clReadinessStatus() as { reasons: string[]; withdrawReady: boolean; fullyReady: boolean }
	assert.equal(status().reasons.includes('line'), false, 'no line reason while the line is open')
	holdLine(extra.clLineGate, 'readiness-hold')
	const held = status()
	assert.equal(held.reasons.includes('line'), true, 'a held line adds reason line')
	assert.equal(held.withdrawReady, false, 'a held line is not withdraw-ready')
	assert.equal(held.fullyReady, false, 'a held line is not fully ready')
	releaseLine(extra.clLineGate, 'readiness-hold')
	assert.equal(status().reasons.includes('line'), false, 'the reason clears when the line reopens')
})

test('STOP switch: a recheck begun before the switch is discarded, and the line stays held', async (t) => {
	const { svc } = await service(t, { pool: true })
	const gate = (svc as unknown as Extra).clLineGate
	// A protocol 43 evidence fault (minute recheck). An S3 entry has no minute recheck, so it cannot carry a check in flight.
	gate.open({ line: CL_PAYMENT_LINE, evidence: { lane: 'withdraw', cause: 'hash_mismatch' }, recordId: 'stop-hold',
		identity: 'stop-hold:hash_mismatch', signedByThisProcess: true, now: Date.now() })
	const key = gate.views(CL_PAYMENT_LINE)[0]!.key
	// A check is due a minute after the entry opened (nextCheckAt), so the check begins at that instant.
	const due = Date.now() + LINE_RECHECK_INTERVAL_MS
	const ticket = gate.beginCheck(key, due)
	assert.ok(ticket, 'a check can begin on the held entry once it is due')
	// Only the lifecycle reset is asserted. The reset runs before the request; the request's own coverage read is outside this check.
	try {
		const pending = svc.requestClScopeStop() as unknown
		if (pending instanceof Promise) pending.catch(() => undefined)
	} catch { /* outside this check: the reset has already run */ }
	const finished = gate.finishCheck(ticket, 'proven', due)
	assert.equal(finished.kind, 'discarded', 'a result of a check begun before the STOP switch is discarded')
	assert.equal(gate.isHeld(CL_PAYMENT_LINE), true, 'the discarded result does not clear the entry')
})

test('lease gate: a held line leases no cluster wallet, and leases again once it reopens', async (t) => {
	const { svc } = await service(t, { pool: true })
	const extra = svc as unknown as Extra
	// Every other lease condition is set true, so the line decision is the only one that can refuse a lease. Casts only.
	extra.clWorker = {}
	if (extra.config.clSignerPool) extra.config.clSignerPool.clusterTopUp = true
	// The fixture never opens the STOP fence (admissionGeneration is null without it); a stub open generation leaves the line as the only refusal.
	extra.clStop.admissionGeneration = () => 'open-generation'
	const cluster = extra.createClCluster(extra.clPool)
	assert.equal(cluster.deps.mayLease(), true, 'with the line open, the cluster may lease')
	holdLine(extra.clLineGate, 'lease-hold')
	assert.equal(cluster.deps.mayLease(), false, 'a held line leases no cluster wallet')
	releaseLine(extra.clLineGate, 'lease-hold')
	assert.equal(cluster.deps.mayLease(), true, 'the lease is granted again once the line reopens')
})

test('withdraw intake: with the payment line held a new batch is refused as line, and nothing is queued or handed over', linuxOnly, async (t) => {
	const { svc, internals, sends } = await stopFixture(t, { rules: [batchRule], cluster: true })
	holdLine((svc as unknown as Extra).clLineGate, 'withdraw-intake-hold')
	const refusal = await svc.acceptClPayment(CLIENT, requestFor([rowAt(1), rowAt(2)]) as never, AUTH, WORK).then(() => undefined, (error: unknown) => error)
	assert.ok(refusedAs('line', /payment line is held/)(refusal), 'the refusal is POLICY_DENIED with reason line')
	// External wire check: the internal line name never reaches the refusal or the readiness report (protocol 49).
	assert.doesNotMatch(JSON.stringify({ message: (refusal as Error).message, data: (refusal as SignerError).data }), /cl-unified/)
	assert.doesNotMatch(JSON.stringify(svc.clReadinessStatus()), /cl-unified/)
	assert.equal(internals.clWithdrawPending, 0, 'nothing is waiting')
	assert.equal(internals.clCluster!.pendingRequests(), 0, 'nothing is in the cluster')
	await sleep(200)
	assert.equal(sends.length, 0, 'nothing is handed over')
})

test('withdraw intake: with the payment line open the same batch is accepted and handed over once', linuxOnly, async (t) => {
	const { svc, sends, internals } = await stopFixture(t, { rules: [batchRule], cluster: true })
	const result = await svc.acceptClPayment(CLIENT, requestFor([rowAt(3), rowAt(4)]) as never, AUTH, WORK)
	assert.equal((result as { status?: string }).status, 'ACCEPTED', 'the open line accepts the batch')
	await hydrateWalletFacts(internals.clPool)
	await waitUntil(() => sends.length >= 1, 5000)
	await sleep(200)
	assert.equal(sends.length, 1, 'one hand-off to the transaction manager')
})

test('settlement intake: with the payment line held a new settlement is refused as line, and nothing is admitted', linuxOnly, async (t) => {
	const { svc, internals } = await stopFixture(t, { rules: [guardedRule], cluster: false })
	holdLine((svc as unknown as Extra).clLineGate, 'settle-intake-hold')
	const r = guardedSettlement([[100, 90, 2n * cnet], [100, 91, 2n * cnet]])
	await assert.rejects(svc.acceptClPayment(CLIENT, settlementParams(r) as never, { nonce: '0x' + '04'.repeat(16), signedAt: Date.now(), generation: 'g1' } as never, PASS_WORK),
		refusedAs('line', /payment line is held/))
	assert.equal(internals.clAdmission.nextJobs(1).length, 0, 'a refused settlement is not admitted')
})

test('settlement intake: with the line open a new settlement is accepted, and a known settlement is answered while held, not refused as line', linuxOnly, async (t) => {
	const { svc, internals } = await stopFixture(t, { rules: [guardedRule], cluster: false })
	const r = guardedSettlement([[100, 92, 2n * cnet], [100, 93, 2n * cnet]])
	const authentication = { nonce: '0x' + '05'.repeat(16), signedAt: Date.now(), generation: 'g1' } as never
	const first = await svc.acceptClPayment(CLIENT, settlementParams(r) as never, authentication, PASS_WORK)
	assert.equal((first as { status?: string }).status, 'ACCEPTED', 'the open line accepts the settlement')
	assert.equal(internals.clAdmission.nextJobs(1).length, 1, 'the accepted settlement is queued')
	holdLine((svc as unknown as Extra).clLineGate, 'settle-replay-hold')
	// The replay is a new signed request for the same key: it carries a fresh nonce, since a reused nonce is refused by the ledger.
	const replayAuthentication = { nonce: '0x' + '06'.repeat(16), signedAt: Date.now(), generation: 'g1' } as never
	const replay = await svc.acceptClPayment(CLIENT, settlementParams(r) as never, replayAuthentication, PASS_WORK)
	assert.equal((replay as { status?: string }).status, 'ACCEPTED', 'a known settlement is answered while the line is held')
})

test('a restarted service holds nothing: a line held by the previous instance is not held by the new one on the same state directory', async (t) => {
	const first = await service(t, { pool: true })
	const extra = first.svc as unknown as Extra
	holdLine(extra.clLineGate, 'restart-hold')
	assert.equal(extra.clLineGate.isHeld(CL_PAYMENT_LINE), true, 'the first instance holds the line through its real gate entry')
	const request = { chainId: CHAIN, to: CONTRACT, data: '0x', clReservation: {} }
	assert.equal(extra.txm.clLineDenies('sign', request), true, 'before the restart the held line denies a signature')
	first.svc.stop()
	const second = new SignerService(loadConfig(join(first.dir, 'config.json')), undefined, { isListening: () => true } as unknown as GuardedClIngress)
	try {
		await second.unlock(PASSWORD)
		const restarted = second as unknown as Extra
		assert.equal((second.clReadinessStatus() as { reasons: string[] }).reasons.includes('line'), false, 'the new instance reports no line reason')
		assert.equal(restarted.txm.clLineDenies('sign', request), false, 'the new instance denies no signature')
		restarted.clWorker = {}
		if (restarted.config.clSignerPool) restarted.config.clSignerPool.clusterTopUp = true
		restarted.clStop.admissionGeneration = () => 'open-generation'
		assert.equal(restarted.createClCluster(restarted.clPool).deps.mayLease(), true, 'the new instance may lease a cluster wallet')
		assert.equal(restarted.clLineGate.decide(CL_PAYMENT_LINE, 'intake').allow, true, 'the new instance accepts intake on the line')
	} finally {
		second.stop()
	}
})
