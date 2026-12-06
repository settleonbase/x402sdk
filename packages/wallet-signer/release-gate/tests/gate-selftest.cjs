#!/usr/bin/env node
'use strict'
// Self-test for the wallet-signer release gate (r2.7 G1). No arguments; the working directory does not matter.
// Assertions:
//   1. Positive: a clean fixture package passes the frozen check (rc 0, last line RESULT: PASS).
//   2. Negative controls NC1-NC10: each defect planted into a fixture copy fails the check (rc 1), and the
//      detector output names the planted defect.
//   3. Usage: no arguments, --work inside the export, and a non-empty --work are rejected (rc 2).
//   4. Stripper: nested and unclosed markers throw; pure deletion keeps every other line verbatim.
//   5. TypeScript closure cross-check on the fixture, asserted only when typescript resolves from it.
// Information only (not asserted): the frozen check and the gate run on this package as it stands in the working tree.
// Fixtures live in an OS temporary directory and are removed before exit. The last line is always RESULT.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')

const GATE_DIR = path.resolve(__dirname, '..')
const PKG = path.resolve(GATE_DIR, '..')
const ROOT = path.resolve(PKG, '..', '..')
const { SCENARIOS } = require(path.join(GATE_DIR, 'frozen-source-check.cjs'))
const gate = require(path.join(GATE_DIR, 'gate.cjs'))
const { stripMarked } = require(path.join(GATE_DIR, 'strip-marked.cjs'))

const realRegistry = JSON.parse(fs.readFileSync(path.join(GATE_DIR, 'exclusion-list.json'), 'utf8'))
const MARKERS = realRegistry.markers
const json = (value) => `${JSON.stringify(value, null, 2)}\n`
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const COMPILER = {
	target: 'ES2022',
	module: 'commonjs',
	moduleResolution: 'node',
	rootDir: '.',
	outDir: 'dist',
	strict: true,
	esModuleInterop: true,
	skipLibCheck: true,
	resolveJsonModule: true,
	lib: ['ES2022'],
	types: ['node'],
}
const FIXTURE_FILES = {
	'src/lib.ts': 'export function ready(configPath: string, digest: string): string {\n\treturn configPath + \':\' + digest\n}\n',
	'src/main.ts': [
		"import { ready } from './lib'",
		"import { createHash } from 'node:crypto'",
		"import { getAddress } from 'ethers'",
		'',
		'function main(): void {',
		'\t// @qa-begin',
		"\tconst qaInit = 'allowUnsafeTestInit'",
		'\t// @qa-end',
		"\tconst configPath = process.env.WALLET_SIGNER_CONFIG ?? '/etc/wallet-signer/config.json'",
		"\tconst digest = createHash('sha256').update(getAddress('0x' + '11'.repeat(20))).digest('hex')",
		'\tready(configPath, digest)',
		'}',
		'main()',
		'',
	].join('\n'),
	'test/unit.test.ts': 'export {}\n',
	'tsconfig.json': json({ compilerOptions: COMPILER, include: ['src/**/*.ts', 'test/**/*.ts'] }),
	'tsconfig.release.json': json({ compilerOptions: COMPILER, include: ['src/**/*.ts'] }),
	'package.json': json({
		name: 'fixture-wallet-signer',
		version: '0.0.0',
		private: true,
		scripts: {
			build: 'tsc -p tsconfig.json',
			'build:release': 'tsc -p tsconfig.release.json',
			'gate:frozen': 'node release-gate/gate.cjs .',
		},
		dependencies: { ethers: '6.17.0' },
		devDependencies: { '@types/node': '^24.9.2', typescript: '5.8.3' },
	}),
	'package-lock.json': json({
		name: 'fixture-wallet-signer',
		lockfileVersion: 3,
		requires: true,
		packages: {
			'': { name: 'fixture-wallet-signer' },
			'node_modules/ethers': {
				version: '6.17.0',
				resolved: 'https://registry.npmjs.org/ethers/-/ethers-6.17.0.tgz',
				integrity: 'sha512-fixture',
			},
		},
	}),
	'deploy/wallet-signer.service':
		'[Service]\nExecStart=/usr/bin/node /opt/wallet-signer/dist/src/main.js --config /etc/wallet-signer/config.json\n',
	'deploy/config.example.json': json({ scryptN: 262144 }),
}

// Writes a clean fixture export (root/packages/wallet-signer) with the gate files copied from this package.
function writeFixture(root) {
	const pkg = path.join(root, 'packages', 'wallet-signer')
	const put = (rel, text) => {
		const file = path.join(pkg, rel)
		fs.mkdirSync(path.dirname(file), { recursive: true })
		fs.writeFileSync(file, text)
	}
	for (const [rel, text] of Object.entries(FIXTURE_FILES)) put(rel, text)
	for (const f of ['strip-marked.cjs', 'gate.cjs', 'frozen-source-check.cjs', 'tests/gate-selftest.cjs']) {
		put(`release-gate/${f}`, fs.readFileSync(path.join(GATE_DIR, f), 'utf8'))
	}
	put(
		'release-gate/exclusion-list.json',
		json({
			...realRegistry,
			closure: ['lib.ts', 'main.ts'],
			srcNonCompiled: [],
			srcNonCompiledNote: 'fixture',
			productionAnchors: [{ file: 'main.ts', text: 'function main(): void {' }],
			waivers: [],
		}),
	)
	const pins = gate.walk(path.join(pkg, 'release-gate')).map((f) => `${sha256(path.join(pkg, 'release-gate', f))}  ${f}`)
	put('release-gate/GATE.expected.sha256', `${pins.join('\n')}\n`)
	if (fs.existsSync(path.join(PKG, 'node_modules'))) fs.symlinkSync(path.join(PKG, 'node_modules'), path.join(pkg, 'node_modules'), 'dir')
	return root
}

const checkerPath = (root) => path.join(root, 'packages', 'wallet-signer', 'release-gate', 'frozen-source-check.cjs')
const outputOf = (r) => `${r.stdout || ''}${r.stderr || ''}`
const lastLine = (out) => out.trimEnd().split('\n').pop()
// Detector findings only: drops the per-control lines and evidence lines, which repeat planted text by design.
const findings = (out) =>
	out
		.split('\n')
		.filter((l) => !/^\[frozen-source-check\] NC\d/.test(l) && !/^ {4}- evidence /.test(l))
		.join('\n')
const runChecker = (root, work) => spawnSync(process.execPath, [checkerPath(root), root, '--work', work], { encoding: 'utf8', timeout: 600000 })

let passed = 0
const failures = []
const check = (name, ok, why = '') => {
	if (ok) passed += 1
	else failures.push(name)
	process.stdout.write(`[selftest] ${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` :: ${why}`}\n`)
}

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-signer-gate-selftest-'))
try {
	const clean = writeFixture(path.join(base, 'fixture-clean'))

	const pos = runChecker(clean, path.join(base, 'work-clean'))
	check(
		'positive: clean fixture passes, rc 0, last line RESULT: PASS',
		pos.status === 0 && lastLine(outputOf(pos)) === '[frozen-source-check] RESULT: PASS',
		`rc=${pos.status} last=${lastLine(outputOf(pos))}`,
	)

	for (const sc of SCENARIOS) {
		const root = path.join(base, `fixture-${sc.id}`)
		fs.cpSync(clean, root, { recursive: true })
		sc.plant(path.join(root, 'packages', 'wallet-signer'))
		const r = runChecker(root, path.join(base, `work-${sc.id}`))
		const out = outputOf(r)
		const reported = sc.expect(findings(out))
		check(
			`${sc.id} ${sc.text}`,
			r.status === 1 && lastLine(out) === '[frozen-source-check] RESULT: FAIL' && reported,
			`rc=${r.status} reported=${reported} last=${lastLine(out)}`,
		)
	}

	const script = checkerPath(clean)
	const none = spawnSync(process.execPath, [script], { encoding: 'utf8' })
	check('usage: no arguments rejected, rc 2', none.status === 2, `rc=${none.status}`)
	const inside = spawnSync(process.execPath, [script, clean, '--work', path.join(clean, 'inside-export')], { encoding: 'utf8' })
	check('usage: --work inside the export rejected, rc 2', inside.status === 2, `rc=${inside.status}`)
	const nonEmpty = path.join(base, 'work-nonempty')
	fs.mkdirSync(nonEmpty)
	fs.writeFileSync(path.join(nonEmpty, 'leftover.txt'), 'x\n')
	const ne = runChecker(clean, nonEmpty)
	check('usage: non-empty --work rejected, rc 2', ne.status === 2, `rc=${ne.status}`)

	const strip = (text) => {
		try {
			return { ok: true, text: stripMarked(text, MARKERS).text }
		} catch (e) {
			return { ok: false, msg: e.message }
		}
	}
	const nested = strip('// @qa-begin\n// @qa-begin\n// @qa-end\n')
	check('strip: nested begin rejected', !nested.ok && /nested/.test(nested.msg), JSON.stringify(nested))
	const unclosed = strip('a\n// @qa-begin\nb\n')
	check('strip: unclosed begin rejected', !unclosed.ok && /never closed/.test(unclosed.msg), JSON.stringify(unclosed))
	const pure = strip('x\n// @qa-begin\nsecret\n// @qa-end\ny\n')
	check('strip: pure deletion keeps other lines verbatim', pure.ok && pure.text === 'x\ny\n', JSON.stringify(pure))

	const fixturePkg = path.join(clean, 'packages', 'wallet-signer')
	const cover = gate.checkCoverage(gate.loadContext(fixturePkg), { tsFrom: fixturePkg })
	check(
		'TypeScript closure cross-check is mandatory: typescript resolves from the fixture and the closure agrees with the registry',
		cover.summary.includes('cross-check ran') && cover.problems.length === 0,
		cover.problems.join('; ') || cover.summary,
	)
	const noTs = fs.mkdtempSync(path.join(base, 'no-typescript-'))
	const negTs = gate.checkCoverage(gate.loadContext(fixturePkg), { tsFrom: noTs })
	check(
		'negative control: typescript unresolvable from a directory without it makes check 1 FAIL, not skipped',
		negTs.problems.some((p) => p.includes('TypeScript closure cross-check cannot run')) && negTs.summary.includes('cannot run'),
		negTs.summary,
	)

	process.stdout.write('[selftest] INFO working-tree package, frozen check (not asserted):\n')
	const probe = runChecker(ROOT, path.join(base, 'work-probe'))
	for (const line of outputOf(probe).split('\n').filter(Boolean)) process.stdout.write(`[probe] ${line}\n`)
	process.stdout.write('[selftest] INFO working-tree package, gate on the live tree (not asserted):\n')
	gate.printResults(gate.runAll(PKG), '[probe-gate]')
} finally {
	fs.rmSync(base, { recursive: true, force: true })
}

const total = passed + failures.length
process.stdout.write(`[selftest] ${passed} of ${total} assertion(s) PASS\n`)
process.stdout.write(`[selftest] RESULT: ${failures.length ? 'FAIL' : 'PASS'}\n`)
process.exitCode = failures.length ? 1 : 0
