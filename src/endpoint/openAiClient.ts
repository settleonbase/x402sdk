import OpenAI from 'openai'
import { AsyncLocalStorage } from 'node:async_hooks'
import { logger } from '../logger'

export const OPENAI_SEARCH_MODEL = 'gpt-6.2-sol'
export const OPENAI_LIGHT_MODEL = 'gpt-6-luna'
export const OPENAI_SEARCH_REASONING_EFFORT = 'low' as const
export const OPENAI_SEARCH_MAX_TOOL_CALLS = 2
export const OPENAI_API_BASE_URL = 'https://api.openai.com/v1'

export type OpenAiStageOutcome =
	| 'ok' | 'ok_empty' | 'timeout' | 'budget_exhausted' | 'rate_limited'
	| 'auth_or_quota' | 'upstream_error' | 'no_key'

export type OpenAiStage =
	| 'discover_search' | 'discover_fallback_no_search' | 'discover_structure'
	| 'analyze_sources' | 'analyze_known' | 'analyze_attachments' | 'card_setup' | 'beamio_action'
export type OpenAiReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high'

export type OpenAiStageMetric = {
	scope: 'onboardingBusinessLookup' | 'onboardingBusinessCardSetup' | 'beamioAction'
	seq: number
	stage: OpenAiStage
	model: string
	search: boolean
	effort: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'default'
	maxTools: number | '-'
	timeoutMs: number
	durationMs: number
	budgetLeftMs: number
	outcome: OpenAiStageOutcome
	status: number | '-'
	code: string | '-'
}

export type OpenAiSchema = {
	type: 'object'
	properties: Record<string, unknown>
	required: string[]
	additionalProperties: boolean
	[key: string]: unknown
}

export type OpenAiContentPart = OpenAI.Responses.ResponseInputContent
export type OpenAiRequest = OpenAI.Responses.ResponseCreateParamsNonStreaming

export type OpenAiResponse = { output_text?: string | null }
export type OpenAiCreateResponse = (
	request: OpenAiRequest,
	options: { timeout: number; maxRetries: 0 },
) => Promise<OpenAiResponse>

export type OpenAiResult =
	| { status: 'no_key' }
	| { status: 'failed'; error: string; statusCode?: number; code?: string; timedOut?: boolean; outcome: OpenAiStageOutcome }
	| { status: 'ok'; text: string }

type OpenAiClientOptions = {
	getApiKey?: () => string | undefined
	createResponse?: OpenAiCreateResponse
	log?: (message: string) => void
	onMetric?: (metric: OpenAiStageMetric) => void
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

const openAiBudget = new AsyncLocalStorage<{ deadline: number; callSeq: number }>()

export function withOpenAiBudget<T>(budgetMs: number, run: () => Promise<T>): Promise<T> {
	return openAiBudget.run({ deadline: Date.now() + budgetMs, callSeq: 0 }, run)
}

export function getRemainingOpenAiBudgetMs(): number | undefined {
	const context = openAiBudget.getStore()
	return context ? Math.max(0, context.deadline - Date.now()) : undefined
}

function defaultApiKey(): string | undefined {
	// Resolve the existing setup only when an actual request is made. Importing
	// this module for offline tests never loads ~/.master.json.
	const setup = require('../util') as { masterSetup?: { OPENAI_API_KEY?: string } }
	return setup.masterSetup?.OPENAI_API_KEY
}

function errorDetails(error: unknown): { message: string; statusCode?: number; code?: string; timedOut: boolean } {
	const value = error as { message?: unknown; status?: unknown; statusCode?: unknown; code?: unknown }
	const rawMessage = typeof value?.message === 'string' ? value.message : 'OpenAI request failed'
	const message = rawMessage
		.replace(/sk-[A-Za-z0-9_-]{6,}/g, '[redacted]')
		.replace(/Bearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
		.slice(0, 280)
	const status = Number(value?.status ?? value?.statusCode)
	const code = safeCode(value?.code)
	return { message, ...(Number.isFinite(status) ? { statusCode: status } : {}), ...(code ? { code } : {}), timedOut: isTimeoutError(error, rawMessage) }
}

function safeCode(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined
	const cleaned = value.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40)
	return cleaned || undefined
}

function isTimeoutError(error: unknown, message?: string): boolean {
	const value = error as { name?: unknown; code?: unknown }
	return value?.name === 'AbortError' || value?.name === 'TimeoutError' ||
		/timeout|timed out|aborted/i.test(String(value?.code ?? '') + ' ' + (message ?? ''))
}

function classifyOpenAiError(details: { statusCode?: number; code?: string; timedOut: boolean }): OpenAiStageOutcome {
	if (details.statusCode === 401 || /insufficient_quota/i.test(details.code ?? '')) return 'auth_or_quota'
	if (details.statusCode === 429 && /quota/i.test(details.code ?? '')) return 'auth_or_quota'
	if (details.statusCode === 429) return 'rate_limited'
	if (details.timedOut) return 'timeout'
	return 'upstream_error'
}

function defaultCreateResponse(apiKey: string): OpenAiCreateResponse {
	const client = new OpenAI({ apiKey, baseURL: OPENAI_API_BASE_URL, maxRetries: 0 })
	return async (request, options) => {
		const response = await client.responses.create(request, {
			timeout: options.timeout,
			maxRetries: options.maxRetries,
		})
		return { output_text: response.output_text }
	}
}

export function createOpenAiClient(options: OpenAiClientOptions = {}) {
	const getApiKey = options.getApiKey ?? defaultApiKey
	const log = options.log ?? (() => undefined)
	const onMetric = options.onMetric

	async function request(input: {
		model: string
		prompt: string
		timeoutMs: number
		schema?: { name: string; value: OpenAiSchema }
		search?: boolean
		content?: OpenAiContentPart[]
		stage?: OpenAiStage
		scope?: OpenAiStageMetric['scope']
		reasoningEffort?: OpenAiReasoningEffort
		maxToolCalls?: number
		onMetric?: (metric: OpenAiStageMetric) => void
	}): Promise<OpenAiResult> {
		const startedAt = Date.now()
		const budget = openAiBudget.getStore()
		const seq = budget ? ++budget.callSeq : 1
		const stage = input.stage ?? 'discover_structure'
		const scope = input.scope ?? 'onboardingBusinessLookup'
		const remaining = Math.max(0, budget ? Math.min(input.timeoutMs, budget.deadline - startedAt) : input.timeoutMs)
		const emit = (outcome: OpenAiStageOutcome, status: number | '-' = '-', code: string | '-' = '-', timeoutMs = remaining) => {
			const metric: OpenAiStageMetric = {
				scope, seq, stage, model: input.model, search: Boolean(input.search),
				effort: input.reasoningEffort ?? 'default', maxTools: input.maxToolCalls ?? '-',
				timeoutMs: Math.max(0, timeoutMs), durationMs: Math.max(0, Date.now() - startedAt),
				budgetLeftMs: getRemainingOpenAiBudgetMs() ?? 0, outcome, status, code,
			}
			try { input.onMetric?.(metric) } catch { /* metrics must not change request behavior */ }
			try { onMetric?.(metric) } catch { /* metrics must not change request behavior */ }
			log(`[${scope}] ai_stage scope=${scope} seq=${seq} stage=${stage} model=${metric.model} search=${metric.search} effort=${metric.effort} maxTools=${metric.maxTools} timeoutMs=${metric.timeoutMs} durationMs=${metric.durationMs} budgetLeftMs=${metric.budgetLeftMs} outcome=${outcome} status=${status} code=${code}`)
		}
		const apiKey = getApiKey()
		if (typeof apiKey !== 'string' || !apiKey.trim()) { emit('no_key', '-', '-', remaining); return { status: 'no_key' } }
		if (remaining <= 0) {
			emit('budget_exhausted', '-', '-', 0)
			return { status: 'failed', error: 'AI request budget exhausted', outcome: 'budget_exhausted' }
		}

		const body: OpenAiRequest = {
			model: input.model,
			input: input.content
				? [{ role: 'user', content: [{ type: 'input_text', text: input.prompt }, ...input.content] }]
				: input.prompt,
			store: false,
			...(input.search
				? { tools: [{ type: 'web_search' as const, search_context_size: 'low' as const }] }
				: {}),
			...(input.reasoningEffort ? { reasoning: { effort: input.reasoningEffort } } : {}),
			...(input.maxToolCalls !== undefined ? { max_tool_calls: input.maxToolCalls } : {}),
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
			const text = typeof response.output_text === 'string' ? response.output_text.trim() : ''
			emit(text ? 'ok' : 'ok_empty')
			return { status: 'ok', text }
		} catch (error) {
			const details = errorDetails(error)
			const outcome = classifyOpenAiError(details)
			emit(outcome, details.statusCode ?? '-', details.code ?? '-')
			return { status: 'failed', error: details.message, statusCode: details.statusCode, code: details.code, timedOut: outcome === 'timeout', outcome }
		}
	}

	return {
		hasApiKey() {
			const apiKey = getApiKey()
			return typeof apiKey === 'string' && Boolean(apiKey.trim())
		},
		generateText(input: { prompt: string; model?: string; timeoutMs: number; search?: boolean; stage?: OpenAiStage; scope?: OpenAiStageMetric['scope']; reasoningEffort?: OpenAiReasoningEffort; maxToolCalls?: number; onMetric?: (metric: OpenAiStageMetric) => void }) {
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
			stage?: OpenAiStage
			scope?: OpenAiStageMetric['scope']
			reasoningEffort?: OpenAiReasoningEffort
			maxToolCalls?: number
			onMetric?: (metric: OpenAiStageMetric) => void
		}) {
			return request({
				...input,
				model: input.model ?? OPENAI_LIGHT_MODEL,
				schema: { name: input.schemaName, value: input.schema },
			})
		},
	}
}

export type OpenAiClient = ReturnType<typeof createOpenAiClient>

const defaultOpenAiClient = createOpenAiClient({ log: (message) => logger(message) })
const openAiClientContext = new AsyncLocalStorage<OpenAiClient>()

export function withOpenAiClient<T>(client: OpenAiClient, run: () => Promise<T>): Promise<T> {
	return openAiClientContext.run(client, run)
}

export const onboardingOpenAiClient: OpenAiClient = {
	hasApiKey: () => (openAiClientContext.getStore() ?? defaultOpenAiClient).hasApiKey(),
	generateText: (input) => (openAiClientContext.getStore() ?? defaultOpenAiClient).generateText(input),
	generateJson: (input) => (openAiClientContext.getStore() ?? defaultOpenAiClient).generateJson(input),
}

const BEAMIO_ACTION_TYPES = [
	'pay', 'request', 'cashcode', 'fuel', 'balance', 'history', 'contact', 'add-usdc', 'card-topup', 'text',
	'custom-ui', 'edit-profile', 'send-chat', 'generate-avatar-image',
] as const

const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: 'null' }] })
const nullableString = nullable({ type: 'string' })
const nullableNumber = nullable({ type: 'number' })
const uiPropNames = ['title', 'subtitle', 'content', 'size', 'label', 'action', 'href', 'actionType', 'gap', 'height', 'actionParams']
const uiPropsSchema = {
	type: 'object',
	properties: {
		title: nullableString,
		subtitle: nullableString,
		content: nullableString,
		size: nullableString,
		label: nullableString,
		action: nullableString,
		href: nullableString,
		actionType: nullableString,
		gap: nullableNumber,
		height: nullableNumber,
		actionParams: nullable({
			type: 'object',
			properties: {
				to: nullableString, amount: nullableNumber, currency: nullableString, note: nullableString,
				content: nullableString, text: nullableString, query: nullableString, limit: nullableNumber, prompt: nullableString,
			},
			required: ['to', 'amount', 'currency', 'note', 'content', 'text', 'query', 'limit', 'prompt'],
			additionalProperties: false,
		}),
	},
	required: uiPropNames,
	additionalProperties: false,
}
const uiNodeSchema = {
	type: 'object',
	properties: {
		type: { type: 'string' },
		props: nullable(uiPropsSchema),
		children: nullable({ type: 'array', items: { $ref: '#/$defs/uiNode' } }),
	},
	required: ['type', 'props', 'children'],
	additionalProperties: false,
}

export const BEAMIO_ACTION_SCHEMA: OpenAiSchema = {
	type: 'object',
	$defs: { uiNode: uiNodeSchema },
	properties: {
		type: { type: 'string', enum: [...BEAMIO_ACTION_TYPES] },
		params: {
			anyOf: [
				{ type: 'null' },
				{
					type: 'object',
					properties: {
						to: nullableString,
						amount: nullableNumber,
						currency: nullable({ type: 'string', enum: ['USD', 'USDC', 'CAD', 'JPY', 'CNY', 'HKD', 'EUR', 'SGD', 'TWD'] }),
						note: nullableString,
						content: nullableString,
						text: nullableString,
						firstName: nullableString,
						lastName: nullableString,
						avatarSeed: nullableString,
						mode: nullable({ type: 'string', enum: ['create', 'redeem'] }),
						query: nullableString,
						action: nullable({ type: 'string', enum: ['view', 'pay', 'chat'] }),
						cardId: nullableString,
						limit: nullableNumber,
						prompt: nullableString,
						ui: nullable({
							type: 'object',
							properties: { schema: { type: 'string' }, root: nullable({ $ref: '#/$defs/uiNode' }) },
							required: ['schema', 'root'],
							additionalProperties: false,
						}),
					},
					required: ['to', 'amount', 'currency', 'note', 'content', 'text', 'firstName', 'lastName', 'avatarSeed', 'mode', 'query', 'action', 'cardId', 'limit', 'prompt', 'ui'],
					additionalProperties: false,
				},
			],
		},
	},
	required: ['type', 'params'],
	additionalProperties: false,
}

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
	if (
		!action ||
		typeof action.type !== 'string' ||
		!(BEAMIO_ACTION_TYPES as readonly string[]).includes(action.type) ||
		!(action.params === null || (typeof action.params === 'object' && !Array.isArray(action.params)))
	) {
		return { status: 502, body: { error: 'Invalid action structure from AI' } }
	}
	if (action.type === 'custom-ui' && action.params) {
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
		.slice(0, 280)
	return { status: 502, body: { error: safeError } }
}
