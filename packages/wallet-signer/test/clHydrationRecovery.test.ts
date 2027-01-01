import assert from 'node:assert/strict'
import { Interface } from 'ethers'
import { CL_PAYMENT_PATH } from '../src/clPaymentIngress'
import { REAL_CL_CLIENT, REAL_CL_ARRAY, REAL_CL_CONTRACT, REAL_CL_CHAIN, realSettlementRequest, signedHeaders, startRealClServiceHarness } from './clRealServiceHarness'
import { request as httpsRequest } from 'node:https'
import { test } from 'node:test'

const guarded = new Interface(['function settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])'])
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(check: () => boolean, timeoutMs: number): Promise<void> {
	const end = Date.now() + timeoutMs
	while (!check()) {
		if (Date.now() >= end) throw new Error('timeout waiting for recovered CL signer')
		await wait(10)
	}
}

test('transient cold-start role read recovers through the 60-second hydration and admits a real cluster signer', {
	skip: process.platform !== 'linux' || typeof process.getuid !== 'function' || typeof process.getgid !== 'function'
		? 'requires the Linux Claim STOP identity and /usr/bin/flock checks' : false,
	timeout: 170_000,
}, async (t) => {
	const h = await startRealClServiceHarness({ failInitialRoleReads: true })
	t.after(async () => { h.rpc.releaseSettlementEstimate(); await h.close() })
	await waitUntil(() => h.rpc.roleReadFailureCount() >= 2, 8_000)
	await wait(100) // Let both unlock-time admission reads finish failing before the hydration retry is enabled.
	assert.equal(h.svc.clListenersReady(), false, 'failed first role reads keep the CL pair closed')
	assert.equal((h.svc.clReadinessStatus() as { cluster: { members: number } }).cluster.members, 0)
	h.rpc.enableRoleReads()
	await waitUntil(() => h.svc.clListenersReady() &&
		(h.svc.clReadinessStatus() as { cluster: { members: number } }).cluster.members > 0, 80_000)
	const recovered = h.svc.clReadinessStatus() as { cluster: { members: number } }
	assert.ok(recovered.cluster.members > 0, 'hydrated member is admitted to the real wallet cluster')
	h.svc.openClListeners()
	await waitUntil(() => h.svc.clListenersReady(), 8_000)
	const deliveryStop = await h.svc.requestClScopeStop()
	assert.equal(deliveryStop.phase, 'acquired')
	assert.ok(deliveryStop.generation)
	assert.equal((await h.svc.releaseClScopeStop(deliveryStop.generation)).phase, 'open')
	await waitUntil(() => h.svc.clRpcAdmissionGeneration() !== null, 5_000)
	assert.equal((h.svc.clReadinessStatus() as { withdrawReady: boolean }).withdrawReady, true)
	const body = JSON.stringify({ jsonrpc: '2.0', id: 'real-cl-hydration-test', method: 'signer_sendTransaction', params: realSettlementRequest() })
	const selector = guarded.getFunction('settleNodeRewardsGuarded')!.selector.toLowerCase()
	const settlementCount = () => h.rpc.transactions.filter(({ to, data }) => to === REAL_CL_CONTRACT.toLowerCase() && data.slice(0, 10).toLowerCase() === selector).length
	const post = () => new Promise<{ status: number; body: string }>((resolve, reject) => {
		const headers = signedHeaders(h, body)
		const req = httpsRequest({ host: '127.0.0.1', port: h.port, servername: 'localhost', method: 'POST', path: CL_PAYMENT_PATH,
			ca: h.tls.ca, cert: h.tls.clientCert, key: h.tls.clientKey, rejectUnauthorized: true, agent: false,
			headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers } }, (res) => {
			const chunks: Buffer[] = []
			res.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
			res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
		})
		req.once('error', reject); req.end(body)
	})
	// PM-02 ruling a: the reply is held until the settlement has its terminal answer, so it has not returned while the estimate is held.
	const first = post()
	await Promise.race([h.rpc.settlementEstimateStarted, wait(12_000).then(() => { throw new Error('recovered cluster did not dispatch a settlement') })])
	assert.equal(await Promise.race([first.then(() => 'returned'), wait(300).then(() => 'held')]), 'held', 'the reply waits for the settlement terminal answer')
	h.rpc.releaseSettlementEstimate()
	const response = await first
	assert.equal(response.status, 200)
	assert.match(response.body, /"status":"SETTLED"/, 'the reply is the terminal SETTLED answer')
	assert.match(response.body, /"reason":null/)
	await waitUntil(() => settlementCount() > 0, 20_000)
	// The same params again: the same key, the same SETTLED answer, and no second settlement transaction.
	const again = await post()
	assert.equal(again.status, 200)
	assert.match(again.body, /"status":"SETTLED"/, 'a resend of the same key is still SETTLED')
	assert.equal(settlementCount(), 1, 'the settlement transaction count on-chain remains 1')
	assert.ok(h.rpc.roleReadFailureCount() > 0)
	assert.equal(h.svc.accounts(REAL_CL_CLIENT, REAL_CL_ARRAY, REAL_CL_CHAIN).length, 2)
})
