import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { FeeData, Transaction, Wallet, getAddress } from 'ethers'
import type { Alerter } from '../src/alerts'
import { AuditLog } from '../src/audit'
import { ErrorCode, SignerError } from '../src/errors'
import type { Keyring } from '../src/keyring'
import {
	PM_LAB_INITIAL_GAS_CHAIN_ID,
	PM_LAB_INITIAL_GAS_MAX_TOTAL_WEI,
	PM_LAB_INITIAL_GAS_TARGET_WEI,
	runPmLabInitialGas,
	type LabInitialGasDeps,
	type LabInitialGasSnapshot,
} from '../src/pmLabInitialGas'
import { TxManager, type TxRecord } from '../src/txManager'

// Non-CL regression for the shared send path. Every effect is synthetic: the provider and keyring are fakes, the journal and the audit
// log are real files in a temporary directory. The non-CL request is one with no clReservation and no CL withdraw call, so the
// baseline status is 'sent' and then 'mined' or 'sent' on tracking. Nothing here may show 'signed' or 'delivering' in the journal,
// the audit log, the record set, or the Lab initial Gas outcome. It is compiled and run on the frozen tree (four tests pass). The 97fcb02 source does not type-check this .ts file; the same compiled JavaScript passes there at runtime.

const CHAIN = 31_337
const BLOCK_HASH = `0x${'c3'.repeat(32)}`
const HASH = `0x${'ab'.repeat(32)}`
const FORBIDDEN = /"(signed|delivering)"/
const SETTLED: readonly string[] = ['sent', 'mined']

type Internals = {
	records: Map<string, TxRecord>
	track(record: TxRecord): Promise<void>
}

function fixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), 'non-cl-delivery-parity-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const wallet = new Wallet(Wallet.createRandom().privateKey)
	const keyring = {
		unlocked: true,
		info: () => ({ role: 'pm' }),
		signTransaction: (_from: string, tx: Transaction) => {
			tx.signature = wallet.signingKey.sign(tx.unsignedHash)
			return tx.serialized
		},
	} as unknown as Keyring
	const auditPath = join(dir, 'audit.jsonl')
	const audit = new AuditLog(auditPath)
	const alerter = { send: () => undefined } as unknown as Alerter
	const config = { [CHAIN]: { rpcUrls: ['http://127.0.0.1:1'], resendAfterMs: 0, maxResends: 2, receiptPollMs: 1000 } }
	const journal = join(dir, 'journal')
	const receipts = new Map<string, Record<string, unknown>>()
	const broadcasts: string[] = []
	const makeManager = () => {
		const manager = new TxManager(config, keyring, audit, alerter, journal, 0)
		Object.assign(manager.provider(CHAIN), {
			getBalance: async () => 10n ** 30n,
			getFeeData: async () => new FeeData(5n, 5n, 1n),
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
	return {
		wallet, journal, auditPath, receipts, broadcasts, txm,
		internals: txm as unknown as Internals,
		restart: makeManager,
		key: `${CHAIN}:${wallet.address.toLowerCase()}:0`,
	}
}

function nonClRequest(wallet: Wallet) {
	return { client: 'unrelated-client', array: 'OTHER', chainId: CHAIN, candidates: [wallet.address],
		to: Wallet.createRandom().address, data: '0x', value: 0n, gasLimit: 10_000n, maxInflightPerKey: 2, skipSimulation: true }
}

function text(path: string): string {
	return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

test('a non-CL send is journaled and audited as sent, and neither file ever shows signed or delivering', async (t) => {
	const f = fixture(t)
	const sent = await f.txm.send(nonClRequest(f.wallet))
	assert.equal(sent.status, 'sent')
	assert.equal(f.broadcasts.length, 1, 'one broadcast, as the baseline sends a non-CL row')
	assert.equal(f.internals.records.get(f.key)?.status, 'sent')
	assert.match(text(f.journal), /"status":\s*"sent"/, 'positive control: the journal holds the sent row')
	assert.match(text(f.auditPath), /"event":\s*"tx\.sent"/, 'positive control: the audit log holds the sent event')
	assert.doesNotMatch(text(f.journal), FORBIDDEN)
	assert.doesNotMatch(text(f.auditPath), FORBIDDEN)
})

test('tracking a non-CL receipt leaves the row in a baseline state, with no signed or delivering in either file', async (t) => {
	const f = fixture(t)
	await f.txm.send(nonClRequest(f.wallet))
	const record = f.internals.records.get(f.key)!
	f.receipts.set(record.hash.toLowerCase(), { hash: record.hash, from: record.from, to: record.to, status: 1,
		blockNumber: 10, blockHash: BLOCK_HASH, gasUsed: 21_000n, gasPrice: 5n, logs: [] })
	await f.internals.track(record)
	const after = f.internals.records.get(f.key)!
	assert.ok(SETTLED.includes(after.status), `tracked status is ${after.status}, expected sent or mined`)
	assert.doesNotMatch(text(f.journal), FORBIDDEN)
	assert.doesNotMatch(text(f.auditPath), FORBIDDEN)
})

test('a restart loads the non-CL row as a baseline state and nothing loads as signed or delivering', async (t) => {
	const f = fixture(t)
	await f.txm.send(nonClRequest(f.wallet))
	const restarted = f.restart()
	const loaded = (restarted as unknown as Internals).records
	const row = loaded.get(f.key)
	assert.ok(row, 'the restarted manager loads the journaled non-CL row')
	assert.ok(SETTLED.includes(row.status), `restarted status is ${row.status}, expected sent or mined`)
	assert.equal([...loaded.values()].some((r) => r.status === 'signed' || r.status === 'delivering'), false)
	assert.doesNotMatch(text(f.journal), FORBIDDEN)
})

// The Lab initial Gas run is the non-CL caller that reaches send through its own dependency. It has its own rejection of unknown
// statuses (pmLabInitialGas.ts, the `unknown transaction status` throw). The test checks that rejection; it asserts nothing new.
const LAB_PM = getAddress('0x' + '44'.repeat(20))
function labDeps(status: 'sent' | 'signed' | 'delivering', audits: Record<string, unknown>[]): LabInitialGasDeps {
	const snapshot: LabInitialGasSnapshot = {
		chainId: BigInt(PM_LAB_INITIAL_GAS_CHAIN_ID), blockNumber: 100n, blockHash: BLOCK_HASH, baseFeePerGas: 1n, minedNonce: 0n,
		pmAdmin: true, labAdmin: true, pmBalance: 10n ** 18n, labBalance: 0n, validatorContractCode: '0x6000', labRecipientCode: '0x',
	}
	return {
		// The caps sit exactly on the fixed ceilings, so every pre-send check in pmLabInitialGas.ts passes with the reviewed values.
		cfg: { enabled: true, dryRun: false, maxSpendWei: PM_LAB_INITIAL_GAS_TARGET_WEI.toString(), dailyCapWei: PM_LAB_INITIAL_GAS_MAX_TOTAL_WEI.toString(),
			maxFeePerGasWei: '30000000', maxPriorityFeePerGasWei: '1' },
		registryPm: LAB_PM,
		keyringPm: LAB_PM,
		unlocked: true,
		reader: { snapshot: async () => snapshot, pendingNonce: async () => 0 },
		txm: { get: () => undefined },
		send: async (req) => ({ status, hash: HASH, from: req.from, nonce: 0, chainId: req.chainId,
			idempotencyKey: req.idempotencyKey, raw: '0x' }),
		audit: (event) => { audits.push(event) },
	}
}

test('the Lab initial Gas run still sends a sent outcome, and rejects a signed or delivering one before any sent audit', async () => {
	const okAudits: Record<string, unknown>[] = []
	const ok = await runPmLabInitialGas(labDeps('sent', okAudits))
	assert.equal(ok.status, 'pending', 'positive control: a sent outcome is pending, as the baseline reports it')
	assert.equal(okAudits.filter((e) => e.event === 'pm.labInitialGas.sent').length, 1)

	for (const status of ['signed', 'delivering'] as const) {
		const audits: Record<string, unknown>[] = []
		await assert.rejects(runPmLabInitialGas(labDeps(status, audits)), (error: unknown) =>
			error instanceof SignerError && error.code === ErrorCode.UPSTREAM && /unknown transaction status/.test(error.message))
		assert.equal(audits.filter((e) => e.event === 'pm.labInitialGas.sent').length, 0, `${status}: no sent audit is written`)
	}
})
