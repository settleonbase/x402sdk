import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Transaction, Wallet } from 'ethers'
import type { Alerter } from '../src/alerts'
import type { AuditLog } from '../src/audit'
import { ErrorCode, SignerError } from '../src/errors'
import type { Keyring } from '../src/keyring'
import { TxManager } from '../src/txManager'

const CHAIN = 31_337
const BLOCK_HASH = `0x${'c3'.repeat(32)}`

type RecordShape = {
	id: string; client: string; array: string; chainId: number; from: string; to: string; data: string; value: string
	nonce: number; gasLimit: string; type: number; hash: string; hashes: string[]; raw: string; status: string
	resends: number; createdAt: string; updatedAt: string; lastSentAt: number; budgetWei?: string; budgetDay?: string
	gasPrice?: string; maxFeePerGas?: string; maxPriorityFeePerGas?: string; dailyBudgetWei?: string
}

type Internals = { records: Map<string, RecordShape>; spent: Map<string, bigint>; track(record: RecordShape): Promise<void> }

function fixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), 'non-cl-s3-parity-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const wallet = new Wallet(Wallet.createRandom().privateKey)
	let signatures = 0
	const receipts = new Map<string, Record<string, unknown>>()
	const keyring = {
		unlocked: true,
		info: () => ({ role: 'pm' }),
		signTransaction: (_from: string, tx: Transaction) => {
			signatures++
			tx.signature = wallet.signingKey.sign(tx.unsignedHash)
			return tx.serialized
		},
	} as unknown as Keyring
	const audit = { write: () => undefined } as unknown as AuditLog
	const alerter = { send: () => undefined } as unknown as Alerter
	const config = { [CHAIN]: { rpcUrls: ['http://127.0.0.1:1'], resendAfterMs: 0, maxResends: 2, receiptPollMs: 1000 } }
	const journal = join(dir, 'journal')
	const broadcasts: string[] = []
	const makeManager = () => {
		const manager = new TxManager(config, keyring, audit, alerter, journal, 0)
		Object.assign(manager.provider(CHAIN), {
			getBalance: async () => 10n ** 30n,
			getFeeData: async () => ({ gasPrice: 5n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }),
			getTransactionCount: async () => 0,
			getTransactionReceipt: async (hash: string) => receipts.get(hash.toLowerCase()) ?? null,
			getTransaction: async () => null,
			getBlock: async (tag: string | number) => typeof tag === 'number'
				? { number: tag, hash: BLOCK_HASH } : { number: 100, hash: BLOCK_HASH },
			broadcastTransaction: async (raw: string) => {
				broadcasts.push(raw)
				return { hash: Transaction.from(raw).hash! }
			},
		})
		return manager
	}
	const txm = makeManager()
	return { dir, journal, wallet, receipts, broadcasts, txm, internals: txm as unknown as Internals,
		signatures: () => signatures, restart: () => makeManager() }
}

function sendRequest(wallet: Wallet, dailyBudgetWei?: bigint, gasLimit = 10_000n) {
	return { client: 'unrelated-client', array: 'OTHER', chainId: CHAIN, candidates: [wallet.address],
		to: Wallet.createRandom().address, data: '0x', value: 0n, gasLimit, maxInflightPerKey: 2,
		dailyBudgetWei, skipSimulation: true }
}

function sentRecord(f: ReturnType<typeof fixture>, overrides: Partial<RecordShape> = {}): RecordShape {
	const destination = Wallet.createRandom().address
	const tx = Transaction.from({ chainId: CHAIN, nonce: 0, type: 2, to: destination, data: '0x', value: 0n,
		gasLimit: 200_000n, maxFeePerGas: 4n, maxPriorityFeePerGas: 1n })
	tx.signature = f.wallet.signingKey.sign(tx.unsignedHash)
	const now = new Date().toISOString()
	return { id: `${CHAIN}:${f.wallet.address.toLowerCase()}:0`, client: 'unrelated-client', array: 'OTHER', chainId: CHAIN,
		from: f.wallet.address, to: destination, data: '0x', value: '0', nonce: 0, gasLimit: '200000', type: 2,
		hash: tx.hash!, hashes: [tx.hash!], raw: tx.serialized, status: 'sent', resends: 0,
		createdAt: now, updatedAt: now, lastSentAt: Date.now(), ...overrides }
}

async function outcome(f: ReturnType<typeof fixture>, request: ReturnType<typeof sendRequest>) {
	try { return { kind: 'sent', value: await f.txm.send(request) } }
	catch (error) {
		return { kind: error instanceof SignerError && error.code === ErrorCode.RATE_LIMITED ? 'budget-blocked' : 'other-error', error }
	}
}

test('non-CL terminal accounting preserves both UTC-day buckets', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-02T23:59:00.000Z') })
	const crossDay = fixture(t)
	const sent = await crossDay.txm.send(sendRequest(crossDay.wallet, 1_000_000n))
	const record = crossDay.internals.records.get(`${CHAIN}:${crossDay.wallet.address.toLowerCase()}:0`)!
	assert.equal(sent.status, 'sent')
	const yesterday = new Date().toISOString().slice(0, 10)
	const yesterdayKey = `${yesterday}:${CHAIN}:${crossDay.wallet.address.toLowerCase()}`
	assert.equal(crossDay.txm.spentToday(CHAIN, crossDay.wallet.address), 50_000n)
	t.mock.timers.tick(120_000)
	const today = new Date().toISOString().slice(0, 10)
	const todayKey = `${today}:${CHAIN}:${crossDay.wallet.address.toLowerCase()}`
	crossDay.receipts.set(record.hash.toLowerCase(), { hash: record.hash, from: record.from, to: record.to, status: 1,
		blockNumber: 10, blockHash: BLOCK_HASH, gasUsed: 21_000n, gasPrice: 5n, logs: [] })
	await crossDay.internals.track(record)
	assert.equal(crossDay.internals.spent.get(yesterdayKey), 50_000n, 'a non-CL receipt never releases a prior UTC-day hold')
	assert.equal(crossDay.internals.spent.get(todayKey), 105_000n, "the baseline charges the observed terminal fee to today's bucket")

	const sameDay = fixture(t)
	const sameDaySent = await sameDay.txm.send(sendRequest(sameDay.wallet, 1_000_000n))
	const sameDayRecord = sameDay.internals.records.get(`${CHAIN}:${sameDay.wallet.address.toLowerCase()}:0`)!
	assert.equal(sameDaySent.status, 'sent')
	const currentDayKey = `${new Date().toISOString().slice(0, 10)}:${CHAIN}:${sameDay.wallet.address.toLowerCase()}`
	sameDay.receipts.set(sameDayRecord.hash.toLowerCase(), { hash: sameDayRecord.hash, from: sameDayRecord.from, to: sameDayRecord.to,
		status: 1, blockNumber: 10, blockHash: BLOCK_HASH, gasUsed: 21_000n, gasPrice: 5n, logs: [] })
	await sameDay.internals.track(sameDayRecord)
	assert.equal(sameDay.internals.spent.get(currentDayKey), 105_000n, 'same-day settlement releases the live hold and charges the actual fee')
})

test('a running non-CL unpriced gate survives UTC midnight', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-02T23:59:00.000Z') })
	const f = fixture(t)
	const record = sentRecord(f)
	writeFileSync(f.journal, `${JSON.stringify(record)}\n`)
	const running = f.restart()
	const first = await outcome({ ...f, txm: running, internals: running as unknown as Internals } as ReturnType<typeof fixture>, sendRequest(f.wallet, 1_000_000n))
	assert.equal(first.kind, 'budget-blocked', 'the same-day unpriced gate is active before moving the clock')
	assert.equal(f.signatures(), 0)

	t.mock.timers.tick(120_000)
	const afterMidnight = await outcome({ ...f, txm: running, internals: running as unknown as Internals } as ReturnType<typeof fixture>, sendRequest(f.wallet, 1_000_000n))
	assert.equal(afterMidnight.kind, 'budget-blocked', 'unpriced gate survived UTC midnight')
	assert.equal(f.signatures(), 0, 'unpriced gate survived UTC midnight')

	f.receipts.set(record.hash.toLowerCase(), { hash: record.hash, from: record.from, to: record.to, status: 1,
		blockNumber: 10, blockHash: BLOCK_HASH, gasUsed: 21_000n, gasPrice: 5n, logs: [] })
	await (running as unknown as Internals).track(record)
	const afterClear = await outcome({ ...f, txm: running, internals: running as unknown as Internals } as ReturnType<typeof fixture>, sendRequest(f.wallet, 1_000_000n))
	assert.equal(afterClear.kind, 'sent', 'a real terminal receipt clears the pending unpriced marker')
	assert.equal(f.signatures(), 1)
})

test('a new non-CL unbudgeted pending row is reconstructed when a budget is later enabled', async (t) => {
	const f = fixture(t)
	const first = await f.txm.send(sendRequest(f.wallet, undefined, 200_000n))
	assert.equal(first.status, 'sent')
	const firstRecord = f.internals.records.get(`${CHAIN}:${f.wallet.address.toLowerCase()}:0`)!
	const saved = JSON.parse(readFileSync(f.journal, 'utf8').trim().split('\n').at(-1)!) as RecordShape
	assert.equal(Object.hasOwn(saved, 'budgetWei'), false, 'unbudgeted row has no budgetWei')
	assert.equal(Object.hasOwn(saved, 'budgetDay'), false, 'an unbudgeted non-CL row has no budgetDay')

	const restarted = f.restart()
	const before = f.signatures()
	const next = await outcome({ ...f, txm: restarted, internals: restarted as unknown as Internals } as ReturnType<typeof fixture>,
		sendRequest(f.wallet, 1_500_000n, 200_000n))
	assert.equal(next.kind, 'budget-blocked', 'pending worst-case fee reconstructed')
	assert.equal(f.signatures(), before, 'pending worst-case fee reconstructed')
	assert.ok(firstRecord.raw)
})

