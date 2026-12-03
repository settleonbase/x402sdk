import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, unlinkSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { dirname } from 'node:path'
import type { SignerService } from './service'

const PRODUCTION_SOCKET = '/run/wallet-signer-vault/unlock.sock'
const HEADER_LIMIT = 192
const PASSWORD_LIMIT = 1024
const SESSION_MS = 45_000
const INVOCATION = /^[a-f0-9]{32}$/
const HEADER = /^WVU1 UNLOCK ([a-f0-9]{64}) ([a-f0-9]{32}) ([1-9][0-9]{0,3})$/
type OperatorVault = Pick<SignerService, 'operatorUnlockGeneration' | 'unlockForOperator'>

export function startOperatorUnlockFromUnit(vault: OperatorVault): Server | undefined {
	if (process.env.WALLET_SIGNER_OPERATOR_UNLOCK !== '1') return
	const invocation = process.env.INVOCATION_ID
	if (!invocation || !INVOCATION.test(invocation)) throw new Error('operator unlock requires a service invocation')
	const uid = process.getuid?.()
	const parent = lstatSync(dirname(PRODUCTION_SOCKET))
	if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o7777) !== 0o2750) {
		throw new Error('operator unlock socket directory is not provisioned')
	}
	try {
		const previous = lstatSync(PRODUCTION_SOCKET)
		if (!previous.isSocket() || previous.uid !== uid || previous.gid !== parent.gid) throw new Error('invalid operator unlock socket')
		unlinkSync(PRODUCTION_SOCKET)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
	}
	return startOperatorUnlock(vault, PRODUCTION_SOCKET, invocation)
}

export function startOperatorUnlock(vault: OperatorVault, path: string, invocation: string): Server {
	if (!INVOCATION.test(invocation)) throw new Error('invalid operator unlock invocation')
	let busy = false
	let next = 0
	const server = createServer({ allowHalfOpen: true }, (socket) => {
		socket.on('error', () => undefined)
		if (busy || performance.now() < next) { reply(socket, 'UNAVAILABLE'); return }
		busy = true
		void serve(socket, vault, invocation).catch(() => socket.destroy()).finally(() => {
			busy = false
			next = performance.now() + 1000
		})
	})
	server.listen(path, () => chmodSync(path, 0o660))
	return server
}

function reply(socket: Socket, result: string): void {
	if (!socket.destroyed) socket.end(`WVU1 RESULT ${result}\n`)
}

async function serve(socket: Socket, vault: OperatorVault, invocation: string): Promise<void> {
	const timer = setTimeout(() => socket.destroy(), SESSION_MS)
	const buffer = Buffer.alloc(HEADER_LIMIT + PASSWORD_LIMIT + 1)
	let token = ''
	let sentChallenge = false
	let received = 0
	try {
		const valid = new Promise<boolean>((resolve) => {
			socket.on('data', (chunk: Buffer) => {
				if (!sentChallenge || received + chunk.length > buffer.length) {
					chunk.fill(0)
					resolve(false)
					socket.destroy()
					return
				}
				chunk.copy(buffer, received)
				received += chunk.length
				chunk.fill(0)
			})
			socket.once('end', () => resolve(true))
			socket.once('close', () => resolve(false))
			socket.once('error', () => resolve(false))
		})
		const generation = await vault.operatorUnlockGeneration().catch(() => null)
		if (!generation || socket.destroyed || received !== 0) { reply(socket, 'UNAVAILABLE'); return }
		token = randomBytes(32).toString('hex')
		sentChallenge = true
		socket.write(`WVU1 READY ${token} ${invocation} ${process.pid}\n`)
		if (!await valid || socket.destroyed) return
		const newline = buffer.subarray(0, received).indexOf(10)
		const request = newline >= 0 && newline < HEADER_LIMIT ? HEADER.exec(buffer.toString('latin1', 0, newline)) : null
		if (!request || request[1] !== token || request[2] !== invocation) { reply(socket, 'DENIED'); return }
		const length = Number(request[3])
		if (length > PASSWORD_LIMIT || received - newline - 1 !== length) { reply(socket, 'DENIED'); return }
		let password: string
		try { password = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(newline + 1, received)) }
		catch { reply(socket, 'DENIED'); return }
		clearTimeout(timer)
		const operation = createHash('sha256').update(token).digest('hex').slice(0, 12)
		buffer.fill(0)
		token = ''
		try { reply(socket, await vault.unlockForOperator(password, generation, operation)) }
		finally { password = '' }
	} finally {
		buffer.fill(0)
		clearTimeout(timer)
		if (!socket.writableEnded && !socket.destroyed) socket.destroy()
	}
}
