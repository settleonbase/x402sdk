export function canMarkPaymentLedgerFailed(input: {
	claimedPaymentRef?: string
	ledgerLeaseToken?: string
	onChainConfirmed: boolean
}): boolean {
	return Boolean(input.claimedPaymentRef && input.ledgerLeaseToken) && !input.onChainConfirmed
}

export function hasStripeSessionFence(sessionClaimStartedAt: string | null | undefined): sessionClaimStartedAt is string {
	return typeof sessionClaimStartedAt === 'string' && sessionClaimStartedAt.trim().length > 0
}

export function isCheckoutDerivedPaymentIntent(metadata: { checkout_flow?: unknown } | null | undefined): boolean {
	return metadata?.checkout_flow === '1'
}

export function createStripeLeaseEnqueueGuard(
	paymentRef: string | undefined,
	leaseToken: string | undefined,
	stopHeartbeat: (paymentRef: string, leaseToken: string) => void,
) {
	let enqueued = false
	let finished = false
	return {
		markEnqueued() { enqueued = true },
		finish() {
			if (finished) return
			finished = true
			if (!enqueued && paymentRef && leaseToken) stopHeartbeat(paymentRef, leaseToken)
		},
	}
}

export async function persistStripeReceiptIndependently(input: {
	updateSession: () => Promise<unknown>
	updateLedger: () => Promise<unknown>
	warn: (stage: 'session' | 'ledger', error: unknown) => void
}): Promise<void> {
	try { await input.updateSession() } catch (error) { input.warn('session', error) }
	try { await input.updateLedger() } catch (error) { input.warn('ledger', error) }
}
