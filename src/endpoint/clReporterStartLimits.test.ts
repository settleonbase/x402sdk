/**
 * The reporter's start options for the per-line limits. A given value must be a safe integer from 1 to 32; anything else
 * refuses the start before the writer lease, the signer fault wiring and the state file are touched. The first statement of
 * the start function does the check, so a refused start returns before any of them.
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

test('P1 a non-integer, zero, negative, above 32, NaN, Infinity or a string is refused at start, for each line', () => {
	const bad: unknown[] = [0, -1, 1.5, 33, Number.NaN, Number.POSITIVE_INFINITY, '2']
	for (const v of bad) {
		assert.throws(
			() => reporter.startValidatorClRewardPayoutReporter({ followMaxBlocks: v as number }),
			/CL_LINES_START_OPTION: followMaxBlocks must be an integer from 1 to 32/,
			`followMaxBlocks ${String(v)}`
		)
		assert.throws(
			() => reporter.startValidatorClRewardPayoutReporter({ catchupMaxBlocks: v as number }),
			/CL_LINES_START_OPTION: catchupMaxBlocks must be an integer from 1 to 32/,
			`catchupMaxBlocks ${String(v)}`
		)
	}
})

test('P2 the check is the first statement of the start function: refusal happens before the lease, the signer wiring and the state file', () => {
	const source = readFileSync(path.join(__dirname, 'validatorClRewardPayoutReporter.ts'), 'utf8')
	const body = startBody(source)
	const check = body.indexOf("checkLineLimitOption('followMaxBlocks'")
	assert.ok(check > 0)
	for (const later of ['if (payoutStarted) return', 'wireSignerFaultStandby()', 'residentStateWriterLease', 'resolveStateFile()', 'pinClPayRoutingAtStart()']) {
		const at = body.indexOf(later)
		assert.ok(at > check, `${later} must come after the limit check`)
	}
})

test('P3 the lines get the given limits, and the start log line names the actual values', () => {
	const source = readFileSync(path.join(__dirname, 'validatorClRewardPayoutReporter.ts'), 'utf8')
	const start = source.indexOf('function startClBlockLines(): void {')
	const body = source.slice(start, source.indexOf('\n}\n', start))
	assert.match(body, /\[cl-lines\] followMaxBlocks=\$\{followMaxBlocks\} catchupMaxBlocks=\$\{catchupMaxBlocks\}/)
	assert.match(body, /maxFollowBlocks: followMaxBlocks,/)
	assert.match(body, /maxCatchupBlocks: catchupMaxBlocks,/)
	assert.match(body, /clFollowMaxBlocksOpt \?\? CL_FOLLOW_MAX_BLOCKS/)
	assert.match(body, /clCatchupMaxBlocksOpt \?\? CL_CATCHUP_MAX_BLOCKS/)
})

test('P4 real run: a refused limit leaves a new empty directory untouched; a valid limit with the payout disabled is accepted and returns', () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-s63-limits-'))
	const keys = ['CONET_VALIDATOR_CL_REWARD_PAYOUT', 'CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE', 'CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_PROJECTION', 'CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK'] as const
	const before = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
	try {
		process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT = '1'
		process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE = path.join(dir, 'payout-state.json')
		process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_PROJECTION = path.join(dir, 'stop.json')
		process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK = '1'
		for (const bad of [{ followMaxBlocks: 0 }, { catchupMaxBlocks: 33 }, { followMaxBlocks: 2, catchupMaxBlocks: 1.5 }]) {
			assert.throws(() => reporter.startValidatorClRewardPayoutReporter(bad), /CL_LINES_START_OPTION/, JSON.stringify(bad))
			assert.deepEqual(readdirSync(dir), [], 'refused start must leave the directory empty: ' + JSON.stringify(bad))
		}
		process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT = '0'
		assert.doesNotThrow(() => reporter.startValidatorClRewardPayoutReporter({ followMaxBlocks: 1, catchupMaxBlocks: 32 }))
	} finally {
		for (const k of keys) {
			if (before[k] === undefined) delete process.env[k]
			else process.env[k] = before[k]
		}
		rmSync(dir, { recursive: true, force: true })
	}
})
