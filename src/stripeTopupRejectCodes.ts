export const STRIPE_TOPUP_REJECT_CODES = [
	'STRIPE_TOPUP_SNAPSHOT_REJECTED',
	'TOPUP_LIMIT_EXCEEDED',
	'INVALID_CARD_CURRENCY',
] as const

export function classifyStripeFulfillmentPreflightError(
	err: unknown,
): 'reject' | 'retry' | 'passthrough' {
	const errorCode =
		err && typeof err === 'object' && 'errorCode' in err && typeof err.errorCode === 'string'
			? err.errorCode
			: undefined
	if (errorCode === 'ORACLE_RATE_UNAVAILABLE') return 'retry'
	if (STRIPE_TOPUP_REJECT_CODES.includes(errorCode as (typeof STRIPE_TOPUP_REJECT_CODES)[number])) return 'reject'
	return 'passthrough'
}
