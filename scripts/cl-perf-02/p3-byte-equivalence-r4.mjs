// CL-PERF-02 P3 (PM-01 audit of PM-02 patch, round 4): byte equivalence of the settlement and reward send bodies, old tree against new tree.
//
// Usage:  node p3-byte-equivalence-r4.mjs <buildDir> <out.jsonl>
//   <buildDir>: the tsc output of one tree, i.e. the --outDir given to `tsc -p tsconfig.json`; it must contain endpoint/*.js.
//   The tree's node_modules must be reachable from <buildDir> (a symlink next to it). Build output stays in the scratchpad drafts
//   area, never in the repository. Run once for the old tree and once for the new tree, then `cmp` the two outputs.
//
// What is checked (any failure exits 1 and writes nothing):
//   - capture: only the script's own stop error is accepted; any other exception fails the run. Every batch must yield a
//     non-empty wire body, so a missing body can never compare equal to another missing body.
//   - batch counts per block: 2830044 = 29 settlement rows -> 1 settlement batch; 2830045 = 30 -> 2; 2830046 = 50 reward
//     rows -> 1 withdraw batch; 2830047 = 51 reward rows after one excluded reward row -> 2 withdraw batches.
//   - exclusions: in block 2830047 one settlement row (withdrawalIndex 200) and one reward row (withdrawalIndex 201) are
//     excluded by a fixed event key; the plan must count exactly 2 excluded rows there, and neither row may appear in any batch.
//   - output: at least one line per expected batch, and the line count equals the number of batches in the plans.
//
// Output: one canonical JSON line per batch. The random request id is normalised to FIXED-ID before the wire body is encoded.
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [buildDir, outFile] = process.argv.slice(2)
if (!buildDir || !outFile) {
	console.error('usage: node p3-byte-equivalence-r4.mjs <buildDir> <out.jsonl>')
	process.exit(2)
}
const load = (name) => import(pathToFileURL(path.join(buildDir, 'endpoint', name + '.js')).href)
const { planBlockBatches } = await load('clBlockBatches')
const { sendClJobPaymentVia } = await load('vdrPayoutSigner')
const { offerClWithdrawVia } = await load('clWithdrawSigner')
const { withdrawalEventKeyFor } = await load('clRewardBill')

// The fixtures of clBlockLines.test.ts (planDeps and wd), kept identical so the two trees see the same input.
const VDR = '0x' + '11'.repeat(20)
const POOL = '0x' + '22'.repeat(20)
const PROJ = '0x' + '33'.repeat(20)
const BENEFICIARY = '0x' + '44'.repeat(20)
const KEY_ARRAY = 'synthetic-key-array'
const CHAIN = 224422

const EXCLUDED_BLOCK = 2830047
const EXCLUDED_SETTLEMENT_INDEX = 200 // an even index: settlement lane
const EXCLUDED_WITHDRAW_INDEX = 201 // an odd index: reward lane
const EXCLUDED_KEYS = new Set([
	withdrawalEventKeyFor(EXCLUDED_BLOCK, EXCLUDED_SETTLEMENT_INDEX).toLowerCase(),
	withdrawalEventKeyFor(EXCLUDED_BLOCK, EXCLUDED_WITHDRAW_INDEX).toLowerCase(),
])

const deps = {
	vdr: VDR,
	keyArray: KEY_ARRAY,
	chainId: CHAIN,
	poolAddress: POOL,
	projectWalletAddress: PROJ,
	// Even withdrawal index: settlement for the guardian with that index. Odd: pool withdrawal.
	judge: async (rows) => rows.map((r) => r.withdrawalIndex % 2 === 0
		? { kind: 'settlement', guardianId: BigInt(r.validatorIndex) }
		: { kind: 'withdraw', lane: 'pool' }),
	beneficiaries: async (ids) => ids.map(() => BENEFICIARY),
	excluded: (eventKey) => EXCLUDED_KEYS.has(eventKey),
}

const wd = (index, amount = '1000000', address = VDR) => ({ index, validatorIndex: 1000 + index, address, amount })
// `from` must be even
const evens = (from, count) => Array.from({ length: count }, (_, i) => wd(from + 2 * i))
const odds = (from, count) => Array.from({ length: count }, (_, i) => wd(from + 2 * i)) // `from` must be odd

// Expected batch counts per lane for each block, and the excluded rows the plan must report.
const FIXTURES = [
	{ block: 2830044, withdrawals: evens(0, 29), settlementBatches: 1, withdrawBatches: 0, excluded: 0 },
	{ block: 2830045, withdrawals: evens(100, 30), settlementBatches: 2, withdrawBatches: 0, excluded: 0 },
	{ block: 2830046, withdrawals: odds(1, 50), settlementBatches: 0, withdrawBatches: 1, excluded: 0 },
	// 20 settlement rows (one excluded) and 52 reward rows (one excluded, so 51 paid reward rows -> 2 batches).
	{ block: EXCLUDED_BLOCK, withdrawals: [...evens(200, 20), ...odds(201, 52)], settlementBatches: 1, withdrawBatches: 2, excluded: 2 },
]

const STOP = new Error('P3 capture stop')
const FIXED_ID = 'FIXED-ID'

function normalise(buffer) {
	const text = buffer.toString('utf8').replace(/"id":"[^"]*"/, `"id":"${FIXED_ID}"`)
	return Buffer.from(text, 'utf8').toString('base64')
}

/** Captures the wire body the real send path would write, then stops before any answer is read. Only STOP is swallowed. */
async function capture(batch) {
	let body = null
	const send = async (wire) => {
		body = wire
		throw STOP
	}
	try {
		if (batch.lane === 'settlement') {
			await sendClJobPaymentVia(send, batch.payment)
		} else {
			// This lane turns a transport error into an outcome, so the stop is checked on the outcome.
			const outcome = await offerClWithdrawVia(send, KEY_ARRAY, VDR, {
				key: batch.key,
				rows: batch.rows,
				status: 'OPEN',
				unknownRun: 0,
				reverts: 0,
				revertHash: null,
			})
			assert.deepEqual(outcome, { kind: 'unknown', reason: 'transport: ' + STOP.message }, 'the withdraw lane did not end at the capture stop')
		}
	} catch (e) {
		if (e !== STOP) throw e
	}
	assert.ok(body && body.length > 0, `empty wire body for ${batch.lane} batch ${batch.key ?? batch.payment.idempotencyKey}`)
	return normalise(body)
}

const lines = []
let expectedBatches = 0
for (const f of FIXTURES) {
	const plan = await planBlockBatches({ number: f.block, withdrawals: f.withdrawals }, deps)
	const settlements = plan.batches.filter((b) => b.lane === 'settlement')
	const withdraws = plan.batches.filter((b) => b.lane === 'withdraw')
	assert.equal(settlements.length, f.settlementBatches, `block ${f.block}: settlement batches`)
	assert.equal(withdraws.length, f.withdrawBatches, `block ${f.block}: withdraw batches`)
	assert.equal(plan.counts.excluded, f.excluded, `block ${f.block}: excluded rows`)
	if (f.block === EXCLUDED_BLOCK) {
		const settlementKeys = settlements.flatMap((b) => b.eventKeys)
		const withdrawIndexes = withdraws.flatMap((b) => b.rows.map((r) => r.idx))
		assert.ok(!settlementKeys.some((k) => EXCLUDED_KEYS.has(k)), 'an excluded settlement row is in a batch')
		assert.ok(!withdrawIndexes.includes(EXCLUDED_WITHDRAW_INDEX), 'an excluded reward row is in a batch')
	}
	expectedBatches += plan.batches.length
	for (const [index, batch] of plan.batches.entries()) {
		const settlement = batch.lane === 'settlement'
		lines.push(JSON.stringify({
			block: f.block,
			index,
			lane: batch.lane,
			key: settlement ? batch.payment.idempotencyKey : batch.key,
			rows: settlement ? batch.eventKeys.length : batch.rows.length,
			order: settlement ? batch.eventKeys : batch.rows.map((r) => r.idx),
			settlementData: settlement ? batch.payment.data : null,
			wireBase64: await capture(batch),
		}))
	}
}
assert.ok(lines.length > 0, 'no batch lines')
assert.equal(lines.length, expectedBatches, 'batch line count')
writeFileSync(outFile, lines.join('\n') + '\n')
console.log(`P3 wrote ${lines.length} batch lines to ${outFile}`)
