import assert from 'node:assert/strict'
import test from 'node:test'
import { CL_SOURCE_BLOCK_CAP_WEI } from './clLimits'
import { ClSubmissionPool, type SubmissionDraft } from './clSubmissionPool'
import { regroupSettlementDrafts, type RegroupRowFact, type RegroupWiringContext } from './clRegroupWiring'
import { CL_GAS_OFFER_CAP_WEI } from './clUnsentRegroup'

type Entry = Readonly<{ id: string }>
type Batch = Readonly<{ kind: 'batch'; entries: readonly Entry[]; afterReturned: boolean; run: unknown }>
type Withdraw = Readonly<{ kind: 'withdraw'; record: string }>
type Datum = Batch | Withdraw

const CNET = 1_000_000_000_000_000_000n
const RUN = { name: 'run-1' }
const BENEFICIARY_X = '0x00000000000000000000000000000000000000aa'
const BENEFICIARY_Y = '0x00000000000000000000000000000000000000bb'

function settle(rowKeys: readonly string[], run: unknown = RUN, afterReturned = false): SubmissionDraft<Datum> {
	return {
		lane: 'settlement',
		route: 'route-1',
		rowKeys: [...rowKeys],
		data: { kind: 'batch', entries: rowKeys.map((id) => ({ id })), afterReturned, run }
	}
}

function withdraw(id: string): SubmissionDraft<Datum> {
	return { lane: 'withdraw', route: 'route-1', rowKeys: [id], data: { kind: 'withdraw', record: id } }
}

function factTable(table: Record<string, RegroupRowFact>): RegroupWiringContext<Entry>['factOf'] {
	return (_entry, sourceKey) => table[sourceKey]
}

function ctxOf(table: Record<string, RegroupRowFact>, gasActive = true): RegroupWiringContext<Entry> {
	return { gasActive, runBatch: RUN, factOf: factTable(table), rowLimit: () => 100 }
}

function enqueueAll(pool: ClSubmissionPool<Datum>, drafts: readonly SubmissionDraft<Datum>[]): void {
	for (const draft of drafts) assert.notEqual(pool.enqueue(draft, 0), null)
}

function rowKeysOf(pool: ClSubmissionPool<Datum>): string[] {
	return pool.snapshotUnbound().entries.flatMap((entry) => [...entry.draft.rowKeys])
}

function planRowKeys(plan: readonly SubmissionDraft<Datum>[]): string[][] {
	return plan.map((draft) => [...draft.rowKeys])
}

test('regroup returns null outside gas standby and leaves the pool FIFO untouched', () => {
	const pool = new ClSubmissionPool<Datum>()
	enqueueAll(pool, [settle(['a']), settle(['b']), withdraw('w')])
	const before = pool.snapshotUnbound()
	const plan = regroupSettlementDrafts<Entry, Withdraw>(
		before,
		ctxOf({ a: { beneficiary: BENEFICIARY_X, amountWei: CNET }, b: { beneficiary: BENEFICIARY_X, amountWei: CNET } }, false)
	)
	assert.equal(plan, null)
	const after = pool.snapshotUnbound()
	assert.deepEqual(
		after.entries.map((entry) => ({ slotId: entry.slotId, seq: entry.seq, rowKeys: [...entry.draft.rowKeys] })),
		before.entries.map((entry) => ({ slotId: entry.slotId, seq: entry.seq, rowKeys: [...entry.draft.rowKeys] }))
	)
})

test('groups sit at the first occurrence of their beneficiary and split at the cap', () => {
	const pool = new ClSubmissionPool<Datum>()
	enqueueAll(pool, [
		settle(['a1']),
		settle(['b1']),
		settle(['a2', 'a3'])
	])
	const snapshot = pool.snapshotUnbound()
	const plan = regroupSettlementDrafts<Entry, Withdraw>(
		snapshot,
		ctxOf({
			a1: { beneficiary: BENEFICIARY_X, amountWei: 2n * CNET },
			b1: { beneficiary: BENEFICIARY_Y, amountWei: CNET },
			a2: { beneficiary: BENEFICIARY_X, amountWei: 2n * CNET },
			a3: { beneficiary: BENEFICIARY_X, amountWei: 2n * CNET }
		})
	)
	assert.notEqual(plan, null)
	assert.deepEqual(planRowKeys(plan!), [['a1', 'a2'], ['a3'], ['b1']])
	assert.equal(plan![0]!.regroupOrder?.anchorSourceKey, 'a1')
	assert.equal(plan![1]!.regroupOrder?.part, 1)
	assert.equal(pool.replaceUnbound(snapshot, plan!, 0), true)
	assert.deepEqual(rowKeysOf(pool), ['a1', 'a2', 'a3', 'b1'])
})

test('rows that cannot be regrouped are replayed as their own drafts without losing a row', () => {
	const pool = new ClSubmissionPool<Datum>()
	enqueueAll(pool, [settle(['z']), settle(['a']), settle(['b']), settle(['big'])])
	const snapshot = pool.snapshotUnbound()
	const plan = regroupSettlementDrafts<Entry, Withdraw>(
		snapshot,
		ctxOf({
			a: { beneficiary: BENEFICIARY_X, amountWei: CNET },
			b: { beneficiary: BENEFICIARY_X, amountWei: CNET },
			big: { beneficiary: BENEFICIARY_X, amountWei: 5n * CNET }
		})
	)
	assert.notEqual(plan, null)
	assert.deepEqual(planRowKeys(plan!).flat().sort(), ['a', 'b', 'big', 'z'])
	assert.equal(pool.replaceUnbound(snapshot, plan!, 0), true)
	assert.deepEqual(rowKeysOf(pool), ['z', 'a', 'b', 'big'])
	// a and b share one merged slot, so three slots hold the four rows.
	assert.equal(pool.snapshotUnbound().entries.length, 3)
})

test('leased drafts stay out of the regroup input and a stale plan changes nothing', () => {
	const pool = new ClSubmissionPool<Datum>()
	enqueueAll(pool, [settle(['l'])])
	const round = pool.beginRound()
	const lease = pool.pumpOne(round)
	assert.notEqual(lease, null)
	enqueueAll(pool, [settle(['m']), settle(['n'])])
	const snapshot = pool.snapshotUnbound()
	const deferredBefore = snapshot.deferred.map((entry) => ({ slotId: entry.slotId, rowKeys: [...entry.draft.rowKeys] }))
	assert.deepEqual(deferredBefore, [{ slotId: deferredBefore[0]!.slotId, rowKeys: ['l'] }])
	assert.deepEqual(snapshot.entries.map((entry) => [...entry.draft.rowKeys]), [['m'], ['n']])

	const plan = regroupSettlementDrafts<Entry, Withdraw>(
		snapshot,
		ctxOf({
			l: { beneficiary: BENEFICIARY_X, amountWei: CNET },
			m: { beneficiary: BENEFICIARY_X, amountWei: CNET },
			n: { beneficiary: BENEFICIARY_X, amountWei: CNET }
		})
	)
	assert.notEqual(plan, null)
	assert.deepEqual(planRowKeys(plan!), [['m', 'n']])
	assert.equal(pool.replaceUnbound(snapshot, plan!, 0), true)
	const deferredAfter = pool.snapshotUnbound().deferred.map((entry) => ({ slotId: entry.slotId, rowKeys: [...entry.draft.rowKeys] }))
	assert.deepEqual(deferredAfter, deferredBefore)

	const stale = pool.snapshotUnbound()
	const stalePlan = regroupSettlementDrafts<Entry, Withdraw>(
		stale,
		ctxOf({ m: { beneficiary: BENEFICIARY_Y, amountWei: CNET }, n: { beneficiary: BENEFICIARY_Y, amountWei: CNET } })
	)
	assert.notEqual(stalePlan, null)
	enqueueAll(pool, [settle(['q'])])
	const keysBefore = rowKeysOf(pool)
	const depthBefore = pool.depth()
	assert.equal(pool.replaceUnbound(stale, stalePlan!, 0), false)
	assert.deepEqual(rowKeysOf(pool), keysBefore)
	assert.equal(pool.depth(), depthBefore)
})

test('a settlement draft with a different run reference abandons the whole regroup', () => {
	const pool = new ClSubmissionPool<Datum>()
	enqueueAll(pool, [settle(['a'], RUN), settle(['b'], { name: 'other-run' })])
	const plan = regroupSettlementDrafts<Entry, Withdraw>(
		pool.snapshotUnbound(),
		ctxOf({ a: { beneficiary: BENEFICIARY_X, amountWei: CNET }, b: { beneficiary: BENEFICIARY_X, amountWei: CNET } })
	)
	assert.equal(plan, null)
})

test('a row whose beneficiary cannot be read is replayed alone and never merged', () => {
	const pool = new ClSubmissionPool<Datum>()
	enqueueAll(pool, [settle(['x']), settle(['y']), settle(['y2'])])
	const snapshot = pool.snapshotUnbound()
	const plan = regroupSettlementDrafts<Entry, Withdraw>(
		snapshot,
		ctxOf({
			y: { beneficiary: BENEFICIARY_X, amountWei: CNET },
			y2: { beneficiary: BENEFICIARY_X, amountWei: CNET }
		})
	)
	assert.notEqual(plan, null)
	assert.deepEqual(planRowKeys(plan!).filter((keys) => keys.includes('x')), [['x']])
	assert.deepEqual(planRowKeys(plan!).filter((keys) => keys.includes('y')), [['y', 'y2']])
	assert.equal(pool.replaceUnbound(snapshot, plan!, 0), true)
	assert.deepEqual(rowKeysOf(pool), ['x', 'y', 'y2'])
})

test('withdraw drafts are excluded from the regroup input and keep their original draft and position', () => {
	const pool = new ClSubmissionPool<Datum>()
	enqueueAll(pool, [withdraw('w'), settle(['s1']), settle(['s2'])])
	const snapshot = pool.snapshotUnbound()
	const originalWithdraw = snapshot.entries.find((entry) => entry.draft.lane === 'withdraw')!.draft
	const plan = regroupSettlementDrafts<Entry, Withdraw>(
		snapshot,
		ctxOf({
			s1: { beneficiary: BENEFICIARY_X, amountWei: CNET },
			s2: { beneficiary: BENEFICIARY_X, amountWei: CNET }
		})
	)
	assert.notEqual(plan, null)
	const withdrawDrafts = plan!.filter((draft) => draft.lane === 'withdraw')
	assert.equal(withdrawDrafts.length, 1)
	assert.deepEqual(withdrawDrafts[0]!.rowKeys, ['w'])
	assert.strictEqual(withdrawDrafts[0]!.data, originalWithdraw.data)
	assert.equal(withdrawDrafts[0]!.regroupOrder, undefined)
	assert.deepEqual(planRowKeys(plan!.filter((draft) => draft.lane === 'settlement')), [['s1', 's2']])
	assert.equal(pool.replaceUnbound(snapshot, plan!, 0), true)
	assert.deepEqual(rowKeysOf(pool), ['w', 's1', 's2'])
	assert.equal(CL_GAS_OFFER_CAP_WEI, CL_SOURCE_BLOCK_CAP_WEI)
})
