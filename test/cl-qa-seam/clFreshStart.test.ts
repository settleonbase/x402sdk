/**
 * Start-path tests for the CL reward payout ledger:
 * (1) the one-shot fresh-start switch creates an empty v3 state at block B only when no state file and no sidecar exists;
 * (2) an existing state file refuses the fresh start;
 * (3) a sidecar without the state file refuses the fresh start;
 * (4) a missing or invalid deploy floor refuses; there is no default floor;
 * (5) the start path refuses before any write when the deploy floor is missing, invalid, or inconsistent with the switch;
 * (6) a dangling symlink at the state path counts as present: a fresh start refuses with FRESH_START_STATE_EXISTS;
 * (7) after the first commit, removing the switch resumes from the written state;
 * (8) a missing state directory refuses with STATE_DIR_MISSING and is not created;
 * (9) a refusal in the read-only state check leaves no stop fence behind;
 * (10) an unreadable state directory refuses with STATE_PATH_UNREADABLE in both halves (search without read, then neither), and creates nothing;
 * (11) the deploy floor boundary: a missing floor, each invalid value, and the shared variable as the fallback below the primary one.
 * Every refusal is asserted by its reason code. Local temporary directories only: no network, no socket.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
	currentStateLoadSource,
	deployBlockFloorFrom,
	FRESH_START_B_VALUE,
	freshStartPlanFrom,
	loadState,
	mutateState,
	startValidatorClRewardPayoutReporter,
} from '../../src/endpoint/validatorClRewardPayoutReporter.js'

const B = 2009199
const FLOOR = B + 1
const ENV_KEYS = [
	'CONET_VALIDATOR_CL_REWARD_PAYOUT',
	'CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE',
	'CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK',
	'CONET_VALIDATOR_DEPOSIT_REDEEM_DEPLOY_BLOCK',
	'CONET_VALIDATOR_CL_REWARD_PAYOUT_FRESH_START_B',
	'CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_PROJECTION',
	'CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_PROJECTION_GID',
	'CONET_VALIDATOR_CL_REWARD_PAYOUT_WRITER_LEASE_FILE',
	'CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_CHALLENGE_SOCKET',
	'CONET_VALIDATOR_DEPOSIT_RPC_URL',
	'CONET_CL_GUARDIAN_DB_FILE',
] as const

type EnvVars = Partial<Record<(typeof ENV_KEYS)[number], string>>

/** Runs fn with exactly the given variables set; every other variable of the list is unset, then restored. */
function withEnv<T>(vars: EnvVars, fn: () => T): T {
	const saved = new Map<string, string | undefined>()
	for (const key of ENV_KEYS) {
		saved.set(key, process.env[key])
		delete process.env[key]
	}
	for (const [key, value] of Object.entries(vars)) {
		if (value !== undefined) process.env[key] = value
	}
	try {
		return fn()
	} finally {
		for (const key of ENV_KEYS) {
			const previous = saved.get(key)
			if (previous === undefined) delete process.env[key]
			else process.env[key] = previous
		}
	}
}

function newStateDir(): { dir: string; file: string } {
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-fresh-start-'))
	return { dir, file: path.join(dir, 'state.json') }
}

/** The reason code of the refusal, or a marker showing that no refusal happened or that the message carries no code. */
function refusalReason(fn: () => unknown): string {
	try {
		fn()
	} catch (error) {
		const message = (error as Error).message ?? String(error)
		const match = /\[reason=([A-Z_]+)\]/.exec(message)
		return match ? match[1] : `NO_REASON_CODE: ${message}`
	}
	return 'NO_THROW'
}

test('fresh start: the one-shot switch creates an empty v3 state at B and writes no file at load', () => {
	const { dir, file } = newStateDir()
	try {
		const state = withEnv(
			{
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file,
				CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: String(FLOOR),
				CONET_VALIDATOR_CL_REWARD_PAYOUT_FRESH_START_B: String(B),
			},
			() => loadState(),
		)
		assert.equal(state.catchupPaidThrough?.block, B)
		assert.equal(state.pending.length, 0)
		assert.equal(state.settleIntents.length, 0)
		assert.equal(currentStateLoadSource(), 'fresh_start_b')
		assert.equal(existsSync(file), false, 'loadState must not create the state file; the first commit does')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('fresh start: refuses when the state file exists, and leaves it unchanged', () => {
	const { dir, file } = newStateDir()
	try {
		writeFileSync(file, '{}')
		const reason = withEnv(
			{
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file,
				CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: String(FLOOR),
				CONET_VALIDATOR_CL_REWARD_PAYOUT_FRESH_START_B: String(B),
			},
			() => refusalReason(() => loadState()),
		)
		assert.equal(reason, 'FRESH_START_STATE_EXISTS')
		assert.equal(readFileSync(file, 'utf8'), '{}')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('fresh start: refuses when only a sidecar exists beside the absent state file', () => {
	const sidecars = ['state.json.stop-audit.jsonl', 'state.json.unresolved.jsonl', 'state.json.leftover-temp']
	for (const sidecar of sidecars) {
		const { dir, file } = newStateDir()
		try {
			writeFileSync(path.join(dir, sidecar), '')
			const reason = withEnv(
				{
					CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file,
					CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: String(FLOOR),
					CONET_VALIDATOR_CL_REWARD_PAYOUT_FRESH_START_B: String(B),
				},
				() => refusalReason(() => loadState()),
			)
			assert.equal(reason, 'FRESH_START_SIDECAR_EXISTS', `sidecar ${sidecar}`)
			assert.equal(existsSync(file), false)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	}
})

test('fresh start: an inconsistent switch or deploy floor refuses', () => {
	const base = { CONET_VALIDATOR_CL_REWARD_PAYOUT_FRESH_START_B: String(B) }
	assert.equal(FRESH_START_B_VALUE, B)
	assert.equal(refusalReason(() => freshStartPlanFrom({ ...base, CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: String(B) })), 'FRESH_START_DEPLOY_BLOCK_MISMATCH')
	assert.equal(refusalReason(() => freshStartPlanFrom({ ...base, CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: String(FLOOR + 1) })), 'FRESH_START_DEPLOY_BLOCK_MISMATCH')
	assert.equal(refusalReason(() => freshStartPlanFrom(base)), 'FRESH_START_DEPLOY_BLOCK_REQUIRED')
	assert.equal(
		refusalReason(() =>
			freshStartPlanFrom({
				CONET_VALIDATOR_CL_REWARD_PAYOUT_FRESH_START_B: String(B - 1),
				CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: String(FLOOR),
			}),
		),
		'FRESH_START_B_INVALID',
	)
	assert.equal(
		refusalReason(() =>
			freshStartPlanFrom({
				...base,
				CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: String(FLOOR),
				CONET_VALIDATOR_DEPOSIT_REDEEM_DEPLOY_BLOCK: String(B),
			}),
		),
		'FRESH_START_DEPLOY_BLOCK_MISMATCH',
	)
	assert.deepEqual(freshStartPlanFrom({ ...base, CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: String(FLOOR) }), {
		b: B,
		deployFloor: FLOOR,
		source: 'fresh_start_b',
	})
	assert.equal(freshStartPlanFrom({}), null)
})

test('start: refuses before any write when the deploy floor is missing, invalid, or inconsistent with the switch', () => {
	const cases: Array<{ name: string; env: EnvVars; reason: string }> = [
		{ name: 'deploy floor missing', env: {}, reason: 'DEPLOY_BLOCK_MISSING' },
		{ name: 'deploy floor invalid', env: { CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: 'abc' }, reason: 'DEPLOY_BLOCK_INVALID' },
		{
			name: 'fresh-start switch with deploy floor equal to B',
			env: {
				CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: String(B),
				CONET_VALIDATOR_CL_REWARD_PAYOUT_FRESH_START_B: String(B),
			},
			reason: 'FRESH_START_DEPLOY_BLOCK_MISMATCH',
		},
	]
	for (const c of cases) {
		const { dir, file } = newStateDir()
		try {
			const reason = withEnv(
				{ CONET_VALIDATOR_CL_REWARD_PAYOUT: '1', CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file, ...c.env },
				() => refusalReason(() => startValidatorClRewardPayoutReporter()),
			)
			assert.equal(reason, c.reason, c.name)
			assert.deepEqual(readdirSync(dir), [], `${c.name}: nothing may be written before the refusal`)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	}
})

test('fresh start: a dangling symlink at the state path refuses with FRESH_START_STATE_EXISTS', () => {
	const { dir, file } = newStateDir()
	try {
		symlinkSync(path.join(dir, 'missing-target.json'), file)
		const reason = withEnv(
			{
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file,
				CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: String(FLOOR),
				CONET_VALIDATOR_CL_REWARD_PAYOUT_FRESH_START_B: String(B),
			},
			() => refusalReason(() => loadState()),
		)
		assert.equal(reason, 'FRESH_START_STATE_EXISTS')
		// Control without the switch: the existing guard against symlinks still refuses, under its own message.
		const guarded = withEnv(
			{
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file,
				CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: String(FLOOR),
			},
			() => refusalReason(() => loadState()),
		)
		assert.match(guarded, /STATE_PATH_NOT_REGULAR_OR_UNIQUE/)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('start: a missing state directory refuses with STATE_DIR_MISSING and creates nothing', () => {
	const { dir } = newStateDir()
	const missing = path.join(dir, 'absent-subdirectory')
	try {
		const reason = withEnv(
			{
				CONET_VALIDATOR_CL_REWARD_PAYOUT: '1',
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: path.join(missing, 'state.json'),
				CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: String(FLOOR),
			},
			() => refusalReason(() => startValidatorClRewardPayoutReporter()),
		)
		assert.equal(reason, 'STATE_DIR_MISSING')
		assert.equal(existsSync(missing), false, 'the state directory is not created')
		assert.deepEqual(readdirSync(dir), [], 'nothing is written')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('fresh start: an unreadable state directory refuses with STATE_PATH_UNREADABLE in both halves, and creates nothing', { skip: process.getuid?.() === 0 ? 'root bypasses the directory permission bits' : false }, () => {
	const { dir, file } = newStateDir()
	try {
		// Search without read: the sidecar listing cannot read the directory.
		chmodSync(dir, 0o311)
		const first = withEnv(
			{
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file,
				CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: String(FLOOR),
				CONET_VALIDATOR_CL_REWARD_PAYOUT_FRESH_START_B: String(B),
			},
			() => refusalReason(() => loadState()),
		)
		assert.equal(first, 'STATE_PATH_UNREADABLE', 'the fresh start cannot list the state directory')
		// Neither read nor search: the state path cannot be inspected.
		chmodSync(dir, 0o000)
		const second = withEnv(
			{
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file,
				CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: String(FLOOR),
				CONET_VALIDATOR_CL_REWARD_PAYOUT_FRESH_START_B: String(B),
			},
			() => refusalReason(() => loadState()),
		)
		assert.equal(second, 'STATE_PATH_UNREADABLE', 'the state path cannot be inspected at all')
		chmodSync(dir, 0o700)
		assert.equal(existsSync(file), false, 'no state file is created')
		assert.deepEqual(readdirSync(dir), [], 'nothing is written')
	} finally {
		chmodSync(dir, 0o700)
		rmSync(dir, { recursive: true, force: true })
	}
})

test('deploy floor: the boundary of the floor value and the shared fallback below the primary variable', () => {
	assert.equal(refusalReason(() => deployBlockFloorFrom({})), 'DEPLOY_BLOCK_MISSING')
	for (const invalid of ['abc', '2009200.5', '-1', '1e6', '0x1f6', '99999999999999999999']) {
		assert.equal(refusalReason(() => deployBlockFloorFrom({ CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: invalid })), 'DEPLOY_BLOCK_INVALID', invalid)
	}
	assert.equal(deployBlockFloorFrom({ CONET_VALIDATOR_DEPOSIT_REDEEM_DEPLOY_BLOCK: String(FLOOR) }), FLOOR, 'the shared variable is the fallback')
	assert.equal(
		deployBlockFloorFrom({ CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: String(FLOOR), CONET_VALIDATOR_DEPOSIT_REDEEM_DEPLOY_BLOCK: '1' }),
		FLOOR,
		'the primary variable overrides the shared one',
	)
})

// Linux only. The start path proves the writer lease with /proc and flock(1). The test seam that stood in for those checks is removed,
// so the lease holder is a child process that execs under flock --no-fork and runs the start there; the parent reads the reason.
const B2_LINUX_SKIP = process.platform === 'linux' ? false : 'needs Linux flock(1) and /proc to hold the writer lease; no test seam exists, so darwin cannot reach the read-only state check'
const B2_LEASE_HOLDER = "const { startValidatorClRewardPayoutReporter } = require(process.argv[1]); try { startValidatorClRewardPayoutReporter(); console.log('STARTED') } catch (e) { console.log('REFUSED ' + (e && e.message)) }"

test('start: a refusal in the read-only state check leaves no stop fence, so the next start is not stopped by CLAIM_STOP_FENCE_ACTIVE', { skip: B2_LINUX_SKIP }, () => {
	// The state and projection directories must differ (the binding rule), and the projection parent must be setgid 2710 with the
	// lease file in it. The lease is held by a child under flock(1) --no-fork, so the start reaches the read-only state check.
	const stateDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cl-b2-state-')))
	const projDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cl-b2-proj-')))
	try {
		chmodSync(projDir, 0o2710)
		const gid = statSync(projDir).gid
		const stateFile = path.join(stateDir, 'state.json')
		writeFileSync(stateFile, '{}\n')
		const lease = path.join(projDir, 'writer.lease')
		writeFileSync(lease, '')
		chmodSync(lease, 0o640)
		const projection = path.join(projDir, 'stop.json')
		const reporterModule = path.join(__dirname, '../../src/endpoint/validatorClRewardPayoutReporter.js')
		const reason = withEnv(
			{
				CONET_VALIDATOR_CL_REWARD_PAYOUT: '1',
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: stateFile,
				CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: String(FLOOR),
				CONET_VALIDATOR_CL_REWARD_PAYOUT_FRESH_START_B: String(B),
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_PROJECTION: projection,
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_PROJECTION_GID: String(gid),
				CONET_VALIDATOR_CL_REWARD_PAYOUT_WRITER_LEASE_FILE: lease,
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_CHALLENGE_SOCKET: path.join(projDir, 'challenge.sock'),
				CONET_VALIDATOR_DEPOSIT_RPC_URL: 'http://127.0.0.1:9',
				CONET_CL_GUARDIAN_DB_FILE: path.join(stateDir, 'guardian.jsonl'),
			},
			() => {
				const child = spawnSync('flock', ['--no-fork', '-n', lease, process.execPath, '-e', B2_LEASE_HOLDER, reporterModule], {
					encoding: 'utf8',
					env: process.env,
					timeout: 60_000,
				})
				assert.equal(child.status, 0, `flock or the lease holder exited ${child.status}: ${child.stderr}`)
				const verdict = child.stdout.split('\n').find((line) => /^(STARTED|REFUSED )/.test(line)) ?? ''
				assert.ok(verdict.startsWith('REFUSED '), `expected a refusal, got: ${verdict}`)
				const match = /\[reason=([A-Z_]+)\]/.exec(verdict)
				return match ? match[1] : `NO_REASON_CODE: ${verdict}`
			},
		)
		assert.equal(reason, 'FRESH_START_STATE_EXISTS')
		assert.equal(existsSync(projection + '.fence'), false, 'the refused start leaves no stop fence behind')
	} finally {
		rmSync(stateDir, { recursive: true, force: true })
		rmSync(projDir, { recursive: true, force: true })
	}
})

// Without a guardian store the start is not refused for its absence: the judgement reads the chain directly, so no guardian library
// variable or file is needed. The child mirrors the stand-alone entry (resident-entry.mjs): a refusal is logged and the process exits 2;
// a start that completes exits 0. The fixture is the B2 one without any guardian variable.
const R2_STANDALONE_MIRROR = "const { startValidatorClRewardPayoutReporter } = require(process.argv[1]); try { startValidatorClRewardPayoutReporter(); console.log('STARTED'); process.exit(0) } catch (e) { console.error('[resident-entry] FATAL start refused: ' + (e && e.message)); process.exit(2) }"

test('start: without a guardian store the reporter starts, writes no guardian file, and refuses nothing for its absence', () => {
	const stateDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cl-r2-state-')))
	const projDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cl-r2-proj-')))
	try {
		chmodSync(projDir, 0o2710)
		const gid = statSync(projDir).gid
		const stateFile = path.join(stateDir, 'state.json')
		writeFileSync(stateFile, '{}\n')
		const before = readFileSync(stateFile, 'utf8')
		const lease = path.join(projDir, 'writer.lease')
		writeFileSync(lease, '')
		chmodSync(lease, 0o640)
		const projection = path.join(projDir, 'stop.json')
		const reporterModule = path.join(__dirname, '../../src/endpoint/validatorClRewardPayoutReporter.js')
		const env: NodeJS.ProcessEnv = { ...process.env }
		for (const key of ENV_KEYS) delete env[key]
		Object.assign(env, {
			CONET_VALIDATOR_CL_REWARD_PAYOUT: '1',
			CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: stateFile,
			CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: String(FLOOR),
			CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_PROJECTION: projection,
			CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_PROJECTION_GID: String(gid),
			CONET_VALIDATOR_CL_REWARD_PAYOUT_WRITER_LEASE_FILE: lease,
			CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_CHALLENGE_SOCKET: path.join(projDir, 'challenge.sock'),
			CONET_VALIDATOR_DEPOSIT_RPC_URL: 'http://127.0.0.1:9',
		})
		const child = spawnSync(process.execPath, ['-e', R2_STANDALONE_MIRROR, reporterModule], { encoding: 'utf8', env, timeout: 60_000 })
		const output = `${child.stdout}\n${child.stderr}`
		// Completed (exit 0) or refused for another reason (exit 2). The guardian store is never the reason, and no guardian file appears.
		assert.ok(child.status === 0 || child.status === 2, `exit code; output: ${output}`)
		assert.equal(/GUARDIAN_DB|guardian store/i.test(output), false, `no refusal or log may name a guardian store: ${output}`)
		assert.deepEqual(readdirSync(stateDir).filter((f) => /guardian|unresolved|ignored/.test(f)), [], 'no guardian library or sidecar file is created')
		assert.equal(readFileSync(stateFile, 'utf8'), before, 'the state file is untouched')
		if (child.status === 2) {
		assert.equal(existsSync(projection), false, 'a refused start writes no stop projection')
		assert.equal(existsSync(`${projection}.fence`), false, 'a refused start installs no fence')
	}
	} finally {
		rmSync(stateDir, { recursive: true, force: true })
		rmSync(projDir, { recursive: true, force: true })
	}
})

test('restart: after the first commit, removing the switch resumes from the written state', async () => {
	const { dir, file } = newStateDir()
	try {
		const fresh = {
			CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file,
			CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: String(FLOOR),
			CONET_VALIDATOR_CL_REWARD_PAYOUT_FRESH_START_B: String(B),
		}
		withEnv(fresh, () => loadState())
		// The reporter's own writer persists the first state.
		// A new object with the same content: the commit path returns without writing when the mutator returns the base object.
		await withEnvAsync(fresh, () => mutateState((latest) => ({ ...latest })))
		assert.equal(existsSync(file), true, 'the first commit writes the state file')
		const resumed = withEnv(
			{
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file,
				CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: String(FLOOR),
			},
			() => loadState(),
		)
		assert.equal(resumed.catchupPaidThrough?.block, B)
		assert.equal(currentStateLoadSource(), 'file')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

/** Same as withEnv for a promise-returning function: the variables stay set until the promise settles. */
async function withEnvAsync<T>(vars: EnvVars, fn: () => Promise<T>): Promise<T> {
	const saved = new Map<string, string | undefined>()
	for (const key of ENV_KEYS) {
		saved.set(key, process.env[key])
		delete process.env[key]
	}
	for (const [key, value] of Object.entries(vars)) {
		if (value !== undefined) process.env[key] = value
	}
	try {
		return await fn()
	} finally {
		for (const key of ENV_KEYS) {
			const previous = saved.get(key)
			if (previous === undefined) delete process.env[key]
			else process.env[key] = previous
		}
	}
}
