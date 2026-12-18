/**
 * Light state for the unified CL catch-up and follow lines.
 *
 * Persists only: the catch-up watermark B, the start boundary A, the paid follow ranges and the signer STOP
 * control block. Writes are asynchronous and atomic: write a temporary file, fsync it, rename it over the target,
 * then fsync the directory. At most one write is in flight. Writes that arrive meanwhile are coalesced into the
 * newest snapshot. Uses node:fs/promises only.
 */
import * as nodeFsp from 'node:fs/promises'
import * as path from 'node:path'
import type { FileHandle } from 'node:fs/promises'
import {
	parseIntervals,
	type ClBlockRef,
	type ClFollowRange,
	type ClIntervalState,
} from './clIntervalModel.js'

export const CL_LIGHT_STATE_VERSION = 1 as const

export type ClLightState = {
	version: 1
	/** B: the catch-up watermark. Every block at or below B is settled. Only moves forward. */
	catchupPaidThrough: ClBlockRef
	/** Paid follow ranges: ascending, disjoint, non-adjacent, all after B. */
	followPaidRanges: ClFollowRange[]
	/** A: the start boundary of this run. */
	startBoundary: { block: number; hash: string } | null
	/** STOP and other control state. Carried as-is; this module does not interpret it. */
	signerControl?: Record<string, unknown>
	updatedAt: string
}

const REQUIRED_KEYS = ['version', 'catchupPaidThrough', 'followPaidRanges', 'startBoundary', 'updatedAt'] as const
const OPTIONAL_KEYS = ['signerControl'] as const
const BLOCK_HASH_RE = /^0x[0-9a-fA-F]{64}$/

function invalid(reason: string): Error {
	return new Error(`CL_LIGHT_STATE_INVALID: ${reason}`)
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isBlockNumber(v: unknown): v is number {
	return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}

export function parseLightState(raw: unknown, minBlock: number): ClLightState {
	if (!isPlainObject(raw)) throw invalid('not an object')
	for (const key of Object.keys(raw)) {
		if (!(REQUIRED_KEYS as readonly string[]).includes(key) && !(OPTIONAL_KEYS as readonly string[]).includes(key)) {
			throw invalid(`unregistered key "${key}"`)
		}
	}
	for (const key of REQUIRED_KEYS) {
		if (!(key in raw)) throw invalid(`missing key "${key}"`)
	}
	if (raw.version !== CL_LIGHT_STATE_VERSION) throw invalid('version is not 1')
	const updatedAt = raw.updatedAt
	if (typeof updatedAt !== 'string') throw invalid('updatedAt is not a string')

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
	let startBoundary: ClLightState['startBoundary'] = null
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
		startBoundary = { block: sbRaw.block, hash: sbRaw.hash }
	}

	const state: ClLightState = {
		version: CL_LIGHT_STATE_VERSION,
		catchupPaidThrough: intervals.paidThrough,
		followPaidRanges: intervals.ranges,
		startBoundary,
		updatedAt,
	}
	if ('signerControl' in raw) {
		if (!isPlainObject(raw.signerControl)) throw invalid('signerControl is not an object')
		state.signerControl = raw.signerControl
	}
	return state
}

function blockRefOut(ref: ClBlockRef): { block: number; hash?: string } {
	return ref.hash === undefined ? { block: ref.block } : { block: ref.block, hash: ref.hash }
}

function followRangeOut(r: ClFollowRange): { from: number; to: number; toHash?: string } {
	return r.toHash === undefined ? { from: r.from, to: r.to } : { from: r.from, to: r.to, toHash: r.toHash }
}

/** Fixed key order. Ends with one newline. */
export function serializeLightState(state: ClLightState): string {
	const out: Record<string, unknown> = {
		version: state.version,
		catchupPaidThrough: blockRefOut(state.catchupPaidThrough),
		followPaidRanges: state.followPaidRanges.map(followRangeOut),
		startBoundary: state.startBoundary === null ? null : { block: state.startBoundary.block, hash: state.startBoundary.hash },
	}
	if (state.signerControl !== undefined) out.signerControl = state.signerControl
	out.updatedAt = state.updatedAt
	return `${JSON.stringify(out, null, 2)}\n`
}

/**
 * Builds the light state from a v3 ledger. Only B, the paid ranges and the signer control block are taken.
 * Settlement intents, exceptions, metrics and legacy fields are dropped. The start boundary is null until the
 * run sets it.
 */
export function lightStateFromV3Ledger(raw: unknown, minBlock: number, nowIso: string): ClLightState {
	if (!isPlainObject(raw) || raw.version !== 3) throw new Error('CL_LIGHT_STATE_IMPORT_NOT_V3')
	let intervals: ClIntervalState
	try {
		intervals = parseIntervals({ catchupPaidThrough: raw.catchupPaidThrough, followPaidRanges: raw.followPaidRanges }, minBlock)
	} catch (e) {
		throw invalid(`legacy intervals: ${(e as Error).message}`)
	}
	const state: ClLightState = {
		version: CL_LIGHT_STATE_VERSION,
		catchupPaidThrough: intervals.paidThrough,
		followPaidRanges: intervals.ranges,
		startBoundary: null,
		updatedAt: nowIso,
	}
	if (raw.signerControl !== undefined) {
		if (!isPlainObject(raw.signerControl)) throw invalid('legacy signerControl is not an object')
		state.signerControl = raw.signerControl
	}
	return state
}

/** True when every block paid under prev is still paid under next, and next's B is not below prev's B. */
export function lightStateCovers(next: ClLightState, prev: ClLightState): boolean {
	const nextB = next.catchupPaidThrough.block
	if (nextB < prev.catchupPaidThrough.block) return false
	return prev.followPaidRanges.every((r) => {
		let cur = r.from
		for (;;) {
			if (cur > r.to) return true
			if (cur <= nextB) {
				cur = nextB + 1
				continue
			}
			const cover = next.followPaidRanges.find((x) => x.from <= cur && cur <= x.to)
			if (!cover) return false
			cur = cover.to + 1
		}
	})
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
