#!/usr/bin/env node
'use strict'
// Frozen-source check for the CL payout v2 formal build.
// Run it on a git archive export of the pushed commit, before build.sh. It reads the export and writes only under --work,
// an empty directory outside the export. All edits happen on copies.
// Usage: node packaging/cl-payout-v2/release-gate/frozen-source-check.cjs <exported root> --work <empty dir outside the export> --toolchain <dir holding typescript>
//   --toolchain is required for the module graph. Without it the graph is not computed and check 2 fails.
// Checks:
//   0  release-gate pins (GATE.expected.sha256) match the export
//   1  QA configuration coverage: marker structure; known hooks and generic QA patterns outside markers
//   2  dependency graph of the shipped copy: gate checks 2, 3 and 5 run on the copy (gate check 5 also scans the packaged graph's files
//      outside the 38 closure), then a physical rescan of the closure and of the same outside files
//   3  formal build and service switches: build.sh, the systemd unit template, STARTUP.txt
//   4  negative controls: each planted defect must be caught
//   5  internal labels: batch, review, ticket and session numbers in the closure source, its suite tests, the static files,
//      the release gate and the packaging text. Exemptions are bound to file, pattern id, literal, file sha256 and count.
// Exit codes: 0 RESULT PASS, 1 RESULT FAIL, 2 usage or unreadable input.
// Output scope: check 2 and the build gate operate on the source; artifact closure checks and regression checks belong
// to source verification, not to QA removal.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')

const say = (line) => process.stdout.write(`${line}\n`)
const detail = (lines) => lines.forEach((l) => say(`    - ${l}`))
function usage(msg) {
	process.stderr.write(`frozen-source-check: ${msg}\n`)
	process.exit(2)
}
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

const argv = process.argv.slice(2)
const workAt = argv.indexOf('--work')
const tcAt = argv.indexOf('--toolchain')
const toolchainDir = tcAt >= 0 && argv[tcAt + 1] ? path.resolve(argv[tcAt + 1]) : ''
const rootArg = argv[0] && argv[0] !== '--work' && argv[0] !== '--toolchain' ? argv[0] : ''
if (!rootArg || workAt < 0 || !argv[workAt + 1]) usage('usage: frozen-source-check.cjs <exported root> --work <empty directory outside the export>')
const root = path.resolve(rootArg)
const work = path.resolve(argv[workAt + 1])
const PKG = path.join(root, 'packaging', 'cl-payout-v2')
const GATE = path.join(PKG, 'release-gate')
const SRC = path.join(root, 'src')
for (const p of [SRC, PKG, GATE]) if (!fs.existsSync(p)) usage(`not found in export: ${p}`)
const relWork = path.relative(root, work)
if (relWork === '' || (!relWork.startsWith('..') && !path.isAbsolute(relWork))) usage('--work must be outside the export root')
if (fs.existsSync(work) && fs.readdirSync(work).length > 0) usage('--work must be empty')
fs.mkdirSync(work, { recursive: true })

// Check 0: pins. The same file set is pinned by build.sh through GATE.expected.sha256.
const pinned = new Map()
for (const row of fs.readFileSync(path.join(GATE, 'GATE.expected.sha256'), 'utf8').split('\n').filter(Boolean)) {
	const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(row)
	if (!m) usage(`bad pin row: ${row}`)
	pinned.set(m[2], m[1])
}
const pinProblems = []
for (const name of ['exclusion-list.json', 'gate.cjs', 'regression-checks.cjs', 'frozen-source-check.cjs']) {
	if (!pinned.has(name)) pinProblems.push(`not pinned: ${name}`)
}
for (const [name, want] of pinned) {
	const file = path.join(GATE, name)
	if (!fs.existsSync(file) || sha256(file) !== want) pinProblems.push(`pin mismatch: ${name}`)
}

const LIST = JSON.parse(fs.readFileSync(path.join(GATE, 'exclusion-list.json'), 'utf8'))
const BEGIN = LIST.markers.begin
const END = LIST.markers.end
const GENERIC = LIST.genericPatterns.map((p) => ({ id: p.id, re: new RegExp(p.regex) }))

say(`[frozen-source-check] export root: ${root}`)
say(`[frozen-source-check] exclusion-list.json sha256: ${sha256(path.join(GATE, 'exclusion-list.json'))}`)
say(`[frozen-source-check] frozen-source-check.cjs sha256: ${sha256(__filename)}`)
say(`[frozen-source-check] work directory: ${work}`)

const results = []
function record(id, pass, line, problems = []) {
	results.push(pass)
	say(`[frozen-source-check] ${id} ${line} ${pass ? 'PASS' : 'FAIL'}`)
	detail(problems)
}

record(0, pinProblems.length === 0, `release-gate pins: ${pinned.size} files checked against GATE.expected.sha256`, pinProblems)

// Helpers shared by checks 1, 2 and 4.
function scanMarkers(lines) {
	const errors = []
	const inside = new Array(lines.length).fill(false)
	let open = -1
	let spans = 0
	lines.forEach((line, i) => {
		const t = line.trim()
		if (t === BEGIN) {
			if (open >= 0) errors.push(`nested begin at line ${i + 1}`)
			open = i
			spans += 1
			inside[i] = true
		} else if (t === END) {
			if (open < 0) errors.push(`end without begin at line ${i + 1}`)
			open = -1
			inside[i] = true
		} else {
			if (open >= 0) inside[i] = true
			if (t.includes('@qa-') || t.includes('@send-stand-in')) errors.push(`malformed marker text at line ${i + 1}`)
		}
	})
	if (open >= 0) errors.push(`begin at line ${open + 1} never closed`)
	return { errors, spans, inside }
}

function genericHits(file, lines, keep = () => true) {
	const hits = []
	lines.forEach((line, i) => {
		if (!keep(i)) return
		for (const p of GENERIC) if (p.re.test(line)) hits.push({ file, id: p.id, line: i + 1, text: line.trim() })
	})
	return hits
}

function applyWaivers(hits) {
	const used = new Set()
	const unwaived = []
	let waived = 0
	for (const h of hits) {
		const idx = LIST.waivers.findIndex((w) => (w.kind || 'hit') === 'hit' && w.file === h.file && w.id === h.id && h.text.includes(w.line))
		if (idx >= 0) {
			waived += 1
			used.add(idx)
		} else unwaived.push(h)
	}
	return { used, unwaived, waived }
}

const identifierHits = (lines) => lines.reduce((n, line) => n + LIST.excludedTokens.filter((t) => line.includes(t)).length, 0)

// Check P5 counts the product QA marker lines: every line of a non-test file under the export's src that holds the QA marker text,
// as shipped. The count is compared with qaMarkerLineBaseline in exclusion-list.json.
function productMarkerLineCount(dir) {
	let n = 0
	const walk = (d) => {
		for (const name of fs.readdirSync(d).sort()) {
			const abs = path.join(d, name)
			if (fs.lstatSync(abs).isDirectory()) walk(abs)
			else if (!/\.(test|spec)\./.test(name)) n += fs.readFileSync(abs, 'utf8').split('\n').filter((l) => l.includes('@qa-')).length
		}
	}
	walk(dir)
	return n
}

// Entry roots of the other daemons. They are not reached from the packaged entry. Each is scanned as a fixed file as shipped,
// so any QA marker, excluded identifier or unwaived generic hit in it is a defect. The whole graph reached from them is checked for
// test-module imports.
const ENTRY_ROOTS = ['endpoint/validatorClRewardEmbeddedStart.ts', 'endpoint/validatorDepositRedeemListenerDaemon.ts']
// Two module graphs, read from a copy of the shipped source, with the toolchain's typescript and the same compiler options.
// The packaged graph has the tsconfig files that build.sh compiles (build.sh:150-159) as roots. The ENTRY_ROOTS graph has ENTRY_ROOTS as roots.
// Checks 1, 2 and gate check 5 scan the packaged graph's files outside the 38 closure, plus ENTRY_ROOTS. Test-module imports are rejected
// across the closure and both graphs. Without --toolchain, or without typescript in it, no graph is computed and check 2 fails.
// tsc reads import statements; require() literals are read by regex (requireTargets).
function moduleGraph(tcDir) {
	const out = { problems: [], packagedFiles: [], entryFiles: [], external: [], scanList: [...ENTRY_ROOTS], testScan: [...LIST.closure, ...ENTRY_ROOTS], requireRoots: [] }
	if (!tcDir) {
		out.problems.push('module graph: --toolchain not given; the graph is not computed')
		return out
	}
	if (!fs.existsSync(path.join(tcDir, 'typescript', 'package.json'))) {
		out.problems.push(`module graph: typescript not found in ${tcDir}`)
		return out
	}
	const ts = require(path.join(tcDir, 'typescript'))
	const graphSrc = path.join(work, 'graph-src')
	fs.cpSync(SRC, graphSrc, { recursive: true })
	fs.copyFileSync(path.join(PKG, 'chainAddresses.build-source.ts'), path.join(graphSrc, 'chainAddresses.ts'))
	fs.symlinkSync(tcDir, path.join(graphSrc, 'node_modules'))
	const tsconfig = JSON.parse(fs.readFileSync(path.join(PKG, 'tsconfig.json'), 'utf8'))
	const conv = ts.convertCompilerOptionsFromJson({ ...tsconfig.compilerOptions, rootDir: graphSrc, noEmit: true }, PKG)
	if (conv.errors.length) {
		for (const e of conv.errors) out.problems.push(`module graph: compiler option ${ts.flattenDiagnosticMessageText(e.messageText, ' ')}`)
		return out
	}
	const packaged = tsconfig.files.map((f) => path.join(graphSrc, f.replace(/^\.\.\/\.\.\/src\//, '')))
	const entries = ENTRY_ROOTS.map((rel) => path.join(graphSrc, rel))
	const inSrc = (f) => f.startsWith(`${graphSrc}${path.sep}`) && !f.includes(`${path.sep}node_modules${path.sep}`)
	const programFiles = (rootNames) => ts.createProgram({ rootNames, options: conv.options }).getSourceFiles().map((sf) => sf.fileName).filter(inSrc)
	// require() literals. tsc does not read require() calls in .ts files, so a relative require('<x>') in a file of the graph adds the
	// file it resolves to as a root. Roots are only ever added. The step repeats until no new root appears.
	const REQUIRE_LITERAL = /\brequire\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g
	const requireTargets = (files) => {
		const found = new Set()
		for (const abs of files) {
			for (const m of fs.readFileSync(abs, 'utf8').matchAll(REQUIRE_LITERAL)) {
				const hit = ts.resolveModuleName(m[1], abs, conv.options, ts.sys, undefined, undefined, ts.ModuleKind.CommonJS).resolvedModule
				if (hit && inSrc(hit.resolvedFileName)) found.add(hit.resolvedFileName)
			}
		}
		return [...found]
	}
	const closeOver = (seed) => {
		let roots = [...seed]
		let files = programFiles(roots)
		for (;;) {
			const extra = requireTargets(files).filter((f) => !roots.includes(f))
			if (extra.length === 0) return { files, added: roots.slice(seed.length) }
			roots = [...roots, ...extra]
			files = programFiles(roots)
		}
	}
	const toRel = (abs) => path.relative(graphSrc, abs).split(path.sep).join('/')
	const packagedClosed = closeOver(packaged)
	const entryClosed = closeOver(entries)
	out.packagedFiles = [...new Set(packagedClosed.files)].map(toRel).sort()
	out.entryFiles = [...new Set(entryClosed.files)].map(toRel).sort()
	out.requireRoots = [...packagedClosed.added, ...entryClosed.added].map(toRel).sort()
	for (const rel of ENTRY_ROOTS) if (!out.entryFiles.includes(rel)) out.problems.push(`ENTRY_ROOTS graph lacks entry root ${rel}`)
	for (const rel of LIST.closure) if (!out.packagedFiles.includes(rel)) out.problems.push(`packaged graph lacks closure file ${rel}`)
	out.external = out.packagedFiles.filter((rel) => !LIST.closure.includes(rel))
	out.scanList = [...new Set([...out.external, ...ENTRY_ROOTS])].sort()
	out.testScan = [...new Set([...LIST.closure, ...out.packagedFiles, ...out.entryFiles])].sort()
	return out
}
// Steps that ran. A deleted static step or control leaves its id out of this set, and the run then fails.
const ran = new Set()
// Static scan over the given list (the module graph's scan set). The list must not be empty. Each file must exist and hold no
// QA marker, excluded identifier or unwaived generic hit. Returns the problems, the per-file counts, and the totals.
function staticScanCheck(list, root) {
	const problems = []
	const files = []
	if (!Array.isArray(list) || list.length === 0) problems.push('static scan list is empty')
	for (const req of ENTRY_ROOTS) if (!Array.isArray(list) || !list.includes(req)) problems.push(`static scan list lacks entry root ${req}`)
	for (const req of Array.isArray(list) ? list : []) {
		const file = path.join(root, req)
		if (!fs.existsSync(file)) {
			problems.push(`static scan file missing: ${req}`)
			continue
		}
		const s = staticFileHits(fs.readFileSync(file, 'utf8'), req)
		files.push({ rel: req, ...s })
		if (s.markers || s.ids || s.gen) problems.push(`static file ${req}: QA markers ${s.markers}, excluded identifiers ${s.ids}, unwaived generic hits ${s.gen}`)
	}
	return {
		problems,
		files,
		ids: files.reduce((n, f) => n + f.ids, 0),
		markers: files.reduce((n, f) => n + f.markers, 0),
		text: files.map((f) => `${f.rel} identifier hits ${f.ids}, marker hits ${f.markers}`).join('; '),
	}
}
function staticFileHits(text, rel) {
	const lines = text.split('\n')
	return {
		markers: lines.filter((l) => l.includes('@qa-') || l.includes('@send-stand-in')).length,
		ids: identifierHits(lines),
		gen: applyWaivers(genericHits(rel, lines)).unwaived.length,
	}
}

// Working copy of the export, prepared as build.sh prepares it (chainAddresses swapped; checks 1 to 4 read this copy, the same closure the build compiles).
const copy = path.join(work, 'production-src')
fs.cpSync(SRC, copy, { recursive: true })
fs.copyFileSync(path.join(PKG, 'chainAddresses.build-source.ts'), path.join(copy, 'chainAddresses.ts'))
// The module graph of the packaged entry, read before any check edits the copy. Used by checks 1, 2 and 5.
const GRAPH = moduleGraph(toolchainDir)

// Check 1: QA configuration coverage.
{
	const c1 = []
	if (LIST.markers.begin !== '// @qa-begin' || LIST.markers.end !== '// @qa-end') c1.push('marker pair in exclusion-list.json differs from the registered literals')
	if (LIST.closure.length !== 38 || new Set(LIST.closure).size !== 38) c1.push(`closure must hold 38 distinct files, has ${LIST.closure.length}`)
	let spans = 0
	let hooksInside = 0
	let hooksOutside = 0
	const outsideGeneric = []
	for (const rel of LIST.closure) {
		const file = path.join(copy, rel)
		if (!fs.existsSync(file)) {
			c1.push(`closure file missing: ${rel}`)
			continue
		}
		const lines = fs.readFileSync(file, 'utf8').split('\n')
		const marked = scanMarkers(lines)
		spans += marked.spans
		c1.push(...marked.errors.map((e) => `${rel}: ${e}`))
		if (marked.spans) c1.push(`${rel}: ${marked.spans} QA span(s) in the shipped source; none is allowed`)
		lines.forEach((line, i) => {
			const hooks = LIST.excludedTokens.filter((t) => line.includes(t)).length
			if (marked.inside[i]) hooksInside += hooks
			else {
				hooksOutside += hooks
				if (hooks) c1.push(`${rel}:${i + 1}: known test hook outside a marker: ${LIST.excludedTokens.filter((t) => line.includes(t)).join(', ')}`)
			}
		})
		outsideGeneric.push(...genericHits(rel, lines, (i) => !marked.inside[i]))
	}
	const w1 = applyWaivers(outsideGeneric)
	for (const h of w1.unwaived) c1.push(`unmarked generic QA hit ${h.file}:${h.line} [${h.id}] ${h.text}`)
	for (const w of LIST.waivers) if (!w.reason || !String(w.reason).trim()) c1.push(`waiver without reason: ${w.file} ${w.id || w.token}`)
	const st1 = staticScanCheck(GRAPH.scanList, copy)
c1.push(...st1.problems)
ran.add('static-1')
say(`[frozen-source-check] 1 static scan: files ${st1.files.length} of ${GRAPH.scanList.length} scanned;${st1.text || 'none'}; list and file problems ${st1.problems.length}`)
	const productMarkers = productMarkerLineCount(SRC)
		if (!Number.isInteger(LIST.qaMarkerLineBaseline)) c1.push('exclusion-list.json has no integer qaMarkerLineBaseline')
		else if (productMarkers > LIST.qaMarkerLineBaseline) c1.push(`product QA marker lines ${productMarkers} exceed qaMarkerLineBaseline ${LIST.qaMarkerLineBaseline}`)
		say(`[frozen-source-check] 1 product QA marker lines (P5): ${productMarkers} against qaMarkerLineBaseline ${LIST.qaMarkerLineBaseline}`)
	record(1, c1.length === 0, `QA configuration coverage: ${LIST.closure.length} closure files, ${spans} marker span(s), known hooks inside markers ${hooksInside}, outside markers ${hooksOutside}, unmarked generic hits ${w1.unwaived.length} (waived ${w1.waived})`, c1)
}

// Check 2: dependency graph of the shipped copy.
const c2 = []
c2.push(...GRAPH.problems)
// Both graphs are printed in full. The ENTRY_ROOTS graph must hold both entry roots.
const missingRoots = ENTRY_ROOTS.filter((rel) => !GRAPH.entryFiles.includes(rel))
say(`[frozen-source-check] module graph packaged entry (${GRAPH.packagedFiles.length} src file(s), outside the 38 closure ${GRAPH.external.length}): ${GRAPH.packagedFiles.join(', ') || 'none'}`)
say(`[frozen-source-check] module graph ENTRY_ROOTS (${GRAPH.entryFiles.length} src file(s)); entry roots in graph ${ENTRY_ROOTS.length - missingRoots.length} of ${ENTRY_ROOTS.length}, missing ${missingRoots.join(', ') || 'none'}: ${GRAPH.entryFiles.join(', ') || 'none'}`)
say(`[frozen-source-check] module graph outside the 38 closure, scanned by checks 1, 2 and 5 with ENTRY_ROOTS (${GRAPH.external.length}): ${GRAPH.external.join(', ') || 'none'}`)

// Gate check 5 also scans the packaged graph's files outside the closure, read as they ship. The ENTRY_ROOTS graph is not passed to it.
// external-files.json records both graphs. gate-external.json is the list that gate check 5 reads.
const externalFile = path.join(work, 'external-files.json')
fs.writeFileSync(externalFile, `${JSON.stringify({ packaged: GRAPH.packagedFiles, entryRoots: GRAPH.entryFiles }, null, 1)}\n`)
const gateExternalFile = path.join(work, 'gate-external.json')
fs.writeFileSync(gateExternalFile, `${JSON.stringify(GRAPH.external, null, 1)}\n`)
const gate = spawnSync(process.execPath, [path.join(GATE, 'gate.cjs'), copy, '--external', gateExternalFile], { encoding: 'utf8' })
const gateLines = String(gate.stdout || '').split('\n').filter((l) => l.startsWith('[gate]'))
const gateLine = (n) => (gateLines.find((l) => l.startsWith(`[gate] ${n} `)) || '').replace('[gate] ', '')
const gateOk = (n) => /PASS$/.test(gateLine(n))

let markerLeft = 0
let identifiersLeft = 0
let allowLeft = 0
const strippedGeneric = []
for (const rel of LIST.closure) {
	const file = path.join(copy, rel)
	if (!fs.existsSync(file)) {
		c2.push(`closure file missing from the shipped copy: ${rel}`)
		continue
	}
	const lines = fs.readFileSync(file, 'utf8').split('\n')
	markerLeft += lines.filter((l) => l.trim() === BEGIN || l.trim() === END || l.includes('@qa-')).length
	identifiersLeft += identifierHits(lines)
	allowLeft += lines.filter((l) => l.includes('ALLOW_FRESH_STATE')).length
	strippedGeneric.push(...genericHits(rel, lines))
}
for (const rel of LIST.extraScanFiles) {
	const file = path.resolve(GATE, rel)
	const lines = fs.readFileSync(file, 'utf8').split('\n')
	identifiersLeft += identifierHits(lines)
	allowLeft += lines.filter((l) => l.includes('ALLOW_FRESH_STATE')).length
	strippedGeneric.push(...genericHits(rel, lines))
}
const st2 = staticScanCheck(GRAPH.scanList, copy)
c2.push(...st2.problems)
identifiersLeft += st2.ids
markerLeft += st2.markers
for (const f of GRAPH.scanList) {
	const file = path.join(copy, f)
	if (fs.existsSync(file)) strippedGeneric.push(...genericHits(f, fs.readFileSync(file, 'utf8').split('\n')))
}
ran.add('static-2')
say(`[frozen-source-check] 2 static rescan: files ${st2.files.length} of ${GRAPH.scanList.length} scanned;${st2.text || 'none'}; list and file problems ${st2.problems.length}`)
const w2 = applyWaivers(strippedGeneric)
const staleWaivers = LIST.waivers
	.map((w, i) => ((w.kind || 'hit') === 'hit' && !w2.used.has(i) ? `${w.file} ${w.id} "${w.line}"` : null))
	.filter(Boolean)

if (gate.status !== 0) c2.push(`gate exit ${gate.status}`)
// The gate's own failure lines (its stderr) are printed as details, gate 1 and gate 4 included. Output only: the verdict is unchanged.
for (const line of String(gate.stderr || '').split('\n').filter(Boolean)) c2.push(`gate detail: ${line}`)
for (const n of [2, 3, 5]) if (!gateOk(n)) c2.push(`gate check ${n} not PASS: ${gateLine(n) || 'missing'}`)
if (identifiersLeft) c2.push(`excluded test identifiers remain in the shipped copy: ${identifiersLeft}`)
if (allowLeft) c2.push(`ALLOW_FRESH_STATE remains in the shipped copy: ${allowLeft}`)
for (const h of w2.unwaived) c2.push(`unwaived generic hit in the shipped copy ${h.file}:${h.line} [${h.id}] ${h.text}`)
if (markerLeft) c2.push(`marker lines remain in the shipped copy: ${markerLeft}`)
for (const s of staleWaivers) c2.push(`stale waiver: ${s}`)
// Test imports: no file of the closure, the packaged graph or the ENTRY_ROOTS graph (shipped copy) may import a test module, that is a
// specifier ending in .test, .spec or inside a test/ directory. Specifiers are read as text; they are not resolved to files.
const TEST_IMPORT = /(^|\/)test\/|\.(test|spec)(\.[cm]?[jt]sx?)?$/
const IMPORT_SPECIFIER = /\b(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g
// Check P4: a module named with a capitalised test word (Test, Seed, Harness, Fixture, Mock, Stub) is a test module by name, even when
// its specifier does not end in .test. An import of one fails inside the packaged graph. Outside it, the import is only reported.
const TEST_NAMED_IMPORT = /(?:^|\/)[^\/'"]*(?:Test|Seed|Harness|Fixture|Mock|Stub)[^\/'"]*$/
const packagedSet = new Set(GRAPH.packagedFiles)
const testNamedInfo = []
const testImports = []
for (const rel of GRAPH.testScan) {
	const file = path.join(copy, rel)
	if (!fs.existsSync(file)) continue
	fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
		for (const m of line.matchAll(IMPORT_SPECIFIER)) {
			if (TEST_IMPORT.test(m[1])) testImports.push(`${rel}:${i + 1} imports test module ${m[1]}`)
			if (TEST_NAMED_IMPORT.test(m[1])) {
				const note = `${rel}:${i + 1} imports a test-named module ${m[1]} (test-named-import)`
				if (packagedSet.has(rel)) testImports.push(note)
				else testNamedInfo.push(note)
			}
		}
	})
}
say(`[frozen-source-check] 2 test-named imports outside the packaged graph (reported, not failed): ${testNamedInfo.length}${testNamedInfo.length ? `: ${testNamedInfo.join('; ')}` : ''}`)
c2.push(...testImports)
// Registered base of test-named imports outside the packaged graph. No new one may be added (no exemption, no file name written here).
const OUTSIDE_TEST_NAMED_BASE = 1
if (testNamedInfo.length > OUTSIDE_TEST_NAMED_BASE) c2.push(`test-named imports outside the packaged graph: ${testNamedInfo.length}, registered base ${OUTSIDE_TEST_NAMED_BASE}`)
record(2, c2.length === 0, `dependency graph of the shipped copy: gate ${gateLine(1)}; gate ${gateLine(2)}; gate ${gateLine(3)}; gate ${gateLine(4)}; gate ${gateLine(5)}; gate exit ${gate.status}; physical rescan: identifier hits ${identifiersLeft} (ALLOW_FRESH_STATE ${allowLeft}), unwaived generic hits ${w2.unwaived.length} (waived ${w2.waived}), marker lines ${markerLeft}; test-module imports ${testImports.length} hit(s); module graph packaged ${GRAPH.packagedFiles.length}, outside the 38 closure ${GRAPH.external.length}, scanned ${GRAPH.scanList.length}, ENTRY_ROOTS graph ${GRAPH.entryFiles.length}, test-scan ${GRAPH.testScan.length}, require() roots added ${GRAPH.requireRoots.length}`, c2)

// Check 3: formal build and service switches.
const ASSIGN = /(?<![A-Za-z0-9_])([A-Z][A-Z0-9_]*)[ \t]*=[ \t]*(?=\S)/g
const REGISTRY = new RegExp(LIST.switchRegistryPattern)
const QA_SUBSTRINGS = LIST.qaSwitches.substrings
const EXCEPTIONS = LIST.formalSwitchExceptions || []
// build.sh and the unit template are executable text: any mention counts. STARTUP.txt is prose: only NAME=value counts,
// so a sentence that prohibits a switch does not count.
// The unit template is the one .service file under systemd/. Its name is read from the directory, so this file names no unit.
const UNIT_DIR = path.join(PKG, 'systemd')
const UNIT_TEMPLATES = fs.existsSync(UNIT_DIR) ? fs.readdirSync(UNIT_DIR).filter((n) => n.endsWith('.service')).sort().map((n) => `systemd/${n}`) : []
const SWITCH_FILES = [
	['build.sh', 'mention'],
	...UNIT_TEMPLATES.map((rel) => [rel, 'mention']),
	['STARTUP.txt', 'assignment'],
]
function scanSwitches(dir) {
	const qa = []
	const unregistered = []
	const registered = new Map()
	for (const [name, mode] of SWITCH_FILES) {
		const file = path.join(dir, name)
		if (!fs.existsSync(file)) {
			qa.push(`missing file: ${name}`)
			continue
		}
		fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
			const where = `${name}:${i + 1}`
			if (mode === 'mention') for (const s of QA_SUBSTRINGS) if (line.includes(s)) qa.push(`${where} ${s}`)
			for (const m of line.matchAll(ASSIGN)) {
				const key = m[1]
				if (mode === 'assignment' && QA_SUBSTRINGS.some((s) => key.includes(s))) qa.push(`${where} ${key}=`)
				if (REGISTRY.test(key)) {
					if (EXCEPTIONS.some((e) => e.name === key)) registered.set(key, (registered.get(key) || 0) + 1)
					else unregistered.push(`${where} ${key}=`)
				}
			}
		})
	}
	return { qa, unregistered, registered }
}
{
	const c3 = []
	for (const e of EXCEPTIONS) if (!e.reason || !String(e.reason).trim()) c3.push(`exception without reason: ${e.name}`)
	if (UNIT_TEMPLATES.length !== 1) c3.push(`expected one unit template under systemd/, found ${UNIT_TEMPLATES.length}`)
	const real = scanSwitches(PKG)
	c3.push(...real.qa.map((h) => `QA switch in formal files: ${h}`))
	c3.push(...real.unregistered.map((h) => `unregistered switch assignment: ${h}`))
	for (const e of EXCEPTIONS) if (!real.registered.has(e.name)) c3.push(`registered exception not found in formal files (stale): ${e.name}`)
	const regText = [...real.registered].map(([n, c]) => `${n} x${c}`).join(', ') || 'none'
	record(3, c3.length === 0, `formal build and service switches: build.sh (mention), the systemd unit template (mention), STARTUP.txt (assignment); QA switch hits ${real.qa.length}; unregistered switch assignments ${real.unregistered.length}; registered exceptions: ${regText}`, c3)
}

// Check 4: negative controls.
{
	const c4 = []
	const real = scanSwitches(PKG)
	const unit = (tag, plant) => {
		const dir = path.join(work, `nc-${tag}`)
		for (const [name] of SWITCH_FILES) {
			fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
			fs.copyFileSync(path.join(PKG, name), path.join(dir, name))
		}
		plant(dir)
		return scanSwitches(dir)
	}
	const nc2a = unit('startup-assignment', (d) => fs.appendFileSync(path.join(d, 'STARTUP.txt'), 'CONET_VALIDATOR_CL_REWARD_PAYOUT_ALLOW_FRESH_STATE=1\n'))
	const nc2b = unit('build-mention', (d) => fs.appendFileSync(path.join(d, 'build.sh'), 'export CONET_VALIDATOR_CL_REWARD_PAYOUT_ALLOW_FRESH_STATE\n'))
	const nc3 = unit('prose', (d) => fs.appendFileSync(path.join(d, 'STARTUP.txt'), '不得同设 ALLOW_FRESH_STATE 与 FRESH_START_B。\n'))
	// NC4: a planted QA marker and token in each entry root must be reported. NC4b: an empty scan list must fail.
const nc4Lines = []
for (const rel of ENTRY_ROOTS) {
	const file = path.join(copy, rel)
	const planted = (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '') + '\n// @qa-begin ALLOW_FRESH_STATE negative control\n'
	const p = staticFileHits(planted, rel)
	const caught = p.ids > 0 && p.markers > 0
	if (!caught) c4.push(`NC4 not caught for ${rel} (identifier hits ${p.ids}, marker hits ${p.markers})`)
	nc4Lines.push(`${rel} ${caught ? 'caught' : 'MISSED'} (identifier hits ${p.ids}, marker hits ${p.markers})`)
}
ran.add('NC4')
const nc4b = staticScanCheck([], copy)
const nc4bCaught = nc4b.problems.length > 0
if (!nc4bCaught) c4.push('NC4b not caught: an empty scan list passed the static check')
ran.add('NC4b')
say(`[frozen-source-check] 4 static NC4: ${nc4Lines.join('; ')}; NC4b empty list ${nc4bCaught ? 'caught' : 'MISSED'} (${nc4b.problems.length} problems)`)
	const reporterSrc = fs.readFileSync(path.join(copy, 'endpoint/validatorClRewardPayoutReporter.ts'), 'utf8')
		// NC1: a registered identifier planted in memory into the reporter must be caught by the identifier scan.
		const nc1Caught = identifierHits((reporterSrc + '\nconst leak = flushTestHooks\n').split('\n')) > 0
	// NC1a: a planted ALLOW_FRESH_STATE line is caught by the same line scan as allowLeft. NC1b: a planted QA span is caught by the marker scan.
		const nc1aCaught = (reporterSrc + '\nconst leak = "ALLOW_FRESH_STATE"\n').split('\n').some((l) => l.includes('ALLOW_FRESH_STATE'))
		const nc1bCaught = staticFileHits(reporterSrc + '\n// @qa-begin\nconst pair = 1\n// @qa-end\n', 'endpoint/validatorClRewardPayoutReporter.ts').markers > 0
		// NC2c: one more test-named import outside the packaged graph must exceed the registered base.
		const plantedImport = "import { planted } from './plantedTestHarness'\n"
		const nc2cCaught = testNamedInfo.length + [...plantedImport.matchAll(IMPORT_SPECIFIER)].filter((m) => TEST_NAMED_IMPORT.test(m[1])).length > OUTSIDE_TEST_NAMED_BASE
	if (!nc1aCaught) c4.push('NC1a not caught: planted ALLOW_FRESH_STATE line not reported')
		if (!nc1bCaught) c4.push('NC1b not caught: planted QA span in a closure file not reported')
		if (!nc2cCaught) c4.push('NC2c not caught: planted out-of-graph test-named import not counted')
	const nc2aCaught = nc2a.qa.length > real.qa.length
	const nc2bCaught = nc2b.qa.length > real.qa.length
	const proseCounted = nc3.qa.length - real.qa.length + (nc3.unregistered.length - real.unregistered.length)
	if (!nc1Caught) c4.push('NC1 not caught: planted registered identifier in the reporter not reported')
	if (!nc2aCaught) c4.push('NC2a not caught: planted STARTUP assignment not reported')
	if (!nc2bCaught) c4.push('NC2b not caught: planted build.sh mention not reported')
	if (proseCounted !== 0) c4.push(`NC3 counted a prose sentence: ${proseCounted}`)
	record(4, c4.length === 0, `negative controls: NC1 planted registered identifier ${nc1Caught ? 'caught' : 'MISSED'}; NC1a planted ALLOW_FRESH_STATE ${nc1aCaught ? 'caught' : 'MISSED'}; NC1b planted QA span ${nc1bCaught ? 'caught' : 'MISSED'}; NC2c planted out-of-graph test-named import ${nc2cCaught ? 'caught' : 'MISSED'}; NC2a planted STARTUP assignment adds ${nc2a.qa.length - real.qa.length} (must be > 0) ${nc2aCaught ? 'caught' : 'MISSED'}; NC2b planted build.sh mention adds ${nc2b.qa.length - real.qa.length} (must be > 0) ${nc2bCaught ? 'caught' : 'MISSED'}; NC3 prose sentence counted ${proseCounted} (must be 0) ${proseCounted === 0 ? 'not counted' : 'COUNTED'}`, c4)
}

// Check 5: internal labels. Batch, review, ticket and session numbers must not appear in the closure source (as shipped), its
// suite tests, the static files, the release gate or the packaging text. Each exemption is bound to one file, one pattern id,
// one literal, that file's sha256 and an exact count. A changed file or a different count voids it.
const RELEASE_GATE_REL = 'packaging/cl-payout-v2/release-gate/frozen-source-check.cjs'
// Case-insensitive: a label written in lower case or in mixed case is still a label.
// 标签模式为尽力而为；推送前另做逐提交编号扫描。
const LABEL_PATTERNS = (LIST.internalLabelPatterns || []).map((p) => ({ id: p.id, re: new RegExp(p.regex, 'i') }))
const LABEL_EXEMPT = LIST.internalLabelExemptions || []
// Planted samples for the negative controls below. exclusion-list.json registers each sample by a neutral literal.
const LABEL_PLANTS = {
	reviewRound: '// planted review-round label r9.9',
	finding: "test('S0-0 planted finding label'",
	findingLower: "test('s0-0 planted lowercase finding label'",
	ticket: 'planted ticket CL-0000Z',
	ticketLower: 'planted ticket cl-0000z',
	ticketNoHyphen: 'planted ticket CL0000z',
	kLabel: 'planted k-label K-0',
	kLabelLower: 'planted k-label k-0',
	milestone: 'planted review M0 label',
	// A label-like token that opens a long hex run is masked with the run. A label set off from the run by a non-hex character is still caught.
	hexInner: 'value b0a0cafe0123456789abcdef0123456789abcdef0123456789abcdef',
	hexAdjacent: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef B0a1x',
}
function labelHits(text) {
	const hits = []
	text.split('\n').forEach((line, i) => {
		// Hex strings of 32 digits or more are masked first, so a hash cannot read as a label.
		const probe = line.replace(/[0-9a-fA-F]{32,}/g, (h) => '#'.repeat(h.length))
		for (const p of LABEL_PATTERNS) if (p.re.test(probe)) hits.push({ id: p.id, line: i + 1, text: line.trim() })
	})
	return hits
}
// Scope completeness: each category must hold files, and the total must reach the registered floor.
function scopeGapProblems(counts, floor) {
	const gaps = Object.entries(counts).filter(([, n]) => !(n > 0)).map(([name]) => `${name} scope is empty`)
	const total = Object.values(counts).reduce((n, x) => n + x, 0)
	if (total < floor) gaps.push(`scope total ${total} below the registered floor ${floor}`)
	return gaps
}
function labelExemptIndex(rel, fileSha, hit) {
	return LABEL_EXEMPT.findIndex((e) => e.file === rel && e.sha256 === fileSha && e.id === hit.id && hit.text.includes(e.literal))
}
function walkText(dir, out = []) {
	for (const name of fs.readdirSync(dir).sort()) {
		const abs = path.join(dir, name)
		if (fs.lstatSync(abs).isDirectory()) walkText(abs, out)
		else if (!name.endsWith('.sha256')) out.push(abs)
	}
	return out
}
const c5 = []
// Each category counts the files it actually adds to the scope, so an empty or silently shrunk category fails the check.
const scopeByCategory = { closure: new Set(), static: new Set(), suite: new Set(), packaging: new Set() }
const labelScope = new Set()
function addLabelScope(category, abs) {
	if (!fs.existsSync(abs)) {
		c5.push(`label scope file missing: ${path.relative(root, abs)}`)
		return
	}
	scopeByCategory[category].add(abs)
	labelScope.add(abs)
}
for (const rel of LIST.closure) addLabelScope('closure', path.join(SRC, rel))
for (const rel of GRAPH.scanList) addLabelScope('static', path.join(SRC, rel))
const suiteTests = fs.readFileSync(path.join(PKG, 'cl-suite', 'files.txt'), 'utf8').split('\n').map((s) => s.trim()).filter(Boolean)
for (const rel of suiteTests) addLabelScope('suite', path.join(root, rel))
const pkgFiles = walkText(PKG)
for (const file of pkgFiles) addLabelScope('packaging', file)
const scopeCounts = {
	closure: scopeByCategory.closure.size,
	static: scopeByCategory.static.size,
	suite: scopeByCategory.suite.size,
	packaging: scopeByCategory.packaging.size,
}
c5.push(...scopeGapProblems(scopeCounts, LIST.internalLabelScopeFloor))
// The scope must be the union of the files each category admitted. The union is built from the category sets, never from labelScope.
const scopeUnion = new Set()
for (const admitted of Object.values(scopeByCategory)) for (const abs of admitted) scopeUnion.add(abs)
if (scopeUnion.size !== labelScope.size) c5.push(`label scope holds ${labelScope.size} file(s), its categories admit ${scopeUnion.size}`)
const labelFiles = new Map()
const labelUsed = LABEL_EXEMPT.map(() => 0)
const labelUnexempt = []
let labelTotal = 0
for (const abs of labelScope) {
	if (!fs.existsSync(abs)) {
		c5.push(`label scope file missing: ${path.relative(root, abs)}`)
		continue
	}
	const rel = path.relative(root, abs).split(path.sep).join('/')
		const fileSha = sha256(abs)
	labelFiles.set(rel, fileSha)
	for (const hit of labelHits(fs.readFileSync(abs, 'utf8'))) {
		labelTotal += 1
		const idx = labelExemptIndex(rel, fileSha, hit)
		if (idx >= 0) labelUsed[idx] += 1
		else labelUnexempt.push(`${rel}:${hit.line} [${hit.id}] ${hit.text}`)
	}
}
if (labelFiles.size !== labelScope.size) c5.push(`label scan read ${labelFiles.size} of ${labelScope.size} in-scope file(s)`)
LABEL_EXEMPT.forEach((e, i) => {
	if (!e.reason || !String(e.reason).trim()) c5.push(`label exemption without reason: ${e.file} [${e.id}]`)
	if (!labelFiles.has(e.file)) c5.push(`label exemption for a file outside the scope: ${e.file}`)
	else if (labelFiles.get(e.file) !== e.sha256) c5.push(`label exemption void, sha256 changed: ${e.file}`)
	if (labelUsed[i] !== e.count) c5.push(`label exemption matched ${labelUsed[i]} time(s), registered ${e.count}: ${e.file} [${e.id}] ${e.literal}`)
})
c5.push(...labelUnexempt.map((h) => `unregistered internal label ${h}`))
// Negative controls. NC5a: a closure comment, NC5b: a test name, NC5c: packaging text, each must be caught.
// NC5d: a second copy of a registered literal must break its count. NC5e: an exemption must not apply in another file.
// NC5f: an exemption must not apply once the file's sha256 changes.
const closureSample = fs.readFileSync(path.join(SRC, LIST.closure[0]), 'utf8')
const suiteSample = fs.readFileSync(path.join(root, suiteTests[0]), 'utf8')
const docSample = fs.readFileSync(path.join(PKG, 'STARTUP.txt'), 'utf8')
if (!labelHits(`${closureSample}\n${LABEL_PLANTS.reviewRound}\n`).some((h) => h.id === 'review-round')) c5.push('NC5a not caught: planted review-round label in a closure comment')
if (!labelHits(`${suiteSample}\n${LABEL_PLANTS.finding}\n`).some((h) => h.id === 'finding')) c5.push('NC5b not caught: planted finding label in a test name')
if (!labelHits(`${docSample}\n${LABEL_PLANTS.ticket}\n`).some((h) => h.id === 'ticket')) c5.push('NC5c not caught: planted ticket label in packaging text')
const gateFileAbs = path.join(root, RELEASE_GATE_REL)
const gateFileSha = sha256(gateFileAbs)
const gateFileText = fs.readFileSync(gateFileAbs, 'utf8')
const reviewIdx = LABEL_EXEMPT.findIndex((e) => e.file === RELEASE_GATE_REL && e.id === 'review-round')
const reviewHit = labelHits(LABEL_PLANTS.reviewRound).find((h) => h.id === 'review-round')
const dupCount = labelHits(`${gateFileText}\n${LABEL_PLANTS.reviewRound}\n`).filter((h) => labelExemptIndex(RELEASE_GATE_REL, gateFileSha, h) === reviewIdx).length
if (reviewIdx < 0 || dupCount === LABEL_EXEMPT[reviewIdx].count) c5.push('NC5d not caught: a second copy of a registered literal left the count unchanged')
if (!reviewHit || labelExemptIndex('src/endpoint/clBlockCap.ts', gateFileSha, reviewHit) >= 0) c5.push('NC5e not caught: an exemption applied in another file')
if (!reviewHit || labelExemptIndex(RELEASE_GATE_REL, '0'.repeat(64), reviewHit) >= 0) c5.push('NC5f not caught: an exemption applied after a sha256 change')
// NC5g to NC5j: an empty scope category must be reported. NC5k: a total below the floor must be reported.
for (const [tag, name] of [['NC5g', 'closure'], ['NC5h', 'static'], ['NC5i', 'suite'], ['NC5j', 'packaging']]) {
	if (!scopeGapProblems({ ...scopeCounts, [name]: 0 }, LIST.internalLabelScopeFloor).some((p) => p.startsWith(name))) c5.push(`${tag} not caught: an empty ${name} scope passed`)
}
if (!scopeGapProblems({ closure: 1, static: 1, suite: 1, packaging: 1 }, LIST.internalLabelScopeFloor).some((p) => p.includes('below the registered floor'))) c5.push('NC5k not caught: a total below the floor passed')
// NC5l to NC5n: the ticket without a hyphen, the K label and the review milestone must each be caught.
if (!labelHits(LABEL_PLANTS.ticketNoHyphen).some((h) => h.id === 'ticket')) c5.push('NC5l not caught: planted ticket without a hyphen')
if (!labelHits(LABEL_PLANTS.kLabel).some((h) => h.id === 'k-label')) c5.push('NC5m not caught: planted K label')
if (!labelHits(LABEL_PLANTS.milestone).some((h) => h.id === 'review-milestone')) c5.push('NC5n not caught: planted review milestone label')
// NC5o to NC5q: each lower-case sample must be caught by its pattern, so the case-insensitive flag is load-bearing.
if (!labelHits(LABEL_PLANTS.findingLower).some((h) => h.id === 'finding')) c5.push('NC5o not caught: planted lower-case finding label')
if (!labelHits(LABEL_PLANTS.ticketLower).some((h) => h.id === 'ticket')) c5.push('NC5p not caught: planted lower-case ticket label')
if (!labelHits(LABEL_PLANTS.kLabelLower).some((h) => h.id === 'k-label')) c5.push('NC5q not caught: planted lower-case K label')
// NC5r and NC5s: a label at the start of a long hex run is masked, and a label set off from the run by a non-hex character is still caught.
if (labelHits(LABEL_PLANTS.hexInner).some((h) => h.id === 'batch')) c5.push('NC5r: a label at the start of a long hex run was reported')
if (!labelHits(LABEL_PLANTS.hexAdjacent).some((h) => h.id === 'batch')) c5.push('NC5s not caught: a label next to a long hex run')
const labelExemptTotal = labelUsed.reduce((n, x) => n + x, 0)
record(5, c5.length === 0, `internal labels: ${labelScope.size} scoped file(s), ${labelTotal} hit(s), exempt ${labelExemptTotal}, unregistered ${labelUnexempt.length}; negative controls NC5a closure comment, NC5b test name, NC5c packaging text, NC5d count, NC5e file, NC5f sha256, NC5g to NC5k scope, NC5l to NC5n patterns, NC5o to NC5q lower case, NC5r and NC5s hex masking (${c5.filter((x) => x.startsWith('NC5')).length} missed)`, c5)
ran.add('NC5')

const notRun = ['static-1', 'static-2', 'NC4', 'NC4b'].filter((id) => !ran.has(id))
if (notRun.length) say(`[frozen-source-check] required static steps did not run: ${notRun.join(', ')}`)
const pass = results.length === 6 && results.every(Boolean) && notRun.length === 0
say(`[frozen-source-check] RESULT: ${pass ? 'PASS' : 'FAIL'}`)
process.exit(pass ? 0 : 1)
