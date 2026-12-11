import type { Request, Response, Router } from 'express'
import { OPENAI_LIGHT_MODEL, BEAMIO_ACTION_SCHEMA, beamioActionInvalidUserTextResult, beamioActionMissingKeyResult, beamioActionResult, beamioActionUpstreamErrorResult, type OpenAiClient } from './openAiClient'

export type BeamioActionInput = {
	messages: Array<{ role: 'user' | 'assistant'; content: string }>
	userText: string
}

export type BeamioActionRouteDependencies = {
	client: OpenAiClient
	buildPrompt: (input: BeamioActionInput) => Promise<string> | string
	log?: (message: string) => void
}

export function createBeamioActionHandler(dependencies: BeamioActionRouteDependencies) {
	return async (req: Request, res: Response): Promise<void> => {
		if (!dependencies.client.hasApiKey()) {
			dependencies.log?.('OPENAI_API_KEY not configured')
			const result = beamioActionMissingKeyResult()
			res.status(result.status).json(result.body)
			return
		}
		const body = (req.body ?? {}) as { messages?: unknown; userText?: unknown }
		if (typeof body.userText !== 'string' || !body.userText.trim()) {
			const result = beamioActionInvalidUserTextResult()
			res.status(result.status).json(result.body)
			return
		}
		const messages = Array.isArray(body.messages) ? body.messages as BeamioActionInput['messages'] : []
		try {
			const response = await dependencies.client.generateJson({
				model: OPENAI_LIGHT_MODEL,
				prompt: await dependencies.buildPrompt({ messages, userText: body.userText.trim() }),
				schemaName: 'beamio_action',
				schema: BEAMIO_ACTION_SCHEMA,
				timeoutMs: 20_000,
				stage: 'beamio_action',
				scope: 'beamioAction',
			})
			if (response.status === 'no_key') {
				const result = beamioActionMissingKeyResult()
				res.status(result.status).json(result.body)
				return
			}
			if (response.status === 'failed') {
				dependencies.log?.('OpenAI request failed')
				const result = beamioActionUpstreamErrorResult(response.error)
				res.status(result.status).json(result.body)
				return
			}
			const result = beamioActionResult(response.text)
			res.status(result.status).json(result.body)
		} catch (error) {
			dependencies.log?.('OpenAI request failed')
			const message = error instanceof Error ? error.message : 'AI request failed'
			const result = beamioActionUpstreamErrorResult(message)
			res.status(result.status).json(result.body)
		}
	}
}

export function registerBeamioActionRoute(router: Router, dependencies: BeamioActionRouteDependencies): void {
	router.post('/ai/beamioAction', createBeamioActionHandler(dependencies))
}
