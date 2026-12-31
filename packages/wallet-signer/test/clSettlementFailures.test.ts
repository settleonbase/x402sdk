/**
 * Settlement refusal reasons, the in-memory failure record of a parent, the status proof answer and the background STOP waits. The ledger cases
 * call the admission ledger directly; the service cases use a real unlocked service, with its chain endpoint closed so any chain read would fail at once.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { AbiCoder, FeeData, Interface, Transaction, Wallet, keccak256 } from 'ethers'
import { CL_JOB_VERSION, ClAdmission, clChildCalldata, clJobFingerprint, clJobSourceRows, clParentFailureReason, clSourceRows, initializeClAdmission,
	type ClJobChild, type ClObservedTransactionIdentity, type ClReservation, type ClSettlementObservation } from '../src/clAdmission'
import { loadConfig } from '../src/config'
import { ErrorCode, SignerError, denied } from '../src/errors'
import { HdRoot, mnemonicToEntropyBytes, newMnemonic } from '../src/hd'
import type { GuardedClIngress } from '../src/clPaymentIngress'
import type { ScopeWork } from '../src/clScopeStop'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, saveRegistry, signRegistry } from '../src/registry'
import { SignerService } from '../src/service'
import type { TxRecord } from '../src/txManager'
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
	'event NodeRewardSettled(uint256 indexed guardianId,address indexed beneficiary,uint256 amount,bytes32 indexed eventKey)',
	'event NodeRewardBeneficiaryMismatch(uint256 indexed guardianId,bytes32 indexed eventKey,address expectedBeneficiary,address actualBeneficiary)',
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
	keyring: Keyring
	activeAddresses(array: string): string[]
	clAdmission: {
		acceptJob(reservation: unknown, call: unknown, rows: unknown): void
		nextJobs(limit: number): { sequence: number; job: ClJobChild }[]
		beginSigning(reservation: ClReservation, wallet: string, nonce: number): void
		recordSigned(reservation: ClReservation, wallet: string, nonce: number, hash: string): void
		recordChildPayments(reservation: ClReservation, wallet: string, nonce: number, hash: string, provenKeys: readonly string[], skippedKeys: readonly string[], data: string,
			transaction: ClObservedTransactionIdentity): unknown
		partitionChild(job: ClJobChild, approved: readonly number[], waiting: readonly number[], held: readonly number[]): void
		recordChildReverted(reservation: ClReservation, wallet: string, nonce: number, hash: string): void
		recordChildCancelled(reservation: ClReservation, wallet: string, nonce: number, hash: string): void
		jobStatus: (reservation: unknown) => { status: string; rows: { eventKey: string; status: string; txHash?: string }[] }
		jobRowProjectionEvidence: (reservation: unknown,eventKey:string,hash:string) => {source:'legacy';owner:{client:string;paymentKey:string}}|{source:'row';rowSource:string|null;owner:{client:string;paymentKey:string;childId:string};childId:string}|{source:'missing'}
		failureOf(client: string, paymentKey: string): { failures?: string[]; lastFailure?: { hash?: string; reason: string; at?: number } }
		noteFailure(reservation: { client: string; paymentKey: string }, reason: string, hash?: string): void
		noteRevertedHash(reservation: { client: string; paymentKey: string }, hash: string): void
	}
	txm: { clJournalTrusted: boolean; getTrustedTransaction(client: string, key: string): unknown; save(record:TxRecord,notifyTerminal?:boolean):void;
		provider(chainId:number): {getTransactionReceipt(hash:string):Promise<unknown>;send(method:string,params:unknown[]):Promise<unknown>};
		onClObservation(listener:(observation:ClSettlementObservation)=>void):()=>void }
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

function guardedPolicy(maxItems:number) {
	const rule = {to:CONTRACT,selectors:['settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])'],maxValueWei:'0',maxGas:500_000,
		equalArrays:[0,1,2,3],args:{'0':{minItems:1,maxItems},'1':{minItems:1,maxItems:3},'2':{minItems:1,maxItems:3},'3':{minItems:1,maxItems:3}}}
	return {version:1,clients:{[CLIENT]:{arrays:{[ARRAY]:{chains:[CHAIN],maxInflightPerKey:8,allow:[rule]}}}}}
}

function installGuardedPolicy(svc:SignerService,maxItems:number):void {
	const configurable = svc as unknown as {config:{policyFile:string};reloadPolicy():unknown}
	writeFileSync(configurable.config.policyFile,JSON.stringify(guardedPolicy(maxItems)))
	configurable.reloadPolicy()
}

async function prepareRealGuardedChild(t:TestContext,specs:readonly [number,number,bigint][],split:boolean) {
	const {svc,internal} = await routed(t)
	installGuardedPolicy(svc,3)
	const r = guardedRequest(specs)
	const original = queuedJob(internal,r)
	let child = original
	let sibling:ClJobChild|undefined
	if (split) {
		internal.clAdmission.partitionChild(original,[0],[1,2],[])
		const children = internal.clAdmission.nextJobs(10).map(({job}) => job).filter((job) => job.paymentKey === original.paymentKey)
		child = children.find((job) => job.indexes.length === 1 && job.indexes[0] === 0)!
		sibling = children.find((job) => job.indexes.length === 2 && job.indexes[0] === 1)!
		installGuardedPolicy(svc,1)
	}
	const hooks = svc as unknown as {
		clPool:{activeAddresses():string[];assessWallets():Promise<{wallets:string[];complete:boolean}>}
		clCluster?:{run(id:string,send:(wallet:string,lease:{occupy():void})=>Promise<void>):Promise<void>}
		openClStop:(request:unknown)=>unknown;withdrawStop:(open:()=>unknown)=>{close():void};recheckStop:(stop:unknown)=>Promise<void>
	}
	const candidate = hooks.clPool.activeAddresses()[0]!
	hooks.clPool.assessWallets = async () => ({wallets:[candidate],complete:true})
	hooks.clCluster ??= {run:async (_id:string,send:(wallet:string,lease:{occupy():void})=>Promise<void>) => send(candidate,{occupy:()=>undefined}),wake:()=>undefined} as never
	hooks.clCluster.run = async (_id,send) => send(candidate,{occupy:()=>undefined})
	const stop = {recheck:async()=>undefined,close:()=>undefined}
	hooks.openClStop = () => stop
	hooks.withdrawStop = () => stop
	hooks.recheckStop = async () => undefined
	const managerHooks = internal.txm as unknown as {clStop:{withWork(scope:unknown,run:(work:ScopeWork)=>Promise<unknown>):Promise<unknown>};openClStop:(request:unknown)=>unknown}
	managerHooks.clStop = {withWork:async (_scope,run) => run(passThroughWork)}
	managerHooks.openClStop = () => stop
	const provider = internal.txm.provider(CHAIN)
	let receiptPhase:'pending'|'settled'|'mismatch' = 'pending'
	let uses = 0
	Object.assign(provider,{
		estimateGas:async () => { uses++; return 100_000n },call:async () => { uses++; return '0x' },
		getFeeData:async () => { uses++; return new FeeData(1n, null, null) },
		getBalance:async () => { uses++; return 10n**22n },getTransactionCount:async () => { uses++; return 0 },
		send:async (method:string) => { uses++; return method === 'eth_getTransactionCount' ? '0x0' : '0x36d66' },
		getTransaction:async () => { uses++; return null },getTransactionReceipt:async (hash:string) => {
			uses++
			if (receiptPhase === 'pending') return null
			const rowSet = clJobSourceRows(r.data,r.sources).rows
			const encoded = receiptPhase === 'settled'
				? [iface.encodeEventLog('NodeRewardSettled',[5n,wallet,rowSet[0]!.amount,rowSet[0]!.eventKey])]
				: [iface.encodeEventLog('NodeRewardSettled',[5n,wallet,rowSet[0]!.amount,rowSet[0]!.eventKey]),
					iface.encodeEventLog('NodeRewardBeneficiaryMismatch',[5n,rowSet[1]!.eventKey,wallet,'0x'+'44'.repeat(20)])]
			return {status:1,hash,from:candidate,to:CONTRACT,blockNumber:200,blockHash:'0x'+'b'.repeat(64),gasUsed:100_000n,gasPrice:1n,
				logs:encoded.map((log) => ({address:CONTRACT,topics:log.topics,data:log.data,transactionHash:hash,blockNumber:200,blockHash:'0x'+'b'.repeat(64),removed:false})),contractAddress:null}
		},getBlock:async (tag:number|string) => { uses++; return tag === 'finalized' ? {number:300,hash:'0x'+'b'.repeat(64)} : {number:200,hash:'0x'+'b'.repeat(64)} },
		broadcastTransaction:async (raw:string) => { uses++; return {hash:Transaction.from(raw).hash} },
	})
	const plan = await internal.runClChild(child,passThroughWork)
	assert.ok(plan,'the real guarded child was prepared through the service policy and gas-estimate path')
	await internal.sendClChild(child,plan)
	const journalView = internal.txm as unknown as {get(query:{client:string;idempotencyKey:string}):TxRecord|undefined}
	const record = journalView.get({client:CLIENT,idempotencyKey:child.childId})
	assert.ok(record,'the real send created its signed transaction journal record')
	return {svc,internal,r,child,sibling,record,provider,setReceiptPhase:(phase:'pending'|'settled'|'mismatch') => { receiptPhase=phase },usage:()=>uses}
}

test('a malformed source and zero amount are format refusals, same-number content conflicts, and nonce replay is policy', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-refusal-reason-'))
	try {
		const { ledger } = fresh(dir)
		const r = request([[100, 50, 2n * cnet], [100, 51, 2n * cnet]])
		assert.throws(() => clSourceRows(r.data, [...r.sources].reverse()), (error: unknown) => refusedAs(error, 'format', /does not bind/))
		assert.throws(() => clSourceRows(r.data, []), (error: unknown) => hasReason(error, 'format'))
		// A row whose amount is zero is a format refusal of the request, as any other content check is.
		const zero = request([[100, 80, 0n], [100, 81, 2n * cnet]])
		assert.throws(() => clSourceRows(zero.data, zero.sources), (error: unknown) => refusedAs(error, 'format', /amount must be positive/))
		// A different request ID may cite the same source row; only same-number/different-content is a key conflict.
		const reserved = request([[101, 70, 2n * cnet]])
		assert.equal(ledger.admit(reserved.reservation, clSourceRows(reserved.data, reserved.sources)), 'queued')
		const overlapping = request([[101, 70, cnet]])
		assert.equal(ledger.admit(overlapping.reservation,clSourceRows(overlapping.data,overlapping.sources)),'queued')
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
	const internal = svc as unknown as Internals
	const originalProvider = internal.txm.provider.bind(internal.txm)
	let providerAcquisitions = 0
	internal.txm.provider = ((chainId: number) => { providerAcquisitions++; return originalProvider(chainId) }) as typeof internal.txm.provider
	const provider = originalProvider(CHAIN)
	let providerUses = 0, chainReads = 0
	Object.assign(provider,{
		getTransactionReceipt:async () => { providerUses++; return null },
		getBlock:async () => { providerUses++; return null },
		getBalance:async () => { providerUses++; return 0n },
		send:async () => { chainReads++; return '0x36b' },
	})
	const beforeProof = {providerAcquisitions,providerUses,chainReads}
	const answer = svc.getClPaymentProof(CLIENT, parentOf(), true) as Record<string, unknown>
	assert.deepEqual({providerAcquisitions,providerUses,chainReads},beforeProof,'the new proof query does not acquire a provider, invoke an RPC method, or read chain state')
	// Negative control at getClPaymentProof: inserting any provider request in that method makes this counter assertion fail.
	assert.deepEqual(Object.keys(answer).sort(), ['admissionVersion', 'cancelledFailures', 'failures', 'gasLimitRefusals', 'paymentKey', 'requestFingerprint', 'rows', 'status'])
	assert.equal(answer.status, 'UNKNOWN')
	assert.deepEqual(answer.rows, [])
	assert.equal(/block/i.test(JSON.stringify(answer)), false)
	const beforeLegacy = {providerAcquisitions,providerUses,chainReads}
	const legacy = svc.getClPayment(CLIENT,parentOf(),true)
	assert.deepEqual({providerAcquisitions,providerUses,chainReads},beforeLegacy,'the legacy query also avoids provider acquisition and chain reads')
	// Positive controls show provider acquisition and method invocation have independent counters.
	internal.txm.provider(CHAIN)
	assert.equal(providerAcquisitions,beforeLegacy.providerAcquisitions+1,'the acquisition counter observes txm.provider() itself')
	await provider.getTransactionReceipt(HASH)
	assert.deepEqual({providerAcquisitions,providerUses,chainReads},{providerAcquisitions:beforeLegacy.providerAcquisitions+1,providerUses:beforeLegacy.providerUses+1,chainReads:beforeLegacy.chainReads},'the RPC method counter observes direct provider method use')
	await provider.send('eth_chainId',[])
	assert.deepEqual({providerAcquisitions,providerUses,chainReads},{providerAcquisitions:beforeLegacy.providerAcquisitions+1,providerUses:beforeLegacy.providerUses+1,chainReads:beforeLegacy.chainReads+1},'RPC counter detects a raw JSON-RPC call independently')
	assert.throws(() => svc.getClPaymentProof(CLIENT, { paymentKey: 'not-a-key', requestFingerprint: 'x' } as never, true), { code: ErrorCode.INVALID_PARAMS })
	assert.throws(() => svc.getClPaymentProof(CLIENT, { ...parentOf(), extra: 1 } as never, true), { code: ErrorCode.INVALID_PARAMS })
})

test('both status queries keep a known row-bearing child on the local journal and make zero chain reads', async (t) => {
	const svc = await service(t)
	const internal = svc as unknown as Internals
	const r = guardedRequest([[201,3,2n]])
	const call = {array:ARRAY,to:CONTRACT,data:r.data,sources:r.sources}
	const reservation = {client:CLIENT,paymentKey:r.idempotencyKey,fingerprint:clJobFingerprint(call)}
	const rows = clJobSourceRows(call.data,call.sources).rows
	internal.clAdmission.acceptJob(reservation,call,rows)
	const child = internal.clAdmission.nextJobs(1)[0]!.job
	const signer = Wallet.createRandom()
	const nonce = 91
	const executedData = clChildCalldata(call.data,child.indexes,call.sources.map((row) => row.beneficiary))
	const raw = await signer.signTransaction({chainId:CHAIN,nonce,to:CONTRACT,data:executedData,value:0n,gasLimit:500_000n,gasPrice:1n})
	const hash = Transaction.from(raw).hash!
	internal.clAdmission.beginSigning(child,signer.address,nonce)
	internal.clAdmission.recordSigned(child,signer.address,nonce,hash)
	const eventKey = rows[0]!.eventKey
	internal.clAdmission.recordChildPayments(child,signer.address,nonce,hash,[eventKey],[],executedData,
		{chainId:CHAIN,from:signer.address,to:CONTRACT,nonce,value:'0',data:executedData,hash})
	const now = new Date().toISOString()
	internal.txm.save({id:`${CHAIN}:${signer.address.toLowerCase()}:${nonce}`,client:CLIENT,array:ARRAY,chainId:CHAIN,from:signer.address,to:CONTRACT,
		data:executedData,value:'0',nonce,gasLimit:'500000',type:0,gasPrice:'1',hash,hashes:[hash],raw,status:'mined',resends:0,
		createdAt:now,updatedAt:now,lastSentAt:Date.now(),idempotencyKey:child.childId,clReservation:child})
	assert.equal((internal.txm.getTrustedTransaction(CLIENT,child.childId) as TxRecord | undefined)?.hash,hash,
		'the known child key is published to the actual TxManager journal map')
	const originalProvider = internal.txm.provider.bind(internal.txm)
	let acquisitions = 0, rpcReads = 0, chainReads = 0
	internal.txm.provider = ((chainId:number) => { acquisitions++; return originalProvider(chainId) }) as typeof internal.txm.provider
	const provider = originalProvider(CHAIN)
	Object.assign(provider,{
		getTransactionReceipt:async () => { rpcReads++; return null },
		getBlock:async () => { rpcReads++; return null },
		getBalance:async () => { rpcReads++; return 0n },
		send:async () => { chainReads++; return '0x1' },
	})
	const before = {acquisitions,rpcReads,chainReads}
	const proof = svc.getClPaymentProof(CLIENT,{paymentKey:reservation.paymentKey,requestFingerprint:reservation.fingerprint},true) as {status:string;rows:{eventKey:string;status:string;txHash?:string}[]}
	assert.equal(proof.status,'SETTLED')
	assert.deepEqual(proof.rows,[{eventKey,status:'PAID',txHash:hash}])
	const legacy = svc.getClPayment(CLIENT,{paymentKey:reservation.paymentKey,requestFingerprint:reservation.fingerprint},true) as {status:string;rows:{eventKey:string;status:string;txHash?:string}[]}
	assert.equal(legacy.status,'SETTLED')
	assert.deepEqual(legacy.rows,proof.rows)
	assert.deepEqual({acquisitions,rpcReads,chainReads},before,'both queries use the known SQLite row and matching child journal identity only')
	internal.txm.provider(CHAIN)
	assert.equal(acquisitions,before.acquisitions+1)
	await provider.getTransactionReceipt(hash)
	assert.equal(rpcReads,before.rpcReads+1)
	await provider.send('eth_chainId',[])
	assert.equal(chainReads,before.chainReads+1)
})

test('a real guarded send publishes PAID beside an independently policy-refused sibling', async (t) => {
	const fixture = await prepareRealGuardedChild(t,[[204,1,2n],[204,2,3n],[204,3,4n]],true)
	assert.ok(fixture.sibling)
	const rows = clJobSourceRows(fixture.r.data,fixture.r.sources).rows
	const samples:{observation:ClSettlementObservation;journal?:TxRecord;proof?:{status:string;rows:{eventKey:string;status:string;txHash?:string}[]};legacy?:{status:string;rows:{eventKey:string;status:string;txHash?:string}[]};errors:string[];reads:[number,number]}[] = []
	fixture.internal.txm.onClObservation((observation) => {
		const errors:string[] = []
		const journal = fixture.internal.txm.getTrustedTransaction(CLIENT,fixture.child.childId) as TxRecord|undefined
		const before = fixture.usage()
		let proof: {status:string;rows:{eventKey:string;status:string;txHash?:string}[]}|undefined
		let legacy: {status:string;rows:{eventKey:string;status:string;txHash?:string}[]}|undefined
		const identity = {paymentKey:fixture.r.idempotencyKey,requestFingerprint:clJobFingerprint({array:ARRAY,to:CONTRACT,data:fixture.r.data,sources:fixture.r.sources})}
		try { proof = fixture.svc.getClPaymentProof(CLIENT,identity,true) as typeof proof } catch (error) { errors.push(`proof:${String(error)}`) }
		try { legacy = fixture.svc.getClPayment(CLIENT,identity,true) as typeof legacy } catch (error) { errors.push(`legacy:${String(error)}`) }
		samples.push({observation,journal,proof,legacy,errors,reads:[before,fixture.usage()]})
	})
	const events = await dispatchOnce(fixture.internal)
	const lastFailure = fixture.internal.clAdmission.failureOf(CLIENT,fixture.r.idempotencyKey).lastFailure
	assert.equal(lastFailure?.reason,'settleNodeRewardsGuarded arg 0 length 2 is above 1','the sibling is independently rejected by the current policy')
	assert.ok(events.some((event) => JSON.stringify(event).includes('settleNodeRewardsGuarded arg 0 length 2 is above 1')))
	assert.equal(fixture.internal.txm.getTrustedTransaction(CLIENT,fixture.sibling.childId),undefined,'the refused sibling creates no child journal')
	fixture.setReceiptPhase('settled')
	await (fixture.internal.txm as unknown as {tick():Promise<void>}).tick()
	assert.equal(samples.length,1,'one real receipt produces one sampled callback')
	const sample = samples[0]!
	assert.deepEqual(sample.errors,[],'both queries were captured outside callback assertions')
	assert.equal(sample.observation.status,'proven')
	assert.equal(sample.observation.signedByProcess,true,'the guarded TxManager send itself generated process identity')
	assert.equal(sample.observation.recordId,sample.journal?.id)
	assert.equal(sample.observation.originalHash,fixture.record.hash)
	assert.equal(sample.journal?.status,'mined','the callback sample sees the durable child journal commit')
	assert.deepEqual(sample.reads,[sample.reads[0],sample.reads[0]],'the two status queries make no provider or chain reads')
	assert.equal(sample.proof?.status,'PENDING')
	assert.deepEqual(sample.proof?.rows.map(({eventKey,status,txHash}) => ({eventKey,status,...(txHash ? {txHash} : {})})),
		[{eventKey:rows[0]!.eventKey,status:'PAID',txHash:fixture.record.hash},{eventKey:rows[1]!.eventKey,status:'PENDING'},{eventKey:rows[2]!.eventKey,status:'PENDING'}])
	assert.equal(sample.legacy?.status,'PENDING')
	assert.deepEqual(sample.legacy?.rows,sample.proof?.rows)
	assert.deepEqual(Object.keys(sample.proof!.rows[0]!).sort(),['eventKey','status','txHash'])
	assert.equal(JSON.stringify(sample.proof).includes('source'),false)
	await (fixture.internal.txm as unknown as {tick():Promise<void>}).tick()
	assert.equal(samples.length,1,'a subsequent tick does not notify again or resubmit the completed child')
})

test('a real guarded send publishes PAID and beneficiary mismatch only after the journal commit', async (t) => {
	const fixture = await prepareRealGuardedChild(t,[[205,1,2n],[205,2,3n]],false)
	const rows = clJobSourceRows(fixture.r.data,fixture.r.sources).rows
	const samples:{observation:ClSettlementObservation;journal?:TxRecord;proof?:{status:string;rows:{eventKey:string;status:string;txHash?:string;reason?:string}[]};legacy?:{status:string;rows:{eventKey:string;status:string;txHash?:string}[]};errors:string[]}[] = []
	fixture.internal.txm.onClObservation((observation) => {
		const errors:string[] = []
		const journal = fixture.internal.txm.getTrustedTransaction(CLIENT,fixture.child.childId) as TxRecord|undefined
		const identity = {paymentKey:fixture.r.idempotencyKey,requestFingerprint:clJobFingerprint({array:ARRAY,to:CONTRACT,data:fixture.r.data,sources:fixture.r.sources})}
		let proof: {status:string;rows:{eventKey:string;status:string;txHash?:string;reason?:string}[]}|undefined
		let legacy: {status:string;rows:{eventKey:string;status:string;txHash?:string}[]}|undefined
		try { proof = fixture.svc.getClPaymentProof(CLIENT,identity,true) as typeof proof } catch (error) { errors.push(`proof:${String(error)}`) }
		try { legacy = fixture.svc.getClPayment(CLIENT,identity,true) as typeof legacy } catch (error) { errors.push(`legacy:${String(error)}`) }
		samples.push({observation,journal,proof,legacy,errors})
	})
	fixture.setReceiptPhase('mismatch')
	await (fixture.internal.txm as unknown as {tick():Promise<void>}).tick()
	assert.equal(samples.length,1)
	const sample = samples[0]!
	assert.deepEqual(sample.errors,[])
	assert.equal(sample.observation.status,'classified')
	assert.equal(sample.observation.signedByProcess,true)
	assert.equal(sample.journal?.status,'mined','classification cannot be observed until the child journal commits')
	assert.equal(sample.proof?.status,'HELD')
	assert.deepEqual(sample.proof?.rows,[{eventKey:rows[0]!.eventKey,status:'PAID',txHash:fixture.record.hash},
		{eventKey:rows[1]!.eventKey,status:'SKIPPED',txHash:fixture.record.hash}])
	assert.equal(sample.legacy?.status,'HELD')
	assert.deepEqual(sample.legacy?.rows,sample.proof?.rows.map(({eventKey,status,txHash}) => ({eventKey,status,txHash})))
	assert.equal(Object.hasOwn(sample.proof!,'lastFailure'),false)
	assert.equal(JSON.stringify(sample.proof).includes('source'),false)
	await (fixture.internal.txm as unknown as {tick():Promise<void>}).tick()
	assert.equal(samples.length,1,'the classified row outcome is emitted once only')
})

test('SQLite PAID rows stay projected beside a real reverted or cancelled sibling child', async (t) => {
	const svc = await service(t)
	const internal = svc as unknown as Internals
	const cases = [
		{kind:'reverted' as const,block:202,nonceA:101,nonceB:102},
		{kind:'cancelled' as const,block:203,nonceA:103,nonceB:104},
	]
	for (const item of cases) {
		const r = guardedRequest([[item.block,1,2n],[item.block,2,3n]])
		const call = {array:ARRAY,to:CONTRACT,data:r.data,sources:r.sources}
		const reservation = {client:CLIENT,paymentKey:r.idempotencyKey,fingerprint:clJobFingerprint(call)}
		const rows = clJobSourceRows(call.data,call.sources).rows
		internal.clAdmission.acceptJob(reservation,call,rows)
		const original = internal.clAdmission.nextJobs(10).find(({job}) => job.paymentKey === reservation.paymentKey)!.job
		internal.clAdmission.partitionChild(original,[0],[1],[])
		const children = internal.clAdmission.nextJobs(10).filter(({job}) => job.paymentKey === reservation.paymentKey).map(({job}) => job)
		const first = children.find((child) => child.indexes[0] === 0)!
		const second = children.find((child) => child.indexes[0] === 1)!
		const signerA = Wallet.createRandom(), signerB = Wallet.createRandom()
		const firstData = clChildCalldata(call.data,first.indexes,call.sources.map((source) => source.beneficiary))
		const secondData = clChildCalldata(call.data,second.indexes,call.sources.map((source) => source.beneficiary))
		const rawA = await signerA.signTransaction({chainId:CHAIN,nonce:item.nonceA,to:CONTRACT,data:firstData,value:0n,gasLimit:500_000n,gasPrice:1n})
		const rawB = await signerB.signTransaction({chainId:CHAIN,nonce:item.nonceB,to:CONTRACT,data:secondData,value:0n,gasLimit:500_000n,gasPrice:1n})
		const hashA = Transaction.from(rawA).hash!, hashB = Transaction.from(rawB).hash!
		internal.clAdmission.beginSigning(first,signerA.address,item.nonceA)
		internal.clAdmission.recordSigned(first,signerA.address,item.nonceA,hashA)
		internal.clAdmission.recordChildPayments(first,signerA.address,item.nonceA,hashA,[rows[0]!.eventKey],[],firstData,
			{chainId:CHAIN,from:signerA.address,to:CONTRACT,nonce:item.nonceA,value:'0',data:firstData,hash:hashA})
		internal.clAdmission.beginSigning(second,signerB.address,item.nonceB)
		internal.clAdmission.recordSigned(second,signerB.address,item.nonceB,hashB)
		if (item.kind === 'reverted') internal.clAdmission.recordChildReverted(second,signerB.address,item.nonceB,hashB)
		else internal.clAdmission.recordChildCancelled(second,signerB.address,item.nonceB,hashB)
		const writeJournal = (child:ClJobChild, signer:ReturnType<typeof Wallet.createRandom>, nonce:number, hash:string, raw:string, data:string, status:TxRecord['status'],
			cancel?:NonNullable<TxRecord['cancel']>) => {
			const now = new Date().toISOString()
			internal.txm.save({id:`${CHAIN}:${signer.address.toLowerCase()}:${nonce}`,client:CLIENT,array:ARRAY,chainId:CHAIN,from:signer.address,to:CONTRACT,
				data,value:'0',nonce,gasLimit:'500000',type:0,gasPrice:'1',hash,hashes:[hash],raw,status,resends:0,createdAt:now,updatedAt:now,
				lastSentAt:Date.now(),idempotencyKey:child.childId,clReservation:child,...(cancel ? {cancel} : {})})
		}
		// A cancelled sibling is current only with its own zero-value self-replacement at the same nonce (protocol 47); a reverted sibling needs none.
		const cancelRaw = item.kind === 'cancelled' ? await signerB.signTransaction({chainId:CHAIN,nonce:item.nonceB,to:signerB.address,data:'0x',value:0n,
			gasLimit:21_000n,type:2,maxFeePerGas:5n,maxPriorityFeePerGas:1n}) : undefined
		writeJournal(first,signerA,item.nonceA,hashA,rawA,firstData,'mined')
		writeJournal(second,signerB,item.nonceB,hashB,rawB,secondData,item.kind, cancelRaw ? {hash:Transaction.from(cancelRaw).hash!,raw:cancelRaw,
			createdAt:new Date().toISOString(),lastSentAt:0,gasLimit:'21000',type:2,maxFeePerGas:'5',maxPriorityFeePerGas:'1'} : undefined)
		const proof = svc.getClPaymentProof(CLIENT,{paymentKey:reservation.paymentKey,requestFingerprint:reservation.fingerprint},true) as
			{status:string;rows:{eventKey:string;status:string;txHash?:string;reason?:string}[]}
		assert.equal(proof.rows[0]?.status,'PAID',`a sibling ${item.kind} journal cannot demote the SQLite-proven row`)
		assert.equal(proof.rows[0]?.txHash,hashA)
		assert.equal(proof.rows[1]?.status,'HELD')
		assert.equal(proof.rows[1]?.txHash,hashB)
		assert.equal(proof.rows[1]?.reason,item.kind)
		assert.equal(proof.status,'HELD')
		const legacy = svc.getClPayment(CLIENT,{paymentKey:reservation.paymentKey,requestFingerprint:reservation.fingerprint},true) as
			{status:string;rows:{eventKey:string;status:string;txHash?:string}[]}
		assert.equal(legacy.status,'HELD')
		assert.deepEqual(legacy.rows.map((row) => ({eventKey:row.eventKey,status:row.status,txHash:row.txHash})),
			proof.rows.map((row) => ({eventKey:row.eventKey,status:row.status,txHash:row.txHash})))
	}
})

test('a committed row is not projected PAID or SETTLED until its journal record is terminal', async (t) => {
	const svc = await service(t)
	const internal = svc as unknown as Internals
	internal.clAdmission.jobStatus = () => ({status:'SETTLED',rows:[{eventKey:'0x01',status:'PAID',txHash:HASH}]})
	internal.clAdmission.jobRowProjectionEvidence = () => ({source:'row',rowSource:'settled',owner:{client:CLIENT,paymentKey:parentOf().paymentKey,childId:'child-1'},childId:'child-1'})
	internal.txm.getTrustedTransaction = () => ({status:'sent',hash:HASH})
	const pending = svc.getClPaymentProof(CLIENT,parentOf(),true) as {status:string;rows:{status:string}[]}
	assert.equal(pending.status,'UNKNOWN')
	assert.deepEqual(pending.rows,[{eventKey:'0x01',status:'UNKNOWN'}])
	const pendingLegacy = svc.getClPayment(CLIENT,parentOf(),true) as {status:string;rows:{status:string}[]}
	assert.equal(pendingLegacy.status,'UNKNOWN')
	assert.deepEqual(pendingLegacy.rows,[{eventKey:'0x01',status:'UNKNOWN'}])
	internal.txm.getTrustedTransaction = () => ({status:'mined',hash:HASH})
	assert.equal((svc.getClPaymentProof(CLIENT,parentOf(),true) as {status:string}).status,'SETTLED','a matching terminal journal record restores the trusted terminal projection')
})

test('a reverted sibling journal record does not demote a separately mined PAID row', async (t) => {
	const svc = await service(t)
	const internal = svc as unknown as Internals
	const otherHash = `0x${'8'.repeat(64)}`
	internal.clAdmission.jobStatus = () => ({status:'HELD',rows:[
		{eventKey:'0x01',status:'PAID',txHash:HASH},{eventKey:'0x02',status:'HELD',txHash:otherHash},
	]})
	internal.clAdmission.jobRowProjectionEvidence = (reservation,eventKey) => {
		const owner = reservation as {client:string;paymentKey:string}
		const childId = eventKey === '0x01' ? 'child-a' : 'child-b'
		return {source:'row',rowSource:'settled',owner:{client:owner.client,paymentKey:owner.paymentKey,childId},childId}
	}
	internal.txm.getTrustedTransaction = (_client,key) => key === 'child-a' ? {status:'mined',hash:HASH} : {status:'reverted',hash:otherHash}
	;(internal.clAdmission as unknown as {jobTransactionBindings:(reservation:unknown)=>{idempotencyKey:string;hash:string}[]}).jobTransactionBindings = () => [
		{idempotencyKey:'child-a',hash:HASH},{idempotencyKey:'child-b',hash:otherHash},
	]
	const proof = svc.getClPaymentProof(CLIENT,parentOf(),true) as {status:string;rows:{eventKey:string;status:string}[]}
	assert.equal(proof.status,'HELD','the parent is recomputed from the row still under review, not marked unknown by its sibling')
	// A HELD row takes its reason only from a current trusted terminal; this stub has none, so no reason is reported.
	assert.deepEqual(proof.rows,[{eventKey:'0x01',status:'PAID',txHash:HASH},{eventKey:'0x02',status:'HELD',txHash:otherHash}])
	const legacy = svc.getClPayment(CLIENT,parentOf(),true) as {status:string;rows:{eventKey:string;status:string;txHash?:string}[]}
	assert.equal(legacy.status,'HELD')
	assert.deepEqual(legacy.rows,[{eventKey:'0x01',status:'PAID',txHash:HASH},{eventKey:'0x02',status:'HELD',txHash:otherHash}])
})

test('legacy owner evidence survives a missing child journal while a new row still requires its exact child record, and an untrusted journal masks only journal-dependent rows', async (t) => {
	const {svc,internal} = await routed(t)
	const setup = async (block:number,nonce:number) => {
		const r = guardedRequest([[block,1,2n]])
		const call = {array:ARRAY,to:CONTRACT,data:r.data,sources:r.sources}
		const reservation = {client:CLIENT,paymentKey:r.idempotencyKey,fingerprint:clJobFingerprint(call)}
		internal.clAdmission.acceptJob(reservation,call,clJobSourceRows(call.data,call.sources).rows)
		const child = internal.clAdmission.nextJobs(100).find(({job}) => job.paymentKey === r.idempotencyKey)!.job
		const rows = clJobSourceRows(r.data,r.sources).rows
		const signer = Wallet.createRandom(), data = clChildCalldata(r.data,child.indexes,r.sources.map((source) => source.beneficiary))
		const raw = await signer.signTransaction({chainId:CHAIN,nonce,to:CONTRACT,data,value:0n,gasLimit:500_000n,gasPrice:1n})
		const hash = Transaction.from(raw).hash!
		internal.clAdmission.beginSigning(child,signer.address,nonce)
		internal.clAdmission.recordSigned(child,signer.address,nonce,hash)
		return {r,child,rows,signer,data,hash,raw}
	}
	const old = await setup(205,121)
	const db = (internal.clAdmission as unknown as {db:DatabaseSync}).db
	db.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(old.rows[0]!.eventKey,205,'2',CLIENT,old.r.idempotencyKey)
	db.prepare('INSERT INTO paid_events VALUES (?,?)').run(old.rows[0]!.eventKey,old.hash)
	const oldFingerprint = db.prepare('SELECT fingerprint FROM requests WHERE client=? AND payment_key=?').get(CLIENT,old.r.idempotencyKey)?.fingerprint as string
	const oldProjection = {paymentKey:old.r.idempotencyKey,requestFingerprint:oldFingerprint}
	assert.deepEqual((internal.clAdmission as unknown as {jobRowProjectionEvidence:(reservation:unknown,eventKey:string,hash:string)=>unknown})
		.jobRowProjectionEvidence({client:CLIENT,paymentKey:oldProjection.paymentKey,fingerprint:oldProjection.requestFingerprint},old.rows[0]!.eventKey,old.hash),{source:'legacy',owner:{client:CLIENT,paymentKey:old.r.idempotencyKey}},
		'old PAID evidence is attributed to its original request even though a same-hash child binding has no journal row')
	const oldProof = svc.getClPaymentProof(CLIENT,oldProjection,true) as {status:string;rows:{eventKey:string;status:string;txHash?:string}[]}
	const oldStatus = svc.getClPayment(CLIENT,oldProjection,true) as {status:string;rows:{eventKey:string;status:string;txHash?:string}[]}
	assert.deepEqual(oldProof.rows,[{eventKey:old.rows[0]!.eventKey,status:'PAID',txHash:old.hash}])
	assert.deepEqual(oldStatus.rows,oldProof.rows)
	assert.equal(oldProof.status,'SETTLED')

	const fresh = await setup(206,122)
	internal.clAdmission.recordChildPayments(fresh.child,fresh.signer.address,122,fresh.hash,[fresh.rows[0]!.eventKey],[],fresh.data,
		{chainId:CHAIN,from:fresh.signer.address,to:CONTRACT,nonce:122,value:'0',data:fresh.data,hash:fresh.hash})
	const newFingerprint = db.prepare('SELECT fingerprint FROM requests WHERE client=? AND payment_key=?').get(CLIENT,fresh.r.idempotencyKey)?.fingerprint as string
	const newProjection = {paymentKey:fresh.r.idempotencyKey,requestFingerprint:newFingerprint}
	assert.deepEqual((internal.clAdmission as unknown as {jobRowProjectionEvidence:(reservation:unknown,eventKey:string,hash:string)=>unknown})
		.jobRowProjectionEvidence({client:CLIENT,paymentKey:newProjection.paymentKey,fingerprint:newProjection.requestFingerprint},fresh.rows[0]!.eventKey,fresh.hash),{source:'row',rowSource:'legacy_settled',owner:{client:CLIENT,paymentKey:fresh.r.idempotencyKey,childId:fresh.child.childId},childId:fresh.child.childId},
		'a newly committed row identifies only the suborder that owns its index')
	const newProof = svc.getClPaymentProof(CLIENT,newProjection,true) as {status:string;rows:{eventKey:string;status:string;txHash?:string}[]}
	const newStatus = svc.getClPayment(CLIENT,newProjection,true) as {status:string;rows:{eventKey:string;status:string;txHash?:string}[]}
	assert.deepEqual(newProof.rows,[{eventKey:fresh.rows[0]!.eventKey,status:'UNKNOWN'}],
		'a missing child journal never releases a new row, even though the row and hash are durable')
	assert.deepEqual(newStatus.rows,newProof.rows)
	assert.equal(newProof.status,'UNKNOWN')
	const originalGetter = internal.txm.getTrustedTransaction.bind(internal.txm)
	const parentOnly = originalGetter(CLIENT,old.r.idempotencyKey)!
	const sameHashParent = {...parentOnly,idempotencyKey:fresh.r.idempotencyKey,clReservation:{client:CLIENT,paymentKey:fresh.r.idempotencyKey,fingerprint:newFingerprint},
		hash:fresh.hash,hashes:[fresh.hash],raw:fresh.raw,from:fresh.signer.address,to:CONTRACT,data:fresh.data,nonce:122,status:'mined' as const}
	assert.equal(sameHashParent.hash,fresh.hash)
	internal.txm.getTrustedTransaction = ((client:string,key:string) => key === fresh.r.idempotencyKey ? sameHashParent : undefined) as typeof internal.txm.getTrustedTransaction
	const parentOnlyProof = svc.getClPaymentProof(CLIENT,newProjection,true) as {status:string;rows:{eventKey:string;status:string;txHash?:string}[]}
	const parentOnlyStatus = svc.getClPayment(CLIENT,newProjection,true) as {status:string;rows:{eventKey:string;status:string;txHash?:string}[]}
	assert.deepEqual({status:parentOnlyProof.status,rows:parentOnlyProof.rows},{status:'UNKNOWN',rows:[{eventKey:fresh.rows[0]!.eventKey,status:'UNKNOWN'}]},
		'a child row cannot use the parent-key journal even when its hash is identical')
	assert.deepEqual({status:parentOnlyStatus.status,rows:parentOnlyStatus.rows},{status:'UNKNOWN',rows:parentOnlyProof.rows})
	internal.txm.getTrustedTransaction = originalGetter as typeof internal.txm.getTrustedTransaction
	internal.txm.clJournalTrusted = false
	const untrustedNew = svc.getClPaymentProof(CLIENT,newProjection,true) as {status:string;rows:{eventKey:string;status:string}[]}
	const untrustedNewLegacy = svc.getClPayment(CLIENT,newProjection,true) as {status:string;rows:{eventKey:string;status:string}[]}
	assert.deepEqual({status:untrustedNew.status,rows:untrustedNew.rows},{status:'UNKNOWN_UNTRUSTED',rows:[{eventKey:fresh.rows[0]!.eventKey,status:'UNKNOWN'}]})
	assert.deepEqual({status:untrustedNewLegacy.status,rows:untrustedNewLegacy.rows},{status:'UNKNOWN',rows:[{eventKey:fresh.rows[0]!.eventKey,status:'UNKNOWN'}]},
		'an untrusted journal never releases a new child row through the old query either')
	const untrustedOld = svc.getClPayment(CLIENT,oldProjection,true) as {status:string;rows:{eventKey:string;status:string;txHash?:string}[]}
	assert.deepEqual({status:untrustedOld.status,rows:untrustedOld.rows},{status:'SETTLED',rows:[{eventKey:old.rows[0]!.eventKey,status:'PAID',txHash:old.hash}]},
		'the old query keeps a journal-independent legacy owner row, which does not depend on the untrusted journal')
	internal.txm.clJournalTrusted = true
})

test('a real legacy no-child tick publishes its original PAID row through both queries', async (t) => {
	const {svc,internal} = await routed(t)
	const db = (internal.clAdmission as unknown as {db:DatabaseSync}).db
	const provider = internal.txm.provider(CHAIN)
	const phase = new Map<string,'settled'|'silent'>()
	let providerAcquisitions = 0, rpcReads = 0, chainReads = 0
	const originalProvider = internal.txm.provider.bind(internal.txm)
	internal.txm.provider = ((chainId:number) => { providerAcquisitions++; return originalProvider(chainId) }) as typeof internal.txm.provider
	Object.assign(provider,{
		getTransactionReceipt:async (hash:string) => { rpcReads++; const kind = phase.get(hash); const encoded = kind === 'settled' ? iface.encodeEventLog('NodeRewardSettled',[5n,wallet,2n,keccak256(AbiCoder.defaultAbiCoder().encode(['uint256','uint256'],[207n,1n]))]) : undefined
			return {status:1,hash,from:signer.address,to:CONTRACT,blockNumber:200,blockHash:'0x'+'b'.repeat(64),gasUsed:100_000n,gasPrice:1n,
				logs:encoded ? [{address:CONTRACT,topics:encoded.topics,data:encoded.data,transactionHash:hash,blockNumber:200,blockHash:'0x'+'b'.repeat(64),removed:false}] : [],contractAddress:null} },
		getBlock:async (tag:number|string) => { rpcReads++; return tag === 'finalized' ? {number:300,hash:'0x'+'b'.repeat(64)} : {number:200,hash:'0x'+'b'.repeat(64)} },
		send:async () => { chainReads++; return '0x1' },
	})
	const signer = Wallet.createRandom()
	const makeLegacy = async (block:number,index:number,kind:'settled'|'silent') => {
		const eventKey = keccak256(AbiCoder.defaultAbiCoder().encode(['uint256','uint256'],[block,index]))
		const data = iface.encodeFunctionData('settleNodeRewards',[[5n],[2n],[eventKey]])
		const paymentKey = `vdr-settle:${keccak256(data)}`
		const fingerprint = keccak256(data)
		const reservation = {client:CLIENT,paymentKey,fingerprint}
		const nonce = block
		const raw = await signer.signTransaction({chainId:CHAIN,nonce,to:CONTRACT,data,value:0n,gasLimit:500_000n,gasPrice:1n})
		const hash = Transaction.from(raw).hash!
		const now = new Date().toISOString()
		db.prepare("INSERT INTO requests (client,payment_key,fingerprint,state,wallet,nonce,hash) VALUES (?,?,?,'signed',?,?,?)")
			.run(CLIENT,paymentKey,fingerprint,signer.address.toLowerCase(),nonce,hash)
		db.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(eventKey,block,'2',CLIENT,paymentKey)
		internal.txm.save({id:`${CHAIN}:${signer.address.toLowerCase()}:${nonce}`,client:CLIENT,array:ARRAY,chainId:CHAIN,from:signer.address,to:CONTRACT,
			data,value:'0',nonce,gasLimit:'500000',type:0,gasPrice:'1',hash,hashes:[hash],raw,status:'sent',resends:0,createdAt:now,updatedAt:now,
			lastSentAt:0,idempotencyKey:paymentKey,clReservation:reservation})
		phase.set(hash,kind)
		return {reservation,eventKey,hash,nonce}
	}
	const paid = await makeLegacy(207,1,'settled')
	const empty = await makeLegacy(208,1,'silent')
	await (internal.txm as unknown as {tick():Promise<void>}).tick()
	assert.deepEqual((internal.clAdmission as unknown as {jobStatus:(reservation:unknown)=>unknown}).jobStatus(paid.reservation),
		{status:'SETTLED',rows:[{eventKey:paid.eventKey,status:'PAID',txHash:paid.hash}]},'the real tick creates only its legacy_settled row and marks the parent journal mined')
	const identity = {paymentKey:paid.reservation.paymentKey,requestFingerprint:paid.reservation.fingerprint}
	const before = {providerAcquisitions,rpcReads,chainReads}
	const proof = svc.getClPaymentProof(CLIENT,identity,true) as {status:string;rows:{eventKey:string;status:string;txHash?:string}[]}
	const legacy = svc.getClPayment(CLIENT,identity,true) as {status:string;rows:{eventKey:string;status:string;txHash?:string}[]}
	assert.deepEqual([proof,legacy].map((answer) => ({status:answer.status,rows:answer.rows})),[
		{status:'SETTLED',rows:[{eventKey:paid.eventKey,status:'PAID',txHash:paid.hash}]},
		{status:'SETTLED',rows:[{eventKey:paid.eventKey,status:'PAID',txHash:paid.hash}]},
	],'both independent queries publish the legacy result under its original PAID row')
	assert.deepEqual({providerAcquisitions,rpcReads,chainReads},before,'both queries project local legacy evidence with zero chain access')
	const emptyProof = svc.getClPaymentProof(CLIENT,{paymentKey:empty.reservation.paymentKey,requestFingerprint:empty.reservation.fingerprint},true) as {status:string;rows:{status:string}[]}
	const emptyLegacy = svc.getClPayment(CLIENT,{paymentKey:empty.reservation.paymentKey,requestFingerprint:empty.reservation.fingerprint},true) as {status:string;rows:{status:string}[]}
	assert.notEqual(emptyProof.status,'SETTLED','a no-log legacy tick cannot invent payment')
	assert.notEqual(emptyLegacy.status,'SETTLED')
	assert.ok(emptyProof.rows.every((row) => row.status !== 'PAID'))
	assert.ok(emptyLegacy.rows.every((row) => row.status !== 'PAID'))
	const getTrusted = internal.txm.getTrustedTransaction.bind(internal.txm)
	const realRecord = getTrusted(CLIENT,paid.reservation.paymentKey) as TxRecord
		for (const record of [undefined,{...realRecord,status:'sent'},{...realRecord,hash:HASH},{...realRecord,client:'vdr-other'}] as const) {
		internal.txm.getTrustedTransaction = ((client:string,key:string) => key === paid.reservation.paymentKey ? record : getTrusted(client,key)) as typeof internal.txm.getTrustedTransaction
		const p = svc.getClPaymentProof(CLIENT,identity,true) as {status:string;rows:{status:string}[]}
		const l = svc.getClPayment(CLIENT,identity,true) as {status:string;rows:{status:string}[]}
		assert.notEqual(p.status,'SETTLED')
		assert.notEqual(l.status,'SETTLED')
		assert.ok(p.rows.every((row) => row.status !== 'PAID'))
		assert.ok(l.rows.every((row) => row.status !== 'PAID'))
	}
	internal.txm.getTrustedTransaction = getTrusted as typeof internal.txm.getTrustedTransaction
		const rawMisaligned = {...realRecord,value:'1'}
	internal.txm.getTrustedTransaction = ((client:string,key:string) => key === paid.reservation.paymentKey ? rawMisaligned : getTrusted(client,key)) as typeof internal.txm.getTrustedTransaction
	const rawMismatchProof = svc.getClPaymentProof(CLIENT,identity,true) as {status:string;rows:{eventKey:string;status:string;txHash?:string}[]}
	const rawMismatchStatus = svc.getClPayment(CLIENT,identity,true) as {status:string;rows:{eventKey:string;status:string;txHash?:string}[]}
	assert.deepEqual({status:rawMismatchProof.status,rows:rawMismatchProof.rows},{status:'UNKNOWN',rows:[{eventKey:paid.eventKey,status:'UNKNOWN'}]},
		'a single raw-to-record value mismatch cannot publish the real legacy row')
	assert.deepEqual({status:rawMismatchStatus.status,rows:rawMismatchStatus.rows},{status:'UNKNOWN',rows:rawMismatchProof.rows})
	internal.txm.getTrustedTransaction = getTrusted as typeof internal.txm.getTrustedTransaction
	const oldQueryKeys = Object.keys(legacy).sort()
	internal.txm.clJournalTrusted = false
	const untrusted = svc.getClPaymentProof(CLIENT,identity,true) as {status:string;rows:{eventKey:string;status:string;txHash?:string}[]}
	const untrustedLegacy = svc.getClPayment(CLIENT,identity,true) as {status:string;rows:{eventKey:string;status:string;txHash?:string}[]}
	assert.deepEqual({status:untrusted.status,rows:untrusted.rows},{status:'UNKNOWN_UNTRUSTED',rows:[{eventKey:paid.eventKey,status:'UNKNOWN'}]})
	assert.deepEqual({status:untrustedLegacy.status,rows:untrustedLegacy.rows},{status:'UNKNOWN',rows:[{eventKey:paid.eventKey,status:'UNKNOWN'}]},
		'the old query masks journal-dependent legacy_settled rows without changing its status vocabulary or adding fields')
	assert.deepEqual(Object.keys(untrustedLegacy).sort(),oldQueryKeys,'the old query retains its exact public key set')
	assert.deepEqual(Object.keys(untrustedLegacy.rows[0]!).sort(),['eventKey','status'],'an untrusted local terminal row carries no hash')
})

test('a missing journal record cannot release a newly committed row as PAID', async (t) => {
	const svc = await service(t)
	const internal = svc as unknown as Internals
	internal.clAdmission.jobStatus = () => ({status:'SETTLED',rows:[{eventKey:'0x01',status:'PAID',txHash:HASH}]})
	internal.clAdmission.jobRowProjectionEvidence = () => ({source:'row',rowSource:'settled',owner:{client:CLIENT,paymentKey:parentOf().paymentKey,childId:'child-a'},childId:'child-a'})
	internal.txm.getTrustedTransaction = () => undefined
	const proof = svc.getClPaymentProof(CLIENT,parentOf(),true) as {status:string;rows:{eventKey:string;status:string}[]}
	assert.equal(proof.status,'UNKNOWN')
	assert.deepEqual(proof.rows,[{eventKey:'0x01',status:'UNKNOWN'}])
	const legacy = svc.getClPayment(CLIENT,parentOf(),true) as {status:string;rows:{eventKey:string;status:string}[]}
	assert.equal(legacy.status,'UNKNOWN')
	assert.deepEqual(legacy.rows,[{eventKey:'0x01',status:'UNKNOWN'}])
})

test('an untrusted journal answers UNKNOWN_UNTRUSTED, and no row of it is optimistic', async (t) => {
	const svc = await service(t)
	const internal = svc as unknown as Internals
	const hash = '0x' + 'cc'.repeat(32)
	internal.clAdmission.jobStatus = () => ({ status: 'SETTLED', rows: [{ eventKey: '0x01', status: 'PAID', txHash: hash }] })
	internal.clAdmission.jobRowProjectionEvidence = () => ({source:'row',rowSource:'settled',owner:{client:CLIENT,paymentKey:parentOf().paymentKey,childId:'child-known'},childId:'child-known'})
	internal.txm.getTrustedTransaction = () => ({status:'mined',hash})
	const trusted = svc.getClPaymentProof(CLIENT, parentOf(), true) as { status: string; rows: unknown[] }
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

test('a held proof row is bound to a real signed child transaction and its durable parent ownership', async (t) => {
	const svc = await service(t)
	const internal = svc as unknown as Internals
	const request = guardedRequest([[123, 7, 99n]])
	const call = { array: ARRAY, to: CONTRACT, data: request.data, sources: request.sources }
	const parent = { client: CLIENT, paymentKey: request.idempotencyKey, fingerprint: clJobFingerprint(call) }
	const rows = clJobSourceRows(call.data, call.sources).rows
	internal.clAdmission.acceptJob(parent, call, rows)
	const job = internal.clAdmission.nextJobs(1)[0]!.job as unknown as { client: string; paymentKey: string; fingerprint: string; childId: string; indexes: number[]; call: typeof call }
	const from = internal.activeAddresses(ARRAY)[0]!
	const nonce = 1
	const raw = internal.keyring.signTransaction(from, Transaction.from({ chainId: CHAIN, nonce, type: 2, to: CONTRACT,
		data: call.data, value: 0n, gasLimit: 200_000n, maxFeePerGas: 4n, maxPriorityFeePerGas: 1n }))
	const terminalHash = Transaction.from(raw).hash!
	;(internal.clAdmission as unknown as { beginSigning(job: unknown, wallet: string, nonce: number): void }).beginSigning(job, from, nonce)
	;(internal.clAdmission as unknown as { recordSigned(job: unknown, wallet: string, nonce: number, hash: string): void }).recordSigned(job, from, nonce, terminalHash)
	;(internal.clAdmission as unknown as { recordChildReverted(job: unknown, wallet: string, nonce: number, hash: string): void }).recordChildReverted(job, from, nonce, terminalHash)
	;(internal.txm as unknown as { save(record: unknown): void }).save({
		id: `${CHAIN}:${from.toLowerCase()}:${nonce}`, client: CLIENT, idempotencyKey: job.childId, array: ARRAY, chainId: CHAIN,
		from, to: CONTRACT, data: call.data, value: '0', nonce, gasLimit: '200000', type: 2, maxFeePerGas: '4', maxPriorityFeePerGas: '1',
		hash: terminalHash, hashes: [terminalHash], raw, status: 'reverted', resends: 0, clHandoffComplete: true,
		createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastSentAt: 0,
		clReservation: { client: CLIENT, paymentKey: parent.paymentKey, fingerprint: parent.fingerprint, childId: job.childId },
	})
	const proof = svc.getClPaymentProof(CLIENT, { paymentKey: parent.paymentKey, requestFingerprint: parent.fingerprint }, true) as {
		rows: { eventKey: string; status: string; reason?: string; txHash?: string }[]
	}
	assert.deepEqual(proof.rows, [{ eventKey: rows[0]!.eventKey, status: 'HELD', txHash: terminalHash, reason: 'reverted' }])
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
	const skippedHash = `0x${'7'.repeat(64)}`
	internal.clAdmission.jobRowProjectionEvidence = (_reservation,eventKey) => {
		const childId = eventKey === '0x01' ? 'child-1' : 'child-2'
		return {source:'row',rowSource:'settled',owner:{client:CLIENT,paymentKey:parent.paymentKey,childId},childId}
	}
	internal.txm.getTrustedTransaction = (_client,keyName) => ({status:'mined',hash:keyName === 'child-2' ? skippedHash : HASH})
	internal.clAdmission.jobStatus = () => ({ status: 'SETTLED', rows: [{ eventKey: '0x01', status: 'PAID', txHash: HASH }] })
	const settled = getPaymentProof<Record<string,unknown>>(svc,CLIENT,parent,true)
	assert.deepEqual(settled.failures, [HASH])
	assert.equal('lastFailure' in settled, false, 'a settled parent reports no last failure')
	internal.clAdmission.jobStatus = () => ({ status: 'PENDING', rows: [{ eventKey: '0x01', status: 'PAID',txHash:HASH }, { eventKey: '0x02', status: 'SKIPPED',txHash:skippedHash }] })
	const finished = svc.getClPaymentProof(CLIENT, parent, true) as Record<string, unknown>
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
		// 3.1 (CL-PERF-01): the journal-history query was removed; service.ts now passes !clJournalTrustedNow() to acceptJob's hasSignerHistory.
		;(internal.txm as unknown as { clJournalTrusted: boolean }).clJournalTrusted = false
		internal.openClStop = () => ({ recheck: async () => undefined, close: () => undefined })
		const refusal = await refusalOf(svc, params(), auth)
		assert.ok(refusal instanceof SignerError)
		assert.equal(refusal.code, ErrorCode.UPSTREAM, 'an untrusted journal must not create a new job')
		assert.match(refusal.message, /legacy CL signer history has no matching admission owner/, 'the refusal comes from the hasSignerHistory branch of acceptJob, so service.ts reached the journal check')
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
