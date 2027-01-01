/**
 * The reporter's start options for the per-line limits: 3 for follow and 7 for catch-up by default, each an integer of at
 * least 1, together at most 10. Anything else refuses the start before the writer lease, the signer fault wiring and the
 * state file are touched. The first statement of the start function does the check, so a refused start returns before any of
 * them. An accepted value is only ever given to the start function with the payout switch at 0.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import * as reporter from './validatorClRewardPayoutReporter.js'

function startBody(source: string): string {
	const head = source.indexOf('export function startValidatorClRewardPayoutReporter(')
	assert.ok(head >= 0, 'start function not found')
	const end = source.indexOf('\n}\n', head)
	return source.slice(head, end)
}

type Limits = { followMaxBlocks?: number; catchupMaxBlocks?: number }
const PAYOUT_SWITCH = 'CONET_VALIDATOR_CL_REWARD_PAYOUT'

/** Runs with the payout switch at 0, so that a value wrongly accepted starts nothing. */
function withPayoutOff(run: () => void): void {
	const before = process.env[PAYOUT_SWITCH]
	process.env[PAYOUT_SWITCH] = '0'
	try {
		run()
	} finally {
		if (before === undefined) delete process.env[PAYOUT_SWITCH]
		else process.env[PAYOUT_SWITCH] = before
	}
}

test('P1 a value below 1, not an integer, or making the total more than 10 is refused at start', () => {
	const notWhole: unknown[] = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3', '7', null]
	const bad: Limits[] = [
		...[...notWhole, 4, 7, 10].map((v) => ({ followMaxBlocks: v as number })),
		...[...notWhole, 8, 9, 10].map((v) => ({ catchupMaxBlocks: v as number })),
		{ followMaxBlocks: 5, catchupMaxBlocks: 6 },
		{ followMaxBlocks: 3, catchupMaxBlocks: 8 },
		{ followMaxBlocks: 1, catchupMaxBlocks: 10 },
		{ followMaxBlocks: 10, catchupMaxBlocks: 1 },
	]
	withPayoutOff(() => {
		for (const opts of bad) {
			const both = `followMaxBlocks=${String(opts.followMaxBlocks === undefined ? 3 : opts.followMaxBlocks)} catchupMaxBlocks=${String(opts.catchupMaxBlocks === undefined ? 7 : opts.catchupMaxBlocks)}`
			assert.throws(
				() => reporter.startValidatorClRewardPayoutReporter(opts),
				(e: Error) => e.message.startsWith(`CL_LINES_START_OPTION: ${both}:`) && e.message.endsWith('at most 10'),
				both
			)
		}
	})
})

test('P2 the check is the first statement of the start function: refusal happens before the lease, the signer wiring and the state file', () => {
	const source = readFileSync(path.join(__dirname, 'validatorClRewardPayoutReporter.ts'), 'utf8')
	const body = startBody(source)
	const first = body.split('\n').slice(1).map((l) => l.trim()).find((l) => l !== '' && !l.startsWith('//'))
	assert.equal(first, 'const limits = resolveLineLimits(opts?.followMaxBlocks, opts?.catchupMaxBlocks)')
	const check = body.indexOf('resolveLineLimits(')
	for (const later of ['if (payoutStarted) return', 'wireSignerFaultStandby()', 'residentStateWriterLease', 'resolveStateFile()', 'pinClPayRoutingAtStart()']) {
		const at = body.indexOf(later)
		assert.ok(at > check, `${later} must come after the limit check`)
	}
})

test('P3 the lines get the limits of this start, and the start log line names them', () => {
	const source = readFileSync(path.join(__dirname, 'validatorClRewardPayoutReporter.ts'), 'utf8')
	const start = source.indexOf('function startClBlockLines(): void {')
	const body = source.slice(start, source.indexOf('\n}\n', start))
	assert.match(body, /\[cl-lines\] followMaxBlocks=\$\{clLinesLimits\.followMaxBlocks\} catchupMaxBlocks=\$\{clLinesLimits\.catchupMaxBlocks\}/)
	assert.match(body, /maxFollowBlocks: clLinesLimits\.followMaxBlocks,/)
	assert.match(body, /maxCatchupBlocks: clLinesLimits\.catchupMaxBlocks,/)
	assert.ok(startBody(source).includes('\n\tclLinesLimits = limits\n'), 'the start function stores the resolved limits')
})

test('P4 real run: a refused limit leaves a new empty directory untouched; valid limits with the payout disabled are accepted and return', () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-s63-limits-'))
	const keys = ['CONET_VALIDATOR_CL_REWARD_PAYOUT', 'CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE', 'CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_PROJECTION', 'CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK'] as const
	const before = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
	try {
		process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT = '1'
		process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE = path.join(dir, 'payout-state.json')
		process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_PROJECTION = path.join(dir, 'stop.json')
		process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK = '1'
		const refused: Limits[] = [{ catchupMaxBlocks: 8 }, { followMaxBlocks: 4 }, { followMaxBlocks: 5, catchupMaxBlocks: 6 }, { followMaxBlocks: 0 }]
		// First with the payout off: a value wrongly accepted fails here, before any call that could go on into a start.
		withPayoutOff(() => {
			for (const bad of refused) assert.throws(() => reporter.startValidatorClRewardPayoutReporter(bad), /CL_LINES_START_OPTION/, JSON.stringify(bad))
		})
		for (const bad of refused) {
			assert.throws(() => reporter.startValidatorClRewardPayoutReporter(bad), /CL_LINES_START_OPTION/, JSON.stringify(bad))
			assert.deepEqual(readdirSync(dir), [], 'refused start must leave the directory empty: ' + JSON.stringify(bad))
		}
		process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT = '0'
		const accepted: Limits[] = [{}, { followMaxBlocks: 3, catchupMaxBlocks: 7 }, { followMaxBlocks: 4, catchupMaxBlocks: 6 }, { followMaxBlocks: 2, catchupMaxBlocks: 8 }, { followMaxBlocks: 2 }]
		for (const good of accepted) assert.doesNotThrow(() => reporter.startValidatorClRewardPayoutReporter(good), JSON.stringify(good))
	} finally {
		for (const k of keys) {
			if (before[k] === undefined) delete process.env[k]
			else process.env[k] = before[k]
		}
		rmSync(dir, { recursive: true, force: true })
	}
})
