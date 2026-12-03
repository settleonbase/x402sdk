import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AbiCoder, id, Interface, keccak256 } from 'ethers'
import { ClAdmission, clJobFingerprint, clJobSourceRows, initializeClAdmission } from '../src/clAdmission'
import type { VerifiedClRequest } from '../src/clPaymentIngress'

const oldClient = 'legacy-lab'
const oldKey = 'legacy:previous-ticket'
const oldFingerprint = id('legacy-previous-ticket')
const chainProxy = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const payer = '0x0000000000000000000000000000000000000011'
const oldHash = id('old-ambiguous-transaction')
const config = { ledgerId: '1'.repeat(32), firstSourceBlock: 100 }
const iface = new Interface(['function settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])'])
const rowKey = (block: number, index: number) => keccak256(AbiCoder.defaultAbiCoder().encode(['uint256','uint256'],[block,index]))
function job(blockNumber: number, withdrawalIndex: number, amount: bigint) {
	const data = iface.encodeFunctionData('settleNodeRewardsGuarded',[[1n],[amount],[rowKey(blockNumber,withdrawalIndex)],[payer]])
	const { rows,sources } = clJobSourceRows(data,[{ blockNumber,withdrawalIndex,beneficiary:payer }])
	const call = { array: 'beamio_vdr_payout', to: chainProxy, data, sources }
	const reference = { client: 'vdr-payout', paymentKey: 'vdr-settle:'+keccak256(data), fingerprint: clJobFingerprint(call) }
	return { reference,call,rows }
}

test('authorized baseline import keeps old holds and scope exclusions with nonce replay across restart', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-baseline-checkpoint-'))
	try {
		const source = Buffer.from(JSON.stringify({
			v: 1,...config,blockedBlocks: [103],
			rows: [
				{ client:oldClient,paymentKey:oldKey,fingerprint:oldFingerprint,blockNumber:100,withdrawalIndex:5,
					eventKey:rowKey(100,5),amount:'3500000000000000000',status:'held',txHash:oldHash },
			],
		}))
		const pinned = { ...config,checkpointSha256:createHash('sha256').update(source).digest('hex') }
		initializeClAdmission(dir,config)
		assert.throws(() => new ClAdmission(dir,pinned))
		const bootstrap = new ClAdmission(dir,config)
		assert.throws(() => bootstrap.importCheckpoint(pinned,Buffer.concat([source,Buffer.from(' ')])),/digest/)
		bootstrap.importCheckpoint(pinned,source)
		bootstrap.importCheckpoint(pinned,source)
		bootstrap.close()
		let ledger = new ClAdmission(dir,pinned)
		const accepted = job(100,6,500000000000000000n)
		const nonce: VerifiedClRequest = { nonce:'a'.repeat(48),signedAt:Date.now(),generation:'00000000-0000-0000-0000-000000000001' }
		ledger.acceptJob(accepted.reference,accepted.call,accepted.rows,undefined,nonce)
		const tooMuch = job(100,7,1n)
		assert.throws(() => ledger.acceptJob(tooMuch.reference,tooMuch.call,tooMuch.rows),/cap/i)
		const unavailable = job(103,1,1n)
		assert.throws(() => ledger.acceptJob(unavailable.reference,unavailable.call,unavailable.rows),/baseline reservations/)
		const independent = job(102,1,4000000000000000000n)
		ledger.acceptJob(independent.reference,independent.call,independent.rows)
		assert.equal(ledger.queuedChildCount(),2)
		const old = ledger.jobStatus({ client:oldClient,paymentKey:oldKey,fingerprint:oldFingerprint })
		assert.equal(old.status,'HELD')
		assert.deepEqual(old.rows,[{ eventKey:rowKey(100,5),status:'HELD',txHash:oldHash }])
		assert.equal(ledger.nextJobs(16).length,2)
		ledger.close()
		ledger = new ClAdmission(dir,pinned)
		assert.throws(() => ledger.acceptJob(accepted.reference,accepted.call,accepted.rows,undefined,nonce),/already used/)
		assert.equal(ledger.queuedChildCount(),2)
		ledger.acceptJob(accepted.reference,accepted.call,accepted.rows,undefined,{ ...nonce,nonce:'b'.repeat(48) })
		assert.equal(ledger.queuedChildCount(),2)
		ledger.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})
