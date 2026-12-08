#!/usr/bin/env node
'use strict'

const CHECKER_VERSION = '2.0.0'
const CHECKER_REL = 'packages/wallet-signer/frozen-qa-check.cjs'
const PKG_REL = 'packages/wallet-signer'
const CHILD_TIMEOUT_MS = 120000
const TOTAL_TIMEOUT_MS = 1800000
const MAX_OUTPUT = 128 * 1024 * 1024

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawn } = require('node:child_process')
const { REF_CODES, validateRemoteRef } = require('./release-gate/report-contract.cjs')
// 固定已核工具绝对路径（P1 残余）：不随调用方 PATH 解析；入口启动时逐一核存在，缺失即失败关闭。
const GIT_BIN = '/usr/bin/git'
const TAR_BIN = '/usr/bin/tar'
const NPM_BIN = path.join(path.dirname(process.execPath), 'npm')

const say = (s) => process.stdout.write(`[frozen-qa] ${s}\n`)
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex')
const active = new Set()
let finalResultPrinted = false
let overallTimedOut = false
let overallTimer
let activeBase = ''
let activeBaseCreated = false
let keepHandoff = false

function terminateTree(child) {
	if (!child || !child.pid) return
	try {
		if (process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM')
		else child.kill('SIGTERM')
	} catch { /* already exited */ }
	const timer = setTimeout(() => {
		try {
			if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL')
			else child.kill('SIGKILL')
		} catch { /* already exited */ }
	}, 1000)
	timer.unref()
}
function safeEnv(home, extra = {}) {
	const env = {
		PATH: process.env.PATH || '/usr/bin:/bin',
		HOME: home,
		TMPDIR: home,
		LANG: 'C',
		LC_ALL: 'C',
		GIT_CONFIG_NOSYSTEM: '1',
		GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig-empty'),
		GIT_CONFIG_SYSTEM: path.join(home, 'gitconfig-empty'),
		GIT_NO_REPLACE_OBJECTS: '1',
		GIT_TERMINAL_PROMPT: '0',
		GIT_CONFIG_COUNT: '1',
		GIT_CONFIG_KEY_0: 'credential.helper',
		GIT_CONFIG_VALUE_0: '',
	}
	return { ...env, ...extra }
}
function run(command, args, options = {}) {
	const started = Date.now()
	const category = options.category || path.basename(command)
	const displayPath = options.path ? ` path=${options.path}` : ''
	say(`stage=${options.stage || category} command=${category}${displayPath} status=START`)
	return new Promise((resolve) => {
		let child
		let timedOut = false
		let errorText = ''
		const stdout = []
		const stderr = []
		let stdoutBytes = 0
		let stderrBytes = 0
		try {
			child = spawn(command, args, {
				cwd: options.cwd,
				env: options.env,
				stdio: ['ignore', 'pipe', 'pipe'],
				detached: process.platform !== 'win32',
				windowsHide: true,
			})
		} catch (e) {
			errorText = e.message
			resolve({ status: null, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), error: errorText, timedOut, elapsed: Date.now() - started })
			return
		}
		active.add(child)
		const collect = (list, stream, kind) => stream.on('data', (chunk) => {
			if (kind === 'stdout') stdoutBytes += chunk.length
			else stderrBytes += chunk.length
			if ((kind === 'stdout' ? stdoutBytes : stderrBytes) <= MAX_OUTPUT) list.push(chunk)
			else if (!errorText) errorText = `${kind} exceeded ${MAX_OUTPUT} bytes`
		})
		collect(stdout, child.stdout, 'stdout')
		collect(stderr, child.stderr, 'stderr')
		child.on('error', (e) => { errorText = e.message })
		const timer = setTimeout(() => {
			timedOut = true
			terminateTree(child)
		}, options.timeoutMs || CHILD_TIMEOUT_MS)
		child.on('close', (status, signal) => {
			clearTimeout(timer)
			active.delete(child)
			const result = {
				status,
				signal,
				stdout: Buffer.concat(stdout),
				stderr: Buffer.concat(stderr),
				error: errorText,
				timedOut,
				elapsed: Date.now() - started,
			}
			const err = result.stderr.toString('utf8').replace(/https?:\/\/[^\s:@]+:[^\s@]+@/g, 'https://[REDACTED]@').slice(0, 2000).replace(/[\r\n]+/g, ' ')
			say(`stage=${options.stage || category} command=${category}${displayPath} elapsedMs=${result.elapsed} status=${timedOut ? 'TIMEOUT' : status === 0 ? 'OK' : 'FAIL'} signal=${signal || 'none'} code=${status === null ? 'null' : status} error=${errorText || 'none'} stderr=${err || 'empty'}`)
			resolve(result)
		})
	})
}
async function checked(command, args, options = {}) {
	const r = await run(command, args, options)
	if (r.timedOut) throw new Error(`subprocess timeout: ${options.category || path.basename(command)} after ${r.elapsed}ms`)
	if (r.error) throw new Error(`subprocess error: ${options.category || path.basename(command)}: ${r.error}`)
	if (r.status !== 0) throw new Error(`subprocess failed: ${options.category || path.basename(command)} code=${r.status} signal=${r.signal || 'none'}${r.stderr.toString('utf8').slice(0, 1000)}`)
	return r.stdout
}
function parseArgs(argv) {
	const out = { commit: argv[0] || '', remote: '', ref: '', work: '', archiveRoot: '' }
	for (let i = 1; i < argv.length; i++) {
		const key = argv[i]
		if (!['--remote', '--ref', '--work', '--archive-root'].includes(key) || !argv[i + 1]) {
			throw new Error(`unknown option or missing value ${key}; usage: frozen-qa-check.cjs <40-character-commit> --remote <registered-public-URL> --ref refs/heads/<branch> [--archive-root <verified-source-root>] [--work <empty-tree-out-directory>]`)
		}
		const name = key.slice(2).replace(/-([a-z])/g, (_m, c) => c.toUpperCase())
		out[name] = argv[++i]
	}
	if (!/^[0-9a-f]{40}$/.test(out.commit)) throw new Error('commit must be a full 40-character lowercase SHA')
	for (const key of ['remote', 'ref']) if (!out[key]) throw new Error(`--${key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)} is required`)
	if (!/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(out.ref) || out.ref.includes('..') || out.ref.includes('//') || out.ref.includes('@{') || out.ref.endsWith('/') || out.ref.endsWith('.') || out.ref.split('/').some((p) => !p || p.startsWith('.') || p.endsWith('.lock'))) {
		throw new Error(`only a legal full refs/heads/... branch ref is accepted: ${out.ref}`)
	}
	return out
}
const within = (child, parent) => {
	const rel = path.relative(parent, child)
	return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
}
function findWorktreeRoot(start) {
	let current = path.resolve(start)
	while (true) {
		if (fs.existsSync(path.join(current, '.git'))) return fs.realpathSync(current)
		const parent = path.dirname(current)
		if (parent === current) throw new Error(`cannot locate repository worktree from ${start}`)
		current = parent
	}
}
function gitStorage(root) {
	const dotGit = path.join(root, '.git')
	const st = fs.lstatSync(dotGit)
	let gitDir
	if (st.isDirectory()) gitDir = dotGit
	else if (st.isFile()) {
		const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'))
		if (!match) throw new Error('worktree .git file is malformed')
		gitDir = path.resolve(root, match[1])
	} else throw new Error('unsupported worktree .git entry')
	gitDir = fs.realpathSync(gitDir)
	const commonFile = path.join(gitDir, 'commondir')
	const common = fs.existsSync(commonFile) ? path.resolve(gitDir, fs.readFileSync(commonFile, 'utf8').trim()) : gitDir
	const realCommon = fs.realpathSync(common)
	return { gitDir, common: realCommon, objects: path.join(realCommon, 'objects') }
}
function enumerateWorktrees(root, common) {
	const roots = new Set([fs.realpathSync(root)])
	const linked = path.join(common, 'worktrees')
	if (!fs.existsSync(linked)) return [...roots]
	for (const name of fs.readdirSync(linked)) {
		const gitdirFile = path.join(linked, name, 'gitdir')
		if (!fs.existsSync(gitdirFile)) continue
		const dotGit = path.resolve(fs.readFileSync(gitdirFile, 'utf8').trim())
		const wt = path.dirname(dotGit)
		try { roots.add(fs.realpathSync(wt)) } catch { roots.add(path.resolve(wt)) }
	}
	return [...roots]
}
function assertSafeObjectTree(dir) {
	const stat = fs.lstatSync(dir)
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Git object store must be an ordinary directory')
	if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new Error(`Git object store is not owned by the current user: ${dir}`)
	for (const rel of ['info/alternates', 'info/http-alternates']) if (fs.existsSync(path.join(dir, rel))) throw new Error(`external Git object alternates are forbidden: ${rel}`)
	const visit = (current) => {
		for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
			const full = path.join(current, entry.name)
			if (entry.isSymbolicLink()) throw new Error(`Git object-store symlink is forbidden: ${path.relative(dir, full)}`)
			if (entry.isDirectory()) visit(full)
			else if (!entry.isFile()) throw new Error(`unsupported Git object-store entry: ${path.relative(dir, full)}`)
		}
	}
	visit(dir)
}
async function prepareIsolatedGitRepo(base, storage, env) {
	assertSafeObjectTree(storage.objects)
	const isolated = path.join(base, 'isolated-object-repo.git')
	await checked(GIT_BIN, ['init', '--bare', '--initial-branch=frozen-qa-isolated', '--object-format=sha1', isolated], { cwd: base, env, category: 'git-init-isolated', stage: 'isolated-repository-init', timeoutMs: CHILD_TIMEOUT_MS, path: 'tree-out/isolated-object-repo.git' })
return isolated
}
function canonicalExistingOrParent(input) {
	const absolute = path.resolve(input)
	let cursor = absolute
	const suffix = []
	while (!fs.existsSync(cursor)) {
		const parent = path.dirname(cursor)
		if (parent === cursor) throw new Error(`cannot resolve path: ${input}`)
		suffix.unshift(path.basename(cursor))
		cursor = parent
	}
	return path.join(fs.realpathSync(cursor), ...suffix)
}
function assertOwnedTreeOut(dir, worktrees, label, requireEmpty = false) {
	const canonical = canonicalExistingOrParent(dir)
	let directStat = null
	try { directStat = fs.lstatSync(dir) } catch (e) { if (e.code !== 'ENOENT') throw e }
	if (directStat && directStat.isSymbolicLink()) throw new Error(`${label} must not be a symbolic-link path`)
	for (const wt of worktrees) {
		let realWt
		try { realWt = fs.realpathSync(wt) } catch { realWt = path.resolve(wt) }
		if (within(canonical, realWt)) throw new Error(`${label} must be outside every worktree: ${canonical}`)
	}
	let owner = null
	if (fs.existsSync(dir)) {
		const st = fs.statSync(dir)
		owner = typeof process.getuid === 'function' ? process.getuid() : st.uid
		if (st.uid !== owner) throw new Error(`${label} is not owned by the current user: ${canonical}`)
		if (requireEmpty && (!st.isDirectory() || fs.readdirSync(dir).length !== 0)) throw new Error(`${label} must be an empty directory`)
	} else {
		let parent = path.dirname(canonical)
		while (!fs.existsSync(parent)) parent = path.dirname(parent)
		const st = fs.statSync(parent)
		owner = typeof process.getuid === 'function' ? process.getuid() : st.uid
		const stickyWritable = Boolean((st.mode & 0o1000) && (st.mode & 0o002))
		if (st.uid !== owner && !stickyWritable) throw new Error(`${label} parent is not owned by the current user or a safe sticky temporary directory: ${parent}`)
		try { fs.accessSync(parent, fs.constants.W_OK) } catch { throw new Error(`${label} parent is not writable by the current user: ${parent}`) }
	}
	return canonical
}
function parseTree(raw) {
	const expected = new Map()
	for (const record of raw.toString('binary').split('\0').filter(Boolean)) {
		const tab = record.indexOf('\t')
		if (tab < 0) throw new Error('git ls-tree returned a malformed record')
		const [mode, type, oid] = record.slice(0, tab).split(' ')
		const rel = Buffer.from(record.slice(tab + 1), 'binary').toString('utf8')
		if (type !== 'blob') throw new Error(`unsupported source tree entry ${rel}: ${type}`)
		expected.set(rel, { mode, oid })
	}
	return expected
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
function objectOid(type, bytes) {
	const header = Buffer.from(`${type} ${bytes.length}\0`)
	return crypto.createHash('sha1').update(header).update(bytes).digest('hex')
}
function objectBlobOid(bytes) { return objectOid('blob', bytes) }
function verifyArchiveTree(expected, root, options = {}) {
	const report = (line) => { if (options.log !== false) say(line) }
	const started = Date.now()
	const actual = collectTree(root)
	const mismatches = []
	report(`stage=archive-tree-compare command=ls-tree-vs-in-process-git-blob files=${expected.size} status=START`)
	let index = 0
	for (const [rel, entry] of expected) {
		index += 1
		if (new RegExp(`^${PKG_REL}/(?:.*\\/)?(?:node_modules|dist)(?:\\/|$)`).test(rel)) mismatches.push(`tracked dependency or generated directory is forbidden: ${rel}`)
		const itemStarted = Date.now()
		const before = mismatches.length
		let itemError = 'none'
		try {
			const file = actual.get(rel)
			if (!file) mismatches.push(`missing ${rel}`)
			else {
				const stat = fs.lstatSync(file)
				const symlink = stat.isSymbolicLink()
				const mode = symlink ? '120000' : (stat.mode & 0o111) ? '100755' : '100644'
				if (mode !== entry.mode) mismatches.push(`mode ${rel}: archive ${mode}, commit ${entry.mode}`)
				if (symlink) {
					const linkTarget = fs.realpathSync(file)
					if (!within(linkTarget, fs.realpathSync(root))) mismatches.push(`symlink escapes archive root: ${rel}`)
				}
				const bytes = symlink ? Buffer.from(fs.readlinkSync(file)) : fs.readFileSync(file)
				const got = objectBlobOid(bytes)
				if (got !== entry.oid) mismatches.push(`blob ${rel}: archive ${got}, commit ${entry.oid}`)
			}
		} catch (error) {
			itemError = String(error.message || error).slice(0, 300)
			mismatches.push(`read ${rel}: ${itemError}`)
		}
		report(`stage=archive-file-compare command=sha1-git-blob-in-process path=${rel} index=${index}/${expected.size} elapsedMs=${Date.now() - itemStarted} status=${mismatches.length === before ? 'OK' : 'FAIL'} signal=none code=0 error=${itemError.replace(/[\r\n]/g, ' ')}`)
	}
	for (const rel of actual.keys()) if (!expected.has(rel)) {
		mismatches.push(`extra ${rel}`)
		report(`stage=archive-file-compare command=exact-path-set path=${rel} index=extra elapsedMs=0 status=FAIL signal=none code=0 error=unexpected archive entry`)
	}
	if (mismatches.length) throw new Error(`archive tree mismatch (${mismatches.length}): ${mismatches.slice(0, 12).join('; ')}`)
	report(`stage=archive-tree-compare command=ls-tree-vs-in-process-git-blob elapsedMs=${Date.now() - started} status=OK signal=none code=0 error=none`)
	return actual.size
}
function archiveDigest(expected) {
	const hash = crypto.createHash('sha256')
	for (const [rel, entry] of [...expected].sort(([a], [b]) => a.localeCompare(b))) hash.update(`${entry.mode}\0${entry.oid}\0${rel}\0`)
	return hash.digest('hex')
}
function copyPackage(source, destination) {
	fs.cpSync(source, destination, { recursive: true, errorOnExist: true, force: false })
}
function allPass(results) { return results.every((r) => r.problems.length === 0) }
function treeDigest(root) {
	const hash = crypto.createHash('sha256')
	const visit = (dir) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const file = path.join(dir, entry.name)
			const rel = path.relative(root, file).split(path.sep).join('/')
			const st = fs.lstatSync(file)
			if (st.isDirectory()) visit(file)
			else if (st.isFile()) hash.update(`${rel}\\0${(st.mode & 0o111) ? '100755' : '100644'}\\0`).update(fs.readFileSync(file))
			else throw new Error(`locked TypeScript tree contains unsupported entry: ${rel}`)
		}
	}
	visit(root)
	return hash.digest('hex')
}
function validateNpmCiInstall(toolchain, archivePkg, attestationFile) {
	for (const name of ['package.json', 'package-lock.json']) {
		if (!fs.readFileSync(path.join(toolchain, name)).equals(fs.readFileSync(path.join(archivePkg, name)))) throw new Error(`npm-ci toolchain ${name} differs from the frozen archive`)
	}
	const lockBytes = fs.readFileSync(path.join(archivePkg, 'package-lock.json'))
	const pkgBytes = fs.readFileSync(path.join(archivePkg, 'package.json'))
	const lock = JSON.parse(lockBytes.toString('utf8'))
	const locked = lock.packages?.['node_modules/typescript']
	if (!locked) throw new Error('frozen package-lock.json has no TypeScript package entry')
	const installedPath = path.join(toolchain, 'node_modules', 'typescript')
	const installed = JSON.parse(fs.readFileSync(path.join(installedPath, 'package.json'), 'utf8'))
	if (installed.version !== locked.version) throw new Error(`npm-ci TypeScript version mismatch: lock=${locked.version} installed=${installed.version}`)
	const hiddenPath = path.join(toolchain, 'node_modules', '.package-lock.json')
	if (!fs.existsSync(hiddenPath) || !fs.lstatSync(hiddenPath).isFile()) throw new Error('npm-ci hidden lock attestation is missing')
	const hidden = JSON.parse(fs.readFileSync(hiddenPath, 'utf8')).packages?.['node_modules/typescript']
	if (!hidden || hidden.version !== locked.version || hidden.resolved !== locked.resolved || hidden.integrity !== locked.integrity) throw new Error('npm-ci installed TypeScript source does not match the frozen lock entry')
	const attestation = JSON.parse(fs.readFileSync(attestationFile, 'utf8'))
	const digest = treeDigest(installedPath)
	if (attestation.schemaVersion !== 1 || attestation.lockfileSha256 !== sha256(lockBytes) || attestation.packageSha256 !== sha256(pkgBytes) || attestation.typescriptVersion !== locked.version || attestation.typescriptTreeSha256 !== digest || attestation.resolved !== locked.resolved || attestation.integrity !== locked.integrity) throw new Error('npm-ci installation attestation does not match the installed TypeScript tree and frozen lock')
	return { locked: locked.version, installed: installed.version, treeSha256: digest, integrity: locked.integrity, resolved: locked.resolved }
}

function gateResults(gate, pkg, toolchain) { return gate.runAll(pkg, { tsFrom: toolchain }) }
function printControl(id, target, expected, actual, passed, detail = '') {
	say(`${id} location=${target} expected=${expected} actual=${actual} ${passed ? 'PASS' : 'FAIL'}${detail ? `; ${detail}` : ''}`)
}
async function runInternalControls({ packageDir, toolchain, gate, registry, tempRoot, args, repo, env, remoteHome, remoteEnv, archivePkg, attestationFile }) {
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
		const target = `known test hook outside a marker: ${first}:`
		const rows = results.flatMap((r) => r.problems.map((p) => ({ id: r.id, text: p })))
		const matches = rows.filter((r) => r.id === 1 && r.text.includes(target))
		const caught = matches.length === 1 && !allPass(results)
		printControl('NC-A', `src/${first}:last-line`, 'check=1 rule=known test hook outside a marker path=src/' + first + ' increment=1', `check=1 exactHits=${matches.length}; gate=${allPass(results) ? 'PASS' : 'FAIL'}`, caught)
		controls.push(caught)
	}
	{
		const dir = fresh('NC-B')
		const rel = 'test/frozen-qa-allowed.test.ts'
		const file = path.join(dir, rel)
		if (fs.existsSync(file)) throw new Error(`NC-B fixture path already exists: ${rel}`)
		fs.mkdirSync(path.dirname(file), { recursive: true })
		fs.writeFileSync(file, `const testOnlyFixture = '${token}'\n`)
		const results = gateResults(gate, dir, toolchain)
		const qaHits = results.flatMap((r) => r.problems).filter((p) => p.includes('known test hook outside a marker') || p.includes('excluded test identifier remains'))
		const allowed = (registry.allowedTestPaths || []).some((p) => p === 'test/**')
		const ok = allowed && qaHits.length === 0 && allPass(results)
		printControl('NC-B', `packages/wallet-signer/${rel}:new-exclusive`, 'QA hits=0; all checks PASS', `qaHits=${qaHits.length}; gate=${allPass(results) ? 'PASS' : 'FAIL'}`, ok)
		controls.push(ok)
	}
	{
		const dir = fresh('NC-C')
		const file = path.join(dir, 'src', first)
		fs.appendFileSync(file, '\nconst specOnlyHook = true\n')
		const results = gateResults(gate, dir, toolchain)
		const matches = results.flatMap((r) => r.problems.map((p) => ({ id: r.id, text: p }))).filter((r) => r.id === 2 && r.text.includes('[renamed-test-seam]') && r.text.includes(first))
		const caught = matches.length === 1
		printControl('NC-C', `src/${first}:last-line`, 'check=2 rule=renamed-test-seam path=src/' + first + ' increment=1', `exactHits=${matches.length}; gate=${allPass(results) ? 'PASS' : 'FAIL'}`, caught)
		controls.push(caught)
	}
	{
		const mismatchRef = 'refs/heads/main'
		if (args.ref === mismatchRef) throw new Error('NC-D facility cannot use the same main ref as the positive input')
		const probe = validateRemoteRef({ remote: args.remote, ref: mismatchRef, expectedOid: args.commit }, await gitRemoteReadback(args.remote, mismatchRef, remoteHome, remoteEnv))
		if (probe.code !== REF_CODES.MISMATCH || !/^[0-9a-f]{40}$/.test(probe.actualOid)) throw new Error(`NC-D facility requires an existing different main commit; got code=${probe.code}`)
		const remoteSha = probe.actualOid
		const childWork = path.join(tempRoot, 'fixture-NC-D-work')
		fs.mkdirSync(childWork)
		const r = await run(process.execPath, [__filename, args.commit, '--remote', args.remote, '--ref', mismatchRef, '--work', childWork], { cwd: repo, env, category: 'checker-entry-negative-control', stage: 'NC-D-main-ref-mismatch', timeoutMs: 30000, path: mismatchRef })
		const out = `${r.stdout.toString('utf8')}${r.stderr.toString('utf8')}`
		const expected = `REF_MISMATCH: remote ref mismatch: ${mismatchRef} expected ${args.commit}, got ${remoteSha}`
		const caught = r.status === 1 && !r.timedOut && out.includes(expected) && out.includes('[frozen-qa] RESULT FAIL')
		printControl('NC-D', `main-entry ${mismatchRef} requested=${args.commit}`, 'FAIL with exact ref mismatch after commit/checker validation', r.timedOut ? 'TIMEOUT facility failure' : `exit=${r.status}; diagnostic=${out.includes(expected) ? expected : 'MISSING'}`, caught)
		controls.push(caught)
	}
	{
		const lockedTs = JSON.parse(fs.readFileSync(path.join(archivePkg, 'package-lock.json'), 'utf8')).packages?.['node_modules/typescript']?.version
		const changed = path.join(tempRoot, 'fixture-NC-E-version')
		fs.mkdirSync(path.join(changed, 'node_modules', 'typescript'), { recursive: true })
		for (const name of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(archivePkg, name), path.join(changed, name))
		const wrong = lockedTs === '0.0.0' ? '0.0.1' : '0.0.0'
		fs.writeFileSync(path.join(changed, 'node_modules', 'typescript', 'package.json'), JSON.stringify({ name: 'typescript', version: wrong }))
		let versionDiagnostic = ''
		try { validateNpmCiInstall(changed, archivePkg, attestationFile) } catch (e) { versionDiagnostic = e.message }
		const versionCaught = versionDiagnostic.includes(`npm-ci TypeScript version mismatch: lock=${lockedTs} installed=${wrong}`)
		printControl('NC-E1', `${path.relative(tempRoot, changed)}/node_modules/typescript/package.json`, 'lock-install version mutation must fail', `diagnostic=${versionDiagnostic || 'NONE'}`, versionCaught)
		controls.push(versionCaught)
	}
	{
		const fake = path.join(tempRoot, 'fixture-NC-E-same-version-nonlock')
		fs.mkdirSync(path.join(fake, 'node_modules', 'typescript'), { recursive: true })
		const lockedTs = JSON.parse(fs.readFileSync(path.join(archivePkg, 'package-lock.json'), 'utf8')).packages?.['node_modules/typescript']?.version
		for (const name of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(archivePkg, name), path.join(fake, name))
		fs.writeFileSync(path.join(fake, 'node_modules', 'typescript', 'package.json'), JSON.stringify({ name: 'typescript', version: lockedTs }))
		const r = await run(process.execPath, [__filename, args.commit, '--remote', args.remote, '--ref', args.ref, '--toolchain', fake], { cwd: repo, env, category: 'checker-entry-negative-control', stage: 'NC-E-same-version-untrusted-install', timeoutMs: 10000, path: 'external-toolchain' })
		const out = `${r.stdout.toString('utf8')}${r.stderr.toString('utf8')}`
		const caught = r.status === 1 && !r.timedOut && out.includes('unknown option or missing value --toolchain') && out.includes('[frozen-qa] RESULT FAIL')
		printControl('NC-E2', `${path.relative(tempRoot, fake)} TypeScript=${lockedTs}`, 'formal entry refuses any caller-supplied toolchain regardless of matching version', `exit=${r.status}; exactReject=${out.includes('unknown option or missing value --toolchain')}`, caught)
		controls.push(caught)
	}
	{
		let diagnostic = ''
		try { parseArgs([args.commit, '--remote', args.remote, '--ref', 'refs/tags/main']) } catch (e) { diagnostic = e.message }
		const caught = diagnostic.includes('only a legal full refs/heads/... branch ref')
		printControl('NC-G', 'main-argument-validator refs/tags/main', 'tag ref rejected before remote readback', `diagnostic=${diagnostic || 'NONE'}`, caught)
		controls.push(caught)
	}
	{
		const childWork = path.join(tempRoot, 'fixture-NC-U-work')
		fs.mkdirSync(childWork)
		const r = await run(process.execPath, [__filename, args.commit, '--remote', repo, '--ref', args.ref, '--work', childWork], { cwd: repo, env, category: 'checker-entry-negative-control', stage: 'NC-U-local-remote-rejection', timeoutMs: 30000, path: 'local-repository-path' })
		const out = `${r.stdout.toString('utf8')}${r.stderr.toString('utf8')}`
		const expected = `unregistered remote rejected: ${repo}`
		const caught = r.status === 1 && !r.timedOut && out.includes(expected)
		printControl('NC-U', `main-entry remote=${repo}`, 'local repository URL rejected before ls-remote', `exit=${r.status}; exactReject=${out.includes(expected)}`, caught)
		controls.push(caught)
	}
	{
		const changedChecker = path.join(tempRoot, 'fixture-NC-H-mutated-checker.cjs')
		fs.copyFileSync(__filename, changedChecker)
		fs.appendFileSync(changedChecker, '\n// one-byte checker drift\n')
		const childWork = path.join(tempRoot, 'fixture-NC-H-work')
		fs.mkdirSync(childWork)
		const r = await run(process.execPath, [changedChecker, args.commit, '--remote', args.remote, '--ref', args.ref, '--work', childWork], { cwd: repo, env, category: 'checker-entry-negative-control', stage: 'NC-H-checker-byte-drift', timeoutMs: 30000, path: CHECKER_REL })
		const out = `${r.stdout.toString('utf8')}${r.stderr.toString('utf8')}`
		const caught = r.status === 1 && !r.timedOut && out.includes('checker bytes differ from the requested commit')
		printControl('NC-H', 'frozen-qa-check.cjs one-byte isolated copy mutation', 'main entry refuses byte drift before remote query', `exit=${r.status}; exactReject=${out.includes('checker bytes differ from the requested commit')}`, caught)
		controls.push(caught)
	}
	{
		const buildScript = path.join(packageDir, 'release', 'build-release.sh')
		const changedRecipe = path.join(tempRoot, 'fixture-NC-I-mutated-build-release.sh')
		fs.copyFileSync(buildScript, changedRecipe)
		fs.appendFileSync(changedRecipe, '\n# one-byte recipe drift\n')
		const outDir = path.join(tempRoot, 'fixture-NC-I-output')
		const envForBuild = { ...env, OUT: outDir, SOURCE_COMMIT: args.commit, SOURCE_REMOTE: args.remote, SOURCE_REF: args.ref }
		const r = await run('bash', [changedRecipe], { cwd: path.join(repo, PKG_REL), env: envForBuild, category: 'formal-build-negative-control', stage: 'NC-I-recipe-byte-drift', timeoutMs: 120000, path: 'release/build-release.sh' })
		const out = `${r.stdout.toString('utf8')}${r.stderr.toString('utf8')}`
		const caught = r.status === 1 && !r.timedOut && out.includes('executing build recipe bytes differ from the requested commit archive')
		printControl('NC-I', 'release/build-release.sh one-byte isolated copy mutation', 'formal recipe input is compared to archive bytes and rejected', `exit=${r.status}; exactReject=${out.includes('executing build recipe bytes differ from the requested commit archive')}`, caught)
		controls.push(caught)
	}
	{
		const dir = fresh('NC-P-split-identifier')
		fs.appendFileSync(path.join(dir, 'src', first), "\nconst qaPartA = 'allowUnsafe'; const qaPartB = 'TestInit'; const qaSplit = qaPartA + qaPartB\n")
		const results = gateResults(gate, dir, toolchain)
		const hits = results.flatMap((r) => r.problems.map((p) => ({ id: r.id, text: p }))).filter((r) => r.id === 2 && r.text.includes(`constant-folded excluded QA identifier [${token}]`) && r.text.includes(first))
		const caught = hits.length === 1
		printControl('NC-P', `src/${first}:split-string-constants`, 'check=2 rule=constant-folded excluded QA identifier path and +1 hit', `exactHits=${hits.length}; ${hits[0]?.text || 'diagnostic missing'}`, caught)
		controls.push(caught)
	}
	{
		const dir = fresh('NC-L-project-declaration')
		const target = path.join(dir, 'src', 'frozen-control.d.ts')
		fs.writeFileSync(target, 'export declare const outsideClosure: string\n')
		const result = gate.checkCoverage(gate.loadContext(dir), { tsFrom: toolchain })
		const hits = result.problems.filter((p) => p === 'unregistered src file (not in closure): frozen-control.d.ts' || p.includes('project declaration input is not separately registered: frozen-control.d.ts'))
		const caught = hits.length >= 1 && result.id === 1
		printControl('NC-L', 'src/frozen-control.d.ts:new-exclusive', 'check=1 project declaration/closure rule increments', `exactHits=${hits.length}; ${hits[0] || 'diagnostic missing'}`, caught)
		controls.push(caught)
	}
	{
		const dir = fresh('NC-M-project-json')
		const target = path.join(dir, 'src', 'frozen-control.json')
		fs.writeFileSync(target, '{\n  "enabled": true\n}\n')
		fs.appendFileSync(path.join(dir, 'src', first), "\nimport frozenControl from './frozen-control.json';\nvoid frozenControl\n")
		const result = gate.checkCoverage(gate.loadContext(dir), { tsFrom: toolchain })
		const hits = result.problems.filter((p) => p.includes('frozen-control.json') && (p.includes('non-TypeScript src file') || p.includes('JS/JSON input is not separately registered')))
		const caught = hits.length >= 1 && result.id === 1
		printControl('NC-M', `src/${first} -> src/frozen-control.json`, 'check=1 JSON build-input/closure rule increments', `exactHits=${hits.length}; ${hits[0] || 'diagnostic missing'}`, caught)
		controls.push(caught)
	}
	{
		const dir = fresh('NC-N-runtime-dynamic')
		fs.appendFileSync(path.join(dir, 'src', first), '\nconst frozenRuntimeModule = require(process.env.WALLET_SIGNER_CONFIG)\n')
		const results = gateResults(gate, dir, toolchain)
		const hits = results.flatMap((r) => r.problems.map((p) => ({ id: r.id, text: p }))).filter((r) => r.id === 2 && r.text.includes(`runtime dependency target cannot be statically confirmed: ${first}:`))
		const caught = hits.length === 1
		printControl('NC-N', `src/${first}:computed-require`, 'check=2 non-static runtime dependency is reported at its source position', `exactHits=${hits.length}; ${hits[0]?.text || 'diagnostic missing'}`, caught)
		controls.push(caught)
	}
	{
		const dir = fresh('NC-O-source-link')
		const outside = path.join(tempRoot, 'fixture-NC-O-outside.ts')
		if (fs.existsSync(outside)) throw new Error('NC-O outside target already exists')
		fs.writeFileSync(outside, 'export const outside = true\n')
		fs.symlinkSync(outside, path.join(dir, 'src', 'linked.ts'))
		const result = gate.checkCoverage(gate.loadContext(dir), { tsFrom: toolchain })
		const hits = result.problems.filter((p) => p === 'project source symlink is forbidden: src/linked.ts')
		const caught = hits.length === 1 && result.id === 1
		printControl('NC-O', 'src/linked.ts -> tree-out fixture', 'check=1 rejects an external source link', `exactHits=${hits.length}`, caught)
		controls.push(caught)
	}
	{
		const expected = path.join(tempRoot, 'fixture-NC-Q-manifest.expected')
		const body = path.join(tempRoot, 'fixture-NC-Q-manifest.body')
		fs.writeFileSync(body, `${'a'.repeat(64)}  dist/src/main.js\n`)
		let error = gate.checkManifestFiles(expected, body).join('; ')
		const caught = error.includes('expected MANIFEST snapshot is missing or unreadable')
		printControl('NC-Q', 'missing release/MANIFEST.expected.sha256 snapshot', 'manifest prerequisite fails', `diagnostic=${error}`, caught)
		controls.push(caught)
	}
	{
		const expected = path.join(tempRoot, 'fixture-NC-R-manifest.expected')
		const body = path.join(tempRoot, 'fixture-NC-R-manifest.body')
		const row = `${'a'.repeat(64)}  dist/src/main.js\n`
		fs.writeFileSync(expected, `# fixed\n${row}`, { mode: 0o444 })
		fs.writeFileSync(body, `${'b'.repeat(64)}  dist/src/main.js\n`)
		const problems = gate.checkManifestFiles(expected, body)
		const caught = problems.includes('generated manifest body differs from the immutable archive-fixed expected MANIFEST')
		printControl('NC-R', 'manifest body changes exactly one SHA-256', 'immutable MANIFEST comparison rejects changed body', `diagnostic=${problems.join('; ') || 'NONE'}`, caught)
		controls.push(caught)
	}
	{
		const expected = path.join(tempRoot, 'fixture-NC-S-manifest.expected')
		const body = path.join(tempRoot, 'fixture-NC-S-manifest.body')
		const row = `${'a'.repeat(64)}  dist/src/main.js\n`
		fs.writeFileSync(expected, row, { mode: 0o444 })
		fs.writeFileSync(body, row)
		const link = path.join(tempRoot, 'fixture-NC-S-manifest-link')
		fs.symlinkSync(expected, link)
		const problems = gate.checkManifestFiles(link, body)
		const caught = problems.includes('expected MANIFEST snapshot must be an ordinary regular file, not a link')
		printControl('NC-S', 'expected MANIFEST snapshot symlink', 'manifest link is rejected', `diagnostic=${problems.join('; ') || 'NONE'}`, caught)
		controls.push(caught)
	}
	{
		const publish = path.join(tempRoot, 'fixture-NC-T-unpublished')
		fs.mkdirSync(publish)
		const expected = path.join(tempRoot, 'fixture-NC-T-expected')
		const body = path.join(tempRoot, 'fixture-NC-T-body')
		fs.writeFileSync(expected, `${'a'.repeat(64)}  dist/src/main.js\n`, { mode: 0o444 })
		fs.writeFileSync(body, `${'b'.repeat(64)}  dist/src/main.js\n`)
		const problems = gate.checkManifestFiles(expected, body)
		const caught = problems.length > 0 && fs.readdirSync(publish).length === 0
		printControl('NC-T', 'private validation fails before publish', 'published output remains empty', `manifestFails=${problems.length > 0}; publishedFiles=${fs.readdirSync(publish).length}`, caught)
		controls.push(caught)
	}
	{
		const dir = fresh('NC-F-test-closure')
		const file = path.join(dir, 'test', 'formal-leak.ts')
		if (fs.existsSync(file)) throw new Error('NC-F test closure fixture already exists')
		fs.mkdirSync(path.dirname(file), { recursive: true })
		fs.writeFileSync(file, 'export const testLeak = true\n')
		const cfgFile = path.join(dir, 'tsconfig.release.json')
		const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'))
		cfg.include = [...cfg.include, 'test/**/*.ts']
		fs.writeFileSync(cfgFile, `${JSON.stringify(cfg, null, 2)}\n`)
		const problems = gateResults(gate, dir, toolchain).flatMap((r) => r.problems)
		const hits = problems.filter((p) => p.includes('include must be') && p.includes('test/**/*.ts'))
		const caught = hits.length === 1
		printControl('NC-F1', 'tsconfig.release.json + test/formal-leak.ts', 'check=3 include-policy rule increment=1', `exactHits=${hits.length}`, caught)
		controls.push(caught)
	}
	{
		const dir = fresh('NC-F-p0-closure')
		const file = path.join(dir, 'p0', 'formal-leak.ts')
		if (fs.existsSync(file)) throw new Error('NC-F p0 closure fixture already exists')
		fs.mkdirSync(path.dirname(file), { recursive: true })
		fs.writeFileSync(file, 'export const p0Leak = true\n')
		const cfgFile = path.join(dir, 'tsconfig.release.json')
		const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'))
		cfg.include = [...cfg.include, 'p0/**/*.ts']
		fs.writeFileSync(cfgFile, `${JSON.stringify(cfg, null, 2)}\n`)
		const problems = gateResults(gate, dir, toolchain).flatMap((r) => r.problems)
		const hits = problems.filter((p) => p.includes('include must be') && p.includes('p0/**/*.ts'))
		const caught = hits.length === 1
		printControl('NC-F2', 'tsconfig.release.json + p0/formal-leak.ts', 'check=3 include-policy rule increment=1', `exactHits=${hits.length}`, caught)
		controls.push(caught)
	}
	{
		const dir = path.join(tempRoot, 'fixture-NC-F-product-test')
		fs.mkdirSync(dir)
		const src = path.join(packageDir, 'src')
		const product = path.join(dir, 'product')
		fs.mkdirSync(path.join(product, 'dist', 'src'), { recursive: true })
		fs.writeFileSync(path.join(product, 'package.json'), gate.productPackageJson(JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'))))
		fs.copyFileSync(path.join(packageDir, 'package-lock.json'), path.join(product, 'package-lock.json'))
		fs.writeFileSync(path.join(product, 'dist', 'src', 'fixture.test.js'), 'test\n')
		const problems = gate.checkProductDir(product, packageDir)
		const hits = problems.filter((p) => p.includes('unexpected file: dist/src/fixture.test.js') || p.includes('product compiled path set mismatch'))
		const caught = hits.length === 1
		printControl('NC-F3', 'product/dist/src/fixture.test.js', 'product path-set rule increment=1', `exactHits=${hits.length}; sourceExists=${fs.existsSync(src)}`, caught)
		controls.push(caught)
	}
	for (const name of fs.readdirSync(tempRoot).filter((n) => n.startsWith('fixture-'))) fs.rmSync(path.join(tempRoot, name), { recursive: true, force: true })
	return controls
}
function gitConfigEnv(home, approvedObjectStore = '') {
	return safeEnv(home, approvedObjectStore ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: approvedObjectStore } : {})
}
async function git(repo, args, env, cwd) {
	const result = await checked(GIT_BIN, [`--git-dir=${repo}`, ...args], { cwd: cwd || repo, env, category: 'isolated-git', stage: args[0], timeoutMs: CHILD_TIMEOUT_MS })
	return result
}
// 匿名读回只取原始进程结果；分类统一交给共用模块 validateRemoteRef，
// 拒因以结构化 code 前缀输出（REF_MISMATCH / REF_ABSENT / REF_UNREADABLE 等）。
async function gitRemoteReadback(remote, ref, cwd, env) {
	const remoteEnv = { ...env, GIT_CEILING_DIRECTORIES: path.dirname(cwd), GIT_ALLOW_PROTOCOL: 'https' }
	return run(GIT_BIN, ['-c', 'credential.helper=', '-c', 'http.sslVerify=true', '-c', 'http.followRedirects=false', 'ls-remote', '--exit-code', '--refs', remote, ref], { cwd, env: remoteEnv, category: 'git-ls-remote-anonymous', stage: 'anonymous-remote-readback', path: ref, timeoutMs: 60000 })
}
function remoteVerdictError(verdict) {
	return Object.assign(new Error(`${verdict.code}: ${verdict.message}`), { code: verdict.code })
}
async function gitRemote(remote, ref, expectedOid, cwd, env) {
	const verdict = validateRemoteRef({ remote, ref, expectedOid }, await gitRemoteReadback(remote, ref, cwd, env))
	if (!verdict.ok) throw remoteVerdictError(verdict)
	return verdict.actualOid
}
async function main(argv) {
	const args = parseArgs(argv)
	const repo = findWorktreeRoot(process.cwd())
	const storage = gitStorage(repo)
	assertSafeObjectTree(storage.objects)
	const worktrees = enumerateWorktrees(repo, storage.common)
	const baseCandidate = args.work ? path.resolve(args.work) : path.join(os.tmpdir(), `wallet-signer-frozen-${process.pid}-${Date.now()}`)
	const cacheCandidate = process.env.npm_config_cache ? path.resolve(process.env.npm_config_cache) : path.join(baseCandidate, 'checker-run', 'npm-cache')
	const configuredNpmCache = assertOwnedTreeOut(cacheCandidate, worktrees, 'npm_config_cache')
	const defaultUserNpm = path.resolve(os.homedir(), '.npm')
	if (within(configuredNpmCache, defaultUserNpm)) throw new Error('npm_config_cache must not use the user ~/.npm cache')
	if (fs.existsSync(configuredNpmCache)) {
		const cacheStat = fs.lstatSync(configuredNpmCache)
		if (!cacheStat.isDirectory() || cacheStat.isSymbolicLink()) throw new Error('npm_config_cache must be an ordinary directory')
	}
	const base = assertOwnedTreeOut(baseCandidate, worktrees, '--work', Boolean(args.work))
	if (!args.work) fs.mkdirSync(base, { recursive: false })
	activeBase = base
	activeBaseCreated = !args.work
	const envRoot = path.join(base, 'git-home')
	fs.mkdirSync(envRoot)
	fs.writeFileSync(path.join(envRoot, 'gitconfig-empty'), '')
	const env = gitConfigEnv(envRoot, storage.objects)
	const isolatedRepo = await prepareIsolatedGitRepo(base, storage, env)
	const commitType = (await git(isolatedRepo, ['cat-file', '-t', args.commit], env)).toString('utf8').trim()
	if (commitType !== 'commit') throw new Error(`requested OID is not directly a commit object: type=${commitType || 'missing'}`)
	const commitBytes = await git(isolatedRepo, ['cat-file', 'commit', args.commit], env)
	if (objectOid('commit', commitBytes) !== args.commit) throw new Error('requested commit object bytes do not hash to the requested OID')
	const commitTreeLine = /^tree ([0-9a-f]{40})$/m.exec(commitBytes.toString('utf8'))
	if (!commitTreeLine) throw new Error('commit object has no direct tree header')
	const checkerBytes = fs.readFileSync(__filename)
	const frozenChecker = await git(isolatedRepo, ['show', `${args.commit}:${CHECKER_REL}`], env)
	if (!checkerBytes.equals(frozenChecker)) throw new Error('checker bytes differ from the requested commit')
	const frozenRegistryBytes = await git(isolatedRepo, ['show', `${args.commit}:${PKG_REL}/release-gate/exclusion-list.json`], env)
	const frozenRegistry = JSON.parse(frozenRegistryBytes.toString('utf8'))
	const approved = (frozenRegistry.registeredRemotes || []).filter((row) => row && row.url).map((row) => row.url)
	if (!approved.includes(args.remote)) throw new Error(`unregistered remote rejected: ${args.remote}`)
	if (!/\.git$/.test(args.remote) || !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git$/.test(args.remote)) throw new Error('registered remote must be a public HTTPS GitHub repository URL')
	const refCheck = await git(isolatedRepo, ['check-ref-format', args.ref], env)
	if (!refCheck) throw new Error(`invalid Git branch ref: ${args.ref}`)
	// 联网前预检：非完整 refs/heads（如 tag）及非登记远端在共用模块内即拒绝，不进入传输。
	const preflight = validateRemoteRef({ remote: args.remote, ref: args.ref, expectedOid: args.commit }, null)
	if (preflight.code === REF_CODES.INVALID || preflight.code === REF_CODES.UNREGISTERED) throw remoteVerdictError(preflight)

	const remoteHome = path.join(base, 'remote-home')
	fs.mkdirSync(remoteHome)
	fs.writeFileSync(path.join(remoteHome, 'gitconfig-empty'), '')
	const remoteEnv = safeEnv(remoteHome, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '' })
	const totalStarted = Date.now()
	let handoff = path.join(base, 'checker-run')
	let createdBase = !args.work
	let overallFailure = ''
	overallTimer = setTimeout(() => {
		overallTimedOut = true
		for (const child of active) terminateTree(child)
	}, TOTAL_TIMEOUT_MS)
	try {
		fs.mkdirSync(handoff)
		const refSha = await gitRemote(args.remote, args.ref, args.commit, remoteHome, remoteEnv)
		say(`CHECKER_VERSION=${CHECKER_VERSION} remote=${args.remote} full-ref=${args.ref} OID=${args.commit}`)
		const commitTree = (await git(isolatedRepo, ['rev-parse', `${args.commit}^{tree}`], env)).toString('utf8').trim()
		if (commitTree !== commitTreeLine[1]) throw new Error('commit tree header differs from the resolved commit tree; object replacement or repository corruption suspected')
		const tree = parseTree(await git(isolatedRepo, ['ls-tree', '-r', '-z', '--full-tree', args.commit], env))
		const archiveRoot = args.archiveRoot ? path.resolve(args.archiveRoot) : path.join(handoff, 'archive')
		if (args.archiveRoot) {
			const canonicalArchive = assertOwnedTreeOut(archiveRoot, worktrees, '--archive-root')
			if (!fs.statSync(canonicalArchive).isDirectory()) throw new Error('--archive-root is not a directory')
		} else {
			fs.mkdirSync(archiveRoot)
			const tar = await checked(GIT_BIN, [`--git-dir=${isolatedRepo}`, 'archive', '--format=tar', args.commit], { cwd: remoteHome, env, category: 'isolated-git-archive', stage: 'archive-export', timeoutMs: 120000 })
			fs.writeFileSync(path.join(handoff, 'source.tar'), tar)
			await checked(TAR_BIN, ['-xf', path.join(handoff, 'source.tar'), '-C', archiveRoot], { cwd: handoff, env, category: 'tar-extract', stage: 'archive-extract', timeoutMs: 120000 })
		}
		const compared = verifyArchiveTree(tree, archiveRoot)
		const treeHash = archiveDigest(tree)
		say(`archive-tree=PASS files=${compared} commit-tree=${commitTree} tree-summary-sha256=${treeHash}`)
		const archivePkg = path.join(archiveRoot, PKG_REL)
		const archiveChecker = fs.readFileSync(path.join(archiveRoot, CHECKER_REL))
		if (!checkerBytes.equals(archiveChecker)) throw new Error('running checker bytes differ from the validated archive')
		const registryBytes = fs.readFileSync(path.join(archivePkg, 'release-gate', 'exclusion-list.json'))
		const registry = JSON.parse(registryBytes.toString('utf8'))
		if (!registryBytes.equals(frozenRegistryBytes)) throw new Error('archive registry differs from the commit object')
		const expectedManifest = path.join(archivePkg, 'release', 'MANIFEST.expected.sha256')
		let expectedManifestSummary = 'absent (formal build will fail closed)'
		let expectedManifestStat = null
		try { expectedManifestStat = fs.lstatSync(expectedManifest) } catch (e) { if (e.code !== 'ENOENT') throw e }
		if (expectedManifestStat && (!expectedManifestStat.isFile() || expectedManifestStat.isSymbolicLink())) throw new Error('release/MANIFEST.expected.sha256 must be an archive-contained regular file')
		if (expectedManifestStat) {
			const manifestBytes = fs.readFileSync(expectedManifest)
			const manifestCopy = path.join(handoff, 'MANIFEST.expected.sha256.readonly')
			fs.writeFileSync(manifestCopy, manifestBytes, { mode: 0o444, flag: 'wx' })
			expectedManifestSummary = `sha256=${sha256(manifestBytes)} bytes=${manifestBytes.length}`
		}
		const gate = require(path.join(archivePkg, 'release-gate', 'gate.cjs'))
		const installSourceProblems = gate.checkInstallSources(archivePkg)
		if (installSourceProblems.length) throw new Error(`npm install source preflight failed before npm ci: ${installSourceProblems.join('; ')}`)
		say(`npm-install-source-preflight=PASS packages=${Object.keys(JSON.parse(fs.readFileSync(path.join(archivePkg, 'package-lock.json'), 'utf8')).packages || {}).length - 1}`)
		const toolchain = path.join(handoff, 'npm-ci-toolchain')
		fs.mkdirSync(toolchain)
		for (const name of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(archivePkg, name), path.join(toolchain, name), fs.constants.COPYFILE_EXCL)
		const lockHash = sha256(fs.readFileSync(path.join(archivePkg, 'package-lock.json')))
		const npmCache = configuredNpmCache
		fs.mkdirSync(npmCache, { recursive: true, mode: 0o700 })
		const cacheOwner = fs.statSync(npmCache)
		if (typeof process.getuid === 'function' && cacheOwner.uid !== process.getuid()) throw new Error(`npm_config_cache owner mismatch: ${npmCache}`)
		const npmEnv = safeEnv(path.join(handoff, 'npm-home'), {
			npm_config_cache: npmCache,
			npm_config_registry: 'https://registry.npmjs.org/',
			npm_config_userconfig: path.join(handoff, 'npmrc-empty'),
			npm_config_globalconfig: path.join(handoff, 'npmrc-empty'),
		})
		fs.mkdirSync(npmEnv.HOME)
		fs.writeFileSync(npmEnv.npm_config_userconfig, '')
		const nodeVersion = (await checked(process.execPath, ['--version'], { cwd: toolchain, env: npmEnv, category: 'node-version', stage: 'toolchain-version' })).toString('utf8').trim()
		const npmVersion = (await checked(NPM_BIN, ['--version'], { cwd: toolchain, env: npmEnv, category: 'npm-version', stage: 'toolchain-version' })).toString('utf8').trim()
		await checked(NPM_BIN, ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org/'], { cwd: toolchain, env: npmEnv, category: 'npm-ci', stage: 'lockfile-install', timeoutMs: 900000, path: 'packages/wallet-signer/package-lock.json' })
		const lockObject = JSON.parse(fs.readFileSync(path.join(archivePkg, 'package-lock.json'), 'utf8'))
		const lockedEntry = lockObject.packages?.['node_modules/typescript']
		if (!lockedEntry) throw new Error('frozen lockfile is missing the TypeScript package entry')
		const tsPackagePath = path.join(toolchain, 'node_modules', 'typescript', 'package.json')
		const installed = JSON.parse(fs.readFileSync(tsPackagePath, 'utf8')).version
		const attestationFile = path.join(handoff, 'npm-ci-attestation.json')
		const installAttestation = {
			schemaVersion: 1,
			lockfileSha256: lockHash,
			packageSha256: sha256(fs.readFileSync(path.join(archivePkg, 'package.json'))),
			typescriptVersion: installed,
			typescriptTreeSha256: treeDigest(path.dirname(tsPackagePath)),
			resolved: lockedEntry.resolved,
			integrity: lockedEntry.integrity,
		}
		fs.writeFileSync(attestationFile, `${JSON.stringify(installAttestation, null, 2)}\n`, { mode: 0o400, flag: 'wx' })
		const verifiedToolchain = validateNpmCiInstall(toolchain, archivePkg, attestationFile)
		const locked = verifiedToolchain.locked
		const checkerSha = sha256(checkerBytes)
		say(`manifest schemaVersion=${registry.schemaVersion} sha256=${sha256(registryBytes)}`)
		say(`lockfile sha256=${lockHash} install=npm-ci result=PASS npm-cache=${npmCache} node=${nodeVersion} npm=${npmVersion} typescript.locked=${locked} installed=${installed} npm-integrity=${verifiedToolchain.integrity} typescript-tree-sha256=${verifiedToolchain.treeSha256}`)
		say(`expected-MANIFEST ${expectedManifestSummary}`)
		const gatePackage = path.join(handoff, 'gate-package')
		copyPackage(archivePkg, gatePackage)
		const gateResults = gate.runAll(gatePackage, { tsFrom: toolchain })
		gate.printResults(gateResults, '[frozen-gate]')
		const gatePass = allPass(gateResults)
		const frozenSource = path.join(archivePkg, 'release-gate', 'frozen-source-check.cjs')
		const sourceWork = path.join(handoff, 'frozen-source-work')
		fs.mkdirSync(sourceWork)
		const frozenRun = await run(process.execPath, [frozenSource, archiveRoot, '--work', sourceWork, '--toolchain', toolchain], { cwd: repo, env, category: 'frozen-source-check', stage: 'source-gate', timeoutMs: 900000, path: 'packages/wallet-signer' })
		const frozenOut = `${frozenRun.stdout.toString('utf8')}${frozenRun.stderr.toString('utf8')}`
		if (frozenOut) process.stdout.write(frozenOut.endsWith('\n') ? frozenOut : `${frozenOut}\n`)
		const sourcePass = !frozenRun.timedOut && frozenRun.status === 0 && /\[frozen-source-check\] RESULT: PASS\s*$/.test(frozenOut)
		fs.rmSync(sourceWork, { recursive: true, force: true })
		say(`frozen-source-check=${sourcePass ? 'PASS' : 'FAIL'} exit=${frozenRun.status} signal=${frozenRun.signal || 'none'}`)
		const acceptanceScript = path.join(archivePkg, 'release-gate', 'tests', 'frozen-qa-check-selftest.cjs')
		const acceptanceRun = await run(process.execPath, [acceptanceScript], { cwd: repo, env, category: 'checker-acceptance-selftest', stage: '662-file-hang-mode-and-repin-tests', timeoutMs: 300000, path: 'release-gate/tests/frozen-qa-check-selftest.cjs' })
		const acceptanceOut = `${acceptanceRun.stdout.toString('utf8')}${acceptanceRun.stderr.toString('utf8')}`
		if (acceptanceOut) process.stdout.write(acceptanceOut.endsWith('\n') ? acceptanceOut : `${acceptanceOut}\n`)
		const acceptancePass = !acceptanceRun.timedOut && acceptanceRun.status === 0 && /\[checker-selftest\] RESULT PASS\s*$/.test(acceptanceOut)
		say(`checker-acceptance-selftest=${acceptancePass ? 'PASS' : 'FAIL'} exit=${acceptanceRun.status} signal=${acceptanceRun.signal || 'none'}`)
		const internalPass = (await runInternalControls({ packageDir: gatePackage, toolchain, gate, registry, tempRoot: handoff, args, repo, env, remoteHome, remoteEnv, archivePkg, attestationFile })).every(Boolean)
		const afterCount = verifyArchiveTree(tree, archiveRoot)
		const afterTreeHash = archiveDigest(tree)
		const handoffPass = afterCount === compared && afterTreeHash === treeHash
		say(`handoff-tree recheck=${handoffPass ? 'PASS' : 'FAIL'} files=${afterCount} tree-summary-sha256=${afterTreeHash}`)
		fs.writeFileSync(path.join(handoff, 'handoff.tree.sha256'), `${treeHash}\n`, { flag: 'wx' })
		say(`CHECKER_SHA256=${checkerSha} checker-exclusion=packages/wallet-signer/${path.basename(__filename)}`)
		const pass = gatePass && sourcePass && acceptancePass && internalPass && handoffPass
		keepHandoff = pass
		say(`elapsedMs=${Date.now() - totalStarted}`)
		printFinal(pass)
		process.exitCode = pass ? 0 : 1
	} catch (error) {
		overallFailure = overallTimedOut ? `overall hard timeout after ${TOTAL_TIMEOUT_MS}ms` : error.message
		process.stderr.write(`[frozen-qa] ERROR: ${overallFailure}\n`)
		printFinal(false)
		process.exitCode = 1
	} finally {
		clearTimeout(overallTimer)
		try { fs.rmSync(remoteHome, { recursive: true, force: true }) } catch { /* cleanup is best effort */ }
		try { fs.rmSync(envRoot, { recursive: true, force: true }) } catch { /* cleanup is best effort */ }
		if (createdBase) fs.rmSync(base, { recursive: true, force: true })
		else if (!keepHandoff) fs.rmSync(handoff, { recursive: true, force: true })
		activeBase = ''
	}
}
function printFinal(pass) {
	if (finalResultPrinted) return
	finalResultPrinted = true
	say(`RESULT ${pass ? 'PASS' : 'FAIL'}`)
}

if (require.main === module) {
	main(process.argv.slice(2)).catch((error) => {
		process.stderr.write(`[frozen-qa] ERROR: ${error.message}\n`)
		if (activeBase) {
			try {
				if (activeBaseCreated) fs.rmSync(activeBase, { recursive: true, force: true })
				else for (const name of ['git-home', 'remote-home', 'checker-run']) fs.rmSync(path.join(activeBase, name), { recursive: true, force: true })
			} catch { /* best-effort cleanup after setup failure */ }
			activeBase = ''
		}
		printFinal(false)
		process.exitCode = 1
	})
}
module.exports = { CHECKER_VERSION, run, safeEnv, parseTree, verifyArchiveTree, objectBlobOid, objectOid, archiveDigest, validateNpmCiInstall, treeDigest }
