/**
 * Start arguments of the stand-alone resident entry (packaging/cl-payout-v2/resident-entry.mjs): --follow-max-blocks and
 * --catchup-max-blocks, in the two spellings, defaults 4 and 6, and every refusal with exit code 2 before the reporter starts.
 * The entry runs as a child process against a copy whose reporter is a stub that writes the options it was started with.
 * No network, no state file, no signer.
 */
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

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

test('R1 no limit arguments: the reporter starts with follow 4 and catch-up 6', () => {
	const { run } = setup()
	const r = run([])
	assert.equal(r.status, 0, r.stderr)
	assert.deepEqual(r.started, { followMaxBlocks: 4, catchupMaxBlocks: 6 })
})

test('R2 both limits in the separate spelling: --flag N', () => {
	const { run } = setup()
	const r = run(['--follow-max-blocks', '2', '--catchup-max-blocks', '32'])
	assert.equal(r.status, 0, r.stderr)
	assert.deepEqual(r.started, { followMaxBlocks: 2, catchupMaxBlocks: 32 })
})

test('R3 both limits in the joined spelling: --flag=N', () => {
	const { run } = setup()
	const r = run(['--follow-max-blocks=1', '--catchup-max-blocks=9'])
	assert.equal(r.status, 0, r.stderr)
	assert.deepEqual(r.started, { followMaxBlocks: 1, catchupMaxBlocks: 9 })
})

test('R4 one limit alone: the other keeps its default', () => {
	const { run } = setup()
	const a = run(['--catchup-max-blocks=3'])
	assert.equal(a.status, 0, a.stderr)
	assert.deepEqual(a.started, { followMaxBlocks: 4, catchupMaxBlocks: 3 })
	const b = run(['--follow-max-blocks', '7'])
	assert.equal(b.status, 0, b.stderr)
	assert.deepEqual(b.started, { followMaxBlocks: 7, catchupMaxBlocks: 6 })
})

test('R5 refusals exit with code 2 before the reporter starts: unknown, repeated (both spellings), missing value, invalid value, out of range', () => {
	const { run } = setup()
	const refusals: string[][] = [
		['--unknown', '1'],
		['--follow-max-blocks', '2', '--follow-max-blocks=3'],
		['--catchup-max-blocks=3', '--catchup-max-blocks', '4'],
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
