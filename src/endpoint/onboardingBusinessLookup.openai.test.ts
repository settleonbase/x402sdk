import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
	buildOpenAiAttachmentParts,
	createFixedWindowRateLimiter,
	pickAllowlistedImageUrl,
	sanitizeCandidate,
	type OnboardingBusinessLookupCandidate,
} from './onboardingBusinessLookup.js'
import {
	beamioActionResult,
	beamioActionInvalidUserTextResult,
	beamioActionMissingKeyResult,
	beamioActionUpstreamErrorResult,
	createOpenAiClient,
	OPENAI_API_BASE_URL,
	OPENAI_LIGHT_MODEL,
	OPENAI_SEARCH_MODEL,
	parseOpenAiCandidatesText,
	withOpenAiBudget,
	type OpenAiRequest,
} from './openAiClient.js'

describe('OpenAI client request construction', () => {
	it('uses standard model with web search and no schema for Discover Pass 1', async () => {
		assert.equal(new URL(OPENAI_API_BASE_URL).protocol, 'https:')
		let request: OpenAiRequest | undefined
		const client = createOpenAiClient({
			getApiKey: () => 'sk-test-REDACTME',
			createResponse: async (value) => {
				request = value
				return { output_text: 'evidence' }
			},
		})
		const result = await client.generateText({ prompt: 'find a business', timeoutMs: 25_000, search: true })
		assert.equal(result.status, 'ok')
		assert.equal(request?.model, OPENAI_SEARCH_MODEL)
		assert.deepEqual(request?.tools, [{ type: 'web_search', search_context_size: 'low' }])
		assert.equal(request?.text, undefined)
		assert.equal(request?.store, false)
	})

	it('uses the light model and strict JSON schema for structured calls', async () => {
		let request: OpenAiRequest | undefined
		const client = createOpenAiClient({
			getApiKey: () => 'sk-test-REDACTME',
			createResponse: async (value) => {
				request = value
				return { output_text: '{"candidates":[]}' }
			},
		})
		const schema = {
			type: 'object' as const,
			properties: { candidates: { type: 'array' } },
			required: ['candidates'],
			additionalProperties: false as const,
		}
		const result = await client.generateJson({ prompt: 'extract', schemaName: 'businesses', schema, timeoutMs: 15_000 })
		assert.equal(result.status, 'ok')
		assert.equal(request?.model, OPENAI_LIGHT_MODEL)
		assert.equal(request?.text?.format.strict, true)
		assert.deepEqual(request?.text?.format.schema.required, ['candidates'])
		assert.equal(request?.text?.format.schema.additionalProperties, false)
	})

	it('does not read configuration or call the client for missing or blank keys', async () => {
		let calls = 0
		for (const key of [undefined, '   ']) {
			const client = createOpenAiClient({
				getApiKey: () => key,
				createResponse: async () => {
					calls++
					return { output_text: '' }
				},
			})
			assert.deepEqual(await client.generateText({ prompt: 'x', timeoutMs: 20_000 }), { status: 'no_key' })
		}
		assert.equal(calls, 0)
	})

	it('redacts credentials and stops after authentication, rate, server, and quota errors', async () => {
		for (const [status, code] of [[401, 'invalid_api_key'], [429, 'rate_limit_exceeded'], [500, 'server_error'], [429, 'insufficient_quota']] as const) {
			const logged: string[] = []
			let calls = 0
			const client = createOpenAiClient({
				getApiKey: () => 'sk-test-REDACTME',
				log: (message) => logged.push(message),
				createResponse: async () => {
					calls++
					const error = new Error('upstream failed sk-test-REDACTME') as Error & { status: number; code: string }
					error.status = status
					error.code = code
					throw error
				},
			})
			const result = await client.generateText({ prompt: 'x', timeoutMs: 20_000 })
			assert.equal(result.status, 'failed')
			assert.equal(calls, 1)
			assert.match(logged[0], /\[redacted\]/)
			assert.doesNotMatch(logged[0], /sk-test-REDACTME/)
		}
	})

	it('applies the remaining per-request AI budget and disables SDK retries', async () => {
		let timeout = 0
		let maxRetries = -1
		const client = createOpenAiClient({
			getApiKey: () => 'sk-test-REDACTME',
			createResponse: async (_request, options) => {
				timeout = options.timeout
				maxRetries = options.maxRetries
				return { output_text: 'ok' }
			},
		})
		await withOpenAiBudget(25, () => client.generateText({ prompt: 'x', timeoutMs: 25_000 }))
		assert.ok(timeout > 0 && timeout <= 25)
		assert.equal(maxRetries, 0)
	})

	it('safely degrades empty output, malformed JSON, and missing candidate fields', () => {
		assert.deepEqual(parseOpenAiCandidatesText(''), [])
		assert.equal(parseOpenAiCandidatesText('{'), null)
		assert.deepEqual(parseOpenAiCandidatesText('{"unexpected":true}'), [])
	})
})

describe('attachment and business output safeguards', () => {
	it('sends DOCX as text, PDF as inline file data, and image as data URL', async () => {
		const parts = await buildOpenAiAttachmentParts([
			{ filename: 'menu.docx', kind: 'docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', base64: 'eA==', byteLength: 1, text: 'synthetic menu text' },
			{ filename: 'menu.pdf', kind: 'pdf', mimeType: 'application/pdf', base64: 'JVBERiQ=', byteLength: 5 },
			{ filename: 'card.png', kind: 'png', mimeType: 'image/png', base64: 'aW1hZ2U=', byteLength: 5 },
		])
		assert.ok(parts.some((part) => part.type === 'input_text' && part.text.includes('synthetic menu text')))
		assert.ok(parts.some((part) => part.type === 'input_file' && part.filename === 'menu.pdf' && part.file_data === 'JVBERiQ='))
		assert.ok(parts.some((part) => part.type === 'input_image' && part.image_url.startsWith('data:image/png;base64,')))
		assert.equal(parts.filter((part) => part.type === 'input_file').length, 1)
	})

	it('converts a GIF first frame to inline PNG data', async () => {
		const gif = 'R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
		const parts = await buildOpenAiAttachmentParts([
			{ filename: 'card.gif', kind: 'gif', mimeType: 'image/gif', base64: gif, byteLength: Buffer.from(gif, 'base64').length },
		])
		const image = parts.find((part) => part.type === 'input_image')
		assert.equal(image?.type, 'input_image')
		if (image?.type === 'input_image') assert.match(image.image_url, /^data:image\/png;base64,/)
	})

	it('preserves all 15 candidate fields and rejects non-allowlisted Card Setup URLs', () => {
		const candidate = sanitizeCandidate({
			id: 'id-1', name: 'Synthetic Cafe', website: 'https://example.test', snippet: 'Cafe',
			channelKind: 'physical', category: 'food-beverage', orgType: 'sme', country: 'CA', city: 'Vancouver',
			province: 'BC', publicBio: 'Synthetic example',
		}, 0, '') as OnboardingBusinessLookupCandidate
		assert.deepEqual(Object.keys(candidate).sort(), [
			'id', 'name', 'website', 'snippet', 'channelKind', 'category', 'orgType', 'country', 'city', 'province', 'publicBio', 'street', 'phone', 'email', 'postalCode',
		].sort())
		assert.equal(pickAllowlistedImageUrl('https://attacker.test/logo.png', [{ url: 'https://example.test/logo.png', key: 'example.test/logo.png' }]), '')
	})

	it('limits each IP in a fixed window and resets at the window edge', () => {
		const allow = createFixedWindowRateLimiter(2, 60_000)
		assert.equal(allow('synthetic-ip', 1_000), true)
		assert.equal(allow('synthetic-ip', 2_000), true)
		assert.equal(allow('synthetic-ip', 3_000), false)
		assert.equal(allow('synthetic-ip', 61_000), true)
	})
})

describe('beamioAction response contract', () => {
	it('returns success and preserves the action object', () => {
		const action = { type: 'balance', params: { currency: 'USDC' } }
		assert.deepEqual(beamioActionResult(JSON.stringify(action)), { status: 200, body: { action } })
	})

	it('keeps the three AI parsing error responses unchanged', () => {
		assert.deepEqual(beamioActionResult(''), { status: 502, body: { error: 'Empty response from AI' } })
		assert.deepEqual(beamioActionResult('{'), { status: 502, body: { error: 'Invalid JSON from AI' } })
		assert.deepEqual(beamioActionResult('{"type":"balance"}'), { status: 502, body: { error: 'Invalid action structure from AI' } })
	})

	it('preserves input, missing-key, and generic upstream error status/body contracts', () => {
		assert.deepEqual(beamioActionInvalidUserTextResult(), { status: 400, body: { error: 'Missing or invalid userText' } })
		assert.deepEqual(beamioActionMissingKeyResult(), { status: 503, body: { error: 'AI service unavailable: OPENAI_API_KEY not configured' } })
		assert.deepEqual(beamioActionUpstreamErrorResult('temporary failure'), { status: 502, body: { error: 'temporary failure' } })
		assert.deepEqual(beamioActionUpstreamErrorResult('failed sk-test-REDACTME'), { status: 502, body: { error: 'failed [redacted]' } })
	})
})
