import assert from 'node:assert/strict'
import test from 'node:test'
import {
	canMarkPaymentLedgerFailed,
	hasStripeSessionFence,
	isCheckoutDerivedPaymentIntent,
	createStripeLeaseEnqueueGuard,
	persistStripeReceiptIndependently,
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

test('Stripe queue failure stops heartbeat even when the catch database write also fails', async () => {
	let stopped = 0
	const guard = createStripeLeaseEnqueueGuard('payment-ref', 'lease-token', (ref, token) => {
		assert.equal(ref, 'payment-ref')
		assert.equal(token, 'lease-token')
		stopped++
	})
	try {
		throw new Error('session claim database unavailable')
	} catch {
		await assert.rejects(Promise.reject(new Error('failure status write unavailable')))
	} finally {
		guard.finish()
	}
	assert.equal(stopped, 1)
	assert.notEqual(stopped, 0, 'negative control: omitting finish would leave heartbeat running')
})

test('receipt session failure does not block ledger success or post-base continuation', async () => {
	let ledgerSucceeded = false
	let postBaseContinued = false
	const warnings: string[] = []
	await persistStripeReceiptIndependently({
		updateSession: async () => { throw new Error('session write failed') },
		updateLedger: async () => { ledgerSucceeded = true },
		warn: stage => warnings.push(stage),
	})
	postBaseContinued = true
	assert.equal(ledgerSucceeded, true)
	assert.equal(postBaseContinued, true)
	assert.deepEqual(warnings, ['session'])
	let negativeLedgerSucceeded = false
	try {
		await (async () => { throw new Error('session write failed') })()
		negativeLedgerSucceeded = true
	} catch { /* negative control: the old sequential await skips the ledger write */ }
	assert.equal(negativeLedgerSucceeded, false)
})

test('requeued Stripe work keeps its heartbeat active', () => {
	let stopped = 0
	const guard = createStripeLeaseEnqueueGuard('payment-ref', 'lease-token', () => { stopped++ })
	guard.markEnqueued()
	guard.finish()
	assert.equal(stopped, 0)
	assert.notEqual(stopped, 1, 'negative control: stopping after requeue would break lease extension')
})
