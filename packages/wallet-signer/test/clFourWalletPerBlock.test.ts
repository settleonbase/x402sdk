import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getAddress, zeroPadValue } from 'ethers'
import { WalletCluster } from '../src/walletCluster'

// Synthetic data only. A real WalletCluster with four wallets and a synthetic block clock: a wallet comes back to the queue only
// after its previous send is "mined", which the clock grants at the next block boundary. The test records how many requests each
// wallet sent in each block and prints the numbers; it sets no throughput line beyond the structural invariants below.
const addr = (n: number) => getAddress(zeroPadValue(`0x${n.toString(16)}`, 20))
const WALLETS = [addr(0x61), addr(0x62), addr(0x63), addr(0x64)]
const REQUESTS = 16
const BLOCK_MS = 150

test('four wallets, one send per wallet per block: per-block send counts are measured and invariants hold', { timeout: 30000 }, async (t) => {
	let block = 0
	let waiters: Array<() => void> = []
	let active = 0
	let maxActive = 0
	const ticker = setInterval(() => { block += 1; const woken = waiters; waiters = []; for (const wake of woken) wake() }, BLOCK_MS)
	t.after(() => clearInterval(ticker))
	const cluster = new WalletCluster({
		completion: () => new Promise<void>((resolve) => { waiters.push(() => { active -= 1; resolve() }) }),
		parkMs: 0, priceBackoffMs: 0, random: () => 0,
	})
	for (const wallet of WALLETS) assert.equal(cluster.addWallet(wallet), true)

	const sends: Array<{ key: string; wallet: string; block: number; at: number }> = []
	const startedAt = Date.now()
	const runs = Array.from({ length: REQUESTS }, (_, i) => cluster.run(`req-${i}`, async (wallet, lease) => {
		lease.occupy()
		active += 1; maxActive = Math.max(maxActive, active)
		sends.push({ key: `req-${i}`, wallet, block, at: Date.now() - startedAt })
		return wallet
	}))
	// Bounded by the test: the whole batch must drain, or the failure is reported by this timer rather than by an outer timeout.
	await Promise.race([
		Promise.all(runs),
		new Promise((_, reject) => setTimeout(() => reject(new Error(`${REQUESTS} requests did not drain within 20s`)), 20000).unref()),
	])

	const perBlock = new Map<number, Map<string, number>>()
	for (const send of sends) {
		const row = perBlock.get(send.block) ?? new Map<string, number>()
		row.set(send.wallet, (row.get(send.wallet) ?? 0) + 1)
		perBlock.set(send.block, row)
	}
	const table = [...perBlock.entries()].sort((a, b) => a[0] - b[0]).map(([b, row]) => ({ block: b, sends: [...row.values()].reduce((x, y) => x + y, 0), perWallet: Object.fromEntries(row) }))
	t.diagnostic('per-block sends (block clock ' + BLOCK_MS + ' ms): ' + JSON.stringify(table))
	t.diagnostic('total sends ' + sends.length + ', blocks used ' + table.length + ', max sends in one block ' + Math.max(...table.map((row) => row.sends)))

	assert.equal(sends.length, REQUESTS, 'every request ran exactly once')
	assert.equal(new Set(sends.map((send) => send.key)).size, REQUESTS, 'no request ran twice')
	assert.ok(sends.every((send) => WALLETS.includes(send.wallet)), 'only the four cluster wallets sent')
	for (const row of table) for (const [wallet, count] of Object.entries(row.perWallet)) assert.equal(count, 1, `wallet ${wallet} sent once in block ${row.block}: a wallet is not reused before its previous send is mined`)
	assert.ok(maxActive <= WALLETS.length, 'never more concurrent leases than wallets')
})
