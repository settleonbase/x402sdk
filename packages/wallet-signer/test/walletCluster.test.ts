import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ErrorCode, SignerError } from '../src/errors'
import { normalizeClSignerPoolConfig } from '../src/clSignerPool'
import { WalletCluster } from '../src/walletCluster'

// Synthetic fixtures only (not real accounts).
const W = ['0x' + '11'.repeat(20), '0x' + '12'.repeat(20), '0x' + '13'.repeat(20), '0x' + '14'.repeat(20)]
const PM = '0x' + '99'.repeat(20)

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

function deferred() {
	let resolve!: () => void
	let reject!: (reason: unknown) => void
	const promise = new Promise<void>((res, rej) => { resolve = () => res(); reject = rej })
	return { promise, resolve, reject }
}

/** Manual clock: timers fire only when advanced. live() counts timers still armed. */
function clock() {
	let t = 0
	const timers: { at: number; fn: () => void; live: boolean }[] = []
	return {
		now: () => t,
		schedule: (ms: number, fn: () => void) => {
			const timer = { at: t + ms, fn, live: true }
			timers.push(timer)
			return { cancel: () => { timer.live = false } }
		},
		live: () => timers.filter((timer) => timer.live).length,
		async advance(ms: number) {
			t += ms
			for (const timer of timers) {
				if (timer.live && timer.at <= t) {
					timer.live = false
					timer.fn()
					await flush()
				}
			}
		},
	}
}

function make(extra: Partial<ConstructorParameters<typeof WalletCluster>[0]> = {}) {
	const clk = clock()
	const holds = new Map<string, ReturnType<typeof deferred>>()
	const audit: Record<string, unknown>[] = []
	const cluster = new WalletCluster({
		completion: (wallet) => holds.get(wallet)?.promise ?? Promise.resolve(),
		forbidden: () => [PM],
		now: clk.now,
		schedule: clk.schedule,
		audit: (event) => audit.push(event),
		parkMs: 1_000,
		priceBackoffMs: 100,
		random: () => 0,
		...extra,
	})
	return { cluster, clk, holds, audit }
}

const tagged = (wallet: string) => new SignerError(ErrorCode.UPSTREAM, 'balance below worst-case gas', { preSignWallet: wallet })

test('standby: an idle queue arms no timer, and an enqueue leases the first idle wallet at once', async () => {
	const { cluster, clk } = make()
	cluster.addWallet(W[0]!)
	assert.equal(clk.live(), 0)
	assert.equal(await cluster.run('r1', async (wallet) => wallet), W[0])
	assert.equal(clk.live(), 0, 'no timer while idle')
	assert.equal(cluster.pendingRequests(), 0)
	assert.equal(cluster.idleWallets(), 1)
})

test('FIFO: one wallet serves requests in enqueue order', async () => {
	const { cluster } = make()
	cluster.addWallet(W[0]!)
	const order: string[] = []
	await Promise.all(['r1', 'r2', 'r3'].map((key) => cluster.run(key, async () => { order.push(key) })))
	assert.deepEqual(order, ['r1', 'r2', 'r3'])
})

test('requests refused before signing keep their original FIFO position when they return in the reverse order', async () => {
	const { cluster } = make()
	cluster.addWallet(W[0]!)
	cluster.addWallet(W[1]!)
	const leased: string[] = []
	const gateA = deferred()
	const gateB = deferred()
	// The first lease of each request is refused before signing; its second lease succeeds, so each request is leased exactly twice.
	const run = (key: string, gate: ReturnType<typeof deferred>) => cluster.run(key, async (wallet) => {
		leased.push(key)
		if (leased.filter((item) => item === key).length > 1) return wallet
		await gate.promise
		throw tagged(wallet)
	})
	const a = run('a', gateA)
	const b = run('b', gateB)
	await flush()
	assert.deepEqual(leased, ['a', 'b'], 'both requests hold a wallet')
	// a returns first and b second, which is the order that a head-only unshift reverses.
	gateA.resolve()
	await flush()
	gateB.resolve()
	await flush()
	cluster.addWallet(W[2]!)
	await flush()
	assert.deepEqual(leased, ['a', 'b', 'a', 'b'], 'the refused requests lease again in their original enqueue order')
	await Promise.all([a, b])
})

test('requests refused before signing keep their original FIFO position when the later request returns first', async () => {
	const { cluster } = make()
	cluster.addWallet(W[0]!)
	cluster.addWallet(W[1]!)
	const leased: string[] = []
	const gateA = deferred()
	const gateB = deferred()
	// The same two refusals as the test above, but the later request b returns first. Appending on refusal would lease b before a.
	const run = (key: string, gate: ReturnType<typeof deferred>) => cluster.run(key, async (wallet) => {
		leased.push(key)
		if (leased.filter((item) => item === key).length > 1) return wallet
		await gate.promise
		throw tagged(wallet)
	})
	const a = run('a', gateA)
	const b = run('b', gateB)
	await flush()
	assert.deepEqual(leased, ['a', 'b'], 'both requests hold a wallet')
	gateB.resolve()
	await flush()
	gateA.resolve()
	await flush()
	cluster.addWallet(W[2]!)
	await flush()
	assert.deepEqual(leased, ['a', 'b', 'a', 'b'], 'the refused requests lease again in their original enqueue order, whichever returns first')
	await Promise.all([a, b])
})

test('concurrency: four wallets run four requests on distinct wallets; the fifth waits for the first returned wallet', async () => {
	const { cluster } = make()
	for (const wallet of W) cluster.addWallet(wallet)
	const gates = [0, 1, 2, 3, 4].map(() => deferred())
	const started: string[] = []
	const runs = [0, 1, 2, 3, 4].map((i) => cluster.run(`r${i}`, async (wallet) => {
		started.push(wallet)
		await gates[i]!.promise
	}))
	await flush()
	assert.equal(started.length, 4)
	assert.equal(new Set(started).size, 4, 'each in-flight request has its own wallet')
	assert.equal(cluster.pendingRequests(), 1)
	gates[0]!.resolve()
	await runs[0]
	await flush()
	assert.equal(started.length, 5)
	assert.equal(started[4], started[0], 'the fifth request takes the wallet returned first')
	gates.forEach((gate) => gate.resolve())
	await Promise.all(runs)
})

test('completion gate: a wallet is not returned before its signed transaction completes; the request resolves after broadcast', async () => {
	const { cluster, holds } = make()
	cluster.addWallet(W[0]!)
	const hold = deferred()
	holds.set(W[0]!, hold)
	const first = await cluster.run('r1', async (_wallet, lease) => { lease.occupy(); return 'broadcast' })
	assert.equal(first, 'broadcast', 'the request does not wait for completion')
	let secondDone = false
	const second = cluster.run('r2', async (wallet) => wallet).then((wallet) => { secondDone = true; return wallet })
	await flush()
	assert.equal(cluster.pendingRequests(), 1, 'the occupied wallet is not leased before completion')
	assert.equal(secondDone, false)
	assert.equal(cluster.status().completing, 1)
	hold.resolve()
	assert.equal(await second, W[0])
	assert.equal(cluster.status().completing, 0)
})

test('untagged failure after a possible signature keeps the wallet until completion, then returns it', async () => {
	const { cluster, holds } = make()
	cluster.addWallet(W[0]!)
	const hold = deferred()
	holds.set(W[0]!, hold)
	await assert.rejects(cluster.run('r1', async (_wallet, lease) => { lease.occupy(); throw new Error('broadcast outcome unknown') }), /unknown/)
	const next = cluster.run('r2', async (wallet) => wallet)
	await flush()
	assert.equal(cluster.pendingRequests(), 1, 'the wallet with an unknown outcome is not reused')
	hold.resolve()
	assert.equal(await next, W[0])
})

test('single-wallet fault isolation: a pre-signing failure parks only that wallet; the request moves to another wallet', async () => {
	const { cluster, clk } = make()
	cluster.addWallet(W[0]!)
	cluster.addWallet(W[1]!)
	const seen: string[] = []
	const out = await cluster.run('r1', async (wallet) => {
		seen.push(wallet)
		if (wallet === W[0]) throw tagged(W[0]!)
		return wallet
	})
	assert.equal(out, W[1])
	assert.deepEqual(seen, [W[0], W[1]])
	assert.equal(cluster.status().parked, 1)
	assert.equal(await cluster.run('r2', async (wallet) => wallet), W[1], 'the parked wallet is skipped')
	assert.equal(cluster.idleWallets(), 1)
	await clk.advance(1_000)
	assert.equal(cluster.status().parked, 0)
	assert.equal(cluster.idleWallets(), 2, 'the parked wallet returns to the tail after parkMs')
})

test('price-cap wait: the wallet returns at once and the request retries at the head after a jittered backoff', async () => {
	const { cluster, clk } = make()
	cluster.addWallet(W[0]!)
	let calls = 0
	const out = cluster.run('r1', async (wallet) => {
		calls++
		if (calls === 1) throw new SignerError(ErrorCode.GAS_PRICE_TOO_HIGH, 'gas price above cap')
		return wallet
	})
	await flush()
	assert.equal(calls, 1)
	assert.equal(cluster.idleWallets(), 1, 'the wallet is not held during the price wait')
	await clk.advance(99)
	assert.equal(calls, 1, 'the retry waits for the backoff')
	await clk.advance(1)
	assert.equal(await out, W[0])
	assert.equal(calls, 2)
})

test('skipped wallets keep their place and are not consumed; a request waits without timer or timeout', async () => {
	const { cluster, clk } = make()
	cluster.addWallet(W[0]!)
	cluster.addWallet(W[1]!)
	const late = cluster.run('r1', async (wallet) => wallet, (wallet) => wallet === W[2])
	await flush()
	assert.equal(cluster.pendingRequests(), 1)
	assert.equal(cluster.idleWallets(), 2)
	assert.equal(clk.live(), 0, 'no timer while waiting for an accepted wallet')
	await clk.advance(10 * 60_000)
	assert.equal(cluster.pendingRequests(), 1, 'no timeout')
	cluster.addWallet(W[2]!)
	assert.equal(await late, W[2])
	assert.equal(cluster.idleWallets(), 3, 'the skipped wallets were not consumed')
})

test('dedupe: addWallet refuses queued, leased and completing members', async () => {
	const { cluster, holds } = make()
	assert.equal(cluster.addWallet(W[0]!), true)
	assert.equal(cluster.addWallet(W[0]!), false, 'queued')
	const gate = deferred()
	const leased = cluster.run('r1', async (_wallet, lease) => { await gate.promise; lease.occupy() })
	assert.equal(cluster.addWallet(W[0]!), false, 'leased')
	const hold = deferred()
	holds.set(W[0]!, hold)
	gate.resolve()
	await leased
	assert.equal(cluster.addWallet(W[0]!), false, 'completing')
	hold.resolve()
	await flush()
	assert.equal(cluster.addWallet(W[0]!), false, 'a returned member is still a member')
	assert.equal(cluster.status().members, 1)
})

test('PM is never a cluster member: addWallet refuses the PM, and a forbidden address that reaches the queue is never leased', async () => {
	const { cluster, audit } = make()
	assert.throws(() => cluster.addWallet(PM), /refuses the PM/)
	let forbidden: string[] = []
	const late = make({ forbidden: () => forbidden })
	late.cluster.addWallet(W[0]!)
	forbidden = [W[0]!]
	const pending = late.cluster.run('r1', async (wallet) => wallet)
	await flush()
	assert.equal(late.cluster.pendingRequests(), 1, 'the forbidden member is not leased')
	assert.ok(late.audit.some((event) => event.event === 'cl.cluster.forbidden_removed'))
	late.cluster.addWallet(W[1]!)
	assert.equal(await pending, W[1])
	assert.equal(audit.length, 0)
})

test('STOP or locked gate: no request is leased until the gate opens, and a run never starts while closed', async () => {
	let open = false
	const { cluster } = make({ mayLease: () => open })
	cluster.addWallet(W[0]!)
	let ran = 0
	const pending = cluster.run('r1', async () => { ran++ })
	await flush()
	assert.equal(ran, 0)
	assert.equal(cluster.pendingRequests(), 1)
	open = true
	cluster.wake()
	await pending
	assert.equal(ran, 1)
})

test('config: the settlement pool refuses the PM array as its key array', () => {
	const raw = {
		client: 'vdr-payout', keyArray: 'PM', contract: '0x' + 'ab'.repeat(20), minWallets: 2, maxWallets: 4,
		growAtPending: 2, minGasBalanceWei: '10', maxGrantGasPriceWei: '30000000',
	}
	assert.throws(() => normalizeClSignerPoolConfig(raw), /dedicated key array/)
})
