import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Interface, Transaction, Wallet, keccak256 } from 'ethers'
import type { Alerter } from '../src/alerts'
import type { AuditLog } from '../src/audit'
import type { ClAdmission } from '../src/clAdmission'
import type { ScopeWork } from '../src/clScopeStop'
import type { Keyring } from '../src/keyring'
import { TxManager, type SendRequest, type TxRecord } from '../src/txManager'

// Synthetic fixtures only: generated wallets and in-memory RPC answers, with no network. Provider methods are replaced on the instance,
// as the other transaction-manager fixtures do.
const CHAIN = 224422
const CNET = 10n ** 18n
const PAYEE = '0x1000000000000000000000000000000000000001'
const CL_TARGET = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const guarded = new Interface(['function settleNodeRewardsGuarded(uint256[] guardianIds,uint256[] amounts,bytes32[] eventKeys,address[] expectedBeneficiaries)'])
const coverage = async () => ({ pending: 0, unknown: 0 })
const noop = () => undefined
const now = new Date().toISOString()
const SIGNER_KEY = '0x' + '61'.repeat(32)
const BLOCK = `0x${'66'.repeat(32)}`

type Counters = { signs: number; broadcasts: string[] }
type Funds = { balance: bigint | Error }

function managerFor(dir: string, signer: Wallet, counters: Counters, funds: Funds, stop?: unknown): TxManager {
	const key = {
		unlocked: true,
		info: () => ({ role: 'pm' }),
		signTransaction: (_from: string, tx: Transaction) => {
			counters.signs++
			tx.signature = signer.signingKey.sign(tx.unsignedHash)
			return tx.serialized
		},
	}
	const txm = new TxManager({ [CHAIN]: { rpcUrls: ['http://127.0.0.1:1'], resendAfterMs: 0, maxResends: 2, receiptPollMs: 1000 } },
		key as unknown as Keyring, { write: noop } as unknown as AuditLog, { send: noop } as unknown as Alerter, join(dir, 'journal'), 0, stop as never)
	txm.setClDailyBudgetResolver(() => null)
	Object.assign(txm.provider(CHAIN), {
		getBalance: async () => {
			if (funds.balance instanceof Error) throw funds.balance
			return funds.balance
		},
		getFeeData: async () => ({ maxFeePerGas: 4n, maxPriorityFeePerGas: 1n, gasPrice: 4n }),
		getTransactionCount: async () => 0,
		broadcastTransaction: async (raw: string) => {
			counters.broadcasts.push(raw)
			return { hash: Transaction.from(raw).hash! }
		},
	})
	return txm
}

function request(from: string): SendRequest {
	return {
		client: 'cl-balance-observer', method: 'topup', array: 'PM', chainId: CHAIN, candidates: [from], to: PAYEE, data: '0x', value: 1n,
		gasLimit: 21_000n, maxInflightPerKey: 1, skipSimulation: true, skipPostSignCheck: true, idempotencyKey: `balance-observer:${from}`,
	}
}

test('a balance below the worst-case gas is observed, and the payment is refused unsigned', async (t: TestContext) => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-observer-short-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const signer = new Wallet(SIGNER_KEY)
	const counters: Counters = { signs: 0, broadcasts: [] }
	const txm = managerFor(dir, signer, counters, { balance: 50_000n })
	const observed: Array<[number, string, bigint]> = []
	txm.setBalanceObserver((chainId, from, balance) => { observed.push([chainId, from, balance]) })
	await assert.rejects(txm.send(request(signer.address)), /below worst-case gas/)
	assert.deepEqual(observed, [[CHAIN, signer.address, 50_000n]], 'the observer sees the balance the signing read found')
	assert.equal(counters.signs, 0, 'the payment is not signed')
	assert.equal(counters.broadcasts.length, 0, 'nothing is broadcast')
})

test('a throwing balance observer does not block a payment that has enough balance', async (t: TestContext) => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-observer-throws-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const signer = new Wallet(SIGNER_KEY)
	const counters: Counters = { signs: 0, broadcasts: [] }
	const txm = managerFor(dir, signer, counters, { balance: CNET })
	let calls = 0
	txm.setBalanceObserver(() => { calls++; throw new Error('observer failure') })
	const sent = await txm.send(request(signer.address))
	assert.equal(calls, 1, 'the observer is called once')
	assert.equal(sent.status, 'sent', 'the payment still goes out')
	assert.equal(counters.signs, 1, 'the payment is signed once')
	assert.equal(counters.broadcasts.length, 1, 'and broadcast once')
})

test('a failed balance read reaches no observer and fails the payment before any signature', async (t: TestContext) => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-observer-read-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const signer = new Wallet(SIGNER_KEY)
	const counters: Counters = { signs: 0, broadcasts: [] }
	const txm = managerFor(dir, signer, counters, { balance: new Error('rpc down') })
	let calls = 0
	txm.setBalanceObserver(() => { calls++ })
	await assert.rejects(txm.send(request(signer.address)), /balance read failed/)
	assert.equal(calls, 0, 'no balance was read, so the observer is not called')
	assert.equal(counters.signs, 0)
	assert.equal(counters.broadcasts.length, 0)
})

test('a reserved settlement refused at its first broadcast is replaced next tick, while an original receipt still wins', async (t: TestContext) => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-observer-first-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const signer = new Wallet(SIGNER_KEY)
	// As in the replay case below: the fence is a pass-through that runs the callback with a work object.
	const fence = { withWork: async (_route: unknown, callback: (work: ScopeWork) => unknown) => callback({ effect: (_key: string, run: () => unknown) => run() } as unknown as ScopeWork) }
	const counters: Counters = { signs: 0, broadcasts: [] }
	const txm = managerFor(dir, signer, counters, { balance: CNET }, fence)
	// The failure record is recorded here, not swallowed: the refused broadcast below must leave it untouched.
	const noted: unknown[][] = []
	const ledger = {
		isQueued: () => false, beginSigning: noop, recordSigned: noop, legacyReceiptBinding: () => true, walletHasUncertainClaim: () => false,
		noteFailure: (...args: unknown[]) => { noted.push(args) }, clearLastFailure: noop,
	}
	txm.setClAdmission(ledger as unknown as ClAdmission, () => ({ recheck: async () => undefined, close: noop }), true)
	const provider = txm.provider(CHAIN)
	let refuse = true
	let receipt: unknown = null
	Object.assign(provider, {
		broadcastTransaction: async (raw: string) => {
			counters.broadcasts.push(raw)
			if (refuse) throw new Error('insufficient funds for gas * price + value')
			return { hash: Transaction.from(raw).hash! }
		},
		getTransaction: async () => null,
		getTransactionReceipt: async () => receipt,
		getBlock: async (tag: unknown) => (tag === 'finalized' ? { number: 10 } : { number: 10, hash: BLOCK }),
	})
	const data = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [keccak256('0x02')], [signer.address]])
	const reservation = { client: 'claim', paymentKey: `vdr-settle:${keccak256(data)}`, fingerprint: keccak256(data) }
	const current = () => txm.get({ idempotencyKey: reservation.paymentKey, client: 'claim' })
	const tick = () => (txm as unknown as { tick(): Promise<void> }).tick()
	const request: SendRequest = {
		client: 'claim', method: 'settleNodeRewardsGuarded', array: 'cl', chainId: CHAIN, candidates: [signer.address], to: CL_TARGET, data, value: 0n,
		gasLimit: 200_000n, maxInflightPerKey: 1, skipSimulation: true, skipPostSignCheck: true, idempotencyKey: reservation.paymentKey, clReservation: reservation,
		clGasLimits: new Map([[signer.address, 200_000n]]),
	}
	await assert.rejects(txm.send(request))
	assert.deepEqual(noted, [], 'a refused broadcast, insufficient funds included, is not recorded as a failure of its parent')
	assert.equal(current()?.status, 'sent', 'a refused first broadcast leaves the reserved record sent')
	assert.equal(current()?.firstBroadcastRejected, true, 'the refusal is durably distinguished from an unknown broadcast result')
	assert.equal(txm.inflightCount(CHAIN, signer.address), 1, 'the signed settlement keeps its original nonce occupied')
	assert.equal(counters.signs, 1, 'the payment is signed once')
	assert.equal(counters.broadcasts.length, 1, 'the first broadcast was refused')
	const nonce = current()?.nonce
	const raw = counters.broadcasts[0]!
	await tick()
	assert.equal(counters.broadcasts.length, 2, 'the next tick attempts a zero-value same-nonce replacement')
	const cancelRaw = current()?.cancel?.raw
	assert.ok(cancelRaw)
	assert.equal(counters.broadcasts[1], cancelRaw, 'the refused original is not replayed after certain rejection')
	assert.notEqual(cancelRaw, raw)
	assert.equal(Transaction.from(cancelRaw).value, 0n)
	assert.equal(counters.signs, 2, 'the one required replacement is signed once')
	assert.equal(current()?.nonce, nonce, 'the replacement keeps the original nonce')
	refuse = false
	await tick()
	assert.equal(counters.broadcasts.length, 3, 'the same replacement raw is rebroadcast')
	assert.equal(counters.broadcasts[2], cancelRaw)
	assert.equal(counters.signs, 2, 'replaying the replacement signs nothing')
	receipt = { hash: Transaction.from(raw).hash!, from: signer.address, to: CL_TARGET, status: 1, blockNumber: 10, blockHash: BLOCK, logs: [], gasUsed: 21_000n, gasPrice: 4n }
	await tick()
	assert.equal(current()?.status, 'mined', 'the receipt of the original payment wins over its replacement')
	assert.equal(counters.signs, 2, 'no second payment is signed')
	assert.deepEqual(noted, [], 'no step of the replayed payment records a failure')
})

test('a current-process CL signature reports proven only after the terminal journal save', async (t: TestContext) => {
	const dir = mkdtempSync(join(tmpdir(),'cl-observer-process-signed-'))
	t.after(() => rmSync(dir,{recursive:true,force:true}))
	const signer = new Wallet(SIGNER_KEY)
	const fence = {withWork:async (_route:unknown,callback:(work:ScopeWork)=>unknown) => callback({effect:(_key:string,run:()=>unknown)=>run()} as unknown as ScopeWork)}
	const counters:Counters = {signs:0,broadcasts:[]}
	const txm = managerFor(dir,signer,counters,{balance:CNET},fence)
	const legacyIface = new Interface([
		'function settleNodeRewards(uint256[] guardianIds,uint256[] amounts,bytes32[] eventKeys)',
		'event NodeRewardSettled(uint256 indexed guardianId,address indexed beneficiary,uint256 amount,bytes32 indexed eventKey)',
	])
	const eventKey = keccak256('0x99')
	const data = legacyIface.encodeFunctionData('settleNodeRewards',[[5n],[1n],[eventKey]])
	const reservation = {client:'claim',paymentKey:`vdr-settle:${keccak256(data)}`,fingerprint:keccak256(data)}
	const ledger = {
		beginSigning:noop,recordSigned:noop,clearLastFailure:noop,legacyReceiptBinding:()=>true,walletHasUncertainClaim:()=>false,
		recordLegacyPaidOutcome:(_reservation:unknown,_from:string,_nonce:number,hash:string,transaction:unknown,identity:{recordId:string;originalHash:string;signedByProcess:boolean}) => ({
			...identity,status:'proven',parent:{client:reservation.client,paymentKey:reservation.paymentKey,fingerprint:reservation.fingerprint},child:null,transaction,
			rows:[{eventKey,result:'PAID',source:'settled'}],disputedKeys:[],
		}),
	}
	txm.setClAdmission(ledger as unknown as ClAdmission,() => ({recheck:async()=>undefined,close:noop}),true)
	let receipt:unknown = null
	const provider = txm.provider(CHAIN)
	Object.assign(provider,{
		getTransactionReceipt:async () => receipt,
		getBlock:async (tag:unknown) => tag === 'finalized' ? {number:10,hash:BLOCK} : {number:10,hash:BLOCK},
	})
	const snapshots:{status?:string;state:string|undefined;journalStatus:string;count:number}[] = []
	const identities:{recordId:string;originalHash:string;signedByProcess:boolean}[] = []
	let count = 0
	txm.onClObservation((observation) => {
		count++
		const journal = readFileSync(join(dir,'journal'),'utf8').trim().split('\n')
		snapshots.push({status:observation.status,state:txm.get({client:reservation.client,idempotencyKey:reservation.paymentKey})?.status,
			journalStatus:(JSON.parse(journal.at(-1)!) as {status:string}).status,count})
		identities.push({recordId:observation.recordId,originalHash:observation.originalHash,signedByProcess:observation.signedByProcess})
	})
	const sent = await txm.send({client:reservation.client,array:'cl',chainId:CHAIN,candidates:[signer.address],to:CL_TARGET,data,value:0n,
		gasLimit:200_000n,maxInflightPerKey:1,skipSimulation:true,skipPostSignCheck:true,idempotencyKey:reservation.paymentKey,clReservation:reservation,
		clGasLimits:new Map([[signer.address,200_000n]])})
	const hash = sent.hash!
	const encoded = legacyIface.encodeEventLog('NodeRewardSettled',[5n,signer.address,1n,eventKey])
	receipt = {hash,from:signer.address,to:CL_TARGET,status:1,blockNumber:10,blockHash:BLOCK,logs:[{address:CL_TARGET,topics:encoded.topics,data:encoded.data,transactionHash:hash,blockNumber:10,blockHash:BLOCK}],gasUsed:21_000n,gasPrice:4n}
	await (txm as unknown as {tick():Promise<void>}).tick()
	assert.equal(snapshots.length,1)
	assert.deepEqual(snapshots[0],{status:'proven',state:'mined',journalStatus:'mined',count:1},
		'the callback sees a current-process signature and the saved terminal journal immediately')
	assert.deepEqual(identities,[{recordId:`${CHAIN}:${signer.address.toLowerCase()}:0`,originalHash:hash,signedByProcess:true}],
		'a signature made by this process is identified by its original hash exactly once')
	assert.equal(counters.signs,1)
})

test('a payment accepted at its first broadcast clears its parent\'s last failure and records no failure', async (t: TestContext) => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-observer-clear-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const signer = new Wallet(SIGNER_KEY)
	const fence = { withWork: async (_route: unknown, callback: (work: ScopeWork) => unknown) => callback({ effect: (_key: string, run: () => unknown) => run() } as unknown as ScopeWork) }
	const counters: Counters = { signs: 0, broadcasts: [] }
	const txm = managerFor(dir, signer, counters, { balance: CNET }, fence)
	const noted: unknown[][] = []
	const cleared: unknown[][] = []
	const ledger = {
		isQueued: () => false, beginSigning: noop, recordSigned: noop, legacyReceiptBinding: () => true, walletHasUncertainClaim: () => false,
		noteFailure: (...args: unknown[]) => { noted.push(args) }, clearLastFailure: (...args: unknown[]) => { cleared.push(args) },
	}
	txm.setClAdmission(ledger as unknown as ClAdmission, () => ({ recheck: async () => undefined, close: noop }), true)
	Object.assign(txm.provider(CHAIN), {
		broadcastTransaction: async (raw: string) => {
			counters.broadcasts.push(raw)
			return { hash: Transaction.from(raw).hash! }
		},
		getTransaction: async () => null,
		getTransactionReceipt: async () => null,
	})
	const data = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [keccak256('0x03')], [signer.address]])
	const reservation = { client: 'claim', paymentKey: `vdr-settle:${keccak256(data)}`, fingerprint: keccak256(data) }
	const sent = await txm.send({
		client: 'claim', method: 'settleNodeRewardsGuarded', array: 'cl', chainId: CHAIN, candidates: [signer.address], to: CL_TARGET, data, value: 0n,
		gasLimit: 200_000n, maxInflightPerKey: 1, skipSimulation: true, skipPostSignCheck: true, idempotencyKey: reservation.paymentKey, clReservation: reservation,
		clGasLimits: new Map([[signer.address, 200_000n]]),
	})
	assert.equal(sent.status, 'sent')
	assert.equal(counters.broadcasts.length, 1, 'the node accepts the first broadcast')
	assert.equal(cleared.length, 1, 'the accepted send clears the last failure of its parent once')
	assert.deepEqual(cleared[0]?.[0], reservation, 'and clears the record of this parent')
	assert.deepEqual(noted, [], 'an accepted send records no failure')
})

test('a settlement replay refused for insufficient funds stays sent and replays only the original raw, with no new signature or nonce', async (t: TestContext) => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-observer-replay-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const signer = new Wallet(SIGNER_KEY)
	// darwin has no scope fence, so the fence is a pass-through that runs the callback with a work object (as the service fixture does).
	const fence = { withWork: async (_route: unknown, callback: (work: ScopeWork) => unknown) => callback({ effect: (_key: string, run: () => unknown) => run() } as unknown as ScopeWork) }
	const data = guarded.encodeFunctionData('settleNodeRewardsGuarded', [[5n], [1n], [keccak256('0x01')], [signer.address]])
	const signed = Transaction.from({ chainId: CHAIN, nonce: 7, type: 2, to: CL_TARGET, data, value: 0, gasLimit: 200_000, maxFeePerGas: 4, maxPriorityFeePerGas: 1 })
	signed.signature = signer.signingKey.sign(signed.unsignedHash)
	const raw = signed.serialized
	const hash = signed.hash!
	assert.ok(hash)
	const reservation = { client: 'claim', paymentKey: `vdr-settle:${keccak256(data)}`, fingerprint: keccak256(data) }
	const row: TxRecord = {
		id: 'cl-observer-replay', client: 'claim', array: 'cl', chainId: CHAIN, from: signer.address, to: CL_TARGET, data, value: '0', nonce: 7,
		gasLimit: '200000', type: 2, hash, hashes: [hash], raw, status: 'sent', resends: 0, createdAt: now, updatedAt: now, lastSentAt: 0,
		idempotencyKey: reservation.paymentKey, clReservation: reservation,
	}
	writeFileSync(join(dir, 'journal'), `${JSON.stringify(row)}\n`)
	const counters: Counters = { signs: 0, broadcasts: [] }
	const txm = managerFor(dir, signer, counters, { balance: 0n }, fence)
	txm.setClAdmission({ recordSigned: () => undefined, legacyReceiptBinding: () => true } as unknown as ClAdmission, () => ({ recheck: async () => undefined, close: noop }), true)
	const provider = txm.provider(CHAIN)
	const refuse = async (raw: string) => {
		counters.broadcasts.push(raw)
		throw new Error('insufficient funds for gas * price + value')
	}
	const accept = async (raw: string) => {
		counters.broadcasts.push(raw)
		return { hash: Transaction.from(raw).hash! }
	}
	const tick = () => (txm as unknown as { tick(): Promise<void> }).tick()
	const current = () => txm.get({ idempotencyKey: reservation.paymentKey, client: 'claim' })

	Object.assign(provider, { broadcastTransaction: refuse, getTransactionReceipt: async () => null })
	await tick()
	assert.equal(counters.broadcasts.length, 1, 'the node refuses the replay once')
	assert.equal(counters.broadcasts[0], raw, 'the replay carries the original raw')
	assert.equal(current()?.status, 'sent', 'a refused replay leaves the row sent')
	assert.equal(counters.signs, 0, 'the replay signs nothing')

	Object.assign(provider, { broadcastTransaction: accept })
	await tick()
	assert.equal(counters.broadcasts.length, 2, 'once funded, the same raw is replayed')
	assert.equal(counters.broadcasts[1], raw)
	assert.equal(counters.signs, 0, 'still no new signature')
	assert.equal(current()?.nonce, 7, 'the nonce is unchanged')
	assert.equal(current()?.status, 'sent', 'inclusion is observed through the receipt path, which this fixture does not simulate')
})
