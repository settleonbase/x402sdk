#!/usr/bin/env node
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const [sourcePath, typescriptPath] = process.argv.slice(2)
if (!sourcePath || !typescriptPath) throw new Error('usage: strip-test-harness.cjs <reporter.ts> <typescript package>')
const ts = require(path.resolve(typescriptPath))
let text = fs.readFileSync(sourcePath, 'utf8')

const begin = '// @send-stand-in-begin (removed from the production build)'
const end = '// @send-stand-in-end'
let strippedBlocks = 0
for (;;) {
	const start = text.indexOf(begin)
	const finish = text.indexOf(end)
	if (start < 0 && finish < 0) break
	if (start < 0 || finish < start) throw new Error('unpaired stand-in marker')
	const after = finish + end.length
	text = text.slice(0, start) + text.slice(after)
	strippedBlocks += 1
}

const file = path.resolve(sourcePath)
const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
const remove = []
const replace = []
const testFunction = (name) => name === '__setFlushTestHooks' || name === 'refuseInResident' || name === 'sameLedgerPath' ||
	name === 'applyInjectedP4Evidence' || name === 'peekValidatorClRewardPayoutState' || name.startsWith('__engHarness')
const hasIdentifier = (node, names) => {
	let found = false
	const visit = (child) => {
		if (found) return
		if (ts.isIdentifier(child) && names.has(child.text)) { found = true; return }
		ts.forEachChild(child, visit)
	}
	visit(node)
	return found
}
const nameOf = (node) => ts.isIdentifier(node.name) ? node.name.text : ''

function walk(node, functionName = '') {
	if (ts.isFunctionDeclaration(node)) {
		const name = nameOf(node)
		if (testFunction(name)) {
			remove.push([node.getFullStart(), node.end])
			return
		}
		if (name && !['startValidatorClRewardPayoutReporter', 'stopValidatorClRewardPayoutReporter'].includes(name)) {
			const exportModifier = node.modifiers?.find((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
			if (exportModifier) remove.push([exportModifier.getStart(source), exportModifier.end])
		}
		functionName = name
	}
	if (ts.isTypeAliasDeclaration(node) && ['FlushTestHooks', 'EngHarnessPendingSeed'].includes(nameOf(node))) {
		remove.push([node.getFullStart(), node.end])
		return
	}
	if (ts.isTypeAliasDeclaration(node)) {
		const exportModifier = node.modifiers?.find((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
		if (exportModifier) remove.push([exportModifier.getStart(source), exportModifier.end])
	}
	if (ts.isVariableStatement(node) && node.declarationList.declarations.some((decl) =>
		['flushTestHooks', 'engAbortAfterSuccessfulSettles', 'engSuccessfulSettles', 'preaggregateBuildGateForTest', 'testResidentSession'].includes(nameOf(decl)))) {
		remove.push([node.getFullStart(), node.end])
		return
	}
	if (ts.isIfStatement(node) && hasIdentifier(node, new Set(['flushTestHooks', 'engAbortAfterSuccessfulSettles', 'applyInjectedP4Evidence']))) {
		remove.push([node.getFullStart(), node.end])
		return
	}
	if (ts.isIfStatement(node) && functionName === 'buildAndPublishPreaggregate' && hasIdentifier(node, new Set(['gate']))) {
		remove.push([node.getFullStart(), node.end])
		return
	}
	if (ts.isExpressionStatement(node) && hasIdentifier(node, new Set(['flushTestHooks', 'preaggregateBuildGateForTest']))) {
		remove.push([node.getFullStart(), node.end])
		return
	}
	if (ts.isVariableStatement(node) && hasIdentifier(node, new Set(['preaggregateBuildGateForTest']))) {
		remove.push([node.getFullStart(), node.end])
		return
	}
	if (ts.isReturnStatement(node) && hasIdentifier(node, new Set(['flushTestHooks']))) {
		if (functionName !== 'resolveWorkerRpcTimeoutMs') throw new Error(`unexpected test-hook return at ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`)
		replace.push([node.getStart(source), node.end, 'return resolveClaimRpcHttpTimeoutMs()'])
		return
	}
	ts.forEachChild(node, (child) => walk(child, functionName))
}
walk(source)

const edits = [...remove.map(([start, finish]) => [start, finish, '']), ...replace]
	edits.sort((a, b) => b[0] - a[0])
let previousStart = text.length + 1
for (const [start, finish, value] of edits) {
	if (finish > previousStart) throw new Error('overlapping production-strip edits')
	text = text.slice(0, start) + value + text.slice(finish)
	previousStart = start
}

for (const forbidden of ['__engHarness', '__setFlushTestHooks', 'peekValidatorClRewardPayoutState', 'flushTestHooks', 'signerSend', 'test stand-in', 'CLAIM_TEST_ENTRY_REFUSED_IN_RESIDENT', 'ENG_ABORT_AFTER_SUCCESSFUL_SETTLES', 'preaggregateBuildGateForTest']) {
	if (text.includes(forbidden)) throw new Error(`test-only token remained after strip: ${forbidden}`)
}
if (strippedBlocks < 8) throw new Error(`unexpected stand-in block count: ${strippedBlocks}`)
const finalSource = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
const exportedNames = finalSource.statements.flatMap((node) => {
	if (!node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) return []
	return [node.name && ts.isIdentifier(node.name) ? node.name.text : 'unknown']
}).sort()
const expectedExports = ['startValidatorClRewardPayoutReporter', 'stopValidatorClRewardPayoutReporter']
if (JSON.stringify(exportedNames) !== JSON.stringify(expectedExports)) throw new Error(`unexpected production export surface: ${exportedNames.join(',')}`)
fs.writeFileSync(sourcePath, text)
process.stdout.write(`stripped production reporter: ${strippedBlocks} stand-in blocks; ${remove.length + replace.length} AST edits; API=start/stop only\n`)
