/**
 * StripeBeamio — 唯一现役 Stripe 账号 + 唯一 webhook 验签。
 * Merchant Kit Checkout 与 Consumer Onramp 共用；履约必须分轨。
 * 禁止读 `stripe_SecretKey` / `STRIPE_WEBHOOK_SECRET_EOA_USDC`。
 */
import Stripe from 'stripe'
import { masterSetup } from '../util'
import { logger } from '../logger'

export function getStripeBeamioSecretKey(): string {
	const setup = masterSetup as { StripeBeamio?: string }
	return (
		(typeof process !== 'undefined' && process.env?.STRIPE_SECRET_KEY?.trim()) ||
		setup.StripeBeamio?.trim() ||
		''
	)
}

export function getStripeBeamioWebhookSecret(): string {
	const setup = masterSetup as { STRIPE_WEBHOOK_SECRET_MERCHANT_KIT?: string }
	return (
		(typeof process !== 'undefined' && process.env?.STRIPE_WEBHOOK_SECRET_MERCHANT_KIT?.trim()) ||
		setup.STRIPE_WEBHOOK_SECRET_MERCHANT_KIT?.trim() ||
		''
	)
}

export function getStripeConnectClientId(): string {
	const setup = masterSetup as {
		/** Canonical API-host field for the Stripe Connect OAuth Client ID (`ca_…`). */
		StripeOAuthClient?: string
		/** Legacy aliases accepted while existing API-host configurations migrate. */
		StripeConnectClientId?: string
		stripeConnectClientId?: string
	}
	return (
		(typeof process !== 'undefined' && process.env?.STRIPE_CONNECT_CLIENT_ID?.trim()) ||
		setup.StripeOAuthClient?.trim() ||
		setup.StripeConnectClientId?.trim() ||
		setup.stripeConnectClientId?.trim() ||
		''
	)
}

/** Publishable key is safe to return to the browser; never expose StripeBeamio. */
export function getStripeBeamioPublishableKey(): string {
	const setup = masterSetup as { StripePublishableKey?: string }
	return (
		(typeof process !== 'undefined' && process.env?.STRIPE_PUBLISHABLE_KEY?.trim()) ||
		setup.StripePublishableKey?.trim() ||
		''
	)
}

export function getStripeConnectRedirectUri(): string {
	const setup = masterSetup as { StripeConnectRedirectUri?: string; stripeConnectRedirectUri?: string }
	const redirectUri = (
		(typeof process !== 'undefined' && process.env?.STRIPE_CONNECT_REDIRECT_URI?.trim()) ||
		setup.StripeConnectRedirectUri?.trim() ||
		'https://beamio.ca/api/merchantCardStripe/oauth/callback'
	)
	try {
		const host = new URL(redirectUri).hostname.toLowerCase()
		if (host !== 'beamio.ca' && !host.endsWith('.beamio.ca')) {
			logger(`[stripeBeamio] Stripe Connect redirect uses non-Beamio.ca host: ${host}`)
		}
	} catch {
		// Preserve the configured value; downstream Stripe validation reports invalid URIs.
	}
	return redirectUri
}

export function getStripeBeamioClient(): Stripe | null {
	const key = getStripeBeamioSecretKey()
	if (!key) return null
	return new Stripe(key)
}

export async function exchangeStripeConnectOAuthCode(code: string): Promise<Stripe.OAuthToken> {
	const stripe = getStripeBeamioClient()
	if (!stripe || !getStripeConnectClientId()) throw new Error('Stripe Connect OAuth is not configured on server')
	return stripe.oauth.token({
		grant_type: 'authorization_code',
		code,
	})
}

export function constructStripeBeamioEvent(
	rawBody: Buffer,
	sigHeader: string | string[] | undefined
): { ok: true; event: Stripe.Event } | { ok: false; error: string } {
	const whSecret = getStripeBeamioWebhookSecret()
	if (!whSecret) {
		return { ok: false, error: 'STRIPE_WEBHOOK_SECRET_MERCHANT_KIT not configured' }
	}
	const stripe = getStripeBeamioClient()
	if (!stripe) {
		return { ok: false, error: 'Stripe client not configured' }
	}
	const sig = typeof sigHeader === 'string' ? sigHeader : sigHeader?.[0] ?? ''
	try {
		return { ok: true, event: stripe.webhooks.constructEvent(rawBody, sig, whSecret) }
	} catch (e: unknown) {
		const msg = e instanceof Error ? e.message : String(e)
		return { ok: false, error: msg }
	}
}
