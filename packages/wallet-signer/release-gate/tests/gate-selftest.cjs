#!/usr/bin/env node
'use strict'
// Self-test for the wallet-signer release gate. No arguments; the working directory does not matter.
// Assertions:
//   1. Positive: a clean fixture package passes the frozen check (rc 0, last line RESULT: PASS).
//   2. Negative controls: each defect planted into a fixture copy fails the check (rc 1), and the detector output
//      names the planted defect.
//   3. Usage: no arguments, --work inside the export, and a non-empty --work are rejected (rc 2).
//   4. Stripper: nested and unclosed markers throw; pure deletion keeps every other line verbatim.
//   5. TypeScript closure cross-check on the fixture, asserted only when typescript resolves from it. A typescript found
//      outside the package's node_modules, and an unresolvable one, both FAIL.
//   6. checkNoWebSocket: source-scan exemptions bound to paths, and the --dist product scan with its positive and
//      planted negative controls (typescript must resolve from the fixture; never skipped).
//   7. Formal product: package.json generation and shape, product tree check, strip diff between the two compiles,
//      pins for the build script and the checker.
//   8. Formal build with a linked node_modules: a typescript that differs from package-lock.json is refused before any
//      compile (negative control); the locked version passes that comparison (positive control).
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
			'node_modules/typescript': {
					version: '5.8.3',
					resolved: 'https://registry.npmjs.org/typescript/-/typescript-5.8.3.tgz',
					integrity: 'sha512-fixture',
				},
				'node_modules/@types/node': {
					version: '24.9.2',
					resolved: 'https://registry.npmjs.org/@types/node/-/node-24.9.2.tgz',
					integrity: 'sha512-fixture',
				},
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
	for (const rel of ['release/build-release.sh', 'release/RELEASE-NOTES.txt', 'scripts/checkNoWebSocket.mjs']) {
		put(rel, fs.readFileSync(path.join(PKG, rel), 'utf8'))
	}
	const mainSha = crypto.createHash('sha256').update(FIXTURE_FILES['src/main.ts']).digest('hex')
	put(
		'release-gate/exclusion-list.json',
		json({
			...realRegistry,
			closure: ['lib.ts', 'main.ts'],
			srcNonCompiled: [],
			srcNonCompiledNote: 'fixture',
			productionAnchors: [{ file: 'main.ts', text: 'function main(): void {' }],
			markerSegments: [{ file: 'main.ts', spans: 1, removedLines: 3, sha256: mainSha, reason: 'fixture marker span' }],
			waivers: [],
		}),
	)
	const pins = gate.PINNED.map((name) => `${sha256(path.join(pkg, name))}  ${name}`)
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

	// Formal build with a linked node_modules: its typescript and @types/node must equal package-lock.json, or the build
		// is refused before any compile. The fixture lock pins typescript 5.8.3. A tree with 5.9.9 must fail naming both
		// versions before the frozen-source gate runs. The same tree with the locked version passes the comparison and stops
		// at the next step, which cannot run in the fixture (its typescript has no compiler), so the failure names that step.
		const nmBuild = (label, tsVersion) => {
			const nm = path.join(base, `nm-${label}`)
			for (const [spec, version] of [['typescript', tsVersion], ['@types/node', '24.9.2']]) {
				fs.mkdirSync(path.join(nm, spec), { recursive: true })
				fs.writeFileSync(path.join(nm, spec, 'package.json'), json({ name: spec, version }))
			}
			return spawnSync('bash', ['release/build-release.sh'], {
				cwd: fixturePkg,
				encoding: 'utf8',
				timeout: 600000,
				env: { ...process.env, OUT: path.join(base, `out-${label}`), NM: nm, SOURCE_COMMIT: '0'.repeat(40) },
			})
		}
		const nmBad = nmBuild('ts-mismatch', '5.9.9')
		const nmBadOut = outputOf(nmBad)
		check(
			'negative control: a linked node_modules whose typescript differs from package-lock.json fails the formal build before any compile',
			nmBad.status === 1 && nmBadOut.includes('NM typescript 5.9.9 differs from package-lock.json 5.8.3') && !nmBadOut.includes('step 1:'),
			`rc=${nmBad.status} out=${nmBadOut.slice(-300)}`,
		)
		const nmOk = nmBuild('ts-match', '5.8.3')
		const nmOkOut = outputOf(nmOk)
		check(
			'positive control: the same linked node_modules with the locked typescript passes the version comparison',
			!nmOkOut.includes('differs from package-lock.json') && nmOkOut.includes('BUILD FAIL: tsc is not runnable'),
			`rc=${nmOk.status} out=${nmOkOut.slice(-300)}`,
		)

		// 6. checkNoWebSocket: the source scan with path-bound exemptions, and the --dist product scan.
	// Each fixture reproduces the repository layout the checker reads; typescript must resolve from the fixture.
	const WS_FILES = {
		'src/main.ts': "import './noWebSocket'\nexport {}\n",
		'src/wsctl.ts': "import './noWebSocket'\nexport {}\n",
		'src/noWebSocket.ts': fs.readFileSync(path.join(PKG, 'src', 'noWebSocket.ts'), 'utf8'),
		'p0/p0Plan.ts': "import '../src/noWebSocket'\nexport {}\n",
		'dist/src/main.js': "require('./noWebSocket')\n",
		'dist/src/wsctl.js': "require('./noWebSocket')\n",
		'dist/src/noWebSocket.js': "'use strict'\n",
		'dist/p0/p0Plan.js': "require('../src/noWebSocket')\n",
		'deploy/wallet-signer.service': '[Service]\nExecStart=/usr/bin/node --require /opt/ws/dist/src/noWebSocket.js /opt/ws/dist/src/main.js\n',
		'deploy/lab-mining-pool/wallet-signer-lab.service': '[Service]\nExecStart=/usr/bin/node --require /opt/ws/dist/src/noWebSocket.js /opt/ws/dist/src/main.js\n',
	}
	const writeTree = (root, files) => {
		for (const [rel, text] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
			fs.writeFileSync(path.join(root, rel), text)
		}
	}
	const wsFixture = (name, extra) => {
		const pkg = path.join(base, name, 'packages', 'wallet-signer')
		writeTree(pkg, { ...WS_FILES, ...extra })
		fs.mkdirSync(path.join(pkg, 'scripts'), { recursive: true })
		fs.copyFileSync(path.join(PKG, 'scripts', 'checkNoWebSocket.mjs'), path.join(pkg, 'scripts', 'checkNoWebSocket.mjs'))
		if (fs.existsSync(path.join(PKG, 'node_modules'))) fs.symlinkSync(path.join(PKG, 'node_modules'), path.join(pkg, 'node_modules'), 'dir')
		return path.join(pkg, 'scripts', 'checkNoWebSocket.mjs')
	}
	const runNows = (script, args = []) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 300000 })
	const nowsOut = (r) => `${r.stdout || ''}${r.stderr || ''}`
	const coveredOf = (r) => nowsOut(r).split('\n').find((l) => l.startsWith('covered=')) || ''
	const wsBase = wsFixture('ws-base', {})
	const nowsBase = runNows(wsBase)
	check('checkNoWebSocket source scan: clean fixture layout passes, rc 0', nowsBase.status === 0, `rc=${nowsBase.status} ${nowsOut(nowsBase).slice(-400)}`)
	const nowsSrc = runNows(wsFixture('ws-src-probe', { 'src/noWebSocketProbe.mjs': "export const ws = new WebSocket('ws://127.0.0.1:9')\n" }))
	check(
		'checkNoWebSocket negative (b): a probe-named file under src/ is scanned and reported, rc 1 (exemption is by path)',
		nowsSrc.status === 1 && nowsOut(nowsSrc).includes('packages/wallet-signer/src/noWebSocketProbe.mjs:'),
		`rc=${nowsSrc.status}`,
	)
	const nowsAcc = runNows(wsFixture('ws-acc-probe', { 'test/acceptance/noWebSocketProbe.mjs': "export const ws = new WebSocket('ws://127.0.0.1:9')\n" }))
	check('checkNoWebSocket: the same probe under test/acceptance/ stays exempt, rc 0', nowsAcc.status === 0, `rc=${nowsAcc.status}`)
	const nowsSub = runNows(wsFixture('ws-sub-name', { 'src/sub/noWebSocket.ts': "export const ws = new WebSocket('ws://127.0.0.1:9')\n" }))
	check(
		'checkNoWebSocket path-bound guard: a guard-named file outside the guard path is scanned, rc 1',
		nowsSub.status === 1 && nowsOut(nowsSub).includes('packages/wallet-signer/src/sub/noWebSocket.ts:'),
		`rc=${nowsSub.status}`,
	)
	const nowsProbeSrc = runNows(wsFixture('ws-probe-src', { 'src/.noWebSocket.probe-compile.cjs': "const ws = new WebSocket('ws://127.0.0.1:9')\n" }))
	check('checkNoWebSocket path-bound probe artifact: beside the source guard it stays exempt, rc 0', nowsProbeSrc.status === 0, `rc=${nowsProbeSrc.status}`)
	const nowsProbeElse = runNows(wsFixture('ws-probe-else', { 'src/sub/.noWebSocket.probe-compile.cjs': "const ws = new WebSocket('ws://127.0.0.1:9')\n" }))
	check(
		'checkNoWebSocket path-bound probe artifact: the same name in another directory is scanned, rc 1',
		nowsProbeElse.status === 1 && nowsOut(nowsProbeElse).includes('src/sub/.noWebSocket.probe-compile.cjs:'),
		`rc=${nowsProbeElse.status}`,
	)
	const prodFiles = {
		'dist/src/main.js': WS_FILES['dist/src/main.js'],
		'dist/src/wsctl.js': WS_FILES['dist/src/wsctl.js'],
		'dist/src/noWebSocket.js': WS_FILES['dist/src/noWebSocket.js'],
	}
	const prodOk = path.join(base, 'ws-prod-ok')
	writeTree(prodOk, prodFiles)
	const nowsDistOk = runNows(wsBase, ['--dist', prodOk])
	check('checkNoWebSocket --dist: a formal product without dist/p0 passes, rc 0', nowsDistOk.status === 0, `rc=${nowsDistOk.status} ${nowsOut(nowsDistOk).slice(-400)}`)
	const prodPlant = path.join(base, 'ws-prod-plant')
	writeTree(prodPlant, { ...prodFiles, 'dist/src/extra.js': "const ws = new WebSocket('wss://127.0.0.1:9')\n" })
	const nowsDistPlant = runNows(wsBase, ['--dist', prodPlant])
	check(
		'checkNoWebSocket --dist negative (a): a WebSocket use planted in the product is reported, rc 1',
		nowsDistPlant.status === 1 && nowsOut(nowsDistPlant).includes('dist/src/extra.js:'),
		`rc=${nowsDistPlant.status}`,
	)
	const prodP0 = path.join(base, 'ws-prod-p0')
	writeTree(prodP0, { ...prodFiles, 'dist/p0/noWebSocket.js': "const ws = new WebSocket('wss://127.0.0.1:9')\n" })
	const nowsDistP0 = runNows(wsBase, ['--dist', prodP0])
	check(
		'checkNoWebSocket --dist: only dist/src/noWebSocket.js is exempt; the same name under dist/p0 is scanned, rc 1',
		nowsDistP0.status === 1 && nowsOut(nowsDistP0).includes('dist/p0/noWebSocket.js:'),
		`rc=${nowsDistP0.status}`,
	)
	const prodMap = path.join(base, 'ws-prod-map')
	writeTree(prodMap, { ...prodFiles, 'dist/src/main.js.map': '{}\n' })
	const nowsDistMap = runNows(wsBase, ['--dist', prodMap])
	check(
		'checkNoWebSocket --dist: a source-map file is refused, rc 1',
		nowsDistMap.status === 1 && nowsOut(nowsDistMap).includes('not allowed in the formal product'),
		`rc=${nowsDistMap.status}`,
	)
	const prodDts = path.join(base, 'ws-prod-dts')
	writeTree(prodDts, { ...prodFiles, 'dist/src/types.d.ts': 'export {}\n' })
	const nowsDistDts = runNows(wsBase, ['--dist', prodDts])
	check(
		'checkNoWebSocket --dist: a declaration file is refused, rc 1',
		nowsDistDts.status === 1 && nowsOut(nowsDistDts).includes('not allowed in the formal product'),
		`rc=${nowsDistDts.status}`,
	)
	const prodNm = path.join(base, 'ws-prod-nm')
	writeTree(prodNm, { ...prodFiles, 'dist/node_modules/left/index.js': 'module.exports = 1\n' })
	const nowsDistNm = runNows(wsBase, ['--dist', prodNm])
	check(
		'checkNoWebSocket --dist: a node_modules entry is refused, rc 1',
		nowsDistNm.status === 1 && nowsOut(nowsDistNm).includes('not allowed in the formal product'),
		`rc=${nowsDistNm.status}`,
	)
	const nowsUsage = runNows(wsBase, ['--dist'])
	check('checkNoWebSocket --dist without a path is rejected, rc 2', nowsUsage.status === 2, `rc=${nowsUsage.status}`)
	check(
		'checkNoWebSocket covered line: the source mode lists p0Plan, the formal dist mode does not',
		coveredOf(nowsBase).includes('p0Plan') && coveredOf(nowsDistOk).startsWith('covered=') && !coveredOf(nowsDistOk).includes('p0Plan'),
		`${coveredOf(nowsBase)} | ${coveredOf(nowsDistOk)}`,
	)

	// 7. Formal product: package.json generation and shape, product tree check, strip diff, pins, TypeScript containment.
	const GATE_CLI = path.join(GATE_DIR, 'gate.cjs')
	const cliRun = (args) => spawnSync(process.execPath, [GATE_CLI, ...args], { encoding: 'utf8', timeout: 300000 })
	const srcPkgJson = JSON.parse(fs.readFileSync(path.join(fixturePkg, 'package.json'), 'utf8'))
	const drafted = {
		name: 'x',
		version: '1.0.0',
		main: 'dist/src/main.js',
		bin: { wsctl: 'dist/src/wsctl.js' },
		engines: { node: '>=22.14' },
		scripts: { 'test:unit': 'node --test', postinstall: 'node x' },
		dependencies: { z: '1.0.0', a: '2.0.0' },
		devDependencies: { typescript: '5.8.3' },
		description: 'dropped',
	}
	const productText = gate.productPackageJson(drafted)
	const productObj = JSON.parse(productText)
	check(
		'product package.json: only the formal fields in fixed order, no scripts, sorted maps, LF end',
		Object.keys(productObj).join(',') === 'name,version,main,bin,engines,dependencies,devDependencies' &&
			!('scripts' in productObj) &&
			Object.keys(productObj.dependencies).join(',') === 'a,z' &&
			productText.endsWith('\n') &&
			!productText.includes('\r'),
		productText,
	)
	check('product package.json: generation is deterministic', gate.productPackageJson(drafted) === productText, 'two runs differ')
	check(
		'product package.json: the fixture source package passes the shape check',
		gate.checkProductManifest(JSON.parse(gate.productPackageJson(srcPkgJson))).length === 0,
		gate.checkProductManifest(JSON.parse(gate.productPackageJson(srcPkgJson))).join('; '),
	)
	check(
		'product package.json: a scripts block, a test entry or a lifecycle hook is refused',
		gate.checkProductManifest({ name: 'x', version: '1.0.0', scripts: { postinstall: 'node x' } }).length > 0 &&
			gate.checkProductManifest({ name: 'x', version: '1.0.0', 'test:unit': 'node --test' }).length > 0 &&
			gate.checkProductManifest({ name: 'x', version: '1.0.0', dependencies: {}, devDependencies: {}, postinstall: 'node x' }).length > 0,
		'a refused shape was accepted',
	)
	const productFiles = {
		'package.json': gate.productPackageJson(srcPkgJson),
		'package-lock.json': fs.readFileSync(path.join(fixturePkg, 'package-lock.json'), 'utf8'),
		'dist/src/main.js': "'use strict'\n",
	}
	const productOk = path.join(base, 'product-ok')
	writeTree(productOk, productFiles)
	check('CLI --check-product: a clean product tree passes, rc 0', cliRun(['--check-product', productOk]).status === 0, 'rc not 0')
	const productScripts = path.join(base, 'product-scripts')
	writeTree(productScripts, { ...productFiles, 'package.json': json({ ...srcPkgJson, scripts: { postinstall: 'node x' } }) })
	check('CLI --check-product: a product package.json carrying scripts is refused, rc 1', cliRun(['--check-product', productScripts]).status === 1, 'rc not 1')
	const productExtra = path.join(base, 'product-extra')
	writeTree(productExtra, { ...productFiles, 'node_modules/left/index.js': 'module.exports = 1\n' })
	check('CLI --check-product: an unexpected file (node_modules) is refused, rc 1', cliRun(['--check-product', productExtra]).status === 1, 'rc not 1')
	const emitted = cliRun(['--emit-product-package-json', fixturePkg])
	check(
		'CLI --emit-product-package-json: prints the generated product package.json, rc 0',
		emitted.status === 0 && emitted.stdout === gate.productPackageJson(srcPkgJson),
		`rc=${emitted.status}`,
	)

	const plainDir = path.join(base, 'strip-plain')
	const strippedDir = path.join(base, 'strip-stripped')
	writeTree(plainDir, { 'main.js': 'a\nb\n', 'lib.js': 'x\n' })
	writeTree(strippedDir, { 'main.js': 'a\n', 'lib.js': 'x\n' })
	check(
		'strip diff: a difference only in a registered marker file passes, rc 0',
		cliRun(['--check-strip-diff', fixturePkg, plainDir, strippedDir]).status === 0,
		'rc not 0',
	)
	const plainBad = path.join(base, 'strip-plain-bad')
	const strippedBad = path.join(base, 'strip-stripped-bad')
	writeTree(plainBad, { 'main.js': 'a\nb\n', 'lib.js': 'x\n' })
	writeTree(strippedBad, { 'main.js': 'a\n', 'lib.js': 'z\n' })
	check(
		'strip diff: a difference in an unregistered file is refused, rc 1',
		cliRun(['--check-strip-diff', fixturePkg, plainBad, strippedBad]).status === 1,
		'rc not 1',
	)

	check(
		'pins: the formal build script and the no-websocket checker are pinned by package-root path',
		gate.PINNED.includes('release/build-release.sh') && gate.PINNED.includes('scripts/checkNoWebSocket.mjs'),
		gate.PINNED.join(', '),
	)
	const cleanPins = gate.checkPins(fixturePkg)
	check('pins: the clean fixture matches its pins', cleanPins.problems.length === 0, cleanPins.problems.join('; '))
	const pinScript = path.join(base, 'pin-script')
	fs.cpSync(clean, pinScript, { recursive: true })
	fs.appendFileSync(path.join(pinScript, 'packages', 'wallet-signer', 'scripts', 'checkNoWebSocket.mjs'), '\n')
	check(
		'pins: a changed no-websocket checker is a pin mismatch',
		gate.checkPins(path.join(pinScript, 'packages', 'wallet-signer')).problems.some((p) => p.includes('pin mismatch: scripts/checkNoWebSocket.mjs')),
		'no pin mismatch reported',
	)
	const pinBuild = path.join(base, 'pin-build')
	fs.cpSync(clean, pinBuild, { recursive: true })
	fs.appendFileSync(path.join(pinBuild, 'packages', 'wallet-signer', 'release', 'build-release.sh'), '\n')
	check(
		'pins: a changed formal build script is a pin mismatch',
		gate.checkPins(path.join(pinBuild, 'packages', 'wallet-signer')).problems.some((p) => p.includes('pin mismatch: release/build-release.sh')),
		'no pin mismatch reported',
	)

	const ancBase = path.join(base, 'ts-ancestor')
	fs.mkdirSync(path.join(ancBase, 'node_modules'), { recursive: true })
	fs.symlinkSync(fs.realpathSync(path.join(PKG, 'node_modules', 'typescript')), path.join(ancBase, 'node_modules', 'typescript'), 'dir')
	const ancChild = path.join(ancBase, 'child')
	fs.mkdirSync(ancChild, { recursive: true })
	const ancCov = gate.checkCoverage(gate.loadContext(fixturePkg), { tsFrom: ancChild })
	check(
		'TypeScript found in an ancestor directory is refused: check 1 FAILs (cannot run, outside node_modules)',
		ancCov.problems.some((p) => p.includes('cannot run') && p.includes('outside')),
		ancCov.summary,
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
