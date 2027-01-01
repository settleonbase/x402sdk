/**
 * Light state for the unified CL catch-up and follow lines, version 3.
 *
 * Persists only: the catch-up pointer B, the block ranges the follow line has paid, the in-flight marker and the signer STOP
 * control block. B is the highest block the catch-up line has accepted; it only moves forward. followPaidRanges is a list of
 * closed ranges [C, D], ascending and not overlapping: one per run of the follow line, from that run's chain head A to the highest
 * block it has accepted. The catch-up line skips them, and a range is dropped once B has reached D. Neither value proves that
 * every block is paid: a block that was given up is never recorded as paid, and a later accepted block still moves past it.
 *
 * The in-flight marker freezes, for every block a line has taken and not yet finished, the batches it will send: each batch's
 * business key and its source rows.
 *
 * Writes are asynchronous and atomic: write a temporary file, fsync it, rename it over the target, then fsync the directory.
 * At most one write is in flight. Writes that arrive meanwhile are coalesced into the newest snapshot. Uses node:fs/promises only.
 *
 * Version 1 and version 2 files are not converted (KB-604 plan B): they load as the first-start state, and only their signer
 * control block is kept.
 */
import * as nodeFsp from 'node:fs/promises'
import * as path from 'node:path'
import type { FileHandle } from 'node:fs/promises'

export const CL_LIGHT_STATE_VERSION = 3 as const
/** B of a first start (KB-604): the catch-up line scans from this block, itself included. */
export const CL_CATCHUP_FIRST_BLOCK = 2145387

/** The two lines. catchup walks from B up to the block below A; follow walks from A, the chain head at this start, onward. */
export type ClLine = 'catchup' | 'follow'

/**
 * One payment batch frozen in the marker. key is the business key (settlement: idempotencyKey; withdraw: the withdraw key).
 * rows are the source rows the batch pays, as lowercase event keys (withdrawalEventKeyFor(block, index)), the same for both lanes.
 */
export type ClMarkedBatch = { lane: 'settlement' | 'withdraw'; key: string; rows: string[] }
export type ClMarkedBlock = { line: ClLine; block: number; batches: ClMarkedBatch[] }
/** One closed block range [from, to] paid by the follow line. */
export type ClPaidRange = [number, number]

export type ClLightState = {
	version: 3
	/** B: the highest block the catch-up line has accepted. */
	catchupPointer: number
	/** Closed ranges paid by the follow line, ascending by start, not overlapping. */
	followPaidRanges: ClPaidRange[]
	/** Blocks taken and not yet finished, plus blocks given up that are not yet pruned. */
	inFlight: ClMarkedBlock[]
	/** STOP and other control state. Carried as-is; this module does not interpret it. */
	signerControl?: Record<string, unknown>
	updatedAt: string
}

const V3_REQUIRED = ['version', 'catchupPointer', 'followPaidRanges', 'inFlight', 'updatedAt'] as const
const OPTIONAL_KEYS = ['signerControl'] as const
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

/** The state of a first start: B = CL_CATCHUP_FIRST_BLOCK, nothing paid, nothing in flight. Only the signer control is carried. */
export function firstStartLightState(signerControl: unknown, updatedAt: string): ClLightState {
	const state: ClLightState = {
		version: CL_LIGHT_STATE_VERSION,
		catchupPointer: CL_CATCHUP_FIRST_BLOCK,
		followPaidRanges: [],
		inFlight: [],
		updatedAt,
	}
	if (signerControl !== undefined) {
		if (!isPlainObject(signerControl)) throw invalid('signerControl is not an object')
		state.signerControl = signerControl
	}
	return state
}

/** Drops the ranges B has reached (D <= B). A range with D > B is never dropped. */
export function dropPassedRanges(ranges: readonly ClPaidRange[], catchupPointer: number): ClPaidRange[] {
	return ranges.filter(([, to]) => to > catchupPointer)
}

/**
 * Adds [from, to] to the paid ranges. Only overlapping ranges are merged; adjacent ones stay apart, so each run keeps its own
 * range. Ranges B has reached are dropped.
 */
export function mergePaidRange(ranges: readonly ClPaidRange[], from: number, to: number, catchupPointer: number): ClPaidRange[] {
	let low = from
	let high = to
	const out: ClPaidRange[] = []
	for (const [c, d] of ranges) {
		if (d < from || c > to) {
			out.push([c, d])
		} else {
			low = Math.min(low, c)
			high = Math.max(high, d)
		}
	}
	out.push([low, high])
	out.sort((a, b) => a[0] - b[0])
	return dropPassedRanges(out, catchupPointer)
}

function parsePaidRanges(raw: unknown): ClPaidRange[] {
	if (!Array.isArray(raw)) throw invalid('followPaidRanges is not an array')
	let prevEnd = -1
	return (raw as unknown[]).map((item): ClPaidRange => {
		if (!Array.isArray(item) || item.length !== 2 || !isBlockNumber(item[0]) || !isBlockNumber(item[1]) || item[0] > item[1]) {
			throw invalid('followPaidRanges entry is malformed')
		}
		if (item[0] <= prevEnd) throw invalid('followPaidRanges are out of order or overlapping')
		prevEnd = item[1]
		return [item[0], item[1]]
	})
}

/** Parses a file. Version 3 is checked strictly. Version 1 and 2 give the first-start state with their signer control. */
export function parseLightState(raw: unknown, minBlock: number): ClLightState {
	if (!isPlainObject(raw)) throw invalid('not an object')
	if (raw.version === 1 || raw.version === 2) {
		if (typeof raw.updatedAt !== 'string') throw invalid('updatedAt is not a string')
		return firstStartLightState(raw.signerControl, raw.updatedAt)
	}
	if (raw.version !== CL_LIGHT_STATE_VERSION) throw invalid('version is not 1, 2 or 3')
	checkKeys(raw, V3_REQUIRED)
	if (typeof raw.updatedAt !== 'string') throw invalid('updatedAt is not a string')
	if (!isPointer(raw.catchupPointer, minBlock)) throw invalid('catchupPointer is malformed or below the floor')
	const followPaidRanges = parsePaidRanges(raw.followPaidRanges)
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
		followPaidRanges,
		inFlight,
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
		followPaidRanges: state.followPaidRanges.map(([from, to]) => [from, to]),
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

/** True when B does not move backward and every range of prev is either reached by next's B or inside one of next's ranges. */
export function lightStateCovers(next: ClLightState, prev: ClLightState): boolean {
	return (
		next.catchupPointer >= prev.catchupPointer &&
		prev.followPaidRanges.every(
			([from, to]) => to <= next.catchupPointer || next.followPaidRanges.some(([c, d]) => c <= from && to <= d)
		)
	)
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
