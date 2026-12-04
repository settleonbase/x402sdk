import { chmodSync, existsSync } from 'node:fs'
import {
	GUARDIAN_PROJECT_PUBKEYS_SHA256,
	activeGuardianLibraryFile,
	ensureGuardianLibrary,
	guardianLibraryStep,
	guardianLibraryStepWithKeysForTest,
	refreshGuardianForPayee,
	resetGuardianLibraryDriverForTest,
	type GuardianLibraryConfig,
} from './clGuardianDriver'
import { getGuardianStoreInstance, reopenGuardianStoreInstance } from './guardianDb'

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { defaultProjectPubkeysFile, ethersFinalizedTip } from './clGuardianDriver'
import { Interface, keccak256, toUtf8Bytes } from 'ethers'
import { FileGuardianStore, MemGuardianStore, ZERO_ADDRESS, type BoundaryH, type GuardianCommit, type GuardianStore } from './guardianDb'
import { GUARDIAN_EVENT_SIGNATURES, type GuardianLog } from './guardianEvents'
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
} from './guardianSync'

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
	/**
	 * A guardian that is no longer active, with no event. The contract emits a beneficiary event only for an active validator
	 * (ValidatorDepositRedeemTransferLib.sol:145-147, QA D3), so a silent beneficiary change is modelled on a non-active guardian.
	 */
	deactivateSilently:
		(gid: bigint): Op =>
		(m) => {
			m.node.get(gid)!.active = false
			return []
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
	/** transferOneGuardianIdForMarket: changes the beneficiary and emits no guardian-level event (see EVENT-CATALOG.md). */
	marketTransfer:
		(gid: bigint, to: string): Op =>
		(m) => {
			m.benef.set(gid, to.toLowerCase())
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

function writePubkeyFile(doc: unknown): { file: string; sha: string } {
	const file = path.join(path.dirname(tmpFile()), 'pubkeys.json')
	const text = JSON.stringify(doc, null, 2)
	writeFileSync(file, text)
	return { file, sha: createHash('sha256').update(text).digest('hex') }
}


// ---------------------------------------------------------------------------------------------------------------------
// CL-1204D driver cases: the real sync module over the in-process chain. Pinned keys are covered at the end.
// ---------------------------------------------------------------------------------------------------------------------

const noLog = (): void => undefined

function cfgFor(chain: FakeChain, beacon: BeaconIndexSource, overrides: Partial<GuardianLibraryConfig> = {}): GuardianLibraryConfig {
	return {
		rpc: chain,
		beacon,
		vdr: VDR,
		projectPubkeysFile: null,
		readTip: async () => chain.head,
		confirmationDepth: 0,
		followWindow: 3,
		reconcileEveryWindows: 1000,
		...overrides,
	}
}

test('cold start at the confirmed boundary, then a follow after new blocks; the boundary is the confirmed head', async () => {
	resetGuardianLibraryDriverForTest()
	const chain = new FakeChain(VDR)
	const head = buildWorld(chain)
	const file = tmpFile()
	const log: string[] = []
	const cfg = cfgFor(chain, new FakeBeacon())
	const first = await guardianLibraryStepWithKeysForTest(cfg, file, projectSource(), (l) => log.push(l))
	assert.equal(first.ready, true, JSON.stringify(first))
	assert.equal(activeGuardianLibraryFile(), file)
	const st = getGuardianStoreInstance(file).status()
	assert.equal(st.H?.blockNumber, head, 'H is the confirmed head at depth 0')
	assert.equal(st.guardianCursor, head)
	chain.mine([op.allocate(5n, A)])
	chain.mine([op.allocate(6n, B)])
	const second = await guardianLibraryStepWithKeysForTest(cfg, file, projectSource(), (l) => log.push(l))
	assert.equal(second.ready, true)
	assert.equal(second.followed, 1, 'two new blocks fit in one window of three')
	assert.equal(getGuardianStoreInstance(file).status().guardianCursor, head + 2)
	assert.ok(!log.some((l) => l.includes('not ready') || l.includes('stopped')), 'a healthy pass logs no failure')
})

test('after a restart the library resumes from its persisted cursor and takes no new snapshot', async () => {
	resetGuardianLibraryDriverForTest()
	const chain = new FakeChain(VDR)
	const head = buildWorld(chain)
	const file = tmpFile()
	assert.equal((await guardianLibraryStepWithKeysForTest(cfgFor(chain, new FakeBeacon()), file, projectSource(), noLog)).ready, true)
	resetGuardianLibraryDriverForTest()
	reopenGuardianStoreInstance(file) // a new process reads the file from disk
	chain.mine([op.allocate(5n, A)])
	// A cold start reads the tip to choose H before it probes. A resumed step reads the tip once, for its follow tick.
	let tipReads = 0
	const cfg = cfgFor(chain, new FakeBeacon(), {
		readTip: async () => {
			tipReads += 1
			return chain.head
		},
	})
	const r = await guardianLibraryStepWithKeysForTest(cfg, file, projectSource(), noLog)
	assert.equal(r.ready, true, JSON.stringify(r))
	assert.equal(r.followed, 1, 'the new block is followed from the persisted cursor')
	assert.equal(tipReads, 1, 'no boundary selection: the resumed step reads the tip for its follow tick only')
	assert.equal(getGuardianStoreInstance(file).status().H?.blockNumber, head, 'the persisted H is kept')
})

test('a boundary the node no longer serves rebuilds on a new H in a new file; the old file is not altered', async () => {
	resetGuardianLibraryDriverForTest()
	const chain = new FakeChain(VDR)
	const head = buildWorld(chain)
	const file = tmpFile()
	const rpc: GuardianRpc = {
		getBlockHash: (n) => chain.getBlockHash(n),
		getLogs: (f) => chain.getLogs(f),
		callAt: (tag, to, data) => {
			if (Number(tag) === head) throw new Error('missing trie node (fixture: state of this block is pruned)')
			return chain.callAt(tag, to, data)
		},
	}
	let tips = 0
	const cfg = cfgFor(chain, new FakeBeacon(), {
		rpc,
		readTip: async () => {
			tips += 1
			if (tips === 2) chain.mine([]) // the rebuild reads a newer head
			return chain.head
		},
	})
	const log: string[] = []
	const r = await guardianLibraryStepWithKeysForTest(cfg, file, projectSource(), (l) => log.push(l))
	const newFile = `${file}.H${head + 1}.jsonl`
	assert.equal(r.ready, true, JSON.stringify(r))
	assert.equal(activeGuardianLibraryFile(), newFile)
	assert.ok(log.some((l) => l.includes('ALERT guardian_library_rebuild reason=state_unavailable')), 'the rebuild is an ALERT')
	assert.equal(getGuardianStoreInstance(newFile).status().H?.blockNumber, head + 1)
	assert.equal(existsSync(file) ? getGuardianStoreInstance(file).status().H : null, null, 'the old file has no H and was not written')
})

test('a commit that fails leaves the outcome unknown: not ready, nothing written, and the next step cold-starts from disk', async () => {
	resetGuardianLibraryDriverForTest()
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const dir = mkdtempSync(path.join(process.env.VDR_TEST_TMP || tmpdir(), 'guardian-driver-'))
	const file = path.join(dir, 'guardian.jsonl')
	chmodSync(dir, 0o500) // the library file cannot be created, so the snapshot commit fails
	try {
		const r = await guardianLibraryStepWithKeysForTest(cfgFor(chain, new FakeBeacon()), file, projectSource(), noLog)
		assert.equal(r.ready, false)
		assert.equal(r.reason, 'commit_failed')
		assert.equal(activeGuardianLibraryFile(), null)
	} finally {
		chmodSync(dir, 0o700)
	}
	assert.equal(getGuardianStoreInstance(file).status().H, null, 'the failed snapshot wrote nothing')
	const again = await guardianLibraryStepWithKeysForTest(cfgFor(chain, new FakeBeacon()), file, projectSource(), noLog)
	assert.equal(again.ready, true, 'the next step cold-starts from disk')
})

test('a patrol runs on its cadence, not on every step', async () => {
	resetGuardianLibraryDriverForTest()
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const file = tmpFile()
	const cfg = cfgFor(chain, new FakeBeacon(), { followWindow: 1, reconcileEveryWindows: 2 })
	const log: string[] = []
	assert.equal((await guardianLibraryStepWithKeysForTest(cfg, file, projectSource(), noLog)).ready, true)
	chain.mine([op.allocate(5n, A)])
	const one = await guardianLibraryStepWithKeysForTest(cfg, file, projectSource(), (l) => log.push(l))
	assert.equal(one.followed, 1)
	assert.equal(one.reconciled, false, 'one window is below the cadence of two')
	chain.mine([op.allocate(6n, B)])
	const two = await guardianLibraryStepWithKeysForTest(cfg, file, projectSource(), (l) => log.push(l))
	assert.equal(two.reconciled, true, 'the second window runs the patrol')
	assert.ok(log.some((l) => l.includes('guardian patrol checked=')), 'the patrol result is logged')
})

test('a beneficiary changed without an event is seen by the targeted refresh; a failed refresh writes nothing', async () => {
	resetGuardianLibraryDriverForTest()
	const chain = new FakeChain(VDR)
	buildWorld(chain) // guardian 1 is allocated to A and registered to P1
	const beacon = new FakeBeacon()
	const file = tmpFile()
	const cfg = cfgFor(chain, beacon)
	assert.equal((await guardianLibraryStepWithKeysForTest(cfg, file, projectSource(), noLog)).ready, true)
	chain.mine([op.deactivateSilently(1n), op.marketTransfer(1n, B)]) // block 10: guardian 1 is inactive, its beneficiary changes, no event
	assert.equal((await guardianLibraryStepWithKeysForTest(cfg, file, projectSource(), noLog)).ready, true)
	const store = getGuardianStoreInstance(file)
	const vi = beacon.index.get(P1)!
	assert.equal(store.status().guardianCursor, 10)
	assert.deepEqual(await store.resolve(vi, 10), { kind: 'bound', guardianId: 1n, beneficiary: A.toLowerCase() }, 'the store still has A')
	chain.failCallAt = new Set([10])
	const bad = await refreshGuardianForPayee(1n)
	assert.equal(bad.ok, false, 'a refresh read failure is not a success')
	assert.deepEqual(await store.resolve(vi, 10), { kind: 'bound', guardianId: 1n, beneficiary: A.toLowerCase() }, 'a failed refresh writes nothing')
	chain.failCallAt = new Set()
	const good = await refreshGuardianForPayee(1n)
	assert.equal(good.ok, true)
	assert.deepEqual(await store.resolve(vi, 10), { kind: 'bound', guardianId: 1n, beneficiary: B.toLowerCase() }, 'the refresh reads B')
	assert.equal(store.status().guardianCursor, 10, 'a refresh never moves the cursor')
})

test('the pinned project list fails closed: unset, or not matching the pinned SHA256, is not ready and nothing is written', async () => {
	resetGuardianLibraryDriverForTest()
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const file = tmpFile()
	assert.equal(GUARDIAN_PROJECT_PUBKEYS_SHA256, '5aee231a3d9337cb6b65d6d4d0b39293fcdc475c89737d5ea147bace4cb2584d')
	const unset = await guardianLibraryStep(cfgFor(chain, new FakeBeacon()), file, noLog)
	assert.equal(unset.ready, false)
	assert.equal(unset.reason, 'project_pubkeys_not_configured')
	const fixture = projectSource().file // a list that does not hash to the pinned value
	const wrong = await guardianLibraryStep(cfgFor(chain, new FakeBeacon(), { projectPubkeysFile: fixture }), file, noLog)
	assert.equal(wrong.ready, false)
	assert.equal(wrong.reason, 'project_pubkeys_invalid')
	assert.equal(activeGuardianLibraryFile(), null)
	const direct = await ensureGuardianLibrary(cfgFor(chain, new FakeBeacon(), { projectPubkeysFile: fixture }), file, noLog)
	assert.equal(direct.ok, false)
	assert.equal(getGuardianStoreInstance(file).status().H, null, 'nothing was written')
})

test('ethersFinalizedTip reads the finalized block and fails closed when it is missing', async () => {
	type Provider = Parameters<typeof ethersFinalizedTip>[0]
	const none = { getBlock: async () => null } as unknown as Provider
	await assert.rejects(ethersFinalizedTip(none)(), /finalized block unavailable/)
	const some = { getBlock: async (tag: string) => (tag === 'finalized' ? { number: 42 } : null) } as unknown as Provider
	assert.equal(await ethersFinalizedTip(some)(), 42)
})

test('the project list path defaults to the packaged file; the environment may select another path, the pinned check still applies', () => {
	const saved = process.env.CONET_CL_PROJECT_PUBKEYS_FILE
	try {
		delete process.env.CONET_CL_PROJECT_PUBKEYS_FILE
		assert.match(defaultProjectPubkeysFile(), /deployments[\/]conet-lab-mining-pool-pubkeys\.json$/)
		process.env.CONET_CL_PROJECT_PUBKEYS_FILE = '/fixture/elsewhere.json'
		assert.equal(defaultProjectPubkeysFile(), '/fixture/elsewhere.json')
	} finally {
		if (saved === undefined) delete process.env.CONET_CL_PROJECT_PUBKEYS_FILE
		else process.env.CONET_CL_PROJECT_PUBKEYS_FILE = saved
	}
})

// BC-1: a project list that cannot be read at patrol time is not reconciled. The driver raises a fixed ALERT, keeps the
// window counter, and the next patrol retries. The sync layer writes nothing derived from the list (guardianSync.test.ts).
test('BC-1 an unreadable project list at patrol time: a fixed ALERT, the window counter is kept, and the next patrol retries', async () => {
	resetGuardianLibraryDriverForTest()
	const chain = new FakeChain(VDR)
	buildWorld(chain)
	const file = tmpFile()
	const listed = writePubkeyFile({ fixture: 'FIXTURE-SYNTHETIC', count: EXTRA.length, pubkeys: EXTRA })
	const pk: ProjectPubkeySource = { file: listed.file, sha256: listed.sha, count: EXTRA.length }
	const cfg = cfgFor(chain, new FakeBeacon(), { followWindow: 1, reconcileEveryWindows: 2 })
	const log: string[] = []
	const alerts = (): number => log.filter((l) => l.includes('ALERT guardian_project_list_unreadable reason=project_list_error')).length
	assert.equal((await guardianLibraryStepWithKeysForTest(cfg, file, pk, noLog)).ready, true)
	chain.mine([op.allocate(5n, A)])
	await guardianLibraryStepWithKeysForTest(cfg, file, pk, (l) => log.push(l)) // window 1: below the cadence of two
	assert.equal(alerts(), 0, 'no patrol runs below the cadence')
	writeFileSync(listed.file, '{"tampered":true}') // the list no longer matches its pinned SHA256 when the patrol reads it
	chain.mine([op.allocate(6n, B)])
	const two = await guardianLibraryStepWithKeysForTest(cfg, file, pk, (l) => log.push(l)) // window 2: the patrol runs and cannot read the list
	assert.equal(two.reconciled, true, 'the registered guardians are reconciled')
	assert.equal(alerts(), 1, 'one fixed ALERT for the unreadable list')
	chain.mine([op.allocate(7n, C)])
	await guardianLibraryStepWithKeysForTest(cfg, file, pk, (l) => log.push(l)) // window 3: the counter was kept, so the patrol retries
	assert.equal(alerts(), 2, 'the next patrol retries the unreadable list')
	assert.ok(log.every((l) => !l.includes(listed.file)), 'the ALERT carries no path')
})
