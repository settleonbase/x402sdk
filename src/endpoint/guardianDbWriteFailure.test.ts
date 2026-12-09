import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { FileGuardianStore, type BoundaryH, type GuardianCommit } from './guardianDb'

// FIXTURE-SYNTHETIC: boundary and cursor hashes used only to exercise the commit path.
const H: BoundaryH = { blockNumber: 100, blockHash: '0x' + 'ab'.repeat(32) }
const first: GuardianCommit = { H, snapshotComplete: true, changes: [], cursor: 100, cursorHash: H.blockHash }
const second: GuardianCommit = { changes: [], cursor: 101, cursorHash: '0x' + 'ee'.repeat(32) }

function tmpFile(): string {
	const base = process.env.VDR_TEST_TMP || tmpdir()
	mkdirSync(base, { recursive: true })
	return path.join(mkdtempSync(path.join(base, 'guardian-wf-')), 'guardian.jsonl')
}

/** Writes `keep` bytes of the line, then throws, once. The fragment stays in the file unless the store cuts it back. */
function failWriteHalfway(keep: number): () => void {
	const real = fs.writeSync
	let armed = true
	fs.writeSync = ((fd: number, buf: Buffer, off: number, len: number) => {
		if (!armed) return real(fd, buf, off, len)
		armed = false
		real(fd, buf, off, Math.min(keep, len))
		throw new Error('injected: disk write failed halfway')
	}) as unknown as typeof fs.writeSync
	return () => {
		fs.writeSync = real
	}
}

/** Fails the first fsync after the whole line is written. */
function failFsyncOnce(): () => void {
	const real = fs.fsyncSync
	let armed = true
	fs.fsyncSync = ((fd: number) => {
		if (armed) {
			armed = false
			throw new Error('injected: fsync failed')
		}
		return real(fd)
	}) as typeof fs.fsyncSync
	return () => {
		fs.fsyncSync = real
	}
}

test('a write that stops halfway is cut back: the file returns to its size before the commit, memory does not move, and a later commit appends cleanly', async () => {
	const file = tmpFile()
	const store = FileGuardianStore.open(file)
	await store.commit(first)
	const sizeBefore = fs.statSync(file).size
	const restore = failWriteHalfway(10)
	try {
		await assert.rejects(store.commit(second), /injected: disk write failed halfway/)
	} finally {
		restore()
	}
	assert.equal(fs.statSync(file).size, sizeBefore, 'the fragment is cut back to the pre-commit size')
	assert.equal(store.unavailable, null, 'a cut-back failure does not disable the instance')
	assert.equal(store.status().guardianCursor, 100, 'memory did not advance')
	await store.commit(second)
	const reopened = FileGuardianStore.open(file)
	assert.equal(reopened.unavailable, null)
	assert.equal(reopened.status().guardianCursor, 101)
})

test('an fsync that fails after the whole line is written: the line is cut back, and the file reopens at the earlier state', async () => {
	const file = tmpFile()
	const store = FileGuardianStore.open(file)
	await store.commit(first)
	const sizeBefore = fs.statSync(file).size
	const restore = failFsyncOnce()
	try {
		await assert.rejects(store.commit(second), /injected: fsync failed/)
	} finally {
		restore()
	}
	assert.equal(fs.statSync(file).size, sizeBefore, 'the unsynced line is cut back')
	assert.equal(FileGuardianStore.open(file).status().guardianCursor, 100)
	await store.commit(second)
	assert.equal(FileGuardianStore.open(file).status().guardianCursor, 101)
})

test('when the cut-back also fails the instance is marked unavailable and refuses commits; a reopen reads the file as it is', async () => {
	const file = tmpFile()
	const store = FileGuardianStore.open(file)
	await store.commit(first)
	const realTruncate = fs.ftruncateSync
	fs.ftruncateSync = (() => {
		throw new Error('injected: truncate failed')
	}) as typeof fs.ftruncateSync
	const restore = failWriteHalfway(10)
	try {
		await assert.rejects(store.commit(second), /injected: disk write failed halfway/)
	} finally {
		restore()
		fs.ftruncateSync = realTruncate
	}
	assert.notEqual(store.unavailable, null, 'the instance records that it cannot vouch for the file')
	await assert.rejects(store.commit(second), /GUARDIAN_DB_UNAVAILABLE/)
	const reopened = FileGuardianStore.open(file)
	assert.equal(reopened.unavailable, null, 'the fragment is the last line, so the reopen removes it')
	assert.equal(reopened.status().guardianCursor, 100)
	await reopened.commit(second)
	assert.equal(FileGuardianStore.open(file).status().guardianCursor, 101)
})
