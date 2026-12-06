/**
 * Claim RPC local-first + public HTTPS fallback (K1).
 * Pure unit coverage of URL validation, ordered send fallback, startup chain probes,
 * lazy verify (UNKNOWN retained), and bootstrap refusal without unhandledRejection.
 * No live network: every sendOne / probe / verifyOne is injected.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
	__engHarnessClaimRpcActiveEndpoints,
	__engHarnessResetClaimRpcBootstrap,
	__engHarnessSetClaimRpcProbe,
	bootstrapClaimRpcEndpoints,
	claimRpcSource,
	formatClaimRpcSourceLabel,
	handleClaimRpcBootstrapFailure,
	parseClaimRpcFallbackUrls,
	sendJsonRpcWithClaimFallback,
	type ClaimRpcTrackedEndpoint,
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

function verified(tag: ClaimRpcTrackedEndpoint['tag'], url: string): ClaimRpcTrackedEndpoint {
	return { url, tag, verified: true }
}

function unverified(tag: ClaimRpcTrackedEndpoint['tag'], url: string): ClaimRpcTrackedEndpoint {
	return { url, tag, verified: false }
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

test('formatClaimRpcSourceLabel: verified as tag; unverified as tag?', () => {
	assert.equal(formatClaimRpcSourceLabel([]), 'none')
	assert.equal(
		formatClaimRpcSourceLabel([
			unverified('local', 'http://127.0.0.1:9/'),
			verified('rpc1', 'https://rpc1.conet.network/'),
			verified('publicrpc', 'https://publicrpc.conet.network/'),
		]),
		'local?,rpc1,publicrpc',
	)
})

test('sendJsonRpcWithClaimFallback: local success never advances', async () => {
	const endpoints: ClaimRpcTrackedEndpoint[] = [
		verified('local', 'https://local.test/'),
		verified('rpc1', 'https://rpc1.conet.network/'),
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
	const endpoints: ClaimRpcTrackedEndpoint[] = [
		verified('local', 'https://local.test/'),
		verified('rpc1', 'https://rpc1.conet.network/'),
		verified('publicrpc', 'https://publicrpc.conet.network/'),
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
	const endpoints: ClaimRpcTrackedEndpoint[] = [
		verified('local', 'https://local.test/'),
		verified('rpc1', 'https://rpc1.conet.network/'),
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
	const endpoints: ClaimRpcTrackedEndpoint[] = [
		verified('local', 'https://local.test/'),
		verified('rpc1', 'https://rpc1.conet.network/'),
		verified('publicrpc', 'https://publicrpc.conet.network/'),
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

test('bootstrapClaimRpcEndpoints: drops local on chain mismatch and keeps public tags verified', async () => {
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
		kept.map((e) => ({ tag: e.tag, verified: e.verified })),
		[
			{ tag: 'rpc1', verified: true },
			{ tag: 'publicrpc', verified: true },
		],
	)
	assert.equal(claimRpcSource(), 'rpc1,publicrpc')
	__engHarnessResetClaimRpcBootstrap()
})

test('bootstrapClaimRpcEndpoints: UNKNOWN keeps local first unverified (local?)', async () => {
	__engHarnessResetClaimRpcBootstrap()
	__engHarnessSetClaimRpcProbe(async (ep) => {
		if (ep.tag === 'local') throw new Error('RPC_CHAIN_ID_UNKNOWN')
	})
	const kept = await bootstrapClaimRpcEndpoints({
		local: { url: 'http://127.0.0.1:9/', tag: 'local' },
		fallbacks: [
			{ url: 'https://rpc1.conet.network/', tag: 'rpc1' },
			{ url: 'https://publicrpc.conet.network/', tag: 'publicrpc' },
		],
	})
	assert.equal(kept[0]?.tag, 'local')
	assert.equal(kept[0]?.verified, false)
	assert.deepEqual(
		kept.slice(1).map((e) => ({ tag: e.tag, verified: e.verified })),
		[
			{ tag: 'rpc1', verified: true },
			{ tag: 'publicrpc', verified: true },
		],
	)
	assert.equal(claimRpcSource(), 'local?,rpc1,publicrpc')
	const snap = __engHarnessClaimRpcActiveEndpoints()
	assert.equal(snap?.[0]?.tag, 'local')
	assert.equal(snap?.[0]?.verified, false)
	__engHarnessResetClaimRpcBootstrap()
})

test('bootstrapClaimRpcEndpoints: all MISMATCH throws CLAIM_RPC_ALL_ENDPOINTS_FAILED', async () => {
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

test('sendJsonRpcWithClaimFallback: lazy verify UNKNOWN then later ok restores local-first', async () => {
	const endpoints: ClaimRpcTrackedEndpoint[] = [
		unverified('local', 'https://local.test/'),
		verified('rpc1', 'https://rpc1.conet.network/'),
	]
	const hits: string[] = []
	const fallbacks: string[] = []
	let localProbe = 0
	const verifyOne = async (ep: ClaimRpcTrackedEndpoint) => {
		if (ep.tag !== 'local') return 'ok' as const
		localProbe += 1
		if (localProbe === 1) return 'unknown' as const
		return 'ok' as const
	}
	// First request: local still UNKNOWN → fall back to rpc1; local stays first unverified.
	const rows1 = await sendJsonRpcWithClaimFallback(endpoints, { id: 1, method: 'eth_chainId', params: [] }, {
		verifyOne,
		sendOne: async (url) => {
			hits.push(url)
			return { ok: true, status: 200, json: { jsonrpc: '2.0', id: 1, result: '0x1' } }
		},
		onFallback: (from, to, reason) => fallbacks.push(`${from}->${to}:${reason}`),
		onSourceChange: () => {},
	})
	assert.equal((rows1[0] as { result: string }).result, '0x1')
	assert.deepEqual(hits, ['https://rpc1.conet.network/'])
	assert.deepEqual(fallbacks, ['local->rpc1:unverified_probe'])
	assert.equal(endpoints[0]?.tag, 'local')
	assert.equal(endpoints[0]?.verified, false)

	hits.length = 0
	fallbacks.length = 0
	// Second request: lazy verify succeeds → local used and marked verified.
	const rows2 = await sendJsonRpcWithClaimFallback(endpoints, { id: 2, method: 'eth_chainId', params: [] }, {
		verifyOne,
		sendOne: async (url) => {
			hits.push(url)
			return { ok: true, status: 200, json: { jsonrpc: '2.0', id: 2, result: '0x2' } }
		},
		onFallback: (from, to, reason) => fallbacks.push(`${from}->${to}:${reason}`),
		onSourceChange: () => {},
	})
	assert.equal((rows2[0] as { result: string }).result, '0x2')
	assert.deepEqual(hits, ['https://local.test/'])
	assert.deepEqual(fallbacks, [])
	assert.equal(endpoints[0]?.verified, true)
	assert.equal(localProbe, 2)
})

test('sendJsonRpcWithClaimFallback: lazy verify MISMATCH permanently drops endpoint', async () => {
	const endpoints: ClaimRpcTrackedEndpoint[] = [
		unverified('local', 'https://local.test/'),
		verified('rpc1', 'https://rpc1.conet.network/'),
	]
	const hits: string[] = []
	const fallbacks: string[] = []
	const rows = await sendJsonRpcWithClaimFallback(endpoints, { id: 1, method: 'eth_chainId', params: [] }, {
		verifyOne: async (ep) => (ep.tag === 'local' ? 'mismatch' : 'ok'),
		sendOne: async (url) => {
			hits.push(url)
			return { ok: true, status: 200, json: { jsonrpc: '2.0', id: 1, result: '0xok' } }
		},
		onFallback: (from, to, reason) => fallbacks.push(`${from}->${to}:${reason}`),
		onSourceChange: () => {},
	})
	assert.equal((rows[0] as { result: string }).result, '0xok')
	assert.deepEqual(hits, ['https://rpc1.conet.network/'])
	assert.deepEqual(fallbacks, ['local->rpc1:chain_mismatch'])
	assert.deepEqual(
		endpoints.map((e) => e.tag),
		['rpc1'],
	)
})

test('sendJsonRpcWithClaimFallback: unverified endpoint never returns business result', async () => {
	const endpoints: ClaimRpcTrackedEndpoint[] = [
		unverified('local', 'https://local.test/'),
		unverified('rpc1', 'https://rpc1.conet.network/'),
	]
	const hits: string[] = []
	await assert.rejects(
		() =>
			sendJsonRpcWithClaimFallback(endpoints, { id: 1, method: 'eth_chainId', params: [] }, {
				verifyOne: async () => 'unknown',
				sendOne: async (url) => {
					hits.push(url)
					return { ok: true, status: 200, json: { jsonrpc: '2.0', id: 1, result: '0xleak' } }
				},
			}),
		/RPC_CHAIN_ID_UNKNOWN/,
	)
	assert.deepEqual(hits, [], 'sendOne must not run for unverified slots that stay UNKNOWN')
})

test('handleClaimRpcBootstrapFailure: catch path does not produce unhandledRejection', async () => {
	__engHarnessResetClaimRpcBootstrap()
	let unhandled = 0
	const onUnhandled = () => {
		unhandled += 1
	}
	process.on('unhandledRejection', onUnhandled)
	try {
		await Promise.reject(new Error('CLAIM_RPC_ALL_ENDPOINTS_FAILED')).catch((error) => {
			handleClaimRpcBootstrapFailure(error)
		})
		await new Promise<void>((resolve) => setImmediate(resolve))
		assert.equal(unhandled, 0)
	} finally {
		process.off('unhandledRejection', onUnhandled)
		__engHarnessResetClaimRpcBootstrap()
	}
})

test('fallback env unset: withFallbackEnv leaves parse empty (behavior unchanged path)', () => {
	withFallbackEnv(undefined, () => {
		assert.deepEqual(parseClaimRpcFallbackUrls(process.env[FALLBACK_ENV]), [])
	})
})
