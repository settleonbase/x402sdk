import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

const originalFetch = globalThis.fetch
globalThis.fetch = async (input: RequestInfo | URL) => {
	throw new Error(`Unexpected network request in offline test: ${String(input)}`)
}

const readSource = (relativePath: string) =>
	readFileSync(path.resolve(process.cwd(), relativePath), 'utf8')

function loadFunctions(relativePath: string, names: string[], globals: Record<string, unknown> = {}) {
	const source = readSource(relativePath)
	const sourceFile = ts.createSourceFile(relativePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
	const declarations = names.map((name) => {
		const declaration = sourceFile.statements.find(
			(statement): statement is ts.FunctionDeclaration =>
				ts.isFunctionDeclaration(statement) && statement.name?.text === name,
		)
		assert.ok(declaration, `Missing function ${name} in ${relativePath}`)
		return declaration.getText(sourceFile).replace(/^export\s+/, '')
	})
	const js = ts.transpileModule(declarations.join('\n'), {
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
	}).outputText
	const context = { ...globals } as Record<string, unknown>
	vm.createContext(context)
	vm.runInContext(`${js}\n${names.map((name) => `this[${JSON.stringify(name)}] = ${name}`).join('\n')}`, context)
	return context as Record<string, (...args: any[]) => any>
}

test('Stripe Connect redirect URI keeps env > masterSetup > beamio.ca default and logs only retired hostname', () => {
	const messages: string[] = []
	const fn = loadFunctions('src/endpoint/stripeBeamio.ts', ['getStripeConnectRedirectUri'], {
		masterSetup: {},
		process: { env: {} },
		URL,
		logger: (message: string) => messages.push(message),
	}).getStripeConnectRedirectUri
	assert.equal(fn(), 'https://beamio.ca/api/merchantCardStripe/oauth/callback')

	const masterFn = loadFunctions('src/endpoint/stripeBeamio.ts', ['getStripeConnectRedirectUri'], {
		masterSetup: { StripeConnectRedirectUri: 'https://legacy.beamio.app/callback?secret=do-not-log' },
		process: { env: {} },
		URL,
		logger: (message: string) => messages.push(message),
	}).getStripeConnectRedirectUri
	assert.equal(masterFn(), 'https://legacy.beamio.app/callback?secret=do-not-log')
	assert.equal(messages.length, 1)
	assert.equal(messages[0], '[stripeBeamio] Stripe Connect redirect uses non-Beamio.ca host: legacy.beamio.app')
	assert.doesNotMatch(messages[0], /secret|https:/)

	const envFn = loadFunctions('src/endpoint/stripeBeamio.ts', ['getStripeConnectRedirectUri'], {
		masterSetup: { StripeConnectRedirectUri: 'https://master.example/callback' },
		process: { env: { STRIPE_CONNECT_REDIRECT_URI: 'https://env.example/callback' } },
		URL,
		logger: (message: string) => messages.push(message),
	}).getStripeConnectRedirectUri
	assert.equal(envFn(), 'https://env.example/callback')
})

test('Stripe OAuth authorization URL uses Stripe origin and the new redirect URI', () => {
	const build = loadFunctions('src/endpoint/merchantCardStripe.ts', [
		'buildStripeConnectOAuthAuthorizationUrl',
	], { URLSearchParams }).buildStripeConnectOAuthAuthorizationUrl
	const result = new URL(build({
		clientId: 'ca_test',
		state: 'state-test',
		redirectUri: 'https://beamio.ca/api/merchantCardStripe/oauth/callback',
	}))
	assert.equal(result.origin, 'https://connect.stripe.com')
	assert.equal(result.searchParams.get('redirect_uri'), 'https://beamio.ca/api/merchantCardStripe/oauth/callback')
	assert.doesNotMatch(result.toString(), /beamio\.app/)
})

test('OAuth completion HTML success and error branches use the exact Merchant OS origin', () => {
	const render = loadFunctions('src/endpoint/beamioServer.ts', [
		'renderMerchantCardStripeOAuthCompletionHtml',
	]).renderMerchantCardStripeOAuthCompletionHtml
	for (const status of ['success', 'error'] as const) {
		const html = render({ status, cardAddress: '0xabc', message: 'done' })
		assert.match(html, /href="https:\/\/biz\.beamio\.ca\/biz\/#\//)
		assert.match(html, /postMessage\(result, 'https:\/\/biz\.beamio\.ca'\)/)
		assert.doesNotMatch(html, /biz\.beamio\.app|postMessage\([^,]+,\s*['"]\*['"]\)/)
	}
	const trustedCallbackOrigin = new URL('https://beamio.ca').origin
	const accepts = (origin: string, sourceMatches: boolean, cardMatches: boolean) =>
		origin === trustedCallbackOrigin && sourceMatches && cardMatches
	assert.equal(accepts('https://beamio.ca', true, true), true)
	assert.equal(accepts('https://beamio.app', true, true), false)
	assert.equal(accepts('https://beamio.ca', false, true), false)
	assert.equal(accepts('https://beamio.ca', true, false), false)
})

test('all Stripe Checkout return URLs use their approved hosts and preserve paths', () => {
	const cardUrls = loadFunctions('src/endpoint/merchantCardStripe.ts', [
		'merchantCardStripeCheckoutReturnUrls',
	], { APP_BASE_URL: 'https://beamio.ca' }).merchantCardStripeCheckoutReturnUrls
	const giftUrls = cardUrls({ kind: 'gift', cardAddress: '0xabc' })
	const topupUrls = cardUrls({ kind: 'topup', cardAddress: '0xabc' })
	assert.equal(giftUrls.successUrl, 'https://beamio.ca/gift/0xabc?session_id={CHECKOUT_SESSION_ID}')
	assert.equal(giftUrls.cancelUrl, 'https://beamio.ca/gift/0xabc?cancelled=1&session_id={CHECKOUT_SESSION_ID}')
	assert.equal(topupUrls.successUrl, 'https://beamio.ca/app/#/stripe-payment-return?session_id={CHECKOUT_SESSION_ID}')
	assert.equal(topupUrls.cancelUrl, 'https://beamio.ca/app/#/stripe-payment-return?cancelled=1&session_id={CHECKOUT_SESSION_ID}')
	const fuel = loadFunctions('src/endpoint/fuelPackStripe.ts', [
		'getFuelPackStripeReturnBase', 'fuelPackStripeSuccessUrl', 'fuelPackStripeCancelUrl',
	], { process: { env: {} } })
	const kit = loadFunctions('src/endpoint/merchantKitStripe.ts', [
		'getMerchantKitStripeReturnBase', 'merchantKitStripeSuccessUrl', 'merchantKitStripeCancelUrl',
	], { process: { env: {} } })
	assert.ok(fuel.fuelPackStripeSuccessUrl().startsWith('https://biz.beamio.ca/biz/native-pos'))
	assert.ok(fuel.fuelPackStripeCancelUrl().startsWith('https://biz.beamio.ca/biz/native-pos'))
	assert.ok(kit.merchantKitStripeSuccessUrl().startsWith('https://biz.beamio.ca/biz/native-pos'))
	assert.ok(kit.merchantKitStripeCancelUrl().startsWith('https://biz.beamio.ca/biz/native-pos'))
	assert.equal(new URL(fuel.fuelPackStripeSuccessUrl()).origin + '/biz', 'https://biz.beamio.ca/biz')
	assert.equal(new URL(kit.merchantKitStripeSuccessUrl()).origin + '/biz', 'https://biz.beamio.ca/biz')
	;(fuel.process as { env: Record<string, string> }).env.FUEL_PACK_STRIPE_RETURN_BASE = 'https://fuel.example/return/'
	;(kit.process as { env: Record<string, string> }).env.MERCHANT_KIT_STRIPE_RETURN_BASE = 'https://kit.example/return/'
	assert.ok(fuel.fuelPackStripeSuccessUrl().startsWith('https://fuel.example/return/native-pos'))
	assert.ok(kit.merchantKitStripeSuccessUrl().startsWith('https://kit.example/return/native-pos'))
	for (const url of [fuel.fuelPackStripeSuccessUrl(), kit.merchantKitStripeSuccessUrl()]) {
		assert.notEqual(new URL(url).origin + '/biz', 'https://beamio.ca/biz')
	}
	const merchantCard = readSource('src/endpoint/merchantCardStripe.ts')
	assert.match(merchantCard, /const APP_BASE_URL = 'https:\/\/beamio\.ca'/)
	assert.match(merchantCard, /success_url: merchantCardStripeCheckoutReturnUrls\(/)
	assert.match(merchantCard, /cancel_url: merchantCardStripeCheckoutReturnUrls\(/)
})

test('fragment proxy accepts current and legacy inbound hosts without accepting lookalikes', () => {
	const fragment = loadFunctions('src/endpoint/beamioFragmentImageProxy.ts', [
		'normalizeFragmentHash', 'parseFragmentHashFromImageUrl', 'beamioPublicApiOrigin',
		'beamioAppFragmentProxyUrl', 'explorerProxyImageUrl',
	], { URL, URLSearchParams, process: { env: {} } })
	const hash = `0x${'a'.repeat(64)}`
	assert.equal(fragment.beamioPublicApiOrigin(), 'https://beamio.ca')
	assert.equal(fragment.parseFragmentHashFromImageUrl(`https://beamio.ca/api/fragment?hash=${hash}`), hash)
	assert.equal(fragment.parseFragmentHashFromImageUrl(`https://cdn.beamio.ca/api/fragment?hash=${hash}`), hash)
	assert.equal(fragment.explorerProxyImageUrl(`https://beamio.app/api/fragment?hash=${hash}`),
		`https://beamio.ca/api/fragment?hash=${hash}`)
	assert.equal(fragment.parseFragmentHashFromImageUrl(`https://beamio.ca.evil.com/api/fragment?hash=${hash}`), null)
	assert.equal(fragment.parseFragmentHashFromImageUrl(`https://beamio.app.evil.com/api/fragment?hash=${hash}`), null)
})

test('all three backend fetch targets use beamio.ca while migration DB URI stays deferred', () => {
	const message = readSource('src/BeamioMessage.ts')
	const util = readSource('src/util.ts')
	const migration = readSource('src/endpoint/longDhangConetMigration.ts')
	assert.match(message, /const beamioApi = 'https:\/\/beamio\.ca'/)
	assert.match(util, /const beamioApi = 'https:\/\/beamio\.ca'/)
	assert.match(migration, /const CARD_METADATA_FETCH_BASE_URI = 'https:\/\/beamio\.ca\/api\/metadata\/0x'/)
	assert.match(migration, /const CARD_METADATA_BASE_URI = 'https:\/\/beamio\.app\/api\/metadata\/0x'/)
	assert.match(migration, /const url = `\$\{CARD_METADATA_FETCH_BASE_URI\}/)
	assert.match(migration, /uri: CARD_METADATA_BASE_URI,/)
	assert.match(migration, /uri: CARD_METADATA_BASE_URI,/)
})

test.after(() => {
	globalThis.fetch = originalFetch
})
