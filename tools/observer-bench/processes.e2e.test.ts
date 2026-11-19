import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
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
        OwnedProcess.start([process.execPath, '--import', pathToFileURL(preload.path).href, '-e', script], {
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
        await import(${JSON.stringify(pathToFileURL(preload.path).href)});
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
          [
            process.execPath,
            '--import',
            pathToFileURL(preload.path).href,
            '-e',
            'setInterval(() => {}, 1000)',
          ],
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

import { writeFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { HostCommands } from './host-command.js'
import { createWindowController } from './window.js'

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
it.each([
  'normal',
  'revival',
  'controller-loss',
  'missing-ack',
  'late-inside',
  'late-outside',
  'wrong-identity',
  'live-abort',
  'live-refusal',
])('bounds private window control for actual owned child: %s', async (scenario) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'observer-window-'))),
    nonce = 'a'.repeat(32)
  const { defaultProcessIdentity } = await importPublic(
    process.cwd(),
    '@agnes/host-infrastructure/adapters/process-identity-default',
    'packages/host/package.json',
  )
  const controller = createWindowController({
    directory: root,
    nonce,
    readIdentity:
      scenario === 'wrong-identity'
        ? async () => ({ state: 'alive', startId: 'foreign' })
        : defaultProcessIdentity,
  })
  const children: OwnedProcess[] = []
  let provisional: unknown,
    liveAfterFinish = false
  let T0 = performance.now(),
    T1 = T0 + 1
  try {
    const preload = await prepareProbe(root)
    const launch = async (suffix: string, busy = false) => {
      const script = busy
        ? `const end=performance.now()+300;while(performance.now()<end){};process.stdout.write('original\\n');process.exitCode=7`
        : `const fs=require('node:fs');const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(`done${suffix}`)})){clearInterval(timer);process.stdout.write('original\\n');process.exitCode=7}},20);${scenario === 'revival' ? `process.once('beforeExit',()=>setTimeout(()=>fs.writeFileSync('revived','yes'),70));` : ''}`
      const child = await OwnedProcess.start(
        [process.execPath, '--import', pathToFileURL(preload.path).href, '-e', script],
        {
          cwd: root,
          env: { ...controller.environment(), AGH_BENCH_WRITE_ROOT: root },
          identity: defaultProcessIdentity,
          captureBytes: 4096,
        },
      )
      children.push(child)
      const pending = join(root, `${child.pid}-${nonce}.jsonl.pending`),
        deadline = performance.now() + 2000
      while (
        (!existsSync(pending) || !readFileSync(pending, 'utf8').includes('\n')) &&
        performance.now() < deadline
      )
        await pause(5)
      expect(readFileSync(pending, 'utf8')).toContain('\n')
      return child
    }
    const first = await launch('', scenario === 'missing-ack')
    const admitted = await controller.admit(first, 'fixture')
    if (scenario === 'wrong-identity') expect(admitted).toBeUndefined()
    else expect(admitted).toBeTypeOf('string')
    if (scenario.startsWith('live-')) {
      controller.request(scenario === 'live-abort' ? 'abort' : 'end')
      await pause(120)
      provisional = await controller.finish({ T0, T1 })
      liveAfterFinish = first.closed() === undefined
      writeFileSync(join(root, 'done'), '')
    } else if (scenario === 'wrong-identity' || scenario === 'missing-ack') {
      controller.request('begin')
      writeFileSync(join(root, 'done'), '')
    } else {
      const begin = controller.request('begin')
      if (!begin) throw new Error('missing begin request')
      expect(await controller.waitForAcks(begin.seq, { outsideMeasuredTurns: true })).toBe(true)
      T0 = performance.now()
      if (scenario === 'late-inside')
        expect(await controller.admit(await launch('late'), 'fixture')).toBeTypeOf('string')
      await pause(120)
      T1 = performance.now()
      if (scenario === 'controller-loss') {
        rmSync(`${controller.path}.pending`)
        await pause(120)
      } else {
        const end = controller.request('end')
        if (!end) throw new Error('missing end request')
        expect(await controller.waitForAcks(end.seq, { outsideMeasuredTurns: true })).toBe(true)
        const exported = controller.request('export', { foregroundClosed: true })
        if (!exported) throw new Error('missing exported request')
        expect(await controller.waitForAcks(exported.seq, { outsideMeasuredTurns: true })).toBe(true)
        if (scenario === 'late-outside') {
          writeFileSync(join(root, 'done'), '')
          await first.exited
          expect(await controller.admit(await launch('late'), 'fixture')).toBeTypeOf('string')
        }
      }
      writeFileSync(join(root, 'done'), '')
      writeFileSync(join(root, 'donelate'), '')
    }
    for (const child of children) {
      expect(await child.exited).toEqual({ code: 7, signal: null })
      expect(child.capturedOutput()?.bytes.toString()).toBe('original\n')
      expect(child.owner()).toBeUndefined()
    }
    if (scenario.startsWith('live-')) {
      expect(liveAfterFinish).toBe(true)
      expect(provisional).toMatchObject({ status: 'unverified', pending: true })
      expect(existsSync(controller.path)).toBe(false)
    }
    if (scenario === 'revival') expect(readFileSync(join(root, 'revived'), 'utf8')).toBe('yes')
    const result = (await controller.finish({ T0, T1 })) as {
      status: string
      exactForegroundP99: unknown
      controllerSealed: boolean
      sources: Array<{ sealed: boolean; cpu?: { upperCpuUs: number | null }; bracketP99?: unknown }>
    }
    expect(result.status).toBe(
      ['normal', 'revival', 'late-outside'].includes(scenario) ? 'complete-direct-control' : 'unverified',
    )
    expect(result.exactForegroundP99).toMatchObject({ status: 'unverified', value: null })
    if (scenario === 'controller-loss') expect(result.controllerSealed).toBe(false)
    if (scenario === 'normal' || scenario === 'revival') {
      expect(result.sources[0]).toMatchObject({ sealed: true, bracketP99: { status: 'bounded' } })
      // Windows process CPU times advance in ~15.6 ms ticks, so a child idle through the 120 ms window
      // can read exactly zero; elsewhere it always records some CPU. Either way it must be a number.
      expect(result.sources[0]?.cpu?.upperCpuUs).toBeGreaterThanOrEqual(process.platform === 'win32' ? 0 : 1)
      const rows = readFileSync(join(root, `${first.pid}-${nonce}.jsonl`), 'utf8')
        .trim()
        .split('\n')
        .map((s) => JSON.parse(s))
      expect(rows.at(-2).writes.logicalBytes).toBe(scenario === 'normal' ? 0 : 3)
    }
  } finally {
    for (const child of children) await child.drain()
    await controller.finish({ T0, T1 })
    rmSync(root, { recursive: true, force: true })
  }
})

it.each(['stdout', 'stderr'])(
  'bounds metadata helper output for %s and retains unknown original ownership until actual drain',
  async (stream) => {
    const root = mkdtempSync(join(tmpdir(), 'observer-helper-'))
    const { defaultProcessIdentity } = await importPublic(
      process.cwd(),
      '@agnes/host-infrastructure/adapters/process-identity-default',
      'packages/host/package.json',
    )
    try {
      const commands = new HostCommands(defaultProcessIdentity, root)
      const echo = await commands.run(
        process.execPath,
        ['-e', 'process.stdin.pipe(process.stdout)'],
        Buffer.from('filtered input'),
      )
      expect(echo.status).toBe('captured')
      expect(echo.bytes?.toString()).toBe('filtered input')
      const overflow = await commands.run(process.execPath, [
        '-e',
        `process.${stream}.write('x'.repeat(65537))`,
      ])
      expect(overflow).toMatchObject({ status: 'unverified', bytes: null })
      let release: ((value: { state: 'alive'; startId: string }) => void) | undefined
      const delayed = new HostCommands(
        () =>
          new Promise((r) => {
            release = r
          }),
        root,
        100,
      )
      expect(await delayed.run(process.execPath, ['-e', 'setTimeout(()=>{},200)'])).toMatchObject({
        status: 'unverified',
        reason: 'undrained-helper',
      })
      expect(
        await delayed.run(process.execPath, ['-e', "require('node:fs').writeFileSync('must-not-launch','')"]),
      ).toMatchObject({ reason: 'undrained-helper' })
      await pause(250)
      expect(await delayed.drain()).toBe(false)
      release?.({ state: 'alive', startId: 'late-and-ended' })
      await pause(0)
      expect(await delayed.drain()).toBe(true)
      expect(existsSync(join(root, 'must-not-launch'))).toBe(false)
      const child = OwnedProcess.launch([process.execPath, '-e', ''], {
        cwd: root,
        env: {},
        identity: async () => {
          await pause(100)
          return { state: 'alive', startId: 'ended' }
        },
      })
      await child.exited
      await child.ready
      expect(child.owner()).toBeUndefined()
      expect(await child.stop()).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)
