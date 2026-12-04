/**
 * CL-1204D T5 (Lab side), ledger level. FIXTURE-SYNTHETIC: a legacy single-file Lab state with the shape used by
 * labClPayoutStateStore (pending, consumedEventKeys = paid, exitedPubkeys, inFlightWithdraw.eventKeys = in flight).
 * It is migrated by the real migration and read back from the v2 directory. A restart is a new read of the directory;
 * a crash is a prepared generation that is never committed. The send and receipt path is covered by
 * labClPayoutBatchLifecycle.test.ts (B-2 and crash injection at each durable write).
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
	migrateLegacyToSegmented,
	readSegmentedState,
	segmentedDirForLegacy,
	writeGeneration,
	writeSegmentedState,
} from './labClPayoutStateStore'

const key = (tag: string): string => '0x' + createHash('sha256').update(tag).digest('hex')
const IDEM = `lab-withdrawNative:${'ab'.repeat(32)}`

function legacyFile(state: Record<string, unknown>): string {
	const root = mkdtempSync(path.join(process.env.VDR_TEST_TMP || tmpdir(), 'labt5-'))
	const file = path.join(root, 'lab-state.json')
	writeFileSync(file, `${JSON.stringify(state)}\n`)
	return file
}

function baseLegacy(extra: Record<string, unknown>): Record<string, unknown> {
	return {
		lastBackfillProcessedBlock: 2136205,
		lastListeningEndBlock: 2135886,
		lastLiveHeadScanned: 2167474,
		freezeH: { height: 2167000, hash: `0x${'cd'.repeat(32)}`, frozenAt: '2026-11-16T00:00:00.000Z' },
		historyCursor: 2100000,
		realtimeCursor: 2166999,
		pending: [],
		consumedEventKeys: {},
		exitedPubkeys: {},
		...extra,
	}
}

function migrate(legacy: string): string {
	const dir = segmentedDirForLegacy(legacy)
	const result = migrateLegacyToSegmented(legacy, dir, { segmentSize: 2 })
	assert.equal(result.verified, true, 'the migration verifies')
	return dir
}

const row = (k: string) => ({ eventKey: k, amount: '796176000000000', blockNumber: 2200000, withdrawalIndex: 1, pubkey: `0x${'22'.repeat(48)}` })

test('T5 Lab old paid: a key the legacy ledger marks consumed stays paid through the migration and across two restarts, even after a crash', () => {
	const PAID = key('paid:1')
	const legacy = legacyFile(baseLegacy({ consumedEventKeys: { [PAID]: true }, pending: [row(key('pend:1'))] }))
	const legacyBytes = readFileSync(legacy, 'utf8')
	const dir = migrate(legacy)
	const s1 = readSegmentedState(dir)
	assert.equal(s1.consumedEventKeys[PAID], true)
	assert.equal(s1.pending.some((p) => p.eventKey === PAID), false)
	writeSegmentedState(dir, s1, { segmentSize: 2 }) // restart 1: the same state is committed again
	const s2 = readSegmentedState(dir)
	assert.equal(s2.consumedEventKeys[PAID], true)
	const requeue = { ...s2, pending: [...s2.pending, row(PAID)] } // what a lost write would look like
	writeGeneration(dir, requeue, { segmentSize: 2 }) // crash: prepared, never committed
	const s3 = readSegmentedState(dir) // restart 2
	assert.equal(s3.pending.some((p) => p.eventKey === PAID), false, 'an uncommitted generation is ignored: the paid key is not pending')
	assert.equal(s3.consumedEventKeys[PAID], true)
	assert.equal(readFileSync(legacy, 'utf8'), legacyBytes, 'the legacy file is not changed')
})

test('T5 Lab old pending: a legacy pending row is pending once after migration, and once paid it stays out of pending across restarts', () => {
	const PEND = key('pend:2')
	const legacy = legacyFile(baseLegacy({ pending: [row(PEND)] }))
	const dir = migrate(legacy)
	const s1 = readSegmentedState(dir)
	assert.equal(s1.pending.filter((p) => p.eventKey === PEND).length, 1)
	writeSegmentedState(dir, s1, { segmentSize: 2 }) // restart 1
	assert.equal(readSegmentedState(dir).pending.filter((p) => p.eventKey === PEND).length, 1, 'once, not twice')
	const before = readSegmentedState(dir)
	writeSegmentedState(
		dir,
		{ ...before, pending: before.pending.filter((p) => p.eventKey !== PEND), consumedEventKeys: { ...before.consumedEventKeys, [PEND]: true } },
		{ segmentSize: 2 }
	) // the payment is committed: the key moves from pending to paid
	const s3 = readSegmentedState(dir) // restart 2
	assert.equal(s3.pending.some((p) => p.eventKey === PEND), false)
	assert.equal(s3.consumedEventKeys[PEND], true)
})

test('T5 Lab old in-flight: a withdraw batch in flight survives the migration and restarts with the same key set, never pending and never paid', () => {
	const FLIGHT = [key('flight:1'), key('flight:2')]
	const legacy = legacyFile(
		baseLegacy({
			inFlightWithdraw: {
				line: 'history',
				redeem: `0x${'22'.repeat(20)}`,
				pool: `0x${'32'.repeat(20)}`,
				amountWei: '5',
				eventKeys: FLIGHT,
				requestFingerprint: `0x${'11'.repeat(32)}`,
				idempotencyKey: IDEM,
			},
		})
	)
	const dir = migrate(legacy)
	const sorted = (s: ReturnType<typeof readSegmentedState>) => [...((s.inFlightWithdraw as { eventKeys: string[] }).eventKeys)].sort()
	const s1 = readSegmentedState(dir)
	assert.deepEqual(sorted(s1), [...FLIGHT].sort())
	assert.equal(s1.pending.some((p) => FLIGHT.includes(p.eventKey)), false)
	assert.equal(FLIGHT.some((k) => s1.consumedEventKeys[k] === true), false)
	writeSegmentedState(dir, s1, { segmentSize: 2 }) // restart 1
	const s2 = readSegmentedState(dir)
	assert.deepEqual(sorted(s2), [...FLIGHT].sort(), 'the in-flight key set is unchanged by the restart')
	assert.equal(s2.pending.some((p) => FLIGHT.includes(p.eventKey)), false)
	assert.equal(FLIGHT.some((k) => s2.consumedEventKeys[k] === true), false)
	assert.equal((s2.inFlightWithdraw as { idempotencyKey: string }).idempotencyKey, IDEM, 'the request identity is kept for the resume')
})
