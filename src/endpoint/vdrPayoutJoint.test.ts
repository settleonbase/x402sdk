import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const SKIP_REASON = '目标符号自 9dc154c2 起不存在（sendConfiguredSettle、UnresolvedWithdrawal 未定义；scanBlocksIntoPending 为未导出的局部函数），覆盖的承接用例已移出主线'

/** Runnable v3 part of the former reporter case: the reporter reaches the signer only through sendClJobPayment. */
test('v3 reporter never posts a settlement itself: the only sender is clBlockPorts, and the legacy path always refuses', () => {
	const reporter = readFileSync(path.join(process.env.LAB_SRC_DIR || __dirname, 'validatorClRewardPayoutReporter.ts'), 'utf8')
	assert.equal(reporter.includes('withSettleWallet('), false)
	assert.equal(reporter.includes('shiftSettleConet('), false)
	assert.doesNotMatch(reporter, /from ['"][^'"]*settleContractPool['"]/)
	const dir = process.env.LAB_SRC_DIR || __dirname
	const ports = readFileSync(path.join(dir, 'clBlockPorts.ts'), 'utf8')
	assert.equal(reporter.includes('sendClJobPayment('), false)
	assert.equal((ports.match(/await sendClJobPayment\(/g) ?? []).length, 1)
	assert.match(reporter, /async function postAutonomousPayment\([^\n]*\{\n(?:\t[^\n]*\n){1,5}\tthrow new SignerStandbyRefused\(\)\n\}/)
})

// Skipped. Original assertions and their v3 coverage:
//  - an unresolved row stops the scan, and a retry adds nothing and stays unresolved: the moved paid-prefix case (the paid prefix stops at BLOCK - 1, held by the parked rows);
//    'unknown and validUnbound rows are parked, never consumed' (parked rows are never consumed); 'unresolved rows are counted every tick ... no row is dropped'.
//    v3 deliberately moves the history cursor past parked rows, so the v2 "cursor stops at the unresolved row" is replaced by the paid-prefix hold of the parked target row.
//  - after the mapping the row is queued exactly once and a re-scan adds nothing: 'starvation: a row parked behind 250 permanent unknowns ... paid exactly once';
//    'promotion dedupe' (no second pending entry); vdrLedgerV3 'commitScanProgressV3 never requeues excepted keys'.
test('unresolved pubkey does not advance the cursor and a duplicate eventKey is not queued twice', { skip: SKIP_REASON }, () => {})

// Skipped. Original assertions and their v3 coverage:
//  - the reporter settle reaches signer 18db908 and gets a hash: not covered in this suite (needs the external wallet-signer checkout through WALLET_SIGNER_REPO).
//    The CL-side request fields are covered by vdrPayoutSigner.test.ts 'v3 settle request body'.
//  - the signer refuses a non-zero value: buildSignerClRequestBody, vdrPayoutSigner.test.ts 'v3 settle request body'.
//  - the signer refuses 0 or 30 entries and unequal arrays: assertSettleBatchShape, vdrPayoutSigner.test.ts 'v3 batch shape'.
//  - the signer refuses an undecodable ABI: buildSignerClRequestBody, vdrPayoutSigner.test.ts 'v3 settle request body'.
//  - the signer refuses a `to` outside its policy: NOT covered in this repository. The CL side carries no policy check; the policy belongs to the external signer (wallet-signer 18db908 policy). Residual gap: not covered by this suite.
test('reporter settle reaches signer 18db908 and the signer rejects bad calls', { skip: SKIP_REASON }, () => {})
