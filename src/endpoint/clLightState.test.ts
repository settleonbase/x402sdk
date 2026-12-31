/**
 * Unit tests for the light state module (clLightState.ts), version 2: strict parsing, round trip, the version 1 conversion,
 * the v3 ledger import, the atomic write path with fault injection, write coalescing, the no-regression rule on both
 * pointers, and a source check for sync calls. Real files live in a mkdtemp directory that each test removes.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as realFsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
	createLightStateStore,
	lightStateCovers,
	lightStateFromV3Ledger,
	parseLightState,
	serializeLightState,
	type ClLightState,
	type LightStateFs,
} from './clLightState.js'

const HASH_A = `0x${'ab'.repeat(32)}`
const MIN = 1_000
const LINE_KEY = `0x${'11'.repeat(32)}`

function state(over: Partial<ClLightState> = {}): ClLightState {
	return {
		version: 2,
		catchupPointer: 2_009_647,
		followPointer: 2_009_720,
		inFlight: [
			{
				line: 'follow',
				block: 2_009_721,
				batches: [{ lane: 'withdraw', key: LINE_KEY, rows: [`0x${'aa'.repeat(32)}`] }],
			},
		],
		signerControl: { stop: false, note: 'control' },
		updatedAt: '2026-12-18T20:00:00.000Z',
		...over,
	}
}

function tmpDir(): string {
	return mkdtempSync(path.join(tmpdir(), 'cl-light-state-'))
}

function raw(s: ClLightState): unknown {
	return JSON.parse(serializeLightState(s)) as unknown
}

function expectInvalid(value: unknown, reasonPrefix: string): void {
	assert.throws(
		() => parseLightState(value, MIN),
		(e: Error) => e.message.startsWith('CL_LIGHT_STATE_INVALID: ') && e.message.includes(reasonPrefix),
		`expected CL_LIGHT_STATE_INVALID containing "${reasonPrefix}"`
	)
}

// ---------- S1: round trip and strict parsing of version 2 ----------

test('S1 a version 2 state round-trips through serialize and parse, and key order is fixed', () => {
	const s = state()
	const text = serializeLightState(s)
	assert.deepStrictEqual(parseLightState(JSON.parse(text), MIN), s)
	assert.deepEqual(Object.keys(JSON.parse(text)), ['version', 'catchupPointer', 'followPointer', 'inFlight', 'signerControl', 'updatedAt'])
})

test('S1b strict parsing refuses: an extra field, a missing field, a duplicate in-flight block, a pointer below the floor', () => {
	const base = raw(state()) as Record<string, unknown>
	expectInvalid({ ...base, extra: true }, 'extra')
	const missing = { ...base }
	delete missing.followPointer
	expectInvalid(missing, 'followPointer')
	const dup = { ...base, inFlight: [...(base.inFlight as unknown[]), ...(base.inFlight as unknown[])] }
	expectInvalid(dup, 'duplicate in-flight block')
	expectInvalid({ ...base, catchupPointer: MIN - 1 }, 'catchupPointer')
})

test('S1c a version other than 1 or 2 is refused', () => {
	expectInvalid({ ...(raw(state()) as Record<string, unknown>), version: 3 }, 'version')
})

// ---------- S2: write then load ----------

test('S2 write then load returns the same state, the file equals the serializer output, and no .tmp is left', async () => {
	const dir = tmpDir()
	try {
		const file = path.join(dir, 'light.json')
		const store = createLightStateStore({ path: file, minBlock: MIN })
		assert.equal(await store.load(), null)
		const s = state()
		await store.write(s)
		assert.equal(readFileSync(file, 'utf8'), serializeLightState(s))
		assert.deepStrictEqual(await store.load(), s)
		assert.deepStrictEqual(store.lastWritten(), s)
		assert.deepStrictEqual(readdirSync(dir).filter((n) => n.endsWith('.tmp')), [])
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

// ---------- version 1 conversion (once, at load) ----------

test('V1 a version 1 file converts: B from catchupPaidThrough, F from the highest end of the follow ranges, inFlight empty, startBoundary discarded', () => {
	const v1 = {
		version: 1,
		catchupPaidThrough: { block: 2_009_647, hash: HASH_A },
		followPaidRanges: [
			{ from: 2_009_650, to: 2_009_700 },
			{ from: 2_009_710, to: 2_009_720 },
		],
		startBoundary: { block: 2_500_000, hash: HASH_A },
		updatedAt: '2026-12-18T20:00:00.000Z',
	}
	const s = parseLightState(v1, MIN)
	assert.equal(s.version, 2)
	assert.equal(s.catchupPointer, 2_009_647)
	assert.equal(s.followPointer, 2_009_720)
	assert.deepStrictEqual(s.inFlight, [])
	assert.equal('startBoundary' in s, false, 'startBoundary is not persisted in version 2')
})

test('V1b a version 1 file with no follow range still converts: F equals B', () => {
	const s = parseLightState(
		{ version: 1, catchupPaidThrough: { block: 2_009_647 }, followPaidRanges: [], startBoundary: { block: 2_500_000, hash: HASH_A }, updatedAt: 't' },
		MIN
	)
	assert.equal(s.followPointer, s.catchupPointer)
})

// ---------- v3 ledger import ----------

test('S7 v3 import builds version 2: B from the paid-through block, F from the highest range end (never below B), no in-flight, the signer control kept', () => {
	const v3 = {
		version: 3,
		catchupPaidThrough: { block: 2_009_647, hash: HASH_A },
		followPaidRanges: [{ from: 2_009_650, to: 2_009_700 }],
		signerControl: { stop: false },
		updatedAt: 'old',
	}
	const s = lightStateFromV3Ledger(v3, MIN, '2026-12-18T21:00:00.000Z')
	assert.equal(s.version, 2)
	assert.equal(s.catchupPointer, 2_009_647)
	assert.equal(s.followPointer, 2_009_700)
	assert.deepStrictEqual(s.inFlight, [])
	assert.deepStrictEqual(s.signerControl, { stop: false })
	assert.equal(s.updatedAt, '2026-12-18T21:00:00.000Z')
	assert.throws(() => lightStateFromV3Ledger({ ...v3, version: 2 }, MIN, 'x'), /CL_LIGHT_STATE_IMPORT_NOT_V3/)
})

// ---------- S3 and S4: fault injection on the atomic write path ----------

test('S3 rename failure rejects the write and leaves the previous complete version in place', async () => {
	const dir = tmpDir()
	try {
		const file = path.join(dir, 'light.json')
		let failRename = false
		const fsp: LightStateFs = {
			open: realFsp.open,
			readFile: realFsp.readFile,
			rename: async (a, b) => {
				if (failRename) throw new Error('injected rename failure')
				return realFsp.rename(a, b)
			},
		}
		const store = createLightStateStore({ path: file, minBlock: MIN, fsp })
		const first = state()
		await store.write(first)
		failRename = true
		await assert.rejects(store.write(state({ catchupPointer: 2_009_648, updatedAt: '2026-12-18T20:01:00.000Z' })), /injected rename failure/)
		assert.deepStrictEqual(await createLightStateStore({ path: file, minBlock: MIN }).load(), first)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

type FileHandleLike = { writeFile: (data: string, opts: 'utf8') => Promise<void> }

test('S4 file sync failure rejects the write and leaves the previous complete version in place', async () => {
	const dir = tmpDir()
	try {
		const file = path.join(dir, 'light.json')
		let failSync = false
		const fsp: LightStateFs = {
			readFile: realFsp.readFile,
			rename: realFsp.rename,
			open: (async (p: string, flags?: string) => {
				const real = await realFsp.open(p, flags)
				const wrapped: FileHandleLike & { sync: () => Promise<void>; close: () => Promise<void> } = {
					writeFile: (...args: Parameters<FileHandleLike['writeFile']>) => real.writeFile(...args),
					sync: async () => {
						if (failSync) throw new Error('injected fsync failure')
						return real.sync()
					},
					close: () => real.close(),
				}
				return wrapped
			}) as unknown as LightStateFs['open'],
		}
		const store = createLightStateStore({ path: file, minBlock: MIN, fsp })
		const first = state()
		await store.write(first)
		failSync = true
		await assert.rejects(store.write(state({ updatedAt: '2026-12-18T20:02:00.000Z' })), /injected fsync failure/)
		assert.deepStrictEqual(await createLightStateStore({ path: file, minBlock: MIN }).load(), first)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

// ---------- S5: coalescing ----------

test('S5 while one write is in flight, later writes coalesce into one newest write', async () => {
	const dir = tmpDir()
	try {
		const file = path.join(dir, 'light.json')
		let renames = 0
		let release: () => void = () => {}
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const fsp: LightStateFs = {
			open: realFsp.open,
			readFile: realFsp.readFile,
			rename: async (a, b) => {
				renames += 1
				await gate
				return realFsp.rename(a, b)
			},
		}
		const store = createLightStateStore({ path: file, minBlock: MIN, fsp })
		const s1 = state({ catchupPointer: 2_009_600, followPointer: 2_009_600, inFlight: [], updatedAt: 't1' })
		const s2 = state({ catchupPointer: 2_009_601, followPointer: 2_009_601, inFlight: [], updatedAt: 't2' })
		const s3 = state({ catchupPointer: 2_009_602, followPointer: 2_009_602, inFlight: [], updatedAt: 't3' })
		const s4 = state({ catchupPointer: 2_009_603, followPointer: 2_009_603, inFlight: [], updatedAt: 't4' })
		const p1 = store.write(s1)
		// Wait until the first rename has been reached and is held.
		while (renames < 1) await new Promise((r) => setImmediate(r))
		const p2 = store.write(s2)
		const p3 = store.write(s3)
		const p4 = store.write(s4)
		release()
		await Promise.all([p1, p2, p3, p4])
		assert.equal(renames, 2)
		assert.equal(readFileSync(file, 'utf8'), serializeLightState(s4))
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

// ---------- S6: no regression on either pointer ----------

test('S6 a lower catch-up pointer or a lower follow pointer is refused; a control-only change and a higher pointer are written', async () => {
	const dir = tmpDir()
	try {
		const file = path.join(dir, 'light.json')
		const store = createLightStateStore({ path: file, minBlock: MIN })
		const base = state({ inFlight: [] })
		await store.write(base)
		await assert.rejects(store.write(state({ catchupPointer: 2_009_646, inFlight: [] })), /CL_LIGHT_STATE_REGRESSION/)
		await assert.rejects(store.write(state({ followPointer: 2_009_719, inFlight: [] })), /CL_LIGHT_STATE_REGRESSION/)
		const control = state({ inFlight: [], signerControl: { stop: true }, updatedAt: 'new' })
		await store.write(control)
		assert.deepStrictEqual(await store.load(), control)
		await store.write(state({ catchupPointer: 2_009_700, followPointer: 2_009_730, inFlight: [], updatedAt: 'up' }))
		assert.equal((await store.load())?.followPointer, 2_009_730)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

// ---------- S9: malformed and missing files ----------

test('S9 load of a malformed file throws the parse error and leaves the file in place; a missing file loads as null', async () => {
	const dir = tmpDir()
	try {
		const file = path.join(dir, 'light.json')
		const store = createLightStateStore({ path: file, minBlock: MIN })
		assert.equal(await store.load(), null)
		const bad = '{"version":2,"extra":true}\n'
		writeFileSync(file, bad)
		await assert.rejects(store.load(), /CL_LIGHT_STATE_INVALID/)
		assert.equal(readFileSync(file, 'utf8'), bad)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

// ---------- source check and the covers helper ----------

test('S8 the module source contains no synchronous file call', () => {
	const src = readFileSync(path.join(__dirname, 'clLightState.ts'), 'utf8')
	assert.doesNotMatch(src, /\bfs\.(readFileSync|writeFileSync|renameSync|openSync|fsyncSync)\b/)
	assert.doesNotMatch(src, /\bexecSync\b/)
})

test('S8b lightStateCovers accepts an equal state and a higher pointer on each line, and refuses a lower pointer on either line', () => {
	const s = state({ inFlight: [] })
	assert.equal(lightStateCovers(s, s), true)
	assert.equal(lightStateCovers(state({ catchupPointer: 2_009_648, inFlight: [] }), s), true)
	assert.equal(lightStateCovers(state({ catchupPointer: 2_009_646, inFlight: [] }), s), false)
	assert.equal(lightStateCovers(state({ followPointer: 2_009_719, inFlight: [] }), s), false)
})

// PM-01 item 2 (D010 R5): the two pointers are independent. A catch-up pointer above the follow pointer is written and reads back.
test('S1c the pointers are not ordered: catchupPointer above followPointer round-trips through the parser, and the file is not refused', () => {
	const s = state({ catchupPointer: 2_009_646, followPointer: 2_009_600, inFlight: [], updatedAt: 'u' })
	assert.deepStrictEqual(parseLightState(raw(s), MIN), s)
	assert.deepStrictEqual(parseLightState(JSON.parse(serializeLightState(s)), MIN), s)
})
