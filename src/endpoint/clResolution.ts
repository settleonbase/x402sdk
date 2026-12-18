/**
 * CL 判定所用的类型与零地址常量（CLS5 自旧守护库模块迁出，旧模块已删除）。
 * 判定来源为直读快照（clDirectResolution.ts），本文件不含任何库读写。
 * UnknownReason 中的 db_unavailable、db_not_synced、binding_conflict 保留，供 clPayClassify.ts 既有 lane 规则使用，本单不改。
 * validator_pubkey_unknown 已于 CLS6 删除：直读路径不产生该理由，旧库判定随之删除。
 */
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'

export type UnknownReason =
	| 'db_unavailable'
	| 'db_not_synced'
	| 'zero_beneficiary'
	| 'stale_reverse_mapping'
	| 'binding_conflict'
	| 'malformed'
	/** Direct path (clDirectResolution.ts): the chain read failed or timed out. Retry, never paid. */
	| 'chain_read_failed'
	/** Direct path: the key was not prefetched, or its snapshot answer expired. Retry, never paid. */
	| 'not_prefetched'
	/**
	 * Direct path (CLS6): two successful reads of the same (validatorIndex, blockNumber) disagreed, or the beacon pubkey hash changed
	 * between reads. A real data conflict, not a stale binding: retry in or out of the project list, never paid, sticky for the process.
	 */
	| 'data_conflict'

export type Resolution =
	| { kind: 'bound'; guardianId: bigint; beneficiary: string }
	| { kind: 'validUnbound'; reason: 'unregistered_gid0' }
	| { kind: 'unknown'; reason: UnknownReason }

export interface ValidatorBinding {
	validatorIndex: number
	/** keccak256 of the validator pubkey, lowercase 0x-prefixed. */
	pubkeyHash: string
	/** 0 means the reverse mapping returned 0 at the read block. */
	guardianId: bigint
	/** Current holder of guardianId. Empty when guardianId is 0. */
	beneficiary: string
	/** True when the reverse mapping does not point back to this validator. */
	stale: boolean
}
