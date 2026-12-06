/**
 * Claim RPC local-first + public HTTPS fallback (K1).
 * Pure unit coverage of URL validation, ordered send fallback, startup chain probes,
 * lazy verify (UNKNOWN retained), identity-based MISMATCH drop, bootstrap refusal,
 * and createClaimRpcProvider shape when fallbacks are unset.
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
	createClaimRpcProvider,
	formatClaimRpcSourceLabel,
	handleClaimRpcBootstrapFailure,
	isClaimRpcFallbackProvider,
	parseClaimRpcFallbackUrls,
	scheduleClaimRpcBootstrapAfterChallenge,
	sendJsonRpcWithClaimFallback,
	type ClaimRpcTrackedEndpoint,
} from './validatorClRewardPayoutReporter.js'

const FALLBACK_ENV = 'CONET_VALIDATOR_DEPOSIT_RPC_FALLBACK_URLS'
const LOCAL_RPC_ENV = 'CONET_VALIDATOR_DEPOSIT_RPC_URL'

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

function withLocalRpcEnv<T>(value: string | undefined, fn: () => T): T {
	const previous = process.env[LOCAL_RPC_ENV]
	try {
		if (value === undefined) delete process.env[LOCAL_RPC_ENV]
		else process.env[LOCAL_RPC_ENV] = value
		return fn()
	} finally {
		if (previous === undefined) delete process.env[LOCAL_RPC_ENV]
		else process.env[LOCAL_RPC_ENV] = previous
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
	assert.ok(endpoints.every((e) => e.url === `https://${e.tag === 'rpc1' ? 'rpc1' : 'publicrpc'}.conet.network/`))
})

test('parseClaimRpcFallbackUrls: refuses rpc.conet.network, ws/wss, userinfo, non-default port, other hosts', () => {
	const cases: Array<{ entry: string; category: string }> = [
		{ entry: 'https://rpc.conet.network', category: 'host_not_allowed' },
		{ entry: 'ws://rpc1.conet.network', category: 'ws_refused' },
		{ entry: 'wss://publicrpc.conet.network', category: 'ws_refused' },
		{ entry: 'http://rpc1.conet.network', category: 'not_https' },
		{ entry: 'https://user:pass@rpc1.conet.network', category: 'userinfo_refused' },
		{ entry: 'https://rpc1.conet.network:8443', category: 'port_refused' },
		{ entry: 'https://example.com', category: 'host_not_allowed' },
	]
	for (const { entry, category } of cases) {
		assert.throws(
			() => parseClaimRpcFallbackUrls(entry),
			(error: unknown) => {
				const message = (error as Error).message
				assert.match(message, /^DEPOSIT_RPC_FALLBACK_URL_INVALID segment \d+: /)
				assert.ok(message.includes(category), message)
				assert.equal(message.includes(entry), false, 'refusal must not embed the raw URL')
				assert.equal(message.includes('user:pass'), false)
				return true
			},
			entry,
		)
	}
})

test('parseClaimRpcFallbackUrls: refuses trailing-dot, percent non-whitelist, IDN, userinfo@evil, path, query, order, duplicate', () => {
	const cases: Array<{ entry: string; category: string; leak?: string }> = [
		{ entry: 'https://rpc1.conet.network.', category: 'host_not_allowed' },
		{ entry: 'https://evil%2eexample.com', category: 'host_not_allowed' },
		{ entry: 'https://xn--ls8h.example', category: 'host_not_allowed' },
		{ entry: 'https://rpc1.conet.network@evil.example', category: 'userinfo_refused', leak: 'rpc1.conet.network@evil' },
		{ entry: 'https://rpc1.conet.network/path', category: 'path_refused' },
		{ entry: 'https://rpc1.conet.network/?q=1', category: 'path_refused' },
		{ entry: 'https://rpc1.conet.network/#frag', category: 'path_refused' },
		{ entry: 'https://publicrpc.conet.network,https://rpc1.conet.network', category: 'order' },
		{ entry: 'https://rpc1.conet.network,https://rpc1.conet.network/', category: 'duplicate' },
		{ entry: 'https://publicrpc.conet.network,https://publicrpc.conet.network', category: 'duplicate' },
	]
	for (const { entry, category, leak } of cases) {
		assert.throws(
			() => parseClaimRpcFallbackUrls(entry),
			(error: unknown) => {
				const message = (error as Error).message
				assert.match(message, /^DEPOSIT_RPC_FALLBACK_URL_INVALID segment \d+: /)
				assert.ok(message.includes(`: ${category}`), message)
				assert.equal(message.includes('https://'), false, `must not embed URL: ${message}`)
				assert.equal(message.includes('user:'), false)
				assert.equal(message.includes('pass'), false)
				if (leak) assert.equal(message.includes(leak), false, message)
				return true
			},
			entry,
		)
	}
	// Percent-decoding a whitelist host still matches the set (WHATWG), never leaks the encoded form in errors.
	const decoded = parseClaimRpcFallbackUrls('https://rpc1%2econet%2enetwork')
	assert.deepEqual(decoded.map((e) => e.tag), ['rpc1'])
})

test('parseClaimRpcFallbackUrls: an empty query or an empty fragment is refused as path_refused (K1 review M1)', () => {
	const entries = ['https://rpc1.conet.network?', 'https://rpc1.conet.network/?', 'https://rpc1.conet.network#', 'https://rpc1.conet.network/#']
	for (const entry of entries) {
		assert.throws(
			() => parseClaimRpcFallbackUrls(entry),
			(error: unknown) => {
				const message = (error as Error).message
				assert.equal(message, 'DEPOSIT_RPC_FALLBACK_URL_INVALID segment 1: path_refused', entry)
				assert.equal(message.includes('rpc1.conet.network'), false, `must not embed the URL: ${message}`)
				return true
			},
			entry,
		)
	}
})

test('parseClaimRpcFallbackUrls: single host (rpc1-only or publicrpc-only) is allowed', () => {
	assert.deepEqual(
		parseClaimRpcFallbackUrls('https://rpc1.conet.network').map((e) => e.tag),
		['rpc1'],
	)
	assert.deepEqual(
		parseClaimRpcFallbackUrls('https://publicrpc.conet.network/').map((e) => e.tag),
		['publicrpc'],
	)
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

test('createClaimRpcProvider: unset fallback env is not ClaimRpcFallbackProvider', () => {
	withFallbackEnv(undefined, () => {
		withLocalRpcEnv('http://127.0.0.1:9/', () => {
			__engHarnessResetClaimRpcBootstrap()
			const provider = createClaimRpcProvider()
			assert.equal(isClaimRpcFallbackProvider(provider), false)
		})
	})
})

test('createClaimRpcProvider: configured fallbacks use ClaimRpcFallbackProvider', () => {
	withFallbackEnv('https://rpc1.conet.network,https://publicrpc.conet.network', () => {
		withLocalRpcEnv('http://127.0.0.1:9/', () => {
			__engHarnessResetClaimRpcBootstrap()
			const provider = createClaimRpcProvider()
			assert.equal(isClaimRpcFallbackProvider(provider), true)
		})
	})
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
			if (step === 2) return { ok: false, status: 503, json: {} }
			return { ok: true, status: 200, json: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'busy' } } }
		},
		onFallback: (from, to, reason) => fallbacks.push(`${from}->${to}:${reason}`),
	})
	assert.deepEqual(hits, [
		'https://local.test/',
		'https://rpc1.conet.network/',
		'https://publicrpc.conet.network/',
	])
	assert.ok(fallbacks.some((f) => f.startsWith('local->rpc1:')))
	assert.ok(fallbacks.some((f) => f.startsWith('rpc1->publicrpc:')))
	assert.equal((rows[0] as { error?: { message: string } }).error?.message, 'busy')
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

test('sendJsonRpcWithClaimFallback: concurrent MISMATCH drops by object identity (not stale index)', async () => {
	const local = unverified('local', 'https://local.test/')
	const rpc1 = verified('rpc1', 'https://rpc1.conet.network/')
	const publicrpc = verified('publicrpc', 'https://publicrpc.conet.network/')
	const endpoints: ClaimRpcTrackedEndpoint[] = [local, rpc1, publicrpc]
	let release!: () => void
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	let localVerifyStarts = 0
	const verifyOne = async (ep: ClaimRpcTrackedEndpoint) => {
		if (ep === local) {
			localVerifyStarts += 1
			await gate
			return 'mismatch' as const
		}
		return 'ok' as const
	}
	const sendOne = async (url: string) => ({
		ok: true,
		status: 200,
		json: { jsonrpc: '2.0', id: 1, result: url.includes('publicrpc') ? '0xpub' : '0xrpc1' },
	})
	const p1 = sendJsonRpcWithClaimFallback(endpoints, { id: 1, method: 'eth_chainId', params: [] }, {
		verifyOne,
		sendOne,
		onSourceChange: () => {},
	})
	const p2 = sendJsonRpcWithClaimFallback(endpoints, { id: 2, method: 'eth_chainId', params: [] }, {
		verifyOne,
		sendOne,
		onSourceChange: () => {},
	})
	await Promise.resolve()
	assert.equal(localVerifyStarts, 2)
	release()
	const [r1, r2] = await Promise.all([p1, p2])
	assert.ok((r1[0] as { result: string }).result)
	assert.ok((r2[0] as { result: string }).result)
	assert.equal(endpoints.includes(local), false, 'local must be dropped')
	assert.equal(endpoints.includes(rpc1), true, 'rpc1 must survive concurrent identity drop')
	assert.equal(endpoints.includes(publicrpc), true, 'publicrpc must survive concurrent identity drop')
	assert.deepEqual(
		endpoints.map((e) => e.tag),
		['rpc1', 'publicrpc'],
	)
})

test('sendJsonRpcWithClaimFallback: a concurrent drop of an earlier slot does not skip the next untried object (K1 review M2)', async () => {
	// Timing from the review: X verifies local and gets MISMATCH; Y verifies local, gets UNKNOWN, and moves on to rpc1.
	// X drops local, so rpc1 moves to index 0 while Y still waits on it. Y must not lose publicrpc.
	const local = unverified('local', 'https://local.test/')
	const rpc1 = unverified('rpc1', 'https://rpc1.conet.network/')
	const publicrpc = verified('publicrpc', 'https://publicrpc.conet.network/')
	const endpoints: ClaimRpcTrackedEndpoint[] = [local, rpc1, publicrpc]
	let releaseLocal!: () => void
	const gateLocal = new Promise<void>((resolve) => {
		releaseLocal = resolve
	})
	let releaseRpc1!: () => void
	const gateRpc1 = new Promise<void>((resolve) => {
		releaseRpc1 = resolve
	})
	let localVerifies = 0
	const verifyOne = async (ep: ClaimRpcTrackedEndpoint) => {
		if (ep === local) {
			localVerifies += 1
			if (localVerifies === 1) {
				await gateLocal
				return 'mismatch' as const
			}
			return 'unknown' as const
		}
		if (ep === rpc1) {
			await gateRpc1
			return 'mismatch' as const
		}
		return 'ok' as const
	}
	const sendOne = async (url: string) => ({
		ok: true,
		status: 200,
		json: { jsonrpc: '2.0', id: 1, result: url.includes('publicrpc') ? '0xpub' : '0xrpc1' },
	})
	const options = { verifyOne, sendOne, onSourceChange: () => {} }
	const pX = sendJsonRpcWithClaimFallback(endpoints, { id: 1, method: 'eth_chainId', params: [] }, options)
	const pY = sendJsonRpcWithClaimFallback(endpoints, { id: 2, method: 'eth_chainId', params: [] }, options)
	await new Promise<void>((resolve) => setImmediate(resolve))
	assert.equal(localVerifies, 2, 'X and Y both verify local')
	releaseLocal()
	await new Promise<void>((resolve) => setImmediate(resolve))
	releaseRpc1()
	const [rX, rY] = await Promise.all([pX, pY])
	assert.equal((rY[0] as { result: string }).result, '0xpub', 'Y reaches publicrpc and returns its result, without RPC_CHAIN_ID_UNKNOWN')
	assert.equal((rX[0] as { result: string }).result, '0xpub')
	assert.deepEqual(
		endpoints.map((e) => e.tag),
		['publicrpc'],
		'local and rpc1 are dropped by identity',
	)
})

test('sendJsonRpcWithClaimFallback: a mismatch drop advances to the next untried object in the same call (K1 review M2)', async () => {
	const local = unverified('local', 'https://local.test/')
	const rpc1 = verified('rpc1', 'https://rpc1.conet.network/')
	const endpoints: ClaimRpcTrackedEndpoint[] = [local, rpc1]
	const hits: string[] = []
	const rows = await sendJsonRpcWithClaimFallback(endpoints, { id: 1, method: 'eth_chainId', params: [] }, {
		verifyOne: async () => 'mismatch',
		sendOne: async (url) => {
			hits.push(url)
			return { ok: true, status: 200, json: { jsonrpc: '2.0', id: 1, result: '0xrpc1' } }
		},
		onSourceChange: () => {},
	})
	assert.equal((rows[0] as { result: string }).result, '0xrpc1')
	assert.deepEqual(hits, ['https://rpc1.conet.network/'], 'the dropped slot is never sent; the next untried one is')
	assert.deepEqual(endpoints.map((e) => e.tag), ['rpc1'])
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

test('scheduleClaimRpcBootstrapAfterChallenge: production catch path handles bootstrap failure', async () => {
	__engHarnessResetClaimRpcBootstrap()
	__engHarnessSetClaimRpcProbe(async () => {
		throw new Error('RPC_CHAIN_ID_MISMATCH')
	})
	let unhandled = 0
	const onUnhandled = () => {
		unhandled += 1
	}
	process.on('unhandledRejection', onUnhandled)
	let began = 0
	try {
		scheduleClaimRpcBootstrapAfterChallenge(
			{
				local: { url: 'http://127.0.0.1:9/', tag: 'local' },
				fallbacks: [{ url: 'https://rpc1.conet.network/', tag: 'rpc1' }],
			},
			() => {
				began += 1
			},
		)
		await new Promise<void>((resolve) => setTimeout(resolve, 50))
		assert.equal(unhandled, 0, 'production .catch must swallow bootstrap rejection')
		assert.equal(began, 0, 'beginWorkers must not run after bootstrap failure')
	} finally {
		process.off('unhandledRejection', onUnhandled)
		__engHarnessResetClaimRpcBootstrap()
	}
})

test('handleClaimRpcBootstrapFailure: a rejection handed over by a catch written in this test leaves no unhandledRejection (S4: the production .catch site is covered by the scheduling test above)', async () => {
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
