import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AuditLog } from '../src/audit'
import { ClScopeStop } from '../src/clScopeStop'
import { Keyring } from '../src/keyring'
import { CL_GUARDED_SELECTOR } from '../src/clAdmission'
import { TxManager } from '../src/txManager'

// The tick reads the CL stop state at most once per tick for terminal CL records; the locked recheck still reads it live.
const coverage = async () => ({ pending: 0, unknown: 0 })
const ADDR = (n: number) => '0x' + n.toString(16).padStart(40, '0')
const HASH = (n: number) => '0x' + n.toString(16).padStart(64, '0')
type Opts = { keyed?: boolean; status?: string; stopped?: boolean }

async function fixture(t: { after(fn: () => void): void }, count: number, opts: Opts = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'signer-tick-once-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const fence = new ClScopeStop(dir)
	const stateFile = join(dir, 'cl-scope-stop', 'state.json')
	// flock is Linux-only, so the open state is written directly; admissionGeneration() reads only this file.
	writeFileSync(stateFile, JSON.stringify({ generation: randomUUID(), phase: opts.stopped ? 'requested' : 'open' }))
	const txm = new TxManager({ 224422: { rpcUrls: ['http://127.0.0.1:1'], receiptPollMs: 2000 } }, new Keyring(),
		new AuditLog(join(dir, 'audit.jsonl')), { send() {} }, join(dir, 'txjournal.jsonl'), 1, fence, undefined, { compactAtBytes: Number.POSITIVE_INFINITY })
	for (let i = 0; i < count; i++) {
		(txm as unknown as { records: Map<string, unknown> }).records.set('rec-' + i, {
			id: 'rec-' + i, client: ADDR(i + 1), chainId: 224422, to: '0x' + '11'.repeat(20), data: CL_GUARDED_SELECTOR + '00'.repeat(64),
			hash: HASH(i + 1), hashes: [HASH(i + 1)], status: opts.status ?? 'mined', feeWei: 0n, feeSettled: true, clHandoffComplete: true,
			clReservation: { client: '0x' + '22'.repeat(20), paymentKey: 'pk-' + i, fingerprint: 'fp-' + i, childId: 'ch-' + i },
			idempotencyKey: opts.keyed ? 'idem-' + i : undefined,
		})
	}
	const counts = { generation: 0, track: 0 }
	const realGen = fence.admissionGeneration.bind(fence)
	fence.admissionGeneration = () => { counts.generation += 1; return realGen() }
	// track() is stubbed to count invocations only: its own live stop read would otherwise mix into the tick's count.
	const tm = txm as unknown as { track: (...a: unknown[]) => Promise<void>; tick: () => Promise<void> }
	tm.track = async () => { counts.track += 1 }
	const setPhase = (phase: string) => writeFileSync(stateFile, JSON.stringify({ generation: randomUUID(), phase }))
	return { fence, counts, tick: () => tm.tick(), setPhase }
}

test('1. a tick reads the stop state once for 20,000 terminal CL records', async (t) => {
	const { counts, tick } = await fixture(t, 20000)
	await tick()
	assert.equal(counts.generation, 1, 'stop state must be read once per tick')
	assert.equal(counts.track, 0, 'open fence: terminal records with settled fee are skipped, as before')
})

test('2. non-terminal (paid) CL records do not read the stop state for the terminal check', async (t) => {
	const { counts, tick } = await fixture(t, 50, { status: 'paid' })
	await tick()
	assert.equal(counts.generation, 0)
	assert.equal(counts.track, 0)
})

test('3. while stopped, terminal CL records are handled as before (each one reaches track)', async (t) => {
	const { counts, tick } = await fixture(t, 40, { stopped: true })
	await tick()
	assert.equal(counts.generation, 1)
	assert.equal(counts.track, 40)
})

test('4. one failed read (null) is shared by the whole tick', async (t) => {
	const { fence, counts, tick } = await fixture(t, 40)
	const open = fence.admissionGeneration.bind(fence)
	let first = true
	fence.admissionGeneration = () => { counts.generation += 1; if (first) { first = false; return null } return open() }
	await tick()
	assert.equal(counts.generation, 1)
	assert.equal(counts.track, 40, 'one null read applies to all terminal records in this tick')
})

test('5. a stop that lands between ticks is applied at the next tick, and a resume is seen at the next tick', async (t) => {
	const { counts, tick, setPhase } = await fixture(t, 30)
	await tick()
	assert.equal(counts.track, 0)
	setPhase('requested')
	await tick()
	assert.equal(counts.track, 30, 'stop applied on the next tick')
	setPhase('open')
	const before = counts.track
	await tick()
	assert.equal(counts.track, before, 'resume: open fence skips terminal records again')
	assert.equal(counts.generation, 3)
})

test('6. keyed terminal CL records under stop: the locked recheck still reads the stop state live', async (t) => {
	const { counts, tick } = await fixture(t, 25, { keyed: true, stopped: true })
	await tick()
	assert.equal(counts.generation, 1 + 25, 'one cached read in the tick, plus one live read per locked recheck')
	assert.equal(counts.track, 25)
})

// Tests 7–9 run the real track(). They count every broadcast and every signature, and compare the record map before and after.
// The records carry no raw signed bytes, so the stopped recovery path returns at its first guard without any RPC.
type RealOpts = { keyed?: boolean; count: number; firstRead?: 'open-then-stop' | 'failed' | 'open' }
async function realFixture(t: { after(fn: () => void): void }, o: RealOpts) {
	const dir = mkdtempSync(join(tmpdir(), 'signer-tick-real-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const fence = new ClScopeStop(dir)
	const stateFile = join(dir, 'cl-scope-stop', 'state.json')
	writeFileSync(stateFile, JSON.stringify({ generation: randomUUID(), phase: 'open' }))
	const keyring = new Keyring()
	const counts = { generation: 0, send: 0, sign: 0 }
	const keyringAny = keyring as unknown as { signTransaction: (...a: unknown[]) => never }
	keyringAny.signTransaction = () => { counts.sign += 1; throw new Error('signing is not allowed in this test') }
	const txm = new TxManager({ 224422: { rpcUrls: ['http://127.0.0.1:1'], receiptPollMs: 2000 } }, keyring,
		new AuditLog(join(dir, 'audit.jsonl')), { send() {} }, join(dir, 'txjournal.jsonl'), 1, fence, undefined, { compactAtBytes: Number.POSITIVE_INFINITY })
	const tm = txm as unknown as Record<string, (...a: unknown[]) => unknown> & { records: Map<string, unknown>; tick: () => Promise<void> }
	for (const name of ['sendWithin', 'broadcastOrRecover', 'broadcastOnce', 'broadcastClCancel']) {
		const original = tm[name]!.bind(txm)
		tm[name] = (...a: unknown[]) => { counts.send += 1; return original(...a) }
	}
	for (let i = 0; i < o.count; i++) {
		tm.records.set('rec-' + i, {
			id: 'rec-' + i, client: ADDR(i + 1), chainId: 224422, to: '0x' + '11'.repeat(20), data: CL_GUARDED_SELECTOR + '00'.repeat(64),
			hash: HASH(i + 1), hashes: [HASH(i + 1)], status: 'mined', feeWei: 0n, feeSettled: true, clHandoffComplete: true,
			clReservation: { client: '0x' + '22'.repeat(20), paymentKey: 'pk-' + i, fingerprint: 'fp-' + i, childId: 'ch-' + i },
			idempotencyKey: o.keyed ? 'idem-' + i : undefined,
		})
	}
	const snapshot = () => JSON.stringify([...tm.records.entries()], (_k, v) => (typeof v === 'bigint' ? v.toString() : v))
	const before = snapshot()
	const realGen = fence.admissionGeneration.bind(fence)
	const setPhase = (phase: string) => writeFileSync(stateFile, JSON.stringify({ generation: randomUUID(), phase }))
	fence.admissionGeneration = () => {
		counts.generation += 1
		const n = counts.generation
		if (o.firstRead === 'failed' && n === 1) return null
		if (o.firstRead === 'open-then-stop' && n === 1) { const v = realGen(); setPhase('requested'); return v }
		return realGen()
	}
	return { counts, tick: () => tm.tick(), setPhase, unchanged: () => snapshot() === before }
}

test('7. keyless terminal CL records, stop lands during a tick: no broadcast, no signature, no record change; the stop holds on the next tick', async (t) => {
	const { counts, tick, unchanged } = await realFixture(t, { count: 40, firstRead: 'open-then-stop' })
	await tick()
	assert.equal(counts.generation, 1, 'one cached read in the tick; the cached open value skips every terminal record')
	assert.equal(counts.send, 0)
	assert.equal(counts.sign, 0)
	assert.ok(unchanged(), 'records are unchanged after the tick')
	await tick()
	assert.equal(counts.generation, 1 + 1 + 40, 'next tick: one cached read, then one live read in track() per keyless record')
	assert.equal(counts.send, 0)
	assert.equal(counts.sign, 0)
	assert.ok(unchanged(), 'records are unchanged after the stopped tick')
})

test('8. keyless terminal CL records, one failed read shared by the tick: no broadcast, no signature, no record change', async (t) => {
	const { counts, tick, unchanged } = await realFixture(t, { count: 40, firstRead: 'failed' })
	await tick()
	assert.equal(counts.generation, 1 + 40, 'one cached read in the tick, plus one live read in track() per keyless record')
	assert.equal(counts.send, 0)
	assert.equal(counts.sign, 0)
	assert.ok(unchanged(), 'records are unchanged after the tick')
})

test('9. keyed terminal CL records, failed cached read: the locked recheck reads live and finds the fence open; no broadcast, no signature, no record change', async (t) => {
	const { counts, tick, unchanged } = await realFixture(t, { count: 25, keyed: true, firstRead: 'failed' })
	await tick()
	assert.equal(counts.generation, 1 + 25, 'one cached read, plus one live read per locked recheck')
	assert.equal(counts.send, 0)
	assert.equal(counts.sign, 0)
	assert.ok(unchanged(), 'records are unchanged after the tick')
})
