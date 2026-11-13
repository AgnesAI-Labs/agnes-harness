import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { prepareProbe } from './probe-build.js'
import { OwnedProcess, safeSignal, withOwnedProcess } from './processes.js'
import { importPublic } from './revision.js'

it('refuses a reused or unknown PID and drains the child it owns with final CPU evidence', async () => {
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
  const root = mkdtempSync(join(tmpdir(), 'observer-process-'))
  const { defaultProcessIdentity } = await importPublic(
    process.cwd(),
    '@agnes/host-infrastructure/adapters/process-identity-default',
    'packages/host/package.json',
  )
  try {
    const preload = await prepareProbe(root)
    const child = await withOwnedProcess(
      () =>
        OwnedProcess.start([process.execPath, '--import', preload.path, '-e', 'setTimeout(() => {}, 220)'], {
          cwd: root,
          env: { AGH_BENCH_PROBE_DIR: root, AGH_BENCH_PROBE_TOKEN: 'synthetic' },
          identity: defaultProcessIdentity,
        }),
      async (owned) => {
        await owned.exited
        return owned
      },
    )
    expect(await child.exited).toMatchObject({ code: 0, signal: null })
    expect(await child.stop()).toBe(false)
    const records = readFileSync(join(root, `${child.pid}-synthetic.jsonl`), 'utf8')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s))
    expect(records.length).toBeGreaterThanOrEqual(2)
    expect(records.at(-1)).toMatchObject({ kind: 'final', pid: child.pid, lostRecords: 0 })
    expect(records.at(-1).cpuUs).toBeGreaterThan(0)
    expect(records.at(-1).heapBytes).toBeGreaterThan(0)
    expect(records.at(-1).eventLoop.resolutionMs).toBe(1)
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
