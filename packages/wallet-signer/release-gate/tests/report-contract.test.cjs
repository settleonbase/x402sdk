'use strict'

const assert = require('node:assert/strict')
let contract
try { contract = require('./report-contract.cjs') } catch { contract = require('../report-contract.cjs') }

const SHA = 'a'.repeat(64)
const OID_MAIN = '1'.repeat(40)
const OID_CANDIDATE = '2'.repeat(40)
const OID_MOVED = '3'.repeat(40)
const REMOTE = 'https://github.com/example/project.git'
const CHECKER_SHA = '4'.repeat(64)
const LIST_SHA = '5'.repeat(64)
const POLICY_SHA = '6'.repeat(64)
const keyDiag = { checkId: '0', ruleId: 'QA_TOKEN', path: 'src/a.ts', subject: 'token', kind: 'hit', count: 1, line: 3, column: 4, message: 'token detected' }

function diagnostic(kind = 'hit', checkId = '0', ruleId = 'RULE', path = 'src/a.ts', subject = 'sample', count = 1) {
  return { checkId, ruleId, path, subject, message: `${ruleId} diagnostic`, kind, count }
}
function deltaFor(item, delta = 1) {
  const out = {}
  for (const key of ['checkId', 'ruleId', 'path', 'subject', 'kind', 'line', 'column']) if (Object.prototype.hasOwnProperty.call(item, key)) out[key] = item[key]
  out.delta = delta
  return out
}
function control(id = 'C-1', outcome = 'POSITIVE_OK') {
  const status = ['TARGET_CAUGHT', 'POSITIVE_OK', 'FACILITY_EXPECTED'].includes(outcome) ? 'PASS' : outcome === 'NOT_RUN' ? 'NOT_RUN' : 'FAIL'
  const sample = (phase) => outcome === 'NOT_RUN' ? null : ({ status: outcome === 'TARGET_CAUGHT' && phase === 'mutated' || outcome === 'FACILITY_EXPECTED' && phase === 'mutated' ? 'FAIL' : 'PASS', exitCode: null, diagnostics: outcome === 'TARGET_CAUGHT' && phase === 'mutated' ? [diagnostic('hit', '0', 'TARGET', 'src/a.ts', 'target')] : outcome === 'FACILITY_EXPECTED' && phase === 'mutated' ? [diagnostic('facility', '0', 'CHILD_TIMEOUT', '@report/child', 'child')] : [] })
  const outcomeDiag = status === 'FAIL' ? [{ checkId: 'CONTROLS', ruleId: outcome, path: '@report/controls', subject: id, message: outcome, kind: 'structural', count: 1 }] : []
  return { id, status, outcome, samples: { clean: sample('clean'), mutated: sample('mutated'), restored: sample('restored') }, observedDelta: outcome === 'NOT_RUN' ? null : [], diagnostics: outcomeDiag }
}
function makeReport(options = {}) {
  const checkId = options.checkId === undefined ? '0' : options.checkId
  const checkDiagnostics = options.checkDiagnostics || []
  const checkStatus = options.checkStatus || (checkDiagnostics.length ? 'FAIL' : 'PASS')
  const controlRecords = options.controls === undefined ? [control()] : options.controls
  const topDiagnostics = options.diagnostics || []
  const failed = checkStatus === 'FAIL' || controlRecords.some((item) => item.status === 'FAIL') || topDiagnostics.length > 0
  const source = options.source || {
    remote: REMOTE, ref: 'refs/heads/main', commitOid: OID_MAIN, readbackOid: OID_MAIN,
    treeOid: '7'.repeat(40), packageSha: SHA, lockSha: SHA, recipeSha: SHA,
    configSha: SHA, copyInventorySha: SHA, manifestSha: SHA,
  }
  const checks = options.checks || [{ id: checkId, status: checkStatus, diagnostics: checkDiagnostics }]
  return {
    schemaVersion: 1, mode: options.mode || 'FREEZE', context: options.context || 'LOCAL',
    status: options.status || (failed ? 'FAIL' : 'PASS'), checkerVersion: '3.0.0', listVersion: '4.0.0',
    checkerSha: CHECKER_SHA, listSha: LIST_SHA, policySha: POLICY_SHA, source,
    exclusions: ['packaging/cl-payout-v2/release-gate/report-contract.cjs'],
    checks, controls: controlRecords, diagnostics: topDiagnostics,
  }
}
function expectCode(code, fn, message) {
  assert.throws(fn, (error) => error && error.code === code && (!message || error.message === message), `expected ${code}`)
}
function reportContext(report = makeReport()) {
  return { mode: report.mode, context: report.context, checkerVersion: report.checkerVersion, listVersion: report.listVersion, checkerSha: report.checkerSha, listSha: report.listSha, policySha: report.policySha }
}
function validate(report, checks = ['0'], controls = ['C-1'], context = reportContext(report)) {
  return contract.validateReport(report, checks, controls, context)
}

function testValidateReport() {
  const clean = makeReport()
  assert.equal(validate(clean), clean)
  const frame = Buffer.from(`${JSON.stringify(clean)}\n`, 'utf8')
  assert.equal(contract.validateReport(frame, ['0'], ['C-1'], reportContext(clean)).status, 'PASS')
  expectCode('CHILD_SPAWN_FAILED', () => contract.validateReport(Buffer.alloc(0), ['0'], ['C-1'], { ...reportContext(clean), processResult: { error: 'spawn' } }), 'child launch failed')
  expectCode('CHILD_TIMEOUT', () => contract.validateReport(clean, ['0'], ['C-1'], { ...reportContext(clean), processResult: { timedOut: true, exitCode: null } }), 'subprocess timeout')
  expectCode('CHILD_SIGNAL', () => contract.validateReport(clean, ['0'], ['C-1'], { ...reportContext(clean), processResult: { signal: 'SIGTERM', exitCode: null } }), 'child terminated by signal')
  expectCode('CHILD_EXIT', () => contract.validateReport(clean, ['0'], ['C-1'], { ...reportContext(clean), processResult: { exitCode: 7 } }), 'unexpected child exit')
  expectCode('CHILD_OUTPUT_LIMIT', () => contract.validateReport(clean, ['0'], ['C-1'], { ...reportContext(clean), processResult: { outputLimitExceeded: true, exitCode: 1 } }), 'child output limit exceeded')
  expectCode('REPORT_EMPTY', () => contract.validateReport(Buffer.alloc(0), ['0'], ['C-1'], reportContext(clean)), 'machine report empty')
  expectCode('REPORT_TRUNCATED', () => contract.validateReport(Buffer.from('{"schemaVersion":1}'), ['0'], ['C-1'], reportContext(clean)), 'machine report truncated')
  expectCode('REPORT_SCHEMA_INVALID', () => contract.validateReport(Buffer.from('{"schemaVersion":1,"schemaVersion":1}\n'), ['0'], ['C-1'], reportContext(clean)))
  expectCode('REPORT_SCHEMA_INVALID', () => contract.validateReport(Buffer.from(`${JSON.stringify(clean)}\n${JSON.stringify(clean)}\n`), ['0'], ['C-1'], reportContext(clean)))
  expectCode('REPORT_SCHEMA_INVALID', () => contract.validateReport({ ...clean, mode: 'WRONG' }, ['0'], ['C-1'], reportContext(clean)))
  expectCode('REPORT_SCHEMA_INVALID', () => contract.validateReport(clean, ['0'], ['C-1'], { ...reportContext(clean), context: 'PUBLIC' }))
  expectCode('REQUIRED_ID_DUPLICATE', () => contract.validateReport(clean, ['0', '0'], ['C-1'], reportContext(clean)), 'duplicate ID in required check list: 0')

  const duplicatedCheck = makeReport({ checks: [{ id: '0', status: 'PASS', diagnostics: [] }, { id: '0', status: 'PASS', diagnostics: [] }] })
  expectCode('REPORT_ID_DUPLICATE', () => contract.validateReport(duplicatedCheck, ['0'], ['C-1'], reportContext(duplicatedCheck)), 'duplicate check ID: 0')
  const unknownBeforeMissing = makeReport({ checks: [{ id: '0', status: 'PASS', diagnostics: [] }, { id: 'Z', status: 'PASS', diagnostics: [] }] })
  expectCode('REPORT_ID_UNKNOWN', () => contract.validateReport(unknownBeforeMissing, ['0', 'A'], ['C-1'], reportContext(unknownBeforeMissing)), 'unexpected check ID: Z')
  expectCode('REPORT_ID_MISSING', () => contract.validateReport(clean, ['0', 'A'], ['C-1'], reportContext(clean)), 'missing required check ID: A')
  const duplicateControls = makeReport({ controls: [control('C-1'), control('C-1')] })
  expectCode('REPORT_ID_DUPLICATE', () => contract.validateReport(duplicateControls, ['0'], ['C-1'], reportContext(duplicateControls)), 'duplicate control ID: C-1')
  const unknownControl = makeReport({ controls: [control('C-1'), control('Z')] })
  expectCode('REPORT_ID_UNKNOWN', () => contract.validateReport(unknownControl, ['0'], ['C-1', 'A'], reportContext(unknownControl)), 'unexpected control ID: Z')
  expectCode('REPORT_ID_MISSING', () => contract.validateReport(clean, ['0'], ['C-1', 'A'], reportContext(clean)), 'missing required control ID: A')
  const stateMismatch = makeReport({ status: 'PASS', checkStatus: 'FAIL', checkDiagnostics: [keyDiag] })
  expectCode('REPORT_STATE_MISMATCH', () => validate(stateMismatch))
  expectCode('REPORT_STATE_MISMATCH', () => contract.validateReport(clean, ['0'], ['C-1'], { ...reportContext(clean), processResult: { exitCode: 1 } }))
  const reportWithDuplicateAndBadSchema = { ...duplicatedCheck, mode: 'NOT_A_MODE' }
  expectCode('REPORT_SCHEMA_INVALID', () => contract.validateReport(reportWithDuplicateAndBadSchema, ['0'], ['C-1'], reportContext(reportWithDuplicateAndBadSchema)))
}

function testRemoteRef() {
  const request = { remote: REMOTE, ref: 'refs/heads/main', expectedOid: OID_MAIN }
  const raw = (status, stdout = '', extra = {}) => ({ status, stdout, ...extra })
  const good = contract.validateRemoteRef(request, raw(0, `${OID_MAIN}\trefs/heads/main\n`))
  assert.deepEqual([good.ok, good.code, good.actualOid], [true, null, OID_MAIN])
  const invalid = contract.validateRemoteRef({ ...request, ref: 'main' }, raw(0, `${OID_MAIN}\tmain\n`))
  assert.equal(invalid.code, 'REF_INVALID')
  const unregistered = contract.validateRemoteRef({ ...request, remote: '/tmp/repo.git' }, raw(0, `${OID_MAIN}\trefs/heads/main\n`))
  assert.equal(unregistered.code, 'REMOTE_UNREGISTERED')
  const mismatch = contract.validateRemoteRef(request, raw(0, `${OID_CANDIDATE}\trefs/heads/main\n`))
  assert.deepEqual([mismatch.code, mismatch.actualOid, mismatch.message], ['REF_MISMATCH', OID_CANDIDATE, `remote ref mismatch: refs/heads/main expected ${OID_MAIN}, got ${OID_CANDIDATE}`])
  const absent = contract.validateRemoteRef(request, raw(2, ''))
  assert.deepEqual([absent.code, absent.actualOid, absent.message], ['REF_ABSENT', null, 'remote ref missing: refs/heads/main'])
  for (const malformed of [
    raw(0, `${OID_MAIN}\trefs/heads/main\n${OID_MAIN}\trefs/heads/main\n`),
    raw(0, `${OID_MAIN}\trefs/tags/main\n`), raw(0, `${'A'.repeat(40)}\trefs/heads/main\n`), raw(0, `${OID_MAIN}\trefs/heads/main`),
    raw(128, '', { stderr: 'fatal' }), raw(null, '', { signal: 'SIGTERM' }), raw(null, '', { timedOut: true }),
  ]) assert.equal(contract.validateRemoteRef(request, malformed).code, 'REF_UNREADABLE')
  assert.equal(contract.REF_CODES.MISMATCH, 'REF_MISMATCH')
}

function observation(status, diagnostics = []) { return { status, exitCode: null, diagnostics } }
async function runFixtureScenario(spec, mutated) {
  return contract.runScenario(spec, async () => {
    let phase = 'clean'
    return {
      async run(name) { phase = name; return phase === 'mutated' ? mutated : observation('PASS') },
      async mutate() { phase = 'mutated' },
      async restore() { phase = 'restored' },
    }
  })
}
async function testScenarios() {
  const target = diagnostic('hit', '0', 'QA_TOKEN', 'src/a.ts', 'target')
  const targetDelta = deltaFor(target)
  const caught = await runFixtureScenario({ id: 'NEG', mode: 'negative', target: [targetDelta], related: [] }, observation('FAIL', [target]))
  assert.equal(caught.outcome, 'TARGET_CAUGHT')
  assert.deepEqual(caught.observedDelta, [targetDelta])
  const positive = await runFixtureScenario({ id: 'POS', mode: 'positive', target: [], related: [] }, observation('PASS'))
  assert.equal(positive.outcome, 'POSITIVE_OK')
  const facility = diagnostic('facility', 'PROC', 'CHILD_TIMEOUT', '@report/child', 'child')
  const expectedFacility = await runFixtureScenario({ id: 'FAC', mode: 'facility', target: [deltaFor(facility)], related: [] }, observation('FAIL', [facility]))
  assert.equal(expectedFacility.outcome, 'FACILITY_EXPECTED')
  const missing = await runFixtureScenario({ id: 'MISS', mode: 'negative', target: [targetDelta], related: [] }, observation('PASS'))
  assert.equal(missing.outcome, 'TARGET_MISSING')
  const unrelated = diagnostic('hit', '0', 'OTHER_RULE', 'src/b.ts', 'other')
  const nonTarget = await runFixtureScenario({ id: 'OTHER', mode: 'negative', target: [targetDelta], related: [] }, observation('FAIL', [unrelated]))
  assert.equal(nonTarget.outcome, 'NON_TARGET_FAIL')
  const unexpectedFacility = await runFixtureScenario({ id: 'UNEXPECTED_FAC', mode: 'negative', target: [targetDelta], related: [] }, observation('FAIL', [facility]))
  assert.equal(unexpectedFacility.outcome, 'FACILITY_FAIL')
  let factoryCalled = false
  const notRun = await contract.runScenario({ id: 'SKIP', mode: 'negative', target: [targetDelta], related: [], notRun: true }, async () => { factoryCalled = true })
  assert.equal(notRun.outcome, 'NOT_RUN')
  assert.equal(notRun.status, 'NOT_RUN')
  assert.equal(factoryCalled, false)
  for (const result of [caught, positive, expectedFacility, missing, nonTarget, unexpectedFacility, notRun]) {
    const report = makeReport({ controls: [result], status: result.status === 'PASS' ? 'PASS' : 'FAIL', diagnostics: result.status === 'NOT_RUN' ? [diagnostic('structural', 'ENTRY', 'ENTRY_BLOCKED', '@report/controls', result.id)] : [] })
    assert.equal(validate(report, ['0'], [result.id]).controls[0].outcome, result.outcome)
  }
}

function testMergeKeys() {
  const same = { checkId: '1', path: 'src/a.ts', ruleId: 'R', subject: 'x', kind: 'hit', count: 3 }
  const increased = { ...same, count: 5 }
  const otherSubject = { ...same, subject: 'y', count: 1 }
  const otherRule = { ...same, ruleId: 'R2', count: 1 }
  const main = makeReport({ checks: [{ id: '1', status: 'FAIL', diagnostics: [same] }] })
  const candidate = makeReport({ checks: [{ id: '1', status: 'FAIL', diagnostics: [increased, otherSubject, otherRule] }] })
  const added = contract.positiveHitDeltas(main, candidate)
  assert.deepEqual(added.map((item) => [item.ruleId, item.subject, item.mainCount, item.candidateCount, item.delta]), [
    ['R', 'x', 3, 5, 2], ['R', 'y', 0, 1, 1], ['R2', 'x', 0, 1, 1],
  ])
  assert.notEqual(contract.mergeKey({ ...same, subject: 'x' }), contract.mergeKey({ ...same, subject: 'y' }))
  assert.notEqual(contract.controlKey({ ...same, line: 1 }), contract.controlKey({ ...same, line: 2 }))
}

function dualReport(source, side, options = {}) {
  const item = options.diagnostic ? { ...options.diagnostic, checkId: '0' } : null
  const status = item ? 'FAIL' : 'PASS'
  return makeReport({
    mode: 'MERGE_SCAN', status, checkStatus: status,
    checkDiagnostics: item ? [item] : [], controls: [], source,
  })
}
function controlReportFor(source) {
  return makeReport({ mode: 'CONTROLS', controls: [control('NC-MERGE')], source, checks: [{ id: '0', status: 'PASS', diagnostics: [] }] })
}
function mergeServices(move = null, mainOptions = {}) {
  const reads = new Map()
  let controlRuns = 0
  const main = { remote: REMOTE, ref: 'refs/heads/main', oid: OID_MAIN }
  const candidate = { remote: REMOTE, ref: 'refs/heads/candidate', oid: OID_CANDIDATE }
  const sourceFor = (source) => ({ remote: source.remote, ref: source.ref, commitOid: source.oid, readbackOid: source.oid, treeOid: '7'.repeat(40), packageSha: SHA, lockSha: SHA, recipeSha: SHA, configSha: SHA, copyInventorySha: SHA, manifestSha: SHA })
  const expectedContext = (source) => ({
    mode: source.ref === '@report/controls' ? 'CONTROLS' : 'MERGE_SCAN', context: 'LOCAL', checkerVersion: '3.0.0', listVersion: '4.0.0',
    checkerSha: CHECKER_SHA, listSha: LIST_SHA, policySha: POLICY_SHA,
  })
  return {
    main, candidate, get controlRuns() { return controlRuns },
    services: {
      requiredChecks: ['0'], requiredControlIds: [], expectedContext,
      controls: { requiredChecks: ['0'], requiredControlIds: ['NC-MERGE'], expectedContext },
      async readRemoteRef(request) {
        const key = request.ref
        const count = (reads.get(key) || 0) + 1
        reads.set(key, count)
        let oid = request.expectedOid
        if (move === 'main' && key === main.ref && count > 1) oid = OID_MOVED
        if (move === 'candidate' && key === candidate.ref && count > 1) oid = OID_MOVED
        return { status: 0, stdout: `${oid}\t${request.ref}\n` }
      },
      async scan({ source }) {
        const options = source.ref === main.ref ? mainOptions : {}
        return dualReport(sourceFor(source), source.ref, options)
      },
      async runControls() {
        controlRuns++
        return controlReportFor({ remote: null, ref: '@report/controls', commitOid: null, readbackOid: null, treeOid: null, packageSha: null, lockSha: null, recipeSha: null, configSha: null, copyInventorySha: null, manifestSha: null })
      },
    },
  }
}
async function testCompareForMerge() {
  const clean = mergeServices()
  const compared = await contract.compareForMerge({ main: clean.main, candidate: clean.candidate, objects: {}, reviewedPolicy: {} }, clean.services)
  assert.equal(compared.decision, 'PASS', JSON.stringify(compared))
  assert.deepEqual(compared.added, [])
  assert.equal(clean.controlRuns, 1)
  const movedMain = mergeServices('main')
  const mainMovedResult = await contract.compareForMerge({ main: movedMain.main, candidate: movedMain.candidate, objects: {}, reviewedPolicy: {} }, movedMain.services)
  assert.equal(mainMovedResult.decision, 'FAIL')
  assert(mainMovedResult.diagnostics.some((item) => item.ruleId === 'MAIN_HEAD_MOVED' && item.message === 'main head changed; rescan required'))
  const movedCandidate = mergeServices('candidate')
  const candidateMovedResult = await contract.compareForMerge({ main: movedCandidate.main, candidate: movedCandidate.candidate, objects: {}, reviewedPolicy: {} }, movedCandidate.services)
  assert(candidateMovedResult.diagnostics.some((item) => item.ruleId === 'CANDIDATE_HEAD_MOVED' && item.message === 'candidate head changed; rescan required'))
  const baselineDiag = diagnostic('structural', '0', 'LOCK_MISSING', 'package-lock.json', 'missing')
  const unavailable = mergeServices(null, { diagnostic: baselineDiag })
  const unavailableResult = await contract.compareForMerge({ main: unavailable.main, candidate: unavailable.candidate, objects: {}, reviewedPolicy: {} }, unavailable.services)
  assert(unavailableResult.diagnostics.some((item) => item.ruleId === 'BASELINE_UNAVAILABLE' && item.message === 'baseline scan unusable'))
  const candidateHit = diagnostic('hit', '0', 'QA_TOKEN', 'src/a.ts', 'new-hit', 2)
  const added = mergeServices()
  added.services.scan = async ({ source }) => dualReport(
    { remote: source.remote, ref: source.ref, commitOid: source.oid, readbackOid: source.oid, treeOid: '7'.repeat(40), packageSha: SHA, lockSha: SHA, recipeSha: SHA, configSha: SHA, copyInventorySha: SHA, manifestSha: SHA },
    source.ref,
    source.ref === added.candidate.ref ? { diagnostic: candidateHit } : {},
  )
  const addedResult = await contract.compareForMerge({ main: added.main, candidate: added.candidate, objects: {}, reviewedPolicy: {} }, added.services)
  assert.equal(addedResult.decision, 'FAIL')
  assert.deepEqual(addedResult.added.map((item) => [item.checkId, item.path, item.ruleId, item.subject, item.mainCount, item.candidateCount, item.delta]), [['0', 'src/a.ts', 'QA_TOKEN', 'new-hit', 0, 2, 2]])
}

async function main() {
  testValidateReport()
  testRemoteRef()
  testMergeKeys()
  await testScenarios()
  await testCompareForMerge()
  process.stdout.write('report-contract fixtures: PASS (validateReport errors/order, remote ref codes, merge keys/availability/movement, 7 scenario outcomes)\n')
}
main().catch((error) => {
  process.stderr.write(`${error.stack || error}\n`)
  process.exitCode = 1
})
