import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { probeCoverage } from './methodology.js'
import { prepareProbe } from './probe-build.js'
import { OwnedProcess, safeSignal, withOwnedProcess } from './processes.js'
import { importPublic } from './revision.js'

it.each([
  { script: 'process.exitCode = 7; setTimeout(() => {}, 220)', code: 7 },
  { script: 'process.exit(7)', code: 7 },
  { script: 'setTimeout(() => process.exit(7), 220)', code: 7 },
  {
    script: `process.once('beforeExit', () => setTimeout(() => { const end = performance.now() + 20; while (performance.now() < end) {} require('node:fs').writeFileSync('resumed-cpu.json', JSON.stringify(process.cpuUsage())); process.exit(7) }, 150))`,
    code: 7,
  },
])('preserves exit $script and owns final probe evidence', async ({ script, code }) => {
  let signalled = false
  expect(
    await safeSignal(
      { pid: 45, startId: 'old' },
      async () => ({ state: 'alive', startId: 'new' }),
      () => {
        signalled = true
      },
    ),
  ).toBe(false)
  expect(
    await safeSignal(
      { pid: 45, startId: 'old' },
      async () => ({ state: 'unknown', reason: 'unsupported' }),
      () => {
        signalled = true
      },
    ),
  ).toBe(false)
  expect(signalled).toBe(false)
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'observer-process-')))
  const { defaultProcessIdentity } = await importPublic(
    process.cwd(),
    '@agnes/host-infrastructure/adapters/process-identity-default',
    'packages/host/package.json',
  )
  try {
    const preload = await prepareProbe(root)
    const child = await withOwnedProcess(
      () =>
        OwnedProcess.start([process.execPath, '--import', preload.path, '-e', script], {
          cwd: root,
          env: { AGH_BENCH_PROBE_DIR: root, AGH_BENCH_PROBE_TOKEN: 'synthetic', AGH_BENCH_WRITE_ROOT: root },
          identity: defaultProcessIdentity,
        }),
      async (owned) => {
        await owned.exited
        return owned
      },
    )
    expect(await child.exited).toMatchObject({ code, signal: null })
    expect(await child.stop()).toBe(false)
    const records = readFileSync(join(root, `${child.pid}-synthetic.jsonl`), 'utf8')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s))
    expect(records.length).toBeGreaterThanOrEqual(2)
    expect(records.map((r) => r.kind).filter((k) => k !== 'sample')).toEqual(['start', 'final', 'footer'])
    expect(records.map((r) => r.tick)).toEqual(records.map((_, n) => n))
    const final = records.at(-2)
    expect(final).toMatchObject({ kind: 'final', pid: child.pid, lostRecords: 0 })
    expect(final.cpuUs).toBeGreaterThan(0)
    if (existsSync(join(root, 'resumed-cpu.json'))) {
      const resumed = JSON.parse(readFileSync(join(root, 'resumed-cpu.json'), 'utf8'))
      expect(final.cpuUs).toBeGreaterThanOrEqual(resumed.user + resumed.system)
      expect(final.writes.logicalBytes).toBeGreaterThan(0)
    } else expect(final.writes.logicalBytes).toBe(0)
    expect(final.heapBytes).toBeGreaterThan(0)
    expect(final.eventLoop.resolutionMs).toBe(1)
    expect(probeCoverage(records, child.pid, true)).toMatchObject({ status: 'measured', lostRecords: 0 })
    const stoppable = await OwnedProcess.start([process.execPath, '-e', 'setTimeout(() => {}, 30000)'], {
      cwd: root,
      env: {},
      identity: defaultProcessIdentity,
    })
    try {
      await stoppable.drain()
      expect(await stoppable.exited).toMatchObject({ signal: 'SIGTERM' })
    } finally {
      await stoppable.stop()
      await stoppable.exited
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it.each(['daemon-started', 'plugin-install-started'])(
  'drains owned processes when %s evidence cannot be written',
  async (failureStage) => {
    const { mkdirSync, writeFileSync } = await import('node:fs')
    const root = mkdtempSync(join(tmpdir(), 'observer-recording-failure-'))
    const blocked = join(root, 'lifecycle.json')
    const cleanupBlocked = join(root, 'cleanup.json')
    mkdirSync(blocked)
    mkdirSync(cleanupBlocked)
    const { defaultProcessIdentity } = await importPublic(
      process.cwd(),
      '@agnes/host-infrastructure/adapters/process-identity-default',
      'packages/host/package.json',
    )
    const children: OwnedProcess[] = []
    let recordingError: unknown
    const start = async () => {
      const child = await OwnedProcess.start([process.execPath, '-e', 'setTimeout(() => {}, 30000)'], {
        cwd: root,
        env: {},
        identity: defaultProcessIdentity,
      })
      children.push(child)
      return child
    }
    const failRecording = () => {
      try {
        writeFileSync(blocked, 'synthetic lifecycle evidence')
      } catch (error) {
        recordingError = error
        throw error
      }
    }
    try {
      const run = withOwnedProcess(
        start,
        async () => {
          if (failureStage === 'daemon-started') failRecording()
          else
            await withOwnedProcess(start, async () => {
              failRecording()
            })
        },
        async () => {
          writeFileSync(cleanupBlocked, 'synthetic cleanup evidence')
        },
      )
      await expect(run).rejects.toMatchObject({ code: 'EISDIR', path: blocked })
      await expect(run).rejects.toBe(recordingError)
      for (const child of children) {
        expect(await defaultProcessIdentity(child.pid)).toMatchObject({ state: 'dead' })
        expect(await child.exited).toMatchObject({ signal: 'SIGTERM' })
      }
    } finally {
      for (const child of children) await child.drain()
      rmSync(root, { recursive: true, force: true })
    }
  },
)

it.each(['none', 'write', 'zero', 'close', 'rename', 'admission'])(
  'preserves real child output and exit with %s probe I/O failure',
  async (failure) => {
    const root = mkdtempSync(join(tmpdir(), 'observer-io-failure-'))
    try {
      const preload = await prepareProbe(root)
      const child = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
        import fs from 'node:fs';
        let owned;
        const open = fs.openSync, write = fs.writeSync, close = fs.closeSync, rename = fs.renameSync;
        fs.openSync = (...args) => {
          if (String(args[0]).endsWith('.pending')) {
            if (${JSON.stringify(failure)} === 'admission') throw new Error('controlled admission');
            return owned = open(...args);
          }
          return open(...args);
        };
        fs.writeSync = (...args) => {
          if (args[0] === owned) {
            if (${JSON.stringify(failure)} === 'write') throw new Error('controlled write');
            if (${JSON.stringify(failure)} === 'zero') return 0;
          }
          return write(...args);
        };
        fs.closeSync = (fd) => {
          if (fd === owned && ${JSON.stringify(failure)} === 'close') throw new Error('controlled close');
          return close(fd);
        };
        fs.renameSync = (from, to) => {
          if (String(from).endsWith('.pending') && ${JSON.stringify(failure)} === 'rename') throw new Error('controlled publication');
          return rename(from, to);
        };
        await import(${JSON.stringify(preload.path)});
        process.stdout.write('unchanged output\\n');
        process.exit(13);
      `,
        ],
        {
          cwd: root,
          env: { AGH_BENCH_PROBE_DIR: root, AGH_BENCH_PROBE_TOKEN: 'failure' },
          encoding: 'utf8',
          timeout: 5000,
          maxBuffer: 16384,
        },
      )
      expect(child.error).toBeUndefined()
      expect(child.status).toBe(13)
      expect(child.stdout).toBe('unchanged output\n')
      expect(child.stderr).toBe('')
      const published = readdirSync(root).filter((f) => f.endsWith('.jsonl'))
      expect(published).toHaveLength(failure === 'none' ? 1 : 0)
      if (failure !== 'none') expect(probeCoverage([], child.pid)).toMatchObject({ status: 'unverified' })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

it('keeps an abruptly killed owned child unverified even with provisional start evidence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'observer-abrupt-'))
  const { defaultProcessIdentity } = await importPublic(
    process.cwd(),
    '@agnes/host-infrastructure/adapters/process-identity-default',
    'packages/host/package.json',
  )
  try {
    const preload = await prepareProbe(root)
    await withOwnedProcess(
      () =>
        OwnedProcess.start(
          [process.execPath, '--import', preload.path, '-e', 'setInterval(() => {}, 1000)'],
          {
            cwd: root,
            env: { AGH_BENCH_PROBE_DIR: root, AGH_BENCH_PROBE_TOKEN: 'abrupt' },
            identity: defaultProcessIdentity,
          },
        ),
      async (child) => {
        const pending = join(root, `${child.pid}-abrupt.jsonl.pending`)
        const deadline = Date.now() + 3000
        while (
          (!existsSync(pending) || !readFileSync(pending, 'utf8').includes('\n')) &&
          Date.now() < deadline
        )
          await new Promise((r) => setTimeout(r, 10))
        expect(existsSync(pending)).toBe(true)
        expect(await child.stop('SIGKILL')).toBe(true)
        expect(await child.exited).toMatchObject({ signal: 'SIGKILL' })
        expect(existsSync(join(root, `${child.pid}-abrupt.jsonl`))).toBe(false)
        const rows = [JSON.parse(readFileSync(pending, 'utf8').split('\n')[0] as string)]
        expect(probeCoverage(rows, child.pid)).toMatchObject({ status: 'unverified' })
      },
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
