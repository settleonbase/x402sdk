/**
 * CL 台账 v2 → v3 离线迁移（框架 §7）。仅在守护进程停机后运行；不连接任何 RPC、不连接签字机。
 *
 * 必需环境变量：
 *   CL_LEDGER_MIGRATE_CONFIRM_OFFLINE=1   确认守护进程已停机（离线迁移）
 *   CATCHUP_SEED_BLOCK=<整数>             追链种子 B（无默认值；统一线为 2009199，须显式给出）
 * 可选：
 *   CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE   台账路径（缺省同 reporter 的默认路径）
 *   CL_LEDGER_MIGRATE_RECEIPT                     回执输出路径（缺省仅输出到标准输出）
 *
 * 步骤：核对 v2 → 备份并回读核 SHA256 → 转换（拒绝即退出 3，不写盘）→ 原子写 v3 → 回读校验。
 * 回执不含私钥、助记词、令牌或 calldata 原文。
 */
import fs from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { parseIntervals } from '../src/endpoint/clIntervalModel'
import { canonicalJson, ClLedgerMigrationRefused, migrateV2ToV3, sha256Hex } from '../src/endpoint/clLedgerMigrateV3'

const DEFAULT_STATE_FILE = path.join(homedir(), '.conet-validator-cl-reward-payout-state.json')
/** Lowest block the v3 ledger may hold as B: the deploy floor is not known here, so only non-negativity is enforced. */
const MIN_SEED = 0

function fail(code: number, message: string, detail?: unknown): never {
	process.stderr.write(`${message}\n`)
	if (detail !== undefined) process.stderr.write(`${JSON.stringify(detail, null, 2)}\n`)
	process.exit(code)
}

function fsyncPath(file: string): void {
	const fd = fs.openSync(file, 'r')
	try {
		fs.fsyncSync(fd)
	} finally {
		fs.closeSync(fd)
	}
}

function writeExclusive(file: string, body: Buffer): void {
	const fd = fs.openSync(file, 'wx', 0o600)
	try {
		const written = fs.writeSync(fd, body, 0, body.length, null)
		if (written !== body.length) throw new Error(`short write ${written}/${body.length}`)
		fs.fsyncSync(fd)
	} finally {
		fs.closeSync(fd)
	}
}

/** Temp file, fsync, rename, directory fsync. The temp name is exclusive to this process. */
function atomicWrite(file: string, body: Buffer): void {
	const dir = path.dirname(file)
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
	writeExclusive(tmp, body)
	fs.renameSync(tmp, file)
	fsyncPath(dir)
}

function main(): void {
	if (process.env.CL_LEDGER_MIGRATE_CONFIRM_OFFLINE !== '1') {
		fail(2, 'refused: set CL_LEDGER_MIGRATE_CONFIRM_OFFLINE=1 after the daemon is stopped')
	}
	const seedRaw = process.env.CATCHUP_SEED_BLOCK?.trim()
	if (!seedRaw || !/^[0-9]+$/.test(seedRaw)) fail(2, 'refused: CATCHUP_SEED_BLOCK must be set to a non-negative integer (no default)')
	const seed = Number(seedRaw)
	if (!Number.isSafeInteger(seed) || seed < MIN_SEED) fail(2, 'refused: CATCHUP_SEED_BLOCK out of range')

	const file = path.resolve(process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE?.trim() || DEFAULT_STATE_FILE)
	let st: fs.Stats
	try {
		st = fs.lstatSync(file)
	} catch {
		fail(2, 'refused: state file is missing')
	}
	if (!st.isFile() || st.isSymbolicLink()) fail(2, 'refused: state path is not a regular file')

	const source = fs.readFileSync(file)
	const sourceSha256 = sha256Hex(source.toString('utf8'))
	const stamp = new Date().toISOString().replace(/[:.]/g, '-')
	const migratedAt = new Date().toISOString()
	const backupPath = `${file}.v2-${stamp}.bak`
	writeExclusive(backupPath, source)
	fsyncPath(path.dirname(file))
	const backupSha = sha256Hex(fs.readFileSync(backupPath).toString('utf8'))
	if (backupSha !== sourceSha256) fail(4, 'refused: backup sha256 does not match the source')

	let raw: unknown
	try {
		raw = JSON.parse(source.toString('utf8'))
	} catch {
		fail(3, 'refused: source ledger is not valid JSON')
	}

	let result: ReturnType<typeof migrateV2ToV3>
	try {
		result = migrateV2ToV3(raw, { seedBlock: seed, sourceSha256, backupPath, migratedAt })
	} catch (error) {
		if (error instanceof ClLedgerMigrationRefused) fail(3, `refused: ${error.message}`, { code: error.code, detail: error.detail })
		throw error
	}

	const body = Buffer.from(`${JSON.stringify(result.ledger, null, 2)}\n`, 'utf8')
	atomicWrite(file, body)

	// Read back and check the written ledger against its own intervals and the receipt.
	const written = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
	const parsed = parseIntervals(written as { catchupPaidThrough?: unknown; followPaidRanges?: unknown }, MIN_SEED)
	if (parsed.paidThrough.block !== seed || written.version !== 3) fail(5, 'refused: written ledger failed read-back')
	const ledgerSha256 = sha256Hex(fs.readFileSync(file).toString('utf8'))
	const receipt = { ...result.receipt, ledgerSha256, ledgerPath: file, writtenBytes: body.length, canonicalLedgerSha256: sha256Hex(canonicalJson(written)) }
	const receiptBody = `${JSON.stringify(receipt, null, 2)}\n`
	if (process.env.CL_LEDGER_MIGRATE_RECEIPT?.trim()) {
		const receiptPath = path.resolve(process.env.CL_LEDGER_MIGRATE_RECEIPT.trim())
		writeExclusive(receiptPath, Buffer.from(receiptBody, 'utf8'))
	}
	process.stdout.write(receiptBody)
}

main()
