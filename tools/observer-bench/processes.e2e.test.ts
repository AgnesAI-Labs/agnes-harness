import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { prepareProbe } from './probe-build.js'
import { OwnedProcess, safeSignal } from './processes.js'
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
    const child = await OwnedProcess.start(
      [process.execPath, '--import', preload.path, '-e', 'setTimeout(() => {}, 220)'],
      {
        cwd: root,
        env: { AGH_BENCH_PROBE_DIR: root, AGH_BENCH_PROBE_TOKEN: 'synthetic' },
        identity: defaultProcessIdentity,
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
