#!/usr/bin/env node
'use strict'
// LOCAL INTEGRATION 驱动（P6：自正式入口拆出的负控）。
// 只用于本地集成验证：全部输出带 LOCAL INTEGRATION 标签，不是正式证明，不得作为发布凭据。
// 正式入口 frozen-qa-check.cjs 不再对自身派生子进程做这些控制。
// 用法：node release-gate/tests/qcsr3-acceptance.cjs --repo <已提交且干净的工作树根> [--mutate NC-D1-absent]
// --mutate 仅用于单点变异取证：把对应控制的输入换成会令其应当失败的值，应看到红；去掉该参数后应转绿。

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const CHECKER = path.resolve(__dirname, '..', '..', 'frozen-qa-check.cjs')
const REPORT_CONTRACT = path.resolve(__dirname, '..', 'report-contract.cjs')
const COUNT_DIAG = path.resolve(__dirname, '..', 'count-diag.cjs')
const CHECKER_REL = 'packages/wallet-signer/frozen-qa-check.cjs'
const REGISTRY_REL = 'packages/wallet-signer/release-gate/exclusion-list.json'
const say = (s) => process.stdout.write(`[qcsr6-acceptance] ${s}\n`)

function parseArgv(argv) {
	const opts = { repo: process.cwd(), mutate: '', positive: false, judges: false }
	for (let i = 0; i < argv.length; i += 1) {
		const key = argv[i]
		if (key === '--positive') { opts.positive = true; continue }
		if (key === '--judges') { opts.judges = true; continue }
		const value = argv[i + 1]
		if (value === undefined) throw new Error(`missing value for ${key}`)
		if (key === '--repo') opts.repo = path.resolve(value)
		else if (key === '--mutate') opts.mutate = value
		else throw new Error(`unknown option ${key}`)
		i += 1
	}
	return opts
}

// 与 frozen-qa-check.cjs 的 GIT_BIN 相同（P1 固定绝对路径）；驱动自持常量，避免依赖入口导出。
const GIT_BIN = '/usr/bin/git'
const checker = require(CHECKER)
const { runEntry, assertFixedToolsPresent } = checker

function gitOut(repo, args) {
	const r = spawnSync(GIT_BIN, ['-C', repo, ...args], { encoding: 'utf8', timeout: 60000 })
	if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${String(r.stderr).trim()}`)
	return String(r.stdout).trim()
}

function raw(status, stdout, stderr = '') {
	return { status, signal: null, stdout, stderr: Buffer.from(stderr), error: '', timedOut: false, elapsed: 0 }
}

// 在 captureRun 内执行入口，收集其标准输出与标准错误，避免泄漏到驱动自身输出之外。
async function captureRun(fn) {
	const chunks = []
	const origOut = process.stdout.write
	const origErr = process.stderr.write
	process.stdout.write = (c) => { chunks.push(String(c)); return true }
	process.stderr.write = (c) => { chunks.push(String(c)); return true }
	try {
		const code = await fn()
		return { code, out: chunks.join('') }
	} finally {
		process.stdout.write = origOut
		process.stderr.write = origErr
	}
}

function cliRun(args, cwd) {
	const r = spawnSync(process.execPath, [...args], { cwd, encoding: 'utf8', timeout: 120000 })
	return { code: r.status, timedOut: r.error?.code === 'ETIMEDOUT', out: `${r.stdout || ''}${r.stderr || ''}` }
}

// 判分单测：直接检验 release-gate/count-diag.cjs 的计数口径，不运行检查器；另以静态断言确认检查器不再导出 countDiag。
// 每个用例给出期望判定：计数恰为 1 判 PASS（已捕获），其余判 FAIL（未捕获）。
function runJudges() {
	const { countDiag } = require('../count-diag.cjs')
	const row = (id, text) => ({ id, text })
	const adminTarget = 'known test hook outside a marker: src/adminServer.ts:'
	const runtimeTarget = 'runtime dependency target cannot be statically confirmed: src/adminServer.ts:'
	const cases = [
		['NC-A real gate row counts exactly one', countDiag([row(1, 'known test hook outside a marker: src/adminServer.ts:177: const x = 1')], 1, adminTarget), 'PASS'],
		['NC-A old text without src prefix counts zero', countDiag([row(1, 'known test hook outside a marker: adminServer.ts:177: const x = 1')], 1, adminTarget), 'FAIL'],
		['NC-A duplicate row counts two', countDiag([row(1, 'known test hook outside a marker: src/adminServer.ts:177: a'), row(1, 'known test hook outside a marker: src/adminServer.ts:178: b')], 1, adminTarget), 'FAIL'],
		['NC-A other path counts zero', countDiag([row(1, 'known test hook outside a marker: src/alerts.ts:12: x')], 1, adminTarget), 'FAIL'],
		['NC-N real gate row counts exactly one', countDiag([row(2, 'runtime dependency target cannot be statically confirmed: src/adminServer.ts:9')], 2, runtimeTarget), 'PASS'],
		['NC-N old text without src prefix counts zero', countDiag([row(2, 'runtime dependency target cannot be statically confirmed: adminServer.ts:9')], 2, runtimeTarget), 'FAIL'],
		['NC-A cross-id row with the target text is not counted for id 1', countDiag([row(2, 'known test hook outside a marker: src/adminServer.ts:177: const x = 1')], 1, adminTarget), 'FAIL'],
	]
	let failed = 0
	for (const [name, count, want] of cases) {
		const verdict = count === 1 ? 'PASS' : 'FAIL'
		const ok = verdict === want
		if (!ok) failed += 1
		say(`JUDGE ${name} location=countDiag expected=verdict ${want} actual=count=${count} verdict=${verdict} ${ok ? 'PASS' : 'FAIL'}`)
	}
	const leaked = Object.prototype.hasOwnProperty.call(checker, 'countDiag')
	if (leaked) failed += 1
	say(`JUDGE static checker exports no countDiag location=frozen-qa-check.cjs expected=countDiag not exported actual=countDiag exported=${leaked} ${leaked ? 'FAIL' : 'PASS'}`)
	say(`JUDGES RESULT ${failed === 0 ? 'PASS' : 'FAIL'} cases=${cases.length} failed=${failed}`)
	return failed === 0 ? 0 : 1
}

async function main(argv) {
	const opts = parseArgv(argv)
	if (opts.judges) return runJudges()
	if (typeof runEntry !== 'function') {
		say('LOCAL INTEGRATION seam missing: frozen-qa-check.cjs exports no runEntry')
		say('LOCAL INTEGRATION RESULT FAIL')
		return 1
	}
	const head = gitOut(opts.repo, ['rev-parse', '--verify', 'HEAD^{commit}'])
	const parent = gitOut(opts.repo, ['rev-parse', '--verify', 'HEAD~1^{commit}'])
	const branch = gitOut(opts.repo, ['symbolic-ref', '--short', 'HEAD'])
	const ref = `refs/heads/${branch}`
	const headChecker = spawnSync(GIT_BIN, ['-C', opts.repo, 'show', `${head}:${CHECKER_REL}`], { timeout: 60000 })
	if (headChecker.status !== 0 || !headChecker.stdout.equals(fs.readFileSync(CHECKER))) throw new Error('precondition: worktree checker bytes differ from HEAD; commit before running')
	const registry = JSON.parse(gitOut(opts.repo, ['show', `${head}:${REGISTRY_REL}`]))
	const remote = (registry.registeredRemotes || []).find((row) => row && row.url).url
	say(`LOCAL INTEGRATION CHECKER_VERSION=${checker.CHECKER_VERSION} head=${head} parent=${parent} ref=${ref} remote=${remote} mutate=${opts.mutate || 'none'}`)
	process.chdir(opts.repo)

	if (opts.positive) {
		// 正向：请求 HEAD 且读回同 OID。只替换匿名读回传输为本地仓 ls-remote（测试传输边界），
		// 归档、锁装、门禁、源码检查、内部控制仍走真实入口。结果只打 LOCAL INTEGRATION 标签。
		const localReadback = async (_remote, requestedRef) => {
			const r = spawnSync(GIT_BIN, ['ls-remote', '--exit-code', '--refs', opts.repo, requestedRef], { timeout: 120000 })
			return { status: r.status, signal: r.signal, stdout: r.stdout || Buffer.alloc(0), stderr: r.stderr || Buffer.alloc(0), error: r.error ? r.error.message : '', timedOut: r.error?.code === 'ETIMEDOUT', elapsed: 0 }
		}
		const work = fs.mkdtempSync(path.join(os.tmpdir(), 'qcsr6-positive-'))
		try {
			const run = await captureRun(() => runEntry([head, '--remote', remote, '--ref', ref, '--work', work], { readRemote: localReadback }))
			process.stdout.write(run.out)
			const pass = run.code === 0 && run.out.includes('[frozen-qa] RESULT PASS') && run.out.includes('LOCAL INTEGRATION') && run.out.includes('archive-tree=PASS')
			say(`NC-D-POS location=main-entry ${ref} requested=${head} readback=${head} expected=RESULT PASS with same-OID readback actual=code=${run.code}; result=${run.out.includes('[frozen-qa] RESULT PASS') ? 'PASS' : 'NOT-PASS'}; archive=${run.out.includes('archive-tree=PASS')} ${pass ? 'PASS' : 'FAIL'}`)
			say(`LOCAL INTEGRATION RESULT ${pass ? 'PASS' : 'FAIL'}`)
			return pass ? 0 : 1
		} catch (error) {
			say(`NC-D-POS threw=${error.message}`)
			say('LOCAL INTEGRATION RESULT FAIL')
			return 1
		} finally {
			fs.rmSync(work, { recursive: true, force: true })
		}
	}

	const results = []
	const record = (id, target, expected, pass, actual) => {
		results.push(pass)
		say(`${id} location=${target} expected=${expected} actual=${actual} ${pass ? 'PASS' : 'FAIL'}`)
	}
	const adapters = {
		other: async (_remote, requestedRef) => raw(0, Buffer.from(`${parent}\t${requestedRef}\n`)),
		absent: async () => raw(2, Buffer.alloc(0)),
		unreadable: async () => raw(128, Buffer.alloc(0), 'fatal: simulated remote failure'),
	}

	// 同一仓内两个真实 commit：请求 HEAD，适配器对已登记 ref 返回 HEAD~1；入口须在归档前以 REF_* 拒绝。
	async function injectedCase(id, target, adapterKey, expectedDiag, diagnosisLabel) {
		const work = fs.mkdtempSync(path.join(os.tmpdir(), `qcsr6-${id.toLowerCase()}-`))
		try {
			const readRemote = adapters[adapterKey]
			const run = await captureRun(() => runEntry([head, '--remote', remote, '--ref', ref, '--work', work], { readRemote }))
			const pass = run.code === 1 && run.out.includes(expectedDiag) && run.out.includes('[frozen-qa] RESULT FAIL') && !run.out.includes('archive-tree=PASS') && run.out.includes('LOCAL INTEGRATION')
			record(id, target, diagnosisLabel, pass, `code=${run.code}; diagnostic=${run.out.includes(expectedDiag) ? expectedDiag : 'MISSING'}; archiveReached=${run.out.includes('archive-tree=PASS')}`)
		} catch (error) {
			record(id, target, diagnosisLabel, false, `threw=${error.message}`)
		} finally {
			fs.rmSync(work, { recursive: true, force: true })
		}
	}

	const mismatchKey = opts.mutate === 'NC-D1-absent' ? 'absent' : 'other'
	await injectedCase('NC-D1', `main-entry ${ref} requested=${head} readback=${parent}`, mismatchKey, `REF_MISMATCH: remote ref mismatch: ${ref} expected ${head}, got ${parent}`, 'REF_MISMATCH before archive')
	await injectedCase('NC-D2', `main-entry ${ref} readback=absent`, 'absent', `REF_ABSENT: remote ref missing: ${ref}`, 'REF_ABSENT before archive')
	await injectedCase('NC-D3', `main-entry ${ref} readback=unreadable`, 'unreadable', `REF_UNREADABLE: remote ref unreadable: ${ref}`, 'REF_UNREADABLE before archive')

	{
		const work = fs.mkdtempSync(path.join(os.tmpdir(), 'qcsr6-nc-u-'))
		try {
			const r = cliRun([CHECKER, head, '--remote', opts.repo, '--ref', ref, '--work', work], opts.repo)
			const expected = `unregistered remote rejected: ${opts.repo}`
			record('NC-U', `public CLI remote=${opts.repo}`, 'local repository URL rejected before ls-remote', r.code === 1 && !r.timedOut && r.out.includes(expected) && r.out.includes('RESULT FAIL'), `exit=${r.code}; exactReject=${r.out.includes(expected)}`)
		} finally {
			fs.rmSync(work, { recursive: true, force: true })
		}
	}
	{
		const work = fs.mkdtempSync(path.join(os.tmpdir(), 'qcsr6-nc-e2-'))
		try {
			const r = cliRun([CHECKER, head, '--remote', remote, '--ref', ref, '--work', work, '--toolchain', path.join(os.tmpdir(), 'qcsr6-no-such-toolchain')], opts.repo)
			record('NC-E2', 'public CLI --toolchain external dir', 'formal entry refuses caller-supplied toolchain', r.code === 1 && !r.timedOut && r.out.includes('unknown option or missing value --toolchain') && r.out.includes('RESULT FAIL'), `exit=${r.code}; exactReject=${r.out.includes('unknown option or missing value --toolchain')}`)
		} finally {
			fs.rmSync(work, { recursive: true, force: true })
		}
	}
	{
		const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'qcsr6-nc-h-'))
		const work = fs.mkdtempSync(path.join(os.tmpdir(), 'qcsr6-nc-h-work-'))
		try {
			// 副本须能加载同目录的共用模块，否则会先在 require 处失败而非字节校验处失败。
			fs.mkdirSync(path.join(copy, 'release-gate'))
			fs.copyFileSync(REPORT_CONTRACT, path.join(copy, 'release-gate', 'report-contract.cjs'))
			fs.copyFileSync(COUNT_DIAG, path.join(copy, 'release-gate', 'count-diag.cjs'))
			const mutated = path.join(copy, 'frozen-qa-check.cjs')
			fs.writeFileSync(mutated, `${fs.readFileSync(CHECKER, 'utf8')}\n// one-byte checker drift\n`)
			const r = cliRun([mutated, head, '--remote', remote, '--ref', ref, '--work', work], opts.repo)
			record('NC-H', 'public CLI one-byte isolated copy of frozen-qa-check.cjs', 'byte drift refused before remote query', r.code === 1 && !r.timedOut && r.out.includes('checker bytes differ from the requested commit') && r.out.includes('RESULT FAIL'), `exit=${r.code}; exactReject=${r.out.includes('checker bytes differ from the requested commit')}`)
		} finally {
			fs.rmSync(copy, { recursive: true, force: true })
			fs.rmSync(work, { recursive: true, force: true })
		}
	}
	{
		let missingDiag = ''
		let defaultOk = false
		try { assertFixedToolsPresent([['/nonexistent/qcsr6-tool', fs.constants.X_OK]]) } catch (e) { missingDiag = e.message }
		try { assertFixedToolsPresent(); defaultOk = true } catch { defaultOk = false }
		record('FIXED-TOOLS', 'fixed absolute git/tar/npm paths', 'missing fixed tool fails closed; installed fixed tools pass', missingDiag.includes('fixed tool missing: /nonexistent/qcsr6-tool') && defaultOk, `missingDiag=${missingDiag || 'NONE'}; defaultOk=${defaultOk}`)
	}

	const pass = results.length > 0 && results.every(Boolean)
	say(`LOCAL INTEGRATION controls=${results.length} passed=${results.filter(Boolean).length}`)
	say(`LOCAL INTEGRATION RESULT ${pass ? 'PASS' : 'FAIL'}`)
	return pass ? 0 : 1
}

if (require.main === module) {
	main(process.argv.slice(2)).then((code) => { process.exitCode = code }, (error) => {
		process.stderr.write(`[qcsr6-acceptance] ERROR: ${error.message}\n`)
		process.exitCode = 1
	})
}
module.exports = { parseArgv }
