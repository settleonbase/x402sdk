import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
	classifyStripeFulfillmentPreflightError,
	STRIPE_TOPUP_REJECT_CODES,
} from './stripeTopupRejectCodes.ts'

globalThis.fetch = async () => {
	throw new Error('Network access is disabled in this test')
}

const stripeSource = readFileSync(new URL('./endpoint/merchantCardStripe.ts', import.meta.url), 'utf8')
const memberCardSource = readFileSync(new URL('./MemberCard.ts', import.meta.url), 'utf8')

function section(source: string, startMarker: string, endMarker?: string): string {
	const start = source.indexOf(startMarker)
	assert.notEqual(start, -1, `missing section start: ${startMarker}`)
	if (endMarker) {
		const end = source.indexOf(endMarker, start + startMarker.length)
		assert.notEqual(end, -1, `missing section end: ${endMarker}`)
		return source.slice(start, end)
	}

	const bodyMarker = source.indexOf('=> {', start + startMarker.length)
	assert.notEqual(bodyMarker, -1, `missing arrow body for: ${startMarker}`)
	const openBrace = bodyMarker + 3
	let depth = 0
	let quote: "'" | '"' | '`' | undefined
	let lineComment = false
	let blockComment = false
	let escaped = false
	for (let i = openBrace; i < source.length; i++) {
		const char = source[i]
		const next = source[i + 1]
		if (lineComment) {
			if (char === '\n') lineComment = false
			continue
		}
		if (blockComment) {
			if (char === '*' && next === '/') {
				blockComment = false
				i++
			}
			continue
		}
		if (quote) {
			if (escaped) escaped = false
			else if (char === '\\') escaped = true
			else if (char === quote) quote = undefined
			continue
		}
		if (char === '/' && next === '/') {
			lineComment = true
			i++
			continue
		}
		if (char === '/' && next === '*') {
			blockComment = true
			i++
			continue
		}
		if (char === "'" || char === '"' || char === '`') {
			quote = char
			continue
		}
		if (char === '{') depth++
		if (char === '}') {
			depth--
			if (depth === 0) return source.slice(start, i + 1)
		}
	}
	assert.fail(`unterminated section: ${startMarker}`)
}

function catchBody(fulfillmentSection: string): string {
	return section(fulfillmentSection, '} catch (error: any) {', '\n\t} finally {')
}

const checkoutFulfillment = section(
	stripeSource,
	'export async function fulfillMerchantCardStripeSession(',
	'/** Fulfill a paid PaymentIntent created by the Payment Element. */',
)
const paymentIntentFulfillment = section(
	stripeSource,
	'export async function fulfillMerchantCardStripePaymentIntent(',
	'/** Webhook dispatch target.',
)

test('classifies only explicit Stripe top-up reject codes as permanent rejects', () => {
	assert.deepEqual(STRIPE_TOPUP_REJECT_CODES, [
		'STRIPE_TOPUP_SNAPSHOT_REJECTED',
		'TOPUP_LIMIT_EXCEEDED',
		'INVALID_CARD_CURRENCY',
	])
	for (const errorCode of STRIPE_TOPUP_REJECT_CODES) {
		assert.equal(classifyStripeFulfillmentPreflightError({ errorCode }), 'reject')
	}
	assert.equal(classifyStripeFulfillmentPreflightError({ errorCode: 'ORACLE_RATE_UNAVAILABLE' }), 'retry')
	assert.equal(classifyStripeFulfillmentPreflightError({ errorCode: 'DATABASE_TEMPORARY_FAILURE' }), 'passthrough')
	assert.equal(classifyStripeFulfillmentPreflightError(new Error('no error code')), 'passthrough')
	assert.equal(classifyStripeFulfillmentPreflightError(null), 'passthrough')
})

test('both Stripe fulfillment catches classify preflight errors and omit the dead second decision', () => {
	assert.match(stripeSource, /import \{ classifyStripeFulfillmentPreflightError \} from '\.\.\/stripeTopupRejectCodes'/)
	for (const fulfillment of [checkoutFulfillment, paymentIntentFulfillment]) {
		const caught = catchBody(fulfillment)
		assert.match(caught, /classifyStripeFulfillmentPreflightError\(error\)/)
		assert.match(caught, /preflightDisposition === 'retry'/)
		assert.match(caught, /preflightDisposition === 'reject'/)
	}
	assert.doesNotMatch(stripeSource, /if\s*\(topupDecision\s*===\s*['"]reject_without_refund['"]\)/)
})

test('all five limit failure call sites supply explicit paths', () => {
	for (const path of [
		'nfcTopupPreparePayload',
		'nfcTopupValidateMintLimit',
		'purchasingCardPreCheck',
		'usdcTopupPreCheck',
	]) {
		const matchingLines = memberCardSource.split('\n').filter((line) =>
			line.includes('topupLimitFailure(') && line.includes(`'${path}'`),
		)
		if (path === 'purchasingCardPreCheck') assert.equal(matchingLines.length, 3)
		else if (path === 'nfcTopupPreparePayload') assert.equal(matchingLines.length, 2)
		else if (path === 'nfcTopupValidateMintLimit') assert.equal(matchingLines.length, 2)
		else assert.equal(matchingLines.length, 1, `expected one path-bearing call for ${path}`)
	}
})

test('REJECT logs cover create-card and Stripe order denials without refunds', () => {
	const createCard = section(memberCardSource, 'export const createCardPreCheck =')
	const metadataReject = section(createCard, 'if (!topupMetadataCheck.ok) {')
	const minimumReject = section(createCard, 'if (minTopupE6 != null && minTopupE6 <')
	assert.match(metadataReject, /\[topupLimit\]\[REJECT\]/)
	assert.match(minimumReject, /\[topupLimit\]\[REJECT\]/)
	const verifiedMetadata = section(stripeSource, 'async function verifiedStripeTopupMetadata(', '\nconst STRIPE_COUNTRY_CURRENCY')
	assert.match(verifiedMetadata, /\[topupLimit\]\[REJECT\]/)
	for (const fulfillment of [checkoutFulfillment, paymentIntentFulfillment]) {
		assert.doesNotMatch(fulfillment, /refunds\.create/)
	}
})

test('only the pre-claim reject branch marks fulfillment_failed', () => {
	for (const fulfillment of [checkoutFulfillment, paymentIntentFulfillment]) {
		const caught = catchBody(fulfillment)
		const rejectBranch = section(caught, "if (preflightDisposition === 'reject') {")
		const preClaimBranch = section(rejectBranch, 'if (!sessionClaimStartedAt) {')
		assert.match(preClaimBranch, /fulfillmentStatus:\s*'fulfillment_failed'/)
		const postClaimStart = caught.indexOf('if (hasStripeSessionFence(sessionClaimStartedAt)) {')
		const postClaimEnd = caught.indexOf('throw error', postClaimStart)
		assert.notEqual(postClaimStart, -1)
		assert.notEqual(postClaimEnd, -1)
		const postClaimBranch = caught.slice(postClaimStart, postClaimEnd)
		assert.doesNotMatch(postClaimBranch, /!sessionClaimStartedAt/)
		assert.doesNotMatch(postClaimBranch, /preflightDisposition/)
		const withoutRejectBranch = caught.replace(rejectBranch, '')
		assert.doesNotMatch(withoutRejectBranch, /if\s*\(!sessionClaimStartedAt\)[\s\S]{0,400}fulfillmentStatus:\s*'fulfillment_failed'/)
	}
})
