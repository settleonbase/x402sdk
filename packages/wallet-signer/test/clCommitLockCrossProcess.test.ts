import assert from 'node:assert/strict'
import { fork, spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, chownSync, existsSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

// Synthetic data only. Real /usr/bin/flock and real processes: Linux only, other platforms are reported as skipped, never as passed.
const linuxOnly = process.platform !== 'linux' || typeof process.getuid !== 'function' || typeof process.getgid !== 'function'

async function waitForFile(path: string, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (!existsSync(path) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
	assert.ok(existsSync(path), `timed out waiting for ${path}`)
}

type Reply = { ok?: boolean; message?: string; ready?: boolean; released?: boolean }
function ask(worker: ChildProcess, cmd: 'hold' | 'release', timeoutMs = 5000): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => { worker.off('message', onMessage); reject(new Error(`worker did not answer ${cmd}`)) }, timeoutMs)
		const onMessage = (reply: Reply) => { clearTimeout(timer); worker.off('message', onMessage); resolve(reply) }
		worker.on('message', onMessage)
		worker.send({ cmd })
	})
}

test('Linux commit lock: a competing exclusive holder and a swapped file are refused across processes', { skip: linuxOnly, timeout: 30000 }, async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cl-commit-lock-xproc-')))
	const uid = process.getuid!()
	const gid = process.getgid!()
	const projection = join(dir, 'stop.json')
	const lock = projection + '.commit.lock'
	const makeLock = (path: string) => { writeFileSync(path, '', { mode: 0o640 }); chownSync(path, uid, gid); chmodSync(path, 0o640) }
	makeLock(lock)
	const observation = { client: 'synthetic', array: 'synthetic', chainId: 224422, projectionFile: projection,
		writerLeaseFile: join(dir, 'lease'), challengeSocket: join(dir, 'c.sock'), expectedUid: uid, expectedGid: gid }
	let holder: ChildProcess | undefined
	const worker = fork(join(__dirname, 'clCommitLockCrossProcessWorker.js'), [JSON.stringify(observation)], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
	t.after(() => { holder?.kill('SIGKILL'); worker.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }) })
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('worker never became ready')), 5000)
		worker.once('message', () => { clearTimeout(timer); resolve() })
	})

	// 1. No competitor: the shared lock is granted, and the worker pins this file's identity.
	assert.equal((await ask(worker, 'hold')).ok, true, 'uncontended hold is accepted')
	await ask(worker, 'release')

	// 2. A separate process takes the exclusive flock on the same file: intake is refused, not queued.
	const ready = join(dir, 'holder-ready')
	holder = spawn('/usr/bin/flock', ['-x', '-n', '--no-fork', lock, 'sh', '-c', `: > '${ready}'; exec sleep 25`], { stdio: 'ignore' })
	await waitForFile(ready)
	const contended = await ask(worker, 'hold')
	assert.equal(contended.ok, false, 'exclusive holder in another process refuses intake')
	assert.match(contended.message ?? '', /Claim commit unavailable/)

	// 3. The competitor goes away: the same lock file is accepted again.
	const holderExited = new Promise((resolve) => holder!.once('exit', resolve))
	holder.kill('SIGKILL')
	await holderExited
	holder = undefined
	assert.equal((await ask(worker, 'hold')).ok, true, 'hold is accepted again once the competitor is gone')
	await ask(worker, 'release')

	// 4. The file is replaced by another one (new inode, same name and mode): refused as a changed identity.
	const replacement = join(dir, 'replacement.lock')
	makeLock(replacement)
	renameSync(replacement, lock)
	const swapped = await ask(worker, 'hold')
	assert.equal(swapped.ok, false, 'a swapped commit lock file is refused')
	assert.match(swapped.message ?? '', /Claim commit identity changed/)
})
