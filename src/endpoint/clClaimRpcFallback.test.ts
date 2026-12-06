/**
 * Claim RPC local-first + public HTTPS fallback (K1).
 * Pure unit coverage of URL validation, ordered send fallback, and startup chain probes.
 * No live network: every sendOne / probe is injected.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
	__engHarnessResetClaimRpcBootstrap,
	__engHarnessSetClaimRpcProbe,
	bootstrapClaimRpcEndpoints,
	claimRpcSource,
	parseClaimRpcFallbackUrls,
	sendJsonRpcWithClaimFallback,
	type ClaimRpcEndpoint,
} from './validatorClRewardPayoutReporter.js'

const FALLBACK_ENV = 'CONET_VALIDATOR_DEPOSIT_RPC_FALLBACK_URLS'

function withFallbackEnv<T>(value: string | undefined, fn: () => T): T {
	const previous = process.env[FALLBACK_ENV]
	try {
		if (value === undefined) delete process.env[FALLBACK_ENV]
		else process.env[FALLBACK_ENV] = value
		return fn()
	} finally {
		if (previous === undefined) delete process.env[FALLBACK_ENV]
		else process.env[FALLBACK_ENV] = previous
	}
}

test('parseClaimRpcFallbackUrls: unset or empty yields no fallbacks', () => {
	assert.deepEqual(parseClaimRpcFallbackUrls(undefined), [])
	assert.deepEqual(parseClaimRpcFallbackUrls(''), [])
	assert.deepEqual(parseClaimRpcFallbackUrls('  ,  '), [])
})

test('parseClaimRpcFallbackUrls: accepts rpc1 then publicrpc https only', () => {
	const endpoints = parseClaimRpcFallbackUrls('https://rpc1.conet.network,https://publicrpc.conet.network/')
	assert.deepEqual(
		endpoints.map((e) => e.tag),
		['rpc1', 'publicrpc'],
	)
	assert.ok(endpoints.every((e) => e.url.startsWith('https://')))
})

test('parseClaimRpcFallbackUrls: refuses rpc.conet.network, ws/wss, userinfo, non-default port, other hosts', () => {
	const bad = [
		'https://rpc.conet.network',
		'ws://rpc1.conet.network',
		'wss://publicrpc.conet.network',
		'http://rpc1.conet.network',
		'https://user:pass@rpc1.conet.network',
		'https://rpc1.conet.network:8443',
		'https://example.com',
	]
	for (const entry of bad) {
		assert.throws(() => parseClaimRpcFallbackUrls(entry), /CONET_VALIDATOR_DEPOSIT_RPC_FALLBACK_URLS/, entry)
	}
})

test('sendJsonRpcWithClaimFallback: local success never advances', async () => {
	const endpoints: ClaimRpcEndpoint[] = [
		{ url: 'https://local.test/', tag: 'local' },
		{ url: 'https://rpc1.conet.network/', tag: 'rpc1' },
	]
	const hits: string[] = []
	const fallbacks: string[] = []
	const rows = await sendJsonRpcWithClaimFallback(endpoints, { id: 1, method: 'eth_chainId', params: [] }, {
		sendOne: async (url) => {
			hits.push(url)
			return { ok: true, status: 200, json: { jsonrpc: '2.0', id: 1, result: '0x36ca6' } }
		},
		onFallback: (from, to, reason) => fallbacks.push(`${from}->${to}:${reason}`),
	})
	assert.equal(hits.length, 1)
	assert.equal(hits[0], 'https://local.test/')
	assert.deepEqual(fallbacks, [])
	assert.equal((rows[0] as { result: string }).result, '0x36ca6')
})

test('sendJsonRpcWithClaimFallback: timeout then http 5xx then json-rpc error fall back in order', async () => {
	const endpoints: ClaimRpcEndpoint[] = [
		{ url: 'https://local.test/', tag: 'local' },
		{ url: 'https://rpc1.conet.network/', tag: 'rpc1' },
		{ url: 'https://publicrpc.conet.network/', tag: 'publicrpc' },
	]
	const hits: string[] = []
	const fallbacks: string[] = []
	let step = 0
	const rows = await sendJsonRpcWithClaimFallback(endpoints, { id: 1, method: 'eth_blockNumber', params: [] }, {
		sendOne: async (url) => {
			hits.push(url)
			step += 1
			if (step === 1) {
				const err = new Error('timeout') as Error & { code: string }
				err.code = 'TIMEOUT'
				throw err
			}
			if (step === 2) return { ok: false, status: 503, json: null }
			return { ok: true, status: 200, json: { jsonrpc: '2.0', id: 1, result: '0xabc' } }
		},
		onFallback: (from, to, reason) => fallbacks.push(`${from}->${to}:${reason}`),
	})
	assert.deepEqual(hits, [
		'https://local.test/',
		'https://rpc1.conet.network/',
		'https://publicrpc.conet.network/',
	])
	assert.deepEqual(fallbacks, ['local->rpc1:timeout', 'rpc1->publicrpc:http_503'])
	assert.equal((rows[0] as { result: string }).result, '0xabc')
})

test('sendJsonRpcWithClaimFallback: JSON-RPC error on local advances to rpc1', async () => {
	const endpoints: ClaimRpcEndpoint[] = [
		{ url: 'https://local.test/', tag: 'local' },
		{ url: 'https://rpc1.conet.network/', tag: 'rpc1' },
	]
	const fallbacks: string[] = []
	const rows = await sendJsonRpcWithClaimFallback(endpoints, { id: 1, method: 'eth_call', params: [] }, {
		sendOne: async (url) => {
			if (url.includes('local')) {
				return { ok: true, status: 200, json: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'busy' } } }
			}
			return { ok: true, status: 200, json: { jsonrpc: '2.0', id: 1, result: '0x1' } }
		},
		onFallback: (from, to, reason) => fallbacks.push(`${from}->${to}:${reason}`),
	})
	assert.deepEqual(fallbacks, ['local->rpc1:json_rpc_error'])
	assert.equal((rows[0] as { result: string }).result, '0x1')
})

test('sendJsonRpcWithClaimFallback: all endpoints fail throws and records last hop', async () => {
	const endpoints: ClaimRpcEndpoint[] = [
		{ url: 'https://local.test/', tag: 'local' },
		{ url: 'https://rpc1.conet.network/', tag: 'rpc1' },
		{ url: 'https://publicrpc.conet.network/', tag: 'publicrpc' },
	]
	const fallbacks: string[] = []
	await assert.rejects(
		() =>
			sendJsonRpcWithClaimFallback(endpoints, { id: 1, method: 'eth_chainId', params: [] }, {
				sendOne: async () => {
					throw Object.assign(new Error('down'), { code: 'SERVER_ERROR', info: { responseStatus: 500 } })
				},
				onFallback: (from, to, reason) => fallbacks.push(`${from}->${to}:${reason}`),
			}),
		/down|SERVER_ERROR|http/,
	)
	assert.deepEqual(fallbacks, ['local->rpc1:http_500', 'rpc1->publicrpc:http_500'])
})

test('bootstrapClaimRpcEndpoints: drops local on chain mismatch and keeps public tags', async () => {
	__engHarnessResetClaimRpcBootstrap()
	__engHarnessSetClaimRpcProbe(async (ep) => {
		if (ep.tag === 'local') throw new Error('RPC_CHAIN_ID_MISMATCH')
	})
	const kept = await bootstrapClaimRpcEndpoints({
		local: { url: 'http://127.0.0.1:9/', tag: 'local' },
		fallbacks: [
			{ url: 'https://rpc1.conet.network/', tag: 'rpc1' },
			{ url: 'https://publicrpc.conet.network/', tag: 'publicrpc' },
		],
	})
	assert.deepEqual(
		kept.map((e) => e.tag),
		['rpc1', 'publicrpc'],
	)
	assert.equal(claimRpcSource(), 'rpc1,publicrpc')
	__engHarnessResetClaimRpcBootstrap()
})

test('bootstrapClaimRpcEndpoints: all failed throws CLAIM_RPC_ALL_ENDPOINTS_FAILED', async () => {
	__engHarnessResetClaimRpcBootstrap()
	__engHarnessSetClaimRpcProbe(async () => {
		throw new Error('RPC_CHAIN_ID_MISMATCH')
	})
	await assert.rejects(
		() =>
			bootstrapClaimRpcEndpoints({
				local: { url: 'http://127.0.0.1:9/', tag: 'local' },
				fallbacks: [{ url: 'https://rpc1.conet.network/', tag: 'rpc1' }],
			}),
		/CLAIM_RPC_ALL_ENDPOINTS_FAILED/,
	)
	__engHarnessResetClaimRpcBootstrap()
})

test('fallback env unset: withFallbackEnv leaves parse empty (behavior unchanged path)', () => {
	withFallbackEnv(undefined, () => {
		assert.deepEqual(parseClaimRpcFallbackUrls(process.env[FALLBACK_ENV]), [])
	})
})
