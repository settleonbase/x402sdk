import { chmodSync, existsSync, unlinkSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { bigintReplacer } from './audit'
import { ErrorCode, SignerError } from './errors'
import { adminGasRunRefusal } from './gasKeeper'
import { errorMessage } from './redact'
import type { SignerService } from './service'

/**
 * Admin socket: newline-delimited JSON, one request per line. File mode 0660; the directory and
 * group (wsadmin) are set by systemd RuntimeDirectory / tmpfiles. Only admins in that group, after
 * SSH login, can reach it. The unlock password arrives here and is never logged.
 */
/** The only entry main.ts uses: passes the configured mode through. */
export function startAdminFromConfig(svc: SignerService, cfg: { adminSocket: string; adminSocketMode?: number }): Server {
	return startAdminServer(svc, cfg.adminSocket, cfg.adminSocketMode ?? 0o660)
}

export function startAdminServer(svc: SignerService, path: string, mode: number = 0o660): Server {
	if (existsSync(path)) unlinkSync(path)
	const srv = createServer((sock) => handleConn(svc, sock))
	srv.listen(path, () => chmodSync(path, mode))
	return srv
}

function handleConn(svc: SignerService, sock: Socket): void {
	let buf = ''
	sock.setEncoding('utf8')
	sock.on('data', (chunk: string) => {
		buf += chunk
		if (buf.length > 64 * 1024) {
			sock.destroy()
			return
		}
		let nl: number
		while ((nl = buf.indexOf('\n')) >= 0) {
			const line = buf.slice(0, nl)
			buf = buf.slice(nl + 1)
			void run(svc, line).then((out) => sock.write(`${JSON.stringify(out, bigintReplacer)}\n`))
		}
	})
	sock.on('error', () => undefined)
}

async function run(svc: SignerService, line: string): Promise<unknown> {
	let req: { cmd?: string; args?: Record<string, unknown> }
	try {
		req = JSON.parse(line)
	} catch {
		return { ok: false, error: 'bad json' }
	}
	const a = req.args ?? {}
	try {
		const upgradeCommand = req.cmd === 'pm.vdrUpgrade.status' || req.cmd === 'pm.vdrUpgrade.sign'
		if ((upgradeCommand || req.cmd === 'pm.rewardLib.status' || req.cmd === 'pm.rewardLib.sign' ||
			req.cmd === 'pm.vdrImplementation.status' || req.cmd === 'pm.vdrImplementation.sign') && req.args !== undefined &&
			(req.args === null || typeof req.args !== 'object' || Array.isArray(req.args) || Object.keys(req.args).length !== 0)) {
			throw new SignerError(ErrorCode.INVALID_PARAMS, upgradeCommand
				? 'Fixed VDR upgrade commands take no arguments' : 'Fixed PM CREATE commands take no arguments')
		}
		if (req.cmd?.startsWith('cl.stop.') && req.args !== undefined &&
			(!req.args || typeof req.args !== 'object' || Array.isArray(req.args))) {
			throw new SignerError(ErrorCode.INVALID_PARAMS, 'CL stop arguments must be an object')
		}
		const result = await exec(svc, req.cmd ?? '', a)
		if (req.cmd !== 'unlock' && req.cmd !== 'status' && req.cmd !== 'cl.stop.status') svc.audit.write({ event: 'admin', cmd: req.cmd })
		return { ok: true, result }
	} catch (e) {
		const code = e instanceof SignerError ? e.code : ErrorCode.INTERNAL
		return { ok: false, code, error: errorMessage(e), data: e instanceof SignerError ? e.data : undefined }
	}
}

function arrayRequestId(value: unknown): string {
	if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{8,96}$/.test(value)) {
		throw new SignerError(ErrorCode.INVALID_PARAMS,'wallet allocation needs a stable string requestId')
	}
	return value
}

async function exec(svc: SignerService, cmd: string, a: Record<string, unknown>): Promise<unknown> {
	switch (cmd) {
		case 'pm.rewardLib.status':
			return svc.pmRewardLibStatus()
		case 'pm.rewardLib.sign':
			return svc.pmRewardLibSign()
		case 'pm.vdrImplementation.status':
			return svc.pmVdrImplementationStatus()
		case 'pm.vdrImplementation.sign':
			return svc.pmVdrImplementationSign()
		case 'pm.vdrUpgrade.status':
			return svc.pmVdrUpgradeStatus()
		case 'pm.vdrUpgrade.sign':
			return svc.pmVdrUpgradeSign()
		case 'pm.grantAdmin':
			return svc.pmGrantAdmin(a.target)
		case 'pm.newAdmin':
			return svc.pmNewAdmin(a)
		case 'pm.labInitialGas':
			if (Object.keys(a).length !== 0) throw new SignerError(ErrorCode.INVALID_PARAMS, 'Lab initial Gas takes no arguments')
			return svc.pmLabInitialGas()
		case 'pm.reconcile':
			return svc.pmReconcile(a.target)
		case 'pm.fixedOps.retire':
			return svc.pmFixedOpsRetire(a)
		case 'status':
			return svc.status()
		case 'unlock': {
			const pw = a.password
			if (typeof pw !== 'string' || !pw) throw new SignerError(ErrorCode.INVALID_PARAMS, 'password required')
			delete a.password
			return svc.unlock(pw)
		}
		case 'lock':
			svc.lock('admin')
			return svc.status()
		case 'array.list':
			return svc.listArrays()
		case 'array.add':
			return svc.arrayAdd(String(a.name), Number(a.count), (a.chains as number[]).map(Number),arrayRequestId(a.requestId))
		case 'array.grow':
			return svc.arrayGrow(String(a.name),Number(a.count),arrayRequestId(a.requestId))
		case 'array.rotate':
			return svc.arrayRotate(String(a.name),arrayRequestId(a.requestId))
		case 'policy.reload':
			return svc.reloadPolicy()
		case 'cl.stop.status':
			if (Object.keys(a).length !== 0) throw new SignerError(ErrorCode.INVALID_PARAMS, 'CL stop status takes no arguments')
			return svc.clScopeStopStatus()
		case 'cl.stop.request':
			if (Object.keys(a).length !== 0) throw new SignerError(ErrorCode.INVALID_PARAMS, 'CL stop request takes no arguments')
			return svc.requestClScopeStop()
		case 'cl.stop.release':
			if (Object.keys(a).length !== 1 || typeof a.generation !== 'string') throw new SignerError(ErrorCode.INVALID_PARAMS, 'exact CL stop generation required')
			return svc.releaseClScopeStop(a.generation)
		case 'client.disable':
			return svc.setClientDisabled(String(a.name), true)
		case 'client.enable':
			return svc.setClientDisabled(String(a.name), false)
		case 'gas.status':
			return svc.gasKeeper.status()
		case 'gas.run': {
			const refusal = adminGasRunRefusal(a)
			if (refusal) throw new SignerError(ErrorCode.INVALID_PARAMS, 'gas run does not accept a caller or a target')
			// An operator event: held cluster top-ups get one attempt at once, even inside the sweep window. It runs before the enabled check, because
			// the cluster top-up switch is a separate setting, and a disabled switch refuses each attempt itself.
			svc.gasKeeper.retryClusterHoldsNow()
			if (svc.config.gasKeeper.enabled !== true) throw new SignerError(ErrorCode.POLICY_DENIED, 'gas keeper is disabled')
			await svc.gasKeeper.runOnce()
			return svc.gasKeeper.status()
		}
		case 'tx.list':
			return svc.txm.recent(Number(a.limit ?? 20)).map(({ raw: _r, data: _d, ...rest }) => rest)
		case 'compromised.list':
			return svc.compromisedList()
		case 'denied.list':
			return svc.deniedList()
		case 'pm.oneshot.status':
			return svc.pmOneShotStatus()
		case 'pm.oneshot.vdr-gas-0.1': {
			const ownerPassword = typeof a.ownerPassword === 'string' ? a.ownerPassword : typeof a.password === 'string' ? a.password : ''
			delete a.ownerPassword
			delete a.password
			if (!ownerPassword) throw new SignerError(ErrorCode.INVALID_PARAMS, 'ownerPassword required for pm oneshot')
			return svc.pmOneShotVdrGas0_1(ownerPassword)
		}
		case 'pm.oneshot.abort-unsent': {
			const ownerPassword = typeof a.ownerPassword === 'string' ? a.ownerPassword : typeof a.password === 'string' ? a.password : ''
			delete a.ownerPassword
			delete a.password
			if (!ownerPassword) throw new SignerError(ErrorCode.INVALID_PARAMS, 'ownerPassword required for pm oneshot')
			return svc.pmOneShotAbortUnsent(ownerPassword)
		}
		default:
			throw new SignerError(ErrorCode.METHOD_NOT_FOUND, `unknown command ${cmd}`)
	}
}
