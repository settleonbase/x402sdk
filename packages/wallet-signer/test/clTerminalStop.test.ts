/**
 * Addendum 2208 C.7 (PM-02 ruling): a CL stop ends a waiting terminal wait at once, and a wait that starts after the stop returns
 * at once too. The service is real and unlocked, with no RPC server, no worker and no chain reads. No timer is awaited.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { realpathSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { loadConfig } from '../src/config'
import { HdRoot, mnemonicToEntropyBytes, newMnemonic } from '../src/hd'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, saveRegistry, signRegistry } from '../src/registry'
import { SignerService } from '../src/service'
import { createVaultJson } from '../src/vault'

const CLIENT = 'vdr-payout'
const ARRAY = 'beamio_vdr_payout'
const CHAIN = 224422
const PASSWORD = 'terminal-stop-password-123'
const PAYMENT_KEY = `0x${'b'.repeat(64)}`
const FINGERPRINT = `0x${'c'.repeat(64)}`
const VERSION = 'cl-withdraw-v1'

/** A real SignerService, unlocked, with one array of two keys on chain 224422 and the CL stop switch on. */
async function service(t: TestContext): Promise<{ svc: SignerService }> {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'terminal-stop-')))
	let svc: SignerService | undefined
	t.after(() => {
		svc?.stop()
		rmSync(dir, { recursive: true, force: true })
	})
	const phrase = newMnemonic()
	const hd = HdRoot.fromEntropy(mnemonicToEntropyBytes(phrase))
	const keyring = new Keyring()
	keyring.load(hd, null)
	const body = addArray(emptyRegistry(keyring.pmAddress, keyring.attestorAddress), hd, ARRAY, 2, [CHAIN])
	saveRegistry(join(dir, 'registry.json'), signRegistry(keyring, body))
	keyring.wipe()
	hd.wipe()
	writeFileSync(join(dir, 'vault.json'), await createVaultJson(mnemonicToEntropyBytes(phrase), PASSWORD, 2 ** 12), { mode: 0o600 })
	writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, clients: { [CLIENT]: { arrays: { [ARRAY]: { chains: [CHAIN], maxInflightPerKey: 8, allow: [] } } } } }))
	writeFileSync(join(dir, 'config.json'), JSON.stringify({
		dataDir: dir,
		logDir: dir,
		adminSocket: join(dir, 'admin.sock'),
		policyFile: join(dir, 'policy.json'),
		rpc: {},
		chains: { [String(CHAIN)]: { rpcUrls: ['http://127.0.0.1:9'] } },
		gasKeeper: { enabled: false, intervalMs: 60000, chains: {} },
		clScopeStop: true,
	}))
	svc = new SignerService(loadConfig(join(dir, 'config.json')), undefined, undefined)
	await svc.unlock(PASSWORD)
	// A new scope store starts stopped, and a stopped store answers PENDING/stop to every wait. It is opened here in the durable format
	// the product writes (0600 temp file, then rename), so each case below proves its own reason.
	const temp = join(dir, 'cl-scope-stop', `state-${randomUUID()}.tmp`)
	writeFileSync(temp, JSON.stringify({ generation: randomUUID(), phase: 'open' }), { mode: 0o600 })
	renameSync(temp, join(dir, 'cl-scope-stop', 'state.json'))
	assert.notEqual(svc.clRpcAdmissionGeneration(), null, 'the CL scope is open')
	return { svc }
}

/** Waiters registered and not ended. */
const waiting = (svc: SignerService): number => (svc as unknown as { clTerminalWaiters: { pending: number } }).clTerminalWaiters.pending

const PENDING_STOP = { admissionVersion: VERSION, paymentKey: PAYMENT_KEY, requestFingerprint: FINGERPRINT, status: 'PENDING', reason: 'stop' }
// requestClScopeStop takes the CL scope lock through /usr/bin/flock, which exists on Linux only (the same gate as clRealServiceE2E).
// Tests that need it are 未验 on macOS: they are marked skipped there, not passed.
const LINUX_ONLY = process.platform === 'linux' ? false : 'requires /usr/bin/flock (Linux only): 未验 on this platform'

test('C.7: a CL stop request ends a waiting terminal wait at once with PENDING/stop, and the stop still acquires', { skip: LINUX_ONLY }, async (t) => {
	const { svc } = await service(t)
	svc.setClListenersReady(true)
	const wait = svc.waitClTerminal(CLIENT, PAYMENT_KEY, FINGERPRINT, VERSION)
	assert.equal(waiting(svc), 1, 'the wait is really waiting')
	const status = await svc.requestClScopeStop()
	assert.equal(status.phase, 'acquired')
	assert.deepEqual(await wait, PENDING_STOP)
})

test('C.7: a terminal wait that starts after the stop request returns at once with PENDING/stop and does not wait', { skip: LINUX_ONLY }, async (t) => {
	const { svc } = await service(t)
	svc.setClListenersReady(true)
	await svc.requestClScopeStop()
	assert.deepEqual(await svc.waitClTerminal(CLIENT, PAYMENT_KEY, FINGERPRINT, VERSION), PENDING_STOP)
})

// macOS-runnable: lock() does not take the flock. A wait that is waiting when the service locks ends at once with PENDING/locked.
test('C.7: a waiting terminal wait ends at once with PENDING/locked when the service locks', async (t) => {
	const { svc } = await service(t)
	svc.setClListenersReady(true)
	const wait = svc.waitClTerminal(CLIENT, PAYMENT_KEY, FINGERPRINT, VERSION)
	assert.equal(waiting(svc), 1, 'the wait is really waiting')
	svc.lock()
	assert.deepEqual(await wait, { ...PENDING_STOP, reason: 'locked' })
})

// PM-02 item 6: a run the .catch finalized as STOP (marker 'stop') answers PENDING/stop at once, before any refusal read. The marker
// is set through the service's own helper; the real .catch path is the one that calls the same helper with failureKind STOP.
test('PM-02 item 6: a finalized STOP run answers every waiter at once with PENDING/stop', async (t) => {
	const { svc } = await service(t)
	svc.setClListenersReady(true)
	const internal = svc as unknown as { noteClFinalized(seen: string, marker: 'refused' | 'stop'): void }
	internal.noteClFinalized(CLIENT + '\n' + PAYMENT_KEY, 'stop')
	const started = Date.now()
	const [first, second] = await Promise.all([
		svc.waitClTerminal(CLIENT, PAYMENT_KEY, FINGERPRINT, VERSION),
		svc.waitClTerminal(CLIENT, PAYMENT_KEY, FINGERPRINT, VERSION),
	])
	assert.deepEqual(first, PENDING_STOP)
	assert.deepEqual(second, PENDING_STOP)
	assert.ok(Date.now() - started < 5000, 'both waiters returned at once, not at the deadline')
})

// PM-01 item 3 (macOS-runnable): a finalized run marked 'refused' answers every waiter at once with FAILED/refused. This is what tells
// it apart from a STOP, which answers PENDING/stop with the same no-record state.
test('PM-01 item 3: two waiters of a finalized refused run answer at once with FAILED/refused', async (t) => {
	const { svc } = await service(t)
	svc.setClListenersReady(true)
	const internal = svc as unknown as { noteClFinalized(seen: string, marker: 'refused' | 'stop'): void }
	internal.noteClFinalized(CLIENT + '\n' + PAYMENT_KEY, 'refused')
	// This fixture has no CL admission ledger, so its gas-refusal state reads 'unknown', which is never terminal. Here it is known and open.
	;(svc as unknown as { txm: { clWithdrawGasRefusalState: () => string } }).txm.clWithdrawGasRefusalState = () => 'open'
	const started = Date.now()
	const [first, second] = await Promise.all([
		svc.waitClTerminal(CLIENT, PAYMENT_KEY, FINGERPRINT, VERSION),
		svc.waitClTerminal(CLIENT, PAYMENT_KEY, FINGERPRINT, VERSION),
	])
	const refused = { admissionVersion: VERSION, paymentKey: PAYMENT_KEY, requestFingerprint: FINGERPRINT, status: 'FAILED', reason: 'refused' }
	assert.deepEqual(first, refused)
	assert.deepEqual(second, refused)
	assert.ok(Date.now() - started < 5000, 'both waiters returned at once, not at the deadline')
})

// PM-01 item 2 (macOS-runnable): an earlier attempt's reverted record with a STOP marker answers PENDING/stop, not FAILED/reverted.
// The journal read is stubbed to a trusted reverted record of the same request; nothing is written.
test('PM-01 item 2: a reverted record of an earlier attempt with a STOP marker answers PENDING/stop', async (t) => {
	const { svc } = await service(t)
	svc.setClListenersReady(true)
	const txm = (svc as unknown as { txm: { clWithdrawRecord: (client: string, key: string) => unknown } }).txm
	txm.clWithdrawRecord = () => ({ trusted: true, record: { status: 'reverted', client: CLIENT, idempotencyKey: PAYMENT_KEY, clPaymentFingerprint: FINGERPRINT } })
	;(svc as unknown as { noteClFinalized(seen: string, marker: 'refused' | 'stop'): void }).noteClFinalized(CLIENT + '\n' + PAYMENT_KEY, 'stop')
	assert.deepEqual(await svc.waitClTerminal(CLIENT, PAYMENT_KEY, FINGERPRINT, VERSION), PENDING_STOP)
})
