import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { FeeData, Transaction, Wallet } from 'ethers'
import { AuditLog } from '../src/audit'
import { ClAdmission, initializeClAdmission } from '../src/clAdmission'
import { CL_SCOPE, ClScopeStop, type ScopeWork } from '../src/clScopeStop'
import { ErrorCode, SignerError } from '../src/errors'
import { Keyring } from '../src/keyring'
import { TxManager, requestFingerprint, type SendRequest, type TxRecord } from '../src/txManager'
import { WalletCluster } from '../src/walletCluster'

const CHAIN = 224422
const CLIENT = 'claim'
const TO = '0x' + '12'.repeat(20)
const HASH = '0x' + '34'.repeat(32)
const passWork = { effect: (_key:string,invoke:()=>unknown|Promise<unknown>) => invoke() } as unknown as ScopeWork
const dirFor = (t: TestContext): string => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-s6-gas-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	return dir
}
function manager(dir: string): TxManager {
	return new TxManager({ [CHAIN]: { rpcUrls: ['http://127.0.0.1:1'] } }, new Keyring(),
		new AuditLog(join(dir, 'audit')), { send() {} }, join(dir, 'journal'), 0)
}
type EstimateClGas = (request: SendRequest, candidates: readonly string[]) => Promise<{
	limits: ReadonlyMap<string,bigint>; allOverCap: boolean; allEstimateFailed?: boolean; failureReason?: string
}>
type GasReservation = { client: string; paymentKey: string; fingerprint: string; childId?: string }
type RecordGasRefusal = (reservation: GasReservation, eventKeys: readonly string[]) => boolean
type GetWithdrawRefusal = (client: string, paymentKey: string) => { code: number; reason: string; requestFingerprint: string } | null
type IntentOutcome = 'committed' | 'not-committed' | 'unknown'
type RecoverIntent = (route: typeof CL_SCOPE, key: string, verify: () => IntentOutcome) => Promise<IntentOutcome>
function comparisonRequest(from: string, count = 2): SendRequest {
	const request: Record<string, unknown> = {
		client: CLIENT, array: 'cl', chainId: CHAIN, candidates: [from], from, to: TO, data: '0x12345678', value: 0n,
		gasLimit: 100_000n, maxGas: 100_000n, maxInflightPerKey: 1, idempotencyKey: 'vdr-withdraw:' + HASH,
		clWithdrawBatchCount: count, clRequestFingerprint: HASH, uncappedSimulation: true,
	}
	return request as unknown as SendRequest
}

test('CL estimate uses the effective cap strictly: equal is eligible, only complete successful over-cap candidates qualify', async (t) => {
	const dir = dirFor(t)
	const txm = manager(dir)
	const provider = txm.provider(CHAIN)
	const estimateClGas: EstimateClGas = txm.estimateClGas.bind(txm)
	provider.getFeeData = async () => new FeeData(1n, 1n, 1n)
	provider.getBalance = async () => 10n ** 30n
	const a = Wallet.createRandom().address
	const b = Wallet.createRandom().address
	let estimates = new Map([[a, 100_000n], [b, 100_001n]])
	provider.estimateGas = async ({ from }) => estimates.get(String(from))!
	const req: SendRequest = { ...comparisonRequest(a, 1), gasLimit: 200_000n, maxGas: 170_000n }
	const exact = await estimateClGas(req, [a])
	assert.deepEqual([...exact.limits], [[a, 170_000n]], 'estimate × 120% + 50,000 equal to min(gasLimit,maxGas) remains sendable')
	assert.equal(exact.allOverCap, false, 'negative control: removing the strict-greater condition would falsely reject this equality')
	const over = await estimateClGas({ ...req, maxGas: 169_999n }, [a])
	assert.deepEqual([...over.limits], [])
	assert.equal(over.allOverCap, true, 'one fully successful candidate strictly above the effective cap is over-cap')
	estimates = new Map([[a, 100_001n], [b, 1n]])
	provider.estimateGas = async ({ from }) => {
		if (String(from) === b) throw new Error('node read failed')
		return estimates.get(String(from))!
	}
	const partial = await estimateClGas({ ...req, maxGas: 169_999n }, [a, b])
	assert.equal(partial.limits.has(a), false, 'a successful but over-cap candidate is not eligible')
	assert.equal(partial.allOverCap, false, 'an over-cap estimate plus a failed candidate is not all-over-cap evidence')
	assert.equal(partial.allEstimateFailed, false)
	estimates.set(a,90_000n)
	const usablePartial = await estimateClGas({ ...req, maxGas: 169_999n }, [a, b])
	assert.equal(usablePartial.limits.get(a),158_000n,'a successful candidate is used despite another candidate estimate failing')
	assert.equal(usablePartial.allOverCap,false)
	provider.estimateGas = async () => { throw new Error('node unavailable') }
	const noCandidates = await estimateClGas(req, [])
	assert.equal(noCandidates.allOverCap,false,'an empty wallet set is never gas-limit evidence')
	assert.equal(noCandidates.allEstimateFailed,false)
	const allFailed = await estimateClGas(req, [a, b])
	assert.equal(allFailed.allOverCap, false)
	assert.equal(allFailed.allEstimateFailed, true, 'all failed complete candidates classify as an execution/node fault, not over-cap')
})

test('CL wallet selection reserves every unmined gas upper bound plus the next transaction', async (t) => {
	const dir = dirFor(t)
	const txm = manager(dir)
	const provider = txm.provider(CHAIN)
	provider.getFeeData = async () => new FeeData(2n, 2n, 1n)
	provider.estimateGas = async () => 100_000n
	let balance = 500_000n
	provider.getBalance = async () => balance
	const wallet = Wallet.createRandom()
	const record: TxRecord = {
		id: `${CHAIN}:${wallet.address.toLowerCase()}:0`, client: CLIENT, array: 'cl', chainId: CHAIN, from: wallet.address,
		to: TO, data: '0x12345678', value: '0', nonce: 0, gasLimit: '100000', type: 2, maxFeePerGas: '3',
		hash: HASH, hashes: [HASH], raw: '0x', status: 'sent', resends: 0, createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(), lastSentAt: Date.now(), idempotencyKey: 'pending',
	}
	const internals = txm as unknown as { records: Map<string, TxRecord> }
	internals.records.set(record.id, record)
	const request = { ...comparisonRequest(wallet.address, 1), gasLimit: 170_000n, maxGas: 170_000n, maxGasPriceWei: 2n }
	const estimate = txm.estimateClGas.bind(txm)
	const insufficient = await estimate(request, [wallet.address])
	assert.equal(insufficient.limits.has(wallet.address), false, 'existing 100,000×3 and next 170,000×2 exceed the 500,000 balance')
	record.status = 'mined'
	const minedNoLongerReserves = await estimate(request, [wallet.address])
	assert.equal(minedNoLongerReserves.limits.get(wallet.address), 170_000n, 'a mined payment releases its gas reserve before finality')
	balance = 0n
	const noBalance = await estimate(request, [wallet.address])
	assert.equal(noBalance.limits.has(wallet.address), false, 'confirmed zero balance is not treated as usable')
})

test('temporary insufficient balance from an in-flight gas reservation is not classified as an RPC estimate failure', async (t) => {
	const txm = manager(dirFor(t))
	const provider = txm.provider(CHAIN)
	provider.getFeeData = async () => new FeeData(2n, 2n, 1n)
	provider.estimateGas = async () => 100_000n
	provider.getBalance = async () => 1n
	const wallet = Wallet.createRandom()
	const record: TxRecord = {
		id: `${CHAIN}:${wallet.address.toLowerCase()}:0`, client: CLIENT, array: 'cl', chainId: CHAIN, from: wallet.address,
		to: TO, data: '0x12345678', value: '0', nonce: 0, gasLimit: '100000', type: 2, maxFeePerGas: '3',
		hash: HASH, hashes: [HASH], raw: '0x', status: 'sent', resends: 0, createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(), lastSentAt: Date.now(), idempotencyKey: 'pending',
	}
	;(txm as unknown as { records: Map<string, TxRecord> }).records.set(record.id, record)
	const result = await txm.estimateClGas({ ...comparisonRequest(wallet.address, 1), gasLimit: 170_000n, maxGas: 170_000n, maxGasPriceWei: 2n }, [wallet.address])
	assert.equal(result.limits.size, 0)
	assert.equal(result.failedCandidates ?? 0, 0, 'reserve contention is not an RPC candidate failure')
	assert.equal(result.allEstimateFailed, false, 'the gas RPC succeeded even though the wallet cannot fund another transaction yet')
	assert.equal(result.allOverCap, false, 'a temporary balance shortfall is never evidence that every wallet exceeds the cap')
})

test('restart floors every broadcast terminal nonce above RPC pending count before allocating a new nonce', async (t) => {
	const dir = dirFor(t)
	const wallets = [Wallet.createRandom(), Wallet.createRandom(), Wallet.createRandom()]
	const signedNonces = new Map<string, number>()
	const keyring = { info: () => ({ role: 'array', array: 'cl' }), signTransaction: (from: string, tx: Transaction) => {
		const wallet = wallets.find((candidate) => candidate.address === from)!
		signedNonces.set(from, tx.nonce)
		tx.signature = wallet.signingKey.sign(tx.unsignedHash)
		return tx.serialized
	} } as unknown as Keyring
	const now = new Date().toISOString()
	const journal = join(dir, 'journal')
	for (const [index, status] of (['mined', 'reverted', 'cancelled'] as const).entries()) {
		const wallet = wallets[index]!
		const record: TxRecord = {
			id: `${CHAIN}:${wallet.address.toLowerCase()}:10`, client: CLIENT, array: 'cl', chainId: CHAIN, from: wallet.address,
			to: TO, data: '0x12345678', value: '0', nonce: 10, gasLimit: '100000', type: 0,
			hash: `0x${String(index + 1).repeat(64)}`, hashes: [`0x${String(index + 1).repeat(64)}`], raw: '0x', status, resends: 0,
			createdAt: now, updatedAt: now, lastSentAt: Date.now(), clHandoffComplete: true,
		}
		writeFileSync(journal, JSON.stringify(record) + '\n', { flag: 'a', mode: 0o600 })
	}
	const txm = new TxManager({ [CHAIN]: { rpcUrls: ['http://127.0.0.1:1'] } }, keyring,
		new AuditLog(join(dir, 'audit')), { send() {} }, journal, 0)
	const provider = txm.provider(CHAIN) as unknown as {
		call(tx: unknown): Promise<unknown>; getFeeData(): Promise<unknown>; getBalance(address: string): Promise<bigint>
		getTransactionCount(address: string, tag: string): Promise<number>; broadcastTransaction(raw: string): Promise<{ hash: string }>
	}
	provider.call = async () => '0x'
	provider.getFeeData = async () => ({ gasPrice: 2n })
	provider.getBalance = async () => 10n ** 30n
	provider.getTransactionCount = async (_address, tag) => { assert.equal(tag, 'pending'); return 10 }
	provider.broadcastTransaction = async (raw) => ({ hash: Transaction.from(raw).hash! })
	for (const [index, wallet] of wallets.entries()) {
		await txm.send({ client: CLIENT, array: 'cl', chainId: CHAIN, candidates: [wallet.address], to: TO, data: '0x12345678', value: 0n,
			gasLimit: 100_000n, maxInflightPerKey: 1, idempotencyKey: `after-restart-${index}` })
		assert.equal(signedNonces.get(wallet.address), 11, `${['mined', 'reverted', 'cancelled'][index]} nonce 10 remains a floor when RPC pending still says 10`)
	}
	txm.stop()
})

test('multi-row withdrawal refuses only after a pinned successful estimate, empty-revert cap failure, and successful higher-gas simulation', async (t) => {
	const dir = dirFor(t)
	const txm = manager(dir)
	const from = Wallet.createRandom().address
	const provider = txm.provider(CHAIN) as unknown as {
		getBlock(tag: string | number): Promise<{ number: number; hash: string; gasLimit: bigint } | null>
		send(method: string, params: unknown[]): Promise<unknown>
	}
	const snapshot = { number: 777, hash: '0x' + 'ab'.repeat(32), gasLimit: 5_000_000n }
	let calls: { method: string; gas?: string; blockRef?: unknown; from?: string; to?: string; data?: string; value?: string }[] = []
	let cappedPasses = false
	let higherFails = false
	let highBlockMismatch = false
	let cappedFailure: unknown = { info: { error: { code: 'CALL_EXCEPTION', data: '0x' } } }
	let estimateResult: unknown = '0x186a1'
	let estimateFails = false
	let higherResult: unknown = '0x'
	let latestReads = 0
	provider.getBlock = async (tag) => {
		assert.equal(tag, 'latest', 'the comparison captures one fixed latest block exactly once')
		latestReads++
		return snapshot
	}
	provider.send = async (method, params) => {
		const tx = params[0] as { gas?: string; from: string; to: string; data: string; value: string }
		const blockRef = params[1]
		calls.push({ method, gas: tx.gas, blockRef, from: tx.from, to: tx.to, data: tx.data, value: tx.value })
		assert.deepEqual(blockRef, { blockHash: snapshot.hash, requireCanonical: true })
		if (method === 'eth_estimateGas') {
			assert.equal(tx.gas, undefined, 'estimate runs at node-selected execution gas, not the policy cap')
			if (estimateFails) throw { code: -32000, data: '0x' }
			return estimateResult
		}
		assert.equal(method, 'eth_call')
		const gas = BigInt(tx.gas!)
		if (gas === 100_000n && cappedPasses) return '0x'
		if (gas === 100_000n) throw cappedFailure
		if (highBlockMismatch) throw { code: -32000, data: '0x' }
		if (higherFails) throw { info: { error: { code: -32000, data: '0x' } } }
		return higherResult
	}
	const compare = (txm as unknown as { simulateClWithdrawGasComparison(ctx:unknown,req:SendRequest,wallet:string,ceiling:bigint,attempt:object):Promise<'simulation-completed'|'resume-original-simulation'> }).simulateClWithdrawGasComparison.bind(txm)
	const internal = { simulateClWithdrawGasComparison: (ctx:unknown,req:SendRequest,wallet:string,ceiling:bigint) => compare(ctx,req,wallet,ceiling,{}) }
	const ctx = { provider } as never
	await assert.rejects(internal.simulateClWithdrawGasComparison(ctx, comparisonRequest(from), from, 100_000n), (error: unknown) => {
		assert.ok(error instanceof SignerError)
		assert.equal(error.code, ErrorCode.POLICY_DENIED)
		assert.equal((error.data as { reason?: unknown }).reason, 'gas_limit_exceeded')
		assert.equal((error.data as { paymentKey?: unknown }).paymentKey, 'vdr-withdraw:' + HASH)
		assert.equal((error.data as { requestFingerprint?: unknown }).requestFingerprint, HASH)
		return true
	})
	assert.deepEqual(calls.map(({ method }) => method), ['eth_estimateGas','eth_call','eth_call'], 'estimate, capped call and one higher call are the only RPC calls')
	assert.equal(latestReads, 1, 'block is fetched once; no second latest lookup is used')
	const measuredEstimate = BigInt(estimateResult as string)
	const comparisonBase = measuredEstimate > 100_000n ? measuredEstimate : 100_000n
	const expectedSafetyMargin = comparisonBase > 50_000n ? comparisonBase / 2n : 50_001n
	assert.equal(BigInt(calls[2]!.gas!),comparisonBase + expectedSafetyMargin,'the sole high-gas comparison is based on max(estimate, effective cap) plus margin')
	assert.deepEqual(calls.map((call) => call.blockRef), Array(3).fill({ blockHash: snapshot.hash, requireCanonical: true }), 'all three calls use the exact same pinned block hash')
	assert.deepEqual(calls.map(({ from,to,data,value }) => ({ from,to,data,value })), Array(3).fill({ from, to: TO, data: '0x12345678', value: '0x0' }), 'from/to/data/value remain identical across all three calls')

	calls = []; latestReads = 0; cappedPasses = true
	await internal.simulateClWithdrawGasComparison(ctx, comparisonRequest(from), from, 100_000n)
	assert.deepEqual(calls.map(({ method }) => method), ['eth_estimateGas','eth_call'], 'a passing capped call never probes the higher tier')

	calls = []; latestReads = 0; cappedPasses = false; estimateFails = true
	assert.equal(await internal.simulateClWithdrawGasComparison(ctx, comparisonRequest(from), from, 100_000n),'resume-original-simulation')
	assert.deepEqual(calls.map(({ method }) => method), ['eth_estimateGas'], 'estimate error returns to the original simulation path without a refusal or O1')
	estimateFails = false

	calls = []; latestReads = 0; estimateResult = '0x186a0'
	assert.equal(await internal.simulateClWithdrawGasComparison(ctx, comparisonRequest(from), from, 100_000n),'resume-original-simulation')
	assert.deepEqual(calls.map(({ method }) => method), ['eth_estimateGas'], 'an estimate equal to the cap explicitly resumes the original signing simulation')
	calls = []; latestReads = 0; estimateResult = '0x1869f'
	assert.equal(await internal.simulateClWithdrawGasComparison(ctx, comparisonRequest(from), from, 100_000n),'resume-original-simulation')
	assert.deepEqual(calls.map(({ method }) => method), ['eth_estimateGas'],'an estimate below the cap also resumes the original signing simulation')
	estimateResult = '0x186a1'

	calls = []; latestReads = 0; cappedFailure = { info: { error: { code: -32000, data: '0xdeadbeef' } } }
	assert.equal(await internal.simulateClWithdrawGasComparison(ctx, comparisonRequest(from), from, 100_000n),'resume-original-simulation')
	assert.deepEqual(calls.map(({ method }) => method), ['eth_estimateGas','eth_call'], 'non-empty revert data is business failure and resumes the ordinary simulation without a refusal')
	cappedFailure = { info: { error: { code: 'CALL_EXCEPTION', data: '0x' } } }

	calls = []; latestReads = 0; higherFails = true
	assert.equal(await internal.simulateClWithdrawGasComparison(ctx, comparisonRequest(from), from, 100_000n),'resume-original-simulation')
	assert.deepEqual(calls.map(({ method }) => method), ['eth_estimateGas','eth_call','eth_call'], 'a failed high-tier probe resumes ordinary simulation and does not grant refusal')
	higherFails = false

	calls = []; latestReads = 0; highBlockMismatch = true
	assert.equal(await internal.simulateClWithdrawGasComparison(ctx, comparisonRequest(from), from, 100_000n),'resume-original-simulation')
	assert.deepEqual(calls.map(({ method }) => method), ['eth_estimateGas','eth_call','eth_call'], 'an inconsistent-block response at the comparison tier resumes the original simulation on the original key')
	highBlockMismatch = false

	calls = []; latestReads = 0; cappedFailure = { code: -32000 }
	assert.equal(await internal.simulateClWithdrawGasComparison(ctx, comparisonRequest(from), from, 100_000n),'resume-original-simulation')
	assert.deepEqual(calls.map(({ method }) => method), ['eth_estimateGas','eth_call'], 'a structured node error without execution evidence does not probe the higher tier')
	cappedFailure = { code: 'CALL_EXCEPTION', data: { nested: true } }
	calls = []; latestReads = 0
	assert.equal(await internal.simulateClWithdrawGasComparison(ctx, comparisonRequest(from), from, 100_000n),'resume-original-simulation')
	assert.deepEqual(calls.map(({ method }) => method), ['eth_estimateGas','eth_call'], 'unsupported error shape retains the original key and skips the high-tier call')
	cappedFailure = { code:'CALL_EXCEPTION', data:'0x', info:{ error:{ code:-32603, data:'0x' } } }
	calls = []; latestReads = 0
	assert.equal(await internal.simulateClWithdrawGasComparison(ctx,comparisonRequest(from),from,100_000n),'resume-original-simulation')
	assert.deepEqual(calls.map(({method}) => method),['eth_estimateGas','eth_call'],'an outer execution wrapper with an inner internal node error is not execution evidence')
	cappedFailure = { info: { error: { code: 'CALL_EXCEPTION', data: '0x' } } }

	calls = []; latestReads = 0; higherResult = null
	assert.equal(await internal.simulateClWithdrawGasComparison(ctx, comparisonRequest(from), from, 100_000n),'resume-original-simulation')
	assert.deepEqual(calls.map(({ method }) => method), ['eth_estimateGas','eth_call','eth_call'], 'malformed high-tier result resumes the original simulation and cannot grant refusal')
	higherResult = '0x'
})

test('single-row send omits the policy ceiling from simulation but signs exactly at the ceiling; a true rollback signs and broadcasts nothing', async (t) => {
	const dir = dirFor(t)
	const wallet = Wallet.createRandom()
	const secondWallet = Wallet.createRandom()
	const signingWallets = new Map([[wallet.address.toLowerCase(),wallet],[secondWallet.address.toLowerCase(),secondWallet]])
	let signatures = 0
	let broadcasts = 0
	const keyring = {
		info: () => ({ role: 'array', array: 'cl' }),
		signTransaction: (from: string, tx: Transaction) => {
			signatures++
			tx.signature = signingWallets.get(from.toLowerCase())!.signingKey.sign(tx.unsignedHash)
			return tx.serialized
		},
	} as unknown as Keyring
	const txm = new TxManager({ [CHAIN]: { rpcUrls: ['http://127.0.0.1:1'] } }, keyring,
		new AuditLog(join(dir, 'audit')), { send() {} }, join(dir, 'journal'), 0)
	const provider = txm.provider(CHAIN) as unknown as {
		call(tx: { gasLimit?: bigint }): Promise<unknown>
		getFeeData(): Promise<unknown>
		getBalance(address: string): Promise<bigint>
		getTransactionCount(address: string, tag: string): Promise<number>
		broadcastTransaction(raw: string): Promise<{ hash: string }>
		getBlock(tag:string):Promise<{number:number;hash:string;gasLimit:bigint}>
		send(method:string,params:unknown[]):Promise<unknown>
	}
	let simulatedGas: bigint | undefined
	provider.call = async (tx) => { simulatedGas = tx.gasLimit; return '0x' }
	provider.getFeeData = async () => ({ gasPrice: 2n, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n })
	provider.getBalance = async () => 10n ** 30n
	provider.getTransactionCount = async () => 0
	provider.broadcastTransaction = async (raw) => { broadcasts++; return { hash: Transaction.from(raw).hash! } }
	const requestFields: Record<string, unknown> = {
		client: CLIENT, array: 'cl', chainId: CHAIN, candidates: [wallet.address], to: TO, data: '0x12345678', value: 0n,
		gasLimit: 100_000n, maxGas: 100_000n, maxInflightPerKey: 1, idempotencyKey: 'cl-single-ceiling', clWithdrawBatchCount: 1,
		uncappedSimulation: true, clRequestFingerprint: HASH,
	}
	const request = requestFields as unknown as SendRequest
	const ledgerOptions = { ledgerId:'9'.repeat(32) }
	const ledgerInstanceId = initializeClAdmission(dir,ledgerOptions)
	const admission = new ClAdmission(dir,{ ...ledgerOptions,ledgerInstanceId })
	txm.setClAdmission(admission,() => ({ recheck:async () => undefined,close:() => undefined }),true)
	await txm.send(request)
	assert.equal(simulatedGas, undefined, 'negative control: reintroducing gasLimit into the simulation request makes this fail')
	const fingerprintComparisonFields: Record<string, unknown> = { ...requestFields, uncappedSimulation: false, clWithdrawBatchCount: 9 }
	const fingerprintComparison = fingerprintComparisonFields as unknown as SendRequest
	assert.equal(requestFingerprint(request),requestFingerprint(fingerprintComparison),
		'internal simulation metadata never changes the transaction identity')
	const sentRecord = txm.get({ client: CLIENT, idempotencyKey: request.idempotencyKey })
	assert.equal(sentRecord?.gasLimit, '100000', 'only the policy ceiling is signed')
	assert.equal('uncappedSimulation' in (sentRecord ?? {}),false,'internal-only flags never enter the journaled transaction record')
	assert.equal(signatures, 1)
	assert.equal(broadcasts, 1)

	provider.getBlock = async () => ({ number:777,hash:'0x' + 'ab'.repeat(32),gasLimit:5_000_000n })
	let pinnedEstimates = 100_000n
	let ordinaryCalls = 0
	provider.send = async (method) => {
		assert.equal(method,'eth_estimateGas','equal-or-under-cap comparison never makes capped/high calls')
		return '0x' + pinnedEstimates.toString(16)
	}
	provider.call = async (tx) => { ordinaryCalls++; simulatedGas = tx.gasLimit; return '0x' }
	pinnedEstimates = 100_000n
	await txm.send({ ...comparisonRequest(secondWallet.address,2),idempotencyKey:'withdraw-equal-cap',candidates:[secondWallet.address] })
	assert.equal(simulatedGas,undefined,'the real sending path executes its original uncapped pre-sign simulation')
	assert.equal(ordinaryCalls,1,'the equal estimate reached the original send simulation layer')
	assert.equal(signatures,2,'equal estimate continues to the real signer only after the original simulation')
	assert.equal(broadcasts,2)
	txm.stop()

	const secondDir = mkdtempSync(join(tmpdir(), 'cl-s6-rollback-'))
	t.after(() => rmSync(secondDir, { recursive: true, force: true }))
	let failedSignatures = 0
	let failedBroadcasts = 0
	const failedKeyring = { ...keyring, signTransaction: () => { failedSignatures++; throw new Error('must not sign') } } as unknown as Keyring
	const failed = new TxManager({ [CHAIN]: { rpcUrls: ['http://127.0.0.1:1'] } }, failedKeyring,
		new AuditLog(join(secondDir, 'audit')), { send() {} }, join(secondDir, 'journal'), 0)
	const failedLedgerOptions = { ledgerId:'a'.repeat(32) }
	const failedLedgerInstanceId = initializeClAdmission(secondDir,failedLedgerOptions)
	failed.setClAdmission(new ClAdmission(secondDir,{ ...failedLedgerOptions,ledgerInstanceId:failedLedgerInstanceId }),() => ({recheck:async () => undefined,close:() => undefined}),true)
	const failedProvider = failed.provider(CHAIN) as unknown as typeof provider
	failedProvider.call = async () => { throw { code: 'CALL_EXCEPTION', data: '0xdeadbeef', message: 'business revert' } }
	failedProvider.getFeeData = async () => ({ gasPrice: 2n, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n })
	failedProvider.getBalance = async () => 10n ** 30n
	failedProvider.getTransactionCount = async () => 0
	failedProvider.broadcastTransaction = async () => { failedBroadcasts++; return { hash: HASH } }
	const rollbackRequestFields: Record<string, unknown> = { ...requestFields, idempotencyKey: 'cl-single-real-revert', clWithdrawBatchCount: 1 }
	const rollbackRequest = rollbackRequestFields as unknown as SendRequest
	await assert.rejects(failed.send(rollbackRequest), (error: unknown) =>
		error instanceof SignerError && error.code === ErrorCode.EXECUTION_REVERTED && (error.data as { clLastFailure?: unknown }).clLastFailure === true)
	assert.equal(failedSignatures, 0, 'true simulation rollback is not signed')
	assert.equal(failedBroadcasts, 0, 'true simulation rollback is not broadcast')
	failed.stop()

	const runRequiredRpcFailure = async (kind: 'fee' | 'balance' | 'nonce' | 'price' | 'insufficient') => {
		const failureDir = mkdtempSync(join(tmpdir(), `cl-s6-${kind}-`))
		t.after(() => rmSync(failureDir, { recursive: true, force: true }))
		const signer = Wallet.createRandom()
		let signs = 0
		let sends = 0
		const failureKeyring = { info: () => ({ role: 'array', array: 'cl' }), signTransaction: (_from: string, tx: Transaction) => {
			signs++
			tx.signature = signer.signingKey.sign(tx.unsignedHash)
			return tx.serialized
		} } as unknown as Keyring
		const failureTxm = new TxManager({ [CHAIN]: { rpcUrls: ['http://127.0.0.1:1'] } },failureKeyring,
			new AuditLog(join(failureDir,'audit')),{ send() {} },join(failureDir,'journal'),0)
		const failureLedgerOptions = { ledgerId:'b'.repeat(32) }
		const failureLedgerInstanceId = initializeClAdmission(failureDir,failureLedgerOptions)
		failureTxm.setClAdmission(new ClAdmission(failureDir,{ ...failureLedgerOptions,ledgerInstanceId:failureLedgerInstanceId }),() => ({recheck:async () => undefined,close:() => undefined}),true)
		const rpc = failureTxm.provider(CHAIN) as unknown as typeof provider
		rpc.call = async () => '0x'
		rpc.getFeeData = async () => {
			if (kind === 'fee') throw new Error('fee RPC unavailable')
			return { gasPrice: 2n, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n }
		}
		rpc.getBalance = async () => {
			if (kind === 'balance') throw new Error('balance RPC unavailable')
			return kind === 'insufficient' ? 0n : 10n ** 30n
		}
		rpc.getTransactionCount = async () => {
			if (kind === 'nonce') throw new Error('nonce RPC unavailable')
			return 0
		}
		rpc.broadcastTransaction = async () => { sends++; return { hash: HASH } }
		let received: unknown
		try {
			const failureRequestFields: Record<string, unknown> = { ...requestFields, idempotencyKey: `cl-failure-${kind}`, clWithdrawBatchCount: 1,
				maxGasPriceWei: kind === 'price' ? 1n : undefined }
			await failureTxm.send(failureRequestFields as unknown as SendRequest)
		} catch (error) { received = error }
		assert.ok(received instanceof SignerError, `${kind} must fail before signature`)
		const data = received.data as { clLastFailure?: unknown; clFailureStage?: unknown; preSignWallet?: unknown } | undefined
		if (kind === 'fee' || kind === 'balance' || kind === 'nonce') {
			assert.equal(data?.clLastFailure,true,`${kind} RPC fault is reportable under O1`)
			assert.equal(data?.clFailureStage,kind === 'fee' ? 'fee-data' : kind === 'balance' ? 'balance-read' : 'nonce-read')
		} else {
			assert.equal(data?.clLastFailure,undefined,`${kind} wait must not become lastFailure`)
			assert.equal(received.code,kind === 'price' ? ErrorCode.GAS_PRICE_TOO_HIGH : ErrorCode.RATE_LIMITED)
		}
		assert.equal(signs,0)
		assert.equal(sends,0)
		failureTxm.stop()
	}
	await runRequiredRpcFailure('fee')
	await runRequiredRpcFailure('balance')
	await runRequiredRpcFailure('nonce')
	await runRequiredRpcFailure('price')
	await runRequiredRpcFailure('insufficient')
})

test('a trusted transaction under the same key prevents the S6 durable close', (t) => {
	const dir = dirFor(t)
	const txm = manager(dir)
	const config = { ledgerId:'7'.repeat(32) }
	const ledgerInstanceId = initializeClAdmission(dir,config)
	const admission = new ClAdmission(dir,{ ...config,ledgerInstanceId })
	txm.setClAdmission(admission,() => ({ recheck:async () => undefined,close:() => undefined }),true)
	const reservation = { client:CLIENT,paymentKey:'vdr-withdraw:0x' + '61'.repeat(32),fingerprint:HASH }
	assert.equal(txm.canCloseClGas(reservation),true,'an empty trusted journal permits a close candidate')
	const wallet = Wallet.createRandom()
	const now = new Date().toISOString()
	const record:TxRecord = {
		id:`${CHAIN}:${wallet.address.toLowerCase()}:0`,client:CLIENT,array:'cl',chainId:CHAIN,from:wallet.address,to:TO,data:'0x12345678',value:'0',
		nonce:0,gasLimit:'100000',type:0,hash:HASH,hashes:[HASH],raw:'0x',status:'sent',resends:0,createdAt:now,updatedAt:now,lastSentAt:Date.now(),
		idempotencyKey:reservation.paymentKey,
	}
	;(txm as unknown as {save(record:TxRecord):void}).save(record)
	assert.equal(txm.canCloseClGas(reservation),false,'a trusted same-key transaction is a current payment obligation and blocks closure')
	admission.close()
	txm.stop()
})

test('a durable close committed during original simulation blocks the final same-key signature', async (t) => {
	const dir = dirFor(t)
	const wallet = Wallet.createRandom()
	let signatures = 0
	let broadcasts = 0
	const keyring = {
		info:() => ({ role:'array',array:'cl' }),
		signTransaction:(_from:string,tx:Transaction) => { signatures++; tx.signature = wallet.signingKey.sign(tx.unsignedHash); return tx.serialized },
	} as unknown as Keyring
	const txm = new TxManager({ [CHAIN]:{rpcUrls:['http://127.0.0.1:1']} },keyring,new AuditLog(join(dir,'audit')),{send(){}},join(dir,'journal'),0)
	const config = { ledgerId:'6'.repeat(32) }
	const ledgerInstanceId = initializeClAdmission(dir,config)
	const admission = new ClAdmission(dir,{ ...config,ledgerInstanceId })
	txm.setClAdmission(admission,() => ({recheck:async () => undefined,close:() => undefined}),true)
	const provider = txm.provider(CHAIN) as unknown as {
		getBlock(tag:string):Promise<{number:number;hash:string;gasLimit:bigint}>
		send(method:string,params:unknown[]):Promise<unknown>
		call(tx:{gasLimit?:bigint}):Promise<unknown>
		getFeeData():Promise<unknown>;getBalance(address:string):Promise<bigint>;getTransactionCount(address:string,tag:string):Promise<number>
		broadcastTransaction(raw:string):Promise<{hash:string}>
	}
	provider.getBlock = async () => ({number:777,hash:'0x' + 'ab'.repeat(32),gasLimit:5_000_000n})
	provider.send = async (method) => { assert.equal(method,'eth_estimateGas'); return '0x186a0' }
	let closeWritten = false
	provider.call = async () => {
		if (!closeWritten) {
			closeWritten = true
			assert.equal(admission.recordGasLimitRefusal({client:CLIENT,paymentKey:'vdr-withdraw:' + HASH,fingerprint:HASH},[]),true)
		}
		return '0x'
	}
	provider.getFeeData = async () => ({gasPrice:2n,maxFeePerGas:2n,maxPriorityFeePerGas:1n})
	provider.getBalance = async () => 10n ** 30n
	provider.getTransactionCount = async () => 0
	provider.broadcastTransaction = async (raw) => {broadcasts++; return {hash:Transaction.from(raw).hash!}}
	await assert.rejects(txm.send({ ...comparisonRequest(wallet.address,2),idempotencyKey:'vdr-withdraw:' + HASH,candidates:[wallet.address] }),(error:unknown) => {
		assert.ok(error instanceof SignerError)
		assert.equal((error.data as {reason?:unknown}).reason,'gas_limit_exceeded')
		return true
	})
	assert.equal(closeWritten,true,'the durable close commits during the original simulation await')
	assert.equal(signatures,0,'a closed key is blocked at the final signature boundary')
	assert.equal(broadcasts,0)
	admission.close()
	txm.stop()
})

test('a gas-limit refusal returns a wallet only with the matching lease identity and exact confirmed stage', async () => {
	const wallet = Wallet.createRandom().address
	let completionReads = 0
	const cluster = new WalletCluster({ completion: async () => { completionReads++ }, parkMs: 0 })
	cluster.addWallet(wallet)
	await assert.rejects(cluster.run('withdraw', async (leasedWallet, lease) => {
		const leaseId = (lease as unknown as Record<string,unknown>)['id']
		assert.equal(typeof leaseId,'string','the confirmed-unsent path has an explicit lease identity')
		throw new SignerError(ErrorCode.POLICY_DENIED, 'CL batch exceeds the policy gas limit; submit smaller batches', {
			reason: 'gas_limit_exceeded', gasLimitRefusal: true,
			clConfirmedUnsent: { stage: 'gas-limit-refusal', wallet: leasedWallet, leaseId },
		})
	}), (error: unknown) => error instanceof SignerError && (error.data as { reason?: unknown }).reason === 'gas_limit_exceeded')
	assert.equal(cluster.idleWallets(), 1, 'valid exact lease evidence immediately returns the wallet')
	assert.equal(cluster.status().parked, 0)
	assert.equal(cluster.status().completing, 0)
	assert.equal(completionReads, 0, 'negative control: returning on an unvalidated Error.data flag would fail the paired case')

	let wrongLeaseCompletionReads = 0
	const wrongLease = new WalletCluster({ completion:async () => {wrongLeaseCompletionReads++},parkMs:0 })
	wrongLease.addWallet(wallet)
	await assert.rejects(wrongLease.run('withdraw',async (leasedWallet,lease) => {
		throw new SignerError(ErrorCode.POLICY_DENIED,'forged lease identity',{reason:'gas_limit_exceeded',gasLimitRefusal:true,
			clConfirmedUnsent:{stage:'gas-limit-refusal',wallet:leasedWallet,leaseId:(lease as unknown as {id:string}).id+'-wrong'}})
	}))
	assert.ok(wrongLeaseCompletionReads > 0,'a correct stage and wallet with the wrong lease id is not accepted as proof')

	let untrustedCompletionReads = 0
	const untrusted = new WalletCluster({ completion: async () => { untrustedCompletionReads++ }, parkMs: 0 })
	untrusted.addWallet(wallet)
	await assert.rejects(untrusted.run('withdraw', async () => {
		throw new SignerError(ErrorCode.POLICY_DENIED,'unverified refusal',{ clConfirmedUnsent:true })
	}))
	assert.ok(untrustedCompletionReads > 0,'an arbitrary marker without stage, wallet and lease identity is not accepted as proof of an unsigned transaction')
})

test('an older ledger without either refusal table or activation marker upgrades empty and does not backfill', (t) => {
	const dir = dirFor(t)
	const config = { ledgerId: 'f'.repeat(32) }
	const instanceId = initializeClAdmission(dir, config)
	const oldDb = new DatabaseSync(join(dir, 'cl-admission.sqlite'))
	assert.ok(oldDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='cl_gas_limit_refusal_schema'").get(),
		'the activated schema has a durable migration marker before the legacy-table simulation')
	oldDb.exec('DROP TABLE cl_gas_limit_refusal_schema; DROP TABLE cl_gas_limit_refusals')
	oldDb.close()
	const admission = new ClAdmission(dir, { ...config, ledgerInstanceId: instanceId })
	const getRefusal = admission.gasLimitWithdrawRefusal.bind(admission)
	assert.equal(getRefusal(CLIENT, 'vdr-withdraw:0x' + '56'.repeat(32)), null)
	admission.close()
	const verify = new DatabaseSync(join(dir, 'cl-admission.sqlite'), { readOnly: true })
	assert.ok((verify.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='cl_gas_limit_refusals'").get() as { name: string } | undefined)?.name)
	verify.close()
})

test('a real durable withdrawal refusal and activation marker survive process restart', (t) => {
	const dir = dirFor(t)
	const config = { ledgerId: 'e'.repeat(32) }
	const instanceId = initializeClAdmission(dir, config)
	const reservation = { client: CLIENT, paymentKey: 'vdr-withdraw:0x' + '57'.repeat(32), fingerprint: HASH }
	let admission = new ClAdmission(dir, { ...config, ledgerInstanceId: instanceId })
	const recordRefusal = admission.recordGasLimitRefusal.bind(admission)
	assert.equal(recordRefusal(reservation, []), true)
	admission.close()
	admission = new ClAdmission(dir, { ...config, ledgerInstanceId: instanceId })
	const getRefusal = admission.gasLimitWithdrawRefusal.bind(admission)
	assert.deepEqual(getRefusal(CLIENT, reservation.paymentKey), {
		code: -32003, reason: 'gas_limit_exceeded', requestFingerprint: HASH,
	})
	admission.close()
})

test('duplicate durable withdrawal refusal writes are idempotent for the exact same key and evidence', (t) => {
	const dir = dirFor(t)
	const config = { ledgerId: 'd'.repeat(32) }
	const instanceId = initializeClAdmission(dir, config)
	const admission = new ClAdmission(dir, { ...config, ledgerInstanceId: instanceId })
	const reservation = { client: CLIENT, paymentKey: 'vdr-withdraw:0x' + '58'.repeat(32), fingerprint: HASH }
	const recordRefusal = admission.recordGasLimitRefusal.bind(admission)
	const getRefusal = admission.gasLimitWithdrawRefusal.bind(admission)
	assert.equal(recordRefusal(reservation, []), true)
	assert.equal(recordRefusal(reservation, []), true)
	assert.deepEqual(getRefusal(CLIENT, reservation.paymentKey), {
		code: -32003, reason: 'gas_limit_exceeded', requestFingerprint: HASH,
	})
	admission.close()
})

test('loss of refusal evidence after activation fails closed rather than rebuilding an empty table', (t) => {
	const dir = dirFor(t)
	const config = { ledgerId: 'c'.repeat(32) }
	const instanceId = initializeClAdmission(dir, config)
	const admission = new ClAdmission(dir, { ...config, ledgerInstanceId: instanceId })
	const reservation = { client: CLIENT, paymentKey: 'vdr-withdraw:0x' + '59'.repeat(32), fingerprint: HASH }
	const recordRefusal = admission.recordGasLimitRefusal.bind(admission)
	assert.equal(recordRefusal(reservation, []), true)
	admission.close()
	const db = new DatabaseSync(join(dir, 'cl-admission.sqlite'))
	assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='cl_gas_limit_refusals'").get(),
		'the durable refusal evidence exists before its loss is simulated')
	db.exec('DROP TABLE cl_gas_limit_refusals')
	db.close()
	assert.throws(() => new ClAdmission(dir, { ...config, ledgerInstanceId: instanceId }), /missing after S6 activation/)
})

test('durable STOP and SQLite refusal intents recover only from matching committed or uncommitted evidence',
	{ skip: process.platform === 'linux' && existsSync('/usr/bin/flock') ? false : 'needs Linux and /usr/bin/flock' }, async (t) => {
	const dir = dirFor(t)
	const config = { ledgerId: 'a'.repeat(32) }
	const instanceId = initializeClAdmission(dir,config)
	const admission = new ClAdmission(dir,{ ...config,ledgerInstanceId:instanceId })
	const recordRefusal = admission.recordGasLimitRefusal.bind(admission)
	const getRefusal = admission.gasLimitWithdrawRefusal.bind(admission)
	const intentOutcome = admission.gasLimitWithdrawIntentOutcome.bind(admission)
	const coverage = async () => ({ pending:0,unknown:0 })
	let fence = new ClScopeStop(dir)
	let status = await fence.request(coverage)
	assert.equal(status.phase,'acquired')
	assert.ok(status.generation)
	status = await fence.release(status.generation!,coverage)
	assert.equal(status.phase,'open')
	let hasIntent = fence.hasIntent.bind(fence)
	let recoverIntent = fence.recoverIntent.bind(fence)

	const stoppedKey = 'cl-withdraw-gas-refusal:vdr-withdraw:0x' + '71'.repeat(32)
	const paymentKey = stoppedKey.slice('cl-withdraw-gas-refusal:'.length)
	const stoppedReservation = { client:CLIENT,paymentKey,fingerprint:HASH }
	let claimStopped = true
	await assert.rejects(fence.withWork(CL_SCOPE,async (work) => {
		if (!work) throw new Error('scope work unavailable')
		return work.effect(stoppedKey,async () => {
			if (claimStopped) throw new SignerError(ErrorCode.POLICY_DENIED,'Claim STOP is active',{ reason:'stop' })
			return recordRefusal(stoppedReservation,[])
		},(result) => result === true)
	}))
	assert.equal(getRefusal(CLIENT,paymentKey),null,'Claim STOP before SQLite leaves no refusal evidence')
	assert.equal(hasIntent(stoppedKey),true,'the pre-write failure retains its exact-key intent')
	const stopped = await fence.request(coverage)
	assert.equal(stopped.phase,'unknown','the real durable STOP reports unresolved intent instead of publishing a business failure')

	fence = new ClScopeStop(dir)
	hasIntent = fence.hasIntent.bind(fence)
	recoverIntent = fence.recoverIntent.bind(fence)
	assert.equal(await recoverIntent(CL_SCOPE,stoppedKey,() => intentOutcome(CLIENT,paymentKey,HASH)),'not-committed')
	assert.equal(hasIntent(stoppedKey),false,'restart recovery clears only after SQLite confirms absence')
	status = await fence.request(coverage)
	assert.equal(status.phase,'acquired')
	status = await fence.release(status.generation!,coverage)
	assert.equal(status.phase,'open')
	claimStopped = false
	await fence.withWork(CL_SCOPE,async (work) => {
		if (!work) throw new Error('scope work unavailable')
		return work.effect(stoppedKey,() => recordRefusal(stoppedReservation,[]),(result) => result === true)
	})
	assert.ok(getRefusal(CLIENT,paymentKey),'the same exact key can proceed after STOP opens')

	const committedKey = 'cl-withdraw-gas-refusal:vdr-withdraw:0x' + '72'.repeat(32)
	const committedPaymentKey = committedKey.slice('cl-withdraw-gas-refusal:'.length)
	const committedReservation = { client:CLIENT,paymentKey:committedPaymentKey,fingerprint:HASH }
	let simulateIntentCleanupFailure = true
	await assert.rejects(fence.withWork(CL_SCOPE,async (work) => {
		if (!work) throw new Error('scope work unavailable')
		return work.effect(committedKey,() => recordRefusal(committedReservation,[]),() => {
			if (simulateIntentCleanupFailure) { simulateIntentCleanupFailure = false; throw new Error('simulated intent cleanup failure') }
			return true
		})
	}))
	assert.ok(getRefusal(CLIENT,committedPaymentKey),'SQLite committed before intent completion failed')
	assert.equal(hasIntent(committedKey),true)
	assert.equal(await recoverIntent(CL_SCOPE,committedKey,() => intentOutcome(CLIENT,committedPaymentKey,'0x' + 'ff'.repeat(32))),'unknown')
	assert.equal(hasIntent(committedKey),true,'a mismatched fingerprint is indeterminate and keeps the exact intent key')
	fence = new ClScopeStop(dir)
	hasIntent = fence.hasIntent.bind(fence)
	recoverIntent = fence.recoverIntent.bind(fence)
	assert.equal(await recoverIntent(CL_SCOPE,committedKey,() => intentOutcome(CLIENT,committedPaymentKey,HASH)),'committed')
	assert.equal(hasIntent(committedKey),false,'restart cleanup verifies the exact durable refusal without duplicating it')
	assert.deepEqual(getRefusal(CLIENT,committedPaymentKey),{
		code:-32003,reason:'gas_limit_exceeded',requestFingerprint:HASH,
	})
	assert.equal(intentOutcome(CLIENT,committedPaymentKey,'0x' + 'ff'.repeat(32)),'unknown','a wrong request fingerprint cannot prove this committed refusal')
	const unknownKey = 'cl-withdraw-gas-refusal:vdr-withdraw:0x' + '73'.repeat(32)
	await assert.rejects(fence.withWork(CL_SCOPE,async (work) => {
		if (!work) throw new Error('scope work unavailable')
		return work.effect(unknownKey,async () => { throw new Error('SQLite outcome cannot be read') },() => true)
	}))
	assert.equal(hasIntent(unknownKey),true,'an unreadable result retains the original intent key')
	fence = new ClScopeStop(dir)
	hasIntent = fence.hasIntent.bind(fence)
	recoverIntent = fence.recoverIntent.bind(fence)
	assert.equal(await recoverIntent(CL_SCOPE,unknownKey,() => 'unknown'),'unknown')
	assert.equal(hasIntent(unknownKey),true,'restart leaves an indeterminate intent untouched')
	admission.close()
	assert.throws(() => intentOutcome(CLIENT,committedPaymentKey,HASH),'a closed/unreadable SQLite handle cannot be treated as proof')
	const reopenedAdmission = new ClAdmission(dir,{ ...config,ledgerInstanceId:instanceId })
	assert.equal(reopenedAdmission.gasLimitWithdrawIntentOutcome(CLIENT,committedPaymentKey,HASH),'committed','a new SQLite connection reads back the committed refusal after restart')
	reopenedAdmission.close()
})

test('withdrawal gas probes that lack evidence resume the original simulation on the real send path', async (t) => {
	const dir = dirFor(t)
	const wallet = Wallet.createRandom()
	let signatures = 0
	let broadcasts = 0
	let originalSimulations = 0
	let probeRpcCalls = 0
	let simulatedGas: bigint | undefined
	let probeCase = ''
	const keyring = {
		info: () => ({ role:'array',array:'cl' }),
		signTransaction: (from:string,tx:Transaction) => {
			signatures++
			tx.signature = wallet.signingKey.sign(tx.unsignedHash)
			return tx.serialized
		},
	} as unknown as Keyring
	const txm = new TxManager({ [CHAIN]:{ rpcUrls:['http://127.0.0.1:1'] } },keyring,
		new AuditLog(join(dir,'audit')),{ send() {} },join(dir,'journal'),0)
	const options = { ledgerId:'c'.repeat(32) }
	const instanceId = initializeClAdmission(dir,options)
	const admission = new ClAdmission(dir,{ ...options,ledgerInstanceId:instanceId })
	txm.setClAdmission(admission,() => ({recheck:async () => undefined,close:() => undefined}),true)
	const provider = txm.provider(CHAIN) as unknown as {
		getBlock(tag:string):Promise<{number:number;hash:string;gasLimit:bigint}|null>
		getTransactionCount(address:string,tag:string):Promise<number>
		getBalance(address:string):Promise<bigint>
		getFeeData():Promise<unknown>
		call(tx:{gasLimit?:bigint}):Promise<unknown>
		broadcastTransaction(raw:string):Promise<{hash:string}>
		send(method:string,params:unknown[]):Promise<unknown>
	}
	provider.getBlock = async () => {
		if (probeCase === 'snapshot-read') throw new Error('snapshot unavailable')
		return {number:777,hash:'0x' + 'ab'.repeat(32),gasLimit:5_000_000n}
	}
	provider.getTransactionCount = async () => 0
	provider.getBalance = async () => 10n ** 30n
	provider.getFeeData = async () => ({gasPrice:2n,maxFeePerGas:2n,maxPriorityFeePerGas:1n})
	provider.call = async (tx) => { originalSimulations++; simulatedGas = tx.gasLimit; return '0x' }
	provider.broadcastTransaction = async (raw) => { broadcasts++; return {hash:Transaction.from(raw).hash!} }
	provider.send = async (method,params) => {
		probeRpcCalls++
		if (method === 'eth_estimateGas') {
			if (probeCase === 'estimate-read') throw {code:-32603,data:'0x'}
			if (probeCase === 'estimate-shape') return 'not-a-quantity'
			if (probeCase === 'estimate-equal') return '0x186a0'
			return '0x186a1'
		}
		if (method !== 'eth_call') throw new Error('unexpected probe method')
		if (probeCase === 'inner-node-error' && !('highCalled' in state)) {
			state.highCalled = false
			throw {code:'CALL_EXCEPTION',data:'0x',info:{error:{code:-32603,data:'0x'}}}
		}
		if (probeCase === 'node-error') throw {code:-32000,data:'0x'}
		if (probeCase === 'business-revert') throw {code:'CALL_EXCEPTION',data:'0xdeadbeef'}
		if (probeCase === 'high-error' && BigInt((params[0] as {gas:string}).gas) > 100_000n) throw {code:-32603,data:'0x'}
		if (probeCase === 'high-shape' && BigInt((params[0] as {gas:string}).gas) > 100_000n) return null
		if (probeCase === 'inner-node-error' && BigInt((params[0] as {gas:string}).gas) > 100_000n) return '0x'
		if (BigInt((params[0] as {gas:string}).gas) === 100_000n) throw {code:'CALL_EXCEPTION',data:'0x'}
		return '0x'
	}
	const state: Record<string,unknown> = {}
	const cases = ['snapshot-read','estimate-read','estimate-shape','estimate-equal','inner-node-error','node-error','business-revert','high-error','high-shape']
	for (const [index,name] of cases.entries()) {
		probeCase = name
		delete state.highCalled
		const before = originalSimulations
		const request: SendRequest = {
			client:CLIENT,array:'cl',chainId:CHAIN,candidates:[wallet.address],to:TO,data:'0x12345678',value:0n,
			gasLimit:100_000n,maxGas:100_000n,maxInflightPerKey:16,idempotencyKey:`withdraw-probe-fallback-${name}`,
			clWithdrawBatchCount:2,clRequestFingerprint:`0x${String(index+1).padStart(64,'0')}`,uncappedSimulation:true,
		}
		const result = await txm.send(request)
		assert.equal(result.status,'sent')
		assert.equal(originalSimulations,before+1,`${name} probe fallback reaches the original eth_call simulation`)
		assert.equal(simulatedGas,undefined,`${name} fallback preserves the original uncapped simulation request`)
	}
	assert.equal(signatures,cases.length,'each fallback signs only after its ordinary simulation succeeds')
	assert.equal(broadcasts,cases.length)

	const txInternals = txm as unknown as { clStop?: { withWork<T>(route:unknown,dispatch:(work?:ScopeWork)=>Promise<T>):Promise<T>; hasIntent(key:string):boolean } }
	const unresolvedKey = 'cl-withdraw-gas-refusal:vdr-withdraw:0x' + '74'.repeat(32)
	const unresolvedPaymentKey = unresolvedKey.slice('cl-withdraw-gas-refusal:'.length)
	let intentUnresolved = true
	txInternals.clStop = { withWork:async (_route,dispatch) => dispatch(passWork),hasIntent:(key) => key === unresolvedKey && intentUnresolved }
	const unresolvedRequest:SendRequest = {
		client:CLIENT,array:'cl',chainId:CHAIN,candidates:[wallet.address],to:TO,data:'0x12345678',value:0n,
		gasLimit:100_000n,maxGas:100_000n,maxInflightPerKey:16,idempotencyKey:unresolvedPaymentKey,
		clWithdrawBatchCount:2,clRequestFingerprint:'0x' + '74'.repeat(32),uncappedSimulation:true,
	}
	const beforeUnknownRpc = probeRpcCalls
	const beforeUnknownSimulation = originalSimulations
	const beforeUnknownSignatures = signatures
	await assert.rejects(txm.send(unresolvedRequest),(error:unknown) =>
		error instanceof SignerError && (error.data as {clGasRefusalPending?:unknown}).clGasRefusalPending === true)
	assert.equal(probeRpcCalls,beforeUnknownRpc,'an unresolved same-key intent blocks comparison at the real send boundary')
	assert.equal(originalSimulations,beforeUnknownSimulation,'unknown intent does not fall through to the signing simulation')
	assert.equal(signatures,beforeUnknownSignatures,'unknown intent cannot reach the keyring')
	intentUnresolved = false
	const recovered = await txm.send(unresolvedRequest)
	assert.equal(recovered.status,'sent','an explicitly recovered not-committed intent can resume the same key')
	assert.equal(originalSimulations,beforeUnknownSimulation+1)

	const committedPaymentKey = 'vdr-withdraw:0x' + '75'.repeat(32)
	const committedFingerprint = '0x' + '75'.repeat(32)
	assert.equal(admission.recordGasLimitRefusal({client:CLIENT,paymentKey:committedPaymentKey,fingerprint:committedFingerprint},[]),true)
	const committedRequest = {...unresolvedRequest,idempotencyKey:committedPaymentKey,clRequestFingerprint:committedFingerprint}
	const beforeClosedRpc = probeRpcCalls
	const beforeClosedSimulation = originalSimulations
	const beforeClosedSignatures = signatures
	await assert.rejects(txm.send(committedRequest),(error:unknown) =>
		error instanceof SignerError && (error.data as {reason?:unknown}).reason === 'gas_limit_exceeded')
	assert.equal(probeRpcCalls,beforeClosedRpc,'a committed refusal does not start a new comparison')
	assert.equal(originalSimulations,beforeClosedSimulation,'a committed refusal does not run the original simulation')
	assert.equal(signatures,beforeClosedSignatures,'a committed refusal never signs')
	txm.stop()
})
