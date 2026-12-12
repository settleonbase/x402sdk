import assert from 'node:assert/strict'
import test from 'node:test'
import {
	readUsdcTopupPreviewLimits,
	usdcTopupPreviewAmountCheck,
	usdcTopupPreviewRouteFailure,
	usdcTopupPreviewUnavailable,
	USDC_TOPUP_PREVIEW_UNAVAILABLE_MESSAGE,
} from './usdcTopupPreviewPolicy.ts'

test('preview read failures return sanitized 503 for currency and limit reads', async () => {
	const currencyFailure = await readUsdcTopupPreviewLimits({
		readCurrency: async () => { throw new Error('secret currency backend detail') },
		readLimit: async () => ({ ok: true }),
	})
	const limitFailure = await readUsdcTopupPreviewLimits({
		readCurrency: async () => 'CAD',
		readLimit: async () => { throw new Error('secret limit backend detail') },
	})
	for (const result of [currencyFailure, limitFailure]) {
		assert.equal(result.success, false)
		if (result.success) continue
		assert.deepEqual(result.failure, usdcTopupPreviewUnavailable())
		assert.equal(result.failure.statusCode, 503)
		assert.equal(result.failure.errorCode, 'ORACLE_RATE_UNAVAILABLE')
		assert.equal(result.failure.error, USDC_TOPUP_PREVIEW_UNAVAILABLE_MESSAGE)
		assert.doesNotMatch(JSON.stringify(result.failure), /secret .* backend detail/)
	}
})

test('preview route failure preserves status and optional errorCode semantics', () => {
	assert.deepEqual(usdcTopupPreviewRouteFailure({ success: false, statusCode: 503, errorCode: 'ORACLE_RATE_UNAVAILABLE', error: 'retry' }), {
		statusCode: 503,
		body: { success: false, error: 'retry', errorCode: 'ORACLE_RATE_UNAVAILABLE' },
	})
	assert.deepEqual(usdcTopupPreviewRouteFailure({ success: false, error: 'bad request' }), {
		statusCode: 400,
		body: { success: false, error: 'bad request' },
	})
})

test('preview amount compares raw cap boundary before cent rounding', () => {
	const capE6 = 100_000_000n
	const base = { requiredMinUsdc6: '0', capE6 }
	assert.equal(usdcTopupPreviewAmountCheck({ ...base, usdcAmount: capE6.toString() }).ok, true)
	assert.equal(usdcTopupPreviewAmountCheck({ ...base, usdcAmount: (capE6 + 1n).toString() }).ok, false)
	assert.equal(usdcTopupPreviewAmountCheck({ ...base, usdcAmount: (capE6 + 4_999n).toString() }).ok, false)
})

test('preview amount returns rounded minimum and provided values on a valid range', () => {
	assert.deepEqual(usdcTopupPreviewAmountCheck({
		usdcAmount: '12345678',
		requiredMinUsdc6: '10004999',
		capE6: 20_000_000n,
	}), { ok: true, requiredMinUsdc6: '10000000', providedUsdc6: '12350000' })
})
