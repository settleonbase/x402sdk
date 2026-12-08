import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Transaction, Wallet } from 'ethers'
import { CL_CHAIN_ID, CL_WITHDRAW_BATCH_SELECTOR, CL_WITHDRAW_TARGET } from '../src/clAdmission'
import { CL_PAYMENT_LINE, ClLineGate } from '../src/clLineGate'
import { Keyring } from '../src/keyring'
import { TxManager, type TxRecord } from '../src/txManager'

// Wiring of the unified CL payment line gate into TxManager (protocol 43, 47, 49). The gate's own rules are in clLineGate.test.ts.
const CHAIN = CL_CHAIN_ID
const WALLET = `0x${'11'.repeat(20)}`
const HASH = `0x${'a1'.repeat(32)}`
const WITHDRAW_DATA = `${CL_WITHDRAW_BATCH_SELECTOR}${'00'.repeat(64)}`
const BLOCK_HASH = `0x${'c3'.repeat(32)}`
const SIGNER_KEY = `0x${'22'.repeat(32)}`
const noop = () => undefined

type Alert = { level: string; code: string; message: string }

type Internals = {
	records: Map<string, TxRecord>
	clSignedHere: Set<string>
	chains: Map<number, { provider: Record<string, unknown> }>
	emitClObservation(observation: unknown): void
	openClS3Fault(rec: TxRecord): void
	releaseClS3Fault(rec: TxRecord, evidence: 'own_cancel_final' | 'original_final'): void
	markStuckIfNonceTaken(ctx: unknown, rec: TxRecord): Promise<boolean>
	observeClOriginal(ctx: unknown, rec: TxRecord): Promise<{ kind: string; cause?: string }>
	finishObservedClOriginal(ctx: unknown, rec: TxRecord, receipt: unknown): Promise<void>
}

/** A withdrawal signed by a test key, so the original raw binds every field the record carries. */
async function signedWithdraw(nonce: number): Promise<{ raw: string; hash: string; from: string }> {
	const signer = new Wallet(SIGNER_KEY)
	const raw = await signer.signTransaction({ type: 0, chainId: CHAIN, nonce, to: CL_WITHDRAW_TARGET, value: 0n, data: WITHDRAW_DATA, gasLimit: 100_000n, gasPrice: 4n })
	return { raw, hash: Transaction.from(raw).hash!, from: signer.address }
}

function harness(alerts: Alert[]) {
	const dir = mkdtempSync(join(tmpdir(), 'cl-line-wire-'))
	const alerter = { send: (level: string, code: string, message: string) => { alerts.push({ level, code, message }) } }
	const audit = { write: noop }
	const chainConfig = { [CHAIN]: { rpcUrls: ['http://127.0.0.1:1'], resendAfterMs: 0, maxResends: 2, receiptPollMs: 1000 } }
	const txm = new TxManager(chainConfig, new Keyring(), audit as never, alerter as never, join(dir, 'journal'), 0)
	txm.setClAdmission(undefined, () => ({ recheck: async () => undefined, close: noop }), true)
	const gate = new ClLineGate()
	let reopened = 0
	txm.setClLineGate(gate, () => { reopened++ })
	return {
		dir, gate, internals: txm as unknown as Internals, reopenedCount: () => reopened,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	}
}

/** A withdraw-batch record: a CL candidate for the S3 path (isClCancellationCandidate). */
function withdrawRecord(id: string, overrides: Record<string, unknown> = {}): TxRecord {
	return {
		id, client: 'vdr-payout', array: 'cl', chainId: CHAIN, from: WALLET, to: CL_WITHDRAW_TARGET, nonce: 3, value: '0',
		data: WITHDRAW_DATA, raw: '0x', hash: HASH, hashes: [HASH], status: 'sent',
		createdAt: '2026-12-08T00:00:00.000Z', updatedAt: '2026-12-08T00:00:00.000Z', ...overrides,
	} as unknown as TxRecord
}

/** A settlement record with a CL reservation: the S5 path finds it by its own transaction hash. */
function settlementRecord(id: string): TxRecord {
	return withdrawRecord(id, {
		to: '0x0000000000000000000000000000000000000001', data: '0x12345678',
		clReservation: { client: 'vdr-payout', paymentKey: 'k', childId: 'c', fingerprint: 'f' },
	})
}

function evidenceConflict(recordId: string, reason: string, hash: string = HASH) {
	return {
		status: 'evidence_conflict', recordId, originalHash: hash, signedByProcess: true,
		parent: { client: 'vdr-payout', paymentKey: 'k', fingerprint: 'f' }, child: { childId: 'c', indexes: [] },
		transaction: { chainId: CHAIN, from: WALLET, to: CL_WITHDRAW_TARGET, nonce: 3, value: '0', data: '0x', hash },
		rows: [], disputedKeys: ['k1'], reason,
	}
}

test('S5: a protocol 43 conflict on a record this process signed holds the line and alerts critical once', () => {
	const alerts: Alert[] = []
	const h = harness(alerts)
	try {
		const rec = settlementRecord('settle-1')
		h.internals.records.set(rec.id, rec)
		h.internals.clSignedHere.add(rec.id)
		h.internals.emitClObservation(evidenceConflict(rec.id, 'duplicate'))
		assert.equal(h.gate.isHeld(CL_PAYMENT_LINE), true)
		assert.equal(alerts.filter((a) => a.level === 'critical').length, 1)
		// The same fault again: still held, no second alert (O8).
		h.internals.emitClObservation(evidenceConflict(rec.id, 'duplicate'))
		assert.equal(h.gate.isHeld(CL_PAYMENT_LINE), true)
		assert.equal(alerts.length, 1)
	} finally { h.cleanup() }
})

test('S5: a conflict on a record signed elsewhere holds nothing and warns once', () => {
	const alerts: Alert[] = []
	const h = harness(alerts)
	try {
		const rec = settlementRecord('settle-2')
		h.internals.records.set(rec.id, rec)
		h.internals.emitClObservation(evidenceConflict(rec.id, 'duplicate'))
		h.internals.emitClObservation(evidenceConflict(rec.id, 'duplicate'))
		assert.equal(h.gate.isHeld(CL_PAYMENT_LINE), false)
		assert.deepEqual(alerts.map((a) => a.level), ['warn'])
	} finally { h.cleanup() }
})

test('S5: a reason outside the protocol 43 list is not a trigger and holds nothing', () => {
	const alerts: Alert[] = []
	const h = harness(alerts)
	try {
		const rec = settlementRecord('settle-3')
		h.internals.records.set(rec.id, rec)
		h.internals.clSignedHere.add(rec.id)
		h.internals.emitClObservation(evidenceConflict(rec.id, 'missing'))
		assert.equal(h.gate.isHeld(CL_PAYMENT_LINE), false)
		assert.equal(alerts.length, 0)
	} finally { h.cleanup() }
})

test('S3: an open cancel-unproven entry holds the line; its own terminal outcome releases it and reopens the line once', () => {
	const alerts: Alert[] = []
	const h = harness(alerts)
	try {
		const rec = withdrawRecord('w-1')
		h.internals.records.set(rec.id, rec)
		h.internals.openClS3Fault(rec)
		assert.equal(h.gate.isHeld(CL_PAYMENT_LINE), true)
		assert.equal(alerts.filter((a) => a.level === 'critical').length, 1)
		h.internals.openClS3Fault(rec)
		assert.equal(alerts.length, 1)
		h.internals.releaseClS3Fault(rec, 'own_cancel_final')
		assert.equal(h.gate.isHeld(CL_PAYMENT_LINE), false)
		assert.equal(h.reopenedCount(), 1)
	} finally { h.cleanup() }
})

test('S3: a finalized nonce advance without own proof opens the entry from markStuckIfNonceTaken', async () => {
	const alerts: Alert[] = []
	const h = harness(alerts)
	try {
		const rec = withdrawRecord('w-2')
		h.internals.records.set(rec.id, rec)
		const ctx = h.internals.chains.get(CHAIN)!
		// Finalized nonce moved past the record's nonce; no receipt and no raw evidence can prove our own transaction.
		Object.assign(ctx.provider, {
			getTransactionCount: async (_address: string, tag: string) => tag === 'finalized' ? 5 : 3,
			getTransactionReceipt: async () => null,
			getTransaction: async () => null,
			getBlock: async () => null,
		})
		const stuck = await h.internals.markStuckIfNonceTaken(ctx, rec)
		assert.equal(stuck, true)
		assert.equal(h.gate.isHeld(CL_PAYMENT_LINE), true)
		// An unreadable raw is a receipt mismatch, so markStuckIfNonceTaken keeps its own receipt: STUCK alert; the line hold adds exactly one cl-line-s3 alert.
		assert.equal(alerts.filter((a) => a.code === `cl-line-s3:${rec.id}`).length, 1)
		assert.equal(alerts.filter((a) => a.code === `receipt:${rec.id}`).length, 1)
	} finally { h.cleanup() }
})

test('S3: the own original finalizing releases its entry, and the line reopens once', async () => {
	const alerts: Alert[] = []
	const h = harness(alerts)
	try {
		const rec = withdrawRecord('w-3')
		h.internals.records.set(rec.id, rec)
		h.internals.openClS3Fault(rec)
		assert.equal(h.gate.isHeld(CL_PAYMENT_LINE), true)
		const ctx = h.internals.chains.get(CHAIN)!
		const receipt = { hash: HASH, from: WALLET, to: CL_WITHDRAW_TARGET, status: 1, blockNumber: 10, blockHash: BLOCK_HASH, gasUsed: 21_000n, gasPrice: 5n, logs: [] }
		// Only the release is asserted: reconciling this minimal record after the durable save is outside this check.
		await h.internals.finishObservedClOriginal(ctx, rec, receipt).catch(() => undefined)
		assert.equal(h.gate.isHeld(CL_PAYMENT_LINE), false)
		assert.equal(h.reopenedCount(), 1)
	} finally { h.cleanup() }
})

test('withdraw: a chain-evidence conflict on a withdrawal this process signed holds the line with its protocol 43 cause', async () => {
	const alerts: Alert[] = []
	const h = harness(alerts)
	try {
		const signed = await signedWithdraw(3)
		const rec = withdrawRecord('w-4', { from: signed.from, raw: signed.raw, hash: signed.hash, hashes: [signed.hash] })
		h.internals.records.set(rec.id, rec)
		h.internals.clSignedHere.add(rec.id)
		const ctx = h.internals.chains.get(CHAIN)!
		const otherHash = `0x${'ee'.repeat(32)}`
		Object.assign(ctx.provider, {
			getTransactionReceipt: async () => ({ hash: otherHash, from: signed.from, to: CL_WITHDRAW_TARGET, status: 1, blockNumber: 10, blockHash: BLOCK_HASH, gasUsed: 21_000n, gasPrice: 5n, logs: [] }),
		})
		const observed = await h.internals.observeClOriginal(ctx, rec)
		assert.equal(observed.kind, 'conflict')
		assert.equal(observed.cause, 'hash_mismatch')
		assert.equal(h.gate.isHeld(CL_PAYMENT_LINE), true)
		assert.equal(alerts.filter((a) => a.level === 'critical').length, 1)
	} finally { h.cleanup() }
})
