import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runChallengePeer } from './clChallengePeer'

test('live challenge accepts a matching stand-in Unix socket and rejects silent, wrong, and refused peers', async () => {
	await runChallengePeer('good')
	for (const mode of ['silent', 'wrong', 'refused'] as const) await assert.rejects(runChallengePeer(mode))
})
