import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ErrorCode, SignerError } from '../src/errors'
import { normalizeClSignerPoolConfig } from '../src/clSignerPool'
import { WalletCluster } from '../src/walletCluster'
import { ClGasStandbyGate } from '../src/clGasStandby'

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

/** A head estimate that finishes `ms` after it starts, on the manual clock. Counts how many estimates started. */
function timedRefresh(clk: ReturnType<typeof clock>, ms: number, counter: { n: number }) {
	return () => {
		counter.n++
		const done = deferred()
		clk.schedule(ms, () => done.resolve())
		return done.promise
	}
}

/** Wakes every 500 ms for 20 rounds. The tail joins after the first wake, so the head's estimate is already in flight. */
async function wakeRounds(clk: ReturnType<typeof clock>, cluster: WalletCluster, joinTail: () => void) {
	for (let round = 0; round < 20; round++) {
		await clk.advance(500)
		cluster.wake()
		if (round === 0) joinTail()
		await flush()
	}
}

test('head refresh: an estimate longer than the wake interval still leases the head (wake every 500 ms, estimate 600 ms)', async () => {
	const { cluster, clk } = make()
	const estimates = { n: 0 }
	const ran: string[] = []
	cluster.addWallet(W[0]!)
	const head = cluster.run('head', async () => { ran.push('head') }, () => true, timedRefresh(clk, 600, estimates))
	let tail: Promise<unknown> = Promise.resolve()
	await wakeRounds(clk, cluster, () => { tail = cluster.run('tail', async () => { ran.push('tail') }) })
	assert.ok(ran.includes('head'), `head request was not executed after 20 rounds (estimates started: ${estimates.n})`)
	assert.ok(ran.includes('tail'), 'tail request was not executed after 20 rounds')
	await Promise.all([head, tail])
})

test('control: an estimate shorter than the wake interval (100 ms) leases the head at once', async () => {
	const { cluster, clk } = make()
	const estimates = { n: 0 }
	const ran: string[] = []
	cluster.addWallet(W[0]!)
	const head = cluster.run('head', async () => { ran.push('head') }, () => true, timedRefresh(clk, 100, estimates))
	let tail: Promise<unknown> = Promise.resolve()
	await wakeRounds(clk, cluster, () => { tail = cluster.run('tail', async () => { ran.push('tail') }) })
	assert.ok(ran.includes('head'), 'head request was not executed after 20 rounds')
	assert.ok(ran.includes('tail'), 'tail request was not executed after 20 rounds')
	assert.equal(estimates.n, 1, 'one estimate is enough when it finishes before the next wake')
	await Promise.all([head, tail])
})

const GAS_CAP = 30_000_000n
const GAS_HIGH = 50_000_000n
const GAS_LOW = 10_000_000n

/** Settles into a plain record so a test can assert pending, resolved or rejected without awaiting a request that may never run. */
function track(p: Promise<unknown>): { state: 'pending' | 'resolved' | 'rejected' } {
	const out: { state: 'pending' | 'resolved' | 'rejected' } = { state: 'pending' }
	p.then(() => { out.state = 'resolved' }, () => { out.state = 'rejected' })
	return out
}

/** One wake per second for `seconds` seconds on the manual clock. */
async function idleSeconds(clk: ReturnType<typeof clock>, cluster: WalletCluster, seconds: number) {
	for (let s = 0; s < seconds; s++) {
		await clk.advance(1_000)
		cluster.wake()
	}
}

test('gas standby hold: the head is not taken while the gate holds it; the slot or a price fall-back releases it', async () => {
	const gate = new ClGasStandbyGate({ lineId: 'cl-unified' })
	const price = { value: GAS_HIGH as bigint | null }
	const { cluster, clk } = make({ gasStandby: gate, readMarketPrice: async () => price.value })
	const ran: string[] = []
	const head = track(cluster.run('A', async (wallet) => { ran.push(wallet); return wallet }, () => true, undefined, () => 'open',
		{ gasRequestId: 'A', capWei: GAS_CAP, hand: 'first' }))
	await clk.advance(10_000)
	cluster.addWallet(W[0]!)
	await flush()
	assert.equal(gate.snapshot().active, true, 'gas standby is active above the cap')
	await clk.advance(60_000)
	assert.equal(ran.length, 0, 'the held head takes no wallet')
	assert.equal(cluster.idleWallets(), 1, 'the wallet stays idle while held')
	price.value = GAS_LOW
	await clk.advance(300_000)
	assert.equal(head.state, 'resolved', 'the head is released once the gate lets it go')
	assert.equal(ran.length, 1)
})

test('STOP or lock during an estimate: the finished estimate is not used, and leasing resumes only after a fresh estimate', async () => {
	let open = true
	const { cluster, clk } = make({ mayLease: () => open })
	const estimates = { n: 0 }
	const ranAt: number[] = []
	cluster.addWallet(W[0]!)
	const head = track(cluster.run('head', async () => { ranAt.push(clk.now()) }, () => true, timedRefresh(clk, 600, estimates)))
	await clk.advance(100)
	open = false
	await clk.advance(500)
	assert.equal(ranAt.length, 0, 'no lease while leasing is closed')
	open = true
	// Resume through an enqueue, not a wake, so the re-estimate must come from the flag set when the estimate finished.
	track(cluster.run('C', async () => undefined))
	await flush()
	assert.equal(estimates.n, 2, 'after resume the head is estimated again, not reused')
	await clk.advance(600)
	assert.equal(head.state, 'resolved')
	assert.deepEqual(ranAt, [1200], 'leased only after the second estimate')
})

test('requeue after a price wait: the head is estimated again before it leases', async () => {
	const { cluster, clk } = make()
	const estimates = { n: 0 }
	const runs: number[] = []
	cluster.addWallet(W[0]!)
	let calls = 0
	const head = track(cluster.run('head', async (wallet) => {
		calls++
		runs.push(clk.now())
		if (calls === 1) throw new SignerError(ErrorCode.GAS_PRICE_TOO_HIGH, 'gas price above cap')
		return wallet
	}, () => true, timedRefresh(clk, 100, estimates)))
	await clk.advance(100)
	assert.equal(calls, 1)
	assert.equal(estimates.n, 2, 'the requeued head starts its new estimate at once')
	await clk.advance(100)
	assert.equal(head.state, 'resolved')
	assert.deepEqual(runs, [100, 200], 'the second lease happens only after the second estimate finishes')
})

test('a head replaced during its estimate: the old estimate is not applied to the new head', async () => {
	const { cluster, clk } = make()
	const xEstimates = { n: 0 }
	const yEstimates = { n: 0 }
	const ran: string[] = []
	const x = track(cluster.run('X', async () => { ran.push('X') }, () => true, timedRefresh(clk, 600, xEstimates)))
	const y = track(cluster.run('Y', async () => { ran.push('Y') }, () => true, timedRefresh(clk, 300, yEstimates)))
	await clk.advance(100)
	assert.equal(cluster.failQueued('X', new Error('removed')), true)
	await flush()
	assert.equal(yEstimates.n, 1, 'Y is estimated on its own once it is the head')
	await clk.advance(300)
	assert.equal(ran.length, 0, 'no wallet yet')
	await clk.advance(200)
	assert.equal(ran.length, 0, 'the removed head estimate does not lease for the new head')
	cluster.addWallet(W[0]!)
	await flush()
	assert.equal(yEstimates.n, 2, 'Y is estimated again when a wallet arrives')
	await clk.advance(300)
	assert.deepEqual(ran, ['Y'])
	assert.equal(x.state, 'rejected')
	assert.equal(y.state, 'resolved')
})

test('one wallet: each request runs once, and the wallet is not leased to a second request while in use', async () => {
	const { cluster } = make()
	cluster.addWallet(W[0]!)
	const gate = deferred()
	const runs = { A: 0, B: 0 }
	const a = cluster.run('A', async (wallet) => { runs.A++; await gate.promise; return wallet })
	const b = cluster.run('B', async (wallet) => { runs.B++; return wallet })
	await flush()
	assert.deepEqual(runs, { A: 1, B: 0 }, 'B waits while the only wallet is in use')
	assert.equal(cluster.pendingRequests(), 1)
	gate.resolve()
	assert.equal(await a, W[0])
	assert.equal(await b, W[0])
	assert.deepEqual(runs, { A: 1, B: 1 }, 'each request ran exactly once')
})

test('no accepted wallet: the head waits, nothing is signed, and cl.cluster.head_wait reports accepted 0', async () => {
	const { cluster, clk, audit } = make()
	const estimates = { n: 0 }
	const ran: string[] = []
	cluster.addWallet(W[0]!)
	const head = track(cluster.run('A', async (wallet) => { ran.push(wallet); return wallet }, () => false, timedRefresh(clk, 100, estimates)))
	await idleSeconds(clk, cluster, 70)
	assert.equal(ran.length, 0, 'nothing is signed')
	assert.equal(head.state, 'pending')
	assert.equal(cluster.idleWallets(), 1)
	assert.ok(estimates.n >= 1, 'the head is estimated while it waits')
	const waits = audit.filter((event) => event.event === 'cl.cluster.head_wait')
	assert.equal(waits.length, 1)
	assert.equal(waits[0]!.accepted, 0)
	assert.ok((waits[0]!.waitedMs as number) > 60_000)
	assert.ok((waits[0]!.refreshes as number) >= 1)
})

test('cl.cluster.head_wait: at most one line per 60 s for the same head, with the fixed field set only', async () => {
	const { cluster, clk, audit } = make()
	cluster.addWallet(W[0]!)
	cluster.run('A', async () => undefined, () => false)
	await idleSeconds(clk, cluster, 200)
	const waits = audit.filter((event) => event.event === 'cl.cluster.head_wait')
	assert.deepEqual(waits.map((event) => event.waitedMs), [61_000, 121_000, 181_000], 'logged at 61 s, 121 s and 181 s')
	for (const event of waits) {
		assert.deepEqual(Object.keys(event).sort(), ['accepted', 'event', 'idle', 'lastRefreshMs', 'mayLease', 'queued', 'refreshes', 'refreshing', 'waitedMs'])
	}
})

test('cl.cluster.head_wait: a new head starts its own 60 s count; the count does not carry over from the replaced head', async () => {
	const { cluster, clk, audit } = make()
	cluster.addWallet(W[0]!)
	track(cluster.run('A', async () => undefined, () => false))
	await idleSeconds(clk, cluster, 61)
	assert.equal(cluster.failQueued('A', new Error('replaced')), true)
	track(cluster.run('B', async () => undefined, () => false))
	await idleSeconds(clk, cluster, 61)
	const waits = audit.filter((event) => event.event === 'cl.cluster.head_wait')
	assert.deepEqual(waits.map((event) => event.waitedMs), [61_000, 61_000], 'the second head is timed from its own arrival')
})

test('a requeue during an estimate: the estimate that was running before the requeue is not applied', async () => {
	const { cluster, clk } = make()
	const estimates = { n: 0 }
	const runs: number[] = []
	cluster.addWallet(W[0]!)
	let calls = 0
	const head = track(cluster.run('X', async (wallet) => {
		calls++
		runs.push(clk.now())
		if (calls === 1) throw new SignerError(ErrorCode.GAS_PRICE_TOO_HIGH, 'gas price above cap')
		return wallet
	}, () => true, timedRefresh(clk, 600, estimates)))
	// A later request's pump (no wake) leases X while its first estimate still runs; the price wait then requeues X.
	track(cluster.run('C', async () => undefined))
	await clk.advance(600)
	assert.equal(estimates.n, 2, 'the requeued head starts a fresh estimate instead of using the old one')
	assert.deepEqual(runs, [0], 'X is not leased again with the estimate that finished at 600')
	await clk.advance(600)
	assert.equal(head.state, 'resolved')
	assert.deepEqual(runs, [0, 1200], 'the second lease happens after the fresh estimate')
})

test('cl.cluster.head_wait: a lease clears the wait, so a requeued head is timed from its new arrival', async () => {
	let ready = false
	const { cluster, clk, audit } = make()
	let calls = 0
	cluster.addWallet(W[0]!)
	track(cluster.run('A', async (wallet) => {
		calls++
		if (calls === 1) {
			ready = false
			throw new SignerError(ErrorCode.GAS_PRICE_TOO_HIGH, 'gas price above cap')
		}
		return wallet
	}, () => ready))
	await idleSeconds(clk, cluster, 61)
	ready = true
	cluster.wake()
	await flush()
	assert.equal(calls, 1, 'the head leased once and then waits after the price backoff')
	await idleSeconds(clk, cluster, 61)
	const waits = audit.filter((event) => event.event === 'cl.cluster.head_wait')
	assert.deepEqual(waits.map((event) => event.waitedMs), [61_000, 61_000], 'the requeued head is timed from its own arrival, not from the first wait')
})

test('cl.cluster.head_wait: a failing audit write does not reach wake(), and the queue still runs', async () => {
	let ready = false
	let attempts = 0
	const ran: string[] = []
	const { cluster, clk } = make({
		audit: (event) => {
			if (event.event === 'cl.cluster.head_wait') {
				attempts++
				throw new Error('audit disk full')
			}
		},
	})
	cluster.addWallet(W[0]!)
	const a = cluster.run('A', async (wallet) => { ran.push('A'); return wallet }, () => ready)
	for (let s = 0; s < 70; s++) {
		await clk.advance(1_000)
		assert.doesNotThrow(() => cluster.wake(), 'wake() must not throw when the head_wait audit write fails')
	}
	assert.equal(attempts, 1, 'the line is attempted once in the interval and dropped, not retried')
	const b = cluster.run('B', async (wallet) => { ran.push('B'); return wallet })
	const bState = track(b)
	await flush()
	assert.notEqual(bState.state, 'rejected', 'a request queued after the failed write is not refused')
	ready = true
	assert.doesNotThrow(() => cluster.wake(), 'wake() must not throw when the head leases')
	assert.equal(await a, W[0])
	assert.equal(await b, W[0])
	assert.deepEqual(ran, ['A', 'B'], 'the head and the request behind it each run once')
})
