import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Interface, Transaction, Wallet } from 'ethers'
import { CL_CHAIN_ID, CL_WITHDRAW_BATCH_SIGNATURE, CL_WITHDRAW_TARGET } from '../src/clAdmission'
import { clWithdrawKey } from '../src/clWithdrawAdmission'
import { CL_SCOPE, type ScopeWork } from '../src/clScopeStop'
import { CL_PAYMENT_LINE, ClLineGate } from '../src/clLineGate'
import { ErrorCode, SignerError } from '../src/errors'
import { Keyring } from '../src/keyring'
import { TxManager, type SendRequest, type TxRecord } from '../src/txManager'

// Gate wiring at the send, broadcast, replace and recheck points (protocol 43, 47, 49). Each test holds the line through the public
// ClLineGate API, so the wiring is exercised, not the gate's own rules (those are in clLineGate.test.ts).
const CHAIN = CL_CHAIN_ID
const CLIENT = 'vdr-payout'
const ARRAY = CL_SCOPE.array
const BLOCK_HASH = `0x${'c3'.repeat(32)}`
const OTHER_HASH = `0x${'ee'.repeat(32)}`
const batch = new Interface([`function ${CL_WITHDRAW_BATCH_SIGNATURE}`])
const noop = () => undefined
const passWork = { effect: (_key: string, run: () => unknown) => run() } as unknown as ScopeWork

type ReceiptShape = {
	hash: string; from: string; to: string; status: number; blockNumber: number; blockHash: string
	gasUsed: bigint; gasPrice?: bigint; logs: unknown[]
}

type Internals = {
	records: Map<string, TxRecord>
	clSignedHere: Set<string>
	chains: Map<number, unknown>
	broadcastOnce(ctx: unknown, rec: TxRecord): Promise<string>
	broadcastClCancel(ctx: unknown, rec: TxRecord, work: ScopeWork): Promise<void>
	trackClCancellation(ctx: unknown, rec: TxRecord, work?: ScopeWork): Promise<void>
	finishClCancellation(rec: TxRecord, receipt: unknown): Promise<void>
	observeClOriginal(ctx: unknown, rec: TxRecord): Promise<{ kind: string; cause?: string }>
	recheckClSettlementFault(ctx: unknown, rec: TxRecord): Promise<string>
	recheckClWithdrawFault(ctx: unknown, rec: TxRecord): Promise<string>
	recoverStoppedClPayment(ctx: unknown, rec: TxRecord): Promise<boolean>
	openClS3Fault(rec: TxRecord): void
	tick(): Promise<void>
	trackAfterReceipt(ctx: unknown, rec: TxRecord, work?: ScopeWork): Promise<void>
}

function receipt(hash: string, from: string, to: string, overrides: Partial<ReceiptShape> = {}): ReceiptShape {
	return { hash, from, to, status: 1, blockNumber: 10, blockHash: BLOCK_HASH, gasUsed: 21_000n, gasPrice: 5n, logs: [], ...overrides }
}

function signed(wallet: Wallet, tx: Transaction): { raw: string; hash: string } {
	tx.signature = wallet.signingKey.sign(tx.unsignedHash)
	return { raw: tx.serialized, hash: tx.hash! }
}

function makeWithdraw(recipient = Wallet.createRandom().address) {
	const data = batch.encodeFunctionData('withdrawNativeBatch', [[recipient], [9n]])
	const paymentKey = clWithdrawKey(CHAIN, CL_WITHDRAW_TARGET, [{ blockNumber: 100, withdrawalIndex: 1, to: recipient, amountWei: 9n }])
	return { data, paymentKey }
}

/** A withdraw-batch record with a signed original. It is 61 seconds old, past the replay window, unless overridden. */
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

/** A withdrawal whose own cancellation (a zero-value self-transfer at the same nonce) is journaled. */
function cancelledRecord(wallet: Wallet, key: string, data: string): TxRecord {
	const record = withdrawRecord(wallet, key, data, { status: 'cancelled', clHandoffComplete: true })
	const cancel = signed(wallet, Transaction.from({ chainId: CHAIN, nonce: record.nonce, type: 2, to: wallet.address,
		data: '0x', value: 0n, gasLimit: 21_000n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }))
	record.cancel = { hash: cancel.hash, raw: cancel.raw, createdAt: new Date().toISOString(), lastSentAt: Date.now(),
		gasLimit: '21000', type: 2, maxFeePerGas: '5', maxPriorityFeePerGas: '1' }
	return record
}

function useOpenTestClScope(txm: TxManager): void {
	const internals = txm as unknown as { clStop?: { withWork<T>(route: unknown, dispatch: (work?: ScopeWork) => Promise<T>): Promise<T>; hasIntent(key: string): boolean } }
	internals.clStop = { withWork: async (_route, dispatch) => dispatch(passWork), hasIntent: () => false }
}

function managerFixture(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cl-line-gates-')))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const wallet = new Wallet(Wallet.createRandom().privateKey)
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
	const audit = { write: noop }
	const alerter = { send: noop }
	const chainConfig = { [CHAIN]: { rpcUrls: ['http://127.0.0.1:1'], resendAfterMs: 0, maxResends: 2, receiptPollMs: 1000 } }
	const receipts = new Map<string, ReceiptShape>()
	const transactions = new Map<string, unknown>()
	const broadcasts: string[] = []
	let finalized = 100
	let finalizedReads = 0
	const fallbackFence = { withWork: async (_scope: unknown, run: (work: ScopeWork) => unknown) => run(passWork) }
	const txm = new TxManager(chainConfig, keyring, audit as never, alerter as never, join(dir, 'journal'), 0, fallbackFence as never)
	txm.setClAdmission(undefined, () => ({ recheck: async () => undefined, close: noop }), true)
	txm.setClDailyBudgetResolver((record) => record.dailyBudgetWei === undefined ? null : BigInt(record.dailyBudgetWei))
	Object.assign(txm.provider(CHAIN), {
		getBalance: async () => 10n ** 30n,
		getFeeData: async () => ({ gasPrice: 4n, maxFeePerGas: 4n, maxPriorityFeePerGas: 1n }),
		getTransactionCount: async (_address: string, _tag: string) => 0,
		getTransactionReceipt: async (hash: string) => receipts.get(hash.toLowerCase()) ?? null,
		getTransaction: async (hash: string) => transactions.get(hash.toLowerCase()) ?? null,
		getBlock: async (tag: string | number) => {
			if (tag === 'finalized') { finalizedReads++; return { number: finalized, hash: BLOCK_HASH } }
			return { number: Number(tag), hash: BLOCK_HASH }
		},
		broadcastTransaction: async (raw: string) => {
			broadcasts.push(raw)
			return { hash: Transaction.from(raw).hash! }
		},
	})
	const gate = new ClLineGate()
	let reopened = 0
	txm.setClLineGate(gate, () => { reopened++ })
	return {
		txm, wallet, receipts, broadcasts, gate, reopenedCount: () => reopened,
		internals: txm as unknown as Internals,
		signatures: () => signatures,
		finalizedReads: () => finalizedReads,
		setFinalized: (block: number) => { finalized = block },
	}
}

function holdLine(gate: ClLineGate, recordId: string): void {
	gate.openCancelUnproven({ line: CL_PAYMENT_LINE, recordId, identity: `${recordId}:hold`, now: Date.now() })
}

function releaseLine(gate: ClLineGate, recordId: string): void {
	gate.releaseCancelUnproven({ line: CL_PAYMENT_LINE, recordId, identity: `${recordId}:hold`, evidence: 'original_final', terminalPersisted: true })
}

test('sign gate: a held line signs nothing, and the same request is sent once the line reopens', async (t) => {
	const f = managerFixture(t)
	const request = makeWithdraw()
	const send: SendRequest = {
		client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: [f.wallet.address], to: CL_WITHDRAW_TARGET,
		data: request.data, value: 0n, gasLimit: 200_000n, maxGas: 200_000n, idempotencyKey: request.paymentKey,
		maxInflightPerKey: 1, method: 'cl.withdrawNativeBatch', skipSimulation: true,
	}
	holdLine(f.gate, 'held-before-sign')
	await assert.rejects(f.txm.send(send), (error: unknown) => error instanceof SignerError && error.code === ErrorCode.NO_IDLE_KEY)
	assert.equal(f.signatures(), 0, 'a held line signs nothing')
	assert.equal(f.broadcasts.length, 0, 'a held line broadcasts nothing')
	assert.equal(f.txm.get({ idempotencyKey: request.paymentKey, client: CLIENT }), undefined, 'no record, nonce or intent is written')
	releaseLine(f.gate, 'held-before-sign')
	const sent = await f.txm.send(send)
	assert.equal(sent.status, 'sent')
	assert.equal(f.broadcasts.length, 1, 'the same request goes out once the line reopens')
})

test('broadcast gate: a held line broadcasts nothing from broadcastOnce', async (t) => {
	const f = managerFixture(t)
	const rec = withdrawRecord(f.wallet, 'k-broadcast-once', makeWithdraw().data)
	holdLine(f.gate, 'held-broadcast-once')
	assert.equal(await f.internals.broadcastOnce(f.internals.chains.get(CHAIN), rec), 'held')
	assert.equal(f.broadcasts.length, 0)
})

test('broadcast gate: a held line does not broadcast a journaled cancellation', async (t) => {
	const f = managerFixture(t)
	const rec = cancelledRecord(f.wallet, 'k-broadcast-cancel', makeWithdraw().data)
	holdLine(f.gate, 'held-broadcast-cancel')
	await f.internals.broadcastClCancel(f.internals.chains.get(CHAIN), rec, passWork)
	assert.equal(f.broadcasts.length, 0, 'the journaled cancellation stays unbroadcast while the line is held')
})

test('replay gate: a held line does not replay the original raw inside the 60-second window', async (t) => {
	const f = managerFixture(t)
	useOpenTestClScope(f.txm)
	const rec = withdrawRecord(f.wallet, 'k-replay', makeWithdraw().data, { createdAt: new Date().toISOString() })
	f.internals.records.set(rec.id, rec)
	holdLine(f.gate, 'held-replay')
	await f.internals.trackClCancellation(f.internals.chains.get(CHAIN), rec, passWork)
	assert.equal(f.broadcasts.length, 0, 'a held line replays nothing')
	assert.equal(f.signatures(), 0)
	releaseLine(f.gate, 'held-replay')
	await f.internals.trackClCancellation(f.internals.chains.get(CHAIN), rec, passWork)
	assert.equal(f.broadcasts.length, 1, 'the replay goes out once the line reopens')
})

test('replace gate: a held line signs no replacement for a record past its 60-second window', async (t) => {
	const f = managerFixture(t)
	useOpenTestClScope(f.txm)
	const rec = withdrawRecord(f.wallet, 'k-replace', makeWithdraw().data)
	f.internals.records.set(rec.id, rec)
	holdLine(f.gate, 'held-replace')
	await f.internals.trackClCancellation(f.internals.chains.get(CHAIN), rec, passWork)
	assert.equal(f.signatures(), 0, 'a held line signs no second transaction')
	assert.equal(f.broadcasts.length, 0)
	assert.equal(rec.cancel, undefined, 'the record gets no cancellation')
})

test('S3: the own cancellation finalizing releases its entry, and the line reopens once', async (t) => {
	const f = managerFixture(t)
	const rec = cancelledRecord(f.wallet, 'k-cancel-final', makeWithdraw().data)
	f.internals.records.set(rec.id, rec)
	// The S3 hold applies to a payment this process signed; a prior-process record only alerts.
	f.internals.clSignedHere.add(rec.id)
	f.internals.openClS3Fault(rec)
	assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
	const cancelReceipt = receipt(rec.cancel!.hash, rec.from, rec.from)
	// Only the release is asserted: reconciling this minimal record after the durable save is outside this check.
	await f.internals.finishClCancellation(rec, cancelReceipt).catch(() => undefined)
	assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), false)
	assert.equal(f.reopenedCount(), 1)
})

test('recheck: tick keeps a standing withdrawal conflict held, then releases it once the original proves our payment', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
	const f = managerFixture(t)
	const rec = withdrawRecord(f.wallet, 'k-recheck', makeWithdraw().data)
	f.internals.records.set(rec.id, rec)
	f.internals.clSignedHere.add(rec.id)
	// A receipt for another hash opens the protocol 43 withdraw fault (hash_mismatch) for this signed withdrawal.
	f.receipts.set(rec.hash.toLowerCase(), receipt(rec.hash, rec.from, rec.to, { hash: OTHER_HASH }))
	await f.internals.observeClOriginal(f.internals.chains.get(CHAIN), rec)
	assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
	t.mock.timers.tick(61_000)
	await f.internals.tick()
	assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true, 'a conflict that still stands keeps the line held')
	f.receipts.set(rec.hash.toLowerCase(), receipt(rec.hash, rec.from, rec.to))
	t.mock.timers.tick(61_000)
	await f.internals.tick()
	assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), false, 'the proof is saved, then the entry clears')
	assert.equal(f.txm.get({ idempotencyKey: 'k-recheck', client: CLIENT })?.status, 'mined')
	assert.equal(f.reopenedCount(), 1)
})

test('CL status=0 canonical inclusion is immediately recorded as reverted without finalized polling', async (t) => {
	const f = managerFixture(t)
	useOpenTestClScope(f.txm)
	const request = makeWithdraw()
	const rec = withdrawRecord(f.wallet, request.paymentKey, request.data)
	f.setFinalized(100)
	const includedRevert = receipt(rec.hash, rec.from, rec.to, { status: 0, blockNumber: 200 })
	f.internals.records.set(rec.id, rec)
	f.receipts.set(rec.hash.toLowerCase(), includedRevert)
	await f.internals.trackClCancellation(f.internals.chains.get(CHAIN), rec, passWork)
	const persisted = f.internals.records.get(rec.id)!
	assert.equal(persisted.status, 'reverted', 'an included status=0 receipt is terminal failure, never payment success')
	assert.equal(persisted.clHandoffComplete, true)
	assert.equal(f.finalizedReads(), 0)
})

test('CL settlement recheck proves canonical inclusion above finalized immediately', async (t) => {
	const f = managerFixture(t)
	const rec = withdrawRecord(f.wallet, 'k-recheck-included', makeWithdraw().data, {
		clReservation: { client: CLIENT, paymentKey: 'k-recheck-included', fingerprint: 'fp' } as never,
	})
	const included = receipt(rec.hash, rec.from, rec.to, { blockNumber: 200 })
	f.setFinalized(100)
	f.internals.records.set(rec.id, rec)
	f.receipts.set(rec.hash.toLowerCase(), included)
	const internals = f.internals as unknown as {
		records: Map<string, TxRecord>
		reconcileTerminalRecord(ctx: unknown, saved: TxRecord, receipt?: ReceiptShape): Promise<void>
		emitClObservation(observation: unknown): void
		state(chainId: number, address: string): { inflight: Set<string> }
	}
	internals.reconcileTerminalRecord = async (_ctx, saved) => {
		internals.records.set(saved.id, { ...saved, clHandoffComplete: true })
		internals.state(CHAIN, saved.from).inflight.delete(saved.id)
		internals.emitClObservation({ status: 'proven', recordId: saved.id, originalHash: saved.hash, signedByProcess: true, transaction: { hash: saved.hash } })
	}
	internals.state(CHAIN, rec.from).inflight.add(rec.id)
	assert.equal(await f.internals.recheckClSettlementFault(f.internals.chains.get(CHAIN), rec), 'proven')
	assert.equal(f.internals.records.get(rec.id)?.status, 'mined')
	assert.equal(f.internals.records.get(rec.id)?.clHandoffComplete, true)
	assert.equal(internals.state(CHAIN, rec.from).inflight.has(rec.id), false)
	assert.equal(f.finalizedReads(), 0)
})

test('CL withdrawal recheck proves canonical inclusion above finalized and releases the wallet', async (t) => {
	const f = managerFixture(t)
	const rec = withdrawRecord(f.wallet, 'k-withdraw-recheck-included', makeWithdraw().data)
	f.setFinalized(100)
	f.internals.records.set(rec.id, rec)
	f.receipts.set(rec.hash.toLowerCase(), receipt(rec.hash, rec.from, rec.to, { blockNumber: 200 }))
	assert.equal(await f.internals.recheckClWithdrawFault(f.internals.chains.get(CHAIN), rec), 'proven')
	assert.equal(f.internals.records.get(rec.id)?.status, 'mined')
	assert.equal(f.finalizedReads(), 0)
})

test('CL restart recovery finishes an included receipt above finalized immediately', async (t) => {
	const f = managerFixture(t)
	const rec = withdrawRecord(f.wallet, 'k-restart-recovery-included', makeWithdraw().data)
	f.setFinalized(100)
	f.internals.records.set(rec.id, rec)
	f.receipts.set(rec.hash.toLowerCase(), receipt(rec.hash, rec.from, rec.to, { blockNumber: 200 }))
	const internal = f.txm as unknown as { clStop: { reconcileEffects(keys: string[], observe: () => Promise<unknown>): Promise<{ kind: string }> } }
	internal.clStop = { reconcileEffects: async (_keys, observe) => { await observe(); return { kind: 'reconciled' } } }
	assert.equal(await f.internals.recoverStoppedClPayment(f.internals.chains.get(CHAIN), rec), true)
	assert.equal(f.internals.records.get(rec.id)?.status, 'mined')
	assert.equal(f.finalizedReads(), 0)
})

test('CL reserve caps unmined wallet slots at one regardless of policy max and preserves the advanced nonce cursor', async (t) => {
	const f = managerFixture(t)
	const request = {
		client: CLIENT, array: ARRAY, chainId: CHAIN, candidates: [f.wallet.address], to: CL_WITHDRAW_TARGET, data: '0x12345678',
		value: 0n, gasLimit: 200_000n, maxGas: 200_000n, idempotencyKey: 'cl-reserve-test', maxInflightPerKey: 8,
		clReservation: { client: CLIENT, paymentKey: 'cl-reserve-test', fingerprint: 'fp' },
	} as unknown as SendRequest
	const internal = f.txm as unknown as {
		reserveKey(req: SendRequest, reservation: string): Promise<string>
		state(chainId: number, address: string): { next: number | null; inflight: Set<string> }
	}
	assert.equal(await internal.reserveKey(request, 'pending-0'), f.wallet.address)
	await assert.rejects(internal.reserveKey(request, 'pending-1'), (error: unknown) =>
		error instanceof SignerError && error.code === ErrorCode.NO_IDLE_KEY, 'a high policy max cannot create a second unmined CL slot')
	const state = internal.state(CHAIN, f.wallet.address)
	state.inflight.delete('pending-0')
	state.next = 1
	assert.equal(await internal.reserveKey(request, 'pending-1'), f.wallet.address, 'after terminal bookkeeping clears the first slot the same wallet can lease again')
	assert.equal(state.next, 1, 'the next lease retains the already advanced per-wallet nonce cursor')
})

const OTHER_TO = '0x000000000000000000000000000000000000dEaD'

/** A CL-reserved record on a generic target (not a withdraw, not the unified target): the replace and broadcast gates apply to it. */
function clReservedRecord(wallet: Wallet, key: string): TxRecord {
	return withdrawRecord(wallet, key, '0x1234', {
		to: OTHER_TO, maxFeePerGas: '100', maxPriorityFeePerGas: '10',
		clReservation: { client: CLIENT, paymentKey: key, fingerprint: 'fp' } as never,
	})
}

test('rebroadcast gate: a held line rebroadcasts no withdraw raw through trackAfterReceipt', async (t) => {
	const f = managerFixture(t)
	const rec = withdrawRecord(f.wallet, 'k-rebroadcast', makeWithdraw().data)
	f.internals.records.set(rec.id, rec)
	holdLine(f.gate, 'held-rebroadcast')
	await f.internals.trackAfterReceipt(f.internals.chains.get(CHAIN), rec, passWork)
	assert.equal(f.broadcasts.length, 0, 'a held line replays no raw through the rebroadcast closure')
	releaseLine(f.gate, 'held-rebroadcast')
	await f.internals.trackAfterReceipt(f.internals.chains.get(CHAIN), rec, passWork)
	assert.equal(f.broadcasts.length, 1, 'the rebroadcast goes out once the line reopens')
})

test('bump gate: a held line signs no bumped replacement for a CL-reserved record', async (t) => {
	const f = managerFixture(t)
	const rec = clReservedRecord(f.wallet, 'k-bump')
	f.internals.records.set(rec.id, rec)
	holdLine(f.gate, 'held-bump')
	await f.internals.trackAfterReceipt(f.internals.chains.get(CHAIN), rec, passWork)
	assert.equal(f.signatures(), 0, 'a held line signs no bumped replacement')
	assert.equal(f.broadcasts.length, 0)
	assert.equal(rec.hashes.length, 1, 'the record gets no replacement hash')
	releaseLine(f.gate, 'held-bump')
	await f.internals.trackAfterReceipt(f.internals.chains.get(CHAIN), rec, passWork)
	assert.equal(f.signatures(), 1, 'the bumped replacement is signed once the line reopens')
	assert.equal(f.broadcasts.length, 1)
})

test('replacement broadcast gate: a line held after the replacement is signed keeps it unbroadcast and saved', async (t) => {
	const f = managerFixture(t)
	const rec = clReservedRecord(f.wallet, 'k-repl-broadcast')
	f.internals.records.set(rec.id, rec)
	// The line is held while the replacement is being signed (after the replace gate, before the broadcast gate).
	const internals = f.internals as unknown as { notifyPostSign(client: string, address: string, internal?: boolean): Promise<void> }
	internals.notifyPostSign = async () => { holdLine(f.gate, 'held-after-sign') }
	await f.internals.trackAfterReceipt(f.internals.chains.get(CHAIN), rec)
	assert.equal(f.signatures(), 1, 'the replacement is signed before the broadcast gate is checked')
	assert.equal(f.broadcasts.length, 0, 'a held line keeps the signed replacement unbroadcast')
	assert.equal(f.internals.records.get(rec.id)?.hashes.length, 2, 'the signed replacement is saved, not discarded')
})

test('recheck: a settlement that stands keeps the line held, and a proven S4 observation clears it once saved', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
	const f = managerFixture(t)
	const rec = clReservedRecord(f.wallet, 'k-settle-recheck')
	f.internals.records.set(rec.id, rec)
	f.gate.open({ line: CL_PAYMENT_LINE, evidence: { lane: 'settlement', cause: 'two_final_settled' }, recordId: rec.id,
		identity: `two_final_settled|${rec.hash.toLowerCase()}|`, signedByThisProcess: true, now: Date.now() })
	// Stubbed: the chain reads and the S4 reconcile. The check verdict and the save-before-clear order are what this test exercises.
	const stub = f.internals as unknown as {
		observeClOriginal(ctx: unknown, rec: TxRecord): Promise<{ kind: string; receipt?: ReceiptShape; cause?: string }>
		reconcileTerminalRecord(ctx: unknown, saved: TxRecord, receipt?: ReceiptShape): Promise<void>
		emitClObservation(observation: unknown): void
		save(saved: TxRecord): void
	}
	stub.observeClOriginal = async () => ({ kind: 'conflict', cause: 'hash_mismatch' })
	t.mock.timers.tick(61_000)
	await f.internals.tick()
	assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true, 'a settlement check that still conflicts keeps the line held')
	stub.observeClOriginal = async () => ({ kind: 'included', receipt: receipt(rec.hash, rec.from, rec.to) })
	stub.reconcileTerminalRecord = async (_ctx, saved) => {
		stub.save({ ...saved, status: 'mined', updatedAt: new Date().toISOString() })
		stub.emitClObservation({ status: 'proven', recordId: saved.id, originalHash: saved.hash, signedByProcess: true, transaction: { hash: saved.hash } })
	}
	t.mock.timers.tick(61_000)
	await f.internals.tick()
	assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), false, 'the proven observation is saved, then the entry clears')
	assert.equal(f.reopenedCount(), 1)
})

test('recheck: a withdrawal proof whose save fails keeps the line held, and the next minute clears it once saved', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
	const f = managerFixture(t)
	const rec = withdrawRecord(f.wallet, 'k-save-fail', makeWithdraw().data)
	f.internals.records.set(rec.id, rec)
	f.internals.clSignedHere.add(rec.id)
	f.receipts.set(rec.hash.toLowerCase(), receipt(rec.hash, rec.from, rec.to, { hash: OTHER_HASH }))
	await f.internals.observeClOriginal(f.internals.chains.get(CHAIN), rec)
	assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
	f.receipts.set(rec.hash.toLowerCase(), receipt(rec.hash, rec.from, rec.to))
	const txm = f.internals as unknown as { save(saved: TxRecord): void }
	const realSave = txm.save.bind(f.internals)
	let failing = true
	txm.save = (saved: TxRecord) => {
		if (failing) throw new Error('journal write failed')
		realSave(saved)
	}
	t.mock.timers.tick(61_000)
	await f.internals.tick()
	assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true, 'a failed save keeps the proof held')
	failing = false
	t.mock.timers.tick(61_000)
	await f.internals.tick()
	assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), false, 'the next minute clears the entry once the proof is saved')
	assert.equal(f.txm.get({ idempotencyKey: 'k-save-fail', client: CLIENT })?.status, 'mined')
	assert.equal(f.reopenedCount(), 1)
})
