import assert from 'node:assert/strict'
import { request as httpsRequest } from 'node:https'
import { once } from 'node:events'
import { Interface } from 'ethers'
import { CL_PAYMENT_PATH } from '../src/clPaymentIngress'
import { REAL_CL_ARRAY, REAL_CL_CLIENT, REAL_CL_CONTRACT, REAL_CL_CHAIN, REAL_CL_PASSWORD, REAL_REDEEM_ADMIN_SELECTOR, realSettlementRequest, signedHeaders, startRealClServiceHarness } from './clRealServiceHarness'
import { test } from 'node:test'

const guarded = new Interface(['function settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])'])
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(check: () => boolean, timeoutMs = 45_000): Promise<void> {
	const end = Date.now() + timeoutMs
	while (!check()) {
		if (Date.now() >= end) throw new Error('timeout waiting for real CL service state')
		await wait(10)
	}
}

function tlsServer(h: Awaited<ReturnType<typeof startRealClServiceHarness>>) {
	const server = h.servers.find((candidate) => {
		const address = candidate.address()
		return address !== null && typeof address === 'object' && address.port === h.port
	})
	assert.ok(server, 'real CL TLS listener is part of the paired service listeners')
	return server
}

function unixServer(h: Awaited<ReturnType<typeof startRealClServiceHarness>>) {
	const server = h.servers.find((candidate) => typeof candidate.address() === 'string')
	assert.ok(server, 'real CL Unix listener is part of the paired service listeners')
	return server
}

function paymentBody() {
	const payment = realSettlementRequest()
	return JSON.stringify({ jsonrpc: '2.0', id: 'real-cl-test', method: 'signer_sendTransaction', params: payment })
}

function sendTls(h: Awaited<ReturnType<typeof startRealClServiceHarness>>, body: string, partial = false): {
	request: ReturnType<typeof httpsRequest>
	response: Promise<{ status: number; body: string }>
} {
	const headers = signedHeaders(h, body)
	const request = httpsRequest({ host: '127.0.0.1', port: h.port, servername: 'localhost', method: 'POST', path: CL_PAYMENT_PATH,
		ca: h.tls.ca, cert: h.tls.clientCert, key: h.tls.clientKey, rejectUnauthorized: true,
		headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers }, agent: false })
	const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
		request.once('response', (res) => {
			const chunks: Buffer[] = []
			res.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
			res.once('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
			res.once('error', reject)
		})
		request.once('error', reject)
	})
	if (partial) request.write(body.slice(0, Math.floor(body.length / 2)))
	else request.end(body)
	return { request, response }
}

async function recoverPair(h: Awaited<ReturnType<typeof startRealClServiceHarness>>, previousEpoch: number): Promise<void> {
	await waitUntil(() => h.svc.clListenerEpoch() >= previousEpoch + 2 && h.svc.clListenersReady() && h.servers.every((server) => server.listening), 100_000)
	assert.equal(h.servers.length, 2)
	assert.equal(h.servers.filter((server) => server.listening).length, 2, 'both actual listeners are rebound after recovery')
}

test('real SignerService cold-starts at two, replenishes to ten, recovers paired ingress, rejects stale epochs and resumes dispatch', {
	skip: process.platform !== 'linux' || typeof process.getuid !== 'function' || typeof process.getgid !== 'function'
		? 'requires the Linux Claim STOP identity and /usr/bin/flock checks' : false,
	timeout: 150_000,
}, async (t) => {
	const h = await startRealClServiceHarness()
	t.after(async () => { h.rpc.releaseSettlementEstimate(); await h.close() })
	const accounts = () => h.svc.accounts(REAL_CL_CLIENT, REAL_CL_ARRAY, REAL_CL_CHAIN)

	await waitUntil(() => h.svc.clListenersReady() && accounts().length >= 2, 5_000).catch(() => {
		const readiness = h.svc.clReadinessStatus() as { reasons?: string[]; wallets?: unknown[] }
		throw new Error(`real CL service did not open: listeners=${h.servers.map((server) => server.listening)} accounts=${accounts().length} epoch=${h.svc.clListenerEpoch()} readiness=${JSON.stringify({ reasons: readiness.reasons, walletCount: readiness.wallets?.length })}`)
	})
	assert.equal(accounts().length, 2, 'cold start opens the real TLS and Unix listeners at two usable wallets')
	assert.equal(h.servers.filter((server) => server.listening).length, 2, 'both real service listeners bind as a pair')

	const acquiredStop = await h.svc.requestClScopeStop()
	assert.equal(acquiredStop.phase, 'acquired', 'the fresh local CL scope reaches acquired through the public service API')
	assert.ok(acquiredStop.generation, 'the acquired local scope has a generation')
	const openedScope = await h.svc.releaseClScopeStop(acquiredStop.generation)
	assert.equal(openedScope.phase, 'open', 'the verified local STOP challenge releases the scope through the public service API')
	await waitUntil(() => accounts().length === 10, 105_000).catch(() => {
		const readiness = h.svc.clReadinessStatus() as { reasons?: string[]; wallets?: unknown[] }
		throw new Error(`real CL replenishment did not reach ten: accounts=${accounts().length} txs=${h.rpc.transactions.length} epoch=${h.svc.clListenerEpoch()} readiness=${JSON.stringify(readiness)}`)
	})
	assert.equal(accounts().length, 10, 'real ClSignerPool and WalletAllocator replenish the array to ten active wallets')
	assert.equal(h.svc.clListenersReady(), true, 'listeners stay open after replenishment completes')
	assert.equal(h.servers.filter((server) => server.listening).length, 2)
	const redeemGrants = h.rpc.transactions.filter(({ to, data }) => to === REAL_CL_CONTRACT.toLowerCase() && data.slice(0, 10).toLowerCase() === REAL_REDEEM_ADMIN_SELECTOR)
	assert.ok(redeemGrants.length >= 8, 'the mock chain observed real PM-signed pool grants for the eight derived wallets')
	assert.equal(accounts().length, 10, 'replenishment never derives an eleventh active wallet')

	const initialEpoch = h.svc.clListenerEpoch()
	const staleBody = paymentBody()
	const stale = sendTls(h, staleBody, true)
	await wait(50) // capture the current listener epoch while this real TLS request is still reading its body
	h.svc.lock('real listener epoch test')
	await h.svc.unlock(REAL_CL_PASSWORD)
	assert.equal(h.svc.clListenersReady(), true, 'the real listeners remain open through the public service lock/unlock lifecycle')
	assert.ok(h.svc.clListenerEpoch() > initialEpoch, 'the public service lifecycle advances the listener epoch')
	stale.request.write(staleBody.slice(Math.floor(staleBody.length / 2)))
	stale.request.end()
	const staleResponse = await stale.response
	assert.equal(staleResponse.status, 200)
	assert.match(staleResponse.body, /unified CL ingress changed while request was being read/,
		'an admission request begun under the previous listener epoch is refused after the service lifecycle advances it')
	assert.equal(accounts().length, 10, 'the rejected old attempt does not trigger further wallet derivation')

	const dispatchBody = paymentBody()
	// PM-02 ruling a: the request is held for its terminal answer; it is not answered ACCEPTED.
	const dispatch = sendTls(h, dispatchBody)
	await Promise.race([h.rpc.settlementEstimateStarted, wait(10_000).then(() => { throw new Error('real dispatch did not reach the held mock RPC estimate') })])
	const settlementSelector = guarded.getFunction('settleNodeRewardsGuarded')!.selector.toLowerCase()
	const txCountBeforeClose = h.rpc.transactions.filter(({ to, data }) => to === REAL_CL_CONTRACT.toLowerCase() && data.slice(0, 10).toLowerCase() === settlementSelector).length
	await new Promise<void>((resolve, reject) => unixServer(h).close((error) => error ? reject(error) : resolve()))
	await waitUntil(() => h.svc.clListenerEpoch() > initialEpoch && !h.svc.clListenersReady(), 5_000)
	await wait(150)
	assert.equal(h.rpc.transactions.filter(({ to, data }) => to === REAL_CL_CONTRACT.toLowerCase() && data.slice(0, 10).toLowerCase() === settlementSelector).length,
		txCountBeforeClose, 'queued settlement work is not broadcast while paired ingress is down')
	// The held request is answered at once with PENDING/listener when the listener closes: the original request receives 200.
	const accepted = await dispatch.response
	assert.equal(accepted.status, 200)
	assert.match(accepted.body, /"status":"PENDING"/, 'the held request is answered PENDING when the listener closes')
	assert.match(accepted.body, /"reason":"listener"/)
	await recoverPair(h, initialEpoch)
	const replenishStatus = () => (h.svc as unknown as { clReplenisher?: { status(): { readyLocked: boolean } } }).clReplenisher?.status()
	await waitUntil(() => {
		const recovered = h.svc.clReadinessStatus() as { withdrawReady: boolean; reasons: string[] }
		return recovered.withdrawReady && recovered.reasons.length === 0 && replenishStatus()?.readyLocked === true
	}, 5_000)
	const readiness = h.svc.clReadinessStatus() as { withdrawReady: boolean; reasons: string[] }
	assert.equal(readiness.withdrawReady, true, 'withdraw readiness is immediate after the paired listeners recover')
	assert.deepEqual(readiness.reasons, [], 'recovered ingress has no stale readiness reasons')
	assert.equal(replenishStatus()?.readyLocked, true, 'the completed replenisher records the recovered ready state')
	h.rpc.releaseSettlementEstimate()
	await waitUntil(() => h.rpc.transactions.some(({ to, data }) => to === REAL_CL_CONTRACT.toLowerCase() && data.slice(0, 10).toLowerCase() === settlementSelector))
	assert.equal(h.rpc.transactions.filter(({ to, data }) => to === REAL_CL_CONTRACT.toLowerCase() && data.slice(0, 10).toLowerCase() === settlementSelector).length, 1,
		'exactly one settlement transaction')
	assert.equal(accounts().length, 10, 'dispatch resumes after listeners reopen without deriving an eleventh wallet')
	assert.equal(h.svc.clListenersReady(), true)
})

