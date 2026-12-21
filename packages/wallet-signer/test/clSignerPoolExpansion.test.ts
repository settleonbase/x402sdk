import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { AbiCoder, Interface, getAddress, keccak256, toQuantity, zeroPadValue } from 'ethers'
import { CL_POOL_CHAIN_ID, ClSignerPool, clStepId, normalizeClSignerPoolConfig, parseNewAdminArgs, type ClSignerPoolDeps, type PreviewStep } from '../src/clSignerPool'
import { CL_CLUSTER_GAS_TOPUP_WEI } from '../src/gasKeeper'
import { ErrorCode } from '../src/errors'
import type { SendRequest } from '../src/txManager'
import { WalletCluster } from '../src/walletCluster'
import type { RegistryFile } from '../src/registry'
import { runChallengePeer, type ChallengePeerMode } from './clChallengePeer'

// Expansion engine on the enrollment pool. Fixtures only; no chain, no network, no timers.
const VDR = new Interface([
	'function redeemAdmins(address) view returns (bool)',
	'function admins(address) view returns (bool)',
	'function addRedeemAdmin(address)',
	'event RedeemAdminAdded(address indexed account)',
	'event AdminAdded(address indexed account)',
])
const REDEEM_CLIENT = 'cl-pool-redeem-admin'
const ADMIN_CLIENT = 'pm-grant-admin'
const [PM, CONTRACT, FIRST, SECOND, STAGED, NEXT] = Array.from({ length: 6 }, (_, index) => getAddress(zeroPadValue(`0x${(index + 16).toString(16)}`, 20))) as [string, string, string, string, string, string]
const BLOCK = `0x${'6'.repeat(64)}`
const GRANT = `0x${'7'.repeat(64)}`
const ADMIN_GRANT = `0x${'8'.repeat(64)}`
const CLOCK = 1_000_000

type Options = {
	mode?: 'auto' | 'manual'
	queueAbove?: number
	sustainMs?: number
	cooldownMs?: number
	maxWallets?: number
	pmBalance?: bigint
	startBalance?: bigint
	/** FIRST is an existing member that lacks the admin role. */
	noAdminFirst?: boolean
	/** STAGED is already ACTIVE in the journal (pool index 2) with its activation time set to the clock. */
	preActivated?: boolean
	derive?: (account: number, index: number) => string
	/** The Gas read of the first ACTIVATE after the row is stored `funded` fails once. */
	activateBalanceFailure?: boolean
	/** The amount an open top-up row of the staged wallet would be reused for; absent when no row is reused. */
	openAmount?: string
	/** Existing grant transaction record used by cold-start history checks. */
	grantRecord?: ReturnType<ClSignerPoolDeps['getGrant']>
	enrollmentError?: Error
	registryEvidence?: () => RegistryFile
	clJournalEvidence?: () => ReadonlySet<string>
	enrollmentCheck?: () => Promise<void>
}

function receiptFor(hash: string, event: 'RedeemAdminAdded' | 'AdminAdded', target: string) {
	const log = VDR.encodeEventLog(VDR.getEvent(event)!, [target])
	return { hash, from: PM, to: CONTRACT, status: 1, blockNumber: 10, blockHash: BLOCK, logs: [{ address: CONTRACT, ...log }] }
}

/** Lets every resolved mock promise and the pool's event-driven passes run to rest. There are no timers in the pool to wait for. */
async function settle(): Promise<void> {
	for (let i = 0; i < 60; i++) await new Promise<void>((resolve) => setImmediate(resolve))
}

function fixture(t: TestContext, o: Options = {}) {
	const directory = mkdtempSync(join(tmpdir(), 'cl-pool-expansion-'))
	const path = join(directory, 'pool.jsonl')
	const active = o.preActivated ? [FIRST, SECOND, STAGED] : [FIRST, SECOND]
	const addresses = [FIRST, SECOND, STAGED, NEXT]
	const latest = new Set([PM, FIRST, SECOND])
	const finalized = new Set(latest)
	const adminLatest = new Set([SECOND, ...(o.noAdminFirst ? [] : [FIRST])])
	const adminFinal = new Set(adminLatest)
	const balances = new Map<string, bigint>([[FIRST, 100n], [SECOND, 100n], [PM, o.pmBalance ?? 10n ** 30n], [STAGED, o.startBalance ?? 0n]])
	const counts = { reserve: 0, activate: 0, grant: 0, admin: 0, fund: 0, onActive: 0 }
	const grants: SendRequest[] = []
	const adminGrants: string[] = []
	const funds: string[] = []
	const activated: string[] = []
	const alerts: string[] = []
	const audit: string[] = []
	let clock = CLOCK
	let sign = 0
	let grant: ReturnType<ClSignerPoolDeps['getGrant']> = o.grantRecord
	let adminGrant: ReturnType<ClSignerPoolDeps['getGrant']>
	let reverted = false
	let receiptIsFinal = false
	let adminReceiptIsFinal = false
	let balanceDown = false
	let armedFail = false
	let enrollmentError = o.enrollmentError
	/** Every RPC the pool makes through this fixture (bounded chain reads). */
	const reads = { rpc: 0 }
	const config = normalizeClSignerPoolConfig({
		client: 'vdr-payout', keyArray: 'cl_test', contract: CONTRACT,
		minWallets: 2, maxWallets: o.maxWallets ?? 3, growAtPending: 2,
		minGasBalanceWei: '10', maxGrantGasPriceWei: '30000000',
		expansion: { mode: o.mode ?? 'auto', queueAbove: o.queueAbove ?? 1, sustainMs: o.sustainMs ?? 0, cooldownMs: o.cooldownMs ?? 1 },
	})!
	if (o.preActivated) {
		// The journal is a transition log: a wallet's first row is `planned`, then each stage follows in order (the loader enforces this).
		const route = [CL_POOL_CHAIN_ID, 'vdr-payout', 'cl_test', CONTRACT.toLowerCase()].join(':')
		const planned = { account: 10, index: 2, child: 2, requestId: 'cl:10:2', address: STAGED, pm: PM, stage: 'planned' }
		const active = {
			...planned, stage: 'active', activatedAt: CLOCK,
			proof: { block: { number: '0xa', hash: BLOCK }, transactionHash: GRANT },
			adminProof: { block: { number: '0xa', hash: BLOCK }, transactionHash: ADMIN_GRANT },
		}
		appendFileSync(path, `${JSON.stringify({ route, row: planned })}\n${JSON.stringify({ route, row: active })}\n`)
	}
	const deps: ClSignerPoolDeps = {
		registry: () => ({ account: 10, addresses: [...active], children: active.map((_address, index) => index) }),
		registryEvidence: o.registryEvidence,
		clJournalEvidence: o.clJournalEvidence,
		derive: o.derive ?? ((_account, index) => addresses[index]!),
		reserve: async (account, index) => {
			counts.reserve++
			// Keep the reserved address aligned with derive; the PM-equal cases override derive.
			const derive = o.derive ?? ((_account: number, i: number) => addresses[i]!)
			return { child: index, address: derive(account, index), requestId: 'cl:' + account + ':' + index }
		},
		confirm: () => undefined,
		activate: async (wallet) => {
			counts.activate++
			assert.equal(wallet.index, active.length)
			active.push(wallet.address)
		},
		provider: () => ({
			send: async (method, params) => { reads.rpc++;
				if (Array.isArray(params)) {
					switch (method) {
						case 'eth_chainId': return toQuantity(CL_POOL_CHAIN_ID)
						case 'eth_getBlockByNumber': return { number: '0xa', hash: BLOCK }
						case 'eth_call': {
							const parsed = VDR.parseTransaction({ data: params[0].data })!
							const address = getAddress(parsed.args[0] as string)
							const atFinal = params[1] !== 'latest'
							if (atFinal) assert.deepEqual(params[1], { blockHash: BLOCK, requireCanonical: true })
							const set = parsed.name === 'redeemAdmins' ? (atFinal ? finalized : latest) : (atFinal ? adminFinal : adminLatest)
							return `0x${'0'.repeat(63)}${set.has(address) ? '1' : '0'}`
						}
						case 'eth_getBalance': if (balanceDown) throw new Error('balance read failed (test)'); return toQuantity(balances.get(params[0] as string) ?? 0n)
					}
				}
				throw new Error('unexpected fixture RPC')
			},
			estimateGas: async () => { reads.rpc++; return 45_000n },
			getTransactionReceipt: (async (hash: string) => { reads.rpc++;
				if (hash === GRANT && receiptIsFinal) return receiptFor(GRANT, 'RedeemAdminAdded', STAGED)
				if (hash === ADMIN_GRANT && adminReceiptIsFinal) return receiptFor(ADMIN_GRANT, 'AdminAdded', STAGED)
				return null
			}) as ReturnType<ClSignerPoolDeps['provider']>['getTransactionReceipt'],
		}),
		pm: () => PM,
		getGrant: (client) => {
			if (client === ADMIN_CLIENT) return adminGrant
			if (!reverted) return grant
			return { hash: GRANT, from: PM, to: CONTRACT, chainId: CL_POOL_CHAIN_ID, array: 'PM', method: 'clPool.addRedeemAdmin', data: VDR.encodeFunctionData('addRedeemAdmin', [STAGED]), value: '0', status: 'reverted' }
		},
		sendGrant: async (request) => {
			counts.grant++
			grants.push(request)
			grant = { hash: GRANT, from: PM, to: CONTRACT, chainId: request.chainId, array: request.array, method: request.method, data: request.data, value: request.value.toString() }
			latest.add(STAGED)
			throw new Error('test loses the grant ACK after its transaction was recorded')
		},
		grantAdmin: async (address) => {
			counts.admin++
			adminGrants.push(address)
			adminLatest.add(address)
			adminGrant = { hash: ADMIN_GRANT, from: PM, to: CONTRACT, chainId: CL_POOL_CHAIN_ID, array: 'PM', method: 'pm.grantAdmin', data: '0x', value: '0' }
			return { hash: ADMIN_GRANT, status: 'sent' }
		},
		fund: async (address) => {
			counts.fund++
			funds.push(address)
			balances.set(address, CL_CLUSTER_GAS_TOPUP_WEI)
		},
		fundOpenAmountWei: () => o.openAmount,
		onActive: (address) => {
			counts.onActive++
			activated.push(address)
		},
		signQueue: () => sign,
		// The check that runs right before the ACTIVATE step arms a one-time Gas read failure.
		checkEnrollment: async () => {
			if (o.enrollmentCheck) await o.enrollmentCheck()
			if (enrollmentError) throw enrollmentError
			if (armedFail) { armedFail = false; balanceDown = true }
		},
		canManage: () => true,
		audit: (event) => {
			audit.push(event.event)
			if (event.event === 'cl.pool.funded' && o.activateBalanceFailure) armedFail = true
		},
		alert: (level, key) => { alerts.push(`${level}:${key}`) },
		now: () => clock,
	}
	const create = () => {
		const pool = new ClSignerPool(config, path, deps)
		pool.start()
		t.after(() => pool.stop())
		return pool
	}
	t.after(() => rmSync(directory, { recursive: true, force: true }))
	return {
		create, path, config, counts, grants, adminGrants, funds, activated, alerts, audit, active, latest, finalized, adminLatest, adminFinal,
		balances,
		setSign(value: number) { sign = value },
		setClock(value: number) { clock = value },
		advance(ms: number) { clock += ms },
		setReverted(value: boolean) { reverted = value },
		confirm() { receiptIsFinal = true; finalized.add(STAGED) },
		confirmAdmin() { adminReceiptIsFinal = true; adminFinal.add(STAGED) },
		reads,
		setBalanceDown(value: boolean) { balanceDown = value },
		/** Moves a Gas balance between a preview and a step, to test the fund amount binding. */
		setBalance(address: string, value: bigint) { balances.set(address, value) },
		/** Sets or clears the open top-up row amount, to test the fund amount binding after a preview. */
		setOpenAmount(value: string | undefined) { o.openAmount = value },
		failEnrollment(error: Error) { enrollmentError = error },
	}
}

type Fixture = ReturnType<typeof fixture>

/** What unlock does for each ACTIVE member: one redeem-role read, then the admission Gas read. */
async function seed(pool: ClSignerPool, addresses: string[] = [FIRST, SECOND]): Promise<void> {
	for (const address of addresses) {
		await pool.isRedeemAdmin(address)
		pool.noteBalance(address, 100n)
	}
}

/** Runs a growth wallet through reserve, grant (ACK lost), restart, authorization and entry, leaving it after the array entry and admin grant. */
async function enrollToAdmin(t: TestContext, f: Fixture): Promise<ClSignerPool> {
	const first = f.create()
	await seed(first)
	f.setSign(3)
	first.noteQueue()
	await settle()
	f.setSign(0)
	first.stop()
	const resumed = f.create()
	await seed(resumed)
	f.confirm()
	resumed.noteQueue()
	await settle()
	void t
	return resumed
}

// Sustain rule, with the pass pacing: a pass starts only 5 s after the last one, so the sustain checks sit on 5 s steps.
test('CL pool growth needs Q_sign strictly above queueAbove for sustainMs', async (t) => {
	const f = fixture(t, { queueAbove: 2000, sustainMs: 1000 })
	const pool = f.create()
	await seed(pool)
	f.setSign(2000)
	pool.noteQueue()
	await settle()
	f.advance(5000)
	pool.noteQueue()
	await settle()
	assert.equal(f.counts.reserve, 0, 'exactly queueAbove never triggers growth')
	f.setSign(2001)
	pool.noteQueue()
	await settle()
	f.advance(4999)
	pool.noteQueue()
	await settle()
	assert.equal(f.counts.reserve, 0, 'a coalesced event inside the 5 s window starts no pass')
	f.advance(1)
	// The first queue event after the window runs the pass that the coalesced event left. A read entry point never runs it.
	pool.noteQueue()
	await settle()
	assert.equal(f.counts.reserve, 1, 'pressure sustained above queueAbove starts exactly one wallet, from the first event after the window')
	pool.stop()
})

test('CL pool a dip below queueAbove restarts the sustain clock', async (t) => {
	const f = fixture(t, { queueAbove: 2000, sustainMs: 1000 })
	const pool = f.create()
	await seed(pool)
	f.setSign(2001)
	pool.noteQueue()
	await settle()
	f.advance(1000)
	f.setSign(1500)
	pool.noteQueue()
	await settle()
	f.advance(4000)
	f.setSign(2001)
	pool.noteQueue()
	await settle()
	assert.equal(f.counts.reserve, 0, 'the clock restarted at the dip: 0 ms of sustained pressure at this pass, not the 5000 ms since the first crossing')
	f.advance(1000)
	pool.noteQueue()
	await settle()
	assert.equal(f.counts.reserve, 0, 'inside the 5 s window after the pass above: coalesced')
	f.advance(4000)
	pool.noteQueue()
	await settle()
	assert.equal(f.counts.reserve, 1, 'pressure sustained since the dip starts exactly one wallet')
	pool.stop()
})

test('CL pool in manual mode reports wouldExpand, signs nothing on pressure, and runs exactly the approved step', async (t) => {
	const f = fixture(t, { mode: 'manual', queueAbove: 1 })
	const pool = f.create()
	await seed(pool)
	f.setSign(5)
	pool.noteQueue()
	await settle()
	assert.equal(pool.expansionStatus().state, 'wouldExpand')
	assert.equal(f.counts.reserve, 0, 'pressure alone starts nothing in manual mode')
	const preview = await pool.preview()
	assert.equal(preview.state, 'step')
	if (preview.state !== 'step') return
	assert.equal(preview.kind, 'reserve')
	assert.equal(f.counts.reserve, 0, 'preview reserves nothing')
	await pool.step(preview.stepId)
	assert.equal(f.counts.reserve, 1)
	assert.equal(f.counts.grant, 0, 'one step per approval: the grant is not sent yet')
	const next = await pool.preview()
	assert.equal(next.state, 'step')
	if (next.state !== 'step') return
	assert.equal(next.kind, 'addRedeemAdmin')
	assert.notEqual(next.stepId, preview.stepId)
	pool.stop()
})

test('CL pool refuses a stale, wrong or malformed step id before any signature', async (t) => {
	const f = fixture(t, { mode: 'manual', queueAbove: 1 })
	const pool = f.create()
	await seed(pool)
	f.setSign(5)
	pool.noteQueue()
	await settle()
	const first = await pool.preview()
	assert.equal(first.state, 'step')
	if (first.state !== 'step') return
	await assert.rejects(pool.step('0'.repeat(64)), { code: ErrorCode.POLICY_DENIED })
	await assert.rejects(pool.step('a'.repeat(63)), { code: ErrorCode.INVALID_PARAMS })
	// The `0x` form is accepted as well as the bare form; a malformed `0x` id is refused as INVALID_PARAMS, a well-formed wrong one as POLICY_DENIED.
	await assert.rejects(pool.step('0x' + '0'.repeat(64)), { code: ErrorCode.POLICY_DENIED })
	await assert.rejects(pool.step('0x' + 'a'.repeat(63)), { code: ErrorCode.INVALID_PARAMS })
	assert.equal(f.counts.reserve, 0, 'nothing ran for the refused ids')
	await pool.step(first.stepId)
	assert.equal(f.counts.reserve, 1)
	// The id of the previous step is now stale: the next step is a different signing step, and nothing is signed for the old id.
	await assert.rejects(pool.step(first.stepId), { code: ErrorCode.POLICY_DENIED })
	assert.equal(f.counts.grant, 0)
	assert.equal(f.counts.admin, 0)
	assert.equal(f.counts.fund, 0)
	pool.stop()
})

test('CL pool caps growth at maxWallets', async (t) => {
	// The cooldown is off here, so the cap is the only refusal (a cooldown would hide a missing cap check).
	const f = fixture(t, { preActivated: true, maxWallets: 3, queueAbove: 1, cooldownMs: 0 })
	const pool = f.create()
	await seed(pool, [FIRST, SECOND, STAGED])
	f.setSign(5)
	pool.noteQueue()
	await settle()
	assert.equal(pool.expansionStatus().atMaxWallets, true)
	assert.equal(pool.expansionStatus().state, 'capped')
	assert.equal(f.counts.reserve, 0, 'no reservation at the cap')
	assert.equal(f.active.length, 3)
	pool.stop()
})

test('replenish blocks an existing pool at minWallets when redeemAdmin is missing instead of growing again', async (t) => {
	const f = fixture(t, { maxWallets: 3, cooldownMs: 0 })
	f.latest.delete(FIRST)
	f.finalized.delete(FIRST)
	const pool = f.create()
	await seed(pool)
	await Promise.all([pool.readAdmin(FIRST), pool.readAdmin(SECOND)])
	const result = await pool.advanceReplenish()
	assert.deepEqual(result, { kind: 'blocked', reason: 'redeem-admin-missing' })
	assert.equal(f.counts.reserve, 0, 'a configured maxWallets above minWallets cannot permit a third child here')
	pool.stop()
})

test('replenish waits on a pending addAdmin transaction instead of reserving a new child', async (t) => {
	const f = fixture(t, { mode: 'manual', noAdminFirst: true, maxWallets: 3, cooldownMs: 0 })
	const pool = f.create()
	await seed(pool)
	await Promise.all([pool.readAdmin(FIRST), pool.readAdmin(SECOND)])
	const step = await pool.preview()
	assert.equal(step.state, 'step')
	if (step.state !== 'step') return
	assert.equal(step.kind, 'addAdmin')
	await pool.step(step.stepId)
	f.adminLatest.delete(FIRST) // The signed addAdmin remains unmined, so its chain role is still false.
	await pool.readAdmin(FIRST)
	const result = await pool.advanceReplenish()
	assert.deepEqual(result, { kind: 'wait', reason: 'admin-grant-pending' })
	assert.equal(f.counts.reserve, 0, 'a pending role grant blocks child growth')
	pool.stop()
})

test('CL pool holds the cooldown after an activation and starts the next wallet only when it ends', async (t) => {
	const f = fixture(t, { preActivated: true, maxWallets: 4, cooldownMs: 1000, queueAbove: 1 })
	const pool = f.create()
	assert.equal((pool.status() as { journalAvailable: boolean }).journalAvailable, true, 'the pre-activated journal loads')
	await seed(pool, [FIRST, SECOND, STAGED])
	f.setSign(5)
	f.advance(500)
	pool.noteQueue()
	await settle()
	assert.equal(f.counts.reserve, 0, 'no reservation inside the cooldown')
	assert.equal(pool.expansionStatus().nextEligibleAt, CLOCK + 1000)
	// The first pass ran at +500; the next pass needs 5 s after it, which also clears the 1 s cooldown.
	f.advance(5000)
	pool.noteQueue()
	await settle()
	assert.equal(f.counts.reserve, 1, 'the cooldown ended and growth starts')
	pool.stop()
})

test('CL pool keeps one wallet in flight: pressure during an in-flight enrollment starts no second wallet', async (t) => {
	const f = fixture(t, { queueAbove: 1 })
	const pool = await enrollToAdmin(t, f)
	f.setSign(5)
	pool.noteQueue()
	await settle()
	assert.equal(f.counts.reserve, 1)
	assert.equal(pool.expansionStatus().state, 'in-progress')
	pool.noteQueue()
	await settle()
	assert.equal(f.counts.reserve, 1, 'a second wallet waits for the first to finish')
	pool.stop()
})

test('CL pool does not admit a wallet to the cluster before its array entry and readback, and enrolls before addAdmin', async (t) => {
	const f = fixture(t, { queueAbove: 1 })
	const pool = await enrollToAdmin(t, f)
	f.setSign(0)
	// The array entry came first (the keyring needs the derived key for addAdmin), and addAdmin was sent. The wallet is not yet ACTIVE.
	assert.deepEqual(f.active, [FIRST, SECOND, STAGED])
	assert.deepEqual(f.adminGrants, [STAGED])
	assert.equal(pool.activeAddresses().includes(STAGED), false, 'an enrolled wallet is not an ACTIVE member')
	assert.deepEqual(f.activated, [], 'no cluster admission before the active stage')
	f.confirmAdmin()
	// enrollToAdmin's pass is the last one; this event is 5 s after it.
	f.advance(5000)
	pool.noteQueue()
	await settle()
	assert.deepEqual(f.activated, [STAGED])
	assert.equal(pool.activeAddresses().includes(STAGED), true)
	pool.stop()
})

test('CL pool tops up a wallet only below the 0.01 CNET threshold, and a wallet holding 0.05 CNET is funded without a top-up', async (t) => {
	const f = fixture(t, { queueAbove: 1, startBalance: 5n * 10n ** 16n })
	const pool = await enrollToAdmin(t, f)
	f.confirmAdmin()
	f.advance(5000) // 5 s after the last pass
	pool.noteQueue()
	await settle()
	assert.equal(f.counts.fund, 0, 'a balance at or above the 0.01 CNET threshold is not topped up')
	assert.deepEqual(f.activated, [STAGED])
	pool.stop()
})

test('CL pool tops up a wallet below the threshold once, then admits it after readback', async (t) => {
	const f = fixture(t, { queueAbove: 1, startBalance: 0n })
	const pool = await enrollToAdmin(t, f)
	f.confirmAdmin()
	f.advance(5000) // 5 s after the last pass
	pool.noteQueue()
	await settle()
	assert.equal(f.counts.fund, 1)
	assert.deepEqual(f.funds, [STAGED])
	assert.deepEqual(f.activated, [STAGED])
	pool.stop()
})

test('CL pool refuses a derived address equal to the PM before any reservation or grant', async (t) => {
	const f = fixture(t, { queueAbove: 1, derive: (_account, index) => (index === 2 ? PM : [FIRST, SECOND, STAGED, NEXT][index]!) })
	const pool = f.create()
	await seed(pool)
	f.setSign(5)
	pool.noteQueue()
	await settle()
	// The reserve is recorded first, then the PM address is refused; no grant or admin step follows.
	assert.equal(f.counts.reserve, 1)
	assert.equal(f.counts.grant, 0)
	assert.equal(f.counts.admin, 0)
	assert.equal(f.audit.includes('cl.pool.paused'), true)
	pool.stop()
})

test('CL pool refuses to start growth when the PM lacks the funds for the whole wallet', async (t) => {
	const f = fixture(t, { mode: 'manual', queueAbove: 1, pmBalance: 1n })
	const pool = f.create()
	await seed(pool)
	f.setSign(5)
	pool.noteQueue()
	await settle()
	assert.deepEqual(await pool.preview(), { state: 'wait', mode: 'manual', kind: 'none', reason: 'pm-short' })
	assert.equal(f.counts.reserve, 0)
	pool.stop()
})

test('CL pool halts on a reverted grant with a critical alert and sends nothing more', async (t) => {
	const f = fixture(t, { queueAbove: 1 })
	f.setReverted(true)
	const pool = f.create()
	await seed(pool)
	f.setSign(5)
	pool.noteQueue()
	await settle()
	assert.equal(f.counts.grant, 0, 'a reverted record blocks the next step; nothing is re-sent')
	assert.equal(f.alerts.some((alert) => alert === 'critical:cl-expand-blocked:redeem-grant-reverted'), true)
	assert.equal(pool.expansionStatus().state, 'blocked')
	pool.stop()
})

test('CL pool resumes each crash point without a second reservation, array entry, admin grant or top-up', async (t) => {
	const f = fixture(t, { queueAbove: 1, startBalance: 0n })
	// Crash after the reservation and the redeem send: the restart must not reserve again.
	const a = f.create()
	await seed(a)
	f.setSign(3)
	a.noteQueue()
	await settle()
	a.stop()
	assert.deepEqual([f.counts.reserve, f.counts.grant], [1, 1])
	// Crash after the array entry and addAdmin: the restart must not enter the array or send addAdmin again.
	const b = f.create()
	await seed(b)
	f.confirm()
	b.noteQueue()
	await settle()
	b.stop()
	assert.deepEqual([f.counts.reserve, f.counts.activate, f.counts.admin], [1, 1, 1])
	// Crash after the top-up: the restart must not top up again.
	const c = f.create()
	await seed(c)
	f.confirmAdmin()
	c.noteQueue()
	await settle()
	c.stop()
	assert.deepEqual([f.counts.reserve, f.counts.grant, f.counts.activate, f.counts.admin, f.counts.fund, f.counts.onActive], [1, 1, 1, 1, 1, 1])
	// Restart after activation: nothing repeats.
	const d = f.create()
	await seed(d, [FIRST, SECOND, STAGED])
	d.noteQueue()
	await settle()
	assert.deepEqual([f.counts.reserve, f.counts.grant, f.counts.activate, f.counts.admin, f.counts.fund, f.counts.onActive], [1, 1, 1, 1, 1, 1])
	d.stop()
})

test('CL pool ensureRoles adds only addAdmin to an existing member, one approved step at a time', async (t) => {
	const f = fixture(t, { mode: 'manual', noAdminFirst: true })
	const pool = f.create()
	await seed(pool)
	const preview = await pool.preview()
	assert.equal(preview.state, 'step')
	if (preview.state !== 'step') return
	assert.equal(preview.kind, 'addAdmin')
	assert.equal(preview.address, FIRST)
	await pool.step(preview.stepId)
	assert.deepEqual(f.adminGrants, [FIRST])
	assert.equal(f.counts.reserve, 0)
	const after = await pool.preview()
	assert.equal(after.state === 'step' && after.kind === 'addAdmin' && after.address === FIRST, false)
	pool.stop()
})

test('manual pm.newAdmin step refuses a failed live enrollment challenge before signing', async (t) => {
	const f = fixture(t, { mode: 'manual', noAdminFirst: true })
	const pool = f.create()
	await seed(pool)
	const preview = await pool.preview()
	assert.equal(preview.state, 'step')
	if (preview.state !== 'step') return
	assert.equal(preview.kind, 'addAdmin')
	f.failEnrollment(new Error('challenge.sock live response failed'))
	await assert.rejects(pool.step(preview.stepId), /challenge\.sock live response failed/)
	assert.deepEqual(f.adminGrants, [])
	assert.equal(f.counts.admin, 0)
	pool.stop()
})

test('pm.newAdmin step refuses silent, wrong, or refused live challenge sockets and accepts a matching reply', async (t) => {
	for (const mode of ['silent', 'wrong', 'refused'] as const satisfies readonly ChallengePeerMode[]) {
		const f = fixture(t, { mode: 'manual', noAdminFirst: true, enrollmentCheck: () => runChallengePeer(mode) })
		const pool = f.create()
		await seed(pool)
		const preview = await pool.preview()
		assert.equal(preview.state, 'step')
		if (preview.state !== 'step') continue
		await assert.rejects(pool.step(preview.stepId))
		assert.deepEqual(f.adminGrants, [], `${mode}: failed challenge did not sign admin grant`)
		pool.stop()
	}
	const f = fixture(t, { mode: 'manual', noAdminFirst: true, enrollmentCheck: () => runChallengePeer('good') })
	const pool = f.create()
	await seed(pool)
	const preview = await pool.preview()
	assert.equal(preview.state, 'step')
	if (preview.state === 'step') await pool.step(preview.stepId)
	assert.deepEqual(f.adminGrants, [FIRST], 'matching challenge permits exactly the approved step')
	pool.stop()
})

test('cold-start enrollment history matches registry allocation and CL transaction journal, with matching and rollback controls', async (t) => {
	const route = [CL_POOL_CHAIN_ID, 'vdr-payout', 'cl_test', CONTRACT.toLowerCase()].join(':')
	const stagedRequest = (state: 'reserved' | 'active' = 'reserved') => ({ requestId: 'cl:10:2', operation: 'cl' as const, name: 'cl_test', account: 10, position: 2,
		members: [{ child: 2, address: STAGED }], state })
	const evidence = (addresses: string[], state: 'reserved' | 'active' = 'reserved') => ({ version: 2, arrays: [{ name: 'cl_test', status: 'active', addresses }],
		allocation: { generation: 4, highWater: 2, requests: [stagedRequest(state)] } }) as unknown as RegistryFile
	const f = fixture(t, { registryEvidence: () => evidence([FIRST, SECOND]), clJournalEvidence: () => new Set([FIRST]) })
	const row = { account: 10, index: 2, child: 2, requestId: 'cl:10:2', address: STAGED, pm: PM, stage: 'planned' }
	const grantRecord = { hash: GRANT, from: PM, to: CONTRACT, data: VDR.encodeFunctionData('addRedeemAdmin', [STAGED]), value: '0', chainId: CL_POOL_CHAIN_ID, array: 'PM', method: 'clPool.addRedeemAdmin' }
	const journalThroughAuthorized = () => [
		{ route, row },
		{ route, row: { ...row, stage: 'armed' } },
		{ route, row: { ...row, stage: 'authorized', proof: { block: { number: '0xa', hash: BLOCK }, transactionHash: GRANT } } },
	].map((entry) => JSON.stringify(entry) + '\n').join('')
	appendFileSync(f.path, JSON.stringify({ route, row }) + '\n')
	const pool = f.create()
	assert.doesNotThrow(() => pool.verifyRegistryHistory(), 'matching registry, pool journal and tx journal remain usable')
	pool.stop()

	const rolledBack = fixture(t, { registryEvidence: () => evidence([FIRST, SECOND]), clJournalEvidence: () => new Set([FIRST, STAGED]) })
	appendFileSync(rolledBack.path, JSON.stringify({ route, row }) + '\n')
	const cold = rolledBack.create()
	assert.throws(() => cold.verifyRegistryHistory(), /registry-rollback-detected/)
	assert.ok(rolledBack.audit.includes('registry-rollback-detected'))
	cold.stop()

	const txRollback = fixture(t, { registryEvidence: () => evidence([FIRST, SECOND, STAGED]), clJournalEvidence: () => new Set([FIRST, NEXT]) })
	appendFileSync(txRollback.path, JSON.stringify({ route, row }) + '\n')
	const txCold = txRollback.create()
	assert.throws(() => txCold.verifyRegistryHistory(), /registry-rollback-detected/)
	txCold.stop()

	for (const stage of ['armed', 'authorized'] as const) {
		const pending = fixture(t, { registryEvidence: () => evidence([FIRST, SECOND]), clJournalEvidence: () => new Set([FIRST]), grantRecord })
		if (stage === 'armed') appendFileSync(pending.path, JSON.stringify({ route, row }) + '\n' + JSON.stringify({ route, row: { ...row, stage: 'armed' } }) + '\n')
		else appendFileSync(pending.path, journalThroughAuthorized())
		const beforeEnroll = pending.create()
		assert.doesNotThrow(() => beforeEnroll.verifyRegistryHistory(), `${stage} may remain reserved before its array slot is enrolled`)
		beforeEnroll.stop()
	}

	const enrolledSeam = fixture(t, { registryEvidence: () => evidence([FIRST, SECOND, STAGED], 'active'), clJournalEvidence: () => new Set([FIRST, STAGED]), grantRecord })
	appendFileSync(enrolledSeam.path, journalThroughAuthorized())
	const seam = enrolledSeam.create()
	assert.doesNotThrow(() => seam.verifyRegistryHistory(), 'enroll activates allocation before the pool journal advances beyond authorized')
	seam.stop()

	const missingEnrolledSlot = fixture(t, { registryEvidence: () => evidence([FIRST, SECOND], 'active'), clJournalEvidence: () => new Set([FIRST]), grantRecord })
	appendFileSync(missingEnrolledSlot.path, journalThroughAuthorized())
	const missing = missingEnrolledSlot.create()
	assert.throws(() => missing.verifyRegistryHistory(), /registry-rollback-detected/, 'an active allocation with its array slot missing is rollback')
	missing.stop()

	const rolledBackAllocation = fixture(t, { registryEvidence: () => evidence([FIRST, SECOND, STAGED], 'reserved'), clJournalEvidence: () => new Set([FIRST, STAGED]), grantRecord })
	appendFileSync(rolledBackAllocation.path, journalThroughAuthorized())
	const revertedAllocation = rolledBackAllocation.create()
	assert.throws(() => revertedAllocation.verifyRegistryHistory(), /registry-rollback-detected/, 'an allocation reverted to reserved after array enrollment is rollback')
	revertedAllocation.stop()

	const missingGrant = fixture(t, { registryEvidence: () => evidence([FIRST, SECOND, STAGED], 'active'), clJournalEvidence: () => new Set([FIRST, STAGED]) })
	appendFileSync(missingGrant.path, journalThroughAuthorized())
	const missingGrantRecord = missingGrant.create()
	assert.throws(() => missingGrantRecord.verifyRegistryHistory(), /registry-rollback-detected/, 'an authorized proof without its matching durable grant record is rollback')
	missingGrantRecord.stop()
})

// Earlier assertions: the id was sha256 of JSON with `kind` and `amountWei` inside, `assert.match(id, /^[0-9a-f]{64}$/)` and
// `assert.notEqual(clStepId({ ...base, kind: 'redeem' }), id)`. The step id is keccak256(abi.encode(stage, address, key, calldata)): kind is not in it, so
// the kind change now leaves the id equal, and the id carries the `0x` prefix.
test('the step id is keccak256(abi.encode(stage, address, key, calldata)) per the step id rule: kind and amount are not in it', () => {
	const base = { stage: 'authorized' as const, address: FIRST, key: 'pm-grant:224422:x', calldata: '0x01' }
	const id = clStepId(base)
	assert.match(id, /^0x[0-9a-f]{64}$/)
	assert.equal(id, keccak256(AbiCoder.defaultAbiCoder().encode(['string', 'address', 'string', 'bytes'], [base.stage, FIRST, base.key, '0x01'])), 'the step id reference encoding')
	assert.notEqual(clStepId({ ...base, calldata: '0x02' }), id)
	assert.notEqual(clStepId({ ...base, stage: 'armed' }), id)
	assert.notEqual(clStepId({ ...base, key: 'pm-grant:224422:y' }), id)
	assert.equal(clStepId({ ...base, address: FIRST.toLowerCase() }), id, 'the address is compared in lowercase')
	assert.equal(clStepId({ ...base, calldata: null }), clStepId({ ...base, calldata: '0x' }), 'a local step hashes its calldata as 0x')
	const withKind = { ...base, kind: 'redeem', amountWei: '5' }
	assert.equal(clStepId(withKind), id, 'kind and amountWei are not part of the id')
})

// Before the amount binding, a fund step was refused outright (`fund-amount-unbound`), because the step id does not carry the amount.
// Now preview records the amount for the id, and the step signs only when the amount it computes again matches that record, wei for wei.

/** Writes STAGED's journal to admin-authorized, so the next step is the local enroll and then the Gas top-up of STAGED. */
function writeFundJournal(f: Fixture): void {
	const route = [CL_POOL_CHAIN_ID, 'vdr-payout', 'cl_test', CONTRACT.toLowerCase()].join(':')
	const row = { account: 10, index: 2, child: 2, requestId: 'cl:10:2', address: STAGED, pm: PM }
	const proof = { block: { number: '0xa', hash: BLOCK }, transactionHash: GRANT }
	const adminProof = { ...proof, transactionHash: ADMIN_GRANT }
	appendFileSync(f.path, [
		{ ...row, stage: 'planned' }, { ...row, stage: 'authorized', proof }, { ...row, stage: 'admin-authorized', proof, adminProof },
	].map((line) => JSON.stringify({ route, row: line })).join('\n') + '\n')
}

/** The pool at the fund head: the local enroll has run. */
async function fundHead(f: Fixture): Promise<ClSignerPool> {
	writeFundJournal(f)
	const pool = f.create()
	await seed(pool)
	const enroll = await pool.preview()
	if (enroll.state !== 'step' || enroll.kind !== 'enroll') throw new Error('expected the local enroll step first')
	await pool.step(enroll.stepId)
	return pool
}

async function previewFund(pool: ClSignerPool): Promise<PreviewStep> {
	const fund = await pool.preview()
	if (fund.state !== 'step') throw new Error('expected a step')
	assert.equal(fund.kind, 'fund')
	assert.equal(fund.to, STAGED)
	assert.equal(fund.calldata, null)
	return fund
}

const fundRefusedFor = (reason: string) => (error: unknown) => (error as { data?: { reason?: unknown } }).data?.reason === reason

test('a preview shows the amount of an open top-up row when that row is reused, and the fixed 0.5 CNET top-up otherwise', async (t) => {
	const reused = fixture(t, { mode: 'manual', queueAbove: 1, startBalance: 0n, openAmount: '777' })
	const reusedPool = await fundHead(reused)
	assert.equal((await previewFund(reusedPool)).amountWei, '777', 'the open row amount is the amount the keeper would send')
	reusedPool.stop()
	const fresh = fixture(t, { mode: 'manual', queueAbove: 1, startBalance: 5n })
	const freshPool = await fundHead(fresh)
	assert.equal((await previewFund(freshPool)).amountWei, CL_CLUSTER_GAS_TOPUP_WEI.toString(), 'no open row: the fixed top-up, whatever the balance')
	freshPool.stop()
})

test('a fund step signs once when the balance still gives the previewed amount', async (t) => {
	const f = fixture(t, { mode: 'manual', queueAbove: 1, startBalance: 0n })
	const pool = await fundHead(f)
	const fund = await previewFund(pool)
	assert.equal(fund.amountWei, CL_CLUSTER_GAS_TOPUP_WEI.toString(), 'the fixed top-up, balance 0')
	await pool.step(fund.stepId)
	assert.deepEqual(f.funds, [STAGED])
	assert.equal(f.counts.fund, 1)
	pool.stop()
})

test('a fund step whose open top-up row changed after preview is refused and signs nothing; preview again, then it matches', async (t) => {
	const f = fixture(t, { mode: 'manual', queueAbove: 1, startBalance: 0n })
	const pool = await fundHead(f)
	const stale = await previewFund(pool)
	assert.equal(stale.amountWei, CL_CLUSTER_GAS_TOPUP_WEI.toString())
	// An open top-up row appears after the preview: the amount the keeper would send is now that row's 777, not the fixed top-up.
	f.setOpenAmount('777')
	await assert.rejects(pool.step(stale.stepId), fundRefusedFor('fund-amount-changed'))
	assert.equal(f.counts.fund, 0, 'nothing was funded or signed for the stale amount')
	const fresh = await previewFund(pool)
	assert.equal(fresh.amountWei, '777')
	await pool.step(fresh.stepId)
	assert.equal(f.counts.fund, 1)
	pool.stop()
})

test('a fund step is refused after a restart: the amount record is memory only, so it must be previewed again', async (t) => {
	const f = fixture(t, { mode: 'manual', queueAbove: 1, startBalance: 0n })
	const before = await fundHead(f)
	const fund = await previewFund(before)
	before.stop()
	const after = f.create()
	await seed(after)
	await assert.rejects(after.step(fund.stepId), fundRefusedFor('fund-not-previewed'))
	assert.equal(f.counts.fund, 0, 'nothing was signed after the restart')
	after.stop()
})

test('a replayed fund step id signs nothing the second time', async (t) => {
	const f = fixture(t, { mode: 'manual', queueAbove: 1, startBalance: 0n })
	const pool = await fundHead(f)
	const fund = await previewFund(pool)
	await pool.step(fund.stepId)
	assert.equal(f.counts.fund, 1)
	await assert.rejects(pool.step(fund.stepId), { code: ErrorCode.POLICY_DENIED })
	assert.equal(f.counts.fund, 1, 'the replay signed nothing')
	pool.stop()
})

test('a local head runs in the step call and no signing step runs: kind none, never a local step reported as executed', async (t) => {
	const f = fixture(t, { mode: 'manual', queueAbove: 1, startBalance: 0n })
	writeFundJournal(f)
	const pool = f.create()
	await seed(pool)
	const enroll = await pool.preview()
	if (enroll.state !== 'step') throw new Error('expected the enroll step')
	assert.equal(enroll.kind, 'enroll')
	// A wrong id runs no local step either: the head is checked before anything executes.
	await assert.rejects(pool.step('0x' + '0'.repeat(64)), { code: ErrorCode.POLICY_DENIED })
	assert.equal(f.counts.activate, 0)
	const result = await pool.step(enroll.stepId)
	assert.deepEqual(result.localSteps.map((step) => step.kind), ['enroll'])
	assert.deepEqual(result.localSteps.map((step) => [step.address, step.stepId]), [[enroll.address, enroll.stepId]], 'each local step names its wallet and its step id')
	if (result.executed.state === 'step') throw new Error('a local step must not be reported as an executed step')
	assert.equal(result.executed.kind, 'none')
	assert.equal(result.executed.reason, 'signing-step-next', 'the Gas top-up needs its own approval')
	assert.equal(f.counts.activate, 1, 'the approved local step ran')
	assert.deepEqual([f.counts.fund, f.counts.grant, f.counts.admin], [0, 0, 0], 'no signing step ran')
	const next = await previewFund(pool)
	assert.equal(next.kind, 'fund')
	pool.stop()
})

test('pool config refuses an unknown key by name, at the top level and in expansion, and still accepts the current keys', () => {
	const base = { client: 'vdr-payout', keyArray: 'cl_test', contract: CONTRACT, minWallets: 2, growAtPending: 2, minGasBalanceWei: '10', maxGrantGasPriceWei: '30000000' }
	assert.throws(() => normalizeClSignerPoolConfig({ ...base, growAfterMs: 50 }), /clSignerPool\.growAfterMs is not a known key/)
	assert.throws(() => normalizeClSignerPoolConfig({ ...base, cooldownMs: 100 }), /clSignerPool\.cooldownMs is not a known key/)
	assert.throws(() => normalizeClSignerPoolConfig({ ...base, expansion: { mode: 'manual', cooldownMsOld: 1 } }), /clSignerPool\.expansion\.cooldownMsOld is not a known key/)
	const accepted = normalizeClSignerPoolConfig({ ...base, clusterTopUp: true, expansion: { mode: 'auto', cooldownMs: 5 } })!
	assert.equal(accepted.clusterTopUp, true)
	assert.equal(accepted.expansion.cooldownMs, 5)
})

test('a failed Gas read at activation stores nothing: the row stays funded, admits no wallet, and the next pass retries', async (t) => {
	const f = fixture(t, { queueAbove: 1, startBalance: 0n, activateBalanceFailure: true })
	const a = f.create()
	await seed(a)
	f.setSign(3)
	a.noteQueue()
	await settle()
	a.stop()
	const b = f.create()
	await seed(b)
	f.confirm()
	b.noteQueue()
	await settle()
	b.stop()
	const c = f.create()
	await seed(c)
	f.confirmAdmin()
	c.noteQueue()
	await settle()
	assert.equal(f.audit.includes('cl.pool.paused'), true, 'the failed read pauses the pass')
	assert.equal(f.counts.onActive, 0, 'a failed read admits no wallet')
	assert.equal(c.stages().find((row) => row.address === STAGED)?.stage, 'funded', 'nothing is stored active')
	c.stop()
	// The read works again: the next pass activates the row and admits it exactly once.
	f.setBalanceDown(false)
	const d = f.create()
	await seed(d)
	f.advance(5000)
	d.noteQueue()
	await settle()
	assert.deepEqual(f.activated, [STAGED])
	assert.equal(d.stages().find((row) => row.address === STAGED)?.stage, 'active')
	assert.equal(f.counts.onActive, 1)
	d.stop()
})

test('event passes are coalesced: a burst costs one pass per 5 s window, so chain reads are bounded', async (t) => {
	const f = fixture(t, { queueAbove: 1 })
	const pool = f.create()
	await seed(pool)
	f.setSign(3)
	pool.noteQueue()
	await settle()
	const afterFirst = f.reads.rpc
	assert.ok(afterFirst > 0, 'the first event runs a pass')
	for (let i = 0; i < 30; i++) pool.noteQueue()
	await settle()
	assert.equal(f.reads.rpc, afterFirst, 'events inside the window read nothing')
	f.advance(5000)
	pool.noteQueue()
	await settle()
	const afterWindow = f.reads.rpc
	assert.ok(afterWindow > afterFirst, 'the first event after the window runs one pass')
	for (let i = 0; i < 30; i++) pool.noteQueue()
	await settle()
	assert.equal(f.reads.rpc, afterWindow, 'a burst inside the window reads nothing; the pass it leaves is deferred')
	f.advance(5000)
	pool.noteQueue()
	await settle()
	const afterDeferred = f.reads.rpc
	assert.ok(afterDeferred > afterWindow, 'the first event after the window runs the deferred pass')
	for (let i = 0; i < 30; i++) pool.noteQueue()
	await settle()
	assert.equal(f.reads.rpc, afterDeferred, 'the next burst is coalesced again: the deferred pass ran once')
	pool.stop()
})

test('a read entry point starts no pass; the first queue event after the window runs the owed pass once', async (t) => {
	const f = fixture(t, { queueAbove: 2000, sustainMs: 1000 })
	const pool = f.create()
	await seed(pool)
	f.setSign(2001)
	pool.noteQueue()
	await settle()
	f.advance(2000)
	pool.noteQueue()
	await settle()
	assert.equal(f.counts.reserve, 0, 'an event inside the window starts nothing')
	f.advance(5000)
	const beforeReads = f.reads.rpc
	pool.readiness()
	pool.expansionStatus()
	await settle()
	assert.equal(f.reads.rpc, beforeReads, 'readiness and expansion status read no chain state')
	assert.equal(f.counts.reserve, 0, 'a read entry point does not run the pass that the coalesced event left')
	pool.noteQueue()
	await settle()
	assert.equal(f.counts.reserve, 1, 'the first queue event after the window runs the owed pass, which starts one wallet')
	const afterOwed = f.reads.rpc
	assert.ok(afterOwed > beforeReads, 'the owed pass reads the chain')
	f.advance(100)
	pool.noteQueue()
	await settle()
	assert.equal(f.reads.rpc, afterOwed, 'once the owed pass has run, an event inside the new window reads nothing')
	pool.stop()
})

test('a clock that ran backwards is outside the kick window, so the event runs a pass now', async (t) => {
	const f = fixture(t, { queueAbove: 1 })
	const pool = f.create()
	await seed(pool)
	f.setSign(3)
	pool.noteQueue()
	await settle()
	const afterFirst = f.reads.rpc
	f.advance(-60_000)
	pool.noteQueue()
	await settle()
	assert.ok(f.reads.rpc > afterFirst, 'a negative difference from the last pass is outside the window, so the event runs a pass')
	// The backward pass re-anchors the window at its own time, so an event 100 ms later is coalesced and reads nothing.
	const afterBackward = f.reads.rpc
	f.advance(100)
	pool.noteQueue()
	await settle()
	assert.equal(f.reads.rpc, afterBackward, 'the window is re-anchored at the backward time, so an event 100 ms later is coalesced')
	pool.stop()
})

test('the cluster reports every enqueue and lease to the pool, so Q_sign is read on queue events only', async () => {
	let changes = 0
	const cluster = new WalletCluster({ completion: async () => undefined, queueChanged: () => { changes++ } })
	const pending = cluster.run('request-1', async () => 'done')
	assert.equal(changes, 1, 'an enqueue is a queue event')
	assert.equal(cluster.pendingRequests(), 1)
	cluster.addWallet(FIRST)
	assert.equal(changes, 2, 'a lease is a queue event')
	assert.equal(cluster.pendingRequests(), 0)
	assert.equal(await pending, 'done')
})

test('pm.newAdmin takes exactly preview, step with approvedStepId, or status, and refuses any target', () => {
	assert.deepEqual(parseNewAdminArgs({ action: 'preview' }), { action: 'preview' })
	assert.deepEqual(parseNewAdminArgs({ action: 'status' }), { action: 'status' })
	assert.deepEqual(parseNewAdminArgs({ action: 'step', approvedStepId: '0x' + 'a'.repeat(64) }), { action: 'step', approvedStepId: '0x' + 'a'.repeat(64) })
	for (const bad of [
		null, [], { action: 'preview', target: FIRST }, { action: 'status', approvedStepId: '0x' + 'a'.repeat(64) },
		{ action: 'step' }, { action: 'step', approvedStepId: '0x' + 'a'.repeat(64), target: FIRST }, { action: 'grant', target: FIRST }, {},
	]) {
		assert.throws(() => parseNewAdminArgs(bad), { code: ErrorCode.INVALID_PARAMS })
	}
})

test('CL pool configuration fails closed: the PM is never a pool array, and only manual or auto modes exist', () => {
	const base = { client: 'vdr-payout', keyArray: 'cl_test', contract: CONTRACT, minWallets: 2, growAtPending: 2, minGasBalanceWei: '10', maxGrantGasPriceWei: '30000000' }
	assert.throws(() => normalizeClSignerPoolConfig({ ...base, keyArray: 'PM' }))
	assert.throws(() => normalizeClSignerPoolConfig({ ...base, expansion: { mode: 'always' } }))
	assert.throws(() => normalizeClSignerPoolConfig({ ...base, expansion: { targetGasWei: '5' } }), /clSignerPool\.expansion\.targetGasWei is not a known key/)
	assert.throws(() => normalizeClSignerPoolConfig({ ...base, expansion: { minGasWei: '5' } }), /clSignerPool\.expansion\.minGasWei is not a known key/)
	const defaults = normalizeClSignerPoolConfig(base)!
	assert.equal(defaults.maxWallets, 8)
	assert.deepEqual(defaults.expansion, { mode: 'manual', queueAbove: 2000, sustainMs: 30_000, cooldownMs: 600_000 })
})
