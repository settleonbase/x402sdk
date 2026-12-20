/**
 * Tests for the pure wiring helpers (clBlockWiring.ts) and source guards on the reporter wiring that uses them. The planner
 * is the real one; the judgements and beneficiaries are synthetic. No file, chain or network access.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createOfferBook, excludedFromLedger, withdrawStatusForSender } from './clBlockWiring.js'
import { planBlockBatches, type BlockBatchDeps, type BlockBatchInput, type BlockWithdrawalInput, type RowJudgement } from './clBlockBatches.js'
import { withdrawalEventKeyFor } from './clRewardBill.js'
import type { WithdrawStatusAnswer } from './clWithdrawEngine.js'
import type { DualCursorState } from './vdrDualCursor.js'

const VDR = '0x' + '11'.repeat(20)
const POOL = '0x' + '22'.repeat(20)
const PROJ = '0x' + '33'.repeat(20)
const BLOCK = 5000
const MILLI = '1000000'

function wd(index: number): BlockWithdrawalInput {
	return { index, validatorIndex: 1000 + index, address: VDR, amount: MILLI }
}

function stateWithHolds(holds: { frozen?: string[]; held?: string[] } | undefined): Pick<DualCursorState, 'metrics'> {
	const metrics = holds === undefined ? {} : { explicitHolds: { version: 1, frozen: holds.frozen ?? [], held: holds.held ?? [] } }
	return { metrics } as unknown as Pick<DualCursorState, 'metrics'>
}

function planDeps(excluded: (eventKey: string) => boolean): BlockBatchDeps {
	return {
		vdr: VDR,
		keyArray: 'synthetic-key-array',
		chainId: 224422,
		poolAddress: POOL,
		projectWalletAddress: PROJ,
		judge: async (rows) => rows.map((): RowJudgement => ({ kind: 'withdraw', lane: 'pool' })),
		beneficiaries: async (ids) => ids.map(() => '0x' + '44'.repeat(20)),
		excluded,
	}
}

async function plannedWithdrawIndexes(block: BlockBatchInput, excluded: (eventKey: string) => boolean) {
	const out = await planBlockBatches(block, planDeps(excluded))
	const indexes = out.batches.flatMap((b) => ('rows' in b ? b.rows.map((r) => r.idx) : []))
	return { indexes: indexes.sort((a, b) => a - b), excluded: out.counts.excluded }
}

const block: BlockBatchInput = { number: BLOCK, withdrawals: [wd(0), wd(1), wd(2)] }

test('the exclusion lookup drops the frozen and the held row of one block and keeps the third', async () => {
	const frozenKey = withdrawalEventKeyFor(BLOCK, 0)
	const heldKey = withdrawalEventKeyFor(BLOCK, 1).toUpperCase().replace('0X', '0x')
	const lookup = excludedFromLedger(stateWithHolds({ frozen: [frozenKey], held: [heldKey] }))
	const result = await plannedWithdrawIndexes(block, lookup)
	assert.deepEqual(result.indexes, [2])
	assert.equal(result.excluded, 2)
})

test('with no explicit holds, or without the holds field, all three rows are planned', async () => {
	for (const state of [stateWithHolds(undefined), { metrics: {} } as unknown as Pick<DualCursorState, 'metrics'>]) {
		const result = await plannedWithdrawIndexes(block, excludedFromLedger(state))
		assert.deepEqual(result.indexes, [0, 1, 2])
		assert.equal(result.excluded, 0)
	}
})

test('the exclusion lookup is a snapshot: a later change to the state does not change its answers', () => {
	const state = stateWithHolds({ frozen: [withdrawalEventKeyFor(BLOCK, 0)] })
	const lookup = excludedFromLedger(state)
	const later = withdrawalEventKeyFor(BLOCK, 2)
	;(state.metrics as { explicitHolds?: { version: number; frozen: string[]; held: string[] } }).explicitHolds = {
		version: 1,
		frozen: [],
		held: [later],
	}
	assert.equal(lookup(withdrawalEventKeyFor(BLOCK, 0)), true)
	assert.equal(lookup(later), false)
})

test('a proof status passes through only for the signer verdicts that the sender waits on', () => {
	for (const status of ['QUEUED', 'SIGNING', 'SENT', 'MINED', 'STUCK', 'REVERTED'] as const) {
		assert.equal(withdrawStatusForSender({ kind: 'status', status, epoch: 'e' }), status)
	}
})

test('an UNKNOWN without a refusal is UNKNOWN, and with a refusal it is UNAVAILABLE', () => {
	assert.equal(withdrawStatusForSender({ kind: 'status', status: 'UNKNOWN', epoch: 'e' }), 'UNKNOWN')
	assert.equal(
		withdrawStatusForSender({ kind: 'status', status: 'UNKNOWN', epoch: 'e', refusal: 'ROUTE' } as unknown as WithdrawStatusAnswer & { kind: 'status' }),
		'UNAVAILABLE'
	)
})

test('an untrusted verdict and a value outside the table are UNAVAILABLE', () => {
	assert.equal(withdrawStatusForSender({ kind: 'status', status: 'UNKNOWN_UNTRUSTED', epoch: 'e' }), 'UNAVAILABLE')
	assert.equal(withdrawStatusForSender({ kind: 'status', status: 'SOMETHING_ELSE' as 'SENT', epoch: 'e' }), 'UNAVAILABLE')
})

test('an unavailable answer is UNAVAILABLE', () => {
	assert.equal(withdrawStatusForSender({ kind: 'unavailable', reason: 'socket reset' }), 'UNAVAILABLE')
})

test('the offer book returns what was remembered and forgets a key on request', () => {
	const book = createOfferBook<{ n: number }>(4)
	const value = { n: 1 }
	book.remember('a', value)
	assert.equal(book.get('a'), value)
	assert.equal(book.size, 1)
	book.forget('a')
	assert.equal(book.get('a'), undefined)
	assert.equal(book.size, 0)
})

test('remembering a key again keeps the first object', () => {
	const book = createOfferBook<{ n: number }>(4)
	const first = { n: 1 }
	book.remember('a', first)
	book.remember('a', { n: 2 })
	assert.equal(book.get('a'), first)
	assert.equal(book.size, 1)
})

test('a full offer book drops its oldest entry first', () => {
	const book = createOfferBook<number>(2)
	book.remember('a', 1)
	book.remember('b', 2)
	book.remember('c', 3)
	assert.equal(book.size, 2)
	assert.equal(book.get('a'), undefined)
	assert.equal(book.get('b'), 2)
	assert.equal(book.get('c'), 3)
})

test('an offer book with a capacity that is not a positive safe integer throws', () => {
	for (const cap of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
		assert.throws(() => createOfferBook<number>(cap), /CL_BLOCK_WIRING_OPTION/)
	}
})

const REPORTER = readFileSync(path.join(__dirname, 'validatorClRewardPayoutReporter.ts'), 'utf8')

const PORTS = readFileSync(path.join(__dirname, 'clBlockPorts.ts'), 'utf8')

function bodyIn(source: string, header: string): string {
	const start = source.indexOf(header)
	assert.ok(start >= 0, `${header} is in the source`)
	return source.slice(start, source.indexOf('\n}\n', start))
}

function bodyOf(header: string): string {
	const start = REPORTER.indexOf(header)
	assert.ok(start >= 0, `${header} is in the reporter`)
	return REPORTER.slice(start, REPORTER.indexOf('\n}\n', start))
}

test('the planner receives the exclusion lookup from the start-time snapshot, and only there', () => {
	// Moved: clLinesPlan is now a thin wrapper in the reporter; the planning body lives in clBlockPorts.ts.
	const plan = bodyOf('function clLinesPlan(')
	assert.equal(plan.split('excluded:').length - 1, 1, 'excluded appears once in clLinesPlan')
	assert.match(plan, /excluded: \(eventKey\) => clLinesExcluded\(eventKey\)/)
	const start = bodyOf('function startClBlockLines(')
	assert.match(start, /clLinesExcluded = excludedFromLedger\(peekLatestState\(\)\)/)
	assert.match(start, /old paid marks loaded n=\$\{explicitHoldSets\(peekLatestState\(\)\)\.all\.size\}/)
})

test('the reporter imports no status method from the signer client', () => {
	assert.doesNotMatch(REPORTER, /\bstatusClWithdraw\b/)
})

test('the withdraw status of the sender reads the proof, reports its events and maps the status', () => {
	// Moved: the send ports live in clBlockPorts.ts.
	const body = bodyIn(PORTS, '		withdrawStatus: async (key) =>')
	assert.match(body, /readClWithdrawProof\(/)
	assert.match(body, /withdrawProofEvents\(/)
	assert.match(body, /proofToStatus\(/)
	assert.match(body, /withdrawStatusForSender\(/)
})

test('the failure probe of a settlement or a withdraw ticket reads its original from the offer book in the new mode', () => {
	const probe = bodyOf('function probeBodyOf(')
	assert.match(probe, /clBlockLinesMode/)
	assert.match(probe, /clLinesSettlementBook\.get\(/)
	assert.match(probe, /clLinesWithdrawBook\.get\(/)
	const io = bodyOf('function signerProbeIo(')
	assert.match(io, /clBlockLinesMode/)
	assert.match(io, /clLinesSettlementBook\.get\(/)
})

test('the wiring module has no synchronous file call, no timer, no environment read, and does not import the reporter', () => {
	const text = readFileSync(path.join(__dirname, 'clBlockWiring.ts'), 'utf8')
	assert.equal(text.split('Sync' + '(').length - 1, 0)
	assert.equal(/setTimeout|setInterval|process\.env|validatorClRewardPayoutReporter/.test(text), false)
})

test('the reporter start runs the per-block lines and no longer starts the three worker loops', () => {
	const body = bodyOf('export function startValidatorClRewardPayoutReporter(')
	assert.match(body, /startClBlockLines\(\)/)
	assert.doesNotMatch(body, /runWorkerStep\(/)
	assert.doesNotMatch(body, /scheduleWorker\(/)
})

test('an immediate flush request returns first in the per-block mode, before it arms a timer', () => {
	const body = bodyOf('function requestImmediateFlush(')
	assert.match(body, /\{\n\t\/\/[^\n]*\n\tif \(clBlockLinesMode\) return\n/)
	assert.ok(body.indexOf('if (clBlockLinesMode) return') < body.indexOf('immediateFlushTimer = setTimeout('))
	assert.equal(body.split('clBlockLinesMode').length - 1, 1)
})

test('the signer standby entry flushes the light state in the per-block mode and writes positions otherwise', () => {
	const body = bodyOf('function wireSignerFaultStandby(')
	const line = body.split('\n').find((l) => l.includes('enterStandby:'))
	assert.ok(line !== undefined, 'enterStandby line present')
	assert.match(line, /clBlockLinesRef\?\.flush\(\)/)
	assert.match(line, /writePositionsOnSignerStandbyEntry\(\)/)
	assert.ok(line.indexOf('clBlockLinesRef?.flush()') < line.indexOf('writePositionsOnSignerStandbyEntry()'))
})

test('the stop path stops the per-block lines before it waits for the running reporter jobs', () => {
	const body = bodyOf('export async function stopValidatorClRewardPayoutReporter(')
	const stop = body.indexOf('clBlockLinesRef?.stop()')
	const catchupStop = body.indexOf('clCatchupLineRef?.stop()')
	const wait = body.indexOf('while (activeReporterJobs.size > 0)')
	assert.ok(stop >= 0 && catchupStop >= 0 && wait >= 0, 'both line stops and the wait present')
	assert.ok(stop < wait && catchupStop < wait, 'both lines are told to stop before the reporter waits for jobs')
})

test('the per-block lines pause on stop, an uncertain state write, a closed payment lane or a signer fault standby', () => {
	const body = bodyOf('function clLinesPausedBy(')
	for (const part of ['reporterStopping', 'stateWriteUncertain', '!paymentLaneOpen(peekLatestState())', 'signerFaultPauseNow()']) {
		assert.ok(body.includes(part), `${part} is a pause condition`)
	}
})

test('a settlement is remembered in its original form before the payment is sent', () => {
	// Moved: the book entry is made by the main thread's permit (reporter), and the send waits for that permit (clBlockPorts).
	const permit = bodyOf('		permitSettlement: async (payment) =>')
	assert.ok(permit.indexOf('clLinesSettlementBook.remember(') >= 0, 'remember present in permitSettlement')
	const settle = bodyIn(PORTS, 'sendSettlement: async')
	const awaited = settle.indexOf('await host.permitSettlement(')
	assert.ok(awaited >= 0, 'the send awaits the permit')
	assert.ok(awaited < settle.indexOf('sendClJobPayment('))
})

test('a withdraw is remembered before the offer is made, and waiting, gas and refused outcomes mark it not admitted', () => {
	const permit = bodyOf('		permitWithdraw: async (key, rows) =>')
	assert.ok(permit.indexOf('clLinesWithdrawBook.remember(') >= 0, 'remember present in permitWithdraw')
	const offer = bodyIn(PORTS, 'offerWithdraw: async')
	const awaited = offer.indexOf('await host.permitWithdraw(')
	assert.ok(awaited >= 0, 'the offer awaits the permit')
	assert.ok(awaited < offer.indexOf('offerClWithdraw('))
	const done = bodyOf('		offerDone: async (done) =>')
	assert.ok(done.includes('withdrawMemo.notAdmitted.add('))
})
