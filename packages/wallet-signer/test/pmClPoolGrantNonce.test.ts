import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Interface, Transaction, Wallet, getCreateAddress } from 'ethers'
import type { Alerter } from '../src/alerts'
import type { AuditLog } from '../src/audit'
import { ClScopeStop } from '../src/clScopeStop'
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

async function fixture(t: TestContext, setup = true) {
	const dir = mkdtempSync(join(tmpdir(), 'cl-pool-pm-proven-nonce-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const fence = new ClScopeStop(dir)
	const held = await fence.request(coverage)
	assert(held.generation)
	await fence.release(held.generation, coverage)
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
		wrongBlock: false, tooExpensive: false, authorizedStop: true, hasPmRole: true, malformedNonce: false,
		shiftAfterFirstRead: false, pendingReads: 0, lastTransaction: undefined as Transaction | undefined }
	const knownLater = new Map<string, { tx: Transaction; blockNumber: number; blockHash: string }>()
	const find = (hash: string) => proofs.find((p) => p.hash === hash) ?? knownLater.get(hash)
	function start(stop = fence) {
		const key = {
			unlocked: true, info: () => ({ role: state.hasPmRole ? 'pm' : 'operator' }),
			signTransaction: (from: string, tx: Transaction) => {
				assert.equal(from, pm.address)
				state.signs++
				tx.signature = pm.signingKey.sign(tx.unsignedHash)
				return tx.serialized
			},
		}
		const manager = new TxManager({ [chainId]: { rpcUrls: ['http://127.0.0.1:1'] } }, key as unknown as Keyring,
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
				return { hash, from: tx.from, to: tx.to, type: tx.type, chainId: tx.chainId, nonce: tx.nonce, value: tx.value,
					data: state.wrongInput ? '0x' : tx.data, blockHash, blockNumber }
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
