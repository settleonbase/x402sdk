import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { Interface, Transaction, verifyMessage } from 'ethers'
import { canonicalHash } from '../src/canonical'
import { loadConfig } from '../src/config'
import { HdRoot } from '../src/hd'
import { Keyring } from '../src/keyring'
import { addArray, childAt, emptyRegistry, signRegistry, verifyRegistry, type RegistryFile } from '../src/registry'
import { SignerService } from '../src/service'
import { createVaultJson } from '../src/vault'
import { WalletAllocator } from '../src/walletAllocation'

const linux = process.platform === 'linux'
const CL = 'cl_line'
const LAB = 'lab_line'
const ORACLE = 'oracle_line'
const seed = () => HdRoot.fromEntropy(new Uint8Array(32).fill(66))

function fixture(t: TestContext, high = 17) {
	const root = realpathSync(mkdtempSync(join(tmpdir(),'signer-wallet-allocation-')))
	const store = join(root,'registry')
	const control = join(root,'authority')
	mkdirSync(store,{mode:0o700})
	mkdirSync(control,{mode:0o700})
	const hd = seed()
	const keyring = new Keyring()
	keyring.load(hd,null)
	let body = emptyRegistry(keyring.pmAddress,keyring.attestorAddress)
	for (const name of [CL,LAB,ORACLE]) body = addArray(body,hd,name,1,[224422])
	const original = signRegistry(keyring,body)
	const registry = join(store,'registry.json')
	const anchorFile = join(control,'head.json')
	const allocator = new WalletAllocator(registry,{anchorFile})
	writeFileSync(registry,JSON.stringify(original),{mode:0o640})
	writeFileSync(anchorFile,JSON.stringify({
		v:1,legacyHighWater:high,head:{generation:0,digest:canonicalHash(original)},
	}),{mode:0o600})
	keyring.load(hd,original)
	const beforeRemoval: (() => void)[] = []
	t.after(() => {
		try {
			for (const close of beforeRemoval.reverse()) close()
		} finally {
			keyring.wipe()
			hd.wipe()
			rmSync(root,{recursive:true,force:true})
		}
	})
	return { hd,keyring,allocator,registry,anchorFile,original,beforeRemoval }
}

const subprocess = promisify(execFile)
async function child(registry:string, anchorFile:string, id:string, count:number, fault?:string) {
	const worker = [
		"const fs = require('node:fs')",
		"const [src,registry,anchorFile,id,desired,fault] = process.argv.slice(1)",
		"const fsync = fs.fsyncSync",
		"const rename = fs.renameSync",
		"let anchorWrites = 0",
		"fs.fsyncSync = function (fd) {",
		"  if (fault === 'before-stage-fsync' && fs.fstatSync(fd).isFile() && fs.fstatSync(fd).size > 300) process.exit(71)",
		"  return fsync(fd)",
		"}",
		"fs.renameSync = function (from,to) {",
		"  if (to === anchorFile) anchorWrites++",
		"  if (fault === 'after-registry-rename' && to === registry) { rename(from,to); process.exit(71) }",
		"  if (fault === 'after-prepared-anchor' && to === anchorFile && anchorWrites === 1) { rename(from,to); process.exit(71) }",
		"  if (fault === 'after-final-anchor' && to === anchorFile && anchorWrites === 2) { rename(from,to); process.exit(71) }",
		"  return rename(from,to)",
		"}",
		"const {HdRoot} = require(src+'/hd.js')",
		"const {Keyring} = require(src+'/keyring.js')",
		"const {WalletAllocator} = require(src+'/walletAllocation.js')",
		"const hd = HdRoot.fromEntropy(new Uint8Array(32).fill(66))",
		"const keyring = new Keyring()",
		"keyring.load(hd,null)",
		"const issued = new WalletAllocator(registry,{anchorFile}).reserve(id,{operation:'add',name:id,count:Number(desired),chains:[224422]},hd,keyring)",
		"process.stdout.write(JSON.stringify(issued.result))",
	].join('\n')
	const run = await subprocess(process.execPath,['--require',join(__dirname,'../src/noWebSocket.js'),'-e',worker,
		join(__dirname,'../src'),registry,anchorFile,id,String(count),fault ?? ''])
	return JSON.parse(run.stdout) as { account:number; members:{child:number;address:string}[] }
}

function stored(file: string): RegistryFile {
	return JSON.parse(readFileSync(file,'utf8')) as RegistryFile
}

test('V1 coordinates remain stable and new child indices are shared across all lines', {skip:!linux}, (t) => {
	const f = fixture(t)
	const originalOracle = f.original.arrays.find((array) => array.name === ORACLE)!
	assert.equal(childAt(originalOracle,0),0)
	assert.equal(verifyRegistry(f.original,f.hd).length,0)
	assert.equal(f.original.arrays.filter((array) => childAt(array,0) === 0).length,3)
	const lab = f.allocator.reserve('lab-grow-001',{operation:'grow',name:LAB,count:3},f.hd,f.keyring)
	assert.deepEqual(lab.result.members.map((entry) => entry.child),[18,19])
	assert.deepEqual(lab.file.arrays.find((array) => array.name === LAB)?.children,[0,18,19])
	const oracle = f.allocator.reserve('oracle-next-001',{operation:'add',name:'oracle_next',count:1,chains:[224422]},f.hd,f.keyring)
	assert.equal(oracle.result.members[0]?.child,20)
	assert.equal(oracle.result.members[0]?.address,f.hd.address(oracle.result.account,20))
	const rotation = f.allocator.reserve('lab-rotate-001',{operation:'rotate',name:LAB},f.hd,f.keyring)
	assert.deepEqual(rotation.result.members.map((entry) => entry.child),[21,22,23])
	assert.equal(rotation.file.arrays.find((array) => array.account === lab.result.account)?.status,'retired')
	assert.equal(rotation.file.arrays.find((array) => array.name === ORACLE)?.addresses[0],originalOracle.addresses[0])
	assert.equal(rotation.file.pm,f.original.pm)
	assert.equal(rotation.file.attestor,f.original.attestor)
	assert.equal(f.allocator.withCurrentRegistry((file) => file.arrays.find((arr) => arr.account === lab.result.account)?.status),'retired')
	const previous = canonicalHash(rotation.file)
	assert.deepEqual(new WalletAllocator(f.registry,{anchorFile:f.anchorFile}).reserve(
		'lab-rotate-001',{operation:'rotate',name:LAB},f.hd,f.keyring,
	).result,rotation.result)
	assert.equal(canonicalHash(stored(f.registry)),previous)
	assert.throws(() => f.allocator.reserve('lab-rotate-001',{operation:'rotate',name:ORACLE},f.hd,f.keyring),/different parameters/)
	f.keyring.load(f.hd,rotation.file)
	assert.equal(f.keyring.info(lab.result.members[0]!.address)?.array,LAB)
	assert.equal(f.keyring.info(lab.result.members[0]!.address)?.index,18)
	assert.equal(f.keyring.info(oracle.result.members[0]!.address)?.array,'oracle_next')
	assert.equal(f.keyring.info(originalOracle.addresses[0]!)?.index,0)
})

test('CL reservations stay inactive, bind original same-line coordinates and resume legacy only below the proven floor', {skip:!linux}, (t) => {
	const f = fixture(t)
	const account = f.original.arrays[0]!.account
	const legacyAddress = f.hd.address(account,1)
	const old = f.allocator.reserve('cl:'+account+':1',{operation:'cl',name:CL,account,position:1,legacyAddress},f.hd,f.keyring)
	assert.equal(old.result.members[0]?.address,legacyAddress)
	assert.equal(old.file.allocation?.highWater,17)
	assert.equal(old.file.arrays[0]?.count,1)
	f.keyring.load(f.hd,old.file)
	assert.equal(f.keyring.info(legacyAddress),undefined)
	assert.throws(() => f.allocator.activate(old.result.requestId,{name:LAB,account,position:1,child:1,address:legacyAddress},f.hd,f.keyring),/does not match/)
	const active = f.allocator.activate(old.result.requestId,{name:CL,account,position:1,child:1,address:legacyAddress},f.hd,f.keyring)
	assert.equal(active.file.arrays[0]?.addresses[1],legacyAddress)
	const other = f.allocator.reserve('lab-growth-001',{operation:'grow',name:LAB,count:2},f.hd,f.keyring)
	assert.equal(other.result.members[0]?.child,18)
	const fresh = f.allocator.reserve('cl:'+account+':2',{operation:'cl',name:CL,account,position:2},f.hd,f.keyring)
	assert.equal(fresh.result.members[0]?.child,19)
	assert.equal(fresh.file.arrays[0]?.count,2)
	assert.deepEqual(f.allocator.reserve('cl:'+account+':2',{operation:'cl',name:CL,account,position:2},f.hd,f.keyring).result,fresh.result)
	assert.throws(() => f.allocator.reserve('cl:'+account+':2',{operation:'cl',name:CL,account,position:2,legacyAddress},f.hd,f.keyring),/different parameters/)
})

test('distinct and duplicate requests from real competing processes allocate each child exactly once', {skip:!linux}, async (t) => {
	const f = fixture(t)
	const requests = ['branchA001','branchB001','branchA001','branchC001','branchD001']
	const [a,b,repeated,c,d] = await Promise.all(requests.map((id) => child(f.registry,f.anchorFile,id,2)))
	assert.deepEqual(repeated,a)
	assert.deepEqual([a,b,c,d].flatMap((x) => x!.members.map((item) => item.child)).sort((x,y) => x-y),[18,19,20,21,22,23,24,25])
	const file = stored(f.registry)
	assert.equal(file.allocation?.requests.length,4)
	assert.equal(file.allocation?.generation,4)
	assert.equal(verifyRegistry(file,f.hd).length,0)
})

for (const boundary of ['before-stage-fsync','after-prepared-anchor','after-registry-rename','after-final-anchor']) {
	test('restart recovers the same signed occupation after '+boundary, {skip:!linux}, async (t) => {
		const f = fixture(t)
		await assert.rejects(child(f.registry,f.anchorFile,'restart001',2,boundary),{code:71})
		const same = await child(f.registry,f.anchorFile,'restart001',2)
		assert.deepEqual(same.members.map((entry) => entry.child),[18,19])
		assert.equal(stored(f.registry).allocation?.requests.length,1)
		const next = await child(f.registry,f.anchorFile,'restart002',1)
		assert.equal(next.members[0]?.child,20)
	})
}

test('rollback, missing authority, duplicate addresses and exhaustion cannot advance allocation', {skip:!linux}, (t) => {
	const f = fixture(t,2 ** 31 - 2)
	const last = f.allocator.reserve('last-child-001',{operation:'grow',name:LAB,count:2},f.hd,f.keyring)
	assert.equal(last.result.members[0]?.child,2 ** 31 - 1)
	assert.throws(() => f.allocator.reserve('over-limit-001',{operation:'grow',name:LAB,count:3},f.hd,f.keyring),/exceeds/)
	assert.throws(() => new WalletAllocator(f.registry).reserve('no-anchor-001',{operation:'rotate',name:LAB},f.hd,f.keyring),/authority/)
	const invalid = structuredClone(last.file)
	invalid.arrays[1]!.addresses[0] = invalid.arrays[0]!.addresses[0]!
	assert.ok(verifyRegistry(signRegistry(f.keyring,invalid),f.hd).length > 0)
	const anchor = readFileSync(f.anchorFile)
	writeFileSync(f.registry,JSON.stringify(f.original))
	assert.throws(() => f.allocator.reserve('old-file-001',{operation:'grow',name:ORACLE,count:2},f.hd,f.keyring),/stale or unknown/)
	assert.throws(() => f.allocator.withCurrentRegistry(() => assert.fail('signed stale registry passed a new key call')),/generation is uncertain/)
	assert.deepEqual(readFileSync(f.anchorFile),anchor)
})

test('no configured anchor preserves V1 signing and cannot turn V2 back into an unanchored signer', {skip:!linux}, async (t) => {
	const f = fixture(t)
	const dir = join(f.registry,'..')
	const password = 'synthetic-rotation-test-only'
	const policyFile = join(dir,'policy.json')
	const configFile = join(dir,'config.json')
	const oracleTarget = '0x00000000000000000000000000000000000000a1'
	const oracleAbi = new Interface(['function submitQuote(uint256)'])
	writeFileSync(policyFile,JSON.stringify({
		version:1,clients:{
			lab:{arrays:{[LAB]:{chains:[224422],allow:[],allowPersonalSign:true}}},
			'oracle-daemon':{arrays:{[ORACLE]:{chains:[224422],allowSignOnly:true,
				allow:[{to:oracleTarget,selectors:['submitQuote(uint256)'],maxGas:100_000}]}}},
		},
	}))
	writeFileSync(configFile,JSON.stringify({
		dataDir:dir,policyFile,adminSocket:join(dir,'admin.sock'),rpc:{},
		chains:{'224422':{rpcUrls:['http://127.0.0.1:1']}},gasKeeper:{enabled:false,intervalMs:1000,chains:{}},
	}))
	writeFileSync(join(dir,'vault.json'),await createVaultJson(new Uint8Array(32).fill(66),password,2 ** 12),{mode:0o600})
	const legacy = new SignerService(loadConfig(configFile))
	f.beforeRemoval.push(() => legacy.stop())
	await legacy.unlock(password)
	const message = 'local synthetic wallet ownership'
	const original = f.original.arrays.find((array) => array.name === LAB)!.addresses[0]!
	assert.equal(verifyMessage(message,await legacy.personalSign('lab',message,original)),original)
	const oracleAddress = f.original.arrays.find((array) => array.name === ORACLE)!.addresses[0]!
	const quote = {from:oracleAddress,to:oracleTarget,chainId:224422,nonce:5,type:0,
		gasPrice:'1000000',gasLimit:'50000',data:oracleAbi.encodeFunctionData('submitQuote',[42])}
	const signedQuote = Transaction.from(await legacy.signTransaction('oracle-daemon',quote))
	assert.equal(signedQuote.from,oracleAddress)
	assert.equal(signedQuote.nonce,5)
	assert.equal(signedQuote.data,quote.data)
	const moved = f.allocator.reserve('lab-rotate-002',{operation:'rotate',name:LAB},f.hd,f.keyring)
	const replacement = moved.result.members[0]!.address
	await assert.rejects(legacy.personalSign('lab',message,original),/V2 wallet registry requires/)
	await assert.rejects(legacy.signTransaction('oracle-daemon',{...quote,nonce:6}),/V2 wallet registry requires/)
	const reloaded = new SignerService(loadConfig(configFile))
	f.beforeRemoval.push(() => reloaded.stop())
	await reloaded.unlock(password)
	assert.ok(reloaded.accounts('lab').includes(replacement))
	await assert.rejects(reloaded.personalSign('lab',message,replacement),/V2 wallet registry requires/)
})
