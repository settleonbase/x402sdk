import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Interface, keccak256 } from 'ethers'

// FIX-A PA2b: S3 cancel-unproven entries are released only from locally persisted evidence (no provider call).

const iface = new Interface(['function settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])'])
const contract = '0x' + '12'.repeat(20)
const from = '0x' + '13'.repeat(20)
const line = 'cl-unified'
const chainId = 224422
const hashA = '0x' + 'aa'.repeat(32)
const hashCancel = '0x' + 'cc'.repeat(32)
const ALLOWED_PROVIDER_METHODS = new Set(['getTransactionReceipt', 'getBlock'])
const guardedData = iface.encodeFunctionData('settleNodeRewardsGuarded', [[1n], [1n], [keccak256('0x01')], ['0x' + '16'.repeat(20)]])

type Setup = {
	status: string
	clHandoffComplete?: boolean
	feeWei?: string
	withReservation?: boolean
	withCancel?: boolean
	mined?: boolean
}

async function build(setup: Setup) {
	const { TxManager } = await import('../src/txManager')
	const { ClLineGate } = await import('../src/clLineGate')
	const { Keyring } = await import('../src/keyring')
	const { AuditLog } = await import('../src/audit')
	const dir = mkdtempSync(join(tmpdir(), 'cl-s3-local-'))
	const txm = new TxManager({ [chainId]: { rpcUrls: ['http://127.0.0.1:1'] } }, new Keyring(), new AuditLog(join(dir, 'audit')), { send() {} }, join(dir, 'journal'), 1)
	const gate = new ClLineGate()
	txm.setClLineGate(gate)
	// Count every provider touch; the S3 local path must leave all of these at zero.
	const provider = (txm as unknown as { chains: Map<number, { provider: Record<string, unknown> }> }).chains.get(chainId)!.provider
	const providerCalls: string[] = []
	for (const name of ['getTransactionReceipt', 'getBlock', 'getTransaction', 'send', 'call', 'estimateGas', 'getTransactionCount', 'broadcastTransaction', 'getBalance']) {
		provider[name] = async () => {
			providerCalls.push(name)
			throw new Error(`provider ${name} must not be called`)
		}
	}
	const saves: string[] = []
	const internals = txm as unknown as Record<string, any>
	const realSave = internals.save.bind(txm)
	internals.save = (rec: { status: string }, notify?: boolean) => {
		saves.push(rec.status)
		return realSave(rec, notify)
	}
	const handoffCalls: string[] = []
	internals.clAdmission = {
		recordParentRetryableFailure: () => { handoffCalls.push('parentRetryable') },
		recordChildCancelled: () => { handoffCalls.push('childCancelled') },
	}
	internals.signedClCancellation = () => ({})
	const id = 'rec-1'
	const nonce = 7
	const rec: Record<string, unknown> = {
		id,
		client: 'c',
		array: 'a',
		chainId,
		from,
		to: contract,
		data: setup.withReservation === false ? '0x' : guardedData,
		value: '0',
		nonce,
		gasLimit: '100000',
		type: 2,
		hash: hashA,
		hashes: [hashA],
		raw: '0x',
		status: setup.status,
		resends: 0,
		createdAt: '2026-12-17T00:00:00.000Z',
		updatedAt: '2026-12-17T00:00:00.000Z',
		lastSentAt: 0,
		clHandoffComplete: setup.clHandoffComplete,
		feeWei: setup.feeWei,
		...(setup.withReservation === false ? {} : { clReservation: { client: 'c', paymentKey: 'pk', fingerprint: 'fp' } }),
		...(setup.withCancel ? { cancel: { hash: hashCancel, raw: '0x', createdAt: '2026-12-17T00:00:00.000Z', lastSentAt: 0, gasLimit: '21000', type: 2 } } : {}),
	}
	if (setup.mined) {
		rec.blockNumber = 10
	}
	internals.records.set(id, rec)
	gate.openCancelUnproven({ line, recordId: id, identity: `${from.toLowerCase()}:${nonce}`, now: 0 })
	return { txm, gate, internals, providerCalls, saves, handoffCalls, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

async function tick(ctx: { txm: any }, now: number) {
	await (ctx.txm as unknown as { runClLineRechecks(now: number): Promise<void> }).runClLineRechecks(now)
}

function holds(gate: { views(line: string): readonly { reason: string }[] }): number {
	return gate.views(line).filter((view) => view.reason === 'S3_CANCEL_UNPROVEN').length
}

test('positive: leftover S3 after a completed handoff is released by the next tick, with no provider call', async () => {
	const ctx = await build({ status: 'mined', clHandoffComplete: true })
	try {
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 0)
		assert.deepEqual(ctx.providerCalls, [])
	} finally { ctx.cleanup() }
})

test('positive: cancelled record with recorded fee replays the cancelled handoff locally and releases', async () => {
	const ctx = await build({ status: 'cancelled', clHandoffComplete: false, feeWei: '42', withCancel: true })
	try {
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 0)
		assert.deepEqual(ctx.handoffCalls, ['parentRetryable'])
		assert.deepEqual(ctx.saves, ['cancelled'])
		assert.deepEqual(ctx.providerCalls, [])
	} finally { ctx.cleanup() }
})

test('negative: mined awaiting handoff stays held when the receipt read throws, no save', async () => {
	const ctx = await build({ status: 'mined', clHandoffComplete: false, mined: true })
	try {
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 1)
		assert.deepEqual(ctx.saves, [])
		assert.ok(ctx.providerCalls.every((m) => ALLOWED_PROVIDER_METHODS.has(m)), 'only the original handoff reads')
		assert.equal(ctx.internals.s3HoldCounts.get('hold_rpc_error'), 1)
	} finally { ctx.cleanup() }
})

test('negative: reverted awaiting handoff stays held', async () => {
	const ctx = await build({ status: 'reverted', clHandoffComplete: false, mined: true })
	try {
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 1)
		assert.deepEqual(ctx.saves, [])
		assert.ok(ctx.providerCalls.every((m) => ALLOWED_PROVIDER_METHODS.has(m)), 'only the original handoff reads')
		assert.equal(ctx.internals.s3HoldCounts.get('hold_rpc_error'), 1)
	} finally { ctx.cleanup() }
})

test('negative: cancelled without a recorded fee stays held (needs a chain read)', async () => {
	const ctx = await build({ status: 'cancelled', clHandoffComplete: false, withCancel: true })
	try {
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 1)
		assert.deepEqual(ctx.saves, [])
		assert.deepEqual(ctx.providerCalls, [])
		assert.equal(ctx.internals.s3HoldCounts.get('hold_needs_chain_read'), 1)
	} finally { ctx.cleanup() }
})

test('negative: cancellation signature mismatch keeps the line held', async () => {
	const ctx = await build({ status: 'cancelled', clHandoffComplete: false, feeWei: '42', withCancel: true })
	try {
		ctx.internals.signedClCancellation = () => null
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 1)
		assert.deepEqual(ctx.handoffCalls, [])
		assert.deepEqual(ctx.saves, [])
		assert.deepEqual(ctx.providerCalls, [])
	} finally { ctx.cleanup() }
})

test('negative: clAdmission write conflict keeps the line held and writes nothing', async () => {
	const ctx = await build({ status: 'cancelled', clHandoffComplete: false, feeWei: '42', withCancel: true })
	try {
		ctx.internals.clAdmission = { recordParentRetryableFailure: () => { throw new Error('does not match durable evidence') }, recordChildCancelled: () => {} }
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 1)
		assert.deepEqual(ctx.saves, [])
		assert.deepEqual(ctx.providerCalls, [])
	} finally { ctx.cleanup() }
})

test('negative: untrusted journal keeps the line held', async () => {
	const ctx = await build({ status: 'cancelled', clHandoffComplete: false, feeWei: '42', withCancel: true })
	try {
		ctx.internals.clJournalTrusted = false
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 1)
		assert.deepEqual(ctx.saves, [])
		assert.deepEqual(ctx.providerCalls, [])
	} finally { ctx.cleanup() }
})

test('negative: a record that is not terminal (stuck) stays held', async () => {
	const ctx = await build({ status: 'stuck', clHandoffComplete: true })
	try {
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 1)
		assert.deepEqual(ctx.providerCalls, [])
	} finally { ctx.cleanup() }
})

test('negative: a missing record keeps the line held', async () => {
	const ctx = await build({ status: 'mined', clHandoffComplete: true })
	try {
		ctx.internals.records.delete('rec-1')
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 1)
		assert.deepEqual(ctx.providerCalls, [])
	} finally { ctx.cleanup() }
})

test('PA2c positive: a non-reservation terminal record with an undefined handoff flag releases through releaseClS3Fault', async () => {
	const ctx = await build({ status: 'mined', withReservation: false, mined: true })
	try {
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 0)
		assert.deepEqual(ctx.providerCalls, [])
	} finally { ctx.cleanup() }
})

test('PA2c negative: a non-reservation record that is not terminal stays held', async () => {
	const ctx = await build({ status: 'sent', withReservation: false })
	try {
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 1)
		assert.deepEqual(ctx.providerCalls, [])
	} finally { ctx.cleanup() }
})

test('PA2c: replayed cancelled handoff calls refreshUnpriced once, and a second tick is a no-op', async () => {
	const ctx = await build({ status: 'cancelled', clHandoffComplete: false, feeWei: '42', withCancel: true })
	try {
		let refreshed = 0
		ctx.internals.refreshUnpriced = () => { refreshed++ }
		const keysBefore = [...ctx.internals.records.values()].map((r: any) => `${r.idempotencyKey}|${r.clReservation?.paymentKey}`).sort()
		await tick(ctx, 1)
		assert.equal(refreshed, 1)
		assert.equal(holds(ctx.gate), 0)
		const keysAfter = [...ctx.internals.records.values()].map((r: any) => `${r.idempotencyKey}|${r.clReservation?.paymentKey}`).sort()
		assert.deepEqual(keysAfter, keysBefore)
		// Second tick: the entry is gone, so nothing is replayed, saved or charged again.
		await tick(ctx, 60_001)
		assert.equal(refreshed, 1)
		assert.deepEqual(ctx.handoffCalls, ['parentRetryable'])
		assert.deepEqual(ctx.saves, ['cancelled'])
		assert.deepEqual(ctx.providerCalls, [])
	} finally { ctx.cleanup() }
})

test('PA2c: after a release the line reasons no longer include line, and the readiness reasons follow the gate', async () => {
	const ctx = await build({ status: 'mined', clHandoffComplete: true })
	try {
		assert.deepEqual(ctx.gate.readinessReasons('cl-unified'), ['line'])
		await tick(ctx, 1)
		assert.deepEqual(ctx.gate.readinessReasons('cl-unified'), [])
	} finally { ctx.cleanup() }
})

test('PA2c audit de-noise: the same hold reason over five minute ticks is audited once, with the count still accumulating', async () => {
	const ctx = await build({ status: 'stuck', clHandoffComplete: true })
	try {
		const written: Array<{ event: string; reason: string; count: number }> = []
		const realWrite = ctx.internals.audit.write.bind(ctx.internals.audit)
		ctx.internals.audit.write = (event: { event: string; reason: string; count: number }) => {
			if (event.event === 'cl.line.s3_recheck_hold') written.push(event)
			return realWrite(event)
		}
		for (let i = 0; i < 5; i++) await tick(ctx, 1 + i * 60_000)
		assert.equal(written.length, 1)
		assert.equal(written[0]!.reason, 'hold_not_terminal')
		assert.equal(ctx.internals.s3HoldCounts.get('hold_not_terminal'), 5)
		assert.deepEqual(ctx.providerCalls, [])
	} finally { ctx.cleanup() }
})

// PA3: the chain-read classes are replayed through the original reconcileTerminalRecord, with offline provider stubs only.
type Handlers = {
	receipt?: (hash: string) => unknown
	block?: (arg: unknown) => unknown
}
function serve(ctx: { internals: Record<string, any>; providerCalls: string[] }, handlers: Handlers) {
	const provider = ctx.internals.chains.get(224422).provider as Record<string, unknown>
	provider.getTransactionReceipt = async (hash: string) => {
		ctx.providerCalls.push('getTransactionReceipt')
		if (!handlers.receipt) throw new Error('no receipt handler')
		return handlers.receipt(hash)
	}
	provider.getBlock = async (arg: unknown) => {
		ctx.providerCalls.push('getBlock')
		if (!handlers.block) throw new Error('no block handler')
		return handlers.block(arg)
	}
	ctx.internals.emitClObservation = () => {}
	ctx.internals.signedClTransaction = () => ({ identity: {}, matches: true })
	ctx.internals.verifyClParentPayment = () => ({ ok: true, observation: { status: 'proven' } })
}
const minedReceipt = (overrides: Record<string, unknown> = {}) => ({
	status: 1, hash: hashA, from, to: contract, blockNumber: 10, blockHash: '0x' + 'b1'.repeat(32), gasUsed: 21000n, gasPrice: null, logs: [], ...overrides,
})

test('PA3 positive: mined awaiting handoff is replayed through the original handoff and released', async () => {
	const ctx = await build({ status: 'mined', clHandoffComplete: false, mined: true })
	try {
		serve(ctx, { receipt: () => minedReceipt({ gasPrice: 1n }), block: () => ({ number: 10, hash: '0x' + 'b1'.repeat(32) }) })
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 0)
		assert.deepEqual(ctx.saves, ['mined', 'mined', 'mined'])  // PA5: fee record, fee settle, handoff
		assert.ok(ctx.providerCalls.every((m) => ALLOWED_PROVIDER_METHODS.has(m)))
	} finally { ctx.cleanup() }
})

test('PA3 positive: reverted awaiting handoff is released through the original reverted branch', async () => {
	const ctx = await build({ status: 'reverted', clHandoffComplete: false, feeWei: '5', mined: true })
	try {
		ctx.internals.clAdmission = { recordParentRetryableFailure: () => { ctx.handoffCalls.push('parentRetryable') }, recordChildCancelled: () => {} }
		serve(ctx, {})
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 0)
		assert.deepEqual(ctx.handoffCalls, ['parentRetryable'])
		assert.deepEqual(ctx.saves, ['reverted'])
		assert.deepEqual(ctx.providerCalls, [])
	} finally { ctx.cleanup() }
})

test('PA3 negative: receipt absent holds with its own reason and writes nothing', async () => {
	const ctx = await build({ status: 'mined', clHandoffComplete: false, mined: true })
	try {
		serve(ctx, { receipt: () => null })
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 1)
		assert.equal(ctx.internals.s3HoldCounts.get('silent:mined_receipt_absent'), 1)
		assert.deepEqual(ctx.saves, [])
	} finally { ctx.cleanup() }
})

test('PA3 negative: a receipt with status 0 for a mined record is unproven and holds', async () => {
	const ctx = await build({ status: 'mined', clHandoffComplete: false, mined: true })
	try {
		serve(ctx, { receipt: () => minedReceipt({ status: 0 }), block: () => ({ number: 10, hash: '0x' + 'b1'.repeat(32) }) })
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 1)
		assert.equal(ctx.internals.s3HoldCounts.get('silent:mined_receipt_unproven'), 1)
		assert.deepEqual(ctx.saves, [])
	} finally { ctx.cleanup() }
})

test('PA3 negative: a block hash that is not canonical holds', async () => {
	const ctx = await build({ status: 'mined', clHandoffComplete: false, mined: true })
	try {
		serve(ctx, { receipt: () => minedReceipt(), block: () => ({ number: 10, hash: '0x' + 'de'.repeat(32) }) })
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 1)
		assert.equal(ctx.internals.s3HoldCounts.get('silent:mined_block_not_canonical'), 1)
		assert.deepEqual(ctx.saves, [])
	} finally { ctx.cleanup() }
})

test('PA3 negative: a transaction that does not match our signed record holds as a conflict', async () => {
	const ctx = await build({ status: 'mined', clHandoffComplete: false, mined: true })
	try {
		serve(ctx, { receipt: () => minedReceipt(), block: () => ({ number: 10, hash: '0x' + 'b1'.repeat(32) }) })
		ctx.internals.signedClTransaction = () => ({ identity: {}, matches: false })
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 1)
		assert.deepEqual(ctx.saves, [])
	} finally { ctx.cleanup() }
})

test('PA3 negative: an admission write conflict on the reverted replay holds and is counted as a conflict', async () => {
	const ctx = await build({ status: 'reverted', clHandoffComplete: false, feeWei: '5', mined: true })
	try {
		ctx.internals.clAdmission = { recordParentRetryableFailure: () => { throw new Error('does not match durable evidence') }, recordChildCancelled: () => {} }
		serve(ctx, {})
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 1)
		assert.deepEqual(ctx.saves, [])
	} finally { ctx.cleanup() }
})

test('PA3 idempotence: after a release, further ticks do not replay, save or hand off again', async () => {
	const ctx = await build({ status: 'reverted', clHandoffComplete: false, feeWei: '5', mined: true })
	try {
		ctx.internals.clAdmission = { recordParentRetryableFailure: () => { ctx.handoffCalls.push('parentRetryable') }, recordChildCancelled: () => {} }
		serve(ctx, {})
		await tick(ctx, 1)
		const savesAfterFirst = ctx.saves.length
		const handoffsAfterFirst = ctx.handoffCalls.length
		await tick(ctx, 60_001)
		await tick(ctx, 120_001)
		assert.equal(ctx.saves.length, savesAfterFirst)
		assert.equal(ctx.handoffCalls.length, handoffsAfterFirst)
		assert.equal(holds(ctx.gate), 0)
	} finally { ctx.cleanup() }
})

test('PA3: a read failure on a still-held entry changes no record field', async () => {
	const ctx = await build({ status: 'mined', clHandoffComplete: false, mined: true })
	try {
		const before = JSON.stringify(ctx.internals.records.get('rec-1'))
		serve(ctx, { receipt: () => { throw new Error('rpc down') }, block: () => { throw new Error('rpc down') } })
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 1)
		assert.equal(JSON.stringify(ctx.internals.records.get('rec-1')), before)
		assert.equal(ctx.internals.s3HoldCounts.get('hold_rpc_error'), 1)
	} finally { ctx.cleanup() }
})

test('PA3 amendment 1: cancelled without a recorded fee stays held after a tick, with no provider call and an unchanged record', async () => {
	const ctx = await build({ status: 'cancelled', clHandoffComplete: false, withCancel: true })
	try {
		const before = JSON.stringify(ctx.internals.records.get('rec-1'))
		await tick(ctx, 1)
		await tick(ctx, 60_001)
		assert.equal(holds(ctx.gate), 1)
		assert.equal(ctx.internals.s3HoldCounts.get('hold_needs_chain_read'), 2)
		assert.deepEqual(ctx.providerCalls, [])
		assert.deepEqual(ctx.saves, [])
		assert.equal(JSON.stringify(ctx.internals.records.get('rec-1')), before)
	} finally { ctx.cleanup() }
})


// PA5: fee still unrecorded after the fee block holds before any admission write. Every clAdmission call is recorded in handoffCalls.
function recordingAdmission(ctx: { handoffCalls: string[] }) {
	return new Proxy({}, { get: (_target, name) => (...args: unknown[]) => { void args; ctx.handoffCalls.push(String(name)); return undefined } })
}
const blockCanonical = () => ({ number: 10, hash: '0x' + 'b1'.repeat(32) })

test('PA5 negative: reverted without a recorded fee holds when the fee receipt is null, with no admission write', async () => {
	const ctx = await build({ status: 'reverted', clHandoffComplete: false, mined: true })
	try {
		ctx.internals.clAdmission = recordingAdmission(ctx)
		serve(ctx, { receipt: () => null })
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 1)
		assert.equal(ctx.internals.s3HoldCounts.get('hold_fee_unproven'), 1)
		assert.equal(ctx.internals.s3HoldCounts.get('silent:fee_unproven'), 1)
		assert.deepEqual(ctx.handoffCalls, [])
		assert.deepEqual(ctx.saves, [])
		assert.equal(ctx.internals.records.get('rec-1').clHandoffComplete, false)
	} finally { ctx.cleanup() }
})

test('PA5 negative: reverted without a recorded fee holds when the receipt gasPrice is null, with no admission write', async () => {
	const ctx = await build({ status: 'reverted', clHandoffComplete: false, mined: true })
	try {
		ctx.internals.clAdmission = recordingAdmission(ctx)
		serve(ctx, { receipt: () => minedReceipt({ status: 0, gasPrice: null }), block: blockCanonical })
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 1)
		assert.equal(ctx.internals.s3HoldCounts.get('hold_fee_unproven'), 1)
		assert.equal(ctx.internals.s3HoldCounts.get('silent:fee_unproven'), 1)
		assert.deepEqual(ctx.handoffCalls, [])
		assert.deepEqual(ctx.saves, [])
		assert.equal(ctx.internals.records.get('rec-1').clHandoffComplete, false)
	} finally { ctx.cleanup() }
})

test('PA5 negative: reverted without a recorded fee holds when the receipt status is not reverted, with no admission write', async () => {
	const ctx = await build({ status: 'reverted', clHandoffComplete: false, mined: true })
	try {
		ctx.internals.clAdmission = recordingAdmission(ctx)
		serve(ctx, { receipt: () => minedReceipt({ status: 1, gasPrice: 1n }), block: blockCanonical })
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 1)
		assert.equal(ctx.internals.s3HoldCounts.get('hold_fee_unproven'), 1)
		assert.equal(ctx.internals.s3HoldCounts.get('silent:fee_unproven'), 1)
		assert.deepEqual(ctx.handoffCalls, [])
		assert.deepEqual(ctx.saves, [])
		assert.equal(ctx.internals.records.get('rec-1').clHandoffComplete, false)
	} finally { ctx.cleanup() }
})

test('PA5 negative: mined without a recorded fee holds when the receipt gasPrice is null, with no admission write', async () => {
	const ctx = await build({ status: 'mined', clHandoffComplete: false, mined: true })
	try {
		ctx.internals.clAdmission = recordingAdmission(ctx)
		serve(ctx, { receipt: () => minedReceipt(), block: blockCanonical })
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 1)
		assert.equal(ctx.internals.s3HoldCounts.get('hold_fee_unproven'), 1)
		assert.equal(ctx.internals.s3HoldCounts.get('silent:fee_unproven'), 1)
		assert.deepEqual(ctx.handoffCalls, [])
		assert.deepEqual(ctx.saves, [])
		assert.equal(ctx.internals.records.get('rec-1').clHandoffComplete, false)
	} finally { ctx.cleanup() }
})

test('PA5 positive: reverted without a recorded fee records the fee from a valid canonical receipt, then releases through the original handoff', async () => {
	const ctx = await build({ status: 'reverted', clHandoffComplete: false, mined: true })
	try {
		ctx.internals.clAdmission = { recordParentRetryableFailure: () => { ctx.handoffCalls.push('parentRetryable') }, recordChildReverted: () => { ctx.handoffCalls.push('childReverted') }, recordChildCancelled: () => {} }
		serve(ctx, { receipt: () => minedReceipt({ status: 0, gasPrice: 1n }), block: blockCanonical })
		await tick(ctx, 1)
		assert.equal(holds(ctx.gate), 0)
		assert.equal(ctx.internals.s3HoldCounts.get('hold_fee_unproven'), undefined)
		assert.deepEqual(ctx.handoffCalls, ['parentRetryable'])
		assert.equal(ctx.internals.records.get('rec-1').feeWei, '21000')
		assert.ok(ctx.providerCalls.every((m) => ALLOWED_PROVIDER_METHODS.has(m)))
	} finally { ctx.cleanup() }
})
