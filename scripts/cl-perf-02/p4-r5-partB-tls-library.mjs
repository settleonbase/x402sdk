// CL-PERF-02 P4 part B (PM-02 round 4): real TLS ingress in a separate signer process, a 500k-row library, four groups.
//
// Usage:
//   node p4-r5-partB-tls-library.mjs <newWalletSignerDist> <endpointBuild> <workDir> <out.json> [--smoke]
//   newWalletSignerDist: packages/wallet-signer tsc output (contains src/clAdmission.js).
//   endpointBuild:       root tsc output (contains endpoint/*.js), used by the CL side.
//   workDir:             a short scratch path (unix socket paths are limited to about 100 characters).
//   --smoke:             5,000 library rows and 2 blocks per group. It checks that the fixture runs end to end; its numbers are not evidence.
//
// Processes:
//   parent  = the CL side: createBlockLines, planBlockBatches, createBlockSender, sendClJobPaymentVia, offerClWithdrawVia,
//             sendAuthenticatedClPayment (all real). The judge and beneficiary reads are synthetic (no chain).
//   signer  = a child process: the real TLS ingress (createGuardedClIngress, startRpcServers), the real ClAdmission database,
//             the real ClOfferWaiters, the real challengeReporter, and an in-process wallet queue.
//             The withdraw lane's TxManager journal is not part of ClAdmission. The signer keeps an in-process record per
//             withdraw key instead, with the same wallets and the same 1200 ms. Its numbers say so.
//   writer  = a child process that answers challenges with its own pid and uid (as in part A).
//
// Hard assertions (any failure exits 1): per group, every settlement batch and every withdraw batch settled; the follow pointer
// reaches the last block; zero duplicate payments per event key and per withdraw key (counted in the signer); zero python spawns on the
// request path; the peak blocks in flight is at most the group's slots and at most 6; no unhandled error; no TLS fault.
// Reported only: per-block latency p50 and p95, throughput, challenge time, event loop delay.

import cpDefault, { execFileSync, fork } from 'node:child_process'
import { syncBuiltinESMExports, createRequire } from 'node:module'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { generateKeyPairSync, X509Certificate } from 'node:crypto'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const SELF = fileURLToPath(import.meta.url)
const argv = process.argv.slice(2)

const CONTRACT = '0xc71e246dd78b37c2fabc905d340932f28f503433'
const CHAIN_ID = 224422
const KEY_ARRAY = 'cl-partb-key'
const POOL = '0x' + '22'.repeat(20)
const PROJECT = '0x' + '33'.repeat(20)
const LEDGER_ID = 'a'.repeat(32)
const GENERATION = '2e4c580d-313f-49ac-82ce-8b1937761a28'
const WITHDRAW_VERSION = 'cl-withdraw-v1'
const CL_JOB_VERSION = 'cl-job-v1'
const LIB_BASE = 2100000 // library blocks; all below 2145387
const FIRST = 2811210 // live blocks; above the follow start floor
const CATCHUP_END = 2145387 // the catch-up line is finished: its pointer sits on the last block it may take
const LIB_PER_PARENT = 29
const ROWS_PER_BLOCK = 20
const WITHDRAW_MS = 1200
const BLOCK_HASH = '0x' + 'bb'.repeat(32)
const GROUPS = [
	{ wallets: 24, slots: 4 }, { wallets: 32, slots: 4 }, { wallets: 24, slots: 6 }, { wallets: 32, slots: 6 },
]
const WRITER_CONSTANTS = {
	bootId: '11111111-2222-3333-4444-555555555555', startTicks: '1', generation: 'a'.repeat(32),
	lockDev: 1, lockIno: 2, witnessDev: 3, witnessIno: 4,
}

if (argv[0] === '--writer') runWriter(argv[1])
else if (argv[0] === '--signer') runSigner(argv[1]).catch((e) => { process.send?.({ type: 'fatal', error: String(e?.stack ?? e) }); process.exit(1) })
else runParent().catch((e) => { console.error('partB fatal:', e?.stack ?? e); process.exit(1) })

// ---------------------------------------------------------------- writer child
function runWriter(socketPath) {
	const { createServer: createUnixServer } = { createServer }
	const identity = { ...WRITER_CONSTANTS, pid: process.pid, uid: process.getuid?.() ?? 0 }
	const server = createUnixServer((socket) => {
		let data = ''
		socket.setEncoding('utf8')
		socket.on('error', () => undefined)
		socket.on('data', (chunk) => {
			data += chunk
			if (!data.includes('\n')) return
			const challenge = JSON.parse(data.slice(0, data.indexOf('\n')))
			socket.end(JSON.stringify({ v: 1, nonce: challenge.nonce, ...identity, live: true }) + '\n')
		})
	})
	server.listen(socketPath, () => process.stdout.write(`READY ${process.pid}\n`))
	process.on('SIGTERM', () => { server.close(); process.exit(0) })
}

// ---------------------------------------------------------------- signer child
async function runSigner(cfgPath) {
	const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
	// Count python helper spawns on the mutable CJS export, then re-sync the ESM named exports (as part A).
	let pythonSpawns = 0
	const realSpawn = cpDefault.spawn
	cpDefault.spawn = (command, ...rest) => {
		if (command === '/usr/bin/python3') pythonSpawns++
		return realSpawn(command, ...rest)
	}
	syncBuiltinESMExports()

	const dist = (name) => import(pathToFileURL(path.join(cfg.newDist, 'src', name + '.js')).href)
	const [adm, peer, claim, ingress, rpc, waitersMod] = await Promise.all([
		dist('clAdmission'), dist('claimPeerCheck'), dist('claimStopObservation'), dist('clPaymentIngress'), dist('rpcServer'), dist('clOfferWaiters'),
	])
	const wbatch = await import(pathToFileURL(path.join(cfg.endpointBuild, 'endpoint', 'clWithdrawBatch.js')).href)
	const ethers = createRequire(path.join(cfg.newDist, '..', 'package.json'))('ethers')
	const iface = new ethers.Interface(['event NodeRewardSettled(uint256 indexed guardianId,address indexed beneficiary,uint256 amount,bytes32 indexed eventKey)'])
	const { getAddress, keccak256 } = ethers

	const stats = { accepted: 0, errors: [], challengeMs: [], paidEvents: new Map(), paidWithdraw: new Map(), unhandled: 0 }
	process.on('unhandledRejection', (e) => { stats.unhandled++; stats.errors.push('unhandled: ' + String(e)) })
	const bump = (map, key) => map.set(key, (map.get(key) ?? 0) + 1)

	peer.startClaimPeerCheck()
	await peer.waitClaimPeerCheckReady(2000)
	const startupSpawns = pythonSpawns

	const ledger = new adm.ClAdmission(cfg.groupDir, { ledgerId: cfg.ledgerId, ledgerInstanceId: cfg.ledgerInstanceId })
	const waiters = new waitersMod.ClOfferWaiters(64)
	const freeWallets = [...cfg.wallets]
	const nonces = new Map(cfg.wallets.map((w) => [w, 0]))
	const withdrawQueue = []
	const withdrawRecords = new Map() // client\nkey -> { fingerprint, settled }
	let halted = false

	const challenge = async () => {
		const t = performance.now()
		await claim.challengeReporter(cfg.writerSock, cfg.writerIdentity, cfg.expectedGid)
		stats.challengeMs.push(performance.now() - t)
	}

	const finish = (wallet, n, hash, job) => {
		try {
			if (job.kind === 'settle') {
				const child = job.child
				const payees = ledger.childPayees(child)
				const sources = child.call.sources.map((s) => s.beneficiary)
				const data = adm.clChildCalldata(child.call.data, child.indexes, sources)
				const logs = payees.map((p) => ({
					address: child.call.to,
					...iface.encodeEventLog('NodeRewardSettled', [p.guardianId, p.beneficiary, p.amount, p.eventKey]),
					transactionHash: hash, blockNumber: 200, blockHash: BLOCK_HASH,
				}))
				const rows = ledger.recordChildReceipt(child, wallet, n, hash, child.call.to, data, logs, { hash, blockNumber: 200, blockHash: BLOCK_HASH })
				if (rows.length !== payees.length || rows.some((r) => r.result !== 'PAID')) stats.errors.push(`receipt not all PAID for ${child.paymentKey}`)
				for (const r of rows) if (r.result === 'PAID') bump(stats.paidEvents, r.eventKey)
				waiters.wake(child.client + '\n' + child.paymentKey)
			} else {
				bump(stats.paidWithdraw, job.key)
				withdrawRecords.get(job.recordKey).settled = true
				waiters.wake(job.recordKey)
			}
		} catch (e) {
			stats.errors.push('finish: ' + String(e?.message ?? e))
			halted = true
		}
		freeWallets.push(wallet)
		pump()
	}

	const run = (wallet, job) => {
		const n = nonces.get(wallet) + 1
		nonces.set(wallet, n)
		const hash = keccak256(Buffer.from(`${wallet}:${n}:${job.kind === 'settle' ? job.child.childId : job.key}`))
		if (job.kind === 'settle') {
			try {
				ledger.beginSigning(job.child, wallet, n)
				ledger.recordSigned(job.child, wallet, n, hash)
			} catch (e) {
				stats.errors.push('sign: ' + String(e?.message ?? e))
				halted = true
				freeWallets.push(wallet)
				return
			}
		}
		setTimeout(() => finish(wallet, n, hash, job), cfg.withdrawMs)
	}

	function pump() {
		while (!halted && freeWallets.length > 0) {
			const child = ledger.nextJobs(1)[0]?.job
			let job
			if (child) job = { kind: 'settle', child }
			else if (withdrawQueue.length > 0) job = { kind: 'withdraw', ...withdrawQueue.shift() }
			else return
			run(freeWallets.shift(), job)
		}
	}

	const work = { effect: async (_key, perform) => perform() }
	const denied = (message) => new Error(message)

	const svc = {
		guardedClIngress: ingress.createGuardedClIngress(cfg.tls),
		clListenersReady: () => true,
		clListenerEpoch: () => 1,
		setClListenersReady() {},
		registerClListenerOpener() {},
		clRpcAdmissionGeneration: () => cfg.generation,
		authorizeClient() {},
		audit: { write() {} },
		policy: { client() { return undefined } },
		async withClRpcDelivery(_client, _method, _params, _generation, respond) { return respond(work) },
		async acceptClPayment(client, p, authentication, scope) {
			if (p.admissionVersion === WITHDRAW_VERSION) {
				if (p.keyArray !== cfg.keyArray || Number(p.chainId) !== cfg.chainId || String(p.to).toLowerCase() !== cfg.contract) throw denied('withdraw route mismatch')
				const record = { key: p.idempotencyKey, rows: p.clWithdrawRows.map((r) => ({ block: r.blockNumber, idx: r.withdrawalIndex, to: r.to, amountWei: BigInt(r.amountWei) })) }
				const { fingerprint } = wbatch.withdrawRequest(record, p.keyArray, p.to)
				await challenge()
				// Committed ACK first (real path: the lock is released, then waitClTerminal answers). A replay is answered, never queued twice.
				const recordKey = client + '\n' + p.idempotencyKey
				const known = withdrawRecords.get(recordKey)
				if (known && known.fingerprint !== fingerprint) throw denied('CL withdraw key is already bound to a different request')
				if (!known) {
					withdrawRecords.set(recordKey, { fingerprint, settled: false })
					withdrawQueue.push({ key: p.idempotencyKey, recordKey })
					pump()
				}
				return { admissionVersion: WITHDRAW_VERSION, paymentKey: p.idempotencyKey, requestFingerprint: fingerprint, status: 'ACCEPTED' }
			}
			if (p.admissionVersion !== CL_JOB_VERSION || !authentication) throw denied('unified CL admission is unavailable')
			if (String(p.to).toLowerCase() !== cfg.contract || p.keyArray !== cfg.keyArray || Number(p.chainId) !== cfg.chainId || p.value !== '0') {
				throw denied('CL intent does not match the configured settlement route')
			}
			if (p.idempotencyKey !== 'vdr-settle:' + keccak256(p.data)) throw denied('CL intent key does not match its calldata')
			const { rows, sources } = adm.clJobSourceRows(p.data, p.clSourceRows)
			const call = { array: p.keyArray, to: getAddress(p.to), data: p.data.toLowerCase(), sources }
			const reservation = { client, paymentKey: p.idempotencyKey, fingerprint: adm.clJobFingerprint(call) }
			await challenge()
			await scope.effect('cl-admission:' + reservation.paymentKey, async () => {
				// A replay of a job the ledger already holds is answered, not written twice.
				if (ledger.jobStatus(reservation).status === 'UNKNOWN') ledger.acceptJob(reservation, call, rows, undefined, authentication)
			})
			stats.accepted++
			pump()
			return { admissionVersion: CL_JOB_VERSION, paymentKey: reservation.paymentKey, requestFingerprint: reservation.fingerprint, status: 'ACCEPTED' }
		},
		// addendum 2208 C.2: register first, then read, then wait; a wake re-reads. No timer polls the state.
		async waitClTerminal(client, paymentKey, fingerprint, version, signal) {
			const reservation = { client, paymentKey, fingerprint }
			const deadline = Date.now() + 90_000
			const key = client + '\n' + paymentKey
			const read = () => version === WITHDRAW_VERSION
				? (withdrawRecords.get(key)?.settled ? 'SETTLED' : 'PENDING')
				: ledger.jobStatus(reservation).status
			const reply = (status, reason) => ({ admissionVersion: version, paymentKey, requestFingerprint: fingerprint, status, reason })
			for (;;) {
				const registration = waiters.register(key, deadline - Date.now(), signal)
				let end
				try {
					const status = read()
					if (status === 'SETTLED') return reply('SETTLED', null)
					if (status === 'HELD') return reply('FAILED', 'held')
					end = await registration.done
				} finally { registration.release() }
				if (end === 'wake') continue
				const last = read()
				if (last === 'SETTLED') return reply('SETTLED', null)
				return reply('PENDING', end === 'full' ? 'busy' : end)
			}
		},
	}

	const servers = rpc.startRpcServers(svc, { clPaymentTls: cfg.tls })
	await Promise.all(servers.map((s) => (s.listening ? null : once(s, 'listening'))))
	const loop = monitorEventLoopDelay({ resolution: 10 })
	loop.enable()
	process.send({ type: 'ready', startupSpawns })

	const shutdown = () => {
		loop.disable()
		for (const s of servers) s.close()
		peer.stopClaimPeerCheck()
		ledger.close()
		const dupEvents = [...stats.paidEvents.values()].filter((v) => v > 1).length
		const dupWithdraw = [...stats.paidWithdraw.values()].filter((v) => v > 1).length
		process.send({
			type: 'stats',
			startupSpawns,
			requestSpawns: pythonSpawns - startupSpawns,
			accepted: stats.accepted,
			paidEvents: stats.paidEvents.size,
			paidWithdraw: stats.paidWithdraw.size,
			dupEvents,
			dupWithdraw,
			unhandled: stats.unhandled,
			errors: stats.errors.slice(0, 20),
			challengeMs: stats.challengeMs,
			loopMs: { p50: loop.percentile(50) / 1e6, p95: loop.percentile(95) / 1e6, max: loop.max / 1e6 },
		}, () => process.exit(0))
	}
	process.on('message', (m) => { if (m?.type === 'stop') shutdown() })
}

// ---------------------------------------------------------------- parent (CL side)
async function runParent() {
	const [newDist, endpointBuild, workDir, outFile] = argv
	const smoke = argv.includes('--smoke')
	if (!newDist || !endpointBuild || !workDir || !outFile) {
		console.error('usage: node p4-r5-partB-tls-library.mjs <newWalletSignerDist> <endpointBuild> <workDir> <out.json> [--smoke]')
		process.exit(2)
	}
	const rowsTarget = smoke ? 5000 : 500000
	const blocks = smoke ? 2 : 60
	mkdirSync(workDir, { recursive: true })

	const adm = await import(pathToFileURL(path.join(newDist, 'src', 'clAdmission.js')).href)
	const ethers = createRequire(path.join(newDist, '..', 'package.json'))('ethers')
	const endpoint = (name) => import(pathToFileURL(path.join(endpointBuild, 'endpoint', name + '.js')).href)
	const cl = {
		blockLines: await endpoint('clBlockLines'),
		blockBatches: await endpoint('clBlockBatches'),
		blockSend: await endpoint('clBlockSend'),
		withdraw: await endpoint('clWithdrawSigner'),
		https: await endpoint('clPaymentHttps'),
		light: await endpoint('clLightState'),
		vdrSigner: await endpoint('vdrPayoutSigner'),
	}

	const tls = makeTls(workDir)
	const libDir = path.join(workDir, 'library')
	const lib = buildLibrary(libDir, rowsTarget, adm, ethers)

	// One independent writer for every challenge of this run.
	const writerSock = path.join(workDir, 'w.sock')
	rmSync(writerSock, { force: true })
	const writer = fork(SELF, ['--writer', writerSock], { stdio: ['ignore', 'pipe', 'inherit', 'ipc'] })
	await new Promise((resolve, reject) => {
		writer.stdout.once('data', (chunk) => (String(chunk).startsWith('READY') ? resolve() : reject(new Error('writer not ready'))))
		writer.once('exit', (code) => reject(new Error(`writer exited ${code} before READY`)))
	})
	const writerIdentity = { ...WRITER_CONSTANTS, pid: writer.pid, uid: process.getuid?.() ?? 0 }

	const unhandled = []
	process.on('unhandledRejection', (e) => unhandled.push(String(e?.stack ?? e)))
	const report = {
		mode: smoke ? 'smoke' : 'formal',
		platform: process.platform, arch: process.arch, node: process.version,
		library: { rows: lib.events, parents: lib.parents, explainPlan: lib.explainPlan, rowsTarget },
		blocksPerGroup: blocks, groups: [], failures: [],
	}
	const env = { newDist, endpointBuild, workDir, libDir, ledgerInstanceId: lib.ledgerInstanceId, tls, writerSock, writerIdentity, cl, blocks, unhandled, smoke }

	try {
		for (let gi = 0; gi < GROUPS.length; gi++) {
			const result = await runGroup(env, gi, GROUPS[gi])
			report.groups.push(result.summary)
			for (const f of result.failures) report.failures.push(`group ${gi}: ${f}`)
		}
	} finally {
		writer.kill('SIGTERM')
	}
	if (unhandled.length > 0) report.failures.push('unhandled errors in parent: ' + unhandled.length)
	report.pass = report.failures.length === 0
	writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n')
	console.log(JSON.stringify({ mode: report.mode, pass: report.pass, failures: report.failures.slice(0, 10), groups: report.groups.map((g) => ({ wallets: g.wallets, slots: g.slots, settlementAccepted: g.settlement.accepted, withdrawAccepted: g.withdraw.accepted, pointerOk: g.pointerOk, peakInFlight: g.peakInFlight, dupEvents: g.dupEvents, dupWithdraw: g.dupWithdraw, requestSpawns: g.requestSpawns, p50Ms: g.blockP50Ms, p95Ms: g.blockP95Ms })) }))
	process.exit(report.pass ? 0 : 1)
}

function makeTls(dir) {
	const openssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' })
	const newKey = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes']
	openssl('req', '-new', '-x509', ...newKey, '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '1', '-subj', '/CN=partb-ca')
	writeFileSync(path.join(dir, 'server.ext'), 'subjectAltName=DNS:localhost\n')
	for (const [name, cn] of [['server', 'localhost'], ['client', 'vdr-payout']]) {
		openssl('req', '-new', ...newKey, '-keyout', name + '.key', '-out', name + '.csr', '-subj', '/CN=' + cn)
		const extra = name === 'server' ? ['-extfile', 'server.ext'] : []
		openssl('x509', '-req', '-in', name + '.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', name + '.crt', '-days', '1', ...extra)
	}
	const identity = generateKeyPairSync('ed25519')
	const requestPub = path.join(dir, 'request.pub')
	const requestKey = path.join(dir, 'request.key')
	writeFileSync(requestPub, identity.publicKey.export({ type: 'spki', format: 'pem' }))
	writeFileSync(requestKey, identity.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
	chmodSync(path.join(dir, 'client.key'), 0o600) // the CL client refuses a key file that others can read
	chmodSync(path.join(dir, 'server.key'), 0o600)
	const fp = (file) => new X509Certificate(readFileSync(path.join(dir, file))).fingerprint256.replaceAll(':', '').toLowerCase()
	return {
		ca: path.join(dir, 'ca.crt'),
		serverCert: path.join(dir, 'server.crt'), serverKey: path.join(dir, 'server.key'),
		clientCert: path.join(dir, 'client.crt'), clientKey: path.join(dir, 'client.key'),
		requestPub, requestKey,
		serverCertSha256: fp('server.crt'), clientCertSha256: fp('client.crt'),
	}
}

function buildLibrary(libDir, rowsTarget, adm, ethers) {
	rmSync(libDir, { recursive: true, force: true })
	mkdirSync(libDir, { recursive: true })
	const ledgerInstanceId = adm.initializeClAdmission(libDir, { ledgerId: LEDGER_ID })
	new adm.ClAdmission(libDir, { ledgerId: LEDGER_ID, ledgerInstanceId }).close()
	const parents = Math.ceil(rowsTarget / LIB_PER_PARENT)
	const { keccak256, AbiCoder } = ethers
	const coder = AbiCoder.defaultAbiCoder()
	const wallet = '0x' + 'ab'.repeat(20)
	const db = new DatabaseSync(path.join(libDir, 'cl-admission.sqlite'))
	let explainPlan = []
	try {
		const insReq = db.prepare('INSERT INTO requests (client,payment_key,fingerprint,state,wallet,nonce,hash) VALUES (?,?,?,?,?,?,?)')
		const insEv = db.prepare('INSERT INTO events (event_key,block_number,amount,client,payment_key) VALUES (?,?,?,?,?)')
		const insJob = db.prepare('INSERT INTO jobs (client,payment_key,payload) VALUES (?,?,?)')
		const insChild = db.prepare('INSERT INTO children (client,payment_key,child_id,indexes,state,wallet,nonce,hash) VALUES (?,?,?,?,?,?,?,?)')
		const insPaid = db.prepare('INSERT INTO paid_events (event_key,tx_hash) VALUES (?,?)')
		db.exec('BEGIN')
		for (let p = 0; p < parents; p++) {
			const paymentKey = 'vdr-settle:' + keccak256(coder.encode(['uint256', 'uint256'], [BigInt(p), 0n]))
			const fingerprint = keccak256(Buffer.from('fp:' + p))
			const hash = keccak256(Buffer.from('tx:' + p))
			const indexes = []
			insReq.run('lib-client', paymentKey, fingerprint, 'paid', wallet, p + 1, hash)
			insJob.run('lib-client', paymentKey, '{}')
			for (let k = 0; k < LIB_PER_PARENT; k++) {
				const e = p * LIB_PER_PARENT + k
				const block = LIB_BASE + Math.floor(e / 40)
				const idx = e % 40
				const eventKey = keccak256(coder.encode(['uint256', 'uint256'], [BigInt(block), BigInt(idx)]))
				insEv.run(eventKey, block, '1000000000', 'lib-client', paymentKey)
				insPaid.run(eventKey, hash)
				indexes.push(k)
			}
			insChild.run('lib-client', paymentKey, 'c0', JSON.stringify(indexes), 'paid', wallet, p + 1, hash)
		}
		db.exec('COMMIT')
		const probe = 'vdr-settle:' + keccak256(coder.encode(['uint256', 'uint256'], [0n, 0n]))
		explainPlan = db.prepare('EXPLAIN QUERY PLAN SELECT event_key FROM events WHERE client = ? AND payment_key = ?').all('lib-client', probe).map((r) => r.detail)
	} finally {
		db.close()
	}
	if (!explainPlan.some((d) => d.includes('events_client_payment'))) throw new Error('EXPLAIN QUERY PLAN does not use events_client_payment: ' + explainPlan.join(' | '))
	// The library opens once in the runtime class, then is copied per group.
	new adm.ClAdmission(libDir, { ledgerId: LEDGER_ID, ledgerInstanceId }).close()
	return { ledgerInstanceId, parents, events: parents * LIB_PER_PARENT, explainPlan }
}

async function reservePort() {
	const reservation = createServer()
	reservation.listen(0, '127.0.0.1')
	await once(reservation, 'listening')
	const { port } = reservation.address()
	await new Promise((resolve) => reservation.close(resolve))
	return port
}

function startSigner(newDist, cfgPath) {
	const noWs = path.join(newDist, 'src', 'noWebSocket.js')
	const child = fork(SELF, ['--signer', cfgPath], {
		execArgv: existsSync(noWs) ? ['--require', noWs] : [],
		stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
	})
	const stderr = []
	child.stderr.on('data', (d) => stderr.push(String(d)))
	const ready = new Promise((resolve, reject) => {
		const t = setTimeout(() => reject(new Error('signer not ready in 180 s')), 180_000)
		child.on('message', (m) => {
			if (m?.type === 'ready') { clearTimeout(t); resolve(m) }
			if (m?.type === 'fatal') { clearTimeout(t); reject(new Error('signer fatal: ' + m.error)) }
		})
		child.once('exit', (code) => { clearTimeout(t); reject(new Error(`signer exited ${code} before ready: ${stderr.join('').slice(0, 800)}`)) })
	})
	return ready.then((readyMsg) => ({
		readyMsg,
		stderr,
		stop: () => new Promise((resolve, reject) => {
			const t = setTimeout(() => reject(new Error('signer did not report stats in 60 s')), 60_000)
			child.on('message', (m) => { if (m?.type === 'stats') { clearTimeout(t); resolve(m) } })
			child.send({ type: 'stop' })
		}),
		exited: once(child, 'exit'),
		kill: () => child.kill('SIGTERM'),
	}))
}

const quantile = (values, q) => {
	if (values.length === 0) return null
	const sorted = [...values].sort((a, b) => a - b)
	return Number(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))].toFixed(3))
}

const waitFor = (check, timeoutMs, label) => new Promise((resolve, reject) => {
	const end = Date.now() + timeoutMs
	const tick = () => {
		if (check()) return resolve()
		if (Date.now() >= end) return reject(new Error('timeout: ' + label))
		setTimeout(tick, 10)
	}
	tick()
})

async function runGroup(env, gi, spec) {
	const first = FIRST
	const last = FIRST + env.blocks - 1
	const failures = []
	const groupDir = path.join(env.workDir, 'g' + gi)
	rmSync(groupDir, { recursive: true, force: true })
	cpSync(env.libDir, groupDir, { recursive: true })
	const wallets = Array.from({ length: spec.wallets }, (_, i) => '0x' + (0x100000 + gi * 1000 + i).toString(16).padStart(40, '0'))
	const port = await reservePort()
	const cfgPath = path.join(env.workDir, `signer-g${gi}.json`)
	writeFileSync(cfgPath, JSON.stringify({
		newDist: env.newDist, endpointBuild: env.endpointBuild, groupDir,
		ledgerId: LEDGER_ID, ledgerInstanceId: env.ledgerInstanceId, generation: GENERATION,
		keyArray: KEY_ARRAY, contract: CONTRACT, chainId: CHAIN_ID, wallets, withdrawMs: WITHDRAW_MS,
		writerSock: env.writerSock, writerIdentity: env.writerIdentity, expectedGid: process.getgid?.() ?? 0,
		tls: { port, key: env.tls.serverKey, cert: env.tls.serverCert, ca: env.tls.ca, clientCertSha256: env.tls.clientCertSha256, requestPublicKey: env.tls.requestPub },
	}))
	const signer = await startSigner(env.newDist, cfgPath)
	const { https, blockLines, blockBatches, blockSend, withdraw, light } = env.cl
	const clHttps = { port, serverName: 'localhost', serverCertSha256: env.tls.serverCertSha256, ca: env.tls.ca, cert: env.tls.clientCert, key: env.tls.clientKey, requestKey: env.tls.requestKey }
	const faults = []
	https.setClPaymentTlsSink((fault) => faults.push(fault))
	const sendRaw = (body, beforePost, signal) => https.sendAuthenticatedClPayment(clHttps, body, beforePost, signal)
	const sleep = (ms, signal) => new Promise((resolve) => {
		const t = setTimeout(resolve, ms)
		signal?.addEventListener('abort', () => { clearTimeout(t); resolve() }, { once: true })
	})
	const blockOf = (n) => {
		const withdrawals = []
		for (let i = 0; i < ROWS_PER_BLOCK; i++) {
			const guardian = 1 + ((n * 7 + i) % 97)
			withdrawals.push({ index: i, validatorIndex: guardian, address: CONTRACT, amount: 5 + i })
		}
		return { withdrawals }
	}
	const addrOf = (id) => '0x' + (BigInt(id) + 0x9000n).toString(16).padStart(40, '0')
	const planDeps = {
		vdr: CONTRACT, keyArray: KEY_ARRAY, chainId: CHAIN_ID, poolAddress: POOL, projectWalletAddress: PROJECT,
		judge: async (rows) => rows.map((r) => (r.withdrawalIndex % 2 === 0 ? { kind: 'settlement', guardianId: BigInt(r.validatorIndex) } : { kind: 'withdraw', lane: 'pool' })),
		beneficiaries: async (ids) => ids.map((id) => addrOf(id)),
		excluded: () => false,
	}
	const sender = blockSend.createBlockSender({
		paused: () => null,
		sendSettlement,
		withdrawReady: async () => true,
		withdrawFunded: async () => true,
		offerWithdraw: async (batch, signal) => offerWithdraw(batch, signal),
		log: () => undefined,
	})
	async function sendSettlement(payment, signal) {
		const terminal = await env.cl.vdrSigner.sendClJobPaymentVia(sendRaw, payment, undefined, signal)
		if (terminal.status === 'SETTLED') return { kind: 'settled' }
		if (terminal.status === 'FAILED') return { kind: 'failed', reason: terminal.reason }
		return { kind: 'pending', reason: terminal.reason }
	}
	async function offerWithdraw(batch, signal) {
		const record = { key: batch.key, rows: batch.rows, status: 'OPEN' }
		const outcome = await withdraw.offerClWithdrawVia(sendRaw, KEY_ARRAY, CONTRACT, record, undefined, undefined, signal)
		switch (outcome.kind) {
			case 'accepted': return { kind: 'settled' }
			case 'waiting': return { kind: 'deferred' }
			case 'returned': return { kind: 'failed', reason: outcome.reason ?? 'returned' }
			case 'unknown': return { kind: 'unknown', reason: outcome.reason }
			default: return { kind: 'refused', reason: String(outcome.reason ?? outcome.kind) }
		}
	}
	const blockState = new Map()
	const outcomes = { settlement: new Map(), withdraw: new Map() }
	let inflight = 0
	let peak = 0
	const logs = []
	const store = light.createLightStateStore({ path: path.join(groupDir, 'light-state.json'), minBlock: CATCHUP_END, log: (line) => logs.push(line) })
	const initial = { version: 2, catchupPointer: CATCHUP_END, followPointer: first - 1, inFlight: [], updatedAt: new Date().toISOString() }
	const readBlock = async (n) => {
		inflight++
		peak = Math.max(peak, inflight)
		blockState.set(n, { start: performance.now(), expected: -1, sends: 0, end: null })
		return blockOf(n)
	}
	const plan = async (n, block) => {
		const { batches } = await blockBatches.planBlockBatches({ number: n, withdrawals: block.withdrawals }, planDeps)
		const st = blockState.get(n)
		st.expected = batches.length
		if (batches.length === 0) { st.end = performance.now(); inflight-- }
		return batches
	}
	const send = async (batch, signal) => {
		const verdict = await sender(batch, signal)
		const bucket = outcomes[batch.lane] ?? (outcomes[batch.lane] = new Map())
		bucket.set(verdict, (bucket.get(verdict) ?? 0) + 1)
		const st = blockState.get(batch.blockNumber)
		st.sends++
		if (st.sends === st.expected) { st.end = performance.now(); inflight-- }
		return verdict
	}
	const lines = blockLines.createBlockLines({
		store, initial,
		finalizedHead: async () => ({ block: last, hash: '0x' + 'cc'.repeat(32) }),
		readBlock, plan, send,
		pausedBy: () => null,
		sleep,
		log: (line) => logs.push(line),
		maxFollowBlocks: spec.slots,
		maxCatchupBlocks: 1,
		isolation: blockLines.CL_ISOLATION_FENCE,
	})

	const loop = monitorEventLoopDelay({ resolution: 10 })
	loop.enable()
	const wallStart = performance.now()
	let view
	let stats
	try {
		lines.start()
		await waitFor(() => lines.view().state.followPointer >= last, env.smoke ? 120_000 : 600_000, 'follow pointer reaches last block')
		view = lines.view()
		await lines.stop()
	} catch (e) {
		failures.push('run: ' + String(e?.message ?? e))
		await lines.stop().catch(() => undefined)
		view = lines.view()
	} finally {
		loop.disable()
		stats = await signer.stop().catch((e) => ({ type: 'stats-error', error: String(e) }))
		await signer.exited.catch(() => undefined)
		signer.kill()
	}
	const wallSec = (performance.now() - wallStart) / 1000

	const lat = [...blockState.values()].filter((s) => s.end !== null).map((s) => s.end - s.start)
	const challengeMs = stats?.challengeMs ?? []
	const settlementAccepted = outcomes.settlement.get('accepted') ?? 0
	const withdrawAccepted = outcomes.withdraw.get('accepted') ?? 0
	const summary = {
		wallets: spec.wallets, slots: spec.slots, blocks: env.blocks, firstBlock: first, lastBlock: last,
		settlement: Object.fromEntries(outcomes.settlement), withdraw: Object.fromEntries(outcomes.withdraw),
		followPointer: view?.state?.followPointer ?? null, pointerOk: view?.state?.followPointer === last,
		peakInFlight: peak, startupSpawns: stats?.startupSpawns ?? null, requestSpawns: stats?.requestSpawns ?? null,
		dupEvents: stats?.dupEvents ?? null, dupWithdraw: stats?.dupWithdraw ?? null,
		paidEvents: stats?.paidEvents ?? null, paidWithdraw: stats?.paidWithdraw ?? null,
		signerAccepted: stats?.accepted ?? null, signerErrors: stats?.errors ?? [], signerUnhandled: stats?.unhandled ?? null,
		blockP50Ms: quantile(lat, 0.5), blockP95Ms: quantile(lat, 0.95),
		throughputBlocksPerSec: Number((env.blocks / wallSec).toFixed(3)),
		challengeP50Ms: quantile(challengeMs, 0.5), challengeP95Ms: quantile(challengeMs, 0.95),
		eventLoopP50Ms: Number((loop.percentile(50) / 1e6).toFixed(3)), eventLoopP95Ms: Number((loop.percentile(95) / 1e6).toFixed(3)), eventLoopMaxMs: Number((loop.max / 1e6).toFixed(3)),
		signerEventLoopMs: stats?.loopMs ?? null,
		tlsFaults: faults.length, tlsFaultSample: faults.slice(0, 5),
		unhandled: env.unhandled.length,
		platform: { platform: process.platform, arch: process.arch, node: process.version },
	}
	// Hard assertions. Any failure exits 1.
	if (settlementAccepted !== env.blocks) failures.push(`settlement accepted ${settlementAccepted} of ${env.blocks}: ${JSON.stringify(summary.settlement)}`)
	if (withdrawAccepted !== env.blocks) failures.push(`withdraw accepted ${withdrawAccepted} of ${env.blocks}: ${JSON.stringify(summary.withdraw)}`)
	if (!summary.pointerOk) failures.push(`follow pointer ${summary.followPointer} != last block ${last}`)
	if (!stats || stats.type !== 'stats') failures.push('signer did not report stats: ' + String(stats?.error ?? ''))
	if (stats?.dupEvents !== 0) failures.push(`duplicate event payments: ${stats?.dupEvents}`)
	if (stats?.dupWithdraw !== 0) failures.push(`duplicate withdraw payments: ${stats?.dupWithdraw}`)
	if (stats?.paidEvents !== env.blocks * 10) failures.push(`signer paid event keys ${stats?.paidEvents} != ${env.blocks * 10}`)
	if (stats?.paidWithdraw !== env.blocks) failures.push(`signer paid withdraw keys ${stats?.paidWithdraw} != ${env.blocks}`)
	if (stats?.startupSpawns !== 1) failures.push(`startup spawns ${stats?.startupSpawns} != 1`)
	if (stats?.requestSpawns !== 0) failures.push(`request-path spawns ${stats?.requestSpawns} != 0`)
	if (peak > Math.min(spec.slots, 6)) failures.push(`peak in flight ${peak} > ${Math.min(spec.slots, 6)}`)
	if (faults.length > 0) failures.push(`TLS faults: ${faults.length}`)
	if ((stats?.errors ?? []).length > 0) failures.push('signer errors: ' + stats.errors.slice(0, 3).join(' | '))
	if (stats?.unhandled > 0) failures.push(`signer unhandled: ${stats.unhandled}`)
	if (env.unhandled.length > 0) failures.push(`parent unhandled: ${env.unhandled.length}`)
	if (logs.length > 0 && logs.some((l) => /uncertain|halt/i.test(l))) failures.push('line log reports uncertain or halted state')
	return { summary: { ...summary, failures }, failures }
}

