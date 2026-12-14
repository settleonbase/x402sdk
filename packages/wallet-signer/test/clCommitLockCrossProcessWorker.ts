import { holdClaimIntake, type ClaimStopObservation } from '../src/claimStopObservation'

// Synthetic fixture worker: one long-lived process calls the real holdClaimIntake on request, so the
// per-process commit-lock identity pin (set by the first accepted call) is exercised across calls.
const observation = JSON.parse(process.argv[2] ?? 'null') as ClaimStopObservation | null
if (!observation || !process.send) throw new Error('invalid commit-lock worker arguments')
const send = process.send.bind(process)
let release: (() => void) | undefined

process.on('message', (message: { cmd?: string }) => {
	if (message.cmd === 'hold') {
		try {
			release = holdClaimIntake(observation)
			send({ ok: true })
		} catch (error) {
			send({ ok: false, message: error instanceof Error ? error.message : String(error) })
		}
	} else if (message.cmd === 'release') {
		release?.()
		release = undefined
		send({ released: true })
	} else if (message.cmd === 'exit') {
		release?.()
		process.exit(0)
	}
})
send({ ready: true })
