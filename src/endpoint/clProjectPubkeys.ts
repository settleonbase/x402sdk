/**
 * 项目公钥名单（CLS5 自旧守护库驱动模块迁出，原文不改）。
 * 判定输入 inProjectList 依赖本名单；直读路径仍经本模块取得名单哈希集合。
 * 名单以代码内钉定的 SHA256 与条数校验，环境变量 CONET_CL_PROJECT_PUBKEYS_FILE 只选路径，从不放宽校验。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const PUBKEY48_RE = /^0x[0-9a-fA-F]{96}$/

/** The project pubkey list is pinned in code. The file must match this SHA256 and count on every use. */
export const GUARDIAN_PROJECT_PUBKEYS_SHA256 = '5aee231a3d9337cb6b65d6d4d0b39293fcdc475c89737d5ea147bace4cb2584d'
export const GUARDIAN_PROJECT_PUBKEYS_COUNT = 2000
/** The packaged project pubkey list, relative to the compiled module (dist/endpoint) or the source tree (src/endpoint). */
export const GUARDIAN_PROJECT_PUBKEYS_DEFAULT_RELATIVE = path.join('deployments', 'conet-lab-mining-pool-pubkeys.json')

/**
 * Path of the project pubkey list. CONET_CL_PROJECT_PUBKEYS_FILE may point elsewhere, but the list is still checked against
 * the pinned SHA256 and count on every use: the environment selects a path, never a check.
 */
export function defaultProjectPubkeysFile(): string {
	const fromEnv = process.env.CONET_CL_PROJECT_PUBKEYS_FILE?.trim() ?? ''
	if (fromEnv) return fromEnv
	return path.join(__dirname, '..', '..', GUARDIAN_PROJECT_PUBKEYS_DEFAULT_RELATIVE)
}

/**
 * Loads the project validator pubkeys from a JSON file whose SHA256 must equal expectedSha256. The file needs a top-level
 * `count` equal to expectedCount and a top-level `pubkeys` array of exactly expectedCount unique 48-byte 0x hex strings.
 * Any mismatch throws. There is no default list and no partial result. Returned pubkeys are lowercase.
 */
export function loadProjectPubkeys(file: string, expectedSha256: string, expectedCount: number): string[] {
	if (!/^[0-9a-f]{64}$/i.test(expectedSha256)) throw new Error('loadProjectPubkeys: expectedSha256 is not a SHA256 hex digest')
	if (!Number.isSafeInteger(expectedCount) || expectedCount < 1) throw new Error('loadProjectPubkeys: expectedCount is invalid')
	const bytes = readFileSync(file)
	const sha = createHash('sha256').update(bytes).digest('hex')
	if (sha !== expectedSha256.toLowerCase()) throw new Error(`loadProjectPubkeys: SHA256 mismatch (file ${sha})`)
	let doc: unknown
	try {
		doc = JSON.parse(bytes.toString('utf8'))
	} catch {
		throw new Error('loadProjectPubkeys: file is not JSON')
	}
	if (typeof doc !== 'object' || doc === null) throw new Error('loadProjectPubkeys: top level is not an object')
	const obj = doc as { count?: unknown; pubkeys?: unknown }
	if (!Array.isArray(obj.pubkeys)) throw new Error('loadProjectPubkeys: top-level pubkeys array is missing')
	if (obj.count !== expectedCount) throw new Error(`loadProjectPubkeys: count ${String(obj.count)} is not ${expectedCount}`)
	if (obj.pubkeys.length !== expectedCount) {
		throw new Error(`loadProjectPubkeys: pubkeys has ${obj.pubkeys.length} entries, expected ${expectedCount}`)
	}
	const out: string[] = []
	const seen = new Set<string>()
	for (const p of obj.pubkeys) {
		if (typeof p !== 'string' || p.length !== 98 || !PUBKEY48_RE.test(p)) {
			throw new Error('loadProjectPubkeys: an entry is not a 48-byte 0x hex pubkey')
		}
		const k = p.toLowerCase()
		if (seen.has(k)) throw new Error('loadProjectPubkeys: duplicate pubkey')
		seen.add(k)
		out.push(k)
	}
	return out
}
