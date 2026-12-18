import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import {
  closeSync,
  createWriteStream,
  existsSync,
  open,
  openSync,
  readFileSync,
  WriteStream,
  write,
  writeFileSync,
} from 'node:fs'
import { open as openHandle } from 'node:fs/promises'
import { Socket } from 'node:net'
import { PassThrough, Transform, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'

const line =
  'agh: Redirected Linux FIFO output requires the current @agnes/system-node native addon. Rebuild @agnes/system-node or update the runtime.\n'
const hooks = (stream) =>
  ['write', 'cork', '_write', '_writev'].map((name) => Object.getOwnPropertyDescriptor(stream, name))

export async function probe(main, name, approved, preinstalled) {
  const { stdout, stderr } = process
  const before = [hooks(stdout), hooks(stderr)]
  const errors = []
  process.on('uncaughtExceptionMonitor', (error) => writeFileSync('uncaught', String(error)))
  const start = performance.now()
  const invoke = (out, sink, version = 'test') =>
    main(['--version'], {
      stdin: process.stdin,
      stdout: out,
      stderr: sink,
      ...(!name.includes('untrusted') && {
        nativeDiagnosticWrites:
          sink instanceof WriteStream
            ? approved.file
            : sink.isTTY && name === 'terminal-authorized'
              ? approved.terminal
              : approved.socket,
      }),
      cwd: process.cwd(),
      env: {},
      agnesVersion: version,
    })
  const reject = async (sink) => {
    const code = await invoke(stdout, sink)
    assert.equal(code, 1)
    const elapsed = performance.now() - start
    writeFileSync('returned', String(elapsed))
    return elapsed
  }
  const waitFor = async (marker) => {
    while (!existsSync(marker)) await delay(2)
  }
  const hostWrite = (target, bytes) =>
    new Promise((resolve, reject) => target.write(bytes, (err) => (err ? reject(err) : resolve())))
  const skipped = async (source) => {
    const expected = [hooks(stdout), hooks(stderr)]
    const started = performance.now()
    const command = reject(source)
    assert.deepEqual([hooks(stdout), hooks(stderr)], expected)
    await command
    assert.ok(performance.now() - started < 180, 'unsafe diagnostic route should be refused immediately')
    assert.deepEqual([hooks(stdout), hooks(stderr)], expected)
  }
  if (name.startsWith('file-frame-')) {
    const sink = createWriteStream('frames')
    if (!['file-frame-pending', 'file-frame-unknown'].includes(name))
      await new Promise((done) => sink.once('open', done))
    const messages = []
    const memory = new Writable({
      write(c, e, done) {
        messages.push(c.toString())
        done()
      },
    })
    const b = invoke(sink, memory, 'V'.repeat(65536))
    writeFileSync('started', '')
    if (name.endsWith('pending') || name.endsWith('unknown')) {
      await waitFor('admit')
      await reject(stderr)
    }
    const code = await b
    const failed = name.endsWith('stalled') || name.endsWith('closed')
    assert.equal(code, failed ? 1 : 0)
    assert.equal(messages.join('').includes('incomplete'), failed)
    sink.end()
    writeFileSync('returned', String(performance.now() - start))
  } else if (name === 'terminal-authorized') {
    assert.equal(stderr.isTTY, true)
    await reject(stderr)
  } else if (name.startsWith('filehandle-')) {
    const regular = name.endsWith('regular')
    const handle = await openHandle(regular ? 'handle-file' : 'handle-fifo', 'w')
    const sink = name.includes('-option-')
      ? createWriteStream('', { fd: handle, autoClose: false })
      : handle.createWriteStream({ autoClose: false })
    assert.equal(
      await main(['--version'], {
        stdin: process.stdin,
        stdout,
        stderr: sink,
        env: {},
        cwd: process.cwd(),
        agnesVersion: 'x',
      }),
      1,
    )
    assert.equal(sink.writableLength, 0)
    assert.equal(sink.bytesWritten, regular ? Buffer.byteLength(line) : 0)
    if (regular) assert.equal(readFileSync('handle-file', 'utf8'), line)
    writeFileSync('returned', String(performance.now() - start))
    sink.destroy()
    await handle.close()
  } else if (name === 'unused-corked-file') {
    const sink = createWriteStream('', { fd: 2, autoClose: false })
    sink.cork()
    sink.write('PRIOR')
    const pieces = []
    assert.equal(
      await invoke(
        new Writable({
          write(c, e, done) {
            pieces.push(c.toString())
            done()
          },
        }),
        sink,
      ),
      0,
    )
    assert.equal(pieces.join(''), `agh test node ${process.versions.node} protocol _agnes/v1\n`)
    assert.ok(performance.now() - start < 300)
    writeFileSync('returned', String(performance.now() - start))
    sink.uncork()
  } else if (name.startsWith('physical-')) {
    const source = new PassThrough()
    if (name.includes('fake-')) stderr.isTTY = true
    const decorated = name.includes('decorated') || name.includes('fake-direct')
    if (decorated) {
      const original = stderr.write
      stderr.write = (...args) => original.apply(stderr, args)
    } else source.pipe(stderr, { end: false })
    let ticks = 0
    const pulse = Promise.withResolvers()
    const heartbeat = setInterval(() => {
      if (++ticks === 3) pulse.resolve()
    }, 15)
    await skipped(decorated ? stderr : source)
    await pulse.promise // The parent keeps the fd full until three actual heartbeats.
    clearInterval(heartbeat)
    assert.ok(ticks >= 3)
    writeFileSync('heartbeats', String(ticks))
    source.unpipe(stderr)
    if (decorated) delete stderr.write
    if (name.includes('fake-')) delete stderr.isTTY
  } else if (name.startsWith('downstream-')) {
    let writes = 0
    const device = name === 'downstream-device'
    const sink = device
      ? createWriteStream(existsSync('/dev/full') ? '/dev/full' : '/dev/null')
      : new Writable({
          write(_bytes, _enc, done) {
            writes++
            setTimeout(() => done(new Error('late downstream failure')), 420)
          },
        })
    if (device) await new Promise((done) => sink.once('open', done))
    const source = new PassThrough()
    source.pipe(sink)
    await skipped(source)
    source.end()
    await delay(465)
    assert.equal(writes, 0)
    if (device) assert.equal(sink.bytesWritten, 0)
  } else if (preinstalled) {
    await skipped(preinstalled.sink)
    await hostWrite(preinstalled.sink, 'HOST')
    assert.deepEqual(preinstalled.seen, ['HOST'])
    preinstalled.restore()
  } else if (name.startsWith('regular-')) {
    const utf16 = name.includes('utf16')
    const file = createWriteStream('ordered', { encoding: utf16 ? 'utf16le' : 'utf8' })
    if (!name.includes('pending')) await new Promise((done) => file.once('open', done))
    const a = reject(file)
    const conflict = name.includes('conflict')
    if (conflict && name.endsWith('write')) file.write('HOST')
    if (utf16 || (conflict && name.endsWith('write'))) await a
    const finished = new Promise((resolve) =>
      file.once('finish', () => resolve([file.bytesWritten, readFileSync('ordered')])),
    )
    file.end(utf16 || (conflict && name.endsWith('write')) ? undefined : 'HOST')
    const expected = Buffer.from(conflict ? 'HOST' : utf16 ? line : line + 'HOST', utf16 ? 'utf16le' : 'utf8')
    assert.deepEqual(await finished, [expected.length, expected])
    await a
  } else if (name.startsWith('late-open-')) {
    open('pool-gate', 'r', (err, fd) => {
      assert.ifError(err)
      closeSync(fd)
    })
    const file = createWriteStream('not-a-dir/file')
    const observed = []
    const listener = (err) => observed.push(err.code)
    if (name.endsWith('observed')) file.on('error', listener)
    const closed = new Promise((resolve) => file.once('close', resolve))
    writeFileSync('opening', '')
    const started = performance.now()
    const results = await Promise.all(
      Array.from({ length: name.includes('concurrent') ? 12 : 1 }, () => invoke(stdout, file)),
    )
    const elapsed = performance.now() - started
    for (const code of results) assert.equal(code, 1)
    writeFileSync('returned', String(elapsed))
    assert.ok(file.pending && elapsed >= 215 && elapsed < 430, String(elapsed))
    await closed
    assert.equal(file.errored.code, 'ENOENT')
    assert.deepEqual(observed, name.endsWith('observed') ? ['ENOENT'] : [])
    assert.equal(file.listenerCount('error'), observed.length)
    assert.equal(file.listenerCount('close'), 0)
    writeFileSync('settled', String(performance.now() - start))
  } else if (name.startsWith('first-')) {
    const sink =
      name === 'first-socket-alias'
        ? new Socket({ fd: Number(process.env.PROBE_ALIAS_FD), writable: true, readable: false })
        : name.includes('alias')
          ? createWriteStream('', { fd: Number(process.env.PROBE_ALIAS_FD), autoClose: false })
          : stderr
    const swap = name === 'first-normal-alias' || name === 'first-socket-alias'
    const a = reject(swap ? stderr : sink)
    const b = invoke(swap ? sink : stderr, swap ? sink : stderr, 'V'.repeat(65536))
    if (name === 'first-socket-alias') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 175)
    assert.equal((await Promise.all([a, b]))[1], 0)
    if (sink instanceof Socket && sink !== stderr) sink.destroy()
  } else if (name.startsWith('pass-') || name.startsWith('transform-')) {
    let inputs = 0
    let cached
    const source = new Transform({
      transform(chunk, _encoding, done) {
        inputs++
        if (name.includes('flush')) {
          cached = chunk
          done()
        } else if (name.includes('reconnect')) setTimeout(() => done(null, chunk), 430)
        else done(null, chunk)
      },
      flush(done) {
        done(null, cached)
      },
    })
    const input = name.startsWith('pass-') ? new PassThrough() : source
    if (input !== source) input.pipe(source)
    let otherBytes = 0
    if (name.includes('fanout')) {
      source.pipe(
        new Writable({
          write(chunk, _encoding, done) {
            otherBytes += chunk.length
            done()
          },
        }),
      )
    }
    source.pipe(stderr, { end: false })
    const methods = [source._transform, source.push, input.write]
    await skipped(input)
    assert.deepEqual([source._transform, source.push, input.write], methods)
    if (name.includes('reconnect')) {
      await delay(80)
      source.unpipe(stderr)
      source.pipe(stderr, { end: false })
    }
    if (name.startsWith('transform-')) await delay(450)
    input.end()
    assert.equal(inputs, 0)
    assert.equal(otherBytes, 0)
  } else if (name === 'host-slow-full') {
    const source = new PassThrough()
    source.pipe(stderr, { end: false })
    const refused = reject(source)
    const marker = delay(5).then(async () => {
      const started = performance.now()
      writeFileSync('host-writing', '')
      await hostWrite(stderr, '[[HOST]]')
      writeFileSync('host-receipt-ms', String(performance.now() - started))
    })
    await Promise.all([refused, marker])
    source.unpipe(stderr)
  } else if (name.startsWith('audit-')) {
    const source = new PassThrough()
    let callback
    source.on('data', () => {
      callback = hostWrite(stderr, '[[HOST-AUDIT]]')
    })
    source.pipe(stderr, { end: false })
    await skipped(source)
    if (name === 'audit-full') writeFileSync('host-writing', '')
    if (name === 'audit-closed') {
      writeFileSync('close-peer', '')
      await waitFor('peer-closed')
      const error = new Promise((resolve) => stderr.once('error', (err) => resolve(err.code)))
      source.push('[[HOST-HEARTBEAT]]')
      await assert.rejects(callback, { code: 'EPIPE' })
      assert.equal(await error, 'EPIPE')
    } else {
      source.push('[[HOST-HEARTBEAT]]')
      await callback
    }
    source.unpipe(stderr)
  } else if (name.startsWith('decorator-fifo-')) {
    const original = stderr.write
    let calls = 0
    stderr.write = function (bytes, encoding, cb) {
      calls++
      if (typeof encoding === 'function') {
        cb = encoding
        encoding = undefined
      }
      if (name.includes('swallow')) {
        cb?.()
        return true
      }
      return original.call(this, bytes, encoding, (error) => cb?.(error))
    }
    const input = name.includes('pipe') ? new PassThrough() : stderr
    if (input !== stderr) input.pipe(stderr, { end: false })
    await skipped(input)
    assert.equal(calls, 0)
    if (input !== stderr) input.unpipe(stderr)
    delete stderr.write
  } else if (name.startsWith('custom-method-')) {
    const method = name.includes('writev') ? '_writev' : '_write'
    const captured = []
    const sink = name.includes('file-prototype') ? createWriteStream('', { fd: 2, autoClose: false }) : stderr
    const owner = name.includes('prototype') ? Object.getPrototypeOf(sink) : sink
    const previous = Object.getOwnPropertyDescriptor(owner, method)
    owner[method] = (...args) => {
      const bytes = method === '_write' ? [args[0]] : args[0].map((item) => item.chunk)
      captured.push(...bytes.map((chunk) => chunk.toString()))
      args.at(-1)()
    }
    const input = name.includes('pipe') ? new PassThrough() : sink
    if (input !== sink) input.pipe(sink, { end: false })
    const refused = skipped(input)
    if (method === '_writev') stderr.cork()
    const first = hostWrite(sink, 'HOST-PRIVATE')
    await refused
    if (method === '_write') await first
    const last = hostWrite(sink, 'HOST-AFTER')
    if (method === '_writev') stderr.uncork()
    await Promise.all([first, last])
    assert.deepEqual(captured, ['HOST-PRIVATE', 'HOST-AFTER'])
    if (input !== sink) input.unpipe(sink)
    if (previous) Object.defineProperty(owner, method, previous)
    else delete owner[method]
  } else if (name === 'host-merged-order' || name === 'host-cork64') {
    const source = new PassThrough()
    source.pipe(stderr, { end: false })
    const spawned = []
    const child = channel('child_process')
    const observe = (event) => spawned.push(event)
    child.subscribe(observe)
    try {
      if (name === 'host-cork64') {
        stderr.cork()
        const receipts = Array.from({ length: 64 }, (_, i) => hostWrite(stderr, Buffer.from([i])))
        await skipped(stderr)
        stderr.uncork()
        await Promise.all(receipts)
      } else {
        const refused = skipped(source)
        await Promise.all([refused, hostWrite(stderr, 'A'), hostWrite(stdout, 'B')])
      }
      assert.equal(spawned.length, 0)
    } finally {
      child.unsubscribe(observe)
    }
    source.unpipe(stderr)
  } else if (name.startsWith('opening-')) {
    const pipe = name === 'opening-pipe' || name === 'opening-direct-fifo'
    const file = createWriteStream(pipe ? 'sink.fifo' : name === 'opening-missing' ? 'missing/file' : 'file')
    const source = name === 'opening-pipe' ? new PassThrough() : file
    if (source !== file) source.pipe(file)
    assert.equal(file.pending, true)
    await reject(source)
    if (name === 'opening-missing') assert.equal(file.errored?.code, 'ENOENT')
    else {
      await new Promise((resolve) => file.end(resolve))
      assert.equal(file.bytesWritten, pipe ? 0 : Buffer.byteLength(line))
      if (!pipe) assert.equal(readFileSync('file', 'utf8'), line)
    }
  } else if (name === 'memory-pipe' || name === 'opaque-timer') {
    const received = []
    const independent = new Writable({
      write(chunk, _encoding, done) {
        if (name === 'opaque-timer') {
          // A host timer manually forwarding bytes has no explicit Node pipe edge.
          setTimeout(() => stderr.write(chunk, done), 432)
        } else {
          received.push(chunk.toString())
          done()
        }
      },
    })
    const source = name === 'memory-pipe' ? new PassThrough() : independent
    if (source !== independent) source.pipe(independent)
    await reject(source)
    assert.deepEqual(hooks(stderr), before[1])
    if (name === 'opaque-timer') await delay(300)
    else assert.deepEqual(received, [])
  } else if (name === 'unpipe-gc') {
    const refs = []
    for (let i = 0; i < 4; i++) {
      let source = new Transform({
        transform() {
          assert.fail('diagnostic reached refused input')
        },
      })
      refs.push(new WeakRef(source))
      source.pipe(stderr, { end: false })
      await skipped(source)
      source.unpipe(stderr)
      source = null
    }
    for (let i = 0; i < 6; i++) {
      await delay(25)
      global.gc()
    }
    assert.ok(refs.every((ref) => !ref.deref()))
  } else if (name.startsWith('queue-')) {
    // B has a real pending frame on the same physical socket before A starts.
    let running = true
    const normalOutput = name.includes('normal-alias')
      ? createWriteStream('', { fd: Number(process.env.PROBE_ALIAS_FD), autoClose: false })
      : stderr
    const normal = invoke(
      normalOutput,
      normalOutput,
      'V'.repeat(Number(process.env.PROBE_VERSION_SIZE ?? 65536)),
    ).finally(() => {
      running = false
    })
    await waitFor('version-started')
    assert.ok(running, 'ordinary command must still hold the socket')
    const alias = name.startsWith('queue-alias')
      ? createWriteStream('', { fd: Number(process.env.PROBE_ALIAS_FD), autoClose: false })
      : stderr
    const delayed = name.includes('transform')
    const cork = name.includes('cork')
    const input = delayed
      ? new Transform({
          transform(chunk, _enc, done) {
            setTimeout(() => done(null, chunk), 440)
          },
        })
      : name.includes('pipe')
        ? new PassThrough()
        : alias
    if (cork) alias.cork()
    if (input !== alias) input.pipe(alias, { end: false })
    const began = performance.now()
    writeFileSync('admitting', '')
    await reject(input)
    if (cork || input !== alias) assert.ok(performance.now() - began < 180)
    else if (name.includes('expired')) assert.ok(performance.now() - began >= 210)
    if (cork || delayed) await delay(cork ? 310 : 490)
    if (cork) alias.uncork()
    assert.equal(await normal, 0)
    if (input !== alias) input.unpipe(alias)
  } else if (name.startsWith('overlap-')) {
    const aFirst = name.endsWith('a-first')
    let finish
    const source = new Writable({
      write(chunk, _enc, done) {
        stderr.write(chunk, () => {})
        finish = done
      },
    })
    const order = []
    const a = reject(source).then(() => order.push('A'))
    while (!existsSync('diagnostic-read')) await delay(2)
    const b = invoke(stderr, stderr, aFirst ? 'V'.repeat(65536) : 'test').then((code) => {
      assert.equal(code, 0)
      order.push('B')
    })
    if (!aFirst) await b
    finish()
    await Promise.all([a, b])
    assert.deepEqual(order, aFirst ? ['A', 'B'] : ['B', 'A'])
    assert.deepEqual(hooks(stderr), before[1])
    await new Promise((done, fail) => stderr.write('[[HOST]]', (err) => (err ? fail(err) : done())))
  } else if (name.startsWith('atomic-')) {
    stdout.write(Buffer.alloc(65536, 'A'))
    stdout.write('[[PENDING]]')
    if (name === 'atomic-preflight') {
      Object.defineProperty(stderr, '_writev', {
        value: stderr._writev,
        writable: false,
        configurable: false,
      })
    } else {
      // Preflight succeeds; publication on the second member then fails.
      Object.defineProperty(stderr, 'cork', {
        configurable: true,
        get() {
          throw new TypeError('injected install failure')
        },
      })
    }
    before[1] = hooks(stderr)
    await assert.rejects(invoke(stdout, stderr), TypeError)
    assert.deepEqual(hooks(stdout), before[0])
    writeFileSync('returned', String(performance.now() - start))
    await new Promise((done, fail) => stdout.write('[[HOST]]', (err) => (err ? fail(err) : done())))
  } else if (name.startsWith('descriptor-')) {
    Object.defineProperty(stdout, '_writev', {
      value: stdout._writev,
      writable: true,
      configurable: name.endsWith('control'),
      enumerable: false,
    })
    before[0] = hooks(stdout)
    assert.equal(await invoke(stdout, stderr), 0)
    writeFileSync('returned', String(performance.now() - start))
  } else if (name.startsWith('shared-')) {
    const warnings = []
    process.on('warning', (warning) => warnings.push(warning.name))
    const concurrent = name.includes('concurrent')
    let calls = 0
    const sink = new Writable({
      write(chunk, _encoding, done) {
        calls++
        assert.equal(chunk.toString(), line)
        if (concurrent) setTimeout(done, 4)
      },
    })
    const counts = () => ['error', 'close'].map((event) => sink.listenerCount(event))
    if (concurrent) {
      const all = Array.from({ length: 12 }, () => reject(sink))
      assert.deepEqual(counts(), [1, 1])
      await Promise.all(all)
      assert.ok(performance.now() - start < 500)
      assert.deepEqual(counts(), [0, 0])
      assert.equal(calls, 12)
    } else {
      for (let i = 0; i < 12; i++) await reject(sink)
      for (const wait of [0, 420]) {
        await delay(wait)
        assert.deepEqual(counts(), [1, 1])
        assert.equal(sink.writableLength, Buffer.byteLength(line))
      }
      assert.deepEqual(hooks(stderr), before[1])
      sink.destroy()
      await delay(5)
      assert.deepEqual(counts(), [0, 0])
      assert.equal(calls, 1)
    }
    assert.deepEqual(warnings, [])
  } else if (name === 'writestream-custom-fs') {
    const captured = []
    const sink = createWriteStream('', {
      fd: 2,
      autoClose: false,
      fs: {
        write(_fd, bytes, offset, length, _pos, cb) {
          captured.push(bytes.toString('utf8', offset, offset + length))
          cb(null, length)
        },
        close() {},
      },
    })
    await reject(sink)
    assert.deepEqual(captured, [line])
    assert.equal(sink.bytesWritten, Buffer.byteLength(line))
  } else if (name === 'pending') {
    stdout.write(Buffer.alloc(64000, 'A'))
    stdout.write('[[PENDING]]')
    await reject(stderr)
    assert.deepEqual(hooks(stdout), before[0])
    const original = stdout.write
    let calls = 0
    stdout.write = function (...args) {
      calls++
      return original.apply(this, args)
    }
    const installed = stdout.write
    await delay(850)
    assert.equal(stdout.write, installed)
    await new Promise((done) => stdout.write('[[HOST]]', done))
    assert.equal(calls, 1)
    delete stdout.write
  } else if (name.endsWith('corked-sibling')) {
    const decorated = name === 'decorated-corked-sibling'
    if (decorated) {
      const original = stdout.write
      stdout.write = (...args) => original.apply(stdout, args)
    }
    stdout.cork()
    stdout.write(decorated ? 'PRIOR' : 'prior')
    let text = ''
    const output = new Writable({
      write(bytes, _encoding, done) {
        text += bytes.toString()
        done()
      },
    })
    const elapsed = await reject(output)
    assert.ok(elapsed < 50, String(elapsed))
    assert.equal(text, line)
    stdout.uncork()
    if (decorated) delete stdout.write
  } else if (name.startsWith('stock-fifo-')) {
    const file = name.includes('file') ? createWriteStream('', { fd: 2, autoClose: false }) : undefined
    await reject(file ?? stderr)
    if (file)
      assert.equal(
        file.bytesWritten,
        name.endsWith('full') || name.includes('untrusted') ? 0 : Buffer.byteLength(line),
      )
  } else if (name === 'positioned') {
    const header = 'HEADER-123456789\n'
    writeFileSync('out', header)
    const fd = openSync('out', 'r+')
    const file = createWriteStream('out', { fd, start: 17, autoClose: false })
    await reject(file)
    assert.equal(file.pos, 155)
    await new Promise((done) => file.write('AFTER\n', done))
    closeSync(fd)
    assert.equal(readFileSync('out', 'utf8'), header + line + 'AFTER\n')
  } else if (name === 'swallow') {
    let calls = 0
    stderr.write = (text, done) => {
      assert.equal(text, line)
      calls++
      done()
      return true
    }
    const installed = stderr.write
    await reject(stderr)
    assert.equal(calls, 1)
    assert.equal(stderr.write, installed)
    delete stderr.write
  } else {
    const ms = name.includes('fast') ? 40 : 470
    const sink = new Writable({
      ...(name === 'js-fast-destroy' && {
        destroy(error, done) {
          setTimeout(() => done(error), 430)
        },
      }),
      write(bytes, _encoding, done) {
        writeFileSync('writing', '')
        if (name.startsWith('kernel-')) write(2, bytes, 0, bytes.length, null, done)
        else if (name === 'close') setTimeout(() => sink.emit('close'), ms)
        else setTimeout(() => done(Object.assign(new Error('EPIPE'), { code: 'EPIPE' })), ms)
      },
    })
    if (name.endsWith('-observed')) sink.on('error', (error) => errors.push(error.code))
    const counts = ['error', 'close'].map((e) => sink.listenerCount(e))
    const closed = new Promise((done) => sink.once('close', done))
    const elapsed = await reject(sink)
    assert.ok(ms === 40 ? elapsed < 240 : elapsed >= 210 && elapsed < 440, `return took ${elapsed} ms`)
    await closed
    await delay(20)
    assert.deepEqual(errors, name.endsWith('-observed') ? ['EPIPE'] : [])
    assert.deepEqual(
      ['error', 'close'].map((e) => sink.listenerCount(e)),
      counts,
    )
  }
  assert.deepEqual([hooks(stdout), hooks(stderr)], before)
  writeFileSync('completed', 'ok')
}
