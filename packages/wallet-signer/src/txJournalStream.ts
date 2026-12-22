import { closeSync, existsSync, fstatSync, fsyncSync, openSync, readSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * Streaming access to the transaction journal (S62-A, P0-1).
 *
 * The journal used to be read as one string. V8 caps a string at 536870888 characters (Node 22),
 * so a journal past about 512 MiB made the signer fail to start. These helpers read fixed-size
 * byte chunks, split on the 0x0a byte (never part of a multi-byte UTF-8 sequence), and never hold
 * the whole file as one string.
 */

/** Bytes read per chunk. Only this buffer and one pending partial line are held in memory at a time. */
export const JOURNAL_READ_CHUNK_BYTES = 1024 * 1024

/**
 * Visit every newline-terminated line in order. Returns the unterminated tail bytes at end of file
 * (null when the file is empty or ends with a newline). The tail is never passed to `visit`.
 */
export function forEachJournalLine(path: string, visit: (text: string, lineNo: number) => void): { tail: Buffer | null } {
	const fd = openSync(path, 'r')
	try {
		const chunk = Buffer.allocUnsafe(JOURNAL_READ_CHUNK_BYTES)
		let carry: Buffer = Buffer.alloc(0)
		let lineNo = 0
		for (;;) {
			const read = readSync(fd, chunk, 0, chunk.length, null)
			if (read === 0) break
			const view = chunk.subarray(0, read)
			let pos = 0
			while (pos < view.length) {
				const nl = view.indexOf(0x0a, pos)
				if (nl < 0) {
					carry = carry.length === 0 ? Buffer.from(view.subarray(pos)) : Buffer.concat([carry, view.subarray(pos)])
					break
				}
				const piece = view.subarray(pos, nl)
				const line = carry.length === 0 ? piece.toString('utf8') : Buffer.concat([carry, piece]).toString('utf8')
				carry = Buffer.alloc(0)
				visit(line, lineNo)
				lineNo++
				pos = nl + 1
			}
		}
		return { tail: carry.length === 0 ? null : carry }
	} finally {
		closeSync(fd)
	}
}

/**
 * Classify an unterminated tail. A tail that parses as a complete accepted record is a whole record
 * that only lacks its newline: it is kept and the next append seals it with a newline. Anything else
 * is a residue (a truncated write). A residue is never accepted, never skipped silently, and never
 * deleted: it stays in place and keeps the journal untrusted.
 */
export function classifyJournalTail(tail: Buffer, accept: (value: unknown) => boolean): { kind: 'record'; text: string; value: unknown } | { kind: 'residue'; text: string } {
	const text = tail.toString('utf8')
	try {
		const value = JSON.parse(text) as unknown
		if (value && typeof value === 'object' && accept(value)) return { kind: 'record', text, value }
	} catch { /* truncated */ }
	return { kind: 'residue', text }
}

/** Size in bytes, or 0 when the file does not exist. */
export function journalBytes(path: string): number {
	try { return statSync(path).size } catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
		throw error
	}
}

/**
 * Lossless compaction. Only a middle row of an id is removed: a row whose id has an earlier row with
 * the same idempotency scope and a later row. Such a row cannot change the state a reload produces:
 *  - records keeps the last row per id (the last row is always kept);
 *  - the idempotency index is set once by the first row with that scope and never unset, so a later
 *    row of the same scope and id only re-sets the same value;
 *  - the row before a kept row always exists, so the "first sighting" branch never reruns.
 * Rows whose id is protected (fixed PM operations, retire markers) and every line that is not an
 * accepted record (bad JSON, ticket events, residue) are kept verbatim and in order.
 */
export type JournalRowInfo = { id: string; scope: string | null }

export type CompactOptions = {
	/** The loader's acceptance: an accepted transaction row or ticket event. Used for an unterminated tail only. */
	accept: (value: unknown) => boolean
	/** Returns the row info for an accepted transaction row, or null for any other line. */
	describe: (value: unknown) => JournalRowInfo | null
	/** True for rows that must be kept verbatim (fixed PM operation ids, retire markers). */
	protect: (value: unknown) => boolean
}

export type CompactResult = { before: number; after: number; rowsIn: number; rowsDropped: number; tailKept: boolean; tailSealed: boolean }

/**
 * Rewrite `path` without its droppable middle rows. Crash-safe order: write `path.compact-tmp`,
 * fsync it, rename over `path`, fsync the directory. A crash before the rename leaves the original
 * (plus a stale temp file that is removed on the next run). A crash after the rename leaves the
 * compacted file, which loads to the same state. A residue tail is copied verbatim without a newline,
 * so the journal stays untrusted exactly as before.
 */
export function compactJournalFile(path: string, opts: CompactOptions): CompactResult {
	const before = journalBytes(path)
	const tmp = `${path}.compact-tmp`
	if (existsSync(tmp)) unlinkSync(tmp)
	if (before === 0) return { before, after: 0, rowsIn: 0, rowsDropped: 0, tailKept: false, tailSealed: false }

	// Pass 1: for each id, the first and last complete line that carries it, and the scope of its first row.
	const first = new Map<string, { line: number; scope: string | null }>()
	const last = new Map<string, number>()
	const infos: Array<JournalRowInfo | null> = []
	const pass1 = forEachJournalLine(path, (text, lineNo) => {
		let info: JournalRowInfo | null = null
		if (text.trim()) {
			try {
				const value = JSON.parse(text) as unknown
				if (!opts.protect(value)) info = opts.describe(value)
			} catch { info = null }
		}
		infos[lineNo] = info
		if (info) {
			if (!first.has(info.id)) first.set(info.id, { line: lineNo, scope: info.scope })
			last.set(info.id, lineNo)
		}
	})
	const rowsIn = infos.length
	const dropMiddle = (info: JournalRowInfo, lineNo: number): boolean => {
		const f = first.get(info.id)
		return f !== undefined && f.scope !== null && f.line < lineNo && lineNo < last.get(info.id)! && info.scope === f.scope
	}

	// Pass 2: write the kept lines in their original order to the temp file.
	const out = openSync(tmp, 'w', 0o640)
	let rowsDropped = 0
	let tailKept = false
	let tailSealed = false
	try {
		forEachJournalLine(path, (text, lineNo) => {
			const info = infos[lineNo] ?? null
			if (info && dropMiddle(info, lineNo)) {
				rowsDropped++
				return
			}
			writeAll(out, Buffer.from(text + '\n', 'utf8'))
		})
		if (pass1.tail) {
			// A tail is always the last line of its id, so it is never a droppable middle row.
			const verdict = classifyJournalTail(pass1.tail, opts.accept)
			if (verdict.kind === 'record') {
				writeAll(out, Buffer.from(verdict.text + '\n', 'utf8'))
				tailSealed = true
			} else {
				writeAll(out, pass1.tail)
				tailKept = true
			}
		}
		fsyncSync(out)
	} catch (error) {
		closeSync(out)
		try { unlinkSync(tmp) } catch { /* the original stays authoritative */ }
		throw error
	}
	closeSync(out)
	renameSync(tmp, path)
	fsyncDirectory(dirname(path))
	return { before, after: journalBytes(path), rowsIn, rowsDropped, tailKept, tailSealed }
}

/** Append a line to the journal file, sealing an unterminated tail first. Never truncates. */
export function sealJournalTail(path: string): void {
	if (!existsSync(path)) return
	const fd = openSync(path, 'r')
	let last: Buffer
	try {
		const size = fstatSync(fd).size
		if (size === 0) return
		last = Buffer.alloc(1)
		readSync(fd, last, 0, 1, size - 1)
	} finally {
		closeSync(fd)
	}
	if (last[0] === 0x0a) return
	const wfd = openSync(path, 'a')
	try {
		writeAll(wfd, Buffer.from('\n'))
		fsyncSync(wfd)
	} finally {
		closeSync(wfd)
	}
}

function writeAll(fd: number, buf: Buffer): void {
	let offset = 0
	while (offset < buf.length) {
		const wrote = writeSync(fd, buf, offset)
		if (wrote <= 0) throw new Error('journal short write')
		offset += wrote
	}
}

export function fsyncDirectory(dir: string): void {
	const fd = openSync(dir, 'r')
	try {
		fsyncSync(fd)
	} finally {
		closeSync(fd)
	}
}

export type JournalStoreVerdict = 'ok' | 'legacy_data_new_empty' | 'both_nonempty'

/**
 * Startup check across the journal store. Refuses when the legacy path holds data and the new path is empty
 * (a fresh empty journal would silently start from nothing), and when both hold data (ambiguous history).
 */
export function journalStoreVerdict(newPath: string, legacyPath?: string): JournalStoreVerdict {
	if (!legacyPath || legacyPath === newPath) return 'ok'
	const legacyHasData = journalBytes(legacyPath) > 0
	const newHasData = journalBytes(newPath) > 0
	if (legacyHasData && newHasData) return 'both_nonempty'
	if (legacyHasData) return 'legacy_data_new_empty'
	return 'ok'
}
