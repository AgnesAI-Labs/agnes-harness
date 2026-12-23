import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ReclaimStore, ResumeReport } from '@agnes/daemon-foundation/lease/reclaim'
import { expect, it, onTestFinished, vi } from 'vitest'
import { AssemblyLifetime } from '../src/supervisor/assembly-lifetime.js'
import { openSessionServices } from '../src/supervisor/assembly-session-services.js'

const PERIOD_MS = 30_000
const resumed: ResumeReport = { state: 'resumed', actions: [] }

function expired(sessionKey: string): ReturnType<ReclaimStore['listExpired']>[number] {
  return { sessionKey, runId: `run-${sessionKey}`, until: 0, generation: 1 }
}

function fixture() {
  vi.useFakeTimers()
  const dataDir = mkdtempSync(join(tmpdir(), 'agh-reclaim-queue-'))
  const lifetime = new AssemblyLifetime()
  const listExpired = vi.fn<ReclaimStore['listExpired']>(() => [])
  const claimForReclaim = vi.fn<ReclaimStore['claimForReclaim']>((key) =>
    key === 'held' ? { opState: { seq: 3, data: { step: 1 } }, seq: 3 } : { opState: undefined, seq: 1 },
  )
  const hold = Promise.withResolvers<ResumeReport>()
  const resume = vi.fn(() => hold.promise)
  const emit = vi.fn()
  // Assemble the real session service and lease pass with in-memory ports and no worker process.
  const state = {
    o: { profile: { name: 'local-dev' }, config: { dataDir }, profileDir: dataDir },
    ownerHome: dataDir,
    clock: Date.now,
    automationEvents: {},
    host: { profile: { hash: 'reclaim-queue-test' } },
    resourceControl: {},
    resourceControlDirectory: dataDir,
    workerRequests: { initialize: vi.fn() },
    pool: {
      acquireSharedWorker: async () => ({ onExit: vi.fn() }),
      onBootRetry: () => () => undefined,
    },
    sessionOwnership: { resolve: () => ({ active: true }) },
    workspaceCatalog: {
      managedChats: {},
      onBound: () => () => undefined,
      restoreBinding: async () => ({ canonicalRoot: dataDir }),
    },
    supervisorRegistry: { openIfAbsent: async () => ({ session: { resume } }) },
    notices: { emit },
    reclaimStore: { listExpired, claimForReclaim } satisfies ReclaimStore,
  } as unknown as Parameters<typeof openSessionServices>[0]

  const drain = () => lifetime.drain(1_000, new AbortController().signal)
  onTestFinished(async () => {
    try {
      await lifetime.stop()
      hold.resolve(resumed)
      await drain()
      await lifetime.dispose()
    } finally {
      vi.useRealTimers()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
  return {
    start: () => openSessionServices(state, lifetime),
    stop: () => lifetime.stop(),
    drain,
    listExpired,
    claimForReclaim,
    resume,
    emit,
    release: () => hold.resolve(resumed),
  }
}

it('keeps one trailing periodic recovery while a pass is held and runs a manual request in order', async () => {
  const f = fixture()
  const { reclaimNow } = await f.start()
  expect(f.listExpired).toHaveBeenCalledTimes(1)

  f.listExpired
    .mockReturnValueOnce([expired('held')])
    .mockReturnValueOnce([expired('trailing')])
    .mockReturnValueOnce([expired('manual')])
  await vi.advanceTimersByTimeAsync(PERIOD_MS - 1)
  expect(f.listExpired).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(f.resume).toHaveBeenCalledTimes(1)

  await vi.advanceTimersByTimeAsync(PERIOD_MS)
  const manual = reclaimNow()
  await vi.advanceTimersByTimeAsync(2 * PERIOD_MS)
  expect(f.listExpired).toHaveBeenCalledTimes(2)
  f.release()
  await expect(manual).resolves.toEqual([{ sessionKey: 'manual', lastSeq: 1, resumed: false }])
  await vi.advanceTimersByTimeAsync(0)
  expect(f.listExpired).toHaveBeenCalledTimes(4)
  expect(f.claimForReclaim.mock.calls.map(([key]) => key)).toEqual(['held', 'trailing', 'manual'])
})

it('keeps startup waiting for the first recovery before installing the interval', async () => {
  const f = fixture()
  f.listExpired.mockReturnValueOnce([expired('held')])
  const started = vi.fn()
  const startup = f.start()
  void startup.then(started, started)
  await vi.advanceTimersByTimeAsync(2 * PERIOD_MS)
  expect(f.resume).toHaveBeenCalledTimes(1)
  expect(f.listExpired).toHaveBeenCalledTimes(1)
  expect(started).not.toHaveBeenCalled()
  f.release()
  await startup
  expect(started).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(PERIOD_MS)
  expect(f.listExpired).toHaveBeenCalledTimes(2)
})

it('continues past periodic and manual failures and gives each manual request its own result', async () => {
  const f = fixture()
  const { reclaimNow } = await f.start()
  const periodicFailure = new Error('periodic listing failed')
  const manualFailure = new Error('manual listing failed')
  f.listExpired
    .mockImplementationOnce(() => {
      throw periodicFailure
    })
    .mockReturnValueOnce([expired('next-periodic')])
    .mockImplementationOnce(() => {
      throw manualFailure
    })
    .mockReturnValueOnce([expired('first-manual')])
    .mockReturnValueOnce([expired('second-manual')])

  await vi.advanceTimersByTimeAsync(2 * PERIOD_MS)
  expect(f.claimForReclaim.mock.calls.map(([key]) => key)).toEqual(['next-periodic'])
  const failed = reclaimNow()
  const first = reclaimNow()
  const second = reclaimNow()
  await Promise.all([
    expect(failed).rejects.toBe(manualFailure),
    expect(first).resolves.toEqual([{ sessionKey: 'first-manual', lastSeq: 1, resumed: false }]),
    expect(second).resolves.toEqual([{ sessionKey: 'second-manual', lastSeq: 1, resumed: false }]),
  ])
  expect(f.claimForReclaim.mock.calls.map(([key]) => key)).toEqual([
    'next-periodic',
    'first-manual',
    'second-manual',
  ])
})

it('stops queued periodic and manual recovery and drains a pass already in flight', async () => {
  const f = fixture()
  const { reclaimNow } = await f.start()
  f.listExpired.mockReturnValueOnce([expired('held'), expired('after-held')])
  await vi.advanceTimersByTimeAsync(2 * PERIOD_MS)
  expect(f.resume).toHaveBeenCalledTimes(1)
  const manual = reclaimNow()

  await f.stop()
  const drained = vi.fn()
  const drain = f.drain().then(drained)
  const lateManual = reclaimNow()
  await vi.advanceTimersByTimeAsync(2 * PERIOD_MS)
  expect(drained).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
  f.release()
  await Promise.all([drain, expect(manual).resolves.toEqual([]), expect(lateManual).resolves.toEqual([])])
  expect(f.listExpired).toHaveBeenCalledTimes(2)
  expect(f.claimForReclaim.mock.calls.map(([key]) => key)).toEqual(['held'])
  expect(f.emit).not.toHaveBeenCalled()
})
