/**
 * CL-1204D T7, daemon side, on the guarded CL route. The reporter selects settleNodeRewardsGuarded only through the autonomous
 * transport (flushTestHooks.clJob). That transport is stubbed: its send decodes the real calldata, applies the signer's block-cap
 * admission (the signer is the single authority, R20), and reports the job back through read. The per-block totals, receipts,
 * consumed keys and jobs live in one world object that survives a restart, as the signer and the chain do.
 * Blocks are FIXTURE-SYNTHETIC. The legacy route (signerSend) is guarded: if the reporter selects it, the case fails.
 * Bill amounts are gwei. Bound rows above 1 CNET are ignored (Peter 2026-12-06); payable bound rows are ≤1 CNET.
 * The signer block cap remains 4 CNET across rows of one block.
 *
 * Cases (daemon side):
 * a) a single 0.5 CNET row is paid at its own amount;
 * b) a bound row above 1 CNET is ignored (bound_over_1cnet); its sibling ≤1 CNET is paid;
 * c) the rows of one block reach exactly 4 CNET; the next gwei is refused by the signer, and the refused row is not consumed;
 * d) a restart after the refusal neither pays the refused row nor loses it, and the signer's per-block total is not reset;
 * e) a restart after an accepted job does not pay it again and does not count it twice;
 * f) a row that is queued and then scanned again (the same event key) is kept once and paid once;
 *    a ledger that already holds a duplicated key is refused at load, so nothing is paid.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Interface, ethers } from 'ethers'
import { MemGuardianStore, type GuardianChange } from './guardianDb'
import { withdrawalEventKey, type PendingEntryJson } from './vdrDualCursor.js'
import { paidThroughFor, v3Disk } from './clV3TestSeed.js'
import { GUARDED_SETTLE_SELECTOR, SignerOutcomeUnknownError, type ClJobObservation } from './vdrPayoutSigner.js'
import {
	__engHarnessEnterResidentSession,
	__engHarnessFlushPendingOnce,
	__engHarnessResetStateCache,
	__engHarnessRunWorkerOnce,
	__setFlushTestHooks,
	peekValidatorClRewardPayoutState,
} from './validatorClRewardPayoutReporter.js'

const PROXY = ethers.getAddress('0xc71e246DD78B37C2fABc905D340932F28F503433')
const CNET = 10n ** 18n
const GWEI = 10n ** 9n
const CAP = 4n * CNET
const HEAD = 600
const SETTLE = new Interface([
	'function settleNodeRewards(uint256[] guardianIds,uint256[] amounts,bytes32[] eventKeys)',
	'function settleNodeRewardsGuarded(uint256[] guardianIds,uint256[] amounts,bytes32[] eventKeys,address[] expectedBeneficiaries)',
])
const SETTLED_EVENT = new Interface(['event NodeRewardSettled(uint256 indexed guardianId,address indexed beneficiary,uint256 amount,bytes32 indexed eventKey)'])
const lower = (s: string): string => s.toLowerCase()
const blockHash = (n: number): string => ethers.id(`cl-t7-daemon-block:${n}`)
const beneficiaryOf = (gid: number): string => ethers.getAddress('0x' + gid.toString(16).padStart(40, '0'))

/** FIXTURE-SYNTHETIC rows: index, validatorIndex (gid = validatorIndex - 1000), amount in wei (a multiple of 1 gwei). */
type Row = { index: number; validator: number; wei: bigint }
const ROWS: Record<number, Row[]> = {
	100: [{ index: 1, validator: 1101, wei: CNET + GWEI }], // case b: bound >1 CNET → ignore
	200: [{ index: 1, validator: 1201, wei: CNET / 2n }], // case a: 0.5 CNET
	300: [
		{ index: 1, validator: 1301, wei: CNET }, // case c/e: A
		{ index: 2, validator: 1302, wei: CNET }, // case c/e: B
		{ index: 3, validator: 1303, wei: CNET }, // case c/e: C
		{ index: 4, validator: 1304, wei: CNET }, // case c/e: D — block total hits 4 CNET
		{ index: 5, validator: 1305, wei: GWEI }, // case c: E, over the cap by one gwei
	],
	400: [{ index: 1, validator: 1401, wei: CNET / 2n }], // case b sibling, case f duplicate
}
const keyOf = (block: number, index: number): string => withdrawalEventKey(block, index).toLowerCase()
const rowOf = (block: number, index: number): Row => ROWS[block]!.find((r) => r.index === index)!

type Settlement = { name: string; data: string; ids: bigint[]; amounts: bigint[]; keys: string[]; beneficiaries: string[] }
type World = {
	store: MemGuardianStore
	blocks: Map<number, RawBlock>
	beneficiary: Map<bigint, string>
	consumed: Set<string>
	receipts: Map<string, { status: number; hash: string; to: string; blockNumber: number; blockHash: string; logs: unknown[] }>
	jobs: Map<string, ClJobObservation>
	signed: Settlement[]
	totals: Map<number, bigint>
	refusals: Array<{ blocks: number[]; keys: string[] }>
	legacySends: number
}
type RawBlock = { number: string; hash: string; withdrawals: Array<{ index: string; validatorIndex: string; address: string; amount: string }> }

function chainBlocks(rowBlocks: number[]): Map<number, RawBlock> {
	const blocks = new Map<number, RawBlock>()
	for (let n = 0; n <= HEAD; n++) {
		const rows = rowBlocks.includes(n) ? (ROWS[n] ?? []) : []
		blocks.set(n, {
			number: ethers.toQuantity(n),
			hash: blockHash(n),
			withdrawals: rows.map((r) => ({
				index: ethers.toQuantity(r.index),
				validatorIndex: ethers.toQuantity(r.validator),
				address: lower(PROXY),
				amount: ethers.toQuantity(r.wei / GWEI),
			})),
		})
	}
	return blocks
}

/** The case's row blocks carry withdrawals; every other block is empty, so the scan isolates the case's rows. */
async function newWorld(rowBlocks: number[] = [100, 200, 300, 400]): Promise<World> {
	const bindings: GuardianChange[] = []
	const beneficiary = new Map<bigint, string>()
	for (const rows of Object.values(ROWS)) {
		for (const r of rows) {
			const gid = r.validator - 1000
			const ben = beneficiaryOf(gid)
			beneficiary.set(BigInt(gid), ben)
			bindings.push({
				kind: 'upsert',
				binding: { validatorIndex: r.validator, pubkeyHash: '0x' + r.validator.toString(16).padStart(64, '0'), guardianId: BigInt(gid), beneficiary: lower(ben), stale: false },
			})
		}
	}
	const store = new MemGuardianStore()
	await store.commit({ H: { blockNumber: 500, blockHash: blockHash(500) }, snapshotComplete: true, changes: bindings, cursor: HEAD, cursorHash: blockHash(HEAD) })
	return { store, blocks: chainBlocks(rowBlocks), beneficiary, consumed: new Set(), receipts: new Map(), jobs: new Map(), signed: [], totals: new Map(), refusals: [], legacySends: 0 }
}

function queued(block: number, index: number): PendingEntryJson {
	const r = rowOf(block, index)
	return {
		guardianId: String(r.validator - 1000),
		amount: r.wei.toString(),
		eventKey: keyOf(block, index),
		blockNumber: block,
		withdrawalIndex: index,
		scanLine: 'historical',
	}
}

function writeState(file: string, pending: PendingEntryJson[]): void {
	// Pending is memory-only in v3: the disk keeps the paid prefix just below the earliest row, and the scan derives the rows from the chain.
	__engHarnessResetStateCache()
	writeFileSync(file, JSON.stringify(v3Disk({ paidThrough: paidThroughFor(HEAD, pending.map((p) => p.blockNumber)), stop: false })))
}

function install(file: string, world: World): void {
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE = file
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK = '0'
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_ESTIMATE_FROM = '0x' + '11'.repeat(20)
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_MAX_ENTRIES = '2'
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_HISTORICAL_FLUSH_FLOOR = '8'
	delete process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_PACK_HASH
	// The resident session loads the ledger: the environment above (deploy floor included) must be set first.
	__engHarnessEnterResidentSession()
	const provider = {
		async send(method: string, params: unknown[]) {
			if (method !== 'eth_getBlockByNumber') throw new Error(`unexpected rpc ${method}`)
			return world.blocks.get(Number(BigInt(String(params[0])))) ?? null
		},
		async getNetwork() {
			return { chainId: 224422n }
		},
		async getBlockNumber() {
			return HEAD
		},
		async getBlock(tag: string | number) {
			const n = tag === 'finalized' ? HEAD : Number(tag)
			const b = world.blocks.get(n)
			return b ? { number: Number(BigInt(b.number)), hash: b.hash } : null
		},
		async getFeeData() {
			return { gasPrice: 1_000_000_000n, maxFeePerGas: null }
		},
		async getTransactionReceipt(hash: string) {
			return world.receipts.get(hash) ?? null
		},
		async getTransaction(_hash: string) {
			return null
		},
		async getTransactionCount(_addr: string, _tag: string) {
			return 0
		},
	}
	const contract = {
		consumedRewardEventKey: async (k: string) => world.consumed.has(lower(k)),
		guardianIdBeneficiary: async (gid: bigint) => world.beneficiary.get(gid) ?? ethers.ZeroAddress,
		settleNodeRewards: { estimateGas: async () => 100000n },
	}
	__setFlushTestHooks({
		provider,
		contract: () => contract,
		guardianStore: world.store,
		signerConfig: { socketPath: '/nonexistent-test-socket', keyArray: 'test-key-array' },
		signerStatus: async () => ({ ready: true, reason: 'test transport stand-in' }),
		// The chain answer for a guardianId is the same pubkey hash the binding carries (validator index → gid is gid = validator − 1000).
		nodeValidator: (gid) => ({
			pubkeyHash: '0x' + (Number(gid) + 1000).toString(16).padStart(64, '0'),
			active: true,
			beneficiary: world.beneficiary.get(gid) ?? ethers.ZeroAddress,
		}),
		// Legacy route guard: selecting the unguarded route reaches here, and the case fails.
		signerSend: async () => {
			world.legacySends += 1
			throw new Error('LEGACY_ROUTE_SELECTED')
		},
		clJob: {
			read: async (identity) => world.jobs.get(identity.paymentKey) ?? { status: 'UNKNOWN', settlementSelector: GUARDED_SETTLE_SELECTOR, rows: [] },
			send: async (payment) => {
				// The signer's prior(): the same key is already admitted, so nothing is added again.
				if (world.jobs.has(payment.idempotencyKey)) return
				const parsed = SETTLE.parseTransaction({ data: payment.data })!
				const ids = [...(parsed.args[0] as bigint[])]
				const amounts = [...(parsed.args[1] as bigint[])]
				const keys = [...(parsed.args[2] as string[])].map(lower)
				const beneficiaries = [...(parsed.args[3] as string[])].map((a) => ethers.getAddress(a))
				// The signer's block-cap admission, over the whole request: any block that passes the cap refuses the request.
				const added = new Map<number, bigint>()
				payment.clSourceRows.forEach((row, i) => added.set(row.blockNumber, (added.get(row.blockNumber) ?? 0n) + amounts[i]!))
				const over = [...added].filter(([b, s]) => (world.totals.get(b) ?? 0n) + s > CAP).map(([b]) => b)
				if (over.length) {
					world.refusals.push({ blocks: over, keys })
					throw new SignerOutcomeUnknownError('rpc_error code=-32003', null, over, false)
				}
				for (const [b, s] of added) world.totals.set(b, (world.totals.get(b) ?? 0n) + s)
				world.signed.push({ name: parsed.name, data: payment.data, ids, amounts, keys, beneficiaries })
				for (const k of keys) world.consumed.add(k)
				const hash = ethers.id(`cl-t7-daemon-tx:${payment.idempotencyKey}`)
				const blockHashHead = blockHash(HEAD)
				const logs = keys.map((k, i) => {
					const { topics, data } = SETTLED_EVENT.encodeEventLog(SETTLED_EVENT.getEvent('NodeRewardSettled')!, [ids[i], beneficiaries[i], amounts[i], k])
					return { address: PROXY, topics, data, transactionHash: hash, blockNumber: HEAD, blockHash: blockHashHead, removed: false, index: i }
				})
				world.receipts.set(hash, { status: 1, hash, to: PROXY, blockNumber: HEAD, blockHash: blockHashHead, logs })
				world.jobs.set(payment.idempotencyKey, {
					status: 'SETTLED',
					settlementSelector: payment.data.slice(0, 10).toLowerCase(),
					rows: keys.map((k) => ({ eventKey: k, status: 'PAID', txHash: hash })),
				})
			},
		},
	})
}

async function tick(file: string, world: World): Promise<void> {
	install(file, world)
	try {
		await __engHarnessRunWorkerOnce('historical')
		await __engHarnessFlushPendingOnce({ contractAddr: PROXY, resumeFromState: true })
	} finally {
		__setFlushTestHooks(null)
	}
}

async function ticks(file: string, world: World, n: number): Promise<void> {
	for (let i = 0; i < n; i++) await tick(file, world)
}

function captureLog() {
	const lines: string[] = []
	const original = console.log
	console.log = (...args: unknown[]) => {
		lines.push(args.map((a) => String(a)).join(' '))
	}
	return { lines, restore: () => (console.log = original) }
}

/** A new process: the reporter's in-memory caches, holds and signer backoff are cleared. */
function freshFile(): string {
	__engHarnessResetStateCache()
	return path.join(mkdtempSync(path.join(process.env.VDR_TEST_TMP || tmpdir(), 'clcap-daemon-')), 'state.json')
}

const pendingKeys = (): string[] => peekValidatorClRewardPayoutState().pending.map((p) => lower(p.eventKey))
const paidKeys = (world: World): string[] => world.signed.flatMap((s) => s.keys)

test('T7-D-a: a single 0.5 CNET row is paid at its own amount; the block total is that amount', async () => {
	const file = freshFile()
	writeState(file, [queued(200, 1)])
	const world = await newWorld([200])
	await ticks(file, world, 3)
	assert.equal(world.legacySends, 0, 'the guarded route is taken')
	assert.equal(world.signed.length, 1)
	assert.deepEqual(world.signed[0]!.amounts, [CNET / 2n])
	assert.equal(world.signed[0]!.data.slice(0, 10), '0xe806e977', 'calldata is settleNodeRewardsGuarded')
	assert.equal(world.totals.get(200), CNET / 2n)
	assert.deepEqual(pendingKeys(), [])
})

test('T7-D-b: a bound row above 1 CNET is ignored; its sibling is paid', async () => {
	const file = freshFile()
	writeState(file, [queued(100, 1), queued(400, 1)])
	const world = await newWorld([100, 400])
	const log = captureLog()
	try {
		// The scan reads about one 32-block window per tick: the sibling at block 400 is reached after about ten ticks.
	await ticks(file, world, 12)
	} finally {
		log.restore()
	}
	assert.equal(world.legacySends, 0)
	assert.deepEqual(paidKeys(world), [keyOf(400, 1)], 'only the sibling is paid')
	assert.equal(world.refusals.length, 0, 'the ignored over-1-CNET row is never offered to the signer')
	assert.equal(world.consumed.has(keyOf(100, 1)), false)
	assert.equal(peekValidatorClRewardPayoutState().pending.some((p) => lower(p.eventKey) === keyOf(100, 1)), false, 'ignored row is not pending')
})

test('T7-D-c: the rows of one block reach exactly 4 CNET; the next gwei is refused by the signer and is not consumed', async () => {
	const file = freshFile()
	writeState(file, [queued(300, 1), queued(300, 2), queued(300, 3), queued(300, 4), queued(300, 5)])
	const world = await newWorld([300])
	await ticks(file, world, 8)
	assert.equal(world.legacySends, 0)
	assert.equal(world.totals.get(300), CAP, 'the accepted total equals the cap and never passes it')
	assert.ok(world.refusals.some((r) => r.blocks.includes(300)), 'the signer refuses the request that would pass the cap, and names the block')
	const pending = peekValidatorClRewardPayoutState().pending
	assert.equal(pending.length, 1, 'exactly one row is held back')
	assert.equal(BigInt(pending[0]!.amount), GWEI, 'the held row is the one-gwei row that would pass the cap')
	const held = lower(pending[0]!.eventKey)
	assert.equal(world.consumed.has(held), false, 'the refused key is not consumed')
	assert.equal(paidKeys(world).length, 4, 'the four accepted 1 CNET rows are paid')
})

test('T7-D-d: a restart after the refusal neither pays the refused row nor loses it; the signer total is not reset', async () => {
	const file = freshFile()
	writeState(file, [queued(300, 1), queued(300, 2), queued(300, 3), queued(300, 4), queued(300, 5)])
	const world = await newWorld([300])
	await ticks(file, world, 8)
	const paidBefore = paidKeys(world).length
	const heldBefore = peekValidatorClRewardPayoutState().pending.map((p) => lower(p.eventKey))
	// Restart: the daemon reloads the same state file; the signer keeps its totals and the chain keeps its consumed keys.
	__engHarnessResetStateCache()
	await ticks(file, world, 3)
	assert.equal(world.legacySends, 0)
	assert.equal(paidKeys(world).length, paidBefore, 'after restart nothing new is paid')
	assert.equal(world.totals.get(300), CAP, 'the signer total is neither reset nor double counted')
	assert.deepEqual(peekValidatorClRewardPayoutState().pending.map((p) => lower(p.eventKey)), heldBefore, 'the refused row is still pending')
})

test('T7-D-e: a restart after an accepted job does not pay it again and does not count it twice', async () => {
	const file = freshFile()
	writeState(file, [queued(300, 1), queued(300, 2), queued(300, 3), queued(300, 4)])
	const world = await newWorld([300])
	await ticks(file, world, 4)
	const settled = world.signed.length
	// Exact value changed with the fixture: four payable 1 CNET rows (ruling B: a bound row above 1 CNET is ignored) are offered in jobs
	// of two entries (MAX_ENTRIES = 2 in this file), so two jobs are accepted. The base value 1 belonged to a two-row fixture.
	assert.equal(settled, 2, 'the four 1 CNET rows are accepted in two jobs of two entries')
	assert.equal(world.totals.get(300), CAP, 'the four 1 CNET rows fill the block cap')
	__engHarnessResetStateCache()
	await ticks(file, world, 3)
	assert.equal(world.legacySends, 0)
	assert.equal(world.signed.length, settled, 'the accepted job is not offered again')
	assert.equal(world.totals.get(300), CAP, 'the block total counts each accepted row once')
	// Row 5 is the one-gwei over-cap residue: scan may derive it; the full cap keeps it pending.
	assert.deepEqual(pendingKeys(), [keyOf(300, 5)], 'only the over-cap row is left pending')
})

test('T7-D-f: a row scanned again while already queued is kept once and paid once; its block total counts it once', async () => {
	const file = freshFile()
	// The history line starts one block below the queued row, so the next scan reads that row a second time.
	writeState(file, [queued(400, 1)])
	const world = await newWorld([400])
	install(file, world)
	try {
		assert.equal(await __engHarnessRunWorkerOnce('historical'), 'done')
	} finally {
		__setFlushTestHooks(null)
	}
	assert.equal(peekValidatorClRewardPayoutState().pending.filter((p) => lower(p.eventKey) === keyOf(400, 1)).length, 1, 'the scan keeps one entry for the key')
	await ticks(file, world, 3)
	assert.equal(world.legacySends, 0)
	assert.equal(paidKeys(world).filter((k) => k === keyOf(400, 1)).length, 1, 'the key is paid once')
	assert.equal(world.totals.get(400), CNET / 2n, 'the block total counts the row once')
	assert.deepEqual(pendingKeys(), [])
})

test('T7-D-f2: a v3 ledger that carries a pending key (a duplicated key among them) is refused at load; nothing is paid', async () => {
	const file = freshFile()
	writeFileSync(file, JSON.stringify({ ...v3Disk({ paidThrough: 399 }), pending: [queued(400, 1), queued(400, 1)] }))
	const world = await newWorld([400])
	await assert.rejects(() => tick(file, world), /STATE_SCHEMA_INVALID|CL_LEDGER_V3_UNKNOWN_KEY/)
	assert.equal(world.signed.length, 0, 'nothing is paid from a refused ledger')
})
