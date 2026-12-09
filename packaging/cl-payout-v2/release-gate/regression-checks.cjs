#!/usr/bin/env node
'use strict'
// Build regression checks on the compiled production reporter. build.sh runs them after tsc.
// Usage: node regression-checks.cjs <compiled build root>
// R1: the cursor advance survives the build (the production source is compiled as shipped).
// R2: the persisted signer-proof completion branch of recoverAutonomousPayment (completeProof and the committed intent confirmed) reports the parent commit to the signer, then returns 'settled'.
//     The detector matches only that branch: its body is the parent-commit report `await reportSignerFact(...parentCommittedEvent...)` followed by the single statement `return 'settled';`.
//     A settled intent does not end the pass of recoverOpenIntents (`if (recovered === 'settled') continue`): it keeps observing the next distinct open intent.
//     A completed intent is not reposted. The pass behaviour is covered by the flush-integration cases of the CL suite "a completed proof lets the next open intent be observed in the same recovery pass" and "a completed intent is never reposted while a distinct absent intent may be retried", not by this gate. Design basis: D-chain outline, section 7, item 2.
// Negative control: each detector must stop matching once its production statement is removed from the compiled text.
const fs = require('node:fs')
const path = require('node:path')

const root = process.argv[2]
if (!root) {
	process.stderr.write('usage: regression-checks.cjs <compiled build root>\n')
	process.exit(2)
}
const reporterPath = path.join(root, 'endpoint/validatorClRewardPayoutReporter.js')
const compiled = fs.readFileSync(reporterPath, 'utf8')

const CURSOR_ADVANCE = /if \(cursorAfter !== cursorBefore\) \{(?:\s|\/\/[^\n]*\n)*await mutateState\(\(s\) => \{(?:\s|\/\/[^\n]*\n)*const refused = scanRefusal\(s, kind, cursorBefore, ticket\);(?:\s|\/\/[^\n]*\n)*if \(refused\) \{(?:\s|\/\/[^\n]*\n)*ticket\.refused = refused;(?:\s|\/\/[^\n]*\n)*return s;(?:\s|\/\/[^\n]*\n)*\}(?:\s|\/\/[^\n]*\n)*return kind === 'historical' \? \{ \.\.\.s, historicalCursor: plan\.historicalCursor \} : \{ \.\.\.s, realtimeCursor: plan\.realtimeCursor \};(?:\s|\/\/[^\n]*\n)*\}\);/
const CURSOR_STATEMENT = /return kind === 'historical' \? \{ \.\.\.s, historicalCursor: plan\.historicalCursor \} : \{ \.\.\.s, realtimeCursor: plan\.realtimeCursor \};/
const R2_COMPLETED_PROOF = /if \(completeProof && committed\?\.status === 'confirmed'\)\s*\{\s*await reportSignerFact\([^;]*parentCommittedEvent[^;]*\);\s*return 'settled';\s*\}/
const R2_COMPLETED_RETURN = /(if \(completeProof && committed\?\.status === 'confirmed'\)\s*\{\s*await reportSignerFact\([^;]*parentCommittedEvent[^;]*\);\s*)return 'settled';/
const R2_PARENT_REPORT = /(if \(completeProof && committed\?\.status === 'confirmed'\)\s*\{\s*)await reportSignerFact\([^;]*parentCommittedEvent[^;]*\);\s*/

const failures = []
const r1 = CURSOR_ADVANCE.test(compiled)
const r2 = R2_COMPLETED_PROOF.test(compiled)
if (!r1) failures.push('R1 cursor advance missing from the compiled production reporter')
if (!r2) failures.push('R2 persisted signer-proof completion branch missing from the compiled production reporter')

// Negative control: remove each production statement from a copy; the detector must then fail to match.
const c1 = CURSOR_ADVANCE.test(compiled.replace(CURSOR_STATEMENT, ''))
const c2 = R2_COMPLETED_PROOF.test(compiled.replace(R2_COMPLETED_RETURN, '$1'))
const c2b = R2_COMPLETED_PROOF.test(compiled.replace(R2_PARENT_REPORT, '$1'))
if (c1) failures.push('NC1 control did not hit: cursor detector still matches without the statement')
if (c2) failures.push('NC2 control did not hit: persisted proof-completion branch still matches without its return')
if (c2b) failures.push('NC2b control did not hit: persisted proof-completion branch still matches without its parent-commit report')

process.stdout.write(`[regression] R1 cursor advance survives: ${r1 ? 'PASS' : 'FAIL'}\n`)
process.stdout.write(`[regression] R2 persisted signer-proof completion short-circuit survives: ${r2 ? 'PASS' : 'FAIL'}\n`)
process.stdout.write(`[regression] negative control NC1 ${c1 ? 'MISS' : 'hit'}, NC2 ${c2 ? 'MISS' : 'hit'}, NC2b ${c2b ? 'MISS' : 'hit'}\n`)
if (failures.length) {
	for (const f of failures) process.stderr.write(`${f}\n`)
	process.exit(1)
}
