import assert from 'node:assert/strict'
import express, { Router } from 'express'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { describe, it } from 'node:test'
import { onboardingBusinessLookupHandler, onboardingBusinessCardSetupHandler } from './onboardingBusinessLookup.js'
import { registerBeamioActionRoute } from './beamioActionRoute.js'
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
	withOpenAiClient,
	type OpenAiRequest,
} from './openAiClient.js'

type RouteRegistrar = (router: Router, client: ReturnType<typeof createOpenAiClient>) => void

async function createRouteTestServer(register: RouteRegistrar) {
	const app = express()
	app.use(express.json({ limit: '2mb' }))
	const router = express.Router()
	let apiKey: string | undefined = 'sk-test-REDACTME'
	let respond: (request: OpenAiRequest) => Promise<string> = async () => '{"candidates":[]}'
	const requests: OpenAiRequest[] = []
	const client = createOpenAiClient({
		getApiKey: () => apiKey,
		createResponse: async (request) => {
			requests.push(request)
			return { output_text: await respond(request) }
		},
	})
	register(router, client)
	app.use('/api', router)
	const server = app.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const address = server.address() as AddressInfo
	return {
		requests,
		setKey(value: string | undefined) { apiKey = value },
		setResponse(value: (request: OpenAiRequest) => Promise<string>) { respond = value },
		async post(path: string, body: unknown, ip = `route-test-${Math.random()}`) {
			const response = await fetch(`http://127.0.0.1:${address.port}/api${path}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-real-ip': ip },
				body: JSON.stringify(body),
			})
			return { status: response.status, body: await response.json() as Record<string, unknown> }
		},
		async close() {
			server.close()
			await once(server, 'close')
		},
	}
}

function storedZipEntry(filename: string, content: string): Buffer {
	const name = Buffer.from(filename)
	const data = Buffer.from(content)
	const local = Buffer.alloc(30)
	local.writeUInt32LE(0x04034b50, 0)
	local.writeUInt16LE(20, 4)
	local.writeUInt16LE(0, 6)
	local.writeUInt16LE(0, 8)
	local.writeUInt32LE(data.length, 18)
	local.writeUInt32LE(data.length, 22)
	local.writeUInt16LE(name.length, 26)
	const localRecord = Buffer.concat([local, name, data])
	const central = Buffer.alloc(46)
	central.writeUInt32LE(0x02014b50, 0)
	central.writeUInt16LE(20, 4)
	central.writeUInt16LE(20, 6)
	central.writeUInt16LE(0, 8)
	central.writeUInt16LE(0, 10)
	central.writeUInt32LE(data.length, 20)
	central.writeUInt32LE(data.length, 24)
	central.writeUInt16LE(name.length, 28)
	const centralRecord = Buffer.concat([central, name])
	const eocd = Buffer.alloc(22)
	eocd.writeUInt32LE(0x06054b50, 0)
	eocd.writeUInt16LE(1, 8)
	eocd.writeUInt16LE(1, 10)
	eocd.writeUInt32LE(centralRecord.length, 12)
	eocd.writeUInt32LE(localRecord.length, 16)
	return Buffer.concat([localRecord, centralRecord, eocd])
}

function pdfUpload() {
	return [{ filename: 'menu.pdf', dataBase64: Buffer.from('%PDF-1.7 synthetic').toString('base64') }]
}

function beamioRouteRegistrar(router: Router, client: ReturnType<typeof createOpenAiClient>) {
	registerBeamioActionRoute(router, { client, buildPrompt: ({ userText }) => `synthetic prompt: ${userText}` })
}

function onboardingRouteRegistrar(router: Router, client: ReturnType<typeof createOpenAiClient>) {
	router.post('/onboardingBusinessLookup', (req, res) => {
		void withOpenAiClient(client, () => onboardingBusinessLookupHandler(req, res))
	})
	router.post('/onboardingBusinessCardSetup', (req, res) => {
		void withOpenAiClient(client, () => onboardingBusinessCardSetupHandler(req, res))
	})
}

function jsonSchemaFrom(request: OpenAiRequest | undefined) {
	const format = request?.text?.format
	if (!format || format.type !== 'json_schema') throw new Error('Expected strict JSON schema format')
	return format
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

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
		const format = jsonSchemaFrom(request)
		assert.equal(format.strict, true)
		assert.deepEqual(format.schema.required, ['candidates'])
		assert.equal(format.schema.additionalProperties, false)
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
		assert.ok(parts.some((part) => part.type === 'input_file' && part.filename === 'menu.pdf' && part.file_data === 'data:application/pdf;base64,JVBERiQ='))
		assert.ok(parts.some((part) => part.type === 'input_image' && typeof part.image_url === 'string' && part.image_url.startsWith('data:image/png;base64,')))
		assert.equal(parts.filter((part) => part.type === 'input_file').length, 1)
	})

	it('converts a GIF first frame to inline PNG data', async () => {
		const gif = 'R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
		const parts = await buildOpenAiAttachmentParts([
			{ filename: 'card.gif', kind: 'gif', mimeType: 'image/gif', base64: gif, byteLength: Buffer.from(gif, 'base64').length },
		])
		const image = parts.find((part) => part.type === 'input_image')
		assert.equal(image?.type, 'input_image')
		if (image?.type === 'input_image' && typeof image.image_url === 'string') assert.match(image.image_url, /^data:image\/png;base64,/)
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

describe('injected production HTTP routes', () => {
	it('runs lookup attachments through the registered route, uses its strict schema, and returns existing degraded status on failures', async () => {
		const server = await createRouteTestServer(onboardingRouteRegistrar)
		try {
			const success = await server.post('/onboardingBusinessLookup', { files: pdfUpload() })
			assert.equal(success.status, 200)
			assert.deepEqual(success.body, { ok: true, candidates: [] })
			const lookupRequest = server.requests.at(-1)
			assert.equal(lookupRequest?.model, OPENAI_LIGHT_MODEL)
			const lookupFormat = jsonSchemaFrom(lookupRequest)
			assert.equal(lookupFormat.strict, true)
			assert.equal(lookupFormat.schema.additionalProperties, false)
			assert.ok(Array.isArray(lookupFormat.schema.required) && lookupFormat.schema.required.includes('candidates'))
			const lookupMessage = Array.isArray(lookupRequest?.input)
				? lookupRequest.input.find((item) => 'content' in item && 'role' in item && item.role === 'user')
				: undefined
			const lookupContent = lookupMessage && 'content' in lookupMessage ? lookupMessage.content : undefined
			assert.ok(Array.isArray(lookupContent))
			assert.ok(lookupContent.some((part) => 'type' in part && part.type === 'input_file' && part.file_data === `data:application/pdf;base64,${pdfUpload()[0].dataBase64}`))

			server.setKey(undefined)
			assert.deepEqual(await server.post('/onboardingBusinessLookup', { files: pdfUpload() }), {
				status: 200, body: { ok: false, error: 'ai_unavailable' },
			})
			server.setKey('sk-test-REDACTME')
			server.setResponse(async () => { const error = new Error('upstream timed out'); error.name = 'AbortError'; throw error })
			assert.deepEqual(await server.post('/onboardingBusinessLookup', { files: pdfUpload() }), {
				status: 200, body: { ok: false, error: 'ai_unavailable' },
			})
			server.setResponse(async () => { const error = new Error('bad gateway'); Object.assign(error, { status: 502, code: 'upstream_error' }); throw error })
			assert.deepEqual(await server.post('/onboardingBusinessLookup', { files: pdfUpload() }), {
				status: 200, body: { ok: false, error: 'ai_unavailable' },
			})

			server.setResponse(async () => '{"candidates":[]}')
			for (let index = 0; index < 10; index++) {
				const limited = await server.post('/onboardingBusinessLookup', { files: pdfUpload() }, 'lookup-route-limit-ip')
				assert.equal(limited.status, 200)
			}
			assert.deepEqual(await server.post('/onboardingBusinessLookup', { files: pdfUpload() }, 'lookup-route-limit-ip'), {
				status: 429, body: { ok: false, error: 'rate_limited' },
			})
		} finally {
			await server.close()
		}
	})

	it('routes DOCX text, rejects empty DOCX without treating it as an image, and sends image detail explicitly', async () => {
		const server = await createRouteTestServer(onboardingRouteRegistrar)
		try {
			const docx = storedZipEntry('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>Synthetic menu</w:t></w:r></w:p></w:body></w:document>')
			const textResult = await server.post('/onboardingBusinessLookup', {
				files: [{ filename: 'menu.docx', dataBase64: docx.toString('base64') }],
			})
			assert.equal(textResult.status, 200)
			const docxRequest = server.requests.at(-1)
			const docxMessage = Array.isArray(docxRequest?.input)
				? docxRequest.input.find((item) => 'content' in item && 'role' in item && item.role === 'user')
				: undefined
			const docxContent = docxMessage && 'content' in docxMessage ? docxMessage.content : undefined
			assert.ok(Array.isArray(docxContent))
			assert.ok(docxContent.some((part) => 'type' in part && part.type === 'input_text' && 'text' in part && part.text.includes('Synthetic menu')))
			assert.equal(docxContent.some((part) => 'type' in part && part.type === 'input_image'), false)

			const emptyDocx = storedZipEntry('word/document.xml', '<w:document></w:document>')
			const beforeEmpty = server.requests.length
			assert.deepEqual(await server.post('/onboardingBusinessLookup', {
				files: [{ filename: 'empty.docx', dataBase64: emptyDocx.toString('base64') }],
			}), { status: 400, body: { ok: false, error: 'file_invalid' } })
			assert.equal(server.requests.length, beforeEmpty)

			const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/WuoAAAAASUVORK5CYII='
			const imageResult = await server.post('/onboardingBusinessLookup', {
				files: [{ filename: 'card.png', dataBase64: png }],
			})
			assert.equal(imageResult.status, 200)
			const imageRequest = server.requests.at(-1)
			const imageMessage = Array.isArray(imageRequest?.input)
				? imageRequest.input.find((item) => 'content' in item && 'role' in item && item.role === 'user')
				: undefined
			const imageContent = imageMessage && 'content' in imageMessage ? imageMessage.content : undefined
			assert.ok(Array.isArray(imageContent))
			assert.ok(imageContent.some((part) => 'type' in part && part.type === 'input_image' && part.detail === 'auto'))
		} finally {
			await server.close()
		}
	})

	it('runs Card Setup through its route for success, no key, timeout, upstream error, schema, and local rate limit', async () => {
		const server = await createRouteTestServer(onboardingRouteRegistrar)
		try {
			server.setResponse(async () => '{"logoUrl":"","backgroundUrl":"","brandColor":"#112233","discoverCopy":"Synthetic copy"}')
			const body = { name: 'Synthetic Cafe' }
			const success = await server.post('/onboardingBusinessCardSetup', body)
			assert.equal(success.status, 200)
			assert.deepEqual(success.body, { ok: true, logoUrl: '', backgroundUrl: '', brandColor: '#112233', discoverCopy: 'Synthetic copy' })
			const setupRequest = server.requests.at(-1)
			assert.equal(setupRequest?.model, OPENAI_LIGHT_MODEL)
			const setupFormat = jsonSchemaFrom(setupRequest)
			assert.equal(setupFormat.strict, true)
			assert.equal(setupFormat.schema.additionalProperties, false)

			server.setKey(undefined)
			assert.deepEqual(await server.post('/onboardingBusinessCardSetup', body), {
				status: 200, body: { ok: false, error: 'ai_unavailable' },
			})
			server.setKey('sk-test-REDACTME')
			server.setResponse(async () => { const error = new Error('upstream timed out'); error.name = 'AbortError'; throw error })
			assert.deepEqual(await server.post('/onboardingBusinessCardSetup', body), {
				status: 200, body: { ok: false, error: 'ai_unavailable' },
			})
			server.setResponse(async () => { const error = new Error('quota failed'); Object.assign(error, { status: 429, code: 'rate_limit_exceeded' }); throw error })
			assert.deepEqual(await server.post('/onboardingBusinessCardSetup', body), {
				status: 200, body: { ok: false, error: 'ai_unavailable' },
			})

			server.setResponse(async () => '{"logoUrl":"","backgroundUrl":"","brandColor":"","discoverCopy":""}')
			for (let index = 0; index < 5; index++) {
				assert.equal((await server.post('/onboardingBusinessCardSetup', body, 'card-route-limit-ip')).status, 200)
			}
			assert.deepEqual(await server.post('/onboardingBusinessCardSetup', body, 'card-route-limit-ip'), {
				status: 429, body: { ok: false, error: 'rate_limited' },
			})
		} finally {
			await server.close()
		}
	})

	it('runs the wallet assistant HTTP route with strict schema, preserves params:null, and covers 503, timeout, 429, and safe errors', async () => {
		const server = await createRouteTestServer(beamioRouteRegistrar)
		try {
			server.setResponse(async () => '{"type":"custom-ui","params":null}')
			const success = await server.post('/ai/beamioAction', { userText: 'show balance' })
			assert.deepEqual(success, { status: 200, body: { action: { type: 'custom-ui', params: null } } })
			const actionRequest = server.requests.at(-1)
			assert.equal(actionRequest?.model, OPENAI_LIGHT_MODEL)
			const actionFormat = jsonSchemaFrom(actionRequest)
			assert.equal(actionFormat.strict, true)
			assert.deepEqual(actionFormat.schema.required, ['type', 'params'])
			assert.ok(isRecord(actionFormat.schema.properties))
			const actionParams = actionFormat.schema.properties.params
			assert.ok(isRecord(actionParams))
			assert.ok(Array.isArray(actionParams.anyOf) && actionParams.anyOf.some((entry) => isRecord(entry) && entry.type === 'null'))
			const actionType = actionFormat.schema.properties.type
			assert.ok(isRecord(actionType))
			assert.ok(Array.isArray(actionType.enum) && actionType.enum.includes('custom-ui'))

			server.setKey(undefined)
			assert.deepEqual(await server.post('/ai/beamioAction', { userText: 'show balance' }), {
				status: 503, body: { error: 'AI service unavailable: OPENAI_API_KEY not configured' },
			})
			server.setKey('sk-test-REDACTME')
			server.setResponse(async () => { const error = new Error('upstream timed out'); error.name = 'AbortError'; throw error })
			assert.deepEqual(await server.post('/ai/beamioAction', { userText: 'show balance' }), {
				status: 502, body: { error: 'upstream timed out' },
			})
			server.setResponse(async () => { const error = new Error(`upstream failed sk-test-REDACTME ${'x'.repeat(400)}`); Object.assign(error, { status: 429, code: 'rate_limit_exceeded' }); throw error })
			const upstreamError = await server.post('/ai/beamioAction', { userText: 'show balance' })
			assert.equal(upstreamError.status, 502)
			assert.equal((upstreamError.body.error as string).length <= 280, true)
			assert.doesNotMatch(upstreamError.body.error as string, /sk-test-REDACTME/)
			assert.deepEqual(await server.post('/ai/beamioAction', { userText: ' ' }), {
				status: 400, body: { error: 'Missing or invalid userText' },
			})
		} finally {
			await server.close()
		}
	})
})
