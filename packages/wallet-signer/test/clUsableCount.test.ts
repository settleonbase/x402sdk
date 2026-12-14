import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Interface, getAddress, toQuantity, zeroPadValue } from 'ethers'
import { CL_POOL_CHAIN_ID, ClSignerPool, normalizeClSignerPoolConfig, type ClSignerPoolDeps } from '../src/clSignerPool'

const addr = (n: number) => getAddress(zeroPadValue(`0x${n.toString(16)}`, 20))
const CONTRACT = addr(0x40)
const [A, B] = [addr(0x41), addr(0x42)] as const
const FUNDED = 10n ** 15n
const LOW = 1n
const VDR = new Interface([
	'function admins(address) view returns (bool)',
	'function redeemAdmins(address) view returns (bool)',
])

type Roles = { admin: boolean; redeem: boolean; balance: bigint }

function pool(members: readonly string[], roles: Record<string, Roles>, minWallets = 2, invalidJournal = false) {
	const dir = mkdtempSync(join(tmpdir(), 'cl-usable-'))
	const config = normalizeClSignerPoolConfig({
		client: 'vdr-payout', keyArray: 'cl_pool', contract: CONTRACT,
		minWallets, maxWallets: 8, growAtPending: 2,
		minGasBalanceWei: FUNDED.toString(), maxGrantGasPriceWei: '30000000',
	})!
	const deps = {
		registry: () => ({ account: 10, addresses: [...members] }),
		derive: () => { throw new Error('usableCount never derives') },
		reserve: async () => { throw new Error('usableCount never reserves') },
		confirm: () => undefined,
		activate: async () => undefined,
		provider: () => ({
			send: async (method: string, params: unknown[]) => {
				if (method === 'eth_chainId') return toQuantity(CL_POOL_CHAIN_ID)
				if (method === 'eth_getBalance') return toQuantity(roles[String((params[0] as string)).toLowerCase()]?.balance ?? LOW)
				if (method === 'eth_call') {
					const call = params[0] as { data: string }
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
	const journal = join(dir, 'pool.jsonl')
	if (invalidJournal) writeFileSync(journal, '{broken json\n', { mode: 0o600 })
	return {
		pool: new ClSignerPool(config, journal, deps),
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	}
}

async function seed(p: ClSignerPool, members: readonly string[], roles: Record<string, Roles>): Promise<void> {
	for (const member of members) {
		const role = roles[member.toLowerCase()]!
		await p.isRedeemAdmin(member)
		await p.readAdmin(member)
		p.noteBalance(member, role.balance)
	}
}

test('usableCount counts only ACTIVE wallets with admin+redeemAdmin and funded balance', async () => {
	const members = [A, B]
	const roles = {
		[A.toLowerCase()]: { admin: true, redeem: true, balance: FUNDED },
		[B.toLowerCase()]: { admin: true, redeem: false, balance: FUNDED },
	}
	const f = pool(members, roles)
	try {
		assert.equal(f.pool.usableCount(), 0, 'before facts are recorded, fail closed')
		await seed(f.pool, members, roles)
		assert.equal(f.pool.usableCount(), 1)
		await f.pool.isRedeemAdmin(B)
		f.pool.noteBalance(B, FUNDED)
		// B still lacks admin fact as true with redeem — set redeem via chain then re-read
		roles[B.toLowerCase()]!.redeem = true
		await f.pool.isRedeemAdmin(B)
		await f.pool.readAdmin(B)
		assert.equal(f.pool.usableCount(), 2)
		f.pool.noteBalance(A, LOW)
		assert.equal(f.pool.usableCount(), 1, 'underfunded wallet drops out')
	} finally {
		f.cleanup()
	}
})

test('a required admission read failure excludes that wallet and lock clears qualification cache', async () => {
	const members = [A, B]
	const roles = {
		[A.toLowerCase()]: { admin: true, redeem: true, balance: FUNDED },
		[B.toLowerCase()]: { admin: true, redeem: true, balance: FUNDED },
	}
	const f = pool(members, roles)
	try {
		await seed(f.pool, members, roles)
		assert.equal(f.pool.usableCount(), 2)
		f.pool.noteRequiredReadFailure(A, 'admission-balance-read')
		assert.equal(f.pool.usableCount(), 1, 'a failed required read cannot qualify for signing')
		f.pool.clearQualificationCache()
		assert.equal(f.pool.usableCount(), 0, 'lock removes all volatile qualification facts')
		assert.equal(f.pool.factsPending(), true)
	} finally {
		f.cleanup()
	}
})

test('advanceReplenish returns at-min-wallets wait when already usable enough', async () => {
	const members = [A, B]
	const roles = {
		[A.toLowerCase()]: { admin: true, redeem: true, balance: FUNDED },
		[B.toLowerCase()]: { admin: true, redeem: true, balance: FUNDED },
	}
	const f = pool(members, roles, 2)
	try {
		await seed(f.pool, members, roles)
		const result = await f.pool.advanceReplenish()
		assert.deepEqual(result, { kind: 'wait', reason: 'at-min-wallets' })
	} finally {
		f.cleanup()
	}
})

test('pending balance fact waits before reserve even below maxWallets', async () => {
	const roles = { [A.toLowerCase()]: { admin: true, redeem: true, balance: FUNDED } }
	const f = pool([A], roles, 2)
	try {
		await f.pool.isRedeemAdmin(A)
		await f.pool.readAdmin(A)
		assert.equal(f.pool.factsPending(), true)
		assert.deepEqual(await f.pool.advanceReplenish(), { kind: 'wait', reason: 'admin-read' })
		assert.equal(f.pool.usableCount(), 0)
	} finally {
		f.cleanup()
	}
})

test('factsPending clears a wallet once any known fact proves it ineligible', async () => {
	const roles = { [A.toLowerCase()]: { admin: false, redeem: false, balance: FUNDED } }
	const cases: { name: string; prove: (pool: ClSignerPool) => Promise<void> }[] = [
		{ name: 'admin=false', prove: async (p) => { await p.readAdmin(A) } },
		{ name: 'redeemAdmin=false', prove: async (p) => { await p.isRedeemAdmin(A) } },
		{ name: 'known zero balance', prove: async (p) => { p.noteBalance(A, 0n) } },
		{ name: 'known low balance', prove: async (p) => { p.noteBalance(A, LOW) } },
	]
	for (const item of cases) {
		const f = pool([A], roles, 2)
		try {
			await item.prove(f.pool)
			assert.equal(f.pool.factsPending(), false, item.name)
		} finally {
			f.cleanup()
		}
	}
})

test('factsPending remains true for an eligible-or-unknown wallet with genuinely missing facts', async () => {
	const roles = { [A.toLowerCase()]: { admin: true, redeem: true, balance: FUNDED } }
	const f = pool([A], roles, 2)
	try {
		await f.pool.readAdmin(A)
		assert.equal(f.pool.factsPending(), true, 'redeemAdmin and balance are still unknown')
	} finally {
		f.cleanup()
	}
})

test('untrusted pool journal cannot count active wallets or replenish', async () => {
	const roles = { [A.toLowerCase()]: { admin: true, redeem: true, balance: FUNDED } }
	const f = pool([A], roles, 2, true)
	try {
		assert.equal(f.pool.usableCount(), 0)
		assert.equal(f.pool.factsPending(), true)
		assert.deepEqual(await f.pool.advanceReplenish(), { kind: 'blocked', reason: 'journal-unavailable' })
	} finally {
		f.cleanup()
	}
})
