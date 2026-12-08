#!/usr/bin/env node
'use strict'
// Release gate for the wallet-signer production closure (CL signer).
// Input: the package directory (packages/wallet-signer). It reads only and never writes.
// Checks:
//   0  pins: every pinned gate and release file matches GATE.expected.sha256 (paths relative to the package root).
//      Every file under release-gate/ and every file under release/ (except the freeze manifest) must be pinned.
//   1  closure and marker coverage: src .ts files equal the registered closure; marker structure; excluded identifiers
//      outside markers; marker segments registered per file (span count, removed line count, file sha256); TypeScript
//      API cross-check of the closure (mandatory: typescript must resolve from tsFrom and lie inside its node_modules;
//      otherwise the check FAILs and never skips); detector literals in release-gate registered per file with exact
//      counts and file sha256; internal batch numbers absent from every package text file except registered detector
//      literals of release-gate
//   2  after pure-deletion stripping: no excluded identifiers; generic QA hits are waived only by reviewed entries
//      (file sha256 bound, hit count exact); process.env reads limited to the whitelist; production anchors present;
//      imports stay inside src and on registered dependencies
//   3  formal build and service switches: tsconfig.release.json, formal build script, dependency pins and lockfile
//      sources, the product package.json shape (no scripts, no test or lifecycle entry), deployment files and the
//      release/ build script free of QA switches, KDF floor
// Usage:
//   node release-gate/gate.cjs <package directory>                          run checks 0-3
//   node release-gate/gate.cjs --emit-product-package-json <package dir>    print the product package.json
//   node release-gate/gate.cjs --check-product <product directory>         check a built product tree
//   node release-gate/gate.cjs --check-strip-diff <package dir> <plain dist/src> <stripped dist/src>
// Exit codes: 0 PASS, 1 FAIL, 2 usage error. frozen-source-check.cjs runs these same functions on export copies.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { stripMarked } = require('./strip-marked.cjs')

const PIN_FILE = 'GATE.expected.sha256'
// Pinned files, relative to the package root. Changing any of them voids the pin until it is re-registered.
const PINNED = [
	'frozen-qa-check.cjs',
	'release-gate/count-diag.cjs',
	'release-gate/exclusion-list.json',
	'release-gate/gate.cjs',
	'release-gate/strip-marked.cjs',
	'release-gate/frozen-source-check.cjs',
	'release-gate/tests/gate-selftest.cjs',
	'release/build-release.sh',
	'release/RELEASE-NOTES.txt',
	'scripts/checkNoWebSocket.mjs',
]
// Written at freeze time by the formal build registration; it is not pinned by this gate.
const FREEZE_MANIFEST = 'MANIFEST.expected.sha256'
const RELEASE_TSCONFIG = 'tsconfig.release.json'
const RELEASE_INCLUDE = ['src/**/*.ts']
// #8：仓内不再保留第二条裸编译正式链。package.json 的 build:release 只允许是直接失败并提示正式入口的退役串。
const RETIRED_BUILD = "echo 'build:release retired: the formal build is release/build-release.sh' >&2 && exit 1"
// #6：登记完整性下限写死在本受钉文件中；登记删去任一最低项即失败，不以登记内容自证。
const MIN_EXCLUDED_TOKENS = Object.freeze(['allowUnsafeTestInit', 'unsafe-test-init', 'password-stdin', 'passwordStdin', 'readStdinLine', '@qa-'])
const MIN_GENERIC_IDS = Object.freeze(['mem-store', 'for-test', 'test-hook', 'set-failure', 'inject', 'stub', 'fake', 'mock', 'harness', 'stand-in', 'test-only', 'renamed-test-seam'])
function registryMinimumProblems(reg) {
	const problems = []
	const tokens = reg.excludedTokens || []
	for (const t of MIN_EXCLUDED_TOKENS) if (!tokens.includes(t)) problems.push(`exclusion-list excludedTokens is missing the minimum identifier: ${t}`)
	const ids = (reg.genericPatterns || []).map((p) => p && p.id)
	for (const id of MIN_GENERIC_IDS) if (!ids.includes(id)) problems.push(`exclusion-list genericPatterns is missing the minimum pattern: ${id}`)
	return problems
}
const REGISTRY_PREFIX = 'https://registry.npmjs.org/'
const SEMVER_EXACT = /^\d+\.\d+\.\d+$/
const SEMVER_RANGE = /^[\^~]?\d+\.\d+\.\d+$/
// The product package.json keeps only these fields, in this order. Scripts are never carried into the product.
const PRODUCT_KEYS = ['name', 'version', 'main', 'bin', 'engines', 'dependencies', 'devDependencies']
const LIFECYCLE = [
	'preinstall',
	'install',
	'postinstall',
	'prepare',
	'prepublish',
	'prepublishOnly',
	'prepack',
	'postpack',
	'publish',
	'postpublish',
	'preuninstall',
	'uninstall',
	'postuninstall',
]
// Module specifiers that open a statement or a call. The keyword forms are anchored to the start of the line, and the
// text between keyword and quote excludes quotes, so a string literal that merely contains "from" or "import" is not a specifier.
const SPEC_PATTERNS = [
	/^\s*(?:import|export)\b[^'"`\n]*?\bfrom\s*['"]([^'"\n]+)['"]/,
	/^\s*\}\s*from\s*['"]([^'"\n]+)['"]/,
	/^\s*import\s*['"]([^'"\n]+)['"]/,
	/\bimport\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g,
	/\brequire\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g,
	/\/\/\/\s*<reference\s+path\s*=\s*['"]([^'"\n]+)['"]/,
]
function specsOf(line) {
	const out = []
	for (const re of SPEC_PATTERNS) {
		const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`)
		for (const m of line.matchAll(global)) out.push(m[1])
	}
	return out
}

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const canon = (v) =>
	JSON.stringify(v, (_k, val) =>
		val && typeof val === 'object' && !Array.isArray(val)
			? Object.fromEntries(Object.entries(val).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: val,
	)
const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
const realOf = (p) => {
	try {
		return fs.realpathSync(p)
	} catch {
		return path.resolve(p)
	}
}

// Lists the files below dir as relative paths. skip(relPath) excludes a file or a whole directory subtree.
function walk(dir, base = dir, out = [], skip = () => false) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort(byName)) {
		if (entry.name === '.DS_Store') continue
		const full = path.join(dir, entry.name)
		const rel = path.relative(base, full).split(path.sep).join('/')
		if (skip(rel)) continue
		if (entry.isDirectory()) walk(full, base, out, skip)
		else if (entry.isFile() || entry.isSymbolicLink()) out.push(rel)
	}
	return out
}

function readJson(file, problems, label) {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8'))
	} catch (e) {
		problems.push(`${label} is missing or not valid JSON: ${e.message}`)
		return null
	}
}

// Marker scan on raw text. Marker lines and lines between markers are "inside".
function scanMarkers(lines, markers) {
	const errors = []
	const inside = new Array(lines.length).fill(false)
	let open = -1
	let spans = 0
	lines.forEach((line, i) => {
		const t = line.trim()
		if (t === markers.begin) {
			if (open >= 0) errors.push(`nested begin at line ${i + 1}`)
			open = i
			spans += 1
			inside[i] = true
		} else if (t === markers.end) {
			if (open < 0) errors.push(`end without begin at line ${i + 1}`)
			open = -1
			inside[i] = true
		} else {
			if (open >= 0) inside[i] = true
			if (t.includes('@qa-')) errors.push(`malformed marker text at line ${i + 1}`)
		}
	})
	if (open >= 0) errors.push(`begin at line ${open + 1} never closed`)
	return { errors, spans, inside }
}

function loadContext(pkgDir) {
	const problems = []
	const reg = readJson(path.join(pkgDir, 'release-gate', 'exclusion-list.json'), problems, 'exclusion-list.json')
	if (!reg) return { error: problems }
	const srcDir = path.join(pkgDir, 'src')
	const all = walk(srcDir)
	const unsafeLinks = all.filter((f) => fs.lstatSync(path.join(srcDir, f)).isSymbolicLink())
	return {
		pkgDir,
		srcDir,
		reg,
		unsafeLinks,
		ts: all.filter((f) => f.endsWith('.ts')),
		other: all.filter((f) => !f.endsWith('.ts')),
		read: (rel) => fs.readFileSync(path.join(srcDir, rel), 'utf8'),
	}
}

// A pin path is canonical when it is a plain relative POSIX path: no leading slash,
// no backslash, no empty, "." or ".." segment.
function canonicalPinPath(name) {
	return !name.startsWith('/') && !name.includes('\\') && name.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..')
}

// Check 0. Pin rows name files relative to the package root.
function checkPins(pkgDir) {
	const problems = []
	const pinned = new Map()
	const gateDir = path.join(pkgDir, 'release-gate')
	const pinPath = path.join(gateDir, PIN_FILE)
	if (!fs.existsSync(pinPath)) problems.push(`${PIN_FILE} is missing`)
	else {
		for (const row of fs.readFileSync(pinPath, 'utf8').split('\n').filter(Boolean)) {
			const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(row)
			if (!m) problems.push(`bad pin row: ${row}`)
			else if (pinned.has(m[2])) problems.push(`duplicate pin row: ${m[2]}`)
			else if (!canonicalPinPath(m[2])) problems.push(`non-canonical pin path: ${m[2]}`)
			else pinned.set(m[2], m[1])
		}
	}
	for (const name of PINNED) if (!pinned.has(name)) problems.push(`not pinned: ${name}`)
	const actual = fs.existsSync(gateDir) ? walk(gateDir).filter((f) => f !== PIN_FILE).map((f) => `release-gate/${f}`) : []
	const releaseDir = path.join(pkgDir, 'release')
	if (fs.existsSync(releaseDir)) for (const f of walk(releaseDir)) if (f !== FREEZE_MANIFEST) actual.push(`release/${f}`)
	for (const f of actual) if (!pinned.has(f)) problems.push(`unpinned gate or release file: ${f}`)
	for (const [name, want] of pinned) {
		const file = path.join(pkgDir, name)
		if (!fs.existsSync(file)) problems.push(`pinned file missing: ${name}`)
		else if (fs.lstatSync(file).isSymbolicLink()) problems.push(`pinned path is a link: ${name}`)
		else {
			const got = sha256(file)
			if (got !== want) problems.push(`pin mismatch: ${name} (pinned ${want}, actual ${got})`)
		}
	}
	return { id: 0, label: 'release-gate pins', summary: `${pinned.size} file(s) checked against ${PIN_FILE}`, problems }
}

// Analyze one physical, marker-stripped stage using the exact compiler configuration and lock installation.
function checkTypeScriptClosure(ctx, tsFrom) {
	let tsPath
	try { tsPath = require.resolve('typescript', { paths: [tsFrom] }) } catch {
		return { note: `cannot run (typescript is not resolvable from ${tsFrom})`, problems: [`TypeScript closure cross-check cannot run: typescript is not resolvable from ${tsFrom}`] }
	}
	const nmRoot = path.join(tsFrom, 'node_modules')
	let realNm
	try { realNm = realOf(nmRoot) } catch {
		return { note: `cannot run (lock installation is not resolvable from ${nmRoot})`, problems: [`TypeScript closure cross-check cannot run: lock installation is not resolvable from ${nmRoot}`] }
	}
	if (!realOf(tsPath).startsWith(`${realNm}${path.sep}`)) return { note: `cannot run (typescript resolves outside ${nmRoot})`, problems: [`TypeScript closure cross-check cannot run: typescript resolves outside the lock installation: ${tsPath}`] }
	const ts = require(tsPath)
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-signer-formal-graph-'))
	const stage = path.join(temp, 'package')
	const problems = []
	try {
		fs.cpSync(ctx.pkgDir, stage, { recursive: true, filter: (src) => !/(^|[\\/])(node_modules|dist)([\\/]|$)/.test(path.relative(ctx.pkgDir, src)) })
		const stageSrc = path.join(stage, 'src')
		const sourceLines = new Map()
		for (const rel of ctx.ts) {
			const file = path.join(stageSrc, rel)
			const raw = fs.readFileSync(file, 'utf8')
			const stripped = stripMarked(raw, ctx.reg.markers || {})
			const rawLines = raw.split('\n')
			const keptLines = []
			let inside = false
			for (let i = 0; i < rawLines.length; i++) {
				const line = rawLines[i]
				const trimmed = line.trim()
				if (trimmed === (ctx.reg.markers || {}).begin) { inside = true; continue }
				if (trimmed === (ctx.reg.markers || {}).end) { inside = false; continue }
				if (!inside) keptLines.push(i + 1)
			}
			if (keptLines.length !== stripped.text.split('\n').length) throw new Error(`source line map mismatch: ${rel}`)
			sourceLines.set(rel, keptLines)
			fs.writeFileSync(file, stripped.text)
		}
		fs.symlinkSync(realNm, path.join(stage, 'node_modules'), 'dir')
		const cfg = ts.readConfigFile(path.join(stage, RELEASE_TSCONFIG), ts.sys.readFile)
		if (cfg.error) return { note: 'failed', problems: [`TypeScript cannot read ${RELEASE_TSCONFIG}`] }
		const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, stage)
		problems.push(...parsed.errors.map((d) => `TypeScript config/parse diagnostic: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`))
		const options = parsed.options
		const host = ts.createCompilerHost(options)
		host.getCurrentDirectory = () => stage
		const program = ts.createProgram({ rootNames: parsed.fileNames, options, host })
		const emitPlan = []
		const emitResult = program.emit(undefined, (fileName, _data) => emitPlan.push(path.resolve(fileName)), undefined, false)
		const diagnostics = [...ts.getPreEmitDiagnostics(program), ...(emitResult.diagnostics || [])]
		const realSrc = realOf(stageSrc)
		for (const d of diagnostics) {
			let where = RELEASE_TSCONFIG
			if (d.file && d.start !== undefined) {
				const stagedFile = realOf(d.file.fileName)
				const line = d.file.getLineAndCharacterOfPosition(d.start).line + 1
				if (withinPath(stagedFile, realSrc)) {
					const rel = path.relative(realSrc, stagedFile).split(path.sep).join('/')
					where = `src/${rel}:${sourceLines.get(rel)?.[line - 1] || line}`
				} else where = `${path.relative(stage, stagedFile).split(path.sep).join('/')}:${line}`
			}
			problems.push(`TypeScript resolution/parse diagnostic ${where}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`)
		}
		const lock = readJson(path.join(ctx.pkgDir, 'package-lock.json'), problems, 'package-lock.json') || { packages: {} }
		const lockKeys = new Set(Object.keys(lock.packages || {}))
		const reached = new Set()
		const declarations = new Set()
		const emitted = new Set()
		const nonTs = new Set()
		const externalDeclarations = new Set()
		const externalRuntime = new Set()
		for (const sf of program.getSourceFiles()) {
			if (program.isSourceFileDefaultLibrary(sf)) continue
			const file = realOf(sf.fileName)
			if (withinPath(file, realSrc)) {
				const rel = path.relative(realSrc, file).split(path.sep).join('/')
				if (sf.isDeclarationFile) declarations.add(rel)
				else if (/\.tsx?$/.test(rel)) reached.add(rel)
				else nonTs.add(rel)
				continue
			}
			if (withinPath(file, realNm)) {
				const rel = path.relative(realNm, file).split(path.sep).join('/')
				if (!lockPackageKey(rel, lockKeys)) problems.push(`TypeScript external input is not present in package-lock.json: ${rel}`)
				if (sf.isDeclarationFile) externalDeclarations.add(rel)
				else externalRuntime.add(rel)
				continue
			}
			problems.push(`TypeScript program pulls in an unregistered external file: ${file}`)
		}
		const distSrc = path.resolve(stage, options.outDir || 'dist', 'src')
		for (const output of emitPlan) {
			if (!withinPath(output, distSrc)) problems.push(`compiler emitted outside the registered product source path: ${path.relative(stage, output).split(path.sep).join('/')}`)
			else emitted.add(path.relative(distSrc, output).split(path.sep).join('/'))
		}
		for (const f of reached) if (!ctx.ts.includes(f)) problems.push(`TypeScript program reaches an unregistered project source: ${f}`)
		for (const f of ctx.ts.filter((f) => !f.endsWith('.d.ts'))) if (!reached.has(f)) problems.push(`emittable closure file not reached by the TypeScript program: ${f}`)
		for (const f of declarations) if (!(ctx.reg.declarationInputs || []).includes(f)) problems.push(`project declaration input is not separately registered: ${f}`)
		for (const f of ctx.reg.declarationInputs || []) if (!declarations.has(f)) problems.push(`stale project declaration input registration: ${f}`)
		for (const f of nonTs) if (!(ctx.reg.nonTsBuildInputs || []).includes(f)) problems.push(`project JS/JSON input is not separately registered: ${f}`)
		for (const f of ctx.reg.nonTsBuildInputs || []) if (!nonTs.has(f)) problems.push(`stale project JS/JSON input registration: ${f}`)
		for (const f of ctx.ts) if (!reached.has(f) && !declarations.has(f)) problems.push(`closure file not reached by the TypeScript program: ${f}`)
		const wantedEmit = new Set(ctx.ts.filter((f) => !f.endsWith('.d.ts')).map((f) => f.replace(/\.tsx?$/, '.js')))
		for (const f of wantedEmit) if (!emitted.has(f)) problems.push(`registered emittable input missing from compiler emit plan: ${f}`)
		return { note: `ran (${reached.size} project emit input(s), ${declarations.size} project declaration(s), ${nonTs.size} project JS/JSON input(s), ${externalDeclarations.size} locked external declaration(s), ${externalRuntime.size} locked runtime input(s), ${emitPlan.length} emitted file(s))`, problems, emitted: [...emitted], emitPlan: emitPlan.map((file) => path.relative(stage, file).split(path.sep).join('/')) }
	} catch (error) {
		return { note: 'failed', problems: [...problems, `formal stripped graph could not be analyzed: ${error.message}`] }
	} finally {
		fs.rmSync(temp, { recursive: true, force: true })
	}
}
function withinPath(child, parent) {
	const rel = path.relative(parent, child)
	return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
}
function lockPackageKey(rel, lockKeys) {
	const keys = [...lockKeys].filter((k) => k.startsWith('node_modules/'))
		.map((key) => key.slice('node_modules/'.length))
		.filter((packagePath) => rel === packagePath || rel.startsWith(`${packagePath}/`))
		.sort((a, b) => b.length - a.length)
	return keys.length ? `node_modules/${keys[0]}` : ''
}

// Internal batch numbers. Each pattern names one form of a batch, review or case label. The batch, signal, review and fix
// families match in either letter case. Opaque tokens (Ethereum addresses, integrity hashes and runs of 32 or more
// hexadecimal digits) are masked before matching, so hexadecimal and base64 text cannot produce a hit. A label is only
// accepted as a detector literal of a release-gate file, registered below; anywhere else any hit FAILs.
const INTERNAL_NUMBER_PATTERNS = [
	/(?<![A-Za-z0-9])r[0-9]+\.[0-9]+(?![0-9])/g,
	/(?<![A-Za-z0-9])R-[A-Z][A-Z0-9]*[0-9][A-Za-z0-9]*/g,
	/(?<![A-Za-z0-9])J[0-9]{3,}(?![0-9])/g,
	/(?<![A-Za-z0-9])B[0-9]+[a-z][a-z0-9]*(?![0-9a-z])/gi,
	/(?<![A-Za-z0-9])B[0-9]+ [A-Z](?:\.[0-9]+)?(?![A-Za-z0-9])/g,
	/(?<![A-Za-z0-9])G[0-9]+(?![A-Za-z0-9])/g,
	/(?<![A-Za-z0-9])S[0-9]-[0-9]+(?![0-9])/g,
	/(?<![A-Za-z0-9])T[0-9]+-S(?:-[a-z0-9]+)?(?![A-Za-z0-9])/g,
	/(?<![A-Za-z0-9])SIG[0-9]+/gi,
	/-fix[0-9]+(?![0-9])/gi,
	/(?<![A-Za-z0-9])CL-[0-9]+[A-Z]?(?![A-Za-z0-9])/g,
	/(?<![A-Za-z0-9])RV[0-9]+(?![A-Za-z0-9])/gi,
	/outline v[0-9]/g,
]
const OPAQUE_TOKENS = [/0x[0-9a-fA-F]{40,}/g, /sha(?:256|384|512)-[A-Za-z0-9+/=]+/g, /[0-9a-fA-F]{32,}/g]
const maskOpaque = (line) => OPAQUE_TOKENS.reduce((s, re) => s.replace(re, (m) => ' '.repeat(m.length)), line)
// Internal-number literals of a text: literal -> { n, lines }. The masked copy keeps the length of the line.
function internalNumberOccurrences(text) {
	const found = new Map()
	text.split('\n').forEach((line, i) => {
		const visible = maskOpaque(line)
		for (const re of INTERNAL_NUMBER_PATTERNS) {
			for (const m of visible.matchAll(re)) {
				const literal = line.slice(m.index, m.index + m[0].length)
				const o = found.get(literal) || { n: 0, lines: [] }
				o.n += 1
				o.lines.push(`${i + 1}: ${line.trim().slice(0, 160)}`)
				found.set(literal, o)
			}
		}
	})
	return found
}

// Detector literals: every excluded token and every internal-number literal written in release-gate code (the detectors and
// their negative controls) is registered per file with its occurrence count and the file sha256. An unregistered literal, a
// count that differs, a changed file or a stale entry FAILs. The closure scan is unchanged; this scan covers only release-gate
// itself. The data files (the registry and the pin file) are not scanned here; checkInternalNumbers covers them.
const DATA_FILES = new Set(['exclusion-list.json', PIN_FILE])
function checkDetectorLiterals(ctx) {
	const { reg, pkgDir } = ctx
	const gateDir = path.join(pkgDir, 'release-gate')
	const tokens = reg.excludedTokens || []
	const entries = reg.detectorLiterals || []
	const problems = []
	const keys = entries.map((e) => `${e.file}\u0000${e.literal}`)
	if (new Set(keys).size !== keys.length) problems.push('duplicate detector literal entry in exclusion-list.json')
	const checkerExclusions = reg.checkerExclusions || []
	if (canon(checkerExclusions) !== canon(['frozen-qa-check.cjs'])) problems.push('checker self-exclusion must be the exact frozen-qa-check.cjs path')
	const files = walk(gateDir).filter((f) => !DATA_FILES.has(f)).map((rel) => ({ rel, file: path.join(gateDir, rel), registryPath: rel }))
	for (const rel of checkerExclusions) {
		const file = path.join(pkgDir, rel)
		if (!fs.existsSync(file) || !fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink()) problems.push(`checker self-exclusion is not a regular exact-path file: ${rel}`)
		else files.push({ rel, file, registryPath: rel })
	}
	const counted = new Set()
	let occurrences = 0
	for (const row of files) {
		const { rel, file, registryPath } = row
		const text = fs.readFileSync(file, 'utf8')
		const lines = text.split('\n')
		const actual = sha256(file)
		const found = new Map()
		for (const token of tokens) {
			const n = text.split(token).length - 1
			if (n === 0) continue
			found.set(token, {
				n,
				lines: lines.map((l, i) => (l.includes(token) ? `${i + 1}: ${l.trim().slice(0, 160)}` : null)).filter(Boolean),
			})
		}
		for (const [literal, o] of internalNumberOccurrences(text)) if (!found.has(literal)) found.set(literal, o)
		for (const [literal, o] of found) {
			occurrences += o.n
			counted.add(`${rel}\u0000${literal}`)
			const shownPath = rel === 'frozen-qa-check.cjs' ? rel : `release-gate/${rel}`
			const at = `${shownPath} "${literal}" x${o.n} at line ${o.lines.join(' | ')}`
			const entry = entries.find((e) => e.file === rel && e.literal === literal)
			if (!entry) problems.push(`unregistered detector literal: ${at}`)
			else {
				if (!entry.reason || !String(entry.reason).trim()) problems.push(`detector literal without reason: release-gate/${rel} "${literal}"`)
				if (entry.sha256 !== actual) problems.push(`detector literal waiver void: release-gate/${rel} "${literal}" registered sha256 ${entry.sha256}, actual ${actual}`)
				if (entry.count !== o.n) problems.push(`detector literal count mismatch: ${at}; registered ${entry.count}, found ${o.n}`)
			}
		}
	}
	for (const e of entries) {
		if (!counted.has(`${e.file}\u0000${e.literal}`)) problems.push(`stale detector literal entry (no occurrence): release-gate/${e.file} "${e.literal}"`)
	}
	return {
		problems,
		occurrences,
		files: files.length,
		summary: `detector literal occurrences ${occurrences} in ${files.length} release-gate file(s), registered entries ${entries.length}`,
	}
}

// Internal numbers across the package: source, scripts, deployment and packaging inputs are scanned. Only the generated
// root dist tree and the exact checker-owned node_modules symlink are excluded; ordinary committed node_modules paths are not.
// Release-gate detector files are bound by checkDetectorLiterals, and registry literals are masked only after that binding.
const LITERAL_FIELD = /("literal"\s*:\s*")[^"]*(")/g
function checkInternalNumbers(ctx) {
	const { pkgDir } = ctx
	const problems = []
	const nodeModules = path.join(pkgDir, 'node_modules')
	let exactToolchainLink = false
	try { exactToolchainLink = fs.lstatSync(nodeModules).isSymbolicLink() && ctx.tsFrom && realOf(nodeModules) === realOf(path.join(ctx.tsFrom, 'node_modules')) } catch { /* no package node_modules mount */ }
	let files = 0
	let hits = 0
	for (const rel of walk(pkgDir, pkgDir, [], (r) => r === 'dist' || (r === 'node_modules' && exactToolchainLink))) {
		if (rel.startsWith('release-gate/') && !DATA_FILES.has(rel.slice('release-gate/'.length))) continue
		const full = path.join(pkgDir, rel)
		// A symbolic link is never read as text: walk() lists links as entries, and a link to a directory cannot be read
		// as a file. The exact checker-owned toolchain link is already excluded by walk() above.
		if (fs.lstatSync(full).isSymbolicLink()) { problems.push(`internal number scan cannot read symbolic link: ${rel}`); continue }
		let text = fs.readFileSync(full, 'utf8')
		if (rel === 'release-gate/exclusion-list.json') text = text.replace(LITERAL_FIELD, '$1$2')
		files += 1
		for (const [literal, o] of internalNumberOccurrences(text)) {
			hits += o.n
			problems.push(`internal number in ${rel}: "${literal}" x${o.n} at line ${o.lines.join(' | ')}`)
		}
	}
	return { problems, files, hits }
}

// Check 1.
function checkCoverage(ctx, opts = {}) {
	const { reg, ts, other } = ctx
	ctx.tsFrom = opts.tsFrom || ctx.pkgDir
	const problems = (ctx.unsafeLinks || []).map((f) => `project source symlink is forbidden: src/${f}`)
	const markers = reg.markers || {}
	const closure = reg.closure || []
	const srcNon = reg.srcNonCompiled || []
	const tokens = reg.excludedTokens || []
	for (const p of registryMinimumProblems(reg)) problems.push(p)
	const schemaSources =['closure', 'markers', 'excludedTokens', 'genericPatterns', 'envWhitelist', 'productionAnchors', 'markerSegments', 'waivers', 'detectorLiterals', 'kdf', 'negativeControls', 'registeredRemotes', 'checkerExclusions', 'declarationInputs', 'nonTsBuildInputs', 'staticScanFiles']
	const waiverFields = ['file', 'id', 'line', 'sha256', 'count', 'reason']
	const ncIds = [...Array.from({ length: 28 }, (_unused, i) => `NC${i + 1}`), 'NC-A', 'NC-B', 'NC-C', 'NC-D', 'NC-E1', 'NC-E2', 'NC-F1', 'NC-F2', 'NC-F3', 'NC-V1', 'NC-V2', ...'GHIJKLMNOPQRSU'.split('').map((letter) => `NC-${letter}`)]
	if (reg.schemaVersion !== 1) problems.push('exclusion-list schemaVersion must be 1')
	for (const name of schemaSources) if (!(reg.ruleSources || []).includes(name)) problems.push(`exclusion-list ruleSources is missing ${name}`)
	for (const name of ['test/**', 'p0/**', 'release-gate/tests/**']) if (!(reg.allowedTestPaths || []).includes(name)) problems.push(`exclusion-list allowedTestPaths is missing ${name}`)
	for (const name of waiverFields) if (!(reg.waiverBindingFields || []).includes(name)) problems.push(`exclusion-list waiverBindingFields is missing ${name}`)
	for (const id of ncIds) if (!(reg.negativeControls || []).some((control) => control.id === id && control.rule && control.target && control.plant && control.expect)) problems.push(`exclusion-list negativeControls is missing a complete ${id} registration`)
	if (!Array.isArray(reg.registeredRemotes) || !reg.registeredRemotes.length || reg.registeredRemotes.some((r) => !r || !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git$/.test(r.url || '') || Object.keys(r).some((k) => k !== 'url'))) problems.push('registeredRemotes must contain only public GitHub repository URLs')
	if (canon(reg.checkerExclusions || []) !== canon(['frozen-qa-check.cjs'])) problems.push('checkerExclusions must register the exact frozen-qa-check.cjs path')
	if (!Array.isArray(reg.declarationInputs) || !Array.isArray(reg.nonTsBuildInputs)) problems.push('declarationInputs and nonTsBuildInputs must be explicit arrays')
	if (canon(reg.staticScanFiles || []) !== canon(['scripts/checkNoWebSocket.mjs'])) problems.push('staticScanFiles must enumerate the exact build/deployment script scan surface')
	if (markers.begin !== '// @qa-begin' || markers.end !== '// @qa-end') {
		problems.push('marker pair in exclusion-list.json differs from the registered literals')
	}
	for (const f of ts) if (!closure.includes(f)) problems.push(`unregistered src file (not in closure): ${f}`)
	for (const f of closure) if (!ts.includes(f)) problems.push(`closure registry lists a file that is not in src: ${f}`)
	for (const f of other) if (!srcNon.includes(f)) problems.push(`unregistered non-TypeScript src file: ${f}`)
	for (const f of srcNon) if (!other.includes(f)) problems.push(`srcNonCompiled registry lists a file that is not in src: ${f}`)
	let spans = 0
	let outside = 0
	for (const rel of ts) {
		const lines = ctx.read(rel).split('\n')
		const marked = scanMarkers(lines, markers)
		spans += marked.spans
		for (const e of marked.errors) problems.push(`${rel}: ${e}`)
		lines.forEach((line, i) => {
			if (marked.inside[i]) return
			if (tokens.some((t) => line.includes(t))) {
				outside += 1
				problems.push(`known test hook outside a marker: src/${rel}:${i + 1}: ${line.trim()}`)
			}
		})
	}
	// Marker segments are registered per file: span count, removed line count and file sha256 must equal the registration.
	const segments = reg.markerSegments || []
	for (const rel of ts) {
		let stripped
		try {
			stripped = stripMarked(ctx.read(rel), markers)
		} catch (e) {
			problems.push(`${rel}: marker structure cannot be verified: ${e.message}`)
			continue
		}
		const entry = segments.find((s) => s.file === rel)
		if (!entry) {
			if (stripped.spans > 0) problems.push(`unregistered marker segment: ${rel} holds ${stripped.spans} span(s) removing ${stripped.removedLines} line(s)`)
			continue
		}
		if (stripped.spans === 0) {
			problems.push(`stale marker segment registration (no span): ${rel}`)
			continue
		}
		const actual = sha256(path.join(ctx.srcDir, rel))
		if (entry.sha256 !== actual) problems.push(`marker segment registration void: ${rel} registered sha256 ${entry.sha256}, actual ${actual}`)
		if (entry.spans !== stripped.spans) problems.push(`marker span count mismatch: ${rel} registered ${entry.spans}, found ${stripped.spans}`)
		if (entry.removedLines !== stripped.removedLines) problems.push(`removed line count mismatch: ${rel} registered ${entry.removedLines}, found ${stripped.removedLines}`)
	}
	for (const s of segments) if (!ts.includes(s.file)) problems.push(`stale marker segment registration (no such closure file): ${s.file}`)
	const tsc = checkTypeScriptClosure(ctx, opts.tsFrom || ctx.pkgDir)
	problems.push(...tsc.problems)
	const det = checkDetectorLiterals(ctx)
	problems.push(...det.problems)
	const internal = checkInternalNumbers(ctx)
	problems.push(...internal.problems)
	return {
		id: 1,
		label: 'QA configuration coverage',
		summary: `${ts.length} closure .ts file(s), ${spans} marker span(s), excluded identifiers outside markers ${outside}, TypeScript closure cross-check ${tsc.note}; ${det.summary}; internal number scan ${internal.files} file(s), hits ${internal.hits}`,
		problems,
	}
}

function resolvesInClosure(target, closureSet) {
	const candidates = [target, `${target}.ts`, `${target}/index.ts`]
	if (target.endsWith('.js')) candidates.push(`${target.slice(0, -3)}.ts`)
	return candidates.some((c) => closureSet.has(c))
}

// Waivers are reviewed, file-bound and exact: the file sha256 must match, and the hit count must equal the registered count.
function applyWaivers(hits, waivers, ctx, problems) {
	const assigned = waivers.map(() => 0)
	for (const w of waivers) {
		if ((w.kind || 'generic') !== 'generic') problems.push(`waiver kind not supported: ${w.file} [${w.id}]`)
		if (!w.reason || !String(w.reason).trim()) problems.push(`waiver without reason: ${w.file} [${w.id}] "${w.line}"`)
		if (!Number.isInteger(w.count) || w.count < 1) problems.push(`waiver count must be a positive integer: ${w.file} [${w.id}] "${w.line}"`)
		const file = path.join(ctx.srcDir, w.file || '')
		if (!w.file || !fs.existsSync(file)) problems.push(`waiver file missing: ${w.file}`)
		else {
			const got = sha256(file)
			if (got !== w.sha256) problems.push(`waiver sha256 mismatch: ${w.file} registered ${w.sha256}, actual ${got}; the waiver is void until re-registered`)
		}
	}
	let waived = 0
	for (const h of hits) {
		const idx = waivers.findIndex((w) => (w.kind || 'generic') === 'generic' && w.file === h.file && w.id === h.id && h.text.includes(w.line))
		if (idx >= 0) {
			assigned[idx] += 1
			waived += 1
		} else problems.push(`unregistered generic QA hit ${h.file}:${h.line} [${h.id}] ${h.text}`)
	}
	waivers.forEach((w, i) => {
		if (assigned[i] === 0) problems.push(`stale waiver (no hit): ${w.file} [${w.id}] "${w.line}"`)
		else if (assigned[i] !== w.count) problems.push(`waiver count mismatch: ${w.file} [${w.id}] "${w.line}" registered ${w.count}, found ${assigned[i]}`)
	})
	return waived
}

function foldedString(node, constants, ts, seen = new Set()) {
	if (!node) return null
	if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
	if (ts.isParenthesizedExpression(node)) return foldedString(node.expression, constants, ts, seen)
	if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
		const left = foldedString(node.left, constants, ts, seen)
		const right = foldedString(node.right, constants, ts, seen)
		return left === null || right === null ? null : left + right
	}
	if (ts.isIdentifier(node) && !seen.has(node.text) && constants.has(node.text)) {
		const next = new Set(seen)
		next.add(node.text)
		return foldedString(constants.get(node.text), constants, ts, next)
	}
	return null
}
function constStringBindings(sf, ts) {
	const bindings = new Map()
	const visit = (node) => {
		if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name) && node.parent && (node.parent.flags & ts.NodeFlags.Const)) bindings.set(node.name.text, node.initializer)
		ts.forEachChild(node, visit)
	}
	visit(sf)
	return bindings
}
function checkRuntimeDependencyEdges(ctx, stripped, tsFrom, problems, ast) {
	const { ts, checker } = ast
	const pkg = JSON.parse(fs.readFileSync(path.join(ctx.pkgDir, 'package.json'), 'utf8'))
	const dependencies = new Set(Object.keys(pkg.dependencies || {}))
	const builtins = new Set(require('node:module').builtinModules)
	const closure = new Set(ctx.ts)
	const localBinding = (identifier) => {
		const symbol = checker.getSymbolAtLocation(identifier)
		return (symbol?.declarations || []).some((decl) => {
			const source = path.resolve(decl.getSourceFile().fileName)
			return withinPath(source, path.resolve(ctx.srcDir)) && (ts.isVariableDeclaration(decl) || ts.isParameter(decl) || ts.isFunctionDeclaration(decl) || ts.isClassDeclaration(decl))
		})
	}
	let edgeCount = 0
	for (const rel of stripped.keys()) {
		const sf = ast.files.get(path.resolve(ctx.srcDir, rel))
		if (!sf) { problems.push(`runtime source is absent from the TypeScript AST: ${rel}`); continue }
		const check = (node, spec) => {
			edgeCount += 1
			const line = originalLine(ctx, rel, sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1)
			if (spec.startsWith('.')) {
				const target = path.relative(ctx.srcDir, path.resolve(path.dirname(path.join(ctx.srcDir, rel)), spec)).split(path.sep).join('/')
				if (target.startsWith('..') || path.isAbsolute(target)) problems.push(`runtime import escapes src: src/${rel}:${line}: ${spec}`)
				else if (!resolvesInClosure(target, closure)) problems.push(`runtime relative import is not a registered closure file: src/${rel}:${line}: ${spec}`)
			} else if (spec.startsWith('node:') || builtins.has(spec)) {
				// Builtins are resolved by the fixed Node runtime.
			} else {
				const parts = spec.split('/')
				const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
				if (!dependencies.has(name)) problems.push(`runtime import is not a declared product dependency: src/${rel}:${line}: ${spec}`)
			}
		}
		const visit = (node) => {
			const line = originalLine(ctx, rel, sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1)
			if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Function' && !localBinding(node.expression)) problems.push(`dynamic Function construction cannot be statically scanned: src/${rel}:${line}`)
			if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && (ts.isStringLiteral(node.moduleSpecifier) || ts.isNoSubstitutionTemplateLiteral(node.moduleSpecifier))) check(node.moduleSpecifier, node.moduleSpecifier.text)
				// #5：TypeScript 的 import x = require('…') 是 ImportEqualsDeclaration，须与 import 声明同样计入运行时依赖边。
				if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) check(node.moduleReference.expression, node.moduleReference.expression.text)
			if (ts.isCallExpression(node)) {
				const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword
				const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require' && !localBinding(node.expression)
				const isModuleRequire = ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'require' && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'module' && !localBinding(node.expression.expression)
				const isEval = ts.isIdentifier(node.expression) && node.expression.text === 'eval' && !localBinding(node.expression)
				if (isEval) problems.push(`dynamic code evaluation cannot be statically scanned: src/${rel}:${line}`)
				if (isImport || isRequire || isModuleRequire) {
					const spec = foldedSymbolString(node.arguments[0], ast)
					if (spec === null) problems.push(`runtime dependency target cannot be statically confirmed: src/${rel}:${line}`)
					else check(node, spec)
				}
			}
			ts.forEachChild(node, visit)
		}
		visit(sf)
	}
	return edgeCount
}
function sourceLineMap(text, markers) {
	const rawLines = text.split('\n')
	const kept = []
	let inside = false
	for (let i = 0; i < rawLines.length; i++) {
		const trimmed = rawLines[i].trim()
		if (trimmed === markers.begin) { inside = true; continue }
		if (trimmed === markers.end) { inside = false; continue }
		if (!inside) kept.push(i + 1)
	}
	return kept
}
function createSourceAst(ctx, stripped) {
	const ts = require(require.resolve('typescript', { paths: [ctx.tsFrom] }))
	const files = new Map([...stripped].map(([rel, text]) => [path.resolve(ctx.srcDir, rel), { rel, text }]))
	const options = { allowNonTsExtensions: true, noLib: true, noResolve: true, target: ts.ScriptTarget.Latest }
	const host = ts.createCompilerHost(options)
	const originalGetSourceFile = host.getSourceFile.bind(host)
	host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
		const found = files.get(path.resolve(fileName))
		if (found) return ts.createSourceFile(fileName, found.text, languageVersion, true, fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
		return originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile)
	}
	const program = ts.createProgram({ rootNames: [...files.keys()], options, host })
	return { ts, checker: program.getTypeChecker(), files: new Map(program.getSourceFiles().map((sf) => [path.resolve(sf.fileName), sf])) }
}
function foldedSymbolString(node, ast, seen = new Set()) {
	const { ts, checker } = ast
	if (!node) return null
	if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
	if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression?.(node)) return foldedSymbolString(node.expression, ast, seen)
	if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
		const left = foldedSymbolString(node.left, ast, seen)
		const right = foldedSymbolString(node.right, ast, seen)
		return left === null || right === null ? null : left + right
	}
	if (ts.isTemplateExpression(node)) {
		let value = node.head.text
		for (const span of node.templateSpans) {
			const part = foldedSymbolString(span.expression, ast, seen)
			if (part === null) return null
			value += part + span.literal.text
		}
		return value
	}
	if (ts.isIdentifier(node)) {
		const symbol = checker.getSymbolAtLocation(node)
		const declaration = symbol?.valueDeclaration
		if (!symbol || !declaration || seen.has(symbol) || !ts.isVariableDeclaration(declaration) || !declaration.initializer || !(declaration.parent.flags & ts.NodeFlags.Const)) return null
		const next = new Set(seen)
		next.add(symbol)
		return foldedSymbolString(declaration.initializer, ast, next)
	}
	return null
}
function originalLine(ctx, rel, strippedLine) {
	const rows = ctx.sourceLineMaps?.get(rel)
	return rows?.[strippedLine - 1] || strippedLine
}
function checkSplitIdentifiers(ctx, ast, problems) {
	const { ts } = ast
	const tokens = ctx.reg.excludedTokens || []
	const patterns = (ctx.reg.genericPatterns || []).map((p) => ({ ...p, re: new RegExp(p.regex, p.flags || '') }))
	const expression = (node) => ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node) || ts.isBinaryExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node) || Boolean(ts.isSatisfiesExpression?.(node))
	for (const [absolute, sf] of ast.files) {
		const rel = path.relative(ctx.srcDir, absolute).split(path.sep).join('/')
		const text = sf.text
		const visit = (node) => {
			// 变量声明名标识符（const 名）不计折叠命中：其折叠值与初始化表达式相同，会把同一事实重复报送（同行、不同列）。仍递归子节点。
			const declaredName = ts.isIdentifier(node) && node.parent && ts.isVariableDeclaration(node.parent) && node.parent.name === node
			if (expression(node) && !declaredName) {
				const value = foldedSymbolString(node, ast)
				if (value !== null) {
					const parent = node.parent
					const parentValue = parent && expression(parent) ? foldedSymbolString(parent, ast) : null
					if (parentValue !== value) {
						const raw = node.getText(sf)
						const line = originalLine(ctx, rel, sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1)
						for (const token of tokens) if (value.includes(token) && !raw.includes(token)) problems.push(`constant-folded excluded QA identifier [${token}] src/${rel}:${line}`)
						for (const p of patterns) {
							p.re.lastIndex = 0
						const fullMatch = p.re.test(value)
						p.re.lastIndex = 0
						const rawMatch = p.re.test(raw)
						p.re.lastIndex = 0
						if (fullMatch && !rawMatch) problems.push(`constant-folded generic QA hit [${p.id}] src/${rel}:${line}`)
						}
					}
				}
			}
			ts.forEachChild(node, visit)
		}
		visit(sf)
	}
}
function checkEnvironmentReads(ctx, ast, problems) {
	const { ts, checker } = ast
	const whitelist = new Set(ctx.reg.envWhitelist || [])
	const processIsGlobal = (identifier) => {
		if (!ts.isIdentifier(identifier) || identifier.text !== 'process') return false
		const symbol = checker.getSymbolAtLocation(identifier)
		const local = (symbol?.declarations || []).some((decl) => {
			const file = path.resolve(decl.getSourceFile().fileName)
			return withinPath(file, path.resolve(ctx.srcDir)) && (ts.isVariableDeclaration(decl) || ts.isParameter(decl) || ts.isFunctionDeclaration(decl) || ts.isClassDeclaration(decl))
		})
		return !local
	}
	const envBase = (node) => {
		if (ts.isPropertyAccessExpression(node) && node.name.text === 'env' && processIsGlobal(node.expression)) return true
		return ts.isElementAccessExpression(node) && processIsGlobal(node.expression) && foldedSymbolString(node.argumentExpression, ast) === 'env'
	}
	let count = 0
	const record = (sf, rel, node, name) => {
		const line = originalLine(ctx, rel, sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1)
		if (name === null) problems.push(`process.env access is not a literal name: src/${rel}:${line}`)
		else if (!whitelist.has(name)) problems.push(`process.env read outside whitelist: src/${rel}:${line}: ${name}`)
	}
	for (const [absolute, sf] of ast.files) {
		const rel = path.relative(ctx.srcDir, absolute).split(path.sep).join('/')
		const visit = (node) => {
			if (envBase(node)) {
				count += 1
				const parent = node.parent
				if (parent && ts.isPropertyAccessExpression(parent) && parent.expression === node) record(sf, rel, node, parent.name.text)
				else if (parent && ts.isElementAccessExpression(parent) && parent.expression === node) record(sf, rel, node, foldedSymbolString(parent.argumentExpression, ast))
				else if (parent && ts.isVariableDeclaration(parent) && parent.initializer === node && ts.isObjectBindingPattern(parent.name)) {
					for (const element of parent.name.elements) {
						const key = element.propertyName || element.name
						const name = ts.isIdentifier(key) || ts.isStringLiteral(key) ? key.text : ts.isComputedPropertyName(key) ? foldedSymbolString(key.expression, ast) : null
						record(sf, rel, node, name)
					}
				} else record(sf, rel, node, null)
			}
			ts.forEachChild(node, visit)
		}
		visit(sf)
	}
	return count
}

// Check 2: runs on the text that the formal build would compile (markers removed in memory).
function checkStripped(ctx, opts = {}) {
	const { reg, ts } = ctx
	const problems = []
	const tokens = reg.excludedTokens || []
	const stripped = new Map()
	ctx.sourceLineMaps = new Map()
	for (const rel of ts) {
		try {
			const raw = ctx.read(rel)
			stripped.set(rel, stripMarked(raw, reg.markers || {}).text)
			ctx.sourceLineMaps.set(rel, sourceLineMap(raw, reg.markers || {}))
		} catch (e) {
			problems.push(`${rel}: ${e.message}`)
		}
	}
	let remaining = 0
	for (const [rel, text] of stripped) {
		text.split('\n').forEach((line, i) => {
			if (tokens.some((t) => line.includes(t))) {
				remaining += 1
				problems.push(`excluded test identifier remains after stripping: ${rel}:${originalLine(ctx, rel, i + 1)}: ${line.trim()}`)
			}
		})
	}
	const hits = []
	for (const [rel, text] of stripped) {
		text.split('\n').forEach((line, i) => {
			for (const p of reg.genericPatterns || []) {
				if (new RegExp(p.regex, p.flags || '').test(line)) hits.push({ file: rel, id: p.id, line: originalLine(ctx, rel, i + 1), text: line.trim() })
			}
		})
	}
	const waived = applyWaivers(hits, reg.waivers || [], ctx, problems)
	ctx.tsFrom = opts.tsFrom || ctx.pkgDir
	const ast = createSourceAst(ctx, stripped)
	checkSplitIdentifiers(ctx, ast, problems)
	const envReads = checkEnvironmentReads(ctx, ast, problems)

	const anchors = reg.productionAnchors || []
	for (const a of anchors) {
		if (!stripped.has(a.file)) problems.push(`production anchor file is not a stripped closure file: ${a.file}`)
		else if (!stripped.get(a.file).includes(a.text)) problems.push(`production anchor missing: ${a.file}: ${a.text}`)
	}

	const imports = checkRuntimeDependencyEdges(ctx, stripped, opts.tsFrom || ctx.pkgDir, problems, ast)

	return {
		id: 2,
		label: 'strip and rescan',
		summary: `${stripped.size} file(s) stripped as pure deletion; excluded identifiers remaining ${remaining}; generic hits outside markers ${hits.length} (waived ${waived}); process.env reads ${envReads}; anchors ${anchors.length}; imports ${imports}`,
		problems,
	}
}

// Validate network-sensitive lock inputs before npm is permitted to start.
function checkInstallSources(pkgDir) {
	const problems = []
	const readOrdinaryJson = (rel) => {
		const file = path.join(pkgDir, rel)
		try {
			const st = fs.lstatSync(file)
			if (!st.isFile() || st.isSymbolicLink()) throw new Error('must be an ordinary file')
			return JSON.parse(fs.readFileSync(file, 'utf8'))
		} catch (error) {
			problems.push(`${rel} is unavailable or invalid: ${error.message}`)
			return null
		}
	}
	const pkg = readOrdinaryJson('package.json')
	const lock = readOrdinaryJson('package-lock.json')
	if (!pkg || !lock) return problems
	if (lock.lockfileVersion !== 3 || !lock.packages || typeof lock.packages !== 'object' || Array.isArray(lock.packages)) problems.push('package-lock.json must be a v3 package lock with a packages map')
	const root = lock.packages?.['']
	if (!root || typeof root !== 'object' || Array.isArray(root)) problems.push('package-lock.json is missing its root package entry')
	for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
		const declared = pkg[field] || {}
		const locked = root?.[field] || {}
		if (canon(declared) !== canon(locked)) problems.push(`package-lock.json root ${field} differ from package.json`)
		for (const [name, spec] of Object.entries(declared)) {
			const entry = lock.packages?.[`node_modules/${name}`]
			if (!entry) {
				problems.push(`package-lock.json has no installed entry for direct dependency ${name}`)
				continue
			}
			const lockedVersion = /^\d+\.\d+\.\d+$/.test(String(entry.version || ''))
			const exact = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(spec))
			const range = /^([~^])(\d+)\.(\d+)\.(\d+)$/.exec(String(spec))
			let versionMatches = Boolean(lockedVersion && exact && entry.version === spec)
			if (lockedVersion && range) {
				const actual = String(entry.version).split('.').map(Number)
				const base = range.slice(2).map(Number)
				versionMatches = actual[0] === base[0] && (range[1] === '~' ? actual[1] === base[1] : base[0] !== 0 ? true : base[1] !== 0 ? actual[1] === base[1] : actual[2] === base[2]) && (actual[1] > base[1] || actual[1] === base[1] && actual[2] >= base[2])
			}
			if (!versionMatches) problems.push(`package-lock.json direct dependency ${name} version does not satisfy package.json ${spec}: got ${entry.version || 'missing'}`)
		}
	}
	const sriLength = { sha512: 64, sha384: 48, sha256: 32, sha1: 20 }
	const validSri = (value) => {
		if (typeof value !== 'string') return false
		const match = /^(sha512|sha384|sha256|sha1)-([A-Za-z0-9+/]+={0,2})$/.exec(value)
		if (!match) return false
		const bytes = Buffer.from(match[2], 'base64')
		return bytes.length === sriLength[match[1]] && bytes.toString('base64') === match[2]
	}
	for (const [key, entry] of Object.entries(lock.packages || {})) {
		if (key === '') continue
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
			problems.push(`package-lock.json ${key} has an invalid package entry`)
			continue
		}
		if (entry.link) problems.push(`package-lock.json ${key} is a link to a local path`)
		if (typeof entry.resolved !== 'string') problems.push(`package-lock.json ${key} has no resolved URL`)
		else {
			let url
			try { url = new URL(entry.resolved) } catch { url = null }
			if (!url || url.protocol !== 'https:' || url.hostname !== 'registry.npmjs.org' || url.port || url.username || url.password || url.search || url.hash || !url.pathname.startsWith('/')) problems.push(`package-lock.json ${key} resolves outside the npm registry`)
		}
		if (typeof entry.integrity !== 'string' || !entry.integrity.split(/\s+/).filter(Boolean).some(validSri)) problems.push(`package-lock.json ${key} has no valid integrity hash`)
	}
	return problems
}

// Check 3.
function checkSwitches(ctx) {
	const { pkgDir, reg } = ctx
	const problems = []
	const tokens = reg.excludedTokens || []
	const rel = readJson(path.join(pkgDir, RELEASE_TSCONFIG), problems, RELEASE_TSCONFIG)
	const base = readJson(path.join(pkgDir, 'tsconfig.json'), problems, 'tsconfig.json')
	if (rel) {
		for (const k of Object.keys(rel)) if (k !== 'compilerOptions' && k !== 'include') problems.push(`${RELEASE_TSCONFIG} has a key outside compilerOptions and include: ${k}`)
		if (canon(rel.include) !== canon(RELEASE_INCLUDE)) problems.push(`${RELEASE_TSCONFIG} include must be ${JSON.stringify(RELEASE_INCLUDE)}, has ${JSON.stringify(rel.include)}`)
		if (base && canon(rel.compilerOptions) !== canon(base.compilerOptions)) problems.push(`${RELEASE_TSCONFIG} compilerOptions differ from tsconfig.json`)
	}
	const pkg = readJson(path.join(pkgDir, 'package.json'), problems, 'package.json')
	if (pkg) {
		const scripts = pkg.scripts || {}
		if (scripts['build:release'] !== RETIRED_BUILD) problems.push('package.json build:release must be the retired refusal that points to release/build-release.sh')
		for (const [name, cmd] of Object.entries(scripts)) {
			if (/qa/i.test(name)) problems.push(`package.json script name carries a QA label: ${name}`)
			if (tokens.some((t) => String(cmd).includes(t))) problems.push(`package.json script carries a QA switch: ${name}: ${cmd}`)
		}
		for (const [field, exact] of [['dependencies', true], ['devDependencies', false], ['optionalDependencies', true]]) {
			for (const [name, spec] of Object.entries(pkg[field] || {})) {
				const ok = exact ? SEMVER_EXACT.test(String(spec)) : SEMVER_RANGE.test(String(spec))
				if (!ok) problems.push(`${field} entry is not pinned to a semver version: ${name} ${spec}`)
			}
		}
		problems.push(...checkProductManifest(JSON.parse(productPackageJson(pkg))))
	}
	const lock = readJson(path.join(pkgDir, 'package-lock.json'), problems, 'package-lock.json')
	let lockEntries = 0
	if (lock) {
		for (const [key, entry] of Object.entries(lock.packages || {})) {
			if (key === '') continue
			lockEntries += 1
			if (entry.link) problems.push(`package-lock.json ${key} is a link to a local path`)
			if (!entry.resolved) problems.push(`package-lock.json ${key} has no resolved URL`)
			else if (!String(entry.resolved).startsWith(REGISTRY_PREFIX)) problems.push(`package-lock.json ${key} resolves outside the npm registry: ${entry.resolved}`)
			if (entry.resolved && !entry.integrity) problems.push(`package-lock.json ${key} has no integrity hash`)
		}
	}
	const deployRoot = path.join(pkgDir, 'deploy')
	const deployFiles = fs.existsSync(deployRoot) ? walk(deployRoot) : []
	const kdf = reg.kdf || { key: 'scryptN', min: 262144 }
	const kdfRe = new RegExp(`"${kdf.key}"\\s*:\\s*([^,}\\s]+)`)
	for (const f of deployFiles) {
		const text = fs.readFileSync(path.join(deployRoot, f), 'utf8')
		text.split('\n').forEach((line, i) => {
			if (tokens.some((t) => line.includes(t))) problems.push(`deployment file carries a QA switch: deploy/${f}:${i + 1}: ${line.trim()}`)
			const m = kdfRe.exec(line)
			if (m) {
				const v = Number(m[1])
				if (!Number.isFinite(v) || v < kdf.min) problems.push(`deployment ${kdf.key} below ${kdf.min}: deploy/${f}:${i + 1}: ${m[1]}`)
			}
		})
	}
	// The formal build script lives in release/ and must not carry a QA switch either.
	const releaseRoot = path.join(pkgDir, 'release')
	const releaseFiles = fs.existsSync(releaseRoot) ? walk(releaseRoot) : []
	for (const f of releaseFiles) {
		fs.readFileSync(path.join(releaseRoot, f), 'utf8').split('\n').forEach((line, i) => {
			if (tokens.some((t) => line.includes(t))) problems.push(`build script carries a QA switch: release/${f}:${i + 1}: ${line.trim()}`)
		})
	}
	for (const rel of reg.staticScanFiles || []) {
		const file = path.resolve(pkgDir, rel)
		if (!withinPath(file, realOf(pkgDir)) || !fs.existsSync(file) || !fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink()) {
			problems.push(`static scan input is not an in-package regular file: ${rel}`)
			continue
		}
		fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
			if (tokens.some((t) => line.includes(t))) problems.push(`static build input carries a QA switch: ${rel}:${i + 1}: ${line.trim()}`)
		})
	}
	return {
		id: 3,
		label: 'formal build, service switches and dependency locks',
		summary: `${RELEASE_TSCONFIG} and build:release checked; lock entries ${lockEntries}; deployment files ${deployFiles.length}; release files ${releaseFiles.length}`,
		problems,
	}
}

// Formal product package.json: only the fields the installed product needs, in a fixed key order, with sorted
// dependency maps and a trailing LF. No scripts, so no test entry and no lifecycle hook reaches the product.
function sortDeep(value) {
	if (Array.isArray(value)) return value.map(sortDeep)
	if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortDeep(value[k])]))
	return value
}
function productPackageJson(pkg) {
	const out = {}
	for (const key of PRODUCT_KEYS) if (pkg && Object.prototype.hasOwnProperty.call(pkg, key)) out[key] = sortDeep(pkg[key])
	return `${JSON.stringify(out, null, 2)}\n`
}
// Returns the list of problems (empty when the object is an acceptable product package.json).
function checkProductManifest(obj) {
	if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return ['product package.json is not an object']
	const problems = []
	for (const k of Object.keys(obj)) if (!PRODUCT_KEYS.includes(k)) problems.push(`product package.json carries a key outside the formal set: ${k}`)
	if (Object.prototype.hasOwnProperty.call(obj, 'scripts')) problems.push('product package.json carries scripts')
	for (const k of ['name', 'version']) if (typeof obj[k] !== 'string') problems.push(`product package.json ${k} is not a string`)
	const keysOf = (v, out) => {
		if (Array.isArray(v)) for (const x of v) keysOf(x, out)
		else if (v && typeof v === 'object') {
			for (const k of Object.keys(v)) {
				out.push(k)
				keysOf(v[k], out)
			}
		}
		return out
	}
	for (const k of keysOf(obj, [])) {
		if (k.startsWith('test:') || LIFECYCLE.includes(k)) problems.push(`product package.json carries a test or lifecycle entry: ${k}`)
	}
	return problems
}

function fileBytesNoLink(file, label, problems) {
	let stat
	try { stat = fs.lstatSync(file) } catch (e) {
		problems.push(`${label} is missing or unreadable: ${e.message}`)
		return null
	}
	if (!stat.isFile() || stat.isSymbolicLink()) {
		problems.push(`${label} must be an ordinary regular file, not a link`)
		return null
	}
	return fs.readFileSync(file)
}
function manifestBody(bytes, label, problems) {
	const rows = bytes.toString('utf8').split(/\r?\n/).filter((line) => line && !line.startsWith('#'))
	const paths = []
	for (let i = 0; i < rows.length; i += 1) {
		const match = /^([0-9a-f]{64})  (.+)$/.exec(rows[i])
		if (!match) { problems.push(`${label} has an invalid manifest row at body line ${i + 1}`); continue }
		const rel = match[2]
		if (path.posix.isAbsolute(rel) || rel.includes('\\') || rel.split('/').some((part) => !part || part === '.' || part === '..')) problems.push(`${label} has an unsafe product path at body line ${i + 1}: ${rel}`)
		paths.push(rel)
	}
	if (!rows.length) problems.push(`${label} has an empty manifest body`)
	if (new Set(paths).size !== paths.length) problems.push(`${label} has duplicate product paths`)
	const sorted = [...paths].sort()
	if (paths.some((item, i) => item !== sorted[i])) problems.push(`${label} product paths are not sorted`)
	return Buffer.from(rows.length ? `${rows.join('\n')}\n` : '', 'utf8')
}
function checkManifestFiles(expectedPath, generatedPath) {
	const problems = []
	const expectedBytes = fileBytesNoLink(expectedPath, 'expected MANIFEST snapshot', problems)
	const generatedBytes = fileBytesNoLink(generatedPath, 'generated MANIFEST body', problems)
	if (expectedBytes && (fs.statSync(expectedPath).mode & 0o222)) problems.push('expected MANIFEST snapshot is not read-only')
	if (!expectedBytes || !generatedBytes) return problems
	const expectedBody = manifestBody(expectedBytes, 'expected MANIFEST', problems)
	const generatedBody = manifestBody(generatedBytes, 'generated MANIFEST', problems)
	if (!expectedBody.equals(generatedBody)) problems.push('generated manifest body differs from the immutable archive-fixed expected MANIFEST')
	return problems
}

// Product paths are either checked against the actual registered emit list (formal build), or shape-checked by the CLI.
function checkProductDir(dir, sourcePkg = null) {
	const problems = []
	const obj = readJson(path.join(dir, 'package.json'), problems, 'product package.json')
	if (obj) problems.push(...checkProductManifest(obj))
	const files = fs.existsSync(dir) ? walk(dir) : []
	if (!files.includes('package-lock.json')) problems.push('product package-lock.json is missing')
	const compiled = files.filter((f) => f.startsWith('dist/src/') && f.endsWith('.js'))
	if (compiled.length === 0) problems.push('product has no compiled files under dist/src')
	for (const f of compiled) if (/(?:^|\/)[^/]*\.(?:test|spec)\.js$/i.test(f)) problems.push(`product carries a test-shaped compiled path: ${f}`)
	if (sourcePkg) {
		const registry = readJson(path.join(sourcePkg, 'release-gate', 'exclusion-list.json'), problems, 'source exclusion-list.json')
		const expected = new Set(((registry && registry.closure) || []).filter((f) => !f.endsWith('.d.ts')).map((f) => `dist/src/${f.replace(/\.tsx?$/, '.js')}`))
		for (const f of expected) if (!compiled.includes(f)) problems.push(`product compiled path missing from formal emit list: ${f}`)
		for (const f of compiled) if (!expected.has(f)) problems.push(`product compiled path set mismatch: ${f}`)
	}
	for (const f of files) {
		if (fs.lstatSync(path.join(dir, f)).isSymbolicLink()) problems.push(`product symlink is forbidden: ${f}`)
		if (f === 'package.json' || f === 'package-lock.json' || compiled.includes(f)) continue
		problems.push(`product carries an unexpected file: ${f}`)
	}
	return problems
}

// Compares the two compiles (plain: before stripping; stripped: after). Only the compiled files of registered marker
// files may differ. The file sets must be equal.
function checkStripDiff(pkgDir, plainDir, strippedDir) {
	const problems = []
	const reg = readJson(path.join(pkgDir, 'release-gate', 'exclusion-list.json'), problems, 'exclusion-list.json')
	const registered = new Set(((reg && reg.markerSegments) || []).map((s) => s.file.replace(/\.ts$/, '.js')))
	for (const [label, dir] of [['plain', plainDir], ['stripped', strippedDir]]) {
		if (!fs.existsSync(dir)) problems.push(`${label} compile output is missing: ${dir}`)
	}
	if (problems.length) return { problems, differing: [] }
	const plain = walk(plainDir)
	const stripped = walk(strippedDir)
	for (const f of plain) if (!stripped.includes(f)) problems.push(`compiled file missing from the stripped build: ${f}`)
	for (const f of stripped) if (!plain.includes(f)) problems.push(`compiled file missing from the plain build: ${f}`)
	const differing = []
	for (const f of plain) {
		if (!stripped.includes(f)) continue
		const a = fs.readFileSync(path.join(plainDir, f))
		const b = fs.readFileSync(path.join(strippedDir, f))
		if (!a.equals(b)) differing.push(f)
	}
	for (const f of differing) if (!registered.has(f)) problems.push(`compiled output differs outside the registered marker files: ${f}`)
	return { problems, differing }
}

function runAll(pkgDir, opts = {}) {
	const results = []
	const safe = (id, label, fn) => {
		try {
			results.push(fn())
		} catch (e) {
			results.push({ id, label, summary: 'internal error', problems: [`internal error: ${e.message}`] })
		}
	}
	safe(0, 'release-gate pins', () => checkPins(pkgDir))
	const ctx = loadContext(pkgDir)
	if (ctx.error) {
		results.push({ id: 1, label: 'QA configuration coverage', summary: 'registry not loaded', problems: ctx.error })
		results.push({ id: 2, label: 'strip and rescan', summary: 'registry not loaded', problems: ctx.error })
		results.push({ id: 3, label: 'formal build, service switches and dependency locks', summary: 'registry not loaded', problems: ctx.error })
		return results
	}
	safe(1, 'QA configuration coverage', () => checkCoverage(ctx, opts))
	safe(2, 'strip and rescan', () => checkStripped(ctx, opts))
	safe(3, 'formal build, service switches and dependency locks', () => checkSwitches(ctx))
	return results
}

function printResults(results, prefix) {
	for (const r of results) {
		process.stdout.write(`${prefix} ${r.id} ${r.label}: ${r.summary} ${r.problems.length ? 'FAIL' : 'PASS'}\n`)
		for (const p of r.problems) process.stdout.write(`    - ${p}\n`)
	}
}

module.exports = {
	runAll,
	checkPins,
	loadContext,
	checkCoverage,
	registryMinimumProblems,
	MIN_EXCLUDED_TOKENS,
	MIN_GENERIC_IDS,
	checkStripped,
	checkSwitches,
	checkInstallSources,
	printResults,
	scanMarkers,
	sha256,
	walk,
	PINNED,
	productPackageJson,
	checkProductManifest,
	checkProductDir,
	checkManifestFiles,
	checkStripDiff,
}

function reportProblems(label, problems) {
	for (const p of problems) process.stdout.write(`    - ${p}\n`)
	process.stdout.write(`[${label}] RESULT: ${problems.length ? 'FAIL' : 'PASS'}\n`)
	return problems.length ? 1 : 0
}

function cli(argv) {
	const usage = (msg) => {
		process.stderr.write(`gate: ${msg}\n`)
		return 2
	}
	const mode = argv[0]
	if (mode === '--check-manifest') {
		if (!argv[1] || !argv[2]) return usage('usage: gate.cjs --check-manifest <read-only expected snapshot> <generated manifest body>')
		return reportProblems('manifest', checkManifestFiles(path.resolve(argv[1]), path.resolve(argv[2])))
	}
	if (mode === '--emit-product-package-json') {
		if (!argv[1]) return usage('usage: gate.cjs --emit-product-package-json <package directory>')
		const problems = []
		const pkg = readJson(path.join(path.resolve(argv[1]), 'package.json'), problems, 'package.json')
		if (!pkg) return reportProblems('product', problems)
		const text = productPackageJson(pkg)
		const bad = checkProductManifest(JSON.parse(text))
		if (bad.length) return reportProblems('product', bad)
		process.stdout.write(text)
		return 0
	}
	if (mode === '--check-product') {
		if (!argv[1]) return usage('usage: gate.cjs --check-product <product directory> [--source <wallet-signer source package>]')
		const sourceAt = argv.indexOf('--source')
		if (sourceAt >= 0 && !argv[sourceAt + 1]) return usage('usage: --source requires a package directory')
		return reportProblems('product', checkProductDir(path.resolve(argv[1]), sourceAt >= 0 ? path.resolve(argv[sourceAt + 1]) : null))
	}
	if (mode === '--check-strip-diff') {
		if (!argv[1] || !argv[2] || !argv[3]) return usage('usage: gate.cjs --check-strip-diff <package directory> <plain dist/src> <stripped dist/src>')
		const { problems, differing } = checkStripDiff(path.resolve(argv[1]), path.resolve(argv[2]), path.resolve(argv[3]))
		process.stdout.write(`[strip-diff] compiled files differing between the two builds: ${differing.length} (${differing.join(', ') || 'none'})\n`)
		return reportProblems('strip-diff', problems)
	}
	if (!mode) return usage('usage: gate.cjs <package directory>')
	const pkgDir = path.resolve(mode)
	if (!fs.existsSync(path.join(pkgDir, 'src'))) return usage(`src not found under ${pkgDir}`)
	const toolchainAt = argv.indexOf('--toolchain')
	if (toolchainAt >= 0 && !argv[toolchainAt + 1]) return usage('--toolchain requires an npm-ci install directory')
	const results = runAll(pkgDir, { tsFrom: toolchainAt >= 0 ? path.resolve(argv[toolchainAt + 1]) : pkgDir })
	printResults(results, '[gate]')
	const pass = results.every((r) => r.problems.length === 0)
	process.stdout.write(`[gate] RESULT: ${pass ? 'PASS' : 'FAIL'}\n`)
	return pass ? 0 : 1
}

if (require.main === module) process.exitCode = cli(process.argv.slice(2))
