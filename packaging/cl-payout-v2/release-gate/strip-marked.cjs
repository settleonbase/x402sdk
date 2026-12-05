#!/usr/bin/env node
'use strict'
// Removes QA-marked line ranges from the production closure sources.
// A range runs from a line whose trimmed text is `// @qa-begin` through the matching `// @qa-end`; both markers and every line between are removed.
// The only other permitted edit: for a module listed in exclusion-list.json "surfaces", the `export ` prefix is removed from
// top-level declarations outside that surface, so the production module exports only its lifecycle API.
// Every kept line is otherwise copied verbatim and in order. The result is checked as a pure deletion before it is returned.
const fs = require('node:fs')
const path = require('node:path')

const LIST = JSON.parse(fs.readFileSync(path.join(__dirname, 'exclusion-list.json'), 'utf8'))
const BEGIN = LIST.markers.begin
const END = LIST.markers.end
const EXPORT_DECL = /^export (?:async function|function|type|const|let|class) ([A-Za-z_$][\w$]*)/

function stripMarked(text, surface) {
	const lines = text.split('\n')
	const removed = new Set()
	let open = -1
	let spans = 0
	for (let i = 0; i < lines.length; i++) {
		const t = lines[i].trim()
		if (t === BEGIN) {
			if (open >= 0) throw new Error(`nested ${BEGIN} at line ${i + 1}`)
			open = i
			spans += 1
			removed.add(i)
		} else if (t === END) {
			if (open < 0) throw new Error(`${END} without ${BEGIN} at line ${i + 1}`)
			removed.add(i)
			open = -1
		} else if (open >= 0) {
			removed.add(i)
		} else if (t.includes('@qa-') || t.includes('@send-stand-in')) {
			throw new Error(`stray marker text at line ${i + 1}`)
		}
	}
	if (open >= 0) throw new Error(`${BEGIN} at line ${open + 1} is never closed`)
	const kept = []
	let unexported = 0
	for (let i = 0; i < lines.length; i++) {
		if (removed.has(i)) continue
		let line = lines[i]
		const m = EXPORT_DECL.exec(line)
		if (surface && m && !surface.includes(m[1])) {
			line = line.slice('export '.length)
			unexported += 1
		}
		kept.push(line)
	}
	verifyPureDeletion(lines, removed, kept, surface)
	return { text: kept.join('\n'), spans, removedLines: removed.size, unexported }
}

function verifyPureDeletion(source, removed, kept, surface) {
	let p = 0
	for (const out of kept) {
		while (p < source.length && removed.has(p)) p += 1
		if (p >= source.length) throw new Error('pure-deletion check: output has more lines than the source keeps')
		const src = source[p]
		const m = EXPORT_DECL.exec(src)
		const unexportedSame = Boolean(surface && m && !surface.includes(m[1]) && out === src.slice('export '.length))
		if (!(out === src || unexportedSame)) throw new Error(`pure-deletion check failed at source line ${p + 1}`)
		p += 1
	}
	while (p < source.length && removed.has(p)) p += 1
	if (p !== source.length) throw new Error('pure-deletion check: source lines are unaccounted for')
}

function stripClosure(root) {
	const result = new Map()
	for (const rel of LIST.closure) {
		const file = path.join(root, rel)
		const surface = LIST.surfaces[rel] || null
		result.set(rel, { file, ...stripMarked(fs.readFileSync(file, 'utf8'), surface) })
	}
	return result
}

module.exports = { stripMarked, stripClosure, BEGIN, END, LIST }

if (require.main === module) {
	const root = process.argv[2]
	if (!root) {
		process.stderr.write('usage: strip-marked.cjs <production-src root>   (rewrites the closure files in place)\n')
		process.exit(2)
	}
	for (const [rel, r] of stripClosure(root)) {
		fs.writeFileSync(r.file, r.text)
		process.stdout.write(`stripped ${rel}: ${r.spans} qa span(s), ${r.removedLines} line(s) removed, ${r.unexported} export prefix(es) removed\n`)
	}
}
