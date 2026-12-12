/**
 * Guards on the event-driven cluster paths and the locked, PM and batch paths. The service here is real and unlocked; it has no RPC server,
 * no worker and no gas keeper, so no chain read succeeds and no timer runs. Each test names the guard it covers.
 */
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { connect } from 'node:net'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { FeeData, Interface, Transaction } from 'ethers'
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
import { WalletCluster } from '../src/walletCluster'
import { SignerService } from '../src/service'
import { createVaultJson } from '../src/vault'

const CLIENT = 'vdr-payout'
const ARRAY = 'beamio_vdr_payout'
const CHAIN = 224422
const CONTRACT = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const PASSWORD = 'service-guards-password-123'
const RECIPIENT = '0x000000000000000000000000000000000000dEaD'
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
const guarded = new Interface(['function settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])'])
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
	keyring: Keyring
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

test('a queued second request refreshes its qualification when it becomes the FIFO head', async () => {
	const cluster = new WalletCluster({ completion: async () => undefined })
	cluster.addWallet('0xwallet')
	let releaseFirst!: () => void
	const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
	const first = cluster.run('first', async () => { await firstGate })
	await flush()
	let eligible = false
	let refreshes = 0
	let sent = 0
	const second = cluster.run('second', async () => { sent++ }, () => eligible, async () => {
		refreshes++
		eligible = true
	})
	await flush()
	assert.equal(refreshes, 1, 'the successor is freshly assessed as soon as it becomes the queue head')
	releaseFirst()
	await Promise.all([first, second])
	assert.equal(sent, 1)
	assert.equal(refreshes, 1, 'the fresh snapshot is reused until its version changes')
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
	const rec = batchRecord(internals, 'service-guards-batch')
	const from = String(rec.from)
	internals.txm.verifyPreviousTransaction = () => undefined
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
	assert.equal(internals.txm.inflightCount(CHAIN, from), 1, 'STUCK keeps the nonce occupied pending trusted evidence')
})

/** A batch withdraw record whose nonce the account has used, for the STUCK tests below (the same shape as the STUCK test above). */
function batchRecord(internals: Internals, id: string): Record<string, unknown> {
	const from = internals.activeAddresses(ARRAY)[0]!
	const raw = internals.keyring.signTransaction(from, Transaction.from({ chainId: CHAIN, nonce: 5, type: 2, to: CONTRACT,
		data: BATCH_DATA, value: 0n, gasLimit: 200_000n, maxFeePerGas: 4n, maxPriorityFeePerGas: 1n }))
	const signed = Transaction.from(raw)
	return {
		id, client: CLIENT, array: ARRAY, chainId: CHAIN, from, to: CONTRACT, data: BATCH_DATA, value: '0', gasLimit: '200000', type: 2,
		maxFeePerGas: '4', maxPriorityFeePerGas: '1', nonce: 5, hash: signed.hash, hashes: [signed.hash], raw,
		status: 'sent', resends: 0, createdAt: '2026-12-06T00:00:00.000Z', updatedAt: '2026-12-06T00:00:00.000Z', lastSentAt: 0, method: 'cl.withdrawNativeBatch', idempotencyKey: `${id}-key`,
	}
}

async function settle(): Promise<void> {
	for (let i = 0; i < 30; i++) await flush()
}

test('a batch withdraw that becomes STUCK keeps the cluster completion waiting on its wallet', async (t) => {
	const { svc } = await service(t, { pool: false })
	const internals = internalsOf(svc)
	const from = internals.activeAddresses(ARRAY)[0]!
	internals.txm.verifyPreviousTransaction = () => undefined
	const rec = batchRecord(internals, 'stuck-wake')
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
	assert.equal(woke, false, 'STUCK retains the in-flight count, so the waiting completion stays blocked')
	assert.equal(internals.txm.inflightCount(CHAIN, from), 1)
})

test('a batch withdraw whose nonce was taken, with a receipt of its own hash visible, is not STUCK and is settled by the mined path',
	{ skip: process.platform === 'linux' && existsSync('/usr/bin/flock') ? false : 'requires Linux and /usr/bin/flock' }, async (t) => {
	const { svc } = await service(t, { pool: false })
	const internals = internalsOf(svc)
	const from = internals.activeAddresses(ARRAY)[0]!
	internals.txm.verifyPreviousTransaction = () => undefined
	const rec = batchRecord(internals, 'receipt-visible')
	Object.assign(rec, { value: '0', gasLimit: '200000', type: 2, maxFeePerGas: '4', maxPriorityFeePerGas: '1' })
	const raw = internals.keyring.signTransaction(from, Transaction.from({ chainId: CHAIN, nonce: 5, type: 2, to: CONTRACT,
		data: BATCH_DATA, value: 0n, gasLimit: 200_000n, maxFeePerGas: 4n, maxPriorityFeePerGas: 1n }))
	const signedPayment = Transaction.from(raw)
	rec.raw = raw
	rec.hash = signedPayment.hash!
	rec.hashes = [signedPayment.hash!]
	internals.txm.records.set(rec.id as string, rec)
	internals.txm.state(CHAIN, from).inflight.add(rec.id as string)
	const receipt = { hash: signedPayment.hash!, from, to: CONTRACT, status: 1, blockNumber: 10, blockHash: BLOCK, gasUsed: 21000n, gasPrice: 1n, logs: [] }
	let broadcasts = 0
	const provider = {
		getTransactionCount: async () => 6,
		// The node cannot find the transaction (it is behind, or its index is pruned), but the receipt of its hash is visible.
		getTransaction: async () => null,
		getTransactionReceipt: async (hash: string) => (hash === signedPayment.hash ? receipt : null),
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
	const rec = batchRecord(internals, 'receipt-mismatch')
	internals.txm.records.set(rec.id as string, rec)
	internals.txm.state(CHAIN, from).inflight.add(rec.id as string)
	// The receipt of the record's own hash names another sender, so track skips it. Before this check the record stayed sent for ever.
	const other = '0x000000000000000000000000000000000000bEEF'
	const ownHash = String(rec.hash)
	const receipt = { hash: ownHash, from: other, to: CONTRACT, status: 1, blockNumber: 10, blockHash: BLOCK, gasUsed: 21000n, gasPrice: 1n, logs: [] }
	let receiptReads = 0
	let broadcasts = 0
	const provider = {
		getTransactionCount: async () => 6,
		getTransaction: async () => null,
		getTransactionReceipt: async (hash: string) => { receiptReads++; return hash.toLowerCase() === ownHash.toLowerCase() ? receipt : null },
		getBlock: async (tag: unknown) => (tag === 'finalized' ? { number: 20 } : { number: 10, hash: BLOCK }),
		broadcastTransaction: async () => { broadcasts++; return null },
	}
	const alerter = (internals.txm as unknown as { alerter: { send(...args: unknown[]): void } }).alerter
	const alerts = t.mock.method(alerter, 'send')
	await internals.txm.trackAfterReceipt({ provider, cfg: { resendAfterMs: 0, maxResends: 3 } }, rec)
	assert.equal(internals.txm.records.get(rec.id as string)?.status, 'stuck', 'a receipt that fails the track checks does not hold the record in sent')
	assert.equal(broadcasts, 0, 'the record is not resent')
	assert.equal(internals.txm.inflightCount(CHAIN, from), 1, 'the mismatched receipt keeps the nonce occupied in STUCK')
	assert.ok(receiptReads > 0, 'the observer actually reads the correctly hashed receipt before judging its sender')
	assert.ok(alerts.mock.calls.some((call) => call.arguments[0] === 'critical' && String(call.arguments[1]).startsWith('receipt:')), 'a critical alert names the receipt')
})

test('a batch withdraw that becomes STUCK remains occupied when the journal write fails', async (t) => {
	const { svc } = await service(t, { pool: false })
	const internals = internalsOf(svc)
	const from = internals.activeAddresses(ARRAY)[0]!
	internals.txm.verifyPreviousTransaction = () => undefined
	const rec = batchRecord(internals, 'stuck-save-fails')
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
	assert.equal(woke, false, 'a failed STUCK save does not release the in-flight reservation')
	assert.equal(internals.txm.inflightCount(CHAIN, from), 1)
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

test('real TxManager and FIFO cluster refresh a stale cancelled-wallet plan across a STOP wait', async (t) => {
	const { svc } = await service(t, { pool: false })
	const internal = internalsOf(svc)
	const [original, alternate] = internal.activeAddresses(ARRAY)
	assert.ok(original && alternate)
	const paymentKey = `vdr-settle:0x${'31'.repeat(32)}`
	const fingerprint = `0x${'42'.repeat(32)}`
	const childId = `child:${'53'.repeat(16)}`
	const reservation = { client: CLIENT, paymentKey, fingerprint, childId }
	const eventKey = `0x${'64'.repeat(32)}`
	const data = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [eventKey], [original]])
	const originalRaw = internal.keyring.signTransaction(original, Transaction.from({ chainId: CHAIN, nonce: 0, type: 2, to: CONTRACT,
		data, value: 0n, gasLimit: 200_000n, maxFeePerGas: 4n, maxPriorityFeePerGas: 1n }))
	const originalTx = Transaction.from(originalRaw)
	const cancellationRaw = internal.keyring.signTransaction(original, Transaction.from({ chainId: CHAIN, nonce: 0, type: 2, to: original,
		data: '0x', value: 0n, gasLimit: 21_000n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }))
	const cancellation = Transaction.from(cancellationRaw)
	const terminal = {
		id: `${CHAIN}:${original.toLowerCase()}:0`, client: CLIENT, array: ARRAY, chainId: CHAIN, from: original, to: CONTRACT, data,
		value: '0', gasLimit: '200000', type: 2, maxFeePerGas: '4', maxPriorityFeePerGas: '1', nonce: 0,
		hash: originalTx.hash!, hashes: [originalTx.hash!], raw: originalRaw, idempotencyKey: childId,
		status: 'cancelled', resends: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastSentAt: Date.now(),
		clHandoffComplete: true, clReservation: reservation,
		cancel: { hash: cancellation.hash!, raw: cancellationRaw, createdAt: new Date().toISOString(), lastSentAt: Date.now(),
			gasLimit: '21000', type: 2, maxFeePerGas: '5', maxPriorityFeePerGas: '1' },
	}
	;(internal.txm as unknown as { save(record: unknown): void }).save(terminal)

	let available = [original]
	let qualificationVersion = 0
	const pool = {
		assessWallets: async () => ({ wallets: [...available], complete: true, version: qualificationVersion }),
		qualificationVersion: () => qualificationVersion,
		isEligibleAtVersion: (wallet: string, _lane: string, version: number) => version === qualificationVersion && available.includes(wallet),
		stop: () => undefined,
	}
	const manager = internal.txm as unknown as {
		setClAdmission(ledger: unknown, open: (request: unknown) => unknown, protectedSettlements: boolean): void
		setWalletOwnership: unknown
		provider(chain: number): Record<string, unknown>
		estimateClGas(request: unknown, wallets: readonly string[]): Promise<unknown>
		clStop: { withWork(scope: unknown, run: (work: unknown) => unknown): Promise<unknown> }
	}
	const effectWork = { effect: (_key: string, run: () => unknown) => run() }
	manager.clStop = { withWork: async (_scope, run) => run(effectWork) }
	let releaseStop!: () => void
	let enterStop!: () => void
	const stopGate = new Promise<void>((resolve) => { releaseStop = resolve })
	const stopEntered = new Promise<void>((resolve) => { enterStop = resolve })
	let stopChecks = 0
	const openStop = () => ({ recheck: async () => {
		stopChecks++
		// sendClChild performs the first STOP observation; TxManager's first signing
		// gate is the second one, after the initial eligibility read.
		if (stopChecks === 2) { enterStop(); await stopGate }
	}, close: () => undefined })
	manager.setClAdmission({
		isQueued: () => true, walletHasUncertainClaim: () => false, beginSigning: () => undefined,
		recordSigned: () => undefined, clearLastFailure: () => undefined,
		// No multi-row child set: the durable gas-refusal gate returns before any refusal read (fixture).
		childPayees: () => [],
	}, openStop, true)
	const provider = manager.provider(CHAIN)
	const broadcasts: string[] = []
	Object.assign(provider, {
		getTransactionCount: async () => 0,
		getFeeData: async () => new FeeData(4n, 4n, 1n),
		getBalance: async () => 10n ** 30n,
		getTransaction: async () => null,
		getTransactionReceipt: async () => null,
		broadcastTransaction: async (raw: string) => { broadcasts.push(raw); return { hash: Transaction.from(raw).hash } },
	})
	;(internal.txm as unknown as { estimateClGas(request: unknown, wallets: readonly string[]): Promise<unknown> }).estimateClGas = async (_request, wallets) => ({
		limits: new Map(wallets.filter((wallet) => available.some((item) => item.toLowerCase() === wallet.toLowerCase())).map((wallet) => [wallet, 100_000n])),
		allOverCap: false, complete: true,
	})
	const signatureCounts = new Map<string, number>()
	const sign = internal.keyring.signTransaction.bind(internal.keyring)
	internal.keyring.signTransaction = ((from: string, tx: Transaction) => {
		signatureCounts.set(from.toLowerCase(), (signatureCounts.get(from.toLowerCase()) ?? 0) + 1)
		return sign(from, tx)
	}) as Keyring['signTransaction']
	const cluster = new WalletCluster({ completion: async () => undefined, parkMs: 0 })
	cluster.addWallet(original)
	cluster.addWallet(alternate)
	const mutable = svc as unknown as { clCluster: WalletCluster; clPool: unknown; openClStop: typeof openStop }
	mutable.clCluster = cluster
	mutable.clPool = pool
	mutable.openClStop = openStop
	const request = {
		client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: [], to: CONTRACT, data, value: 0n,
		gasLimit: 200_000n, maxGas: 200_000n, idempotencyKey: childId, maxInflightPerKey: 1,
		method: 'settleNodeRewardsGuarded', clReservation: reservation, skipSimulation: true,
	}
	const sender = internal as unknown as { sendClChild(job: unknown, plan: { request: typeof request; limits: ReadonlyMap<string, bigint>; qualificationVersion: number }): Promise<void> }
	const sending = sender.sendClChild({ client: CLIENT, paymentKey, fingerprint, childId }, { request, limits: new Map([[original, 100_000n]]), qualificationVersion })
	await stopEntered
	available = []
	qualificationVersion++
	releaseStop()
	await settle()
	assert.equal(signatureCounts.get(original.toLowerCase()) ?? 0, 0, 'a temporarily unavailable original wallet cannot sign after the STOP wait')
	available = [alternate]
	qualificationVersion++
	cluster.wake()
	const completed = await Promise.race([sending.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_000))])
	assert.equal(completed, true, 'a readiness event refreshes the FIFO head instead of retrying its expired wallet predicate')
	assert.equal(signatureCounts.get(alternate.toLowerCase()), 1, 'the FIFO request refreshes and signs once with the newly qualified wallet')
	assert.equal(broadcasts.length, 1)
	assert.equal(Transaction.from(broadcasts[0]!).from, alternate)
})

/**
 * Real Service, real TxManager and real FIFO cluster with one qualified wallet. The settlement estimate is 100,000 for the first
 * lease and 150,000 from the first refresh inside the send. Each refresh replaces the live limits Map, so the lease that carried the
 * old Map reaches the key-use gate with a stale gasLimit. The only wallet stays the same, so only the gas snapshot changes.
 */
async function replacedGasRun(t: TestContext, kind: 'child' | 'parent', options: {
	prior?: boolean; priorStatus?: 'cancelled' | 'reverted'; controlled?: boolean; twoWallets?: boolean; atCeiling?: boolean; captureOnly?: boolean; eligiblePrior?: boolean
} = {}) {
	const { svc } = await service(t, { pool: false })
	const internal = internalsOf(svc)
	const [wallet, alternate] = internal.activeAddresses(ARRAY)
	assert.ok(wallet && alternate)
	const eligibleWallets = options.eligiblePrior === false ? [] : options.twoWallets ? [wallet, alternate] : [wallet]
	const paymentKey = `vdr-settle:0x${'31'.repeat(32)}`
	const fingerprint = `0x${'42'.repeat(32)}`
	const childId = `child:${'53'.repeat(16)}`
	const key = kind === 'child' ? childId : paymentKey
	const eventKey = `0x${'64'.repeat(32)}`
	const data = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [eventKey], [wallet]])
	const originalRaw = internal.keyring.signTransaction(wallet, Transaction.from({ chainId: CHAIN, nonce: 0, type: 2, to: CONTRACT,
		data, value: 0n, gasLimit: 200_000n, maxFeePerGas: 4n, maxPriorityFeePerGas: 1n }))
	const originalTx = Transaction.from(originalRaw)
	const cancellationRaw = internal.keyring.signTransaction(wallet, Transaction.from({ chainId: CHAIN, nonce: 0, type: 2, to: wallet,
		data: '0x', value: 0n, gasLimit: 21_000n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }))
	const cancellation = Transaction.from(cancellationRaw)
	// A legacy parent retry needs its one-time authorization: the reservation names the cancelled hash it retries, and admission holds it.
	const reservation: { client: string; paymentKey: string; fingerprint: string; childId?: string; legacyRetryOf?: string } =
		kind === 'child' ? { client: CLIENT, paymentKey, fingerprint, childId } : { client: CLIENT, paymentKey, fingerprint, legacyRetryOf: originalTx.hash! }
	const terminal = {
		id: `${CHAIN}:${wallet.toLowerCase()}:0`, client: CLIENT, array: ARRAY, chainId: CHAIN, from: wallet, to: CONTRACT, data,
		value: '0', gasLimit: '200000', type: 2, maxFeePerGas: '4', maxPriorityFeePerGas: '1', nonce: 0,
		hash: originalTx.hash!, hashes: [originalTx.hash!], raw: originalRaw, idempotencyKey: key,
		status: options.priorStatus ?? 'cancelled', resends: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastSentAt: Date.now(),
		clHandoffComplete: true, clReservation: reservation,
		cancel: { hash: cancellation.hash!, raw: cancellationRaw, createdAt: new Date().toISOString(), lastSentAt: Date.now(),
			gasLimit: '21000', type: 2, maxFeePerGas: '5', maxPriorityFeePerGas: '1' },
	}
	if (options.prior !== false) (internal.txm as unknown as { save(record: unknown): void }).save(terminal)

	const pool = {
		assessWallets: async () => ({ wallets: eligibleWallets, complete: true, version: 0 }),
		qualificationVersion: () => 0,
		isEligibleAtVersion: (candidate: string, _lane: string, version: number) => version === 0 && eligibleWallets.includes(candidate),
		stop: () => undefined,
	}
	let stopChecks = 0
	const openStop = () => ({ recheck: async () => { stopChecks++ }, close: () => undefined })
	const manager = internal.txm as unknown as {
		setClAdmission(ledger: unknown, open: (request: unknown) => unknown, protectedSettlements: boolean): void
		provider(chain: number): Record<string, unknown>
		estimateClGas(request: unknown, wallets: readonly string[]): Promise<unknown>
		send(request: unknown): Promise<unknown>
		clStop: { withWork(scope: unknown, run: (work: unknown) => unknown): Promise<unknown> }
	}
	const effectWork = { effect: (_key: string, run: () => unknown) => run() }
	manager.clStop = { withWork: async (_scope, run) => run(effectWork) }
	// Every signing intent that the key-use gate lets through is counted; a refused attempt must open none.
	let signingIntents = 0
	manager.setClAdmission({ isQueued: () => true, hasLegacyParentRetry: () => true, walletHasUncertainClaim: () => false,
		beginSigning: () => { signingIntents++ }, recordSigned: () => undefined, clearLastFailure: () => undefined,
		childPayees: () => [] }, openStop, true)
	const provider = manager.provider(CHAIN)
	const broadcasts: string[] = []
	Object.assign(provider, {
		getTransactionCount: async () => 0,
		getFeeData: async () => new FeeData(4n, 4n, 1n),
		getBalance: async () => 10n ** 30n,
		getTransaction: async () => null,
		getTransactionReceipt: async () => null,
		broadcastTransaction: async (raw: string) => { broadcasts.push(raw); return { hash: Transaction.from(raw).hash } },
	})
	// The first estimate is the one the lease starts from; every later refresh, including the one inside the send, returns 150,000.
	let estimateCalls = 0
	manager.estimateClGas = async (_request, wallets) => {
		estimateCalls++
		if (options.atCeiling) return { limits: new Map(), allOverCap: true, complete: true }
		const value = estimateCalls === 1 ? 100_000n : 150_000n
		return { limits: new Map(wallets.map((candidate) => [candidate, value])), allOverCap: false, complete: true }
	}
	const signedGas: bigint[] = []
	let sentClGasLimits: ReadonlyMap<string, bigint> | undefined
	if (options.controlled) manager.send = async (request) => {
		sentClGasLimits = (request as { clGasLimits?: ReadonlyMap<string, bigint> }).clGasLimits
		if (options.captureOnly === false) {
			const gasLimit = sentClGasLimits?.get(wallet)
			if (gasLimit === undefined) throw new Error('the retry did not receive its refreshed gas lease')
			internal.keyring.signTransaction(wallet, Transaction.from({ chainId: CHAIN, nonce: 1, type: 2, to: CONTRACT,
				data, value: 0n, gasLimit, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }))
		}
		return { status: 'sent' }
	}
	const sign = internal.keyring.signTransaction.bind(internal.keyring)
	internal.keyring.signTransaction = ((from: string, tx: Transaction) => {
		signedGas.push(tx.gasLimit)
		return sign(from, tx)
	}) as Keyring['signTransaction']
	const cluster = options.controlled
		? ({ run: async (_key: string, callback: (wallet: string, lease: { occupy(): void }) => Promise<unknown>, accepts: (wallet: string) => boolean,
			refresh: () => Promise<void>) => {
			await refresh()
			fifoAccepted = eligibleWallets.filter(accepts)
			if (fifoAccepted.length) await callback(fifoAccepted[0]!, { occupy() {} })
		} } as unknown as WalletCluster)
		: new WalletCluster({ completion: async () => undefined, parkMs: 0 })
	if (!options.controlled) cluster.addWallet(wallet)
	let fifoAccepted: string[] = []
	const mutable = svc as unknown as { clCluster: WalletCluster; clPool: unknown; openClStop: typeof openStop }
	mutable.clCluster = cluster
	mutable.clPool = pool
	mutable.openClStop = openStop
	const request = {
		client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: [], to: CONTRACT, data, value: 0n,
		gasLimit: 200_000n, maxGas: 200_000n, idempotencyKey: key, maxInflightPerKey: 1,
		method: 'settleNodeRewardsGuarded', clReservation: reservation, skipSimulation: true,
	}
	const plan = { request, limits: new Map([[wallet, options.atCeiling ? 200_000n : 100_000n]]), qualificationVersion: 0,
		...(options.atCeiling ? { atCeiling: true } : {}) }
	const sender = internal as unknown as {
		sendClChild(job: unknown, plan: { request: unknown; limits: ReadonlyMap<string, bigint>; qualificationVersion: number }): Promise<void>
		sendClLegacyParent(reservation: unknown, plan: { request: unknown; limits: ReadonlyMap<string, bigint>; qualificationVersion: number }): Promise<void>
	}
	const sending = kind === 'child'
		? sender.sendClChild({ client: CLIENT, paymentKey, fingerprint, childId }, plan)
		: sender.sendClLegacyParent(reservation, plan)
	// A rejected send reports its message, so a fixture refusal is never mistaken for the gas judgement.
	const completed = Promise.race([sending.then(() => true, (error: unknown) => `rejected: ${(error as Error).message}`),
		new Promise<string | boolean>((resolve) => setTimeout(() => resolve('timed out'), 1_000))])
	const failure = sending.then(() => undefined, (error: unknown) => error)
	const alerter = (internal.txm as unknown as { alerter: { send(...args: unknown[]): void } }).alerter
	const alerts = t.mock.method(alerter, 'send')
	return { completed, failure, signedGas, broadcasts, fifoAccepted: () => fifoAccepted, sentClGasLimits: () => sentClGasLimits,
		wallet, alternate, stopChecks: () => stopChecks, signingIntents: () => signingIntents, alerts }
}

test('R8: a child send that spans a FIFO refresh signs the live leased limit and never reports NO_IDLE_KEY', async (t) => {
	const run = await replacedGasRun(t, 'child')
	const outcome = await run.completed
	assert.doesNotMatch(String(outcome), /NO_IDLE_KEY/, 'R8: a refresh inside the send must not refuse the leased child with NO_IDLE_KEY')
	assert.equal(outcome, true, 'R8: the FIFO child completes once the live leased limit is used')
	assert.deepEqual(run.signedGas, [150_000n], 'R8: the signed gasLimit is the live leasedLimits value (150,000), not the lease-time plan.limits value (100,000)')
	assert.equal(run.broadcasts.length, 1)
})

test('3A: legacy parent FIFO refresh keeps the prior wallet for reverted and excludes it for cancelled', async (t) => {
	const reverted = await replacedGasRun(t, 'parent', { controlled: true, twoWallets: true, priorStatus: 'reverted' })
	assert.equal(await reverted.completed, true)
	assert.ok(reverted.fifoAccepted().includes(reverted.wallet), 'a reverted prior wallet remains eligible after refresh')
	const cancelled = await replacedGasRun(t, 'parent', { controlled: true, twoWallets: true, priorStatus: 'cancelled' })
	assert.equal(await cancelled.completed, true)
	assert.equal(cancelled.fifoAccepted().includes(cancelled.wallet), false, 'a cancelled prior wallet stays excluded after refresh')
	assert.ok(cancelled.fifoAccepted().includes(cancelled.alternate), 'the other eligible wallet remains available')
})

test('3B: single-row atCeiling FIFO refresh retains the ceiling and excludes a cancelled prior wallet', async (t) => {
	const cancelled = await replacedGasRun(t, 'child', { controlled: true, twoWallets: true, atCeiling: true, priorStatus: 'cancelled' })
	assert.equal(await cancelled.completed, true)
	assert.deepEqual(cancelled.fifoAccepted(), [cancelled.alternate], 'the cancelled wallet is removed from the refreshed atCeiling plan')
	assert.deepEqual([...cancelled.sentClGasLimits() ?? []], [[cancelled.alternate, 200_000n]])
})

test('3-N2: a single qualified wallet is reused at the ceiling after cancellation', async (t) => {
	const run = await replacedGasRun(t, 'child', { controlled: true, twoWallets: false, atCeiling: true, priorStatus: 'cancelled', captureOnly: false })
	assert.equal(await run.completed, true, 'the cancelled child is sent after refresh reuses its still-qualified wallet at the ceiling')
	assert.deepEqual(run.fifoAccepted(), [run.wallet])
	assert.deepEqual(run.signedGas, [200_000n], 'the retry is signed at the maxGas ceiling')
	assert.equal(run.alerts.mock.calls.filter((call) => String(call.arguments[1]).startsWith('cl-cancel-wallet-reuse:')).length, 1,
		'the only-wallet reuse emits exactly one cl-cancel-wallet-reuse warning')
})

test('3-N2 negative: an ineligible cancelled prior wallet is not reused at the ceiling', async (t) => {
	const run = await replacedGasRun(t, 'child', { controlled: true, atCeiling: true, priorStatus: 'cancelled', eligiblePrior: false })
	assert.equal(await run.completed, true)
	assert.deepEqual(run.fifoAccepted(), [], 'the cancelled prior wallet is absent from eligibility, so FIFO accepts no replacement')
	assert.deepEqual(run.signedGas, [], 'no transaction is signed without an eligible wallet')
	assert.deepEqual(run.broadcasts, [])
})

test('R8: a legacy parent send that spans a FIFO refresh signs the live leased limit and never reports NO_IDLE_KEY', async (t) => {
	const run = await replacedGasRun(t, 'parent')
	const outcome = await run.completed
	assert.doesNotMatch(String(outcome), /NO_IDLE_KEY/, 'R8: a refresh inside the send must not refuse the leased legacy parent with NO_IDLE_KEY')
	assert.equal(outcome, true, 'R8: the FIFO legacy parent completes once the live leased limit is used')
	assert.deepEqual(run.signedGas, [150_000n], 'R8: the signed gasLimit is the live leasedLimits value (150,000), not the lease-time plan.limits value (100,000)')
	assert.equal(run.broadcasts.length, 1)
})

test('R9: a legacy parent send with no prior terminal record is refused before any signing, with UPSTREAM, and never broadcasts', async (t) => {
	const run = await replacedGasRun(t, 'parent', { prior: false })
	const error = await run.failure
	assert.notEqual(error, undefined, 'R9: the send must be refused, not completed')
	assert.equal((error as { code?: unknown }).code, ErrorCode.UPSTREAM, 'R9: the refusal uses the existing UPSTREAM code')
	assert.match(String((error as Error).message), /no prior terminal record/, 'R9: the refusal names the missing prior record')
	assert.deepEqual(run.signedGas, [], 'R9: no key use happens without the prior record')
	assert.equal(run.broadcasts.length, 0, 'R9: nothing is broadcast without the prior record')
})

test('the settlement child rechecks a replaced gas map at key use', async (t) => {
	const run = await replacedGasRun(t, 'child')
	assert.equal(await run.completed, true, 'the FIFO child completes once the live estimate is used')
	assert.deepEqual(run.signedGas, [150_000n], 'the replaced 100,000 estimate never reaches the signer; the live estimate signs once')
	assert.equal(run.signingIntents(), 1, 'the refused attempt opens no signing intent; only the live attempt does')
	assert.equal(run.broadcasts.length, 1)
	assert.equal(Transaction.from(run.broadcasts[0]!).gasLimit, 150_000n)
	assert.equal(Transaction.from(run.broadcasts[0]!).nonce, 0, 'a refused attempt does not advance the wallet nonce')
})

test('the legacy parent rechecks a replaced gas map at key use', async (t) => {
	const run = await replacedGasRun(t, 'parent')
	assert.equal(await run.completed, true, 'the FIFO legacy parent completes once the live estimate is used')
	assert.deepEqual(run.signedGas, [150_000n], 'the replaced 100,000 estimate never reaches the signer; the live estimate signs once')
	assert.equal(run.signingIntents(), 1, 'the refused attempt opens no signing intent; only the live attempt does')
	assert.equal(run.broadcasts.length, 1)
	assert.equal(Transaction.from(run.broadcasts[0]!).gasLimit, 150_000n)
	assert.equal(Transaction.from(run.broadcasts[0]!).nonce, 0, 'a refused attempt does not advance the wallet nonce')
})

test('eight queued settlement children receive FIFO leases after two qualified wallets are hot-added; an admin-pending wallet stays excluded', async (t) => {
	const { svc } = await service(t, { pool: false })
	const internal = internalsOf(svc)
	const originals = internal.activeAddresses(ARRAY)
	assert.equal(originals.length, 2)
	const newWallets = [
		'0x00000000000000000000000000000000000000a3',
		'0x00000000000000000000000000000000000000a4',
	]
	const adminPending = '0x00000000000000000000000000000000000000a5'
	let qualified = [...originals]
	let version = 0
	const pool = {
		assessWallets: async () => ({ wallets: [...qualified], complete: true, version }),
		qualificationVersion: () => version,
		stop: () => undefined,
	}
	const cluster = new WalletCluster({ completion: async () => undefined })
	cluster.addWallet(originals[0]!)
	cluster.addWallet(originals[1]!)
	cluster.addWallet(adminPending)
	const mutable = svc as unknown as {
		clCluster: WalletCluster
		clPool: unknown
		clSettlementGasRefusalState(job: unknown): 'open' | 'closed'
		openClStop(): { recheck(): Promise<void>; close(): void }
	}
	mutable.clCluster = cluster
	mutable.clPool = pool
	mutable.clSettlementGasRefusalState = () => 'open'
	mutable.openClStop = () => ({ recheck: async () => undefined, close: () => undefined })
	const txm = svc.txm as unknown as {
		estimateClGas(request: unknown, candidates: readonly string[]): Promise<{ limits: ReadonlyMap<string, bigint>; allOverCap: boolean; complete: boolean }>
		send(request: { idempotencyKey?: string; candidates?: string[] }): Promise<unknown>
	}
	txm.estimateClGas = async (_request, candidates) => ({ limits: new Map(candidates.map((wallet) => [wallet, 100_000n])), allOverCap: false, complete: true })
	let releaseSends!: () => void
	const sendGate = new Promise<void>((resolve) => { releaseSends = resolve })
	const assigned: Array<{ key: string; wallet: string }> = []
	txm.send = async (request) => {
		assigned.push({ key: request.idempotencyKey!, wallet: request.candidates![0]! })
		await sendGate
		return { status: 'sent' }
	}
	const paymentKey = `vdr-settle:0x${'71'.repeat(32)}`
	const fingerprint = `0x${'72'.repeat(32)}`
	const data = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[1n], [1n], [`0x${'73'.repeat(32)}`], [RECIPIENT]])
	const sender = internal as unknown as {
		sendClChild(job: unknown, plan: { request: unknown; limits: ReadonlyMap<string, bigint>; qualificationVersion: number }): Promise<void>
	}
	const tasks = Array.from({ length: 8 }, (_, index) => {
		const childId = `child:${index}`
		const request = {
			client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: [], to: CONTRACT, data, value: 0n,
			gasLimit: 200_000n, maxGas: 200_000n, idempotencyKey: childId, maxInflightPerKey: 8,
			method: 'settleNodeRewardsGuarded', clReservation: { client: CLIENT, paymentKey, fingerprint, childId }, skipSimulation: true,
		}
		const plan = { request, limits: new Map(originals.map((wallet) => [wallet, 100_000n])), qualificationVersion: version }
		return sender.sendClChild({ client: CLIENT, paymentKey, fingerprint, childId }, plan)
	})
	const waitFor = async (condition: () => boolean) => {
		const until = Date.now() + 2_000
		while (!condition() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5))
		assert.equal(condition(), true, 'timed out waiting for the FIFO cluster transition')
	}
	try {
		await waitFor(() => assigned.length === 2 && cluster.status().queued === 6)
		assert.deepEqual(assigned.map((row) => row.wallet).sort(), [...originals].sort(), 'the original two wallets are busy on the first pair')
		qualified = [...originals, ...newWallets]
		version++
		cluster.addWallet(newWallets[0]!)
		cluster.addWallet(newWallets[1]!)
		await waitFor(() => assigned.length === 4)
		assert.deepEqual(assigned.slice(2).map((row) => row.key), ['child:2', 'child:3'], 'the FIFO head pair receives the next leases')
		assert.deepEqual(new Set(assigned.slice(2).map((row) => row.wallet)), new Set(newWallets), 'both newly qualified wallets accept the queue head')
		assert.equal(assigned.some((row) => row.wallet === adminPending), false, 'admin-grant-pending is absent from the qualification snapshot and is never leased')
	} finally {
		releaseSends()
		await Promise.all(tasks)
	}
})
