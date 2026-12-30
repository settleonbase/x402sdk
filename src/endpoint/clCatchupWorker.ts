/**
 * The catch-up line on its own worker thread. The thread reads each block, plans its batches and sends them. It writes no file,
 * reads no state file and holds no ledger. The main thread keeps the loop, the books, the standby driver and the only state writes.
 *
 * Two answers gate every signer POST. permit (asynchronous, before a send) registers the payment or withdraw record on the main thread.
 * leave (synchronous, inside the POST's beforePost hook, once per attempt) asks the main thread again at the last moment. The thread waits
 * on a 4-byte SharedArrayBuffer for at most LEAVE_WAIT_MS. A refusal throws SignerStandbyRefused, which the signer path already reads as
 * "not sent".
 *
 * Imported on the main thread the module does nothing. The thread entry runs only in a worker started with kind 'cl-catchup'.
 */
import { Worker, isMainThread, parentPort, workerData, type MessagePort } from 'node:worker_threads'
import { ethers } from 'ethers'
import { createBlockSender, type BlockSendOutcome } from './clBlockSend'
import { clTlsFaultLine, setClPaymentTlsSink } from './clPaymentHttps'
import type { BlockBatch } from './clBlockBatches'
import type { WithdrawBatchRow } from './clWithdrawBatch'
import type { WithdrawIntentRecord } from './clWithdrawIntents'
import type { ClLaneReadinessRead } from './clLaneReadiness'
import type { ClPostContext } from './clPaymentHttps'
import type { SignerEvent } from './clSignerStandbyDriver'
import type { ClJobPayment } from './vdrPayoutSigner'
import {
	bootstrapClaimRpcEndpoints,
	claimRpcFallbacksConfigured,
	clLinesSleep,
	createClaimRpcProvider,
	createLineSendDeps,
	fetchBlockWithWithdrawals,
	planLineBlock,
	requireClaimChain,
	type LineSendHost,
	type LineTarget,
	type OfferDone,
} from './clBlockPorts'

/** How long the thread waits for the main thread's answer to one leave. */
export const LEAVE_WAIT_MS = 1_000
/** How long a stop waits for the thread to finish its in-flight work before it is terminated. */
export const CATCHUP_STOP_WAIT_MS = 1_000

/** Cell values of the leave handshake. The thread writes GAVE_UP only while the cell still reads WAITING. */
const CELL_WAITING = 0
const CELL_PERMITTED = 1
const CELL_REFUSED = 2
const CELL_GAVE_UP = 3

export type CatchupBlock = { batches: readonly BlockBatch[] }

export type CatchupWorkerData = {
	kind: 'cl-catchup'
	vdr: string
	pool: string
	project: string
	/** Keys paid by the old ledger marks, read once at start. The thread tests them with the same lowercasing as the reporter. */
	excludedKeys: string[]
}

export type PermitPayload =
	| { lane: 'settlement'; payment: ClJobPayment }
	| { lane: 'withdraw'; key: string; rows: readonly WithdrawBatchRow[] }

type ToThread =
	| { t: 'plan'; id: string; n: number }
	| { t: 'send'; id: string; batch: BlockBatch }
	| { t: 'answer'; id: string; ok: boolean; value?: unknown; error?: string }
	| { t: 'pause'; paused: string | null }
	| { t: 'abort' }

type FromThread =
	| { t: 'ready' }
	| { t: 'log'; line: string }
	| { t: 'done'; id: string; ok: boolean; value?: unknown; error?: string }
	| { t: 'permit'; id: string; payload: PermitPayload }
	| { t: 'fact'; id: string; events: ReadonlyArray<SignerEvent | null | undefined> }
	| { t: 'readiness'; id: string; lane: 'withdraw' | 'settlement'; read: ClLaneReadinessRead }
	| { t: 'offerDone'; id: string; done: OfferDone }
	| { t: 'leave'; id: string; sab: SharedArrayBuffer; target: LineTarget; ctx?: ClPostContext }
	| { t: 'settled'; id: string; target: LineTarget; result: 'accepted' | 'refused' | 'unknown' }

/** The messages the thread asks the main thread with; the id is added when they are sent. */
type AskedByThread = Exclude<FromThread, { t: 'ready' | 'log' | 'done' | 'leave' }> extends infer M ? M extends { id: string } ? Omit<M, 'id'> : never : never

/**
 * The thread's wait for one leave. The cell reads WAITING until the main thread answers. The thread waits at most waitMs, then tries to
 * move the cell from WAITING to GAVE_UP. If that write loses, the main thread already answered and its answer stands. Only PERMITTED
 * returns true.
 */
export function awaitLeaveCell(cell: Int32Array, waitMs: number): boolean {
	Atomics.wait(cell, 0, CELL_WAITING, waitMs)
	if (Atomics.load(cell, 0) === CELL_WAITING) Atomics.compareExchange(cell, 0, CELL_WAITING, CELL_GAVE_UP)
	return Atomics.load(cell, 0) === CELL_PERMITTED
}

/** The main thread's answer. A write that loses the race means the thread already gave up, and that outcome stands. */
export function answerLeaveCell(cell: Int32Array, permitted: boolean): boolean {
	const won = Atomics.compareExchange(cell, 0, CELL_WAITING, permitted ? CELL_PERMITTED : CELL_REFUSED) === CELL_WAITING
	Atomics.notify(cell, 0)
	return won
}

type Waiter = { resolve: (v: unknown) => void; reject: (e: Error) => void }

function errorText(e: unknown): string {
	return (e instanceof Error ? e.message : String(e)).slice(0, 160)
}

// ---------- thread side ----------

function runCatchupThread(port: MessagePort, data: CatchupWorkerData): void {
	if ((globalThis as { __conetWebSocketBan?: unknown }).__conetWebSocketBan !== true) throw new Error('CL_CATCHUP_THREAD_WS_BAN_MISSING')
	const ac = new AbortController()
	let paused: string | null = 'stop' // paused until the main thread says otherwise
	let seq = 0
	const waiting = new Map<string, Waiter>()
	const inflight = new Set<string>()
	const excluded = new Set(data.excludedKeys)
	let rpc: ethers.JsonRpcProvider | null = null
	let bootstrapped = false
	let chainChecked = false
	const log = (line: string): void => port.postMessage({ t: 'log', line } satisfies FromThread)
	// The TLS observer is module state of this thread, so the thread installs its own: a fault here is relayed to the main logger as the same fixed line.
	setClPaymentTlsSink((fault) => log(clTlsFaultLine(fault)))

	/** Asks the main thread and waits for its answer to this id. Only the matching answer counts, and only once. */
	const ask = (msg: AskedByThread): Promise<unknown> => {
		const id = 'w' + ++seq
		return new Promise((resolve, reject) => {
			waiting.set(id, { resolve, reject })
			port.postMessage({ ...msg, id } as FromThread)
		})
	}

	/** Synchronous leave: asks the main thread, then waits on the cell for its answer (see awaitLeaveCell). */
	const leaveSync = (target: LineTarget, ctx?: ClPostContext): boolean => {
		const cell = new Int32Array(new SharedArrayBuffer(4))
		port.postMessage({ t: 'leave', id: 'w' + ++seq, sab: cell.buffer as SharedArrayBuffer, target, ctx } satisfies FromThread)
		return awaitLeaveCell(cell, LEAVE_WAIT_MS)
	}

	const host: LineSendHost = {
		paused: () => paused,
		standby: () => paused === 'signer_fault_standby',
		permitSettlement: async (payment) => (await ask({ t: 'permit', payload: { lane: 'settlement', payment } })) as 'send' | 'accepted',
		permitWithdraw: async (key, rows) =>
			(await ask({ t: 'permit', payload: { lane: 'withdraw', key, rows } })) as WithdrawIntentRecord,
		leave: leaveSync,
		settled: async (target, result) => {
			await ask({ t: 'settled', target, result })
		},
		fact: async (events) => {
			await ask({ t: 'fact', events })
		},
		readiness: async (lane, read) => {
			await ask({ t: 'readiness', lane, read })
		},
		offerDone: async (done) => {
			await ask({ t: 'offerDone', done })
		},
		rpc: () => {
			rpc ??= createClaimRpcProvider()
			return rpc
		},
		vdr: () => data.vdr,
	}
	const sender = createBlockSender(createLineSendDeps(host, clLinesSleep, log))

	const readAndPlan = async (n: number, signal: AbortSignal): Promise<CatchupBlock | null> => {
		if (!bootstrapped) {
			if (claimRpcFallbacksConfigured()) await bootstrapClaimRpcEndpoints()
			bootstrapped = true
		}
		if (!chainChecked) {
			await requireClaimChain(host.rpc())
			chainChecked = true
		}
		const block = await fetchBlockWithWithdrawals(host.rpc(), n)
		if (block === null) return null
		const batches = await planLineBlock(
			{ vdr: data.vdr, rpc: host.rpc(), pool: data.pool, project: data.project, excluded: (k) => excluded.has(k.toLowerCase()) },
			n,
			block,
			signal
		)
		return { batches }
	}

	const run = (id: string, job: () => Promise<unknown>): void => {
		if (inflight.has(id)) {
			log('[catchup-thread] duplicate request id ignored')
			return
		}
		inflight.add(id)
		job()
			.then(
				(value) => port.postMessage({ t: 'done', id, ok: true, value } satisfies FromThread),
				(e: unknown) => port.postMessage({ t: 'done', id, ok: false, error: errorText(e) } satisfies FromThread)
			)
			.finally(() => inflight.delete(id))
	}

	port.on('message', (msg: ToThread) => {
		switch (msg.t) {
			case 'plan':
				run(msg.id, () => readAndPlan(msg.n, ac.signal))
				return
			case 'send':
				run(msg.id, () => sender(msg.batch, ac.signal) as Promise<BlockSendOutcome>)
				return
			case 'answer': {
				const w = waiting.get(msg.id)
				if (w === undefined) {
					log('[catchup-thread] answer with unknown id ignored')
					return
				}
				waiting.delete(msg.id)
				if (msg.ok) w.resolve(msg.value)
				else w.reject(new Error(msg.error ?? 'refused by the main thread'))
				return
			}
			case 'pause':
				paused = msg.paused
				return
			case 'abort':
				ac.abort()
				for (const w of waiting.values()) w.reject(new Error('CATCHUP_ABORTED'))
				waiting.clear()
				port.close()
				return
			default:
				log('[catchup-thread] unknown message ignored')
		}
	})
	port.postMessage({ t: 'ready' } satisfies FromThread)
}

if (!isMainThread && parentPort !== null && (workerData as { kind?: unknown } | null)?.kind === 'cl-catchup') {
	runCatchupThread(parentPort, workerData as CatchupWorkerData)
}

// ---------- main-thread side ----------

export type CatchupLineOptions = {
	data: CatchupWorkerData
	/** The main thread's send capabilities: the same host the follow line uses. */
	host: LineSendHost
	/** The business pause as the main thread sees it now. */
	paused: () => string | null
	/** False for a block above the finalized head the main thread has read. */
	canRead: (blockNumber: number) => boolean
	log: (line: string) => void
	pausePollMs?: number
	/** Node options for the thread. Defaults to the process's own, so the thread gets the same preload. */
	execArgv?: string[]
}

export type CatchupLine = {
	start: () => void
	stop: () => Promise<void>
	readBlock: (blockNumber: number, signal: AbortSignal) => Promise<CatchupBlock | null>
	plan: (blockNumber: number, block: CatchupBlock) => Promise<readonly BlockBatch[]>
	send: (batch: BlockBatch, signal: AbortSignal) => Promise<BlockSendOutcome>
	/** True while a thread exists. */
	alive: () => boolean
}

export function createCatchupLine(opts: CatchupLineOptions): CatchupLine {
	const pollMs = opts.pausePollMs ?? 200
	let worker: Worker | null = null
	let stopping = false
	let seq = 0
	let pauseTimer: ReturnType<typeof setInterval> | null = null
	let lastPaused: string | null | undefined = undefined
	const pending = new Map<string, Waiter>()

	const rejectAll = (e: Error): void => {
		for (const w of pending.values()) w.reject(e)
		pending.clear()
	}

	/** Forgets one thread, rejects its unanswered calls, and leaves the next call to build a new one. Idempotent. */
	const drop = (w: Worker, reason: Error): void => {
		if (worker !== w) return
		worker = null
		lastPaused = undefined
		if (stopping) opts.log(`[catchup-thread] stopped: ${reason.message}`)
		else opts.log(`[catchup-thread] ALERT unexpected stop: ${reason.message}; the next call rebuilds the thread`)
		rejectAll(reason)
	}

	const sendPauseIfChanged = (w: Worker): void => {
		const p = opts.paused()
		if (p === lastPaused) return
		lastPaused = p
		w.postMessage({ t: 'pause', paused: p } satisfies ToThread)
	}

	const respond = (w: Worker, id: string, job: () => Promise<unknown>): void => {
		Promise.resolve()
			.then(job)
			.then(
				(value) => w.postMessage({ t: 'answer', id, ok: true, value } satisfies ToThread),
				(e: unknown) => w.postMessage({ t: 'answer', id, ok: false, error: errorText(e) } satisfies ToThread)
			)
	}

	/** The main thread decides at once, synchronously. A write that loses the race means the thread already gave up. */
	const answerLeave = (msg: Extract<FromThread, { t: 'leave' }>): void => {
		let ok = false
		try {
			ok = opts.host.leave(msg.target, msg.ctx)
		} catch {
			ok = false
		}
		answerLeaveCell(new Int32Array(msg.sab), ok)
	}

	const onMessage = (w: Worker, msg: FromThread): void => {
		switch (msg.t) {
			case 'ready':
				return
			case 'log':
				opts.log(msg.line)
				return
			case 'done': {
				const p = pending.get(msg.id)
				if (p === undefined) {
					opts.log('[catchup-thread] reply with unknown id ignored')
					return
				}
				pending.delete(msg.id)
				if (msg.ok) p.resolve(msg.value)
				else p.reject(new Error(msg.error ?? 'catch-up thread failed'))
				return
			}
			case 'permit':
				respond(w, msg.id, async () => {
					if (msg.payload.lane === 'settlement') {
						return opts.host.permitSettlement(msg.payload.payment)
					}
					return opts.host.permitWithdraw(msg.payload.key, msg.payload.rows)
				})
				return
			case 'fact':
				respond(w, msg.id, () => opts.host.fact(msg.events))
				return
			case 'readiness':
				respond(w, msg.id, () => opts.host.readiness(msg.lane, msg.read))
				return
			case 'offerDone':
				respond(w, msg.id, () => opts.host.offerDone(msg.done))
				return
			case 'settled':
				respond(w, msg.id, () => opts.host.settled(msg.target, msg.result))
				return
			case 'leave':
				answerLeave(msg)
				return
			default:
				opts.log('[catchup-thread] unknown message ignored')
		}
	}

	const spawn = (): Worker => {
		const w = new Worker(__filename, { workerData: opts.data, execArgv: opts.execArgv ?? process.execArgv })
		worker = w
		lastPaused = undefined
		w.on('message', (msg: FromThread) => onMessage(w, msg))
		w.on('error', (e: Error) => drop(w, new Error(`CATCHUP_THREAD_ERROR: ${errorText(e)}`)))
		w.on('exit', () => drop(w, new Error(stopping ? 'CATCHUP_STOPPED' : 'CATCHUP_THREAD_EXITED')))
		sendPauseIfChanged(w)
		return w
	}

	const ensure = (): Worker => {
		if (stopping) throw new Error('CATCHUP_STOPPED')
		return worker ?? spawn()
	}

	/**
	 * One call into the thread. The caller's signal rejects the call at once, and the thread is not waited for. The pause state is sent
	 * first, so the thread never starts a batch on a stale pause value (the post is ordered behind the pause message).
	 */
	const call = (t: 'plan' | 'send', body: { n: number } | { batch: BlockBatch }, signal?: AbortSignal): Promise<unknown> => {
		const w = ensure()
		sendPauseIfChanged(w)
		const id = 'm' + ++seq
		return new Promise((resolve, reject) => {
			if (signal?.aborted) {
				reject(new Error('CATCHUP_ABORTED'))
				return
			}
			// The listener lives only while the call is pending: every way the call ends (answer, refusal, thread exit, abort) removes it,
			// because the caller's signal outlives the call (it belongs to the whole line).
			const onAbort = (): void => {
				if (pending.delete(id)) reject(new Error('CATCHUP_ABORTED'))
			}
			const detach = (): void => signal?.removeEventListener('abort', onAbort)
			pending.set(id, {
				resolve: (v) => { detach(); resolve(v) },
				reject: (e) => { detach(); reject(e) },
			})
			signal?.addEventListener('abort', onAbort, { once: true })
			w.postMessage({ t, id, ...body } as ToThread)
		})
	}

	const waitExit = (w: Worker, ms: number): Promise<boolean> =>
		new Promise((resolve) => {
			const timer = setTimeout(() => resolve(false), ms)
			w.once('exit', () => {
				clearTimeout(timer)
				resolve(true)
			})
		})

	return {
		start: () => {
			stopping = false
			if (worker === null) spawn()
			if (pauseTimer === null) {
				pauseTimer = setInterval(() => {
					if (worker !== null) sendPauseIfChanged(worker)
				}, pollMs)
				pauseTimer.unref()
			}
		},
		stop: async () => {
			stopping = true
			if (pauseTimer !== null) clearInterval(pauseTimer)
			pauseTimer = null
			const w = worker
			if (w === null) {
				rejectAll(new Error('CATCHUP_STOPPED'))
				return
			}
			w.postMessage({ t: 'abort' } satisfies ToThread)
			const exited = await waitExit(w, CATCHUP_STOP_WAIT_MS)
			if (!exited) await w.terminate()
			drop(w, new Error('CATCHUP_STOPPED'))
		},
		readBlock: async (blockNumber, signal) => {
			if (!opts.canRead(blockNumber)) return null
			return (await call('plan', { n: blockNumber }, signal)) as CatchupBlock | null
		},
		plan: async (_blockNumber, block) => block.batches,
		send: async (batch, signal) => {
			if (signal.aborted) return 'not_accepted'
			return (await call('send', { batch }, signal)) as BlockSendOutcome
		},
		alive: () => worker !== null,
	}
}
