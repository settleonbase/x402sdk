import { readCardPrivateStore, bindFirstChargeStore } from '../db'
import Stripe from 'stripe'
import { ethers } from 'ethers'
import Colors from 'colors/safe'
import { logger } from '../logger'
import { getStripeBeamioClient, getStripeBeamioSecretKey } from './stripeBeamio'
import {
    claimMerchantCardStripeSession,
	createMerchantCardStripeSession,
	createMerchantCardStripeOAuthState,
	consumeMerchantCardStripeOAuthState,
	claimMerchantCardStripeEvent,
	getMerchantCardStripeSessionByBusinessKey,
	getMerchantCardStripeSessionCardAddress,
	getMerchantCardStripeSessionStatus,
	getMerchantCardStripeStatusFromDb,
	disconnectMerchantCardStripeAccount,
	disconnectMerchantCardStripeAccountWithAuthorization,
	setMerchantCardStripeTopupEnabledWithAuthorization,
    updateMerchantCardStripeAccount,
	updateMerchantCardStripeAccountById,
	updateMerchantCardStripeSession,
	claimPaymentLedger,
	updatePaymentLedger,
	releasePaymentLedgerLeaseForRetry,
	startPaymentLedgerLeaseHeartbeat,
	stopPaymentLedgerLeaseHeartbeat,
	getCardByAddress,
} from '../db'
import { canMarkPaymentLedgerFailed, createStripeLeaseEnqueueGuard, hasStripeSessionFence, isCheckoutDerivedPaymentIntent } from './paymentLedgerGuards'
import {
    executeForAdminPool,
    executeForAdminProcess,
    getStripeCardFulfillmentAdminAddresses,
    getStripeCardFulfillmentAdminAddress,
    nfcTopupPreparePayload,
    nfcTopupPreCheckAdminAirdropLimit,
    quoteUsdcDepositForCardFiat6,
    type NfcTopupMembershipFeeStage,
} from '../MemberCard'
import { providerForUserCardChain, resolveUserCardChain } from '../beamioUserCardChain'
import { cardTopupFiatLimitCheck } from '../MemberCard'
import { stripeTopupOrderCapDecision } from '../cardTopupLimit'
import { stripeFulfillmentTopupDecision } from '../cardTopupLimit'
import { classifyStripeFulfillmentPreflightError } from '../stripeTopupRejectCodes'
import { CONET_RPC_URL } from '../chainAddresses'
import { STATUS_CHAIN_READ_TIMEOUT_MS, elapsedMs, newStatusRid, runStatusStage, statusLog, statusErrorKind, withStatusTimeout } from './merchantCardStripeStatusSupport'
import {
	purchaseMerchantGiftRedeemPreCheck,
	purchaseMerchantGiftRedeemPool,
	kickPurchaseMerchantGiftRedeemProcess,
	type PurchaseMerchantGiftRedeemBody,
} from '../purchaseMerchantGiftRedeem'
import {
	exchangeStripeConnectOAuthCode,
	getStripeConnectClientId,
	getStripeConnectRedirectUri,
	getStripeBeamioPublishableKey,
} from './stripeBeamio'
import {
	buildMerchantCardStripeDisplayText,
	merchantNameFromCardMetadata,
	merchantNameFromStripeAccount,
	normalizeMerchantDisplayName,
} from './merchantCardStripeDisplay'

const APP_BASE_URL = 'https://beamio.ca'

function stripeTopupLogCard(cardAddress: string | undefined): string {
	return cardAddress && /^0x[0-9a-fA-F]{40}$/.test(cardAddress)
		? `${cardAddress.slice(0, 6)}…${cardAddress.slice(-4)}`
		: 'unknown'
}

function stripeTopupLogCurrency(currency: unknown): string {
	const normalized = String(currency ?? '').trim().toUpperCase()
	return /^[A-Z]{3,12}$/.test(normalized) ? normalized : 'unknown'
}

function stripeTopupLogAmount(amount6: unknown): string {
	const normalized = String(amount6 ?? '')
	return /^\d+$/.test(normalized) ? normalized : 'unknown'
}

export function buildStripeConnectOAuthAuthorizationUrl(params: {
	clientId: string
	state: string
	redirectUri: string
}): string {
	const query = new URLSearchParams({
		response_type: 'code',
		client_id: params.clientId,
		scope: 'read_write',
		state: params.state,
		redirect_uri: params.redirectUri,
	})
	return `https://connect.stripe.com/oauth/authorize?${query.toString()}`
}

export function merchantCardStripeCheckoutReturnUrls(params: {
	kind: string
	cardAddress: string
}): { successUrl: string; cancelUrl: string } {
	const isGift = params.kind === 'gift'
	return {
		successUrl: isGift
			? `${APP_BASE_URL}/gift/${params.cardAddress}?session_id={CHECKOUT_SESSION_ID}`
			: `${APP_BASE_URL}/app/#/stripe-payment-return?session_id={CHECKOUT_SESSION_ID}`,
		cancelUrl: isGift
			? `${APP_BASE_URL}/gift/${params.cardAddress}?cancelled=1&session_id={CHECKOUT_SESSION_ID}`
			: `${APP_BASE_URL}/app/#/stripe-payment-return?cancelled=1&session_id={CHECKOUT_SESSION_ID}`,
	}
}

function stripePaymentRef(providerRef: string): string {
	return ethers.keccak256(ethers.toUtf8Bytes(`beamio-stripe-payment:v1|${providerRef}`))
}

function stripeClient(): Stripe {
	const client = getStripeBeamioClient()
	if (!client) throw new Error('Stripe is not configured on server')
	return client
}

async function retrievePaymentIntentForMerchant(
	paymentIntentId: string,
): Promise<Stripe.PaymentIntent> {
	const stripe = stripeClient()
	try {
		return await stripe.paymentIntents.retrieve(paymentIntentId)
	} catch (platformError) {
		const cardAddress = await getMerchantCardStripeSessionCardAddress(paymentIntentId)
		if (!cardAddress) throw platformError
		const local = await getMerchantCardStripeStatusFromDb(cardAddress)
		if (!local?.stripeAccountId) throw platformError
		return stripe.paymentIntents.retrieve(paymentIntentId, {
			stripeAccount: local.stripeAccountId,
		})
	}
}

/**
 * Merchant name for the payer-facing Stripe page. Card metadata comes first
 * because it is the name the payer saw in Beamio; the connected Stripe
 * account's public name is the fallback. Returns '' when neither is set, and
 * never throws: a missing name must not block a payment.
 */
async function resolveMerchantCardStripeMerchantName(
	cardAddress: string,
	stripeAccountId: string,
): Promise<string> {
	try {
		const card = await getCardByAddress(cardAddress)
		const fromCard = normalizeMerchantDisplayName(merchantNameFromCardMetadata(card?.metadata))
		if (fromCard) return fromCard
	} catch (error: any) {
		logger(Colors.yellow(`[merchantCardStripe] card metadata name lookup failed for ${cardAddress}: ${error?.message ?? error}`))
	}
	try {
		const account = await stripeClient().accounts.retrieve(stripeAccountId)
		if (!('deleted' in account && account.deleted)) {
			return normalizeMerchantDisplayName(merchantNameFromStripeAccount(account))
		}
	} catch (error: any) {
		logger(Colors.yellow(`[merchantCardStripe] Stripe account name lookup failed for ${stripeAccountId}: ${error?.message ?? error}`))
	}
	return ''
}

function normalizeCardAddress(raw: string): string {
	if (!ethers.isAddress(raw)) throw new Error('Invalid cardAddress')
	return ethers.getAddress(raw)
}

function normalizeEoa(raw: string): string {
	if (!ethers.isAddress(raw)) throw new Error('Invalid buyerEoa')
	return ethers.getAddress(raw)
}

function stripeAmountFromFiat6(amountFiat6: string): number {
	if (!/^[0-9]+$/.test(amountFiat6) || BigInt(amountFiat6) <= 0n) {
		throw new Error('amountFiat6 must be a positive integer')
	}
	const value = BigInt(amountFiat6)
	if (value % 10_000n !== 0n) throw new Error('Stripe payments require a whole minor currency unit')
	const minor = value / 10_000n
	if (minor > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('amountFiat6 is too large')
	return Number(minor)
}

function normalizeStripeCurrency(raw: string): string {
	const currency = raw.trim().toLowerCase()
	if (!/^[a-z]{3}$/.test(currency)) throw new Error('Invalid currency')
	return currency
}

type StripeTopupGuardFailure = { success: false; error: string; errorCode: string; statusCode: number }
type StripeCreateResult<T> = T | StripeTopupGuardFailure

async function verifiedStripeTopupMetadata(params: {
	cardAddress: string
	amountFiat6: string
	currency: string
	kind: 'topup' | 'membership' | 'gift' | 'charge'
	giftTopupPrincipalE6?: string
}): Promise<{ success: true; metadata: Stripe.MetadataParam } | StripeTopupGuardFailure> {
	if (params.kind === 'charge') return { success: true, metadata: {} }
	const verifiedAmount = params.kind === 'gift' ? params.giftTopupPrincipalE6 : params.amountFiat6
	if (params.kind === 'gift' && !verifiedAmount) return { success: true, metadata: {} }
	if (!verifiedAmount || !/^\d+$/.test(String(verifiedAmount))) {
		return { success: false, error: 'Invalid top-up amount for limit verification', errorCode: 'INVALID_TOPUP_AMOUNT', statusCode: 400 }
	}
	const result = await cardTopupFiatLimitCheck({
		cardAddress: params.cardAddress,
		amountFiat6: BigInt(verifiedAmount),
		currency: params.currency,
	})
	if (!result.success) {
		if (result.errorCode !== 'ORACLE_RATE_UNAVAILABLE') {
			const reason = result.errorCode === 'INVALID_CARD_CURRENCY' ? 'invalid_currency' : 'exceeded'
			logger(Colors.yellow(`[topupLimit][REJECT] path=stripe_create card=${stripeTopupLogCard(params.cardAddress)} currency=${stripeTopupLogCurrency(params.currency)} amount6=${stripeTopupLogAmount(verifiedAmount)} effectiveCap6=unknown capSource=unavailable reason=${reason}`))
		}
		return { success: false, error: result.error, errorCode: result.errorCode, statusCode: result.statusCode }
	}
	const limitDecision = stripeTopupOrderCapDecision({ kind: params.kind, amountFiat6: BigInt(verifiedAmount), capE6: result.capE6 })
	if (!limitDecision.ok) {
		if (limitDecision.errorCode === 'TOPUP_LIMIT_EXCEEDED') {
			logger(Colors.yellow(`[topupLimit][REJECT] path=stripe_create card=${stripeTopupLogCard(params.cardAddress)} currency=${stripeTopupLogCurrency(params.currency)} amount6=${stripeTopupLogAmount(verifiedAmount)} effectiveCap6=${result.capE6.toString()} capSource=unavailable reason=exceeded`))
		}
		return { success: false, error: 'Stripe top-up amount exceeds the verified card limit', errorCode: limitDecision.errorCode, statusCode: limitDecision.statusCode }
	}
	return { success: true, metadata: {
		topup_limit_verified_at: String(Math.floor(Date.now() / 1000)),
		topup_limit_verified_amount_fiat6: String(verifiedAmount),
		topup_limit_verified_currency: params.currency.toUpperCase(),
	} }
}

const STRIPE_COUNTRY_CURRENCY: Record<string, string> = {
	AU: 'aud', AT: 'eur', BE: 'eur', CA: 'cad', CH: 'chf', DE: 'eur',
	DK: 'dkk', ES: 'eur', FI: 'eur', FR: 'eur', GB: 'gbp', HK: 'hkd',
	IE: 'eur', IT: 'eur', JP: 'jpy', LU: 'eur', MX: 'mxn', NL: 'eur',
	NO: 'nok', NZ: 'nzd', PL: 'pln', PT: 'eur', SE: 'sek', SG: 'sgd',
	US: 'usd',
}

function stripeTerminalCurrencyForCountry(country: string | null | undefined): string | null {
	return country ? STRIPE_COUNTRY_CURRENCY[country.trim().toUpperCase()] ?? null : null
}

type StripeBusinessAddress = {
	line1: string
	line2?: string
	city?: string
	state?: string
	postal_code?: string
	country: string
}

const CHARGE_ADDRESS_FIELDS = ['line1', 'city', 'state', 'postal_code', 'country'] as const
const CHARGE_ADDRESS_KEYS = [...CHARGE_ADDRESS_FIELDS].sort().join(',')
type ChargeAddress = Record<(typeof CHARGE_ADDRESS_FIELDS)[number], string> & { line2?: string }

function chargeFailure(errorCode: 'POS_LOCATION_UNVERIFIED' | 'POS_PAYMENT_CONFLICT' | 'POS_PAYMENT_UNRESOLVED'): never {
	throw Object.assign(new Error(errorCode), { statusCode: 409, errorCode })
}

function chargeFold(value: string): string {
	return value.normalize('NFC').trim().toLowerCase()
}

// Absent is allowed for legacy locations. A value naming another card is a conflict.
function cardAttribution(value: unknown, want: string): boolean {
	if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return false
	if (typeof value !== 'string' || normalizeCardAddress(value) !== want) chargeFailure('POS_LOCATION_UNVERIFIED')
	return true
}

function cardMetadata(metadata: unknown): unknown {
	if (metadata === undefined || metadata === null) return undefined
	if (typeof metadata !== 'object' || Array.isArray(metadata)) chargeFailure('POS_LOCATION_UNVERIFIED')
	return (metadata as Record<string, unknown>).card_address
}

// Only exact, non-placeholder values pass. The country must agree with the Connected Account.
function chargeAddressFrom(raw: Record<string, unknown>, country: string): ChargeAddress {
	const out = {} as ChargeAddress
	for (const field of CHARGE_ADDRESS_FIELDS) {
		const value = raw[field]
		if (typeof value !== 'string' || value.trim() === '' || chargeFold(value) === 'unknown') chargeFailure('POS_LOCATION_UNVERIFIED')
		out[field] = value.trim()
	}
	if (out.country !== country) chargeFailure('POS_LOCATION_UNVERIFIED')
	return out
}

// Connected Account business address. Null when absent or incomplete (no city, state or postal code).
function businessChargeAddress(account: Stripe.Account, country: string): ChargeAddress | null {
	const raw: unknown = account.company?.address ?? account.individual?.address ?? account.business_profile?.support_address ?? null
	if (raw !== null) {
		if (typeof raw !== 'object' || Array.isArray(raw)) chargeFailure('POS_LOCATION_UNVERIFIED')
		const supplied = raw as Record<string, unknown>
		for (const field of ['line1', 'line2', 'city', 'state', 'postal_code', 'country']) {
			if (supplied[field] !== undefined && supplied[field] !== null && typeof supplied[field] !== 'string') chargeFailure('POS_LOCATION_UNVERIFIED')
		}
		const suppliedCountry = typeof supplied.country === 'string' ? supplied.country.trim().toUpperCase() : ''
		if (suppliedCountry !== '' && account.country && suppliedCountry !== account.country.toUpperCase()) chargeFailure('POS_LOCATION_UNVERIFIED')
	}
	const address = readStripeBusinessAddress(account)
	if (!address || [address.city, address.state, address.postal_code].some((value) => !value || value.trim() === '')) return null
	const found = chargeAddressFrom({ line1: address.line1, city: address.city, state: address.state, postal_code: address.postal_code, country: address.country }, country)
	const line2 = address.line2?.trim()
	return line2 ? { ...found, line2 } : found
}

function sameChargeSite(site: unknown, want: ChargeAddress): boolean {
	if (!site || typeof site !== 'object') return false
	const record = site as Record<string, unknown>
	const siteLine2 = record.line2
	if (siteLine2 !== undefined && siteLine2 !== null && typeof siteLine2 !== 'string') return false
	if (want.line2?.trim() && (typeof siteLine2 !== 'string' || chargeFold(siteLine2) !== chargeFold(want.line2))) return false
	return CHARGE_ADDRESS_FIELDS.every((field) => {
		const value = record[field]
		if (typeof value !== 'string') return false
		return field === 'country' ? value === want.country : chargeFold(value) === chargeFold(want[field])
	})
}


// Fail closed on truncated pages, malformed entries, or more than one location.
function locationItems(list: unknown): Array<Record<string, unknown>> {
	const page = list as { object?: unknown; data?: unknown; has_more?: unknown } | null
	if (!page || page.object !== 'list' || page.has_more !== false || !Array.isArray(page.data) || page.data.length > 1) chargeFailure('POS_LOCATION_UNVERIFIED')
	const items = page.data as unknown[]
	if (items.some((item) => !item || typeof item !== 'object')) chargeFailure('POS_LOCATION_UNVERIFIED')
	return items as Array<Record<string, unknown>>
}

// Returns the location ID only if the location is live and not attributed to another card.
function liveLocationId(item: Record<string, unknown>, want: string): string {
	const id = typeof item.id === 'string' ? item.id : ''
	if (id === '' || id !== id.trim() || (item.deleted !== undefined && item.deleted !== false)) chargeFailure('POS_LOCATION_UNVERIFIED')
	cardAttribution(cardMetadata(item.metadata), want)
	return id
}

async function assertLiveChargeOwner(cardAddress: string, owner: string): Promise<void> {
	const expected = ethers.getAddress(owner)
	if (expected === ethers.ZeroAddress) chargeFailure('POS_LOCATION_UNVERIFIED')
	const card = new ethers.Contract(cardAddress, ['function owner() view returns (address)'], providerForUserCardChain(await resolveUserCardChain(cardAddress)))
	const live: unknown = await card.owner()
	if (typeof live !== 'string' || ethers.getAddress(live) !== expected) chargeFailure('POS_LOCATION_UNVERIFIED')
}

// Fresh first charge only. The scoped readback must show this exact ID, attribution and address before binding.
async function createFirstChargeLocation(stripe: Stripe, cardAddress: string, accountId: string, address: ChargeAddress, want: string): Promise<string> {
	const created = await stripe.terminal.locations.create(
		{ display_name: 'Beamio POS', address, metadata: { card_address: cardAddress } },
		{ stripeAccount: accountId, idempotencyKey: firstChargeIdempotencyKey(accountId, cardAddress), maxNetworkRetries: 0 },
	)
	const createdId = typeof created.id === 'string' ? created.id : ''
	if (createdId === '' || createdId !== createdId.trim()) chargeFailure('POS_LOCATION_UNVERIFIED')
	const readback = locationItems(await stripe.terminal.locations.list({ limit: 2 }, { stripeAccount: accountId }))
	const item = readback[0]
	if (
		readback.length !== 1 ||
		!item ||
		liveLocationId(item, want) !== createdId ||
		cardAttribution(cardMetadata(item.metadata), want) !== true ||
		!sameChargeSite(item.address, address)
	) chargeFailure('POS_LOCATION_UNVERIFIED')
	return createdId
}

// Shared resolver, run inside the DB binding. The DB owner must match the live owner and any private owner.
async function resolveChargeStore(
	stripe: Stripe,
	cardAddress: string,
	accountId: string,
	store: Awaited<ReturnType<typeof readCardPrivateStore>>,
	savedId: string | null,
	owner: string,
	missing: Error | undefined,
): Promise<string> {
	const want = normalizeCardAddress(cardAddress)
	const account = await stripe.accounts.retrieve(accountId)
	const deleted: unknown = 'deleted' in account ? account.deleted : undefined
	const country: unknown = account.country
	if (
		account.id !== accountId ||
		deleted === true ||
		account.charges_enabled !== true ||
		account.details_submitted !== true ||
		typeof country !== 'string' ||
		!/^[A-Z]{2}$/.test(country)
	) chargeFailure('POS_LOCATION_UNVERIFIED')
	cardAttribution(cardMetadata(account.metadata), want)
	await assertLiveChargeOwner(cardAddress, owner)
	let address: ChargeAddress | null = null
	if (store) {
		const raw: unknown = store.address
		if (
			typeof store.owner !== 'string' ||
			!Number.isSafeInteger(store.version) ||
			store.version <= 0 ||
			ethers.getAddress(store.owner) !== ethers.getAddress(owner) ||
			!raw ||
			typeof raw !== 'object' ||
			Object.keys(raw).sort().join(',') !== CHARGE_ADDRESS_KEYS
		) chargeFailure('POS_LOCATION_UNVERIFIED')
		address = chargeAddressFrom(raw as Record<string, unknown>, country)
	} else {
		address = businessChargeAddress(account, country)
	}
	const [item] = locationItems(await stripe.terminal.locations.list({ limit: 2 }, { stripeAccount: accountId }))
	if (item) {
		const id = liveLocationId(item, want)
		if (savedId !== null && id !== savedId) chargeFailure('POS_LOCATION_UNVERIFIED')
		if (!address) {
			if (missing) throw missing
			chargeFailure('POS_LOCATION_UNVERIFIED')
		}
		if (!sameChargeSite(item.address, address)) chargeFailure('POS_LOCATION_UNVERIFIED')
		return id
	}
	// A saved binding is never recreated, and an absent list is only creatable on a fresh charge.
	if (savedId !== null) chargeFailure('POS_LOCATION_UNVERIFIED')
	if (!address) {
		if (missing) throw missing
		chargeFailure('POS_LOCATION_UNVERIFIED')
	}
	return createFirstChargeLocation(stripe, cardAddress, accountId, address, want)
}

// Shared entry for first and saved charges. The DB lock performs the bind; the missing sentinel passes through by identity.
async function chargeStoreBinding(stripe: Stripe, cardAddress: string, accountId: string, savedId: string | null, allowAddressHint: boolean): Promise<string> {
	const missing = allowAddressHint ? new Error('POS_LOCATION_ADDRESS_HINT') : undefined
	try {
		const store = await readCardPrivateStore(cardAddress)
		return await bindFirstChargeStore(
			cardAddress,
			accountId,
			store,
			(owner) => resolveChargeStore(stripe, cardAddress, accountId, store, savedId, owner, missing),
			savedId,
			missing,
		)
	} catch (error) {
		if (missing && error === missing) {
			throw Object.assign(new Error('Please complete your store address on the Biz website.'), { statusCode: 409, errorCode: 'POS_LOCATION_REQUIRED' })
		}
		return chargeFailure('POS_LOCATION_UNVERIFIED')
	}
}

function firstChargeIdempotencyKey(accountId: string, cardAddress: string): string {
	return `beamio-pos-location-v1:${ethers.id(`${accountId}|${cardAddress.toLowerCase()}`)}`
}

// A saved card binding is required. An empty list is not evidence of first use.
async function requireChargeLocation(stripe: Stripe, cardAddress: string, accountId: string, savedId: string | null, allowAddressHint = false): Promise<string> {
	if (typeof savedId !== 'string' || savedId.trim() === '' || savedId !== savedId.trim()) chargeFailure('POS_LOCATION_UNVERIFIED')
	return chargeStoreBinding(stripe, cardAddress, accountId, savedId, allowAddressHint === true)
}

// Fresh first charge only: no saved ID, so the DB may bind the verified or newly created store.
async function firstChargeLocation(stripe: Stripe, cardAddress: string, accountId: string): Promise<string> {
	return chargeStoreBinding(stripe, cardAddress, accountId, null, true)
}
type ChargeKeyRow = NonNullable<Awaited<ReturnType<typeof getMerchantCardStripeSessionByBusinessKey>>>

async function loadChargeIntent(
	stripe: Stripe, accountId: string, row: ChargeKeyRow, params: MerchantCardStripeTerminalPaymentParams,
): Promise<Stripe.PaymentIntent> {
	if (!row.paymentIntentId || row.sessionId !== row.paymentIntentId || row.fulfillmentStatus !== 'payment_pending') {
		return chargeFailure('POS_PAYMENT_UNRESOLVED')
	}
	const boundCard = await getMerchantCardStripeSessionCardAddress(row.sessionId)
		.catch(() => chargeFailure('POS_PAYMENT_UNRESOLVED'))
	if (!boundCard || !ethers.isAddress(boundCard) || normalizeCardAddress(boundCard) !== normalizeCardAddress(params.cardAddress)) {
		return chargeFailure('POS_PAYMENT_CONFLICT')
	}
	const intent = await stripe.paymentIntents.retrieve(row.paymentIntentId, { stripeAccount: accountId })
		.catch(() => chargeFailure('POS_PAYMENT_UNRESOLVED'))
	if (intent?.id !== row.paymentIntentId) return chargeFailure('POS_PAYMENT_CONFLICT')
	return intent
}

function validateChargeIntent(
	intent: Stripe.PaymentIntent, params: MerchantCardStripeTerminalPaymentParams, locationId: string,
): void {
	if (!intent?.id || !intent.client_secret || intent.status !== 'requires_payment_method' ||
		intent.amount_received !== 0 || intent.payment_method !== null || intent.latest_charge !== null ||
		intent.last_payment_error !== null) return chargeFailure('POS_PAYMENT_UNRESOLVED')
	const m = intent.metadata
	if (!m?.terminal_location_id) return chargeFailure('POS_PAYMENT_UNRESOLVED')
	if (m.product !== 'merchantCardStripe' || m.payment_mode !== 'terminal' || m.kind !== 'charge' ||
		m.terminal_location_id !== locationId || m.card_address !== normalizeCardAddress(params.cardAddress) ||
		m.buyer_eoa !== normalizeEoa(params.buyerEoa) || m.pos_admin_eoa !== params.posAdmin ||
		m.amount_fiat6 !== params.amountFiat6 || m.currency !== params.currency.trim().toUpperCase() ||
		!Array.isArray(intent.payment_method_types) || !intent.payment_method_types.includes('card_present') ||
		typeof intent.currency !== 'string' ||
		m.charge_currency !== intent.currency.toUpperCase() ||
		!Number.isSafeInteger(intent.amount) || intent.amount <= 0 ||
		!/^\d+$/.test(m.charge_amount_fiat6) || BigInt(m.charge_amount_fiat6) !== BigInt(intent.amount) * 10_000n) {
		return chargeFailure('POS_PAYMENT_CONFLICT')
	}
}

function readStripeBusinessAddress(account: Stripe.Account): StripeBusinessAddress | null {
	const address =
		account.company?.address ??
		account.individual?.address ??
		account.business_profile?.support_address ??
		null
	if (!address?.line1 || !account.country) return null
	return {
		line1: address.line1,
		...(address.line2 ? { line2: address.line2 } : {}),
		...(address.city ? { city: address.city } : {}),
		...(address.state ? { state: address.state } : {}),
		...(address.postal_code ? { postal_code: address.postal_code } : {}),
		country: account.country.toUpperCase(),
	}
}

function giftStripeMetadata(params: {
	kind: string
	giftPaymentMode?: string
	redeemHash?: string
	giftMembershipFeeE6?: string
	giftTopupPrincipalE6?: string
	giftRedeemValidAfter?: string
	giftRedeemValidBefore?: string
	ptUserSignature?: string
	ptNonce?: string
	ptValidAfter?: string
	ptValidBefore?: string
	ptPayerAccount?: string
	ptMembershipFeeE6?: string
	ptTopupPrincipalE6?: string
	ptSameStoreBurn13?: string
	ptPeerLegs?: unknown
}): Stripe.MetadataParam {
	if (params.kind !== 'gift') return {}
	if (!params.redeemHash || !ethers.isHexString(params.redeemHash, 32)) {
		throw new Error('Gift Stripe checkout requires redeemHash')
	}
	if (params.giftPaymentMode === 'stripe') {
		return {
			gift_payment_mode: 'stripe',
			redeem_hash: params.redeemHash,
			gift_membership_fee_e6: params.giftMembershipFeeE6 ?? '0',
			gift_topup_principal_e6: params.giftTopupPrincipalE6 ?? '0',
			gift_redeem_valid_after: params.giftRedeemValidAfter ?? '0',
			gift_redeem_valid_before: params.giftRedeemValidBefore ?? String(Math.floor(Date.now() / 1000) + 365 * 24 * 3600),
		}
	}
	if (!params.ptUserSignature || !params.ptNonce || !params.ptPayerAccount) {
		throw new Error('Gift Stripe checkout requires Reward PT authorization')
	}
	return {
		redeem_hash: params.redeemHash,
		pt_user_signature: params.ptUserSignature,
		pt_nonce: params.ptNonce,
		pt_valid_after: params.ptValidAfter ?? '0',
		pt_valid_before: params.ptValidBefore ?? '0',
		pt_payer_account: params.ptPayerAccount,
		pt_membership_fee_e6: params.ptMembershipFeeE6 ?? '0',
		pt_topup_principal_e6: params.ptTopupPrincipalE6 ?? '0',
		pt_same_store_burn13: params.ptSameStoreBurn13 ?? '0',
		pt_peer_legs_json: JSON.stringify(params.ptPeerLegs ?? []),
	}
}

/**
 * Stripe payment success must never enqueue a mint that is guaranteed to
 * revert with UC_AdminAirdropLimitExceeded. This check intentionally covers
 * every configured signer: the worker may acquire any currently-free signer.
 */
async function assertStripeFulfillmentAdminLimits(
	cardAddress: string,
	pointsCredit6: string,
): Promise<void> {
	const points6 = BigInt(pointsCredit6)
	if (points6 <= 0n) return
	const admins = getStripeCardFulfillmentAdminAddresses()
	if (admins.length === 0) {
		throw new Error('Stripe fulfillment admin pool is empty')
	}
	for (const admin of admins) {
		const check = await nfcTopupPreCheckAdminAirdropLimit(cardAddress, admin, points6)
		if (!check.success) {
			throw new Error(
				`Stripe fulfillment admin ${admin} is not authorized for this top-up: ${check.error ?? 'admin airdrop limit check failed'}`,
			)
		}
	}
}

export function buildMerchantCardStripeDisconnectMessage(params: {
	cardAddress: string
	merchantEoa: string
	deadline: number
	nonce: string
}): string {
	return [
		'Beamio Merchant Card Stripe Disconnect',
		`Card: ${normalizeCardAddress(params.cardAddress).toLowerCase()}`,
		`Merchant: ${normalizeEoa(params.merchantEoa).toLowerCase()}`,
		`Deadline: ${params.deadline}`,
		`Nonce: ${params.nonce.toLowerCase()}`,
	].join('\n')
}

export function buildMerchantCardStripeTopupEnabledMessage(params: {
	cardAddress: string
	merchantEoa: string
	deadline: number
	nonce: string
	topupEnabled: boolean
}): string {
	return [
		'Beamio Merchant Card Stripe Top-up Availability',
		`Card: ${normalizeCardAddress(params.cardAddress).toLowerCase()}`,
		`Merchant: ${normalizeEoa(params.merchantEoa).toLowerCase()}`,
		`Top-up enabled: ${params.topupEnabled ? 'true' : 'false'}`,
		`Deadline: ${params.deadline}`,
		`Nonce: ${params.nonce.toLowerCase()}`,
	].join('\n')
}

export function buildMerchantCardStripeOAuthConnectMessage(params: {
	cardAddress: string
	merchantEoa: string
	deadline: number
	nonce: string
}): string {
	return [
		'Beamio Merchant Card Stripe OAuth Connect',
		`Card: ${normalizeCardAddress(params.cardAddress).toLowerCase()}`,
		`Merchant: ${normalizeEoa(params.merchantEoa).toLowerCase()}`,
		`Deadline: ${params.deadline}`,
		`Nonce: ${params.nonce.toLowerCase()}`,
	].join('\n')
}

/**
 * Runs only after Cluster verifies the owner signature. This removes Beamio's
 * local mapping and OAuth credentials; it does not close or delete the
 * merchant's Stripe Connected Account.
 */
export async function disconnectMerchantCardStripeAccountForOwner(params: {
	cardAddress: string
	merchantEoa: string
	deadline: number
	nonce: string
}): Promise<{ cardAddress: string; disconnected: true }> {
	const outcome = await disconnectMerchantCardStripeAccountWithAuthorization({
		nonce: params.nonce,
		cardAddress: params.cardAddress,
		merchantEoa: params.merchantEoa,
		expiresAt: new Date(params.deadline * 1000),
	})
	if (outcome === 'authorization_used') {
		throw new Error('This Stripe disconnect authorization has already been used')
	}
	if (outcome === 'not_connected') {
		throw new Error('No Stripe account is currently connected to this merchant card')
	}
	return { cardAddress: normalizeCardAddress(params.cardAddress), disconnected: true }
}

/** Runs only after Cluster verifies the signed owner authorization. */
export async function setMerchantCardStripeTopupEnabledForOwner(params: {
	cardAddress: string
	merchantEoa: string
	deadline: number
	nonce: string
	topupEnabled: boolean
}): Promise<{ cardAddress: string; topupEnabled: boolean }> {
	const outcome = await setMerchantCardStripeTopupEnabledWithAuthorization({
		nonce: params.nonce,
		cardAddress: params.cardAddress,
		merchantEoa: params.merchantEoa,
		expiresAt: new Date(params.deadline * 1000),
		topupEnabled: params.topupEnabled,
	})
	if (outcome === 'authorization_used') {
		throw new Error('This Stripe top-up authorization has already been used')
	}
	if (outcome === 'not_connected') {
		throw new Error('No Stripe account is currently connected to this merchant card')
	}
	if (params.topupEnabled) {
		const local = await getMerchantCardStripeStatusFromDb(params.cardAddress)
		if (local?.stripeAccountId) {
			const account = await stripeClient().accounts.retrieve(local.stripeAccountId)
			if ('deleted' in account && account.deleted) {
				throw new Error('Connected Stripe account was deleted')
			}
			const address = readStripeBusinessAddress(account)
			if (!address) {
				throw new Error('Stripe Connected Account address is required before enabling Tap to Pay.')
			}
			await updateMerchantCardStripeAccount({
				cardAddress: params.cardAddress,
				stripeAccountId: local.stripeAccountId,
				chargesEnabled: account.charges_enabled === true,
				detailsSubmitted: account.details_submitted === true,
				stripeBusinessAddress: address,
			})
		}
	}
	return {
		cardAddress: normalizeCardAddress(params.cardAddress),
		topupEnabled: params.topupEnabled,
	}
}

export async function createMerchantCardStripeAccountLink(cardAddressRaw: string): Promise<{
	stripeAccountId: string
	url: string
	fulfillmentAdmin: string
	fulfillmentAdmins: string[]
}> {
	const cardAddress = normalizeCardAddress(cardAddressRaw)
	const fulfillmentAdmins = getStripeCardFulfillmentAdminAddresses()
	const fulfillmentAdmin = fulfillmentAdmins[0] ?? null
	if (!fulfillmentAdmin) throw new Error('Stripe card fulfillment admin pool is not configured')
	const existing = await getMerchantCardStripeStatusFromDb(cardAddress)
	const stripe = stripeClient()
	if (existing?.stripeAccountId) {
		throw new Error('Merchant already has a Stripe account connected. Use OAuth reconnect if needed.')
	}
	throw new Error('Express Account Link is deprecated. Use Stripe OAuth Connect.')
}

/** Starts Stripe OAuth Connect for an existing merchant Stripe account. */
export async function createMerchantCardStripeOAuthUrl(params: {
	cardAddress: string
	merchantEoa: string
	deadline: number
	nonce: string
}): Promise<{ url: string; state: string; fulfillmentAdmin: string; fulfillmentAdmins: string[] }> {
	const cardAddress = normalizeCardAddress(params.cardAddress)
	const merchantEoa = normalizeEoa(params.merchantEoa)
	const fulfillmentAdmins = getStripeCardFulfillmentAdminAddresses()
	const fulfillmentAdmin = fulfillmentAdmins[0] ?? null
	const clientId = getStripeConnectClientId()
	if (!fulfillmentAdmin || fulfillmentAdmins.length === 0) {
		throw new Error('Stripe card fulfillment admin pool is not configured')
	}
	if (!clientId) throw new Error('Stripe Connect OAuth is not configured on server')
	const existing = await getMerchantCardStripeStatusFromDb(cardAddress)
	if (existing?.stripeAccountId) {
		throw new Error('Merchant Stripe account is already connected')
	}
	const state = ethers.hexlify(ethers.randomBytes(32))
	const authorizationStored = await createMerchantCardStripeOAuthState({
		state,
		cardAddress,
		merchantEoa,
		authorizationNonce: params.nonce,
		expiresAt: new Date(Date.now() + 10 * 60 * 1000),
	})
	if (!authorizationStored) throw new Error('This Stripe connection authorization has already been used')
	return {
		url: buildStripeConnectOAuthAuthorizationUrl({
			clientId,
			state,
			redirectUri: getStripeConnectRedirectUri(),
		}),
		state,
		fulfillmentAdmin,
		fulfillmentAdmins,
	}
}

/** Exchanges a one-time OAuth code and binds the returned connected account to the card. */
export async function completeMerchantCardStripeOAuth(params: {
	state: string
	code: string
}): Promise<{
	cardAddress: string
	stripeAccountId: string
	merchantEoa: string
	topupEnabled: boolean
	adminLimitAuthorizationRequired: string[]
	adminNotOnCard: string[]
}> {
	if (!/^0x[0-9a-fA-F]{64}$/.test(params.state)) throw new Error('Invalid OAuth state')
	if (!params.code || params.code.length > 2048) throw new Error('Invalid OAuth code')
	const state = await consumeMerchantCardStripeOAuthState(params.state)
	if (!state) throw new Error('OAuth state is invalid, expired, or already used')
	const token = await exchangeStripeConnectOAuthCode(params.code)
	if (!token.stripe_user_id) throw new Error('Stripe OAuth did not return a connected account')
	const account = await stripeClient().accounts.retrieve(token.stripe_user_id)
	if ('deleted' in account && account.deleted) throw new Error('Connected Stripe account was deleted')
	const fulfillmentAdmins = getStripeCardFulfillmentAdminAddresses()
	let adminLimitStatus: Awaited<ReturnType<typeof getMerchantCardStripeAdminLimitStatus>>
	try {
		adminLimitStatus = await getMerchantCardStripeAdminLimitStatus({
			cardAddress: state.cardAddress,
			adminAddresses: fulfillmentAdmins,
		})
	} catch (error: any) {
		logger(Colors.yellow(`[merchantCardStripe] unable to verify fulfillment admin allowances after OAuth: ${error?.message ?? error}`))
		// Keep Stripe top-up disabled until the owner explicitly repairs the
		// allowances and the status endpoint can verify them.
		adminLimitStatus = {
			cardAddress: state.cardAddress,
			admins: [],
			zeroLimitAdmins: fulfillmentAdmins,
			nonCardAdmins: [],
		}
	}
	await updateMerchantCardStripeAccount({
		cardAddress: state.cardAddress,
		stripeAccountId: token.stripe_user_id,
		chargesEnabled: account.charges_enabled === true,
		detailsSubmitted: account.details_submitted === true,
		stripeFulfillmentAdmin: fulfillmentAdmins[0] ?? null,
		stripeFulfillmentAdmins: fulfillmentAdmins,
		stripeAccessToken: token.access_token ?? null,
		stripeRefreshToken: token.refresh_token ?? null,
		stripeOauthScope: token.scope ?? null,
		stripeBusinessAddress: readStripeBusinessAddress(account),
		// Do not enable checkout until every configured Beamio fulfillment admin
		// has a non-zero on-chain allowance. Changing that allowance requires a
		// separate card-owner executeForOwner authorization.
		stripeTopupEnabled: adminLimitStatus.zeroLimitAdmins.length === 0 && adminLimitStatus.nonCardAdmins.length === 0,
	})
	return {
		cardAddress: state.cardAddress,
		stripeAccountId: token.stripe_user_id,
		merchantEoa: state.merchantEoa,
		topupEnabled: adminLimitStatus.zeroLimitAdmins.length === 0 && adminLimitStatus.nonCardAdmins.length === 0,
		adminLimitAuthorizationRequired: adminLimitStatus.zeroLimitAdmins,
		adminNotOnCard: adminLimitStatus.nonCardAdmins,
	}
}

export type MerchantCardStripeAdminLimitStatus = {
	admin: string
	isCardAdmin: boolean
	limit: string
	usedFromClear: string
	unlimited: boolean
	requiresOwnerAuthorization: boolean
}

/**
 * Reads the current CoNET card governance state for the server's Stripe
 * fulfillment admins. This is deliberately read-only: only the card owner
 * may authorize setAdminAirdropLimit through executeForOwner.
 */
export async function getMerchantCardStripeAdminLimitStatus(params: {
	cardAddress: string
	adminAddresses?: string[]
}): Promise<{
	cardAddress: string
	admins: MerchantCardStripeAdminLimitStatus[]
	zeroLimitAdmins: string[]
	nonCardAdmins: string[]
}> {
	const cardAddress = normalizeCardAddress(params.cardAddress)
	const addresses = (params.adminAddresses ?? getStripeCardFulfillmentAdminAddresses())
		.map(normalizeEoa)
		.filter((address, index, all) => all.findIndex((candidate) => candidate.toLowerCase() === address.toLowerCase()) === index)
	const provider = providerForUserCardChain(await resolveUserCardChain(cardAddress))
	const card = new ethers.Contract(cardAddress, [
		'function getAdminAirdropLimit(address) view returns (tuple(address admin, address parent, uint256 limit, uint256 usedFromClear, uint256 remainingAvailable, bool unlimited))',
	], provider)
	const admins: MerchantCardStripeAdminLimitStatus[] = []
	for (const adminAddress of addresses) {
		const row = await card.getAdminAirdropLimit(adminAddress)
		const admin = ethers.getAddress(String(row.admin))
		const limit = BigInt(row.limit)
		const usedFromClear = BigInt(row.usedFromClear)
		// The governance view marks only the card owner as `unlimited=true`.
		// Delegated Beamio fulfillment admins receive the effective unlimited
		// allowance as the uint256 max sentinel via adminManagerBatch.
		const unlimited = Boolean(row.unlimited) || limit === ethers.MaxUint256
		const isCardAdmin = admin !== ethers.ZeroAddress
		admins.push({
			admin: adminAddress,
			isCardAdmin,
			limit: limit.toString(),
			usedFromClear: usedFromClear.toString(),
			unlimited,
			requiresOwnerAuthorization: isCardAdmin && !unlimited && limit === 0n,
		})
	}
	return {
		cardAddress,
		admins,
		zeroLimitAdmins: admins
			.filter((entry) => entry.requiresOwnerAuthorization)
			.map((entry) => entry.admin),
		nonCardAdmins: admins
			.filter((entry) => !entry.isCardAdmin)
			.map((entry) => entry.admin),
	}
}

async function openMerchantCardStatusContract(cardAddress: string): Promise<ethers.Contract> {
	const provider = providerForUserCardChain(await resolveUserCardChain(cardAddress))
	return new ethers.Contract(cardAddress, [
		'function getAdminAirdropLimit(address) view returns (tuple(address admin, address parent, uint256 limit, uint256 usedFromClear, uint256 remainingAvailable, bool unlimited))',
	], provider)
}

function merchantCardStripeStatusAdminLimitEntry(adminAddress: string, row: any): MerchantCardStripeAdminLimitStatus {
	const admin = ethers.getAddress(String(row.admin))
	const limit = BigInt(row.limit)
	const usedFromClear = BigInt(row.usedFromClear)
	// Same mapping as getMerchantCardStripeAdminLimitStatus: the governance view
	// marks only the card owner as `unlimited=true`; delegated admins carry the
	// uint256 max sentinel.
	const unlimited = Boolean(row.unlimited) || limit === ethers.MaxUint256
	const isCardAdmin = admin !== ethers.ZeroAddress
	return {
		admin: adminAddress,
		isCardAdmin,
		limit: limit.toString(),
		usedFromClear: usedFromClear.toString(),
		unlimited,
		requiresOwnerAuthorization: isCardAdmin && !unlimited && limit === 0n,
	}
}

/**
 * Status-only read of the admin allowances on the card. Each on-chain step has
 * its own time limit. A failed or late read marks that admin as unknown: it is
 * never reported as zero or as absent from the card, and it does not fail the
 * whole status call.
 */
async function readMerchantCardStripeStatusAdminLimits(params: {
	cardAddress: string
	adminAddresses: string[]
	rid: string
	timeoutMs: number
}): Promise<{
	admins: MerchantCardStripeAdminLimitStatus[]
	unknownAdmins: string[]
	zeroLimitAdmins: string[]
	nonCardAdmins: string[]
}> {
	const addresses = params.adminAddresses
		.map(normalizeEoa)
		.filter((address, index, all) => all.findIndex((candidate) => candidate.toLowerCase() === address.toLowerCase()) === index)
	let card: ethers.Contract
	try {
		card = await runStatusStage(params.rid, 'chain_getcode', () =>
			withStatusTimeout(openMerchantCardStatusContract(params.cardAddress), params.timeoutMs),
		)
	} catch {
		return { admins: [], unknownAdmins: addresses, zeroLimitAdmins: [], nonCardAdmins: [] }
	}
	const startedAt = Date.now()
	const outcomes = await Promise.all(addresses.map(async (adminAddress): Promise<{
		adminAddress: string
		entry: MerchantCardStripeAdminLimitStatus | null
		failure: string
	}> => {
		try {
			const row = await withStatusTimeout(Promise.resolve(card.getAdminAirdropLimit(adminAddress)), params.timeoutMs)
			return { adminAddress, entry: merchantCardStripeStatusAdminLimitEntry(adminAddress, row), failure: '' }
		} catch (e) {
			return { adminAddress, entry: null, failure: statusErrorKind(e) }
		}
	}))
	const admins: MerchantCardStripeAdminLimitStatus[] = []
	const unknownAdmins: string[] = []
	let firstFailure = 'error'
	let sawFailure = false
	for (const outcome of outcomes) {
		if (outcome.entry) {
			admins.push(outcome.entry)
		} else {
			unknownAdmins.push(outcome.adminAddress)
			if (!sawFailure) {
				sawFailure = true
				firstFailure = outcome.failure
			}
		}
	}
	if (admins.length === 0 && unknownAdmins.length > 0) {
		statusLog(params.rid, `stage=chain_admin_limits result=fail kind=${firstFailure} ms=${elapsedMs(startedAt)}`)
	} else {
		statusLog(params.rid, `stage=chain_admin_limits result=ok read=${admins.length} unknown=${unknownAdmins.length} ms=${elapsedMs(startedAt)}`)
	}
	return {
		admins,
		unknownAdmins,
		zeroLimitAdmins: admins.filter((entry) => entry.requiresOwnerAuthorization).map((entry) => entry.admin),
		nonCardAdmins: admins.filter((entry) => !entry.isCardAdmin).map((entry) => entry.admin),
	}
}

export async function getMerchantCardStripeStatus(cardAddressRaw: string, rid: string = newStatusRid()) {
	const cardAddress = normalizeCardAddress(cardAddressRaw)
	const local = await runStatusStage(rid, 'db_read', () => getMerchantCardStripeStatusFromDb(cardAddress))
	const fulfillmentAdmins = getStripeCardFulfillmentAdminAddresses()
	const fulfillmentAdmin = fulfillmentAdmins[0] ?? null
	if (!fulfillmentAdmin) throw new Error('Stripe card fulfillment admin pool is not configured')
	if (!local?.stripeAccountId) {
		return { connected: false, linked: false, topupEnabled: false, cardAddress, fulfillmentAdmin, fulfillmentAdmins }
	}
	const stripeAccountId = local.stripeAccountId
	const account = await runStatusStage(rid, 'stripe_retrieve', () => stripeClient().accounts.retrieve(stripeAccountId))
	if ('deleted' in account && account.deleted) {
		// Stripe has authoritatively removed this Connected Account, so clear
		// the stale local mapping and let the merchant start a new OAuth flow.
		await runStatusStage(rid, 'db_disconnect', () => disconnectMerchantCardStripeAccount(cardAddress))
		return { connected: false, linked: false, topupEnabled: false, cardAddress, fulfillmentAdmin, fulfillmentAdmins }
	}
	const chargesEnabled = account.charges_enabled === true
	const detailsSubmitted = account.details_submitted === true
	await runStatusStage(rid, 'db_write', () => updateMerchantCardStripeAccount({
		cardAddress,
		stripeAccountId: account.id,
		chargesEnabled,
		detailsSubmitted,
		stripeFulfillmentAdmin: fulfillmentAdmin,
		stripeFulfillmentAdmins: fulfillmentAdmins,
		stripeBusinessAddress: readStripeBusinessAddress(account),
	}))
	const adminLimitStatus = await readMerchantCardStripeStatusAdminLimits({
		cardAddress,
		adminAddresses: fulfillmentAdmins,
		rid,
		timeoutMs: STATUS_CHAIN_READ_TIMEOUT_MS,
	})
	const adminLimitVerified = adminLimitStatus.unknownAdmins.length === 0
	const topupEnabled =
		local.stripeTopupEnabled &&
		adminLimitStatus.zeroLimitAdmins.length === 0 &&
		adminLimitStatus.nonCardAdmins.length === 0 &&
		adminLimitVerified
	return {
		connected: true,
		linked: chargesEnabled && detailsSubmitted && fulfillmentAdmins.every(
			(address) => local.stripeFulfillmentAdmins.some(
				(bound) => bound.toLowerCase() === address.toLowerCase(),
			),
		),
		cardAddress,
		stripeAccountId: account.id,
		chargesEnabled,
		detailsSubmitted,
		fulfillmentAdmin,
		fulfillmentAdmins,
		// A persisted flag cannot override the current on-chain allowance.
		// Keep top-ups off until every configured Beamio fulfillment admin is
		// an actual card admin with an unlimited allowance.
		topupEnabled,
		adminLimitStatus: adminLimitStatus.admins,
		adminLimitAuthorizationRequired: adminLimitStatus.zeroLimitAdmins,
		adminNotOnCard: adminLimitStatus.nonCardAdmins,
		adminLimitUnknown: adminLimitStatus.unknownAdmins,
		adminLimitVerified,
	}
}

export async function createMerchantCardStripeCheckoutSession(params: {
	cardAddress: string
	buyerEoa: string
	amountFiat6: string
	currency: string
	kind: 'topup' | 'membership' | 'gift' | 'charge'
	membershipTierIndex?: number
	membershipFeeFiat6?: string
	giftPaymentMode?: string
	redeemHash?: string
	giftMembershipFeeE6?: string
	giftTopupPrincipalE6?: string
	giftRedeemValidAfter?: string
	giftRedeemValidBefore?: string
	ptUserSignature?: string
	ptNonce?: string
	ptValidAfter?: string
	ptValidBefore?: string
	ptPayerAccount?: string
	ptMembershipFeeE6?: string
	ptTopupPrincipalE6?: string
	ptSameStoreBurn13?: string
	ptPeerLegs?: unknown
	businessIdempotencyKey?: string
}): Promise<StripeCreateResult<{ sessionId: string; url: string; merchantName: string }>> {
	const cardAddress = normalizeCardAddress(params.cardAddress)
	const buyerEoa = normalizeEoa(params.buyerEoa)
	const local = await getMerchantCardStripeStatusFromDb(cardAddress)
	if (!local?.stripeAccountId || !local.chargesEnabled || !local.detailsSubmitted) {
		throw new Error('Merchant Stripe account is not ready')
	}
	if (params.kind === 'topup' && !local.stripeTopupEnabled) {
		throw new Error('This merchant is not accepting Stripe top-ups')
	}
	const fulfillmentAdmins = getStripeCardFulfillmentAdminAddresses()
	const fulfillmentAdmin = fulfillmentAdmins[0] ?? null
	const boundFulfillmentAdmins = local.stripeFulfillmentAdmins.length > 0
		? local.stripeFulfillmentAdmins
		: local.stripeFulfillmentAdmin
			? [local.stripeFulfillmentAdmin]
			: []
	if (!fulfillmentAdmin || fulfillmentAdmins.some(
		(address) => !boundFulfillmentAdmins.some((bound) => bound.toLowerCase() === address.toLowerCase()),
	)) {
		throw new Error('Merchant card Stripe fulfillment admin pool is not linked')
	}
	const amount = stripeAmountFromFiat6(params.amountFiat6)
	const currency = normalizeStripeCurrency(params.currency)
	const businessIdempotencyKey = params.businessIdempotencyKey?.trim()
	if (!businessIdempotencyKey || !/^[A-Za-z0-9:_-]{16,128}$/.test(businessIdempotencyKey)) {
		throw new Error('businessIdempotencyKey is required')
	}
	const merchantName = await resolveMerchantCardStripeMerchantName(cardAddress, local.stripeAccountId)
	const existingByKey = await getMerchantCardStripeSessionByBusinessKey(businessIdempotencyKey)
	if (existingByKey) {
		const existingSession = await stripeClient().checkout.sessions.retrieve(existingByKey.sessionId)
		return { sessionId: existingByKey.sessionId, url: existingSession.url ?? '', merchantName }
	}
	const stripe = stripeClient()
	const giftMetadata = giftStripeMetadata(params)
	const topupLimitGuard = await verifiedStripeTopupMetadata(params)
	if (!topupLimitGuard.success) return topupLimitGuard
	const topupLimitMetadata = topupLimitGuard.metadata
	const display = buildMerchantCardStripeDisplayText({ kind: params.kind, merchantName, surface: 'checkout' })
	const session = await stripe.checkout.sessions.create({
		mode: 'payment',
		customer_creation: 'if_required',
		line_items: [{
			price_data: {
				currency,
				product_data: {
					name: display.productName,
					...(display.productDescription ? { description: display.productDescription } : {}),
				},
				unit_amount: amount,
			},
			quantity: 1,
		}],
		...(display.submitMessage ? { custom_text: { submit: { message: display.submitMessage } } } : {}),
		payment_intent_data: {
			description: display.paymentDescription,
			// Display text only. Funds still settle on the platform and
			// transfer to the merchant's connected account, as before.
			transfer_data: { destination: local.stripeAccountId },
			metadata: {
				product: 'merchantCardStripe',
				checkout_flow: '1',
				card_address: cardAddress,
				buyer_eoa: buyerEoa,
				amount_fiat6: params.amountFiat6,
				currency: params.currency.toUpperCase(),
				kind: params.kind,
				...(params.membershipTierIndex == null ? {} : { membership_tier_index: String(params.membershipTierIndex) }),
				...(params.membershipFeeFiat6 == null ? {} : { membership_fee_fiat6: params.membershipFeeFiat6 }),
				...giftMetadata,
				...topupLimitMetadata,
			},
		},
		metadata: {
			product: 'merchantCardStripe',
			card_address: cardAddress,
			buyer_eoa: buyerEoa,
                    amount_fiat6: params.amountFiat6,
                    currency: params.currency.toUpperCase(),
			kind: params.kind,
                    ...(params.membershipTierIndex == null ? {} : { membership_tier_index: String(params.membershipTierIndex) }),
                    ...(params.membershipFeeFiat6 == null ? {} : { membership_fee_fiat6: params.membershipFeeFiat6 }),
                    ...giftMetadata,
					...topupLimitMetadata,
		},
		// SilentPassUI uses HashRouter. Keep the session query inside the hash so
		// Stripe returns to a URL that the PWA router can actually match.
		success_url: merchantCardStripeCheckoutReturnUrls({ kind: params.kind, cardAddress }).successUrl,
		cancel_url: merchantCardStripeCheckoutReturnUrls({ kind: params.kind, cardAddress }).cancelUrl,
	}, { idempotencyKey: businessIdempotencyKey })
	const inserted = await createMerchantCardStripeSession({
		sessionId: session.id,
		cardAddress,
		buyerEoa,
		amountFiat6: params.amountFiat6,
		currency: params.currency,
		kind: params.kind,
		membershipTierIndex: params.membershipTierIndex,
		membershipFeeFiat6: params.membershipFeeFiat6,
		redeemHash: params.redeemHash,
		fulfillmentPayload: params.kind === 'gift' ? giftMetadata : null,
		businessIdempotencyKey,
		paymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : null,
	})
	if (!inserted) {
		const duplicate = await getMerchantCardStripeSessionByBusinessKey(businessIdempotencyKey)
		if (duplicate) {
			const duplicateSession = await stripe.checkout.sessions.retrieve(duplicate.sessionId)
			return { sessionId: duplicate.sessionId, url: duplicateSession.url ?? '', merchantName }
		}
		throw new Error('Stripe session already exists')
	}
	return { sessionId: session.id, url: session.url ?? '', merchantName }
}

/** Creates a PaymentIntent for the browser Payment Element.
 * No receipt email is supplied: email remains optional in the client UI.
 */
export async function createMerchantCardStripePaymentIntent(params: {
	cardAddress: string
	buyerEoa: string
	amountFiat6: string
	currency: string
	kind: 'topup' | 'membership' | 'gift' | 'charge'
	membershipTierIndex?: number
	membershipFeeFiat6?: string
	giftPaymentMode?: string
	redeemHash?: string
	giftMembershipFeeE6?: string
	giftTopupPrincipalE6?: string
	giftRedeemValidAfter?: string
	giftRedeemValidBefore?: string
	ptUserSignature?: string
	ptNonce?: string
	ptValidAfter?: string
	ptValidBefore?: string
	ptPayerAccount?: string
	ptMembershipFeeE6?: string
	ptTopupPrincipalE6?: string
	ptSameStoreBurn13?: string
	ptPeerLegs?: unknown
	businessIdempotencyKey?: string
}): Promise<StripeCreateResult<{ paymentIntentId: string; clientSecret: string; publishableKey: string; merchantName: string }>> {
	const cardAddress = normalizeCardAddress(params.cardAddress)
	const buyerEoa = normalizeEoa(params.buyerEoa)
	const local = await getMerchantCardStripeStatusFromDb(cardAddress)
	if (!local?.stripeAccountId || !local.chargesEnabled || !local.detailsSubmitted) {
		throw new Error('Merchant Stripe account is not ready')
	}
	if (params.kind === 'topup' && !local.stripeTopupEnabled) {
		throw new Error('This merchant is not accepting Stripe top-ups')
	}
	const fulfillmentAdmins = getStripeCardFulfillmentAdminAddresses()
	const fulfillmentAdmin = fulfillmentAdmins[0] ?? null
	const boundFulfillmentAdmins = local.stripeFulfillmentAdmins.length > 0
		? local.stripeFulfillmentAdmins
		: local.stripeFulfillmentAdmin ? [local.stripeFulfillmentAdmin] : []
	if (!fulfillmentAdmin || fulfillmentAdmins.some(
		(address) => !boundFulfillmentAdmins.some((bound) => bound.toLowerCase() === address.toLowerCase()),
	)) {
		throw new Error('Merchant card Stripe fulfillment admin pool is not linked')
	}
	const amount = stripeAmountFromFiat6(params.amountFiat6)
	const currency = normalizeStripeCurrency(params.currency)
	const businessIdempotencyKey = params.businessIdempotencyKey?.trim()
	if (!businessIdempotencyKey || !/^[A-Za-z0-9:_-]{16,128}$/.test(businessIdempotencyKey)) {
		throw new Error('businessIdempotencyKey is required')
	}
	const publishableKey = getStripeBeamioPublishableKey()
	if (!publishableKey) throw new Error('Stripe publishable key is not configured on server')
	// A Payment Element page should show this name as "Pay to <merchant>".
	const merchantName = await resolveMerchantCardStripeMerchantName(cardAddress, local.stripeAccountId)
	const existingByKey = await getMerchantCardStripeSessionByBusinessKey(businessIdempotencyKey)
	if (existingByKey?.paymentIntentId) {
		const existingIntent = await stripeClient().paymentIntents.retrieve(existingByKey.paymentIntentId)
		if (!existingIntent.client_secret) throw new Error('Stripe PaymentIntent has no client secret')
		return { paymentIntentId: existingIntent.id, clientSecret: existingIntent.client_secret, publishableKey, merchantName }
	}
	const topupLimitGuard = await verifiedStripeTopupMetadata(params)
	if (!topupLimitGuard.success) return topupLimitGuard
	const topupLimitMetadata = topupLimitGuard.metadata
	const metadata: Stripe.MetadataParam = {
		product: 'merchantCardStripe',
		card_address: cardAddress,
		buyer_eoa: buyerEoa,
		amount_fiat6: params.amountFiat6,
		currency: params.currency.toUpperCase(),
		kind: params.kind,
		...(params.membershipTierIndex == null ? {} : { membership_tier_index: String(params.membershipTierIndex) }),
		...(params.membershipFeeFiat6 == null ? {} : { membership_fee_fiat6: params.membershipFeeFiat6 }),
		...giftStripeMetadata(params),
		...topupLimitMetadata,
	}
	const paymentIntent = await stripeClient().paymentIntents.create({
		amount,
		currency,
		automatic_payment_methods: { enabled: true },
		description: buildMerchantCardStripeDisplayText({ kind: params.kind, merchantName, surface: 'paymentIntent' }).paymentDescription,
		transfer_data: { destination: local.stripeAccountId },
		metadata,
	}, { idempotencyKey: businessIdempotencyKey })
	if (!paymentIntent.client_secret) throw new Error('Stripe PaymentIntent has no client secret')
	const inserted = await createMerchantCardStripeSession({
		sessionId: paymentIntent.id,
		cardAddress,
		buyerEoa,
		amountFiat6: params.amountFiat6,
		currency: params.currency,
		kind: params.kind,
		membershipTierIndex: params.membershipTierIndex,
		membershipFeeFiat6: params.membershipFeeFiat6,
		redeemHash: params.redeemHash,
		fulfillmentPayload: params.kind === 'gift' ? giftStripeMetadata(params) : null,
		businessIdempotencyKey,
		paymentIntentId: paymentIntent.id,
	})
	if (!inserted) {
		const duplicate = await getMerchantCardStripeSessionByBusinessKey(businessIdempotencyKey)
		if (duplicate?.paymentIntentId) {
			const duplicateIntent = await stripeClient().paymentIntents.retrieve(duplicate.paymentIntentId)
			if (!duplicateIntent.client_secret) throw new Error('Stripe PaymentIntent has no client secret')
			return { paymentIntentId: duplicateIntent.id, clientSecret: duplicateIntent.client_secret, publishableKey, merchantName }
		}
		throw new Error('Stripe PaymentIntent already exists')
	}
	return { paymentIntentId: paymentIntent.id, clientSecret: paymentIntent.client_secret, publishableKey, merchantName }
}

type MerchantCardStripeTerminalPaymentParams = {
	cardAddress: string
	buyerEoa: string
	posAdmin: string
	authorizationSignature?: string
	authorizationDeadline?: number
	authorizationNonce?: string
	amountFiat6: string
	currency: string
	kind: 'topup' | 'membership' | 'gift' | 'charge'
	membershipTierIndex?: number
	membershipFeeFiat6?: string
	businessIdempotencyKey: string
	/** Cluster-resolved Stripe Terminal charge snapshot. Master trusts this snapshot. */
	chargeAmountFiat6?: string
	chargeCurrency?: string
}

async function ensureMerchantStripeTerminalLocation(
	stripe: Stripe,
	stripeAccountId: string,
	existingLocationId: string | null,
	savedBusinessAddress: StripeBusinessAddress | null = null,
): Promise<string> {
	const account = await stripe.accounts.retrieve(stripeAccountId)
	if ('deleted' in account && account.deleted) throw new Error('Connected Stripe account was deleted')
	if (!account.country) throw new Error('Connected Stripe account country is unavailable')
	const accountCountry = account.country.toUpperCase()
	const accountAddress = readStripeBusinessAddress(account) ?? savedBusinessAddress
	const locationAddress = accountAddress?.line1
		? {
			line1: accountAddress.line1,
			...(accountAddress.line2 ? { line2: accountAddress.line2 } : {}),
			...(accountAddress.city ? { city: accountAddress.city } : {}),
			...(accountAddress.state ? { state: accountAddress.state } : {}),
			...(accountAddress.postal_code ? { postal_code: accountAddress.postal_code } : {}),
			country: accountCountry,
		}
		: null
	if (!locationAddress && !existingLocationId?.trim()) {
		throw new Error('Stripe Connected Account address is required before starting Tap to Pay.')
	}
	if (existingLocationId?.trim()) {
		const locationId = existingLocationId.trim()
		const location = await stripe.terminal.locations.retrieve(locationId, { stripeAccount: stripeAccountId })
		if ('deleted' in location && location.deleted) throw new Error('Stripe Terminal location was deleted')
		if (
			locationAddress &&
			(
				location.address?.country?.toUpperCase() !== accountCountry ||
				location.address?.line1 !== locationAddress.line1
			)
		) {
			await stripe.terminal.locations.update(
				locationId,
				{ address: locationAddress },
				{ stripeAccount: stripeAccountId },
			)
		}
		if (!location.address?.line1 && !locationAddress) {
			throw new Error('Stripe Terminal location requires a complete business address.')
		}
		return locationId
	}
	const locations = await stripe.terminal.locations.list(
		{ limit: 1 },
		{ stripeAccount: stripeAccountId },
	)
	const existing = locations.data[0]
	if (existing?.id) return existing.id
	const created = await stripe.terminal.locations.create(
		{
			display_name: 'Beamio POS',
			address: locationAddress!,
		},
		{ stripeAccount: stripeAccountId },
	)
	if (!created.id) throw new Error('Stripe Terminal location was not created')
	return created.id
}

export async function resolveMerchantCardStripeTerminalCharge(params: {
	cardAddress: string
	amountFiat6: string
	currency: string
}): Promise<{
	accountCountry: string
	chargeAmountFiat6: string
	chargeCurrency: string
}> {
	const cardAddress = normalizeCardAddress(params.cardAddress)
	const local = await getMerchantCardStripeStatusFromDb(cardAddress)
	if (!local?.stripeAccountId) throw new Error('Merchant Stripe account is not connected')
	const account = await stripeClient().accounts.retrieve(local.stripeAccountId)
	if ('deleted' in account && account.deleted) throw new Error('Connected Stripe account was deleted')
	const originalCurrency = normalizeStripeCurrency(params.currency)
	const localCurrency = stripeTerminalCurrencyForCountry(account.country)
	if (originalCurrency === 'usd' || originalCurrency === localCurrency) {
		return {
			accountCountry: account.country?.toUpperCase() ?? 'US',
			chargeAmountFiat6: params.amountFiat6,
			chargeCurrency: originalCurrency,
		}
	}
	const quotedUsd6 = await quoteUsdcDepositForCardFiat6(
		cardAddress,
		ethers.formatUnits(BigInt(params.amountFiat6), 6),
		originalCurrency.toUpperCase(),
	)
	const chargeAmountFiat6 = ((quotedUsd6 + 5_000n) / 10_000n) * 10_000n
	if (chargeAmountFiat6 <= 0n) {
		throw new Error(`Stripe Terminal cannot charge ${originalCurrency.toUpperCase()} for this merchant and USD conversion is unavailable`)
	}
	return {
		accountCountry: account.country?.toUpperCase() ?? 'US',
		chargeAmountFiat6: chargeAmountFiat6.toString(),
		chargeCurrency: 'usd',
	}
}

/**
 * Creates the server-side objects needed by the native Stripe Terminal SDK.
 * The card-present PaymentIntent is still fulfilled by the existing webhook /
 * idempotent merchant-card Stripe fulfillment path after confirmation.
 */
export async function createMerchantCardStripeTerminalPaymentIntent(
	params: MerchantCardStripeTerminalPaymentParams,
): Promise<{
	paymentIntentId: string
	clientSecret: string
	publishableKey: string
	locationId: string
} | StripeTopupGuardFailure> {
	const cardAddress = normalizeCardAddress(params.cardAddress)
	const buyerEoa = normalizeEoa(params.buyerEoa)
	const local = await getMerchantCardStripeStatusFromDb(cardAddress)
	if (!local?.stripeAccountId || !local.chargesEnabled || !local.detailsSubmitted) {
		throw new Error('Merchant Stripe account is not ready')
	}
	if (params.kind === 'topup' && !local.stripeTopupEnabled) {
		throw new Error('This merchant is not accepting Stripe top-ups')
	}
	const fulfillmentAdmins = getStripeCardFulfillmentAdminAddresses()
	const boundAdmins = local.stripeFulfillmentAdmins.length > 0
		? local.stripeFulfillmentAdmins
		: local.stripeFulfillmentAdmin ? [local.stripeFulfillmentAdmin] : []
	if (params.kind !== 'charge' && (
		fulfillmentAdmins.length === 0 ||
		fulfillmentAdmins.some((address) => !boundAdmins.some((bound) => bound.toLowerCase() === address.toLowerCase()))
	)) {
		throw new Error('Merchant card Stripe fulfillment admin pool is not linked')
	}
	const currency = normalizeStripeCurrency(params.currency)
	const terminalCharge = params.chargeAmountFiat6 && params.chargeCurrency
		? {
			accountCountry: '',
			chargeAmountFiat6: params.chargeAmountFiat6,
			chargeCurrency: normalizeStripeCurrency(params.chargeCurrency),
		}
		: await resolveMerchantCardStripeTerminalCharge({
			cardAddress,
			amountFiat6: params.amountFiat6,
			currency,
		})
	const amount = stripeAmountFromFiat6(terminalCharge.chargeAmountFiat6)
	if (!/^[A-Za-z0-9:_-]{16,128}$/.test(params.businessIdempotencyKey.trim())) {
		throw new Error('businessIdempotencyKey is required')
	}
	const publishableKey = getStripeBeamioPublishableKey()
	if (!publishableKey) throw new Error('Stripe publishable key is not configured on server')
	const stripe = stripeClient()
	const charge = params.kind === 'charge'
	if (charge && local.cardAddress !== cardAddress) return chargeFailure('POS_LOCATION_UNVERIFIED')
	const existingByKey = await getMerchantCardStripeSessionByBusinessKey(params.businessIdempotencyKey.trim())
		.catch((err) => {
			if (charge) return chargeFailure('POS_PAYMENT_UNRESOLVED')
			throw err
		})
	// Charge uses only the saved, verified store. Never enter the legacy create/update path.
	const chargeStore = charge
		? await (existingByKey === null && local.stripeTerminalLocationId === null
			? firstChargeLocation(stripe, cardAddress, local.stripeAccountId)
			: requireChargeLocation(stripe, cardAddress, local.stripeAccountId, local.stripeTerminalLocationId, existingByKey === null))
		: null
	if (chargeStore && existingByKey) {
		const intent = await loadChargeIntent(stripe, local.stripeAccountId, existingByKey, params)
		validateChargeIntent(intent, params, chargeStore)
		if (intent.amount !== amount || intent.currency !== terminalCharge.chargeCurrency) return chargeFailure('POS_PAYMENT_CONFLICT')
		return { paymentIntentId: intent.id, clientSecret: intent.client_secret!, publishableKey, locationId: chargeStore }
	}
	if (existingByKey?.paymentIntentId) {
		const existingIntent = await stripe.paymentIntents.retrieve(existingByKey.paymentIntentId, {
			stripeAccount: local.stripeAccountId,
		})
		if (!existingIntent.client_secret) throw new Error('Stripe PaymentIntent has no client secret')
		const locationId = await ensureMerchantStripeTerminalLocation(
			stripe,
			local.stripeAccountId,
			local.stripeTerminalLocationId,
			local.stripeBusinessAddress,
		)
		if (local.stripeTerminalLocationId !== locationId) {
			await updateMerchantCardStripeAccount({
				cardAddress,
				stripeAccountId: local.stripeAccountId,
				stripeTerminalLocationId: locationId,
			})
		}
		return { paymentIntentId: existingIntent.id, clientSecret: existingIntent.client_secret, publishableKey, locationId }
	}
	const topupLimitGuard = await verifiedStripeTopupMetadata(params)
	if (!topupLimitGuard.success) return topupLimitGuard
	const topupLimitMetadata = topupLimitGuard.metadata
	const metadata: Stripe.MetadataParam = {
		product: 'merchantCardStripe',
		payment_mode: 'terminal',
		...(chargeStore ? { terminal_location_id: chargeStore } : {}),
		card_address: cardAddress,
		buyer_eoa: buyerEoa,
		pos_admin_eoa: params.posAdmin,
		amount_fiat6: params.amountFiat6,
		currency: currency.toUpperCase(),
		charge_amount_fiat6: terminalCharge.chargeAmountFiat6,
		charge_currency: terminalCharge.chargeCurrency.toUpperCase(),
		kind: params.kind,
		...(params.membershipTierIndex == null ? {} : { membership_tier_index: String(params.membershipTierIndex) }),
		...(params.membershipFeeFiat6 == null ? {} : { membership_fee_fiat6: params.membershipFeeFiat6 }),
		...topupLimitMetadata,
	}
	const paymentIntent = await stripe.paymentIntents.create({
		amount,
		// Stripe Terminal card-present payments must use the resolved
		// merchant-account currency (for example USD for a US account).
		// The original merchant-card currency remains in metadata and is
		// used by fulfillment to settle the card in its own currency.
		currency: terminalCharge.chargeCurrency,
		payment_method_types: ['card_present'],
		description: params.kind === 'charge'
			? 'POS charge'
			: params.kind === 'membership' ? 'Membership fee' : 'Program card top-up',
		metadata,
	}, {
		idempotencyKey: params.businessIdempotencyKey.trim(),
		stripeAccount: local.stripeAccountId,
	})
	if (chargeStore) validateChargeIntent(paymentIntent, params, chargeStore)
	if (!paymentIntent.client_secret) throw new Error('Stripe PaymentIntent has no client secret')
	const inserted = await createMerchantCardStripeSession({
		sessionId: paymentIntent.id,
		cardAddress,
		buyerEoa,
		amountFiat6: params.amountFiat6,
		currency,
		kind: params.kind,
		membershipTierIndex: params.membershipTierIndex,
		membershipFeeFiat6: params.membershipFeeFiat6,
		businessIdempotencyKey: params.businessIdempotencyKey.trim(),
		paymentIntentId: paymentIntent.id,
	})
	if (!inserted && chargeStore) return chargeFailure('POS_PAYMENT_UNRESOLVED')
	if (!inserted) throw new Error('Stripe Terminal payment already exists')
	if (chargeStore) return { paymentIntentId: paymentIntent.id, clientSecret: paymentIntent.client_secret, publishableKey, locationId: chargeStore }
	const locationId = await ensureMerchantStripeTerminalLocation(
		stripe,
		local.stripeAccountId,
		local.stripeTerminalLocationId,
		local.stripeBusinessAddress,
	)
	if (local.stripeTerminalLocationId !== locationId) {
		await updateMerchantCardStripeAccount({
			cardAddress,
			stripeAccountId: local.stripeAccountId,
			stripeTerminalLocationId: locationId,
		})
	}
	return { paymentIntentId: paymentIntent.id, clientSecret: paymentIntent.client_secret, publishableKey, locationId }
}

export async function createMerchantCardStripeTerminalConnectionToken(params: {
	cardAddress: string
	charge?: MerchantCardStripeTerminalPaymentParams
}): Promise<{ secret: string; locationId: string }> {
	const cardAddress = normalizeCardAddress(params.cardAddress)
	const local = await getMerchantCardStripeStatusFromDb(cardAddress)
	if (!local?.stripeAccountId || !local.chargesEnabled || !local.detailsSubmitted) {
		throw new Error('Merchant Stripe account is not ready')
	}
	const stripe = stripeClient()
	if (params.charge) {
		const charge = params.charge
		if (local.cardAddress !== cardAddress) return chargeFailure('POS_LOCATION_UNVERIFIED')
		if (charge.kind !== 'charge' || normalizeCardAddress(charge.cardAddress) !== cardAddress) return chargeFailure('POS_PAYMENT_CONFLICT')
		const row = await getMerchantCardStripeSessionByBusinessKey(charge.businessIdempotencyKey)
		if (!row) return chargeFailure('POS_PAYMENT_UNRESOLVED')
		const locationId = await requireChargeLocation(stripe, cardAddress, local.stripeAccountId, local.stripeTerminalLocationId)
		const intent = await loadChargeIntent(stripe, local.stripeAccountId, row, charge)
		validateChargeIntent(intent, charge, locationId)
		const token = await stripe.terminal.connectionTokens.create({ location: locationId }, { stripeAccount: local.stripeAccountId })
		return { secret: token.secret, locationId }
	}
	const locationId = await ensureMerchantStripeTerminalLocation(
		stripe,
		local.stripeAccountId,
		local.stripeTerminalLocationId,
		local.stripeBusinessAddress,
	)
	if (local.stripeTerminalLocationId !== locationId) {
		await updateMerchantCardStripeAccount({
			cardAddress,
			stripeAccountId: local.stripeAccountId,
			stripeTerminalLocationId: locationId,
		})
	}
	const token = await stripe.terminal.connectionTokens.create(
		{ location: locationId },
		{ stripeAccount: local.stripeAccountId },
	)
	return { secret: token.secret, locationId }
}

export async function pollMerchantCardStripeSession(sessionId: string) {
	if (/^pi_[A-Za-z0-9_]+$/.test(sessionId)) {
		const intent = await retrievePaymentIntentForMerchant(sessionId)
		if (intent.status === 'succeeded') {
			await fulfillMerchantCardStripePaymentIntent(sessionId).catch((error: any) => {
				logger(Colors.yellow(`[merchantCardStripe] terminal fulfillment retry failed: ${error?.message ?? error}`))
			})
		}
		const local = await getMerchantCardStripeSessionStatus(sessionId)
		return {
			sessionId: intent.id,
			status: intent.status === 'succeeded'
				? 'succeeded'
				: ['canceled', 'requires_payment_method'].includes(intent.status) ? 'failed' : 'pending',
			paymentStatus: intent.status,
			fulfillmentStatus: local?.fulfillmentStatus ?? (intent.status === 'succeeded' ? 'payment_succeeded' : 'payment_pending'),
			txHash: local?.txHash ?? null,
			error: local?.lastError ?? null,
			url: null,
		}
	}
	if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) throw new Error('Invalid sessionId')
	const session = await stripeClient().checkout.sessions.retrieve(sessionId)
	const paid = session.payment_status === 'paid'
	if (paid) {
		await fulfillMerchantCardStripeSession(sessionId).catch((error: any) => {
			logger(Colors.yellow(`[merchantCardStripe] Checkout fulfillment retry failed: ${error?.message ?? error}`))
		})
	}
	const local = await getMerchantCardStripeSessionStatus(sessionId)
    if (session.status === 'expired') {
        await updateMerchantCardStripeSession({ sessionId, status: 'failed', lastError: 'Stripe Checkout session expired' })
    }
	const reconciledLocal = session.status === 'expired'
		? await getMerchantCardStripeSessionStatus(sessionId)
		: local
	return {
		sessionId: session.id,
		status: paid ? 'succeeded' : session.status === 'expired' ? 'failed' : 'pending',
		paymentStatus: session.payment_status,
		fulfillmentStatus: reconciledLocal?.fulfillmentStatus ?? (paid ? 'payment_succeeded' : 'payment_pending'),
		txHash: reconciledLocal?.txHash ?? null,
		error: reconciledLocal?.lastError ?? null,
		url: session.url ?? null,
	}
}

export async function cancelMerchantCardStripeSession(sessionId: string) {
	if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) throw new Error('Invalid sessionId')
	const stripe = stripeClient()
	const session = await stripe.checkout.sessions.retrieve(sessionId)
	if (session.payment_status === 'paid' || session.status === 'complete') {
		// A close/cancel request must never roll back a payment that has already
		// completed. The webhook or the next poll remains responsible for
		// idempotent fulfillment.
		return {
			sessionId,
			cancelled: false,
			status: session.status,
			paymentStatus: session.payment_status,
			fulfillmentStatus: (await getMerchantCardStripeSessionStatus(sessionId))?.fulfillmentStatus ?? 'payment_succeeded',
		}
	}
	let reconciled = session
	if (session.status === 'open') {
		// Closing the browser is not a Stripe event. Explicitly expire the
		// unpaid Checkout Session so a later reopen cannot keep polling it.
		try {
			reconciled = await stripe.checkout.sessions.expire(sessionId)
		} catch (error) {
			// Payment and expire can race. Re-read before reporting cancellation;
			// a winning payment must remain successful and retryable for fulfillment.
			const latest = await stripe.checkout.sessions.retrieve(sessionId)
			if (latest.payment_status === 'paid' || latest.status === 'complete') {
				return {
					sessionId,
					cancelled: false,
					status: latest.status,
					paymentStatus: latest.payment_status,
					fulfillmentStatus: (await getMerchantCardStripeSessionStatus(sessionId))?.fulfillmentStatus ?? 'payment_succeeded',
				}
			}
			throw error
		}
	}
	if (reconciled.status === 'expired' && reconciled.payment_status !== 'paid') {
		await updateMerchantCardStripeSession({
			sessionId,
			status: 'failed',
			lastError: 'Stripe Checkout session expired before payment',
		})
	}
	const local = await getMerchantCardStripeSessionStatus(sessionId)
	return {
		sessionId,
		cancelled: reconciled.status === 'expired',
		status: reconciled.status,
		paymentStatus: reconciled.payment_status,
		fulfillmentStatus: local?.fulfillmentStatus ?? 'payment_pending',
		error: local?.lastError ?? null,
	}
}

async function fulfillMerchantCardStripeGift(params: {
	sessionId: string
	metadata: Stripe.Metadata
	paidAmount: number
	paidCurrency: string
}): Promise<void> {
	const meta = params.metadata
	if (meta.gift_payment_mode === 'stripe') {
		if (!meta.card_address || !meta.buyer_eoa || !meta.redeem_hash) {
			throw new Error('Gift Stripe payment is missing hash-only fulfillment metadata')
		}
		if (!meta.amount_fiat6 || !meta.currency ||
			params.paidAmount !== stripeAmountFromFiat6(meta.amount_fiat6) ||
			params.paidCurrency.toLowerCase() !== normalizeStripeCurrency(meta.currency)) {
			throw new Error('Stripe Gift amount does not match the fulfillment snapshot')
		}
		const pre = await purchaseMerchantGiftRedeemPreCheck({
			cardAddress: meta.card_address,
			from: meta.buyer_eoa,
			redeemHash: meta.redeem_hash,
			userSignature: '',
			nonce: ethers.ZeroHash,
			validAfter: '0',
			validBefore: '0',
			payWith: 'stripe',
			membershipFeeE6: meta.gift_membership_fee_e6 || '0',
			topupPrincipalE6: meta.gift_topup_principal_e6 || '0',
			redeemValidAfter: meta.gift_redeem_valid_after || '0',
			redeemValidBefore: meta.gift_redeem_valid_before || '0',
		})
		if (!pre.success) throw new Error(pre.error)
		const sessionClaimStartedAt = await claimMerchantCardStripeSession(params.sessionId)
		if (!sessionClaimStartedAt) return
		await updateMerchantCardStripeSession({
			sessionId: params.sessionId,
			status: 'succeeded',
			expectedFulfillmentStartedAt: sessionClaimStartedAt,
		})
		purchaseMerchantGiftRedeemPool.push({
			...pre.preChecked,
			res: undefined,
			onSuccess: (createTxHash) => updateMerchantCardStripeSession({
				sessionId: params.sessionId,
				fulfillmentStatus: 'fulfillment_succeeded',
				txHash: createTxHash,
				expectedFulfillmentStartedAt: sessionClaimStartedAt,
			}),
			onFailure: (error) => updateMerchantCardStripeSession({
				sessionId: params.sessionId,
				status: 'failed',
				fulfillmentStatus: 'fulfillment_failed',
				lastError: error,
				expectedFulfillmentStartedAt: sessionClaimStartedAt,
			}),
		})
		kickPurchaseMerchantGiftRedeemProcess()
		return
	}
	if (!meta.card_address || !meta.buyer_eoa || !meta.redeem_hash ||
		!meta.pt_user_signature || !meta.pt_nonce || !meta.pt_payer_account) {
		throw new Error('Gift Stripe payment is missing Reward PT fulfillment metadata')
	}
	if (!meta.amount_fiat6 || !meta.currency ||
		params.paidAmount !== stripeAmountFromFiat6(meta.amount_fiat6) ||
		params.paidCurrency.toLowerCase() !== normalizeStripeCurrency(meta.currency)) {
		throw new Error('Gift Stripe amount does not match the fulfillment snapshot')
	}
	let peerLegs: unknown
	try {
		peerLegs = JSON.parse(meta.pt_peer_legs_json || '[]')
	} catch {
		throw new Error('Gift Stripe peer legs metadata is invalid')
	}
	const pre = await purchaseMerchantGiftRedeemPreCheck({
		cardAddress: meta.card_address,
		from: meta.buyer_eoa,
		redeemHash: meta.redeem_hash,
		userSignature: meta.pt_user_signature,
		nonce: meta.pt_nonce,
		validAfter: meta.pt_valid_after || '0',
		validBefore: meta.pt_valid_before || '0',
		payWith: 'reward13',
		payerAccount: meta.pt_payer_account,
		membershipFeeE6: meta.pt_membership_fee_e6 || '0',
		topupPrincipalE6: meta.pt_topup_principal_e6 || '0',
		sameStoreBurn13: meta.pt_same_store_burn13 || '0',
		peerLegs: peerLegs as PurchaseMerchantGiftRedeemBody['peerLegs'],
	})
	if (!pre.success) throw new Error(pre.error)
	const sessionClaimStartedAt = await claimMerchantCardStripeSession(params.sessionId)
	if (!sessionClaimStartedAt) return
	await updateMerchantCardStripeSession({
		sessionId: params.sessionId,
		status: 'succeeded',
		expectedFulfillmentStartedAt: sessionClaimStartedAt,
	})
	purchaseMerchantGiftRedeemPool.push({
		...pre.preChecked,
		res: undefined,
		onSuccess: (createTxHash) => updateMerchantCardStripeSession({
			sessionId: params.sessionId,
			fulfillmentStatus: 'fulfillment_succeeded',
			txHash: createTxHash,
			expectedFulfillmentStartedAt: sessionClaimStartedAt,
		}),
		onFailure: (error) => updateMerchantCardStripeSession({
			sessionId: params.sessionId,
			status: 'failed',
			fulfillmentStatus: 'fulfillment_failed',
			lastError: error,
			expectedFulfillmentStartedAt: sessionClaimStartedAt,
		}),
	})
	kickPurchaseMerchantGiftRedeemProcess()
}

/** Fulfill one paid Checkout session exactly once through ExecuteForAdmin. */
export async function fulfillMerchantCardStripeSession(sessionId: string): Promise<void> {
    const stripe = stripeClient()
    const session = await stripe.checkout.sessions.retrieve(sessionId)
    if (session.payment_status !== 'paid') return
    const meta = session.metadata ?? {}
    if (meta.product !== 'merchantCardStripe') return
    if (!['topup', 'membership', 'gift', 'charge'].includes(meta.kind ?? '')) throw new Error('Invalid merchantCardStripe kind')
	if (meta.kind === 'charge') {
		const sessionClaimStartedAt = await claimMerchantCardStripeSession(sessionId)
		if (!sessionClaimStartedAt) return
		await updateMerchantCardStripeSession({
			sessionId,
			status: 'succeeded',
			fulfillmentStatus: 'fulfillment_succeeded',
			paymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : null,
			expectedFulfillmentStartedAt: sessionClaimStartedAt,
		})
		return
	}
	if (meta.kind === 'gift') {
		await fulfillMerchantCardStripeGift({
			sessionId,
			metadata: meta,
			paidAmount: session.amount_total ?? 0,
			paidCurrency: session.currency ?? '',
		})
		return
	}
	let claimedPaymentRef: string | undefined
	let ledgerLeaseToken: string | undefined
	let heartbeatGuard: ReturnType<typeof createStripeLeaseEnqueueGuard> | undefined
	let sessionClaimStartedAt: string | null = null
    try {
		if (!meta.card_address || !meta.buyer_eoa || !meta.amount_fiat6 || !meta.currency) {
			const error: any = new Error('Stripe session is missing fulfillment metadata')
			error.errorCode = 'STRIPE_TOPUP_SNAPSHOT_REJECTED'
			throw error
		}
		const expectedAmount = stripeAmountFromFiat6(meta.amount_fiat6)
		if (session.amount_total !== expectedAmount) {
			const error: any = new Error('Stripe amount does not match the fulfillment snapshot')
			error.errorCode = 'STRIPE_TOPUP_SNAPSHOT_REJECTED'
			throw error
		}
		if ((session.currency ?? '').toLowerCase() !== normalizeStripeCurrency(meta.currency)) {
			const error: any = new Error('Stripe currency does not match the fulfillment snapshot')
			error.errorCode = 'STRIPE_TOPUP_SNAPSHOT_REJECTED'
			throw error
		}
        const tierIndex = meta.membership_tier_index == null ? undefined : Number(meta.membership_tier_index)
        const verifiedSnapshot = {
			kind: meta.kind,
			verifiedAt: meta.topup_limit_verified_at,
			verifiedAmountFiat6: meta.topup_limit_verified_amount_fiat6,
			amountFiat6: meta.amount_fiat6,
			verifiedCurrency: meta.topup_limit_verified_currency,
			currency: meta.currency,
		}
		if (!['topup', 'membership'].includes(meta.kind ?? '') ||
			stripeFulfillmentTopupDecision({ ...verifiedSnapshot, dynamicCapExceeded: false }) === 'reject_without_refund') {
			const error: any = new Error('Stripe top-up has no valid verified checkout limit snapshot')
			error.errorCode = 'STRIPE_TOPUP_SNAPSHOT_REJECTED'
			throw error
		}
		const currentLimit = await cardTopupFiatLimitCheck({ cardAddress: meta.card_address, amountFiat6: BigInt(meta.amount_fiat6), currency: meta.currency })
		if (!currentLimit.success && currentLimit.errorCode !== 'TOPUP_LIMIT_EXCEEDED') {
			const error: any = new Error(currentLimit.error)
			error.errorCode = currentLimit.errorCode
			throw error
		}
		const topupDecision = stripeFulfillmentTopupDecision({ ...verifiedSnapshot, dynamicCapExceeded: !currentLimit.success })
		if (topupDecision === 'allow_with_drift_warning') {
			logger(Colors.yellow(`[topupLimit][WARN_FULFILL_DRIFT] path=stripe_checkout card=${meta.card_address} currency=${meta.currency} amount6=${meta.amount_fiat6}`))
		}
        const prepared = await nfcTopupPreparePayload({
            cardAddress: meta.card_address,
            wallet: meta.buyer_eoa,
            amount: ethers.formatUnits(BigInt(meta.amount_fiat6), 6),
            currency: meta.currency,
            idempotencyKey: `stripe-session:${sessionId}`,
            ...(topupDecision === 'allow_with_drift_warning' ? { skipDynamicTopupCapForVerifiedStripeOrder: true } : {}),
            ...(tierIndex == null ? {} : { membershipTierIndex: tierIndex }),
            ...(meta.membership_fee_fiat6 ? { membershipFeeFiat6: meta.membership_fee_fiat6 } : {}),
        })
        if ('error' in prepared) {
			const error: any = new Error(prepared.error)
			error.errorCode = prepared.errorCode
			throw error
		}
        let membershipFeeStage: NfcTopupMembershipFeeStage | undefined
        if (prepared.membershipNeedsFee && prepared.membershipTierIndex != null && prepared.membershipFeeFiat6) {
            const preparedFeeFiat6 = prepared.membershipFeeFiat6
            membershipFeeStage = {
                recipientEOA: meta.buyer_eoa,
                tierIndex: prepared.membershipTierIndex,
                feePaid6: BigInt(preparedFeeFiat6),
                pointsCredit6: BigInt(prepared.pointsCredit6 ?? '0'),
                durationKind: prepared.membershipDurationKind ?? 0,
                bootstrapOnChain: false,
            }
        }
		await assertStripeFulfillmentAdminLimits(prepared.cardAddr, prepared.pointsCredit6 ?? '0')
		const paymentRef = stripePaymentRef(sessionId)
		const ledgerClaim = await claimPaymentLedger({
			paymentRef,
			providerRef: sessionId,
			chain: 'stripe',
			payer: meta.buyer_eoa,
			recipient: prepared.cardAddr,
			amount6: meta.amount_fiat6,
			authorizationNonce: prepared.nonce,
		})
		if (!ledgerClaim.claimed) return
		claimedPaymentRef = paymentRef
		ledgerLeaseToken = ledgerClaim.leaseToken
		if (!ledgerLeaseToken) throw new Error('Payment ledger claim did not return a lease token')
		heartbeatGuard = createStripeLeaseEnqueueGuard(paymentRef, ledgerLeaseToken, stopPaymentLedgerLeaseHeartbeat)
		startPaymentLedgerLeaseHeartbeat(paymentRef, ledgerLeaseToken)
		// Claim only after all deterministic preflights pass. A failed preflight
		// therefore remains retryable after the merchant repairs authorization.
		sessionClaimStartedAt = await claimMerchantCardStripeSession(sessionId)
		if (!sessionClaimStartedAt) {
			const local = await getMerchantCardStripeSessionStatus(sessionId)
			if (local?.fulfillmentStatus === 'fulfillment_succeeded') {
				await updatePaymentLedger(paymentRef, {
					status: 'succeeded',
					fulfillmentTxHash: local.txHash,
					leaseToken: ledgerLeaseToken,
				})
			} else {
				await releasePaymentLedgerLeaseForRetry(paymentRef, ledgerLeaseToken)
			}
			claimedPaymentRef = undefined
			ledgerLeaseToken = undefined
			return
		}
		await updateMerchantCardStripeSession({
			sessionId,
			status: 'succeeded',
			paymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : null,
			expectedFulfillmentStartedAt: sessionClaimStartedAt,
		})
        executeForAdminPool.push({
            cardAddr: prepared.cardAddr,
            data: prepared.data,
            deadline: prepared.deadline,
            nonce: prepared.nonce,
			stripeFulfillment: true,
            topupKind: 2,
            topupFeeBUnits: 20_000_000n,
            stripeSessionId: sessionId,
			stripePaymentRef: paymentRef,
			stripeLedgerLeaseToken: ledgerLeaseToken,
			stripeSessionClaimStartedAt: sessionClaimStartedAt,
            ...(membershipFeeStage ? { membershipFeeStage } : {}),
        })
		heartbeatGuard.markEnqueued()
		void executeForAdminProcess().catch((error) =>
			logger(Colors.red(`[merchantCardStripe] worker failed: ${error?.message ?? error}`)),
		)
    } catch (error: any) {
		const preflightDisposition = classifyStripeFulfillmentPreflightError(error)
		if (preflightDisposition === 'retry') {
			logger(Colors.yellow(`[topupLimit][RETRY] path=stripe_checkout currency=${meta.currency} reason=oracle_stale`))
			throw error
		}
		if (preflightDisposition === 'reject') {
			logger(Colors.red(`[topupLimit][REJECT] path=stripe_checkout card=${stripeTopupLogCard(meta.card_address)} currency=${stripeTopupLogCurrency(meta.currency)} amount6=${stripeTopupLogAmount(meta.amount_fiat6)} effectiveCap6=unknown capSource=card_meta reason=${error?.errorCode === 'STRIPE_TOPUP_SNAPSHOT_REJECTED' ? 'snapshot_rejected' : error?.errorCode === 'INVALID_CARD_CURRENCY' ? 'invalid_currency' : 'exceeded'}`))
			if (!sessionClaimStartedAt) {
				await updateMerchantCardStripeSession({ sessionId, status: 'failed', fulfillmentStatus: 'fulfillment_failed', lastError: 'Stripe top-up verification failed; manual review required' })
					.catch((statusErr: any) => logger(Colors.yellow(`[merchantCardStripe] rejected status update failed: ${statusErr?.message ?? statusErr}`)))
			}
		}
		if (canMarkPaymentLedgerFailed({ claimedPaymentRef, ledgerLeaseToken, onChainConfirmed: false })) {
			await updatePaymentLedger(claimedPaymentRef!, {
				status: 'failed',
				lastError: error?.message ?? String(error),
				leaseToken: ledgerLeaseToken!,
			}).catch(() => {})
		}
		if (hasStripeSessionFence(sessionClaimStartedAt)) {
			await updateMerchantCardStripeSession({
				sessionId,
				status: 'failed',
				fulfillmentStatus: 'fulfillment_failed',
				lastError: error?.message ?? String(error),
				expectedFulfillmentStartedAt: sessionClaimStartedAt,
			}).catch((statusErr: any) => logger(Colors.yellow(`[merchantCardStripe] failed status update failed: ${statusErr?.message ?? statusErr}`)))
		}
        throw error
	} finally {
		heartbeatGuard?.finish()
    }
}

/** Fulfill a paid PaymentIntent created by the Payment Element. */
export async function fulfillMerchantCardStripePaymentIntent(paymentIntentId: string): Promise<void> {
	const paymentIntent = await retrievePaymentIntentForMerchant(paymentIntentId)
	if (paymentIntent.status !== 'succeeded') return
	const meta = paymentIntent.metadata ?? {}
	if (meta.product !== 'merchantCardStripe') return
	if (isCheckoutDerivedPaymentIntent(meta)) return
	if (!['topup', 'membership', 'gift', 'charge'].includes(meta.kind ?? '')) throw new Error('Invalid merchantCardStripe kind')
	if (meta.kind === 'charge') {
		const sessionClaimStartedAt = await claimMerchantCardStripeSession(paymentIntentId)
		if (!sessionClaimStartedAt) return
		await updateMerchantCardStripeSession({
			sessionId: paymentIntentId,
			status: 'succeeded',
			fulfillmentStatus: 'fulfillment_succeeded',
			paymentIntentId,
			expectedFulfillmentStartedAt: sessionClaimStartedAt,
		})
		return
	}
	if (meta.kind === 'gift') {
		await fulfillMerchantCardStripeGift({
			sessionId: paymentIntentId,
			metadata: meta,
			paidAmount: paymentIntent.amount,
			paidCurrency: paymentIntent.currency,
		})
		return
	}
	let claimedPaymentRef: string | undefined
	let ledgerLeaseToken: string | undefined
	let heartbeatGuard: ReturnType<typeof createStripeLeaseEnqueueGuard> | undefined
	let sessionClaimStartedAt: string | null = null
	try {
		if (!meta.card_address || !meta.buyer_eoa || !meta.amount_fiat6 || !meta.currency) {
			const error: any = new Error('Stripe PaymentIntent is missing fulfillment metadata')
			error.errorCode = 'STRIPE_TOPUP_SNAPSHOT_REJECTED'
			throw error
		}
		const chargeAmountFiat6 = meta.charge_amount_fiat6 || meta.amount_fiat6
		const chargeCurrency = meta.charge_currency || meta.currency
		const expectedAmount = stripeAmountFromFiat6(chargeAmountFiat6)
		if (paymentIntent.amount !== expectedAmount) {
			const error: any = new Error('Stripe amount does not match the fulfillment snapshot')
			error.errorCode = 'STRIPE_TOPUP_SNAPSHOT_REJECTED'
			throw error
		}
		if (paymentIntent.currency.toLowerCase() !== normalizeStripeCurrency(chargeCurrency)) {
			const error: any = new Error('Stripe currency does not match the fulfillment snapshot')
			error.errorCode = 'STRIPE_TOPUP_SNAPSHOT_REJECTED'
			throw error
		}
		const tierIndex = meta.membership_tier_index == null ? undefined : Number(meta.membership_tier_index)
		const verifiedSnapshot = {
			kind: meta.kind,
			verifiedAt: meta.topup_limit_verified_at,
			verifiedAmountFiat6: meta.topup_limit_verified_amount_fiat6,
			amountFiat6: meta.amount_fiat6,
			verifiedCurrency: meta.topup_limit_verified_currency,
			currency: meta.currency,
		}
		if (!['topup', 'membership'].includes(meta.kind ?? '') ||
			stripeFulfillmentTopupDecision({ ...verifiedSnapshot, dynamicCapExceeded: false }) === 'reject_without_refund') {
			const error: any = new Error('Stripe top-up has no valid verified checkout limit snapshot')
			error.errorCode = 'STRIPE_TOPUP_SNAPSHOT_REJECTED'
			throw error
		}
		const currentLimit = await cardTopupFiatLimitCheck({ cardAddress: meta.card_address, amountFiat6: BigInt(meta.amount_fiat6), currency: meta.currency })
		if (!currentLimit.success && currentLimit.errorCode !== 'TOPUP_LIMIT_EXCEEDED') {
			const error: any = new Error(currentLimit.error)
			error.errorCode = currentLimit.errorCode
			throw error
		}
		const topupDecision = stripeFulfillmentTopupDecision({ ...verifiedSnapshot, dynamicCapExceeded: !currentLimit.success })
		if (topupDecision === 'allow_with_drift_warning') {
			logger(Colors.yellow(`[topupLimit][WARN_FULFILL_DRIFT] path=stripe_payment_intent card=${meta.card_address} currency=${meta.currency} amount6=${meta.amount_fiat6}`))
		}
		const prepared = await nfcTopupPreparePayload({
			cardAddress: meta.card_address,
			wallet: meta.buyer_eoa,
			amount: ethers.formatUnits(BigInt(meta.amount_fiat6), 6),
			currency: meta.currency,
			idempotencyKey: `stripe-payment-intent:${paymentIntentId}`,
			...(topupDecision === 'allow_with_drift_warning' ? { skipDynamicTopupCapForVerifiedStripeOrder: true } : {}),
			...(tierIndex == null ? {} : { membershipTierIndex: tierIndex }),
			...(meta.membership_fee_fiat6 ? { membershipFeeFiat6: meta.membership_fee_fiat6 } : {}),
		})
		if ('error' in prepared) {
			const error: any = new Error(prepared.error)
			error.errorCode = prepared.errorCode
			throw error
		}
		let membershipFeeStage: NfcTopupMembershipFeeStage | undefined
		if (prepared.membershipNeedsFee && prepared.membershipTierIndex != null && prepared.membershipFeeFiat6) {
			membershipFeeStage = {
				recipientEOA: meta.buyer_eoa,
				tierIndex: prepared.membershipTierIndex,
				feePaid6: BigInt(prepared.membershipFeeFiat6),
				pointsCredit6: BigInt(prepared.pointsCredit6 ?? '0'),
				durationKind: prepared.membershipDurationKind ?? 0,
				bootstrapOnChain: false,
			}
		}
		await assertStripeFulfillmentAdminLimits(prepared.cardAddr, prepared.pointsCredit6 ?? '0')
		const paymentRef = stripePaymentRef(paymentIntentId)
		const ledgerClaim = await claimPaymentLedger({
			paymentRef,
			providerRef: paymentIntentId,
			chain: 'stripe',
			payer: meta.buyer_eoa,
			recipient: prepared.cardAddr,
			amount6: meta.amount_fiat6,
			authorizationNonce: prepared.nonce,
		})
		if (!ledgerClaim.claimed) return
		claimedPaymentRef = paymentRef
		ledgerLeaseToken = ledgerClaim.leaseToken
		if (!ledgerLeaseToken) throw new Error('Payment ledger claim did not return a lease token')
		heartbeatGuard = createStripeLeaseEnqueueGuard(paymentRef, ledgerLeaseToken, stopPaymentLedgerLeaseHeartbeat)
		startPaymentLedgerLeaseHeartbeat(paymentRef, ledgerLeaseToken)
		sessionClaimStartedAt = await claimMerchantCardStripeSession(paymentIntentId)
		if (!sessionClaimStartedAt) {
			const local = await getMerchantCardStripeSessionStatus(paymentIntentId)
			if (local?.fulfillmentStatus === 'fulfillment_succeeded') {
				await updatePaymentLedger(paymentRef, {
					status: 'succeeded',
					fulfillmentTxHash: local.txHash,
					leaseToken: ledgerLeaseToken,
				})
			} else {
				await releasePaymentLedgerLeaseForRetry(paymentRef, ledgerLeaseToken)
			}
			claimedPaymentRef = undefined
			ledgerLeaseToken = undefined
			return
		}
		await updateMerchantCardStripeSession({
			sessionId: paymentIntentId,
			status: 'succeeded',
			paymentIntentId,
			expectedFulfillmentStartedAt: sessionClaimStartedAt,
		})
		executeForAdminPool.push({
			cardAddr: prepared.cardAddr,
			data: prepared.data,
			deadline: prepared.deadline,
			nonce: prepared.nonce,
			stripeFulfillment: true,
			topupKind: 2,
			topupFeeBUnits: 20_000_000n,
			stripeSessionId: paymentIntentId,
			stripePaymentRef: paymentRef,
			stripeLedgerLeaseToken: ledgerLeaseToken,
			stripeSessionClaimStartedAt: sessionClaimStartedAt,
			...(membershipFeeStage ? { membershipFeeStage } : {}),
		})
		heartbeatGuard.markEnqueued()
		void executeForAdminProcess().catch((error) =>
			logger(Colors.red(`[merchantCardStripe] worker failed: ${error?.message ?? error}`)),
		)
	} catch (error: any) {
		const preflightDisposition = classifyStripeFulfillmentPreflightError(error)
		if (preflightDisposition === 'retry') {
			logger(Colors.yellow(`[topupLimit][RETRY] path=stripe_payment_intent currency=${meta.currency} reason=oracle_stale`))
			throw error
		}
		if (preflightDisposition === 'reject') {
			logger(Colors.red(`[topupLimit][REJECT] path=stripe_payment_intent card=${stripeTopupLogCard(meta.card_address)} currency=${stripeTopupLogCurrency(meta.currency)} amount6=${stripeTopupLogAmount(meta.amount_fiat6)} effectiveCap6=unknown capSource=card_meta reason=${error?.errorCode === 'STRIPE_TOPUP_SNAPSHOT_REJECTED' ? 'snapshot_rejected' : error?.errorCode === 'INVALID_CARD_CURRENCY' ? 'invalid_currency' : 'exceeded'}`))
			if (!sessionClaimStartedAt) {
				await updateMerchantCardStripeSession({ sessionId: paymentIntentId, status: 'failed', fulfillmentStatus: 'fulfillment_failed', lastError: 'Stripe top-up verification failed; manual review required' })
					.catch((statusErr: any) => logger(Colors.yellow(`[merchantCardStripe] rejected status update failed: ${statusErr?.message ?? statusErr}`)))
			}
		}
		if (canMarkPaymentLedgerFailed({ claimedPaymentRef, ledgerLeaseToken, onChainConfirmed: false })) {
			await updatePaymentLedger(claimedPaymentRef!, {
				status: 'failed',
				lastError: error?.message ?? String(error),
				leaseToken: ledgerLeaseToken!,
			}).catch(() => {})
		}
		if (hasStripeSessionFence(sessionClaimStartedAt)) {
			await updateMerchantCardStripeSession({
				sessionId: paymentIntentId,
				status: 'failed',
				fulfillmentStatus: 'fulfillment_failed',
				lastError: error?.message ?? String(error),
				expectedFulfillmentStartedAt: sessionClaimStartedAt,
			}).catch((statusErr: any) => logger(Colors.yellow(`[merchantCardStripe] failed status update failed: ${statusErr?.message ?? statusErr}`)))
		}
		throw error
	} finally {
		heartbeatGuard?.finish()
	}
}

/** Webhook dispatch target. On-chain fulfillment is intentionally a separate idempotent worker step. */
export async function processMerchantCardStripeEvent(event: Stripe.Event): Promise<{ ok: true }> {
	const eventObject = event.data?.object as { id?: string; metadata?: { product?: string } } | undefined
	const sessionId = (event.type.startsWith('checkout.session.') || event.type.startsWith('payment_intent.'))
		? eventObject?.id ?? null
		: null
	const isNewEvent = await claimMerchantCardStripeEvent({
		eventId: event.id,
		eventType: event.type,
		sessionId,
	})
	if (event.type.startsWith('account.')) {
		if (!isNewEvent) return { ok: true }
		const account = event.data.object as Stripe.Account
		await updateMerchantCardStripeAccountById({
			stripeAccountId: account.id,
			chargesEnabled: account.charges_enabled === true,
			detailsSubmitted: account.details_submitted === true,
		})
		return { ok: true }
	}
	if (event.type === 'payment_intent.succeeded') {
		await fulfillMerchantCardStripePaymentIntent(eventObject?.id ?? '')
		return { ok: true }
	}
	if (event.type === 'payment_intent.payment_failed' || event.type === 'payment_intent.canceled') {
		if (eventObject?.id) {
			await updateMerchantCardStripeSession({
				sessionId: eventObject.id,
				status: 'failed',
				lastError: `Stripe event ${event.type}`,
			})
		}
		return { ok: true }
	}
	if (!event.type.startsWith('checkout.session.')) return { ok: true }
	const session = event.data.object as Stripe.Checkout.Session
	if (session.metadata?.product !== 'merchantCardStripe') return { ok: true }
	if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
		// A duplicate event is still a valid retry signal. Session-level claiming
		// prevents concurrent or completed sessions from minting twice.
		await fulfillMerchantCardStripeSession(session.id)
	} else if (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed') {
		await updateMerchantCardStripeSession({
			sessionId: session.id,
			status: 'failed',
			lastError: `Stripe event ${event.type}`,
		})
	}
	return { ok: true }
}

export function merchantCardStripeConfigured(): boolean {
	return Boolean(getStripeBeamioSecretKey() && CONET_RPC_URL && getStripeCardFulfillmentAdminAddress())
}
