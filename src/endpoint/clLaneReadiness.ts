/**
 * The daemon-side view of the signer cluster's lane
 * readiness, read when a lane flush needs it. The pool and project-wallet lanes open only when the cluster answers withdrawReady = true. Any
 * unavailable, timed out or malformed answer is unavailable: no lane row is sent and every row waits in its lane (fail closed).
 *
 * The method name is fixed by the protocol draft; the signer implements it in a later change. Until the signer
 * answers it, every read is unavailable and the lanes stay closed.
 */
import { ethers } from 'ethers'
import { callClJobRpc, ClSignerReplyError, statusErrorClass, type SignerLane, type SignerReplyCategory } from './vdrPayoutSigner'

/** The socket method for the cluster's readiness (see the protocol draft's readiness section). */
export const CL_READINESS_METHOD = 'signer_getClReadiness'

/** One cluster wallet as the signer reports it (see the protocol draft's wallet entry): its address, its two roles and its native balance in wei (decimal string). */
export type ClLaneWalletStatus = {
	address: string
	roles: { admin: boolean; redeemAdmin: boolean }
	balance: string
}

/**
 * The cluster's readiness answer (see the protocol draft). withdrawReady gates the lanes; fullyReady is the four-wallet state; epoch is the signer's
 * readiness epoch (32 lower-case hex digits); withdrawMaxItems is the signer's item ceiling of one batch (at least 1). A signer that does not
 * state it is unavailable, so no batch is assembled.
 */
export type ClLaneReadiness = {
	withdrawReady: boolean
	fullyReady: boolean
	wallets: ClLaneWalletStatus[]
	epoch: string
	withdrawMaxItems: number
	/** The reasons the signer states with a not-ready answer (for example 'line'). An absent or non-list field is an empty list. */
	reasons: string[]
	/** The cluster's gas standby as the signer states it (cluster.gasStandby). Null when the signer states none: the answer is then unknown, not idle. */
	gasStandby?: ClGasStandby | null
}

/** The cluster's gas standby: active with the time it began, or idle with a null since. */
export type ClGasStandby = { active: true; since: number } | { active: false; since: null }

/**
 * A read either answers, or is unavailable for a stated reason (no socket, a failed read, or a malformed answer). The category is set only when
 * the signer does not know the readiness request (signer_at_once): the lane then stands by at once, not after counted failures.
 */
export type ClLaneReadinessRead = { kind: 'ready'; readiness: ClLaneReadiness } | { kind: 'unavailable'; reason: string; category?: SignerReplyCategory }

/** The fields the protocol draft's readiness answer carries. Any other field, missing or extra, is a malformed answer. */
const READINESS_REQUIRED = ['epoch', 'fullyReady', 'wallets', 'withdrawMaxItems', 'withdrawReady']
const READINESS_OPTIONAL = ['cluster', 'expansion', 'reasons', 'replenish']
const WALLET_FIELDS = 'address,balance,roles'
const ROLE_FIELDS = 'admin,redeemAdmin'

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value)
}

function parseWallet(raw: unknown): ClLaneWalletStatus {
	if (!isRecord(raw) || Object.keys(raw).sort().join() !== WALLET_FIELDS) throw new Error('wallet fields are not the signer wallet')
	if (typeof raw.address !== 'string' || !ethers.isAddress(raw.address)) throw new Error('wallet address is malformed')
	if (!isRecord(raw.roles) || Object.keys(raw.roles).sort().join() !== ROLE_FIELDS) throw new Error('wallet roles are malformed')
	if (typeof raw.roles.admin !== 'boolean' || typeof raw.roles.redeemAdmin !== 'boolean') throw new Error('wallet roles are malformed')
	if (typeof raw.balance !== 'string' || !/^(0|[1-9][0-9]*)$/.test(raw.balance)) throw new Error('wallet balance is malformed')
	return { address: ethers.getAddress(raw.address), roles: { admin: raw.roles.admin, redeemAdmin: raw.roles.redeemAdmin }, balance: raw.balance }
}

/** The cluster's gas standby. Absent when the signer states none (an older signer); a present but malformed one makes the whole answer unavailable. */
function parseGasStandby(cluster: unknown): ClGasStandby | null {
	if (!isRecord(cluster) || !Object.hasOwn(cluster, 'gasStandby')) return null
	const raw = cluster.gasStandby
	if (!isRecord(raw) || typeof raw.active !== 'boolean') throw new Error('readiness gas standby is malformed')
	if (raw.active) {
		if (!Number.isSafeInteger(raw.since) || (raw.since as number) < 0) throw new Error('readiness gas standby since is malformed')
		return { active: true, since: raw.since as number }
	}
	if (raw.since !== null) throw new Error('readiness gas standby since must be null when idle')
	return { active: false, since: null }
}

/** Parses one correlated readiness reply (see the protocol draft's reply entries). Any defect throws, and the caller reads the answer as unavailable. */
export function parseClLaneReadiness(raw: string, id: string): ClLaneReadiness {
	// A correlated error answer of the signer-at-once class (for example -32601, method not found) keeps its class for the caller.
	const refused = statusErrorClass(raw, id)
	if (refused?.category === 'signer_at_once') throw new ClSignerReplyError(refused)
	const reply: unknown = JSON.parse(raw)
	if (!isRecord(reply) || reply.jsonrpc !== '2.0' || reply.id !== id || Object.hasOwn(reply, 'error') || !isRecord(reply.result)) {
		throw new Error('readiness reply is not a correlated result')
	}
	const result = reply.result
	const fields = Object.keys(result)
	if (!READINESS_REQUIRED.every((field) => fields.includes(field)) || fields.some((field) => !READINESS_REQUIRED.includes(field) && !READINESS_OPTIONAL.includes(field))) {
		throw new Error('readiness fields are not the signer readiness')
	}
	if (typeof result.withdrawReady !== 'boolean' || typeof result.fullyReady !== 'boolean') throw new Error('readiness flags are malformed')
	if (typeof result.epoch !== 'string' || !/^[0-9a-f]{32}$/.test(result.epoch)) throw new Error('readiness epoch is malformed')
	if (!Array.isArray(result.wallets)) throw new Error('readiness wallets are malformed')
	if (!Number.isSafeInteger(result.withdrawMaxItems) || (result.withdrawMaxItems as number) < 1) throw new Error('withdrawMaxItems is malformed')
	if (result.reasons !== undefined && !Array.isArray(result.reasons)) throw new Error('readiness reasons are malformed')
	if (result.cluster !== undefined && !isRecord(result.cluster)) throw new Error('readiness cluster is malformed')
	// A locked signer answers expansion null: null and an absent field both mean that no expansion is stated.
	if (result.expansion !== undefined && result.expansion !== null && !isRecord(result.expansion)) throw new Error('readiness expansion is malformed')
	return {
		withdrawReady: result.withdrawReady,
		fullyReady: result.fullyReady,
		wallets: result.wallets.map(parseWallet),
		epoch: result.epoch,
		withdrawMaxItems: result.withdrawMaxItems as number,
		reasons: Array.isArray(result.reasons) ? result.reasons.filter((r): r is string => typeof r === 'string') : [],
		gasStandby: parseGasStandby(result.cluster),
	}
}

/**
 * Reads the cluster's readiness over the signer's local Unix socket. Without a socket, or on any failure, the answer is unavailable.
 * It is read only when a flush needs it; there is no timer.
 */
export async function readClLaneReadiness(socketPath?: string): Promise<ClLaneReadinessRead> {
	if (!socketPath) return { kind: 'unavailable', reason: 'signer_socket_not_configured' }
	try {
		const readiness = await callClJobRpc(socketPath, CL_READINESS_METHOD, {}, parseClLaneReadiness, 10_000)
		return { kind: 'ready', readiness }
	} catch (e) {
		if (e instanceof ClSignerReplyError && e.category === 'signer_at_once') {
			return { kind: 'unavailable', reason: 'readiness: ' + e.message, category: 'signer_at_once' }
		}
		return { kind: 'unavailable', reason: 'readiness: ' + (e as Error).message }
	}
}

/** The only condition under which a lane flush may send: a readable answer with withdrawReady true. */
export function laneMayWithdraw(read: ClLaneReadinessRead): boolean {
	return read.kind === 'ready' && read.readiness.withdrawReady === true
}

/**
 * Whether the withdraw lane may send now: its readiness accepts it and no signer fault standby is on. The standby is passed in by the caller;
 * this function reads no state of its own.
 */
export function laneMaySend(read: ClLaneReadinessRead, standby: boolean): boolean {
	return !standby && laneMayWithdraw(read)
}

/**
 * The cluster's gas standby as the signer stated it in this read. Null when the read is unavailable or the signer states no gas standby.
 * The reporter takes the flag from here to regroup the settlement drafts while the signer stands by for gas.
 */
export function gasStandbyOf(read: ClLaneReadinessRead): ClGasStandby | null {
	return read.kind === 'ready' ? (read.readiness.gasStandby ?? null) : null
}

/**
 * The class of one readiness read for a lane. The withdraw lane is gated: a readable answer with withdrawReady true is accepted. A not-ready
 * answer that states the line reason is line evidence (the line stands by and is read again each minute). Any other not-ready answer and an
 * unreadable answer are counted. The settlement lane is not gated by withdrawReady: null.
 */
export function classifyLaneReadiness(read: ClLaneReadinessRead, lane: SignerLane): SignerReplyCategory | null {
	if (lane === 'settlement') return null
	if (laneMayWithdraw(read)) return 'accepted'
	if (read.kind === 'ready' && read.readiness.reasons.includes('line')) return 'line_evidence'
	return 'counted'
}
