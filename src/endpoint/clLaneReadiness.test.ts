/**
 * The lane readiness stub is fail closed, and the removed old-Lab and admission gates have no reference left in the
 * endpoint sources. The sources are read from this directory: the suite copies the .ts files next to the compiled tests.
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { classifyLaneReadiness, gasStandbyOf, laneMaySend, laneMayWithdraw, parseClLaneReadiness, readClLaneReadiness, type ClLaneReadinessRead } from './clLaneReadiness'
import { ClSignerReplyError } from './vdrPayoutSigner'

test('readClLaneReadiness: the production stub answers unavailable, so every lane stays closed until the transport is wired', async () => {
	const read = await readClLaneReadiness()
	assert.equal(read.kind, 'unavailable')
	assert.equal(laneMayWithdraw(read), false)
})

test('laneMayWithdraw opens only for a readable answer with withdrawReady true', () => {
	const ready = (withdrawReady: boolean): ClLaneReadinessRead => ({
		kind: 'ready',
		readiness: { withdrawReady, fullyReady: false, wallets: [], epoch: 'ab'.repeat(16), withdrawMaxItems: 40, reasons: [] },
	})
	assert.equal(laneMayWithdraw(ready(true)), true)
	assert.equal(laneMayWithdraw(ready(false)), false, 'a cluster that is not withdrawReady keeps the lanes closed')
	assert.equal(laneMayWithdraw({ kind: 'unavailable', reason: 'read_failed' }), false, 'an unavailable read keeps the lanes closed')
})

test('laneMaySend closes the lane while a signer fault standby is on, whatever the readiness says', () => {
	const open: ClLaneReadinessRead = { kind: 'ready', readiness: { withdrawReady: true, fullyReady: true, wallets: [], epoch: 'ab'.repeat(16), withdrawMaxItems: 40, reasons: [] } }
	assert.equal(laneMaySend(open, false), true, 'a ready lane with no standby may send')
	assert.equal(laneMaySend(open, true), false, 'a standby keeps the lane closed even when the readiness accepts it')
	assert.equal(laneMaySend({ kind: 'unavailable', reason: 'read_failed' }, false), false, 'an unreadable answer keeps the lane closed')
})

const READINESS_ID = 'readiness-1'

function readinessRead(result: Record<string, unknown>): ClLaneReadinessRead {
	const raw = JSON.stringify({ jsonrpc: '2.0', id: READINESS_ID, result: { epoch: 'ab'.repeat(16), fullyReady: false, wallets: [], withdrawMaxItems: 40, ...result } })
	return { kind: 'ready', readiness: parseClLaneReadiness(raw, READINESS_ID) }
}

test('a -32601 readiness answer (the signer does not know the request) keeps the signer_at_once class; a route refusal keeps its own class', () => {
	const unknown = JSON.stringify({ jsonrpc: '2.0', id: READINESS_ID, error: { code: -32601, message: 'Method not found' } })
	assert.throws(
		() => parseClLaneReadiness(unknown, READINESS_ID),
		(error: unknown) => error instanceof ClSignerReplyError && error.category === 'signer_at_once' && error.code === -32601,
	)
	const route = JSON.stringify({ jsonrpc: '2.0', id: READINESS_ID, error: { code: -32003, message: 'refused', data: { reason: 'route' } } })
	assert.throws(
		() => parseClLaneReadiness(route, READINESS_ID),
		(error: unknown) => !(error instanceof ClSignerReplyError && error.category === 'signer_at_once'),
		'a route refusal is not the signer_at_once class and stays a counted read',
	)
})

test('readClLaneReadiness: a socket path that is not absolute is unavailable with no signer class (the counted path)', async () => {
	const read = await readClLaneReadiness('relative.sock')
	assert.deepEqual(read, { kind: 'unavailable', reason: 'readiness: CL job socket is not an absolute path' })
})

test('a not-ready readiness answer that states the line reason is line evidence; the other not-ready answers stay counted', () => {
	assert.equal(classifyLaneReadiness(readinessRead({ withdrawReady: false, reasons: ['line'] }), 'withdraw'), 'line_evidence')
	assert.equal(classifyLaneReadiness(readinessRead({ withdrawReady: false, reasons: ['locked', 'line'] }), 'withdraw'), 'line_evidence')
	assert.equal(classifyLaneReadiness(readinessRead({ withdrawReady: false, reasons: ['locked'] }), 'withdraw'), 'counted')
	assert.equal(classifyLaneReadiness(readinessRead({ withdrawReady: false }), 'withdraw'), 'counted', 'a not-ready answer with no reasons is counted')
	assert.equal(classifyLaneReadiness(readinessRead({ withdrawReady: true, fullyReady: true, reasons: ['line'] }), 'withdraw'), 'accepted')
	assert.equal(classifyLaneReadiness(readinessRead({ withdrawReady: false, reasons: ['line'] }), 'settlement'), null, 'the settlement lane is not gated')
	assert.equal(classifyLaneReadiness({ kind: 'unavailable', reason: 'readiness: timeout' }, 'withdraw'), 'counted', 'an unreadable answer is counted')
})

test('the old-Lab and admission gates have no reference left in the endpoint sources', () => {
	const dir = __dirname
	const self = path.basename(__filename).replace(/\.js$/, '.ts')
	const banned = /oldLabHoldsImported|withdrawNativeAdmitted|markOldLabHoldsImported|markWithdrawNativeAdmitted|importOldLabPaidEventKeys|oldLabImported/
	const hits: string[] = []
	for (const name of readdirSync(dir)) {
		if (!name.endsWith('.ts') || name === self) continue
		if (banned.test(readFileSync(path.join(dir, name), 'utf8'))) hits.push(name)
	}
	assert.deepEqual(hits, [], 'no endpoint source names the removed gates')
})

test('the cluster gas standby is read as the signer states it: active with its since, idle with a null since, unknown when the signer states none', () => {
	assert.deepEqual(gasStandbyOf(readinessRead({ withdrawReady: true, fullyReady: true, cluster: { gasStandby: { active: true, since: 1_700_000_000_000 } } })), { active: true, since: 1_700_000_000_000 })
	assert.deepEqual(gasStandbyOf(readinessRead({ withdrawReady: true, fullyReady: true, cluster: { gasStandby: { active: false, since: null } } })), { active: false, since: null })
	assert.equal(gasStandbyOf(readinessRead({ withdrawReady: true, fullyReady: true })), null, 'an answer with no cluster gas standby is unknown, not idle')
	assert.equal(gasStandbyOf({ kind: 'unavailable', reason: 'readiness: timeout' }), null, 'an unreadable answer states no gas standby')
})

test('a malformed cluster gas standby makes the readiness answer unavailable: a non-boolean flag, an active flag with no since, an idle flag with a since', () => {
	const parse = (cluster: unknown) => () => readinessRead({ withdrawReady: true, fullyReady: true, cluster })
	assert.throws(parse({ gasStandby: { active: 'yes', since: null } }))
	assert.throws(parse({ gasStandby: { active: true, since: null } }), 'an active standby needs its since')
	assert.throws(parse({ gasStandby: { active: false, since: 5 } }), 'an idle standby has a null since')
})
