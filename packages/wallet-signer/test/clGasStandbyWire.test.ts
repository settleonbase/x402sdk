import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Transaction, Wallet } from 'ethers'
import { AuditLog } from '../src/audit'
import { ClGasStandbyGate } from '../src/clGasStandby'
import type { Keyring } from '../src/keyring'
import { ErrorCode, SignerError } from '../src/errors'
import { TxManager, type SendRequest } from '../src/txManager'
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
	provider.getFeeData = async () => ({ gasPrice: fee.gasPrice, maxFeePerGas: fee.gasPrice, maxPriorityFeePerGas: 1n })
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
