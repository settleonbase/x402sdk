#!/usr/bin/env node
'use strict'
// Release gate for the wallet-signer production closure (CL signer, r2.7 G1).
// Input: the package directory (packages/wallet-signer). It reads only and never writes.
// Checks:
//   0  pins: every release-gate file matches GATE.expected.sha256, and no unpinned file exists
//   1  closure and marker coverage: src .ts files equal the registered closure; marker structure; excluded
//      identifiers outside markers; TypeScript API cross-check of the closure (mandatory: typescript must resolve from
//      tsFrom, default the package directory; an unresolvable typescript FAILs, never skips); detector literals in
//      release-gate registered per file with exact counts and file sha256 (judgement rule A)
//   2  after pure-deletion stripping: no excluded identifiers; generic QA hits are waived only by reviewed entries
//      (file sha256 bound, hit count exact); process.env reads limited to the whitelist; production anchors present;
//      imports stay inside src and on registered dependencies
//   3  formal build and service switches: tsconfig.release.json, formal build script, dependency pins and lockfile
//      sources, deployment files and the release/ build script free of QA switches, KDF floor
// Usage: node release-gate/gate.cjs <package directory>
// Exit codes: 0 PASS, 1 FAIL, 2 usage error. frozen-source-check.cjs runs these same functions on export copies.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { stripMarked } = require('./strip-marked.cjs')

const PIN_FILE = 'GATE.expected.sha256'
const PINNED = ['exclusion-list.json', 'gate.cjs', 'strip-marked.cjs', 'frozen-source-check.cjs', 'tests/gate-selftest.cjs']
const RELEASE_TSCONFIG = 'tsconfig.release.json'
const RELEASE_INCLUDE = ['src/**/*.ts']
const FORMAL_BUILD = 'tsc -p tsconfig.release.json'
const REGISTRY_PREFIX = 'https://registry.npmjs.org/'
const SEMVER_EXACT = /^\d+\.\d+\.\d+$/
const SEMVER_RANGE = /^[\^~]?\d+\.\d+\.\d+$/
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

function walk(dir, base = dir, out = []) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort(byName)) {
		if (entry.name === '.DS_Store') continue
		const full = path.join(dir, entry.name)
		if (entry.isDirectory()) walk(full, base, out)
		else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'))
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
	return {
		pkgDir,
		srcDir,
		reg,
		ts: all.filter((f) => f.endsWith('.ts')),
		other: all.filter((f) => !f.endsWith('.ts')),
		read: (rel) => fs.readFileSync(path.join(srcDir, rel), 'utf8'),
	}
}

// Check 0.
function checkPins(gateDir) {
	const problems = []
	const pinned = new Map()
	const pinPath = path.join(gateDir, PIN_FILE)
	if (!fs.existsSync(pinPath)) problems.push(`${PIN_FILE} is missing`)
	else {
		for (const row of fs.readFileSync(pinPath, 'utf8').split('\n').filter(Boolean)) {
			const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(row)
			if (!m) problems.push(`bad pin row: ${row}`)
			else pinned.set(m[2], m[1])
		}
	}
	for (const name of PINNED) if (!pinned.has(name)) problems.push(`not pinned: ${name}`)
	const actual = fs.existsSync(gateDir) ? walk(gateDir).filter((f) => f !== PIN_FILE) : []
	for (const f of actual) if (!pinned.has(f)) problems.push(`unpinned gate file: ${f}`)
	for (const [name, want] of pinned) {
		const file = path.join(gateDir, name)
		if (!fs.existsSync(file)) problems.push(`pinned file missing: ${name}`)
		else {
			const got = sha256(file)
			if (got !== want) problems.push(`pin mismatch: ${name} (pinned ${want}, actual ${got})`)
		}
	}
	return { id: 0, label: 'release-gate pins', summary: `${pinned.size} file(s) checked against ${PIN_FILE}`, problems }
}

// The TypeScript API cross-check is mandatory. typescript must resolve from tsFrom (the exported package directory,
// which carries node_modules). When it does not, the check FAILs; it is never skipped.
function checkTypeScriptClosure(ctx, tsFrom) {
	let tsPath
	try {
		tsPath = require.resolve('typescript', { paths: [tsFrom] })
	} catch {
		const problem = `TypeScript closure cross-check cannot run: typescript is not resolvable from ${tsFrom}`
		return { note: `cannot run (typescript is not resolvable from ${tsFrom})`, problems: [problem] }
	}
	const ts = require(tsPath)
	const cfg = ts.readConfigFile(path.join(ctx.pkgDir, RELEASE_TSCONFIG), ts.sys.readFile)
	if (cfg.error) return { note: 'failed', problems: [`TypeScript cannot read ${RELEASE_TSCONFIG}`] }
	const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, ctx.pkgDir)
	const problems = parsed.errors.map((d) => `TypeScript config error: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`)
	const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options })
	const realOf = (p) => {
		try {
			return fs.realpathSync(p)
		} catch {
			return path.resolve(p)
		}
	}
	const realSrc = realOf(ctx.srcDir)
	const reached = new Set()
	for (const sf of program.getSourceFiles()) {
		if (program.isSourceFileDefaultLibrary(sf)) continue
		const file = realOf(sf.fileName)
		if (/[\\/]node_modules[\\/]/.test(file)) continue
		const rel = path.relative(realSrc, file).split(path.sep).join('/')
		if (rel.startsWith('..') || path.isAbsolute(rel)) problems.push(`TypeScript program pulls in a file outside src: ${file}`)
		else reached.add(rel)
	}
	for (const f of reached) if (!ctx.ts.includes(f)) problems.push(`TypeScript program reaches a file outside the closure: ${f}`)
	for (const f of ctx.ts) if (!reached.has(f)) problems.push(`closure file not reached by the TypeScript program: ${f}`)
	return { note: `ran (${reached.size} file(s) reached)`, problems }
}

// Detector literals (judgement rule A): every excluded token written in release-gate code (the detectors and their
// negative controls) is registered per file with its occurrence count and the file sha256. An unregistered literal,
// a count that differs, a changed file or a stale entry FAILs. The closure scan is unchanged; this scan covers only
// release-gate itself. The data files (the registry and the pin file) are not scanned.
const DATA_FILES = new Set(['exclusion-list.json', PIN_FILE])
function checkDetectorLiterals(ctx) {
	const { reg, pkgDir } = ctx
	const gateDir = path.join(pkgDir, 'release-gate')
	const tokens = reg.excludedTokens || []
	const entries = reg.detectorLiterals || []
	const problems = []
	const keys = entries.map((e) => `${e.file}\u0000${e.literal}`)
	if (new Set(keys).size !== keys.length) problems.push('duplicate detector literal entry in exclusion-list.json')
	const files = walk(gateDir).filter((f) => !DATA_FILES.has(f))
	const counted = new Map()
	let occurrences = 0
	for (const rel of files) {
		const file = path.join(gateDir, rel)
		const text = fs.readFileSync(file, 'utf8')
		const lines = text.split('\n')
		const actual = sha256(file)
		for (const token of tokens) {
			const n = text.split(token).length - 1
			if (n === 0) continue
			occurrences += n
			counted.set(`${rel}\u0000${token}`, n)
			const where = lines
				.map((l, i) => (l.includes(token) ? `${i + 1}: ${l.trim().slice(0, 160)}` : null))
				.filter(Boolean)
				.join(' | ')
			const at = `release-gate/${rel} "${token}" x${n} at line ${where}`
			const entry = entries.find((e) => e.file === rel && e.literal === token)
			if (!entry) problems.push(`unregistered detector literal: ${at}`)
			else {
				if (!entry.reason || !String(entry.reason).trim()) problems.push(`detector literal without reason: release-gate/${rel} "${token}"`)
				if (entry.sha256 !== actual) problems.push(`detector literal waiver void: release-gate/${rel} "${token}" registered sha256 ${entry.sha256}, actual ${actual}`)
				if (entry.count !== n) problems.push(`detector literal count mismatch: ${at}; registered ${entry.count}, found ${n}`)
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

// Check 1.
function checkCoverage(ctx, opts = {}) {
	const { reg, ts, other } = ctx
	const problems = []
	const markers = reg.markers || {}
	const closure = reg.closure || []
	const srcNon = reg.srcNonCompiled || []
	const tokens = reg.excludedTokens || []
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
				problems.push(`known test hook outside a marker: ${rel}:${i + 1}: ${line.trim()}`)
			}
		})
	}
	const tsc = checkTypeScriptClosure(ctx, opts.tsFrom || ctx.pkgDir)
	problems.push(...tsc.problems)
	const det = checkDetectorLiterals(ctx)
	problems.push(...det.problems)
	return {
		id: 1,
		label: 'QA configuration coverage',
		summary: `${ts.length} closure .ts file(s), ${spans} marker span(s), excluded identifiers outside markers ${outside}, TypeScript closure cross-check ${tsc.note}; ${det.summary}`,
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

// Check 2: runs on the text that the formal build would compile (markers removed in memory).
function checkStripped(ctx) {
	const { reg, ts } = ctx
	const problems = []
	const tokens = reg.excludedTokens || []
	const stripped = new Map()
	for (const rel of ts) {
		try {
			stripped.set(rel, stripMarked(ctx.read(rel), reg.markers || {}).text)
		} catch (e) {
			problems.push(`${rel}: ${e.message}`)
		}
	}
	let remaining = 0
	for (const [rel, text] of stripped) {
		text.split('\n').forEach((line, i) => {
			if (tokens.some((t) => line.includes(t))) {
				remaining += 1
				problems.push(`excluded test identifier remains after stripping: ${rel}:${i + 1}: ${line.trim()}`)
			}
		})
	}
	const hits = []
	for (const [rel, text] of stripped) {
		text.split('\n').forEach((line, i) => {
			for (const p of reg.genericPatterns || []) {
				if (new RegExp(p.regex).test(line)) hits.push({ file: rel, id: p.id, line: i + 1, text: line.trim() })
			}
		})
	}
	const waived = applyWaivers(hits, reg.waivers || [], ctx, problems)

	const whitelist = new Set(reg.envWhitelist || [])
	let envReads = 0
	for (const [rel, text] of stripped) {
		text.split('\n').forEach((line, i) => {
			let at = line.indexOf('process.env')
			while (at >= 0) {
				envReads += 1
				const rest = line.slice(at + 'process.env'.length)
				const dot = /^\s*\.\s*([A-Za-z_$][\w$]*)/.exec(rest)
				const brk = /^\s*\[\s*(['"])([^'"]*)\1\s*\]/.exec(rest)
				const name = dot ? dot[1] : brk ? brk[2] : null
				if (name === null) problems.push(`process.env access is not a literal name: ${rel}:${i + 1}: ${line.trim()}`)
				else if (!whitelist.has(name)) problems.push(`process.env read outside whitelist: ${rel}:${i + 1}: ${name}`)
				at = line.indexOf('process.env', at + 1)
			}
		})
	}

	const anchors = reg.productionAnchors || []
	for (const a of anchors) {
		if (!stripped.has(a.file)) problems.push(`production anchor file is not a stripped closure file: ${a.file}`)
		else if (!stripped.get(a.file).includes(a.text)) problems.push(`production anchor missing: ${a.file}: ${a.text}`)
	}

	const pkg = readJson(path.join(ctx.pkgDir, 'package.json'), problems, 'package.json')
	const deps = new Set(Object.keys((pkg && pkg.dependencies) || {}))
	const builtins = new Set(require('node:module').builtinModules)
	const closureSet = new Set(ts)
	let imports = 0
	for (const [rel, text] of stripped) {
		text.split('\n').forEach((line, i) => {
			for (const spec of specsOf(line)) {
				imports += 1
				if (spec.startsWith('.')) {
					const target = path.relative(ctx.srcDir, path.resolve(path.dirname(path.join(ctx.srcDir, rel)), spec)).split(path.sep).join('/')
					if (target.startsWith('..') || path.isAbsolute(target)) problems.push(`import escapes src: ${rel}:${i + 1}: ${spec}`)
					else if (!resolvesInClosure(target, closureSet)) problems.push(`relative import is not a closure file: ${rel}:${i + 1}: ${spec}`)
				} else if (spec.startsWith('node:') || builtins.has(spec)) {
					// Node built-in: allowed.
				} else {
					const parts = spec.split('/')
					const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
					if (!deps.has(name)) problems.push(`import of a package outside dependencies: ${rel}:${i + 1}: ${spec}`)
				}
			}
		})
	}

	return {
		id: 2,
		label: 'strip and rescan',
		summary: `${stripped.size} file(s) stripped as pure deletion; excluded identifiers remaining ${remaining}; generic hits outside markers ${hits.length} (waived ${waived}); process.env reads ${envReads}; anchors ${anchors.length}; imports ${imports}`,
		problems,
	}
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
		if (scripts['build:release'] !== FORMAL_BUILD) problems.push(`package.json build:release must be "${FORMAL_BUILD}"`)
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
	return {
		id: 3,
		label: 'formal build, service switches and dependency locks',
		summary: `${RELEASE_TSCONFIG} and build:release checked; lock entries ${lockEntries}; deployment files ${deployFiles.length}; release files ${releaseFiles.length}`,
		problems,
	}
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
	safe(0, 'release-gate pins', () => checkPins(path.join(pkgDir, 'release-gate')))
	const ctx = loadContext(pkgDir)
	if (ctx.error) {
		results.push({ id: 1, label: 'QA configuration coverage', summary: 'registry not loaded', problems: ctx.error })
		results.push({ id: 2, label: 'strip and rescan', summary: 'registry not loaded', problems: ctx.error })
		results.push({ id: 3, label: 'formal build, service switches and dependency locks', summary: 'registry not loaded', problems: ctx.error })
		return results
	}
	safe(1, 'QA configuration coverage', () => checkCoverage(ctx, opts))
	safe(2, 'strip and rescan', () => checkStripped(ctx))
	safe(3, 'formal build, service switches and dependency locks', () => checkSwitches(ctx))
	return results
}

function printResults(results, prefix) {
	for (const r of results) {
		process.stdout.write(`${prefix} ${r.id} ${r.label}: ${r.summary} ${r.problems.length ? 'FAIL' : 'PASS'}\n`)
		for (const p of r.problems) process.stdout.write(`    - ${p}\n`)
	}
}

module.exports = { runAll, checkPins, loadContext, checkCoverage, checkStripped, checkSwitches, printResults, scanMarkers, sha256, walk }

if (require.main === module) {
	const arg = process.argv[2]
	if (!arg) {
		process.stderr.write('usage: gate.cjs <package directory>\n')
		process.exit(2)
	}
	const pkgDir = path.resolve(arg)
	if (!fs.existsSync(path.join(pkgDir, 'src'))) {
		process.stderr.write(`gate: src not found under ${pkgDir}\n`)
		process.exit(2)
	}
	const results = runAll(pkgDir)
	printResults(results, '[gate]')
	const pass = results.every((r) => r.problems.length === 0)
	process.stdout.write(`[gate] RESULT: ${pass ? 'PASS' : 'FAIL'}\n`)
	process.exitCode = pass ? 0 : 1
}
