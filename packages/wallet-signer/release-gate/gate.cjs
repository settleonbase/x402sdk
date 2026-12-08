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
const path = require('node:path')
const crypto = require('node:crypto')
const { stripMarked } = require('./strip-marked.cjs')

const PIN_FILE = 'GATE.expected.sha256'
// Pinned files, relative to the package root. Changing any of them voids the pin until it is re-registered.
const PINNED = [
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
const FORMAL_BUILD = 'tsc -p tsconfig.release.json'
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
		else if (entry.isFile()) out.push(rel)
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
		else {
			const got = sha256(file)
			if (got !== want) problems.push(`pin mismatch: ${name} (pinned ${want}, actual ${got})`)
		}
	}
	return { id: 0, label: 'release-gate pins', summary: `${pinned.size} file(s) checked against ${PIN_FILE}`, problems }
}

// The TypeScript API cross-check is mandatory. typescript must resolve from tsFrom and lie inside tsFrom/node_modules
// (a symbolic link to a shared node_modules tree is accepted once resolved). A copy found in an ancestor directory is
// refused. When it cannot run, the check FAILs; it is never skipped.
function checkTypeScriptClosure(ctx, tsFrom) {
	let tsPath
	try {
		tsPath = require.resolve('typescript', { paths: [tsFrom] })
	} catch {
		const problem = `TypeScript closure cross-check cannot run: typescript is not resolvable from ${tsFrom}`
		return { note: `cannot run (typescript is not resolvable from ${tsFrom})`, problems: [problem] }
	}
	const nmRoot = path.join(tsFrom, 'node_modules')
	if (!realOf(tsPath).startsWith(`${realOf(nmRoot)}${path.sep}`)) {
		const problem = `TypeScript closure cross-check cannot run: typescript resolves to ${tsPath}, outside ${nmRoot}`
		return { note: `cannot run (typescript resolves outside ${nmRoot})`, problems: [problem] }
	}
	const ts = require(tsPath)
	const cfg = ts.readConfigFile(path.join(ctx.pkgDir, RELEASE_TSCONFIG), ts.sys.readFile)
	if (cfg.error) return { note: 'failed', problems: [`TypeScript cannot read ${RELEASE_TSCONFIG}`] }
	const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, ctx.pkgDir)
	const problems = parsed.errors.map((d) => `TypeScript config error: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`)
	const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options })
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
	const files = walk(gateDir).filter((f) => !DATA_FILES.has(f))
	const counted = new Set()
	let occurrences = 0
	for (const rel of files) {
		const file = path.join(gateDir, rel)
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
			const at = `release-gate/${rel} "${literal}" x${o.n} at line ${o.lines.join(' | ')}`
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

// Internal numbers across the package: every text file, node_modules and dist excluded. The release-gate files other than the
// data files are judged by checkDetectorLiterals. The data files are scanned with the literal field of each registry entry
// masked: those literals are verified against their files by checkDetectorLiterals, and the registry never names its own hash.
const LITERAL_FIELD = /("literal"\s*:\s*")[^"]*(")/g
function checkInternalNumbers(ctx) {
	const { pkgDir } = ctx
	const problems = []
	let files = 0
	let hits = 0
	for (const rel of walk(pkgDir, pkgDir, [], (r) => /^(node_modules|dist)(\/|$)/.test(r))) {
		if (rel.startsWith('release-gate/') && !DATA_FILES.has(rel.slice('release-gate/'.length))) continue
		let text = fs.readFileSync(path.join(pkgDir, rel), 'utf8')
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
	const problems = []
	const markers = reg.markers || {}
	const closure = reg.closure || []
	const srcNon = reg.srcNonCompiled || []
	const tokens = reg.excludedTokens || []
	const schemaSources = ['closure', 'markers', 'excludedTokens', 'genericPatterns', 'envWhitelist', 'productionAnchors', 'markerSegments', 'waivers', 'detectorLiterals', 'kdf', 'negativeControls']
	const waiverFields = ['file', 'id', 'line', 'sha256', 'count', 'reason']
	const ncIds = [...Array.from({ length: 26 }, (_unused, i) => `NC${i + 1}`), 'NC-A', 'NC-B', 'NC-C', 'NC-D', 'NC-E', 'NC-F']
	if (reg.schemaVersion !== 1) problems.push('exclusion-list schemaVersion must be 1')
	for (const name of schemaSources) if (!(reg.ruleSources || []).includes(name)) problems.push(`exclusion-list ruleSources is missing ${name}`)
	for (const name of ['test/**', 'p0/**', 'release-gate/tests/**']) if (!(reg.allowedTestPaths || []).includes(name)) problems.push(`exclusion-list allowedTestPaths is missing ${name}`)
	for (const name of waiverFields) if (!(reg.waiverBindingFields || []).includes(name)) problems.push(`exclusion-list waiverBindingFields is missing ${name}`)
	for (const id of ncIds) if (!(reg.negativeControls || []).some((control) => control.id === id && control.rule && control.target && control.plant && control.expect)) problems.push(`exclusion-list negativeControls is missing a complete ${id} registration`)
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
				if (new RegExp(p.regex, p.flags || '').test(line)) hits.push({ file: rel, id: p.id, line: i + 1, text: line.trim() })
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

// Checks a built product tree: the package.json shape, the lock, and the exact file set (dist/src/*.js, package.json,
// package-lock.json). Any other file, including node_modules, fails.
function checkProductDir(dir) {
	const problems = []
	const obj = readJson(path.join(dir, 'package.json'), problems, 'product package.json')
	if (obj) problems.push(...checkProductManifest(obj))
	const files = fs.existsSync(dir) ? walk(dir) : []
	if (!files.includes('package-lock.json')) problems.push('product package-lock.json is missing')
	const compiled = files.filter((f) => /^dist\/src\/[^/]+\.js$/.test(f))
	if (compiled.length === 0) problems.push('product has no compiled files under dist/src')
	for (const f of files) {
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

module.exports = {
	runAll,
	checkPins,
	loadContext,
	checkCoverage,
	checkStripped,
	checkSwitches,
	printResults,
	scanMarkers,
	sha256,
	walk,
	PINNED,
	productPackageJson,
	checkProductManifest,
	checkProductDir,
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
		if (!argv[1]) return usage('usage: gate.cjs --check-product <product directory>')
		return reportProblems('product', checkProductDir(path.resolve(argv[1])))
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
	const results = runAll(pkgDir)
	printResults(results, '[gate]')
	const pass = results.every((r) => r.problems.length === 0)
	process.stdout.write(`[gate] RESULT: ${pass ? 'PASS' : 'FAIL'}\n`)
	return pass ? 0 : 1
}

if (require.main === module) process.exitCode = cli(process.argv.slice(2))
