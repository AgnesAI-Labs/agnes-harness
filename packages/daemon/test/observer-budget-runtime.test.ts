import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestHost } from '@agnes/host/testkit'
import { writeObserverPolicy } from '@agnes/observability/testkit'
import { expect, it } from 'vitest'
import { createSupervisorObserver } from '../src/supervisor/observer.js'

it('holds the home page budget across actual Host generations, cancels the old page and refuses recursive writer work', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-budget-')))
  // The outside witness is a sibling of the managed home, never inside it.
  const home = join(root, 'home')
  const signal = new AbortController().signal
  const first = await createTestHost({
    dataDir: join(home, 'data'),
    workspaceRoot: root,
    disableSessionTitle: true,
  })
  const second = await createTestHost({
    dataDir: join(home, 'data'),
    workspaceRoot: root,
    disableSessionTitle: true,
  })
  let runtime: ReturnType<typeof createSupervisorObserver> | undefined
  let enter!: () => void,
    live = 0,
    peak = 0,
    recursive = '',
    authorityEntered = false
  const ready = new Promise<void>((resolve) => {
    enter = resolve
  })
  const linkFor = (host: typeof first.host) => ({
    command: async (
      method: string,
      params: {
        id?: string
        operation: Parameters<NonNullable<typeof host.observerBackend>>[1]
        input: unknown
      },
    ) =>
      method === 'observer.cancel'
        ? {}
        : host.observerBackend!(params.id, params.operation, params.input, signal),
  })
  const oldLink = linkFor(first.host),
    newLink = linkFor(second.host)
  let owner = { generation: 1, link: oldLink }
  const pool = { acquireSharedWorker: async () => owner.link, businessWorker: () => owner }
  try {
    const session = await first.host.createSession({ key: 's', cwd: root, skipBackgroundWriters: true })
    const state = {
      lock: { owner: { generation: 'home' } },
      ownerHome: home,
      sessionOwnership: { resolve: () => ({ active: true }) },
      o: {
        config: { dataDir: join(home, 'data') },
        observerContinuityRoot: join(root, 'outside-witness'),
        profile: { name: 'test' },
        profileDir: home,
        observerContext: async (_batch: unknown, abort: AbortSignal) => {
          live++
          peak = Math.max(peak, live)
          try {
            await runtime!.withSourceBudget('s', abort, async () => {})
          } catch (error) {
            recursive = (error as Error).message
          }
          enter()
          try {
            await new Promise<void>((_resolve, reject) => {
              abort.addEventListener('abort', () => reject(abort.reason), { once: true })
              abort.throwIfAborted()
            })
          } finally {
            live--
          }
        },
      },
    }
    runtime = createSupervisorObserver(state as never, pool as never, async () => {
      throw Error('no writer needed')
    })
    await runtime.usage.status({ sessionId: 's' })
    // Off by default: the tick runs only once the owner has enabled a channel (local usage here).
    writeObserverPolicy({
      home,
      profile: 'test',
      persistence: join(home, 'data', 'sessions.db'),
      privateRoot: join(root, 'outside-witness'),
      enabled: { usage: true },
    })
    runtime.start()
    await ready
    expect(recursive).toBe('observerRecursiveSource')
    const authority = runtime.withSourceBudget('s', signal, async () => {
      authorityEntered = true
      live++
      peak = Math.max(peak, live)
      try {
        return await second.host.observerBackend!('s', 'integrityAt', { seq: session.lastSeq }, signal)
      } finally {
        live--
      }
    })
    await Promise.resolve()
    expect(authorityEntered).toBe(false)
    owner = { generation: 2, link: newLink }
    runtime.ownerChanged()
    expect(await authority).toMatch(/^[a-f0-9]{64}$/)
    expect(peak).toBe(1)
    await expect(
      runtime.request('s', { operation: 'continuity.inspect', input: {} }, signal, {
        generation: 1,
        link: oldLink,
      }),
    ).rejects.toThrow('observerOwnerChanged')
    await expect(
      runtime.request('s', { operation: 'continuity.inspect', input: {} }, signal, owner),
    ).rejects.toThrow('observerSourceReentryDenied')
  } finally {
    await runtime?.dispose()
    await first.host.close()
    await second.host.close()
    await rm(root, { recursive: true, force: true })
  }
})
