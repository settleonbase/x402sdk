import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
	CARD_TOPUP_USDC_CAP_E6,
	cardTopupMetadataPolicy,
	effectiveCardTopupCap,
	mergeCardTopupMetadata,
	nfcTopupLimitDecision,
	parseCardTopupAmountToE6,
	purchasingCardPrecheckError,
	resolveCardTopupCapForCurrency,
	resolveCardMembershipFeeMode,
	shouldBypassDirectNfcMintLimit,
	shouldForwardPurchasingCardPrecheck,
	stripeFulfillmentTopupDecision,
	stripeTopupOrderCapDecision,
	usdcTopupLimitDecision,
	usdcCapFromCardTopupLimit,
	validateCardTopupAmount,
	validateCardTopupMetadataPolicy,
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

const source = (file: string) => readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')
const section = (text: string, start: string, end: string) => {
	const from = text.indexOf(start)
	const to = text.indexOf(end, from + start.length)
	assert.ok(from >= 0 && to > from, `source section ${start} .. ${end} exists`)
	return text.slice(from, to)
}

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
	const preciseCardUsdcCap = usdcCapFromCardTopupLimit({ currency: 'CAD', snapshot: snap, maximumTopupE6: 50_001_000_000n, membershipFeeMode: true, nowSec: 1_600 })
	assert.equal(preciseCardUsdcCap.ok, true)
	if (preciseCardUsdcCap.ok) assert.notEqual(preciseCardUsdcCap.capE6 % 10_000n, 0n, 'converted cap keeps sub-cent USDC precision')
	assert.equal(oldMember.ok && oldMember.capE6, 50_000_000_000n)
	assert.equal(oldMembershipFeeModeValue.ok && oldMembershipFeeModeValue.capE6, 67_567_000_000n)
	assert.equal(below.ok && below.capE6, 49_999_000_000n)
	assert.equal(above.ok && above.capE6, 50_001_000_000n)
})

test('metadata parsing enforces currency precision and uses E6 integer values', () => {
	assert.equal(parseCardTopupAmountToE6('143335.59', 'CAD'), 143_335_590_000n)
	assert.equal(parseCardTopupAmountToE6('100.5', 'JPY'), undefined)
	assert.equal(parseCardTopupAmountToE6('100.123', 'CAD'), undefined)
	assert.equal(parseCardTopupAmountToE6('1000.00', 'JPY'), 1_000_000_000n)
	assert.equal(parseCardTopupAmountToE6('1000.0', 'JPY'), 1_000_000_000n)
	assert.equal(parseCardTopupAmountToE6('100.120', 'CAD'), 100_120_000n)
	assert.equal(parseCardTopupAmountToE6('100.123', 'CAD'), undefined)
	assert.equal(parseCardTopupAmountToE6('50,000', 'CAD'), 50_000_000_000n)
})

test('USDC card cap avoids a second truncation and metadata cap is the source when stricter', () => {
	for (const currency of ['CAD', 'USD', 'USDC']) {
		const exact = usdcTopupLimitDecision({ amountUsdc6: 100_000_000_000n, currency, snapshot: snapshot(), nowSec: 1_600 })
		const above = usdcTopupLimitDecision({ amountUsdc6: 100_000_000_001n, currency, snapshot: snapshot(), nowSec: 1_600 })
		assert.equal(exact.ok, true, `${currency} exact 100k USDC`)
		assert.equal(above.ok, false, `${currency} 100k USDC plus one`)
	}
	const usd = validateCardTopupAmount({ currency: 'USD', amountFiat6: 1n, snapshot: snapshot({ timestamp: 0 }), maximumTopupE6: 80_000_000_000n })
	assert.deepEqual(usd, { ok: true, capE6: 80_000_000_000n, capSource: 'card_meta' })
	const cad = usdcCapFromCardTopupLimit({ currency: 'CAD', snapshot: snapshot(), nowSec: 1_600 })
	assert.equal(cad.ok && cad.capE6, 100_000_000_000n)
})

test('membership-fee decision uses metadata when present and chain fallback when metadata is indeterminate', () => {
	assert.equal(resolveCardMembershipFeeMode({ metadata: { baseMembership: { membershipFeeE6: '1000000' } } }), true)
	assert.equal(resolveCardMembershipFeeMode({ metadata: {}, chainMembershipFeeMode: true }), true)
	assert.equal(resolveCardMembershipFeeMode({ metadata: {}, chainMembershipFeeMode: false }), false)
	assert.equal(resolveCardMembershipFeeMode({ metadata: { tiers: [] }, chainMembershipFeeMode: true }), true)
	assert.equal(resolveCardMembershipFeeMode({ metadata: { tiers: [{ minUsdc6: '1000000' }] } }), false)
	assert.equal(resolveCardMembershipFeeMode({ metadata: { tiers: [] }, chainMembershipFeeMode: null }), null, 'chain read failure is indeterminate')
	const legacy = effectiveCardTopupCap({ currency: 'CAD', snapshot: snapshot(), maximumTopupE6: 50_000_000_000n, membershipFeeMode: true, nowSec: 1_600 })
	assert.equal(legacy.ok && legacy.capE6, 50_000_000_000n, 'baseMembership member card keeps the 50k cap')
	const unknownMode = effectiveCardTopupCap({ currency: 'CAD', snapshot: snapshot(), maximumTopupE6: 50_000_000_000n, membershipFeeMode: null, nowSec: 1_600 })
	assert.equal(unknownMode.ok && unknownMode.capE6, 50_000_000_000n, 'unknown mode does not receive the legacy exception')
	const legacyCallWithoutMode = effectiveCardTopupCap({ currency: 'CAD', snapshot: snapshot(), maximumTopupE6: 50_000_000_000n, nowSec: 1_600 })
	assert.equal(legacyCallWithoutMode.ok && legacyCallWithoutMode.capE6, 143_335_590_000n, 'existing undefined call retains its legacy behavior')
	assert.equal(mergeCardTopupMetadata('{"maximumTopup":50000}', { maxTopup: 90000 }).maximumTopup, 90000)
	assert.equal(mergeCardTopupMetadata('{"shareTokenMetadata":{"maximumTopup":50000}}', { maxTopup: 90000 }).maximumTopup, 90000)
	const member = source('MemberCard.ts')
	const reader = section(member, 'async function readCardTopupLimit', 'export async function nfcTopupValidateMintLimit')
	assert.match(reader, /readCard0FileRegistrySeed\(cardAddress\)/)
	assert.doesNotMatch(reader, /readShareTokenMetadataFromCard0File/)
	assert.match(reader, /try\s*\{[\s\S]*?card\.membershipFeeMode\(\)[\s\S]*?\}\s*catch/)
	const nfc = section(member, 'export async function nfcTopupValidateMintLimit', 'export async function cardTopupFiatLimitCheck')
	assert.match(nfc, /topupLimitFailure\('ORACLE_RATE_UNAVAILABLE', undefined, currency \?\? 'unknown', 'nfcTopupValidateMintLimit', input\.cardAddress, 'unknown', 'oracle_100k'\)/)
	const metadataValidator = section(member, 'export function validateCardTopupMetadata', 'function parseCreateCardBonusAmount')
	assert.match(metadataValidator, /\[topupLimit\]\[REJECT\].*path=validateCardTopupMetadata.*card=unknown.*currency=.*amount6=.*effectiveCap6=.*capSource=.*reason=/)
})

test('Stripe fulfillment allows a matching verified order with drift, but rejects missing or mismatched snapshots without refunds', () => {
	const valid = { kind: 'topup', verifiedAt: '1700000000', verifiedAmountFiat6: '12500000', amountFiat6: '12500000', verifiedCurrency: 'CAD', currency: 'CAD' }
	assert.equal(stripeFulfillmentTopupDecision({ ...valid, dynamicCapExceeded: true }), 'allow_with_drift_warning')
	assert.equal(stripeFulfillmentTopupDecision({ ...valid, dynamicCapExceeded: false }), 'allow')
	assert.equal(stripeFulfillmentTopupDecision({ ...valid, verifiedAt: '', dynamicCapExceeded: true }), 'reject_without_refund')
	assert.equal(stripeFulfillmentTopupDecision({ ...valid, verifiedAmountFiat6: '12500001', dynamicCapExceeded: false }), 'reject_without_refund')
	assert.equal(stripeFulfillmentTopupDecision({ ...valid, verifiedCurrency: 'USD', dynamicCapExceeded: false }), 'reject_without_refund')
	assert.equal(stripeFulfillmentTopupDecision({ ...valid, kind: 'charge', dynamicCapExceeded: false }), 'reject_without_refund')
})

test('source no longer contains the fixed 0.740 fallback or a hard-coded 50,000 card default', () => {
	for (const file of ['MemberCard.ts', 'util.ts']) {
		const text = source(file)
		assert.doesNotMatch(text, /CREATE_CARD_ORACLE_CAD_USDC_FALLBACK/)
		assert.doesNotMatch(text, /0\.740/)
		assert.doesNotMatch(text, /(?:50_?000)(?:\.0+)?\s*(?:USDC|USD)?\s*(?:default|max(?:imum)?Topup)?/i)
	}
})

test('createCardPreCheck metadata policy sets non-member 10万折算 cap and strictly checks membership amounts', () => {
	const cadCap = resolveCardTopupCapForCurrency('CAD', snapshot(), 1_600)
	assert.equal(cadCap.ok, true)
	if (!cadCap.ok) return
	const nonMember = cardTopupMetadataPolicy({ currency: 'CAD', metadata: {}, oracleCapE6: cadCap.capE6, membershipFeeMode: false, defaultMinimumE6: 1_000_000n })
	assert.deepEqual(nonMember, { ok: true, minimumTopupE6: 1_000_000n, maximumTopupE6: 143_335_590_000n })
	const nonMemberEmpty = cardTopupMetadataPolicy({ currency: 'CAD', metadata: { minimumTopup: '', maximumTopup: '' }, oracleCapE6: cadCap.capE6, membershipFeeMode: false, defaultMinimumE6: 1_000_000n })
	assert.deepEqual(nonMemberEmpty, nonMember, 'non-member empty strings preserve defaults')
	const memberEmpty = cardTopupMetadataPolicy({ currency: 'CAD', metadata: { minimumTopup: '', maximumTopup: '' }, oracleCapE6: cadCap.capE6, membershipFeeMode: true })
	assert.deepEqual(memberEmpty, { ok: false, errorCode: 'INVALID_TOPUP_LIMIT', statusCode: 400 }, 'membership empty strings follow strict N1 precision validation')
	assert.equal(Number(nonMember.maximumTopupE6) / 1_000_000, 143335.59, 'the handler serializes CAD as two decimal places')
	for (const value of ['50000', '67567']) {
		assert.equal(cardTopupMetadataPolicy({ currency: 'CAD', metadata: { maximumTopup: value }, oracleCapE6: cadCap.capE6, membershipFeeMode: true }).ok, true, `legacy ${value}`)
	}
	assert.equal(cardTopupMetadataPolicy({ currency: 'CAD', metadata: { maximumTopup: '143335.59' }, oracleCapE6: cadCap.capE6, membershipFeeMode: true }).ok, true, 'membership exact cap')
	assert.equal(cardTopupMetadataPolicy({ currency: 'CAD', metadata: { maximumTopup: '143335.60' }, oracleCapE6: cadCap.capE6, membershipFeeMode: true }).ok, false, 'membership + one minor unit')
	assert.equal(cardTopupMetadataPolicy({ currency: 'CAD', metadata: { maximumTopup: '143335.61' }, oracleCapE6: cadCap.capE6, membershipFeeMode: true }).ok, false, 'membership + two minor units')
	assert.equal(parseCardTopupAmountToE6('100.5', 'JPY'), undefined, 'JPY decimal input rejected')
	const createSource = source('MemberCard.ts')
	assert.match(createSource, /const topupMetadataCheck = cardTopupMetadataPolicy\(/)
})

test('updateCardShareMetadata and cardUpdateTiers policy accepts exact cap, rejects +1 minor and stale non-USD Oracle', () => {
	const exact = validateCardTopupMetadataPolicy({ currency: 'CAD', metadata: { maximumTopup: '143335.59' }, snapshot: snapshot(), nowSec: 1_600 })
	assert.equal(exact.ok, true)
	const above = validateCardTopupMetadataPolicy({ currency: 'CAD', metadata: { maximumTopup: '143335.60' }, snapshot: snapshot(), nowSec: 1_600 })
	assert.deepEqual(above, { ok: false, errorCode: 'TOPUP_LIMIT_EXCEEDED', statusCode: 400 })
	const stale = validateCardTopupMetadataPolicy({ currency: 'CAD', metadata: { maximumTopup: '50000' }, snapshot: snapshot({ timestamp: 1_000 }), nowSec: 1_601 })
	assert.deepEqual(stale, { ok: false, errorCode: 'ORACLE_RATE_UNAVAILABLE', statusCode: 503 })
	const server = source('endpoint/beamioServer.ts')
	const updateCardRoute = section(server, "router.post('/updateCardShareMetadata'", '/** 已发行 coupon metadata 更新')
	const updateTiersRoute = section(server, "router.post('/cardUpdateTiers'", "router.post('/AAtoEOA'")
	assert.match(updateCardRoute, /validateCardTopupMetadata\(/)
	assert.match(updateTiersRoute, /validateCardTopupMetadata\(/)
})

test('NFC prepare and direct mint limits allow exact cap, reject +1 minor, and allow free membership claims', () => {
	const cap = resolveCardTopupCapForCurrency('CAD', snapshot(), 1_600)
	assert.equal(cap.ok, true)
	if (!cap.ok) return
	for (const path of ['nfcTopupPreparePayload', 'nfcTopupValidateMintLimit']) {
		assert.equal(nfcTopupLimitDecision({ currency: 'CAD', amountFiat6: cap.capE6, snapshot: snapshot(), nowSec: 1_600 }).ok, true, `${path} exact`)
		assert.equal(nfcTopupLimitDecision({ currency: 'CAD', amountFiat6: cap.capE6 + 10_000n, snapshot: snapshot(), nowSec: 1_600 }).ok, false, `${path} +1 minor`)
		assert.equal(nfcTopupLimitDecision({ currency: 'CAD', amountFiat6: 0n, snapshot: snapshot(), nowSec: 1_600 }).ok, true, `${path} free claim`)
	}
	assert.match(source('MemberCard.ts'), /const validation = nfcTopupLimitDecision\(/)
	assert.match(source('MemberCard.ts'), /const result = nfcTopupLimitDecision\(/)
	assert.equal(shouldBypassDirectNfcMintLimit({ points6: 0n, membershipFeeFiat6: 0n }), true)
	assert.equal(shouldBypassDirectNfcMintLimit({ points6: 0n, membershipFeeFiat6: 5_000_000n }), false)
	assert.match(source('MemberCard.ts'), /shouldBypassDirectNfcMintLimit\(input\)/)
	assert.match(source('MemberCard.ts'), /metadata\.maximumTopup \?\? metadata\.maxTopup/)
	assert.match(source('MemberCard.ts'), /if \(amountCurrency6 > 0n\)/)
	assert.match(source('endpoint/beamioServer.ts'), /nfcTopupValidateMintLimit\(/)
})

test('USDC top-up and purchasingCard policies enforce global and card maxima without Oracle-error Master fallback', () => {
	const cap = resolveCardTopupCapForCurrency('CAD', snapshot(), 1_600)
	assert.equal(cap.ok, true)
	if (!cap.ok) return
	const atGlobal = usdcTopupLimitDecision({ amountUsdc6: '100000000000', currency: 'CAD', snapshot: snapshot(), nowSec: 1_600 })
	assert.equal(atGlobal.ok, true)
	const aboveGlobal = usdcTopupLimitDecision({ amountUsdc6: '100000000001', currency: 'CAD', snapshot: snapshot(), nowSec: 1_600 })
	assert.equal(aboveGlobal.ok, false)
	const cardLimit = usdcTopupLimitDecision({ amountUsdc6: 1n, currency: 'CAD', snapshot: snapshot(), maximumTopupE6: 50_000_000_000n, membershipFeeMode: true, nowSec: 1_600 })
	assert.equal(cardLimit.ok, true)
	if (!cardLimit.ok) return
	const atCardLimit = usdcTopupLimitDecision({ amountUsdc6: cardLimit.capE6, currency: 'CAD', snapshot: snapshot(), maximumTopupE6: 50_000_000_000n, membershipFeeMode: true, nowSec: 1_600 })
	assert.equal(atCardLimit.ok, true)
	const overCardLimit = usdcTopupLimitDecision({ amountUsdc6: cardLimit.capE6 + 1n, currency: 'CAD', snapshot: snapshot(), maximumTopupE6: 50_000_000_000n, membershipFeeMode: true, nowSec: 1_600 })
	assert.equal(overCardLimit.ok, false)
	assert.equal(shouldForwardPurchasingCardPrecheck({ success: false, errorCode: 'TOPUP_LIMIT_EXCEEDED', error: 'limit' }), false)
	assert.equal(shouldForwardPurchasingCardPrecheck({ success: false, errorCode: 'ORACLE_RATE_UNAVAILABLE', error: 'oracle' }), false)
	assert.deepEqual(purchasingCardPrecheckError({ error: 'Oracle rate unavailable' }), { errorCode: 'ORACLE_RATE_UNAVAILABLE', statusCode: 503 })
	assert.equal(shouldForwardPurchasingCardPrecheck({ success: false, ...purchasingCardPrecheckError({ error: 'Oracle rate unavailable' }), error: 'Oracle rate unavailable' }), false)
	assert.equal(shouldForwardPurchasingCardPrecheck({ success: false, error: 'oracle not configured' }), true, 'legacy generic quote fallback remains')
	const server = source('endpoint/beamioServer.ts')
	const master = source('endpoint/beamioMaster.ts')
	const route = section(server, "router.post('/purchasingCard'", "router.post('/usdcTopup'")
	const denialStart = route.indexOf('if (!preCheck.success)')
	const masterForward = route.indexOf("postLocalhost ('/api/purchasingCard'")
	assert.ok(denialStart >= 0 && masterForward > denialStart)
	assert.doesNotMatch(route.slice(denialStart, masterForward), /postLocalhost/)
	assert.match(route, /shouldForwardPurchasingCardPrecheck\(preCheck\)/)
	const member = source('MemberCard.ts')
	const usdcPrecheck = section(member, 'export const usdcTopupPreCheck', 'export const quoteUSDCForPoints')
	assert.match(usdcPrecheck, /purchasingCardPreCheck\(cardAddress, normalizedUsdcAmount, from\)/)
	assert.match(usdcPrecheck, /cardChain === 'conet'/)
	assert.match(server, /router\.post\('\/usdcTopup'[\s\S]*?usdcTopupPreCheck\(/)
	assert.match(source('cardTopupLimit.ts'), /currency === 'USD' \|\| currency === 'USDC'/)
	for (const routeName of ['createCheckout', 'createPaymentIntent', 'createTerminalPaymentIntent']) {
		const route = section(master, `router.post('/merchantCardStripe/${routeName}'`, "router.post('/merchantCardStripe/")
		assert.match(route, /if \('success' in result && !result\.success\) return res\.status\(result\.statusCode\)/, `${routeName} returns Stripe guard error status`)
	}
})

test('Stripe Checkout, PaymentIntent and Terminal verify card-currency amount before create; charge is exempt', () => {
	const limit = CARD_TOPUP_USDC_CAP_E6
	assert.equal(stripeTopupOrderCapDecision({ kind: 'topup', amountFiat6: String(limit), capE6: limit }).ok, true)
	assert.equal(stripeTopupOrderCapDecision({ kind: 'topup', amountFiat6: String(limit + 10_000n), capE6: limit }).ok, false)
	assert.deepEqual(stripeTopupOrderCapDecision({ kind: 'charge', amountFiat6: String(limit + 10_000n) }), { ok: true, capSource: 'charge_exempt' })
	const stripe = source('endpoint/merchantCardStripe.ts')
	const checkout = section(stripe, 'export async function createMerchantCardStripeCheckoutSession', '/** Creates a PaymentIntent')
	const paymentIntent = section(stripe, 'export async function createMerchantCardStripePaymentIntent', '/**\n * Creates the server-side objects')
	const terminal = section(stripe, 'export async function createMerchantCardStripeTerminalPaymentIntent', 'export async function')
	for (const [name, block, create] of [
		['Checkout', checkout, 'stripe.checkout.sessions.create'],
		['PaymentIntent', paymentIntent, 'stripeClient().paymentIntents.create'],
		['Terminal', terminal, 'stripe.paymentIntents.create'],
	] as const) {
		const guard = block.indexOf('verifiedStripeTopupMetadata(params)')
		assert.ok(guard >= 0 && block.indexOf(create) > guard, `${name} guard precedes Stripe create`)
		assert.match(block.slice(guard), /if \(!topupLimitGuard\.success\) return topupLimitGuard/)
	}
	assert.match(terminal, /verifiedStripeTopupMetadata\(params\)/)
	assert.match(terminal, /amount_fiat6: params\.amountFiat6/)
	assert.match(stripe, /amountFiat6: params\.amountFiat6/)
	assert.match(stripe, /if \(params\.kind === 'charge'\) return \{ success: true, metadata: \{\} \}/)
	assert.equal(stripeTopupOrderCapDecision({ kind: 'topup', amountFiat6: '90000000', capE6: 100_000_000n }).ok, true, 'Terminal guard uses the original card-currency amount')
})

test('both Stripe fulfillment paths warn on verified drift, reject invalid records, and never call refunds.create', () => {
	const stripe = source('endpoint/merchantCardStripe.ts')
	const session = section(stripe, 'export async function fulfillMerchantCardStripeSession', 'export async function fulfillMerchantCardStripePaymentIntent')
	const intent = section(stripe, 'export async function fulfillMerchantCardStripePaymentIntent', 'export async function')
	for (const [name, block] of [['Checkout', session], ['PaymentIntent', intent]] as const) {
		assert.match(block, /stripeFulfillmentTopupDecision/)
		assert.match(block, /WARN_FULFILL_DRIFT/)
		assert.doesNotMatch(block, /refunds\.create/)
		assert.match(block, /reject_without_refund/)
		assert.match(block, /fulfillment_failed/)
		assert.match(block, /\[topupLimit\]\[REJECT\]/)
		assert.ok(block.length > 0, `${name} fulfillment source read`)
	}
})

test('HTTP routes preserve Oracle errors and Stripe Master status without changing generic postLocalhost behavior', () => {
	const server = source('endpoint/beamioServer.ts')
	const usdcRoute = section(server, "router.post('/usdcTopup'", "router.post('/merchantCardStripe/")
	assert.match(usdcRoute, /res\.status\(preCheck\.statusCode \?\? 400\)/)
	assert.match(usdcRoute, /preCheck\.errorCode/)
	const treasury = section(server, 'if (treasuryBridgeOnly && recipientAaAddr)', 'if (clientTopupOnly &&')
	assert.match(treasury, /preparedTreasury\.statusCode \?\? 400/)
	assert.match(treasury, /preparedTreasury\.errorCode/)
	assert.match(treasury, /ORACLE_RATE_UNAVAILABLE/)
	for (const route of ['createCheckout', 'createPaymentIntent', 'createTerminalPaymentIntent']) {
		assert.match(server, new RegExp(`postLocalhostBufferResponse\\('/api/merchantCardStripe/${route}'`))
	}
	assert.match(server, /res\.status\(master\.statusCode\)\.type\('application\/json'\)/)
	assert.match(server, /res\.pipe\(_res\)/, 'generic postLocalhost stream behavior stays unchanged')
	assert.match(source('MemberCard.ts'), /maxUsdc6: maxUsdc\.capE6\.toString\(\)/)
})

test('handler sources redact low-level top-up exceptions and keep them in internal logs', () => {
	const member = source('MemberCard.ts')
	for (const line of [
		"logger(Colors.red(`[topupLimit] limit read failed:",
		"return { error: 'Card top-up limit could not be confirmed, please retry shortly.'",
	]) assert.ok(member.includes(line))
	assert.doesNotMatch(member, /Card top-up limit could not be confirmed: \$\{error\?\.shortMessage/)
	const server = source('endpoint/beamioServer.ts')
	assert.match(server, /Card currency could not be confirmed, please retry shortly\./)
})

test('source structure puts all Stripe order guards before create and cap-denial branches return before purchasingCard Master forwarding', () => {
	const stripe = source('endpoint/merchantCardStripe.ts')
	const server = source('endpoint/beamioServer.ts')
	const checkout = section(stripe, 'export async function createMerchantCardStripeCheckoutSession', '/** Creates a PaymentIntent')
	const paymentIntent = section(stripe, 'export async function createMerchantCardStripePaymentIntent', '/**\n * Creates the server-side objects')
	const terminal = section(stripe, 'export async function createMerchantCardStripeTerminalPaymentIntent', 'export async function')
	assert.match(checkout, /verifiedStripeTopupMetadata\(params\)/)
	assert.match(paymentIntent, /verifiedStripeTopupMetadata\(params\)/)
	assert.match(terminal, /verifiedStripeTopupMetadata\(params\)/)
	const purchasing = section(server, "router.post('/purchasingCard'", "router.post('/usdcTopup'")
	const reject = purchasing.indexOf('if (!preCheck.success)')
	const returnAt = purchasing.indexOf('return res.status(preCheck.statusCode', reject)
	const forwardAt = purchasing.indexOf("postLocalhost ('/api/purchasingCard'", reject)
	assert.ok(reject >= 0 && returnAt > reject && forwardAt > returnAt)
	assert.doesNotMatch(purchasing.slice(reject, forwardAt), /postLocalhost/)
})
