'use strict'

const { realpathSync } = require('node:fs')
const net = require('node:net')
const path = require('node:path')

const fixtureRoot = realpathSync(process.env.TMPDIR)

function requirePrivateFixtureSocket(args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0]
  const socketPath = typeof options === 'string' ? options : options?.path
  if (typeof socketPath !== 'string' || !path.isAbsolute(socketPath)) {
    throw new Error('QA permits only absolute Unix fixture socket paths')
  }
  const parent = realpathSync(path.dirname(socketPath))
  const relative = path.relative(fixtureRoot, parent)
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('QA socket is outside the private fixture directory')
  }
}

for (const [prototype, method] of [[net.Socket.prototype, 'connect'], [net.Server.prototype, 'listen']]) {
  const original = prototype[method]
  prototype[method] = function (...args) {
    requirePrivateFixtureSocket(args)
    return Reflect.apply(original, this, args)
  }
}
