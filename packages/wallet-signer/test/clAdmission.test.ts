import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { Interface, keccak256, AbiCoder, Transaction, Wallet } from 'ethers'
import { ClAdmission, clChildCalldata, clJobFingerprint, clJobSourceRows, clReceiptMatches, clReceiptPaymentKeys, clReceiptSkippedKeys, clSourceRows, initializeClAdmission } from '../src/clAdmission'

const iface = new Interface([
	'function settleNodeRewards(uint256[] guardianIds,uint256[] amounts,bytes32[] eventKeys)',
	'function settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])',
	'event NodeRewardBeneficiaryMismatch(uint256 indexed guardianId,bytes32 indexed eventKey,address expectedBeneficiary,address actualBeneficiary)',
	'event NodeRewardSettled(uint256 indexed guardianId,address indexed beneficiary,uint256 amount,bytes32 indexed eventKey)',
])
const contract = '0x' + '12'.repeat(20)
const wallet = '0x' + '13'.repeat(20)
const cnet = 10n ** 18n
const ledgerConfig = { ledgerId: 'a'.repeat(32) }
const ledgerInstanceIds = new Map<string, string>()
function initializeLedger(dir: string, config: { ledgerId: string }) {
	const ledgerInstanceId = initializeClAdmission(dir, config)
	ledgerInstanceIds.set(dir, ledgerInstanceId)
	return { ...config, ledgerInstanceId }
}
function openLedger(dir: string, config: { ledgerId: string }) {
	const ledgerInstanceId = ledgerInstanceIds.get(dir)
	assert.ok(ledgerInstanceId, 'test ledger initialization must return an identity binding')
	return new ClAdmission(dir, { ...config, ledgerInstanceId })
}

function request(client: string, blockRows: readonly [number, number, bigint][]) {
	const sources = blockRows.map(([blockNumber, withdrawalIndex]) => ({ blockNumber, withdrawalIndex }))
	const events = sources.map(({ blockNumber, withdrawalIndex }) =>
		keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [blockNumber, withdrawalIndex])))
	const amounts = blockRows.map((row) => row[2])
	const data = iface.encodeFunctionData('settleNodeRewards', [sources.map(() => 5n), amounts, events])
	const digest = keccak256(data)
	return { data, sources, events, reservation: { client, paymentKey: `vdr-settle:${digest}`, fingerprint: digest } }
}

test('mixed-block admission is atomic and cross-client retries preserve the ledger after restart', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-admission-'))
	try {
		initializeLedger(dir, ledgerConfig)
		assert.throws(() => initializeLedger(dir, ledgerConfig), /EEXIST/)
		let ledger = openLedger(dir, ledgerConfig)
		const put = (r: ReturnType<typeof request>) => ledger.admit(r.reservation, clSourceRows(r.data, r.sources))
		const first = request('claim', [[100, 1, 3n * cnet], [101, 2, 4n * cnet]])
		assert.equal(put(first), 'queued')
		assert.equal(put(first), 'queued', 'an exact same-key retry is accepted idempotently, not counted as another admission')
		// Cross-application source overlap is accepted (守则第 397 行: a repeated settlement is skipped by the contract on consumed events, not refused by the signer). Same-client same-key dedup above is unchanged.
		assert.equal(put(request('lab', [[100, 1, 3n * cnet], [101, 2, 4n * cnet]])), 'queued',
			'cross-application overlap of existing source rows is accepted (守则第 397 行)')
		// The signer has no per-block cap, so the request is admitted whole.
		assert.equal(put(request('lab', [[102, 3, cnet], [100, 4, cnet + 1n]])), 'queued', 'no signer block cap; the request is admitted whole')
		// Existing source rows do not reserve a global event key across separate request IDs.
		assert.equal(put(request('lab', [[102, 3, cnet]])), 'queued')
		assert.equal(put(request('lab', [[100, 1, cnet]])), 'queued')
		assert.equal(put(request('claim', [[99, 1, cnet]])), 'queued', 'a valid source below the legacy floor remains admissible')
		ledger.beginSigning(first.reservation, wallet, 0)
		ledger.close()
		ledger = openLedger(dir, ledgerConfig)
		assert.equal(put(first), 'signing')
		assert.equal(ledger.walletHasUncertainClaim(wallet), true)
		assert.throws(() => ledger.beginSigning(first.reservation, wallet, 1), /already claimed/)
		assert.equal(put(request('lab', [[100, 5, cnet]])), 'queued')
		assert.equal(put(request('claim', [[100, 6, 1n]])), 'queued', 'no signer block cap')
		ledger.close()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('an empty ledger without a checkpoint admits a valid request', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-independent-source-'))
	try {
		const config = { ledgerId: 'b'.repeat(32) }
		initializeLedger(dir, config)
		const ledger = openLedger(dir, config)
		try {
			const earlier = request('claim', [[99, 180, cnet]])
			const rows = clSourceRows(earlier.data, earlier.sources)
			assert.equal(rows[0]?.eventKey, earlier.events[0])
			assert.equal(ledger.admit(earlier.reservation, rows), 'queued')
			assert.equal(ledger.state(earlier.reservation), 'queued')
		} finally { ledger.close() }
	} finally { rmSync(dir, { recursive: true, force: true }) }
})

test('runtime opening never creates a missing ledger or accepts a same-ledger replacement instance', () => {
	const originalDir = mkdtempSync(join(tmpdir(), 'cl-instance-original-'))
	const replacementDir = mkdtempSync(join(tmpdir(), 'cl-instance-replacement-'))
	try {
		const config = { ledgerId: 'c'.repeat(32) }
		assert.throws(() => new ClAdmission(originalDir, config), /not been provisioned/)
		const originalId = initializeClAdmission(originalDir, config)
		const replacementId = initializeClAdmission(replacementDir, config)
		assert.notEqual(originalId, replacementId)
		assert.throws(() => new ClAdmission(originalDir, { ...config, ledgerInstanceId: replacementId }), /identity/)
		const original = new ClAdmission(originalDir, { ...config, ledgerInstanceId: originalId })
		original.close()
	} finally {
		rmSync(originalDir, { recursive: true, force: true })
		rmSync(replacementDir, { recursive: true, force: true })
	}
})

test('independent requests share no signer source-block cap; 3 + 2 CNET and exactly four plus one wei are all admitted', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-shared-source-cap-'))
	try {
		initializeLedger(dir, ledgerConfig)
		const ledger = openLedger(dir, ledgerConfig)
		try {
			const firstRequest = request('claim', [[100, 181, 3n * cnet]])
			const secondRequest = request('claim', [[100, 182, 2n * cnet]])
			assert.equal(ledger.admit(firstRequest.reservation, clSourceRows(firstRequest.data, firstRequest.sources)), 'queued')
			// Both requests are admitted.
			assert.equal(ledger.admit(secondRequest.reservation, clSourceRows(secondRequest.data, secondRequest.sources)), 'queued')
			assert.equal(ledger.state(secondRequest.reservation), 'queued')
		} finally { ledger.close() }
	} finally { rmSync(dir, { recursive: true, force: true }) }

	const exactDir = mkdtempSync(join(tmpdir(), 'cl-shared-source-exact-cap-'))
	try {
		initializeLedger(exactDir, ledgerConfig)
		const ledger = openLedger(exactDir, ledgerConfig)
		try {
			const firstRequest = request('claim', [[100, 183, 3n * cnet]])
			const secondRequest = request('claim', [[100, 184, cnet]])
			assert.equal(ledger.admit(firstRequest.reservation, clSourceRows(firstRequest.data, firstRequest.sources)), 'queued')
			assert.equal(ledger.admit(secondRequest.reservation, clSourceRows(secondRequest.data, secondRequest.sources)), 'queued')
			const over = request('claim', [[100, 185, 1n]])
			// One wei over exactly 4 CNET is admitted.
			assert.equal(ledger.admit(over.reservation, clSourceRows(over.data, over.sources)), 'queued')
			assert.equal(ledger.state(over.reservation), 'queued')
		} finally { ledger.close() }
	} finally { rmSync(exactDir, { recursive: true, force: true }) }
})

test('source rows and settlement logs must match exact calldata, including every event', () => {
	const r = request('claim', [[100, 1, 1n], [101, 2, 2n]])
	assert.throws(() => clSourceRows(r.data, [...r.sources].reverse()), /does not bind/)
	assert.throws(() => clSourceRows(r.data, [{ ...r.sources[0], reward: '400' }, r.sources[1]]), /invalid CL source row/)
	const logs = r.events.map((event, i) => ({
		address: contract,
		...iface.encodeEventLog('NodeRewardSettled', [5n, wallet, BigInt(i + 1), event]),
	}))
	assert.equal(clReceiptMatches(contract, r.data, logs), true)
	assert.equal(clReceiptMatches(contract, r.data, [logs[0]]), false)
	assert.equal(clReceiptMatches(contract, r.data, [...logs, logs[0]]), false)
	assert.equal(clReceiptMatches(wallet, r.data, logs), false)
})

test('estimation isolates one failed wallet and enforces the caller and policy ceilings', async () => {
	const { TxManager } = await import('../src/txManager')
	const { Keyring } = await import('../src/keyring')
	const { AuditLog } = await import('../src/audit')
	const dir = mkdtempSync(join(tmpdir(), 'cl-estimate-'))
	try {
		const txm = new TxManager({ 224422: { rpcUrls: ['http://127.0.0.1:1'] } }, new Keyring(), new AuditLog(join(dir, 'audit')), { send() {} }, join(dir, 'journal'), 1)
		const healthy = '0x' + '14'.repeat(20)
		const tooExpensive = '0x' + '15'.repeat(20)
		const provider = txm.provider(224422)
		const seen: string[] = []
		provider.getFeeData = async () => ({ gasPrice: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n } as Awaited<ReturnType<typeof provider.getFeeData>>)
		provider.getBalance = async () => 10n ** 30n
		provider.estimateGas = async ({ from }) => {
			seen.push(String(from))
			if (from === wallet) throw new Error('role changed while estimating')
			return from === healthy ? 100_000n : 500_000n
		}
		const r = request('claim', [[100, 1, 1n]])
		const wire = { client: 'claim', array: 'cl', chainId: 224422, candidates: [wallet, healthy, tooExpensive], to: contract,
			data: r.data, value: 0n, gasLimit: 800_000n, maxGas: 600_000n, maxInflightPerKey: 1 }
		const estimateClGas = txm.estimateClGas.bind(txm)
		const eligible = await estimateClGas(wire, wire.candidates)
		assert.deepEqual(seen, wire.candidates)
		assert.deepEqual([...eligible.limits], [[healthy, 170_000n]])
		assert.equal(eligible.allOverCap, false)
		const mixed = await estimateClGas({ ...wire, gasLimit: 169_999n }, wire.candidates)
		assert.deepEqual([...mixed.limits], [])
		assert.equal(mixed.allOverCap, false)
		const over = await estimateClGas({ ...wire, gasLimit: 169_999n }, [healthy, tooExpensive])
		assert.deepEqual([...over.limits], [])
		assert.equal(over.allOverCap, true)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('a failed or interrupted preflight survives restart without reserving any events or quota', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-preflight-'))
	try {
		initializeLedger(dir, ledgerConfig)
		let ledger = openLedger(dir, ledgerConfig)
		const r = request('claim', [[100, 11, 4n * cnet]])
		const next = request('lab', [[100, 12, 1n], [101, 13, cnet]])
		const retry = request('claim', [[102, 14, 2n * cnet]])
		const rows = (item: ReturnType<typeof request>) => clSourceRows(item.data, item.sources)
		assert.equal(ledger.waiting(r.reservation), undefined)
		ledger.startPreflight(r.reservation, rows(r))
		ledger.startPreflight(retry.reservation, rows(retry))
		assert.equal(ledger.state(r.reservation), undefined)
		assert.throws(() => ledger.beginSigning(r.reservation, wallet, 0), /could be unknown|may be unknown/)
		ledger.close()

		ledger = openLedger(dir, ledgerConfig)
		assert.equal(ledger.waiting(r.reservation), 'PREFLIGHT_RETRY')
		assert.throws(() => ledger.waiting({ ...r.reservation, fingerprint: next.reservation.fingerprint }), /different preflight/)
		assert.equal(ledger.admit(next.reservation, rows(next)), 'queued', 'preflight does not consume another request’s remaining quota')
		// The preflight never reserved quota, and no signer cap refuses it now.
		assert.equal(ledger.admit(r.reservation, rows(r)), 'queued')
		ledger.discardPreflight(r.reservation)
		assert.equal(ledger.waiting(r.reservation), undefined)
		assert.equal(ledger.waiting(retry.reservation), 'PREFLIGHT_RETRY')
		assert.equal(ledger.admit(retry.reservation, rows(retry)), 'queued')
		assert.equal(ledger.waiting(retry.reservation), undefined,
			'an admitted request without a durable signer job is not reported as live waiting work')
		ledger.beginSigning(retry.reservation, wallet, 0)
		assert.equal(ledger.waiting(retry.reservation), undefined)
		ledger.close()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('a restarted waiting-wallet ticket resumes only with matching durable queued state', async () => {
	const { TxManager, requestFingerprint } = await import('../src/txManager')
	const { Keyring } = await import('../src/keyring')
	const { AuditLog } = await import('../src/audit')
	const dir = mkdtempSync(join(tmpdir(), 'cl-waiting-ticket-'))
	try {
		initializeLedger(dir, ledgerConfig)
		const ledger = openLedger(dir, ledgerConfig)
		const r = request('claim', [[100, 15, 1n]])
		const base = { client: r.reservation.client, array: 'cl', chainId: 224422, candidates: [], to: contract,
			data: r.data, value: 0n, gasLimit: 800_000n, maxInflightPerKey: 1,
			idempotencyKey: r.reservation.paymentKey, ticketRef: 'claim:intent:1234567890abcdef' }
		const fingerprint = requestFingerprint(base)
		const reservation = { ...r.reservation, fingerprint }
		const journal = join(dir, 'journal')
		const event = { client: base.client, trackingId: 'prior-observation', ticketRef: base.ticketRef, paymentKey: base.idempotencyKey, requestFingerprint: fingerprint }
		writeFileSync(journal, [
			JSON.stringify({ ...event, type: 'cl_ticket_observed', legacyHistory: false }),
			JSON.stringify({ ...event, type: 'cl_ticket_attempt_begin', attempt: 1 }),
		].join('\n') + '\n')
		const txm = new TxManager({ 224422: { rpcUrls: ['http://127.0.0.1:1'] } }, new Keyring(), new AuditLog(join(dir, 'audit')), { send() {} }, journal, 1)
		txm.setClAdmission(ledger, () => { throw new Error('wallet must not sign in this test') })
		await assert.rejects(txm.send({ ...base, clReservation: reservation }), /prior CL attempt is signed or could have signed/)
		assert.doesNotMatch(readFileSync(journal, 'utf8'), /cl_ticket_attempt_no_signature/)
		ledger.admit(reservation, clSourceRows(r.data, r.sources))
		await assert.rejects(txm.send({ ...base, clReservation: reservation }), /no keys in array/)
		const events = readFileSync(journal, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line))
		assert.ok(events.some((row) => row.type === 'cl_ticket_attempt_no_signature' && row.attempt === 1))
		assert.ok(events.some((row) => row.type === 'cl_ticket_attempt_begin' && row.attempt === 2))
		assert.equal(ledger.state(reservation), 'queued')
		ledger.close()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('gas cap closure fences only the same unsent key across restart and preserves quota for its children', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-gas-cap-'))
	try {
		initializeLedger(dir, ledgerConfig)
		let ledger = openLedger(dir, ledgerConfig)
		const batch = request('claim', [[100, 20, 2n * cnet], [100, 21, 2n * cnet]])
		const left = request('claim', [[100, 20, 2n * cnet]])
		const right = request('claim', [[100, 21, 2n * cnet]])
		const rows = (x: ReturnType<typeof request>) => clSourceRows(x.data, x.sources)
		assert.equal(ledger.closeGasCap(batch.reservation), false)
		ledger.startPreflight(batch.reservation, rows(batch))
		assert.equal(ledger.closeGasCap(batch.reservation), true)
		ledger.close()

		ledger = openLedger(dir, ledgerConfig)
		assert.equal(ledger.waiting(batch.reservation), 'GAS_CAP_CLOSED')
		ledger.discardPreflight(batch.reservation)
		assert.throws(() => ledger.startPreflight(batch.reservation, rows(batch)), /permanently closed/)
		assert.throws(() => ledger.admit(batch.reservation, rows(batch)), /permanently closed/)
		assert.equal(ledger.admit(left.reservation, rows(left)), 'queued')
		assert.equal(ledger.closeGasCap(left.reservation), false)
		assert.equal(ledger.admit(right.reservation, rows(right)), 'queued')
		const extra = request('claim', [[100, 22, 1n]])
		assert.equal(ledger.admit(extra.reservation, rows(extra)), 'queued', 'no signer block cap')
		ledger.close()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('a confirmed S6 gas refusal closes its multi-row child durably and same-key admission cannot revive it', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-job-gas-refusal-'))
	try {
		initializeLedger(dir, ledgerConfig)
		let ledger = openLedger(dir,ledgerConfig)
		let recordRefusal = ledger.recordGasLimitRefusal.bind(ledger)
		let listRefusals = ledger.gasLimitRefusals.bind(ledger)
		const r = request('claim', [[100, 30, 2n * cnet], [100, 31, 2n * cnet]])
		const call = { array: 'cl', to: contract, data: r.data, sources: r.sources.map((row) => ({ ...row, beneficiary: wallet })) }
		const parent = { ...r.reservation, fingerprint: clJobFingerprint(call) }
		const admittedRows = clJobSourceRows(call.data,call.sources).rows
		ledger.acceptJob(parent,call,admittedRows)
		const original = ledger.nextJobs(2)[0]!.job
		assert.deepEqual(original.indexes,[0,1])
		assert.equal(recordRefusal({ ...parent, fingerprint: '0x' + 'ff'.repeat(32), childId: original.childId },r.events),false,
			'negative control: removing the parent-fingerprint recheck would accept this mismatched closure')
		assert.equal(recordRefusal({ ...parent, childId: original.childId },[r.events[1]!]),false,
			'negative control: removing the exact child-row-set recheck would accept a partial handoff')
		assert.deepEqual(listRefusals(parent.client,parent.paymentKey,parent.fingerprint),[])
		assert.equal(recordRefusal({ ...parent, childId: original.childId },r.events),true)
		assert.throws(() => ledger.beginSigning({ ...parent, childId: original.childId },wallet,0),/already claimed or wallet nonce/,
			'a durably closed child cannot be reopened through direct beginSigning')
		assert.equal(ledger.queuedChildCount(),0)
		assert.deepEqual(listRefusals(parent.client,parent.paymentKey,parent.fingerprint), [{
			code: -32003, reason: 'gas_limit_exceeded', eventKeys: r.events,
		}])
		ledger.close()

		ledger = openLedger(dir,ledgerConfig)
		recordRefusal = ledger.recordGasLimitRefusal.bind(ledger)
		listRefusals = ledger.gasLimitRefusals.bind(ledger)
		assert.throws(() => ledger.acceptJob(parent,call,admittedRows), (error: unknown) => {
			assert.equal((error as { code?: number }).code,-32003)
			assert.deepEqual((error as { data?: unknown }).data,{ reason: 'gas_limit_exceeded', paymentKey: parent.paymentKey, requestFingerprint: parent.fingerprint })
			return true
		},'same-key full-batch retry returns a precisely correlated gas refusal')
		assert.equal(ledger.queuedChildCount(),0,'same-key admission does not requeue the marked child')
		assert.equal(ledger.nextJobs(5).length,0,'restart cannot dispatch the gas-refused child')
		assert.equal(recordRefusal({ ...parent, childId: original.childId },r.events),true,'duplicate durable closure is idempotent')
		assert.deepEqual(ledger.jobStatus(parent),{ status: 'HELD', rows: r.events.map((eventKey) => ({ eventKey, status: 'HELD', txHash: undefined })) })
		const single = request('claim',[[100,32,2n*cnet]])
		const singleCall = { array:'cl',to:contract,data:single.data,sources:single.sources.map((row) => ({ ...row,beneficiary:wallet })) }
		const singleParent = { ...single.reservation,fingerprint:clJobFingerprint(singleCall) }
		ledger.acceptJob(singleParent,singleCall,clJobSourceRows(singleCall.data,singleCall.sources).rows)
		const singleChild = ledger.nextJobs(10).find(({ job }) => job.paymentKey === singleParent.paymentKey)!.job
		assert.equal(recordRefusal({ ...singleParent,childId:singleChild.childId },single.events),false,'a one-row child cannot produce the multi-row gas-limit handoff')
		assert.deepEqual(listRefusals(singleParent.client,singleParent.paymentKey,singleParent.fingerprint),[],'single-row intent remains unmarked')
		ledger.close()
	} finally { rmSync(dir,{ recursive: true, force: true }) }
})

// Recovery provenance: every key the gas-refusal recovery path reads comes from this ledger's own durable rows
// (requests, jobs, children, cl_gas_limit_refusals). A marker whose event keys come from a foreign request must not rebuild a child.
test('a gas-limit recovery intent is rebuilt only from this ledger durable marker and child rows', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-recovery-provenance-'))
	try {
		initializeLedger(dir, ledgerConfig)
		let ledger = openLedger(dir, ledgerConfig)
		const r = request('claim', [[100, 40, 2n * cnet], [100, 41, 2n * cnet]])
		const call = { array: 'cl', to: contract, data: r.data, sources: r.sources.map((row) => ({ ...row, beneficiary: wallet })) }
		const parent = { ...r.reservation, fingerprint: clJobFingerprint(call) }
		ledger.acceptJob(parent, call, clJobSourceRows(call.data, call.sources).rows)
		const child = ledger.nextJobs(2)[0]!.job
		assert.equal(ledger.recordGasLimitRefusal({ ...parent, childId: child.childId }, r.events), true)
		ledger.close()

		// Round trip: the restarted ledger rebuilds the same child from its own marker and child rows.
		ledger = openLedger(dir, ledgerConfig)
		assert.deepEqual(ledger.gasLimitRefusalJobs().map((job) => job.childId), [child.childId])
		ledger.close()

		// Foreign provenance: the marker's event keys are replaced by another request's keys (same fingerprint, same child).
		const foreign = request('claim', [[200, 1, cnet], [200, 2, cnet]])
		const db = new DatabaseSync(join(dir, 'cl-admission.sqlite'))
		db.prepare('UPDATE cl_gas_limit_refusals SET event_keys=? WHERE client=? AND payment_key=? AND child_id=?')
			.run(JSON.stringify(foreign.events), parent.client, parent.paymentKey, child.childId)
		db.close()
		ledger = openLedger(dir, ledgerConfig)
		assert.throws(() => ledger.gasLimitRefusalJobs(), /does not match durable uncompleted child evidence/,
			'a marker carrying a foreign request event key set cannot rebuild the recovery intent')
		ledger.close()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

// Restored from HEAD. The merge had spliced this body into the test above; it has no gas-refusal marker, so PENDING after restart is correct here.
test('one durable autonomous parent survives restart and owns every internal child without another admission', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-job-parent-'))
	try {
		initializeLedger(dir, ledgerConfig)
		let ledger = openLedger(dir,ledgerConfig)
		const r = request('claim', [[100, 30, 2n * cnet], [100, 31, 2n * cnet]])
		const call = { array: 'cl', to: contract, data: r.data, sources: r.sources.map((row) => ({ ...row, beneficiary: wallet })) }
		const parent = { ...r.reservation, fingerprint: clJobFingerprint(call) }
		const admittedRows = clJobSourceRows(call.data,call.sources).rows
		let admissions = 0
		ledger.acceptJob(parent,call,admittedRows,() => admissions++)
		ledger.acceptJob(parent,call,admittedRows,() => admissions++)
		assert.equal(admissions,1)
		ledger.close()

		ledger = openLedger(dir,ledgerConfig)
		assert.deepEqual(ledger.jobStatus(parent).rows.map(({ status }) => status), ['PENDING','PENDING'])
		const original = ledger.nextJobs(2)[0]!.job
		assert.deepEqual(original.indexes,[0,1])
		assert.equal(ledger.queuedChildCount(),1)
		assert.equal(ledger.splitOrHold(original),true)
		assert.equal(ledger.splitOrHold(original),false)
		assert.throws(() => ledger.beginSigning(original,wallet,0), /already claimed/)
		const children = ledger.nextJobs(4).map(({ job }) => job)
		assert.equal(ledger.queuedChildCount(),2)
		assert.equal(children.length,2)
		assert.deepEqual(children.map((child) => clSourceRows(clChildCalldata(child.call.data,child.indexes),
			child.indexes.map((i) => ({ blockNumber: child.call.sources[i]!.blockNumber, withdrawalIndex: child.call.sources[i]!.withdrawalIndex })))[0]!.eventKey), r.events)

		const first = children[0]!, second = children[1]!
		ledger.beginSigning(first,wallet,0)
		const hash = '0x' + 'aa'.repeat(32)
		ledger.recordSigned(first,wallet,0,hash)
		const firstData = clChildCalldata(first.call.data,first.indexes)
		ledger.recordChildPayments(first,wallet,0,hash,[r.events[0]!],[],firstData,
			{chainId:224422,from:wallet,to:first.call.to,nonce:0,value:'0',data:firstData,hash})
		assert.equal(ledger.splitOrHold(second),true)
		assert.deepEqual(ledger.jobStatus(parent), { status: 'HELD', rows: [
			{ eventKey: r.events[0], status: 'PAID', txHash: hash },
			{ eventKey: r.events[1], status: 'HELD', txHash: undefined },
		] })
		assert.equal(ledger.nextJobs(5).length,0)
		const extra = request('lab', [[100,32,1n]])
		assert.equal(ledger.admit(extra.reservation,clSourceRows(extra.data,extra.sources)), 'queued', 'no signer block cap')
		ledger.close()
	} finally {
		rmSync(dir,{ recursive: true, force: true })
	}
})

test('legacy autonomous split retains both children under the original parent across restart and mixed PAID/HELD outcomes', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-legacy-parent-split-'))
	try {
		const config = { ledgerId:'8'.repeat(32) }
		const instanceId = initializeLedger(dir,config)
		let ledger = openLedger(dir,config)
		const sources = [0,1,2].map((index) => ({ blockNumber:210,withdrawalIndex:index + 1,beneficiary:wallet }))
		const eventKeys = sources.map((row) => keccak256(AbiCoder.defaultAbiCoder().encode(['uint256','uint256'],[row.blockNumber,row.withdrawalIndex])))
		const data = iface.encodeFunctionData('settleNodeRewardsGuarded',[[5n,6n,7n],[1n,2n,3n],eventKeys,sources.map((row) => row.beneficiary)])
		const call = { array:'cl',to:contract,data,sources }
		const parent = { client:'claim',paymentKey:`vdr-settle:${keccak256(data)}`,fingerprint:clJobFingerprint(call) }
		ledger.acceptJob(parent,call,clJobSourceRows(data,sources).rows)
		const original = ledger.nextJobs(1)[0]!.job
		assert.deepEqual(original.indexes,[0,1,2])
		ledger.partitionChild(original,[0,1],[2],[])
		assert.throws(() => ledger.beginSigning({ ...parent,childId:original.childId },wallet,0),/already claimed or wallet nonce/,
			'the superseded unsplit child cannot sign after the non-gas partition')
		ledger.partitionChild(original,[0,1],[2],[])
		assert.deepEqual(ledger.nextJobs(10).map(({job}) => job.indexes),[[0,1],[2]],'repeated non-gas split does not duplicate either child')
		ledger.close()

		ledger = openLedger(dir,config)
		assert.throws(() => ledger.beginSigning({ ...parent,childId:original.childId },wallet,2),/already claimed or wallet nonce/,
			'the old superseded child still cannot begin signing after reopening the library')
		const children = ledger.nextJobs(10).map(({job}) => job).filter((job) => job.paymentKey === parent.paymentKey)
		assert.equal(children.length,2,'restart reconstructs both queued subjobs')
		assert.ok(children.every((child) => child.client === parent.client && child.paymentKey === parent.paymentKey && child.fingerprint === parent.fingerprint),
			'both child tasks remain owned by the original parent identity')
		const paid = children.find((child) => child.indexes.length === 2)!
		const held = children.find((child) => child.indexes.length === 1)!
		ledger.beginSigning(paid,wallet,0)
		// The transaction identity is the child's own signed transaction (HEAD 53449b51 contract, clAdmission.ts recordChildPayments); no dummy object.
		const paidHash = '0x' + '88'.repeat(32)
		ledger.recordSigned(paid,wallet,0,paidHash)
		const paidData = clChildCalldata(paid.call.data,paid.indexes,paid.call.sources.map((row) => row.beneficiary))
		ledger.recordChildPayments(paid,wallet,0,paidHash,eventKeys.slice(0,2),[],paidData,
			{chainId:224422,from:wallet,to:paid.call.to,nonce:0,value:'0',data:paidData,hash:paidHash})
		assert.equal(ledger.splitOrHold(held),true,'the one-row sibling follows the legacy ordinary HELD path, not gas refusal')
		assert.throws(() => ledger.beginSigning(held,wallet,1),/already claimed or wallet nonce/)
		ledger.close()

		ledger = openLedger(dir,config)
		const status = ledger.jobStatus(parent)
		assert.equal(status.status,'HELD')
		assert.deepEqual(status.rows.map(({eventKey,status,txHash}) => ({eventKey,status,txHash})),[
			{eventKey:eventKeys[0],status:'PAID',txHash:'0x' + '88'.repeat(32)},
			{eventKey:eventKeys[1],status:'PAID',txHash:'0x' + '88'.repeat(32)},
			{eventKey:eventKeys[2],status:'HELD',txHash:undefined},
		],'the restarted parent proof preserves exact keys, states, and hashes for all three rows')
		assert.deepEqual(ledger.gasLimitRefusals(parent.client,parent.paymentKey,parent.fingerprint),[],'legacy ordinary HELD has no S6 gas refusal group')
		assert.equal(ledger.nextJobs(10).some(({job}) => job.paymentKey === parent.paymentKey),false,'terminal paid and ordinary HELD children are not dispatched')
		ledger.close()
	} finally { rmSync(dir,{recursive:true,force:true}) }
})

test('a finalized child credits its exact paid event, keeps unproven rows reserved, and never signs it again', () => {
	const dir = mkdtempSync(join(tmpdir(), 'cl-partial-child-'))
	try {
		initializeLedger(dir,ledgerConfig)
		let ledger = openLedger(dir,ledgerConfig)
		const r = request('claim',[[100,33,2n*cnet],[100,34,2n*cnet]])
		const call = { array:'cl',to:contract,data:r.data,sources:r.sources.map((source) => ({ ...source, beneficiary:wallet })) }
		const parent = { ...r.reservation,fingerprint:clJobFingerprint(call) }
		ledger.acceptJob(parent,call,clJobSourceRows(call.data,call.sources).rows)
		const child = ledger.nextJobs(1)[0]!.job
		const hash = '0x'+'aa'.repeat(32)
		ledger.beginSigning(child,wallet,0)
		ledger.recordSigned(child,wallet,0,hash)
		const actualBeneficiary = [wallet,'0x'+'23'.repeat(20)]
		const logs = r.events.map((event,i) => ({
			address:contract, ...iface.encodeEventLog('NodeRewardSettled',[5n,actualBeneficiary[i]!,2n*cnet,event]),
		}))
		const expected = new Map(ledger.childPayees(child).map((row) => [row.eventKey,row.beneficiary]))
		assert.deepEqual(clReceiptPaymentKeys(contract,r.data,logs,expected),[r.events[0]])
		assert.deepEqual(clReceiptPaymentKeys(contract,r.data,[logs[0]!],expected),[r.events[0]])
		const childData = clChildCalldata(child.call.data,child.indexes)
		ledger.recordChildPayments(child,wallet,0,hash,clReceiptPaymentKeys(contract,r.data,logs,expected)!,[],childData,
			{chainId:224422,from:wallet,to:child.call.to,nonce:0,value:'0',data:childData,hash})
		ledger.close()

		ledger = openLedger(dir,ledgerConfig)
		assert.deepEqual(ledger.jobStatus(parent),{status:'UNKNOWN',rows:[
			{eventKey:r.events[0],status:'PAID',txHash:hash},
			{eventKey:r.events[1],status:'UNKNOWN',txHash:hash},
		]})
		assert.equal(ledger.nextJobs(2).length,0)
		assert.throws(() => ledger.beginSigning(child,wallet,1),/already claimed/)
		const repeated = request('lab',[[100,34,1n]])
		assert.equal(ledger.admit(repeated.reservation,clSourceRows(repeated.data,repeated.sources)),'queued')
		assert.deepEqual(ledger.jobStatus(parent).rows[0],{eventKey:r.events[0],status:'PAID',txHash:hash})
		ledger.close()
	} finally {
		rmSync(dir,{recursive:true,force:true})
	}
})


test('guarded ABI binds authenticated recipients and keeps a finalized skipped event reserved across restart', () => {
	const dir = mkdtempSync(join(tmpdir(),'cl-guarded-receipt-'))
	try {
		initializeLedger(dir,ledgerConfig)
		let ledger = openLedger(dir,ledgerConfig)
		const r = request('claim',[[100,35,2n*cnet],[100,36,2n*cnet]])
		const changed = '0x' + '23'.repeat(20)
		const oldPayees = [wallet,wallet]
		const data = clChildCalldata(r.data,[0,1],oldPayees)
		assert.equal(data.slice(0,10),'0xe806e977')
		assert.deepEqual(Array.from(iface.decodeFunctionData('settleNodeRewardsGuarded',data)[3]),oldPayees)
		const sources = r.sources.map((source) => ({ ...source, beneficiary: wallet }))
		assert.throws(() => clJobSourceRows(data,[sources[0],{ ...sources[1], beneficiary: changed }]),/authenticated source row/)
		const call = { array: 'cl', to: contract, data, sources }
		const parent = { client: 'claim', paymentKey: 'vdr-settle:' + keccak256(data), fingerprint: clJobFingerprint(call) }
		ledger.acceptJob(parent,call,clJobSourceRows(data,sources).rows)
		const child = ledger.nextJobs(1)[0]!.job
		const hash = '0x' + 'ab'.repeat(32)
		ledger.beginSigning(child,wallet,0)
		ledger.recordSigned(child,wallet,0,hash)
		const paid = { address: contract, ...iface.encodeEventLog('NodeRewardSettled',[5n,wallet,2n*cnet,r.events[0]]) }
		const skipped = { address: contract, ...iface.encodeEventLog('NodeRewardBeneficiaryMismatch',[5n,r.events[1],wallet,changed]) }
		assert.deepEqual(clReceiptSkippedKeys(contract,data,[paid,skipped]),[r.events[1]])
		assert.deepEqual(clReceiptSkippedKeys(contract,data,[paid,skipped,skipped]),[])
		assert.deepEqual(clReceiptSkippedKeys(contract,data,[{ ...skipped,address: wallet }]),[])
		assert.deepEqual(clReceiptSkippedKeys(contract,r.data,[paid,skipped]),[])
		const conflict = { address: contract, ...iface.encodeEventLog('NodeRewardSettled',[5n,wallet,2n*cnet,r.events[1]]) }
		assert.deepEqual(clReceiptSkippedKeys(contract,data,[paid,skipped,conflict]),[])
		assert.deepEqual(clReceiptPaymentKeys(contract,data,[paid,skipped,conflict]),[r.events[0]])
		const recipients = new Map(ledger.childPayees(child).map(({ eventKey,beneficiary }) => [eventKey,beneficiary]))
		ledger.recordChildPayments(child,wallet,0,hash,clReceiptPaymentKeys(contract,data,[paid,skipped],recipients)!,
			clReceiptSkippedKeys(contract,data,[paid,skipped]),data,
			{chainId:224422,from:wallet,to:call.to,nonce:0,value:'0',data,hash})
		ledger.close()

		ledger = openLedger(dir,ledgerConfig)
		assert.deepEqual(ledger.jobStatus(parent),{ status: 'HELD',rows: [
			{ eventKey: r.events[0],status: 'PAID',txHash: hash },
			{ eventKey: r.events[1],status: 'SKIPPED',txHash: hash },
		] })
		assert.equal(ledger.nextJobs(1).length,0)
		const repeated = request('lab',[[100,36,1n]])
		const excess = request('lab',[[100,37,1n]])
		assert.equal(ledger.admit(repeated.reservation,clSourceRows(repeated.data,repeated.sources)),'queued')
		assert.deepEqual(ledger.jobStatus(parent).rows[1],{eventKey:r.events[1],status:'SKIPPED',txHash:hash})
		assert.equal(ledger.admit(excess.reservation,clSourceRows(excess.data,excess.sources)),'queued','no signer block cap')
		ledger.close()
	} finally {
		rmSync(dir,{ recursive: true,force: true })
	}
})


test('observation-path-only stand-in: a restored legacy settlement record is checked by its original hash and never sent again', async () => {
	const { TxManager } = await import('../src/txManager')
	const { Keyring } = await import('../src/keyring')
	const { HdRoot } = await import('../src/hd')
	const { AuditLog } = await import('../src/audit')
	const dir = mkdtempSync(join(tmpdir(),'cl-legacy-observe-'))
	try {
		const r = request('claim',[[100,38,1n]])
		const signer = Wallet.createRandom()
		const raw = await signer.signTransaction({chainId:224422,nonce:0,to:contract,data:r.data,value:0n,gasLimit:500_000n,gasPrice:1n})
		const hash = Transaction.from(raw).hash!
		const now = new Date().toISOString()
		const root = HdRoot.fromEntropy(new Uint8Array(32))
		const keyring = new Keyring()
		keyring.load(root,null)
		const journal = join(dir,'journal')
		writeFileSync(journal,JSON.stringify({
			id: 'legacy-observation-only', client: 'claim', array: 'cl', chainId: 224422, from: signer.address, to: contract, nonce: 0,
			data: r.data, value: '0', gasLimit: '500000', gasPrice: '1', idempotencyKey: r.reservation.paymentKey,
			hash, hashes: [hash], raw, status: 'sent',resends: 0,createdAt: now,updatedAt: now,lastSentAt: 0,
			clReservation: r.reservation,
		})+'\n')
		const txm = new TxManager({ 224422: { rpcUrls: ['http://127.0.0.1:1'] } },keyring,new AuditLog(join(dir,'audit')),{ send() {} },journal,1)
		// This stand-in only isolates the observation-path guard; persistent owner/hash binding is covered by the real SQLite tick matrix in clS4Rows.test.ts.
		txm.setClAdmission({legacyReceiptBinding:() => true} as unknown as ClAdmission,() => ({recheck:async()=>undefined,close:()=>undefined}),true)
		const provider = txm.provider(224422)
		const reads: string[] = []
		let sends = 0
		provider.getTransactionReceipt = async (original) => { reads.push(original); return null }
		provider.broadcastTransaction = async () => { sends++; throw new Error('legacy broadcast forbidden') }
		await (txm as unknown as { tick(): Promise<void> }).tick()
		assert.deepEqual(reads,[hash])
		assert.equal(sends,0)
		assert.equal(txm.getTrustedTransaction('claim',r.reservation.paymentKey)?.hash,hash)
		keyring.wipe()
		root.wipe()
	} finally {
		rmSync(dir,{ recursive: true,force: true })
	}
})
