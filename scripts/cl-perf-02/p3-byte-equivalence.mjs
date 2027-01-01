// CL-PERF-02 P3 (PM-02 ruling b): byte equivalence of the settlement and reward send bodies, old tree against new tree.
//
// Usage:  node p3-byte-equivalence.mjs <treeRoot> <out.jsonl>
//   <treeRoot>: a built tree (tsc output) containing dist/src/endpoint/*.js. Run once for the old tree and once for the new tree.
//   The old tree is `git archive d76877aef35b3d9eed497966a43b4dbca3c4004b` unpacked into the scratchpad drafts area, with
//   node_modules as a symlink (not a copy). This script builds nothing.
//
// Output: one canonical JSON line per batch. For each batch: block, lane, key, row count, row order, the settlement data
// (settlement lane) and the full wire bytes (base64) of the settlement body or the withdraw request. The random request id is
// normalised to FIXED-ID before comparing. Compare the two outputs with `cmp`.
//
// Not run in this round (PM-02: compile, test and gate are paused).
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const [treeRoot, outFile] = process.argv.slice(2)
if (!treeRoot || !outFile) {
	console.error('usage: node p3-byte-equivalence.mjs <treeRoot> <out.jsonl>')
	process.exit(2)
}
const load = (name) => import(pathToFileURL(path.join(treeRoot, 'dist/src/endpoint', name + '.js')).href)
const { planBlockBatches } = await load('clBlockBatches')
const { sendClJobPaymentVia } = await load('vdrPayoutSigner')
const { offerClWithdrawVia } = await load('clWithdrawSigner')

// The fixtures of clBlockLines.test.ts (planDeps and wd), kept identical so the two trees see the same input.
const VDR = '0x' + '11'.repeat(20)
const POOL = '0x' + '22'.repeat(20)
const PROJ = '0x' + '33'.repeat(20)
const BENEFICIARY = '0x' + '44'.repeat(20)
const KEY_ARRAY = 'synthetic-key-array'
const CHAIN = 224422
const FOREIGN = '0x' + '55'.repeat(20)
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
	excluded: () => false,
}

const wd = (index, amount = '1000000', address = VDR) => ({ index, validatorIndex: 1000 + index, address, amount })
const evens = (from, count) => Array.from({ length: count }, (_, i) => wd(from + 2 * i))
const odds = (from, count) => Array.from({ length: count }, (_, i) => wd(from + 2 * i + 1))

// Blocks 2830044..2830047: 29 and 30 settlement rows; 50 and 51 reward rows; interleaved settlement and reward, with excluded rows.
const FIXTURES = {
	2830044: evens(0, 29),
	2830045: evens(100, 30),
	2830046: odds(1, 50),
	2830047: [...odds(201, 51), ...evens(200, 20), wd(300, '0'), wd(301, '1000000', FOREIGN)],
}

const FIXED_ID = 'FIXED-ID'
function normalise(buffer) {
	if (!buffer) return null
	const text = buffer.toString('utf8').replace(/"id":"[^"]*"/, `"id":"${FIXED_ID}"`)
	return Buffer.from(text, 'utf8').toString('base64')
}

/** Captures the wire body the real send path would write, then stops before any answer is read. */
async function capture(batch) {
	let body
	const send = async (wire) => {
		body = wire
		throw new Error('P3 capture stop')
	}
	try {
		if (batch.lane === 'settlement') {
			await sendClJobPaymentVia(send, batch.payment)
		} else {
			await offerClWithdrawVia(send, KEY_ARRAY, VDR, { key: batch.key, rows: batch.rows, status: 'OPEN', unknownRun: 0, reverts: 0, revertHash: null })
		}
	} catch {
		// The stop above is expected; any other failure leaves body unset and shows up in the output.
	}
	return normalise(body)
}

const lines = []
for (const [blockText, withdrawals] of Object.entries(FIXTURES)) {
	const block = Number(blockText)
	const plan = await planBlockBatches({ number: block, withdrawals }, deps)
	for (const [index, batch] of plan.batches.entries()) {
		const settlement = batch.lane === 'settlement'
		lines.push(JSON.stringify({
			block,
			index,
			lane: batch.lane,
			key: settlement ? batch.payment.idempotencyKey : batch.key,
			rows: settlement ? batch.eventKeys.length : batch.rows.length,
			order: settlement ? batch.eventKeys : batch.rows.map((r) => r.withdrawalIndex),
			settlementData: settlement ? batch.payment.data : null,
			wireBase64: await capture(batch),
		}))
	}
}
writeFileSync(outFile, lines.join('\n') + '\n')
console.log(`P3 wrote ${lines.length} batch lines to ${outFile}`)
