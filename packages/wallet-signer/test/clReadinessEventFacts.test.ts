/**
 * Pool-level coverage: the readiness answer is event-maintained and reads no chain state; a chain change is seen only at its
 * event; a failed admin read is recorded as not admin (fail closed); and the withdraw item bound of the canonical batch rule (withdrawMaxItems).
 * Synthetic fixtures only. The provider is a stub: read-only, no RPC, no transaction.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Interface, getAddress, toQuantity, zeroPadValue } from 'ethers'
import { clBatchMaxItems, type ClPolicyRuleShape } from '../src/clAdmission'
import { CL_POOL_CHAIN_ID, ClSignerPool, normalizeClSignerPoolConfig, type ClSignerPoolDeps } from '../src/clSignerPool'

const addr = (n: number) => getAddress(zeroPadValue(`0x${n.toString(16)}`, 20))
const CONTRACT = addr(0x40)
const [A, B, C, D] = [addr(0x41), addr(0x42), addr(0x43), addr(0x44)] as const
const LOW = 10n
const FUNDED = 10n ** 15n
const ARRAY_NAME = 'cl_pool'
const VDR = new Interface([
	'function admins(address) view returns (bool)',
	'function redeemAdmins(address) view returns (bool)',
])

type Roles = { admin: boolean; redeem: boolean; balance: bigint }
type Opts = { failAdmin?: boolean }

function pool(members: readonly string[], roles: Record<string, Roles>, opts: Opts = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'cl-ready-event-facts-'))
	const config = normalizeClSignerPoolConfig({
		client: 'cl-settle', keyArray: ARRAY_NAME, contract: CONTRACT,
		minWallets: 4, maxWallets: 8, growAtPending: 2,
		minGasBalanceWei: FUNDED.toString(), maxGrantGasPriceWei: '30000000',
	})!
	// Every provider call is counted. A readiness answer must leave the count unchanged.
	const chain = { reads: 0 }
	const deps = {
		registry: () => ({ account: 10, addresses: [...members] }),
		derive: () => { throw new Error('readiness never derives') },
		reserve: async () => { throw new Error('readiness never reserves') },
		confirm: () => undefined,
		activate: async () => undefined,
		provider: () => ({
			send: async (method: string, params: unknown[]) => {
				chain.reads++
				if (method === 'eth_chainId') return toQuantity(CL_POOL_CHAIN_ID)
				if (method === 'eth_getBalance') return toQuantity(roles[String((params[0] as string)).toLowerCase()]?.balance ?? LOW)
				if (method === 'eth_call') {
					const call = params[0] as { to: string; data: string }
					const isAdmin = call.data.startsWith(VDR.getFunction('admins')!.selector)
					if (isAdmin && opts.failAdmin) throw new Error('mock admin read failed')
					const who = VDR.decodeFunctionData(isAdmin ? 'admins' : 'redeemAdmins', call.data)[0] as string
					const entry = roles[who.toLowerCase()]
					const flag = entry ? (isAdmin ? entry.admin : entry.redeem) : false
					return zeroPadValue(flag ? '0x01' : '0x00', 32)
				}
				throw new Error('unexpected method ' + method)
			},
			estimateGas: async () => 0n,
			getTransactionReceipt: async () => null,
		}),
		pm: () => addr(0x50),
		getGrant: () => undefined,
		sendGrant: async () => undefined,
		inflight: () => 0,
		canManage: () => true,
		audit: () => undefined,
	} as unknown as ClSignerPoolDeps
	return {
		pool: new ClSignerPool(config, join(dir, 'pool.jsonl'), deps),
		chain,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	}
}

/** The events that carry the facts: admission reads the redeem role, a grant or admission reads the admin role, a Gas check records Gas. */
async function seed(p: ClSignerPool, members: readonly string[], roles: Record<string, Roles>): Promise<void> {
	for (const member of members) {
		await p.isRedeemAdmin(member)
		await p.readAdmin(member)
		p.noteBalance(member, roles[member.toLowerCase()]!.balance)
	}
}

const ALL_FUNDED: Record<string, Roles> = Object.fromEntries([A, B, C, D].map((w) => [w.toLowerCase(), { admin: true, redeem: true, balance: FUNDED }]))

test('readiness reads no chain state: repeated answers leave the provider untouched', async () => {
	const f = pool([A, B, C, D], ALL_FUNDED)
	try {
		await seed(f.pool, [A, B, C, D], ALL_FUNDED)
		const before = f.chain.reads
		for (let i = 0; i < 3; i++) assert.equal(f.pool.readiness().fullyReady, true)
		assert.equal(f.chain.reads, before, 'the readiness answer reads no chain state')
	} finally { f.cleanup() }
})

test('a chain change is seen only at its event: readiness holds the recorded fact until readAdmin runs', async () => {
	const roles: Record<string, Roles> = { ...ALL_FUNDED, [A.toLowerCase()]: { admin: false, redeem: true, balance: FUNDED } }
	const f = pool([A, B, C, D], roles)
	try {
		await seed(f.pool, [A, B, C, D], roles)
		assert.equal(f.pool.readiness().wallets[0]!.roles.admin, false)
		// The grant happens on chain; no event has read it yet, so the answer does not change.
		roles[A.toLowerCase()] = { admin: true, redeem: true, balance: FUNDED }
		assert.equal(f.pool.readiness().wallets[0]!.roles.admin, false, 'no read between events')
		// The admin read is the grant event.
		assert.equal(await f.pool.readAdmin(A), true)
		assert.equal(f.pool.readiness().wallets[0]!.roles.admin, true)
	} finally { f.cleanup() }
})

test('a member no event has recorded is not ready and reports zero Gas (fail closed)', async () => {
	const f = pool([A, B, C, D], ALL_FUNDED)
	try {
		const status = f.pool.readiness()
		assert.equal(status.withdrawReady, false)
		assert.equal(status.fullyReady, false)
		assert.deepEqual(status.wallets[0], { address: A, roles: { admin: false, redeemAdmin: false }, balance: '0' })
		assert.equal(f.chain.reads, 0, 'an unseeded answer reads nothing either')
	} finally { f.cleanup() }
})

test('a failed admin read records the member as not admin (fail closed)', async () => {
	const opts = { failAdmin: false }
	const f = pool([A, B, C, D], ALL_FUNDED, opts)
	try {
		await seed(f.pool, [A, B, C, D], ALL_FUNDED)
		assert.equal(f.pool.readiness().wallets[0]!.roles.admin, true, 'the admin fact is recorded before the failure')
		opts.failAdmin = true
		await assert.rejects(f.pool.readAdmin(A), /mock admin read failed/)
		const status = f.pool.readiness()
		assert.equal(status.wallets[0]!.roles.admin, false, 'the failed read overwrites the earlier admin fact')
		assert.equal(status.wallets[1]!.roles.admin, true, 'the other members keep their facts')
		assert.equal(status.fullyReady, false, 'a member that is not admin breaks full readiness')
	} finally { f.cleanup() }
})

const batchRule = (maxItems: [number, number], extra: Partial<ClPolicyRuleShape> = {}): ClPolicyRuleShape => ({
	to: CONTRACT,
	selectors: ['withdrawNativeBatch(address[],uint256[])'],
	maxValueWei: '0',
	maxGas: 1000000,
	args: {
		'0': { minItems: 1, maxItems: maxItems[0] },
		'1': { minItems: 1, maxItems: maxItems[1] },
	},
	equalArrays: [0, 1],
	...extra,
})

test('withdrawMaxItems: the route bound is the smaller of the two canonical maxItems, and 0 without a canonical batch rule', () => {
	assert.equal(clBatchMaxItems([batchRule([20, 50])], CONTRACT), 20, 'the recipient bound binds')
	assert.equal(clBatchMaxItems([batchRule([50, 30])], CONTRACT), 30, 'the amount bound binds')
	assert.equal(clBatchMaxItems([batchRule([12, 50]), batchRule([40, 40])], CONTRACT), 12, 'the smallest across batch rules')
	assert.equal(clBatchMaxItems([], CONTRACT), 0, 'no rule')
	assert.equal(clBatchMaxItems([{ ...batchRule([20, 20]), selectors: ['withdrawNative(address,uint256)'] }], CONTRACT), 0, 'a single-recipient rule is not batch')
	const noItemsIn: ClPolicyRuleShape = { ...batchRule([20, 20]), args: { '0': { minItems: 1, maxItems: 20 }, '1': { minItems: 1, maxItems: 20 } } }
	const listed: ClPolicyRuleShape = { ...batchRule([20, 20]), args: { '0': { itemsIn: ['0x000000000000000000000000000000000000dEaD'], minItems: 1, maxItems: 20 }, '1': { minItems: 1, maxItems: 20 } } }
	assert.equal(clBatchMaxItems([listed], CONTRACT), 0, 'a rule that still lists recipients is not canonical')
	assert.equal(clBatchMaxItems([noItemsIn], CONTRACT), 20, 'a rule without a recipient list is canonical')
	assert.equal(clBatchMaxItems([batchRule([20, 20])], addr(0x99)), 0, 'a rule on another contract does not count')
})
