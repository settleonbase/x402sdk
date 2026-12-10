import OpenAI from 'openai'
import { AsyncLocalStorage } from 'node:async_hooks'

export const OPENAI_SEARCH_MODEL = 'gpt-6.2-sol'
export const OPENAI_LIGHT_MODEL = 'gpt-6-luna'
export const OPENAI_API_BASE_URL = 'https://api.openai.com/v1'

export type OpenAiSchema = {
	type: 'object'
	properties: Record<string, unknown>
	required: string[]
	additionalProperties: boolean
	[key: string]: unknown
}

export type OpenAiContentPart =
	| { type: 'input_text'; text: string }
	| { type: 'input_image'; image_url: string; detail?: 'auto' | 'low' | 'high' }
	| { type: 'input_file'; filename: string; file_data: string; detail?: 'auto' | 'low' | 'high' }

export type OpenAiRequest = {
	model: string
	input: string | Array<{ role: 'user' | 'assistant' | 'system'; content: string | OpenAiContentPart[] }>
	store: false
	tools?: Array<{ type: 'web_search'; search_context_size: 'low' | 'medium' | 'high' }>
	text?: {
		format: {
			type: 'json_schema'
			name: string
			strict: true
			schema: OpenAiSchema
		}
	}
}

export type OpenAiResponse = { output_text?: string | null }
export type OpenAiCreateResponse = (
	request: OpenAiRequest,
	options: { timeout: number; maxRetries: 0 },
) => Promise<OpenAiResponse>

export type OpenAiResult =
	| { status: 'no_key' }
	| { status: 'failed'; error: string; statusCode?: number; code?: string }
	| { status: 'ok'; text: string }

type OpenAiClientOptions = {
	getApiKey?: () => string | undefined
	createResponse?: OpenAiCreateResponse
	log?: (message: string) => void
}

export function parseOpenAiCandidatesText(text: string): unknown[] | null {
	if (!text.trim()) return []
	try {
		const parsed = JSON.parse(text) as { candidates?: unknown }
		return Array.isArray(parsed?.candidates) ? parsed.candidates : []
	} catch {
		return null
	}
}

const openAiBudget = new AsyncLocalStorage<number>()

export function withOpenAiBudget<T>(budgetMs: number, run: () => Promise<T>): Promise<T> {
	return openAiBudget.run(Date.now() + budgetMs, run)
}

function defaultApiKey(): string | undefined {
	// Resolve the existing setup only when an actual request is made. Importing
	// this module for offline tests never loads ~/.master.json.
	const setup = require('../util') as { masterSetup?: { OPENAI_API_KEY?: string } }
	return setup.masterSetup?.OPENAI_API_KEY
}

function errorDetails(error: unknown): { message: string; statusCode?: number; code?: string } {
	const value = error as { message?: unknown; status?: unknown; statusCode?: unknown; code?: unknown }
	const rawMessage = typeof value?.message === 'string' ? value.message : 'OpenAI request failed'
	const message = rawMessage
		.replace(/sk-[A-Za-z0-9_-]{6,}/g, '[redacted]')
		.replace(/Bearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
		.slice(0, 280)
	const status = Number(value?.status ?? value?.statusCode)
	const code = typeof value?.code === 'string' ? value.code.slice(0, 80) : undefined
	return { message, ...(Number.isFinite(status) ? { statusCode: status } : {}), ...(code ? { code } : {}) }
}

function isTerminalCredentialError(details: { statusCode?: number; code?: string }): boolean {
	return details.statusCode === 401 || /insufficient_quota/i.test(details.code ?? '')
}

function defaultCreateResponse(apiKey: string): OpenAiCreateResponse {
	const client = new OpenAI({ apiKey, baseURL: OPENAI_API_BASE_URL, maxRetries: 0 })
	return async (request, options) => {
		const response = await client.responses.create(request as OpenAI.Responses.ResponseCreateParamsNonStreaming, {
			timeout: options.timeout,
			maxRetries: options.maxRetries,
		})
		return { output_text: response.output_text }
	}
}

export function createOpenAiClient(options: OpenAiClientOptions = {}) {
	const getApiKey = options.getApiKey ?? defaultApiKey
	const log = options.log ?? (() => undefined)

	async function request(input: {
		model: string
		prompt: string
		timeoutMs: number
		schema?: { name: string; value: OpenAiSchema }
		search?: boolean
		content?: OpenAiContentPart[]
	}): Promise<OpenAiResult> {
		const apiKey = getApiKey()
		if (typeof apiKey !== 'string' || !apiKey.trim()) return { status: 'no_key' }
		const deadline = openAiBudget.getStore()
		const remaining = deadline === undefined ? input.timeoutMs : Math.min(input.timeoutMs, deadline - Date.now())
		if (remaining <= 0) return { status: 'failed', error: 'AI request budget exhausted' }

		const body: OpenAiRequest = {
			model: input.model,
			input: input.content
				? [{ role: 'user', content: [{ type: 'input_text', text: input.prompt }, ...input.content] }]
				: input.prompt,
			store: false,
			...(input.search
				? { tools: [{ type: 'web_search' as const, search_context_size: 'low' as const }] }
				: {}),
			...(input.schema
				? {
						text: {
							format: {
								type: 'json_schema' as const,
								name: input.schema.name,
								strict: true as const,
								schema: input.schema.value,
							},
						},
					}
				: {}),
		}

		try {
			const create = options.createResponse ?? defaultCreateResponse(apiKey)
			const response = await create(body, { timeout: remaining, maxRetries: 0 })
			return { status: 'ok', text: typeof response.output_text === 'string' ? response.output_text.trim() : '' }
		} catch (error) {
			const details = errorDetails(error)
			log(`OpenAI request failed${details.statusCode ? ` (${details.statusCode})` : ''}: ${details.message}`)
			if (isTerminalCredentialError(details)) {
				return { status: 'failed', error: details.message, statusCode: details.statusCode, code: details.code }
			}
			return { status: 'failed', error: details.message, statusCode: details.statusCode, code: details.code }
		}
	}

	return {
		hasApiKey() {
			const apiKey = getApiKey()
			return typeof apiKey === 'string' && Boolean(apiKey.trim())
		},
		generateText(input: { prompt: string; model?: string; timeoutMs: number; search?: boolean }) {
			return request({
				...input,
				model: input.model ?? (input.search ? OPENAI_SEARCH_MODEL : OPENAI_LIGHT_MODEL),
			})
		},
		generateJson(input: {
			prompt: string
			schemaName: string
			schema: OpenAiSchema
			model?: string
			timeoutMs: number
			content?: OpenAiContentPart[]
		}) {
			return request({
				...input,
				model: input.model ?? OPENAI_LIGHT_MODEL,
				schema: { name: input.schemaName, value: input.schema },
			})
		},
	}
}

export const onboardingOpenAiClient = createOpenAiClient()

export function beamioActionResult(text: string):
	| { status: 200; body: { action: Record<string, unknown> } }
	| { status: 502; body: { error: 'Empty response from AI' | 'Invalid JSON from AI' | 'Invalid action structure from AI' } } {
	if (!text.trim()) return { status: 502, body: { error: 'Empty response from AI' } }
	let action: Record<string, unknown>
	try {
		action = JSON.parse(text) as Record<string, unknown>
	} catch {
		return { status: 502, body: { error: 'Invalid JSON from AI' } }
	}
	if (!action || typeof action.type !== 'string' || typeof action.params !== 'object') {
		return { status: 502, body: { error: 'Invalid action structure from AI' } }
	}
	if (action.type === 'custom-ui') {
		const params = action.params as Record<string, unknown>
		const ui = params.ui as Record<string, unknown> | undefined
		const root = ui?.root
		const isEmptyRoot = !root || (typeof root === 'object' && !('type' in root))
		if (ui && isEmptyRoot) {
			ui.root = {
				type: 'Card',
				props: { title: 'Balance' },
				children: [
					{ type: 'BalanceDisplay' },
					{ type: 'ActionButton', props: { label: 'Add USDC', actionType: 'add-usdc' } },
				],
			}
		}
	}
	return { status: 200, body: { action } }
}

export function beamioActionInvalidUserTextResult(): { status: 400; body: { error: 'Missing or invalid userText' } } {
	return { status: 400, body: { error: 'Missing or invalid userText' } }
}

export function beamioActionMissingKeyResult(): { status: 503; body: { error: 'AI service unavailable: OPENAI_API_KEY not configured' } } {
	return { status: 503, body: { error: 'AI service unavailable: OPENAI_API_KEY not configured' } }
}

export function beamioActionUpstreamErrorResult(error: string): { status: 502; body: { error: string } } {
	const safeError = (error || 'AI request failed')
		.replace(/sk-[A-Za-z0-9_-]{6,}/g, '[redacted]')
		.replace(/Bearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
	return { status: 502, body: { error: safeError } }
}
