import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const exec = promisify(execFile)
const fixture = (file: string) => resolve(import.meta.dirname, 'fixtures', file)
const output = new URL('../src/output/fd-output.ts', import.meta.url).href

const cases = [
  ['deadline', 'nonblock', 128, 0.02],
  ['deadline', 'reblock', 128, 0.02],
  ['ordinary', 'nonblock', 16, 0.65],
  ['ordinary', 'reblock', 16, 0.65],
  ['deadline', 'reblock', 0, 0.025],
  ['ordinary', 'reblock', 0, 0.025],
] as const
const matrix = cases.flatMap(([mode, blocking, size, interval]) =>
  (blocking === 'reblock' ? ['native', 'old', 'absent'] : ['native']).map((addon) => ({
    mode,
    blocking,
    size,
    interval,
    addon,
  })),
)
it.skipIf(process.platform === 'win32').each(matrix)(
  'delivers $mode on a $blocking FIFO reading $size bytes with $addon addon',
  async ({ mode, blocking, size, interval, addon }) => {
    const dir = mkdtempSync(join(tmpdir(), 'agh-output-fifo-'))
    try {
      const preload = join(dir, 'resolve.cjs')
      if (addon !== 'native') {
        const minimal = join(dir, 'old.cjs')
        writeFileSync(
          minimal,
          `exports.abiVersion = 1; exports.deletePrivateArtifact = () => {}; exports.getFdBlocking = require(${JSON.stringify(fileURLToPath(import.meta.resolve('@agnes/system-node/native')))}).getFdBlocking`,
        )
        writeFileSync(
          preload,
          `
          const Module = require('node:module'), original = Module._resolveFilename
          Module._resolveFilename = function(name, ...rest) {
            if (name !== '@agnes/system-node/native') return original.call(this, name, ...rest)
            ${addon === 'old' ? `return ${JSON.stringify(minimal)}` : "throw new Error('unavailable')"}
          }
        `,
        )
      }
      const args =
        mode === 'deadline'
          ? [fixture('timeout-socket.ts')]
          : [
              '--input-type=module',
              '--eval',
              `
      const {acquireCommandOutputs,fdOutput} = await import(${JSON.stringify(output)})
      const lease = acquireCommandOutputs({stdout:process.stdout,stderr:process.stderr})
      await new Promise(done => lease.io.stdout.write(Buffer.alloc(8704,'F'), done))
      if (fdOutput(process.stdout).incomplete) process.exitCode = 1
      await lease.release(false)
    `,
            ]
      const { stdout } = await exec(
        'python3',
        [
          fixture('slow-fifo.py'),
          String(size),
          String(interval),
          blocking,
          process.execPath,
          ...(addon === 'native' ? [] : ['--require', preload]),
          '--import',
          import.meta.resolve('tsx'),
          ...(process.platform === 'linux' && addon !== 'native' && mode === 'ordinary'
            ? [resolve(import.meta.dirname, '../src/bin.ts'), '--version']
            : args),
        ],
        { cwd: dir, timeout: 160_000 },
      )
      const result = JSON.parse(stdout)
      const received = readFileSync(join(dir, 'received'))
      if (process.platform === 'linux' && addon !== 'native') {
        expect(result.code).toBe(1)
        expect(received.length).toBe(0)
        expect(result.stderr).toMatch(
          /Linux FIFO output requires the current @agnes\/system-node native addon/i,
        )
        expect(result.stderr).toMatch(/rebuild/i)
        if (mode === 'ordinary') expect(result.stderr).toMatch(/^agh: [^\n]+\n$/)
        return
      }
      expect(result.code, result.stderr).toBe(mode === 'deadline' ? 124 : size ? 0 : 1)
      if (mode === 'deadline') {
        const grace =
          Number(readFileSync(join(dir, 'return-time'))) - Number(readFileSync(join(dir, 'cancel-time')))
        if (!size) {
          expect(result.stderr).toMatch(/incomplete/i)
          expect(grace).toBeGreaterThan(170)
          expect(grace).toBeLessThan(600)
          return
        }
        expect(grace).toBeGreaterThan(250)
        expect(result.stderr).not.toMatch(/incomplete/i)
        const frames = received
          .toString()
          .trimEnd()
          .split('\n')
          .map((line) => JSON.parse(line))
        expect(frames).toMatchObject([
          { event: { type: 'assistant/message', data: { content: [{ text: 'x'.repeat(18000) }] } } },
          { event: { type: 'turn/end' } },
          { v: 'agnes-cli-result/v1', text: 'x'.repeat(18000), exitCode: 124 },
        ])
        expect(received.length).toBe(37009)
      } else if (size) {
        expect(received.equals(Buffer.alloc(8704, 'F'))).toBe(true)
        expect(result.elapsed).toBeGreaterThan(10)
      } else {
        expect(result.elapsed).toBeGreaterThanOrEqual(9.5)
        expect(result.elapsed).toBeLessThan(12)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
  180_000,
)

it.skipIf(process.platform === 'win32').each([250, 10_000])(
  'refreshes the %i ms no-progress window when only the kernel backlog decreases',
  async (window) => {
    const dir = mkdtempSync(join(tmpdir(), 'agh-queue-'))
    const stdout = new URL('../src/output/stdout.ts', import.meta.url).href
    const interval = Math.floor(window * 0.55)
    try {
      writeFileSync(join(dir, 'probe-interval'), String(interval))
      const code = `
        import {writeFileSync, writeSync} from 'node:fs'
        const {acquireCommandOutputs} = await import(${JSON.stringify(output)})
        const {printOutput, flushOutputs} = await import(${JSON.stringify(stdout)})
        writeSync(1, '!')
        const start = performance.now()
        const lease = acquireCommandOutputs({stdout:process.stdout, stderr:process.stderr})
        if (${window} === 250) {
          const frames = printOutput(lease.io.stdout)
          frames.interrupt(124)
          void frames.write('pending')
          const failure = await frames.failed
          if (!failure.message.includes('incomplete')) throw failure
          await frames.close()
        } else {
          lease.io.stdout.write('pending')
          if (await flushOutputs(lease.outputs)) throw new Error('false delivery')
        }
        await lease.release(true)
        writeFileSync('elapsed', String(performance.now() - start))
      `
      const args = [
        fixture('slow-fifo.py'),
        '4096',
        '0.01',
        'nonblock',
        process.execPath,
        '--import',
        import.meta.resolve('tsx'),
        '--require',
        fixture('fifo-queue-probe.cjs'),
        '--input-type=module',
        '--eval',
        code,
      ]
      const result = await exec('python3', args, { cwd: dir, timeout: 40_000 })
      expect(JSON.parse(result.stdout)).toMatchObject({ code: 0, stderr: '' })
      expect(readFileSync(join(dir, 'received'), 'utf8')).toBe('!')
      const elapsed = Number(readFileSync(join(dir, 'elapsed')))
      expect(elapsed).toBeGreaterThanOrEqual(2 * interval + window - 40)
      expect(elapsed).toBeLessThan(2 * interval + window + 700)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
  45_000,
)

it.skipIf(process.platform === 'win32').each(['old', 'previous', 'absent'])(
  'bounds both entry points on output admission failure with the %s addon',
  async (addon) => {
    const root = mkdtempSync(join(tmpdir(), 'agh-admission-'))
    try {
      const native = join(root, 'native.cjs')
      writeFileSync(
        native,
        `module.exports = {
        abiVersion: 1, deletePrivateArtifact() {}, getFdBlocking() { return true },
        tryWriteSocketNonBlocking: require(${JSON.stringify(fileURLToPath(import.meta.resolve('@agnes/system-node/native')))}).tryWriteSocketNonBlocking,
        ${addon === 'previous' ? 'getPipeQueuedBytes() { return 0 }, tryWritePipeNonBlocking() { return 1 }' : ''}
      }`,
      )
      const preload = join(root, 'resolve.cjs')
      writeFileSync(
        preload,
        `
        const Module = require('node:module'), original = Module._resolveFilename
        Module._resolveFilename = function(name, ...rest) {
          if (name !== '@agnes/system-node/native') return original.call(this, name, ...rest)
          ${addon === 'absent' ? "throw new Error('unavailable')" : `return ${JSON.stringify(native)}`}
        }`,
      )
      if (addon === 'previous') {
        for (const name of [
          'pass-separate-full',
          'first-socket-alias',
          'file-frame-pending',
          'file-frame-unknown',
          'unused-corked-file',
          'filehandle-method-empty',
          'filehandle-option-empty',
          'filehandle-method-full',
          'filehandle-option-full',
          'filehandle-method-regular',
          'filehandle-option-regular',
          'regular-pending-conflict-write',
          'regular-pending-conflict-end',
          'terminal-authorized',
          'file-frame-slow',
          'file-frame-stalled',
          'file-frame-closed',
          'physical-socket-pipe-full',
          'physical-socket-decorated-full',
          'physical-fake-tty-full',
          'first-direct',
          'first-alias',
          'first-normal-alias',
          'queue-normal-alias-expired',
          'downstream-device',
          'downstream-delayed',
          'queue-pipe-transform',
          'queue-alias-cork',
          'preimport-socket',
          'preimport-file',
          'preimport-socket-untrusted',
          'preimport-file-untrusted',
          'stock-fifo-untrusted-empty',
          'stock-fifo-file-untrusted-empty',
          'regular-utf16',
          'regular-pending-utf16',
          'regular-finish',
          'late-open-alone',
          'late-open-observed',
          'late-open-concurrent',
          'opening-direct-fifo',
          'physical-fake-direct-full',
          'pass-merged-full',
          'pass-separate-empty',
          'pass-merged-empty',
          'pass-fanout-full',
          'transform-reconnect-full',
          'transform-reconnect-empty',
          'transform-flush-full',
          'transform-flush-empty',
          'host-slow-full',
          'audit-closed',
          'audit-full',
          'audit-open',
          'decorator-fifo-direct-full',
          'decorator-fifo-pipe-full',
          'decorator-fifo-swallow-empty',
          'custom-method-write-direct',
          'custom-method-write-pipe',
          'custom-method-socket-prototype',
          'custom-method-file-prototype',
          'custom-method-writev-direct',
          'host-merged-order',
          'host-cork64',
          'stock-fifo-empty',
          'stock-fifo-full',
          'stock-fifo-file-empty',
          'stock-fifo-file-full',
          'opening-pipe',
          'opening-file',
          'opening-missing',
          'memory-pipe',
          'opaque-timer',
          'unpipe-gc',
          'queue-direct-expired',
          'queue-alias-expired',
          'queue-pipe-expired',
          'queue-direct-open',
          'overlap-a-first',
          'overlap-b-first',
          'atomic-preflight',
          'atomic-rollback',
          'descriptor-writable-fixed',
          'descriptor-writable-control',
          'positioned',
          'swallow',
          'pending',
          'close',
          'kernel-late',
          'kernel-late-observed',
          'kernel-fast',
          'js-late',
          'js-late-observed',
          'js-fast',
          'js-fast-destroy',
          'shared-concurrent-12',
          'shared-sequential-stalled-12',
          'writestream-custom-fs',
          'decorated-corked-sibling',
        ]) {
          const { stdout } = await exec(
            'python3',
            [
              '-B',
              fixture('embedded-admission.py'),
              name,
              process.execPath,
              ...(name.startsWith('file-frame-') ? [] : ['--require', preload]),
              '--import',
              import.meta.resolve('tsx'),
              fixture('admission-fifo.mjs'),
              new URL('../src/bin.ts', import.meta.url).href,
            ],
            { cwd: mkdtempSync(join(root, 'host-')), timeout: 25_000 },
          )
          expect(JSON.parse(stdout)).toMatchObject({ case: name, hostExit: 0 })
        }
      }
      await exec(
        'python3',
        [
          fixture('normal-output.py'),
          new URL('../src/bin.ts', import.meta.url).href,
          new URL('../src/output/stdout.ts', import.meta.url).href,
          root,
          process.execPath,
          '--require',
          preload,
          '--import',
          import.meta.resolve('tsx'),
        ],
        { env: { ...process.env, ONLY_OUTPUT_CASES: 'reject-ready,reject-pending' } },
      )
      for (const mode of ['embedded', 'executable']) {
        const destinations = ['file', 'separate', 'merged']
        if (mode === 'embedded' && addon === 'absent')
          destinations.push('custom-writable', 'custom-stalled', 'borrowed-file', 'borrowed-fifo')
        for (const destination of destinations) {
          const fileDiagnostic =
            destination === 'file' || destination === 'borrowed-file' || destination.startsWith('custom')
          const darwinPipe = process.platform === 'darwin' && !fileDiagnostic
          // On Darwin, where an anonymous pipe can hold as little as 512 bytes, keep the main full-pipe case
          // at 4096 bytes or more and also fill an anonymous pipe until a one-byte write gets EAGAIN to
          // verify refusal with no extra output.
          for (const transport of darwinPipe ? ['named', 'anonymous'] : ['anonymous']) {
            const { stdout } = await exec(
              'python3',
              [
                '-B',
                fixture('admission-fifo.py'),
                mode,
                destination,
                transport,
                process.execPath,
                '--require',
                preload,
                '--import',
                import.meta.resolve('tsx'),
                fixture('admission-fifo.mjs'),
                new URL('../src/bin.ts', import.meta.url).href,
              ],
              { cwd: mkdtempSync(join(root, 'case-')), timeout: 40_000 },
            )
            const result = JSON.parse(stdout)
            expect(result.code).toBe(1)
            expect(result.elapsed).toBeLessThan(2)
            if (fileDiagnostic)
              expect(result.diagnostic).toBe(
                'agh: Redirected Linux FIFO output requires the current @agnes/system-node native addon. Rebuild @agnes/system-node or update the runtime.\n',
              )
            else
              expect(result.filled).toBeGreaterThanOrEqual(darwinPipe && transport === 'anonymous' ? 1 : 4096)
          }
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  140_000,
)

it.skipIf(process.platform === 'win32')(
  'rolls back a refused output hook group before returning',
  async () => {
    const code = `
    import assert from 'node:assert/strict'
    const { acquireOutputPipes } = await import(${JSON.stringify(output)})
    const sink = process.stdout
    Object.defineProperty(sink, '_writev', { value: sink._writev, configurable: false })
    const descriptors = () => ['write', 'cork', '_write', '_writev'].map(k => Object.getOwnPropertyDescriptor(sink, k))
    const original = descriptors()
    assert.throws(() => acquireOutputPipes([sink]), TypeError)
    assert.deepEqual(descriptors(), original)
    await new Promise((done, reject) => sink.write('HOST', err => err ? reject(err) : done()))
  `
    const { stdout, stderr } = await exec(process.execPath, [
      '--import',
      import.meta.resolve('tsx'),
      '--input-type=module',
      '--eval',
      code,
    ])
    expect([stdout, stderr]).toEqual(['HOST', ''])
  },
)

it.skipIf(process.platform === 'win32')(
  'retains the FIFO tail while the last helper fd is closing',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agh-fifo-tail-'))
    try {
      const code = `
      require('node:child_process').spawn(process.execPath, ['-e', "setTimeout(() => require('node:fs').writeSync(1, 'tail'), 200)"], {
        stdio: ['ignore', 1, 'ignore'],
      }).unref()
      require('node:fs').writeSync(1, 'head')
    `
      const { stdout } = await exec(
        'python3',
        [fixture('slow-fifo.py'), '256', '.005', 'nonblock', process.execPath, '-e', code],
        { cwd: dir, timeout: 10_000 },
      )
      expect(JSON.parse(stdout)).toMatchObject({ code: 0, stderr: '' })
      expect(readFileSync(join(dir, 'received'), 'utf8')).toBe('headtail')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
