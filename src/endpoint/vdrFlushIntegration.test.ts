/**
 * Flush-level integration tests for the claim reporter (stub provider, stub read contract, stub signer).
 * No network, no socket, no signer process. Covers review R4 items B1, B2 and B3 (unknown / non-boolean
 * results are not signed; consumed removal persists; multi-sub-batch intent and total are preserved).
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ethers } from 'ethers'
import { attachIntentToState, commitScanProgressV3, prepareSettleIntent, type PendingEntryJson, type SettleIntent } from './vdrDualCursor.js'
import { paidThroughFor, v3Disk } from './clV3TestSeed.js'
import {
	__engHarnessEnterResidentSession,
	__engHarnessPersistIntentBeforeSign,
	__engHarnessFlushPendingOnce,
	__engHarnessResetStateCache,
	__setFlushTestHooks,
	mutateState,
	peekValidatorClRewardPayoutState,
	type EngHarnessPendingSeed,
} from './validatorClRewardPayoutReporter.js'

const PROXY = ethers.getAddress('0x' + '5a'.repeat(20))
const AMT = 16_000_000_000n
const H_HASH = '0x' + 'ab'.repeat(32)
const SETTLE_IFACE = new ethers.Interface(['function settleNodeRewards(uint256[] guardianIds, uint256[] amounts, bytes32[] eventKeys)'])

function keyOf(label: string): string {
	return ethers.id(`flush-it:${label}`).toLowerCase()
}

function seed(label: string, blockNumber: number): EngHarnessPendingSeed {
	return {
		guardianId: '1',
		amount: AMT.toString(),
		eventKey: keyOf(label),
		blockNumber,
		withdrawalIndex: 0,
		scanLine: 'historical',
	}
}

function pendingJson(s: EngHarnessPendingSeed): PendingEntryJson {
	return { ...s, eventKey: s.eventKey.toLowerCase(), scanLine: 'historical' }
}

/** Pending is memory-only in v3: the rows given here are seeded into the resident session by install. */
let seedRows: PendingEntryJson[] = []

/** v3 disk image: the paid prefix B just below the earliest pending row (framework 1); pending and H are not on disk. */
function writeLedger(file: string, pending: PendingEntryJson[], settleIntents: SettleIntent[] = []): void {
	seedRows = pending
	writeFileSync(file, JSON.stringify(v3Disk({ paidThrough: paidThroughFor(100, pending.map((p) => p.blockNumber)), settleIntents })))
}

type Env = {
	consumed: (key: string) => unknown
	sent: Array<{ eventKeys?: string[]; idem: string }>
}

type ChainInfo = {
	tx?: { from: string; nonce: number } | null
	latest?: number
	estimate?: (n: number) => bigint
	/** The signer records the call, then the reply is lost: the daemon gets an error and no txHash (ACK lost). */
	signerFail?: string
	/** Called with the count of finalized-block reads so far (test only): lets a test change the chain between two reads. */
	onFinalizedRead?: (count: number) => void
}

async function install(file: string, consumed: (key: string) => unknown, chain: ChainInfo = {}): Promise<Env> {
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE = file
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK = '0'
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_ESTIMATE_FROM = '0x' + '11'.repeat(20)
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_MAX_ENTRIES = '2'
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_HISTORICAL_FLUSH_FLOOR = '8'
	delete process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_PACK_HASH
	__engHarnessResetStateCache() // a new process: memory cursors and pending are re-derived from the paid prefix
	__engHarnessEnterResidentSession()
	const receipts = new Map<string, { status: number; hash: string; blockNumber: number; blockHash: string }>()
	const sent: Env['sent'] = []
	const settledKeys = new Set<string>()
	let finalizedReads = 0
	const provider = {
		async getNetwork() {
			return { chainId: 224422n }
		},
		async getBlock(tag: string | number) {
			if (tag === 'finalized') chain.onFinalizedRead?.(++finalizedReads)
			const n = tag === 'finalized' ? 150 : Number(tag)
			return { number: n, hash: n === 150 ? H_HASH : '0x' + n.toString(16).padStart(64, '0') }
		},
		async getFeeData() {
			return { gasPrice: 1_000_000_000n, maxFeePerGas: null }
		},
		async getTransactionReceipt(hash: string) {
			return receipts.get(hash) ?? null
		},
		async getTransaction(hash: string) {
			return chain.tx ? { hash, from: chain.tx.from, nonce: chain.tx.nonce, to: PROXY, data: inflightIntentData } : null
		},
		async getTransactionCount(_addr: string, _tag: string) {
			return chain.latest ?? 0
		},
	}
	const contract = {
		consumedRewardEventKey: async (k: string) => (settledKeys.has(k.toLowerCase()) ? true : consumed(k)),
		settleNodeRewards: { estimateGas: async (g: unknown[]) => (chain.estimate ?? (() => 100000n))(g.length) },
	}
	__setFlushTestHooks({
		provider,
		contract: () => contract,
		signerConfig: { socketPath: '/nonexistent-test-socket', keyArray: 'test-key-array' },
		signerSend: async (tx) => {
			const hash = ethers.id(`flush-it-tx:${sent.length + 1}`)
			sent.push({ idem: tx.idempotencyKey })
			if (chain.signerFail) throw new Error(chain.signerFail)
			receipts.set(hash, { status: 1, hash, to: PROXY, blockNumber: 150, blockHash: H_HASH } as { status: number; hash: string; blockNumber: number; blockHash: string })
			for (const k of SETTLE_IFACE.decodeFunctionData('settleNodeRewards', tx.data)[2]) settledKeys.add(String(k).toLowerCase())
			return { hash }
		},
	})
	if (seedRows.length) await mutateState((st) => commitScanProgressV3(st, { line: 'historical', okThrough: st.historicalCursor, entries: seedRows }))
	seedRows = []
	return { consumed, sent }
}

function freshDir(): string {
	return mkdtempSync(path.join(process.env.VDR_TEST_TMP || tmpdir(), 'flush-it-'))
}

test('B1: second sub-batch consumed removal keeps the first sub-batch intent, settled total and cursors; C is retired, not signed', async () => {
	const file = path.join(freshDir(), 'state.json')
	const A = seed('A', 1)
	const B = seed('B', 1)
	const C = seed('C', 2)
	const E = seed('E', 3)
	writeLedger(file, [pendingJson(A), pendingJson(B), pendingJson(C), pendingJson(E)])
	const env = await install(file, (k) => k === keyOf('C'))
	const before = peekValidatorClRewardPayoutState()
	try {
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
	} finally {
		__setFlushTestHooks(null)
	}
	// C is consumed on chain and has no local intent. It is never signed and leaves pending as consumed_final (framework 3). E, which
	// comes after C, is signed in the same tick.
	assert.equal(env.sent.length, 2, 'two settle txs, [A,B] and [E]; C is not signed')
	const s = peekValidatorClRewardPayoutState()
	assert.equal(s.settleIntents.length, 2, 'the first sub-batch intent survives the later consumed removal')
	const ab = s.settleIntents.find((i) => i.eventKeys.map((k) => k.toLowerCase()).includes(keyOf('A')))
	assert.equal(ab?.status, 'confirmed')
	assert.deepEqual([...(ab?.eventKeys ?? [])].sort(), [keyOf('A'), keyOf('B')].sort())
	assert.deepEqual(s.settleIntents.map((i) => i.eventKeys).flat().filter((k) => k.toLowerCase() === keyOf('C')), [], 'C never enters an intent')
	// The settled total is A + B + E. C adds nothing to the first batch total, so the block allowance is unchanged by it.
	assert.equal(s.firstBatchSettledWei, (AMT * 3n).toString(), 'the settled total is A + B + E; C is not counted')
	assert.deepEqual(s.pending.map((p) => p.eventKey.toLowerCase()), [], 'C is consumed on chain with no open intent: retired from pending (consumed_final), not signed')
	// v3: cursors are memory-only and no scan step runs here, so the flush must leave them where the start left them.
	assert.equal(s.historicalCursor, before.historicalCursor, 'a flush does not move the history cursor')
	assert.equal(s.realtimeCursor, before.realtimeCursor, 'a flush does not move the realtime cursor')
	assert.equal(s.boundaryH ?? null, null, 'no scan step ran: H is not fixed')
	assert.ok((s.catchupPaidThrough?.block ?? -1) < 2, 'no run boundary is fixed here, so the paid prefix does not fold past block 2')
})
test('B2/B3: a consumed-read error is UNKNOWN: not signed, pending kept', async () => {
	const file = path.join(freshDir(), 'state.json')
	const A = seed('A', 1)
	writeLedger(file, [pendingJson(A)])
	const env = await install(file, () => {
		throw new Error('simulated RPC failure')
	})
	try {
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
	} finally {
		__setFlushTestHooks(null)
	}
	assert.equal(env.sent.length, 0)
	assert.deepEqual(peekValidatorClRewardPayoutState().pending.map((p) => p.eventKey), [keyOf('A')])
})

test('B3: a non-boolean consumed result (1, "yes", undefined) is UNKNOWN: not signed, pending kept', async () => {
	for (const bad of [1, 'yes', undefined]) {
		const file = path.join(freshDir(), 'state.json')
		writeLedger(file, [pendingJson(seed('A', 1))])
		const env = await install(file, () => bad)
		try {
			await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
		} finally {
			__setFlushTestHooks(null)
		}
		assert.equal(env.sent.length, 0, `non-boolean ${String(bad)} must not sign`)
		assert.equal(peekValidatorClRewardPayoutState().pending.length, 1)
	}
})

test('B4: ACK lost without a txHash is held: the same key is never resent; credited once the chain consumes the keys', async () => {
	const file = path.join(freshDir(), 'state.json')
	writeLedger(file, [pendingJson(seed('A', 1)), pendingJson(seed('B', 1))])
	const onChain = new Set<string>()
	const env = await install(file, (k) => onChain.has(k.toLowerCase()), { signerFail: 'signer socket timed out' })
	try {
		// First send: the signer records it, the reply is lost. The daemon holds an uncertain intent with no hash.
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
		assert.equal(env.sent.length, 1, 'the batch is sent once')
		let s = peekValidatorClRewardPayoutState()
		assert.equal(s.settleIntents.length, 1)
		assert.equal(s.settleIntents[0]!.status, 'uncertain')
		assert.equal(s.settleIntents[0]!.txHash, undefined, 'no hash was received')
		assert.equal(s.pending.length, 2)
		// Later recovery passes must not resend under the same idempotencyKey, nor issue a new key for owned rows.
		for (let i = 0; i < 3; i++) {
			await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
		}
		assert.equal(env.sent.length, 1, 'no resend under the same key and no new key for owned keys')
		s = peekValidatorClRewardPayoutState()
		assert.equal(s.pending.length, 2, 'the keys stay pending and owned')
		assert.equal(s.settleIntents[0]!.status, 'uncertain', 'the intent is held, not dropped')
		// The first tx may have mined: the chain shows the keys consumed. The daemon credits once and sends nothing.
		onChain.add(keyOf('A'))
		onChain.add(keyOf('B'))
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
		s = peekValidatorClRewardPayoutState()
		assert.equal(env.sent.length, 1, 'credited from the chain state, no second send')
		assert.equal(s.pending.length, 0, 'both keys are cleared as settled')
		assert.equal(s.settleIntents[0]!.status, 'confirmed')
		assert.equal(s.firstBatchSettledWei, (AMT * 2n).toString(), 'the settled total is credited once')
	} finally {
		__setFlushTestHooks(null)
	}
})

test('B2: in-flight intent with txHash and no receipt yet is not rebuilt or resent', async () => {
	const file = path.join(freshDir(), 'state.json')
	const A = seed('A', 1)
	const keyArray = 'test-key-array'
	const intent = prepareSettleIntent({
		to: PROXY,
		guardianIds: [1n],
		amounts: [AMT],
		eventKeys: [keyOf('A')],
		gasLimit: 170000,
		keyArray,
		scanLines: ['historical'],
	})
	const inFlight: SettleIntent = { ...intent, status: 'broadcast', txHash: ethers.id('inflight-tx') }
	writeLedger(file, [pendingJson(A)], [inFlight])
	const env = await install(file, () => false)
	try {
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
	} finally {
		__setFlushTestHooks(null)
	}
	assert.equal(env.sent.length, 0, 'no resend of the same batch and no new issue of a key owned by an open intent')
	assert.deepEqual(peekValidatorClRewardPayoutState().pending.map((p) => p.eventKey), [keyOf('A')])
})

test('B2: prepared intent whose consumed status is UNKNOWN is held, not resent', async () => {
	const file = path.join(freshDir(), 'state.json')
	const A = seed('A', 1)
	const intent = prepareSettleIntent({
		to: PROXY,
		guardianIds: [1n],
		amounts: [AMT],
		eventKeys: [keyOf('A')],
		gasLimit: 170000,
		keyArray: 'test-key-array',
		scanLines: ['historical'],
	})
	writeLedger(file, [pendingJson(A)], [{ ...intent, status: 'prepared' }])
	const env = await install(file, () => {
		throw new Error('simulated RPC failure')
	})
	try {
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
	} finally {
		__setFlushTestHooks(null)
	}
	assert.equal(env.sent.length, 0, 'unknown on-chain status must not sign')
	assert.equal(peekValidatorClRewardPayoutState().pending.length, 1)
})

const SIGNER_ADDR = ethers.getAddress('0x' + '22'.repeat(20))

let inflightIntentData = '0x'
function inflightBroadcast(file: string, label: string): void {
	const intent = prepareSettleIntent({
		to: PROXY,
		guardianIds: [1n],
		amounts: [AMT],
		eventKeys: [keyOf(label)],
		gasLimit: 170000,
		keyArray: 'test-key-array',
		scanLines: ['historical'],
	})
	inflightIntentData = intent.data
	writeLedger(file, [pendingJson(seed(label, 1))], [{ ...intent, status: 'broadcast', txHash: ethers.id('old-tx') }])
}

async function runRecover(file: string, consumed: (key: string) => unknown, chain: ChainInfo): Promise<Env> {
	const env = await install(file, consumed, chain)
	try {
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
	} finally {
		__setFlushTestHooks(null)
	}
	return env
}

test('B2 replace: nonce consumed without receipt and key still open => held, not rebuilt (product policy, 08b8b29)', async () => {
	const file = path.join(freshDir(), 'state.json')
	inflightBroadcast(file, 'A')
	const lines: string[] = []
	const original = console.log
	console.log = (...args: unknown[]) => {
		lines.push(args.map((a) => String(a)).join(' '))
	}
	let env: Env
	try {
		env = await runRecover(file, () => false, { tx: { from: SIGNER_ADDR, nonce: 5 }, latest: 6 })
	} finally {
		console.log = original
	}
	// A replaced transaction is held: no rebuild, no new idempotencyKey, no new signature (a second signature could pay twice).
	assert.equal(env.sent.length, 0, 'no new signature for the replaced batch')
	const s = peekValidatorClRewardPayoutState()
	assert.equal(s.settleIntents.length, 1, 'no new intent: the replaced record is the only one')
	assert.equal(s.settleIntents[0]!.status, 'broadcast', 'the replaced record stays open and keeps its keys owned')
	assert.equal(s.settleIntents.some((i) => i.status === 'confirmed'), false, 'nothing is confirmed')
	assert.deepEqual(s.pending.map((p) => p.eventKey.toLowerCase()), [keyOf('A')], 'A stays in the ledger')
	assert.ok(lines.some((l) => l.includes('replaced/dropped intent held: no rebuild')), 'the hold is logged')
})
test('B2 wait: nonce not yet consumed => no rebuild, no resend', async () => {
	const file = path.join(freshDir(), 'state.json')
	inflightBroadcast(file, 'A')
	const env = await runRecover(file, () => false, { tx: { from: SIGNER_ADDR, nonce: 5 }, latest: 5 })
	assert.equal(env.sent.length, 0)
	assert.equal(peekValidatorClRewardPayoutState().pending.length, 1)
})

test('B2 replace but key consumed on chain => credited, not rebuilt', async () => {
	const file = path.join(freshDir(), 'state.json')
	inflightBroadcast(file, 'A')
	const env = await runRecover(file, (k) => k === keyOf('A'), { tx: { from: SIGNER_ADDR, nonce: 5 }, latest: 6 })
	assert.equal(env.sent.length, 0)
	assert.equal(peekValidatorClRewardPayoutState().pending.length, 0)
})

test('B2 replace but consumed status UNKNOWN => hold, not rebuilt', async () => {
	const file = path.join(freshDir(), 'state.json')
	inflightBroadcast(file, 'A')
	const env = await runRecover(
		file,
		() => {
			throw new Error('simulated RPC failure')
		},
		{ tx: { from: SIGNER_ADDR, nonce: 5 }, latest: 6 }
	)
	assert.equal(env.sent.length, 0)
	assert.equal(peekValidatorClRewardPayoutState().pending.length, 1)
})

test('B2 wait: tx lookup missing (cannot read nonce) => wait', async () => {
	const file = path.join(freshDir(), 'state.json')
	inflightBroadcast(file, 'A')
	const env = await runRecover(file, () => false, { tx: null, latest: 9 })
	assert.equal(env.sent.length, 0)
})

test('over_cap: a 4-entry batch whose estimate exceeds the gas cap is split and both halves are signed', async () => {
	const file = path.join(freshDir(), 'state.json')
	writeLedger(file, ['A', 'B', 'C', 'D'].map((l, i) => pendingJson(seed(l, i + 1))))
	// Estimate scales with batch size: 4 entries => buffered gas above the 800000 ceiling; 2 entries => fine.
	const env = await install(file, () => false, { estimate: (n) => (n > 2 ? 900000n : 100000n) })
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_MAX_ENTRIES = '4'
	try {
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
	} finally {
		__setFlushTestHooks(null)
		process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_MAX_ENTRIES = '2'
	}
	assert.equal(env.sent.length, 2, 'the over-cap 4-entry settle is not signed; two 2-entry halves are')
	const s = peekValidatorClRewardPayoutState()
	assert.equal(s.pending.length, 0)
	assert.equal(s.settleIntents.filter((i) => i.status === 'confirmed').length, 2)
})

test('r5 M11: persist refuses a second open intent for a key an open intent holds (second layer behind the candidate filter)', async () => {
	const file = path.join(freshDir(), 'state.json')
	const A = seed('A', 1)
	const K = keyOf('A')
	// The owner differs by amount, so it is not the same request as the candidate below.
	const owner = prepareSettleIntent({ to: PROXY, guardianIds: [1n], amounts: [AMT + 1n], eventKeys: [K], gasLimit: 100000, keyArray: 'test-key-array', scanLines: ['historical'] })
	writeLedger(file, [pendingJson(A)], [{ ...owner, status: 'prepared' }])
	await install(file, () => false)
	const candidate = prepareSettleIntent({ to: PROXY, guardianIds: [1n], amounts: [AMT], eventKeys: [K], gasLimit: 100000, keyArray: 'test-key-array', scanLines: ['historical'] })
	try {
		const outcome = await __engHarnessPersistIntentBeforeSign(candidate, [{ guardianId: 1n, amount: AMT, eventKey: K, blockNumber: 1, withdrawalIndex: 0, scanLine: 'historical' }])
		assert.notEqual(outcome, 'persisted', 'no second open intent is written for the key')
	} finally {
		__setFlushTestHooks(null)
	}
	const s = peekValidatorClRewardPayoutState()
	assert.equal(s.settleIntents.filter((i) => i.eventKeys.map((k) => k.toLowerCase()).includes(K)).length, 1, 'still exactly one open intent for the key')
})

test('r5 M12: a key the finalized chain shows consumed after the pre-check is not signed; the final gate retires it', async () => {
	const file = path.join(freshDir(), 'state.json')
	const A = seed('A', 1)
	const B = seed('B', 1)
	writeLedger(file, [pendingJson(A), pendingJson(B)])
	const consumedKeys = new Set<string>()
	const reads: number[] = []
	const env = await install(file, (k) => consumedKeys.has(k.toLowerCase()), {
		onFinalizedRead: (count) => {
			reads.push(count)
			// The pre-check reads the finalized block first; the second read is the final gate, after the payee check.
			if (count === 2) consumedKeys.add(keyOf('A'))
		},
	})
	try {
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
	} finally {
		__setFlushTestHooks(null)
	}
	const s = peekValidatorClRewardPayoutState()
	assert.ok(reads.length >= 2, `the final gate reads the finalized block again (reads=${reads.length})`)
	assert.equal(env.sent.some((x) => x.eventKeys?.includes(keyOf('A'))), false, 'A is not signed')
	assert.equal(s.pending.some((p) => p.eventKey.toLowerCase() === keyOf('A')), false, 'A is retired from pending by the final gate')
})
