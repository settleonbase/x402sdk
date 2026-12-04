import assert from 'node:assert/strict'
import test from 'node:test'
import { AbiCoder, keccak256, toBeHex, toUtf8Bytes, zeroPadValue } from 'ethers'
import { GUARDIAN_EVENT_TOPICS, decodeGuardianEvent, type GuardianLog } from './guardianEvents'

// The topic0 values below are computed here from canonical signature text, independently of the ABI strings in
// guardianEvents.ts. The logs are built by hand from the indexed flags in the source, so a decode that follows the
// ABI strings is checked against the source layout and not against itself.

const coder = AbiCoder.defaultAbiCoder()
const topic = (sig: string): string => keccak256(toUtf8Bytes(sig))
const uintTopic = (n: bigint): string => zeroPadValue(toBeHex(n), 32)
const addrTopic = (a: string): string => zeroPadValue(a, 32)

// FIXTURE-SYNTHETIC: the VDR proxy address is the public one from the CL evidence. The log is constructed for this test.
const VDR = '0xc71e246dd78b37c2fabc905d340932f28f503433'
// FIXTURE-SYNTHETIC: beneficiary taken from the real read-back of guardian 284 (CL-1204A report). The log is synthetic.
const BEN = '0xAB4Cdb02a2C6EA757ABea5d4966D7aDb2Aa4DdFF'
const OTHER = '0x' + '0c'.repeat(20)
const NODE_WALLET = '0x' + '0d'.repeat(20)
// FIXTURE-SYNTHETIC: a 48-byte pubkey built for this test only. It is not a real validator key.
const PK = '0x' + '5a'.repeat(48)
const PKH = keccak256(PK)
const BLOCK_HASH = '0x' + '7e'.repeat(32)
const TX = '0x' + '3c'.repeat(32)

function log(topics: string[], data: string, extra: Partial<GuardianLog> = {}): GuardianLog {
	return { address: VDR, topics, data, blockNumber: 2199552, blockHash: BLOCK_HASH, transactionHash: TX, logIndex: 3, ...extra }
}

const SIG = {
	allocated: 'GuardianNodeAllocated(uint256,address,string,address)',
	registered: 'NodeValidatorRegistered(uint256,address,bytes32,bytes)',
	exited: 'NodeValidatorExited(uint256,bytes32,address)',
	transferred: 'NodesTransferred(address,address,uint256[])',
	beneficiaryUpdated: 'NodeValidatorBeneficiaryUpdated(uint256,bytes32,address,address)',
	released: 'GuardianNodeReleased(uint256,address,string,address)',
}

test('the six subscribed topic0 values match the canonical signatures in the source', () => {
	assert.equal(GUARDIAN_EVENT_TOPICS.length, 6)
	for (const sig of Object.values(SIG)) assert.ok(GUARDIAN_EVENT_TOPICS.includes(topic(sig)), sig)
})

test('GuardianNodeAllocated decodes to an allocated delta with the beneficiary and node wallet', () => {
	const r = decodeGuardianEvent(
		log(
			[topic(SIG.allocated), uintTopic(284n), addrTopic(BEN)],
			coder.encode(['string', 'address'], ['10.0.0.1', NODE_WALLET])
		)
	)
	assert.equal(r.ok, true)
	if (!r.ok) return
	assert.equal(r.delta.kind, 'allocated')
	assert.deepEqual(r.delta.guardianIds, [284n])
	assert.equal(r.delta.fields.beneficiary, BEN.toLowerCase())
	assert.equal(r.delta.fields.nodeWallet, NODE_WALLET)
	assert.equal(r.delta.fields.ip, '10.0.0.1')
	assert.deepEqual(r.delta.pubkeys, [])
})

test('NodeValidatorRegistered decodes the pubkey and checks it against pubkeyHash', () => {
	const r = decodeGuardianEvent(
		log([topic(SIG.registered), uintTopic(284n), addrTopic(BEN), PKH], coder.encode(['bytes'], [PK]))
	)
	assert.equal(r.ok, true)
	if (!r.ok) return
	assert.equal(r.delta.kind, 'registered')
	assert.deepEqual(r.delta.guardianIds, [284n])
	assert.deepEqual(r.delta.pubkeys, [PK.toLowerCase()])
	assert.equal(r.delta.fields.pubkeyHash, PKH)
})

test('NodeValidatorRegistered with a pubkey that does not hash to pubkeyHash is malformed, not accepted', () => {
	const other = '0x' + '6b'.repeat(48)
	const r = decodeGuardianEvent(
		log([topic(SIG.registered), uintTopic(284n), addrTopic(BEN), PKH], coder.encode(['bytes'], [other]))
	)
	assert.deepEqual(r.ok, false)
	if (r.ok) return
	assert.equal(r.reason, 'log_malformed')
})

test('NodeValidatorRegistered with a 47-byte pubkey is malformed', () => {
	const short = '0x' + '5a'.repeat(47)
	const r = decodeGuardianEvent(
		log([topic(SIG.registered), uintTopic(284n), addrTopic(BEN), keccak256(short)], coder.encode(['bytes'], [short]))
	)
	assert.equal(r.ok, false)
	if (r.ok) return
	assert.equal(r.reason, 'log_malformed')
})

test('NodeValidatorExited from the VDR (requestFullExit) has the beneficiary indexed, so 4 topics', () => {
	const r = decodeGuardianEvent(log([topic(SIG.exited), uintTopic(284n), PKH, addrTopic(BEN)], '0x'))
	assert.equal(r.ok, true)
	if (!r.ok) return
	assert.equal(r.delta.kind, 'exited')
	assert.equal(r.delta.exitLayout, 'vdr_full_exit')
	assert.equal(r.delta.fields.withdrawalBeneficiary, BEN.toLowerCase())
})

test('NodeValidatorExited from ValidatorDepositRedeemExitLib has the beneficiary in data, so 3 topics', () => {
	const r = decodeGuardianEvent(log([topic(SIG.exited), uintTopic(284n), PKH], coder.encode(['address'], [BEN])))
	assert.equal(r.ok, true)
	if (!r.ok) return
	assert.equal(r.delta.kind, 'exited')
	assert.equal(r.delta.exitLayout, 'lib_record_exit')
	assert.equal(r.delta.fields.withdrawalBeneficiary, BEN.toLowerCase())
	assert.deepEqual(r.delta.guardianIds, [284n])
})

test('NodeValidatorExited with a topic count that matches neither layout is an explicit decode failure', () => {
	const r = decodeGuardianEvent(log([topic(SIG.exited), uintTopic(284n)], '0x'))
	assert.equal(r.ok, false)
	if (r.ok) return
	assert.equal(r.reason, 'decode_failed')
})

test('NodesTransferred decodes every guardian id in the array', () => {
	const r = decodeGuardianEvent(
		log([topic(SIG.transferred), addrTopic(BEN), addrTopic(OTHER)], coder.encode(['uint256[]'], [[284n, 285n, 300n]]))
	)
	assert.equal(r.ok, true)
	if (!r.ok) return
	assert.equal(r.delta.kind, 'transferred')
	assert.deepEqual(r.delta.guardianIds, [284n, 285n, 300n])
	assert.equal(r.delta.fields.fromBeneficiary, BEN.toLowerCase())
	assert.equal(r.delta.fields.toBeneficiary, OTHER)
})

test('NodesTransferred with an empty array is malformed', () => {
	const r = decodeGuardianEvent(log([topic(SIG.transferred), addrTopic(BEN), addrTopic(OTHER)], coder.encode(['uint256[]'], [[]])))
	assert.equal(r.ok, false)
	if (r.ok) return
	assert.equal(r.reason, 'log_malformed')
})

test('NodeValidatorBeneficiaryUpdated decodes the guardian id and the pubkeyHash', () => {
	const r = decodeGuardianEvent(
		log([topic(SIG.beneficiaryUpdated), uintTopic(284n), PKH, addrTopic(BEN)], coder.encode(['address'], [OTHER]))
	)
	assert.equal(r.ok, true)
	if (!r.ok) return
	assert.equal(r.delta.kind, 'beneficiaryUpdated')
	assert.deepEqual(r.delta.guardianIds, [284n])
	assert.equal(r.delta.fields.fromBeneficiary, BEN.toLowerCase())
	assert.equal(r.delta.fields.toBeneficiary, OTHER)
})

test('GuardianNodeReleased decodes the from beneficiary and clears nothing else', () => {
	const r = decodeGuardianEvent(
		log([topic(SIG.released), uintTopic(284n), addrTopic(BEN)], coder.encode(['string', 'address'], ['10.0.0.1', NODE_WALLET]))
	)
	assert.equal(r.ok, true)
	if (!r.ok) return
	assert.equal(r.delta.kind, 'released')
	assert.deepEqual(r.delta.guardianIds, [284n])
	assert.equal(r.delta.fields.fromBeneficiary, BEN.toLowerCase())
	assert.equal(r.delta.fields.nodeWallet, NODE_WALLET)
})

test('an unknown topic is an explicit unknown_topic failure, never skipped', () => {
	const transferErc20 = topic('Transfer(address,address,uint256)')
	const r = decodeGuardianEvent(log([transferErc20, addrTopic(BEN), addrTopic(OTHER)], coder.encode(['uint256'], [1n])))
	assert.equal(r.ok, false)
	if (r.ok) return
	assert.equal(r.reason, 'unknown_topic')
})

test('a known topic with damaged data is an explicit decode_failed', () => {
	const r = decodeGuardianEvent(log([topic(SIG.allocated), uintTopic(284n), addrTopic(BEN)], '0x1234'))
	assert.equal(r.ok, false)
	if (r.ok) return
	assert.equal(r.reason, 'decode_failed')
})

test('a log with a malformed address or block hash is log_malformed before any decode', () => {
	const bad = decodeGuardianEvent(log([topic(SIG.released), uintTopic(1n), addrTopic(BEN)], '0x', { address: '0x1234' }))
	assert.equal(bad.ok, false)
	if (bad.ok) return
	assert.equal(bad.reason, 'log_malformed')
	const badHash = decodeGuardianEvent(log([topic(SIG.released), uintTopic(1n), addrTopic(BEN)], '0x', { blockHash: '0x12' }))
	assert.equal(badHash.ok, false)
})
