import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer, type Server, type Socket } from 'node:net'
import { unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { challengeReporter, type ClaimStopWriterIdentity } from '../src/claimStopObservation'
import {
	claimPeerCheckStatus, startClaimPeerCheck, stopClaimPeerCheck, waitClaimPeerCheckReady,
	PEER_CHECK_BUSY, PEER_CHECK_NOT_READY,
} from '../src/claimPeerCheck'

/*
 * Resident peer-check helper (addendum 2157). Each case runs the real helper and a real unix socket peer. A request never
 * spawns a process: the spawn count must stay where the start left it.
 */

const uid = process.getuid?.() ?? 0
const gid = process.getgid?.() ?? 0
const baseWriter: ClaimStopWriterIdentity = {
	bootId: '11111111-2222-3333-4444-555555555555', pid: process.pid,
	startTicks: '1', uid, generation: 'a'.repeat(32),
	lockDev: 1, lockIno: 2, witnessDev: 3, witnessIno: 4,
}

let sequence = 0
const sockPath = (): string => join('/tmp', `cpc-${process.pid}-${sequence++}.sock`)

type Responder = (socket: Socket, challenge: { v: number; nonce: string }, writer: ClaimStopWriterIdentity) => void

/** A unix socket peer. The responder decides what each connection gets back. */
async function serve(responder: Responder, writer: ClaimStopWriterIdentity = baseWriter): Promise<{ path: string; close: () => Promise<void> }> {
	const path = sockPath()
	const server: Server = createServer((socket) => {
		let data = ''
		socket.setEncoding('utf8')
		socket.on('error', () => undefined)
		socket.on('data', (chunk: string) => {
			data += chunk
			const at = data.indexOf('\n')
			if (at < 0) return
			const challenge = JSON.parse(data.slice(0, at)) as { v: number; nonce: string }
			responder(socket, challenge, writer)
		})
	})
	await new Promise<void>((resolve, reject) => server.listen(path, resolve).once('error', reject))
	return {
		path,
		close: async () => {
			await new Promise<void>((resolve) => server.close(() => resolve()))
			try { unlinkSync(path) } catch { /* already gone */ }
		},
	}
}

const liveReply = (challenge: { nonce: string }, writer: ClaimStopWriterIdentity, extra: Record<string, unknown> = {}): string =>
	JSON.stringify({ v: 1, nonce: challenge.nonce, ...writer, live: true, ...extra }) + '\n'

async function withHelper(body: () => Promise<void>): Promise<void> {
	startClaimPeerCheck()
	try {
		await waitClaimPeerCheckReady()
		await body()
	} finally {
		stopClaimPeerCheck()
	}
}

test('good peer: 200 sequential checks, zero new processes', async () => {
	const peer = await serve((socket, challenge, writer) => socket.end(liveReply(challenge, writer)))
	try {
		await withHelper(async () => {
			const before = claimPeerCheckStatus().spawns
			for (let i = 0; i < 200; i++) await challengeReporter(peer.path, baseWriter, gid)
			assert.equal(claimPeerCheckStatus().spawns, before, 'no process may be spawned by a request')
		})
	} finally {
		await peer.close()
	}
})

test('STOP: a peer that reports live false is refused', async () => {
	const peer = await serve((socket, challenge, writer) => socket.end(liveReply(challenge, writer, { live: false })))
	try {
		await withHelper(() => assert.rejects(challengeReporter(peer.path, baseWriter, gid), { message: 'challenge live is false' }))
	} finally {
		await peer.close()
	}
})

test('fence: a lock identity that differs from the writer is refused', async () => {
	const peer = await serve((socket, challenge) => socket.end(liveReply(challenge, { ...baseWriter, lockIno: 999 })))
	try {
		await withHelper(() => assert.rejects(challengeReporter(peer.path, baseWriter, gid), { message: 'reporter challenge identity mismatch' }))
	} finally {
		await peer.close()
	}
})

test('writer generation change: a different generation is refused', async () => {
	const peer = await serve((socket, challenge) => socket.end(liveReply(challenge, { ...baseWriter, generation: 'b'.repeat(32) })))
	try {
		await withHelper(() => assert.rejects(challengeReporter(peer.path, baseWriter, gid), { message: 'reporter challenge identity mismatch' }))
	} finally {
		await peer.close()
	}
})

test('peer pid mismatch is refused before the nonce is sent', async () => {
	let nonceSeen = false
	const peer = await serve(() => { nonceSeen = true })
	try {
		await withHelper(() => assert.rejects(
			challengeReporter(peer.path, { ...baseWriter, pid: process.pid + 1 }, gid),
			{ message: 'challenge peer credentials mismatch' },
		))
		assert.equal(nonceSeen, false, 'the nonce must not be sent to a peer whose pid does not match')
	} finally {
		await peer.close()
	}
})

test('peer uid mismatch is refused before the nonce is sent', async () => {
	let nonceSeen = false
	const peer = await serve(() => { nonceSeen = true })
	try {
		await withHelper(() => assert.rejects(
			challengeReporter(peer.path, { ...baseWriter, uid: uid + 1 }, gid),
			{ message: 'challenge peer credentials mismatch' },
		))
		assert.equal(nonceSeen, false, 'the nonce must not be sent to a peer whose uid does not match')
	} finally {
		await peer.close()
	}
})

test('helper not started: every check is refused, and nothing is spawned', async () => {
	const peer = await serve((socket, challenge, writer) => socket.end(liveReply(challenge, writer)))
	try {
		assert.equal(claimPeerCheckStatus().running, false)
		const before = claimPeerCheckStatus().spawns
		await assert.rejects(challengeReporter(peer.path, baseWriter, gid), { message: PEER_CHECK_NOT_READY })
		assert.equal(claimPeerCheckStatus().spawns, before)
	} finally {
		await peer.close()
	}
})

test('silent peer: refused at the time limit', async () => {
	const peer = await serve(() => undefined)
	try {
		await withHelper(async () => {
			const started = Date.now()
			await assert.rejects(challengeReporter(peer.path, baseWriter, gid), { message: 'challenge timeout' })
			const elapsed = Date.now() - started
			assert.ok(elapsed < 2_500, `timeout took ${elapsed} ms`)
		})
	} finally {
		await peer.close()
	}
})

test('peer that closes without a reply is refused', async () => {
	const peer = await serve((socket) => socket.destroy())
	try {
		await withHelper(() => assert.rejects(challengeReporter(peer.path, baseWriter, gid)))
	} finally {
		await peer.close()
	}
})

test('garbled reply is refused', async () => {
	const peer = await serve((socket) => socket.end('not-json\n'))
	try {
		await withHelper(() => assert.rejects(challengeReporter(peer.path, baseWriter, gid), { message: 'challenge response invalid' }))
	} finally {
		await peer.close()
	}
})

test('wrong nonce in the reply is refused', async () => {
	const peer = await serve((socket, challenge, writer) => socket.end(liveReply({ nonce: 'wrong' }, writer)))
	try {
		await withHelper(() => assert.rejects(challengeReporter(peer.path, baseWriter, gid), { message: 'reporter challenge identity mismatch' }))
	} finally {
		await peer.close()
	}
})

test('32 concurrent checks with out-of-order replies each match their own nonce', async () => {
	const peer = await serve((socket, challenge, writer) => {
		const delay = (Math.abs(challenge.nonce.charCodeAt(0) * 7919) % 200)
		setTimeout(() => socket.end(liveReply(challenge, writer)), delay)
	})
	try {
		await withHelper(async () => {
			const results = await Promise.allSettled(Array.from({ length: 32 }, () => challengeReporter(peer.path, baseWriter, gid)))
			const failed = results.filter((r) => r.status === 'rejected')
			assert.equal(failed.length, 0, `failed checks: ${failed.length}`)
		})
	} finally {
		await peer.close()
	}
})

test('a slow peer does not hold up other checks', async () => {
	const slow = await serve(() => undefined)
	const fast = await serve((socket, challenge, writer) => socket.end(liveReply(challenge, writer)))
	try {
		await withHelper(async () => {
			const parked = challengeReporter(slow.path, baseWriter, gid).catch(() => undefined)
			const started = Date.now()
			await Promise.all(Array.from({ length: 20 }, () => challengeReporter(fast.path, baseWriter, gid)))
			const elapsed = Date.now() - started
			assert.ok(elapsed < 600, `20 fast checks took ${elapsed} ms while one peer was silent`)
			await parked
		})
	} finally {
		await slow.close()
		await fast.close()
	}
})

test('helper killed: requests are refused until one background restart, and at most one process is alive', async () => {
	const peer = await serve((socket, challenge, writer) => socket.end(liveReply(challenge, writer)))
	try {
		await withHelper(async () => {
			const before = claimPeerCheckStatus().spawns
			const oldPid = claimPeerCheckStatus().pid
			assert.ok(oldPid !== undefined)
			process.kill(oldPid, 'SIGKILL')
			const until = Date.now() + 2_000
			while (claimPeerCheckStatus().ready && Date.now() < until) await new Promise((r) => setTimeout(r, 10))
			await assert.rejects(challengeReporter(peer.path, baseWriter, gid), { message: PEER_CHECK_NOT_READY })
			await waitClaimPeerCheckReady(3_000)
			const status = claimPeerCheckStatus()
			assert.notEqual(status.pid, oldPid)
			assert.equal(status.spawns, before + 1, 'exactly one restart')
			await challengeReporter(peer.path, baseWriter, gid)
			assert.throws(() => process.kill(oldPid, 0))
		})
	} finally {
		await peer.close()
	}
})

test('stop: the helper process is gone and nothing restarts', async () => {
	const peer = await serve((socket, challenge, writer) => socket.end(liveReply(challenge, writer)))
	try {
		const before = claimPeerCheckStatus().spawns
		startClaimPeerCheck()
		await waitClaimPeerCheckReady()
		const pid = claimPeerCheckStatus().pid
		assert.ok(pid !== undefined)
		stopClaimPeerCheck()
		await new Promise((r) => setTimeout(r, 300))
		assert.equal(claimPeerCheckStatus().running, false)
		assert.equal(claimPeerCheckStatus().pid, undefined)
		assert.throws(() => process.kill(pid, 0))
		assert.equal(claimPeerCheckStatus().spawns, before + 1, 'one start and no restart')
	} finally {
		await peer.close()
	}
})

test('full helper: the 257th concurrent check is refused as busy', async () => {
	const peer = await serve(() => undefined)
	try {
		await withHelper(async () => {
			const parked = Array.from({ length: 256 }, () => challengeReporter(peer.path, baseWriter, gid).catch(() => undefined))
			await assert.rejects(challengeReporter(peer.path, baseWriter, gid), { message: PEER_CHECK_BUSY })
			await Promise.allSettled(parked)
		})
	} finally {
		await peer.close()
	}
})

test('256 concurrent checks on a burst: all settle, and the helper never exits or restarts', async () => {
	const peer = await serve((socket, challenge, writer) => socket.end(liveReply(challenge, writer)))
	try {
		await withHelper(async () => {
			const before = claimPeerCheckStatus().spawns
			const results = await Promise.allSettled(Array.from({ length: 256 }, () => challengeReporter(peer.path, baseWriter, gid)))
			const ok = results.filter((r) => r.status === 'fulfilled').length
			assert.equal(ok, 256, `only ${ok} of 256 burst checks succeeded`)
			const status = claimPeerCheckStatus()
			assert.equal(status.spawns, before, 'a burst restarted the helper')
			assert.equal(status.ready, true)
			assert.equal(status.inFlight, 0)
		})
	} finally {
		await peer.close()
	}
})
