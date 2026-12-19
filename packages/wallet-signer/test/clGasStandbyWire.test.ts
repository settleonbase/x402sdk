import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, chownSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createSocketServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { FeeData, Interface, keccak256, Transaction, Wallet } from 'ethers'
import { AuditLog } from '../src/audit'
import { initializeClAdmission } from '../src/clAdmission'
import { ClGasStandbyGate } from '../src/clGasStandby'
import type { GuardedClIngress, VerifiedClRequest } from '../src/clPaymentIngress'
import { CL_WITHDRAW_VERSION, clWithdrawKey, type ClWithdrawRow } from '../src/clWithdrawAdmission'
import type { ScopeWork } from '../src/clScopeStop'
import { loadConfig } from '../src/config'
import { ErrorCode, SignerError } from '../src/errors'
import { HdRoot, mnemonicToEntropyBytes, newMnemonic } from '../src/hd'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, saveRegistry, signRegistry } from '../src/registry'
import { SignerService } from '../src/service'
import { TxManager, type SendRequest } from '../src/txManager'
import { createVaultJson } from '../src/vault'
import { WalletCluster, type ClusterLease } from '../src/walletCluster'

// The CL line cap is 0.03 Gwei (CL_WITHDRAW_MAX_GAS_PRICE_GWEI); the high price is 0.05 Gwei.
const CAP = 30_000_000n
const HIGH = 50_000_000n
const T0 = 1_800_000_000_000
const LINE = 'cl-unified'
const CHAIN = 224422
const CLIENT = 'claim'
const TO = '0x' + '12'.repeat(20)

type Timer = { at: number; fn: () => void; cancelled: boolean }
type Rig = {
	clock: { now: number }
	price: { value: bigint | null }
	timers: Timer[]
	gate: ClGasStandbyGate
	cluster: WalletCluster
}
type GasInput = { hand: 'first' | 'replay' | 'replacement'; gasRequestId: string; capWei: bigint; reissue?: boolean }
type Tracked = { state: 'pending' | 'resolved' | 'rejected'; value: unknown; error: unknown }
type RunWithGas = (
	key: string,
	run: (wallet: string, lease: ClusterLease) => Promise<unknown>,
	accepts: undefined,
	refresh: undefined,
	gasRefusalGate: (() => 'closed' | 'open' | 'unknown') | undefined,
	gas: GasInput | undefined,
) => Promise<unknown>

// Builds a cluster with an injected clock and timers. The gate wiring is passed through a cast so this file compiles on any base.
function rig(price: bigint | null): Rig {
	const clock = { now: T0 }
	const priceBox = { value: price }
	const timers: Timer[] = []
	const gate = new ClGasStandbyGate({ lineId: LINE })
	const deps = {
		completion: async () => undefined,
		parkMs: 0,
		priceBackoffMs: 0,
		random: () => 0,
		now: () => clock.now,
		schedule: (ms: number, fn: () => void) => {
			const timer: Timer = { at: clock.now + ms, fn, cancelled: false }
			timers.push(timer)
			return { cancel: () => { timer.cancelled = true } }
		},
		gasStandby: gate,
		readMarketPrice: async () => priceBox.value,
	}
	const cluster = new WalletCluster(deps as unknown as ConstructorParameters<typeof WalletCluster>[0])
	return { clock, price: priceBox, timers, gate, cluster }
}

async function flush(): Promise<void> {
	for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve))
}

// Advances the injected clock, firing due timers in order and letting their promises settle.
async function advance(r: Rig, ms: number): Promise<void> {
	const target = r.clock.now + ms
	for (;;) {
		const due = r.timers.filter((timer) => !timer.cancelled && timer.at <= target).sort((a, b) => a.at - b.at)[0]
		if (due === undefined) break
		due.cancelled = true
		r.clock.now = due.at
		due.fn()
		await flush()
	}
	r.clock.now = target
	await flush()
}

function gasOf(gasRequestId: string, capWei: bigint = CAP): GasInput {
	return { hand: 'first', gasRequestId, capWei }
}

function runGas(
	r: Rig,
	key: string,
	run: (wallet: string, lease: ClusterLease) => Promise<unknown>,
	gas: GasInput | undefined,
	gasRefusalGate?: () => 'closed' | 'open' | 'unknown',
): Promise<unknown> {
	const call = r.cluster.run as unknown as RunWithGas
	return call.call(r.cluster, key, run, undefined, undefined, gasRefusalGate, gas)
}

function track(p: Promise<unknown>): Tracked {
	const out: Tracked = { state: 'pending', value: undefined, error: undefined }
	p.then((value) => { out.state = 'resolved'; out.value = value }, (error) => { out.state = 'rejected'; out.error = error })
	return out
}

test('[协议50] 排队中被 failQueued 拒绝的请求离开门的等待队列，其余请求顺序不变，队首即刻换人', async () => {
	const r = rig(null)
	const a = track(runGas(r, 'A', async () => 'A', gasOf('A')))
	const b = track(runGas(r, 'B', async () => 'B', gasOf('B')))
	await flush()
	assert.deepEqual(r.gate.waitingOrder(), ['A', 'B'])
	assert.equal(r.cluster.failQueued('A', new SignerError(ErrorCode.UPSTREAM, 'rejected while queued')), true)
	assert.deepEqual(r.gate.waitingOrder(), ['B'])
	r.cluster.addWallet('0xW')
	await flush()
	assert.equal(b.state, 'resolved')
	assert.equal(b.value, 'B')
	assert.equal(a.state, 'rejected')
})

test('[协议50] 门前请求被 gas 限额关门拒绝后，不留幽灵队首，下一个请求照常租出', async () => {
	const r = rig(null)
	const a = track(runGas(r, 'A', async () => 'A', gasOf('A'), () => 'closed'))
	const b = track(runGas(r, 'B', async () => 'B', gasOf('B')))
	await flush()
	// The closed check runs before any wallet is needed (base order), so A is refused at once and leaves the gate.
	await flush()
	assert.equal(a.state, 'rejected')
	assert.deepEqual(r.gate.waitingOrder(), ['B'])
	r.cluster.addWallet('0xW')
	await flush()
	assert.equal((a.error as SignerError).code, ErrorCode.POLICY_DENIED)
	// B has been leased once a wallet arrived, so it has left the gate's waiting queue.
	assert.deepEqual(r.gate.waitingOrder(), [])
	assert.equal(b.state, 'resolved')
	assert.equal(b.value, 'B')
})

test('[协议50] 门只在有可租钱包之后才被询问：无钱包时待机不启动，有钱包且超上限时才进入待机', async () => {
	const r = rig(HIGH)
	const a = track(runGas(r, 'A', async () => 'A', gasOf('A')))
	await advance(r, 10_000)
	assert.equal(r.gate.snapshot().active, false, 'no wallet: the gas gate is not consulted')
	r.cluster.addWallet('0xW')
	await flush()
	assert.equal(r.gate.snapshot().active, true, 'a wallet is available: the gate is consulted and enters standby')
	assert.equal(a.state, 'pending', 'the request stays queued in standby and is not leased')
})

test('[协议50] 读价不看门是否待机：未待机时也按 10 秒节拍发令牌，未待机的读数不改变门状态', () => {
	const g = new ClGasStandbyGate({ lineId: LINE })
	const first = g.beginPriceRead(T0)
	assert.notEqual(first, null, 'the first read is due at once, while not in standby')
	assert.equal(g.beginPriceRead(T0 + 5_000), null, 'no read is due before 10 seconds')
	const second = g.beginPriceRead(T0 + 10_000)
	assert.notEqual(second, null)
	assert.equal(g.finishPriceRead(second!, { now: T0 + 10_000, priceWei: HIGH }).resumed, false)
	assert.deepEqual(g.snapshot(), { active: false, since: null })
})

test('[协议50] -32006 是价格等待：退回后仍为原队首，编号与到达顺序不变，不计失败、不拒绝', async () => {
	const r = rig(null)
	r.cluster.addWallet('0xW')
	const order: string[] = []
	let aTries = 0
	const a = track(runGas(r, 'A', async () => {
		aTries++
		if (aTries === 1) {
			order.push('A-price-wait')
			throw new SignerError(ErrorCode.GAS_PRICE_TOO_HIGH, 'gas price above cap')
		}
		order.push('A-ok')
		return 'A'
	}, gasOf('A')))
	const b = track(runGas(r, 'B', async () => { order.push('B'); return 'B' }, gasOf('B')))
	await flush()
	assert.deepEqual(order, ['A-price-wait', 'A-ok', 'B'])
	assert.equal(a.state, 'resolved')
	assert.equal(b.state, 'resolved')
	assert.equal(a.error, undefined, '-32006 is a wait, never a rejection')
	assert.deepEqual(r.gate.waitingOrder(), [])
})

test('[协议50] 同一请求在门内仍有未消耗的登记：拒绝重复入队，不改动门内既有顺序', async () => {
	const r = rig(null)
	r.gate.admit({ requestId: 'A', lane: 'cl_queue', capWei: CAP })
	const a = track(runGas(r, 'A', async () => 'A', gasOf('A')))
	await flush()
	assert.equal(a.state, 'rejected', 'a stale entry for the same key without a terminal record is refused')
	assert.deepEqual(r.gate.waitingOrder(), ['A'])
})

test('[协议50] 终局后同键重提：旧登记先撤回，新请求入队，不被拒绝', async () => {
	const r = rig(null)
	r.gate.admit({ requestId: 'A', lane: 'cl_queue', capWei: CAP })
	const a = track(runGas(r, 'A', async () => 'A', { ...gasOf('A'), reissue: true }))
	await flush()
	assert.equal(a.state, 'pending')
	assert.deepEqual(r.gate.waitingOrder(), ['A'])
})

test('[协议50] 顶替与重播不经门：门待机、队首被撤后，替换交易照常租出，不恢复待机、不占名额', async () => {
	const r = rig(HIGH)
	const x = track(runGas(r, 'X', async () => 'X', gasOf('X')))
	const rep = track(runGas(r, 'R', async () => 'R', { hand: 'replacement', gasRequestId: 'R', capWei: CAP }))
	await advance(r, 10_000)
	r.cluster.addWallet('0xW')
	await flush()
	assert.equal(r.gate.snapshot().active, true)
	assert.equal(rep.state, 'pending', 'the replacement waits behind the standby head')
	r.cluster.failQueued('X', new SignerError(ErrorCode.UPSTREAM, 'withdrawn while queued'))
	await flush()
	assert.equal(x.state, 'rejected')
	assert.equal(rep.state, 'resolved')
	assert.equal(rep.value, 'R')
	assert.equal(r.gate.snapshot().active, true, 'a replacement does not resume standby')
	assert.deepEqual(r.gate.waitingOrder(), [])
})

test('[协议50] 无门的 -32006 价格等待：退回原队首后才放钱包，后面的请求不得抢先', async () => {
	const r = rig(null)
	r.cluster.addWallet('0xW')
	const order: string[] = []
	let aTries = 0
	const a = track(r.cluster.run('A', async () => {
		aTries++
		if (aTries === 1) {
			order.push('A-price-wait')
			throw new SignerError(ErrorCode.GAS_PRICE_TOO_HIGH, 'gas price above cap')
		}
		order.push('A-ok')
		return 'A'
	}))
	const b = track(r.cluster.run('B', async () => { order.push('B'); return 'B' }))
	await flush()
	assert.deepEqual(order, ['A-price-wait', 'A-ok', 'B'])
	assert.equal(a.state, 'resolved')
	assert.equal(b.state, 'resolved')
})

// ---- 签前复核（协议第 50 条）：经真实 TxManager 与集群入口验证；txManager 只补签名前的兜底 ----

type ProviderStub = {
	call(tx: unknown): Promise<unknown>
	send(method: string, params: unknown[]): Promise<unknown>
	getFeeData(): Promise<unknown>
	getBalance(address: string): Promise<bigint>
	getTransactionCount(address: string, tag: string): Promise<number>
	broadcastTransaction(raw: string): Promise<{ hash: string }>
}
type Chain = { txm: TxManager; wallet: ReturnType<typeof Wallet.createRandom>; fee: { gasPrice: bigint }; counts: { signs: number; broadcasts: number } }

function chainFor(t: TestContext, gasPrice: bigint): Chain {
	const dir = mkdtempSync(join(tmpdir(), 'cl-gas-wire-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const wallet = Wallet.createRandom()
	const fee = { gasPrice }
	const counts = { signs: 0, broadcasts: 0 }
	const keyring = {
		unlocked: true,
		info: () => ({ role: 'array', array: 'cl' }),
		signTransaction: (_from: string, tx: Transaction) => {
			counts.signs++
			tx.signature = wallet.signingKey.sign(tx.unsignedHash)
			return tx.serialized
		},
	} as unknown as Keyring
	const txm = new TxManager({ [CHAIN]: { rpcUrls: ['http://127.0.0.1:1'] } }, keyring,
		new AuditLog(join(dir, 'audit')), { send() {} }, join(dir, 'journal'), 0)
	const provider = txm.provider(CHAIN) as unknown as ProviderStub
	provider.call = async () => '0x'
	provider.send = async () => '0x' + (21_000).toString(16)
	provider.getFeeData = async () => new FeeData(fee.gasPrice, fee.gasPrice, 1n)
	provider.getBalance = async () => 10n ** 30n
	provider.getTransactionCount = async () => 0
	provider.broadcastTransaction = async (raw: string) => { counts.broadcasts++; return { hash: Transaction.from(raw).hash! } }
	return { txm, wallet, fee, counts }
}

function sendOf(c: Chain, lease: ClusterLease, wallet: string, key: string, extra: Record<string, unknown> = {}) {
	const request = {
		client: CLIENT, array: 'cl', chainId: CHAIN, candidates: [wallet], to: TO, data: '0x12345678', value: 0n,
		gasLimit: 100_000n, maxGas: 100_000n, maxInflightPerKey: 1, idempotencyKey: key, maxGasPriceWei: CAP,
		clRetryLease: lease, ...extra,
	}
	return c.txm.send(request as unknown as SendRequest)
}

// Mirrors the service mapping: a gas-standby hold raised before key use becomes a confirmed-unsent stage 'gas-standby'.
async function asConfirmedHold<T>(p: Promise<T>, wallet: string, lease: ClusterLease): Promise<T> {
	try {
		return await p
	} catch (error) {
		const data = error instanceof SignerError ? error.data as Record<string, unknown> | undefined : undefined
		if (data?.clGasStandbyHold === true) {
			throw new SignerError(ErrorCode.UPSTREAM, (error as SignerError).message,
				{ ...data, clConfirmedUnsent: { stage: 'gas-standby', wallet, leaseId: lease.id } })
		}
		throw error
	}
}

// One market-price reading now; the cluster's own cadence is 10 seconds, so the clock moves on by exactly that.
async function readPriceNow(r: Rig): Promise<void> {
	r.clock.now += 10_000
	await (r.cluster as unknown as { readPriceTick(): Promise<void> }).readPriceTick()
	await flush()
}

async function settle(): Promise<void> {
	for (let i = 0; i < 40; i++) await flush()
}

function rigWithoutGate(): Rig {
	const clock = { now: T0 }
	const cluster = new WalletCluster({
		completion: async () => undefined,
		parkMs: 0,
		priceBackoffMs: 0,
		random: () => 0,
		now: () => clock.now,
		schedule: () => ({ cancel: () => undefined }),
	} as unknown as ConstructorParameters<typeof WalletCluster>[0])
	return { clock, price: { value: null }, timers: [], gate: undefined as unknown as ClGasStandbyGate, cluster }
}

test('[协议50] 签前复核：租出后签前超上限则不签、不耗 nonce、不计失败，请求回原队首，价回落后按原位发出', async (t) => {
	const r = rig(CAP)
	const c = chainFor(t, CAP)
	r.cluster.addWallet(c.wallet.address)
	await readPriceNow(r)
	let swung = false
	const a = track(runGas(r, 'A', (wallet, lease) => asConfirmedHold(sendOf(c, lease, wallet, 'hold-first', {
		// The fee read above was at the cap; the market reading turns over cap only now, after the lease and before the key.
		clRetryGuard: async () => {
			if (swung) return
			swung = true
			r.price.value = HIGH
			await readPriceNow(r)
		},
	}), wallet, lease), gasOf('A')))
	await settle()
	assert.equal(a.state, 'pending', 'a held request waits in standby: neither signed nor rejected')
	assert.equal(c.counts.signs, 0, 'nothing reaches the key while the gate re-judges over cap')
	assert.equal(c.counts.broadcasts, 0)
	assert.equal(c.txm.get({ client: CLIENT, idempotencyKey: 'hold-first' }), undefined, 'no record: the held attempt consumed no nonce')
	assert.deepEqual(r.gate.waitingOrder(), ['A'], 'the request is back at its arrival place in the gate')
	assert.equal(r.gate.snapshot().active, true)
	r.price.value = CAP
	await readPriceNow(r)
	await settle()
	assert.equal(a.state, 'resolved')
	assert.equal(c.counts.signs, 1)
	assert.equal(c.txm.get({ client: CLIENT, idempotencyKey: 'hold-first' })?.nonce, 0, 'the first signature uses nonce 0')
})

test('[协议50] 签前复核：签前价仍在上限内则照常签名并广播', async (t) => {
	const r = rig(CAP)
	const c = chainFor(t, CAP)
	r.cluster.addWallet(c.wallet.address)
	await readPriceNow(r)
	const a = track(runGas(r, 'A', (wallet, lease) => asConfirmedHold(sendOf(c, lease, wallet, 'under-cap-first'), wallet, lease), gasOf('A')))
	await settle()
	assert.equal(a.state, 'resolved')
	assert.equal(c.counts.signs, 1)
	assert.equal(c.counts.broadcasts, 1)
	assert.equal(c.txm.get({ client: CLIENT, idempotencyKey: 'under-cap-first' })?.nonce, 0)
})

test('[协议50] 顶替不经签前复核：替换交易即使签前已超上限也照常签名，门不因此进入待机', async (t) => {
	const r = rig(CAP)
	const c = chainFor(t, CAP)
	r.cluster.addWallet(c.wallet.address)
	await readPriceNow(r)
	let swung = false
	const replacement = { hand: 'replacement', gasRequestId: 'gas-repl', capWei: CAP } as GasInput
	const x = track(runGas(r, 'R', (wallet, lease) => asConfirmedHold(sendOf(c, lease, wallet, 'replacement-first', {
		clRetryGuard: async () => {
			if (swung) return
			swung = true
			r.price.value = HIGH
			await readPriceNow(r)
		},
	}), wallet, lease), replacement))
	await settle()
	assert.equal(x.state, 'resolved', 'a replacement is not re-judged by the gate')
	assert.equal(c.counts.signs, 1)
	assert.equal(r.gate.snapshot().active, false, 'the replacement does not start standby')
})

test('[协议50] 无门的线：租出不挂签前复核钩子，签名照常，门不参与', async (t) => {
	const r = rigWithoutGate()
	const c = chainFor(t, CAP)
	r.cluster.addWallet(c.wallet.address)
	let seenLease: ClusterLease | undefined
	const a = track(runGas(r, 'A', (wallet, lease) => {
		seenLease = lease
		return asConfirmedHold(sendOf(c, lease, wallet, 'nogate-first'), wallet, lease)
	}, gasOf('A')))
	await settle()
	assert.equal(a.state, 'resolved')
	assert.equal(c.counts.signs, 1)
	assert.equal((seenLease as unknown as { signRecheck?: unknown }).signRecheck, undefined, 'no gate: no re-judgement hook is attached')
})

test('[协议50] 门在首次读价前放行（价未知，fail-open）：超上限交易由 txManager 的 GAS_PRICE_TOO_HIGH 挡在签名之前，价回落后按原位发出', async (t) => {
	const r = rig(null)
	const c = chainFor(t, HIGH)
	r.cluster.addWallet(c.wallet.address)
	const seen: unknown[] = []
	let signsAtBlock = -1
	const a = track(runGas(r, 'A', (wallet, lease) => asConfirmedHold(sendOf(c, lease, wallet, 'fallback-first').catch((error: unknown) => {
		seen.push(error)
		signsAtBlock = c.counts.signs
		c.fee.gasPrice = CAP // the price falls back; the retry signs at its original place
		throw error
	}), wallet, lease), gasOf('A')))
	await settle()
	assert.equal(seen.length, 1, 'the first attempt is refused before any key use')
	assert.equal((seen[0] as SignerError).code, ErrorCode.GAS_PRICE_TOO_HIGH, 'the txManager price cap is the backstop before the first reading')
	assert.equal(signsAtBlock, 0)
	assert.equal(a.state, 'resolved')
	assert.equal(c.counts.signs, 1)
	assert.equal(c.txm.get({ client: CLIENT, idempotencyKey: 'fallback-first' })?.nonce, 0)
})

// ---------------------------------------------------------------------------
// Service layer (protocol 50): a real SignerService with the CL cluster attached. The fixture follows
// clWithdrawBatchService.test.ts, except that the RPC gas price is mutable, so a test can move the market reading.
// ---------------------------------------------------------------------------

const SVC_CLIENT = 'vdr-payout'
const SVC_ARRAY = 'beamio_vdr_payout'
const SVC_CONTRACT = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const SVC_POOL = '0x32bE583C8e778FFfC5107BF34820c2B225336201'
const SVC_PROJECT = '0x12621b7b90d2a8b1911eEA9B1755C78D7D213464'
const SVC_OUTSIDE = '0x000000000000000000000000000000000000dead'
const SVC_PASSWORD = 'gas-standby-service-password-123'
const SVC_RECEIPT_BLOCK = 16
const SVC_LOW_HEX = '0x989680' // 0.01 Gwei, under the 0.03 Gwei CL cap
const SVC_HIGH_HEX = '0x' + HIGH.toString(16) // 0.05 Gwei, over the cap
const SVC_BATCH = new Interface(['function withdrawNativeBatch(address[] recipients,uint256[] amounts)'])
// Each wallet's admin and redeemAdmin role reads must be canonical booleans before a withdrawal is dispatched; a qualified wallet answers true.
const SVC_ROLE = new Interface(['function admins(address) view returns (bool)', 'function redeemAdmins(address) view returns (bool)'])
const SVC_ROLE_SELECTORS = [SVC_ROLE.getFunction('admins')!.selector, SVC_ROLE.getFunction('redeemAdmins')!.selector]
// Wallet facts are read by the replenisher's 60 s hydration pass. The test runs that same pass now instead of waiting for the tick.
const svcHydrateWalletFacts = (pool: unknown) => (pool as { rehydratePendingFacts(): Promise<void> }).rehydratePendingFacts()
const SVC_AUTH = {} as VerifiedClRequest
const SVC_RULE = {
	to: SVC_CONTRACT,
	selectors: ['withdrawNativeBatch(address[],uint256[])'],
	maxValueWei: '0',
	maxGas: 1000000,
	args: { '0': { minItems: 1, maxItems: 50 }, '1': { minItems: 1, maxItems: 50 } },
	equalArrays: [0, 1],
}

type SvcChain = {
	gasPrice: string
	finalized: number
	receiptBlock: number
	blockHash: string
	receipts: Map<string, Record<string, unknown>>
}

type SvcInternals = {
	clPool: unknown
	clCluster?: { addWallet(address: string): boolean }
	clWorker?: unknown
	clWithdrawLastFailures: Map<string, unknown>
	clWithdrawRefusals: Map<string, unknown>
	openClStop: (request: unknown, forSigning?: boolean) => { recheck(): Promise<void>; close(): void }
	activeAddresses(array: string): string[]
	createClCluster(pool: unknown): { addWallet(address: string): boolean }
	dispatchClJobs(): void
	clStop: { withWork(route: unknown, callback: (work: ScopeWork) => unknown): Promise<unknown> }
}

function svcSleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

async function svcWaitUntil(condition: () => boolean, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (!condition()) {
		if (Date.now() > deadline) throw new Error('condition not reached in time')
		await svcSleep(25)
	}
}

function svcBlock(n: number, hash: string) {
	return {
		hash, parentHash: '0x' + '22'.repeat(32), number: '0x' + n.toString(16), timestamp: '0x65', nonce: '0x0000000000000000', difficulty: '0x0',
		gasLimit: '0x1c9c380', gasUsed: '0x0', miner: '0x' + '00'.repeat(20), extraData: '0x', baseFeePerGas: '0x1', transactions: [],
	}
}

function svcAnswer(method: string, params: unknown[], chain: SvcChain): unknown {
	switch (method) {
		case 'eth_chainId':
			return '0x36ca6'
		case 'eth_blockNumber':
			return '0x' + SVC_RECEIPT_BLOCK.toString(16)
		case 'eth_gasPrice':
			return chain.gasPrice
		case 'eth_maxPriorityFeePerGas':
			return SVC_LOW_HEX
		case 'eth_getBalance':
			return '0x3635c9adc5dea00000'
		case 'eth_getTransactionCount':
			return '0x0'
		case 'eth_call': {
			const data = String((params[0] as { data?: string } | undefined)?.data ?? '').toLowerCase()
			return SVC_ROLE_SELECTORS.some((selector) => data.startsWith(selector)) ? '0x' + '0'.repeat(63) + '1' : '0x'
		}
		case 'eth_estimateGas':
			return '0x7a120'
		case 'eth_sendRawTransaction':
			return keccak256(String(params[0]))
		case 'eth_getTransactionReceipt':
			return chain.receipts.get(String(params[0]).toLowerCase()) ?? null
		case 'eth_getBlockByNumber': {
			const tag = String(params[0])
			const n = tag === 'finalized' ? chain.finalized : tag.startsWith('0x') ? parseInt(tag, 16) : SVC_RECEIPT_BLOCK
			return svcBlock(n, n === chain.receiptBlock ? chain.blockHash : '0x' + n.toString(16).padStart(64, '0'))
		}
		default:
			return null
	}
}

async function svcStartRpc(raws: string[], chain: SvcChain): Promise<{ url: string; close(): Promise<void> }> {
	const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = []
		req.on('data', (chunk: Buffer) => chunks.push(chunk))
		req.on('end', () => {
			const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params?: unknown[] }
			if (msg.method === 'eth_sendRawTransaction') raws.push(String(msg.params?.[0]))
			const body = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: svcAnswer(msg.method, msg.params ?? [], chain) })
			res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
			res.end(body)
		})
	})
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
	const address = server.address()
	if (!address || typeof address === 'string') throw new Error('rpc mock did not bind')
	return { url: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>((done) => server.close(() => done())) }
}

function svcStopProjection(uid: number, stop: boolean): string {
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

function svcCountSignatures(t: TestContext): { count: number } {
	const counter = { count: 0 }
	const original = Keyring.prototype.signDigest
	Keyring.prototype.signDigest = function (this: Keyring, address: string, digest: string) {
		counter.count++
		return original.call(this, address, digest)
	}
	t.after(() => { Keyring.prototype.signDigest = original })
	return counter
}

function svcRowAt(i: number): ClWithdrawRow {
	return { blockNumber: 500, withdrawalIndex: i, to: i % 2 === 0 ? SVC_POOL : SVC_PROJECT, amountWei: BigInt(i + 1) }
}

function svcRequest(rows: readonly ClWithdrawRow[]) {
	const data = SVC_BATCH.encodeFunctionData('withdrawNativeBatch', [rows.map((row) => row.to), rows.map((row) => row.amountWei)])
	return {
		admissionVersion: CL_WITHDRAW_VERSION, keyArray: SVC_ARRAY, chainId: CHAIN, to: SVC_CONTRACT, data, value: '0',
		idempotencyKey: clWithdrawKey(CHAIN, SVC_CONTRACT, rows),
		clWithdrawRows: rows.map((row) => ({ blockNumber: row.blockNumber, withdrawalIndex: row.withdrawalIndex, to: row.to, amountWei: row.amountWei.toString() })),
	}
}

/** An unlocked service with two cluster wallets, the CL fence open and STOP never refusing. */
async function svcFixture(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gas-standby-svc-')))
	const uid = process.getuid!()
	const gid = process.getgid!()
	const raws: string[] = []
	const chain: SvcChain = { gasPrice: SVC_LOW_HEX, finalized: SVC_RECEIPT_BLOCK - 1, receiptBlock: SVC_RECEIPT_BLOCK, blockHash: '0x' + 'ab'.repeat(32), receipts: new Map() }
	const rpc = await svcStartRpc(raws, chain)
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
		await svcSleep(400)
		await new Promise<void>((done) => listener.close(() => done()))
		await rpc.close()
		rmSync(dir, { recursive: true, force: true })
	})
	await new Promise<void>((resolve) => listener.listen(challenge, () => resolve()))
	chmodSync(challenge, 0o620)
	writeFileSync(lease, '', { mode: 0o640 })
	writeFileSync(projection, svcStopProjection(uid, true), { mode: 0o640 })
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
	const body = addArray(emptyRegistry(keyring.pmAddress, keyring.attestorAddress), hd, SVC_ARRAY, 2, [CHAIN])
	saveRegistry(join(dir, 'registry.json'), signRegistry(keyring, body))
	keyring.wipe()
	hd.wipe()
	writeFileSync(join(dir, 'vault.json'), await createVaultJson(mnemonicToEntropyBytes(phrase), SVC_PASSWORD, 2 ** 12), { mode: 0o600 })
	writeFileSync(join(dir, 'policy.json'), JSON.stringify({
		version: 1,
		clients: { [SVC_CLIENT]: { arrays: { [SVC_ARRAY]: { chains: [CHAIN], maxInflightPerKey: 8, allow: [SVC_RULE], maxGasPriceGwei: { [String(CHAIN)]: 0.03 } } } } },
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
		gasKeeper: { enabled: false, refusedOwners: [SVC_OUTSIDE], intervalMs: 60000, chains: {} },
		clScopeStop: true,
		clWithdrawBatch: true,
		clAdmission: { ledgerId, ledgerInstanceId },
		clSignerPool: { clusterTopUp: true,
			client: SVC_CLIENT, keyArray: SVC_ARRAY, contract: SVC_CONTRACT, minWallets: 2, maxWallets: 2, growAtPending: 2,
			minGasBalanceWei: '1', maxGrantGasPriceWei: '20000000',
		},
		claimStopObservation: {
			client: SVC_CLIENT, array: SVC_ARRAY, chainId: CHAIN, projectionFile: projection, writerLeaseFile: lease,
			challengeSocket: challenge, expectedUid: uid, expectedGid: gid,
		},
	}))
	const ingress = { isListening: () => true } as unknown as GuardedClIngress
	const service = new SignerService(loadConfig(join(dir, 'config.json')), undefined, ingress)
	svc = service
	await service.unlock(SVC_PASSWORD)
	// darwin has no flock, so the open phase is written in the product's durable format, and the fence passes through.
	const generation = randomUUID()
	const temp = join(dir, 'cl-scope-stop', `state-${randomUUID()}.tmp`)
	writeFileSync(temp, JSON.stringify({ generation, phase: 'open' }), { mode: 0o600 })
	renameSync(temp, join(dir, 'cl-scope-stop', 'state.json'))
	const passFence = { effect: async (_key: string, invoke: () => unknown) => invoke() } as unknown as ScopeWork
	const internals = service as unknown as SvcInternals
	internals.clStop.withWork = async (_route: unknown, callback: (work: ScopeWork) => unknown) => callback(passFence)
	internals.clCluster = internals.createClCluster(internals.clPool)
	const members = internals.activeAddresses(SVC_ARRAY)
	assert.equal(members.length, 2)
	for (const member of members) internals.clCluster!.addWallet(member)
	const ticker = setInterval(() => internals.dispatchClJobs(), 500)
	ticker.unref()
	worker = ticker
	internals.clWorker = ticker
	return { svc: service, internals, chain, raws, signatures: svcCountSignatures(t) }
}

test('[协议50] 服务层：签前复核判 hold 时，提现不记 O1 失败、不记拒绝、不耗 nonce；放行后按原位签出一次', async (t) => {
	const { svc, internals, chain, raws, signatures } = await svcFixture(t)
	internals.openClStop = () => ({ recheck: async () => {}, close: () => {} })
	// The cluster's market reading is set directly: the gate's 10-second read cadence runs on the real clock here, so a test cannot advance it.
	const cluster = internals.clCluster as unknown as { marketPriceWei: bigint | null; readPriceTick(): Promise<void> }
	const txm = svc.txm as unknown as { send(req: SendRequest): Promise<unknown> }
	const realSend = txm.send.bind(svc.txm)
	let holds = 0
	let armed = true
	txm.send = async (req: SendRequest) => {
		const recheck = (req as { clRetryLease?: ClusterLease }).clRetryLease?.signRecheck
		if (armed && recheck !== undefined) {
			armed = false
			// The market reading turns over cap after the lease and before the key, so the sign-time re-judgement holds the request.
			chain.gasPrice = SVC_HIGH_HEX
			cluster.marketPriceWei = HIGH
			if (recheck() === 'hold') {
				holds++
				// The same refusal the transaction manager raises before key use on a hold.
				throw new SignerError(ErrorCode.UPSTREAM, 'CL gas standby held the request before key use', { clGasStandbyHold: true })
			}
		}
		return realSend(req)
	}
	const request = svcRequest([svcRowAt(1), svcRowAt(2)])
	await svc.acceptClPayment(SVC_CLIENT, request as never, SVC_AUTH, {} as ScopeWork)
	await svcHydrateWalletFacts(internals.clPool)
	await svcWaitUntil(() => holds === 1, 5000)
	await svcSleep(400)
	assert.equal(holds, 1, 'the sign-time re-judgement held the request once')
	assert.equal(signatures.count, 0, 'nothing reaches the key while the request is held')
	assert.equal(raws.length, 0, 'nothing is broadcast while the request is held')
	assert.equal(svc.txm.clWithdrawRecord(SVC_CLIENT, request.idempotencyKey).record, undefined, 'no record: the held attempt consumed no nonce')
	assert.equal(internals.clWithdrawLastFailures.size, 0, 'a sign-time hold is not an O1 last failure')
	assert.equal(internals.clWithdrawRefusals.size, 0, 'a sign-time hold is not a refusal')
	// The market reading falls back under cap. The gate resumes on its next allowed read, so reads repeat until it signs.
	chain.gasPrice = SVC_LOW_HEX
	const released = Date.now() + 30_000
	while (signatures.count === 0 && Date.now() < released) {
		await cluster.readPriceTick()
		await svcSleep(500)
	}
	await svcWaitUntil(() => signatures.count === 1, 5000)
	await svcSleep(300)
	assert.equal(svc.txm.clWithdrawRecord(SVC_CLIENT, request.idempotencyKey).record?.nonce, 0, 'the first signature uses nonce 0')
	assert.equal(internals.clWithdrawLastFailures.size, 0, 'still no O1 last failure after the release')
	assert.equal(internals.clWithdrawRefusals.size, 0, 'still no refusal after the release')
})
