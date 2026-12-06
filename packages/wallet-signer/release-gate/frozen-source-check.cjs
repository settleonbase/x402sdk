#!/usr/bin/env node
'use strict'
// Frozen-source check for the wallet-signer formal build (CL signer, r2.7 G1).
// Run it on a git archive export of the pushed commit. It reads the export and writes only under --work, an empty
// directory outside the export. Every edit happens on copies.
// Usage: node packages/wallet-signer/release-gate/frozen-source-check.cjs <exported root> --work <empty directory outside the export>
// Checks:
//   0  release-gate pins (GATE.expected.sha256) match the export
//   1  closure and marker coverage (gate.cjs check 1) on a copy of the package
//   2  strip and rescan (gate.cjs check 2) on the copy
//   3  formal build, service switches and dependency locks (gate.cjs check 3) on the copy
//   4  negative controls NC1-NC13: each planted defect on its own copy must be reported by the detectors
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
		expect: (t) => t.includes('production anchor missing'),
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
		expect: (t) => t.includes('pin mismatch: exclusion-list.json'),
	},
	{
		id: 'NC10',
		text: 'typescript not resolvable from the export package: check 1 fails, not skipped',
		// Planted by removing the node_modules link of the fixture. In the in-loop run the cross-check resolves
		// typescript from an empty directory instead, so the same failure is reached without touching the export.
		plant: (dir) => fs.rmSync(path.join(dir, 'node_modules'), { force: true }),
		tsFrom: (dir) => {
			const empty = path.join(path.dirname(dir), 'nc10-no-typescript')
			fs.mkdirSync(empty, { recursive: true })
			return empty
		},
		expect: (t) => t.includes('TypeScript closure cross-check cannot run'),
	},
	{
		id: 'NC11',
		text: 'unregistered detector literal in a release-gate file is reported (judgement rule A)',
		// The planted token is taken from the registry at run time, so no literal absent from this file's registration
		// is written into this source. It is the first excluded token that this file does not register.
		plant: (dir) => {
			const reg = readRegistry(dir)
			const own = new Set(reg.detectorLiterals.filter((e) => e.file === 'frozen-source-check.cjs').map((e) => e.literal))
			const token = reg.excludedTokens.find((t) => !own.has(t))
			fs.appendFileSync(path.join(dir, 'release-gate', 'frozen-source-check.cjs'), `\nconst nc11 = '${token}' // NCPLANT11\n`)
		},
		expect: (t) => /NCPLANT11/.test(t) && t.includes('unregistered detector literal'),
	},
	{
		id: 'NC12',
		text: 'a registered detector literal moved into the product path is reported (waiver is bound to the detector path)',
		plant: (dir) => fs.writeFileSync(path.join(dir, 'src', 'NCPLANT12.ts'), "export const nc12 = 'allowUnsafeTestInit' // NCPLANT12\n"),
		expect: (t) => /NCPLANT12/.test(t) && t.includes('known test hook outside a marker'),
	},
	{
		id: 'NC13',
		text: 'QA switch in the formal build script under release/ is reported',
		plant: (dir) => {
			fs.mkdirSync(path.join(dir, 'release'), { recursive: true })
			fs.writeFileSync(path.join(dir, 'release', 'NCPLANT13.sh'), '#!/bin/bash\nnode build.js --unsafe-test-init # NCPLANT13\n')
		},
		expect: (t) => /NCPLANT13/.test(t) && t.includes('carries a QA switch'),
	},
]

function main(argv) {
	const workAt = argv.indexOf('--work')
	const rootArg = argv[0] && argv[0] !== '--work' ? argv[0] : ''
	const usage = (msg) => {
		process.stderr.write(`frozen-source-check: ${msg}\n`)
		process.exitCode = 2
	}
	if (!rootArg || workAt < 0 || !argv[workAt + 1]) return usage('usage: frozen-source-check.cjs <exported root> --work <empty directory outside the export>')
	const root = path.resolve(rootArg)
	const work = path.resolve(argv[workAt + 1])
	const pkg = path.join(root, 'packages', 'wallet-signer')
	const gateDir = path.join(pkg, 'release-gate')
	if (!fs.existsSync(path.join(pkg, 'src')) || !fs.existsSync(gateDir)) return usage('not found in export: packages/wallet-signer (src, release-gate)')
	const rel = path.relative(root, work)
	if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return usage('--work must be outside the export root')
	if (fs.existsSync(work) && fs.readdirSync(work).length > 0) return usage('--work must be empty')
	fs.mkdirSync(work, { recursive: true })

	say(`export root: ${root}`)
	for (const f of gate.walk(gateDir)) say(`release-gate file sha256 ${f}: ${gate.sha256(path.join(gateDir, f))}`)
	say('scan exclusions: release-gate/ (gate tooling, pinned by check 0, not scanned)')
	say(`work directory: ${work}`)

	const results = []
	const record = (id, label, summary, problems) => {
		results.push(problems.length === 0)
		say(`${id} ${label}: ${summary} ${problems.length ? 'FAIL' : 'PASS'}`)
		for (const p of problems) detail(p)
	}

	const pins = gate.checkPins(gateDir)
	record(0, pins.label, pins.summary, pins.problems)

	const copy = path.join(work, 'package')
	fs.cpSync(pkg, copy, {
		recursive: true,
		filter: (src) => !/(^|\/)(node_modules|dist)(\/|$)/.test(path.relative(pkg, src).split(path.sep).join('/')),
	})
	for (const r of gate.runAll(copy, { tsFrom: pkg }).filter((x) => x.id >= 1)) record(r.id, r.label, r.summary, r.problems)

	const ncRows = []
	for (const sc of SCENARIOS) {
		const dir = path.join(work, `nc-${sc.id}`)
		fs.cpSync(copy, dir, { recursive: true })
		let caught = false
		let evidence = ''
		try {
			sc.plant(dir)
			const problems = gate.runAll(dir, { tsFrom: sc.tsFrom ? sc.tsFrom(dir) : pkg }).flatMap((r) => r.problems)
			caught = sc.expect(problems.join('\n'))
			evidence = problems.find((p) => sc.expect(p)) || ''
		} catch (e) {
			evidence = `plant or run failed: ${e.message}`
		}
		ncRows.push({ sc, caught, evidence })
		say(`${sc.id} ${sc.text}: ${caught ? 'caught' : 'MISSED'} ${caught ? 'PASS' : 'FAIL'}`)
		if (evidence) detail(`evidence ${sc.id}: ${evidence}`)
	}
	const missed = ncRows.filter((r) => !r.caught).map((r) => `${r.sc.id} MISSED`)
	record(4, 'negative controls', `${ncRows.length - missed.length} of ${SCENARIOS.length} planted defects caught`, missed)

	const pass = results.length === 5 && results.every(Boolean)
	say(`RESULT: ${pass ? 'PASS' : 'FAIL'}`)
	process.exitCode = pass ? 0 : 1
}

module.exports = { SCENARIOS }

if (require.main === module) main(process.argv.slice(2))
