import { closeSync, existsSync, fsyncSync, openSync, unlinkSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { sealJournalTail } from './txJournalStream'

/**
 * Append-only transaction journal. A line is durable only after the file data is
 * fsync'd. A newly created file also fsyncs its directory so the name survives a crash.
 * An unterminated tail is sealed with a newline before the next line is added and is never
 * truncated (S62-A): a truncated residue is evidence and stays in place, where the loader keeps the
 * journal untrusted. Lines that do not parse are ignored on read, which keeps journals written
 * before request hashes existed.
 */
export function parseJournal(text: string): unknown[] {
	const records: unknown[] = []
	for (const line of text.split('\n')) {
		if (!line.trim()) continue
		try {
			records.push(JSON.parse(line) as unknown)
		} catch {
			/* torn or partial line */
		}
	}
	return records
}

export function appendDurableJournalLine(path: string, line: string): void {
	if (!line.endsWith('\n')) throw new Error('tx journal line must end with a newline')
	sealJournalTail(path)
	const created = !existsSync(path)
	const fd = openSync(path, 'a', 0o640)
	try {
		writeAll(fd, Buffer.from(line, 'utf8'))
		fsyncSync(fd)
	} finally {
		closeSync(fd)
	}
	if (!created) return
	try {
		fsyncDirectory(dirname(path))
	} catch (err) {
		try { unlinkSync(path) } catch { /* the failed name must not become the next intent */ }
		const detail = err instanceof Error ? err.message : String(err)
		throw new Error(`tx journal directory sync failed: ${detail}`)
	}
}

function writeAll(fd: number, buf: Buffer): void {
	let offset = 0
	while (offset < buf.length) {
		const wrote = writeSync(fd, buf, offset)
		if (wrote <= 0) throw new Error('tx journal short write')
		offset += wrote
	}
}

function fsyncDirectory(dir: string): void {
	const fd = openSync(dir, 'r')
	try {
		fsyncSync(fd)
	} finally {
		closeSync(fd)
	}
}
