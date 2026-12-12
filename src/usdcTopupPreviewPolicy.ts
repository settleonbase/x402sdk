/** Pure policy helpers shared by the USDC preview handler and its runtime tests. */

export const USDC_TOPUP_PREVIEW_UNAVAILABLE_MESSAGE = 'Card top-up limit could not be confirmed, please retry shortly.'

export type UsdcTopupPreviewFailure = {
	success: false
	statusCode?: number
	errorCode?: 'ORACLE_RATE_UNAVAILABLE'
	error: string
}

export function usdcTopupPreviewUnavailable(): UsdcTopupPreviewFailure {
	return {
		success: false,
		statusCode: 503,
		errorCode: 'ORACLE_RATE_UNAVAILABLE',
		error: USDC_TOPUP_PREVIEW_UNAVAILABLE_MESSAGE,
	}
}

export async function readUsdcTopupPreviewLimits<TLimit>(input: {
	readCurrency: () => Promise<string>
	readLimit: (currency: string) => Promise<TLimit>
}): Promise<
	| { success: true; currency: string; cardLimit: TLimit }
	| { success: false; failure: UsdcTopupPreviewFailure; reason: string }
> {
	try {
		const currency = await input.readCurrency()
		if (!currency) throw new Error('Unsupported card currency')
		return { success: true, currency, cardLimit: await input.readLimit(currency) }
	} catch (error) {
		const reason = error != null && typeof error === 'object' && 'name' in error && typeof error.name === 'string'
			? error.name
			: 'unknown'
		return { success: false, failure: usdcTopupPreviewUnavailable(), reason }
	}
}

const CENT_USDC6 = 10_000n
const ROUND_HALF_USDC6 = 5_000n

function roundUsdc6ToCents(value: bigint): bigint {
	return ((value + ROUND_HALF_USDC6) / CENT_USDC6) * CENT_USDC6
}

export function usdcTopupPreviewAmountCheck(input: {
	usdcAmount: string
	requiredMinUsdc6: string
	capE6: bigint
}): { ok: boolean; requiredMinUsdc6: string; providedUsdc6: string } {
	try {
		const rawProvided = BigInt(input.usdcAmount)
		const provided = roundUsdc6ToCents(rawProvided)
		const required = roundUsdc6ToCents(BigInt(input.requiredMinUsdc6))
		return {
			ok: provided >= required && rawProvided <= input.capE6,
			requiredMinUsdc6: required.toString(),
			providedUsdc6: provided.toString(),
		}
	} catch {
		return { ok: false, requiredMinUsdc6: input.requiredMinUsdc6, providedUsdc6: '0' }
	}
}

export function usdcTopupPreviewRouteFailure(preview: UsdcTopupPreviewFailure): {
	statusCode: number
	body: { success: false; error: string; errorCode?: string }
} {
	return {
		statusCode: preview.statusCode ?? 400,
		body: { success: false, error: preview.error, ...(preview.errorCode ? { errorCode: preview.errorCode } : {}) },
	}
}
