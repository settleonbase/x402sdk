import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { test } from 'node:test'
import { HdRoot } from '../src/hd'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, signRegistry } from '../src/registry'

test('CL derivation and Oracle registry signing contend on one lock with zero Oracle failures', async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cl-concurrent-lock-')))
	const store = join(dir, 'store')
	mkdirSync(store, { mode: 0o700 })
	const hd = HdRoot.fromEntropy(new Uint8Array(32).fill(91))
	const keyring = new Keyring()
	keyring.load(hd, null)
	let body = emptyRegistry(keyring.pmAddress, keyring.attestorAddress)
	body = addArray(body, hd, 'cl_signing', 1, [224422])
	body = addArray(body, hd, 'oracle_signing', 1, [224422])
	const registry = join(store, 'registry.json')
	writeFileSync(registry, JSON.stringify(signRegistry(keyring, body)), { mode: 0o640 })
	t.after(() => { keyring.wipe(); hd.wipe(); rmSync(dir, { recursive: true, force: true }) })

	const state = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 5)
	const words = new Int32Array(state)
	const allocatorPath = join(__dirname, '../src/walletAllocation.js')
	const hdPath = join(__dirname, '../src/hd.js')
	const keyringPath = join(__dirname, '../src/keyring.js')
	const workerCode = `
		const { parentPort, workerData } = require('node:worker_threads');
		const { performance } = require('node:perf_hooks');
		const { WalletAllocator } = require(workerData.allocatorPath);
		const { HdRoot } = require(workerData.hdPath);
		const { Keyring } = require(workerData.keyringPath);
		const { readFileSync } = require('node:fs');
		const state = new Int32Array(workerData.state);
		parentPort.postMessage({ type: 'ready', role: workerData.role });
		Atomics.wait(state, workerData.startIndex, 0, 5000);
		const acquireLock = () => {
			const started = performance.now();
			while (Atomics.compareExchange(state, 0, 0, 1) !== 0) Atomics.wait(state, 0, 1, 5);
			const waitedUs = Math.round((performance.now() - started) * 1000);
			if (workerData.role === 'oracle') {
				let prior = Atomics.load(state, 2);
				while (prior < waitedUs) {
					const observed = Atomics.compareExchange(state, 2, prior, waitedUs);
					if (observed === prior) break;
					prior = observed;
				}
			}
			if (workerData.role === 'cl') {
				Atomics.store(state, 4, 1);
				Atomics.notify(state, 4);
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
			}
			return () => { Atomics.store(state, 0, 0); Atomics.notify(state, 0); };
		};
		const hd = HdRoot.fromEntropy(new Uint8Array(32).fill(91));
		const keyring = new Keyring();
		try {
			keyring.load(hd, null);
			const allocator = new WalletAllocator(workerData.registry, { acquireLock });
			const file = JSON.parse(readFileSync(workerData.registry, 'utf8'));
			let result;
			if (workerData.role === 'cl') {
				const line = file.arrays.find((array) => array.name === 'cl_signing');
				result = allocator.reserve('cl:' + line.account + ':' + line.count,
					{ operation: 'cl', name: 'cl_signing', account: line.account, position: line.count }, hd, keyring).result;
			} else {
				const line = file.arrays.find((array) => array.name === 'oracle_signing');
				result = allocator.reserve('oracle-grow-0001',
					{ operation: 'grow', name: 'oracle_signing', count: line.count + 1 }, hd, keyring).result;
			}
			parentPort.postMessage({ type: 'done', role: workerData.role, ok: true, children: result.members.map((member) => member.child) });
		} catch (error) {
			parentPort.postMessage({ type: 'done', role: workerData.role, ok: false, error: String(error) });
		} finally { keyring.wipe(); hd.wipe(); }
	`
	const launch = (role: 'cl' | 'oracle', startIndex: number) => {
		const worker = new Worker(workerCode, { eval: true, workerData: { role, startIndex, state, registry, allocatorPath, hdPath, keyringPath } })
		let readyResolve!: () => void
		let doneResolve!: (result: { role: string; ok: boolean; children?: number[]; error?: string }) => void
		const ready = new Promise<void>((resolve) => { readyResolve = resolve })
		const done = new Promise<{ role: string; ok: boolean; children?: number[]; error?: string }>((resolve) => { doneResolve = resolve })
		worker.on('message', (message) => { if (message.type === 'ready') readyResolve(); else if (message.type === 'done') doneResolve(message) })
		worker.on('error', (error) => doneResolve({ role, ok: false, error: error.message }))
		return { ready, done, worker }
	}
	const cl = launch('cl', 1)
	const oracle = launch('oracle', 3)
	const workers = [cl.worker, oracle.worker]
	t.after(() => { for (const worker of workers) void worker.terminate() })
	await Promise.all([cl.ready, oracle.ready])
	Atomics.store(words, 1, 1)
	Atomics.notify(words, 1)
	Atomics.wait(words, 4, 0, 5000)
	assert.equal(Atomics.load(words, 4), 1, 'CL acquired the registry lock before Oracle starts')
	Atomics.store(words, 3, 1)
	Atomics.notify(words, 3)
	const [clResult, oracleResult] = await Promise.all([cl.done, oracle.done])
	assert.equal(clResult.ok, true, clResult.error)
	assert.equal(oracleResult.ok, true, oracleResult.error)
	assert.equal(oracleResult.error, undefined, 'Oracle registry signing has zero failures')
	assert.ok(clResult.children?.length)
	assert.ok(oracleResult.children?.length)
	assert.notEqual(clResult.children![0], oracleResult.children![0], 'serialized reservations cannot reuse a derived child')
	const maxOracleLockWaitMs = words[2]! / 1000
	assert.ok(maxOracleLockWaitMs > 0, 'Oracle contended on the registry lock')
	t.diagnostic(`maxOracleLockWaitMs=${maxOracleLockWaitMs.toFixed(3)}`)
})
