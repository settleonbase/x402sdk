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
const checker = require(path.join(PKG, 'frozen-qa-check.cjs'))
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
			'build:release': "echo 'build:release retired: the formal build is release/build-release.sh' >&2 && exit 1",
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
			'': {
				name: 'fixture-wallet-signer',
				dependencies: { ethers: '6.17.0' },
				devDependencies: { '@types/node': '^24.9.2', typescript: '5.8.3' },
			},
			'node_modules/typescript': {
					version: '5.8.3',
					resolved: 'https://registry.npmjs.org/typescript/-/typescript-5.8.3.tgz',
					integrity: `sha512-${'A'.repeat(86)}==`,
				},
				'node_modules/@types/node': {
					version: '24.9.2',
					resolved: 'https://registry.npmjs.org/@types/node/-/node-24.9.2.tgz',
					integrity: `sha512-${'A'.repeat(86)}==`,
				},
				'node_modules/ethers': {
				version: '6.17.0',
				resolved: 'https://registry.npmjs.org/ethers/-/ethers-6.17.0.tgz',
				integrity: `sha512-${'A'.repeat(86)}==`,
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
	put('package.json', fs.readFileSync(path.join(PKG, 'package.json'), 'utf8'))
	put('package-lock.json', fs.readFileSync(path.join(PKG, 'package-lock.json'), 'utf8'))
	put('frozen-qa-check.cjs', fs.readFileSync(path.join(PKG, 'frozen-qa-check.cjs'), 'utf8'))
	for (const f of ['strip-marked.cjs', 'gate.cjs', 'count-diag.cjs', 'frozen-source-check.cjs', 'tests/gate-selftest.cjs', 'tests/frozen-qa-check-selftest.cjs']) {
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
	const fixturePins = [...gate.PINNED, 'release-gate/tests/frozen-qa-check-selftest.cjs']
	const pins = fixturePins.map((name) => `${sha256(path.join(pkg, name))}  ${name}`)
	put('release-gate/GATE.expected.sha256', `${pins.join('\n')}\n`)
	const testNodeModules = process.env.WALLET_SIGNER_QA_TOOLCHAIN
		? path.join(path.resolve(process.env.WALLET_SIGNER_QA_TOOLCHAIN), 'node_modules')
		: path.join(PKG, 'node_modules')
	if (fs.existsSync(testNodeModules)) fs.symlinkSync(testNodeModules, path.join(pkg, 'node_modules'), 'dir')
	return root
}

const checkerPath = (root) => path.join(root, 'packages', 'wallet-signer', 'release-gate', 'frozen-source-check.cjs')
const outputOf = (r) => `${r.stdout || ''}${r.stderr || ''}`
const lastLine = (out) => out.trimEnd().split('\n').pop()
// Detector findings only: drops the per-control lines and evidence lines, which repeat planted text by design.
// Each detail line of the planted root's own checks is tagged with the id of the check header it follows, in the same
// check=<id> form the checker's control phase uses. The control-phase lines are dropped: they are not detection of the root.
const findings = (out) => {
	let checkId = 'none'
	const rows = []
	for (const line of out.split('\n')) {
		const header = /^\[frozen-source-check\] (\d+) /.exec(line)
		if (header) checkId = header[1]
		if (/^\[frozen-source-check\] NC\d/.test(line) || /^ {4}- (evidence|target diagnostic) /.test(line)) continue
		rows.push(/^ {4}- /.test(line) ? `check=${checkId} ${line.slice(6)}` : line)
	}
	return rows.join('\n')
}
const runChecker = (root, work) => spawnSync(process.execPath, [checkerPath(root), root, '--work', work], { encoding: 'utf8', timeout: 600000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] })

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
	const cleanPackage = path.join(clean, 'packages', 'wallet-signer')
	check('pre-install lock source check accepts a complete lock', gate.checkInstallSources(cleanPackage).length === 0, gate.checkInstallSources(cleanPackage).join('; '))
	const badResolvedPackage = path.join(base, 'lock-preflight-bad-resolved')
	fs.mkdirSync(badResolvedPackage)
	for (const name of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(cleanPackage, name), path.join(badResolvedPackage, name))
	const badResolvedLock = JSON.parse(fs.readFileSync(path.join(badResolvedPackage, 'package-lock.json'), 'utf8'))
	badResolvedLock.packages['node_modules/ethers'].resolved = 'https://registry.npmjs.org.attacker.invalid/ethers.tgz'
	fs.writeFileSync(path.join(badResolvedPackage, 'package-lock.json'), json(badResolvedLock))
	const badResolvedProblems = gate.checkInstallSources(badResolvedPackage)
	check('pre-install lock source check rejects a lookalike registry host', badResolvedProblems.includes('package-lock.json node_modules/ethers resolves outside the npm registry'), badResolvedProblems.join('; '))
	const badIntegrityPackage = path.join(base, 'lock-preflight-bad-integrity')
	fs.mkdirSync(badIntegrityPackage)
	for (const name of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(cleanPackage, name), path.join(badIntegrityPackage, name))
	const badIntegrityLock = JSON.parse(fs.readFileSync(path.join(badIntegrityPackage, 'package-lock.json'), 'utf8'))
	delete badIntegrityLock.packages['node_modules/ethers'].integrity
	fs.writeFileSync(path.join(badIntegrityPackage, 'package-lock.json'), json(badIntegrityLock))
	const badIntegrityProblems = gate.checkInstallSources(badIntegrityPackage)
	check('pre-install lock source check rejects missing integrity', badIntegrityProblems.includes('package-lock.json node_modules/ethers has no valid integrity hash'), badIntegrityProblems.join('; '))
	const testToolchain = process.env.WALLET_SIGNER_QA_TOOLCHAIN ? path.resolve(process.env.WALLET_SIGNER_QA_TOOLCHAIN) : cleanPackage
	const cleanGraph = gate.checkCoverage(gate.loadContext(cleanPackage), { tsFrom: testToolchain })
	check('formal compiler graph uses stripped physical stage and actual emit plan', cleanGraph.problems.length === 0 && cleanGraph.summary.includes('emitted file(s)'), cleanGraph.problems.join('; ') || cleanGraph.summary)
	const lineMapPackage = path.join(base, 'compiler-line-map')
	fs.cpSync(cleanPackage, lineMapPackage, { recursive: true })
	fs.appendFileSync(path.join(lineMapPackage, 'src', 'lib.ts'), '\nconst lineMapProbe: number = \'not-a-number\'\n')
	const lineMapResult = gate.checkCoverage(gate.loadContext(lineMapPackage), { tsFrom: testToolchain })
	check('stripped graph diagnostics map back to the original source line', lineMapResult.problems.some((p) => p.includes('src/lib.ts:5:') && p.includes('not assignable')), lineMapResult.problems.filter((p) => p.includes('lineMapProbe') || p.includes('src/lib.ts:')).join('; '))
	const astProbePackage = path.join(base, 'scanner-ast')
	fs.cpSync(cleanPackage, astProbePackage, { recursive: true })
	fs.appendFileSync(path.join(astProbePackage, 'src', 'lib.ts'), "\nconst scannerEnvKey = 'NOT_ALLOWED_' + 'BY_STATIC_FOLDING'\nvoid process.env[scannerEnvKey]\nvoid registerTest('allow' + 'UnsafeTestInit')\n{ const process = { env: { SHADOW: 'x' } }; void process.env.SHADOW }\n")
	const astProbe = gate.checkStripped(gate.loadContext(astProbePackage), { tsFrom: testToolchain })
	check('AST scanner folds call arguments and lexical environment keys without flagging a local process binding', astProbe.problems.some((p) => p.includes('constant-folded excluded QA identifier [allowUnsafeTestInit] src/lib.ts:7')) && astProbe.problems.some((p) => p.includes('process.env read outside whitelist: src/lib.ts:6: NOT_ALLOWED_BY_STATIC_FOLDING')) && !astProbe.problems.some((p) => p.includes('process.env read outside whitelist') && p.includes('SHADOW')), astProbe.problems.filter((p) => p.includes('constant-folded') || p.includes('process.env')).join('; '))
	// 拆写初始化表达式：同一事实只应报送一次（同行、不同列的重复计数会被判为未登记差值）。
	// 不写出完整 token，避免本文件的登记计数变化；token 由两段拼接。
	const splitHits = (pkg) => gate.checkStripped(gate.loadContext(pkg), { tsFrom: testToolchain }).problems.filter((p) => p.startsWith('constant-folded excluded QA identifier [allow' + 'UnsafeTestInit] src/lib.ts:'))
	const splitBase = splitHits(cleanPackage).length
	const splitOnceProbe = path.join(base, 'split-initializer-once')
	fs.cpSync(cleanPackage, splitOnceProbe, { recursive: true })
	fs.appendFileSync(path.join(splitOnceProbe, 'src', 'lib.ts'), "\nconst qaPartA = 'allowUnsafe'; const qaPartB = 'TestInit'; const qaSplit = qaPartA + qaPartB\n")
	const splitOnceHits = splitHits(splitOnceProbe)
	check('split identifier initializer reports exactly one constant-folded hit', splitOnceHits.length - splitBase === 1, `hits=${splitOnceHits.length - splitBase}: ${splitOnceHits.slice(splitBase).join('; ')}`)
	// 两处独立拆写各报一次，合计恰 2：去重不得吞掉真命中。
	const splitTwoProbe = path.join(base, 'split-initializer-twice')
	fs.cpSync(cleanPackage, splitTwoProbe, { recursive: true })
	fs.appendFileSync(path.join(splitTwoProbe, 'src', 'lib.ts'), "\nconst qaPartA = 'allowUnsafe'; const qaPartB = 'TestInit'; const qaSplit = qaPartA + qaPartB\nconst qaPartC = 'allowUnsafe'; const qaPartD = 'TestInit'; const qaSplitTwo = qaPartC + qaPartD\n")
	const splitTwoCount = splitHits(splitTwoProbe).length - splitBase
	check('two independent split initializers report exactly two hits', splitTwoCount === 2, `hits=${splitTwoCount}`)
	for (const rel of ['packages/wallet-signer/src/node_modules/rogue/index.js', 'packages/wallet-signer/dist/stale.js']) {
		const trackedRoot = path.join(base, `tracked-${rel.endsWith('index.js') ? 'node_modules' : 'dist'}`)
		const trackedFile = path.join(trackedRoot, ...rel.split('/'))
		fs.mkdirSync(path.dirname(trackedFile), { recursive: true })
		const bytes = Buffer.from('tracked\n')
		fs.writeFileSync(trackedFile, bytes)
		const expected = new Map([[rel, { mode: '100644', oid: checker.objectBlobOid(bytes) }]])
		let diagnostic = ''
		try { checker.verifyArchiveTree(expected, trackedRoot, { log: false }) } catch (error) { diagnostic = error.message }
		check(`archive rejects tracked ${rel.includes('/node_modules/') ? 'node_modules' : 'dist'}`, diagnostic.includes(`tracked dependency or generated directory is forbidden: ${rel}`), diagnostic)
	}

	const pos = runChecker(clean, path.join(base, 'work-clean'))
	check(
		'positive: clean fixture passes, rc 0, last line RESULT: PASS',
		pos.status === 0 && lastLine(outputOf(pos)) === '[frozen-source-check] RESULT: PASS',
		`rc=${pos.status} last=${lastLine(outputOf(pos))}`,
	)

	for (const sc of SCENARIOS) {
		// A scenario with its own toolchain plants nothing in the tree: its defect is the toolchain it runs with. That case
			// is asserted by the explicit no-TypeScript check above and by the checker's own control phase, not here.
			if (sc.tsFrom) continue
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
	const none = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] })
	check('usage: no arguments rejected, rc 2', none.status === 2, `rc=${none.status}`)
	const inside = spawnSync(process.execPath, [script, clean, '--work', path.join(clean, 'inside-export')], { encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] })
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
	const noTsPackage = path.join(base, 'fixture-no-typescript')
	fs.cpSync(fixturePkg, noTsPackage, { recursive: true })
	fs.rmSync(path.join(noTsPackage, 'node_modules'), { recursive: true, force: true })
	const negTs = gate.checkCoverage(gate.loadContext(noTsPackage), { tsFrom: noTs })
	check(
		'negative control: typescript unresolvable from a directory without it makes check 1 FAIL, not skipped',
		negTs.problems.some((p) => p.includes('TypeScript closure cross-check cannot run')) && negTs.summary.includes('cannot run'),
		negTs.summary,
	)

	// The formal build requires a frozen commit and an explicit remote ref; no worktree fallback is permitted.
	const buildGuard = (label, env) => spawnSync('bash', ['release/build-release.sh'], {
		cwd: fixturePkg,
		encoding: 'utf8',
		timeout: 600000,
		killSignal: 'SIGKILL',
		stdio: ['ignore', 'pipe', 'pipe'],
		env: { ...process.env, OUT: path.join(base, `out-${label}`), ...env },
	})
	const missingCommit = buildGuard('missing-commit', {})
	check(
		'formal build: missing SOURCE_COMMIT is rejected before export',
		missingCommit.status === 1 && outputOf(missingCommit).includes('SOURCE_COMMIT is required'),
		`rc=${missingCommit.status} out=${outputOf(missingCommit).slice(-240)}`,
	)
	const missingRemote = buildGuard('missing-remote', { SOURCE_COMMIT: '0'.repeat(40) })
	check(
		'formal build: missing SOURCE_REMOTE is rejected before export',
		missingRemote.status === 1 && outputOf(missingRemote).includes('SOURCE_REMOTE is required'),
		`rc=${missingRemote.status} out=${outputOf(missingRemote).slice(-240)}`,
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
		const testNodeModules = process.env.WALLET_SIGNER_QA_TOOLCHAIN
			? path.join(path.resolve(process.env.WALLET_SIGNER_QA_TOOLCHAIN), 'node_modules')
			: path.join(PKG, 'node_modules')
		if (fs.existsSync(testNodeModules)) fs.symlinkSync(testNodeModules, path.join(pkg, 'node_modules'), 'dir')
		return path.join(pkg, 'scripts', 'checkNoWebSocket.mjs')
	}
	const runNows = (script, args = []) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 300000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] })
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
	const cliRun = (args) => spawnSync(process.execPath, [GATE_CLI, ...args], { encoding: 'utf8', timeout: 300000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] })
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
		'dist/src/lib.js': "'use strict'\n",
	}
	const productOk = path.join(base, 'product-ok')
	writeTree(productOk, productFiles)
	check('CLI --check-product: a clean product tree matches the registered formal emit list, rc 0', cliRun(['--check-product', productOk, '--source', fixturePkg]).status === 0, 'rc not 0')
	const productScripts = path.join(base, 'product-scripts')
	writeTree(productScripts, { ...productFiles, 'package.json': json({ ...srcPkgJson, scripts: { postinstall: 'node x' } }) })
	check('CLI --check-product: a product package.json carrying scripts is refused, rc 1', cliRun(['--check-product', productScripts]).status === 1, 'rc not 1')
	const productExtra = path.join(base, 'product-extra')
	writeTree(productExtra, { ...productFiles, 'node_modules/left/index.js': 'module.exports = 1\n' })
	check('CLI --check-product: an unexpected file (node_modules) is refused, rc 1', cliRun(['--check-product', productExtra, '--source', fixturePkg]).status === 1, 'rc not 1')
	const productTestPath = path.join(base, 'product-test-path')
	writeTree(productTestPath, { ...productFiles, 'dist/src/fixture.test.js': 'test\\n' })
	const productTestResult = cliRun(['--check-product', productTestPath, '--source', fixturePkg])
	check('CLI --check-product: dist/src/fixture.test.js is rejected by exact product path policy', productTestResult.status === 1 && productTestResult.stdout.includes('product carries a test-shaped compiled path: dist/src/fixture.test.js'), outputOf(productTestResult).slice(-500))
	const expectedManifest = path.join(base, 'manifest-expected.readonly')
	const generatedManifest = path.join(base, 'manifest-generated.body')
	const validManifestRow = `${'a'.repeat(64)}  package.json\n`
	fs.writeFileSync(expectedManifest, `# archived expected MANIFEST\n${validManifestRow}`)
	fs.chmodSync(expectedManifest, 0o444)
	fs.writeFileSync(generatedManifest, validManifestRow)
	check('MANIFEST binding: immutable regular snapshot matches the generated single-file body', gate.checkManifestFiles(expectedManifest, generatedManifest).length === 0, gate.checkManifestFiles(expectedManifest, generatedManifest).join('; '))
	check('MANIFEST binding: missing expected file fails closed', gate.checkManifestFiles(path.join(base, 'manifest-missing'), generatedManifest).some((p) => p.includes('is missing or unreadable')))
	fs.writeFileSync(generatedManifest, `${'b'.repeat(64)}  package.json\n`)
	check('MANIFEST binding: one changed file hash is rejected', gate.checkManifestFiles(expectedManifest, generatedManifest).some((p) => p.includes('differs from the immutable archive-fixed expected MANIFEST')))
	const linkedManifest = path.join(base, 'manifest-external-link')
	fs.symlinkSync(expectedManifest, linkedManifest)
	check('MANIFEST binding: linked expected file is rejected', gate.checkManifestFiles(linkedManifest, expectedManifest).some((p) => p.includes('ordinary regular file, not a link')))
	// #6：登记完整性下限的逐项删除负控。删去任一最低标识或最低通用模式，registryMinimumProblems 须报出。
	check('registry minimum: MIN_EXCLUDED_TOKENS, MIN_GENERIC_IDS and registryMinimumProblems are exported (the check does not exist when they are missing)', Array.isArray(gate.MIN_EXCLUDED_TOKENS) && Array.isArray(gate.MIN_GENERIC_IDS) && typeof gate.registryMinimumProblems === 'function', 'not exported: the registry minimum check does not exist')
	for (const token of (Array.isArray(gate.MIN_EXCLUDED_TOKENS) ? gate.MIN_EXCLUDED_TOKENS : [])) {
		const probs = gate.registryMinimumProblems({ excludedTokens: gate.MIN_EXCLUDED_TOKENS.filter((x) => x !== token), genericPatterns: gate.MIN_GENERIC_IDS.map((id) => ({ id })) })
		check(`registry minimum: deleting excluded identifier ${token} is refused`, probs.some((p) => p.endsWith(`minimum identifier: ${token}`)), probs.join('; ') || 'NONE')
	}
	for (const id of (Array.isArray(gate.MIN_GENERIC_IDS) ? gate.MIN_GENERIC_IDS : [])) {
		const probs = gate.registryMinimumProblems({ excludedTokens: [...gate.MIN_EXCLUDED_TOKENS], genericPatterns: gate.MIN_GENERIC_IDS.filter((x) => x !== id).map((x) => ({ id: x })) })
		check(`registry minimum: deleting generic pattern ${id} is refused`, probs.some((p) => p.endsWith(`minimum pattern: ${id}`)), probs.join('; ') || 'NONE')
	}

	// #8：第二条 release 链（package.json 的 build:release 仍是裸编译配方）须被第 3 项拒绝。只在副本内改写，夹具源不动。
	const secondChainPackage = path.join(base, 'release-second-chain')
	fs.cpSync(cleanPackage, secondChainPackage, { recursive: true })
	const secondChainJson = JSON.parse(fs.readFileSync(path.join(secondChainPackage, 'package.json'), 'utf8'))
	secondChainJson.scripts['build:release'] = 'tsc -p tsconfig.release.json'
	fs.writeFileSync(path.join(secondChainPackage, 'package.json'), json(secondChainJson))
	let secondChainProblems = []
	let secondChainError = ''
	try {
		const secondChainResult = gate.checkSwitches(gate.loadContext(secondChainPackage))
		secondChainProblems = Array.isArray(secondChainResult.problems) ? secondChainResult.problems : []
	} catch (error) {
		secondChainError = error.message
	}
	check(
		'release chain: a second build:release recipe (the former bare compile) is refused by check 3',
		secondChainProblems.some((p) => p.startsWith('package.json build:release must be')),
		secondChainError || (secondChainProblems.filter((p) => p.includes('build:release')).join('; ') || 'no build:release problem reported'),
	)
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
	const tsInstall = path.join(process.env.WALLET_SIGNER_QA_TOOLCHAIN ? path.resolve(process.env.WALLET_SIGNER_QA_TOOLCHAIN) : PKG, 'node_modules', 'typescript')
	if (fs.existsSync(tsInstall)) {
		fs.symlinkSync(fs.realpathSync(tsInstall), path.join(ancBase, 'node_modules', 'typescript'), 'dir')
		const ancChild = path.join(ancBase, 'child')
		fs.mkdirSync(ancChild, { recursive: true })
		const ancCov = gate.checkCoverage(gate.loadContext(fixturePkg), { tsFrom: ancChild })
		check(
			'TypeScript found in an ancestor directory is refused: check 1 FAILs (cannot run, outside node_modules)',
			ancCov.problems.some((p) => p.includes('cannot run') && p.includes('outside')),
			ancCov.summary,
		)
	} else check('TypeScript ancestor case skipped without the designated locked test toolchain', true)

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
