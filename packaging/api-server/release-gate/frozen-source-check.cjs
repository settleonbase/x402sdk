#!/usr/bin/env node
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { InputError, discoverInputs, importReferences } = require('./source-inputs.cjs')

const GATE_DIR = __dirname
const LIST_PATH = path.join(GATE_DIR, 'qa-identifier-list.json')
const argv = process.argv.slice(2)
const report = (s) => process.stdout.write(`${s}\n`)
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex')
const sourceLineDigest = (value) => digest(Buffer.from(value, 'utf8'))

function validWaiver(waiver) {
	return Boolean(waiver.id && waiver.file && waiver.reason?.trim() && (waiver.lineSha256 || (typeof waiver.snippet === 'string' && waiver.snippet.replace(/\s/g, '').length >= 12)))
}

function readList() {
	const raw = fs.readFileSync(LIST_PATH)
	const list = JSON.parse(raw.toString('utf8'))
	if (typeof list.listVersion !== 'string' || !list.listVersion.trim()) throw new Error('listVersion is required')
	if (!Array.isArray(list.gates) || list.gates.length === 0) throw new Error('gates must be a non-empty array')
	if (!list.buildInputRules || !Array.isArray(list.buildInputRules.include) || !Array.isArray(list.buildInputRules.exclude)) throw new Error('buildInputRules include/exclude are required')
	if (!Array.isArray(list.excludedPaths) || !Array.isArray(list.waivers)) throw new Error('excludedPaths and waivers must be arrays')
	for (const gate of list.gates) {
		if (!gate.id || !gate.pattern || !gate.what || !gate.controls?.positive || !gate.controls?.negative) throw new Error(`invalid gate entry: ${JSON.stringify(gate)}`)
		if (gate.kind === 'regex') new RegExp(gate.pattern, gate.flags || '')
		else if (gate.kind !== 'markers' && gate.kind !== 'path') throw new Error(`unsupported gate kind: ${gate.kind}`)
	}
	for (const waiver of list.waivers) {
		if (!validWaiver(waiver)) {
			throw new Error(`invalid waiver schema: ${JSON.stringify(waiver)}`)
		}
	}
	return { list, raw }
}

let LIST
let LIST_RAW
try {
	({ list: LIST, raw: LIST_RAW } = readList())
} catch (error) {
	process.stderr.write(`frozen-source-check: invalid rule list: ${error.message}\n`)
	process.exit(4)
}

const PATH_GATE = LIST.gates.find((gate) => gate.kind === 'path')
const PATH_PATTERN = PATH_GATE ? new RegExp(PATH_GATE.pattern, PATH_GATE.flags || '') : null
const isTestPath = (value) => Boolean(PATH_PATTERN && PATH_PATTERN.test(value.replace(/\\/g, '/')))

function regexMatches(gate, value) {
	const re = new RegExp(gate.pattern, (gate.flags || '').replace(/g/g, ''))
	return re.test(value)
}

function markerFindings(text, rel) {
	const markers = LIST.markers
	const escapedBegin = markers.begin.replace(/[|\\{}()[\]^$+?.]/g, '\\$&')
	const escapedEnd = markers.end.replace(/[|\\{}()[\]^$+?.]/g, '\\$&')
	const markerRe = new RegExp(`${escapedBegin}|${escapedEnd}`, 'gi')
	const lines = text.split(/\r?\n/)
	if (lines.at(-1) === '') lines.pop()
	const hits = []
	let open = false
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]
		markerRe.lastIndex = 0
		const tokens = [...line.matchAll(markerRe)].map((m) => ({ token: m[0], index: m.index })).sort((a, b) => a.index - b.index)
		const forbidden = LIST.markers.forbiddenTokens.some((token) => line.toLowerCase().includes(token.toLowerCase()))
		if (forbidden) hits.push({ id: 'qa-marker', path: rel, line: i + 1, text: line })
		for (const token of tokens) {
			if (token.token.toLowerCase() === markers.begin.toLowerCase()) {
				if (open) hits.push({ id: 'qa-marker', path: rel, line: i + 1, text: `nested ${token.token}` })
				else open = true
			} else if (token.token.toLowerCase() === markers.end.toLowerCase()) {
				if (!open) hits.push({ id: 'qa-marker', path: rel, line: i + 1, text: 'isolated @qa-end' })
				else open = false
			}
		}
		if (open && !forbidden) hits.push({ id: 'qa-marker', path: rel, line: i + 1, text: line })
	}
	if (open) hits.push({ id: 'qa-marker', path: rel, line: lines.length || 1, text: 'unclosed @qa-begin span' })
	return hits
}

function lineHits(text, rel) {
	const hits = []
	const lines = text.split(/\r?\n/)
	if (lines.at(-1) === '') lines.pop()
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]
		for (const gate of LIST.gates) {
			if (gate.kind !== 'regex') continue
			if (regexMatches(gate, line)) hits.push({ id: gate.id, path: rel, line: i + 1, text: line })
		}
	}
	return hits
}

function applyWaivers(hits, waivers = LIST.waivers) {
	const used = new Set()
	const kept = []
	const errors = []
	for (const hit of hits) {
		const idx = waivers.findIndex((waiver, i) => {
			if (used.has(i) || waiver.id !== hit.id || waiver.file !== hit.path) return false
			if (waiver.lineSha256) return waiver.lineSha256 === sourceLineDigest(hit.text)
			return typeof waiver.snippet === 'string' && waiver.snippet.length > 0 && hit.text.includes(waiver.snippet)
		})
		if (idx >= 0) used.add(idx)
		else kept.push(hit)
	}
	for (let i = 0; i < waivers.length; i += 1) if (!used.has(i)) errors.push({ id: waivers[i].id || 'invalid-waiver', path: waivers[i].file || '<waiver>', line: 0, text: waivers[i].reason?.trim() ? 'stale waiver did not match any exact hit' : 'waiver without reason' })
	return { hits: kept, errors }
}

function scanTree(root) {
	const { files, testImportFindings } = discoverInputs(root, LIST)
	const hits = [...testImportFindings]
	for (const file of files) {
		if (PATH_GATE && isTestPath(file.rel)) hits.push({ id: PATH_GATE.id, path: file.rel, line: 0, text: 'test-only source path is in the compiler input graph' })
		const text = fs.readFileSync(file.abs, 'utf8')
		hits.push(...markerFindings(text, file.rel), ...lineHits(text, file.rel))
	}
	const waived = applyWaivers(hits)
	return { files, hits: waived.hits, waiverErrors: waived.errors }
}

function multisetDifference(candidate, baseline) {
	const keyOf = (hit) => `${hit.id}\0${hit.path}\0${hit.text}`
	const counts = new Map()
	for (const hit of baseline) counts.set(keyOf(hit), (counts.get(keyOf(hit)) || 0) + 1)
	const extra = []
	for (const hit of candidate) {
		const key = keyOf(hit)
		const remaining = counts.get(key) || 0
		if (remaining > 0) counts.set(key, remaining - 1)
		else extra.push(hit)
	}
	return extra
}

function detectorControls() {
	const failures = []
	let count = 0
	for (const gate of LIST.gates) {
		count += 2
		if (gate.kind === 'markers') {
			const positive = markerFindings(gate.controls.positive, 'src/probe.ts').length > 0
			const negative = markerFindings(gate.controls.negative, 'src/normal.ts').length === 0
			if (!positive) failures.push(`${gate.id} positive control was missed`)
			if (!negative) failures.push(`${gate.id} negative control was misclassified`)
		} else if (gate.kind === 'path') {
			if (!isTestPath(gate.controls.positive)) failures.push(`${gate.id} positive control was missed`)
			if (isTestPath(gate.controls.negative)) failures.push(`${gate.id} negative control was misclassified`)
		} else {
			if (!regexMatches(gate, gate.controls.positive)) failures.push(`${gate.id} positive control was missed`)
			if (regexMatches(gate, gate.controls.negative)) failures.push(`${gate.id} negative control was misclassified`)
		}
	}
	const duplicate = { id: 'qa-env-switch', path: 'src/a.ts', line: 1, text: 'WRITE_TEST' }
	if (multisetDifference([duplicate, duplicate], [duplicate]).length !== 1) failures.push('baseline multiset duplicate control failed')
	count += 1
	const stale = applyWaivers([], [{ id: 'qa-env-switch', file: 'src/a.ts', snippet: 'absent', reason: 'control' }])
	if (stale.errors.length !== 1) failures.push('stale waiver control failed')
	count += 1
	if (validWaiver({ id: 'qa-env-switch', file: 'src/a.ts', reason: 'exact line', lineSha256: sourceLineDigest('WRITE_TEST'), snippet: 'weak' }) !== true) failures.push('lineSha256 waiver precedence control failed')
	if (validWaiver({ id: 'qa-env-switch', file: 'src/a.ts', reason: 'weak snippet', snippet: 'short' }) !== false) failures.push('minimum snippet length control failed')
	const priority = applyWaivers([{ id: 'qa-env-switch', path: 'src/a.ts', line: 1, text: 'WRITE_TEST is present' }], [{ id: 'qa-env-switch', file: 'src/a.ts', reason: 'hash must win', lineSha256: sourceLineDigest('different line'), snippet: 'WRITE_TEST is present' }])
	if (priority.hits.length !== 1 || priority.errors.length !== 1) failures.push('lineSha256 must take precedence over snippet control failed')
	count += 3
	const markerCases = [
		['nested-span', '// @qa-begin\n// @qa-begin\n// @qa-end\n'],
		['isolated-end', '// @qa-end\n'],
		['unclosed-span', '// @qa-begin\nnormal source\n'],
		['malformed-marker', '/* @qa-probe */\n'],
		['stand-in-marker', '// @send-stand-in\n'],
		['uppercase-marker', '// @QA-BEGIN\nprobe\n// @QA-END\n']
	]
	for (const [name, sample] of markerCases) {
		if (markerFindings(sample, 'src/probe.ts').length === 0) failures.push(`${name} marker control failed`)
		count += 1
	}
	for (const [id, sample] of [['test-hook', 'TestHookProbe'], ['test-only', 'TESTONLY_ROUTE'], ['inject-fault', 'INJECTFAULT_ONCE']]) {
		const gate = LIST.gates.find((item) => item.id === id)
		if (!regexMatches(gate, sample)) failures.push(`${id} case-insensitive control failed`)
		count += 1
	}
	return { failures, count }
}

function printMetadata(mode, fileCount, controls) {
	const checkerBytes = fs.readFileSync(__filename)
	report(`listVersion=${LIST.listVersion}`)
	report(`qaIdentifierListSha256=${digest(LIST_RAW)}`)
	report(`frozenSourceCheckerSha256=${digest(checkerBytes)}`)
	report(`sourceInputsSha256=${digest(fs.readFileSync(path.join(GATE_DIR, 'source-inputs.cjs')))}`)
	report(`scanMode=${mode}`)
	report(`scannedFiles=${fileCount}`)
	report(`negativeControls=${controls.failures.length ? 'FAIL' : 'PASS'} count=${controls.count}`)
	for (const item of LIST.excludedPaths) report(`excludedPath=${item.path} | ${item.reason}`)
}

function emitFindings(rows, label = '') {
	for (const row of rows) report(`${label}${row.id}\t${row.path}:${row.line}\t${row.text.trim().slice(0, 80)}`)
}

function parseArgs() {
	const args = { selftest: false, root: '', baseline: '', work: '' }
	const positional = []
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]
		if (arg === '--selftest') { if (args.selftest) throw new InputError('duplicate --selftest'); args.selftest = true }
		else if (arg === '--baseline' || arg === '--work') {
			if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new InputError(`${arg} requires a path`)
			if (arg === '--baseline') { if (args.baseline) throw new InputError('duplicate --baseline'); args.baseline = path.resolve(argv[++i]) }
			else { if (args.work) throw new InputError('duplicate --work'); args.work = path.resolve(argv[++i]) }
		} else if (arg.startsWith('-')) throw new InputError(`unknown option: ${arg}`)
		else positional.push(arg)
	}
	if (args.selftest) {
		if (positional.length || args.baseline) throw new InputError('--selftest cannot be combined with a source tree or --baseline')
		if (!args.work) args.work = os.tmpdir()
		return args
	}
	if (args.work) throw new InputError('--work is only valid with --selftest')
	if (positional.length !== 1) throw new InputError('usage: frozen-source-check.cjs <source-tree> [--baseline <baseline-tree>] | --selftest [--work <dir>]')
	args.root = path.resolve(positional[0])
	return args
}

function selftest(work) {
	fs.mkdirSync(work, { recursive: true })
	const root = fs.mkdtempSync(path.join(work, 'x402sdk-api-gate-'))
	try {
		const controls = detectorControls()
		printMetadata('selftest', 0, controls)
		for (const failure of controls.failures) report(`SELFTEST FAIL ${failure}`)
		for (const gate of LIST.gates) report(`SELFTEST ${gate.id}: ${controls.failures.some((failure) => failure.startsWith(`${gate.id} `)) ? 'FAIL' : 'positive and negative controls PASS'}`)
		const tree = path.join(root, 'tree')
		fs.mkdirSync(path.join(tree, 'src'), { recursive: true })
		fs.writeFileSync(path.join(tree, 'package.json'), JSON.stringify({ scripts: LIST.buildInputRules.packageScripts }))
		fs.writeFileSync(path.join(tree, 'tsconfig.json'), JSON.stringify({ include: LIST.buildInputRules.include, exclude: LIST.buildInputRules.exclude, compilerOptions: { allowJs: LIST.buildInputRules.allowJs, rootDir: LIST.buildInputRules.rootDir, moduleResolution: LIST.buildInputRules.moduleResolution } }))
		const entrySource = [
			"export const TAG = 'ok'",
			"import './relative-one.mjs'",
			"const q = require('./relative-two.cjs')",
			"import express from 'express'",
			"import{a}from'./no-space.mjs'",
			"const loaded = import(`./template.mjs`)",
			`const text = "import('./not-real.mjs')" // require('./not-real.cjs')`
		].join('\n')
		fs.writeFileSync(path.join(tree, 'src', 'entry.ts'), entrySource)
		fs.writeFileSync(path.join(tree, 'src', 'helper.mjs'), 'export const normalValue = 1\n')
		fs.writeFileSync(path.join(tree, 'src', 'relative-one.mjs'), 'export const graphProbe = 1\n')
		fs.writeFileSync(path.join(tree, 'src', 'relative-two.cjs'), 'module.exports = 1\n')
		fs.writeFileSync(path.join(tree, 'src', 'no-space.mjs'), 'export const a = 1\n')
		fs.writeFileSync(path.join(tree, 'src', 'template.mjs'), 'export const b = 1\n')
		let fixtureFindings = []
		try { fixtureFindings = scanTree(tree).hits } catch (error) { controls.failures.push(`clean compiler-input fixture failed: ${error.message}`) }
		const fixtureFiles = discoverInputs(tree, LIST).files.map((file) => file.rel)
		const requiredClosure = ['src/relative-one.mjs', 'src/relative-two.cjs', 'src/no-space.mjs', 'src/template.mjs']
		const jsClosure = requiredClosure.every((rel) => fixtureFiles.includes(rel))
		if (fixtureFindings.length) controls.failures.push('clean compiler-input fixture misclassified its negative import strings/comments')
		if (!jsClosure) controls.failures.push(`compiler-input fixture missed import closure: ${requiredClosure.filter((rel) => !fixtureFiles.includes(rel)).join(', ')}`)
		const swallowed = importReferences("export const TAG = 'ok'\nimport './qaLeak.mjs'\nconst q = require('./qaLeak2.cjs')\nimport express from 'express'")
		if (!swallowed.some((ref) => ref.specifier === './qaLeak.mjs') || !swallowed.some((ref) => ref.specifier === './qaLeak2.cjs') || !swallowed.some((ref) => ref.specifier === 'express')) controls.failures.push('PoC1 import/require statement-boundary control failed')
		if (!importReferences("import{a}from'./no-space.mjs'").some((ref) => ref.specifier === './no-space.mjs')) controls.failures.push('no-whitespace from import control failed')
		if (!importReferences('import(`./template.mjs`)').some((ref) => ref.specifier === './template.mjs')) controls.failures.push('template-literal dynamic import control failed')
		const outsideFile = path.join(tree, 'outside.cjs')
		fs.writeFileSync(outsideFile, 'module.exports = 1\n')
		fs.appendFileSync(path.join(tree, 'src', 'entry.ts'), "\nrequire('../outside.cjs')\n")
		let escapeRejected = false
		try { discoverInputs(tree, LIST) } catch (error) { escapeRejected = error instanceof InputError && /escapes src/.test(error.message) }
		if (!escapeRejected) controls.failures.push('out-of-src relative require control failed')
		fs.writeFileSync(path.join(tree, 'src', 'entry.ts'), "import './relative-one.mjs'\n")
		const originalConfig = JSON.parse(fs.readFileSync(path.join(tree, 'tsconfig.json'), 'utf8'))
		let configKeysOk = true
		for (const key of ['files', 'extends', 'references']) {
			const altered = { ...originalConfig, [key]: key === 'files' ? ['src/qaLeak.mjs'] : key === 'extends' ? './base.json' : [] }
			fs.writeFileSync(path.join(tree, 'tsconfig.json'), JSON.stringify(altered))
			let rejected = false
			try { discoverInputs(tree, LIST) } catch (error) { rejected = error instanceof InputError && error.message.includes(`tsconfig.${key}`) }
			if (!rejected) { controls.failures.push(`tsconfig.${key} contract control failed`); configKeysOk = false }
		}
		fs.writeFileSync(path.join(tree, 'tsconfig.json'), JSON.stringify(originalConfig))
		const empty = path.join(root, 'empty')
		fs.mkdirSync(empty)
		let emptyRejected = false
		try { discoverInputs(empty, LIST) } catch (error) { emptyRejected = error instanceof InputError }
		if (!emptyRejected) controls.failures.push('empty source tree control failed')
		const drifted = JSON.parse(fs.readFileSync(path.join(tree, 'tsconfig.json'), 'utf8'))
		drifted.compilerOptions.allowJs = false
		fs.writeFileSync(path.join(tree, 'tsconfig.json'), JSON.stringify(drifted))
		let driftRejected = false
		try { discoverInputs(tree, LIST) } catch (error) { driftRejected = error instanceof InputError }
		if (!driftRejected) controls.failures.push('build-contract drift control failed')
		report(`SELFTEST import-references-PoC1/no-space/template: ${jsClosure ? 'PASS' : 'FAIL'}`)
		report(`SELFTEST out-of-src-require: ${escapeRejected ? 'PASS' : 'FAIL'}`)
		report(`SELFTEST tsconfig-files-extends-references: ${configKeysOk ? 'PASS' : 'FAIL'}`)
		report(`SELFTEST empty-source-tree: ${emptyRejected ? 'PASS' : 'FAIL'}`)
		report(`SELFTEST build-contract-drift: ${driftRejected ? 'PASS' : 'FAIL'}`)
		report(`SELFTEST baseline-multiset: ${controls.failures.includes('baseline multiset duplicate control failed') ? 'FAIL' : 'PASS'}`)
		report(`SELFTEST waiver-expiry: ${controls.failures.includes('stale waiver control failed') ? 'FAIL' : 'PASS'}`)
		for (const failure of controls.failures) report(`SELFTEST FAIL ${failure}`)
		report(`SELFTEST result=${controls.failures.length ? 'FAIL' : 'PASS'} cases=${controls.count + 11}`)
		return controls.failures.length ? 3 : 0
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
}

async function main() {
	const args = parseArgs()
	if (args.selftest) return selftest(args.work)
	const controls = detectorControls()
	if (controls.failures.length) {
		printMetadata(args.baseline ? 'baseline' : 'absolute', 0, controls)
		for (const failure of controls.failures) report(`controlFailure=${failure}`)
		report('RESULT: FAIL negative-controls')
		return 3
	}
	let candidate
	try { candidate = scanTree(args.root) } catch (error) { if (error instanceof InputError) throw error; throw error }
	let baseline
	if (args.baseline) baseline = scanTree(args.baseline)
	const outputHits = args.baseline ? multisetDifference(candidate.hits, baseline.hits) : candidate.hits
	const rows = [...outputHits, ...candidate.waiverErrors]
	printMetadata(args.baseline ? 'baseline' : 'absolute', candidate.files.length, controls)
	emitFindings(outputHits)
	for (const error of candidate.waiverErrors) report(`waiverError=${error.id}\t${error.path}:${error.line}\t${error.text}`)
	if (rows.length) { report(`RESULT: FAIL hits=${rows.length}`); return 1 }
	report('RESULT: PASS')
	return 0
}

main().then((code) => process.exit(code)).catch((error) => {
	const code = error instanceof InputError ? 2 : 4
	process.stderr.write(`frozen-source-check: ${error.message}\n`)
	report(`RESULT: FAIL ${code === 2 ? 'input' : 'internal-error'}`)
	process.exit(code)
})
