#!/usr/bin/env node
'use strict'
// Release gate for the production closure. build.sh runs it on the shipped source before compiling. The source is never rewritten at build time.
// Usage: node gate.cjs <production-src root> [--external <JSON array of extra files, relative to the root>]
// Checks 1-4 over the 37 closure files (CLS8c: 39 less the five CLS5-deleted modules, plus the three CLS-SIMPLE modules that were added): zero QA markers, zero excluded identifiers, production anchors, and the reporter export surface
// (surfaces and deferredExports, checked in both directions). Check 5: generic QA scan over the shipped text, with reviewed waivers.
// Then negative controls NC1-NC6, each planted in memory and each required to be caught.
const fs = require('node:fs')
const path = require('node:path')

const LIST = JSON.parse(fs.readFileSync(path.join(__dirname, 'exclusion-list.json'), 'utf8'))
const BEGIN = LIST.markers.begin
const END = LIST.markers.end
const EXPORT_LINE = /^export /
const EXPORT_FORM = /^export (?:async function|function|type|const|let|class) ([A-Za-z_$][\w$]*)/

const root = process.argv[2]
if (!root) {
	process.stderr.write('usage: gate.cjs <production-src root>\n')
	process.exit(2)
}

// --external: files the module graph reaches outside the closure. They are read as they ship and join check 5.
const externalAt = process.argv.indexOf('--external')
const externalFiles = externalAt >= 0 && process.argv[externalAt + 1] ? JSON.parse(fs.readFileSync(process.argv[externalAt + 1], 'utf8')) : []
const failures = []
const report = (line) => process.stdout.write(`${line}\n`)

// Raw marker scan. Any QA marker text, any QA span, or an unclosed span is an error.
function scanMarkers(text) {
	const errors = []
	let open = false
	let spans = 0
	text.split('\n').forEach((line, i) => {
		const t = line.trim()
		if (t === BEGIN) {
			if (open) errors.push(`nested begin at line ${i + 1}`)
			open = true
			spans += 1
			errors.push(`QA span begins at line ${i + 1}`)
		} else if (t === END) {
			if (!open) errors.push(`end without begin at line ${i + 1}`)
			open = false
		} else if (t.includes('@qa-') || t.includes('@send-stand-in')) {
			errors.push(`QA marker text at line ${i + 1}`)
		}
	})
	if (open) errors.push('begin never closed')
	return { errors, spans }
}

// Export surface of one module: every top-level export line must use a registered form, and the declared names must equal
// surfaces plus deferredExports for that module, with no name missing and none unregistered.
function exportProblems(rel, text) {
	const problems = []
	const lines = text.split('\n').filter((l) => EXPORT_LINE.test(l))
	for (const l of lines) if (!EXPORT_FORM.test(l)) problems.push(`${rel}: export form outside the registered set: ${l.trim()}`)
	const declared = lines.map((l) => (EXPORT_FORM.exec(l) || [])[1]).filter(Boolean)
	const duplicated = declared.filter((n, i) => declared.indexOf(n) !== i)
	if (duplicated.length) problems.push(`${rel}: export declared twice: ${[...new Set(duplicated)].join(',')}`)
	const deferred = (LIST.deferredExports || {})[rel] || {}
	const want = new Set([...(LIST.surfaces[rel] || []), ...(deferred.runtime || []), ...(deferred.types || [])])
	const got = new Set(declared)
	const missing = [...want].filter((n) => !got.has(n))
	const extra = [...got].filter((n) => !want.has(n))
	if (missing.length) problems.push(`${rel}: registered export missing: ${missing.join(',')}`)
	if (extra.length) problems.push(`${rel}: export not registered: ${extra.join(',')}`)
	return problems
}

// Check 1: zero QA markers in the shipped closure (raw scan).
const closure = LIST.closure
if (closure.length !== 37 || new Set(closure).size !== 37) failures.push(`closure list must hold 37 distinct files, has ${closure.length}`)
const texts = new Map()
const check1 = []
let totalSpans = 0
for (const rel of closure) {
	const file = path.join(root, rel)
	if (!fs.existsSync(file)) { check1.push(`missing closure file ${rel}`); continue }
	const text = fs.readFileSync(file, 'utf8')
	texts.set(rel, text)
	const { errors, spans } = scanMarkers(text)
	totalSpans += spans
	check1.push(...errors.map((e) => `${rel}: ${e}`))
}
report(`[gate] 1 markers: ${closure.length} files scanned, ${totalSpans} qa span(s), zero required ${check1.length ? 'FAIL' : 'PASS'}`)
failures.push(...check1)

// Check 2: the source as shipped. Each closure file is read verbatim and must be marker-free; nothing is rewritten before the scan.
const check2 = []
for (const [rel, text] of texts) {
	const { errors } = scanMarkers(text)
	if (errors.length || text.includes('@qa-')) check2.push(`${rel}: shipped text carries QA marker material`)
}
report(`[gate] 2 shipped text: ${texts.size} files read as shipped, marker-free ${check2.length ? 'FAIL' : 'PASS'}`)
failures.push(...check2)

// Check 3: registered test-only identifiers absent from every closure file (raw text).
const tokenHits = (text) => LIST.excludedTokens.filter((token) => text.includes(token))
const check3 = []
for (const [rel, text] of texts) for (const token of tokenHits(text)) check3.push(`${rel}: excluded token remains: ${token}`)
report(`[gate] 3 excluded tokens: ${LIST.excludedTokens.length} tokens x ${texts.size} files, ${check3.length} hit(s) ${check3.length ? 'FAIL' : 'PASS'}`)
failures.push(...check3)

// Check 4: production anchors present, and the reporter export surface is exactly surfaces plus deferredExports (both directions).
const check4 = []
for (const a of LIST.productionAnchors) if (!texts.has(a.file)) check4.push(`anchor file not in closure: ${a.file}`)
for (const a of LIST.productionAnchors) if (texts.has(a.file) && !texts.get(a.file).includes(a.text)) check4.push(`${a.file}: production anchor missing: ${a.text}`)
for (const rel of Object.keys(LIST.surfaces)) {
	const text = texts.get(rel)
	if (text === undefined) { check4.push(`surface file not in closure: ${rel}`); continue }
	check4.push(...exportProblems(rel, text))
}
report(`[gate] 4 production anchors: ${LIST.productionAnchors.length} checked, export surface checked ${check4.length ? 'FAIL' : 'PASS'}`)
failures.push(...check4)

// Check 5: generic QA patterns over the shipped text. Every hit must be waived by a reviewed entry in exclusion-list.json
// (file, id, line substring, non-empty reason). A waiver that matches no hit is stale and fails the gate.
function scanGeneric(rel, text) {
	const hits = []
	text.split('\n').forEach((line, i) => {
		for (const p of LIST.genericPatterns) if (new RegExp(p.regex).test(line)) hits.push({ file: rel, id: p.id, line: i + 1, text: line.trim() })
	})
	return hits
}
function applyWaivers(hits, waivers) {
	const used = new Set()
	const unwaived = []
	let waived = 0
	for (const h of hits) {
		const idx = waivers.findIndex((w) => (w.kind || 'hit') === 'hit' && w.file === h.file && w.id === h.id && h.text.includes(w.line))
		if (idx >= 0) { waived += 1; used.add(idx) } else unwaived.push(h)
	}
	const stale = waivers.map((w, i) => ((w.kind || 'hit') !== 'hit' || used.has(i) ? null : `stale waiver: ${w.file} ${w.id} "${w.line}"`)).filter(Boolean)
	return { unwaived, waived, stale }
}
const check5 = []
const shipped = [...texts.entries()]
for (const rel of LIST.extraScanFiles) {
	const file = path.resolve(__dirname, rel)
	shipped.push([rel, fs.readFileSync(file, 'utf8')])
}
for (const rel of externalFiles) {
	const file = path.join(root, rel)
	if (fs.existsSync(file)) shipped.push([rel, fs.readFileSync(file, 'utf8')])
	else check5.push(`missing external file: ${rel}`)
}
const allHits = shipped.flatMap(([rel, text]) => scanGeneric(rel, text))
for (const w of LIST.waivers.filter((x) => x.kind === 'token')) {
	const text = shipped.find(([rel]) => rel === w.file)?.[1]
	if (text === undefined || !text.includes(w.token)) check5.push(`stale switch waiver: ${w.file} ${w.token}`)
}
for (const w of LIST.waivers) if (!w.reason || !String(w.reason).trim()) check5.push(`waiver without reason: ${w.file} ${w.id}`)
const waiverResult = applyWaivers(allHits, LIST.waivers)
for (const h of waiverResult.unwaived) check5.push(`unregistered generic QA hit ${h.file}:${h.line} [${h.id}] ${h.text}`)
check5.push(...waiverResult.stale)
report(`[gate] 5 generic QA scan: ${externalFiles.length} external file(s), ${allHits.length} hit(s), ${waiverResult.waived} waived, ${waiverResult.unwaived.length} unregistered ${check5.length ? 'FAIL' : 'PASS'}`)
failures.push(...check5)

// Negative controls: each planted defect is placed in memory on a copy of a clean closure file, and the same detector must catch it.
const control = []
const reporterRel = 'endpoint/validatorClRewardPayoutReporter.ts'
const anchor = LIST.productionAnchors.find((a) => a.file === reporterRel && a.text.startsWith('if (cursorAfter'))
const base = texts.get(reporterRel) || ''
// NC1: a registered test-only identifier planted into the reporter must be reported by check 3.
if (tokenHits(`${base}\nconst leak = flushTestHooks\n`).length === 0) control.push('NC1 token leak not caught')
// NC2: a QA span planted around a production anchor must be reported by check 1 (zero markers).
const planted = `${BEGIN}\n${anchor ? anchor.text : ''}\n${END}\n`
if (scanMarkers(planted).errors.length === 0) control.push('NC2 QA span around an anchor not caught')
// NC3: an unclosed QA span must be reported by check 1.
if (!scanMarkers(`const a = 1\n${BEGIN}\nconst b = 2\n`).errors.some((e) => e.includes('never closed'))) control.push('NC3 unclosed marker not caught')
// NC4: an unregistered test double in a production file must be reported by check 5.
const nc4Rel = 'endpoint/clResolution.ts'
const nc4Text = `${texts.get(nc4Rel) || ''}\nexport class MemPlantedStore implements GuardianStore {}\n`
const nc4 = applyWaivers(scanGeneric(nc4Rel, nc4Text), LIST.waivers).unwaived
if (!nc4.some((h) => h.id === 'mem-store')) control.push('NC4 unregistered test double in a production file not caught')
// NC5: an export form outside the registered set must be reported by check 4.
if (exportProblems(reporterRel, `${base}\nexport interface PlantedType {}\n`).length === 0) control.push('NC5 unregistered export form not caught')
// NC6: an export name outside surfaces and deferredExports must be reported by check 4.
if (exportProblems(reporterRel, `${base}\nexport const plantedExtra = 1\n`).length === 0) control.push('NC6 unregistered export name not caught')
report(`[gate] negative control: NC1 token leak, NC2 QA span, NC3 unclosed marker, NC4 unregistered test double, NC5 export form, NC6 export name ${control.length ? 'FAIL' : 'hit'}`)
failures.push(...control)

if (failures.length) {
	for (const f of failures) process.stderr.write(`${f}\n`)
	report('[gate] RESULT: FAIL')
	process.exit(1)
}
report('[gate] RESULT: PASS')
