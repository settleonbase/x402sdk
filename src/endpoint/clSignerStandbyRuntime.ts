import { createSignerStandbyDriver, signerFaultStandby, type DriverDeps, type SignerStandbyDriver } from './clSignerStandbyDriver.js'
import type { ClPostContext } from './clPaymentHttps.js'

// Runtime of the signer fault standby. It owns the one-second tick, registers the fault source the scans read, and gates every
// non-probe signer send. The pure driver (clSignerStandbyDriver.ts) decides; this module only runs the timer and the gate.

export const SIGNER_STANDBY_TICK_MS = 1000

// Thrown by a non-probe send while the signer fault standby is in force. Nothing has left: the raw io was not reached.
export class SignerStandbyRefused extends Error {
	readonly code = 'SIGNER_STANDBY_REFUSED'

	constructor() {
		super('SIGNER_STANDBY_REFUSED')
		this.name = 'SignerStandbyRefused'
	}
}

// The raw signer send, with the same shape as the signer's offer send. beforePost runs once the request is about to leave, with the
// request's nonce, generation and body digest (optional so a caller that ignores them still compiles).
export type RawSend = (body: Buffer, beforePost: (ctx?: ClPostContext) => void, signal?: AbortSignal) => Promise<string>

export type GatedSignerIo = {
	// Every non-probe send. In standby it is refused before the raw io is reached, so beforePost never runs and nothing leaves.
	send: RawSend
	// The explicit exempt port for the driver's probes: read-only probes and the probe POST that ends a standby.
	probe: RawSend
}

// Wraps the raw io. Only the resident wiring constructs the raw io and hands the gated pair to the reporter.
export function gatedSignerIo(raw: RawSend, standby: () => boolean): GatedSignerIo {
	return {
		send: async (body, beforePost, signal) => {
			if (standby()) throw new SignerStandbyRefused()
			if (signal?.aborted) throw new Error('CL signer request aborted')
			return raw(body, beforePost, signal)
		},
		probe: (body, beforePost, signal) => raw(body, beforePost, signal),
	}
}

export type SignerStandbyRuntimeOptions = {
	setIntervalFn(fn: () => void, ms: number): unknown
	clearIntervalFn(handle: unknown): void
	// Receives the fault source once: true while a fault standby is in force (pending or ready).
	onSource(source: () => boolean): void
}

export type SignerStandbyRuntime = {
	driver: SignerStandbyDriver
	start(): void
	stop(): void
}

export function createSignerStandbyRuntime(deps: DriverDeps, options: SignerStandbyRuntimeOptions): SignerStandbyRuntime {
	const driver = createSignerStandbyDriver(deps)
	options.onSource(() => signerFaultStandby(driver.current()))
	let running = false
	let handle: unknown = null
	return {
		driver,
		start(): void {
			if (running) return
			running = true
			handle = options.setIntervalFn(() => {
				void driver.tick().catch(() => undefined)
			}, SIGNER_STANDBY_TICK_MS)
		},
		stop(): void {
			if (!running) return
			running = false
			options.clearIntervalFn(handle)
			handle = null
		},
	}
}
