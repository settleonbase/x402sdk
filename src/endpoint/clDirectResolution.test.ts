/**
 * CL 直读分类单测与判定层集成测（桩 provider、桩 beacon，不联网，不建库文件）。
 * 每条注明正例与反例；反例断言具体的 reason 字符串。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { judgeDirectRow } from './clDirectResolution'
import { ethers } from 'ethers'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
	CL_DIRECT_RESOLUTION_TTL_MS,
	directResolveWithBinding,
	prefetchDirectResolutions,
	resetDirectSnapshotForTest,
	type DirectChainDeps,
	type DirectKey,
} from './clDirectResolution.js'
import { classifyClPay, type ClPayChainRead } from './clPayClassify.js'
import { commitScanProgressV3, foldStateV3, fromDiskV3, startRunV3, withdrawalEventKey, type DualCursorState } from './vdrDualCursor.js'

const PUBKEY = `0x${'ab'.repeat(48)}`
const PUBKEY2 = `0x${'cd'.repeat(48)}`
const BENE = `0x${'33'.repeat(20)}`
const ZERO = `0x${'00'.repeat(20)}`
const BLOCK = 2_009_300
const KEY1: DirectKey = { validatorIndex: 11, blockNumber: BLOCK }
const T0 = 1_000_000

type Stub = DirectChainDeps & { reads: number }

/** Healthy chain by default; each option replaces one read with a throw, a hang, or a given answer. */
function stub(o: {
	pubkey?: string | 'throw' | 'hang'
	gid?: bigint | 'throw'
	/** CLS8b: the answer of the reverse read for the replacing key (the node's current pubkey). Default: the same guardian. */
	reverse?: bigint
	node?: { pubkey: string; beneficiary: string; active?: boolean } | 'throw' | 'hang' | 'empty'
	budgetMs?: number
	now?: () => number
} = {}): Stub {
	const s: Stub = {
		reads: 0,
		pubkeyByIndex: async () => {
			s.reads += 1
			if (o.pubkey === 'throw') throw new Error('beacon 404')
			if (o.pubkey === 'hang') return new Promise<string>(() => undefined)
			return o.pubkey ?? PUBKEY
		},
		guardianIdByPubkeyHashAt: async (hash) => {
			if (o.gid === 'throw') throw new Error('eth_call failed')
			const nodePk = typeof o.node === 'object' && o.node !== null && 'pubkey' in o.node ? o.node.pubkey : PUBKEY
			if (o.reverse !== undefined && hash === ethers.keccak256(nodePk).toLowerCase()) return o.reverse
			return o.gid ?? 7n
		},
		nodeValidatorAt: async () => {
			if (o.node === 'throw') throw new Error('eth_call failed')
			if (o.node === 'hang') return new Promise<{ pubkey: string; beneficiary: string; active: boolean }>(() => undefined)
			if (o.node === 'empty') return { pubkey: '', beneficiary: '', active: false }
			return { active: true, pubkey: PUBKEY, beneficiary: BENE, ...(o.node ?? {}) } as { pubkey: string; beneficiary: string; active: boolean }
		},
		budgetMs: o.budgetMs,
		now: o.now,
	}
	return s
}

const now = (ms: number) => () => ms

test('bound: a live gid whose node pubkey matches yields bound with the beneficiary, not stale', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ now: now(T0) }))
	const out = directResolveWithBinding(KEY1.validatorIndex, KEY1.blockNumber, T0)
	assert.deepEqual(out.resolution, { kind: 'bound', guardianId: 7n, beneficiary: BENE.toLowerCase() })
	assert.equal(out.binding?.stale, false)
	assert.equal(out.binding?.pubkeyHash, ethers.keccak256(PUBKEY).toLowerCase())
})

test('validUnbound: gid 0 at the block is a confirmed no-binding (not bound, not a fault)', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ gid: 0n, now: now(T0) }))
	const out = directResolveWithBinding(KEY1.validatorIndex, KEY1.blockNumber, T0)
	assert.deepEqual(out.resolution, { kind: 'validUnbound', reason: 'unregistered_gid0' })
	assert.equal(out.binding?.guardianId, 0n)
})

test('stale: the node pubkey does not hash to the row pubkey gives stale_reverse_mapping and binding.stale', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ node: { pubkey: PUBKEY2, beneficiary: BENE }, now: now(T0) }))
	const out = directResolveWithBinding(KEY1.validatorIndex, KEY1.blockNumber, T0)
	assert.deepEqual(out.resolution, { kind: 'unknown', reason: 'stale_reverse_mapping' })
	assert.equal(out.binding?.stale, true)
})

test('zero beneficiary: a live gid with the zero address gives zero_beneficiary', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ node: { pubkey: PUBKEY, beneficiary: ZERO }, now: now(T0) }))
	assert.deepEqual(directResolveWithBinding(KEY1.validatorIndex, KEY1.blockNumber, T0).resolution, { kind: 'unknown', reason: 'zero_beneficiary' })
})

test('beacon failure is chain_read_failed, never bound, and not cached as an answer', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ pubkey: 'throw', now: now(T0) }))
	assert.deepEqual(directResolveWithBinding(KEY1.validatorIndex, KEY1.blockNumber, T0).resolution, { kind: 'unknown', reason: 'chain_read_failed' })
})

test('eth_call failure is chain_read_failed and never validUnbound', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ gid: 'throw', now: now(T0) }))
	assert.deepEqual(directResolveWithBinding(KEY1.validatorIndex, KEY1.blockNumber, T0).resolution, { kind: 'unknown', reason: 'chain_read_failed' })
})

test('empty node response is chain_read_failed (malformed read is a fault, not an answer)', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ node: 'empty', now: now(T0) }))
	assert.deepEqual(directResolveWithBinding(KEY1.validatorIndex, KEY1.blockNumber, T0).resolution, { kind: 'unknown', reason: 'chain_read_failed' })
})

test('a malformed beacon pubkey is chain_read_failed', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ pubkey: '0x1234', now: now(T0) }))
	assert.deepEqual(directResolveWithBinding(KEY1.validatorIndex, KEY1.blockNumber, T0).resolution, { kind: 'unknown', reason: 'chain_read_failed' })
})

test('a hung read past the budget is chain_read_failed, and prefetch still returns', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ node: 'hang', budgetMs: 20, now: now(T0) }))
	assert.deepEqual(directResolveWithBinding(KEY1.validatorIndex, KEY1.blockNumber, T0).resolution, { kind: 'unknown', reason: 'chain_read_failed' })
})

test('a synchronous throw inside a dependency never escapes prefetch', async () => {
	resetDirectSnapshotForTest()
	const bad = stub({ now: now(T0) })
	bad.pubkeyByIndex = () => {
		throw new Error('sync boom')
	}
	await assert.doesNotReject(prefetchDirectResolutions([KEY1], bad))
	assert.deepEqual(directResolveWithBinding(KEY1.validatorIndex, KEY1.blockNumber, T0).resolution, { kind: 'unknown', reason: 'chain_read_failed' })
})

test('not prefetched: the synchronous lookup of a key that was never awaited is not_prefetched, never bound', () => {
	resetDirectSnapshotForTest()
	const out = directResolveWithBinding(99, BLOCK, T0)
	assert.deepEqual(out.resolution, { kind: 'unknown', reason: 'not_prefetched' })
	assert.equal(out.binding, null)
})

test('the synchronous lookup returns a plain value and never a promise', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ now: now(T0) }))
	const out = directResolveWithBinding(KEY1.validatorIndex, KEY1.blockNumber, T0) as unknown
	assert.equal(typeof (out as { then?: unknown }).then, 'undefined')
})

test('expiry: the answer is served just inside the TTL and becomes not_prefetched at the TTL', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ now: now(T0) }))
	assert.equal(directResolveWithBinding(KEY1.validatorIndex, KEY1.blockNumber, T0 + CL_DIRECT_RESOLUTION_TTL_MS - 1).resolution.kind, 'bound')
	assert.deepEqual(directResolveWithBinding(KEY1.validatorIndex, KEY1.blockNumber, T0 + CL_DIRECT_RESOLUTION_TTL_MS).resolution, { kind: 'unknown', reason: 'not_prefetched' })
})

test('a fresh answer is not read again, and an expired answer is read again', async () => {
	resetDirectSnapshotForTest()
	const first = stub({ now: now(T0) })
	await prefetchDirectResolutions([KEY1], first)
	const readsAfterFirst = first.reads
	const again = stub({ now: now(T0 + 1) })
	await prefetchDirectResolutions([KEY1], again)
	assert.equal(again.reads, 0, 'a fresh answer costs no read')
	const later = stub({ now: now(T0 + CL_DIRECT_RESOLUTION_TTL_MS + 1) })
	await prefetchDirectResolutions([KEY1], later)
	assert.equal(later.reads > 0, true)
	assert.equal(readsAfterFirst > 0, true)
})

test('a fault is never cached as an answer: the next prefetch re-reads and a healthy chain binds the row', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ gid: 'throw', now: now(T0) }))
	assert.deepEqual(directResolveWithBinding(KEY1.validatorIndex, KEY1.blockNumber, T0).resolution, { kind: 'unknown', reason: 'chain_read_failed' })
	const healthy = stub({ now: now(T0 + 1) })
	await prefetchDirectResolutions([KEY1], healthy)
	assert.equal(healthy.reads > 0, true, 'the fault did not block the re-read')
	assert.equal(directResolveWithBinding(KEY1.validatorIndex, KEY1.blockNumber, T0 + 1).resolution.kind, 'bound')
})

// ---- judgement-layer integration: no store file, faults retry, B does not move past a faulted row ----

function classifyBound(resolution: ReturnType<typeof directResolveWithBinding>['resolution'], binding: ReturnType<typeof directResolveWithBinding>['binding'], chain: ClPayChainRead | null, amountWei: bigint) {
	return classifyClPay({
		resolution,
		rowPubkeyHash: binding?.pubkeyHash ?? null,
		inProjectList: false,
		chain,
		amountWei,
	})
}

test('integration: a bound row is paid through the direct path with no guardian store file', async () => {
	resetDirectSnapshotForTest()
	const healthy = stub({ now: now(T0) })
	await prefetchDirectResolutions([KEY1], healthy)
	const { resolution, binding } = directResolveWithBinding(KEY1.validatorIndex, KEY1.blockNumber, T0)
	const chain: ClPayChainRead = { pubkeyHash: ethers.keccak256(PUBKEY).toLowerCase(), active: true, beneficiary: BENE }
	const lane = classifyBound(resolution, binding, chain, 10n ** 17n)
	assert.deepEqual(lane, { lane: 'bound', guardianId: 7n, beneficiary: BENE.toLowerCase() })
})

test('integration: a row whose chain read faults is retried, not paid, and the next healthy round pays it', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ gid: 'throw', now: now(T0) }))
	const faulted = directResolveWithBinding(KEY1.validatorIndex, KEY1.blockNumber, T0)
	assert.deepEqual(classifyBound(faulted.resolution, faulted.binding, null, 10n ** 17n), { lane: 'retry', reason: 'chain_read_failed' })

	await prefetchDirectResolutions([KEY1], stub({ now: now(T0 + 1) }))
	const recovered = directResolveWithBinding(KEY1.validatorIndex, KEY1.blockNumber, T0 + 1)
	const chain: ClPayChainRead = { pubkeyHash: ethers.keccak256(PUBKEY).toLowerCase(), active: true, beneficiary: BENE }
	assert.deepEqual(classifyBound(recovered.resolution, recovered.binding, chain, 10n ** 17n), { lane: 'bound', guardianId: 7n, beneficiary: BENE.toLowerCase() })
})

test('integration: a faulted row keeps B below its block; once paid, B moves to the run boundary', () => {
	const SEED = 2_009_199
	const A = SEED + 50
	const X = SEED + 20
	const KEY = withdrawalEventKey(X, 0)
	const base: DualCursorState = fromDiskV3({
		version: 3,
		catchupPaidThrough: { block: SEED },
		followPaidRanges: [],
		settleIntents: [],
		exceptions: [],
		metrics: { historicalBlocksScannedTotal: 0, realtimeBlocksScannedTotal: 0, historicalPendingFlushed: 0, realtimePendingFlushed: 0, lastHistoryCursor: SEED, lastRealtimeCursor: SEED, updatedAt: 'x' },
		updatedAt: 'x',
	}, SEED)
	const started = startRunV3(base, { blockNumber: A, blockHash: ethers.zeroPadValue('0x01', 32) })
	const scanned = commitScanProgressV3(started.state, { line: 'historical', okThrough: A, entries: [], okThroughHash: ethers.zeroPadValue('0x02', 32) })
	const row = { guardianId: '7', amount: '100000000000000000', eventKey: KEY, blockNumber: X, withdrawalIndex: 0 }
	const held = foldStateV3({ ...scanned, pending: [row] })
	assert.equal(held.catchupPaidThrough?.block, X - 1, 'a faulted (still pending) row holds B below its block')
	const paid = foldStateV3({ ...scanned, pending: [] })
	assert.equal(paid.catchupPaidThrough?.block, A, 'once paid, B moves to the run boundary')
})

// ---- inProjectList on the direct path: the row's pubkey hash against the project list ----

test('inProjectList (direct path): a stale binding whose row pubkey is in the project list is pool; outside the list it is retry (stale_reverse_mapping)', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ node: { pubkey: PUBKEY2, beneficiary: BENE }, now: now(T0) }))
	const rowHash = ethers.keccak256(PUBKEY).toLowerCase()
	const inList = judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, 10n ** 17n, new Set([rowHash]), T0)
	assert.equal(inList.lane, 'pool', 'in-list stale row goes to the pool lane')
	const outList = judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, 10n ** 17n, new Set<string>(), T0)
	assert.deepEqual(outList, { lane: 'project_wallet' }, 'CLS8b: out-of-list stale row goes to the project wallet, not a retry')
})

test('inProjectList (direct path): a bound row is judged from the snapshot chain, with the project-list flag true and the amount above 1 CNET ignored', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ now: now(T0) }))
	const rowHash = ethers.keccak256(PUBKEY).toLowerCase()
	const bound = judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, 10n ** 17n, new Set([rowHash]), T0)
	assert.deepEqual(bound, { lane: 'bound', guardianId: 7n, beneficiary: BENE.toLowerCase() })
	const over = judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, 10n ** 18n * 2n, new Set([rowHash]), T0)
	assert.equal(over.lane, 'ignore')
})

// ---- CLS6: gid 0 by the project list, retry that holds B, and the list-unavailable retry ----

const PKH = ethers.keccak256(PUBKEY).toLowerCase()
const SMALL = 10n ** 17n

test('CLS6 gid0: a snapshot gid 0 is validUnbound; in the list pays the pool, outside the list pays the project wallet (same key, two lists)', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ gid: 0n, now: now(T0) }))
	assert.deepEqual(directResolveWithBinding(KEY1.validatorIndex, KEY1.blockNumber, T0).resolution, { kind: 'validUnbound', reason: 'unregistered_gid0' })
	const inList = judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, SMALL, new Set([PKH]), T0)
	const outList = judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, SMALL, new Set<string>(), T0)
	assert.deepEqual(inList, { lane: 'pool' }, 'positive: in list is the pool')
	assert.deepEqual(outList, { lane: 'project_wallet' }, 'positive: out of list is the project wallet')
	assert.notDeepEqual(inList, outList, 'control: the lane follows the list membership of the same key')
})

test('CLS6 gid0: a whole CNET or more is ignored on either gid0 lane (floor)', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ gid: 0n, now: now(T0) }))
	assert.deepEqual(judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, 10n ** 18n, new Set([PKH]), T0), { lane: 'ignore', reason: 'pool_exit_floor' })
	assert.deepEqual(judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, 10n ** 18n, new Set<string>(), T0), { lane: 'ignore', reason: 'project_exit_floor' })
})

test('CLS6 negative: an unloaded or failed project list (null) retries every row of the key with project_list_unavailable, bound or gid0', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ gid: 0n, now: now(T0) }))
	assert.deepEqual(judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, SMALL, null, T0), { lane: 'retry', reason: 'project_list_unavailable' })
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ now: now(T0) }))
	assert.deepEqual(judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, SMALL, null, T0), { lane: 'retry', reason: 'project_list_unavailable' })
})

test('CLS6 same block, same validator: repeated judgement in one round gives the same lane and never a stale memo', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ gid: 0n, now: now(T0) }))
	const a = judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, SMALL, new Set([PKH]), T0)
	const b = judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, SMALL, new Set([PKH]), T0)
	assert.deepEqual(a, b)
	const c = judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, SMALL, new Set<string>(), T0)
	assert.deepEqual(c, { lane: 'project_wallet' }, 'a changed list is read at once, not replayed from the earlier answer')
})

test('CLS8b: a stale row outside the list is the project wallet lane and does not hold B (it replaces the CLS6 retry)', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ node: { pubkey: PUBKEY2, beneficiary: BENE }, now: now(T0) }))
	assert.deepEqual(judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, SMALL, new Set<string>(), T0), { lane: 'project_wallet' })
})

test('CLS8b positive: the stale row outside the list is a project wallet row in the round it is seen; once the chain judges it bound again (TTL expired) it is bound', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ node: { pubkey: PUBKEY2, beneficiary: BENE }, now: now(T0) }))
	assert.equal(judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, SMALL, new Set<string>(), T0).lane, 'project_wallet')
	const later = T0 + CL_DIRECT_RESOLUTION_TTL_MS + 1
	await prefetchDirectResolutions([KEY1], stub({ now: now(later) }))
	assert.deepEqual(judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, SMALL, new Set<string>(), later), { lane: 'bound', guardianId: 7n, beneficiary: BENE.toLowerCase() })
})

test('CLS6 control: a stale row inside the list is pool and does not hold B (it is not a retry)', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ node: { pubkey: PUBKEY2, beneficiary: BENE }, now: now(T0) }))
	const inList = judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, SMALL, new Set([PKH]), T0)
	assert.deepEqual(inList, { lane: 'pool' })
	assert.notEqual(inList.lane, 'retry')
})

test('CLS6 B hold: a block whose row is retried is not committed, so B stays below it; the same block once paid moves B past it', () => {
	const SEED = 2_009_199
	const A = SEED + 50
	const X = SEED + 20
	const base: DualCursorState = fromDiskV3({
		version: 3,
		catchupPaidThrough: { block: SEED },
		followPaidRanges: [],
		settleIntents: [],
		exceptions: [],
		metrics: { historicalBlocksScannedTotal: 0, realtimeBlocksScannedTotal: 0, historicalPendingFlushed: 0, realtimePendingFlushed: 0, lastHistoryCursor: SEED, lastRealtimeCursor: SEED, updatedAt: 'x' },
		updatedAt: 'x',
	}, SEED)
	const started = startRunV3(base, { blockNumber: A, blockHash: ethers.zeroPadValue('0x01', 32) })
	// the scan stops before X (a retry throws), so the commit reaches X - 1 only
	const stopped = commitScanProgressV3(started.state, { line: 'historical', okThrough: X - 1, entries: [], okThroughHash: ethers.zeroPadValue('0x02', 32) })
	const held = foldStateV3(stopped)
	assert.equal(held.catchupPaidThrough?.block, X - 1, 'a retried row holds B below its block')
	assert.deepEqual(held.exceptions, [], 'no exception row is written for a retried row')
	const reread = commitScanProgressV3(held, { line: 'historical', okThrough: A, entries: [], okThroughHash: ethers.zeroPadValue('0x03', 32) })
	assert.equal(foldStateV3(reread).catchupPaidThrough?.block, A, 'once the row is judged and paid, B moves past it')
})

test('CLS6 reporter: a judged retry in the scan throws (holds B) and is never pushed to the unresolved list or an exception', () => {
	const src = readFileSync(path.join(__dirname, 'validatorClRewardPayoutReporter.ts'), 'utf8')
	const start = src.indexOf('async function collectPayoutEntriesForBlock(')
	const end = src.indexOf('\n}\n', start)
	assert.ok(start > 0 && end > start, 'collect is located')
	const body = src.slice(start, end)
	assert.match(body, /throw new Error\(`direct_read_retry reason=\$\{lane\.reason\}`\)/, 'every retry throws, so B holds')
	assert.equal(body.includes('unresolvedOut.push'), false, 'no retry is parked or written to an exception')
	assert.equal(body.includes('unconfirmedUnbound'), false, 'the unconfirmed route is gone')
})

// ---- CLS6 addendum: real data conflicts (never paid, never parked, B held), and the in-list stale control ----

const LATER = T0 + CL_DIRECT_RESOLUTION_TTL_MS + 1
const PKH2 = ethers.keccak256(PUBKEY2).toLowerCase()

test('CLS6 conflict (beacon pubkey hash): a block read twice with different pubkey hashes is data_conflict, retry in list and out of list, B does not pass', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ now: now(T0) }))
	await prefetchDirectResolutions([KEY1], stub({ pubkey: PUBKEY2, node: { pubkey: PUBKEY2, beneficiary: BENE }, now: now(LATER) }))
	const inList = judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, SMALL, new Set([PKH2]), LATER)
	const outList = judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, SMALL, new Set<string>(), LATER)
	assert.deepEqual(inList, { lane: 'retry', reason: 'data_conflict' }, 'positive: a real conflict in the list is retry, not pool')
	assert.deepEqual(outList, { lane: 'retry', reason: 'data_conflict' }, 'positive: a real conflict outside the list is retry, not project wallet')
	const SEED = 2_009_199
	const X = KEY1.blockNumber
	const base: DualCursorState = fromDiskV3({
		version: 3,
		catchupPaidThrough: { block: SEED },
		followPaidRanges: [],
		settleIntents: [],
		exceptions: [],
		metrics: { historicalBlocksScannedTotal: 0, realtimeBlocksScannedTotal: 0, historicalPendingFlushed: 0, realtimePendingFlushed: 0, lastHistoryCursor: SEED, lastRealtimeCursor: SEED, updatedAt: 'x' },
		updatedAt: 'x',
	}, SEED)
	const started = startRunV3(base, { blockNumber: X + 30, blockHash: ethers.zeroPadValue('0x01', 32) })
	const held = foldStateV3(commitScanProgressV3(started.state, { line: 'historical', okThrough: X - 1, entries: [], okThroughHash: ethers.zeroPadValue('0x02', 32) }))
	assert.equal(held.catchupPaidThrough?.block, X - 1, 'the retried block holds B below it')
	assert.deepEqual(held.exceptions, [], 'nothing is written to exceptions')
})

test('CLS6 legitimate change: a node beneficiary that changes between rounds is followed (bound with the new beneficiary), not held as a conflict', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ now: now(T0) }))
	const NEW = `0x${'44'.repeat(20)}`
	await prefetchDirectResolutions([KEY1], stub({ node: { pubkey: PUBKEY, beneficiary: NEW }, now: now(LATER) }))
	assert.deepEqual(judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, SMALL, new Set<string>(), LATER), { lane: 'bound', guardianId: 7n, beneficiary: NEW })
})

test('CLS6 conflict is sticky for the process: a later healthy read does not clear it (negative: no pay after a conflict)', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ now: now(T0) }))
	await prefetchDirectResolutions([KEY1], stub({ pubkey: PUBKEY2, node: { pubkey: PUBKEY2, beneficiary: BENE }, now: now(LATER) }))
	const after = stub({ now: now(LATER + CL_DIRECT_RESOLUTION_TTL_MS + 1) })
	await prefetchDirectResolutions([KEY1], after)
	assert.equal(after.reads, 0, 'a conflicted key is not read again in this process')
	assert.deepEqual(directResolveWithBinding(KEY1.validatorIndex, KEY1.blockNumber, LATER + CL_DIRECT_RESOLUTION_TTL_MS + 1).resolution, { kind: 'unknown', reason: 'data_conflict' })
})

test('CLS6 control: a block read twice with an identical answer is not a conflict and pays (bound)', async () => {
	resetDirectSnapshotForTest()
	await prefetchDirectResolutions([KEY1], stub({ now: now(T0) }))
	await prefetchDirectResolutions([KEY1], stub({ now: now(LATER) }))
	assert.deepEqual(judgeDirectRow(KEY1.validatorIndex, KEY1.blockNumber, SMALL, new Set<string>(), LATER), { lane: 'bound', guardianId: 7n, beneficiary: BENE.toLowerCase() })
})

// ---- CLS8b: same-block confirmation of stale, and the five-case table (in list / out of list) ----

let cellSeq = 0
/** A fresh key per test case: conflicts are sticky for the process, so no two cases share a (validatorIndex, blockNumber). */
function freshCellKey(): DirectKey {
	cellSeq += 1
	return { validatorIndex: 11, blockNumber: BLOCK + 5000 + cellSeq }
}

const ROW_IN = new Set([ethers.keccak256(PUBKEY).toLowerCase()])
const ROW_OUT = new Set<string>()

test('CLS8b reverse: the replacing key maps to 0 at the same block is not stale: chain_read_failed, retry, B held (in and out)', async () => {
	const k = freshCellKey()
	await prefetchDirectResolutions([k], stub({ node: { pubkey: PUBKEY2, beneficiary: BENE }, reverse: 0n, now: now(T0) }))
	assert.deepEqual(directResolveWithBinding(k.validatorIndex, k.blockNumber, T0).resolution, { kind: 'unknown', reason: 'chain_read_failed' })
	assert.deepEqual(judgeDirectRow(k.validatorIndex, k.blockNumber, SMALL, ROW_IN, T0), { lane: 'retry', reason: 'chain_read_failed' })
	assert.deepEqual(judgeDirectRow(k.validatorIndex, k.blockNumber, SMALL, ROW_OUT, T0), { lane: 'retry', reason: 'chain_read_failed' })
})

test('CLS8b reverse (反测): a same-block reverse read that names another guardian is not stale: chain_read_failed, retry, B held', async () => {
	const k = freshCellKey()
	await prefetchDirectResolutions([k], stub({ node: { pubkey: PUBKEY2, beneficiary: BENE }, reverse: 9n, now: now(T0) }))
	assert.deepEqual(directResolveWithBinding(k.validatorIndex, k.blockNumber, T0).resolution, { kind: 'unknown', reason: 'chain_read_failed' })
	assert.deepEqual(judgeDirectRow(k.validatorIndex, k.blockNumber, SMALL, ROW_OUT, T0), { lane: 'retry', reason: 'chain_read_failed' })
})

test('CLS8b reverse: a failed reverse read is a fault, never a stale and never an unbound', async () => {
	const k = freshCellKey()
	const deps = stub({ node: { pubkey: PUBKEY2, beneficiary: BENE }, now: now(T0) })
	const real = deps.guardianIdByPubkeyHashAt
	deps.guardianIdByPubkeyHashAt = async (hash, block) => {
		if (hash === ethers.keccak256(PUBKEY2).toLowerCase()) throw new Error('eth_call failed')
		return real(hash, block)
	}
	await prefetchDirectResolutions([k], deps)
	assert.deepEqual(judgeDirectRow(k.validatorIndex, k.blockNumber, SMALL, ROW_OUT, T0), { lane: 'retry', reason: 'chain_read_failed' })
})

type TableCell = { name: string; run: (k: DirectKey) => Promise<void>; inList: 'pool' | 'project_wallet' | 'bound' | 'retry'; outList: 'pool' | 'project_wallet' | 'bound' | 'retry'; reason?: string }

const TABLE: TableCell[] = [
	{
		name: 'stale (same-block confirmed)',
		run: (k) => prefetchDirectResolutions([k], stub({ node: { pubkey: PUBKEY2, beneficiary: BENE }, now: now(T0) })),
		inList: 'pool',
		outList: 'project_wallet',
	},
	{
		name: 'normal unbound gid0',
		run: (k) => prefetchDirectResolutions([k], stub({ gid: 0n, now: now(T0) })),
		inList: 'pool',
		outList: 'project_wallet',
	},
	{
		name: 'real data conflict (beacon pubkey changed between rounds)',
		run: async (k) => {
			await prefetchDirectResolutions([k], stub({ now: now(T0) }))
			await prefetchDirectResolutions([k], stub({ pubkey: PUBKEY2, now: now(T0 + CL_DIRECT_RESOLUTION_TTL_MS + 1) }))
		},
		inList: 'retry',
		outList: 'retry',
		reason: 'data_conflict',
	},
	{
		name: 'RPC fault (gid read throws)',
		run: (k) => prefetchDirectResolutions([k], stub({ gid: 'throw', now: now(T0) })),
		inList: 'retry',
		outList: 'retry',
		reason: 'chain_read_failed',
	},
	{
		name: 'not prefetched',
		run: async () => undefined,
		inList: 'retry',
		outList: 'retry',
		reason: 'not_prefetched',
	},
	{
		name: 'valid bound (node pubkey matches)',
		run: (k) => prefetchDirectResolutions([k], stub({ now: now(T0) })),
		inList: 'bound',
		outList: 'bound',
	},
]

for (const cell of TABLE) {
	test(`CLS8b table: ${cell.name}: in list ${cell.inList}, out of list ${cell.outList}; B holds only on retry`, async () => {
		const k = freshCellKey()
		await cell.run(k)
		for (const [label, set, expected] of [
			['in list', ROW_IN, cell.inList],
			['out of list', ROW_OUT, cell.outList],
		] as const) {
			const lane = judgeDirectRow(k.validatorIndex, k.blockNumber, SMALL, set, T0)
			assert.equal(lane.lane, expected, `${label}: lane=${lane.lane}`)
			assert.equal(lane.lane === 'retry', expected === 'retry', `${label} B hold`)
			if (cell.reason !== undefined && expected === 'retry') assert.equal((lane as { reason?: string }).reason, cell.reason, label)
		}
	})
}
