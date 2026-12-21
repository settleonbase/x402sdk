import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { getCreateAddress, Transaction, Wallet } from 'ethers'
import type { Alerter } from '../src/alerts'
import type { AuditLog } from '../src/audit'
import type { Keyring } from '../src/keyring'
import { SignerService } from '../src/service'
import {
	makeRewardLibTransaction, parseRewardLibApproval, PM_REWARD_LIB_CHAIN, PM_REWARD_LIB_FROM, PM_REWARD_LIB_OPERATION,
	PM_VDR_IMPLEMENTATION_INITCODE_SHA256, PM_VDR_IMPLEMENTATION_OPERATION, type FixedPmOperation, type RewardLibApproval,
} from '../src/pmRewardLibCreate'
import { REWARD_LIB_INITCODE } from '../src/rewardLibInitcode'
import { TxManager, type TxRecord } from '../src/txManager'
import { VDR_IMPLEMENTATION_INITCODE } from '../src/vdrImplementationInitcode'

const PM = new Wallet('0x' + '71'.repeat(32))
const LIB_ADDRESS = '0x618Bc02d5232e85fAfce64596d414Ccf3CB39f62'
const LIB_HASH = '0x391d3592aa36221349010913d8281fda6487d27c76a3a0e39d3f703fe8b92fb7'
const LIB_BLOCK_HASH = '0x83248d7287ddb8954f5dd6e8c9d6af1f60136ab5d4dca0b08e92a643a26813aa'
const LIB_BLOCK = 2422442
const OPERATION = PM_VDR_IMPLEMENTATION_OPERATION
const NOW = 1_765_000_000_000
const noop = () => undefined

function packet(from: string, nonce = 11): RewardLibApproval {
	const gasLimit = 7_000_000n
	const maxFeePerGas = 10n
	const maxPriorityFeePerGas = 2n
	const unsignedHash = Transaction.from({
		type: 2, chainId: PM_REWARD_LIB_CHAIN, to: null, value: 0n, nonce, data: VDR_IMPLEMENTATION_INITCODE,
		gasLimit, maxFeePerGas, maxPriorityFeePerGas,
	}).unsignedHash
	return {
		ticketId: 'fixture', stopGeneration: 'held-qa-generation', operator: 'qa', instance: 'instance-a', expiresAt: NOW + 1_000,
		scope: { client: 'vdr-payout', array: 'beamio_vdr_payout', chainId: PM_REWARD_LIB_CHAIN, stop: true, quiescent: true,
			evidenceSha256: '1'.repeat(64), observedAt: NOW },
		unsignedHash, expectedCreate: getCreateAddress({ from, nonce }), nonce, gasLimit, maxFeePerGas, maxPriorityFeePerGas,
		maxTotalFee: gasLimit * maxFeePerGas, fileSha256: 'f'.repeat(64),
	}
}

function trustedPreviousRuntime(): string {
	const bytes = Buffer.from(REWARD_LIB_INITCODE.slice(2 + 33 * 2), 'hex')
	Buffer.from(LIB_ADDRESS.slice(2), 'hex').copy(bytes, 998)
	assert.equal(bytes.length, 3158)
	assert.equal(createHash('sha256').update(bytes).digest('hex'), 'f4699c1ce109b3f08235d59c7b3d540ed7202ab3ef863f7d308459369208ff63')
	return '0x' + bytes.toString('hex')
}

function oldRecord(): TxRecord {
	const from = PM.address
	return {
		id: PM_REWARD_LIB_CHAIN + ':' + from.toLowerCase() + ':10',
		client: PM_REWARD_LIB_OPERATION, array: 'PM', chainId: PM_REWARD_LIB_CHAIN, from, to: '', data: '',
		value: '0', nonce: 10, gasLimit: '742973', type: 2, maxFeePerGas: '1000007', maxPriorityFeePerGas: '1000000',
		hash: LIB_HASH, hashes: [LIB_HASH], raw: '', status: 'stuck', resends: 0, createdAt: '', updatedAt: '', lastSentAt: 0,
		rewardLib: {
			phase: 'signed', unsignedHash: '0x' + '1'.repeat(64), expectedCreate: LIB_ADDRESS,
			ticketId: 'fixture-old', stopGeneration: 'held-qa-generation', operator: 'qa', instance: 'older',
			evidenceSha256: '1'.repeat(64), approvedAt: 0, expiresAt: 1,
		},
	}
}

function fixture(t: test.TestContext) {
	const dir = mkdtempSync(join(tmpdir(), 'vdr-implementation-create-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const journal = join(dir, 'transactions.jsonl')
	const archive = join(dir, 'scoped-implementation.raw')
	const old = oldRecord()
	writeFileSync(journal, JSON.stringify(old) + '\n')
	const ctx = { signed: 0, broadcasts: 0, chain: '0x36ca6', latest: 11, pending: 11, finalized: LIB_BLOCK, status: 1, code: trustedPreviousRuntime(), failKey: false }
	function start() {
		const keyring = {
			unlocked: true,
			info: () => ({ role: 'pm' }),
			signTransaction: (_from: string, tx: Transaction) => {
				ctx.signed++
				if (ctx.failKey) throw new Error('fixture interruption after entering keyring')
				tx.signature = PM.signingKey.sign(tx.unsignedHash)
				return tx.serialized
			},
		} as unknown as Keyring
		const manager = new TxManager(
			{ '224422': { rpcUrls: ['http://127.0.0.1:1'] } },
			keyring, { write: noop } as unknown as AuditLog, { send: noop } as unknown as Alerter,
			journal, 0, undefined, { archive: journal + '.old.raw', implementationArchive: archive },
		)
		// Test replacement for the removed test-only option: set the fixed sender after construction.
		Object.assign(manager, { rewardLibFrom: PM.address })
		const originalStatus = manager.rewardLibStatus.bind(manager)
		// The production old signature remains in its protected archive. Supply
		// its independently verified stage/hash at the archive seam for this test.
		t.mock.method(manager, 'rewardLibStatus', (operation: FixedPmOperation = PM_REWARD_LIB_OPERATION) => operation === PM_REWARD_LIB_OPERATION
			? { operation, stage: 'signed', nonce: 10, expectedCreate: LIB_ADDRESS, hash: LIB_HASH }
			: originalStatus(operation))
		Object.assign(manager.provider(PM_REWARD_LIB_CHAIN), {
			send: async (method: string) => { assert.equal(method, 'eth_chainId'); return ctx.chain },
			getTransactionCount: async (_address: string, tag: string) => tag === 'latest' ? ctx.latest : ctx.pending,
			getTransactionReceipt: async (hash: string) => {
				assert.equal(hash, LIB_HASH)
				return { hash: LIB_HASH, from: PM.address, to: null, status: ctx.status, contractAddress: LIB_ADDRESS,
					blockNumber: LIB_BLOCK, blockHash: LIB_BLOCK_HASH }
			},
			getCode: async (address: string, tag: string | number) => {
				if (tag === LIB_BLOCK) { assert.equal(address, LIB_ADDRESS); return ctx.code }
				assert.equal(address, packet(PM.address).expectedCreate)
				return '0x'
			},
			estimateGas: async (tx: { data: string; value: bigint }) => {
				assert.equal(tx.data, VDR_IMPLEMENTATION_INITCODE)
				assert.equal(tx.value, 0n)
				return 6_000_000n
			},
			getBalance: async () => 100_000_000n,
			getBlock: async (tag: number | string) => tag === 'latest' ? { baseFeePerGas: 7n }
				: { hash: LIB_BLOCK_HASH, number: tag === 'finalized' ? ctx.finalized : LIB_BLOCK },
			broadcastTransaction: async () => { ctx.broadcasts++; throw new Error('broadcast is prohibited') },
		})
		return manager
	}
	return { ctx, start, old, journal, archive }
}

test('ticket binds the independent linked bytes and cannot be reused for the earlier operation', () => {
	const { fileSha256: _omit, ...rest } = packet(PM_REWARD_LIB_FROM)
	const good = {
		...rest, operation: OPERATION, action: 'sign', from: PM_REWARD_LIB_FROM, valueWei: '0', to: null, type: 2,
		chainId: PM_REWARD_LIB_CHAIN, initcodeSha256: PM_VDR_IMPLEMENTATION_INITCODE_SHA256, gasLimit: rest.gasLimit.toString(),
		maxFeePerGas: rest.maxFeePerGas.toString(), maxPriorityFeePerGas: rest.maxPriorityFeePerGas.toString(), maxTotalFee: rest.maxTotalFee.toString(),
	}
	const encode = (row: unknown) => Buffer.from(JSON.stringify(row))
	const approval = parseRewardLibApproval(encode(good), 'instance-a', NOW, OPERATION)
	const tx = makeRewardLibTransaction(approval, OPERATION)
	assert.equal(tx.data, VDR_IMPLEMENTATION_INITCODE)
	assert.equal((tx.data.length - 2) / 2, 24804)
	assert.throws(() => parseRewardLibApproval(encode(good), 'instance-a', NOW))
	for (const change of [
		{ operation: PM_REWARD_LIB_OPERATION }, { chainId: 1 }, { valueWei: '1' }, { initcodeSha256: '0'.repeat(64) },
		{ nonce: 12 }, { to: LIB_ADDRESS }, { extra: true }, { expiresAt: NOW },
	]) assert.throws(() => parseRewardLibApproval(encode({ ...good, ...change }), 'instance-a', NOW, OPERATION))
	assert.throws(() => makeRewardLibTransaction({ ...approval, unsignedHash: '0x' + '0'.repeat(64) }, OPERATION))
})

test('finalized exact prior receipt permits only its historical reservation and never edits that receipt', async (t) => {
	const f = fixture(t)
	const manager = f.start()
	const approval = packet(PM.address)
	const st = (manager as unknown as { state(chain: number, from: string): { inflight: Set<string> } }).state(PM_REWARD_LIB_CHAIN, PM.address)
	st.inflight.add(f.old.id)
	st.inflight.add('another-pm-nonce')
	await assert.rejects(manager.signRewardLib(approval, noop, OPERATION), /nonce, address or fee/)
	st.inflight.delete('another-pm-nonce')
	const oldJournal = readFileSync(f.journal, 'utf8')
	const [first, duplicate] = await Promise.all([manager.signRewardLib(approval, noop, OPERATION), manager.signRewardLib(approval, noop, OPERATION)])
	assert.equal(first.stage, 'signed')
	assert.deepEqual(duplicate, first)
	assert.equal(f.ctx.signed, 1)
	assert.equal(f.ctx.broadcasts, 0)
	const raw = readFileSync(f.archive, 'utf8').trim()
	assert.equal(Transaction.from(raw).hash, first.hash)
	assert.equal(Transaction.from(raw).data, VDR_IMPLEMENTATION_INITCODE)
	assert.ok(readFileSync(f.journal, 'utf8').startsWith(oldJournal))
	assert.ok(!readFileSync(f.journal, 'utf8').includes(raw))
	const restart = f.start()
	assert.equal(restart.get({ hash: first.hash! }), undefined)
	assert.deepEqual(restart.rewardLibStatus(OPERATION), first)
	assert.deepEqual(await restart.signRewardLib(approval, noop, OPERATION), first)
	assert.equal(f.ctx.signed, 1)
})

test('unfinalized, wrong code, wrong chain and changed nonce produce no operation claim', async (t) => {
	const f = fixture(t)
	const manager = f.start()
	const approval = packet(PM.address)
	const base = { ...f.ctx }
	for (const faults of [
		{ finalized: LIB_BLOCK - 1 }, { status: 0 }, { code: '0x' }, { chain: '0x1' }, { pending: 12 }, { latest: 10 },
	]) {
		Object.assign(f.ctx, base, faults)
		await assert.rejects(manager.signRewardLib(approval, noop, OPERATION))
		assert.equal(manager.rewardLibStatus(OPERATION).stage, 'unattempted')
		assert.equal(existsSync(f.archive + '.claim'), false)
	}
	assert.equal(f.ctx.signed, 0)
})

test('a signed historical record with a different journal identity does not bypass its reservation', async (t) => {
	const f = fixture(t)
	writeFileSync(f.journal, JSON.stringify({ ...f.old, id: 'invalid-historical-record' }) + '\n')
	const manager = f.start()
	await assert.rejects(manager.signRewardLib(packet(PM.address), noop, OPERATION), /record could not be bound/)
	assert.equal(f.ctx.signed, 0)
	assert.equal(existsSync(f.archive + '.claim'), false)
})

test('an interrupted implementation signature survives restart as unknown and blocks CL release', async (t) => {
	const f = fixture(t)
	f.ctx.failKey = true
	const approval = packet(PM.address)
	assert.equal((await f.start().signRewardLib(approval, noop, OPERATION)).stage, 'unknown')
	assert.equal(f.ctx.signed, 1)
	f.ctx.failKey = false
	const manager = f.start()
	assert.equal((await manager.signRewardLib(approval, noop, OPERATION)).stage, 'unknown')
	assert.equal(manager.rewardLibBlocksClStopRelease(OPERATION), true)
	assert.equal(f.ctx.signed, 1)
	assert.equal(f.ctx.broadcasts, 0)
})

test('implementation sign rejects disabled controls before reading a ticket or touching TxManager', async () => {
	const service = Object.create(SignerService.prototype) as SignerService
	Object.defineProperty(service, 'config', { value: {}, configurable: true })
	await assert.rejects(service.pmVdrImplementationSign(), /creation is disabled/)
	Object.defineProperty(service, 'config', { value: { pmVdrImplementationCreate: true } })
	await assert.rejects(service.pmVdrImplementationSign(), /continuous CL quiescence is unavailable/)
})
