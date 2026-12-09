/**
 * CL 台账 v2 → v3 离线迁移（框架规格的迁移章节）。仅在守护进程停机后运行；不连接任何 RPC、不连接签字机。
 *
 * 必需环境变量：
 *   CL_LEDGER_MIGRATE_CONFIRM_OFFLINE=1   确认守护进程已停机（离线迁移）
 *   CATCHUP_SEED_BLOCK=<整数>             追链种子 B（无默认值；统一线为 2009199，须显式给出）
 * 可选：
 *   CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE   台账路径（缺省同 reporter 的默认路径）
 *   CL_LEDGER_MIGRATE_RECEIPT                     回执输出路径（缺省仅输出到标准输出）
 *   CL_MIGRATE_DROP_LEGACY_OPEN_INTENTS=<正整数>  丢弃旧开放 intent 的精确条数（无默认值；未设置则照旧拒绝）
 *   CL_MIGRATE_DROP_LEGACY_OPEN_INTENTS_LIST_SHA256=<64 位小写十六进制>
 *                                                 可选：intentId SHA256 列表摘要（仅在上一项存在时有效）
 *   丢弃范围仅限「开放状态且缺 clJob.sourceRows」的旧 intent；依据见 clLedgerMigrateV3.ts 文件头。
 *
 * 步骤：核对写者锁不存在 → 解析并转换（拒绝即退出 3，不备份、不写盘）→ 独占备份并回读核 SHA256 → 原子写 v3 → 回读校验。
 *   退出码：2 参数或路径拒绝；3 转换拒绝（含丢弃开关缺失、格式不对或条数不符）；4 备份核对失败；5 回读失败；6 写者锁存在（不清除）。
 * 回执不含私钥、助记词、令牌、地址、金额或 calldata 原文；丢弃物只以条数与 intentId SHA256 记入。
 */
import fs from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { parseIntervals } from './clIntervalModel'
import { fromDiskV3 } from './vdrDualCursor'
import { canonicalJson, ClLedgerMigrationRefused, migrateV2ToV3, sha256Hex, type LegacyOpenDrop } from './clLedgerMigrateV3'

const DEFAULT_STATE_FILE = path.join(homedir(), '.conet-validator-cl-reward-payout-state.json')
/** Lowest block the v3 ledger may hold as B: the deploy floor is not known here, so only non-negativity is enforced. */
const MIN_SEED = 0
const ENV_DROP_COUNT = 'CL_MIGRATE_DROP_LEGACY_OPEN_INTENTS'
const ENV_DROP_LIST_SHA256 = 'CL_MIGRATE_DROP_LEGACY_OPEN_INTENTS_LIST_SHA256'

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

/** A lock directory left by a running daemon, or a stale one: either way the ledger is not ours to rewrite. */
function writerLockPresent(lockDir: string): boolean {
	try {
		fs.lstatSync(lockDir)
		return true
	} catch (error) {
		return (error as NodeJS.ErrnoException)?.code !== 'ENOENT'
	}
}

/**
 * Reads the explicit drop switch. Unset means no drop. A switch that is set but malformed refuses (exit 3); it is never guessed.
 */
function readDropSwitch(): LegacyOpenDrop | undefined {
	const countRaw = process.env[ENV_DROP_COUNT]
	const listRaw = process.env[ENV_DROP_LIST_SHA256]
	if (countRaw === undefined) {
		if (listRaw !== undefined) fail(3, `refused: ${ENV_DROP_LIST_SHA256} is set without ${ENV_DROP_COUNT}`)
		return undefined
	}
	if (!/^[1-9][0-9]{0,5}$/.test(countRaw.trim())) fail(3, `refused: ${ENV_DROP_COUNT} must be a positive integer count (no default)`)
	const expectedListSha256 = listRaw === undefined ? undefined : listRaw.trim()
	if (expectedListSha256 !== undefined && !/^[0-9a-f]{64}$/.test(expectedListSha256)) {
		fail(3, `refused: ${ENV_DROP_LIST_SHA256} must be 64 lowercase hex characters`)
	}
	return { expectedCount: Number(countRaw.trim()), expectedListSha256 }
}

export function runClLedgerMigrateV3(): void {
	if (process.env.CL_LEDGER_MIGRATE_CONFIRM_OFFLINE !== '1') {
		fail(2, 'refused: set CL_LEDGER_MIGRATE_CONFIRM_OFFLINE=1 after the daemon is stopped')
	}
	const seedRaw = process.env.CATCHUP_SEED_BLOCK?.trim()
	if (!seedRaw || !/^[0-9]+$/.test(seedRaw)) fail(2, 'refused: CATCHUP_SEED_BLOCK must be set to a non-negative integer (no default)')
	const seed = Number(seedRaw)
	if (!Number.isSafeInteger(seed) || seed < MIN_SEED) fail(2, 'refused: CATCHUP_SEED_BLOCK out of range')
	const dropSwitch = readDropSwitch()

	const file = path.resolve(process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT_STATE_FILE?.trim() || DEFAULT_STATE_FILE)
	let st: fs.Stats
	try {
		st = fs.lstatSync(file)
	} catch {
		fail(2, 'refused: state file is missing')
	}
	if (!st.isFile() || st.isSymbolicLink()) fail(2, 'refused: state path is not a regular file')

	const lockDir = path.join(path.dirname(file), `.${path.basename(file)}.claim-writer-lock`)
	// The daemon holds its writer lock while it runs (reporter acquireStateWriterLease). A held or stale lock refuses: it is never cleared here.
	if (writerLockPresent(lockDir)) fail(6, 'refused: the writer lock of the daemon is present; stop the daemon first (the lock is never cleared automatically)')

	const source = fs.readFileSync(file)
	const sourceSha256 = sha256Hex(source.toString('utf8'))
	const stamp = new Date().toISOString().replace(/[:.]/g, '-')
	const migratedAt = new Date().toISOString()
	const backupPath = `${file}.v2-${stamp}.bak`

	// Validate before anything is written: a refused source leaves no backup and no changed file (exit 3).
	let raw: unknown
	try {
		raw = JSON.parse(source.toString('utf8'))
	} catch {
		fail(3, 'refused: source ledger is not valid JSON')
	}
	let result: ReturnType<typeof migrateV2ToV3>
	try {
		result = migrateV2ToV3(raw, { seedBlock: seed, sourceSha256, backupPath, migratedAt, dropLegacyOpenIntents: dropSwitch })
	} catch (error) {
		if (error instanceof ClLedgerMigrationRefused) fail(3, `refused: ${error.message}`, { code: error.code, detail: error.detail })
		throw error
	}

	// The converted image must also load under the runtime's own entry-by-entry checks, or nothing is backed up or written.
	try {
		fromDiskV3(result.ledger as Record<string, unknown>, MIN_SEED)
	} catch (error) {
		fail(3, `refused: converted ledger does not load: ${(error as Error).message}`)
	}

	// Only a validated source is backed up, exclusively, and the backup is read back before the replacement.
	writeExclusive(backupPath, source)
	fsyncPath(path.dirname(file))
	const backupSha = sha256Hex(fs.readFileSync(backupPath).toString('utf8'))
	if (backupSha !== sourceSha256) fail(4, 'refused: backup sha256 does not match the source')

	const body = Buffer.from(`${JSON.stringify(result.ledger, null, 2)}\n`, 'utf8')
	if (writerLockPresent(lockDir)) fail(6, 'refused after backup: the writer lock of the daemon appeared; the backup is kept, the ledger is unchanged')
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

if (require.main === module) runClLedgerMigrateV3()
