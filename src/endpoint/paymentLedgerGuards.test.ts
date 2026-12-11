import assert from 'node:assert/strict'
import test from 'node:test'
import {
	canMarkPaymentLedgerFailed,
	hasStripeSessionFence,
	isCheckoutDerivedPaymentIntent,
} from './paymentLedgerGuards.ts'

test('ledger failure writes require this request lease and no confirmed chain success', () => {
	assert.equal(canMarkPaymentLedgerFailed({
		claimedPaymentRef: 'ref',
		ledgerLeaseToken: 'lease',
		onChainConfirmed: false,
	}), true)
	assert.equal(canMarkPaymentLedgerFailed({
		claimedPaymentRef: 'ref',
		ledgerLeaseToken: undefined,
		onChainConfirmed: false,
	}), false)
	assert.equal(canMarkPaymentLedgerFailed({
		claimedPaymentRef: 'ref',
		ledgerLeaseToken: 'lease',
		onChainConfirmed: true,
	}), false)
})

test('stripe failure writes require a non-empty session fencing value', () => {
	assert.equal(hasStripeSessionFence('2026-12-11 05:00:00.123456+00'), true)
	assert.equal(hasStripeSessionFence(null), false)
	assert.equal(hasStripeSessionFence('  '), false)
})

test('Checkout derived PaymentIntents are routed through their Checkout session only', () => {
	assert.equal(isCheckoutDerivedPaymentIntent({ checkout_flow: '1' }), true)
	assert.equal(isCheckoutDerivedPaymentIntent({ checkout_flow: '0' }), false)
	assert.equal(isCheckoutDerivedPaymentIntent(undefined), false)
})
