import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { createWriteStream, existsSync, readFileSync, WriteStream, writeFileSync } from 'node:fs'
import { Socket } from 'node:net'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { checkServerIdentity, connect, createServer } from 'node:tls'

const [name, entry, stdoutModule, certificates] = process.argv.slice(2)
const fd = Number(process.env.TEST_FD)
const snapshot = (p) => ({ write: p.write, _write: p._write, _writev: p._writev })
const trusted = snapshot(WriteStream.prototype)
const version = 'test'
const line = (v) => `agh ${v} node ${process.versions.node} protocol _agnes/v1\n`
const large = 'V'.repeat(65536)
const capture = []
let file
const vector = name.endsWith('vector')
function override() {
  file = createWriteStream('', { fd, autoClose: false })
  const object = name.includes('instance') ? file : WriteStream.prototype
  const key = vector ? '_writev' : '_write'
  const prev = object[key]
  object[key] = function (...args) {
    if (this !== file) return Reflect.apply(prev, this, args)
    const blocks = vector ? args[0].map((c) => c.chunk) : [args[0]]
    for (const bytes of blocks) capture.push(bytes.toString())
    args.at(-1)()
  }
}
function decorateStdio() {
  const write = Socket.prototype.write
  Socket.prototype.write = function (chunk, ...args) {
    if (this !== process.stderr) return write.call(this, chunk, ...args)
    capture.push(typeof chunk)
    return write.call(this, '[embed]' + chunk, ...args)
  }
}
if (name === 'proto-before') decorateStdio()
if (name.startsWith('pre-')) override()
if (name.startsWith('reject-') && process.platform === 'darwin') {
  const actual = Object.getOwnPropertyDescriptor(process, 'platform')
  try {
    Object.defineProperty(process, 'platform', { ...actual, value: 'linux' })
    await import('@agnes/system-node')
  } finally {
    Object.defineProperty(process, 'platform', actual)
  }
}
const { main } = await import(entry)
if (name === 'proto-after') decorateStdio()
const messages = []
const memory = new Writable({
  write(bytes, _enc, cb) {
    messages.push(bytes.toString())
    cb()
  },
})
const run = (stdout, v = version, methods, stderr = memory) =>
  main(['--version'], {
    stdin: process.stdin,
    stdout,
    stderr,
    agnesVersion: v,
    cwd: process.cwd(),
    env: {},
    nativeDiagnosticWrites: methods,
  })
const start = performance.now()
let code
const metrics = {}
if (name.startsWith('alias-')) {
  const out = new Socket({ fd, readable: false, writable: true })
  writeFileSync('ready', '')
  while (!existsSync('start')) await delay(2)
  let ticks = 0
  const heartbeat = setInterval(() => {
    ticks++
    writeFileSync('heartbeat', String(ticks))
  }, 40)
  const began = performance.now()
  code = await run(out, version, name === 'alias-authorized' ? snapshot(Socket.prototype) : undefined)
  const ms = performance.now() - began
  metrics.command_ms = ms
  await delay(90)
  clearInterval(heartbeat)
  metrics.heartbeat_ticks = ticks
  assert.ok(ticks >= 2)
  assert.ok(name === 'alias-blocked' ? ms < 800 : ms >= 9500 && ms < 12000)
  out.destroy()
} else if (name.startsWith('proto-')) {
  code = await run(process.stderr)
  assert.deepEqual(capture, ['string'])
} else if (name === 'copy-unread') {
  const out = createWriteStream('', { fd, autoClose: false })
  const saved = out.write
  out.write = function (chunk, ...args) {
    return saved.call(this, Buffer.from(chunk), ...args)
  }
  code = await run(out, large)
  writeFileSync('returned', '')
  while (!existsSync('released')) await delay(5)
} else if (name === 'cork-cancel' || name.endsWith('-probe')) {
  const { withCommandOutput } = await import(stdoutModule)
  const target = createWriteStream('fifo')
  await once(target, 'open')
  const cork = name === 'cork-cancel'
  if (cork) target.cork()
  code = await withCommandOutput(
    { stdout: target, stderr: memory, nativeDiagnosticWrites: cork ? undefined : trusted },
    async (io) => {
      if (cork) {
        for (let i = 0; i < 96; i++) io.stdout.write(Buffer.alloc(128, 65))
      } else {
        if (name === 'two-probe') io.stdout.write(Buffer.from('!'))
        io.stdout.write(Buffer.alloc(32768, 86))
      }
      return 0
    },
  )
  const finish = once(target, 'finish')
  if (cork) {
    target.write('HOST')
    target.uncork()
  }
  target.end()
  await finish
} else if (
  name.startsWith('upper-') ||
  name === 'record-large' ||
  name.startsWith('fixed-') ||
  name === 'frozen'
) {
  const pending = name === 'fixed-pending'
  const regular = pending || name === 'fixed-file-large'
  const out = createWriteStream(regular ? 'ordinary' : '', regular ? {} : { fd, autoClose: false })
  if (regular && !pending) await once(out, 'open')
  if (name.startsWith('fixed-'))
    Object.defineProperty(out, '_write', { value: out._write, writable: false, configurable: false })
  if (name.startsWith('upper-')) {
    const saved = out.write
    out.write = function (chunk, ...args) {
      capture.push(typeof chunk)
      return saved.call(this, typeof chunk === 'string' ? chunk.toUpperCase() : chunk, ...args)
    }
  }
  if (name === 'record-large')
    out._write = (bytes, _encoding, done) => {
      capture.push(bytes.length)
      done()
    }
  const v = name.includes('large') || name === 'fixed-fifo' ? large : version
  if (name === 'frozen')
    code = await main(
      ['--version'],
      Object.freeze({
        stdin: process.stdin,
        stdout: out,
        stderr: memory,
        cwd: process.cwd(),
        env: {},
        agnesVersion: v,
      }),
    )
  else if (name === 'upper-print-large') {
    const { withCommandOutput, printOutput } = await import(stdoutModule)
    code = await withCommandOutput({ stdout: out, stderr: memory }, async (io) => {
      const output = printOutput(io.stdout)
      try {
        await output.write(line(v))
        await output.drained()
        return 0
      } finally {
        await output.close()
      }
    })
  } else code = await run(out, v)
  if (name.startsWith('upper-')) assert.deepEqual(capture, ['string'])
  if (name === 'record-large') assert.deepEqual(capture, [65573])
  if (regular) {
    const finish = once(out, 'finish')
    out.end()
    await finish
    assert.equal(readFileSync('ordinary', 'utf8'), line(v))
  }
} else if (name === 'tls') {
  const cert = readFileSync(join(certificates, 'localhost-cert.pem'))
  const server = createServer({
    cert,
    key: readFileSync(join(certificates, 'localhost-key.pem')),
    minVersion: 'TLSv1.3',
  })
  server.listen('tls.sock')
  await once(server, 'listening')
  const accepted = once(server, 'secureConnection')
  const client = connect({
    path: 'tls.sock',
    ca: cert,
    minVersion: 'TLSv1.3',
    checkServerIdentity: (_name, c) => checkServerIdentity('127.0.0.1', c),
  })
  await once(client, 'secureConnect')
  const [peer] = await accepted
  assert.equal(client.authorized, true)
  assert.equal(client.getProtocol(), 'TLSv1.3')
  const result = (async () => {
    let text = ''
    for await (const bytes of peer) text += bytes
    return text
  })()
  code = await run(client, version, snapshot(Socket.prototype))
  client.end()
  assert.equal(await result, line(version))
  peer.destroy()
  client.destroy()
  server.close()
} else if (name === 'generic') {
  const out = new Socket({ fd, readable: false, writable: true })
  out._writeGeneric = (_vector, data, _enc, done) => {
    capture.push(data.toString())
    done()
  }
  code = await run(out, version, snapshot(Socket.prototype))
  assert.equal(capture.join(''), line(version))
  out.destroy()
} else if (name === 'subclass') {
  class Capture extends Socket {
    _write(c, _e, d) {
      capture.push(c.toString())
      d()
    }
  }
  const out = new Capture({ fd, readable: false, writable: true })
  code = await run(out, version, snapshot(Socket.prototype))
  assert.equal(capture.join(''), line(version))
  out.destroy()
} else if (name.startsWith('pre-') || name.startsWith('post-') || name.startsWith('instance-')) {
  if (!file) override()
  if (vector) {
    file.cork()
    file.write('')
  }
  const b = run(file, version, trusted)
  if (vector) file.uncork()
  code = await b
  assert.equal(capture.join(''), line(version))
} else if (name === 'custom-fs') {
  let ack = false
  const target = createWriteStream('', {
    fd: 2,
    autoClose: false,
    fs: {
      write(_fd, b, at, n, _pos, cb) {
        process.stderr.write(b.subarray(at, at + n), (err) => {
          ack = !err
          cb(err, n)
        })
      },
      close() {},
    },
  })
  code = await run(target, version, undefined, process.stderr)
  assert.equal(ack, true)
  assert.ok(performance.now() - start < 100)
} else if (name === 'small64') {
  const { withCommandOutput } = await import(stdoutModule)
  const target = createWriteStream('fifo')
  await once(target, 'open')
  let children = 0
  const count = () => children++
  channel('child_process').subscribe(count)
  code = await withCommandOutput(
    { stdout: target, stderr: memory, nativeDiagnosticWrites: trusted },
    async (io) => {
      for (let i = 0; i < 64; i++) io.stdout.write(Buffer.from([i]))
      return 0
    },
  )
  channel('child_process').unsubscribe(count)
  assert.equal(children, 0)
  assert.equal(target.bytesWritten, 64)
  target.end()
} else if (name.startsWith('reject-')) {
  const target = createWriteStream('fifo')
  if (name.endsWith('ready')) await once(target, 'open')
  code = await run(target, version, trusted)
  assert.equal(code, 1)
  assert.equal(target.bytesWritten, 0)
  assert.match(messages.join(''), /Rebuild @agnes\/system-node/)
  target.end()
} else if (name.startsWith('host-') || name.startsWith('pending-')) {
  const pending = name.startsWith('pending-')
  const target = createWriteStream(pending ? 'ordinary' : 'fifo')
  if (!pending) await once(target, 'open')
  const v = name.includes('large') ? large : version
  const b = run(target, v, name.endsWith('raw') ? trusted : undefined)
  if (v === large) while (!existsSync('first')) await delay(2)
  const finish = once(target, 'finish').then(() =>
    assert.equal(target.bytesWritten, Buffer.byteLength(line(v)) + 4),
  )
  if (name.includes('-end')) target.end('HOST')
  else {
    target.write('HOST')
    target.end()
  }
  code = await b
  await finish
  if (pending) assert.equal(readFileSync('ordinary', 'utf8'), line(v) + 'HOST')
} else {
  const target = createWriteStream('', { fd, autoClose: false })
  const authorized = name.endsWith('raw')
  const b = run(target, large, authorized ? trusted : undefined)
  if (name.includes('unread')) {
    await delay(30)
    const both = await Promise.all([b, run(target, large, authorized ? trusted : undefined)])
    assert.deepEqual(both, [1, 1])
    code = 1
    writeFileSync('returned', '')
    if (name.includes('release') || !authorized) while (!existsSync('released')) await delay(5)
  } else code = await b
}
assert.equal(
  code,
  name.startsWith('reject-') || name.includes('unread') || name.startsWith('alias-') || name === 'cork-cancel'
    ? 1
    : 0,
)
writeFileSync('result', JSON.stringify({ name, code, ms: performance.now() - start, ...metrics }))
