import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import test from 'node:test'

const originalFetch = globalThis.fetch
globalThis.fetch = (() => { throw new Error('network access is disabled in usdcTopupPreview.test.ts') }) as typeof fetch
test.after(() => { globalThis.fetch = originalFetch })

const source = (file: string) => readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), file), 'utf8')
const section = (text: string, start: string, end: string) => {
	const from = text.indexOf(start)
	const to = text.indexOf(end, from + start.length)
	assert.ok(from >= 0 && to > from, `source section ${start} .. ${end} exists`)
	return text.slice(from, to)
}

const preview = () => section(
	source('MemberCard.ts'),
	'export const usdcTopupPreview = async (',
	'/**\n * USDC Topup 预检（Cluster 用）：',
)

test('usdcTopupPreview keeps chain and DB reads inside the guarded try block', () => {
	const body = preview()
	const guardedReads = section(body, 'try {', '} catch (e: any) {')
	assert.match(guardedReads, /await resolveUserCardChain\(cardAddress\)/)
	assert.match(guardedReads, /await card\.currency\(\)/)
	assert.match(guardedReads, /await readCardTopupLimit\(cardAddress, currency\)/)
})

test('usdcTopupPreview converts read failures and stale Oracle results to sanitized 503 responses', () => {
	const body = preview()
	assert.match(body, /catch \(e: any\) \{[\s\S]*?statusCode: 503, errorCode: 'ORACLE_RATE_UNAVAILABLE', error: 'Card top-up limit could not be confirmed, please retry shortly\.'/)
	assert.match(body, /if \(!maxUsdc\.ok\) return \{ success: false, statusCode: 503, errorCode: 'ORACLE_RATE_UNAVAILABLE', error: 'Card top-up limit could not be confirmed, please retry shortly\.' \}/)
})

test('usdcTopupPreview route forwards statusCode and errorCode', () => {
	const route = section(source('endpoint/beamioServer.ts'), "router.post('/usdcTopupPreview'", "router.post('/createCard'")
	assert.match(route, /res\.status\(preview\.statusCode \?\? 400\)/)
	assert.match(route, /preview\.errorCode/)
})

test('amountCheck compares the raw BigInt amount against the unrounded cap', () => {
	const body = preview()
	assert.match(body, /const rawProvided = BigInt\(usdcAmount\)/)
	assert.match(body, /rawProvided <= maxUsdc\.capE6/)
	assert.doesNotMatch(body, /provided <= maxUsdc\.capE6/)
})
