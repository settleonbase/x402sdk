import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { AbiCoder, Interface, Transaction, Wallet, keccak256 } from 'ethers'
import type { Alerter } from '../src/alerts'
import type { AuditLog } from '../src/audit'
import { CL_CHAIN_ID, CL_WITHDRAW_BATCH_SIGNATURE, CL_WITHDRAW_TARGET, ClAdmission, clJobFingerprint, initializeClAdmission } from '../src/clAdmission'
import { loadConfig } from '../src/config'
import { ErrorCode, SignerError } from '../src/errors'
import { HdRoot, mnemonicToEntropyBytes, newMnemonic } from '../src/hd'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, saveRegistry, signRegistry } from '../src/registry'
import { SignerService } from '../src/service'
import { CL_SCOPE, type ScopeWork } from '../src/clScopeStop'
import type { VerifiedClRequest } from '../src/clPaymentIngress'
import { createVaultJson } from '../src/vault'
import { clWithdrawKey, CL_WITHDRAW_VERSION } from '../src/clWithdrawAdmission'
import { TxManager, requestFingerprint, type SendRequest, type TxRecord } from '../src/txManager'

const CHAIN = CL_CHAIN_ID
const CLIENT = 'vdr-payout'
const ARRAY = CL_SCOPE.array
const HASH_A = `0x${'a1'.repeat(32)}`
const HASH_B = `0x${'b2'.repeat(32)}`
const BLOCK_HASH = `0x${'c3'.repeat(32)}`
const batch = new Interface([`function ${CL_WITHDRAW_BATCH_SIGNATURE}`])
const guarded = new Interface(['function settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])'])
const noop = () => undefined
const passWork = { effect: (_key: string, run: () => unknown) => run() } as unknown as ScopeWork

type ManagerInternals = {
	records: Map<string, TxRecord>
	save(record: TxRecord): void
	track(record: TxRecord): Promise<void>
	noteClWithdrawFailure(record: TxRecord, hash: string, cancelled: boolean): void
	spent: Map<string, bigint>
}

type ReceiptShape = {
	hash: string; from: string; to: string; status: number; blockNumber: number; blockHash: string
	gasUsed: bigint; gasPrice?: bigint; logs: unknown[]
}

function signed(wallet: Wallet, tx: Transaction): { raw: string; hash: string } {
	tx.signature = wallet.signingKey.sign(tx.unsignedHash)
	return { raw: tx.serialized, hash: tx.hash! }
}

function randomWallet(): Wallet {
	return new Wallet(Wallet.createRandom().privateKey)
}

function makeWithdraw(recipient = Wallet.createRandom().address, index = 1) {
	const row = { blockNumber: 100, withdrawalIndex: index, to: recipient, amountWei: '9' }
	const data = batch.encodeFunctionData('withdrawNativeBatch', [[recipient], [9n]])
	const paymentKey = clWithdrawKey(CHAIN, CL_WITHDRAW_TARGET, [{ ...row, amountWei: 9n }])
	return { data, paymentKey, row }
}

function withdrawRecord(wallet: Wallet, key: string, data: string, overrides: Partial<TxRecord> = {}): TxRecord {
	const tx = Transaction.from({ chainId: CHAIN, nonce: 0, type: 2, to: CL_WITHDRAW_TARGET, data, value: 0n, gasLimit: 200_000n, maxFeePerGas: 4n, maxPriorityFeePerGas: 1n })
	const rawTx = signed(wallet, tx)
	const date = new Date(Date.now() - 61_000).toISOString()
	return {
		id: `${CHAIN}:${wallet.address.toLowerCase()}:0`, client: CLIENT, array: ARRAY, chainId: CHAIN,
		from: wallet.address, to: CL_WITHDRAW_TARGET, data, value: '0', nonce: 0, gasLimit: '200000', type: 2,
		maxFeePerGas: '4', maxPriorityFeePerGas: '1', hash: rawTx.hash, hashes: [rawTx.hash], raw: rawTx.raw,
		idempotencyKey: key, status: 'sent', resends: 0, createdAt: date, updatedAt: date, lastSentAt: Date.now(),
		...overrides,
	}
}

function managerFixture(t: TestContext, onAlert: (level: string, code: string, message: string) => void = noop) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cl-s3-cancel-')))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const wallet = randomWallet()
	let signatures = 0
	const keyring = {
		unlocked: true,
		info: () => ({ role: 'pm' }),
		signTransaction: (_from: string, tx: Transaction) => {
			signatures++
			tx.signature = wallet.signingKey.sign(tx.unsignedHash)
			return tx.serialized
		},
	} as unknown as Keyring
	const fence = { withWork: async (_scope: unknown, run: (work: ScopeWork) => unknown) => run(passWork) }
	const audit = { write: noop } as unknown as AuditLog
	const alerter = { send: (level: string, code: string, message: string) => onAlert(level, code, message) } as unknown as Alerter
	const txm = new TxManager({ [CHAIN]: { rpcUrls: ['http://127.0.0.1:1'], resendAfterMs: 0, maxResends: 2, receiptPollMs: 1000 } },
		keyring, audit, alerter, join(dir, 'journal'), 0, fence as never)
	txm.setClAdmission(undefined, () => ({ recheck: async () => undefined, close: noop }), true)
	const receipts = new Map<string, ReceiptShape>()
	const transactions = new Map<string, unknown>()
	const broadcasts: string[] = []
	let finalized = 100
	Object.assign(txm.provider(CHAIN), {
		getBalance: async () => 10n ** 30n,
		getFeeData: async () => ({ gasPrice: 4n, maxFeePerGas: 4n, maxPriorityFeePerGas: 1n }),
		getTransactionCount: async (_address: string, _tag: string) => 0,
		getTransactionReceipt: async (hash: string) => receipts.get(hash.toLowerCase()) ?? null,
		getTransaction: async (hash: string) => transactions.get(hash.toLowerCase()) ?? null,
		getBlock: async (tag: string | number) => tag === 'finalized' ? { number: finalized, hash: BLOCK_HASH } : { number: Number(tag), hash: BLOCK_HASH },
		broadcastTransaction: async (raw: string) => {
			broadcasts.push(raw)
			return { hash: Transaction.from(raw).hash! }
		},
	})
	return {
		txm, wallet, receipts, transactions, broadcasts, alerter, dir,
		internals: txm as unknown as ManagerInternals,
		setFinalized: (height: number) => { finalized = height },
		signatures: () => signatures,
	}
}

function receipt(hash: string, from: string, to: string, overrides: Partial<ReceiptShape> = {}): ReceiptShape {
	return { hash, from, to, status: 1, blockNumber: 10, blockHash: BLOCK_HASH, gasUsed: 21_000n, gasPrice: 5n, logs: [], ...overrides }
}

function addRecord(txm: TxManager, rec: TxRecord): void {
	(txm as unknown as ManagerInternals).save(rec)
}

test('only a finalized, canonical zero-value same-nonce cancellation reports the original payment hash', async (t) => {
	const alerts: string[] = []
	const f = managerFixture(t, (_level, code) => alerts.push(code))
	const request = makeWithdraw()
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data, { feeCapWei: '4', createdAt: new Date(Date.now() - 59_000).toISOString() })
	addRecord(f.txm, rec)
	await f.internals.track(rec)
	const beforeTimeout = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.equal(beforeTimeout.cancel, undefined, 'the 60-second age gate is measured from the original creation time')
	assert.deepEqual(f.txm.clWithdrawFailureOf(CLIENT, request.paymentKey), { failures: [], cancelledFailures: [] })
	const aged = { ...beforeTimeout, createdAt: new Date(Date.now() - 61_000).toISOString() }
	f.internals.save(aged)
	await f.internals.track(aged)
	const withCancel = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.ok(withCancel.cancel, 'the signed cancellation is journaled')
	const signedCancel = Transaction.from(withCancel.cancel!.raw)
	assert.equal(signedCancel.from, f.wallet.address)
	assert.equal(signedCancel.to, f.wallet.address)
	assert.equal(signedCancel.value, 0n)
	assert.equal(signedCancel.nonce, rec.nonce)
	assert.ok(BigInt(signedCancel.maxFeePerGas ?? 0n) > 4n, 'the replacement price may exceed the ordinary payment cap')
	assert.deepEqual(withCancel.hashes, [rec.hash], 'the zero-value transaction is not in payment hashes')
	assert.ok(f.broadcasts.includes(withCancel.cancel!.raw), 'the durable raw is broadcast')
	f.receipts.set(withCancel.cancel!.hash, receipt(withCancel.cancel!.hash, f.wallet.address, f.wallet.address))
	f.setFinalized(9)
	await f.internals.track(withCancel)
	assert.equal(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.status, 'sent', 'a receipt above finalized is still pending')
	assert.deepEqual(f.txm.clWithdrawFailureOf(CLIENT, request.paymentKey), { failures: [], cancelledFailures: [] })
	f.setFinalized(10)
	f.receipts.set(withCancel.cancel!.hash, receipt(withCancel.cancel!.hash, f.wallet.address, f.wallet.address, { blockHash: `0x${'dd'.repeat(32)}` }))
	await f.internals.track(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!)
	assert.equal(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.status, 'sent', 'a noncanonical cancel receipt cannot terminate the original')
	assert.deepEqual(f.txm.clWithdrawFailureOf(CLIENT, request.paymentKey), { failures: [], cancelledFailures: [] })
	f.receipts.set(withCancel.cancel!.hash, receipt(withCancel.cancel!.hash, f.wallet.address, f.wallet.address))
	await f.internals.track(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!)
	const terminal = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.equal(terminal.status, 'cancelled')
	assert.deepEqual(terminal.hashes, [rec.hash])
	assert.notEqual(terminal.cancel!.hash, rec.hash)
	assert.deepEqual(f.txm.clWithdrawFailureOf(CLIENT, request.paymentKey), { failures: [rec.hash], cancelledFailures: [rec.hash] })
	assert.equal(alerts.some((code) => code.includes('cancel-unproven')), false)

	const invalidAlerts: string[] = []
	const invalid = managerFixture(t, (_level, code) => invalidAlerts.push(code))
	const invalidRequest = makeWithdraw()
	const invalidRecord = withdrawRecord(invalid.wallet, invalidRequest.paymentKey, invalidRequest.data)
	const nonZeroTx = Transaction.from({ chainId: CHAIN, nonce: invalidRecord.nonce, type: 2, to: invalid.wallet.address,
		value: 1n, data: '0x', gasLimit: 21_000n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n })
	const nonZero = signed(invalid.wallet, nonZeroTx)
	const corrupted = { ...invalidRecord, cancel: { hash: nonZero.hash, raw: nonZero.raw, createdAt: new Date().toISOString(),
		lastSentAt: Date.now(), gasLimit: '21000', type: 2, maxFeePerGas: '5', maxPriorityFeePerGas: '1' } }
	addRecord(invalid.txm, corrupted)
	invalid.receipts.set(nonZero.hash, receipt(nonZero.hash, invalid.wallet.address, invalid.wallet.address))
	await invalid.internals.track(corrupted)
	assert.equal(invalid.txm.get({ idempotencyKey: invalidRequest.paymentKey, client: CLIENT })?.status, 'sent')
	assert.deepEqual(invalid.txm.clWithdrawFailureOf(CLIENT, invalidRequest.paymentKey), { failures: [], cancelledFailures: [] })
	assert.ok(invalidAlerts.some((code) => code.startsWith('cl-cancel-journal:')), 'a signed non-zero self-transfer is not accepted as cancellation evidence')

	const s = managerFixture(t)
	const settlementData = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [HASH_A], [s.wallet.address]])
	const settlementKey = `vdr-settle:${keccak256(settlementData)}`
	const settlementEvidence: string[] = []
	s.txm.setClAdmission({ recordChildCancelled: (_reservation: unknown, _wallet: string, _nonce: number, hash: string) => settlementEvidence.push(hash) } as never,
		() => ({ recheck: async () => undefined, close: noop }), true)
	const settlementRec = withdrawRecord(s.wallet, settlementKey, settlementData, {
		to: CL_WITHDRAW_TARGET,
		clReservation: { client: CLIENT, paymentKey: settlementKey, fingerprint: HASH_B, childId: settlementKey },
	})
	addRecord(s.txm, settlementRec)
	await s.internals.track(settlementRec)
	const settlementPending = s.txm.get({ idempotencyKey: settlementKey, client: CLIENT })!
	assert.ok(settlementPending.cancel, 'protected settlement children use the same cancellation observer')
	s.receipts.set(settlementPending.cancel!.hash, receipt(settlementPending.cancel!.hash, s.wallet.address, s.wallet.address))
	await s.internals.track(settlementPending)
	const settlementTerminal = s.txm.get({ idempotencyKey: settlementKey, client: CLIENT })!
	assert.equal(settlementTerminal.status, 'cancelled')
	assert.deepEqual(settlementTerminal.hashes, [settlementRec.hash])
	assert.deepEqual(settlementEvidence, [settlementRec.hash], 'settlement evidence names the original payment, not the zero-value replacement')
	assert.deepEqual(s.txm.clWithdrawFailureOf(CLIENT, settlementKey), { failures: [], cancelledFailures: [] })
})

test('a finalized original payment wins over a cancellation, and receipt-read failure is never cancellation evidence', async (t) => {
	const f = managerFixture(t)
	const request = makeWithdraw()
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data)
	addRecord(f.txm, rec)
	await f.internals.track(rec)
	const pending = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.ok(pending.cancel)
	f.receipts.set(rec.hash, receipt(rec.hash, f.wallet.address, CL_WITHDRAW_TARGET))
	await f.internals.track(pending)
	const paid = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.equal(paid.status, 'mined')
	assert.deepEqual(f.txm.clWithdrawFailureOf(CLIENT, request.paymentKey), { failures: [], cancelledFailures: [] })
	assert.deepEqual(paid.hashes, [rec.hash])

	const g = managerFixture(t)
	const second = makeWithdraw()
	const secondRec = withdrawRecord(g.wallet, second.paymentKey, second.data)
	addRecord(g.txm, secondRec)
	Object.assign(g.txm.provider(CHAIN), { getTransactionReceipt: async () => { throw new Error('read unavailable') } })
	await assert.rejects(g.internals.track(secondRec), /read unavailable/)
	assert.equal(g.txm.get({ idempotencyKey: second.paymentKey, client: CLIENT })?.cancel, undefined)
	assert.deepEqual(g.txm.clWithdrawFailureOf(CLIENT, second.paymentKey), { failures: [], cancelledFailures: [] })
})

test('a pending cancellation is rebroadcast only as the same raw and is never signed twice', async (t) => {
	const f = managerFixture(t)
	const request = makeWithdraw()
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data)
	addRecord(f.txm, rec)
	await f.internals.track(rec)
	const pending = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	const raw = pending.cancel!.raw
	const before = f.signatures()
	const getReceipt = f.txm.provider(CHAIN).getTransactionReceipt
	Object.assign(f.txm.provider(CHAIN), { getTransactionReceipt: async (hash: string) => {
		if (hash.toLowerCase() === pending.cancel!.hash.toLowerCase()) throw new Error('cancel receipt read unavailable')
		return null
	} })
	await f.internals.track(pending)
	assert.equal(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.status, 'sent')
	assert.equal(f.signatures(), before, 'a replacement receipt read failure does not create a second signature')
	assert.deepEqual(f.txm.clWithdrawFailureOf(CLIENT, request.paymentKey), { failures: [], cancelledFailures: [] })
	assert.ok(f.broadcasts.includes(raw), 'receipt read failure permits at most the same saved raw to be replayed')
	Object.assign(f.txm.provider(CHAIN), { getTransactionReceipt: getReceipt })
	const broadcastsBeforeStop = f.broadcasts.length
	f.txm.setClAdmission(undefined, () => ({ recheck: async () => { throw new Error('CL STOP recheck unavailable') }, close: noop }), true)
	await assert.rejects(f.internals.track(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!), /CL STOP recheck unavailable/)
	assert.equal(f.broadcasts.length, broadcastsBeforeStop, 'a STOP refusal blocks replay of the saved raw')
	assert.deepEqual(f.txm.clWithdrawFailureOf(CLIENT, request.paymentKey), { failures: [], cancelledFailures: [] })
	f.txm.setClAdmission(undefined, () => ({ recheck: async () => undefined, close: noop }), true)
	await f.internals.track(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!)
	const later = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.equal(f.signatures(), before, 'a pending cancellation is never signed a second time')
	assert.equal(later.cancel!.raw, raw)
	assert.ok(f.broadcasts.filter((value) => value === raw).length >= 2, 'the same saved raw may be replayed')
	assert.deepEqual(f.txm.clWithdrawFailureOf(CLIENT, request.paymentKey), { failures: [], cancelledFailures: [] })
})

test('an unidentified finalized nonce advance stays STUCK and does not become cancelled', async (t) => {
	const critical: string[] = []
	const f = managerFixture(t, (level, code) => { if (level === 'critical') critical.push(code) })
	const request = makeWithdraw()
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data)
	addRecord(f.txm, rec)
	Object.assign(f.txm.provider(CHAIN), { getTransactionCount: async (_address: string, tag: string) => tag === 'latest' ? 1 : 0 })
	await f.internals.track(rec)
	assert.equal(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.status, 'stuck')
	assert.equal(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.cancel, undefined)
	assert.deepEqual(f.txm.clWithdrawFailureOf(CLIENT, request.paymentKey), { failures: [], cancelledFailures: [] })
	assert.ok(critical.some((code) => code.startsWith('replaced:')))

	const g = managerFixture(t, (level, code) => { if (level === 'critical') critical.push(code) })
	const pendingRequest = makeWithdraw()
	const pendingRec = withdrawRecord(g.wallet, pendingRequest.paymentKey, pendingRequest.data)
	addRecord(g.txm, pendingRec)
	await g.internals.track(pendingRec)
	const pending = g.txm.get({ idempotencyKey: pendingRequest.paymentKey, client: CLIENT })!
	assert.ok(pending.cancel)
	g.transactions.set(pending.cancel!.hash, { hash: pending.cancel!.hash })
	Object.assign(g.txm.provider(CHAIN), { getTransactionCount: async (_address: string, tag: string) => tag === 'latest' ? 1 : 0 })
	const broadcastsBefore = g.broadcasts.length
	await g.internals.track(pending)
	assert.equal(g.txm.get({ idempotencyKey: pendingRequest.paymentKey, client: CLIENT })?.status, 'stuck')
	assert.equal(g.broadcasts.length, broadcastsBefore, 'a visible unfinalized cancellation does not override finalized nonce evidence')
	assert.deepEqual(g.txm.clWithdrawFailureOf(CLIENT, pendingRequest.paymentKey), { failures: [], cancelledFailures: [] })
	assert.ok(critical.some((code) => code.startsWith('cl-cancel-unproven:')))
})

test('a daily-budget block waits before signing or charging any zero fee', async (t) => {
	const alerts: string[] = []
	const f = managerFixture(t, (_level, code) => alerts.push(code))
	const request = makeWithdraw()
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data, { budgetWei: '50000', dailyBudgetWei: '100000' })
	addRecord(f.txm, rec)
	const signaturesBefore = f.signatures()
	const spendKey = `${new Date().toISOString().slice(0, 10)}:${CHAIN}:${f.wallet.address.toLowerCase()}`
	f.internals.spent.set(spendKey, 50_000n)
	await f.internals.track(rec)
	const waiting = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.equal(waiting.status, 'sent')
	assert.equal(waiting.cancel, undefined)
	assert.equal(f.signatures(), signaturesBefore, 'the budget-blocked cancellation is not signed')
	assert.equal(f.internals.spent.get(spendKey), 50_000n, 'a blocked cancellation does not enter a zero-fee accounting path')
	assert.ok(alerts.includes(`cl-cancel-budget:${rec.id}`))
})

test('an unknown finalized cancellation fee retains the reservation and is not recorded as zero', async (t) => {
	const f = managerFixture(t)
	const request = makeWithdraw()
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data, { budgetWei: '50000', dailyBudgetWei: '1000000' })
	addRecord(f.txm, rec)
	const spendKey = `${new Date().toISOString().slice(0, 10)}:${CHAIN}:${f.wallet.address.toLowerCase()}`
	f.internals.spent.set(spendKey, 50_000n)
	await f.internals.track(rec)
	const pending = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	const cancelHash = pending.cancel!.hash
	f.receipts.set(cancelHash, receipt(cancelHash, f.wallet.address, f.wallet.address, { gasPrice: undefined }))
	await f.internals.track(pending)
	const terminal = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.equal(terminal.status, 'cancelled')
	assert.equal(terminal.feeWei, undefined)
	assert.equal(terminal.budgetWei, '105000', 'original and additional cancellation reservation remain held')
	assert.equal(f.internals.spent.get(spendKey), 105_000n, 'unknown fees do not release the held reservation or add zero')

	const known = managerFixture(t)
	const knownRequest = makeWithdraw()
	const knownRec = withdrawRecord(known.wallet, knownRequest.paymentKey, knownRequest.data, { budgetWei: '50000', dailyBudgetWei: '1000000' })
	addRecord(known.txm, knownRec)
	const knownSpendKey = `${new Date().toISOString().slice(0, 10)}:${CHAIN}:${known.wallet.address.toLowerCase()}`
	known.internals.spent.set(knownSpendKey, 50_000n)
	await known.internals.track(knownRec)
	const knownPending = known.txm.get({ idempotencyKey: knownRequest.paymentKey, client: CLIENT })!
	const knownCancelHash = knownPending.cancel!.hash
	known.receipts.set(knownCancelHash, receipt(knownCancelHash, known.wallet.address, known.wallet.address))
	await known.internals.track(knownPending)
	const knownTerminal = known.txm.get({ idempotencyKey: knownRequest.paymentKey, client: CLIENT })!
	assert.equal(knownTerminal.feeWei, '105000')
	assert.equal(knownTerminal.budgetWei, '105000')
	assert.equal(known.internals.spent.get(knownSpendKey), 105_000n, 'terminal reconciliation releases both holds and books the known fee once')
})

test('a certain first-broadcast refusal of a signed withdrawal keeps the nonce reserved for the next tick', async (t) => {
	const f = managerFixture(t)
	let refuse = true
	Object.assign(f.txm.provider(CHAIN), {
		getTransactionCount: async () => 0,
		getTransaction: async () => null,
		broadcastTransaction: async (raw: string) => {
			f.broadcasts.push(raw)
			if (refuse) throw new Error('insufficient funds for gas * price + value')
			return { hash: Transaction.from(raw).hash! }
		},
	})
	const request = makeWithdraw()
	const send: SendRequest = {
		client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: [f.wallet.address], to: CL_WITHDRAW_TARGET,
		data: request.data, value: 0n, gasLimit: 200_000n, maxGas: 200_000n, idempotencyKey: request.paymentKey,
		maxInflightPerKey: 1, method: 'cl.withdrawNativeBatch', skipSimulation: true,
	}
	await assert.rejects(f.txm.send(send), /remains reserved after broadcast rejection/)
	const pending = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.equal(pending.status, 'sent')
	assert.equal(f.txm.inflightCount(CHAIN, f.wallet.address), 1)
	assert.equal(pending.nonce, 0)
	refuse = false
	pending.createdAt = new Date(Date.now() - 61_000).toISOString()
	f.internals.save(pending)
	await f.internals.track(pending)
	const next = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.ok(next.cancel, 'the next tracking tick starts a same-nonce replacement rather than freeing the nonce')
	assert.equal(next.nonce, pending.nonce)
})

async function serviceFixture(t: TestContext, onAlert: (level: string, code: string, message: string) => void = noop) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cl-s3-proof-')))
	let svc: SignerService | undefined
	t.after(() => { svc?.stop(); rmSync(dir, { recursive: true, force: true }) })
	const phrase = newMnemonic()
	const hd = HdRoot.fromEntropy(mnemonicToEntropyBytes(phrase))
	const keyring = new Keyring()
	keyring.load(hd, null)
	const registryBody = addArray(emptyRegistry(keyring.pmAddress, keyring.attestorAddress), hd, ARRAY, 2, [CHAIN])
	saveRegistry(join(dir, 'registry.json'), signRegistry(keyring, registryBody))
	keyring.wipe()
	hd.wipe()
	const password = randomBytes(24).toString('hex')
	writeFileSync(join(dir, 'vault.json'), await createVaultJson(mnemonicToEntropyBytes(phrase), password, 2 ** 12), { mode: 0o600 })
	const ledgerId = randomBytes(16).toString('hex')
	writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, clients: {
		[CLIENT]: { arrays: { [ARRAY]: { chains: [CHAIN], maxInflightPerKey: 8, allow: [] } } },
	} }))
	const ledgerInstanceId = initializeClAdmission(dir, { ledgerId })
	const config = {
		dataDir: dir, logDir: dir, adminSocket: join(dir, 'admin.sock'), policyFile: join(dir, 'policy.json'), rpc: {},
		chains: { [String(CHAIN)]: { rpcUrls: ['http://127.0.0.1:9'] } },
		gasKeeper: { enabled: false, intervalMs: 60_000, chains: {} }, clScopeStop: true,
		clAdmission: { ledgerId, ledgerInstanceId }, clWithdrawBatch: true,
		clSignerPool: { clusterTopUp: true, client: CLIENT, keyArray: ARRAY, contract: CL_WITHDRAW_TARGET, minWallets: 2, maxWallets: 2,
			growAtPending: 2, minGasBalanceWei: '1', maxGrantGasPriceWei: '20000000' },
		claimStopObservation: { client: CLIENT, array: ARRAY, chainId: CHAIN, projectionFile: join(dir, 'stop.json'),
			writerLeaseFile: join(dir, 'lease'), challengeSocket: join(dir, 'challenge.sock'), expectedUid: process.getuid!(), expectedGid: process.getgid!() },
	}
	writeFileSync(join(dir, 'config.json'), JSON.stringify(config))
	const ingress = { isListening: () => true }
	const alerter = { send: (level: string, code: string, message: string) => onAlert(level, code, message) } as unknown as Alerter
	svc = new SignerService(loadConfig(join(dir, 'config.json')), alerter, ingress as never)
	return { svc, dir }
}

type ServiceInternals = {
	clAdmission: ClAdmission
	txm: TxManager
	clPool: { assessWallets(): Promise<{ wallets: string[]; complete: boolean }> }
	clCluster: { run(key: string, run: (wallet: string, lease: never) => Promise<unknown>, accepts?: (wallet: string) => boolean): Promise<unknown> }
	clWithdrawQueued: Map<string, { fingerprint: string; phase: 'queued' | 'signing' }>
	policy: { checkCall: (...args: unknown[]) => unknown }
	clPolicyShape(): { guarded: boolean; batch: boolean }
	openClStop: (...args: unknown[]) => { recheck(): Promise<void>; close(): void }
	runClChild(job: unknown, work: ScopeWork): Promise<{ request: SendRequest; limits: ReadonlyMap<string, bigint> } | undefined>
}

function guardedJob(wallet: string, id: string) {
	const source = { blockNumber: 100, withdrawalIndex: 1, beneficiary: wallet }
	const eventKey = keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [source.blockNumber, source.withdrawalIndex]))
	const data = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [eventKey], [wallet]])
	const call = { array: ARRAY, to: CL_WITHDRAW_TARGET, data, sources: [source] }
	const parent = { client: CLIENT, paymentKey: `vdr-settle:${keccak256(data)}`, fingerprint: clJobFingerprint(call) }
	return { ...parent, childId: id, indexes: [0], call }
}

test('both new proof methods expose deduplicated original failures and strict cancelled subsets; old RPC shapes stay fixed', async (t) => {
	const { svc } = await serviceFixture(t)
	const internal = svc as unknown as ServiceInternals
	const parent = { paymentKey: `vdr-settle:0x${'11'.repeat(32)}`, requestFingerprint: `0x${'22'.repeat(32)}` }
	internal.clAdmission.noteCancelledHash({ client: CLIENT, paymentKey: parent.paymentKey }, HASH_A)
	internal.clAdmission.noteCancelledHash({ client: CLIENT, paymentKey: parent.paymentKey }, HASH_A)
	internal.clAdmission.jobStatus = (() => ({ status: 'HELD', rows: [
		{ eventKey: `0x${'01'.repeat(32)}`, status: 'HELD', txHash: HASH_A },
		{ eventKey: `0x${'02'.repeat(32)}`, status: 'HELD', txHash: HASH_A },
	] })) as typeof internal.clAdmission.jobStatus
	const settlement = svc.getClPaymentProof(CLIENT, parent, true) as { failures: string[]; cancelledFailures: string[]; rows: { reason?: string }[] }
	assert.deepEqual(settlement.failures, [HASH_A])
	assert.deepEqual(settlement.cancelledFailures, [HASH_A])
	assert.ok(settlement.cancelledFailures.every((hash) => settlement.failures.includes(hash)))
	assert.deepEqual(settlement.rows.map((row) => row.reason), ['cancelled', 'cancelled'])
	assert.equal('lastFailure' in settlement, false, 'a finalized cancellation is not a signer lastFailure')
	assert.equal('blockNumber' in (settlement as object), false)
	internal.clAdmission.noteFailure({ client: CLIENT, paymentKey: parent.paymentKey }, 'transient admission failure')
	// This shape-only case models explicitly imported legacy owner evidence; SQLite owner/hash binding is covered by the real signer matrix.
	internal.clAdmission.jobRowProjectionEvidence = () => ({source:'legacy',owner:{client:CLIENT,paymentKey:parent.paymentKey}})
	internal.clAdmission.jobStatus = (() => ({ status: 'SETTLED', rows: [
		{ eventKey: `0x${'01'.repeat(32)}`, status: 'PAID', txHash: HASH_A },
	] })) as typeof internal.clAdmission.jobStatus
	const settledProof = svc.getClPaymentProof(CLIENT, parent, true) as { failures: string[]; cancelledFailures: string[]; lastFailure?: unknown }
	assert.deepEqual(settledProof.failures, [HASH_A])
	assert.deepEqual(settledProof.cancelledFailures, [HASH_A], 'settled filtering retains the cancelled subset')
	assert.equal('lastFailure' in settledProof, false)
	const oldPayment = svc.getClPayment(CLIENT, parent, true) as Record<string, unknown>
	assert.deepEqual(Object.keys(oldPayment).sort(), ['admissionVersion', 'paymentKey', 'requestFingerprint', 'rows', 'status'])
	const emptyParent = { paymentKey: `vdr-settle:0x${'53'.repeat(32)}`, requestFingerprint: `0x${'64'.repeat(32)}` }
	const emptySettlement = svc.getClPaymentProof(CLIENT, emptyParent, true) as { failures: string[]; cancelledFailures: string[] }
	assert.deepEqual(emptySettlement.failures, [])
	assert.deepEqual(emptySettlement.cancelledFailures, [])
	const emptyWithdrawIdentity = makeWithdraw()
	const emptyWithdrawal = svc.getClWithdrawProof(CLIENT, { paymentKey: emptyWithdrawIdentity.paymentKey }, true) as { failures: string[]; cancelledFailures: string[] }
	assert.deepEqual(emptyWithdrawal.failures, [])
	assert.deepEqual(emptyWithdrawal.cancelledFailures, [])

	const withdraw = makeWithdraw()
	const sender = randomWallet()
	const record = withdrawRecord(sender, withdraw.paymentKey, withdraw.data, { status: 'cancelled', budgetWei: '1' })
	;(internal.txm as unknown as ManagerInternals).save(record)
	;(internal.txm as unknown as { noteClWithdrawFailure(record: TxRecord, hash: string, cancelled: boolean): void }).noteClWithdrawFailure(record, HASH_B, true)
	;(internal.txm as unknown as { noteClWithdrawFailure(record: TxRecord, hash: string, cancelled: boolean): void }).noteClWithdrawFailure(record, HASH_B, true)
	const withdrawal = svc.getClWithdrawProof(CLIENT, { paymentKey: withdraw.paymentKey }, true) as { status: string; failures: string[]; cancelledFailures: string[] }
	assert.equal(withdrawal.status, 'UNKNOWN')
	assert.deepEqual(withdrawal.failures, [HASH_B])
	assert.deepEqual(withdrawal.cancelledFailures, [HASH_B])
	assert.ok(withdrawal.cancelledFailures.every((hash) => withdrawal.failures.includes(hash)))
	assert.equal('lastFailure' in withdrawal, false, 'a finalized cancellation does not populate the refusal/last-failure channel')
	internal.clWithdrawQueued.set(`${CLIENT}\n${withdraw.paymentKey}`, { fingerprint: 'same-request', phase: 'signing' })
	const signing = svc.getClWithdrawProof(CLIENT, { paymentKey: withdraw.paymentKey }, true) as { status: string; failures: string[]; cancelledFailures: string[] }
	assert.equal(signing.status, 'SIGNING', 'a same-key retry takes status priority without erasing terminal failures')
	assert.deepEqual(signing.failures, [HASH_B])
	assert.deepEqual(signing.cancelledFailures, [HASH_B])
	internal.clWithdrawQueued.delete(`${CLIENT}\n${withdraw.paymentKey}`)
	assert.equal(/blockNumber|cancelHash/.test(JSON.stringify(withdrawal)), false)
	const oldWithdraw = svc.getClWithdraw(CLIENT, { paymentKey: withdraw.paymentKey }, true) as Record<string, unknown>
	assert.deepEqual(Object.keys(oldWithdraw).sort(), ['admissionVersion', 'blockNumber', 'epoch', 'from', 'hash', 'nonce', 'paymentKey', 'status'])
	assert.equal('failures' in oldWithdraw, false)
	assert.equal('cancelledFailures' in oldWithdraw, false)
})

test('both proofs fail closed above 15 KiB instead of truncating', async (t) => {
	const { svc } = await serviceFixture(t)
	const internal = svc as unknown as ServiceInternals
	const parent = { paymentKey: `vdr-settle:0x${'31'.repeat(32)}`, requestFingerprint: `0x${'42'.repeat(32)}` }
	internal.clAdmission.jobStatus = (() => ({ status: 'PENDING', rows: Array.from({ length: 500 }, (_, index) => ({
		eventKey: `0x${index.toString(16).padStart(64, '0')}`, status: 'PENDING',
	})) })) as typeof internal.clAdmission.jobStatus
	assert.throws(() => svc.getClPaymentProof(CLIENT, parent, true), (error: unknown) =>
		error instanceof SignerError && error.code === ErrorCode.INTERNAL && (error.data as { reason?: unknown } | undefined)?.reason === 'proof_too_large')

	const withdraw = makeWithdraw()
	const validFrom = Wallet.createRandom().address
	const txm = internal.txm as unknown as { clWithdrawRecord(client: string, key: string): { trusted: boolean; record?: TxRecord } }
	const old = txm.clWithdrawRecord.bind(internal.txm)
	;(txm as unknown as { clWithdrawRecord: typeof txm.clWithdrawRecord }).clWithdrawRecord = () => ({
		trusted: true, record: { status: 'mined', hash: `0x${'91'.repeat(9000)}`, from: validFrom, nonce: 1 } as TxRecord,
	})
	assert.throws(() => svc.getClWithdrawProof(CLIENT, { paymentKey: withdraw.paymentKey }, true), (error: unknown) =>
		error instanceof SignerError && error.code === ErrorCode.INTERNAL && (error.data as { reason?: unknown } | undefined)?.reason === 'proof_too_large')
	;(txm as unknown as { clWithdrawRecord: typeof txm.clWithdrawRecord }).clWithdrawRecord = old
})

test('settlement retries exclude a cancelled wallet, permit it with an alert only when no alternate qualifies, and reverted retries do not exclude it', async (t) => {
	const alerts: string[] = []
	const { svc } = await serviceFixture(t, (_level, code, message) => alerts.push(`${code}:${message}`))
	const internal = svc as unknown as ServiceInternals
	const original = Wallet.createRandom().address
	const alternate = Wallet.createRandom().address
	const job = guardedJob(original, `0x${randomBytes(32).toString('hex')}`)
	internal.clAdmission.isQueued = (() => true) as typeof internal.clAdmission.isQueued
	internal.openClStop = () => ({ recheck: async () => undefined, close: noop })
	internal.policy.checkCall = () => ({ maxGas: '200000', method: 'settleNodeRewardsGuarded', args: [], grant: { maxInflightPerKey: 1 } })
	internal.clPool.assessWallets = async () => ({ wallets: [original, alternate], complete: true })
	;(internal.txm as unknown as { getTrustedTransaction(client: string, key: string): unknown }).getTrustedTransaction = () => ({ status: 'cancelled', from: original })
	;(internal.txm as unknown as { estimateClGas(request: SendRequest, wallets: readonly string[]): Promise<{ limits: ReadonlyMap<string, bigint>; allOverCap: boolean }> }).estimateClGas = async (_request, wallets) => ({
		limits: new Map(wallets.map((wallet) => [wallet, 100_000n])), allOverCap: false,
	})
	const excluded = await internal.runClChild(job, passWork)
	assert.deepEqual([...excluded!.limits.keys()], [alternate])
	assert.equal(alerts.length, 0)

	internal.clPool.assessWallets = async () => ({ wallets: [original], complete: true })
	const reused = await internal.runClChild(job, passWork)
	assert.deepEqual([...reused!.limits.keys()], [original])
	assert.ok(alerts.some((entry) => entry.includes('no other eligible CL wallet')))
	const reuseAlerts = alerts.filter((entry) => entry.includes('no other eligible CL wallet')).length
	internal.clPool.assessWallets = async () => ({ wallets: [original], complete: false })
	await assert.rejects(internal.runClChild(job, passWork), /awaits an eligible signing wallet/)
	assert.equal(alerts.filter((entry) => entry.includes('no other eligible CL wallet')).length, reuseAlerts,
		'incomplete wallet assessment cannot prove that reusing the cancelled wallet is necessary')

	;(internal.txm as unknown as { getTrustedTransaction(client: string, key: string): unknown }).getTrustedTransaction = () => ({ status: 'reverted', from: original })
	internal.clPool.assessWallets = async () => ({ wallets: [original, alternate], complete: true })
	const reverted = await internal.runClChild(job, passWork)
	assert.deepEqual([...reverted!.limits.keys()], [original, alternate], 'a reverted payment does not exclude the original wallet')

	const retry = managerFixture(t)
	const retryData = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [HASH_A], [retry.wallet.address]])
	const retryKey = `vdr-settle:${keccak256(retryData)}`
	const reservation = { client: CLIENT, paymentKey: retryKey, fingerprint: HASH_B, childId: retryKey }
	const terminal = withdrawRecord(retry.wallet, retryKey, retryData, {
		status: 'cancelled', clReservation: reservation,
		requestHash: requestFingerprint({ array: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data: retryData, value: 0n, gasLimit: 200_000n }),
	})
	addRecord(retry.txm, terminal)
	retry.txm.setClAdmission({ isQueued: () => true, walletHasUncertainClaim: () => false, beginSigning: noop, recordSigned: noop, clearLastFailure: noop } as never,
		() => ({ recheck: async () => undefined, close: noop }), true)
	const retryRequest: SendRequest = {
		client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: [retry.wallet.address], to: CL_WITHDRAW_TARGET, data: retryData, value: 0n,
		gasLimit: 200_000n, maxGas: 200_000n, idempotencyKey: retryKey, maxInflightPerKey: 1, method: 'settleNodeRewardsGuarded',
		clReservation: reservation, clGasLimits: new Map([[retry.wallet.address, 200_000n]]), skipSimulation: true,
	}
	assert.equal((await retry.txm.send(retryRequest)).status, 'sent', 'a queued child may retry the same signed content after its terminal cancellation')

	const blocked = managerFixture(t)
	const blockedData = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [HASH_A], [blocked.wallet.address]])
	const blockedKey = `vdr-settle:${keccak256(blockedData)}`
	const blockedReservation = { ...reservation, paymentKey: blockedKey, childId: blockedKey }
	addRecord(blocked.txm, withdrawRecord(blocked.wallet, blockedKey, blockedData, {
		status: 'cancelled', clReservation: blockedReservation,
		requestHash: requestFingerprint({ array: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data: blockedData, value: 0n, gasLimit: 200_000n }),
	}))
	blocked.txm.setClAdmission({ isQueued: () => false } as never, () => ({ recheck: async () => undefined, close: noop }), true)
	await assert.rejects(blocked.txm.send({ ...retryRequest, candidates: [blocked.wallet.address], to: CL_WITHDRAW_TARGET, data: blockedData,
		idempotencyKey: blockedKey, clReservation: blockedReservation, clGasLimits: new Map([[blocked.wallet.address, 200_000n]]) }),
	/CL request has unresolved or terminal previously signed history/)
	assert.equal(blocked.signatures(), 0, 'a cancelled child not durably queued cannot pass the re-sign gate')

	const mismatch = managerFixture(t)
	const mismatchData = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [HASH_B], [mismatch.wallet.address]])
	const mismatchKey = `vdr-settle:${keccak256(mismatchData)}`
	const mismatchReservation = { ...reservation, paymentKey: mismatchKey, childId: mismatchKey }
	addRecord(mismatch.txm, withdrawRecord(mismatch.wallet, mismatchKey, mismatchData, {
		status: 'cancelled', clReservation: mismatchReservation,
		requestHash: requestFingerprint({ array: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data: mismatchData, value: 0n, gasLimit: 200_000n }),
	}))
	mismatch.txm.setClAdmission({ isQueued: () => true, walletHasUncertainClaim: () => false, beginSigning: noop, recordSigned: noop, clearLastFailure: noop } as never,
		() => ({ recheck: async () => undefined, close: noop }), true)
	await assert.rejects(mismatch.txm.send({ ...retryRequest, candidates: [mismatch.wallet.address], data: retryData,
		idempotencyKey: mismatchKey, clReservation: mismatchReservation, clGasLimits: new Map([[mismatch.wallet.address, 200_000n]]) }),
	/CL request has unresolved or terminal previously signed history/)
	assert.equal(mismatch.signatures(), 0, 'queued terminal history cannot authorize different content under the same key')
})

test('withdraw retries exclude the cancelled wallet and alert before reusing it as the only eligible wallet', async (t) => {
	const alerts: string[] = []
	const { svc } = await serviceFixture(t, (_level, code, message) => alerts.push(`${code}:${message}`))
	const internal = svc as unknown as ServiceInternals
	const original = randomWallet()
	const alternate = Wallet.createRandom().address
	const acceptedPredicates: Array<(wallet: string) => boolean> = []
	const runCallbacks: Array<(wallet: string, lease: never) => Promise<unknown>> = []
	const sentRequests: SendRequest[] = []
	internal.clPolicyShape = () => ({ guarded: true, batch: true })
	internal.openClStop = () => ({ recheck: async () => undefined, close: noop })
	internal.policy.checkCall = () => ({ maxGas: '200000', method: 'cl.withdrawNativeBatch', args: [], grant: {
		maxInflightPerKey: 1, maxGasPriceGwei: { [String(CHAIN)]: 0.03 }, dailyGasBudgetWei: { [String(CHAIN)]: '700000' },
	} })
	;(internal.txm as unknown as { send(request: SendRequest): Promise<unknown> }).send = async (request) => { sentRequests.push(request); return {} }
	internal.clCluster = { run: (_key, run, accepts = () => true) => { runCallbacks.push(run); acceptedPredicates.push(accepts); return Promise.resolve() } }
	internal.clPool.assessWallets = async () => ({ wallets: [original.address, alternate], complete: true })
	const first = makeWithdraw()
	const firstRec = withdrawRecord(original, first.paymentKey, first.data, { status: 'cancelled' })
	;(internal.txm as unknown as ManagerInternals).save(firstRec)
	;(internal.txm as unknown as { noteClWithdrawFailure(record: TxRecord, hash: string, cancelled: boolean): void }).noteClWithdrawFailure(firstRec, firstRec.hash, true)
	await svc.acceptClWithdraw(CLIENT, { keyArray: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data: first.data, value: '0', idempotencyKey: first.paymentKey,
		clWithdrawRows: [first.row], admissionVersion: CL_WITHDRAW_VERSION } as never, {} as unknown as VerifiedClRequest, passWork)
	assert.equal(acceptedPredicates[0]!(original.address), false)
	assert.equal(acceptedPredicates[0]!(alternate), true)
	await runCallbacks[0]!(alternate, { occupy: noop } as never)
	assert.equal(sentRequests[0]!.dailyBudgetWei, 700_000n, 'the withdrawal signer request carries the configured daily budget into replacement accounting')

	const onlyOriginal = makeWithdraw(Wallet.createRandom().address, 2)
	const secondRec = withdrawRecord(original, onlyOriginal.paymentKey, onlyOriginal.data, { status: 'cancelled' })
	;(internal.txm as unknown as ManagerInternals).save(secondRec)
	;(internal.txm as unknown as { noteClWithdrawFailure(record: TxRecord, hash: string, cancelled: boolean): void }).noteClWithdrawFailure(secondRec, secondRec.hash, true)
	internal.clPool.assessWallets = async () => ({ wallets: [original.address], complete: true })
	await svc.acceptClWithdraw(CLIENT, { keyArray: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data: onlyOriginal.data, value: '0', idempotencyKey: onlyOriginal.paymentKey,
		clWithdrawRows: [onlyOriginal.row], admissionVersion: CL_WITHDRAW_VERSION } as never, {} as unknown as VerifiedClRequest, passWork)
	assert.equal(acceptedPredicates[1]!(original.address), true)
	assert.ok(alerts.some((entry) => entry.includes('no other eligible CL wallet')))
	const reuseAlerts = alerts.filter((entry) => entry.includes('no other eligible CL wallet')).length
	const uncertain = makeWithdraw(Wallet.createRandom().address, 3)
	const uncertainRec = withdrawRecord(original, uncertain.paymentKey, uncertain.data, { status: 'cancelled' })
	;(internal.txm as unknown as ManagerInternals).save(uncertainRec)
	;(internal.txm as unknown as { noteClWithdrawFailure(record: TxRecord, hash: string, cancelled: boolean): void }).noteClWithdrawFailure(uncertainRec, uncertainRec.hash, true)
	internal.clPool.assessWallets = async () => ({ wallets: [original.address], complete: false })
	await svc.acceptClWithdraw(CLIENT, { keyArray: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data: uncertain.data, value: '0', idempotencyKey: uncertain.paymentKey,
		clWithdrawRows: [uncertain.row], admissionVersion: CL_WITHDRAW_VERSION } as never, {} as unknown as VerifiedClRequest, passWork)
	assert.equal(acceptedPredicates[2]!(original.address), false, 'an incomplete wallet assessment cannot trigger original-wallet reuse')
	assert.equal(alerts.filter((entry) => entry.includes('no other eligible CL wallet')).length, reuseAlerts)
})
