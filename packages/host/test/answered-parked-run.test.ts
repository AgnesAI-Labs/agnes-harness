import { fileURLToPath } from 'node:url'
import { runAnsweredParkedCall } from '@agnes/host/internal/answered-parked-run'
import { currentCorrelation, observabilityPlugin } from '@agnes/observability'
import { memoryCollector } from '@agnes/observability/testkit'
import { RuntimeGenerationSnapshotStore } from '@agnes/package-manager'
import { normalizePluginExport } from '@agnes/plugin-runtime/host'
import { expect, it, vi } from 'vitest'
import type { HostSession } from '../src/runtime/lifecycle/host.js'
import { createTestHost } from '../testkit/index.js'
import {
  continuation,
  dispatch,
  enqueue,
  fixture,
  latch,
  rows,
  run,
} from './fixtures/deferred-answered-parked.js'

it.each(['expiry', 'loop pin'] as const)(
  'admits only the published instance after a failed %s and same-key reopen',
  async (phase) => {
    const f = await fixture()
    const originalHost = await f.start(true)
    const original = await f.open(originalHost)
    const claim = await f.park(original)
    await originalHost.close()

    const host = await f.start()
    const entered = latch()
    const finish = latch()
    const startupError = new Error('synthetic session startup failure')
    const failOpen = async () => {
      entered.release()
      await finish.wait
      throw startupError
    }
    const pin =
      phase === 'loop pin'
        ? vi.spyOn(RuntimeGenerationSnapshotStore.prototype, 'recordLoop').mockImplementationOnce(failOpen)
        : undefined
    let candidate: HostSession | undefined
    const stop = host.kernel.onSessionOpened((session) => {
      candidate = session
      if (phase === 'expiry') vi.spyOn(session, 'expireApprovals').mockImplementationOnce(failOpen)
    })
    const opening = host.createSession({ cwd: f.root, key: original.key })
    const ready = vi.fn(dispatch.ready)
    try {
      await Promise.race([entered.wait, opening])
      if (!candidate) throw new Error('missing acquired session')
      await expect(runAnsweredParkedCall(candidate, claim, { ...dispatch, ready })).rejects.toMatchObject({
        code: 'E_CLOSED',
      })
    } finally {
      stop()
      finish.release()
      try {
        await expect(opening).rejects.toThrow(startupError)
      } finally {
        pin?.mockRestore()
      }
    }
    if (!candidate) throw new Error('missing failed session')
    const replacement = await f.open(host, original.key)
    for (const stale of [original, candidate, new Proxy(replacement, {})]) {
      await expect(runAnsweredParkedCall(stale, claim, { ...dispatch, ready })).rejects.toMatchObject({
        code: 'E_CLOSED',
      })
    }
    expect(ready).not.toHaveBeenCalled()
    expect(await continuation(replacement)).toBeUndefined()
    expect(await runAnsweredParkedCall(replacement, claim, dispatch)).toMatchObject({ reason: 'completed' })
  },
)

it.each(['session', 'host'] as const)(
  'revokes admission at %s close while ready is pending',
  async (owner) => {
    const f = await fixture()
    const host = await f.start(true)
    const session = await f.open(host)
    const claim = await f.park(session)
    const entered = latch()
    const pending = latch()
    const admitted = vi.fn()
    let readySignal: AbortSignal | undefined
    const running = runAnsweredParkedCall(session, claim, {
      async ready(signal) {
        readySignal = signal
        entered.release()
        await pending.wait
      },
      admitted,
    })
    const settled = running.catch((error: unknown) => error)
    try {
      await Promise.race([entered.wait, running])
      const closed = owner === 'host' ? host.close() : session.close()
      expect(readySignal?.aborted).toBe(true)
      await expect(runAnsweredParkedCall(session, claim, dispatch)).rejects.toMatchObject({
        code: 'E_CLOSED',
      })
      expect(await settled).toMatchObject({ code: 'E_CLOSED' })
      await closed
      expect(admitted).not.toHaveBeenCalled()
      expect(host.activationBarrier.snapshot().active.turn).toBe(0)
      const reopened = await f.open(await f.start(), session.key)
      expect(await continuation(reopened)).toBeUndefined()
      expect(await rows(reopened, 'tool/result')).toHaveLength(0)
    } finally {
      pending.release()
      await running.catch(() => undefined)
    }
  },
)

it('refuses fresh admission during activation and requires both callbacks before writing', async () => {
  const f = await fixture()
  const host = await f.start(true)
  const session = await f.open(host)
  const claim = await f.park(session, 'rejected')
  const head = session.lastSeq
  const ready = vi.fn(dispatch.ready)
  const admitted = vi.fn(dispatch.admitted)
  const entered = latch()
  const release = latch()
  const activation = host.activationBarrier.quiesce('revision-change', async () => {
    entered.release()
    await release.wait
  })
  try {
    await Promise.race([entered.wait, activation])
    await expect(runAnsweredParkedCall(session, claim, { ready, admitted })).rejects.toMatchObject({
      code: 'OVERLOADED',
      reason: 'activation-in-progress',
    })
  } finally {
    release.release()
    await activation
  }
  for (const options of [{ ready }, { admitted }]) {
    await expect(
      Reflect.apply(runAnsweredParkedCall, undefined, [session, claim, options]),
    ).rejects.toMatchObject({ code: 'E_RELATION' })
  }
  expect(ready).not.toHaveBeenCalled()
  expect(admitted).not.toHaveBeenCalled()
  expect(session.lastSeq).toBe(head)
  expect(host.activationBarrier.snapshot().active.turn).toBe(0)
  await enqueue(session, 'next-turn', 'leave the next ordinary prompt queued')
  const inbox = session.latest('inbox')
  expect(await runAnsweredParkedCall(session, claim, { ready, admitted })).toMatchObject({
    reason: 'completed',
  })
  expect(await rows(session, 'tool/result')).toEqual([
    expect.objectContaining({ data: expect.objectContaining({ code: 'APPROVAL_REJECTED' }) }),
  ])
  expect((await rows(session, 'effect/intent')).map((row) => row.data)).not.toContainEqual(
    expect.objectContaining({ kind: 'tool' }),
  )
  expect(session.latest('inbox')).toEqual(inbox)
})

it.each(['receipt-lost', 'cancelled', 'ready-failed', 'restore-failed'] as const)(
  'keeps activation outside observation through the %s exit',
  async (exit) => {
    const f = await fixture()
    const collector = await memoryCollector()
    const { host } = await createTestHost({
      dataDir: f.root,
      disableSessionTitle: true,
      packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
      presets: { standard: { name: 'standard', extends: 'base', tools: { core: ['shell'] } } },
      approval: async () => ({ verdict: 'unavailable', reason: 'no-handler' }),
      packages: {
        '@agnes/base': {
          plugins: [
            {
              declaration: {
                id: 'observability:otel',
                export: 'observabilityPlugin',
                apiRange: '^5.0.0',
                default: true,
                inject: ['providers'],
                provide: [],
                runtime: 'in-process',
                config: { enabled: true, endpoint: collector.endpoint },
              },
              entry: normalizePluginExport(observabilityPlugin),
            },
          ],
        },
      },
      script: [
        [
          {
            type: 'toolcall_end',
            via: 'native',
            call: { toolUseId: '', name: 'shell', args: { command: 'echo synthetic' }, ordinal: 0 },
          },
          { type: 'done', reason: 'toolUse' },
        ],
        [
          { type: 'text_delta', delta: 'done' },
          { type: 'done', reason: 'stop' },
        ],
      ],
    })
    const readyEntered = latch()
    const readyRelease = latch()
    const restoring = latch()
    const restoreRelease = latch()
    const caller = new AbortController()
    const failure = new Error('synthetic dispatch failure')
    const seen = new Map<string, { correlation: ReturnType<typeof currentCorrelation>; turns: number }>()
    const see = (where: string) =>
      seen.set(where, {
        correlation: currentCorrelation(),
        turns: host.activationBarrier.snapshot().active.turn,
      })
    try {
      const session = await f.open(host)
      const claim = await f.park(session)
      const head = session.lastSeq
      const rehydrate = session.rehydrateTurn.bind(session)
      vi.spyOn(session, 'rehydrateTurn').mockImplementationOnce(async (op) => {
        see('restore')
        restoring.release()
        await restoreRelease.wait
        if (exit === 'restore-failed') throw failure
        await rehydrate(op)
      })
      session.onAppended((events) => {
        for (const event of events) {
          if (['turn/start', 'tool/result', 'turn/end'].includes(event.type)) see(event.type)
        }
      })
      const admitted = vi.fn(async (_seq: number) => {
        see('admitted')
        if (exit === 'receipt-lost') throw new Error('synthetic receipt loss')
      })
      const running = runAnsweredParkedCall(
        session,
        { ...claim, signal: caller.signal },
        {
          async ready() {
            see('ready')
            readyEntered.release()
            await readyRelease.wait
            if (exit === 'ready-failed') throw failure
          },
          admitted,
        },
      )
      const settled = running.catch((error: unknown) => error)
      await Promise.race([readyEntered.wait, running])
      const activation = host.activationBarrier.quiesce('revision-change', async () => {
        see('activation')
      })
      try {
        expect(host.activationBarrier.snapshot()).toMatchObject({ state: 'quiescing', active: { turn: 1 } })
        readyRelease.release()
        if (exit !== 'ready-failed') {
          await Promise.race([restoring.wait, running])
          expect(host.activationBarrier.snapshot()).toMatchObject({ state: 'quiescing', active: { turn: 1 } })
          if (exit === 'cancelled') caller.abort()
          restoreRelease.release()
        }
        const outcome = await settled
        if (exit === 'ready-failed' || exit === 'restore-failed') expect(outcome).toBe(failure)
        else expect(outcome).toMatchObject({ reason: exit === 'cancelled' ? 'aborted' : 'completed' })
      } finally {
        restoreRelease.release()
        await activation
      }
      const correlation = seen.get('ready')?.correlation
      expect(correlation).toEqual({ traceId: expect.any(String), spanId: expect.any(String) })
      expect(seen.get('activation')).toEqual({ correlation: undefined, turns: 0 })
      for (const [phase, observation] of seen) {
        if (phase !== 'activation')
          expect(observation).toEqual({
            correlation: { traceId: correlation?.traceId, spanId: expect.any(String) },
            turns: 1,
          })
      }
      expect(currentCorrelation()).toBeUndefined()
      expect(host.activationBarrier.snapshot()).toMatchObject({ state: 'accepting', active: { turn: 0 } })
      if (exit === 'ready-failed') {
        expect(admitted).not.toHaveBeenCalled()
        expect(session.lastSeq).toBe(head)
        return
      }
      expect(seen.has('restore')).toBe(true)
      const start = await continuation(session)
      expect(start?.sourceEventSeqs).toHaveLength(3)
      expect(admitted.mock.calls).toEqual([[start?.seq]])
      if (exit === 'restore-failed') expect(await run(session)).toMatchObject({ reason: 'completed' })
      else expect(seen.has('turn/end')).toBe(true)
      if (exit === 'receipt-lost') expect(seen.has('tool/result')).toBe(true)
      expect(await rows(session, 'turn/start')).toHaveLength(2)
    } finally {
      readyRelease.release()
      restoreRelease.release()
      try {
        await host.close()
      } finally {
        await collector.close()
      }
    }
  },
)
