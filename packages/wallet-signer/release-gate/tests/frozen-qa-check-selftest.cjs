#!/usr/bin/env node
'use strict'
// Test-only driver. The formal checker has no local/QA bypass; these fixtures exercise its bounded process and tree helpers.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync, spawnSync } = require('node:child_process')
const checker = require('../../frozen-qa-check.cjs')

const BASELINE_COMMIT = '9ca8e8339e38861bc1087d94f00c79a67da5f646'
const EXPECTED_BASELINE_FILES = 662
const runGit = (repo, args, encoding = 'buffer') => execFileSync('git', ['-C', repo, ...args], {
	encoding,
	timeout: 120000,
	maxBuffer: 128 * 1024 * 1024,
	stdio: ['ignore', 'pipe', 'pipe'],
	env: {
		PATH: process.env.PATH || '/usr/bin:/bin',
		HOME: os.tmpdir(),
		GIT_CONFIG_NOSYSTEM: '1',
		GIT_CONFIG_GLOBAL: '/dev/null',
		GIT_CONFIG_SYSTEM: '/dev/null',
		GIT_NO_REPLACE_OBJECTS: '1',
		GIT_TERMINAL_PROMPT: '0',
	},
})

async function main() {
	const pkg = path.resolve(__dirname, '../..')
	const repo = runGit(pkg, ['rev-parse', '--show-toplevel'], 'utf8').trim()
	const roots = runGit(repo, ['worktree', 'list', '--porcelain'], 'utf8').split(/\r?\n/).filter((x) => x.startsWith('worktree ')).map((x) => path.resolve(x.slice(9)))
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-signer-check-selftest-'))
	assert.equal(fs.statSync(temp).uid, typeof process.getuid === 'function' ? process.getuid() : fs.statSync(temp).uid)
	for (const root of roots) {
		const rel = path.relative(root, temp)
		assert(!(rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))), `test root must be outside worktrees: ${root}`)
	}
	let passed = 0
	const check = (label, fn) => {
		fn()
		passed += 1
		process.stdout.write(`[checker-selftest] PASS ${label}\n`)
	}
	try {
		const tarFile = path.join(temp, 'baseline.tar')
		const archive = path.join(temp, 'baseline')
		fs.mkdirSync(archive)
		const tar = runGit(repo, ['archive', '--format=tar', BASELINE_COMMIT])
		fs.writeFileSync(tarFile, tar)
		execFileSync('tar', ['-xf', tarFile, '-C', archive], { timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] })
		const expected = checker.parseTree(runGit(repo, ['ls-tree', '-r', '-z', '--full-tree', BASELINE_COMMIT]))
		const baselineGate = require(path.join(archive, 'packages/wallet-signer/release-gate/gate.cjs'))
		const baselinePkg = path.join(archive, 'packages/wallet-signer')
		const repinBefore = baselineGate.checkPins(baselinePkg)
		process.stdout.write(`[repin-before] 0 release-gate pins: ${repinBefore.summary} ${repinBefore.problems.length ? 'FAIL' : 'PASS'}\n`)
		assert.equal(repinBefore.problems.length, 0, repinBefore.problems.join('; '))
		const oldNotes = path.join(baselinePkg, 'release', 'RELEASE-NOTES.txt')
		const oldNotesBytes = fs.readFileSync(oldNotes)
		fs.appendFileSync(oldNotes, '\nrepin negative control\n')
		const repinStale = baselineGate.checkPins(baselinePkg)
		process.stdout.write(`[repin-stale] 0 release-gate pins: ${repinStale.summary} ${repinStale.problems.length ? 'FAIL' : 'PASS'}\n`)
		for (const problem of repinStale.problems) process.stdout.write(`    - ${problem}\n`)
		assert.ok(repinStale.problems.some((p) => p.includes('pin mismatch: release/RELEASE-NOTES.txt')))
		fs.writeFileSync(oldNotes, oldNotesBytes)
		const currentGate = require(path.join(pkg, 'release-gate/gate.cjs'))
		const repinAfter = currentGate.checkPins(pkg)
		process.stdout.write(`[repin-after] 0 release-gate pins: ${repinAfter.summary} ${repinAfter.problems.length ? 'FAIL' : 'PASS'}\n`)
		assert.equal(repinAfter.problems.length, 0, repinAfter.problems.join('; '))
		for (const [file, expectedSha] of [
			['packages/wallet-signer/src/txManager.ts', 'fc3a3e08bbd35a1aa7448b93e2a12b69b9d6a3bfb9992d8e47193ac5ca2ac6f8'],
			['packages/wallet-signer/src/pmLabInitialGas.ts', '14088c769145bdfd69345b2088f8993c6c3ebe5258db85839e20add89fe812d8'],
		]) {
			const rawBlob = runGit(repo, ['show', `439da056e501398369837fe4b8808faf01ec9e12:${file}`])
			const actualSha = require('node:crypto').createHash('sha256').update(rawBlob).digest('hex')
			process.stdout.write(`[baseline-blob-sha256] commit=439da056e501398369837fe4b8808faf01ec9e12 path=${file} sha256=${actualSha} ${actualSha === expectedSha ? 'PASS' : 'FAIL'}\n`)
			assert.equal(actualSha, expectedSha, `${file} original blob SHA-256 mismatch`)
		}
		let archiveElapsedMs = 0
		check('full 662-file clean archive matches one ls-tree enumeration', () => {
			assert.equal(expected.size, EXPECTED_BASELINE_FILES)
			const started = Date.now()
			assert.equal(checker.verifyArchiveTree(expected, archive, { log: false }), EXPECTED_BASELINE_FILES)
			archiveElapsedMs = Date.now() - started
		})
		const target = 'packages/wallet-signer/package.json'
		const targetFile = path.join(archive, target)
		const originalBytes = fs.readFileSync(targetFile)
		const originalMode = fs.statSync(targetFile).mode & 0o777
		try {
			fs.appendFileSync(targetFile, '\n')
			check('NC-J one-file content mismatch is attributed to exact archive path', () => {
				let diagnostic = ''
				try { checker.verifyArchiveTree(expected, archive, { log: false }) } catch (e) { diagnostic = e.message }
				assert.match(diagnostic, new RegExp(`blob ${target.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}: archive`))
				process.stdout.write(`[NC-J] expected=blob ${target} differs actual=${diagnostic} PASS\n`)
			})
		} finally {
			fs.writeFileSync(targetFile, originalBytes)
			fs.chmodSync(targetFile, originalMode)
		}
		try {
			fs.chmodSync(targetFile, 0o755)
			check('NC-K one-file mode mismatch is attributed to exact archive path', () => {
				let diagnostic = ''
				try { checker.verifyArchiveTree(expected, archive, { log: false }) } catch (e) { diagnostic = e.message }
				assert.match(diagnostic, new RegExp(`mode ${target.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}: archive`))
				process.stdout.write(`[NC-K] expected=mode ${target} differs actual=${diagnostic} PASS\n`)
			})
		} finally {
			fs.chmodSync(targetFile, originalMode)
		}

		const home = path.join(temp, 'child-home')
		fs.mkdirSync(home)
		fs.writeFileSync(path.join(home, 'gitconfig-empty'), '')
		const env = checker.safeEnv(home)
		const hanging = await checker.run(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
			cwd: temp,
			env,
			category: 'selftest-nonreader-nonexiter',
			stage: 'hang-timeout-acceptance',
			timeoutMs: 200,
		})
		check('non-reading non-exiting child times out, kills its process group, and returns signal/status', () => {
			assert.equal(hanging.timedOut, true)
			assert.equal(hanging.status, null)
			assert.ok(hanging.signal === 'SIGTERM' || hanging.signal === 'SIGKILL')
			assert.ok(hanging.elapsed < 5000)
		})
		const abnormal = await checker.run(process.execPath, ['-e', 'process.exit(7)'], {
			cwd: temp,
			env,
			category: 'selftest-abnormal-exit',
			stage: 'abnormal-child-acceptance',
			timeoutMs: 1000,
		})
		check('abnormal child exit is distinct from timeout and reports its code', () => {
			assert.equal(abnormal.timedOut, false)
			assert.equal(abnormal.status, 7)
			assert.equal(abnormal.signal, null)
		})
		// NC-V1／NC-V2（#1）：副本中共用模块改一字节，入口须在远端读回与联网前以字节比对拒绝。
		// 使用未登记远端：修前在登记检查处拒绝（不触网），修后在绑定处拒绝，两者诊断文字可区分。
		const head = runGit(repo, ['rev-parse', 'HEAD'], 'utf8').trim()
		for (const [id, mod] of [['NC-V1', 'report-contract.cjs'], ['NC-V2', 'count-diag.cjs']]) {
			const copy = path.join(temp, `${id.toLowerCase()}-copy`)
			const work = path.join(temp, `${id.toLowerCase()}-work`)
			fs.mkdirSync(path.join(copy, 'release-gate'), { recursive: true })
			fs.mkdirSync(work)
			fs.writeFileSync(path.join(copy, 'frozen-qa-check.cjs'), runGit(repo, ['show', `${head}:packages/wallet-signer/frozen-qa-check.cjs`]))
			// 新建副本文件（不沿用源文件模式，避免只读源把副本带成不可写）。
			for (const f of ['report-contract.cjs', 'count-diag.cjs']) fs.writeFileSync(path.join(copy, 'release-gate', f), fs.readFileSync(path.join(pkg, 'release-gate', f)))
			fs.appendFileSync(path.join(copy, 'release-gate', mod), '\n// one-byte shared module drift\n')
			const r = spawnSync(process.execPath, [path.join(copy, 'frozen-qa-check.cjs'), head, '--remote', 'https://github.com/qc35-nc/unregistered-probe.git', '--ref', 'refs/heads/main', '--work', work], { cwd: repo, encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] })
			const out = `${r.stdout || ''}${r.stderr || ''}`
			check(`${id} one-byte drift in shared module ${mod} is refused before remote readback`, () => {
				assert.equal(r.status, 1, out.slice(-500))
				assert.ok(out.includes(`shared module bytes differ from the requested commit: release-gate/${mod}`), out.slice(-500))
				assert.ok(out.includes('[frozen-qa] RESULT FAIL'), out.slice(-500))
			})
		}
		process.stdout.write(`[checker-selftest] ${passed} assertions PASS; archive662ElapsedMs=${archiveElapsedMs}; hangElapsedMs=${hanging.elapsed}; abnormalElapsedMs=${abnormal.elapsed}\n`)
		process.stdout.write('[checker-selftest] RESULT PASS\n')
	} finally {
		fs.rmSync(temp, { recursive: true, force: true })
	}
}

main().catch((error) => {
	process.stderr.write(`[checker-selftest] ERROR: ${error.stack || error.message}\n`)
	process.stderr.write('[checker-selftest] RESULT FAIL\n')
	process.exitCode = 1
})
