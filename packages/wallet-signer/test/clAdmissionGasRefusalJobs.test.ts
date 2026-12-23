import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { AbiCoder, Interface, keccak256, toUtf8Bytes } from 'ethers'
import { ClAdmission, clJobFingerprint, initializeClAdmission } from '../src/clAdmission'

// Gas-limit recovery jobs read path (S6 gas refusals, base 4d991313): memoized pure parts, fresh mutable reads.
const iface = new Interface(['function settleNodeRewards(uint256[] guardianIds,uint256[] amounts,bytes32[] eventKeys)'])
const contract = '0x' + '12'.repeat(20)
const wallet = '0x' + '13'.repeat(20)
const cnet = 10n ** 18n
const ledgerConfig = { ledgerId: 'd'.repeat(32) }

type Call = Parameters<typeof clJobFingerprint>[0]

function setup(t: { after(fn: () => void): void }): { dir: string; file: string; instanceId: string } {
	const dir = mkdtempSync(join(tmpdir(), 'cl-gas-refusal-jobs-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const instanceId = initializeClAdmission(dir, ledgerConfig)
	return { dir, file: join(dir, 'cl-admission.sqlite'), instanceId }
}
function open(dir: string, instanceId: string): ClAdmission {
	return new ClAdmission(dir, { ...ledgerConfig, ledgerInstanceId: instanceId })
}
function childKeyOf(paymentKey: string, indexes: readonly number[]): string {
	return `vdr-settle:${keccak256(toUtf8Bytes(JSON.stringify(['cl-job-v1', paymentKey, indexes])))}`
}
function parentRequest(client: string, blockNumber: number, count: number) {
	const sources = Array.from({ length: count }, (_, i) => ({ blockNumber, withdrawalIndex: i + 1 }))
	const events = sources.map(({ blockNumber: block, withdrawalIndex }) =>
		keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [block, withdrawalIndex])))
	const data = iface.encodeFunctionData('settleNodeRewards', [sources.map(() => 5n), sources.map(() => cnet), events])
	const call: Call = { array: 'cl', to: contract, data, sources: sources.map((row) => ({ ...row, beneficiary: wallet })) }
	return { call, events, paymentKey: `vdr-settle:${keccak256(data)}` }
}
// One parent with a held child for each index group, each child carrying its durable refusal marker.
function insertParent(db: DatabaseSync, client: string, blockNumber: number, count: number, groups: number[][]) {
	const r = parentRequest(client, blockNumber, count)
	const fingerprint = clJobFingerprint(r.call)
	db.prepare('INSERT INTO requests (client,payment_key,fingerprint,state,wallet,nonce,hash) VALUES (?,?,?,?,?,?,?)')
		.run(client, r.paymentKey, fingerprint, 'queued', null, null, null)
	db.prepare('INSERT INTO jobs (client,payment_key,payload) VALUES (?,?,?)').run(client, r.paymentKey, JSON.stringify(r.call))
	for (const eventKey of r.events) {
		db.prepare('INSERT INTO events (event_key,block_number,amount,client,payment_key) VALUES (?,?,?,?,?)')
			.run(eventKey, blockNumber, cnet.toString(), client, r.paymentKey)
	}
	const childIds = groups.map((indexes) => {
		const childId = childKeyOf(r.paymentKey, indexes)
		db.prepare('INSERT INTO children (client,payment_key,child_id,indexes,state,wallet,nonce,hash) VALUES (?,?,?,?,?,?,?,?)')
			.run(client, r.paymentKey, childId, JSON.stringify(indexes), 'held', null, null, null)
		db.prepare('INSERT INTO cl_gas_limit_refusals (client,payment_key,child_id,request_fingerprint,event_keys) VALUES (?,?,?,?,?)')
			.run(client, r.paymentKey, childId, fingerprint, JSON.stringify(indexes.map((i) => r.events[i])))
		return childId
	})
	return { client, paymentKey: r.paymentKey, fingerprint, call: r.call, events: r.events, childIds }
}
const DISJOINT = [[0, 1], [2, 3], [4, 5], [6, 7], [8, 9]]

test('gas-limit recovery jobs return every held child of every valid parent, in marker order', (t) => {
	const { dir, file, instanceId } = setup(t)
	const db = new DatabaseSync(file)
	const parents = [0, 1, 2, 3].map((p) => insertParent(db, '0x' + (30 + p).toString(16).padStart(40, '0'), 1000 + p * 100, 10, DISJOINT))
	db.close()
	const ledger = open(dir, instanceId)
	try {
		const jobs = ledger.gasLimitRefusalJobs()
		assert.equal(jobs.length, 20)
		assert.deepEqual(jobs.map((job) => job.childId), parents.flatMap((p) => p.childIds))
		assert.deepEqual(jobs.map((job) => job.indexes), parents.flatMap(() => DISJOINT))
		assert.deepEqual(jobs[0]!.call, parents[0]!.call)
		assert.equal(jobs[0]!.fingerprint, parents[0]!.fingerprint)
		assert.deepEqual(ledger.gasLimitRefusalJobs().map((job) => job.childId), jobs.map((job) => job.childId), 'an identical second round gives the same jobs')
	} finally { ledger.close() }
})

test('each refusal branch throws its durable error, and the repaired row is read fresh in the next round', (t) => {
	const { dir, file, instanceId } = setup(t)
	const db = new DatabaseSync(file)
	const parents = [0, 1, 2].map((p) => insertParent(db, '0x' + (50 + p).toString(16).padStart(40, '0'), 2000 + p * 100, 10, DISJOINT))
	const ledger = open(dir, instanceId)
	const proof = /does not match durable uncompleted child evidence/
	const cases: { name: string; apply: [string, unknown[]]; revert: [string, unknown[]]; error: RegExp }[] = [
		{ name: 'paid event under a held child', apply: ['INSERT INTO paid_events (event_key,tx_hash) VALUES (?,?)', [parents[0]!.events[4], '0x' + 'aa'.repeat(32)]],
			revert: ['DELETE FROM paid_events WHERE event_key=?', [parents[0]!.events[4]]], error: proof },
		{ name: 'skipped event under a held child', apply: ['INSERT INTO skipped_events (event_key,tx_hash) VALUES (?,?)', [parents[0]!.events[0], '0x' + 'bb'.repeat(32)]],
			revert: ['DELETE FROM skipped_events WHERE event_key=?', [parents[0]!.events[0]]], error: proof },
		{ name: 'child no longer held', apply: ["UPDATE children SET state='queued' WHERE child_id=?", [parents[1]!.childIds[0]]],
			revert: ["UPDATE children SET state='held' WHERE child_id=?", [parents[1]!.childIds[0]]], error: proof },
		{ name: 'child with a transaction hash', apply: ['UPDATE children SET hash=? WHERE child_id=?', ['0x' + 'ab'.repeat(32), parents[1]!.childIds[1]]],
			revert: ['UPDATE children SET hash=NULL WHERE child_id=?', [parents[1]!.childIds[1]]], error: proof },
		{ name: 'parent fingerprint changed', apply: ['UPDATE requests SET fingerprint=? WHERE payment_key=?', ['0x' + 'ee'.repeat(32), parents[2]!.paymentKey]],
			revert: ['UPDATE requests SET fingerprint=? WHERE payment_key=?', [parents[2]!.fingerprint, parents[2]!.paymentKey]],
			error: /CL gas-limit proof parent fingerprint is inconsistent/ },
		{ name: 'marker fingerprint mismatch', apply: ['UPDATE cl_gas_limit_refusals SET request_fingerprint=? WHERE child_id=?', ['0x' + 'dd'.repeat(32), parents[2]!.childIds[4]]],
			revert: ['UPDATE cl_gas_limit_refusals SET request_fingerprint=? WHERE child_id=?', [parents[2]!.fingerprint, parents[2]!.childIds[4]]], error: proof },
		{ name: 'malformed marker event keys', apply: ['UPDATE cl_gas_limit_refusals SET event_keys=? WHERE child_id=?', ['not json', parents[0]!.childIds[0]]],
			revert: ['UPDATE cl_gas_limit_refusals SET event_keys=? WHERE child_id=?', [JSON.stringify([parents[0]!.events[0], parents[0]!.events[1]]), parents[0]!.childIds[0]]],
			error: proof },
		{ name: 'valid marker event keys that differ from the child indexes', apply: ['UPDATE cl_gas_limit_refusals SET event_keys=? WHERE child_id=?', [JSON.stringify([parents[0]!.events[1], parents[0]!.events[0]]), parents[0]!.childIds[0]]],
			revert: ['UPDATE cl_gas_limit_refusals SET event_keys=? WHERE child_id=?', [JSON.stringify([parents[0]!.events[0], parents[0]!.events[1]]), parents[0]!.childIds[0]]],
			error: proof },
		{ name: 'reordered child indexes (child key no longer matches)', apply: ['UPDATE children SET indexes=? WHERE child_id=?', ['[1,0]', parents[1]!.childIds[2]]],
			revert: ['UPDATE children SET indexes=? WHERE child_id=?', ['[4,5]', parents[1]!.childIds[2]]], error: proof },
		{ name: 'single-index child', apply: ['UPDATE children SET indexes=? WHERE child_id=?', ['[0]', parents[1]!.childIds[3]]],
			revert: ['UPDATE children SET indexes=? WHERE child_id=?', ['[6,7]', parents[1]!.childIds[3]]], error: proof },
		{ name: 'malformed child indexes', apply: ['UPDATE children SET indexes=? WHERE child_id=?', ['xx', parents[2]!.childIds[1]]],
			revert: ['UPDATE children SET indexes=? WHERE child_id=?', ['[2,3]', parents[2]!.childIds[1]]], error: proof },
		{ name: 'marker without its child row', apply: ['DELETE FROM children WHERE child_id=?', [parents[2]!.childIds[3]]],
			revert: ['INSERT INTO children (client,payment_key,child_id,indexes,state,wallet,nonce,hash) VALUES (?,?,?,?,?,?,?,?)',
				[parents[2]!.client, parents[2]!.paymentKey, parents[2]!.childIds[3], '[6,7]', 'held', null, null, null]], error: proof },
	]
	try {
		assert.equal(ledger.gasLimitRefusalJobs().length, 15)
		for (const c of cases) {
			db.prepare(c.apply[0]).run(...(c.apply[1] as never[]))
			assert.throws(() => ledger.gasLimitRefusalJobs(), c.error, `branch: ${c.name}`)
			db.prepare(c.revert[0]).run(...(c.revert[1] as never[]))
			assert.equal(ledger.gasLimitRefusalJobs().length, 15, `after repair: ${c.name}`)
		}
	} finally {
		ledger.close()
		db.close()
	}
	void dir
})

test('a marker whose parent payload is reformatted gives the same jobs; a parent moved to another consistent request is read fresh', (t) => {
	const { dir, file, instanceId } = setup(t)
	const db = new DatabaseSync(file)
	const a = insertParent(db, '0x' + '61'.repeat(20), 3000, 10, DISJOINT)
	const b = insertParent(db, '0x' + '62'.repeat(20), 3100, 10, DISJOINT)
	const ledger = open(dir, instanceId)
	try {
		const before = ledger.gasLimitRefusalJobs()
		assert.equal(before.length, 10)
		// Same content, different raw text: the cache must not change the answer.
		db.prepare('UPDATE jobs SET payload=? WHERE payment_key=?').run(JSON.stringify(a.call, null, 2), a.paymentKey)
		assert.deepEqual(ledger.gasLimitRefusalJobs(), before)

		// Parent b becomes another request, with its fingerprint, markers and children rebuilt consistently from that request.
		const c = parentRequest('0x' + '62'.repeat(20), 3500, 10)
		const cFp = clJobFingerprint({ ...c.call })
		db.prepare('UPDATE jobs SET payload=? WHERE payment_key=?').run(JSON.stringify(c.call), b.paymentKey)
		db.prepare('UPDATE requests SET fingerprint=? WHERE payment_key=?').run(cFp, b.paymentKey)
		db.prepare('UPDATE cl_gas_limit_refusals SET request_fingerprint=?, event_keys=? WHERE payment_key=? AND child_id=?')
			.run(cFp, JSON.stringify(DISJOINT[0]!.map((i) => c.events[i])), b.paymentKey, b.childIds[0]!)
		db.prepare('UPDATE cl_gas_limit_refusals SET request_fingerprint=?, event_keys=? WHERE payment_key=? AND child_id=?')
			.run(cFp, JSON.stringify([2, 3].map((i) => c.events[i])), b.paymentKey, b.childIds[1]!)
		db.prepare('UPDATE cl_gas_limit_refusals SET request_fingerprint=?, event_keys=? WHERE payment_key=? AND child_id=?')
			.run(cFp, JSON.stringify([4, 5].map((i) => c.events[i])), b.paymentKey, b.childIds[2]!)
		db.prepare('UPDATE cl_gas_limit_refusals SET request_fingerprint=?, event_keys=? WHERE payment_key=? AND child_id=?')
			.run(cFp, JSON.stringify([6, 7].map((i) => c.events[i])), b.paymentKey, b.childIds[3]!)
		db.prepare('UPDATE cl_gas_limit_refusals SET request_fingerprint=?, event_keys=? WHERE payment_key=? AND child_id=?')
			.run(cFp, JSON.stringify([8, 9].map((i) => c.events[i])), b.paymentKey, b.childIds[4]!)
		// The children stay keyed by the original indexes, which is the only key the marker check accepts for these ids.
		db.prepare('UPDATE children SET hash=NULL WHERE payment_key=?').run(b.paymentKey)
		const fresh = ledger.gasLimitRefusalJobs()
		assert.equal(fresh.length, 10, 'the rebuilt parent is accepted only with its own consistent evidence')
		assert.deepEqual(fresh.filter((job) => job.paymentKey === b.paymentKey).map((job) => job.call), Array(5).fill(c.call))
	} finally {
		ledger.close()
		db.close()
	}
	void dir
})

test('results of rounds no longer using a parent are pruned from the memo, and the rows of this round stay', (t) => {
	const { dir, file, instanceId } = setup(t)
	const db = new DatabaseSync(file)
	const a = insertParent(db, '0x' + '71'.repeat(20), 4000, 10, DISJOINT)
	insertParent(db, '0x' + '72'.repeat(20), 4100, 10, DISJOINT)
	const ledger = open(dir, instanceId)
	const memo = (ledger as unknown as { gasLimitMemo: Map<string, unknown> }).gasLimitMemo
	try {
		ledger.gasLimitRefusalJobs()
		const full = memo.size
		assert.ok(full > 0)
		db.prepare('DELETE FROM cl_gas_limit_refusals WHERE payment_key=?').run(a.paymentKey)
		assert.equal(ledger.gasLimitRefusalJobs().length, 5)
		assert.ok(memo.size < full, `memo shrinks with the rows: ${full} -> ${memo.size}`)
		for (const key of memo.keys()) assert.ok(!key.includes(a.paymentKey) && !key.includes(a.call.data), 'no pruned parent remains')
	} finally {
		ledger.close()
		db.close()
	}
	void dir
})

test('a source row missing for an index fails with the TypeError childPayees always raised', (t) => {
	const { dir, file, instanceId } = setup(t)
	const db = new DatabaseSync(file)
	const p = insertParent(db, '0x' + '81'.repeat(20), 5000, 10, [[0, 1], [8, 9]])
	const trunc: Call = { ...p.call, sources: p.call.sources.slice(0, 5) }
	const fp = clJobFingerprint(trunc)
	db.prepare('UPDATE requests SET fingerprint=? WHERE payment_key=?').run(fp, p.paymentKey)
	db.prepare('UPDATE cl_gas_limit_refusals SET request_fingerprint=? WHERE payment_key=?').run(fp, p.paymentKey)
	db.prepare('UPDATE jobs SET payload=? WHERE payment_key=?').run(JSON.stringify(trunc), p.paymentKey)
	const ledger = open(dir, instanceId)
	try {
		assert.throws(() => ledger.gasLimitRefusalJobs(), /Cannot read properties of undefined \(reading 'beneficiary'\)/)
	} finally {
		ledger.close()
		db.close()
	}
	void dir
})

