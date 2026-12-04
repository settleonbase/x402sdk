import { Interface, keccak256, getAddress, type LogDescription } from 'ethers'

/**
 * Guardian event ABI and decoding (CL-1204D, event side of the Guardian sync).
 *
 * Declarations are copied from the CoNET L1 ValidatorDepositRedeem source at commit
 * d33236549068e353dacfd7aece599cf0bce8b61e. sync/EVENT-CATALOG.md gives the file and line of each one.
 *
 * Decoding never drops a log silently: an unknown topic, a decode failure or a malformed log is returned
 * as an explicit failure. A decoded event is not a GuardianChange by itself. validatorIndex comes from the
 * Beacon index and the stale check needs reverse reads, so an event only names the guardian ids and pubkeys
 * whose binding may have changed. guardianSync re-reads those at the window end.
 */

/** A log as returned by the HTTP JSON-RPC eth_getLogs call. */
export interface GuardianLog {
	address: string
	topics: string[]
	data: string
	blockNumber: number
	blockHash: string
	transactionHash: string
	logIndex: number
	removed?: boolean
}

export type GuardianEventKind = 'allocated' | 'registered' | 'exited' | 'transferred' | 'beneficiaryUpdated' | 'released'

export interface GuardianEventDelta {
	kind: GuardianEventKind
	/** Event name as declared in the source. */
	eventName: string
	blockNumber: number
	blockHash: string
	transactionHash: string
	logIndex: number
	/** Guardian ids whose binding (beneficiary, pubkey, active state) may have changed. Never empty. */
	guardianIds: bigint[]
	/** Pubkeys named by the event itself (NodeValidatorRegistered only), lowercase 0x. */
	pubkeys: string[]
	/** Decoded fields for audit: lowercase addresses, decimal ids. */
	fields: Record<string, string>
	/** For NodeValidatorExited: which emitter produced the log. */
	exitLayout?: 'vdr_full_exit' | 'lib_record_exit'
}

export type DecodeFailure = 'unknown_topic' | 'decode_failed' | 'log_malformed'

export type DecodeResult = { ok: true; delta: GuardianEventDelta } | { ok: false; reason: DecodeFailure; detail: string }

/**
 * Declarations used for decoding. The array form keeps the indexed flags exactly as the source has them.
 * NodeValidatorExited is declared twice: the VDR contract (requestFullExit) indexes the beneficiary, while
 * ValidatorDepositRedeemExitLib (recordNodeValidatorExit, which the VDR calls by delegatecall) does not.
 * Both carry the same topic0, so they are told apart by topic count (4 for the VDR layout, 3 for the library layout).
 */
export const GUARDIAN_EVENT_SIGNATURES = {
	allocated: 'event GuardianNodeAllocated(uint256 indexed guardianId, address indexed beneficiary, string ip, address nodeWallet)',
	registered:
		'event NodeValidatorRegistered(uint256 indexed guardianId, address indexed withdrawalBeneficiary, bytes32 indexed pubkeyHash, bytes pubkey)',
	exitedVdr: 'event NodeValidatorExited(uint256 indexed guardianId, bytes32 indexed pubkeyHash, address indexed withdrawalBeneficiary)',
	exitedLib: 'event NodeValidatorExited(uint256 indexed guardianId, bytes32 indexed pubkeyHash, address withdrawalBeneficiary)',
	transferred: 'event NodesTransferred(address indexed fromBeneficiary, address indexed toBeneficiary, uint256[] guardianIds)',
	beneficiaryUpdated:
		'event NodeValidatorBeneficiaryUpdated(uint256 indexed guardianId, bytes32 indexed pubkeyHash, address indexed fromBeneficiary, address toBeneficiary)',
	released: 'event GuardianNodeReleased(uint256 indexed guardianId, address indexed fromBeneficiary, string ip, address nodeWallet)',
} as const

const IFACE_VDR = new Interface([
	GUARDIAN_EVENT_SIGNATURES.allocated,
	GUARDIAN_EVENT_SIGNATURES.registered,
	GUARDIAN_EVENT_SIGNATURES.exitedVdr,
	GUARDIAN_EVENT_SIGNATURES.transferred,
	GUARDIAN_EVENT_SIGNATURES.beneficiaryUpdated,
	GUARDIAN_EVENT_SIGNATURES.released,
])
const IFACE_LIB_EXIT = new Interface([GUARDIAN_EVENT_SIGNATURES.exitedLib])

const EXIT_TOPIC = IFACE_VDR.getEvent('NodeValidatorExited')!.topicHash.toLowerCase()

/** topic0 values the sync subscribes to. An eth_getLogs filter uses exactly these. */
export const GUARDIAN_EVENT_TOPICS: readonly string[] = [
	IFACE_VDR.getEvent('GuardianNodeAllocated')!.topicHash,
	IFACE_VDR.getEvent('NodeValidatorRegistered')!.topicHash,
	IFACE_VDR.getEvent('NodeValidatorExited')!.topicHash,
	IFACE_VDR.getEvent('NodesTransferred')!.topicHash,
	IFACE_VDR.getEvent('NodeValidatorBeneficiaryUpdated')!.topicHash,
	IFACE_VDR.getEvent('GuardianNodeReleased')!.topicHash,
].map((t) => t.toLowerCase())

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/
const HASH32_RE = /^0x[0-9a-fA-F]{64}$/
const PUBKEY48_RE = /^0x[0-9a-fA-F]{96}$/
const BYTES_RE = /^0x([0-9a-fA-F]{2})*$/

function lowerAddr(v: unknown): string {
	return getAddress(String(v)).toLowerCase()
}

function malformed(detail: string): DecodeResult {
	return { ok: false, reason: 'log_malformed', detail }
}

/**
 * Decodes one Guardian log. Returns an explicit failure for an unknown topic, a decode failure or a malformed log.
 * Pure: no I/O.
 */
export function decodeGuardianEvent(log: GuardianLog): DecodeResult {
	if (!log || typeof log !== 'object') return malformed('log is not an object')
	if (typeof log.address !== 'string' || !ADDR_RE.test(log.address)) return malformed('address')
	if (!Array.isArray(log.topics) || log.topics.length === 0 || !log.topics.every((t) => typeof t === 'string' && HASH32_RE.test(t))) {
		return malformed('topics')
	}
	if (typeof log.data !== 'string' || !BYTES_RE.test(log.data)) return malformed('data')
	if (!Number.isSafeInteger(log.blockNumber) || log.blockNumber < 0) return malformed('blockNumber')
	if (typeof log.blockHash !== 'string' || !HASH32_RE.test(log.blockHash)) return malformed('blockHash')
	if (typeof log.transactionHash !== 'string') return malformed('transactionHash')
	if (!Number.isSafeInteger(log.logIndex) || log.logIndex < 0) return malformed('logIndex')

	const topic0 = log.topics[0].toLowerCase()
	const input = { topics: log.topics, data: log.data }
	let parsed: LogDescription | null
	let exitLayout: 'vdr_full_exit' | 'lib_record_exit' | undefined
	try {
		if (topic0 === EXIT_TOPIC) {
			if (log.topics.length === 4) {
				parsed = IFACE_VDR.parseLog(input)
				exitLayout = 'vdr_full_exit'
			} else if (log.topics.length === 3) {
				parsed = IFACE_LIB_EXIT.parseLog(input)
				exitLayout = 'lib_record_exit'
			} else {
				return { ok: false, reason: 'decode_failed', detail: `NodeValidatorExited with ${log.topics.length} topics` }
			}
		} else if (GUARDIAN_EVENT_TOPICS.includes(topic0)) {
			parsed = IFACE_VDR.parseLog(input)
		} else {
			return { ok: false, reason: 'unknown_topic', detail: topic0 }
		}
	} catch (e) {
		return { ok: false, reason: 'decode_failed', detail: (e as Error).message }
	}
	if (!parsed) return { ok: false, reason: 'decode_failed', detail: 'parseLog returned null for a known topic' }

	return buildDelta(parsed, log, exitLayout)
}

function buildDelta(p: LogDescription, log: GuardianLog, exitLayout: 'vdr_full_exit' | 'lib_record_exit' | undefined): DecodeResult {
	const a = p.args as unknown as Record<string, unknown>
	const common = {
		eventName: p.name,
		blockNumber: log.blockNumber,
		blockHash: log.blockHash.toLowerCase(),
		transactionHash: log.transactionHash.toLowerCase(),
		logIndex: log.logIndex,
	}
	const ok = (
		kind: GuardianEventKind,
		guardianIds: bigint[],
		pubkeys: string[],
		fields: Record<string, string>,
		extra: Partial<GuardianEventDelta> = {}
	): DecodeResult => ({
		ok: true,
		delta: { kind, ...common, guardianIds, pubkeys, fields, ...extra },
	})

	switch (p.name) {
		case 'GuardianNodeAllocated':
			return ok('allocated', [BigInt(a.guardianId as bigint)], [], {
				beneficiary: lowerAddr(a.beneficiary),
				nodeWallet: lowerAddr(a.nodeWallet),
				ip: String(a.ip),
			})
		case 'NodeValidatorRegistered': {
			const pubkey = String(a.pubkey).toLowerCase()
			if (!PUBKEY48_RE.test(pubkey)) return malformed('registered pubkey is not 48 bytes')
			const pkh = String(a.pubkeyHash).toLowerCase()
			if (keccak256(pubkey) !== pkh) return malformed('registered pubkeyHash is not keccak256(pubkey)')
			return ok('registered', [BigInt(a.guardianId as bigint)], [pubkey], {
				pubkeyHash: pkh,
				withdrawalBeneficiary: lowerAddr(a.withdrawalBeneficiary),
			})
		}
		case 'NodeValidatorExited':
			return ok(
				'exited',
				[BigInt(a.guardianId as bigint)],
				[],
				{
					pubkeyHash: String(a.pubkeyHash).toLowerCase(),
					withdrawalBeneficiary: lowerAddr(a.withdrawalBeneficiary),
				},
				{ exitLayout }
			)
		case 'NodesTransferred': {
			const ids = Array.from(a.guardianIds as bigint[], (x) => BigInt(x))
			if (ids.length === 0) return malformed('NodesTransferred with no guardian ids')
			return ok('transferred', ids, [], {
				fromBeneficiary: lowerAddr(a.fromBeneficiary),
				toBeneficiary: lowerAddr(a.toBeneficiary),
				count: String(ids.length),
			})
		}
		case 'NodeValidatorBeneficiaryUpdated':
			return ok('beneficiaryUpdated', [BigInt(a.guardianId as bigint)], [], {
				pubkeyHash: String(a.pubkeyHash).toLowerCase(),
				fromBeneficiary: lowerAddr(a.fromBeneficiary),
				toBeneficiary: lowerAddr(a.toBeneficiary),
			})
		case 'GuardianNodeReleased':
			return ok('released', [BigInt(a.guardianId as bigint)], [], {
				fromBeneficiary: lowerAddr(a.fromBeneficiary),
				nodeWallet: lowerAddr(a.nodeWallet),
				ip: String(a.ip),
			})
		default:
			return { ok: false, reason: 'unknown_topic', detail: p.name }
	}
}
