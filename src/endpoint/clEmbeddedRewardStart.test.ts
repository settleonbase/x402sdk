/**
 * The listener daemon embeds the CL reward reporter. A deploy-floor or fresh-start configuration refusal disables only
 * the embedded reporter: the helper returns false and writes nothing. Any other start error is rethrown unchanged.
 * Local temporary directories only. Every RPC URL here is a local address that refuses connections; nothing reaches an external
 * network. The Linux-only real start also opens a local unix socket inside its temporary directory.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { startEmbeddedClRewardReporter } from './validatorClRewardEmbeddedStart.js'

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
	'CONET_VALIDATOR_DEPOSIT_RPC_FALLBACK_URLS',
	'CONET_VALIDATOR_REDEEM_LISTENER',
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
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-embedded-start-'))
	return { dir, file: path.join(dir, 'state.json') }
}

test('embedded reporter: a missing deploy floor disables only the embedded reporter', () => {
	const { dir, file } = newStateDir()
	try {
		const started = withEnv(
			{ CONET_VALIDATOR_CL_REWARD_PAYOUT: '1', CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file },
			() => startEmbeddedClRewardReporter(),
		)
		assert.equal(started, false)
		assert.deepEqual(readdirSync(dir), [], 'the disabled reporter writes nothing')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('embedded reporter: an invalid or inconsistent deploy floor disables only the embedded reporter', () => {
	const cases: Array<{ name: string; env: EnvVars }> = [
		{ name: 'invalid floor', env: { CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: 'abc' } },
		{
			name: 'fresh-start switch with floor equal to B',
			env: { CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: '2009199', CONET_VALIDATOR_CL_REWARD_PAYOUT_FRESH_START_B: '2009199' },
		},
	]
	for (const c of cases) {
		const { dir, file } = newStateDir()
		try {
			const started = withEnv(
				{ CONET_VALIDATOR_CL_REWARD_PAYOUT: '1', CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file, ...c.env },
				() => startEmbeddedClRewardReporter(),
			)
			assert.equal(started, false, c.name)
			assert.deepEqual(readdirSync(dir), [], `${c.name}: nothing may be written`)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	}
})

test('embedded reporter: a missing stop projection path (CLAIM_STOP_PROJECTION_PATH_REQUIRED) disables only the embedded reporter', () => {
	const { dir, file } = newStateDir()
	try {
		const started = withEnv(
			{ CONET_VALIDATOR_CL_REWARD_PAYOUT: '1', CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file, CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: '2009200' },
			() => startEmbeddedClRewardReporter(),
		)
		assert.equal(started, false)
		assert.deepEqual(readdirSync(dir), [], 'nothing may be written')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('embedded reporter: a stop projection without its shared binding (CLAIM_STOP_SHARED_BINDING_REQUIRED) disables only the embedded reporter', () => {
	const { dir, file } = newStateDir()
	try {
		const started = withEnv(
			{
				CONET_VALIDATOR_CL_REWARD_PAYOUT: '1',
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file,
				CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: '2009200',
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_PROJECTION: path.join(dir, 'stop.json'),
			},
			() => startEmbeddedClRewardReporter(),
		)
		assert.equal(started, false)
		assert.deepEqual(readdirSync(dir), [], 'nothing may be written')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('embedded reporter: a missing state directory (STATE_DIR_MISSING) disables only the embedded reporter and is not created', () => {
	const { dir } = newStateDir()
	const missing = path.join(dir, 'absent-subdirectory')
	try {
		const started = withEnv(
			{
				CONET_VALIDATOR_CL_REWARD_PAYOUT: '1',
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: path.join(missing, 'state.json'),
				CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: '2009200',
			},
			() => startEmbeddedClRewardReporter(),
		)
		assert.equal(started, false)
		assert.equal(existsSync(missing), false, 'the state directory is not created')
		assert.deepEqual(readdirSync(dir), [], 'nothing may be written')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('embedded reporter: other start errors are rethrown unchanged', (t) => {
	if (typeof process.getuid === 'function' && process.getuid() === 0) {
		t.skip('EACCES cannot be produced for root; run as a regular user')
		return
	}
	const { dir, file } = newStateDir()
	try {
		// A valid floor passes the configuration checks; the state path then cannot be examined (EACCES) and the error is not a
		// configuration refusal, so the helper must not swallow it.
		chmodSync(dir, 0o000)
		withEnv(
			{
				CONET_VALIDATOR_CL_REWARD_PAYOUT: '1',
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file,
				CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: '2009200',
			},
			() => {
				assert.throws(() => startEmbeddedClRewardReporter(), /EACCES/)
			},
		)
	} finally {
		chmodSync(dir, 0o755)
		rmSync(dir, { recursive: true, force: true })
	}
})

test('embedded reporter: CL payout configured off returns false, starts nothing, and writes nothing', () => {
	const { dir, file } = newStateDir()
	try {
		const cases: EnvVars[] = [
			{ CONET_VALIDATOR_CL_REWARD_PAYOUT: '0', CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file },
			{ CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file },
		]
		for (const env of cases) {
			assert.equal(withEnv(env, () => startEmbeddedClRewardReporter()), false)
		}
		assert.deepEqual(readdirSync(dir), [], 'nothing is written while CL payout is off')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('embedded helper and reporter agree on the CL payout switch for unset, 0 and 1, with the listener switch unset, 0 or 1', () => {
	// The reporter's own switch (payoutEnabled) is private and is not exported, so the two copies are compared through what the
	// reporter does: it logs "[validatorClRewardPayout] disabled" exactly when its switch is off. The helper's copy must agree in
	// every combination. With payout on and no deploy floor set, the reporter stops at its deploy-floor refusal before any write, so
	// the success path of the switch is not reached by this test.
	const { dir, file } = newStateDir()
	const values = [undefined, '0', '1'] as const
	try {
		for (const cl of values) {
			for (const listener of values) {
				const label = `CL_REWARD_PAYOUT=${cl ?? 'unset'} CONET_VALIDATOR_REDEEM_LISTENER=${listener ?? 'unset'}`
				const lines: string[] = []
				const result: { value?: boolean; thrown?: unknown } = {}
				const original = console.log
				console.log = (...args: unknown[]): void => {
					lines.push(args.map(String).join(' '))
				}
				try {
					withEnv(
						{
							CONET_VALIDATOR_CL_REWARD_PAYOUT: cl,
							CONET_VALIDATOR_REDEEM_LISTENER: listener,
							CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file,
						},
						() => {
							try {
								result.value = startEmbeddedClRewardReporter()
							} catch (error) {
								result.thrown = error
							}
						},
					)
				} finally {
					console.log = original
				}
				assert.equal(result.thrown, undefined, `${label}: unexpected throw`)
				const disabled = lines.some((line) => line.includes('[validatorClRewardPayout] disabled'))
				const refusing = lines.some((line) => line.includes('[validatorClRewardPayout] refusing to start'))
				const refused = lines.some((line) => line.includes('embedded CL reward reporter disabled, configuration refused'))
				// The reporter started only when it logged neither a disabled nor a refusing line, and did not refuse with a marked error.
				const reporterStarted = !disabled && !refusing && !refused
				assert.equal(result.value === true, reporterStarted, `${label}: the helper returns true exactly when the reporter starts`)
				if (!reporterStarted) assert.equal(result.value, false, `${label}: a reporter that did not start returns false`)
				if (!disabled) assert.equal(refused, true, `${label}: payout on without a deploy floor refuses`)
			}
		}
		assert.deepEqual(readdirSync(dir), [], 'nothing is written in any combination')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})


// Helper success branch, with the reporter start stubbed to return normally. This runs on every platform, because the real start
// needs the Linux kernel checks. The stub only replaces the reporter's start call; the helper's own return decision is what is tested.
// mutD (listener line forced to false) is caught by the CL-unset, listener-on combination.
test('embedded helper returns true on the success branch, with the reporter start stubbed to return normally', () => {
	const reporter = require('./validatorClRewardPayoutReporter.js') as { startValidatorClRewardPayoutReporter: () => void }
	const real = reporter.startValidatorClRewardPayoutReporter
	let calls = 0
	reporter.startValidatorClRewardPayoutReporter = () => {
		calls++
	}
	try {
		const values = [undefined, '0', '1'] as const
		for (const cl of values) {
			for (const listener of values) {
				const expected = cl === '1' || (cl === undefined && listener === '1')
				const label = `CL_REWARD_PAYOUT=${cl ?? 'unset'} CONET_VALIDATOR_REDEEM_LISTENER=${listener ?? 'unset'}`
				const before = calls
				const started = withEnv(
					{ CONET_VALIDATOR_CL_REWARD_PAYOUT: cl, CONET_VALIDATOR_REDEEM_LISTENER: listener },
					() => startEmbeddedClRewardReporter(),
				)
				assert.equal(started, expected, `${label}: the helper's return value`)
				assert.equal(calls - before, 1, `${label}: the helper calls the reporter start once`)
			}
		}
	} finally {
		reporter.startValidatorClRewardPayoutReporter = real
	}
})

test('embedded helper returns false when the reporter refuses for an invalid public RPC fallback URL', () => {
	const { dir, file } = newStateDir()
	const projDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cl-embedded-rpc-fb-proj-')))
	try {
		chmodSync(projDir, 0o2710)
		const gid = statSync(projDir).gid
		const lease = path.join(projDir, 'writer.lease')
		writeFileSync(lease, '')
		chmodSync(lease, 0o640)
		const projection = path.join(projDir, 'stop.json')
		const lines: string[] = []
		const result: { value?: boolean; thrown?: unknown } = {}
		const original = console.log
		console.log = (...args: unknown[]): void => {
			lines.push(args.map(String).join(' '))
		}
		try {
			withEnv(
				{
					CONET_VALIDATOR_CL_REWARD_PAYOUT: '1',
					CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file,
					CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: '2009200',
					CONET_VALIDATOR_CL_REWARD_PAYOUT_FRESH_START_B: '2009199',
					CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_PROJECTION: projection,
					CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_PROJECTION_GID: String(gid),
					CONET_VALIDATOR_CL_REWARD_PAYOUT_WRITER_LEASE_FILE: lease,
					CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_CHALLENGE_SOCKET: path.join(projDir, 'challenge.sock'),
					CONET_VALIDATOR_DEPOSIT_RPC_URL: 'http://127.0.0.1:9',
					CONET_VALIDATOR_DEPOSIT_RPC_FALLBACK_URLS: 'https://leak-user:leak-pass@rpc.conet.network',
				},
				() => {
					try {
						result.value = startEmbeddedClRewardReporter()
					} catch (error) {
						result.thrown = error
					}
				},
			)
		} finally {
			console.log = original
		}
		assert.equal(result.thrown, undefined, 'an invalid fallback URL is a marked refusal, not an unexpected throw')
		assert.equal(result.value, false, 'the helper returns false')
		// Every refusal line the start path logged, not only the first: the reporter's line and the embedded paraphrase.
		const refusalLines = lines.filter((line) => line.includes('refusing to start') || line.includes('embedded CL reward reporter disabled'))
		assert.equal(refusalLines.length, 2, `the reporter line and the embedded paraphrase are both logged: ${refusalLines.join(' | ')}`)
		for (const refusal of refusalLines) {
			assert.ok(refusal.includes('DEPOSIT_RPC_FALLBACK_URL_INVALID'), refusal)
			assert.equal(refusal.includes('leak-user'), false, 'refusal line must not embed userinfo')
			assert.equal(refusal.includes('leak-pass'), false, 'refusal line must not embed userinfo')
			assert.equal(refusal.includes('https://'), false, 'refusal line must not embed URL')
		}
		assert.equal(existsSync(`${projection}.fence`), false, 'no stop fence is left')
		assert.deepEqual(readdirSync(dir), [], 'nothing is written')
	} finally {
		rmSync(dir, { recursive: true, force: true })
		rmSync(projDir, { recursive: true, force: true })
	}
})

test('embedded helper returns false when the reporter refuses for a missing deposit RPC URL, and the refusing line is logged', () => {
	const { dir, file } = newStateDir()
	const projDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cl-embedded-rpc-proj-')))
	try {
		chmodSync(projDir, 0o2710)
		const gid = statSync(projDir).gid
		const lease = path.join(projDir, 'writer.lease')
		writeFileSync(lease, '')
		chmodSync(lease, 0o640)
		const projection = path.join(projDir, 'stop.json')
		const lines: string[] = []
		const result: { value?: boolean; thrown?: unknown } = {}
		const original = console.log
		console.log = (...args: unknown[]): void => {
			lines.push(args.map(String).join(' '))
		}
		try {
			withEnv(
				{
					CONET_VALIDATOR_CL_REWARD_PAYOUT: '1',
					CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file,
					CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: '2009200',
					CONET_VALIDATOR_CL_REWARD_PAYOUT_FRESH_START_B: '2009199',
					CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_PROJECTION: projection,
					CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_PROJECTION_GID: String(gid),
					CONET_VALIDATOR_CL_REWARD_PAYOUT_WRITER_LEASE_FILE: lease,
					CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_CHALLENGE_SOCKET: path.join(projDir, 'challenge.sock'),
				},
				() => {
					try {
						result.value = startEmbeddedClRewardReporter()
					} catch (error) {
						result.thrown = error
					}
				},
			)
		} finally {
			console.log = original
		}
		assert.equal(result.thrown, undefined, 'a missing RPC URL is a marked refusal, not an unexpected throw')
		assert.equal(result.value, false, 'the helper returns false')
		assert.ok(
			lines.some((line) => line.includes('[validatorClRewardPayout] refusing to start') && line.includes('CONET_VALIDATOR_DEPOSIT_RPC_URL is required')),
			'the reporter logs its refusing line',
		)
		assert.ok(
			lines.some((line) => line.includes('embedded CL reward reporter disabled, configuration refused')),
			'the helper logs its disabled line',
		)
		assert.equal(existsSync(`${projection}.fence`), false, 'no stop fence is left')
		assert.deepEqual(readdirSync(dir), [], 'nothing is written')
	} finally {
		rmSync(dir, { recursive: true, force: true })
		rmSync(projDir, { recursive: true, force: true })
	}
})

// Linux only: the real start needs the writer lease to be held by the process (flock(1) --no-fork) and /proc. The child starts the
// reporter through the helper, stops it, and reports. The RPC URL is a local address that refuses connections.
const REAL_START_SKIP = process.platform === 'linux' ? false : 'needs Linux flock(1) and /proc to hold the writer lease; the real start is not reachable on darwin'
const REAL_START_CHILD =
	"const reporter = require(process.argv[1]); const helper = require(process.argv[2]); const started = helper.startEmbeddedClRewardReporter(); console.log('RESULT ' + started); reporter.stopValidatorClRewardPayoutReporter().then(() => { console.log('STOPPED'); process.exit(0) }, (e) => { console.log('STOP_ERROR ' + (e && e.message)); process.exit(3) })"

test('embedded helper returns true after a real start with the listener switch on, and a clean stop leaves no fence or lock', { skip: REAL_START_SKIP }, () => {
	const stateDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cl-embedded-real-state-')))
	const projDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cl-embedded-real-proj-')))
	try {
		chmodSync(projDir, 0o2710)
		const gid = statSync(projDir).gid
		const stateFile = path.join(stateDir, 'state.json')
		const lease = path.join(projDir, 'writer.lease')
		writeFileSync(lease, '')
		chmodSync(lease, 0o640)
		const projection = path.join(projDir, 'stop.json')
		const child = withEnv(
			{
				CONET_VALIDATOR_REDEEM_LISTENER: '1',
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: stateFile,
				CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: '2009200',
				CONET_VALIDATOR_CL_REWARD_PAYOUT_FRESH_START_B: '2009199',
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_PROJECTION: projection,
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_PROJECTION_GID: String(gid),
				CONET_VALIDATOR_CL_REWARD_PAYOUT_WRITER_LEASE_FILE: lease,
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STOP_CHALLENGE_SOCKET: path.join(projDir, 'challenge.sock'),
				CONET_VALIDATOR_DEPOSIT_RPC_URL: 'http://127.0.0.1:9',
			},
			() =>
				spawnSync(
					'flock',
					[
						'--no-fork',
						'-n',
						lease,
						process.execPath,
						'-e',
						REAL_START_CHILD,
						path.join(__dirname, 'validatorClRewardPayoutReporter.js'),
						path.join(__dirname, 'validatorClRewardEmbeddedStart.js'),
					],
					{ encoding: 'utf8', env: process.env, timeout: 120_000 },
				),
		)
		assert.equal(child.status, 0, `flock or the child exited ${child.status}: ${child.stderr}`)
		assert.ok(child.stdout.includes('RESULT true'), `the helper must return true after a real start: ${child.stdout}`)
		assert.ok(child.stdout.includes('STOPPED'), `the reporter must stop cleanly: ${child.stdout}`)
		assert.equal(existsSync(`${projection}.fence`), false, 'no stop fence remains after a clean stop')
		assert.equal(existsSync(path.join(stateDir, '.state.json.claim-writer-lock')), false, 'no writer-lock directory remains after a clean stop')
	} finally {
		rmSync(stateDir, { recursive: true, force: true })
		rmSync(projDir, { recursive: true, force: true })
	}
})

test('embedded reporter: no guardian library variable is needed to start (the retired GUARDIAN_DB_NOT_CONFIGURED refusal is gone)', () => {
	const { dir, file } = newStateDir()
	const out: string[] = []
	const savedLog = console.log
	const savedErr = console.error
	console.log = (...a: unknown[]) => {
		out.push(a.map(String).join(' '))
	}
	console.error = (...a: unknown[]) => {
		out.push(a.map(String).join(' '))
	}
	try {
		withEnv(
			{
				CONET_VALIDATOR_CL_REWARD_PAYOUT: '1',
				CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE: file,
				CONET_VALIDATOR_CL_REWARD_PAYOUT_DEPLOY_BLOCK: '2009200',
				CONET_VALIDATOR_CL_REWARD_PAYOUT_FRESH_START_B: '2009199',
				CONET_VALIDATOR_DEPOSIT_RPC_URL: 'http://127.0.0.1:9',
			},
			() => startEmbeddedClRewardReporter(),
		)
	} finally {
		console.log = savedLog
		console.error = savedErr
		rmSync(dir, { recursive: true, force: true })
	}
	assert.ok(!out.join('\n').includes('GUARDIAN_DB_NOT_CONFIGURED'), 'no refusal names a guardian store: ' + out.join('\n').slice(0, 400))
})
