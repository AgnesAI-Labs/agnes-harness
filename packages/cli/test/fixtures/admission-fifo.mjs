import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createWriteStream, WriteStream, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { Socket } from 'node:net'
import { Writable } from 'node:stream'
import { WriteStream as Terminal } from 'node:tty'

const [entry, mode, destination] = process.argv.slice(2)
// The two-front-door race needs B admitted on a native FIFO and A refused.
// Inject only A's capability refusal; physical delivery still uses the real addon.
let refusing = false
const race = destination === 'file-frame-pending' || destination === 'file-frame-unknown'
if (race) {
  const req = createRequire(import.meta.url)
  const key = req.resolve('@agnes/system-node/native')
  const native = req(key)
  req.cache[key].exports = Object.create(native, {
    fdOutputPipeVersion: { get: () => (refusing ? 0 : native.fdOutputPipeVersion) },
  })
}
if (process.platform === 'darwin') {
  // Exercise Linux admission on real Darwin fds without changing the CLI's Darwin fallback.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' })
    await import('@agnes/system-node')
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
}
const { stdout, stderr } = process
// Explicit authorization comes from the host's trusted startup, before it installs decorators.
const originals = (proto) => ({ write: proto.write, _write: proto._write, _writev: proto._writev })
const approved = {
  socket: originals(Socket.prototype),
  file: originals(WriteStream.prototype),
  terminal: originals(Terminal.prototype),
}
let preinstalled
if (mode === 'probe' && destination.startsWith('preimport-')) {
  const file = destination.includes('file')
  const sink = file ? createWriteStream('', { fd: 2, autoClose: false }) : stderr
  const proto = file ? WriteStream.prototype : Socket.prototype
  const original = Object.getOwnPropertyDescriptor(proto, '_write')
  const seen = []
  proto._write = function (chunk, enc, done) {
    if (this !== sink) return original.value.call(this, chunk, enc, done)
    seen.push(chunk.toString())
    done()
  }
  preinstalled = { sink, seen, restore: () => Object.defineProperty(proto, '_write', original) }
}
const { main, runExecutable } = await import(entry)
writeFileSync('ready', '')
const [start] = await once(process.stdin, 'data')
assert.deepEqual(start, Buffer.from('!'))
process.stdin.pause()
if (mode === 'probe') {
  const { probe } = await import('./embedded-admission.mjs')
  await probe(
    (argv, io) => {
      refusing = race && io.stdout === stdout
      try {
        return main(argv, io)
      } finally {
        refusing = false
      }
    },
    destination,
    approved,
    preinstalled,
  )
} else if (mode === 'embedded') {
  const custom = destination.startsWith('custom')
    ? new Writable({
        write(chunk, _encoding, done) {
          writeFileSync('custom-diagnostic', chunk)
          if (destination === 'custom-writable') done()
        },
      })
    : destination.startsWith('borrowed-')
      ? createWriteStream('', { fd: 2, autoClose: false })
      : stderr
  const code = await main(['--version'], {
    stdin: process.stdin,
    stdout,
    stderr: custom,
    cwd: process.cwd(),
    env: process.env,
    agnesVersion: 'test',
  })
  writeFileSync('main-result', String(code))
  process.exitCode = code
} else {
  process.argv = [process.execPath, 'agh', '--version']
  await runExecutable()
}
