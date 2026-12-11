import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { once } from 'node:events'
import { HdRoot } from '../src/hd'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, signRegistry } from '../src/registry'

async function waitForFile(path: string, timeoutMs = 3000): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (!existsSync(path) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
	assert.ok(existsSync(path), `timed out waiting for ${path}`)
}

test('Linux CL reservation waits for a separate Oracle process holding the real registry flock', { skip: process.platform !== 'linux', timeout: 10000 }, async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cl-concurrent-lock-')))
	const hd = HdRoot.fromEntropy(new Uint8Array(32).fill(91))
	const keyring = new Keyring()
	keyring.load(hd, null)
	let registryFile = emptyRegistry(keyring.pmAddress, keyring.attestorAddress)
	registryFile = addArray(registryFile, hd, 'cl_signing', 1, [224422])
	registryFile = addArray(registryFile, hd, 'oracle_signing', 1, [224422])
	const registry = join(dir, 'registry.json')
	const signed = signRegistry(keyring, registryFile)
	writeFileSync(registry, JSON.stringify(signed), { mode: 0o640 })
	const marker = (name: string) => join(dir, name)
	t.after(() => { keyring.wipe(); hd.wipe(); rmSync(dir, { recursive: true, force: true }) })

	const worker = join(__dirname, 'clConcurrentLockWorker.js')
	const oracle = fork(worker, ['oracle', registry, dir], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
	const oracleExit = once(oracle, 'exit')
	await waitForFile(marker('oracle-locked'))
	const cl = fork(worker, ['cl', registry, dir], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
	const clExit = once(cl, 'exit')
	await waitForFile(marker('cl-started'))
	await new Promise((resolve) => setTimeout(resolve, 100))
	assert.equal(existsSync(marker('cl-done')), false, 'CL reserve cannot pass the Oracle shared flock')
	await waitForFile(marker('oracle-released'))
	await waitForFile(marker('cl-done'))
	const releasedAt = Number(readFileSync(marker('oracle-released'), 'utf8'))
	const clDoneAt = Number(readFileSync(marker('cl-done'), 'utf8'))
	assert.ok(clDoneAt >= releasedAt, 'exclusive CL reservation completes only after the Oracle flock is released')
	const [oracleCode] = await oracleExit as [number | null]
	const [clCode] = await clExit as [number | null]
	assert.equal(oracleCode, 0)
	assert.equal(clCode, 0)
})
