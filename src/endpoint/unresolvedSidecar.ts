import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Parked (unresolved) reward rows, kept beside the state ledger in an append-only file (CL-1204D R33, plan A).
 *
 * The main ledger no longer holds them. Each line is `<sha256 of the JSON>\t<JSON>\n`, written and fsync'd before the
 * cursor that depends on it is written. Two record kinds:
 *  - park: one unresolved reward row (eventKey, block, index, validator, amount, scan line, reason);
 *  - done: the row left the sidecar, because it was promoted to pending, or it already has a home (see load).
 * Memory holds only an index from eventKey to the byte position of its park line, the validator and block needed to
 * resolve it, and two counters. Row bodies are read from the file when they are needed.
 *
 * Load: complete lines are verified. A torn last line (no newline) is removed and reported. A complete line that fails
 * its checksum or schema makes the sidecar unusable (fail closed): nothing is parked or promoted until it is repaired.
 * A row whose key already has a home (pending, an intent, or a hold) is dropped at load, with a done record, so a crash
 * between a promotion and its done record cannot pay the row twice.
 * Compaction rewrites only the live park lines to a temporary file, fsyncs it, renames it over the sidecar and fsyncs the
 * directory. A leftover temporary file from an interrupted compaction is removed at the next load.
 */

export const UNRESOLVED_SIDECAR_SUFFIX = '.unresolved.jsonl'
/** Compaction runs only once at least this many lines are dead (tombstones and duplicates) and they outnumber the live rows. */
export const UNRESOLVED_COMPACT_MIN_DEAD = 1000

const EVENT_KEY_RE = /^0x[0-9a-f]{64}$/
const DEC_RE = /^(0|[1-9][0-9]*)$/

export type ParkedRow = {
	eventKey: string
	blockNumber: number
	withdrawalIndex: number
	validatorIndex: number
	amount: string
	scanLine: 'historical' | 'realtime'
	reason: string
}

type Rec = { validatorIndex: number; blockNumber: number; offset: number; length: number; reason: string; validUnbound: boolean }

export type SidecarLoadReport = {
	/** Bytes removed from a torn last line (0 when none). */
	tornBytes: number
	/** Park lines whose key was already parked earlier in the file. */
	duplicates: number
	/** Keys dropped at load because they already have a home; each gets a done record. */
	deduped: number
	/** Leftover compaction temporary files removed. */
	staleTemps: string[]
}

export function unresolvedSidecarPath(stateFile: string): string {
	return stateFile + UNRESOLVED_SIDECAR_SUFFIX
}

function checksum(json: string): string {
	return crypto.createHash('sha256').update(json, 'utf8').digest('hex')
}

function lineFor(record: Record<string, unknown>): Buffer {
	const json = JSON.stringify(record)
	return Buffer.from(`${checksum(json)}\t${json}\n`, 'utf8')
}

function validRow(raw: Record<string, unknown>): ParkedRow | null {
	if (typeof raw.eventKey !== 'string' || !EVENT_KEY_RE.test(raw.eventKey)) return null
	if (!Number.isSafeInteger(raw.blockNumber) || (raw.blockNumber as number) < 0) return null
	if (!Number.isSafeInteger(raw.withdrawalIndex) || (raw.withdrawalIndex as number) < 0) return null
	if (!Number.isSafeInteger(raw.validatorIndex) || (raw.validatorIndex as number) < 0) return null
	if (typeof raw.amount !== 'string' || !DEC_RE.test(raw.amount)) return null
	if (raw.scanLine !== 'historical' && raw.scanLine !== 'realtime') return null
	if (typeof raw.reason !== 'string' || raw.reason.length === 0) return null
	return {
		eventKey: raw.eventKey,
		blockNumber: raw.blockNumber as number,
		withdrawalIndex: raw.withdrawalIndex as number,
		validatorIndex: raw.validatorIndex as number,
		amount: raw.amount,
		scanLine: raw.scanLine,
		reason: raw.reason,
	}
}

function parseLine(text: string): Record<string, unknown> {
	const tab = text.indexOf('\t')
	if (tab !== 64) throw new Error('line has no checksum')
	const hash = text.slice(0, tab)
	const json = text.slice(tab + 1)
	if (checksum(json) !== hash) throw new Error('checksum mismatch')
	const parsed = JSON.parse(json) as unknown
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('record is not an object')
	return parsed as Record<string, unknown>
}

export class UnresolvedSidecar {
	private readonly index = new Map<string, Rec>()
	private unknownCount = 0
	private validUnboundCount = 0
	private readonly reasonCounts = new Map<string, number>()
	private bytes = 0
	/** Complete lines in the file (park, done and duplicates). Dead lines are these minus the live rows. */
	private lines = 0
	private fd: number | null = null
	private failed: string | null = null

	private constructor(private readonly file: string) {}

	/**
	 * Opens (creating if missing) and loads the sidecar. `isHome` says whether a key already has a home in the ledger; such
	 * rows are dropped with a done record. Throws on a corrupt complete line or an unreadable file (fail closed).
	 */
	static open(file: string, isHome: (eventKey: string) => boolean): { sidecar: UnresolvedSidecar; report: SidecarLoadReport } {
		const sidecar = new UnresolvedSidecar(file)
		const report: SidecarLoadReport = { tornBytes: 0, duplicates: 0, deduped: 0, staleTemps: [] }
		const dir = path.dirname(file)
		const prefix = path.basename(file) + '.compact-'
		for (const name of fs.readdirSync(dir)) {
			if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue
			fs.unlinkSync(path.join(dir, name))
			report.staleTemps.push(name)
		}
		const created = !fs.existsSync(file)
		sidecar.fd = fs.openSync(file, 'a+', 0o600)
		if (created) fsyncDir(dir)
		fs.fchmodSync(sidecar.fd, 0o600)

		const toDone: string[] = []
		let offset = 0
		let pending = ''
		let pendingStart = 0
		const buf = Buffer.alloc(1 << 20)
		const readFd = fs.openSync(file, 'r')
		try {
			for (;;) {
				const n = fs.readSync(readFd, buf, 0, buf.length, offset)
				if (n === 0) break
				let chunk = pending + buf.toString('utf8', 0, n)
				let cursorInChunk = 0
				for (;;) {
					const nl = chunk.indexOf('\n', cursorInChunk)
					if (nl < 0) break
					const text = chunk.slice(cursorInChunk, nl)
					const lineBytes = Buffer.byteLength(text, 'utf8') + 1
					const lineOffset = pendingStart
					sidecar.loadLine(text, lineOffset, lineBytes, isHome, toDone, report)
					pendingStart += lineBytes
					cursorInChunk = nl + 1
				}
				pending = chunk.slice(cursorInChunk)
				offset += n
				chunk = ''
			}
		} finally {
			fs.closeSync(readFd)
		}
		if (pending.length > 0) {
			report.tornBytes = Buffer.byteLength(pending, 'utf8')
			fs.ftruncateSync(sidecar.fd, pendingStart)
			fs.fsyncSync(sidecar.fd)
		}
		sidecar.bytes = pendingStart
		if (toDone.length) {
			for (const key of toDone) sidecar.appendDone(key, 'home')
			report.deduped = toDone.length
		}
		return { sidecar, report }
	}

	private loadLine(
		text: string,
		lineOffset: number,
		lineBytes: number,
		isHome: (eventKey: string) => boolean,
		toDone: string[],
		report: SidecarLoadReport
	): void {
		let record: Record<string, unknown>
		try {
			record = parseLine(text)
		} catch (e) {
			throw new Error(`UNRESOLVED_SIDECAR_CORRUPT ${this.file} at byte ${lineOffset}: ${(e as Error).message}`)
		}
		this.lines += 1
		if (record.op === 'done') {
			if (typeof record.eventKey !== 'string' || !EVENT_KEY_RE.test(record.eventKey)) {
				throw new Error(`UNRESOLVED_SIDECAR_CORRUPT ${this.file} at byte ${lineOffset}: done record key invalid`)
			}
			this.remove(record.eventKey.toLowerCase())
			return
		}
		if (record.op !== 'park') throw new Error(`UNRESOLVED_SIDECAR_CORRUPT ${this.file} at byte ${lineOffset}: unknown op`)
		const row = validRow(record)
		if (!row) throw new Error(`UNRESOLVED_SIDECAR_CORRUPT ${this.file} at byte ${lineOffset}: park record invalid`)
		const key = row.eventKey.toLowerCase()
		if (this.index.has(key)) {
			report.duplicates += 1
			return
		}
		if (isHome(key)) {
			toDone.push(key)
			return
		}
		this.add(key, row, lineOffset, lineBytes)
	}

	private add(key: string, row: ParkedRow, offset: number, length: number): void {
		const validUnbound = row.reason.startsWith('validUnbound:')
		this.index.set(key, { validatorIndex: row.validatorIndex, blockNumber: row.blockNumber, offset, length, reason: row.reason, validUnbound })
		if (validUnbound) this.validUnboundCount += 1
		else this.unknownCount += 1
		this.reasonCounts.set(row.reason, (this.reasonCounts.get(row.reason) ?? 0) + 1)
	}

	private remove(key: string): void {
		const rec = this.index.get(key)
		if (!rec) return
		this.index.delete(key)
		if (rec.validUnbound) this.validUnboundCount -= 1
		else this.unknownCount -= 1
		const left = (this.reasonCounts.get(rec.reason) ?? 1) - 1
		if (left > 0) this.reasonCounts.set(rec.reason, left)
		else this.reasonCounts.delete(rec.reason)
	}

	private fdOrThrow(): number {
		if (this.failed !== null) throw new Error(`UNRESOLVED_SIDECAR_UNAVAILABLE: ${this.failed}`)
		if (this.fd === null) throw new Error('UNRESOLVED_SIDECAR_CLOSED')
		return this.fd
	}

	private writeLines(lines: Buffer): void {
		const fd = this.fdOrThrow()
		try {
			let off = 0
			while (off < lines.length) off += fs.writeSync(fd, lines, off, lines.length - off)
			fs.fsyncSync(fd)
		} catch (e) {
			// A partial write leaves a torn tail. The sidecar refuses further writes until it is reopened (and the tail removed).
			this.failed = (e as Error).message
			throw e
		}
	}

	/** Appends park records (fsync) and then indexes them. A key already parked or with a home is skipped. */
	park(rows: readonly ParkedRow[], isHome: (eventKey: string) => boolean): number {
		const fresh: Array<{ key: string; row: ParkedRow; line: Buffer }> = []
		const seen = new Set<string>()
		for (const row of rows) {
			const key = row.eventKey.toLowerCase()
			if (seen.has(key) || this.index.has(key) || isHome(key)) continue
			seen.add(key)
			const normalized = { ...row, eventKey: key }
			fresh.push({ key, row: normalized, line: lineFor({ op: 'park', ...normalized }) })
		}
		if (!fresh.length) return 0
		const all = Buffer.concat(fresh.map((f) => f.line))
		const start = this.bytes
		this.writeLines(all)
		let off = start
		for (const f of fresh) {
			this.add(f.key, f.row, off, f.line.length)
			off += f.line.length
		}
		this.bytes = off
		this.lines += fresh.length
		return fresh.length
	}

	private appendDone(key: string, why: string): void {
		const line = lineFor({ op: 'done', eventKey: key, why })
		this.writeLines(line)
		this.bytes += line.length
		this.lines += 1
	}

	/** Records that the given keys left the sidecar (promoted or refused as consumed). Written after the ledger that owns them. */
	tombstone(keys: readonly string[], why: string): void {
		const present = [...new Set(keys.map((k) => k.toLowerCase()))].filter((k) => this.index.has(k))
		if (!present.length) return
		const lines = Buffer.concat(present.map((k) => lineFor({ op: 'done', eventKey: k, why })))
		this.writeLines(lines)
		for (const k of present) this.remove(k)
		this.bytes += lines.length
		this.lines += present.length
	}

	/** The park record of a live row, read from the file and checked. */
	readRow(eventKey: string): ParkedRow {
		const rec = this.index.get(eventKey.toLowerCase())
		if (!rec) throw new Error('UNRESOLVED_SIDECAR_NO_SUCH_ROW')
		const fd = this.fdOrThrow()
		const buf = Buffer.alloc(rec.length)
		fs.readSync(fd, buf, 0, rec.length, rec.offset)
		const text = buf.toString('utf8').replace(/\n$/, '')
		const row = validRow(parseLine(text))
		if (!row || row.eventKey !== eventKey.toLowerCase()) throw new Error('UNRESOLVED_SIDECAR_ROW_MISMATCH')
		return row
	}

	/** Validator and block of a live row, for resolution. Memory holds only these. */
	locator(eventKey: string): { validatorIndex: number; blockNumber: number } | undefined {
		const rec = this.index.get(eventKey.toLowerCase())
		return rec ? { validatorIndex: rec.validatorIndex, blockNumber: rec.blockNumber } : undefined
	}

	/** Live keys in index order (a snapshot, so the caller may tombstone while it walks the list). */
	keys(): string[] {
		return [...this.index.keys()]
	}

	has(eventKey: string): boolean {
		return this.index.has(eventKey.toLowerCase())
	}

	counts(): { unknown: number; validUnbound: number; total: number; bytes: number; dead: number; byReason: Record<string, number> } {
		return {
			unknown: this.unknownCount,
			validUnbound: this.validUnboundCount,
			total: this.index.size,
			bytes: this.bytes,
			dead: this.lines - this.index.size,
			byReason: Object.fromEntries(this.reasonCounts),
		}
	}

	/**
	 * Rewrites only the live park lines when dead lines dominate. The temporary file is fsync'd, renamed over the sidecar and
	 * the directory is fsync'd. A failure before the rename leaves the sidecar as it was.
	 */
	compactIfWorthwhile(): boolean {
		const dead = this.lines - this.index.size
		if (dead < UNRESOLVED_COMPACT_MIN_DEAD || dead <= this.index.size) return false
		const fd = this.fdOrThrow()
		const dir = path.dirname(this.file)
		const temp = `${this.file}.compact-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`
		const live = [...this.index.entries()].sort((a, b) => a[1].offset - b[1].offset)
		const tfd = fs.openSync(temp, 'wx', 0o600)
		const newOffsets = new Map<string, number>()
		let written = 0
		try {
			for (const [key, rec] of live) {
				const buf = Buffer.alloc(rec.length)
				fs.readSync(fd, buf, 0, rec.length, rec.offset)
				let off = 0
				while (off < buf.length) off += fs.writeSync(tfd, buf, off, buf.length - off)
				newOffsets.set(key, written)
				written += buf.length
			}
			fs.fsyncSync(tfd)
		} catch (e) {
			fs.closeSync(tfd)
			fs.unlinkSync(temp)
			throw e
		}
		fs.closeSync(tfd)
		try {
			fs.renameSync(temp, this.file)
		} catch (e) {
			fs.unlinkSync(temp)
			throw e
		}
		fsyncDir(dir)
		// The old descriptor now refers to the replaced inode. Reopen the new file before touching the index.
		fs.closeSync(fd)
		try {
			this.fd = fs.openSync(this.file, 'a+', 0o600)
		} catch (e) {
			this.failed = (e as Error).message
			throw e
		}
		for (const [key, rec] of live) {
			rec.offset = newOffsets.get(key)!
		}
		this.bytes = written
		this.lines = this.index.size
		return true
	}

	close(): void {
		if (this.fd !== null) fs.closeSync(this.fd)
		this.fd = null
	}
}

function fsyncDir(dir: string): void {
	const dfd = fs.openSync(dir, 'r')
	try {
		fs.fsyncSync(dfd)
	} finally {
		fs.closeSync(dfd)
	}
}
