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

test('usdcTopupPreview keeps chain and DB reads inside the shared guarded policy call', () => {
	const body = preview()
	const limitsCall = body.slice(body.indexOf('readUsdcTopupPreviewLimits('))
	assert.match(limitsCall, /readCurrency: async \(\) => \{[\s\S]*?await resolveUserCardChain\(cardAddress\)/)
	assert.match(limitsCall, /await card\.currency\(\)/)
	assert.match(limitsCall, /readLimit: async \(currency\) => readCardTopupLimit\(cardAddress, currency\)/)
	const policy = source('usdcTopupPreviewPolicy.ts')
	assert.match(policy, /export async function readUsdcTopupPreviewLimits[\s\S]*?try \{[\s\S]*?await input\.readCurrency\(\)[\s\S]*?await input\.readLimit\(currency\)[\s\S]*?catch/)
})

test('usdcTopupPreview converts read failures and stale Oracle results to sanitized 503 responses', () => {
	const body = preview()
	assert.match(body, /if \(!limits\.success\)[\s\S]*?return limits\.failure/)
	assert.match(body, /if \(!maxUsdc\.ok\) return usdcTopupPreviewUnavailable\(\)/)
	const policy = source('usdcTopupPreviewPolicy.ts')
	assert.match(policy, /statusCode: 503,[\s\S]*?errorCode: 'ORACLE_RATE_UNAVAILABLE',[\s\S]*?error: USDC_TOPUP_PREVIEW_UNAVAILABLE_MESSAGE/)
	assert.match(policy, /USDC_TOPUP_PREVIEW_UNAVAILABLE_MESSAGE = 'Card top-up limit could not be confirmed, please retry shortly\.'/)
})

test('usdcTopupPreview route forwards statusCode and errorCode', () => {
	const route = section(source('endpoint/beamioServer.ts'), "router.post('/usdcTopupPreview'", "router.post('/createCard'")
	assert.match(route, /const failure = usdcTopupPreviewRouteFailure\(preview\)/)
	assert.match(route, /res\.status\(failure\.statusCode\)\.json\(failure\.body\)/)
	const policy = source('usdcTopupPreviewPolicy.ts')
	assert.match(policy, /statusCode: preview\.statusCode \?\? 400/)
	assert.match(policy, /error: preview\.error, \.\.\.\(preview\.errorCode \? \{ errorCode: preview\.errorCode \} : \{\}\)/)
})

test('amountCheck compares the raw BigInt amount against the unrounded cap', () => {
	const body = preview()
	assert.match(body, /ret\.amountCheck = usdcTopupPreviewAmountCheck\(/)
	const policy = source('usdcTopupPreviewPolicy.ts')
	assert.match(policy, /const rawProvided = BigInt\(input\.usdcAmount\)/)
	assert.match(policy, /rawProvided <= input\.capE6/)
	assert.doesNotMatch(policy, /provided <= input\.capE6/)
})
