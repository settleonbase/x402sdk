// CL-PERF-02 P4 (PM-02 ruling c): stress measurements, written from scratch. Offline, this machine only. Not run in this round.
//
// Part A: stop challenge, old module against new module, alternating, same process, same machine.
//   node p4-stress.mjs challenge --old <oldClaimStopObservation.js> --new <newClaimStopObservation.js> \
//        --socket <peer socket> --writer <writer.json> --gid <n> [--calls 200]
//   Reports p50/p95/p99/max latency, event-loop lag, and child processes spawned per call (python spawns in the request path).
//
// Part B: block lines stress, four groups: wallets 24 and 32 x follow slots 4 and 6.
//   node p4-stress.mjs lines --tree <builtTreeRoot> --out <report.json>
//   The CL side is the real createBlockLines, planBlockBatches and createBlockSender from the built tree. Blocks are synthetic:
//   6 s block time and 12 s confirmation, compressed 10x (block every 600 ms, confirmed 1200 ms after it is produced). Network and
//   challenge time are not compressed. 60 blocks per group, each with one settlement batch of 16 rows and one reward batch of 16 rows.
//   Group limit 90 s; a group that does not finish in that time is recorded as incomplete.
//   The signer is an in-process fake that pays each key once. It does not use TLS and no separate signer process runs, so TLS
//   error counts and signer-side standby counts are reported as not measured in this mode.
//   flock: 本机不适用 (not applicable on this machine); no estimate is given.
//
// Hard assertions (Part B): duplicate sub-orders 0; python spawns in the request path 0; follow in-flight never above its slot
// count and never above 6; every key paid once; no unhandled rejection. Throughput and latency are reported with no pass threshold.
import { performance, monitorEventLoopDelay } from 'node:perf_hooks'
import childProcess from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const args = process.argv.slice(2)
const mode = args[0]
const opt = (name, fallback) => {
	const i = args.indexOf('--' + name)
	return i >= 0 ? args[i + 1] : fallback
}

// Counts every child process started, so a python spawn on the request path is visible.
let spawnCount = 0
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
	const original = childProcess[name]
	childProcess[name] = (...a) => {
		spawnCount++
		return original(...a)
	}
}
const unhandled = []
process.on('unhandledRejection', (e) => unhandled.push(String(e)))
process.on('uncaughtException', (e) => unhandled.push(String(e)))

function pct(sorted, p) {
	if (sorted.length === 0) return null
	return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]
}
function summary(values) {
	const sorted = [...values].sort((a, b) => a - b)
	return { n: sorted.length, p50: pct(sorted, 50), p95: pct(sorted, 95), p99: pct(sorted, 99), max: sorted.at(-1) ?? null }
}

// ---------------------------------------------------------------------------------------------------------------------
// Part A: stop challenge
async function partA() {
	const oldMod = await import(pathToFileURL(path.resolve(opt('old', ''))).href)
	const newMod = await import(pathToFileURL(path.resolve(opt('new', ''))).href)
	const socket = opt('socket', '')
	const writer = JSON.parse(readFileSync(opt('writer', ''), 'utf8'))
	const gid = Number(opt('gid', '0'))
	const calls = Number(opt('calls', '200'))
	const loop = monitorEventLoopDelay({ resolution: 10 })
	loop.enable()
	const times = { old: [], new: [] }
	const spawns = { old: 0, new: 0 }
	for (let i = 0; i < calls; i++) {
		for (const [label, mod] of [['old', oldMod], ['new', newMod]]) {
			const before = spawnCount
			const t0 = performance.now()
			await mod.challengeReporter(socket, writer, gid)
			times[label].push(performance.now() - t0)
			spawns[label] += spawnCount - before
		}
	}
	loop.disable()
	return {
		calls,
		machine: 'local macOS, not .77',
		latencyMs: { old: summary(times.old), new: summary(times.new) },
		spawnsPerCall: { old: spawns.old / calls, new: spawns.new / calls },
		eventLoopLagMs: { p50: loop.percentile(50) / 1e6, p99: loop.percentile(99) / 1e6, max: loop.max / 1e6 },
	}
}

// ---------------------------------------------------------------------------------------------------------------------
// Part B: block lines, four groups
const BASE_BLOCK = 2830000
const BLOCKS = 60
const BLOCK_MS = 600 // 6 s block time, compressed 10x
const CONFIRM_MS = 1200 // 12 s confirmation, compressed 10x
const GROUP_LIMIT_MS = 90_000
const VDR = '0x' + '11'.repeat(20)
const POOL = '0x' + '22'.repeat(20)
const PROJ = '0x' + '33'.repeat(20)
const BENEFICIARY = '0x' + '44'.repeat(20)
const KEY_ARRAY = 'synthetic-key-array'
const CHAIN = 224422
const SIGNER_LATENCY_MS = 20

async function partB() {
	const tree = path.resolve(opt('tree', ''))
	const load = (name) => import(pathToFileURL(path.join(tree, 'dist/src/endpoint', name + '.js')).href)
	const { createBlockLines } = await load('clBlockLines')
	const { planBlockBatches } = await load('clBlockBatches')
	const { createBlockSender } = await load('clBlockSend')
	const { createLightStateStore } = await load('clLightState')
	const groups = [[24, 4], [32, 4], [24, 6], [32, 6]]
	const out = []
	for (const [wallets, slots] of groups) {
		out.push(await runGroup({ wallets, slots, createBlockLines, planBlockBatches, createBlockSender, createLightStateStore }))
	}
	return out
}

function blockAt(index) {
	const withdrawals = []
	for (let i = 0; i < 16; i++) withdrawals.push({ index: 2 * i, validatorIndex: 1000 + 2 * i, address: VDR, amount: '1000000' }) // settlement rows
	for (let i = 0; i < 16; i++) withdrawals.push({ index: 2 * i + 1, validatorIndex: 1000 + 2 * i + 1, address: VDR, amount: '1000000' }) // reward rows
	return { number: BASE_BLOCK + index, withdrawals }
}

async function runGroup({ wallets, slots, createBlockLines, planBlockBatches, createBlockSender, createLightStateStore }) {
	const dir = mkdtempSync(path.join(tmpdir(), 'cl-p4-'))
	const t0 = performance.now()
	const produced = (now) => Math.min(BLOCKS, Math.floor((now - t0) / BLOCK_MS) + 1)
	const finalised = (now) => Math.max(-1, Math.floor((now - t0 - CONFIRM_MS) / BLOCK_MS))
	const deps = {
		vdr: VDR, keyArray: KEY_ARRAY, chainId: CHAIN, poolAddress: POOL, projectWalletAddress: PROJ,
		judge: async (rows) => rows.map((r) => r.index % 2 === 0 ? { kind: 'settlement', guardianId: BigInt(r.validatorIndex) } : { kind: 'withdraw', lane: 'pool' }),
		beneficiaries: async (ids) => ids.map(() => BENEFICIARY),
		excluded: () => false,
	}
	const paid = new Map()
	const sendCounts = new Map()
	let inFlight = 0
	let maxInFlight = 0
	const sendLatency = []
	const walletUse = new Map()
	let nextWallet = 0
	const signer = {
		async settle(payment) {
			const key = payment.idempotencyKey
			sendCounts.set(key, (sendCounts.get(key) ?? 0) + 1)
			const wallet = nextWallet++ % wallets
			walletUse.set(wallet, (walletUse.get(wallet) ?? 0) + 1)
			await new Promise((r) => setTimeout(r, SIGNER_LATENCY_MS))
			paid.set(key, (paid.get(key) ?? 0) + 1)
			return { kind: 'settled' }
		},
	}
	const sender = createBlockSender({
		paused: () => null,
		sendSettlement: async (payment) => {
			const t = performance.now()
			const r = await signer.settle(payment)
			sendLatency.push(performance.now() - t)
			return r
		},
		withdrawReady: async () => true,
		withdrawFunded: async () => true,
		offerWithdraw: async (batch) => {
			const key = batch.key
			sendCounts.set(key, (sendCounts.get(key) ?? 0) + 1)
			paid.set(key, (paid.get(key) ?? 0) + 1)
			await new Promise((r) => setTimeout(r, SIGNER_LATENCY_MS))
			return { kind: 'settled' }
		},
		log: () => {},
	})
	const store = createLightStateStore({ path: path.join(dir, 'light.json'), minBlock: 0 })
	const blockLatency = []
	const lines = createBlockLines({
		store,
		initial: { version: 2, catchupPointer: BASE_BLOCK - 1, followPointer: BASE_BLOCK - 1, inFlight: [], updatedAt: new Date(t0).toISOString() },
		finalizedHead: async () => {
			const f = finalised(performance.now())
			return f < 0 ? null : { block: BASE_BLOCK + f, hash: '0x' + (f + 1).toString(16).padStart(64, '0') }
		},
		readBlock: async (n) => (n - BASE_BLOCK < produced(performance.now()) ? blockAt(n - BASE_BLOCK) : null),
		plan: async (_n, block) => (await planBlockBatches(block, deps)).batches,
		send: async (batch, signal) => {
			inFlight++
			maxInFlight = Math.max(maxInFlight, inFlight)
			const t = performance.now()
			try {
				return await sender(batch, signal)
			} finally {
				inFlight--
				blockLatency.push(performance.now() - t)
			}
		},
		pausedBy: () => null,
		sleep: (ms, signal) => new Promise((r) => { const id = setTimeout(r, ms); signal.addEventListener('abort', () => { clearTimeout(id); r() }, { once: true }) }),
		log: () => {},
		maxBlocksPerLine: slots,
	})
	// Follow in-flight from the line state, sampled every 20 ms: the follow slots must never be exceeded.
	let followMax = 0
	const sample = setInterval(() => {
		const view = lines.view?.()
		const blocks = view?.state?.inFlight ?? []
		const follow = blocks.filter((b) => b.line === 'follow').length
		followMax = Math.max(followMax, follow)
	}, 20)
	const spawnsBefore = spawnCount
	const unhandledBefore = unhandled.length
	const groupStart = performance.now()
	lines.start()
	let complete = false
	while (performance.now() - groupStart < GROUP_LIMIT_MS) {
		await new Promise((r) => setTimeout(r, 100))
		if (lines.view?.()?.state?.followPointer >= BASE_BLOCK + BLOCKS - 1) { complete = true; break }
	}
	await lines.stop()
	clearInterval(sample)
	const elapsedMs = performance.now() - groupStart
	rmSync(dir, { recursive: true, force: true })
	const duplicates = [...sendCounts.values()].filter((c) => c > 1).length
	const overpaid = [...paid.values()].filter((c) => c !== 1).length
	const assertions = {
		duplicateSubOrders: duplicates,
		pythonSpawnsInRequestPath: spawnCount - spawnsBefore,
		followMaxInFlight: followMax,
		followSlotLimit: Math.min(slots, 6),
		keysPaidOnce: overpaid === 0,
		unhandledRejections: unhandled.length - unhandledBefore,
	}
	return {
		wallets, slots, complete,
		blocksPerMinute: complete ? (BLOCKS / (elapsedMs / 60000)) : null,
		compression: '10x (block 600 ms, confirm 1200 ms); network and challenge time not compressed',
		elapsedMs: Math.round(elapsedMs),
		requestLatencyMs: summary(sendLatency),
		blockLatencyMs: summary(blockLatency),
		maxConcurrentBlocksInFlight: maxInFlight,
		walletUse: Object.fromEntries([...walletUse.entries()].sort((a, b) => a[0] - b[0])),
		tlsErrors: 'not measured (in-process fake signer, no TLS)',
		standbyCount: 'not measured (no signer standby in this mode)',
		flock: '本机不适用',
		assertions,
		ok: assertions.duplicateSubOrders === 0 && assertions.pythonSpawnsInRequestPath === 0 &&
			assertions.followMaxInFlight <= assertions.followSlotLimit && assertions.keysPaidOnce && assertions.unhandledRejections === 0,
	}
}

// ---------------------------------------------------------------------------------------------------------------------
if (mode === 'challenge') {
	const report = await partA()
	console.log(JSON.stringify(report, null, 2))
	if (opt('out', '')) writeFileSync(opt('out', ''), JSON.stringify(report, null, 2))
} else if (mode === 'lines') {
	const report = await partB()
	console.log(JSON.stringify(report, null, 2))
	if (opt('out', '')) writeFileSync(opt('out', ''), JSON.stringify(report, null, 2))
	process.exitCode = report.every((g) => g.ok) ? 0 : 1
} else {
	console.error('usage: node p4-stress.mjs challenge|lines [options]')
	process.exitCode = 2
}
