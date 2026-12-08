#!/usr/bin/env node
'use strict'

const CHECKER_VERSION = '1.0.0'
const CHECKER_REL = 'packages/wallet-signer/frozen-qa-check.cjs'
const PKG_REL = 'packages/wallet-signer'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')

const say = (s) => process.stdout.write(`[frozen-qa] ${s}\n`)
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex')
const die = (s) => { throw new Error(s) }

function run(command, args, options = {}) {
	const result = spawnSync(command, args, {
		cwd: options.cwd,
		input: options.input,
		encoding: options.encoding || 'utf8',
		maxBuffer: 128 * 1024 * 1024,
	})
	if (result.error) throw new Error(`${command} ${args[0] || ''}: ${result.error.message}`)
	return result
}
function git(repo, args, encoding = 'utf8') {
	const r = run('git', ['-C', repo, ...args], { cwd: repo, encoding })
	if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || '').toString().trim() || r.status}`)
	return r.stdout
}
function parseArgs(argv) {
	const commit = argv[0] || ''
	const out = { commit, remote: '', ref: '', toolchain: '', work: '' }
	for (let i = 1; i < argv.length; i++) {
		const key = argv[i]
		if (!['--remote', '--ref', '--toolchain', '--work'].includes(key) || !argv[i + 1]) {
			throw new Error('usage: node frozen-qa-check.cjs <40-character-commit> --remote <URL-or-path> --ref <ref> --toolchain <npm-ci-directory> [--work <empty-directory-outside-worktrees>]')
		}
		out[key.slice(2)] = argv[++i]
	}
	if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('commit must be a full 40-character lowercase SHA')
	for (const key of ['remote', 'ref', 'toolchain']) if (!out[key]) throw new Error(`--${key} is required`)
	return out
}
function realPath(p) {
	return fs.realpathSync(p)
}
function isWithin(child, parent) {
	const rel = path.relative(parent, child)
	return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
}
function worktreePaths(repo) {
	return git(repo, ['worktree', 'list', '--porcelain']).split(/\r?\n/)
		.filter((line) => line.startsWith('worktree '))
		.map((line) => path.resolve(line.slice('worktree '.length)))
}
function assertOutsideWorktrees(target, roots, label) {
	const actual = realPath(target)
	for (const root of roots) {
		let realRoot
		try { realRoot = realPath(root) } catch { realRoot = path.resolve(root) }
		if (isWithin(actual, realRoot)) throw new Error(`${label} must be outside every git worktree: ${actual} is inside ${realRoot}`)
	}
}
function remoteSha(repo, remote, ref) {
	const r = run('git', ['-C', repo, 'ls-remote', remote, ref], { cwd: repo })
	if (r.error || r.status !== 0) throw new Error(`git ls-remote failed for ref ${ref}; verify the remote and ref are readable`)
	const rows = r.stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => line.split(/\s+/))
	const found = rows.find((row) => row.length >= 2 && row[1] === ref)
	return found ? found[0] : null
}
function assertRemoteCommit(actual, expected, ref) {
	return Boolean(actual && actual === expected && /^[0-9a-f]{40}$/.test(actual))
}
function lockVersion(pkgDir) {
	const lock = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package-lock.json'), 'utf8'))
	const version = lock.packages && lock.packages['node_modules/typescript'] && lock.packages['node_modules/typescript'].version
	if (!version) throw new Error('frozen package-lock.json has no node_modules/typescript version')
	return version
}
function typeScriptMatchesLock(locked, installed) {
	return Boolean(locked && installed && locked === installed)
}
function toolchainVersion(toolchain, archivePkg) {
	const lock = path.join(archivePkg, 'package-lock.json')
	const pkg = path.join(archivePkg, 'package.json')
	for (const name of ['package.json', 'package-lock.json']) {
		const supplied = path.join(toolchain, name)
		const frozen = path.join(archivePkg, name)
		if (!fs.existsSync(supplied) || !fs.readFileSync(supplied).equals(fs.readFileSync(frozen))) {
			throw new Error(`toolchain ${name} is not byte-identical to the frozen archive`)
		}
	}
	const locked = lockVersion(archivePkg)
	const tsEntry = require.resolve('typescript', { paths: [toolchain] })
	const nodeModules = realPath(path.join(toolchain, 'node_modules'))
	const actualEntry = realPath(tsEntry)
	if (!isWithin(actualEntry, nodeModules)) throw new Error(`toolchain TypeScript resolves outside its node_modules: ${actualEntry}`)
	let tsDir = path.dirname(actualEntry)
	let tsPackage = ''
	while (isWithin(tsDir, nodeModules)) {
		const candidate = path.join(tsDir, 'package.json')
		if (fs.existsSync(candidate) && JSON.parse(fs.readFileSync(candidate, 'utf8')).name === 'typescript') {
			tsPackage = candidate
			break
		}
		const parent = path.dirname(tsDir)
		if (parent === tsDir) break
		tsDir = parent
	}
	if (!tsPackage) throw new Error(`cannot locate TypeScript package manifest below ${nodeModules}`)
	const installed = JSON.parse(fs.readFileSync(tsPackage, 'utf8')).version
	return { locked, installed, lock, pkg }
}
function collectTree(root, current = root, out = new Map()) {
	for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
		const full = path.join(current, entry.name)
		const rel = path.relative(root, full).split(path.sep).join('/')
		if (entry.isDirectory()) collectTree(root, full, out)
		else if (entry.isFile() || entry.isSymbolicLink()) out.set(rel, full)
		else throw new Error(`unsupported archive filesystem entry: ${rel}`)
	}
	return out
}
function blobBytes(file) {
	return fs.lstatSync(file).isSymbolicLink()
		? Buffer.from(fs.readlinkSync(file), 'utf8')
		: fs.readFileSync(file)
}
function gitBlobHash(repo, bytes) {
	const r = run('git', ['-C', repo, 'hash-object', '--stdin'], { cwd: repo, input: bytes })
	if (r.error || r.status !== 0) throw new Error(`git hash-object failed: ${(r.stderr || '').toString().trim() || r.status}`)
	return r.stdout.toString('utf8').trim()
}
function verifyArchiveTree(repo, commit, extractedRoot) {
	const raw = git(repo, ['ls-tree', '-r', '-z', '--full-tree', commit], 'buffer')
	const expected = new Map()
	for (const record of raw.toString('binary').split('\0').filter(Boolean)) {
		const tab = record.indexOf('\t')
		if (tab < 0) throw new Error('git ls-tree returned a malformed record')
		const [mode, type, oid] = record.slice(0, tab).split(' ')
		const rel = Buffer.from(record.slice(tab + 1), 'binary').toString('utf8')
		if (type !== 'blob') throw new Error(`unexpected non-blob tree entry ${rel}: ${type}`)
		expected.set(rel, { mode, oid })
	}
	const actual = collectTree(extractedRoot)
	const mismatches = []
	for (const [rel, entry] of expected) {
		const file = actual.get(rel)
		if (!file) { mismatches.push(`missing ${rel}`); continue }
		const stat = fs.lstatSync(file)
		const mode = stat.isSymbolicLink() ? '120000' : (stat.mode & 0o111) ? '100755' : '100644'
		if (mode !== entry.mode) mismatches.push(`mode ${rel}: archive ${mode}, commit ${entry.mode}`)
		const got = gitBlobHash(repo, blobBytes(file))
		if (got !== entry.oid) mismatches.push(`blob ${rel}: archive ${got}, commit ${entry.oid}`)
	}
	for (const rel of actual.keys()) if (!expected.has(rel)) mismatches.push(`extra ${rel}`)
	if (mismatches.length) throw new Error(`git archive tree differs from commit tree (${mismatches.length} mismatch(es)): ${mismatches.slice(0, 12).join('; ')}`)
	return expected.size
}
function copyPackage(source, destination) {
	fs.cpSync(source, destination, {
		recursive: true,
		filter: (src) => !/(^|[\\/])(node_modules|dist)([\\/]|$)/.test(src.slice(source.length)),
	})
}
function allPass(results) { return results.every((r) => r.problems.length === 0) }
function gateResults(gate, pkg, toolchain) { return gate.runAll(pkg, { tsFrom: toolchain }) }
function printControl(id, target, expected, actual, passed, detail = '') {
	say(`${id} location=${target} expected=${expected} actual=${actual} ${passed ? 'PASS' : 'FAIL'}${detail ? `; ${detail}` : ''}`)
}
function runInternalControls({ packageDir, toolchain, gate, registry, tempRoot }) {
	const controls = []
	const token = (registry.excludedTokens || []).find((s) => s === 'allowUnsafeTestInit') || (registry.excludedTokens || [])[0]
	if (!token) throw new Error('no registered QA identifier is available for negative controls')
	const first = registry.closure[0]
	const fresh = (id) => {
		const dir = path.join(tempRoot, `fixture-${id}`)
		fs.mkdirSync(dir)
		copyPackage(packageDir, dir)
		return dir
	}
	{
		const dir = fresh('NC-A')
		const file = path.join(dir, 'src', first)
		fs.appendFileSync(file, `\nconst qaProbe = '${token}'\n`)
		const results = gateResults(gate, dir, toolchain)
		const problems = results.flatMap((r) => r.problems)
		const hitCount = problems.filter((p) => p.includes('known test hook outside a marker') && p.includes(first)).length
		const caught = hitCount > 0
		printControl('NC-A', `packages/wallet-signer/src/${first}`, 'registered QA identifier hit and gate FAIL', `hits=${hitCount}; gate ${allPass(results) ? 'PASS' : 'FAIL'}`, caught)
		controls.push(caught)
	}
	{
		const dir = fresh('NC-B')
		const rel = 'test/frozen-qa-allowed.test.ts'
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
		fs.writeFileSync(path.join(dir, rel), `const testOnlyFixture = '${token}'\n`)
		const results = gateResults(gate, dir, toolchain)
		const problems = results.flatMap((r) => r.problems)
		const qaHits = problems.filter((p) => p.includes('known test hook outside a marker') || p.includes('excluded test identifier remains'))
		const allowed = (registry.allowedTestPaths || []).some((p) => p === 'test/**')
		const ok = allowed && qaHits.length === 0 && allPass(results)
		printControl('NC-B', `packages/wallet-signer/${rel}`, 'hits=0; gate PASS', ok ? 'hits=0; gate PASS' : `hits=${qaHits.length}; gate ${allPass(results) ? 'PASS' : 'FAIL'}`, ok)
		controls.push(ok)
	}
	{
		const dir = fresh('NC-C')
		const file = path.join(dir, 'src', first)
		fs.appendFileSync(file, '\nconst specOnlyHook = true\n')
		const problems = gateResults(gate, dir, toolchain).flatMap((r) => r.problems)
		const hitCount = problems.filter((p) => p.includes('[renamed-test-seam]') && p.includes(first)).length
		const caught = hitCount > 0
		printControl('NC-C', `packages/wallet-signer/src/${first}`, 'renamed specOnlyHook caught and gate FAIL', `hits=${hitCount}; ${caught ? 'gate FAIL' : 'gate result missed'}`, caught)
		controls.push(caught)
	}
	{
		const dir = fresh('NC-F')
		fs.mkdirSync(path.join(dir, 'test'), { recursive: true })
		fs.mkdirSync(path.join(dir, 'p0'), { recursive: true })
		fs.writeFileSync(path.join(dir, 'test', 'formal-leak.ts'), 'export const testLeak = true\n')
		fs.writeFileSync(path.join(dir, 'p0', 'formal-leak.ts'), 'export const p0Leak = true\n')
		const cfgFile = path.join(dir, 'tsconfig.release.json')
		const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'))
		cfg.include = [...cfg.include, 'test/**/*.ts', 'p0/**/*.ts']
		fs.writeFileSync(cfgFile, `${JSON.stringify(cfg, null, 2)}\n`)
		const closureProblems = gateResults(gate, dir, toolchain).flatMap((r) => r.problems)
		const closureHitCount = closureProblems.filter((p) => (p.includes('include must be') && p.includes('test/**/*.ts') && p.includes('p0/**/*.ts')) || p.includes('TypeScript program pulls in a file outside src')).length
		const closureCaught = closureHitCount > 0
		const product = path.join(tempRoot, 'fixture-NC-F-product')
		fs.mkdirSync(path.join(product, 'dist', 'src'), { recursive: true })
		fs.mkdirSync(path.join(product, 'test'), { recursive: true })
		fs.mkdirSync(path.join(product, 'p0'), { recursive: true })
		const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'))
		fs.writeFileSync(path.join(product, 'package.json'), gate.productPackageJson(manifest))
		fs.copyFileSync(path.join(packageDir, 'package-lock.json'), path.join(product, 'package-lock.json'))
		fs.writeFileSync(path.join(product, 'dist', 'src', 'main.js'), '"use strict";\n')
		fs.writeFileSync(path.join(product, 'test', 'leak.js'), 'test\n')
		fs.writeFileSync(path.join(product, 'p0', 'leak.js'), 'p0\n')
		const productProblems = gate.checkProductDir(product)
		const productHitCount = productProblems.filter((p) => p.includes('unexpected file: test/leak.js') || p.includes('unexpected file: p0/leak.js')).length
		const productCaught = productHitCount === 2
		const ok = closureCaught && productCaught
		printControl('NC-F', 'tsconfig.release.json + formal product test/ and p0/', 'closureHits>=1; productHits=2; both gates FAIL', ok ? `closureHits=${closureHitCount}; productHits=${productHitCount}` : `closureHits=${closureHitCount}; productHits=${productHitCount}`, ok)
		controls.push(ok)
	}
	return controls
}
function main(argv) {
	const args = parseArgs(argv)
	const repo = path.resolve(git(process.cwd(), ['rev-parse', '--show-toplevel']).trim())
	git(repo, ['cat-file', '-e', `${args.commit}^{commit}`])
	const checkerBytes = fs.readFileSync(__filename)
	const frozenChecker = git(repo, ['show', `${args.commit}:${CHECKER_REL}`], 'buffer')
	if (!checkerBytes.equals(frozenChecker)) throw new Error('checker bytes differ from this commit; it cannot certify an unfrozen checker')
	const roots = worktreePaths(repo)
	const toolchain = realPath(args.toolchain)
	assertOutsideWorktrees(toolchain, roots, 'toolchain')
	const suppliedRefSha = remoteSha(repo, args.remote, args.ref)
	if (!assertRemoteCommit(suppliedRefSha, args.commit, args.ref)) {
		throw new Error(`remote ref mismatch: ${args.ref} reads ${suppliedRefSha || 'NO_MATCHING_REF'}, requested ${args.commit}`)
	}

	const createdBase = !args.work
	const base = args.work ? path.resolve(args.work) : fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-signer-frozen-'))
	if (args.work) {
		fs.mkdirSync(base, { recursive: true })
		if (fs.readdirSync(base).length) throw new Error('--work must be empty')
		assertOutsideWorktrees(base, roots, '--work')
	}
	const tempRoot = path.join(base, 'checker-run')
	let finalPass = false
	try {
		fs.mkdirSync(tempRoot)
		const archiveFile = path.join(tempRoot, 'source.tar')
		const archiveRoot = path.join(tempRoot, 'archive')
		fs.mkdirSync(archiveRoot)
		const ar = run('git', ['-C', repo, 'archive', '--format=tar', `--output=${archiveFile}`, args.commit], { cwd: repo })
		if (ar.error || ar.status !== 0) throw new Error(`git archive failed: ${(ar.stderr || '').trim() || ar.status}`)
		const untar = run('tar', ['-xf', archiveFile, '-C', archiveRoot], { cwd: tempRoot })
		if (untar.error || untar.status !== 0) throw new Error(`tar extraction failed: ${(untar.stderr || '').trim() || untar.status}`)
		const filesCompared = verifyArchiveTree(repo, args.commit, archiveRoot)
		say(`CHECKER_VERSION=${CHECKER_VERSION}`)
		say(`commit=${args.commit} remote-ref=${args.ref} remote-sha=${suppliedRefSha}`)
		say(`archive-tree=PASS files=${filesCompared} git-archive tree equals git ls-tree -r ${args.commit}`)

		const archivePkg = path.join(archiveRoot, PKG_REL)
		const archivedChecker = fs.readFileSync(path.join(archiveRoot, CHECKER_REL))
		if (!checkerBytes.equals(archivedChecker)) throw new Error('running checker bytes differ from the checker in the extracted archive')
		const pkgBytes = fs.readFileSync(path.join(archivePkg, 'release-gate', 'exclusion-list.json'))
		const registry = JSON.parse(pkgBytes.toString('utf8'))
		const manifestHash = sha256(pkgBytes)
		const versions = toolchainVersion(toolchain, archivePkg)
		say(`manifest schemaVersion=${registry.schemaVersion} sha256=${manifestHash}`)
		say(`toolchain typescript locked=${versions.locked} installed=${versions.installed} ${versions.locked === versions.installed ? 'PASS' : 'FAIL'}`)
		if (!typeScriptMatchesLock(versions.locked, versions.installed)) throw new Error(`TypeScript tool version ${versions.installed} does not match frozen lock ${versions.locked}`)

		const checkerPath = path.join(archivePkg, 'release-gate', 'frozen-source-check.cjs')
		const gateWork = path.join(tempRoot, 'gate-work')
		fs.mkdirSync(gateWork)
		const check = run(process.execPath, [checkerPath, archiveRoot, '--work', gateWork, '--toolchain', toolchain], { cwd: repo })
		const checkOutput = `${check.stdout || ''}${check.stderr || ''}`
		if (checkOutput) process.stdout.write(checkOutput.endsWith('\n') ? checkOutput : `${checkOutput}\n`)
		const frozenPass = check.status === 0 && /\[frozen-source-check\] RESULT: PASS\s*$/.test(checkOutput)
		say(`archived frozen-source-check ${frozenPass ? 'PASS' : 'FAIL'} exit=${check.status}`)

		const gate = require(path.join(archivePkg, 'release-gate', 'gate.cjs'))
		const internalControls = runInternalControls({ packageDir: archivePkg, toolchain, gate, registry, tempRoot })
		const parentRow = git(repo, ['rev-list', '--parents', '-n', '1', args.commit]).trim().split(/\s+/)
		const ncDCommit = parentRow[1] || '0000000000000000000000000000000000000000'
		const ncDPass = !assertRemoteCommit(suppliedRefSha, ncDCommit, args.ref)
		printControl('NC-D', `configured remote ref=${args.ref}; submitted parent ${ncDCommit}`, 'mismatchChecks=1; remote SHA differs and request is rejected', ncDPass ? `mismatchChecks=1; rejected; ref reads ${suppliedRefSha}` : 'mismatchChecks=1; mismatch accepted', ncDPass)
		const wrongVersion = versions.locked === '0.0.0' ? '0.0.1' : '0.0.0'
		const ncEToolchain = path.join(tempRoot, 'fixture-NC-E-toolchain')
		fs.mkdirSync(path.join(ncEToolchain, 'node_modules', 'typescript'), { recursive: true })
		for (const name of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(archivePkg, name), path.join(ncEToolchain, name))
		fs.writeFileSync(path.join(ncEToolchain, 'node_modules', 'typescript', 'package.json'), JSON.stringify({ name: 'typescript', version: wrongVersion, main: 'index.js' }))
		fs.writeFileSync(path.join(ncEToolchain, 'node_modules', 'typescript', 'index.js'), 'module.exports = {}\\n')
		const ncETool = toolchainVersion(ncEToolchain, archivePkg)
		const ncEPass = ncETool.locked === versions.locked && ncETool.installed === wrongVersion && !typeScriptMatchesLock(ncETool.locked, ncETool.installed)
		printControl('NC-E', `${path.relative(tempRoot, ncEToolchain)}/node_modules/typescript/package.json`, `mismatchChecks=1; reject installed=${wrongVersion} when lock=${versions.locked}`, ncEPass ? `mismatchChecks=1; rejected: ${ncETool.installed} != ${ncETool.locked}` : `mismatchChecks=1; accepted (lock=${ncETool.locked}, installed=${ncETool.installed})`, ncEPass)
		const controlsPass = internalControls.every(Boolean) && ncDPass && ncEPass
		finalPass = frozenPass && controlsPass
		say(`RESULT ${finalPass ? 'PASS' : 'FAIL'}`)
		process.exitCode = finalPass ? 0 : 1
	} finally {
		fs.rmSync(tempRoot, { recursive: true, force: true })
		if (createdBase) fs.rmSync(base, { recursive: true, force: true })
	}
}

try {
	main(process.argv.slice(2))
} catch (error) {
	process.stderr.write(`[frozen-qa] CHECKER_VERSION=${CHECKER_VERSION}\n[frozen-qa] ERROR: ${error.message}\n[frozen-qa] RESULT FAIL\n`)
	process.exitCode = 1
}
