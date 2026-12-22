/**
 * Stop-window judge for the `rpc-delivery:*` residues in the CL scope intent directory.
 *
 * Code basis (clScopeStop.ts, rpcServer.ts): an `rpc-delivery:<sha256 of the result>` intent is written by the generic
 * delivery path of handle() before a response is sent. It has no chain effect. It is removed only when the response finish event fires and the verified
 * predicate holds. A dropped connection, or a method other than signer_sendTransaction, leaves it behind, and every leftover counts as unfinished
 * scope work (unfinished() in clScopeStop.ts), so the scope cannot release or acquire while one exists.
 *
 * Rule (judge only, nothing is removed by judging):
 *   - The scope state must be `open`. Any other state is an anomaly.
 *   - Each intent file must be a regular file named sha256(key), with a body {generation, key} whose generation is a UUID.
 *   - An intent counts as STALE only when its key is `rpc-delivery:` plus 64 hex characters and its generation is not the current generation.
 *   - Everything else is an anomaly: a current-generation residue, any other key family, a bad name, identity or body, an unreadable entry,
 *     a state that is not open.
 *
 * Cleanup runs only with `--apply`, only when anomalies are zero, and only after a second judge pass returns the same STALE set with zero anomalies.
 * Output is counts only; key and generation values are never printed.
 */
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const HASH_NAME = /^[a-f0-9]{64}$/
const RPC_DELIVERY_KEY = /^rpc-delivery:[a-f0-9]{64}$/
const READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

export const RESIDUE_CLASSES = [
	'STALE_RPC_DELIVERY',
	'CURRENT_GENERATION_RPC_DELIVERY',
	'NON_RPC_DELIVERY_KEY',
	'BAD_NAME',
	'BAD_IDENTITY',
	'BAD_BODY',
	'UNREADABLE_ENTRY',
	'STATE_NOT_OPEN',
	'STATE_UNREADABLE',
] as const
export type ResidueClass = typeof RESIDUE_CLASSES[number]

export type JudgeResult = {
	counts: Record<ResidueClass, number>
	anomalies: number
	/** File names of STALE entries, used only by the apply pass. Never printed. */
	stale: string[]
}

function emptyCounts(): Record<ResidueClass, number> {
	return Object.fromEntries(RESIDUE_CLASSES.map((c) => [c, 0])) as Record<ResidueClass, number>
}

/** Reads the scope state with the same strictness as clScopeStop.ts read(). Returns null when unreadable. */
function readState(dir: string): { generation: string; phase: string } | null {
	try {
		const fd = openSync(join(dir, 'state.json'), READ)
		try {
			const st = fstatSync(fd)
			if (!st.isFile() || st.size === 0 || st.size > 256) return null
			const parsed = JSON.parse(readFileSync(fd, 'utf8')) as { generation?: unknown; phase?: unknown }
			if (typeof parsed.generation !== 'string' || !UUID.test(parsed.generation) || typeof parsed.phase !== 'string') return null
			return { generation: parsed.generation, phase: parsed.phase }
		} finally { closeSync(fd) }
	} catch { return null }
}

/** Classifies every entry of the intent directory. Pure read; nothing is changed. */
export function judgeResidues(scopeDir: string): JudgeResult {
	const counts = emptyCounts()
	const stale: string[] = []
	const intents = join(scopeDir, 'intents')
	const state = readState(scopeDir)
	let names: string[]
	try { names = readdirSync(intents) }
	catch { counts.UNREADABLE_ENTRY++; return { counts, anomalies: anomalyTotal(counts), stale } }
	for (const name of names) {
		if (!HASH_NAME.test(name)) { counts.BAD_NAME++; continue }
		let text: string
		try {
			const path = join(intents, name)
			const fd = openSync(path, READ)
			try {
				const st = fstatSync(fd)
				if (!st.isFile() || st.size === 0 || st.size > 1024) { counts.UNREADABLE_ENTRY++; continue }
				text = readFileSync(fd, 'utf8')
			} finally { closeSync(fd) }
		} catch { counts.UNREADABLE_ENTRY++; continue }
		let parsed: Partial<{ generation: unknown; key: unknown }>
		try { parsed = JSON.parse(text) as Partial<{ generation: unknown; key: unknown }> }
		catch { counts.BAD_BODY++; continue }
		if (!parsed || Object.keys(parsed).sort().join(',') !== 'generation,key' || typeof parsed.key !== 'string' ||
			typeof parsed.generation !== 'string' || !UUID.test(parsed.generation)) { counts.BAD_BODY++; continue }
		if (createHash('sha256').update(parsed.key).digest('hex') !== name) { counts.BAD_IDENTITY++; continue }
		if (!parsed.key.startsWith('rpc-delivery:')) { counts.NON_RPC_DELIVERY_KEY++; continue }
		if (!RPC_DELIVERY_KEY.test(parsed.key)) { counts.BAD_BODY++; continue }
		// An unreadable state is counted once, below; no entry is STALE without a readable state.
		if (state === null) continue
		if (state.generation === parsed.generation) { counts.CURRENT_GENERATION_RPC_DELIVERY++; continue }
		counts.STALE_RPC_DELIVERY++
		stale.push(name)
	}
	if (state === null) counts.STATE_UNREADABLE++
	else if (state.phase !== 'open') counts.STATE_NOT_OPEN++
	return { counts, anomalies: anomalyTotal(counts), stale }
}

function anomalyTotal(counts: Record<ResidueClass, number>): number {
	return RESIDUE_CLASSES.reduce((sum, c) => sum + (c === 'STALE_RPC_DELIVERY' ? 0 : counts[c]), 0)
}

export type ApplyResult =
	| { applied: false; reason: 'anomalies' | 'nothing_to_clear' | 'second_judge_differs'; anomalies: number; removed: 0 }
	| { applied: true; removed: number; anomalies: 0 }

/**
 * Removes STALE entries only. Runs a second judge pass first and refuses unless anomalies are zero and the STALE set is identical.
 * Each removal re-checks that the entry is still a regular file, then unlinks it by its own name, and the directory is fsynced at the end.
 */
export function applyStaleResidues(scopeDir: string, first: JudgeResult): ApplyResult {
	if (first.anomalies !== 0) return { applied: false, reason: 'anomalies', anomalies: first.anomalies, removed: 0 }
	if (first.stale.length === 0) return { applied: false, reason: 'nothing_to_clear', anomalies: 0, removed: 0 }
	const second = judgeResidues(scopeDir)
	if (second.anomalies !== 0) return { applied: false, reason: 'anomalies', anomalies: second.anomalies, removed: 0 }
	const a = [...first.stale].sort().join('\n')
	const b = [...second.stale].sort().join('\n')
	if (a !== b) return { applied: false, reason: 'second_judge_differs', anomalies: 0, removed: 0 }
	const intents = join(scopeDir, 'intents')
	let removed = 0
	for (const name of second.stale) {
		const path = join(intents, name)
		if (!lstatSync(path).isFile()) throw new Error('stale residue is no longer a regular file; stopping')
		unlinkSync(path)
		removed++
	}
	const fd = openSync(intents, READ | constants.O_DIRECTORY)
	try { fsyncSync(fd) } finally { closeSync(fd) }
	return { applied: true, removed, anomalies: 0 }
}

/** CLI: node dist/src/rpcDeliveryResidue.js <cl-scope-stop directory> [--apply]. Judge only unless --apply is given. */
function main(argv: string[]): number {
	const apply = argv.includes('--apply')
	const dir = argv.find((a) => !a.startsWith('--'))
	if (!dir) { process.stderr.write('usage: rpcDeliveryResidue.js <cl-scope-stop directory> [--apply]\n'); return 64 }
	const judged = judgeResidues(dir)
	const out: Record<string, unknown> = { mode: apply ? 'apply' : 'judge', counts: judged.counts, anomalies: judged.anomalies, stale: judged.stale.length }
	if (!apply) {
		process.stdout.write(JSON.stringify(out) + '\n')
		return judged.anomalies === 0 ? 0 : 2
	}
	const result = applyStaleResidues(dir, judged)
	process.stdout.write(JSON.stringify({ ...out, result }) + '\n')
	if (!result.applied) return result.reason === 'nothing_to_clear' ? 0 : 2
	return 0
}

if (require.main === module) {
	process.exitCode = main(process.argv.slice(2))
}
