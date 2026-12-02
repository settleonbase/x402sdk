/**
 * One judgement per reward withdrawal, used before a row enters the pending queue and, for rows queued earlier, before
 * it can be selected. Owner rules: 6fac5937 (reward against exit; above 0.1 CNET is not a CL reward; what cannot be
 * decided stays unknown) and ea97654e (no split by source block and no list: each reward goes to the beneficiary of
 * its own node, found by one function; a contract such as the mining pool is an ordinary beneficiary; confirmed
 * unowned is excluded, a failed read stays retryable).
 *
 * The one lookup is claimBindingAt: validator public key -> guardian id -> guardianIdBeneficiary, read from the chain
 * at the reward block. settleNodeRewards pays the beneficiary the contract holds when it executes, so a reward is
 * payable only while that is still the beneficiary of the reward block (see payeeStillCurrent).
 *
 * Telling a reward from returned principal needs the validator's deposit history up to the reward block. It is read
 * from the deposit contract's logs and followed as the chain grows, starting at block 0 or at the end of a snapshot
 * file that the configuration pins by hash. A range that cannot be read leaves the reward unknown and retryable.
 *
 * A reward confirmed to have no owner is skipped and recorded with its evidence; no payment row is made (owner
 * 0c12c813). Confirmation is only an explicit statement of the lookup (BindingAt.unowned). A zero guardian id, a zero
 * or empty answer, a stale mapping or a failed read are not that statement and stay unknown: a recorded exclusion is
 * never asked again. The deployed contract's views have no such statement, so the reporter's chain reads never set it.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** 0.1 CNET. Frozen constant: no environment override. */
export const CL_REWARD_MAX_WEI = 100_000_000_000_000_000n
export const STANDARD_DEPOSIT_GWEI = 32_000_000_000n
export const ATTRIBUTION_CONFIG_ENV = 'CONET_CL_ATTRIBUTION_CONFIG'
/**
 * Part of every rule digest; judgements saved under another mark are not used. 2: a deposit reply is checked whole before
 * any of it is taken. 3: a judgement names the validator of its withdrawal, which is read again before signing.
 */
const JUDGEMENT_MARK = 'cl-judgement-3'

export type Verdict =
	| { cls: 'payable'; guardianId: bigint; beneficiary: string }
	| { cls: 'excluded'; reason: 'zero_amount' | 'over_threshold' | 'exit' }
	| { cls: 'excluded'; reason: 'confirmed_unowned'; evidence: string }
	| { cls: 'unknown'; reason: string }

export type ValidatorRecord = { pubkey: string; withdrawableEpoch: bigint; slashed: boolean; credentialPrefix: string }
/** Binding as of one block. forwardPubkey is what the guardian id maps forward to at that block. */
export type BindingAt = {
	guardianId: bigint
	beneficiary: string
	forwardPubkey: string
	/** Set only by a lookup that explicitly states this reward has no owner, naming what it read. */
	unowned?: { evidence: string }
}
export type ChainReads = {
	validatorRecord(validatorIndex: number): Promise<ValidatorRecord>
	epochOfBlock(blockNumber: number): Promise<bigint>
	claimBindingAt(pubkey: string, blockNumber: number): Promise<BindingAt>
	/** The validator's deposits up to and including the block; throws if that range cannot be read completely. */
	depositOf(pubkey: string, throughBlock: number): Promise<DepositEntry | undefined>
	currentBeneficiary(guardianId: bigint): Promise<string>
}
export type WithdrawalFacts = { blockNumber: number; validatorIndex: number; amountWei: bigint }

export type DepositEntry = { firstBlock: number; firstAmountGwei: bigint; secondBlock: number | null }
export type DepositSnapshot = { coveredThroughBlock: number; byPubkey: ReadonlyMap<string, DepositEntry> }
export type DepositLog = { blockNumber: number; logIndex: number; pubkey: string; amountGwei: bigint }
export type AttributionRules = { digest: string; deposits: { contract: string; snapshot: DepositSnapshot | null } | null }

const PUBKEY_RE = /^0x[0-9a-f]{96}$/
const SHA_RE = /^[0-9a-f]{64}$/
const sha256 = (bytes: Buffer | string): string => crypto.createHash('sha256').update(bytes).digest('hex')
const isBlock = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0

function readPinned(base: string, file: unknown, digest: unknown, what: string): unknown {
	if (typeof file !== 'string' || !file || typeof digest !== 'string' || !SHA_RE.test(digest)) throw new Error(`attribution config: ${what} needs file and sha256`)
	const bytes = fs.readFileSync(path.resolve(base, file))
	if (sha256(bytes) !== digest) throw new Error(`attribution config: ${what} file does not have the configured sha256`)
	return JSON.parse(bytes.toString('utf8'))
}

/**
 * Config: { version: 1, deposits: null | { contract, snapshot: null | { file, sha256 } } }
 * Snapshot file: { coveredThroughBlock, validators: { "0x..pubkey": { firstBlock, firstAmountGwei, secondBlock|null } } },
 * complete from block 0 through coveredThroughBlock. Any malformed or unknown part refuses the whole configuration.
 */
export function loadAttributionRules(configPath: string): AttributionRules {
	const bytes = fs.readFileSync(configPath)
	const raw = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>
	if (raw.version !== 1 || Object.keys(raw).some((k) => k !== 'version' && k !== 'deposits')) throw new Error('attribution config: version 1 with only a deposits entry is accepted')
	const base = path.dirname(configPath)
	let deposits: AttributionRules['deposits'] = null
	if (raw.deposits !== null && raw.deposits !== undefined) {
		const d = raw.deposits as Record<string, unknown>
		if (Object.keys(d).some((k) => k !== 'contract' && k !== 'snapshot') || typeof d.contract !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(d.contract)) {
			throw new Error('attribution config: deposits needs the deposit contract and, optionally, a snapshot')
		}
		let snapshot: DepositSnapshot | null = null
		if (d.snapshot !== null && d.snapshot !== undefined) {
			const pin = d.snapshot as Record<string, unknown>
			const file = readPinned(base, pin.file, pin.sha256, 'deposit snapshot') as { coveredThroughBlock?: unknown; validators?: unknown }
			if (!isBlock(file.coveredThroughBlock) || !file.validators || typeof file.validators !== 'object') throw new Error('attribution config: deposit snapshot is malformed')
			const byPubkey = new Map<string, DepositEntry>()
			for (const [key, value] of Object.entries(file.validators as Record<string, Record<string, unknown>>)) {
				if (!PUBKEY_RE.test(key) || !isBlock(value?.firstBlock) || !/^[0-9]+$/.test(String(value.firstAmountGwei)) || !(value.secondBlock === null || isBlock(value.secondBlock))) {
					throw new Error('attribution config: deposit snapshot entry is malformed')
				}
				byPubkey.set(key, { firstBlock: value.firstBlock as number, firstAmountGwei: BigInt(String(value.firstAmountGwei)), secondBlock: value.secondBlock as number | null })
			}
			snapshot = { coveredThroughBlock: file.coveredThroughBlock, byPubkey }
		}
		deposits = { contract: d.contract.toLowerCase(), snapshot }
	}
	// The digest binds saved judgements to exactly these rules and to this way of judging: the config pins the snapshot by
	// hash, and the mark below changes whenever an earlier program could have saved a judgement this one would not make.
	// A judgement saved under another digest is never used; its row is judged again. Nothing saved is removed.
	return { digest: sha256(Buffer.concat([bytes, Buffer.from(`\0${JUDGEMENT_MARK}`)])), deposits }
}

/** Deposits followed forward from block 0 or from a snapshot. A range is taken whole or not at all, and not read twice. */
export class DepositHistory {
	private readonly byPubkey = new Map<string, DepositEntry>()
	private covered: number
	/** The highest block asked for so far, including a piece still being read. */
	private askedThrough: number
	private withdrawn = false
	private queue: Promise<unknown> = Promise.resolve()
	private readonly fetchLogs: (fromBlock: number, toBlock: number) => Promise<DepositLog[]>
	private readonly chunk: number
	constructor(snapshot: DepositSnapshot | null, fetchLogs: (fromBlock: number, toBlock: number) => Promise<DepositLog[]>, chunk = 5000) {
		for (const [k, v] of snapshot?.byPubkey ?? []) this.byPubkey.set(k, { ...v })
		this.covered = snapshot ? snapshot.coveredThroughBlock : -1
		this.askedThrough = this.covered
		this.fetchLogs = fetchLogs
		this.chunk = chunk
	}
	coveredThroughBlock(): number {
		return this.covered
	}
	/**
	 * A cursor went back to `safeBlock`: what was read above it may belong to blocks that have been replaced. A range is
	 * not read a second time here, so such a history is not used any more: every question fails, as a failed read does,
	 * until a new process reads the history from its start. True when this history is withdrawn.
	 */
	withdrawAbove(safeBlock: number): boolean {
		if (this.askedThrough > safeBlock) this.withdrawn = true
		return this.withdrawn
	}
	private refuseIfWithdrawn(): void {
		if (this.withdrawn) throw new Error('deposit history: it read above a block that a cursor has gone back to; it is not used until a restart')
	}
	async entry(pubkey: string, throughBlock: number): Promise<DepositEntry | undefined> {
		const step = this.queue.then(() => this.extend(throughBlock))
		this.queue = step.catch(() => undefined)
		await step
		this.refuseIfWithdrawn()
		const found = this.byPubkey.get(pubkey)
		return found && found.firstBlock <= throughBlock ? found : undefined
	}
	private async extend(throughBlock: number): Promise<void> {
		this.refuseIfWithdrawn()
		while (this.covered < throughBlock) {
			const from = this.covered + 1
			const to = Math.min(throughBlock, from + this.chunk - 1)
			this.askedThrough = Math.max(this.askedThrough, to)
			const taken = checkedReply(await this.fetchLogs(from, to), from, to)
			this.refuseIfWithdrawn()
			// Nothing from here to the end of the piece can fail: the reply is taken whole and the covered height with it.
			for (const log of taken) {
				const seen = this.byPubkey.get(log.pubkey)
				if (!seen) this.byPubkey.set(log.pubkey, { firstBlock: log.blockNumber, firstAmountGwei: log.amountGwei, secondBlock: null })
				else if (seen.secondBlock === null) seen.secondBlock = log.blockNumber
			}
			this.covered = to
		}
	}
}

/**
 * The deposits of one reply, in chain order and each once, or an error: nothing of a reply is used before all of it has
 * been checked. A deposit is known by its block and log index: handed over twice it is one, and two different things
 * under one block and index make the whole reply unusable.
 */
function checkedReply(logs: readonly DepositLog[], from: number, to: number): DepositLog[] {
	const byPosition = new Map<string, DepositLog>()
	for (const log of logs) {
		if (!isBlock(log.blockNumber) || !isBlock(log.logIndex) || log.blockNumber < from || log.blockNumber > to
			|| typeof log.amountGwei !== 'bigint' || log.amountGwei < 0n || !PUBKEY_RE.test(log.pubkey)) {
			throw new Error('deposit log is outside the asked range or malformed')
		}
		const position = `${log.blockNumber}:${log.logIndex}`
		const before = byPosition.get(position)
		if (before && (before.pubkey !== log.pubkey || before.amountGwei !== log.amountGwei)) throw new Error('deposit log repeats a block and log index with different content')
		byPosition.set(position, { blockNumber: log.blockNumber, logIndex: log.logIndex, pubkey: log.pubkey, amountGwei: log.amountGwei })
	}
	return [...byPosition.values()].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex)
}

const unknown = (reason: string): Verdict => ({ cls: 'unknown', reason })

/** Judge one withdrawal paid to the reward proxy. Never throws: a failed read is an unknown verdict. */
export async function judgeWithdrawal(w: WithdrawalFacts, reads: ChainReads, rules: AttributionRules | null): Promise<Verdict> {
	if (w.amountWei === 0n) return { cls: 'excluded', reason: 'zero_amount' }
	if (w.amountWei < 0n || !isBlock(w.blockNumber) || !isBlock(w.validatorIndex)) return unknown('malformed_withdrawal')
	// Above the limit it is not a CL reward, whatever it is; nothing is read and nothing is concluded about exit.
	if (w.amountWei > CL_REWARD_MAX_WEI) return { cls: 'excluded', reason: 'over_threshold' }
	let record: ValidatorRecord
	let epoch: bigint
	try {
		record = await reads.validatorRecord(w.validatorIndex)
		epoch = await reads.epochOfBlock(w.blockNumber)
	} catch {
		return unknown('consensus_unreadable')
	}
	if (!PUBKEY_RE.test(record.pubkey) || typeof record.withdrawableEpoch !== 'bigint' || typeof epoch !== 'bigint') return unknown('consensus_malformed')
	if (record.withdrawableEpoch <= epoch) return { cls: 'excluded', reason: 'exit' }
	// A small amount is not by itself a reward. What can return principal in a partial sweep stays unknown.
	if (record.slashed !== false) return unknown('slashed')
	if (record.credentialPrefix !== '0x01') return unknown('credential_prefix')
	if (!rules) return unknown('attribution_not_configured')
	if (!rules.deposits) return unknown('deposit_history_unproven')
	let deposit: DepositEntry | undefined
	try {
		deposit = await reads.depositOf(record.pubkey, w.blockNumber)
	} catch {
		return unknown('deposit_history_unreadable')
	}
	if (!deposit) return unknown('deposit_history_unproven')
	if (deposit.firstAmountGwei !== STANDARD_DEPOSIT_GWEI) return unknown('deposit_nonstandard_amount')
	if (deposit.secondBlock !== null && w.blockNumber >= deposit.secondBlock) return unknown('deposit_second_deposit')
	let binding: BindingAt
	try {
		binding = await reads.claimBindingAt(record.pubkey, w.blockNumber)
	} catch {
		return unknown('beneficiary_unreadable')
	}
	if (typeof binding?.guardianId !== 'bigint' || binding.guardianId < 0n || typeof binding.beneficiary !== 'string' || typeof binding.forwardPubkey !== 'string') {
		return unknown('beneficiary_malformed')
	}
	if (binding.unowned !== undefined) {
		const evidence = typeof binding.unowned.evidence === 'string' ? binding.unowned.evidence.trim() : ''
		return evidence ? { cls: 'excluded', reason: 'confirmed_unowned', evidence } : unknown('unowned_without_evidence')
	}
	if (binding.guardianId === 0n) return unknown('no_guardian_at_reward_block')
	if (binding.forwardPubkey.toLowerCase() !== record.pubkey) return unknown('stale_reverse_mapping')
	if (!/^0x[0-9a-fA-F]{40}$/.test(binding.beneficiary)) return unknown('beneficiary_malformed')
	if (/^0x0{40}$/i.test(binding.beneficiary)) return unknown('no_beneficiary_at_reward_block')
	return { cls: 'payable', guardianId: binding.guardianId, beneficiary: binding.beneficiary.toLowerCase() }
}

/** The contract pays its present beneficiary. True only while that is still the one found at the reward block. */
export async function payeeStillCurrent(reads: Pick<ChainReads, 'currentBeneficiary'>, guardianId: bigint, beneficiary: string): Promise<'same' | 'changed' | 'unreadable'> {
	try {
		const now = await reads.currentBeneficiary(guardianId)
		return String(now).toLowerCase() === beneficiary.toLowerCase() ? 'same' : 'changed'
	} catch {
		return 'unreadable'
	}
}

export type JudgedWithdrawal = { eventKey: string; validatorIndex: number; amountWei: bigint; verdict: Verdict }
export type BlockTable = {
	participants: number
	payable: { miners: number; events: number; amountWei: bigint; payees: number }
	excluded: Record<string, number>
	unknown: Record<string, number>
}
/** One block's reconciliation: miners are counted once by validator index, money once per distinct reward event. */
export function blockTable(rows: readonly JudgedWithdrawal[]): BlockTable {
	const seen = new Set<string>()
	const miners = { all: new Set<number>(), payable: new Set<number>() }
	const payees = new Set<string>()
	const table: BlockTable = { participants: 0, payable: { miners: 0, events: 0, amountWei: 0n, payees: 0 }, excluded: {}, unknown: {} }
	for (const row of rows) {
		const key = row.eventKey.toLowerCase()
		if (seen.has(key)) continue
		seen.add(key)
		miners.all.add(row.validatorIndex)
		const v = row.verdict
		if (v.cls === 'payable') {
			miners.payable.add(row.validatorIndex)
			payees.add(v.beneficiary.toLowerCase())
			table.payable.events++
			table.payable.amountWei += row.amountWei
		} else table[v.cls][v.reason] = (table[v.cls][v.reason] ?? 0) + 1
	}
	table.participants = miners.all.size
	table.payable.miners = miners.payable.size
	table.payable.payees = payees.size
	return table
}

export type SavedVerdict = { k: string; cfg: string; cls: 'payable' | 'excluded'; reason?: string; evidence?: string; guardianId?: string; beneficiary?: string; blockNumber: number; withdrawalIndex: number; amountWei: string; validatorIndex?: number }

/**
 * Decided judgements, outside the ledger, one fsynced line each. Unknown is never saved. A line saved under other
 * rules is ignored. An unterminated last line is dropped on load (it was never acted on: callers wait for the fsync).
 */
export class VerdictStore {
	private readonly rows = new Map<string, SavedVerdict>()
	private fd: number | null = null
	/** Set when a failed save could not be cut back: a later line would follow an unfinished one and the file would not load. */
	private notCutBack = false
	readonly file: string
	constructor(file: string) {
		this.file = file
		let text = ''
		try {
			text = fs.readFileSync(file, 'utf8')
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
		}
		const end = text.lastIndexOf('\n') + 1
		if (end !== text.length) fs.truncateSync(file, Buffer.byteLength(text.slice(0, end)))
		for (const line of text.slice(0, end).split('\n')) {
			if (!line) continue
			const row = JSON.parse(line) as SavedVerdict
			this.rows.set(`${row.cfg}:${row.k}`, row)
		}
	}
	get(rulesDigest: string, eventKey: string): SavedVerdict | undefined {
		return this.rows.get(`${rulesDigest}:${eventKey.toLowerCase()}`)
	}
	/**
	 * All lines or an error: the caller must not advance past a row whose verdict is not on disk. On an error the file is
	 * cut back to its length before this save.
	 */
	save(batch: readonly SavedVerdict[]): void {
		if (!batch.length) return
		if (this.notCutBack) throw new Error('verdict store: a failed save could not be cut back; the file is not written again by this process')
		if (this.fd === null) this.fd = fs.openSync(this.file, 'a', 0o600)
		const body = Buffer.from(batch.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
		const lengthBefore = fs.fstatSync(this.fd).size
		try {
			if (fs.writeSync(this.fd, body, 0, body.length, null) !== body.length) throw new Error('short verdict write')
			fs.fsyncSync(this.fd)
		} catch (e) {
			try { fs.ftruncateSync(this.fd, lengthBefore) } catch { this.notCutBack = true }
			throw e
		}
		for (const row of batch) this.rows.set(`${row.cfg}:${row.k}`, row)
	}
	close(): void {
		if (this.fd !== null) fs.closeSync(this.fd)
		this.fd = null
	}
}
