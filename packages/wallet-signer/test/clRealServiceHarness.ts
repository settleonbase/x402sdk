import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Server } from 'node:net'
import { chmodSync, chownSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { randomBytes, randomUUID, generateKeyPairSync, sign, X509Certificate } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AbiCoder, Interface, Transaction, keccak256 } from 'ethers'
import { initializeClAdmission } from '../src/clAdmission'
import { createGuardedClIngress, CL_PAYMENT_PATH } from '../src/clPaymentIngress'
import { loadConfig } from '../src/config'
import { HdRoot, mnemonicToEntropyBytes, newMnemonic } from '../src/hd'
import { Keyring } from '../src/keyring'
import { addArray, emptyRegistry, saveRegistry, signRegistry } from '../src/registry'
import { startRpcServers } from '../src/rpcServer'
import { SignerService } from '../src/service'
import { createVaultJson } from '../src/vault'

export const REAL_CL_CLIENT = 'vdr-payout'
export const REAL_CL_ARRAY = 'beamio_vdr_payout'
export const REAL_CL_CHAIN = 224422
export const REAL_CL_CONTRACT = '0xc71e246DD78B37C2fABc905D340932F28F503433'
export const REAL_CL_PASSWORD = 'real-cl-harness-password'
const DEAD = '0x000000000000000000000000000000000000dead'
const VDR = new Interface([
	'function admins(address) view returns (bool)',
	'function redeemAdmins(address) view returns (bool)',
	'function addAdmin(address)',
	'function addRedeemAdmin(address)',
	'event AdminAdded(address indexed account)',
	'event RedeemAdminAdded(address indexed account)',
])
const GUARDED = new Interface(['function settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])'])
const HIGH_BALANCE = 1000n * 10n ** 18n
const BLOCK_HASH = '0x' + '22'.repeat(32)
const GENERATION = randomBytes(16).toString('hex')

type Receipt = {
	hash: string; transactionHash: string; transactionIndex: string; blockHash: string; blockNumber: string
	from: string; to: string; cumulativeGasUsed: string; gasUsed: string; effectiveGasPrice: string; contractAddress: null
	logs: Array<{ address: string; topics: string[]; data: string; blockNumber: string; transactionHash: string; transactionIndex: string; blockHash: string; logIndex: string; removed: false }>
	logsBloom: string; status: string; type: string
}

type RpcFixture = {
	url: string
	funded: Set<string>
	admins: Set<string>
	redeemAdmins: Set<string>
	transactions: Array<{ hash: string; to: string; data: string }>
	settlementEstimateStarted: Promise<void>
	releaseSettlementEstimate(): void
	roleReadFailureCount(): number
	enableRoleReads(): void
	close(): Promise<void>
}

export type RealClHarnessOptions = {
	failInitialRoleReads?: boolean
	pmGrantAdminTargets?: string[]
	pmGrantState?: Record<string, { status: string; idempotencyKey?: string; pmAddress?: string; at?: string }>
	gasKeeperState?: unknown
}

function block(number: string | number) {
	const value = typeof number === 'number' ? number : number === 'finalized' || number === 'latest' ? 16 : Number(BigInt(number))
	return {
		hash: BLOCK_HASH, parentHash: '0x' + '11'.repeat(32), number: '0x' + value.toString(16), timestamp: '0x65',
		nonce: '0x0000000000000000', difficulty: '0x0', gasLimit: '0x1c9c380', gasUsed: '0x0',
		miner: '0x' + '00'.repeat(20), extraData: '0x', baseFeePerGas: '0x1', transactions: [],
	}
}

async function startRpc(funded: Set<string>, admins: Set<string>, redeemAdmins: Set<string>, failInitialRoleReads = false): Promise<RpcFixture> {
	const nonces = new Map<string, number>()
	const receipts = new Map<string, Receipt>()
	const transactions: RpcFixture['transactions'] = []
	let roleReadsAvailable = !failInitialRoleReads
	let roleReadFailures = 0
	let releaseSettlementEstimate!: () => void
	const settlementEstimateHold = new Promise<void>((resolve) => { releaseSettlementEstimate = resolve })
	let signalSettlementEstimate!: () => void
	const settlementEstimateStarted = new Promise<void>((resolve) => { signalSettlementEstimate = resolve })
	const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = []
		req.on('data', (chunk: Buffer) => chunks.push(chunk))
		req.on('end', async () => {
			const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params?: unknown[] }
			const params = message.params ?? []
			let result: unknown = null
			try {
				switch (message.method) {
					case 'eth_chainId': result = '0x36ca6'; break
					case 'eth_blockNumber': result = '0x10'; break
					case 'eth_gasPrice': case 'eth_maxPriorityFeePerGas': result = '0x989680'; break
					case 'eth_feeHistory': result = { oldestBlock: '0x10', baseFeePerGas: ['0x1', '0x1'], gasUsedRatio: [0], reward: [['0x989680']] }; break
					case 'eth_getBlockByNumber': result = block(params[0] as string | number); break
					case 'eth_getBalance': result = funded.has(String(params[0]).toLowerCase()) ? '0x3635c9adc5dea00000' : '0x0'; break
					case 'eth_getCode': result = '0x'; break
					case 'eth_getTransactionCount': result = '0x' + (nonces.get(String(params[0]).toLowerCase()) ?? 0).toString(16); break
					case 'eth_call': {
						const call = params[0] as { data?: string }
						const data = call.data ?? '0x'
						const roleSelectors = new Set([VDR.getFunction('admins')!.selector, VDR.getFunction('redeemAdmins')!.selector].map((item) => item.toLowerCase()))
						if (!roleReadsAvailable && roleSelectors.has(data.slice(0, 10).toLowerCase())) {
							roleReadFailures++
							throw new Error('transient mock role read failure')
						}
						try {
							const decoded = VDR.parseTransaction({ data })
							if (decoded?.name === 'admins') result = VDR.encodeFunctionResult('admins', [admins.has(String(decoded.args[0]).toLowerCase())])
							else if (decoded?.name === 'redeemAdmins') result = VDR.encodeFunctionResult('redeemAdmins', [redeemAdmins.has(String(decoded.args[0]).toLowerCase())])
							else result = '0x'
						} catch { result = '0x' }
						break
					}
					case 'eth_estimateGas': {
						const call = params[0] as { data?: string }
						const selector = (call.data ?? '0x').slice(0, 10).toLowerCase()
						const adminSelectors = new Set([VDR.getFunction('addAdmin')!.selector, VDR.getFunction('addRedeemAdmin')!.selector].map((item) => item.toLowerCase()))
						if (selector === GUARDED.getFunction('settleNodeRewardsGuarded')!.selector.toLowerCase()) {
							signalSettlementEstimate()
							await settlementEstimateHold
						}
						result = adminSelectors.has(selector) ? '0x15f90' : '0x7a120'
						break
					}
					case 'eth_sendRawTransaction': {
						const raw = String(params[0])
						const tx = Transaction.from(raw)
						const hash = keccak256(raw)
						const from = tx.from?.toLowerCase() ?? ''
						if (from) nonces.set(from, Math.max(nonces.get(from) ?? 0, Number(tx.nonce) + 1))
						const to = tx.to?.toLowerCase() ?? ''
						const data = tx.data ?? '0x'
						transactions.push({ hash, to, data })
						let logs: Receipt['logs'] = []
						if (to === REAL_CL_CONTRACT.toLowerCase()) {
							try {
								const call = VDR.parseTransaction({ data })
								if (call?.name === 'addAdmin') {
									const target = String(call.args[0]).toLowerCase(); admins.add(target); funded.add(target)
									const encoded = VDR.encodeEventLog(VDR.getEvent('AdminAdded')!, [target])
									logs = [{ address: REAL_CL_CONTRACT, topics: encoded.topics, data: encoded.data, blockNumber: '0x10', transactionHash: hash, transactionIndex: '0x0', blockHash: BLOCK_HASH, logIndex: '0x0', removed: false }]
								} else if (call?.name === 'addRedeemAdmin') {
									const target = String(call.args[0]).toLowerCase(); redeemAdmins.add(target); funded.add(target)
									const encoded = VDR.encodeEventLog(VDR.getEvent('RedeemAdminAdded')!, [target])
									logs = [{ address: REAL_CL_CONTRACT, topics: encoded.topics, data: encoded.data, blockNumber: '0x10', transactionHash: hash, transactionIndex: '0x0', blockHash: BLOCK_HASH, logIndex: '0x0', removed: false }]
								}
							} catch { /* ordinary CL settlement calldata has no grant event */ }
						} else if (to) funded.add(to)
						const receipt: Receipt = {
							hash, transactionHash: hash, transactionIndex: '0x0', blockHash: BLOCK_HASH, blockNumber: '0x10',
							from: tx.from ?? '0x' + '00'.repeat(20), to: tx.to ?? REAL_CL_CONTRACT, cumulativeGasUsed: '0x7a120', gasUsed: '0x7a120', effectiveGasPrice: '0x989680',
							contractAddress: null, logs, logsBloom: '0x' + '00'.repeat(256), status: '0x1', type: '0x2',
						}
						receipts.set(hash.toLowerCase(), receipt)
						result = hash
						break
					}
					case 'eth_getTransactionReceipt': result = receipts.get(String(params[0]).toLowerCase()) ?? null; break
					case 'eth_getTransactionByHash': result = null; break
					default: result = null
				}
			} catch (error) {
				res.writeHead(200, { 'content-type': 'application/json' })
				res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: (error as Error).message } }))
				return
			}
			const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result })
			res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
			res.end(body)
		})
	})
	await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', () => resolve()).once('error', reject))
	const address = server.address()
	if (!address || typeof address === 'string') throw new Error('mock RPC failed to bind')
	return { url: `http://127.0.0.1:${address.port}`, funded, admins, redeemAdmins, transactions,
		settlementEstimateStarted, releaseSettlementEstimate,
		roleReadFailureCount: () => roleReadFailures,
		enableRoleReads: () => { roleReadsAvailable = true },
		close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

const LIVE_WRITER = `import fcntl,json,os,select,socket,sys
lease,path,generation=sys.argv[1:]
fd=os.open(lease,os.O_RDONLY); fcntl.flock(fd,fcntl.LOCK_EX)
boot=open('/proc/sys/kernel/random/boot_id').read().strip().lower()
stxt=open('/proc/self/stat').read(); start=stxt[stxt.rindex(')')+2:].split()[19]
st=os.stat(lease)
identity={'pid':os.getpid(),'uid':os.getuid(),'bootId':boot,'startTicks':start,'generation':generation,
 'lockDev':st.st_dev,'lockIno':st.st_ino,'witnessDev':st.st_dev,'witnessIno':st.st_ino}
srv=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM); srv.bind(path); os.chmod(path,0o620); srv.listen(8); srv.settimeout(.2)
print(json.dumps(identity),flush=True)
while True:
 r,_,_=select.select([srv,sys.stdin],[],[],.2)
 if sys.stdin in r:
  if sys.stdin.readline().strip()=='stop': break
 if srv not in r: continue
 try: c,_=srv.accept()
 except socket.timeout: continue
 with c:
  data=b''
  while b'\\n' not in data and len(data)<=2048:
   part=c.recv(512)
   if not part: break
   data+=part
  req=json.loads(data.split(b'\\n',1)[0])
  reply={'v':1,'nonce':req['nonce'],**identity,'live':True}
  c.sendall((json.dumps(reply,separators=(',',':'))+'\\n').encode())
srv.close(); os.close(fd)
`

async function startWriter(lease: string, socketPath: string): Promise<{ child: ChildProcess; identity: Record<string, unknown> }> {
	const child = spawn('/usr/bin/python3', ['-I', '-S', '-c', LIVE_WRITER, lease, socketPath, GENERATION], { stdio: ['pipe', 'pipe', 'pipe'] })
	const identity = await new Promise<Record<string, unknown>>((resolve, reject) => {
		let stdout = ''
		child.stdout!.on('data', (chunk: Buffer) => {
			stdout += chunk.toString('utf8')
			const line = stdout.split('\n')[0]!
			if (line.startsWith('{')) { try { resolve(JSON.parse(line) as Record<string, unknown>) } catch (error) { reject(error) } }
		})
		child.once('error', reject)
		child.once('exit', (code) => reject(new Error(`Claim STOP writer exited before ready: ${code}`)))
	})
	return { child, identity }
}

function tlsIdentity(dir: string) {
	const run = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' })
	const key = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes']
	run('req', '-new', '-x509', ...key, '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '1', '-subj', '/CN=real-cl-test-ca')
	for (const [name, commonName] of [['server', 'localhost'], ['client', 'vdr-payout']]) {
		run('req', '-new', ...key, '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${commonName}`)
		run('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', `${name}.crt`, '-days', '1')
	}
	const signer = generateKeyPairSync('ed25519')
	writeFileSync(join(dir, 'request.pub'), signer.publicKey.export({ type: 'spki', format: 'pem' }))
	const clientCert = readFileSync(join(dir, 'client.crt'))
	const tls = { key: join(dir, 'server.key'), cert: join(dir, 'server.crt'), ca: readFileSync(join(dir, 'ca.crt')),
		clientKey: readFileSync(join(dir, 'client.key')), clientCert, fingerprint: new X509Certificate(clientCert).fingerprint256.replaceAll(':', '').toLowerCase() }
	return { tls, signer: signer.privateKey }
}

async function reservePort(): Promise<number> {
	const server = createHttpServer()
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const address = server.address()
	if (!address || typeof address === 'string') throw new Error('failed to reserve loopback port')
	await new Promise<void>((resolve) => server.close(() => resolve()))
	return address.port
}

export type RealClServiceHarness = {
	dir: string
	svc: SignerService
	rpc: RpcFixture
	port: number
	socketPath: string
	servers: Server[]
	tls: ReturnType<typeof tlsIdentity>['tls']
	signer: ReturnType<typeof tlsIdentity>['signer']
	close(): Promise<void>
}

export const REAL_REDEEM_ADMIN_SELECTOR = VDR.getFunction('addRedeemAdmin')!.selector.toLowerCase()

export async function startRealClServiceHarness(options: RealClHarnessOptions = {}): Promise<RealClServiceHarness> {
	if (process.platform !== 'linux' || typeof process.getuid !== 'function' || typeof process.getgid !== 'function') throw new Error('real Claim STOP harness needs Linux')
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'real-cl-service-')))
	const uid = process.getuid()
	const gid = process.getgid()
	const observationDir = join(dir, 'claim-observation')
	mkdirSync(observationDir, { mode: 0o700 })
	const lease = join(observationDir, 'writer.lease')
	const challengeSocket = join(observationDir, 'challenge.sock')
	const projection = join(observationDir, 'stop.json')
	writeFileSync(lease, '', { mode: 0o640 })
	chownSync(dir, uid, gid); chmodSync(dir, 0o700)
	chownSync(observationDir, uid, gid); chmodSync(observationDir, 0o2710)
	chownSync(lease, uid, gid); chmodSync(lease, 0o640)
	const writer = await startWriter(lease, challengeSocket)
	const observation = {
		version: 4, signerControl: { stop: false }, writer: writer.identity,
	}
	writeFileSync(projection, JSON.stringify(observation, null, 2) + '\n', { mode: 0o640 })
	chownSync(projection, uid, gid); chmodSync(projection, 0o640)
	const rpcInitialFunded = new Set<string>()
	const admins = new Set<string>()
	const redeemAdmins = new Set<string>()
	const phrase = newMnemonic()
	const hd = HdRoot.fromEntropy(mnemonicToEntropyBytes(phrase))
	const keyring = new Keyring()
	keyring.load(hd, null)
	const body = addArray(emptyRegistry(keyring.pmAddress, keyring.attestorAddress), hd, REAL_CL_ARRAY, 2, [REAL_CL_CHAIN])
	for (const address of body.arrays.find((array) => array.name === REAL_CL_ARRAY)!.addresses) {
		rpcInitialFunded.add(address.toLowerCase()); admins.add(address.toLowerCase()); redeemAdmins.add(address.toLowerCase())
	}
	rpcInitialFunded.add(keyring.pmAddress.toLowerCase()); admins.add(keyring.pmAddress.toLowerCase()); redeemAdmins.add(keyring.pmAddress.toLowerCase())
	saveRegistry(join(dir, 'registry.json'), signRegistry(keyring, body))
	keyring.wipe(); hd.wipe()
	writeFileSync(join(dir, 'vault.json'), await createVaultJson(mnemonicToEntropyBytes(phrase), REAL_CL_PASSWORD, 2 ** 12), { mode: 0o600 })
	writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, clients: { [REAL_CL_CLIENT]: { arrays: { [REAL_CL_ARRAY]: {
		chains: [REAL_CL_CHAIN], maxInflightPerKey: 8, maxGasPriceGwei: { [String(REAL_CL_CHAIN)]: 0.03 },
		allow: [{ to: REAL_CL_CONTRACT, selectors: ['settleNodeRewardsGuarded(uint256[],uint256[],bytes32[],address[])'],
			maxValueWei: '0', maxGas: 500000, equalArrays: [0, 1, 2, 3], args: {
				'0': { minItems: 1, maxItems: 3 }, '1': { minItems: 1, maxItems: 3 }, '2': { minItems: 1, maxItems: 3 }, '3': { minItems: 1, maxItems: 3 },
			} }, { to: REAL_CL_CONTRACT, selectors: ['withdrawNativeBatch(address[],uint256[])'],
			maxValueWei: '0', maxGas: 1000000, equalArrays: [0, 1], args: {
				'0': { minItems: 1, maxItems: 50 }, '1': { minItems: 1, maxItems: 50 },
			} }],
	} } } } }))
	const ledgerId = randomBytes(16).toString('hex')
	const ledgerInstanceId = initializeClAdmission(dir, { ledgerId })
	const rpc = await startRpc(rpcInitialFunded, admins, redeemAdmins, options.failInitialRoleReads)
	if (options.pmGrantState) writeFileSync(join(dir, 'pm-grant-admin.json'), JSON.stringify(options.pmGrantState))
	if (options.gasKeeperState !== undefined) writeFileSync(join(dir, 'gaskeeper-state.json'), JSON.stringify(options.gasKeeperState))
	const socketPath = join(dir, 'vdr-payout.sock')
	const port = await reservePort()
	const tlsIdentityResult = tlsIdentity(dir)
	const tlsFiles = { key: tlsIdentityResult.tls.key, cert: tlsIdentityResult.tls.cert, ca: join(dir, 'ca.crt'),
		clientCertSha256: tlsIdentityResult.tls.fingerprint, requestPublicKey: join(dir, 'request.pub') }
	const ingress = createGuardedClIngress({ ...tlsFiles, port })
	writeFileSync(join(dir, 'config.json'), JSON.stringify({
		dataDir: dir, logDir: dir, adminSocket: join(dir, 'admin.sock'), policyFile: join(dir, 'policy.json'),
		chains: { [String(REAL_CL_CHAIN)]: { rpcUrls: [rpc.url] } },
		gasKeeper: { enabled: false, refusedOwners: [DEAD], intervalMs: 60000, chains: {} },
		pmGrantAdmin: { enabled: true, targets: options.pmGrantAdminTargets ?? [], denyAddresses: [DEAD], maxGasPriceWei: '30000000' },
		clScopeStop: true,
		clWithdrawBatch: true,
		clAdmission: { ledgerId, ledgerInstanceId },
		clSignerPool: { clusterTopUp: true, client: REAL_CL_CLIENT, keyArray: REAL_CL_ARRAY, contract: REAL_CL_CONTRACT,
			minWallets: 10, maxWallets: 10, growAtPending: 2, minGasBalanceWei: '1', maxGrantGasPriceWei: '30000000',
			expansion: { mode: 'auto', cooldownMs: 0 } },
		claimStopObservation: { client: REAL_CL_CLIENT, array: REAL_CL_ARRAY, chainId: REAL_CL_CHAIN,
			projectionFile: projection, writerLeaseFile: lease, challengeSocket, expectedUid: uid, expectedGid: gid },
	}), { mode: 0o600 })
	const svc = new SignerService(loadConfig(join(dir, 'config.json')), undefined, ingress)
	const servers = startRpcServers(svc, { clPaymentTls: { ...tlsFiles, port }, unix: [{ client: REAL_CL_CLIENT, path: socketPath, mode: 0o600 }] }, undefined, { deferClListeners: true })
	svc.start()
	await svc.unlock(REAL_CL_PASSWORD)
	let closed = false
	return {
		dir, svc, rpc, port, socketPath, servers,
		tls: { ...tlsIdentityResult.tls, ca: readFileSync(join(dir, 'ca.crt')) },
		signer: tlsIdentityResult.signer,
		async close() {
			if (closed) return
			closed = true
			for (const server of servers) if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
			svc.stop()
			writer.child.stdin?.write('stop\n')
			if (writer.child.exitCode === null) await new Promise<void>((resolve) => writer.child.once('exit', () => resolve()))
			await rpc.close()
			await new Promise<void>((resolve) => setTimeout(resolve, 5_000))
			rmSync(dir, { recursive: true, force: true })
		},
	}
}

export function realSettlementRequest() {
	const source = { blockNumber: 1234, withdrawalIndex: 3, beneficiary: '0x0000000000000000000000000000000000000042' }
	const event = keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [source.blockNumber, source.withdrawalIndex]))
	const data = GUARDED.encodeFunctionData('settleNodeRewardsGuarded', [[7n], [1n], [event], [source.beneficiary]])
	return {
		admissionVersion: 'cl-job-v1', keyArray: REAL_CL_ARRAY, chainId: REAL_CL_CHAIN, to: REAL_CL_CONTRACT,
		data, value: '0', idempotencyKey: `vdr-settle:${keccak256(data)}`, clSourceRows: [source],
	}
}

export function signedHeaders(h: RealClServiceHarness, body: string) {
	const time = String(Date.now())
	const nonce = randomBytes(24).toString('hex')
	const generation = h.svc.clRpcAdmissionGeneration()
	if (!generation) throw new Error('real CL admission generation is not open')
	const prefix = ['conet-cl-request-v1', 'POST', CL_PAYMENT_PATH, generation, time, nonce, ''].join('\n')
	return {
		'x-conet-cl-generation': generation, 'x-conet-cl-time': time, 'x-conet-cl-nonce': nonce,
		'x-conet-cl-signature': sign(null, Buffer.from(prefix + body), h.signer).toString('base64url'),
	}
}
