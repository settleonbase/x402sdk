#!/usr/bin/env node
'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const packageRoot = path.resolve(process.argv[2] || '')
const manifestPath = path.resolve(process.argv[3] || '')
assert.ok(fs.existsSync(manifestPath), 'production closure manifest is required')
const reporterPath = path.join(packageRoot, 'dist/endpoint/validatorClRewardPayoutReporter.js')
const entryPath = path.join(packageRoot, 'resident-entry.mjs')
const entrySource = fs.readFileSync(entryPath, 'utf8')
// Every compiled closure file must be free of the excluded tokens; the list is shared with the release gate.
const exclusion = JSON.parse(fs.readFileSync(path.join(__dirname, 'release-gate/exclusion-list.json'), 'utf8'))
for (const rel of exclusion.closure) {
	const compiledSource = fs.readFileSync(path.join(packageRoot, 'dist', rel.replace(/\.ts$/, '.js')), 'utf8')
	for (const token of exclusion.excludedTokens) assert.equal(compiledSource.includes(token), false, `excluded token in production dist ${rel}: ${token}`)
}

const entryFiles = []
function walk(directory) {
	for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
		const fullPath = path.join(directory, item.name)
		if (item.isDirectory()) walk(fullPath)
		else if (item.name === 'resident-entry.mjs') entryFiles.push(fullPath)
	}
}
walk(packageRoot)
assert.deepEqual(entryFiles, [entryPath], 'production package must have one resident entry')
assert.equal((entrySource.match(/require\(reporterPath\)/g) || []).length, 1, 'resident entry must load one Claim reporter')
assert.equal(/labMiningPool|local.?wallet|withSettleWallet/i.test(entrySource), false, 'resident entry must not expose the retired Lab/local-wallet path')
// CL v3 closure: the ledger seeds and the interval model ship with the reporter; the test-only v3 seed must not.
for (const mod of ['endpoint/clIntervalModel.js', 'endpoint/clLedgerMigrateV3.js']) assert.ok(fs.existsSync(path.join(packageRoot, 'dist', mod)), `production closure must ship ${mod}`)
assert.equal(fs.existsSync(path.join(packageRoot, 'dist/endpoint/clV3TestSeed.js')), false, 'the test-only v3 seed must not ship')
// Legacy open-intent drop: the shipped migration carries its count and digest guards, and the CLI names the explicit switch (no default).
const migrateSource = fs.readFileSync(path.join(packageRoot, 'dist/endpoint/clLedgerMigrateV3.js'), 'utf8')
const migrateCliSource = fs.readFileSync(path.join(packageRoot, 'dist/endpoint/clLedgerMigrateV3Cli.js'), 'utf8')
for (const token of ['LEGACY_DROP_SWITCH_INVALID', 'LEGACY_DROP_COUNT_MISMATCH', 'LEGACY_DROP_LIST_MISMATCH']) assert.ok(migrateSource.includes(token), `migration module must carry the drop guard ${token}`)
assert.ok(migrateCliSource.includes('CL_MIGRATE_DROP_LEGACY_OPEN_INTENTS'), 'migration CLI must name the explicit drop switch')
// Resident entry identifier whitelist: the reporter identifier may appear only as the require binding and the start/stop calls.
// Comment lines and string literals are not code. Dynamic import() is refused.
const entryCode = entrySource
	.split('\n')
	.filter((l) => !l.trim().startsWith('//'))
	.map((l) => l.replace(/'[^']*'|"[^"]*"|`[^`]*`/g, "''"))
	.join('\n')
const allowedReporterUse = /^reporter(?:\.(?:startValidatorClRewardPayoutReporter|stopValidatorClRewardPayoutReporter)\b|\s*=\s*require\(reporterPath\))/
for (const m of entryCode.matchAll(/\breporter\b.{0,60}/g)) assert.ok(allowedReporterUse.test(m[0]), `resident entry uses the reporter outside the whitelist: ${m[0]}`)
assert.equal(/\bimport\s*\(/.test(entryCode), false, 'resident entry must not use dynamic import()')
const expectedPaths = fs.readFileSync(manifestPath, 'utf8').trim().split(/\r?\n/).map((line) => line.trim().split(/\s+/, 2)[1]).sort()
const actualPaths = []
function listFiles(directory, prefix = '') {
	for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
		const relative = path.posix.join(prefix, item.name)
	const fullPath = path.join(directory, item.name)
		if (item.isDirectory()) listFiles(fullPath, relative)
		else actualPaths.push(relative)
	}
}
listFiles(packageRoot)
assert.deepEqual(actualPaths.sort(), expectedPaths, 'package files must match the exact approved closure manifest')

// Requiring the compiled module verifies the actual export surface and must not attempt any socket I/O.
const http = require('node:http')
const net = require('node:net')
const originalHttpRequest = http.request
const originalNetConnect = net.connect
const originalNetListen = net.Server.prototype.listen
http.request = () => { throw new Error('socket I/O attempted while importing production reporter') }
net.connect = () => { throw new Error('socket I/O attempted while importing production reporter') }
net.Server.prototype.listen = () => { throw new Error('socket I/O attempted while importing production reporter') }
let reporter
try {
	reporter = require(reporterPath)
} finally {
	http.request = originalHttpRequest
	net.connect = originalNetConnect
	net.Server.prototype.listen = originalNetListen
}
// Runtime exports: the two lifecycle surfaces plus the 18 registered deferred runtime exports (the Claim RPC and send-port names moved to clBlockPorts.ts and are registered in its own surface) (CLS8c: 32 less the six CLS5-removed guardian exports; the 7 registered types are not runtime keys).
const reporterRel = 'endpoint/validatorClRewardPayoutReporter.ts'
const expectedExports = [...exclusion.surfaces[reporterRel], ...exclusion.deferredExports[reporterRel].runtime].sort()
assert.equal(expectedExports.length, 20, 'registered reporter runtime exports must be 20 keys (2 surfaces and 18 deferred)')
assert.deepEqual(Object.keys(reporter).sort(), expectedExports, 'production reporter must expose exactly its registered runtime exports')
assert.equal(typeof reporter.startValidatorClRewardPayoutReporter, 'function')
assert.equal(typeof reporter.stopValidatorClRewardPayoutReporter, 'function')
process.stdout.write(`production closure verified: one resident entry; ${Object.keys(reporter).length} reporter exports; no test harness or Lab signer path\n`)
