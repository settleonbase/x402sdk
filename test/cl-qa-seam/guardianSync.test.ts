import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Interface, keccak256, toUtf8Bytes } from 'ethers'
import { FileGuardianStore, ZERO_ADDRESS, takeChangedGuardianIds, type BoundaryH, type GuardianCommit, type GuardianStore } from '../../src/endpoint/guardianDb'
import { MemGuardianStore } from './memGuardianStore.js'
import { GUARDIAN_EVENT_SIGNATURES, type GuardianLog } from '../../src/endpoint/guardianEvents'
import {
	BeaconReadError,
	GUARDIAN_VDR_ABI,
	HttpBeaconIndexSource,
	followGuardianChanges,
	isGuardianSyncedThrough,
	loadProjectPubkeys,
	probeBoundaryState,
	reconcileGuardians,
	refreshGuardian,
	syncGuardianAtBoundary,
	type BeaconIndexSource,
	type FollowOpts,
	type GuardianRpc,
	type PatrolOpts,
	type ProjectPubkeySource,
	type SyncDeps,
} from '../../src/endpoint/guardianSync'

// Every chain, beacon and store in this file is an in-process stand-in. The HTTP Beacon tests use a loopback
// server on a random port. Nothing here reaches the network, a real node, or a production host.
// FIXTURE-SYNTHETIC: all addresses and pubkeys below are made up for these tests.

const VDR = '0xc71e246dd78b37c2fabc905d340932f28f503433'
const A = '0x' + '0a'.repeat(20)
const B = '0x' + '0b'.repeat(20)
const C = '0x' + '0c'.repeat(20)
const pk = (n: number): string => '0x' + n.toString(16).padStart(2, '0').repeat(48)
const P1 = pk(1)
const P2 = pk(2)
const P3 = pk(3)
const P5 = pk(5) // later replaced on guardian 2: its reverse mapping goes stale
const P7 = pk(7) // never registered on chain: a validUnbound candidate
const P9 = pk(9) // not in the Beacon state: unindexed
const P8 = pk(8) // replaced on guardian 4 before the Beacon indexes it; never in the project list
const P10 = pk(10) // the replacement pubkey on guardian 4: not indexed
/** Named message for an assertion that pins a value the store keeps until the next refresh (documented limitation). */
const RECORDED_LIMITATION = 'recorded limitation: before refresh the store keeps the last known value'
const hashOf = (n: number, salt = 'a'): string => keccak256(toUtf8Bytes(`block:${n}:${salt}`))

// ---------------------------------------------------------------------------------------------------------------------
// In-process chain: per-block VDR state, events encoded from the source signatures.
// FIXTURE-SYNTHETIC: FakeChain, the operations and the world below are test stand-ins, not chain data.
// ---------------------------------------------------------------------------------------------------------------------

interface Model {
	startId: bigint
	nextId: bigint
	benef: Map<bigint, string>
	node: Map<bigint, { pubkey: string; active: boolean }>
	reverse: Map<string, bigint>
}

const cloneModel = (m: Model): Model => ({
	startId: m.startId,
	nextId: m.nextId,
	benef: new Map(m.benef),
	node: new Map([...m.node].map(([k, v]) => [k, { ...v }])),
	reverse: new Map(m.reverse),
})

const IFACE = new Interface([
	GUARDIAN_EVENT_SIGNATURES.allocated,
	GUARDIAN_EVENT_SIGNATURES.registered,
	GUARDIAN_EVENT_SIGNATURES.exitedVdr,
	GUARDIAN_EVENT_SIGNATURES.transferred,
	GUARDIAN_EVENT_SIGNATURES.beneficiaryUpdated,
	GUARDIAN_EVENT_SIGNATURES.released,
])
const IFACE_LIB = new Interface([GUARDIAN_EVENT_SIGNATURES.exitedLib])

interface Emit {
	iface: Interface
	name: string
	args: unknown[]
}
type Op = (m: Model) => Emit[]

const benefOf = (m: Model, g: bigint): string => m.benef.get(g) ?? ZERO_ADDRESS

const op = {
	allocate:
		(gid: bigint, ben: string): Op =>
		(m) => {
			m.benef.set(gid, ben.toLowerCase())
			if (gid >= m.nextId) m.nextId = gid + 1n
			return [{ iface: IFACE, name: 'GuardianNodeAllocated', args: [gid, ben, `10.0.0.${gid}`, ben] }]
		},
	register:
		(gid: bigint, pubkey: string): Op =>
		(m) => {
			const ben = benefOf(m, gid)
			m.node.set(gid, { pubkey, active: true })
			m.reverse.set(keccak256(pubkey), gid)
			return [{ iface: IFACE, name: 'NodeValidatorRegistered', args: [gid, ben, keccak256(pubkey), pubkey] }]
		},
	/** The library path: recordNodeValidatorExit emits the layout with the beneficiary in data. */
	exitLib:
		(gid: bigint): Op =>
		(m) => {
			const n = m.node.get(gid)!
			n.active = false
			return [{ iface: IFACE_LIB, name: 'NodeValidatorExited', args: [gid, keccak256(n.pubkey), benefOf(m, gid)] }]
		},
	/** The VDR path: requestFullExit emits the layout with the beneficiary indexed. */
	exitVdr:
		(gid: bigint): Op =>
		(m) => {
			const n = m.node.get(gid)!
			n.active = false
			return [{ iface: IFACE, name: 'NodeValidatorExited', args: [gid, keccak256(n.pubkey), benefOf(m, gid)] }]
		},
	transfer:
		(from: string, to: string, gids: bigint[]): Op =>
		(m) => {
			const out: Emit[] = []
			for (const g of gids) {
				if (benefOf(m, g) !== from.toLowerCase()) throw new Error(`fixture: guardian ${g} is not held by ${from}`)
				m.benef.set(g, to.toLowerCase())
				const n = m.node.get(g)
				if (n && n.active) {
					out.push({ iface: IFACE, name: 'NodeValidatorBeneficiaryUpdated', args: [g, keccak256(n.pubkey), from, to] })
				}
			}
			out.push({ iface: IFACE, name: 'NodesTransferred', args: [from, to, gids] })
			return out
		},
	release:
		(gid: bigint): Op =>
		(m) => {
			const from = benefOf(m, gid)
			m.benef.set(gid, ZERO_ADDRESS)
			return [{ iface: IFACE, name: 'GuardianNodeReleased', args: [gid, from, `10.0.0.${gid}`, from] }]
		},
	/**
	 * transferOneGuardianIdForMarket: changes the beneficiary, with no NodesTransferred. An active validator with a pubkey
	 * emits NodeValidatorBeneficiaryUpdated (TransferLib:145-147). A non-active or unregistered id emits nothing.
	 */
	marketTransfer:
		(gid: bigint, to: string): Op =>
		(m) => {
			const from = benefOf(m, gid)
			m.benef.set(gid, to.toLowerCase())
			const n = m.node.get(gid)
			if (n && n.active && n.pubkey !== '') {
				return [{ iface: IFACE, name: 'NodeValidatorBeneficiaryUpdated', args: [gid, keccak256(n.pubkey), from, to] }]
			}
			return []
		},
}

class FakeChain implements GuardianRpc {
	head = 0
	onCall: ((method: string) => void) | null = null
	failCallAt = new Set<number>()
	/** Block tag of every callAt, in order. */
	callTags: number[] = []
	/** When set, every callAt after this many calls fails as a pruned state (FIXTURE-SYNTHETIC). */
	pruneAfterCalls: number | null = null
	private canon = new Map<number, string>()
	private states = new Map<number, Model>()
	private logsAt = new Map<number, GuardianLog[]>()
	private working: Model = { startId: 1n, nextId: 1n, benef: new Map(), node: new Map(), reverse: new Map() }

	constructor(private readonly vdr: string) {
		this.canon.set(0, hashOf(0))
		this.states.set(0, cloneModel(this.working))
	}

	mine(ops: Op[]): number {
		const n = ++this.head
		const logs: GuardianLog[] = []
		for (const o of ops) {
			for (const e of o(this.working)) {
				const enc = e.iface.encodeEventLog(e.iface.getEvent(e.name)!, e.args)
				logs.push({
					address: this.vdr,
					topics: [...enc.topics],
					data: enc.data,
					blockNumber: n,
					blockHash: hashOf(n),
					transactionHash: '0x' + n.toString(16).padStart(64, '0'),
					logIndex: logs.length,
				})
			}
		}
		this.canon.set(n, hashOf(n))
		this.states.set(n, cloneModel(this.working))
		this.logsAt.set(n, logs)
		return n
	}

	setCanonical(n: number, hash: string): void {
		this.canon.set(n, hash)
	}

	boundary(n: number): BoundaryH {
		return { blockNumber: n, blockHash: this.canon.get(n)! }
	}

	async getBlockHash(n: number): Promise<string | null> {
		return this.canon.get(n) ?? null
	}

	async callAt(tag: number | string, to: string, data: string): Promise<string> {
		this.onCall?.('callAt')
		const n = Number(tag)
		this.callTags.push(n)
		if (this.pruneAfterCalls !== null && this.callTags.length > this.pruneAfterCalls) {
			throw new Error('missing trie node (fixture: state of this block is pruned)')
		}
		if (this.failCallAt.has(n)) throw new Error('rpc unavailable')
		const m = this.states.get(n)
		if (!m) throw new Error(`no state at block ${n}`)
		if (to.toLowerCase() !== this.vdr.toLowerCase()) throw new Error('call to an unexpected address')
		const tx = GUARDIAN_VDR_ABI.parseTransaction({ data })!
		// The first argument exists only for the functions that take one. Indexing a missing one throws in ethers.
		const gid = (tx.args.length > 0 ? tx.args[0] : 0n) as bigint
		let values: unknown[]
		switch (tx.name) {
			case 'guardianAllocStartId':
				values = [m.startId]
				break
			case 'nextGuardianAllocId':
				values = [m.nextId]
				break
			case 'guardianIdBeneficiary':
				values = [benefOf(m, gid)]
				break
			case 'getNodeValidator': {
				const v = m.node.get(gid)
				values = [v?.pubkey ?? '0x', benefOf(m, gid), 0n, 0n, v?.active ?? false]
				break
			}
			case 'getNodeByValidatorPubkeyHash':
				values = [m.reverse.get(tx.args[0] as string) ?? 0n]
				break
			default:
				throw new Error(`fake: unhandled ${tx.name}`)
		}
		return GUARDIAN_VDR_ABI.encodeFunctionResult(tx.name, values)
	}

	async getLogs(f: { fromBlock: number; toBlock: number; address: string; topics?: (string | string[] | null)[] }): Promise<GuardianLog[]> {
		const want = f.topics?.[0]
		const out: GuardianLog[] = []
		for (let n = f.fromBlock; n <= f.toBlock; n++) {
			for (const l of this.logsAt.get(n) ?? []) {
				if (Array.isArray(want) && !want.includes(l.topics[0])) continue
				out.push({ ...l, topics: [...l.topics] })
			}
		}
		return out
	}
}

/** FIXTURE-SYNTHETIC: in-process Beacon stand-in with a fixed index table. */
class FakeBeacon implements BeaconIndexSource {
	index = new Map<string, number>([
		[P1, 11],
		[P2, 12],
		[P3, 13],
		[P5, 15],
		[P7, 14],
	])
	missing = new Set<string>()
	missingAll = false
	failAll = false
	calls: string[][] = []
	async indexByPubkeys(pubkeys: string[], _atState: string): Promise<Map<string, number | null>> {
		this.calls.push(pubkeys)
		if (this.failAll) throw new BeaconReadError('beacon down (fake)')
		const out = new Map<string, number | null>()
		for (const p of pubkeys) {
			const v = this.index.get(p)
			out.set(p, this.missingAll || this.missing.has(p) || v === undefined ? null : v)
		}
		return out
	}
}

/**
 * FIXTURE-SYNTHETIC world used by most tests. Guardian 1 to A, validator P1 (index 11). Guardian 2 held P5 (index 15) and then
 * P2 (index 12), so P5's reverse mapping is stale. Guardian 3 was released after P3 (index 13), so it is zero.
 * Guardian 4 is allocated with no validator. P7 (index 14) is never registered and P9 is not in the Beacon state.
 */
function buildWorld(chain: FakeChain): number {
	chain.mine([op.allocate(1n, A), op.allocate(2n, A), op.allocate(3n, B)]) // 1
	chain.mine([op.register(1n, P1)]) // 2
	chain.mine([op.register(2n, P5)]) // 3
	chain.mine([op.exitLib(2n)]) // 4
	chain.mine([op.register(2n, P2)]) // 5
	chain.mine([op.register(3n, P3)]) // 6
	chain.mine([op.exitVdr(3n)]) // 7
	chain.mine([op.release(3n)]) // 8
	return chain.mine([op.allocate(4n, C)]) // 9
}

const EXTRA = [P5, P7, P9]

let projectFixture: ProjectPubkeySource | null = null

/** FIXTURE-SYNTHETIC: the project list used by these tests (EXTRA), written once and verified by SHA256 on every use. */
function projectSource(): ProjectPubkeySource {
	if (!projectFixture) {
		const { file, sha } = writePubkeyFile({ fixture: 'FIXTURE-SYNTHETIC', count: EXTRA.length, pubkeys: EXTRA })
		projectFixture = { file, sha256: sha, count: EXTRA.length }
	}
	return projectFixture
}

function depsFor(rpc: GuardianRpc, beacon: BeaconIndexSource, store: GuardianStore): SyncDeps {
	return { rpc, beacon, store, vdr: VDR, projectPubkeys: projectSource() }
}

function tmpFile(): string {
	const base = process.env.VDR_TEST_TMP || tmpdir()
	mkdirSync(base, { recursive: true })
	return path.join(mkdtempSync(path.join(base, 'guardian-sync-')), 'guardian.jsonl')
}

async function syncWorld(chain: FakeChain, store: GuardianStore, beacon = new FakeBeacon(), H = 9) {
	return syncGuardianAtBoundary(depsFor(chain, beacon, store), chain.boundary(H))
}

const follow = (chain: FakeChain, beacon: BeaconIndexSource, store: GuardianStore, opts: Partial<FollowOpts> = {}) =>
	followGuardianChanges(depsFor(chain, beacon, store), {
		from: 10,
		confirmationDepth: 0,
		windowSize: 3,
		tip: chain.head,
		...opts,
	})

// ---------------------------------------------------------------------------------------------------------------------
// Cold-start snapshot
// ---------------------------------------------------------------------------------------------------------------------

test('cold-start snapshot reads the boundary block and resolves every case the source defines', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	const r = await syncWorld(chain, store, beacon)
	assert.equal(r.ok, true)
	if (!r.ok) return
	assert.equal(r.skipped, false)
	assert.deepEqual(r.unindexed, [P9])
	assert.equal(store.status().snapshotComplete, true)
	assert.equal(store.status().guardianCursor, 9)

	assert.deepEqual(await store.resolve(11, 9), { kind: 'bound', guardianId: 1n, beneficiary: A.toLowerCase() })
	assert.deepEqual(await store.resolve(12, 9), { kind: 'bound', guardianId: 2n, beneficiary: A.toLowerCase() })
	assert.deepEqual(await store.resolve(13, 9), { kind: 'unknown', reason: 'zero_beneficiary' })
	assert.deepEqual(await store.resolve(15, 9), { kind: 'unknown', reason: 'stale_reverse_mapping' })
	assert.deepEqual(await store.resolve(14, 9), { kind: 'validUnbound', reason: 'unregistered_gid0' })
	assert.deepEqual(await store.resolve(16, 9), { kind: 'unknown', reason: 'validator_pubkey_unknown' })
})

test('a second snapshot with the same H is skipped, and a different H is refused', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	assert.equal((await syncWorld(chain, store)).ok, true)
	const again = await syncWorld(chain, store)
	assert.deepEqual(again, { ok: true, skipped: true, changes: 0, unindexed: [] })
	const other = await syncGuardianAtBoundary(depsFor(chain, new FakeBeacon(), store), chain.boundary(8))
	assert.equal(other.ok, false)
	if (other.ok) return
	assert.equal(other.reason, 'boundary_changed')
})

test('Beacon returns nothing for every pubkey: validator_pubkey_unknown, never a validUnbound or an unbinding', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	beacon.missingAll = true
	const r = await syncWorld(chain, store, beacon)
	assert.equal(r.ok, true)
	if (!r.ok) return
	assert.equal(r.changes, 0)
	// Six pubkeys: P1, P2 and P3 from the guardians, and P5, P7 and P9 from the extra list.
	assert.deepEqual(new Set(r.unindexed), new Set([P1, P2, P3, P5, P7, P9]))
	assert.deepEqual(await store.resolve(11, 9), { kind: 'unknown', reason: 'validator_pubkey_unknown' })
	assert.deepEqual(await store.resolve(14, 9), { kind: 'unknown', reason: 'validator_pubkey_unknown' })
})

test('a Beacon outage fails the snapshot, writes nothing, and the next attempt succeeds', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	beacon.failAll = true
	const r = await syncWorld(chain, store, beacon)
	assert.equal(r.ok, false)
	if (r.ok) return
	assert.equal(r.reason, 'beacon_unavailable')
	assert.equal(store.status().snapshotComplete, false)
	assert.deepEqual(await store.resolve(11, 9), { kind: 'unknown', reason: 'db_not_synced' })

	beacon.failAll = false
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	assert.deepEqual(await store.resolve(11, 9), { kind: 'bound', guardianId: 1n, beneficiary: A.toLowerCase() })
})

test('a chain read failure at the boundary is unknown and retryable, not an unbinding', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	chain.failCallAt.add(9)
	const r = await syncWorld(chain, store)
	assert.equal(r.ok, false)
	if (r.ok) return
	assert.equal(r.reason, 'read_failed')
	assert.equal(store.status().snapshotComplete, false)
	assert.deepEqual(await store.resolve(11, 9), { kind: 'unknown', reason: 'db_not_synced' })

	chain.failCallAt.delete(9)
	assert.equal((await syncWorld(chain, store)).ok, true)
})

test('H hash differing before the reads fails and writes nothing', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	chain.setCanonical(9, hashOf(9, 'reorged'))
	const store = new MemGuardianStore()
	const r = await syncGuardianAtBoundary(depsFor(chain, new FakeBeacon(), store), { blockNumber: 9, blockHash: hashOf(9) })
	assert.equal(r.ok, false)
	if (r.ok) return
	assert.equal(r.reason, 'boundary_hash_mismatch')
	assert.equal(store.status().snapshotComplete, false)
})

test('H hash changing during the reads fails and writes nothing', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	let fired = false
	chain.onCall = () => {
		if (!fired) {
			fired = true
			chain.setCanonical(9, hashOf(9, 'reorged-mid-sync'))
		}
	}
	const r = await syncGuardianAtBoundary(depsFor(chain, new FakeBeacon(), store), { blockNumber: 9, blockHash: hashOf(9) })
	chain.onCall = null
	assert.equal(r.ok, false)
	if (r.ok) return
	assert.equal(r.reason, 'boundary_hash_mismatch')
	assert.equal(store.status().snapshotComplete, false)
})

// ---------------------------------------------------------------------------------------------------------------------
// Incremental follow
// ---------------------------------------------------------------------------------------------------------------------

test('a change made while the snapshot was running is covered by the follow from H+1', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	// The chain moves on during the snapshot: block 10 moves guardian 1 from A to B, block 11 moves guardian 2 to C.
	let mined = false
	chain.onCall = () => {
		if (!mined) {
			mined = true
			chain.mine([op.transfer(A, B, [1n])])
			chain.mine([op.transfer(A, C, [2n])])
		}
	}
	assert.equal((await syncWorld(chain, store)).ok, true)
	chain.onCall = null
	assert.deepEqual(await store.resolve(11, 9), { kind: 'bound', guardianId: 1n, beneficiary: A.toLowerCase() }, 'snapshot is pinned to H')

	const f = await follow(chain, new FakeBeacon(), store)
	assert.equal(f.ok, true)
	assert.deepEqual(await store.resolve(11, 11), { kind: 'bound', guardianId: 1n, beneficiary: B.toLowerCase() })
	assert.deepEqual(await store.resolve(12, 11), { kind: 'bound', guardianId: 2n, beneficiary: C.toLowerCase() })
})

test('the follow applies only up to tip - confirmationDepth', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	assert.equal((await syncWorld(chain, store)).ok, true)
	chain.mine([op.transfer(A, B, [1n])]) // 10
	chain.mine([]) // 11
	chain.mine([op.transfer(A, C, [2n])]) // 12

	const first = await follow(chain, new FakeBeacon(), store, { tip: 11, confirmationDepth: 0 })
	assert.equal(first.ok, true)
	assert.equal(store.status().guardianCursor, 11)
	assert.deepEqual(await store.resolve(12, 11), { kind: 'bound', guardianId: 2n, beneficiary: A.toLowerCase() })

	// Tip 12 with depth 2 reaches block 10 only, which is already applied, so nothing moves.
	const deep = await follow(chain, new FakeBeacon(), store, { tip: 12, confirmationDepth: 2 })
	assert.equal(deep.ok, true)
	assert.equal(store.status().guardianCursor, 11)

	const later = await follow(chain, new FakeBeacon(), store, { tip: 14, confirmationDepth: 2 })
	assert.equal(later.ok, true)
	assert.equal(store.status().guardianCursor, 12)
	assert.deepEqual(await store.resolve(12, 12), { kind: 'bound', guardianId: 2n, beneficiary: C.toLowerCase() })
})

test('a window commit writes the bindings and the cursor together, and a crash resumes from the persisted cursor', async () => {
	// One chain with changes in many windows. Every transfer obeys the source precondition (current holder).
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	chain.mine([op.transfer(A, B, [1n])]) // 10: active validator, event + beneficiaryUpdated
	chain.mine([op.transfer(A, C, [2n])]) // 11: active validator
	chain.mine([op.transfer(B, A, [1n])]) // 12
	chain.mine([op.exitLib(2n)]) // 13: library exit layout
	chain.mine([op.transfer(C, A, [2n])]) // 14: inactive validator, so NodesTransferred only
	chain.mine([op.release(2n)]) // 15: released to zero, now inactive
	chain.mine([op.allocate(5n, B)]) // 16
	chain.mine([]) // 17
	chain.mine([op.transfer(B, C, [5n])]) // 18
	chain.mine([]) // 19
	chain.mine([]) // 20

	const probes = [11, 12, 13, 14, 15, 16]

	// Reference: the same chain, uninterrupted, in memory.
	const ref = new MemGuardianStore()
	assert.equal((await syncWorld(chain, ref)).ok, true)
	const refRun = await follow(chain, new FakeBeacon(), ref, { windowSize: 2 })
	assert.equal(refRun.ok, true)
	assert.equal(ref.status().guardianCursor, 20)
	const refResolved = await Promise.all(probes.map((v) => ref.resolve(v, 20)))
	// The reference must differ from the snapshot, or the crash comparison below would prove nothing.
	assert.deepEqual(refResolved[1], { kind: 'unknown', reason: 'zero_beneficiary' }, 'guardian 2 was released by block 15')
	assert.deepEqual(refResolved[3], { kind: 'validUnbound', reason: 'unregistered_gid0' })

	// Crash run on the file store. Follow commit number 2 fails, either before or after it is persisted.
	for (const mode of ['before', 'after'] as const) {
		const file = tmpFile()
		const fileStore = FileGuardianStore.open(file)
		assert.equal((await syncWorld(chain, fileStore)).ok, true)
		let commits = 0
		const crashing: GuardianStore = {
			resolve: (v, b) => fileStore.resolve(v, b),
			peekBinding: (v) => fileStore.peekBinding(v),
			resolveWithBinding: (v, b) => fileStore.resolveWithBinding(v, b),
			status: () => fileStore.status(),
			commit: async (b: GuardianCommit) => {
				commits++
				if (commits === 2 && mode === 'before') throw new Error('crash before persist (fake)')
				await fileStore.commit(b)
				if (commits === 2 && mode === 'after') throw new Error('crash after persist (fake)')
			},
		}
		const crashed = await follow(chain, new FakeBeacon(), crashing, { windowSize: 2 })
		assert.equal(crashed.ok, false, mode)
		if (crashed.ok) return
		assert.equal(crashed.reason, 'commit_failed', mode)
		const expectedCursor = mode === 'before' ? 11 : 13
		assert.equal(crashed.cursor, expectedCursor, `${mode}: cursor after the crash`)

		// Restart: reopen the file and continue from the persisted cursor.
		const reopened = FileGuardianStore.open(file)
		assert.equal(reopened.unavailable, null)
		assert.equal(reopened.status().guardianCursor, expectedCursor, `${mode}: persisted cursor`)
		const resumed = await follow(chain, new FakeBeacon(), reopened, { windowSize: 2 })
		assert.equal(resumed.ok, true, mode)
		assert.equal(reopened.status().guardianCursor, 20)
		assert.deepEqual(await Promise.all(probes.map((v) => reopened.resolve(v, 20))), refResolved, `${mode}: same result as uninterrupted`)
	}
})

test('a removed log fails the window and leaves the cursor where it was', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	assert.equal((await syncWorld(chain, store)).ok, true)
	chain.mine([op.transfer(A, B, [1n])]) // 10
	const rpc: GuardianRpc = {
		getBlockHash: (n) => chain.getBlockHash(n),
		callAt: (t, to, d) => chain.callAt(t, to, d),
		getLogs: async (f) => (await chain.getLogs(f)).map((l) => ({ ...l, removed: true })),
	}
	const r = await followGuardianChanges(depsFor(rpc, new FakeBeacon(), store), { from: 10, confirmationDepth: 0, windowSize: 3, tip: 10 })
	assert.equal(r.ok, false)
	if (r.ok) return
	assert.equal(r.reason, 'log_removed')
	assert.equal(store.status().guardianCursor, 9)
	assert.deepEqual(await store.resolve(11, 9), { kind: 'bound', guardianId: 1n, beneficiary: A.toLowerCase() })
})

test('a log whose blockHash is not the canonical hash fails the window', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	assert.equal((await syncWorld(chain, store)).ok, true)
	chain.mine([op.transfer(A, B, [1n])]) // 10
	const rpc: GuardianRpc = {
		getBlockHash: (n) => chain.getBlockHash(n),
		callAt: (t, to, d) => chain.callAt(t, to, d),
		getLogs: async (f) => (await chain.getLogs(f)).map((l) => ({ ...l, blockHash: hashOf(10, 'other-fork') })),
	}
	const r = await followGuardianChanges(depsFor(rpc, new FakeBeacon(), store), { from: 10, confirmationDepth: 0, windowSize: 3, tip: 10 })
	assert.equal(r.ok, false)
	if (r.ok) return
	assert.equal(r.reason, 'log_block_hash_mismatch')
	assert.equal(store.status().guardianCursor, 9)
})

test('an unknown topic returned for the VDR address fails the window and is never skipped', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	assert.equal((await syncWorld(chain, store)).ok, true)
	chain.mine([]) // 10
	const erc20Transfer = keccak256(toUtf8Bytes('Transfer(address,address,uint256)'))
	const rpc: GuardianRpc = {
		getBlockHash: (n) => chain.getBlockHash(n),
		callAt: (t, to, d) => chain.callAt(t, to, d),
		getLogs: async () => [
			{
				address: VDR,
				topics: [erc20Transfer, '0x' + '00'.repeat(32), '0x' + '00'.repeat(32)],
				data: '0x' + '00'.repeat(32),
				blockNumber: 10,
				blockHash: hashOf(10),
				transactionHash: '0x' + '11'.repeat(32),
				logIndex: 0,
			},
		],
	}
	const r = await followGuardianChanges(depsFor(rpc, new FakeBeacon(), store), { from: 10, confirmationDepth: 0, windowSize: 3, tip: 10 })
	assert.equal(r.ok, false)
	if (r.ok) return
	assert.equal(r.reason, 'log_unknown_topic')
	assert.equal(store.status().guardianCursor, 9)
})

test('a gap between the persisted cursor and from fails without moving the cursor', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	assert.equal((await syncWorld(chain, store)).ok, true)
	chain.mine([])
	chain.mine([])
	const r = await follow(chain, new FakeBeacon(), store, { from: 12 })
	assert.equal(r.ok, false)
	if (r.ok) return
	assert.equal(r.reason, 'gap')
	assert.equal(store.status().guardianCursor, 9)
})

test('a reorg of the persisted cursor block fails the follow', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	assert.equal((await syncWorld(chain, store)).ok, true)
	chain.mine([op.transfer(A, B, [1n])])
	chain.setCanonical(9, hashOf(9, 'reorged'))
	const r = await follow(chain, new FakeBeacon(), store)
	assert.equal(r.ok, false)
	if (r.ok) return
	assert.equal(r.reason, 'cursor_hash_mismatch')
	assert.equal(store.status().guardianCursor, 9)
})

test('a Beacon miss during the follow never unbinds an indexed pubkey, and the next patrol corrects its beneficiary', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	assert.equal((await syncWorld(chain, store)).ok, true)
	chain.mine([op.transfer(A, B, [1n])]) // 10: event for P1
	const miss = new FakeBeacon()
	miss.missing.add(P1)
	const r = await follow(chain, miss, store)
	assert.equal(r.ok, true)
	if (!r.ok) return
	assert.deepEqual(r.unindexed, [P1])
	// A miss is never an unbinding. The binding stays with the beneficiary it had before the miss, while the chain says B.
	assert.deepEqual(await store.resolve(11, 10), boundOf(1n, A), RECORDED_LIMITATION)
	const p = await patrol(chain, new FakeBeacon(), store)
	assert.equal(p.ok, true)
	if (!p.ok) return
	assert.equal(p.changes, 1)
	assert.deepEqual(await store.resolve(11, 10), boundOf(1n, B))
})

test('a Beacon miss during the follow leaves a newly registered pubkey unbound, and the next patrol binds it', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	chain.mine([op.register(4n, P9)]) // 10: guardian 4 gets P9, which the Beacon does not index yet
	const miss = new FakeBeacon()
	miss.missing.add(P9)
	const f = await follow(chain, miss, store)
	assert.equal(f.ok, true)
	if (!f.ok) return
	assert.deepEqual(f.unindexed, [P9])
	assert.equal(store.status().guardianCursor, 10) // the cursor moved past the event, so the event is not read again
	assert.deepEqual(await store.resolve(16, 10), { kind: 'unknown', reason: 'validator_pubkey_unknown' })
	beacon.index.set(P9, 16)
	const p = await patrol(chain, beacon, store)
	assert.deepEqual(p, { ok: true, checked: 4, withoutValidator: 0, changes: 1, unindexed: [], cursor: 10 })
	assert.deepEqual(await store.resolve(16, 10), boundOf(4n, C))
})

test('a transfer-market change on an active guardian id emits NodeValidatorBeneficiaryUpdated, and the follow applies it without a patrol', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	chain.mine([op.marketTransfer(1n, C)]) // 10: active validator, so the event is emitted and the follow reads it
	const f = await follow(chain, beacon, store)
	assert.equal(f.ok, true)
	if (!f.ok) return
	assert.equal(f.changes, 1)
	assert.deepEqual(await store.resolve(11, 10), boundOf(1n, C))
	const p = await patrol(chain, beacon, store)
	assert.equal(p.ok, true)
	if (!p.ok) return
	assert.equal(p.changes, 0) // nothing left for the patrol to correct
})

test('a transfer-market change on a non-active guardian id emits nothing, and the patrol corrects it', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	chain.mine([op.exitVdr(2n)]) // 10: guardian 2 is no longer active
	assert.equal((await follow(chain, beacon, store)).ok, true)
	chain.mine([op.marketTransfer(2n, C)]) // 11: no event at all for an inactive node
	const f = await follow(chain, beacon, store)
	assert.equal(f.ok, true)
	if (!f.ok) return
	assert.equal(f.changes, 0)
	assert.deepEqual(await store.resolve(12, 11), boundOf(2n, A)) // behind the chain
	const p = await patrol(chain, beacon, store)
	assert.equal(p.ok, true)
	if (!p.ok) return
	assert.equal(p.changes, 1)
	assert.deepEqual(await store.resolve(12, 11), boundOf(2n, C))
})

test('a follow records the guardian ids its events name, active change included; a silent change records nothing; the patrol that corrects it records the id', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	takeChangedGuardianIds() // the snapshot's own marks are not under test here
	chain.mine([op.exitVdr(2n)]) // 10: an event names guardian 2, whose active state changes
	assert.equal((await follow(chain, beacon, store)).ok, true)
	const exited = takeChangedGuardianIds()
	assert.equal(exited.all, false)
	assert.ok(exited.gids.includes('2'), 'the exit names id 2, so 2 is recorded')
	chain.mine([op.marketTransfer(2n, C)]) // 11: no event at all for an inactive node
	assert.equal((await follow(chain, beacon, store)).ok, true)
	assert.deepEqual(takeChangedGuardianIds().gids, [], 'a silent change emits nothing, so the follow records nothing')
	assert.equal((await patrol(chain, beacon, store)).ok, true)
	assert.ok(takeChangedGuardianIds().gids.includes('2'), 'the patrol that corrects the silent change records id 2 through its library commit')
})

test('a VDR-layout NodeValidatorExited (three indexed) and a library-layout one (two indexed) both decode through the follow', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	chain.mine([op.exitVdr(1n)]) // 10: four topics, beneficiary indexed
	chain.mine([op.exitLib(2n)]) // 11: three topics, beneficiary in data
	const r = await follow(chain, beacon, store)
	assert.equal(r.ok, true)
	if (!r.ok) return
	assert.equal(r.cursor, 11)
	assert.equal(r.windows, 1)
	assert.equal(r.changes, 2) // both exited pubkeys are re-read at the window end
	assert.deepEqual(await store.resolve(11, 11), boundOf(1n, A))
	assert.deepEqual(await store.resolve(12, 11), boundOf(2n, A))
})


test('follow before a complete snapshot is refused, and isGuardianSyncedThrough reflects the cursor', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const early = await follow(chain, new FakeBeacon(), store)
	assert.equal(early.ok, false)
	if (early.ok) return
	assert.equal(early.reason, 'not_snapshotted')
	assert.equal(isGuardianSyncedThrough(store, 9), false)
	assert.equal((await syncWorld(chain, store)).ok, true)
	assert.equal(isGuardianSyncedThrough(store, 9), true)
	assert.equal(isGuardianSyncedThrough(store, 10), false)
})

// ---------------------------------------------------------------------------------------------------------------------
// HTTP Beacon index source: loopback test servers on random ports
// ---------------------------------------------------------------------------------------------------------------------

interface Hit {
	url: string
}

async function startServer(handler: (req: IncomingMessage, res: ServerResponse, ids: string[]) => void): Promise<{ base: string; hits: Hit[]; close: () => Promise<void> }> {
	const hits: Hit[] = []
	const server: Server = createServer((req, res) => {
		const url = new URL(req.url ?? '/', 'http://127.0.0.1')
		hits.push({ url: url.pathname + url.search })
		const ids = (url.searchParams.get('id') ?? '').split(',').filter((x) => x.length > 0)
		handler(req, res, ids)
	})
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
	const port = (server.address() as AddressInfo).port
	return {
		base: `http://127.0.0.1:${port}`,
		hits,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections()
				server.close(() => resolve())
			}),
	}
}

function validBody(ids: string[], indexOf: (id: string, i: number) => number | null): string {
	const data: unknown[] = []
	ids.forEach((id, i) => {
		const idx = indexOf(id, i)
		if (idx !== null) data.push({ index: String(idx), validator: { pubkey: id } })
	})
	return JSON.stringify({ execution_optimistic: false, finalized: true, data })
}

async function closedBase(): Promise<string> {
	const s = await startServer(() => undefined)
	await s.close()
	return s.base
}

test('HttpBeaconIndexSource: a valid local read is used and the fallback is never contacted', async () => {
	const primary = await startServer((_req, res, ids) => res.end(validBody(ids, (id) => (id === P1 ? 11 : null))))
	const fallback = await startServer((_req, res, ids) => res.end(validBody(ids, () => 999)))
	try {
		const src = new HttpBeaconIndexSource({ primary: primary.base, fallback: fallback.base })
		const out = await src.indexByPubkeys([P1, P2], 'finalized')
		assert.equal(out.get(P1), 11)
		assert.equal(out.get(P2), null, 'not found in a valid read is null, not an error')
		assert.equal(fallback.hits.length, 0)
		assert.equal(primary.hits.length, 1)
	} finally {
		await primary.close()
		await fallback.close()
	}
})

test('HttpBeaconIndexSource: an HTTP error on the primary falls back to the configured backup', async () => {
	const primary = await startServer((_req, res) => {
		res.statusCode = 503
		res.end('busy')
	})
	const fallback = await startServer((_req, res, ids) => res.end(validBody(ids, () => 21)))
	try {
		const out = await new HttpBeaconIndexSource({ primary: primary.base, fallback: fallback.base }).indexByPubkeys([P3], 'finalized')
		assert.equal(out.get(P3), 21)
		assert.equal(primary.hits.length, 1)
		assert.equal(fallback.hits.length, 1)
	} finally {
		await primary.close()
		await fallback.close()
	}
})

test('HttpBeaconIndexSource: an unreachable primary (connection refused) falls back', async () => {
	const deadBase = await closedBase()
	const fallback = await startServer((_req, res, ids) => res.end(validBody(ids, () => 31)))
	try {
		const out = await new HttpBeaconIndexSource({ primary: deadBase, fallback: fallback.base }).indexByPubkeys([P1], 'finalized')
		assert.equal(out.get(P1), 31)
		assert.equal(fallback.hits.length, 1)
	} finally {
		await fallback.close()
	}
})

test('HttpBeaconIndexSource: a response that names a pubkey that was not requested is invalid, so the backup is used', async () => {
	const primary = await startServer((_req, res) => res.end(JSON.stringify({ data: [{ index: '5', validator: { pubkey: P7 } }] })))
	const fallback = await startServer((_req, res, ids) => res.end(validBody(ids, () => 41)))
	try {
		const out = await new HttpBeaconIndexSource({ primary: primary.base, fallback: fallback.base }).indexByPubkeys([P1], 'finalized')
		assert.equal(out.get(P1), 41)
		assert.equal(fallback.hits.length, 1)
	} finally {
		await primary.close()
		await fallback.close()
	}
})

test('HttpBeaconIndexSource: a timed-out primary falls back', async () => {
	const primary = await startServer((_req, res, ids) => {
		const t = setTimeout(() => res.end(validBody(ids, () => 1)), 1500)
		res.on('close', () => clearTimeout(t))
	})
	const fallback = await startServer((_req, res, ids) => res.end(validBody(ids, () => 51)))
	try {
		const src = new HttpBeaconIndexSource({ primary: primary.base, fallback: fallback.base, timeoutMs: 150 })
		const out = await src.indexByPubkeys([P1], 'finalized')
		assert.equal(out.get(P1), 51)
	} finally {
		await primary.close()
		await fallback.close()
	}
})

test('HttpBeaconIndexSource: with no valid read anywhere the call throws BeaconReadError, which the sync reads as unknown', async () => {
	const dead = await closedBase()
	const src = new HttpBeaconIndexSource({ primary: dead })
	await assert.rejects(src.indexByPubkeys([P1], 'finalized'), BeaconReadError)
})

test('HttpBeaconIndexSource: requests carry at most 100 ids each, and every id is asked for once', async () => {
	const many: string[] = []
	for (let i = 1; i <= 250; i++) many.push('0x' + i.toString(16).padStart(96, '0'))
	const primary = await startServer((_req, res, ids) => res.end(validBody(ids, (_id, i) => i)))
	try {
		const out = await new HttpBeaconIndexSource({ primary: primary.base }).indexByPubkeys(many, 'finalized')
		assert.equal(out.size, 250)
		assert.equal(primary.hits.length, 3)
		for (const h of primary.hits) {
			const n = (new URL(primary.base + h.url).searchParams.get('id') ?? '').split(',').length
			assert.ok(n <= 100, `batch of ${n}`)
		}
	} finally {
		await primary.close()
	}
})

test('HttpBeaconIndexSource: the request names the state id and uses the Beacon REST path', async () => {
	const primary = await startServer((_req, res, ids) => res.end(validBody(ids, () => 7)))
	try {
		await new HttpBeaconIndexSource({ primary: primary.base }).indexByPubkeys([P1], 'finalized')
		assert.equal(primary.hits.length, 1)
		const u = new URL(primary.base + primary.hits[0].url)
		assert.equal(u.pathname, '/eth/v1/beacon/states/finalized/validators')
		assert.equal(u.searchParams.get('id'), P1)
	} finally {
		await primary.close()
	}
})

// ---------------------------------------------------------------------------------------------------------------------
// Patrol, refresh and project pubkey list
// ---------------------------------------------------------------------------------------------------------------------

/** FIXTURE-SYNTHETIC: a store wrapper that counts commits and can fail one commit before or after it persists. */
class ArmedStore implements GuardianStore {
	commits = 0
	crash: 'none' | 'before' | 'after' = 'none'
	constructor(private readonly inner: GuardianStore) {}
	resolve(validatorIndex: number, atBlock: number) {
		return this.inner.resolve(validatorIndex, atBlock)
	}
	peekBinding(validatorIndex: number) {
		return this.inner.peekBinding(validatorIndex)
	}
	resolveWithBinding(validatorIndex: number, atBlock: number) {
		return this.inner.resolveWithBinding(validatorIndex, atBlock)
	}
	status() {
		return this.inner.status()
	}
	async commit(batch: GuardianCommit): Promise<void> {
		this.commits++
		if (this.crash === 'before') {
			this.crash = 'none'
			throw new Error('fixture: crash before persist')
		}
		await this.inner.commit(batch)
		if (this.crash === 'after') {
			this.crash = 'none'
			throw new Error('fixture: crash after persist')
		}
	}
}

/** Patrol at the store's own cursor, as the caller does. */
const patrol = (chain: FakeChain, beacon: BeaconIndexSource, store: GuardianStore, scope: PatrolOpts['scope'] = 'all') =>
	reconcileGuardians(depsFor(chain, beacon, store), { atBlock: store.status().guardianCursor, scope })

const boundOf = (gid: bigint, who: string) => ({ kind: 'bound', guardianId: gid, beneficiary: who.toLowerCase() })

test('patrol corrects a beneficiary change that emitted no event, and leaves H and the cursor alone', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	chain.mine([op.exitVdr(1n)]) // 10: guardian 1 is no longer active
	assert.equal((await follow(chain, beacon, store)).ok, true)
	chain.mine([op.marketTransfer(1n, C)]) // 11: non-active, so no event
	assert.equal((await follow(chain, beacon, store)).ok, true) // no event in this window: the store stays behind
	assert.equal(store.status().guardianCursor, 11)
	assert.deepEqual(await store.resolve(11, 11), boundOf(1n, A), RECORDED_LIMITATION)
	const before = store.status()

	const r = await patrol(chain, beacon, store)
	assert.deepEqual(r, { ok: true, checked: 4, withoutValidator: 1, changes: 1, unindexed: [P9], cursor: 11 })
	assert.deepEqual(await store.resolve(11, 11), boundOf(1n, C))
	const after = store.status()
	assert.deepEqual(after.H, before.H)
	assert.equal(after.guardianCursor, 11)
	assert.equal(after.cursorHash, before.cursorHash)
})

test('a patrol with nothing to change writes no commit', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new ArmedStore(new MemGuardianStore())
	const beacon = new FakeBeacon()
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	const commits = store.commits
	const r = await patrol(chain, beacon, store)
	assert.equal(r.ok, true)
	if (!r.ok) return
	assert.equal(r.changes, 0)
	assert.equal(store.commits, commits)
})

test('a patrol Beacon miss keeps the existing binding and lists the pubkey as unindexed', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	chain.mine([op.exitVdr(1n)]) // 10: guardian 1 is no longer active
	assert.equal((await follow(chain, beacon, store)).ok, true)
	chain.mine([op.marketTransfer(1n, C)]) // 11: non-active, so no event
	assert.equal((await follow(chain, beacon, store)).ok, true) // no event in this window: the store stays behind

	const miss = new FakeBeacon()
	miss.missing.add(P1)
	const r = await patrol(chain, miss, store)
	assert.deepEqual(r, { ok: true, checked: 4, withoutValidator: 1, changes: 0, unindexed: [P1, P9], cursor: 11 })
	assert.deepEqual(await store.resolve(11, 11), boundOf(1n, A), RECORDED_LIMITATION)

	const later = await patrol(chain, beacon, store)
	assert.equal(later.ok, true)
	if (!later.ok) return
	assert.equal(later.changes, 1)
	assert.deepEqual(await store.resolve(11, 11), boundOf(1n, C))
})

test('a patrol read failure or a Beacon outage writes nothing, and the next patrol corrects the binding', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new ArmedStore(new MemGuardianStore())
	const beacon = new FakeBeacon()
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	chain.mine([op.exitVdr(1n)]) // 10: guardian 1 is no longer active
	assert.equal((await follow(chain, beacon, store)).ok, true)
	chain.mine([op.marketTransfer(1n, C)]) // 11: non-active, so no event
	assert.equal((await follow(chain, beacon, store)).ok, true) // no event in this window: the store stays behind
	const before = store.status()
	const commits = store.commits

	chain.failCallAt.add(11)
	const readFail = await patrol(chain, beacon, store)
	assert.equal(readFail.ok, false)
	if (readFail.ok) return
	assert.equal(readFail.reason, 'read_failed')
	chain.failCallAt.clear()

	const down = new FakeBeacon()
	down.failAll = true
	const beaconFail = await patrol(chain, down, store)
	assert.equal(beaconFail.ok, false)
	if (beaconFail.ok) return
	assert.equal(beaconFail.reason, 'beacon_unavailable')

	assert.deepEqual(store.status(), before)
	assert.equal(store.commits, commits)
	assert.deepEqual(await store.resolve(11, 11), boundOf(1n, A), RECORDED_LIMITATION)

	const retry = await patrol(chain, beacon, store)
	assert.equal(retry.ok, true)
	if (!retry.ok) return
	assert.equal(retry.changes, 1)
	assert.deepEqual(await store.resolve(11, 11), boundOf(1n, C))
})

test('a patrol at a block other than the persisted cursor is refused, and so is a refresh', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	chain.mine([op.marketTransfer(1n, C)]) // 10: active, so NodeValidatorBeneficiaryUpdated is followed
	assert.equal((await follow(chain, beacon, store)).ok, true)
	const before = store.status()

	for (const atBlock of [9, 11]) {
		const r = await reconcileGuardians(depsFor(chain, beacon, store), { atBlock, scope: 'all' })
		assert.equal(r.ok, false)
		if (r.ok) return
		assert.equal(r.reason, 'reconcile_block_mismatch')
	}
	const rf = await refreshGuardian(depsFor(chain, beacon, store), 1n, 9)
	assert.equal(rf.ok, false)
	if (rf.ok) return
	assert.equal(rf.reason, 'reconcile_block_mismatch')
	assert.deepEqual(store.status(), before)
	assert.deepEqual(await store.resolve(11, 10), boundOf(1n, C))
})

test('refreshGuardian touches only the target id; the other changed id waits for the patrol', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	chain.mine([op.exitVdr(1n)]) // 10: guardian 1 is no longer active
	chain.mine([op.exitVdr(2n)]) // 11: guardian 2 is no longer active
	assert.equal((await follow(chain, beacon, store)).ok, true)
	chain.mine([op.marketTransfer(1n, C)]) // 12: non-active, so no event
	chain.mine([op.marketTransfer(2n, C)]) // 13: non-active, so no event
	assert.equal((await follow(chain, beacon, store)).ok, true) // no event in this window: both stay behind
	assert.equal(store.status().guardianCursor, 13)

	const before = store.status()
	const r = await refreshGuardian(depsFor(chain, beacon, store), 1n, 13)
	assert.deepEqual(r, { ok: true, checked: 1, withoutValidator: 0, changes: 1, unindexed: [], cursor: 13 })
	assert.deepEqual(store.status(), before) // a refresh never moves the cursor or its hash
	assert.deepEqual(beacon.calls.at(-1), [P1])
	assert.deepEqual(await store.resolve(11, 13), boundOf(1n, C))
	assert.deepEqual(await store.resolve(12, 13), boundOf(2n, A), RECORDED_LIMITATION) // gid 2 has not been refreshed yet

	const full = await patrol(chain, beacon, store)
	assert.equal(full.ok, true)
	if (!full.ok) return
	assert.equal(full.changes, 1)
	assert.deepEqual(await store.resolve(12, 13), boundOf(2n, C))
})

test('refreshGuardian commits only the target binding, leaves cursor and cursorHash identical, and the next follow continues from them', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	chain.mine([op.exitVdr(1n)]) // 10
	assert.equal((await follow(chain, beacon, store)).ok, true)
	chain.mine([op.marketTransfer(1n, C)]) // 11: non-active, so no event
	assert.equal((await follow(chain, beacon, store)).ok, true)
	assert.equal(store.status().guardianCursor, 11)

	const before = store.status()
	const r = await refreshGuardian(depsFor(chain, beacon, store), 1n, 11)
	assert.equal(r.ok, true)
	if (!r.ok) return
	assert.equal(r.changes, 1)
	assert.deepEqual(store.status(), before) // H, guardianCursor and cursorHash are identical after the commit
	assert.deepEqual(await store.resolve(11, 11), boundOf(1n, C))

	// The next follow starts at cursor + 1 against the same cursor hash. A moved cursor or a different hash fails here.
	chain.mine([op.transfer(A, B, [2n])]) // 12: event for P2
	const f = await follow(chain, beacon, store)
	assert.equal(f.ok, true)
	if (!f.ok) return
	assert.equal(f.cursor, 12)
	assert.deepEqual(await store.resolve(12, 12), boundOf(2n, B))
})

test('refreshGuardian twice in turn leaves cursor and cursorHash identical each time, and the patrol that follows finds nothing to change', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	chain.mine([op.exitVdr(1n)]) // 10
	assert.equal((await follow(chain, beacon, store)).ok, true)
	chain.mine([op.exitVdr(2n)]) // 11
	assert.equal((await follow(chain, beacon, store)).ok, true)
	chain.mine([op.marketTransfer(1n, C)]) // 12: non-active, so no event
	chain.mine([op.marketTransfer(2n, C)]) // 13: non-active, so no event
	assert.equal((await follow(chain, beacon, store)).ok, true)
	assert.equal(store.status().guardianCursor, 13)

	const before = store.status()
	const first = await refreshGuardian(depsFor(chain, beacon, store), 1n, 13)
	assert.equal(first.ok, true)
	assert.deepEqual(store.status(), before)
	assert.deepEqual(await store.resolve(11, 13), boundOf(1n, C))
	const second = await refreshGuardian(depsFor(chain, beacon, store), 2n, 13)
	assert.equal(second.ok, true)
	assert.deepEqual(store.status(), before)
	assert.deepEqual(await store.resolve(12, 13), boundOf(2n, C))
	const p = await patrol(chain, beacon, store)
	assert.equal(p.ok, true)
	if (!p.ok) return
	assert.equal(p.changes, 0)
	assert.deepEqual(store.status(), before)
})

test('recorded limitation: a silent change in a window that also has an event for another guardian id is seen only by the next patrol or refresh', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	chain.mine([op.exitVdr(1n)]) // 10
	assert.equal((await follow(chain, beacon, store)).ok, true)
	chain.mine([op.marketTransfer(1n, C)]) // 11: non-active, so no event
	chain.mine([op.exitVdr(2n)]) // 12: event for guardian 2 only, in the same window as the silent change
	const f = await follow(chain, beacon, store)
	assert.equal(f.ok, true)
	if (!f.ok) return
	assert.equal(f.cursor, 12)
	// The window end re-reads only the guardian ids that have events in the window. Guardian 1 is still behind here.
	assert.deepEqual(await store.resolve(11, 12), boundOf(1n, A), RECORDED_LIMITATION)
	const p = await patrol(chain, beacon, store)
	assert.equal(p.ok, true)
	if (!p.ok) return
	assert.equal(p.changes, 1)
	assert.deepEqual(await store.resolve(11, 12), boundOf(1n, C))
})

test('crash resume: follow and patrol commits that fail before or after persisting end in the state of an uninterrupted run', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const beacon = new FakeBeacon()
	const ref = new MemGuardianStore()
	const xs = new ArmedStore(new MemGuardianStore())
	assert.equal((await syncWorld(chain, ref, beacon)).ok, true)
	assert.equal((await syncWorld(chain, xs, beacon)).ok, true)

	chain.mine([op.exitVdr(1n)]) // 10: event for P1, guardian 1 is no longer active
	chain.mine([op.transfer(A, B, [2n])]) // 11: event for P2

	// Reference run, uninterrupted, up to block 11.
	assert.equal((await follow(chain, beacon, ref)).ok, true)

	// Crashing run. The first follow commit fails before it persists, so the cursor stays at 9.
	xs.crash = 'before'
	const f1 = await follow(chain, beacon, xs)
	assert.equal(f1.ok, false)
	if (f1.ok) return
	assert.equal(f1.reason, 'commit_failed')
	assert.equal(xs.status().guardianCursor, 9)
	assert.equal((await follow(chain, beacon, xs)).ok, true)
	assert.equal(xs.status().guardianCursor, 11)

	// 12: a non-active market change after the last event window. No event, so only the patrol can see it.
	chain.mine([op.marketTransfer(1n, C)])
	assert.equal((await follow(chain, beacon, ref)).ok, true)
	assert.equal((await follow(chain, beacon, xs)).ok, true)
	assert.equal(xs.status().guardianCursor, 12)
	assert.equal((await patrol(chain, beacon, ref)).ok, true)

	// The patrol commit fails after it persists. The retry finds nothing left to write.
	xs.crash = 'after'
	const p1 = await patrol(chain, beacon, xs)
	assert.equal(p1.ok, false)
	assert.equal(xs.status().guardianCursor, 12)
	assert.deepEqual(await xs.resolve(11, 12), boundOf(1n, C))
	const p2 = await patrol(chain, beacon, xs)
	assert.equal(p2.ok, true)
	if (!p2.ok) return
	assert.equal(p2.changes, 0)

	// Increments interleaved with patrols, on both runs.
	chain.mine([op.marketTransfer(1n, A)]) // 13: non-active, so no event
	chain.mine([op.transfer(B, A, [2n])]) // 14: event for P2, from B
	assert.equal((await follow(chain, beacon, ref)).ok, true)
	assert.equal((await patrol(chain, beacon, ref)).ok, true)
	xs.crash = 'before'
	const f2 = await follow(chain, beacon, xs)
	assert.equal(f2.ok, false)
	assert.equal(xs.status().guardianCursor, 12)
	assert.equal((await follow(chain, beacon, xs)).ok, true)
	assert.equal((await patrol(chain, beacon, xs)).ok, true)

	assert.equal(xs.status().guardianCursor, 14)
	assert.deepEqual(xs.status(), ref.status())
	for (const vi of [11, 12, 13, 14, 15]) {
		assert.deepEqual(await xs.resolve(vi, 14), await ref.resolve(vi, 14))
	}
	assert.deepEqual(await xs.resolve(11, 14), boundOf(1n, A))
	assert.deepEqual(await xs.resolve(12, 14), boundOf(2n, A))
	assert.deepEqual(await xs.resolve(13, 14), { kind: 'unknown', reason: 'zero_beneficiary' })
	assert.deepEqual(await xs.resolve(15, 14), { kind: 'unknown', reason: 'stale_reverse_mapping' })
})

/** FIXTURE-SYNTHETIC: writes a pubkey file in the test temp directory and returns its path and SHA256. */
function writePubkeyFile(doc: unknown): { file: string; sha: string } {
	const file = path.join(path.dirname(tmpFile()), 'pubkeys.json')
	const text = JSON.stringify(doc, null, 2)
	writeFileSync(file, text)
	return { file, sha: createHash('sha256').update(text).digest('hex') }
}

test('loadProjectPubkeys returns the list only for the exact SHA256, count, length and uniqueness', () => {
	const list = [pk(21), pk(22), pk(23)]
	const good = writePubkeyFile({ fixture: 'FIXTURE-SYNTHETIC', count: 3, pubkeys: list })
	assert.deepEqual(loadProjectPubkeys(good.file, good.sha, 3), list)
	assert.throws(() => loadProjectPubkeys(good.file, '0'.repeat(64), 3), /SHA256 mismatch/)
	assert.throws(() => loadProjectPubkeys(good.file, 'not-a-hash', 3), /not a SHA256/)
	assert.throws(() => loadProjectPubkeys(good.file, good.sha, 2), /count 3 is not 2/)
	const dup = writePubkeyFile({ count: 3, pubkeys: [pk(21), pk(21), pk(23)] })
	assert.throws(() => loadProjectPubkeys(dup.file, dup.sha, 3), /duplicate/)
	const short = writePubkeyFile({ count: 3, pubkeys: [pk(21), pk(22), '0x' + '23'.repeat(47)] })
	assert.throws(() => loadProjectPubkeys(short.file, short.sha, 3), /48-byte/)
	const none = writePubkeyFile({ count: 3, list: [] })
	assert.throws(() => loadProjectPubkeys(none.file, none.sha, 3), /pubkeys array is missing/)
	const wrongLen = writePubkeyFile({ count: 3, pubkeys: [pk(21), pk(22)] })
	assert.throws(() => loadProjectPubkeys(wrongLen.file, wrongLen.sha, 3), /pubkeys has 2 entries/)
})

// ---------------------------------------------------------------------------------------------------------------------
// Pruning, H pinning, probe and per-store serialization
// ---------------------------------------------------------------------------------------------------------------------

test('a state pruned midway through the snapshot abandons it: nothing is committed and resolve still says db_not_synced', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new ArmedStore(new MemGuardianStore())
	chain.pruneAfterCalls = 6 // the first reads succeed, then the state of H is gone
	const r = await syncWorld(chain, store)
	assert.equal(r.ok, false)
	if (r.ok) return
	assert.equal(r.reason, 'state_unavailable')
	assert.equal(store.commits, 0)
	const st = store.status()
	assert.equal(st.H, null)
	assert.equal(st.snapshotComplete, false)
	assert.equal(st.guardianCursor, -1)
	assert.deepEqual(await store.resolve(11, 9), { kind: 'unknown', reason: 'db_not_synced' })
	assert.deepEqual(await store.resolve(13, 9), { kind: 'unknown', reason: 'db_not_synced' })

	// Nothing from the abandoned run is reused: the same H succeeds on the same store once the state is served again.
	chain.pruneAfterCalls = null
	assert.equal((await syncWorld(chain, store)).ok, true)
	assert.deepEqual(await store.resolve(11, 9), boundOf(1n, A))
	assert.equal(store.status().snapshotComplete, true)
})

test('every snapshot read is pinned to H, even while the head advances during the reads', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	chain.callTags = []
	// The head advances once, during the first read: block 10 moves guardian 1 to C. A read pinned to H (9) never sees
	// it. A read of the latest block would store C for validator 11.
	let advanced = false
	chain.onCall = () => {
		if (advanced) return
		advanced = true
		chain.mine([op.marketTransfer(1n, C)])
	}
	const r = await syncWorld(chain, store)
	chain.onCall = null
	assert.equal(r.ok, true)
	assert.equal(chain.head, 10)
	assert.ok(chain.callTags.length > 0)
	// Every call names H, including the nextGuardianAllocId read, which uses the same tag as guardianAllocStartId.
	assert.deepEqual([...new Set(chain.callTags)], [9])
	assert.deepEqual(await store.resolve(11, 9), boundOf(1n, A))
})

test('probeBoundaryState reads the state of H once and writes nothing; a pruned state is state_unavailable', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new ArmedStore(new MemGuardianStore())
	const deps = depsFor(chain, new FakeBeacon(), store)
	chain.pruneAfterCalls = 0
	const bad = await probeBoundaryState(deps, chain.boundary(9))
	assert.equal(bad.ok, false)
	if (bad.ok) return
	assert.equal(bad.reason, 'state_unavailable')
	chain.pruneAfterCalls = null
	assert.deepEqual(await probeBoundaryState(deps, chain.boundary(9)), { ok: true })
	assert.equal(store.commits, 0)
	assert.equal(store.status().H, null)
})

test('a state pruned at a follow window fails the window and the cursor stays where it was', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	chain.mine([op.transfer(A, B, [2n])]) // 10: an event, so the window reads state
	chain.pruneAfterCalls = 0
	const r = await follow(chain, beacon, store)
	assert.equal(r.ok, false)
	if (r.ok) return
	assert.equal(r.reason, 'state_unavailable')
	assert.equal(store.status().guardianCursor, 9)
	chain.pruneAfterCalls = null
	assert.equal((await follow(chain, beacon, store)).ok, true)
	assert.equal(store.status().guardianCursor, 10)
})

test('two follows started together on one store apply the window once', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const beacon = new FakeBeacon()
	const store = new ArmedStore(new MemGuardianStore())
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	chain.mine([op.transfer(A, B, [2n])]) // 10
	const commits = store.commits
	const [x, y] = await Promise.all([follow(chain, beacon, store), follow(chain, beacon, store)])
	assert.equal(x.ok, true)
	assert.equal(y.ok, true)
	assert.deepEqual([x.windows, y.windows].sort(), [0, 1])
	assert.equal(store.commits - commits, 1)
	assert.equal(store.status().guardianCursor, 10)
})

test('a patrol queued behind a follow sees the moved cursor and refuses to run against the old block', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	chain.mine([op.marketTransfer(1n, C)]) // 10: active, so the follow carries the event
	const [f, p] = await Promise.all([
		follow(chain, beacon, store),
		reconcileGuardians(depsFor(chain, beacon, store), { atBlock: 9, scope: 'all' }),
	])
	assert.equal(f.ok, true)
	assert.equal(p.ok, false)
	if (p.ok) return
	assert.equal(p.reason, 'reconcile_block_mismatch')
	assert.equal(store.status().guardianCursor, 10)
})

// ---------------------------------------------------------------------------------------------------------------------
// Unindexed pubkeys queried by the patrol, the replaced-pubkey limitation, and the project list failure branches
// ---------------------------------------------------------------------------------------------------------------------

test('a project pubkey the Beacon indexes after the snapshot is reported unindexed until a patrol binds it as validUnbound', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	const first = await patrol(chain, beacon, store)
	assert.equal(first.ok, true)
	if (!first.ok) return
	assert.deepEqual(first.unindexed, [P9])
	assert.equal(first.changes, 0)
	beacon.index.set(P9, 16)
	const second = await patrol(chain, beacon, store)
	assert.equal(second.ok, true)
	if (!second.ok) return
	assert.deepEqual(second.unindexed, [])
	assert.equal(second.changes, 1)
	assert.deepEqual(await store.resolve(16, 9), { kind: 'validUnbound', reason: 'unregistered_gid0' })
})

test('a Beacon outage while a patrol queries an unindexed pubkey writes nothing, and the next patrol binds it once the Beacon answers', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new ArmedStore(new MemGuardianStore())
	const beacon = new FakeBeacon()
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	beacon.index.set(P9, 16) // the Beacon now knows P9, but the run below cannot reach it
	const commits = store.commits
	const down = new FakeBeacon()
	down.failAll = true
	const bad = await patrol(chain, down, store)
	assert.equal(bad.ok, false)
	if (bad.ok) return
	assert.equal(bad.reason, 'beacon_unavailable')
	assert.equal(store.commits, commits)
	assert.deepEqual(await store.resolve(16, 9), { kind: 'unknown', reason: 'validator_pubkey_unknown' })
	const ok = await patrol(chain, beacon, store)
	assert.equal(ok.ok, true)
	if (!ok.ok) return
	assert.equal(ok.changes, 1)
	assert.deepEqual(await store.resolve(16, 9), { kind: 'validUnbound', reason: 'unregistered_gid0' })
})

test('a project pubkey list that fails its check fails the snapshot, and a full patrol skips it and still commits the registered change', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new ArmedStore(new MemGuardianStore())
	const beacon = new FakeBeacon()
	const good = projectSource()
	const badHash: SyncDeps = { ...depsFor(chain, beacon, store), projectPubkeys: { ...good, sha256: '0'.repeat(64) } }
	const snap = await syncGuardianAtBoundary(badHash, chain.boundary(9))
	assert.equal(snap.ok, false)
	if (snap.ok) return
	assert.equal(snap.reason, 'malformed')
	assert.equal(store.commits, 0)
	assert.equal(store.status().H, null)

	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	// Guardian 1 changes silently (non-active), and the follow moves the cursor to 11, so the patrol has one registered change.
	chain.mine([op.exitVdr(1n)]) // 10
	assert.equal((await follow(chain, beacon, store)).ok, true)
	chain.mine([op.marketTransfer(1n, C)]) // 11: non-active, so no event
	assert.equal((await follow(chain, beacon, store)).ok, true)
	assert.equal(store.status().guardianCursor, 11)
	const commits = store.commits
	beacon.index.set(P9, 16) // P9 is in the good list only; the bad list must not bring it in
	const badCount: SyncDeps = { ...depsFor(chain, beacon, store), projectPubkeys: { ...good, count: 2 } }
	const p = await reconcileGuardians(badCount, { atBlock: 11, scope: 'all' })
	assert.equal(p.ok, true)
	if (!p.ok) return
	assert.ok(p.projectListError && p.projectListError.length > 0)
	assert.equal(p.changes, 1) // the registered-id part still runs and commits its one change
	assert.equal(store.commits, commits + 1)
	assert.deepEqual(await store.resolve(11, 11), boundOf(1n, C))
	// Nothing derived from the list is written: P9 stays unknown although the Beacon now indexes it.
	assert.deepEqual(await store.resolve(16, 11), { kind: 'unknown', reason: 'validator_pubkey_unknown' })
	assert.deepEqual(p.unindexed, [])
})

// ---------------------------------------------------------------------------------------------------------------------
// Recorded limitations, the snapshot commit failure, and the id span limit
// ---------------------------------------------------------------------------------------------------------------------

test('recorded limitation: a replaced pubkey the Beacon never indexes is queried by the window that replaces it, never again, and its index stays unknown', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	chain.mine([op.register(4n, P8)]) // 10: guardian 4 gets P8, which the Beacon does not index
	const f1 = await follow(chain, beacon, store)
	assert.equal(f1.ok, true)
	if (!f1.ok) return
	assert.deepEqual(f1.unindexed, [P8])
	chain.mine([op.exitVdr(4n)]) // 11: P8 exits
	chain.mine([op.register(4n, P10)]) // 12: P10 replaces it; neither is indexed
	const f2 = await follow(chain, beacon, store)
	assert.equal(f2.ok, true)
	if (!f2.ok) return
	assert.ok(f2.unindexed.includes(P8)) // the window that replaces P8 queries it once more, and that is the last time
	const p = await patrol(chain, beacon, store)
	assert.equal(p.ok, true)
	if (!p.ok) return
	// The patrol derives the current pubkey (P10) and the project list (P9). P8 is absent: it is no longer current.
	assert.deepEqual([...p.unindexed].sort(), [P9, P10].sort())
	beacon.index.set(P8, 16) // the Beacon indexes P8 later
	const later = await patrol(chain, beacon, store)
	assert.equal(later.ok, true)
	if (!later.ok) return
	assert.equal(later.changes, 0)
	assert.ok(!later.unindexed.includes(P8))
	// P8 was queried exactly twice (f1, f2) and never after: the index is never bound. Adding P8 to the project list is the fix.
	assert.equal(beacon.calls.flat().filter((x) => x === P8).length, 2)
	assert.deepEqual(await store.resolve(16, 11), { kind: 'unknown', reason: 'validator_pubkey_unknown' }, RECORDED_LIMITATION)
})

test('recorded limitation: a bound pubkey replaced after its exit resolves stale_reverse_mapping, so its final withdrawal is held, not paid', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	beacon.index.set(P8, 16)
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	chain.mine([op.register(4n, P8)]) // 10: guardian 4 gets P8, indexed as 16
	assert.equal((await follow(chain, beacon, store)).ok, true)
	assert.deepEqual(await store.resolve(16, 10), boundOf(4n, C))
	chain.mine([op.exitVdr(4n)]) // 11: P8 exits
	chain.mine([op.register(4n, P10)]) // 12: P10 replaces P8 while P8 is still bound
	assert.equal((await follow(chain, beacon, store)).ok, true)
	assert.deepEqual(await store.resolve(16, 12), { kind: 'unknown', reason: 'stale_reverse_mapping' }, RECORDED_LIMITATION)
})

test('recorded limitation: a replaced exited validator stays fail-closed, and adding its pubkey to the project list does not change that', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const store = new MemGuardianStore()
	const beacon = new FakeBeacon()
	beacon.index.set(P8, 16)
	assert.equal((await syncWorld(chain, store, beacon)).ok, true)
	chain.mine([op.register(4n, P8)]) // 10
	chain.mine([op.exitVdr(4n)]) // 11
	chain.mine([op.register(4n, P10)]) // 12
	assert.equal((await follow(chain, beacon, store)).ok, true)
	assert.deepEqual(await store.resolve(16, 12), { kind: 'unknown', reason: 'stale_reverse_mapping' }, RECORDED_LIMITATION)
	// Adding P8 to the project list makes the patrol read it again. The reverse mapping still points at guardian 4 while
	// its current pubkey is P10, so the binding is classified stale again, not bound. The list tracks it; it does not
	// restore a beneficiary.
	const listed = writePubkeyFile({ fixture: 'FIXTURE-SYNTHETIC', count: 4, pubkeys: [...EXTRA, P8] })
	const deps: SyncDeps = {
		...depsFor(chain, beacon, store),
		projectPubkeys: { file: listed.file, sha256: listed.sha, count: 4 },
	}
	const p = await reconcileGuardians(deps, { atBlock: 12, scope: 'all' })
	assert.equal(p.ok, true)
	if (!p.ok) return
	assert.equal(p.projectListError, undefined)
	assert.deepEqual(await store.resolve(16, 12), { kind: 'unknown', reason: 'stale_reverse_mapping' }, RECORDED_LIMITATION)
})

test('a snapshot commit that fails is unknown, not success: after a reopen the store status decides, and the retry succeeds', async () => {
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const beacon = new FakeBeacon()

	// The commit fails before it persists. The reopened file holds no snapshot, so the retry is a full snapshot.
	const beforeFile = tmpFile()
	const beforeStore = new ArmedStore(FileGuardianStore.open(beforeFile))
	beforeStore.crash = 'before'
	const fail1 = await syncWorld(chain, beforeStore, beacon)
	assert.equal(fail1.ok, false)
	if (fail1.ok) return
	assert.equal(fail1.reason, 'commit_failed')
	const reopenedBefore = FileGuardianStore.open(beforeFile)
	assert.equal(reopenedBefore.status().H, null)
	assert.equal(reopenedBefore.status().snapshotComplete, false)
	const retry1 = await syncWorld(chain, reopenedBefore, beacon)
	assert.equal(retry1.ok, true)
	if (!retry1.ok) return
	assert.equal(retry1.skipped, false)
	assert.deepEqual(await reopenedBefore.resolve(11, 9), boundOf(1n, A))

	// The commit fails after it persists. The caller saw a failure, but the file holds the snapshot. Reading the status
	// before deciding shows it, and the retry at the same H is skipped rather than written twice.
	const afterFile = tmpFile()
	const afterStore = new ArmedStore(FileGuardianStore.open(afterFile))
	afterStore.crash = 'after'
	const fail2 = await syncWorld(chain, afterStore, beacon)
	assert.equal(fail2.ok, false)
	if (fail2.ok) return
	assert.equal(fail2.reason, 'commit_failed')
	const reopenedAfter = FileGuardianStore.open(afterFile)
	assert.equal(reopenedAfter.status().snapshotComplete, true)
	assert.equal(reopenedAfter.status().H?.blockNumber, 9)
	const retry2 = await syncWorld(chain, reopenedAfter, beacon)
	assert.equal(retry2.ok, true)
	if (!retry2.ok) return
	assert.equal(retry2.skipped, true)
	assert.deepEqual(await reopenedAfter.resolve(11, 9), boundOf(1n, A))
})

test('an id range above MAX_GID_SPAN fails with gid_span_too_large before any read of the ids, and nothing is written', async () => {
	const chain = new FakeChain(VDR)
	const H = chain.mine([op.allocate(1_000_001n, A)]) // nextId 1_000_002 from start 1: a span of 1_000_001
	const store = new ArmedStore(new MemGuardianStore())
	const r = await syncGuardianAtBoundary(depsFor(chain, new FakeBeacon(), store), chain.boundary(H))
	assert.equal(r.ok, false)
	if (r.ok) return
	assert.equal(r.reason, 'gid_span_too_large')
	assert.equal(store.commits, 0)
	assert.equal(store.status().H, null)
	assert.equal(chain.callTags.length, 2) // only guardianAllocStartId and nextGuardianAllocId were read, no id
})
