/**
 * Settlement refusal reasons, the in-memory failure record of a parent, and the status proof answer. The ledger cases call the admission ledger
 * directly; the answer cases use a real unlocked service, with its chain endpoint closed so any chain read would fail at once.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { AbiCoder, Interface, keccak256 } from 'ethers'
import { ClAdmission, clJobFingerprint, clJobSourceRows, clParentFailureReason, clSourceRows, initializeClAdmission } from '../src/clAdmission'
import { loadConfig } from '../src/config'
import { ErrorCode, SignerError, denied } from '../src/errors'
import { HdRoot, mnemonicToEntropyBytes, newMnemonic } from '../src/hd'
import type { GuardedClIngress } from '../src/clPaymentIngress'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, saveRegistry, signRegistry } from '../src/registry'
import { SignerService } from '../src/service'
import { createVaultJson } from '../src/vault'

const CLIENT = 'vdr-payout'
const ARRAY = 'beamio_vdr_payout'
const CHAIN = 224422
const CONTRACT = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const PASSWORD = 'settlement-failures-password-123'
const HASH = `0x${'9'.repeat(64)}`
const iface = new Interface([
	'function settleNodeRewards(uint256[] guardianIds,uint256[] amounts,bytes32[] eventKeys)',
	'function settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])',
])
const contract = '0x' + '12'.repeat(20)
const wallet = '0x' + '13'.repeat(20)
const cnet = 10n ** 18n
const ledgerConfig = { ledgerId: 'c'.repeat(32) }

/** One settlement request on a fixed source set, with its reservation under the claim client. */
function request(blockRows: readonly [number, number, bigint][]) {
	const sources = blockRows.map(([blockNumber, withdrawalIndex]) => ({ blockNumber, withdrawalIndex }))
	const events = sources.map(({ blockNumber, withdrawalIndex }) =>
		keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [blockNumber, withdrawalIndex])))
	const amounts = blockRows.map((row) => row[2])
	const data = iface.encodeFunctionData('settleNodeRewards', [sources.map(() => 5n), amounts, events])
	const digest = keccak256(data)
	return { data, sources, events, reservation: { client: 'claim', paymentKey: `vdr-settle:${digest}`, fingerprint: digest } }
}

/** The parent call and its admitted rows, as the service builds them for an accepted request. */
function admitted(r: ReturnType<typeof request>) {
	const call = { array: 'cl', to: contract, data: r.data, sources: r.sources.map((row) => ({ ...row, beneficiary: wallet })) }
	const parent = { ...r.reservation, fingerprint: clJobFingerprint(call) }
	return { call, parent, rows: clJobSourceRows(call.data, call.sources).rows }
}

/** Creates a fresh ledger in the directory and returns it with its instance identity, so a restart can reopen it. */
function fresh(dir: string) {
	const ledgerInstanceId = initializeClAdmission(dir, ledgerConfig)
	return { ledgerInstanceId, ledger: new ClAdmission(dir, { ...ledgerConfig, ledgerInstanceId }) }
}

/** True only for a POLICY_DENIED refusal carrying this exact reason. */
function hasReason(error: unknown, reason: string): boolean {
	return error instanceof SignerError && error.code === ErrorCode.POLICY_DENIED && (error.data as { reason?: unknown } | undefined)?.reason === reason
}

/** True only for a POLICY_DENIED refusal with this exact reason and a message matching the pattern. */
function refusedAs(error: unknown, reason: string, message: RegExp): boolean {
	return hasReason(error, reason) && message.test((error as SignerError).message)
}

/** The casts the answer cases need: the ledger and the trust flag of the transaction manager. No production path changes. */
type Internals = {
	clAdmission: {
		jobStatus(reservation: unknown): unknown
		noteFailure(reservation: { client: string; paymentKey: string }, reason: string, hash?: string): void
	}
	txm: { clJournalTrusted: boolean }
}

/** A real unlocked service with one array on chain 224422 and the CL pool route, as the service guard tests build it. */
async function service(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cl-settlement-failures-')))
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
	const ledgerId = 'ef'.repeat(16)
	const ledgerInstanceId = initializeClAdmission(dir, { ledgerId })
	const config = {
		dataDir: dir,
		logDir: dir,
		adminSocket: join(dir, 'admin.sock'),
		policyFile: join(dir, 'policy.json'),
		rpc: {},
		// A closed local port: any chain read would fail at once, so an answer that reads the chain could not be produced.
		chains: { [String(CHAIN)]: { rpcUrls: ['http://127.0.0.1:9'] } },
		gasKeeper: { enabled: false, intervalMs: 60000, chains: {} },
		clScopeStop: true,
		clAdmission: { ledgerId, ledgerInstanceId },
		clWithdrawBatch: true,
		clSignerPool: {
			clusterTopUp: false, client: CLIENT, keyArray: ARRAY, contract: CONTRACT, minWallets: 2, maxWallets: 2, growAtPending: 2,
			minGasBalanceWei: '1', maxGrantGasPriceWei: '20000000',
		},
		claimStopObservation: {
			client: CLIENT, array: ARRAY, chainId: CHAIN, projectionFile: join(dir, 'stop.json'), writerLeaseFile: join(dir, 'lease'),
			challengeSocket: join(dir, 'challenge.sock'), expectedUid: process.getuid!(), expectedGid: process.getgid!(),
		},
	}
	writeFileSync(join(dir, 'config.json'), JSON.stringify(config))
	const ingress = { isListening: () => true } as unknown as GuardedClIngress
	svc = new SignerService(loadConfig(join(dir, 'config.json')), undefined, ingress)
	await svc.unlock(PASSWORD)
	return svc
}

/** A parent identity that matches the request pattern of the proof method. */
function parentOf() {
	return { paymentKey: 'vdr-settle:0x' + '11'.repeat(32), requestFingerprint: '0x' + '22'.repeat(32) }
}

test('a malformed source is a format refusal, a bound key is key_conflict, a replayed nonce is policy', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-refusal-reason-'))
	try {
		const { ledger } = fresh(dir)
		const r = request([[100, 50, 2n * cnet], [100, 51, 2n * cnet]])
		assert.throws(() => clSourceRows(r.data, [...r.sources].reverse()), (error: unknown) => refusedAs(error, 'format', /does not bind/))
		assert.throws(() => clSourceRows(r.data, []), (error: unknown) => hasReason(error, 'format'))
		// A source event already reserved by another request is refused as key_conflict at admission.
		const reserved = request([[101, 70, 2n * cnet]])
		assert.equal(ledger.admit(reserved.reservation, clSourceRows(reserved.data, reserved.sources)), 'queued')
		const overlapping = request([[101, 70, cnet]])
		assert.throws(() => ledger.admit(overlapping.reservation, clSourceRows(overlapping.data, overlapping.sources)),
			(error: unknown) => refusedAs(error, 'key_conflict', /already reserved or paid/))
		const first = admitted(r)
		ledger.acceptJob(first.parent, first.call, first.rows)
		const sameKeyOtherContent = { ...first.parent, fingerprint: '0x' + 'ab'.repeat(32) }
		assert.throws(() => ledger.acceptJob(sameKeyOtherContent, first.call, first.rows),
			(error: unknown) => refusedAs(error, 'key_conflict', /already binds a different request/))
		const authentication = { nonce: '0x' + '01'.repeat(16), signedAt: Date.now(), generation: 'g1' }
		const second = admitted(request([[100, 52, 2n * cnet], [100, 53, 2n * cnet]]))
		ledger.acceptJob(second.parent, second.call, second.rows, undefined, authentication)
		const replay = admitted(request([[100, 54, 2n * cnet], [100, 55, 2n * cnet]]))
		assert.throws(() => ledger.acceptJob(replay.parent, replay.call, replay.rows, undefined, authentication),
			(error: unknown) => refusedAs(error, 'policy', /nonce was already used/))
		ledger.close()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('a reverted child is a failure of its parent, recorded with the reverted hash and visible as a held row', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-reverted-failure-'))
	try {
		const { ledger } = fresh(dir)
		const a = admitted(request([[100, 60, 2n * cnet], [100, 61, 2n * cnet]]))
		ledger.acceptJob(a.parent, a.call, a.rows)
		const child = ledger.nextJobs(1)[0]!.job
		ledger.beginSigning(child, wallet, 0)
		ledger.recordSigned(child, wallet, 0, HASH)
		ledger.recordChildReverted(child, wallet, 0, HASH)
		const record = ledger.failureOf(a.parent.client, a.parent.paymentKey)
		assert.deepEqual(record.failures, [HASH])
		assert.equal(record.lastFailure?.reason, 'reverted')
		assert.equal(record.lastFailure?.hash, HASH)
		assert.ok(ledger.jobStatus(a.parent).rows.some((row) => row.status === 'HELD' && row.txHash === HASH))
		ledger.close()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('the failure record keeps ten distinct hashes of a parent and drops the oldest first', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-failure-hashes-'))
	try {
		const { ledger } = fresh(dir)
		const parent = { client: 'claim', paymentKey: 'vdr-settle:0x' + '11'.repeat(32) }
		const hashes = Array.from({ length: 11 }, (_, i) => '0x' + i.toString(16).padStart(64, '0'))
		for (const hash of hashes) ledger.noteFailure(parent, 'broadcast rejected', hash)
		// A repeat of a kept hash is not a new failure hash and does not move it.
		ledger.noteFailure(parent, 'broadcast rejected', hashes[5]!)
		assert.deepEqual(ledger.failureOf(parent.client, parent.paymentKey).failures, hashes.slice(1))
		ledger.close()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('the failure record holds 512 parents, drops the oldest first, and cuts each reason to 200 characters', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-failure-parents-'))
	try {
		const { ledger } = fresh(dir)
		const key = (i: number) => ({ client: 'claim', paymentKey: 'vdr-settle:0x' + i.toString(16).padStart(64, '0') })
		for (let i = 0; i <= 512; i++) ledger.noteFailure(key(i), 'x'.repeat(300))
		assert.deepEqual(ledger.failureOf(key(0).client, key(0).paymentKey), {})
		assert.notDeepEqual(ledger.failureOf(key(1).client, key(1).paymentKey), {})
		assert.equal(ledger.failureOf(key(512).client, key(512).paymentKey).lastFailure?.reason.length, 200)
		ledger.close()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('gas price, rate and budget waits are not failures; only a refusal of the parent is', () => {
	assert.equal(clParentFailureReason(new SignerError(ErrorCode.GAS_PRICE_TOO_HIGH, 'gas price above the ceiling')), undefined)
	assert.equal(clParentFailureReason(new SignerError(ErrorCode.RATE_LIMITED, 'daily budget reached', { preSignWallet: true })), undefined)
	assert.equal(clParentFailureReason(new SignerError(ErrorCode.UPSTREAM, 'node unavailable')), undefined)
	assert.equal(clParentFailureReason(new Error('plain failure')), undefined)
	assert.equal(clParentFailureReason(denied('CL route is closed', { reason: 'stop' })), 'stop')
	assert.equal(clParentFailureReason(denied('CL signer policy must define a positive maximum gas')), 'CL signer policy must define a positive maximum gas')
})

test('a successful send clears the last failure and keeps the hashes; a restart forgets the record', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-failure-clear-'))
	try {
		const { ledgerInstanceId, ledger } = fresh(dir)
		const parent = { client: 'claim', paymentKey: 'vdr-settle:0x' + '11'.repeat(32) }
		ledger.noteFailure(parent, 'broadcast rejected', HASH)
		ledger.clearLastFailure(parent)
		const cleared = ledger.failureOf(parent.client, parent.paymentKey)
		assert.deepEqual(cleared.failures, [HASH])
		assert.equal(cleared.lastFailure, undefined)
		ledger.close()
		const reopened = new ClAdmission(dir, { ...ledgerConfig, ledgerInstanceId })
		assert.deepEqual(reopened.failureOf(parent.client, parent.paymentKey), {})
		reopened.close()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('the proof answers the fixed keys, reports no block field, and answers an unknown parent without a chain read', async (t) => {
	const svc = await service(t)
	const answer = svc.getClPaymentProof(CLIENT, parentOf(), true) as Record<string, unknown>
	assert.deepEqual(Object.keys(answer).sort(), ['admissionVersion', 'paymentKey', 'requestFingerprint', 'rows', 'status'])
	assert.equal(answer.status, 'UNKNOWN')
	assert.deepEqual(answer.rows, [])
	assert.equal(/block/i.test(JSON.stringify(answer)), false)
	assert.throws(() => svc.getClPaymentProof(CLIENT, { paymentKey: 'not-a-key', requestFingerprint: 'x' } as never, true), { code: ErrorCode.INVALID_PARAMS })
})

test('an untrusted journal answers UNKNOWN_UNTRUSTED, and no row of it is optimistic', async (t) => {
	const svc = await service(t)
	const internal = svc as unknown as Internals
	internal.clAdmission.jobStatus = () => ({ status: 'SETTLED', rows: [{ eventKey: '0x01', status: 'PAID', txHash: '0x' + 'cc'.repeat(32) }] })
	const trusted = svc.getClPaymentProof(CLIENT, parentOf(), true) as { status: string; rows: unknown[] }
	assert.equal(trusted.status, 'SETTLED')
	internal.txm.clJournalTrusted = false
	const untrusted = svc.getClPaymentProof(CLIENT, parentOf(), true) as { status: string; rows: unknown[] }
	assert.equal(untrusted.status, 'UNKNOWN_UNTRUSTED')
	assert.deepEqual(untrusted.rows, [{ eventKey: '0x01', status: 'UNKNOWN' }])
})

test('an answer over 15 KB fails closed as proof_too_large, and an answer under the bound is returned whole', async (t) => {
	const svc = await service(t)
	const internal = svc as unknown as Internals
	const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ eventKey: '0x' + i.toString(16).padStart(64, '0'), status: 'PENDING' }))
	internal.clAdmission.jobStatus = () => ({ status: 'PENDING', rows: rows(100) })
	assert.equal((svc.getClPaymentProof(CLIENT, parentOf(), true) as { rows: unknown[] }).rows.length, 100)
	internal.clAdmission.jobStatus = () => ({ status: 'PENDING', rows: rows(400) })
	assert.throws(() => svc.getClPaymentProof(CLIENT, parentOf(), true), (error: unknown) =>
		error instanceof SignerError && error.code === ErrorCode.INTERNAL && (error.data as { reason?: unknown } | undefined)?.reason === 'proof_too_large')
})

test('a held row carries reason reverted only when it has its transaction', async (t) => {
	const svc = await service(t)
	const internal = svc as unknown as Internals
	internal.clAdmission.jobStatus = () => ({ status: 'HELD', rows: [
		{ eventKey: '0x01', status: 'HELD', txHash: HASH },
		{ eventKey: '0x02', status: 'HELD' },
		{ eventKey: '0x03', status: 'PAID', txHash: HASH },
	] })
	const proof = svc.getClPaymentProof(CLIENT, parentOf(), true) as { rows: { reason?: string }[] }
	assert.deepEqual(proof.rows.map((row) => row.reason), ['reverted', undefined, undefined])
})

test('the proof is answered only on the Unix socket', async (t) => {
	const svc = await service(t)
	assert.throws(() => svc.getClPaymentProof(CLIENT, parentOf(), false), { code: ErrorCode.POLICY_DENIED })
})

test('the proof reports the failures of its parent, and the status answer keeps its shape', async (t) => {
	const svc = await service(t)
	const internal = svc as unknown as Internals
	const parent = parentOf()
	internal.clAdmission.noteFailure({ client: CLIENT, paymentKey: parent.paymentKey }, 'broadcast rejected', HASH)
	const proof = svc.getClPaymentProof(CLIENT, parent, true) as { failures?: string[]; lastFailure?: { hash?: string; reason: string } }
	assert.deepEqual(proof.failures, [HASH])
	assert.equal(proof.lastFailure?.reason, 'broadcast rejected')
	assert.equal(proof.lastFailure?.hash, HASH)
	const status = svc.getClPayment(CLIENT, parent, true)
	assert.deepEqual(Object.keys(status).sort(), ['admissionVersion', 'paymentKey', 'requestFingerprint', 'rows', 'status'])
})
