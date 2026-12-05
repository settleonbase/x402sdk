#!/usr/bin/env node
'use strict'
// Build regression checks on the compiled production reporter. build.sh runs them after tsc.
// Usage: node regression-checks.cjs <compiled build root>
// R1: the cursor advance survives the strip. R2: the ok-branch return survives the strip.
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

const CURSOR_ADVANCE = /if \(cursorAfter !== cursorBefore\) \{\s*await mutateState\(\(s\) => \(kind === 'historical' \? \{ \.\.\.s, historicalCursor: plan\.historicalCursor \} : \{ \.\.\.s, realtimeCursor: plan\.realtimeCursor \}\)\);?\s*\}/
const CURSOR_STATEMENT = /await mutateState\(\(s\) => \(kind === 'historical' \? \{ \.\.\.s, historicalCursor: plan\.historicalCursor \} : \{ \.\.\.s, realtimeCursor: plan\.realtimeCursor \}\)\);?/
const OK_RETURN = /if \(outcome === 'ok'\) \{\s*(?:\/\/[^\n]*\n\s*)*return;?\s*\}/
const OK_RETURN_STATEMENT = /(if \(outcome === 'ok'\) \{\s*(?:\/\/[^\n]*\n\s*)*)return;?(\s*\})/

const failures = []
const r1 = CURSOR_ADVANCE.test(compiled)
const r2 = OK_RETURN.test(compiled)
if (!r1) failures.push('R1 cursor advance missing from the compiled production reporter')
if (!r2) failures.push('R2 ok-branch return missing from the compiled production reporter')

// Negative control: remove each production statement from a copy; the detector must then fail to match.
const c1 = CURSOR_ADVANCE.test(compiled.replace(CURSOR_STATEMENT, ''))
const c2 = OK_RETURN.test(compiled.replace(OK_RETURN_STATEMENT, '$1$2'))
if (c1) failures.push('NC1 control did not hit: cursor detector still matches without the statement')
if (c2) failures.push('NC2 control did not hit: ok-return detector still matches without the statement')

process.stdout.write(`[regression] R1 cursor advance survives: ${r1 ? 'PASS' : 'FAIL'}\n`)
process.stdout.write(`[regression] R2 ok-branch return survives: ${r2 ? 'PASS' : 'FAIL'}\n`)
process.stdout.write(`[regression] negative control NC1 ${c1 ? 'MISS' : 'hit'}, NC2 ${c2 ? 'MISS' : 'hit'}\n`)
if (failures.length) {
	for (const f of failures) process.stderr.write(`${f}\n`)
	process.exit(1)
}
