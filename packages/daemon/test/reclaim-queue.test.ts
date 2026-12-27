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

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function fixture() {
  vi.useFakeTimers()
  const dataDir = mkdtempSync(join(tmpdir(), 'agh-reclaim-queue-'))
  const lifetime = new AssemblyLifetime()
  const listExpired = vi.fn<ReclaimStore['listExpired']>(() => [])
  const claimForReclaim = vi.fn<ReclaimStore['claimForReclaim']>((key) =>
    key === 'held' || key === 'next'
      ? { opState: { seq: 3, data: { step: 1 } }, seq: 3 }
      : { opState: undefined, seq: 1 },
  )
  const hold = deferred<ResumeReport>()
  const bindingGate = deferred<void>()
  const openGate = deferred<void>()
  const binding = { canonicalRoot: dataDir }
  const restoreBinding = vi.fn(async (_key: string) => binding)
  const resume = vi.fn((key: string) => (key === 'held' ? hold.promise : Promise.resolve(resumed)))
  const makeEntry = (key: string) => ({
    ac: new AbortController(),
    session: { resume: () => resume(key) },
  })
  const entries = new Map<string, ReturnType<typeof makeEntry>>()
  const registerOpen = (key: string) => {
    const entry = makeEntry(key)
    entries.set(key, entry)
    return entry
  }
  const openIfAbsent = vi.fn(
    ({ key }: { key: string }, _runId: string): Promise<ReturnType<typeof makeEntry>> | null =>
      Promise.resolve(entries.get(key) ?? registerOpen(key)),
  )
  const close = vi.fn()
  const insert = vi.fn<(job: { sessionKey: string; result: { reason: string } }) => void>()
  const owners = new Map<string, string | undefined>()
  const resolve = vi.fn((key: string) => {
    const principalId = owners.has(key) ? owners.get(key) : 'original'
    return principalId === undefined ? undefined : { active: true, principalId }
  })
  const emit = vi.fn()
  // Assemble the real session service and lease pass with in-memory ports and no worker process.
  const state = {
    o: { profile: { name: 'local-dev' }, config: { dataDir, limits: {} }, profileDir: dataDir },
    ownerHome: dataDir,
    clock: Date.now,
    lock: { owner: { processStartId: 'synthetic' } },
    jobsRepo: { insert },
    automationEvents: {},
    host: { profile: { hash: 'reclaim-queue-test' } },
    resourceControl: {},
    resourceControlDirectory: dataDir,
    workerRequests: { initialize: vi.fn() },
    pool: {
      acquireSharedWorker: async () => ({ onExit: vi.fn() }),
      onBootRetry: () => () => undefined,
    },
    sessionOwnership: { resolve },
    workspaceCatalog: {
      managedChats: {},
      onBound: () => () => undefined,
      restoreBinding,
    },
    registry: { liveFacts: (key: string) => entries.get(key), get: (key: string) => entries.get(key), close },
    supervisorRegistry: { openIfAbsent, close },
    notices: { emit },
    reclaimStore: { listExpired, claimForReclaim } satisfies ReclaimStore,
  } as unknown as Parameters<typeof openSessionServices>[0]

  const drain = () => lifetime.drain(1_000, new AbortController().signal)
  onTestFinished(async () => {
    try {
      await lifetime.stop()
      bindingGate.resolve()
      openGate.resolve()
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
    restoreBinding,
    openIfAbsent,
    close,
    entries,
    registerOpen,
    owners,
    resolve,
    resume,
    emit,
    insert,
    holdBinding: () =>
      restoreBinding.mockImplementationOnce(async () => {
        await bindingGate.promise
        return binding
      }),
    holdOpen: (afterOpen?: (key: string) => void) =>
      openIfAbsent.mockImplementationOnce(async ({ key }) => {
        await openGate.promise
        const entry = registerOpen(key)
        afterOpen?.(key)
        return entry
      }),
    releaseBinding: () => bindingGate.resolve(),
    releaseOpen: () => openGate.resolve(),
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
  expect(f.claimForReclaim.mock.calls.slice(-2).map(([key]) => key)).toEqual(['trailing', 'manual'])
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
  expect(f.claimForReclaim.mock.calls.map(([key]) => key)).not.toContain('after-held')
  expect(f.emit).not.toHaveBeenCalled()
  expect(f.insert).not.toHaveBeenCalled()
})

it('drains a startup pass stopped during binding without opening a session or installing its timer', async () => {
  const f = fixture()
  f.listExpired.mockReturnValueOnce([expired('held'), expired('next')])
  f.holdBinding()
  const startup = f.start()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.restoreBinding).toHaveBeenCalledWith('held')

  await f.stop()
  const drained = vi.fn()
  const drain = f.drain().then(drained)
  await vi.advanceTimersByTimeAsync(PERIOD_MS)
  expect(drained).not.toHaveBeenCalled()
  f.releaseBinding()
  f.release()
  const { reclaimNow } = await startup
  await drain
  await expect(reclaimNow()).resolves.toEqual([])
  expect(f.openIfAbsent).not.toHaveBeenCalled()
  expect(f.claimForReclaim.mock.calls.map(([key]) => key)).toEqual(['held'])
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['withdrawn', 'replaced', 'renewed', 'idle', 'changed', 'lookup error', 'recheck error'] as const)(
  'skips an opening after %s during binding and continues with the next session',
  async (change) => {
    const f = fixture()
    const { reclaimNow } = await f.start()
    const row = { ...expired('held'), until: 123 }
    const now = Date.now()
    f.listExpired.mockReturnValueOnce([row, expired('next')])
    f.holdBinding()
    const pass = reclaimNow()
    await vi.advanceTimersByTimeAsync(0)
    expect(f.restoreBinding).toHaveBeenCalledWith('held')
    if (change === 'withdrawn' || change === 'replaced')
      f.owners.set('held', change === 'withdrawn' ? undefined : 'replacement')
    else if (change === 'lookup error')
      f.resolve.mockImplementationOnce(() => {
        throw new Error('synthetic owner lookup failure')
      })
    else if (change === 'recheck error')
      f.claimForReclaim.mockImplementationOnce(() => {
        throw new Error('synthetic claim lookup failure')
      })
    else {
      f.claimForReclaim.mockReturnValueOnce(
        change === 'renewed'
          ? null
          : change === 'idle'
            ? { opState: undefined, seq: 4 }
            : { opState: { seq: 4, data: { step: 2 } }, seq: 4 },
      )
    }
    await vi.advanceTimersByTimeAsync(500)
    f.releaseBinding()
    f.release()
    const records = await pass

    expect(f.openIfAbsent.mock.calls.map(([{ key }]) => key)).toEqual(['next'])
    expect(f.resume.mock.calls).toEqual([['next']])
    expect(records.filter((record) => record.resumed).map((record) => record.sessionKey)).toEqual(['next'])
    expect(f.emit.mock.calls.map(([, info]) => info.sessionId)).toEqual(['next'])
    expect(f.insert.mock.calls.map(([job]) => job.sessionKey)).toEqual(['next'])
    const oldClaimReads = f.claimForReclaim.mock.calls.filter(([key]) => key === 'held')
    const expectedClaim = [row.sessionKey, row.runId, row.until, now]
    if (change === 'renewed' || change === 'idle' || change === 'changed' || change === 'recheck error')
      expect(oldClaimReads).toEqual([expectedClaim, expectedClaim])
    else expect(oldClaimReads).toEqual([expectedClaim])
  },
)

it.each(['stop', 'replace principal', 'replace entry'] as const)(
  'skips resume when %s happens while a periodic open is in flight',
  async (change) => {
    const f = fixture()
    await f.start()
    f.listExpired.mockReturnValueOnce([expired('held'), expired('next')])
    f.holdOpen(
      change === 'replace entry'
        ? (key) => {
            // Model the old open completing after this key has been given a different entry.
            f.registerOpen(key)
          }
        : undefined,
    )
    await vi.advanceTimersByTimeAsync(PERIOD_MS)
    expect(f.openIfAbsent).toHaveBeenCalledWith(expect.objectContaining({ key: 'held' }), 'run-held')

    if (change === 'stop') {
      await f.stop()
      const drained = vi.fn()
      void f.drain().then(drained)
      await vi.advanceTimersByTimeAsync(0)
      expect(drained).not.toHaveBeenCalled()
    }
    if (change === 'replace principal') f.owners.set('held', 'replacement')
    f.release()
    f.releaseOpen()
    await vi.advanceTimersByTimeAsync(0)
    if (change === 'stop') await f.drain()

    expect(f.resume.mock.calls).toEqual(change === 'stop' ? [] : [['next']])
    expect(f.emit.mock.calls.map(([, info]) => info.sessionId)).toEqual(change === 'stop' ? [] : ['next'])
    expect(f.insert.mock.calls.map(([job]) => job.sessionKey)).toEqual(change === 'stop' ? [] : ['next'])
    expect(f.entries.has('held')).toBe(true)
    expect(f.close).not.toHaveBeenCalled()
  },
)

it('leaves a preexisting or competing entry alone and resumes the next eligible session', async () => {
  const f = fixture()
  const { reclaimNow } = await f.start()
  const existing = f.registerOpen('held')
  f.listExpired.mockReturnValueOnce([expired('held'), expired('competing'), expired('next')])
  // The scoped opener detects an already pending open for the second session.
  f.claimForReclaim.mockReturnValue({ opState: { seq: 3, data: { step: 1 } }, seq: 3 })
  f.openIfAbsent.mockImplementationOnce(() => null)
  f.release()
  await expect(reclaimNow()).resolves.toEqual([
    { sessionKey: 'next', lastSeq: 3, resumed: true, lastStep: 1 },
  ])
  expect(f.entries.get('held')).toBe(existing)
  expect(f.close).not.toHaveBeenCalled()
  expect(f.resume.mock.calls).toEqual([['next']])
})

it('skips the old owner notification and record when ownership changes during resume', async () => {
  const f = fixture()
  const { reclaimNow } = await f.start()
  f.listExpired.mockReturnValueOnce([expired('held'), expired('next')])
  const pass = reclaimNow()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.resume.mock.calls).toEqual([['held']])
  f.owners.set('held', 'replacement')
  f.release()
  await expect(pass).resolves.toEqual([{ sessionKey: 'next', lastSeq: 3, resumed: true, lastStep: 1 }])
  expect(f.emit.mock.calls.map(([, info]) => info.sessionId)).toEqual(['next'])
  expect(f.insert.mock.calls.map(([job]) => job.sessionKey)).toEqual(['next'])
})

it('checks the original owner again for delayed accounting and isolates a failed scheduler write', async () => {
  const f = fixture()
  const { reclaimNow } = await f.start()
  f.listExpired.mockReturnValueOnce([expired('first'), expired('held'), expired('next'), expired('last')])
  f.claimForReclaim.mockReturnValue({ opState: { seq: 3, data: { step: 1 } }, seq: 3 })
  f.insert.mockImplementationOnce(() => {
    throw new Error('synthetic scheduler write failure')
  })
  const pass = reclaimNow()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.emit.mock.calls.map(([, info]) => info.sessionId)).toEqual(['first'])
  f.owners.set('first', 'replacement')
  f.release()
  const records = await pass
  expect(records.map((record) => record.sessionKey)).toEqual(['first', 'held', 'next', 'last'])
  expect(f.insert.mock.calls.map(([job]) => job.sessionKey)).toEqual(['held', 'next', 'last'])
})
