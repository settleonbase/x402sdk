'use strict'

const fs = require('node:fs')
const path = require('node:path')

const DEFAULT_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']

class InputError extends Error {}

function globRegex(glob) {
	let out = '^'
	for (let i = 0; i < glob.length; i += 1) {
		if (glob.startsWith('**/', i)) { out += '(?:.*/)?'; i += 2 }
		else if (glob.startsWith('**', i)) { out += '.*'; i += 1 }
		else if (glob[i] === '*') out += '[^/]*'
		else if (glob[i] === '?') out += '[^/]'
		else out += glob[i].replace(/[|\\{}()[\]^$+?.]/g, '\\$&')
	}
	return new RegExp(`${out}$`)
}

function under(root, abs) {
	const rel = path.relative(root, abs)
	return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
}

function walkSource(root) {
	const srcRoot = path.join(root, 'src')
	if (!fs.existsSync(srcRoot) || !fs.statSync(srcRoot).isDirectory()) throw new InputError('source root must contain src/')
	const files = []
	const visit = (dir, rel = 'src') => {
		for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const childRel = `${rel}/${ent.name}`
			const abs = path.join(dir, ent.name)
			if (ent.isSymbolicLink()) throw new InputError(`symbolic link in source tree is not accepted: ${childRel}`)
			if (ent.isDirectory()) {
				if (ent.name !== 'node_modules') visit(abs, childRel)
			} else if (ent.isFile()) files.push({ abs, rel: childRel })
		}
	}
	visit(srcRoot)
	return files
}

function sourceCandidates(srcRoot, stem, extensions) {
	const rows = []
	const exts = [...extensions].sort((a, b) => b.length - a.length)
	const ext = path.extname(stem)
	const mapped = ext && exts.includes(ext) ? [stem] : []
	const extMappings = { '.js': ['.ts', '.tsx', '.d.ts'], '.jsx': ['.tsx', '.ts'], '.mjs': ['.mts', '.ts'], '.cjs': ['.cts', '.ts'] }
	if (ext && extMappings[ext]) for (const targetExt of extMappings[ext]) mapped.push(`${stem.slice(0, -ext.length)}${targetExt}`)
	if (!ext) for (const targetExt of exts) mapped.push(`${stem}${targetExt}`)
	for (const targetExt of exts) mapped.push(path.join(stem, `index${targetExt}`))
	for (const candidate of [...new Set(mapped)]) {
		const abs = path.resolve(srcRoot, candidate)
		if (!under(srcRoot, abs) || !fs.existsSync(abs)) continue
		const stat = fs.lstatSync(abs)
		if (stat.isSymbolicLink()) throw new InputError(`symbolic link in source tree is not accepted: ${path.relative(path.dirname(srcRoot), abs)}`)
		if (stat.isFile()) rows.push({ abs, rel: path.relative(path.dirname(srcRoot), abs).split(path.sep).join('/') })
	}
	return rows
}

const IMPORT_RE = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s*)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g

function discoverInputs(root, list) {
	const packagePath = path.join(root, 'package.json')
	const tsconfigPath = path.join(root, 'tsconfig.json')
	if (!fs.existsSync(packagePath) || !fs.existsSync(tsconfigPath)) throw new InputError('source tree must contain package.json and tsconfig.json')
	let pkg
	let tsconfig
	try {
		pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'))
		tsconfig = JSON.parse(fs.readFileSync(tsconfigPath, 'utf8'))
	} catch (error) { throw new InputError(`invalid package.json or tsconfig.json: ${error.message}`) }
	const expected = list.buildInputRules
	const sorted = (rows) => [...rows].sort()
	const drift = []
	if (JSON.stringify(sorted(tsconfig.include || [])) !== JSON.stringify(sorted(expected.include))) drift.push('tsconfig include differs from the registered build inputs')
	if (JSON.stringify(sorted(tsconfig.exclude || [])) !== JSON.stringify(sorted(expected.exclude))) drift.push('tsconfig exclude differs from the registered build inputs')
	if (Boolean(tsconfig.compilerOptions?.allowJs) !== Boolean(expected.allowJs)) drift.push('tsconfig allowJs differs from the registered build inputs')
	if ((tsconfig.compilerOptions?.rootDir || '') !== expected.rootDir) drift.push('tsconfig rootDir differs from the registered build inputs')
	if (String(tsconfig.compilerOptions?.moduleResolution || '').toLowerCase() !== String(expected.moduleResolution || '').toLowerCase()) drift.push('tsconfig moduleResolution differs from the registered build inputs')
	for (const [name, value] of Object.entries(expected.packageScripts)) if (pkg.scripts?.[name] !== value) drift.push(`package.json scripts.${name} differs from the registered build contract`)
	if (drift.length) throw new InputError(`build contract drift: ${drift.join('; ')}`)

	const all = walkSource(root)
	const include = expected.include.map(globRegex)
	const exclude = expected.exclude.map(globRegex)
	const excludedPaths = (list.excludedPaths || []).map((entry) => entry.path.replace(/\\/g, '/'))
	const excluded = (rel) => excludedPaths.some((prefix) => rel === prefix.replace(/\/$/, '') || rel.startsWith(prefix))
	const selected = new Map()
	for (const file of all) if (!excluded(file.rel) && include.some((re) => re.test(file.rel)) && !exclude.some((re) => re.test(file.rel))) selected.set(file.rel, file)
	const queue = [...selected.values()]
	const refs = []
	const pathGate = list.gates.find((gate) => gate.kind === 'path')
	const pathRe = pathGate ? new RegExp(pathGate.pattern, pathGate.flags || '') : null
	const isTestPath = (value) => Boolean(pathRe && pathRe.test(value.replace(/\\/g, '/')))
	while (queue.length) {
		const file = queue.shift()
		const text = fs.readFileSync(file.abs, 'utf8')
		IMPORT_RE.lastIndex = 0
		for (const match of text.matchAll(IMPORT_RE)) {
			const specifier = match[1] || match[2] || match[3]
			if (!specifier || !specifier.startsWith('.')) continue
			const line = text.slice(0, match.index).split(/\r?\n/).length
			if (isTestPath(specifier)) refs.push({ id: pathGate?.id || 'test-source-path', path: file.rel, line, text: `relative import of ${specifier}` })
			const stem = path.resolve(path.dirname(file.abs), specifier)
			if (!under(path.join(root, 'src'), stem) && !under(path.join(root, 'src'), `${stem}.ts`)) continue
			const srcRoot = path.join(root, 'src')
			const relStem = path.relative(srcRoot, stem)
			for (const candidate of sourceCandidates(srcRoot, relStem, expected.compilerExtensions || DEFAULT_EXTENSIONS)) {
				if (!excluded(candidate.rel) && !selected.has(candidate.rel)) { selected.set(candidate.rel, candidate); queue.push(candidate) }
				else if (excluded(candidate.rel) && !selected.has(candidate.rel)) { selected.set(candidate.rel, candidate); queue.push(candidate) }
			}
		}
	}
	if (selected.size === 0) throw new InputError('the registered production compiler input set is empty')
	return { files: [...selected.values()].sort((a, b) => a.rel.localeCompare(b.rel)), testImportFindings: refs }
}

module.exports = { InputError, discoverInputs, walkSource }
