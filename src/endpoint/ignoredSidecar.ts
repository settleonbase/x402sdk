import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ClPayIgnoreReason } from './clPayClassify'
import type { ScanLine } from './vdrDualCursor'

/**
 * Reasons a row may carry in this sidecar. ClPayIgnoreReason (the classifier's own answer) is unchanged. block_cap is the
 * daemon's per-block admission refusal (clBlockCap.ts). block_cap rows are never re-judged by reclassify.
 */
export type ClIgnoreReason = ClPayIgnoreReason | 'block_cap'

/**
 * Ignore sidecar beside the CL ledger.
 * Rows that are classified ignore (bound_over_1cnet / pool_exit_floor / project_exit_floor)
 * live here until B has passed their block or classification changes and the mark is cleared.
 * Ignore rows do not count in Q and do not block watermark B.
 */

export const IGNORED_SIDECAR_SUFFIX = '.ignored.jsonl'

const EVENT_KEY_RE = /^0x[0-9a-f]{64}$/
const DEC_RE = /^(0|[1-9][0-9]*)$/
const REASONS = new Set<ClIgnoreReason>(['bound_over_1cnet', 'pool_exit_floor', 'project_exit_floor', 'block_cap'])

/**
 * Amount and validator index of a row whose source did not store them (a legacy overcap row). Such a row is listed and never judged
 * or paid. Nothing here writes 0 as a placeholder.
 */
export const IGNORED_UNKNOWN_AMOUNT = 'unknown'

export type IgnoredRow = {
	eventKey: string
	blockNumber: number
	withdrawalIndex: number
	/** null: the source stored no validator index. */
	validatorIndex: number | null
	/** A decimal wei string, or IGNORED_UNKNOWN_AMOUNT when the source stored no amount. */
	amount: string
	reason: ClIgnoreReason
	scanLine: ScanLine
}

/** A row the re-judgement can use: it has both an amount and a validator index. */
export function isJudgeableIgnoredRow(row: IgnoredRow): row is IgnoredRow & { validatorIndex: number } {
	return row.amount !== IGNORED_UNKNOWN_AMOUNT && row.validatorIndex !== null
}

type Rec = { offset: number; length: number; blockNumber: number; reason: ClIgnoreReason; row: IgnoredRow }

export function ignoredSidecarPath(stateFile: string): string {
	return stateFile + IGNORED_SIDECAR_SUFFIX
}

function checksum(json: string): string {
	return crypto.createHash('sha256').update(json, 'utf8').digest('hex')
}

function lineFor(record: Record<string, unknown>): Buffer {
	const json = JSON.stringify(record)
	return Buffer.from(`${checksum(json)}\t${json}\n`, 'utf8')
}

function validRow(raw: Record<string, unknown>): IgnoredRow | null {
	if (typeof raw.eventKey !== 'string' || !EVENT_KEY_RE.test(raw.eventKey)) return null
	if (!Number.isSafeInteger(raw.blockNumber) || (raw.blockNumber as number) < 0) return null
	if (!Number.isSafeInteger(raw.withdrawalIndex) || (raw.withdrawalIndex as number) < 0) return null
	if (raw.validatorIndex !== null && (!Number.isSafeInteger(raw.validatorIndex) || (raw.validatorIndex as number) < 0)) return null
	if (raw.amount !== IGNORED_UNKNOWN_AMOUNT && (typeof raw.amount !== 'string' || !DEC_RE.test(raw.amount))) return null
	if (typeof raw.reason !== 'string' || !REASONS.has(raw.reason as ClIgnoreReason)) return null
	if (raw.scanLine !== 'historical' && raw.scanLine !== 'realtime') return null
	return {
		eventKey: raw.eventKey,
		blockNumber: raw.blockNumber as number,
		withdrawalIndex: raw.withdrawalIndex as number,
		validatorIndex: raw.validatorIndex as number | null,
		amount: raw.amount as string,
		reason: raw.reason as ClIgnoreReason,
		scanLine: raw.scanLine,
	}
}

export class IgnoredSidecar {
	private index = new Map<string, Rec>()
	private bytes = 0
	private unusable: string | null = null

	private constructor(private readonly filePath: string) {}

	static open(filePath: string): IgnoredSidecar {
		const sidecar = new IgnoredSidecar(filePath)
		if (!fs.existsSync(filePath)) return sidecar
		let buf: Buffer
		try {
			buf = fs.readFileSync(filePath)
		} catch (e) {
			sidecar.unusable = `read: ${(e as Error).message}`
			return sidecar
		}
		sidecar.bytes = buf.length
		let offset = 0
		while (offset < buf.length) {
			const nl = buf.indexOf(0x0a, offset)
			if (nl < 0) {
				// torn tail
				try {
					fs.truncateSync(filePath, offset)
					sidecar.bytes = offset
				} catch (e) {
					sidecar.unusable = `truncate: ${(e as Error).message}`
				}
				break
			}
			const length = nl + 1 - offset
			const line = buf.subarray(offset, nl).toString('utf8')
			const tab = line.indexOf('\t')
			if (tab <= 0) {
				sidecar.unusable = `line at ${offset}: missing checksum`
				sidecar.index.clear()
				return sidecar
			}
			const sum = line.slice(0, tab)
			const json = line.slice(tab + 1)
			if (checksum(json) !== sum) {
				sidecar.unusable = `line at ${offset}: checksum mismatch`
				sidecar.index.clear()
				return sidecar
			}
			let parsed: Record<string, unknown>
			try {
				parsed = JSON.parse(json) as Record<string, unknown>
			} catch {
				sidecar.unusable = `line at ${offset}: bad json`
				sidecar.index.clear()
				return sidecar
			}
			if (parsed.kind === 'clear' && typeof parsed.eventKey === 'string') {
				sidecar.index.delete(parsed.eventKey.toLowerCase())
			} else if (parsed.kind === 'ignore') {
				const row = validRow(parsed)
				if (!row) {
					sidecar.unusable = `line at ${offset}: bad ignore row`
					sidecar.index.clear()
					return sidecar
				}
				sidecar.index.set(row.eventKey.toLowerCase(), {
					offset,
					length,
					blockNumber: row.blockNumber,
					reason: row.reason,
					row,
				})
			}
			offset = nl + 1
		}
		return sidecar
	}

	get unavailable(): string | null {
		return this.unusable
	}

	has(eventKey: string): boolean {
		return this.index.has(eventKey.toLowerCase())
	}

	keys(): string[] {
		return [...this.index.keys()]
	}

	/** Every live ignore mark with its full row, for re-classification above the paid prefix. */
	rows(): IgnoredRow[] {
		return [...this.index.values()].map((rec) => ({ ...rec.row }))
	}

	reasonOf(eventKey: string): ClIgnoreReason | null {
		return this.index.get(eventKey.toLowerCase())?.reason ?? null
	}

	count(): number {
		return this.index.size
	}

	/** Append ignore marks. Returns how many new keys were written. */
	mark(rows: readonly IgnoredRow[]): number {
		if (this.unusable) throw new Error(`IGNORED_SIDECAR_UNUSABLE: ${this.unusable}`)
		if (!rows.length) return 0
		const parts: Buffer[] = []
		let n = 0
		let cursor = this.bytes
		for (const row of rows) {
			const key = row.eventKey.toLowerCase()
			if (this.index.has(key)) continue
			if (!validRow({ ...row, eventKey: key })) throw new Error('IGNORED_ROW_MALFORMED')
			const buf = lineFor({ kind: 'ignore', ...row, eventKey: key })
			parts.push(buf)
			this.index.set(key, {
				offset: cursor,
				length: buf.length,
				blockNumber: row.blockNumber,
				reason: row.reason,
				row: { ...row, eventKey: key },
			})
			cursor += buf.length
			n++
		}
		if (!parts.length) return 0
		this.append(Buffer.concat(parts))
		return n
	}

	/**
	 * Re-mark a key with a new reason (classification changed, still ignored). Appends one ignore line and never removes the old
	 * one first: on load the last ignore line for a key wins, so a crash between writes cannot lose the mark.
	 */
	remark(row: IgnoredRow): void {
		if (this.unusable) throw new Error(`IGNORED_SIDECAR_UNUSABLE: ${this.unusable}`)
		const key = row.eventKey.toLowerCase()
		if (!validRow({ ...row, eventKey: key })) throw new Error('IGNORED_ROW_MALFORMED')
		const offset = this.bytes
		const buf = lineFor({ kind: 'ignore', ...row, eventKey: key })
		this.append(buf)
		this.index.set(key, { offset, length: buf.length, blockNumber: row.blockNumber, reason: row.reason, row: { ...row, eventKey: key } })
	}

	/** Clear ignore marks (classification changed before B passed). */
	clear(eventKeys: readonly string[]): number {
		if (this.unusable) throw new Error(`IGNORED_SIDECAR_UNUSABLE: ${this.unusable}`)
		const parts: Buffer[] = []
		let n = 0
		for (const raw of eventKeys) {
			const key = raw.toLowerCase()
			if (!this.index.has(key)) continue
			parts.push(lineFor({ kind: 'clear', eventKey: key }))
			this.index.delete(key)
			n++
		}
		if (!parts.length) return 0
		this.append(Buffer.concat(parts))
		return n
	}

	private append(bytes: Buffer): void {
		fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
		const fd = fs.openSync(this.filePath, 'a', 0o600)
		try {
			let off = 0
			while (off < bytes.length) off += fs.writeSync(fd, bytes, off, bytes.length - off)
			fs.fsyncSync(fd)
			this.bytes += bytes.length
		} finally {
			fs.closeSync(fd)
		}
	}
}
