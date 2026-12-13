import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { AbiCoder, FeeData, Interface, keccak256, Transaction, Wallet, type HDNodeWallet } from 'ethers'
import type { Alerter } from '../src/alerts'
import type { AuditLog } from '../src/audit'
import {
	CL_CHAIN_ID,
	CL_WITHDRAW_TARGET,
	ClAdmission,
	clJobFingerprint,
	clJobSourceRows,
	clReceiptMatches,
	initializeClAdmission,
	type ClReservation,
	type ClSettlementObservation,
} from '../src/clAdmission'
import {
	CL_PAYMENT_LINE,
	ClLineGate,
	LINE_REASON_CANCEL_UNPROVEN,
	LINE_REASON_PAYMENT_EVIDENCE,
} from '../src/clLineGate'
import { Keyring } from '../src/keyring'
import { TxManager, type SendRequest, type TxRecord } from '../src/txManager'

const CHAIN = CL_CHAIN_ID
const CLIENT = 'vdr-payout'
const ARRAY = 'cl'
const BLOCK_HASH = `0x${'c3'.repeat(32)}`
const OTHER_BLOCK_HASH = `0x${'ee'.repeat(32)}`
const OTHER_TX_HASH = `0x${'f4'.repeat(32)}`

const guardedIface = new Interface([
	'function settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])',
	'event NodeRewardSettled(uint256 indexed guardianId,address indexed beneficiary,uint256 amount,bytes32 indexed eventKey)',
])
const legacySettleIface = new Interface([
	'function settleNodeRewards(uint256[],uint256[],bytes32[])',
])

type Receipt = {
	hash: string
	from: string
	to: string
	status: number
	blockNumber: number
	blockHash: string
	gasUsed: bigint
	gasPrice: bigint
	logs: unknown[]
}

type AlertEntry = { level: string; code: string; message: string }
type AuditEntry = Record<string, unknown>

type Internals = {
	records: Map<string, TxRecord>
	save(record: TxRecord, notifyTerminal?: boolean): void
	tick(): Promise<void>
	track(record: TxRecord): Promise<void>
	reconcileTerminalRecord(ctx: unknown, saved: TxRecord, receipt?: Receipt): Promise<void>
	finishObservedClOriginal(ctx: unknown, rec: TxRecord, receipt: Receipt): Promise<void>
	finishClCancellation(rec: TxRecord, receipt: Receipt): Promise<void>
	emitClObservation(observation: ClSettlementObservation): void
	releaseClS3Fault(rec: TxRecord, evidence: 'own_cancel_final' | 'original_final'): void
	state(chainId: number, address: string): { inflight: Set<string>; floor: number; next: number | null }
	chains: Map<number, unknown>
	clSignedHere: Set<string>
}

function makeFixture(t: TestContext, options: {
	journalDir?: string
	stopOpen?: boolean
	withClStop?: boolean
} = {}) {
	const dir = options.journalDir ?? mkdtempSync(join(tmpdir(), 'cl-s3-handoff-'))
	if (!options.journalDir) t.after(() => rmSync(dir, { recursive: true, force: true }))

	const wallet = Wallet.createRandom()
	const secondWallet = Wallet.createRandom()
	const nonClWallet = Wallet.createRandom()
	let signatures = 0
	const broadcasts: string[] = []
	const alerts: AlertEntry[] = []
	const audits: AuditEntry[] = []

	const keyring = {
		unlocked: true,
		info: () => ({ role: 'pm' }),
		signTransaction: (from: string, tx: Transaction) => {
			signatures++
			const signer = from.toLowerCase() === secondWallet.address.toLowerCase()
				? secondWallet
				: from.toLowerCase() === nonClWallet.address.toLowerCase()
					? nonClWallet
					: wallet
			tx.signature = signer.signingKey.sign(tx.unsignedHash)
			return tx.serialized
		},
	} as unknown as Keyring

	const receipts = new Map<string, Receipt>()
	const blocks = new Map<number, { number: number; hash: string } | null>()
	let finalized = 100
	let finalizedNonce = 0
	let finalizedReads = 0
	let receiptThrows: Error | null = null
	let stopOpen = options.stopOpen ?? true
	let reconcileCalls = 0

	const clStop = options.withClStop ? {
		admissionGeneration: () => (stopOpen ? 'open-gen' : null),
		withWork: async (_scope: unknown, run: (work: { effect<R>(k: string, fn: () => Promise<R>): Promise<R> }) => Promise<unknown>) =>
			run({ effect: async <R>(_k: string, fn: () => Promise<R>) => fn() }),
		reconcileEffects: async (_keys: readonly string[], observe: () => Promise<unknown>) => {
			reconcileCalls++
			await observe()
			return { kind: 'reconciled' }
		},
	} : undefined

	const admissionDir = join(dir, 'admission')
	mkdirSync(admissionDir, { recursive: true })
	const ledgerId = initializeClAdmission(admissionDir, { ledgerId: 'b'.repeat(32) })

	const journalPath = join(dir, 'journal')
	const makeManager = () => {
		const mgr = new TxManager(
			{
				[CHAIN]: { rpcUrls: ['http://127.0.0.1:1'], resendAfterMs: 0, maxResends: 2, receiptPollMs: 1000 },
				[31_337]: { rpcUrls: ['http://127.0.0.1:1'], resendAfterMs: 0, maxResends: 2, receiptPollMs: 1000 },
			},
			keyring,
			{ write: (entry: AuditEntry) => audits.push(entry) } as unknown as AuditLog,
			{ send: (level: string, code: string, message: string) => alerts.push({ level, code, message }) } as unknown as Alerter,
			journalPath,
			0,
			clStop as never,
		)
		const gate = new ClLineGate()
		let reopened = 0
		mgr.setClLineGate(gate, () => { reopened++ })

		for (const chainId of [CHAIN, 31_337]) {
			Object.assign(mgr.provider(chainId), {
				getTransactionCount: async (_addr: string, tag: string) => (tag === 'finalized' ? finalizedNonce : 0),
				getTransactionReceipt: async (hash: string) => {
					if (receiptThrows) throw receiptThrows
					return receipts.get(hash.toLowerCase()) ?? null
				},
				getTransaction: async () => null,
				getBlock: async (tag: string | number) => {
					if (tag === 'finalized') {
						finalizedReads++
						return { number: finalized, hash: BLOCK_HASH }
					}
					const n = Number(tag)
					return blocks.has(n) ? blocks.get(n)! : { number: n, hash: BLOCK_HASH }
				},
				getBalance: async () => 10n ** 30n,
				getFeeData: async () => new FeeData(4n, 4n, 1n),
				broadcastTransaction: async (raw: string) => {
					broadcasts.push(raw)
					return { hash: Transaction.from(raw).hash! }
				},
			})
		}

		const ledger = new ClAdmission(admissionDir, { ledgerId: 'b'.repeat(32), ledgerInstanceId: ledgerId })
		t.after(() => ledger.close())
		mgr.setClAdmission(ledger, () => ({ recheck: async () => undefined, close: () => undefined }), true)

		return { mgr, gate, ledger, reopened: () => reopened }
	}

	const first = makeManager()
	return {
		dir,
		journalPath,
		wallet,
		secondWallet,
		nonClWallet,
		manager: first.mgr,
		internals: first.mgr as unknown as Internals,
		gate: first.gate,
		ledger: first.ledger,
		reopened: first.reopened,
		receipts,
		blocks,
		alerts,
		audits,
		broadcasts,
		signatures: () => signatures,
		finalizedReads: () => finalizedReads,
		reconcileCalls: () => reconcileCalls,
		setFinalized: (n: number) => { finalized = n },
		setFinalizedNonce: (n: number) => { finalizedNonce = n },
		setReceiptThrows: (err: Error | null) => { receiptThrows = err },
		setStopOpen: (open: boolean) => { stopOpen = open },
		restart: () => makeManager(),
	}
}

function signTx(wallet: Wallet | HDNodeWallet, params: {
	nonce: number
	to: string
	data: string
	maxFeePerGas?: bigint
	maxPriorityFeePerGas?: bigint
	value?: bigint
}): Transaction {
	const tx = Transaction.from({
		chainId: CHAIN,
		nonce: params.nonce,
		type: 2,
		to: params.to,
		data: params.data,
		value: params.value ?? 0n,
		gasLimit: 200_000n,
		maxFeePerGas: params.maxFeePerGas ?? 4n,
		maxPriorityFeePerGas: params.maxPriorityFeePerGas ?? 1n,
	})
	tx.signature = wallet.signingKey.sign(tx.unsignedHash)
	return tx
}

function makeGuardedInput(recipient: string, blockNumber = 100, withdrawalIndex = 1, guardianId = 5n, amount = 1n) {
	const eventKey = keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [blockNumber, withdrawalIndex]))
	const data = guardedIface.encodeFunctionData('settleNodeRewardsGuarded', [[guardianId], [amount], [eventKey], [recipient]])
	const call = {
		array: ARRAY,
		to: CL_WITHDRAW_TARGET,
		data,
		sources: [{ blockNumber, withdrawalIndex, beneficiary: recipient }],
	}
	const parsed = clJobSourceRows(data, call.sources)
	const parent: ClReservation = {
		client: CLIENT,
		paymentKey: `vdr-settle:${keccak256(data)}`,
		fingerprint: clJobFingerprint(call),
	}
	return { eventKey, data, call, parsed, parent, guardianId, amount }
}

function setupChildlessParent(f: ReturnType<typeof makeFixture>, opts: {
	guarded?: boolean
	nonce?: number
	blockNumber?: number
	withdrawalIndex?: number
	amount?: bigint
	holdS3?: boolean
	signInProcess?: boolean
	status?: TxRecord['status']
	clHandoffComplete?: boolean
} = {}) {
	const recipient = Wallet.createRandom().address
	const nonce = opts.nonce ?? 3
	const guarded = opts.guarded ?? true
	const blockNumber = opts.blockNumber ?? 100
	const withdrawalIndex = opts.withdrawalIndex ?? 1
	const amount = opts.amount ?? 1n
	const input = makeGuardedInput(recipient, blockNumber, withdrawalIndex, 5n, amount)
	const data = guarded
		? input.data
		: legacySettleIface.encodeFunctionData('settleNodeRewards', [[5n], [amount], [input.eventKey]])
	const parent: ClReservation = guarded
		? input.parent
		: { client: CLIENT, paymentKey: `vdr-settle:${keccak256(data)}`, fingerprint: keccak256(data) }

	f.ledger.admit(parent, input.parsed.rows)
	f.ledger.beginSigning(parent, f.wallet.address, nonce)
	const tx = signTx(f.wallet, { nonce, to: CL_WITHDRAW_TARGET, data })
	const now = new Date().toISOString()
	const rec: TxRecord = {
		id: `${CHAIN}:${f.wallet.address.toLowerCase()}:${nonce}`,
		client: CLIENT,
		idempotencyKey: parent.paymentKey,
		array: ARRAY,
		chainId: CHAIN,
		from: f.wallet.address,
		to: CL_WITHDRAW_TARGET,
		data,
		value: '0',
		nonce,
		gasLimit: '200000',
		type: 2,
		maxFeePerGas: '4',
		maxPriorityFeePerGas: '1',
		raw: tx.serialized,
		hash: tx.hash!,
		hashes: [tx.hash!],
		status: opts.status ?? 'sent',
		resends: 0,
		createdAt: now,
		updatedAt: now,
		lastSentAt: 0,
		clReservation: parent,
		clPaymentFingerprint: parent.fingerprint,
		clHandoffComplete: opts.clHandoffComplete ?? false,
	}
	f.ledger.recordSigned(parent, f.wallet.address, nonce, rec.hash)
	if (opts.signInProcess !== false) {
		f.internals.clSignedHere.add(rec.id)
		;(f.internals as unknown as { processSignedClRecords: Set<string> }).processSignedClRecords.add(`${rec.id}\\n${rec.hash}`)
	}
	if (opts.holdS3 !== false) {
		f.gate.openCancelUnproven({
			line: CL_PAYMENT_LINE,
			recordId: rec.id,
			identity: `${rec.from.toLowerCase()}:${rec.nonce}`,
			now: Date.now(),
		})
	}
	f.internals.save(rec)
	const st = f.internals.state(CHAIN, rec.from)
	st.inflight.add(rec.id)
	st.floor = Math.max(st.floor, rec.nonce + 1)
	return { rec, parent, recipient, eventKey: input.eventKey, guardianId: input.guardianId, amount }
}

function receiptFor(rec: TxRecord, hash = rec.hash, overrides: Partial<Receipt> = {}): Receipt {
	return {
		hash,
		from: rec.from,
		to: rec.to,
		status: 1,
		blockNumber: 10,
		blockHash: BLOCK_HASH,
		gasUsed: 21_000n,
		gasPrice: 5n,
		logs: [],
		...overrides,
	}
}

function settledLog(guardianId: bigint, recipient: string, amount: bigint, eventKey: string, txHash: string, blockNumber = 10) {
	return {
		address: CL_WITHDRAW_TARGET,
		...guardedIface.encodeEventLog('NodeRewardSettled', [guardianId, recipient, amount, eventKey]),
		transactionHash: txHash,
		blockNumber,
		blockHash: BLOCK_HASH,
	}
}

// --- §4.1 Positive Controls (P1-P6) ---

test('§4.1 P1-P3 positive controls: valid event, restored amount, single valid event prove and release after handoff', async (t) => {
	for (const mode of ['P1-valid', 'P2-restored-amount', 'P3-single-event'] as const) {
		await t.test(mode, async (t) => {
			const f = makeFixture(t)
			const amount = mode === 'P2-restored-amount' ? 7n : 1n
			const { rec, parent, recipient, eventKey, guardianId } = setupChildlessParent(f, { amount })
			let provenCount = 0
			let lastProven: ClSettlementObservation | undefined
			let terminalCount = 0
			f.manager.onClObservation((obs) => {
				if (obs.status === 'proven') {
					provenCount++
					lastProven = obs
				}
			})
			f.manager.onTerminal(() => { terminalCount++ })

			f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, {
				logs: [settledLog(guardianId, recipient, amount, eventKey, rec.hash)],
			}))
			await f.internals.tick()

			const saved = f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })
			assert.equal(saved?.status, 'mined')
			assert.equal(saved?.clHandoffComplete, true)
			assert.equal(f.internals.state(CHAIN, rec.from).inflight.has(rec.id), false)
			assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), false)
			assert.equal(f.reopened(), 1)
			assert.equal(provenCount, 1)
			assert.equal(lastProven?.signedByProcess, true)
			assert.equal(lastProven?.parent.paymentKey, parent.paymentKey)
			assert.equal(terminalCount, 1)
			assert.equal(f.ledger.jobStatus(parent).status, 'SETTLED')
		})
	}
})

test('§4.1 P4 positive control: consistent binding commits paid and clears S5 once rechecked and handed off', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
	const f = makeFixture(t)
	const { rec, parent, recipient, eventKey, guardianId, amount } = setupChildlessParent(f, { holdS3: false })
	const db = (f.ledger as unknown as { db: DatabaseSync }).db
	db.prepare("UPDATE cl_request_rows SET result='PAID', source='legacy_settled', tx_hash=? WHERE client=? AND payment_key=? AND event_key=?")
		.run(OTHER_TX_HASH, parent.client, parent.paymentKey, eventKey)
	f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, {
		logs: [settledLog(guardianId, recipient, amount, eventKey, rec.hash)],
	}))
	await f.internals.tick()
	assert.equal(f.gate.views(CL_PAYMENT_LINE).some((v) => v.reason === LINE_REASON_PAYMENT_EVIDENCE && v.recordId === rec.id), true)
	assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.clHandoffComplete, false)

	db.prepare('UPDATE cl_request_rows SET result=NULL, source=NULL, tx_hash=NULL WHERE client=? AND payment_key=? AND event_key=?')
		.run(parent.client, parent.paymentKey, eventKey)
	t.mock.timers.tick(61_000)
	await f.internals.tick()

	assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), false)
	assert.equal(f.reopened(), 1)
	assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.clHandoffComplete, true)
	assert.equal(f.internals.state(CHAIN, rec.from).inflight.has(rec.id), false)
	assert.equal(f.ledger.jobStatus(parent).status, 'SETTLED')
})

test('§4.1 P5-P6 positive controls: recovered SQLite write and split state recover idempotently once', async (t) => {
	await t.test('P5 SQLite recovers writable', async (t) => {
		const f = makeFixture(t)
		const { rec, parent, recipient, eventKey, guardianId, amount } = setupChildlessParent(f)
		const db = (f.ledger as unknown as { db: DatabaseSync }).db
		db.exec("CREATE TRIGGER fail_write_p5 BEFORE UPDATE ON requests BEGIN SELECT RAISE(ABORT, 'disk busy'); END")
		f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, {
			logs: [settledLog(guardianId, recipient, amount, eventKey, rec.hash)],
		}))
		await f.internals.tick()
		assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.clHandoffComplete, false)
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)

		db.exec('DROP TRIGGER fail_write_p5')
		let terminals = 0
		f.manager.onTerminal(() => { terminals++ })
		await f.internals.tick()
		assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.clHandoffComplete, true)
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), false)
		assert.equal(terminals, 1)
		assert.equal(f.signatures(), 0)
	})

	await t.test('P6 SQLite already paid, journal becomes writable', async (t) => {
		const f = makeFixture(t)
		const { rec, parent, recipient, eventKey, guardianId, amount } = setupChildlessParent(f)
		f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, {
			logs: [settledLog(guardianId, recipient, amount, eventKey, rec.hash)],
		}))
		const realSave = f.internals.save.bind(f.manager)
		let failSecondSave = true
		f.internals.save = (row, notify) => {
			if (failSecondSave && row.clHandoffComplete === true) throw new Error('tx journal persist failed')
			realSave(row, notify)
		}
		await f.internals.tick()
		assert.equal(f.ledger.jobStatus(parent).status, 'SETTLED')
		assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.clHandoffComplete, false)
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)

		failSecondSave = false
		const sigBefore = f.signatures()
		let terminals = 0
		f.manager.onTerminal(() => { terminals++ })
		await f.internals.tick()
		assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.clHandoffComplete, true)
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), false)
		assert.equal(f.reopened(), 1)
		assert.equal(terminals, 1)
		assert.equal(f.signatures(), sigBefore)
		assert.equal(f.broadcasts.length, 0)
	})
})

// --- §4.2 Negative Controls N01-N24 ---

test('§4.2 N01-N03: missing event, wrong amount, duplicate event never release S3 or complete handoff', async (t) => {
	for (const kind of ['N01-missing', 'N02-amount', 'N03-duplicate'] as const) {
		await t.test(kind, async (t) => {
			const f = makeFixture(t)
			const { rec, parent, recipient, eventKey, guardianId, amount } = setupChildlessParent(f)
			const logs = kind === 'N01-missing'
				? []
				: kind === 'N02-amount'
					? [settledLog(guardianId, recipient, amount + 99n, eventKey, rec.hash)]
					: [
						settledLog(guardianId, recipient, amount, eventKey, rec.hash),
						settledLog(guardianId, recipient, amount, eventKey, rec.hash),
					]
			assert.equal(clReceiptMatches(rec.to, rec.data, logs as never), false)

			const observations: ClSettlementObservation[] = []
			let terminals = 0
			let releases = 0
			f.manager.onClObservation((o) => observations.push(o))
			f.manager.onTerminal(() => { terminals++ })
			f.manager.onInflightRelease(() => { releases++ })
			f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, { logs }))

			await f.internals.tick()
			const saved = f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })
			assert.equal(saved?.status, 'mined')
			assert.equal(saved?.clHandoffComplete, false)
			assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
			assert.equal(f.gate.views(CL_PAYMENT_LINE).some((v) => v.reason === LINE_REASON_CANCEL_UNPROVEN && v.recordId === rec.id), true)
			assert.equal(f.internals.state(CHAIN, rec.from).inflight.has(rec.id), true)
			assert.equal(f.reopened(), 0)
			assert.equal(terminals, 0)
			assert.equal(releases, 0)
			assert.equal(observations.some((o) => o.status === 'proven'), false)
			assert.equal(observations.some((o) => o.status === 'evidence_conflict' && o.reason === 'missing_evidence'), true)
			assert.equal(f.audits.some((a) => a.event === 'cl.receipt.payment_unproven' && a.reason === 'missing_evidence'), true)
			assert.notEqual(f.ledger.jobStatus(parent).status, 'SETTLED')
			assert.equal(f.ledger.jobStatus(parent).rows.some((r) => r.status === 'PAID'), false)
			const job = f.ledger.jobStatus(parent)
			assert.equal(job.status, 'HELD')
			assert.equal(job.rows.length, 1)
			assert.equal(job.rows[0]?.eventKey, eventKey)
			assert.equal(job.rows[0]?.status, 'UNKNOWN')
			assert.equal('txHash' in job.rows[0]!, false)
			assert.equal(f.manager.clTerminalHandoffPending(CLIENT, parent.paymentKey), true)
			const db = (f.ledger as unknown as { db: DatabaseSync }).db
			const reqRow = db.prepare('SELECT state FROM requests WHERE client=? AND payment_key=?')
				.get(parent.client, parent.paymentKey) as { state: string } | undefined
			const itemRow = db.prepare('SELECT result FROM cl_request_rows WHERE client=? AND payment_key=?')
				.get(parent.client, parent.paymentKey) as { result: string | null } | undefined
			assert.equal(reqRow?.state, 'signed')
			assert.equal(itemRow?.result, null)
			const exactRows = db.prepare('SELECT result FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?')
				.all(parent.client, parent.paymentKey, eventKey) as { result: string | null }[]
			assert.equal(exactRows.length, 1)
			assert.equal(exactRows[0]?.result, null)
			assert.equal(f.signatures(), 0)
			assert.equal(f.broadcasts.length, 0)
		})
	}
})

test('§4.2 N04-N06: binding conflict, SQLite commit failure, and 3309 handoff save failure retain S3 and occupancy', async (t) => {
	await t.test('N04 durable binding conflict', async (t) => {
		const f = makeFixture(t)
		const { rec, parent, recipient, eventKey, guardianId, amount } = setupChildlessParent(f)
		const db = (f.ledger as unknown as { db: DatabaseSync }).db
		db.prepare("UPDATE cl_request_rows SET result='PAID', source='legacy_settled', tx_hash=? WHERE client=? AND payment_key=? AND event_key=?")
			.run(OTHER_TX_HASH, parent.client, parent.paymentKey, eventKey)
		const observations: ClSettlementObservation[] = []
		let terminals = 0
		f.manager.onClObservation((o) => observations.push(o))
		f.manager.onTerminal(() => { terminals++ })
		f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, {
			logs: [settledLog(guardianId, recipient, amount, eventKey, rec.hash)],
		}))
		await f.internals.tick()

		assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.clHandoffComplete, false)
		assert.equal(f.gate.views(CL_PAYMENT_LINE).some((v) => v.reason === LINE_REASON_CANCEL_UNPROVEN), true)
		assert.equal(f.gate.views(CL_PAYMENT_LINE).some((v) => v.reason === LINE_REASON_PAYMENT_EVIDENCE), true)
		assert.equal(f.internals.state(CHAIN, rec.from).inflight.has(rec.id), true)
		assert.equal(f.reopened(), 0)
		assert.equal(terminals, 0)
		assert.equal(observations.some((o) => o.reason === 'durable_owner_evidence_conflict'), true)
		assert.equal(observations.some((o) => o.status === 'proven'), false)
		const row = db.prepare('SELECT tx_hash FROM cl_request_rows WHERE client=? AND payment_key=? AND event_key=?')
			.get(parent.client, parent.paymentKey, eventKey) as { tx_hash: string }
		assert.equal(row.tx_hash, OTHER_TX_HASH, 'prior owner binding must not be overwritten')
	})

	await t.test('N05 SQLite write failure', async (t) => {
		const f = makeFixture(t)
		const { rec, parent, recipient, eventKey, guardianId, amount } = setupChildlessParent(f)
		const db = (f.ledger as unknown as { db: DatabaseSync }).db
		db.exec("CREATE TRIGGER fail_n05 BEFORE UPDATE ON requests BEGIN SELECT RAISE(ABORT, 'sqlite io error'); END")
		const observations: ClSettlementObservation[] = []
		let terminals = 0
		f.manager.onClObservation((o) => observations.push(o))
		f.manager.onTerminal(() => { terminals++ })
		f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, {
			logs: [settledLog(guardianId, recipient, amount, eventKey, rec.hash)],
		}))
		await f.internals.tick()

		assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.clHandoffComplete, false)
		assert.equal(f.gate.views(CL_PAYMENT_LINE).some((v) => v.reason === LINE_REASON_CANCEL_UNPROVEN), true)
		assert.equal(f.gate.views(CL_PAYMENT_LINE).some((v) => v.reason === LINE_REASON_PAYMENT_EVIDENCE), false)
		assert.equal(f.internals.state(CHAIN, rec.from).inflight.has(rec.id), true)
		assert.equal(f.reopened(), 0)
		assert.equal(terminals, 0)
		assert.equal(observations.some((o) => o.status === 'commit_failed'), true)
		assert.equal(observations.some((o) => o.status === 'proven'), false)
	})

	await t.test('N06 only 3309 handoff save fails after SQLite paid', async (t) => {
		const f = makeFixture(t)
		const { rec, parent, recipient, eventKey, guardianId, amount } = setupChildlessParent(f)
		const realSave = f.internals.save.bind(f.manager)
		let firstMinedSaved = false
		f.internals.save = (row, notify) => {
			if (row.status === 'mined' && row.clHandoffComplete === false) firstMinedSaved = true
			if (row.status === 'mined' && row.clHandoffComplete === true) throw new Error('tx journal persist failed')
			realSave(row, notify)
		}
		const observations: ClSettlementObservation[] = []
		let terminals = 0
		f.manager.onClObservation((o) => observations.push(o))
		f.manager.onTerminal(() => { terminals++ })
		f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, {
			logs: [settledLog(guardianId, recipient, amount, eventKey, rec.hash)],
		}))
		await f.internals.tick()

		assert.equal(firstMinedSaved, true, 'first mined,false save must have persisted before 3309 failure')
		assert.equal(f.ledger.jobStatus(parent).status, 'SETTLED')
		assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.clHandoffComplete, false)
		assert.equal(f.manager.clTerminalHandoffPending(CLIENT, parent.paymentKey), true)
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
		assert.equal(f.internals.state(CHAIN, rec.from).inflight.has(rec.id), true)
		assert.equal(f.reopened(), 0)
		assert.equal(terminals, 0)
		assert.equal(observations.some((o) => o.status === 'proven'), false)
		assert.equal(observations.some((o) => o.status === 'commit_failed' && o.reason === 'journal_commit_failed'), true)
	})
})

test('§4.2 N07-N09: Entry 2 finishObservedClOriginal & STOP already-terminal protect against classes 1-5 and 3309 failure', async (t) => {
	await t.test('N07 entry 2 classes 1-3 + STOP terminal branch', async (t) => {
		for (const kind of ['missing', 'amount', 'duplicate'] as const) {
			const f = makeFixture(t, { withClStop: true, stopOpen: false })
			const { rec, parent, recipient, eventKey, guardianId, amount } = setupChildlessParent(f)
			const logs = kind === 'missing'
				? []
				: kind === 'amount'
					? [settledLog(guardianId, recipient, amount + 5n, eventKey, rec.hash)]
					: [
						settledLog(guardianId, recipient, amount, eventKey, rec.hash),
						settledLog(guardianId, recipient, amount, eventKey, rec.hash),
					]
			const r = receiptFor(rec, rec.hash, { logs })
			await f.internals.finishObservedClOriginal(f.internals.chains.get(CHAIN), rec, r)
			assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.clHandoffComplete, false)
			assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true, `entry 2 must not release S3 on ${kind}`)
			assert.equal(f.reopened(), 0)

			// STOP already-terminal branch with mined,clHandoffComplete=false
			f.receipts.set(rec.hash.toLowerCase(), r)
			await f.internals.tick()
			assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.clHandoffComplete, false)
			assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true, `STOP terminal branch must not release S3 on ${kind}`)
		}
	})

	await t.test('N08 entry 2 classes 4-5', async (t) => {
		for (const kind of ['conflict', 'sqlite-fail'] as const) {
			const f = makeFixture(t)
			const { rec, parent, recipient, eventKey, guardianId, amount } = setupChildlessParent(f)
			const db = (f.ledger as unknown as { db: DatabaseSync }).db
			if (kind === 'conflict') {
				db.prepare("UPDATE cl_request_rows SET result='PAID', source='legacy_settled', tx_hash=? WHERE client=? AND payment_key=? AND event_key=?")
					.run(OTHER_TX_HASH, parent.client, parent.paymentKey, eventKey)
			} else db.exec("CREATE TRIGGER fail_n08 BEFORE UPDATE ON requests BEGIN SELECT RAISE(ABORT, 'write fail'); END")
			const r = receiptFor(rec, rec.hash, { logs: [settledLog(guardianId, recipient, amount, eventKey, rec.hash)] })
			await f.internals.finishObservedClOriginal(f.internals.chains.get(CHAIN), rec, r)
			assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.clHandoffComplete, false)
			assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
			assert.equal(f.reopened(), 0)
		}
	})

	await t.test('N09 entry 2 3309 failure', async (t) => {
		const f = makeFixture(t)
		const { rec, parent, recipient, eventKey, guardianId, amount } = setupChildlessParent(f)
		const realSave = f.internals.save.bind(f.manager)
		f.internals.save = (row, notify) => {
			if (row.status === 'mined' && row.clHandoffComplete === true) throw new Error('tx journal persist failed')
			realSave(row, notify)
		}
		const r = receiptFor(rec, rec.hash, { logs: [settledLog(guardianId, recipient, amount, eventKey, rec.hash)] })
		await assert.rejects(f.internals.finishObservedClOriginal(f.internals.chains.get(CHAIN), rec, r), /tx journal persist failed/)
		assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.status, 'mined')
		assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.clHandoffComplete, false)
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
		assert.equal(f.internals.state(CHAIN, rec.from).inflight.has(rec.id), true)
		assert.equal(f.reopened(), 0)
	})
})

test('§4.2 N10-N11: Entry 3 reconcileTerminalRecord reloaded mined,false rejects unproven and SQLite faults', async (t) => {
	await t.test('N10 reloaded mined,false with classes 1-3', async (t) => {
		for (const kind of ['missing', 'amount', 'duplicate'] as const) {
			const f = makeFixture(t)
			const { rec, parent, recipient, eventKey, guardianId, amount } = setupChildlessParent(f, {
				status: 'mined',
				clHandoffComplete: false,
				holdS3: false,
			})
			const logs = kind === 'missing'
				? []
				: kind === 'amount'
					? [settledLog(guardianId, recipient, amount + 3n, eventKey, rec.hash)]
					: [
						settledLog(guardianId, recipient, amount, eventKey, rec.hash),
						settledLog(guardianId, recipient, amount, eventKey, rec.hash),
					]
			f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, { logs }))
			await f.internals.reconcileTerminalRecord(f.internals.chains.get(CHAIN), rec)
			assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.clHandoffComplete, false)
			assert.equal(f.internals.state(CHAIN, rec.from).inflight.has(rec.id), true)
		}
	})

	await t.test('N11 reloaded mined,false with SQLite conflict/fault retains UNKNOWN and occupancy', async (t) => {
		const f = makeFixture(t)
		const { rec, parent, recipient, eventKey, guardianId, amount } = setupChildlessParent(f, {
			status: 'mined',
			clHandoffComplete: false,
			holdS3: false,
		})
		const db = (f.ledger as unknown as { db: DatabaseSync }).db
		db.prepare("UPDATE cl_request_rows SET result='PAID', source='legacy_settled', tx_hash=? WHERE client=? AND payment_key=? AND event_key=?")
			.run(OTHER_TX_HASH, parent.client, parent.paymentKey, eventKey)
		f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, {
			logs: [settledLog(guardianId, recipient, amount, eventKey, rec.hash)],
		}))
		await f.internals.reconcileTerminalRecord(f.internals.chains.get(CHAIN), rec)
		assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.clHandoffComplete, false)
		assert.equal(f.manager.clTerminalHandoffPending(CLIENT, parent.paymentKey), true)
		assert.equal(f.internals.state(CHAIN, rec.from).inflight.has(rec.id), true)
	})
})

test('§4.2 N12-N15: first save failure and restart crash boundaries preserve occupancy and anti-replay', async (t) => {
	await t.test('N12 first terminal save failure stays sent and duplicate-protected', async (t) => {
		const f = makeFixture(t)
		const { rec, parent, recipient, eventKey, guardianId, amount } = setupChildlessParent(f)
		const realSave = f.internals.save.bind(f.manager)
		f.internals.save = (row, notify) => {
			if (row.status === 'mined') throw new Error('tx journal persist failed')
			realSave(row, notify)
		}
		let terminals = 0
		f.manager.onTerminal(() => { terminals++ })
		f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, {
			logs: [settledLog(guardianId, recipient, amount, eventKey, rec.hash)],
		}))
		await f.internals.tick()
		assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.status, 'sent')
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
		assert.equal(terminals, 0)
		assert.equal(f.audits.some((a) => a.event === 'tx.mined'), false)
		const dup = await f.manager.send({
			client: CLIENT,
			array: ARRAY,
			chainId: CHAIN,
			candidates: [f.wallet.address],
			to: rec.to,
			data: rec.data,
			value: 0n,
			gasLimit: 200_000n,
			idempotencyKey: parent.paymentKey,
			clReservation: parent,
			maxInflightPerKey: 1,
		})
		assert.equal(dup.duplicate, true)
		assert.equal(f.signatures(), 0)
	})

	await t.test('N13 crash after A2 mined,false before SQLite', async (t) => {
		const f = makeFixture(t)
		const { rec, parent, recipient, eventKey, guardianId, amount } = setupChildlessParent(f, {
			status: 'mined',
			clHandoffComplete: false,
		})
		const restarted = f.restart()
		assert.equal(restarted.gate.isHeld(CL_PAYMENT_LINE), false, 'R1: memory gate starts empty on restart')
		assert.equal((restarted.mgr as unknown as Internals).state(CHAIN, rec.from).inflight.has(rec.id), true)
		f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, {
			logs: [settledLog(guardianId, recipient, amount, eventKey, rec.hash)],
		}))
		await (restarted.mgr as unknown as Internals).tick()
		assert.equal(restarted.mgr.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.clHandoffComplete, true)
		assert.equal((restarted.mgr as unknown as Internals).state(CHAIN, rec.from).inflight.has(rec.id), false)
		assert.equal(f.signatures(), 0)
		assert.equal(f.broadcasts.length, 0)
	})

	await t.test('N14 crash after SQLite paid before handoff save blocks same-key replay', async (t) => {
		const f = makeFixture(t)
		const { rec, parent, recipient, eventKey, guardianId, amount } = setupChildlessParent(f, {
			status: 'mined',
			clHandoffComplete: false,
		})
		f.ledger.recordPaid(parent, rec.from, rec.nonce, rec.hash)
		const restarted = f.restart()
		assert.equal(restarted.gate.isHeld(CL_PAYMENT_LINE), false)
		assert.equal((restarted.mgr as unknown as Internals).state(CHAIN, rec.from).inflight.has(rec.id), true)
		const dup = await restarted.mgr.send({
			client: CLIENT,
			array: ARRAY,
			chainId: CHAIN,
			candidates: [f.wallet.address],
			to: rec.to,
			data: rec.data,
			value: 0n,
			gasLimit: 200_000n,
			idempotencyKey: parent.paymentKey,
			clReservation: parent,
			maxInflightPerKey: 1,
		})
		assert.equal(dup.duplicate, true)
		f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, {
			logs: [settledLog(guardianId, recipient, amount, eventKey, rec.hash)],
		}))
		await (restarted.mgr as unknown as Internals).tick()
		assert.equal(restarted.mgr.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.clHandoffComplete, true)
		assert.equal(f.signatures(), 0)
	})

	await t.test('N15 crash after A4 clHandoffComplete:true does not repeat handoff or fee', async (t) => {
		const f = makeFixture(t)
		const { rec, parent } = setupChildlessParent(f, {
			status: 'mined',
			clHandoffComplete: true,
			holdS3: false,
		})
		rec.feeWei = '105000'
		rec.feeSettled = true
		f.internals.save(rec)
		const restarted = f.restart()
		assert.equal((restarted.mgr as unknown as Internals).state(CHAIN, rec.from).inflight.has(rec.id), false)
		let terminals = 0
		restarted.mgr.onTerminal(() => { terminals++ })
		await (restarted.mgr as unknown as Internals).tick()
		assert.equal(terminals, 0)
		assert.equal(f.signatures(), 0)
	})
})

test('§4.2 N16: release, inflightRelease, proven observation, and onTerminal all occur strictly after handoff save(true)', async (t) => {
	const f = makeFixture(t)
	const { rec, recipient, eventKey, guardianId, amount } = setupChildlessParent(f)
	const order: string[] = []
	const realSave = f.internals.save.bind(f.manager)
	f.internals.save = (row, notify) => {
		realSave(row, notify)
		if (row.status === 'mined') order.push(row.clHandoffComplete === true ? 'save:true' : 'save:false')
	}
	const realRelease = f.internals.releaseClS3Fault.bind(f.manager)
	f.internals.releaseClS3Fault = (row, evidence) => {
		order.push('releaseClS3Fault')
		realRelease(row, evidence)
	}
	f.manager.onInflightRelease(() => order.push('inflightRelease'))
	f.manager.onClObservation((obs) => {
		if (obs.status === 'proven') order.push('proven')
	})
	f.manager.onTerminal(() => order.push('onTerminal'))

	f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, {
		logs: [settledLog(guardianId, recipient, amount, eventKey, rec.hash)],
	}))
	await f.internals.tick()

	const saveTrueIdx = order.indexOf('save:true')
	assert.ok(order.indexOf('save:false') >= 0 && saveTrueIdx > order.indexOf('save:false'))
	for (const evt of ['inflightRelease', 'releaseClS3Fault', 'proven', 'onTerminal']) {
		const idx = order.indexOf(evt)
		assert.ok(idx > saveTrueIdx, `${evt} (idx=${idx}) must occur strictly after save:true (idx=${saveTrueIdx}): ${order.join(',')}`)
	}
})

test('§4.2 N17-N21: multi-fault isolation, RPC failures, noncanonical status=0, unfinalized cancel, and cancel handoff failure', async (t) => {
	await t.test('N17 S3 + S5 on same record + another S3 fault', async (t) => {
		t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
		const f = makeFixture(t)
		const first = setupChildlessParent(f, { nonce: 3 })
		const second = setupChildlessParent(f, { nonce: 4, blockNumber: 101, withdrawalIndex: 2 })
		const db = (f.ledger as unknown as { db: DatabaseSync }).db
		db.prepare("UPDATE cl_request_rows SET result='PAID', source='legacy_settled', tx_hash=? WHERE client=? AND payment_key=? AND event_key=?")
			.run(OTHER_TX_HASH, first.parent.client, first.parent.paymentKey, first.eventKey)
		f.receipts.set(first.rec.hash.toLowerCase(), receiptFor(first.rec, first.rec.hash, {
			logs: [settledLog(first.guardianId, first.recipient, first.amount, first.eventKey, first.rec.hash)],
		}))
		await f.internals.tick()
		// Now first holds S3 + S5, second holds S3
		assert.equal(f.gate.views(CL_PAYMENT_LINE).length, 3)
		assert.equal(f.reopened(), 0)

		db.prepare('UPDATE cl_request_rows SET result=NULL, source=NULL, tx_hash=NULL WHERE client=? AND payment_key=? AND event_key=?')
			.run(first.parent.client, first.parent.paymentKey, first.eventKey)
		t.mock.timers.tick(61_000)
		await f.internals.tick()
		// First's S3 and S5 cleared, second's S3 still held -> line must NOT reopen yet!
		assert.equal(f.gate.views(CL_PAYMENT_LINE).length, 1)
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
		assert.equal(f.reopened(), 0)

		f.receipts.set(second.rec.hash.toLowerCase(), receiptFor(second.rec, second.rec.hash, {
			logs: [settledLog(second.guardianId, second.recipient, second.amount, second.eventKey, second.rec.hash)],
		}))
		await f.internals.tick()
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), false)
		assert.equal(f.reopened(), 1)
	})

	await t.test('N18 RPC error / missing receipt / missing or mismatched canonical block', async (t) => {
		for (const mode of ['rpc-throw', 'no-receipt', 'null-block', 'bad-block'] as const) {
			const f = makeFixture(t)
			const { rec, parent } = setupChildlessParent(f)
			if (mode === 'rpc-throw') f.setReceiptThrows(new Error('rpc timeout'))
			else if (mode === 'null-block') {
				f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec))
				f.blocks.set(10, null)
			} else if (mode === 'bad-block') {
				f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, { blockHash: OTHER_BLOCK_HASH }))
			}
			await f.internals.tick()
			const saved = f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })
			assert.equal(saved?.status, 'sent', mode)
			assert.equal(saved?.clHandoffComplete, false, mode)
			assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true, mode)
			assert.equal(f.reopened(), 0, mode)
		}
	})

	await t.test('N19 status=0 noncanonical block on both guarded and non-guarded childless', async (t) => {
		for (const guarded of [true, false]) {
			const f = makeFixture(t)
			const { rec, parent } = setupChildlessParent(f, { guarded })
			f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, { status: 0, blockHash: OTHER_BLOCK_HASH }))
			await f.internals.track(rec)
			assert.equal(f.finalizedReads(), 0)
			assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.status, 'sent')
			assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
			assert.equal(f.reopened(), 0)
		}
	})

	await t.test('N20 unfinalized or identity-mismatched zero-value cancel cannot release own_cancel_final', async (t) => {
		const f = makeFixture(t)
		const { rec } = setupChildlessParent(f, { status: 'cancelled', clHandoffComplete: false })
		const cancel = signTx(f.wallet, { nonce: rec.nonce, to: f.wallet.address, data: '0x', maxFeePerGas: 6n, maxPriorityFeePerGas: 2n })
		rec.cancel = {
			hash: cancel.hash!,
			raw: cancel.serialized,
			createdAt: rec.createdAt,
			lastSentAt: 0,
			gasLimit: '200000',
			type: 2,
			maxFeePerGas: '6',
			maxPriorityFeePerGas: '2',
		}
		f.internals.save(rec)
		f.setFinalized(5)
		f.receipts.set(cancel.hash!.toLowerCase(), receiptFor(rec, cancel.hash!, { to: f.wallet.address, blockNumber: 10 }))
		await f.internals.track(rec)
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
		assert.equal(f.reopened(), 0)

		// Identity mismatch on cancel raw (non-zero value or wrong target)
		const badCancel = signTx(f.wallet, { nonce: rec.nonce, to: CL_WITHDRAW_TARGET, data: '0x', value: 1n })
		rec.cancel = { ...rec.cancel, hash: badCancel.hash!, raw: badCancel.serialized }
		f.internals.save(rec)
		f.setFinalized(100)
		f.receipts.set(badCancel.hash!.toLowerCase(), receiptFor(rec, badCancel.hash!, { to: CL_WITHDRAW_TARGET, blockNumber: 10 }))
		await f.internals.track(rec)
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
		assert.equal(f.reopened(), 0)
	})

	await t.test('N21 3184 cancellation with settlement handoff holds S3 on SQLite or 3309 failure', async (t) => {
		for (const failMode of ['sqlite', '3309'] as const) {
			const f = makeFixture(t)
			const { rec, parent } = setupChildlessParent(f)
			const cancel = signTx(f.wallet, { nonce: rec.nonce, to: f.wallet.address, data: '0x', maxFeePerGas: 6n, maxPriorityFeePerGas: 2n })
			rec.cancel = {
				hash: cancel.hash!,
				raw: cancel.serialized,
				createdAt: rec.createdAt,
				lastSentAt: 0,
				gasLimit: '200000',
				type: 2,
				maxFeePerGas: '6',
				maxPriorityFeePerGas: '2',
			}
			f.internals.save(rec)
			const cancelReceipt = receiptFor(rec, cancel.hash!, { to: f.wallet.address })
			if (failMode === 'sqlite') {
				const db = (f.ledger as unknown as { db: DatabaseSync }).db
				db.exec("CREATE TRIGGER fail_n21 BEFORE UPDATE ON requests BEGIN SELECT RAISE(ABORT, 'sqlite failure'); END")
				await f.internals.finishClCancellation(rec, cancelReceipt)
			} else {
				const realSave = f.internals.save.bind(f.manager)
				f.internals.save = (row, notify) => {
					if (row.status === 'cancelled' && row.clHandoffComplete === true) throw new Error('tx journal persist failed')
					realSave(row, notify)
				}
				await assert.rejects(f.internals.finishClCancellation(rec, cancelReceipt), /tx journal persist failed/)
			}
			assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.status, 'cancelled')
			assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.clHandoffComplete, false)
			assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true, `3184 must not release S3 before handoff succeeds (${failMode})`)
			assert.equal(f.internals.state(CHAIN, rec.from).inflight.has(rec.id), true)
			assert.equal(f.reopened(), 0)
		}
	})
})

test('§4.2/4A.3 N22-N23: S5 recheck cadence (59s vs 60s), persistent insufficiency, stale ticket, and foreign proven rejection', async (t) => {
	await t.test('N22 59s not due, 60s due once, insufficient proof or 3309 failure keeps S5 held', async (t) => {
		t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
		const f = makeFixture(t)
		const { rec, parent, recipient, eventKey, guardianId, amount } = setupChildlessParent(f, { holdS3: false })
		const db = (f.ledger as unknown as { db: DatabaseSync }).db
		db.prepare("UPDATE cl_request_rows SET result='PAID', source='legacy_settled', tx_hash=? WHERE client=? AND payment_key=? AND event_key=?")
			.run(OTHER_TX_HASH, parent.client, parent.paymentKey, eventKey)
		f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, {
			logs: [settledLog(guardianId, recipient, amount, eventKey, rec.hash)],
		}))
		await f.internals.tick()
		assert.equal(f.gate.views(CL_PAYMENT_LINE).length, 1)

		// At 59s: not due; tick() must not bypass S5 recheck interval
		db.prepare('UPDATE cl_request_rows SET result=NULL, source=NULL, tx_hash=NULL WHERE client=? AND payment_key=? AND event_key=?')
			.run(parent.client, parent.paymentKey, eventKey)
		let provenEmits = 0
		f.manager.onClObservation((o) => { if (o.status === 'proven') provenEmits++ })
		t.mock.timers.tick(59_000)
		await f.internals.tick()
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true, '59s must not trigger S5 recheck or bypass via ordinary tick')
		assert.equal(provenEmits, 0)
		assert.equal(f.manager.get({ client: CLIENT, idempotencyKey: parent.paymentKey })?.clHandoffComplete, false)

		// At 60s with missing logs -> stays held, no proven
		f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, { logs: [] }))
		t.mock.timers.tick(2_000)
		await f.internals.tick()
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
		assert.equal(provenEmits, 0)

		// At +60s with valid logs but 3309 failure -> stays held, no proven
		f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, {
			logs: [settledLog(guardianId, recipient, amount, eventKey, rec.hash)],
		}))
		const realSave = f.internals.save.bind(f.manager)
		f.internals.save = (row, notify) => {
			if (row.clHandoffComplete === true) throw new Error('tx journal persist failed')
			realSave(row, notify)
		}
		t.mock.timers.tick(61_000)
		await f.internals.tick()
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true)
		assert.equal(provenEmits, 0)
	})

	await t.test('N23 invalidateInFlight discards late verdict; foreign proven observation cannot clear S5', async (t) => {
		t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
		const f = makeFixture(t)
		const { rec, parent } = setupChildlessParent(f, { holdS3: false })
		f.gate.open({
			line: CL_PAYMENT_LINE,
			evidence: { lane: 'settlement', cause: 'binding_conflict' },
			recordId: rec.id,
			identity: `durable_owner_evidence_conflict|${rec.hash.toLowerCase()}|`,
			signedByThisProcess: true,
			now: Date.now(),
		})
		// During recheck, receipt has NO payment events, but an unrelated/wrong-parent 'proven' observation with the SAME tx hash is emitted!
		f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, { logs: [] }))
		const realFinish = f.internals.finishObservedClOriginal.bind(f.manager)
		f.internals.finishObservedClOriginal = async (ctx, row, r) => {
			// Emit forged/foreign proven observation with same tx hash but wrong recordId / wrong parent fingerprint
			f.internals.emitClObservation({
				status: 'proven',
				recordId: 'wrong-record-id',
				originalHash: row.hash,
				signedByProcess: true,
				parent: { client: parent.client, paymentKey: parent.paymentKey, fingerprint: `0x${'ab'.repeat(32)}` },
				child: null,
				transaction: { chainId: CHAIN, from: row.from, to: row.to, nonce: row.nonce, value: '0', data: row.data, hash: row.hash },
				rows: [],
				disputedKeys: [],
			})
			await realFinish(ctx, row, r)
		}
		t.mock.timers.tick(61_000)
		await f.internals.tick()
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true, 'foreign/wrong-parent proven observation must never clear S5')

		// Now test invalidateInFlight during in-flight check
		f.internals.finishObservedClOriginal = async (ctx, row, r) => {
			f.gate.invalidateInFlight(Date.now())
			await realFinish(ctx, row, r)
		}
		t.mock.timers.tick(61_000)
		await f.internals.tick()
		assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), true, 'invalidateInFlight during recheck must discard check verdict')
	})
})

test('§4.2 N24: prior-process record, duplicate resubmission, other CL wallet, and non-CL line stay isolated', async (t) => {
	const f = makeFixture(t, { withClStop: true })
	const { rec, parent } = setupChildlessParent(f, {
		status: 'mined',
		clHandoffComplete: false,
		holdS3: false,
		signInProcess: false,
	})
	const db = (f.ledger as unknown as { db: DatabaseSync }).db
	const decoded = guardedIface.decodeFunctionData('settleNodeRewardsGuarded', rec.data)
	const recEventKey = String(decoded[2][0])
	const recRecipient = String(decoded[3][0])
	db.prepare("UPDATE cl_request_rows SET result='PAID', source='legacy_settled', tx_hash=? WHERE client=? AND payment_key=? AND event_key=?")
		.run(OTHER_TX_HASH, parent.client, parent.paymentKey, recEventKey)
	f.receipts.set(rec.hash.toLowerCase(), receiptFor(rec, rec.hash, {
		logs: [settledLog(5n, recRecipient, 1n, recEventKey, rec.hash)],
	}))
	await f.internals.tick()

	// Prior-process record warns only, holds nothing (neither S3 nor S5)
	assert.equal(f.gate.isHeld(CL_PAYMENT_LINE), false)
	assert.equal(f.alerts.some((a) => a.level === 'warn'), true)
	assert.equal(f.alerts.some((a) => a.level === 'critical'), false)
	assert.equal(f.internals.state(CHAIN, rec.from).inflight.has(rec.id), true)

	// Same-key send returns duplicate without re-signing
	const dup = await f.manager.send({
		client: CLIENT,
		array: ARRAY,
		chainId: CHAIN,
		candidates: [f.wallet.address],
		to: rec.to,
		data: rec.data,
		value: 0n,
		gasLimit: 200_000n,
		idempotencyKey: parent.paymentKey,
		clReservation: parent,
		maxInflightPerKey: 1,
	})
	assert.equal(dup.duplicate, true)

	// Second CL wallet can still send a new CL request
	const secondInput = makeGuardedInput(Wallet.createRandom().address, 102, 1)
	f.ledger.admit(secondInput.parent, secondInput.parsed.rows)
	const sentSecond = await f.manager.send({
		client: CLIENT,
		array: ARRAY,
		chainId: CHAIN,
		candidates: [f.wallet.address, f.secondWallet.address],
		to: CL_WITHDRAW_TARGET,
		data: secondInput.data,
		value: 0n,
		gasLimit: 200_000n,
		idempotencyKey: secondInput.parent.paymentKey,
		clReservation: secondInput.parent,
		clGasLimits: new Map([[f.secondWallet.address, 200_000n]]),
		maxInflightPerKey: 1,
		skipSimulation: true,
	} as SendRequest)
	assert.equal(sentSecond.from.toLowerCase(), f.secondWallet.address.toLowerCase())

	// Non-CL signing line runs normally in parallel
	const nonClSent = await f.manager.send({
		client: 'unrelated-client',
		array: 'OTHER',
		chainId: 31_337,
		candidates: [f.nonClWallet.address],
		to: Wallet.createRandom().address,
		data: '0x',
		value: 0n,
		gasLimit: 50_000n,
		maxInflightPerKey: 2,
		skipSimulation: true,
	})
	assert.equal(nonClSent.status, 'sent')
	assert.equal(readFileSync(f.journalPath, 'utf8').length > 0, true)
})
