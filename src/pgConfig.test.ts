import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, test } from 'node:test'
import { resolveBeamioPgConnectionString } from './pgConfig.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })

function fixture(contents?: string | Buffer): { root: string; file: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-config-'))
  roots.push(root)
  const file = path.join(root, 'pg-url')
  if (contents !== undefined) fs.writeFileSync(file, contents, { mode: 0o600 })
  if (fs.existsSync(file)) fs.chmodSync(file, 0o600)
  return { root, file }
}

function read(file: string, expectedUid = process.getuid!()): string {
  return resolveBeamioPgConnectionString({ env: { BEAMIO_PG_URL_FILE: file }, expectedUid })
}

function rejects(file: string, expectedUid?: number): void {
  assert.throws(() => read(file, expectedUid), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /^PG-URL-CONFIG-ERROR: [A-Z0-9_]+$/)
    assert.doesNotMatch(error.message, /synthetic-secret|alice|postgres(?:ql)?:\/\//)
    return true
  })
}

test('valid 600 localhost IPv4 URI', () => { const { file } = fixture('postgres://alice:synthetic-secret@127.0.0.1/db'); assert.equal(read(file), 'postgres://alice:synthetic-secret@127.0.0.1/db') })
test('valid 600 localhost name URI', () => { const { file } = fixture('postgresql://alice:synthetic-secret@localhost/db'); assert.ok(read(file).startsWith('postgresql://')) })
test('valid 600 IPv6 loopback URI', () => { const { file } = fixture('postgres://alice:synthetic-secret@[::1]/db'); assert.ok(read(file).includes('[::1]')) })
test('valid local Unix socket URI', () => { const { root } = fixture(); const socket = path.join(root, 'socket'); fs.mkdirSync(socket); const file = path.join(root, 'pg-url'); fs.writeFileSync(file, `postgres://alice:synthetic-secret@localhost/db?host=${socket}`, { mode: 0o600 }); fs.chmodSync(file, 0o600); assert.ok(read(file).includes('host=')) })
test('missing file fails closed', () => { const { file } = fixture(); rejects(file) })
test('mode 644 is rejected', () => { const { file } = fixture('postgres://alice:synthetic-secret@localhost/db'); fs.chmodSync(file, 0o644); rejects(file) })
test('mode 640 is rejected', () => { const { file } = fixture('postgres://alice:synthetic-secret@localhost/db'); fs.chmodSync(file, 0o640); rejects(file) })
test('symbolic link is rejected', () => { const { root, file } = fixture('postgres://alice:synthetic-secret@localhost/db'); const link = path.join(root, 'link'); fs.symlinkSync(file, link); rejects(link) })
test('nonmatching uid is rejected', () => { const { file } = fixture('postgres://alice:synthetic-secret@localhost/db'); rejects(file, process.getuid!() + 1) })
test('multiple lines are rejected', () => { const { file } = fixture('postgres://alice:synthetic-secret@localhost/db\nsecond'); rejects(file) })
test('empty file is rejected', () => { const { file } = fixture(''); rejects(file) })
test('NUL byte is rejected', () => { const { file } = fixture(Buffer.from('postgres://alice:synthetic-secret@localhost/db\0')); rejects(file) })
test('external host is rejected', () => { const { file } = fixture('postgres://alice:synthetic-secret@example.invalid/db'); rejects(file) })
test('absolute environment path override is accepted', () => { const { file } = fixture('postgres://alice:synthetic-secret@localhost/db'); assert.ok(read(file).includes('localhost')) })
test('relative environment path is rejected', () => { rejects('relative/pg-url') })
test('parent traversal environment path is rejected', () => { rejects('/tmp/../pg-url') })
test('error remains redacted', () => { const { file } = fixture('postgres://alice:synthetic-secret@example.invalid/db'); assert.throws(() => read(file), (error: unknown) => { const message = String(error); assert.doesNotMatch(message, /synthetic-secret|alice|example\.invalid/); return true }) })
