import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { AbiCoder, id, keccak256 } from 'ethers'
import { initializeClAdmission, readClAdmissionSetup } from '../src/clAdmission'

const contract = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const client = 'vdr-payout'
const array = 'beamio_vdr_payout'
const cli = join(__dirname,'../src/wsctl.js')

function config(dataDir: string, clAdmission: Record<string,unknown>) {
	return {
		dataDir,logDir:dataDir,adminSocket:join(dataDir,'admin.sock'),policyFile:join(dataDir,'policy.json'),
		chains:{'224422':{rpcUrls:['http://127.0.0.1:1']}},rpc:{},
		clScopeStop:true,
		clAdmission,
		clSignerPool:{client,keyArray:array,contract,minWallets:2,maxWallets:2,growAtPending:2,growAfterMs:50,
			cooldownMs:100,minGasBalanceWei:'1',maxGrantGasPriceWei:'20000000'},
		claimStopObservation:{client,array,chainId:224422,projectionFile:join(dataDir,'stop.json'),
			writerLeaseFile:join(dataDir,'lease'),challengeSocket:join(dataDir,'challenge.sock'),
			expectedUid:process.getuid?.() ?? 0,expectedGid:process.getgid?.() ?? 0},
	}
}

function writeConfig(path: string, value: unknown) { writeFileSync(path,JSON.stringify(value)+'\n',{mode:0o600}) }
function runWsctl(configPath: string, args: string[]) {
	return spawnSync(process.execPath,[cli,'--config',configPath,...args],{encoding:'utf8',timeout:10000})
}
function lastJson(stdout: string): any {
	const objects:string[]=[]
	let start=-1,depth=0,inString=false,escaped=false
	for (let index=0;index<stdout.length;index++) {
		const char=stdout[index]!
		if (start<0) {
			if (char==='{') { start=index;depth=1;inString=false;escaped=false }
			continue
		}
		if (inString) {
			if (escaped) escaped=false
			else if (char==='\\') escaped=true
			else if (char==='"') inString=false
			continue
		}
		if (char==='"') inString=true
		else if (char==='{') depth++
		else if (char==='}' && --depth===0) { objects.push(stdout.slice(start,index+1));start=-1 }
	}
	assert.ok(objects.length>0,`wsctl should return a JSON handoff; stdout=${stdout}`)
	return JSON.parse(objects[objects.length-1]!)
}
function legacyV1(ledgerId: string) {
	const blockNumber=100,withdrawalIndex=3
	const eventKey=keccak256(AbiCoder.defaultAbiCoder().encode(['uint256','uint256'],[blockNumber,withdrawalIndex]))
	return Buffer.from(JSON.stringify({v:1,ledgerId,firstSourceBlock:100,blockedBlocks:[],rows:[{
		client:'legacy-lab',paymentKey:'legacy:held-3',fingerprint:id('legacy-held-3'),blockNumber,withdrawalIndex,
		eventKey,amount:'1000000000000000000',status:'held',
	}]}))
}

test('wsctl cl-init emits an exact replacement config and verify rejects a same-ledger replacement UUID',()=>{
	const dir=mkdtempSync(join(tmpdir(),'cl-wsctl-init-'))
	const replacement=mkdtempSync(join(tmpdir(),'cl-wsctl-replacement-'))
	try {
		const dataDir=join(dir,'data');
		mkdirSync(dataDir,{recursive:true})
		const cfgPath=join(dir,'config.json');
		const ledgerId='3'.repeat(32)
		writeConfig(cfgPath,config(dataDir,{ledgerId}))
		const noConfirm=runWsctl(cfgPath,['cl-init'])
		assert.notEqual(noConfirm.status,0)
		assert.equal(existsSync(join(dataDir,'cl-admission.sqlite')),false,'cl-init without both confirmations must not create a ledger')
		const partialConfirm=runWsctl(cfgPath,['cl-init','--confirm-signer-stopped'])
		assert.notEqual(partialConfirm.status,0)
		assert.equal(existsSync(join(dataDir,'cl-admission.sqlite')),false)

		const initialized=runWsctl(cfgPath,['cl-init','--confirm-no-prior-cl-obligations','--confirm-signer-stopped'])
		assert.equal(initialized.status,0,initialized.stderr)
		const handoff=lastJson(initialized.stdout)
		assert.equal(handoff.status,'initialized-new-ledger')
		assert.deepEqual(handoff.configUpdate,{clAdmission:{ledgerId,ledgerInstanceId:handoff.ledgerInstanceId}})
		assert.deepEqual(handoff.removeLegacyFields,['clAdmission.firstSourceBlock','clAdmission.checkpointSha256'])
		assert.equal(readClAdmissionSetup(dataDir,ledgerId).provisioningState,'ready-new')
		writeConfig(cfgPath,{...config(dataDir,handoff.configUpdate.clAdmission),clAdmission:handoff.configUpdate.clAdmission})
		const verified=runWsctl(cfgPath,['cl-verify-instance'])
		assert.equal(verified.status,0,verified.stderr)
		assert.equal(lastJson(verified.stdout).status,'instance-binding-match')

		const replacementId=initializeClAdmission(replacement,{ledgerId})
		writeConfig(cfgPath,config(dataDir,{ledgerId,ledgerInstanceId:replacementId}))
		const wrongBinding=runWsctl(cfgPath,['cl-verify-instance'])
		assert.notEqual(wrongBinding.status,0,'a same-ledger empty replacement must not inherit the original identity')
		assert.match(wrongBinding.stderr,/do not match|identity/i)
		writeConfig(cfgPath,config(dataDir,{ledgerId,firstSourceBlock:100}))
		const staleInit=runWsctl(cfgPath,['cl-init','--confirm-no-prior-cl-obligations','--confirm-signer-stopped'])
		assert.notEqual(staleInit.status,0,'new init must refuse a protected legacy floor instead of replacing it')
		assert.match(staleInit.stderr,/only for a new ledger/i)
	} finally { rmSync(dir,{recursive:true,force:true});rmSync(replacement,{recursive:true,force:true}) }
})

test('wsctl cl-bind-instance returns the exact legacy-to-runtime replacement handoff',()=>{
	const dir=mkdtempSync(join(tmpdir(),'cl-wsctl-bind-'))
	try {
		const dataDir=join(dir,'data');
		mkdirSync(dataDir,{recursive:true})
		const cfgPath=join(dir,'config.json');
		const ledgerId='4'.repeat(32)
		initializeClAdmission(dataDir,{ledgerId})
		const db=new DatabaseSync(join(dataDir,'cl-admission.sqlite'))
		try {
			db.exec('ALTER TABLE identity DROP COLUMN instance_id; ALTER TABLE identity DROP COLUMN legacy_floor; ALTER TABLE identity DROP COLUMN provisioning_state; UPDATE identity SET first_block=100; DROP TABLE migration_checkpoint; DROP TABLE blocked_sources; DROP TABLE migrated_holds; DROP TABLE request_nonces; DROP TABLE skipped_events;')
		} finally { db.close() }
		writeConfig(cfgPath,config(dataDir,{ledgerId,firstSourceBlock:100}))
		const noConfirm=runWsctl(cfgPath,['cl-bind-instance'])
		assert.notEqual(noConfirm.status,0)
		const bound=runWsctl(cfgPath,['cl-bind-instance','--confirm-signer-stopped'])
		assert.equal(bound.status,0,bound.stderr)
		const handoff=lastJson(bound.stdout)
		assert.equal(handoff.status,'bound-existing-ledger')
		assert.deepEqual(handoff.configUpdate,{clAdmission:{ledgerId,ledgerInstanceId:handoff.ledgerInstanceId}})
		writeConfig(cfgPath,config(dataDir,handoff.configUpdate.clAdmission))
		const verified=runWsctl(cfgPath,['cl-verify-instance'])
		assert.equal(verified.status,0,verified.stderr)
		assert.equal(lastJson(verified.stdout).ledgerInstanceId,handoff.ledgerInstanceId)
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('wsctl checkpoint handoff imports a pinned nonempty v1 checkpoint idempotently before runtime verification',()=>{
	const dir=mkdtempSync(join(tmpdir(),'cl-wsctl-import-'))
	try {
		const dataDir=join(dir,'data');
		mkdirSync(dataDir,{recursive:true})
		const cfgPath=join(dir,'config.json');
		const checkpointPath=join(dir,'checkpoint.json')
		const ledgerId='5'.repeat(32)
		const document=legacyV1(ledgerId)
		const checkpointSha256=createHash('sha256').update(document).digest('hex')
		writeFileSync(checkpointPath,document,{mode:0o600})
		const legacy={ledgerId,firstSourceBlock:100,checkpointSha256}
		writeConfig(cfgPath,config(dataDir,legacy))
		const noConfirm=runWsctl(cfgPath,['cl-import-checkpoint','--checkpoint',checkpointPath])
		assert.notEqual(noConfirm.status,0)
		assert.equal(existsSync(join(dataDir,'cl-admission.sqlite')),false)
		const imported=runWsctl(cfgPath,['cl-import-checkpoint','--checkpoint',checkpointPath,'--confirm-signer-stopped'])
		assert.equal(imported.status,0,imported.stderr)
		const handoff=lastJson(imported.stdout)
		assert.equal(handoff.status,'imported-legacy-ledger')
		assert.deepEqual(handoff.configUpdate,{clAdmission:{ledgerId,ledgerInstanceId:handoff.ledgerInstanceId}})
		assert.equal(readClAdmissionSetup(dataDir,ledgerId).provisioningState,'ready-imported')
		writeConfig(cfgPath,config(dataDir,handoff.configUpdate.clAdmission))
		const verified=runWsctl(cfgPath,['cl-verify-instance'])
		assert.equal(verified.status,0,verified.stderr)
		assert.equal(lastJson(verified.stdout).status,'instance-binding-match')

		writeConfig(cfgPath,config(dataDir,legacy))
		const retry=runWsctl(cfgPath,['cl-import-checkpoint','--checkpoint',checkpointPath,'--confirm-signer-stopped'])
		assert.equal(retry.status,0,retry.stderr)
		assert.equal(readClAdmissionSetup(dataDir,ledgerId).ledgerInstanceId,handoff.ledgerInstanceId)
		const db=new DatabaseSync(join(dataDir,'cl-admission.sqlite'),{readOnly:true})
		try { assert.equal(db.prepare('SELECT count(*) AS n FROM migrated_holds').get()?.n,1,'repeated import must not duplicate or drop held obligations') }
		finally { db.close() }
	} finally { rmSync(dir,{recursive:true,force:true}) }
})
