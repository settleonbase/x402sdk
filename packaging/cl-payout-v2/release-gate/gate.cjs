#!/usr/bin/env node
'use strict'
// Release gate for the production closure. build.sh runs it on the copied source before stripping and compiling.
// Usage: node gate.cjs <production-src root>
// Checks 1-4 over the 20 closure files, check 5 (generic QA scan over the shipped text, with reviewed waivers),
// then negative controls that must each be caught: NC1-NC3 and M6 (an unregistered test double in a production file).
const fs = require('node:fs')
const path = require('node:path')
const { stripMarked, LIST, BEGIN, END } = require('./strip-marked.cjs')

const root = process.argv[2]
if (!root) {
	process.stderr.write('usage: gate.cjs <production-src root>\n')
	process.exit(2)
}

const failures = []
const report = (line) => process.stdout.write(`${line}\n`)

// Check 1: marker structure and coverage (raw scan, independent of the stripper).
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
		} else if (t === END) {
			if (!open) errors.push(`end without begin at line ${i + 1}`)
			open = false
		} else if (t.includes('@qa-') || t.includes('@send-stand-in')) {
			errors.push(`malformed marker text at line ${i + 1}`)
		}
	})
	if (open) errors.push('begin never closed')
	return { errors, spans }
}

const closure = LIST.closure
if (closure.length !== 20 || new Set(closure).size !== 20) failures.push(`closure list must hold 20 distinct files, has ${closure.length}`)
let totalSpans = 0
const stripped = new Map()
const check1 = []
for (const rel of closure) {
	const file = path.join(root, rel)
	if (!fs.existsSync(file)) { check1.push(`missing closure file ${rel}`); continue }
	const { errors, spans } = scanMarkers(fs.readFileSync(file, 'utf8'))
	totalSpans += spans
	check1.push(...errors.map((e) => `${rel}: ${e}`))
}
report(`[gate] 1 markers: ${closure.length} files scanned, ${totalSpans} qa span(s) ${check1.length ? 'FAIL' : 'PASS'}`)
failures.push(...check1)

// Check 2: pure deletion (the stripper verifies the output against the source line by line).
const check2 = []
for (const rel of closure) {
	const file = path.join(root, rel)
	if (!fs.existsSync(file)) continue
	try {
		stripped.set(rel, stripMarked(fs.readFileSync(file, 'utf8'), LIST.surfaces[rel] || null).text)
	} catch (error) {
		check2.push(`${rel}: ${error.message}`)
	}
}
report(`[gate] 2 pure deletion: ${stripped.size} files stripped and verified ${check2.length ? 'FAIL' : 'PASS'}`)
failures.push(...check2)

// Check 3: registered test-only identifiers absent from every stripped closure file.
const tokenHits = (text) => LIST.excludedTokens.filter((token) => text.includes(token))
const check3 = []
for (const [rel, text] of stripped) for (const token of tokenHits(text)) check3.push(`${rel}: excluded token remains: ${token}`)
report(`[gate] 3 excluded tokens: ${LIST.excludedTokens.length} tokens x ${stripped.size} files, ${check3.length} hit(s) ${check3.length ? 'FAIL' : 'PASS'}`)
failures.push(...check3)

// Check 4: production anchors present outside markers, and the reporter export surface is exactly its lifecycle API.
const check4 = []
for (const a of LIST.productionAnchors) if (!stripped.has(a.file)) check4.push(`anchor file not in closure: ${a.file}`)
for (const a of LIST.productionAnchors) if (stripped.has(a.file) && !stripped.get(a.file).includes(a.text)) check4.push(`${a.file}: production anchor missing: ${a.text}`)
for (const [rel, names] of Object.entries(LIST.surfaces)) {
	const text = stripped.get(rel)
	if (text === undefined) { check4.push(`surface file not in closure: ${rel}`); continue }
	const exported = text.split('\n').filter((l) => /^export /.test(l)).map((l) => l.match(/^export (?:async function|function|type|const|let|class) ([A-Za-z_$][\w$]*)/)?.[1] ?? '?')
	if (JSON.stringify(exported.sort()) !== JSON.stringify([...names].sort())) check4.push(`${rel}: export surface ${exported.join(',')} != ${names.join(',')}`)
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
const shipped = [...stripped.entries()]
for (const rel of LIST.extraScanFiles) {
	const file = path.resolve(__dirname, rel)
	shipped.push([rel, fs.readFileSync(file, 'utf8')])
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
report(`[gate] 5 generic QA scan: ${allHits.length} hit(s), ${waiverResult.waived} waived, ${waiverResult.unwaived.length} unregistered ${check5.length ? 'FAIL' : 'PASS'}`)
failures.push(...check5)

// Negative controls: planted defects must be caught by the same detectors, or the gate itself is broken.
const control = []
const reporterRel = 'endpoint/validatorClRewardPayoutReporter.ts'
const anchor = LIST.productionAnchors.find((a) => a.file === reporterRel && a.text.startsWith('if (cursorAfter'))
const base = stripped.get(reporterRel) || ''
if (tokenHits(`${base}\nconst leak = flushTestHooks\n`).length === 0) control.push('NC1 token leak not caught')
const planted = stripMarkedSafe(`${BEGIN}\n${anchor.text}\n${END}\n`)
if (!LIST.productionAnchors.some((a) => a.file === reporterRel && !planted.includes(a.text))) control.push('NC2 anchor inside a marker not caught')
let nc3 = false
try { stripMarked('const a = 1\n' + BEGIN + '\nconst b = 2\n', null) } catch { nc3 = true }
if (!nc3) control.push('NC3 unclosed marker not caught')
const m6Rel = 'endpoint/guardianDb.ts'
const m6Text = `${stripped.get(m6Rel) || ''}\nexport class MemPlantedStore implements GuardianStore {}\n`
const m6 = applyWaivers(scanGeneric(m6Rel, m6Text), LIST.waivers).unwaived
if (!m6.some((h) => h.id === 'mem-store')) control.push('M6 unregistered test double in a production file not caught')
report(`[gate] negative control: NC1 token leak, NC2 anchor inside marker, NC3 unclosed marker, M6 unregistered test double ${control.length ? 'FAIL' : 'hit'}`)
failures.push(...control)

function stripMarkedSafe(text) {
	try { return stripMarked(text, null).text } catch { return '' }
}

if (failures.length) {
	for (const f of failures) process.stderr.write(`${f}\n`)
	report('[gate] RESULT: FAIL')
	process.exit(1)
}
report('[gate] RESULT: PASS')
