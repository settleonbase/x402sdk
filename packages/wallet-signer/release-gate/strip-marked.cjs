#!/usr/bin/env node
'use strict'
// Pure-deletion stripper for QA-marked ranges in the wallet-signer closure.
// A range runs from a line whose trimmed text equals the begin marker through the matching end marker. Both marker
// lines and every line between them are removed. Every other line is kept verbatim and in order. The result is
// verified line by line against the source before it is returned; any mismatch throws.
// Usage (build copy only, rewrites the closure files in place): node release-gate/strip-marked.cjs <package directory>
const fs = require('node:fs')
const path = require('node:path')

function stripMarked(text, markers) {
	const lines = text.split('\n')
	const removed = new Array(lines.length).fill(false)
	let open = -1
	let spans = 0
	for (let i = 0; i < lines.length; i++) {
		const t = lines[i].trim()
		if (t === markers.begin) {
			if (open >= 0) throw new Error(`nested ${markers.begin} at line ${i + 1}`)
			open = i
			spans += 1
			removed[i] = true
		} else if (t === markers.end) {
			if (open < 0) throw new Error(`${markers.end} without ${markers.begin} at line ${i + 1}`)
			removed[i] = true
			open = -1
		} else if (open >= 0) {
			removed[i] = true
		} else if (t.includes('@qa-')) {
			throw new Error(`stray marker text at line ${i + 1}`)
		}
	}
	if (open >= 0) throw new Error(`${markers.begin} at line ${open + 1} is never closed`)
	const kept = lines.filter((_, i) => !removed[i])
	verifyPureDeletion(lines, removed, kept)
	return { text: kept.join('\n'), spans, removedLines: removed.filter(Boolean).length }
}

function verifyPureDeletion(source, removed, kept) {
	let p = 0
	for (const out of kept) {
		while (p < source.length && removed[p]) p += 1
		if (p >= source.length || source[p] !== out) throw new Error(`pure-deletion check failed at source line ${p + 1}`)
		p += 1
	}
	while (p < source.length && removed[p]) p += 1
	if (p !== source.length) throw new Error('pure-deletion check: source lines are unaccounted for')
}

module.exports = { stripMarked }

if (require.main === module) {
	const pkgDir = process.argv[2]
	if (!pkgDir) {
		process.stderr.write('usage: strip-marked.cjs <package directory>   (rewrites closure files in place; build copies only)\n')
		process.exit(2)
	}
	const reg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'release-gate', 'exclusion-list.json'), 'utf8'))
	for (const rel of reg.closure) {
		const file = path.join(pkgDir, 'src', rel)
		const r = stripMarked(fs.readFileSync(file, 'utf8'), reg.markers)
		fs.writeFileSync(file, r.text)
		process.stdout.write(`stripped ${rel}: ${r.spans} qa span(s), ${r.removedLines} line(s) removed\n`)
	}
}
