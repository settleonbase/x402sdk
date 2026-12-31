/**
 * Light state for the unified CL catch-up and follow lines, version 2.
 *
 * Persists only: two pointers (one per line), the in-flight marker and the signer STOP control block. A pointer is the
 * highest block that line has accepted; it only moves forward. The pointers do not mean that every block below them is paid:
 * a block that was given up is never recorded as paid, and a later accepted block still moves the pointer past it.
 *
 * The in-flight marker freezes, for every block a line has taken and not yet finished, the batches it will send: each batch's
 * business key and its source rows. A marker entry is removed only once its line's pointer has passed its block and the block
 * is no longer in flight.
 *
 * Writes are asynchronous and atomic: write a temporary file, fsync it, rename it over the target, then fsync the directory.
 * At most one write is in flight. Writes that arrive meanwhile are coalesced into the newest snapshot. Uses node:fs/promises only.
 *
 * Version 1 files (catchupPaidThrough, followPaidRanges, startBoundary) are still read: they convert to version 2 with an empty
 * in-flight marker. A version 1 start boundary is validated as before and then discarded.
 */
import * as nodeFsp from 'node:fs/promises'
import * as path from 'node:path'
import type { FileHandle } from 'node:fs/promises'
import { parseIntervals, type ClIntervalState } from './clIntervalModel.js'

export const CL_LIGHT_STATE_VERSION = 2 as const

/** The two lines. catchup walks from the catch-up pointer toward the fence; follow walks from the follow pointer onward. */
export type ClLine = 'catchup' | 'follow'

/**
 * One payment batch frozen in the marker. key is the business key (settlement: idempotencyKey; withdraw: the withdraw key).
 * rows are the source rows the batch pays, as lowercase event keys (withdrawalEventKeyFor(block, index)), the same for both lanes.
 */
export type ClMarkedBatch = { lane: 'settlement' | 'withdraw'; key: string; rows: string[] }
export type ClMarkedBlock = { line: ClLine; block: number; batches: ClMarkedBatch[] }

export type ClLightState = {
	version: 2
	/** Catch-up pointer: the highest block the catch-up line has accepted. */
	catchupPointer: number
	/** Follow pointer: the highest block the follow line has accepted. Not ordered against catchupPointer: the two lines are independent (PM-01 item 2). */
	followPointer: number
	/** Blocks taken and not yet finished, plus blocks given up whose pointer has not passed them yet. */
	inFlight: ClMarkedBlock[]
	/** STOP and other control state. Carried as-is; this module does not interpret it. */
	signerControl?: Record<string, unknown>
	updatedAt: string
}

const V2_REQUIRED = ['version', 'catchupPointer', 'followPointer', 'inFlight', 'updatedAt'] as const
const V1_REQUIRED = ['version', 'catchupPaidThrough', 'followPaidRanges', 'startBoundary', 'updatedAt'] as const
const OPTIONAL_KEYS = ['signerControl'] as const
const BLOCK_HASH_RE = /^0x[0-9a-fA-F]{64}$/
const LINES: readonly ClLine[] = ['catchup', 'follow']
const LANES = ['settlement', 'withdraw'] as const

function invalid(reason: string): Error {
	return new Error(`CL_LIGHT_STATE_INVALID: ${reason}`)
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isBlockNumber(v: unknown): v is number {
	return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}

function isPointer(v: unknown, minBlock: number): v is number {
	return typeof v === 'number' && Number.isSafeInteger(v) && v >= minBlock
}

function checkKeys(raw: Record<string, unknown>, required: readonly string[]): void {
	for (const key of Object.keys(raw)) {
		if (!required.includes(key) && !(OPTIONAL_KEYS as readonly string[]).includes(key)) {
			throw invalid(`unregistered key "${key}"`)
		}
	}
	for (const key of required) {
		if (!(key in raw)) throw invalid(`missing key "${key}"`)
	}
}

function parseMarkedBatch(raw: unknown): ClMarkedBatch {
	if (!isPlainObject(raw)) throw invalid('marked batch is not an object')
	for (const key of Object.keys(raw)) {
		if (key !== 'lane' && key !== 'key' && key !== 'rows') throw invalid(`unregistered key "${key}" in marked batch`)
	}
	if (!LANES.includes(raw.lane as (typeof LANES)[number])) throw invalid('marked batch lane is not settlement or withdraw')
	if (typeof raw.key !== 'string' || raw.key.length === 0 || raw.key.length > 512) throw invalid('marked batch key is malformed')
	if (!Array.isArray(raw.rows) || raw.rows.some((r) => typeof r !== 'string' || r.length === 0 || r.length > 256)) {
		throw invalid('marked batch rows are malformed')
	}
	return { lane: raw.lane as ClMarkedBatch['lane'], key: raw.key, rows: [...(raw.rows as string[])] }
}

function parseMarkedBlock(raw: unknown, minBlock: number): ClMarkedBlock {
	if (!isPlainObject(raw)) throw invalid('in-flight entry is not an object')
	for (const key of Object.keys(raw)) {
		if (key !== 'line' && key !== 'block' && key !== 'batches') throw invalid(`unregistered key "${key}" in in-flight entry`)
	}
	if (!LINES.includes(raw.line as ClLine)) throw invalid('in-flight line is not catchup or follow')
	if (!isPointer(raw.block, minBlock) || raw.block < 0) throw invalid('in-flight block is malformed')
	if (!Array.isArray(raw.batches)) throw invalid('in-flight batches are not an array')
	return { line: raw.line as ClLine, block: raw.block, batches: (raw.batches as unknown[]).map(parseMarkedBatch) }
}

/** Parses either version. Version 1 converts to version 2 (the marker starts empty). The result is always version 2. */
export function parseLightState(raw: unknown, minBlock: number): ClLightState {
	if (!isPlainObject(raw)) throw invalid('not an object')
	if (raw.version === 1) return parseV1(raw, minBlock)
	if (raw.version !== CL_LIGHT_STATE_VERSION) throw invalid('version is not 1 or 2')
	checkKeys(raw, V2_REQUIRED)
	if (typeof raw.updatedAt !== 'string') throw invalid('updatedAt is not a string')
	if (!isPointer(raw.catchupPointer, minBlock)) throw invalid('catchupPointer is malformed or below the floor')
	if (!isPointer(raw.followPointer, minBlock)) throw invalid('followPointer is malformed or below the floor')
	if (!Array.isArray(raw.inFlight)) throw invalid('inFlight is not an array')
	const inFlight = (raw.inFlight as unknown[]).map((item) => parseMarkedBlock(item, minBlock))
	const seen = new Set<string>()
	for (const b of inFlight) {
		const id = `${b.line}:${b.block}`
		if (seen.has(id)) throw invalid('duplicate in-flight block')
		seen.add(id)
	}
	const state: ClLightState = {
		version: CL_LIGHT_STATE_VERSION,
		catchupPointer: raw.catchupPointer,
		followPointer: raw.followPointer,
		inFlight,
		updatedAt: raw.updatedAt,
	}
	if ('signerControl' in raw) {
		if (!isPlainObject(raw.signerControl)) throw invalid('signerControl is not an object')
		state.signerControl = raw.signerControl
	}
	return state
}

/** Version 1 read: validated as before, then converted. F = max(B, highest paid follow end). The start boundary is discarded. */
function parseV1(raw: Record<string, unknown>, minBlock: number): ClLightState {
	checkKeys(raw, V1_REQUIRED)
	if (typeof raw.updatedAt !== 'string') throw invalid('updatedAt is not a string')
	const paid = raw.catchupPaidThrough
	if (!isPlainObject(paid) || !isBlockNumber(paid.block)) throw invalid('catchupPaidThrough is malformed')
	if (paid.block < minBlock) throw invalid('catchupPaidThrough is below the floor')
	const rangesRaw = raw.followPaidRanges
	if (!Array.isArray(rangesRaw)) throw invalid('followPaidRanges is not an array')
	let prevEnd: number | null = null
	for (const item of rangesRaw as unknown[]) {
		if (!isPlainObject(item) || !isBlockNumber(item.from) || !isBlockNumber(item.to) || item.from > item.to) {
			throw invalid('follow range is malformed')
		}
		if (item.from <= paid.block) throw invalid('follow range is not after B')
		if (prevEnd !== null && item.from <= prevEnd) throw invalid('follow ranges are out of order or overlapping')
		prevEnd = item.to
	}
	let intervals: ClIntervalState
	try {
		intervals = parseIntervals({ catchupPaidThrough: paid, followPaidRanges: rangesRaw }, minBlock)
	} catch (e) {
		throw invalid(`intervals not canonical: ${(e as Error).message}`)
	}
	const sbRaw = raw.startBoundary
	if (sbRaw !== null) {
		if (
			!isPlainObject(sbRaw) ||
			!isBlockNumber(sbRaw.block) ||
			typeof sbRaw.hash !== 'string' ||
			!BLOCK_HASH_RE.test(sbRaw.hash) ||
			Object.keys(sbRaw).some((k) => k !== 'block' && k !== 'hash')
		) {
			throw invalid('startBoundary is malformed')
		}
	}
	const maxEnd = intervals.ranges.reduce((m, r) => Math.max(m, r.to), -1)
	const state: ClLightState = {
		version: CL_LIGHT_STATE_VERSION,
		catchupPointer: intervals.paidThrough.block,
		followPointer: Math.max(intervals.paidThrough.block, maxEnd),
		inFlight: [],
		updatedAt: raw.updatedAt,
	}
	if ('signerControl' in raw) {
		if (!isPlainObject(raw.signerControl)) throw invalid('signerControl is not an object')
		state.signerControl = raw.signerControl
	}
	return state
}

/** Fixed key order. Ends with one newline. */
export function serializeLightState(state: ClLightState): string {
	const out: Record<string, unknown> = {
		version: state.version,
		catchupPointer: state.catchupPointer,
		followPointer: state.followPointer,
		inFlight: state.inFlight.map((b) => ({
			line: b.line,
			block: b.block,
			batches: b.batches.map((x) => ({ lane: x.lane, key: x.key, rows: [...x.rows] })),
		})),
	}
	if (state.signerControl !== undefined) out.signerControl = state.signerControl
	out.updatedAt = state.updatedAt
	return `${JSON.stringify(out, null, 2)}\n`
}

/**
 * Builds the light state from a v3 ledger. Only B, the paid ranges and the signer control block are taken. F is the larger of B
 * and the highest paid follow end, the same start rule the legacy ledger used. The in-flight marker starts empty.
 */
export function lightStateFromV3Ledger(raw: unknown, minBlock: number, nowIso: string): ClLightState {
	if (!isPlainObject(raw) || raw.version !== 3) throw new Error('CL_LIGHT_STATE_IMPORT_NOT_V3')
	let intervals: ClIntervalState
	try {
		intervals = parseIntervals({ catchupPaidThrough: raw.catchupPaidThrough, followPaidRanges: raw.followPaidRanges }, minBlock)
	} catch (e) {
		throw invalid(`legacy intervals: ${(e as Error).message}`)
	}
	const maxEnd = intervals.ranges.reduce((m, r) => Math.max(m, r.to), -1)
	const state: ClLightState = {
		version: CL_LIGHT_STATE_VERSION,
		catchupPointer: intervals.paidThrough.block,
		followPointer: Math.max(intervals.paidThrough.block, maxEnd),
		inFlight: [],
		updatedAt: nowIso,
	}
	if (raw.signerControl !== undefined) {
		if (!isPlainObject(raw.signerControl)) throw invalid('legacy signerControl is not an object')
		state.signerControl = raw.signerControl
	}
	return state
}

/** True when neither pointer moves backward from prev to next. */
export function lightStateCovers(next: ClLightState, prev: ClLightState): boolean {
	return next.catchupPointer >= prev.catchupPointer && next.followPointer >= prev.followPointer
}

export type LightStateFs = Pick<typeof import('node:fs/promises'), 'open' | 'rename' | 'readFile'>

export type LightStateStore = {
	load: () => Promise<ClLightState | null>
	write: (state: ClLightState) => Promise<void>
	lastWritten: () => ClLightState | null
}

type Waiter = { resolve: () => void; reject: (e: unknown) => void }

export function createLightStateStore(options: {
	path: string
	minBlock: number
	fsp?: LightStateFs
	log?: (line: string) => void
}): LightStateStore {
	const fsp: LightStateFs = options.fsp ?? nodeFsp
	const target = options.path
	const tmp = `${target}.tmp`
	const dir = path.dirname(target)
	/** The newest state that was loaded or successfully written. */
	let committed: ClLightState | null = null
	/** Regression baseline: the newest state accepted for writing and not yet known to have failed. */
	let baseline: ClLightState | null = null
	let pending: { state: ClLightState; waiters: Waiter[] } | null = null
	let draining = false

	async function flushOnce(state: ClLightState): Promise<void> {
		const handle: FileHandle = await fsp.open(tmp, 'w')
		try {
			await handle.writeFile(serializeLightState(state), 'utf8')
			await handle.sync()
		} finally {
			await handle.close()
		}
		await fsp.rename(tmp, target)
		const dirHandle: FileHandle = await fsp.open(dir, 'r')
		try {
			await dirHandle.sync()
		} finally {
			await dirHandle.close()
		}
	}

	function queuedState(): ClLightState | null {
		return pending === null ? null : pending.state
	}

	async function drain(): Promise<void> {
		while (pending !== null) {
			const job = pending
			pending = null
			try {
				await flushOnce(job.state)
				committed = job.state
				for (const w of job.waiters) w.resolve()
			} catch (e) {
				const message = e instanceof Error ? e.message : String(e)
				options.log?.(`[clLightState] write failed: ${message.slice(0, 120)}`)
				baseline = queuedState() ?? committed
				for (const w of job.waiters) w.reject(e)
			}
		}
		draining = false
	}

	function write(state: ClLightState): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			if (baseline !== null && !lightStateCovers(state, baseline)) {
				reject(new Error('CL_LIGHT_STATE_REGRESSION'))
				return
			}
			baseline = state
			if (pending === null) {
				pending = { state, waiters: [] }
			} else {
				pending.state = state
			}
			pending.waiters.push({ resolve, reject })
			if (!draining) {
				draining = true
				void drain()
			}
		})
	}

	async function load(): Promise<ClLightState | null> {
		let text: string
		try {
			text = await fsp.readFile(target, 'utf8')
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
			throw e
		}
		const state = parseLightState(JSON.parse(text) as unknown, options.minBlock)
		committed = state
		if (!draining && pending === null) baseline = state
		return state
	}

	return {
		load,
		write,
		lastWritten: () => committed,
	}
}
