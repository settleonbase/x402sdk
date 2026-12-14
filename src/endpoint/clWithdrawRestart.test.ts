import assert from 'node:assert/strict'
import { fork, type ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { CL_WITHDRAW_CHAIN_ID, type WithdrawBatchRow } from './clWithdrawBatch'
import { advanceWithdrawIntents, newWithdrawEngineMemo, startWithdrawIntent, type WithdrawEngineDeps, type WithdrawSignerStatus } from './clWithdrawEngine'
import { WithdrawIntentSidecar, type WithdrawIntentRecord } from './clWithdrawIntents'

// Synthetic data only. Real processes, a real SIGKILL and the real sidecar file; the synthetic signer is a log. Linux .15 acceptance item 3.
const linuxOnly = process.platform !== 'linux'
const VDR = '0xc71e246DD78B37C2fABc905D340932F28F503433'

async function waitForFile(file: string, timeoutMs = 10000): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (!existsSync(file) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
	assert.ok(existsSync(file), `timed out waiting for ${file}`)
}
const lines = (file: string): string[] => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []
function runWorker(dir: string, phase: 'first' | 'advance', answer?: string): ChildProcess {
	return fork(__filename, [dir, phase, ...(answer ? [answer] : [])], { env: { ...process.env, CL_WITHDRAW_RESTART_WORKER: '1' }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
}
function exited(child: ChildProcess): Promise<number | null> {
	return new Promise((resolve) => child.once('exit', (code) => resolve(code)))
}

const HEADER_ID = 'c0ffee00c0ffee00c0ffee00c0ffee00'
const EPOCH = 'e1'.repeat(16)
const POOL = '0x32bE583C8e778FFfC5107BF34820c2B225336201'
const PROJECT = '0x12621b7b90d2a8b1911eEA9B1755C78D7D213464'
const ROWS: WithdrawBatchRow[] = [
	{ block: 2_300_000, idx: 1, to: POOL, amountWei: 3n * 10n ** 17n },
	{ block: 2_300_000, idx: 2, to: PROJECT, amountWei: 2n * 10n ** 17n },
]


/** Worker role: the test file forks itself, so no non-test file has to exist under src/ (the product tsconfig compiles every src file that is not *.test.ts). */
async function workerMain(): Promise<void> {
	const [dir, phase, answer] = process.argv.slice(2)
	if (!dir || (phase !== 'first' && phase !== 'advance')) throw new Error('invalid restart-worker arguments')
	const log = (name: string, line: string) => appendFileSync(path.join(dir, name), line + '\n')

	const file = path.join(dir, 'state.json.withdraw-intents.jsonl')
	let sidecar = WithdrawIntentSidecar.open(file, CL_WITHDRAW_CHAIN_ID, VDR)
	if (sidecar.header === null) { sidecar.writeHeader(HEADER_ID); sidecar = WithdrawIntentSidecar.open(file, CL_WITHDRAW_CHAIN_ID, VDR) }

	const deps = {
		sidecar,
		keyArray: 'test-cl',
		offer: async (record: WithdrawIntentRecord) => { log('offers.log', record.key); return { kind: 'accepted' } },
		status: async (key: string) => {
			log('status.log', phase + ' ' + key)
			return { kind: 'status', status: (answer ?? 'UNKNOWN') as WithdrawSignerStatus, epoch: EPOCH }
		},
		writeHolds: async (keys: readonly string[]) => { log('holds.log', keys.join(',')) },
		holdsContain: () => false,
		releaseRows: async () => { log('release.log', 'released') },
		alert: (message: string) => log('alerts.log', message),
		memo: newWithdrawEngineMemo(),
	} as unknown as WithdrawEngineDeps

	if (phase === 'first') {
		const record = await startWithdrawIntent(deps, ROWS)
		writeFileSync(path.join(dir, 'first-done'), record.key)
		// Stay alive until the parent kills this process: the crash is a real SIGKILL, not a return.
		setInterval(() => undefined, 1000)
		return
	}
	const report = await advanceWithdrawIntents(deps, true)
	writeFileSync(path.join(dir, 'advance-' + (answer ?? 'UNKNOWN') + '.json'), JSON.stringify(report))
	process.exit(0)
}

if (process.env.CL_WITHDRAW_RESTART_WORKER === '1') {
	workerMain().catch((error) => { console.error(String(error)); process.exit(2) })
} else {
	test('Linux real process restart: a withdraw offered before SIGKILL is only queried afterwards, never offered again', { skip: linuxOnly, timeout: 60000 }, async (t) => {
		const dir = mkdtempSync(path.join(tmpdir(), 'cl-withdraw-restart-'))
		t.after(() => rmSync(dir, { recursive: true, force: true }))

		// Process 1 offers once, then is killed with SIGKILL while the record is OPEN.
		const first = runWorker(dir, 'first')
		const firstExit = exited(first)
		await waitForFile(path.join(dir, 'first-done'))
		const key = readFileSync(path.join(dir, 'first-done'), 'utf8')
		first.kill('SIGKILL')
		await firstExit
		assert.deepEqual(lines(path.join(dir, 'offers.log')), [key], 'exactly one offer before the crash')

		// Process 2 and 3 start fresh: the signer says SENT, then UNKNOWN. Neither answer may produce a second offer.
		for (const answer of ['SENT', 'UNKNOWN']) {
			const next = runWorker(dir, 'advance', answer)
			assert.equal(await exited(next), 0, `advance process answering ${answer} ended cleanly`)
			assert.deepEqual(JSON.parse(readFileSync(path.join(dir, `advance-${answer}.json`), 'utf8')).offered, 0, `${answer}: nothing offered`)
			assert.deepEqual(lines(path.join(dir, 'offers.log')), [key], `${answer}: offer count unchanged`)
		}
		assert.ok(lines(path.join(dir, 'status.log')).some((line) => line.startsWith('advance ') && line.endsWith(key)), 'the restarted processes asked the signer for the original key')
		assert.equal(lines(path.join(dir, 'holds.log')).length, 0, 'no holds written for an unresolved record')
		assert.equal(lines(path.join(dir, 'release.log')).length, 0, 'no rows handed back for an unresolved record')
		const reopened = WithdrawIntentSidecar.open(path.join(dir, 'state.json.withdraw-intents.jsonl'), CL_WITHDRAW_CHAIN_ID, VDR)
		assert.equal(reopened.get(key)?.status, 'OPEN', 'the record stays OPEN, not paid and not closed')
	})
}
