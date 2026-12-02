'use strict'

const { readFileSync, writeFileSync } = require('node:fs')

const [action, filename, tapFile] = process.argv.slice(2)
const names = readFileSync(filename, 'utf8').trimEnd().split('\n')
if (names.length !== 5 || new Set(names).size !== 5 || names.some((name) => !name)) {
  throw new Error('Expected five distinct, nonempty test names')
}

if (action === 'pattern') {
  const escaped = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  process.stdout.write('^(?:' + escaped.join('|') + ')$')
} else if (action === 'stage') {
  let source = readFileSync(tapFile, 'utf8')
  // Only relocate two existing fixture directories. Keep the test names and assertions.
  for (const prefix of ['sg-', 'b2-']) {
    const original = "mkdtempSync(path.join('/tmp', '" + prefix + "'))"
    if (source.split(original).length !== 2) {
      throw new Error('Unexpected fixture source for ' + prefix)
    }
    source = source.replace(original, "mkdtempSync(path.join(tmpdir(), '" + prefix + "'))")
  }
  writeFileSync(tapFile, source)
} else if (action === 'verify') {
  const tap = readFileSync(tapFile, 'utf8')
  const observed = Array.from(tap.matchAll(/^(ok|not ok) [0-9]+ - (.+)$/gm))
  const passed = new Set(observed.filter((entry) => entry[1] === 'ok').map((entry) => entry[2]))
  const counts = { tests: 5, pass: 5, fail: 0, cancelled: 0, skipped: 0, todo: 0 }
  if (observed.length !== names.length || names.some((name) => !passed.has(name)) ||
      Object.entries(counts).some(([key, count]) => !tap.split('\n').includes('# ' + key + ' ' + count))) {
    throw new Error('TAP did not report exactly the five named tests passing')
  }
} else {
  throw new Error('Unknown test-plan action')
}
