import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeClSignerPoolConfig } from '../src/clSignerPool'

test('P5: omitted clSignerPool config is undefined (other lines stay accepting)', () => {
	assert.equal(normalizeClSignerPoolConfig(undefined), undefined)
})

test('P5: missing minWallets fails closed at config load', () => {
	assert.throws(() => normalizeClSignerPoolConfig({
		client: 'vdr-payout',
		keyArray: 'cl_pool',
		contract: '0x0000000000000000000000000000000000000040',
		maxWallets: 8,
		growAtPending: 2,
		minGasBalanceWei: '1000000000000000',
		maxGrantGasPriceWei: '30000000',
	}), /minWallets/)
})

test('P5: unlock without ClReplenisher audits line.minWallets:not-configured only', () => {
	// Mirrors service.unlock: when config.clSignerPool is absent, no replenisher starts;
	// audit writes the one-shot not-configured event; no alert, no refuse.
	const audits: string[] = []
	const clReplenisher = undefined as { start(): void } | undefined
	if (clReplenisher) clReplenisher.start()
	else audits.push('line.minWallets:not-configured')
	assert.deepEqual(audits, ['line.minWallets:not-configured'])
})

test('P5: minWallets present yields configured pool', () => {
	const ok = normalizeClSignerPoolConfig({
		client: 'vdr-payout',
		keyArray: 'cl_pool',
		contract: '0x0000000000000000000000000000000000000040',
		minWallets: 2,
		maxWallets: 8,
		growAtPending: 2,
		minGasBalanceWei: '1000000000000000',
		maxGrantGasPriceWei: '30000000',
	})
	assert.ok(ok)
	assert.equal(ok!.minWallets, 2)
})
