import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import { AbiCoder, Interface, keccak256, Transaction, Wallet, type TransactionReceipt } from 'ethers'
import { AuditLog } from '../src/audit'
import { Keyring } from '../src/keyring'
import { TxManager, type TxRecord } from '../src/txManager'
import { bindClAdmissionInstance, ClAdmission, classifyClChildReceipt, clChildCalldata, clJobFingerprint, clJobSourceRows, clSourceRows, initializeClAdmission,
	type ClObservedTransactionIdentity, type ClReservation, type ClRowClassification, type ClSettlementObservation } from '../src/clAdmission'

function tickManager(manager: TxManager): Promise<void> {
	return (manager as unknown as { tick(): Promise<void> }).tick()
}

type TestReceiptLog = { address: string; topics: readonly string[]; data: string; removed?: boolean; transactionHash?: string; blockNumber?: number; blockHash?: string }
type TestReceipt = { hash: string; blockNumber: number; blockHash: string }
function recordChildReceipt(ledger: ClAdmission, reservation: ClReservation, from: string, nonce: number, hash: string, to: string, data: string,
	logs: readonly TestReceiptLog[], receipt: TestReceipt) {
	return ledger.recordChildReceipt(reservation,from,nonce,hash,to,data,logs,receipt)
}
function rowReason(row: ClRowClassification | undefined): string | undefined {
	return row && 'reason' in row ? row.reason : undefined
}

const iface = new Interface([
	'function settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])',
	'function settleNodeRewards(uint256[],uint256[],bytes32[])',
	'event NodeRewardSettled(uint256 indexed guardianId,address indexed beneficiary,uint256 amount,bytes32 indexed eventKey)',
	'event NodeRewardBeneficiaryMismatch(uint256 indexed guardianId,bytes32 indexed eventKey,address expectedBeneficiary,address actualBeneficiary)',
])
const contract = '0xc71e246dd78b37c2fabc905d340932f28f503433'
const testSigner = Wallet.createRandom()
const wallet = testSigner.address
const wrongWallet = '0x0000000000000000000000000000000000000022'
const ledgerConfig = { ledgerId: 'a'.repeat(32) }
const blockHash = '0x' + 'bb'.repeat(32)
const sourceKey = (blockNumber: number, withdrawalIndex: number) => keccak256(AbiCoder.defaultAbiCoder().encode(['uint256','uint256'],[blockNumber,withdrawalIndex]))

function guardedRequest(specs: readonly { block: number; index: number; amount: bigint }[], client: string, to = contract) {
	const sources = specs.map(({block,index}) => ({blockNumber:block,withdrawalIndex:index,beneficiary:wallet}))
	const data = iface.encodeFunctionData('settleNodeRewardsGuarded',[
		specs.map((_row,i) => BigInt(5+i)),specs.map(({amount}) => amount),specs.map(({block,index}) => sourceKey(block,index)),sources.map(({beneficiary}) => beneficiary),
	])
	const parsed = clJobSourceRows(data,sources)
	const call = { array:'cl',to,data,sources:parsed.sources }
	return { call,rows:parsed.rows,reservation:{client,paymentKey:'vdr-settle:'+keccak256(data),fingerprint:clJobFingerprint(call)} }
}

function addGuardedJob(ledger: ClAdmission, specs: readonly { block: number; index: number; amount: bigint }[], client: string, txHash: string, nonce: number, to = contract) {
	const {call,rows,reservation} = guardedRequest(specs,client,to)
	ledger.acceptJob(reservation,call,rows)
	const child = ledger.nextJobs(100).find(({job}) => job.client === client && job.paymentKey === reservation.paymentKey)!.job
	ledger.beginSigning(child,wallet,nonce)
	ledger.recordSigned(child,wallet,nonce,txHash)
	const executedData = clChildCalldata(call.data,child.indexes,call.sources.map((row) => row.beneficiary))
	const receipt = { hash:txHash,blockNumber:200,blockHash }
	const expected = ledger.childPayees(child).map(({eventKey,guardianId,amount,beneficiary}) => ({eventKey,guardianId,amount,beneficiary}))
	const logged = (name: string,args: readonly unknown[],hash = txHash) => ({
		address:to,...iface.encodeEventLog(name,args),transactionHash:hash,blockNumber:receipt.blockNumber,blockHash:receipt.blockHash,
	})
	return { ledger,reservation,child,call,executedData,txHash,receipt,expected,logged }
}

function setupGuardedJob(dir: string, specs: readonly { block: number; index: number; amount: bigint }[], client = 'claim') {
	const ledgerInstanceId = initializeClAdmission(dir,ledgerConfig)
	const ledger = new ClAdmission(dir,{ ...ledgerConfig,ledgerInstanceId })
	return addGuardedJob(ledger,specs,client,'0x'+'aa'.repeat(32),7)
}

function request(client: string, block: number, index: number, amount: bigint) {
	const data = iface.encodeFunctionData('settleNodeRewards',[[5n],[amount],[sourceKey(block,index)]])
	const digest = keccak256(data)
	const sources = [{blockNumber:block,withdrawalIndex:index}]
	return { data,sources,reservation:{client,paymentKey:'vdr-settle:'+digest,fingerprint:digest} }
}
function storedRowResult(dir:string,client:string,paymentKey:string,eventKey:string):unknown {
	const db = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
	try { return db.prepare('SELECT result FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?').get(client,paymentKey,eventKey)?.result }
	finally { db.close() }
}

// Synthetic schema-edge fixture only; its SQL rows do not represent a 439da056 terminal artifact.
function makeS3Ledger(dir:string, rows: readonly {block:number;index:number;amount:bigint;state:'held'|'unknown';hash:string}[]): string {
	const instance = initializeClAdmission(dir,ledgerConfig)
	const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
	try {
		// Retain the pre-S4 tables and rows; remove only the S4 row table and its later migration marker.
		db.exec('DROP TABLE cl_request_rows; DROP TABLE cl_request_rows_migration')
		rows.forEach((row,offset) => {
			const old = request('legacy-lab',row.block,row.index,row.amount)
			db.prepare("INSERT INTO requests (client,payment_key,fingerprint,state,wallet,nonce,hash) VALUES (?,?,?,'paid',?,?,?)")
				.run(old.reservation.client,old.reservation.paymentKey,old.reservation.fingerprint,wallet.toLowerCase(),50+offset,row.hash)
			db.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(sourceKey(row.block,row.index),row.block,row.amount.toString(),old.reservation.client,old.reservation.paymentKey)
			db.prepare('INSERT INTO jobs VALUES (?,?,?)').run(old.reservation.client,old.reservation.paymentKey,'{}')
			db.prepare('INSERT INTO children (client,payment_key,child_id,indexes,state,wallet,nonce,hash) VALUES (?,?,?,?,?,?,?,?)')
				.run(old.reservation.client,old.reservation.paymentKey,`child-${offset}`,'[0]',row.state,wallet.toLowerCase(),150+offset,row.hash)
		})
	} finally { db.close() }
	return instance
}

function openLedgerInWorker(dir:string, config:{ledgerId:string;ledgerInstanceId:string}, barrier:SharedArrayBuffer, onReady?:(tables:string[])=>void, onOpening?:()=>void):Promise<{ok:boolean;error?:string}> {
	const source = `const {parentPort,workerData}=require('node:worker_threads'); const {DatabaseSync}=require('node:sqlite'); const {join}=require('node:path'); const {ClAdmission}=require(workerData.modulePath); const snapshot=new DatabaseSync(join(workerData.dir,'cl-admission.sqlite')); snapshot.exec('BEGIN'); const before=snapshot.prepare(\"SELECT name FROM sqlite_master WHERE type='table'\").all().map((row)=>row.name); parentPort.postMessage({ready:true,before}); const gate=new Int32Array(workerData.barrier); while(Atomics.load(gate,0)===0) Atomics.wait(gate,0,0); snapshot.exec('COMMIT'); snapshot.close(); const exec=DatabaseSync.prototype.exec; DatabaseSync.prototype.exec=function(sql){ if(sql==='BEGIN IMMEDIATE') parentPort.postMessage({opening:true}); return exec.call(this,sql); }; try { const ledger=new ClAdmission(workerData.dir,workerData.config); ledger.close(); parentPort.postMessage({ok:true}); } catch (error) { parentPort.postMessage({ok:false,error:String(error)}); }`
	return new Promise((resolve,reject) => {
		const worker = new Worker(source,{eval:true,workerData:{modulePath:join(__dirname,'../src/clAdmission.js'),dir,config,barrier}})
		worker.on('message',(message) => {
			if (message?.ready) onReady?.(message.before as string[])
			else if (message?.opening) onOpening?.()
			else resolve(message)
		})
		worker.once('error',reject)
		worker.once('exit',(code) => { if (code !== 0) reject(new Error(`ledger open worker exited ${code}`)) })
	})
}


test('first open upgrades a synthetic S3 schema sample with held and unknown hashes without mistaking parent gaps for S4 writes', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s3-row-upgrade-'))
	try {
		const instance = makeS3Ledger(dir,[
			{block:170,index:1,amount:2n,state:'held',hash:'0x'+'31'.repeat(32)},
			{block:171,index:2,amount:3n,state:'unknown',hash:'0x'+'32'.repeat(32)},
		])
		const ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		ledger.close()
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='cl_request_rows'").get()?.n,1)
			assert.equal(db.prepare('SELECT count(*) AS n FROM cl_request_rows_migration').get()?.n,1)
			assert.equal(db.prepare('SELECT count(*) AS n FROM cl_request_rows').get()?.n,0,'upgrade does not backfill or rewrite old S3 outcomes')
			assert.equal(db.prepare("SELECT count(*) AS n FROM events e LEFT JOIN paid_events p USING(event_key) LEFT JOIN skipped_events s USING(event_key) WHERE p.event_key IS NULL AND s.event_key IS NULL").get()?.n,2,
				'the fixture retains the S3 parent/child outcome gap that the former heuristic misread')
		} finally { db.close() }
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('a row table without its migration marker is refused and the marker is not recreated', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-existing-rows-no-marker-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try {
			db.prepare('INSERT INTO requests (client,payment_key,fingerprint,state) VALUES (?,?,?,\'queued\')').run('claim','legacy-row','fingerprint')
			db.prepare('INSERT INTO cl_request_rows (client,payment_key,event_key,block_number,amount,result,source) VALUES (?,?,?,?,?,?,?)')
				.run('claim','legacy-row','0x'+'55'.repeat(32),170,'2','PAID','no_event')
			db.exec('DROP TABLE cl_request_rows_migration')
		} finally { db.close() }
		assert.throws(() => new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance}),/row migration marker is missing|partial|incomplete/i)
		const verify = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			assert.equal(verify.prepare('SELECT result FROM cl_request_rows').get()?.result,'PAID','the existing row evidence remains untouched')
			assert.equal(verify.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cl_request_rows_migration'").get(),undefined,
				'a one-sided schema is refused without recreating its marker')
		} finally { verify.close() }
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('valid row and marker tables are left untouched on open', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-pair-noop-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try {
			db.exec(`CREATE TRIGGER forbid_row_rewrite BEFORE INSERT ON cl_request_rows BEGIN SELECT RAISE(ABORT,'row table rewritten'); END;
				CREATE TRIGGER forbid_marker_rewrite BEFORE INSERT ON cl_request_rows_migration BEGIN SELECT RAISE(ABORT,'marker rewritten'); END`)
		} finally { db.close() }
		const ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		ledger.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('synthetic legacy held-child ledger opens without retrying its stored hash', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-439-rollback-row-upgrade-'))
	try {
		const instance = makeS3Ledger(dir,[{block:172,index:3,amount:4n,state:'held',hash:'0x'+'43'.repeat(32)}])
		const ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		assert.equal(ledger.queuedChildCount(),0,'a legacy held child remains held, not silently retried by schema migration')
		ledger.close()
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			assert.equal(db.prepare('SELECT state FROM children').get()?.state,'held')
			assert.equal(db.prepare('SELECT hash FROM children').get()?.hash,'0x'+'43'.repeat(32))
			assert.equal(db.prepare('SELECT count(*) AS n FROM cl_request_rows_migration').get()?.n,1)
		} finally { db.close() }
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('first open preserves API-generated rolled-back and cancelled child records without requeueing them', () => {
	const root = mkdtempSync(join(tmpdir(),'cl-s4-api-terminal-upgrade-'))
	try {
		for (const item of [{kind:'reverted',block:172,nonce:61,hash:'0x'+'61'.repeat(32)},{kind:'cancelled',block:173,nonce:62,hash:'0x'+'62'.repeat(32)}] as const) {
			const dir = mkdtempSync(join(root,`${item.kind}-`))
			const instance = initializeClAdmission(dir,ledgerConfig)
			const ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
			const request = guardedRequest([{block:item.block,index:1,amount:2n}],`legacy-${item.kind}`)
			ledger.acceptJob(request.reservation,request.call,request.rows)
			const child = ledger.nextJobs(1)[0]!.job
			ledger.beginSigning(child,wallet,item.nonce)
			ledger.recordSigned(child,wallet,item.nonce,item.hash)
			if (item.kind === 'reverted') ledger.recordChildReverted(child,wallet,item.nonce,item.hash)
			else ledger.recordChildCancelled(child,wallet,item.nonce,item.hash)
			ledger.close()
			const old = new DatabaseSync(join(dir,'cl-admission.sqlite'))
			try { old.exec('DROP TABLE cl_request_rows; DROP TABLE cl_request_rows_migration') } finally { old.close() }
			const opened = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
			assert.equal(opened.queuedChildCount(),0,`${item.kind} terminal child remains held rather than queued`)
			const status = opened.jobStatus(request.reservation)
			assert.equal(status.rows[0]?.status,'HELD')
			assert.equal(status.rows[0]?.txHash,item.hash,'terminal child hash and row ownership are not rewritten on first open')
			opened.close()
		}
	} finally { rmSync(root,{recursive:true,force:true}) }
})

test('a durable migration marker refuses to recreate a deleted request-row table', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-marker-deleted-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		const oldDb = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try { oldDb.exec('DROP TABLE cl_request_rows; DROP TABLE cl_request_rows_migration') } finally { oldDb.close() }
		const firstOpen = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		firstOpen.close()
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try { db.exec('DROP TABLE cl_request_rows') } finally { db.close() }
		assert.throws(() => new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance}),/S4 ledger has writes.*row evidence table is missing/i)
		const verify = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			assert.equal(verify.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cl_request_rows'").get(),undefined,'missing evidence is not auto-recreated')
			assert.equal(verify.prepare('SELECT count(*) AS n FROM cl_request_rows_migration').get()?.n,1,'the one-time marker remains')
		} finally { verify.close() }
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('row-table upgrade is idempotent across repeat and concurrent opens', async () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-concurrent-open-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try { db.exec('DROP TABLE cl_request_rows; DROP TABLE cl_request_rows_migration') } finally { db.close() }
		const config = {...ledgerConfig,ledgerInstanceId:instance}
		const lock = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		lock.exec('BEGIN IMMEDIATE')
		let startedCount = 0, openingCount = 0
		let signalStarted!:()=>void, signalOpening!:()=>void
		const snapshots:string[][] = []
		const bothStarted = new Promise<void>((resolve) => { signalStarted = resolve })
		const bothOpening = new Promise<void>((resolve) => { signalOpening = resolve })
		const onStarted = (tables:string[]) => {
			startedCount++
			snapshots.push(tables)
			if (startedCount === 2) signalStarted()
		}
		const onOpening = () => { if (++openingCount === 2) signalOpening() }
		const barrier = new SharedArrayBuffer(4)
		const concurrentPromise = Promise.all([openLedgerInWorker(dir,config,barrier,onStarted,onOpening),openLedgerInWorker(dir,config,barrier,onStarted,onOpening)])
		await bothStarted
		assert.equal(startedCount,2)
		assert.ok(snapshots.every((tables) => !tables.includes('cl_request_rows') && !tables.includes('cl_request_rows_migration')),
			'both workers synchronize on the same pre-upgrade table snapshot before either opens the ledger')
		Atomics.store(new Int32Array(barrier),0,1)
		Atomics.notify(new Int32Array(barrier),0,2)
		await bothOpening
		assert.equal(openingCount,2,'both workers reached ledger construction while the exclusive test lock still holds')
		lock.exec('COMMIT')
		lock.close()
		const concurrent = await concurrentPromise
		assert.deepEqual(concurrent,[{ok:true},{ok:true}])
		for (let i=0;i<2;i++) { const ledger = new ClAdmission(dir,config); ledger.close() }
		const verify = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			assert.equal(verify.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='cl_request_rows'").get()?.n,1)
			assert.equal(verify.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='cl_request_rows_migration'").get()?.n,1)
			assert.equal(verify.prepare('SELECT count(*) AS n FROM cl_request_rows_migration').get()?.n,1)
		} finally { verify.close() }
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('a row table with a global event-key unique index is rejected without repair', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-global-unique-index-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try { db.exec('CREATE UNIQUE INDEX cl_request_rows_global_event_key ON cl_request_rows(event_key)') } finally { db.close() }
		assert.throws(() => new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance}),/extra unique index/i)
		const verify = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			assert.ok(verify.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='cl_request_rows_global_event_key'").get(),
				'opening a bad ledger does not silently drop or rewrite the extra global uniqueness constraint')
			assert.equal(verify.prepare('SELECT count(*) AS n FROM cl_request_rows').get()?.n,0)
		} finally { verify.close() }
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('a malformed row migration marker fails at schema validation', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-malformed-marker-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try { db.exec('DROP TABLE cl_request_rows_migration; CREATE TABLE cl_request_rows_migration (marker TEXT); INSERT INTO cl_request_rows_migration VALUES (\'bad\')') }
		finally { db.close() }
		assert.throws(() => new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance}),/request row migration marker schema is invalid/i)
	} finally { rmSync(dir,{recursive:true,force:true}) }
})


test('a guarded child accounts a valid event and a genuinely silent row using the current transaction hash', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-no-event-'))
	try {
		const job = setupGuardedJob(dir,[{block:100,index:1,amount:2n},{block:100,index:2,amount:3n}])
		const settled = job.logged('NodeRewardSettled',[5n,wallet,2n,job.expected[0]!.eventKey])
		const result = recordChildReceipt(job.ledger,job.child,wallet,7,job.txHash,contract,job.executedData,[settled],job.receipt)
		assert.deepEqual(result,[
			{eventKey:job.expected[0]!.eventKey,result:'PAID',source:'settled'},
			{eventKey:job.expected[1]!.eventKey,result:'PAID',source:'no_event'},
		])
		assert.deepEqual(job.ledger.jobStatus(job.reservation),{status:'SETTLED',rows:job.expected.map(({eventKey}) => ({eventKey,status:'PAID',txHash:job.txHash}))})
		assert.deepEqual(recordChildReceipt(job.ledger,job.child,wallet,7,job.txHash,contract,job.executedData,[settled],job.receipt),result,
			'the same child, result, and transaction hash replay idempotently')
		const contradiction = job.logged('NodeRewardBeneficiaryMismatch',[5n,job.expected[0]!.eventKey,wallet,wrongWallet])
		assert.equal(rowReason(recordChildReceipt(job.ledger,job.child,wallet,7,job.txHash,contract,job.executedData,[contradiction],job.receipt)[0]),'durable_child_conflict')
		assert.equal(job.ledger.jobStatus(job.reservation).rows[0]?.status,'PAID','a contradictory result cannot overwrite the stored PAID row')
		// Negative control: removing the verified-empty-log classifier branch must make the second row UNKNOWN, not PAID; unconditional overwrite would turn the first trusted PAID into SKIPPED.
		job.ledger.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})


test('a valid beneficiary mismatch is SKIPPED and never enters the silent-success branch', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-skipped-'))
	try {
		const job = setupGuardedJob(dir,[{block:101,index:1,amount:2n}])
		const mismatch = job.logged('NodeRewardBeneficiaryMismatch',[5n,job.expected[0]!.eventKey,wallet,wrongWallet])
		const result = recordChildReceipt(job.ledger,job.child,wallet,7,job.txHash,contract,job.executedData,[mismatch],job.receipt)
		assert.deepEqual(result,[{eventKey:job.expected[0]!.eventKey,result:'SKIPPED',source:'beneficiary_mismatch'}])
		assert.deepEqual(job.ledger.jobStatus(job.reservation),{status:'HELD',rows:[{eventKey:job.expected[0]!.eventKey,status:'SKIPPED',txHash:job.txHash}]})
		// Negative control: treating mismatch as absent would assert PAID here; blocking SKIPPED completion would not preserve this terminal row.
		job.ledger.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})


test('duplicate, conflicting, malformed, field-mismatched, and misattributed logs remain explicit unproven evidence', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-bad-evidence-'))
	try {
		const job = setupGuardedJob(dir,[{block:102,index:1,amount:2n}])
		const good = job.logged('NodeRewardSettled',[5n,wallet,2n,job.expected[0]!.eventKey])
		const mismatch = job.logged('NodeRewardBeneficiaryMismatch',[5n,job.expected[0]!.eventKey,wallet,wrongWallet])
		const malformed = {...good,data:'0x'}
		const wrongFields = job.logged('NodeRewardSettled',[99n,wallet,2n,job.expected[0]!.eventKey])
		const misattributed = job.logged('NodeRewardSettled',[5n,wallet,2n,job.expected[0]!.eventKey],'0x'+'cc'.repeat(32))
		const classify = (logs: readonly (typeof good)[]) => classifyClChildReceipt(contract,job.executedData,logs,job.expected,job.receipt)[0]
		assert.equal(rowReason(classify([good,good])),'duplicate')
		assert.equal(rowReason(classify([good,mismatch])),'conflict')
		assert.equal(rowReason(classify([malformed])),'decode_failure')
		assert.equal(rowReason(classify([wrongFields])),'field_mismatch')
		assert.equal(rowReason(classify([misattributed])),'suspicious_attribution')
		job.ledger.close()

		const sharedDir = mkdtempSync(join(tmpdir(),'cl-s4-double-terminal-'))
		try {
			const instance = initializeClAdmission(sharedDir,ledgerConfig)
			const ledger = new ClAdmission(sharedDir,{...ledgerConfig,ledgerInstanceId:instance})
			const spec = [{block:104,index:1,amount:2n}]
			const first = addGuardedJob(ledger,spec,'claim','0x'+'a1'.repeat(32),11)
			const second = addGuardedJob(ledger,spec,'lab','0x'+'a2'.repeat(32),12)
			const firstLog = first.logged('NodeRewardSettled',[5n,wallet,2n,first.expected[0]!.eventKey])
			const secondLog = second.logged('NodeRewardSettled',[5n,wallet,2n,second.expected[0]!.eventKey])
			assert.equal(recordChildReceipt(ledger,first.child,wallet,11,first.txHash,contract,first.executedData,[firstLog],first.receipt)[0]?.result,'PAID')
			const priorMismatch = second.logged('NodeRewardSettled',[99n,wallet,2n,second.expected[0]!.eventKey])
			assert.equal(rowReason(recordChildReceipt(ledger,second.child,wallet,12,second.txHash,contract,second.executedData,[priorMismatch],second.receipt)[0]),'field_mismatch')
			const duplicateOutcome = ledger.recordChildReceiptOutcome(second.child,wallet,12,second.txHash,contract,second.executedData,[secondLog],second.receipt,
				{chainId:224422,from:wallet,to:contract,nonce:12,value:'0',data:second.executedData,hash:second.txHash})
			assert.deepEqual(duplicateOutcome.rows,[
				{eventKey:second.expected[0]!.eventKey,result:'UNPROVEN',source:'unproven',reason:'duplicate_terminal_settled'},
			])
			const durableConflict = new DatabaseSync(join(sharedDir,'cl-admission.sqlite'),{readOnly:true})
			try {
				const row = durableConflict.prepare('SELECT result,tx_hash,reason FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?')
					.get(second.child.client,second.child.paymentKey,second.expected[0]!.eventKey)
				assert.deepEqual({...row},{result:'UNPROVEN',tx_hash:second.txHash,reason:'duplicate_terminal_settled'},'confirmed conflict replaces an older diagnostic in the same durable row')
			} finally { durableConflict.close() }
			assert.equal(ledger.hasUnresolvedChildEvidence(second.child,second.txHash),true)
			assert.equal(rowReason(recordChildReceipt(ledger,second.child,wallet,12,second.txHash,contract,second.executedData,[],second.receipt)[0]),'duplicate_terminal_settled',
				'a later empty receipt cannot clear the durable conflict')
			assert.equal(duplicateOutcome.status,'evidence_conflict')
			assert.ok(duplicateOutcome.conflicts,JSON.stringify(duplicateOutcome))
			assert.deepEqual(new Set(duplicateOutcome.conflicts!.map((entry) => entry.transaction.hash)),new Set([first.txHash,second.txHash]))
			assert.ok(duplicateOutcome.conflicts!.every((entry) => entry.eventKey === first.expected[0]!.eventKey))
			assert.equal(ledger.jobStatus(first.reservation).rows[0]?.status,'PAID','the first trusted result is not overwritten')
			assert.equal(ledger.jobStatus(second.reservation).rows[0]?.status,'UNKNOWN')
			const legacyPaid = request('legacy-owner',105,1,2n), legacyPaidHash = '0x'+'a5'.repeat(32)
			const legacyDb = new DatabaseSync(join(sharedDir,'cl-admission.sqlite'))
			try {
				legacyDb.prepare("INSERT INTO requests (client,payment_key,fingerprint,state) VALUES (?,?,?,'paid')").run(legacyPaid.reservation.client,legacyPaid.reservation.paymentKey,legacyPaid.reservation.fingerprint)
				legacyDb.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(sourceKey(105,1),105,'2000000000000000000',legacyPaid.reservation.client,legacyPaid.reservation.paymentKey)
				legacyDb.prepare('INSERT INTO paid_events VALUES (?,?)').run(sourceKey(105,1),legacyPaidHash)
			} finally { legacyDb.close() }
			const replay = addGuardedJob(ledger,[{block:105,index:1,amount:2n}],'legacy-replay','0x'+'a6'.repeat(32),16)
			const replayLog = replay.logged('NodeRewardSettled',[5n,wallet,2n,replay.expected[0]!.eventKey])
			assert.equal(recordChildReceipt(ledger,replay.child,wallet,16,replay.txHash,contract,replay.executedData,[replayLog],replay.receipt)[0]?.result,'PAID',
				'old PAID plus hash without a verified Settled does not become a duplicate terminal event')
			const compatSpec = [{block:106,index:1,amount:2n}]
			const compat = addGuardedJob(ledger,compatSpec,'compat','0x'+'a3'.repeat(32),13)
			assert.throws(() => ledger.recordChildPayments(compat.child,wallet,13,compat.txHash,[compat.expected[0]!.eventKey],[],'0x1234',
				{chainId:224422,from:wallet,to:compat.call.to,nonce:13,value:'0',data:'0x1234',hash:compat.txHash}),/does not belong to this durable child/,
				'the compatibility path binds actual calldata to the durable child slice')
			ledger.recordChildPayments(compat.child,wallet,13,compat.txHash,[compat.expected[0]!.eventKey],[],compat.executedData,
				{chainId:224422,from:wallet,to:compat.call.to,nonce:13,value:'0',data:compat.executedData,hash:compat.txHash})
			const later = addGuardedJob(ledger,compatSpec,'later','0x'+'a4'.repeat(32),14)
			const laterLog = later.logged('NodeRewardSettled',[5n,wallet,2n,later.expected[0]!.eventKey])
			assert.equal(recordChildReceipt(ledger,later.child,wallet,14,later.txHash,contract,later.executedData,[laterLog],later.receipt)[0]?.result,'PAID',
				'legacy compatibility evidence is not upgraded into a strict duplicate Settled conflict')
			const silent = addGuardedJob(ledger,spec,'silent','0x'+'a5'.repeat(32),15)
			assert.deepEqual(recordChildReceipt(ledger,silent.child,wallet,15,silent.txHash,contract,silent.executedData,[],silent.receipt),[
				{eventKey:silent.expected[0]!.eventKey,result:'PAID',source:'no_event'},
			])
			// Negative control: remove the cross-request terminal Settled check; the second result becomes PAID. Removing the true-silence branch breaks this allowed A-Settled/B-silent case.
			ledger.close()
		} finally { rmSync(sharedDir,{recursive:true,force:true}) }
		// Negative control: deleting the relevant-log/duplicate/conflict/attribution guards turns a real anomaly into silent PAID.
	} finally { rmSync(dir,{recursive:true,force:true}) }
})


test('a persisted double-Settled conflict stays read-only when the next tick has no receipt', async () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-conflict-read-only-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		const ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		const specs = [{block:108,index:4,amount:2n}]
		const first = addGuardedJob(ledger,specs,'conflict-owner-a','0x'+'c1'.repeat(32),31)
		const firstLog = first.logged('NodeRewardSettled',[5n,wallet,2n,first.expected[0]!.eventKey])
		assert.equal(recordChildReceipt(ledger,first.child,wallet,31,first.txHash,contract,first.executedData,[firstLog],first.receipt)[0]?.result,'PAID')
		const secondRequest = guardedRequest(specs,'conflict-owner-b')
		ledger.acceptJob(secondRequest.reservation,secondRequest.call,secondRequest.rows)
		const second = ledger.nextJobs(10).find(({job}) => job.client === 'conflict-owner-b')!.job
		const nonce = 32
		ledger.beginSigning(second,wallet,nonce)
		const data = clChildCalldata(secondRequest.call.data,second.indexes,secondRequest.call.sources.map((row) => row.beneficiary))
		const raw = await testSigner.signTransaction({chainId:224422,nonce,to:contract,data,value:0n,gasLimit:500_000n,gasPrice:1n})
		const hash = Transaction.from(raw).hash!
		ledger.recordSigned(second,wallet,nonce,hash)
		const receipt = {hash,blockNumber:200,blockHash}
		const wrong = iface.encodeEventLog('NodeRewardSettled',[99n,wallet,2n,secondRequest.rows[0]!.eventKey])
		const makeLog = (encoded:{topics:readonly string[];data:string}) => ({address:contract,topics:encoded.topics,data:encoded.data,transactionHash:hash,blockNumber:200,blockHash,removed:false})
		assert.equal(rowReason(recordChildReceipt(ledger,second,wallet,nonce,hash,contract,data,[makeLog(wrong)],receipt)[0]),'field_mismatch')
		const journal = join(dir,'conflict-tick-journal'), now = new Date(Date.now()-61_000).toISOString()
		writeFileSync(journal,JSON.stringify({id:`224422:${wallet.toLowerCase()}:${nonce}`,client:second.client,array:'cl',chainId:224422,from:wallet,to:contract,
			data,value:'0',nonce,gasLimit:'500000',gasPrice:'1',hash,hashes:[hash],raw,status:'sent',resends:0,createdAt:now,updatedAt:now,lastSentAt:Date.now()-61_000,
			idempotencyKey:second.childId,clReservation:second})+'\n')
		const manager = new TxManager({224422:{rpcUrls:['http://127.0.0.1:1']}},new Keyring(),new AuditLog(join(dir,'audit')),{send(){}},journal,1)
		manager.setClAdmission(ledger,() => ({recheck:async()=>undefined,close:()=>undefined}),true)
		;(manager as unknown as {clStop:{withWork:(_scope:unknown,run:(work:unknown)=>Promise<unknown>)=>Promise<unknown>}}).clStop = {
			withWork:async (_scope,run) => run({}),
		}
		const provider = manager.provider(224422)
		let phase = 1, replayAttempts = 0
		const good = iface.encodeEventLog('NodeRewardSettled',[5n,wallet,2n,secondRequest.rows[0]!.eventKey])
		Object.assign(provider,{
			getTransactionReceipt:async () => phase === 2 ? null : ({status:1,hash,from:wallet,to:contract,blockNumber:200,blockHash,gasUsed:100_000n,gasPrice:1n,
				logs:phase === 0 ? [makeLog(wrong)] : [makeLog(good)],contractAddress:null}),
			getBlock:async (tag:number|string) => tag === 'finalized' ? {number:300,hash:blockHash} : {number:200,hash:blockHash},
			broadcastTransaction:async () => { replayAttempts++; return {hash} },
		})
		const tick = () => tickManager(manager)
		phase = 1
		await tick()
		const rowDb = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			const row = rowDb.prepare('SELECT result,reason,tx_hash FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?')
				.get(second.client,second.paymentKey,secondRequest.rows[0]!.eventKey)
			assert.deepEqual({...row},{result:'UNPROVEN',reason:'duplicate_terminal_settled',tx_hash:hash})
		} finally { rowDb.close() }
		const internal = manager as unknown as {trackClCancellation:()=>Promise<void>}
		let readOnlyFenceCalls = 0
		internal.trackClCancellation = async () => { readOnlyFenceCalls++ }
		phase = 2
		await tick()
		assert.equal(readOnlyFenceCalls,0,'a later missing receipt cannot resume cancellation or replay for the disputed obligation')
		assert.equal(replayAttempts,0)
		assert.equal(manager.get({client:second.client,idempotencyKey:second.childId})?.status,'sent')
		ledger.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('an untrusted conflict store alone keeps a sent child read-only when its receipt is missing', async () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-untrusted-store-fence-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		const ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		const specs = [{block:114,index:5,amount:2n}]
		const first = addGuardedJob(ledger,specs,'untrusted-fence-owner-a','0x'+'b4'.repeat(32),81)
		const firstLog = first.logged('NodeRewardSettled',[5n,wallet,2n,first.expected[0]!.eventKey])
		assert.equal(recordChildReceipt(ledger,first.child,wallet,81,first.txHash,contract,first.executedData,[firstLog],first.receipt)[0]?.result,'PAID')
		const secondRequest = guardedRequest(specs,'untrusted-fence-owner-b')
		ledger.acceptJob(secondRequest.reservation,secondRequest.call,secondRequest.rows)
		const second = ledger.nextJobs(10).find(({job}) => job.client === 'untrusted-fence-owner-b')!.job
		const nonce = 82
		ledger.beginSigning(second,wallet,nonce)
		const data = clChildCalldata(secondRequest.call.data,second.indexes,secondRequest.call.sources.map((row) => row.beneficiary))
		const raw = await testSigner.signTransaction({chainId:224422,nonce,to:contract,data,value:0n,gasLimit:500_000n,gasPrice:1n})
		const hash = Transaction.from(raw).hash!
		ledger.recordSigned(second,wallet,nonce,hash)
		const journal = join(dir,'untrusted-fence-journal'), now = new Date(Date.now()-61_000).toISOString()
		writeFileSync(journal,JSON.stringify({id:`224422:${wallet.toLowerCase()}:${nonce}`,client:second.client,array:'cl',chainId:224422,from:wallet,to:contract,
			data,value:'0',nonce,gasLimit:'500000',gasPrice:'1',hash,hashes:[hash],raw,status:'sent',resends:0,createdAt:now,updatedAt:now,lastSentAt:Date.now()-61_000,
			idempotencyKey:second.childId,clReservation:second})+'\n')
		const manager = new TxManager({224422:{rpcUrls:['http://127.0.0.1:1']}},new Keyring(),new AuditLog(join(dir,'audit')),{send(){}},journal,1)
		manager.setClAdmission(ledger,() => ({recheck:async()=>undefined,close:()=>undefined}),true)
		;(manager as unknown as {clStop:{withWork:(_scope:unknown,run:(work:unknown)=>Promise<unknown>)=>Promise<unknown>}}).clStop = {
			withWork:async (_scope,run) => run({}),
		}
		// A third child settles the same event on another transaction, which persists the conflict store. The second child never gets a receipt,
		// so the untrusted store is its only read-only obligation.
		const third = addGuardedJob(ledger,specs,'untrusted-fence-owner-c','0x'+'b5'.repeat(32),84)
		const thirdLog = third.logged('NodeRewardSettled',[5n,wallet,2n,third.expected[0]!.eventKey])
		recordChildReceipt(ledger,third.child,wallet,84,third.txHash,contract,third.executedData,[thirdLog],third.receipt)
		let replayAttempts = 0
		const provider = manager.provider(224422)
		Object.assign(provider,{
			getTransactionReceipt:async () => null,
			getBlock:async (tag:number|string) => tag === 'finalized' ? {number:300,hash:blockHash} : {number:200,hash:blockHash},
			broadcastTransaction:async () => { replayAttempts++; return {hash} },
		})
		const disputed = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try { disputed.exec('DROP TABLE cl_request_row_conflicts') } finally { disputed.close() }
		let cancellations = 0, dispatches = 0
		const internal = manager as unknown as {trackClCancellation:()=>Promise<void>;trackAfterReceipt:(...args:unknown[])=>Promise<void>}
		internal.trackClCancellation = async () => { cancellations++ }
		internal.trackAfterReceipt = async () => { dispatches++ }
		await tickManager(manager)
		assert.equal(cancellations,0,'an untrusted conflict store is a read-only fence even when the receipt is missing')
		assert.equal(dispatches,0,'an untrusted conflict store never resumes ordinary dispatch')
		assert.equal(replayAttempts,0,'the sent child is not rebroadcast while its store is untrusted')
		assert.equal(manager.get({client:second.client,idempotencyKey:second.childId})?.status,'sent')
		ledger.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('a row committed before journal failure stays read-only when the next receipt is missing', async () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-row-journal-only-obligation-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		const ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		const requestData = guardedRequest([{block:106,index:5,amount:2n}],'journal-only-obligation')
		ledger.acceptJob(requestData.reservation,requestData.call,requestData.rows)
		const child = ledger.nextJobs(10).find(({job}) => job.client === requestData.reservation.client)!.job
		const nonce = 61
		ledger.beginSigning(child,wallet,nonce)
		const data = clChildCalldata(requestData.call.data,child.indexes,requestData.call.sources.map((row) => row.beneficiary))
		const raw = await testSigner.signTransaction({chainId:224422,nonce,to:contract,data,value:0n,gasLimit:500_000n,gasPrice:1n})
		const hash = Transaction.from(raw).hash!
		ledger.recordSigned(child,wallet,nonce,hash)
		const journal = join(dir,'journal-only-tick-journal'), backup = `${journal}.before-failure`, now = new Date().toISOString()
		writeFileSync(journal,JSON.stringify({id:`224422:${wallet.toLowerCase()}:${nonce}`,client:child.client,array:'cl',chainId:224422,from:wallet,to:contract,
			data,value:'0',nonce,gasLimit:'500000',gasPrice:'1',hash,hashes:[hash],raw,status:'sent',resends:0,createdAt:now,updatedAt:now,lastSentAt:0,
			idempotencyKey:child.childId,clReservation:child})+'\n')
		const manager = new TxManager({224422:{rpcUrls:['http://127.0.0.1:1']}},new Keyring(),new AuditLog(join(dir,'journal-only-audit')),{send(){}},journal,1)
		manager.setClAdmission(ledger,() => ({recheck:async()=>undefined,close:()=>undefined}),true)
		const provider = manager.provider(224422)
		let phase:'silent'|'missing' = 'silent', cancellationAttempts = 0, dispatchAttempts = 0, broadcasts = 0
		const log = () => ({status:1,hash,from:wallet,to:contract,blockNumber:200,blockHash,gasUsed:100_000n,gasPrice:1n,logs:[],contractAddress:null})
		Object.assign(provider,{
			getTransactionReceipt:async () => phase === 'missing' ? null : log(),
			getBlock:async (tag:number|string) => tag === 'finalized' ? {number:300,hash:blockHash} : {number:200,hash:blockHash},
			broadcastTransaction:async () => { broadcasts++; return {hash} },
		})
		const internal = manager as unknown as {tick():Promise<void>;trackClCancellation:()=>Promise<void>;trackAfterReceipt:(...args:unknown[])=>Promise<void>;clStop:unknown}
		internal.trackClCancellation = async () => { cancellationAttempts++ }
		internal.trackAfterReceipt = async () => { dispatchAttempts++ }
		internal.clStop = {withWork:async (_scope:unknown,run:(work:unknown)=>Promise<void>) => run({})}
		renameSync(journal,backup)
		mkdirSync(journal)
		await internal.tick()
		const evidence = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			assert.deepEqual({...evidence.prepare('SELECT result,source,tx_hash FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?')
				.get(child.client,child.paymentKey,requestData.rows[0]!.eventKey)},{result:'PAID',source:'no_event',tx_hash:hash},
				'the trusted silent receipt committed its row before the journal save failed')
		} finally { evidence.close() }
		assert.equal(manager.get({client:child.client,idempotencyKey:child.childId})?.status,'sent','the failed journal save leaves the old journal fact unchanged')
		rmSync(journal,{recursive:true,force:true})
		renameSync(backup,journal)
		phase = 'missing'
		await internal.tick()
		assert.equal(cancellationAttempts,0,'a committed row with an unconfirmed journal is not cancelled')
		assert.equal(dispatchAttempts,0,'a committed row with an unconfirmed journal is not ordinarily redispatched')
		assert.equal(broadcasts,0,'a missing next receipt does not authorize replay')
		assert.equal(manager.get({client:child.client,idempotencyKey:child.childId})?.status,'sent')
		ledger.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('a committed PAID row with an unconfirmed journal is locked after a later cross-transaction Settled conflict', async () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-paid-journal-conflict-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		const ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		const specs = [{block:106,index:4,amount:2n}]
		const first = addGuardedJob(ledger,specs,'conflict-paid-a','0x'+'d1'.repeat(32),41)
		const firstLog = first.logged('NodeRewardSettled',[5n,wallet,2n,first.expected[0]!.eventKey])
		assert.equal(recordChildReceipt(ledger,first.child,wallet,41,first.txHash,contract,first.executedData,[firstLog],first.receipt)[0]?.result,'PAID')
		const ownerDb = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			assert.deepEqual({...ownerDb.prepare('SELECT result,source,tx_hash FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?')
				.get(first.child.client,first.child.paymentKey,first.expected[0]!.eventKey)},{result:'PAID',source:'settled',tx_hash:first.txHash})
		} finally { ownerDb.close() }
		const secondRequest = guardedRequest(specs,'conflict-paid-b')
		ledger.acceptJob(secondRequest.reservation,secondRequest.call,secondRequest.rows)
		const child = ledger.nextJobs(10).find(({job}) => job.client === 'conflict-paid-b')!.job
		const nonce = 42
		ledger.beginSigning(child,wallet,nonce)
		const data = clChildCalldata(secondRequest.call.data,child.indexes,secondRequest.call.sources.map((row) => row.beneficiary))
		const raw = await testSigner.signTransaction({chainId:224422,nonce,to:contract,data,value:0n,gasLimit:500_000n,gasPrice:1n})
		const hash = Transaction.from(raw).hash!
		ledger.recordSigned(child,wallet,nonce,hash)
		const candidateDb = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			const candidates = candidateDb.prepare(`SELECT r.client,r.payment_key,r.fingerprint,j.payload,c.child_id,c.indexes,c.wallet,c.nonce,c.hash,rr.tx_hash
				FROM cl_request_rows rr JOIN requests r USING(client,payment_key) JOIN jobs j USING(client,payment_key)
				JOIN children c ON c.client=rr.client AND c.payment_key=rr.payment_key
				WHERE rr.event_key=? AND rr.result='PAID' AND rr.source='settled' AND rr.tx_hash<>? AND c.hash=rr.tx_hash`)
				.all(first.expected[0]!.eventKey,hash)
			assert.equal(candidates.length,1,'the strict duplicate query sees the prior owned Settled transaction')
		} finally { candidateDb.close() }
		const journal = join(dir,'paid-conflict-journal'), backup = `${journal}.before-failure`, now = new Date().toISOString()
		writeFileSync(journal,JSON.stringify({id:`224422:${wallet.toLowerCase()}:${nonce}`,client:child.client,array:'cl',chainId:224422,from:wallet,to:contract,
			data,value:'0',nonce,gasLimit:'500000',gasPrice:'1',hash,hashes:[hash],raw,status:'sent',resends:0,createdAt:now,updatedAt:now,lastSentAt:0,
			idempotencyKey:child.childId,clReservation:child})+'\n')
		const manager = new TxManager({224422:{rpcUrls:['http://127.0.0.1:1']}},new Keyring(),new AuditLog(join(dir,'paid-conflict-audit')),{send(){}},journal,1)
		manager.setClAdmission(ledger,() => ({recheck:async()=>undefined,close:()=>undefined}),true)
		const trackedObservations: ClSettlementObservation[] = []
		manager.onClObservation((observation) => trackedObservations.push(observation))
		const provider = manager.provider(224422)
		let phase: 'silent'|'settled'|'missing' = 'silent', cancellationAttempts = 0, broadcasts = 0
		let ordinaryDispatchAttempts = 0
		const internal = manager as unknown as {trackClCancellation:()=>Promise<void>;trackAfterReceipt:(...args:unknown[])=>Promise<void>}
		internal.trackClCancellation = async () => { cancellationAttempts++ }
		internal.trackAfterReceipt = async () => { ordinaryDispatchAttempts++ }
		const stop = {withWork:async (_scope:unknown,run:(work:unknown)=>Promise<void>) => run({})}
		;(manager as unknown as {clStop:typeof stop}).clStop = stop
		assert.equal((manager as unknown as {isClCancellationCandidate(record:NonNullable<ReturnType<TxManager['get']>>):boolean})
			.isClCancellationCandidate(manager.get({client:child.client,idempotencyKey:child.childId})!),true)
		const secondLog = iface.encodeEventLog('NodeRewardSettled',[5n,wallet,2n,secondRequest.rows[0]!.eventKey])
		const log = {address:contract,topics:secondLog.topics,data:secondLog.data,transactionHash:hash,blockNumber:200,blockHash,removed:false}
		Object.assign(provider,{
			getTransactionReceipt:async () => phase === 'missing' ? null : ({status:1,hash,from:wallet,to:contract,blockNumber:200,blockHash,gasUsed:100_000n,gasPrice:1n,
				logs:phase === 'silent' ? [] : [log],contractAddress:null}),
			getBlock:async (tag:number|string) => tag === 'finalized' ? {number:300,hash:blockHash} : {number:200,hash:blockHash},
			broadcastTransaction:async () => { broadcasts++; return {hash} },
		})
		renameSync(journal,backup)
		mkdirSync(journal)
		phase = 'silent'
		await tickManager(manager)
		assert.equal(ledger.jobStatus(secondRequest.reservation).rows[0]?.status,'PAID','the first, journal-unconfirmed no-event observation is committed')
		assert.equal(manager.get({client:child.client,idempotencyKey:child.childId})?.status,'sent')
		rmSync(journal,{recursive:true,force:true})
		renameSync(backup,journal)
		phase = 'settled'
		await tickManager(manager)
		assert.equal(trackedObservations.at(-1)?.status,'evidence_conflict','the second transaction is classified as a confirmed conflict')
		assert.ok(trackedObservations.at(-1)?.conflicts?.length,JSON.stringify(trackedObservations.at(-1)))
		assert.equal(ledger.jobStatus(secondRequest.reservation).rows[0]?.status,'PAID','a later conflict does not overwrite the original trusted row')
		assert.equal(ledger.hasUnresolvedChildEvidence(child,hash),true,'the conflicting transaction bindings persist as a separate read-only obligation')
		const disputeDb = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			const conflictTable = disputeDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cl_request_row_conflicts'").get()
			assert.ok(conflictTable,'a confirmed cross-transaction Settled conflict is durably persisted separately from the trusted row')
			const conflict = disputeDb.prepare(`SELECT candidate_child_id,candidate_hash,candidate_transaction,prior_child_id,prior_hash,prior_transaction
				FROM cl_request_row_conflicts WHERE candidate_client=? AND candidate_payment_key=? AND event_key=?`)
				.get(child.client,child.paymentKey,secondRequest.rows[0]!.eventKey)
			assert.equal(conflict?.candidate_child_id,child.childId)
			assert.equal(conflict?.candidate_hash,hash)
			assert.equal(conflict?.prior_child_id,first.child.childId)
			assert.equal(conflict?.prior_hash,first.txHash)
			assert.equal((JSON.parse(String(conflict?.candidate_transaction)) as ClObservedTransactionIdentity).nonce,nonce)
			assert.equal((JSON.parse(String(conflict?.prior_transaction)) as ClObservedTransactionIdentity).hash,first.txHash)
		} finally { disputeDb.close() }
		phase = 'missing'
		await tickManager(manager)
		assert.equal(cancellationAttempts,0,'a confirmed conflict followed by no receipt remains read-only')
		assert.equal(ordinaryDispatchAttempts,0,'the durable dispute does not enter ordinary replay')
		phase = 'silent'
		await tickManager(manager)
		assert.equal(trackedObservations.at(-1)?.status,'evidence_conflict','the same hash cannot erase its persisted conflict with a later silent receipt')
		assert.ok(trackedObservations.every((observation) => observation.status !== 'proven' && observation.status !== 'classified'),
			'neither silent receipt publishes proven/classified after the conflict')
		assert.equal(cancellationAttempts,0,'the row never enters cancellation or replacement')
		assert.equal(ordinaryDispatchAttempts,0,'the row never enters ordinary dispatch')
		assert.equal(broadcasts,0,'the disputed row is not replayed')
		assert.equal(manager.get({client:child.client,idempotencyKey:child.childId})?.status,'sent')
		const finalDb = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			assert.deepEqual({...finalDb.prepare('SELECT result,source,tx_hash FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?')
				.get(child.client,child.paymentKey,secondRequest.rows[0]!.eventKey)},{result:'PAID',source:'no_event',tx_hash:hash},
				'the original row remains untouched after the final silent observation')
			const evidence = finalDb.prepare(`SELECT candidate_hash,prior_hash,candidate_transaction,prior_transaction FROM cl_request_row_conflicts
				WHERE candidate_client=? AND candidate_payment_key=? AND event_key=?`).get(child.client,child.paymentKey,secondRequest.rows[0]!.eventKey)
			assert.equal(evidence?.candidate_hash,hash)
			assert.equal(evidence?.prior_hash,first.txHash)
			assert.equal((JSON.parse(String(evidence?.candidate_transaction)) as ClObservedTransactionIdentity).hash,hash)
			assert.equal((JSON.parse(String(evidence?.prior_transaction)) as ClObservedTransactionIdentity).hash,first.txHash)
		} finally { finalDb.close() }
		ledger.close()
		const conflictStoreSnapshot = (path:string) => {
				const snapshot = new DatabaseSync(join(path,'cl-admission.sqlite'),{readOnly:true})
				try {
					const tables = (snapshot.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'cl_request_row_conflicts%' ORDER BY name").all() as {name:string}[]).map((row) => row.name)
					const rows = tables.includes('cl_request_row_conflicts') ? (snapshot.prepare('SELECT count(*) AS n FROM cl_request_row_conflicts').get() as {n:number}).n : null
					const seal = tables.includes('cl_request_row_conflicts_seal') ? snapshot.prepare('SELECT marker,row_count,content_hash FROM cl_request_row_conflicts_seal').all() : null
					return {tables,rows,seal}
				} finally { snapshot.close() }
			}
			const reopenedResults:{damaged:string;status:string|undefined;successful:number;cancellations:number;dispatches:number;broadcasts:number;minedSaves:number;journalStatus:string|undefined;row:unknown;storeBefore:unknown;storeAfter:unknown}[] = []
		for (const damaged of ['healthy','deleted','empty'] as const) {
			const reopenedDir = mkdtempSync(join(tmpdir(),`cl-s4-conflict-store-${damaged}-`))
			try {
				const reopenedJournal = join(reopenedDir,'journal')
				copyFileSync(join(dir,'cl-admission.sqlite'),join(reopenedDir,'cl-admission.sqlite'))
				copyFileSync(journal,reopenedJournal)
				const damageDb = new DatabaseSync(join(reopenedDir,'cl-admission.sqlite'))
				try {
					if (damaged === 'deleted') damageDb.exec('DROP TABLE cl_request_row_conflicts')
					else if (damaged === 'empty') damageDb.exec('DELETE FROM cl_request_row_conflicts')
				} finally { damageDb.close() }
				const storeBefore = conflictStoreSnapshot(reopenedDir)
				const reopenedLedger = new ClAdmission(reopenedDir,{...ledgerConfig,ledgerInstanceId:instance})
				const reopenedManager = new TxManager({224422:{rpcUrls:['http://127.0.0.1:1']}},new Keyring(),new AuditLog(join(reopenedDir,'audit')),{send(){}},reopenedJournal,1)
				reopenedManager.setClAdmission(reopenedLedger,() => ({recheck:async()=>undefined,close:()=>undefined}),true)
				const reopenedObservations: ClSettlementObservation[] = []
				reopenedManager.onClObservation((observation) => reopenedObservations.push(observation))
				const reopenedInternal = reopenedManager as unknown as {trackClCancellation:()=>Promise<void>;trackAfterReceipt:(...args:unknown[])=>Promise<void>}
				let cancellations = 0, dispatches = 0, broadcasts = 0, minedSaves = 0, phase:'missing'|'silent' = 'missing'
				reopenedInternal.trackClCancellation = async () => { cancellations++ }
				reopenedInternal.trackAfterReceipt = async () => { dispatches++ }
				const mutableManager = reopenedManager as unknown as {save(record:TxRecord,notify?:boolean):void}
				const save = mutableManager.save.bind(mutableManager)
				mutableManager.save = (record,notify) => { if (record.status === 'mined') minedSaves++; save(record,notify) }
				const reopenedProvider = reopenedManager.provider(224422)
				Object.assign(reopenedProvider,{
					getTransactionReceipt:async () => phase === 'missing' ? null : ({status:1,hash,from:wallet,to:contract,blockNumber:200,blockHash,gasUsed:100_000n,gasPrice:1n,logs:[],contractAddress:null}),
					getBlock:async (tag:number|string) => tag === 'finalized' ? {number:300,hash:blockHash} : {number:200,hash:blockHash},
					broadcastTransaction:async () => { broadcasts++; return {hash} },
				})
				await tickManager(reopenedManager)
				phase = 'silent'
				await tickManager(reopenedManager)
				const final = new DatabaseSync(join(reopenedDir,'cl-admission.sqlite'),{readOnly:true})
				let finalRow:unknown
				try { finalRow = {...final.prepare('SELECT result,source,tx_hash FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?')
					.get(child.client,child.paymentKey,secondRequest.rows[0]!.eventKey)} } finally { final.close() }
				const target = reopenedObservations.filter((observation) => observation.originalHash === hash)
				reopenedResults.push({damaged,status:target.at(-1)?.status,successful:target.filter((observation) => observation.status === 'proven' || observation.status === 'classified').length,
					cancellations,dispatches,broadcasts,minedSaves,journalStatus:reopenedManager.get({client:child.client,idempotencyKey:child.childId})?.status,row:finalRow,storeBefore,storeAfter:conflictStoreSnapshot(reopenedDir)})
				reopenedLedger.close()
			} finally { rmSync(reopenedDir,{recursive:true,force:true}) }
		}
		for (const entry of reopenedResults) assert.deepEqual(entry.storeAfter,entry.storeBefore,`${entry.damaged}: the real ticks neither repair nor recreate the reopened conflict store`)
		assert.deepEqual(reopenedResults.map(({storeBefore,storeAfter,...rest}) => rest),[
			{damaged:'healthy',status:'evidence_conflict',successful:0,cancellations:0,dispatches:0,broadcasts:0,minedSaves:0,journalStatus:'sent',row:{result:'PAID',source:'no_event',tx_hash:hash}},
			{damaged:'deleted',status:'commit_failed',successful:0,cancellations:0,dispatches:0,broadcasts:0,minedSaves:0,journalStatus:'sent',row:{result:'PAID',source:'no_event',tx_hash:hash}},
			{damaged:'empty',status:'commit_failed',successful:0,cancellations:0,dispatches:0,broadcasts:0,minedSaves:0,journalStatus:'sent',row:{result:'PAID',source:'no_event',tx_hash:hash}},
		],'a healthy reopen remains locked, while either known damaged conflict store fails closed without changing the PAID row or journal')
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('a reopened conflict store keeps a journal-unconfirmed PAID row read-only', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-reopened-conflict-lock-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		let ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		const specs = [{block:111,index:7,amount:2n}]
		const first = addGuardedJob(ledger,specs,'reopen-owner-a','0x'+'f1'.repeat(32),81)
		const firstLog = first.logged('NodeRewardSettled',[5n,wallet,2n,first.expected[0]!.eventKey])
		assert.equal(recordChildReceipt(ledger,first.child,wallet,81,first.txHash,contract,first.executedData,[firstLog],first.receipt)[0]?.result,'PAID')
		const second = addGuardedJob(ledger,specs,'reopen-owner-b','0x'+'f2'.repeat(32),82)
		const secondLog = second.logged('NodeRewardSettled',[5n,wallet,2n,second.expected[0]!.eventKey])
		const transaction = {chainId:224422,from:wallet,to:contract,nonce:82,value:'0',data:second.executedData,hash:second.txHash}
		const silent = ledger.recordChildReceiptOutcome(second.child,wallet,82,second.txHash,contract,second.executedData,[],second.receipt,transaction)
		assert.equal(silent.rows[0]?.result,'PAID','the silent terminal observation has committed the original no_event row')
		assert.equal(ledger.jobStatus(second.reservation).rows[0]?.status,'PAID')
		const disputed = ledger.recordChildReceiptOutcome(second.child,wallet,82,second.txHash,contract,second.executedData,[secondLog],second.receipt,transaction)
		assert.equal(disputed.status,'evidence_conflict','the later strict Settled conflict commits separately as an obligation')
		const before = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			assert.deepEqual({...before.prepare('SELECT result,source,tx_hash FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?')
				.get(second.child.client,second.child.paymentKey,second.expected[0]!.eventKey)},{result:'PAID',source:'no_event',tx_hash:second.txHash})
			assert.equal(before.prepare('SELECT count(*) AS n FROM cl_request_row_conflicts').get()?.n,1)
		} finally { before.close() }
		ledger.close()
		ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		const afterRestart = ledger.recordChildReceiptOutcome(second.child,wallet,82,second.txHash,contract,second.executedData,[],second.receipt,transaction)
		assert.equal(afterRestart.status,'evidence_conflict','a new ledger instance reads the persisted lock before classifying the same-hash silent receipt')
		assert.notEqual(afterRestart.status,'proven')
		assert.notEqual(afterRestart.status,'classified')
		assert.equal(ledger.jobStatus(second.reservation).rows[0]?.status,'PAID')
		const final = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			assert.deepEqual({...final.prepare('SELECT result,source,tx_hash FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?')
				.get(second.child.client,second.child.paymentKey,second.expected[0]!.eventKey)},{result:'PAID',source:'no_event',tx_hash:second.txHash})
		} finally { final.close() }
		ledger.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('a row-write failure after a confirmed conflict remains read-only until the conflict pair commits', async () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-conflict-row-write-failure-'))
	try {
		const specs = [{block:110,index:9,amount:2n}]
		const job = await setupTickJob(dir,specs)
		const ledger = job.ledger
		const first = addGuardedJob(ledger,specs,'row-failure-owner-a','0x'+'d3'.repeat(32),28)
		const firstLog = first.logged('NodeRewardSettled',[5n,wallet,2n,first.expected[0]!.eventKey])
		assert.equal(recordChildReceipt(ledger,first.child,wallet,28,first.txHash,contract,first.executedData,[firstLog],first.receipt)[0]?.result,'PAID')
		const payee = ledger.childPayees(job.child)[0]!
		const settled = job.eventLog('NodeRewardSettled',[payee.guardianId,wallet,payee.amount,payee.eventKey])
		const beforeDb = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try { assert.equal(beforeDb.prepare('SELECT result FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?').get(job.child.client,job.child.paymentKey,payee.eventKey)?.result,null) }
		finally { beforeDb.close() }
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try { db.exec(`CREATE TRIGGER fail_conflict_row_update BEFORE UPDATE OF result ON cl_request_rows WHEN OLD.client='${job.child.client}' AND OLD.payment_key='${job.child.paymentKey}' BEGIN SELECT RAISE(ABORT,'injected conflict row write failure'); END`) }
		finally { db.close() }
		const observations:ClSettlementObservation[] = []
		job.manager.onClObservation((observation) => observations.push(observation))
		const internal = job.manager as unknown as {trackClCancellation:()=>Promise<void>;trackAfterReceipt:(...args:unknown[])=>Promise<void>;save:(record:TxRecord,notify?:boolean)=>void}
		let cancellations = 0, dispatches = 0, broadcasts = 0, minedSaves = 0
		internal.trackClCancellation = async () => { cancellations++ }
		internal.trackAfterReceipt = async () => { dispatches++ }
		const save = internal.save.bind(job.manager)
		internal.save = (record,notify) => { if (record.status === 'mined') minedSaves++; save(record,notify) }
		Object.assign(job.provider,{broadcastTransaction:async () => { broadcasts++; return {hash:job.hash} }})
		await job.receipt([settled])
		await job.tick()
		assert.equal(observations.at(-1)?.status,'commit_failed','the one injected row write failure is observed as a failed commit')
		assert.ok(observations.every((observation) => observation.status !== 'proven' && observation.status !== 'classified'))
		const afterFailure = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try { assert.equal(afterFailure.prepare('SELECT result FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?').get(job.child.client,job.child.paymentKey,payee.eventKey)?.result,null) }
		finally { afterFailure.close() }
		const drop = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try { drop.exec('DROP TRIGGER fail_conflict_row_update') } finally { drop.close() }
		Object.assign(job.provider,{getTransactionReceipt:async () => null})
		await job.tick()
		assert.equal(cancellations,0,'the in-memory disputed pair blocks cancellation after the row transaction rolls back')
		assert.equal(dispatches,0,'the in-memory disputed pair blocks ordinary replay after the row transaction rolls back')
		assert.equal(broadcasts,0,'the disputed transaction is never rebroadcast')
		assert.equal(minedSaves,0,'no missing-receipt pass attempts to save mined')
		Object.assign(job.provider,{getTransactionReceipt:async () => ({status:1,hash:job.hash,from:wallet,to:contract,blockNumber:200,blockHash,gasUsed:100_000n,gasPrice:1n,logs:[],contractAddress:null})})
		await job.tick()
		assert.equal(observations.at(-1)?.status,'evidence_conflict','the same-hash silent receipt stays disputed')
		assert.equal(minedSaves,0)
		assert.ok(observations.every((observation) => observation.status !== 'proven' && observation.status !== 'classified'))
		await job.receipt([settled])
		await job.tick()
		assert.equal(observations.at(-1)?.status,'evidence_conflict','the later real Settled receipt commits the dispute rather than publishing payment success')
		assert.equal(cancellations,0)
		assert.equal(dispatches,0)
		assert.equal(broadcasts,0)
		assert.equal(minedSaves,0)
		assert.equal(job.manager.get({client:job.child.client,idempotencyKey:job.child.childId})?.status,'sent')
		const finalDb = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			assert.deepEqual({...finalDb.prepare('SELECT result,source,tx_hash,reason FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?').get(job.child.client,job.child.paymentKey,payee.eventKey)},
				{result:'UNPROVEN',source:'unproven',tx_hash:job.hash,reason:'duplicate_terminal_settled'})
			assert.equal(finalDb.prepare('SELECT count(*) AS n FROM cl_request_row_conflicts WHERE candidate_client=? AND candidate_payment_key=? AND event_key=?').get(job.child.client,job.child.paymentKey,payee.eventKey)?.n,1)
			assert.equal(finalDb.prepare('SELECT row_count FROM cl_request_row_conflicts_seal WHERE marker=1').get()?.row_count,1)
		} finally { finalDb.close() }
		ledger.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('a disputed pair is locked before its row write, and a later pair sharing its prior binding does not release it', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-shared-pending-pair-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		const ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		const specs = [{block:112,index:3,amount:2n}]
		const prior = addGuardedJob(ledger,specs,'shared-prior','0x'+'a1'.repeat(32),61)
		const eventKey = prior.expected[0]!.eventKey
		assert.equal(recordChildReceipt(ledger,prior.child,wallet,61,prior.txHash,contract,prior.executedData,[prior.logged('NodeRewardSettled',[5n,wallet,2n,eventKey])],prior.receipt)[0]?.result,'PAID')
		const locks = () => (ledger as unknown as {unpersistedConflictLocks:Set<string>}).unpersistedConflictLocks
		const candidateLock = (job: ReturnType<typeof addGuardedJob>, hash: string) =>
			`${job.child.client}\u0000${job.child.paymentKey}\u0000${job.child.childId}\u0000${hash.toLowerCase()}\u0000${eventKey.toLowerCase()}`
		const priorLock = `${prior.child.client}\u0000${prior.child.paymentKey}\u0000${prior.child.childId}\u0000${prior.txHash.toLowerCase()}\u0000${eventKey.toLowerCase()}`
		const first = addGuardedJob(ledger,specs,'shared-c1','0x'+'a2'.repeat(32),62)
		assert.equal(recordChildReceipt(ledger,first.child,wallet,62,first.txHash,contract,first.executedData,[first.logged('NodeRewardSettled',[5n,wallet,2n,eventKey])],first.receipt)[0]?.result,'UNPROVEN',
			'the first disputant commits its conflict pair against the prior owner')
		const second = addGuardedJob(ledger,specs,'shared-c2','0x'+'a3'.repeat(32),63)
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try { db.exec(`CREATE TRIGGER fail_shared_pending_row BEFORE UPDATE OF result ON cl_request_rows WHEN OLD.client='shared-c2' BEGIN SELECT RAISE(ABORT,'injected shared pending row failure'); END`) }
		finally { db.close() }
		const failed = recordChildReceipt(ledger,second.child,wallet,63,second.txHash,contract,second.executedData,[second.logged('NodeRewardSettled',[5n,wallet,2n,eventKey])],second.receipt)
		assert.equal(rowReason(failed[0]),'commit_failed','the second disputant fails its row write and rolls back')
		assert.equal(locks().has(candidateLock(second,second.txHash)),true,'the disputed candidate binding is locked before its row write, so a rollback cannot unlock it')
		assert.equal(locks().has(priorLock),true,'the prior binding of the pending pair is locked before the failed write')
		const drop = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try { drop.exec('DROP TRIGGER fail_shared_pending_row') } finally { drop.close() }
		const third = addGuardedJob(ledger,specs,'shared-c3','0x'+'a4'.repeat(32),64)
		assert.equal(rowReason(recordChildReceipt(ledger,third.child,wallet,64,third.txHash,contract,third.executedData,[third.logged('NodeRewardSettled',[5n,wallet,2n,eventKey])],third.receipt)[0]),'duplicate_terminal_settled',
			'the third pair commits against the same prior binding')
		assert.equal(locks().has(priorLock),true,'committing the third pair does not release the prior binding still held by the pending second pair')
		assert.equal(locks().has(candidateLock(second,second.txHash)),true,'the pending second pair keeps its own candidate binding')
		ledger.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('a Settled event on another proxy does not create a duplicate terminal settlement', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-other-proxy-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		const ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		const specs = [{block:107,index:1,amount:2n}], otherProxy = '0x0000000000000000000000000000000000000044'
		const first = addGuardedJob(ledger,specs,'claim','0x'+'b1'.repeat(32),31,contract)
		const second = addGuardedJob(ledger,specs,'lab','0x'+'b2'.repeat(32),32,otherProxy)
		const firstLog = first.logged('NodeRewardSettled',[5n,wallet,2n,first.expected[0]!.eventKey])
		const secondLog = second.logged('NodeRewardSettled',[5n,wallet,2n,second.expected[0]!.eventKey])
		assert.equal(recordChildReceipt(ledger,first.child,wallet,31,first.txHash,contract,first.executedData,[firstLog],first.receipt)[0]?.result,'PAID')
		assert.equal(recordChildReceipt(ledger,second.child,wallet,32,second.txHash,otherProxy,second.executedData,[secondLog],second.receipt)[0]?.result,'PAID',
			'a verified Settled on a distinct proxy is not a same-proxy duplicate')
		ledger.close()
		// Negative control: dropping the call.to equality in the strict prior-Settled query makes the second proxy falsely UNPROVEN.
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('a failed conflict append stays read-only and can persist both bindings on reobservation', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-conflict-storage-failure-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		const ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		const specs = [{block:109,index:4,amount:2n}]
		const first = addGuardedJob(ledger,specs,'storage-owner-a','0x'+'e1'.repeat(32),71)
		const firstLog = first.logged('NodeRewardSettled',[5n,wallet,2n,first.expected[0]!.eventKey])
		assert.equal(recordChildReceipt(ledger,first.child,wallet,71,first.txHash,contract,first.executedData,[firstLog],first.receipt)[0]?.result,'PAID')
		const second = addGuardedJob(ledger,specs,'storage-owner-b','0x'+'e2'.repeat(32),72)
		const secondLog = second.logged('NodeRewardSettled',[5n,wallet,2n,second.expected[0]!.eventKey])
		const originalExec = DatabaseSync.prototype.exec
		let injected = false
		DatabaseSync.prototype.exec = function(this:DatabaseSync,sql: string) {
			const result = originalExec.call(this,sql)
			if (!injected && sql.includes('CREATE TABLE IF NOT EXISTS cl_request_row_conflicts')) {
				injected = true
				originalExec.call(this,"CREATE TRIGGER fail_one_conflict_append BEFORE INSERT ON cl_request_row_conflicts BEGIN SELECT RAISE(ABORT,'conflict evidence storage unavailable'); END")
			}
			return result
		} as typeof DatabaseSync.prototype.exec
		let failed: ReturnType<ClAdmission['recordChildReceiptOutcome']>
		try {
			failed = ledger.recordChildReceiptOutcome(second.child,wallet,72,second.txHash,contract,second.executedData,[secondLog],second.receipt,
				{chainId:224422,from:wallet,to:contract,nonce:72,value:'0',data:second.executedData,hash:second.txHash})
		} finally { DatabaseSync.prototype.exec = originalExec }
		assert.equal(injected,true,'the failure is injected after the product creates its real table in the active transaction')
		assert.equal(failed!.status,'commit_failed','a storage failure does not publish a confirmed conflict as success')
		const silent = ledger.recordChildReceiptOutcome(second.child,wallet,72,second.txHash,contract,second.executedData,[],second.receipt,
			{chainId:224422,from:wallet,to:contract,nonce:72,value:'0',data:second.executedData,hash:second.txHash})
		assert.equal(silent.status,'evidence_conflict','a later silent observation remains read-only')
		assert.notEqual(silent.status,'proven')
		assert.notEqual(silent.status,'classified')
		const recovered = ledger.recordChildReceiptOutcome(second.child,wallet,72,second.txHash,contract,second.executedData,[secondLog],second.receipt,
			{chainId:224422,from:wallet,to:contract,nonce:72,value:'0',data:second.executedData,hash:second.txHash})
		assert.equal(recovered.status,'evidence_conflict','reobserved strict Settled evidence remains classified as a conflict')
		const evidence = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			const hasRows = evidence.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cl_request_row_conflicts'").get() !== undefined
			const hasSeal = evidence.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cl_request_row_conflicts_seal'").get() !== undefined
			const rowCount = hasRows ? Number(evidence.prepare('SELECT count(*) AS n FROM cl_request_row_conflicts').get()?.n) : 0
			const sealCount = hasSeal ? Number(evidence.prepare('SELECT row_count AS n FROM cl_request_row_conflicts_seal WHERE marker=1').get()?.n ?? 0) : 0
			assert.equal(rowCount,1,'reobservation persists exactly one conflict pair; an absent table is sampled as zero')
			assert.equal(sealCount,1,'the commit seal authenticates exactly one persisted pair')
		} finally { evidence.close() }
		ledger.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('another request old row evidence does not block a retry after this child\'s finalized failure', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-owner-retry-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		const ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		const old = request('old-owner',109,1,2n), paidHash = '0x'+'b7'.repeat(32), skippedHash = '0x'+'b8'.repeat(32)
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try {
			db.prepare("INSERT INTO requests (client,payment_key,fingerprint,state) VALUES (?,?,?,'paid')").run(old.reservation.client,old.reservation.paymentKey,old.reservation.fingerprint)
			db.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(sourceKey(109,1),109,'2000000000000000000',old.reservation.client,old.reservation.paymentKey)
			db.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(sourceKey(109,2),109,'3000000000000000000',old.reservation.client,old.reservation.paymentKey)
			db.prepare('INSERT INTO paid_events VALUES (?,?)').run(sourceKey(109,1),paidHash)
			db.prepare('INSERT INTO skipped_events VALUES (?,?)').run(sourceKey(109,2),skippedHash)
		} finally { db.close() }
		const job = guardedRequest([{block:109,index:1,amount:2n},{block:109,index:2,amount:3n}],'retry-client')
		ledger.acceptJob(job.reservation,job.call,job.rows)
		const child = ledger.nextJobs(10).find(({job:row}) => row.client === 'retry-client')!.job
		const hash = '0x'+'b9'.repeat(32)
		ledger.beginSigning(child,wallet,41)
		ledger.recordSigned(child,wallet,41,hash)
		ledger.recordChildReverted(child,wallet,41,hash)
		// The current-terminal predicate is true here: this child's own trusted reverted terminal is the evidence (production passes the same kind of predicate).
		ledger.acceptJob(job.reservation,job.call,job.rows,undefined,undefined,() => true)
		assert.ok(ledger.nextJobs(10).some(({job:row}) => row.client === 'retry-client' && row.childId === child.childId),
			'foreign owner PAID/SKIPPED rows do not block this request after its own trusted reverted terminal')
		ledger.close()
		// Negative control: restoring global paid_events/skipped_events lookup blocks this child's requeue.
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('a guarded receipt cannot settle against a different durable child nonce', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-wrong-child-nonce-'))
	try {
		const job = setupGuardedJob(dir,[{block:108,index:1,amount:2n}])
		const log = job.logged('NodeRewardSettled',[5n,wallet,2n,job.expected[0]!.eventKey])
		const wrongNonce = 8
		const outcome = job.ledger.recordChildReceiptOutcome(job.child,wallet,wrongNonce,job.txHash,contract,job.executedData,[log],job.receipt,
			{chainId:224422,from:wallet,to:contract,nonce:wrongNonce,value:'0',data:job.executedData,hash:job.txHash})
		assert.equal(outcome.status,'evidence_conflict')
		assert.equal(outcome.reason,'durable_child_binding_unavailable')
		assert.equal(storedRowResult(dir,job.child.client,job.child.paymentKey,job.expected[0]!.eventKey),null)
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try { assert.equal(db.prepare('SELECT nonce FROM children WHERE client=? AND payment_key=? AND child_id=?').get(job.child.client,job.child.paymentKey,job.child.childId)?.nonce,7) }
		finally { db.close() }
		job.ledger.close()
		// Negative control: removing child.nonce !== nonce accepts this candidate, classifies and commits the row.
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('overlapping sources are admitted by both entry points while same-number and nonce guards remain exact', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-overlap-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		const ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		const first = request('claim',120,4,2n), overlap = request('lab',120,4,3n)
		assert.equal(ledger.admit(first.reservation,clSourceRows(first.data,first.sources)),'queued')
		assert.equal(ledger.admit(overlap.reservation,clSourceRows(overlap.data,overlap.sources)),'queued')
		const guarded = (client: string, amount: bigint) => {
			const data = iface.encodeFunctionData('settleNodeRewardsGuarded',[[5n],[amount],[sourceKey(120,4)],[wallet]])
			const source = [{blockNumber:120,withdrawalIndex:4,beneficiary:wallet}]
			const parsed = clJobSourceRows(data,source), call = {array:'cl',to:contract,data,sources:parsed.sources}
			return {reservation:{client,paymentKey:'vdr-settle:'+keccak256(data),fingerprint:clJobFingerprint(call)},call,rows:parsed.rows}
		}
		const jobA = guarded('claim',4n), jobB = guarded('lab',5n)
		const nonce = {nonce:'0x'+'01'.repeat(16),signedAt:Date.now(),generation:'g1'}
		ledger.acceptJob(jobA.reservation,jobA.call,jobA.rows,undefined,nonce)
		ledger.acceptJob(jobB.reservation,jobB.call,jobB.rows)
		ledger.acceptJob(jobA.reservation,jobA.call,jobA.rows,undefined,{...nonce,nonce:'0x'+'02'.repeat(16)})
		assert.equal(ledger.queuedChildCount(),2,'same-number retry is idempotent; independent overlapping request gets one child')
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n,0,'runtime admission no longer writes the global event-key table')
			assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cl_request_rows').get()?.n,4,'all four requests own isolated row records')
		} finally { db.close() }
		const before = ledger.queuedChildCount()
		ledger.startPreflight({client:'claim',paymentKey:'preflight:overlap',fingerprint:'0x'+'01'.repeat(32)},clSourceRows(first.data,first.sources))
		assert.equal(ledger.queuedChildCount(),before,'preflight still creates no child')
		assert.throws(() => ledger.acceptJob({...jobA.reservation,fingerprint:'0x'+'ff'.repeat(32)},jobA.call,jobA.rows),/different request/)
		assert.throws(() => ledger.acceptJob({...jobB.reservation,paymentKey:'vdr-settle:second-content'},jobB.call,jobB.rows,undefined,nonce),/nonce.*used/i)
		// Negative control: restoring a global events primary-key check rejects the second accepted source; removing fingerprint/nonce guards admits both attacks.
		ledger.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})


test('a bound legacy floor remains validated as identity but no longer rejects an earlier source block', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-floor-'))
	try {
		initializeClAdmission(dir,ledgerConfig)
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try { db.exec('ALTER TABLE identity DROP COLUMN instance_id; ALTER TABLE identity DROP COLUMN legacy_floor; ALTER TABLE identity DROP COLUMN provisioning_state; UPDATE identity SET first_block=100; DROP TABLE migration_checkpoint; DROP TABLE blocked_sources; DROP TABLE migrated_holds; DROP TABLE request_nonces; DROP TABLE skipped_events;') }
		finally { db.close() }
		const config = {ledgerId:ledgerConfig.ledgerId,firstSourceBlock:100}
		const instance = bindClAdmissionInstance(dir,config)
		const ledger = new ClAdmission(dir,{ledgerId:config.ledgerId,ledgerInstanceId:instance})
		const earlier = request('claim',99,8,1n)
		assert.equal(ledger.admit(earlier.reservation,clSourceRows(earlier.data,earlier.sources)),'queued')
		assert.throws(() => new ClAdmission(dir,{ledgerId:config.ledgerId,ledgerInstanceId:'00000000-0000-4000-8000-000000000000'}),/identity/)
		// Negative control: reusing the still-validated identity.legacy_floor as an admission threshold rejects block 99.
		ledger.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})


test('an imported blocked source remains recorded while its block can be admitted under a different request', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-blocked-'))
	try {
		const ledgerId = 'c'.repeat(32), config = {ledgerId,firstSourceBlock:100}
		const instance = initializeClAdmission(dir,{ledgerId},'import-pending')
		const source = Buffer.from(JSON.stringify({v:1,...config,blockedBlocks:[103],rows:[{
			client:'legacy-lab',paymentKey:'legacy:held',fingerprint:'0x'+'11'.repeat(32),blockNumber:100,withdrawalIndex:1,
			eventKey:sourceKey(100,1),amount:'1000000000000000000',status:'held',
		}]}))
		const checkpointSha256 = createHash('sha256').update(source).digest('hex')
		const importer = new ClAdmission(dir,{ledgerId,ledgerInstanceId:instance},'import')
		try { importer.importCheckpoint({...config,checkpointSha256},source) } finally { importer.close() }
		const runtime = new ClAdmission(dir,{ledgerId,ledgerInstanceId:instance})
		const candidate = guardedRequest([{block:103,index:2,amount:1n}],'claim')
		runtime.acceptJob(candidate.reservation,candidate.call,candidate.rows)
		assert.equal(runtime.queuedChildCount(),1)
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try { assert.ok(db.prepare('SELECT 1 FROM blocked_sources WHERE block_number=103').get()) } finally { db.close() }
		// Negative control: restoring the blocked_sources lookup in checkRows rejects this exact block-103 request.
		runtime.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})


test('runtime adds the row table to an old ledger, preserves owner-scoped history, and commits a new result atomically', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-old-ledger-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		const old = request('legacy-lab',150,1,2n), oldHash = '0x'+'dd'.repeat(32)
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try {
			db.prepare("INSERT INTO requests (client,payment_key,fingerprint,state) VALUES (?,?,?,'paid')").run(old.reservation.client,old.reservation.paymentKey,old.reservation.fingerprint)
			db.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(sourceKey(150,1),150,'2000000000000000000',old.reservation.client,old.reservation.paymentKey)
			db.prepare('INSERT INTO paid_events VALUES (?,?)').run(sourceKey(150,1),oldHash)
			db.exec('DROP TABLE cl_request_rows; DROP TABLE cl_request_rows_migration')
		} finally { db.close() }
		const ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		assert.equal(ledger.jobStatus(old.reservation).rows[0]?.txHash,oldHash,'old PAID evidence remains attached to its original request')
		const current = request('claim',151,1,3n)
		ledger.admit(current.reservation,clSourceRows(current.data,current.sources))
		ledger.beginSigning(current.reservation,wallet,8)
		const currentHash = '0x'+'ee'.repeat(32)
		ledger.recordSigned(current.reservation,wallet,8,currentHash)
		const fault = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try { fault.exec(`CREATE TRIGGER fail_parent_paid BEFORE UPDATE OF state ON requests WHEN NEW.client='claim' AND NEW.payment_key='${current.reservation.paymentKey}' BEGIN SELECT RAISE(ABORT,'test atomicity'); END`) }
		finally { fault.close() }
		assert.throws(() => ledger.recordPaid(current.reservation,wallet,8,currentHash),/retry status is unknown/)
		const rolledBack = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			assert.equal(rolledBack.prepare('SELECT result FROM cl_request_rows WHERE client=? AND payment_key=?').get('claim',current.reservation.paymentKey)?.result,null)
			assert.equal(rolledBack.prepare('SELECT state FROM requests WHERE client=? AND payment_key=?').get('claim',current.reservation.paymentKey)?.state,'signed')
		} finally { rolledBack.close() }
		const removeFault = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try { removeFault.exec('DROP TRIGGER fail_parent_paid') } finally { removeFault.close() }
		ledger.recordPaid(current.reservation,wallet,8,currentHash)
		assert.deepEqual(ledger.jobStatus(current.reservation),{status:'SETTLED',rows:[{eventKey:sourceKey(151,1),status:'PAID',txHash:currentHash}]})
		ledger.close()
		const reopened = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		assert.equal(reopened.jobStatus(old.reservation).rows[0]?.txHash,oldHash)
		assert.equal(reopened.jobStatus(current.reservation).rows[0]?.txHash,currentHash)
		// Negative controls: disabling startup DDL loses the row table; stopping old-evidence fallback loses oldHash; separating row and parent writes permits half-commit.
		reopened.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('an observed old no-child receipt writes owner rows with its terminal parent, and same-parent new evidence does not mask old PAID', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-legacy-inflight-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		const inflight = request('legacy-lab',160,1,2n), oldHash = '0x'+'ab'.repeat(32)
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try {
			db.prepare("INSERT INTO requests (client,payment_key,fingerprint,state,wallet,nonce,hash) VALUES (?,?,?,'signed',?,?,?)")
				.run(inflight.reservation.client,inflight.reservation.paymentKey,inflight.reservation.fingerprint,wallet.toLowerCase(),19,oldHash)
			db.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(sourceKey(160,1),160,'2000000000000000000',inflight.reservation.client,inflight.reservation.paymentKey)
			db.exec('DROP TABLE cl_request_rows; DROP TABLE cl_request_rows_migration')
		} finally { db.close() }
		const ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		assert.throws(() => ledger.recordPaid(inflight.reservation,wallet,19,'0x'+'ac'.repeat(32)),/conflicts with its durable claim hash/,
			'an old no-child receipt cannot rebind a parent with a different durable payment hash')
		assert.equal(ledger.jobStatus(inflight.reservation).rows[0]?.status,'UNKNOWN','a conflicting hash leaves its old owner rows unproven')
		ledger.recordPaid(inflight.reservation,wallet,19,oldHash)
		assert.deepEqual(ledger.jobStatus(inflight.reservation),{status:'SETTLED',rows:[{eventKey:sourceKey(160,1),status:'PAID',txHash:oldHash}]})
		ledger.close()

		const mixedDir = mkdtempSync(join(dir,'mixed-'))
		const mixedInstance = initializeClAdmission(mixedDir,ledgerConfig)
		const mixedLedger = new ClAdmission(mixedDir,{...ledgerConfig,ledgerInstanceId:mixedInstance})
		const mixed = guardedRequest([{block:161,index:1,amount:2n},{block:161,index:2,amount:2n}],'claim')
		mixedLedger.acceptJob(mixed.reservation,mixed.call,mixed.rows)
		const firstKey = mixed.rows[0]!.eventKey, secondKey = mixed.rows[1]!.eventKey, priorHash = '0x'+'cd'.repeat(32), currentHash = '0x'+'ef'.repeat(32)
		const evidenceDb = new DatabaseSync(join(mixedDir,'cl-admission.sqlite'))
		try {
			evidenceDb.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(firstKey,161,'2000000000000000000',mixed.reservation.client,mixed.reservation.paymentKey)
			evidenceDb.prepare('INSERT INTO paid_events VALUES (?,?)').run(firstKey,priorHash)
			evidenceDb.prepare("UPDATE cl_request_rows SET result='UNPROVEN',source='unproven',tx_hash=?,reason='field_mismatch' WHERE client=? AND payment_key=? AND event_key=?")
				.run(currentHash,mixed.reservation.client,mixed.reservation.paymentKey,firstKey)
			evidenceDb.prepare("UPDATE cl_request_rows SET result='PAID',source='no_event',tx_hash=? WHERE client=? AND payment_key=? AND event_key=?")
				.run(currentHash,mixed.reservation.client,mixed.reservation.paymentKey,secondKey)
		} finally { evidenceDb.close() }
		const status = mixedLedger.jobStatus(mixed.reservation)
		assert.equal(status.rows.find((row) => row.eventKey === firstKey)?.txHash,priorHash,'old owner PAID survives a conflicting local UNPROVEN row')
		assert.equal(status.rows.find((row) => row.eventKey === secondKey)?.txHash,currentHash,'same-parent new row evidence is retained beside old history')
		assert.equal(status.status,'SETTLED')
		mixedLedger.close()
		// Negative control: local UNPROVEN priority over the owner-scoped old PAID row hides priorHash; omitting old in-flight row insertion loses the current terminal evidence.
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('real tick completes an old in-flight no-child receipt into its original owner rows', async () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-old-tick-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		const old = request('legacy-lab',159,1,2n)
		const raw = await testSigner.signTransaction({chainId:224422,nonce:21,to:contract,data:old.data,value:0n,gasLimit:500_000n,gasPrice:1n})
		const hash = Transaction.from(raw).hash!
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try {
			db.prepare("INSERT INTO requests (client,payment_key,fingerprint,state,wallet,nonce,hash) VALUES (?,?,?,'signed',?,?,?)")
				.run(old.reservation.client,old.reservation.paymentKey,old.reservation.fingerprint,wallet.toLowerCase(),21,hash)
			db.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(sourceKey(159,1),159,'2',old.reservation.client,old.reservation.paymentKey)
			db.exec('DROP TABLE cl_request_rows; DROP TABLE cl_request_rows_migration')
		} finally { db.close() }
		const ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		const journal = join(dir,'old-tick-journal'), now = new Date().toISOString()
		writeFileSync(journal,JSON.stringify({id:`224422:${wallet.toLowerCase()}:21`,client:'legacy-lab',array:'cl',chainId:224422,from:wallet,to:contract,
			data:old.data,value:'0',nonce:21,gasLimit:'500000',gasPrice:'1',hash,hashes:[hash],raw,status:'sent',resends:0,createdAt:now,updatedAt:now,lastSentAt:0,
			idempotencyKey:old.reservation.paymentKey,clReservation:old.reservation})+'\n')
		const manager = new TxManager({224422:{rpcUrls:['http://127.0.0.1:1']}},new Keyring(),new AuditLog(join(dir,'audit')),{send(){}},journal,1)
		manager.setClAdmission(ledger,() => ({recheck:async()=>undefined,close:()=>undefined}),true)
		const provider = manager.provider(224422)
		const encoded = iface.encodeEventLog('NodeRewardSettled',[5n,wallet,2n,sourceKey(159,1)])
		const log = {address:contract,topics:encoded.topics,data:encoded.data,transactionHash:hash,blockNumber:200,blockHash,removed:false}
		Object.assign(provider,{
			getTransactionReceipt:async () => ({status:1,hash,from:wallet,to:contract,blockNumber:200,blockHash,gasUsed:100_000n,gasPrice:1n,logs:[log],contractAddress:null}),
			getBlock:async (tag:number|string) => tag === 'finalized' ? {number:300,hash:blockHash} : {number:200,hash:blockHash},
		})
		await tickManager(manager)
		assert.deepEqual(ledger.jobStatus(old.reservation),{status:'SETTLED',rows:[{eventKey:sourceKey(159,1),status:'PAID',txHash:hash}]})
		ledger.close()
		const removeRows = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try { removeRows.exec('DROP TABLE cl_request_rows') } finally { removeRows.close() }
		assert.throws(() => new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance}),/S4 ledger has writes.*row evidence table is missing/i,
			'the durable marker detects deletion even when legacy event outcomes are incomplete')
		// Negative controls: removing the old-owner row insertion loses the first result; removing the durable migration marker lets a deleted row table be recreated.
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('real tick checks legacy no-child bindings before proof routing and preserves journal-only mined compatibility', async () => {
	const root = mkdtempSync(join(tmpdir(),'cl-s4-legacy-binding-matrix-'))
	try {
		const wrongNonce = await setupLegacyTick(mkdtempSync(join(root,'wrong-nonce-')),{parentNonce:26})
		await wrongNonce.tick()
		assert.equal(wrongNonce.manager.get({client:wrongNonce.old.reservation.client,idempotencyKey:wrongNonce.old.reservation.paymentKey})?.status,'sent',
			'a valid signed raw with a nonce different from the durable no-child claim cannot become mined')
		assert.equal(wrongNonce.ledger.jobStatus(wrongNonce.old.reservation).rows[0]?.status,'UNKNOWN')
		wrongNonce.ledger.close()

		const rawNonceMismatch = await setupLegacyTick(mkdtempSync(join(root,'raw-nonce-journal-mismatch-')),{signedNonce:28})
		await rawNonceMismatch.tick()
		assert.equal(rawNonceMismatch.manager.get({client:rawNonceMismatch.old.reservation.client,idempotencyKey:rawNonceMismatch.old.reservation.paymentKey})?.status,'sent')
		assert.equal(rawNonceMismatch.receiptReads(),0,'a raw nonce that differs from the journal is rejected before receipt reads')
		assert.equal(rawNonceMismatch.bindingReads(),0,'the mismatch is rejected before persistent proof binding is consulted')
		rawNonceMismatch.ledger.close()

		const hashMismatch = await setupLegacyTick(mkdtempSync(join(root,'hash-mismatch-')),{parentHash:'0x'+'ab'.repeat(32),logs:[]})
		await hashMismatch.tick()
		assert.equal(hashMismatch.manager.get({client:hashMismatch.old.reservation.client,idempotencyKey:hashMismatch.old.reservation.paymentKey})?.status,'sent',
			'a persistent original hash A cannot be rebound to the receipt candidate B even when B has no logs')
		assert.equal(hashMismatch.ledger.jobStatus(hashMismatch.old.reservation).rows[0]?.status,'UNKNOWN')
		hashMismatch.ledger.close()

		const noRowProof = await setupLegacyTick(mkdtempSync(join(root,'bound-no-row-proof-')),{logs:[]})
		await noRowProof.tick()
		assert.equal(noRowProof.manager.get({client:noRowProof.old.reservation.client,idempotencyKey:noRowProof.old.reservation.paymentKey})?.status,'mined',
			'a correct durable binding keeps the legacy journal-only mined close when old event logs cannot prove rows')
		assert.equal(noRowProof.ledger.jobStatus(noRowProof.old.reservation).rows[0]?.status,'UNKNOWN',
			'journal-only mined never fabricates PAID or SETTLED row evidence')
		noRowProof.ledger.close()
	} finally { rmSync(root,{recursive:true,force:true}) }
})

test('a signed legacy parent is classified from its rows and its request record stays exactly as it was', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-signed-legacy-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		const signedLegacy = request('signed-legacy',170,1,2n), durableHash = '0x'+'d1'.repeat(32)
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try {
			db.prepare("INSERT INTO requests (client,payment_key,fingerprint,state,wallet,nonce,hash) VALUES (?,?,?,'signed',?,?,?)")
				.run(signedLegacy.reservation.client,signedLegacy.reservation.paymentKey,signedLegacy.reservation.fingerprint,wallet.toLowerCase(),23,durableHash)
			db.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(sourceKey(170,1),170,'2000000000000000000',signedLegacy.reservation.client,signedLegacy.reservation.paymentKey)
		} finally { db.close() }
		const ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		const answer = { status: 'HELD', rows: [{ eventKey: sourceKey(170,1), status: 'UNKNOWN' }] }
		assert.deepEqual(ledger.jobStatus(signedLegacy.reservation), answer, 'a signed legacy parent is not answered PENDING while its row lacks proof')
		assert.deepEqual(ledger.jobStatus(signedLegacy.reservation), answer, 'the status read is repeatable')
		ledger.close()
		const after = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try {
			const row = after.prepare('SELECT state,wallet,nonce,hash FROM requests WHERE client=? AND payment_key=?')
				.get(signedLegacy.reservation.client,signedLegacy.reservation.paymentKey) as Record<string, unknown>
			assert.deepEqual({...row},{state:'signed',wallet:wallet.toLowerCase(),nonce:23,hash:durableHash},'the read leaves the signed record, its wallet, nonce and durable hash unchanged')
		} finally { after.close() }
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('a paid parent with both a paid and a skipped proof for one event is not answered SETTLED from its parent state', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-paid-skipped-'))
	try {
		const instance = initializeClAdmission(dir,ledgerConfig)
		const divergent = request('paid-and-skipped',171,1,2n), paidHash = '0x'+'e1'.repeat(32), skippedHash = '0x'+'e2'.repeat(32)
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try {
			db.prepare("INSERT INTO requests (client,payment_key,fingerprint,state,hash) VALUES (?,?,?,'paid',?)")
				.run(divergent.reservation.client,divergent.reservation.paymentKey,divergent.reservation.fingerprint,paidHash)
			db.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(sourceKey(171,1),171,'2000000000000000000',divergent.reservation.client,divergent.reservation.paymentKey)
			db.prepare('INSERT INTO paid_events VALUES (?,?)').run(sourceKey(171,1),paidHash)
			db.prepare('INSERT INTO skipped_events VALUES (?,?)').run(sourceKey(171,1),skippedHash)
		} finally { db.close() }
		const ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
		assert.deepEqual(ledger.jobStatus(divergent.reservation),{status:'HELD',rows:[{eventKey:sourceKey(171,1),status:'UNKNOWN',txHash:paidHash}]},
			'a paid parent whose one event has both a paid and a skipped proof is classified row by row')
		ledger.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('row-table upgrade verifies the composite foreign key and fails closed on missing S4 evidence', () => {
	const malformedDir = mkdtempSync(join(tmpdir(),'cl-s4-bad-row-fk-'))
	try {
		const instance = initializeClAdmission(malformedDir,ledgerConfig)
		const db = new DatabaseSync(join(malformedDir,'cl-admission.sqlite'))
		try {
			db.exec(`DROP TABLE cl_request_rows;
				CREATE TABLE cl_request_rows (client TEXT NOT NULL,payment_key TEXT NOT NULL,event_key TEXT NOT NULL,block_number INTEGER NOT NULL,amount TEXT NOT NULL,
					result TEXT CHECK(result IN ('PAID','SKIPPED','UNPROVEN')),source TEXT,tx_hash TEXT,reason TEXT,PRIMARY KEY(client,payment_key,event_key),
					FOREIGN KEY(client) REFERENCES requests(client),FOREIGN KEY(payment_key) REFERENCES requests(payment_key))`)
		} finally { db.close() }
		assert.throws(() => new ClAdmission(malformedDir,{...ledgerConfig,ledgerInstanceId:instance}),/composite ownership foreign key/i)
	} finally { rmSync(malformedDir,{recursive:true,force:true}) }

	const evidenceDir = mkdtempSync(join(tmpdir(),'cl-s4-row-evidence-missing-'))
	try {
		const instance = initializeClAdmission(evidenceDir,ledgerConfig)
		const ledger = new ClAdmission(evidenceDir,{...ledgerConfig,ledgerInstanceId:instance})
		const job = guardedRequest([{block:163,index:1,amount:1n}],'claim')
		ledger.acceptJob(job.reservation,job.call,job.rows)
		ledger.close()
		const db = new DatabaseSync(join(evidenceDir,'cl-admission.sqlite'))
		try { db.exec('DROP TABLE cl_request_rows') } finally { db.close() }
		assert.throws(() => new ClAdmission(evidenceDir,{...ledgerConfig,ledgerInstanceId:instance}),/S4 ledger has writes.*missing/i)
	} finally { rmSync(evidenceDir,{recursive:true,force:true}) }
	// Negative controls: split composite FK groups are rejected, and removing the S4-write trace guard accepts an empty replacement table.
})

async function setupTickJob(dir: string, specs: readonly {block:number;index:number;amount:bigint}[], options: {
	receiptStatus?: 0 | 1; finalizedNumber?: number; signedChainId?: number; signedNonce?: number; signedFromWrong?: boolean; signedTo?: string; signedData?: string;
	receiptHash?: string; receiptFrom?: string; receiptTo?: string; canonicalHash?: string; canonicalUnavailable?: boolean; canonicalReadFailure?: boolean; journalUntrusted?: boolean; splitFirst?: boolean
} = {}) {
	const instance = initializeClAdmission(dir,ledgerConfig)
	const ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
	const requestData = guardedRequest(specs,'claim-tick')
	ledger.acceptJob(requestData.reservation,requestData.call,requestData.rows)
	let child = ledger.nextJobs(10)[0]!.job
	if (options.splitFirst) {
		ledger.partitionChild(child,[child.indexes[0]!],child.indexes.slice(1,2),child.indexes.slice(2))
		child = ledger.nextJobs(10)[0]!.job
	}
	const nonce = 27
	ledger.beginSigning(child,wallet,nonce)
	const executedData = clChildCalldata(requestData.call.data,child.indexes,requestData.call.sources.map((row) => row.beneficiary))
	const signedData = options.signedData ?? executedData
	const signedTo = options.signedTo ?? contract
	const signingKey = options.signedFromWrong ? Wallet.createRandom() : testSigner
	const raw = await signingKey.signTransaction({chainId:options.signedChainId ?? 224422,nonce:options.signedNonce ?? nonce,to:signedTo,data:signedData,value:0n,gasLimit:500_000n,gasPrice:1n})
	const hash = Transaction.from(raw).hash!
	ledger.recordSigned(child,wallet,nonce,hash)
	const journal = join(dir,'tick-journal')
	const now = new Date().toISOString()
	writeFileSync(journal,JSON.stringify({id:`224422:${wallet.toLowerCase()}:${nonce}`,client:'claim-tick',array:'cl',chainId:224422,from:wallet,to:contract,
		data:executedData,value:'0',nonce,gasLimit:'500000',gasPrice:'1',hash,hashes:[hash],raw,status:'sent',resends:0,createdAt:now,updatedAt:now,lastSentAt:0,
		idempotencyKey:child.childId,clReservation:child})+'\n')
	if (options.journalUntrusted) writeFileSync(`${journal}.cl-fence-unknown`,'{"type":"cl_fence_unknown"}\n')
	const auditPath = join(dir,'audit')
	const manager = new TxManager({224422:{rpcUrls:['http://127.0.0.1:1']}},new Keyring(),new AuditLog(auditPath),{send(){}},journal,1)
	manager.setClAdmission(ledger,() => ({recheck:async()=>undefined,close:()=>undefined}),true)
	const provider = manager.provider(224422)
	let providerReads = 0
	const block = {number:200,hash:blockHash}
	Object.assign(provider,{
		getTransactionReceipt:async (candidate:string) => { providerReads++; return candidate.toLowerCase() === hash.toLowerCase() ? {
			status:options.receiptStatus ?? 1,hash:options.receiptHash ?? hash,from:options.receiptFrom ?? wallet,to:options.receiptTo ?? contract,
			blockNumber:200,blockHash,gasUsed:100_000n,gasPrice:1n,logs:[],contractAddress:null,
		} as unknown as TransactionReceipt : null },
		getBlock:async (tag:number|string) => {
			providerReads++
			if (tag === 'finalized') return {number:options.finalizedNumber ?? 300,hash:blockHash}
			if (options.canonicalReadFailure) throw new Error('canonical block read failed')
			if (options.canonicalUnavailable) return null
			return {number:200,hash:options.canonicalHash ?? block.hash}
		},
	})
	const eventLog = (name:string,args:readonly unknown[]) => {
		const encoded = iface.encodeEventLog(name,args)
		return {address:contract,topics:encoded.topics,data:encoded.data,transactionHash:hash,blockNumber:200,blockHash,removed:false}
	}
	const receipt = async (logs: readonly unknown[] = []) => {
		Object.assign(provider,{getTransactionReceipt:async (candidate:string) => { providerReads++; return candidate.toLowerCase() === hash.toLowerCase() ? {
			status:options.receiptStatus ?? 1,hash:options.receiptHash ?? hash,from:options.receiptFrom ?? wallet,to:options.receiptTo ?? contract,
			blockNumber:200,blockHash,gasUsed:100_000n,gasPrice:1n,logs,contractAddress:null,
		} as unknown as TransactionReceipt : null }})
	}
	return {ledger,manager,provider,child,requestData,executedData,hash,nonce,eventLog,receipt,auditPath,tick:() => tickManager(manager),
		reads:() => providerReads}
}

async function setupLegacyTick(dir:string, options:{parentNonce?:number;parentHash?:string;signedNonce?:number;logs?:readonly unknown[]} = {}) {
	const instance = initializeClAdmission(dir,ledgerConfig)
	const ledger = new ClAdmission(dir,{...ledgerConfig,ledgerInstanceId:instance})
	const old = request('legacy-tick',190,1,2n), nonce = 27
	const raw = await testSigner.signTransaction({chainId:224422,nonce:options.signedNonce ?? nonce,to:contract,data:old.data,value:0n,gasLimit:500_000n,gasPrice:1n})
	const hash = Transaction.from(raw).hash!
	const durableHash = options.parentHash ?? hash
	const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
	try {
		db.prepare("INSERT INTO requests (client,payment_key,fingerprint,state,wallet,nonce,hash) VALUES (?,?,?,'signed',?,?,?)")
			.run(old.reservation.client,old.reservation.paymentKey,old.reservation.fingerprint,wallet.toLowerCase(),options.parentNonce ?? nonce,durableHash)
		db.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(sourceKey(190,1),190,'2',old.reservation.client,old.reservation.paymentKey)
	} finally { db.close() }
	const journal = join(dir,'legacy-tick-journal'), now = new Date().toISOString()
	writeFileSync(journal,JSON.stringify({id:`224422:${wallet.toLowerCase()}:${nonce}`,client:old.reservation.client,array:'cl',chainId:224422,from:wallet,to:contract,
		data:old.data,value:'0',nonce,gasLimit:'500000',gasPrice:'1',hash,hashes:[hash],raw,status:'sent',resends:0,createdAt:now,updatedAt:now,lastSentAt:0,
		idempotencyKey:old.reservation.paymentKey,clReservation:old.reservation})+'\n')
	const manager = new TxManager({224422:{rpcUrls:['http://127.0.0.1:1']}},new Keyring(),new AuditLog(join(dir,'audit')),{send(){}},journal,1)
	manager.setClAdmission(ledger,() => ({recheck:async()=>undefined,close:()=>undefined}),true)
	const provider = manager.provider(224422)
	let receiptReads = 0, bindingReads = 0
	const originalBinding = ledger.legacyReceiptBinding.bind(ledger)
	ledger.legacyReceiptBinding = (...args) => { bindingReads++; return originalBinding(...args) }
	const encoded = iface.encodeEventLog('NodeRewardSettled',[5n,wallet,2n,sourceKey(190,1)])
	const log = {address:contract,topics:encoded.topics,data:encoded.data,transactionHash:hash,blockNumber:200,blockHash,removed:false}
	Object.assign(provider,{
		getTransactionReceipt:async () => { receiptReads++; return {status:1,hash,from:wallet,to:contract,blockNumber:200,blockHash,gasUsed:100_000n,gasPrice:1n,logs:options.logs ?? [log],contractAddress:null} },
		getBlock:async (tag:number|string) => tag === 'finalized' ? {number:300,hash:blockHash} : {number:200,hash:blockHash},
	})
	return {ledger,manager,old,hash,receiptReads:() => receiptReads,bindingReads:() => bindingReads,tick:() => tickManager(manager)}
}

test('a trustworthy same-hash observation repairs UNPROVEN, while an alternate hash cannot rebind it and proven notifies after journal save', async () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-same-hash-recovery-'))
	try {
		const job = await setupTickJob(dir,[{block:168,index:1,amount:2n}])
		const expected = job.ledger.childPayees(job.child)[0]!
		const malformed = job.eventLog('NodeRewardSettled',[99n,wallet,expected.amount,expected.eventKey])
		await job.receipt([malformed])
		const observed: unknown[] = []
		const callbackSnapshots: {state:string|undefined;journalStatus:string;count:number;observation:unknown}[] = []
		let notificationCount = 0
		job.manager.onClObservation((row) => {
			notificationCount++
			const journalLines = readFileSync(join(dir,'tick-journal'),'utf8').trim().split('\n')
			const latestJournal = JSON.parse(journalLines.at(-1)!) as {status:string}
			callbackSnapshots.push({state:job.manager.get({client:job.child.client,idempotencyKey:job.child.childId})?.status,
				journalStatus:latestJournal.status,count:notificationCount,observation:row})
			observed.push(row)
		})
		await job.tick()
		assert.equal(storedRowResult(dir,job.child.client,job.child.paymentKey,expected.eventKey),'UNPROVEN')
		assert.equal(job.manager.get({client:job.child.client,idempotencyKey:job.child.childId})?.status,'sent',
			'an evidence conflict remains outside ordinary mined cleanup')
		const otherHash = '0x'+'ff'.repeat(32)
		const alternate = job.ledger.recordChildReceiptOutcome(job.child,wallet,job.nonce,otherHash,contract,job.executedData,[],
			{hash:otherHash,blockNumber:200,blockHash},{chainId:224422,from:wallet,to:contract,nonce:job.nonce,value:'0',data:job.executedData,hash:otherHash},
			{recordId:`224422:${wallet.toLowerCase()}:${job.nonce}`,originalHash:job.hash,signedByProcess:false})
		assert.equal(alternate.status,'evidence_conflict','an alternate hash cannot reopen or overwrite a prior unproven result')
		const preserved = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			const row = preserved.prepare('SELECT result,tx_hash FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?').get(job.child.client,job.child.paymentKey,expected.eventKey)
			assert.equal(row?.result,'UNPROVEN')
			assert.equal(row?.tx_hash,job.hash,'an alternate hash cannot rebind the row')
		} finally { preserved.close() }
		const settled = job.eventLog('NodeRewardSettled',[expected.guardianId,wallet,expected.amount,expected.eventKey])
		await job.receipt([settled])
		await job.tick()
		assert.equal(job.ledger.jobStatus(job.child).rows[0]?.status,'PAID','the same fully verified transaction may improve its UNPROVEN row')
		const proven = observed.map((row) => row as {status?:string;recordId?:string;originalHash?:string;signedByProcess?:boolean})
			.find((row) => row.status === 'proven')
		assert.equal(proven?.recordId,`224422:${wallet.toLowerCase()}:${job.nonce}`)
		assert.equal(proven?.originalHash,job.hash)
		assert.equal(proven?.signedByProcess,false,'a signed record loaded from the journal is not mislabeled as signed in this process')
		const provenSnapshot = callbackSnapshots.find((row) => (row.observation as {status?:string}).status === 'proven')
		assert.deepEqual(provenSnapshot && {state:provenSnapshot.state,journalStatus:provenSnapshot.journalStatus,count:provenSnapshot.count},
			{state:'mined',journalStatus:'mined',count:notificationCount},'callback sampling at invocation sees the saved terminal journal and state')
		assert.equal(job.manager.get({client:job.child.client,idempotencyKey:job.child.childId})?.status,'mined',
			'the proven callback is delivered only after the terminal journal record is saved')
		job.ledger.close()
		// Negative control: removing the same-hash UNPROVEN repair leaves the first row UNKNOWN; emitting before save observes sent, not mined.
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('real tick keeps a guarded receipt pending through row commit failure and recovers on a later observation', async () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-tick-commit-'))
	try {
		const job = await setupTickJob(dir,[{block:169,index:1,amount:1n}])
		const event = job.ledger.childPayees(job.child)[0]!
		await job.receipt([job.eventLog('NodeRewardSettled',[event.guardianId,wallet,event.amount,event.eventKey])])
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try { db.exec(`CREATE TRIGGER fail_child_terminal BEFORE UPDATE OF state ON children BEGIN SELECT RAISE(ABORT,'tick commit failure'); END`) }
		finally { db.close() }
		await job.tick()
		const failed = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try {
			assert.equal(failed.prepare('SELECT result FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?').get(job.child.client,job.child.paymentKey,event.eventKey)?.result,null)
			assert.equal(failed.prepare('SELECT state FROM children WHERE client=? AND payment_key=? AND child_id=?').get(job.child.client,job.child.paymentKey,job.child.childId)?.state,'signed')
		} finally { failed.close() }
		const remove = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try { remove.exec('DROP TRIGGER fail_child_terminal') } finally { remove.close() }
		await job.tick()
		assert.equal(job.ledger.jobStatus(job.child).rows[0]?.status,'PAID','the same durable receipt can finish after the failed write is repaired')
		job.ledger.close()
		// Negative control: removing guarded row/child atomicity permits a half-write while terminalization fails.
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('a NULL legacy reason is not treated as a repairable same-hash diagnosis', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-null-reason-'))
	try {
		const job = setupGuardedJob(dir,[{block:168,index:7,amount:2n}])
		const event = job.expected[0]!.eventKey
		const malformed = job.logged('NodeRewardSettled',[99n,wallet,2n,event])
		assert.equal(rowReason(recordChildReceipt(job.ledger,job.child,wallet,7,job.txHash,contract,job.executedData,[malformed],job.receipt)[0]),'field_mismatch')
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try { db.prepare('UPDATE cl_request_rows SET reason=NULL WHERE client=? AND payment_key=? AND event_key=?').run(job.child.client,job.child.paymentKey,event) }
		finally { db.close() }
		const malformedAgain = job.logged('NodeRewardSettled',[99n,wallet,2n,event])
		const diagnosis = recordChildReceipt(job.ledger,job.child,wallet,7,job.txHash,contract,job.executedData,[malformedAgain],job.receipt)[0]
		assert.equal(rowReason(diagnosis),'legacy_reason_missing','a NULL stored reason has a distinct durable-history diagnosis')
		assert.equal(diagnosis && 'diagnosis' in diagnosis ? diagnosis.diagnosis : undefined,'field_mismatch','the current tick diagnosis remains separately available')
		const valid = job.logged('NodeRewardSettled',[job.expected[0]!.guardianId,wallet,job.expected[0]!.amount,event])
		const result = recordChildReceipt(job.ledger,job.child,wallet,7,job.txHash,contract,job.executedData,[valid],job.receipt)[0]
		assert.equal(result?.result,'UNPROVEN','a NULL historical reason is not silently classified as a known repairable reason')
		const persisted = new DatabaseSync(join(dir,'cl-admission.sqlite'),{readOnly:true})
		try { assert.equal(persisted.prepare('SELECT reason FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?').get(job.child.client,job.child.paymentKey,event)?.reason,null) }
		finally { persisted.close() }
		job.ledger.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('unknown stored evidence reasons remain verbatim and legacy reports use the same decoder', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-unknown-reason-'))
	try {
		const job = setupGuardedJob(dir,[{block:168,index:8,amount:2n}])
		const event = job.expected[0]!.eventKey, rawReason = 'future_reason_from_newer_signer'
		const db = new DatabaseSync(join(dir,'cl-admission.sqlite'))
		try { db.prepare("UPDATE cl_request_rows SET result='UNPROVEN',source='unproven',tx_hash=?,reason=? WHERE client=? AND payment_key=? AND event_key=?")
			.run(job.txHash,rawReason,job.child.client,job.child.paymentKey,event) } finally { db.close() }
		const malformed = job.logged('NodeRewardSettled',[99n,wallet,2n,event])
		assert.equal(rowReason(recordChildReceipt(job.ledger,job.child,wallet,7,job.txHash,contract,job.executedData,[malformed],job.receipt)[0]),rawReason)
		const valid = job.logged('NodeRewardSettled',[job.expected[0]!.guardianId,wallet,job.expected[0]!.amount,event])
		const lockedReason = recordChildReceipt(job.ledger,job.child,wallet,7,job.txHash,contract,job.executedData,[valid],job.receipt)[0]
		assert.equal(lockedReason?.result,'UNPROVEN','an unknown historical reason cannot be cleared by an unrecognized repair path')
		assert.equal(lockedReason && 'reason' in lockedReason ? lockedReason.reason : undefined,rawReason)
		job.ledger.close()

		const legacyDir = mkdtempSync(join(dir,'legacy-'))
		const instance = initializeClAdmission(legacyDir,ledgerConfig)
		const legacy = new ClAdmission(legacyDir,{...ledgerConfig,ledgerInstanceId:instance})
		const old = request('legacy-reason',169,1,2n), hash = '0x'+'ef'.repeat(32)
		const oldDb = new DatabaseSync(join(legacyDir,'cl-admission.sqlite'))
		try {
			oldDb.prepare("INSERT INTO requests (client,payment_key,fingerprint,state,wallet,nonce,hash) VALUES (?,?,?,'signed',?,?,?)")
				.run(old.reservation.client,old.reservation.paymentKey,old.reservation.fingerprint,wallet.toLowerCase(),19,hash)
			oldDb.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(sourceKey(169,1),169,'2',old.reservation.client,old.reservation.paymentKey)
			oldDb.prepare("INSERT INTO cl_request_rows (client,payment_key,event_key,block_number,amount,result,source,tx_hash,reason) VALUES (?,?,?,169,'2','UNPROVEN','unproven',?,?)")
				.run(old.reservation.client,old.reservation.paymentKey,sourceKey(169,1),hash,rawReason)
		} finally { oldDb.close() }
		const transaction = {chainId:224422,from:wallet,to:contract,nonce:19,value:'0',data:old.data,hash}
		const outcome = legacy.recordLegacyPaidOutcome(old.reservation,wallet,19,hash,transaction)
		const reportedReason = outcome.rows[0] && 'reason' in outcome.rows[0] ? outcome.rows[0].reason : undefined
		assert.equal(reportedReason,rawReason,'legacy paid reporting preserves the exact unknown persisted reason')
		const check = new DatabaseSync(join(legacyDir,'cl-admission.sqlite'),{readOnly:true})
		try { assert.equal(check.prepare('SELECT reason FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?')
			.get(old.reservation.client,old.reservation.paymentKey,sourceKey(169,1))?.reason,rawReason) } finally { check.close() }
		legacy.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('a row commit followed by journal save failure never notifies PAID and leaves the signer record sent', async () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-journal-commit-failure-'))
	try {
		const job = await setupTickJob(dir,[{block:169,index:9,amount:2n}])
		const row = job.ledger.childPayees(job.child)[0]!
		await job.receipt([job.eventLog('NodeRewardSettled',[row.guardianId,wallet,row.amount,row.eventKey])])
		const callbacks: {status?:string;state:string|undefined;count:number;recordId?:string;originalHash?:string;signedByProcess?:boolean}[] = []
		let count = 0
		job.manager.onClObservation((observation) => {
			count++
			const identity = observation as ClSettlementObservation
			callbacks.push({status:identity.status,state:job.manager.get({client:job.child.client,idempotencyKey:job.child.childId})?.status,count,
				recordId:identity.recordId,originalHash:identity.originalHash,signedByProcess:identity.signedByProcess})
		})
		renameSync(join(dir,'tick-journal'),join(dir,'tick-journal.before-failure'))
		mkdirSync(join(dir,'tick-journal'))
		await job.tick()
		assert.equal(storedRowResult(dir,job.child.client,job.child.paymentKey,row.eventKey),'PAID','the row transaction committed before the separate journal append failed')
		assert.equal(job.manager.get({client:job.child.client,idempotencyKey:job.child.childId})?.status,'sent')
		assert.equal(callbacks.at(-1)?.status,'commit_failed')
		assert.equal(callbacks.at(-1)?.state,'sent','the callback samples the in-memory record at invocation, not after the tick')
		assert.equal(callbacks.length,1,'journal failure emits exactly one callback')
		assert.deepEqual({recordId:callbacks[0]?.recordId,originalHash:callbacks[0]?.originalHash,signedByProcess:callbacks[0]?.signedByProcess},
			{recordId:`224422:${wallet.toLowerCase()}:${job.nonce}`,originalHash:job.hash,signedByProcess:false})
		assert.equal(callbacks.some((entry) => entry.status === 'proven'),false,'a failed journal save cannot publish PAID proof')
		job.ledger.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('guarded PAID plus SKIPPED classification notifies once after the child journal becomes mined', async () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-paid-skipped-callback-'))
	try {
		const job = await setupTickJob(dir,[{block:170,index:5,amount:2n},{block:170,index:6,amount:3n}])
		const expected = job.ledger.childPayees(job.child)
		await job.receipt([
			job.eventLog('NodeRewardSettled',[expected[0]!.guardianId,wallet,expected[0]!.amount,expected[0]!.eventKey]),
			job.eventLog('NodeRewardBeneficiaryMismatch',[expected[1]!.guardianId,expected[1]!.eventKey,expected[1]!.beneficiary,wrongWallet]),
		])
		const callbacks: {status:string;recordId:string;originalHash:string;signedByProcess:boolean;count:number;journalStatus:string}[] = []
		job.manager.onClObservation((observation) => {
			const records = readFileSync(join(dir,'tick-journal'),'utf8').trim().split('\n')
			const latest = JSON.parse(records.at(-1)!) as {status:string}
			callbacks.push({status:observation.status,recordId:observation.recordId,originalHash:observation.originalHash,
				signedByProcess:observation.signedByProcess,count:callbacks.length+1,journalStatus:latest.status})
		})
		await job.tick()
		assert.deepEqual(job.ledger.jobStatus(job.child).rows.map((row) => row.status),['PAID','SKIPPED'])
		assert.deepEqual(callbacks,[{status:'classified',recordId:`224422:${wallet.toLowerCase()}:${job.nonce}`,originalHash:job.hash,signedByProcess:false,count:1,journalStatus:'mined'}])
		job.ledger.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('real tick preserves independently verified siblings, records mixed outcomes, accepts an included status=1 receipt before finality, and refuses reverted or misbound evidence', async () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-s4-tick-'))
	try {
		const mixed = await setupTickJob(dir,[{block:170,index:1,amount:2n},{block:170,index:2,amount:3n}])
		const expected = mixed.ledger.childPayees(mixed.child)
		const valid = mixed.eventLog('NodeRewardSettled',[5n,wallet,2n,expected[0]!.eventKey])
		const unkeyed = {address:contract,topics:[iface.getEvent('NodeRewardSettled')!.topicHash],data:'0x',transactionHash:mixed.hash,blockNumber:200,blockHash,removed:false}
		await mixed.receipt([valid,unkeyed])
		const observed: unknown[] = []
		mixed.manager.onClObservation((row) => observed.push(row))
		await mixed.tick()
		assert.equal(mixed.ledger.jobStatus(mixed.child).rows[0]?.status,'PAID','a valid sibling Settled remains proven beside an unkeyed bad log')
		assert.equal(mixed.ledger.jobStatus(mixed.child).rows[1]?.status,'UNKNOWN','an unattributable log cannot silently prove the silent sibling')
		const mixedOutcome = observed.at(-1) as {status?:string;rows?:{result:string}[]}|undefined
		assert.equal(mixedOutcome?.status,'evidence_conflict')
		assert.equal(mixedOutcome?.rows?.[0]?.result,'PAID')
		assert.equal(mixedOutcome?.rows?.[1]?.result,'UNPROVEN')
		const auditEvents = readFileSync(mixed.auditPath,'utf8').trim().split('\n').map((line) => JSON.parse(line) as {event?:string;rows?:{eventKey:string;reason?:string}[]})
		const unprovenAudit = auditEvents.find((event) => event.event === 'cl.receipt.payment_unproven')
		assert.ok(unprovenAudit?.rows?.some((row) => row.eventKey === expected[1]!.eventKey && row.reason === 'suspicious_attribution'),
			'a valid sibling result does not suppress payment_unproven audit for its bad sibling')
		mixed.ledger.close()

		const silentDir = mkdtempSync(join(dir,'silent-'))
		const silent = await setupTickJob(silentDir,[{block:171,index:1,amount:1n},{block:171,index:2,amount:1n}])
		await silent.receipt([])
		await silent.tick()
		const beforeQueries = silent.reads()
		assert.ok(silent.ledger.jobStatus(silent.child).rows.every((row) => row.status === 'PAID'))
		assert.equal(silent.ledger.jobStatus(silent.child).status,'SETTLED')
		assert.equal(silent.reads(),beforeQueries,'both local status projections use zero provider reads')
		await silent.provider.getTransactionReceipt(silent.hash)
		assert.equal(silent.reads(),beforeQueries+1,'positive control proves the provider counter observes chain reads')
		silent.ledger.close()

		const splitDir = mkdtempSync(join(dir,'split-'))
		const split = await setupTickJob(splitDir,[{block:171,index:3,amount:1n},{block:171,index:4,amount:1n}],{splitFirst:true})
		const splitExpected = split.ledger.childPayees(split.child)[0]!
		await split.receipt([split.eventLog('NodeRewardSettled',[splitExpected.guardianId,wallet,splitExpected.amount,splitExpected.eventKey])])
		await split.tick()
		const splitRows = split.ledger.jobStatus(split.requestData.reservation).rows
		assert.equal(splitRows.find((row) => row.eventKey === splitExpected.eventKey)?.status,'PAID')
		assert.ok(splitRows.some((row) => row.eventKey !== splitExpected.eventKey && row.status !== 'PAID'),'a split child cannot classify its parent sibling')
		split.ledger.close()

		const skippedDir = mkdtempSync(join(dir,'skipped-'))
		const skipped = await setupTickJob(skippedDir,[{block:172,index:1,amount:1n},{block:172,index:2,amount:1n}])
		const skippedRows = skipped.ledger.childPayees(skipped.child).map((row) => skipped.eventLog('NodeRewardBeneficiaryMismatch',[row.guardianId,row.eventKey,row.beneficiary,wrongWallet]))
		await skipped.receipt(skippedRows)
		const skippedOutcome: ClSettlementObservation[] = []
		const skippedSnapshots: {state:string|undefined;journalStatus:string;count:number;recordId:string;originalHash:string;signedByProcess:boolean}[] = []
		skipped.manager.onClObservation((row) => {
			skippedOutcome.push(row)
			const journalLines = readFileSync(join(skippedDir,'tick-journal'),'utf8').trim().split('\n')
			const latestJournal = JSON.parse(journalLines.at(-1)!) as {status:string}
			skippedSnapshots.push({state:skipped.manager.get({client:skipped.child.client,idempotencyKey:skipped.child.childId})?.status,
				journalStatus:latestJournal.status,count:skippedOutcome.length,recordId:row.recordId,originalHash:row.originalHash,signedByProcess:row.signedByProcess})
		})
		await skipped.tick()
		assert.ok(skipped.ledger.jobStatus(skipped.child).rows.every((row) => row.status === 'SKIPPED'))
		const allSkipped = skippedOutcome.at(-1)
		assert.equal(allSkipped?.status,'classified','a terminal classification with no PAID row is not positive payment proof')
		assert.ok(allSkipped?.rows?.every((row) => row.result === 'SKIPPED'),'the aggregate proof still exposes SKIPPED rows rather than treating them as payment')
		assert.deepEqual(skippedSnapshots,[{state:'mined',journalStatus:'mined',count:1,recordId:`224422:${wallet.toLowerCase()}:27`,originalHash:skipped.hash,signedByProcess:false}],
			'classified notification is delivered exactly once after the terminal journal save with the child transaction identity')
		skipped.ledger.close()

		const pendingDir = mkdtempSync(join(dir,'pending-'))
		const pending = await setupTickJob(pendingDir,[{block:173,index:1,amount:1n}],{finalizedNumber:199})
		const pendingKey = pending.ledger.childPayees(pending.child)[0]!.eventKey
		await pending.receipt([pending.eventLog('NodeRewardSettled',[5n,wallet,1n,pendingKey])])
		const pendingResult: unknown[] = []
		pending.manager.onClObservation((row) => pendingResult.push(row))
		await pending.tick()
		// Ruling (Peter 2026-12-12): an included receipt with status=1 completes at once, without waiting for finality.
		assert.equal((pendingResult.at(-1) as {status?:string}|undefined)?.status,'proven')
		assert.equal(storedRowResult(pendingDir,pending.child.client,pending.child.paymentKey,pendingKey),'PAID','included status=1 receipt before finality is classified PAID at once')
		pending.ledger.close()

		const rollbackDir = mkdtempSync(join(dir,'rollback-'))
		const rollback = await setupTickJob(rollbackDir,[{block:174,index:1,amount:1n}],{receiptStatus:0})
		const rollbackKey = rollback.ledger.childPayees(rollback.child)[0]!.eventKey
		await rollback.receipt([rollback.eventLog('NodeRewardSettled',[5n,wallet,1n,rollbackKey])])
		const rollbackResult: ClSettlementObservation[] = []
		const rollbackSnapshots:{status:string;state:string|undefined;recordId:string;originalHash:string;signedByProcess:boolean;count:number;journalStatus:string}[] = []
		rollback.manager.onClObservation((row) => {
			rollbackResult.push(row)
			const journal = readFileSync(join(rollbackDir,'tick-journal'),'utf8').trim().split('\n')
			rollbackSnapshots.push({status:row.status,state:rollback.manager.get({client:rollback.child.client,idempotencyKey:rollback.child.childId})?.status,
				recordId:row.recordId,originalHash:row.originalHash,signedByProcess:row.signedByProcess,
				count:rollbackResult.length,journalStatus:(JSON.parse(journal.at(-1)!) as {status:string}).status})
		})
		await rollback.tick()
		assert.equal(rollbackResult.at(-1)?.status,'reverted')
		assert.deepEqual(rollbackSnapshots,[{status:'reverted',state:'sent',recordId:`224422:${wallet.toLowerCase()}:${rollback.nonce}`,originalHash:rollback.hash,
			signedByProcess:false,count:1,journalStatus:'sent'}],'the reverted observation preserves its immediate callback timing and exact transaction identity')
		assert.equal(storedRowResult(rollbackDir,rollback.child.client,rollback.child.paymentKey,rollbackKey),null,'reverted logs do not create PAID rows')
		rollback.ledger.close()

		for (const [name,options,expectedStatus,reason] of [
			['wrong-calldata',{signedData:'0x1234'},'evidence_conflict','transaction_mismatch'],
			['wrong-chain',{signedChainId:1},'evidence_conflict','transaction_mismatch'],
			['wrong-raw-nonce',{signedNonce:28},'evidence_conflict','transaction_mismatch'],
			['wrong-raw-from',{signedFromWrong:true},'evidence_conflict','transaction_mismatch'],
			['wrong-target',{signedTo:wrongWallet},'evidence_conflict','transaction_mismatch'],
			['wrong-receipt-hash',{receiptHash:'0x'+'ee'.repeat(32)},'evidence_conflict','receipt_identity_mismatch'],
			['wrong-receipt-from',{receiptFrom:wrongWallet},'evidence_conflict','receipt_identity_mismatch'],
			['wrong-receipt-to',{receiptTo:wrongWallet},'evidence_conflict','receipt_identity_mismatch'],
			['canonical-mismatch',{canonicalHash:'0x'+'ee'.repeat(32)},'evidence_conflict','canonical_block_mismatch'],
			['canonical-read-failure',{canonicalReadFailure:true},'waiting','canonical_block_read_failed'],
			['canonical-unavailable',{canonicalUnavailable:true},'waiting','canonical_block_unavailable'],
			['untrusted-journal',{journalUntrusted:true},'evidence_conflict','journal_untrusted'],
		] as const) {
			const caseDir = mkdtempSync(join(dir,`${name}-`))
			const bad = await setupTickJob(caseDir,[{block:180,index:1,amount:1n}],options)
			await bad.receipt([bad.eventLog('NodeRewardSettled',[5n,wallet,1n,bad.ledger.childPayees(bad.child)[0]!.eventKey])])
			const result: unknown[] = []
			bad.manager.onClObservation((row) => result.push(row))
			await bad.tick()
			assert.equal((result.at(-1) as {status?:string;reason?:string}|undefined)?.status,expectedStatus)
			assert.equal((result.at(-1) as {status?:string;reason?:string}|undefined)?.reason,reason)
			assert.equal(storedRowResult(caseDir,bad.child.client,bad.child.paymentKey,bad.ledger.childPayees(bad.child)[0]!.eventKey),null,'misbound or untrusted journal evidence is not classified')
			bad.ledger.close()
		}
	} finally { rmSync(dir,{recursive:true,force:true}) }
})
