/**
 * KB-121 settled-gate matrix (signer). Every case runs on a real SignerService with a real admission ledger (SQLite file) and the real
 * TxManager journal file, both in one data directory that is reopened between steps.
 *
 * Stand-ins, named once here and used by every case in this file. None of them is Linux live-lock evidence:
 * - The Claim STOP scope lock. admissionGeneration() is fixed to an open generation, and withWork() is a pass-through, except in the STOP
 *   case (N13e), where withWork() throws a denial in place of the real lock's refusal while STOP holds the scope.
 * - The Unix challenge channel. sealClAttempt is called directly with trustedUnix = true (N16b covers the false value).
 * - The chain. Its RPC points at a closed local port, so every answer comes from the ledger and the journal.
 * - The clock, only in N15c "expired": Date.now is advanced for one call and restored at once.
 */
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { AbiCoder, Interface, Transaction, Wallet, getAddress, keccak256 } from 'ethers'
import { S1R_LIMITS, clChildCalldata, clJobFingerprint, clJobSourceRows, initializeClAdmission, type ClJobChild, type ClReservation } from '../src/clAdmission'
import { loadConfig } from '../src/config'
import type { GuardedClIngress } from '../src/clPaymentIngress'
import type { ScopeWork } from '../src/clScopeStop'
import { HdRoot, mnemonicToEntropyBytes, newMnemonic } from '../src/hd'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, saveRegistry, signRegistry } from '../src/registry'
import { SignerService } from '../src/service'
import type { TxRecord } from '../src/txManager'
import { createVaultJson } from '../src/vault'

const CLIENT = 'vdr-payout'
const OTHER_CLIENT = 'vdr-other'
const ARRAY = 'beamio_vdr_payout'
const CHAIN = 224422
const CONTRACT = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const PASSWORD = 'kb121-settled-gate-password-123'
const LEDGER_ID = 'd1'.repeat(16)
const GEN = '3f2a9c10-4b7e-4d2a-9f31-0c5e7a8b9d10'
const OTHER_GEN = '99999999-2222-4333-8444-555555555555'
const WALLET = '0x' + '13'.repeat(20)
const guardedIface = new Interface(['function settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])'])
const passThroughWork = { effect: (_key: string, run: () => unknown) => run() } as unknown as ScopeWork
const DENIED_STOP = 'CL scope is held by STOP'

type Db = {
	prepare(sql: string): { get(...a: unknown[]): unknown; all(...a: unknown[]): unknown[]; run(...a: unknown[]): { changes: number | bigint } }
	exec(sql: string): void
}

/** One guarded settlement on the given source rows. Each source carries the beneficiary the calldata binds it to. */
function guardedRequest(blockRows: readonly [number, number, bigint][]) {
	const sources = blockRows.map(([blockNumber, withdrawalIndex]) => ({ blockNumber, withdrawalIndex, beneficiary: WALLET }))
	const events = sources.map(({ blockNumber, withdrawalIndex }) =>
		keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [blockNumber, withdrawalIndex])))
	const amounts = blockRows.map((row) => row[2])
	const data = guardedIface.encodeFunctionData('settleNodeRewardsGuarded', [sources.map(() => 5n), amounts, events, sources.map(() => WALLET)])
	return { data, sources, idempotencyKey: `vdr-settle:${keccak256(data)}` }
}

/** A settlement with `count` rows, each on its own block, so several settlements never share an event key. */
function bigRequest(block: number, count: number) {
	return guardedRequest(Array.from({ length: count }, (_, i) => [block * 100 + i, 1, 2n] as [number, number, bigint]))
}

/** Writes the registry, the vault, the policy and the ledger once. A reopened service reads these same files. */
async function prepare(dir: string): Promise<void> {
	const phrase = newMnemonic()
	const hd = HdRoot.fromEntropy(mnemonicToEntropyBytes(phrase))
	const keyring = new Keyring()
	keyring.load(hd, null)
	const body = addArray(emptyRegistry(keyring.pmAddress, keyring.attestorAddress), hd, ARRAY, 2, [CHAIN])
	saveRegistry(join(dir, 'registry.json'), signRegistry(keyring, body))
	keyring.wipe()
	hd.wipe()
	writeFileSync(join(dir, 'vault.json'), await createVaultJson(mnemonicToEntropyBytes(phrase), PASSWORD, 2 ** 12), { mode: 0o600 })
	writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, clients: { [CLIENT]: { arrays: { [ARRAY]: { chains: [CHAIN], maxInflightPerKey: 8, allow: [] } } } } }))
	const ledgerInstanceId = initializeClAdmission(dir, { ledgerId: LEDGER_ID })
	const config = {
		dataDir: dir,
		logDir: dir,
		adminSocket: join(dir, 'admin.sock'),
		policyFile: join(dir, 'policy.json'),
		rpc: {},
		chains: { [String(CHAIN)]: { rpcUrls: ['http://127.0.0.1:9'] } },
		gasKeeper: { enabled: false, intervalMs: 60000, chains: {} },
		clScopeStop: true,
		clAdmission: { ledgerId: LEDGER_ID, ledgerInstanceId },
		clAttemptSeal: true,
		clWithdrawBatch: true,
		clSignerPool: {
			clusterTopUp: false, client: CLIENT, keyArray: ARRAY, contract: CONTRACT, minWallets: 2, maxWallets: 2, growAtPending: 2,
			minGasBalanceWei: '1', maxGrantGasPriceWei: '20000000',
		},
		claimStopObservation: {
			client: CLIENT, array: ARRAY, chainId: CHAIN, projectionFile: join(dir, 'stop.json'), writerLeaseFile: join(dir, 'lease'),
			challengeSocket: join(dir, 'challenge.sock'), expectedUid: process.getuid!(), expectedGid: process.getgid!(),
		},
	}
	writeFileSync(join(dir, 'config.json'), JSON.stringify(config))
}

/** Opens a real unlocked service on the directory, with the scope stand-ins of this file installed. */
async function open(dir: string): Promise<SignerService> {
	const ingress = { isListening: () => true } as unknown as GuardedClIngress
	const svc = new SignerService(loadConfig(join(dir, 'config.json')), undefined, ingress)
	await svc.unlock(PASSWORD)
	const internal = svc as unknown as { clStop: { admissionGeneration(): string | null; withWork(scope: unknown, run: (work: ScopeWork) => unknown): Promise<unknown> } }
	internal.clStop.admissionGeneration = () => GEN
	internal.clStop.withWork = async (_scope: unknown, run: (work: ScopeWork) => unknown) => run(passThroughWork)
	return svc
}

type Internals = {
	clAdmission: {
		db: Db
		acceptJob(reservation: unknown, call: unknown, rows: unknown): void
		nextJobs(limit: number): { sequence: number; job: ClJobChild }[]
		beginSigning(reservation: ClReservation, wallet: string, nonce: number): void
		recordSigned(reservation: ClReservation, wallet: string, nonce: number, hash: string): void
		recordChildPayments(reservation: ClReservation, wallet: string, nonce: number, hash: string, provenKeys: readonly string[], skippedKeys: readonly string[], data: string,
			transaction: { chainId: number; from: string; to: string; nonce: number; value: string; data: string; hash: string }): unknown
		drainCrossKeyScan(): void
	}
	txm: { save(record: TxRecord, notifyTerminal?: boolean): void }
}

function dbOf(svc: SignerService): Db {
	return (svc as unknown as { clAdmission: { db: Db } }).clAdmission.db
}

/** Runs one row-changing statement and asserts that exactly one row changed, so a negative that changes nothing cannot pass silently. */
function exec1(db: Db, sql: string, ...a: unknown[]): void {
	const result = db.prepare(sql).run(...a)
	assert.equal(Number(result.changes), 1, `exactly one row changed: ${sql}`)
}

/** Accepts one settlement for a client without signing anything: the requests row and the cl_request_rows rows only. */
function acceptRaw(svc: SignerService, client: string, r: ReturnType<typeof guardedRequest>) {
	const internal = svc as unknown as Internals
	const call = { array: ARRAY, to: CONTRACT, data: r.data, sources: r.sources }
	const parent = { client, paymentKey: r.idempotencyKey, fingerprint: clJobFingerprint(call) }
	const rows = clJobSourceRows(call.data, call.sources).rows
	internal.clAdmission.acceptJob(parent, call, rows)
	return { parent, rows }
}

/**
 * Accepts one settlement, signs its child, records the payment (the rows named in `proven` become PAID, those in `skipped` SKIPPED) and
 * writes the mined record to the journal file. With no options every row is proven.
 */
async function acceptSignAndMine(svc: SignerService, r: ReturnType<typeof guardedRequest>, opts: { proven?: string[]; skipped?: string[] } = {}) {
	const internal = svc as unknown as Internals
	const { parent, rows } = acceptRaw(svc, CLIENT, r)
	const picked = internal.clAdmission.nextJobs(100).find(({ job }) => job.paymentKey === parent.paymentKey)
	assert.ok(picked, 'the accepted settlement queues one child')
	const child = picked.job
	const signer = Wallet.createRandom()
	const nonce = 91
	const call = { array: ARRAY, to: CONTRACT, data: r.data, sources: r.sources }
	const executedData = clChildCalldata(call.data, child.indexes, call.sources.map((row) => row.beneficiary))
	const raw = await signer.signTransaction({ chainId: CHAIN, nonce, to: CONTRACT, data: executedData, value: 0n, gasLimit: 500_000n, gasPrice: 1n })
	const hash = Transaction.from(raw).hash!
	internal.clAdmission.beginSigning(child, signer.address, nonce)
	internal.clAdmission.recordSigned(child, signer.address, nonce, hash)
	const eventKeys = rows.map((row) => row.eventKey)
	const proven = opts.proven ?? eventKeys
	internal.clAdmission.recordChildPayments(child, signer.address, nonce, hash, proven, opts.skipped ?? [], executedData,
		{ chainId: CHAIN, from: signer.address, to: CONTRACT, nonce, value: '0', data: executedData, hash })
	const now = new Date().toISOString()
	internal.txm.save({
		id: `${CHAIN}:${signer.address.toLowerCase()}:${nonce}`, client: CLIENT, array: ARRAY, chainId: CHAIN, from: signer.address, to: CONTRACT,
		data: executedData, value: '0', nonce, gasLimit: '500000', type: 0, gasPrice: '1', hash, hashes: [hash], raw, status: 'mined', resends: 0,
		createdAt: now, updatedAt: now, lastSentAt: Date.now(), idempotencyKey: child.childId, clReservation: child,
	} as unknown as TxRecord)
	return { parent, rows, hash, child, signer: signer.address }
}

type Mined = Awaited<ReturnType<typeof acceptSignAndMine>>

/** Writes one more journal record for the same key. The patch changes the reservation or the handoff marker of that record only. */
async function addRecordWith(svc: SignerService, mined: Mined, status: string, nonceValue: number,
	patch: { client?: string; paymentKey?: string; fingerprint?: string; handoffComplete?: boolean } = {}): Promise<void> {
	const internal = svc as unknown as Internals
	const hash = '0x' + nonceValue.toString(16).padStart(64, '0')
	const now = new Date().toISOString()
	const reservation = {
		...mined.child,
		client: patch.client ?? mined.child.client,
		paymentKey: patch.paymentKey ?? mined.child.paymentKey,
		fingerprint: patch.fingerprint ?? mined.child.fingerprint,
	}
	internal.txm.save({
		id: `${CHAIN}:${mined.signer.toLowerCase()}:${nonceValue}`, client: patch.client ?? CLIENT, array: ARRAY, chainId: CHAIN, from: mined.signer, to: CONTRACT,
		data: '0x', value: '0', nonce: nonceValue, gasLimit: '500000', type: 0, gasPrice: '1', hash, hashes: [hash], raw: '0x', status, resends: 0,
		createdAt: now, updatedAt: now, lastSentAt: Date.now(), idempotencyKey: mined.child.childId, clReservation: reservation,
		...(patch.handoffComplete === undefined ? {} : { clHandoffComplete: patch.handoffComplete }),
	} as unknown as TxRecord)
}

/** The seal request the signer receives for the original payment content. */
function sealRequest(r: ReturnType<typeof guardedRequest>, attempts: { nonce: string; signedAt: number; generation: string }[] = []) {
	return { keyArray: ARRAY, to: getAddress(CONTRACT), data: r.data, clSourceRows: r.sources, generation: GEN, attempts }
}

/** One nonce attempt in the shape the seal request takes: 48 lowercase hex digits, no 0x. */
function attemptOf(value: number, generation = GEN) {
	return { nonce: value.toString(16).padStart(48, '0'), signedAt: 1_700_000_000 + value, generation }
}

/** A seal answer after a register-then-scan run, as production does between requests. The first unknown only registers the scan. */
async function answerAfterScan(svc: SignerService, req: ReturnType<typeof sealRequest>) {
	const first = await svc.sealClAttempt(CLIENT, req, true)
	if (first.outcome !== 'unknown') return first
	;(svc as unknown as Internals).clAdmission.drainCrossKeyScan()
	return svc.sealClAttempt(CLIENT, req, true)
}

/** Opens a dir after one mined settlement and reopens it, so the journal and the ledger are read from disk. Nothing is sealed yet. */
async function settledDir(t: TestContext, prefix: string, opts: { proven?: string[]; skipped?: string[] } = {}, r = guardedRequest([[204, 1, 2n]])) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
	let svc: SignerService | undefined
	t.after(() => { svc?.stop(); rmSync(dir, { recursive: true, force: true }) })
	await prepare(dir)
	const first = await open(dir)
	const mined = await acceptSignAndMine(first, r, opts)
	first.stop()
	svc = await open(dir)
	return { dir, r, mined, svc: () => svc! }
}

function count(db: Db, sql: string): number {
	return (db.prepare(sql).get() as { c: number }).c
}

function ledgerNonces(svc: SignerService): number {
	return (dbOf(svc).prepare('SELECT count(*) AS c FROM request_nonces').get() as { c: number }).c
}

/** Row counts of every table an acceptance or a seal could touch, plus the journal's record count. A missing table counts as -1. */
const SNAP_TABLES = ['requests', 'preflights', 'jobs', 'children', 'cl_request_rows', 'events', 'request_nonces', 'paid_events', 'skipped_events',
	'migrated_holds', 'blocked_sources', 'cl_gas_limit_refusals', 'cl_request_row_conflicts']
function snapshot(svc: SignerService): Record<string, number> {
	const db = dbOf(svc)
	const out: Record<string, number> = {}
	for (const table of SNAP_TABLES) {
		try { out[table] = (db.prepare(`SELECT count(*) AS c FROM ${table}`).get() as { c: number }).c } catch { out[table] = -1 }
	}
	out.journalRecords = (svc as unknown as { txm: { records: Map<string, unknown> } }).txm.records.size
	return out
}

/** Counts every transaction signature this service makes, from now on. */
function countSignatures(svc: SignerService): { count: () => number } {
	const kr = (svc as unknown as { keyring: { signTransaction: (...a: unknown[]) => unknown } }).keyring
	let n = 0
	const original = kr.signTransaction.bind(kr)
	kr.signTransaction = (...a: unknown[]) => { n++; return original(...a) }
	return { count: () => n }
}

/**
 * A refused settled-key request. The first answer is unknown, the scan runs, and the second answer is unknown too. Every table and the
 * journal are the same before and after, crossKeyClear is false, and no transaction is signed.
 */
async function refused(svc: SignerService, req: ReturnType<typeof sealRequest>): Promise<void> {
	const before = snapshot(svc)
	const sig = countSignatures(svc)
	const first = await svc.sealClAttempt(CLIENT, req, true)
	assert.equal(first.outcome, 'unknown', 'the first answer is unknown, never accepted or sealed')
	assert.equal(first.crossKeyClear, false)
	;(svc as unknown as Internals).clAdmission.drainCrossKeyScan()
	const second = await svc.sealClAttempt(CLIENT, req, true)
	assert.equal(second.outcome, 'unknown', 'the answer after the scan is unknown, never accepted or sealed')
	assert.equal(second.crossKeyClear, false)
	assert.deepEqual(snapshot(svc), before, 'no row, nonce or journal record changes')
	assert.equal(sig.count(), 0, 'zero signatures')
}

// ---------------------------------------------------------------- P1 and the precondition probe (unchanged from the first failure record)

test('P1 real service: accept, sign, mine, close, reopen the same directory, recheck: accepted after the scan', async (t: TestContext) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kb121-p1-')))
	let svc: SignerService | undefined
	t.after(() => { svc?.stop(); rmSync(dir, { recursive: true, force: true }) })
	await prepare(dir)
	const r = guardedRequest([[204, 1, 2n]])
	const first = await open(dir)
	await acceptSignAndMine(first, r)
	first.stop()
	svc = await open(dir)
	const req = sealRequest(r)
	const registering = await svc.sealClAttempt(CLIENT, req, true)
	assert.equal(registering.outcome, 'unknown', 'the first recheck registers the cross-key scan and answers unknown')
	;(svc as unknown as Internals).clAdmission.drainCrossKeyScan()
	const answer = await svc.sealClAttempt(CLIENT, req, true)
	assert.equal(answer.outcome, 'accepted', 'after the scan, the settled key is accepted, not unknown')
	assert.equal(answer.crossKeyClear, false, 'an accepted answer writes no seal and reports no scan release')
})

test('P1 precondition probe: the journal holds this key and no cl-admission intent is pending before the recheck', async (t: TestContext) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kb121-probe-')))
	let svc: SignerService | undefined
	t.after(() => { svc?.stop(); rmSync(dir, { recursive: true, force: true }) })
	await prepare(dir)
	const r = guardedRequest([[204, 1, 2n]])
	const first = await open(dir)
	const mined = await acceptSignAndMine(first, r)
	first.stop()
	svc = await open(dir)
	const internal = svc as unknown as { txm: { hasClJournalHistory(client: string, key: string): boolean; clJournalTrustedNow(): boolean }; clStop: { hasIntent(name: string): boolean } }
	assert.equal(internal.txm.clJournalTrustedNow(), true, 'the reopened journal is trusted')
	assert.equal(internal.txm.hasClJournalHistory(CLIENT, mined.parent.paymentKey), true, 'the journal holds a record of this key (the old gate answers unknown here)')
	assert.equal(internal.clStop.hasIntent('cl-admission:' + mined.parent.paymentKey), false, 'no cl-admission intent is pending for this key')
})

// ---------------------------------------------------------------- N1: journal and row integrity

test('N1a untrusted journal: unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n1a-')
	const svc = s.svc()
	;(svc as unknown as { txm: { clJournalTrusted: boolean } }).txm.clJournalTrusted = false
	await refused(svc, sealRequest(s.r))
})

test('N1b torn journal line on disk: the reopened journal is untrusted (precondition), then unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n1b-')
	const journal = (s.svc() as unknown as { txm: { journalPath: string } }).txm.journalPath
	s.svc().stop()
	appendFileSync(journal, '{"id":"torn')
	const reopened = await open(s.dir)
	const trusted = (reopened as unknown as { txm: { clJournalTrustedNow(): boolean } }).txm.clJournalTrustedNow()
	assert.equal(trusted, false, 'a torn journal line makes the journal untrusted on reopen (precondition of N1b)')
	await refused(reopened, sealRequest(s.r))
	reopened.stop()
})

test('N1c malformed cl_request_rows row for this key: unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n1c-')
	const svc = s.svc()
	exec1(dbOf(svc), 'INSERT INTO cl_request_rows (client,payment_key,event_key,block_number,amount) VALUES (?,?,?,?,?)',
		CLIENT, s.r.idempotencyKey, 'not-a-hash', 1, '1')
	await refused(svc, sealRequest(s.r))
})

// ---------------------------------------------------------------- N2: fingerprint

test('N2a same key, a ledger requests row with another fingerprint: unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n2a-')
	const svc = s.svc()
	exec1(dbOf(svc), 'UPDATE requests SET fingerprint=? WHERE client=? AND payment_key=?', '0x' + 'ee'.repeat(32), CLIENT, s.r.idempotencyKey)
	await refused(svc, sealRequest(s.r))
})

test('N2b same key, a journal record with another fingerprint: unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n2b-')
	const svc = s.svc()
	await addRecordWith(svc, s.mined, 'mined', 93, { fingerprint: '0x' + 'ee'.repeat(32) })
	await refused(svc, sealRequest(s.r))
})

// ---------------------------------------------------------------- N3: another client holds the same key

test('N3a other client holds the same key in requests and ledger: unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n3a-')
	const svc = s.svc()
	acceptRaw(svc, OTHER_CLIENT, s.r)
	await refused(svc, sealRequest(s.r))
})

test('N3b other client holds the same key in the journal: unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n3b-')
	const svc = s.svc()
	await addRecordWith(svc, s.mined, 'mined', 94, { client: OTHER_CLIENT })
	await refused(svc, sealRequest(s.r))
})

// ---------------------------------------------------------------- N4: an event key owned by another key

test('N4a same client, a different key that holds one of the event keys: unknown after the scan', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n4a-')
	const svc = s.svc()
	acceptRaw(svc, CLIENT, guardedRequest([[204, 1, 2n], [205, 1, 2n]]))
	await refused(svc, sealRequest(s.r))
})

test('N4b other client, a different key that holds one of the event keys: unknown after the scan', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n4b-')
	const svc = s.svc()
	acceptRaw(svc, OTHER_CLIENT, guardedRequest([[204, 1, 2n], [206, 1, 2n]]))
	await refused(svc, sealRequest(s.r))
})

test('N4c the scan is clean, then another key takes an event key in the tail: unknown on the recheck', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n4c-')
	const svc = s.svc()
	const req = sealRequest(s.r)
	const registering = await svc.sealClAttempt(CLIENT, req, true)
	assert.equal(registering.outcome, 'unknown')
	;(svc as unknown as Internals).clAdmission.drainCrossKeyScan()
	acceptRaw(svc, CLIENT, guardedRequest([[204, 1, 2n], [207, 1, 2n]]))
	const before = snapshot(svc)
	const recheck = await svc.sealClAttempt(CLIENT, req, true)
	assert.equal(recheck.outcome, 'unknown', 'the tail row of another key refuses the settled answer')
	assert.equal(recheck.crossKeyClear, false)
	assert.deepEqual(snapshot(svc), before)
	assert.equal(ledgerNonces(svc), 0)
})

/** Writes an events row (the migrated ledger's owner table) for one event key, owned by the given client and key. Its requests row comes first. */
function insertOwnedEvent(svc: SignerService, eventKey: string, client: string, paymentKey: string): void {
	const db = dbOf(svc)
	db.prepare("INSERT OR IGNORE INTO requests (client,payment_key,fingerprint,state) VALUES (?,?,?,'queued')").run(client, paymentKey, '0x' + '01'.repeat(32))
	exec1(db, 'INSERT INTO events (event_key,block_number,amount,client,payment_key) VALUES (?,?,?,?,?)', eventKey, 204, '2', client, paymentKey)
}

test('N4d an event key of this key is owned by another key in the events ledger: unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n4d-')
	const svc = s.svc()
	insertOwnedEvent(svc, s.mined.rows[0].eventKey, CLIENT, 'vdr-settle:0x' + 'aa'.repeat(32))
	await refused(svc, sealRequest(s.r))
})

// ---------------------------------------------------------------- N5: a journal record still in flight, or a handoff not complete

for (const status of ['signed', 'delivering', 'sent', 'stuck'] as const) {
	test(`N5 a second record of this key in status ${status}: unknown, nothing written`, async (t: TestContext) => {
		const s = await settledDir(t, `kb121-n5-${status}-`)
		const svc = s.svc()
		await addRecordWith(svc, s.mined, status, 95)
		await refused(svc, sealRequest(s.r))
	})
}

test('N5 handoff not complete on the mined record: unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n5h-')
	const svc = s.svc()
	await addRecordWith(svc, s.mined, 'mined', 96, { handoffComplete: false })
	await refused(svc, sealRequest(s.r))
})

// ---------------------------------------------------------------- N6: terminal non-success records

for (const status of ['cancelled', 'reverted', 'rejected'] as const) {
	test(`N6 a second record of this key in terminal status ${status}: unknown, nothing written`, async (t: TestContext) => {
		const s = await settledDir(t, `kb121-n6-${status}-`)
		const svc = s.svc()
		await addRecordWith(svc, s.mined, status, 97)
		await refused(svc, sealRequest(s.r))
	})
}

test('N6 a key whose event is HELD (migrated_holds): unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n6h-')
	const svc = s.svc()
	insertOwnedEvent(svc, s.mined.rows[0].eventKey, CLIENT, s.r.idempotencyKey)
	exec1(dbOf(svc), 'INSERT INTO migrated_holds (event_key,tx_hash) VALUES (?,?)', s.mined.rows[0].eventKey, s.mined.hash)
	await refused(svc, sealRequest(s.r))
})

// ---------------------------------------------------------------- N7 and N8: partly paid, or a SKIPPED row

test('N7 partly paid: one of two rows is proven, the other is not: unknown, nothing written', async (t: TestContext) => {
	const r = guardedRequest([[301, 1, 2n], [302, 1, 2n]])
	const keys = clJobSourceRows(r.data, r.sources).rows.map((row) => row.eventKey)
	const s = await settledDir(t, 'kb121-n7-', { proven: [keys[0]] }, r)
	await refused(s.svc(), sealRequest(r))
})

test('N7b one child paid, the other child still in flight: unknown, nothing written', async (t: TestContext) => {
	const r = guardedRequest([[303, 1, 2n], [304, 1, 2n]])
	const keys = clJobSourceRows(r.data, r.sources).rows.map((row) => row.eventKey)
	const s = await settledDir(t, 'kb121-n7b-', { proven: [keys[0]] }, r)
	await addRecordWith(s.svc(), s.mined, 'sent', 98)
	await refused(s.svc(), sealRequest(r))
})

test('N8 a row is SKIPPED: unknown, nothing written (SKIPPED is never released)', async (t: TestContext) => {
	const r = guardedRequest([[311, 1, 2n], [312, 1, 2n]])
	const keys = clJobSourceRows(r.data, r.sources).rows.map((row) => row.eventKey)
	const s = await settledDir(t, 'kb121-n8-', { proven: [keys[0]], skipped: [keys[1]] }, r)
	await refused(s.svc(), sealRequest(r))
})

// ---------------------------------------------------------------- N9 and N10: ledger payment and hash

test('N9 the ledger holds the rows but the requests row is gone: unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n9-')
	const svc = s.svc()
	const db = dbOf(svc)
	db.exec('PRAGMA foreign_keys=OFF')
	exec1(db, 'DELETE FROM requests WHERE client=? AND payment_key=?', CLIENT, s.r.idempotencyKey)
	await refused(svc, sealRequest(s.r))
})

test('N10a ledger row not paid (result cleared): unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n10a-')
	const svc = s.svc()
	exec1(dbOf(svc), 'UPDATE cl_request_rows SET result=NULL, tx_hash=NULL WHERE client=? AND payment_key=?', CLIENT, s.r.idempotencyKey)
	await refused(svc, sealRequest(s.r))
})

test('N10b ledger row hash differs from every mined record of the key: unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n10b-')
	const svc = s.svc()
	exec1(dbOf(svc), 'UPDATE cl_request_rows SET tx_hash=? WHERE client=? AND payment_key=?', '0x' + 'ab'.repeat(32), CLIENT, s.r.idempotencyKey)
	await refused(svc, sealRequest(s.r))
})

// ---------------------------------------------------------------- N11: row count

test('N11a a row of the key is missing: unknown, nothing written', async (t: TestContext) => {
	const r = guardedRequest([[321, 1, 2n], [322, 1, 2n]])
	const s = await settledDir(t, 'kb121-n11a-', {}, r)
	const svc = s.svc()
	exec1(dbOf(svc), 'DELETE FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?', CLIENT, r.idempotencyKey, s.mined.rows[0].eventKey)
	await refused(svc, sealRequest(r))
})

test('N11b a duplicate row for the same event is refused by the primary key (schema-enforced)', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n11b-')
	const db = dbOf(s.svc())
	assert.throws(() => db.prepare('INSERT INTO cl_request_rows (client,payment_key,event_key,block_number,amount) VALUES (?,?,?,?,?)')
		.run(CLIENT, s.r.idempotencyKey, s.mined.rows[0].eventKey, 204, '1'), /UNIQUE|constraint/i)
})

test('N11c an extra row of this key with a new event key: unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n11c-')
	const svc = s.svc()
	exec1(dbOf(svc), 'INSERT INTO cl_request_rows (client,payment_key,event_key,block_number,amount) VALUES (?,?,?,?,?)',
		CLIENT, s.r.idempotencyKey, '0x' + '5e'.repeat(32), 999, '1')
	await refused(svc, sealRequest(s.r))
})

// ---------------------------------------------------------------- N12: the intent read

test('N12 cl-admission intent pending for the key: unknown, even though settled', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n12-')
	const svc = s.svc()
	;(svc as unknown as { clStop: { hasIntent(name: string): boolean } }).clStop.hasIntent = () => true
	await refused(svc, sealRequest(s.r))
})

test('N12 the intent read itself fails: the call throws, nothing is written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n12e-')
	const svc = s.svc()
	;(svc as unknown as { clStop: { hasIntent(name: string): boolean } }).clStop.hasIntent = () => { throw new Error('intent read failed') }
	const before = snapshot(svc)
	const sig = countSignatures(svc)
	await assert.rejects(() => svc.sealClAttempt(CLIENT, sealRequest(s.r), true), /intent read failed/)
	assert.deepEqual(snapshot(svc), before)
	assert.equal(sig.count(), 0)
})

// ---------------------------------------------------------------- N13: generation, readiness, STOP

test('N13a generation mismatch with the admission generation: unknown', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n13a-')
	await refused(s.svc(), { ...sealRequest(s.r), generation: '00000000-0000-4000-8000-000000000000' })
})

test('N13b the admission generation is empty (no open phase): unknown', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n13b-')
	const svc = s.svc()
	;(svc as unknown as { clStop: { admissionGeneration(): string | null } }).clStop.admissionGeneration = () => null
	await refused(svc, sealRequest(s.r))
})

test('N13c the identity is not ready-new: unknown', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n13c-')
	const svc = s.svc()
	exec1(dbOf(svc), "UPDATE identity SET provisioning_state='provisioning'")
	await refused(svc, sealRequest(s.r))
})

test('N13d the generation in the request is empty: the call is refused as invalid', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n13d-')
	const svc = s.svc()
	const before = snapshot(svc)
	await assert.rejects(() => svc.sealClAttempt(CLIENT, { ...sealRequest(s.r), generation: '' }, true), /invalid CL attempt seal request/)
	assert.deepEqual(snapshot(svc), before)
})

test('N13e STOP holds the scope: the stand-in refuses the way the scope lock refuses, the call throws, nothing is written (stand-in, not Linux live-lock evidence)', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n13e-')
	const svc = s.svc()
	;(svc as unknown as { clStop: { withWork(scope: unknown, run: unknown): Promise<unknown> } }).clStop.withWork = async () => { throw new Error(DENIED_STOP) }
	const before = snapshot(svc)
	await assert.rejects(() => svc.sealClAttempt(CLIENT, sealRequest(s.r), true), new RegExp(DENIED_STOP))
	assert.deepEqual(snapshot(svc), before)
})

// ---------------------------------------------------------------- N14: the proof read

test('N14a the payment proof read throws: unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n14a-')
	const svc = s.svc()
	;(svc as unknown as { getClPaymentProof: () => never }).getClPaymentProof = () => { throw new Error('proof read failed') }
	await refused(svc, sealRequest(s.r))
})

test('N14b the payment proof returns more rows than the key has: unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n14b-')
	const svc = s.svc()
	const real = (svc as unknown as { getClPaymentProof: (...a: unknown[]) => unknown }).getClPaymentProof.bind(svc)
	;(svc as unknown as { getClPaymentProof: (...a: unknown[]) => unknown }).getClPaymentProof = (...a: unknown[]) => {
		const proof = real(...a) as { rows: unknown[] }
		return { ...proof, rows: [...proof.rows, { eventKey: '0x' + '6f'.repeat(32), status: 'PAID', txHash: s.mined.hash }] }
	}
	await refused(svc, sealRequest(s.r))
})

test('N14c a gas-limit refusal exists for this key: unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n14c-')
	const svc = s.svc()
	exec1(dbOf(svc), 'INSERT INTO cl_gas_limit_refusals VALUES (?,?,?,?,?)',
		CLIENT, s.r.idempotencyKey, 'child-1', s.mined.child.fingerprint, JSON.stringify([s.mined.rows[0].eventKey]))
	await refused(svc, sealRequest(s.r))
})

// ---------------------------------------------------------------- N15: the cross-key scan

test('N15a the scan is still running (no drain): unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n15a-')
	const svc = s.svc()
	const req = sealRequest(s.r)
	const before = snapshot(svc)
	const first = await svc.sealClAttempt(CLIENT, req, true)
	const second = await svc.sealClAttempt(CLIENT, req, true)
	assert.equal(first.outcome, 'unknown')
	assert.equal(second.outcome, 'unknown', 'a running scan is never read as clear')
	assert.equal(second.crossKeyClear, false)
	assert.deepEqual(snapshot(svc), before)
	assert.equal(ledgerNonces(svc), 0)
})

test('N15b the scan failed: unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n15b-')
	const svc = s.svc()
	const req = sealRequest(s.r)
	await svc.sealClAttempt(CLIENT, req, true)
	;(svc as unknown as Internals).clAdmission.drainCrossKeyScan()
	for (const scan of (svc as unknown as { clAdmission: { crossKeys: Map<string, { status: string }> } }).clAdmission.crossKeys.values()) scan.status = 'error'
	const before = snapshot(svc)
	const outcome = await svc.sealClAttempt(CLIENT, req, true)
	assert.equal(outcome.outcome, 'unknown', 'a failed scan is never read as no match')
	assert.deepEqual(snapshot(svc), before)
	assert.equal(ledgerNonces(svc), 0)
})

test('N15c the scan result expired: unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n15c-')
	const svc = s.svc()
	const req = sealRequest(s.r)
	await svc.sealClAttempt(CLIENT, req, true)
	;(svc as unknown as Internals).clAdmission.drainCrossKeyScan()
	const realNow = Date.now
	const before = snapshot(svc)
	try {
		Date.now = () => realNow() + 60 * 60 * 1000
		const outcome = await svc.sealClAttempt(CLIENT, req, true)
		assert.equal(outcome.outcome, 'unknown', 'an expired scan result is never read as clear')
		assert.equal(outcome.crossKeyClear, false)
	} finally { Date.now = realNow }
	assert.deepEqual(snapshot(svc), before)
	assert.equal(ledgerNonces(svc), 0)
})

test('N15d the scan is over the tail limit: unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n15d-')
	const svc = s.svc()
	const req = sealRequest(s.r)
	await svc.sealClAttempt(CLIENT, req, true)
	;(svc as unknown as Internals).clAdmission.drainCrossKeyScan()
	const db = dbOf(svc)
	exec1(db, "INSERT INTO requests (client,payment_key,fingerprint,state) VALUES ('filler-tail','vdr-settle:filler-tail','0x' || lower(hex(randomblob(32))),'queued')")
	db.exec('BEGIN')
	try {
		for (let i = 0; i <= S1R_LIMITS.tailMaxRows; i++) {
			db.prepare('INSERT INTO cl_request_rows (client,payment_key,event_key,block_number,amount) VALUES (?,?,?,?,?)')
				.run('filler-tail', 'vdr-settle:filler-tail', '0x' + i.toString(16).padStart(64, '0'), 8_000_000 + i, '1')
		}
		db.exec('COMMIT')
	} catch (error) { db.exec('ROLLBACK'); throw error }
	assert.equal(count(db, "SELECT count(*) AS c FROM cl_request_rows WHERE client='filler-tail'"), S1R_LIMITS.tailMaxRows + 1, 'the filler tail is committed and over the limit')
	const before = snapshot(svc)
	const outcome = await svc.sealClAttempt(CLIENT, req, true)
	assert.equal(outcome.outcome, 'unknown', 'a tail over the limit is never read as clear')
	assert.deepEqual(snapshot(svc), before)
	assert.equal(ledgerNonces(svc), 0)
})

test('N15e the admission generation changes while the scan runs: unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n15e-')
	const svc = s.svc()
	const req = sealRequest(s.r)
	await svc.sealClAttempt(CLIENT, req, true)
	;(svc as unknown as { clStop: { admissionGeneration(): string | null } }).clStop.admissionGeneration = () => OTHER_GEN
	;(svc as unknown as Internals).clAdmission.drainCrossKeyScan()
	await refused(svc, req)
})

// ---------------------------------------------------------------- N16: switch, channel, client

test('N16a clAttemptSeal switched off: the original refusal', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n16a-')
	const svc = s.svc()
	;(svc as unknown as { config: { clAttemptSeal: boolean } }).config.clAttemptSeal = false
	await assert.rejects(() => svc.sealClAttempt(CLIENT, sealRequest(s.r), true), /CL attempt seal is unavailable/)
	assert.equal(ledgerNonces(svc), 0)
})

test('N16b not the trusted Unix channel: the original refusal', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n16b-')
	const svc = s.svc()
	await assert.rejects(() => svc.sealClAttempt(CLIENT, sealRequest(s.r), false), /CL attempt seal is unavailable/)
	assert.equal(ledgerNonces(svc), 0)
})

test('N16c not this signer client: the original refusal', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n16c-')
	const svc = s.svc()
	await assert.rejects(() => svc.sealClAttempt(OTHER_CLIENT, sealRequest(s.r), true), /CL attempt seal is unavailable/)
	assert.equal(ledgerNonces(svc), 0)
})

// ---------------------------------------------------------------- R1: a fresh key, R2: accepted with no ledger

test('R1 a fresh key never mined: the baseline is unknown with crossKeyClear true, then sealed with a nonce; an own row still hits the ordinary scan', async (t: TestContext) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kb121-r1-')))
	let svc: SignerService | undefined
	t.after(() => { svc?.stop(); rmSync(dir, { recursive: true, force: true }) })
	await prepare(dir)
	const fresh = guardedRequest([[310, 2, 3n]])
	svc = await open(dir)
	const registering = await svc.sealClAttempt(CLIENT, sealRequest(fresh, []), true)
	assert.equal(registering.outcome, 'unknown', 'a fresh key with no ledger row asks first')
	;(svc as unknown as Internals).clAdmission.drainCrossKeyScan()
	const baseline = await svc.sealClAttempt(CLIENT, sealRequest(fresh, []), true)
	assert.equal(baseline.outcome, 'unknown', 'the empty-attempts baseline is always unknown')
	assert.equal(baseline.crossKeyClear, true, 'after a clean scan the baseline reports crossKeyClear true')
	// The empty-attempts baseline removes its own clear result, so a sealing request registers a scan first, then answers after it.
	const sealed = await answerAfterScan(svc, sealRequest(fresh, [attemptOf(7)]))
	assert.equal(sealed.outcome, 'sealed', 'with one nonce the fresh key is sealed as before')
	assert.equal(ledgerNonces(svc), 1, 'the seal writes its one nonce')
	// The own rows of this key still count as a hit in the ordinary (non-settled) scan.
	acceptRaw(svc, CLIENT, fresh)
	const ledger = (svc as unknown as { clAdmission: { crossKeyClear(instanceId: string, input: unknown, keys: readonly string[], settled: boolean): string | null } }).clAdmission
	const instance = (dbOf(svc).prepare('SELECT instance_id AS i FROM identity').get() as { i: string }).i
	const ordinaryInput = { client: CLIENT, paymentKey: fresh.idempotencyKey, fingerprint: clJobFingerprint({ array: ARRAY, to: CONTRACT, data: fresh.data, sources: fresh.sources }), generation: GEN }
	const keys = clJobSourceRows(fresh.data, fresh.sources).rows.map((row) => row.eventKey)
	assert.equal(ledger.crossKeyClear(instance, ordinaryInput, keys, false), null, 'registering the ordinary scan answers null')
	;(svc as unknown as Internals).clAdmission.drainCrossKeyScan()
	assert.equal(ledger.crossKeyClear(instance, ordinaryInput, keys, false), null, 'an own row still counts as a hit in the ordinary scan')
})

test('R2 accepted but no ledger history: unchanged, accepted with no nonce written', async (t: TestContext) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kb121-r2-')))
	let svc: SignerService | undefined
	t.after(() => { svc?.stop(); rmSync(dir, { recursive: true, force: true }) })
	await prepare(dir)
	const r = guardedRequest([[330, 1, 2n]])
	svc = await open(dir)
	acceptRaw(svc, CLIENT, r)
	const answer = await svc.sealClAttempt(CLIENT, sealRequest(r, [attemptOf(8)]), true)
	assert.equal(answer.outcome, 'accepted', 'the requests row with the same fingerprint is accepted as before')
	assert.equal(ledgerNonces(svc), 0)
})

// ---------------------------------------------------------------- P4 and P5: lost reply, restarts

test('P4 lost reply: a settled key with an unsealed attempt is accepted and writes no nonce', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-p4-')
	const svc = s.svc()
	const answer = await answerAfterScan(svc, sealRequest(s.r, [attemptOf(5)]))
	assert.equal(answer.outcome, 'accepted')
	assert.equal(ledgerNonces(svc), 0, 'the accepted answer writes no nonce')
})

test('P5 two consecutive restarts of the same directory: the same accepted answer', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-p5-')
	const a = await answerAfterScan(s.svc(), sealRequest(s.r))
	s.svc().stop()
	const second = await open(s.dir)
	const b = await answerAfterScan(second, sealRequest(s.r))
	second.stop()
	const third = await open(s.dir)
	const c = await answerAfterScan(third, sealRequest(s.r))
	third.stop()
	assert.equal(a.outcome, 'accepted')
	assert.equal(b.outcome, 'accepted')
	assert.equal(c.outcome, 'accepted')
})

// ---------------------------------------------------------------- P2: four settled keys and one new key, asked every second, no manual drain

test('P2 four settled keys (16, 16, 16, 12 rows) and one new key are asked every second; the production scan alone advances; the four are accepted within 45 seconds and the new key then proceeds', async (t: TestContext) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kb121-p2-')))
	let svc: SignerService | undefined
	t.after(() => { svc?.stop(); rmSync(dir, { recursive: true, force: true }) })
	await prepare(dir)
	const sizes = [16, 16, 16, 12]
	const settled = sizes.map((count, i) => bigRequest(400 + i, count))
	const first = await open(dir)
	for (const r of settled) await acceptSignAndMine(first, r)
	first.stop()
	svc = await open(dir)
	// The new key is never accepted: it has no requests row and no ledger row.
	const fresh = bigRequest(450, 3)
	const acceptedAt = new Array<number | undefined>(settled.length)
	let sealedAt: number | undefined
	const start = Date.now()
	for (let second = 0; second <= 45 && (acceptedAt.some((v) => v === undefined) || sealedAt === undefined); second++) {
		for (let i = 0; i < settled.length; i++) {
			if (acceptedAt[i] !== undefined) continue
			const answer = await svc.sealClAttempt(CLIENT, sealRequest(settled[i]), true)
			if (answer.outcome === 'accepted') acceptedAt[i] = Math.round((Date.now() - start) / 1000)
			else assert.equal(answer.outcome, 'unknown', 'a settled key is never sealed, and never refused as anything else')
		}
		if (sealedAt === undefined) {
			const answer = await svc.sealClAttempt(CLIENT, sealRequest(fresh, [attemptOf(11)]), true)
			if (answer.outcome === 'sealed') sealedAt = Math.round((Date.now() - start) / 1000)
			else assert.equal(answer.outcome, 'unknown', 'the new key is only ever unknown until its scan is clean')
		}
		await new Promise((resolve) => setTimeout(resolve, 1000))
	}
	assert.ok(acceptedAt.every((v) => v !== undefined && v <= 45), `all four settled keys accepted within 45 seconds: ${JSON.stringify(acceptedAt)}`)
	assert.ok(sealedAt !== undefined && sealedAt <= 45, `the new key sealed within 45 seconds: ${sealedAt}`)
	assert.equal(ledgerNonces(svc), 1, 'the new key wrote its one nonce')
})

// ---------------------------------------------------------------- R4: query plans of the new settled-branch statements

test('R4 query plans of the three new settled-branch statements have no full-table scan', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-r4-')
	const db = dbOf(s.svc())
	const plan = (sql: string, ...a: unknown[]) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...a) as { detail: string }[]).map((r) => r.detail).join(' | ')
	const keys = ['0x' + '01'.repeat(32), '0x' + '02'.repeat(32)]
	const marks = keys.map(() => '?').join(',')
	const owners = plan(`SELECT client,payment_key FROM events WHERE event_key IN (${marks})`, ...keys)
	const tail = plan(`SELECT client,payment_key FROM cl_request_rows WHERE rowid>? AND event_key IN (${marks})`, 1, ...keys)
	const oldTail = plan(`SELECT 1 FROM cl_request_rows WHERE rowid>? AND event_key IN (${marks}) LIMIT 1`, 1, ...keys)
	const own = plan('SELECT client,payment_key FROM cl_request_rows WHERE rowid=?', 1)
	console.log(`R4 owners: ${owners}`)
	console.log(`R4 tail: ${tail}`)
	console.log(`R4 oldTail: ${oldTail}`)
	console.log(`R4 own: ${own}`)
	const fullScan = (p: string) => /SCAN (?:cl_request_rows|events)(?! USING)/.test(p)
	assert.equal(fullScan(tail), false, 'the settled tail is a rowid range, not a full scan')
	assert.equal(fullScan(own), false, 'the own-row lookup is a rowid point read')
	assert.match(owners, /SEARCH events/, 'the owners lookup is a primary-key search on events')
})

// ---------------------------------------------------------------- KB-121 ruling 4: cases where the settled gate is the only remaining guard

/**
 * Gives every row of a settled key PAID evidence in the migrated ledger too, with the given hash per row. The payment proof then answers from
 * the ledger alone and does not read the journal, so only the settled gate itself still compares the journal with the rows.
 */
function addMigratedPaid(svc: SignerService, r: ReturnType<typeof guardedRequest>, mined: Mined, hashes: readonly string[]): void {
	assert.equal(hashes.length, mined.rows.length, 'one hash per row')
	const db = dbOf(svc)
	mined.rows.forEach((row, i) => {
		insertOwnedEvent(svc, row.eventKey, CLIENT, r.idempotencyKey)
		exec1(db, 'INSERT INTO paid_events (event_key,tx_hash) VALUES (?,?)', row.eventKey, hashes[i])
		exec1(db, "UPDATE cl_request_rows SET source='legacy_settled', tx_hash=? WHERE client=? AND payment_key=? AND event_key=?",
			hashes[i], CLIENT, r.idempotencyKey, row.eventKey)
	})
}

/** The premise of a case below: the payment proof alone says SETTLED, so a refusal can only come from the settled gate. */
function assertProofSettled(svc: SignerService, r: ReturnType<typeof guardedRequest>, mined: Mined): void {
	const proof = svc.getClPaymentProof(CLIENT, { paymentKey: r.idempotencyKey, requestFingerprint: mined.parent.fingerprint }, true)
	assert.equal(proof.status, 'SETTLED', 'premise: the payment proof alone does not refuse this key')
}

/** Rewrites the key's one and only journal record with another status. The record count stays the same. */
function setOnlyRecordStatus(svc: SignerService, r: ReturnType<typeof guardedRequest>, mined: Mined, status: string): void {
	const internal = svc as unknown as Internals & { txm: { records: Map<string, TxRecord> } }
	const own = () => [...internal.txm.records.values()].filter((record) => record.clReservation?.paymentKey === r.idempotencyKey)
	assert.equal(own().length, 1, 'premise: this key has exactly one journal record')
	internal.txm.save({ ...own()[0], status } as unknown as TxRecord)
	assert.equal(own().length, 1)
	assert.equal(own()[0].status, status)
	assert.equal(own()[0].hash, mined.hash)
}

test('P6 control: migrated paid evidence with the mined hash is accepted, so the refusals below come from the one changed fact', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-p6-')
	const svc = s.svc()
	addMigratedPaid(svc, s.r, s.mined, [s.mined.hash])
	assertProofSettled(svc, s.r, s.mined)
	assert.equal((await answerAfterScan(svc, sealRequest(s.r))).outcome, 'accepted')
})

for (const status of ['signed', 'delivering', 'sent', 'stuck', 'cancelled', 'reverted', 'rejected'] as const) {
	test(`N6s the only journal record of this key is ${status} while the ledger says PAID: unknown, nothing written`, async (t: TestContext) => {
		const s = await settledDir(t, `kb121-n6s-${status}-`)
		const svc = s.svc()
		addMigratedPaid(svc, s.r, s.mined, [s.mined.hash])
		setOnlyRecordStatus(svc, s.r, s.mined, status)
		assertProofSettled(svc, s.r, s.mined)
		await refused(svc, sealRequest(s.r))
	})
}

test('N5h2 handoff not complete: the journal side alone already gives no settled hashes', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n5h2-')
	const svc = s.svc()
	const txm = (svc as unknown as { txm: { clSettledRecordHashes(client: string, key: string, fingerprint: string): ReadonlySet<string> | null } }).txm
	assert.deepEqual([...txm.clSettledRecordHashes(CLIENT, s.r.idempotencyKey, s.mined.parent.fingerprint)!], [s.mined.hash.toLowerCase()], 'control')
	await addRecordWith(svc, s.mined, 'mined', 96, { handoffComplete: false })
	assert.equal(txm.clSettledRecordHashes(CLIENT, s.r.idempotencyKey, s.mined.parent.fingerprint), null)
	await refused(svc, sealRequest(s.r))
})

test('N10c every ledger table agrees on a hash that is not in the journal: unknown, nothing written', async (t: TestContext) => {
	const s = await settledDir(t, 'kb121-n10c-')
	const svc = s.svc()
	const foreign = '0x' + 'cd'.repeat(32)
	addMigratedPaid(svc, s.r, s.mined, [foreign])
	exec1(dbOf(svc), 'UPDATE children SET hash=? WHERE client=? AND payment_key=? AND child_id=?', foreign, CLIENT, s.r.idempotencyKey, s.mined.child.childId)
	assertProofSettled(svc, s.r, s.mined)
	await refused(svc, sealRequest(s.r))
})

for (const swapped of [false, true]) {
	test(`N10d two mined children, each row ${swapped ? 'carries the hash of the other child: unknown, nothing written' : 'carries its own hash: accepted (control)'}`, async (t: TestContext) => {
		const r = guardedRequest([[341, 1, 2n], [342, 1, 2n]])
		const s = await settledDir(t, `kb121-n10d-${swapped ? 'swap' : 'own'}-`, {}, r)
		const svc = s.svc()
		const db = dbOf(svc)
		const secondNonce = 92
		await addRecordWith(svc, s.mined, 'mined', secondNonce)
		const secondHash = '0x' + secondNonce.toString(16).padStart(64, '0')
		exec1(db, "UPDATE children SET indexes='[0]' WHERE client=? AND payment_key=? AND child_id=?", CLIENT, r.idempotencyKey, s.mined.child.childId)
		exec1(db, "INSERT INTO children (client,payment_key,child_id,indexes,state,wallet,nonce,hash) VALUES (?,?,?,'[1]','paid',?,?,?)",
			CLIENT, r.idempotencyKey, s.mined.child.childId + '-second', s.mined.signer.toLowerCase(), secondNonce, secondHash)
		addMigratedPaid(svc, r, s.mined, swapped ? [secondHash, s.mined.hash] : [s.mined.hash, secondHash])
		assertProofSettled(svc, r, s.mined)
		if (swapped) await refused(svc, sealRequest(r))
		else assert.equal((await answerAfterScan(svc, sealRequest(r))).outcome, 'accepted')
	})
}
