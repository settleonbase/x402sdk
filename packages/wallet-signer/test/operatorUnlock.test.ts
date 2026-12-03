import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test, type TestContext } from 'node:test'
import { startOperatorUnlock } from '../src/operatorUnlock'

const invocation = 'a'.repeat(32)
const fixturePassword = 'only-isolated-test-秘密'
const fixtureGeneration = 'held-generation'

async function fixture(t: TestContext, requestGeneration: string | null = fixtureGeneration) {
	const dir = mkdtempSync(join(tmpdir(), 'vault-op-'))
	const path = join(dir, 's')
	const calls: Array<{ generation: string; operation: string }> = []
	const server = startOperatorUnlock({
		operatorUnlockGeneration: async () => requestGeneration,
		unlockForOperator: async (password, generation, operation) => {
			assert.equal(password === fixturePassword, true)
			calls.push({ generation, operation })
			return 'UNLOCKED'
		},
	}, path, invocation)
	await once(server, 'listening')
	t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }) })
	const socket = createConnection(path)
	const reader = createInterface({ input: socket })[Symbol.asyncIterator]()
	const line = async () => (await reader.next()).value as string | undefined
	t.after(() => socket.destroy())
	return { socket, line, calls }
}

function submit(socket: Socket, nonce: string, target: string, payload: Buffer, tail = '') {
	socket.end(Buffer.concat([Buffer.from(`WVU1 UNLOCK ${nonce} ${target} ${payload.length}\n`), payload, Buffer.from(tail)]))
}

test('fixed private Unix protocol invokes only the bound vault once', { timeout: 4000 }, async (t) => {
	const { socket, line, calls } = await fixture(t)
	const ready = (await line())!.split(' ')
	assert.deepEqual(ready.slice(0, 2), ['WVU1', 'READY'])
	assert.match(ready[2], /^[a-f0-9]{64}$/)
	assert.equal(ready[3], invocation)
	assert.equal(ready[4], String(process.pid))
	submit(socket, ready[2], invocation, Buffer.from(fixturePassword))
	assert.equal(await line(), 'WVU1 RESULT UNLOCKED')
	assert.equal(await line(), undefined)
	assert.equal(calls.length, 1)
	assert.equal(calls[0].generation, fixtureGeneration)
	assert.match(calls[0].operation, /^[a-f0-9]{12}$/)
})

test('missing HELD does not issue an unlock challenge', { timeout: 4000 }, async (t) => {
	const { line, calls } = await fixture(t, null)
	assert.equal(await line(), 'WVU1 RESULT UNAVAILABLE')
	assert.equal(calls.length, 0)
})

for (const scenario of ['foreign challenge', 'changed invocation', 'oversized secret', 'trailing frame', 'invalid UTF-8']) {
	test(`operator unlock rejects ${scenario} before calling the vault`, { timeout: 4000 }, async (t) => {
		const { socket, line, calls } = await fixture(t)
		const nonce = (await line())!.split(' ')[2]
		const body = scenario === 'oversized secret' ? Buffer.alloc(1025, 65) : scenario === 'invalid UTF-8' ? Buffer.from([0xff]) : Buffer.from(fixturePassword)
		submit(socket, scenario === 'foreign challenge' ? 'e'.repeat(64) : nonce,
			scenario === 'changed invocation' ? 'b'.repeat(32) : invocation, body, scenario === 'trailing frame' ? 'second' : '')
		assert.equal(await line(), 'WVU1 RESULT DENIED')
		assert.equal(calls.length, 0)
	})
}
