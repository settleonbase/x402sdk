/** Shared, side-effect-free top-up cap calculations. Amounts are E6; oracle rates are E18. */
export const CARD_TOPUP_USDC_CAP_E6 = 100_000_000_000n
export const CARD_TOPUP_USDC_CAP_UNITS = 100_000n
export const CARD_TOPUP_USDC_CAP_E18 = CARD_TOPUP_USDC_CAP_UNITS * 10n ** 18n
export const CARD_TOPUP_ORACLE_TTL_SEC = 10 * 60

export const CARD_CURRENCY_DECIMALS: Readonly<Record<string, number>> = Object.freeze({
	CAD: 2, USD: 2, JPY: 0, CNY: 2, USDC: 2, HKD: 2, EUR: 2, SGD: 2, TWD: 0,
})

export type CardTopupRateSnapshot = {
	timestamp?: unknown
	ratesE18?: unknown
}

export type CardTopupCap =
	| { ok: true; currency: string; decimals: number; rateE18: bigint; capMinor: bigint; capE6: bigint }
	| { ok: false; currency: string; errorCode: 'ORACLE_RATE_UNAVAILABLE' }

export type CardTopupValidation =
	| { ok: true; capE6: bigint; capSource: 'card_meta' | 'oracle_100k' | 'usdc_100k' }
	| { ok: false; errorCode: 'ORACLE_RATE_UNAVAILABLE' | 'TOPUP_LIMIT_EXCEEDED'; capE6?: bigint; capSource?: 'card_meta' | 'oracle_100k' | 'usdc_100k' }

export function parseCardTopupAmountToE6(value: unknown, currencyRaw: string): bigint | undefined {
	if (value == null || (typeof value !== 'string' && typeof value !== 'number')) return undefined
	if (typeof value === 'string' && value.trim() === '') return undefined
	const currency = currencyRaw.trim().toUpperCase()
	const decimals = CARD_CURRENCY_DECIMALS[currency]
	if (decimals == null) return undefined
	const raw = String(value).replace(/,/g, '').trim()
	if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw)) return undefined
	const [whole, fraction = ''] = raw.split('.')
	const normalizedFraction = fraction.replace(/0+$/, '')
	if (normalizedFraction.length > decimals) return undefined
	const minor = BigInt(whole) * 10n ** BigInt(decimals) + BigInt((normalizedFraction + '0'.repeat(decimals)).slice(0, decimals) || '0')
	return minor * 10n ** BigInt(6 - decimals)
}

export function resolveCardTopupCapForCurrency(
	currencyRaw: string,
	snapshot: CardTopupRateSnapshot,
	nowSec = Math.floor(Date.now() / 1000),
): CardTopupCap {
	const currency = currencyRaw.trim().toUpperCase()
	const decimals = CARD_CURRENCY_DECIMALS[currency]
	if (decimals == null) return { ok: false, currency, errorCode: 'ORACLE_RATE_UNAVAILABLE' }
	if (currency === 'USD' || currency === 'USDC') {
		const capMinor = CARD_TOPUP_USDC_CAP_UNITS * 10n ** BigInt(decimals)
		return { ok: true, currency, decimals, rateE18: 10n ** 18n, capMinor, capE6: CARD_TOPUP_USDC_CAP_E6 }
	}
	const ts = Number(snapshot.timestamp)
	const rates = snapshot.ratesE18 && typeof snapshot.ratesE18 === 'object'
		? snapshot.ratesE18 as Record<string, unknown>
		: undefined
	let rateE18: bigint
	try {
		if (!Number.isSafeInteger(ts) || ts <= 0 || nowSec < ts || nowSec - ts > CARD_TOPUP_ORACLE_TTL_SEC) {
			return { ok: false, currency, errorCode: 'ORACLE_RATE_UNAVAILABLE' }
		}
		const raw = rates?.[currency]
		if (raw == null || !/^[0-9]+$/.test(String(raw))) throw new Error('invalid rate')
		rateE18 = BigInt(String(raw))
	} catch {
		return { ok: false, currency, errorCode: 'ORACLE_RATE_UNAVAILABLE' }
	}
	if (rateE18 <= 0n) return { ok: false, currency, errorCode: 'ORACLE_RATE_UNAVAILABLE' }
  const capMinor = CARD_TOPUP_USDC_CAP_E18 * 10n ** BigInt(decimals) / rateE18
	const capE6 = capMinor * 10n ** BigInt(6 - decimals)
	if (capMinor <= 0n || capE6 <= 0n) return { ok: false, currency, errorCode: 'ORACLE_RATE_UNAVAILABLE' }
	return { ok: true, currency, decimals, rateE18, capMinor, capE6 }
}

/** The legacy exception is only for non-membership cards with the exact old default in card-currency units. */
export function isLegacyNonMembershipTopupDefault(input: {
	maximumTopupE6: bigint | undefined
	membershipFeeMode: boolean | null | undefined
}): boolean {
	return (input.membershipFeeMode === false || input.membershipFeeMode === undefined) && input.maximumTopupE6 === 50_000_000_000n
}

/** Prefer a determinate metadata mode; use the chain read when metadata cannot decide. */
export function resolveCardMembershipFeeMode(input: {
	metadata?: Record<string, unknown>
	metadataMembershipFeeMode?: boolean | null
	chainMembershipFeeMode?: boolean | null
}): boolean | null {
	const metadata = input.metadata ?? {}
	const tiers = Array.isArray(metadata.tiers) ? metadata.tiers as Array<Record<string, unknown>> : []
	const base = metadata.baseMembership != null && typeof metadata.baseMembership === 'object' && !Array.isArray(metadata.baseMembership)
		? metadata.baseMembership as Record<string, unknown>
		: undefined
	const parseFeeE6 = (row: Record<string, unknown>): bigint => {
		const rawE6 = row.membershipFeeE6
		if (rawE6 != null && String(rawE6).trim() !== '') {
			try {
				const feeE6 = BigInt(String(rawE6).replace(/,/g, '').trim())
				if (feeE6 >= 0n) return feeE6
			} catch { /* Match metadataTierMembershipFeeE6 by falling through to the human amount. */ }
		}
		const rawFee = row.membershipFee
		if (rawFee == null || String(rawFee).trim() === '') return 0n
		const amount = Number(String(rawFee).replace(/,/g, '').trim())
		return Number.isFinite(amount) && amount > 0 ? BigInt(Math.round(amount * 1_000_000)) : 0n
	}
	const hasActiveMembershipSchedule = (row: Record<string, unknown>): boolean => {
		const feeE6 = parseFeeE6(row)
		const durationKind = Number(row.membershipDurationKind ?? 0)
		return feeE6 > 0n || (feeE6 === 0n && Number.isInteger(durationKind) && durationKind >= 1 && durationKind <= 6)
	}
	const baseIsValid = base != null && hasActiveMembershipSchedule(base)
	const metadataHasMode = tiers.length > 0 || baseIsValid
	if (metadataHasMode) {
		if (input.metadataMembershipFeeMode != null) return input.metadataMembershipFeeMode
		return baseIsValid || tiers.some((tier) => tier != null && typeof tier === 'object' && hasActiveMembershipSchedule(tier))
	}
	return typeof input.chainMembershipFeeMode === 'boolean' ? input.chainMembershipFeeMode : null
}

/** Merge persisted metadata with the current request; request aliases override stale canonical keys. */
export function mergeCardTopupMetadata(existingRaw: unknown, requested: Record<string, unknown>): Record<string, unknown> {
	let existing: Record<string, unknown> = {}
	try {
		const parsed = typeof existingRaw === 'string' ? JSON.parse(existingRaw) : existingRaw
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			const root = parsed as Record<string, unknown>
			const nested = root.shareTokenMetadata
			existing = nested && typeof nested === 'object' && !Array.isArray(nested)
				? { ...root, ...(nested as Record<string, unknown>) }
				: root
		}
	} catch { existing = {} }
	const merged = { ...existing, ...requested }
	if (!('maximumTopup' in requested) && 'maxTopup' in requested) merged.maximumTopup = requested.maxTopup
	if (!('minimumTopup' in requested) && 'minTopup' in requested) merged.minimumTopup = requested.minTopup
	return merged
}

export function effectiveCardTopupCap(input: {
	currency: string
	snapshot: CardTopupRateSnapshot
	maximumTopupE6?: bigint
	minimumTopupE6?: bigint
	membershipFeeMode?: boolean | null
	nowSec?: number
}): CardTopupCap {
	const cap = resolveCardTopupCapForCurrency(input.currency, input.snapshot, input.nowSec)
	if (!cap.ok) return cap
	if (isLegacyNonMembershipTopupDefault({
		maximumTopupE6: input.maximumTopupE6,
		membershipFeeMode: input.membershipFeeMode,
	})) return cap
	return {
		...cap,
		capE6: input.maximumTopupE6 == null || input.maximumTopupE6 > cap.capE6 ? cap.capE6 : input.maximumTopupE6,
	}
}

export function validateCardTopupAmount(input: {
	currency: string
	amountFiat6: bigint
	snapshot: CardTopupRateSnapshot
	maximumTopupE6?: bigint
	minimumTopupE6?: bigint
	membershipFeeMode?: boolean | null
	nowSec?: number
}): CardTopupValidation {
	const cap = effectiveCardTopupCap(input)
	if (!cap.ok) return cap
	const baseCap = resolveCardTopupCapForCurrency(input.currency, input.snapshot, input.nowSec)
	if (!baseCap.ok) return baseCap
	const legacyException = isLegacyNonMembershipTopupDefault({ maximumTopupE6: input.maximumTopupE6, membershipFeeMode: input.membershipFeeMode })
	const capSource = !legacyException && input.maximumTopupE6 != null && cap.capE6 < baseCap.capE6
		? 'card_meta'
		: input.currency.toUpperCase() === 'USD' || input.currency.toUpperCase() === 'USDC' ? 'usdc_100k' : 'oracle_100k'
	if (input.amountFiat6 < 0n || input.amountFiat6 > cap.capE6) {
		return { ok: false, errorCode: 'TOPUP_LIMIT_EXCEEDED', capE6: cap.capE6, capSource }
	}
	return { ok: true, capE6: cap.capE6, capSource }
}

export function usdcCapFromCardTopupLimit(input: {
	currency: string
	snapshot: CardTopupRateSnapshot
	maximumTopupE6?: bigint
	minimumTopupE6?: bigint
	membershipFeeMode?: boolean | null
	nowSec?: number
}): CardTopupCap {
	const currency = input.currency.trim().toUpperCase()
	const cap = resolveCardTopupCapForCurrency(currency, input.snapshot, input.nowSec)
	if (!cap.ok) return cap
	if (input.maximumTopupE6 == null || isLegacyNonMembershipTopupDefault({
		maximumTopupE6: input.maximumTopupE6,
		membershipFeeMode: input.membershipFeeMode,
	})) {
		return { ...cap, capE6: CARD_TOPUP_USDC_CAP_E6 }
	}
	const cardMaximumUsdc6 = input.maximumTopupE6 * cap.rateE18 / (10n ** 18n)
	const usdcCapE6 = cardMaximumUsdc6 < CARD_TOPUP_USDC_CAP_E6 ? cardMaximumUsdc6 : CARD_TOPUP_USDC_CAP_E6
	return { ...cap, capE6: usdcCapE6 }
}

export function isVerifiedStripeTopupSnapshot(input: {
	kind: unknown
	verifiedAt: unknown
	verifiedAmountFiat6: unknown
	amountFiat6: unknown
	verifiedCurrency?: unknown
	currency?: unknown
}): boolean {
	if (input.kind !== 'topup' && input.kind !== 'membership') return false
	const verifiedAt = String(input.verifiedAt ?? '')
	const verifiedAmount = String(input.verifiedAmountFiat6 ?? '')
	const amount = String(input.amountFiat6 ?? '')
	const verifiedCurrency = String(input.verifiedCurrency ?? '').trim().toUpperCase()
	const currency = String(input.currency ?? '').trim().toUpperCase()
	return /^[1-9]\d{0,11}$/.test(verifiedAt) && /^\d+$/.test(verifiedAmount) &&
		/^\d+$/.test(amount) && verifiedAmount === amount && Boolean(currency) && verifiedCurrency === currency
}

export function stripeFulfillmentTopupDecision(input: {
	kind: unknown
	verifiedAt: unknown
	verifiedAmountFiat6: unknown
	amountFiat6: unknown
	dynamicCapExceeded: boolean
	verifiedCurrency?: unknown
	currency?: unknown
}): 'allow' | 'allow_with_drift_warning' | 'reject_without_refund' {
	if (!isVerifiedStripeTopupSnapshot(input)) return 'reject_without_refund'
	return input.dynamicCapExceeded ? 'allow_with_drift_warning' : 'allow'
}

export type CardTopupPolicyFailure = {
	ok: false
	errorCode: 'ORACLE_RATE_UNAVAILABLE' | 'TOPUP_LIMIT_EXCEEDED' | 'INVALID_TOPUP_LIMIT'
	statusCode: 400 | 503
}

/** Shared create/update card metadata policy; callers provide the already-resolved Oracle cap. */
export function cardTopupMetadataPolicy(input: {
	currency: string
	metadata: Record<string, unknown>
	oracleCapE6: bigint
	membershipFeeMode: boolean
	defaultMinimumE6?: bigint
}): { ok: true; minimumTopupE6?: bigint; maximumTopupE6?: bigint } | CardTopupPolicyFailure {
	const currency = input.currency.trim().toUpperCase()
	const minRawCandidate = input.metadata.minimumTopup ?? input.metadata.minTopup
	const maxRawCandidate = input.metadata.maximumTopup ?? input.metadata.maxTopup
	const minRaw = !input.membershipFeeMode && typeof minRawCandidate === 'string' && minRawCandidate.trim() === '' ? undefined : minRawCandidate
	const maxRaw = !input.membershipFeeMode && typeof maxRawCandidate === 'string' && maxRawCandidate.trim() === '' ? undefined : maxRawCandidate
	let minimumTopupE6 = minRaw == null ? undefined : parseCardTopupAmountToE6(minRaw, currency)
	let maximumTopupE6 = maxRaw == null ? undefined : parseCardTopupAmountToE6(maxRaw, currency)
	if ((minRaw != null && minimumTopupE6 == null) || (maxRaw != null && maximumTopupE6 == null)) {
		return { ok: false, errorCode: 'INVALID_TOPUP_LIMIT', statusCode: 400 }
	}
	if (!input.membershipFeeMode) {
		minimumTopupE6 = input.defaultMinimumE6
		maximumTopupE6 = input.oracleCapE6
	}
	if ((minimumTopupE6 != null && minimumTopupE6 > input.oracleCapE6) ||
		(maximumTopupE6 != null && maximumTopupE6 > input.oracleCapE6) ||
		(minimumTopupE6 != null && maximumTopupE6 != null && minimumTopupE6 > maximumTopupE6)) {
		return { ok: false, errorCode: 'TOPUP_LIMIT_EXCEEDED', statusCode: 400 }
	}
	return { ok: true, minimumTopupE6, maximumTopupE6 }
}

/** Update-card metadata policy using a live-format snapshot; stale Oracle is unavailable for non-USD/USDC. */
export function validateCardTopupMetadataPolicy(input: {
	currency: string
	metadata: Record<string, unknown>
	snapshot: CardTopupRateSnapshot
	nowSec?: number
}): CardTopupPolicyFailure | { ok: true; capE6: bigint } {
	const hasLimit = ['minimumTopup', 'maximumTopup', 'minTopup', 'maxTopup'].some((key) => key in input.metadata)
	if (!hasLimit) return { ok: true, capE6: CARD_TOPUP_USDC_CAP_E6 }
	const cap = resolveCardTopupCapForCurrency(input.currency, input.snapshot, input.nowSec)
	if (!cap.ok) return { ok: false, errorCode: 'ORACLE_RATE_UNAVAILABLE', statusCode: 503 }
	const result = cardTopupMetadataPolicy({
		currency: input.currency,
		metadata: input.metadata,
		oracleCapE6: cap.capE6,
		membershipFeeMode: true,
	})
	return result.ok ? { ok: true, capE6: cap.capE6 } : result
}

/** nfcTopupPreparePayload and direct NFC mint use the same fiat amount and allow free claims. */
export function nfcTopupLimitDecision(input: {
	currency: string
	amountFiat6: bigint
	snapshot: CardTopupRateSnapshot
	maximumTopupE6?: bigint
	membershipFeeMode?: boolean | null
	nowSec?: number
	membershipFeeFiat6?: bigint
}): CardTopupValidation {
	if (input.amountFiat6 === 0n && (input.membershipFeeFiat6 ?? 0n) === 0n) return { ok: true, capE6: CARD_TOPUP_USDC_CAP_E6, capSource: 'usdc_100k' }
	return validateCardTopupAmount(input)
}

export function shouldBypassDirectNfcMintLimit(input: { points6: bigint; membershipFeeFiat6?: bigint }): boolean {
	return input.points6 === 0n && (input.membershipFeeFiat6 ?? 0n) === 0n
}

/** Consumer purchase endpoints submit USDC6; apply both the global and per-card maximum. */
export function usdcTopupLimitDecision(input: {
	amountUsdc6: bigint | string
	currency: string
	snapshot: CardTopupRateSnapshot
	maximumTopupE6?: bigint
	membershipFeeMode?: boolean | null
	nowSec?: number
}): CardTopupValidation {
	let amountUsdc6: bigint
	try { amountUsdc6 = BigInt(input.amountUsdc6) } catch { return { ok: false, errorCode: 'TOPUP_LIMIT_EXCEEDED' } }
	if (amountUsdc6 > CARD_TOPUP_USDC_CAP_E6) {
		return { ok: false, errorCode: 'TOPUP_LIMIT_EXCEEDED', capE6: CARD_TOPUP_USDC_CAP_E6, capSource: 'usdc_100k' }
	}
	const cardCap = usdcCapFromCardTopupLimit(input)
	if (!cardCap.ok) return cardCap
	if (amountUsdc6 > cardCap.capE6) {
		return { ok: false, errorCode: 'TOPUP_LIMIT_EXCEEDED', capE6: cardCap.capE6, capSource: 'card_meta' }
	}
	return { ok: true, capE6: cardCap.capE6, capSource: cardCap.capE6 < CARD_TOPUP_USDC_CAP_E6 ? 'card_meta' : 'usdc_100k' }
}

/** Preserve legacy fallback only for unrelated quote failures; never forward known cap/oracle denials. */
export function shouldForwardPurchasingCardPrecheck(input: {
	success: boolean
	errorCode?: string
	error?: string
}): boolean {
	if (input.success) return true
	if (input.errorCode === 'TOPUP_LIMIT_EXCEEDED' || input.errorCode === 'ORACLE_RATE_UNAVAILABLE') return false
	return /unitPriceUSDC6|oracle not configured|quotePointsForUSDC|QuoteHelper/i.test(input.error ?? '')
}

/** Convert recognized Oracle/quote failures into explicit unavailable states before route fallback logic. */
export function purchasingCardPrecheckError(input: { error: string }): {
	errorCode?: 'ORACLE_RATE_UNAVAILABLE'
	statusCode?: 503
} {
	return /oracle|rate unavailable|quotePointsForUSDC|unitPriceUSDC6|QuoteHelper/i.test(input.error)
		? { errorCode: 'ORACLE_RATE_UNAVAILABLE', statusCode: 503 }
		: {}
}

/** Stripe top-up/membership creates must pass before create; charge is explicitly exempt. */
/** Validate Stripe's card-currency amount against a cap already resolved from the real card/Oracle read. */
export function stripeTopupOrderCapDecision(input: {
	kind: unknown
	amountFiat6: bigint | string
	capE6?: bigint
}): { ok: true; capSource: 'charge_exempt' | 'card_limit' } | CardTopupPolicyFailure {
	if (input.kind === 'charge') return { ok: true, capSource: 'charge_exempt' }
	if (input.capE6 == null) return { ok: false, errorCode: 'ORACLE_RATE_UNAVAILABLE', statusCode: 503 }
	let amountFiat6: bigint
	try { amountFiat6 = BigInt(input.amountFiat6) } catch { return { ok: false, errorCode: 'TOPUP_LIMIT_EXCEEDED', statusCode: 400 } }
	return amountFiat6 >= 0n && amountFiat6 <= input.capE6
		? { ok: true, capSource: 'card_limit' }
		: { ok: false, errorCode: 'TOPUP_LIMIT_EXCEEDED', statusCode: 400 }
}
