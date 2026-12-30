import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AuditLog } from '../src/audit'
import { CL_CHAIN_ID, CL_GUARDED_SELECTOR, CL_WITHDRAW_BATCH_SELECTOR, CL_WITHDRAW_TARGET } from '../src/clAdmission'
import { ClScopeStop } from '../src/clScopeStop'
import { denied } from '../src/errors'
import { Keyring } from '../src/keyring'
import { TxManager, isClDeliveryRecord, type TxRecord } from '../src/txManager'
import { Transaction, Wallet } from 'ethers'

// D007 v1.1 first-broadcast accounting, synthetic only. The provider, the STOP lease and the line gate are fakes; the signer's
// delivery methods are the real ones. Every assertion reads journal state, the provider's broadcast count, the audit log or the outcome.
// Nothing reaches a network.

const CHAIN = 224422
const ADDR = (n: number) => '0x' + n.toString(16).padStart(40, '0')
const HASH = (n: number) => '0x' + n.toString(16).padStart(64, '0')
const OLD = new Date(Date.now() - 10 * 60_000).toISOString()

class FakeProvider {
	readonly broadcasts: string[] = []
	broadcastError: unknown = undefined
	/** Maps a raw to what the node returns. The default is the true hash, as a real node reports it. */
	returnValue: (raw: string) => unknown = (raw) => ({ hash: Transaction.from(raw).hash })
	latestNonce = 0
	pendingNonce = 0
	readonly txByHash = new Map<string, unknown>()
	async broadcastTransaction(raw: string): Promise<unknown> {
		this.broadcasts.push(raw)
		if (this.broadcastError !== undefined) throw this.broadcastError
		return this.returnValue(raw)
	}
	async getTransaction(hash: string): Promise<unknown> { return this.txByHash.get(hash) ?? null }
	async getTransactionCount(_address: string, tag: string): Promise<number> { return tag === 'pending' ? this.pendingNonce : this.latestNonce }
	async getTransactionReceipt(): Promise<null> { return null }
	async getBlockNumber(): Promise<number> { return 0 }
}

type Internals = {
	records: Map<string, TxRecord>
	chains: Map<number, { provider: FakeProvider }>
	verifyPreviousTransaction: (rec: TxRecord) => void
	clLineDenies: (lane: string, rec: TxRecord) => boolean
	openClStop: (request: unknown) => { recheck: () => Promise<void>; close: () => void }
	broadcastOrRecover: (ctx: unknown, st: unknown, rec: TxRecord) => Promise<void>
	tick: () => Promise<void>
	track: (rec: TxRecord) => Promise<void>
	audit: { write: (event: Record<string, unknown>) => void }
}

function clRecord(id: string, status: string, overrides: Partial<TxRecord> = {}): TxRecord {
	const now = new Date().toISOString()
	return {
		id, client: ADDR(1), chainId: CHAIN, from: ADDR(9), to: '0x' + '11'.repeat(20), data: CL_GUARDED_SELECTOR + '00'.repeat(64),
		nonce: 7, hash: HASH(7), raw: 'raw-7', hashes: [HASH(7)], status, value: '0', gasLimit: '21000', type: 2,
		feeWei: 0n, feeSettled: true, clHandoffComplete: true, createdAt: now, updatedAt: now, lastSentAt: Date.now(),
		clReservation: { client: '0x' + '22'.repeat(20), paymentKey: 'pk-' + id, fingerprint: 'fp-' + id, childId: 'ch-' + id },
		idempotencyKey: 'idem-' + id,
		...overrides,
	} as unknown as TxRecord
}

/** A record whose raw really signs its fields, so the full-field pool check and the hash check can reach their decision. */
async function realRecord(id: string, status: string, overrides: Partial<TxRecord> = {}, nonce = 7): Promise<TxRecord> {
	const wallet = Wallet.createRandom()
	const raw = await wallet.signTransaction(Transaction.from({
		type: 2, chainId: CHAIN, nonce, to: '0x' + '11'.repeat(20), value: 0n, gasLimit: 21000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n,
		data: CL_GUARDED_SELECTOR + '00'.repeat(64),
	}))
	const hash = Transaction.from(raw).hash!
	return clRecord(id, status, { raw, hash, hashes: [hash], from: wallet.address, nonce, ...overrides })
}

/** The pool view of the original: every field the record binds, not mined. */
function poolTx(rec: TxRecord) {
	return { hash: rec.hash, from: rec.from, nonce: rec.nonce, to: rec.to, data: rec.data, chainId: BigInt(CHAIN), value: 0n, gasLimit: 21000n, blockNumber: null }
}

function harness(t: { after(fn: () => void): void }) {
	const dir = mkdtempSync(join(tmpdir(), 'signer-cl-delivery-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const fence = new ClScopeStop(dir)
	// The real withWork takes a flock(1) child, which this macOS host lacks. The stub runs the callback with a pass-through work object.
	;(fence as unknown as { withWork: unknown }).withWork = async (_scope: unknown, fn: (work: unknown) => unknown) =>
		fn({ effect: async (_key: string, f: () => unknown) => f() })
	// The fence reads cl-scope-stop/state.json; the open state is written directly (flock is Linux-only).
	mkdirSync(join(dir, 'cl-scope-stop'), { recursive: true })
	writeFileSync(join(dir, 'cl-scope-stop', 'state.json'), JSON.stringify({ generation: randomUUID(), phase: 'open' }))
	const alerts: string[] = []
	const alerter = { send(_level: string, _key: string, message: string) { alerts.push(message) } }
	const txm = new TxManager({ [CHAIN]: { rpcUrls: ['http://127.0.0.1:1'], receiptPollMs: 2000 } }, new Keyring(),
		new AuditLog(join(dir, 'audit.jsonl')), alerter, join(dir, 'txjournal.jsonl'), 1, fence, undefined, { compactAtBytes: Number.POSITIVE_INFINITY })
	const im = txm as unknown as Internals
	const provider = new FakeProvider()
	im.chains.get(CHAIN)!.provider = provider
	im.verifyPreviousTransaction = () => undefined
	im.clLineDenies = () => false
	let stopRefusal: unknown = undefined
	im.openClStop = () => ({ recheck: async () => { if (stopRefusal !== undefined) throw stopRefusal }, close: () => undefined })
	const events: Record<string, unknown>[] = []
	const realWrite = im.audit.write.bind(im.audit)
	im.audit.write = (event) => { events.push(event); realWrite(event) }
	const put = (rec: TxRecord) => { im.records.set(rec.id, rec) }
	const get = (id: string): TxRecord => im.records.get(id)!
	return {
		im, provider, alerts, events, put, get,
		refuseStop: (error: unknown) => { stopRefusal = error },
		ctx: im.chains.get(CHAIN)!,
		sentAudits: () => events.filter((event) => event.event === 'tx.sent').length,
	}
}

const stopError = () => denied('Claim STOP is active', { reason: 'stop', clFailureKind: 'STOP' })
const clFailure = (kind: string) => (error: unknown) => (error as { data?: Record<string, unknown> }).data?.clFailureKind === kind

test('a STOP refusal before the first broadcast: no provider call, the row stays signed with no code, and ticks neither replay nor cancel', async (t) => {
	const h = harness(t)
	const rec = await realRecord('a', 'signed', { createdAt: OLD, updatedAt: OLD })
	h.put(rec)
	h.refuseStop(stopError())
	await assert.rejects(() => h.im.broadcastOrRecover(h.ctx, undefined, rec), clFailure('STOP'))
	assert.equal(h.provider.broadcasts.length, 0, 'no raw is handed to the provider')
	assert.equal(h.get('a').status, 'signed')
	assert.equal(h.get('a').clDeliveryCode, undefined)
	assert.equal(h.get('a').firstAcceptedAt, undefined)
	assert.equal(h.sentAudits(), 0)
	await h.im.tick()
	await h.im.tick()
	assert.equal(h.provider.broadcasts.length, 0, 'a STOP-refused first broadcast is never replayed by the tick, even after 60 s')
	assert.equal(h.get('a').cancel, undefined, 'and never cancelled')
	assert.equal(h.get('a').status, 'signed')
})

test('a prior-transaction refusal before the call leaves the row signed and sends nothing', async (t) => {
	const h = harness(t)
	const rec = await realRecord('g2', 'signed')
	h.put(rec)
	h.im.verifyPreviousTransaction = () => { throw new Error('previous transaction is not trusted') }
	await assert.rejects(() => h.im.broadcastOrRecover(h.ctx, undefined, rec), /not trusted/)
	assert.equal(h.provider.broadcasts.length, 0)
	assert.equal(h.get('g2').status, 'signed')
	assert.equal(h.get('g2').firstAcceptedAt, undefined)
})

test('a held line before the call delivers nothing and leaves the row signed, also after the grace period', async (t) => {
	const h = harness(t)
	const rec = await realRecord('g', 'signed', { updatedAt: OLD, createdAt: OLD })
	h.put(rec)
	h.im.clLineDenies = () => true
	await h.im.broadcastOrRecover(h.ctx, undefined, rec)
	assert.equal(h.provider.broadcasts.length, 0)
	assert.equal(h.get('g').status, 'signed')
	assert.equal(h.get('g').clDeliveryCode, undefined)
	await h.im.tick()
	assert.equal(h.provider.broadcasts.length, 0)
	assert.equal(h.get('g').cancel, undefined)
	assert.equal(h.get('g').status, 'signed')
})

test('an accepted delivery is sent once, with the first acceptance written and one tx.sent audit', async (t) => {
	const h = harness(t)
	const rec = await realRecord('b', 'signed')
	h.put(rec)
	await h.im.broadcastOrRecover(h.ctx, undefined, rec)
	assert.equal(h.provider.broadcasts.length, 1)
	assert.equal(h.get('b').status, 'sent')
	assert.ok(h.get('b').firstAcceptedAt, 'first acceptance is written')
	assert.equal(h.get('b').clDeliveryCode, undefined)
	assert.equal(h.sentAudits(), 1)
})

test('two concurrent deliveries of one signed snapshot reach the provider exactly once', async (t) => {
	const h = harness(t)
	const rec = await realRecord('c1', 'signed')
	h.put(rec)
	await Promise.allSettled([h.im.broadcastOrRecover(h.ctx, undefined, rec), h.im.broadcastOrRecover(h.ctx, undefined, rec)])
	assert.equal(h.provider.broadcasts.length, 1, 'one provider call for one signed snapshot')
	assert.equal(h.get('c1').status, 'sent')
})

test('a returned hash that is missing or different leaves the row delivering with a fixed code and no first acceptance', async (t) => {
	const h = harness(t)
	const rec = await realRecord('c2', 'signed')
	h.put(rec)
	h.provider.returnValue = () => ({ hash: HASH(99) })
	await assert.rejects(() => h.im.broadcastOrRecover(h.ctx, undefined, rec), /outcome is unknown/)
	assert.equal(h.get('c2').status, 'delivering')
	assert.equal(h.get('c2').clDeliveryCode, 'HASH_MISMATCH')
	assert.equal(h.get('c2').firstAcceptedAt, undefined, 'an unverified acceptance writes no first acceptance')
	assert.equal(h.sentAudits(), 0, 'no tx.sent audit for an unverified row')
	h.provider.returnValue = () => undefined
	const rec2 = await realRecord('c3', 'signed', {}, 8)
	h.put(rec2)
	await assert.rejects(() => h.im.broadcastOrRecover(h.ctx, undefined, rec2), /outcome is unknown/)
	assert.equal(h.get('c3').clDeliveryCode, 'HASH_MISMATCH', 'a missing hash is unknown too')
	assert.equal(h.provider.broadcasts.length, 2)
})

test('already known is accepted only when the pool holds the original in full; otherwise delivering with a fixed code', async (t) => {
	const h = harness(t)
	const seen = await realRecord('c4', 'signed')
	h.put(seen)
	h.provider.broadcastError = new Error('already known')
	h.provider.txByHash.set(seen.hash, poolTx(seen))
	await h.im.broadcastOrRecover(h.ctx, undefined, seen)
	assert.equal(h.get('c4').status, 'sent')
	assert.ok(h.get('c4').firstAcceptedAt)

	const unseen = await realRecord('c5', 'signed', {}, 8)
	h.put(unseen)
	await assert.rejects(() => h.im.broadcastOrRecover(h.ctx, undefined, unseen), /outcome is unknown/)
	assert.equal(h.get('c5').status, 'delivering')
	assert.equal(h.get('c5').clDeliveryCode, 'ALREADY_KNOWN_UNVERIFIED')
	assert.equal(h.get('c5').firstAcceptedAt, undefined)
})

test('an already-known answer whose pool copy differs in one field is not proof', async (t) => {
	const h = harness(t)
	const rec = await realRecord('c6', 'signed')
	h.put(rec)
	h.provider.broadcastError = new Error('already known')
	h.provider.txByHash.set(rec.hash, { ...poolTx(rec), nonce: rec.nonce + 1 })
	await assert.rejects(() => h.im.broadcastOrRecover(h.ctx, undefined, rec), /outcome is unknown/)
	assert.equal(h.get('c6').status, 'delivering')
	assert.equal(h.get('c6').firstAcceptedAt, undefined)
})

test('an explicit node refusal matches 97fcb02: the row is kept as sent with firstBroadcastRejected, the nonce stays reserved, and the tick does not replay the original raw', async (t) => {
	// Ruling: an explicit refusal keeps the original handling. The replacement itself needs an unlocked keyring, which this fake has not, so only the state and the no-replay rule are asserted here.
	const h = harness(t)
	const rec = await realRecord('d', 'signed', { createdAt: OLD, updatedAt: OLD })
	h.put(rec)
	h.provider.broadcastError = new Error('insufficient funds for gas * price + value')
	await assert.rejects(() => h.im.broadcastOrRecover(h.ctx, undefined, rec), clFailure('BROADCAST_REJECTED'))
	assert.equal(h.provider.broadcasts.length, 1)
	assert.equal(h.get('d').status, 'sent')
	assert.equal(h.get('d').firstBroadcastRejected, true, 'the certain refusal is recorded, as 97fcb02 does')
	assert.equal(h.get('d').firstAcceptedAt, undefined)
	assert.equal(h.sentAudits(), 0)
	h.provider.broadcastError = undefined
	await h.im.tick()
	assert.equal(h.provider.broadcasts.length, 1, 'the refused raw is not replayed by the tick')
	assert.equal(h.get('d').hash, rec.hash, 'the original nonce and hash are unchanged')
})

test('five first-broadcast classes never record sent, never set the refusal flag, never create a cancellation, and never sign again', async (t) => {
	const h = harness(t)
	const check = (id: string, rec: TxRecord, expectStatus: string) => {
		const now = h.get(id)
		assert.equal(now.status, expectStatus, `${id}: status`)
		assert.notEqual(now.status, 'sent', `${id}: not sent`)
		assert.notEqual(now.firstBroadcastRejected, true, `${id}: no refusal flag`)
		assert.equal(now.cancel, undefined, `${id}: no cancellation`)
		assert.equal(now.firstAcceptedAt, undefined, `${id}: no first acceptance`)
		assert.equal(now.raw, rec.raw, `${id}: the signed raw is unchanged, so no re-sign`)
	}
	// 1. pre-broadcast recheck failure (STOP)
	const a = await realRecord('k1', 'signed')
	h.put(a)
	h.refuseStop(stopError())
	await assert.rejects(() => h.im.broadcastOrRecover(h.ctx, undefined, a), clFailure('STOP'))
	check('k1', a, 'signed')
	assert.equal(h.provider.broadcasts.length, 0)
	h.refuseStop(undefined)
	// 2. wrong returned hash
	const b = await realRecord('k2', 'signed', {}, 8)
	h.put(b)
	h.provider.returnValue = () => ({ hash: HASH(99) })
	await assert.rejects(() => h.im.broadcastOrRecover(h.ctx, undefined, b), /outcome is unknown/)
	check('k2', b, 'delivering')
	h.provider.returnValue = (raw) => ({ hash: Transaction.from(raw).hash })
	// 3. already known without same-transaction proof
	const c = await realRecord('k3', 'signed', {}, 9)
	h.put(c)
	h.provider.broadcastError = new Error('already known')
	await assert.rejects(() => h.im.broadcastOrRecover(h.ctx, undefined, c), /outcome is unknown/)
	check('k3', c, 'delivering')
	h.provider.broadcastError = undefined
	// 4. held line recheck
	const d = await realRecord('k4', 'signed', {}, 10)
	h.put(d)
	h.im.clLineDenies = () => true
	await h.im.broadcastOrRecover(h.ctx, undefined, d)
	check('k4', d, 'signed')
	h.im.clLineDenies = () => false
	// 5. same-delivery concurrency: the second call sees the row no longer signed and does not broadcast
	const e = await realRecord('k5', 'signed', {}, 11)
	h.put(e)
	const before = h.provider.broadcasts.length
	await h.im.broadcastOrRecover(h.ctx, undefined, e)
	await h.im.broadcastOrRecover(h.ctx, undefined, e)
	assert.equal(h.provider.broadcasts.length, before + 1, 'k5: one provider call for one snapshot')
	// This one is accepted: sent with its first acceptance, and still no flag and no cancellation.
	assert.equal(h.get('k5').status, 'sent', 'k5: accepted once')
	assert.ok(h.get('k5').firstAcceptedAt, 'k5: first acceptance written')
	assert.notEqual(h.get('k5').firstBroadcastRejected, true, 'k5: no refusal flag')
	assert.equal(h.get('k5').cancel, undefined, 'k5: no cancellation')
})

test('a refusal next to an uncertain account read is not explicit: the row is delivering, flagged nowhere, and cancelled nowhere', async (t) => {
	// Single RPC per chain (rpcUrls[0]); "some nodes refuse, the rest uncertain" is modelled as a definite-looking refusal whose account read is not absent.
	for (const reading of ['unknown', 'nonce-used'] as const) {
		const h = harness(t)
		;(h.im as unknown as { reconcileNonce: unknown }).reconcileNonce = async () => reading
		const rec = await realRecord('p-' + reading, 'signed', {}, reading === 'unknown' ? 12 : 13)
		h.put(rec)
		h.provider.broadcastError = new Error('insufficient funds for gas * price + value')
		await assert.rejects(() => h.im.broadcastOrRecover(h.ctx, undefined, rec), /broadcast uncertain/)
		const now = h.get('p-' + reading)
		assert.equal(now.status, 'delivering', reading)
		assert.notEqual(now.firstBroadcastRejected, true, reading)
		assert.equal(now.cancel, undefined, reading)
		assert.equal(h.provider.broadcasts.length, 2, reading + ': the first refusal and the single second broadcast')
	}
})

test('an unknown outcome stays delivering: the 97fcb02 second broadcast of the same raw once, then no re-send on later ticks', async (t) => {
	// Revised by ruling: the second broadcast is restored. Its uncertain result is delivering, never sent, with the original "broadcast uncertain" error.
	const h = harness(t)
	const rec = await realRecord('c', 'signed', { createdAt: OLD, updatedAt: OLD })
	h.put(rec)
	h.provider.broadcastError = new Error('socket hang up')
	await assert.rejects(() => h.im.broadcastOrRecover(h.ctx, undefined, rec), /broadcast uncertain/)
	assert.equal(h.provider.broadcasts.length, 2, 'the first call and the single second broadcast of the same raw')
	assert.equal(h.provider.broadcasts[0], h.provider.broadcasts[1], 'the same raw both times')
	assert.equal(h.get('c').status, 'delivering')
	h.provider.broadcastError = undefined
	await h.im.tick()
	await h.im.tick()
	assert.equal(h.provider.broadcasts.length, 2, 'an unknown delivery is never re-sent by the tick')
	assert.equal(h.get('c').status, 'delivering', 'the hash is not observed, so the record stays unknown')
	assert.equal(h.get('c').cancel, undefined)
})

test('a restart with a delivering row: a same-field pool transaction finishes it as sent; an unobserved one is not re-sent', async (t) => {
	const h = harness(t)
	const seen = await realRecord('e', 'delivering')
	h.put(seen)
	h.provider.txByHash.set(seen.hash, poolTx(seen))
	await h.im.tick()
	assert.equal(h.provider.broadcasts.length, 0)
	assert.equal(h.get('e').status, 'sent')
	assert.ok(h.get('e').firstAcceptedAt)

	const unseen = await realRecord('f', 'delivering', {}, 8)
	h.put(unseen)
	await h.im.tick()
	assert.equal(h.provider.broadcasts.length, 0, 'an unobserved delivery is not re-sent')
	assert.equal(h.get('f').status, 'delivering')
})

test('a legacy sent CL row without first-acceptance evidence keeps the 97fcb02 path (ruling): the new code adds no unproven observation or alert', async (t) => {
	// Revised: the earlier read-only rule for such rows is revoked by the PM ruling. The row is left to the baseline tracking; with a locked keyring
	// in this fake, the baseline cancellation path returns before signing, so no replay and no cancellation is made here.
	const h = harness(t)
	const legacy = await realRecord('h', 'sent', { lastSentAt: Date.now() - 10 * 60_000, createdAt: OLD })
	h.put(legacy)
	await h.im.track(legacy)
	assert.equal(h.provider.broadcasts.length, 0, 'the legacy row is not replayed')
	assert.equal(h.get('h').status, 'sent')
	assert.equal(h.get('h').firstAcceptedAt, undefined, 'the new code does not invent a first acceptance')
	assert.ok(!h.alerts.some((m) => m.includes('no replay or cancellation is made')), 'the revoked unproven alert is gone')
})

test('a mined row is not written back to sent by a later tick', async (t) => {
	const h = harness(t)
	const rec = await realRecord('m', 'delivering')
	h.put({ ...rec, status: 'mined', blockNumber: 3, gasUsed: '21000' } as unknown as TxRecord)
	await h.im.tick()
	assert.equal(h.get('m').status, 'mined')
	assert.equal(h.provider.broadcasts.length, 0)
})

test('pool admin is not a delivery record, and a settlement is one', () => {
	const admin = clRecord('i', 'sent', { method: 'clPool.addRedeemAdmin', clReservation: undefined, data: '0x' } as Partial<TxRecord>)
	assert.equal(isClDeliveryRecord(admin), false)
	assert.equal(isClDeliveryRecord(clRecord('k', 'signed')), true)
})

test('a plain CL-less sent row is left to the ordinary path', () => {
	const plain = clRecord('j', 'sent', { clReservation: undefined, data: '0x', to: ADDR(3) } as Partial<TxRecord>)
	assert.equal(isClDeliveryRecord(plain), false)
})

// Micro-fix tests (PM-01). Each one is run on 97fcb02 + a28493b4 first and must fail there.

// The tracker reaches its replay only with an unlocked keyring, a trusted journal and a CL admission (the same gates as production).
function replayReady(h: ReturnType<typeof harness>): void {
	Object.defineProperty((h.im as unknown as { keyring: object }).keyring, 'unlocked', { get: () => true })
	;(h.im as unknown as { clAdmission: unknown }).clAdmission = { recordSigned: () => undefined }
}

test('a sent CL replay held at the STOP review is not broadcast, and its lastSentAt does not move', async (t) => {
	const h = harness(t)
	let held = false
	replayReady(h)
	h.im.clLineDenies = () => held
	h.im.openClStop = () => ({ recheck: async () => { held = true }, close: () => undefined })
	const rec = await realRecord('s1', 'sent', { firstAcceptedAt: OLD, lastSentAt: 0, createdAt: new Date().toISOString() })
	h.put(rec)
	await h.im.track(rec)
	assert.equal(h.provider.broadcasts.length, 0, 'a replay held during the STOP review sends nothing')
	assert.equal(h.get('s1').lastSentAt, 0, 'and writes no new lastSentAt')
	assert.equal(h.get('s1').status, 'sent')
})

test('a sent CL replay that becomes held between its save and the provider call sends nothing', async (t) => {
	const h = harness(t)
	let held = false
	replayReady(h)
	h.im.clLineDenies = () => held
	// The stub turns the hold on at the last moment before the effect body runs, as a concurrent STOP would.
	const fence = (h.im as unknown as { clStop: { withWork: unknown } }).clStop
	fence.withWork = async (_scope: unknown, fn: (work: unknown) => unknown) =>
		fn({ effect: async (_key: string, f: () => unknown) => { held = true; return f() } })
	const rec = await realRecord('s2', 'sent', { firstAcceptedAt: OLD, lastSentAt: 0, createdAt: new Date().toISOString() })
	h.put(rec)
	await h.im.track(rec)
	assert.equal(h.provider.broadcasts.length, 0, 'the hold re-check sits next to the provider call: no broadcast')
	assert.equal(h.get('s2').lastSentAt, 0, 'and no lastSentAt is written for the refused replay')
})

test('a node that returns a different transaction for the original hash is not proof: delivering, one broadcast, no cancellation', async (t) => {
	const h = harness(t)
	const rec = await realRecord('m1', 'signed', { createdAt: OLD, updatedAt: OLD })
	h.put(rec)
	h.provider.broadcastError = new Error('socket hang up')
	// The pool holds a transaction under our hash whose value differs from the signed record.
	h.provider.txByHash.set(rec.hash, { ...poolTx(rec), value: 1n })
	await h.im.broadcastOrRecover(h.ctx, undefined, rec).catch(() => undefined)
	assert.equal(h.get('m1').status, 'delivering', 'a field-different transaction under the hash is not acceptance')
	assert.equal(h.get('m1').clDeliveryCode, 'HASH_MISMATCH')
	assert.equal(h.get('m1').firstAcceptedAt, undefined)
	assert.equal(h.sentAudits(), 0)
	assert.equal(h.provider.broadcasts.length, 1, 'no second broadcast after an unproven outcome')
	await h.im.track(h.get('m1'))
	await h.im.track(h.get('m1'))
	assert.equal(h.provider.broadcasts.length, 1)
	assert.equal(h.get('m1').status, 'delivering')
	assert.equal(h.get('m1').cancel, undefined, 'and never cancelled')
})

test('a mined transaction under the original hash that differs in one field is not proof either', async (t) => {
	const h = harness(t)
	const rec = await realRecord('m2', 'signed', { createdAt: OLD, updatedAt: OLD }, 8)
	h.put(rec)
	h.provider.broadcastError = new Error('socket hang up')
	h.provider.txByHash.set(rec.hash, { ...poolTx(rec), gasLimit: 1n, blockNumber: 5 })
	await h.im.broadcastOrRecover(h.ctx, undefined, rec).catch(() => undefined)
	assert.notEqual(h.get('m2').status, 'sent', 'a mined copy that differs is not written as sent')
	assert.equal(h.get('m2').firstAcceptedAt, undefined)
	assert.equal(h.provider.broadcasts.length, 1)
})

/** Successive answers to one lookup: an Error is thrown, anything else is returned; the last answer repeats. */
function scriptedLookup(answers: unknown[]): (hash: string) => Promise<unknown> {
	let next = 0
	return async () => {
		const answer = answers[Math.min(next++, answers.length - 1)]
		if (answer instanceof Error) throw answer
		return answer
	}
}

test('a lookup that fails first and then shows a different copy under the original hash is not accepted: delivering, HASH_MISMATCH, no cancellation', async (t) => {
	const h = harness(t)
	const rec = await realRecord('q1', 'signed', { createdAt: OLD, updatedAt: OLD })
	h.put(rec)
	h.provider.broadcastError = new Error('socket hang up')
	const differing = { ...poolTx(rec), value: 1n }
	h.provider.getTransaction = scriptedLookup([new Error('lookup down'), differing])
	await h.im.broadcastOrRecover(h.ctx, undefined, rec).catch(() => undefined)
	assert.notEqual(h.get('q1').status, 'sent', 'the reconciled answer alone is not acceptance')
	assert.equal(h.get('q1').status, 'delivering')
	assert.equal(h.get('q1').clDeliveryCode, 'HASH_MISMATCH', 'the full-field check after the reconcile decides')
	assert.equal(h.get('q1').firstAcceptedAt, undefined)
	assert.equal(h.sentAudits(), 0)
	assert.equal(h.provider.broadcasts.length, 1, 'no second broadcast after an unproven outcome')
	assert.equal(h.get('q1').cancel, undefined, 'and never cancelled')
})

test('a lookup that finds nothing first and then shows a different copy under the original hash is not accepted: delivering, HASH_MISMATCH, no cancellation', async (t) => {
	const h = harness(t)
	const rec = await realRecord('q2', 'signed', { createdAt: OLD, updatedAt: OLD }, 8)
	h.put(rec)
	h.provider.broadcastError = new Error('socket hang up')
	const differing = { ...poolTx(rec), gasLimit: 1n }
	h.provider.getTransaction = scriptedLookup([null, differing])
	await h.im.broadcastOrRecover(h.ctx, undefined, rec).catch(() => undefined)
	assert.notEqual(h.get('q2').status, 'sent', 'the reconciled answer alone is not acceptance')
	assert.equal(h.get('q2').status, 'delivering')
	assert.equal(h.get('q2').clDeliveryCode, 'HASH_MISMATCH', 'the full-field check after the reconcile decides')
	assert.equal(h.get('q2').firstAcceptedAt, undefined)
	assert.equal(h.sentAudits(), 0)
	assert.equal(h.provider.broadcasts.length, 1, 'no second broadcast after an unproven outcome')
	assert.equal(h.get('q2').cancel, undefined, 'and never cancelled')
})

test('a sent CL replay whose row reaches a terminal state while it waits for the lock is not saved and not broadcast', async (t) => {
	const h = harness(t)
	replayReady(h)
	const rec = await realRecord('q3', 'sent', { firstAcceptedAt: OLD, lastSentAt: 0, createdAt: new Date().toISOString() })
	h.put(rec)
	// While the effect waits for the lock, another path mines the row: the stale snapshot must not write back over it.
	const fence = (h.im as unknown as { clStop: { withWork: unknown } }).clStop
	fence.withWork = async (_scope: unknown, fn: (work: unknown) => unknown) =>
		fn({ effect: async (_key: string, f: () => unknown) => { h.put({ ...rec, status: 'mined', updatedAt: new Date().toISOString() } as TxRecord); return f() } })
	await h.im.track(rec)
	assert.equal(h.provider.broadcasts.length, 0, 'a terminal row is not replayed')
	assert.equal(h.get('q3').status, 'mined', 'the mined row is not written back to sent')
	assert.equal(h.get('q3').lastSentAt, 0, 'and no lastSentAt is written')
})
