/**
 * Settlement refusal reasons, the in-memory failure record of a parent, the status proof answer and the background STOP waits. The ledger cases
 * call the admission ledger directly; the service cases use a real unlocked service, with its chain endpoint closed so any chain read would fail at once.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { AbiCoder, Interface, keccak256 } from 'ethers'
import { CL_JOB_VERSION, ClAdmission, clJobFingerprint, clJobSourceRows, clParentFailureReason, clSourceRows, initializeClAdmission } from '../src/clAdmission'
import { loadConfig } from '../src/config'
import { ErrorCode, SignerError, denied } from '../src/errors'
import { HdRoot, mnemonicToEntropyBytes, newMnemonic } from '../src/hd'
import type { GuardedClIngress } from '../src/clPaymentIngress'
import type { ScopeWork } from '../src/clScopeStop'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, saveRegistry, signRegistry } from '../src/registry'
import { SignerService } from '../src/service'
import { createVaultJson } from '../src/vault'
import { classifyClWithdrawFailure } from '../src/clWithdrawAdmission'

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

/** One guarded settlement request on a fixed source set. Each source carries the beneficiary the calldata binds it to. */
function guardedRequest(blockRows: readonly [number, number, bigint][]) {
	const sources = blockRows.map(([blockNumber, withdrawalIndex]) => ({ blockNumber, withdrawalIndex, beneficiary: wallet }))
	const events = sources.map(({ blockNumber, withdrawalIndex }) =>
		keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [blockNumber, withdrawalIndex])))
	const data = iface.encodeFunctionData('settleNodeRewardsGuarded', [sources.map(() => 5n), blockRows.map((row) => row[2]), events, sources.map(() => wallet)])
	return { data, sources, idempotencyKey: `vdr-settle:${keccak256(data)}` }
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

/** The reason of a POLICY_DENIED refusal. Any other error comes back as itself, so a wrong code fails the comparison. */
function reasonOfRefusal(error: unknown): unknown {
	if (!(error instanceof SignerError) || error.code !== ErrorCode.POLICY_DENIED) return error
	return (error.data as { reason?: unknown } | undefined)?.reason
}

/** A scope work object that runs each effect at once: these fixtures have no durable scope. */
const passThroughWork = { effect: (_key: string, run: () => unknown) => run() } as unknown as ScopeWork

function getPaymentProof<T>(svc: SignerService, client: string, params: { paymentKey: unknown; requestFingerprint: unknown }, trusted: boolean): T {
	return svc.getClPaymentProof(client,params,trusted) as T
}

/**
 * The casts the cases need: the ledger, the transaction manager, the policy and the service internals a case replaces or drives. No production
 * path changes; each replacement is local to one service instance.
 */
type Internals = {
	clAdmission: {
		acceptJob(reservation: unknown, call: unknown, rows: unknown): void
		nextJobs(limit: number): { sequence: number; job: { client: string; paymentKey: string; fingerprint: string; childId: string } }[]
		jobStatus: (reservation: unknown) => { status: string; rows: { eventKey: string; status: string; txHash?: string }[] }
		failureOf(client: string, paymentKey: string): { failures?: string[]; lastFailure?: { hash?: string; reason: string; at?: number } }
		noteFailure(reservation: { client: string; paymentKey: string }, reason: string, hash?: string): void
		noteRevertedHash(reservation: { client: string; paymentKey: string }, hash: string): void
	}
	txm: { clJournalTrusted: boolean; getTrustedTransaction(client: string, key: string): unknown }
	policy: { grant(client: string, array: string, chainId?: number): unknown; checkCall(request: unknown, lists: unknown): unknown }
	hasGuardedClPolicy(): boolean
	takeRate(client: string, array: string, rate?: unknown): void
	openClStop(request: unknown, forSigning?: boolean): unknown
	runClChild(job: unknown, work: unknown): Promise<unknown>
	sendClChild(job: unknown, plan: unknown): Promise<void>
	dispatchClJobs(): void
	clWorker: unknown
	clCluster: { run(id: string, send: (wallet: string, lease: { occupy(): void }) => Promise<void>): Promise<void>; wake(): void }
	clActiveChildren: Set<string>
	clStop: { withWork(scope: unknown, run: (work: unknown) => Promise<unknown>): Promise<unknown> }
	audit: { write(event: unknown): void }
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

/**
 * A service for the acceptance and background cases. The guarded settlement shape is switched on for it, because the fixture policy has no
 * guarded rule; each case replaces only the single check it exercises.
 */
async function routed(t: TestContext) {
	const svc = await service(t)
	const internal = svc as unknown as Internals
	internal.hasGuardedClPolicy = () => true
	return { svc, internal }
}

/** A parent identity that matches the request pattern of the proof method. */
function parentOf() {
	return { paymentKey: 'vdr-settle:0x' + '11'.repeat(32), requestFingerprint: '0x' + '22'.repeat(32) }
}

/** Accepts one guarded settlement into the service's own ledger, as the service does, and returns its queued child. */
function queuedJob(internal: Internals, r: ReturnType<typeof guardedRequest>) {
	const call = { array: ARRAY, to: CONTRACT, data: r.data, sources: r.sources }
	const parent = { client: CLIENT, paymentKey: r.idempotencyKey, fingerprint: clJobFingerprint(call) }
	internal.clAdmission.acceptJob(parent, call, clJobSourceRows(call.data, call.sources).rows)
	const picked = internal.clAdmission.nextJobs(100).find(({ job }) => job.paymentKey === parent.paymentKey)
	assert.ok(picked, `queued child for ${parent.paymentKey} is present`)
	return picked.job
}

/** Runs the service's background dispatch once, with a stand-in worker, a stand-in scope and a recorder of audit events, then waits for the child to finish. */
async function dispatchOnce(internal: Internals): Promise<unknown[]> {
	internal.clWorker = setInterval(() => undefined, 60_000)
	internal.clStop = { withWork: async (_scope, run) => run(passThroughWork) }
	const events: unknown[] = []
	const write = internal.audit.write.bind(internal.audit)
	internal.audit.write = (event) => {
		events.push(event)
		write(event)
	}
	internal.dispatchClJobs()
	for (let i = 0; i < 400 && internal.clActiveChildren.size > 0; i++) await new Promise((done) => setTimeout(done, 5))
	return events
}

test('a malformed source is a format refusal, a zero amount is a format refusal, a bound key is key_conflict, a replayed nonce is policy', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-refusal-reason-'))
	try {
		const { ledger } = fresh(dir)
		const r = request([[100, 50, 2n * cnet], [100, 51, 2n * cnet]])
		assert.throws(() => clSourceRows(r.data, [...r.sources].reverse()), (error: unknown) => refusedAs(error, 'format', /does not bind/))
		assert.throws(() => clSourceRows(r.data, []), (error: unknown) => hasReason(error, 'format'))
		// A row whose amount is zero is a format refusal of the request, as any other content check is.
		const zero = request([[100, 80, 0n], [100, 81, 2n * cnet]])
		assert.throws(() => clSourceRows(zero.data, zero.sources), (error: unknown) => refusedAs(error, 'format', /amount must be positive/))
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

test('a reverted child is recorded by its hash only, never as a last failure, and is visible as a held row', () => {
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
		assert.equal(record.lastFailure, undefined, 'a revert sets no last failure')
		assert.ok(ledger.jobStatus(a.parent).rows.some((row) => row.status === 'HELD' && row.txHash === HASH))
		ledger.close()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('the failure record keeps ten distinct reverted hashes of a parent and drops the oldest first', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-failure-hashes-'))
	try {
		const { ledger } = fresh(dir)
		const parent = { client: 'claim', paymentKey: 'vdr-settle:0x' + '11'.repeat(32) }
		const hashes = Array.from({ length: 11 }, (_, i) => '0x' + i.toString(16).padStart(64, '0'))
		for (const hash of hashes) ledger.noteRevertedHash(parent, hash)
		// A repeat of a kept hash is not a new failure hash and does not move it.
		ledger.noteRevertedHash(parent, hashes[5]!)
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

test('withdraw O1 is typed separately from structured STOP, price, budget, balance, broadcast and S3 waits', () => {
	assert.equal(classifyClWithdrawFailure(denied('Claim STOP is active',{ reason:'stop',clFailureKind:'STOP' })),'STOP')
	assert.equal(classifyClWithdrawFailure(new SignerError(ErrorCode.POLICY_DENIED,'CL STOP observation unavailable',{ clFailureKind:'STOP' })),'STOP')
	assert.equal(classifyClWithdrawFailure(new SignerError(ErrorCode.POLICY_DENIED,'CL route or STOP unavailable')),undefined,'message prefixes alone do not classify STOP')
	assert.equal(classifyClWithdrawFailure(new SignerError(ErrorCode.UPSTREAM,'Claim STOP observation failed',{ clFailureKind:'STOP' })) ,undefined,'structured STOP is not recognized under a non-policy code')
	assert.equal(classifyClWithdrawFailure(new SignerError(ErrorCode.UPSTREAM,'upstream',{ reason:'stop' })),undefined,'reason stop alone cannot override the required refusal code')
	assert.equal(classifyClWithdrawFailure(new SignerError(ErrorCode.GAS_PRICE_TOO_HIGH,'price wait')),'PRICE')
	assert.equal(classifyClWithdrawFailure(new SignerError(ErrorCode.RATE_LIMITED,'budget wait',{ clFailureKind:'BUDGET' })),'BUDGET')
	assert.equal(classifyClWithdrawFailure(new SignerError(ErrorCode.RATE_LIMITED,'balance wait',{ clFailureKind:'INSUFFICIENT_BALANCE' })),'INSUFFICIENT_BALANCE')
	assert.equal(classifyClWithdrawFailure(new SignerError(ErrorCode.UPSTREAM,'broadcast rejected',{ clFailureKind:'BROADCAST_REJECTED' })),'BROADCAST_REJECTED')
	assert.equal(classifyClWithdrawFailure(new SignerError(ErrorCode.UPSTREAM,'S3 is unresolved',{ clFailureKind:'S3_PENDING' })),'S3_PENDING')
	assert.equal(classifyClWithdrawFailure(new SignerError(ErrorCode.UPSTREAM,'balance read failed',{ clLastFailure:true,clFailureKind:'O1' })),'O1')
	assert.equal(classifyClWithdrawFailure(new SignerError(ErrorCode.UPSTREAM,'bare upstream')),undefined,'a bare UPSTREAM does not become a proof failure')
})

test('gas price, rate, budget and STOP waits are not failures; a refusal of the parent is, with its reason', () => {
	assert.equal(clParentFailureReason(new SignerError(ErrorCode.GAS_PRICE_TOO_HIGH, 'gas price above the ceiling')), undefined)
	assert.equal(clParentFailureReason(new SignerError(ErrorCode.RATE_LIMITED, 'daily budget reached', { preSignWallet: true })), undefined)
	assert.equal(clParentFailureReason(new SignerError(ErrorCode.UPSTREAM, 'node unavailable')), undefined)
	assert.equal(clParentFailureReason(new SignerError(ErrorCode.UPSTREAM, 'tagged CL RPC fault', { clLastFailure: true, clFailureKind: 'O1' })), undefined,
		'O1 records explicitly tagged failures at the worker boundary, not via a broad UPSTREAM whitelist')
	assert.equal(clParentFailureReason(new SignerError(ErrorCode.POLICY_DENIED, 'smaller batch', { reason: 'gas_limit_exceeded' })), undefined,
		'S6 gas refusal is a transfer marker and never a parent failure')
	assert.equal(clParentFailureReason(new Error('plain failure')), undefined)
	assert.equal(clParentFailureReason(denied('Claim STOP is active', { reason: 'stop' })), undefined)
	assert.equal(clParentFailureReason(denied('CL route is closed', { reason: 'route' })), 'route')
	assert.equal(clParentFailureReason(denied('CL signer policy must define a positive maximum gas')), 'CL signer policy must define a positive maximum gas')
})

test('STOP observation failures use their structured reason; a prefix alone does not suppress ordinary refusal recording', () => {
	for (const message of ['Claim STOP state unavailable', 'CL STOP observation unavailable', 'CL route or STOP observation is unavailable', 'CL STOP state binding is unknown']) {
		assert.equal(clParentFailureReason(denied(message,{reason:'stop',clFailureKind:'STOP'})),undefined,message)
	}
	assert.equal(clParentFailureReason(denied('Claim STOP is unavailable')),'Claim STOP is unavailable','text prefix alone is diagnostic, not STOP classification')
	assert.equal(clParentFailureReason(denied('CL signer policy must define a positive maximum gas')), 'CL signer policy must define a positive maximum gas')
})

test('a last failure has the fixed keys: a hash only when it has a transaction, a reason of at most 200 characters, and a time', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-failure-shape-'))
	try {
		const { ledger } = fresh(dir)
		const parent = { client: 'claim', paymentKey: 'vdr-settle:0x' + '11'.repeat(32) }
		ledger.noteFailure(parent, 'x'.repeat(300))
		const plain = ledger.failureOf(parent.client, parent.paymentKey).lastFailure!
		assert.deepEqual(Object.keys(plain).sort(), ['at', 'reason'])
		assert.equal(plain.reason.length, 200)
		assert.equal(typeof plain.at, 'number')
		ledger.noteFailure(parent, 'node error text', HASH)
		const withHash = ledger.failureOf(parent.client, parent.paymentKey).lastFailure!
		assert.deepEqual(Object.keys(withHash).sort(), ['at', 'hash', 'reason'])
		assert.equal(withHash.hash, HASH)
		ledger.close()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('a successful send clears the last failure and keeps the hashes; a restart forgets the record', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-failure-clear-'))
	try {
		const { ledgerInstanceId, ledger } = fresh(dir)
		const parent = { client: 'claim', paymentKey: 'vdr-settle:0x' + '11'.repeat(32) }
		ledger.noteRevertedHash(parent, HASH)
		ledger.noteFailure(parent, 'node error text')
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

test('the proof answers the fixed keys, reports no block field, answers an unknown parent without a chain read, and rejects an extra field', async (t) => {
	const svc = await service(t)
	const answer = getPaymentProof<Record<string,unknown>>(svc,CLIENT,parentOf(),true)
	assert.deepEqual(Object.keys(answer).sort(), ['admissionVersion', 'cancelledFailures', 'failures', 'gasLimitRefusals', 'paymentKey', 'requestFingerprint', 'rows', 'status'])
	assert.equal(answer.status, 'UNKNOWN')
	assert.deepEqual(answer.rows, [])
	assert.equal(/block/i.test(JSON.stringify(answer)), false)
	assert.throws(() => getPaymentProof(svc,CLIENT,{ paymentKey: 'not-a-key', requestFingerprint: 'x' },true), { code: ErrorCode.INVALID_PARAMS })
	assert.throws(() => svc.getClPaymentProof(CLIENT,{ ...parentOf(), extra: 1 } as { paymentKey: unknown; requestFingerprint: unknown },true), { code: ErrorCode.INVALID_PARAMS })
})

test('an untrusted journal answers UNKNOWN_UNTRUSTED, and no row of it is optimistic', async (t) => {
	const svc = await service(t)
	const internal = svc as unknown as Internals
	internal.clAdmission.jobStatus = () => ({ status: 'SETTLED', rows: [{ eventKey: '0x01', status: 'PAID', txHash: '0x' + 'cc'.repeat(32) }] })
	const trusted = getPaymentProof<{ status:string; rows:unknown[] }>(svc,CLIENT,parentOf(),true)
	assert.equal(trusted.status, 'SETTLED')
	internal.txm.clJournalTrusted = false
	const untrusted = getPaymentProof<{ status:string; rows:unknown[] }>(svc,CLIENT,parentOf(),true)
	assert.equal(untrusted.status, 'UNKNOWN_UNTRUSTED')
	assert.deepEqual(untrusted.rows, [{ eventKey: '0x01', status: 'UNKNOWN' }])
})

test('an answer over 15 KB fails closed as proof_too_large, and an answer under the bound is returned whole', async (t) => {
	const svc = await service(t)
	const internal = svc as unknown as Internals
	const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ eventKey: '0x' + i.toString(16).padStart(64, '0'), status: 'PENDING' }))
	internal.clAdmission.jobStatus = () => ({ status: 'PENDING', rows: rows(100) })
	assert.equal(getPaymentProof<{ rows:unknown[] }>(svc,CLIENT,parentOf(),true).rows.length, 100)
	internal.clAdmission.jobStatus = () => ({ status: 'PENDING', rows: rows(400) })
	assert.throws(() => getPaymentProof(svc,CLIENT,parentOf(),true), (error: unknown) =>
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
	const proof = getPaymentProof<{ rows:{reason?:string}[] }>(svc,CLIENT,parentOf(),true)
	assert.deepEqual(proof.rows.map((row) => row.reason), ['reverted', undefined, undefined])
})

test('the proof is answered only on the Unix socket', async (t) => {
	const svc = await service(t)
	assert.throws(() => getPaymentProof(svc,CLIENT,parentOf(),false), { code: ErrorCode.POLICY_DENIED })
})

test('the proof reports the failures of its parent, and the status answer keeps its shape', async (t) => {
	const svc = await service(t)
	const internal = svc as unknown as Internals
	const parent = parentOf()
	const key = { client: CLIENT, paymentKey: parent.paymentKey }
	internal.clAdmission.noteRevertedHash(key, HASH)
	internal.clAdmission.noteFailure(key, 'node error text')
	const proof = getPaymentProof<{ failures?:string[]; lastFailure?:{hash?:string;reason:string} }>(svc,CLIENT,parent,true)
	assert.deepEqual(proof.failures, [HASH])
	assert.equal(proof.lastFailure?.reason, 'node error text')
	assert.equal(proof.lastFailure?.hash, undefined, 'the last failure has no transaction hash')
	const status = svc.getClPayment(CLIENT, parent, true)
	assert.deepEqual(Object.keys(status).sort(), ['admissionVersion', 'paymentKey', 'requestFingerprint', 'rows', 'status'])
})

test('a settled parent, or one whose rows are all paid or skipped, reports its failures but no last failure', async (t) => {
	const { svc, internal } = await routed(t)
	const parent = parentOf()
	const key = { client: CLIENT, paymentKey: parent.paymentKey }
	internal.clAdmission.noteRevertedHash(key, HASH)
	internal.clAdmission.noteFailure(key, 'node error text')
	internal.clAdmission.jobStatus = () => ({ status: 'SETTLED', rows: [{ eventKey: '0x01', status: 'PAID', txHash: HASH }] })
	const settled = getPaymentProof<Record<string,unknown>>(svc,CLIENT,parent,true)
	assert.deepEqual(settled.failures, [HASH])
	assert.equal('lastFailure' in settled, false, 'a settled parent reports no last failure')
	internal.clAdmission.jobStatus = () => ({ status: 'PENDING', rows: [{ eventKey: '0x01', status: 'PAID' }, { eventKey: '0x02', status: 'SKIPPED' }] })
	const finished = getPaymentProof<Record<string,unknown>>(svc,CLIENT,parent,true)
	assert.equal('lastFailure' in finished, false, 'rows that are all paid or skipped report no last failure')
	internal.clAdmission.jobStatus = () => ({ status: 'PENDING', rows: [{ eventKey: '0x01', status: 'PENDING' }] })
	const open = getPaymentProof<{ lastFailure?:{reason:string} }>(svc,CLIENT,parent,true)
	assert.equal(open.lastFailure?.reason, 'node error text', 'an open parent keeps its last failure')
})

test('each refusal of the settlement route carries its own reason, and a rate refusal carries none', async (t) => {
	const r = guardedRequest([[100, 90, 2n * cnet], [100, 91, 2n * cnet]])
	const auth = { nonce: '0x' + '02'.repeat(16), signedAt: Date.now(), generation: 'g1' }
	const params = (over: Record<string, unknown> = {}) => ({
		keyArray: ARRAY, to: CONTRACT, data: r.data, value: '0', chainId: CHAIN, idempotencyKey: r.idempotencyKey,
		admissionVersion: CL_JOB_VERSION, clSourceRows: r.sources, ...over,
	})
	const refusalOf = async (svc: SignerService, p: Record<string, unknown>, authentication: unknown): Promise<unknown> => {
		try {
			await svc.acceptClPayment(CLIENT, p as never, authentication as never, passThroughWork)
		} catch (error) {
			return error
		}
		return assert.fail('the request is accepted, not refused')
	}
	// The authentication is checked first: without it the route refuses as policy.
	{
		const { svc } = await routed(t)
		assert.equal(reasonOfRefusal(await refusalOf(svc, params(), null)), 'policy', 'no authentication is a policy refusal')
	}
	{
		const { svc } = await routed(t)
		assert.equal(reasonOfRefusal(await refusalOf(svc, params({ to: '0x' + '99'.repeat(20) }), auth)), 'route', 'a foreign target is a route refusal')
	}
	{
		const { svc } = await routed(t)
		const mismatched = params({ idempotencyKey: 'vdr-settle:0x' + '33'.repeat(32) })
		assert.equal(reasonOfRefusal(await refusalOf(svc, mismatched, auth)), 'format', 'a key that does not match its calldata is a format refusal, not a route refusal')
	}
	{
		const { svc } = await routed(t)
		assert.equal(reasonOfRefusal(await refusalOf(svc, params(), auth)), 'policy', 'the policy check of the settlement is a policy refusal')
	}
	{
		const { svc, internal } = await routed(t)
		internal.policy.checkCall = () => ({ grant: {}, maxGas: undefined })
		assert.equal(reasonOfRefusal(await refusalOf(svc, params(), auth)), 'policy', 'a route without a maximum gas is a policy refusal')
	}
	{
		const { svc, internal } = await routed(t)
		internal.policy.checkCall = () => ({ grant: {}, maxGas: '100000' })
		internal.txm.getTrustedTransaction = () => ({})
		assert.equal(reasonOfRefusal(await refusalOf(svc, params(), auth)), 'key_conflict', 'a key with legacy signer history is a key_conflict refusal')
	}
	{
		const { svc, internal } = await routed(t)
		internal.policy.checkCall = () => ({ grant: {}, maxGas: '100000' })
		assert.equal(reasonOfRefusal(await refusalOf(svc, params(), auth)), 'stop', 'a STOP observation that cannot be bound is a stop refusal')
	}
	{
		const { internal } = await routed(t)
		// A daily allowance of one: the first take passes, the second is refused as a rate limit.
		internal.takeRate(CLIENT, ARRAY, { perDay: 1 })
		let error: unknown = undefined
		try {
			internal.takeRate(CLIENT, ARRAY, { perDay: 1 })
		} catch (caught) {
			error = caught
		}
		assert.ok(error instanceof SignerError)
		assert.equal(error.code, ErrorCode.RATE_LIMITED)
		assert.equal((error.data as { reason?: unknown } | undefined)?.reason, undefined, 'a rate refusal carries no reason')
	}
})

test('a missing grant on the pool route is a policy refusal, not a stop refusal', async (t) => {
	const { internal } = await routed(t)
	internal.policy.grant = () => { throw denied(`client ${CLIENT} has no grant`) }
	const r = guardedRequest([[100, 97, 2n * cnet]])
	assert.throws(() => internal.openClStop({ client: CLIENT, array: ARRAY, chainId: CHAIN, to: CONTRACT, idempotencyKey: r.idempotencyKey, method: 'settleNodeRewardsGuarded' }, false),
		(error: unknown) => {
			assert.equal(reasonOfRefusal(error), 'policy')
			return true
		})
})

test('an unbound STOP observation refusal carries a structured STOP reason', async (t) => {
	const {internal} = await routed(t)
	assert.throws(() => internal.openClStop({client:CLIENT,array:'other-array',chainId:CHAIN,to:CONTRACT,idempotencyKey:'not-a-claim-key'},false),
		(error:unknown) => {
			assert.equal(reasonOfRefusal(error),'stop')
			assert.equal((error as SignerError).data && ((error as SignerError).data as {clFailureKind?:unknown}).clFailureKind,'STOP')
			return true
		})
})

test('a STOP observation failure met in the background is a wait: the child is refused as stop, and the parent records nothing', async (t) => {
	const { internal } = await routed(t)
	const r = guardedRequest([[100, 95, 2n * cnet], [100, 96, 2n * cnet]])
	const job = queuedJob(internal, r)
	// The child passes the policy, so only the STOP observation can refuse it.
	internal.policy.checkCall = () => ({ grant: {}, maxGas: '100000', method: 'settleNodeRewardsGuarded', args: {} })
	await assert.rejects(internal.runClChild(job, passThroughWork), (error: unknown) => {
		assert.equal(reasonOfRefusal(error), 'stop')
		return true
	})
	const events = await dispatchOnce(internal)
	assert.ok(events.some((event) => (event as { event?: string }).event === 'cl.job.wait'), 'the background wait is audited')
	assert.deepEqual(internal.clAdmission.failureOf(CLIENT, r.idempotencyKey), {}, 'the parent records no failure')
})

test('a refusal of the parent met in the background is recorded with its message as the last failure', async (t) => {
	const { internal } = await routed(t)
	const r = guardedRequest([[100, 98, 2n * cnet], [100, 99, 2n * cnet]])
	queuedJob(internal, r)
	internal.policy.checkCall = () => ({ grant: {}, maxGas: undefined })
	await dispatchOnce(internal)
	assert.equal(internal.clAdmission.failureOf(CLIENT, r.idempotencyKey).lastFailure?.reason, 'CL signer policy must define a positive maximum gas')
})

test('tagged required pre-sign RPC faults reach the trusted proof as lastFailure; normal waits do not', async (t) => {
	const { svc, internal } = await routed(t)
	const realFault = guardedRequest([[100, 198, 2n * cnet], [100, 199, 2n * cnet]])
	const failedJob = queuedJob(internal, realFault)
	const waiting = guardedRequest([[100, 200, 2n * cnet], [100, 201, 2n * cnet]])
	queuedJob(internal, waiting)
	const waitingJob = internal.clAdmission.nextJobs(100).map(({ job }) => job).find((job) => job.paymentKey === waiting.idempotencyKey)
	assert.ok(waitingJob,'the wait assertion uses the second parent rather than selecting the first FIFO child again')
	internal.runClChild = async (candidate: unknown) => {
		if ((candidate as { paymentKey: string }).paymentKey === failedJob.paymentKey) {
			throw new SignerError(ErrorCode.UPSTREAM, 'balance read failed: RPC unavailable', { clLastFailure: true, clFailureKind: 'O1', clFailureStage: 'balance-read' })
		}
		throw new SignerError(ErrorCode.RATE_LIMITED, 'wallet balance below fee reserve', { preSignWallet: wallet })
	}
	const events = await dispatchOnce(internal)
	assert.ok(events.some((event) => (event as { event?: string; paymentKey?: string }).event === 'cl.job.wait' && (event as { paymentKey?: string }).paymentKey === failedJob.paymentKey))
	assert.ok(events.some((event) => (event as { event?: string; paymentKey?: string }).event === 'cl.job.wait' && (event as { paymentKey?: string }).paymentKey === waitingJob.paymentKey))
	const proof = getPaymentProof<{ failures:string[]; lastFailure?:{hash?:string;reason:string} }>(svc,CLIENT,
		{ paymentKey:failedJob.paymentKey,requestFingerprint:failedJob.fingerprint },true)
	assert.deepEqual(proof.failures, [])
	assert.equal(proof.lastFailure?.reason, 'balance read failed: RPC unavailable')
	assert.equal(proof.lastFailure?.hash, undefined, 'O1 never invents a transaction hash')
	const waitingProof = getPaymentProof<Record<string,unknown>>(svc,CLIENT,{ paymentKey:waitingJob.paymentKey,requestFingerprint:waitingJob.fingerprint },true)
	assert.equal('lastFailure' in waitingProof, false, 'negative control: classifying a normal wait as a signing fault would violate this assertion')
})

test('a STOP recheck that fails after the lease is refused as stop when the child is prepared', async (t) => {
	const { internal } = await routed(t)
	const r = guardedRequest([[100, 101, 2n * cnet], [100, 102, 2n * cnet]])
	const job = queuedJob(internal, r)
	internal.policy.checkCall = () => ({ grant: {}, maxGas: '100000', method: 'settleNodeRewardsGuarded', args: {} })
	internal.openClStop = () => ({ recheck: async () => { throw denied('Claim STOP state unavailable') }, close: () => undefined })
	await assert.rejects(internal.runClChild(job, passThroughWork), (error: unknown) => {
		assert.equal(reasonOfRefusal(error), 'stop')
		return true
	})
})

test('a STOP failure at the send step is refused as stop, and the background send records nothing', async (t) => {
	const { internal } = await routed(t)
	const r = guardedRequest([[100, 103, 2n * cnet], [100, 104, 2n * cnet]])
	const job = queuedJob(internal, r)
	const plan = { request: {} as never, limits: new Map() }
	internal.clCluster = { run: async (_id, send) => send(wallet, { occupy: () => undefined }), wake: () => undefined }
	internal.openClStop = () => ({ recheck: async () => { throw denied('Claim STOP state unavailable') }, close: () => undefined })
	await assert.rejects(internal.sendClChild(job, plan), (error: unknown) => {
		assert.equal(reasonOfRefusal(error), 'stop')
		return true
	})
	// A STOP binding that cannot be made at the send step is the same wait.
	internal.openClStop = () => { throw denied('CL STOP state binding is unknown') }
	await assert.rejects(internal.sendClChild(job, plan), (error: unknown) => {
		assert.equal(reasonOfRefusal(error), 'stop')
		return true
	})
	// Through the background dispatch the child is prepared by a stand-in, and the real send step refuses it as a wait.
	internal.openClStop = () => ({ recheck: async () => { throw denied('Claim STOP state unavailable') }, close: () => undefined })
	internal.runClChild = async () => plan
	const events = await dispatchOnce(internal)
	assert.ok(events.some((event) => (event as { event?: string }).event === 'cl.job.wait'), 'the background wait is audited')
	assert.deepEqual(internal.clAdmission.failureOf(CLIENT, r.idempotencyKey), {}, 'the parent records no failure')
})

test('a STOP recheck that fails on the acceptance path is refused as stop, and nothing is admitted', async (t) => {
	const { svc, internal } = await routed(t)
	internal.policy.checkCall = () => ({ grant: {}, maxGas: '100000' })
	internal.openClStop = () => ({ recheck: async () => { throw denied('Claim STOP state unavailable') }, close: () => undefined })
	const r = guardedRequest([[100, 105, 2n * cnet], [100, 106, 2n * cnet]])
	const params = {
		keyArray: ARRAY, to: CONTRACT, data: r.data, value: '0', chainId: CHAIN, idempotencyKey: r.idempotencyKey,
		admissionVersion: CL_JOB_VERSION, clSourceRows: r.sources,
	}
	const authentication = { nonce: '0x' + '03'.repeat(16), signedAt: Date.now(), generation: 'g1' }
	await assert.rejects(svc.acceptClPayment(CLIENT, params as never, authentication as never, passThroughWork), (error: unknown) => {
		assert.equal(reasonOfRefusal(error), 'stop')
		return true
	})
	assert.equal(internal.clAdmission.nextJobs(1).length, 0, 'a refused request is not admitted')
})

test('an untrusted journal keeps the last failure of a parent whose rows are all paid, since no row of it is trusted', async (t) => {
	const { svc, internal } = await routed(t)
	const parent = parentOf()
	internal.clAdmission.noteFailure({ client: CLIENT, paymentKey: parent.paymentKey }, 'node error text')
	internal.clAdmission.jobStatus = () => ({ status: 'SETTLED', rows: [{ eventKey: '0x01', status: 'PAID', txHash: HASH }] })
	internal.txm.clJournalTrusted = false
	const untrusted = getPaymentProof<{status:string;lastFailure?:{reason:string}}>(svc,CLIENT,parent,true)
	assert.equal(untrusted.status, 'UNKNOWN_UNTRUSTED')
	assert.equal(untrusted.lastFailure?.reason, 'node error text', 'an untrusted parent keeps its last failure')
})
