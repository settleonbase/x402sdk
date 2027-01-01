// CL-PERF-02 P4 part A (PM-01 pm02 review, round 3): challengeReporter, base tree against new tree, against a separate writer process.
//
// Usage: node p4-r3-partA-challenge.mjs <newWalletSignerDist> <oldWalletSignerDist> <socketPath> <out.json>
//   Each dist is the tsc output of packages/wallet-signer (the build directory, containing src/claimStopObservation.js).
//   <socketPath> must be a short path in the scratchpad drafts area (unix socket paths are limited to about 100 characters).
//
// The writer is a separate child process (this script run with --writer). It listens on the socket and answers every challenge
// with its own real pid and uid, in the shape of test/clChallengePeer.ts's good answer. Nothing is answered from the parent.
//
// Counting:
//   - spawns of the peer-check helper (/usr/bin/python3) are counted by wrapping child_process.spawn on the CJS default export,
//     then syncBuiltinESMExports(), so the compiled modules' calls are seen.
//   - the new tree starts the resident helper once (startup, reported separately, not in the request count). Request-path spawns must be 0.
//   - the old tree spawns one helper per check, so its request-path spawns must equal its successful checks.
// Pass: 200 new and 200 old checks, alternated, none throws; new request-path spawns 0; startup spawns 1; old spawns = old checks.
// Any thrown check is counted and fails the run (exit 1). Nothing is retried.
import { spawn as nodeSpawn } from 'node:child_process'
import cpDefault from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { createServer } from 'node:net'
import { unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const argv = process.argv.slice(2)

// The writer identity used by both sides. The writer answers with the same constants plus its own pid and uid.
const WRITER_CONSTANTS = {
	bootId: '11111111-2222-3333-4444-555555555555', startTicks: '1', generation: 'a'.repeat(32),
	lockDev: 1, lockIno: 2, witnessDev: 3, witnessIno: 4,
}

if (argv[0] === '--writer') {
	// Child process: the real writer. Prints READY once it listens, answers each challenge, and exits when killed by the parent.
	const socketPath = argv[1]
	const identity = { ...WRITER_CONSTANTS, pid: process.pid, uid: process.getuid?.() ?? 0 }
	const server = createServer((socket) => {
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
} else {
	await main()
}

async function main() {
	const [newDist, oldDist, socketPath, outFile] = argv
	if (!newDist || !oldDist || !socketPath || !outFile) {
		console.error('usage: node p4-r3-partA-challenge.mjs <newDist> <oldDist> <socketPath> <out.json>')
		process.exit(2)
	}

	// Count helper spawns (python3) on the mutable CJS export, then re-sync the ESM named exports.
	let pythonSpawns = 0
	const realSpawn = cpDefault.spawn
	cpDefault.spawn = (command, ...rest) => {
		if (command === '/usr/bin/python3') pythonSpawns++
		return realSpawn(command, ...rest)
	}
	syncBuiltinESMExports()

	const load = (dist, name) => import(pathToFileURL(path.join(dist, 'src', name + '.js')).href)
	const newClaim = await load(newDist, 'claimStopObservation')
	const newPeer = await load(newDist, 'claimPeerCheck')
	const oldClaim = await load(oldDist, 'claimStopObservation')

	// Start the writer child and wait for READY. Its pid and uid are the ones the reporter must see.
	const writer = nodeSpawn(process.execPath, [new URL(import.meta.url).pathname, '--writer', socketPath], { stdio: ['ignore', 'pipe', 'inherit'] })
	await new Promise((resolve, reject) => {
		writer.stdout.once('data', (chunk) => (String(chunk).startsWith('READY') ? resolve() : reject(new Error('writer not ready'))))
		writer.once('exit', (code) => reject(new Error(`writer exited ${code} before READY`)))
	})
	const writerIdentity = {
		...WRITER_CONSTANTS, pid: writer.pid, uid: process.getuid?.() ?? 0,
	}
	const expectedGid = process.getgid?.() ?? 0

	const result = {
		startupSpawns: 0, newChecks: 0, newErrors: 0, oldChecks: 0, oldErrors: 0,
		newRequestSpawns: 0, oldRequestSpawns: 0, newLatencyMs: [], oldLatencyMs: [], errors: [],
	}
	try {
		// Startup: the resident helper is spawned once here; that spawn is reported separately.
		const beforeStart = pythonSpawns
		newPeer.startClaimPeerCheck()
		await newPeer.waitClaimPeerCheckReady(2000)
		result.startupSpawns = pythonSpawns - beforeStart

		for (let i = 0; i < 200; i++) {
			for (const side of ['new', 'old']) {
				const before = pythonSpawns
				const started = process.hrtime.bigint()
				try {
					if (side === 'new') {
						await newClaim.challengeReporter(socketPath, writerIdentity, expectedGid)
						result.newChecks++
						result.newLatencyMs.push(Number(process.hrtime.bigint() - started) / 1e6)
						result.newRequestSpawns += pythonSpawns - before
					} else {
						await oldClaim.challengeReporter(socketPath, writerIdentity, expectedGid)
						result.oldChecks++
						result.oldLatencyMs.push(Number(process.hrtime.bigint() - started) / 1e6)
						result.oldRequestSpawns += pythonSpawns - before
					}
				} catch (e) {
					if (side === 'new') result.newErrors++
					else result.oldErrors++
					result.errors.push(`${side} #${i}: ${e?.message ?? String(e)}`)
				}
			}
		}
	} finally {
		newPeer.stopClaimPeerCheck()
		writer.kill('SIGTERM')
		try { unlinkSync(socketPath) } catch {}
	}

	const quantile = (values, q) => {
		if (values.length === 0) return null
		const sorted = [...values].sort((a, b) => a - b)
		return Number(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))].toFixed(3))
	}
	const summary = {
		startupSpawns: result.startupSpawns,
		new: { checks: result.newChecks, errors: result.newErrors, requestSpawns: result.newRequestSpawns, p50Ms: quantile(result.newLatencyMs, 0.5), p95Ms: quantile(result.newLatencyMs, 0.95) },
		old: { checks: result.oldChecks, errors: result.oldErrors, requestSpawns: result.oldRequestSpawns, p50Ms: quantile(result.oldLatencyMs, 0.5), p95Ms: quantile(result.oldLatencyMs, 0.95) },
		errors: result.errors.slice(0, 20),
	}
	const failures = []
	if (result.newChecks !== 200 || result.oldChecks !== 200) failures.push('check count is not 200 and 200')
	if (result.newErrors !== 0 || result.oldErrors !== 0) failures.push('a check threw')
	if (result.newRequestSpawns !== 0) failures.push('the new path spawned during requests')
	if (result.oldRequestSpawns !== result.oldChecks) failures.push('the old path did not spawn one helper per check')
	if (result.startupSpawns !== 1) failures.push('the resident helper did not start exactly once')
	// Reported only, not a pass condition (PM-01 A-segment): environment, and whether the new path reaches p50 < 0.5 ms.
	summary.platform = { platform: process.platform, arch: process.arch, node: process.version }
	summary.newP50TargetUnder05ms = summary.new.p50Ms !== null && summary.new.p50Ms < 0.5
	summary.pass = failures.length === 0
	summary.failures = failures
	writeFileSync(outFile, JSON.stringify(summary, null, 2) + '\n')
	console.log(JSON.stringify(summary))
	process.exit(summary.pass ? 0 : 1)
}
