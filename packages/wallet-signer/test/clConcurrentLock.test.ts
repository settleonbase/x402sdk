import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HdRoot } from '../src/hd'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, signRegistry } from '../src/registry'
import { WalletAllocator, createProcessLocalLock } from '../src/walletAllocation'

test('CL allocator reservation and Oracle registry read use the same real registry lock', (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cl-concurrent-lock-')))
	mkdirSync(join(dir, 'store'), { mode: 0o700 })
	const hd = HdRoot.fromEntropy(new Uint8Array(32).fill(91))
	const keyring = new Keyring()
	keyring.load(hd, null)
	let body = emptyRegistry(keyring.pmAddress, keyring.attestorAddress)
	body = addArray(body, hd, 'cl_signing', 1, [224422])
	body = addArray(body, hd, 'oracle_signing', 1, [224422])
	const path = join(dir, 'store', 'registry.json')
	writeFileSync(path, JSON.stringify(signRegistry(keyring, body)), { mode: 0o640 })
	const lock = createProcessLocalLock()
	const allocator = new WalletAllocator(path, { acquireLock: lock })
	t.after(() => { keyring.wipe(); hd.wipe(); rmSync(dir, { recursive: true, force: true }) })
	const cl = allocator.reserve('cl-lock-test-0001', { operation: 'grow', name: 'cl_signing', count: 2 }, hd, keyring)
	assert.equal(cl.result.members.length, 1)
	const oracleRead = allocator.withCurrentRegistry((file) => file.arrays.find((array) => array.name === 'oracle_signing')?.addresses[0])
	assert.equal(typeof oracleRead, 'string')
	assert.equal(allocator.withCurrentRegistry((file) => file.allocation?.generation), cl.file.allocation?.generation)
})
