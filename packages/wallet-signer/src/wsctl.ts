#!/usr/bin/env node
/**
 * wsctl — admin CLI for wallet-signer. Run on the signer host after SSH login, as a member of the
 * wsadmin group. Passwords and mnemonic words are read from /dev/tty with echo off: never from
 * argv or environment.
 */
// @qa-begin
// `--password-stdin` exists for automation/tests only (QA variant; stripped from the formal build).
// @qa-end
import './noWebSocket'
import { openSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { connect } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { ReadStream, WriteStream } from 'node:tty'
import { randomInt } from 'node:crypto'
import { assertDataMount, loadConfig, paths } from './config'
import { bindClAdmissionInstance, ClAdmission, initializeClAdmission, readClAdmissionSetup } from './clAdmission'
import { isValidMnemonic, mnemonicToEntropyBytes, newMnemonic } from './hd'
import { createVaultJson, openVault } from './vault'

const argv = process.argv.slice(2)
function flag(name: string): boolean {
	const i = argv.indexOf(name)
	if (i >= 0) argv.splice(i, 1)
	return i >= 0
}
function opt(name: string): string | undefined {
	const i = argv.indexOf(name)
	if (i < 0) return undefined
	const v = argv[i + 1]
	argv.splice(i, 2)
	return v
}

// Every option this build accepts. main() refuses any other token that starts with "--" before a command runs.
const KNOWN_OPTIONS = new Set([
	'--config',
	'--socket',
	'--restore',
	'--confirm-signer-stopped',
	'--confirm-no-prior-cl-obligations',
	'--checkpoint',
	'--request-id',
	'--count',
	'--chains',
	'--limit',
	'--help',
	// @qa-begin
	'--password-stdin',
	'--unsafe-test-init',
	// @qa-end
])

const configPath = opt('--config') ?? process.env.WALLET_SIGNER_CONFIG ?? '/etc/wallet-signer/config.json'
// @qa-begin
const passwordStdin = flag('--password-stdin')
// @qa-end

function tty(): { input: ReadStream; output: WriteStream } {
	const fd = openSync('/dev/tty', 'r+')
	return { input: new ReadStream(fd), output: new WriteStream(fd) }
}

/** Reads one line from the terminal with echo off. */
function readHidden(prompt: string): Promise<string> {
	const { input, output } = tty()
	output.write(prompt)
	input.setRawMode(true)
	input.setEncoding('utf8')
	return new Promise((resolve, reject) => {
		let value = ''
		const onData = (s: string) => {
			for (const ch of s) {
				if (ch === '\r' || ch === '\n') {
					input.setRawMode(false)
					input.removeListener('data', onData)
					input.destroy()
					output.write('\n')
					output.destroy()
					return resolve(value)
				}
				if (ch === '\u0003') {
					input.setRawMode(false)
					input.destroy()
					output.write('\n')
					return reject(new Error('cancelled'))
				}
				if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1)
				else value += ch
			}
		}
		input.on('data', onData)
	})
}

function ttyWrite(text: string): void {
	const { output, input } = tty()
	output.write(text)
	output.destroy()
	input.destroy()
}

// @qa-begin
async function readStdinLine(): Promise<string> {
	const chunks: Buffer[] = []
	for await (const c of process.stdin) chunks.push(c as Buffer)
	return Buffer.concat(chunks).toString('utf8').split('\n')[0]!.replace(/\r$/, '')
}
// @qa-end

async function readPassword(prompt: string): Promise<string> {
	// @qa-begin
	if (passwordStdin) return readStdinLine()
	// @qa-end
	return readHidden(prompt)
}

function admin(socketPath: string, cmd: string, args: Record<string, unknown> = {}): Promise<{ ok: boolean; result?: unknown; error?: string; code?: number; data?: unknown }> {
	return new Promise((resolve, reject) => {
		const sock = connect(socketPath)
		let buf = ''
		sock.setEncoding('utf8')
		sock.on('connect', () => sock.write(`${JSON.stringify({ cmd, args })}\n`))
		sock.on('data', (d: string) => {
			buf += d
			const nl = buf.indexOf('\n')
			if (nl >= 0) {
				sock.end()
				resolve(JSON.parse(buf.slice(0, nl)))
			}
		})
		sock.on('error', reject)
	})
}

function print(v: unknown): void {
	process.stdout.write(`${JSON.stringify(v, null, 2)}\n`)
}

async function cmdInit(): Promise<void> {
	const cfg = loadConfig(configPath)
	// Never write a vault to the root disk because the encrypted volume is not mounted yet.
	assertDataMount(cfg)
	const vaultPath = paths(cfg).vault
	if (existsSync(vaultPath)) throw new Error(`vault already exists at ${vaultPath}; refusing to overwrite`)
	const restore = flag('--restore')
	let phrase: string
	// @qa-begin
	if (flag('--unsafe-test-init')) {
		if (!cfg.allowUnsafeTestInit) throw new Error('--unsafe-test-init needs allowUnsafeTestInit in config (tests only)')
		phrase = newMnemonic()
		process.stderr.write('WARNING: test vault, mnemonic never shown and not recoverable\n')
	} else
	// @qa-end
	if (restore) {
		phrase = (await readHidden('Enter the 24 words separated by spaces (hidden): ')).trim().toLowerCase().replace(/\s+/g, ' ')
		if (!isValidMnemonic(phrase)) throw new Error('invalid mnemonic')
	} else {
		phrase = newMnemonic()
		const words = phrase.split(' ')
		const lines = words.map((w, i) => `${String(i + 1).padStart(2, ' ')}. ${w}`)
		const cols = [lines.slice(0, 8), lines.slice(8, 16), lines.slice(16, 24)]
		let table = ''
		for (let r = 0; r < 8; r++) table += cols.map((c) => (c[r] ?? '').padEnd(20)).join('') + '\n'
		ttyWrite(`\nWrite these 24 words on paper. They are shown once and never stored in clear.\n\n${table}\n`)
		await readHidden('Press Enter when written down (the screen will be cleared)...')
		ttyWrite('\x1b[2J\x1b[3J\x1b[H')
		const picks = new Set<number>()
		while (picks.size < 3) picks.add(randomInt(0, 24))
		for (const i of [...picks].sort((a, b) => a - b)) {
			const w = (await readHidden(`Word #${i + 1}: `)).trim().toLowerCase()
			if (w !== words[i]) throw new Error('word check failed; nothing written, run init again')
		}
	}
	let password: string
	// @qa-begin
	if (passwordStdin) password = await readStdinLine()
	else
	// @qa-end
	{
		password = await readHidden('New vault password (min 12 chars, hidden): ')
		const again = await readHidden('Repeat password: ')
		if (again !== password) throw new Error('passwords differ')
	}
	const entropy = mnemonicToEntropyBytes(phrase)
	phrase = ''
	const json = await createVaultJson(entropy, password, cfg.scryptN)
	entropy.fill(0)
	writeFileSync(vaultPath, json, { mode: 0o600, flag: 'wx' })
	const address = JSON.parse(json).address as string
	print({ vault: vaultPath, pm: `0x${address.replace(/^0x/, '')}`, scryptN: cfg.scryptN, next: 'start the service and run: wsctl unlock' })
}

async function cmdVerifyVault(): Promise<void> {
	const cfg = loadConfig(configPath)
	const json = readFileSync(paths(cfg).vault, 'utf8')
	const pw = await readPassword('Vault password (hidden): ')
	const v = await openVault(json, pw)
	v.entropy.fill(0)
	print({ ok: true, pm: v.pmAddress })
}

function requireOfflineClConfirmation(): void {
	if (!flag('--confirm-signer-stopped')) throw new Error('CL ledger setup requires --confirm-signer-stopped')
}

function printClIdentityHandoff(status: string, cfg: ReturnType<typeof loadConfig>, ledgerInstanceId: string): void {
	const ledgerId = cfg.clAdmission?.ledgerId
	print({
		status,
		ledgerId,
		ledgerInstanceId,
		configPath,
		configUpdate: { clAdmission: { ledgerId, ledgerInstanceId } },
		removeLegacyFields: ['clAdmission.firstSourceBlock','clAdmission.checkpointSha256'],
		next: 'replace clAdmission with this exact object in the protected config, read it back, then run cl-verify-instance before starting the signer',
	})
}

async function cmdClInit(): Promise<void> {
	const cfg = loadConfig(configPath)
	assertDataMount(cfg)
	const admission = cfg.clAdmission
	if (!admission) throw new Error('cl-init requires clAdmission.ledgerId in the protected config')
	if (admission.ledgerInstanceId || admission.firstSourceBlock !== undefined || admission.checkpointSha256 !== undefined) {
		throw new Error('cl-init is only for a new ledger config with ledgerId and no legacy binding')
	}
	if (!flag('--confirm-no-prior-cl-obligations')) throw new Error('cl-init requires explicit confirmation that no prior CL payment or inflight exists')
	requireOfflineClConfirmation()
	let instanceId: string
	try {
		instanceId = initializeClAdmission(cfg.dataDir, { ledgerId: admission.ledgerId })
		printClIdentityHandoff('initialized-new-ledger', cfg, instanceId)
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error
		const existing = readClAdmissionSetup(cfg.dataDir, admission.ledgerId)
		if (existing.provisioningState !== 'ready-new') throw new Error('CL database exists in a different or incomplete initialization state; use its matching offline recovery command')
		printClIdentityHandoff('existing-init-config-handoff-pending', cfg, existing.ledgerInstanceId)
	}
}

async function cmdClBindInstance(): Promise<void> {
	const cfg = loadConfig(configPath)
	assertDataMount(cfg)
	const admission = cfg.clAdmission
	if (!admission || admission.ledgerInstanceId || admission.firstSourceBlock === undefined) {
		throw new Error('cl-bind-instance requires an unbound legacy config with ledgerId and firstSourceBlock')
	}
	requireOfflineClConfirmation()
	const instanceId = bindClAdmissionInstance(cfg.dataDir, admission)
	printClIdentityHandoff('bound-existing-ledger', cfg, instanceId)
}

async function cmdClImportCheckpoint(): Promise<void> {
	const cfg = loadConfig(configPath)
	assertDataMount(cfg)
	const admission = cfg.clAdmission
	const checkpointPath = opt('--checkpoint')
	if (!admission || admission.ledgerInstanceId || admission.firstSourceBlock === undefined || !admission.checkpointSha256 ||
		!checkpointPath || !isAbsolute(checkpointPath)) {
		throw new Error('cl-import-checkpoint requires a protected legacy ledgerId/floor/checkpoint SHA and absolute --checkpoint path')
	}
	requireOfflineClConfirmation()
	const document = readFileSync(checkpointPath)
	let setup: { ledgerInstanceId: string; provisioningState: string }
	const dbPath = join(cfg.dataDir, 'cl-admission.sqlite')
	if (!existsSync(dbPath)) {
		const ledgerInstanceId = initializeClAdmission(cfg.dataDir, { ledgerId: admission.ledgerId }, 'import-pending')
		setup = { ledgerInstanceId, provisioningState: 'pending-import' }
	} else {
		setup = readClAdmissionSetup(cfg.dataDir, admission.ledgerId)
	}
	if (setup.provisioningState !== 'pending-import' && setup.provisioningState !== 'ready-imported') {
		throw new Error('CL store is not in the explicit checkpoint-import state; refusing to overwrite it')
	}
	const importer = new ClAdmission(cfg.dataDir, { ledgerId: admission.ledgerId, ledgerInstanceId: setup.ledgerInstanceId }, 'import')
	try { importer.importCheckpoint(admission, document) } finally { importer.close() }
	const committed = readClAdmissionSetup(cfg.dataDir, admission.ledgerId)
	if (committed.provisioningState !== 'ready-imported') throw new Error('CL checkpoint import did not reach a committed state')
	print({ status: 'checkpoint-imported', checkpointSha256: admission.checkpointSha256, provisioningState: committed.provisioningState })
	printClIdentityHandoff('imported-legacy-ledger', cfg, committed.ledgerInstanceId)
}

async function cmdClVerifyInstance(): Promise<void> {
	const cfg = loadConfig(configPath)
	assertDataMount(cfg)
	const admission = cfg.clAdmission
	if (!admission?.ledgerInstanceId) throw new Error('cl-verify-instance requires the protected config instance binding')
	const state = readClAdmissionSetup(cfg.dataDir, admission.ledgerId)
	if (!['ready-new','ready-imported','ready-bound'].includes(state.provisioningState)) throw new Error('CL ledger initialization or migration is incomplete')
	const observed = state.ledgerInstanceId
	if (observed !== admission.ledgerInstanceId) throw new Error('CL configured and on-disk instance bindings do not match')
	print({ status: 'instance-binding-match', ledgerId: admission.ledgerId, ledgerInstanceId: observed, database: join(cfg.dataDir, 'cl-admission.sqlite') })
}

async function main(): Promise<void> {
	// Refused before any command runs: no passphrase is read, no vault is created, no data directory is written.
	const refused = argv.find((token) => token.startsWith('--') && !KNOWN_OPTIONS.has(token))
	if (refused !== undefined) throw new Error(`unknown option: ${refused}`)
	const socketOverride = opt('--socket')
	const sock = () => socketOverride ?? loadConfig(configPath).adminSocket
	// --help anywhere on the command line prints the usage and runs no command: no passphrase is read, no data is written.
	const [cmd, sub, ...rest] = argv.includes('--help') ? ['--help'] : argv
	const call = async (c: string, args: Record<string, unknown> = {}) => {
		const r = await admin(sock(), c, args)
		if (!r.ok) {
			process.stderr.write(`error ${r.code ?? ''}: ${r.error}\n`)
			if (r.data) print(r.data)
			process.exitCode = 1
			return
		}
		print(r.result)
	}
	switch (cmd) {
		case 'init':
			return cmdInit()
		case 'cl-init':
			return cmdClInit()
		case 'cl-bind-instance':
			return cmdClBindInstance()
		case 'cl-import-checkpoint':
			return cmdClImportCheckpoint()
		case 'cl-verify-instance':
			return cmdClVerifyInstance()
		case 'verify-vault':
			return cmdVerifyVault()
		case 'status':
			return call('status')
		case 'unlock': {
			const password = await readPassword('Vault password (hidden): ')
			return call('unlock', { password })
		}
		case 'lock':
			return call('lock')
		case 'array': {
			if (sub === 'list' || !sub) return call('array.list')
			const name = rest[0]
			if (!name) throw new Error('array name required')
			const requestId = opt('--request-id')
			if (!requestId) throw new Error('array mutations require a stable --request-id')
			if (sub === 'add') {
				const count = Number(opt('--count') ?? 1)
				const chains = (opt('--chains') ?? '224422').split(',').map(Number)
				return call('array.add', { name,count,chains,requestId })
			}
			if (sub === 'grow') return call('array.grow', { name,count:Number(opt('--count')),requestId })
			if (sub === 'rotate') return call('array.rotate',{name,requestId})
			throw new Error(`unknown array command ${sub}`)
		}
		case 'policy':
			return call('policy.reload')
		case 'client':
			if (!rest[0] && !sub) throw new Error('client disable|enable <name>')
			return call(sub === 'enable' ? 'client.enable' : 'client.disable', { name: rest[0] })
		case 'gas':
			return call(sub === 'run' ? 'gas.run' : 'gas.status')
		case 'tx':
			return call('tx.list', { limit: Number(opt('--limit') ?? 20) })
		case 'denied':
			return call('denied.list')
		case 'compromised':
			return call('compromised.list')
		case 'pm': {
			if (sub === 'oneshot-status' || sub === 'status') return call('pm.oneshot.status')
			if (sub === 'oneshot-vdr-gas-0.1') {
				const ownerPassword = await readPassword('Project-owner vault password for PM oneshot (hidden): ')
				return call('pm.oneshot.vdr-gas-0.1', { ownerPassword })
			}
			if (sub === 'oneshot-abort-unsent') {
				const ownerPassword = await readPassword('Project-owner vault password for PM oneshot (hidden): ')
				return call('pm.oneshot.abort-unsent', { ownerPassword })
			}
			throw new Error('pm oneshot-status | oneshot-vdr-gas-0.1 | oneshot-abort-unsent')
		}
		case '--help':
		default:
			process.stdout.write(
				[
					'usage: wsctl [--config path] <command>',
					'  --help                        print this usage; no command runs and no passphrase is read',
					'  init [--restore]              create the vault (shows 24 words once)',
					'  cl-init --confirm-no-prior-cl-obligations --confirm-signer-stopped',
					'  cl-bind-instance --confirm-signer-stopped (legacy ledger only)',
					'  cl-import-checkpoint --checkpoint <absolute path> --confirm-signer-stopped',
					'  cl-verify-instance (read-only protected-config/database binding check)',
					'  verify-vault                  offline: decrypt vault, print PM address',
					'  status | unlock | lock',
					'  array list | add <name> --count N --chains 224422 | grow <name> --count N | rotate <name>',
					'  policy reload | client disable|enable <name>',
					'  gas status | gas run | tx list [--limit N] | denied | compromised',
					'  pm oneshot-status | oneshot-vdr-gas-0.1 | oneshot-abort-unsent',
					'',
				].join('\n'),
			)
	}
}

main().catch((e: unknown) => {
	process.stderr.write(`wsctl: ${e instanceof Error ? e.message : String(e)}\n`)
	process.exit(1)
})
