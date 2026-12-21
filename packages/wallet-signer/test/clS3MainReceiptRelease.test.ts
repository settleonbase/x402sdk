import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { AbiCoder, FeeData, Interface, keccak256, Transaction, Wallet } from 'ethers'
import type { Alerter } from '../src/alerts'
import type { AuditLog } from '../src/audit'
import { CL_CHAIN_ID, CL_WITHDRAW_BATCH_SIGNATURE, CL_WITHDRAW_TARGET, ClAdmission, clChildCalldata, clJobFingerprint,
	clJobSourceRows, initializeClAdmission, type ClReservation } from '../src/clAdmission'
import { CL_PAYMENT_LINE, ClLineGate, LINE_REASON_CANCEL_UNPROVEN, LINE_REASON_PAYMENT_EVIDENCE } from '../src/clLineGate'
import { Keyring } from '../src/keyring'
import { TxManager, type TxRecord } from '../src/txManager'

const CHAIN = CL_CHAIN_ID
const CLIENT = 'vdr-payout'
const ARRAY = 'cl'
const BLOCK_HASH = `0x${'c3'.repeat(32)}`
const batch = new Interface([`function ${CL_WITHDRAW_BATCH_SIGNATURE}`])
const guarded = new Interface([
	'function settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])',
	'event NodeRewardSettled(uint256 indexed guardianId,address indexed beneficiary,uint256 amount,bytes32 indexed eventKey)',
	'event NodeRewardBeneficiaryMismatch(uint256 indexed guardianId,bytes32 indexed eventKey,address expectedBeneficiary,address actualBeneficiary)',
])
const noop = () => undefined
const readyScope = () => ({ recheck: async () => undefined, close: noop })

type Receipt = { hash: string; from: string; to: string; status: number; blockNumber: number; blockHash: string; gasUsed: bigint; gasPrice: bigint; logs: unknown[] }
type AlertEntry = { level: string; code: string; message: string }
type ClStopStub = {
	admissionGeneration(): string | null
	withWork<T>(_scope: unknown, run: (work: { effect<R>(_key: string, fn: () => Promise<R>): Promise<R> }) => Promise<T>): Promise<T>
	reconcileEffects(keys: readonly string[], observe: () => Promise<unknown>): Promise<{ kind: string }>
}
type Internals = {
	save(record: TxRecord): void
	tick(): Promise<void>
	track(record: TxRecord): Promise<void>
	state(chainId: number, address: string): { inflight: Set<string>; floor: number }
	clSignedHere: Set<string>
	clAdmission?: unknown
}

function fixture(t: TestContext, options: { withClStop?: boolean } = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'cl-s3-main-receipt-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const wallet = Wallet.createRandom()
	const keyring = { unlocked: true, info: () => ({ role: 'pm' }), signTransaction: (_from: string, tx: Transaction) => {
		tx.signature = wallet.signingKey.sign(tx.unsignedHash)
		return tx.serialized
	} } as unknown as Keyring
	const alerts: AlertEntry[] = []
	let reconcileCalls = 0
	const clStop: ClStopStub | undefined = options.withClStop ? {
		admissionGeneration: () => 'open-generation',
		withWork: async (_scope, run) => run({ effect: async (_key, fn) => fn() }),
		reconcileEffects: async (_keys, observe) => { reconcileCalls++; await observe(); return { kind: 'reconciled' } },
	} : undefined
	const manager = new TxManager({ [CHAIN]: { rpcUrls: ['http://127.0.0.1:1'], resendAfterMs: 0, maxResends: 2, receiptPollMs: 1000 } },
		keyring, { write: noop } as unknown as AuditLog, { send: (level: string, code: string, message: string) => alerts.push({ level, code, message }) } as unknown as Alerter,
		join(dir, 'journal'), 0, clStop as never)
	const gate = new ClLineGate()
	let reopened = 0
	manager.setClLineGate(gate, () => { reopened++ })
	const receipts = new Map<string, Receipt>()
	let finalized = 100
	let finalizedNonce = 0
	let finalizedReads = 0
	const provider = manager.provider(CHAIN)
	Object.assign(provider, {
		getTransactionCount: async (_address: string, tag: string) => tag === 'finalized' ? finalizedNonce : 0,
		getTransactionReceipt: async (hash: string) => receipts.get(hash.toLowerCase()) ?? null,
		getTransaction: async () => null,
		getBlock: async (tag: string | number) => {
			if (tag === 'finalized') { finalizedReads++; return { number: finalized, hash: BLOCK_HASH } }
			return { number: Number(tag), hash: BLOCK_HASH }
		},
		getBalance: async () => 10n ** 30n,
		getFeeData: async () => new FeeData(4n, 4n, 1n),
	})
	const internals = manager as unknown as Internals
	return { dir, wallet, manager, internals, gate, receipts, alerts,
		setFinalized: (n: number) => { finalized = n },
		setFinalizedNonce: (n: number) => { finalizedNonce = n },
		finalizedReads: () => finalizedReads,
		reconcileCalls: () => reconcileCalls,
		reopened: () => reopened }
}

function signTx(f: ReturnType<typeof fixture>, params: { nonce: number; to: string; data: string; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint }): Transaction {
	const tx = Transaction.from({ chainId: CHAIN, nonce: params.nonce, type: 2, to: params.to, data: params.data, value: 0n,
		gasLimit: 200_000n, maxFeePerGas: params.maxFeePerGas ?? 4n, maxPriorityFeePerGas: params.maxPriorityFeePerGas ?? 1n })
	tx.signature = f.wallet.signingKey.sign(tx.unsignedHash)
	return tx
}

function record(f: ReturnType<typeof fixture>, overrides: Partial<TxRecord> = {}): TxRecord {
	const recipient = Wallet.createRandom().address
	const data = overrides.data ?? batch.encodeFunctionData('withdrawNativeBatch', [[recipient], [9n]])
	const to = overrides.to ?? CL_WITHDRAW_TARGET
	const nonce = overrides.nonce ?? 3
	const paymentKey = `s3-${Math.random()}`
	const tx = signTx(f, { nonce, to, data })
	const now = new Date().toISOString()
	return { id: `${CHAIN}:${f.wallet.address.toLowerCase()}:${nonce}`, client: CLIENT, idempotencyKey: paymentKey, array: ARRAY, chainId: CHAIN,
		from: f.wallet.address, to, data, value: '0', nonce, gasLimit: '200000', type: 2,
		maxFeePerGas: '4', maxPriorityFeePerGas: '1', raw: tx.serialized, hash: tx.hash!, hashes: [tx.hash!], status: 'sent', resends: 0,
		createdAt: now, updatedAt: now, lastSentAt: 0, clHandoffComplete: false, ...overrides }
}

function setupGuardedLedger(t: TestContext, f: ReturnType<typeof fixture>): ClAdmission {
	const admissionDir = join(f.dir, 'admission')
	mkdirSync(admissionDir)
	const ledgerId = initializeClAdmission(admissionDir, { ledgerId: 'a'.repeat(32) })
	const ledger = new ClAdmission(admissionDir, { ledgerId: 'a'.repeat(32), ledgerInstanceId: ledgerId })
	t.after(() => ledger.close())
	f.manager.setClAdmission(ledger, readyScope as never, true)
	return ledger
}

function guardedFixtureInput(recipient: string, blockNumber = 100, withdrawalIndex = 1) {
	const eventKey = keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [blockNumber, withdrawalIndex]))
	const data = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [eventKey], [recipient]])
	const call = { array: ARRAY, to: CL_WITHDRAW_TARGET, data, sources: [{ blockNumber, withdrawalIndex, beneficiary: recipient }] }
	const parsed = clJobSourceRows(data, call.sources)
	const parent: ClReservation = { client: CLIENT, paymentKey: `vdr-settle:${keccak256(data)}`, fingerprint: clJobFingerprint(call) }
	return { eventKey, data, call, parsed, parent }
}

function createGuardedChildRecord(t: TestContext, f: ReturnType<typeof fixture>, overrides: Partial<TxRecord> = {}) {
	const ledger = setupGuardedLedger(t, f)
	const recipient = Wallet.createRandom().address
	const { eventKey, call, parsed, parent } = guardedFixtureInput(recipient)
	ledger.acceptJob(parent, call, parsed.rows)
	const child = ledger.nextJobs(10).find(({ job }) => job.paymentKey === parent.paymentKey)!.job
	const executedData = clChildCalldata(call.data, child.indexes, call.sources.map((row) => row.beneficiary))
	const nonce = overrides.nonce ?? 3
	ledger.beginSigning(child, f.wallet.address, nonce)
	const rec = record(f, { idempotencyKey: child.childId, to: CL_WITHDRAW_TARGET, data: executedData, nonce,
		clReservation: { ...parent, childId: child.childId }, clPaymentFingerprint: parent.fingerprint, clHandoffComplete: false, ...overrides })
	ledger.recordSigned(child, f.wallet.address, nonce, rec.hash)
	return { ledger, parent, child, recipient, eventKey, executedData, rec }
}

function createGuardedChildlessParentRecord(t: TestContext, f: ReturnType<typeof fixture>, overrides: Partial<TxRecord> = {}) {
	const ledger = setupGuardedLedger(t, f)
	const recipient = Wallet.createRandom().address
	const { eventKey, data, parsed, parent } = guardedFixtureInput(recipient)
	ledger.admit(parent, parsed.rows)
	const nonce = overrides.nonce ?? 3
	ledger.beginSigning(parent, f.wallet.address, nonce)
	const rec = record(f, { idempotencyKey: parent.paymentKey, to: CL_WITHDRAW_TARGET, data, nonce,
		clReservation: parent, clPaymentFingerprint: parent.fingerprint, clHandoffComplete: false, ...overrides })
	ledger.recordSigned(parent, f.wallet.address, nonce, rec.hash)
	return { ledger, parent, recipient, eventKey, data, rec }
}

function seedHeld(f: ReturnType<typeof fixture>, rec: TxRecord): void {
	f.internals.clSignedHere.add(rec.id)
	f.gate.openCancelUnproven({ line: CL_PAYMENT_LINE, recordId: rec.id, identity: `${rec.from.toLowerCase()}:${rec.nonce}`, now: Date.now() })
	f.internals.save(rec)
	const state = f.internals.state(rec.chainId, rec.from)
	state.inflight.add(rec.id)
	state.floor = Math.max(state.floor, rec.nonce + 1)
}

function receiptFor(rec: TxRecord, hash = rec.hash, overrides: Partial<Receipt> = {}): Receipt {
	return { hash, from: rec.from, to: rec.to, status: 1, blockNumber: 10, blockHash: BLOCK_HASH, gasUsed: 21_000n, gasPrice: 5n, logs: [], ...overrides }
}

function settlementLog(name: 'NodeRewardSettled' | 'NodeRewardBeneficiaryMismatch', args: readonly unknown[], hash: string, blockNumber = 10) {
	return { address: CL_WITHDRAW_TARGET, ...guarded.encodeEventLog(name, args), transactionHash: hash, blockNumber, blockHash: BLOCK_HASH }
}

test('P1/P6: tick persists a mined original or resend hash before releasing S3', async (t) => {
	for (const resend of [false, true]) await t.test(resend ? 'P6 resend hash' : 'P1 original hash', async (t) => {
		const f = fixture(t)
		const rec = record(f)
		let minedHash = rec.hash
		if (resend) {
			const retry = signTx(f, { nonce: rec.nonce, to: rec.to, data: rec.data, maxFeePerGas: 5n, maxPriorityFeePerGas: 2n })
			minedHash = retry.hash!
			rec.hashes = [rec.hash, minedHash]
			rec.hash = minedHash
			rec.raw = retry.serialized
		}
		seedHeld(f, rec)
		f.receipts.set(minedHash.toLowerCase(), receiptFor(rec, minedHash))
		await f.internals.tick()
		assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: rec.idempotencyKey })?.status, 'mined')
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), false)
		assert.equal(f.reopened(), 1)
	})
})

test('P2: track persists a reverted withdrawal before releasing S3', async (t) => {
	const f = fixture(t)
	const rec = record(f)
	seedHeld(f, rec)
	f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, { status: 0 }))
	await f.internals.track(rec)
	assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: rec.idempotencyKey })?.status, 'reverted')
	assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), false)
	assert.equal(f.reopened(), 1)
})

test('P3: STUCK guarded child settlement releases S3 after mined (proven/classified) and reverted', async (t) => {
	for (const mode of ['proven', 'classified', 'reverted'] as const) await t.test(mode, async (t) => {
		const f = fixture(t, { withClStop: true })
		const { child, recipient, eventKey, rec } = createGuardedChildRecord(t, f, { status: 'stuck' })
		seedHeld(f, rec)
		const logs = mode === 'proven'
			? [settlementLog('NodeRewardSettled', [5n, recipient, 1n, eventKey], rec.hash)]
			: mode === 'classified'
				? [settlementLog('NodeRewardBeneficiaryMismatch', [5n, eventKey, recipient, Wallet.createRandom().address], rec.hash)]
				: []
		f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, { status: mode === 'reverted' ? 0 : 1, logs }))
		await f.internals.tick()
		const saved = f.manager.get({ client: CLIENT, idempotencyKey: child.childId })
		assert.equal(saved?.status, mode === 'reverted' ? 'reverted' : 'mined')
		assert.equal(saved?.clHandoffComplete, true)
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), false)
		assert.equal(f.reopened(), 1)
		assert.equal(f.internals.state(CHAIN, rec.from).inflight.has(rec.id), false)
	})
})

test('P4: original receipt releases S3 and reconciles clStop effects even when a cancellation record exists', async (t) => {
	const f = fixture(t, { withClStop: true })
	const rec = record(f, { status: 'stuck' })
	const cancel = signTx(f, { nonce: rec.nonce, to: rec.from, data: '0x', maxFeePerGas: 5n, maxPriorityFeePerGas: 1n })
	rec.cancel = { hash: cancel.hash!, raw: cancel.serialized, createdAt: rec.createdAt, lastSentAt: 0, gasLimit: '21000', type: 2,
		maxFeePerGas: '5', maxPriorityFeePerGas: '1' }
	seedHeld(f, rec)
	f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec))
	await f.internals.tick()
	assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: rec.idempotencyKey })?.status, 'mined')
	assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), false)
	assert.equal(f.reopened(), 1)
	assert.equal(f.reconcileCalls(), 1)
})

test('P5: main receipt release clears S3 without releasing an S5 payment-evidence fault on the same record', async (t) => {
	const f = fixture(t)
	const rec = record(f)
	seedHeld(f, rec)
	f.gate.open({ line: CL_PAYMENT_LINE, evidence: { lane: 'withdraw', cause: 'hash_mismatch' },
		recordId: rec.id, identity: `hash_mismatch|${rec.hash.toLowerCase()}`, signedByThisProcess: true, now: Date.now() })
	assert.equal(f.gate.views(CL_PAYMENT_LINE).length, 2)
	f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec))
	await f.internals.tick()
	assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: rec.idempotencyKey })?.status, 'mined')
	const remaining = f.gate.views(CL_PAYMENT_LINE)
	assert.equal(remaining.some((view) => view.reason === LINE_REASON_CANCEL_UNPROVEN), false)
	assert.equal(remaining.some((view) => view.reason === LINE_REASON_PAYMENT_EVIDENCE && view.recordId === rec.id), true)
	assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
	assert.equal(f.reopened(), 0)
})

test('N1: a failed terminal journal save leaves the S3 entry held', async (t) => {
	const f = fixture(t)
	const rec = record(f)
	seedHeld(f, rec)
	f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec))
	const save = f.internals.save.bind(f.manager)
	f.internals.save = (row) => { if (row.status === 'mined') throw new Error('injected journal failure'); save(row) }
	await f.internals.tick()
	assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
	assert.equal(f.reopened(), 0)
})

test('N2: a noncanonical receipt cannot persist a terminal or release S3', async (t) => {
	const f = fixture(t)
	const rec = record(f)
	seedHeld(f, rec)
	f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, { blockHash: `0x${'ee'.repeat(32)}` }))
	await f.internals.tick()
	assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: rec.idempotencyKey })?.status, 'sent')
	assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
})

test('N3: a terminal record cannot release an unrelated S3 hold', async (t) => {
	const f = fixture(t)
	const rec = record(f)
	const other = record(f, { id: `${CHAIN}:${f.wallet.address.toLowerCase()}:4`, nonce: 4, hash: `0x${'f5'.repeat(32)}`, hashes: [`0x${'f5'.repeat(32)}`] })
	seedHeld(f, rec)
	f.gate.openCancelUnproven({ line: CL_PAYMENT_LINE, recordId: other.id, identity: `${other.from.toLowerCase()}:${other.nonce}`, now: Date.now() })
	f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec))
	await f.internals.tick()
	assert.equal(f.gate.views(CL_PAYMENT_LINE).length, 1, 'only this record releases; the unrelated S3 hold remains')
	assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
	assert.equal(f.reopened(), 0)
})

test('N4: canonical childless reverted releases after handoff without finalized polling, while noncanonical receipts stay pending and held', async (t) => {
	await t.test('protected childless reverted canonical above finalized (S4 parent/STOP)', async (t) => {
		const f = fixture(t, { withClStop: true })
		const { rec } = createGuardedChildlessParentRecord(t, f)
		seedHeld(f, rec)
		f.setFinalized(9)
		f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, { status: 0, blockNumber: 10 }))
		await f.internals.track(rec)
		assert.equal(f.finalizedReads(), 0, 'the guarded childless reverted path must not poll finalized')
		const saved = f.manager.get({ client: CLIENT, idempotencyKey: rec.idempotencyKey })
		assert.equal(saved?.status, 'reverted')
		assert.equal(saved?.clHandoffComplete, true)
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), false)
		assert.equal(f.reopened(), 1)
		assert.equal(f.internals.state(CHAIN, rec.from).inflight.has(rec.id), false)
	})

	await t.test('protected childless reverted noncanonical (S4 parent/STOP)', async (t) => {
		const f = fixture(t, { withClStop: true })
		const { rec } = createGuardedChildlessParentRecord(t, f)
		seedHeld(f, rec)
		f.setFinalized(100)
		f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, { status: 0, blockNumber: 10, blockHash: `0x${'ee'.repeat(32)}` }))
		await f.internals.track(rec)
		assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: rec.idempotencyKey })?.status, 'sent')
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
		assert.equal(f.reopened(), 0)
	})

	await t.test('guarded child settlement noncanonical', async (t) => {
		const f = fixture(t, { withClStop: true })
		const { recipient, eventKey, rec } = createGuardedChildRecord(t, f)
		seedHeld(f, rec)
		f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, {
			blockHash: `0x${'ee'.repeat(32)}`,
			logs: [settlementLog('NodeRewardSettled', [5n, recipient, 1n, eventKey], rec.hash)],
		}))
		await f.internals.tick()
		assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: rec.idempotencyKey })?.status, 'sent')
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
		assert.equal(f.reopened(), 0)
	})

	await t.test('withdrawal noncanonical', async (t) => {
		const f = fixture(t)
		const rec = record(f)
		seedHeld(f, rec)
		f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, { blockHash: `0x${'ee'.repeat(32)}` }))
		await f.internals.tick()
		assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: rec.idempotencyKey })?.status, 'sent')
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
		assert.equal(f.reopened(), 0)
	})
})

test('N5: S4 evidence_conflict or commit_failed on a mined child settlement does not persist or release S3', async (t) => {
	await t.test('evidence_conflict', async (t) => {
		const f = fixture(t, { withClStop: true })
		const { recipient, eventKey, rec } = createGuardedChildRecord(t, f)
		seedHeld(f, rec)
		f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, {
			status: 1,
			logs: [settlementLog('NodeRewardSettled', [5n, recipient, 999n, eventKey], rec.hash)],
		}))
		await f.internals.tick()
		assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: rec.idempotencyKey })?.status, 'sent')
		assert.equal(f.gate.views(CL_PAYMENT_LINE).some((view) => view.reason === LINE_REASON_CANCEL_UNPROVEN && view.recordId === rec.id), true)
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
		assert.equal(f.reopened(), 0)
	})

	await t.test('commit_failed', async (t) => {
		const f = fixture(t, { withClStop: true })
		const { ledger, recipient, eventKey, rec } = createGuardedChildRecord(t, f)
		seedHeld(f, rec)
		;(ledger as unknown as { db: DatabaseSync }).db.exec(
			"CREATE TRIGGER fail_cl_row_update BEFORE UPDATE ON cl_request_rows BEGIN SELECT RAISE(ABORT, 'injected row commit failure'); END",
		)
		f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, {
			status: 1,
			logs: [settlementLog('NodeRewardSettled', [5n, recipient, 1n, eventKey], rec.hash)],
		}))
		await f.internals.tick()
		assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: rec.idempotencyKey })?.status, 'sent')
		assert.equal(f.gate.views(CL_PAYMENT_LINE).some((view) => view.reason === LINE_REASON_CANCEL_UNPROVEN && view.recordId === rec.id), true)
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
		assert.equal(f.reopened(), 0)
	})
})

test('N6: a record not signed by this process never opens S3 on repeated STUCK and silently no-ops release on terminal', async (t) => {
	const f = fixture(t, { withClStop: true })
	const rec = record(f)
	f.internals.save(rec)
	f.setFinalizedNonce(rec.nonce + 1)
	await f.internals.tick()
	await f.internals.tick()
	assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: rec.idempotencyKey })?.status, 'stuck')
	assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), false)
	assert.equal(f.gate.views(CL_PAYMENT_LINE).length, 0)
	assert.deepEqual(
		f.alerts.filter((a) => a.code === `cl-line-s3-prior:${rec.id}`).map((a) => a.level),
		['warn'],
	)
	assert.equal(f.alerts.filter((a) => a.code === `cl-line-s3:${rec.id}`).length, 0)

	f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec))
	await f.internals.tick()
	assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: rec.idempotencyKey })?.status, 'mined')
	assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), false)
	assert.equal(f.reopened(), 0)
})
