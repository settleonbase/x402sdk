import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { AbiCoder, FeeData, getAddress, Interface, Transaction, Wallet, keccak256 } from 'ethers'
import type { Alerter } from '../src/alerts'
import type { AuditLog } from '../src/audit'
import { CL_CHAIN_ID, CL_WITHDRAW_BATCH_SIGNATURE, CL_WITHDRAW_TARGET, ClAdmission, clJobFingerprint, clJobSourceRows, initializeClAdmission } from '../src/clAdmission'
import { loadConfig } from '../src/config'
import { ErrorCode, SignerError } from '../src/errors'
import { HdRoot, mnemonicToEntropyBytes, newMnemonic } from '../src/hd'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, saveRegistry, signRegistry } from '../src/registry'
import { SignerService } from '../src/service'
import { CL_SCOPE, ClScopeStop, type ScopeWork } from '../src/clScopeStop'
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
	get(query: { idempotencyKey?: string; client?: string }): TxRecord | undefined
	tick(): Promise<void>
	noteClWithdrawFailure(record: TxRecord, hash: string, cancelled: boolean): void
	spent: Map<string, bigint>
	state(chainId: number, address: string): { inflight: Set<string>; floor: number }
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

function nonClRecord(wallet: Wallet, key: string, overrides: Partial<TxRecord> = {}): TxRecord {
	const destination = Wallet.createRandom().address
	const tx = signed(wallet, Transaction.from({ chainId: CHAIN, nonce: 0, type: 2, to: destination, data: '0x', value: 0n,
		gasLimit: 200_000n, maxFeePerGas: 4n, maxPriorityFeePerGas: 1n }))
	const date = new Date(Date.now() - 61_000).toISOString()
	return { id: `${CHAIN}:${wallet.address.toLowerCase()}:0`, client: 'unrelated-client', array: 'OTHER', chainId: CHAIN,
		from: wallet.address, to: destination, data: '0x', value: '0', nonce: 0, gasLimit: '200000', type: 2,
		maxFeePerGas: '4', maxPriorityFeePerGas: '1', hash: tx.hash, hashes: [tx.hash], raw: tx.raw, idempotencyKey: key,
		status: 'sent', resends: 0, createdAt: date, updatedAt: date, lastSentAt: Date.now(), ...overrides }
}

function cancelledRecord(wallet: Wallet, key: string, data: string, reservation?: TxRecord['clReservation'], fingerprint?: string): TxRecord {
	const record = withdrawRecord(wallet, key, data, { status: 'cancelled', clReservation: reservation, clPaymentFingerprint: fingerprint, clHandoffComplete: true })
	const cancel = signed(wallet, Transaction.from({ chainId: CHAIN, nonce: record.nonce, type: 2, to: wallet.address,
		data: '0x', value: 0n, gasLimit: 21_000n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }))
	record.cancel = { hash: cancel.hash, raw: cancel.raw, createdAt: new Date().toISOString(), lastSentAt: Date.now(),
		gasLimit: '21000', type: 2, maxFeePerGas: '5', maxPriorityFeePerGas: '1' }
	return record
}

function managerFixture(t: TestContext, onAlert: (level: string, code: string, message: string) => void = noop, fenceOverride?: unknown) {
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
	const fallbackFence = { withWork: async (_scope: unknown, run: (work: ScopeWork) => unknown) => run(passWork) }
	const fence = typeof fenceOverride === 'function' ? (fenceOverride as (directory: string) => unknown)(dir) : fenceOverride ?? fallbackFence
	const audit = { write: noop } as unknown as AuditLog
	const alerter = { send: (level: string, code: string, message: string) => onAlert(level, code, message) } as unknown as Alerter
	const chainConfig = { [CHAIN]: { rpcUrls: ['http://127.0.0.1:1'], resendAfterMs: 0, maxResends: 2, receiptPollMs: 1000 } }
	const journal = join(dir, 'journal')
	const receipts = new Map<string, ReceiptShape>()
	const transactions = new Map<string, unknown>()
	const broadcasts: string[] = []
	let finalized = 100
	const configure = (manager: TxManager) => {
		manager.setClAdmission(undefined, () => ({ recheck: async () => undefined, close: noop }), true)
		manager.setClDailyBudgetResolver((record) => record.dailyBudgetWei === undefined ? null : BigInt(record.dailyBudgetWei))
		Object.assign(manager.provider(CHAIN), {
			getBalance: async () => 10n ** 30n,
			getFeeData: async () => new FeeData(4n, 4n, 1n),
			getTransactionCount: async (_address: string, _tag: string) => 0,
			getTransactionReceipt: async (hash: string) => receipts.get(hash.toLowerCase()) ?? null,
			getTransaction: async (hash: string) => transactions.get(hash.toLowerCase()) ?? null,
			getBlock: async (tag: string | number) => tag === 'finalized' ? { number: finalized, hash: BLOCK_HASH } : { number: Number(tag), hash: BLOCK_HASH },
			broadcastTransaction: async (raw: string) => {
				broadcasts.push(raw)
				return { hash: Transaction.from(raw).hash! }
			},
		})
	}
	const makeManager = () => {
		const manager = new TxManager(chainConfig, keyring, audit, alerter, journal, 0, fence as never)
		configure(manager)
		return manager
	}
	const txm = makeManager()
	return {
		txm, wallet, receipts, transactions, broadcasts, alerter, dir, keyring,
		internals: txm as unknown as ManagerInternals,
		setFinalized: (height: number) => { finalized = height },
		signatures: () => signatures,
		restart: () => { const restarted = makeManager(); return { txm: restarted, internals: restarted as unknown as ManagerInternals } },
	}
}

function receipt(hash: string, from: string, to: string, overrides: Partial<ReceiptShape> = {}): ReceiptShape {
	return { hash, from, to, status: 1, blockNumber: 10, blockHash: BLOCK_HASH, gasUsed: 21_000n, gasPrice: 5n, logs: [], ...overrides }
}

function addRecord(txm: TxManager, rec: TxRecord): void {
	const manager = txm as unknown as ManagerInternals
	manager.save(rec)
	if (rec.status === 'sent' || rec.status === 'stuck' || rec.clHandoffComplete === false) {
		const state = manager.state(rec.chainId, rec.from)
		state.inflight.add(rec.id)
		state.floor = Math.max(state.floor, rec.nonce + 1)
	}
}

async function openRealScope(scope: ClScopeStop): Promise<void> {
	const coverage = async () => ({ pending: 0, unknown: 0 })
	const acquired = await scope.request(coverage)
	assert.equal(acquired.phase, 'acquired')
	assert.ok(acquired.generation)
	const opened = await scope.release(acquired.generation!, coverage)
	assert.equal(opened.phase, 'open')
}

async function leaveRealScopeEffectUnfinished(dir: string, key: string): Promise<void> {
	const modulePath = require.resolve('../src/clScopeStop')
	const child = spawn(process.execPath, ['-e', `
		const { ClScopeStop, CL_SCOPE } = require(process.argv[1])
		const scope = new ClScopeStop(process.argv[2])
		scope.withWork(CL_SCOPE, (work) => work.effect(process.argv[3], async () => {
			console.log('durable-effect-entered')
			await new Promise(() => {})
		})).catch((error) => { console.error(error); process.exit(1) })
	`, modulePath, dir, key], { stdio: ['ignore', 'pipe', 'pipe'] })
	const ready = new Promise<void>((resolve, reject) => {
		child.stdout.once('data', (chunk: Buffer) => chunk.toString().includes('durable-effect-entered') ? resolve() : reject(new Error('unexpected child output')))
		child.once('exit', (code) => reject(new Error(`effect worker exited before durable intent: ${code}`)))
		child.once('error', reject)
	})
	await ready
	const exited = once(child, 'exit')
	child.kill('SIGTERM')
	assert.deepEqual(await exited, [null, 'SIGTERM'], 'crashing the effect worker leaves the fsynced intent on disk')
}

function scopeIntentPath(dir: string, key: string): string {
	return join(dir, 'cl-scope-stop', 'intents', createHash('sha256').update(key).digest('hex'))
}

test('a real tick does not revisit a non-CL STUCK record', async (t) => {
	const f = managerFixture(t)
	const rec = nonClRecord(f.wallet, 'legacy-other', { status: 'stuck', resends: 2,
		createdAt: new Date(Date.now() - 600_000).toISOString(), updatedAt: new Date(Date.now() - 600_000).toISOString(), lastSentAt: Date.now() - 600_000 })
	addRecord(f.txm, rec)
	f.internals.state(CHAIN, f.wallet.address).inflight.delete(rec.id)
	let receiptReads = 0
	let nonceReads = 0
	let transactionReads = 0
	Object.assign(f.txm.provider(CHAIN), {
		getTransactionReceipt: async () => { receiptReads++; return null },
		getTransactionCount: async () => { nonceReads++; return 0 },
		getTransaction: async () => { transactionReads++; return null },
	})
	const signaturesBefore = f.signatures()
	const broadcastsBefore = f.broadcasts.length
	await f.internals.tick()
	assert.equal(receiptReads, 0, 'true tick must not revisit non-CL STUCK')
	assert.equal(nonceReads, 0, 'true tick must not revisit non-CL STUCK')
	assert.equal(transactionReads, 0, 'true tick must not revisit non-CL STUCK')
	assert.equal(f.broadcasts.length, broadcastsBefore, 'true tick must not revisit non-CL STUCK')
	assert.equal(f.signatures(), signaturesBefore, 'true tick must not revisit non-CL STUCK')
	assert.equal(f.txm.get({ idempotencyKey: 'legacy-other', client: 'unrelated-client' })?.status, 'stuck')
})

test('open cancellation finality rejects a transaction object that mismatches the signed terminal credential', async (t) => {
	const f = managerFixture(t)
	const request = makeWithdraw()
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data, { status: 'sent' })
	const cancel = signed(f.wallet, Transaction.from({ chainId: CHAIN, nonce: rec.nonce, type: 2, to: f.wallet.address,
		data: '0x', value: 0n, gasLimit: 21_000n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }))
	rec.cancel = { hash: cancel.hash, raw: cancel.raw, createdAt: new Date().toISOString(), lastSentAt: Date.now(),
		gasLimit: '21000', type: 2, maxFeePerGas: '5', maxPriorityFeePerGas: '1' }
	addRecord(f.txm, rec)
	f.receipts.set(cancel.hash, receipt(cancel.hash, f.wallet.address, f.wallet.address))
	Object.assign(f.txm.provider(CHAIN), {
		getTransaction: async (hash: string) => hash.toLowerCase() === cancel.hash.toLowerCase() ? {
			hash: cancel.hash, from: f.wallet.address, chainId: BigInt(CHAIN), nonce: rec.nonce, to: f.wallet.address,
			value: 0n, data: '0x', gasLimit: 22_000n, type: 2, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n,
		} : null,
	})
	await f.internals.track(rec)
	assert.equal(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.status, 'sent')
	assert.deepEqual(f.txm.clWithdrawFailureOf(CLIENT, request.paymentKey), { failures: [], cancelledFailures: [] })
	assert.equal(f.broadcasts.length, 0, 'the mismatched transaction object neither authorizes terminal bookkeeping nor starts a replacement')
})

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
	const manager = f.txm as unknown as { chains: Map<number, unknown>; trackClCancellation(ctx: unknown, record: TxRecord, work: ScopeWork): Promise<void> }
	const broadcastsBeforeOriginalFinality = f.broadcasts.length
	await manager.trackClCancellation(manager.chains.get(CHAIN), pending, passWork)
	const paid = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.equal(paid.status, 'mined')
	assert.equal(f.broadcasts.length, broadcastsBeforeOriginalFinality, 'the finalized original wins without broadcasting the cancellation raw')
	assert.deepEqual(f.txm.clWithdrawFailureOf(CLIENT, request.paymentKey), { failures: [], cancelledFailures: [] })
	assert.deepEqual(paid.hashes, [rec.hash])

	const g = managerFixture(t)
	const second = makeWithdraw()
	const secondRec = withdrawRecord(g.wallet, second.paymentKey, second.data)
	addRecord(g.txm, secondRec)
	const signaturesBeforeReadError = g.signatures()
	const broadcastsBeforeReadError = g.broadcasts.length
	Object.assign(g.txm.provider(CHAIN), { getTransactionReceipt: async () => { throw new Error('read unavailable') } })
	await g.internals.track(secondRec)
	assert.equal(g.txm.get({ idempotencyKey: second.paymentKey, client: CLIENT })?.cancel, undefined)
	assert.equal(g.signatures(), signaturesBeforeReadError, 'a receipt-read failure does not sign a cancellation')
	assert.equal(g.broadcasts.length, broadcastsBeforeReadError, 'a receipt-read failure does not broadcast in the failing round')
	assert.equal(g.txm.get({ idempotencyKey: second.paymentKey, client: CLIENT })?.status, 'sent')
	assert.deepEqual(g.txm.clWithdrawFailureOf(CLIENT, second.paymentKey), { failures: [], cancelledFailures: [] })
})

test('withdraw retry rechecks qualification synchronously after its final STOP wait and does not use the key when stale', async (t) => {
	const f = managerFixture(t)
	const request = makeWithdraw()
	const fingerprint = clWithdrawFingerprint(ARRAY, CL_WITHDRAW_TARGET, request.data)
	const terminal = cancelledRecord(f.wallet, request.paymentKey, request.data, undefined, fingerprint)
	addRecord(f.txm, terminal)
	let eligible = true
	let stopChecks = 0
	f.txm.setClAdmission(undefined, () => ({ recheck: async () => {
		stopChecks++
		if (stopChecks === 2) eligible = false
	}, close: noop }), true)
	const before = f.signatures()
	const beforeBroadcasts = f.broadcasts.length
	await assert.rejects(f.txm.send({ client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: [f.wallet.address],
		to: CL_WITHDRAW_TARGET, data: request.data, value: 0n, gasLimit: 200_000n, maxGas: 200_000n,
		idempotencyKey: request.paymentKey, clPaymentFingerprint: fingerprint, maxInflightPerKey: 1,
		method: 'cl.withdrawNativeBatch', skipSimulation: true,
		clRetryGuard: async () => undefined, clRetryGuardSync: () => eligible }), { code: ErrorCode.NO_IDLE_KEY })
	assert.equal(f.signatures(), before, 'the actual withdraw send boundary rejects stale qualification before key use')
	assert.equal(f.broadcasts.length, beforeBroadcasts, 'a stale withdraw retry does not broadcast')
	assert.equal(stopChecks, 2, 'STOP remains the last asynchronous check before the synchronous qualification guard')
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
	const broadcastsBeforeReadError = f.broadcasts.length
	const getReceipt = f.txm.provider(CHAIN).getTransactionReceipt
	Object.assign(f.txm.provider(CHAIN), { getTransactionReceipt: async (hash: string) => {
		if (hash.toLowerCase() === pending.cancel!.hash.toLowerCase()) throw new Error('cancel receipt read unavailable')
		return null
	} })
	await f.internals.track(pending)
	assert.equal(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.status, 'sent')
	assert.equal(f.signatures(), before, 'a replacement receipt read failure does not create a second signature')
	assert.deepEqual(f.txm.clWithdrawFailureOf(CLIENT, request.paymentKey), { failures: [], cancelledFailures: [] })
	assert.equal(f.broadcasts.length, broadcastsBeforeReadError, 'the receipt-error round does not broadcast even the saved raw')
	assert.ok(f.broadcasts.includes(raw), 'the earlier round broadcast the durable cancellation raw')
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

test('a real scope resumes only the same cancellation raw after refusal or ambiguity, through STOP and restart',
	{ skip: process.platform === 'linux' && existsSync('/usr/bin/flock') ? false : 'requires /usr/bin/flock for the real scope lock' }, async (t) => {
	for (const firstOutcome of ['rejected', 'ambiguous'] as const) {
		let scope: ClScopeStop | undefined
		const f = managerFixture(t, noop, (dir: string) => {
			scope = new ClScopeStop(dir)
			return scope
		})
		await openRealScope(scope!)
		let stop = false
		f.txm.setClAdmission(undefined, () => ({ recheck: async () => { if (stop) throw new Error('CL STOP is closed') }, close: noop }), true)
		let first = true
		Object.assign(f.txm.provider(CHAIN), {
			getTransactionCount: async (_address: string, _tag: string) => 0,
			broadcastTransaction: async (raw: string) => {
				f.broadcasts.push(raw)
				if (first) {
					first = false
					throw new Error(firstOutcome === 'rejected' ? 'insufficient funds for gas * price + value' : 'gateway timeout')
				}
				return { hash: Transaction.from(raw).hash! }
			},
		})
		const request = makeWithdraw()
		const rec = withdrawRecord(f.wallet, request.paymentKey, request.data, { createdAt: new Date(Date.now() - 61_000).toISOString() })
		addRecord(f.txm, rec)
		await f.internals.track(rec)
		const pending = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
		const raw = pending.cancel!.raw
		assert.equal(pending.cancel!.broadcastOutcome, firstOutcome === 'rejected' ? 'rejected' : 'unknown')
		const beforeStop = f.broadcasts.length
		stop = true
		await assert.rejects(f.internals.track(pending), /(CL STOP is closed|CL scope is stopped, changing or cannot be verified)/)
		assert.deepEqual(f.broadcasts.slice(beforeStop), [], 'a STOP refusal does not invoke the RPC')
		stop = false
		const beforeReplay = f.broadcasts.length
		await f.internals.track(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!)
		assert.deepEqual(f.broadcasts.slice(beforeReplay), [raw], 'one retry broadcasts exactly the originally signed raw')
		const restarted = f.restart()
		const beforeRestart = f.broadcasts.length
		await restarted.internals.track(restarted.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!)
		assert.deepEqual(f.broadcasts.slice(beforeRestart), [raw], 'restart resumes the durable cancellation raw, never a new signature')
		assert.equal(f.signatures(), 1)
	}

	// Race a real STOP request after the last async qualification check but before the final metadata/key-use boundary.
	for (const lane of ['withdraw', 'settlement'] as const) {
		let scope: ClScopeStop | undefined
		const f = managerFixture(t, noop, (dir: string) => { scope = new ClScopeStop(dir); return scope })
		await openRealScope(scope!)
		const request = lane === 'withdraw' ? makeWithdraw() : (() => {
			const data = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [HASH_A], [f.wallet.address]])
			return { paymentKey: `vdr-settle:${keccak256(data)}`, data }
		})()
		const fingerprint = lane === 'withdraw' ? clWithdrawFingerprint(ARRAY, CL_WITHDRAW_TARGET, request.data) : HASH_B
		const childId = `child:${randomBytes(16).toString('hex')}`
		const reservation = lane === 'settlement' ? { client: CLIENT, paymentKey: request.paymentKey, fingerprint, childId } : undefined
		const terminal = cancelledRecord(f.wallet, lane === 'withdraw' ? request.paymentKey : childId, request.data, reservation, fingerprint)
		addRecord(f.txm, terminal)
		if (lane === 'settlement') f.txm.setClAdmission({
			isQueued: () => true, beginSigning: noop, recordSigned: noop, clearLastFailure: noop, walletHasUncertainClaim: () => false,
			childPayees: () => [],
		} as never, () => ({ recheck: async () => undefined, close: noop }), true)
		let calls = 0
		let signalEntered!: () => void
		let releaseGuard!: () => void
		const entered = new Promise<void>((resolve) => { signalEntered = resolve })
		const held = new Promise<void>((resolve) => { releaseGuard = resolve })
		const guard = async () => { calls++; if (calls === 2) { signalEntered(); await held } }
		const sendRequest: SendRequest = {
			client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: [f.wallet.address], to: CL_WITHDRAW_TARGET, data: request.data,
			value: 0n, gasLimit: 200_000n, maxGas: 200_000n, idempotencyKey: lane === 'withdraw' ? request.paymentKey : childId,
			clPaymentFingerprint: lane === 'withdraw' ? fingerprint : undefined, clReservation: reservation,
			clGasLimits: reservation ? new Map([[f.wallet.address, 100_000n]]) : undefined, maxInflightPerKey: 1,
			method: lane === 'settlement' ? 'settleNodeRewardsGuarded' : 'cl.withdrawNativeBatch', skipSimulation: true,
			clRetryGuard: guard, clRetryGuardSync: () => true,
		}
		const signaturesBefore = f.signatures()
		const broadcastsBefore = f.broadcasts.length
		const attempt = f.txm.send(sendRequest)
		await entered
		const stopRequest = scope!.request(async () => ({ pending: 0, unknown: 0 }))
		for (let spin = 0; spin < 100 && scope!.admissionGeneration() !== null; spin++) await new Promise((resolve) => setTimeout(resolve, 2))
		assert.equal(scope!.admissionGeneration(), null, `${lane}: the STOP request closes admission while the last qualification check is suspended`)
		releaseGuard()
		await assert.rejects(attempt, /(CL STOP|CL scope is stopped, changing or cannot be verified)/)
		assert.equal(f.signatures(), signaturesBefore, `${lane}: the real final STOP race produces zero signatures`)
		assert.equal(f.broadcasts.length, broadcastsBefore, `${lane}: the real final STOP race produces zero broadcasts`)
		let stopped = await stopRequest
		if (stopped.phase === 'draining') stopped = await scope!.request(async () => ({ pending: 0, unknown: 0 }))
		assert.equal(stopped.phase, 'acquired', `${lane}: the real STOP lease is obtainable after confirmed no-signature completion`)
		await scope!.release(stopped.generation!, async () => ({ pending: 0, unknown: 0 }))
		sendRequest.clRetryGuard = async () => undefined
		const retried = await f.txm.send(sendRequest)
		assert.equal(retried.status, 'sent', `${lane}: after STOP release the same FIFO key can be leased and signed`)
		assert.equal(f.signatures(), signaturesBefore + 1)
		assert.equal(f.broadcasts.length, broadcastsBefore + 1)
	}

	// Qualification changes inside the real effect's final wallet-lock callback, after all async checks.
	let qualificationStillValid = true
	let changeAtKeyUse = true
	let syncScope: ClScopeStop | undefined
	const sync = managerFixture(t, noop, (dir: string) => { syncScope = new ClScopeStop(dir); return syncScope })
	await openRealScope(syncScope!)
	const data = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [HASH_A], [sync.wallet.address]])
	const paymentKey = `vdr-settle:${keccak256(data)}`
	const childId = `child:${randomBytes(16).toString('hex')}`
	const fingerprint = HASH_B
	const reservation = { client: CLIENT, paymentKey, fingerprint, childId }
	addRecord(sync.txm, cancelledRecord(sync.wallet, childId, data, reservation))
	sync.txm.setClAdmission({ isQueued: () => true, beginSigning: noop, recordSigned: noop, clearLastFailure: noop,
		walletHasUncertainClaim: () => false, childPayees: () => [] } as never, () => ({ recheck: async () => undefined, close: noop }), true)
	sync.txm.setWalletOwnership(() => true, (_array, _address, sign) => {
		if (changeAtKeyUse) qualificationStillValid = false
		return sign()
	})
	const qualificationRequest: SendRequest = { client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: [sync.wallet.address], to: CL_WITHDRAW_TARGET,
		data, value: 0n, gasLimit: 200_000n, maxGas: 200_000n, idempotencyKey: childId, clReservation: reservation,
		clGasLimits: new Map([[sync.wallet.address, 100_000n]]), maxInflightPerKey: 1, method: 'settleNodeRewardsGuarded', skipSimulation: true,
		clRetryGuard: async () => undefined, clRetryGuardSync: () => qualificationStillValid }
	const syncSignatures = sync.signatures()
	const syncBroadcasts = sync.broadcasts.length
	await assert.rejects(sync.txm.send(qualificationRequest), { code: ErrorCode.NO_IDLE_KEY })
	assert.equal(sync.signatures(), syncSignatures)
	assert.equal(sync.broadcasts.length, syncBroadcasts)
	const acquired = await syncScope!.request(async () => ({ pending: 0, unknown: 0 }))
	assert.equal(acquired.phase, 'acquired', 'a confirmed no-signature qualification loss leaves no unresolved scope intent')
	await syncScope!.release(acquired.generation!, async () => ({ pending: 0, unknown: 0 }))
	qualificationStillValid = true
	changeAtKeyUse = false
	assert.equal((await sync.txm.send(qualificationRequest)).status, 'sent', 'the same key can be re-leased after the no-signature result')
	assert.equal(sync.signatures(), syncSignatures + 1)
	assert.equal(sync.broadcasts.length, syncBroadcasts + 1)
})

test('an unidentified finalized nonce advance stays STUCK and does not become cancelled', async (t) => {
	const critical: string[] = []
	const f = managerFixture(t, (level, code) => { if (level === 'critical') critical.push(code) })
	const request = makeWithdraw()
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data)
	addRecord(f.txm, rec)
	let finalizedNonce = 0
	Object.assign(f.txm.provider(CHAIN), { getTransactionCount: async (_address: string, tag: string) => tag === 'latest' ? 1 : tag === 'finalized' ? finalizedNonce : 0 })
	await f.internals.track(rec)
	assert.equal(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.status, 'sent', 'latest-only nonce movement postpones action but cannot declare STUCK')
	assert.equal(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.cancel, undefined)
	assert.equal(f.txm.inflightCount(CHAIN, f.wallet.address), 1)
	finalizedNonce = 1
	await f.internals.track(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!)
	const stuck = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.equal(stuck.status, 'stuck')
	assert.equal(stuck.cancel, undefined)
	assert.equal(f.txm.inflightCount(CHAIN, f.wallet.address), 1, 'finalized unproven nonce keeps the wallet occupied')
	assert.deepEqual(f.txm.clWithdrawFailureOf(CLIENT, request.paymentKey), { failures: [], cancelledFailures: [] })
	assert.ok(critical.some((code) => code.startsWith('replaced:')))
	const broadcastsBeforeReadonlyTick = f.broadcasts.length
	const signaturesBeforeReadonlyTick = f.signatures()
	await f.internals.track(stuck)
	assert.equal(f.broadcasts.length, broadcastsBeforeReadonlyTick, 'subsequent STUCK review is read-only')
	assert.equal(f.signatures(), signaturesBeforeReadonlyTick)
	assert.equal(f.txm.inflightCount(CHAIN, f.wallet.address), 1)

	const g = managerFixture(t, (level, code) => { if (level === 'critical') critical.push(code) })
	const pendingRequest = makeWithdraw()
	const pendingRec = withdrawRecord(g.wallet, pendingRequest.paymentKey, pendingRequest.data)
	addRecord(g.txm, pendingRec)
	await g.internals.track(pendingRec)
	const pending = g.txm.get({ idempotencyKey: pendingRequest.paymentKey, client: CLIENT })!
	assert.ok(pending.cancel)
	g.transactions.set(pending.cancel!.hash, { hash: pending.cancel!.hash })
	Object.assign(g.txm.provider(CHAIN), { getTransactionCount: async (_address: string, tag: string) => tag === 'latest' || tag === 'finalized' ? 1 : 0 })
	const broadcastsBefore = g.broadcasts.length
	await g.internals.track(pending)
	assert.equal(g.txm.get({ idempotencyKey: pendingRequest.paymentKey, client: CLIENT })?.status, 'stuck')
	assert.equal(g.broadcasts.length, broadcastsBefore, 'a visible unfinalized cancellation does not override finalized nonce evidence')
	assert.deepEqual(g.txm.clWithdrawFailureOf(CLIENT, pendingRequest.paymentKey), { failures: [], cancelledFailures: [] })
	assert.ok(critical.some((code) => code.startsWith('replaced:')), 'finalized nonce advance without a finalized matching cancellation is quarantined')
	Object.assign(g.txm.provider(CHAIN), { getTransactionCount: async () => 0 })
	const beforeStuckReview = g.broadcasts.length
	await g.internals.track(g.txm.get({ idempotencyKey: pendingRequest.paymentKey, client: CLIENT })!)
	assert.deepEqual(g.broadcasts.slice(beforeStuckReview), [], 'an already STUCK cancellation stays read-only even if later nonce reads disagree')
})

test('a candidate that returns through the identity gate with its nonce taken is quarantined as STUCK with a critical alarm', async (t) => {
	const critical: string[] = []
	const f = managerFixture(t, (level, code) => { if (level === 'critical') critical.push(code) })
	const request = makeWithdraw()
	const reservation = { client: CLIENT, paymentKey: request.paymentKey, fingerprint: 'fingerprint-identity' }
	// The record's nonce disagrees with its signed raw, so the identity gate returns while the nonce is taken.
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data, { clReservation: reservation, nonce: 5 })
	addRecord(f.txm, rec)
	Object.assign(f.txm.provider(CHAIN), { getTransactionCount: async () => 6 })
	const signaturesBefore = f.signatures()
	await f.internals.track(rec)
	const current = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.equal(current.status, 'stuck', 'a taken nonce quarantines the candidate on its identity-gate return')
	assert.ok(critical.some((code) => /^(replaced|receipt):/.test(code)), 'the quarantine raises a critical alarm')
	assert.equal(f.signatures(), signaturesBefore, 'a quarantined candidate signs nothing')
	assert.deepEqual(f.broadcasts, [], 'a quarantined candidate broadcasts nothing')
})

test('a candidate that returns through an untrusted journal is not quarantined and the journal takes no new record', async (t) => {
	const critical: string[] = []
	const f = managerFixture(t, (level, code) => { if (level === 'critical') critical.push(code) })
	const request = makeWithdraw()
	const reservation = { client: CLIENT, paymentKey: request.paymentKey, fingerprint: 'fingerprint-untrusted-journal' }
	// The record matches its signed raw; only the untrusted journal makes the gate return.
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data, { clReservation: reservation })
	addRecord(f.txm, rec)
	const trust = f.txm as unknown as { clJournalTrusted: boolean }
	trust.clJournalTrusted = false
	Object.assign(f.txm.provider(CHAIN), { getTransactionCount: async () => 6 })
	const journal = join(f.dir, 'journal')
	const journalBefore = readFileSync(journal, 'utf8')
	const signaturesBefore = f.signatures()
	await f.internals.track(rec)
	const current = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.notEqual(current.status, 'stuck', 'an untrusted journal does not quarantine the candidate')
	assert.equal(current.status, rec.status, 'the candidate keeps its status on the untrusted-journal return')
	assert.ok(!critical.some((code) => /^(replaced|receipt):/.test(code)), 'the untrusted-journal return raises no STUCK critical alarm')
	assert.equal(readFileSync(journal, 'utf8'), journalBefore, 'the untrusted-journal return appends nothing to the journal')
	assert.equal(f.signatures(), signaturesBefore, 'the untrusted-journal return signs nothing')
	assert.deepEqual(f.broadcasts, [], 'the untrusted-journal return broadcasts nothing')
})

test('a CL terminal record with an unfinished handoff is not published by a save or by the publish method, and a finished one is published once', (t) => {
	const f = managerFixture(t)
	const seen: TxRecord[] = []
	f.txm.onTerminal((rec) => { seen.push(rec) })
	const request = makeWithdraw()
	const reservation = { client: CLIENT, paymentKey: request.paymentKey, fingerprint: 'fingerprint-publish-gate' }
	const unfinished = withdrawRecord(f.wallet, request.paymentKey, request.data, { status: 'mined', clReservation: reservation, clHandoffComplete: false })
	const publish = (f.txm as unknown as { notifyTerminal(rec: TxRecord): void }).notifyTerminal.bind(f.txm)
	f.internals.save(unfinished)
	assert.equal(seen.length, 0, 'a save does not publish a CL terminal record whose handoff is unfinished')
	publish(unfinished)
	assert.equal(seen.length, 0, 'the publish method itself refuses an unfinished CL handoff')
	const finished = { ...unfinished, clHandoffComplete: true, updatedAt: new Date().toISOString() }
	f.internals.save(finished)
	assert.equal(seen.length, 1, 'the finished handoff is published once')
	f.internals.save({ ...finished, updatedAt: new Date().toISOString() })
	assert.equal(seen.length, 1, 'a repeated terminal save does not publish the record again')
})

test('a noncanonical or mismatched original receipt is not trusted when finalized nonce evidence advances', async (t) => {
	for (const conflict of ['noncanonical-block', 'chain-transaction-mismatch'] as const) {
		const alerts: string[] = []
		const f = managerFixture(t, (level, code) => { if (level === 'critical') alerts.push(code) })
		const request = makeWithdraw()
		const rec = withdrawRecord(f.wallet, request.paymentKey, request.data)
		addRecord(f.txm, rec)
		Object.assign(f.txm.provider(CHAIN), { getTransactionCount: async () => 1 })
		if (conflict === 'noncanonical-block') {
			f.receipts.set(rec.hash, receipt(rec.hash, f.wallet.address, CL_WITHDRAW_TARGET, { blockHash: `0x${'dd'.repeat(32)}` }))
		} else {
			f.receipts.set(rec.hash, receipt(rec.hash, f.wallet.address, CL_WITHDRAW_TARGET))
			f.transactions.set(rec.hash, { hash: rec.hash, from: f.wallet.address, to: CL_WITHDRAW_TARGET, chainId: BigInt(CHAIN + 1),
				nonce: rec.nonce, value: 0n, data: rec.data })
		}
		const before = f.signatures()
		await f.internals.track(rec)
		const current = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
		assert.equal(current.status, 'stuck', `${conflict}: matching receipt envelope fields do not cover the conflicting finalized evidence`)
		assert.equal(current.cancel, undefined, 'untrusted receipts do not authorize payment or cancellation')
		assert.equal(f.signatures(), before)
		assert.equal(f.txm.inflightCount(CHAIN, f.wallet.address), 1)
		assert.ok(alerts.some((code) => code.startsWith('replaced:') || code.startsWith('receipt:')))
	}
})

test('finalized nonce evidence still quarantines a CL payment when the later latest read fails', async (t) => {
	const f = managerFixture(t)
	const request = makeWithdraw()
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data, { createdAt: new Date(Date.now() - 61_000).toISOString() })
	addRecord(f.txm, rec)
	const tags: string[] = []
	Object.assign(f.txm.provider(CHAIN), { getTransactionCount: async (_address: string, tag: string) => {
		tags.push(tag)
		if (tag === 'finalized') return 1
		throw new Error('latest is unavailable')
	} })
	const signaturesBefore = f.signatures()
	await f.internals.track(rec)
	assert.equal(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.status, 'stuck')
	assert.deepEqual(tags, ['finalized'], 'latest is not read when finalized already proves nonce consumption')
	assert.equal(f.signatures(), signaturesBefore)
	assert.equal(f.broadcasts.length, 0)
})

test('a canonical successful original receipt is mined before finality', async (t) => {
	const critical: string[] = []
	const f = managerFixture(t, (level, code) => { if (level === 'critical') critical.push(code) })
	const request = makeWithdraw()
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data)
	addRecord(f.txm, rec)
	f.setFinalized(9)
	f.receipts.set(rec.hash, receipt(rec.hash, f.wallet.address, CL_WITHDRAW_TARGET, { blockNumber: 10 }))
	Object.assign(f.txm.provider(CHAIN), { getTransactionCount: async (_address: string, _tag: string) => 1 })
	const signaturesBefore = f.signatures()
	await f.internals.track(rec)
	const mined = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.equal(mined.status, 'mined', 'a canonical successful receipt proves the withdrawal as mined regardless of the finalized head')
	assert.equal(mined.cancel, undefined)
	assert.equal(f.signatures(), signaturesBefore)
	assert.equal(f.txm.inflightCount(CHAIN, f.wallet.address), 0)
	assert.equal(critical.some((code) => code.startsWith('replaced:')), false)
})

test('a canonical finalized original rollback is recorded as reverted, not paid or replaced', async (t) => {
	const f = managerFixture(t)
	const request = makeWithdraw()
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data)
	addRecord(f.txm, rec)
	f.receipts.set(rec.hash, receipt(rec.hash, f.wallet.address, CL_WITHDRAW_TARGET, { status: 0 }))
	const before = f.signatures()
	await f.internals.tick()
	const current = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.equal(current.status, 'reverted')
	assert.equal(current.cancel, undefined, 'a canonical rollback is a terminal original attempt, not evidence for a zero-value replacement')
	assert.deepEqual(f.txm.clWithdrawFailureOf(CLIENT, request.paymentKey), { failures: [rec.hash], cancelledFailures: [] })
	assert.equal(f.signatures(), before)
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

test('a second STOP refusal returns only this attempt reservation and low balance never signs a cancellation', async (t) => {
	const f = managerFixture(t)
	const request = makeWithdraw()
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data, { budgetWei: '50000', dailyBudgetWei: '1000000' })
	addRecord(f.txm, rec)
	const spendKey = `${new Date().toISOString().slice(0, 10)}:${CHAIN}:${f.wallet.address.toLowerCase()}`
	f.internals.spent.set(spendKey, 50_000n)
	let checks = 0
	f.txm.setClAdmission(undefined, () => ({ recheck: async () => { checks++; if (checks === 2) throw new Error('second STOP check failed') }, close: noop }), true)
	const before = f.signatures()
	await assert.rejects(f.internals.track(rec), /second STOP check failed/)
	assert.equal(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.cancel, undefined)
	assert.equal(f.signatures(), before, 'a second STOP refusal happens before signing')
	assert.equal(f.internals.spent.get(spendKey), 50_000n, 'the current attempt returns its additional 55,000 reservation')
	f.txm.setClAdmission(undefined, () => ({ recheck: async () => undefined, close: noop }), true)
	Object.assign(f.txm.provider(CHAIN), { getBalance: async () => 0n })
	await f.internals.track(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!)
	assert.equal(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.cancel, undefined)
	assert.equal(f.signatures(), before, 'insufficient balance cannot pass the existing worst-case fee gate')
	assert.equal(f.internals.spent.get(spendKey), 50_000n)
})

test('a previous UTC-day reservation never offsets today cancellation budget', async (t) => {
	const f = managerFixture(t)
	const request = makeWithdraw()
	const priorDay = '2001-01-01'
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data, { budgetWei: '50000', budgetDay: priorDay, dailyBudgetWei: '1000000' })
	addRecord(f.txm, rec)
	const today = new Date().toISOString().slice(0, 10)
	const todayKey = `${today}:${CHAIN}:${f.wallet.address.toLowerCase()}`
	const priorKey = `${priorDay}:${CHAIN}:${f.wallet.address.toLowerCase()}`
	f.internals.spent.set(priorKey, 50_000n)
	await f.internals.track(rec)
	assert.ok(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.cancel)
	assert.equal(f.internals.spent.get(todayKey), 105_000n, 'today reserves the full replacement ceiling, not only its excess over yesterday')
	assert.equal(f.internals.spent.get(priorKey), 50_000n, 'the previous day remains independently accounted until terminal settlement')
})

test('an old high-budget CL journal uses the current lower or unknown policy for its cross-day replacement', async (t) => {
	const policyFailures: unknown[] = []
	const checkPolicy = (assertion: () => void) => { try { assertion() } catch (error) { policyFailures.push(error) } }
	const blockedAlerts: string[] = []
	const blocked = managerFixture(t, (_level, code) => blockedAlerts.push(code))
	const blockedRequest = makeWithdraw()
	const priorDay = '2001-01-01'
	const oldBlocked = withdrawRecord(blocked.wallet, blockedRequest.paymentKey, blockedRequest.data, {
		createdAt: new Date(`${priorDay}T00:00:00.000Z`).toISOString(), budgetDay: priorDay, budgetWei: '21000', dailyBudgetWei: '5000000',
		gasLimit: '21000', maxFeePerGas: '1', maxPriorityFeePerGas: '1',
	})
	addRecord(blocked.txm, oldBlocked)
	const blockedRestart = blocked.restart()
	blockedRestart.txm.setClDailyBudgetResolver(() => 1_000_000n)
	const today = new Date().toISOString().slice(0, 10)
	const blockedTodayKey = `${today}:${CHAIN}:${blocked.wallet.address.toLowerCase()}`
	const priorKey = `${priorDay}:${CHAIN}:${blocked.wallet.address.toLowerCase()}`
	blockedRestart.internals.spent.set(blockedTodayKey, 950_000n)
	const beforeBlocked = blocked.signatures()
	await blockedRestart.internals.track(blockedRestart.txm.get({ idempotencyKey: blockedRequest.paymentKey, client: CLIENT })!)
	checkPolicy(() => assert.equal(blockedRestart.txm.get({ idempotencyKey: blockedRequest.paymentKey, client: CLIENT })?.cancel, undefined,
		'a legacy record missing dailyBudgetWei cannot bypass the trusted current policy'))
	checkPolicy(() => assert.equal(blocked.signatures(), beforeBlocked, 'the current lower budget does not sign the cancellation'))
	checkPolicy(() => assert.ok(blockedAlerts.includes(`cl-cancel-budget:${oldBlocked.id}`)))

	const unknownAlerts: string[] = []
	const unknown = managerFixture(t, (_level, code) => unknownAlerts.push(code))
	const unknownRequest = makeWithdraw()
	const unknownOld = withdrawRecord(unknown.wallet, unknownRequest.paymentKey, unknownRequest.data, {
		createdAt: new Date(`${priorDay}T00:00:00.000Z`).toISOString(), budgetDay: priorDay, budgetWei: '21000', dailyBudgetWei: '5000000',
	})
	addRecord(unknown.txm, unknownOld)
	unknown.txm.setClDailyBudgetResolver(() => undefined)
	const unknownRestart = unknown.restart()
	unknownRestart.txm.setClDailyBudgetResolver(() => undefined)
	const beforeUnknown = unknown.signatures()
	await unknownRestart.internals.track(unknownRestart.txm.get({ idempotencyKey: unknownRequest.paymentKey, client: CLIENT })!)
	checkPolicy(() => assert.equal(unknownRestart.txm.get({ idempotencyKey: unknownRequest.paymentKey, client: CLIENT })?.cancel, undefined,
		'an indeterminate current budget configuration waits instead of treating the old record as unbudgeted'))
	checkPolicy(() => assert.equal(unknown.signatures(), beforeUnknown, 'an unknown current budget does not sign the cancellation'))
	checkPolicy(() => assert.ok(unknownAlerts.includes(`cl-cancel-budget:${unknownOld.id}`)))

	const allowed = managerFixture(t)
	const allowedRequest = makeWithdraw()
	const oldAllowed = withdrawRecord(allowed.wallet, allowedRequest.paymentKey, allowedRequest.data, {
		createdAt: new Date(`${priorDay}T00:00:00.000Z`).toISOString(), budgetDay: priorDay, budgetWei: '21000', dailyBudgetWei: '5000000',
		gasLimit: '21000', maxFeePerGas: '1', maxPriorityFeePerGas: '1',
	})
	addRecord(allowed.txm, oldAllowed)
	const allowedRestart = allowed.restart()
	allowedRestart.txm.setClDailyBudgetResolver(() => 1_000_000n)
	const allowedTodayKey = `${today}:${CHAIN}:${allowed.wallet.address.toLowerCase()}`
	const allowedPriorKey = `${priorDay}:${CHAIN}:${allowed.wallet.address.toLowerCase()}`
	allowedRestart.internals.spent.set(allowedTodayKey, 800_000n)
	await allowedRestart.internals.track(allowedRestart.txm.get({ idempotencyKey: allowedRequest.paymentKey, client: CLIENT })!)
	const pending = allowedRestart.txm.get({ idempotencyKey: allowedRequest.paymentKey, client: CLIENT })!
	assert.ok(pending.cancel, 'the current daily budget permits this old record’s replacement')
	assert.equal(pending.cancel!.budgetWei, '84000')
	assert.equal(allowedRestart.internals.spent.get(allowedTodayKey), 884_000n, 'a prior-day hold never offsets today’s replacement')
	assert.equal(allowedRestart.internals.spent.get(allowedPriorKey), 21_000n, 'the reconstructed original reservation remains in its original UTC day')
	assert.deepEqual(policyFailures, [], 'both current-lower and current-unknown policies reject reuse of the old high budget')
})

test('a cancellation with zero additional hold still checks the current daily budget', async (t) => {
	const alerts: string[] = []
	const lower = managerFixture(t, (_level, code) => alerts.push(code))
	const request = makeWithdraw()
	const today = new Date().toISOString().slice(0, 10)
	const rec = withdrawRecord(lower.wallet, request.paymentKey, request.data, {
		budgetWei: '200000', budgetDay: today, dailyBudgetWei: '500000',
	})
	addRecord(lower.txm, rec)
	const restarted = lower.restart()
	restarted.txm.setClDailyBudgetResolver(() => 100_000n)
	const todayKey = `${today}:${CHAIN}:${lower.wallet.address.toLowerCase()}`
	assert.equal(restarted.txm.spentToday(CHAIN, lower.wallet.address), 200_000n, 'the saved original hold is rebuilt by restart')
	const signaturesBefore = lower.signatures()
	const broadcastsBefore = lower.broadcasts.length
	const behaviorFailures: unknown[] = []
	const check = (assertion: () => void) => { try { assertion() } catch (error) { behaviorFailures.push(error) } }
	await restarted.internals.track(restarted.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!)
	check(() => assert.equal(restarted.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.cancel, undefined,
		'zero additional hold does not authorize signing'))
	check(() => assert.equal(lower.signatures(), signaturesBefore, 'zero additional hold does not authorize signing'))
	check(() => assert.equal(lower.broadcasts.length, broadcastsBefore, 'zero additional hold does not authorize signing'))
	check(() => assert.equal(restarted.internals.spent.get(todayKey), 200_000n, 'zero additional hold does not charge a second reservation'))
	check(() => assert.ok(alerts.includes(`cl-cancel-budget:${rec.id}`)))

	const unpricedAlerts: string[] = []
	const unpriced = managerFixture(t, (_level, code) => unpricedAlerts.push(code))
	const mainRequest = makeWithdraw()
	const unknownRequest = makeWithdraw()
	const main = withdrawRecord(unpriced.wallet, mainRequest.paymentKey, mainRequest.data, {
		budgetWei: '200000', budgetDay: today, dailyBudgetWei: '2000000',
	})
	const unknown = withdrawRecord(unpriced.wallet, unknownRequest.paymentKey, unknownRequest.data, {
		id: `${CHAIN}:${unpriced.wallet.address.toLowerCase()}:unknown`, budgetWei: undefined, budgetDay: today,
		dailyBudgetWei: '2000000', gasPrice: undefined, maxFeePerGas: undefined, maxPriorityFeePerGas: undefined,
	})
	addRecord(unpriced.txm, main)
	addRecord(unpriced.txm, unknown)
	const unpricedRestart = unpriced.restart()
	unpricedRestart.txm.setClDailyBudgetResolver(() => 2_000_000n)
	const unpricedSignaturesBefore = unpriced.signatures()
	const unpricedBroadcastsBefore = unpriced.broadcasts.length
	await unpricedRestart.internals.track(unpricedRestart.txm.get({ idempotencyKey: mainRequest.paymentKey, client: CLIENT })!)
	check(() => assert.equal(unpricedRestart.txm.get({ idempotencyKey: mainRequest.paymentKey, client: CLIENT })?.cancel, undefined,
		'zero additional hold does not authorize signing'))
	check(() => assert.equal(unpriced.signatures(), unpricedSignaturesBefore, 'zero additional hold does not authorize signing'))
	check(() => assert.equal(unpriced.broadcasts.length, unpricedBroadcastsBefore, 'zero additional hold does not authorize signing'))
	check(() => assert.ok(unpricedAlerts.includes(`cl-cancel-budget:${main.id}`)))
	assert.deepEqual(behaviorFailures, [], 'both independent zero-additional arms must stop before signing and broadcasting')
})

test('a late finalized fee settles historical holds after the current budget becomes unlimited', async (t) => {
	const f = managerFixture(t)
	const request = makeWithdraw()
	const today = new Date().toISOString().slice(0, 10)
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data, {
		budgetWei: '50000', budgetDay: today, dailyBudgetWei: '1000000',
	})
	addRecord(f.txm, rec)
	const reserved = f.restart()
	reserved.txm.setClDailyBudgetResolver(() => 1_000_000n)
	await reserved.internals.track(reserved.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!)
	const signedCancel = reserved.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.ok(signedCancel.cancel)
	const todayKey = `${today}:${CHAIN}:${f.wallet.address.toLowerCase()}`
	f.receipts.set(signedCancel.cancel!.hash, receipt(signedCancel.cancel!.hash, f.wallet.address, f.wallet.address, { gasPrice: undefined }))
	await reserved.internals.track(signedCancel)
	assert.equal(reserved.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.status, 'cancelled')
	assert.equal(reserved.internals.spent.get(todayKey), 105_000n, 'unknown fee preserves both historical holds')

	f.receipts.set(signedCancel.cancel!.hash, receipt(signedCancel.cancel!.hash, f.wallet.address, f.wallet.address, { gasPrice: 3n }))
	const late = f.restart()
	late.txm.setClDailyBudgetResolver(() => null)
	await late.internals.tick()
	const settled = late.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.equal(settled.feeWei, '63000', 'late fee must replace the historical holds')
	assert.equal(settled.feeSettled, true)
	assert.equal(late.internals.spent.get(todayKey), 63_000n, 'late fee must replace the historical holds')
	await late.internals.tick()
	assert.equal(late.internals.spent.get(todayKey), 63_000n, 'late fee must replace the historical holds')
	const again = f.restart()
	again.txm.setClDailyBudgetResolver(() => null)
	assert.equal(again.internals.spent.get(todayKey), 63_000n, 'late fee must replace the historical holds')
})

test('an unknown finalized cancellation fee retains the reservation and is not recorded as zero', async (t) => {
	const f = managerFixture(t)
	const request = makeWithdraw()
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data, { budgetWei: '50000', dailyBudgetWei: '1000000' })
	addRecord(f.txm, rec)
	const started = f.restart()
	started.txm.setClDailyBudgetResolver(() => 1_000_000n)
	const spendKey = `${new Date().toISOString().slice(0, 10)}:${CHAIN}:${f.wallet.address.toLowerCase()}`
	await started.internals.track(started.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!)
	const pending = started.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	const cancelHash = pending.cancel!.hash
	f.receipts.set(cancelHash, receipt(cancelHash, f.wallet.address, f.wallet.address, { gasPrice: undefined }))
	await started.internals.track(pending)
	const terminal = started.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.equal(terminal.status, 'cancelled')
	assert.equal(terminal.feeWei, undefined)
	assert.equal(terminal.budgetWei, '50000', 'the original transaction reservation remains in its own field')
	assert.equal(terminal.cancel?.budgetWei, '55000', 'the additional cancellation reservation remains in the cancellation field')
	assert.equal(started.internals.spent.get(spendKey), 105_000n, 'unknown fees do not release either held reservation or add zero')

	const known = managerFixture(t)
	const knownRequest = makeWithdraw()
	const knownRec = withdrawRecord(known.wallet, knownRequest.paymentKey, knownRequest.data, { budgetWei: '50000', dailyBudgetWei: undefined })
	addRecord(known.txm, knownRec)
	const knownStarted = known.restart()
	knownStarted.txm.setClDailyBudgetResolver(() => 1_000_000n)
	const knownSpendKey = `${new Date().toISOString().slice(0, 10)}:${CHAIN}:${known.wallet.address.toLowerCase()}`
	await knownStarted.internals.track(knownStarted.txm.get({ idempotencyKey: knownRequest.paymentKey, client: CLIENT })!)
	const knownPending = knownStarted.txm.get({ idempotencyKey: knownRequest.paymentKey, client: CLIENT })!
	const knownCancelHash = knownPending.cancel!.hash
	known.receipts.set(knownCancelHash, receipt(knownCancelHash, known.wallet.address, known.wallet.address, { gasPrice: undefined }))
	await knownStarted.internals.track(knownPending)
	const unknownTerminal = knownStarted.txm.get({ idempotencyKey: knownRequest.paymentKey, client: CLIENT })!
	assert.equal(unknownTerminal.feeWei, undefined)
	assert.equal(knownStarted.internals.spent.get(knownSpendKey), 105_000n, 'unknown fee preserves the original 50,000 and cancellation 55,000 reservations')
	known.receipts.set(knownCancelHash, receipt(knownCancelHash, known.wallet.address, known.wallet.address, { gasPrice: 3n }))
	const restarted = known.restart()
	restarted.txm.setClDailyBudgetResolver(() => 1_000_000n)
	await restarted.internals.track(restarted.txm.get({ idempotencyKey: knownRequest.paymentKey, client: CLIENT })!)
	const knownTerminal = restarted.txm.get({ idempotencyKey: knownRequest.paymentKey, client: CLIENT })!
	assert.equal(knownTerminal.feeWei, '63000', 'read-only fee reconciliation uses the actual fee, not the 105,000 reservation')
	assert.equal(restarted.internals.spent.get(knownSpendKey), 63_000n, 'restart releases both holds and books the different actual fee once')
	assert.deepEqual(restarted.txm.clWithdrawFailureOf(CLIENT, knownRequest.paymentKey), { failures: [], cancelledFailures: [] },
		'late fee reconciliation does not republish a terminal hash that was already published before restart')
	await restarted.internals.track(knownTerminal)
	assert.equal(restarted.internals.spent.get(knownSpendKey), 63_000n, 'repeated terminal observation does not settle the fee twice')
})

test('an older cancellation fee settlement cannot replace the current same-key withdrawal before or after restart', async (t) => {
	const f = managerFixture(t)
	const request = makeWithdraw()
	const walletA = f.wallet
	const walletB = randomWallet()
	const originalA = withdrawRecord(walletA, request.paymentKey, request.data, {
		status: 'sent', budgetWei: '55000', budgetDay: new Date().toISOString().slice(0, 10),
	})
	const cancellation = signed(walletA, Transaction.from({ chainId: CHAIN, nonce: originalA.nonce, type: 2, to: walletA.address,
		data: '0x', value: 0n, gasLimit: 21_000n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }))
	originalA.cancel = { hash: cancellation.hash, raw: cancellation.raw, createdAt: new Date().toISOString(), lastSentAt: Date.now(),
		gasLimit: '21000', type: 2, maxFeePerGas: '5', maxPriorityFeePerGas: '1', budgetWei: '105000', budgetDay: new Date().toISOString().slice(0, 10) }
	f.txm.setClDailyBudgetResolver(() => undefined)
	addRecord(f.txm, originalA)
	f.receipts.set(cancellation.hash, receipt(cancellation.hash, walletA.address, walletA.address, { gasUsed: 21_000n, gasPrice: undefined }))
	await f.internals.track(originalA)
	const cancelledA = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.equal(cancelledA.status, 'cancelled')
	assert.equal(cancelledA.feeWei, undefined, 'an unknown actual fee remains unresolved')
	assert.equal(cancelledA.feeSettled, false, 'unknown cost keeps the reservation unsettled')
	assert.equal(cancelledA.cancel?.budgetWei, '105000', 'the historical cancellation hold remains until actual fee is known')

	const currentB = withdrawRecord(walletB, request.paymentKey, request.data, { status: 'sent' })
	addRecord(f.txm, currentB)
	const minedB = { ...currentB, status: 'mined' as const, blockNumber: 11, feeWei: '90000', feeSettled: true, budgetWei: '90000' }
	f.internals.save(minedB)
	f.receipts.set(cancellation.hash, receipt(cancellation.hash, walletA.address, walletA.address, { gasUsed: 21_000n, gasPrice: 5n }))
	f.txm.setClDailyBudgetResolver(() => 500_000n)
	const recovered = f.restart()
	recovered.txm.setClDailyBudgetResolver(() => 500_000n)
	await recovered.internals.tick()
	assert.equal(recovered.internals.records.get(originalA.id)?.feeWei, '105000', 'late trusted fee reconciles the older terminal record')
	assert.equal(recovered.internals.records.get(originalA.id)?.feeSettled, true)
	assert.equal(recovered.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.hash, minedB.hash,
		'late settlement of A must not move the current key away from B')
	assert.equal(recovered.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.status, 'mined')
	assert.equal(recovered.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.feeSettled, true)
	const spentAfterSettlement = recovered.txm.spentToday(CHAIN, walletA.address)
	assert.equal(spentAfterSettlement, 105_000n, 'recovery replaces A reservations with its actual fee exactly once')

	const afterSecondRestart = f.restart()
	assert.equal(afterSecondRestart.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.hash, minedB.hash,
		'journal replay must retain B as current after A receives its late fee update')
	assert.equal(afterSecondRestart.txm.spentToday(CHAIN, walletA.address), spentAfterSettlement, 'restart does not book A fee twice')
	const before = f.signatures()
	const duplicate = await afterSecondRestart.txm.send({ client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: [walletB.address],
		to: CL_WITHDRAW_TARGET, data: request.data, value: 0n, gasLimit: 200_000n, maxGas: 200_000n,
		idempotencyKey: request.paymentKey, maxInflightPerKey: 1, method: 'cl.withdrawNativeBatch', skipSimulation: true })
	assert.equal(duplicate.status, 'mined')
	assert.equal(f.signatures(), before, 'same-key resubmission of B does not open a third signing attempt')
})

test('a withdraw terminal publishes its failure once and never republishes an old journal terminal', async (t) => {
	const f = managerFixture(t)
	const request = makeWithdraw()
	const pending = withdrawRecord(f.wallet, request.paymentKey, request.data)
	const cancel = signed(f.wallet, Transaction.from({ chainId: CHAIN, nonce: pending.nonce, type: 2, to: f.wallet.address,
		value: 0n, data: '0x', gasLimit: 21_000n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }))
	const terminal: TxRecord = { ...pending, status: 'cancelled', cancel: { hash: cancel.hash, raw: cancel.raw,
		createdAt: new Date().toISOString(), lastSentAt: Date.now(), gasLimit: '21000', type: 2, maxFeePerGas: '5', maxPriorityFeePerGas: '1' } }
	f.receipts.set(cancel.hash, receipt(cancel.hash, f.wallet.address, f.wallet.address))
	let publications = 0
	const note = f.internals.noteClWithdrawFailure.bind(f.txm)
	f.internals.noteClWithdrawFailure = (record, hash, cancelled) => { publications++; note(record, hash, cancelled) }
	f.internals.save(terminal)
	assert.equal(publications, 1, 'a newly committed terminal publishes one original payment failure')
	f.internals.save({ ...terminal, updatedAt: new Date().toISOString() })
	await f.internals.track(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!)
	assert.equal(publications, 1, 'same-process STOP/fee rechecks do not republish the terminal hash')
	assert.deepEqual(f.txm.clWithdrawFailureOf(CLIENT, request.paymentKey), { failures: [pending.hash], cancelledFailures: [pending.hash] })
	const restarted = f.restart()
	await restarted.internals.track(restarted.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!)
	assert.deepEqual(restarted.txm.clWithdrawFailureOf(CLIENT, request.paymentKey), { failures: [], cancelledFailures: [] },
		'restarting does not rehydrate previously published terminal failures from the journal')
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
	await assert.rejects(f.txm.send(send))
	const pending = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.equal(pending.status, 'sent')
	assert.equal(f.txm.inflightCount(CHAIN, f.wallet.address), 1)
	assert.equal(pending.nonce, 0)
	assert.equal(pending.firstBroadcastRejected, true, 'the definite first refusal is durably distinguished from an uncertain send')
	const createdAt = pending.createdAt
	const broadcastsBeforeReplacementTick = f.broadcasts.length
	refuse = false
	await f.internals.tick()
	const next = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.ok(next.cancel, 'the next tracking tick starts a same-nonce replacement rather than freeing the nonce')
	assert.equal(next.nonce, pending.nonce)
	assert.equal(next.createdAt, createdAt, 'the first refusal does not refresh the original 60-second age clock')
	assert.deepEqual(f.broadcasts.slice(broadcastsBeforeReplacementTick), [next.cancel!.raw], 'the next tick broadcasts only the replacement raw, never the refused original raw')
})

test('the cancellation that an explicit first-broadcast refusal leads to is from the same wallet and nonce, to itself, for zero value and empty data', async (t) => {
	// Added segment (ruling): the entry is the explicit refusal of 1133; this asserts the fields of the cancellation it hands off to.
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
	await assert.rejects(f.txm.send(send))
	const pending = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.equal(pending.firstBroadcastRejected, true, 'the explicit refusal entry is recorded')
	refuse = false
	await f.internals.tick()
	const next = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.ok(next.cancel, 'the refusal flag leads to a cancellation')
	const cancel = Transaction.from(next.cancel!.raw)
	assert.equal(cancel.from, f.wallet.address, 'signed by the same wallet')
	assert.equal(cancel.to, f.wallet.address, 'the recipient is the signing wallet itself')
	assert.equal(cancel.nonce, pending.nonce, 'the same nonce')
	assert.equal(cancel.value, 0n, 'zero value')
	assert.equal(cancel.data, '0x', 'empty data')
	assert.equal(cancel.chainId, BigInt(CHAIN))
})

test('a finalized original payment after a first-broadcast refusal is mined without a cancellation signature', async (t) => {
	const f = managerFixture(t)
	Object.assign(f.txm.provider(CHAIN), {
		getTransactionCount: async () => 0,
		getTransaction: async () => null,
		broadcastTransaction: async (raw: string) => { f.broadcasts.push(raw); throw new Error('insufficient funds for gas * price + value') },
	})
	const request = makeWithdraw()
	const send: SendRequest = {
		client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: [f.wallet.address], to: CL_WITHDRAW_TARGET,
		data: request.data, value: 0n, gasLimit: 200_000n, maxGas: 200_000n, idempotencyKey: request.paymentKey,
		maxInflightPerKey: 1, method: 'cl.withdrawNativeBatch', skipSimulation: true,
	}
	await assert.rejects(f.txm.send(send))
	const refused = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	const signaturesBeforeObservation = f.signatures()
	const broadcastsBeforeObservation = f.broadcasts.length
	f.receipts.set(refused.hash, receipt(refused.hash, f.wallet.address, CL_WITHDRAW_TARGET))
	await f.internals.tick()
	const observed = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.equal(observed.status, 'mined')
	assert.equal(observed.cancel, undefined)
	assert.equal(f.signatures(), signaturesBeforeObservation, 'the original terminal receipt prevents signing any replacement')
	assert.equal(f.broadcasts.length, broadcastsBeforeObservation, 'no zero-value cancellation is broadcast')
})

test('a genuine STOP reconciles both original tx and replay intents with one finalized payment observation',
	{ skip: process.platform === 'linux' && existsSync('/usr/bin/flock') ? false : 'requires /usr/bin/flock for the real scope lock' }, async (t) => {
	let scope: ClScopeStop | undefined
	const f = managerFixture(t, noop, (dir: string) => { scope = new ClScopeStop(dir); return scope })
	await openRealScope(scope!)
	Object.assign(f.txm.provider(CHAIN), {
		getTransactionCount: async () => 0, getTransaction: async () => null,
		broadcastTransaction: async (raw: string) => { f.broadcasts.push(raw); throw new Error('gateway timeout') },
	})
	const request = makeWithdraw()
	const sendRequest: SendRequest = {
		client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: [f.wallet.address], to: CL_WITHDRAW_TARGET,
		data: request.data, value: 0n, gasLimit: 200_000n, maxGas: 200_000n, idempotencyKey: request.paymentKey,
		maxInflightPerKey: 1, method: 'cl.withdrawNativeBatch', skipSimulation: true,
	}
	await assert.rejects(f.txm.send(sendRequest), /CL broadcast outcome is unknown/)
	const pending = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.equal(pending.cancel, undefined)
	const signatures = f.signatures()
	await f.internals.track(pending)
	const stop = await scope!.request(async () => ({ pending: 0, unknown: 0 }))
	assert.equal(stop.phase, 'unknown', 'both durable original-payment effects remain covered while their result is unknown')
	const broadcastsAtStop = f.broadcasts.length
	f.receipts.set(pending.hash, receipt(pending.hash, f.wallet.address, CL_WITHDRAW_TARGET))
	await f.internals.track(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!)
	assert.equal(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.status, 'mined')
	assert.equal(f.signatures(), signatures, 'the same verified original payment finishes without a cancellation signature')
	assert.equal(f.broadcasts.length, broadcastsAtStop, 'STOP recovery performs no replay broadcast')
	assert.equal((await scope!.request(async () => ({ pending: 0, unknown: 0 }))).phase, 'acquired', 'the single finalized observation reconciles tx: and cl-payment-replay: intents')

	// The original payment may become terminal before STOP without ever having a cancellation.
	let laterScope: ClScopeStop | undefined
	const later = managerFixture(t, noop, (dir: string) => { laterScope = new ClScopeStop(dir); return laterScope })
	await openRealScope(laterScope!)
	Object.assign(later.txm.provider(CHAIN), {
		getTransactionCount: async () => 0, getTransaction: async () => null,
		broadcastTransaction: async (raw: string) => { later.broadcasts.push(raw); throw new Error('gateway timeout') },
	})
	const laterRequest = makeWithdraw()
	const originalSend: SendRequest = { ...sendRequest, candidates: [later.wallet.address], idempotencyKey: laterRequest.paymentKey, data: laterRequest.data }
	await assert.rejects(later.txm.send(originalSend), /CL broadcast outcome is unknown/)
	const original = later.txm.get({ idempotencyKey: laterRequest.paymentKey, client: CLIENT })!
	assert.equal(original.cancel, undefined)
	const signedBeforeStop = later.signatures()
	const broadcastBeforeStop = later.broadcasts.length
	later.receipts.set(original.hash, receipt(original.hash, later.wallet.address, CL_WITHDRAW_TARGET))
	const signedOriginal = Transaction.from(original.raw)
	assert.equal(signedOriginal.hash?.toLowerCase(), original.hash.toLowerCase())
	assert.ok(original.hashes.some((hash) => hash.toLowerCase() === original.hash.toLowerCase()))
	assert.equal(signedOriginal.from?.toLowerCase(), original.from.toLowerCase())
	assert.equal(signedOriginal.to?.toLowerCase(), original.to.toLowerCase())
	assert.equal(signedOriginal.data.toLowerCase(), original.data.toLowerCase())
	const manager = later.txm as unknown as { chains: Map<number, unknown>; observeClOriginal(ctx: unknown, record: TxRecord): Promise<{ kind: string }> }
	assert.equal((await manager.observeClOriginal(manager.chains.get(CHAIN), original)).kind, 'included', 'the original receipt is independently verified before STOP')
	await later.internals.track(original)
	assert.equal(later.txm.get({ idempotencyKey: laterRequest.paymentKey, client: CLIENT })?.status, 'mined')
	assert.equal((await laterScope!.request(async () => ({ pending: 0, unknown: 0 }))).phase, 'unknown', 'the exact original-payment intent remains until STOP reconciliation')
	await later.internals.tick()
	assert.equal((await laterScope!.request(async () => ({ pending: 0, unknown: 0 }))).phase, 'acquired', 'a real tick releases the no-cancel intent using finalized payment evidence')
	assert.equal(later.signatures(), signedBeforeStop, 'STOP recovery does not sign')
	assert.equal(later.broadcasts.length, broadcastBeforeStop, 'STOP recovery does not broadcast')
})

test('a genuine scope STOP read-only reconciles the same cancellation intent across restart and original-payment finality',
	{ skip: process.platform === 'linux' && existsSync('/usr/bin/flock') ? false : 'requires /usr/bin/flock for the real scope lock' }, async (t) => {
	for (const order of ['stop-before-payment', 'restart-before-stop', 'payment-before-stop'] as const) {
		let scope: ClScopeStop | undefined
		const f = managerFixture(t, noop, (dir: string) => { scope = new ClScopeStop(dir); return scope })
		await openRealScope(scope!)
		Object.assign(f.txm.provider(CHAIN), {
			getTransactionCount: async () => 0,
			getTransaction: async () => null,
			broadcastTransaction: async (raw: string) => { f.broadcasts.push(raw); throw new Error('gateway timeout') },
		})
		const request = makeWithdraw()
		const rec = withdrawRecord(f.wallet, request.paymentKey, request.data, { createdAt: new Date(Date.now() - 61_000).toISOString() })
		addRecord(f.txm, rec)
		await f.internals.track(rec)
		const pending = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
		assert.ok(pending.cancel)
		const raw = pending.cancel!.raw
		assert.equal(pending.cancel!.broadcastOutcome, 'unknown')
		let active = f.internals
		let restartedManager: TxManager | undefined
		if (order === 'restart-before-stop') {
			const restarted = f.restart()
			restartedManager = restarted.txm
			active = restarted.internals
			Object.assign(restarted.txm.provider(CHAIN), {
				getTransactionCount: async () => 0, getTransaction: async () => null,
				broadcastTransaction: async (nextRaw: string) => { f.broadcasts.push(nextRaw); throw new Error('gateway timeout') },
			})
			assert.equal(restarted.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.status, 'sent', 'restart loads the durable in-flight record')
			let originalReceiptReads = 0
			const provider = restarted.txm.provider(CHAIN)
			const readReceipt = provider.getTransactionReceipt.bind(provider)
			Object.assign(provider, { getTransactionReceipt: async (hash: string) => { originalReceiptReads++; return readReceipt(hash) } })
			await active.tick()
			assert.ok(originalReceiptReads > 0, 'tick performs the read-only transaction observation after restart')
			assert.ok(f.broadcasts.includes(raw), 'restart retries only the journaled replacement raw')
		}
		const coverage = async () => ({ pending: 0, unknown: 0 })
		if (order === 'payment-before-stop') {
			f.receipts.set(rec.hash, receipt(rec.hash, f.wallet.address, CL_WITHDRAW_TARGET))
			await active.tick()
		}
		const stopped = await scope!.request(coverage)
		assert.equal(stopped.phase, 'unknown', `${order}: the unresolved effect prevents STOP acquisition`)
		const countAtStop = f.broadcasts.length
		if (order !== 'payment-before-stop') f.receipts.set(rec.hash, receipt(rec.hash, f.wallet.address, CL_WITHDRAW_TARGET))
		if (order === 'restart-before-stop') {
			const manager = restartedManager as unknown as { chains: Map<number, unknown>; observeClOriginal(ctx: unknown, record: TxRecord): Promise<{ kind: string }> }
			const current = restartedManager!.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
			const observed = await manager.observeClOriginal(manager.chains.get(CHAIN), current)
			assert.equal(observed.kind, 'included', 'the restarted observer must accept this correctly bound included receipt')
		}
		await active.tick()
		assert.equal(active.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.status, 'mined', `${order}: original payment should become terminal from the journaled receipt`)
		assert.equal(f.signatures(), 1, 'read-only recovery never creates a second replacement signature')
		assert.equal(f.broadcasts.length, countAtStop, 'a real STOP never replays the saved raw')
		const acquired = await scope!.request(coverage)
		assert.equal(acquired.phase, 'acquired', `${order}: verified terminal evidence clears the exact old intent; observed=${JSON.stringify(acquired)}`)
	}
})

test('STOP resolves a durable cancellation signing intent after restart',
	{ skip: process.platform === 'linux' && existsSync('/usr/bin/flock') ? false : 'requires /usr/bin/flock for the real scope lock', timeout: 20_000 }, async (t) => {
	for (const terminal of ['original-payment', 'own-cancellation'] as const) {
		let scope: ClScopeStop | undefined
		const f = managerFixture(t, noop, (dir: string) => { scope = new ClScopeStop(dir); return scope })
		await openRealScope(scope!)
		const request = makeWithdraw()
		const rec = withdrawRecord(f.wallet, request.paymentKey, request.data, { createdAt: new Date(Date.now() - 61_000).toISOString() })
		const cancellation = signed(f.wallet, Transaction.from({ chainId: CHAIN, nonce: rec.nonce, type: 2, to: f.wallet.address,
			value: 0n, data: '0x', gasLimit: 21_000n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }))
		rec.cancel = { hash: cancellation.hash, raw: cancellation.raw, createdAt: new Date().toISOString(), lastSentAt: Date.now(),
			gasLimit: '21000', type: 2, maxFeePerGas: '5', maxPriorityFeePerGas: '1' }
		addRecord(f.txm, rec)
		const key = `cl-cancel-sign:${rec.id}`
		await leaveRealScopeEffectUnfinished(f.dir, key)
		const exactIntent = scopeIntentPath(f.dir, key)
		assert.equal(existsSync(exactIntent), true, `${terminal}: the exact signing intent survived the worker crash`)

		const restarted = f.restart()
		if (terminal === 'original-payment') f.receipts.set(rec.hash, receipt(rec.hash, f.wallet.address, CL_WITHDRAW_TARGET))
		else f.receipts.set(cancellation.hash, receipt(cancellation.hash, f.wallet.address, f.wallet.address))
		const stopped = await scope!.request(() => restarted.txm.clScopeCoverage())
		assert.equal(stopped.phase, 'unknown', `${terminal}: STOP first reports the unfinished signing intent`)
		const signatures = f.signatures()
		const broadcasts = f.broadcasts.length
		await restarted.internals.tick()
		const current = restarted.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
		assert.equal(current.status, terminal === 'original-payment' ? 'mined' : 'cancelled', `${terminal}: trusted finalized evidence finishes the correct terminal`)
		assert.equal(existsSync(exactIntent), false, `${terminal}: cancellation signing intent must be discharged`)
		assert.equal(f.signatures(), signatures, `${terminal}: recovery is read-only and never signs again`)
		assert.equal(f.broadcasts.length, broadcasts, `${terminal}: recovery never republishes a transaction`)
		assert.equal((await scope!.request(() => restarted.txm.clScopeCoverage())).phase, 'acquired', `${terminal}: STOP is acquired after exact intent reconciliation`)
		await restarted.internals.tick()
		assert.equal(existsSync(exactIntent), false, `${terminal}: the exact intent remains discharged on the second tick`)
	}
})

test('STOP does not republish an already committed original terminal with a cancellation',
	{ skip: process.platform === 'linux' && existsSync('/usr/bin/flock') ? false : 'requires /usr/bin/flock for the real scope lock' }, async (t) => {
	const { svc, dir } = await serviceFixture(t)
	const internal = svc as unknown as ServiceInternals
	const signer = randomWallet()
	const nonce = 317
	const job = guardedJob(signer.address, `child:${randomBytes(16).toString('hex')}`)
	const parent = { client: CLIENT, paymentKey: job.paymentKey, fingerprint: job.fingerprint }
	const rows = clJobSourceRows(job.call.data, job.call.sources).rows
	internal.clAdmission.acceptJob(parent, job.call, rows)
	const reservation = internal.clAdmission.nextJobs(1)[0]!.job
	internal.clAdmission.beginSigning(reservation, signer.address, nonce)
	const original = signed(signer, Transaction.from({ chainId: CHAIN, nonce, type: 2, to: CL_WITHDRAW_TARGET,
		data: job.call.data, value: 0n, gasLimit: 200_000n, maxFeePerGas: 4n, maxPriorityFeePerGas: 1n }))
	internal.clAdmission.recordSigned(reservation, signer.address, nonce, original.hash)
	const cancellation = signed(signer, Transaction.from({ chainId: CHAIN, nonce, type: 2, to: signer.address,
		data: '0x', value: 0n, gasLimit: 21_000n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }))
	const record = withdrawRecord(signer, reservation.childId!, job.call.data, { status: 'sent', clReservation: reservation, clHandoffComplete: false,
		budgetWei: '200000', dailyBudgetWei: '1000000', budgetDay: new Date().toISOString().slice(0, 10) })
	record.id = `${CHAIN}:${signer.address.toLowerCase()}:${nonce}`
	record.nonce = nonce
	record.raw = original.raw
	record.hash = original.hash
	record.hashes = [original.hash]
	record.cancel = { hash: cancellation.hash, raw: cancellation.raw, createdAt: new Date().toISOString(), lastSentAt: Date.now(),
		gasLimit: '21000', type: 2, maxFeePerGas: '5', maxPriorityFeePerGas: '1' }
	internal.txm.setClDailyBudgetResolver(() => 1_000_000n)
	Object.assign(internal.txm.provider(CHAIN), {
		getTransactionCount: async () => 0,
		getTransaction: async () => null,
		getTransactionReceipt: async (hash: string) => hash.toLowerCase() === original.hash.toLowerCase()
			? receipt(original.hash, signer.address, CL_WITHDRAW_TARGET, { status: 0 }) : null,
		getBlock: async (tag: string | number) => tag === 'finalized' ? { number: 100, hash: BLOCK_HASH } : { number: Number(tag), hash: BLOCK_HASH },
	})
	const scope = new ClScopeStop(dir)
	await openRealScope(scope)
	addRecord(internal.txm, record)
	let signCalls = 0
	const signingKeyring = internal.keyring as unknown as { signTransaction: (...args: any[]) => string }
	const signTransaction = signingKeyring.signTransaction.bind(internal.keyring)
	signingKeyring.signTransaction = (...args: any[]) => { signCalls++; return signTransaction(...args) }
	let terminalPublications = 0
	const unsubscribe = internal.txm.onTerminal(() => { terminalPublications++ })
	await (internal.txm as unknown as ManagerInternals).track(record)
	assert.equal(internal.txm.get({ idempotencyKey: reservation.childId, client: CLIENT })?.status, 'reverted')
	assert.equal(terminalPublications, 1, 'the actual SQLite settlement handoff publishes the committed original terminal once')
	assert.equal(internal.clAdmission.jobStatus({ client: CLIENT, paymentKey: job.paymentKey, fingerprint: job.fingerprint }).rows[0]!.status, 'HELD')
	const spendAfterCommit = internal.txm.spentToday(CHAIN, signer.address)
	const stop = await scope.request(() => internal.txm.clScopeCoverage())
	assert.equal(stop.phase, 'acquired', 'the real STOP can acquire after the original terminal handoff committed')
	await (internal.txm as unknown as ManagerInternals).tick()
	await (internal.txm as unknown as ManagerInternals).tick()
	assert.equal(terminalPublications, 1, 'STOP does not republish the committed settlement terminal')
	assert.equal(internal.clAdmission.jobStatus({ client: CLIENT, paymentKey: job.paymentKey, fingerprint: job.fingerprint }).rows[0]!.status, 'HELD', 'the actual SQLite row remains handed off')
	assert.equal(internal.txm.spentToday(CHAIN, signer.address), spendAfterCommit, 'repeated STOP reconciliation does not rebook the fee bucket')
	assert.equal(internal.txm.get({ idempotencyKey: reservation.childId, client: CLIENT })?.status, 'reverted')
	assert.equal(signCalls, 0, 'STOP bookkeeping never uses the key')
	unsubscribe()
})

test('STOP preserves the cancellation intent when the observed transaction object disagrees',
	{ skip: process.platform === 'linux' && existsSync('/usr/bin/flock') ? false : 'requires /usr/bin/flock for the real scope lock' }, async (t) => {
	let scope: ClScopeStop | undefined
	const f = managerFixture(t, noop, (dir: string) => { scope = new ClScopeStop(dir); return scope })
	await openRealScope(scope!)
	const request = makeWithdraw()
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data)
	const cancellation = signed(f.wallet, Transaction.from({ chainId: CHAIN, nonce: rec.nonce, type: 2, to: f.wallet.address,
		value: 0n, data: '0x', gasLimit: 21_000n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }))
	rec.cancel = { hash: cancellation.hash, raw: cancellation.raw, createdAt: new Date().toISOString(), lastSentAt: Date.now(),
		gasLimit: '21000', type: 2, maxFeePerGas: '5', maxPriorityFeePerGas: '1' }
	addRecord(f.txm, rec)
	f.receipts.set(cancellation.hash, receipt(cancellation.hash, f.wallet.address, f.wallet.address))
	f.transactions.set(cancellation.hash, { hash: cancellation.hash, from: f.wallet.address, chainId: BigInt(CHAIN), nonce: rec.nonce,
		to: f.wallet.address, value: 0n, data: '0x', gasLimit: 22_000n, type: 2, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n })
	f.transactions.set(rec.hash, { hash: rec.hash, from: f.wallet.address, chainId: BigInt(CHAIN), nonce: rec.nonce,
		to: rec.to, value: 0n, data: rec.data, gasLimit: BigInt(rec.gasLimit), type: 2, maxFeePerGas: 4n, maxPriorityFeePerGas: 1n })
	Object.assign(f.txm.provider(CHAIN), { send: async (method: string) => method === 'eth_chainId' ? `0x${CHAIN.toString(16)}` : null })
	const stop = await scope!.request(() => f.txm.clScopeCoverage())
	assert.equal(stop.phase, 'acquired', 'the real STOP is active while the object is checked')
	const signatures = f.signatures()
	const broadcasts = f.broadcasts.length
	await f.internals.tick()
	const waiting = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.equal(waiting.status, 'sent', 'a mismatched observed replacement is not terminal evidence')
	assert.equal(waiting.cancel?.hash, cancellation.hash, 'the durable cancellation credential remains available for later verification')
	assert.equal(f.txm.inflightCount(CHAIN, f.wallet.address), 1, 'the original nonce stays occupied while evidence disagrees')
	assert.deepEqual(f.txm.clWithdrawFailureOf(CLIENT, request.paymentKey), { failures: [], cancelledFailures: [] })
	assert.equal(f.signatures(), signatures)
	assert.equal(f.broadcasts.length, broadcasts)
	f.transactions.set(cancellation.hash, { hash: cancellation.hash, from: f.wallet.address, chainId: BigInt(CHAIN), nonce: rec.nonce,
		to: f.wallet.address, value: 0n, data: '0x', gasLimit: 21_000n, type: 2, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n })
	await f.internals.tick()
	assert.equal(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.status, 'cancelled', 'only the fully matching observation completes STOP')
	assert.equal((await scope!.request(() => f.txm.clScopeCoverage())).phase, 'acquired')
})

test('a genuine STOP reconciles a finalized own cancellation and releases the exact old intent',
	{ skip: process.platform === 'linux' && existsSync('/usr/bin/flock') ? false : 'requires /usr/bin/flock for the real scope lock' }, async (t) => {
	let scope: ClScopeStop | undefined
	const f = managerFixture(t, noop, (dir: string) => { scope = new ClScopeStop(dir); return scope })
	await openRealScope(scope!)
	Object.assign(f.txm.provider(CHAIN), {
		getTransactionCount: async () => 0, getTransaction: async () => null,
		broadcastTransaction: async (raw: string) => { f.broadcasts.push(raw); throw new Error('gateway timeout') },
	})
	const request = makeWithdraw()
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data, { createdAt: new Date(Date.now() - 61_000).toISOString() })
	addRecord(f.txm, rec)
	await f.internals.track(rec)
	const pending = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	assert.ok(pending.cancel)
	const stop = await scope!.request(async () => ({ pending: 0, unknown: 0 }))
	assert.equal(stop.phase, 'unknown', 'the unresolved broadcast intent prevents STOP acquisition')
	f.receipts.set(pending.cancel!.hash, receipt(pending.cancel!.hash, f.wallet.address, f.wallet.address))
	const signaturesBefore = f.signatures()
	await f.internals.track(pending)
	assert.equal(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.status, 'cancelled')
	assert.equal(f.signatures(), signaturesBefore, 'finalized cancellation evidence is observed, never re-signed')
	assert.equal((await scope!.request(async () => ({ pending: 0, unknown: 0 }))).phase, 'acquired', 'the verified cancellation clears its exact old intent')
})

test('a genuine STOP tolerates no intent and still continues verified terminal bookkeeping',
	{ skip: process.platform === 'linux' && existsSync('/usr/bin/flock') ? false : 'requires /usr/bin/flock for the real scope lock' }, async (t) => {
	let scope: ClScopeStop | undefined
	const f = managerFixture(t, noop, (dir: string) => { scope = new ClScopeStop(dir); return scope })
	await openRealScope(scope!)
	const acquired = await scope!.request(async () => ({ pending: 0, unknown: 0 }))
	assert.equal(acquired.phase, 'acquired')
	const request = makeWithdraw()
	const base = withdrawRecord(f.wallet, request.paymentKey, request.data)
	const cancel = signed(f.wallet, Transaction.from({ chainId: CHAIN, nonce: base.nonce, type: 2, to: f.wallet.address,
		value: 0n, data: '0x', gasLimit: 21_000n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }))
	const terminal = { ...base, status: 'cancelled' as const, cancel: { hash: cancel.hash, raw: cancel.raw, createdAt: new Date().toISOString(),
		lastSentAt: Date.now(), gasLimit: '21000', type: 2, maxFeePerGas: '5', maxPriorityFeePerGas: '1' } }
	f.receipts.set(cancel.hash, receipt(cancel.hash, f.wallet.address, f.wallet.address))
	addRecord(f.txm, terminal)
	await f.internals.track(terminal)
	assert.equal(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.status, 'cancelled')
	assert.deepEqual(f.txm.clWithdrawFailureOf(CLIENT, request.paymentKey), { failures: [base.hash], cancelledFailures: [base.hash] })
})

test('a journal failure after STOP intent reconciliation can resume terminal completion without the intent',
	{ skip: process.platform === 'linux' && existsSync('/usr/bin/flock') ? false : 'requires /usr/bin/flock for the real scope lock' }, async (t) => {
	let scope: ClScopeStop | undefined
	const f = managerFixture(t, noop, (dir: string) => { scope = new ClScopeStop(dir); return scope })
	await openRealScope(scope!)
	Object.assign(f.txm.provider(CHAIN), {
		getTransactionCount: async () => 0, getTransaction: async () => null,
		broadcastTransaction: async (raw: string) => { f.broadcasts.push(raw); throw new Error('gateway timeout') },
	})
	const request = makeWithdraw()
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data, { createdAt: new Date(Date.now() - 61_000).toISOString() })
	addRecord(f.txm, rec)
	await f.internals.track(rec)
	const pending = f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!
	const stop = await scope!.request(async () => ({ pending: 0, unknown: 0 }))
	assert.equal(stop.phase, 'unknown')
	f.receipts.set(pending.cancel!.hash, receipt(pending.cancel!.hash, f.wallet.address, f.wallet.address))
	const state = f.txm as unknown as { journalPath: string }
	const journal = state.journalPath
	state.journalPath = f.dir
	const journalFailure = await f.internals.track(pending).then(() => undefined, (error: unknown) => error)
	state.journalPath = journal
	assert.equal(existsSync(scopeIntentPath(f.dir, `cl-cancel-broadcast:${pending.id}:${pending.cancel!.hash.toLowerCase()}`)), false,
		'trusted finality reconciles the exact cancellation broadcast intent before terminal journal completion is retried')
	assert.ok(journalFailure instanceof SignerError && journalFailure.message.includes('tx journal persist failed'),
		'the expected terminal journal failure is observed after the exact effect is reconciled')
	assert.equal(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.status, 'sent')
	await f.internals.track(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })!)
	assert.equal(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT })?.status, 'cancelled', 'fresh finalized evidence completes the journal even though the prior intent was already reconciled')
	assert.equal(f.signatures(), 1)
	assert.equal((await scope!.request(async () => ({ pending: 0, unknown: 0 }))).phase, 'acquired')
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
	const testPoolRoles = new Interface(['function admins(address) view returns (bool)','function redeemAdmins(address) view returns (bool)'])
	const provider = (svc as unknown as ServiceInternals).txm.provider(CHAIN) as unknown as { send(method:string,params:unknown[]):Promise<unknown> }
	provider.send = async (method,params) => {
		if (method === 'eth_chainId') return `0x${CHAIN.toString(16)}`
		if (method === 'eth_getBalance') return '0x100'
		if (method === 'eth_call') {
			const call = testPoolRoles.parseTransaction({data:String((params[0] as {data:string}).data)})
			if (call) return `0x${'0'.repeat(63)}1`
			return '0x'
		}
		throw new Error(`unexpected RPC method ${method}`)
	}
	const originalUnlock = svc.unlock.bind(svc)
	;(svc as unknown as {unlock(password:string):Promise<void>}).unlock = async (unlockPassword) => {
		await originalUnlock(unlockPassword)
		const pool = (svc as unknown as ServiceInternals).clPool
		for (const address of pool.activeAddresses()) {
			try {
				const redeem = await pool.isRedeemAdmin(address)
				if (!redeem) continue
				pool.noteBalance(address, await (svc as unknown as ServiceInternals).txm.provider(CHAIN).getBalance(address))
				await pool.readAdmin(address)
			} catch { /* fixture read errors remain unknown for the test under construction */ }
		}
	}
	return { svc, dir, password }
}

type ServiceInternals = {
	state: string
	keyring: Keyring
	dispatchClJobs(): void
	hasGuardedClPolicy(): boolean
	activeAddresses(array: string): string[]
	clAdmission: ClAdmission
	txm: TxManager
	registrySet(): Set<string>
	clPool: {
		assessWallets(): Promise<{ wallets: string[]; complete: boolean }>
		assessWithdrawWallets(): Promise<{ wallets: string[]; complete: boolean }>
		withdrawWalletAssessment(): { wallets: string[]; complete: boolean }
		qualificationVersion(): number
		activeAddresses(): string[]
		isRedeemAdmin(address:string):Promise<boolean>
		readAdmin(address:string):Promise<boolean>
		noteBalance(address:string,balance:bigint):void
	clearQualificationCache():void
		hasInFlightAdminRead(): boolean
		walletFactDiagnostics(): { address: string; unknown: string[]; failures: string[] }[]
		matches(...args: unknown[]): boolean
	}
	gasKeeper: { readClusterBalance(address:string):Promise<bigint> }
	clWalletCompletion(wallet:string):Promise<void>
	admitClusterWallet(pool:unknown,cluster:unknown,wallet:string):Promise<void>
	clCluster: { run(key: string, run: (wallet: string, lease: never) => Promise<unknown>, accepts?: (wallet: string) => boolean): Promise<unknown>; wake?(): void; addWallet?(wallet:string):boolean; hasMember?(wallet:string):boolean; failQueued?(key:string,error:unknown):boolean }
	clWithdrawPending: number
	clStop: { withWork(scope: unknown, run: (work: ScopeWork | null) => Promise<unknown>): Promise<unknown>; hasIntent(key: string): boolean }
	ensureClWithdrawAdminFacts(pool: unknown, cluster: unknown): void
	sendClChild(job: unknown, plan: { request: SendRequest; limits: ReadonlyMap<string, bigint> }): Promise<void>
	clWithdrawQueued: Map<string, { fingerprint: string; phase: 'queued' | 'signing'; client?:string; paymentKey?:string }>
	policy: { checkCall: (...args: unknown[]) => unknown }
	clPolicyShape(): { guarded: boolean; batch: boolean }
	openClStop: (...args: unknown[]) => { recheck(): Promise<void>; close(): void }
	runClChild(job: unknown, work: ScopeWork): Promise<{ request: SendRequest; limits: ReadonlyMap<string, bigint>; atCeiling?: boolean } | undefined>
	sendClChild(job: unknown, plan: { request: SendRequest; limits: ReadonlyMap<string,bigint>; atCeiling?: boolean }): Promise<void>
}

function guardedJob(wallet: string, id: string, blockNumber = 100, withdrawalIndex = 1) {
	const source = { blockNumber, withdrawalIndex, beneficiary: wallet }
	const eventKey = keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [source.blockNumber, source.withdrawalIndex]))
	const data = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [eventKey], [wallet]])
	const call = { array: ARRAY, to: CL_WITHDRAW_TARGET, data, sources: [source] }
	const parent = { client: CLIENT, paymentKey: `vdr-settle:${keccak256(data)}`, fingerprint: clJobFingerprint(call) }
	return { ...parent, childId: id, indexes: [0], call }
}

const REAL_SCOPE_SKIP = process.platform === 'linux' && existsSync('/usr/bin/flock') ? false : 'requires /usr/bin/flock for the real scope lock'

type ParentRef = { client: string; paymentKey: string; fingerprint: string; childId?: string }
type AdmissionDb = { prepare(sql: string): { get(...args: unknown[]): unknown } }
type ScopeLike = {
	request(coverage: () => Promise<{ pending: number; unknown: number }>): Promise<{ phase: string; generation?: string | null }>
	release(generation: string, coverage: () => Promise<{ pending: number; unknown: number }>): Promise<unknown>
}

/** Rows the admission ledger holds for one parent key, read straight from SQLite. */
function admissionLedger(internal: ServiceInternals, parent: ParentRef) {
	const db = (internal.clAdmission as unknown as { db: AdmissionDb }).db
	const count = (table: string) => Number((db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE client=? AND payment_key=?`)
		.get(parent.client, parent.paymentKey) as { count: number }).count)
	return {
		requests: count('requests'), jobs: count('jobs'), children: count('children'),
		row: db.prepare('SELECT state,hash FROM requests WHERE client=? AND payment_key=?').get(parent.client, parent.paymentKey) as
			{ state: string; hash: string | null } | undefined,
	}
}

async function withClScope(internal: ServiceInternals, run: (work?: ScopeWork) => Promise<unknown>): Promise<unknown> {
	return (internal as unknown as { clStop: { withWork(route: unknown, callback: typeof run): Promise<unknown> } }).clStop.withWork(CL_SCOPE, run)
}

/** The phase a fresh observer sees: `acquired` only when no unfinished admission intent remains. */
async function scopePhase(internal: ServiceInternals): Promise<string> {
	const scope = (internal as unknown as { clStop: ScopeLike }).clStop
	const coverage = async () => ({ pending: 0, unknown: 0 })
	const status = await scope.request(coverage)
	if (status.phase === 'acquired') await scope.release(status.generation!, coverage)
	return status.phase
}

function admissionRequest(job: ReturnType<typeof guardedJob>) {
	return { keyArray: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data: job.call.data, value: '0',
		idempotencyKey: job.paymentKey, clSourceRows: job.call.sources, admissionVersion: 'cl-job-v1' }
}

/** A real authenticated admission inside the real STOP scope. The refusal is returned, so each test decides what it proves. */
async function admitAuthenticated(svc: SignerService, internal: ServiceInternals, job: ReturnType<typeof guardedJob>, nonce: string): Promise<unknown> {
	return withClScope(internal, (work) => svc.acceptClPayment(CLIENT, admissionRequest(job) as never,
		{ nonce, signedAt: Date.now(), generation: `g-${nonce}` } as never, work as ScopeWork)).then((answer) => answer, (error: unknown) => error)
}

function keyringSigned(internal: ServiceInternals, from: string, tx: Transaction): { raw: string; hash: string } {
	const raw = internal.keyring.signTransaction(from, tx)
	return { raw, hash: Transaction.from(raw).hash! }
}

/** A journal row of a parent-key attempt: the exact signed payment, and optionally its exact cancellation. */
function legacyTerminal(parent: ParentRef, from: string, data: string, nonce: number, payment: { raw: string; hash: string },
	status: 'sent' | 'cancelled' | 'reverted', cancellation?: { raw: string; hash: string }, handedOff = false): TxRecord {
	const now = new Date().toISOString()
	return {
		id: `${CHAIN}:${from.toLowerCase()}:${nonce}`, client: CLIENT, idempotencyKey: parent.paymentKey, array: ARRAY, chainId: CHAIN,
		from, to: CL_WITHDRAW_TARGET, data, value: '0', nonce, gasLimit: '200000', type: 2, maxFeePerGas: '4', maxPriorityFeePerGas: '1',
		hash: payment.hash, hashes: [payment.hash], raw: payment.raw, status, resends: 0, createdAt: now, updatedAt: now, lastSentAt: 0,
		clReservation: parent, clHandoffComplete: handedOff,
		...(cancellation ? { cancel: { hash: cancellation.hash, raw: cancellation.raw, createdAt: now, lastSentAt: 0, gasLimit: '21000', type: 2,
			maxFeePerGas: '5', maxPriorityFeePerGas: '1' } } : {}),
	}
}

/** Chain reads for the terminal evidence: the listed receipts are finalized and canonical; any other hash is absent. */
function configureTerminalReads(txm: TxManager, receipts: ReceiptShape[]): void {
	const byHash = new Map(receipts.map((item) => [item.hash.toLowerCase(), item]))
	Object.assign(txm.provider(CHAIN), {
		getTransactionCount: async () => 1,
		getTransaction: async () => null,
		getTransactionReceipt: async (hash: string) => byHash.get(hash.toLowerCase()) ?? null,
		getBlock: async (tag: string | number) => tag === 'finalized' ? { number: 100, hash: BLOCK_HASH } : { number: Number(tag), hash: BLOCK_HASH },
	})
}

/**
 * Route stubs for a restarted service that signs. Stubbed: the chain reads and broadcast, the STOP observation, the gas estimate,
 * the lease handout (only the wallets this test allows) and the qualification set. Real: the worker, the continuation planner,
 * sendClLegacyParent, TxManager.send and keyring signing.
 */
function stubLegacyRoute(internal: ServiceInternals, wallets: string[], broadcasts: string[]): void {
	internal.hasGuardedClPolicy = () => true
	internal.openClStop = () => ({ recheck: async () => undefined, close: noop })
	internal.policy.checkCall = () => ({ maxGas: '200000', method: 'settleNodeRewardsGuarded', args: [], grant: { maxInflightPerKey: 1 } })
	internal.clPool.assessWallets = async () => ({ wallets, complete: true })
	// Wallet-choice seam: the cluster lease hands out only the wallets this test allows. The worker, the continuation planner,
	// sendClLegacyParent and TxManager.send (real signing and the stubbed broadcast) all stay on the production path.
	internal.clCluster = {
		run: async (_key: string, run: (wallet: string, lease: never) => Promise<unknown>, accepts: (wallet: string) => boolean = () => true) => {
			const wallet = wallets.find((candidate) => accepts(candidate))
			if (wallet === undefined) throw new Error('no allowed wallet for the stub lease')
			// The stub run is in progress for the whole send, so the lease is current; persistSigned reads isCurrent() at key use.
			return run(wallet, { occupy: noop, isCurrent: () => true } as never)
		},
		wake: noop,
		pendingKeys: (): string[] => [],
	} as unknown as ServiceInternals['clCluster']
	// Qualification seam: the allowed wallets are the settlement-qualified set at version 1. Real pool assessment is the subject of D, not C.
	const pool = internal.clPool as unknown as { qualificationVersion(): number; isEligibleAtVersion(address: string, lane: 'settlement' | 'withdraw', version: number): boolean }
	pool.qualificationVersion = () => 1
	pool.isEligibleAtVersion = (address, _lane, version) => version === 1 && wallets.some((wallet) => wallet.toLowerCase() === address.toLowerCase())
	;(internal.txm as unknown as { estimateClGas(request: SendRequest, eligible: readonly string[]): Promise<unknown> }).estimateClGas = async (_request, eligible) => ({
		limits: new Map(eligible.map((wallet) => [wallet, 100_000n])), allOverCap: false, complete: true,
	})
	Object.assign(internal.txm.provider(CHAIN), {
		getBalance: async () => 10n ** 30n,
		getFeeData: async () => new FeeData(4n, 4n, 1n),
		call: async () => undefined,
		broadcastTransaction: async (raw: string) => { broadcasts.push(raw); return { hash: Transaction.from(raw).hash! } },
	})
}

function countKeyringSignatures(internal: ServiceInternals): () => number {
	let signatures = 0
	const keyring = internal.keyring
	const realSign = keyring.signTransaction.bind(keyring)
	keyring.signTransaction = ((address: string, tx: Transaction) => { signatures++; return realSign(address, tx) }) as typeof keyring.signTransaction
	return () => signatures
}

/** Drives the production dispatcher (FIFO, cluster, TxManager) until `done`; nothing is called directly on the send path. */
async function driveClWorker(internal: ServiceInternals, done: () => boolean): Promise<void> {
	const until = Date.now() + 5_000
	while (!done() && Date.now() < until) {
		internal.dispatchClJobs()
		await new Promise((resolve) => setTimeout(resolve, 25))
	}
}

async function tickTransactions(txm: TxManager): Promise<void> {
	await (txm as unknown as { tick(): Promise<void> }).tick()
}

/**
 * S3-era legacy parents kept their source rows in `events`, and the legacy reads of the S3 path go through that table. S4 `admit`
 * writes only the request rows, so a fixture that stands for a legacy parent restores the event rows that legacy data always had.
 */
function restoreLegacyEvents(admission: unknown, paymentKey: string, rows: ReturnType<typeof clJobSourceRows>['rows']): void {
	const db = (admission as { db: { prepare(sql: string): { run(...params: unknown[]): unknown } } }).db
	for (const row of rows) db.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(row.eventKey, row.blockNumber, row.amount.toString(), CLIENT, paymentKey)
}

/**
 * A legal old parent, in the exact window where its signed raw is durable in the journal while SQLite still says signing/hash=NULL.
 * The real tick then observes the terminal evidence (cancelled or reverted) and hands it off; the same key is re-admitted with an
 * authenticated request; the service restarts; the real worker is the only path that may sign the continuation.
 */
async function legacyParentAfterRealHandoff(t: TestContext, outcome: 'cancelled' | 'reverted') {
	const first = await serviceFixture(t)
	await first.svc.unlock(first.password)
	const firstInternal = first.svc as unknown as ServiceInternals
	// A fresh CL scope is `requested`; admissions are refused until it is opened, as in every other real-scope test.
	await openRealScope((firstInternal as unknown as { clStop: ClScopeStop }).clStop)
	const [original, alternate] = firstInternal.activeAddresses(ARRAY)
	const job = guardedJob(original!, `child:${randomBytes(16).toString('hex')}`)
	const parent = { client: CLIENT, paymentKey: job.paymentKey, fingerprint: job.fingerprint }
	const legacyRows = clJobSourceRows(job.call.data, job.call.sources).rows
	firstInternal.clAdmission.admit(parent, legacyRows)
	restoreLegacyEvents(firstInternal.clAdmission, parent.paymentKey, legacyRows)
	firstInternal.clAdmission.beginSigning(parent, original!, 0)
	first.svc.stop()

	const restartedSvc = new SignerService(loadConfig(join(first.dir, 'config.json')), undefined, { isListening: () => true } as never)
	let stopped = false
	t.after(() => { if (!stopped) restartedSvc.stop() })
	const internal = restartedSvc as unknown as ServiceInternals
	await restartedSvc.unlock(first.password)
	// The production dispatcher exists only after start(); the continuation must come from that worker, not from a direct send.
	restartedSvc.start()
	const payment = keyringSigned(internal, original!, Transaction.from({ chainId: CHAIN, nonce: 0, type: 2, to: CL_WITHDRAW_TARGET, data: job.call.data,
		value: 0n, gasLimit: 200_000n, maxFeePerGas: 4n, maxPriorityFeePerGas: 1n }))
	const cancellation = keyringSigned(internal, original!, Transaction.from({ chainId: CHAIN, nonce: 0, type: 2, to: original!, data: '0x',
		value: 0n, gasLimit: 21_000n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }))
	const terminal = outcome === 'cancelled'
		? legacyTerminal(parent, original!, job.call.data, 0, payment, 'cancelled', cancellation)
		: legacyTerminal(parent, original!, job.call.data, 0, payment, 'reverted')
	const receipts = outcome === 'cancelled'
		? [receipt(cancellation.hash, original!, original!)]
		: [receipt(payment.hash, original!, CL_WITHDRAW_TARGET, { status: 0 })]
	configureTerminalReads(internal.txm, receipts)
	addRecord(internal.txm, terminal)
	await tickTransactions(internal.txm)
	const handedOff = internal.txm.get({ idempotencyKey: job.paymentKey, client: CLIENT })?.clHandoffComplete === true
	const ledger = admissionLedger(internal, parent)
	return { svc: restartedSvc, internal, job, parent, original: original!, alternate: alternate!, payment, handedOff, ledger, dir: first.dir,
		password: first.password, markStopped: () => { stopped = true } }
}

test('a legacy no-child parent is re-admitted under its exact key and signs once after restart', { skip: REAL_SCOPE_SKIP }, async (t) => {
	const ctx = await legacyParentAfterRealHandoff(t, 'cancelled')
	const { svc, internal, job, parent, alternate, payment } = ctx
	assert.equal(ctx.handedOff, true, 'the real tick completes the exact parent handoff')
	const broadcasts: string[] = []
	// The route stubs are in place before admission: the real STOP observation is not this test's subject.
	stubLegacyRoute(internal, [ctx.original, alternate], broadcasts)
	const admitted = await admitAuthenticated(svc, internal, job, 'legacy-parent-legal')
	const signatures = countKeyringSignatures(internal)
	await driveClWorker(internal, () => broadcasts.length > 0)
	assert.equal(broadcasts.length, 1, 'a legally finalized old parent can resume under the same key')
	assert.equal(signatures(), 1, 'a legally finalized old parent can resume under the same key')
	const sent = internal.txm.get({ idempotencyKey: job.paymentKey, client: CLIENT })
	assert.equal(sent?.clReservation?.childId, undefined, 'the continuation keeps the original parent key without a fresh child')
	assert.equal(sent?.clReservation?.fingerprint, job.fingerprint, 'the continuation keeps the original request fingerprint')
	assert.equal(sent?.from.toLowerCase(), alternate.toLowerCase(), 'the cancelled wallet is excluded from the continuation')
	assert.equal(admissionLedger(internal, parent).children, 0, 'no fresh child row is created')
	// The handoff snapshot: after the continuation signs, SQLite holds the new attempt's hash, so the handoff is read from ctx.ledger.
	assert.equal(ctx.ledger.row?.hash === payment.hash, true, 'the handoff filled the exact terminal hash in SQLite')
	assert.ok(admitted instanceof Object && (admitted as { status?: string }).status === 'ACCEPTED', 'the authenticated re-admission is accepted')
	svc.stop()
	ctx.markStopped()
})

test('a reverted legacy parent is re-admitted under its exact key and signs once after restart', { skip: REAL_SCOPE_SKIP }, async (t) => {
	const ctx = await legacyParentAfterRealHandoff(t, 'reverted')
	const { svc, internal, job, parent, payment } = ctx
	assert.equal(ctx.handedOff, true, 'the real tick completes the exact reverted handoff')
	const broadcasts: string[] = []
	stubLegacyRoute(internal, [ctx.original, ctx.alternate], broadcasts)
	const admitted = await admitAuthenticated(svc, internal, job, 'legacy-parent-reverted')
	const signatures = countKeyringSignatures(internal)
	await driveClWorker(internal, () => broadcasts.length > 0)
	assert.equal(broadcasts.length, 1, 'a legally reverted old parent can resume under the same key')
	assert.equal(signatures(), 1, 'a legally reverted old parent can resume under the same key')
	assert.equal(internal.txm.get({ idempotencyKey: job.paymentKey, client: CLIENT })?.clReservation?.childId, undefined)
	const sent = internal.txm.get({ idempotencyKey: job.paymentKey, client: CLIENT })
	assert.equal(sent?.from.toLowerCase(), ctx.original.toLowerCase(), 'a reverted original payment does not exclude its wallet')
	assert.equal(admissionLedger(internal, parent).children, 0, 'no fresh child row is created')
	assert.equal(ctx.ledger.row?.hash === payment.hash, true, 'the handoff filled the exact reverted hash in SQLite')
	assert.ok(admitted instanceof Object && (admitted as { status?: string }).status === 'ACCEPTED', 'the authenticated re-admission is accepted')
	svc.stop()
	ctx.markStopped()
})

test('a second legacy parent terminal awaits a new authenticated submission', { skip: REAL_SCOPE_SKIP }, async (t) => {
	const ctx = await legacyParentAfterRealHandoff(t, 'cancelled')
	const { svc, internal, job, parent, alternate } = ctx
	const broadcasts: string[] = []
	stubLegacyRoute(internal, [alternate], broadcasts)
	await admitAuthenticated(svc, internal, job, 'legacy-parent-first')
	const signatures = countKeyringSignatures(internal)
	await driveClWorker(internal, () => broadcasts.length > 0)
	assert.equal(broadcasts.length, 1, 'the first authenticated continuation signs once')
	const continuation = internal.txm.get({ idempotencyKey: job.paymentKey, client: CLIENT })!
	// The continuation is cancelled on chain: a second, different terminal hash for the same parent key.
	const secondCancel = keyringSigned(internal, continuation.from, Transaction.from({ chainId: CHAIN, nonce: continuation.nonce, type: 2,
		to: continuation.from, data: '0x', value: 0n, gasLimit: 21_000n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }))
	const second: TxRecord = { ...continuation, status: 'cancelled', clHandoffComplete: false,
		cancel: { hash: secondCancel.hash, raw: secondCancel.raw, createdAt: new Date().toISOString(), lastSentAt: 0, gasLimit: '21000', type: 2,
			maxFeePerGas: '5', maxPriorityFeePerGas: '1' } }
	configureTerminalReads(internal.txm, [receipt(secondCancel.hash, continuation.from, continuation.from)])
	;(internal.txm as unknown as { save(row: TxRecord): void }).save(second)
	await tickTransactions(internal.txm)
	assert.equal(admissionLedger(internal, parent).row?.state, 'queued', 'the second terminal hands off as queued under the same key')
	assert.equal(internal.clAdmission.nextLegacyParentJobs(8).length, 0, 'the second terminal does not arm the worker')
	const before = broadcasts.length
	// The test's own cancellation signature above is counted by the keyring hook: compare with the count taken here.
	const signedBefore = signatures()
	await driveClWorker(internal, () => broadcasts.length > before)
	assert.equal(broadcasts.length, before, 'second terminal does not arm the worker')
	assert.equal(signatures(), signedBefore, 'second terminal does not arm the worker')
	const again = await admitAuthenticated(svc, internal, job, 'legacy-parent-second')
	assert.ok(again instanceof Object && (again as { status?: string }).status === 'ACCEPTED', 'a new authenticated submission is accepted')
	await driveClWorker(internal, () => broadcasts.length > before)
	assert.equal(broadcasts.length, before + 1, 'only the new authenticated submission signs a second continuation')
	svc.stop()
	ctx.markStopped()
})

test('an unproved legacy parent refusal leaves no admission intent', { skip: REAL_SCOPE_SKIP }, async (t) => {
	const { svc, dir } = await serviceFixture(t)
	const internal = svc as unknown as ServiceInternals
	await openRealScope((internal as unknown as { clStop: ClScopeStop }).clStop)
	stubLegacyRoute(internal, [], [])
	const signer = randomWallet()
	const job = guardedJob(signer.address, `child:${randomBytes(16).toString('hex')}`, 101, 2)
	const parent = { client: CLIENT, paymentKey: job.paymentKey, fingerprint: job.fingerprint }
	internal.clAdmission.admit(parent, clJobSourceRows(job.call.data, job.call.sources).rows)
	internal.clAdmission.beginSigning(parent, signer.address, 7)
	internal.clAdmission.recordSigned(parent, signer.address, 7, HASH_A)
	internal.clAdmission.recordParentRetryableFailure(parent, signer.address, 7, HASH_A, true)
	const broadcasts: string[] = []
	Object.assign(internal.txm.provider(CHAIN), { broadcastTransaction: async (raw: string) => { broadcasts.push(raw); return { hash: Transaction.from(raw).hash! } } })
	const refusal = await admitAuthenticated(svc, internal, job, 'unproved-parent-1')
	assert.ok(refusal instanceof SignerError && refusal.code === ErrorCode.UPSTREAM, 'the unproved parent is refused with a stable UPSTREAM code')
	assert.equal(broadcasts.length, 0)
	const ledger = admissionLedger(internal, parent)
	assert.equal(ledger.jobs, 0, 'definite rollback leaves no admission intent')
	assert.equal(ledger.children, 0, 'definite rollback leaves no admission intent')
	assert.equal(await scopePhase(internal), 'acquired', 'unknown !== acquired')
	assert.equal(existsSync(scopeIntentPath(dir, `cl-admission:${job.paymentKey}`)), false, 'definite rollback leaves no admission intent')
	const again = await admitAuthenticated(svc, internal, job, 'unproved-parent-2')
	assert.ok(again instanceof SignerError && again.code === ErrorCode.UPSTREAM && /exact persisted terminal attempt/.test(again.message),
		'a same-key retry meets the same proof rule, not an old intent')
})

test('an indeterminate SQLite admission result retains its scope intent', { skip: REAL_SCOPE_SKIP }, async (t) => {
	const { svc, dir } = await serviceFixture(t)
	const internal = svc as unknown as ServiceInternals
	await openRealScope((internal as unknown as { clStop: ClScopeStop }).clStop)
	stubLegacyRoute(internal, [], [])
	const job = guardedJob(randomWallet().address, `child:${randomBytes(16).toString('hex')}`, 104, 4)
	const parent = { client: CLIENT, paymentKey: job.paymentKey, fingerprint: job.fingerprint }
	const db = (internal.clAdmission as unknown as { db: { exec(sql: string): unknown } }).db
	const realExec = db.exec.bind(db)
	let commitAttempts = 0
	// Fixture only: the COMMIT outcome is reported as unknown without a committed write.
	db.exec = (sql: string) => {
		if (sql === 'COMMIT') { commitAttempts++; throw new Error('simulated SQLite COMMIT outcome unknown') }
		return realExec(sql)
	}
	const outcome = await admitAuthenticated(svc, internal, job, 'indeterminate-1')
	db.exec = realExec
	assert.equal(commitAttempts, 1, 'the admission reached its COMMIT once')
	assert.ok(outcome instanceof SignerError && outcome.code === ErrorCode.UPSTREAM && /retry status is unknown/.test(outcome.message))
	assert.equal(existsSync(scopeIntentPath(dir, `cl-admission:${job.paymentKey}`)), true, 'an indeterminate SQLite result retains the scope intent')
	assert.equal(await scopePhase(internal), 'unknown')
	const ledger = admissionLedger(internal, parent)
	assert.equal(ledger.requests + ledger.jobs + ledger.children, 0, 'the uncertain write leaves no durable rows after reopening')
})

test('journal-only parent history cannot create a fresh child', { skip: REAL_SCOPE_SKIP }, async (t) => {
	const { svc } = await serviceFixture(t)
	const internal = svc as unknown as ServiceInternals
	await openRealScope((internal as unknown as { clStop: ClScopeStop }).clStop)
	stubLegacyRoute(internal, [], [])
	const saveRow = (record: TxRecord) => (internal.txm as unknown as { save(row: TxRecord): void }).save(record)
	const arms: { name: string; status: 'sent' | 'cancelled'; handedOff: boolean; finalized: boolean }[] = [
		{ name: 'a sent attempt', status: 'sent', handedOff: false, finalized: false },
		{ name: 'an unfinalized cancellation', status: 'cancelled', handedOff: false, finalized: false },
		{ name: 'a trusted terminal without a SQLite owner', status: 'cancelled', handedOff: true, finalized: true },
	]
	const broadcasts: string[] = []
	Object.assign(internal.txm.provider(CHAIN), { broadcastTransaction: async (raw: string) => { broadcasts.push(raw); return { hash: Transaction.from(raw).hash! } } })
	for (const arm of arms) {
		const signer = randomWallet()
		const job = guardedJob(signer.address, `child:${randomBytes(16).toString('hex')}`, 110 + arms.indexOf(arm), 5)
		const parent = { client: CLIENT, paymentKey: job.paymentKey, fingerprint: job.fingerprint }
		const payment = walletSignedPayment(signer, job.call.data)
		const cancellation = walletSignedCancel(signer, payment.nonce)
		saveRow(legacyTerminal(parent, signer.address, job.call.data, payment.nonce, payment, arm.status,
			arm.status === 'cancelled' ? cancellation : undefined, arm.handedOff))
		if (arm.finalized) configureTerminalReads(internal.txm, [receipt(cancellation.hash, signer.address, signer.address)])
		const refused = await admitAuthenticated(svc, internal, job, `journal-only-${arms.indexOf(arm)}`)
		assert.ok(refused instanceof SignerError && refused.code === ErrorCode.UPSTREAM,
			`${arm.name}: journal history cannot create fresh child ownership`)
		const ledger = admissionLedger(internal, parent)
		assert.equal(ledger.requests + ledger.jobs + ledger.children, 0, `${arm.name}: journal history cannot create fresh child ownership`)
		assert.equal(broadcasts.length, 0, `${arm.name}: no signature or broadcast`)
		assert.equal(await scopePhase(internal), 'acquired', `${arm.name}: no admission intent remains`)
	}
	const fresh = guardedJob(randomWallet().address, `child:${randomBytes(16).toString('hex')}`, 199, 9)
	const control = await admitAuthenticated(svc, internal, fresh, 'journal-only-control')
	assert.ok(control instanceof Object && (control as { status?: string }).status === 'ACCEPTED', 'a genuinely new key is still admitted')
})

/** A payment signed by a test-held wallet at nonce 0, for journal rows that never reach the keyring. */
function walletSignedPayment(wallet: Wallet, data: string): { raw: string; hash: string; nonce: number } {
	const nonce = 0
	const payment = signed(wallet, Transaction.from({ chainId: CHAIN, nonce, type: 2, to: CL_WITHDRAW_TARGET, data, value: 0n,
		gasLimit: 200_000n, maxFeePerGas: 4n, maxPriorityFeePerGas: 1n }))
	return { ...payment, nonce }
}

function walletSignedCancel(wallet: Wallet, nonce: number): { raw: string; hash: string } {
	return signed(wallet, Transaction.from({ chainId: CHAIN, nonce, type: 2, to: wallet.address, data: '0x', value: 0n,
		gasLimit: 21_000n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }))
}

test('SQLite terminal success and failed journal completion retry on a real restart tick before proof and same-key resubmission',
	{ skip: process.platform === 'linux' && existsSync('/usr/bin/flock') ? false : 'requires Linux and /usr/bin/flock' }, async (t) => {
	const f = managerFixture(t)
	const { svc, dir } = await serviceFixture(t)
	const internal = svc as unknown as ServiceInternals
	const job = guardedJob(f.wallet.address, `child:${randomBytes(16).toString('hex')}`)
	const parent = { client: CLIENT, paymentKey: job.paymentKey, fingerprint: job.fingerprint }
	const rows = clJobSourceRows(job.call.data, job.call.sources).rows
	internal.clAdmission.admit(parent, rows)
	restoreLegacyEvents(internal.clAdmission, parent.paymentKey, rows)
	internal.clAdmission.beginSigning(parent, f.wallet.address, 0)
	const reservation = parent
	const terminal = withdrawRecord(f.wallet, job.paymentKey, job.call.data, {
		status: 'cancelled', clReservation: reservation, clHandoffComplete: false,
	})
	const cancellation = signed(f.wallet, Transaction.from({ chainId: CHAIN, nonce: terminal.nonce, type: 2, to: f.wallet.address,
		data: '0x', value: 0n, gasLimit: 21_000n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }))
	terminal.cancel = { hash: cancellation.hash, raw: cancellation.raw, createdAt: new Date().toISOString(), lastSentAt: Date.now(),
		gasLimit: '21000', type: 2, maxFeePerGas: '5', maxPriorityFeePerGas: '1' }
	internal.clAdmission.recordSigned(parent, f.wallet.address, 0, terminal.hash)
	const configureReads = (txm: TxManager) => Object.assign(txm.provider(CHAIN), {
		getTransactionCount: async () => 1,
		getTransaction: async () => null,
		getTransactionReceipt: async (hash: string) => hash.toLowerCase() === cancellation.hash.toLowerCase()
			? receipt(cancellation.hash, f.wallet.address, f.wallet.address) : null,
		getBlock: async (tag: string | number) => tag === 'finalized' ? { number: 100, hash: BLOCK_HASH } : { number: Number(tag), hash: BLOCK_HASH },
	})
	configureReads(internal.txm)
	const txmState = internal.txm as unknown as { journalPath: string; save(record: TxRecord): void; tick(): Promise<void> }
	const journalPath = txmState.journalPath
	let terminalPublications = 0
	const unsubscribeTerminal = internal.txm.onTerminal(() => { terminalPublications++ })
	addRecord(internal.txm, terminal)
	assert.equal(internal.txm.inflightCount(CHAIN, f.wallet.address), 1)
	const noHandoff = svc.getClPaymentProof(CLIENT, { paymentKey: job.paymentKey, requestFingerprint: job.fingerprint }, true) as { status: string }
	assert.equal(noHandoff.status, 'UNKNOWN', 'a terminal journal row is not published before its cross-store handoff completes')
	// Force only the second journal append (after SQLite succeeds) to fail, then restore the path for restart.
	txmState.journalPath = dir
	await assert.rejects((internal.txm as unknown as ManagerInternals).track(terminal), /tx journal persist failed/)
	txmState.journalPath = journalPath
	assert.equal(internal.clAdmission.jobStatus(parent).rows[0]!.status, 'HELD', 'SQLite retains the old parent terminal handoff before the journal completion failed')
	assert.equal(internal.txm.get({ idempotencyKey: job.paymentKey, client: CLIENT })?.clHandoffComplete, false)
	assert.equal(internal.txm.inflightCount(CHAIN, f.wallet.address), 1, 'the incomplete journal handoff retains wallet occupancy')
	const unpublished = svc.getClPaymentProof(CLIENT, { paymentKey: job.paymentKey, requestFingerprint: job.fingerprint }, true) as {
		status: string; rows: { status: string; reason?: string }[]
	}
	assert.equal(unpublished.status, 'UNKNOWN', 'SQLite terminal success is not published before the journal handoff commits')
	assert.deepEqual(unpublished.rows, [{ eventKey: rows[0]!.eventKey, status: 'UNKNOWN' }])
	const mutableBeforeRestart = internal as ServiceInternals & { hasGuardedClPolicy(): boolean }
	mutableBeforeRestart.hasGuardedClPolicy = () => true
	internal.openClStop = () => ({ recheck: async () => undefined, close: noop })
	internal.policy.checkCall = () => ({ maxGas: '200000', method: 'settleNodeRewardsGuarded', args: [], grant: { maxInflightPerKey: 1 } })
	await assert.rejects(svc.acceptClPayment(CLIENT, {
		keyArray: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data: job.call.data, value: '0',
		idempotencyKey: job.paymentKey, clSourceRows: job.call.sources, admissionVersion: 'cl-job-v1',
	} as never, { nonce: 'n-write-window', signedAt: Date.now(), generation: 'g-write-window' } as never, passWork), (error: unknown) =>
		error instanceof SignerError && error.code === ErrorCode.UPSTREAM && !error.message.includes('key_conflict'))
	assert.equal(terminalPublications, 0, 'an incomplete parent handoff keeps same-key admission unknown and publishes no terminal event')
	unsubscribeTerminal()

	const restartedSvc = new SignerService(loadConfig(join(dir, 'config.json')), undefined, { isListening: () => true } as never)
	const restarted = restartedSvc as unknown as ServiceInternals
	configureReads(restarted.txm)
	await (restarted.txm as unknown as { tick(): Promise<void> }).tick()
	assert.equal(restarted.txm.get({ idempotencyKey: job.paymentKey, client: CLIENT })?.clHandoffComplete, true)
	assert.equal(restarted.txm.inflightCount(CHAIN, f.wallet.address), 0, 'the restarted tick releases occupancy only after both stores agree')
	const proof = restartedSvc.getClPaymentProof(CLIENT, { paymentKey: job.paymentKey, requestFingerprint: job.fingerprint }, true) as {
		status: string; failures: string[]; cancelledFailures: string[]; rows: { status: string; reason?: string }[]
	}
	assert.equal(proof.rows[0]!.status, 'HELD')
	assert.equal(proof.rows[0]!.reason, 'cancelled')
	assert.deepEqual(proof.failures, [terminal.hash])
	assert.deepEqual(proof.cancelledFailures, [terminal.hash])

	const mutable = restarted as unknown as ServiceInternals & { hasGuardedClPolicy(): boolean }
	mutable.hasGuardedClPolicy = () => true
	mutable.openClStop = () => ({ recheck: async () => undefined, close: noop })
	mutable.policy.checkCall = () => ({ maxGas: '200000', method: 'settleNodeRewardsGuarded', args: [], grant: { maxInflightPerKey: 1 } })
	const accepted = await restartedSvc.acceptClPayment(CLIENT, {
		keyArray: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data: job.call.data, value: '0',
		idempotencyKey: job.paymentKey, clSourceRows: job.call.sources, admissionVersion: 'cl-job-v1',
	} as never, { nonce: 'n1', signedAt: Date.now(), generation: 'g1' } as never, passWork)
	assert.equal(accepted.status, 'ACCEPTED')
	assert.equal(restarted.clAdmission.jobStatus(parent).rows[0]!.status, 'HELD', 'the same parent-key retry preserves its exact prior terminal proof after restart')
	restartedSvc.stop()
})

test('non-CL restart restores the 439da056 daily bucket and rejects a send above the remaining budget', async (t) => {
	const f = managerFixture(t)
	const oldDestination = Wallet.createRandom().address
	const now = new Date().toISOString()
	for (let nonce = 0; nonce < 4; nonce++) {
		const oldTx = signed(f.wallet, Transaction.from({ chainId: CHAIN, nonce, type: 2, to: oldDestination, data: '0x', value: 0n,
			gasLimit: 200_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }))
		const old: TxRecord = { id: `${CHAIN}:${f.wallet.address.toLowerCase()}:${nonce}`, client: 'unrelated-client', array: 'OTHER', chainId: CHAIN,
			from: f.wallet.address, to: oldDestination, data: '0x', value: '0', nonce, gasLimit: '200000', type: 2,
			maxFeePerGas: '1', maxPriorityFeePerGas: '1', hash: oldTx.hash, hashes: [oldTx.hash], raw: oldTx.raw,
			status: 'mined', feeWei: '200000', gasUsed: '200000', resends: 0, createdAt: now, updatedAt: now, lastSentAt: Date.now(),
			idempotencyKey: `legacy-old-${nonce}` }
		addRecord(f.txm, old)
	}
	const restarted = f.restart()
	assert.equal(restarted.txm.spentToday(CHAIN, f.wallet.address), 800_000n, 'four old non-CL terminal fees reconstruct the current-day 800,000 wei bucket')
	const request: SendRequest = {
		client: 'unrelated-client', array: 'OTHER', chainId: CHAIN, candidates: [f.wallet.address], to: Wallet.createRandom().address,
		data: '0x', value: 0n, gasLimit: 200_000n, maxInflightPerKey: 2, dailyBudgetWei: 1_500_000n,
		skipSimulation: true,
	}
	const before = f.signatures()
	await assert.rejects(restarted.txm.send(request), (error: unknown) => error instanceof SignerError && error.code === ErrorCode.RATE_LIMITED)
	assert.equal(f.signatures(), before, 'the same 800,000-wei new send is refused before signing because 800,000 + 800,000 > 1,500,000')
})

test('a non-CL unknown historical gas price restores the baseline unpriced budget gate after restart', async (t) => {
	const f = managerFixture(t)
	const destination = Wallet.createRandom().address
	const tx = signed(f.wallet, Transaction.from({ chainId: CHAIN, nonce: 0, type: 2, to: destination, data: '0x', value: 0n, gasLimit: 200_000n,
		maxFeePerGas: 4n, maxPriorityFeePerGas: 1n }))
	const now = new Date().toISOString()
	const unpriced: TxRecord = { id: `${CHAIN}:${f.wallet.address.toLowerCase()}:0`, client: 'unrelated-client', array: 'OTHER', chainId: CHAIN,
		from: f.wallet.address, to: destination, data: '0x', value: '0', nonce: 0, gasLimit: '200000', type: 2,
		hash: tx.hash, hashes: [tx.hash], raw: tx.raw, status: 'sent', resends: 0, createdAt: now, updatedAt: now, lastSentAt: Date.now() }
	addRecord(f.txm, unpriced)
	const restarted = f.restart()
	const before = f.signatures()
	let sendOutcome = 'sent'
	try {
		await restarted.txm.send({ client: 'unrelated-client', array: 'OTHER', chainId: CHAIN, candidates: [f.wallet.address],
			to: Wallet.createRandom().address, data: '0x', value: 0n, gasLimit: 200_000n, maxInflightPerKey: 2, dailyBudgetWei: 1_500_000n, skipSimulation: true })
	} catch (error) {
		sendOutcome = error instanceof SignerError && error.code === ErrorCode.RATE_LIMITED ? 'budget-blocked' : 'other-error'
	}
	assert.equal(sendOutcome, 'budget-blocked', 'unknown-priced legacy pending gas blocks before a new send')
	assert.equal(f.signatures(), before, 'unknown-priced legacy pending gas blocks before signature')
})

test('non-CL nonce read failure waits without replay, while a proven other occupant restores baseline STUCK handling', async (t) => {
	const failed = managerFixture(t)
	const rec = nonClRecord(failed.wallet, 'non-cl-read-failure', { createdAt: new Date(Date.now() - 120_000).toISOString(),
		updatedAt: new Date(Date.now() - 120_000).toISOString(), lastSentAt: Date.now() - 120_000 })
	addRecord(failed.txm, rec)
	Object.assign(failed.txm.provider(CHAIN), { getTransactionCount: async () => { throw new Error('nonce rpc unavailable') } })
	const beforeBroadcast = failed.broadcasts.length
	await assert.rejects(failed.internals.track(rec), /nonce rpc unavailable/)
	assert.equal(failed.broadcasts.length, beforeBroadcast, 'baseline nonce read errors do not authorize a replay')
	assert.equal(failed.txm.get({ idempotencyKey: 'non-cl-read-failure', client: 'unrelated-client' })?.status, 'sent')

	const occupied = managerFixture(t)
	const other = nonClRecord(occupied.wallet, 'non-cl-other-occupant', { createdAt: new Date(Date.now() - 120_000).toISOString(),
		updatedAt: new Date(Date.now() - 120_000).toISOString(), lastSentAt: Date.now() - 120_000 })
	addRecord(occupied.txm, other)
	let occupiedReceiptReads = 0
	let occupiedNonceReads = 0
	Object.assign(occupied.txm.provider(CHAIN), {
		getTransactionReceipt: async () => { occupiedReceiptReads++; return null },
		getTransactionCount: async () => { occupiedNonceReads++; return 1 },
		getTransaction: async () => null,
	})
	const before = occupied.broadcasts.length
	await occupied.internals.tick()
	assert.equal(occupied.txm.get({ idempotencyKey: 'non-cl-other-occupant', client: 'unrelated-client' })?.status, 'stuck')
	assert.equal(occupied.txm.inflightCount(CHAIN, occupied.wallet.address), 0, 'non-CL STUCK follows the baseline non-occupied cleanup')
	assert.equal(occupied.broadcasts.length, before, 'a nonce consumed by an unidentified transaction is not replayed')
	const readsAfterStuck = { receipts: occupiedReceiptReads, nonces: occupiedNonceReads }
	await occupied.internals.tick()
	assert.deepEqual({ receipts: occupiedReceiptReads, nonces: occupiedNonceReads }, readsAfterStuck,
		'true tick must not revisit non-CL STUCK')
	assert.equal(occupied.broadcasts.length, before, 'a later tick does not revisit or rebroadcast the non-CL STUCK row')
})

test('non-CL terminal fees use the baseline current-day bucket after a cross-day receipt', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-02T23:59:00.000Z') })
	const f = managerFixture(t)
	Object.assign(f.txm.provider(CHAIN), { getFeeData: async () => new FeeData(5n, 5n, 1n) })
	const destination = Wallet.createRandom().address
	await f.txm.send({ client: 'unrelated-client', array: 'OTHER', chainId: CHAIN, candidates: [f.wallet.address], to: destination,
		data: '0x', value: 0n, gasLimit: 10_000n, maxInflightPerKey: 2, dailyBudgetWei: 1_000_000n, skipSimulation: true })
	const rec = f.internals.records.get(`${CHAIN}:${f.wallet.address.toLowerCase()}:0`)!
	const priorDay = new Date().toISOString().slice(0, 10)
	const priorKey = `${priorDay}:${CHAIN}:${f.wallet.address.toLowerCase()}`
	assert.equal(f.internals.spent.get(priorKey), 50_000n, 'the real send placed its hold in the prior-day budget bucket')
	t.mock.timers.tick(120_000)
	const todayKey = `${new Date().toISOString().slice(0, 10)}:${CHAIN}:${f.wallet.address.toLowerCase()}`
	f.receipts.set(rec.hash.toLowerCase(), receipt(rec.hash, rec.from, rec.to, { gasUsed: 21_000n, gasPrice: 5n }))
	await f.internals.track(rec)
	assert.equal(f.internals.spent.get(priorKey), 50_000n, 'a non-CL receipt never releases a prior UTC-day hold')
	assert.equal(f.internals.spent.get(todayKey), 105_000n, "the baseline charges the observed terminal fee to today's bucket")
})

test('a refreshed settlement gas estimate is resimulated and re-budgeted before any signature', async (t) => {
	const f = managerFixture(t)
	const data = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [HASH_A], [f.wallet.address]])
	const paymentKey = `vdr-settle:${keccak256(data)}`
	const childId = `child:${randomBytes(16).toString('hex')}`
	const fingerprint = HASH_B
	const reservation = { client: CLIENT, paymentKey, fingerprint, childId }
	addRecord(f.txm, cancelledRecord(f.wallet, childId, data, reservation))
	// Fixture: the merged send gate reads the child's payees and gas-refusal intent outcome (assertNoDurableGasRefusal); not an expectation change.
	f.txm.setClAdmission({ isQueued: () => true, beginSigning: noop, recordSigned: noop, clearLastFailure: noop, walletHasUncertainClaim: () => false,
		childPayees: () => [{ eventKey: HASH_A }, { eventKey: HASH_B }], gasLimitRefusalIntentOutcome: () => 'not-committed' } as never,
		() => ({ recheck: async () => undefined, close: noop }), true)
	const limits = new Map([[f.wallet.address, 100_000n]])
	const simulated: bigint[] = []
	Object.assign(f.txm.provider(CHAIN), { call: async (request: { gasLimit?: bigint }) => { simulated.push(request.gasLimit!) } })
	const request: SendRequest = { client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: [f.wallet.address], to: CL_WITHDRAW_TARGET, data,
		value: 0n, gasLimit: 200_000n, maxGas: 200_000n, idempotencyKey: childId, clReservation: reservation,
		clGasLimits: limits, dailyBudgetWei: 500_000n, maxInflightPerKey: 1, method: 'settleNodeRewardsGuarded',
		clRetryGuard: async () => { if (simulated.length === 1) limits.set(f.wallet.address, 150_000n) }, clRetryGuardSync: () => true }
	const before = f.signatures()
	await assert.rejects(f.txm.send(request), { code: ErrorCode.NO_IDLE_KEY })
	assert.deepEqual(simulated, [100_000n], 'the stale transaction is simulated only at the original gas snapshot')
	assert.equal(f.signatures(), before, 'the stale gas snapshot never reaches the signer')
	await assert.rejects(f.txm.send({ ...request, clRetryGuard: async () => undefined }), (error: unknown) =>
		error instanceof SignerError && error.code === ErrorCode.RATE_LIMITED)
	assert.deepEqual(simulated, [100_000n, 150_000n], 'the FIFO retry reruns simulation with the refreshed gas limit')
	assert.equal(f.signatures(), before, 'the refreshed 600,000-wei budget is also enforced against a 500,000-wei limit')
	const result = await f.txm.send({ ...request, dailyBudgetWei: 700_000n, clRetryGuard: async () => undefined })
	assert.equal(result.status, 'sent')
	assert.deepEqual(simulated, [100_000n, 150_000n, 150_000n])
	assert.equal(f.signatures(), before + 1, 'only the re-simulated and re-budgeted transaction signs')
})

/** A settlement retry whose cancelled terminal and keyring are set up once. Each test supplies its own gas snapshot and key-use gates. */
function settlementRetryFixture(t: TestContext) {
	const f = managerFixture(t)
	const data = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [HASH_A], [f.wallet.address]])
	const paymentKey = `vdr-settle:${keccak256(data)}`
	const childId = `child:${randomBytes(16).toString('hex')}`
	const reservation = { client: CLIENT, paymentKey, fingerprint: HASH_B, childId }
	addRecord(f.txm, cancelledRecord(f.wallet, childId, data, reservation))
	// Fixture: the merged send gate reads the child's payees and gas-refusal intent outcome (assertNoDurableGasRefusal); not an expectation change.
	f.txm.setClAdmission({ isQueued: () => true, beginSigning: noop, recordSigned: noop, clearLastFailure: noop, walletHasUncertainClaim: () => false,
		childPayees: () => [{ eventKey: HASH_A }, { eventKey: HASH_B }], gasLimitRefusalIntentOutcome: () => 'not-committed' } as never,
		() => ({ recheck: async () => undefined, close: noop }), true)
	const request = (gasLimits: ReadonlyMap<string, bigint>, extra: Partial<SendRequest> = {}): SendRequest => ({ client: CLIENT, array: ARRAY, chainId: CHAIN,
		candidates: [f.wallet.address], to: CL_WITHDRAW_TARGET, data, value: 0n, gasLimit: 200_000n, maxGas: 200_000n, idempotencyKey: childId,
		clReservation: reservation, clGasLimits: gasLimits, maxInflightPerKey: 1, method: 'settleNodeRewardsGuarded', skipSimulation: true,
		clRetryGuardSync: () => true, ...extra })
	return { f, request }
}

test('a replaced gas estimate map is rechecked against the signing gasLimit at key use, not the request snapshot', async (t) => {
	const { f, request } = settlementRetryFixture(t)
	// The FIFO refresh replaces the live Map. The request keeps the snapshot it was simulated with.
	const live = new Map([[f.wallet.address, 150_000n]])
	const gasGate = (wallet: string, gasLimit: bigint) => live.get(wallet) === gasLimit
	const before = f.signatures()
	const beforeBroadcasts = f.broadcasts.length
	await assert.rejects(f.txm.send(request(new Map([[f.wallet.address, 100_000n]]), { clRetryGasLimitSync: gasGate })), { code: ErrorCode.NO_IDLE_KEY })
	assert.equal(f.signatures(), before, 'the snapshot gas limit never reaches the signer')
	assert.equal(f.broadcasts.length, beforeBroadcasts, 'the snapshot gas limit never broadcasts')
	assert.equal((await f.txm.send(request(live, { clRetryGasLimitSync: gasGate }))).status, 'sent')
	assert.equal(f.signatures(), before + 1, 'the re-leased send signs once')
	assert.equal(Transaction.from(f.broadcasts[beforeBroadcasts]!).gasLimit, 150_000n, 'and the signed gasLimit is the live estimate')
	assert.equal(Transaction.from(f.broadcasts[beforeBroadcasts]!).nonce, 0, 'a refused attempt does not advance the wallet nonce')
})

test('a send whose FIFO lease has ended never reaches the key', async (t) => {
	const { f, request } = settlementRetryFixture(t)
	const snapshot = new Map([[f.wallet.address, 100_000n]])
	const before = f.signatures()
	const beforeBroadcasts = f.broadcasts.length
	await assert.rejects(f.txm.send(request(snapshot, { clRetryLease: { isCurrent: () => false } })), { code: ErrorCode.NO_IDLE_KEY })
	assert.equal(f.signatures(), before, 'an ended lease signs nothing')
	assert.equal(f.broadcasts.length, beforeBroadcasts, 'an ended lease broadcasts nothing')
	assert.equal((await f.txm.send(request(snapshot, { clRetryLease: { isCurrent: () => true } }))).status, 'sent')
	assert.equal(f.signatures(), before + 1, 'the current lease signs once')
})

test('a retry whose live gas map no longer holds the wallet reports NO_IDLE_KEY before the missing-estimate fault', async (t) => {
	const { f, request } = settlementRetryFixture(t)
	const before = f.signatures()
	const beforeBroadcasts = f.broadcasts.length
	const live = new Map<string, bigint>()
	const gasGate = (wallet: string, gasLimit: bigint) => live.get(wallet) === gasLimit
	await assert.rejects(f.txm.send(request(new Map(), { clRetryGasLimitSync: gasGate })), { code: ErrorCode.NO_IDLE_KEY },
		'the key-use recheck precedes UPSTREAM for a wallet that the replaced gas map no longer holds; negative control: reversing the order reports UPSTREAM')
	assert.equal(f.signatures(), before, 'a stale retry signs nothing')
	assert.equal(f.broadcasts.length, beforeBroadcasts, 'a stale retry broadcasts nothing')
})

test('the withdraw lane on a real FIFO lease: a qualification lost at key use is refused, re-leased in place and signs once', async (t) => {
	const f = managerFixture(t)
	const request = makeWithdraw()
	const fingerprint = clWithdrawFingerprint(ARRAY, CL_WITHDRAW_TARGET, request.data)
	addRecord(f.txm, cancelledRecord(f.wallet, request.paymentKey, request.data, undefined, fingerprint))
	let eligible = false
	let stopChecks = 0
	f.txm.setClAdmission(undefined, () => ({ recheck: async () => { stopChecks++ }, close: noop }), true)
	const cluster = new WalletCluster({ completion: async () => undefined, parkMs: 0 })
	cluster.addWallet(f.wallet.address)
	let leases = 0
	const before = f.signatures()
	const beforeBroadcasts = f.broadcasts.length
	const sent = await cluster.run(request.paymentKey, (wallet, lease) => {
		leases++
		// The first lease sees the qualification lost; the FIFO cluster re-leases the same request, which then finds it restored.
		if (leases > 1) eligible = true
		return f.txm.send({ client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: [wallet], to: CL_WITHDRAW_TARGET, data: request.data,
			value: 0n, gasLimit: 200_000n, maxGas: 200_000n, idempotencyKey: request.paymentKey, clPaymentFingerprint: fingerprint,
			maxInflightPerKey: 1, method: 'cl.withdrawNativeBatch', skipSimulation: true,
			clRetryGuard: async () => undefined, clRetryGuardSync: () => eligible, clRetryLease: lease })
	})
	assert.equal(sent.status, 'sent')
	assert.equal(leases, 2, 'the refused withdraw is re-leased exactly once through the FIFO cluster')
	assert.ok(stopChecks >= 2, 'STOP is observed before each key-use attempt')
	assert.equal(f.signatures(), before + 1, 'only the re-leased withdraw signs')
	assert.equal(f.broadcasts.length, beforeBroadcasts + 1)
})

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
	// A multi-row refusal needs complete evidence AND a non-empty candidate set (protocol 54).
	const emptyComplete = addJob()
	internal.clPool.assessWallets = async () => ({ wallets: [], complete: true })
	txInternals.estimateClGas = async () => ({ limits: new Map(), allOverCap: true })
	await assert.rejects(internal.runClChild(emptyComplete.job,passWork))
	assert.deepEqual(internal.clAdmission.gasLimitRefusals(CLIENT,emptyComplete.parent.paymentKey,emptyComplete.parent.fingerprint),[],
		'complete evidence with no candidate wallet is not an over-limit proof; negative control: removing wallets.length > 0 closes this child')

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
	provider.getFeeData = async () => new FeeData(2n, 2n, 1n)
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

// Protocol 57: only refusal-state reads are fail-closed; a payee-list fault keeps its original shape.
test('the durable gas-refusal boundary is fail-closed only for refusal-state reads, while a payee-list fault propagates unchanged', async (t) => {
	const { svc, password } = await serviceFixture(t)
	const internal = svc as unknown as ServiceInternals
	await svc.unlock(password)
	const txm = internal.txm as unknown as { assertNoDurableGasRefusal(req: unknown): void; clAdmission: unknown }
	const req = { clReservation: { client: CLIENT, paymentKey: HASH_A, fingerprint: HASH_B, childId: HASH_A }, idempotencyKey: 'k', clRequestFingerprint: HASH_B }
	txm.clAdmission = { childPayees: () => { throw new Error('injected payee fault') } }
	assert.throws(() => txm.assertNoDurableGasRefusal(req), (error: unknown) => {
		assert.ok(!(error instanceof SignerError), 'a payee-list fault is not converted to a SignerError')
		assert.equal((error as Error).message,'injected payee fault')
		return true
	}, 'a payee-list fault is not rewritten to UPSTREAM; negative control: widening the boundary to childPayees rewrites it')
	txm.clAdmission = { childPayees: () => [{ eventKey: HASH_A }, { eventKey: HASH_B }], gasLimitRefusalIntentOutcome: () => { throw new Error('injected state read') } }
	assert.throws(() => txm.assertNoDurableGasRefusal(req), (error: unknown) => {
		assert.ok(error instanceof SignerError)
		assert.match(error.message, /could not be verified/)
		assert.equal((error.data as { clGasRefusalPending?: unknown }).clGasRefusalPending, true)
		return true
	}, 'a refusal-state read fault is fail-closed as UPSTREAM')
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
	internal.clPool.assessWithdrawWallets = async () => ({ wallets:[wallet],complete:true })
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
	internal.clPool.assessWithdrawWallets = async () => ({ wallets:[singleWallet],complete:true })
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
	internal.clPool.assessWithdrawWallets = async () => ({ wallets:[singleWallet],complete:true })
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
	internal.clPool.assessWithdrawWallets = async () => ({ wallets:[singleWallet],complete:true })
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
	for (const stage of ['admin-role-read','admission-balance-read'] as const) {
		const withdraw = makeWithdraw()
		const reason = `CL required wallet ${stage} failed`
		internal.clPool.assessWithdrawWallets = async () => { throw new SignerError(ErrorCode.UPSTREAM,reason,{
			clLastFailure:true,clFailureKind:'O1',clFailureStage:stage,wallet:other,
		}) }
		internal.clPool.withdrawWalletAssessment = () => ({ wallets:[leased],complete:false,version:internal.clPool.qualificationVersion() })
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
	internal.clPool.assessWithdrawWallets = async () => ({ wallets:[other],complete:false })
	internal.clPool.withdrawWalletAssessment = () => ({ wallets:[other],complete:false,version:internal.clPool.qualificationVersion() })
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
	internal.clPool.assessWithdrawWallets = async () => ({wallets:[wallet],complete:true})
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
	internal.clPool.assessWithdrawWallets = async () => ({wallets:[wallet],complete:true})
	internal.policy.checkCall = () => ({maxGas:'100000',method:'cl.withdrawNativeBatch',args:[],grant:{maxInflightPerKey:1}})
	internal.openClStop = () => ({recheck:async () => undefined,close:noop})
	let callback:((wallet:string,lease:never)=>Promise<unknown>)|undefined
	internal.clCluster = {run:(_key,run) => {callback=run;return Promise.resolve()}}
	let sends = 0
	;(internal.txm as unknown as {send(request:SendRequest):Promise<unknown>}).send = async () => {
		sends++
		throw new SignerError(ErrorCode.UPSTREAM,'unstructured pool observation',{clFailureKind:'O1',clFailureStage:'redeem-role-read',wallet})
	}
	await svc.acceptClWithdraw(CLIENT,{keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:withdraw.data,value:'0',idempotencyKey:withdraw.paymentKey,
		clWithdrawRows:[withdraw.row],admissionVersion:CL_WITHDRAW_VERSION} as never,{} as unknown as VerifiedClRequest,passWork)
	assert.ok(callback)
	await assert.rejects(callback!(wallet,{id:'unmarked-read-kind',occupy:noop} as never))
	assert.equal(sends,1,'a kind without the required last-failure marker is not escalated into a refusal')
	const proof = withdrawProof(svc,CLIENT,{paymentKey:withdraw.paymentKey},true) as {lastFailure?:unknown;refusal?:unknown}
	assert.equal('lastFailure' in proof,false)
	assert.equal('refusal' in proof,false)
})

test('P3: bounded RPC admin-read failure reports O1 while a usable partial pool still sends', async (t) => {
	const {svc,password} = await serviceFixture(t)
	const internal = svc as unknown as ServiceInternals
	useOpenTestClScope(internal.txm)
	const provider = internal.txm.provider(CHAIN) as unknown as { send(method:string,params:unknown[]):Promise<unknown> }
	const roles = new Interface(['function redeemAdmins(address) view returns (bool)','function admins(address) view returns (bool)'])
	let adminReadSucceeds = false
	provider.send = async (method,params) => {
		if (method === 'eth_chainId') return `0x${CHAIN.toString(16)}`
		if (method === 'eth_getBalance') return '0x100'
		if (method === 'eth_call') {
			const data = String((params[0] as {data:string}).data)
			if (data.slice(0,10) === roles.getFunction('redeemAdmins')!.selector) return `0x${'0'.repeat(63)}1`
			return adminReadSucceeds ? `0x${'0'.repeat(63)}1` : '0x' // real admins(address) RPC response fails canonical-boolean decoding
		}
		throw new Error(`unexpected RPC method ${method}`)
	}
	await svc.unlock(password)
	const wallet = [...internal.registrySet()].find((address) => internal.keyring.info(address)?.array === ARRAY)!
	internal.clPolicyShape = () => ({guarded:true,batch:true})
	internal.clPool.matches = () => true
	internal.policy.checkCall = () => ({maxGas:'100000',method:'cl.withdrawNativeBatch',args:[],grant:{maxInflightPerKey:1}})
	internal.openClStop = () => ({recheck:async () => undefined,close:noop})
	const cluster = new WalletCluster({completion:async () => undefined,priceBackoffMs:0,random:() => 0})
	internal.clCluster = cluster as unknown as ServiceInternals['clCluster']
	for (let i=0;i<30 && (internal.clPool.hasInFlightAdminRead() || !internal.clPool.walletFactDiagnostics().some((row) => row.failures.includes('admin-role-read')));i++) await new Promise((resolve) => setImmediate(resolve))
	const sends:string[] = []
	;(internal.txm as unknown as {send(request:SendRequest):Promise<unknown>}).send = async (request) => { sends.push(request.idempotencyKey!); return {} }
	const blocked = makeWithdraw()
	const started = performance.now()
	await svc.acceptClWithdraw(CLIENT,{keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:blocked.data,value:'0',idempotencyKey:blocked.paymentKey,
		clWithdrawRows:[blocked.row],admissionVersion:CL_WITHDRAW_VERSION} as never,{} as unknown as VerifiedClRequest,passWork)
	assert.ok(performance.now() - started <= 5_000,'bounded admin read failures resolve the queued O1 outcome within the five-second per-read deadline')
	assert.deepEqual(cluster.pendingKeys(),[blocked.paymentKey],'the request is already accepted but cannot yet lease a wallet')
	for (let i=0;i<20 && internal.clWithdrawQueued.has(CLIENT+'\n'+blocked.paymentKey);i++) await new Promise((resolve) => setImmediate(resolve))
	assert.deepEqual(cluster.pendingKeys(),[],'the actual required role-read failure removes only the never-leased request from the FIFO')
	assert.equal(sends.length,0,'no wallet lease or send callback occurred before the O1 proof')
	const failed = withdrawProof(svc,CLIENT,{paymentKey:blocked.paymentKey},true) as {status:string;lastFailure?:{reason:string;hash?:string};refusal?:unknown}
	assert.equal(failed.status,'UNKNOWN')
	assert.equal(failed.lastFailure?.reason,'CL required wallet admin-role-read failed')
	assert.equal('hash' in (failed.lastFailure ?? {}),false)
	assert.equal(failed.refusal,undefined,'the read failure is O1, not an ordinary refusal')

	adminReadSucceeds = true
	const partial = makeWithdraw(Wallet.createRandom().address,2)
	internal.clPool.assessWithdrawWallets = async () => ({wallets:[wallet],complete:false,readFailures:[{wallet:Wallet.createRandom().address,stage:'admin-role-read'}]})
	cluster.addWallet(wallet)
	await svc.acceptClWithdraw(CLIENT,{keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:partial.data,value:'0',idempotencyKey:partial.paymentKey,
		clWithdrawRows:[partial.row],admissionVersion:CL_WITHDRAW_VERSION} as never,{} as unknown as VerifiedClRequest,passWork)
	for (let i=0;i<20 && !sends.includes(partial.paymentKey);i++) await new Promise((resolve) => setImmediate(resolve))
	assert.deepEqual(sends,[partial.paymentKey],'a usable wallet is sent even when another candidate read failed')
	assert.equal('lastFailure' in (withdrawProof(svc,CLIENT,{paymentKey:partial.paymentKey},true) as object),false,
		'a partial candidate read does not become O1 when a usable wallet sends')
})

test('P1: an eligible wallet leases immediately while an unknown wallet stays excluded', async (t) => {
	const {svc,password} = await serviceFixture(t)
	await svc.unlock(password)
	const internal = svc as unknown as ServiceInternals
	useOpenTestClScope(internal.txm)
	const [eligible,unknown] = internal.activeAddresses(ARRAY)
	assert.ok(eligible && unknown)
	internal.clPolicyShape = () => ({guarded:true,batch:true})
	internal.clPool.matches = () => true
	internal.clPool.withdrawWalletAssessment = () => ({wallets:[eligible],complete:true})
	internal.clPool.assessWithdrawWallets = async () => ({wallets:[eligible],complete:true})
	internal.policy.checkCall = () => ({maxGas:'100000',method:'cl.withdrawNativeBatch',args:[],grant:{maxInflightPerKey:1}})
	internal.openClStop = () => ({recheck:async () => undefined,close:noop})
	let accepts:((wallet:string)=>boolean)|undefined
	internal.clCluster = {run:(_key:string,_run:(wallet:string,lease:never)=>Promise<unknown>,predicate?:(wallet:string)=>boolean) => { accepts=predicate; return new Promise(() => undefined) },wake:noop} as unknown as ServiceInternals['clCluster']
	const withdraw = makeWithdraw()
	const started = performance.now()
	await svc.acceptClWithdraw(CLIENT,{keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:withdraw.data,value:'0',idempotencyKey:withdraw.paymentKey,
		clWithdrawRows:[withdraw.row],admissionVersion:CL_WITHDRAW_VERSION} as never,{} as unknown as VerifiedClRequest,passWork)
	assert.ok(performance.now() - started < 1_000,'known eligible capacity does not wait for unknown pool facts')
	assert.equal(accepts?.(eligible),true)
	assert.equal(accepts?.(unknown),false,'an unknown wallet cannot be leased')
})

test('P2: one successful on-demand admin read sends while another read remains hung', async (t) => {
	const {svc,password} = await serviceFixture(t)
	useOpenTestClScope((svc as unknown as ServiceInternals).txm)
	await svc.unlock(password)
	const internal = svc as unknown as ServiceInternals
	for (let i=0;i<30 && internal.clPool.hasInFlightAdminRead();i++) await new Promise((resolve) => setImmediate(resolve))
	const [first,second] = internal.clPool.activeAddresses()
	assert.ok(first && second)
	internal.clPool.clearQualificationCache()
	const provider = internal.txm.provider(CHAIN) as unknown as { send(method:string,params:unknown[]):Promise<unknown> }
	const roles = new Interface(['function admins(address) view returns (bool)'])
	provider.send = async (method,params) => {
		if (method === 'eth_chainId') return `0x${CHAIN.toString(16)}`
		if (method === 'eth_call') {
			const decoded = roles.parseTransaction({data:String((params[0] as {data:string}).data)})!
			return String(decoded.args[0]).toLowerCase() === first.toLowerCase() ? `0x${'0'.repeat(63)}1` : new Promise(() => undefined)
		}
		throw new Error(`unexpected RPC method ${method}`)
	}
	internal.clPolicyShape = () => ({guarded:true,batch:true})
	internal.clPool.matches = () => true
	internal.policy.checkCall = () => ({maxGas:'100000',method:'cl.withdrawNativeBatch',args:[],grant:{maxInflightPerKey:1}})
	internal.openClStop = () => ({recheck:async () => undefined,close:noop})
	const cluster = new WalletCluster({completion:async () => undefined,priceBackoffMs:0,random:() => 0})
	internal.clCluster = cluster as unknown as ServiceInternals['clCluster']
	internal.admitClusterWallet = async (_pool,_cluster,wallet) => { internal.clPool.noteBalance(wallet,100n); cluster.addWallet(wallet) }
	const sent:string[] = []
	;(internal.txm as unknown as {send(request:SendRequest):Promise<unknown>}).send = async (request) => { sent.push(request.idempotencyKey!); return {} }
	const withdraw = makeWithdraw()
	await svc.acceptClWithdraw(CLIENT,{keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:withdraw.data,value:'0',idempotencyKey:withdraw.paymentKey,
		clWithdrawRows:[withdraw.row],admissionVersion:CL_WITHDRAW_VERSION} as never,{} as unknown as VerifiedClRequest,passWork)
	for (let i=0;i<30 && !sent.includes(withdraw.paymentKey);i++) await new Promise((resolve) => setImmediate(resolve))
	assert.deepEqual(sent,[withdraw.paymentKey],'the first successful read admits and sends without waiting for the hung wallet')
	assert.equal(internal.clPool.hasInFlightAdminRead(),true,'the second physical read remains tracked after the send')
})

test('P4: same-key queued replay counts once and failQueued releases exactly one pending slot', async (t) => {
	const {svc,password} = await serviceFixture(t)
	const internal = svc as unknown as ServiceInternals
	useOpenTestClScope(internal.txm)
	await svc.unlock(password)
	for (let i=0;i<30 && internal.clPool.hasInFlightAdminRead();i++) await new Promise((resolve) => setImmediate(resolve))
	internal.clPool.clearQualificationCache()
	const provider = internal.txm.provider(CHAIN) as unknown as { send(method:string,params:unknown[]):Promise<unknown> }
	provider.send = async (method) => {
		if (method === 'eth_chainId') return `0x${CHAIN.toString(16)}`
		if (method === 'eth_call') return new Promise(() => undefined)
		throw new Error(`unexpected RPC method ${method}`)
	}
	internal.clPolicyShape = () => ({guarded:true,batch:true})
	internal.clPool.matches = () => true
	internal.policy.checkCall = () => ({maxGas:'100000',method:'cl.withdrawNativeBatch',args:[],grant:{maxInflightPerKey:1}})
	internal.openClStop = () => ({recheck:async () => undefined,close:noop})
	const cluster = new WalletCluster({completion:async () => undefined,priceBackoffMs:0,random:() => 0})
	internal.clCluster = cluster as unknown as ServiceInternals['clCluster']
	const withdraw = makeWithdraw()
	const request = {keyArray:ARRAY,chainId:CHAIN,to:CL_WITHDRAW_TARGET,data:withdraw.data,value:'0',idempotencyKey:withdraw.paymentKey,
		clWithdrawRows:[withdraw.row],admissionVersion:CL_WITHDRAW_VERSION} as never
	const auth = {} as unknown as VerifiedClRequest
	await svc.acceptClWithdraw(CLIENT,request,auth,passWork)
	assert.equal(internal.clWithdrawPending,1)
	await svc.acceptClWithdraw(CLIENT,request,auth,passWork)
	assert.equal(internal.clWithdrawPending,1,'same-key replay did not increment the pending count')
	assert.equal(cluster.failQueued(withdraw.paymentKey,new SignerError(ErrorCode.UPSTREAM,'synthetic queue close')),true)
	for (let i=0;i<30 && Number((internal as unknown as {clWithdrawPending:number}).clWithdrawPending) !== 0;i++) await new Promise((resolve) => setImmediate(resolve))
	assert.equal(Number((internal as unknown as {clWithdrawPending:number}).clWithdrawPending),0,'failQueued decremented the one pending slot')
})

test('乙-纯 compatibility: pool and local service readiness preserve legacy key sets when facts are known', async (t) => {
	const {svc,password} = await serviceFixture(t)
	await svc.unlock(password)
	const internal = svc as unknown as ServiceInternals & {clPool:ServiceInternals['clPool'] & {readiness():unknown;walletFactDiagnostics():{unknown:string[]}[]}}
	const pool = internal.clPool.readiness() as {wallets:{address:string;balance:string;roles:{admin:boolean;redeemAdmin:boolean}}[]}
	const service = svc.clReadinessStatus() as {wallets:{address:string;balance:string;roles:{admin:boolean;redeemAdmin:boolean}}[];[key:string]:unknown}
	assert.ok(internal.clPool.walletFactDiagnostics().every((row) => row.unknown.length === 0),'fixture read events establish all facts')
	for (const row of pool.wallets) assert.deepEqual(Object.keys(row).sort(),['address','balance','roles'])
	for (const row of service.wallets) assert.deepEqual(Object.keys(row).sort(),['address','balance','roles'])
	assert.deepEqual(Object.keys(service).sort(),['cluster','epoch','expansion','fullyReady','reasons','wallets','withdrawMaxItems','withdrawReady'])
	assert.equal(Object.hasOwn(service,'replenish'),false)
})

test('a leased request that meets STOP before send waits at the FIFO head without failure or shrink proof', async (t) => {
	const {svc,password} = await serviceFixture(t)
	await svc.unlock(password)
	const internal = svc as unknown as ServiceInternals
	useOpenTestClScope(internal.txm)
	const wallet = [...internal.registrySet()].find((address) => internal.keyring.info(address)?.array === ARRAY)!
	internal.clPolicyShape = () => ({guarded:true,batch:true})
	internal.clPool.matches = () => true
	internal.clPool.assessWithdrawWallets = async () => ({wallets:[wallet],complete:true})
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
	internal.clPool.assessWithdrawWallets = async () => ({wallets:[wallet],complete:true})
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
	provider.getFeeData = async () => new FeeData(2n, 2n, 1n)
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
	internal.clPool.assessWithdrawWallets = async () => ({wallets:[wallet],complete:true})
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
	provider.getFeeData = async () => new FeeData(2n, 2n, 1n)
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
	internal.clPool.assessWithdrawWallets = async () => ({ wallets:[wallet],complete:true })
	internal.clPool.withdrawWalletAssessment = () => ({ wallets:[wallet],complete:true,version:internal.clPool.qualificationVersion() })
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
	internal.clPool.assessWithdrawWallets = async () => ({ wallets:[wallet],complete:true })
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
	internal.clPool.assessWithdrawWallets = async () => ({wallets:[wallet],complete:true})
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
	internal.clPool.assessWithdrawWallets = () => new Promise((resolve) => {finishRead=resolve;readStarted()})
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
	internal.clPool.assessWithdrawWallets = async () => ({wallets:[wallet],complete:true})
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
	provider.getFeeData = async () => new FeeData(2n, 2n, 1n)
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
	internal.clPool.assessWithdrawWallets = async () => ({ wallets:[wallet],complete:true })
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
	internal.clPool.assessWithdrawWallets = async () => ({ wallets:[wallet],complete:true })
	internal.clPool.withdrawWalletAssessment = () => ({ wallets:[wallet],complete:true,version:internal.clPool.qualificationVersion() })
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
	const terminalWallet = randomWallet()
	const currentTerminal = withdrawRecord(terminalWallet, parent.paymentKey, '0x', { idempotencyKey: parent.paymentKey, status: 'cancelled',
		clReservation: { client: CLIENT, paymentKey: parent.paymentKey, fingerprint: parent.requestFingerprint } })
	const terminalCancel = signed(terminalWallet, Transaction.from({ chainId: CHAIN, nonce: currentTerminal.nonce, type: 2, to: terminalWallet.address,
		value: 0n, data: '0x', gasLimit: 21_000n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }))
	currentTerminal.cancel = { hash: terminalCancel.hash, raw: terminalCancel.raw, createdAt: new Date().toISOString(), lastSentAt: Date.now(),
		gasLimit: '21000', type: 2, maxFeePerGas: '5', maxPriorityFeePerGas: '1' }
	const terminalHash = currentTerminal.hash
	internal.clAdmission.noteCancelledHash({ client: CLIENT, paymentKey: parent.paymentKey }, terminalHash)
	internal.clAdmission.noteCancelledHash({ client: CLIENT, paymentKey: parent.paymentKey }, terminalHash)
	internal.clAdmission.jobStatus = (() => ({ status: 'HELD', rows: [
		{ eventKey: `0x${'01'.repeat(32)}`, status: 'HELD', txHash: terminalHash },
		{ eventKey: `0x${'02'.repeat(32)}`, status: 'HELD', txHash: terminalHash },
	] })) as typeof internal.clAdmission.jobStatus
	const unproven = svc.getClPaymentProof(CLIENT, parent, true) as { rows: { reason?: string }[] }
	assert.deepEqual(unproven.rows.map((row) => row.reason), [undefined, undefined], 'an old cached cancelled hash is not enough to invent a current row reason')
	;(internal.txm as unknown as ManagerInternals).save(currentTerminal)
	const wrongParentFingerprint = { ...currentTerminal, clReservation: { ...currentTerminal.clReservation!, fingerprint: HASH_B } }
	;(internal.txm as unknown as ManagerInternals).save(wrongParentFingerprint)
	const mismatchedProof = svc.getClPaymentProof(CLIENT, parent, true) as { rows: { reason?: string }[] }
	assert.deepEqual(mismatchedProof.rows.map((row) => row.reason), [undefined, undefined],
		'a discoverable signed terminal with the wrong parent fingerprint does not expose a reason')
	;(internal.txm as unknown as ManagerInternals).save(currentTerminal)
	const settlement = svc.getClPaymentProof(CLIENT, parent, true) as { failures: string[]; cancelledFailures: string[]; rows: { reason?: string }[] }
	assert.deepEqual(settlement.failures, [terminalHash])
	assert.deepEqual(settlement.cancelledFailures, [terminalHash])
	assert.ok(settlement.cancelledFailures.every((hash) => settlement.failures.includes(hash)))
	assert.deepEqual(settlement.rows.map((row) => row.reason), ['cancelled', 'cancelled'])
	for (let index = 0; index < 513; index++) {
		internal.clAdmission.noteCancelledHash({ client: CLIENT, paymentKey: `vdr-settle:0x${index.toString(16).padStart(64, '0')}` }, HASH_B)
	}
	const afterEviction = svc.getClPaymentProof(CLIENT, parent, true) as { failures: string[]; rows: { reason?: string }[] }
	assert.deepEqual(afterEviction.failures, [], 'the bounded report history can be evicted without authorizing stale counts')
	assert.deepEqual(afterEviction.rows.map((row) => row.reason), ['cancelled', 'cancelled'], 'current terminal journal evidence still supplies the correct reasons')
	internal.clAdmission.noteCancelledHash({ client: CLIENT, paymentKey: parent.paymentKey }, terminalHash)
	assert.equal('lastFailure' in settlement, false, 'a finalized cancellation is not a signer lastFailure')
	assert.equal('blockNumber' in (settlement as object), false)
	internal.clAdmission.noteFailure({ client: CLIENT, paymentKey: parent.paymentKey }, 'transient admission failure')
	// This shape-only case models explicitly imported legacy owner evidence; SQLite owner/hash binding is covered by the real signer matrix.
	internal.clAdmission.jobRowProjectionEvidence = () => ({source:'legacy',owner:{client:CLIENT,paymentKey:parent.paymentKey}})
	internal.clAdmission.jobStatus = (() => ({ status: 'SETTLED', rows: [
		{ eventKey: `0x${'01'.repeat(32)}`, status: 'PAID', txHash: terminalHash },
	] })) as typeof internal.clAdmission.jobStatus
	const settledProof = svc.getClPaymentProof(CLIENT, parent, true) as { failures: string[]; cancelledFailures: string[]; lastFailure?: unknown }
	assert.deepEqual(settledProof.failures, [terminalHash])
	assert.deepEqual(settledProof.cancelledFailures, [terminalHash], 'settled filtering retains the cancelled subset')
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
	const withdrawalWallet = randomWallet()
	const record = withdrawRecord(withdrawalWallet, withdraw.paymentKey, withdraw.data, { status: 'cancelled', budgetWei: '1' })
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
	assert.deepEqual(withdrawal.failures, [record.hash, HASH_B])
	assert.deepEqual(withdrawal.cancelledFailures, [record.hash, HASH_B])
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
	assert.deepEqual(signing.failures, [record.hash, HASH_B])
	assert.deepEqual(signing.cancelledFailures, [record.hash, HASH_B])
	internal.clWithdrawQueued.delete(`${CLIENT}\n${withdraw.paymentKey}`)
	assert.equal(/blockNumber|cancelHash/.test(JSON.stringify(withdrawal)), false)
	const oldWithdraw = svc.getClWithdraw(CLIENT, { paymentKey: withdraw.paymentKey }, true) as Record<string, unknown>
	assert.deepEqual(Object.keys(oldWithdraw).sort(), ['admissionVersion', 'blockNumber', 'epoch', 'from', 'hash', 'nonce', 'paymentKey', 'status'])
	assert.equal('failures' in oldWithdraw, false)
	assert.equal('cancelledFailures' in oldWithdraw, false)
})

test('a legacy withdrawal terminal binds same-content retry to its trusted signed journal record', async (t) => {
	const f = managerFixture(t)
	const request = makeWithdraw()
	const fingerprint = clWithdrawFingerprint(ARRAY, CL_WITHDRAW_TARGET, request.data)
	const legacy = cancelledRecord(f.wallet, request.paymentKey, request.data)
	delete legacy.clPaymentFingerprint
	addRecord(f.txm, legacy)
	f.txm.setClAdmission(undefined, () => ({ recheck: async () => undefined, close: noop }), true)
	assert.equal((f.txm as unknown as { isCurrentClWithdrawTerminal(client: string, key: string, fingerprint: string, hash: string): boolean })
		.isCurrentClWithdrawTerminal(CLIENT, request.paymentKey, fingerprint, legacy.hash), true,
		'the legacy content binding is reconstructed from the validated signed transaction, not request claims')
	const result = await f.txm.send({ client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: [f.wallet.address], to: CL_WITHDRAW_TARGET,
		data: request.data, value: 0n, gasLimit: 200_000n, maxGas: 200_000n, idempotencyKey: request.paymentKey,
		clPaymentFingerprint: fingerprint, maxInflightPerKey: 1, method: 'cl.withdrawNativeBatch', skipSimulation: true })
	assert.equal(result.status, 'sent')
	assert.equal(f.signatures(), 1, 'the accepted same-content legacy retry signs exactly once')
	assert.equal(f.broadcasts.length, 1)
})

test('the current CL terminal credential binds parent, child, signed payment and signed cancellation', async (t) => {
	const f = managerFixture(t)
	const data = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [HASH_A], [f.wallet.address]])
	const parent = `vdr-settle:${keccak256(data)}`
	const child = `child:${randomBytes(16).toString('hex')}`
	const fingerprint = `0x${'72'.repeat(32)}`
	const reservation = { client: CLIENT, paymentKey: parent, fingerprint, childId: child }
	const rec = withdrawRecord(f.wallet, child, data, { status: 'cancelled', clReservation: reservation, clHandoffComplete: true })
	const cancel = signed(f.wallet, Transaction.from({ chainId: CHAIN, nonce: rec.nonce, type: 2, to: f.wallet.address,
		value: 0n, data: '0x', gasLimit: 21_000n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }))
	rec.cancel = { hash: cancel.hash, raw: cancel.raw, createdAt: new Date().toISOString(), lastSentAt: Date.now(),
		gasLimit: '21000', type: 2, maxFeePerGas: '5', maxPriorityFeePerGas: '1' }
	addRecord(f.txm, rec)
	const terminal = f.txm as unknown as { isCurrentClTerminal(client: string, key: string, fingerprint: string, child: string | undefined, hash: string,
		statuses: readonly ('cancelled' | 'reverted')[]): boolean }
	assert.equal(terminal.isCurrentClTerminal(CLIENT, parent, fingerprint, child, rec.hash, ['cancelled']), true)
	assert.equal(terminal.isCurrentClTerminal(CLIENT, parent, fingerprint, `child:${'00'.repeat(16)}`, rec.hash, ['cancelled']), false)
	const missingHashMember = { ...rec, hashes: [] }
	f.internals.save(missingHashMember)
	assert.equal(terminal.isCurrentClTerminal(CLIENT, parent, fingerprint, child, rec.hash, ['cancelled']), false,
		'the terminal hash must belong to the exact attempt history')
	f.internals.save(rec)
	assert.equal(terminal.isCurrentClTerminal(CLIENT, parent, HASH_B, child, rec.hash, ['cancelled']), false)
	const badPayment = { ...rec, hash: HASH_B, hashes: [HASH_B] }
	f.internals.save(badPayment)
	assert.equal(terminal.isCurrentClTerminal(CLIENT, parent, fingerprint, child, HASH_B, ['cancelled']), false, 'a record hash cannot diverge from its signed raw')
	f.internals.save(rec)
	const badCancel = { ...rec, cancel: { ...rec.cancel!, hash: HASH_B } }
	f.internals.save(badCancel)
	assert.equal(terminal.isCurrentClTerminal(CLIENT, parent, fingerprint, child, rec.hash, ['cancelled']), false, 'a cancellation hash cannot diverge from its signed raw')
	const retryRequest: SendRequest = { client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: [f.wallet.address], to: rec.to, data: rec.data,
		value: 0n, gasLimit: 200_000n, maxGas: 200_000n, idempotencyKey: child, maxInflightPerKey: 1,
		method: 'settleNodeRewardsGuarded', clReservation: reservation, clGasLimits: new Map([[f.wallet.address, 100_000n]]), skipSimulation: true }
	const withoutCredential = { ...rec, cancel: undefined, requestHash: requestFingerprint(retryRequest) }
	f.internals.save(withoutCredential)
	f.txm.setClAdmission({ isQueued: () => true, walletHasUncertainClaim: () => false, beginSigning: noop,
		recordSigned: noop, clearLastFailure: noop, childPayees: () => [] } as never, () => ({ recheck: async () => undefined, close: noop }), true)
	const signaturesBefore = f.signatures()
	await assert.rejects(f.txm.send(retryRequest), /CL request has unresolved or terminal previously signed history/)
	assert.equal(f.signatures(), signaturesBefore, 'the same send boundary does not re-sign a terminal lacking its exact cancellation credential')
})

test('the S6 locked send seam treats an unproved terminal as unknown and never grants a shrink or re-sign decision', async (t) => {
	const f = managerFixture(t)
	const data = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [HASH_A], [f.wallet.address]])
	const paymentKey = `vdr-settle:${keccak256(data)}`
	const childId = `child:${randomBytes(16).toString('hex')}`
	const fingerprint = `0x${'77'.repeat(32)}`
	const reservation = { client: CLIENT, paymentKey, fingerprint, childId }
	addRecord(f.txm, withdrawRecord(f.wallet, childId, data, { status: 'cancelled', clReservation: reservation, clHandoffComplete: true }))
	const decision = await f.txm.withClSendGate(CLIENT, paymentKey, fingerprint, childId, async (snapshot, sendLocked) => {
		await assert.rejects(sendLocked({ client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: [f.wallet.address],
			to: CL_WITHDRAW_TARGET, data, value: 0n, gasLimit: 200_000n, maxInflightPerKey: 1,
			idempotencyKey: `${childId}:wrong` }), /S6 locked send request does not match its payment-key gate/)
		return snapshot
	})
	assert.equal(decision.paymentObligation, 'unknown', 'an unproved terminal cannot be treated as a closed payment obligation')
	assert.equal(decision.canResign, false, 'a missing terminal cancellation credential never opens the signing gate')

	const siblingManager = managerFixture(t)
	const siblingId = `child:${randomBytes(16).toString('hex')}`
	const siblingReservation = { client: CLIENT, paymentKey, fingerprint, childId: siblingId }
	addRecord(siblingManager.txm, withdrawRecord(siblingManager.wallet, siblingId, data, {
		status: 'sent', clReservation: siblingReservation,
	}))
	const siblingDecision = await siblingManager.txm.withClSendGate(CLIENT, paymentKey, fingerprint, childId, async (snapshot) => snapshot)
	assert.equal(siblingDecision.paymentObligation, 'pending', 'settlement obligations are queried by childId and aggregated at the parent paymentKey')

	const siblingBadManager = managerFixture(t)
	const badSiblingId = `child:${randomBytes(16).toString('hex')}`
	const badSiblingReservation = { client: CLIENT, paymentKey, fingerprint, childId: badSiblingId }
	addRecord(siblingBadManager.txm, withdrawRecord(siblingBadManager.wallet, badSiblingId, data, {
		status: 'cancelled', clReservation: badSiblingReservation, clHandoffComplete: true,
	}))
	const siblingUnknown = await siblingBadManager.txm.withClSendGate(CLIENT, paymentKey, fingerprint, childId, async (snapshot) => snapshot)
	assert.equal(siblingUnknown.record, undefined, 'the target child itself has no transaction record')
	assert.equal(siblingUnknown.paymentObligation, 'unknown', 'an unproved sibling terminal cannot be ignored when the target is absent')
	assert.equal(siblingUnknown.canResign, false)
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
	const originalWallet = randomWallet()
	const original = originalWallet.address
	const alternate = Wallet.createRandom().address
	const job = guardedJob(original, `0x${randomBytes(32).toString('hex')}`)
	internal.clAdmission.isQueued = (() => true) as typeof internal.clAdmission.isQueued
	internal.openClStop = () => ({ recheck: async () => undefined, close: noop })
	internal.policy.checkCall = () => ({ maxGas: '200000', method: 'settleNodeRewardsGuarded', args: [], grant: { maxInflightPerKey: 1 } })
	internal.clPool.assessWallets = async () => ({ wallets: [original, alternate], complete: true })
	const mockedTerminal = cancelledRecord(originalWallet, job.childId, job.call.data,
		{ client: job.client, paymentKey: job.paymentKey, fingerprint: job.fingerprint, childId: job.childId })
	;(internal.txm as unknown as { getTrustedTransaction(client: string, key: string): unknown }).getTrustedTransaction = () => mockedTerminal
	;(internal.txm as unknown as { estimateClGas(request: SendRequest, wallets: readonly string[]): Promise<{ limits: ReadonlyMap<string, bigint>; allOverCap: boolean; complete: boolean }> }).estimateClGas = async (_request, wallets) => ({
		limits: new Map(wallets.map((wallet) => [wallet, 100_000n])), allOverCap: false, complete: true,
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
		'incomplete role assessment cannot prove that reusing the cancelled wallet is necessary')
	internal.clPool.assessWallets = async () => ({ wallets: [original], complete: true })
	;(internal.txm as unknown as { estimateClGas(request: SendRequest, wallets: readonly string[]): Promise<{ limits: ReadonlyMap<string, bigint>; allOverCap: boolean; complete: boolean }> }).estimateClGas = async (_request, wallets) => ({
		limits: new Map(wallets.map((wallet) => [wallet, 100_000n])), allOverCap: false, complete: false,
	})
	await assert.rejects(internal.runClChild(job, passWork), /awaits an eligible signing wallet/)
	assert.equal(alerts.filter((entry) => entry.includes('no other eligible CL wallet')).length, reuseAlerts,
		'incomplete gas estimate cannot prove that the cancelled wallet is the only alternative')

	mockedTerminal.status = 'reverted'
	internal.clPool.assessWallets = async () => ({ wallets: [original, alternate], complete: true })
	;(internal.txm as unknown as { estimateClGas(request: SendRequest, wallets: readonly string[]): Promise<{ limits: ReadonlyMap<string, bigint>; allOverCap: boolean; complete: boolean }> }).estimateClGas = async (_request, wallets) => ({
		limits: new Map(wallets.map((wallet) => [wallet, 100_000n])), allOverCap: false, complete: true,
	})
	const reverted = await internal.runClChild(job, passWork)
	assert.deepEqual([...reverted!.limits.keys()], [original, alternate], 'a reverted payment does not exclude the original wallet')

	const retry = managerFixture(t)
	const retryData = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [HASH_A], [retry.wallet.address]])
	const retryKey = `vdr-settle:${keccak256(retryData)}`
	const reservation = { client: CLIENT, paymentKey: retryKey, fingerprint: HASH_B, childId: retryKey }
	const terminal = cancelledRecord(retry.wallet, retryKey, retryData, reservation)
	terminal.requestHash = requestFingerprint({ array: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data: retryData, value: 0n, gasLimit: 200_000n })
	addRecord(retry.txm, terminal)
	retry.txm.provider(CHAIN).getTransactionCount = async () => terminal.nonce + 1
	retry.txm.setClAdmission({ isQueued: () => true, walletHasUncertainClaim: () => false, beginSigning: noop, recordSigned: noop, clearLastFailure: noop,
		childPayees: () => [{ eventKey:HASH_A },{ eventKey:HASH_B }],gasLimitRefusalIntentOutcome: () => 'not-committed' } as never,
		() => ({ recheck: async () => undefined, close: noop }), true)
	const retryRequest: SendRequest = {
		client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: [retry.wallet.address], to: CL_WITHDRAW_TARGET, data: retryData, value: 0n,
		gasLimit: 200_000n, maxGas: 200_000n, idempotencyKey: retryKey, maxInflightPerKey: 1, method: 'settleNodeRewardsGuarded',
		clReservation: reservation, clGasLimits: new Map([[retry.wallet.address, 200_000n]]), skipSimulation: true,
	}
	const beforeRetryBroadcasts = retry.broadcasts.length
	const retryResult = await retry.txm.send(retryRequest)
	assert.equal(retryResult.status, 'sent', 'a queued child may retry the same signed content after its terminal cancellation')
	assert.equal(retry.broadcasts.length, beforeRetryBroadcasts + 1, 'the same business key produces one valid retry payment')
	assert.ok(Transaction.from(retry.broadcasts[beforeRetryBroadcasts]!).nonce > terminal.nonce, 'the retry never reuses the cancelled payment nonce')

	const blocked = managerFixture(t)
	const blockedData = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [HASH_A], [blocked.wallet.address]])
	const blockedKey = `vdr-settle:${keccak256(blockedData)}`
	const blockedReservation = { ...reservation, paymentKey: blockedKey, childId: blockedKey }
	const blockedTerminal = cancelledRecord(blocked.wallet, blockedKey, blockedData, blockedReservation)
	blockedTerminal.requestHash = requestFingerprint({ array: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data: blockedData, value: 0n, gasLimit: 200_000n })
	addRecord(blocked.txm, blockedTerminal)
	blocked.txm.setClAdmission({ isQueued: () => false } as never, () => ({ recheck: async () => undefined, close: noop }), true)
	await assert.rejects(blocked.txm.send({ ...retryRequest, candidates: [blocked.wallet.address], to: CL_WITHDRAW_TARGET, data: blockedData,
		idempotencyKey: blockedKey, clReservation: blockedReservation, clGasLimits: new Map([[blocked.wallet.address, 200_000n]]) }),
	/CL request has unresolved or terminal previously signed history/)
	assert.equal(blocked.signatures(), 0, 'a cancelled child not durably queued cannot pass the re-sign gate')

	const mismatch = managerFixture(t)
	const mismatchData = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [HASH_B], [mismatch.wallet.address]])
	const mismatchKey = `vdr-settle:${keccak256(mismatchData)}`
	const mismatchReservation = { ...reservation, paymentKey: mismatchKey, childId: mismatchKey }
	const mismatchTerminal = cancelledRecord(mismatch.wallet, mismatchKey, mismatchData, mismatchReservation)
	mismatchTerminal.requestHash = requestFingerprint({ array: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data: mismatchData, value: 0n, gasLimit: 200_000n })
	addRecord(mismatch.txm, mismatchTerminal)
	mismatch.txm.setClAdmission({ isQueued: () => true, walletHasUncertainClaim: () => false, beginSigning: noop, recordSigned: noop, clearLastFailure: noop, childPayees: () => [] } as never,
		() => ({ recheck: async () => undefined, close: noop }), true)
	await assert.rejects(mismatch.txm.send({ ...retryRequest, candidates: [mismatch.wallet.address], data: retryData,
		idempotencyKey: mismatchKey, clReservation: mismatchReservation, clGasLimits: new Map([[mismatch.wallet.address, 200_000n]]) }),
	/CL request has unresolved or terminal previously signed history/)
	assert.equal(mismatch.signatures(), 0, 'queued terminal history cannot authorize different content under the same key')
})

test('a newly eligible settlement wallet is rechecked before the cancelled wallet signs', async (t) => {
	const { svc } = await serviceFixture(t)
	const internal = svc as unknown as ServiceInternals
	const originalWallet = randomWallet()
	const original = originalWallet.address
	const alternate = Wallet.createRandom().address
	const job = guardedJob(original, `child:${randomBytes(32).toString('hex')}`)
	internal.openClStop = () => ({ recheck: async () => undefined, close: noop })
	internal.policy.checkCall = () => ({ maxGas: '200000', method: 'settleNodeRewardsGuarded', args: [], grant: { maxInflightPerKey: 1 } })
	internal.clAdmission.isQueued = () => true
	const mockedTerminal = cancelledRecord(originalWallet, job.childId, job.call.data,
		{ client: job.client, paymentKey: job.paymentKey, fingerprint: job.fingerprint, childId: job.childId })
	;(internal.txm as unknown as { getTrustedTransaction(client: string, key: string): unknown }).getTrustedTransaction = () => mockedTerminal
	let available = [original]
	let estimates = new Map<string, bigint>([[original, 100_000n]])
	internal.clPool.assessWallets = async () => ({ wallets: [...available], complete: true })
	;(internal.txm as unknown as { estimateClGas(request: SendRequest, wallets: readonly string[]): Promise<{ limits: ReadonlyMap<string, bigint>; allOverCap: boolean; complete: boolean }> }).estimateClGas = async () => ({
		limits: new Map(estimates), allOverCap: false, complete: true,
	})
	const plan = await internal.runClChild(job, passWork)
	assert.deepEqual([...plan!.limits.keys()], [original], 'the original wallet is leased only while it is the sole complete choice')
	available = [original, alternate]
	estimates = new Map([[original, 100_000n], [alternate, 100_000n]])
	let sent = 0
	internal.clCluster = { run: async (_key, run, accepts = () => true) => {
		assert.equal(accepts(original), true, 'the leased plan was valid when selected')
		return run(original, { occupy: noop } as never)
	} }
	;(internal.txm as unknown as { send(request: SendRequest): Promise<unknown> }).send = async (request) => {
		await request.clRetryGuard?.(original)
		sent++
		return {}
	}
	await assert.rejects(internal.sendClChild(job, plan!), /plan changed before signing/)
	assert.equal(sent, 0, 'the newly available alternate is observed immediately before signing')
})

test('withdraw retries exclude the cancelled wallet and alert before reusing it as the only eligible wallet', async (t) => {
	const alerts: string[] = []
	const { svc } = await serviceFixture(t, (_level, code, message) => alerts.push(`${code}:${message}`))
	const internal = svc as unknown as ServiceInternals
	internal.state = 'unlocked'
	let adminReassessments = 0
	let wakeups = 0
	internal.ensureClWithdrawAdminFacts = () => { adminReassessments++ }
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
	internal.clCluster = { run: (_key, run, accepts = () => true) => { runCallbacks.push(run); acceptedPredicates.push(accepts); return Promise.resolve() }, wake: () => { wakeups++ } }
	internal.clPool.assessWithdrawWallets = async () => ({ wallets: [original.address, alternate], complete: true })
	internal.clPool.withdrawWalletAssessment = () => ({ wallets: [original.address, alternate], complete: true })
	const first = makeWithdraw()
	const firstRec = cancelledRecord(original, first.paymentKey, first.data, undefined, clWithdrawFingerprint(ARRAY, CL_WITHDRAW_TARGET, first.data))
	;(internal.txm as unknown as ManagerInternals).save(firstRec)
	;(internal.txm as unknown as { noteClWithdrawFailure(record: TxRecord, hash: string, cancelled: boolean): void }).noteClWithdrawFailure(firstRec, firstRec.hash, true)
	await svc.acceptClWithdraw(CLIENT, { keyArray: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data: first.data, value: '0', idempotencyKey: first.paymentKey,
		clWithdrawRows: [first.row], admissionVersion: CL_WITHDRAW_VERSION } as never, {} as unknown as VerifiedClRequest, passWork)
	const beforeDuplicateReassessments = adminReassessments
	await svc.acceptClWithdraw(CLIENT, { keyArray: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data: first.data, value: '0', idempotencyKey: first.paymentKey,
		clWithdrawRows: [first.row], admissionVersion: CL_WITHDRAW_VERSION } as never, {} as unknown as VerifiedClRequest, passWork)
	assert.ok(adminReassessments > beforeDuplicateReassessments, 'same-key resubmission triggers a deduplicated eligibility reassessment')
	assert.ok(wakeups > 0, 'a retry/readiness event wakes the FIFO cluster')
	assert.equal(acceptedPredicates[0]!(original.address), false)
	assert.equal(acceptedPredicates[0]!(alternate), true)
	await runCallbacks[0]!(alternate, { occupy: noop } as never)
	assert.equal(sentRequests[0]!.dailyBudgetWei, 700_000n, 'the withdrawal signer request carries the configured daily budget into replacement accounting')
	assert.ok(sentRequests[0]!.clRetryGuard, 'a cancelled withdrawal carries a pre-sign eligibility recheck')
	await sentRequests[0]!.clRetryGuard!(alternate)
	await assert.rejects(sentRequests[0]!.clRetryGuard!(original.address), /CL withdrawal retry wallet is no longer eligible/)

	const onlyOriginal = makeWithdraw(Wallet.createRandom().address, 2)
	const secondRec = cancelledRecord(original, onlyOriginal.paymentKey, onlyOriginal.data, undefined, clWithdrawFingerprint(ARRAY, CL_WITHDRAW_TARGET, onlyOriginal.data))
	;(internal.txm as unknown as ManagerInternals).save(secondRec)
	;(internal.txm as unknown as { noteClWithdrawFailure(record: TxRecord, hash: string, cancelled: boolean): void }).noteClWithdrawFailure(secondRec, secondRec.hash, true)
	internal.clPool.assessWithdrawWallets = async () => ({ wallets: [original.address], complete: true })
	internal.clPool.withdrawWalletAssessment = () => ({ wallets: [original.address], complete: true })
	await svc.acceptClWithdraw(CLIENT, { keyArray: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data: onlyOriginal.data, value: '0', idempotencyKey: onlyOriginal.paymentKey,
		clWithdrawRows: [onlyOriginal.row], admissionVersion: CL_WITHDRAW_VERSION } as never, {} as unknown as VerifiedClRequest, passWork)
	assert.equal(acceptedPredicates[1]!(original.address), true)
	await runCallbacks[1]!(original.address, { occupy: noop } as never)
	await sentRequests[1]!.clRetryGuard!(original.address)
	internal.clPool.withdrawWalletAssessment = () => ({ wallets: [original.address, alternate], complete: true })
	await assert.rejects(sentRequests[1]!.clRetryGuard!(original.address), /CL withdrawal retry wallet is no longer eligible/)
	assert.ok(alerts.some((entry) => entry.includes('no other eligible CL wallet')))
	const reuseAlerts = alerts.filter((entry) => entry.includes('no other eligible CL wallet')).length
	const uncertain = makeWithdraw(Wallet.createRandom().address, 3)
	const uncertainRec = cancelledRecord(original, uncertain.paymentKey, uncertain.data, undefined, clWithdrawFingerprint(ARRAY, CL_WITHDRAW_TARGET, uncertain.data))
	;(internal.txm as unknown as ManagerInternals).save(uncertainRec)
	;(internal.txm as unknown as { noteClWithdrawFailure(record: TxRecord, hash: string, cancelled: boolean): void }).noteClWithdrawFailure(uncertainRec, uncertainRec.hash, true)
	internal.clPool.assessWithdrawWallets = async () => ({ wallets: [original.address], complete: false })
	internal.clPool.withdrawWalletAssessment = () => ({ wallets: [original.address], complete: false })
	await svc.acceptClWithdraw(CLIENT, { keyArray: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data: uncertain.data, value: '0', idempotencyKey: uncertain.paymentKey,
		clWithdrawRows: [uncertain.row], admissionVersion: CL_WITHDRAW_VERSION } as never, {} as unknown as VerifiedClRequest, passWork)
	assert.equal(acceptedPredicates[2]!(original.address), false, 'an incomplete wallet assessment cannot trigger original-wallet reuse')
	assert.equal(alerts.filter((entry) => entry.includes('no other eligible CL wallet')).length, reuseAlerts)
	internal.clPool.withdrawWalletAssessment = () => ({ wallets: [original.address], complete: true })
	assert.equal(acceptedPredicates[2]!(original.address), true, 'the same queued FIFO predicate accepts the wallet after readiness facts become complete')

	internal.clPool.assessWithdrawWallets = async () => ({ wallets: [original.address, alternate], complete: true })
	internal.clPool.withdrawWalletAssessment = () => ({ wallets: [original.address, alternate], complete: true })
	const legacy = makeWithdraw(Wallet.createRandom().address, 5)
	const legacyWallet = randomWallet()
	const legacyRecord = cancelledRecord(legacyWallet, legacy.paymentKey, legacy.data)
	delete legacyRecord.clPaymentFingerprint
	;(internal.txm as unknown as ManagerInternals).save(legacyRecord)
	internal.clPool.assessWithdrawWallets = async () => ({ wallets: [legacyWallet.address, alternate], complete: true })
	internal.clPool.withdrawWalletAssessment = () => ({ wallets: [legacyWallet.address, alternate], complete: true })
	await svc.acceptClWithdraw(CLIENT, { keyArray: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data: legacy.data, value: '0', idempotencyKey: legacy.paymentKey,
		clWithdrawRows: [legacy.row], admissionVersion: CL_WITHDRAW_VERSION } as never, {} as unknown as VerifiedClRequest, passWork)
	assert.equal(acceptedPredicates[3]!(legacyWallet.address), false, 'a legacy terminal is accepted only after binding its own signed request and still excludes its wallet')
	assert.equal(acceptedPredicates[3]!(alternate), true, 'the same-content old-format retry is scheduled through the normal eligibility gate')
	assert.equal(internal.clWithdrawQueued.get(CLIENT + '\n' + legacy.paymentKey)?.fingerprint, clWithdrawFingerprint(ARRAY, CL_WITHDRAW_TARGET, legacy.data),
		'the accepted legacy retry remains bound to the freshly validated same-content fingerprint')

	const unproven = makeWithdraw(Wallet.createRandom().address, 4)
	const unprovenRecord = withdrawRecord(original, unproven.paymentKey, unproven.data, { status: 'cancelled', hashes: [],
		clPaymentFingerprint: clWithdrawFingerprint(ARRAY, CL_WITHDRAW_TARGET, unproven.data) })
	;(internal.txm as unknown as ManagerInternals).save(unprovenRecord)
	await assert.rejects(svc.acceptClWithdraw(CLIENT, { keyArray: ARRAY, chainId: CHAIN, to: CL_WITHDRAW_TARGET, data: unproven.data, value: '0', idempotencyKey: unproven.paymentKey,
		clWithdrawRows: [unproven.row], admissionVersion: CL_WITHDRAW_VERSION } as never, {} as unknown as VerifiedClRequest, passWork), (error: unknown) =>
		error instanceof SignerError && error.code === ErrorCode.UPSTREAM && !String(error.message).includes('key_conflict'))
})
