import assert from 'node:assert/strict'
import test from 'node:test'
import { ClSubmissionPool, type SubmissionDraft, type SubmissionKey } from './clSubmissionPool'
import * as regroupModule from './clUnsentRegroup'
import {
	CL_GAS_OFFER_CAP_WEI,
	regroupUnsent,
	type RegroupBatch,
	type RegroupPlan,
	type RegroupRow,
	type UnsentDraft
} from './clUnsentRegroup'

const CAP = CL_GAS_OFFER_CAP_WEI

type Source = { note: string }

function row(sourceKey: string, beneficiary: string, amountWei: bigint): RegroupRow<Source> {
	return { sourceKey, beneficiary, amountWei, source: { note: sourceKey } }
}

function unsent(slot: number, rows: readonly RegroupRow<Source>[], lane: UnsentDraft<Source>['lane'] = 'withdraw', route = 'route-1'): UnsentDraft<Source> {
	return { slot, lane, route, rows }
}

function submission(draft: UnsentDraft<Source>): SubmissionDraft<readonly RegroupRow<Source>[]> {
	return {
		lane: draft.lane,
		route: draft.route,
		rowKeys: draft.rows.map((entry) => entry.sourceKey),
		data: draft.rows
	}
}

function plannedSubmission(batch: RegroupBatch<Source>): SubmissionDraft<readonly RegroupRow<Source>[]> {
	const anchorSourceKey = (batch as RegroupBatch<Source> & { anchorSourceKey?: string }).anchorSourceKey ?? batch.rows[0]?.sourceKey ?? ''
	return {
		lane: batch.lane,
		route: batch.route,
		rowKeys: batch.rows.map((entry) => entry.sourceKey),
		data: batch.rows,
		regroupOrder: {
			anchorSlotId: batch.anchorSlot,
			anchorRow: batch.anchorRow,
			part: batch.part,
			anchorSourceKey
		}
	} as SubmissionDraft<readonly RegroupRow<Source>[]>
}

function enqueueProjectedWithOrigins<T>(
	pool: ClSubmissionPool<T>,
	drafts: readonly SubmissionDraft<T>[],
	nowMs: number,
	originals: readonly SubmissionDraft<T>[]
): readonly number[] | null {
	const enqueueProjected = (pool as unknown as {
		enqueueProjected: (drafts: readonly SubmissionDraft<T>[], nowMs: number, originals?: readonly SubmissionDraft<T>[]) => readonly number[] | null
	}).enqueueProjected
	return enqueueProjected.call(pool, drafts, nowMs, originals)
}

test('beneficiary regrouping respects the cap by one wei', () => {
	const exact = regroupUnsent(
		[unsent(1, [row('a1', '0xaaaa', 2n * 10n ** 18n)]), unsent(2, [row('a2', '0xAAAA', 2n * 10n ** 18n)])],
		true,
		CAP,
		() => 100
	)
	assert.equal(exact.batches.length, 1)
	assert.equal(exact.batches[0]!.rows.reduce((sum, entry) => sum + entry.amountWei, 0n), CAP)

	const overByOneWei = regroupUnsent(
		[
			unsent(1, [row('full', '0xaaaa', CAP)]),
			unsent(2, [row('one-wei', '0xAAAA', 1n)])
		],
		true,
		CAP,
		() => 100
	)
	assert.deepEqual(overByOneWei.batches.map((batch) => batch.rows.map((entry) => entry.sourceKey)), [['full'], ['one-wei']])
	assert.equal(overByOneWei.batches.flatMap((batch) => batch.rows).reduce((sum, entry) => sum + entry.amountWei, 0n), CAP + 1n)
	assert.deepEqual(overByOneWei.blocked, [])

	const pool = new ClSubmissionPool<readonly RegroupRow<Source>[]>()
	const held = pool.enqueue(submission(unsent(3, [row('uncertain', '0xbbbb', 1n)])), 0)
	assert.notEqual(held, null)
	const lease = pool.pumpOne(pool.beginRound())!
	pool.bind(lease, { lane: 'withdraw', paymentKey: 'held', fingerprint: 'held-fp' })
	pool.markPostLeaving(lease)
	pool.finish(lease, 'uncertain', 1)
	assert.deepEqual(pool.snapshotUnbound().entries, [], 'an ACK-uncertain offer is not an unsent regroup candidate')
})

test('regrouping keeps the first beneficiary position', () => {
	const plan = regroupUnsent(
		[
			unsent(10, [row('a1', '0xaaaa', 1n)]),
			unsent(20, [row('b1', '0xbbbb', 1n)]),
			unsent(30, [row('a2', '0xAAAA', 1n)])
		],
		true,
		CAP,
		() => 100
	)
	assert.deepEqual(plan.batches.map((batch) => batch.beneficiary), ['0xaaaa', '0xbbbb'])
	assert.deepEqual(plan.batches.map((batch) => batch.rows.map((entry) => entry.sourceKey)), [['a1', 'a2'], ['b1']])
	assert.deepEqual(plan.batches[0]!.sourceSlots, [10, 30])
})

test('beneficiary overflow stays at its first position', () => {
	const plan = regroupUnsent(
		[
			unsent(1, [row('a-first', '0xaaaa', 3n * 10n ** 18n)]),
			unsent(2, [row('b', '0xbbbb', 1n * 10n ** 18n)]),
			unsent(3, [row('a-overflow', '0xAAAA', 2n * 10n ** 18n)])
		],
		true,
		CAP,
		() => 100
	)
	assert.deepEqual(plan.batches.map((batch) => batch.rows.map((entry) => entry.sourceKey)), [['a-first'], ['a-overflow'], ['b']])
	assert.deepEqual(plan.batches.map((batch) => batch.part), [0, 1, 0])
	assert.deepEqual(plan.batches.map((batch) => batch.slot), [1, 3, 2])
})

test('normal price preserves all original drafts', () => {
	const input = [
		unsent(1, [row('large', '0xaaaa', CAP + 1n)]),
		unsent(2, [row('same-payee', '0xaaaa', 2n)])
	]
	const plan = regroupUnsent(input, false, CAP, () => 1)
	assert.equal(plan.batches.length, 2)
	assert.deepEqual(plan.batches.map((batch) => batch.slot), [1, 2])
	assert.deepEqual(plan.batches.map((batch) => batch.rows), input.map((draft) => draft.rows))
	assert.deepEqual(plan.blocked, [], 'inactive mode does not impose the gas packing cap')
})

test('gas exit restores the remaining original order', () => {
	const pool = new ClSubmissionPool<readonly RegroupRow<Source>[]>()
	const rowInputs = [
		row('A3', '0xaaaa', 3n * 10n ** 18n),
		row('B1', '0xbbbb', 1n * 10n ** 18n),
		row('A2', '0xAAAA', 2n * 10n ** 18n),
		row('C1', '0xcccc', 1n * 10n ** 18n),
		row('A1', '0xaaaa', 1n * 10n ** 18n)
	]
	const original = rowInputs.map((entry, index) => unsent(index + 1, [entry]))
	const originalSlotIds = original.map((draft) => pool.enqueue(submission(draft), 0)!)
	const offered = pool.snapshotUnbound()
	const sourceFifo = offered.entries.map((entry) => unsent(entry.slotId, entry.draft.data))
	const regrouped = regroupUnsent(sourceFifo, true, CAP, () => 100)
	assert.deepEqual(regrouped.batches.map((batch) => batch.rows.map((entry) => entry.sourceKey)), [
		['A3'], ['A2', 'A1'], ['B1'], ['C1']
	], 'overflow fragments remain anchored after their beneficiary group head')
	assert.deepEqual(regrouped.batches.flatMap((batch) => batch.rows.map((entry) => entry.sourceKey)).sort(), ['A1', 'A2', 'A3', 'B1', 'C1'])
	assert.deepEqual(regrouped.batches.flatMap((batch) => batch.rows.map((entry) => [entry.sourceKey, entry.amountWei] as const)).sort((a, b) => a[0].localeCompare(b[0])), [
		['A1', 1n * 10n ** 18n], ['A2', 2n * 10n ** 18n], ['A3', 3n * 10n ** 18n], ['B1', 1n * 10n ** 18n], ['C1', 1n * 10n ** 18n]
	])
	assert.equal(regrouped.batches.flatMap((batch) => batch.rows).reduce((sum, entry) => sum + entry.amountWei, 0n), 8n * 10n ** 18n)

	const toSubmission = (batch: { lane: UnsentDraft<Source>['lane']; route: string; rows: readonly RegroupRow<Source>[]; anchorSlot?: number; anchorRow?: number; part: number; anchorSourceKey?: string }): SubmissionDraft<readonly RegroupRow<Source>[]> => ({
		lane: batch.lane,
		route: batch.route,
		rowKeys: batch.rows.map((entry) => entry.sourceKey),
		data: batch.rows,
		...((batch.anchorSlot !== undefined && batch.anchorRow !== undefined)
			? { regroupOrder: { anchorSlotId: batch.anchorSlot, anchorRow: batch.anchorRow, part: batch.part, anchorSourceKey: batch.anchorSourceKey } }
			: {})
	} as SubmissionDraft<readonly RegroupRow<Source>[]>)
	assert.equal(pool.replaceUnbound(offered, regrouped.batches.map(toSubmission), 1), true)
	assert.deepEqual(pool.snapshotUnbound().entries.map((entry) => entry.draft.data.map((item) => item.sourceKey)), [
		['A3'], ['A2', 'A1'], ['B1'], ['C1']
	], 'the pool uses each group first-position anchor, not each fragment’s earliest source')

	const handedKey: SubmissionKey = { lane: 'withdraw', paymentKey: 'original-A3-key', fingerprint: 'original-A3-fingerprint' }
	const handed = pool.pumpOne(pool.beginRound())!
	assert.deepEqual(handed.draft?.data.map((entry) => entry.sourceKey), ['A3'])
	pool.bind(handed, handedKey)
	pool.markPostLeaving(handed)
	pool.finish(handed, 'accepted', 2)
	const exitSnapshot = pool.snapshotUnbound()
	const restore = (regroupModule as unknown as { restoreOriginalUnsent?: (plan: typeof regrouped, handedSourceKeys: readonly string[]) => readonly UnsentDraft<Source>[] }).restoreOriginalUnsent
	assert.equal(typeof restore, 'function', 'a real regroup plan needs a pure original-order recovery seam')
	const restored = restore!.call(regroupModule, regrouped, ['A3'])
	assert.deepEqual(restored.map((item) => item.rows.map((entry) => entry.sourceKey)), [['B1'], ['A2'], ['C1'], ['A1']])
	assert.equal(pool.replaceUnbound(exitSnapshot, restored.map((item) => ({
		lane: item.lane,
		route: item.route,
		rowKeys: item.rows.map((entry) => entry.sourceKey),
		data: item.rows
	})), 3), true)
	assert.deepEqual(pool.snapshotUnbound().entries.map((entry) => entry.draft.rowKeys), [['B1'], ['A2'], ['C1'], ['A1']])
	assert.equal(pool.depth(), 5, 'the handed offer remains owned while all four original unsent source offers are restored')
	assert.equal(pool.observeTerminal(handedKey, 4), true)
	assert.equal(pool.depth(), 4)
	const actualPostOrder: string[] = []
	for (let i = 0; i < 4; i++) {
		const lease = pool.pumpOne(pool.beginRound())!
		const keys = lease.draft!.data.map((entry) => entry.sourceKey)
		actualPostOrder.push(...keys)
		pool.bind(lease, { lane: 'withdraw', paymentKey: `restored-${i}`, fingerprint: `restored-fp-${i}` })
		pool.markPostLeaving(lease)
		pool.finish(lease, 'accepted', 5 + i)
	}
	assert.deepEqual(actualPostOrder, ['B1', 'A2', 'C1', 'A1'])
	assert.deepEqual(handedKey, { lane: 'withdraw', paymentKey: 'original-A3-key', fingerprint: 'original-A3-fingerprint' })
	assert.deepEqual(originalSlotIds, [1, 2, 3, 4, 5])
})

test('eligibility precedes the price cap', () => {
	const candidates = [
		unsent(1, [row('A3', '0xaaaa', 3n * 10n ** 18n)]),
		unsent(2, [row('B2', '0xbbbb', 2n * 10n ** 18n)]),
		unsent(3, [row('C1', '0xbbbb', 1n * 10n ** 18n)])
	]
	const eligible = candidates.filter((draft) => draft.rows.every((entry) => entry.sourceKey !== 'A3'))
	const plan = regroupUnsent(eligible, true, CAP, () => 100)
	assert.deepEqual(eligible.flatMap((draft) => draft.rows.map((entry) => entry.sourceKey)), ['B2', 'C1'], 'the test-side fresh qualification rejects A before packing')
	assert.equal(plan.batches.length, 1)
	assert.deepEqual(plan.batches[0]!.rows.map((entry) => entry.sourceKey), ['B2', 'C1'])
	assert.equal(plan.batches[0]!.rows.reduce((sum, entry) => sum + entry.amountWei, 0n), 3n * 10n ** 18n)
	assert.deepEqual(plan.blocked, [])
})

test('route and lane boundaries keep beneficiary groups separate', () => {
	const plan = regroupUnsent(
		[
			unsent(1, [row('s', '0xaaaa', 1n)], 'settlement', 'route-1'),
			unsent(2, [row('w', '0xaaaa', 1n)], 'withdraw', 'route-1'),
			unsent(3, [row('r', '0xaaaa', 1n)], 'settlement', 'route-2')
		],
		true,
		CAP,
		() => 100
	)
	assert.equal(plan.batches.length, 3)
	assert.deepEqual(plan.batches.map((batch) => [batch.lane, batch.route]), [
		['settlement', 'route-1'],
		['withdraw', 'route-1'],
		['settlement', 'route-2']
	])
})

test('blocked rows remain visible and never disappear from source accounting', () => {
	const invalidPayee = row('zero', '0x0000000000000000000000000000000000000000', 1n)
	const invalidAmount = row('too-large', '0xaaaa', CAP + 1n)
	const valid = row('valid', '0xaaaa', 1n)
	const plan = regroupUnsent([unsent(1, [invalidPayee, invalidAmount, valid])], true, CAP, () => 100)
	assert.deepEqual(plan.blocked.map((entry) => [entry.row.sourceKey, entry.reason]), [
		['zero', 'invalid_beneficiary'],
		['too-large', 'invalid_amount']
	])
	assert.deepEqual(plan.batches.flatMap((batch) => batch.rows.map((entry) => entry.sourceKey)), ['valid'])
	assert.equal(plan.blocked.length + plan.batches.flatMap((batch) => batch.rows).length, 3)
})

test('a row limit splits without changing source order', () => {
	const plan = regroupUnsent(
		[unsent(1, [row('first', '0xaaaa', 1n), row('second', '0xaaaa', 1n), row('third', '0xaaaa', 1n)])],
		true,
		CAP,
		() => 1
	)
	assert.deepEqual(plan.batches.map((batch) => batch.rows.map((entry) => entry.sourceKey)), [['first'], ['second'], ['third']])
	assert.deepEqual(plan.batches.map((batch) => batch.part), [0, 1, 2])
})

test('empty input and a single eligible row preserve exact boundaries', () => {
	assert.deepEqual(regroupUnsent([], true, CAP, () => 10), { batches: [], blocked: [], originals: [] })
	const input = [unsent(7, [row('single', '0xaaaa', 1n)])]
	const plan = regroupUnsent(input, true, CAP, () => 10)
	assert.equal(plan.batches.length, 1)
	assert.deepEqual(plan.batches[0]!.rows.map((entry) => entry.sourceKey), ['single'])
	assert.deepEqual(plan.batches[0]!.sourceSlots, [7])
	assert.deepEqual(plan.blocked, [])
})

test('the first projected admission and a later gas exit share original source positions', () => {
	const original = [
		unsent(101, [row('withdraw-a1', '0xaaaa', 5n * 10n ** 17n)]),
		unsent(102, [row('withdraw-b1', '0xbbbb', 5n * 10n ** 17n)]),
		unsent(103, [row('withdraw-a2', '0xAAAA', 5n * 10n ** 17n)])
	]
	const originalDrafts = original.map(submission)
	const firstPlan = regroupUnsent(original, true, CAP, () => 100)
	assert.deepEqual(firstPlan.batches.map((batch) => [batch.lane, batch.rows.map((entry) => entry.sourceKey), batch.rows.reduce((sum, entry) => sum + entry.amountWei, 0n)]), [
		['withdraw', ['withdraw-a1', 'withdraw-a2'], 10n ** 18n],
		['withdraw', ['withdraw-b1'], 5n * 10n ** 17n]
	])
	const pool = new ClSubmissionPool<readonly RegroupRow<Source>[]>()
	assert.equal(enqueueProjectedWithOrigins(pool, firstPlan.batches.map(plannedSubmission), 0, originalDrafts)?.length, 2)
	assert.equal(pool.pauseState().epoch, 0, 'first projection does not make a false pressure transition')
	const projectedSnapshot = pool.snapshotUnbound()
	const restore = (regroupModule as unknown as { restoreOriginalUnsent?: (plan: typeof firstPlan) => readonly UnsentDraft<Source>[] }).restoreOriginalUnsent
	assert.equal(typeof restore, 'function')
	const restored = restore!.call(regroupModule, firstPlan)
	assert.equal(pool.replaceUnbound(projectedSnapshot, restored.map(submission), 1), true)
	assert.deepEqual(pool.snapshotUnbound().entries.map((entry) => entry.draft.rowKeys), [
		['withdraw-a1'], ['withdraw-b1'], ['withdraw-a2']
	], 'the original three application slots and their order survive first projection and exit')

	const secondSnapshot = pool.snapshotUnbound()
	const secondInput = secondSnapshot.entries.map((entry) => unsent(entry.slotId, entry.draft.data, entry.draft.lane, entry.draft.route))
	const secondPlan = regroupUnsent(secondInput, true, CAP, () => 100)
	assert.deepEqual(secondPlan.batches.map((batch) => batch.rows.map((entry) => entry.sourceKey)), [
		['withdraw-a1', 'withdraw-a2'], ['withdraw-b1']
	])
	assert.equal(pool.replaceUnbound(secondSnapshot, secondPlan.batches.map(plannedSubmission), 2), true)
	const round = pool.beginRound()
	const actual: Array<{ lane: string; route: string; sourceKeys: string[]; amount: bigint }> = []
	for (let i = 0; i < 2; i++) {
		const lease = pool.pumpOne(round)!
		const rows = lease.draft!.data
		actual.push({ lane: lease.draft!.lane, route: lease.draft!.route, sourceKeys: rows.map((entry) => entry.sourceKey), amount: rows.reduce((sum, entry) => sum + entry.amountWei, 0n) })
		pool.bind(lease, { lane: lease.draft!.lane, paymentKey: `first-projection-${i}`, fingerprint: `first-fp-${i}` })
		pool.markPostLeaving(lease)
		pool.finish(lease, 'accepted', 3 + i)
	}
	assert.deepEqual(actual, [
		{ lane: 'withdraw', route: 'route-1', sourceKeys: ['withdraw-a1', 'withdraw-a2'], amount: 10n ** 18n },
		{ lane: 'withdraw', route: 'route-1', sourceKeys: ['withdraw-b1'], amount: 5n * 10n ** 17n }
	])
})

test('a second gas projection keeps an overflow fragment before a later beneficiary group', () => {
	const pool = new ClSubmissionPool<readonly RegroupRow<Source>[]>()
	const firstDraft = submission(unsent(1, [
		row('settlement-a4', '0xaaaa', 4n * 10n ** 18n),
		row('settlement-b1', '0xbbbb', 1n * 10n ** 18n)
	], 'settlement'))
	assert.notEqual(pool.enqueue(firstDraft, 0), null)
	let snapshot = pool.snapshotUnbound()
	let input = snapshot.entries.map((entry) => unsent(entry.slotId, entry.draft.data, entry.draft.lane, entry.draft.route))
	let plan = regroupUnsent(input, true, CAP, () => 100)
	assert.equal(pool.replaceUnbound(snapshot, plan.batches.map(plannedSubmission), 1), true)
	assert.deepEqual(pool.snapshotUnbound().entries.map((entry) => entry.draft.data.map((item) => item.sourceKey)), [['settlement-a4'], ['settlement-b1']])

	assert.notEqual(pool.enqueue(submission(unsent(2, [row('settlement-a1', '0xAAAA', 1n * 10n ** 18n)], 'settlement')), 2), null)
	snapshot = pool.snapshotUnbound()
	input = snapshot.entries.map((entry) => unsent(entry.slotId, entry.draft.data, entry.draft.lane, entry.draft.route))
	plan = regroupUnsent(input, true, CAP, () => 100)
	assert.deepEqual(plan.batches.map((batch) => [batch.rows.map((entry) => entry.sourceKey), batch.rows.reduce((sum, entry) => sum + entry.amountWei, 0n)]), [
		[['settlement-a4'], 4n * 10n ** 18n],
		[['settlement-a1'], 1n * 10n ** 18n],
		[['settlement-b1'], 1n * 10n ** 18n]
	])
	assert.equal(pool.replaceUnbound(snapshot, plan.batches.map(plannedSubmission), 3), true)
	const round = pool.beginRound()
	const actual: Array<{ lane: string; keys: string[]; amount: bigint }> = []
	for (let i = 0; i < 3; i++) {
		const lease = pool.pumpOne(round)!
		const rows = lease.draft!.data
		actual.push({ lane: lease.draft!.lane, keys: rows.map((entry) => entry.sourceKey), amount: rows.reduce((sum, entry) => sum + entry.amountWei, 0n) })
		pool.bind(lease, { lane: 'settlement', paymentKey: `second-projection-${i}`, fingerprint: `second-fp-${i}` })
		pool.markPostLeaving(lease)
		pool.finish(lease, 'accepted', 4 + i)
	}
	assert.deepEqual(actual, [
		{ lane: 'settlement', keys: ['settlement-a4'], amount: 4n * 10n ** 18n },
		{ lane: 'settlement', keys: ['settlement-a1'], amount: 1n * 10n ** 18n },
		{ lane: 'settlement', keys: ['settlement-b1'], amount: 1n * 10n ** 18n }
	])
})

test('interleaved lanes pump both beneficiary regrouping examples with original amounts and ownership', () => {
	const pool = new ClSubmissionPool<readonly RegroupRow<Source>[]>()
	const uncertainRow = row('already-uncertain', '0xdddd', 1n)
	assert.notEqual(pool.enqueue(submission(unsent(1, [uncertainRow])), 0), null)
	const uncertainLease = pool.pumpOne(pool.beginRound())!
	const uncertainKey: SubmissionKey = { lane: 'withdraw', paymentKey: 'uncertain-key', fingerprint: 'uncertain-fingerprint' }
	pool.bind(uncertainLease, uncertainKey)
	pool.markPostLeaving(uncertainLease)
	pool.finish(uncertainLease, 'uncertain', 1)

	const candidates = [
		unsent(2, [row('w-a1', '0xaaaa', 5n * 10n ** 17n)], 'withdraw'),
		unsent(3, [row('s-a1', '0xaaaa', 1n * 10n ** 18n)], 'settlement'),
		unsent(4, [row('w-b1', '0xbbbb', 5n * 10n ** 17n)], 'withdraw'),
		unsent(5, [row('s-a2', '0xaaaa', 1n * 10n ** 18n)], 'settlement'),
		unsent(6, [row('w-a2', '0xaaaa', 5n * 10n ** 17n)], 'withdraw'),
		unsent(7, [row('s-a3', '0xaaaa', 1n * 10n ** 18n)], 'settlement'),
		unsent(8, [row('s-b1', '0xbbbb', 1n * 10n ** 18n)], 'settlement'),
		unsent(9, [row('s-a4', '0xaaaa', 1n * 10n ** 18n)], 'settlement'),
		unsent(10, [row('s-a5', '0xaaaa', 1n * 10n ** 18n)], 'settlement')
	]
	for (const candidate of candidates) assert.notEqual(pool.enqueue(submission(candidate), 2), null)
	const protectedPart = submission(unsent(11, [row('s6-fragment', '0xcccc', 2n)], 'settlement'))
	assert.notEqual(pool.enqueue({ ...protectedPart, regroupable: false }, 2), null)

	const snapshot = pool.snapshotUnbound()
	assert.equal(snapshot.entries.some((entry) => entry.draft.rowKeys.includes('already-uncertain')), false)
	assert.equal(snapshot.entries.some((entry) => entry.draft.rowKeys.includes('s6-fragment')), false)
	const helperInput = snapshot.entries.map((entry) => unsent(entry.slotId, entry.draft.data, entry.draft.lane, entry.draft.route))
	const plan = regroupUnsent(helperInput, true, CAP, () => 100)
	assert.deepEqual(plan.batches.map((batch) => [batch.lane, batch.route, batch.rows.map((entry) => entry.sourceKey), batch.rows.reduce((sum, entry) => sum + entry.amountWei, 0n)]), [
		['withdraw', 'route-1', ['w-a1', 'w-a2'], 10n ** 18n],
		['settlement', 'route-1', ['s-a1', 's-a2', 's-a3', 's-a4'], 4n * 10n ** 18n],
		['settlement', 'route-1', ['s-a5'], 1n * 10n ** 18n],
		['withdraw', 'route-1', ['w-b1'], 5n * 10n ** 17n],
		['settlement', 'route-1', ['s-b1'], 1n * 10n ** 18n]
	])
	assert.deepEqual(plan.blocked, [])
	assert.equal(pool.replaceUnbound(snapshot, plan.batches.map(plannedSubmission), 3), true)

	const round = pool.beginRound()
	const actual: Array<{ lane: string; route: string; sourceKeys: string[]; amount: bigint }> = []
	let lease = pool.pumpOne(round)
	while (lease !== null) {
		const rows = lease.draft!.data
		actual.push({ lane: lease.draft!.lane, route: lease.draft!.route, sourceKeys: rows.map((entry) => entry.sourceKey), amount: rows.reduce((sum, entry) => sum + entry.amountWei, 0n) })
		pool.bind(lease, { lane: lease.draft!.lane, paymentKey: `interleaved-${actual.length}`, fingerprint: `interleaved-fp-${actual.length}` })
		pool.markPostLeaving(lease)
		pool.finish(lease, 'accepted', 4 + actual.length)
		lease = pool.pumpOne(round)
	}
	assert.deepEqual(actual, [
		{ lane: 'withdraw', route: 'route-1', sourceKeys: ['w-a1', 'w-a2'], amount: 10n ** 18n },
		{ lane: 'settlement', route: 'route-1', sourceKeys: ['s-a1', 's-a2', 's-a3', 's-a4'], amount: 4n * 10n ** 18n },
		{ lane: 'settlement', route: 'route-1', sourceKeys: ['s-a5'], amount: 1n * 10n ** 18n },
		{ lane: 'withdraw', route: 'route-1', sourceKeys: ['w-b1'], amount: 5n * 10n ** 17n },
		{ lane: 'settlement', route: 'route-1', sourceKeys: ['s-b1'], amount: 1n * 10n ** 18n },
		{ lane: 'settlement', route: 'route-1', sourceKeys: ['s6-fragment'], amount: 2n }
	])
	assert.equal(pool.depth(), 7, 'the uncertain original plus all six actual offers remain owned')
	assert.equal(pool.requestReoffer(uncertainKey, 'trusted_missing', 20), true)
	assert.equal(pool.snapshotUnbound().entries.some((entry) => entry.draft.rowKeys.includes('s6-fragment')), false)
})

test('a regroup exit preserves a handed source slot, identity, fingerprint, payload, and every source amount', () => {
	const pool = new ClSubmissionPool<readonly RegroupRow<Source>[]>()
	const originalRows = [row('handed-a', '0xaaaa', 2n), row('handed-b', '0xaaaa', 3n)]
	const originalDraft = submission(unsent(1, originalRows))
	const originalSlot = pool.enqueue(originalDraft, 0)!
	const paymentKey: SubmissionKey = { lane: 'withdraw', paymentKey: 'same-original-key', fingerprint: 'same-original-fingerprint' }
	const first = pool.pumpOne(pool.beginRound())!
	assert.equal(first.slotId, originalSlot)
	pool.bind(first, paymentKey)
	pool.markPostLeaving(first)
	pool.finish(first, 'uncertain', 1)
	pool.enqueue(submission(unsent(2, [row('b1', '0xbbbb', 1n)])), 2)
	pool.enqueue(submission(unsent(3, [row('c1', '0xcccc', 1n)])), 2)

	const snapshot = pool.snapshotUnbound()
	const helperInput = snapshot.entries.map((entry) => unsent(entry.slotId, entry.draft.data, entry.draft.lane, entry.draft.route))
	const plan = regroupUnsent(helperInput, true, CAP, () => 100)
	assert.equal(pool.replaceUnbound(snapshot, plan.batches.map(plannedSubmission), 3), true)
	const exit = pool.snapshotUnbound()
	const restore = (regroupModule as unknown as { restoreOriginalUnsent?: (plan: RegroupPlan<Source>) => readonly UnsentDraft<Source>[] }).restoreOriginalUnsent
	assert.equal(typeof restore, 'function')
	const originalRemaining = restore!.call(regroupModule, plan)
	assert.equal(pool.replaceUnbound(exit, originalRemaining.map(submission), 4), true)

	assert.equal(pool.requestReoffer(paymentKey, 'trusted_missing', 5), true)
	const retry = pool.pumpOne(pool.beginRound())!
	assert.equal(retry.slotId, originalSlot)
	assert.deepEqual(retry.key, paymentKey)
	assert.equal(retry.key?.fingerprint, 'same-original-fingerprint')
	assert.deepEqual(retry.draft, originalDraft)
	assert.deepEqual(retry.draft?.rowKeys, ['handed-a', 'handed-b'])
	assert.deepEqual(retry.draft?.data.map((entry) => [entry.sourceKey, entry.amountWei]), [['handed-a', 2n], ['handed-b', 3n]])
	pool.markPostLeaving(retry)
	pool.finish(retry, 'accepted', 6)
	assert.equal(pool.observeTerminal(paymentKey, 7), true)
})

type SnapshotEntry = { slotId: number; seq: number; draft: SubmissionDraft<readonly RegroupRow<Source>[]> }

/** Unsent drafts from a pool snapshot, carrying each slot's queue sequence as the projection reads it. */
function fromEntries(entries: readonly SnapshotEntry[]): UnsentDraft<Source>[] {
	return entries.map((entry) => ({ slot: entry.slotId, lane: entry.draft.lane, route: entry.draft.route, rows: entry.draft.data, seq: entry.seq }))
}

function rowsOf(draft: UnsentDraft<Source>): string[] {
	return draft.rows.map((entry) => entry.sourceKey)
}

/** Pump every offer of one round as an accepted POST; returns each offer's source keys in pump order. */
function pumpOffers(pool: ClSubmissionPool<readonly RegroupRow<Source>[]>, label: string): string[][] {
	const round = pool.beginRound()
	const offers: string[][] = []
	for (let lease = pool.pumpOne(round); lease !== null; lease = pool.pumpOne(round)) {
		const index = offers.length
		offers.push(lease.draft!.data.map((entry) => entry.sourceKey))
		pool.bind(lease, { lane: 'withdraw', paymentKey: `${label}-${index}`, fingerprint: `${label}-fp-${index}` })
		pool.markPostLeaving(lease)
		pool.finish(lease, 'accepted', 10 + index)
	}
	return offers
}

function gasOriginals(): UnsentDraft<Source>[] {
	return [
		unsent(101, [row('withdraw-a4', '0xaaaa', 4n * 10n ** 18n)]),
		unsent(102, [row('withdraw-b1', '0xbbbb', 1n * 10n ** 18n)]),
		unsent(103, [row('withdraw-a1', '0xAAAA', 1n * 10n ** 18n)])
	]
}

function pumpKeys(pool: ClSubmissionPool<readonly RegroupRow<Source>[]>, count: number, label: string): string[] {
	const round = pool.beginRound()
	const order: string[] = []
	for (let i = 0; i < count; i++) {
		const lease = pool.pumpOne(round)!
		order.push(lease.draft!.data[0]!.sourceKey)
		pool.bind(lease, { lane: 'withdraw', paymentKey: `${label}-${i}`, fingerprint: `${label}-fp-${i}` })
		pool.markPostLeaving(lease)
		pool.finish(lease, 'accepted', 10 + i)
	}
	return order
}

test('a remaining overflow fragment keeps its gas-group place after the group anchor is handed', () => {
	const originals = gasOriginals()
	const pool = new ClSubmissionPool<readonly RegroupRow<Source>[]>()
	const firstPlan = regroupUnsent(originals, true, CAP, () => 100)
	assert.equal(enqueueProjectedWithOrigins(pool, firstPlan.batches.map(plannedSubmission), 0, originals.map(submission))?.length, 3)
	const first = pool.pumpOne(pool.beginRound())!
	assert.deepEqual(first.draft?.data.map((entry) => entry.sourceKey), ['withdraw-a4'])
	pool.bind(first, { lane: 'withdraw', paymentKey: 'a4-paid', fingerprint: 'a4-fp' })
	pool.markPostLeaving(first)
	pool.finish(first, 'accepted', 1)
	assert.notEqual(pool.enqueue(submission(unsent(104, [row('withdraw-c1', '0xcccc', 1n * 10n ** 18n)])), 2), null)

	const snapshot = pool.snapshotUnbound()
	const input = snapshot.entries.map((entry) => unsent(entry.slotId, entry.draft.data, entry.draft.lane, entry.draft.route))
	const plan = regroupUnsent(input, true, CAP, () => 100, firstPlan.originals)
	assert.deepEqual(plan.batches.map((batch) => batch.rows.map((entry) => entry.sourceKey)), [['withdraw-a1'], ['withdraw-b1'], ['withdraw-c1']])
	assert.equal(pool.replaceUnbound(snapshot, plan.batches.map(plannedSubmission), 3), true)
	assert.deepEqual(pumpKeys(pool, 3, 'remainder'), ['withdraw-a1', 'withdraw-b1', 'withdraw-c1'], 'the remainder of the handed group stays ahead of a later beneficiary')
})

test('two gas projections keep the original batches so a later exit pumps the unsent originals in FIFO', () => {
	const originals = [
		unsent(101, [row('withdraw-a1', '0xaaaa', 1n * 10n ** 18n)]),
		unsent(102, [row('withdraw-b1', '0xbbbb', 1n * 10n ** 18n)]),
		unsent(103, [row('withdraw-a2', '0xAAAA', 1n * 10n ** 18n)])
	]
	const pool = new ClSubmissionPool<readonly RegroupRow<Source>[]>()
	const firstPlan = regroupUnsent(originals, true, CAP, () => 100)
	assert.equal(firstPlan.batches.length, 2, 'the first projection merges the two beneficiary-A originals into one offer')
	assert.equal(enqueueProjectedWithOrigins(pool, firstPlan.batches.map(plannedSubmission), 0, originals.map(submission))?.length, 2)

	const secondSnapshot = pool.snapshotUnbound()
	const secondInput = secondSnapshot.entries.map((entry) => unsent(entry.slotId, entry.draft.data, entry.draft.lane, entry.draft.route))
	const secondPlan = regroupUnsent(secondInput, true, CAP, () => 100, firstPlan.originals)
	assert.deepEqual(secondPlan.originals.map((draft) => draft.rows.map((entry) => entry.sourceKey)), [['withdraw-a1'], ['withdraw-b1'], ['withdraw-a2']], 'the second projection keeps the three original batches')
	assert.equal(pool.replaceUnbound(secondSnapshot, secondPlan.batches.map(plannedSubmission), 2), true)

	const exitSnapshot = pool.snapshotUnbound()
	const exitInput = exitSnapshot.entries.map((entry) => unsent(entry.slotId, entry.draft.data, entry.draft.lane, entry.draft.route))
	const exit = regroupUnsent(exitInput, false, CAP, () => 100, secondPlan.originals)
	const restored = regroupModule.restoreOriginalUnsent(exit, [])
	assert.deepEqual(restored.map((draft) => draft.rows.map((entry) => entry.sourceKey)), [['withdraw-a1'], ['withdraw-b1'], ['withdraw-a2']], 'the exit restores the original batches, not the merged offer')
	assert.equal(pool.replaceUnbound(exitSnapshot, restored.map(submission), 3), true)
	assert.deepEqual(pumpKeys(pool, 3, 'exit'), ['withdraw-a1', 'withdraw-b1', 'withdraw-a2'], 'the unsent originals pump in their original FIFO')
})

test('a leased original that returns keeps its FIFO place among the carried originals', () => {
	const pool = new ClSubmissionPool<readonly RegroupRow<Source>[]>()
	pool.enqueue(submission(unsent(1, [row('ex1-a', '0xaaaa', 1n * 10n ** 18n)])), 0)
	pool.enqueue(submission(unsent(2, [row('ex1-b', '0xbbbb', 1n * 10n ** 18n)])), 0)
	pool.enqueue(submission(unsent(3, [row('ex1-c', '0xcccc', 1n * 10n ** 18n)])), 0)
	const leased = pool.pumpOne(pool.beginRound())!
	assert.deepEqual(leased.draft?.data.map((entry) => entry.sourceKey), ['ex1-a'])

	const first = pool.snapshotUnbound()
	assert.deepEqual(first.entries.map((entry) => entry.draft.rowKeys), [['ex1-b'], ['ex1-c']])
	const firstPlan = regroupUnsent(fromEntries(first.entries), true, CAP, () => 100)
	assert.deepEqual(firstPlan.originals.map(rowsOf), [['ex1-b'], ['ex1-c']])
	assert.equal(pool.replaceUnbound(first, firstPlan.batches.map(plannedSubmission), 1), true)
	pool.finish(leased, 'failed_before_post', 2)

	pool.enqueue(submission(unsent(4, [row('ex1-d', '0xdddd', 1n * 10n ** 18n)])), 3)
	const second = pool.snapshotUnbound()
	const secondPlan = regroupUnsent(fromEntries(second.entries), true, CAP, () => 100, firstPlan.originals, fromEntries(second.deferred))
	assert.deepEqual(secondPlan.originals.map(rowsOf), [['ex1-a'], ['ex1-b'], ['ex1-c'], ['ex1-d']], 'the returned original is inserted by queue sequence ahead of the carried B and C')
	assert.equal(pool.replaceUnbound(second, secondPlan.batches.map(plannedSubmission), 4), true)

	const exitSnapshot = pool.snapshotUnbound()
	const exit = regroupUnsent(fromEntries(exitSnapshot.entries), false, CAP, () => 100, secondPlan.originals)
	const restored = regroupModule.restoreOriginalUnsent(exit, [])
	assert.equal(pool.replaceUnbound(exitSnapshot, restored.map(submission), 5), true)
	assert.deepEqual(pumpOffers(pool, 'ex1-exit'), [['ex1-a'], ['ex1-b'], ['ex1-c'], ['ex1-d']], 'the gas exit pumps the originals in FIFO')
})

test('a leased merged offer that returns keeps all three original boundaries and pumps them in FIFO', () => {
	const pool = new ClSubmissionPool<readonly RegroupRow<Source>[]>()
	pool.enqueue(submission(unsent(1, [row('ex2-a1', '0xaaaa', 1n * 10n ** 18n)])), 0)
	pool.enqueue(submission(unsent(2, [row('ex2-b1', '0xbbbb', 1n * 10n ** 18n)])), 0)
	pool.enqueue(submission(unsent(3, [row('ex2-a2', '0xAAAA', 1n * 10n ** 18n)])), 0)
	const first = pool.snapshotUnbound()
	const firstPlan = regroupUnsent(fromEntries(first.entries), true, CAP, () => 100)
	assert.deepEqual(firstPlan.batches.map((batch) => batch.rows.map((entry) => entry.sourceKey)), [['ex2-a1', 'ex2-a2'], ['ex2-b1']])
	assert.deepEqual(firstPlan.originals.map(rowsOf), [['ex2-a1'], ['ex2-b1'], ['ex2-a2']])
	assert.equal(pool.replaceUnbound(first, firstPlan.batches.map(plannedSubmission), 1), true)

	const merged = pool.pumpOne(pool.beginRound())!
	assert.deepEqual(merged.draft?.data.map((entry) => entry.sourceKey), ['ex2-a1', 'ex2-a2'])
	const second = pool.snapshotUnbound()
	assert.deepEqual(second.entries.map((entry) => entry.draft.rowKeys), [['ex2-b1']])
	const secondPlan = regroupUnsent(fromEntries(second.entries), true, CAP, () => 100, firstPlan.originals, fromEntries(second.deferred))
	assert.deepEqual(secondPlan.originals.map(rowsOf), [['ex2-a1'], ['ex2-b1'], ['ex2-a2']], 'the leased merged offer keeps its three original boundaries')

	pool.finish(merged, 'failed_before_post', 2)
	const third = pool.snapshotUnbound()
	const thirdPlan = regroupUnsent(fromEntries(third.entries), true, CAP, () => 100, secondPlan.originals, fromEntries(third.deferred))
	assert.deepEqual(thirdPlan.originals.map(rowsOf), [['ex2-a1'], ['ex2-b1'], ['ex2-a2']])

	const exitSnapshot = pool.snapshotUnbound()
	const exit = regroupUnsent(fromEntries(exitSnapshot.entries), false, CAP, () => 100, thirdPlan.originals)
	const restored = regroupModule.restoreOriginalUnsent(exit, [])
	assert.deepEqual(restored.map(rowsOf), [['ex2-a1'], ['ex2-b1'], ['ex2-a2']], 'the gas exit restores the original batches, not the merged offer')
	assert.equal(pool.replaceUnbound(exitSnapshot, restored.map(submission), 3), true)
	assert.deepEqual(pumpOffers(pool, 'ex2-exit'), [['ex2-a1'], ['ex2-b1'], ['ex2-a2']], 'the unsent originals pump in their original FIFO, not as the merged offer')
})

test('a carried original that is neither live nor deferred drops out of the originals', () => {
	const carried = [unsent(101, [row('carry-a1', '0xaaaa', 1n)]), unsent(102, [row('carry-b1', '0xbbbb', 1n)])]
	const plan = regroupUnsent([unsent(102, [row('carry-b1', '0xbbbb', 1n)])], true, CAP, () => 100, carried)
	assert.deepEqual(plan.originals.map(rowsOf), [['carry-b1']], 'a handed original is not restored')
})

test('a new row without a queue sequence is appended after the carried originals', () => {
	const carried = [{ ...unsent(102, [row('seq-b1', '0xbbbb', 1n)]), seq: 2 }]
	const plan = regroupUnsent([...carried, unsent(103, [row('seqless-x1', '0xdddd', 1n)])], true, CAP, () => 100, carried)
	assert.deepEqual(plan.originals.map(rowsOf), [['seq-b1'], ['seqless-x1']])
})
