/**
 * The intent engine (clWithdrawEngine.ts) against the crash table and the signer status rules. The signer, the chain receipt, the holds writer and the cluster are fakes; the sidecar
 * is the real file, reopened to simulate a restart. Synthetic values only.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, appendFileSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { ethers } from 'ethers'
import { CL_WITHDRAW_CHAIN_ID, withdrawBusinessKey, type WithdrawBatchRow } from './clWithdrawBatch'
import {
	advanceWithdrawIntents,
	newWithdrawEngineMemo,
	settleConfirmed,
	settleWithdrawHolds,
	startWithdrawIntent,
	withdrawEventKeysOf,
	withdrawObservationLine,
	type WithdrawEngineDeps,
	type WithdrawEngineMemo,
	type WithdrawOfferOutcome,
	type WithdrawStatusAnswer,
	type WithdrawSignerStatus,
} from './clWithdrawEngine'
import { WithdrawIntentSidecar, type WithdrawIntentRecord } from './clWithdrawIntents'
import { proofToStatus } from './clWithdrawProofStatus'
import { CL_WITHDRAW_ADMISSION_VERSION, classifyWithdrawStatusAnswer, parseClWithdrawStatus } from './clWithdrawSigner'

const VDR = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const POOL = '0x32bE583C8e778FFfC5107BF34820c2B225336201'
const PROJECT = '0x12621b7b90d2a8b1911eEA9B1755C78D7D213464'
const HEADER_ID = 'c0ffee00c0ffee00c0ffee00c0ffee00'
const EPOCH = 'e1'.repeat(16)
const EPOCH2 = 'e2'.repeat(16)

const ROWS: WithdrawBatchRow[] = [
	{ block: 2_200_000, idx: 3, to: POOL, amountWei: 5n * 10n ** 17n },
	{ block: 2_200_000, idx: 4, to: PROJECT, amountWei: 25n * 10n ** 16n },
	{ block: 2_200_001, idx: 0, to: POOL, amountWei: 1n },
]
const keyOf = (rows: readonly WithdrawBatchRow[]) => withdrawBusinessKey(CL_WITHDRAW_CHAIN_ID, VDR, rows)
const hashOf = (n: number) => '0x' + n.toString(16).padStart(64, '0')

const dirs: string[] = []
after(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A sidecar file under a fresh temporary directory, bound to the same header id on every open. */
function sidecarAt(dir: string): WithdrawIntentSidecar {
	const file = path.join(dir, 'state.json.withdraw-intents.jsonl')
	const opened = WithdrawIntentSidecar.open(file, CL_WITHDRAW_CHAIN_ID, VDR)
	if (opened.header === null) opened.writeHeader(HEADER_ID)
	return WithdrawIntentSidecar.open(file, CL_WITHDRAW_CHAIN_ID, VDR)
}

function newDir(): string {
	const dir = mkdtempSync(path.join(tmpdir(), 'wde'))
	dirs.push(dir)
	return dir
}

/** The synthetic signer, the chain and the ledger of one scenario. Unset statuses answer UNKNOWN at the current epoch. */
type Fake = {
	epoch: string
	/** Answers for the next offers, in order. Once empty, an offer is accepted. */
	offers: WithdrawOfferOutcome[]
	offered: string[]
	statuses: Map<string, WithdrawStatusAnswer>
	holds: Set<string>
	holdWrites: string[][]
	holdFailures: number
	/** Rows handed back to the lane, in order, and the status of their record at that moment. */
	released: WithdrawBatchRow[][]
	releasedWhileStatus: Array<string | undefined>
	/** The next rollbacks throw, before any row is handed back. */
	releaseFailures: number
	alerts: string[]
	/** The gas standby signals the engine raised, in order: true for a gas refusal; an accepted offer never lowers it. */
	gasSignals: boolean[]
	/** The observations the engine reported through `report`, in order. */
	observed: Array<{ key: string; kind: string }>
	/** The keys the engine reported as parent committed (a CLOSED record), in order, and the status of each record at that moment. */
	parentCommitted: string[]
	parentCommittedWhileStatus: Array<string | undefined>
}

function newFake(): Fake {
	return {
		epoch: EPOCH,
		offers: [],
		offered: [],
		statuses: new Map(),
		holds: new Set(),
		holdWrites: [],
		holdFailures: 0,
		released: [],
		releasedWhileStatus: [],
		releaseFailures: 0,
		alerts: [],
		gasSignals: [],
		observed: [],
		parentCommitted: [],
		parentCommittedWhileStatus: [],
	}
}

function status(f: Fake, key: string, s: WithdrawSignerStatus, hash?: string): void {
	f.statuses.set(key, { kind: 'status', status: s, epoch: f.epoch, ...(hash ? { hash } : {}) })
}

/**
 * The engine's dependencies over the fake. The literal is asserted to WithdrawEngineDeps rather than annotated: on the base tree the type has no
 * parentCommitted yet, and an annotated literal would fail to compile before the behaviour is tested, so the red would not be a behaviour red.
 */
function depsFor(f: Fake, sidecar: WithdrawIntentSidecar, memo: WithdrawEngineMemo): WithdrawEngineDeps {
	return {
		sidecar,
		keyArray: 'test-cl',
		offer: async (record: WithdrawIntentRecord) => {
			f.offered.push(record.key)
			return f.offers.shift() ?? { kind: 'accepted' }
		},
		status: async (key: string) => f.statuses.get(key) ?? { kind: 'status', status: 'UNKNOWN', epoch: f.epoch },
		writeHolds: async (keys: readonly string[]) => {
			if (f.holdFailures > 0) {
				f.holdFailures -= 1
				throw new Error('holds write refused')
			}
			f.holdWrites.push([...keys])
			for (const k of keys) f.holds.add(k)
		},
		holdsContain: (keys: readonly string[]) => keys.every((k) => f.holds.has(k.toLowerCase())),
		releaseRows: async (rows: readonly WithdrawBatchRow[]) => {
			f.releasedWhileStatus.push(sidecar.get(keyOf(rows))?.status)
			if (f.releaseFailures > 0) {
				f.releaseFailures -= 1
				throw new Error('rollback refused')
			}
			f.released.push([...rows])
		},
		alert: (message: string) => f.alerts.push(message),
		report: (observation) => {
			f.observed.push(observation)
		},
		parentCommitted: async (key: string) => {
			f.parentCommittedWhileStatus.push(sidecar.get(key)?.status)
			f.parentCommitted.push(key)
		},
		gasSignal: (active: boolean) => {
			f.gasSignals.push(active)
		},
		memo,
		// `as WithdrawEngineDeps` only relaxes this test fixture's excess-property check for the test-only fields
		// above; it does not change the production WithdrawEngineDeps type.
	} as WithdrawEngineDeps
}

/** Rows of one synthetic batch, distinct per block. */
function rowsAt(block: number): WithdrawBatchRow[] {
	return [
		{ block, idx: 1, to: POOL, amountWei: 3n * 10n ** 17n },
		{ block, idx: 2, to: PROJECT, amountWei: 2n * 10n ** 17n },
	]
}

function recordOf(sidecar: WithdrawIntentSidecar, key: string): WithdrawIntentRecord {
	const record = sidecar.get(key)
	assert.ok(record, 'record exists: ' + key)
	return record
}

test('happy path: accepted, queued, then mined and matching; holds are one write and the record closes', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const memo = newWithdrawEngineMemo()
	const deps = depsFor(f, sidecar, memo)
	const record = await startWithdrawIntent(deps, ROWS)
	assert.equal(record.key, keyOf(ROWS))
	assert.deepEqual(f.offered, [record.key])
	status(f, record.key, 'QUEUED')
	await advanceWithdrawIntents(deps, true)
	assert.deepEqual(f.offered, [record.key], 'queued: no second offer')
	const hash = hashOf(1)
	status(f, record.key, 'MINED', hash)
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).status, 'CLOSED')
	assert.equal(f.holdWrites.length, 1, 'one atomic holds write')
	assert.deepEqual(f.holdWrites[0], withdrawEventKeysOf(ROWS))
	assert.deepEqual(f.offered, [record.key])
})

test('generation invalidated during a status read cannot offer, write holds, or change sidecar status', async () => {
	const sidecar = sidecarAt(newDir())
	const f = newFake()
	const base = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(base, rowsAt(2_240_000))
	let current = true
	const deps: WithdrawEngineDeps = {
		...base,
		isCurrent: () => current,
		status: async () => {
			current = false
			return { kind: 'status', status: 'MINED', epoch: EPOCH, hash: hashOf(77) }
		},
	}
	const report = await advanceWithdrawIntents(deps, true)
	assert.deepEqual(report, { offered: 0, settled: 0, held: 0, returned: 0 })
	assert.deepEqual(f.offered, [record.key], 'no new offer after invalidation')
	assert.deepEqual(f.holdWrites, [], 'no holds are written')
	assert.deepEqual(f.parentCommitted, [], 'no parent commit is reported')
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN', 'sidecar status remains unchanged')
})

/** One signer reply for a key, as the wire carries it: the parser reads it, and a reply the parser refuses is unavailable, as statusClWithdraw reads it. */
function statusFromReply(key: string, result: Record<string, unknown>): WithdrawStatusAnswer {
	const raw = JSON.stringify({ jsonrpc: '2.0', id: 'r1', result: { admissionVersion: CL_WITHDRAW_ADMISSION_VERSION, paymentKey: key, epoch: EPOCH, ...result } })
	try {
		return parseClWithdrawStatus(raw, 'r1', key)
	} catch (e) {
		return { kind: 'unavailable', reason: (e as Error).message }
	}
}

test('a MINED status is booked without a block number: the batch closes with one holds write and no chain read', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	f.statuses.set(record.key, statusFromReply(record.key, { status: 'MINED', hash: hashOf(4) }))
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).status, 'CLOSED')
	assert.equal(f.holdWrites.length, 1, 'one atomic holds write')
	assert.deepEqual(f.holdWrites[0], withdrawEventKeysOf(ROWS))
	assert.deepEqual(f.offered, [record.key], 'a settled batch is not offered again')
})

test('a booked withdraw reports its parent committed once its record is CLOSED, and only once', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	assert.deepEqual(f.parentCommitted, [], 'an open record has no parent committed yet')
	f.statuses.set(record.key, statusFromReply(record.key, { status: 'MINED', hash: hashOf(5) }))
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).status, 'CLOSED')
	assert.deepEqual(f.parentCommitted, [record.key], 'the booked parent is reported with the withdraw lane key')
	assert.deepEqual(f.parentCommittedWhileStatus, ['CLOSED'], 'reported after the record is CLOSED')
	await advanceWithdrawIntents(deps, true)
	assert.deepEqual(f.parentCommitted, [record.key], 'a closed record is not reported again')
})

test('a returned withdraw reports its parent committed once its rows are back and the record is CLOSED', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	f.offers.push({ kind: 'returned', code: -32602, message: 'CL withdraw rows must be strictly ascending', reason: null })
	const record = await startWithdrawIntent(deps, ROWS)
	assert.equal(recordOf(sidecar, record.key).status, 'CLOSED')
	assert.deepEqual(f.parentCommitted, [record.key], 'the returned parent is reported with the withdraw lane key')
	assert.deepEqual(f.parentCommittedWhileStatus, ['CLOSED'], 'reported after the record is CLOSED')
})

test('a return whose rollback fails stays OPEN and reports no parent committed', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	f.releaseFailures = 1
	f.offers.push({ kind: 'returned', code: -32602, message: 'CL withdraw rows must be strictly ascending', reason: null })
	const record = await startWithdrawIntent(deps, ROWS)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN', 'the rollback did not happen: the record is not closed')
	assert.deepEqual(f.parentCommitted, [], 'no parent is reported for a record that is still OPEN')
})

test('an intake refusal reports no parent committed: nothing was queued or signed', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	f.offers.push({ kind: 'refused', code: -32003, message: 'CL withdraw row recipient is outside the reviewed set', reason: 'route' })
	await startWithdrawIntent(deps, ROWS)
	assert.deepEqual(f.parentCommitted, [])
})

test('QUEUE_FULL (waiting) keeps the same key: the next pass offers the same batch again', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const memo = newWithdrawEngineMemo()
	const deps = depsFor(f, sidecar, memo)
	f.offers.push({ kind: 'waiting' })
	const record = await startWithdrawIntent(deps, ROWS)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN')
	assert.equal(recordOf(sidecar, record.key).unknownRun, 0, 'a waiting offer is not an UNKNOWN answer: nothing is counted')
	await advanceWithdrawIntents(deps, true)
	assert.deepEqual(f.offered, [record.key, record.key], 'the same key is offered again')
})

test('a gas-price refusal (-32006) raises the gas standby signal: the record stays OPEN with its key and rows, is not held, and alerts nothing', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	f.offers.push({ kind: 'gas', code: -32006, message: 'gas price above cap' })
	const record = await startWithdrawIntent(deps, ROWS)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN', 'the gas refusal is not a hold')
	assert.equal(recordOf(sidecar, record.key).rows.length, ROWS.length, 'the rows are unchanged')
	assert.equal(recordOf(sidecar, record.key).unknownRun, 0, 'a gas refusal counts nothing')
	assert.deepEqual(f.gasSignals, [true], 'the gas standby signal is raised once')
	assert.deepEqual(f.alerts, [], 'a gas refusal is expected, so it is not an unknown outcome')
	assert.equal(f.holdWrites.length, 0, 'no holds are written')
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered[1], record.key, 'the same key is offered again')
	assert.deepEqual(f.gasSignals, [true], 'an accepted offer does not end the gas standby: only the readiness read ends it')
})

test('an accepted offer never lowers the gas standby signal', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	await startWithdrawIntent(deps, ROWS)
	assert.deepEqual(f.gasSignals, [], 'an accepted offer raises and lowers nothing')
})

test('an ordinary unknown answer (rate limit) does not raise the gas signal', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	f.offers.push({ kind: 'unknown', reason: 'rpc_error code=-32004 rate limited' })
	const record = await startWithdrawIntent(deps, ROWS)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN')
	assert.deepEqual(f.gasSignals, [], 'only a gas refusal raises the signal')
	assert.equal(f.alerts.length, 1, 'an unknown outcome alerts once, as before')
})

test('ACK loss leaves the original key OPEN for observation', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	f.offers.push({ kind: 'unknown', reason: 'transport: reset' })
	const record = await startWithdrawIntent(deps, ROWS)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN')
	await advanceWithdrawIntents(deps, true)
	assert.deepEqual(f.offered, [record.key])
})

test('three UNKNOWN reads cannot authorize another POST', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	assert.equal(f.offered.length, 1)
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
	assert.equal(recordOf(sidecar, record.key).unknownRun, 0, 'no resend is counted')
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN', 'nothing holds the intent')
	assert.equal(recordOf(sidecar, record.key).unknownRun, 0, 'no resend is counted')
	assert.equal(f.holdWrites.length, 0)
	assert.equal(f.alerts.some((a) => a.startsWith('critical: withdraw intent HELD')), false, 'no critical HELD alert')
	assert.equal(f.observed.filter((o) => o.kind === 'unknown').length, 3, 'each UNKNOWN answer is observed')
})

test('UNKNOWN across epochs stays query-only and raises one epoch alert', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
	f.epoch = EPOCH2
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
	assert.equal(f.alerts.filter((a) => a.includes('signer epoch changed')).length, 1, 'one alert for the change')
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN')
	assert.equal(f.alerts.filter((a) => a.includes('signer epoch changed')).length, 1, 'still one alert for the change')
})

test('signer restart does not authorize retry', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	f.epoch = EPOCH2
	status(f, record.key, 'UNKNOWN')
	await advanceWithdrawIntents(deps, true)
	assert.deepEqual(f.offered, [record.key])
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN')
})

test('allowSend false: a pass reads and settles only; no batch is offered, even an UNKNOWN one', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	f.offers.push({ kind: 'unknown', reason: 'transport' })
	const record = await startWithdrawIntent(deps, ROWS)
	await advanceWithdrawIntents(deps, false)
	assert.deepEqual(f.offered, [record.key], 'only the first offer was made')
})

test('UNKNOWN_UNTRUSTED: alert, no resend, the record stays OPEN; the standing condition is alerted once', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	status(f, record.key, 'UNKNOWN_UNTRUSTED')
	await advanceWithdrawIntents(deps, true)
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 1)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN')
	assert.equal(f.alerts.filter((a) => a.includes('UNKNOWN_UNTRUSTED')).length, 1, 'a standing condition is alerted once')
})

test('STUCK waits: no hold, no resend, no critical alert, not counted; the next pass reads it again', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	status(f, record.key, 'STUCK', hashOf(5))
	await advanceWithdrawIntents(deps, true)
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN')
	assert.equal(recordOf(sidecar, record.key).unknownRun, 0)
	assert.equal(f.offered.length, 1, 'no resend while STUCK')
	assert.equal(f.alerts.some((a) => a.startsWith('critical: withdraw intent HELD')), false, 'STUCK is not held')
})

test('a signer status that cannot be read is not a verdict: nothing changes and nothing is offered', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	f.statuses.set(record.key, { kind: 'unavailable', reason: 'status: refused' })
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 1)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN')
})

test('REVERTED: each new revert hash counts once and triggers one resend of the same key; the third distinct revert is resent too', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const memo = newWithdrawEngineMemo()
	const deps = depsFor(f, sidecar, memo)
	const record = await startWithdrawIntent(deps, ROWS)
	status(f, record.key, 'SENT', hashOf(10))
	await advanceWithdrawIntents(deps, true)
	status(f, record.key, 'REVERTED', hashOf(10))
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 2, 'first revert: offered again under the same key')
	// The signer still shows the old reverted record while the new attempt is queued: no second count, no second resend.
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 2)
	status(f, record.key, 'SENT', hashOf(11))
	await advanceWithdrawIntents(deps, true)
	status(f, record.key, 'REVERTED', hashOf(11))
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 3, 'second distinct revert: resend')
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN')
	status(f, record.key, 'SENT', hashOf(12))
	await advanceWithdrawIntents(deps, true)
	status(f, record.key, 'REVERTED', hashOf(12))
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN', 'the third distinct revert holds nothing')
	assert.equal(recordOf(sidecar, record.key).reverts, 3)
	assert.equal(f.offered.length, 4, 'the third distinct revert is resent under the same key')
	assert.equal(f.holdWrites.length, 0)
})

test('REVERTED waits without allowSend and resends once allowed', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	status(f, record.key, 'SENT', hashOf(20))
	await advanceWithdrawIntents(deps, true)
	status(f, record.key, 'REVERTED', hashOf(20))
	await advanceWithdrawIntents(deps, false)
	assert.equal(f.offered.length, 1)
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 2)
})

test('a MINED batch after a revert clears the revert count, so a later revert starts from one again', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const memo = newWithdrawEngineMemo()
	const deps = depsFor(f, sidecar, memo)
	const record = await startWithdrawIntent(deps, ROWS)
	status(f, record.key, 'SENT', hashOf(30))
	await advanceWithdrawIntents(deps, true)
	status(f, record.key, 'REVERTED', hashOf(30))
	await advanceWithdrawIntents(deps, true)
	status(f, record.key, 'SENT', hashOf(31))
	await advanceWithdrawIntents(deps, true)
	status(f, record.key, 'REVERTED', hashOf(31))
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).reverts, 2, 'the count is persisted in the sidecar')
	const hash = hashOf(32)
	status(f, record.key, 'MINED', hash)
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).status, 'CLOSED')
	assert.equal(recordOf(sidecar, record.key).reverts, 0, 'a settled batch ends its revert count')
	assert.equal(recordOf(sidecar, record.key).revertHash, null)
})

test('an element refusal no longer splits: a batch refused with an element reason stays OPEN and waits, with no halves created and no hold', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	f.offers.push({ kind: 'refused', code: -32003, message: 'CL withdraw row recipient is outside the reviewed set', reason: 'route' })
	const record = await startWithdrawIntent(deps, ROWS)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN', 'a refused batch waits; nothing is held')
	assert.equal(sidecar.all().length, 1, 'no halves are created')
	assert.equal(f.holdWrites.length, 0, 'no holds are written')
	await advanceWithdrawIntents(deps, true)
	assert.deepEqual(f.offered, [record.key, record.key], 'the next pass resends the waiting batch under the same key, not a half')
})

test('a single row refused for an element outside the reviewed set stays OPEN, not split', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	f.offers.push({ kind: 'refused', code: -32003, message: 'CL withdraw array element is outside the reviewed set', reason: 'route' })
	const record = await startWithdrawIntent(deps, [ROWS[0]!])
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN', 'a single refused row waits; it is not held')
	assert.equal(sidecar.all().length, 1)
})


test('holds write uncertain: the record stays CONFIRMED, and the next pass writes the holds and closes', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	const hash = hashOf(40)
	status(f, record.key, 'MINED', hash)
	f.holdFailures = 1
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).status, 'CONFIRMED')
	assert.equal(f.holdWrites.length, 0)
	await settleWithdrawHolds(deps)
	assert.equal(recordOf(sidecar, record.key).status, 'CLOSED')
	assert.equal(f.holdWrites.length, 1)
	assert.equal(f.offered.length, 1, 'never offered again while CONFIRMED')
})

test('crash after the holds, before CLOSED: the restart writes CLOSED only, no second holds write', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	for (const k of withdrawEventKeysOf(ROWS)) f.holds.add(k)
	sidecar.setStatus(record.key, 'CONFIRMED')
	await settleConfirmed(deps, recordOf(sidecar, record.key))
	assert.equal(recordOf(sidecar, record.key).status, 'CLOSED')
	assert.equal(f.holdWrites.length, 0)
})

test('legacy HELD reopens for query only', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const held = await startWithdrawIntent(deps, [ROWS[0]!])
	sidecar.setStatus(held.key, 'HELD')
	const reopened = WithdrawIntentSidecar.open(path.join(dir, 'state.json.withdraw-intents.jsonl'), CL_WITHDRAW_CHAIN_ID, VDR)
	const restarted = depsFor(f, reopened, newWithdrawEngineMemo())
	const before = f.offered.length
	await advanceWithdrawIntents(restarted, true)
	assert.equal(f.offered.length, before, 'observation grants no new offer')
	assert.equal(recordOf(reopened, held.key).status, 'OPEN')
})

/** A reopened legacy HELD record whose rows all sit in the held set, with the signer's answer for the original key. */
async function legacyHeldAllInHolds(answer: (f: Fake, key: string) => void) {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const held = await startWithdrawIntent(deps, [ROWS[0]!])
	sidecar.setStatus(held.key, 'HELD')
	for (const k of withdrawEventKeysOf([ROWS[0]!])) f.holds.add(k)
	answer(f, held.key)
	const reopened = WithdrawIntentSidecar.open(path.join(dir, 'state.json.withdraw-intents.jsonl'), CL_WITHDRAW_CHAIN_ID, VDR)
	const restarted = depsFor(f, reopened, newWithdrawEngineMemo())
	const before = f.offered.length
	for (let pass = 0; pass < 3; pass++) await advanceWithdrawIntents(restarted, true)
	return { f, reopened, key: held.key, before }
}

test('rows that all sit in the held set are not proven paid by that fact: an unresolved record stays OPEN, query only, never offered or closed', async () => {
	for (const unresolved of ['UNKNOWN', 'UNKNOWN_UNTRUSTED', 'STUCK'] as const) {
		const { f, reopened, key, before } = await legacyHeldAllInHolds((fake, k) => status(fake, k, unresolved))
		assert.equal(f.offered.length, before, unresolved + ': a held row is not offered')
		assert.equal(recordOf(reopened, key).status, 'OPEN', unresolved + ': and the record does not close as paid')
		assert.equal(f.holdWrites.length, 0, unresolved + ': nothing is written as paid')
	}
})

test('rows in the held set are paid only on a MINED answer for the original key: it closes once and writes no holds again', async () => {
	const { f, reopened, key, before } = await legacyHeldAllInHolds((fake, k) => status(fake, k, 'MINED', hashOf(80)))
	assert.equal(f.offered.length, before, 'a paid row is not offered')
	assert.equal(recordOf(reopened, key).status, 'CLOSED')
	assert.equal(f.holdWrites.length, 0, 'the holds are already there: nothing is written again')
})

test('each UNKNOWN answer is observed once; a throwing observer does not change the pass', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	for (let pass = 0; pass < 5; pass++) await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN')
	assert.equal(recordOf(sidecar, record.key).unknownRun, 0, 'no resend is counted')
	assert.equal(f.observed.filter((o) => o.kind === 'unknown').length, 5, 'each of the five UNKNOWN answers is observed once')
	const throwing: WithdrawEngineDeps = { ...depsFor(f, sidecar, newWithdrawEngineMemo()), report: () => { throw new Error('observer down') } }
	await advanceWithdrawIntents(throwing, true)
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN')
})

test('the observation line is redacted and a throwing log writer changes nothing in the pass', async () => {
	const longKey = '0x' + 'ab'.repeat(32)
	for (const kind of ['unknown', 'reverted', 'stuck', 'refused'] as const) {
		const line = withdrawObservationLine({ key: longKey, kind })
		assert.equal(line, 'withdraw observation kind=' + kind + ' key=0xabababab', 'kind and a short key prefix only')
		assert.ok(!line.includes(longKey), 'the full key is never logged')
	}
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const logged: string[] = []
	let failWrites = false
	const report = (observation: Parameters<NonNullable<WithdrawEngineDeps['report']>>[0]) => {
		if (failWrites) throw new Error('log writer down')
		logged.push(withdrawObservationLine(observation))
	}
	const deps: WithdrawEngineDeps = { ...depsFor(f, sidecar, newWithdrawEngineMemo()), report }
	const record = await startWithdrawIntent(deps, ROWS)
	await advanceWithdrawIntents(deps, true)
	assert.ok(logged.some((l) => l.includes('kind=unknown')), 'an UNKNOWN answer reaches the log writer')
	const offeredBefore = f.offered.length
	const statusBefore = recordOf(sidecar, record.key).status
	failWrites = true
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, offeredBefore, 'a failing log writer grants no offer')
	assert.equal(recordOf(sidecar, record.key).status, statusBefore, 'a failing log writer changes no status')
	assert.equal(recordOf(sidecar, record.key).unknownRun, 0, 'no count is kept from the log')
})

test('an offer that throws is unknown: the record stays OPEN and nothing else changes', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps: WithdrawEngineDeps = { ...depsFor(f, sidecar, newWithdrawEngineMemo()), offer: async () => { throw new Error('boom') } }
	const record = await startWithdrawIntent(deps, ROWS)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN')
	assert.ok(f.alerts.some((a) => a.includes('offer_threw') || a.includes('offer outcome unknown')))
})

// The signer protocol rules for the intent engine. Synthetic values only.

test('STOP and subsequent ordinary UNKNOWN cannot authorize an offer', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	f.statuses.set(record.key, { kind: 'status', status: 'UNKNOWN', epoch: EPOCH, refusal: { code: -32003, reason: 'stop' } })
	for (let pass = 0; pass < 4; pass++) await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN', 'four STOP passes: not held')
	assert.equal(recordOf(sidecar, record.key).unknownRun, 0, 'a STOP refusal is not counted')
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
	assert.equal(sidecar.all().length, 1, 'not split')
	status(f, record.key, 'UNKNOWN')
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).unknownRun, 0, 'no resend is counted')
	assert.equal(f.alerts.filter((a) => a.startsWith('critical')).length, 0)
})

test('an unresolved route refusal is reported without another offer', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	f.statuses.set(record.key, { kind: 'status', status: 'UNKNOWN', epoch: EPOCH, refusal: { code: -32602, reason: 'route' } })
	await advanceWithdrawIntents(deps, true)
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
	assert.ok(f.alerts.some((a) => a.includes('reason=route')), 'the alert names the refusal')
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN', 'still open for reconciliation')
})

test('an unrecognized refusal keeps its reason and never authorizes retry', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	// The signer's reply, through the daemon's real parser: the reason is free text, not one of the four known reasons.
	const raw = JSON.stringify({
		jsonrpc: '2.0',
		id: 'req-1',
		result: { admissionVersion: 'cl-withdraw-v1', paymentKey: record.key, epoch: EPOCH, status: 'UNKNOWN', refusal: { code: -32011, reason: 'send refused by test' } },
	})
	f.statuses.set(record.key, parseClWithdrawStatus(raw, 'req-1', record.key))
	await advanceWithdrawIntents(deps, true)
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
	assert.ok(f.alerts.some((a) => a.includes('reason=other: send refused by test')), 'the alert keeps the signer text')
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN', 'the third UNKNOWN holds nothing')
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
})

test('three reads in a row that cannot be read, for one OPEN key, raise one critical alert; a readable answer ends the streak', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	f.statuses.set(record.key, { kind: 'unavailable', reason: 'status: refused' })
	await advanceWithdrawIntents(deps, true)
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.alerts.filter((a) => a.startsWith('critical: withdraw status unreadable')).length, 0, 'two reads in a row: no alert yet')
	for (let i = 0; i < 3; i++) await advanceWithdrawIntents(deps, true)
	assert.equal(f.alerts.filter((a) => a.startsWith('critical: withdraw status unreadable')).length, 1, 'the third read in a row alerts once, not on each later read')
	assert.equal(f.offered.length, 1, 'nothing is resent while the status cannot be read')
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN')
	f.statuses.set(record.key, { kind: 'status', status: 'QUEUED', epoch: EPOCH })
	await advanceWithdrawIntents(deps, true)
	f.statuses.set(record.key, { kind: 'unavailable', reason: 'status: refused' })
	for (let i = 0; i < 3; i++) await advanceWithdrawIntents(deps, true)
	assert.equal(f.alerts.filter((a) => a.startsWith('critical: withdraw status unreadable')).length, 2, 'a readable answer ends the streak: the next streak alerts again')
})

test('an unreadable-status streak ends when a readable STUCK answer arrives: the memory entry of the key is cleared', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const memo = newWithdrawEngineMemo()
	const deps = depsFor(f, sidecar, memo)
	const record = await startWithdrawIntent(deps, ROWS)
	f.statuses.set(record.key, { kind: 'unavailable', reason: 'status: refused' })
	await advanceWithdrawIntents(deps, true)
	await advanceWithdrawIntents(deps, true)
	assert.equal(memo.statusUnreadable.get(record.key), 2, 'two unreadable reads are counted')
	status(f, record.key, 'STUCK', hashOf(5))
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN', 'STUCK waits, it does not hold')
	assert.equal(memo.statusUnreadable.has(record.key), false, 'a readable answer ends the unreadable streak')
})

test('an unreadable-status streak ends when its key closes: the memory entry of the key is cleared', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const memo = newWithdrawEngineMemo()
	const deps = depsFor(f, sidecar, memo)
	const record = await startWithdrawIntent(deps, ROWS)
	f.statuses.set(record.key, { kind: 'unavailable', reason: 'status: refused' })
	await advanceWithdrawIntents(deps, true)
	await advanceWithdrawIntents(deps, true)
	assert.equal(memo.statusUnreadable.get(record.key), 2, 'two unreadable reads are counted')
	const hash = hashOf(1)
	status(f, record.key, 'MINED', hash)
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).status, 'CLOSED')
	assert.equal(memo.statusUnreadable.has(record.key), false, 'the memory entry of a CLOSED key is cleared')
})

test('QUEUED followed by UNKNOWN is still observation only', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
	status(f, record.key, 'QUEUED')
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).unknownRun, 0, 'QUEUED clears the run')
	status(f, record.key, 'UNKNOWN')
	await advanceWithdrawIntents(deps, true)
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN', 'two UNKNOWN after the clear: not held')
	assert.equal(recordOf(sidecar, record.key).unknownRun, 0, 'no resend is counted')
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN', 'the third after the clear is still observed')
})

test('explicit QUEUE_FULL allows the same key until accepted, then only observation', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	f.offers.push({ kind: 'waiting' }, { kind: 'waiting' }, { kind: 'waiting' }, { kind: 'waiting' })
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	for (let pass = 0; pass < 3; pass++) {
		await advanceWithdrawIntents(deps, true)
		assert.equal(recordOf(sidecar, record.key).unknownRun, 0, 'pass ' + (pass + 1) + ': the waiting resend is given back')
		assert.equal(recordOf(sidecar, record.key).status, 'OPEN')
	}
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).unknownRun, 0, 'acceptance ends the known refusal')
	assert.equal(f.offered.length, 5)
})

test('a refusal without a reason (an older signer) is retried with no count limit; the fifth consecutive one holds nothing; nothing is split', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const noReason = { kind: 'refused' as const, code: -32003, message: 'CL withdraw array element is outside the reviewed set', reason: null }
	for (let i = 0; i < 4; i++) f.offers.push(noReason)
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	for (let pass = 0; pass < 3; pass++) await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN', 'four refusals: still retried')
	assert.equal(recordOf(sidecar, record.key).unknownRun, 0, 'the UNKNOWN answer after each refusal is the same refusal, not counted')
	assert.equal(f.offered.length, 4)
	f.offers.push(noReason)
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN', 'the fifth consecutive refusal holds nothing')
	assert.equal(f.offered.length, 5)
	assert.equal(sidecar.all().length, 1, 'nothing is split: the reason is absent')
	assert.equal(f.alerts.some((a) => a.startsWith('critical: withdraw intent HELD')), false, 'no critical HELD alert')
})

/** Starts one batch whose first offer is refused or rejected as given, and reports the record it leaves, and the records in the sidecar. */
async function intakeWith(outcome: WithdrawOfferOutcome): Promise<{ status: string; records: number }> {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	f.offers.push(outcome)
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	return { status: recordOf(sidecar, record.key).status, records: sidecar.all().length }
}

test('an intake refusal keeps the batch OPEN without splitting: route and policy refusals wait; a key conflict returns it', async () => {
	const element = 'CL withdraw row recipient is outside the reviewed set'
	assert.deepEqual(await intakeWith({ kind: 'refused', code: -32003, message: element, reason: 'route' }), { status: 'OPEN', records: 1 })
	assert.deepEqual(await intakeWith({ kind: 'refused', code: -32003, message: element, reason: 'policy' }), { status: 'OPEN', records: 1 })
	assert.deepEqual(
		await intakeWith({ kind: 'returned', code: -32003, message: 'key conflict', reason: 'key_conflict' }),
		{ status: 'CLOSED', records: 1 },
		'a key conflict returns the batch'
	)
	assert.deepEqual(await intakeWith({ kind: 'refused', code: -32003, message: 'route mismatch', reason: 'route' }), { status: 'OPEN', records: 1 })
})

test('an unknown method keeps the batch OPEN with one alert, and the intake does not resend it', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	f.offers.push({ kind: 'rejected', code: -32601, message: 'method not found' })
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN', 'a rejection holds nothing')
	assert.equal(f.offered.length, 1, 'the intake does not resend')
	assert.equal(f.alerts.filter((a) => a.includes('withdraw offer rejected by the signer') && a.includes('-32601')).length, 1, 'one alert')
	assert.equal(f.alerts.some((a) => a.startsWith('critical: withdraw intent HELD')), false)
})

test('a returned batch releases its rows while the record is still OPEN, then closes with no holds, and is not offered after a restart', async () => {
	const dir = newDir()
	const file = path.join(dir, 'state.json.withdraw-intents.jsonl')
	const sidecar = sidecarAt(dir)
	const f = newFake()
	f.offers.push({ kind: 'returned', code: -32602, message: 'CL withdraw rows must be strictly ascending', reason: null })
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	assert.deepEqual(f.releasedWhileStatus, ['OPEN'], 'the rows are handed back while the record is OPEN')
	assert.deepEqual(f.released, [ROWS])
	assert.equal(recordOf(sidecar, record.key).status, 'CLOSED')
	assert.equal(f.holdWrites.length, 0, 'no holds are written')
	assert.equal(sidecar.unfinished().length, 0, 'nothing stays owed')
	const restarted = depsFor(f, WithdrawIntentSidecar.open(file, CL_WITHDRAW_CHAIN_ID, VDR), newWithdrawEngineMemo())
	await advanceWithdrawIntents(restarted, true)
	assert.equal(f.offered.length, 1, 'a returned record is not offered again after a restart')
	assert.equal(f.released.length, 1)
})

test('a rollback that fails keeps the record OPEN, is alerted once, and does not count as an UNKNOWN answer', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	f.releaseFailures = 5
	for (let i = 0; i < 6; i++) f.offers.push({ kind: 'returned', code: -32602, message: 'rows', reason: null })
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	for (let pass = 1; pass <= 4; pass++) {
		await advanceWithdrawIntents(deps, true)
		const current = recordOf(sidecar, record.key)
		assert.equal(current.status, 'OPEN', 'a failed rollback keeps the record OPEN, pass ' + pass)
		assert.equal(current.unknownRun, 0, 'the UNKNOWN count is given back, pass ' + pass)
	}
	assert.equal(f.alerts.filter((a) => a.includes('could not be returned to the lane')).length, 1, 'one alert for the standing condition')
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).status, 'CLOSED', 'the sixth rollback succeeds and closes the record')
	assert.equal(f.released.length, 1)
	assert.equal(f.offered.length, 1)
})

test('a key conflict after proven non-admission returns the batch; a status request that was refused never does', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	f.offers.push({ kind: 'waiting' })
	const record = await startWithdrawIntent(deps, ROWS)
	f.statuses.set(record.key, { kind: 'status', status: 'UNKNOWN', epoch: EPOCH, refusal: { code: -32003, reason: 'key_conflict' } })
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).status, 'CLOSED')
	assert.equal(f.released.length, 1)

	const other = rowsAt(2_300_000)
	f.offers.push({ kind: 'accepted' })
	const second = await startWithdrawIntent(deps, other)
	f.statuses.set(second.key, { kind: 'unavailable', reason: 'status: refused', category: 'return_rows' })
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, second.key).status, 'OPEN', 'a refused status request is no verdict on the rows')
	assert.equal(f.released.length, 1, 'no rollback for a refused status request')
})

test('after proven non-admission the status reads that return a batch are exactly those the status table classes as rows', async () => {
	const answers: WithdrawStatusAnswer[] = [
		{ kind: 'status', status: 'QUEUED', epoch: EPOCH },
		{ kind: 'status', status: 'SIGNING', epoch: EPOCH },
		{ kind: 'status', status: 'SENT', epoch: EPOCH, hash: hashOf(9) },
		{ kind: 'status', status: 'MINED', epoch: EPOCH, hash: hashOf(9) },
		{ kind: 'status', status: 'REVERTED', epoch: EPOCH, hash: hashOf(9) },
		{ kind: 'status', status: 'STUCK', epoch: EPOCH, hash: hashOf(9) },
		{ kind: 'status', status: 'UNKNOWN_UNTRUSTED', epoch: EPOCH },
		{ kind: 'status', status: 'UNKNOWN', epoch: EPOCH },
		{ kind: 'status', status: 'UNKNOWN', epoch: EPOCH, refusal: { code: -32003, reason: 'stop' } },
		{ kind: 'status', status: 'UNKNOWN', epoch: EPOCH, refusal: { code: -32003, reason: 'route' } },
		{ kind: 'status', status: 'UNKNOWN', epoch: EPOCH, refusal: { code: -32003, reason: 'key_conflict' } },
		{ kind: 'status', status: 'UNKNOWN', epoch: EPOCH, refusal: { code: -32003, reason: 'other', detail: 'format' } },
	]
	for (const answer of answers) {
		const sidecar = sidecarAt(newDir())
		const f = newFake()
		const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
		f.offers.push({ kind: 'waiting' })
		const record = await startWithdrawIntent(deps, ROWS)
		f.statuses.set(record.key, answer)
		await advanceWithdrawIntents(deps, true)
		assert.equal(f.released.length === 1, classifyWithdrawStatusAnswer(answer) === 'return_rows', JSON.stringify(answer))
	}
})

test('return alerts follow the stated rate: the first three, then every fifteenth; an accepted offer starts the count again', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const isReturnAlert = (a: string) => a.startsWith('withdraw batch returned by the signer')
	const alertedAt: number[] = []
	for (let i = 1; i <= 18; i++) {
		f.offers.push({ kind: 'returned', code: -32602, message: 'rows', reason: null })
		const before = f.alerts.filter(isReturnAlert).length
		await startWithdrawIntent(deps, rowsAt(2_400_000 + i))
		if (f.alerts.filter(isReturnAlert).length > before) alertedAt.push(i)
	}
	assert.deepEqual(alertedAt, [1, 2, 3, 18])
	const last = f.alerts.filter(isReturnAlert).at(-1) ?? ''
	assert.ok(last.includes('returned 18 times in a row'))
	assert.ok(last.includes('total_wei=') && last.includes('rows=2'))
	assert.ok(!last.includes(POOL) && !last.includes(PROJECT), 'no recipient address in the alert')

	f.offers.push({ kind: 'accepted' })
	await startWithdrawIntent(deps, rowsAt(2_500_000))
	f.offers.push({ kind: 'returned', code: -32602, message: 'rows', reason: null })
	await startWithdrawIntent(deps, rowsAt(2_500_001))
	assert.ok((f.alerts.filter(isReturnAlert).at(-1) ?? '').includes('returned 1 times in a row'), 'an accepted offer resets the count')
})

test('a return releases only its own rows and clears only its own memory', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const memo = newWithdrawEngineMemo()
	const deps = depsFor(f, sidecar, memo)
	f.offers.push({ kind: 'refused', code: -32003, message: 'policy', reason: null })
	const first = await startWithdrawIntent(deps, ROWS)
	assert.equal(memo.noReasonRefusals.get(first.key), 1)
	f.offers.push({ kind: 'returned', code: -32602, message: 'rows', reason: null })
	const other = rowsAt(2_600_000)
	await startWithdrawIntent(deps, other)
	assert.deepEqual(f.released, [other], 'only the returned batch is handed back')
	assert.equal(memo.noReasonRefusals.get(first.key), 1, 'the other record keeps its refusal count')
	assert.equal(recordOf(sidecar, first.key).status, 'OPEN')
})

test('an unknown method and the unlisted refusals keep the batch OPEN; nothing is held', async () => {
	assert.deepEqual(await intakeWith({ kind: 'rejected', code: -32601, message: 'method not found' }), { status: 'OPEN', records: 1 })
	assert.deepEqual(await intakeWith({ kind: 'rejected', code: -32003, message: 'line' }), { status: 'OPEN', records: 1 })
	assert.deepEqual(await intakeWith({ kind: 'rejected', code: -32003, message: 'unlisted text' }), { status: 'OPEN', records: 1 })
})

test('failure counts survive restarts without carrying a send permit', async () => {
	const dir = newDir()
	const file = path.join(dir, 'state.json.withdraw-intents.jsonl')
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	status(f, record.key, 'REVERTED', hashOf(50))
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
	const second = depsFor(f, WithdrawIntentSidecar.open(file, CL_WITHDRAW_CHAIN_ID, VDR), newWithdrawEngineMemo())
	status(f, record.key, 'REVERTED', hashOf(51))
	await advanceWithdrawIntents(second, true)
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
	assert.equal(recordOf(second.sidecar, record.key).reverts, 2)
	const third = depsFor(f, WithdrawIntentSidecar.open(file, CL_WITHDRAW_CHAIN_ID, VDR), newWithdrawEngineMemo())
	status(f, record.key, 'REVERTED', hashOf(52))
	await advanceWithdrawIntents(third, true)
	assert.equal(recordOf(third.sidecar, record.key).status, 'OPEN', 'restart two: still unresolved')
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
	assert.equal(recordOf(third.sidecar, record.key).reverts, 3)
})

test('restart does not convert a deferred revert to a send permit', async () => {
	const dir = newDir()
	const file = path.join(dir, 'state.json.withdraw-intents.jsonl')
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	status(f, record.key, 'SENT', hashOf(60))
	await advanceWithdrawIntents(deps, true)
	status(f, record.key, 'REVERTED', hashOf(60))
	await advanceWithdrawIntents(deps, false)
	assert.equal(f.offered.length, 1, 'counted, not resent without allowSend')
	const restarted = depsFor(f, WithdrawIntentSidecar.open(file, CL_WITHDRAW_CHAIN_ID, VDR), newWithdrawEngineMemo())
	await advanceWithdrawIntents(restarted, true)
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
	assert.equal(recordOf(restarted.sidecar, record.key).reverts, 1, 'the same hash is not counted again')
})

test('three UNKNOWN reads across two restarts stay query only', async () => {
	const dir = newDir()
	const file = path.join(dir, 'state.json.withdraw-intents.jsonl')
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
	const second = depsFor(f, WithdrawIntentSidecar.open(file, CL_WITHDRAW_CHAIN_ID, VDR), newWithdrawEngineMemo())
	assert.equal(recordOf(second.sidecar, record.key).unknownRun, 0, 'no resend is counted')
	await advanceWithdrawIntents(second, true)
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
	const third = depsFor(f, WithdrawIntentSidecar.open(file, CL_WITHDRAW_CHAIN_ID, VDR), newWithdrawEngineMemo())
	await advanceWithdrawIntents(third, true)
	assert.equal(recordOf(third.sidecar, record.key).status, 'OPEN', 'restart two: the third UNKNOWN holds nothing')
	assert.equal(f.offered.length, 1, 'observation grants no new offer')
})

test('current SENT hash and epoch are required even if the last failure changed', async () => {
	const f = newFake()
	const deps = depsFor(f, sidecarAt(newDir()), newWithdrawEngineMemo())
	const { key } = await startWithdrawIntent(deps, ROWS)
	const proof = (hash: string) => proofToStatus({ kind: 'proof', proof: {
		status: 'UNKNOWN', epoch: f.epoch, failures: [hash], cancelledFailures: [], gasLimitRefusal: null,
	} })
	f.statuses.set(key, proof(hashOf(11)))
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 1)
	status(f, key, 'SENT', hashOf(12))
	await advanceWithdrawIntents(deps, true)
	f.statuses.set(key, proof(hashOf(10)))
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 1)
	f.epoch = EPOCH2
	f.statuses.set(key, proof(hashOf(12)))
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 1)
	assert.equal(deps.sidecar.get(key)?.status, 'OPEN')
})

test('a status-only conflict after acceptance cannot return a batch for regrouping', async () => {
	const f = newFake()
	const deps = depsFor(f, sidecarAt(newDir()), newWithdrawEngineMemo())
	const { key } = await startWithdrawIntent(deps, ROWS)
	f.statuses.set(key, { kind: 'status', status: 'UNKNOWN', epoch: EPOCH, refusal: { code: -32003, reason: 'key_conflict' } })
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.released.length, 0)
	assert.equal(deps.sidecar.get(key)?.status, 'OPEN')
})

test('one paid row or overlapping event prevents a changed batch before append; compact and restart retain the boundary', async () => {
	const dir = newDir()
	const f = newFake()
	const sidecar = sidecarAt(dir)
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const paid = await startWithdrawIntent(deps, [ROWS[0]!])
	status(f, paid.key, 'MINED', hashOf(22))
	await advanceWithdrawIntents(deps, true)
	const open = await startWithdrawIntent(deps, ROWS.slice(1))
	assert.equal(sidecar.compact(record => record.key === paid.key), 1)
	const restarted = WithdrawIntentSidecar.open(path.join(dir, 'state.json.withdraw-intents.jsonl'), CL_WITHDRAW_CHAIN_ID, VDR)
	const next = depsFor(f, restarted, newWithdrawEngineMemo())
	await assert.rejects(startWithdrawIntent(next, ROWS), /ALREADY_PAID/)
	await assert.rejects(startWithdrawIntent(next, [{ ...ROWS[1]!, amountWei: 1n }]), /ALREADY_OWNED/)
	assert.deepEqual(restarted.get(open.key)?.first, open.first)
	assert.ok(open.first?.fingerprint)
	assert.throws(() => restarted.assertOffer(open, 'different-array'), /UNPROVEN/)
	assert.throws(() => restarted.assertOffer({ ...open, rows: [ROWS[0]!] }, 'test-cl'), /UNPROVEN/)
	assert.equal(f.offered.length, 2)
	assert.equal(restarted.count(), 1)
})

test('partial holds keep the unpaid obligation and revoke an otherwise allowed retry', async () => {
	const f = newFake()
	f.offers.push({ kind: 'waiting' })
	const deps = depsFor(f, sidecarAt(newDir()), newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	f.holds.add(withdrawEventKeysOf(ROWS)[0]!)
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 1)
	assert.equal(deps.sidecar.get(record.key)?.status, 'OPEN')
	assert.equal(f.released.length, 0)
})

test('legacy OPEN without a first request can be queried but cannot be offered', async () => {
	const f = newFake()
	const deps = depsFor(f, sidecarAt(newDir()), newWithdrawEngineMemo())
	const record = deps.sidecar.appendOpen(ROWS)
	deps.memo.notAdmitted.add(record.key)
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 0)
	status(f, record.key, 'MINED', hashOf(91))
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.holdWrites.length, 1)
})

test('foreign append or same-size replacement stops first send before a new record leaves', async () => {
	for (const replace of [false, true]) {
		const dir = newDir()
		const f = newFake()
		const sidecar = sidecarAt(dir)
		const file = path.join(dir, 'state.json.withdraw-intents.jsonl')
		if (replace) {
			writeFileSync(file + '.other', readFileSync(file))
			renameSync(file + '.other', file)
		} else appendFileSync(file, 'torn')
		await assert.rejects(startWithdrawIntent(depsFor(f, sidecar, newWithdrawEngineMemo()), ROWS), /LOG_IDENTITY/)
		assert.ok(sidecar.unavailable)
		assert.equal(f.offered.length, 0)
	}
})

test('uncertain tail is preserved on reopen; no new first offer can leave', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const file = path.join(dir, 'state.json.withdraw-intents.jsonl')
	sidecar.appendOpen(ROWS, 'test-cl')
	appendFileSync(file, 'torn')
	const before = readFileSync(file)
	const reopened = WithdrawIntentSidecar.open(file, CL_WITHDRAW_CHAIN_ID, VDR)
	assert.match(reopened.loadFailed ?? '', /uncertain tail/)
	const f = newFake()
	await assert.rejects(startWithdrawIntent(depsFor(f, reopened, newWithdrawEngineMemo()), rowsAt(2_300_000)), /UNUSABLE/)
	assert.deepEqual(readFileSync(file), before)
	assert.equal(f.offered.length, 0)
})

test('a STOP refusal on an UNKNOWN read is observation only: nothing is offered, counted, held or split', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	f.statuses.set(record.key, { kind: 'status', status: 'UNKNOWN', epoch: EPOCH, refusal: { code: -32003, reason: 'stop' } })
	for (let pass = 0; pass < 4; pass++) await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).status, 'OPEN', 'four STOP passes: not held')
	assert.equal(recordOf(sidecar, record.key).unknownRun, 0, 'a STOP refusal is not counted')
	assert.equal(f.offered.length, 1, 'only the first offer: no pass authorizes another')
	assert.equal(sidecar.all().length, 1, 'not split')
	status(f, record.key, 'UNKNOWN')
	await advanceWithdrawIntents(deps, true)
	assert.equal(f.offered.length, 1, 'STOP lifted: an ordinary UNKNOWN still authorizes nothing')
	assert.equal(recordOf(sidecar, record.key).unknownRun, 0)
	assert.equal(f.alerts.filter((a) => a.startsWith('critical')).length, 0)
})

test('a status other than UNKNOWN clears an UNKNOWN run left by an older sidecar, and offers nothing', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	sidecar.setStatus(record.key, 'OPEN', { unknownRun: 2 })
	assert.equal(recordOf(sidecar, record.key).unknownRun, 2, 'the older line carries a run')
	status(f, record.key, 'QUEUED')
	await advanceWithdrawIntents(deps, true)
	assert.equal(recordOf(sidecar, record.key).unknownRun, 0, 'QUEUED clears the run')
	assert.equal(f.offered.length, 1, 'clearing grants no offer')
})

test('one judgement reads the holds once: a snapshot serves every row, and each pass reads it again', async () => {
	const dir = newDir()
	const sidecar = sidecarAt(dir)
	const f = newFake()
	let reads = 0
	const deps: WithdrawEngineDeps = { ...depsFor(f, sidecar, newWithdrawEngineMemo()), holdsSnapshot: () => { reads += 1; return f.holds } }
	const record = await startWithdrawIntent(deps, ROWS)
	assert.equal(reads, 2, 'three rows: one read before the record is appended, one before the offer; the per-row form would read six times')
	status(f, record.key, 'QUEUED')
	await advanceWithdrawIntents(deps, true)
	assert.equal(reads, 3, 'one read for the whole record in the pass, not one per row')
	await advanceWithdrawIntents(deps, true)
	assert.equal(reads, 4, 'the next pass reads again, after the awaits')
	f.holds.add(withdrawEventKeysOf(ROWS)[0])
	await advanceWithdrawIntents(deps, true)
	assert.equal(reads, 5)
	assert.equal(f.offered.length, 1, 'partial holds: query only, never a replay')
})

test('unresolved is not paid: held, partial, UNKNOWN and REVERTED states write no holds and never close; only MINED pays, once', async () => {
	const dir = newDir()
	const file = path.join(dir, 'state.json.withdraw-intents.jsonl')
	const sidecar = sidecarAt(dir)
	const f = newFake()
	const deps = depsFor(f, sidecar, newWithdrawEngineMemo())
	const record = await startWithdrawIntent(deps, ROWS)
	sidecar.setStatus(record.key, 'HELD')
	let current = depsFor(f, WithdrawIntentSidecar.open(file, CL_WITHDRAW_CHAIN_ID, VDR), newWithdrawEngineMemo())
	const keys = withdrawEventKeysOf(ROWS)
	const states: Array<() => void> = [
		() => status(f, record.key, 'UNKNOWN'),
		() => f.holds.add(keys[0]!),
		() => { f.holds.delete(keys[0]!); status(f, record.key, 'REVERTED', hashOf(70)) },
		() => status(f, record.key, 'UNKNOWN_UNTRUSTED'),
		() => status(f, record.key, 'STUCK'),
	]
	for (const setState of states) {
		setState()
		for (let pass = 0; pass < 2; pass++) await advanceWithdrawIntents(current, true)
		current = depsFor(f, WithdrawIntentSidecar.open(file, CL_WITHDRAW_CHAIN_ID, VDR), newWithdrawEngineMemo())
		assert.equal(f.holdWrites.length, 0, 'an unresolved state is never written as paid')
		assert.equal(recordOf(current.sidecar, record.key).status, 'OPEN', 'and the record never closes')
		assert.equal(f.offered.length, 1, 'and nothing is offered again')
	}
	assert.equal(f.holds.size, 0, 'no row of the batch is held')
	status(f, record.key, 'MINED', hashOf(71))
	await advanceWithdrawIntents(current, true)
	assert.equal(f.holdWrites.length, 1, 'MINED writes the holds once')
	assert.deepEqual(f.holdWrites[0], keys)
	assert.equal(recordOf(current.sidecar, record.key).status, 'CLOSED')
})
