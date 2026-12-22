import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AuditLog } from '../src/audit'
import { Keyring } from '../src/keyring'
import { forEachJournalLine } from '../src/txJournalStream'
import { TxManager } from '../src/txManager'

// S62-A large-journal check: a journal past the 512 MiB V8 string ceiling must load through the streaming
// reader, and a startup load must leave it unchanged (automatic compaction is off by default). Runs in a private temp directory
// under /private/tmp and deletes it afterwards. Not a product switch; no product code is changed for it.

const ADDR = '0x' + '11'.repeat(20)
const TARGET_BYTES = 600 * 1024 * 1024 + 4096

function line(id: string, nonce: number): string {
	return JSON.stringify({
		id, client: 'cl-client', idempotencyKey: `key-${id}`, status: nonce % 2 ? 'sent' : 'mined', nonce,
		chainId: 224422, from: ADDR, to: ADDR, hash: '0x' + nonce.toString(16).padStart(64, '0'), hashes: [],
		data: '0x', value: '0', createdAt: '2026-12-21T00:00:00.000Z', updatedAt: '2026-12-21T00:00:00.000Z',
		pad: 'x'.repeat(120),
	})
}

test('a 600 MiB journal: the whole-file read fails, the streaming reader and startup compaction succeed', { timeout: 600_000 }, () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 's62a-big-')))
	try {
		const path = join(dir, 'txjournal.jsonl')
		const fd = openSync(path, 'w')
		let rows = 0
		let bytes = 0
		const ids = ['h1', 'h2', 'h3']
		const block: string[] = []
		while (bytes < TARGET_BYTES) {
			const text = line(ids[rows % 3]!, rows) + '\n'
			block.push(text)
			bytes += Buffer.byteLength(text)
			rows++
			if (block.length === 20_000) {
				writeSync(fd, block.join(''))
				block.length = 0
			}
		}
		if (block.length) writeSync(fd, block.join(''))
		closeSync(fd)
		const size = statSync(path).size
		assert.ok(size > 512 * 1024 * 1024, `the sample is past the 512 MiB ceiling (${size} bytes)`)

		// The former path: one whole-file string. Node 22 refuses a string this long.
		assert.throws(() => readFileSync(path, 'utf8'), /longer than|too long|ERR_STRING_TOO_LONG|Invalid string length/)

		// The streaming reader reads every line.
		let seen = 0
		const started = Date.now()
		forEachJournalLine(path, () => { seen++ })
		const streamMs = Date.now() - started
		assert.equal(seen, rows, 'the streaming reader visits every row')

		// Startup load with the default threshold: automatic compaction is off, so the journal must stay as it was.
		const sha = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex')
		const before = sha(path)
		const t0 = Date.now()
		const manager = new TxManager({ 224422: { rpcUrls: ['http://127.0.0.1:1'] } }, new Keyring(), new AuditLog(join(dir, 'audit-s62a-big.jsonl')),
			{ send() {} }, path, 1)
		const loadMs = Date.now() - t0
		const p = manager as unknown as Record<string, any>
		try {
			assert.equal(statSync(path).size, size, 'startup leaves the journal byte count unchanged')
			assert.equal(sha(path), before, 'startup leaves the journal sha256 unchanged')
			assert.equal(existsSync(`${path}.compact-tmp`), false, 'no compaction temp file is left behind')
			assert.equal(p.records.size, ids.length, 'each id is loaded once, from its last row')
			for (const id of ids) assert.ok(p.records.has(id))
			assert.equal(p.clJournalTrusted, true, 'a clean journal loads trusted')
		} finally {
			manager.stop()
		}
		const rss = process.resourceUsage().maxRSS // Node reports KiB
		console.log(JSON.stringify({ sampleBytes: size, rows, streamMs, startupLoadMs: loadMs, maxRSSKiB: rss }))
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})
