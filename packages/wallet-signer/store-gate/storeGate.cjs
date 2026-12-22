#!/usr/bin/env node
'use strict'
// Read-only storage gate for the signer store (S62-B). Two parts:
//   evaluate(input)  pure function: decides PASS / WARN / BLOCK from measurements it is given
//   main()           CLI: takes the real measurements (statfs, mountinfo, file sizes, sha256) and prints the verdict
// Thresholds: secure volume usage >= 75% WARN, >= 85% BLOCK for routine release. Journal bytes >= limit BLOCK.
// Missing measurements BLOCK, never pass. Phases: source (before the move, old copies) and target (after the move,
// new copies). A phase other than the one the release step requires BLOCKs.
// Exit codes: 0 PASS or WARN, 2 BLOCK, 1 usage or I/O error. Nothing here writes, renames or deletes.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const DEFAULT_LIMIT_BYTES = 512 * 1024 * 1024
const WARN_PCT = 75
const BLOCK_PCT = 85
const PHASES = ['source', 'target']

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v)
}

// usage in exact integer arithmetic: used*100 >= pct*total, so 74.9 is never read as 75
function atLeastPct(used, avail, pct) {
  return used * 100 >= pct * (used + avail)
}

function evaluate(input) {
  const blockers = []
  const warnings = []
  const lines = []
  const add = (ok, text) => lines.push(`${ok}  ${text}`)
  const block = (code, text) => {
    blockers.push(code)
    add('BLOCK', `${code}: ${text}`)
  }
  const warn = (code, text) => {
    warnings.push(code)
    add('WARN', `${code}: ${text}`)
  }

  if (!PHASES.includes(input.phase) || input.phase !== input.requiredPhase) {
    block('phase_mismatch', `ran phase "${input.phase}", release requires "${input.requiredPhase}"`)
  }

  const s = input.secure
  if (!s || !isNum(s.usedBytes) || !isNum(s.availBytes) || s.usedBytes + s.availBytes <= 0) {
    block('missing_secure_usage', 'secure volume usage is not measured')
  } else if (atLeastPct(s.usedBytes, s.availBytes, BLOCK_PCT)) {
    block('secure_usage_at_or_above_85', `secure volume is at or above ${BLOCK_PCT}%, routine release blocked`)
  } else if (atLeastPct(s.usedBytes, s.availBytes, WARN_PCT)) {
    warn('secure_usage_at_or_above_75', `secure volume is at or above ${WARN_PCT}%, follow up`)
  } else {
    add('PASS', `secure usage below ${WARN_PCT}%`)
  }
  if (!s || typeof s.source !== 'string' || s.source === '') block('missing_secure_source', 'secure mount source is not measured')

  const j = input.journal
  const limit = isNum(input.limitBytes) ? input.limitBytes : DEFAULT_LIMIT_BYTES
  if (!j || !isNum(j.bytes)) {
    block('missing_journal_bytes', 'txjournal byte count is not measured')
  } else if (j.bytes >= limit) {
    block('journal_at_or_above_limit', `txjournal ${j.bytes} bytes is at or above ${limit}`)
  } else {
    add('PASS', `txjournal ${j.bytes} bytes below limit ${limit}`)
  }

  let growth = 'unmeasured: no previous sample given'
  if (input.sample && isNum(input.sample.atMs) && isNum(input.sample.bytes) && j && isNum(j.bytes)) {
    const hours = (input.nowMs - input.sample.atMs) / 3600000
    if (hours <= 0) {
      block('sample_order', 'previous sample is not earlier than the current one')
    } else {
      const rate = (j.bytes - input.sample.bytes) / hours
      if (rate <= 0) growth = `no growth over ${hours.toFixed(3)} h`
      else {
        const etaHours = (limit - j.bytes) / rate
        growth = `${rate.toFixed(0)} bytes/h over ${hours.toFixed(3)} h; reaches limit in ${etaHours.toFixed(1)} h`
      }
    }
  }
  add('INFO', `growth: ${growth}`)

  if (input.phase === 'target') {
    const st = input.store
    if (!st || typeof st.source !== 'string' || st.source === '') {
      block('missing_store_source', 'store mount source is not measured')
    } else if (st.source !== input.expectStoreSource) {
      block('wrong_store_volume', `store is on ${st.source}, expected ${input.expectStoreSource}`)
    } else if (st.source === (s && s.source)) {
      block('store_on_secure_volume', 'store sits on the encrypted volume source')
    } else {
      add('PASS', `store on expected source ${st.source}`)
    }
    if (!Array.isArray(input.manifest) || input.manifest.length === 0) {
      block('missing_manifest', 'source records are not given, target cannot be compared')
    } else if (!Array.isArray(input.measured)) {
      block('missing_target_measurement', 'target files are not measured')
    } else {
      for (const want of input.manifest) {
        const got = input.measured.find((m) => m.name === want.name)
        if (!got || !isNum(got.bytes) || typeof got.sha256 !== 'string') {
          block('missing_target_measurement', `${want.name} is not measured in the store`)
        } else if (got.bytes !== want.bytes || got.sha256 !== want.sha256) {
          block('target_mismatch', `${want.name} bytes or sha256 differ from the source record`)
        } else {
          add('PASS', `${want.name} matches the source record (${got.bytes} bytes)`)
        }
      }
    }
  }

  const verdict = blockers.length > 0 ? 'BLOCK' : warnings.length > 0 ? 'WARN' : 'PASS'
  return { verdict, exitCode: verdict === 'BLOCK' ? 2 : 0, blockers, warnings, lines, growth }
}

// ---- real measurements for the CLI --------------------------------------------------------------------------

function unescapeMount(v) {
  return v.replace(/\\040/g, ' ').replace(/\\011/g, '\t').replace(/\\012/g, '\n').replace(/\\134/g, '\\')
}

// longest mount point covering target, source field after the " - " separator (proc(5))
function mountSourceFor(text, target) {
  const want = path.resolve(target)
  let best
  for (const line of text.split('\n')) {
    const parts = line.split(' ')
    const sep = parts.indexOf('-')
    if (sep < 5 || !parts[sep + 2]) continue
    const mnt = unescapeMount(parts[4] || '')
    const covers = want === mnt || (mnt === '/' ? true : want.startsWith(`${mnt}/`))
    if (!covers) continue
    if (!best || mnt.length >= best.len) best = { len: mnt.length, source: unescapeMount(parts[sep + 2]) }
  }
  return best && best.source
}

function sha256File(p) {
  const h = crypto.createHash('sha256')
  const fd = fs.openSync(p, 'r')
  try {
    const buf = Buffer.alloc(1 << 20)
    let n
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n))
  } finally {
    fs.closeSync(fd)
  }
  return h.digest('hex')
}

function arg(name) {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'))
}

function main() {
  const phase = arg('--phase')
  const requiredPhase = arg('--required-phase') || phase
  const secureMount = arg('--secure-mount')
  const mountinfoPath = arg('--mountinfo') || '/proc/self/mountinfo'
  const journalPath = arg('--journal')
  if (!PHASES.includes(phase) || !secureMount || !journalPath) {
    process.stderr.write('usage: storeGate.cjs --phase source|target [--required-phase source|target] --secure-mount <dir> --journal <file> [--store-dir <dir> --expect-store-source <src> --manifest <json>] [--sample <json>] [--limit-bytes <n>] [--emit-manifest <json>]\n')
    process.exit(1)
  }
  const nowMs = Date.now()
  let mountinfo
  try {
    mountinfo = fs.readFileSync(mountinfoPath, 'utf8')
  } catch {
    mountinfo = undefined
  }
  const secure = { mount: secureMount, source: mountinfo ? mountSourceFor(mountinfo, secureMount) : undefined }
  try {
    const st = fs.statfsSync(secureMount)
    secure.usedBytes = (st.blocks - st.bfree) * st.bsize
    secure.availBytes = st.bavail * st.bsize
  } catch {
    // left unmeasured: evaluate() BLOCKs it
  }
  let journalBytes
  try {
    journalBytes = fs.statSync(journalPath).size
  } catch {
    journalBytes = undefined
  }
  const storeDir = arg('--store-dir')
  let store
  let measured
  if (storeDir) {
    const storeSource = mountinfo ? mountSourceFor(mountinfo, storeDir) : undefined
    store = { dir: storeDir, source: storeSource }
    try {
      measured = fs.readdirSync(storeDir).filter((n) => !n.endsWith('.migrating')).map((name) => {
        const p = path.join(storeDir, name)
        return { name, bytes: fs.statSync(p).size, sha256: sha256File(p) }
      })
    } catch {
      measured = undefined
    }
  }
  const manifestPath = arg('--manifest')
  let manifest
  if (manifestPath) {
    try {
      manifest = readJson(manifestPath)
    } catch {
      manifest = undefined
    }
  }
  const samplePath = arg('--sample')
  let sample
  if (samplePath) {
    try {
      sample = readJson(samplePath)
    } catch {
      sample = undefined
    }
  }
  const limitArg = arg('--limit-bytes')
  const result = evaluate({
    phase,
    requiredPhase,
    nowMs,
    secure,
    journal: journalBytes === undefined ? undefined : { path: journalPath, bytes: journalBytes },
    sample,
    limitBytes: limitArg === undefined ? undefined : Number(limitArg),
    store,
    expectStoreSource: arg('--expect-store-source'),
    manifest,
    measured,
  })
  const emitPath = arg('--emit-manifest')
  if (emitPath && phase === 'source' && measured) {
    fs.writeFileSync(emitPath, JSON.stringify(measured.map((m) => ({ name: m.name, bytes: m.bytes, sha256: m.sha256 })), null, 2) + '\n', { flag: 'wx' })
  }
  const report = {
    verdict: result.verdict,
    checkedAtUtc: new Date(nowMs).toISOString(),
    secure: { mount: secureMount, source: secure.source ?? null, usedBytes: secure.usedBytes ?? null, availBytes: secure.availBytes ?? null },
    journalBytes: journalBytes ?? null,
    growth: result.growth,
    blockers: result.blockers,
    warnings: result.warnings,
    lines: result.lines,
  }
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  process.exit(result.exitCode)
}

if (require.main === module) main()

module.exports = { evaluate, mountSourceFor, DEFAULT_LIMIT_BYTES, WARN_PCT, BLOCK_PCT }
