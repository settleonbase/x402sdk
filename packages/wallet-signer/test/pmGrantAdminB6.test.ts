import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Interface, getAddress } from 'ethers'
import { checkRegisteredDerivedTarget, reconcilePmGrant, runPmGrantAdmin, runRegisteredPmGrantAdmin, PM_GRANT_VDR, type DerivedTargetFacts, type PmGrantDeps, type PmGrantReader } from '../src/pmGrantAdmin'

// Test fixtures only (not real accounts).
const PM = getAddress('0x5a1ab0000000000000000000000000000000a0a0')
const DERIVED = getAddress('0x5a1ab0000000000000000000000000000000e1e1')
const DENY = getAddress('0x5a1ab0000000000000000000000000000000d0d0')
const TRUE = '0x' + '0'.repeat(63) + '1'
const FALSE = '0x' + '0'.repeat(64)
const IFACE = new Interface(['function admins(address) view returns (bool)', 'function addAdmin(address)'])

type Opt = { pmAdmin?: boolean; targetAdmin?: boolean; journalUntrusted?: boolean; sendThrows?: boolean; recordWithoutHash?: boolean }

function harness(opt: Opt = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'pmgrant-b6-'))
	const statePath = join(dir, 'pm-grant-admin.json')
	const journal = new Map<string, string>()
	const calls = { send: 0, keys: [] as string[] }
	const reader: PmGrantReader = {
		async call(_to, data) {
			const d = IFACE.parseTransaction({ data })!
			if (d.name === 'admins') {
				const who = getAddress('0x' + data.slice(34))
				if (who === PM) return opt.pmAdmin === false ? FALSE : TRUE
				return opt.targetAdmin ? TRUE : FALSE
			}
			return '0x'
		},
		async getBalance() { return 10n ** 18n },
		async feeData() { return { maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n } },
		async estimateGas() { return 80_000n },
		async receipt() { return null },
	}
	const send: PmGrantDeps['send'] = async (req) => {
		calls.send++
		calls.keys.push(req.idempotencyKey)
		// A lost reply: the transaction is never recorded in the trusted journal.
		if (opt.sendThrows) throw new Error('rpc timeout after send')
		const hash = '0x' + String(calls.send).padStart(2, '0').repeat(32)
		journal.set(req.idempotencyKey, hash)
		return { hash, from: PM, status: 'sent' }
	}
	const deps: PmGrantDeps = {
		cfg: { enabled: true, targets: [], denyAddresses: [DENY] },
		statePath,
		pmAddress: PM,
		reader,
		send,
		journalLookup: (k) => {
			if (opt.journalUntrusted) throw new Error('transaction journal is not trusted')
			if (opt.recordWithoutHash) return { hash: null }
			return journal.has(k) ? { hash: journal.get(k)! } : undefined
		},
		audit: () => 0 as never,
	}
	return { dir, statePath, journal, calls, deps, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}
const st = (h: ReturnType<typeof harness>) => JSON.parse(readFileSync(h.statePath, 'utf8')) as Record<string, { status: string; hash?: string }>
const KEY = `pm-grant:224422:${DERIVED.toLowerCase()}`

// Facts for a healthy registered derived enrollment. Individual tests break one fact at a time.
function facts(over: Partial<DerivedTargetFacts> & { stage?: string; pm?: string } = {}): DerivedTargetFacts {
	const base: DerivedTargetFacts = {
		enrollment: { account: 0, index: 2, address: DERIVED, pm: over.pm ?? PM, stage: over.stage ?? 'authorized' },
		deriveAddress: () => DERIVED,
		keyRole: () => 'cl-pool',
		inPoolArray: () => true,
	}
	return { ...base, ...over, enrollment: 'enrollment' in over ? over.enrollment : base.enrollment }
}
const OTHER = getAddress('0x5a1ab0000000000000000000000000000000beef')
const ZERO = '0x0000000000000000000000000000000000000000'
const CFG = { enabled: true, targets: [], denyAddresses: [DENY] }

test('B6 durable state: each state write fsyncs the tmp file before rename and the directory after it', async () => {
	const h = harness()
	// The compiled module reads fs members at call time, so patching the real module object observes its calls.
	type FsMod = { -readonly [K in keyof typeof import('node:fs')]: (typeof import('node:fs'))[K] }
	const fs = require('node:fs') as FsMod
	const realOpen = fs.openSync
	const realFsync = fs.fsyncSync
	const realRename = fs.renameSync
	const events: string[] = []
	const fdPath = new Map<number, string>()
	fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
		const fd = realOpen(...args)
		fdPath.set(fd, String(args[0]))
		if (String(args[0]).endsWith('.tmp')) events.push('open-tmp')
		return fd
	}) as typeof fs.openSync
	fs.fsyncSync = ((fd: number) => {
		events.push(fdPath.get(fd)?.endsWith('.tmp') ? 'fsync-tmp' : 'fsync-dir')
		return realFsync(fd)
	}) as typeof fs.fsyncSync
	fs.renameSync = ((from: Parameters<typeof fs.renameSync>[0], to: Parameters<typeof fs.renameSync>[1]) => {
		events.push('rename')
		return realRename(from, to)
	}) as typeof fs.renameSync
	try {
		await runRegisteredPmGrantAdmin(h.deps, DERIVED, () => facts())
	} finally {
		fs.openSync = realOpen
		fs.fsyncSync = realFsync
		fs.renameSync = realRename
	}
	try {
		assert.equal(existsSync(`${h.statePath}.tmp`), false)
		assert.equal(st(h)[DERIVED.toLowerCase()]?.status, 'sent')
		// The first write is: open tmp, fsync tmp, rename, fsync dir.
		const first = events.indexOf('open-tmp')
		assert.deepEqual(events.slice(first, first + 4), ['open-tmp', 'fsync-tmp', 'rename', 'fsync-dir'])
	} finally { h.cleanup() }
})

test('B6 derived variant: every refusal happens before any signing and leaves no state file', async () => {
	const cases: { name: string; target: string; cfg?: typeof CFG; facts: DerivedTargetFacts; pattern: RegExp }[] = [
		{ name: 'not registered', target: DERIVED, facts: facts({ enrollment: undefined }), pattern: /not a registered derived enrollment/ },
		{ name: 'row address differs', target: DERIVED, facts: facts({ enrollment: { account: 0, index: 2, address: OTHER, pm: PM, stage: 'authorized' } }), pattern: /not a registered derived enrollment/ },
		{ name: 'row pm differs from current PM', target: DERIVED, facts: facts({ pm: OTHER }), pattern: /not a registered derived enrollment/ },
		{ name: 'stage armed (before authorized)', target: DERIVED, facts: facts({ stage: 'armed' }), pattern: /has not reached authorized/ },
		{ name: 'stage unknown', target: DERIVED, facts: facts({ stage: 'bogus' }), pattern: /has not reached authorized/ },
		{ name: 'HD re-derivation disagrees', target: DERIVED, facts: facts({ deriveAddress: () => OTHER }), pattern: /re-derivation disagrees/ },
		{ name: 'HD re-derivation throws', target: DERIVED, facts: facts({ deriveAddress: () => { throw new Error('bad coordinate') } }), pattern: /re-derivation failed/ },
		{ name: 'signer holds the PM role for it', target: DERIVED, facts: facts({ keyRole: () => 'pm' }), pattern: /no non-PM key/ },
		{ name: 'signer holds no key for it', target: DERIVED, facts: facts({ keyRole: () => undefined }), pattern: /no non-PM key/ },
		{ name: 'not a pool-array member', target: DERIVED, facts: facts({ inPoolArray: () => false }), pattern: /not a member of the pool array/ },
		{ name: 'target on the deny list', target: DENY, facts: facts({ enrollment: { account: 0, index: 2, address: DENY, pm: PM, stage: 'authorized' } }), pattern: /deny list/ },
		{ name: 'target is the PM', target: PM, facts: facts({ enrollment: { account: 0, index: 2, address: PM, pm: PM, stage: 'authorized' } }), pattern: /target is the PM address/ },
		{ name: 'target is the VDR', target: PM_GRANT_VDR, facts: facts({ enrollment: { account: 0, index: 2, address: PM_GRANT_VDR, pm: PM, stage: 'authorized' } }), pattern: /contract itself/ },
		{ name: 'zero address', target: ZERO, facts: facts({ enrollment: { account: 0, index: 2, address: ZERO, pm: PM, stage: 'authorized' } }), pattern: /zero address/ },
		{ name: 'deny list empty (fail closed)', target: DERIVED, cfg: { enabled: true, targets: [], denyAddresses: [] }, facts: facts(), pattern: /deny list not configured/ },
		{ name: 'variant disabled', target: DERIVED, cfg: { enabled: false, targets: [], denyAddresses: [DENY] }, facts: facts(), pattern: /disabled/ },
	]
	for (const c of cases) {
		const h = harness()
		try {
			const deps = c.cfg ? { ...h.deps, cfg: c.cfg } : h.deps
			await assert.rejects(runRegisteredPmGrantAdmin(deps, c.target, () => c.facts), c.pattern, c.name)
			assert.equal(h.calls.send, 0, `${c.name}: zero sends`)
			assert.equal(existsSync(h.statePath), false, `${c.name}: no state written`)
		} finally { h.cleanup() }
	}
})

test('B6 derived variant: the stage gate accepts authorized and later stages only', () => {
	for (const stage of ['authorized', 'admin-armed', 'admin-authorized', 'funded', 'active']) {
		assert.equal(checkRegisteredDerivedTarget(DERIVED, PM, CFG, facts({ stage })), DERIVED, stage)
	}
	for (const stage of ['planned', 'armed', 'bogus']) {
		assert.throws(() => checkRegisteredDerivedTarget(DERIVED, PM, CFG, facts({ stage })), /has not reached authorized/, stage)
	}
})

test('B6 derived variant: one send under the shared key; the manual path then refuses the same target', async () => {
	const h = harness()
	try {
		const r = await runRegisteredPmGrantAdmin(h.deps, DERIVED, () => facts())
		assert.equal(r.status, 'sent')
		assert.equal(h.calls.send, 1)
		assert.deepEqual(h.calls.keys, [KEY])
		// Same key and state file as the manual path: a second grant of the same target is refused.
		await assert.rejects(runRegisteredPmGrantAdmin(h.deps, DERIVED, () => facts()), /already granted or in flight \(sent\)/)
		const manual = { ...h.deps, cfg: { enabled: true, targets: [DERIVED], denyAddresses: [DENY] } }
		await assert.rejects(runPmGrantAdmin(manual, DERIVED), /already granted or in flight \(sent\)/)
		assert.equal(h.calls.send, 1)
	} finally { h.cleanup() }
})

test('B6 reconcile: lost reply, no trusted record, no admin on chain becomes aborted; the same key is re-sent once', async () => {
	const h = harness({ sendThrows: true })
	try {
		await assert.rejects(runRegisteredPmGrantAdmin(h.deps, DERIVED, () => facts()), /outcome unknown/)
		assert.equal(st(h)[DERIVED.toLowerCase()]!.status, 'uncertain')
		assert.equal((await reconcilePmGrant(h.deps, DERIVED, () => facts())).status, 'aborted')
		assert.equal(st(h)[DERIVED.toLowerCase()]!.status, 'aborted')
		const keys: string[] = []
		const retry: PmGrantDeps = { ...h.deps, send: async (req) => { keys.push(req.idempotencyKey); return { hash: '0x' + 'ab'.repeat(32), from: PM, status: 'sent' } } }
		assert.equal((await runRegisteredPmGrantAdmin(retry, DERIVED, () => facts())).status, 'sent')
		assert.deepEqual([...h.calls.keys, ...keys], [KEY, KEY], 'the same key, two attempts, one of them never reached the chain')
	} finally { h.cleanup() }
})

test('B6 reconcile: a crash after the pending write, before any send, aborts and allows one clean grant', async () => {
	const h = harness()
	try {
		writeFileSync(h.statePath, JSON.stringify({ [DERIVED.toLowerCase()]: { status: 'pending', idempotencyKey: KEY, pmAddress: PM, at: '2026-12-06T00:00:00.000Z' } }))
		assert.equal((await reconcilePmGrant(h.deps, DERIVED, () => facts())).status, 'aborted')
		assert.equal((await runRegisteredPmGrantAdmin(h.deps, DERIVED, () => facts())).status, 'sent')
		assert.equal(h.calls.send, 1)
	} finally { h.cleanup() }
})

test('B6 reconcile: a record without a hash keeps its status and is never aborted', async () => {
	const h = harness({ sendThrows: true, recordWithoutHash: true })
	try {
		await assert.rejects(runRegisteredPmGrantAdmin(h.deps, DERIVED, () => facts()), /outcome unknown/)
		assert.equal((await reconcilePmGrant(h.deps, DERIVED, () => facts())).status, 'uncertain')
		await assert.rejects(runRegisteredPmGrantAdmin(h.deps, DERIVED, () => facts()), /already granted or in flight \(uncertain\)/)
		assert.equal(h.calls.send, 1)
	} finally { h.cleanup() }
})

test('B6 reconcile: an untrusted journal throws and leaves the state file unchanged', async () => {
	const h = harness({ sendThrows: true })
	try {
		await assert.rejects(runRegisteredPmGrantAdmin(h.deps, DERIVED, () => facts()), /outcome unknown/)
		const before = readFileSync(h.statePath, 'utf8')
		const untrusted: PmGrantDeps = { ...h.deps, journalLookup: () => { throw new Error('transaction journal is not trusted') } }
		await assert.rejects(reconcilePmGrant(untrusted, DERIVED, () => facts()), /not trusted/)
		assert.equal(readFileSync(h.statePath, 'utf8'), before)
	} finally { h.cleanup() }
})
