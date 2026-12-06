#!/usr/bin/env node
'use strict'
// Frozen-source check for the CL payout v2 formal build.
// Run it on a git archive export of the pushed commit, before build.sh. It reads the export and writes only under --work,
// an empty directory outside the export. All edits happen on copies.
// Usage: node packaging/cl-payout-v2/release-gate/frozen-source-check.cjs <exported root> --work <empty dir outside the export>
// Checks:
//   0  release-gate pins (GATE.expected.sha256) match the export
//   1  QA configuration coverage: marker structure; known hooks and generic QA patterns outside markers
//   2  dependency graph after stripping: gate checks 2, 3 and 5 run on a copy, then a physical rescan of the stripped files
//   3  formal build and service switches: build.sh, the systemd unit template, STARTUP.txt
//   4  negative controls: each planted defect must be caught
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
const rootArg = argv[0] && argv[0] !== '--work' ? argv[0] : ''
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
for (const name of ['exclusion-list.json', 'gate.cjs', 'regression-checks.cjs', 'strip-marked.cjs', 'frozen-source-check.cjs']) {
	if (!pinned.has(name)) pinProblems.push(`not pinned: ${name}`)
}
for (const [name, want] of pinned) {
	const file = path.join(GATE, name)
	if (!fs.existsSync(file) || sha256(file) !== want) pinProblems.push(`pin mismatch: ${name}`)
}

const { LIST, BEGIN, END } = require(path.join(GATE, 'strip-marked.cjs'))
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

// Static files outside the closure (B3). They are not stripped, so any QA marker, excluded identifier or unwaived generic hit in them is a defect.
const STATIC_REQUIRED = ['endpoint/validatorClRewardEmbeddedStart.ts', 'endpoint/validatorDepositRedeemListenerDaemon.ts']
// Steps that ran. A deleted static step or control leaves its id out of this set, and the run then fails.
const ran = new Set()
// Static scan (B3). The list must hold exactly the required files, and each must exist and hold no QA marker, excluded
// identifier or unwaived generic hit. Returns the problems, the per-file counts, and the totals.
function staticScanCheck(list, root) {
	const problems = []
	const files = []
	if (!Array.isArray(list) || list.length !== STATIC_REQUIRED.length) {
		problems.push(`staticScanFiles must list exactly ${STATIC_REQUIRED.length} files, lists ${Array.isArray(list) ? list.length : 'none'}`)
	}
	for (const req of STATIC_REQUIRED) {
		if (!Array.isArray(list) || !list.includes(req)) problems.push(`staticScanFiles lacks ${req}`)
	}
	for (const req of STATIC_REQUIRED) {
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
		markers: lines.filter((l) => l.includes('@qa-')).length,
		ids: identifierHits(lines),
		gen: applyWaivers(genericHits(rel, lines)).unwaived.length,
	}
}

// Working copy of the export, prepared as build.sh prepares it (chainAddresses swapped; checks 1 to 4 read this copy, the same closure the build compiles).
const copy = path.join(work, 'production-src')
fs.cpSync(SRC, copy, { recursive: true })
fs.copyFileSync(path.join(PKG, 'chainAddresses.build-source.ts'), path.join(copy, 'chainAddresses.ts'))

// Check 1: QA configuration coverage.
{
	const c1 = []
	if (LIST.markers.begin !== '// @qa-begin' || LIST.markers.end !== '// @qa-end') c1.push('marker pair in exclusion-list.json differs from the registered literals')
	if (LIST.closure.length !== 18 || new Set(LIST.closure).size !== 18) c1.push(`closure must hold 18 distinct files, has ${LIST.closure.length}`)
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
		lines.forEach((line, i) => {
			const hooks = LIST.excludedTokens.filter((t) => line.includes(t)).length
			if (marked.inside[i]) hooksInside += hooks
			else {
				hooksOutside += hooks
				if (hooks) c1.push(`${rel}:${i + 1}: known test hook outside a marker`)
			}
		})
		outsideGeneric.push(...genericHits(rel, lines, (i) => !marked.inside[i]))
	}
	const w1 = applyWaivers(outsideGeneric)
	for (const h of w1.unwaived) c1.push(`unmarked generic QA hit ${h.file}:${h.line} [${h.id}] ${h.text}`)
	for (const w of LIST.waivers) if (!w.reason || !String(w.reason).trim()) c1.push(`waiver without reason: ${w.file} ${w.id || w.token}`)
	const st1 = staticScanCheck(LIST.staticScanFiles, copy)
c1.push(...st1.problems)
ran.add('static-1')
say(`[frozen-source-check] 1 static scan: files ${st1.files.length} of ${STATIC_REQUIRED.length} required; ${st1.text || 'none'}; list and file problems ${st1.problems.length}`)
	record(1, c1.length === 0, `QA configuration coverage: ${LIST.closure.length} closure files, ${spans} marker span(s), known hooks inside markers ${hooksInside}, outside markers ${hooksOutside}, unmarked generic hits ${w1.unwaived.length} (waived ${w1.waived})`, c1)
}

// Check 2: dependency graph after stripping.
const c2 = []
const rawTokens = []
const rawGeneric = []
for (const rel of LIST.closure) {
	const file = path.join(copy, rel)
	if (!fs.existsSync(file)) continue
	const lines = fs.readFileSync(file, 'utf8').split('\n')
	rawTokens.push(...lines.flatMap((line) => LIST.excludedTokens.filter((t) => line.includes(t))))
	rawGeneric.push(...genericHits(rel, lines))
}
const rawGenericUnwaived = applyWaivers(rawGeneric).unwaived.length
const rawAllowHits = rawTokens.filter((t) => t === 'ALLOW_FRESH_STATE').length

const gate = spawnSync(process.execPath, [path.join(GATE, 'gate.cjs'), copy], { encoding: 'utf8' })
const gateLines = String(gate.stdout || '').split('\n').filter((l) => l.startsWith('[gate]'))
const gateLine = (n) => (gateLines.find((l) => l.startsWith(`[gate] ${n} `)) || '').replace('[gate] ', '')
const gateOk = (n) => /PASS$/.test(gateLine(n))

const strip = spawnSync(process.execPath, [path.join(GATE, 'strip-marked.cjs'), copy], { encoding: 'utf8' })

let markerLeft = 0
let identifiersLeft = 0
let allowLeft = 0
const strippedGeneric = []
for (const rel of LIST.closure) {
	const file = path.join(copy, rel)
	if (!fs.existsSync(file)) {
		c2.push(`closure file missing after strip: ${rel}`)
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
const st2 = staticScanCheck(LIST.staticScanFiles, copy)
c2.push(...st2.problems)
identifiersLeft += st2.ids
markerLeft += st2.markers
for (const f of STATIC_REQUIRED) {
	const file = path.join(copy, f)
	if (fs.existsSync(file)) strippedGeneric.push(...genericHits(f, fs.readFileSync(file, 'utf8').split('\n')))
}
ran.add('static-2')
say(`[frozen-source-check] 2 static rescan: files ${st2.files.length} of ${STATIC_REQUIRED.length} required; ${st2.text || 'none'}; list and file problems ${st2.problems.length}`)
const w2 = applyWaivers(strippedGeneric)
const staleWaivers = LIST.waivers
	.map((w, i) => ((w.kind || 'hit') === 'hit' && !w2.used.has(i) ? `${w.file} ${w.id} "${w.line}"` : null))
	.filter(Boolean)

if (gate.status !== 0) c2.push(`gate exit ${gate.status}`)
for (const n of [2, 3, 5]) if (!gateOk(n)) c2.push(`gate check ${n} not PASS: ${gateLine(n) || 'missing'}`)
if (strip.status !== 0) c2.push(`strip-marked exit ${strip.status}: ${String(strip.stderr || '').trim()}`)
if (identifiersLeft) c2.push(`excluded test identifiers remain after stripping: ${identifiersLeft}`)
if (allowLeft) c2.push(`ALLOW_FRESH_STATE remains after stripping: ${allowLeft}`)
for (const h of w2.unwaived) c2.push(`unwaived generic hit after stripping ${h.file}:${h.line} [${h.id}] ${h.text}`)
if (markerLeft) c2.push(`marker lines remain after stripping: ${markerLeft}`)
for (const s of staleWaivers) c2.push(`stale waiver: ${s}`)
record(2, c2.length === 0, `dependency graph after stripping: gate ${gateLine(2)}; gate ${gateLine(3)}; gate ${gateLine(5)}; gate exit ${gate.status}; strip exit ${strip.status}; physical rescan: identifier hits ${identifiersLeft} (ALLOW_FRESH_STATE ${allowLeft}), unwaived generic hits ${w2.unwaived.length} (waived ${w2.waived}), marker lines ${markerLeft}`, c2)

// Check 3: formal build and service switches.
const ASSIGN = /(?<![A-Za-z0-9_])([A-Z][A-Z0-9_]*)[ \t]*=[ \t]*(?=\S)/g
const REGISTRY = new RegExp(LIST.switchRegistryPattern)
const QA_SUBSTRINGS = LIST.qaSwitches.substrings
const EXCEPTIONS = LIST.formalSwitchExceptions || []
// build.sh and the unit template are executable text: any mention counts. STARTUP.txt is prose: only NAME=value counts,
// so a sentence that prohibits a switch does not count.
const SWITCH_FILES = [
	['build.sh', 'mention'],
	['systemd/conet-cl.service', 'mention'],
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
	const real = scanSwitches(PKG)
	c3.push(...real.qa.map((h) => `QA switch in formal files: ${h}`))
	c3.push(...real.unregistered.map((h) => `unregistered switch assignment: ${h}`))
	for (const e of EXCEPTIONS) if (!real.registered.has(e.name)) c3.push(`registered exception not found in formal files (stale): ${e.name}`)
	const regText = [...real.registered].map(([n, c]) => `${n} x${c}`).join(', ') || 'none'
	record(3, c3.length === 0, `formal build and service switches: build.sh (mention), systemd/conet-cl.service (mention), STARTUP.txt (assignment); QA switch hits ${real.qa.length}; unregistered switch assignments ${real.unregistered.length}; registered exceptions: ${regText}`, c3)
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
	// NC4: a planted QA marker and token in each static file must be reported. NC4b: an empty staticScanFiles list must fail.
const nc4Lines = []
for (const rel of STATIC_REQUIRED) {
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
if (!nc4bCaught) c4.push('NC4b not caught: an empty staticScanFiles list passed the static check')
ran.add('NC4b')
say(`[frozen-source-check] 4 static NC4: ${nc4Lines.join('; ')}; NC4b empty list ${nc4bCaught ? 'caught' : 'MISSED'} (${nc4b.problems.length} problems)`)
	const nc1Caught = rawTokens.length + rawGenericUnwaived > 0
	const nc1aCaught = rawAllowHits > 0
	if (!nc1aCaught) c4.push('NC1a not caught: unstripped closure has no ALLOW_FRESH_STATE hit')
	const nc2aCaught = nc2a.qa.length > real.qa.length
	const nc2bCaught = nc2b.qa.length > real.qa.length
	const proseCounted = nc3.qa.length - real.qa.length + (nc3.unregistered.length - real.unregistered.length)
	if (!nc1Caught) c4.push('NC1 not caught: unstripped closure shows no identifier or generic hit')
	if (!nc2aCaught) c4.push('NC2a not caught: planted STARTUP assignment not reported')
	if (!nc2bCaught) c4.push('NC2b not caught: planted build.sh mention not reported')
	if (proseCounted !== 0) c4.push(`NC3 counted a prose sentence: ${proseCounted}`)
	record(4, c4.length === 0, `negative controls: NC1 unstripped closure identifier hits ${rawTokens.length} and unwaived generic hits ${rawGenericUnwaived} (must be > 0) ${nc1Caught ? 'caught' : 'MISSED'}; NC1a unstripped ALLOW_FRESH_STATE hits ${rawAllowHits} (must be > 0) ${nc1aCaught ? 'caught' : 'MISSED'}; NC2a planted STARTUP assignment adds ${nc2a.qa.length - real.qa.length} (must be > 0) ${nc2aCaught ? 'caught' : 'MISSED'}; NC2b planted build.sh mention adds ${nc2b.qa.length - real.qa.length} (must be > 0) ${nc2bCaught ? 'caught' : 'MISSED'}; NC3 prose sentence counted ${proseCounted} (must be 0) ${proseCounted === 0 ? 'not counted' : 'COUNTED'}`, c4)
}

const notRun = ['static-1', 'static-2', 'NC4', 'NC4b'].filter((id) => !ran.has(id))
if (notRun.length) say(`[frozen-source-check] required static steps did not run: ${notRun.join(', ')}`)
const pass = results.length === 5 && results.every(Boolean) && notRun.length === 0
say(`[frozen-source-check] RESULT: ${pass ? 'PASS' : 'FAIL'}`)
process.exit(pass ? 0 : 1)
