import { randomBytes } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import type { IncomingMessage } from 'node:http'
import type { Response } from 'express'
import { logger } from '../logger'

/** Time limit for each on-chain read made by the merchant card Stripe status route. */
export const STATUS_CHAIN_READ_TIMEOUT_MS = 5000
/** Total time limit for the interface process to receive the master process answer. */
export const STATUS_FORWARD_TIMEOUT_MS = 30000

const STATUS_RESPONSE_MAX_BYTES = 1024 * 1024
const STATUS_RID_PATTERN = /^[0-9a-f]{8}$/
const STATUS_STRIPE_TYPE_PATTERN = /^Stripe[A-Za-z]{1,40}$/
const STATUS_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,29}$/

/** Raised when a bounded status step does not finish within its time limit. */
export class StatusStepTimeoutError extends Error {
	constructor(readonly limitMs: number) {
		super(`status step exceeded ${limitMs} ms`)
		this.name = 'StatusStepTimeoutError'
	}
}

export function newStatusRid(): string {
	return randomBytes(4).toString('hex')
}

/** Keeps a well-formed request id from the interface process; otherwise makes a new one. */
export function normalizeStatusRid(raw: unknown): string {
	return typeof raw === 'string' && STATUS_RID_PATTERN.exec(raw) !== null ? raw : newStatusRid()
}

export function statusLog(rid: string, text: string): void {
	logger(`[merchantCardStripeStatus] rid=${rid} ${text}`)
}

export function elapsedMs(startedAt: number): number {
	return Math.max(0, Date.now() - startedAt)
}

/** Only a category is logged: never the message, address, account id or URL of the error. */
export function statusErrorKind(e: unknown): string {
	if (e instanceof StatusStepTimeoutError) return 'timeout'
	const type = (e as { type?: unknown } | null | undefined)?.type
	if (typeof type === 'string' && STATUS_STRIPE_TYPE_PATTERN.exec(type) !== null) return type
	const code = (e as { code?: unknown } | null | undefined)?.code
	if (typeof code === 'string' && STATUS_ERROR_CODE_PATTERN.exec(code) !== null) return code.toLowerCase()
	return 'error'
}

/**
 * Races one read against a time limit. The abandoned read is given a handler
 * so that a late rejection cannot surface as an unhandled rejection.
 */
export function withStatusTimeout<T>(work: Promise<T>, limitMs: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	const limit = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new StatusStepTimeoutError(limitMs)), limitMs)
	})
	work.catch(() => undefined)
	return Promise.race([work, limit]).finally(() => {
		if (timer !== undefined) clearTimeout(timer)
	})
}

/**
 * Runs one sequential stage and logs its outcome and elapsed time. Errors are
 * logged by category and rethrown unchanged.
 */
export async function runStatusStage<T>(
	rid: string,
	stage: string,
	work: () => Promise<T>,
	extra?: (value: T) => string,
): Promise<T> {
	const startedAt = Date.now()
	let value: T
	try {
		value = await work()
	} catch (e) {
		statusLog(rid, `stage=${stage} result=fail kind=${statusErrorKind(e)} ms=${elapsedMs(startedAt)}`)
		throw e
	}
	statusLog(rid, `stage=${stage} result=ok${extra ? extra(value) : ''} ms=${elapsedMs(startedAt)}`)
	return value
}

export function statusRouteEndLog(rid: string, startedAt: number, status: number, kind?: string): void {
	statusLog(
		rid,
		kind === undefined
			? `end result=ok status=${status} ms=${elapsedMs(startedAt)}`
			: `end result=fail status=${status} kind=${kind} ms=${elapsedMs(startedAt)}`,
	)
}

export type ForwardMerchantCardStripeStatusParams = {
	port: number
	path: string
	body: unknown
	res: Response
	rid: string
	timeoutMs: number
}

function canWriteAnswer(res: Response): boolean {
	return !(res.headersSent || res.writableEnded || res.destroyed)
}

function sendForwardFailure(res: Response, status: number, body: Record<string, unknown>): void {
	if (!canWriteAnswer(res)) return
	res.status(status).json(body).end()
}

/**
 * Forwards the status request to the master process under one total time
 * limit and returns the master status code and answer body unchanged. The
 * client receives exactly one answer, and never after the limit has passed.
 */
export function forwardMerchantCardStripeStatus(params: ForwardMerchantCardStripeStatusParams): Promise<void> {
	const { port, path, body, res, rid, timeoutMs } = params
	const startedAt = Date.now()
	const payload = JSON.stringify(body)
	return new Promise<void>((resolve) => {
		let settled = false
		let timer: ReturnType<typeof setTimeout> | undefined
		const settle = (action: () => void) => {
			if (settled) return
			settled = true
			if (timer !== undefined) clearTimeout(timer)
			action()
			resolve()
		}
		const connFailure = (message: string) => settle(() => {
			statusLog(rid, `forward result=fail kind=conn ms=${elapsedMs(startedAt)}`)
			sendForwardFailure(res, 502, { success: false, error: `Forward to master failed: ${message}` })
		})

		const req = httpRequest(
			{
				hostname: 'localhost',
				port,
				path,
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'Content-Length': Buffer.byteLength(payload),
					'x-beamio-status-rid': rid,
				},
			},
			(upstream: IncomingMessage) => {
				const chunks: Buffer[] = []
				let size = 0
				upstream.on('data', (chunk: Buffer) => {
					size += chunk.length
					if (size > STATUS_RESPONSE_MAX_BYTES) {
						req.destroy()
						connFailure('response too large')
						return
					}
					chunks.push(chunk)
				})
				upstream.on('end', () => settle(() => {
					statusLog(rid, `forward result=ok status=${upstream.statusCode ?? 0} ms=${elapsedMs(startedAt)}`)
					if (!canWriteAnswer(res)) return
					res.status(upstream.statusCode ?? 502)
					res.setHeader('Content-Type', 'application/json')
					res.end(Buffer.concat(chunks))
				}))
				upstream.on('error', (e: Error) => connFailure(e.message))
				upstream.on('close', () => connFailure('response closed early'))
			},
		)

		req.on('error', (e: Error) => connFailure(e.message))
		timer = setTimeout(() => settle(() => {
			req.destroy()
			statusLog(rid, `forward result=fail kind=timeout ms=${elapsedMs(startedAt)}`)
			sendForwardFailure(res, 504, {
				success: false,
				error: 'Merchant Stripe status timed out',
				code: 'STATUS_UPSTREAM_TIMEOUT',
			})
		}), timeoutMs)
		req.end(payload)
	})
}
