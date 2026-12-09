import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { FileGuardianStore, type GuardianChange, type GuardianStore } from '../../src/endpoint/guardianDb'
import { MemGuardianStore } from './memGuardianStore.js'

// FIXTURE-SYNTHETIC: boundary hash and cursor hash, used only to exercise the store.
const H = { blockNumber: 2423547, blockHash: '0x' + 'ab'.repeat(32) }
const CURSOR_HASH = '0x' + 'cd'.repeat(32)
const ZERO = '0x0000000000000000000000000000000000000000'

// REAL-INPUT: validator 2191 -> guardianId 284 -> beneficiary, as read back on chain (block 0x219000).
const REAL = { validatorIndex: 2191, guardianId: 284n, beneficiary: '0xAB4Cdb02a2C6EA757ABea5d4966D7aDb2Aa4DdFF' }

// FIXTURE-SYNTHETIC: pubkey hashes derived from the validator index, for tests only.
const pkh = (n: number): string => '0x' + n.toString(16).padStart(64, '0')

function bind(validatorIndex: number, guardianId: bigint, beneficiary: string, stale = false): GuardianChange {
	return {
		kind: 'upsert',
		binding: { validatorIndex, pubkeyHash: pkh(validatorIndex), guardianId, beneficiary: guardianId === 0n ? '' : beneficiary, stale },
	}
}

async function syncedWith(store: GuardianStore, changes: GuardianChange[], cursor = 2423547): Promise<void> {
	await store.commit({ H, snapshotComplete: true, changes, cursor, cursorHash: CURSOR_HASH })
}

function tmpFile(): string {
	return path.join(mkdtempSync(path.join(process.env.VDR_TEST_TMP || tmpdir(), 'guardian-db-')), 'guardian.jsonl')
}

test('before the snapshot is complete every resolution is unknown(db_not_synced)', async () => {
	const store = new MemGuardianStore()
	assert.deepEqual(await store.resolve(REAL.validatorIndex, 100), { kind: 'unknown', reason: 'db_not_synced' })
	await store.commit({ H, changes: [bind(REAL.validatorIndex, REAL.guardianId, REAL.beneficiary)], cursor: 2423547, cursorHash: CURSOR_HASH })
	assert.deepEqual(await store.resolve(REAL.validatorIndex, 100), { kind: 'unknown', reason: 'db_not_synced' })
})

test('a real binding resolves to bound with the current beneficiary', async () => {
	const store = new MemGuardianStore()
	await syncedWith(store, [bind(REAL.validatorIndex, REAL.guardianId, REAL.beneficiary)])
	assert.deepEqual(await store.resolve(REAL.validatorIndex, 2199552), {
		kind: 'bound',
		guardianId: 284n,
		beneficiary: REAL.beneficiary.toLowerCase(),
	})
})

test('a block above the guardian cursor is not synced, never a decision', async () => {
	const store = new MemGuardianStore()
	await syncedWith(store, [bind(REAL.validatorIndex, REAL.guardianId, REAL.beneficiary)], 2000000)
	assert.deepEqual(await store.resolve(REAL.validatorIndex, 2000001), { kind: 'unknown', reason: 'db_not_synced' })
	assert.equal((await store.resolve(REAL.validatorIndex, 2000000)).kind, 'bound')
})

test('an unknown validator index is validator_pubkey_unknown, not an unbinding', async () => {
	const store = new MemGuardianStore()
	await syncedWith(store, [])
	assert.deepEqual(await store.resolve(9999, 100), { kind: 'unknown', reason: 'validator_pubkey_unknown' })
})

test('guardianId 0 with a complete read is validUnbound(unregistered_gid0)', async () => {
	const store = new MemGuardianStore()
	await syncedWith(store, [bind(7, 0n, ZERO)])
	assert.deepEqual(await store.resolve(7, 100), { kind: 'validUnbound', reason: 'unregistered_gid0' })
})

test('a guardian with a zero beneficiary is unknown(zero_beneficiary), never paid to zero', async () => {
	const store = new MemGuardianStore()
	await syncedWith(store, [bind(8, 300n, ZERO)])
	assert.deepEqual(await store.resolve(8, 100), { kind: 'unknown', reason: 'zero_beneficiary' })
})

test('a stale reverse mapping is unknown(stale_reverse_mapping)', async () => {
	const store = new MemGuardianStore()
	await syncedWith(store, [bind(9, 301n, REAL.beneficiary, true)])
	assert.deepEqual(await store.resolve(9, 100), { kind: 'unknown', reason: 'stale_reverse_mapping' })
})

test('two validators claiming one guardianId are both binding_conflict', async () => {
	const store = new MemGuardianStore()
	await syncedWith(store, [bind(10, 302n, REAL.beneficiary), bind(11, 302n, REAL.beneficiary)])
	assert.deepEqual(await store.resolve(10, 100), { kind: 'unknown', reason: 'binding_conflict' })
	assert.deepEqual(await store.resolve(11, 100), { kind: 'unknown', reason: 'binding_conflict' })
})

test('a removed binding is no longer known', async () => {
	const store = new MemGuardianStore()
	await syncedWith(store, [bind(12, 303n, REAL.beneficiary)])
	await store.commit({ changes: [{ kind: 'remove', validatorIndex: 12 }], cursor: 2423548, cursorHash: CURSOR_HASH })
	assert.deepEqual(await store.resolve(12, 100), { kind: 'unknown', reason: 'validator_pubkey_unknown' })
})

test('a malformed beneficiary is refused at commit, so it cannot be stored', async () => {
	const store = new MemGuardianStore()
	await assert.rejects(syncedWith(store, [bind(13, 304n, 'not-an-address')]), /GUARDIAN_BINDING_MALFORMED/)
	assert.equal(store.status().snapshotComplete, false)
})

test('a store failure makes every resolution unknown(db_unavailable) and refuses commits', async () => {
	const store = new MemGuardianStore()
	await syncedWith(store, [bind(REAL.validatorIndex, REAL.guardianId, REAL.beneficiary)])
	store.setFailure('disk gone')
	assert.deepEqual(await store.resolve(REAL.validatorIndex, 100), { kind: 'unknown', reason: 'db_unavailable' })
	await assert.rejects(store.commit({ changes: [], cursor: 2423548, cursorHash: CURSOR_HASH }), /GUARDIAN_DB_UNAVAILABLE/)
})

test('the boundary H never changes after it is set, and a refused commit leaves the state as it was', async () => {
	const store = new MemGuardianStore()
	await syncedWith(store, [bind(REAL.validatorIndex, REAL.guardianId, REAL.beneficiary)])
	const other = { blockNumber: H.blockNumber + 1, blockHash: '0x' + 'ef'.repeat(32) }
	await assert.rejects(store.commit({ H: other, changes: [], cursor: 2423548, cursorHash: CURSOR_HASH }), /GUARDIAN_H_CHANGED/)
	assert.deepEqual(store.status().H, H)
	assert.equal((await store.resolve(REAL.validatorIndex, 100)).kind, 'bound')
})

test('the guardian cursor never moves backward', async () => {
	const store = new MemGuardianStore()
	await syncedWith(store, [], 2423547)
	await assert.rejects(store.commit({ changes: [], cursor: 2423546, cursorHash: CURSOR_HASH }), /GUARDIAN_CURSOR_REGRESSED/)
	assert.equal(store.status().guardianCursor, 2423547)
})

test('file store: a committed binding is still there after reopening', async () => {
	const file = tmpFile()
	const first = FileGuardianStore.open(file)
	await syncedWith(first, [bind(REAL.validatorIndex, REAL.guardianId, REAL.beneficiary)])
	const reopened = FileGuardianStore.open(file)
	assert.equal(reopened.unavailable, null)
	assert.deepEqual(reopened.status().H, H)
	assert.deepEqual(await reopened.resolve(REAL.validatorIndex, 2199552), {
		kind: 'bound',
		guardianId: 284n,
		beneficiary: REAL.beneficiary.toLowerCase(),
	})
})

test('file store: a torn last line is an uncommitted commit, ignored and removed on open', async () => {
	const file = tmpFile()
	const first = FileGuardianStore.open(file)
	await syncedWith(first, [bind(REAL.validatorIndex, REAL.guardianId, REAL.beneficiary)])
	appendFileSync(file, '{"v":1,"H":null,"cursor":2423548,"changes":[{"kind":"up')
	const reopened = FileGuardianStore.open(file)
	assert.equal(reopened.unavailable, null)
	assert.equal(reopened.status().guardianCursor, 2423547)
	assert.ok(readFileSync(file, 'utf8').endsWith('\n'), 'the torn tail is removed, so the next append is not buried')
	await reopened.commit({ changes: [], cursor: 2423548, cursorHash: CURSOR_HASH })
	assert.equal(FileGuardianStore.open(file).status().guardianCursor, 2423548)
})

test('file store: a damaged line in the middle makes the store unavailable, not guessed', async () => {
	const file = tmpFile()
	const first = FileGuardianStore.open(file)
	await syncedWith(first, [bind(REAL.validatorIndex, REAL.guardianId, REAL.beneficiary)])
	writeFileSync(file, 'not json\n' + readFileSync(file, 'utf8'))
	const damaged = FileGuardianStore.open(file)
	assert.notEqual(damaged.unavailable, null)
	assert.deepEqual(await damaged.resolve(REAL.validatorIndex, 100), { kind: 'unknown', reason: 'db_unavailable' })
	await assert.rejects(damaged.commit({ changes: [], cursor: 2423548, cursorHash: CURSOR_HASH }), /GUARDIAN_DB_UNAVAILABLE/)
})
