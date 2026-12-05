/**
 * Replaced-intent rebuild (claim reporter). A replaced batch (txHash without receipt, signer nonce consumed) is rebuilt
 * under a NEW idempotencyKey, because the signer answers a known key with the original hash and duplicate:true.
 * The stub signer implements exactly that dedupe semantics. No network, no socket.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ethers } from 'ethers'
import { paidThroughFor, v3Disk } from './clV3TestSeed.js'
import { commitScanProgressV3 } from './vdrDualCursor.js'
import {
	prepareRebuiltSettleIntent,
	prepareSettleIntent,
	rebuildSignerTxFromIntent,
	type PendingEntryJson,
	type SettleIntent,
} from './vdrDualCursor.js'
import {
	__engHarnessEnterResidentSession,
	__engHarnessFlushPendingOnce,
	__engHarnessResetStateCache,
	mutateState,
	__setFlushTestHooks,
	peekValidatorClRewardPayoutState,
} from './validatorClRewardPayoutReporter.js'

const PROXY = ethers.getAddress('0x' + '5a'.repeat(20))
const SIGNER = ethers.getAddress('0x' + '22'.repeat(20))
const AMT = 16_000_000_000n
const KEY_ARRAY = 'test-key-array'
const DEAD_TX = ethers.id('replace-dead-tx')

function keyOf(label: string): string {
	return ethers.id(`replace:${label}`).toLowerCase()
}

function row(label: string, blockNumber: number): PendingEntryJson {
	return { guardianId: '1', amount: AMT.toString(), eventKey: keyOf(label), blockNumber, withdrawalIndex: 0, scanLine: 'historical' }
}

/** Batch intent for the given labels; with a txHash it is a broadcast intent whose transaction never got a receipt. */
function batchIntent(labels: string[], txHash?: string): SettleIntent {
	const base = prepareSettleIntent({
		to: PROXY,
		guardianIds: labels.map(() => 1n),
		amounts: labels.map(() => AMT),
		eventKeys: labels.map(keyOf),
		gasLimit: 170000,
		keyArray: KEY_ARRAY,
		scanLines: labels.map(() => 'historical'),
	})
	return txHash ? { ...base, status: 'broadcast' as const, txHash } : base
}

function freshFile(): string {
	return path.join(mkdtempSync(path.join(process.env.VDR_TEST_TMP || tmpdir(), 'replace-')), 'state.json')
}

/** Pending is memory-only in v3: the disk keeps the paid prefix below the rows and the open intents; install seeds the rows. */
let seedRows: PendingEntryJson[] = []
function writeLedger(file: string, pending: PendingEntryJson[], intents: SettleIntent[]): void {
	__engHarnessResetStateCache()
	seedRows = pending
	writeFileSync(file, JSON.stringify(v3Disk({ paidThrough: paidThroughFor(100, pending.map((p) => p.blockNumber)), settleIntents: intents })))
}

type Chain = {
	txs: Map<string, { from: string; nonce: number }>
	latest: number
	consumed: Set<string>
	receipts: Map<string, { status: number }>
}

function newChain(): Chain {
	return { txs: new Map(), latest: 0, consumed: new Set(), receipts: new Map() }
}

/** Signer with the dedupe semantics: a known idempotencyKey returns the original hash and sends nothing. */
function dedupeSigner(chain: Chain) {
	const seen = new Map<string, string>()
	const stats = { sent: [] as string[], duplicates: 0 }
	const send = async (tx: { idempotencyKey: string }) => {
		const prior = seen.get(tx.idempotencyKey)
		if (prior) {
			stats.duplicates += 1
			return { hash: prior }
		}
		const hash = ethers.id(`replace-tx:${stats.sent.length + 1}`)
		seen.set(tx.idempotencyKey, hash)
		stats.sent.push(tx.idempotencyKey)
		chain.receipts.set(hash, { status: 1, hash, to: PROXY, blockNumber: 150, blockHash: '0x' + 'ab'.repeat(32) } as { status: number })
		return { hash }
	}
	return { send, stats }
}

async function install(file: string, chain: Chain, send: (tx: { idempotencyKey: string }) => Promise<{ hash: string }>): Promise<void> {
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE = file
	process.env.CONET_VALIDATOR_DEPOSIT_REDEEM = PROXY
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK = '1'
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_MAX_ENTRIES = '2'
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_ESTIMATE_FROM = '0x' + '11'.repeat(20)
	delete process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_PACK_HASH
	const provider = {
		async getNetwork() {
			return { chainId: 224422n }
		},
		async getBlock(tag: string | number) {
			const n = tag === 'finalized' ? 150 : Number(tag)
			return { number: n, hash: n === 150 ? '0x' + 'ab'.repeat(32) : '0x' + n.toString(16).padStart(64, '0') }
		},
		async getFeeData() {
			return { gasPrice: 1_000_000_000n, maxFeePerGas: null }
		},
		async getTransactionReceipt(hash: string) {
			return chain.receipts.get(hash) ?? null
		},
		async getTransaction(hash: string) {
			return chain.txs.get(hash) ?? null
		},
		async getTransactionCount(_addr: string, _tag: string) {
			return chain.latest
		},
	}
	const contract = {
		consumedRewardEventKey: async (k: string) => chain.consumed.has(k.toLowerCase()),
		settleNodeRewards: { estimateGas: async () => 100000n },
	}
	__setFlushTestHooks({
		provider,
		contract: () => contract,
		signerConfig: { socketPath: '/nonexistent-test-socket', keyArray: KEY_ARRAY },
		signerSend: send as never,
	})
	__engHarnessEnterResidentSession()
	if (seedRows.length) await mutateState((st) => commitScanProgressV3(st, { line: 'historical', okThrough: st.historicalCursor, entries: seedRows }))
	seedRows = []
}

/** Capture console output (the logger writes through console.log) for alert assertions. */
function captureLog() {
	const lines: string[] = []
	const original = console.log
	console.log = (...args: unknown[]) => {
		lines.push(args.map((a) => String(a)).join(' '))
	}
	return { lines, restore: () => (console.log = original) }
}

test('replaced batch is held, not rebuilt: no new signature, no new idempotencyKey, keys not consumed, rows kept (product policy, 08b8b29)', async () => {
	const file = freshFile()
	const dead = batchIntent(['A', 'B'], DEAD_TX)
	writeLedger(file, [row('A', 1), row('B', 1)], [dead])
	const chain = newChain()
	chain.txs.set(DEAD_TX, { hash: DEAD_TX, from: SIGNER, nonce: 5, to: PROXY, data: dead.data } as { from: string; nonce: number })
	chain.latest = 6 // nonce 5 is taken by another transaction: the dead one can never mine
	const signer = dedupeSigner(chain)
	await install(file, chain, signer.send)
	const log = captureLog()
	try {
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
	} finally {
		__setFlushTestHooks(null)
		log.restore()
	}
	// A replaced or dropped batch is held. A second signature for the same rows could pay twice; manual handling only.
	assert.equal(signer.stats.sent.length, 0, 'no new signature for the replaced batch')
	assert.equal(signer.stats.duplicates, 0)
	const s = peekValidatorClRewardPayoutState()
	assert.equal(s.settleIntents.length, 1, 'no new intent: the replaced record is the only one')
	assert.equal(s.settleIntents[0]!.idempotencyKey, dead.idempotencyKey, 'and it keeps its original idempotencyKey')
	assert.equal(s.settleIntents[0]!.status, 'broadcast', 'the replaced record stays open and keeps its keys owned')
	assert.deepEqual([...s.pending.map((p) => p.eventKey.toLowerCase())].sort(), [keyOf('A'), keyOf('B')].sort(), 'A and B stay in the ledger')
	assert.equal(chain.consumed.has(keyOf('A')) || chain.consumed.has(keyOf('B')), false, 'neither key is consumed on chain')
	assert.equal(s.firstBatchSettledWei ?? '0', '0', 'nothing is credited')
	assert.ok(log.lines.some((l) => l.includes('replaced/dropped intent held: no rebuild')), 'the hold is logged')
	assert.equal(log.lines.filter((l) => l.includes('ALERT intent replaced/dropped')).length, 1, 'one ALERT for the replaced intent')
})

test('partially consumed replaced batch is held: no rebuild, no re-issue of a consumed key', async () => {
	const file = freshFile()
	const dead = batchIntent(['C', 'D'], DEAD_TX)
	writeLedger(file, [row('C', 1), row('D', 1)], [dead])
	const chain = newChain()
	chain.txs.set(DEAD_TX, { hash: DEAD_TX, from: SIGNER, nonce: 5, to: PROXY, data: dead.data } as { from: string; nonce: number })
	chain.latest = 6
	chain.consumed.add(keyOf('C'))
	const signer = dedupeSigner(chain)
	await install(file, chain, signer.send)
	const log = captureLog()
	try {
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
	} finally {
		__setFlushTestHooks(null)
		log.restore()
	}
	assert.equal(signer.stats.sent.length, 0, 'nothing is signed while the batch is partially consumed')
	const s = peekValidatorClRewardPayoutState()
	assert.equal(s.settleIntents.find((i) => i.idempotencyKey === dead.idempotencyKey)?.status, 'broadcast', 'record left open for an operator')
	assert.equal(s.pending.length, 2, 'C and D stay pending, not re-issued')
	assert.ok(log.lines.some((l) => l.includes('ALERT intent replaced/dropped')), 'the replaced state is alerted')
})

test('a rebuilt intent verifies its own key; a tampered key is refused', () => {
	const plain = batchIntent(['A'])
	const fresh = prepareRebuiltSettleIntent(plain, 1, KEY_ARRAY)
	assert.notEqual(fresh.idempotencyKey, plain.idempotencyKey)
	assert.equal(rebuildSignerTxFromIntent(fresh, KEY_ARRAY).idempotencyKey, fresh.idempotencyKey)
	assert.throws(() => rebuildSignerTxFromIntent({ ...fresh, idempotencyKey: plain.idempotencyKey }, KEY_ARRAY), /drifted/)
})
