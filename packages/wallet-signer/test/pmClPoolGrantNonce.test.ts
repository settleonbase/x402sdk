import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, chmodSync, chownSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Interface, Transaction, Wallet, getCreateAddress } from 'ethers'
import type { Alerter } from '../src/alerts'
import type { AuditLog } from '../src/audit'
import { assertClaimStopActive } from '../src/claimStopObservation'
import { ClScopeStop, type ScopeWork } from '../src/clScopeStop'
import type { Keyring } from '../src/keyring'
import { PM_REWARD_LIB_OPERATION, PM_VDR_IMPLEMENTATION_OPERATION, type FixedPmOperation } from '../src/pmRewardLibCreate'
import { PM_VDR_UPGRADE_OPERATION, VDR_NEXT_IMPLEMENTATION, VDR_PROXY, VDR_UPGRADE_CALLDATA } from '../src/pmVdrUpgrade'
import { REWARD_LIB_INITCODE } from '../src/rewardLibInitcode'
import { VDR_IMPLEMENTATION_INITCODE } from '../src/vdrImplementationInitcode'
import { TxManager, type SendRequest, type TxRecord } from '../src/txManager'

const pm = new Wallet('0x' + '51'.repeat(32))
const payee = '0x1000000000000000000000000000000000000001'
const otherPayee = '0x1000000000000000000000000000000000000002'
const abi = new Interface(['function addRedeemAdmin(address)', 'event Upgraded(address indexed implementation)'])
const chainId = 224422
const runtime = '0x6001'
const runtimeSha = createHash('sha256').update(Buffer.from(runtime.slice(2), 'hex')).digest('hex')
const coverage = async () => ({ pending: 0, unknown: 0 })
const linux = { skip: process.platform !== 'linux', timeout: 20000 }
const noop = () => undefined

function grant(candidate = payee): SendRequest {
	return {
		client: 'cl-pool-redeem-admin', method: 'clPool.addRedeemAdmin', array: 'PM', chainId,
		to: VDR_PROXY, from: pm.address, candidates: [pm.address], value: 0n,
		data: abi.encodeFunctionData('addRedeemAdmin', [candidate]), clPoolGrantCandidate: candidate,
		maxGas: 150_000n, gasLimit: 50_000n, maxGasPriceWei: 20n, maxInflightPerKey: 1,
		idempotencyKey: `cl-redeem-admin:${chainId}:${VDR_PROXY.toLowerCase()}:${candidate.toLowerCase()}`,
	}
}

function fixed(operation: FixedPmOperation, nonce: number, data: string) {
	const isUpgrade = operation === PM_VDR_UPGRADE_OPERATION
	const address = isUpgrade ? VDR_NEXT_IMPLEMENTATION : getCreateAddress({ from: pm.address, nonce })
	const to = isUpgrade ? VDR_PROXY : null
	const tx = Transaction.from({ chainId, nonce, type: 2, to, data, value: 0, gasLimit: 1_000_000, maxFeePerGas: 5, maxPriorityFeePerGas: 1 })
	tx.signature = pm.signingKey.sign(tx.unsignedHash)
	const hash = tx.hash!
	const row: TxRecord = {
		id: `${chainId}:${pm.address.toLowerCase()}:${nonce}`, client: operation, array: 'PM',
		chainId, from: pm.address, to: to ?? '', data: '', value: '0', nonce, gasLimit: '1000000',
		type: 2, hash, hashes: [hash], raw: '', status: 'stuck', resends: 0, createdAt: '', updatedAt: '', lastSentAt: 0,
		rewardLib: { phase: 'signed', expectedCreate: address, unsignedHash: tx.unsignedHash,
			ticketId: 'test', stopGeneration: 'test', operator: 'test', instance: 'test', evidenceSha256: 'f'.repeat(64), approvedAt: 1, expiresAt: 2 },
	}
	const blockNumber = 100 + nonce
	const blockHash = '0x' + nonce.toString(16).padStart(64, '0')
	return { tx, row, address, hash, nonce, blockNumber, blockHash, codeBytes: 2, codeSha256: runtimeSha }
}

/** Stands in for the flock-based fence where the test does not need real STOP state (no /usr/bin/flock on every host). */
const workStop = () => ({
	withWork: async <T>(_route: unknown, callback: (work?: ScopeWork) => T | Promise<T>) =>
		callback({ effect: async <R>(_key: string, invoke: () => R | Promise<R>) => invoke() } as unknown as ScopeWork),
}) as unknown as ClScopeStop

async function fixture(t: TestContext, setup = true, real = true) {
	const dir = mkdtempSync(join(tmpdir(), 'cl-pool-pm-proven-nonce-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const fence = real ? new ClScopeStop(dir) : workStop()
	if (real) {
		const held = await fence.request(coverage)
		assert(held.generation)
		await fence.release(held.generation, coverage)
	}
	const journal = join(dir, 'journal')
	const archives = [join(dir, 'reward.signed'), join(dir, 'implementation.signed'), join(dir, 'upgrade.signed')]
	const rewardLib = fixed(PM_REWARD_LIB_OPERATION, 10, REWARD_LIB_INITCODE)
	const implementation = fixed(PM_VDR_IMPLEMENTATION_OPERATION, 11, VDR_IMPLEMENTATION_INITCODE)
	const upgrade = fixed(PM_VDR_UPGRADE_OPERATION, 12, VDR_UPGRADE_CALLDATA)
	const proofs = [rewardLib, implementation, upgrade]
	if (setup) {
		proofs.forEach(({ tx, row }, i) => {
			writeFileSync(archives[i]!, tx.serialized + '\n', { mode: 0o600 })
			writeFileSync(archives[i]! + '.claim', '', { mode: 0o600 })
			appendFileSync(journal, JSON.stringify(row) + '\n', { mode: 0o600 })
		})
	}
	const state = { signs: 0, deliveries: 0, chain: chainId, latest: 13, pending: 13, final: 120,
		fail: false, wrongReceipt: false, wrongCode: false, wrongEvent: false, wrongInput: false,
		wrongBlock: false, wrongCreationNonce: false, wrongCreationBlock: false, tooExpensive: false, authorizedStop: true, hasPmRole: true, malformedNonce: false,
		shiftAfterFirstRead: false, pendingReads: 0, lastTransaction: undefined as Transaction | undefined }
	const knownLater = new Map<string, { tx: Transaction; blockNumber: number; blockHash: string }>()
	const find = (hash: string) => proofs.find((p) => p.hash === hash) ?? knownLater.get(hash)
	function start(stop = fence, Impl: typeof TxManager = TxManager) {
		const key = {
			unlocked: true, info: () => ({ role: state.hasPmRole ? 'pm' : 'operator' }),
			signTransaction: (from: string, tx: Transaction) => {
				assert.equal(from, pm.address)
				state.signs++
				tx.signature = pm.signingKey.sign(tx.unsignedHash)
				return tx.serialized
			},
		}
		const manager = new Impl({ [chainId]: { rpcUrls: ['http://127.0.0.1:1'] } }, key as unknown as Keyring,
			{ write: noop } as unknown as AuditLog, { send: noop } as unknown as Alerter, journal, 0, stop,
			{ archive: archives[0]!, implementationArchive: archives[1]!, upgradeArchive: archives[2]!,
				testOnlyFrom: pm.address, testOnlyPoolTerminals: { rewardLib, implementation, upgrade } })
		manager.setClAdmission(undefined, () => ({
			recheck: async () => { if (!state.authorizedStop) throw new Error('fixture canonical STOP') }, close: noop,
		}))
		const provider = manager.provider(chainId)
		Object.assign(provider, {
			call: async () => '0x',
			getFeeData: async () => ({ maxFeePerGas: 5n, maxPriorityFeePerGas: 1n, gasPrice: state.tooExpensive ? 100n : 4n }),
			getBalance: async () => 10_000_000n,
			getTransactionCount: async (_: string, tag: string) => tag === 'latest' ? state.latest : state.pending,
			send: async (method: string, params: string[]) => {
				if (method === 'eth_chainId') return '0x' + state.chain.toString(16)
				assert.equal(method, 'eth_getTransactionCount')
				assert.equal(params[0], pm.address)
				if (state.malformedNonce) return '0x00d'
				if (params[1] === 'latest') return '0x' + state.latest.toString(16)
				assert.equal(params[1], 'pending')
				const changing = ++state.pendingReads > 1 && state.shiftAfterFirstRead
				return '0x' + (state.pending + Number(changing)).toString(16)
			},
			getBlock: async (tag: number | string) => {
				if (tag === 'finalized') return { hash: '0x' + 'ab'.repeat(32), number: state.final }
				const known = proofs.find((p) => p.blockNumber === tag) ?? [...knownLater.values()].find((p) => p.blockNumber === tag)
				return known ? { number: tag, hash: state.wrongBlock ? '0x' + '00'.repeat(32) : known.blockHash } : null
			},
			getCode: async () => state.wrongCode ? '0x' : runtime,
			getTransaction: async (hash: string) => {
				const found = find(hash)
				if (!found) return null
				const { tx, blockHash, blockNumber } = found
				return { hash, from: tx.from, to: tx.to, type: tx.type, chainId: tx.chainId, nonce: state.wrongCreationNonce && hash !== upgrade.hash ? tx.nonce + 1 : tx.nonce, value: tx.value,
					data: state.wrongInput ? '0x' : tx.data, blockHash,
					blockNumber: state.wrongCreationBlock && hash !== upgrade.hash ? blockNumber + 1 : blockNumber }
			},
			getTransactionReceipt: async (hash: string) => {
				if (state.fail) throw new Error('fixture RPC unavailable')
				const found = find(hash)
				if (!found) return null
				const { tx, blockHash, blockNumber } = found
				const log = abi.encodeEventLog(abi.getEvent('Upgraded')!, [state.wrongEvent ? payee : VDR_NEXT_IMPLEMENTATION])
				return { hash, from: tx.from, to: tx.to, status: state.wrongReceipt ? 0 : 1,
					contractAddress: tx.to === null ? getCreateAddress({ from: pm.address, nonce: tx.nonce }) : null,
					blockHash, blockNumber, logs: hash === upgrade.hash
						? [{ address: VDR_PROXY, ...log, transactionHash: hash, blockHash, blockNumber, removed: false }] : [] }
			},
			broadcastTransaction: async (raw: string) => {
				state.deliveries++
				state.lastTransaction = Transaction.from(raw)
				assert.equal(state.lastTransaction.from, pm.address)
			},
		})
		return manager
	}
	const snapshots = () => archives.flatMap((archive) => [archive, archive + '.claim']).map((path) => readFileSync(path))
	function recordLater(manager: TxManager, result: { hash: string }, canonical: boolean, malformed = false) {
		const tx = state.lastTransaction!
		const record = manager.get({ hash: result.hash })!
		const blockNumber = 119
		const blockHash = malformed ? '0x' : '0x' + 'ab'.repeat(32)
		if (canonical) knownLater.set(result.hash, { tx, blockNumber, blockHash })
		appendFileSync(journal, JSON.stringify({ ...record, status: 'mined' }) + '\n')
		state.latest = state.pending = tx.nonce + 1
	}
	function retainInProcessReservations(manager: TxManager) {
		const addressState = (manager as unknown as { state: (id: number, from: string) => { inflight: Set<string> } }).state(chainId, pm.address)
		for (const { row } of proofs) addressState.inflight.add(row.id)
	}
	return { fence, state, archives, journal, start, snapshots, recordLater, retainInProcessReservations }
}

test('the fixed grant reuses the proved PM under real flock, preserves all archives and is idempotent after restart', linux, async (t) => {
	const f = await fixture(t)
	const original = f.snapshots()
	const manager = f.start()
	f.retainInProcessReservations(manager)
	const sent = await manager.send(grant())
	assert.equal(sent.nonce, 13)
	assert.equal(f.state.lastTransaction?.data, grant().data)
	const resumed = await f.start().send(grant())
	assert.equal(resumed.hash, sent.hash)
	assert.equal(resumed.duplicate, true)
	assert.deepEqual([f.state.signs, f.state.deliveries], [1, 1])
	assert.deepEqual(f.snapshots(), original)
})

test('a second grant follows a distinct canonical attempt, and concurrent unresolved grants cannot collide', linux, async (t) => {
	const f = await fixture(t)
	const manager = f.start()
	const results = await Promise.allSettled([manager.send(grant()), manager.send(grant(otherPayee))])
	const first = results.find((r) => r.status === 'fulfilled')
	assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
	assert(first?.status === 'fulfilled')
	const next = first.value.idempotencyKey === grant().idempotencyKey ? grant(otherPayee) : grant()
	assert.deepEqual([f.state.signs, f.state.deliveries], [1, 1])
	f.recordLater(manager, first.value, true)
	const accepted = await f.start().send(next)
	assert.equal(accepted.nonce, 14)
	assert.deepEqual([f.state.signs, f.state.deliveries], [2, 2])
})

test('a journal terminal status cannot explain a later nonce without the canonical transaction', linux, async (t) => {
	const f = await fixture(t)
	const manager = f.start()
	f.recordLater(manager, await manager.send(grant()), false)
	await assert.rejects(f.start().send(grant(otherPayee)), /not canonical/)
	assert.deepEqual([f.state.signs, f.state.deliveries], [1, 1])
})

test('an invalid canonical header cannot explain a later nonce even when transaction and receipt agree', linux, async (t) => {
	const f = await fixture(t)
	const manager = f.start()
	f.recordLater(manager, await manager.send(grant()), true, true)
	await assert.rejects(f.start().send(grant(otherPayee)), /not canonical/)
	assert.deepEqual([f.state.signs, f.state.deliveries], [1, 1])
})

const rejectedProofs: Record<string, (f: Awaited<ReturnType<typeof fixture>>) => void> = {
	'missing signature': (f) => unlinkSync(f.archives[0]!),
	'missing claim': (f) => unlinkSync(f.archives[1]! + '.claim'),
	'wrong archived operation': (f) => writeFileSync(f.archives[2]!, readFileSync(f.archives[0]!)),
	'failed receipt': (f) => { f.state.wrongReceipt = true },
	'wrong pinned block': (f) => { f.state.wrongBlock = true },
	'wrong runtime': (f) => { f.state.wrongCode = true },
	'wrong upgrade event': (f) => { f.state.wrongEvent = true },
	'wrong upgrade calldata': (f) => { f.state.wrongInput = true },
	'unfinalized upgrade': (f) => { f.state.final = 111 },
	'RPC failure': (f) => { f.state.fail = true },
	'wrong served chain': (f) => { f.state.chain++ },
	'higher pending nonce': (f) => { f.state.pending = 14 },
	'nonce movement during checks': (f) => { f.state.shiftAfterFirstRead = true },
	'malformed pending nonce': (f) => { f.state.malformedNonce = true },
	'unexplained consumed nonce': (f) => { f.state.latest = f.state.pending = 14 },
	'wrong PM role': (f) => { f.state.hasPmRole = false },
	'fee beyond existing cap': (f) => { f.state.tooExpensive = true },
	'canonical STOP': (f) => { f.state.authorizedStop = false },
}
for (const [name, poison] of Object.entries(rejectedProofs)) {
	test(`fixed grant refuses ${name} without signing`, linux, async (t) => {
		const f = await fixture(t)
		poison(f)
		await assert.rejects(f.start().send(grant()))
		assert.deepEqual([f.state.signs, f.state.deliveries], [0, 0])
	})
}

test('the fixed grant cannot sign if all three original records are absent, or while the scope is HELD', linux, async (t) => {
	const missing = await fixture(t, false)
	await assert.rejects(missing.start().send(grant()))
	assert.deepEqual([missing.state.signs, missing.state.deliveries], [0, 0])
	const stopped = await fixture(t)
	assert.equal((await stopped.fence.request(coverage)).phase, 'acquired')
	await assert.rejects(stopped.start().send(grant()))
	assert.deepEqual([stopped.state.signs, stopped.state.deliveries], [0, 0])
})

test('unrelated PM operations and malformed candidate, zero/value, key and gas scope do not use the exception', linux, async (t) => {
	const f = await fixture(t)
	const manager = f.start()
	for (const over of [{ client: 'other', method: 'other' }, { clPoolGrantCandidate: otherPayee }, { value: 1n },
		{ idempotencyKey: 'unrelated' }, { maxGas: 160_000n }, { skipSimulation: true }, { expectedNonce: 13 }]) {
		await assert.rejects(manager.send({ ...grant(), ...over }))
	}
	assert.deepEqual([f.state.signs, f.state.deliveries], [0, 0])
})

// pm.fixedOps.retire tests. These run on any host: the fence is replaced by workStop(), and STOP is passed as a gate function.
// The real STOP gate (assertClaimStopActive) is tested at the end of this file: accept, fence, socket and permission cases run on any host;
// the live-writer refusal needs Linux (process identity and flock).

const stopOk = () => undefined
const stopDown = () => { throw new Error('fixture STOP is not active') }
const retireArgs = { operator: 'test-operator', reason: 'retire fixed PM ops' }
const pmOps = [PM_REWARD_LIB_OPERATION, PM_VDR_IMPLEMENTATION_OPERATION, PM_VDR_UPGRADE_OPERATION] as const

function journalRows(path: string): Array<Record<string, unknown>> {
	return readFileSync(path, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line) as Record<string, unknown>)
}

test('retire preview is read-only: eligible, PM lock active, journal and archives unchanged', async (t) => {
	const f = await fixture(t, true, false)
	const manager = f.start()
	const journalBefore = readFileSync(f.journal)
	const archivesBefore = f.snapshots()
	const check = await manager.fixedOpsRetirePreview(pm.address, stopOk)
	assert.equal(check.eligible, true, check.blockers.join('; '))
	assert.equal(check.retired, false)
	assert.equal(check.pmLatestNonce, 13)
	assert.equal(manager.fixedPmLockActive(pm.address), true)
	assert.deepEqual(readFileSync(f.journal), journalBefore)
	assert.deepEqual(f.snapshots(), archivesBefore)
})

test('retire preview refuses while conet-cl STOP is not active, and names the STOP blocker', async (t) => {
	const f = await fixture(t, true, false)
	const check = await f.start().fixedOpsRetirePreview(pm.address, stopDown)
	assert.equal(check.stopActive, false)
	assert.equal(check.eligible, false)
	assert.ok(check.blockers.some((b) => /STOP/.test(b)), check.blockers.join('; '))
})

test('retire apply: one append of three marked copies, lock released in memory, archives untouched, durable across restart', async (t) => {
	const f = await fixture(t, true, false)
	const manager = f.start()
	const archivesBefore = f.snapshots()
	const before = journalRows(f.journal).length
	const done = await manager.fixedOpsRetireApply(pm.address, { ...retireArgs, stopGate: stopOk })
	assert.equal(done.retired, true)
	assert.equal(done.idempotent, false)
	const rows = journalRows(f.journal)
	assert.equal(rows.length, before + 3)
	const copies = rows.slice(before)
	assert.equal(new Set(copies.map((c) => c.id)).size, 3)
	const retireIds = new Set(copies.map((c) => (c.fixedOpsRetired as { retireId: string }).retireId))
	assert.equal(retireIds.size, 1)
	const latestBefore = new Map<string, Record<string, unknown>>()
	for (const row of rows.slice(0, before)) latestBefore.set(String(row.id), row)
	for (const c of copies) {
		const { fixedOpsRetired: _marker, ...rest } = c
		assert.deepEqual(rest, latestBefore.get(String(c.id)))
	}
	assert.equal(manager.fixedPmLockActive(pm.address), false)
	assert.deepEqual(f.snapshots(), archivesBefore)
	const restarted = f.start()
	assert.equal(restarted.fixedPmLockActive(pm.address), false)
	for (const op of pmOps) assert.equal(restarted.rewardLibStatus(op).stage, 'retired')
	const again = await restarted.fixedOpsRetirePreview(pm.address, stopOk)
	assert.equal(again.retired, true)
	assert.equal(again.eligible, true, again.blockers.join('; '))
	assert.equal((await restarted.clScopeCoverage()).unknown, 0)
})

test('retire apply is idempotent: a second apply reports idempotent and writes nothing', async (t) => {
	const f = await fixture(t, true, false)
	await f.start().fixedOpsRetireApply(pm.address, { ...retireArgs, stopGate: stopOk })
	const size = readFileSync(f.journal).length
	const again = await f.start().fixedOpsRetireApply(pm.address, { ...retireArgs, stopGate: stopOk })
	assert.equal(again.idempotent, true)
	assert.equal(readFileSync(f.journal).length, size)
})

test('retire apply refuses without writing when STOP is not active', async (t) => {
	const f = await fixture(t, true, false)
	const size = readFileSync(f.journal).length
	await assert.rejects(f.start().fixedOpsRetireApply(pm.address, { ...retireArgs, stopGate: stopDown }), /STOP/)
	assert.equal(readFileSync(f.journal).length, size)
})

test('after retire the fixed grant still signs the next nonces in sequence (13 then 14) across a restart', async (t) => {
	const f = await fixture(t, true, false)
	await f.start().fixedOpsRetireApply(pm.address, { ...retireArgs, stopGate: stopOk })
	const restarted = f.start()
	const sent = await restarted.send(grant())
	assert.equal(sent.nonce, 13)
	f.recordLater(restarted, sent, true)
	const next = await f.start().send(grant(otherPayee))
	assert.equal(next.nonce, 14)
	assert.deepEqual([f.state.signs, f.state.deliveries], [2, 2])
})

test('after retire a plain pm.grantAdmin request is no longer held by the fixed PM lock (ordinary nonce management)', async (t) => {
	const f = await fixture(t, true, false)
	await f.start().fixedOpsRetireApply(pm.address, { ...retireArgs, stopGate: stopOk })
	const sent = await f.start().send({ ...grant(), method: 'pm.grantAdmin', idempotencyKey: 'pm-grant-admin-after-retire' })
	assert.equal(sent.nonce, 13)
	assert.deepEqual([f.state.signs, f.state.deliveries], [1, 1])
})

test('a crash between copies leaves a partial group: not retired, lock stays; applying again completes it', async (t) => {
	const f = await fixture(t, true, false)
	await f.start().fixedOpsRetireApply(pm.address, { ...retireArgs, stopGate: stopOk })
	const lines = readFileSync(f.journal, 'utf8').split('\n').filter(Boolean)
	writeFileSync(f.journal, lines.slice(0, -1).join('\n') + '\n')
	const partial = f.start()
	const check = await partial.fixedOpsRetirePreview(pm.address, stopOk)
	assert.equal(check.retired, false)
	assert.equal(check.partial, true)
	assert.equal(partial.fixedPmLockActive(pm.address), true)
	const done = await partial.fixedOpsRetireApply(pm.address, { ...retireArgs, stopGate: stopOk })
	assert.equal(done.retired, true)
	assert.equal(f.start().fixedPmLockActive(pm.address), false)
})

test('a retire copy that differs from its original row fails closed: journal untrusted, nothing retired', async (t) => {
	const f = await fixture(t, true, false)
	await f.start().fixedOpsRetireApply(pm.address, { ...retireArgs, stopGate: stopOk })
	const rows = readFileSync(f.journal, 'utf8').split('\n').filter(Boolean)
	const last = JSON.parse(rows[rows.length - 1]!) as Record<string, unknown>
	last.hash = '0x' + '11'.repeat(32)
	rows[rows.length - 1] = JSON.stringify(last)
	writeFileSync(f.journal, rows.join('\n') + '\n')
	const check = await f.start().fixedOpsRetirePreview(pm.address, stopOk)
	assert.equal(check.retired, false)
	assert.equal(check.eligible, false)
	assert.ok(check.blockers.some((b) => /journal is not trusted/.test(b)), check.blockers.join('; '))
	assert.equal(existsSync(f.journal + '.cl-fence-unknown'), true)
})

test('a retired fixed PM row is final: a later write is refused before anything is journaled', async (t) => {
	const f = await fixture(t, true, false)
	const manager = f.start()
	await manager.fixedOpsRetireApply(pm.address, { ...retireArgs, stopGate: stopOk })
	const retiredIds = (manager as unknown as { fixedRetiredIds: Set<string> }).fixedRetiredIds
	const rec = (manager as unknown as { records: Map<string, TxRecord> }).records.get([...retiredIds][0]!)!
	assert.ok(rec)
	const size = readFileSync(f.journal).length
	assert.throws(() => (manager as unknown as { save(r: TxRecord): void }).save({ ...rec, status: 'mined' }), /immutable/)
	assert.equal(readFileSync(f.journal).length, size)
})

// Creation-transaction checks that only retire uses (requireRetireCreationTx). Kept apart from rejectedProofs so the Linux loop is unchanged.
const retireOnlyPoisons: Record<string, (f: Awaited<ReturnType<typeof fixture>>) => void> = {
	'creation transaction nonce mismatch': (f) => { f.state.wrongCreationNonce = true },
	'creation transaction block mismatch': (f) => { f.state.wrongCreationBlock = true },
}
// Retire-specific negative controls on macOS: the same poisoned chain states as the Linux-only refusals above, applied to preview and apply.
// 'canonical STOP' is covered by the stopGate tests; 'fee beyond existing cap' concerns broadcast only, and retire sends nothing.
// 'nonce movement during checks' is excluded on purpose. Known limitation: retire reads the PM nonce once; the send path re-reads it. Retire and PM sends share one PM serial lock, so the residual risk exists only when the PM key is used outside this process.
for (const [name, poison] of [...Object.entries(rejectedProofs).filter(([n]) => !['canonical STOP', 'fee beyond existing cap', 'nonce movement during checks'].includes(n)), ...Object.entries(retireOnlyPoisons)]) {
	test(`retire refuses ${name}: preview not eligible, apply throws, journal and signing unchanged`, async (t) => {
		const f = await fixture(t, true, false)
		poison(f)
		const journalBefore = readFileSync(f.journal)
		const check = await f.start().fixedOpsRetirePreview(pm.address, stopOk)
		assert.equal(check.eligible, false)
		await assert.rejects(f.start().fixedOpsRetireApply(pm.address, { ...retireArgs, stopGate: stopOk }))
		assert.deepEqual(readFileSync(f.journal), journalBefore)
		assert.deepEqual([f.state.signs, f.state.deliveries], [0, 0])
	})
}

// The shape an earlier journal reader relies on, checked on the rows apply appends. No git history and no older build is needed.
test('appended retire rows keep the shape the previous journal reader accepts', async (t) => {
	const f = await fixture(t, true, false)
	const before = journalRows(f.journal)
	await f.start().fixedOpsRetireApply(pm.address, { ...retireArgs, stopGate: stopOk })
	const copies = journalRows(f.journal).slice(before.length)
	assert.equal(copies.length, 3)
	const coverageStatuses = ['sent', 'stuck', 'mined', 'reverted', 'rejected', 'cancelled']
	for (const copy of copies) {
		const earlier = [...before].reverse().find((row) => row.id === copy.id)
		assert.ok(earlier, `no earlier journal row for ${String(copy.id)}`)
		assert.deepEqual(Object.keys(copy).sort(), [...Object.keys(earlier), 'fixedOpsRetired'].sort())
		const { fixedOpsRetired: marker, ...rest } = copy
		assert.deepEqual(rest, earlier)
		assert.equal(typeof copy.id, 'string')
		assert.equal(typeof copy.client, 'string')
		assert.equal(typeof copy.status, 'string')
		assert.equal(typeof copy.hash, 'string')
		assert.ok(coverageStatuses.includes(copy.status as string), `status ${String(copy.status)} is not one the coverage count accepts`)
		assert.equal('clReservation' in copy, false)
		assert.notEqual(copy.clHandoffComplete, false)
		assert.equal(typeof (marker as { retireId?: unknown }).retireId, 'string')
	}
})

test('the real STOP gate refuses an unbound or absent projection', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-stop-gate-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	assert.throws(() => assertClaimStopActive({ client: 'vdr-payout', array: 'beamio_vdr_payout', chainId: 224422,
		projectionFile: '', writerLeaseFile: '', challengeSocket: '' }), /Claim STOP/)
	assert.throws(() => assertClaimStopActive({ client: 'vdr-payout', array: 'beamio_vdr_payout', chainId: 224422,
		projectionFile: join(dir, 'projection.json'), writerLeaseFile: join(dir, 'writer.lease'), challengeSocket: join(dir, 'challenge.sock'),
		expectedUid: process.getuid?.() ?? 0, expectedGid: process.getgid?.() ?? 0 }), /Claim STOP/)
})

/**
 * A bound STOP observation on any host: a 2710 directory, a 0640 lease and projection, and a 0620 challenge socket, all owned by this process.
 * Paths are realpath'd because the gate refuses a symlinked parent (macOS tmpdir is one). `opts` picks the case under test.
 */
async function stopGate(t: TestContext, opts: { socket?: boolean; fence?: boolean; badMode?: boolean }) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cl-stop-gate-')))
	const uid = process.getuid?.() ?? 0
	const gid = process.getgid?.() ?? 0
	const projection = join(dir, 'stop.json')
	const lease = join(dir, 'lease')
	const challenge = join(dir, 'challenge.sock')
	let server: Server | undefined
	t.after(async () => {
		if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()))
		rmSync(dir, { recursive: true, force: true })
	})
	chownSync(dir, uid, gid)
	chmodSync(dir, 0o2710)
	writeFileSync(lease, '', { mode: 0o640 })
	chownSync(lease, uid, gid)
	chmodSync(lease, 0o640)
	writeFileSync(projection, JSON.stringify({ signerControl: { stop: true }, version: 2 }, null, 2) + '\n', { mode: 0o640 })
	chownSync(projection, uid, gid)
	chmodSync(projection, opts.badMode ? 0o644 : 0o640)
	if (opts.socket !== false) {
		server = createServer()
		await new Promise<void>((resolve, reject) => {
			server!.once('error', reject)
			server!.listen(challenge, () => resolve())
		})
		chownSync(challenge, uid, gid)
		chmodSync(challenge, 0o620)
	}
	if (opts.fence) writeFileSync(`${projection}.fence`, '', { mode: 0o600 })
	return { client: 'vdr-payout', array: 'beamio_vdr_payout', chainId: 224422,
		projectionFile: projection, writerLeaseFile: lease, challengeSocket: challenge, expectedUid: uid, expectedGid: gid }
}

test('the real STOP gate accepts a canonical STOP projection under the shared binding', async (t) => {
	const observation = await stopGate(t, {})
	assert.doesNotThrow(() => assertClaimStopActive(observation))
})

test('the real STOP gate refuses while a fence is present', async (t) => {
	const observation = await stopGate(t, { fence: true })
	assert.throws(() => assertClaimStopActive(observation), /Claim STOP fence is active/)
})

test('the real STOP gate refuses when the challenge socket is missing', async (t) => {
	const observation = await stopGate(t, { socket: false })
	assert.throws(() => assertClaimStopActive(observation), /Claim STOP state unavailable/)
})

test('the real STOP gate refuses a projection with the wrong permission bits', async (t) => {
	const observation = await stopGate(t, { badMode: true })
	assert.throws(() => assertClaimStopActive(observation), /Claim STOP state unavailable/)
})

// The live writer. It is a python process, so its pid and start time are its own. It takes the writer flock on the lease file and
// serves the challenge socket: each connection gets its own identity back, as the product's challenge reporter checks.
// The source has no backslashes, so the newline is written as chr(10).
const LIVE_WRITER_PY = `import fcntl, json, os, socket, sys
lease = sys.argv[1]
sock_path = sys.argv[2]
generation = sys.argv[3]
fd = os.open(lease, os.O_RDONLY)
fcntl.flock(fd, fcntl.LOCK_EX)
boot = open('/proc/sys/kernel/random/boot_id').read().strip()
text = open('/proc/self/stat').read()
start = text[text.rindex(')') + 2:].split()[19]
st = os.stat(lease)
try:
    os.unlink(sock_path)
except FileNotFoundError:
    pass
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(sock_path)
os.chmod(sock_path, 0o620)
srv.listen(8)
sys.stdout.write('ready' + chr(10))
sys.stdout.flush()
while True:
    conn, _ = srv.accept()
    data = b''
    while bytes([10]) not in data and len(data) <= 2048:
        chunk = conn.recv(512)
        if not chunk:
            break
        data += chunk
    req = json.loads(data.split(bytes([10]), 1)[0])
    reply = {'v': 1, 'nonce': req['nonce'], 'pid': os.getpid(), 'uid': os.getuid(), 'bootId': boot, 'startTicks': start, 'generation': generation, 'lockDev': st.st_dev, 'lockIno': st.st_ino, 'witnessDev': st.st_dev, 'witnessIno': st.st_ino, 'live': True}
    conn.sendall((json.dumps(reply, separators=(',', ':')) + chr(10)).encode())
    conn.close()
`

/** Starts the live writer on the lease file. Resolves once it holds the flock and listens. */
async function startLiveWriter(lease: string, socket: string, generation: string): Promise<{ child: ChildProcess; pid: number; startTicks: string; bootId: string; lockDev: number; lockIno: number }> {
	const child = spawn('/usr/bin/python3', ['-I', '-S', '-c', LIVE_WRITER_PY, lease, socket, generation], { stdio: ['ignore', 'pipe', 'pipe'] })
	await new Promise<void>((resolve, reject) => {
		let out = ''
		child.stdout!.on('data', (chunk: Buffer) => {
			out += chunk.toString('utf8')
			if (out.includes('ready')) resolve()
		})
		child.on('error', reject)
		child.on('exit', (code) => reject(new Error(`live writer exited before ready: ${code}`)))
	})
	const pid = child.pid!
	const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
	const startTicks = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/)[19]!
	const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
	const leaseStat = statSync(lease)
	return { child, pid, startTicks, bootId, lockDev: leaseStat.dev, lockIno: leaseStat.ino }
}

test('the real STOP gate refuses a live-writer projection that says STOP is off (Linux)', linux, async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cl-stop-gate-live-')))
	const uid = process.getuid!()
	const gid = process.getgid!()
	const challenge = join(dir, 'challenge.sock')
	const lease = join(dir, 'lease')
	const projection = join(dir, 'stop.json')
	const generation = randomBytes(16).toString('hex')
	let writer: ChildProcess | undefined
	t.after(() => {
		writer?.kill('SIGKILL')
		rmSync(dir, { recursive: true, force: true })
	})
	chownSync(dir, uid, gid)
	chmodSync(dir, 0o2710)
	writeFileSync(lease, '', { mode: 0o640 })
	chownSync(lease, uid, gid)
	chmodSync(lease, 0o640)
	const live = await startLiveWriter(lease, challenge, generation)
	writer = live.child
	writeFileSync(projection, JSON.stringify({
		version: 4,
		signerControl: { stop: false },
		writer: {
			bootId: live.bootId, pid: live.pid, startTicks: live.startTicks, uid, generation,
			lockDev: live.lockDev, lockIno: live.lockIno, witnessDev: live.lockDev, witnessIno: live.lockIno,
		},
	}, null, 2) + '\n', { mode: 0o640 })
	chownSync(projection, uid, gid)
	chmodSync(projection, 0o640)
	assert.throws(() => assertClaimStopActive({ client: 'vdr-payout', array: 'beamio_vdr_payout', chainId: 224422,
		projectionFile: projection, writerLeaseFile: lease, challengeSocket: challenge, expectedUid: uid, expectedGid: gid }), /Claim STOP is not active/)
})
