import { Interface, toQuantity, type JsonRpcProvider } from 'ethers'
import { denied, ErrorCode, SignerError } from './errors'
import { matchesRuntime } from './runtimeCode'

export const PM_VDR_UPGRADE_OPERATION = 'vdr-proxy-upgrade-d3323654'
export const VDR_PROXY = '0xc71e246DD78B37C2fABc905D340932F28F503433'
export const VDR_PREVIOUS_IMPLEMENTATION = '0x6eea3683b603B66E79e02FaBfaCE166ec596fFc3'
export const VDR_NEXT_IMPLEMENTATION = '0xE1b8c90F33516cc73329832A0cea35a6534c1dCD'
export const VDR_UPGRADE_CALLDATA_SHA256 = '2b63892c8e1f327d118016921a8e36f934b1cf7814e0856ba4093da41dd30a0c'
const IMPLEMENTATION_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'
const OLD_REWARD_LIB = '0xC40126892fEb9E52f49Fb46BB75C518E70B790f5'
const NEW_REWARD_LIB = '0x618Bc02d5232e85fAfce64596d414Ccf3CB39f62'

const VDR = new Interface([
	'function upgradeToAndCall(address newImplementation, bytes data) payable',
	'function admins(address account) view returns (bool)',
	'function proxiableUUID() view returns (bytes32)',
])
export const VDR_UPGRADE_CALLDATA = VDR.encodeFunctionData('upgradeToAndCall', [VDR_NEXT_IMPLEMENTATION, '0x'])

export const FINALIZED_VDR_UPGRADE = {
	nonce: 12,
	hash: '0xd47c2e8db0d866d750a3e9b52ad5dd8c37403bfbc91e5e82770d18e79b9b0dda',
	address: VDR_NEXT_IMPLEMENTATION,
	blockNumber: 2423533,
	blockHash: '0x62b8e3223ed2f93f1aef3deee1969bc7bb7e8f1676c7c473f6b20f3edfccede8',
} as const

export const FINALIZED_VDR_IMPLEMENTATION = {
	nonce: 11,
	hash: '0xa45c9226019010cf9e03af15e41951a500a3ca4818c18204776cf47bfd54882d',
	address: VDR_NEXT_IMPLEMENTATION,
	blockNumber: 2422938,
	blockHash: '0x11716b0d1ef85afc5660916ce3db24f1f470a074e1e1a872b9c5c9409e1d1fec',
	codeBytes: 24437,
	codeSha256: '502af205fe5a02da7863bdd6e38ffc1106a26a218787436785047334d58b80ec',
} as const

/** A pinned latest block is the necessary pre-sign check, not an on-chain old-slot CAS. */
export async function requireLiveVdrUpgrade(provider: JsonRpcProvider, pm: string): Promise<void> {
	const routes = [
		[VDR_PROXY, 163, 'f6e16d138972352c3119caabb2d92144a810cb30d3a031830024a3855b6d0044'],
		[VDR_PREVIOUS_IMPLEMENTATION, 24562, 'ea623dfb917f29deb258ea72b58eacec03f9db814b4be759f3e93939ab3f9e27'],
		[VDR_NEXT_IMPLEMENTATION, FINALIZED_VDR_IMPLEMENTATION.codeBytes, FINALIZED_VDR_IMPLEMENTATION.codeSha256],
		[OLD_REWARD_LIB, 1526, '3f7fbb9a34ad137dddae16985676fa1eea22a91809c2fd96f3498e0a7e4b5d6b'],
		[NEW_REWARD_LIB, 3158, 'f4699c1ce109b3f08235d59c7b3d540ed7202ab3ef863f7d308459369208ff63'],
	] as const
	let matches: boolean
	try {
		const head = await provider.getBlock('latest')
		if (!head?.hash || !/^0x[0-9a-f]{64}$/.test(head.hash) || !Number.isSafeInteger(head.number) || head.number <= 0) {
			throw new Error('canonical upgrade preflight unavailable')
		}
		const blockTag = toQuantity(head.number)
		const [slot, role, uuid, simulation, code] = await Promise.all([
			provider.getStorage(VDR_PROXY, IMPLEMENTATION_SLOT, head.number),
			provider.send('eth_call', [{ to: VDR_PROXY, data: VDR.encodeFunctionData('admins', [pm]) }, blockTag]),
			provider.send('eth_call', [{ to: VDR_NEXT_IMPLEMENTATION, data: VDR.encodeFunctionData('proxiableUUID') }, blockTag]),
			provider.send('eth_call', [{ from: pm, to: VDR_PROXY, value: '0x0', data: VDR_UPGRADE_CALLDATA }, blockTag]),
			Promise.all(routes.map(([address]) => provider.getCode(address, head.number))),
		])
		const again = await provider.getBlock(head.number)
		matches = again?.hash === head.hash && again.number === head.number &&
			slot === '0x' + VDR_PREVIOUS_IMPLEMENTATION.slice(2).toLowerCase().padStart(64, '0') &&
			role === '0x' + '1'.padStart(64, '0') && uuid === IMPLEMENTATION_SLOT && simulation === '0x' &&
			routes.every(([, length, sha], i) => matchesRuntime(code[i], length, sha))
	} catch {
		throw new SignerError(ErrorCode.UPSTREAM, 'live VDR upgrade slot, roles, simulation or runtime is unavailable')
	}
	if (!matches) throw denied('live VDR upgrade differs from its approved preflight')
}
