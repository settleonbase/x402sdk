/**
 * Unit tests for the light state module (clLightState.ts): strict parsing, round trip, v3 import, the atomic
 * write path with fault injection, write coalescing, the no-regression rule, and a source check for sync calls.
 * Real files live in a mkdtemp directory that each test removes.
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
const HASH_B = `0x${'cd'.repeat(32)}`
const MIN = 1_000

function state(over: Partial<ClLightState> = {}): ClLightState {
	return {
		version: 1,
		catchupPaidThrough: { block: 2_009_647, hash: HASH_A },
		followPaidRanges: [
			{ from: 2_009_650, to: 2_009_700, toHash: HASH_B },
			{ from: 2_009_710, to: 2_009_720 },
		],
		startBoundary: { block: 2_500_000, hash: HASH_B },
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

// S1 round trip and strict parsing

test('S1 round trip returns the same fields and strict parsing rejects malformed input', () => {
	const s = state()
	assert.deepStrictEqual(parseLightState(raw(s), MIN), s)
	const { signerControl: _omitted, ...withoutControl } = state()
	void _omitted
	const noControl: ClLightState = withoutControl
	assert.deepStrictEqual(parseLightState(raw(noControl), MIN), noControl)

	const extra = { ...(raw(s) as Record<string, unknown>), settleIntents: [] }
	expectInvalid(extra, 'unregistered key')

	const missing = { ...(raw(s) as Record<string, unknown>) }
	delete missing.updatedAt
	expectInvalid(missing, 'missing key')

	const disordered = state({
		followPaidRanges: [
			{ from: 2_009_710, to: 2_009_720 },
			{ from: 2_009_650, to: 2_009_700 },
		],
	})
	expectInvalid(raw(disordered), 'out of order')

	const overlapping = state({
		followPaidRanges: [
			{ from: 2_009_650, to: 2_009_700 },
			{ from: 2_009_690, to: 2_009_720 },
		],
	})
	expectInvalid(raw(overlapping), 'out of order or overlapping')

	const inside = state({ followPaidRanges: [{ from: 2_009_600, to: 2_009_640 }] })
	expectInvalid(raw(inside), 'not after B')
})

// S2 write, read back, exact bytes, no leftover temporary file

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

// S3 and S4 fault injection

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
		await assert.rejects(store.write(state({ catchupPaidThrough: { block: 2_009_648 }, updatedAt: '2026-12-18T20:01:00.000Z' })), /injected rename failure/)
		assert.deepStrictEqual(await createLightStateStore({ path: file, minBlock: MIN }).load(), first)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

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
				const wrapped = {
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

type FileHandleLike = { writeFile: (data: string, opts: 'utf8') => Promise<void> }

// S5 coalescing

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
		const s1 = state({ catchupPaidThrough: { block: 2_009_600 } , followPaidRanges: [], updatedAt: 't1' })
		const s2 = state({ catchupPaidThrough: { block: 2_009_601 }, followPaidRanges: [], updatedAt: 't2' })
		const s3 = state({ catchupPaidThrough: { block: 2_009_602 }, followPaidRanges: [], updatedAt: 't3' })
		const s4 = state({ catchupPaidThrough: { block: 2_009_603 }, followPaidRanges: [], updatedAt: 't4' })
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

// S6 no regression

test('S6 regression of B, a dropped range or a shortened range is refused; a control-only change is written', async () => {
	const dir = tmpDir()
	try {
		const file = path.join(dir, 'light.json')
		const store = createLightStateStore({ path: file, minBlock: MIN })
		const base = state({ catchupPaidThrough: { block: 2_009_647 }, followPaidRanges: [{ from: 2_009_650, to: 2_009_720 }] })
		await store.write(base)
		const before = readFileSync(file, 'utf8')

		await assert.rejects(store.write(state({ catchupPaidThrough: { block: 2_009_646 }, followPaidRanges: [{ from: 2_009_650, to: 2_009_720 }] })), /CL_LIGHT_STATE_REGRESSION/)
		await assert.rejects(store.write(state({ catchupPaidThrough: { block: 2_009_647 }, followPaidRanges: [] })), /CL_LIGHT_STATE_REGRESSION/)
		await assert.rejects(store.write(state({ catchupPaidThrough: { block: 2_009_647 }, followPaidRanges: [{ from: 2_009_650, to: 2_009_715 }] })), /CL_LIGHT_STATE_REGRESSION/)
		assert.equal(readFileSync(file, 'utf8'), before)

		const control = state({ catchupPaidThrough: { block: 2_009_647 }, followPaidRanges: [{ from: 2_009_650, to: 2_009_720 }], signerControl: { stop: true }, updatedAt: 'new' })
		await store.write(control)
		assert.equal(readFileSync(file, 'utf8'), serializeLightState(control))
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

// S7 v3 import

test('S7 v3 import keeps B, the ranges and the signer control only; the output length does not depend on intents', () => {
	const v3 = (n: number) => ({
		version: 3,
		catchupPaidThrough: { block: 2_009_647, hash: HASH_A },
		followPaidRanges: [{ from: 2_009_650, to: 2_009_700 }],
		signerControl: { stop: false },
		settleIntents: Array.from({ length: n }, (_, i) => ({ key: `k${i}`, block: 2_009_660 + i })),
		exceptions: [{ reason: 'held' }],
		metrics: { any: 1 },
		legacy: { old: true },
	})
	const a = lightStateFromV3Ledger(v3(0), MIN, '2026-12-18T20:00:00.000Z')
	assert.deepStrictEqual(Object.keys(a).sort(), ['catchupPaidThrough', 'followPaidRanges', 'signerControl', 'startBoundary', 'updatedAt', 'version'])
	assert.equal(a.startBoundary, null)
	assert.deepStrictEqual(a.signerControl, { stop: false })
	const outA = serializeLightState(a)
	const outB = serializeLightState(lightStateFromV3Ledger(v3(1000), MIN, '2026-12-18T20:00:00.000Z'))
	assert.equal(outA, outB)
	assert.equal(outA.includes('settleIntents'), false)
	assert.equal(outA.includes('exceptions'), false)
	assert.throws(() => lightStateFromV3Ledger({ ...v3(0), version: 4 }, MIN, 'x'), /CL_LIGHT_STATE_IMPORT_NOT_V3/)
})

// S9 load

test('S9 load of a malformed file throws the parse error and leaves the file in place; a missing file loads as null', async () => {
	const dir = tmpDir()
	try {
		const file = path.join(dir, 'light.json')
		const bad = '{"version":1,"extra":true}\n'
		writeFileSync(file, bad)
		const store = createLightStateStore({ path: file, minBlock: MIN })
		await assert.rejects(store.load(), (e: Error) => e.message.startsWith('CL_LIGHT_STATE_INVALID: '))
		assert.equal(readFileSync(file, 'utf8'), bad)
		assert.equal(store.lastWritten(), null)
		assert.equal(await createLightStateStore({ path: path.join(dir, 'absent.json'), minBlock: MIN }).load(), null)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

// S8 source check

test('S8 the module source contains no synchronous file call', () => {
	const src = readFileSync(path.join(__dirname, 'clLightState.ts'), 'utf8')
	const needle = 'Sync' + '('
	assert.equal(src.split(needle).length - 1, 0)
})

test('S8b the lightStateCovers helper accepts an equal state and refuses a lower B', () => {
	const s = state()
	assert.equal(lightStateCovers(s, s), true)
	assert.equal(lightStateCovers(state({ catchupPaidThrough: { block: 2_009_646 } }), s), false)
})
