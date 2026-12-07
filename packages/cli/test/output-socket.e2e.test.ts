import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const exec = promisify(execFile)
const cli = resolve(import.meta.dirname, '../src/bin.ts')
const fixture = (name: string) => resolve(import.meta.dirname, 'fixtures', name)
const node = [process.execPath, '--import', import.meta.resolve('tsx')]

describe.skipIf(process.platform === 'win32')('redirected CLI output over a Unix socketpair', () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agh-output-socket-'))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))
  const options = () => ({
    cwd: root,
    env: { ...process.env, AGH_HOME: root, AGH_TELEMETRY_DISABLED: '1' },
    maxBuffer: 4 * 1024 * 1024,
    timeout: 60_000,
  })
  async function socket(
    args: string[],
    capacity: number,
    size: number,
    interval: number,
    merged = false,
    stopAfterMain = false,
    reblock = false,
  ) {
    const path = join(root, 'received')
    const { stdout } = await exec(
      'python3',
      [
        fixture('output-socket.py'),
        path,
        String(capacity),
        String(size),
        String(interval),
        (stopAfterMain ? 'embedded-' : '') + (reblock ? 'reblock' : merged ? 'merged' : 'separate'),
        ...node,
        ...args,
      ],
      { ...options(), timeout: 200_000 },
    )
    const result = JSON.parse(stdout) as { code: number; elapsed: number; restored: boolean; stderr: string }
    if (!reblock) expect(result.restored).toBe(true)
    return { ...result, bytes: readFileSync(path) }
  }

  it.each([false, true])(
    'preserves same-tick cross-stream call order (executable %s)',
    async (executable) => {
      const start = executable
        ? `const {runExecutable} = await import(${JSON.stringify(new URL('../src/bin.ts', import.meta.url).href)}); process.argv = [process.execPath, 'agh', 'api', '--help']; const finished = runExecutable();`
        : `const { acquireOutputPipes } = await import(${JSON.stringify(new URL('../src/output/fd-output.ts', import.meta.url).href)}); const release = acquireOutputPipes([process.stdout, process.stderr]);`
      const code =
        start +
        `
      process.stdout.write('A'); process.stdout.write('B'); process.stderr.write('');
      process.stderr.write('C'); process.stdout.write(Buffer.alloc(0)); process.stdout.write('D');
    ` +
        (executable ? 'await finished' : 'await release()')
      const actual = await socket(['--input-type=module', '--eval', code], 2048, 4096, 0.001, true)
      expect(actual.code, actual.stderr).toBe(0)
      expect(actual.bytes.toString().slice(0, 4)).toBe('ABCD')
      if (!executable) expect(actual.bytes.toString()).toBe('ABCD')
    },
    60_000,
  )

  it.each([false, true])(
    'allows a sibling write after queuing and corking stdout (executable %s)',
    async (executable) => {
      const start = executable
        ? `const {runExecutable} = await import(${JSON.stringify(new URL('../src/bin.ts', import.meta.url).href)}); process.argv = [process.execPath,'agh','api','--help']; const finished = runExecutable();`
        : `const {acquireOutputPipes} = await import(${JSON.stringify(new URL('../src/output/fd-output.ts', import.meta.url).href)}); const release = acquireOutputPipes([process.stdout, process.stderr]);`
      const code =
        start +
        `
      const o = process.stdout, e = process.stderr;
      o.write('A'); o.write('B'); o.cork();
      await new Promise(done => e.write('C', done));
      o.uncork();
      ` +
        (executable ? 'await finished' : 'await release()')
      const actual = await socket(['--input-type=module', '--eval', code], 2048, 4096, 0.001, true)
      expect(actual.code, actual.stderr).toBe(0)
      expect(actual.elapsed).toBeLessThan(5)
      const help = executable
        ? (await exec(node[0]!, [...node.slice(1), cli, 'api', '--help'], options())).stdout
        : ''
      expect(actual.bytes.toString()).toBe('ACB' + help)
    },
    60_000,
  )

  it.each(['direct', 'concurrent', 'private', 'executable-help', 'executable-print'])(
    'preserves socket close semantics for %s writes',
    async (mode) => {
      const args =
        mode === 'executable-help'
          ? [cli, 'api', '--help']
          : mode === 'executable-print'
            ? [fixture('print-pipe.ts'), '-p', 'abc', '--mode', 'json']
            : [fixture('closed-fd.ts'), mode]
      await exec('python3', [fixture('closed-fd.py'), mode, ...node, ...args], options())
    },
    60_000,
  )

  it('sends embedded version output through the original public write decorator', async () => {
    const entry = new URL('../src/index.ts', import.meta.url).href
    const code = `
      import assert from 'node:assert/strict'
      const {main} = await import(${JSON.stringify(entry)})
      const out = process.stdout, write = out.write, transcript = []
      const decorate = out.write = function(chunk, ...args) {
        transcript.push(chunk)
        return write.call(this, '[embed]' + chunk, ...args)
      }
      const status = await main(['--version'], {
        stdin:process.stdin, stdout:out, stderr:process.stderr, cwd:process.cwd(), env:process.env, agnesVersion:'0.0.0'
      })
      assert.equal(status, 0)
      assert.deepEqual(transcript, ['agh 0.0.0 node ' + process.versions.node + ' protocol _agnes/v1\\n'])
      assert.equal(out.write, decorate)
    `
    const actual = await socket(['--input-type=module', '--eval', code], 2048, 4096, 0.001)
    expect(actual.code, actual.stderr).toBe(0)
    expect(actual.bytes.toString()).toBe(
      `[embed]agh 0.0.0 node ${process.versions.node} protocol _agnes/v1\n`,
    )
  })

  it.each(['acp', 'swallow', 'split', 'interleave'])(
    'preserves backpressure and delivery through a %s decorator',
    async (mode) => {
      const preload = join(root, 'watermark.cjs')
      writeFileSync(preload, "require('node:stream').setDefaultHighWaterMark(false, 64)")
      const actual = await socket(
        ['--require', preload, fixture('decorated-output.ts'), mode],
        2048,
        4096,
        0.001,
        mode !== 'acp',
      )
      expect(actual.code, actual.stderr || actual.bytes.toString()).toBe(0)
      if (mode === 'acp') {
        expect(actual.stderr).toBe('')
        expect(
          actual.bytes
            .toString()
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line)),
        ).toMatchObject([
          { id: 1, result: { protocolVersion: 1 } },
          // The local endpoint responds to the optional session/list method with METHOD_NOT_FOUND.
          { jsonrpc: '2.0', id: 2, error: { code: -32601, data: { method: 'session/list' } } },
        ])
      } else if (mode === 'interleave') expect(actual.bytes.toString()).toBe('ABCD')
      else {
        const version = `[first]agh 0.0.0 node ${process.versions.node} protocol _agnes/v1\n`
        expect(actual.bytes.toString()).toBe((mode === 'split' ? version : '') + 'HOST-NOTICE\nHOST-AFTER\n')
      }
    },
    60_000,
  )

  it('preserves host methods installed before an output lease is released', async () => {
    const code = `
      import assert from 'node:assert/strict'
      const { acquireOutputPipes } = await import(${JSON.stringify(new URL('../src/output/fd-output.ts', import.meta.url).href)})
      const out = process.stdout
      const keys = ['write', 'cork', '_write', '_writev']
      const originals = keys.map(key => out[key])
      const release = acquireOutputPipes([out])
      const host = originals.map(fn => function(...args) { return fn.apply(this, args) })
      keys.forEach((key, i) => { out[key] = host[i] })
      await release()
      assert.deepEqual(keys.map(key => out[key]), host)
      out.write('HOST')
    `
    const actual = await socket(['--input-type=module', '--eval', code], 2048, 4096, 0.001)
    expect(actual.code, actual.stderr).toBe(0)
    expect(actual.bytes.toString()).toBe('HOST')
  })

  it('queues 6,000 decorated corked writes without copying the pending buffer', async () => {
    const code = `
      import assert from 'node:assert/strict'
      import { Writable } from 'node:stream'
      const { acquireOutputPipes } = await import(${JSON.stringify(new URL('../src/output/fd-output.ts', import.meta.url).href)})
      const out = process.stdout, write = out.write
      out.write = function(...args) { return write.apply(this, args) }
      const release = acquireOutputPipes([out])
      const getter = Object.getOwnPropertyDescriptor(Writable.prototype, 'writableBuffer').get
      let copies = 0
      Object.defineProperty(out, 'writableBuffer', { configurable: true, get() { copies++; return getter.call(this) } })
      out.cork()
      for (let i = 0; i < 6000; i++) out.write('X')
      assert.equal(copies, 0)
      out.uncork()
      await release()
    `
    const actual = await socket(['--input-type=module', '--eval', code], 2048, 4096, 0.001)
    expect(actual.code, actual.stderr).toBe(0)
    expect(actual.bytes.toString()).toBe('X'.repeat(6000))
  }, 60_000)

  it.each(['socket', 'fifo', 'kill', 'kill-queued', 'kill-active'])(
    'restores a live embedded host after %s output',
    async (mode) => {
      const preload = join(root, 'writer.cjs')
      writeFileSync(
        preload,
        `
      const cp = require('node:child_process'), spawn = cp.spawn;
      cp.spawn = function (...args) {
        const child = spawn.apply(this, args);
        if (args[1]?.some?.(arg => typeof arg === 'string' && arg.includes('fs.write(4,'))) {
          const fs = require('node:fs');
          if (fs.existsSync('helper-pid')) return child;
          fs.writeFileSync('helper-pid', String(child.pid));
          if (${JSON.stringify(mode)} === 'kill-active') child.once('message', () => {
            // Ensure the next IPC request has been issued but cannot be acknowledged.
            process.kill(child.pid, 'SIGSTOP');
            const send = child.send;
            child.send = function(...args) {
              const issued = send.apply(this, args);
              fs.writeFileSync('active-request', '');
              return issued;
            };
          });
        }
        return child;
      };
      require('node:module').syncBuiltinESMExports();
    `,
      )
      await exec(
        'python3',
        [fixture('embedded-fd.py'), mode, ...node, '--require', preload, fixture('embedded-fd.ts'), mode],
        options(),
      )
    },
    60_000,
  )

  it.each([false, true])(
    'delivers API help at 32 bytes every 250 ms (reblocked %s)',
    async (reblock) => {
      const args = [cli, 'api', '--help']
      const expected = await exec(node[0]!, [...node.slice(1), ...args], { ...options(), encoding: 'buffer' })
      const actual = await socket(args, 2048, 32, 0.25, false, false, reblock)
      expect(actual.code, actual.stderr).toBe(0)
      expect(actual.elapsed).toBeGreaterThan(10)
      expect(actual.bytes.equals(expected.stdout)).toBe(true)
    },
    210_000,
  )

  it('delivers a complete default export below the 64 KiB socket writable threshold', async () => {
    const cmd = [...node.slice(1), fixture('print-pipe.ts')]
    const seed = exec(process.execPath, [...cmd, '-p', 'reply', '--mode', 'json'], options())
    seed.child.stdin?.end()
    const session = JSON.parse((await seed).stdout).sessionId
    const expected = join(root, 'expected.ndjson')
    await exec(process.execPath, [...cmd, 'export', session, '--out', expected], options())
    const actual = await socket([fixture('print-pipe.ts'), 'export', session], 65536, 1024, 0.25)
    expect(actual.code, actual.stderr).toBe(0)
    expect(actual.elapsed).toBeGreaterThan(10)
    expect(actual.bytes.length).toBeGreaterThan(256 * 1024)
    expect(actual.bytes.equals(readFileSync(expected))).toBe(true)
  }, 240_000)

  it.each([
    ['preload', "process.stderr.write(Buffer.alloc(32768, 'P'))", 128, 0.1],
    [
      'two preloads',
      "process.stderr.write(Buffer.alloc(32768, 'P')); process.stderr.write('[[EARLY-Q]]')",
      256,
      0.012,
    ],
    ['empty cork', 'process.stderr.cork()', 4096, 0.001],
  ] as const)(
    'delivers complete help behind %s on merged stdio',
    async (mode, preload, size, rate) => {
      const args = [cli, 'api', '--help']
      const expected = (
        await exec(node[0]!, [...node.slice(1), ...args], { ...options(), encoding: 'buffer' })
      ).stdout
      const file = join(root, 'preload.cjs')
      writeFileSync(file, preload)
      const actual = await socket(['--require', file, ...args], 2048, size, rate, true)
      expect(actual.code, actual.stderr).toBe(0)
      const prefix = Buffer.from(
        mode === 'empty cork' ? '' : 'P'.repeat(32768) + (mode === 'two preloads' ? '[[EARLY-Q]]' : ''),
      )
      expect(actual.bytes.equals(Buffer.concat([prefix, expected]))).toBe(true)
      if (mode === 'preload') expect(actual.elapsed).toBeGreaterThan(10)
    },
    120_000,
  )

  it('serializes ready bytes behind libuv while nested corks stay local to stderr', async () => {
    const module = new URL('../src/output/fd-output.ts', import.meta.url).href
    const actual = await socket(
      [
        '--input-type=module',
        '--eval',
        `
      const { acquireOutputPipes } = await import(${JSON.stringify(module)})
      process.stderr.write(Buffer.alloc(8192, 'L'))
      process.stderr.cork()
      process.stderr.write('Q')
      const release = acquireOutputPipes([process.stdout,process.stderr])
      process.stderr.cork()
      process.stderr.write('C')
      process.stderr.uncork()
      await new Promise(resolve => process.stdout.write(Buffer.alloc(16384, 'A'), resolve))
      await new Promise(resolve => process.stdout.write('B', resolve))
      process.stderr.uncork()
      await new Promise(resolve => process.stdout.write('D', resolve))
      await release()
    `,
      ],
      2048,
      128,
      0.002,
      true,
    )
    expect(actual.code, actual.stderr).toBe(0)
    expect(actual.bytes.toString()).toBe('L'.repeat(8192) + 'A'.repeat(16384) + 'BQCD')
  }, 60_000)

  it.each([false, true])(
    'restores host stdio after embedded main (merged %s)',
    async (merged) => {
      const result = await socket([fixture('embedded-output.ts')], 2048, 1024, 0.025, merged, true)
      expect(result.code, result.stderr).toBe(0)
      expect(readFileSync(join(root, 'host-alive'), 'utf8')).toBe('alive')
    },
    90_000,
  )

  it.each([false, true])(
    'bounds a permanently unread shared socket (pre-existing write %s)',
    async (prior) => {
      const args = [cli, 'api', '--help']
      if (prior) {
        const file = join(root, 'preload.cjs')
        writeFileSync(file, "process.stderr.write(Buffer.alloc(32768, 'P'))")
        args.unshift('--require', file)
      }
      const actual = await socket(args, 2048, 0, 0.025, true)
      expect(actual.code).toBe(1)
      expect(actual.elapsed).toBeGreaterThanOrEqual(10)
      // A preload writes before the CLI modules have been imported and their watchdog installed.
      expect(actual.elapsed).toBeLessThan(prior ? 18 : 12)
    },
    60_000,
  )

  it.each([
    ['SIGTERM', 143],
    ['SIGINT', 130],
  ] as const)(
    'finishes an interrupted frame stream across the signal grace period (%s)',
    async (signal, code) => {
      const actual = await socket([fixture('timeout-socket.ts'), signal], 2048, 128, 0.03)
      expect(actual.code, actual.stderr).toBe(code)
      const afterCancel =
        Number(readFileSync(join(root, 'return-time'))) - Number(readFileSync(join(root, 'cancel-time')))
      expect(afterCancel).toBeGreaterThan(5000)
      expect(actual.stderr).not.toMatch(/incomplete/i)
      const frames = actual.bytes
        .toString()
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line))
      expect(frames.map((f) => f.event?.type ?? f.v)).toEqual([
        'assistant/message',
        'turn/end',
        'agnes-cli-result/v1',
      ])
      expect(frames.at(-1)).toMatchObject({ text: 'x'.repeat(18_000), exitCode: code })
    },
    60_000,
  )

  it.each([true, false])(
    'preserves the deadline result with an in-flight frame (reader drains %s)',
    async (drains) => {
      const actual = await socket([fixture('timeout-socket.ts')], 2048, drains ? 512 : 0, 0.035)
      expect(actual.code, actual.stderr).toBe(124)
      const afterCancel =
        Number(readFileSync(join(root, 'return-time'))) - Number(readFileSync(join(root, 'cancel-time')))
      if (drains) {
        expect(afterCancel).toBeGreaterThan(250)
        expect(actual.stderr).not.toMatch(/incomplete/i)
        const frames = actual.bytes
          .toString()
          .trimEnd()
          .split('\n')
          .map((line) => JSON.parse(line))
        expect(frames).toMatchObject([
          { event: { seq: 1, type: 'assistant/message', data: { content: [{ text: 'x'.repeat(18_000) }] } } },
          { event: { seq: 2, type: 'turn/end' } },
          { v: 'agnes-cli-result/v1', exitCode: 124, text: 'x'.repeat(18_000) },
        ])
      } else {
        expect(actual.stderr).toMatch(/incomplete/i)
        expect(afterCancel).toBeGreaterThan(180)
        expect(afterCancel).toBeLessThan(600)
      }
    },
    60_000,
  )
})

it.skipIf(process.platform === 'win32')(
  'preserves host transports, frame ownership and bounded alias receipts',
  async () => {
    const { stdout } = await promisify(execFile)('python3', [
      resolve(import.meta.dirname, 'fixtures/normal-output.py'),
      new URL('../src/bin.ts', import.meta.url).href,
      new URL('../src/output/stdout.ts', import.meta.url).href,
      resolve(import.meta.dirname, '../../../tools/test-fixtures/tls'),
      process.execPath,
      '--import',
      import.meta.resolve('tsx'),
    ])
    expect(stdout.trim().split('\n')).toHaveLength(40)
  },
  120_000,
)
