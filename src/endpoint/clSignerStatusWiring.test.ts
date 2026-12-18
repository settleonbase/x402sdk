/**
 * S55 wiring of the reporter (source reading, as clWithdrawProofStatus.test.ts does): the `standby` key is added only in the no-paymentKey
 * branch of statusReply; noteDiag takes an optional increment and the credit points are counted by rows. Each assertion is on the reporter's
 * own text, so a missing or moved line makes it fail.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const src = readFileSync(path.join(__dirname, 'validatorClRewardPayoutReporter.ts'), 'utf8')

function statusReplyBody(): string {
	const start = src.indexOf('async function statusReply(')
	assert.ok(start >= 0, 'statusReply is in the reporter')
	return src.slice(start, src.indexOf('\n}\n', start))
}

test('ops status: the standby key is added once, in the no-paymentKey branch, with the existing keys unchanged', () => {
	const body = statusReplyBody()
	const keyLine = body.split('\n').find((line) => line.includes('scanDiscards: scanDiscardStatus()'))
	assert.ok(keyLine, 'the no-paymentKey body literal is present')
	assert.match(keyLine, /lane: laneAtStart, signer: await operatorSignerReadiness\(\), writeUncertain: Boolean\(stateWriteUncertain\) \|\| \(clBlockLinesRef\?\.uncertain\(\) \?\? false\), rpcSource: claimRpcSource\(\)/)
	assert.match(keyLine, /standby: standbyStatusNow\(\) \}$/)
	assert.equal(body.split('standby:').length - 1, 1, 'the key appears once in statusReply')
	const paymentLine = body.split('\n').find((line) => line.includes('p4SignerObservation'))
	assert.ok(paymentLine, 'the paymentKey branch is present')
	assert.doesNotMatch(paymentLine, /standby/, 'the paymentKey branch carries no standby key')
})

test('ops status: standbyStatusNow reads the in-process driver only, through signerStandbyView', () => {
	const start = src.indexOf('function standbyStatusNow(')
	assert.ok(start >= 0, 'standbyStatusNow is in the reporter')
	const body = src.slice(start, src.indexOf('\n}\n', start))
	assert.match(body, /signerStandbyView\(signerStandbyDriver \? signerStandbyDriver\.current\(\) : null, signerFaultPauseNow\(\)\)/)
	assert.doesNotMatch(body, /await|signer\.|writeFile|mutate/, 'no await, no signer call, no write')
})

test('decision counts: noteDiag takes an optional increment defaulting to 1, and the credit points count rows', () => {
	assert.match(src, /function noteDiag\(point: string, by = 1\): void \{\n\tdiagTally\.set\(point, \(diagTally\.get\(point\) \?\? 0\) \+ by\)/)
	assert.match(src, /noteDiag\('credit\.intent'\)/)
	assert.match(src, /noteDiag\('credit\.rows', creditedRows\)/)
	assert.match(src, /creditedRows = \(committedIntent\?\.clJob\?\.paidRows \?\? \[\]\)\.filter\(/)
})
