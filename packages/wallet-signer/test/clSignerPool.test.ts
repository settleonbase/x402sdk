import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Interface, getAddress, toQuantity, zeroPadValue } from 'ethers'
import { CL_POOL_CHAIN_ID, ClSignerPool, normalizeClSignerPoolConfig, type ClSignerPoolDeps } from '../src/clSignerPool'
import { ErrorCode } from '../src/errors'
import type { SendRequest } from '../src/txManager'

const VDR = new Interface([
	'function redeemAdmins(address) view returns (bool)',
	'function addRedeemAdmin(address)',
	'event RedeemAdminAdded(address indexed account)',
])
const [PM, CONTRACT, FIRST, SECOND, STAGED, NEXT] = Array.from({ length: 6 }, (_, index) => getAddress(zeroPadValue(`0x${(index + 16).toString(16)}`, 20))) as [string, string, string, string, string, string]
const BLOCK = `0x${'6'.repeat(64)}`
const GRANT = `0x${'7'.repeat(64)}`

function fixture(t: TestContext) {
	const directory = mkdtempSync(join(tmpdir(), 'cl-pool-unit-'))
	const path = join(directory, 'pool.jsonl')
	const active = [FIRST, SECOND]
	const addresses = [...active, STAGED, NEXT]
	const latest = new Set([PM, ...active])
	const finalized = new Set(latest)
	const balances = new Map(active.map((address) => [address, 100n]))
	const failReads = new Set<string>()
	const grants: SendRequest[] = []
	const audit: string[] = []
	let grant: ReturnType<ClSignerPoolDeps['getGrant']>
	let receiptIsFinal = false
	let correctGrantLog = true
	const config = normalizeClSignerPoolConfig({
		client: 'vdr-payout', keyArray: 'cl_test', contract: CONTRACT,
		minWallets: 2, maxWallets: 3, growAtPending: 2, growAfterMs: 0, cooldownMs: 1,
		minGasBalanceWei: '10', maxGrantGasPriceWei: '30000000',
	})!
	let stopped = false
	const deps: ClSignerPoolDeps = {
		registry: () => ({ account: 10, addresses: [...active] }),
		derive: (_account, index) => addresses[index]!,
		reserve: async (account,index) => ({ child:index,address:addresses[index]!,requestId:'cl:'+account+':'+index }),
		confirm: (wallet) => { assert.equal(wallet.address,addresses[wallet.child ?? wallet.index]) },
		activate: async (wallet) => {
			assert.equal(wallet.index, active.length)
			assert.equal(wallet.address, addresses[wallet.index])
			active.push(wallet.address)
		},
		provider: () => ({
			send: async (method, params) => {
				if (Array.isArray(params)) {
					switch (method) {
						case 'eth_chainId': return toQuantity(CL_POOL_CHAIN_ID)
						case 'eth_getBlockByNumber': return { number: '0xa', hash: BLOCK }
						case 'eth_call': {
							const address = getAddress(VDR.decodeFunctionData('redeemAdmins', params[0].data)[0] as string)
							if (failReads.has(address)) throw new Error('mock read failed')
							if (params[1] !== 'latest') assert.deepEqual(params[1], { blockHash: BLOCK, requireCanonical: true })
							const found = (params[1] === 'latest' ? latest : finalized).has(address)
							return `0x${'0'.repeat(63)}${found ? '1' : '0'}`
						}
						case 'eth_getBalance': return toQuantity(balances.get(params[0] as string) ?? 0n)
					}
				}
				throw new Error('unexpected fixture RPC')
			},
			estimateGas: async () => 45_000n,
			getTransactionReceipt: (async () => {
				if (!receiptIsFinal) return null
				const added = VDR.encodeEventLog(VDR.getEvent('RedeemAdminAdded')!, [correctGrantLog ? STAGED : NEXT])
				return { hash: GRANT, from: PM, to: CONTRACT, status: 1, blockNumber: 10, blockHash: BLOCK, logs: [{ address: CONTRACT, ...added }] }
			}) as ReturnType<ClSignerPoolDeps['provider']>['getTransactionReceipt'],
		}),
		pm: () => PM,
		getGrant: () => grant,
		sendGrant: async (request) => {
			grants.push(request)
			grant = { hash: GRANT, from: PM, to: CONTRACT, chainId: request.chainId, array: request.array, method: request.method, data: request.data, value: request.value.toString() }
			latest.add(STAGED)
			throw new Error('test loses the grant ACK after its transaction was recorded')
		},
		inflight: () => 0,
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
		create, path, grants, audit, active, latest, finalized, balances, failReads,
		setStop(value: boolean) { stopped = value },
		confirm(wrongTarget = false) {
			receiptIsFinal = true
			correctGrantLog = !wrongTarget
			finalized.add(STAGED)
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

function pauseRequests(pool: ClSignerPool, keys: string[]) {
	let finish!: () => void
	const hold = new Promise<void>((resolve) => { finish = resolve })
	const observed: string[][] = []
	const jobs = keys.map((key) => pool.withCandidates(key, async (addresses) => {
		observed.push(addresses)
		await hold
	}))
	return { jobs, observed, finish }
}

test('CL pool stages one grant, reconciles a lost response after restart, and waits for exact chain proof plus Gas', async (t) => {
	const f = fixture(t)
	const first = f.create()
	const jobs = pauseRequests(first, ['first', 'second', 'third'])
	await waitFor(() => f.grants.length === 1 && jobs.observed.length === 3 && f.audit.includes('cl.pool.paused'))
	assert.deepEqual(jobs.observed, [[FIRST, SECOND], [FIRST, SECOND], [FIRST, SECOND]])
	assert.equal(f.grants[0]?.from, PM)
	assert.equal(f.grants[0]?.chainId, CL_POOL_CHAIN_ID)
	assert.equal(f.grants[0]?.data, VDR.encodeFunctionData('addRedeemAdmin', [STAGED]))
	assert.deepEqual(f.active, [FIRST, SECOND])
	jobs.finish()
	await Promise.all(jobs.jobs)
	first.stop()

	const resumed = f.create()
	f.confirm(true)
	await waitFor(() => f.audit.filter((event) => event === 'cl.pool.paused').length >= 2)
	assert.deepEqual(f.active, [FIRST, SECOND])
	f.confirm()
	await waitFor(() => f.audit.includes('cl.pool.authorized'))
	assert.deepEqual(f.active, [FIRST, SECOND])
	const pauses = f.audit.filter((event) => event === 'cl.pool.paused').length
	f.setStop(true)
	f.balances.set(STAGED, 100n)
	await waitFor(() => f.audit.filter((event) => event === 'cl.pool.paused').length > pauses)
	assert.deepEqual(f.active, [FIRST, SECOND], 'a previously granted wallet cannot activate under STOP')
	assert.equal(f.grants.length, 1)
	f.setStop(false)
	await waitFor(() => f.audit.includes('cl.pool.active'))
	assert.deepEqual(await resumed.withCandidates('next', async (addresses) => addresses), [FIRST, SECOND, STAGED])
	assert.equal(f.grants.length, 1)
})

test('CL pool counts distinct payment keys and isolates a wallet with failed role reads', async (t) => {
	const f = fixture(t)
	const pool = f.create()
	f.failReads.add(FIRST)
	const jobs = pauseRequests(pool, ['same-key', 'same-key'])
	await waitFor(() => jobs.observed.length === 2)
	assert.deepEqual(jobs.observed, [[SECOND], [SECOND]])
	assert.equal(f.grants.length, 0)
	jobs.finish()
	await Promise.all(jobs.jobs)

	f.failReads.add(SECOND)
	await assert.rejects(pool.withCandidates('different', async () => assert.fail('unproved wallet received a task')), { code: ErrorCode.UPSTREAM })
})

test('CL pool refuses corrupt enrollment history without retiring the seeded registry', async (t) => {
	const f = fixture(t)
	appendFileSync(f.path, '{"route":')
	const pool = f.create()
	await assert.rejects(pool.withCandidates('first', async () => assert.fail('bad journal admitted a task')), { code: ErrorCode.UPSTREAM })
	assert.deepEqual(f.active, [FIRST, SECOND])
	assert.equal(f.grants.length, 0)
})

test('CL pool does not admit a derived address from an unrelated role grant', async (t) => {
	const f = fixture(t)
	f.latest.add(STAGED)
	f.finalized.add(STAGED)
	f.balances.set(STAGED, 100n)
	const pool = f.create()
	const jobs = pauseRequests(pool, ['first', 'second'])
	await waitFor(() => f.audit.includes('cl.pool.planned') && jobs.observed.length === 2)
	jobs.finish()
	await Promise.all(jobs.jobs)
	assert.deepEqual(f.active, [FIRST, SECOND])
	assert.equal(f.grants.length, 0)
	assert.equal(f.audit.includes('cl.pool.authorized'), false)
})
