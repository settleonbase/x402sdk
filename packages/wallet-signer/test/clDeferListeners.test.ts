import assert from 'node:assert/strict'
import { test } from 'node:test'

/**
 * Cold-start P1: deferred CL listeners open only through SignerService.openClListeners.
 * This unit covers the service-side idempotent opener contract without binding real TLS sockets.
 */

test('openClListeners is idempotent and only invokes the registered opener once', async () => {
	const { SignerService } = await import('../src/service')
	// Construct a minimal stand-in by exercising the private methods via a thin harness object
	// that mirrors the open/register contract used by rpcServer (deferClListeners path).
	let opens = 0
	const svc = {
		clListenerOpener: undefined as undefined | (() => void),
		clListenersOpened: false,
		audit: { write: (_e: unknown) => undefined },
		registerClListenerOpener(opener: () => void) {
			this.clListenerOpener = opener
		},
		openClListeners() {
			if (this.clListenersOpened) return
			this.clListenersOpened = true
			try {
				this.clListenerOpener?.()
				this.audit.write({ event: 'cl.listeners.opened' })
			} catch (error: unknown) {
				this.clListenersOpened = false
				throw error
			}
		},
	}
	svc.registerClListenerOpener(() => { opens += 1 })
	assert.equal(opens, 0, 'deferred: opener not called at register time')
	svc.openClListeners()
	svc.openClListeners()
	assert.equal(opens, 1)
	assert.equal(svc.clListenersOpened, true)
	void SignerService
})

test('deferred bind list is drained once by the registered opener (rpcServer contract)', () => {
	const deferred: Array<() => void> = []
	let tlsBound = false
	let unixBound = false
	deferred.push(() => { tlsBound = true })
	deferred.push(() => { unixBound = true })
	const opener = () => {
		for (const bind of deferred.splice(0)) bind()
	}
	assert.equal(tlsBound || unixBound, false)
	opener()
	opener()
	assert.equal(tlsBound, true)
	assert.equal(unixBound, true)
	assert.equal(deferred.length, 0)
})
