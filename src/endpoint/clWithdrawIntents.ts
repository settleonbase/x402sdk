import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ethers } from 'ethers'
import { withdrawRequest, assertStrictlyAscendingRows, CL_WITHDRAW_INTAKE_MAX_ROWS, withdrawBusinessKey, type WithdrawBatchRow } from './clWithdrawBatch'
import { withdrawalEventKey } from './vdrDualCursor'

/**
 * Durable withdraw intents beside the CL ledger.
 *
 * One record per batch: {key, rows:[{block, idx, to, amountWei}], status}. The key is the batch's business key (clWithdrawBatch.ts), so
 * the same rows always have the same key. Statuses:
 *  - OPEN: the batch is persisted before it is offered to the signer (appendOpen). Restart offers the same record again, unchanged.
 *  - CONFIRMED: the signer reported the batch mined. Written before the holds (writeHolds), so a crash after it only writes the holds.
 *  - CLOSED: the batch has left the engine. Normally the holds of every row are durable. A returned batch is CLOSED with no holds: the signer
 *    refused its request, its rows went back to the lane and are offered again under a new key. Terminal.
 *  - HELD: legacy state read as OPEN for observation; no retry permission is reconstructed.
 *
 * The file is `<state>.withdraw-intents.jsonl`. Each line is `<sha256 of the JSON>\t<JSON>\n`, written and fsync'd. The first line is the
 * header {kind:'header', id}: the id is also recorded in the ledger metrics (laneIntentSidecarId), so a deleted or replaced sidecar is refused
 * (fail closed) instead of silently allowing a second payment. Each later line is {kind:'intent', key, rows, status, unknownRun, reverts,
 * revertHash}; the last line of a key wins. A torn last line is retained and blocks writes. A complete line that fails its checksum, its schema or its
 * key makes the sidecar unusable.
 *
 * unknownRun (consecutive UNKNOWN answers after a resend), reverts (distinct REVERTED hashes counted for the key)
 * and revertHash (the last hash counted) survive a restart. A line written before these fields existed has none of them, and reads as 0, 0 and null.
 */

export const WITHDRAW_INTENTS_SUFFIX = '.withdraw-intents.jsonl'
/**
 * The temporary file of a compaction. It is written beside the sidecar and renamed over it. A file with this suffix is never
 * read as the sidecar: a crash before the rename leaves the old sidecar as it was.
 */
export const WITHDRAW_INTENTS_COMPACT_SUFFIX = '.compact.tmp'

export type WithdrawIntentStatus = 'OPEN' | 'CONFIRMED' | 'CLOSED' | 'HELD'

export type WithdrawIntentRecord = {
	/** Absent on legacy records. Never infer a first request during recovery. */
	first?: { canonical: string; fingerprint: string }
	returned?: true
	key: string
	rows: WithdrawBatchRow[]
	status: WithdrawIntentStatus
	/** Consecutive UNKNOWN answers, each after a resend under this key. Cleared by any other status. */
	unknownRun: number
	/** Distinct REVERTED hashes counted for this key, and the last hash counted. */
	reverts: number
	revertHash: string | null
}

/** The counters a status change may carry with it. */
export type WithdrawIntentCounters = Partial<Pick<WithdrawIntentRecord, 'unknownRun' | 'reverts' | 'revertHash'>>

const STATUSES: ReadonlySet<string> = new Set<WithdrawIntentStatus>(['OPEN', 'CONFIRMED', 'CLOSED', 'HELD'])
const KEY_RE = /^vdr-withdraw:0x[0-9a-f]{64}$/
const ID_RE = /^[0-9a-f]{32,128}$/
const HASH_RE = /^0x[0-9a-f]{64}$/
const DEC_RE = /^(0|[1-9][0-9]*)$/

export function withdrawIntentsPath(stateFile: string): string {
	return stateFile + WITHDRAW_INTENTS_SUFFIX
}

function checksum(json: string): string {
	return crypto.createHash('sha256').update(json, 'utf8').digest('hex')
}


/** Writes every byte of the buffer to the file descriptor (the temporary file of a compaction). */
function writeAllBytes(fd: number, bytes: Buffer): void {
	let off = 0
	while (off < bytes.length) {
		const written = fs.writeSync(fd, bytes, off, bytes.length - off)
		if (!written) throw new Error('WITHDRAW_LOG_SHORT_WRITE')
		off += written
	}
}

function lineFor(record: Record<string, unknown>): Buffer {
	const json = JSON.stringify(record)
	return Buffer.from(checksum(json) + '\t' + json + '\n', 'utf8')
}

/** A persisted counter: absent on a line written before these fields existed (0); otherwise a safe non-negative integer, or null (not a counter). */
function counterOf(value: unknown): number | null {
	if (value === undefined) return 0
	if (!Number.isSafeInteger(value) || (value as number) < 0) return null
	return value as number
}

/** Parses one intent line. Null when the line is not a complete, consistent record for this chain and VDR. */
function parseIntent(raw: Record<string, unknown>, chainId: number, vdr: string): WithdrawIntentRecord | null {
	if (typeof raw.key !== 'string' || !KEY_RE.test(raw.key)) return null
	if (typeof raw.status !== 'string' || !STATUSES.has(raw.status)) return null
	const unknownRun = counterOf(raw.unknownRun)
	const reverts = counterOf(raw.reverts)
	if (unknownRun === null || reverts === null) return null
	let revertHash: string | null = null
	if (raw.revertHash !== undefined && raw.revertHash !== null) {
		if (typeof raw.revertHash !== 'string' || !HASH_RE.test(raw.revertHash)) return null
		revertHash = raw.revertHash
	}
	if (!Array.isArray(raw.rows) || raw.rows.length < 1 || raw.rows.length > CL_WITHDRAW_INTAKE_MAX_ROWS) return null
	const rows: WithdrawBatchRow[] = []
	for (const item of raw.rows) {
		if (!item || typeof item !== 'object' || Array.isArray(item)) return null
		const row = item as Record<string, unknown>
		if (!Number.isSafeInteger(row.block) || (row.block as number) < 0) return null
		if (!Number.isSafeInteger(row.idx) || (row.idx as number) < 0) return null
		if (typeof row.to !== 'string' || !ethers.isAddress(row.to)) return null
		if (typeof row.amountWei !== 'string' || !DEC_RE.test(row.amountWei) || BigInt(row.amountWei) === 0n) return null
		rows.push({ block: row.block as number, idx: row.idx as number, to: ethers.getAddress(row.to), amountWei: BigInt(row.amountWei) })
	}
	try {
		assertStrictlyAscendingRows(rows)
		if (withdrawBusinessKey(chainId, vdr, rows) !== raw.key) return null
	} catch {
		return null
	}
	// Legacy HELD records are observed under their original keys, without a send permit.
	const status: WithdrawIntentStatus = raw.status === 'HELD' ? 'OPEN' : (raw.status as WithdrawIntentStatus)
	const record: WithdrawIntentRecord = { key: raw.key, rows, status, unknownRun, reverts, revertHash }
	if (raw.first !== undefined) {
		try {
			const { canonical, fingerprint } = raw.first as NonNullable<WithdrawIntentRecord['first']>
			const rebuilt = withdrawRequest(record, JSON.parse(canonical).keyArray, vdr)
			if (canonical !== JSON.stringify(rebuilt.params) || fingerprint !== rebuilt.fingerprint) return null
			record.first = { canonical, fingerprint }
		} catch { return null }
	}
	if (raw.returned !== undefined) {
		if (raw.returned !== true || status !== 'CLOSED' || !record.first) return null
		record.returned = true
	}
	return record
}

function copyRecord(record: WithdrawIntentRecord): WithdrawIntentRecord {
	return { ...record, ...(record.first && { first: { ...record.first } }), rows: record.rows.map((row) => ({ ...row })) }
}

/**
 * The binding decision between the sidecar and the ledger's laneIntentSidecarId (pure). 'ok': both carry the same id. 'init': neither has
 * an id and the sidecar is absent or empty, so a new header is written and bound. 'adopt': the sidecar has a header and no intents, but
 * the ledger has no id yet (a crash between the two writes), so the header's id is bound. 'unusable': anything else, fail closed.
 */
export function decideWithdrawBinding(input: {
	usable: boolean
	headerId: string | null
	recordCount: number
	ledgerId: string | undefined
}): { verdict: 'ok' | 'init' | 'adopt' | 'unusable'; reason: string } {
	if (!input.usable) return { verdict: 'unusable', reason: 'sidecar_unusable' }
	if (input.headerId === null) {
		if (input.ledgerId === undefined) return { verdict: 'init', reason: 'no_sidecar_no_ledger_id' }
		return { verdict: 'unusable', reason: 'ledger_has_id_but_sidecar_missing' }
	}
	if (input.ledgerId === undefined) {
		if (input.recordCount === 0) return { verdict: 'adopt', reason: 'header_without_ledger_id_and_no_intents' }
		return { verdict: 'unusable', reason: 'intents_without_ledger_id' }
	}
	if (input.ledgerId !== input.headerId) return { verdict: 'unusable', reason: 'ledger_id_differs_from_sidecar_header' }
	return { verdict: 'ok', reason: 'bound' }
}

/**
 * The withdraw probe body is rebuilt from the record alone. Its business key must be the one its rows give on this chain and vdr, the same
 * check the settlement line makes on its rebuilt payment. A mismatch throws, so the probe is not sent. Nothing here reads the chain.
 */
export function assertRebuiltWithdrawIdentity(record: WithdrawIntentRecord, chainId: number, vdr: string): void {
	if (withdrawBusinessKey(chainId, vdr, record.rows) !== record.key) {
		throw new Error('rebuilt CL withdraw differs from its original payment identity')
	}
}

/**
 * Event keys still owed by an unfinished intent (OPEN, CONFIRMED or HELD). A closed intent's rows are in the holds already, and a returned
 * (CLOSED, no holds) intent's rows are not owed: they are read again by the scan. These keys never join a lane, and their blocks keep the
 * watermark (unpaid).
 */
export function withdrawUnfinishedRows(records: readonly WithdrawIntentRecord[]): Array<{ eventKey: string; block: number; idx: number; amountWei: bigint; to: string }> {
	const out: Array<{ eventKey: string; block: number; idx: number; amountWei: bigint; to: string }> = []
	for (const record of records) {
		if (record.status === 'CLOSED') continue
		for (const row of record.rows) out.push({ eventKey: withdrawalEventKey(row.block, row.idx).toLowerCase(), block: row.block, idx: row.idx, amountWei: row.amountWei, to: row.to })
	}
	return out
}

/** One unfinished record in the sidecar's index: its rows (the same array as the record's), its status and its row event keys. */
type UnfinishedEntry = { rows: WithdrawIntentRecord['rows']; status: WithdrawIntentStatus; eventKeys: string[] }

/** The event keys of rows, in row order. Used only where the claim result is not checked (the claim cannot conflict there). */
function eventKeysOf(rows: WithdrawIntentRecord['rows']): string[] {
	return rows.map((row) => withdrawalEventKey(row.block, row.idx).toLowerCase())
}

function bumpCount<K>(counts: Map<K, number>, key: K, delta: 1 | -1): void {
	const next = (counts.get(key) ?? 0) + delta
	if (next > 0) counts.set(key, next)
	else counts.delete(key)
}

export class WithdrawIntentSidecar {
	private records = new Map<string, WithdrawIntentRecord>()
	// Per-ledger (chain, contract). A batch key can change while the source event stays the same.
	private owners = new Map<string, string>()

	/**
	 * Claims the event of every row for the record. Returns the event keys of the rows, in row order, or null when another record
	 * owns one of them (the rows claimed before the conflict stay as they are).
	 */
	private claimRows(record: WithdrawIntentRecord): string[] | null {
		const keys: string[] = []
		for (const row of record.rows) {
			const event = withdrawalEventKey(row.block, row.idx).toLowerCase()
			keys.push(event)
			const owner = this.owners.get(event)
			if (owner && owner !== record.key) return null
			if (record.returned) this.owners.delete(event)
			else this.owners.set(event, record.key)
		}
		return keys
	}

	assertOffer(record: WithdrawIntentRecord, keyArray: string): void {
		this.requireUsable()
		this.assertStable()
		const current = this.records.get(record.key)
		const req = withdrawRequest(record, keyArray, this.vdr)
		if (!current?.first || current.status !== 'OPEN' || current.first.canonical !== JSON.stringify(req.params) ||
			current.first.fingerprint !== req.fingerprint || record.rows.some(row =>
				this.owners.get(withdrawalEventKey(row.block, row.idx).toLowerCase()) !== record.key))
			throw new Error('WITHDRAW_FIRST_REQUEST_UNPROVEN')
	}
	/**
	 * The unfinished index. A key is in it while its latest record is not CLOSED. Hot paths read the unfinished records
	 * through it, so a pass copies the unfinished records and never every record.
	 */
	private openKeys = new Set<string>()
	// The unfinished index, kept in step with openKeys: per unfinished key its rows (by reference), status and event keys. The event keys
	// are computed once, when the record enters the unfinished set. The counts give the event key set and the records per status.
	private unfinishedEntries = new Map<string, UnfinishedEntry>()
	private unfinishedEventCounts = new Map<string, number>()
	private unfinishedStatusCounts = new Map<WithdrawIntentStatus, number>()
	private unfinishedEventKeySnapshot: ReadonlySet<string> | null = null
	private headerId: string | null = null
	private bytes = 0
	private fileStamp?: string
	private stamp(stat: fs.BigIntStats): string {
		if (!stat.isFile() || stat.nlink !== 1n) throw new Error('WITHDRAW_LOG_IDENTITY')
		return [stat.dev, stat.ino, stat.size, stat.ctimeNs].join(':')
	}

	private assertStable(): void {
		try {
			if (!this.fileStamp || this.fileStamp !== this.stamp(fs.lstatSync(this.filePath, { bigint: true })))
				throw new Error('WITHDRAW_LOG_IDENTITY')
		} catch (error) {
			this.unusable = 'withdraw log identity changed'
			throw error
		}
	}
	private unusable: string | null = null
	private loadFailure: string | null = null

	private constructor(
		private readonly filePath: string,
		private readonly chainId: number,
		private readonly vdr: string
	) {}

	/** Loads the sidecar. A missing file is an empty sidecar. A torn tail is preserved. Unknown commits require reconciliation. */
	static open(filePath: string, chainId: number, vdr: string): WithdrawIntentSidecar {
		const sidecar = new WithdrawIntentSidecar(filePath, chainId, vdr)
		if (!fs.existsSync(filePath)) return sidecar
		let buf: Buffer
		try {
			sidecar.fileStamp = sidecar.stamp(fs.lstatSync(filePath, { bigint: true }))
			buf = fs.readFileSync(filePath)
			sidecar.assertStable()
		} catch (e) {
			sidecar.unusable = 'read: ' + (e as Error).message
			sidecar.loadFailure = sidecar.unusable
			return sidecar
		}
		sidecar.bytes = buf.length
		let offset = 0
		let lineNo = 0
		while (offset < buf.length) {
			const nl = buf.indexOf(0x0a, offset)
			if (nl < 0) return sidecar.fail('uncertain tail: preserve journal for reconciliation')
			const line = buf.subarray(offset, nl).toString('utf8')
			const tab = line.indexOf('\t')
			if (tab <= 0) return sidecar.fail('line ' + lineNo + ': missing checksum')
			const json = line.slice(tab + 1)
			if (checksum(json) !== line.slice(0, tab)) return sidecar.fail('line ' + lineNo + ': checksum mismatch')
			let parsed: Record<string, unknown>
			try {
				parsed = JSON.parse(json) as Record<string, unknown>
			} catch {
				return sidecar.fail('line ' + lineNo + ': bad json')
			}
			if (parsed.kind === 'header') {
				if (lineNo !== 0 || typeof parsed.id !== 'string' || !ID_RE.test(parsed.id)) return sidecar.fail('line ' + lineNo + ': bad header')
				sidecar.headerId = parsed.id
			} else if (parsed.kind === 'intent') {
				if (sidecar.headerId === null) return sidecar.fail('line ' + lineNo + ': intent before header')
				const record = parseIntent(parsed, chainId, vdr)
				if (!record) return sidecar.fail('line ' + lineNo + ': bad intent record')
				const prior = sidecar.records.get(record.key)
				if (prior && (prior.first?.canonical !== record.first?.canonical || prior.status === 'CLOSED' ||
					(prior.status === 'CONFIRMED' && record.status === 'OPEN')))
					return sidecar.fail('line ' + lineNo + ': changed binding or invalid transition')
				const keys = sidecar.claimRows(record)
				if (keys === null) return sidecar.fail('line ' + lineNo + ': overlapping source event')
				sidecar.records.set(record.key, record)
				sidecar.track(record, keys)
			} else {
				return sidecar.fail('line ' + lineNo + ': unknown kind')
			}
			offset = nl + 1
			lineNo++
		}
		return sidecar
	}

	private fail(reason: string): WithdrawIntentSidecar {
		this.unusable = reason
		this.loadFailure = reason
		this.records.clear()
		this.openKeys.clear()
		this.unfinishedEntries.clear()
		this.unfinishedEventCounts.clear()
		this.unfinishedStatusCounts.clear()
		this.unfinishedEventKeySnapshot = null
		return this
	}

	/**
	 * Keeps the unfinished index in step with the latest record of a key. The keys are the ones claimRows computed for this record, so
	 * no keccak is computed here. A record that stays unfinished keeps the event keys it had while its rows are the same array.
	 */
	private track(record: WithdrawIntentRecord, keys: string[]): void {
		const prior = this.unfinishedEntries.get(record.key)
		if (prior) {
			this.unfinishedEntries.delete(record.key)
			this.countEntry(prior, -1)
		}
		if (record.status === 'CLOSED') {
			this.openKeys.delete(record.key)
			return
		}
		this.openKeys.add(record.key)
		const eventKeys = prior && prior.rows === record.rows ? prior.eventKeys : keys
		const entry: UnfinishedEntry = { rows: record.rows, status: record.status, eventKeys }
		this.unfinishedEntries.set(record.key, entry)
		this.countEntry(entry, 1)
	}

	private countEntry(entry: UnfinishedEntry, delta: 1 | -1): void {
		for (const eventKey of entry.eventKeys) bumpCount(this.unfinishedEventCounts, eventKey, delta)
		bumpCount(this.unfinishedStatusCounts, entry.status, delta)
		this.unfinishedEventKeySnapshot = null
	}

	/** Rebuilds the counts from the entries kept for the unfinished keys (no keccak). Used after compact reassigns openKeys. */
	private reindexUnfinished(): void {
		this.unfinishedEventCounts.clear()
		this.unfinishedStatusCounts.clear()
		this.unfinishedEventKeySnapshot = null
		for (const [key, entry] of this.unfinishedEntries) {
			if (!this.openKeys.has(key)) this.unfinishedEntries.delete(key)
			else this.countEntry(entry, 1)
		}
	}

	get unavailable(): string | null {
		return this.unusable
	}

	/** The reason the file did not load in full at open (a defect, an unreadable file or an uncertain tail), or null. Set once, at open. */
	get loadFailed(): string | null {
		return this.loadFailure
	}

	get header(): string | null {
		return this.headerId
	}

	count(): number {
		return this.records.size
	}

	get(key: string): WithdrawIntentRecord | undefined {
		const record = this.records.get(key)
		return record ? copyRecord(record) : undefined
	}

	/** Every record in file order of its first line. Copies, so a caller cannot change the sidecar's memory. */
	all(): WithdrawIntentRecord[] {
		return [...this.records.values()].map(copyRecord)
	}

	/**
	 * The records not yet CLOSED (OPEN, CONFIRMED, HELD), as copies. A CLOSED record is not copied here, so the cost
	 * of a pass follows the unfinished records, not the whole file.
	 */
	unfinished(): WithdrawIntentRecord[] {
		const out: WithdrawIntentRecord[] = []
		for (const key of this.openKeys) {
			const record = this.records.get(key)
			if (record) out.push(copyRecord(record))
		}
		return out
	}

	/**
	 * The block of every row of the unfinished records (OPEN, CONFIRMED or HELD), in the order unfinished() reads them.
	 * It copies nothing: the same blocks withdrawUnfinishedRows(unfinished()) gives, without the records or the event keys.
	 */
	unfinishedBlocks(): number[] {
		const out: number[] = []
		for (const key of this.openKeys) {
			const record = this.records.get(key)
			if (!record || record.status === 'CLOSED') continue
			for (const row of record.rows) out.push(row.block)
		}
		return out
	}

	/**
	 * The event keys of the unfinished records (OPEN, CONFIRMED or HELD), as a snapshot. It is the same set as
	 * new Set(withdrawUnfinishedRows(unfinished()).map((row) => row.eventKey)) in every state. The snapshot is never changed after it is
	 * returned: a change of the sidecar makes the next read a new set, and an unchanged sidecar returns the same object. Nothing is copied
	 * from the records and no keccak is computed by a read.
	 */
	unfinishedEventKeys(): ReadonlySet<string> {
		if (this.unfinishedEventKeySnapshot === null) this.unfinishedEventKeySnapshot = new Set(this.unfinishedEventCounts.keys())
		return this.unfinishedEventKeySnapshot
	}

	/** The number of unfinished records with this status. Equal to unfinished().filter((r) => r.status === status).length. */
	unfinishedStatusCount(status: WithdrawIntentStatus): number {
		return this.unfinishedStatusCounts.get(status) ?? 0
	}

	/**
	 * True when test returns true for the status of some unfinished record. The test sees only the status. The method walks the
	 * status counts (one key per status that has unfinished records; zero counts are never stored) and never reads the records,
	 * copies or computes a keccak.
	 * With a test that looks only at status, it gives the same answer as unfinished().some(test).
	 */
	someUnfinishedStatus(test: (record: { status: WithdrawIntentStatus }) => boolean): boolean {
		for (const status of this.unfinishedStatusCounts.keys()) {
			if (test({ status })) return true
		}
		return false
	}

	/** Records whose latest status is CLOSED: the compaction candidates (compact). */
	closedCount(): number {
		return this.records.size - this.openKeys.size
	}

	/** Writes the header of an empty sidecar. */
	writeHeader(id: string): void {
		this.requireUsable()
		if (this.headerId !== null || this.records.size > 0 || this.bytes > 0) throw new Error('WITHDRAW_INTENT_HEADER_EXISTS')
		if (!ID_RE.test(id)) throw new Error('WITHDRAW_INTENT_HEADER_ID_INVALID')
		this.append(lineFor({ kind: 'header', id }))
		this.headerId = id
	}

	/** Persists a new OPEN record for these rows and returns it. Throws if the key already has a record. */
	appendOpen(rows: readonly WithdrawBatchRow[], keyArray?: string): WithdrawIntentRecord {
		this.requireUsable()
		if (this.headerId === null) throw new Error('WITHDRAW_INTENT_HEADER_MISSING')
		assertStrictlyAscendingRows(rows)
		if (rows.length < 1 || rows.length > CL_WITHDRAW_INTAKE_MAX_ROWS) throw new Error('WITHDRAW_INTENT_ROW_COUNT')
		const key = withdrawBusinessKey(this.chainId, this.vdr, rows)
		if (this.records.has(key)) throw new Error('WITHDRAW_INTENT_EXISTS')
		if (rows.some(row => this.owners.has(withdrawalEventKey(row.block, row.idx).toLowerCase())))
			throw new Error('WITHDRAW_EVENT_ALREADY_OWNED')
		const record: WithdrawIntentRecord = { key, rows: rows.map((row) => ({ ...row, to: ethers.getAddress(row.to) })), status: 'OPEN', unknownRun: 0, reverts: 0, revertHash: null }
		if (keyArray !== undefined) {
			const req = withdrawRequest(record, keyArray, this.vdr)
			record.first = { canonical: JSON.stringify(req.params), fingerprint: req.fingerprint }
		}
		this.append(this.lineOf(record))
		const keys = this.claimRows(record)
		this.records.set(key, record)
		this.track(record, keys ?? eventKeysOf(record.rows))
		return copyRecord(record)
	}

	/**
	 * Moves a record to another status by appending its full line, with the counters it carries (the others are kept). The last line of a key
	 * wins on load.
	 */
	setStatus(key: string, status: WithdrawIntentStatus, counters: WithdrawIntentCounters = {}, returned = false): WithdrawIntentRecord {
		this.requireUsable()
		const current = this.records.get(key)
		if (!current) throw new Error('WITHDRAW_INTENT_UNKNOWN')
		if (returned && (current.status !== 'OPEN' || status !== 'CLOSED' || !current.first)) throw new Error('WITHDRAW_RETURN_UNPROVEN')
		const next: WithdrawIntentRecord = {
			...(current.first && { first: current.first }),
			...(returned && { returned: true as const }),
			key,
			rows: current.rows,
			status,
			unknownRun: counters.unknownRun ?? current.unknownRun,
			reverts: counters.reverts ?? current.reverts,
			revertHash: counters.revertHash !== undefined ? counters.revertHash : current.revertHash,
		}
		this.append(this.lineOf(next))
		const keys = this.claimRows(next)
		this.records.set(key, next)
		this.track(next, keys ?? eventKeysOf(next.rows))
		return copyRecord(next)
	}

	/**
	 * Compacts the file. The header and every record that is not CLOSED are kept. A CLOSED record is dropped only when `droppable` says its
	 * holds are durable. Returns the number of records dropped; nothing is written when that is 0.
	 *
	 * The file is replaced atomically (replaceFile). A crash before the rename leaves the old sidecar, and the temporary file is ignored. A
	 * crash after it leaves the new sidecar: the same header and the same unfinished records. A failure after the rename makes the sidecar
	 * unusable, so this process writes nothing more to a file it cannot describe (fail closed).
	 */
	compact(droppable: (record: WithdrawIntentRecord) => boolean): number {
		this.requireUsable()
		if (this.headerId === null) throw new Error('WITHDRAW_INTENT_HEADER_MISSING')
		const kept: WithdrawIntentRecord[] = []
		let dropped = 0
		for (const record of this.records.values()) {
			if (record.status === 'CLOSED' && droppable(copyRecord(record))) dropped += 1
			else kept.push(record)
		}
		if (dropped === 0) return 0
		const body = Buffer.concat([lineFor({ kind: 'header', id: this.headerId }), ...kept.map((record) => this.lineOf(record))])
		this.replaceFile(body)
		this.owners.clear()
		for (const record of kept) if (this.claimRows(record) === null) throw new Error('WITHDRAW_CONFLICT_AFTER_COMPACT')
		this.records = new Map(kept.map((record) => [record.key, record]))
		this.openKeys = new Set(kept.filter((record) => record.status !== 'CLOSED').map((record) => record.key))
		this.reindexUnfinished()
		this.bytes = body.length
		return dropped
	}

	/** The atomic replacement of compact: the temporary file is written and fsync'd, renamed over the sidecar, and the directory is fsync'd. */
	private replaceFile(body: Buffer): void {
		const dir = path.dirname(this.filePath)
		fs.mkdirSync(dir, { recursive: true })
		const tmp = this.filePath + WITHDRAW_INTENTS_COMPACT_SUFFIX
		this.assertStable()
		const fd = fs.openSync(tmp, 'wx', 0o600)
		try {
			writeAllBytes(fd, body)
			fs.fsyncSync(fd)
		} finally {
			fs.closeSync(fd)
		}
		const nextStamp = fs.lstatSync(tmp, { bigint: true })
		this.assertStable()
		fs.renameSync(tmp, this.filePath)
		try {
			const published = fs.lstatSync(this.filePath, { bigint: true })
			if (published.ino !== nextStamp.ino || published.dev !== nextStamp.dev || published.size !== BigInt(body.length) ||
				!fs.readFileSync(this.filePath).equals(body)) throw new Error('WITHDRAW_COMPACT_READBACK')
			this.fileStamp = this.stamp(published)
			const dfd = fs.openSync(dir, 'r')
			try {
				fs.fsyncSync(dfd)
			} finally {
				fs.closeSync(dfd)
			}
		} catch (e) {
			// Only the usable flag is set: the unfinished index in memory still matches the renamed file, so the watermark keeps those blocks.
			// Every settle path reads the sidecar as unusable (fail closed).
			this.unusable = 'compact_after_rename: ' + (e as Error).message
			throw e
		}
	}

	private lineOf(record: WithdrawIntentRecord): Buffer {
		return lineFor({
			kind: 'intent',
			first: record.first,
			returned: record.returned,
			key: record.key,
			rows: record.rows.map((row) => ({ block: row.block, idx: row.idx, to: row.to, amountWei: row.amountWei.toString() })),
			status: record.status,
			unknownRun: record.unknownRun,
			reverts: record.reverts,
			revertHash: record.revertHash,
		})
	}

	private requireUsable(): void {
		if (this.unusable) throw new Error('WITHDRAW_INTENT_SIDECAR_UNUSABLE: ' + this.unusable)
	}

	private append(bytes: Buffer): void {
		fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
		try {
			const fd = fs.openSync(this.filePath, fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600)
			try {
				const before = fs.fstatSync(fd, { bigint: true })
				if (this.fileStamp && this.fileStamp !== this.stamp(before)) throw new Error('WITHDRAW_LOG_IDENTITY')
				if (!before.isFile() || before.size !== BigInt(this.bytes) || before.nlink !== 1n) throw new Error('WITHDRAW_LOG_IDENTITY')
				writeAllBytes(fd, bytes)
				fs.fsyncSync(fd)
				if (this.bytes === 0) {
					const dir = fs.openSync(path.dirname(this.filePath), 'r')
					try { fs.fsyncSync(dir) } finally { fs.closeSync(dir) }
				}
				const check = Buffer.alloc(bytes.length)
				const count = fs.readSync(fd, check, 0, bytes.length, this.bytes)
				const pathStat = fs.lstatSync(this.filePath, { bigint: true })
				if (count !== bytes.length || !check.equals(bytes) || pathStat.dev !== before.dev ||
					pathStat.ino !== before.ino || pathStat.size !== BigInt(this.bytes + bytes.length))
					throw new Error('WITHDRAW_LOG_READBACK')
				this.fileStamp = this.stamp(pathStat)
				this.bytes += bytes.length
			} finally { fs.closeSync(fd) }
		} catch (error) {
			this.unusable = 'uncertain append: ' + (error as Error).message
			throw error
		}
	}
}
