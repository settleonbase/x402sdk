import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Transaction, Wallet, type TransactionRequest } from 'ethers'
import type { Alerter } from '../src/alerts'
import type { AuditLog } from '../src/audit'
import type { Keyring } from '../src/keyring'
import { SignerService } from '../src/service'
import {
	parseRewardLibApproval, makeRewardLibTransaction, PM_REWARD_LIB_CHAIN, PM_REWARD_LIB_FROM, PM_REWARD_LIB_OPERATION,
	PM_VDR_IMPLEMENTATION_OPERATION, type FixedPmOperation, type RewardLibApproval,
} from '../src/pmRewardLibCreate'
import * as upgrade from '../src/pmVdrUpgrade'
import * as runtime from '../src/runtimeCode'
import { TxManager, type TxRecord } from '../src/txManager'

const PM = new Wallet('0x' + '21'.repeat(32))
const OP = upgrade.PM_VDR_UPGRADE_OPERATION
const ZERO = '0x' + '0'.repeat(64)
const SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'
const OLD_SLOT = '0x' + upgrade.VDR_PREVIOUS_IMPLEMENTATION.slice(2).toLowerCase().padStart(64, '0')
const TRUE = '0x' + '1'.padStart(64, '0')
const LIB = {
	nonce: 10, hash: '0x391d3592aa36221349010913d8281fda6487d27c76a3a0e39d3f703fe8b92fb7',
	address: '0x618Bc02d5232e85fAfce64596d414Ccf3CB39f62', blockNumber: 2422442,
	blockHash: '0x83248d7287ddb8954f5dd6e8c9d6af1f60136ab5d4dca0b08e92a643a26813aa',
}
const IMPL = upgrade.FINALIZED_VDR_IMPLEMENTATION
const NOW = 1_765_000_000_000
const noop = () => undefined

function packet(nonce = 12): RewardLibApproval {
	const gasLimit = 50000n
	const maxFeePerGas = 10n
	const maxPriorityFeePerGas = 2n
	const tx = Transaction.from({ type: 2, chainId: PM_REWARD_LIB_CHAIN, to: upgrade.VDR_PROXY, nonce, value: 0n,
		data: upgrade.VDR_UPGRADE_CALLDATA, gasLimit, maxFeePerGas, maxPriorityFeePerGas })
	return {
		ticketId:'test', stopGeneration:'qa-held', operator:'fixture', instance:'fixture-app', expiresAt:NOW+1000,
		scope:{client:'vdr-payout',array:'beamio_vdr_payout',chainId:PM_REWARD_LIB_CHAIN,stop:true,quiescent:true,
			evidenceSha256:'f'.repeat(64),observedAt:NOW},
		nonce,expectedCreate:upgrade.VDR_NEXT_IMPLEMENTATION,unsignedHash:tx.unsignedHash,
		gasLimit,maxFeePerGas,maxPriorityFeePerGas,maxTotalFee:gasLimit*maxFeePerGas,fileSha256:'e'.repeat(64),
	}
}

function prior(operation: FixedPmOperation, info: typeof LIB): TxRecord {
	return {
		id: '224422:' + PM.address.toLowerCase() + ':' + info.nonce,
		client: operation, array: 'PM', chainId: 224422, from: PM.address, to: '', data: '', value: '0', nonce: info.nonce,
		gasLimit:'1',type:2,hash:info.hash,hashes:[info.hash],raw:'',status:'stuck',resends:0,createdAt:'',updatedAt:'',lastSentAt:0,
		rewardLib:{phase:'signed',expectedCreate:info.address,unsignedHash:ZERO,ticketId:'old',stopGeneration:'q',operator:'q',
			instance:'old',evidenceSha256:'f'.repeat(64),approvedAt:0,expiresAt:1},
	}
}

function fixture(t: test.TestContext) {
	const dir=mkdtempSync(join(tmpdir(),'pm-vdr-upgrade-'))
	t.after(()=>rmSync(dir,{recursive:true,force:true}))
	const journal=join(dir,'journal.jsonl')
	const archive=join(dir,'upgrade.raw')
	const before=[prior(PM_REWARD_LIB_OPERATION,LIB),prior(PM_VDR_IMPLEMENTATION_OPERATION,IMPL)]
	const rows=before.map((row)=>JSON.stringify(row)).join('\n')+'\n'
	writeFileSync(journal,rows)
	const oldClaim=join(dir,'reward.raw.claim')
	const implClaim=join(dir,'impl.raw.claim')
	writeFileSync(oldClaim,'old reward claim')
	writeFileSync(implClaim,'old impl claim')
	const c={
		signs:0,broadcasts:0,nonce:12,chain:'0x36ca6',oldFinalized:true,implFinalized:true,libRuntime:true,implRuntime:true,
		unknownArchive:false,proxyRuntime:true,slot:OLD_SLOT,role:TRUE,uuid:SLOT,simulation:'0x',signFailure:false,headValid:true,
		unexpectedHead:false,upgradeRpc:0,
	}
	// RPC runtime/immutable equality is simulated here; on-chain candidate
	// bytes are independently pinned and compared in the live cutover package.
	t.mock.method(runtime,'matchesRuntime',(code:string,bytes:number)=>code==='fixture:'+bytes)
	const code=(address:string) => ({
		[LIB.address]:c.libRuntime?'fixture:3158':'invalid',
		[IMPL.address]:c.implRuntime?'fixture:24437':'invalid',
		[upgrade.VDR_PROXY]:c.proxyRuntime?'fixture:163':'invalid',
		[upgrade.VDR_PREVIOUS_IMPLEMENTATION]:'fixture:24562',
		'0xC40126892fEb9E52f49Fb46BB75C518E70B790f5':'fixture:1526',
	})[address]
	function providerMethods() {
		return {
			send:async (method:string,params:unknown[])=>{
				if(method==='eth_chainId')return c.chain
				assert.equal(method,'eth_call')
				const call=params[0] as {data:string;from?:string;to:string;value?:string}
				if(call.data.startsWith('0x429b62e5')){assert.equal(call.to,upgrade.VDR_PROXY);return c.role}
				if(call.data==='0x52d1902d'){assert.equal(call.to,IMPL.address);return c.uuid}
				assert.deepEqual(call,{from:PM.address,to:upgrade.VDR_PROXY,value:'0x0',data:upgrade.VDR_UPGRADE_CALLDATA})
				c.upgradeRpc++
				return c.simulation
			},
			getTransactionCount:async()=>c.nonce,getCode:async(address:string)=>code(address),
			getStorage:async(address:string,slot:string)=>{assert.equal(address,upgrade.VDR_PROXY);assert.equal(slot,SLOT);return c.slot},
			getTransactionReceipt:async(hash:string)=>{
				const item=hash===LIB.hash?LIB:IMPL
				assert.equal(hash,item.hash)
				const ok=item===LIB?c.oldFinalized:c.implFinalized
				return {hash,item,from:PM.address,to:null,status:ok?1:0,contractAddress:item.address,blockNumber:item.blockNumber,blockHash:item.blockHash}
			},
			getBlock:async(tag:string|number)=>{
				if(tag===LIB.blockNumber)return {hash:LIB.blockHash,number:LIB.blockNumber}
				if(tag===IMPL.blockNumber)return {hash:IMPL.blockHash,number:IMPL.blockNumber}
				if(tag==='finalized')return {hash:IMPL.blockHash,number:IMPL.blockNumber+1}
				if(tag==='latest')return {hash:c.headValid?ZERO:null,number:IMPL.blockNumber+2,baseFeePerGas:7n}
				return {hash:c.unexpectedHead?null:ZERO,number:IMPL.blockNumber+2}
			},
			estimateGas:async(tx:TransactionRequest)=>{
				assert.equal(tx.from,PM.address);assert.equal(tx.to,upgrade.VDR_PROXY);assert.equal(tx.data,upgrade.VDR_UPGRADE_CALLDATA)
				assert.equal(tx.value,0n);return 39043n
			},
			getBalance:async()=>10_000_000n,
			broadcastTransaction:async()=>{c.broadcasts++;throw Error('test should never broadcast')},
		}
	}
	function start() {
		const mockKey={unlocked:true,info:()=>({role:'pm'}),signTransaction: (_from:string,tx:Transaction)=>{
			c.signs++
			if(c.signFailure)throw Error('fixture signing interruption')
			tx.signature=PM.signingKey.sign(tx.unsignedHash)
			return tx.serialized
		}} as unknown as Keyring
		const tx=new TxManager({'224422':{rpcUrls:['http://127.0.0.1:1']}},mockKey,{write:noop} as unknown as AuditLog,
			{send:noop} as unknown as Alerter,journal,0,undefined,{archive:join(dir,'reward.raw'),implementationArchive:join(dir,'impl.raw'),upgradeArchive:archive})
		// Test replacement for the removed test-only option: set the fixed sender after construction.
		Object.assign(tx,{rewardLibFrom:PM.address})
		const regular=tx.rewardLibStatus.bind(tx)
		// The historic real private archives are not loaded by tests. Mock the
		// independently verified archive read outcome; preserve the real row guards.
		t.mock.method(tx,'rewardLibStatus',(operation:FixedPmOperation=PM_REWARD_LIB_OPERATION)=>{
			if(operation===OP)return regular(operation)
			const item=operation===PM_REWARD_LIB_OPERATION?LIB:IMPL
			return {operation,stage:c.unknownArchive?'unknown':'signed',hash:item.hash,nonce:item.nonce,expectedCreate:item.address}
		})
		Object.assign(tx.provider(PM_REWARD_LIB_CHAIN),providerMethods())
		return tx
	}
	return {start,providerMethods,c,journal,rows,before,archive,oldClaim,implClaim}
}

test('root ticket only accepts the frozen VDR upgrade target, calldata, chain and empty initialization', () => {
	const {fileSha256:_,expectedCreate,...rest}=packet()
	const row={
		...rest,operation:OP,action:'sign',from:PM_REWARD_LIB_FROM,chainId:224422,type:2,to:upgrade.VDR_PROXY,valueWei:'0',
		expectedImplementation:expectedCreate,expectedPreviousImplementation:upgrade.VDR_PREVIOUS_IMPLEMENTATION,
		calldataSha256:upgrade.VDR_UPGRADE_CALLDATA_SHA256,gasLimit:rest.gasLimit.toString(),maxFeePerGas:rest.maxFeePerGas.toString(),
		maxPriorityFeePerGas:rest.maxPriorityFeePerGas.toString(),maxTotalFee:rest.maxTotalFee.toString(),
	}
	const encode=(v:unknown)=>Buffer.from(JSON.stringify(v))
	const proof=parseRewardLibApproval(encode(row),'fixture-app',NOW,OP)
	assert.equal(makeRewardLibTransaction(proof,OP).data,upgrade.VDR_UPGRADE_CALLDATA)
	assert.equal(createHash('sha256').update(Buffer.from(upgrade.VDR_UPGRADE_CALLDATA.slice(2),'hex')).digest('hex'),upgrade.VDR_UPGRADE_CALLDATA_SHA256)
	for(const incorrect of [
		{chainId:1},{type:0},{to:upgrade.VDR_NEXT_IMPLEMENTATION},{valueWei:'1'},{calldataSha256:'0'.repeat(64)},
		{expectedImplementation:upgrade.VDR_PREVIOUS_IMPLEMENTATION},{expectedPreviousImplementation:upgrade.VDR_NEXT_IMPLEMENTATION},
		{expectedCreate:expectedCreate},{operation:PM_VDR_IMPLEMENTATION_OPERATION},{scope:{...row.scope,stop:false}},{expiresAt:NOW},
	])assert.throws(()=>parseRewardLibApproval(encode({...row,...incorrect}),'fixture-app',NOW,OP))
	assert.throws(()=>makeRewardLibTransaction({...proof,unsignedHash:ZERO},OP),/unsigned/)
})

test('only both exact terminal reservations may be skipped; new signed VDR upgrade is durable and never broadcast', async(t)=>{
	const f=fixture(t)
	const tx=f.start()
	const st=(tx as unknown as {state(c:number,a:string):{inflight:Set<string>}}).state(224422,PM.address)
	f.before.forEach(r=>st.inflight.add(r.id))
	st.inflight.add('other-assigned-nonce')
	await assert.rejects(tx.signRewardLib(packet(),noop,OP),/nonce, address or fee/)
	assert.equal(f.c.signs,0)
	st.inflight.delete('other-assigned-nonce')
	const [one,two]=await Promise.all([tx.signRewardLib(packet(),noop,OP),tx.signRewardLib(packet(),noop,OP)])
	assert.equal(one.stage,'signed');assert.deepEqual(one,two)
	assert.equal(one.expectedImplementation,upgrade.VDR_NEXT_IMPLEMENTATION);assert.equal(one.expectedCreate,undefined)
	const raw=readFileSync(f.archive,'utf8').trim()
	const signed=Transaction.from(raw)
	assert.equal(signed.from,PM.address);assert.equal(signed.chainId,224422n);assert.equal(signed.nonce,12)
	assert.equal(signed.to,upgrade.VDR_PROXY);assert.equal(signed.value,0n);assert.equal(signed.data,upgrade.VDR_UPGRADE_CALLDATA)
	assert.equal(signed.hash,one.hash)
	assert.ok(readFileSync(f.journal,'utf8').startsWith(f.rows))
	assert.ok(!readFileSync(f.journal,'utf8').includes(raw))
	assert.equal(readFileSync(f.oldClaim,'utf8'),'old reward claim')
	assert.equal(readFileSync(f.implClaim,'utf8'),'old impl claim')
	const restarted=f.start()
	assert.deepEqual(await restarted.signRewardLib(packet(),noop,OP),one)
	assert.equal(restarted.get({hash:one.hash!}),undefined)
	assert.equal(f.c.signs,1);assert.equal(f.c.broadcasts,0)
})

test('wrong nonce, wrong chain, nonfinalized old history or unavailable archive are unwritten failures',async(t)=>{
	const f=fixture(t)
	const tx=f.start()
	const old={...f.c}
	for(const wrong of [
		{nonce:13},{chain:'0x1'},{oldFinalized:false},{implFinalized:false},{unknownArchive:true},{libRuntime:false},{implRuntime:false},
	]){
		Object.assign(f.c,old,wrong)
		await assert.rejects(tx.signRewardLib(packet(),noop,OP))
		assert.equal(existsSync(f.archive+'.claim'),false)
		assert.equal(f.c.signs,0)
	}
	assert.equal(readFileSync(f.journal,'utf8'),f.rows)
})

test('old slot, caller role, UUPS, real-call result, epoch or target runtime mismatch fails before signing',async(t)=>{
	const f=fixture(t)
	const tx=f.start()
	const old={...f.c}
	for(const wrong of [
		{slot:'0x'+'9'.repeat(64)},{role:ZERO},{uuid:ZERO},{simulation:'0x00'},
		{headValid:false},{unexpectedHead:true},{implRuntime:false},{proxyRuntime:false},
	]){
		Object.assign(f.c,old,wrong)
		await assert.rejects(tx.signRewardLib(packet(),noop,OP))
		assert.equal(existsSync(f.archive+'.claim'),false)
		assert.equal(f.c.signs,0)
	}
})

test('uncertain attempted upgrade survives restart, holds the scope and never signs again',async(t)=>{
	const f=fixture(t)
	f.c.signFailure=true
	assert.equal((await f.start().signRewardLib(packet(),noop,OP)).stage,'unknown')
	f.c.signFailure=false
	const tx=f.start()
	assert.equal(tx.rewardLibBlocksClStopRelease(OP),true)
	assert.equal((await tx.signRewardLib(packet(),noop,OP)).stage,'unknown')
	assert.equal(f.c.signs,1);assert.equal(f.c.broadcasts,0)
})

test('the administrative upgrade is disabled by default and requires the real scope controller',async()=>{
	const service=Object.create(SignerService.prototype) as SignerService
	Object.defineProperty(service,'config',{value:{},configurable:true})
	await assert.rejects(service.pmVdrUpgradeSign(),/upgrade is disabled/)
	Object.defineProperty(service,'config',{value:{pmVdrProxyUpgrade:true}})
	await assert.rejects(service.pmVdrUpgradeSign(),/continuous CL quiescence is unavailable/)
})

test('runtime digest checks bytes and never accepts a missing or malformed code',()=>{
	const code='0x6000'
	const digest=createHash('sha256').update(Buffer.from('6000','hex')).digest('hex')
	assert.equal(runtime.matchesRuntime(code,2,digest),true)
	assert.equal(runtime.matchesRuntime('0x',2,digest),false)
	assert.equal(runtime.matchesRuntime('0x600g',2,digest),false)
})
