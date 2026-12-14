import { appendFileSync, closeSync, fstatSync, openSync, readFileSync, writeSync } from 'node:fs'
import { canonicalHash } from './canonical'

/** Version written into every segment start. service.ts imports this module, so it cannot import VERSION back; a unit test keeps the two equal. */
export const AUDIT_SEGMENT_VERSION = '0.1.0'
export const AUDIT_SEGMENT_EVENT = 'audit.segment_start'

/**
 * Hash-chained JSONL. Each line carries `prevLineHash` and its own `lineHash` (names chosen so
 * they never collide with event fields such as a tx `hash`), so deleting or editing a line breaks
 * the chain. Never pass passwords, mnemonics or keys in here.
 * Ship the file off-host (journald/rsyslog) — see deploy notes.
 *
 * Cold start reads nothing. The first write of a run first appends a segment start
 * (`'\n' + line + '\n'`): the leading newline isolates a torn line left by a crash, and the
 * segment start records the byte offset where it begins. Each run therefore starts a new hash
 * chain (prev `0x`, seq 0), so the file can grow without ever being read back at start-up.
 */
export class AuditLog {
	private prev = '0x'
	private seq = 0
	private segmentOpen = false

	constructor(private readonly path: string) {}

	write(event: Record<string, unknown>): void {
		const { ts: _t, seq: _s, prevLineHash: _p, lineHash: _l, ...rest } = event
		if (!this.segmentOpen) this.openSegment()
		const line: Record<string, unknown> = { ts: new Date().toISOString(), seq: ++this.seq, prevLineHash: this.prev, ...rest }
		const lineHash = canonicalHash(line)
		appendFileSync(this.path, `${JSON.stringify({ ...line, lineHash }, bigintReplacer)}\n`, { mode: 0o640 })
		this.prev = lineHash
	}

	private openSegment(): void {
		const fd = openSync(this.path, 'a', 0o640)
		let lineHash: string
		try {
			const offset = fstatSync(fd).size
			const startedAt = new Date().toISOString()
			const head: Record<string, unknown> = { ts: startedAt, seq: 0, prevLineHash: '0x', event: AUDIT_SEGMENT_EVENT, startedAt, pid: process.pid, version: AUDIT_SEGMENT_VERSION, offset }
			lineHash = canonicalHash(head)
			const bytes = Buffer.from(`\n${JSON.stringify({ ...head, lineHash })}\n`, 'utf8')
			let done = 0
			while (done < bytes.length) done += writeSync(fd, bytes, done, bytes.length - done)
		} finally {
			closeSync(fd)
		}
		this.prev = lineHash
		this.seq = 0
		this.segmentOpen = true
	}
}

export type AuditVerifyReport = { halfLines: number }

type RawLine = { text: string; start: number }

/**
 * Verifies the chain segment by segment; returns the first broken seq or null.
 * A segment start (event, seq 0, prevLineHash `0x`) restarts the chain and must sit exactly at its
 * recorded byte offset, so a truncated or padded earlier segment is caught even though the chain itself restarts.
 * An unparseable line directly before a segment start is a torn line from a crash: it is tolerated and
 * counted in `report.halfLines`. Any other break returns that seq; a broken segment offset returns 0.
 */
export function verifyAuditFile(path: string, report?: AuditVerifyReport): number | null {
	const lines = splitLines(readFileSync(path))
	let prev = '0x'
	let lastSeq = 0
	if (report) report.halfLines = 0
	for (let i = 0; i < lines.length; i++) {
		const { text, start } = lines[i]!
		if (text === '') continue
		let parsed: Record<string, unknown> & { lineHash: string }
		try {
			parsed = JSON.parse(text) as Record<string, unknown> & { lineHash: string }
		} catch {
			if (i + 1 < lines.length && isSegmentStartText(lines[i + 1]!.text)) {
				if (report) report.halfLines++
				continue
			}
			return lastSeq + 1
		}
		const { lineHash, ...line } = parsed
		if (isSegmentStart(line)) {
			if (line.offset !== start - 1 || canonicalHash(line) !== lineHash) return 0
			prev = lineHash
			lastSeq = 0
			continue
		}
		const seq = line.seq as number
		if (line.prevLineHash !== prev || canonicalHash(line) !== lineHash) return seq
		prev = lineHash
		lastSeq = seq
	}
	return null
}

function isSegmentStart(line: Record<string, unknown>): boolean {
	return line.event === AUDIT_SEGMENT_EVENT && line.seq === 0 && line.prevLineHash === '0x'
}

/** Only the line immediately after a torn line counts: a torn line is closed by the segment's own leading newline, so no blank line sits between. */
function isSegmentStartText(text: string): boolean {
	try {
		return isSegmentStart(JSON.parse(text) as Record<string, unknown>)
	} catch {
		return false
	}
}

/** Splits on 0x0a bytes so that `start` is an exact byte offset, even when a line holds multi-byte UTF-8. */
function splitLines(buf: Buffer): RawLine[] {
	const out: RawLine[] = []
	let start = 0
	for (let i = 0; i < buf.length; i++) {
		if (buf[i] === 0x0a) {
			out.push({ text: buf.toString('utf8', start, i), start })
			start = i + 1
		}
	}
	out.push({ text: buf.toString('utf8', start), start })
	return out
}

export function bigintReplacer(_k: string, v: unknown): unknown {
	return typeof v === 'bigint' ? v.toString() : v
}
