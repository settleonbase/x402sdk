import assert from 'node:assert/strict'
import test from 'node:test'
import { isPaidSourceBlock, planLegacyRestart, type LegacyRestartInput, type TerminalRow } from './clPaymentRestart'

const PAID_KEY = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const SKIPPED_KEY = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const RANGE_KEY = '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc'
const SCAN_KEY = '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd'
const BASE_KEY = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
const OWNER_KEY = '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'
const HELD_WITHOUT_POSITION = '0x1111111111111111111111111111111111111111111111111111111111111111'
const OWNER_WITHOUT_POSITION = '0x2222222222222222222222222222222222222222222222222222222222222222'

function emptyInput(overrides: Partial<LegacyRestartInput> = {}): LegacyRestartInput {
	return {
		paidThrough: -1,
		paidRanges: [],
		provedRows: [],
		frozenOrHeldKeys: [],
		abandonedOwnerKeys: [],
		locations: [],
		...overrides,
	}
}

test('paid source blocks include the catch-up boundary and both follow-range endpoints', () => {
	const ranges = [{ from: 30, to: 35 }]
	assert.equal(isPaidSourceBlock(19, 20, ranges), true)
	assert.equal(isPaidSourceBlock(20, 20, ranges), true)
	assert.equal(isPaidSourceBlock(21, 20, ranges), false)
	assert.equal(isPaidSourceBlock(30, 20, ranges), true)
	assert.equal(isPaidSourceBlock(35, 20, ranges), true)
	assert.equal(isPaidSourceBlock(36, 20, ranges), false)
})

test('proved rows merge idempotently by normalized key and remain sorted', () => {
	const provedRows: TerminalRow[] = [
		{ eventKey: SKIPPED_KEY.toUpperCase(), outcome: 'skipped', txHash: '0x' + 'BB'.repeat(32) },
		{ eventKey: PAID_KEY, outcome: 'legacy_paid' },
		{ eventKey: PAID_KEY.toUpperCase(), outcome: 'paid', txHash: '0x' + 'AA'.repeat(32) },
		{ eventKey: PAID_KEY, outcome: 'paid', txHash: '0x' + 'aa'.repeat(32) },
	]
	const result = planLegacyRestart(emptyInput({ provedRows }))
	assert.deepEqual(result.records.terminal, [
		{ eventKey: PAID_KEY, outcome: 'paid', txHash: '0x' + 'aa'.repeat(32) },
		{ eventKey: SKIPPED_KEY, outcome: 'skipped', txHash: '0x' + 'bb'.repeat(32) },
	])
	assert.deepEqual(result.records.reread, [])
	assert.deepEqual([result.releasedCount, result.targetedRereadCount, result.ignoredUnlocatedCount], [0, 0, 0])
})

test('contradictory terminal evidence for one normalized key is rejected', () => {
	assert.throws(() => planLegacyRestart(emptyInput({
		provedRows: [
			{ eventKey: PAID_KEY, outcome: 'paid', txHash: '0x' + '11'.repeat(32) },
			{ eventKey: PAID_KEY.toUpperCase(), outcome: 'skipped', txHash: '0x' + '11'.repeat(32) },
		],
	})), /CL_RESTART_TERMINAL_CONFLICT/)
})

test('held sources behind paid positions are reread while ordinary sources and owner-only keys are released', () => {
	const terminal: TerminalRow[] = [{ eventKey: BASE_KEY.toUpperCase(), outcome: 'consumed' }]
	const result = planLegacyRestart(emptyInput({
		paidThrough: 20,
		paidRanges: [{ from: 40, to: 45 }],
		provedRows: terminal,
		frozenOrHeldKeys: [RANGE_KEY, SCAN_KEY, BASE_KEY, HELD_WITHOUT_POSITION],
		abandonedOwnerKeys: [BASE_KEY, OWNER_KEY, OWNER_WITHOUT_POSITION],
		locations: [
			{ eventKey: RANGE_KEY, blockNumber: 45, withdrawalIndex: 2 },
			{ eventKey: SCAN_KEY, blockNumber: 55, withdrawalIndex: 3 },
			{ eventKey: BASE_KEY, blockNumber: 20, withdrawalIndex: 4 },
			{ eventKey: OWNER_KEY, blockNumber: 18, withdrawalIndex: 5 },
		],
	}))
	assert.equal(result.records.version, 2)
	assert.deepEqual(result.records.reread, [
		{ eventKey: RANGE_KEY, blockNumber: 45, withdrawalIndex: 2 },
		{ eventKey: OWNER_KEY, blockNumber: 18, withdrawalIndex: 5 },
	])
	assert.deepEqual(result.records.terminal, [
		{ eventKey: HELD_WITHOUT_POSITION, outcome: 'ignored_unlocated' },
		{ eventKey: BASE_KEY, outcome: 'consumed' },
	])
	assert.deepEqual([result.releasedCount, result.targetedRereadCount, result.ignoredUnlocatedCount], [4, 2, 1])
})

test('a frozen key without a source position is ignored and never scheduled for reread', () => {
	const result = planLegacyRestart(emptyInput({ frozenOrHeldKeys: [HELD_WITHOUT_POSITION] }))
	assert.deepEqual(result.records.terminal, [{ eventKey: HELD_WITHOUT_POSITION, outcome: 'ignored_unlocated' }])
	assert.deepEqual(result.records.reread, [])
	assert.equal(result.releasedCount, 0)
	assert.equal(result.ignoredUnlocatedCount, 1)
})

test('an OPEN owner without a position is discarded without becoming a permanent hold', () => {
	const result = planLegacyRestart(emptyInput({ abandonedOwnerKeys: [OWNER_WITHOUT_POSITION] }))
	assert.deepEqual(result.records.terminal, [])
	assert.deepEqual(result.records.reread, [])
	assert.equal(result.releasedCount, 1)
	assert.equal(result.ignoredUnlocatedCount, 0)
})

test('one event key cannot carry conflicting legacy source locations', () => {
	assert.throws(() => planLegacyRestart(emptyInput({
		frozenOrHeldKeys: [RANGE_KEY],
		locations: [
			{ eventKey: RANGE_KEY, blockNumber: 30, withdrawalIndex: 1 },
			{ eventKey: RANGE_KEY.toUpperCase(), blockNumber: 30, withdrawalIndex: 2 },
		],
	})), /CL_RESTART_LOCATION_CONFLICT/)
})

test('a proved terminal key is never released or included in targeted rereads', () => {
	const provedRows: TerminalRow[] = [{ eventKey: RANGE_KEY, outcome: 'legacy_paid', txHash: '0x' + '12'.repeat(32) }]
	const result = planLegacyRestart(emptyInput({
		paidThrough: 30,
		provedRows,
		frozenOrHeldKeys: [RANGE_KEY],
		abandonedOwnerKeys: [RANGE_KEY],
		locations: [{ eventKey: RANGE_KEY, blockNumber: 10, withdrawalIndex: 1 }],
	}))
	assert.deepEqual(result.records.terminal, provedRows)
	assert.deepEqual(result.records.reread, [])
	assert.equal(result.releasedCount, 0)
})
