/**
 * 项目公钥名单加载与 sha 钉定单测（clProjectPubkeys.ts）。全部使用临时文件，不读项目真实名单以外的数据。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { GUARDIAN_PROJECT_PUBKEYS_COUNT, GUARDIAN_PROJECT_PUBKEYS_SHA256, defaultProjectPubkeysFile, loadProjectPubkeys } from './clProjectPubkeys'

function tmpList(doc: unknown): { dir: string; file: string; sha: string } {
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-pubkeys-'))
	const file = path.join(dir, 'list.json')
	const bytes = Buffer.from(JSON.stringify(doc), 'utf8')
	writeFileSync(file, bytes)
	return { dir, file, sha: createHash('sha256').update(bytes).digest('hex') }
}

const K1 = '0x' + '11'.repeat(48)
const K2 = '0x' + '22'.repeat(48)

test('a list whose file SHA256 and count match is loaded, lowercase, in file order', () => {
	const { dir, file, sha } = tmpList({ count: 2, pubkeys: ['0x' + 'AB'.repeat(48), K2] })
	try {
		assert.deepEqual(loadProjectPubkeys(file, sha, 2), ['0x' + 'ab'.repeat(48), K2])
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('a SHA256 mismatch throws (the pin is checked on every use)', () => {
	const { dir, file } = tmpList({ count: 2, pubkeys: [K1, K2] })
	try {
		assert.throws(() => loadProjectPubkeys(file, 'ab'.repeat(32), 2), /SHA256 mismatch/)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('a count that differs from the expected count throws, and so does a duplicate pubkey', () => {
	const a = tmpList({ count: 3, pubkeys: [K1, K2] })
	const b = tmpList({ count: 2, pubkeys: [K1, K1] })
	try {
		assert.throws(() => loadProjectPubkeys(a.file, a.sha, 2), /count 3 is not 2/)
		assert.throws(() => loadProjectPubkeys(b.file, b.sha, 2), /duplicate pubkey/)
	} finally {
		rmSync(a.dir, { recursive: true, force: true })
		rmSync(b.dir, { recursive: true, force: true })
	}
})

test('the pinned constants are the shipped list: a 2000-entry SHA256 pin and a default path under deployments', () => {
	assert.equal(GUARDIAN_PROJECT_PUBKEYS_COUNT, 2000)
	assert.match(GUARDIAN_PROJECT_PUBKEYS_SHA256, /^[0-9a-f]{64}$/)
	assert.match(defaultProjectPubkeysFile(), /deployments[\/\\]conet-lab-mining-pool-pubkeys\.json$/)
})
