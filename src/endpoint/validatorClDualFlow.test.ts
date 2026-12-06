/**
 * Dual-flow regression tests for the claim reporter. Stub provider / contract / signer only; no network, no socket.
 * (b)  Each process start fixes H anew from the live confirmed block. History resumes at its last contiguous block + 1
 *      and fills up to the new H; realtime starts at H + 1; no block is committed twice.
 * (b2) A realtime span left by an earlier start is skipped by history, never rescanned.
 * (b3) A candidate below a cursor is held: H never moves backward and nothing is scanned.
 * (b4) Random restarts keep every cursor monotone and commit every block exactly once.
 * (c)  A hung historical RPC does not block realtime scanning, queueing or payment.
 * (d)  The first batch reads only its own keys (no full-queue scan) and signing runs through one serial lane.
 * (e)  The same key arriving from both lines is paid once.
 * (f)  An H candidate with no readable hash, or another height, is UNKNOWN: no lock and no tip-hash fallback.
 * (g)  An unreadable or wrong-height block in the reorg check is UNKNOWN, not a reorg: no rollback.
 * (h)  A flush job that never settles is ALERTed by the watchdog; the lane stays busy and nothing is re-signed.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ethers } from 'ethers'
import { commitScanProgress, commitScanProgressV3, prepareSettleIntent, withdrawalEventKey, type DualCursorState, type PendingEntryJson } from './vdrDualCursor.js'
import { paidThroughFor, v3Disk } from './clV3TestSeed.js'
import type { VdrSignerTx } from './vdrPayoutSigner.js'
import {
	__engHarnessEnterResidentSession,
	__engHarnessResetStateCache,
	__engHarnessRunTickOnce,
	__engHarnessRunWorkerOnce,
	__setFlushTestHooks,
	flushWatchdogStatus,
	mutateState,
	peekValidatorClRewardPayoutState,
	type FlushTestHooks,
} from './validatorClRewardPayoutReporter.js'

// r2.6 §1 / review M1: the VDR proxy is the canonical address; the environment may only confirm it (start refuses any other value).
const PROXY = ethers.getAddress('0xc71e246DD78B37C2fABc905D340932F28F503433')
const PUBKEY = '0x' + '11'.repeat(48)
const BENEFICIARY = ethers.getAddress('0x' + '33'.repeat(20))
const SETTLE_IFACE = new ethers.Interface(['function settleNodeRewards(uint256[] guardianIds, uint256[] amounts, bytes32[] eventKeys)'])

type Chain = {
	head: number
	/** Block numbers at or below this value never answer (RPC hang). */
	hangAtOrBelow: number
	/** Heights whose block read returns null (unreadable). */
	missing: Set<number>
	/** Heights whose block reports another number (wrong height). */
	wrongHeight: Set<number>
	fetched: number[]
	withdrawals: Map<number, unknown[]>
	receipts: Map<string, { status: number }>
	/** Per-height block hashes (a reorg overrides them). */
	hashAt: Map<number, string>
	/** Keys the stub contract reports as consumed on chain. */
	consumed: Set<string>
}

type Commit = { line: string; from: number; okThrough: number }

/** Scan windows committed through the serial ledger writer during the current test (reset by install). */
let scanLog: Commit[] = []
let skipLog: { from: number; to: number }[] = []

function hashOf(n: number): string {
	return ethers.id(`block:${n}`).toLowerCase()
}

function makeProvider(chain: Chain) {
	return {
		async getNetwork() {
			return { chainId: 224422n }
		},
		async getBlock(tag: string | number) {
			const n = tag === 'finalized' ? chain.head : Number(tag)
			return { number: n, hash: chain.hashAt.get(n) ?? hashOf(n) }
		},
		async getBlockNumber() {
			return chain.head
		},
		async send(method: string, params: unknown[]) {
			if (method !== 'eth_getBlockByNumber') throw new Error(`unexpected rpc ${method}`)
			const n = params[0] === 'finalized' ? chain.head : Number(BigInt(params[0] as string))
			chain.fetched.push(n)
			if (n <= chain.hangAtOrBelow) return await new Promise<never>(() => {})
			if (chain.missing.has(n)) return null
			const reported = chain.wrongHeight.has(n) ? n + 1 : n
			return {
				number: ethers.toQuantity(reported),
				hash: chain.hashAt.get(n) ?? hashOf(n),
				withdrawals: chain.withdrawals.get(n) ?? [],
			}
		},
		async getFeeData() {
			return { gasPrice: 1_000_000_000n, maxFeePerGas: null }
		},
		async getTransactionReceipt(hash: string) {
			return chain.receipts.get(hash) ?? null
		},
		async getTransaction(_hash: string) {
			return null
		},
		async getTransactionCount(_addr: string, _tag: string) {
			return 0
		},
	}
}

function freshFile(): string {
	return path.join(mkdtempSync(path.join(process.env.VDR_TEST_TMP || tmpdir(), 'dual-flow-')), 'state.json')
}

/** Pending is memory-only in v3: rows given to writeV3Seed are seeded into the resident session by install. */
let seedRows: PendingEntryJson[] = []

/** The disk image of a v2-era boundary: the paid prefix, and the realtime span above H as one follow range (framework 1). */
function writeLedger(file: string, boundaryH: number | null, historicalCursor: number, realtimeCursor: number, _boundaryHash?: string): void {
	writeV3Seed(file, { boundaryH, historicalCursor, realtimeCursor, pending: [], settleIntents: [] })
}

function writeV3Seed(
	file: string,
	o: { boundaryH: number | null; historicalCursor: number; realtimeCursor: number; pending: unknown[]; settleIntents?: unknown[] }
): void {
	__engHarnessResetStateCache()
	const pending = o.pending as PendingEntryJson[]
	seedRows = pending
	const ranges = o.boundaryH !== null && o.realtimeCursor > o.boundaryH ? [{ from: o.boundaryH + 1, to: o.realtimeCursor }] : []
	const paidThrough = paidThroughFor(o.historicalCursor, pending.map((p) => p.blockNumber))
	writeFileSync(file, JSON.stringify({ ...v3Disk({ paidThrough }), followPaidRanges: ranges, settleIntents: o.settleIntents ?? [] }))
}

type InstallOpts = {
	signer?: NonNullable<FlushTestHooks['signerSend']>
	workerTimeoutMs?: number
	flushJobWatchdogMs?: number
	onConsumedRead?: () => void
	chunkBlocks?: number
}

/** Install stubs and start a fresh process generation: the next scan step fixes H again. */
async function install(file: string, chain: Chain, opts: InstallOpts = {}): Promise<void> {
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE = file
	process.env.CONET_VALIDATOR_DEPOSIT_REDEEM = PROXY
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK = '1'
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_CHUNK_BLOCKS = String(opts.chunkBlocks ?? 32)
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_MAX_ENTRIES = '2'
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_ESTIMATE_FROM = '0x' + '11'.repeat(20)
	delete process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_PACK_HASH
	const contract = {
		consumedRewardEventKey: async (k: string) => {
			opts.onConsumedRead?.()
			return chain.consumed.has(k.toLowerCase())
		},
		settleNodeRewards: { estimateGas: async () => 100000n },
		getNodeByValidatorPubkeyHash: async (_h: string) => 1n,
		guardianIdBeneficiary: async (_g: bigint) => BENEFICIARY,
	}
	scanLog = []
	skipLog = []
	__engHarnessResetStateCache() // a new process: H is fixed again on its first scan step
	__engHarnessEnterResidentSession()
	__setFlushTestHooks({
		provider: makeProvider(chain),
		contract: () => contract,
		signerConfig: { socketPath: '/nonexistent-test-socket', keyArray: 'test-key-array' },
		signerSend:
			opts.signer ??
			(async () => {
				throw new Error('signer must not be called in this test')
			}),
		workerTimeoutMs: opts.workerTimeoutMs ?? 5_000,
		flushJobWatchdogMs: opts.flushJobWatchdogMs,
		onScanCommit: (rec) => {
			scanLog.push(rec)
		},
		onSpanSkip: (rec) => {
			skipLog.push(rec)
		},
	})
	if (seedRows.length) await mutateState((st) => commitScanProgressV3(st, { line: 'historical', okThrough: st.historicalCursor, entries: seedRows }))
	seedRows = []
}

function newChain(head: number, hangAtOrBelow = -1): Chain {
	return {
		head,
		hangAtOrBelow,
		missing: new Set(),
		wrongHeight: new Set(),
		fetched: [],
		withdrawals: new Map(),
		receipts: new Map(),
		hashAt: new Map(),
		consumed: new Set(),
	}
}

function st(): DualCursorState {
	return peekValidatorClRewardPayoutState()
}

function range(a: number, b: number): number[] {
	const out: number[] = []
	for (let i = a; i <= b; i++) out.push(i)
	return out
}

/** Expand committed windows into block counts; returns the sorted blocks committed exactly once and any duplicates. */
function countCommits(log: Commit[]): { once: number[]; dupes: number[] } {
	const count = new Map<number, number>()
	for (const r of log) {
		for (let b = r.from; b <= r.okThrough; b++) count.set(b, (count.get(b) ?? 0) + 1)
	}
	const once: number[] = []
	const dupes: number[] = []
	for (const [b, c] of count) {
		if (c === 1) once.push(b)
		else dupes.push(b)
	}
	return { once: once.sort((a, b) => a - b), dupes: dupes.sort((a, b) => a - b) }
}

/** Cursors never move back, H never moves back, and spans are sorted, disjoint and above the history cursor. */
function assertMonotone(prev: DualCursorState, cur: DualCursorState): void {
	assert.ok(cur.historicalCursor >= prev.historicalCursor, `history cursor moved back ${prev.historicalCursor} -> ${cur.historicalCursor}`)
	assert.ok(cur.realtimeCursor >= prev.realtimeCursor, `realtime cursor moved back ${prev.realtimeCursor} -> ${cur.realtimeCursor}`)
	const ph = prev.boundaryH?.blockNumber ?? -1
	const ch = cur.boundaryH?.blockNumber ?? -1
	assert.ok(ch >= ph, `H moved back ${ph} -> ${ch}`)
	if (!cur.boundaryH) return
	const H = cur.boundaryH.blockNumber
	assert.ok(cur.historicalCursor <= H, 'history cursor stays at or below H')
	assert.ok(cur.realtimeCursor >= H, 'realtime cursor stays at or above H')
	let last = -1
	for (const sp of cur.followPaidRanges ?? []) {
		assert.ok(sp.from <= sp.to, 'span is non-empty')
		assert.ok(sp.from > last, 'spans are sorted and disjoint')
		assert.ok(sp.to <= H, 'span is at or below H')
		assert.ok(sp.from > cur.historicalCursor, 'span starts above the history cursor')
		last = sp.to
	}
}
/** A new process in the test: the reset, then the resident session (memory-only H and cursors live there, as in production). */
function newProcess(): void {
	__engHarnessResetStateCache()
	__engHarnessEnterResidentSession()
}


test('b: each start fixes H anew: history fills to it, realtime starts at H+1, no block committed twice', async () => {
	const file = freshFile()
	writeLedger(file, null, 0, 0)
	const chain = newChain(60)
	await install(file, chain)
	const tick = async (n = 1) => {
		for (let i = 0; i < n; i++) await __engHarnessRunTickOnce()
	}
	try {
		await tick() // start 1, head 60: H=58; history 1..32
		assert.equal(st().boundaryH?.blockNumber, 58)
		assert.equal(st().historicalCursor, 32)

		newProcess() // start 2, same head: H is fixed again on the same block; history 33..58
		await tick(2)
		assert.deepEqual(st().boundaryH, { blockNumber: 58, blockHash: hashOf(58) })
		assert.equal(st().historicalCursor, 58)
		assert.equal(st().realtimeCursor, 58)

		newProcess()
		chain.head = 100 // start 3: H=98 (100 - 2); history 59..98; realtime waits at 98 (first block 99)
		await tick(4)
		assert.deepEqual(st().boundaryH, { blockNumber: 98, blockHash: hashOf(98) }, 'H moved to the new start block')
		assert.equal(st().historicalCursor, 98)
		assert.equal(st().realtimeCursor, 98)

		newProcess()
		chain.head = 110 // start 4: H=108; realtime had not passed 98, so no span; history 99..108
		await tick(2)
		assert.deepEqual(st().boundaryH, { blockNumber: 108, blockHash: hashOf(108) })
		assert.equal(st().historicalCursor, 108)
		assert.equal(st().realtimeCursor, 108)

		chain.head = 115 // no restart: realtime 109..113
		await tick(2)
		assert.equal(st().realtimeCursor, 113)
	} finally {
		__setFlushTestHooks(null)
	}
	const { once, dupes } = countCommits(scanLog)
	assert.deepEqual(dupes, [], 'no block committed twice across restarts')
	assert.deepEqual(once, range(1, 113), 'every block 1..113 committed exactly once (no gap)')
	const realtime = scanLog.filter((r) => r.line === 'realtime')
	assert.equal(realtime[0]?.from, 109, 'realtime starts at the start-4 H+1')
	// v3 drops retiredBoundaries (clLedgerMigrateV3 DROPPED_METRICS): the H sequence is seen through the scan commits above.
})

test('b2: a realtime span left by an earlier start is skipped by history, never rescanned', async () => {
	const file = freshFile()
	writeLedger(file, 98, 40, 108) // realtime had run to 108 under H=98: span (98, 108]
	const chain = newChain(110)
	await install(file, chain)
	try {
		for (let i = 0; i < 4; i++) await __engHarnessRunTickOnce()
	} finally {
		__setFlushTestHooks(null)
	}
	assert.deepEqual(st().boundaryH, { blockNumber: 108, blockHash: hashOf(108) })
	const { once, dupes } = countCommits(scanLog)
	assert.deepEqual(dupes, [])
	assert.deepEqual(once, range(41, 98), 'history scans 41..98 only')
	// v3: the span touches B once history reaches 98, so it is absorbed into the paid prefix with no read (no planner skip).
	assert.equal(st().catchupPaidThrough?.block, 108, 'the span is absorbed into the paid prefix without a read')
	assert.equal(st().historicalCursor, 108)
	assert.deepEqual(st().followPaidRanges, [], 'a span the history cursor has passed is dropped')
	// v3 keeps no retiredBoundaries; the H sequence is seen through the scan commits above.
})

test('b3: a start whose candidate is below the paid prefix B is held: H is not fixed and nothing is scanned', async () => {
	const file = freshFile()
	writeLedger(file, null, 104, 104) // paid prefix B=104
	const chain = newChain(105) // candidate 105 - 2 = 103 < B: held
	await install(file, chain)
	try {
		await __engHarnessRunTickOnce()
		assert.equal(st().boundaryH, null, 'held: H is not fixed')
		assert.equal(st().catchupPaidThrough?.block, 104, 'B unchanged while held')
		assert.equal(scanLog.length, 0, 'a held start scans nothing')

		chain.head = 107 // candidate 105 >= B: H=105; history reads 105, the only block above B
		for (let i = 0; i < 3; i++) await __engHarnessRunTickOnce()
		assert.equal(st().boundaryH?.blockNumber, 105)
		assert.equal(st().historicalCursor, 105)
	} finally {
		__setFlushTestHooks(null)
	}
	const { once, dupes } = countCommits(scanLog)
	assert.deepEqual(dupes, [])
	assert.deepEqual(once, [105], 'only block 105 is scanned, after the hold')
})

test('b4: random restarts keep cursors monotone within a start and the paid prefix B never goes back; every block committed once', async () => {
	const file = freshFile()
	writeLedger(file, null, 0, 0)
	const chain = newChain(40)
	await install(file, chain, { chunkBlocks: 16 })
	let seed = 20261116
	const rnd = (m: number): number => {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff
		return seed % m
	}
	try {
		let prev: DualCursorState | null = null
		let prevPaid = -1
		for (let run = 0; run < 30; run++) {
			newProcess() // restart: H and the memory cursors are re-derived; only the persisted paid prefix B carries over
			if (rnd(10) === 0) chain.head = Math.max(1, chain.head - 1) // RPC lag: the head reads one block lower
			else chain.head += rnd(7) // 0..6 new blocks
			const ticks = 1 + rnd(3)
			prev = null
			for (let t = 0; t < ticks; t++) {
				await __engHarnessRunTickOnce()
				const cur = st()
				const paid = cur.catchupPaidThrough?.block ?? -1
				assert.ok(paid >= prevPaid, `paid prefix B moved back ${prevPaid} -> ${paid}`)
				prevPaid = paid
				if (prev === null && cur.boundaryH) {
					assert.equal(cur.boundaryH.blockNumber, chain.head - 2, 'a start fixes H at head - 2')
				}
				if (prev) assertMonotone(prev, cur)
				prev = cur
			}
		}
		// Let history catch up to H at the last head (no restart).
		for (let t = 0; t < 400; t++) {
			const s = st()
			if (s.boundaryH && s.historicalCursor >= s.boundaryH.blockNumber) break
			await __engHarnessRunTickOnce()
			assertMonotone(prev!, st())
			prev = st()
		}
	} finally {
		__setFlushTestHooks(null)
	}
	const s = st()
	assert.ok(s.boundaryH, 'H fixed')
	assert.equal(s.historicalCursor, s.boundaryH!.blockNumber, 'history caught up to H')
	const { once, dupes } = countCommits(scanLog)
	assert.deepEqual(dupes, [], 'no block committed twice in any run')
	assert.deepEqual(once, range(1, s.realtimeCursor), 'every block up to the realtime cursor committed exactly once')
	// v3 keeps no retiredBoundaries (clLedgerMigrateV3 DROPPED_METRICS): H is re-derived per start, so the replaced-H check is dropped.
})

test('c: a hung historical RPC does not block realtime scanning, queueing or payment', async () => {
	const file = freshFile()
	writeLedger(file, 98, 0, 98)
	const chain = newChain(110, 50) // history reads (blocks 1..50) hang
	chain.withdrawals.set(111, [{ index: '7', validatorIndex: '5', address: PROXY, amount: '1000000' }])
	let signed = 0
	await install(file, chain, {
		workerTimeoutMs: 300,
		signer: async (tx) => {
			signed += 1
			const hash = ethers.id(`c-tx:${signed}`)
			chain.receipts.set(hash, { status: 1, hash, to: PROXY, blockNumber: chain.head, blockHash: hashOf(chain.head) } as { status: number })
			for (const k of SETTLE_IFACE.decodeFunctionData('settleNodeRewards', tx.data)[2]) chain.consumed.add(String(k).toLowerCase())
			return { hash }
		},
	})
	const realFetch = globalThis.fetch
	// Beacon REST answers the validator pubkey for the realtime withdrawal.
	globalThis.fetch = (async () => ({
		ok: true,
		json: async () => ({ data: { validator: { pubkey: PUBKEY } } }),
	})) as unknown as typeof fetch
	try {
		assert.equal(await __engHarnessRunWorkerOnce('realtime'), 'done', 'start: H fixed at 108 (110 - 2)')
		assert.equal(st().boundaryH?.blockNumber, 108)
		chain.head = 115 // blocks 109..113 are now realtime; 111 carries a withdrawal
		const historical = __engHarnessRunWorkerOnce('historical') // hangs on block 1
		assert.equal(await __engHarnessRunWorkerOnce('realtime'), 'done', 'realtime step completes')
		assert.equal(st().realtimeCursor, 113, 'realtime line advanced while history hung')
		assert.equal(st().pending.length, 1, 'realtime row enqueued while history hung')
		assert.equal(await __engHarnessRunWorkerOnce('flush'), 'done', 'flush step completes')
		const s = st()
		assert.equal(s.pending.length, 0, 'realtime row paid and removed')
		assert.equal(signed, 1, 'exactly one settle for the realtime row')
		assert.equal(await historical, 'timeout', 'the hung history step is reported as UNKNOWN and released')
		assert.equal(st().historicalCursor, 0, 'history cursor did not move without blocks')
	} finally {
		__setFlushTestHooks(null)
		globalThis.fetch = realFetch
	}
})

test('d: the first batch reads only its own keys and signing is serial through one lane', async () => {
	const file = freshFile()
	const rows = Array.from({ length: 300 }, (_, i) => ({
		guardianId: '1',
		amount: '1000000000000000',
		eventKey: ethers.id(`d-row:${i}`).toLowerCase(),
		blockNumber: 1 + i,
		withdrawalIndex: 0,
		scanLine: 'historical',
	}))
	writeV3Seed(file, {
		boundaryH: 98,
		historicalCursor: 98,
		realtimeCursor: 98,
		pending: rows,
		settleIntents: [],
	})
	const chain = newChain(110)
	let reads = 0
	let readsAtFirstSign = -1
	let signs = 0
	let inflight = 0
	let maxInflight = 0
	await install(file, chain, {
		onConsumedRead: () => {
			reads += 1
		},
		signer: async (tx) => {
			if (signs === 0) readsAtFirstSign = reads
			inflight += 1
			maxInflight = Math.max(maxInflight, inflight)
			await new Promise((resolve) => setImmediate(resolve))
			inflight -= 1
			signs += 1
			const hash = ethers.id(`d-tx:${signs}`)
			chain.receipts.set(hash, { status: 1, hash, to: PROXY, blockNumber: chain.head, blockHash: hashOf(chain.head) } as { status: number })
			for (const k of SETTLE_IFACE.decodeFunctionData('settleNodeRewards', tx.data)[2]) chain.consumed.add(String(k).toLowerCase())
			return { hash }
		},
	})
	try {
		// Two flush steps at once: one lane only; the second is refused while the first is busy.
		const outcomes = await Promise.all([__engHarnessRunWorkerOnce('flush'), __engHarnessRunWorkerOnce('flush')])
		assert.deepEqual([...outcomes].sort(), ['busy', 'done'])
	} finally {
		__setFlushTestHooks(null)
	}
	// Read budget (R24 item 5). The batch has BATCH_KEYS keys. Before the first signature two gates run, the batch
	// pre-check in handle() and the finalGate before the durable guard; each reads every key at TAGS tags (latest and
	// finalized), so BATCH_KEYS x TAGS x GATES. After the signature, dispatchPersistedIntent reads each signed key once at
	// the finalized tag: BATCH_KEYS x 1. A product that read the whole queue would exceed this by orders of magnitude.
	const BATCH_KEYS = 2
	const TAGS = 2
	const GATES = 2
	assert.equal(readsAtFirstSign, BATCH_KEYS * TAGS * GATES, 'before the first signature: 2 keys x 2 tags x 2 gates = 8 reads')
	assert.ok(readsAtFirstSign < rows.length, 'and far fewer reads than the 300-row queue: no whole-queue scan')
	assert.equal(reads, BATCH_KEYS * TAGS * GATES + BATCH_KEYS * 1, 'in total: 8 before signing + 2 keys x 1 finalized tag after = 10 reads')
	assert.equal(signs, 1)
	assert.equal(maxInflight, 1, 'signing is serial through one lane')
	assert.equal(st().pending.length, 298, 'the rest of the queue is untouched')
})

test('e: the same key arriving from both lines is paid once', async () => {
	const file = freshFile()
	writeLedger(file, 98, 0, 98)
	const chain = newChain(110)
	let signed = 0
	await install(file, chain, {
		signer: async (tx) => {
			signed += 1
			const hash = ethers.id(`e-tx:${signed}`)
			chain.receipts.set(hash, { status: 1, hash, to: PROXY, blockNumber: chain.head, blockHash: hashOf(chain.head) } as { status: number })
			for (const k of SETTLE_IFACE.decodeFunctionData('settleNodeRewards', tx.data)[2]) chain.consumed.add(String(k).toLowerCase())
			return { hash }
		},
	})
	const row = {
		guardianId: '1',
		amount: '1000000000000000',
		eventKey: ethers.id('e-row').toLowerCase(),
		blockNumber: 99,
		withdrawalIndex: 7,
		scanLine: 'historical' as const,
	}
	try {
		// The historical line commits the row first; the realtime line then reports the same key.
		await mutateState((s) => commitScanProgress(s, { line: 'historical', okThrough: 98, entries: [row] }))
		await mutateState((s) => commitScanProgress(s, { line: 'realtime', okThrough: 108, entries: [{ ...row, scanLine: 'realtime' }] }))
		assert.equal(st().pending.length, 1, 'one row for the key, not two')
		// Two flush steps at once: one signs, the other is busy; a later step finds nothing left to pay.
		await Promise.all([__engHarnessRunWorkerOnce('flush'), __engHarnessRunWorkerOnce('flush')])
		await __engHarnessRunWorkerOnce('flush')
	} finally {
		__setFlushTestHooks(null)
	}
	assert.equal(signed, 1, 'the key is paid exactly once')
	assert.equal(st().pending.length, 0)
})

test('f: an H candidate with no readable hash, or another height, is UNKNOWN: no lock, no tip-hash fallback', async () => {
	const file = freshFile()
	writeLedger(file, null, 0, 0)
	const chain = newChain(60)
	chain.wrongHeight.add(58) // the candidate block reports another height
	await install(file, chain)
	try {
		await __engHarnessRunTickOnce()
		assert.equal(st().boundaryH, null, 'no H while the candidate block cannot be verified')
		assert.equal(st().historicalCursor, 0)
		assert.equal(scanLog.length, 0)

		chain.wrongHeight.clear()
		chain.missing.add(58) // the candidate block is unreadable
		await __engHarnessRunTickOnce()
		assert.equal(st().boundaryH, null, 'still no H while unreadable')

		chain.missing.clear()
		await __engHarnessRunTickOnce()
		assert.deepEqual(
			st().boundaryH,
			{ blockNumber: 58, blockHash: hashOf(58) },
			'H takes the hash of block 58 itself, never the tip (60) hash'
		)
	} finally {
		__setFlushTestHooks(null)
	}
})

test('g: an unreadable or wrong-height H block in the reorg check is UNKNOWN, not a reorg: no rollback', async () => {
	for (const mode of ['missing', 'wrongHeight'] as const) {
		const file = freshFile()
		writeLedger(file, null, 40, 40)
		const chain = newChain(110)
		await install(file, chain)
		try {
			await __engHarnessRunTickOnce() // the start fixes H at 108 (110 - 2) in this process
			assert.equal(st().boundaryH?.blockNumber, 108, `${mode}: H fixed at 108`)
			const before = st()
			chain[mode === 'missing' ? 'missing' : 'wrongHeight'].add(108)
			await __engHarnessRunTickOnce() // the reorg check of H=108 reads no usable hash: UNKNOWN, so no rollback to 107
			const after = st()
			assert.deepEqual(after.boundaryH, before.boundaryH, `${mode}: H 108 kept, not rolled back to 107`)
			assert.ok(after.realtimeCursor >= before.realtimeCursor, `${mode}: realtime cursor not rolled back`)
			assert.ok(after.historicalCursor >= before.historicalCursor, `${mode}: history cursor not rolled back`)
		} finally {
			__setFlushTestHooks(null)
		}
	}
})

const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(cond: () => boolean, ms = 10_000): Promise<void> {
	const until = Date.now() + ms
	while (!cond() && Date.now() < until) await sleepMs(20)
}
function pendingRow(i: number) {
	return {
		guardianId: '1',
		amount: '1000000000000000',
		eventKey: ethers.id(`lane-row:${i}`).toLowerCase(),
		blockNumber: 1 + i,
		withdrawalIndex: 0,
		scanLine: 'historical',
	}
}

test('lane: a flush step that exceeds its timeout keeps the signing lane busy; a second batch never signs in parallel', async () => {
	const file = freshFile()
	writeV3Seed(file, {
		boundaryH: 98,
		historicalCursor: 98,
		realtimeCursor: 98,
		pending: [1, 2, 3, 4].map(pendingRow),
		settleIntents: [],
	})
	const chain = newChain(110)
	let inflight = 0
	let maxInflight = 0
	let signed = 0
	await install(file, chain, {
		workerTimeoutMs: 100, // the flush step is released by its timeout while the batch is still in the signer
		signer: async (tx) => {
			inflight += 1
			maxInflight = Math.max(maxInflight, inflight)
			await sleepMs(400)
			inflight -= 1
			signed += 1
			const hash = ethers.id(`lane-tx:${signed}`)
			chain.receipts.set(hash, { status: 1, hash, to: PROXY, blockNumber: chain.head, blockHash: hashOf(chain.head) } as { status: number })
			for (const k of SETTLE_IFACE.decodeFunctionData('settleNodeRewards', tx.data)[2]) chain.consumed.add(String(k).toLowerCase())
			return { hash }
		},
	})
	const first = await __engHarnessRunWorkerOnce('flush')
	const second = await __engHarnessRunWorkerOnce('flush') // must not start another flush job while the first still signs
	await waitFor(() => st().pending.length === 0 && inflight === 0)
	let third = 'busy'
	for (let i = 0; i < 100 && third !== 'done'; i++) {
		third = await __engHarnessRunWorkerOnce('flush')
		if (third !== 'done') await sleepMs(20)
	}
	__setFlushTestHooks(null)
	assert.equal(maxInflight, 1, 'never two batches in the signer at once (one outstanding signature, one nonce at a time)')
	assert.equal(first, 'timeout', 'the first step is released by its timeout')
	assert.equal(second, 'busy', 'the lane stays busy while its signing job is still in flight')
	assert.equal(signed, 2, 'the two batches (MAX_ENTRIES=2) are each signed once')
	assert.equal(st().pending.length, 0, 'all rows are paid once the lane settles')
	assert.equal(third, 'done', 'the lane is released once the signing job has settled')
})

test('reorg: a reorg of a fixed H rolls back to a safe point; the ledger reloads after restart; no key lost, none paid twice', async () => {
	const file = freshFile()
	const kA = withdrawalEventKey(105, 1).toLowerCase() // pending, not yet paid; re-included after the reorg
	const kM = withdrawalEventKey(105, 2).toLowerCase() // already paid on chain before the reorg
	const kO = withdrawalEventKey(105, 3).toLowerCase() // owned by an open broadcast intent whose tx is not found
	const realtimeRow = (index: number, key: string) => ({
		guardianId: '1',
		amount: '1000000000000000',
		eventKey: key,
		blockNumber: 105,
		withdrawalIndex: index,
		scanLine: 'realtime',
	})
	const openIntent = {
		...prepareSettleIntent({
			to: PROXY,
			guardianIds: [1n],
			amounts: [1_000_000_000_000_000n],
			eventKeys: [kO],
			gasLimit: 800000,
			keyArray: 'test-key-array',
			scanLines: ['realtime'],
			now: new Date('2026-11-16T00:00:00.000Z'),
		}),
		status: 'broadcast' as const,
		txHash: ethers.id('reorg-open-tx'),
	}
	writeV3Seed(file, {
		boundaryH: 98,
		historicalCursor: 40,
		realtimeCursor: 105,
		pending: [realtimeRow(1, kA), realtimeRow(3, kO)],
		settleIntents: [openIntent],
	})
	const chain = newChain(107)
	// All three withdrawals live in block 105 (one set call, not one per entry).
	chain.withdrawals.set(
		105,
		[1, 2, 3].map((index) => ({ index: String(index), validatorIndex: '5', address: PROXY, amount: '1000000' }))
	)
	chain.consumed.add(kM)
	const iface = new ethers.Interface(['function settleNodeRewards(uint256[] guardianIds, uint256[] amounts, bytes32[] eventKeys)'])
	const signedKeys: string[] = []
	let signed = 0
	await install(file, chain, {
		signer: async (tx) => {
			const keys = iface.decodeFunctionData('settleNodeRewards', tx.data)[2].map((k: string) => k.toLowerCase())
			signedKeys.push(...keys)
			signed += 1
			const hash = ethers.id(`reorg-tx:${signed}`)
			chain.receipts.set(hash, { status: 1, hash, to: PROXY, blockNumber: chain.head, blockHash: hashOf(chain.head) } as { status: number })
			for (const k of keys) chain.consumed.add(k)
			return { hash }
		},
	})
	const realFetch = globalThis.fetch
	globalThis.fetch = (async () => ({
		ok: true,
		json: async () => ({ data: { validator: { pubkey: PUBKEY } } }),
	})) as unknown as typeof fetch
	let reloadError: unknown = null
	try {
		// Fix H at 105 first (the process is already running with a fixed boundary when the reorg happens).
		await __engHarnessRunWorkerOnce('historical')
		await __engHarnessRunWorkerOnce('realtime')
		assert.equal(st().boundaryH?.blockNumber, 105, 'H is fixed at 105 before the reorg')
		for (let n = 105; n <= 107; n++) chain.hashAt.set(n, ethers.id(`reorged:${n}`).toLowerCase())
		await __engHarnessRunTickOnce() // H=105 reads a new hash: roll back to the safe point 104, rescan from 105, pay
		newProcess() // restart: the persisted ledger must load
		try {
			peekValidatorClRewardPayoutState()
		} catch (e) {
			reloadError = e
		}
		await __engHarnessRunTickOnce()
		await __engHarnessRunTickOnce()
	} finally {
		__setFlushTestHooks(null)
		globalThis.fetch = realFetch
	}
	assert.equal(reloadError, null, `the rolled-back ledger reloads after restart (got ${String(reloadError)})`)
	const s = st()
	assert.ok(s.boundaryH !== null && s.historicalCursor <= s.boundaryH.blockNumber, 'the reloaded ledger is consistent')
	assert.equal(signedKeys.filter((k) => k === kA).length, 1, 'the re-included pending key is paid exactly once')
	assert.equal(signedKeys.includes(kM), false, 'a key already paid on chain is not paid again after the reorg')
	assert.equal(signedKeys.includes(kO), false, 'a key owned by an open intent is not re-signed while that intent is open')
	assert.equal(
		s.settleIntents.find((i) => i.idempotencyKey === openIntent.idempotencyKey)?.status,
		'broadcast',
		'the open intent survives the rollback until recovery judges it'
	)
	// v3: pending is memory-only, so ownership is observed on the open intent (durable), not in pending.
	assert.ok(
		s.settleIntents.some((i) => i.status === 'broadcast' && i.eventKeys.some((k) => k.toLowerCase() === kO)),
		'the open intent still owns key kO (not lost)'
	)
	assert.equal((s.exceptions ?? []).some((e) => e.eventKey.toLowerCase() === kO), false, 'kO is not moved to exceptions')
	assert.equal(new Set(signedKeys).size, signedKeys.length, 'no key is signed twice')
})

test('h: a flush job that never settles is ALERTed by the watchdog; the lane stays busy and nothing is re-signed', async () => {
	const file = freshFile()
	writeV3Seed(file, {
		boundaryH: 98,
		historicalCursor: 98,
		realtimeCursor: 98,
		pending: [1, 2, 3, 4].map(pendingRow),
		settleIntents: [],
	})
	const iface = new ethers.Interface(['function settleNodeRewards(uint256[] guardianIds, uint256[] amounts, bytes32[] eventKeys)'])
	const chain = newChain(110)
	const sent: { idem: string; data: string }[] = []
	let inflight = 0
	let maxInflight = 0
	// Simulated permanent hang: the signer answers only when the test opens this gate.
	let openGate: () => void = () => {}
	const gate = new Promise<void>((resolve) => {
		openGate = resolve
	})
	await install(file, chain, {
		workerTimeoutMs: 100, // the flush step is released by its timeout; the job itself stays open
		flushJobWatchdogMs: 150, // watchdog cap for this test
		signer: async (tx) => {
			sent.push({ idem: tx.idempotencyKey, data: tx.data })
			inflight += 1
			maxInflight = Math.max(maxInflight, inflight)
			await gate
			inflight -= 1
			const hash = ethers.id(`watchdog-tx:${sent.length}`)
			chain.receipts.set(hash, { status: 1, hash, to: PROXY, blockNumber: chain.head, blockHash: hashOf(chain.head) } as { status: number })
			for (const k of SETTLE_IFACE.decodeFunctionData('settleNodeRewards', tx.data)[2]) chain.consumed.add(String(k).toLowerCase())
			return { hash }
		},
	})
	const alertLines: string[] = []
	const realLog = console.log
	console.log = (...args: unknown[]) => {
		const line = args.map((a) => String(a)).join(' ')
		if (line.includes('ALERT')) alertLines.push(line)
		realLog(...args)
	}
	try {
		const first = await __engHarnessRunWorkerOnce('flush')
		assert.equal(first, 'timeout', 'the flush step is released by its timeout while the job is still in the signer')
		await waitFor(() => flushWatchdogStatus().alerts >= 2, 5_000)
		const status = flushWatchdogStatus()
		assert.ok(status.alerts >= 2, 'the watchdog ALERTs and counts while the job never settles')
		assert.equal(status.jobOpen, true, 'the watchdog still sees the flush job as open')
		assert.ok(
			alertLines.some((l) => l.includes('ALERT flush job unsettled')),
			'an ALERT line is written to the log'
		)
		assert.equal(await __engHarnessRunWorkerOnce('flush'), 'busy', 'the watchdog does not release the signing lane')
		assert.equal(sent.length, 1, 'the watchdog does not start a new batch or re-sign the batch in the signer')
		assert.equal(maxInflight, 1, 'one outstanding signature at a time')

		openGate()
		await waitFor(() => !flushWatchdogStatus().jobOpen, 10_000)
		let third: 'done' | 'busy' | 'timeout' = 'busy'
		for (let i = 0; i < 200 && third !== 'done'; i++) {
			third = await __engHarnessRunWorkerOnce('flush')
			if (third !== 'done') await sleepMs(20)
		}
		__setFlushTestHooks(null)
		const signedKeys = sent.flatMap((s) =>
			(iface.decodeFunctionData('settleNodeRewards', s.data)[2] as string[]).map((k) => k.toLowerCase())
		)
		assert.equal(sent.length, 2, 'the two batches (MAX_ENTRIES=2) are each sent once after the job is released')
		assert.equal(new Set(sent.map((s) => s.idem)).size, sent.length, 'each batch is sent once under its own idempotencyKey')
		assert.equal(new Set(signedKeys).size, signedKeys.length, 'no key is signed twice (no double payment)')
		assert.equal(signedKeys.length, 4, 'every pending row is signed exactly once')
		assert.equal(st().pending.length, 0, 'all rows are paid once the job settles')
		assert.equal(third, 'done', 'the lane is released only after the job has settled')
		assert.equal(flushWatchdogStatus().jobOpen, false, 'no watched job is left open')
	} finally {
		openGate() // never leave the lane held by a failing test
		console.log = realLog
		__setFlushTestHooks(null)
	}
})

// ---- CL 追链 v2: consumed_final, disk readback after receipt, open intent holds W, no second open intent, final consumed gate ----

/** Signer stand-in for the dual-flow chain: records the keys of each settle and marks them consumed with a receipt. */
function recordingSigner(chain: Chain, signedKeys: string[]) {
	return async (tx: VdrSignerTx) => {
		const keys = SETTLE_IFACE.decodeFunctionData('settleNodeRewards', tx.data)[2].map((k: string) => String(k).toLowerCase())
		signedKeys.push(...keys)
		const hash = ethers.id(`r5-tx:${signedKeys.length}`)
		chain.receipts.set(hash, { status: 1, hash, to: PROXY, blockNumber: chain.head, blockHash: hashOf(chain.head) } as { status: number })
		for (const k of keys) chain.consumed.add(k)
		return { hash }
	}
}

/** Run n flush-and-scan ticks with the pubkey lookup stubbed; the hooks are cleared afterwards (as in the probes). */
async function runTicks(n: number): Promise<void> {
	const realFetch = globalThis.fetch
	globalThis.fetch = (async () => ({ ok: true, json: async () => ({ data: { validator: { pubkey: PUBKEY } } }) })) as unknown as typeof fetch
	try {
		for (let i = 0; i < n; i++) await __engHarnessRunTickOnce()
	} finally {
		__setFlushTestHooks(null)
		globalThis.fetch = realFetch
	}
}

test('r5 PROBE-C1 (M-1): a row consumed on chain with no open intent, above the paid prefix, is retired and does not block B', async () => {
	const file = freshFile()
	writeLedger(file, null, 0, 0)
	const chain = newChain(60)
	const kOld = withdrawalEventKey(10, 1).toLowerCase()
	chain.consumed.add(kOld) // paid earlier by the old daemon; its confirmed intent was dropped by the migration
	chain.withdrawals.set(10, [{ index: '1', validatorIndex: '5', address: PROXY, amount: '1000000' }])
	chain.withdrawals.set(20, [{ index: '2', validatorIndex: '5', address: PROXY, amount: '1000000' }])
	const signedKeys: string[] = []
	await install(file, chain, { signer: recordingSigner(chain, signedKeys) })
	await runTicks(12)
	const s = st()
	assert.equal(signedKeys.includes(kOld), false, 'the consumed row is not paid twice')
	assert.ok((s.catchupPaidThrough?.block ?? 0) >= 58, `B must reach A: B=${s.catchupPaidThrough?.block}`)
	assert.equal(s.pending.some((p) => p.eventKey.toLowerCase() === kOld), false, 'the consumed row is retired from pending')
})

test('r5 PROBE-C2 (M4): after the signer receipt the disk file carries the same B as memory', async () => {
	const file = freshFile()
	writeLedger(file, null, 0, 0)
	const chain = newChain(60)
	for (const [b, i] of [[10, 1], [20, 2], [30, 3]] as const) chain.withdrawals.set(b, [{ index: String(i), validatorIndex: '5', address: PROXY, amount: '1000000' }])
	const signedKeys: string[] = []
	await install(file, chain, { signer: recordingSigner(chain, signedKeys) })
	await runTicks(12)
	const disk = JSON.parse(readFileSync(file, 'utf8'))
	const s = st()
	assert.equal(signedKeys.length, 3)
	assert.ok((s.catchupPaidThrough?.block ?? 0) >= 58, 'memory B passed the signed blocks')
	assert.equal(disk.catchupPaidThrough.block, s.catchupPaidThrough?.block, 'the disk B equals memory B after the receipt is written')
	assert.ok(disk.settleIntents.every((i: { status: string }) => i.status === 'confirmed'), 'every intent still on disk is confirmed')
})

test('r5 M1: an open prepared intent holds the watermark below its block; B does not pass the row it owns', async () => {
	const file = freshFile()
	const K = withdrawalEventKey(10, 1).toLowerCase()
	const chain = newChain(60)
	chain.withdrawals.set(10, [{ index: '1', validatorIndex: '5', address: PROXY, amount: '1000000' }])
	const intent = prepareSettleIntent({ to: PROXY, guardianIds: [1n], amounts: [1000000n], eventKeys: [K], gasLimit: 100000, keyArray: 'test-key-array', scanLines: ['historical'] })
	writeV3Seed(file, { boundaryH: null, historicalCursor: 0, realtimeCursor: 0, pending: [], settleIntents: [intent] })
	const signedKeys: string[] = []
	await install(file, chain, { signer: recordingSigner(chain, signedKeys) })
	await runTicks(6)
	const s = st()
	assert.equal(signedKeys.includes(K), false, 'the intent-owned key is not signed a second time')
	assert.ok((s.catchupPaidThrough?.block ?? 0) < 10, `B must stay below the open intent block 10: B=${s.catchupPaidThrough?.block}`)
	assert.equal(s.settleIntents.filter((i) => i.eventKeys.map((k) => k.toLowerCase()).includes(K)).length, 1, 'one open intent per key')
})
