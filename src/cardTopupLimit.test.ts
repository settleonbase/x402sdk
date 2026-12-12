import assert from 'node:assert/strict'
import test from 'node:test'
import {
	CARD_TOPUP_USDC_CAP_E6,
	effectiveCardTopupCap,
	parseCardTopupAmountToE6,
	resolveCardTopupCapForCurrency,
	stripeFulfillmentTopupDecision,
	usdcCapFromCardTopupLimit,
	validateCardTopupAmount,
} from './cardTopupLimit.ts'

const originalFetch = globalThis.fetch
globalThis.fetch = (() => { throw new Error('network access is disabled in cardTopupLimit.test.ts') }) as typeof fetch
test.after(() => { globalThis.fetch = originalFetch })

const snapshot = (overrides: Record<string, unknown> = {}) => ({
	timestamp: 1_000,
	ratesE18: {
		CAD: '697663385788317769', JPY: '6205674675779356', CNY: '1000000000000000000',
		USDC: '1000000000000000000', HKD: '1000000000000000000', EUR: '1085128558200732396',
		SGD: '1000000000000000000', TWD: '30243982135605609',
	},
	...overrides,
})

test('E18 conversion uses floor and matches the four shared currency vectors', () => {
	const vectors = [
		['JPY', 16_114_283n], ['TWD', 3_306_442n], ['CAD', 14_333_559n], ['EUR', 9_215_497n],
	] as const
	for (const [currency, capMinor] of vectors) {
		const result = resolveCardTopupCapForCurrency(currency, snapshot(), 1_600)
		assert.equal(result.ok, true, currency)
		if (result.ok) assert.equal(result.capMinor, capMinor, currency)
	}
})

test('all nine currencies allow the exact cap and reject one minor unit above it', () => {
	const currencies = ['CAD', 'USD', 'JPY', 'CNY', 'USDC', 'HKD', 'EUR', 'SGD', 'TWD']
	for (const currency of currencies) {
		const cap = resolveCardTopupCapForCurrency(currency, snapshot({ timestamp: 1_000 }), 1_600)
		assert.equal(cap.ok, true, currency)
		if (!cap.ok) continue
		const minorE6 = 10n ** BigInt(6 - cap.decimals)
		assert.equal(validateCardTopupAmount({ currency, amountFiat6: cap.capE6, snapshot: snapshot(), nowSec: 1_600 }).ok, true, `${currency} exact`)
		assert.equal(validateCardTopupAmount({ currency, amountFiat6: cap.capE6 + minorE6, snapshot: snapshot(), nowSec: 1_600 }).ok, false, `${currency} + minor`)
	}
})

test('Oracle TTL boundary is inclusive; stale, clock rollback, missing and zero rates are unavailable', () => {
	assert.equal(resolveCardTopupCapForCurrency('CAD', snapshot(), 1_600).ok, true)
	assert.equal(resolveCardTopupCapForCurrency('CAD', snapshot(), 1_601).ok, false)
	assert.equal(resolveCardTopupCapForCurrency('CAD', snapshot(), 999).ok, false)
	assert.equal(resolveCardTopupCapForCurrency('CAD', { timestamp: 0, ratesE18: {} }, 1_000).ok, false)
	assert.equal(resolveCardTopupCapForCurrency('CAD', snapshot({ ratesE18: { CAD: '0' } }), 1_600).ok, false)
})

test('USD and USDC bypass a missing or stale Oracle but retain the 100,000 hard cap', () => {
	for (const currency of ['USD', 'USDC']) {
		for (const snap of [{ timestamp: 0 }, snapshot({ timestamp: 1 })]) {
			const cap = resolveCardTopupCapForCurrency(currency, snap, 10_000)
			assert.equal(cap.ok, true)
			assert.equal(validateCardTopupAmount({ currency, amountFiat6: CARD_TOPUP_USDC_CAP_E6, snapshot: snap, nowSec: 10_000 }).ok, true)
			assert.equal(validateCardTopupAmount({ currency, amountFiat6: CARD_TOPUP_USDC_CAP_E6 + 10_000n, snapshot: snap, nowSec: 10_000 }).ok, false)
		}
	}
	assert.equal(validateCardTopupAmount({ currency: 'USDC', amountFiat6: 100_000_000_001n, snapshot: { timestamp: 0 } }).ok, false)
})

test('legacy exception applies only to non-membership metadata exactly equal to 50,000', () => {
	const snap = snapshot()
	const oldNonMember = effectiveCardTopupCap({ currency: 'CAD', snapshot: snap, maximumTopupE6: 50_000_000_000n, membershipFeeMode: false, nowSec: 1_600 })
	const oldMember = effectiveCardTopupCap({ currency: 'CAD', snapshot: snap, maximumTopupE6: 50_000_000_000n, membershipFeeMode: true, nowSec: 1_600 })
	const oldMembershipFeeModeValue = effectiveCardTopupCap({ currency: 'CAD', snapshot: snap, maximumTopupE6: 67_567_000_000n, membershipFeeMode: true, nowSec: 1_600 })
	const below = effectiveCardTopupCap({ currency: 'CAD', snapshot: snap, maximumTopupE6: 49_999_000_000n, membershipFeeMode: false, nowSec: 1_600 })
	const above = effectiveCardTopupCap({ currency: 'CAD', snapshot: snap, maximumTopupE6: 50_001_000_000n, membershipFeeMode: false, nowSec: 1_600 })
	assert.equal(oldNonMember.ok && oldNonMember.capE6 > 50_000_000_000n, true)
	const oldCardUsdcCap = usdcCapFromCardTopupLimit({ currency: 'CAD', snapshot: snap, maximumTopupE6: 50_000_000_000n, membershipFeeMode: false, nowSec: 1_600 })
	assert.equal(oldCardUsdcCap.ok && oldCardUsdcCap.capE6, CARD_TOPUP_USDC_CAP_E6)
	assert.equal(oldMember.ok && oldMember.capE6, 50_000_000_000n)
	assert.equal(oldMembershipFeeModeValue.ok && oldMembershipFeeModeValue.capE6, 67_567_000_000n)
	assert.equal(below.ok && below.capE6, 49_999_000_000n)
	assert.equal(above.ok && above.capE6, 50_001_000_000n)
})

test('metadata parsing enforces currency precision and uses E6 integer values', () => {
	assert.equal(parseCardTopupAmountToE6('143335.59', 'CAD'), 143_335_590_000n)
	assert.equal(parseCardTopupAmountToE6('100.5', 'JPY'), undefined)
	assert.equal(parseCardTopupAmountToE6('100.123', 'CAD'), undefined)
	assert.equal(parseCardTopupAmountToE6('50,000', 'CAD'), 50_000_000_000n)
})

test('Stripe fulfillment allows a matching verified order with drift, but rejects missing or mismatched snapshots without refunds', () => {
	const valid = { kind: 'topup', verifiedAt: '1700000000', verifiedAmountFiat6: '12500000', amountFiat6: '12500000' }
	assert.equal(stripeFulfillmentTopupDecision({ ...valid, dynamicCapExceeded: true }), 'allow_with_drift_warning')
	assert.equal(stripeFulfillmentTopupDecision({ ...valid, dynamicCapExceeded: false }), 'allow')
	assert.equal(stripeFulfillmentTopupDecision({ ...valid, verifiedAt: '', dynamicCapExceeded: true }), 'reject_without_refund')
	assert.equal(stripeFulfillmentTopupDecision({ ...valid, verifiedAmountFiat6: '12500001', dynamicCapExceeded: false }), 'reject_without_refund')
	assert.equal(stripeFulfillmentTopupDecision({ ...valid, kind: 'charge', dynamicCapExceeded: false }), 'reject_without_refund')
})
