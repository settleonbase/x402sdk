/**
 * The lane readiness stub is fail closed, and the removed old-Lab and admission gates have no reference left in the
 * endpoint sources. The sources are read from this directory: the suite copies the .ts files next to the compiled tests.
 */
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { classifyLaneReadiness, gasStandbyOf, laneMaySend, laneMayWithdraw, parseClLaneReadiness, readClLaneReadiness, type ClLaneReadinessRead } from './clLaneReadiness'
import { probeIntakeStep } from './clSignerProbe'
import { readinessEvents, readinessReadOf } from './clSignerReplyMap'
import { initialStandby, reduceStandby, type StandbyState, type Target } from './clSignerStandby'
import { ClSignerReplyError } from './vdrPayoutSigner'

test('readClLaneReadiness: the production stub answers unavailable, so every lane stays closed until the transport is wired', async () => {
	const read = await readClLaneReadiness()
	assert.equal(read.kind, 'unavailable')
	assert.equal(laneMayWithdraw(read), false)
})

test('laneMayWithdraw opens only for a readable answer with withdrawReady true', () => {
	const ready = (withdrawReady: boolean): ClLaneReadinessRead => ({
		kind: 'ready',
		readiness: { withdrawReady, fullyReady: false, wallets: [], epoch: 'ab'.repeat(16), withdrawMaxItems: 40, reasons: [] },
	})
	assert.equal(laneMayWithdraw(ready(true)), true)
	assert.equal(laneMayWithdraw(ready(false)), false, 'a cluster that is not withdrawReady keeps the lanes closed')
	assert.equal(laneMayWithdraw({ kind: 'unavailable', reason: 'read_failed' }), false, 'an unavailable read keeps the lanes closed')
})

test('laneMaySend closes the lane while a signer fault standby is on, whatever the readiness says', () => {
	const open: ClLaneReadinessRead = { kind: 'ready', readiness: { withdrawReady: true, fullyReady: true, wallets: [], epoch: 'ab'.repeat(16), withdrawMaxItems: 40, reasons: [] } }
	assert.equal(laneMaySend(open, false), true, 'a ready lane with no standby may send')
	assert.equal(laneMaySend(open, true), false, 'a standby keeps the lane closed even when the readiness accepts it')
	assert.equal(laneMaySend({ kind: 'unavailable', reason: 'read_failed' }, false), false, 'an unreadable answer keeps the lane closed')
})

const READINESS_ID = 'readiness-1'

function readinessRead(result: Record<string, unknown>): ClLaneReadinessRead {
	const raw = JSON.stringify({ jsonrpc: '2.0', id: READINESS_ID, result: { epoch: 'ab'.repeat(16), fullyReady: false, wallets: [], withdrawMaxItems: 40, ...result } })
	return { kind: 'ready', readiness: parseClLaneReadiness(raw, READINESS_ID) }
}

test('a -32601 readiness answer (the signer does not know the request) keeps the signer_at_once class; a route refusal keeps its own class', () => {
	const unknown = JSON.stringify({ jsonrpc: '2.0', id: READINESS_ID, error: { code: -32601, message: 'Method not found' } })
	assert.throws(
		() => parseClLaneReadiness(unknown, READINESS_ID),
		(error: unknown) => error instanceof ClSignerReplyError && error.category === 'signer_at_once' && error.code === -32601,
	)
	const route = JSON.stringify({ jsonrpc: '2.0', id: READINESS_ID, error: { code: -32003, message: 'refused', data: { reason: 'route' } } })
	assert.throws(
		() => parseClLaneReadiness(route, READINESS_ID),
		(error: unknown) => !(error instanceof ClSignerReplyError && error.category === 'signer_at_once'),
		'a route refusal is not the signer_at_once class and stays a counted read',
	)
})

test('readClLaneReadiness: a socket path that is not absolute is unavailable with no signer class (the counted path)', async () => {
	const read = await readClLaneReadiness('relative.sock')
	assert.deepEqual(read, { kind: 'unavailable', reason: 'readiness: CL job socket is not an absolute path' })
})

test('a not-ready readiness answer that states the line reason is line evidence; the other not-ready answers stay counted', () => {
	assert.equal(classifyLaneReadiness(readinessRead({ withdrawReady: false, reasons: ['line'] }), 'withdraw'), 'line_evidence')
	assert.equal(classifyLaneReadiness(readinessRead({ withdrawReady: false, reasons: ['locked', 'line'] }), 'withdraw'), 'line_evidence')
	assert.equal(classifyLaneReadiness(readinessRead({ withdrawReady: false, reasons: ['locked'] }), 'withdraw'), 'counted')
	assert.equal(classifyLaneReadiness(readinessRead({ withdrawReady: false }), 'withdraw'), 'counted', 'a not-ready answer with no reasons is counted')
	assert.equal(classifyLaneReadiness(readinessRead({ withdrawReady: true, fullyReady: true, reasons: ['line'] }), 'withdraw'), 'accepted')
	assert.equal(classifyLaneReadiness(readinessRead({ withdrawReady: false, reasons: ['line'] }), 'settlement'), null, 'the settlement lane is not gated')
	assert.equal(classifyLaneReadiness({ kind: 'unavailable', reason: 'readiness: timeout' }, 'withdraw'), 'counted', 'an unreadable answer is counted')
})

test('the old-Lab and admission gates have no reference left in the endpoint sources', () => {
	const dir = __dirname
	const self = path.basename(__filename).replace(/\.js$/, '.ts')
	const banned = /oldLabHoldsImported|withdrawNativeAdmitted|markOldLabHoldsImported|markWithdrawNativeAdmitted|importOldLabPaidEventKeys|oldLabImported/
	const hits: string[] = []
	for (const name of readdirSync(dir)) {
		if (!name.endsWith('.ts') || name === self) continue
		if (banned.test(readFileSync(path.join(dir, name), 'utf8'))) hits.push(name)
	}
	assert.deepEqual(hits, [], 'no endpoint source names the removed gates')
})

test('the cluster gas standby is read as the signer states it: active with its since, idle with a null since, unknown when the signer states none', () => {
	assert.deepEqual(gasStandbyOf(readinessRead({ withdrawReady: true, fullyReady: true, cluster: { gasStandby: { active: true, since: 1_700_000_000_000 } } })), { active: true, since: 1_700_000_000_000 })
	assert.deepEqual(gasStandbyOf(readinessRead({ withdrawReady: true, fullyReady: true, cluster: { gasStandby: { active: false, since: null } } })), { active: false, since: null })
	assert.equal(gasStandbyOf(readinessRead({ withdrawReady: true, fullyReady: true })), null, 'an answer with no cluster gas standby is unknown, not idle')
	assert.equal(gasStandbyOf({ kind: 'unavailable', reason: 'readiness: timeout' }), null, 'an unreadable answer states no gas standby')
})

test('a malformed cluster gas standby makes the readiness answer unavailable: a non-boolean flag, an active flag with no since, an idle flag with a since', () => {
	const parse = (cluster: unknown) => () => readinessRead({ withdrawReady: true, fullyReady: true, cluster })
	assert.throws(parse({ gasStandby: { active: 'yes', since: null } }))
	assert.throws(parse({ gasStandby: { active: true, since: null } }), 'an active standby needs its since')
	assert.throws(parse({ gasStandby: { active: false, since: 5 } }), 'an idle standby has a null since')
})

// Late-answer cases: a local Unix socket stub answers after a real delay. Every read is bounded by the test itself.

type Answer = { status: number; body: (id: string) => string }
type Behaviour = (req: IncomingMessage, res: ServerResponse) => void

const READINESS_EPOCH = 'ab'.repeat(16)
const TRUSTED = { withdrawReady: true, fullyReady: true, reasons: [] }
const NOT_READY_LOCKED = { withdrawReady: false, fullyReady: false, reasons: ['locked'] }
const NOT_READY_LINE = { withdrawReady: false, fullyReady: false, reasons: ['line'] }

function replyWith(result: Record<string, unknown>): Answer {
	return {
		status: 200,
		body: (id) => JSON.stringify({ jsonrpc: '2.0', id, result: { epoch: READINESS_EPOCH, fullyReady: false, wallets: [], withdrawMaxItems: 40, ...result } }),
	}
}

async function bounded<T>(ms: number, run: () => Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined = undefined
	try {
		return await Promise.race([
			run(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new assert.AssertionError({ message: `the read was not bounded within ${ms} ms` })), ms)
			}),
		])
	} finally {
		if (timer !== undefined) clearTimeout(timer)
	}
}

function answerAfter(answer: Answer | 'silent', delayMs: number): Behaviour {
	return (req, res) => {
		const chunks: Buffer[] = []
		req.on('data', (chunk: Buffer) => chunks.push(chunk))
		req.on('end', () => {
			if (answer === 'silent') return
			const reply: Answer = answer
			const id = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: string }).id
			const send = () => {
				if (res.destroyed || res.writableEnded) return
				res.statusCode = reply.status
				res.setHeader('content-type', 'application/json')
				res.end(reply.body(id))
			}
			if (delayMs === 0) send()
			else setTimeout(send, delayMs).unref()
		})
	}
}

async function withReadinessStub<T>(behaviour: Behaviour, run: (socketPath: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-readiness-'))
	const socketPath = path.join(dir, 'vdr.sock')
	const server: Server = createServer(behaviour)
	await new Promise<void>((resolve) => server.listen(socketPath, resolve))
	try {
		return await run(socketPath)
	} finally {
		server.closeAllConnections()
		await new Promise<void>((resolve) => server.close(() => resolve()))
		rmSync(dir, { recursive: true, force: true })
	}
}

async function readFrom(answer: Answer | 'silent', delayMs: number): Promise<{ read: ClLaneReadinessRead; elapsedMs: number }> {
	return withReadinessStub(answerAfter(answer, delayMs), async (socketPath) => {
		const started = performance.now()
		const read = await bounded(15_000, () => readClLaneReadiness(socketPath))
		return { read, elapsedMs: performance.now() - started }
	})
}

function intakeStep(read: ClLaneReadinessRead): 'trusted_ready' | 'wait' {
	const step = probeIntakeStep(read)
	if (step === 'trusted_ready' || step === 'wait') return step
	throw new Error(`the intake probe answered ${String(step)}`)
}

function standbyAfterThreeFailures(target: Target): StandbyState {
	let state = initialStandby()
	for (const nowMs of [0, 10_000, 20_000]) {
		state = reduceStandby(state, { type: 'failure', target, kind: 'cannot_pay', reason: 'readiness unreadable' }, nowMs).state
	}
	return reduceStandby(state, { type: 'entryCommitted', epoch: state.epoch }, 20_001).state
}

function dueProbe(state: StandbyState, nowMs: number) {
	const issued = reduceStandby(state, { type: 'tick', permitted: true }, nowMs)
	const action = issued.actions[0]
	if (action?.type !== 'probe') assert.fail('a due standby obligation must receive a probe ticket')
	return { state: issued.state, action }
}

function finishProbe(due: ReturnType<typeof dueProbe>, step: 'trusted_ready' | 'wait', nowMs: number): StandbyState {
	const started = reduceStandby(due.state, { type: 'probeStarted', epoch: due.action.epoch, attemptId: due.action.attemptId, fault: due.action.fault }, nowMs)
	return reduceStandby(started.state, { type: 'probeResult', epoch: due.action.epoch, attemptId: due.action.attemptId, fault: due.action.fault, result: step }, nowMs).state
}

test('readiness read: a trusted answer delayed about 3 s stays inside the 10 s deadline, is read as ready and releases the intake probe', async () => {
	const { read } = await readFrom(replyWith(TRUSTED), 3_000)
	assert.equal(read.kind, 'ready')
	assert.equal(intakeStep(read), 'trusted_ready')
})

test('readiness read: a signer that never answers is unavailable after the 10 s deadline with no category, and the intake probe waits', async () => {
	const { read, elapsedMs } = await readFrom('silent', 0)
	assert.deepEqual(read, { kind: 'unavailable', reason: 'readiness: CL job RPC timed out' })
	assert.ok(elapsedMs >= 9_500 && elapsedMs < 12_000, `the deadline took ${Math.round(elapsedMs)} ms`)
	assert.equal(intakeStep(read), 'wait')
})

test('readiness read: a not-ready answer delayed about 3 s without the line reason gives the same events as an undelayed one and keeps the probe waiting', async () => {
	const late = await readFrom(replyWith(NOT_READY_LOCKED), 3_000)
	const prompt = await readFrom(replyWith(NOT_READY_LOCKED), 0)
	assert.equal(late.read.kind, 'ready')
	assert.equal(prompt.read.kind, 'ready')
	if (late.read.kind !== 'ready' || prompt.read.kind !== 'ready') throw new Error('both reads must be ready answers')
	assert.equal(late.read.readiness.withdrawReady, false)
	assert.equal(prompt.read.readiness.withdrawReady, false)
	assert.equal(intakeStep(late.read), 'wait')
	assert.deepEqual(readinessEvents('withdraw', readinessReadOf(late.read, 'withdraw')), readinessEvents('withdraw', readinessReadOf(prompt.read, 'withdraw')))
})

test('readiness read: a not-ready answer that names the line, delayed about 3 s, gives the same line events as an undelayed one and keeps the probe waiting', async () => {
	const late = await readFrom(replyWith(NOT_READY_LINE), 3_000)
	const prompt = await readFrom(replyWith(NOT_READY_LINE), 0)
	assert.equal(late.read.kind, 'ready')
	assert.equal(prompt.read.kind, 'ready')
	if (late.read.kind !== 'ready' || prompt.read.kind !== 'ready') throw new Error('both reads must be ready answers')
	assert.equal(late.read.readiness.withdrawReady, false)
	assert.equal(prompt.read.readiness.withdrawReady, false)
	assert.ok(late.read.readiness.reasons.includes('line'), 'the late answer must name the line')
	assert.ok(prompt.read.readiness.reasons.includes('line'), 'the undelayed answer must name the line')
	assert.equal(intakeStep(late.read), 'wait')
	assert.deepEqual(readinessEvents('withdraw', readinessReadOf(late.read, 'withdraw')), readinessEvents('withdraw', readinessReadOf(prompt.read, 'withdraw')))
})

test('readiness read: late malformed answers (an extra field, HTTP 500, a body that is not JSON) are unavailable with the undelayed reason and keep the probe waiting', async () => {
	const malformed: Answer[] = [
		replyWith({ ...TRUSTED, unregistered: 1 }),
		{ status: 500, body: () => '{}' },
		{ status: 200, body: () => 'not json' },
	]
	const pairs: { late: ClLaneReadinessRead; prompt: ClLaneReadinessRead }[] = []
	for (const bad of malformed) {
		pairs.push({ late: (await readFrom(bad, 3_000)).read, prompt: (await readFrom(bad, 0)).read })
	}
	// All three answers are checked before any failure is reported, so one mismatch does not hide the others.
	const problems: string[] = []
	pairs.forEach(({ late, prompt }, index) => {
		const which = `malformed answer ${index + 1} of ${pairs.length}`
		if (prompt.kind !== 'unavailable') problems.push(`${which}: undelayed read is ${prompt.kind}, expected unavailable`)
		else if (prompt.reason === 'readiness: CL job RPC timed out') problems.push(`${which}: undelayed read reports the timeout text`)
		if (late.kind !== 'unavailable') problems.push(`${which}: late read is ${late.kind}, expected unavailable`)
		if (JSON.stringify(late) !== JSON.stringify(prompt)) problems.push(`${which}: late read ${JSON.stringify(late)} differs from undelayed ${JSON.stringify(prompt)}`)
		if (intakeStep(late) !== 'wait') problems.push(`${which}: intake probe does not wait`)
	})
	assert.deepEqual(problems, [], 'malformed late answers must match their undelayed reads')
})

test('keyless intake: a trusted answer that arrives late releases the standby after recovery; late not-ready, line or malformed answers keep the obligation', async () => {
	const target: Target = { lane: 'withdraw', key: null }
	const due = dueProbe(standbyAfterThreeFailures(target), 80_000)
	const keep: Answer[] = [replyWith(NOT_READY_LOCKED), replyWith(NOT_READY_LINE), { status: 200, body: () => 'not json' }]
	for (const reply of keep) {
		const late = await readFrom(reply, 3_000)
		assert.equal(finishProbe(due, intakeStep(late.read), 80_001).obligations.length, 1)
	}
	const trusted = await readFrom(replyWith(TRUSTED), 3_000)
	const cleared = finishProbe(due, intakeStep(trusted.read), 80_001)
	assert.equal(cleared.obligations.length, 0)
	assert.equal(cleared.mode, 'running')
})
