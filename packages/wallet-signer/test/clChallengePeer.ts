import { createServer, type Socket } from 'node:net'
import { unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { challengeReporter, type ClaimStopWriterIdentity } from '../src/claimStopObservation'
import { startClaimPeerCheck, stopClaimPeerCheck, waitClaimPeerCheckReady } from '../src/claimPeerCheck'

export type ChallengePeerMode = 'good' | 'silent' | 'wrong' | 'refused'
const writer: ClaimStopWriterIdentity = {
	bootId: '11111111-2222-3333-4444-555555555555', pid: process.pid,
	startTicks: '1', uid: process.getuid?.() ?? 0, generation: 'a'.repeat(32),
	lockDev: 1, lockIno: 2, witnessDev: 3, witnessIno: 4,
}
let sequence = 0

export async function runChallengePeer(mode: ChallengePeerMode): Promise<void> {
	const path = join('/tmp', `challenge-peer-${process.pid}-${sequence++}.sock`)
	const server = createServer((socket: Socket) => {
		if (mode === 'silent') return
		let data = ''
		socket.setEncoding('utf8')
		socket.on('data', (chunk) => {
			data += chunk
			if (!data.includes('\n')) return
			const challenge = JSON.parse(data.slice(0, data.indexOf('\n'))) as { nonce: string }
			const reply = mode === 'wrong' ? { v: 1, nonce: 'wrong' } : { v: 1, nonce: challenge.nonce, ...writer, live: true }
			socket.end(JSON.stringify(reply) + '\n')
		})
	})
	startClaimPeerCheck()
	try {
		await waitClaimPeerCheckReady()
		await new Promise<void>((resolve, reject) => server.listen(path, resolve).once('error', reject))
		if (mode === 'refused') await new Promise<void>((resolve) => server.close(() => resolve()))
		await challengeReporter(path, writer, process.getgid?.() ?? 0)
	} finally {
		stopClaimPeerCheck()
		server.close()
		try { unlinkSync(path) } catch {}
	}
}
