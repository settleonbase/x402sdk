import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AbiCoder, Interface, keccak256 } from 'ethers'
import { ClAdmission, clChildCalldata, clJobFingerprint, clJobSourceRows, initializeClAdmission } from '../src/clAdmission'
import { CL_SCOPE, ClScopeStop } from '../src/clScopeStop'

const CONTRACT = '0x' + '12'.repeat(20)
const WALLET = '0x' + '13'.repeat(20)
const CNET = 10n ** 18n
const guarded = new Interface(['function settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])'])

function ledgerFixture() {
	const dir = mkdtempSync(join(tmpdir(), 'cl-s6-baseline-red-'))
	const config = { ledgerId: 'b'.repeat(32) }
	const instance = initializeClAdmission(dir, config)
	return { dir, config: { ...config, ledgerInstanceId: instance } }
}

test('a duplicate parent remains one pending durable job after restart', () => {
	const { dir, config } = ledgerFixture()
	try {
		let ledger = new ClAdmission(dir, config)
		const blocks = [100, 101]
		const indexes = [1, 2]
		const eventKeys = blocks.map((block, i) => keccak256(AbiCoder.defaultAbiCoder().encode(['uint256','uint256'],[block,indexes[i]!])))
		const sources = blocks.map((blockNumber, i) => ({ blockNumber, withdrawalIndex: indexes[i]!, beneficiary: WALLET }))
		const data = guarded.encodeFunctionData('settleNodeRewardsGuarded',[[5n,6n],[2n*CNET,CNET],eventKeys,sources.map((row) => row.beneficiary)])
		const call = { array: 'cl', to: CONTRACT, data, sources }
		const parent = { client: 'claim', paymentKey: 'vdr-settle:' + keccak256(data), fingerprint: clJobFingerprint(call) }
		const rows = clJobSourceRows(data,sources).rows
		let takeRateCalls = 0
		ledger.acceptJob(parent,call,rows,() => { takeRateCalls++ })
		ledger.acceptJob(parent,call,rows,() => { takeRateCalls++ })
		assert.equal(takeRateCalls,1,'the takeRate callback is called exactly once for first admission and not again for a duplicate parent')
		assert.equal(ledger.queuedChildCount(),1,'the same-key duplicate is one pending child, not a second admission')
		ledger.close()

		ledger = new ClAdmission(dir,config)
		assert.equal(ledger.jobStatus(parent).status,'PENDING','an unprocessed parent remains PENDING after restart')
		assert.equal(ledger.queuedChildCount(),1)
		assert.equal(ledger.nextJobs(5).length,1)
		ledger.close()
	} finally { rmSync(dir,{ recursive:true,force:true }) }
})

test('partial payment in one sibling preserves the original transaction hash and leaves its brother queued', () => {
	const { dir, config } = ledgerFixture()
	try {
		const ledger = new ClAdmission(dir,config)
		const blocks = [120,121,122]
		const indexes = [41,42,43]
		const eventKeys = blocks.map((block,i) => keccak256(AbiCoder.defaultAbiCoder().encode(['uint256','uint256'],[block,indexes[i]!])));
		const sources = blocks.map((blockNumber,i) => ({ blockNumber,withdrawalIndex:indexes[i]!,beneficiary:WALLET }))
		const data = guarded.encodeFunctionData('settleNodeRewardsGuarded',[[7n,8n,9n],[CNET,CNET,CNET],eventKeys,sources.map((row) => row.beneficiary)])
		const call = { array:'cl',to:CONTRACT,data,sources }
		const parent = { client:'claim',paymentKey:'vdr-settle:' + keccak256(data),fingerprint:clJobFingerprint(call) }
		ledger.acceptJob(parent,call,clJobSourceRows(data,sources).rows)
		const original = ledger.nextJobs(1)[0]!.job
		ledger.partitionChild(original,[0],[1,2],[])
		const children = ledger.nextJobs(5).map(({ job }) => job)
		const brother = children.find((child) => child.indexes.join(',') === '0')!
		const partial = children.find((child) => child.indexes.join(',') === '1,2')!
		const originalHash = '0x' + 'ab'.repeat(32)
		ledger.beginSigning(partial,WALLET,2)
		ledger.recordSigned(partial,WALLET,2,originalHash)
		// The transaction identity is the partial child's own signed transaction (HEAD recordChildPayments contract); no dummy object.
		const partialData = clChildCalldata(partial.call.data,partial.indexes,partial.call.sources.map((row) => row.beneficiary))
		ledger.recordChildPayments(partial,WALLET,2,originalHash,[eventKeys[1]!],[],partialData,
			{chainId:224422,from:WALLET,to:partial.call.to,nonce:2,value:'0',data:partialData,hash:originalHash})
		const status = ledger.jobStatus(parent)
		assert.deepEqual(status.rows.map((row) => row.status),['PENDING','PAID','UNKNOWN'])
		assert.equal(status.rows[1]?.txHash,originalHash,'a partially paid sibling retains the original transaction hash for the paid row')
		assert.equal(status.rows[2]?.txHash,originalHash,'the unresolved row remains bound to that same original transaction hash')
		assert.equal(ledger.nextJobs(5).some(({ job }) => job.childId === brother.childId),true,'the independent sibling remains queued')
		ledger.close()
	} finally { rmSync(dir,{ recursive:true,force:true }) }
})

test('a failed effect can resume only the same operation under the existing scope API',
	{ skip: process.platform === 'linux' && existsSync('/usr/bin/flock') ? false : 'needs Linux and /usr/bin/flock' }, async () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-scope-effect-replay-'))
	try {
		const fence = new ClScopeStop(dir)
		const coverage = async () => ({ pending:0,unknown:0 })
		let status = await fence.request(coverage)
		assert.equal(status.phase,'acquired')
		status = await fence.release(status.generation!,coverage)
		assert.equal(status.phase,'open')
		const key = 'test durable exact operation key'
		let failBeforeCommit = true
		await assert.rejects(fence.withWork(CL_SCOPE,async (work) => {
			if (!work) throw new Error('scope unavailable')
			const resume = work.effect as unknown as (key: string, invoke: () => string, verified?: (value: string) => boolean, resumeExactIntent?: boolean) => Promise<string>
			return resume(key,() => {
				if (failBeforeCommit) { failBeforeCommit = false; throw new Error('confirmed pre-commit failure') }
				return 'verified result'
			},undefined,true)
		}))
		assert.equal(fence.hasIntent(key),true,'a failed effect retains its exact durable intent')
		const wrongKey = key + ':other'
		assert.equal(await fence.recoverIntent(CL_SCOPE,wrongKey,() => 'not-committed'),'unknown','a different operation key cannot recover this effect')
		assert.equal(fence.hasIntent(key),true,'the wrong-key probe leaves the original intent intact')
		const restartedFence = new ClScopeStop(dir)
		const resumed = await restartedFence.withWork(CL_SCOPE,async (work) => {
			if (!work) throw new Error('scope unavailable')
			const resume = work.effect as unknown as (key: string, invoke: () => string, verified?: (value: string) => boolean, resumeExactIntent?: boolean) => Promise<string>
			return resume(key,() => 'verified result',undefined,true)
		})
		assert.equal(resumed,'verified result','a new scope instance reopens the same full durable identity; a different operation cannot clear its intent')
	} finally { rmSync(dir,{recursive:true,force:true}) }
})
