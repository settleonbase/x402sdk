import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { normalizeClSignerPoolConfig } from '../src/clSignerPool'
import { loadConfig } from '../src/config'
import { HdRoot, mnemonicToEntropyBytes, newMnemonic } from '../src/hd'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, saveRegistry, signRegistry } from '../src/registry'
import { SignerService } from '../src/service'
import { createVaultJson } from '../src/vault'

const PASSWORD = 'p5-audit-test-password'

test('omitted pool config stays optional and invalid configured pools fail closed', () => {
	assert.equal(normalizeClSignerPoolConfig(undefined), undefined)
	assert.throws(() => normalizeClSignerPoolConfig({
		client: 'vdr-payout', keyArray: 'cl_pool', contract: '0x0000000000000000000000000000000000000040',
		maxWallets: 8, growAtPending: 2, minGasBalanceWei: '1000000000000000', maxGrantGasPriceWei: '30000000',
	}), /minWallets/)
	const configured = normalizeClSignerPoolConfig({
		client: 'vdr-payout', keyArray: 'cl_pool', contract: '0x0000000000000000000000000000000000000040',
		minWallets: 2, maxWallets: 8, growAtPending: 2, minGasBalanceWei: '1000000000000000', maxGrantGasPriceWei: '30000000',
	})
	assert.equal(configured?.minWallets, 2)
})

test('real unlock audits an active non-CL signing line without rejecting it', async (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cl-p5-not-configured-')))
	let svc: SignerService | undefined
	t.after(() => { svc?.stop(); rmSync(dir, { recursive: true, force: true }) })
	const phrase = newMnemonic()
	const entropy = mnemonicToEntropyBytes(phrase)
	const hd = HdRoot.fromEntropy(entropy)
	const keyring = new Keyring()
	keyring.load(hd, null)
	const registry = addArray(emptyRegistry(keyring.pmAddress, keyring.attestorAddress), hd, 'oracle_signing', 1, [224422])
	saveRegistry(join(dir, 'registry.json'), signRegistry(keyring, registry))
	keyring.wipe()
	hd.wipe()
	writeFileSync(join(dir, 'vault.json'), await createVaultJson(entropy, PASSWORD, 2 ** 12), { mode: 0o600 })
	writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, clients: {} }))
	writeFileSync(join(dir, 'config.json'), JSON.stringify({
		dataDir: dir, logDir: dir, adminSocket: join(dir, 'admin.sock'), policyFile: join(dir, 'policy.json'),
		rpc: {}, chains: { '224422': { rpcUrls: ['http://127.0.0.1:9'] } },
		gasKeeper: { enabled: false, intervalMs: 60_000, chains: {} },
	}))
	svc = new SignerService(loadConfig(join(dir, 'config.json')))
	await svc.unlock(PASSWORD)
	const audit = readFileSync(join(dir, 'audit.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { event?: string; array?: string })
	assert.equal(audit.some((event) => event.event === 'line.minWallets:not-configured' && event.array === 'oracle_signing'), true)
	assert.equal(svc.state, 'unlocked')
})
