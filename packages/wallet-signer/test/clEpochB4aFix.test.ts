/**
 * r2.7 B4a-fix: the readiness epoch is a random id drawn once per service start. It is not derived from cluster membership.
 * Fixtures are synthetic. The service is constructed but never unlocked; no RPC, no signing, no transaction.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadConfig } from '../src/config'
import { SignerService } from '../src/service'

const CONTRACT = '0x' + '40'.repeat(20)
const [A, B, C] = ['0x' + '41'.repeat(20), '0x' + '42'.repeat(20), '0x' + '43'.repeat(20)] as const

type ClusterLike = { addWallet(address: string): boolean; status(): { membershipVersion: number } }

function freshService(): { svc: SignerService; cleanup(): void } {
	const dir = mkdtempSync(join(tmpdir(), 'cl-epoch-b4afix-'))
	writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, clients: {} }))
	writeFileSync(join(dir, 'compromised.json'), JSON.stringify({ addresses: [] }))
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
	}))
	return { svc: new SignerService(loadConfig(join(dir, 'config.json'))), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

function clusterOf(svc: SignerService): ClusterLike {
	// start() attaches the cluster with `this.clCluster ??= this.createClCluster(pool)`. Here the same private factory is called with a pool
	// stub that carries only the contract address, and the result is attached to the same field, so the service reads the live membership.
	const internals = svc as unknown as { createClCluster(pool: unknown): ClusterLike; clCluster?: ClusterLike }
	internals.clCluster ??= internals.createClCluster({ config: { contract: CONTRACT } })
	return internals.clCluster
}

test('B4a-fix: each service start draws its own 128-bit hex readiness epoch', () => {
	const first = freshService()
	const second = freshService()
	try {
		assert.match(first.svc.readinessEpoch, /^[0-9a-f]{32}$/, 'the epoch is 128 bits of lowercase hex')
		assert.match(second.svc.readinessEpoch, /^[0-9a-f]{32}$/)
		assert.notEqual(first.svc.readinessEpoch, second.svc.readinessEpoch, 'two starts never share an epoch')
	} finally {
		first.cleanup()
		second.cleanup()
	}
})

test('B4a-fix: membership additions on the same instance leave the epoch unchanged and move membershipVersion', () => {
	const f = freshService()
	try {
		const epoch = f.svc.readinessEpoch
		const cluster = clusterOf(f.svc)
		assert.equal(cluster.status().membershipVersion, 0)
		assert.equal(cluster.addWallet(A), true)
		assert.equal(cluster.addWallet(B), true)
		assert.equal(cluster.addWallet(C), true)
		assert.equal(cluster.status().membershipVersion, 3, 'membershipVersion counts the three additions')
		assert.equal(f.svc.readinessEpoch, epoch, 'membership changes never change the readiness epoch')
		assert.equal(cluster.addWallet(A), false, 'a duplicate add is not a membership change')
		assert.equal(cluster.status().membershipVersion, 3)
		assert.equal(f.svc.readinessEpoch, epoch)
	} finally {
		f.cleanup()
	}
})
