import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { DatabaseSync } from 'node:sqlite'
import { Interface, keccak256, AbiCoder } from 'ethers'
import { ClAdmission, clSourceRows, initializeClAdmission, type ClAttemptSealInput } from '../src/clAdmission'
import { loadConfig } from '../src/config'

// Counter-proofs for signer_sealClAttempt at the ledger level. Not compiled or run in this seat; the owner gate lifts compile.

const iface = new Interface(['function settleNodeRewards(uint256[] guardianIds,uint256[] amounts,bytes32[] eventKeys)'])
const ledgerConfig = { ledgerId: 'a'.repeat(32) }
const instanceIds = new Map<string, string>()
const GEN = '11111111-2222-4333-8444-555555555555'
const OTHER_GEN = '99999999-2222-4333-8444-555555555555'
const CLIENT = 'vdr-payout'
const cnet = 10n ** 18n

function setup(): { dir: string; ledger: ClAdmission; instanceId: string; db: DatabaseSync } {
	const dir = mkdtempSync(join(tmpdir(), 'cl-attempt-seal-'))
	const instanceId = initializeClAdmission(dir, ledgerConfig)
	instanceIds.set(dir, instanceId)
	const ledger = new ClAdmission(dir, { ...ledgerConfig, ledgerInstanceId: instanceId })
	return { dir, ledger, instanceId, db: (ledger as unknown as { db: DatabaseSync }).db }
}

function request(client: string, blocks: readonly [number, number, bigint][]) {
	const sources = blocks.map(([blockNumber, withdrawalIndex]) => ({ blockNumber, withdrawalIndex }))
	const events = sources.map(({ blockNumber, withdrawalIndex }) =>
		keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [blockNumber, withdrawalIndex])))
	const amounts = blocks.map((row) => row[2])
	const data = iface.encodeFunctionData('settleNodeRewards', [sources.map(() => 5n), amounts, events])
	const digest = keccak256(data)
	const reservation = { client, paymentKey: `vdr-settle:${digest}`, fingerprint: digest }
	return { reservation, rows: clSourceRows(data, sources), eventKeys: events }
}

function nonce(n: number): string {
	return n.toString(16).padStart(48, '0')
}

function seal(ledger: ClAdmission, r: ReturnType<typeof request>, nonces: readonly string[], overrides: Partial<ClAttemptSealInput> = {}) {
	return ledger.sealAttempt({
		client: r.reservation.client,
		paymentKey: r.reservation.paymentKey,
		fingerprint: r.reservation.fingerprint,
		generation: GEN,
		signerGeneration: GEN,
		intentPending: false,
		eventKeys: r.eventKeys,
		attempts: nonces.map((value, i) => ({ nonce: value, signedAt: 1_700_000_000 + i, generation: GEN })),
		...overrides,
	})
}

function nonceCount(db: DatabaseSync): number {
	return (db.prepare('SELECT count(*) AS c FROM request_nonces').get() as { c: number }).c
}

test('a fresh key is sealed once; the same nonce is unknown on a second seal, and nothing is written', () => {
	const { dir, ledger, instanceId, db } = setup()
	try {
		const a = request(CLIENT, [[100, 1, cnet]])
		const first = seal(ledger, a, [nonce(1)])
		assert.equal(first.outcome, 'sealed')
		assert.equal(first.instanceId, instanceId)
		assert.equal(first.maxNonceRowid, 1)
		assert.equal(nonceCount(db), 1)
		const again = seal(ledger, a, [nonce(1)])
		assert.equal(again.outcome, 'unknown', 'a sealed nonce is never sealed again')
		assert.equal(nonceCount(db), 1, 'the refused seal writes nothing')
	} finally { ledger.close?.(); rmSync(dir, { recursive: true, force: true }) }
})

test('one existing nonce in a multi-nonce seal rolls back the whole seal: no partial nonce write', () => {
	const { dir, ledger, db } = setup()
	try {
		const first = request(CLIENT, [[100, 1, cnet]])
		assert.equal(seal(ledger, first, [nonce(1)]).outcome, 'sealed')
		const second = request(CLIENT, [[101, 2, cnet]])
		assert.equal(seal(ledger, second, [nonce(2), nonce(1)]).outcome, 'unknown')
		assert.equal(nonceCount(db), 1, 'nonce 2 must not be written when nonce 1 already exists')
	} finally { ledger.close?.(); rmSync(dir, { recursive: true, force: true }) }
})

test('accepted before seal: a same-fingerprint admission answers accepted and writes no nonce', () => {
	const { dir, ledger, db } = setup()
	try {
		const a = request(CLIENT, [[100, 1, cnet]])
		assert.equal(ledger.admit(a.reservation, a.rows), 'queued')
		const before = nonceCount(db)
		assert.equal(seal(ledger, a, [nonce(3)]).outcome, 'accepted')
		assert.equal(nonceCount(db), before, 'an accepted key is not sealed, so no nonce is spent')
	} finally { ledger.close?.(); rmSync(dir, { recursive: true, force: true }) }
})

test('same key with a different fingerprint is unknown', () => {
	const { dir, ledger, db } = setup()
	try {
		const a = request(CLIENT, [[100, 1, cnet]])
		assert.equal(ledger.admit(a.reservation, a.rows), 'queued')
		const before = nonceCount(db)
		const mismatched = { ...a, reservation: { ...a.reservation, fingerprint: keccak256('0x01') } }
		assert.equal(seal(ledger, mismatched, [nonce(4)]).outcome, 'unknown')
		assert.equal(nonceCount(db), before)
	} finally { ledger.close?.(); rmSync(dir, { recursive: true, force: true }) }
})

test('a pending cl-admission intent or a preflight marker on the key makes the seal unknown', () => {
	const { dir, ledger, db } = setup()
	try {
		const intent = request(CLIENT, [[100, 1, cnet]])
		assert.equal(seal(ledger, intent, [nonce(5)], { intentPending: true }).outcome, 'unknown')
		assert.equal(nonceCount(db), 0)
		const preflight = request(CLIENT, [[101, 2, cnet]])
		ledger.startPreflight(preflight.reservation, preflight.rows)
		assert.equal(seal(ledger, preflight, [nonce(6)]).outcome, 'unknown', 'an open preflight marker is unfinished work')
		assert.equal(nonceCount(db), 0)
	} finally { ledger.close?.(); rmSync(dir, { recursive: true, force: true }) }
})

test('an event key already owned by another payment key makes the seal unknown, whatever its state', () => {
	const { dir, ledger, db } = setup()
	try {
		const owner = request(CLIENT, [[100, 1, cnet]])
		assert.equal(ledger.admit(owner.reservation, owner.rows), 'queued')
		const other = request(CLIENT, [[100, 1, cnet + 1n]])
		const shared = { ...other, rows: owner.rows }
		assert.equal(seal(ledger, shared, [nonce(7)]).outcome, 'unknown')
		assert.equal(nonceCount(db), 0)
	} finally { ledger.close?.(); rmSync(dir, { recursive: true, force: true }) }
})

test('a null or different signer generation, or an attempt generation that differs, is unknown', () => {
	const { dir, ledger, db } = setup()
	try {
		const a = request(CLIENT, [[100, 1, cnet]])
		assert.equal(seal(ledger, a, [nonce(8)], { signerGeneration: null }).outcome, 'unknown')
		assert.equal(seal(ledger, a, [nonce(8)], { signerGeneration: OTHER_GEN }).outcome, 'unknown')
		assert.equal(seal(ledger, a, [nonce(8)], { attempts: [{ nonce: nonce(8), signedAt: 1, generation: OTHER_GEN }] }).outcome, 'unknown')
		assert.equal(nonceCount(db), 0, 'a generation doubt writes nothing')
	} finally { ledger.close?.(); rmSync(dir, { recursive: true, force: true }) }
})

test('a ledger that is not ready-new answers unknown for every key', () => {
	const { dir, ledger, db } = setup()
	try {
		db.exec("UPDATE identity SET provisioning_state='ready-bound'")
		const a = request(CLIENT, [[100, 1, cnet]])
		assert.equal(seal(ledger, a, [nonce(9)]).outcome, 'unknown')
		assert.equal(nonceCount(db), 0)
	} finally { ledger.close?.(); rmSync(dir, { recursive: true, force: true }) }
})

test('malformed attempts, duplicate nonces and an empty attempt list write nothing and answer unknown', () => {
	const { dir, ledger, db } = setup()
	try {
		const a = request(CLIENT, [[100, 1, cnet]])
		assert.equal(seal(ledger, a, []).outcome, 'unknown')
		assert.equal(seal(ledger, a, [nonce(10), nonce(10)]).outcome, 'unknown')
		assert.equal(seal(ledger, a, ['not-hex']).outcome, 'unknown')
		assert.equal(nonceCount(db), 0)
	} finally { ledger.close?.(); rmSync(dir, { recursive: true, force: true }) }
})

test('the ledger source never deletes or updates request_nonces, so a sealed nonce stays used', () => {
	const source = readFileSync(new URL('../src/clAdmission.ts', import.meta.url), 'utf8')
	assert.equal(/delete\s+from\s+request_nonces/i.test(source), false)
	assert.equal(/update\s+request_nonces/i.test(source), false)
})

test('config: clAttemptSeal must be a boolean, and it needs clScopeStop and clSignerPool', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-attempt-seal-config-'))
	try {
		const bad = join(dir, 'bad.json')
		writeFileSync(bad, JSON.stringify({ clAttemptSeal: 'yes' }))
		assert.throws(() => loadConfig(bad), /clAttemptSeal must be boolean/)
		const needsScope = join(dir, 'scope.json')
		writeFileSync(needsScope, JSON.stringify({ clAttemptSeal: true, policyFile: 'p.json', chains: { '1': {} } }))
		assert.throws(() => loadConfig(needsScope), /clAttemptSeal requires clScopeStop and clSignerPool/)
	} finally { rmSync(dir, { recursive: true, force: true }) }
})
