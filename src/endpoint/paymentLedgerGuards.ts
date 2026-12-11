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
