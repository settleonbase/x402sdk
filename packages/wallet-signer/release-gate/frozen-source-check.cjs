#!/usr/bin/env node
'use strict'
// Frozen-source check for the wallet-signer formal build (CL signer).
// Run it on a git archive export of the pushed commit. It reads the export and writes only under --work, an empty
// directory outside the export. Every edit happens on copies.
// Usage: node packages/wallet-signer/release-gate/frozen-source-check.cjs <exported root> --work <empty directory outside the export> [--toolchain <npm-ci directory>]
// Checks:
//   0  release-gate pins (GATE.expected.sha256) match the export
//   1  closure and marker coverage (gate.cjs check 1) on a copy of the package
//   2  strip and rescan (gate.cjs check 2) on the copy
//   3  formal build, service switches and dependency locks (gate.cjs check 3) on the copy
//   4  negative controls NC1-NC28: each planted defect on its own copy must be reported by the detectors
//   Check 1 resolves typescript from the export's package directory (the --work copy has no node_modules). An
//   unresolvable typescript is a FAIL, never a skip (NC10 plants this case).
// Exit codes: 0 RESULT PASS, 1 RESULT FAIL, 2 usage error or unreadable input. The last line is always RESULT.
const fs = require('node:fs')
const path = require('node:path')
const gate = require('./gate.cjs')

const say = (line) => process.stdout.write(`[frozen-source-check] ${line}\n`)
const detail = (line) => process.stdout.write(`    - ${line}\n`)

const readRegistry = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'release-gate', 'exclusion-list.json'), 'utf8'))
const firstClosure = (dir) => readRegistry(dir).closure[0]
const appendToSrc = (dir, rel, line) => fs.appendFileSync(path.join(dir, 'src', rel), `\n${line}\n`)
const writeLock = (file, lock) => fs.writeFileSync(file, `${JSON.stringify(lock, null, 2)}\n`)
function toolchainWithoutTypeScript(parent, toolchain) {
	const missing = path.join(path.dirname(parent), 'nc10-install-without-typescript')
	const sourceModules = path.join(toolchain, 'node_modules')
	fs.mkdirSync(missing)
	const missingModules = path.join(missing, 'node_modules')
	fs.mkdirSync(missingModules)
	const link = (source, destination) => {
		const stat = fs.lstatSync(source)
		fs.symlinkSync(source, destination, stat.isDirectory() ? 'dir' : 'file')
	}
	for (const name of fs.readdirSync(sourceModules)) {
		if (name === 'typescript') continue
		const source = path.join(sourceModules, name)
		const destination = path.join(missingModules, name)
		if (name === '@types' && fs.lstatSync(source).isDirectory()) {
			fs.mkdirSync(destination)
			for (const child of fs.readdirSync(source)) link(path.join(source, child), path.join(destination, child))
		} else link(source, destination)
	}
	return missing
}

// Wrap the production anchor line in a marker pair: the stripped output then lacks the anchor.
function wrapAnchor(dir) {
	const reg = readRegistry(dir)
	const anchor = reg.productionAnchors[0]
	const file = path.join(dir, 'src', anchor.file)
	const lines = fs.readFileSync(file, 'utf8').split('\n')
	const i = lines.findIndex((l) => l.includes(anchor.text))
	if (i < 0) throw new Error(`anchor not found in copy: ${anchor.text}`)
	lines.splice(i, 0, reg.markers.begin)
	lines.splice(i + 2, 0, reg.markers.end)
	fs.writeFileSync(file, lines.join('\n'))
}

// Each scenario plants one defect into a package copy. expect() must hold for the detector output (problem lines).
const SCENARIOS = [
	{
		id: 'NC1',
		text: 'unstripped QA identifier outside markers is reported',
		plant: (dir) => appendToSrc(dir, firstClosure(dir), "const nc1 = 'allowUnsafeTestInit' // NCPLANT1"),
		expect: (t) => /NCPLANT1/.test(t) && t.includes('known test hook outside a marker'),
	},
	{
		id: 'NC2',
		text: 'unclosed marker is reported and stripping fails',
		plant: (dir) => appendToSrc(dir, firstClosure(dir), '// @qa-begin'),
		expect: (t) => t.includes('never closed'),
	},
	{
		id: 'NC3',
		text: 'production anchor placed inside a marker is reported',
		plant: (dir) => wrapAnchor(dir),
		checkOnly: 2,
		expect: (t) => t.includes('check=2') && t.includes('production anchor missing') && t.includes('main.ts'),
	},
	{
		id: 'NC4',
		text: 'test double in a production file (resetForTest) is reported as unregistered',
		plant: (dir) => appendToSrc(dir, firstClosure(dir), 'export function resetForTest(){} // NCPLANT4'),
		expect: (t) => /NCPLANT4/.test(t) && t.includes('[for-test]'),
	},
	{
		id: 'NC5',
		text: 'process.env read outside the whitelist is reported',
		plant: (dir) => appendToSrc(dir, firstClosure(dir), 'const nc5 = process.env.WALLET_SIGNER_NCPLANT5'),
		expect: (t) => t.includes('WALLET_SIGNER_NCPLANT5') && t.includes('outside whitelist'),
	},
	{
		id: 'NC6',
		text: '--unsafe-test-init planted in a deployment file is reported',
		plant: (dir) =>
			fs.writeFileSync(
				path.join(dir, 'deploy', 'NCPLANT6.service'),
				'[Service]\nExecStart=/usr/bin/node /opt/wallet-signer/dist/src/main.js --unsafe-test-init # NCPLANT6\n',
			),
		expect: (t) => /NCPLANT6/.test(t) && t.includes('QA switch'),
	},
	{
		id: 'NC7',
		text: 'release tsconfig including test/** fails',
		plant: (dir) => {
			const f = path.join(dir, 'tsconfig.release.json')
			const cfg = JSON.parse(fs.readFileSync(f, 'utf8'))
			cfg.include.push('test/**/*.ts')
			fs.writeFileSync(f, `${JSON.stringify(cfg, null, 2)}\n`)
		},
		expect: (t) => t.includes('include must be') && t.includes('test/**/*.ts'),
	},
	{
		id: 'NC8',
		text: 'unregistered src file fails the closure check',
		plant: (dir) => fs.writeFileSync(path.join(dir, 'src', 'NCPLANT8.ts'), 'export const nc8 = 1\n'),
		expect: (t) => t.includes('NCPLANT8.ts') && t.includes('unregistered src file'),
	},
	{
		id: 'NC9',
		text: 'a changed manifest in the copy fails pin check 0',
		plant: (dir) => fs.appendFileSync(path.join(dir, 'release-gate', 'exclusion-list.json'), '\n'),
		expect: (t) => t.includes('pin mismatch: release-gate/exclusion-list.json'),
	},
	{
		id: 'NC10',
		text: 'typescript not resolvable from the export package: check 1 fails, not skipped',
		// Planted by removing the node_modules link of the fixture. In the in-loop run the cross-check resolves
		// typescript from an empty directory instead, so the same failure is reached without touching the export.
		plant: (dir) => {},
		checkOnly: 1,
		tsFrom: (dir, toolchain) => toolchainWithoutTypeScript(dir, toolchain),
		expect: (t) => t.includes('check=1') && t.includes('TypeScript closure cross-check cannot run: typescript is not resolvable'),
	},
	{
		id: 'NC11',
		text: 'unregistered detector literal in a release-gate file is reported (detector literal registry)',
		// The planted token is taken from the registry at run time, so no literal absent from this file's registration
		// is written into this source. It is the first excluded token that this file does not register.
		plant: (dir) => {
			const reg = readRegistry(dir)
			const own = new Set(reg.detectorLiterals.filter((e) => e.file === 'frozen-source-check.cjs').map((e) => e.literal))
			const token = reg.excludedTokens.find((t) => !own.has(t))
			fs.appendFileSync(path.join(dir, 'release-gate', 'frozen-source-check.cjs'), `\nconst nc11 = '${token}' // NCPLANT11\n`)
		},
		checkOnly: 1,
		expect: (t) => t.includes('check=1') && /NCPLANT11/.test(t) && t.includes('unregistered detector literal: release-gate/frozen-source-check.cjs'),
	},
	{
		id: 'NC12',
		text: 'a registered detector literal moved into the product path is reported (waiver is bound to the detector path)',
		plant: (dir) => appendToSrc(dir, firstClosure(dir), "const nc12 = 'allowUnsafeTestInit' // NCPLANT12"),
		checkOnly: 1,
		expect: (t) => t.includes('check=1') && t.includes('NCPLANT12') && t.includes('known test hook outside a marker') && /src\/.+?:\d+/.test(t),
	},
	{
		id: 'NC13',
		text: 'QA switch in the formal build script under release/ is reported',
		plant: (dir) => {
			fs.mkdirSync(path.join(dir, 'release'), { recursive: true })
			fs.writeFileSync(path.join(dir, 'release', 'NCPLANT13.sh'), '#!/bin/bash\nnode build.js --unsafe-test-init # NCPLANT13\n')
		},
		checkOnly: 3,
		expect: (t) => t.includes('check=3') && /release\/NCPLANT13\.sh:\d+/.test(t) && t.includes('carries a QA switch'),
	},
	{
		id: 'NC14',
		text: 'a lock entry resolved to a file: path instead of the npm registry is reported',
		plant: (dir) => {
			const file = path.join(dir, 'package-lock.json')
			const lock = JSON.parse(fs.readFileSync(file, 'utf8'))
			const key = Object.keys(lock.packages).find((k) => k !== '' && lock.packages[k].resolved)
			lock.packages[key].resolved = 'file:../NCPLANT14'
			writeLock(file, lock)
		},
		expect: (t) => t.includes('NCPLANT14') && t.includes('resolves outside the npm registry'),
	},
	{
		id: 'NC15',
		text: 'a lock entry without integrity is reported',
		plant: (dir) => {
			const file = path.join(dir, 'package-lock.json')
			const lock = JSON.parse(fs.readFileSync(file, 'utf8'))
			const key = Object.keys(lock.packages).find((k) => k !== '' && lock.packages[k].integrity)
			delete lock.packages[key].integrity
			writeLock(file, lock)
		},
		expect: (t) => t.includes('has no integrity hash'),
	},
	{
		id: 'NC16',
		text: 'a dependency written as a range instead of an exact version is reported',
		plant: (dir) => {
			const file = path.join(dir, 'package.json')
			const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
			pkg.dependencies.ethers = '^6.17.0'
			fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`)
		},
		expect: (t) => t.includes('not pinned to a semver version: ethers ^6.17.0'),
	},
	{
		id: 'NC17',
		text: 'a deployment example with scryptN below the registered floor is reported',
		plant: (dir) => fs.writeFileSync(path.join(dir, 'deploy', 'NCPLANT17.json'), '{\n  "scryptN": 4096\n}\n'),
		expect: (t) => /NCPLANT17/.test(t) && t.includes('below 262144'),
	},
	{
		id: 'NC18',
		text: 'a marker segment added to a closure file without registration is reported',
		plant: (dir) => {
			const reg = readRegistry(dir)
			const file = path.join(dir, 'src', firstClosure(dir))
			fs.appendFileSync(file, `\n${reg.markers.begin}\nconst nc18 = 1 // NCPLANT18\n${reg.markers.end}\n`)
		},
		checkOnly: 1,
		expect: (t) => t.includes('check=1') && /unregistered marker segment: [^ ]+ holds 1 span\(s\)/.test(t),
	},
	{
		id: 'NC19',
		text: 'a registered marker segment holding one more line than registered is reported (synthetic segment registered in the copy, file sha re-registered; works with an empty production registry)',
		plant: (dir) => {
			const reg = readRegistry(dir)
			const rel = firstClosure(dir)
			const file = path.join(dir, 'src', rel)
			const { begin, end } = reg.markers
			fs.appendFileSync(file, `\n${begin}\nconst nc19 = 1 // NCPLANT19\n${end}\n`)
			reg.markerSegments = [{ file: rel, spans: 1, removedLines: 3, sha256: gate.sha256(file), reason: 'NC19 synthetic fixture' }]
			const lines = fs.readFileSync(file, 'utf8').split('\n')
			const endAt = lines.findIndex((l) => l.trim() === end)
			lines.splice(endAt, 0, 'const nc19b = 1 // NCPLANT19')
			fs.writeFileSync(file, lines.join('\n'))
			reg.markerSegments[0].sha256 = gate.sha256(file)
			fs.writeFileSync(path.join(dir, 'release-gate', 'exclusion-list.json'), `${JSON.stringify(reg, null, 2)}\n`)
		},
		checkOnly: 1,
		expect: (t) => t.includes('check=1') && /removed line count mismatch: [^ ]+ registered \d+, found \d+/.test(t),
	},
	{
		id: 'NC20',
		text: 'an internal batch number in a src comment is reported',
		plant: (dir) => appendToSrc(dir, firstClosure(dir), '// NCPLANT20 r9.9'),
		expect: (t) => /NCPLANT20/.test(t) && t.includes('internal number'),
	},
	{
		id: 'NC21',
		text: 'an internal batch number in a test name is reported',
		plant: (dir) => fs.writeFileSync(path.join(dir, 'test', 'NCPLANT21.test.ts'), "test('NCPLANT21 case B9z1', () => {})\n"),
		expect: (t) => /NCPLANT21/.test(t) && t.includes('internal number'),
	},
	{
		id: 'NC22',
		text: 'an internal batch number in a document is reported',
		plant: (dir) => fs.writeFileSync(path.join(dir, 'NCPLANT22.md'), 'NCPLANT22 batch marker G9\n'),
		expect: (t) => /NCPLANT22/.test(t) && t.includes('internal number'),
	},
	{
		id: 'NC23',
		text: 'a changed build:release script in package.json fails check 3',
		plant: (dir) => {
			const file = path.join(dir, 'package.json')
			const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
			pkg.scripts['build:release'] = 'tsc -p tsconfig.json'
			fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`)
		},
		expect: (t) => t.includes('package.json build:release must be'),
	},
	{
		id: 'NC24',
		text: 'a lowercase internal batch label in a test string literal is reported',
		plant: (dir) => fs.writeFileSync(path.join(dir, 'test', 'NCPLANT24.test.ts'), "const nc24 = 'b9z1-'\n"),
		expect: (t) => /NCPLANT24/.test(t) && t.includes('internal number'),
	},
	{
		id: 'NC25',
		text: 'a camel-case test hook identifier in a production file outside a marker is reported',
		plant: (dir) => appendToSrc(dir, firstClosure(dir), 'const nc25 = { testOnlyHook: true } // NCPLANT25'),
		expect: (t) => /NCPLANT25/.test(t) && t.includes('unregistered generic QA hit'),
	},
	{
		id: 'NC26',
		text: 'an internal batch label with a multi-letter tail in a test string literal is reported',
		plant: (dir) => fs.writeFileSync(path.join(dir, 'test', 'NCPLANT26.test.ts'), "const nc26 = 'b9fix2-'\n"),
		expect: (t) => /NCPLANT26/.test(t) && t.includes('internal number'),
	},
	{
		id: 'NC27',
		text: 'a camel-case embedded mock identifier (LabMockPool) in a production file outside a marker is reported',
		plant: (dir) => appendToSrc(dir, firstClosure(dir), 'export class LabMockPool {} // NCPLANT27'),
		expect: (t) => /NCPLANT27/.test(t) && t.includes('[mock]'),
	},
	{
		id: 'NC28',
		text: 'import x = require() of a non-product package in a production file is reported as an undeclared runtime import',
		plant: (dir) => appendToSrc(dir, firstClosure(dir), "import qaProbe = require('typescript')"),
		expect: (t) => t.includes('runtime import is not a declared product dependency') && t.includes(': typescript'),
	},
]

function main(argv) {
	const workAt = argv.indexOf('--work')
	const toolchainAt = argv.indexOf('--toolchain')
	const rootArg = argv[0] && argv[0] !== '--work' ? argv[0] : ''
	const usage = (msg) => {
		process.stderr.write(`frozen-source-check: ${msg}\n`)
		process.exitCode = 2
	}
	if (!rootArg || workAt < 0 || !argv[workAt + 1]) return usage('usage: frozen-source-check.cjs <exported root> --work <empty directory outside the export> [--toolchain <npm-ci directory>]')
	const root = path.resolve(rootArg)
	const work = path.resolve(argv[workAt + 1])
	const toolchain = toolchainAt >= 0 && argv[toolchainAt + 1] ? path.resolve(argv[toolchainAt + 1]) : path.join(root, 'packages', 'wallet-signer')
	const pkg = path.join(root, 'packages', 'wallet-signer')
	const gateDir = path.join(pkg, 'release-gate')
	if (!fs.existsSync(path.join(pkg, 'src')) || !fs.existsSync(gateDir)) return usage('not found in export: packages/wallet-signer (src, release-gate)')
	const rel = path.relative(root, work)
	if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return usage('--work must be outside the export root')
	if (fs.existsSync(work) && fs.readdirSync(work).length > 0) return usage('--work must be empty')
	fs.mkdirSync(work, { recursive: true })

	say(`export root: ${root}`)
	for (const f of gate.walk(gateDir)) say(`release-gate file sha256 ${f}: ${gate.sha256(path.join(gateDir, f))}`)
	say('scan exclusions: node_modules and dist (build products); release-gate files are judged by the detector literal registry')
	say(`work directory: ${work}`)
	say(`TypeScript toolchain: ${toolchain}`)

	const results = []
	const record = (id, label, summary, problems) => {
		results.push(problems.length === 0)
		say(`${id} ${label}: ${summary} ${problems.length ? 'FAIL' : 'PASS'}`)
		for (const p of problems) detail(p)
	}

	const pins = gate.checkPins(pkg)
	record(0, pins.label, pins.summary, pins.problems)

	const copy = path.join(work, 'package')
	fs.cpSync(pkg, copy, {
		recursive: true,
		filter: (src) => !/(^|\/)(node_modules|dist)(\/|$)/.test(path.relative(pkg, src).split(path.sep).join('/')),
	})
	for (const r of gate.runAll(copy, { tsFrom: toolchain }).filter((x) => x.id >= 1)) record(r.id, r.label, r.summary, r.problems)

	const ncRows = []
	for (const sc of SCENARIOS) {
		const dir = path.join(work, `nc-${sc.id}`)
		fs.cpSync(copy, dir, { recursive: true })
		let caught = false
		let evidence = ''
		try {
			sc.plant(dir)
			let checkedRows
			if (sc.id === 'NC10') {
				// Baseline limited to the toolchain: typescript must resolve from it and lie inside its lock installation.
					// Other check-1 findings of the copy belong to their own controls.
					const tsBaseline = fs.realpathSync(require.resolve('typescript', { paths: [toolchain] }))
					const tsNodeModules = fs.realpathSync(path.join(toolchain, 'node_modules'))
				if (!tsBaseline.startsWith(`${tsNodeModules}${path.sep}`)) throw new Error(`valid lock installation baseline: typescript resolves outside ${tsNodeModules}`)
				checkedRows = [gate.checkCoverage(gate.loadContext(dir), { tsFrom: sc.tsFrom(dir, toolchain) })]
			} else if (sc.checkOnly === 1) checkedRows = [gate.checkCoverage(gate.loadContext(dir), { tsFrom: sc.tsFrom ? sc.tsFrom(dir) : toolchain })]
			else if (sc.checkOnly === 2) checkedRows = [gate.checkStripped(gate.loadContext(dir), { tsFrom: toolchain })]
			else if (sc.checkOnly === 3) checkedRows = [gate.checkSwitches(gate.loadContext(dir))]
			else checkedRows = gate.runAll(dir, { tsFrom: toolchain })
			const problems = checkedRows.flatMap((r) => r.problems)
			const diagnosticText = checkedRows.map((r) => `check=${r.id} ${r.label}`).concat(problems.map((p) => `check=${checkedRows.find((r) => r.problems.includes(p))?.id} ${p}`)).join('\n')
			caught = sc.expect(diagnosticText)
			evidence = problems.find((p) => diagnosticText.includes(p) && sc.expect(`check=${checkedRows.find((r) => r.problems.includes(p))?.id} ${p}`)) || ''
		} catch (e) {
			evidence = `facility error, not a captured defect: ${e.message}`
		}
		ncRows.push({ sc, caught, evidence })
		say(`${sc.id} ${sc.text}: expected=${sc.expectation || 'target diagnostic'} actual=${caught ? 'captured' : 'miss/facility-error'} diagnostics=${evidence ? 1 : 0} ${caught ? 'PASS' : 'FAIL'}`)
		if (evidence) detail(`target diagnostic ${sc.id}: ${evidence}`)
	}
	const missed = ncRows.filter((r) => !r.caught).map((r) => `${r.sc.id} MISSED`)
	record(4, 'negative controls', `${ncRows.length - missed.length} of ${SCENARIOS.length} planted defects caught`, missed)

	const pass = results.length === 5 && results.every(Boolean)
	say(`RESULT: ${pass ? 'PASS' : 'FAIL'}`)
	process.exitCode = pass ? 0 : 1
}

module.exports = { SCENARIOS }

if (require.main === module) main(process.argv.slice(2))
