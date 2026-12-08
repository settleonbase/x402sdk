import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { AbiCoder, getAddress, Interface, Transaction, Wallet, keccak256 } from 'ethers'
import type { Alerter } from '../src/alerts'
import type { AuditLog } from '../src/audit'
import { CL_CHAIN_ID, CL_WITHDRAW_BATCH_SIGNATURE, CL_WITHDRAW_TARGET, ClAdmission, clJobFingerprint, clJobSourceRows, initializeClAdmission } from '../src/clAdmission'
import { loadConfig } from '../src/config'
import { ErrorCode, SignerError } from '../src/errors'
import { HdRoot, mnemonicToEntropyBytes, newMnemonic } from '../src/hd'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, saveRegistry, signRegistry } from '../src/registry'
import { SignerService } from '../src/service'
import { CL_SCOPE, type ScopeWork } from '../src/clScopeStop'
import type { VerifiedClRequest } from '../src/clPaymentIngress'
import { createVaultJson } from '../src/vault'
import { clWithdrawFingerprint, clWithdrawKey, CL_WITHDRAW_VERSION } from '../src/clWithdrawAdmission'
import { TxManager, requestFingerprint, verifiedClWithdrawGasRefusal, type SendRequest, type TxRecord } from '../src/txManager'
import { WalletCluster } from '../src/walletCluster'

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

function withdrawProof(svc: SignerService, client: string, params: { paymentKey: unknown }, trusted: boolean): Record<string, unknown> {
	return svc.getClWithdrawProof(client,params,trusted) as Record<string,unknown>
}
function paymentProof(svc: SignerService, client: string, params: { paymentKey: unknown; requestFingerprint: unknown }, trusted: boolean): Record<string, unknown> {
	return svc.getClPaymentProof(client,params,trusted) as Record<string,unknown>
}
function field<T>(target: unknown, name: string): T | undefined {
	if (!target || typeof target !== 'object') return undefined
	return (target as Record<string,unknown>)[name] as T | undefined
}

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

function makeWithdrawBatch() {
	const recipients = [Wallet.createRandom().address,Wallet.createRandom().address]
	const rows = recipients.map((to,index) => ({ blockNumber: 140,withdrawalIndex:index + 1,to,amountWei:String(9 + index) }))
	const data = batch.encodeFunctionData('withdrawNativeBatch',[recipients,rows.map((row) => BigInt(row.amountWei))])
	const paymentKey = clWithdrawKey(CHAIN,CL_WITHDRAW_TARGET,rows.map((row) => ({ ...row,amountWei:BigInt(row.amountWei) })))
	return { recipients,rows,data,paymentKey }
}

function useOpenTestClScope(txm:TxManager):void {
	const internals = txm as unknown as { clStop?: { withWork<T>(route:unknown,dispatch:(work?:ScopeWork)=>Promise<T>):Promise<T>; hasIntent(key:string):boolean } }
	internals.clStop = { withWork:async (_route,dispatch) => dispatch(passWork),hasIntent:() => false }
}

async function actualVerifiedWithdrawRefusal(txm: TxManager, request: SendRequest, wallet: string): Promise<unknown> {
	assert.ok(request.candidates?.some((candidate) => candidate.toLowerCase() === wallet.toLowerCase()),'the comparison uses the wallet leased for this send')
	const provider = txm.provider(request.chainId) as unknown as {
		getBlock(tag:string):Promise<{number:number;hash:string;gasLimit:bigint}>
		getTransactionCount(address:string,tag:string):Promise<number>
		getBalance(address:string):Promise<bigint>
		send(method:string,params:unknown[]):Promise<unknown>
	}
	provider.getTransactionCount = async () => 0
	provider.getBalance = async () => 10n ** 30n
	provider.getBlock = async () => ({number:777,hash:'0x' + 'ab'.repeat(32),gasLimit:5_000_000n})
	let capped = true
	provider.send = async (method) => {
		if (method === 'eth_estimateGas') return '0x186a1'
		if (method === 'eth_call' && capped) { capped = false; throw {code:'CALL_EXCEPTION',data:'0x'} }
		return '0x'
	}
	const internals = txm as unknown as { clStop?: { withWork<T>(route:unknown,dispatch:(work?:ScopeWork)=>Promise<T>):Promise<T>; hasIntent(key:string):boolean } }
	const originalStop = internals.clStop
	internals.clStop = { withWork: async (_route,dispatch) => dispatch(passWork),hasIntent:() => false }
	try { return await TxManager.prototype.send.call(txm,request) }
	catch (error) {
		if (!(error instanceof SignerError) || error.code !== ErrorCode.POLICY_DENIED ||
			(error.data as {reason?:unknown} | undefined)?.reason !== 'gas_limit_exceeded') {
			throw new Error(`real TxManager.send did not produce the verified gas-limit refusal: ${error instanceof Error ? `${error.name}: ${error.message} ${JSON.stringify((error as SignerError).data)}` : String(error)}`)
		}
		assert.ok(verifiedClWithdrawGasRefusal(error),'the actual TxManager.send error retains its private WeakMap registration')
		throw error
	} finally { internals.clStop = originalStop }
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
	return { svc, dir, password }
}

type ServiceInternals = {
	clAdmission: ClAdmission
	txm: TxManager
	keyring: Keyring
	registrySet(): Set<string>
	clPool: { assessWallets(): Promise<{ wallets: string[]; complete: boolean }>; matches(...args: unknown[]): boolean }
	gasKeeper: { readClusterBalance(address:string):Promise<bigint> }
	clWalletCompletion(wallet:string):Promise<void>
	admitClusterWallet(pool:unknown,cluster:unknown,wallet:string):Promise<void>
	clCluster: { run(key: string, run: (wallet: string, lease: never) => Promise<unknown>, accepts?: (wallet: string) => boolean): Promise<unknown> }
	clStop: { withWork(scope: unknown, run: (work: ScopeWork | null) => Promise<unknown>): Promise<unknown>; hasIntent(key: string): boolean }
	clWithdrawQueued: Map<string, { fingerprint: string; phase: 'queued' | 'signing'; client?:string; paymentKey?:string }>
	policy: { checkCall: (...args: unknown[]) => unknown }
	clPolicyShape(): { guarded: boolean; batch: boolean }
	openClStop: (...args: unknown[]) => { recheck(): Promise<void>; close(): void }
	runClChild(job: unknown, work: ScopeWork): Promise<{ request: SendRequest; limits: ReadonlyMap<string, bigint>; atCeiling?: boolean } | undefined>
	sendClChild(job: unknown, plan: { request: SendRequest; limits: ReadonlyMap<string,bigint>; atCeiling?: boolean }): Promise<void>
}

function guardedJob(wallet: string, id: string) {
	const source = { blockNumber: 100, withdrawalIndex: 1, beneficiary: wallet }
	const eventKey = keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [source.blockNumber, source.withdrawalIndex]))
	const data = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [eventKey], [wallet]])
	const call = { array: ARRAY, to: CL_WITHDRAW_TARGET, data, sources: [source] }
	const parent = { client: CLIENT, paymentKey: `vdr-settle:${keccak256(data)}`, fingerprint: clJobFingerprint(call) }
	return { ...parent, childId: id, indexes: [0], call }
}

test('settlement gas closure requires full evidence and real send simulates the selected gas before signing', async (t) => {
	const { svc, password } = await serviceFixture(t)
	const internal = svc as unknown as ServiceInternals
	await svc.unlock(password)
	const wallets = [...internal.registrySet()].filter((address) => internal.keyring.info(address)?.array === ARRAY)
	const wallet = wallets[0]!
	const alternateWallet = wallets[1]!
	internal.openClStop = () => ({ recheck: async () => undefined, close: noop })
	internal.policy.checkCall = () => ({ maxGas: '170000', method: 'settleNodeRewardsGuarded', args: [], grant: { maxInflightPerKey: 1 } })
	internal.clPool.assessWallets = async () => ({ wallets: [wallet], complete: true })
	internal.clAdmission.splitOrHold = () => { throw new Error('production S6 gas refusal must not call splitOrHold') }
	let sequence = 0
	const addJob = (count = 2) => {
		const base = 300 + sequence++ * 10
		const sources = Array.from({ length: count },(_,index) => ({ blockNumber: base + index, withdrawalIndex: index + 1, beneficiary: randomWallet().address }))
		const keys = sources.map(({ blockNumber, withdrawalIndex }) => keccak256(AbiCoder.defaultAbiCoder().encode(['uint256','uint256'],[blockNumber,withdrawalIndex])))
		const data = guarded.encodeFunctionData('settleNodeRewardsGuarded', [sources.map((_,index) => BigInt(5 + index)),sources.map((_,index) => BigInt(index + 1)),keys,sources.map((row) => row.beneficiary)])
		const call = { array: ARRAY, to: CL_WITHDRAW_TARGET, data, sources }
		const parent = { client: CLIENT, paymentKey: `vdr-settle:${keccak256(data)}`, fingerprint: clJobFingerprint(call) }
		internal.clAdmission.acceptJob(parent,call,clJobSourceRows(data,sources).rows)
		return { parent, job: internal.clAdmission.nextJobs(100).map(({ job }) => job).find((job) => job.paymentKey === parent.paymentKey)!, keys }
	}
	const txInternals = internal.txm as unknown as {
		estimateClGas(request: SendRequest, candidates: readonly string[]): Promise<{ limits: ReadonlyMap<string, bigint>; allOverCap: boolean; allEstimateFailed?: boolean; failureReason?: string }>
		canCloseClGas(reservation: { client: string; paymentKey: string; fingerprint: string; childId?: string }): boolean
	}
	const over = addJob()
	txInternals.estimateClGas = async () => ({ limits: new Map(), allOverCap: true })
	txInternals.canCloseClGas = () => true
	assert.equal(await internal.runClChild(over.job,passWork),undefined)
	assert.deepEqual(internal.clAdmission.gasLimitRefusals(CLIENT,over.parent.paymentKey,over.parent.fingerprint),[
		{ code: -32003, reason: 'gas_limit_exceeded', eventKeys: over.keys },
	])
	assert.equal(internal.clAdmission.nextJobs(100).some(({ job }) => job.paymentKey === over.parent.paymentKey),false)

	const incomplete = addJob()
	internal.clPool.assessWallets = async () => ({ wallets: [wallet], complete: false })
	await assert.rejects(internal.runClChild(incomplete.job,passWork),/awaits an eligible signing wallet/)
	assert.deepEqual(internal.clAdmission.gasLimitRefusals(CLIENT,incomplete.parent.paymentKey,incomplete.parent.fingerprint),[],
		'negative control: removing eligible.complete would falsely close this child')

	const blockedByRead = addJob()
	internal.clPool.assessWallets = async () => ({ wallets:[wallet],complete:false,readFailures:[{wallet:alternateWallet,stage:'redeem-role-read'}] })
	txInternals.estimateClGas = async () => ({ limits:new Map(),allOverCap:true })
	await assert.rejects(internal.runClChild(blockedByRead.job,passWork),(error:unknown) => {
		assert.ok(error instanceof SignerError)
		assert.equal((error.data as {clLastFailure?:unknown}).clLastFailure,true)
		assert.equal((error.data as {clFailureKind?:unknown}).clFailureKind,'O1')
		return true
	})
	assert.deepEqual(internal.clAdmission.gasLimitRefusals(CLIENT,blockedByRead.parent.paymentKey,blockedByRead.parent.fingerprint),[],
		'a candidate read fault blocks the full settlement estimate and is reported as O1, never as gas-limit evidence')

	const equality = addJob()
	internal.clPool.assessWallets = async () => ({ wallets: [wallet], complete: true })
	txInternals.estimateClGas = async () => ({ limits: new Map([[wallet,170_000n]]), allOverCap: false })
	const ordinaryMulti = await internal.runClChild(equality.job,passWork)
	assert.ok(ordinaryMulti,'estimate equal to ceiling sends a plan')
	assert.equal(field<boolean>(ordinaryMulti?.request,'uncappedSimulation'),undefined,'ordinary multi-row settlement keeps the selected send gas in its signed simulation')
	assert.deepEqual(internal.clAdmission.gasLimitRefusals(CLIENT,equality.parent.paymentKey,equality.parent.fingerprint),[])

	const single = addJob(1)
	txInternals.estimateClGas = async () => ({ limits: new Map(), allOverCap: true })
	const atCeiling = await internal.runClChild(single.job,passWork)
	assert.equal(atCeiling?.atCeiling,true)
	assert.deepEqual([...atCeiling!.limits].map(([address,gas]) => [address.toLowerCase(),gas]),[[wallet.toLowerCase(),170_000n]],'single-row send plan pins the effective cap exactly')
	assert.equal(field<boolean>(atCeiling?.request,'uncappedSimulation'),true,'the settlement send plan keeps required simulation but omits the policy gas cap')

	const txInternalsSend = internal.txm as unknown as { provider(chainId:number): object; clStop: unknown; keyring: Keyring }
	const provider = txInternalsSend.provider(CHAIN) as unknown as {
		call(tx:{gasLimit?:bigint}):Promise<unknown>; getFeeData():Promise<unknown>; getBalance(address:string):Promise<bigint>;
		getTransactionCount(address:string,tag:string):Promise<number>; broadcastTransaction(raw:string):Promise<{hash:string}>
	}
	const simulatedGas: (bigint | undefined)[] = []
	let failSimulation = false
	let signatures = 0
	let broadcasts = 0
	const sign = txInternalsSend.keyring.signTransaction.bind(txInternalsSend.keyring)
	txInternalsSend.keyring.signTransaction = ((...args: Parameters<Keyring['signTransaction']>) => { signatures++; return sign(...args) }) as Keyring['signTransaction']
	provider.call = async (tx) => {
		simulatedGas.push(tx.gasLimit)
		if (failSimulation) { failSimulation = false; throw Object.assign(new Error('simulated rollback'),{ code:'CALL_EXCEPTION',data:'0xdeadbeef' }) }
		return '0x'
	}
	provider.getFeeData = async () => ({ gasPrice:2n,maxFeePerGas:2n,maxPriorityFeePerGas:1n })
	provider.getBalance = async () => 10n ** 30n
	provider.getTransactionCount = async () => 0
	provider.broadcastTransaction = async (raw) => { broadcasts++; return { hash:Transaction.from(raw).hash! } }
	txInternalsSend.clStop = { withWork: async (_scope:unknown, run:(work:ScopeWork)=>unknown) => run(passWork) }
	let sendWallet = wallet
	;(internal as unknown as { clCluster:{ run(id:string,run:(wallet:string,lease:never)=>Promise<unknown>):Promise<unknown> } }).clCluster = {
		run: async (_id,run) => run(sendWallet,{ id:'gas-test-lease',occupy:noop } as never),
	}
	const rollback = addJob(1)
	internal.clPool.assessWallets = async () => ({ wallets:[alternateWallet],complete:true })
	sendWallet = alternateWallet
	txInternals.estimateClGas = async () => ({ limits:new Map(),allOverCap:true })
	const rollbackPlan = await internal.runClChild(rollback.job,passWork)
	assert.ok(rollbackPlan)
	const beforeRollbackSignatures = signatures
	const beforeRollbackBroadcasts = broadcasts
	failSimulation = true
	await assert.rejects(internal.sendClChild(rollback.job,rollbackPlan!))
	assert.equal(simulatedGas.at(-1),undefined)
	assert.equal(signatures,beforeRollbackSignatures,'a true settlement rollback is not signed')
	assert.equal(broadcasts,beforeRollbackBroadcasts,'a true settlement rollback is not broadcast')

	const sendMulti = addJob()
	internal.clPool.assessWallets = async () => ({ wallets:[wallet],complete:true })
	sendWallet = wallet
	txInternals.estimateClGas = async () => ({ limits:new Map([[getAddress(wallet),170_000n]]),allOverCap:false })
	const multiPlan = await internal.runClChild(sendMulti.job,passWork)
	assert.ok(multiPlan)
	const beforeMultiSignatures = signatures
	failSimulation = true
	await assert.rejects(internal.sendClChild(sendMulti.job,multiPlan!), (error:unknown) => {
		assert.ok(error instanceof SignerError)
		assert.match(error.message,/simulation reverted/)
		return true
	})
	assert.equal(simulatedGas.at(-1),170_000n,'real ordinary multi-row settlement simulates with its selected send gas')
	assert.equal(signatures,beforeMultiSignatures,'a multi-row simulation failure does not sign')

	await internal.sendClChild(single.job,atCeiling!)
	assert.equal(simulatedGas.at(-1),undefined,'real single-row settlement send simulates without a policy cap')
	assert.equal(signatures,1,'real single-row send signs only after its uncapped simulation succeeds')
	assert.equal(broadcasts,1)

	const estimateFault = addJob()
	txInternals.estimateClGas = async () => ({ limits: new Map(), allOverCap: false, allEstimateFailed: true, failureReason: 'RPC unavailable' })
	await assert.rejects(internal.runClChild(estimateFault.job,passWork),(error: unknown) =>
		error instanceof SignerError && (error.data as { clLastFailure?: unknown }).clLastFailure === true)
	assert.deepEqual(internal.clAdmission.gasLimitRefusals(CLIENT,estimateFault.parent.paymentKey,estimateFault.parent.fingerprint),[])

	txInternals.estimateClGas = async () => ({ limits: new Map(), allOverCap: true })
	const beforeEffect = addJob()
	let beforeEffectCalls = 0
	txInternals.canCloseClGas = () => false
	const beforeWork = { effect:async (_key:string,invoke:()=>unknown|Promise<unknown>) => { beforeEffectCalls++; return invoke() } } as unknown as ScopeWork
	await assert.rejects(internal.runClChild(beforeEffect.job,beforeWork),/awaits an eligible signing wallet/)
	assert.equal(beforeEffectCalls,0,'the outer transaction-obligation gate rejects before entering the effect')
	assert.deepEqual(internal.clAdmission.gasLimitRefusals(CLIENT,beforeEffect.parent.paymentKey,beforeEffect.parent.fingerprint),[])

	const insideEffect = addJob()
	let insideChecks = 0
	let insideEffectCalls = 0
	let insideStopRechecks = 0
	internal.openClStop = () => ({recheck:async () => {insideStopRechecks++},close:noop})
	txInternals.canCloseClGas = () => ++insideChecks === 1
	const insideWork = { effect:async (_key:string,invoke:()=>unknown|Promise<unknown>) => { insideEffectCalls++; return invoke() } } as unknown as ScopeWork
	await assert.rejects(internal.runClChild(insideEffect.job,insideWork),/could not be confirmed safely/)
	assert.equal(insideEffectCalls,1,'the independent check inside the effect blocks a closure after entry')
	assert.equal(insideStopRechecks,2,'the in-effect obligation gate aborts before its STOP wait when it is already unsafe')
	assert.deepEqual(internal.clAdmission.gasLimitRefusals(CLIENT,insideEffect.parent.paymentKey,insideEffect.parent.fingerprint),[])

	const afterStop = addJob()
	let closeAllowed = true
	let stopRechecks = 0
	internal.openClStop = () => ({ recheck:async () => { if (++stopRechecks === 3) closeAllowed = false },close:noop })
	txInternals.canCloseClGas = () => closeAllowed
	let afterEffectCalls = 0
	const afterWork = { effect:async (_key:string,invoke:()=>unknown|Promise<unknown>) => { afterEffectCalls++; return invoke() } } as unknown as ScopeWork
	await assert.rejects(internal.runClChild(afterStop.job,afterWork),/could not be confirmed safely/)
	assert.equal(afterEffectCalls,1,'the transaction obligation is rechecked after the in-effect STOP await')
	assert.deepEqual(internal.clAdmission.gasLimitRefusals(CLIENT,afterStop.parent.paymentKey,afterStop.parent.fingerprint),[])
	internal.openClStop = () => ({ recheck:async () => undefined,close:noop })
})

test('multi-row withdrawal refusal persists before queue close and remains a correlated UNKNOWN proof', async (t) => {
	const { svc,password } = await serviceFixture(t)
	await svc.unlock(password)
	const internal = svc as unknown as ServiceInternals
	useOpenTestClScope(internal.txm)
	const recipients = [Wallet.createRandom().address,Wallet.createRandom().address]
	const amounts = [9n,11n]
	const data = batch.encodeFunctionData('withdrawNativeBatch',[recipients,amounts])
	const rows = recipients.map((to,index) => ({ blockNumber: 130, withdrawalIndex: index + 1, to, amountWei: amounts[index]!.toString() }))
	const paymentKey = clWithdrawKey(CHAIN,CL_WITHDRAW_TARGET,rows.map((row) => ({ ...row, amountWei: BigInt(row.amountWei) })))
	const fingerprint = clWithdrawFingerprint(ARRAY,CL_WITHDRAW_TARGET,data)
	const wallet = [...internal.registrySet()].find((address) => internal.keyring.info(address)?.array === ARRAY)!
	internal.clPolicyShape = () => ({ guarded: true, batch: true })
	internal.clPool.matches = () => true
	internal.clPool.assessWallets = async () => ({ wallets:[wallet],complete:true })
	internal.policy.checkCall = () => ({ maxGas: '100000', method: 'cl.withdrawNativeBatch', args: [], grant: { maxInflightPerKey: 1 } })
	internal.openClStop = () => ({ recheck: async () => undefined, close: noop })
	let runCallback: ((wallet: string, lease: never) => Promise<unknown>) | undefined
	let runCalls = 0
	internal.clCluster = { run: (_key, run) => { runCalls++; runCallback = run; return Promise.resolve() } }
	internal.clStop = { withWork: async (_scope, run) => run(passWork), hasIntent: () => false }
	const originalRecordRefusal = internal.clAdmission.recordGasLimitRefusal.bind(internal.clAdmission)
	let refusalWrites = 0
	internal.clAdmission.recordGasLimitRefusal = ((...args: Parameters<ClAdmission['recordGasLimitRefusal']>) => {
		refusalWrites++
		assert.equal(internal.clWithdrawQueued.get(CLIENT + '\n' + paymentKey)?.phase,'signing','the live entry remains until the durable SQLite refusal commits')
		return originalRecordRefusal(...args)
	}) as ClAdmission['recordGasLimitRefusal']
	const manager = internal.txm as unknown as { send(request: SendRequest): Promise<unknown> }
	const provider = internal.txm.provider(CHAIN) as unknown as {
		getBlock(tag: string): Promise<{ number:number; hash:string; gasLimit:bigint }>
		send(method:string,params:unknown[]):Promise<unknown>
	}
	const snapshot = { number: 777, hash: '0x' + 'ab'.repeat(32), gasLimit: 5_000_000n }
	provider.getBlock = async () => snapshot
	provider.send = async (method) => {
		if (method === 'eth_estimateGas') return '0x186a1'
		if (method === 'eth_call' && callsForComparison++ === 0) throw { code:'CALL_EXCEPTION',data:'0x' }
		return '0x'
	}
	let callsForComparison = 0
	let attempted: SendRequest | undefined
	manager.send = async (request) => {
		attempted = request
		return actualVerifiedWithdrawRefusal(internal.txm,request,wallet)
	}
	const accepted = await svc.acceptClWithdraw(CLIENT, {
		keyArray: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data, value: '0', idempotencyKey: paymentKey,
		clWithdrawRows: rows, admissionVersion: CL_WITHDRAW_VERSION,
	} as never, {} as unknown as VerifiedClRequest, passWork)
	assert.equal(accepted.status,'ACCEPTED','asynchronous comparison can refuse after the initial acceptance')
	assert.equal(runCalls,1,'the unmarked two-row request enters the actual service queue exactly once')
	assert.ok(runCallback)
	await assert.rejects(runCallback!(wallet,{ occupy: noop } as never), (error: unknown) =>
		error instanceof SignerError && (error.data as { reason?: unknown }).reason === 'gas_limit_exceeded')
	assert.equal(field<number>(attempted,'clWithdrawBatchCount'),2)
	assert.equal(field<boolean>(attempted,'uncappedSimulation'),true)
	assert.equal(refusalWrites,1,'the full two-row gas-limit refusal is persisted once')
	assert.equal(runCalls,1,'the rejection is not handed to the service queue a second time')
	assert.equal(internal.clWithdrawQueued.has(CLIENT + '\n' + paymentKey),false,'special refusal ends the queue entry instead of requeueing it')
	const proof = withdrawProof(svc,CLIENT,{ paymentKey },true) as { status: string; gasLimitRefusal: unknown; failures: string[]; cancelledFailures: string[] }
	assert.equal(proof.status,'UNKNOWN')
	assert.deepEqual(proof.gasLimitRefusal,{ code: -32003, reason: 'gas_limit_exceeded', requestFingerprint: fingerprint })
	assert.deepEqual(proof.failures,[])
	assert.deepEqual(proof.cancelledFailures,[],'negative control: a special refusal must never enter S3 failure history')
	assert.equal('refusal' in proof,false,'a durable gas refusal is not represented only by the bounded in-memory refusal cache')
	await assert.rejects(svc.acceptClWithdraw(CLIENT, {
		keyArray: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data, value: '0', idempotencyKey: paymentKey,
		clWithdrawRows: rows, admissionVersion: CL_WITHDRAW_VERSION,
	} as never, {} as unknown as VerifiedClRequest, passWork), (error: unknown) => {
		assert.ok(error instanceof SignerError)
		assert.equal(error.code,ErrorCode.POLICY_DENIED)
		assert.deepEqual(error.data,{ reason: 'gas_limit_exceeded', paymentKey, requestFingerprint: fingerprint })
		return true
	})

	const single = makeWithdraw()
	const singleFingerprint = clWithdrawFingerprint(ARRAY,CL_WITHDRAW_TARGET,single.data)
	const singleWallet = wallet
	internal.clPool.assessWallets = async () => ({ wallets:[singleWallet],complete:true })
	let singleRun: ((wallet:string,lease:never)=>Promise<unknown>) | undefined
	internal.clCluster = { run: (_key,run) => { singleRun = run; return Promise.resolve() } }
	manager.send = async (request) => {
		throw new SignerError(ErrorCode.POLICY_DENIED,'untrusted one-row gas-limit flag',{ reason:'gas_limit_exceeded',gasLimitRefusal:true,
			paymentKey:request.idempotencyKey,requestFingerprint:request.clRequestFingerprint })
	}
	await svc.acceptClWithdraw(CLIENT,{
		keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:single.data,value:'0',idempotencyKey:single.paymentKey,
		clWithdrawRows:[single.row],admissionVersion:CL_WITHDRAW_VERSION,
	} as never,{} as unknown as VerifiedClRequest,passWork)
	assert.ok(singleRun)
	await assert.rejects(singleRun!(singleWallet,{ occupy:noop } as never),(error:unknown) => error instanceof SignerError)
	assert.equal(internal.clAdmission.gasLimitWithdrawRefusal(CLIENT,single.paymentKey),null,'an injected one-row refusal is not a verified multi-row handoff and is not persisted')
	assert.equal((withdrawProof(svc,CLIENT,{ paymentKey:single.paymentKey },true) as { gasLimitRefusal:unknown }).gasLimitRefusal,null,
		'the trusted proof explicitly carries no gas-limit refusal for the single-row request')
	internal.clWithdrawQueued.delete(CLIENT + '\n' + single.paymentKey)

	const wrongCode = makeWithdrawBatch()
	let wrongCodeRun: ((wallet:string,lease:never)=>Promise<unknown>) | undefined
	const txmCloseGate = internal.txm as unknown as { canCloseClGas(reservation:{client:string;paymentKey:string;fingerprint:string}):boolean }
	const originalCanClose = txmCloseGate.canCloseClGas.bind(internal.txm)
	txmCloseGate.canCloseClGas = () => true
	internal.clPool.assessWallets = async () => ({ wallets:[singleWallet],complete:true })
	internal.clCluster = { run: (_key,run) => { wrongCodeRun = run; return Promise.resolve() } }
	let wrongCodeSendCalls = 0
	manager.send = async (request) => {
		wrongCodeSendCalls++
		assert.equal(request.clWithdrawBatchCount,2)
		assert.equal(request.clRequestFingerprint,clWithdrawFingerprint(ARRAY,CL_WITHDRAW_TARGET,wrongCode.data))
		try { await actualVerifiedWithdrawRefusal(internal.txm,request,singleWallet) }
		catch (error) {
			const evidence = verifiedClWithdrawGasRefusal(error)
			assert.ok(evidence,'the simulation carries its internal verified multi-row evidence before the code is altered')
			assert.deepEqual([evidence.paymentKey,evidence.requestFingerprint,evidence.rowCount], [request.idempotencyKey,request.clRequestFingerprint,request.clWithdrawBatchCount])
			assert.equal((error as SignerError).data && ((error as SignerError).data as {paymentKey?:unknown}).paymentKey,wrongCode.paymentKey)
			assert.equal((error as SignerError).data && ((error as SignerError).data as {requestFingerprint?:unknown}).requestFingerprint,request.clRequestFingerprint)
			if (error instanceof SignerError) Object.defineProperty(error,'code',{ value:ErrorCode.UPSTREAM })
			assert.equal((error as SignerError).code,ErrorCode.UPSTREAM)
			assert.equal(verifiedClWithdrawGasRefusal(error),undefined,'mutating the error code invalidates the module-private object registration')
			throw error
		}
	}
	await svc.acceptClWithdraw(CLIENT,{ keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:wrongCode.data,value:'0',idempotencyKey:wrongCode.paymentKey,
		clWithdrawRows:wrongCode.rows,admissionVersion:CL_WITHDRAW_VERSION } as never,{} as unknown as VerifiedClRequest,passWork)
	assert.ok(wrongCodeRun)
	await assert.rejects(wrongCodeRun!(singleWallet,{occupy:noop} as never),(error:unknown) => {
		assert.ok(error instanceof SignerError)
		assert.equal((error.data as {clConfirmedUnsent?:{stage?:unknown}}).clConfirmedUnsent?.stage,'durability-unknown')
		return true
	})
	assert.equal(wrongCodeSendCalls,1,'the service received and validated the structured comparison result')
	assert.equal(internal.clAdmission.gasLimitWithdrawRefusal(CLIENT,wrongCode.paymentKey),null,'a structurally branded comparison with the wrong rejection code cannot be persisted')
	txmCloseGate.canCloseClGas = originalCanClose

	const wrongReason = makeWithdrawBatch()
	let wrongReasonRun: ((wallet:string,lease:never)=>Promise<unknown>) | undefined
	internal.clPool.assessWallets = async () => ({ wallets:[singleWallet],complete:true })
	internal.clCluster = { run: (_key,run) => { wrongReasonRun = run; return Promise.resolve() } }
	manager.send = async (request) => {
		try { await actualVerifiedWithdrawRefusal(internal.txm,request,singleWallet) }
		catch (error) {
			assert.ok(verifiedClWithdrawGasRefusal(error))
			const refusalData = (error as SignerError).data as {reason:string}
			refusalData.reason = 'policy'
			throw error
		}
	}
	await svc.acceptClWithdraw(CLIENT,{ keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:wrongReason.data,value:'0',idempotencyKey:wrongReason.paymentKey,
		clWithdrawRows:wrongReason.rows,admissionVersion:CL_WITHDRAW_VERSION } as never,{} as unknown as VerifiedClRequest,passWork)
	assert.ok(wrongReasonRun)
	await assert.rejects(wrongReasonRun!(singleWallet,{occupy:noop} as never),(error:unknown) => {
		assert.ok(error instanceof SignerError)
		assert.equal((error.data as {reason?:unknown}).reason,'policy')
		return true
	})
	assert.equal(internal.clAdmission.gasLimitWithdrawRefusal(CLIENT,wrongReason.paymentKey),null,'a valid private registration with the wrong structured reason is not a durable gas handoff')

	const visibleCredential = (error:unknown,request:SendRequest) => {
		const evidence = verifiedClWithdrawGasRefusal(error)
		assert.ok(evidence)
		return { evidence,request:{client:request.client,idempotencyKey:request.idempotencyKey,
			clRequestFingerprint:request.clRequestFingerprint,clWithdrawBatchCount:request.clWithdrawBatchCount},attempt:{} }
	}
	const untrustedCases = [
		{ name:'JSON round trip', request:makeWithdrawBatch(), forge:(error:unknown,request:SendRequest) => {
			assert.ok(error instanceof SignerError)
			const data = {...(error.data as Record<string,unknown>),__verifiedClWithdrawGasRefusal:visibleCredential(error,request)}
			const copy = JSON.parse(JSON.stringify({code:error.code,message:error.message,data})) as {code:number;message:string;data:unknown}
			const forged = new SignerError(copy.code,copy.message,copy.data)
			assert.equal(verifiedClWithdrawGasRefusal(forged),undefined)
			return forged
		} },
		{ name:'credential copied to another error object', request:makeWithdrawBatch(), forge:(error:unknown,request:SendRequest) => {
			assert.ok(error instanceof SignerError)
			assert.ok(verifiedClWithdrawGasRefusal(error),'the source error has the genuine private registration')
			const copied = new SignerError(error.code,error.message,{...(error.data as Record<string,unknown>),
				__verifiedClWithdrawGasRefusal:visibleCredential(error,request)})
			assert.equal(verifiedClWithdrawGasRefusal(copied),undefined)
			return copied
		} },
		{ name:'self-made refusal fields', request:makeWithdrawBatch(), forge:(_error:unknown,request:SendRequest) => {
			const evidence = {client:request.client,paymentKey:request.idempotencyKey!,requestFingerprint:request.clRequestFingerprint!,rowCount:request.clWithdrawBatchCount!}
			return new SignerError(ErrorCode.POLICY_DENIED,'self-made gas refusal',{ reason:'gas_limit_exceeded',gasLimitRefusal:true,
				paymentKey:request.idempotencyKey,requestFingerprint:request.clRequestFingerprint,
				__verifiedClWithdrawGasRefusal:{evidence,request:{client:request.client,idempotencyKey:request.idempotencyKey,
					clRequestFingerprint:request.clRequestFingerprint,clWithdrawBatchCount:request.clWithdrawBatchCount},attempt:{}} })
		} },
	] as const
	txmCloseGate.canCloseClGas = () => true
	const untrustedFailures:string[] = []
	for (const item of untrustedCases) {
		let run:((wallet:string,lease:never)=>Promise<unknown>)|undefined
		let forgedCredentialAccepted = false
		internal.clCluster = { run:(_key,callback) => { run=callback; return Promise.resolve() } }
		manager.send = async (request) => {
			try { return await actualVerifiedWithdrawRefusal(internal.txm,request,singleWallet) }
			catch (error) {
				const forged = item.forge(error,request)
				forgedCredentialAccepted = verifiedClWithdrawGasRefusal(forged) !== undefined
				throw forged
			}
		}
		await svc.acceptClWithdraw(CLIENT,{ keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:item.request.data,value:'0',
			idempotencyKey:item.request.paymentKey,clWithdrawRows:item.request.rows,admissionVersion:CL_WITHDRAW_VERSION } as never,{} as unknown as VerifiedClRequest,passWork)
		let callbackError:unknown
		try { await run?.(singleWallet,{occupy:noop} as never) } catch (error) { callbackError=error }
		const confirmation = callbackError instanceof SignerError && callbackError.data && typeof callbackError.data === 'object'
			? (callbackError.data as {clConfirmedUnsent?:{stage?:unknown}}).clConfirmedUnsent?.stage : undefined
		if (forgedCredentialAccepted) untrustedFailures.push(`${item.name}: a non-original error object acquired a verified credential`)
		if (confirmation !== 'durability-unknown') untrustedFailures.push(`${item.name}: expected durability-unknown, got ${String(confirmation)}`)
		if (internal.clAdmission.gasLimitWithdrawRefusal(CLIENT,item.request.paymentKey) !== null) untrustedFailures.push(`${item.name}: durable refusal was written`)
		if ((withdrawProof(svc,CLIENT,{paymentKey:item.request.paymentKey},true) as {gasLimitRefusal:unknown}).gasLimitRefusal !== null) untrustedFailures.push(`${item.name}: trusted proof published a refusal`)
		const queued = internal.clWithdrawQueued.delete(CLIENT+'\n'+item.request.paymentKey)
		if (queued) {
			const pending = internal as unknown as {clWithdrawPending:number}
			pending.clWithdrawPending = Math.max(0,pending.clWithdrawPending-1)
		}
	}
	assert.deepEqual(untrustedFailures,[],'JSON, copied, and self-made evidence objects remain untrusted independently')
	txmCloseGate.canCloseClGas = originalCanClose
})

test('service preserves an admission balance-read fault as a pool-read failure instead of losing it in audit-only handling', async (t) => {
	const { svc } = await serviceFixture(t)
	const internal = svc as unknown as ServiceInternals
	const wallet = randomWallet().address
	internal.clWalletCompletion = async () => undefined
	internal.gasKeeper.readClusterBalance = async () => { throw new Error('admission balance RPC failed') }
	let fault: { address:string; stage:string } | undefined
	const pool = { noteRequiredReadFailure:(address:string,stage:string) => { fault = { address,stage } } }
	await assert.rejects(internal.admitClusterWallet(pool,{},wallet),/admission balance RPC failed/)
	assert.deepEqual(fault,{ address:wallet,stage:'admission-balance-read' },'the later readiness check can distinguish this actual RPC failure from a known low balance')
})

test('required role and admission-balance read faults reach the blocking accepted withdrawal proof, while partial readiness still sends', async (t) => {
	const { svc } = await serviceFixture(t)
	const internal = svc as unknown as ServiceInternals
	const leased = randomWallet().address
	const other = randomWallet().address
	let leasedWallet = leased
	internal.clPolicyShape = () => ({ guarded:true,batch:true })
	internal.clPool.matches = () => true
	internal.policy.checkCall = () => ({ maxGas:'100000',method:'cl.withdrawNativeBatch',args:[],grant:{ maxInflightPerKey:1 } })
	internal.openClStop = () => ({ recheck:async () => undefined,close:noop })
	let sent = 0
	const manager = internal.txm as unknown as { send(request:SendRequest):Promise<unknown> }
	manager.send = async () => { sent++; return {} }
	const callbacks:Array<Promise<unknown>> = []
	internal.clCluster = { run:(_key,run) => {
		const execution = run(leasedWallet,{ id:`read-fault-${callbacks.length}`,occupy:noop } as never)
		callbacks.push(execution)
		return execution
	} }
	for (const stage of ['redeem-role-read','admission-balance-read'] as const) {
		const withdraw = makeWithdraw()
		const reason = `CL required wallet ${stage} failed`
		internal.clPool.assessWallets = async () => { throw new SignerError(ErrorCode.UPSTREAM,reason,{
			clLastFailure:true,clFailureKind:'O1',clFailureStage:stage,wallet:other,
		}) }
		const accepted = await svc.acceptClWithdraw(CLIENT,{ keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:withdraw.data,value:'0',idempotencyKey:withdraw.paymentKey,
			clWithdrawRows:[withdraw.row],admissionVersion:CL_WITHDRAW_VERSION } as never,{} as unknown as VerifiedClRequest,passWork)
		assert.equal(accepted.status,'ACCEPTED')
		await assert.rejects(callbacks.at(-1)!)
		await new Promise((resolve) => setImmediate(resolve))
		const proof = withdrawProof(svc,CLIENT,{ paymentKey:withdraw.paymentKey },true) as { status:string; lastFailure?:{reason:string;at:number;hash?:string} }
		assert.equal(proof.status,'UNKNOWN')
		assert.ok(proof.lastFailure?.reason.includes(stage),'the actual blocker reaches this accepted request proof')
		assert.equal('hash' in (proof.lastFailure ?? {}),false,'a required read fault is O1 and has no transaction hash')
		assert.equal(internal.clWithdrawQueued.has(CLIENT + '\n' + withdraw.paymentKey),false)
	}
	internal.clPool.assessWallets = async () => ({ wallets:[other],complete:false })
	leasedWallet = other
	const partial = makeWithdraw()
	const acceptedPartial = await svc.acceptClWithdraw(CLIENT,{ keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:partial.data,value:'0',idempotencyKey:partial.paymentKey,
		clWithdrawRows:[partial.row],admissionVersion:CL_WITHDRAW_VERSION } as never,{} as unknown as VerifiedClRequest,passWork)
	assert.equal(acceptedPartial.status,'ACCEPTED')
	assert.equal(await callbacks.at(-1),undefined)
	assert.equal(sent,1,'an available wallet sends despite another candidate/readiness set being incomplete')
	assert.equal('lastFailure' in (withdrawProof(svc,CLIENT,{ paymentKey:partial.paymentKey },true) as object),false,
		'partial readiness is not elevated to an all-line O1 failure')
})

test('a copied refusal error cannot reuse a reflected credential on another error object', async (t) => {
	const {svc,password} = await serviceFixture(t)
	await svc.unlock(password)
	const internal = svc as unknown as ServiceInternals
	useOpenTestClScope(internal.txm)
	internal.clStop = {withWork:async (_scope,run) => run(passWork),hasIntent:() => false}
	const wallet = [...internal.registrySet()].find((address) => internal.keyring.info(address)?.array === ARRAY)!
	const withdraw = makeWithdrawBatch()
	const fingerprint = clWithdrawFingerprint(ARRAY,CL_WITHDRAW_TARGET,withdraw.data)
	internal.clPolicyShape = () => ({guarded:true,batch:true})
	internal.clPool.matches = () => true
	internal.clPool.assessWallets = async () => ({wallets:[wallet],complete:true})
	internal.policy.checkCall = () => ({maxGas:'100000',method:'cl.withdrawNativeBatch',args:[],grant:{maxInflightPerKey:1}})
	internal.openClStop = () => ({recheck:async () => undefined,close:noop})
	let callback:((wallet:string,lease:never)=>Promise<unknown>)|undefined
	internal.clCluster = {run:(_key,run) => {callback=run;return Promise.resolve()}}
	const manager = internal.txm as unknown as {
		provider(chainId:number):object
		simulateClWithdrawGasComparison(ctx:unknown,request:SendRequest,from:string,ceiling:bigint,attempt:object):Promise<unknown>
		send(request:SendRequest):Promise<unknown>
	}
	const provider = manager.provider(CHAIN) as unknown as {
		getBlock(tag:string):Promise<{number:number;hash:string;gasLimit:bigint}>
		send(method:string,params:unknown[]):Promise<unknown>
	}
	provider.getBlock = async () => ({number:777,hash:'0x'+'ab'.repeat(32),gasLimit:5_000_000n})
	provider.send = async (method,params) => {
		if (method === 'eth_estimateGas') return '0x186a1'
		const tx = params[0] as {gas:string}
		if (BigInt(tx.gas) === 100_000n) throw {code:'CALL_EXCEPTION',data:'0x'}
		return '0x'
	}
	manager.send = async (request) => {
		assert.equal(request.clRequestFingerprint,fingerprint,'the authentic simulation evidence is bound to this exact withdrawal fingerprint')
		let genuine:unknown
		try { await manager.simulateClWithdrawGasComparison({provider} as never,request,wallet,100_000n,{}) }
		catch (error) { genuine=error }
		if (!(genuine instanceof SignerError)) throw new Error('the pinned comparison did not produce its genuine refusal')
		const data = {...(genuine.data as Record<string,unknown>)}
		for (const symbol of Object.getOwnPropertySymbols(genuine.data ?? {})) {
			const credential = (genuine.data as Record<symbol,unknown>)[symbol]
			Object.defineProperty(data,symbol,{value:credential,enumerable:false})
		}
		throw new SignerError(genuine.code,genuine.message,data)
	}
	await svc.acceptClWithdraw(CLIENT,{keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:withdraw.data,value:'0',idempotencyKey:withdraw.paymentKey,
		clWithdrawRows:withdraw.rows,admissionVersion:CL_WITHDRAW_VERSION} as never,{} as unknown as VerifiedClRequest,passWork)
	assert.ok(callback)
	await assert.rejects(callback!(wallet,{id:'copied-error-credential',occupy:noop} as never),(error:unknown) => {
		assert.ok(error instanceof SignerError)
		assert.equal((error.data as {clConfirmedUnsent?:{stage?:unknown}}).clConfirmedUnsent?.stage,'durability-unknown')
		return true
	})
	assert.equal(internal.clAdmission.gasLimitWithdrawRefusal(CLIENT,withdraw.paymentKey),null,'a copied real credential cannot durably close this request')
	assert.equal((withdrawProof(svc,CLIENT,{paymentKey:withdraw.paymentKey},true) as {gasLimitRefusal:unknown}).gasLimitRefusal,null)
})

test('a pool O1 kind without its required last-failure marker is not reported as a blocking failure', async (t) => {
	const {svc,password} = await serviceFixture(t)
	await svc.unlock(password)
	const internal = svc as unknown as ServiceInternals
	useOpenTestClScope(internal.txm)
	const wallet = [...internal.registrySet()].find((address) => internal.keyring.info(address)?.array === ARRAY)!
	const withdraw = makeWithdraw()
	internal.clPolicyShape = () => ({guarded:true,batch:true})
	internal.clPool.matches = () => true
	internal.clPool.assessWallets = async () => {throw new SignerError(ErrorCode.UPSTREAM,'unstructured pool observation',{clFailureKind:'O1',clFailureStage:'redeem-role-read',wallet})}
	internal.policy.checkCall = () => ({maxGas:'100000',method:'cl.withdrawNativeBatch',args:[],grant:{maxInflightPerKey:1}})
	internal.openClStop = () => ({recheck:async () => undefined,close:noop})
	let callback:((wallet:string,lease:never)=>Promise<unknown>)|undefined
	internal.clCluster = {run:(_key,run) => {callback=run;return Promise.resolve()}}
	let sends = 0
	;(internal.txm as unknown as {send(request:SendRequest):Promise<unknown>}).send = async () => {sends++;return {}}
	await svc.acceptClWithdraw(CLIENT,{keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:withdraw.data,value:'0',idempotencyKey:withdraw.paymentKey,
		clWithdrawRows:[withdraw.row],admissionVersion:CL_WITHDRAW_VERSION} as never,{} as unknown as VerifiedClRequest,passWork)
	assert.ok(callback)
	await callback!(wallet,{id:'unmarked-read-kind',occupy:noop} as never)
	assert.equal(sends,1,'a kind without the required last-failure marker is not escalated into a refusal')
	const proof = withdrawProof(svc,CLIENT,{paymentKey:withdraw.paymentKey},true) as {lastFailure?:unknown;refusal?:unknown}
	assert.equal('lastFailure' in proof,false)
	assert.equal('refusal' in proof,false)
})

test('an unleased accepted withdrawal reports a required pool read fault, while a usable partial pool still sends', async (t) => {
	const {svc,password} = await serviceFixture(t)
	const internal = svc as unknown as ServiceInternals
	useOpenTestClScope(internal.txm)
	const pool = internal.clPool as unknown as {activeAddresses():string[];isRedeemAdmin(address:string):Promise<boolean>;noteRequiredReadFailure(address:string,stage:'redeem-role-read'|'admission-balance-read'):void}
	const failedReads = new Map<string,() => void>()
	pool.isRedeemAdmin = async (address) => new Promise<boolean>((_resolve,reject) => {
		failedReads.set(address.toLowerCase(),() => {pool.noteRequiredReadFailure(address,'redeem-role-read'); reject(new Error('redeem role RPC unavailable'))})
	})
	await svc.unlock(password)
	const wallet = [...internal.registrySet()].find((address) => internal.keyring.info(address)?.array === ARRAY)!
	internal.clPolicyShape = () => ({guarded:true,batch:true})
	internal.clPool.matches = () => true
	internal.policy.checkCall = () => ({maxGas:'100000',method:'cl.withdrawNativeBatch',args:[],grant:{maxInflightPerKey:1}})
	internal.openClStop = () => ({recheck:async () => undefined,close:noop})
	const cluster = new WalletCluster({completion:async () => undefined,priceBackoffMs:0,random:() => 0})
	internal.clCluster = cluster as unknown as ServiceInternals['clCluster']
	const sends:string[] = []
	;(internal.txm as unknown as {send(request:SendRequest):Promise<unknown>}).send = async (request) => { sends.push(request.idempotencyKey!); return {} }
	const blocked = makeWithdraw()
	await svc.acceptClWithdraw(CLIENT,{keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:blocked.data,value:'0',idempotencyKey:blocked.paymentKey,
		clWithdrawRows:[blocked.row],admissionVersion:CL_WITHDRAW_VERSION} as never,{} as unknown as VerifiedClRequest,passWork)
	assert.deepEqual(cluster.pendingKeys(),[blocked.paymentKey],'the request is already accepted but cannot yet lease a wallet')
	;(svc as unknown as {admitClWallet(address:string):void}).admitClWallet(wallet)
	assert.ok(failedReads.size > 0,'the ACTIVE member role read is still pending before lease')
	for (const fail of failedReads.values()) fail()
	for (let i=0;i<20 && internal.clWithdrawQueued.has(CLIENT+'\n'+blocked.paymentKey);i++) await new Promise((resolve) => setImmediate(resolve))
	assert.deepEqual(cluster.pendingKeys(),[],'the actual required role-read failure removes only the never-leased request from the FIFO')
	assert.equal(sends.length,0,'no wallet lease or send callback occurred before the O1 proof')
	const failed = withdrawProof(svc,CLIENT,{paymentKey:blocked.paymentKey},true) as {status:string;lastFailure?:{reason:string;hash?:string};refusal?:unknown}
	assert.equal(failed.status,'UNKNOWN')
	assert.equal(failed.lastFailure?.reason,'CL required wallet redeem-role-read failed')
	assert.equal('hash' in (failed.lastFailure ?? {}),false)
	assert.equal(failed.refusal,undefined,'the read failure is O1, not an ordinary refusal')

	const partial = makeWithdraw(Wallet.createRandom().address,2)
	internal.clPool.assessWallets = async () => ({wallets:[wallet],complete:false,readFailures:[{wallet:Wallet.createRandom().address,stage:'redeem-role-read'}]})
	cluster.addWallet(wallet)
	await svc.acceptClWithdraw(CLIENT,{keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:partial.data,value:'0',idempotencyKey:partial.paymentKey,
		clWithdrawRows:[partial.row],admissionVersion:CL_WITHDRAW_VERSION} as never,{} as unknown as VerifiedClRequest,passWork)
	for (let i=0;i<20 && !sends.includes(partial.paymentKey);i++) await new Promise((resolve) => setImmediate(resolve))
	assert.deepEqual(sends,[partial.paymentKey],'a usable wallet is sent even when another candidate read failed')
	assert.equal('lastFailure' in (withdrawProof(svc,CLIENT,{paymentKey:partial.paymentKey},true) as object),false,
		'a partial candidate read does not become O1 when a usable wallet sends')
})

test('a leased request that meets STOP before send waits at the FIFO head without failure or shrink proof', async (t) => {
	const {svc,password} = await serviceFixture(t)
	await svc.unlock(password)
	const internal = svc as unknown as ServiceInternals
	useOpenTestClScope(internal.txm)
	const wallet = [...internal.registrySet()].find((address) => internal.keyring.info(address)?.array === ARRAY)!
	internal.clPolicyShape = () => ({guarded:true,batch:true})
	internal.clPool.matches = () => true
	internal.clPool.assessWallets = async () => ({wallets:[wallet],complete:true})
	internal.policy.checkCall = () => ({maxGas:'100000',method:'cl.withdrawNativeBatch',args:[],grant:{maxInflightPerKey:1}})
	const withdraw = makeWithdraw()
	let pauseAfterStop = false
	let stopOnce = true
	let signingObservations = 0
	internal.openClStop = (_request,forSigning = true) => {
		if (forSigning) {
			signingObservations++
			if (stopOnce) { stopOnce=false; pauseAfterStop=true; throw new SignerError(ErrorCode.POLICY_DENIED,'CL STOP is active',{reason:'stop',clFailureKind:'STOP'}) }
		}
		return {recheck:async () => undefined,close:noop}
	}
	const cluster = new WalletCluster({completion:async () => undefined,mayLease:() => !pauseAfterStop,priceBackoffMs:0,random:() => 0})
	cluster.addWallet(wallet)
	internal.clCluster = cluster as unknown as ServiceInternals['clCluster']
	let sends = 0
	;(internal.txm as unknown as {send(request:SendRequest):Promise<unknown>}).send = async () => {sends++; return {}}
	await svc.acceptClWithdraw(CLIENT,{keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:withdraw.data,value:'0',idempotencyKey:withdraw.paymentKey,
		clWithdrawRows:[withdraw.row],admissionVersion:CL_WITHDRAW_VERSION} as never,{} as unknown as VerifiedClRequest,passWork)
	assert.deepEqual(cluster.pendingKeys(),[withdraw.paymentKey],'a STOP observed only after the wallet lease retains the same FIFO key')
	assert.equal(sends,0,'the STOP check precedes the send boundary')
	const waiting = withdrawProof(svc,CLIENT,{paymentKey:withdraw.paymentKey},true) as {status:string;lastFailure?:unknown;gasLimitRefusal:unknown;refusal?:unknown}
	assert.equal(waiting.status,'QUEUED')
	assert.equal(waiting.lastFailure,undefined)
	assert.equal(waiting.gasLimitRefusal,null)
	assert.equal(waiting.refusal,undefined,'confirmed STOP wait is not an ordinary refusal')
	pauseAfterStop=false
	cluster.wake()
	for (let i=0;i<20 && sends===0;i++) await new Promise((resolve) => setImmediate(resolve))
	assert.equal(sends,1,'the exact queued key resumes after STOP clears')
})

test('a STOP recheck after the send effect lock but before signature retains the same withdrawal key', async (t) => {
	const {svc,password} = await serviceFixture(t)
	await svc.unlock(password)
	const internal = svc as unknown as ServiceInternals
	useOpenTestClScope(internal.txm)
	const wallet = [...internal.registrySet()].find((address) => internal.keyring.info(address)?.array === ARRAY)!
	const withdraw = makeWithdraw()
	internal.clPolicyShape = () => ({guarded:true,batch:true})
	internal.clPool.matches = () => true
	internal.clPool.assessWallets = async () => ({wallets:[wallet],complete:true})
	internal.policy.checkCall = () => ({maxGas:'100000',method:'cl.withdrawNativeBatch',args:[],grant:{maxInflightPerKey:1}})
	let pauseAfterStop = false
	let signingStopChecks = 0
	let stopOnce = true
	internal.openClStop = (_request,forSigning = true) => {
		if (forSigning) {
			signingStopChecks++
			if (stopOnce && signingStopChecks === 2) {
				stopOnce = false
				pauseAfterStop = true
				throw new SignerError(ErrorCode.POLICY_DENIED,'CL STOP recheck failed before signature',{reason:'stop',clFailureKind:'STOP'})
			}
		}
		return {recheck:async () => undefined,close:noop}
	}
	const cluster = new WalletCluster({completion:async () => undefined,mayLease:() => !pauseAfterStop,priceBackoffMs:0,random:() => 0})
	cluster.addWallet(wallet)
	internal.clCluster = cluster as unknown as ServiceInternals['clCluster']
	const provider = internal.txm.provider(CHAIN) as unknown as {
		getTransactionCount(address:string,tag:string):Promise<number>;getBalance(address:string):Promise<bigint>;getFeeData():Promise<unknown>
		call(tx:{gasLimit?:bigint}):Promise<unknown>;broadcastTransaction(raw:string):Promise<{hash:string}>
	}
	let simulations = 0
	let signatures = 0
	let broadcasts = 0
	provider.getTransactionCount = async () => 0
	provider.getBalance = async () => 10n ** 30n
	provider.getFeeData = async () => ({gasPrice:2n,maxFeePerGas:2n,maxPriorityFeePerGas:1n})
	provider.call = async () => {simulations++; return '0x'}
	provider.broadcastTransaction = async (raw) => {broadcasts++; return {hash:Transaction.from(raw).hash!}}
	const sign = internal.keyring.signTransaction.bind(internal.keyring)
	internal.keyring.signTransaction = ((...args:Parameters<Keyring['signTransaction']>) => {signatures++; return sign(...args)}) as Keyring['signTransaction']
	await svc.acceptClWithdraw(CLIENT,{keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:withdraw.data,value:'0',idempotencyKey:withdraw.paymentKey,
		clWithdrawRows:[withdraw.row],admissionVersion:CL_WITHDRAW_VERSION} as never,{} as unknown as VerifiedClRequest,passWork)
	for (let i=0;i<30 && !cluster.pendingKeys().includes(withdraw.paymentKey);i++) await new Promise((resolve) => setImmediate(resolve))
	assert.deepEqual(cluster.pendingKeys(),[withdraw.paymentKey],'the second STOP boundary requeues the original key at FIFO head')
	assert.equal(simulations,1,'the ordinary simulation may complete, but the final STOP gate still precedes signing')
	assert.equal(signatures,0)
	assert.equal(broadcasts,0)
	const waiting = withdrawProof(svc,CLIENT,{paymentKey:withdraw.paymentKey},true) as {status:string;lastFailure?:unknown;gasLimitRefusal:unknown}
	assert.equal(waiting.status,'QUEUED')
	assert.equal(waiting.lastFailure,undefined)
	assert.equal(waiting.gasLimitRefusal,null)
	pauseAfterStop = false
	cluster.wake()
	for (let i=0;i<40 && signatures===0;i++) await new Promise((resolve) => setImmediate(resolve))
	assert.equal(signatures,1,'the same key signs only after STOP is verified open')
	assert.equal(broadcasts,1)
})

test('the synchronous signing callback rechecks a same-key close after entering the effect', async (t) => {
	const {svc,password} = await serviceFixture(t)
	await svc.unlock(password)
	const internal = svc as unknown as ServiceInternals
	const wallet = [...internal.registrySet()].find((address) => internal.keyring.info(address)?.array === ARRAY)!
	internal.clPolicyShape = () => ({guarded:true,batch:true})
	internal.clPool.matches = () => true
	internal.clPool.assessWallets = async () => ({wallets:[wallet],complete:true})
	internal.policy.checkCall = () => ({maxGas:'100000',method:'cl.withdrawNativeBatch',args:[],grant:{maxInflightPerKey:1}})
	internal.openClStop = () => ({recheck:async () => undefined,close:noop})
	let effectEntered = false
	const testScope = { hasIntent:() => false,withWork:async (_route:unknown,dispatch:(work?:ScopeWork)=>Promise<unknown>) => dispatch({
		effect:async (_key:string,invoke:()=>unknown|Promise<unknown>) => {
			effectEntered = true
			try { return await invoke() } finally { effectEntered = false }
		},
	} as unknown as ScopeWork) }
	;(internal as unknown as {clStop:typeof testScope}).clStop = testScope
	;(internal.txm as unknown as {clStop?:typeof testScope}).clStop = testScope
	let signatures = 0
	let broadcasts = 0
	const provider = internal.txm.provider(CHAIN) as unknown as {
		getTransactionCount(address:string,tag:string):Promise<number>;getBalance(address:string):Promise<bigint>;getFeeData():Promise<unknown>
		call(tx:{gasLimit?:bigint}):Promise<unknown>;broadcastTransaction(raw:string):Promise<{hash:string}>
	}
	provider.getTransactionCount = async () => 0
	provider.getBalance = async () => 10n ** 30n
	provider.getFeeData = async () => ({gasPrice:2n,maxFeePerGas:2n,maxPriorityFeePerGas:1n})
	provider.call = async () => '0x'
	provider.broadcastTransaction = async (raw) => {broadcasts++; return {hash:Transaction.from(raw).hash!}}
	const sign = internal.keyring.signTransaction.bind(internal.keyring)
	internal.keyring.signTransaction = ((...args:Parameters<Keyring['signTransaction']>) => {signatures++; return sign(...args)}) as Keyring['signTransaction']
	const withdraw = makeWithdraw()
	const fingerprint = clWithdrawFingerprint(ARRAY,CL_WITHDRAW_TARGET,withdraw.data)
	const txm = internal.txm as unknown as {setWalletOwnership(check:(array:string,address:string,recovery:boolean)=>boolean,
		signing:<T>(array:string,address:string,seal:()=>T)=>T):void}
	txm.setWalletOwnership((array,address) => internal.keyring.info(address)?.array === array,(_array,_address,seal) => {
		assert.equal(effectEntered,true,'the synchronous wallet-signing callback is executing inside the effect invocation')
		assert.equal(internal.clAdmission.recordGasLimitRefusal({client:CLIENT,paymentKey:withdraw.paymentKey,fingerprint},[]),true,
			'the competing close commits only after the signing callback has entered under the effect metadata lock')
		return seal()
	})
	const cluster = new WalletCluster({completion:async () => undefined,priceBackoffMs:0,random:() => 0})
	cluster.addWallet(wallet)
	internal.clCluster = cluster as unknown as ServiceInternals['clCluster']
	await svc.acceptClWithdraw(CLIENT,{keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:withdraw.data,value:'0',idempotencyKey:withdraw.paymentKey,
		clWithdrawRows:[withdraw.row],admissionVersion:CL_WITHDRAW_VERSION} as never,{} as unknown as VerifiedClRequest,passWork)
	for (let i=0;i<30 && internal.clWithdrawQueued.has(CLIENT+'\n'+withdraw.paymentKey);i++) await new Promise((resolve) => setImmediate(resolve))
	assert.equal(signatures,0,'the same-key marker is rechecked immediately before beginSigning and keyring use')
	assert.equal(broadcasts,0)
	assert.ok(internal.clAdmission.gasLimitWithdrawRefusal(CLIENT,withdraw.paymentKey),'the verified competing durable close remains authoritative')
	const proof = withdrawProof(svc,CLIENT,{paymentKey:withdraw.paymentKey},true) as {gasLimitRefusal:unknown;failures:string[]}
	assert.deepEqual(proof.gasLimitRefusal,{code:-32003,reason:'gas_limit_exceeded',requestFingerprint:fingerprint})
	assert.deepEqual(proof.failures,[])
})

test('real FIFO holds a durable gas-refusal request behind STOP without a signature or shrink proof, then resumes that key first', async (t) => {
	const { svc,password } = await serviceFixture(t)
	await svc.unlock(password)
	const internal = svc as unknown as ServiceInternals
	useOpenTestClScope(internal.txm)
	const withdraw = makeWithdrawBatch()
	const later = makeWithdraw()
	const wallet = [...internal.registrySet()].find((address) => internal.keyring.info(address)?.array === ARRAY)!
	internal.clPolicyShape = () => ({ guarded:true,batch:true })
	internal.clPool.matches = () => true
	internal.clPool.assessWallets = async () => ({ wallets:[wallet],complete:true })
	internal.policy.checkCall = () => ({ maxGas:'100000',method:'cl.withdrawNativeBatch',args:[],grant:{ maxInflightPerKey:1 } })
	let stopOpeningRefusal = false
	let injectStopOnce = true
	let openCalls = 0
	internal.openClStop = () => {
		openCalls++
		if (stopOpeningRefusal) {
			stopOpeningRefusal = false
			throw new SignerError(ErrorCode.POLICY_DENIED,'Claim STOP unavailable',{ reason:'stop',clFailureKind:'STOP' })
		}
		return { recheck:async () => undefined,close:noop }
	}
	internal.clStop = { withWork:async (_scope,run) => run(passWork),hasIntent:() => false }
	let allowLease = true
	const cluster = new WalletCluster({ completion:async () => undefined,mayLease:() => allowLease,priceBackoffMs:0,random:() => 0 })
	cluster.addWallet(wallet)
	internal.clCluster = cluster as unknown as ServiceInternals['clCluster']
	let signatures = 0
	const originalSign = internal.keyring.signTransaction.bind(internal.keyring)
	internal.keyring.signTransaction = ((...args:Parameters<Keyring['signTransaction']>) => { signatures++; return originalSign(...args) }) as Keyring['signTransaction']
	const sentKeys:string[] = []
	const manager = internal.txm as unknown as { send(request:SendRequest):Promise<unknown> }
	manager.send = async (request) => {
		sentKeys.push(request.idempotencyKey!)
		if (request.idempotencyKey === withdraw.paymentKey) {
			if (sentKeys.filter((key) => key === withdraw.paymentKey).length === 1) allowLease = false
			try { return await actualVerifiedWithdrawRefusal(internal.txm,request,wallet) }
			catch (error) {
				if (injectStopOnce) { injectStopOnce = false; stopOpeningRefusal = true }
				throw error
			}
		}
		return {}
	}
	await svc.acceptClWithdraw(CLIENT,{ keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:withdraw.data,value:'0',idempotencyKey:withdraw.paymentKey,
		clWithdrawRows:withdraw.rows,admissionVersion:CL_WITHDRAW_VERSION } as never,{} as unknown as VerifiedClRequest,passWork)
	for (let i=0;i<20 && !cluster.pendingKeys().includes(withdraw.paymentKey);i++) await new Promise((resolve) => setImmediate(resolve))
	assert.deepEqual(cluster.pendingKeys(),[withdraw.paymentKey],'STOP during durable close requeues the same original key at FIFO head')
	assert.equal((internal.txm as unknown as { clWithdrawGasRefusalState(client:string,key:string,fingerprint:string):string })
		.clWithdrawGasRefusalState(CLIENT,withdraw.paymentKey,clWithdrawFingerprint(ARRAY,CL_WITHDRAW_TARGET,withdraw.data)),'open',
		'a proved non-commit leaves the same key eligible after STOP recovery')
	assert.equal(internal.clAdmission.gasLimitWithdrawRefusal(CLIENT,withdraw.paymentKey),null,'STOP does not grant a shrink permission')
	assert.equal(signatures,0,'STOP-held request never reaches the keyring')
	stopOpeningRefusal = false
	await svc.acceptClWithdraw(CLIENT,{ keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:later.data,value:'0',idempotencyKey:later.paymentKey,
		clWithdrawRows:[later.row],admissionVersion:CL_WITHDRAW_VERSION } as never,{} as unknown as VerifiedClRequest,passWork)
	assert.deepEqual(cluster.pendingKeys(),[withdraw.paymentKey,later.paymentKey])
	stopOpeningRefusal = false
	allowLease = true
	cluster.wake()
	for (let i=0;i<40 && cluster.pendingRequests()>0;i++) await new Promise((resolve) => setImmediate(resolve))
	assert.deepEqual(sentKeys,[withdraw.paymentKey,withdraw.paymentKey,later.paymentKey],'after STOP opens, FIFO retries the original key before the later request')
	assert.equal(signatures,0)
	assert.ok(internal.clAdmission.gasLimitWithdrawRefusal(CLIENT,withdraw.paymentKey),'the refusal is published only after STOP is released')
})

test('a STOP while opening the durable-refusal scope keeps the same request queued and publishes no shrink proof', async (t) => {
	const { svc,password } = await serviceFixture(t)
	await svc.unlock(password)
	const internal = svc as unknown as ServiceInternals
	const withdraw = makeWithdrawBatch()
	const fingerprint = clWithdrawFingerprint(ARRAY,CL_WITHDRAW_TARGET,withdraw.data)
	const wallet = [...internal.registrySet()].find((address) => internal.keyring.info(address)?.array === ARRAY)!
	useOpenTestClScope(internal.txm)
	internal.clPolicyShape = () => ({ guarded:true,batch:true })
	internal.clPool.matches = () => true
	internal.clPool.assessWallets = async () => ({ wallets:[wallet],complete:true })
	internal.policy.checkCall = () => ({ maxGas:'100000',method:'cl.withdrawNativeBatch',args:[],grant:{ maxInflightPerKey:1 } })
	let openCalls = 0
	let stopAt = 3
	let recheckCalls = 0
	let stopAtRecheck = 0
	internal.openClStop = () => {
		openCalls++
		if (openCalls === stopAt) throw new SignerError(ErrorCode.POLICY_DENIED,'CL scope is stopped, changing or cannot be verified',{ reason:'stop' })
		return { recheck:async () => {
			recheckCalls++
			if (recheckCalls === stopAtRecheck) throw new SignerError(ErrorCode.POLICY_DENIED,'CL STOP observation unavailable',{ reason:'stop' })
		},close:noop }
	}
	internal.clStop = { withWork:async (_scope,run) => run(passWork),hasIntent:() => false }
	const manager = internal.txm as unknown as { send(request:SendRequest):Promise<unknown> }
	let refusedKey = withdraw.paymentKey
	let refusedFingerprint = fingerprint
	manager.send = async (request) => {
		assert.equal(request.idempotencyKey,refusedKey)
		assert.equal(request.clRequestFingerprint,refusedFingerprint)
		return actualVerifiedWithdrawRefusal(internal.txm,request,wallet)
	}
	let callback: Promise<unknown> | undefined
	let clusterResult: Promise<unknown> | undefined
	internal.clCluster = { run: (_key,run) => {
		callback = run(wallet,{ id:'stop-write-lease',occupy:noop } as never)
		clusterResult = callback.catch((error:unknown) => {
			const stage = (error as SignerError).data && typeof (error as SignerError).data === 'object'
				? ((error as SignerError).data as { clConfirmedUnsent?:{stage?:unknown} }).clConfirmedUnsent?.stage : undefined
			if (stage === 'stop-wait') return undefined
			throw error
		})
		return clusterResult
	} }
	await svc.acceptClWithdraw(CLIENT,{ keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:withdraw.data,value:'0',idempotencyKey:withdraw.paymentKey,
		clWithdrawRows:withdraw.rows,admissionVersion:CL_WITHDRAW_VERSION } as never,{} as unknown as VerifiedClRequest,passWork)
	assert.ok(callback && clusterResult)
	await assert.rejects(callback,(error:unknown) => {
		assert.equal((error as SignerError).data && ((error as SignerError).data as { clConfirmedUnsent?:{stage?:unknown} }).clConfirmedUnsent?.stage,'stop-wait')
		return true
	})
	await clusterResult
	assert.equal(internal.clWithdrawQueued.get(CLIENT + '\n' + withdraw.paymentKey)?.phase,'queued','durability is unresolved, so the exact same key remains at the queue head')
	assert.equal(field<number>(internal,'clWithdrawPending'),1)
	assert.equal(internal.clAdmission.gasLimitWithdrawRefusal(CLIENT,withdraw.paymentKey),null,'STOP before durable commit does not publish a refusal')
	assert.equal((withdrawProof(svc,CLIENT,{ paymentKey:withdraw.paymentKey },true) as { status:string }).status,'QUEUED')

	const flippedDuringEffect = makeWithdrawBatch()
	refusedKey = flippedDuringEffect.paymentKey
	refusedFingerprint = clWithdrawFingerprint(ARRAY,CL_WITHDRAW_TARGET,flippedDuringEffect.data)
	stopAt = 0
	stopAtRecheck = 4
	recheckCalls = 0
	openCalls = 0
	callback = undefined
	clusterResult = undefined
	await svc.acceptClWithdraw(CLIENT,{ keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:flippedDuringEffect.data,value:'0',idempotencyKey:flippedDuringEffect.paymentKey,
		clWithdrawRows:flippedDuringEffect.rows,admissionVersion:CL_WITHDRAW_VERSION } as never,{} as unknown as VerifiedClRequest,passWork)
	assert.ok(callback && clusterResult)
	await assert.rejects(callback,(error:unknown) => {
		assert.equal((error as SignerError).data && ((error as SignerError).data as { clConfirmedUnsent?:{stage?:unknown} }).clConfirmedUnsent?.stage,'stop-wait')
		return true
	})
	await clusterResult
	assert.equal(internal.clWithdrawQueued.get(CLIENT + '\n' + flippedDuringEffect.paymentKey)?.phase,'queued','the second STOP check inside the persistent effect wins before SQLite changes')
	assert.equal(field<number>(internal,'clWithdrawPending'),2)
	assert.equal(internal.clAdmission.gasLimitWithdrawRefusal(CLIENT,flippedDuringEffect.paymentKey),null)
})

test('a committed close is caught at the lease boundary before opening STOP or comparing again', async (t) => {
	const {svc,password} = await serviceFixture(t)
	await svc.unlock(password)
	const internal = svc as unknown as ServiceInternals
	useOpenTestClScope(internal.txm)
	const wallet = [...internal.registrySet()].find((address) => internal.keyring.info(address)?.array === ARRAY)!
	const withdraw = makeWithdrawBatch()
	const fingerprint = clWithdrawFingerprint(ARRAY,CL_WITHDRAW_TARGET,withdraw.data)
	internal.clPolicyShape = () => ({guarded:true,batch:true})
	internal.clPool.matches = () => true
	internal.clPool.assessWallets = async () => ({wallets:[wallet],complete:true})
	internal.policy.checkCall = () => ({maxGas:'100000',method:'cl.withdrawNativeBatch',args:[],grant:{maxInflightPerKey:1}})
	let signingStopOpens = 0
	internal.openClStop = (_request,forSigning = true) => { if (forSigning) signingStopOpens++; return {recheck:async () => undefined,close:noop} }
	let callback:((wallet:string,lease:never)=>Promise<unknown>)|undefined
	internal.clCluster = {run:(_key,run) => {callback=run;return Promise.resolve()}}
	let sends = 0
	;(internal.txm as unknown as {send(request:SendRequest):Promise<unknown>}).send = async () => {sends++;return {}}
	await svc.acceptClWithdraw(CLIENT,{keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:withdraw.data,value:'0',idempotencyKey:withdraw.paymentKey,
		clWithdrawRows:withdraw.rows,admissionVersion:CL_WITHDRAW_VERSION} as never,{} as unknown as VerifiedClRequest,passWork)
	assert.ok(callback)
	assert.equal(internal.clAdmission.recordGasLimitRefusal({client:CLIENT,paymentKey:withdraw.paymentKey,fingerprint},[]),true)
	await assert.rejects(callback!(wallet,{id:'closed-at-lease',occupy:noop} as never),(error:unknown) => {
		assert.equal((error as SignerError).data && ((error as SignerError).data as {clConfirmedUnsent?:{stage?:unknown}}).clConfirmedUnsent?.stage,'gas-limit-refusal')
		return true
	})
	assert.equal(signingStopOpens,0,'the pre-lease durable-close check runs before opening a new STOP observation')
	assert.equal(sends,0,'a closed key never enters comparison or TxManager.send')
	assert.equal(internal.clAdmission.gasLimitWithdrawRefusal(CLIENT,withdraw.paymentKey)?.requestFingerprint,fingerprint)
})

test('a durable close published during readiness is caught by the post-STOP recheck before TxManager.send', async (t) => {
	const {svc,password} = await serviceFixture(t)
	await svc.unlock(password)
	const internal = svc as unknown as ServiceInternals
	useOpenTestClScope(internal.txm)
	const wallet = [...internal.registrySet()].find((address) => internal.keyring.info(address)?.array === ARRAY)!
	const withdraw = makeWithdrawBatch()
	const fingerprint = clWithdrawFingerprint(ARRAY,CL_WITHDRAW_TARGET,withdraw.data)
	internal.clPolicyShape = () => ({guarded:true,batch:true})
	internal.clPool.matches = () => true
	internal.policy.checkCall = () => ({maxGas:'100000',method:'cl.withdrawNativeBatch',args:[],grant:{maxInflightPerKey:1}})
	internal.openClStop = () => ({recheck:async () => undefined,close:noop})
	let finishRead:(value:{wallets:string[];complete:boolean})=>void = () => undefined
	let readStarted:()=>void = () => undefined
	const readinessStarted=new Promise<void>((resolve) => {readStarted=resolve})
	internal.clPool.assessWallets = () => new Promise((resolve) => {finishRead=resolve;readStarted()})
	let callback:((wallet:string,lease:never)=>Promise<unknown>)|undefined
	let running:Promise<unknown>|undefined
	internal.clCluster = {run:(_key,run) => {callback=run;running=run(wallet,{id:'readiness-barrier',occupy:noop} as never);return running}}
	let sends=0
	;(internal.txm as unknown as {send(request:SendRequest):Promise<unknown>}).send = async () => {sends++;return {}}
	await svc.acceptClWithdraw(CLIENT,{keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:withdraw.data,value:'0',idempotencyKey:withdraw.paymentKey,
		clWithdrawRows:withdraw.rows,admissionVersion:CL_WITHDRAW_VERSION} as never,{} as unknown as VerifiedClRequest,passWork)
	assert.ok(callback && running)
	await readinessStarted
	assert.equal(internal.clAdmission.recordGasLimitRefusal({client:CLIENT,paymentKey:withdraw.paymentKey,fingerprint},[]),true)
	finishRead({wallets:[wallet],complete:true})
	await assert.rejects(running,(error:unknown) => {
		assert.equal((error as SignerError).data && ((error as SignerError).data as {clConfirmedUnsent?:{stage?:unknown}}).clConfirmedUnsent?.stage,'gas-limit-refusal')
		return true
	})
	assert.equal(sends,0,'a refusal committed during readiness is caught after STOP and before the original send')
	assert.equal(internal.clAdmission.gasLimitWithdrawRefusal(CLIENT,withdraw.paymentKey)?.requestFingerprint,fingerprint)
})

test('an unresolved refusal intent appearing at the real send boundary blocks comparison and signing on every lease', async (t) => {
	const {svc,password} = await serviceFixture(t)
	await svc.unlock(password)
	const internal = svc as unknown as ServiceInternals & {clStop:unknown}
	const wallet = [...internal.registrySet()].find((address) => internal.keyring.info(address)?.array === ARRAY)!
	const withdraw = makeWithdrawBatch()
	const fingerprint = clWithdrawFingerprint(ARRAY,CL_WITHDRAW_TARGET,withdraw.data)
	internal.clPolicyShape = () => ({guarded:true,batch:true})
	internal.clPool.matches = () => true
	internal.clPool.assessWallets = async () => ({wallets:[wallet],complete:true})
	internal.policy.checkCall = () => ({maxGas:'100000',method:'cl.withdrawNativeBatch',args:[],grant:{maxInflightPerKey:1}})
	internal.openClStop = () => ({recheck:async () => undefined,close:noop})
	let unresolvedIntent = false
	const intentKey = 'cl-withdraw-gas-refusal:' + withdraw.paymentKey
	const scope = {hasIntent:(key:string) => key === intentKey && unresolvedIntent,
		recoverIntent:async () => unresolvedIntent ? 'unknown' : 'not-committed',
		withWork:async (_route:unknown,dispatch:(work:ScopeWork|null)=>Promise<unknown>) => dispatch(passWork)}
	internal.clStop = scope
	;(internal.txm as unknown as {clStop:unknown}).clStop = scope
	let callback:((wallet:string,lease:never)=>Promise<unknown>)|undefined
	internal.clCluster = {run:(_key,run) => {callback=run;return Promise.resolve()}}
	const provider = internal.txm.provider(CHAIN) as unknown as {
		getBlock(tag:string):Promise<{number:number;hash:string;gasLimit:bigint}>
		getTransactionCount(address:string,tag:string):Promise<number>;getBalance(address:string):Promise<bigint>
		getFeeData():Promise<unknown>;call(tx:{gasLimit?:bigint}):Promise<unknown>
		broadcastTransaction(raw:string):Promise<{hash:string}>;send(method:string,params:unknown[]):Promise<unknown>
	}
	let comparisons = 0
	let simulations = 0
	let broadcasts = 0
	provider.getBlock = async () => {comparisons++;return {number:777,hash:'0x'+'ab'.repeat(32),gasLimit:5_000_000n}}
	provider.send = async () => {comparisons++;return '0x186a1'}
	provider.getTransactionCount = async () => 0
	provider.getBalance = async () => 10n**30n
	provider.getFeeData = async () => ({gasPrice:2n,maxFeePerGas:2n,maxPriorityFeePerGas:1n})
	provider.call = async () => {simulations++;return '0x'}
	provider.broadcastTransaction = async (raw) => {broadcasts++;return {hash:Transaction.from(raw).hash!}}
	let signatures = 0
	const originalSign = internal.keyring.signTransaction.bind(internal.keyring)
	internal.keyring.signTransaction = ((...args:Parameters<Keyring['signTransaction']>) => {signatures++;return originalSign(...args)}) as Keyring['signTransaction']
	const manager = internal.txm as unknown as {send(request:SendRequest):Promise<unknown>}
	const realSend = manager.send.bind(internal.txm)
	let realSendCalls = 0
	manager.send = (request) => {
		realSendCalls++
		// Models an intent left by a prior process after an unreadable commit outcome.
		unresolvedIntent = true
		return realSend(request)
	}
	await svc.acceptClWithdraw(CLIENT,{keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:withdraw.data,value:'0',idempotencyKey:withdraw.paymentKey,
		clWithdrawRows:withdraw.rows,admissionVersion:CL_WITHDRAW_VERSION} as never,{} as unknown as VerifiedClRequest,passWork)
	assert.ok(callback)
	for (let leaseNumber=0;leaseNumber<2;leaseNumber++) {
		await assert.rejects(callback!(wallet,{id:'unknown-intent-'+leaseNumber,occupy:noop} as never),(error:unknown) => {
			assert.ok(error instanceof SignerError)
			assert.equal((error.data as {clConfirmedUnsent?:{stage?:unknown}}).clConfirmedUnsent?.stage,'durability-unknown')
			return true
		})
	}
	assert.equal(realSendCalls,1,'the second lease is stopped by the service recheck before entering TxManager.send')
	assert.equal(comparisons,0,'the real TxManager.send sees the unresolved same-key intent before any probe RPC')
	assert.equal(simulations,0,'unknown intent does not reach the original simulation')
	assert.equal(signatures,0,'unknown intent cannot reach the keyring')
	assert.equal(broadcasts,0)
	assert.equal(internal.clAdmission.gasLimitWithdrawRefusal(CLIENT,withdraw.paymentKey),null,'unknown intent is not a shrink permission')
	const proof = withdrawProof(svc,CLIENT,{paymentKey:withdraw.paymentKey},true) as {status:string;gasLimitRefusal:unknown;failures:string[];lastFailure?:unknown}
	assert.equal(proof.status,'QUEUED')
	assert.equal(proof.gasLimitRefusal,null)
	assert.deepEqual(proof.failures,[])
	assert.equal('lastFailure' in proof,false)
})

test('committed refusal with unreadable immediate read-back requeues at FIFO head, then the next lease closes the original key without signing', async (t) => {
	const { svc,password } = await serviceFixture(t)
	await svc.unlock(password)
	const internal = svc as unknown as ServiceInternals
	const withdraw = makeWithdrawBatch()
	const fingerprint = clWithdrawFingerprint(ARRAY,CL_WITHDRAW_TARGET,withdraw.data)
	const wallet = [...internal.registrySet()].find((address) => internal.keyring.info(address)?.array === ARRAY)!
	useOpenTestClScope(internal.txm)
	const second = makeWithdraw()
	internal.clPolicyShape = () => ({ guarded:true,batch:true })
	internal.clPool.matches = () => true
	internal.clPool.assessWallets = async () => ({ wallets:[wallet],complete:true })
	internal.policy.checkCall = () => ({ maxGas:'100000',method:'cl.withdrawNativeBatch',args:[],grant:{ maxInflightPerKey:1 } })
	internal.openClStop = () => ({ recheck:async () => undefined,close:noop })
	let allowLease = true
	const cluster = new WalletCluster({ completion:async () => undefined,mayLease:() => allowLease,priceBackoffMs:0,random:() => 0 })
	cluster.addWallet(wallet)
	internal.clCluster = cluster as unknown as ServiceInternals['clCluster']
	internal.clStop = { withWork:async (_scope,run) => run({ effect:async (key:string,invoke:()=>unknown|Promise<unknown>) => {
		const value = await invoke()
		if (key === 'cl-withdraw-gas-refusal:' + withdraw.paymentKey) throw new Error('intent cleanup failed after SQLite commit')
		return value
	} } as unknown as ScopeWork),hasIntent:() => false }
	let readBackUnavailable = true
	const actualIntentOutcome = internal.clAdmission.gasLimitWithdrawIntentOutcome.bind(internal.clAdmission)
	internal.clAdmission.gasLimitWithdrawIntentOutcome = ((client:string,key:string,requestFingerprint:string) => {
		const outcome = actualIntentOutcome(client,key,requestFingerprint)
		if (readBackUnavailable && outcome === 'committed') throw new Error('temporary SQLite read-back failure')
		return outcome
	}) as typeof internal.clAdmission.gasLimitWithdrawIntentOutcome
	let signatures = 0
	const originalSign = internal.keyring.signTransaction.bind(internal.keyring)
	internal.keyring.signTransaction = ((...args:Parameters<Keyring['signTransaction']>) => { signatures++; return originalSign(...args) }) as Keyring['signTransaction']
	const manager = internal.txm as unknown as { send(request:SendRequest):Promise<unknown> }
	const sentKeys:string[] = []
	manager.send = async (request) => {
		sentKeys.push(request.idempotencyKey!)
		if (request.idempotencyKey === withdraw.paymentKey) {
			allowLease = false
			return actualVerifiedWithdrawRefusal(internal.txm,request,wallet)
		}
		return {}
	}
	await svc.acceptClWithdraw(CLIENT,{ keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:withdraw.data,value:'0',idempotencyKey:withdraw.paymentKey,
		clWithdrawRows:withdraw.rows,admissionVersion:CL_WITHDRAW_VERSION } as never,{} as unknown as VerifiedClRequest,passWork)

	for (let i=0;i<20 && !cluster.pendingKeys().includes(withdraw.paymentKey);i++) await new Promise((resolve) => setImmediate(resolve))
	assert.deepEqual(cluster.pendingKeys(),[withdraw.paymentKey],'an indeterminate immediate read-back preserves the same request at the FIFO head')
	assert.deepEqual(internal.clAdmission.gasLimitWithdrawRefusal(CLIENT,withdraw.paymentKey),{
		code:-32003,reason:'gas_limit_exceeded',requestFingerprint:fingerprint,
	},'SQLite committed the close before the immediate read-back failed')
	assert.equal(signatures,0,'the uncertain close never reaches the keyring')
	await svc.acceptClWithdraw(CLIENT,{ keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:second.data,value:'0',idempotencyKey:second.paymentKey,
		clWithdrawRows:[second.row],admissionVersion:CL_WITHDRAW_VERSION } as never,{} as unknown as VerifiedClRequest,passWork)
	assert.equal((internal.txm as unknown as { clWithdrawGasRefusalState(client:string,key:string,fingerprint:string):string })
		.clWithdrawGasRefusalState(CLIENT,second.paymentKey,clWithdrawFingerprint(ARRAY,CL_WITHDRAW_TARGET,second.data)),'open',
		'the later key has its own open tri-state and stays behind the committed original refusal')
	assert.deepEqual(cluster.pendingKeys(),[withdraw.paymentKey,second.paymentKey],'the earlier original key remains ahead of a later FIFO request')
	assert.throws(() => withdrawProof(svc,CLIENT,{ paymentKey:withdraw.paymentKey },true),/conflicts with a current queue or transaction/,
		'a committed marker with an unresolved queue entry does not publish a shrink permission')

	readBackUnavailable = false
	allowLease = true
	cluster.wake()
	for (let i=0;i<40 && !sentKeys.includes(second.paymentKey);i++) await new Promise((resolve) => setImmediate(resolve))
	assert.equal(sentKeys.filter((key) => key === withdraw.paymentKey).length,1,'the committed refusal is checked before any second TxManager.send comparison')
	assert.equal(sentKeys.filter((key) => key === second.paymentKey).length,1,'the later FIFO key continues after the committed refusal is removed')
	assert.ok(sentKeys.indexOf(withdraw.paymentKey) < sentKeys.indexOf(second.paymentKey),'the original waiting key retains its FIFO precedence')
	assert.equal(signatures,0,'neither the refused original key nor the service test send signs')
	assert.equal(internal.clWithdrawQueued.has(CLIENT + '\n' + withdraw.paymentKey),false)
	const proof = withdrawProof(svc,CLIENT,{ paymentKey:withdraw.paymentKey },true) as { status:string; gasLimitRefusal:unknown }
	assert.equal(proof.status,'UNKNOWN')
	assert.deepEqual(proof.gasLimitRefusal,{code:-32003,reason:'gas_limit_exceeded',requestFingerprint:fingerprint})
})

test('terminal O1 failure removes the signing entry and remains a distinct trusted lastFailure', async (t) => {
	const { svc } = await serviceFixture(t)
	const internal = svc as unknown as ServiceInternals
	const withdraw = makeWithdraw()
	const wallet = randomWallet().address
	internal.clPolicyShape = () => ({ guarded:true,batch:true })
	internal.clPool.matches = () => true
	internal.clPool.assessWallets = async () => ({ wallets:[wallet],complete:true })
	internal.policy.checkCall = () => ({ maxGas:'100000',method:'cl.withdrawNativeBatch',args:[],grant:{ maxInflightPerKey:1 } })
	internal.openClStop = () => ({ recheck:async () => undefined,close:noop })
	const manager = internal.txm as unknown as { send(request:SendRequest):Promise<unknown> }
	manager.send = async () => { throw new SignerError(ErrorCode.UPSTREAM,'balance read failed: RPC unavailable',{
		clLastFailure:true,clFailureKind:'O1',clFailureStage:'balance-read',wallet,
	}) }
	let callback: Promise<unknown> | undefined
	internal.clCluster = { run: (_key,run) => { callback = run(wallet,{ id:'o1-lease',occupy:noop } as never); return callback } }
	await svc.acceptClWithdraw(CLIENT,{ keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:withdraw.data,value:'0',idempotencyKey:withdraw.paymentKey,
		clWithdrawRows:[withdraw.row],admissionVersion:CL_WITHDRAW_VERSION } as never,{} as unknown as VerifiedClRequest,passWork)
	assert.ok(callback)
	await assert.rejects(callback)
	await new Promise((resolve) => setImmediate(resolve))
	assert.equal(internal.clWithdrawQueued.has(CLIENT + '\n' + withdraw.paymentKey),false,'a terminal O1 does not leave a stale SIGNING entry')
	assert.equal(field<number>(internal,'clWithdrawPending'),0)
	const proof = withdrawProof(svc,CLIENT,{ paymentKey:withdraw.paymentKey },true) as { status:string; lastFailure?:{reason:string}; refusal?:unknown }
	assert.equal(proof.status,'UNKNOWN')
	assert.equal(proof.lastFailure?.reason,'balance read failed: RPC unavailable')
	assert.equal(proof.refusal,undefined,'O1 is not reclassified as a policy refusal')
})

test('both new proof methods expose deduplicated original failures and strict cancelled subsets; old RPC shapes stay fixed', async (t) => {
	const { svc } = await serviceFixture(t)
	const internal = svc as unknown as ServiceInternals
	const realJobStatus = internal.clAdmission.jobStatus.bind(internal.clAdmission)
	const parent = { paymentKey: `vdr-settle:0x${'11'.repeat(32)}`, requestFingerprint: `0x${'22'.repeat(32)}` }
	internal.clAdmission.noteCancelledHash({ client: CLIENT, paymentKey: parent.paymentKey }, HASH_A)
	internal.clAdmission.noteCancelledHash({ client: CLIENT, paymentKey: parent.paymentKey }, HASH_A)
	internal.clAdmission.jobStatus = (() => ({ status: 'HELD', rows: [
		{ eventKey: `0x${'01'.repeat(32)}`, status: 'HELD', txHash: HASH_A },
		{ eventKey: `0x${'02'.repeat(32)}`, status: 'HELD', txHash: HASH_A },
	] })) as typeof internal.clAdmission.jobStatus
	const settlement = paymentProof(svc,CLIENT,parent,true) as { failures: string[]; cancelledFailures: string[]; rows: { reason?: string }[] }
	assert.deepEqual(settlement.failures, [HASH_A])
	assert.deepEqual(settlement.cancelledFailures, [HASH_A])
	assert.ok(settlement.cancelledFailures.every((hash) => settlement.failures.includes(hash)))
	assert.deepEqual(settlement.rows.map((row) => row.reason), ['cancelled', 'cancelled'])
	assert.equal('lastFailure' in settlement, false, 'a finalized cancellation is not a signer lastFailure')
	assert.equal('blockNumber' in (settlement as object), false)
	internal.clAdmission.noteFailure({ client: CLIENT, paymentKey: parent.paymentKey }, 'transient admission failure')
	internal.clAdmission.jobStatus = (() => ({ status: 'SETTLED', rows: [
		{ eventKey: `0x${'01'.repeat(32)}`, status: 'PAID', txHash: HASH_A },
	] })) as typeof internal.clAdmission.jobStatus
	const settledProof = paymentProof(svc,CLIENT,parent,true) as { failures: string[]; cancelledFailures: string[]; lastFailure?: unknown }
	assert.deepEqual(settledProof.failures, [HASH_A])
	assert.deepEqual(settledProof.cancelledFailures, [HASH_A], 'settled filtering retains the cancelled subset')
	assert.equal('lastFailure' in settledProof, false)
	internal.clAdmission.jobStatus = realJobStatus as typeof internal.clAdmission.jobStatus
	const oldPayment = svc.getClPayment(CLIENT, parent, true) as Record<string, unknown>
	assert.deepEqual(Object.keys(oldPayment).sort(), ['admissionVersion', 'paymentKey', 'requestFingerprint', 'rows', 'status'])
	const emptyParent = { paymentKey: `vdr-settle:0x${'53'.repeat(32)}`, requestFingerprint: `0x${'64'.repeat(32)}` }
	const emptySettlement = paymentProof(svc,CLIENT,emptyParent,true) as { failures: string[]; cancelledFailures: string[]; gasLimitRefusals: unknown[] }
	assert.deepEqual(emptySettlement.failures, [])
	assert.deepEqual(emptySettlement.cancelledFailures, [])
	assert.deepEqual(emptySettlement.gasLimitRefusals, [])
	const emptyWithdrawIdentity = makeWithdraw()
	const emptyWithdrawal = withdrawProof(svc,CLIENT,{ paymentKey: emptyWithdrawIdentity.paymentKey },true) as { failures: string[]; cancelledFailures: string[]; gasLimitRefusal: unknown }
	assert.deepEqual(emptyWithdrawal.failures, [])
	assert.deepEqual(emptyWithdrawal.cancelledFailures, [])
	assert.equal(emptyWithdrawal.gasLimitRefusal, null)

	const refusalRows = [0,1].map((index) => ({ blockNumber: 120, withdrawalIndex: index + 1, beneficiary: randomWallet().address }))
	const refusalKeys = refusalRows.map(({ blockNumber, withdrawalIndex }) => keccak256(AbiCoder.defaultAbiCoder().encode(['uint256','uint256'],[blockNumber,withdrawalIndex])))
	const refusalData = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n,6n],[1n,2n],refusalKeys,refusalRows.map((row) => row.beneficiary)])
	const refusalCall = { array: ARRAY, to: CL_WITHDRAW_TARGET, data: refusalData, sources: refusalRows }
	const refusalParent = { client: CLIENT, paymentKey: `vdr-settle:${keccak256(refusalData)}`, fingerprint: clJobFingerprint(refusalCall) }
	internal.clAdmission.acceptJob(refusalParent,refusalCall,clJobSourceRows(refusalData,refusalRows).rows)
	const refusalChild = internal.clAdmission.nextJobs(1).find(({ job }) => job.paymentKey === refusalParent.paymentKey)!.job
	assert.equal(internal.clAdmission.recordGasLimitRefusal({ ...refusalParent, childId: refusalChild.childId },refusalKeys),true)
	internal.clAdmission.jobStatus = (() => ({ status:'SETTLED',rows:refusalKeys.map((eventKey) => ({eventKey,status:'HELD'})) })) as typeof internal.clAdmission.jobStatus
	assert.throws(() => paymentProof(svc,CLIENT,{paymentKey:refusalParent.paymentKey,requestFingerprint:refusalParent.fingerprint},true),/conflicts with the current settlement row status/,
		'a SETTLED parent conflicts even when every refused row still has its required un-hashed HELD state')
	internal.clAdmission.jobStatus = (() => ({ status:'HELD',rows:[
		{eventKey:refusalKeys[0]!,status:'PAID',txHash:HASH_A},{eventKey:refusalKeys[1]!,status:'HELD'},
	] })) as typeof internal.clAdmission.jobStatus
	assert.throws(() => paymentProof(svc,CLIENT,{paymentKey:refusalParent.paymentKey,requestFingerprint:refusalParent.fingerprint},true),/conflicts with the current settlement row status/,
		'a refusal group conflicts when even one row is not an un-hashed HELD row')
	internal.clAdmission.jobStatus = (() => ({ status: 'SETTLED', rows: refusalKeys.map((eventKey) => ({ eventKey, status: 'PAID', txHash: HASH_A })) })) as typeof internal.clAdmission.jobStatus
	assert.throws(() => paymentProof(svc,CLIENT,{ paymentKey: refusalParent.paymentKey, requestFingerprint: refusalParent.fingerprint },true), /conflicts with the current settlement row status/,
		'a settled view cannot be published alongside the S6 shrink permission')
	internal.clAdmission.jobStatus = realJobStatus as typeof internal.clAdmission.jobStatus
	const refusalProof = paymentProof(svc,CLIENT,{ paymentKey: refusalParent.paymentKey, requestFingerprint: refusalParent.fingerprint },true) as { gasLimitRefusals: { code: number; reason: string; eventKeys: string[] }[] }
	assert.deepEqual(refusalProof.gasLimitRefusals,[{ code: -32003, reason: 'gas_limit_exceeded', eventKeys: refusalKeys }])

	const persistedWithdraw = makeWithdrawBatch()
	const withdrawFingerprint = clWithdrawFingerprint(ARRAY,CL_WITHDRAW_TARGET,persistedWithdraw.data)
	internal.clAdmission.recordGasLimitRefusal({ client: CLIENT, paymentKey: persistedWithdraw.paymentKey, fingerprint: withdrawFingerprint },[])
	const currentSender = randomWallet()
	const currentRecord = withdrawRecord(currentSender,persistedWithdraw.paymentKey,persistedWithdraw.data,{ status:'sent' })
	;(internal.txm as unknown as ManagerInternals).save(currentRecord)
	assert.throws(() => withdrawProof(svc,CLIENT,{ paymentKey:persistedWithdraw.paymentKey },true),/conflicts with a current queue or transaction/,
		'a durable shrink proof cannot hide a current signed transaction')
	;(internal.txm as unknown as ManagerInternals).records.delete(currentRecord.id)
	internal.clWithdrawQueued.set(CLIENT + '\n' + persistedWithdraw.paymentKey,{ fingerprint: withdrawFingerprint, phase: 'queued' })
	assert.throws(() => withdrawProof(svc,CLIENT,{ paymentKey: persistedWithdraw.paymentKey },true), /conflicts with a current queue or transaction/,
		'a durable S6 refusal is not published alongside a live queue state')
	internal.clWithdrawQueued.delete(CLIENT + '\n' + persistedWithdraw.paymentKey)
	const persistedWithdrawal = withdrawProof(svc,CLIENT,{ paymentKey: persistedWithdraw.paymentKey },true) as { status: string; gasLimitRefusal: unknown }
	assert.equal(persistedWithdrawal.status,'UNKNOWN')
	assert.deepEqual(persistedWithdrawal.gasLimitRefusal,{ code: -32003, reason: 'gas_limit_exceeded', requestFingerprint: withdrawFingerprint })
	internal.clPolicyShape = () => ({ guarded: true, batch: true })
	internal.policy.checkCall = () => ({ maxGas: '100000', method: 'cl.withdrawNativeBatch', args: [], grant: { maxInflightPerKey: 1 } })
	internal.clPool.matches = () => true
	internal.openClStop = () => ({ recheck: async () => undefined, close: noop })
	internal.clCluster = { run: async () => { throw new Error('durably refused key must not enter the signing queue') } }
	await assert.rejects(svc.acceptClWithdraw(CLIENT, {
		keyArray: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data: persistedWithdraw.data, value: '0',
		idempotencyKey: persistedWithdraw.paymentKey, clWithdrawRows: persistedWithdraw.rows, admissionVersion: CL_WITHDRAW_VERSION,
	} as never, {} as unknown as VerifiedClRequest, passWork), (error: unknown) => {
		assert.ok(error instanceof SignerError)
		assert.equal(error.code, ErrorCode.POLICY_DENIED)
		assert.deepEqual(error.data, { reason: 'gas_limit_exceeded', paymentKey: persistedWithdraw.paymentKey, requestFingerprint: withdrawFingerprint })
		return true
	})
	internal.clWithdrawQueued.delete(CLIENT + '\n' + persistedWithdraw.paymentKey)

	const withdraw = makeWithdraw()
	const sender = randomWallet()
	const record = withdrawRecord(sender, withdraw.paymentKey, withdraw.data, { status: 'cancelled', budgetWei: '1' })
	;(internal.txm as unknown as ManagerInternals).save(record)
	;(internal.txm as unknown as { noteClWithdrawFailure(record: TxRecord, hash: string, cancelled: boolean): void }).noteClWithdrawFailure(record, HASH_B, true)
	;(internal.txm as unknown as { noteClWithdrawFailure(record: TxRecord, hash: string, cancelled: boolean): void }).noteClWithdrawFailure(record, HASH_B, true)
	assert.equal('lastFailure' in withdrawProof(svc,CLIENT,{ paymentKey:withdraw.paymentKey },true),false,
		'a finalized cancellation does not create lastFailure before the test injects a separate O1')
	;(internal as unknown as { noteWithdrawLastFailure(client:string,paymentKey:string,reason:string):void }).noteWithdrawLastFailure(CLIENT,withdraw.paymentKey,'O1 '.repeat(100))
	const withdrawal = withdrawProof(svc,CLIENT,{ paymentKey: withdraw.paymentKey },true) as {
		status: string; failures: string[]; cancelledFailures: string[]; lastFailure?: { reason: string; at: number; hash?: string }
	}
	assert.equal(withdrawal.status, 'UNKNOWN')
	assert.deepEqual(withdrawal.failures, [HASH_B])
	assert.deepEqual(withdrawal.cancelledFailures, [HASH_B])
	assert.ok(withdrawal.cancelledFailures.every((hash) => withdrawal.failures.includes(hash)))
	assert.deepEqual(Object.keys(withdrawal.lastFailure ?? {}).sort(),['at','reason'],'withdraw lastFailure is independent, limited and has no hash or code')
	assert.equal(withdrawal.lastFailure?.reason.length,200)
	assert.equal(typeof withdrawal.lastFailure?.at,'number')
	;(internal as unknown as { clearWithdrawLastFailure(client:string,paymentKey:string):void }).clearWithdrawLastFailure(CLIENT,withdraw.paymentKey)
	assert.equal('lastFailure' in (withdrawProof(svc,CLIENT,{ paymentKey:withdraw.paymentKey },true) as object),false,
		'the successful-send cleanup path removes only the independent lastFailure field')
	internal.clWithdrawQueued.set(`${CLIENT}\n${withdraw.paymentKey}`, { fingerprint: 'same-request', phase: 'signing' })
	const signing = withdrawProof(svc,CLIENT,{ paymentKey: withdraw.paymentKey },true) as { status: string; failures: string[]; cancelledFailures: string[] }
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
	assert.throws(() => paymentProof(svc,CLIENT,parent,true), (error: unknown) =>
		error instanceof SignerError && error.code === ErrorCode.INTERNAL && (error.data as { reason?: unknown } | undefined)?.reason === 'proof_too_large')

	const withdraw = makeWithdraw()
	const validFrom = Wallet.createRandom().address
	const txm = internal.txm as unknown as { clWithdrawRecord(client: string, key: string): { trusted: boolean; record?: TxRecord } }
	const old = txm.clWithdrawRecord.bind(internal.txm)
	;(txm as unknown as { clWithdrawRecord: typeof txm.clWithdrawRecord }).clWithdrawRecord = () => ({
		trusted: true, record: { status: 'mined', hash: `0x${'91'.repeat(9000)}`, from: validFrom, nonce: 1 } as TxRecord,
	})
	assert.throws(() => withdrawProof(svc,CLIENT,{ paymentKey: withdraw.paymentKey },true), (error: unknown) =>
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
	retry.txm.setClAdmission({ isQueued: () => true, walletHasUncertainClaim: () => false, beginSigning: noop, recordSigned: noop, clearLastFailure: noop,
		childPayees: () => [{ eventKey:HASH_A },{ eventKey:HASH_B }],gasLimitRefusalIntentOutcome: () => 'not-committed' } as never,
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
