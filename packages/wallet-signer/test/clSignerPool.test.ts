import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Interface, getAddress, toQuantity, zeroPadValue } from 'ethers'
import { CL_POOL_CHAIN_ID, ClSignerPool, normalizeClSignerPoolConfig, type ClSignerPoolDeps } from '../src/clSignerPool'
import { ErrorCode, SignerError } from '../src/errors'
import type { SendRequest } from '../src/txManager'
import { CL_CLUSTER_GAS_TOPUP_WEI } from '../src/gasKeeper'

const VDR = new Interface([
	'function redeemAdmins(address) view returns (bool)',
	'function admins(address) view returns (bool)',
	'function addRedeemAdmin(address)',
	'event RedeemAdminAdded(address indexed account)',
	'event AdminAdded(address indexed account)',
])
const REDEEM_CLIENT = 'cl-pool-redeem-admin'
const ADMIN_CLIENT = 'pm-grant-admin'
const [PM, CONTRACT, FIRST, SECOND, STAGED, NEXT] = Array.from({ length: 6 }, (_, index) => getAddress(zeroPadValue(`0x${(index + 16).toString(16)}`, 20))) as [string, string, string, string, string, string]
const BLOCK = `0x${'6'.repeat(64)}`
const GRANT = `0x${'7'.repeat(64)}`
const ADMIN_GRANT = `0x${'8'.repeat(64)}`

function receiptFor(hash: string, event: 'RedeemAdminAdded' | 'AdminAdded', target: string) {
	const log = VDR.encodeEventLog(VDR.getEvent(event)!, [target])
	return { hash, from: PM, to: CONTRACT, status: 1, blockNumber: 10, blockHash: BLOCK, logs: [{ address: CONTRACT, ...log }] }
}

/**
 * Fixture for the enrollment engine. Queue pressure is set by the test and reported with `noteQueue()`; the pool has no timer.
 * `mode` is the expansion mode under test. Growth uses queueAbove 1 and sustainMs 0 so that a queue of 2 or 3 counts as pressure here.
 */
function fixture(t: TestContext, mode: 'auto' | 'manual' = 'auto') {
	const directory = mkdtempSync(join(tmpdir(), 'cl-pool-unit-'))
	const path = join(directory, 'pool.jsonl')
	const active = [FIRST, SECOND]
	const addresses = [...active, STAGED, NEXT]
	const latest = new Set([PM, ...active])
	const finalized = new Set(latest)
	const adminLatest = new Set(active)
	const adminFinal = new Set(active)
	const balances = new Map<string, bigint>([...active.map((address) => [address, 100n] as const), [PM, 10n ** 30n]])
	const failReads = new Set<string>()
	const failAdminReads = new Set<string>()
	const grants: SendRequest[] = []
	const adminGrants: string[] = []
	const funds: string[] = []
	const activated: string[] = []
	const audit: string[] = []
	const calls: string[] = []
	let sign = 0
	let clock = Date.now() // the kick window reads this clock through deps.now; the test advances it
	let grant: ReturnType<ClSignerPoolDeps['getGrant']>
	let adminGrant: ReturnType<ClSignerPoolDeps['getGrant']>
	let receiptIsFinal = false
	let correctGrantLog = true
	let adminReceiptIsFinal = false
	const config = normalizeClSignerPoolConfig({
		client: 'vdr-payout', keyArray: 'cl_test', contract: CONTRACT,
		minWallets: 2, maxWallets: 3, growAtPending: 2,
		minGasBalanceWei: '10', maxGrantGasPriceWei: '30000000',
		expansion: { mode, queueAbove: 1, sustainMs: 0, cooldownMs: 1 },
	})!
	let stopped = false
	const deps: ClSignerPoolDeps = {
		now: () => clock,
		registry: () => ({ account: 10, addresses: [...active], children: active.map((_address, index) => index) }),
		derive: (_account, index) => addresses[index]!,
		reserve: async (account, index) => ({ child: index, address: addresses[index]!, requestId: 'cl:' + account + ':' + index }),
		confirm: (wallet) => { assert.equal(wallet.address, addresses[wallet.child ?? wallet.index]) },
		activate: async (wallet) => {
			assert.equal(wallet.index, active.length)
			assert.equal(wallet.address, addresses[wallet.index])
			active.push(wallet.address)
		},
		provider: () => ({
			send: async (method, params) => {
				calls.push(method)
				if (Array.isArray(params)) {
					switch (method) {
						case 'eth_chainId': return toQuantity(CL_POOL_CHAIN_ID)
						case 'eth_getBlockByNumber': return { number: '0xa', hash: BLOCK }
						case 'eth_call': {
							const parsed = VDR.parseTransaction({ data: params[0].data })!
							const address = getAddress(parsed.args[0] as string)
							if ((parsed.name === 'redeemAdmins' && failReads.has(address)) || (parsed.name === 'admins' && failAdminReads.has(address))) throw new Error('mock read failed')
							if (params[1] !== 'latest') assert.deepEqual(params[1], { blockHash: BLOCK, requireCanonical: true })
							const atFinal = params[1] !== 'latest'
							const set = parsed.name === 'redeemAdmins' ? (atFinal ? finalized : latest) : (atFinal ? adminFinal : adminLatest)
							return `0x${'0'.repeat(63)}${set.has(address) ? '1' : '0'}`
						}
						case 'eth_getBalance': return toQuantity(balances.get(params[0] as string) ?? 0n)
					}
				}
				throw new Error('unexpected fixture RPC')
			},
			estimateGas: async () => 45_000n,
			getTransactionReceipt: (async (hash: string) => {
				if (hash === GRANT && receiptIsFinal) return receiptFor(GRANT, 'RedeemAdminAdded', correctGrantLog ? STAGED : NEXT)
				if (hash === ADMIN_GRANT && adminReceiptIsFinal) return receiptFor(ADMIN_GRANT, 'AdminAdded', STAGED)
				return null
			}) as ReturnType<ClSignerPoolDeps['provider']>['getTransactionReceipt'],
		}),
		pm: () => PM,
		getGrant: (client) => (client === REDEEM_CLIENT ? grant : client === ADMIN_CLIENT ? adminGrant : undefined),
		sendGrant: async (request) => {
			grants.push(request)
			grant = { hash: GRANT, from: PM, to: CONTRACT, chainId: request.chainId, array: request.array, method: request.method, data: request.data, value: request.value.toString() }
			latest.add(STAGED)
			throw new Error('test loses the grant ACK after its transaction was recorded')
		},
		grantAdmin: async (address) => {
			adminGrants.push(address)
			adminLatest.add(address)
			adminGrant = { hash: ADMIN_GRANT, from: PM, to: CONTRACT, chainId: CL_POOL_CHAIN_ID, array: 'PM', method: 'pm.grantAdmin', data: '0x', value: '0' }
			return { hash: ADMIN_GRANT, status: 'sent' }
		},
		fund: async (address) => {
			funds.push(address)
			balances.set(address, CL_CLUSTER_GAS_TOPUP_WEI)
		},
		onActive: (address) => { activated.push(address) },
		signQueue: () => sign,
		checkEnrollment: async () => { if (stopped) throw new Error('fixture STOP') },
		canManage: () => true,
		audit: (event) => { audit.push(event.event) },
	}
	const create = () => {
		const pool = new ClSignerPool(config, path, deps)
		pool.start()
		t.after(() => pool.stop())
		return pool
	}
	t.after(() => rmSync(directory, { recursive: true, force: true }))
	return {
		create, path, grants, adminGrants, funds, activated, audit, active, latest, finalized, adminLatest, adminFinal, balances, failReads, failAdminReads, calls,
		setSign(value: number) { sign = value },
			advance(ms: number) { clock += ms },
		setStop(value: boolean) { stopped = value },
		confirm(wrongTarget = false) {
			receiptIsFinal = true
			correctGrantLog = !wrongTarget
			finalized.add(STAGED)
		},
		confirmAdmin() {
			adminReceiptIsFinal = true
			adminFinal.add(STAGED)
		},
	}
}

function waitFor(check: () => boolean): Promise<void> {
	return new Promise((resolve, reject) => {
		const end = Date.now() + 2_000
		const poll = () => {
			if (check()) resolve()
			else if (Date.now() >= end) reject(new Error('CL pool fixture did not reach expected stage'))
			else setTimeout(poll, 10)
		}
		poll()
	})
}

/** What unlock does for each ACTIVE member: one redeem-role read, then the admission Gas read. */
async function seed(pool: ClSignerPool, addresses: string[] = [FIRST, SECOND]): Promise<void> {
	for (const address of addresses) {
		await pool.isRedeemAdmin(address)
		pool.noteBalance(address, 100n)
	}
}

test('a required role or admission-balance read fault is O1, while known no-role and low balance are not faults', async (t) => {
	const failed = fixture(t)
	const failedPool = failed.create()
	for (const address of [FIRST,SECOND]) {
		failed.failReads.add(address)
		await assert.rejects(failedPool.isRedeemAdmin(address))
	}
	await assert.rejects(failedPool.assessWallets(),(error:unknown) => {
		assert.ok(error instanceof SignerError)
		assert.equal(error.code,ErrorCode.UPSTREAM)
		assert.deepEqual(error.data,{ clLastFailure:true,clFailureKind:'O1',clFailureStage:'redeem-role-read',wallet:FIRST })
		return true
	})

	const balanceFault = fixture(t)
	const balanceFaultPool = balanceFault.create()
	await seed(balanceFaultPool)
	balanceFaultPool.noteRequiredReadFailure(FIRST,'admission-balance-read')
	balanceFaultPool.noteRequiredReadFailure(SECOND,'admission-balance-read')
	await assert.rejects(balanceFaultPool.assessWallets(),(error:unknown) =>
		error instanceof SignerError && (error.data as { clFailureStage?:unknown }).clFailureStage === 'admission-balance-read')

	const noRole = fixture(t)
	const noRolePool = noRole.create()
	noRole.latest.delete(FIRST)
	assert.equal(await noRolePool.isRedeemAdmin(FIRST),false)
	assert.equal(await noRolePool.isRedeemAdmin(SECOND),true)
	noRolePool.noteBalance(SECOND,100n)
	// `version` is the HEAD qualificationVersion that assessWallets returns (internal API, 53449b51); the S6 expectation without it is superseded.
	assert.deepEqual(await noRolePool.assessWallets(),{ wallets:[SECOND],complete:true,version:3 },'a successful false role result is known, not a read fault')

	const low = fixture(t)
	const lowPool = low.create()
	await seed(lowPool)
	lowPool.noteBalance(FIRST,0n)
	lowPool.noteBalance(SECOND,0n)
	await assert.rejects(lowPool.assessWallets(),(error:unknown) => {
		assert.ok(error instanceof SignerError)
		assert.equal(error.code,ErrorCode.NO_IDLE_KEY)
		assert.equal((error.data as { clLastFailure?:unknown } | undefined)?.clLastFailure,undefined,'known insufficient balance is not O1')
		return true
	})
})

test('withdrawal admin read faults reject stale eligibility without changing settlement eligibility', async (t) => {
	const f = fixture(t)
	const pool = f.create()
	await seed(pool)
	await pool.readAdmin(FIRST)
	await pool.readAdmin(SECOND)
	f.failAdminReads.add(FIRST)
	await assert.rejects(pool.readAdmin(FIRST), /mock read failed/)
	const settlement = await pool.assessWallets()
	assert.deepEqual(settlement.wallets, [FIRST, SECOND], 'admin read failure must not remove a wallet from settlement')
	const partial = await pool.assessWithdrawWallets()
	assert.deepEqual(partial.wallets, [SECOND], 'partial withdrawal readiness must exclude the failed wallet and preserve the healthy one')
	assert.deepEqual(partial.readFailures, [{ wallet: FIRST, stage: 'admin-role-read' }])
	assert.deepEqual(pool.withdrawWalletAssessment().wallets, [SECOND], 'the read-free withdrawal snapshot excludes the failed wallet')
	f.failAdminReads.add(SECOND)
	await assert.rejects(pool.readAdmin(SECOND), /mock read failed/)
	await assert.rejects(pool.assessWithdrawWallets(), (error: unknown) => {
		assert.ok(error instanceof SignerError)
		assert.equal(error.code, ErrorCode.UPSTREAM)
		assert.deepEqual(error.data, { clLastFailure: true, clFailureKind: 'O1', clFailureStage: 'admin-role-read', wallet: FIRST })
		return true
	})
})

test('withdrawal assessments exclude stale balance facts after a failed read and restore on recovery', async (t) => {
	const f = fixture(t)
	const pool = f.create()
	await seed(pool)
	await pool.readAdmin(FIRST)
	await pool.readAdmin(SECOND)
	pool.noteRequiredReadFailure(FIRST, 'admission-balance-read')
	const partial = await pool.assessWithdrawWallets()
	assert.deepEqual(partial.wallets, [SECOND])
	assert.deepEqual(partial.readFailures, [{ wallet:FIRST, stage:'admission-balance-read' }])
	pool.noteRequiredReadFailure(SECOND, 'admission-balance-read')
	await assert.rejects(pool.assessWithdrawWallets(), (error:unknown) =>
		error instanceof SignerError && error.code === ErrorCode.UPSTREAM &&
		(error.data as {clFailureStage?:unknown}).clFailureStage === 'admission-balance-read')
	pool.noteBalance(FIRST, 100n)
	assert.deepEqual((await pool.assessWithdrawWallets()).wallets, [FIRST], 'a later valid balance read clears only that wallet failure')
})

test('CL pool stages one grant, reconciles a lost response after restart, and admits only after exact chain proof and Gas', async (t) => {
	const f = fixture(t)
	const first = f.create()
	await seed(first)
	f.setSign(3)
	first.noteQueue()
	await waitFor(() => f.grants.length === 1 && f.audit.includes('cl.pool.paused'))
	// Old assertion (withCandidates observed [FIRST, SECOND] per request) is replaced by: the set is read with no chain access.
	const reads = f.calls.length
	assert.deepEqual(await first.eligibleWallets(), [FIRST, SECOND])
	assert.equal(f.calls.length, reads, 'eligibility reads no chain state')
	assert.equal(f.grants[0]?.from, PM)
	assert.equal(f.grants[0]?.chainId, CL_POOL_CHAIN_ID)
	assert.equal(f.grants[0]?.data, VDR.encodeFunctionData('addRedeemAdmin', [STAGED]))
	assert.deepEqual(f.active, [FIRST, SECOND])
	f.setSign(0)
	first.stop()

	const resumed = f.create()
	await seed(resumed)
	f.setStop(true)
	f.confirm(true)
	resumed.noteQueue()
	await waitFor(() => f.audit.filter((event) => event === 'cl.pool.paused').length >= 2)
	assert.deepEqual(f.active, [FIRST, SECOND], 'a wrong grant log is refused before the array entry')
	f.confirm()
	const pauses = f.audit.filter((event) => event === 'cl.pool.paused').length
	f.advance(5000) // 5 s after the last kick on this pool
	resumed.noteQueue()
	await waitFor(() => f.audit.filter((event) => event === 'cl.pool.paused').length > pauses)
	assert.deepEqual(f.active, [FIRST, SECOND], 'a granted wallet cannot enter the array under STOP')
	assert.equal(f.adminGrants.length, 0, 'no addAdmin under STOP')
	assert.equal(f.grants.length, 1)
	f.setStop(false)
	f.advance(5000) // 5 s after the last kick on this pool
	resumed.noteQueue()
	await waitFor(() => f.adminGrants.length === 1)
	// Old assertion (the wallet joined the array only after readback) is replaced: the array entry now precedes addAdmin.
	assert.deepEqual(f.active, [FIRST, SECOND, STAGED])
	assert.deepEqual(f.adminGrants, [STAGED])
	f.confirmAdmin()
	f.advance(5000) // 5 s after the last kick on this pool
	resumed.noteQueue()
	await waitFor(() => f.audit.includes('cl.pool.active'))
	assert.deepEqual(f.activated, [STAGED])
	// Old assertion (withCandidates returned [FIRST, SECOND, STAGED]) is kept; activation records the new member's redeem role and Gas.
	assert.deepEqual(await resumed.eligibleWallets(), [FIRST, SECOND, STAGED])
	assert.equal(f.grants.length, 1)
	assert.equal(f.adminGrants.length, 1)
})

test('CL pool eligibility reads no chain state and isolates a wallet with failed role reads', async (t) => {
	const f = fixture(t)
	const pool = f.create()
	f.failReads.add(FIRST)
	await assert.rejects(pool.isRedeemAdmin(FIRST), /mock read failed/)
	await pool.isRedeemAdmin(SECOND)
	pool.noteBalance(FIRST, 100n)
	pool.noteBalance(SECOND, 100n)
	const reads = f.calls.length
	assert.deepEqual(await pool.eligibleWallets(), [SECOND])
	assert.equal(f.calls.length, reads, 'eligibility reads no chain state')

	// A cold pool has no recorded facts: nothing is usable and the set is incomplete, so it fails closed as UPSTREAM.
	const cold = f.create()
	await assert.rejects(cold.eligibleWallets(), { code: ErrorCode.UPSTREAM })
	assert.equal(f.grants.length, 0)
})

test('CL pool eligibility follows the Gas recorded at each signing read', async (t) => {
	const f = fixture(t)
	const pool = f.create()
	await seed(pool)
	assert.deepEqual(await pool.eligibleWallets(), [FIRST, SECOND])
	pool.noteBalance(SECOND, 9n)
	assert.deepEqual(await pool.eligibleWallets(), [FIRST], 'a recorded balance under the minimum removes the wallet')
	pool.noteBalance(SECOND, 10n)
	assert.deepEqual(await pool.eligibleWallets(), [FIRST, SECOND], 'a recorded balance at the minimum admits it again')
	pool.stop()
})

test('CL pool refuses corrupt enrollment history without retiring the seeded registry', async (t) => {
	const f = fixture(t)
	appendFileSync(f.path, '{"route":')
	const pool = f.create()
	await assert.rejects(pool.eligibleWallets(), { code: ErrorCode.UPSTREAM })
	assert.deepEqual(f.active, [FIRST, SECOND])
	assert.equal(f.grants.length, 0)
})

test('CL pool does not admit a derived address from an unrelated role grant', async (t) => {
	const f = fixture(t)
	f.latest.add(STAGED)
	f.finalized.add(STAGED)
	f.balances.set(STAGED, CL_CLUSTER_GAS_TOPUP_WEI)
	const pool = f.create()
	await seed(pool)
	f.setSign(2)
	pool.noteQueue()
	await waitFor(() => f.audit.includes('cl.pool.planned'))
	assert.deepEqual(await pool.eligibleWallets(), [FIRST, SECOND])
	f.setSign(0)
	assert.deepEqual(f.active, [FIRST, SECOND])
	assert.equal(f.grants.length, 0)
	assert.equal(f.audit.includes('cl.pool.authorized'), false)
	pool.stop()
})

test('CL pool creates no wallet from queue pressure in the default manual mode', async (t) => {
	const f = fixture(t, 'manual')
	const pool = f.create()
	await seed(pool)
	f.setSign(5)
	pool.noteQueue()
	// Several queue events: a growth branch that ignored the mode would have planned and granted by now.
	await new Promise((resolve) => setTimeout(resolve, 400))
	assert.equal(f.audit.includes('cl.pool.planned'), false)
	assert.equal(f.grants.length, 0)
	assert.deepEqual(f.active, [FIRST, SECOND])
	pool.stop()
})
