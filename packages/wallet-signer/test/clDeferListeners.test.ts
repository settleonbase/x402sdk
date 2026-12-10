import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { connect } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { startRpcServers } from '../src/rpcServer'
import type { SignerService } from '../src/service'

function waitFor(path: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const end = Date.now() + 2_000
		const poll = () => {
			try {
				const socket = connect(path)
				socket.once('connect', () => { socket.destroy(); resolve() })
				socket.once('error', () => { socket.destroy(); if (Date.now() >= end) reject(new Error('socket did not accept')); else setTimeout(poll, 5) })
			} catch (error) { reject(error) }
		}
		poll()
	})
}

test('rpcServer defers the CL unix listener until the real service opener is called', async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cl-defer-listeners-')))
	const vdr = join(dir, 'vdr.sock')
	const oracle = join(dir, 'oracle.sock')
	let opener: (() => void) | undefined
	const svc = { registerClListenerOpener: (fn: () => void) => { opener = fn } } as unknown as SignerService
	const events: string[] = []
	const servers = startRpcServers(svc, { unix: [
		{ path: vdr, client: 'vdr-payout' },
		{ path: oracle, client: 'oracle' },
	] }, (event) => events.push(event.client + ':' + event.event), { deferClListeners: true })
	t.after(() => {
		for (const server of servers) server.close()
		rmSync(dir, { recursive: true, force: true })
	})
	await waitFor(oracle)
	assert.equal(events.includes('oracle:listening'), true)
	assert.equal(events.includes('vdr-payout:listening'), false)
	assert.equal(typeof opener, 'function')
	opener!()
	await waitFor(vdr)
	assert.equal(events.includes('vdr-payout:listening'), true)
	opener!()
	assert.equal(events.filter((event) => event === 'vdr-payout:listening').length, 1)
})
