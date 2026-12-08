'use strict'

const crypto = require('node:crypto')

const REPORT_SCHEMA_VERSION = 1
const REPORT_MODES = Object.freeze(['DIRECTORY', 'FREEZE', 'MERGE_SCAN', 'CONTROLS', 'INTEGRATION'])
const REPORT_CONTEXTS = Object.freeze(['LOCAL', 'PUBLIC'])
const REPORT_STATUSES = Object.freeze(['PASS', 'FAIL'])
const CHECK_STATUSES = Object.freeze(['PASS', 'FAIL', 'NOT_RUN'])
const DIAGNOSTIC_KINDS = Object.freeze(['hit', 'structural', 'facility'])
const CONTROL_OUTCOMES = Object.freeze([
  'TARGET_CAUGHT', 'POSITIVE_OK', 'FACILITY_EXPECTED', 'TARGET_MISSING',
  'NON_TARGET_FAIL', 'FACILITY_FAIL', 'NOT_RUN',
])
const MAX_REPORT_BYTES = 16 * 1024 * 1024
const REF_CODES = Object.freeze({
  INVALID: 'REF_INVALID', UNREGISTERED: 'REMOTE_UNREGISTERED', MISMATCH: 'REF_MISMATCH',
  ABSENT: 'REF_ABSENT', UNREADABLE: 'REF_UNREADABLE',
})
const CHILD_ERRORS = Object.freeze({
  spawn: ['CHILD_SPAWN_FAILED', 'child launch failed'],
  timeout: ['CHILD_TIMEOUT', 'subprocess timeout'],
  signal: ['CHILD_SIGNAL', 'child terminated by signal'],
  exit: ['CHILD_EXIT', 'unexpected child exit'],
  outputLimit: ['CHILD_OUTPUT_LIMIT', 'child output limit exceeded'],
})

const TOP_KEYS = [
  'schemaVersion', 'mode', 'context', 'status', 'checkerVersion', 'listVersion',
  'checkerSha', 'listSha', 'policySha', 'source', 'exclusions', 'checks', 'controls', 'diagnostics',
]
const SOURCE_KEYS = [
  'remote', 'ref', 'commitOid', 'readbackOid', 'treeOid', 'packageSha', 'lockSha',
  'recipeSha', 'configSha', 'copyInventorySha', 'manifestSha',
]
const CHECK_KEYS = ['id', 'status', 'diagnostics']
const DIAGNOSTIC_KEYS = ['checkId', 'ruleId', 'path', 'subject', 'message', 'kind', 'count', 'line', 'column']
const CONTROL_KEYS = ['id', 'status', 'outcome', 'samples', 'observedDelta', 'diagnostics']
const SAMPLE_KEYS = ['clean', 'mutated', 'restored']
const OBSERVATION_KEYS = ['status', 'exitCode', 'diagnostics']
const DELTA_KEYS = ['checkId', 'ruleId', 'path', 'subject', 'kind', 'line', 'column', 'delta']

function contractError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}
function fail(code, message) { throw contractError(code, message) }
function isRecord(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) && !Buffer.isBuffer(value) }
function hasOwn(value, key) { return Object.prototype.hasOwnProperty.call(value, key) }
function isSafePositive(value) { return Number.isSafeInteger(value) && value > 0 }
function isSafeNonzero(value) { return Number.isSafeInteger(value) && value !== 0 }
function isSha(value) { return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) }
function isOid(value) { return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) }
function byteCompare(left, right) { return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8')) }
function exactKeys(value, required, optional = []) {
  if (!isRecord(value)) return false
  const allowed = new Set([...required, ...optional])
  for (const key of required) if (!hasOwn(value, key)) return false
  for (const key of Object.keys(value)) if (!allowed.has(key)) return false
  return true
}
function assertKeys(value, required, optional, label) {
  if (!exactKeys(value, required, optional)) fail('REPORT_SCHEMA_INVALID', `${label} fields are missing, extra, or invalid`)
}
function assertString(value, label, nonempty = true) {
  if (typeof value !== 'string' || (nonempty && value.length === 0)) fail('REPORT_SCHEMA_INVALID', `${label} must be ${nonempty ? 'a non-empty ' : 'a '}string`)
}
function assertNullableString(value, label) {
  if (value !== null && typeof value !== 'string') fail('REPORT_SCHEMA_INVALID', `${label} must be a string or null`)
}
function assertEnum(value, allowed, label) {
  if (!allowed.includes(value)) fail('REPORT_SCHEMA_INVALID', `${label} has an invalid value`)
}

// Strict JSON parser: JSON.parse alone silently accepts duplicate object keys.
function parseJsonNoDuplicate(text) {
  let i = 0
  const length = text.length
  function whitespace() { while (i < length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r' || text[i] === '\n')) i++ }
  function stringToken() {
    const start = i
    if (text[i] !== '"') throw new SyntaxError('expected string')
    i++
    while (i < length) {
      const c = text[i++]
      if (c === '"') return JSON.parse(text.slice(start, i))
      if (c === '\\') {
        if (i >= length) throw new SyntaxError('incomplete escape')
        i++
      } else if (c.charCodeAt(0) < 0x20) throw new SyntaxError('unescaped control character')
    }
    throw new SyntaxError('unterminated string')
  }
  function value() {
    whitespace()
    const c = text[i]
    if (c === '{') {
      i++
      whitespace()
      const result = {}
      const seen = new Set()
      if (text[i] === '}') { i++; return result }
      while (i < length) {
        whitespace()
        const key = stringToken()
        if (seen.has(key)) throw new SyntaxError(`duplicate JSON object key: ${key}`)
        seen.add(key)
        whitespace()
        if (text[i++] !== ':') throw new SyntaxError('expected colon')
        Object.defineProperty(result, key, { value: value(), enumerable: true, configurable: true, writable: true })
        whitespace()
        const separator = text[i++]
        if (separator === '}') return result
        if (separator !== ',') throw new SyntaxError('expected comma or closing brace')
      }
      throw new SyntaxError('unterminated object')
    }
    if (c === '[') {
      i++
      whitespace()
      const result = []
      if (text[i] === ']') { i++; return result }
      while (i < length) {
        result.push(value())
        whitespace()
        const separator = text[i++]
        if (separator === ']') return result
        if (separator !== ',') throw new SyntaxError('expected comma or closing bracket')
      }
      throw new SyntaxError('unterminated array')
    }
    if (c === '"') return stringToken()
    const rest = text.slice(i)
    const primitive = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(rest)
    if (!primitive) throw new SyntaxError('invalid JSON value')
    i += primitive[0].length
    return JSON.parse(primitive[0])
  }
  whitespace()
  const result = value()
  whitespace()
  if (i !== length) throw new SyntaxError('trailing data after JSON value')
  return result
}

function childFailure(processResult) {
  if (!processResult) return null
  if (processResult.spawnError || processResult.error) return CHILD_ERRORS.spawn
  if (processResult.timedOut || processResult.timeout) return CHILD_ERRORS.timeout
  if (processResult.signal) return CHILD_ERRORS.signal
  if (processResult.outputLimitExceeded) return CHILD_ERRORS.outputLimit
  const code = hasOwn(processResult, 'exitCode') ? processResult.exitCode : processResult.status
  if (code !== 0 && code !== 1) return CHILD_ERRORS.exit
  return null
}
function parseReportFrame(frame) {
  let bytes
  try { bytes = Buffer.isBuffer(frame) ? frame : Buffer.from(frame) } catch { fail('REPORT_SCHEMA_INVALID', 'invalid machine report: frame is not bytes') }
  if (bytes.length === 0) fail('REPORT_EMPTY', 'machine report empty')
  if (bytes.length > MAX_REPORT_BYTES) fail('REPORT_SCHEMA_INVALID', 'invalid machine report: frame exceeds output limit')
  if (bytes[bytes.length - 1] !== 0x0a) fail('REPORT_TRUNCATED', 'machine report truncated')
  if (bytes.length > 1 && bytes[bytes.length - 2] === 0x0a) fail('REPORT_SCHEMA_INVALID', 'invalid machine report: more than one frame terminator')
  let text
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytes.length - 1)) } catch { fail('REPORT_SCHEMA_INVALID', 'invalid machine report: frame is not valid UTF-8') }
  try { return parseJsonNoDuplicate(text) } catch (error) {
    fail('REPORT_SCHEMA_INVALID', `invalid machine report: ${error.message}`)
  }
}
function assertContext(report, expectedContext) {
  const expected = typeof expectedContext === 'string' ? { context: expectedContext } : (expectedContext || {})
  if (!isRecord(expected)) fail('REPORT_SCHEMA_INVALID', 'invalid machine report: expected context is invalid')
  const checks = ['mode', 'context', 'checkerVersion', 'listVersion', 'checkerSha', 'listSha', 'policySha']
  for (const key of checks) {
    if (hasOwn(expected, key) && report[key] !== expected[key]) fail('REPORT_SCHEMA_INVALID', `invalid machine report: ${key} does not match expected context`)
  }
  if (hasOwn(expected, 'source')) {
    if (!isRecord(expected.source)) fail('REPORT_SCHEMA_INVALID', 'invalid machine report: expected source is invalid')
    for (const key of SOURCE_KEYS) if (hasOwn(expected.source, key) && report.source[key] !== expected.source[key]) fail('REPORT_SCHEMA_INVALID', `invalid machine report: source.${key} does not match expected context`)
  }
}
function validateDiagnostic(item, expectedCheckId) {
  assertKeys(item, DIAGNOSTIC_KEYS.filter((key) => key !== 'line' && key !== 'column'), ['line', 'column'], 'diagnostic')
  for (const key of ['checkId', 'ruleId', 'path', 'subject', 'message']) assertString(item[key], `diagnostic.${key}`)
  assertEnum(item.kind, DIAGNOSTIC_KINDS, 'diagnostic.kind')
  if (!isSafePositive(item.count)) fail('REPORT_SCHEMA_INVALID', 'diagnostic.count must be a positive safe integer')
  if (hasOwn(item, 'line') && !isSafePositive(item.line)) fail('REPORT_SCHEMA_INVALID', 'diagnostic.line must be a positive safe integer')
  if (hasOwn(item, 'column') && (!hasOwn(item, 'line') || !isSafePositive(item.column))) fail('REPORT_SCHEMA_INVALID', 'diagnostic.column requires a positive line and column')
  if (!safeRepoPath(item.path)) fail('REPORT_SCHEMA_INVALID', `invalid machine report: diagnostic path is not canonical: ${item.path}`)
}
function safeRepoPath(value) {
  if (value.startsWith('@')) return /^@[A-Za-z0-9._/-]+$/.test(value) && !value.includes('/../') && !value.endsWith('/..')
  if (value.startsWith('refs/heads/')) return validBranchRef(value)
  if (value.startsWith('refs/tags/')) return false
  if (value.startsWith('/') || value.includes('\\') || value.includes('\0')) return false
  const parts = value.split('/')
  return parts.every((part) => part && part !== '.' && part !== '..')
}
function validateDelta(item) {
  assertKeys(item, DELTA_KEYS.filter((key) => key !== 'line' && key !== 'column'), ['line', 'column'], 'delta')
  for (const key of ['checkId', 'ruleId', 'path', 'subject']) assertString(item[key], `delta.${key}`)
  assertEnum(item.kind, DIAGNOSTIC_KINDS, 'delta.kind')
  if (!isSafeNonzero(item.delta)) fail('REPORT_SCHEMA_INVALID', 'delta.delta must be a non-zero signed safe integer')
  if (hasOwn(item, 'line') && !isSafePositive(item.line)) fail('REPORT_SCHEMA_INVALID', 'delta.line must be a positive safe integer')
  if (hasOwn(item, 'column') && (!hasOwn(item, 'line') || !isSafePositive(item.column))) fail('REPORT_SCHEMA_INVALID', 'delta.column requires a positive line and column')
  if (!safeRepoPath(item.path)) fail('REPORT_SCHEMA_INVALID', `invalid machine report: delta path is not canonical: ${item.path}`)
}
function validateObservation(value) {
  if (value === null) return
  assertKeys(value, OBSERVATION_KEYS, [], 'observation')
  assertEnum(value.status, REPORT_STATUSES, 'observation.status')
  if (value.exitCode !== null && (!Number.isSafeInteger(value.exitCode) || value.exitCode < 0)) fail('REPORT_SCHEMA_INVALID', 'observation.exitCode must be a non-negative integer or null')
  if (!Array.isArray(value.diagnostics)) fail('REPORT_SCHEMA_INVALID', 'observation.diagnostics must be an array')
  for (const diagnostic of value.diagnostics) validateDiagnostic(diagnostic, diagnostic && diagnostic.checkId)
}
function expectedControlStatus(outcome) {
  if (['TARGET_CAUGHT', 'POSITIVE_OK', 'FACILITY_EXPECTED'].includes(outcome)) return 'PASS'
  if (['TARGET_MISSING', 'NON_TARGET_FAIL', 'FACILITY_FAIL'].includes(outcome)) return 'FAIL'
  return 'NOT_RUN'
}
function validateSchema(report, expectedContext) {
  assertKeys(report, TOP_KEYS, [], 'report')
  if (report.schemaVersion !== REPORT_SCHEMA_VERSION || !Number.isSafeInteger(report.schemaVersion)) fail('REPORT_SCHEMA_INVALID', 'invalid machine report: schemaVersion must be integer 1')
  assertEnum(report.mode, REPORT_MODES, 'report.mode')
  assertEnum(report.context, REPORT_CONTEXTS, 'report.context')
  assertEnum(report.status, REPORT_STATUSES, 'report.status')
  for (const key of ['checkerVersion', 'listVersion']) assertString(report[key], `report.${key}`)
  for (const key of ['checkerSha', 'listSha', 'policySha']) if (!isSha(report[key])) fail('REPORT_SCHEMA_INVALID', `report.${key} must be a lowercase SHA-256`)
  assertKeys(report.source, SOURCE_KEYS, [], 'source')
  for (const key of ['remote', 'ref']) assertNullableString(report.source[key], `source.${key}`)
  for (const key of ['commitOid', 'readbackOid', 'treeOid']) if (report.source[key] !== null && !isOid(report.source[key])) fail('REPORT_SCHEMA_INVALID', `source.${key} must be a lowercase object ID or null`)
  for (const key of ['packageSha', 'lockSha', 'recipeSha', 'configSha', 'copyInventorySha', 'manifestSha']) if (report.source[key] !== null && !isSha(report.source[key])) fail('REPORT_SCHEMA_INVALID', `source.${key} must be a lowercase SHA-256 or null`)
  if (report.source.ref !== null && !(validBranchRef(report.source.ref) || report.source.ref.startsWith('@'))) fail('REPORT_SCHEMA_INVALID', 'invalid machine report: source.ref is not canonical')
  for (const key of ['remote', 'ref']) if (report.source[key] === '') fail('REPORT_SCHEMA_INVALID', `source.${key} cannot be an empty string`)
  for (const listName of ['exclusions', 'checks', 'controls', 'diagnostics']) if (!Array.isArray(report[listName])) fail('REPORT_SCHEMA_INVALID', `report.${listName} must be an array`)
  for (const item of report.exclusions) {
    assertString(item, 'report.exclusions item')
    if (!safeRepoPath(item)) fail('REPORT_SCHEMA_INVALID', `invalid machine report: exclusion path is not canonical: ${item}`)
  }
  for (const diagnostic of report.diagnostics) validateDiagnostic(diagnostic, diagnostic && diagnostic.checkId)
  for (const check of report.checks) {
    assertKeys(check, CHECK_KEYS, [], 'check')
    assertString(check.id, 'check.id')
    assertEnum(check.status, CHECK_STATUSES, 'check.status')
    if (!Array.isArray(check.diagnostics)) fail('REPORT_SCHEMA_INVALID', 'check.diagnostics must be an array')
    for (const diagnostic of check.diagnostics) validateDiagnostic(diagnostic, diagnostic && diagnostic.checkId)
  }
  for (const control of report.controls) {
    assertKeys(control, CONTROL_KEYS, [], 'control')
    assertString(control.id, 'control.id')
    assertEnum(control.status, CHECK_STATUSES, 'control.status')
    assertEnum(control.outcome, CONTROL_OUTCOMES, 'control.outcome')
    assertKeys(control.samples, SAMPLE_KEYS, [], 'control.samples')
    for (const phase of SAMPLE_KEYS) validateObservation(control.samples[phase])
    if (control.observedDelta !== null && !Array.isArray(control.observedDelta)) fail('REPORT_SCHEMA_INVALID', 'control.observedDelta must be an array or null')
    if (control.observedDelta) for (const delta of control.observedDelta) validateDelta(delta)
    if (!Array.isArray(control.diagnostics)) fail('REPORT_SCHEMA_INVALID', 'control.diagnostics must be an array')
    for (const diagnostic of control.diagnostics) validateDiagnostic(diagnostic, diagnostic && diagnostic.checkId)
  }
  assertContext(report, expectedContext)
}
function validateIdArrays(report, requiredChecks, requiredControlIds) {
  if (!Array.isArray(requiredChecks) || !Array.isArray(requiredControlIds)) fail('REPORT_SCHEMA_INVALID', 'invalid machine report: required ID lists must be arrays')
  for (const [kind, ids] of [['check', requiredChecks], ['control', requiredControlIds]]) {
    if (ids.some((id) => typeof id !== 'string' || id.length === 0)) fail('REPORT_SCHEMA_INVALID', `invalid machine report: required ${kind} IDs must be non-empty strings`)
    const duplicate = ids.filter((id, index) => ids.indexOf(id) !== index).sort(byteCompare)[0]
    if (duplicate !== undefined) fail('REQUIRED_ID_DUPLICATE', `duplicate ID in required ${kind} list: ${duplicate}`)
  }
  for (const [kind, records, required] of [['check', report.checks, requiredChecks], ['control', report.controls, requiredControlIds]]) {
    const ids = records.map((record) => record.id)
    const duplicate = ids.filter((id, index) => ids.indexOf(id) !== index).sort(byteCompare)[0]
    if (duplicate !== undefined) fail('REPORT_ID_DUPLICATE', `duplicate ${kind} ID: ${duplicate}`)
    const allowed = new Set(required)
    const unknown = [...new Set(ids.filter((id) => !allowed.has(id)))].sort(byteCompare)[0]
    if (unknown !== undefined) fail('REPORT_ID_UNKNOWN', `unexpected ${kind} ID: ${unknown}`)
    const present = new Set(ids)
    const missing = required.filter((id) => !present.has(id)).sort(byteCompare)[0]
    if (missing !== undefined) fail('REPORT_ID_MISSING', `missing required ${kind} ID: ${missing}`)
  }
}
function validateState(report, processResult) {
  for (const check of report.checks) {
    for (const diagnostic of check.diagnostics) if (diagnostic.checkId !== check.id) fail('REPORT_STATE_MISMATCH', `machine report state mismatch: diagnostic checkId does not match ${check.id}`)
    if ((check.status === 'PASS' && check.diagnostics.length !== 0) || (check.status === 'FAIL' && check.diagnostics.length === 0) || (check.status === 'NOT_RUN' && check.diagnostics.length !== 0)) fail('REPORT_STATE_MISMATCH', `machine report state mismatch: check ${check.id} status does not match diagnostics`)
  }
  for (const control of report.controls) {
    if (control.status !== expectedControlStatus(control.outcome)) fail('REPORT_STATE_MISMATCH', `machine report state mismatch: control ${control.id} status does not match outcome`)
    for (const phase of SAMPLE_KEYS) {
      const sample = control.samples[phase]
      if (sample && ((sample.status === 'PASS') !== (sample.diagnostics.length === 0))) fail('REPORT_STATE_MISMATCH', `machine report state mismatch: control ${control.id} ${phase} status does not match diagnostics`)
    }
    if ((control.status === 'PASS' && control.diagnostics.length !== 0) || (control.status === 'FAIL' && control.diagnostics.length === 0)) fail('REPORT_STATE_MISMATCH', `machine report state mismatch: control ${control.id} status does not match diagnostics`)
    if (control.outcome === 'NOT_RUN' && (control.observedDelta !== null || SAMPLE_KEYS.some((phase) => control.samples[phase] !== null))) fail('REPORT_STATE_MISMATCH', `machine report state mismatch: control ${control.id} NOT_RUN contains observations`)
    if (control.outcome !== 'NOT_RUN' && (control.observedDelta === null || SAMPLE_KEYS.some((phase) => control.samples[phase] === null))) fail('REPORT_STATE_MISMATCH', `machine report state mismatch: control ${control.id} lacks required observations`)
  }
  const processCode = processResult && (hasOwn(processResult, 'exitCode') ? processResult.exitCode : processResult.status)
  if (processCode !== undefined && processCode !== null && processCode !== (report.status === 'PASS' ? 0 : 1)) fail('REPORT_STATE_MISMATCH', `machine report state mismatch: report ${report.status} does not match child exit ${processCode}`)
  const checkFailure = report.checks.some((check) => check.status === 'FAIL')
  const checkNotRun = report.checks.some((check) => check.status === 'NOT_RUN')
  const controlFailure = report.controls.some((control) => control.status === 'FAIL')
  const controlNotRun = report.controls.some((control) => control.status === 'NOT_RUN')
  const blocked = report.diagnostics.length > 0
  if (report.status === 'PASS' && (checkFailure || checkNotRun || controlFailure || controlNotRun || blocked)) fail('REPORT_STATE_MISMATCH', 'machine report state mismatch: PASS requires every check and control to pass without top-level diagnostics')
  if (report.status === 'FAIL' && !checkFailure && !controlFailure && !blocked) fail('REPORT_STATE_MISMATCH', 'machine report state mismatch: FAIL has no blocking diagnostic or failed check/control')
}
function validateReport(report, requiredChecks, requiredControlIds, expectedContext = {}) {
  const processResult = expectedContext && expectedContext.processResult
  const processProblem = childFailure(processResult)
  if (processProblem) fail(processProblem[0], processProblem[1])
  let parsed = report
  const frame = expectedContext && hasOwn(expectedContext, 'frameBytes') ? expectedContext.frameBytes : (Buffer.isBuffer(report) || typeof report === 'string' ? report : null)
  if (frame !== null) parsed = parseReportFrame(frame)
  else if (expectedContext && expectedContext.frameReceived === false) fail('REPORT_EMPTY', 'machine report empty')
  if (parsed === null || parsed === undefined) fail('REPORT_EMPTY', 'machine report empty')
  if (!isRecord(parsed)) fail('REPORT_SCHEMA_INVALID', 'invalid machine report: report must be a JSON object')
  validateSchema(parsed, expectedContext)
  validateIdArrays(parsed, requiredChecks, requiredControlIds)
  validateState(parsed, processResult)
  return parsed
}

function validBranchRef(ref) {
  if (typeof ref !== 'string' || !ref.startsWith('refs/heads/') || ref.length <= 'refs/heads/'.length) return false
  if (ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.') || ref.includes('//') || ref.includes('..') || ref.includes('@{') || /[\x00-\x20\x7f~^:?*\[\\]/.test(ref)) return false
  const parts = ref.split('/')
  if (parts.some((part) => !part || part.startsWith('.') || part.endsWith('.lock'))) return false
  return true
}
function publicGitHubRemote(remote) {
  if (typeof remote !== 'string') return false
  try {
    const parsed = new URL(remote)
    return parsed.protocol === 'https:' && parsed.hostname === 'github.com' && parsed.port === '' && parsed.username === '' && parsed.password === '' && parsed.search === '' && parsed.hash === '' && /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/.test(parsed.pathname) && !parsed.pathname.includes('..')
  } catch { return false }
}
function validateRemoteRef(request, readback) {
  const input = isRecord(request) ? request : {}
  const remote = typeof input.remote === 'string' ? input.remote : null
  const ref = typeof input.ref === 'string' ? input.ref : null
  const expectedOid = typeof input.expectedOid === 'string' ? input.expectedOid : null
  const result = (ok, code, actualOid, message) => ({ ok, code, message, remote, ref, expectedOid, actualOid })
  if (!validBranchRef(ref) || !isOid(expectedOid)) return result(false, REF_CODES.INVALID, null, 'ref must be a syntactically valid full refs/heads name')
  if (!publicGitHubRemote(remote)) return result(false, REF_CODES.UNREGISTERED, null, 'remote is not a registered public GitHub HTTPS URL')
  const raw = isRecord(readback) ? readback : {}
  const exitCode = hasOwn(raw, 'exitCode') ? raw.exitCode : raw.status
  const spawnFailed = Boolean(raw.spawnError || raw.error)
  const unreadable = () => result(false, REF_CODES.UNREADABLE, null, `remote ref unreadable: ${ref}`)
  if (spawnFailed || raw.timedOut || raw.timeout || raw.signal || raw.outputLimitExceeded || raw.protocolError) return unreadable()
  const stdout = Buffer.isBuffer(raw.stdout) ? raw.stdout.toString('utf8') : (typeof raw.stdout === 'string' ? raw.stdout : null)
  if (exitCode === 2 && stdout === '') return result(false, REF_CODES.ABSENT, null, `remote ref missing: ${ref}`)
  if (exitCode !== 0 || stdout === null) return unreadable()
  const match = /^([0-9a-f]{40})\t([^\r\n]+)\n$/.exec(stdout)
  if (!match || match[2] !== ref) return unreadable()
  const actualOid = match[1]
  if (actualOid !== expectedOid) return result(false, REF_CODES.MISMATCH, actualOid, `remote ref mismatch: ${ref} expected ${expectedOid}, got ${actualOid}`)
  return result(true, null, actualOid, null)
}

function tupleKey(item, fields) { return JSON.stringify(fields.map((field) => hasOwn(item, field) ? item[field] : null)) }
function mergeKey(item) { return tupleKey(item, ['checkId', 'path', 'ruleId', 'subject']) }
function controlKey(item) { return tupleKey(item, ['checkId', 'kind', 'ruleId', 'path', 'line', 'column', 'subject']) }
function aggregate(items, keyFn, valueField) {
  const map = new Map()
  for (const item of items) {
    const key = keyFn(item)
    const existing = map.get(key)
    if (existing) existing.count += item[valueField]
    else map.set(key, { item, count: item[valueField] })
  }
  return map
}
function compareCounts(before, after, keyFn, valueField, fields) {
  const left = aggregate(before, keyFn, valueField)
  const right = aggregate(after, keyFn, valueField)
  const output = []
  for (const key of [...new Set([...left.keys(), ...right.keys()])].sort(byteCompare)) {
    const oldCount = left.get(key)?.count || 0
    const newCount = right.get(key)?.count || 0
    const delta = newCount - oldCount
    if (delta !== 0) {
      const source = right.get(key)?.item || left.get(key).item
      const item = {}
      for (const field of fields) if (hasOwn(source, field)) item[field] = source[field]
      item.delta = delta
      output.push(item)
    }
  }
  return output
}
function compareDeltas(actual, expected) {
  const a = new Map(actual.map((item) => [controlKey(item), item.delta]))
  const e = new Map(expected.map((item) => [controlKey(item), item.delta]))
  if (a.size !== e.size) return false
  for (const [key, delta] of e) if (a.get(key) !== delta) return false
  return true
}
function scenarioDiagnostic(spec, outcome, message, kind) {
  return {
    checkId: 'CONTROLS', ruleId: outcome, path: '@report/controls', subject: spec.id,
    message, kind, count: 1,
  }
}
function normalizeObservation(observation, id) {
  if (!isRecord(observation) || !REPORT_STATUSES.includes(observation.status) || !Array.isArray(observation.diagnostics)) return null
  const exitCode = hasOwn(observation, 'exitCode') ? observation.exitCode : null
  if (exitCode !== null && (!Number.isSafeInteger(exitCode) || exitCode < 0)) return null
  for (const diagnostic of observation.diagnostics) {
    try { validateDiagnostic(diagnostic, diagnostic.checkId) } catch { return null }
  }
  if ((observation.status === 'PASS') !== (observation.diagnostics.length === 0)) return null
  return { status: observation.status, exitCode, diagnostics: observation.diagnostics.map((d) => ({ ...d })) }
}
async function runScenario(spec, cleanFactory) {
  const base = { id: isRecord(spec) && typeof spec.id === 'string' ? spec.id : 'UNKNOWN', status: 'FAIL', outcome: 'FACILITY_FAIL', samples: { clean: null, mutated: null, restored: null }, observedDelta: null, diagnostics: [] }
  if (!isRecord(spec) || typeof spec.id !== 'string' || !spec.id || !['negative', 'positive', 'facility'].includes(spec.mode) || !Array.isArray(spec.target) || !Array.isArray(spec.related) || typeof cleanFactory !== 'function') {
    base.diagnostics = [scenarioDiagnostic({ id: base.id }, 'FACILITY_FAIL', 'untrusted scenario specification or clean factory', 'facility')]
    return base
  }
  if (spec.notRun === true || spec.run === false) {
    base.status = 'NOT_RUN'
    base.outcome = 'NOT_RUN'
    return base
  }
  let boundary
  try { boundary = await cleanFactory(spec) } catch (error) {
    base.diagnostics = [scenarioDiagnostic(spec, 'FACILITY_FAIL', `scenario setup failed: ${error && error.message ? error.message : 'unknown error'}`, 'facility')]
    return base
  }
  if (!boundary || typeof boundary.run !== 'function' || typeof boundary.mutate !== 'function' || typeof boundary.restore !== 'function') {
    base.diagnostics = [scenarioDiagnostic(spec, 'FACILITY_FAIL', 'scenario boundary lacks run/mutate/restore methods', 'facility')]
    return base
  }
  try {
    base.samples.clean = normalizeObservation(await boundary.run('clean'), spec.id)
    if (!base.samples.clean) throw new Error('clean observation unavailable or invalid')
    await boundary.mutate(spec.mutation)
    base.samples.mutated = normalizeObservation(await boundary.run('mutated'), spec.id)
    if (!base.samples.mutated) throw new Error('mutated observation unavailable or invalid')
    await boundary.restore()
    base.samples.restored = normalizeObservation(await boundary.run('restored'), spec.id)
    if (!base.samples.restored) throw new Error('restored observation unavailable or invalid')
    const before = base.samples.clean.diagnostics
    const after = base.samples.mutated.diagnostics
    base.observedDelta = compareCounts(before, after, controlKey, 'count', ['checkId', 'kind', 'ruleId', 'path', 'line', 'column', 'subject'])
    const allGreenExceptExpectedFacility = base.samples.clean.status === 'PASS' && base.samples.restored.status === 'PASS'
    const expected = [...spec.target, ...spec.related]
    const exact = compareDeltas(base.observedDelta, expected)
    const targetKeys = new Set(spec.target.map(controlKey))
    const targetSeen = base.observedDelta.some((item) => targetKeys.has(controlKey(item)) && item.delta > 0)
    const unexpectedFacility = [base.samples.clean, base.samples.mutated, base.samples.restored].some((sample) => sample.status === 'FAIL' && sample.diagnostics.some((d) => d.kind === 'facility'))
    if (spec.mode === 'positive') {
      base.outcome = allGreenExceptExpectedFacility && base.samples.mutated.status === 'PASS' && base.observedDelta.length === 0 && spec.target.length === 0 && spec.related.length === 0 ? 'POSITIVE_OK' : 'NON_TARGET_FAIL'
    } else if (spec.mode === 'facility') {
      const facilityOnly = base.observedDelta.length > 0 && base.observedDelta.every((delta) => delta.kind === 'facility')
      base.outcome = allGreenExceptExpectedFacility && base.samples.mutated.status === 'FAIL' && facilityOnly && exact ? 'FACILITY_EXPECTED' : (unexpectedFacility ? 'FACILITY_FAIL' : 'NON_TARGET_FAIL')
    } else if (unexpectedFacility) {
      base.outcome = 'FACILITY_FAIL'
    } else if (!allGreenExceptExpectedFacility) {
      base.outcome = 'NON_TARGET_FAIL'
    } else if (exact && base.samples.mutated.status === 'FAIL') {
      base.outcome = 'TARGET_CAUGHT'
    } else if (!targetSeen) {
      base.outcome = base.observedDelta.some((delta) => !targetKeys.has(controlKey(delta))) ? 'NON_TARGET_FAIL' : 'TARGET_MISSING'
    } else {
      base.outcome = 'NON_TARGET_FAIL'
    }
  } catch (error) {
    base.outcome = 'FACILITY_FAIL'
    base.observedDelta = null
    base.diagnostics = [scenarioDiagnostic(spec, 'FACILITY_FAIL', `scenario observation unavailable: ${error && error.message ? error.message : 'unknown error'}`, 'facility')]
  }
  base.status = expectedControlStatus(base.outcome)
  if (base.status === 'FAIL' && base.diagnostics.length === 0) {
    const message = base.outcome === 'TARGET_MISSING' ? 'target diagnostic absent' : base.outcome === 'NON_TARGET_FAIL' ? 'unexpected finding delta' : 'unexpected facility failure or untrusted observation'
    const kind = base.outcome === 'FACILITY_FAIL' ? 'facility' : 'structural'
    base.diagnostics = [scenarioDiagnostic(spec, base.outcome, message, kind)]
  }
  return base
}

function mergeDiagnostic(code, message, source, kind = 'structural') {
  return { checkId: 'DUAL', ruleId: code, path: source && source.ref ? source.ref : '@merge', subject: source && source.ref ? source.ref : code, message, kind, count: 1 }
}
function hitDiagnostics(report) {
  const output = []
  for (const check of report.checks) for (const diagnostic of check.diagnostics) if (diagnostic.kind === 'hit') output.push(diagnostic)
  return output
}
function positiveHitDeltas(mainReport, candidateReport) {
  const before = aggregate(hitDiagnostics(mainReport), mergeKey, 'count')
  const after = aggregate(hitDiagnostics(candidateReport), mergeKey, 'count')
  const added = []
  for (const key of [...after.keys()].sort(byteCompare)) {
    const item = after.get(key).item
    const mainCount = before.get(key)?.count || 0
    const candidateCount = after.get(key).count
    const delta = Math.max(0, candidateCount - mainCount)
    if (delta > 0) added.push({ checkId: item.checkId, path: item.path, ruleId: item.ruleId, subject: item.subject, mainCount, candidateCount, delta })
  }
  return added
}
function scanUsable(report) {
  if (!report) return false
  if (report.diagnostics.some((d) => d.kind === 'structural' || d.kind === 'facility')) return false
  if (report.checks.some((check) => check.diagnostics.some((d) => d.kind === 'structural' || d.kind === 'facility'))) return false
  if (report.checks.some((check) => check.status === 'NOT_RUN')) return false
  if (report.controls.some((control) => control.status !== 'PASS')) return false
  return true
}
async function readAndValidateRef(source, services) {
  const raw = await services.readRemoteRef({ remote: source.remote, ref: source.ref, expectedOid: source.oid })
  return validateRemoteRef({ remote: source.remote, ref: source.ref, expectedOid: source.oid }, raw)
}
function scanCallResult(value, services, source) {
  if (value === null || value === undefined) return null
  const report = isRecord(value) && hasOwn(value, 'report') ? value.report : value
  const scoped = source && source.ref === '@report/controls' && services.controls ? services.controls : services
  const expected = typeof scoped.expectedContext === 'function' ? scoped.expectedContext(source) : (scoped.expectedContext || {})
  const context = { ...(isRecord(expected) ? expected : {}) }
  if (isRecord(value) && hasOwn(value, 'processResult')) context.processResult = value.processResult
  if (isRecord(value) && hasOwn(value, 'frameBytes')) context.frameBytes = value.frameBytes
  return validateReport(report, scoped.requiredChecks || [], scoped.requiredControlIds || [], context)
}
async function compareForMerge({ main, candidate, objects, reviewedPolicy }, services) {
  const result = { mainScan: null, candidateScan: null, controlReport: null, sameCommit: Boolean(main && candidate && main.oid === candidate.oid), added: null, decision: 'FAIL', diagnostics: [] }
  const svc = services || {}
  if (!main || !candidate || !objects || !reviewedPolicy || typeof svc.readRemoteRef !== 'function' || typeof svc.scan !== 'function') {
    result.diagnostics.push(mergeDiagnostic('FACILITY_FAIL', 'comparison services or locked source are unavailable', null, 'facility'))
    return result
  }
  if (main.ref !== 'refs/heads/main' || !isOid(main.oid) || !isOid(candidate.oid) || !validBranchRef(candidate.ref)) {
    result.diagnostics.push(mergeDiagnostic('REF_INVALID', 'merge sources must use valid locked refs and main must be refs/heads/main', main))
    return result
  }
  let mainInitial
  let candidateInitial
  try {
    mainInitial = await readAndValidateRef(main, svc)
    if (!mainInitial.ok) result.diagnostics.push(mergeDiagnostic(mainInitial.code, mainInitial.message, main, mainInitial.code === REF_CODES.UNREADABLE ? 'facility' : 'structural'))
    candidateInitial = await readAndValidateRef(candidate, svc)
    if (!candidateInitial.ok) result.diagnostics.push(mergeDiagnostic(candidateInitial.code, candidateInitial.message, candidate, candidateInitial.code === REF_CODES.UNREADABLE ? 'facility' : 'structural'))
  } catch (error) {
    result.diagnostics.push(mergeDiagnostic('REF_UNREADABLE', `remote ref unreadable: ${main.ref}`, main, 'facility'))
    return result
  }
  if (!mainInitial.ok || !candidateInitial.ok) return result
  const controlsTask = typeof svc.runControls === 'function' ? svc.runControls({ main, candidate, objects, reviewedPolicy }) : Promise.resolve(null)
  let mainRaw
  let candidateRaw
  try {
    ;[mainRaw, candidateRaw] = await Promise.all([
      svc.scan({ source: main, objects, reviewedPolicy, side: 'main' }),
      svc.scan({ source: candidate, objects, reviewedPolicy, side: 'candidate' }),
    ])
    result.mainScan = scanCallResult(mainRaw, svc, main)
    result.candidateScan = scanCallResult(candidateRaw, svc, candidate)
  } catch (error) {
    result.diagnostics.push(mergeDiagnostic('SCAN_INVALID', `scan report unavailable or invalid: ${error && error.code ? error.code : 'REPORT_SCHEMA_INVALID'}`, null, 'facility'))
  }
  try {
    const controlsRaw = await controlsTask
    result.controlReport = controlsRaw ? scanCallResult(controlsRaw, svc.controls || svc, { remote: null, ref: '@report/controls', oid: null }) : null
  } catch (error) {
    result.diagnostics.push(mergeDiagnostic('CONTROL_REPORT_INVALID', 'control report unavailable or invalid', null, 'facility'))
  }
  if (!scanUsable(result.mainScan)) result.diagnostics.push(mergeDiagnostic('BASELINE_UNAVAILABLE', 'baseline scan unusable', main))
  if (!scanUsable(result.candidateScan)) result.diagnostics.push(mergeDiagnostic('CANDIDATE_UNAVAILABLE', 'candidate scan unusable', candidate))
  if (!result.controlReport || result.controlReport.status !== 'PASS') result.diagnostics.push(mergeDiagnostic('CONTROL_REPORT_INVALID', 'required comparison controls did not pass', null, 'facility'))
  if (result.mainScan && result.candidateScan && scanUsable(result.mainScan) && scanUsable(result.candidateScan)) result.added = positiveHitDeltas(result.mainScan, result.candidateScan)
  let mainFinal
  let candidateFinal
  try {
    mainFinal = await readAndValidateRef(main, svc)
    candidateFinal = await readAndValidateRef(candidate, svc)
    if (!mainFinal.ok) {
      const code = mainFinal.code === REF_CODES.MISMATCH ? 'MAIN_HEAD_MOVED' : mainFinal.code
      const message = code === 'MAIN_HEAD_MOVED' ? 'main head changed; rescan required' : mainFinal.message
      result.diagnostics.push(mergeDiagnostic(code, message, main, code === REF_CODES.UNREADABLE ? 'facility' : 'structural'))
    }
    if (!candidateFinal.ok) {
      const code = candidateFinal.code === REF_CODES.MISMATCH ? 'CANDIDATE_HEAD_MOVED' : candidateFinal.code
      const message = code === 'CANDIDATE_HEAD_MOVED' ? 'candidate head changed; rescan required' : candidateFinal.message
      result.diagnostics.push(mergeDiagnostic(code, message, candidate, code === REF_CODES.UNREADABLE ? 'facility' : 'structural'))
    }
  } catch {
    result.diagnostics.push(mergeDiagnostic('REF_UNREADABLE', `remote ref unreadable: ${main.ref}`, main, 'facility'))
  }
  const moved = !mainFinal?.ok || !candidateFinal?.ok
  result.decision = !moved && result.mainScan && result.candidateScan && scanUsable(result.mainScan) && scanUsable(result.candidateScan) && result.controlReport && result.controlReport.status === 'PASS' && result.added !== null && result.added.length === 0 && result.diagnostics.length === 0 ? 'PASS' : 'FAIL'
  return result
}

function renderCheck(id, message, status) {
  if (!['PASS', 'FAIL', 'NOT_RUN'].includes(status)) throw new TypeError('invalid check status')
  return `CHECK ${id} ${singleLine(message)} ${status}`
}
function renderControl(id, outcome, message, status) {
  if (!CONTROL_OUTCOMES.includes(outcome) || !['PASS', 'FAIL', 'NOT_RUN'].includes(status)) throw new TypeError('invalid control status or outcome')
  return `CONTROL ${id} outcome=${outcome} ${singleLine(message)} ${status}`
}
function renderDetail(checkId, message) { return `detail check=${checkId} ${singleLine(message)}` }
function singleLine(value) { return String(value).replace(/[\r\n]+/g, ' ').trim() }
function renderResult(status) {
  if (status !== 'PASS' && status !== 'FAIL') throw new TypeError('invalid result status')
  return `RESULT ${status}`
}

module.exports = {
  REPORT_SCHEMA_VERSION, REPORT_MODES, REPORT_CONTEXTS, REPORT_STATUSES, CHECK_STATUSES,
  DIAGNOSTIC_KINDS, CONTROL_OUTCOMES, REF_CODES, MAX_REPORT_BYTES,
  validateReport, parseReportFrame, validateRemoteRef, validBranchRef, compareForMerge,
  mergeKey, controlKey, positiveHitDeltas, runScenario,
  renderCheck, renderControl, renderDetail, renderResult,
}
