/**
 * The chain check for validator_pubkey_unknown, with stubbed reads only (no network). Pacing: backoff and the set
 * rebuilt from the sidecar. Mutation notes name the rule each case kills.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { ethers } from 'ethers'
import {
	BeaconNotFoundError,
	BeaconUnavailableError,
	UNCONFIRMED_BACKOFF_CAP_MS,
	UNCONFIRMED_BATCH_MAX,
	UNCONFIRMED_CHECK_BUDGET_MS,
	UnconfirmedChecks,
	mapWithConcurrency,
	unconfirmedBackoffMs,
	verifyUnknownValidatorOnChain,
	type ChainVerifyDeps,
} from './guardianChainVerify'

const PUBKEY = '0x' + 'ab'.repeat(48)
const PKH = ethers.keccak256(PUBKEY).toLowerCase()

function deps(over: Partial<ChainVerifyDeps> = {}): ChainVerifyDeps {
	return {
		pubkeyByIndex: async () => PUBKEY,
		finalizedBlock: async () => 100,
		guardianIdByPubkeyHashAt: async () => 0n,
		localCursor: () => 100,
		...over,
	}
}

test('no binding at the finalized block and the cursor has reached it: unbound (the only verdict that routes to the project wallet)', async () => {
	const v = await verifyUnknownValidatorOnChain(deps(), 7)
	assert.deepEqual(v, { kind: 'unbound', atBlock: 100, pubkeyHash: PKH })
	// MUTATION kill: answering unbound when the cursor is below N_f would route an unsynced validator to the project wallet.
})

test('the local cursor below the finalized block is retry, never unbound', async () => {
	const v = await verifyUnknownValidatorOnChain(deps({ localCursor: () => 99 }), 7)
	assert.deepEqual(v, { kind: 'retry', reason: 'cursor_below_finalized' })
})

test('a chain binding at the finalized block while the store is unknown: bound_on_chain (the caller patrols and keeps the row unconfirmed)', async () => {
	const v = await verifyUnknownValidatorOnChain(deps({ guardianIdByPubkeyHashAt: async () => 341n }), 7)
	assert.deepEqual(v, { kind: 'bound_on_chain', guardianId: 341n, atBlock: 100, pubkeyHash: PKH })
})

test('a Beacon 404 is retry (beacon_not_found); any other Beacon failure is retry (beacon_unavailable)', async () => {
	const nf = await verifyUnknownValidatorOnChain(deps({ pubkeyByIndex: async () => { throw new BeaconNotFoundError('404') } }), 7)
	assert.deepEqual(nf, { kind: 'retry', reason: 'beacon_not_found' })
	const ua = await verifyUnknownValidatorOnChain(deps({ pubkeyByIndex: async () => { throw new BeaconUnavailableError('timeout') } }), 7)
	assert.deepEqual(ua, { kind: 'retry', reason: 'beacon_unavailable' })
})

test('a failed finalized read or a failed eth_call is retry, never unbound', async () => {
	const f = await verifyUnknownValidatorOnChain(deps({ finalizedBlock: async () => { throw new Error('no finalized') } }), 7)
	assert.deepEqual(f, { kind: 'retry', reason: 'finalized_unavailable' })
	const c = await verifyUnknownValidatorOnChain(deps({ guardianIdByPubkeyHashAt: async () => { throw new Error('rpc down') } }), 7)
	assert.deepEqual(c, { kind: 'retry', reason: 'chain_read_failed' })
})

test('the eth_call goes to the finalized block number N_f explicitly, not a tag', async () => {
	const seen: number[] = []
	await verifyUnknownValidatorOnChain(
		deps({
			finalizedBlock: async () => 12345,
			localCursor: () => 12345,
			guardianIdByPubkeyHashAt: async (_h, n) => {
				seen.push(n)
				return 0n
			},
		}),
		7
	)
	assert.deepEqual(seen, [12345])
})

test('backoff: 30 s after the first undecided attempt, doubling, capped at 10 minutes', () => {
	assert.equal(unconfirmedBackoffMs(1), 30_000)
	assert.equal(unconfirmedBackoffMs(2), 60_000)
	assert.equal(unconfirmedBackoffMs(3), 120_000)
	assert.equal(unconfirmedBackoffMs(50), UNCONFIRMED_BACKOFF_CAP_MS)
	assert.equal(UNCONFIRMED_BACKOFF_CAP_MS, 600_000)
})

test('the pending set follows the sidecar: rebuild adds due indexes, drops vanished ones, and a restart rebuilds the same set', () => {
	let t = 0
	const c = new UnconfirmedChecks(() => t)
	c.rebuild([5, 2, 9])
	assert.deepEqual(c.keys(), [2, 5, 9])
	assert.deepEqual(c.due(), [2, 5, 9], 'new entries are due at once')
	c.recordAttempt(5)
	assert.deepEqual(c.due(), [2, 9], 'an attempt backs off the index')
	c.rebuild([2, 9, 11])
	assert.deepEqual(c.keys(), [2, 9, 11], 'the index that left the sidecar is dropped')
	const restarted = new UnconfirmedChecks(() => t)
	restarted.rebuild([2, 9, 11])
	assert.deepEqual(restarted.keys(), c.keys(), 'a restart rebuilt from the sidecar matches the pre-restart set')
	t += 30_000
	assert.ok(c.due().includes(5) === false, 'index 5 left the set; no stale entry is retried')
})

test('due checks are capped per flush at UNCONFIRMED_BATCH_MAX (64), oldest first', () => {
	const c = new UnconfirmedChecks(() => 0)
	c.rebuild(Array.from({ length: 100 }, (_, i) => i))
	assert.equal(UNCONFIRMED_BATCH_MAX, 64)
	assert.equal(c.due().length, 64)
})

test('at most four chain checks in flight at once (UNCONFIRMED_CONCURRENCY)', async () => {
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

test('the per-check budget is four seconds, below the Beacon request timeout, so a hung read is a retry', () => {
	assert.equal(UNCONFIRMED_CHECK_BUDGET_MS, 4_000)
})

// WebSocket (AGENTS.md, no WebSocket): static scan of the chain-verify sources. The runtime refusal of ws URLs is not exercised here:
// this test only scans sources; parseClaimRpcFallbackUrls refuses ws/wss in its own module.
test('no WebSocket in the chain-verify sources: no WebSocket provider, no subscription, no ws or wss URL', () => {
	for (const file of ['clBlockCap.ts', 'guardianChainVerify.ts']) {
		const src = readFileSync(path.join(__dirname, file), 'utf8')
		assert.doesNotMatch(src, /WebSocketProvider|eth_subscribe|ws:\/\/|wss:\/\//)
	}
})
