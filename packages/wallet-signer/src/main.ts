#!/usr/bin/env node
import './noWebSocket'
import { createGuardedClIngress, type GuardedClIngress } from './clPaymentIngress'
import { mkdirSync } from 'node:fs'
import { startAdminFromConfig } from './adminServer'
import { assertAuditDir, assertStorage, loadConfig, storeDirOf, type Config } from './config'
import { makeListenerSink, startRpcServers } from './rpcServer'
import { SignerService } from './service'

function argValue(flag: string): string | undefined {
	const i = process.argv.indexOf(flag)
	return i >= 0 ? process.argv[i + 1] : undefined
}

function main(): void {
	const configPath = argValue('--config') ?? process.env.WALLET_SIGNER_CONFIG ?? '/etc/wallet-signer/config.json'
	let config: Config
	try {
		config = loadConfig(configPath)
		// Mount, store directory and migration checks. Refuses to start on a wrong volume or a half-migrated store.
		assertStorage(config)
		// Checked only, never created: a missing audit directory refuses to start.
		assertAuditDir(config)
	} catch (e) {
		process.stderr.write(`[wallet-signer] refusing to start: ${e instanceof Error ? e.message : String(e)}\n`)
		process.exit(1)
	}
	mkdirSync(config.dataDir, { recursive: true, mode: 0o700 })
	// With requireMountPoint the store must already exist (assertStoreDir never creates it); otherwise create the dev store dir.
	if (!config.requireMountPoint) mkdirSync(storeDirOf(config), { recursive: true, mode: 0o700 })
	let clIngress: GuardedClIngress | undefined
	if (config.rpc.clPaymentTls) {
		try { clIngress = createGuardedClIngress(config.rpc.clPaymentTls) }
		catch { process.stderr.write('[wallet-signer] CL payment listener unavailable: registered request verifier failed to load\n') }
	}
	const svc = new SignerService(config, undefined, clIngress)
	const admin = startAdminFromConfig(svc, config)
	// Defer both CL ingress listeners until the configured usable wallet count is reached.
	const rpc = startRpcServers(svc, config.rpc, makeListenerSink(svc), { deferClListeners: true })
	svc.start()
	process.stdout.write(`[wallet-signer] started LOCKED; admin=${config.adminSocket} tls=${config.rpc.tls ? `${config.rpc.tls.host}:${config.rpc.tls.port}` : 'off'} proxied=${describeProxied(config.rpc.proxied)}\n`)
	const shutdown = (sig: string) => {
		process.stdout.write(`[wallet-signer] ${sig}: locking and exiting\n`)
		svc.stop()
		admin.close()
		for (const s of rpc) s.close()
		setTimeout(() => process.exit(0), 200).unref()
	}
	process.on('SIGTERM', () => shutdown('SIGTERM'))
	process.on('SIGINT', () => shutdown('SIGINT'))
	process.on('uncaughtException', (e) => {
		process.stderr.write(`[wallet-signer] uncaught: ${e instanceof Error ? e.message : String(e)}\n`)
	})
}

function describeProxied(p: Config['rpc']['proxied']): string {
	if (!p) return 'off'
	return p.path ? `unix:${p.path}` : `${p.host}:${p.port}`
}

main()
