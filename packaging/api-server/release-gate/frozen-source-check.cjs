#!/usr/bin/env node
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')

const GATE_DIR = __dirname
const LIST_PATH = path.join(GATE_DIR, 'qa-identifier-list.json')
const LIST = JSON.parse(fs.readFileSync(LIST_PATH, 'utf8'))
const BEGIN = '// @qa-begin'
const END = '// @qa-end'
const argv = process.argv.slice(2)
const report = (s) => process.stdout.write(`${s}\n`)
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex')

function usage(message) {
	process.stderr.write(`frozen-source-check: ${message}\n`)
	process.exit(2)
}

function walk(dir, rel = '') {
	const rows = []
	for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		const childRel = rel ? `${rel}/${ent.name}` : ent.name
		const abs = path.join(dir, ent.name)
		if (ent.isDirectory()) rows.push(...walk(abs, childRel))
		else if (ent.isFile()) rows.push({ abs, rel: childRel })
	}
	return rows
}

function selectedFiles(root) {
	const exact = new Set(['src/localServer/num.js', 'src/localServer/workers/sw.ts.old'])
	return walk(root).filter(({ rel }) => {
		if (!rel.startsWith('src/')) return false
		if (rel.endsWith('.test.ts')) return false
		return (/^src\/.+\.ts$/.test(rel) && !rel.endsWith('.ts.old')) || exact.has(rel)
	})
}

const rules = [
	{ id: 'qa-prefix', re: /\bqa[A-Z_$][A-Za-z0-9_$]*\b/ },
	{ id: 'qa-constant', re: /\bQA_[A-Z0-9_$]+\b/ },
	{ id: 'qa-camel', re: /\b[A-Za-z_$][A-Za-z0-9_$]*Qa[A-Z][A-Za-z0-9_$]*\b/ },
	{ id: 'qa-global-hook', re: /__(?:qa|beamioQa)[A-Za-z0-9_$]*\b/ },
	{ id: 'for-tests-export', re: /\bexport\b[^\n]*\b[A-Za-z_$][A-Za-z0-9_$]*ForTests\b/ },
	{ id: 'qa-env-switch', re: /(?:process\.env\.(?:QA_[A-Z0-9_]+|BEAMIO_QA|WRITE_TEST|[A-Z0-9_]*_TEST_MODE)\b|process\.env\[['"](?:QA_[A-Z0-9_]+|BEAMIO_QA|WRITE_TEST|[A-Z0-9_]*_TEST_MODE)['"]\])/ },
	{ id: 'legacy-domain-host', re: /https?:\/\/(?:[A-Za-z0-9-]+\.)*beamio\.app(?::\d+)?(?:[/?#'"`,;)}\s]|$)/i },
	{ id: 'test-source-path', re: /(?:^|\/)(?:[^/]+\.test\.ts|__tests__|fixtures)(?:\/|$)/ }
]

function findingsFor(root) {
	const hits = []
	for (const file of selectedFiles(root)) {
		const text = fs.readFileSync(file.abs, 'utf8')
		const lines = text.split('\n')
		let inSpan = false
		for (let i = 0; i < lines.length; i += 1) {
			const line = lines[i]
			const trimmed = line.trim()
			const marker = trimmed.includes(BEGIN) || trimmed.includes(END)
			if (trimmed.includes(BEGIN)) inSpan = true
			if (inSpan || marker) hits.push({ id: 'qa-marker', path: file.rel, line: i + 1, text: line })
			for (const rule of rules) {
				if (rule.id === 'test-source-path' ? rule.re.test(file.rel) : rule.re.test(line)) {
					hits.push({ id: rule.id, path: file.rel, line: i + 1, text: line })
				}
			}
			if (trimmed.includes(END)) inSpan = false
		}
	}
	return applyWaivers(hits)
}

function applyWaivers(hits) {
	const used = new Set()
	const kept = []
	for (const hit of hits) {
		const idx = LIST.waivers.findIndex((w, i) => {
			if (used.has(i) || w.id !== hit.id || w.file !== hit.path || !w.reason?.trim()) return false
			if (w.lineSha256) return w.lineSha256 === sha(hit.text)
			if (typeof w.snippet === 'string' && w.snippet.length > 0) return hit.text.includes(w.snippet)
			return false
		})
		if (idx >= 0) used.add(idx)
		else kept.push(hit)
	}
	for (let i = 0; i < LIST.waivers.length; i += 1) {
		if (!used.has(i)) kept.push({ id: LIST.waivers[i].id || 'invalid-waiver', path: LIST.waivers[i].file || '<waiver>', line: 0, text: 'stale or invalid waiver' })
	}
	return kept
}

function normalized(hits) {
	return new Set(hits.map((h) => `${h.id}\0${h.path}\0${h.text}`))
}

function scan(root, baseline) {
	if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) usage(`source tree not found: ${root}`)
	const hits = findingsFor(root)
	let output = hits
	if (baseline) {
		if (!fs.existsSync(baseline) || !fs.statSync(baseline).isDirectory()) usage(`baseline tree not found: ${baseline}`)
		const baseKeys = normalized(findingsFor(baseline))
		output = hits.filter((h) => !baseKeys.has(`${h.id}\0${h.path}\0${h.text}`))
	}
	for (const h of output) report(`${h.id}\t${h.path}:${h.line}\t${h.text.trim().slice(0, 80)}`)
	report(output.length ? `RESULT: FAIL hits=${output.length}` : 'RESULT: PASS')
	return output.length ? 1 : 0
}

function selftest(work) {
	const root = fs.mkdtempSync(path.join(work || os.tmpdir(), 'x402sdk-api-gate-'))
	const sample = path.join(root, 'clean')
	fs.mkdirSync(path.join(sample, 'src', '__tests__'), { recursive: true })
	fs.mkdirSync(path.join(sample, 'src', 'localServer', 'workers'), { recursive: true })
	fs.writeFileSync(path.join(sample, 'src', 'normal.ts'), 'export const normalValue = 1\n')
	const positives = findingsFor(sample)
	if (positives.length !== 0) { report('SELFTEST positive control FAIL'); return 2 }
	report('SELFTEST positive control PASS')
	const cases = [
		['qa-marker', 'const markerProbe = 1 // @qa-begin\n'],
		['qa-prefix', 'const qaProbeFlag = 1\n'],
		['qa-constant', 'const QA_PROBE = 1\n'],
		['qa-camel', 'const releaseQaProbe = 1\n'],
		['qa-global-hook', 'globalThis.__beamioQaProbe = 1\n'],
		['for-tests-export', 'export const helperForTests = 1\n'],
		['qa-env-switch', 'const enabled = process.env.WRITE_TEST === "1"\n'],
		['legacy-domain-host', "const endpoint = 'https://beamio.app/api'\n"],
		['test-source-path', 'export const fixture = 1\n']
	]
	let fail = false
	for (const [id, source] of cases) {
		const testTree = path.join(root, `case-${id}`)
		const rel = id === 'test-source-path' ? 'src/__tests__/fixture.ts' : 'src/probe.ts'
		fs.mkdirSync(path.dirname(path.join(testTree, rel)), { recursive: true })
		fs.writeFileSync(path.join(testTree, rel), source)
		const got = findingsFor(testTree)
		const caught = got.some((h) => h.id === id)
		report(`SELFTEST ${id}: ${caught ? 'negative control hit' : 'FAIL not detected'}`)
		if (!caught) fail = true
	}
	return fail ? 2 : 0
}

if (argv.includes('--selftest')) {
	const at = argv.indexOf('--work')
	process.exit(selftest(at >= 0 ? path.resolve(argv[at + 1]) : undefined))
}
const baselineAt = argv.indexOf('--baseline')
const baseline = baselineAt >= 0 ? path.resolve(argv[baselineAt + 1] || '') : ''
const rootArg = argv.find((a, i) => !a.startsWith('--') && (i === 0 || argv[i - 1] !== '--baseline'))
if (!rootArg || (baselineAt >= 0 && !argv[baselineAt + 1])) usage('usage: frozen-source-check.cjs <source-tree> [--baseline <baseline-tree>] | --selftest [--work <dir>]')
process.exit(scan(path.resolve(rootArg), baseline))
