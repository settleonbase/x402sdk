import { ethers } from 'ethers'
import {
	assertStrictlyAscendingRows,
	CL_WITHDRAW_INTAKE_MAX_ROWS,
	withdrawBusinessKey,
	type WithdrawBatchRow,
} from './clWithdrawBatch'

export type WithdrawIntentRecord = {
	readonly key: string
	readonly rows: readonly WithdrawBatchRow[]
} & (
	| { readonly status: 'OPEN' }
	| { readonly status: 'MINED_UNBOOKED'; readonly txHash: string }
	| { readonly status: 'CLOSED'; readonly outcome: 'booked' | 'returned' | 'not_handed_off' }
)

function copyRecord(record: WithdrawIntentRecord): WithdrawIntentRecord {
	return {
		...record,
		rows: record.rows.map((row) => ({ ...row })),
	} as WithdrawIntentRecord
}

function sourceRowKey(row: Pick<WithdrawBatchRow, 'block' | 'idx'>): string {
	return `${row.block}:${row.idx}`
}

/** Process-local ownership only: this store does no persistence, recovery, clock reads, or external calls. */
export class WithdrawIntentStore {
	private readonly records = new Map<string, WithdrawIntentRecord>()
	private readonly owners = new Map<string, string>()

	constructor(private readonly chainId: number, private readonly vdr: string) {}

	appendOpen(rows: readonly WithdrawBatchRow[]): WithdrawIntentRecord {
		assertStrictlyAscendingRows(rows)
		if (rows.length < 1 || rows.length > CL_WITHDRAW_INTAKE_MAX_ROWS) throw new Error('WITHDRAW_INTENT_ROW_COUNT')
		const normalizedRows = rows.map((row) => ({
			block: row.block,
			idx: row.idx,
			to: ethers.getAddress(row.to),
			amountWei: row.amountWei,
		}))
		const key = withdrawBusinessKey(this.chainId, this.vdr, normalizedRows)
		if (this.records.has(key)) throw new Error('WITHDRAW_INTENT_EXISTS')
		for (const row of normalizedRows) {
			if (this.owners.has(sourceRowKey(row))) throw new Error('WITHDRAW_INTENT_ROW_OWNED')
		}

		const record: WithdrawIntentRecord = { key, rows: normalizedRows, status: 'OPEN' }
		this.records.set(key, record)
		for (const row of normalizedRows) this.owners.set(sourceRowKey(row), key)
		return copyRecord(record)
	}

	get(key: string): WithdrawIntentRecord | undefined {
		const record = this.records.get(key)
		return record && copyRecord(record)
	}

	unfinished(): readonly WithdrawIntentRecord[] {
		return [...this.records.values()].filter((record) => record.status !== 'CLOSED').map(copyRecord)
	}

	markMined(key: string, txHash: string): WithdrawIntentRecord {
		const record = this.requireRecord(key)
		if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw new Error('WITHDRAW_INTENT_TX_HASH_INVALID')
		const normalizedHash = txHash.toLowerCase()
		if (normalizedHash === `0x${'0'.repeat(64)}`) throw new Error('WITHDRAW_INTENT_TX_HASH_INVALID')
		if (record.status === 'MINED_UNBOOKED') {
			if (record.txHash.toLowerCase() !== normalizedHash) throw new Error('WITHDRAW_INTENT_TX_HASH_CONFLICT')
			return copyRecord(record)
		}
		if (record.status !== 'OPEN') throw new Error('WITHDRAW_INTENT_TRANSITION_INVALID')
		const next: WithdrawIntentRecord = { key, rows: record.rows, status: 'MINED_UNBOOKED', txHash: normalizedHash }
		this.records.set(key, next)
		return copyRecord(next)
	}

	close(key: string, outcome: 'booked' | 'returned' | 'not_handed_off'): WithdrawIntentRecord {
		const record = this.requireRecord(key)
		if (record.status === 'CLOSED') {
			if (record.outcome !== outcome) throw new Error('WITHDRAW_INTENT_OUTCOME_CONFLICT')
			return copyRecord(record)
		}
		if (outcome === 'booked' ? record.status !== 'MINED_UNBOOKED' : record.status !== 'OPEN') {
			throw new Error('WITHDRAW_INTENT_TRANSITION_INVALID')
		}
		const next: WithdrawIntentRecord = { key, rows: record.rows, status: 'CLOSED', outcome }
		this.records.set(key, next)
		for (const row of record.rows) {
			if (this.owners.get(sourceRowKey(row)) === key) this.owners.delete(sourceRowKey(row))
		}
		return copyRecord(next)
	}

	private requireRecord(key: string): WithdrawIntentRecord {
		const record = this.records.get(key)
		if (!record) throw new Error('WITHDRAW_INTENT_UNKNOWN')
		return record
	}
}
