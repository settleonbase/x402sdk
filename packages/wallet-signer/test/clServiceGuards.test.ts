/**
 * Guards on the event-driven cluster paths and the locked, PM and batch paths. The service here is real and unlocked; it has no RPC server,
 * no worker and no gas keeper, so no chain read succeeds and no timer runs. Each test names the guard it covers.
 */
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { connect } from 'node:net'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Interface } from 'ethers'
import { ClCompletionWaiters } from '../src/clCompletionWaiters'
import { initializeClAdmission } from '../src/clAdmission'
import { loadConfig } from '../src/config'
import { ErrorCode } from '../src/errors'
import { HdRoot, mnemonicToEntropyBytes, newMnemonic } from '../src/hd'
import { Keyring } from '../src/keyring'
import type { GuardedClIngress } from '../src/clPaymentIngress'
import { addArray, emptyRegistry, saveRegistry, signRegistry } from '../src/registry'
import { startAdminServer } from '../src/adminServer'
import { CLUSTER_RETRY_MIN_INTERVAL_MS } from '../src/gasKeeper'
import { SignerService } from '../src/service'
import { createVaultJson } from '../src/vault'

const CLIENT = 'vdr-payout'
const ARRAY = 'beamio_vdr_payout'
const CHAIN = 224422
const CONTRACT = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const PASSWORD = 'service-guards-password-123'
const RECIPIENT = '0x000000000000000000000000000000000000dEaD'
const HASH = `0x${'9'.repeat(64)}`
const BLOCK = `0x${'6'.repeat(64)}`
/** A cluster wallet whose top-up hold stays open: its top-up is refused, so it is not funded and not admitted to the cluster. */
const HELD_TOPUP = '0x00000000000000000000000000000000000000c1'
/** The gas keeper members the readiness and transaction queries must leave alone. Casts only. */
type GasKeeperProbe = {
	lastSweepAt?: number
	deferredSweep?: { unscoped: boolean; excepts: Set<string> }
	clusterTopUpEnabled: boolean
	holdClusterWallet(address: string): Promise<void>
	retryClusterHolds(except?: string): void
	runSweep(skip: string | undefined): void
	attemptClusterHold(address: string): void
}
const batch = new Interface(['function withdrawNativeBatch(address[] recipients,uint256[] amounts)'])
const BATCH_DATA = batch.encodeFunctionData('withdrawNativeBatch', [[RECIPIENT], [1n]])

type ServiceOptions = { pool: boolean; scopeStop?: boolean }

/** A real SignerService, unlocked, with one array of two keys on chain 224422. `pool` adds the CL pool route (which needs the STOP switch on). */
async function service(t: TestContext, o: ServiceOptions) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'service-guards-')))
	// One hook, in this order: the service writes its audit on stop, so it stops before the directory is removed.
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
		// A closed local port: a chain read fails at once and is caught where it is made. No RPC server is needed.
		chains: { [String(CHAIN)]: { rpcUrls: ['http://127.0.0.1:9'] } },
		gasKeeper: { enabled: false, intervalMs: 60000, chains: {} },
		clScopeStop: o.scopeStop ?? true,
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
			challengeSocket: join(dir, 'challenge.sock'), expectedUid: process.getuid!(), expectedGid: process.getgid!(),
		}
		ingress = { isListening: () => true } as unknown as GuardedClIngress
	}
	writeFileSync(join(dir, 'config.json'), JSON.stringify(config))
	svc = new SignerService(loadConfig(join(dir, 'config.json')), undefined, ingress)
	await svc.unlock(PASSWORD)
	return { svc, dir }
}

/** The internals the tests read: the pool, the cluster, the registry and the transaction manager. Casts only; no production path changes. */
type ClusterLike = {
	addWallet(address: string): boolean
	run<T>(key: string, run: (wallet: string, lease: { occupy(): void }) => Promise<T>, accepts?: (wallet: string) => boolean): Promise<T>
}
type Internals = {
	registry: { pm: string; arrays: { name: string; addresses?: string[] }[] }
	clPool: unknown
	clCluster?: ClusterLike
	activeAddresses(array: string): string[]
	createClCluster(pool: unknown): ClusterLike
	txm: {
		records: Map<string, Record<string, unknown>>
		state(chainId: number, address: string): { inflight: Set<string> }
		trackAfterReceipt(ctx: unknown, rec: Record<string, unknown>, work?: unknown): Promise<void>
		verifyPreviousTransaction(record: Record<string, unknown>): void
		inflightCount(chainId: number, address: string): number
	}
}

const internalsOf = (svc: SignerService) => svc as unknown as Internals

// The waiter re-reads the in-flight count on each event and arms no timer.

/** Counts the timers armed in the window (setTimeout and setInterval). Restores the originals when `restore` is called. */
function countTimers() {
	const original = { setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval }
	const counter = {
		count: 0,
		restore() {
			globalThis.setTimeout = original.setTimeout
			globalThis.setInterval = original.setInterval
		},
	}
	globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => { counter.count++; return original.setTimeout(...args) }) as unknown as typeof setTimeout
	globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => { counter.count++; return original.setInterval(...args) }) as unknown as typeof setInterval
	return counter
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

test('a cluster completion waits on events and arms no timer: an event on a busy wallet does not wake it', async () => {
	const inflight = new Map<string, number>([['0xwallet', 2], ['0xother', 1]])
	const waiters = new ClCompletionWaiters((wallet) => inflight.get(wallet) ?? 0)
	const timers = countTimers()
	try {
		let done = false
		const waiting = waiters.untilIdle('0xwallet').then(() => { done = true })
		for (let i = 0; i < 5; i++) waiters.notify()
		assert.equal(timers.count, 0, 'no timer was armed while waiting, before the loop turns')
		await flush()
		assert.equal(done, false, 'five events while the wallet is busy wake nothing')
		inflight.set('0xwallet', 1)
		waiters.notify()
		await flush()
		assert.equal(done, false, 'one transaction still in flight')
		inflight.set('0xwallet', 0)
		waiters.notify()
		await waiting
		assert.equal(waiters.pending, 0)
		assert.equal(timers.count, 0, 'no timer was armed while waiting')
	} finally {
		timers.restore()
	}
})

// A locked service answers readiness as not ready, with the reason `locked`, and reads no pool state.
test('readiness while locked is a not-ready answer with reason locked and reads no registry', async (t) => {
	const { svc } = await service(t, { pool: true })
	const open = svc.clReadinessStatus() as { reasons: string[] }
	assert.equal(open.reasons.includes('locked'), false)
	svc.lock('service-guards-lock')
	const locked = svc.clReadinessStatus() as { withdrawReady: boolean; fullyReady: boolean; reasons: string[]; expansion: unknown }
	assert.equal(locked.withdrawReady, false)
	assert.equal(locked.fullyReady, false)
	assert.equal(locked.reasons.includes('locked'), true)
	assert.equal(locked.expansion, null, 'the expansion block needs the registry, so it is null while locked')
})

// The PM stays excluded from the cluster while locked, including after the lock, as admitClWallet's await can span it.
test('the PM is refused as a cluster member while locked, from the address cached at unlock', async (t) => {
	const { svc } = await service(t, { pool: true })
	const internals = internalsOf(svc)
	const cluster = internals.createClCluster(internals.clPool)
	const pm = internals.registry.pm
	svc.lock('service-guards-lock')
	assert.throws(() => cluster.addWallet(pm), { code: ErrorCode.POLICY_DENIED })
})

// A child that waits in the cluster is counted once. Three queued children, two of them waiting in the cluster, and one other cluster request:
// (3 - 2) queued children plus 3 cluster requests = 4. A naive sum gives 5.
test('Q_sign counts a child waiting in the cluster once, as its cluster request', async (t) => {
	const { svc, dir } = await service(t, { pool: true })
	const internals = internalsOf(svc)
	const db = new DatabaseSync(join(dir, 'cl-admission.sqlite'))
	db.exec('PRAGMA foreign_keys = OFF')
	for (const childId of ['child-a', 'child-b', 'child-c']) {
		db.prepare("INSERT INTO children (client, payment_key, child_id, indexes, state) VALUES (?, ?, ?, ?, 'queued')").run(CLIENT, 'pk-service-guards', childId, '[0]')
	}
	db.close()
	internals.clCluster = internals.createClCluster(internals.clPool)
	const cluster = internals.clCluster!
	const never = () => false
	void cluster.run('child-a', async () => undefined, never)
	void cluster.run('child-b', async () => undefined, never)
	void cluster.run('withdraw-service-guards', async () => undefined, never)
	const answer = svc.clReadinessStatus() as { expansion: { queue: number } }
	assert.equal(answer.expansion.queue, 4)
})

// The batch selector is refused by direct sends and signs, whatever the STOP switch says.
test('direct sendTransaction and signTransaction refuse the batch withdraw selector whether the STOP switch is on or off', async (t) => {
	for (const scopeStop of [false, true]) {
		const { svc } = await service(t, { pool: false, scopeStop })
		const member = internalsOf(svc).activeAddresses(ARRAY)[0]!
		// The refusal texts are the existing ones (a test pins the sendTransaction text): the batch selector gets the same refusal as the switched-on path.
		await assert.rejects(
			svc.sendTransaction(CLIENT, { keyArray: ARRAY, chainId: String(CHAIN), to: CONTRACT, data: BATCH_DATA, value: '0' } as never),
			(error: unknown) => /authenticated guarded admission/.test((error as Error).message),
			`sendTransaction with clScopeStop ${scopeStop}`,
		)
		await assert.rejects(
			svc.signTransaction(CLIENT, { from: member, to: CONTRACT, data: BATCH_DATA, chainId: CHAIN, nonce: 0, gasLimit: 100000, value: 0, type: 2, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n }),
			(error: unknown) => /durable admission/.test((error as Error).message),
			`signTransaction with clScopeStop ${scopeStop}`,
		)
	}
})

// A batch record whose nonce another transaction took is STUCK, and it is not replayed. The replay used to return first.
test('a batch withdraw whose nonce another transaction took becomes STUCK and is not replayed', async (t) => {
	const { svc } = await service(t, { pool: false })
	const internals = internalsOf(svc)
	const from = internals.activeAddresses(ARRAY)[0]!
	// The journal check needs the wallet's own signed bytes, which this fixture does not hold. The check is not what this test is about, so it is stubbed
	// on this instance only. The nonce identification and the replay order are the real code.
	internals.txm.verifyPreviousTransaction = () => undefined
	const rec: Record<string, unknown> = {
		id: 'service-guards-batch', client: CLIENT, array: ARRAY, chainId: CHAIN, from, to: CONTRACT, data: BATCH_DATA, nonce: 5, hash: HASH, hashes: [HASH],
		raw: '0x02', status: 'sent', resends: 0, createdAt: 0, updatedAt: 0, lastSentAt: 0, method: 'cl.withdrawNativeBatch', idempotencyKey: 'service-guards-key',
	}
	internals.txm.records.set(rec.id as string, rec)
	internals.txm.state(CHAIN, from).inflight.add(rec.id as string)
	let broadcasts = 0
	const provider = {
		getTransactionCount: async () => 6,
		getTransaction: async () => null,
		getTransactionReceipt: async () => null,
		broadcastTransaction: async () => { broadcasts++; return null },
	}
	// No work scope is passed: the old replay branch returned on that before any stuck check.
	await internals.txm.trackAfterReceipt({ provider, cfg: { resendAfterMs: 0, maxResends: 3 } }, rec)
	assert.equal(internals.txm.records.get(rec.id as string)?.status, 'stuck')
	assert.equal(broadcasts, 0, 'the taken nonce is not replayed')
	assert.equal(internals.txm.inflightCount(CHAIN, from), 0, 'the wallet no longer waits on this record')
})

/** A batch withdraw record whose nonce the account has used, for the STUCK tests below (the same shape as the STUCK test above). */
function batchRecord(from: string, id: string): Record<string, unknown> {
	return {
		id, client: CLIENT, array: ARRAY, chainId: CHAIN, from, to: CONTRACT, data: BATCH_DATA, nonce: 5, hash: HASH, hashes: [HASH],
		raw: '0x02', status: 'sent', resends: 0, createdAt: '2026-12-06T00:00:00.000Z', updatedAt: '2026-12-06T00:00:00.000Z', lastSentAt: 0, method: 'cl.withdrawNativeBatch', idempotencyKey: `${id}-key`,
	}
}

async function settle(): Promise<void> {
	for (let i = 0; i < 30; i++) await flush()
}

test('a batch withdraw that becomes STUCK wakes the cluster completion that waits on its wallet', async (t) => {
	const { svc } = await service(t, { pool: false })
	const internals = internalsOf(svc)
	const from = internals.activeAddresses(ARRAY)[0]!
	internals.txm.verifyPreviousTransaction = () => undefined
	const rec = batchRecord(from, 'stuck-wake')
	internals.txm.records.set(rec.id as string, rec)
	internals.txm.state(CHAIN, from).inflight.add(rec.id as string)
	const provider = {
		getTransactionCount: async () => 6,
		getTransaction: async () => null,
		getTransactionReceipt: async () => null,
		broadcastTransaction: async () => null,
	}
	const completion = (internals as unknown as { clCompletion: { untilIdle(wallet: string): Promise<void> } }).clCompletion
	let woke = false
	void completion.untilIdle(from).then(() => { woke = true })
	await settle()
	assert.equal(woke, false, 'the record is still in flight, so the completion keeps waiting')
	await internals.txm.trackAfterReceipt({ provider, cfg: { resendAfterMs: 0, maxResends: 3 } }, rec)
	await settle()
	assert.equal(internals.txm.records.get(rec.id as string)?.status, 'stuck')
	assert.equal(woke, true, 'the STUCK mark releases the in-flight count, and the waiting completion resolves')
})

test('a batch withdraw whose nonce was taken, with a receipt of its own hash visible, is not STUCK and is settled by the mined path', async (t) => {
	const { svc } = await service(t, { pool: false })
	const internals = internalsOf(svc)
	const from = internals.activeAddresses(ARRAY)[0]!
	internals.txm.verifyPreviousTransaction = () => undefined
	const rec = batchRecord(from, 'receipt-visible')
	internals.txm.records.set(rec.id as string, rec)
	internals.txm.state(CHAIN, from).inflight.add(rec.id as string)
	const receipt = { hash: HASH, from, to: CONTRACT, status: 1, blockNumber: 10, blockHash: BLOCK, gasUsed: 21000n, gasPrice: 1n, logs: [] }
	let broadcasts = 0
	const provider = {
		getTransactionCount: async () => 6,
		// The node cannot find the transaction (it is behind, or its index is pruned), but the receipt of its hash is visible.
		getTransaction: async () => null,
		getTransactionReceipt: async (hash: string) => (hash === HASH ? receipt : null),
		getBlock: async (tag: unknown) => (tag === 'finalized' ? { number: 20 } : { number: 10, hash: BLOCK }),
		broadcastTransaction: async () => { broadcasts++; return null },
	}
	const ctx = { provider, cfg: { resendAfterMs: 0, maxResends: 3 } }
	await internals.txm.trackAfterReceipt(ctx, rec)
	assert.equal(internals.txm.records.get(rec.id as string)?.status, 'sent', 'a visible receipt prevents the STUCK mark')
	assert.equal(broadcasts, 0, 'the taken nonce is not replayed')
	assert.equal(internals.txm.inflightCount(CHAIN, from), 1, 'the record still counts until its receipt is settled')
	// The next pass reads the same receipt through the mined path.
	;(internals.txm as unknown as { chains: Map<number, unknown> }).chains.set(CHAIN, ctx)
	await (internals.txm as unknown as { track(record: Record<string, unknown>): Promise<void> }).track(rec)
	assert.equal(internals.txm.records.get(rec.id as string)?.status, 'mined')
	assert.equal(internals.txm.inflightCount(CHAIN, from), 0)
})

test('a batch withdraw whose nonce was taken, with a receipt of its own hash that does not match the record, is STUCK and is not resent', async (t) => {
	const { svc } = await service(t, { pool: false })
	const internals = internalsOf(svc)
	const from = internals.activeAddresses(ARRAY)[0]!
	internals.txm.verifyPreviousTransaction = () => undefined
	const rec = batchRecord(from, 'receipt-mismatch')
	internals.txm.records.set(rec.id as string, rec)
	internals.txm.state(CHAIN, from).inflight.add(rec.id as string)
	// The receipt of the record's own hash names another sender, so track skips it. Before this check the record stayed sent for ever.
	const other = '0x000000000000000000000000000000000000bEEF'
	const receipt = { hash: HASH, from: other, to: CONTRACT, status: 1, blockNumber: 10, blockHash: BLOCK, gasUsed: 21000n, gasPrice: 1n, logs: [] }
	let broadcasts = 0
	const provider = {
		getTransactionCount: async () => 6,
		getTransaction: async () => null,
		getTransactionReceipt: async (hash: string) => (hash === HASH ? receipt : null),
		getBlock: async (tag: unknown) => (tag === 'finalized' ? { number: 20 } : { number: 10, hash: BLOCK }),
		broadcastTransaction: async () => { broadcasts++; return null },
	}
	const alerter = (internals.txm as unknown as { alerter: { send(...args: unknown[]): void } }).alerter
	const alerts = t.mock.method(alerter, 'send')
	await internals.txm.trackAfterReceipt({ provider, cfg: { resendAfterMs: 0, maxResends: 3 } }, rec)
	assert.equal(internals.txm.records.get(rec.id as string)?.status, 'stuck', 'a receipt that fails the track checks does not hold the record in sent')
	assert.equal(broadcasts, 0, 'the record is not resent')
	assert.equal(internals.txm.inflightCount(CHAIN, from), 0, 'the wallet no longer waits on this record')
	assert.ok(alerts.mock.calls.some((call) => call.arguments[0] === 'critical' && String(call.arguments[1]).startsWith('receipt:')), 'a critical alert names the receipt')
})

test('a batch withdraw that becomes STUCK still announces the in-flight release when the journal write fails', async (t) => {
	const { svc } = await service(t, { pool: false })
	const internals = internalsOf(svc)
	const from = internals.activeAddresses(ARRAY)[0]!
	internals.txm.verifyPreviousTransaction = () => undefined
	const rec = batchRecord(from, 'stuck-save-fails')
	internals.txm.records.set(rec.id as string, rec)
	internals.txm.state(CHAIN, from).inflight.add(rec.id as string)
	const provider = {
		getTransactionCount: async () => 6,
		getTransaction: async () => null,
		getTransactionReceipt: async () => null,
		broadcastTransaction: async () => null,
	}
	;(internals.txm as unknown as { save(record: unknown): void }).save = () => { throw new Error('journal write failed') }
	const completion = (internals as unknown as { clCompletion: { untilIdle(wallet: string): Promise<void> } }).clCompletion
	let woke = false
	void completion.untilIdle(from).then(() => { woke = true })
	await settle()
	assert.equal(woke, false, 'the record is still in flight, so the completion keeps waiting')
	await assert.rejects(internals.txm.trackAfterReceipt({ provider, cfg: { resendAfterMs: 0, maxResends: 3 } }, rec), /journal write failed/)
	await settle()
	assert.equal(woke, true, 'the in-flight release is announced even though the save threw')
})

test('a transaction query and a readiness query run no sweep and read no chain, even with a deferred sweep and a held wallet', async (t) => {
	const { svc } = await service(t, { pool: true })
	const keeper = (svc as unknown as { gasKeeper: GasKeeperProbe }).gasKeeper
	const txm = (svc as unknown as { txm: { provider(chainId: number): unknown } }).txm
	void keeper.holdClusterWallet(HELD_TOPUP)
	await settle()
	// The window has passed since the last sweep, and one sweep was deferred inside it. A read used to run that sweep.
	keeper.clusterTopUpEnabled = true
	keeper.lastSweepAt = Date.now() - CLUSTER_RETRY_MIN_INTERVAL_MS - 1
	keeper.deferredSweep = { unscoped: true, excepts: new Set<string>() }
	const sweeps = t.mock.method(keeper, 'runSweep')
	const attempts = t.mock.method(keeper, 'attemptClusterHold')
	const chain = t.mock.method(txm, 'provider')
	svc.getClReadiness(CLIENT, true)
	svc.getTransaction(CLIENT, { idempotencyKey: 'no-such-key' })
	await settle()
	assert.equal(sweeps.mock.callCount(), 0, 'neither query runs a sweep')
	assert.equal(attempts.mock.callCount(), 0, 'neither query attempts a held wallet')
	assert.equal(chain.mock.callCount(), 0, 'neither query reads the chain')
	assert.notEqual(keeper.deferredSweep, undefined, 'the deferred sweep waits for the next inbound event')
})

test('an unlock inside the sweep window still runs its sweep at once, and is not merged into the window', async (t) => {
	const { svc } = await service(t, { pool: true })
	const internals = internalsOf(svc)
	internals.clCluster ??= internals.createClCluster(internals.clPool)
	const keeper = (svc as unknown as { gasKeeper: GasKeeperProbe }).gasKeeper
	void keeper.holdClusterWallet(HELD_TOPUP)
	await settle()
	// A sweep has just run, so the window is open when the unlock arrives.
	keeper.retryClusterHolds()
	await settle()
	svc.lock('service-guards-unlock')
	const sweeps = t.mock.method(keeper, 'runSweep')
	// Admitting each member reads the chain and is not under test here; its reads would outlive the test.
	t.mock.method(svc as unknown as { admitClWallet(wallet: string): void }, 'admitClWallet', () => undefined)
	await svc.unlock(PASSWORD)
	await settle()
	assert.equal(sweeps.mock.callCount(), 1, 'the unlock sweep runs at once, although a sweep ran inside the window just before it')
})

/** One admin request over the admin socket: one JSON line in, one JSON line out. */
function adminCommand(path: string, cmd: string): Promise<{ ok: boolean; error?: string; result?: unknown }> {
	return new Promise((resolve, reject) => {
		const sock = connect(path)
		let buf = ''
		sock.setEncoding('utf8')
		sock.on('data', (chunk: string) => {
			buf += chunk
			const nl = buf.indexOf('\n')
			if (nl < 0) return
			sock.end()
			resolve(JSON.parse(buf.slice(0, nl)))
		})
		sock.on('error', reject)
		sock.write(`${JSON.stringify({ cmd })}\n`)
	})
}

test('the admin gas run sweeps held top-ups once inside the window, with the gas keeper disabled and then enabled', async (t) => {
	const { svc, dir } = await service(t, { pool: true })
	const keeper = (svc as unknown as { gasKeeper: GasKeeperProbe }).gasKeeper
	void keeper.holdClusterWallet(HELD_TOPUP)
	await settle()
	keeper.retryClusterHolds()
	await settle()
	const sockPath = join(dir, 'gas.sock')
	const srv = startAdminServer(svc, sockPath, 0o600)
	await new Promise<void>((resolve) => srv.on('listening', () => resolve()))
	try {
		const sweeps = t.mock.method(keeper, 'runSweep')
		const disabled = await adminCommand(sockPath, 'gas.run')
		assert.equal(disabled.ok, false, 'a disabled gas keeper still refuses the gas run')
		assert.match(String(disabled.error), /gas keeper is disabled/)
		assert.equal(sweeps.mock.callCount(), 1, 'the gas run sweeps inside the window before it refuses a disabled keeper')
		;(svc.config.gasKeeper as { enabled: boolean }).enabled = true
		const enabled = await adminCommand(sockPath, 'gas.run')
		assert.equal(enabled.ok, true, 'with the keeper enabled the gas run succeeds')
		assert.equal(sweeps.mock.callCount(), 2, 'and it sweeps once more before returning the status')
		await settle()
	} finally {
		await new Promise<void>((resolve) => srv.close(() => resolve()))
	}
})
