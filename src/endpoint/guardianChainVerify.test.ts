/**
 * 读链工具单测（guardianChainVerify.ts 精简后）：有界并发，以及读链源码的 WebSocket 静态扫描。
 * 旧 chain 核验（退避、批次、未确认检查、localCursor 门）已随 CLS5 删除，其专属测试一并删除。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { mapWithConcurrency } from './guardianChainVerify'

test('at most four reads in flight at once (UNCONFIRMED_CONCURRENCY)', async () => {
	let inFlight = 0
	let peak = 0
	const items = Array.from({ length: 20 }, (_, i) => i)
	const out = await mapWithConcurrency(items, 4, async (i) => {
		inFlight += 1
		peak = Math.max(peak, inFlight)
		await new Promise((r) => setTimeout(r, 1))
		inFlight -= 1
		return i * 2
	})
	assert.equal(peak, 4)
	assert.deepEqual(out, items.map((i) => i * 2), 'results keep the input order')
})

// WebSocket (AGENTS.md, no WebSocket): static scan of the direct-read sources. The runtime refusal of ws URLs is not exercised here.
test('no WebSocket in the direct-read sources: no WebSocket provider, no subscription, no ws or wss URL', () => {
	for (const file of ['clBlockCap.ts', 'guardianChainVerify.ts', 'clDirectResolution.ts', 'clResolution.ts']) {
		const src = readFileSync(path.join(__dirname, file), 'utf8')
		assert.doesNotMatch(src, /WebSocketProvider|eth_subscribe|ws:\/\/|wss:\/\//)
	}
})
