/**
 * Start arguments of the stand-alone resident entry (packaging/cl-payout-v2/resident-entry.mjs): --follow-max-blocks and
 * --catchup-max-blocks, in the two spellings, 3 and 7 by default with a total of at most 10, and every refusal with exit code 2
 * before the reporter starts. L1 and L2 check that the entry and the reporter keep the same rule.
 * The entry runs as a child process against a copy whose reporter is a stub that writes the options it was started with.
 * No network, no state file, no signer.
 */
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { createBlockLines, resolveLineLimits } from './clBlockLines.js'
import type { ClLightState } from './clLightState.js'
import * as reporter from './validatorClRewardPayoutReporter.js'

const ENTRY_SRC = path.resolve(process.cwd(), 'packaging/cl-payout-v2/resident-entry.mjs')

type Run = { status: number | null; stderr: string; started: { followMaxBlocks: number; catchupMaxBlocks: number } | null }

function setup(): { dir: string; marker: string; run: (args: string[]) => Run } {
	const dir = mkdtempSync(path.join(os.tmpdir(), 'cl-resident-limits-'))
	const pkg = path.join(dir, 'pkg')
	mkdirSync(path.join(pkg, 'dist', 'endpoint'), { recursive: true })
	copyFileSync(ENTRY_SRC, path.join(pkg, 'resident-entry.mjs'))
	writeFileSync(
		path.join(pkg, 'dist', 'endpoint', 'validatorClRewardPayoutReporter.js'),
		[
			"const fs = require('node:fs')",
			'exports.startValidatorClRewardPayoutReporter = (opts) => { fs.writeFileSync(process.env.STUB_MARKER, JSON.stringify(opts)) }',
			'exports.stopValidatorClRewardPayoutReporter = async () => {}',
			'',
		].join('\n')
	)
	const preload = path.join(dir, 'preload.cjs')
	writeFileSync(preload, 'globalThis.__conetWebSocketBan = true\n')
	const marker = path.join(dir, 'started.json')
	let n = 0
	const run = (args: string[]): Run => {
		n += 1
		const m = path.join(dir, `started-${n}.json`)
		const r = spawnSync(process.execPath, ['-r', preload, path.join(pkg, 'resident-entry.mjs'), ...args], {
			encoding: 'utf8',
			timeout: 20_000,
			env: {
				PATH: process.env.PATH ?? '',
				CONET_VALIDATOR_DEPOSIT_RPC_URL: 'http://127.0.0.1:9',
				STUB_MARKER: m,
				RESIDENT_RUN_MS: '',
			},
		})
		const started = existsSync(m) ? (JSON.parse(readFileSync(m, 'utf8')) as Run['started']) : null
		return { status: r.status, stderr: r.stderr, started }
	}
	void marker
	return { dir, marker, run }
}

test('R1 no limit arguments: the reporter starts with follow 3 and catch-up 7', () => {
	const { run } = setup()
	const r = run([])
	assert.equal(r.status, 0, r.stderr)
	assert.deepEqual(r.started, { followMaxBlocks: 3, catchupMaxBlocks: 7 })
})

test('R2 given values in the separate spelling: --flag N', () => {
	const { run } = setup()
	const r = run(['--follow-max-blocks', '4', '--catchup-max-blocks', '6'])
	assert.equal(r.status, 0, r.stderr)
	assert.deepEqual(r.started, { followMaxBlocks: 4, catchupMaxBlocks: 6 })
})

test('R3 given values in the joined spelling: --flag=N', () => {
	const { run } = setup()
	const r = run(['--follow-max-blocks=2', '--catchup-max-blocks=8'])
	assert.equal(r.status, 0, r.stderr)
	assert.deepEqual(r.started, { followMaxBlocks: 2, catchupMaxBlocks: 8 })
})

test('R4 one value alone: the other takes its default', () => {
	const { run } = setup()
	const cases: [string[], number, number][] = [
		[['--catchup-max-blocks=6'], 3, 6],
		[['--catchup-max-blocks', '1'], 3, 1],
		[['--follow-max-blocks', '2'], 2, 7],
		[['--follow-max-blocks=1'], 1, 7],
	]
	for (const [args, followMaxBlocks, catchupMaxBlocks] of cases) {
		const r = run(args)
		assert.equal(r.status, 0, r.stderr)
		assert.deepEqual(r.started, { followMaxBlocks, catchupMaxBlocks }, args.join(' '))
	}
})

test('R5 refusals exit with code 2 before the reporter starts: unknown, repeated (both spellings), missing value, invalid value, out of range', () => {
	const { run } = setup()
	const refusals: string[][] = [
		['--unknown', '1'],
		['--follow-max-blocks', '4'],
		['--catchup-max-blocks=9'],
		['--follow-max-blocks=8'],
		['--catchup-max-blocks=8'],
		['--follow-max-blocks', '5', '--catchup-max-blocks', '6'],
		['--catchup-max-blocks=10', '--follow-max-blocks=1'],
		['--follow-max-blocks', '3', '--follow-max-blocks=3'],
		['--catchup-max-blocks=7', '--catchup-max-blocks', '7'],
		['--follow-max-blocks'],
		['--follow-max-blocks', '--catchup-max-blocks', '6'],
		['--follow-max-blocks='],
		['--follow-max-blocks', '0'],
		['--follow-max-blocks', '-1'],
		['--follow-max-blocks', '1.5'],
		['--follow-max-blocks', '01'],
		['--follow-max-blocks', 'abc'],
		['--catchup-max-blocks', '33'],
		['--catchup-max-blocks=99999999999999999999'],
	]
	for (const args of refusals) {
		const r = run(args)
		assert.equal(r.status, 2, `${args.join(' ')} must exit 2, got ${r.status}`)
		assert.match(r.stderr, /FATAL/, args.join(' '))
		assert.equal(r.started, null, `${args.join(' ')}: the reporter must not start`)
	}
})

/** The real createBlockLines with every block read left pending: what each line holds once nothing more is taken. Blocks below A are the catch-up line's. */
async function heldBlocks(limits: { followMaxBlocks: number; catchupMaxBlocks: number }): Promise<{ follow: number; catchup: number }> {
	const A = 1300
	const held = { follow: 0, catchup: 0 }
	const initial: ClLightState = { version: 3, catchupPointer: 1000, followPaidRanges: [], inFlight: [], updatedAt: '2027-01-01T00:00:00.000Z' }
	const turn = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve))
	const lines = createBlockLines<Record<string, never>>({
		store: { load: async () => null, write: async () => {}, lastWritten: () => null },
		initial,
		maxFollowBlocks: limits.followMaxBlocks,
		maxCatchupBlocks: limits.catchupMaxBlocks,
		currentHead: async () => A,
		finalizedHead: async () => ({ block: A + 40, hash: '0x' + 'ab'.repeat(32) }),
		readBlock: (blockNumber, signal) => {
			held[blockNumber < A ? 'catchup' : 'follow'] += 1
			return new Promise((resolve) => {
				if (signal.aborted) resolve({})
				else signal.addEventListener('abort', () => resolve({}), { once: true })
			})
		},
		plan: async () => [],
		send: async () => 'accepted',
		pausedBy: () => null,
		sleep: turn,
		log: () => {},
	})
	lines.start()
	try {
		for (let i = 0; i < 2000; i += 1) await turn()
		return { ...held }
	} finally {
		await lines.stop()
	}
}

test('L1 default, 7 + 3 and 6 + 4 go from the entry into createBlockLines: each line holds its configured blocks, and the reporter hands its two values on', async () => {
	const { run } = setup()
	const cases: [string[], number, number][] = [
		[[], 3, 7],
		[['--follow-max-blocks', '3', '--catchup-max-blocks', '7'], 3, 7],
		[['--follow-max-blocks=4', '--catchup-max-blocks=6'], 4, 6],
	]
	for (const [args, follow, catchup] of cases) {
		const r = run(args)
		assert.equal(r.status, 0, r.stderr)
		assert.ok(r.started !== null, 'the reporter stub was started')
		const limits = resolveLineLimits(r.started.followMaxBlocks, r.started.catchupMaxBlocks)
		assert.deepEqual(await heldBlocks(limits), { follow, catchup }, args.join(' ') || 'no arguments')
	}
	// Source text, not a run of the reporter.
	const source = readFileSync(path.join(__dirname, 'validatorClRewardPayoutReporter.ts'), 'utf8')
	assert.ok(source.includes('const limits = resolveLineLimits(opts?.followMaxBlocks, opts?.catchupMaxBlocks)'))
	assert.ok(source.includes('\n\tclLinesLimits = limits\n'))
	assert.match(source, /createBlockLines<unknown>\(\{[\s\S]*?maxFollowBlocks: clLinesLimits\.followMaxBlocks,\s*maxCatchupBlocks: clLinesLimits\.catchupMaxBlocks,/)
})

test('L2 a total above 10 or a value of 0 is refused by both: the entry exits with code 2 and the reporter throws', () => {
	const { run } = setup()
	const cases: { args: string[]; opts: { followMaxBlocks?: number; catchupMaxBlocks?: number } }[] = [
		{ args: ['--catchup-max-blocks', '8'], opts: { catchupMaxBlocks: 8 } },
		{ args: ['--follow-max-blocks', '4'], opts: { followMaxBlocks: 4 } },
		{ args: ['--follow-max-blocks=5', '--catchup-max-blocks=6'], opts: { followMaxBlocks: 5, catchupMaxBlocks: 6 } },
		{ args: ['--follow-max-blocks', '0'], opts: { followMaxBlocks: 0 } },
		{ args: ['--catchup-max-blocks=0'], opts: { catchupMaxBlocks: 0 } },
	]
	const before = process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT
	// The payout stays off, so that a value wrongly accepted by the reporter starts nothing.
	process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT = '0'
	try {
		for (const { args, opts } of cases) {
			const r = run(args)
			assert.equal(r.status, 2, `${args.join(' ')} must exit 2, got ${r.status}`)
			assert.equal(r.started, null, `${args.join(' ')}: the reporter must not start`)
			assert.throws(() => reporter.startValidatorClRewardPayoutReporter(opts), /CL_LINES_START_OPTION/, JSON.stringify(opts))
		}
		assert.match(run(['--catchup-max-blocks', '8']).stderr, /followMaxBlocks=3 catchupMaxBlocks=8: the total must be at most 10/)
		assert.throws(() => reporter.startValidatorClRewardPayoutReporter({ catchupMaxBlocks: 8 }), /followMaxBlocks=3 catchupMaxBlocks=8: .*total at most 10/)
	} finally {
		if (before === undefined) delete process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT
		else process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT = before
	}
})
