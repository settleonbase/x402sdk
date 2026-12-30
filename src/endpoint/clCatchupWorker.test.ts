/**
 * Tests for the catch-up thread: the leave handshake between the thread and the main thread, the import boundary of the thread
 * module, and a real worker started with the vendor WebSocket ban preloaded. No network, chain or file access.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { answerLeaveCell, awaitLeaveCell, createCatchupLine, type CatchupWorkerData } from './clCatchupWorker.js'
import type { LineSendHost } from './clBlockPorts.js'

const SOURCE = readFileSync(existsSync(path.join(__dirname, 'clCatchupWorker.ts')) ? path.join(__dirname, 'clCatchupWorker.ts') : path.join(__dirname, '..', '..', '..', 'src', 'endpoint', 'clCatchupWorker.ts'), 'utf8')

function freshCell(value = 0): Int32Array {
	const cell = new Int32Array(new SharedArrayBuffer(4))
	Atomics.store(cell, 0, value)
	return cell
}

/**
 * A preload that sets only the ban flag, written into a temporary folder this test removes afterwards. The real vendor preload
 * (packaging/cl-payout-v2/vendor/noWebSocket.js) is exercised after packaging, not here: the suite runs from a copy of src.
 */
function flagPreload(): { file: string; dir: string } {
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-catchup-flag-'))
	const file = path.join(dir, 'ban-flag.cjs')
	writeFileSync(file, 'globalThis.__conetWebSocketBan = true\n')
	return { file, dir }
}

const DATA: CatchupWorkerData = { kind: 'cl-catchup', vdr: '0x0000000000000000000000000000000000000001', pool: '0x0000000000000000000000000000000000000002', project: '0x0000000000000000000000000000000000000003', excludedKeys: [] }

test('the leave handshake: a permit written before the wait is returned at once', () => {
	assert.equal(awaitLeaveCell(freshCell(1), 1000), true)
})

test('the leave handshake: a refusal written before the wait is returned as not permitted', () => {
	assert.equal(awaitLeaveCell(freshCell(2), 1000), false)
})

test('the leave handshake: with no answer in time the thread gives up, and a late permit loses the race', () => {
	const cell = freshCell(0)
	assert.equal(awaitLeaveCell(cell, 5), false)
	assert.equal(Atomics.load(cell, 0), 3, 'the cell reads GAVE_UP after the thread times out')
	assert.equal(answerLeaveCell(cell, true), false, 'a permit arriving after the give-up does not count')
	assert.equal(Atomics.load(cell, 0), 3)
})

test('the leave handshake: the main thread answers a waiting cell once, and a second answer changes nothing', () => {
	const cell = freshCell(0)
	assert.equal(answerLeaveCell(cell, true), true)
	assert.equal(answerLeaveCell(cell, false), false)
	assert.equal(Atomics.load(cell, 0), 1)
})

test('the thread module imports no reporter, light state, ledger or state writer', () => {
	const imports = [...SOURCE.matchAll(/from '\.\/([^']+)'/g)].map((m) => m[1])
	for (const forbidden of ['validatorClRewardPayoutReporter', 'clLightState', 'clLightStore', 'vdrDualCursor', 'clLedger', 'clStateWriter']) {
		assert.equal(imports.some((m) => m.includes(forbidden)), false, `no import of ${forbidden}`)
	}
})

test('a worker started without the vendor ban preload refuses to run the catch-up thread', async () => {
	const line = createCatchupLine({ data: DATA, host: stubHost(), paused: () => null, canRead: () => true, log: () => undefined, execArgv: [] })
	line.start()
	await new Promise((resolve) => setTimeout(resolve, 600))
	assert.equal(line.alive(), false, 'the thread exits when the ban flag is missing')
	await line.stop()
})

test('a worker started with the ban flag comes up, stays alive, and stops within the stop limit', async () => {
	const flag = flagPreload()
	try {
		const line = createCatchupLine({ data: DATA, host: stubHost(), paused: () => 'stop', canRead: () => true, log: () => undefined, execArgv: ['--require', flag.file] })
		line.start()
		await new Promise((resolve) => setTimeout(resolve, 600))
		assert.equal(line.alive(), true, 'the thread is alive with the ban flag set')
		const began = Date.now()
		await line.stop()
		const took = Date.now() - began
		assert.ok(took <= 1500, `stop finished in ${took} ms, limit 1500 ms`)
		assert.equal(line.alive(), false)
	} finally {
		rmSync(flag.dir, { recursive: true, force: true })
	}
})

function stubHost(): LineSendHost {
	const unused = (): never => {
		throw new Error('not used by this test')
	}
	return {
		paused: () => 'stop',
		standby: () => false,
		permitSettlement: async () => unused(),
		permitWithdraw: async () => unused(),
		leave: () => false,
		settled: async () => undefined,
		fact: async () => undefined,
		readiness: async () => undefined,
		offerDone: async () => undefined,
		rpc: unused,
		vdr: () => DATA.vdr,
	}
}
