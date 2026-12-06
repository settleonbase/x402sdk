import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Interface, getAddress, toQuantity, zeroPadValue } from 'ethers'
import { CL_POOL_CHAIN_ID, ClSignerPool, normalizeClSignerPoolConfig, type ClSignerPoolDeps } from '../src/clSignerPool'

// Synthetic fixtures only. The provider is a stub: read-only, no RPC, no transaction.
const addr = (n: number) => getAddress(zeroPadValue(`0x${n.toString(16)}`, 20))
const CONTRACT = addr(0x40)
const [A, B, C, D] = [addr(0x41), addr(0x42), addr(0x43), addr(0x44)] as const
const LOW = 10n
const FUNDED = 10n ** 15n
const VDR = new Interface([
	'function admins(address) view returns (bool)',
	'function redeemAdmins(address) view returns (bool)',
])

type Roles = { admin: boolean; redeem: boolean; balance: bigint }

function pool(members: readonly string[], roles: Record<string, Roles>) {
	const dir = mkdtempSync(join(tmpdir(), 'cl-ready-b4a-'))
	const config = normalizeClSignerPoolConfig({
		client: 'cl-settle', keyArray: ARRAY_NAME, contract: CONTRACT,
		minWallets: 4, maxWallets: 8, growAtPending: 2, growAfterMs: 1000, cooldownMs: 1000,
		minGasBalanceWei: FUNDED.toString(), maxGrantGasPriceWei: '30000000',
	})!
	const deps = {
		registry: () => ({ account: 10, addresses: [...members] }),
		derive: () => { throw new Error('readiness never derives') },
		reserve: async () => { throw new Error('readiness never reserves') },
		confirm: () => undefined,
		activate: async () => undefined,
		provider: () => ({
			send: async (method: string, params: unknown[]) => {
				if (method === 'eth_chainId') return toQuantity(CL_POOL_CHAIN_ID)
				if (method === 'eth_getBalance') return toQuantity(roles[String((params[0] as string)).toLowerCase()]?.balance ?? LOW)
				if (method === 'eth_call') {
					const call = params[0] as { to: string; data: string }
					const isAdmin = call.data.startsWith(VDR.getFunction('admins')!.selector)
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
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	}
}

const ARRAY_NAME = 'cl_pool'

test('B4a readiness: withdrawReady needs one funded admin; fullyReady needs every member with both roles and funded Gas', async () => {
	const members = [A, B, C, D]
	const f = pool(members, {
		[A.toLowerCase()]: { admin: true, redeem: true, balance: FUNDED },
		[B.toLowerCase()]: { admin: true, redeem: false, balance: FUNDED },
		[C.toLowerCase()]: { admin: false, redeem: true, balance: FUNDED },
		[D.toLowerCase()]: { admin: false, redeem: false, balance: FUNDED },
	})
	try {
		const partial = await f.pool.readiness()
		assert.equal(partial.withdrawReady, true, 'one funded admin is enough for withdraw')
		assert.equal(partial.fullyReady, false)
		assert.equal(partial.wallets.length, 4)
		assert.deepEqual(partial.wallets[0]!.roles, { admin: true, redeemAdmin: true })
		assert.equal(partial.wallets[0]!.balance, FUNDED.toString())
	} finally { f.cleanup() }
})

test('B4a readiness: without any funded admin withdraw is not ready', async () => {
	const f = pool([A, B, C, D], {
		[A.toLowerCase()]: { admin: false, redeem: true, balance: FUNDED },
		[B.toLowerCase()]: { admin: true, redeem: true, balance: LOW },
		[C.toLowerCase()]: { admin: false, redeem: true, balance: FUNDED },
		[D.toLowerCase()]: { admin: false, redeem: true, balance: FUNDED },
	})
	try {
		const status = await f.pool.readiness()
		assert.equal(status.withdrawReady, false, 'an admin below the minimum Gas does not count')
		assert.equal(status.fullyReady, false)
	} finally { f.cleanup() }
})

test('B4a readiness: fullyReady holds only when every member holds both roles and minimum Gas', async () => {
	const all: Record<string, Roles> = {}
	for (const wallet of [A, B, C, D]) all[wallet.toLowerCase()] = { admin: true, redeem: true, balance: FUNDED }
	const f = pool([A, B, C, D], all)
	try {
		assert.equal((await f.pool.readiness()).fullyReady, true)
		all[D.toLowerCase()] = { admin: true, redeem: true, balance: FUNDED - 1n }
		assert.equal((await f.pool.readiness()).fullyReady, false, 'one wei under the minimum breaks full readiness')
	} finally { f.cleanup() }
})

test('B4a readiness: fullyReady needs the configured minimum wallet count', async () => {
	const all: Record<string, Roles> = {}
	for (const wallet of [A, B, C]) all[wallet.toLowerCase()] = { admin: true, redeem: true, balance: FUNDED }
	const f = pool([A, B, C], all)
	try {
		const status = await f.pool.readiness()
		assert.equal(status.withdrawReady, true)
		assert.equal(status.fullyReady, false, 'three wallets are below minWallets 4')
	} finally { f.cleanup() }
})
