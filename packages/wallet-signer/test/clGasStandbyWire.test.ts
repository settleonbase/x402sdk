import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ClGasStandbyGate } from '../src/clGasStandby'
import { ErrorCode, SignerError } from '../src/errors'
import { WalletCluster, type ClusterLease } from '../src/walletCluster'

// The CL line cap is 0.03 Gwei (CL_WITHDRAW_MAX_GAS_PRICE_GWEI); the high price is 0.05 Gwei.
const CAP = 30_000_000n
const HIGH = 50_000_000n
const T0 = 1_800_000_000_000
const LINE = 'cl-unified'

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
