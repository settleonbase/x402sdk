import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FeeData, Transaction, Wallet, getCreateAddress } from 'ethers'
import test from 'node:test'
import type { Alerter } from '../src/alerts'
import type { AuditLog } from '../src/audit'
import { SignerService } from '../src/service'
import * as rewardLibModule from '../src/pmRewardLibCreate'
import type { Keyring } from '../src/keyring'
import { TxManager, type SendRequest } from '../src/txManager'
import {
	PM_REWARD_LIB_CHAIN, PM_REWARD_LIB_FROM, PM_REWARD_LIB_INITCODE_SHA256, PM_REWARD_LIB_OPERATION,
	parseRewardLibApproval, type RewardLibApproval,
} from '../src/pmRewardLibCreate'
import { REWARD_LIB_INITCODE } from '../src/rewardLibInitcode'

const FIXTURE = new Wallet('0x' + '71'.repeat(32))
const CHAIN_CONFIG = { '224422': { rpcUrls: ['http://127.0.0.1:1'] } }
const NOW = 1_765_000_000_000
const noop = () => undefined

function envelope(from: string, nonce = 7): RewardLibApproval {
	const gasLimit = 1_000_000n
	const maxFeePerGas = 10n
	const maxPriorityFeePerGas = 2n
	const unsignedHash = Transaction.from({
		type: 2, chainId: PM_REWARD_LIB_CHAIN, to: null, value: 0n, nonce, data: REWARD_LIB_INITCODE, accessList: [],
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

function protectedPacket(): Record<string, unknown> {
	const { fileSha256: _omit, ...rest } = envelope(PM_REWARD_LIB_FROM)
	return {
		...rest, operation: PM_REWARD_LIB_OPERATION, action: 'sign', from: PM_REWARD_LIB_FROM, valueWei: '0', to: null,
		chainId: PM_REWARD_LIB_CHAIN, type: 2, initcodeSha256: PM_REWARD_LIB_INITCODE_SHA256,
		gasLimit: rest.gasLimit.toString(), maxFeePerGas: rest.maxFeePerGas.toString(),
		maxPriorityFeePerGas: rest.maxPriorityFeePerGas.toString(), maxTotalFee: rest.maxTotalFee.toString(),
	}
}
const packet = (row: unknown) => Buffer.from(JSON.stringify(row))

function setup(t: test.TestContext, actualSigner = FIXTURE.address) {
	const dir = mkdtempSync(join(tmpdir(), 'rewardlib-test-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const archive = join(dir, 'archive.raw')
	const journal = join(dir, 'journal.jsonl')
	const context = { signed: 0, broadcasts: 0, nonce: 7, fault: false, chain: '0x36ca6', code: '0x', role: 'pm', beforeRpc: noop as () => void | Promise<void>, beforeKey: noop as () => void }
	function start() {
		const keyring = {
			unlocked: true,
			info: () => ({ role: context.role }),
			signTransaction: (_from: string, tx: Transaction) => {
				context.beforeKey()
				context.signed++
				if (context.fault) throw new Error('synthetic crash after entering keyring')
				if (!tx.isSigned()) tx.signature = FIXTURE.signingKey.sign(tx.unsignedHash)
				return tx.serialized
			},
		} as unknown as Keyring
		const manager = new TxManager(
			CHAIN_CONFIG, keyring, { write: noop } as unknown as AuditLog, { send: noop } as unknown as Alerter,
			journal, 0, undefined, { archive },
		)
		// Test replacement for the removed test-only option: set the fixed sender after construction.
		Object.assign(manager, { rewardLibFrom: actualSigner })
		Object.assign(manager.provider(PM_REWARD_LIB_CHAIN), {
			send: async (method: string) => { assert.equal(method, 'eth_chainId'); return context.chain },
			getTransactionCount: async () => context.nonce,
			getCode: async () => { await context.beforeRpc(); return context.code },
			estimateGas: async () => 800_000n,
			getBalance: async () => 10_000_000_000n,
			getBlock: async () => ({ baseFeePerGas: 7n }),
			getFeeData: async () => new FeeData(10n, 10n, 2n),
			broadcastTransaction: async () => { context.broadcasts++; throw new Error('broadcast is prohibited in the fixture') },
		})
		return manager
	}
	return { context, start, journal, archive }
}

function ordinaryPm(): SendRequest {
	return {
		client: 'pm-grant-admin', array: 'PM', chainId: PM_REWARD_LIB_CHAIN, candidates: [FIXTURE.address],
		from: FIXTURE.address, to: '0x1000000000000000000000000000000000000000', data: '0x', value: 0n,
		gasLimit: 80_000n, maxInflightPerKey: 2, skipSimulation: true,
	}
}

test('operator ticket pins production signer, exact operation and a current CL proof', () => {
	const good = protectedPacket()
	assert.equal(parseRewardLibApproval(packet(good), 'instance-a', NOW).expectedCreate, good.expectedCreate)
	for (const change of [
		{ action: 'broadcast' }, { extra: false }, { from: FIXTURE.address }, { chainId: 1 }, { to: FIXTURE.address },
		{ valueWei: '1' }, { initcodeSha256: '0'.repeat(64) }, { expiresAt: NOW }, { instance: 'other' },
		{ scope: { ...good.scope as object, quiescent: false } }, { scope: { ...good.scope as object, array: 'lab' } },
		{ nonce: 8 }, { operator: '' }, { stopGeneration: '' }, { stopGeneration: undefined },
	]) assert.throws(() => parseRewardLibApproval(packet({ ...good, ...change }), 'instance-a', NOW))
})

test('signed transaction survives restart, stays out of the public journal API and never broadcasts', async (t) => {
	const fixture = setup(t)
	const first = fixture.start()
	const approval = envelope(FIXTURE.address)
	const [a, b] = await Promise.all([first.signRewardLib(approval, noop), first.signRewardLib({ ...approval, ticketId: 'duplicate' }, noop)])
	assert.deepEqual(a, b)
	assert.equal(a.stage, 'signed')
	assert.equal(fixture.context.signed, 1)
	assert.equal(fixture.context.broadcasts, 0)
	const raw = readFileSync(fixture.archive, 'utf8').trim()
	const tx = Transaction.from(raw)
	assert.equal(tx.chainId, BigInt(PM_REWARD_LIB_CHAIN))
	assert.equal(tx.to, null)
	assert.equal(tx.value, 0n)
	assert.equal(tx.data, REWARD_LIB_INITCODE)
	assert.equal(tx.from, FIXTURE.address)
	assert.equal(tx.hash, a.hash)
	assert.equal(tx.unsignedHash, approval.unsignedHash)
	assert.equal(tx.maxFeePerGas, approval.maxFeePerGas)
	assert.equal(tx.maxPriorityFeePerGas, approval.maxPriorityFeePerGas)
	assert.ok(!readFileSync(fixture.journal, 'utf8').includes(raw))
	const restarted = fixture.start()
	assert.deepEqual(restarted.rewardLibStatus(), a)
	assert.equal(restarted.get({ hash: tx.hash! }), undefined)
	assert.deepEqual(restarted.recent(10), [])
	await assert.rejects(restarted.send(ordinaryPm()), /nonce is held/)
	assert.equal(fixture.context.signed, 1)
	assert.equal(fixture.context.broadcasts, 0)
})

test('signing failure keeps the nonce and cannot be retried after restart', async (t) => {
	const fixture = setup(t)
	fixture.context.fault = true
	const approval = envelope(FIXTURE.address)
	assert.equal((await fixture.start().signRewardLib(approval, noop)).stage, 'unknown')
	assert.equal(fixture.context.signed, 1)
	fixture.context.fault = false
	const restarted = fixture.start()
	assert.equal((await restarted.signRewardLib(approval, noop)).stage, 'unknown')
	await assert.rejects(restarted.send(ordinaryPm()), /nonce is held/)
	assert.equal(fixture.context.signed, 1)
	assert.equal(fixture.context.broadcasts, 0)
})

test('a CL approval change at the key boundary is fail-closed and leaves a durable hold', async (t) => {
	const fixture = setup(t)
	const approval = envelope(FIXTURE.address)
	let observations = 0
	const first = fixture.start()
	assert.equal((await first.signRewardLib(approval, () => {
		if (++observations === 2) throw new Error('synthetic fence change')
	})).stage, 'unknown')
	assert.equal(observations, 2)
	assert.equal(fixture.context.signed, 0)
	assert.equal((await fixture.start().signRewardLib(approval, noop)).stage, 'unknown')
})

test('invalid live reads, a changed nonce, or a different role reject before signing', async (t) => {
	const fixture = setup(t)
	const manager = fixture.start()
	const approval = envelope(FIXTURE.address)
	fixture.context.chain = '0x1'
	await assert.rejects(manager.signRewardLib(approval, noop), /live RewardLib/)
	fixture.context.chain = '0x36ca6'
	fixture.context.nonce += 1
	await assert.rejects(manager.signRewardLib(approval, noop), /live RewardLib/)
	fixture.context.nonce -= 1
	fixture.context.code = '0x6000'
	await assert.rejects(manager.signRewardLib(approval, noop), /live RewardLib/)
	fixture.context.code = '0x'
	fixture.context.role = 'array'
	await assert.rejects(manager.signRewardLib(approval, noop), /PM signer is unavailable/)
	assert.equal(manager.rewardLibStatus().stage, 'unattempted')
	assert.equal(fixture.context.signed, 0)
})

test('a corrupt archive never leaks its bytes, unlocks the PM nonce, or issues another signature', async (t) => {
	const fixture = setup(t)
	const approval = envelope(FIXTURE.address)
	assert.equal((await fixture.start().signRewardLib(approval, noop)).stage, 'signed')
	writeFileSync(fixture.archive, '0xdeadbeef\n')
	const restarted = fixture.start()
	assert.equal(restarted.rewardLibStatus().stage, 'unknown')
	assert.equal((await restarted.signRewardLib(approval, noop)).stage, 'unknown')
	await assert.rejects(restarted.send(ordinaryPm()), /nonce is held/)
	assert.equal(fixture.context.signed, 1)
	assert.equal(fixture.context.broadcasts, 0)
})

test('an orphaned private file is unknown and cannot permit another PM signature', async (t) => {
	const fixture = setup(t)
	writeFileSync(fixture.archive, 'synthetic orphan\n', { mode: 0o600 })
	const manager = fixture.start()
	assert.equal(manager.rewardLibStatus().stage, 'unknown')
	assert.equal((await manager.signRewardLib(envelope(FIXTURE.address), noop)).stage, 'unknown')
	await assert.rejects(manager.send(ordinaryPm()), /nonce is held/)
	assert.equal(fixture.context.signed, 0)
})

test('a second candidate process view cannot sign past the durable operation claim', async (t) => {
	const fixture = setup(t)
	const first = fixture.start()
	const second = fixture.start()
	const approval = envelope(FIXTURE.address)
	const outcomes = await Promise.all([first.signRewardLib(approval, noop), second.signRewardLib(approval, noop)])
	assert.deepEqual(outcomes.map((outcome) => outcome.stage).sort(), ['signed', 'unknown'])
	assert.equal(fixture.context.signed, 1)
	assert.equal(fixture.context.broadcasts, 0)
	assert.equal(fixture.start().rewardLibStatus().stage, 'signed')
})

test('the production admin path fails closed when the real CL stop authority is not installed', async (t) => {
	const fixture = setup(t)
	const txm = fixture.start()
	const service = { config: { pmRewardLibCreate: true }, txm } as SignerService
	const status = Object.setPrototypeOf(service, SignerService.prototype).pmRewardLibStatus()
	assert.equal(status.enabled, false)
	assert.equal(status.blockedReason, 'continuous_cl_quiescence_unavailable')
	await assert.rejects(Object.setPrototypeOf(service, SignerService.prototype).pmRewardLibSign(), /continuous CL quiescence is unavailable/)
	assert.equal(txm.rewardLibStatus().stage, 'unattempted')
	assert.equal(fixture.context.signed, 0)
	assert.equal(fixture.context.broadcasts, 0)
	assert.equal(existsSync(fixture.journal), false)
})

test('the admin consumer passes the protected generation and persists a signature inside the adapter callback', async (t) => {
	const fixture = setup(t)
	const txm = fixture.start()
	const approval = envelope(FIXTURE.address)
	let held = false
	let leaseChecks = 0
	let finalized = false
	const assertCurrent = () => { assert.equal(held, true); leaseChecks++ }
	fixture.context.beforeRpc = assertCurrent
	fixture.context.beforeKey = assertCurrent
	t.mock.method(rewardLibModule, 'getProtectedRewardLibApproval', (instance: string) => {
		assert.equal(instance, approval.instance)
		return approval
	})
	const service = {
		config: { pmRewardLibCreate: true, clScopeStop: true },
		txm,
		rewardLibInstance: approval.instance,
		requireUnlocked: () => ({ pm: PM_REWARD_LIB_FROM }),
		keyring: { info: () => ({ role: 'pm' }) },
		async withAcquiredClStop<T>(generation: string, callback: (lease: { assertCurrent(): void }) => Promise<T>) {
			assert.equal(generation, approval.stopGeneration)
			held = true
			try {
				const result = await callback({ assertCurrent })
				assert.equal(txm.rewardLibStatus().stage, 'signed')
				assert.equal(existsSync(fixture.archive), true)
				assert.ok(readFileSync(fixture.journal, 'utf8').includes(approval.stopGeneration))
				finalized = true
				return result
			} finally { held = false }
		},
	} as unknown as SignerService
	const result = await Object.setPrototypeOf(service, SignerService.prototype).pmRewardLibSign()
	assert.equal(result.stage, 'signed')
	assert.equal(finalized, true)
	assert.equal(leaseChecks, 5)
	assert.equal(fixture.context.signed, 1)
	assert.equal(fixture.context.broadcasts, 0)
})

test('ordinary PM and RewardLib serialize at the assigned nonce even when ordinary prechecks overlap', async (t) => {
	const fixture = setup(t)
	const manager = fixture.start()
	let reached!: () => void
	let continueCreate!: () => void
	const waiting = new Promise<void>((resolve) => { reached = resolve })
	const resume = new Promise<void>((resolve) => { continueCreate = resolve })
	fixture.context.beforeRpc = async () => { reached(); await resume }
	const create = manager.signRewardLib(envelope(FIXTURE.address), noop)
	await waiting
	const ordinary = assert.rejects(manager.send(ordinaryPm()), /nonce is held/)
	continueCreate()
	assert.equal((await create).stage, 'signed')
	await ordinary
	assert.equal(fixture.context.signed, 1)
	assert.equal(fixture.context.broadcasts, 0)
})

test('a broken-link marker cannot produce a false safe release answer', async (t) => {
	const fixture = setup(t)
	symlinkSync(fixture.archive + '.missing', fixture.archive + '.claim')
	const txm = fixture.start()
	const service = { txm } as SignerService
	assert.equal(SignerService.prototype.pmRewardLibStopReleaseBlocked.call(service), true)
	assert.equal((await txm.signRewardLib(envelope(FIXTURE.address), noop)).stage, 'unknown')
	assert.equal(fixture.context.signed, 0)
})

test('a valid private signature holds CL release until the same generation recovers the durable receipt', async (t) => {
	const fixture = setup(t)
	const approval = envelope(FIXTURE.address)
	const first = fixture.start()
	assert.equal((await first.signRewardLib(approval, noop)).stage, 'signed')
	assert.equal(first.rewardLibBlocksClStopRelease(), false)
	// Simulate a crash after the private archive fsync but before the signed journal row.
	const [intent] = readFileSync(fixture.journal, 'utf8').split('\n')
	writeFileSync(fixture.journal, intent + '\n')
	const restarted = fixture.start()
	assert.equal(restarted.rewardLibStatus().stage, 'signed')
	assert.equal(restarted.rewardLibBlocksClStopRelease(), true)
	await assert.rejects(restarted.signRewardLib({ ...approval, stopGeneration: 'replacement-generation' }, noop),
		/existing RewardLib signing intent does not match/)
	assert.equal(restarted.rewardLibBlocksClStopRelease(), true)
	assert.equal((await restarted.signRewardLib(approval, noop)).stage, 'signed')
	assert.equal(restarted.rewardLibBlocksClStopRelease(), false)
	assert.equal(fixture.context.signed, 1)
	assert.equal(fixture.context.broadcasts, 0)
})

test('the CL consumer completes a proved pre-key refusal and retains specialized durable UNKNOWN separately', async (t) => {
	const fixture = setup(t)
	const txm = fixture.start()
	const approval = envelope(FIXTURE.address)
	t.mock.method(rewardLibModule, 'getProtectedRewardLibApproval', () => approval)
	const completions: unknown[] = []
	const service = {
		config: { pmRewardLibCreate: true, clScopeStop: true }, txm, rewardLibInstance: approval.instance,
		requireUnlocked: () => ({ pm: PM_REWARD_LIB_FROM }), keyring: { info: () => ({ role: 'pm' }) },
		async withAcquiredClStop<T>(generation: string, callback: (lease: { assertCurrent(): void }) => Promise<T>) {
			assert.equal(generation, approval.stopGeneration)
			const result = await callback({ assertCurrent: noop })
			completions.push(result)
			return result
		},
	} as unknown as SignerService

	fixture.context.chain = '0x1'
	await assert.rejects(Object.setPrototypeOf(service, SignerService.prototype).pmRewardLibSign(), /live RewardLib/)
	assert.equal(completions.length, 1)
	assert.equal(txm.rewardLibHasDurableIntent(), false)
	assert.equal(txm.rewardLibBlocksClStopRelease(), false)
	assert.equal(fixture.context.signed, 0)

	fixture.context.chain = '0x36ca6'
	fixture.context.fault = true
	assert.equal((await Object.setPrototypeOf(service, SignerService.prototype).pmRewardLibSign()).stage, 'unknown')
	assert.equal(completions.length, 2)
	assert.equal(txm.rewardLibHasDurableIntent(), true)
	assert.equal(txm.rewardLibBlocksClStopRelease(), true)
	assert.equal(fixture.context.signed, 1)
	assert.equal(fixture.context.broadcasts, 0)
})

test('an unproven specialized write leaves the enclosing consumer intent unfinished', async (t) => {
	const fixture = setup(t)
	const txm = fixture.start()
	const approval = envelope(FIXTURE.address)
	t.mock.method(rewardLibModule, 'getProtectedRewardLibApproval', () => approval)
	let completed = false
	const service = {
		config: { pmRewardLibCreate: true, clScopeStop: true }, txm, rewardLibInstance: approval.instance,
		requireUnlocked: () => ({ pm: PM_REWARD_LIB_FROM }), keyring: { info: () => ({ role: 'pm' }) },
		async withAcquiredClStop<T>(_generation: string, callback: (lease: { assertCurrent(): void }) => Promise<T>) {
			const result = await callback({ assertCurrent: noop })
			completed = true
			return result
		},
	} as unknown as SignerService
	fixture.context.beforeRpc = () => symlinkSync(fixture.archive + '.missing', fixture.archive + '.claim')
	await assert.rejects(Object.setPrototypeOf(service, SignerService.prototype).pmRewardLibSign(), /no confirmed durable signing intent/)
	assert.equal(completed, false)
	assert.equal(txm.rewardLibBlocksClStopRelease(), true)
	assert.equal(fixture.context.signed, 0)
})
