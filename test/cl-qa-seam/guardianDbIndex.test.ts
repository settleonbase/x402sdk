import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { FileGuardianStore, getGuardianStoreInstance, type GuardianChange, type Resolution } from '../../src/endpoint/guardianDb'
import { MemGuardianStore } from './memGuardianStore.js'

// FIXTURE-SYNTHETIC: boundary hash, cursor hash, addresses and pubkey hashes, used only to exercise the index.
const H = { blockNumber: 2423547, blockHash: '0x' + 'ab'.repeat(32) }
const CURSOR_HASH = '0x' + 'cd'.repeat(32)
const ZERO = '0x0000000000000000000000000000000000000000'
const ADDRS = ['0x' + '11'.repeat(20), '0x' + '22'.repeat(20), '0x' + '33'.repeat(20)]
const pkh = (n: number): string => '0x' + n.toString(16).padStart(64, '0')

/** Small deterministic PRNG so every run replays the same sequence. */
function rng(seed: number): () => number {
	let s = seed >>> 0
	return () => {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0
		return s / 2 ** 32
	}
}

type Binding = { validatorIndex: number; pubkeyHash: string; guardianId: bigint; beneficiary: string; stale: boolean }

/**
 * Reference rule: the full scan the store used before the holder index. Written here, independently of guardianDb.ts,
 * so the index is compared with the old answer and not with itself.
 */
function reference(bindings: Map<number, Binding>, validatorIndex: number): Resolution {
	const b = bindings.get(validatorIndex)
	if (!b) return { kind: 'unknown', reason: 'validator_pubkey_unknown' }
	if (b.stale) return { kind: 'unknown', reason: 'stale_reverse_mapping' }
	if (b.guardianId === 0n) return { kind: 'validUnbound', reason: 'unregistered_gid0' }
	if (b.beneficiary.toLowerCase() === ZERO) return { kind: 'unknown', reason: 'zero_beneficiary' }
	for (const other of bindings.values()) {
		if (other.validatorIndex !== b.validatorIndex && other.guardianId === b.guardianId && other.guardianId !== 0n) {
			return { kind: 'unknown', reason: 'binding_conflict' }
		}
	}
	return { kind: 'bound', guardianId: b.guardianId, beneficiary: b.beneficiary.toLowerCase() }
}

function randomChange(r: () => number, validators: number): GuardianChange {
	const validatorIndex = Math.floor(r() * validators)
	if (r() < 0.2) return { kind: 'remove', validatorIndex }
	// Few guardianIds, so collisions (binding_conflict) happen often. 0 is the unregistered case.
	const guardianId = BigInt(Math.floor(r() * 5))
	const stale = r() < 0.15
	const beneficiary = guardianId === 0n ? '' : r() < 0.2 ? ZERO : ADDRS[Math.floor(r() * ADDRS.length)]!
	return { kind: 'upsert', binding: { validatorIndex, pubkeyHash: pkh(validatorIndex), guardianId, beneficiary, stale } }
}

function applyToReference(bindings: Map<number, Binding>, changes: GuardianChange[]): void {
	for (const c of changes) {
		if (c.kind === 'upsert') bindings.set(c.binding.validatorIndex, { ...c.binding })
		else bindings.delete(c.validatorIndex)
	}
}

const ALL_REASONS = [
	'bound',
	'validUnbound',
	'validator_pubkey_unknown',
	'stale_reverse_mapping',
	'zero_beneficiary',
	'binding_conflict',
] as const

function reasonOf(r: Resolution): string {
	return r.kind === 'unknown' ? r.reason : r.kind === 'bound' ? 'bound' : 'validUnbound'
}

for (const seed of [1, 7, 42, 20261204]) {
	test(`the holder index answers exactly as the full scan over a random commit sequence (seed ${seed})`, async () => {
		const r = rng(seed)
		const validators = 12
		const store = new MemGuardianStore()
		const ref = new Map<number, Binding>()
		const seen = new Set<string>()
		let cursor = 2423547
		for (let step = 0; step < 200; step++) {
			const changes = Array.from({ length: 1 + Math.floor(r() * 4) }, () => randomChange(r, validators))
			applyToReference(ref, changes)
			cursor += 1
			await store.commit({ ...(step === 0 ? { H, snapshotComplete: true } : {}), changes, cursor, cursorHash: CURSOR_HASH })
			for (let vi = 0; vi < validators + 2; vi++) {
				const got = await store.resolve(vi, cursor)
				assert.deepEqual(got, reference(ref, vi), `step ${step} validator ${vi}`)
				seen.add(reasonOf(got))
			}
		}
		for (const reason of ALL_REASONS) assert.ok(seen.has(reason), `the sequence exercises ${reason}`)
	})
}

test('a reopened file store rebuilds the same index from its lines', async () => {
	const r = rng(99)
	const validators = 12
	const file = path.join(mkdtempSync(path.join(process.env.VDR_TEST_TMP || tmpdir(), 'guardian-index-')), 'guardian.jsonl')
	const live = FileGuardianStore.open(file)
	const ref = new Map<number, Binding>()
	let cursor = 2423547
	for (let step = 0; step < 120; step++) {
		const changes = Array.from({ length: 1 + Math.floor(r() * 4) }, () => randomChange(r, validators))
		applyToReference(ref, changes)
		cursor += 1
		await live.commit({ ...(step === 0 ? { H, snapshotComplete: true } : {}), changes, cursor, cursorHash: CURSOR_HASH })
	}
	const reopened = FileGuardianStore.open(file)
	assert.equal(reopened.unavailable, null)
	for (let vi = 0; vi < validators + 2; vi++) {
		assert.deepEqual(await reopened.resolve(vi, cursor), reference(ref, vi), `reopened validator ${vi}`)
	}
})

test('one store instance per file: the reporter and the sync share it, and a second file gets its own', async () => {
	const dir = mkdtempSync(path.join(process.env.VDR_TEST_TMP || tmpdir(), 'guardian-shared-'))
	const a = path.join(dir, 'a.jsonl')
	const b = path.join(dir, 'b.jsonl')
	const first = getGuardianStoreInstance(a)
	assert.equal(getGuardianStoreInstance(a), first, 'the same file returns the same instance')
	await first.commit({ H, snapshotComplete: true, changes: [], cursor: 2423547, cursorHash: CURSOR_HASH })
	assert.equal(getGuardianStoreInstance(a).status().guardianCursor, 2423547, 'a commit made through one handle is visible through the other')
	const other = getGuardianStoreInstance(b)
	assert.notEqual(other, first, 'a different file has its own instance')
})
