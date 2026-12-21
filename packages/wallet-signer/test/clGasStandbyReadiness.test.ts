/**
 * Protocol 50: the readiness answer states the cluster gas standby as `cluster.gasStandby` = { active, since }, with since in Unix milliseconds.
 * The daemon reads the field by its rule (clLaneReadiness.ts, parseGasStandby): active is a boolean; an active standby carries a non-negative
 * safe integer since; an idle one carries null.
 * Fixtures are synthetic. The service is constructed but never unlocked; no RPC, no signing, no transaction. The gate is put into standby
 * through its own public judgement, and every assertion reads the readiness entry `clReadinessStatus()`.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { initializeClAdmission } from '../src/clAdmission'
import type { GuardedClIngress } from '../src/clPaymentIngress'
import type { ClGasStandbyGate } from '../src/clGasStandby'
import { loadConfig } from '../src/config'
import { SignerService } from '../src/service'
import { WalletCluster } from '../src/walletCluster'

const CONTRACT = '0xc71e246DD78B37C2fABc905D340932F28F503433'
const WALLET = '0x' + '41'.repeat(20)
const CAP = 30_000_000n
const HIGH = 50_000_000n
const T0 = 1_800_000_000_000
const REQUEST = 'claim|gas-key-1|'
const CLIENT = 'vdr-payout'
const ARRAY = 'beamio_vdr_payout'

type ClusterLike = { addWallet(address: string): boolean; status(): Record<string, unknown> }
type Readiness = { cluster: Record<string, unknown> }

function freshService(): { svc: SignerService; cleanup(): void } {
	const dir = mkdtempSync(join(tmpdir(), 'cl-gas-standby-readiness-'))
	writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, clients: {} }))
	writeFileSync(join(dir, 'compromised.json'), JSON.stringify({ addresses: [] }))
	// The CL pool route is what gives the service its cluster and readiness answer. The loader requires the complete route (STOP switch,
	// durable admission and the stop observation) with the CL contract. Top-up stays off and nothing is read from the chain or the files.
	const ledgerId = 'ef'.repeat(16)
	const ledgerInstanceId = initializeClAdmission(dir, { ledgerId })
	writeFileSync(join(dir, 'config.json'), JSON.stringify({
		dataDir: dir,
		logDir: dir,
		adminSocket: join(dir, 'admin.sock'),
		adminSocketMode: 0o600,
		policyFile: join(dir, 'policy.json'),
		compromisedFile: join(dir, 'compromised.json'),
		chains: { '224422': { rpcUrls: ['http://127.0.0.1:1'] } },
		gasKeeper: { enabled: false, intervalMs: 60000, chains: {} },
		pmOneShot: { enabled: false },
		clScopeStop: true,
		clAdmission: { ledgerId, ledgerInstanceId },
		clSignerPool: {
			clusterTopUp: false, client: CLIENT, keyArray: ARRAY, contract: CONTRACT, minWallets: 2, maxWallets: 2, growAtPending: 2,
			minGasBalanceWei: '1', maxGrantGasPriceWei: '20000000',
		},
		claimStopObservation: {
			client: CLIENT, array: ARRAY, chainId: 224422, projectionFile: join(dir, 'stop.json'), writerLeaseFile: join(dir, 'lease'),
			challengeSocket: join(dir, 'challenge.sock'), expectedUid: process.getuid!(), expectedGid: process.getgid!(),
		},
	}))
	const ingress = { isListening: () => true } as unknown as GuardedClIngress
	return { svc: new SignerService(loadConfig(join(dir, 'config.json')), undefined, ingress), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

function clusterOf(svc: SignerService): ClusterLike {
	// start() attaches the cluster with `this.clCluster ??= this.createClCluster(pool)`. Here the same private factory is called with a pool
	// stub that carries only the contract address, and the result is attached to the same field, so the readiness entry reads the live cluster.
	const internals = svc as unknown as { createClCluster(pool: unknown): ClusterLike; clCluster?: ClusterLike }
	internals.clCluster ??= internals.createClCluster({ config: { contract: CONTRACT } })
	return internals.clCluster
}

function gateOf(cluster: ClusterLike): ClGasStandbyGate {
	// The gate the cluster was built with. Only its public methods are called.
	const gate = (cluster as unknown as { deps: { gasStandby?: ClGasStandbyGate } }).deps.gasStandby
	assert.ok(gate, 'the CL cluster is built with its gas gate')
	return gate
}

// Enters standby through the gate's own judgement: a queued first hand whose market price is over its cap.
function enterStandby(gate: ClGasStandbyGate, now: number): void {
	assert.equal(gate.admit({ requestId: REQUEST, lane: 'cl_queue', capWei: CAP }).accepted, true)
	const decision = gate.decideLease({ now, requestId: REQUEST, lane: 'cl_queue', source: 'cl_normal', capWei: CAP, marketPriceWei: HIGH })
	assert.equal(decision.action, 'hold')
	assert.equal(gate.snapshot().active, true)
}

function answer(svc: SignerService): Readiness {
	return svc.clReadinessStatus() as Readiness
}

// The daemon's rule (clLaneReadiness.ts, parseGasStandby), restated here so the answer is checked against the consumer's contract.
function daemonAccepts(standby: unknown): boolean {
	if (typeof standby !== 'object' || standby === null || Array.isArray(standby)) return false
	const { active, since } = standby as { active?: unknown; since?: unknown }
	if (typeof active !== 'boolean') return false
	if (active) return Number.isSafeInteger(since) && (since as number) >= 0
	return since === null
}

// The six existing cluster fields, sorted by key. The new gasStandby field is left out on purpose.
function sixOf(cluster: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.keys(cluster).filter((key) => key !== 'gasStandby').sort().map((key) => [key, cluster[key]]))
}

test('[协议50] 门待机时，就绪回执 cluster.gasStandby 为 {active:true, since:进入时间（Unix 毫秒）}，且与门快照一致', () => {
	const f = freshService()
	try {
		const cluster = clusterOf(f.svc)
		const gate = gateOf(cluster)
		enterStandby(gate, T0)
		const standby = answer(f.svc).cluster
		assert.deepEqual(standby.gasStandby, { active: true, since: T0 }, 'the answer states the standby and the instant it began')
		assert.deepEqual(standby.gasStandby, gate.snapshot(), 'the answer is the gate snapshot')
		assert.deepEqual(Object.keys(standby).sort(), ['completing', 'gasStandby', 'idle', 'members', 'membershipVersion', 'parked', 'queued'])
	} finally {
		f.cleanup()
	}
})

test('[协议50] 门空闲时，就绪回执 cluster.gasStandby 为 {active:false, since:null}', () => {
	const f = freshService()
	try {
		const gate = gateOf(clusterOf(f.svc))
		assert.equal(gate.snapshot().active, false)
		assert.deepEqual(answer(f.svc).cluster.gasStandby, { active: false, since: null })
	} finally {
		f.cleanup()
	}
})

test('[协议50] 无门配置时，就绪回执 cluster 不含 gasStandby：集群未启动，以及构造时未挂门的集群', () => {
	const f = freshService()
	try {
		assert.equal(Object.hasOwn(answer(f.svc).cluster, 'gasStandby'), false, 'no cluster yet: the default cluster object carries no gas standby')
		const bare = new WalletCluster({
			completion: async () => undefined,
			parkMs: 0,
			priceBackoffMs: 0,
			random: () => 0,
			now: () => T0,
			schedule: () => ({ cancel: () => undefined }),
		} as unknown as ConstructorParameters<typeof WalletCluster>[0])
		assert.equal(Object.hasOwn(bare.status(), 'gasStandby'), false, 'a cluster built without a gate carries no gas standby')
	} finally {
		f.cleanup()
	}
})

test('[协议50] gas 待机只增加 gasStandby 一键：cluster 其余 6 个字段在待机前后逐键相同', () => {
	const f = freshService()
	try {
		const cluster = clusterOf(f.svc)
		assert.equal(cluster.addWallet(WALLET), true)
		const gate = gateOf(cluster)
		const expected = { queued: 0, idle: 1, members: 1, parked: 0, completing: 0, membershipVersion: 1 }
		assert.deepEqual(sixOf(answer(f.svc).cluster), expected, 'the six fields before standby')
		enterStandby(gate, T0)
		assert.deepEqual(sixOf(answer(f.svc).cluster), expected, 'the six fields are unchanged while standing by')
	} finally {
		f.cleanup()
	}
})

test('[协议50] 形状契约：守护进程的判定规则接受待机与空闲两种回执，且只含 active、since 两个字段', () => {
	const f = freshService()
	try {
		const gate = gateOf(clusterOf(f.svc))
		const idle = answer(f.svc).cluster.gasStandby
		assert.equal(daemonAccepts(idle), true, 'idle: active false and since null')
		assert.deepEqual(Object.keys(idle as object).sort(), ['active', 'since'], 'exactly the two fields when idle')
		enterStandby(gate, T0)
		const standby = answer(f.svc).cluster.gasStandby
		assert.equal(daemonAccepts(standby), true, 'standby: active true and a non-negative safe integer since')
		assert.deepEqual(Object.keys(standby as object).sort(), ['active', 'since'], 'exactly the two fields when standing by')
	} finally {
		f.cleanup()
	}
})
