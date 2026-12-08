import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { AbiCoder, id, Interface, keccak256 } from 'ethers'
import { bindClAdmissionInstance, ClAdmission, clChildCalldata, clJobFingerprint, clJobSourceRows, initializeClAdmission, readClAdmissionSetup } from '../src/clAdmission'
import type { VerifiedClRequest } from '../src/clPaymentIngress'

const oldClient = 'legacy-lab'
const oldKey = 'legacy:previous-ticket'
const oldFingerprint = id('legacy-previous-ticket')
const paidKey = 'legacy:paid-ticket'
const paidFingerprint = id('legacy-paid-ticket')
const chainProxy = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const payer = '0x0000000000000000000000000000000000000011'
const oldHash = id('old-ambiguous-transaction')
const paidHash = id('old-paid-transaction')
const legacyConfig = { ledgerId: '1'.repeat(32), firstSourceBlock: 100 }
const iface = new Interface(['function settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])'])
const rowKey = (block: number, index: number) => keccak256(AbiCoder.defaultAbiCoder().encode(['uint256','uint256'],[block,index]))
const cnet = 10n ** 18n
function job(blockNumber: number, withdrawalIndex: number, amount: bigint) {
	const data = iface.encodeFunctionData('settleNodeRewardsGuarded',[[1n],[amount],[rowKey(blockNumber,withdrawalIndex)],[payer]])
	const { rows,sources } = clJobSourceRows(data,[{ blockNumber,withdrawalIndex,beneficiary:payer }])
	const call = { array: 'beamio_vdr_payout', to: chainProxy, data, sources }
	const reference = { client: 'vdr-payout', paymentKey: 'vdr-settle:'+keccak256(data), fingerprint: clJobFingerprint(call) }
	return { reference,call,rows }
}
function legacyShape(dir: string, withoutAccountingTables = false) {
	const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
	try {
		db.exec('ALTER TABLE identity DROP COLUMN instance_id; ALTER TABLE identity DROP COLUMN legacy_floor; ALTER TABLE identity DROP COLUMN provisioning_state; UPDATE identity SET first_block=100;')
		if (withoutAccountingTables) db.exec('DROP TABLE migration_checkpoint; DROP TABLE blocked_sources; DROP TABLE migrated_holds; DROP TABLE request_nonces; DROP TABLE skipped_events;')
	} finally { db.close() }
}

test('explicit checkpoint import moves pending to ready-imported before runtime opens and preserves the pinned floor', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-explicit-import-'))
	try {
		const ledgerId = '2'.repeat(32)
		const legacy = { ledgerId,firstSourceBlock:100 }
		const instanceId = initializeClAdmission(dir,{ ledgerId },'import-pending')
		assert.equal(readClAdmissionSetup(dir,ledgerId).provisioningState,'pending-import')
		assert.throws(() => new ClAdmission(dir,{ ledgerId,ledgerInstanceId:instanceId }),/incomplete|marker/i,
			'runtime must not open a pending import')
		const heldEvent = rowKey(100,1)
		const source = Buffer.from(JSON.stringify({ v:1,...legacy,blockedBlocks:[103],rows:[
			{ client:oldClient,paymentKey:oldKey,fingerprint:oldFingerprint,blockNumber:100,withdrawalIndex:1,
				eventKey:heldEvent,amount:'1000000000000000000',status:'held' },
		] }))
		const pinned = { ...legacy,checkpointSha256:createHash('sha256').update(source).digest('hex') }
		const importer = new ClAdmission(dir,{ ledgerId,ledgerInstanceId:instanceId },'import')
		try {
			importer.importCheckpoint(pinned,source)
			importer.importCheckpoint(pinned,source)
		} finally { importer.close() }
		assert.equal(readClAdmissionSetup(dir,ledgerId).provisioningState,'ready-imported')
		const runtime = new ClAdmission(dir,{ ledgerId,ledgerInstanceId:instanceId })
		try {
			assert.equal(runtime.jobStatus({ client:oldClient,paymentKey:oldKey,fingerprint:oldFingerprint }).status,'HELD')
			for (const candidate of [job(99,2,cnet),job(103,2,cnet),job(102,2,cnet)]) {
				runtime.acceptJob(candidate.reference,candidate.call,candidate.rows)
				assert.equal(runtime.jobStatus(candidate.reference).status,'PENDING')
				assert.equal(runtime.jobStatus(candidate.reference).rows.length,1)
			}
			assert.equal(runtime.queuedChildCount(),3,'below-floor, blocked, and independent blocks each own one queued child')
		} finally { runtime.close() }
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('pending import refuses to recreate a missing accounting table and remains pending',()=>{
	const dir=mkdtempSync(join(tmpdir(),'cl-pending-missing-table-'))
	try {
		const ledgerId='6'.repeat(32)
		const legacy={ledgerId,firstSourceBlock:100}
		const instanceId=initializeClAdmission(dir,{ledgerId},'import-pending')
		const db=new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try { db.exec('DROP TABLE migrated_holds') } finally { db.close() }
		const source=legacyV1Document(legacy)
		const pinned={...legacy,checkpointSha256:createHash('sha256').update(source).digest('hex')}
		const importer=new ClAdmission(dir,{ledgerId,ledgerInstanceId:instanceId},'import')
		try { assert.throws(()=>importer.importCheckpoint(pinned,source),/^SignerError: CL admission ledger unavailable; retry status is unknown$/) }
		finally { importer.close() }
		const read=new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			assert.equal((read.prepare('SELECT provisioning_state FROM identity').get() as {provisioning_state:string}).provisioning_state,'pending-import')
			assert.equal(read.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='migrated_holds'").get(),undefined)
			for (const table of ['requests','preflights','events','jobs','children','paid_events','request_nonces','blocked_sources','skipped_events']) {
				assert.equal(read.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n,0,`${table} has no partial import rows`)
			}
			assert.equal(read.prepare('SELECT count(*) AS n FROM migration_checkpoint').get()?.n,0,'failed import has no committed marker')
		} finally { read.close() }
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

function legacyV1Document(legacy: {ledgerId:string;firstSourceBlock:number}): Buffer {
	const eventKey=rowKey(legacy.firstSourceBlock,1)
	return Buffer.from(JSON.stringify({v:1,...legacy,blockedBlocks:[],rows:[{
		client:oldClient,paymentKey:oldKey,fingerprint:oldFingerprint,blockNumber:legacy.firstSourceBlock,withdrawalIndex:1,
		eventKey,amount:'1000000000000000000',status:'held',
	}]}))
}

test('offline legacy binding preserves paid, held, unknown, signed, nonce/hash, and targeted source holds across restart', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-legacy-binding-'))
	try {
		initializeClAdmission(dir,{ ledgerId: legacyConfig.ledgerId })
		legacyShape(dir,true)
		const heldEvent = rowKey(100,5)
		const paidEvent = rowKey(101,6)
		const source = Buffer.from(JSON.stringify({
			v: 1,...legacyConfig,blockedBlocks: [103],
			rows: [
				{ client:oldClient,paymentKey:oldKey,fingerprint:oldFingerprint,blockNumber:100,withdrawalIndex:5,
					eventKey:heldEvent,amount:'3500000000000000000',status:'held',txHash:oldHash },
				{ client:oldClient,paymentKey:paidKey,fingerprint:paidFingerprint,blockNumber:101,withdrawalIndex:6,
					eventKey:paidEvent,amount:'250000000000000000',status:'paid',txHash:paidHash },
			],
		}))
		const pinned = { ...legacyConfig,checkpointSha256:createHash('sha256').update(source).digest('hex') }
		assert.throws(() => new ClAdmission(dir,legacyConfig),/migration|checkpoint|binding|accounting schema is incomplete/i)
		const importer = new ClAdmission(dir,legacyConfig,'import')
		assert.throws(() => importer.importCheckpoint(pinned,Buffer.concat([source,Buffer.from(' ')])),/digest/)
		importer.importCheckpoint(pinned,source)
		importer.importCheckpoint(pinned,source)
		importer.close()

		let legacy = new ClAdmission(dir,pinned)
		const auth: VerifiedClRequest = { nonce:'a'.repeat(48),signedAt:Date.now(),generation:'00000000-0000-0000-0000-000000000001' }
		const unknownJob = job(102,1,4n*cnet)
		legacy.acceptJob(unknownJob.reference,unknownJob.call,unknownJob.rows,undefined,auth)
		const child = legacy.nextJobs(1)[0]!.job
		const childHash = '0x'+'ab'.repeat(32)
		legacy.beginSigning(child,payer,14)
		legacy.recordSigned(child,payer,14,childHash)
		// Empty pre-S4 evidence is an explicitly unproven row, not a trusted silent-success receipt.
		const executedData = clChildCalldata(child.call.data,child.indexes,child.call.sources.map((source) => source.beneficiary))
		legacy.recordChildPayments(child,payer,14,childHash,[],[],executedData,
			{chainId:224422,from:payer,to:child.call.to,nonce:14,value:'0',data:executedData,hash:childHash})
		const signing = job(104,2,cnet)
		legacy.acceptJob(signing.reference,signing.call,signing.rows)
		const signingChild = legacy.nextJobs(1).find(({ job }) => job.paymentKey === signing.reference.paymentKey)!.job
		legacy.beginSigning(signingChild,payer,15)
		legacy.recordSigned(signingChild,payer,15,'0x'+'cd'.repeat(32))
		const signedLegacyRequest = { client:'claim',paymentKey:'legacy:signed-request',fingerprint:id('legacy-signed-request') }
		legacy.admit(signedLegacyRequest,clJobSourceRows(job(105,3,cnet).call.data,job(105,3,cnet).call.sources).rows)
		legacy.beginSigning(signedLegacyRequest,payer,16)
		legacy.recordSigned(signedLegacyRequest,payer,16,'0x'+'ef'.repeat(32))
		const inflight = job(107,4,cnet)
		legacy.acceptJob(inflight.reference,inflight.call,inflight.rows)
		const inflightChild = legacy.nextJobs(1).find(({ job }) => job.paymentKey === inflight.reference.paymentKey)!.job
		legacy.beginSigning(inflightChild,payer,17)
		legacy.close()

		const instanceId = bindClAdmissionInstance(dir,pinned)
		assert.match(instanceId,/^[0-9a-f-]{36}$/)
		assert.equal(bindClAdmissionInstance(dir,pinned),instanceId,'binding retry is idempotent')
		assert.throws(() => bindClAdmissionInstance(dir,{ ...pinned,checkpointSha256:'0'.repeat(64) }),/checkpoint|identity/i)
		const runtimeConfig = { ledgerId: legacyConfig.ledgerId,ledgerInstanceId:instanceId }
		let ledger = new ClAdmission(dir,runtimeConfig)
		const accepted = job(100,7,500000000000000000n)
		const nonce: VerifiedClRequest = { nonce:'b'.repeat(48),signedAt:Date.now(),generation:'00000000-0000-0000-0000-000000000002' }
		ledger.acceptJob(accepted.reference,accepted.call,accepted.rows,undefined,nonce)
		assert.throws(() => ledger.acceptJob(job(106,1,cnet).reference,job(106,1,cnet).call,
			job(106,1,cnet).rows,undefined,auth),/nonce.*used/i)
		// Existing bound floor and imported blocked-source records remain intact, but neither is a new-admission rejection.
		for (const candidate of [job(100,8,1n),job(103,1,1n),job(99,1,1n)]) {
			ledger.acceptJob(candidate.reference,candidate.call,candidate.rows)
			assert.equal(ledger.jobStatus(candidate.reference).status,'PENDING')
		}
		assert.equal(ledger.queuedChildCount(),4,'the accepted 100/7, 100/8, 103/1, and 99/1 children are all queued exactly once')
		assert.deepEqual(ledger.nextJobs(10).map(({job:child}) => child.paymentKey),[
			accepted.reference.paymentKey,job(100,8,1n).reference.paymentKey,job(103,1,1n).reference.paymentKey,job(99,1,1n).reference.paymentKey,
		])
		assert.equal(ledger.jobStatus({ client:oldClient,paymentKey:oldKey,fingerprint:oldFingerprint }).status,'HELD')
		assert.equal(ledger.jobStatus({ client:oldClient,paymentKey:paidKey,fingerprint:paidFingerprint }).status,'SETTLED')
		assert.equal(ledger.waiting({client:oldClient,paymentKey:oldKey,fingerprint:oldFingerprint}),undefined,
			'imported held history is not live signer waiting work')
		assert.equal(ledger.waiting({client:oldClient,paymentKey:paidKey,fingerprint:paidFingerprint}),undefined,
			'imported paid history is not live signer waiting work')
		assert.equal(ledger.jobStatus(unknownJob.reference).status,'UNKNOWN')
		assert.equal(ledger.state(signedLegacyRequest),'signed')
		assert.equal(ledger.jobStatus(inflight.reference).status,'UNKNOWN')
		const queuedBeforeRestart = ledger.queuedChildCount()
		assert.equal(ledger.unresolvedSigningClaims(() => false),3,'signed and signing attempts remain unresolved after migration')
		assert.equal(ledger.unresolvedSigningClaims((wallet,number,hash) => wallet === payer && number === 15 && hash === '0x'+'cd'.repeat(32),),2,
			'the matching signed child is resolved; remaining signed/unknown obligations stay unresolved')
		ledger.close()

		ledger = new ClAdmission(dir,runtimeConfig)
		assert.equal(ledger.jobStatus({ client:oldClient,paymentKey:oldKey,fingerprint:oldFingerprint }).rows[0]?.txHash,oldHash)
		assert.equal(ledger.jobStatus({ client:oldClient,paymentKey:paidKey,fingerprint:paidFingerprint }).rows[0]?.txHash,paidHash)
		assert.equal(ledger.jobStatus(unknownJob.reference).status,'UNKNOWN')
		assert.equal(ledger.state(signedLegacyRequest),'signed')
		assert.equal(ledger.jobStatus(inflight.reference).status,'UNKNOWN')
		assert.equal(ledger.queuedChildCount(),queuedBeforeRestart)
		assert.equal(ledger.unresolvedSigningClaims(() => false),3,'signing claims survive restart')
		ledger.close()
		const mutated=new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try { mutated.exec('UPDATE identity SET legacy_floor=NULL') } finally { mutated.close() }
		assert.throws(() => new ClAdmission(dir,runtimeConfig),/legacy.*floor|legacy source boundary|identity|binding/i,
			'a ready-bound identity cannot lose its recorded legacy floor')
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('empty or missing migration evidence cannot turn an unknown legacy ledger into an admissible empty store', () => {
	const emptyDir = mkdtempSync(join(tmpdir(),'cl-empty-checkpoint-'))
	const legacyDir = mkdtempSync(join(tmpdir(),'cl-nonempty-unproven-'))
	try {
		initializeClAdmission(emptyDir,{ ledgerId:legacyConfig.ledgerId })
		legacyShape(emptyDir)
		const emptySource = Buffer.from(JSON.stringify({v:1,...legacyConfig,blockedBlocks:[],rows:[]}))
		const emptyPinned = { ...legacyConfig,checkpointSha256:createHash('sha256').update(emptySource).digest('hex') }
		const emptyImporter = new ClAdmission(emptyDir,legacyConfig,'import')
		assert.throws(() => emptyImporter.importCheckpoint(emptyPinned,emptySource),/accounting evidence|empty/i)
		emptyImporter.close()
		assert.throws(() => new ClAdmission(emptyDir,emptyPinned),/migration|checkpoint|binding/i)

		initializeClAdmission(legacyDir,{ ledgerId:legacyConfig.ledgerId })
		legacyShape(legacyDir)
		const db = new DatabaseSync(join(legacyDir,'cl-admission.sqlite'))
		try {
			db.prepare("INSERT INTO requests VALUES ('legacy-lab','legacy:unproven',?,'queued',NULL,NULL,NULL)").run(id('unproven-row'))
		} finally { db.close() }
		assert.throws(() => bindClAdmissionInstance(legacyDir,legacyConfig),/checkpoint|nonempty/i)
		const check = new DatabaseSync(join(legacyDir,'cl-admission.sqlite'),{readOnly:true})
		try { assert.equal(check.prepare('PRAGMA table_info(identity)').all().some((row: any) => row.name === 'instance_id'),false) }
		finally { check.close() }
	} finally {
		rmSync(emptyDir,{recursive:true,force:true})
		rmSync(legacyDir,{recursive:true,force:true})
	}
})


test('offline binding permits a proven zero-history legacy instance but does not repair incomplete hold tables', () => {
	const zeroDir = mkdtempSync(join(tmpdir(),'cl-zero-history-legacy-'))
	const incompleteDir = mkdtempSync(join(tmpdir(),'cl-incomplete-holds-'))
	try {
		initializeClAdmission(zeroDir,{ ledgerId:legacyConfig.ledgerId })
		legacyShape(zeroDir,true)
		const zeroInstance = bindClAdmissionInstance(zeroDir,legacyConfig)
		const zeroRuntime = new ClAdmission(zeroDir,{ ledgerId:legacyConfig.ledgerId,ledgerInstanceId:zeroInstance })
		assert.equal(zeroRuntime.admit(job(99,1,cnet).reference,job(99,1,cnet).rows),'queued')
		assert.equal(zeroRuntime.admit(job(102,1,cnet).reference,job(102,1,cnet).rows),'queued')
		zeroRuntime.close()

		initializeClAdmission(incompleteDir,{ ledgerId:legacyConfig.ledgerId })
		legacyShape(incompleteDir)
		const heldEvent = rowKey(100,11)
		const source = Buffer.from(JSON.stringify({v:1,...legacyConfig,blockedBlocks:[],rows:[
			{client:oldClient,paymentKey:oldKey,fingerprint:oldFingerprint,blockNumber:100,withdrawalIndex:11,
				eventKey:heldEvent,amount:'1000000000000000000',status:'held'},
		]}))
		const pinned = { ...legacyConfig,checkpointSha256:createHash('sha256').update(source).digest('hex') }
		const importer = new ClAdmission(incompleteDir,legacyConfig,'import')
		importer.importCheckpoint(pinned,source)
		importer.close()
		const db = new DatabaseSync(join(incompleteDir,'cl-admission.sqlite'))
		try { db.exec('DROP TABLE migrated_holds') } finally { db.close() }
		assert.throws(() => bindClAdmissionInstance(incompleteDir,pinned),/accounting|hold|schema|table/i)
		const read = new DatabaseSync(join(incompleteDir,'cl-admission.sqlite'),{readOnly:true})
		try {
			assert.equal(read.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='migrated_holds'").get(),undefined)
			assert.equal(read.prepare('PRAGMA table_info(identity)').all().some((row: any) => row.name === 'instance_id'),false)
		} finally { read.close() }
	} finally {
		rmSync(zeroDir,{recursive:true,force:true})
		rmSync(incompleteDir,{recursive:true,force:true})
	}
})
