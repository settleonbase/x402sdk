#!/usr/bin/env node
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { InputError, discoverInputs } = require('./source-inputs.cjs')

const LIST_PATH = path.join(__dirname, 'qa-identifier-list.json')
const argv = process.argv.slice(2)
const out = (s) => process.stdout.write(`${s}\n`)
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')
let LIST
let LIST_RAW
try {
	LIST_RAW = fs.readFileSync(LIST_PATH)
	LIST = JSON.parse(LIST_RAW.toString('utf8'))
	if (!LIST.domainRules || !Array.isArray(LIST.domainRules.hostPatterns) || !LIST.domainRules.hostPatterns.length) throw new Error('domainRules.hostPatterns must be a non-empty array')
	for (const rule of LIST.domainRules.hostPatterns) new RegExp(rule.regex, rule.flags || '')
} catch (error) {
	process.stderr.write(`domain-check: invalid domain rules: ${error.message}\n`)
	process.exit(4)
}

function splitCodeComment(line, state) {
	let code = ''
	let comment = ''
	let quote = ''
	let escaped = false
	for (let i = 0; i < line.length; i += 1) {
		const ch = line[i]
		const next = line[i + 1]
		if (state.blockComment) {
			comment += ch
			if (ch === '*' && next === '/') { comment += next; i += 1; state.blockComment = false }
			continue
		}
		if (quote) {
			code += ch
			if (escaped) escaped = false
			else if (ch === '\\') escaped = true
			else if (ch === quote) quote = ''
			continue
		}
		if ((ch === '/' && next === '/') ) { comment += line.slice(i); break }
		if (ch === '/' && next === '*') { comment += '/*'; i += 1; state.blockComment = true; continue }
		if (ch === '"' || ch === "'" || ch === '`') quote = ch
		code += ch
	}
	return { code, comment }
}

function scanText(text, rel) {
	const hits = []
	const lines = text.split(/\r?\n/)
	if (lines.at(-1) === '') lines.pop()
	const state = { blockComment: false }
	for (let i = 0; i < lines.length; i += 1) {
		const { code, comment } = splitCodeComment(lines[i], state)
		const excludedSpans = []
		for (const match of lines[i].matchAll(/\/var\/www\/([A-Za-z0-9-]+\.beamio\.app)\//gi)) excludedSpans.push([match.index + '/var/www/'.length, match.index + '/var/www/'.length + match[1].length])
		for (const match of lines[i].matchAll(/\bcom\.(beamio\.app)\b/gi)) excludedSpans.push([match.index + 'com.'.length, match.index + 'com.'.length + match[1].length])
		for (const rule of LIST.domainRules.hostPatterns) {
			for (const part of [{ kind: 'domain-code', value: code }, { kind: 'domain-comment', value: comment }]) {
				const re = new RegExp(rule.regex, rule.flags || 'gi')
				for (const match of part.value.matchAll(re)) {
					const start = match.index
					if (excludedSpans.some(([from, to]) => start < to && start + match[0].length > from)) continue
					hits.push({ id: part.kind, path: rel, line: i + 1, text: lines[i] })
				}
			}
		}
	}
	return hits
}

function scanTree(root) {
	const { files } = discoverInputs(root, LIST)
	const hits = []
	for (const file of files) hits.push(...scanText(fs.readFileSync(file.abs, 'utf8'), file.rel))
	return { files, hits }
}

function multisetDifference(candidate, baseline) {
	const key = (hit) => `${hit.id}\0${hit.path}\0${hit.text}`
	const counts = new Map()
	for (const hit of baseline) counts.set(key(hit), (counts.get(key(hit)) || 0) + 1)
	const extra = []
	for (const hit of candidate) {
		const k = key(hit)
		const count = counts.get(k) || 0
		if (count) counts.set(k, count - 1)
		else extra.push(hit)
	}
	return extra
}

function controls() {
	const rules = LIST.domainRules
	const cases = [
		['domain-code', rules.controls.codePositive, true],
		['domain-comment', rules.controls.commentPositive, true],
		['bare-domain', rules.controls.barePositive, true],
		['excluded-path-and-app-id', rules.controls.negative, false]
	]
	const failures = []
	for (const [name, sample, expected] of cases) {
		const got = scanText(sample, 'src/control.ts').length > 0
		if (got !== expected) failures.push(`${name} expected ${expected ? 'hit' : 'no hit'}`)
	}
	return { cases: cases.length, failures }
}

function parseArgs() {
	const parsed = { root: '', baseline: '', selftest: false, work: '' }
	const positional = []
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]
		if (arg === '--selftest') { if (parsed.selftest) throw new InputError('duplicate --selftest'); parsed.selftest = true }
		else if (arg === '--baseline' || arg === '--work') {
			if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new InputError(`${arg} requires a path`)
			if (arg === '--baseline') { if (parsed.baseline) throw new InputError('duplicate --baseline'); parsed.baseline = path.resolve(argv[++i]) }
			else { if (parsed.work) throw new InputError('duplicate --work'); parsed.work = path.resolve(argv[++i]) }
		} else if (arg.startsWith('-')) throw new InputError(`unknown option: ${arg}`)
		else positional.push(arg)
	}
	if (parsed.selftest) {
		if (positional.length || parsed.baseline) throw new InputError('--selftest cannot be combined with a source tree or --baseline')
		parsed.work ||= os.tmpdir()
	} else {
		if (parsed.work) throw new InputError('--work is only valid with --selftest')
		if (positional.length !== 1) throw new InputError('usage: domain-check.cjs <source-tree> [--baseline <baseline-tree>] | --selftest [--work <dir>]')
		parsed.root = path.resolve(positional[0])
	}
	return parsed
}

function metadata(mode, count, controlResult) {
	out(`listVersion=${LIST.listVersion}`)
	out(`qaIdentifierListSha256=${sha(LIST_RAW)}`)
	out(`domainCheckerSha256=${sha(fs.readFileSync(__filename))}`)
	out(`scanMode=${mode}`)
	out(`scannedFiles=${count}`)
	out(`negativeControls=${controlResult.failures.length ? 'FAIL' : 'PASS'} count=${controlResult.cases}`)
	for (const excluded of LIST.domainRules.excludedPaths) out(`domainExcluded=${excluded.path} | ${excluded.reason}`)
}

function selftest(work) {
	fs.mkdirSync(work, { recursive: true })
	const temp = fs.mkdtempSync(path.join(work, 'x402sdk-domain-gate-'))
	try {
		const result = controls()
		metadata('selftest', 0, result)
		for (const failure of result.failures) out(`controlFailure=${failure}`)
		out(`RESULT: ${result.failures.length ? 'FAIL selftest' : 'PASS'}`)
		return result.failures.length ? 3 : 0
	} finally { fs.rmSync(temp, { recursive: true, force: true }) }
}

async function main() {
	const args = parseArgs()
	if (args.selftest) return selftest(args.work)
	const controlResult = controls()
	if (controlResult.failures.length) {
		metadata(args.baseline ? 'baseline' : 'absolute', 0, controlResult)
		for (const failure of controlResult.failures) out(`controlFailure=${failure}`)
		out('RESULT: FAIL negative-controls')
		return 3
	}
	const candidate = scanTree(args.root)
	const output = args.baseline ? multisetDifference(candidate.hits, scanTree(args.baseline).hits) : candidate.hits
	metadata(args.baseline ? 'baseline' : 'absolute', candidate.files.length, controlResult)
	for (const hit of output) out(`${hit.id}\t${hit.path}:${hit.line}\t${hit.text.trim().slice(0, 80)}`)
	if (output.length) { out(`RESULT: FAIL hits=${output.length}`); return 1 }
	out('RESULT: PASS')
	return 0
}

main().then((code) => process.exit(code)).catch((error) => {
	const code = error instanceof InputError ? 2 : 4
	process.stderr.write(`domain-check: ${error.message}\n`)
	out(`RESULT: FAIL ${code === 2 ? 'input' : 'internal-error'}`)
	process.exit(code)
})
