import { strict as assert } from 'node:assert'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test, type TestContext } from 'node:test'
import { CL_SCOPE, ClScopeStop, scopeOf } from '../src/clScopeStop'

const linux = process.platform === 'linux'
const coverage = async () => ({ pending: 0, unknown: 0 })

async function prepare(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), 'signer-cl-stop-test-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const fence = new ClScopeStop(dir)
	assert.equal((await fence.status(coverage)).phase, 'requested')
	const acquired = await fence.request(coverage)
	assert.equal(acquired.phase, 'acquired')
	assert(acquired.generation)
	const opened = await fence.release(acquired.generation, coverage)
	assert.equal(opened.phase, 'open')
	return { dir, fence, opened }
}

async function startWorker(dir: string): Promise<ChildProcessWithoutNullStreams> {
	const modulePath = require.resolve('../src/clScopeStop')
	const child = spawn(process.execPath, ['-e', `
		const { ClScopeStop, CL_SCOPE } = require(process.argv[1])
		const stop = new ClScopeStop(process.argv[2])
		stop.withWork(CL_SCOPE, (work) => work.effect('test-broadcast', async () => {
			console.log('entered')
			await new Promise((resolve) => process.stdin.once('data', resolve))
			process.stdin.pause()
		})).then(() => process.exit(0), (err) => { console.error(err); process.exit(1) })
	`, modulePath, dir])
	const lines = createInterface({ input: child.stdout })
	try {
		const [line] = await Promise.race([
			once(lines, 'line'),
			once(child, 'exit').then(([code]) => { throw new Error('worker exited before gate: ' + code) }),
		])
		assert.equal(line, 'entered')
		return child
	} finally {
		lines.close()
	}
}

test('CL scope distinguishes a named legacy row and a verified other line', () => {
	assert.equal(scopeOf(CL_SCOPE), 'target')
	assert.equal(scopeOf({ array: CL_SCOPE.array, chainId: CL_SCOPE.chainId }), 'target')
	assert.equal(scopeOf({ chainId: CL_SCOPE.chainId }), 'unknown')
	assert.equal(scopeOf({ client: 'lab-mining-pool', array: 'lab', chainId: CL_SCOPE.chainId }), 'other')
})

test('a child process drains before acquisition; restart, generation and exclusive consumer stay fenced', { skip: !linux, timeout: 15000 }, async (t) => {
	const { dir, fence, opened } = await prepare(t)
	const child = await startWorker(dir)
	t.after(() => child.kill())
	const draining = await fence.request(coverage)
	assert.equal(draining.phase, 'draining')
	const restarted = new ClScopeStop(dir)
	await assert.rejects(restarted.withWork(CL_SCOPE, () => { assert.fail('stopped work admitted') }))
	await assert.rejects(new ClScopeStop(dir, false).withWork(CL_SCOPE, () => { assert.fail('omitted config bypassed stop') }))
	assert.equal(await restarted.withWork({ client: 'lab-mining-pool', array: 'lab', chainId: CL_SCOPE.chainId }, () => 17), 17)
	const exit = once(child, 'exit')
	child.stdin.end('return')
	assert.deepEqual(await exit, [0, null])
	const stopped = await restarted.request(coverage)
	assert.equal(stopped.phase, 'acquired')
	assert.equal(stopped.generation, draining.generation)
	assert(stopped.generation)
	const another = new ClScopeStop(dir)
	assert.equal((await another.status(coverage)).phase, 'acquired')
	await another.withAcquired(stopped.generation, coverage, async (lease) => {
		lease.assertCurrent()
		await assert.rejects(fence.release(stopped.generation!, coverage))
		lease.assertCurrent()
	})
	const reopened = await another.release(stopped.generation, coverage)
	assert.equal(reopened.phase, 'open')
	assert.notEqual(reopened.generation, opened.generation)
	await assert.rejects(another.withWork(CL_SCOPE, () => { assert.fail('stale generation admitted') }, opened.generation))
})

test('a child exiting during an effect preserves UNKNOWN across stop requests and restart', { skip: !linux, timeout: 15000 }, async (t) => {
	const { dir, fence } = await prepare(t)
	const child = await startWorker(dir)
	t.after(() => child.kill())
	const draining = await fence.request(coverage)
	assert.equal(draining.phase, 'draining')
	const exit = once(child, 'exit')
	child.kill('SIGTERM')
	assert.deepEqual(await exit, [null, 'SIGTERM'])
	const restarted = new ClScopeStop(dir)
	const stopped = await restarted.request(coverage)
	assert.equal(stopped.phase, 'unknown')
	assert.equal(stopped.coverage?.unknown, 1)
	await assert.rejects(restarted.release(draining.generation!, coverage))
	await assert.rejects(restarted.withAcquired(draining.generation!, coverage, async () => assert.fail('unknown allowed PM')))
})

test('a substituted lock inode cannot open the scope, even for a freshly started process', { skip: !linux, timeout: 15000 }, async (t) => {
	const { dir, fence } = await prepare(t)
	const lock = join(dir, 'cl-scope-stop', 'activity.lock')
	renameSync(lock, lock + '.old')
	writeFileSync(lock, '', { mode: 0o600 })
	const restarting = new ClScopeStop(dir)
	await assert.rejects(fence.withWork(CL_SCOPE, () => assert.fail('replacement accepted')))
	await assert.rejects(restarting.withWork(CL_SCOPE, () => assert.fail('replacement accepted after restart')))
	assert.equal((await restarting.request(coverage)).phase, 'unknown')
	assert(readFileSync(join(dir, 'cl-scope-stop', 'lockset.json'), 'utf8').includes('activity.lock'))
})

test('operator unlock holds the live generation without making a CREATE consumption intent', { skip: process.platform !== 'linux', timeout: 9000 }, async (t) => {
	const { fence } = await prepare(t)
	const stopped = await fence.request(coverage)
	assert.equal(stopped.phase, 'acquired')
	assert.ok(stopped.generation)
	const generation = stopped.generation
	await fence.withHeldForOperatorUnlock(generation, coverage, async (lease) => {
		lease.assertCurrent()
		await assert.rejects(fence.release(generation, coverage))
		lease.assertCurrent()
	})
	assert.equal((await fence.status(coverage)).generation, generation)
	assert.equal((await fence.status(coverage)).phase, 'acquired')
	assert.equal((await fence.release(generation, coverage)).phase, 'open')
})
