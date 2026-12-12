import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const DEFAULT_PG_URL_FILE_REL_TO_HOME = ['beamio-api-release', 'config', 'pg-url'] as const
export const PG_URL_FILE_ENV_KEY = 'BEAMIO_PG_URL_FILE'

export type ResolvePgConnectionOptions = {
  env?: NodeJS.ProcessEnv
  homedir?: string
  expectedUid?: number
}

function fail(code: string): never {
  throw new Error(`PG-URL-CONFIG-ERROR: ${code}`)
}

export function resolveBeamioPgConnectionString(options?: ResolvePgConnectionOptions): string {
  const env = options?.env ?? process.env
  const configured = env[PG_URL_FILE_ENV_KEY]?.trim()
  const filePath = configured
    ? configured
    : path.join(options?.homedir ?? os.homedir(), ...DEFAULT_PG_URL_FILE_REL_TO_HOME)

  if (!path.isAbsolute(filePath) || filePath.split(/[\\/]/).includes('..')) fail('PG_URL_PATH_REJECTED')

  let stat: fs.Stats
  try {
    stat = fs.lstatSync(filePath)
  } catch {
    fail('PG_URL_FILE_MISSING')
  }
  if (stat!.isSymbolicLink()) fail('PG_URL_FILE_SYMLINK_REJECTED')
  if (!stat!.isFile()) fail('PG_URL_FILE_TYPE_REJECTED')
  if ((stat!.mode & 0o777) !== 0o600) fail('PG_URL_FILE_PERMISSION_REJECTED')
  const uid = options?.expectedUid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined)
  if (uid === undefined || stat!.uid !== uid) fail('PG_URL_FILE_OWNER_REJECTED')

  let data: Buffer
  try {
    data = fs.readFileSync(filePath)
  } catch {
    fail('PG_URL_FORMAT_REJECTED')
  }
  if (data!.includes(0)) fail('PG_URL_FORMAT_REJECTED')
  const text = data!.toString('utf8')
  const value = text.endsWith('\r\n') ? text.slice(0, -2) : text.endsWith('\n') ? text.slice(0, -1) : text
  if (!value || /[\r\n\t\0\\\s]/.test(value)) fail('PG_URL_FORMAT_REJECTED')
  if (!/^postgres(?:ql)?:\/\//.test(value)) fail('PG_URL_FORMAT_REJECTED')

  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    fail('PG_URL_FORMAT_REJECTED')
  }
  if (!['postgres:', 'postgresql:'].includes(parsed!.protocol) || parsed!.hash) fail('PG_URL_FORMAT_REJECTED')
  const hosts = parsed!.searchParams.getAll('host')
  if (hosts.length > 1 || (parsed!.search && !(hosts.length === 1 && parsed!.searchParams.size === 1))) fail('PG_URL_FORMAT_REJECTED')
  if (hosts.length === 1) {
    const socketDir = hosts[0]
    if (!path.isAbsolute(socketDir)) fail('PG_URL_HOST_REJECTED')
    try {
      const socketStat = fs.lstatSync(socketDir)
      if (!socketStat.isDirectory() || socketStat.isSymbolicLink()) fail('PG_URL_HOST_REJECTED')
    } catch {
      fail('PG_URL_HOST_REJECTED')
    }
  } else if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed!.hostname)) {
    fail('PG_URL_HOST_REJECTED')
  }
  return value
}
