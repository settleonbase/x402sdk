/**
 * Unit tests for the light state module (clLightState.ts), version 3: strict parsing, round trip, the first-start state,
 * the paid-range merge, the atomic write path with fault injection, write coalescing, the no-regression rule on B and on
 * the paid ranges, and a source check for sync calls. Real files live in a mkdtemp directory that each test removes.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as realFsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
	CL_CATCHUP_FIRST_BLOCK,
	createLightStateStore,
	dropPassedRanges,
	firstStartLightState,
	lightStateCovers,
	mergePaidRange,
	parseLightState,
	serializeLightState,
	type ClLightState,
	type ClPaidRange,
	type LightStateFs,
} from './clLightState.js'

const HASH_A = `0x${'ab'.repeat(32)}`
const MIN = 1_000
const LINE_KEY = `0x${'11'.repeat(32)}`

function state(over: Partial<ClLightState> = {}): ClLightState {
	return {
		version: 3,
		catchupPointer: 2_009_647,
		followPaidRanges: [
			[2_009_650, 2_009_700],
			[2_009_710, 2_009_720],
		],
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

// ---------- S1: round trip and strict parsing of version 3 ----------

test('S1 a version 3 state round-trips through serialize and parse, and key order is fixed', () => {
	const s = state()
	const text = serializeLightState(s)
	assert.deepStrictEqual(parseLightState(JSON.parse(text), MIN), s)
	assert.deepEqual(Object.keys(JSON.parse(text)), ['version', 'catchupPointer', 'followPaidRanges', 'inFlight', 'signerControl', 'updatedAt'])
})

test('S1b strict parsing refuses: an extra field, a missing field, a duplicate in-flight block, a pointer below the floor, bad ranges', () => {
	const base = raw(state()) as Record<string, unknown>
	expectInvalid({ ...base, extra: true }, 'extra')
	expectInvalid({ ...base, followPointer: 2_009_720 }, 'followPointer')
	const missing = { ...base }
	delete missing.followPaidRanges
	expectInvalid(missing, 'followPaidRanges')
	const dup = { ...base, inFlight: [...(base.inFlight as unknown[]), ...(base.inFlight as unknown[])] }
	expectInvalid(dup, 'duplicate in-flight block')
	expectInvalid({ ...base, catchupPointer: MIN - 1 }, 'catchupPointer')
	expectInvalid({ ...base, followPaidRanges: {} }, 'not an array')
	for (const bad of [[[2]], [[2, 3, 4]], [[3, 2]], [[1.5, 2]], [[-1, 2]], [{ from: 1, to: 2 }]]) {
		expectInvalid({ ...base, followPaidRanges: bad }, 'entry is malformed')
	}
	for (const bad of [
		[
			[10, 20],
			[20, 30],
		],
		[
			[30, 40],
			[10, 20],
		],
	]) {
		expectInvalid({ ...base, followPaidRanges: bad }, 'out of order or overlapping')
	}
})

test('S1c a version other than 1, 2 or 3, and a non-object, are refused', () => {
	expectInvalid({ ...(raw(state()) as Record<string, unknown>), version: 4 }, 'version')
	for (const bad of [null, [], 7, 'x']) expectInvalid(bad, 'not an object')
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

// ---------- first start (KB-604 plan B): old files and the old ledger carry only the signer control ----------

const FIRST = (signerControl?: Record<string, unknown>) => ({
	version: 3,
	catchupPointer: 2_145_387,
	followPaidRanges: [],
	inFlight: [],
	...(signerControl === undefined ? {} : { signerControl }),
})

test('V1 a version 1 file loads as the first-start state: B = 2145387, no range, nothing in flight; its pointers and ranges are not converted', () => {
	const v1 = {
		version: 1,
		catchupPaidThrough: { block: 2_009_647, hash: HASH_A },
		followPaidRanges: [{ from: 2_009_650, to: 2_009_700 }],
		startBoundary: { block: 2_500_000, hash: HASH_A },
		updatedAt: '2026-12-18T20:00:00.000Z',
	}
	assert.equal(CL_CATCHUP_FIRST_BLOCK, 2_145_387)
	assert.deepStrictEqual(parseLightState(v1, MIN), { ...FIRST(), updatedAt: '2026-12-18T20:00:00.000Z' })
})

test('V1b a version 2 file loads as the first-start state and keeps its signer control as it is; old pointers and marks are dropped', () => {
	const signerControl = { stop: true, note: 'control', nested: { b: 2, a: [1, 'x'] } }
	const v2 = {
		version: 2,
		catchupPointer: 2_811_000,
		followPointer: 2_811_207,
		inFlight: [{ line: 'follow', block: 2_811_208, batches: [{ lane: 'withdraw', key: LINE_KEY, rows: [] }] }],
		signerControl,
		updatedAt: 't',
	}
	const s = parseLightState(v2, MIN)
	assert.deepStrictEqual(s, { ...FIRST(signerControl), updatedAt: 't' })
	assert.equal(JSON.stringify(s.signerControl), JSON.stringify(signerControl), 'verbatim, key order included')
	assert.throws(() => parseLightState({ ...v2, signerControl: 'stop' }, MIN), /signerControl is not an object/)
})

test('S7 the first-start state is what the old ledger seeds: only the signer control of the ledger is taken', () => {
	const s = firstStartLightState({ stop: false }, '2026-12-18T21:00:00.000Z')
	assert.deepStrictEqual(s, { ...FIRST({ stop: false }), updatedAt: '2026-12-18T21:00:00.000Z' })
	assert.deepStrictEqual(firstStartLightState(undefined, 't'), { ...FIRST(), updatedAt: 't' })
	assert.deepStrictEqual(parseLightState(raw(s), MIN), s)
})

// ---------- the paid ranges ----------

test('M-merge [A,E] merges only with overlapping ranges: adjacent ranges stay apart, ranges B has reached are dropped, the others never', () => {
	const old: ClPaidRange[] = [
		[100, 200],
		[300, 400],
	]
	assert.deepStrictEqual(mergePaidRange(old, 201, 250, 0), [[100, 200], [201, 250], [300, 400]], 'adjacent on the left is not merged')
	assert.deepStrictEqual(mergePaidRange(old, 250, 299, 0), [[100, 200], [250, 299], [300, 400]], 'adjacent on the right is not merged')
	assert.deepStrictEqual(mergePaidRange(old, 200, 210, 0), [[100, 210], [300, 400]], 'sharing one block merges')
	assert.deepStrictEqual(mergePaidRange(old, 150, 160, 0), [[100, 200], [300, 400]], 'a segment inside a range keeps the larger end')
	assert.deepStrictEqual(mergePaidRange(old, 150, 350, 0), [[100, 400]], 'one segment may join two ranges')
	assert.deepStrictEqual(mergePaidRange(old, 500, 500, 200), [[300, 400], [500, 500]], 'D <= B is dropped')
	assert.deepStrictEqual(mergePaidRange(old, 500, 500, 199), [[100, 200], [300, 400], [500, 500]], 'D > B is kept')
	assert.deepStrictEqual(old, [[100, 200], [300, 400]], 'the input is not changed')
	assert.deepStrictEqual(dropPassedRanges(old, 399), [[300, 400]])
	assert.deepStrictEqual(dropPassedRanges(old, 400), [])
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
		const s1 = state({ catchupPointer: 2_009_600, inFlight: [], updatedAt: 't1' })
		const s2 = state({ catchupPointer: 2_009_601, inFlight: [], updatedAt: 't2' })
		const s3 = state({ catchupPointer: 2_009_602, inFlight: [], updatedAt: 't3' })
		const s4 = state({ catchupPointer: 2_009_603, inFlight: [], updatedAt: 't4' })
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

// ---------- S6: no regression of B or of a paid range ----------

test('S6 a lower B, a lost range and a shortened range are refused; a control-only change, a longer range and a range B has reached are written', async () => {
	const dir = tmpDir()
	try {
		const file = path.join(dir, 'light.json')
		const store = createLightStateStore({ path: file, minBlock: MIN })
		const base = state({ inFlight: [] })
		await store.write(base)
		await assert.rejects(store.write(state({ catchupPointer: 2_009_646, inFlight: [] })), /CL_LIGHT_STATE_REGRESSION/)
		await assert.rejects(store.write(state({ followPaidRanges: [[2_009_710, 2_009_720]], inFlight: [] })), /CL_LIGHT_STATE_REGRESSION/)
		await assert.rejects(
			store.write(state({ followPaidRanges: [[2_009_650, 2_009_700], [2_009_710, 2_009_719]], inFlight: [] })),
			/CL_LIGHT_STATE_REGRESSION/
		)
		const control = state({ inFlight: [], signerControl: { stop: true }, updatedAt: 'new' })
		await store.write(control)
		assert.deepStrictEqual(await store.load(), control)
		await store.write(state({ catchupPointer: 2_009_700, followPaidRanges: [[2_009_710, 2_009_730]], inFlight: [], updatedAt: 'up' }))
		assert.deepStrictEqual((await store.load())?.followPaidRanges, [[2_009_710, 2_009_730]])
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

test('S8b lightStateCovers: B never lower; every old range reached by the new B or inside one new range', () => {
	const s = state({ inFlight: [] })
	const covers = (over: Partial<ClLightState>) => lightStateCovers(state({ inFlight: [], ...over }), s)
	assert.equal(lightStateCovers(s, s), true)
	assert.equal(covers({ catchupPointer: 2_009_648 }), true)
	assert.equal(covers({ catchupPointer: 2_009_646 }), false)
	assert.equal(covers({ followPaidRanges: [[2_009_650, 2_009_720]] }), true, 'one wider range holds both')
	assert.equal(covers({ followPaidRanges: [[2_009_650, 2_009_700]] }), false, 'a range is lost')
	assert.equal(covers({ followPaidRanges: [[2_009_651, 2_009_700], [2_009_710, 2_009_720]] }), false, 'a range starts later')
	assert.equal(covers({ catchupPointer: 2_009_700, followPaidRanges: [[2_009_710, 2_009_720]] }), true, 'D <= B may go')
	assert.equal(covers({ catchupPointer: 2_009_699, followPaidRanges: [[2_009_710, 2_009_720]] }), false, 'D > B may not')
})

// A finished range below B is a legal file: the parser does not require D > B, so such a state is not refused at load.
test('S1d B above a range round-trips through the parser, and the file is not refused', () => {
	const s = state({ catchupPointer: 2_009_800, inFlight: [], updatedAt: 'u' })
	assert.deepStrictEqual(parseLightState(raw(s), MIN), s)
	assert.deepStrictEqual(parseLightState(JSON.parse(serializeLightState(s)), MIN), s)
})
