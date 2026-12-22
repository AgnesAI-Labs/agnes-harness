// Model a full Linux pipe page on either POSIX test platform. No write succeeds.
// The peer consumes part of that page twice, then stops.
const fs = require('node:fs')
const Module = require('node:module')
const original = Module._resolveFilename
Module._resolveFilename = function (name, ...args) {
  return name === '@agnes/system-node/native' ? __filename : original.call(this, name, ...args)
}
let first
const interval = Number(fs.readFileSync('probe-interval', 'utf8'))
module.exports = {
  abiVersion: 1,
  fdOutputPipeVersion: 2,
  deletePrivateArtifact() {},
  tryWritePipeNonBlocking: () => 0,
  getPipeQueuedBytes() {
    first ??= performance.now()
    return 4096 - 16 * Math.min(2, Math.floor((performance.now() - first) / interval))
  },
}
