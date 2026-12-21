import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AuditLog } from '../src/audit'
import { Keyring } from '../src/keyring'
import { TxManager } from '../src/txManager'

test('candidate probing can consult trusted journal senders and refuses an untrusted journal', (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cl-journal-candidates-')))
	const manager = new TxManager({ 224422: { rpcUrls: ['http://127.0.0.1:1'] } }, new Keyring(), new AuditLog(join(dir, 'audit.jsonl')),
		{ send() {} }, join(dir, 'txjournal.jsonl'), 1)
	t.after(() => { manager.stop(); rmSync(dir, { recursive: true, force: true }) })
	const sender = '0x0000000000000000000000000000000000000021'
	const internals = manager as unknown as { records: Map<string, unknown>; clJournalTrusted: boolean }
	internals.records.set('fixture', { rewardLib: false, from: sender })
	assert.deepEqual(manager.journalSenderAddresses(), new Set([sender]))
	internals.clJournalTrusted = false
	assert.throws(() => manager.journalSenderAddresses(), /journal is not trusted/)
})
