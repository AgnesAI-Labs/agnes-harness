import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { startChannelBridge } from '@agnes/channels/bridge'
import { createFakeClient, FAKE_MANIFEST, FakeChannel } from '@agnes/channels/testkit'
import type { CallContext, Handler, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { MemoryJournal } from '@agnes/daemon-foundation/local/ports'
import { SessionPreferencesStore } from '@agnes/daemon-foundation/storage/session-preferences'
import { CommandQueue } from '@agnes/daemon-rpc/local/command-queue'
import { registerSessionPreferences } from '@agnes/daemon-rpc/local/methods/session-preferences'
import { CHANNEL_CONFIG_SCHEMA, managedServiceCapabilities } from '@agnes/extension-api'
import { createExtensionActivationBarrier } from '@agnes/host'
import { createTestHost } from '@agnes/host/testkit'
import { hashDirectory, type RuntimePluginSnapshot } from '@agnes/package-manager'
import { buildRuntimeTarget, createPluginRow } from '@agnes/plugin-runtime/host'
import {
  attachmentLink,
  type EventEnvelope,
  rpcError,
  sessionArtifactRoots,
  workerGeneration,
} from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import { sqliteTables } from '../../daemon-foundation/test/sqlite-tables.js'
import { DEFAULT_LIMITS } from '../src/supervisor/config.js'
import { encodeFrame } from '../src/supervisor/framing.js'
import {
  detachArchivedSessionChannels,
  PendingChannelDetaches,
  registerSessionMethods,
} from '../src/supervisor/session-methods.js'
import { artifactHistoryReader, registerWorkerSessionReads } from '../src/supervisor/session-reads.js'
import { WorkerPool } from '../src/supervisor/worker-pool.js'
import { waitForWorkerExit } from '../src/supervisor/worker-process-exit.js'

const stored = { sessionId: 's-1', readOnly: true, lastSeq: 3, source: 'stored' }
const hosted = { sessionId: 's-1', readOnly: true, lastSeq: 3, source: 'worker' }

function mount(options: { viewRead?: Parameters<typeof registerWorkerSessionReads>[3]; owner?: () => void }) {
  const handlers = new Map<string, Handler>()
  const endpoint = { register: (method: string, handler: Handler) => handlers.set(method, handler) }
  const command = vi.fn(async () => hosted)
  const pool = { acquireSharedWorker: vi.fn(async () => ({ command })) }
  const requireOwner = vi.fn(options.owner ?? (() => undefined))
  registerWorkerSessionReads(
    endpoint as unknown as LocalEndpoint,
    pool as never,
    requireOwner,
    options.viewRead,
  )
  const context = { signal: new AbortController().signal } as CallContext
  const view = (params: unknown) => (handlers.get('_agnes/v1/session.view') as Handler)(params, context)
  return { view, pool, command, requireOwner, context }
}

describe('session.view', () => {
  it('answers from the stored ledger without starting a worker', async () => {
    const viewRead = vi.fn(async () => stored)
    const { view, pool, requireOwner, context } = mount({ viewRead })
    pool.acquireSharedWorker.mockRejectedValue(new Error('no worker may start for a preview'))
    await expect(view({ sessionId: 's-1', maxNodes: 20 })).resolves.toBe(stored)
    expect(requireOwner).toHaveBeenCalledWith('session.view', 's-1', context)
    expect(viewRead).toHaveBeenCalledWith('s-1', { maxNodes: 20, signal: context.signal })
    expect(pool.acquireSharedWorker).not.toHaveBeenCalled()
  })

  it('falls back to the worker when the stored read fails', async () => {
    const viewRead = vi.fn(async () => {
      throw new Error('stored read failed')
    })
    const { view, command } = mount({ viewRead })
    await expect(view({ sessionId: 's-1' })).resolves.toBe(hosted)
    expect(command).toHaveBeenCalledWith('session.view', { sessionId: 's-1' })
  })

  it('reports a session the ledger does not have as not found', async () => {
    const viewRead = vi.fn(async () => {
      throw Object.assign(new Error('no such session'), { code: 'E_SESSION_NOT_FOUND' })
    })
    const { view, pool } = mount({ viewRead })
    await expect(view({ sessionId: 's-1' })).rejects.toMatchObject({
      data: { code: 'SESSION_NOT_FOUND', sessionId: 's-1' },
    })
    expect(pool.acquireSharedWorker).not.toHaveBeenCalled()
  })

  it('refuses a session the caller does not own before reading anything', async () => {
    const viewRead = vi.fn(async () => stored)
    const { view, pool } = mount({
      viewRead,
      owner: () => {
        throw rpcError('CAPABILITY_DENIED', { sessionId: 'foreign' })
      },
    })
    await expect(view({ sessionId: 'foreign' })).rejects.toMatchObject({
      data: { code: 'CAPABILITY_DENIED' },
    })
    expect(viewRead).not.toHaveBeenCalled()
    expect(pool.acquireSharedWorker).not.toHaveBeenCalled()
  })

  it('reads through the worker when no stored reader is configured', async () => {
    const { view, command } = mount({})
    await expect(view({ sessionId: 's-1', maxNodes: 5 })).resolves.toBe(hosted)
    expect(command).toHaveBeenCalledWith('session.view', { sessionId: 's-1', maxNodes: 5 })
  })
})

describe('recorded artifact history', () => {
  const common = {
    ts: '2026-01-01T00:00:00Z',
    v: 1,
    trust: 'trusted' as const,
    actor: { id: 'local', org: '', role: '', deptPath: [], attrs: {} },
  }
  const artifactRow = (seq: number, lane = 'main', shaByte = seq) =>
    ({
      ...common,
      seq,
      lane,
      id: `01ARZ3NDEKTSV4RRFFQ69G${String(seq).padStart(4, '0')}`,
      type: 'x/core/artifact.registered',
      origin: 'system',
      ignorable: true,
      data: {
        artifact: {
          sha256: shaByte.toString(16).padStart(64, '0'),
          size: 16,
          mime: 'image/png',
        },
      },
    }) as unknown as EventEnvelope
  const plainToolResult = (seq: number, lane = 'main', textBytes = 1024) =>
    ({
      ...common,
      seq,
      lane,
      id: `01BRZ3NDEKTSV4RRFFQ69G${String(seq % 10000).padStart(4, '0')}`,
      type: 'tool/result',
      origin: 'tool:read',
      data: {
        toolUseId: `u-${seq}`,
        isError: false,
        content: [{ type: 'text', text: 'x'.repeat(textBytes) }],
        enforcement: { level: 'full', scope: [] },
        authz: { decisionId: 'n/a' },
      },
    }) as unknown as EventEnvelope

  it('keeps the initial ledger head and requested lane while ignoring >4096 and >4MiB non-artifact rows and compacting upgraded roots', async () => {
    const first = artifactRow(1, 'main', 1)
    const noisyMain = Array.from({ length: 4200 }, (_, i) => plainToolResult(i + 2, 'main', 1200))
    const largeSameLane = {
      ...common,
      seq: 4202,
      lane: 'main',
      id: '01BRZ3NDEKTSV4RRFFQ69G4202',
      type: 'tool/result',
      origin: 'tool:read',
      data: {
        toolUseId: 'u-large',
        isError: false,
        content: Array.from({ length: 6 }, () => ({ type: 'text', text: 'x'.repeat(750_000) })),
        enforcement: { level: 'full', scope: [] },
        authz: { decisionId: 'n/a' },
      },
    } as unknown as EventEnvelope
    const hugeOtherLane = plainToolResult(4203, 'other', 900_000)
    const latest = artifactRow(4204, 'main', 2)
    const postHead = artifactRow(4205, 'main', 3)
    const all = [first, ...noisyMain, largeSameLane, hugeOtherLane, latest, postHead]
    const seenLanes: (string | undefined)[] = []
    const reader = artifactHistoryReader(() => async (query) => {
      if (!query.type) return [latest]
      seenLanes.push(query.lane)
      return all
        .filter((e) => e.seq >= (query.fromSeq ?? 1) && e.seq <= (query.toSeq ?? 0))
        .slice(0, query.limit)
    })
    const history = await reader.read('recorded', 'main', new AbortController().signal)
    expect(seenLanes.every((lane) => lane === 'main')).toBe(true)
    expect(history).toEqual([first, latest])

    // 2,049 distinct roots appearing first unsized and later sized across >4,096 rows must compact cleanly without retaining message text.
    const count = 2049
    const upgradedRows: EventEnvelope[] = []
    for (let i = 0; i < count; i++) {
      const seq = i + 1
      const sha256 = (i + 1).toString(16).padStart(64, '0')
      upgradedRows.push({
        ...common,
        seq,
        lane: 'main',
        id: `01CRZ3NDEKTSV4RRFFQ69G${String(seq).padStart(4, '0')}`,
        type: 'tool/result',
        origin: 'tool:present',
        data: {
          toolUseId: `p-${seq}`,
          isError: false,
          content: [
            { type: 'resource_link', name: 'doc', uri: `artifact://${sha256}`, mimeType: 'text/plain' },
          ],
          enforcement: { level: 'full', scope: [] },
          authz: { decisionId: 'n/a' },
        },
      } as unknown as EventEnvelope)
    }
    const heavyText = 'm'.repeat(16_384)
    for (let i = 0; i < count; i++) {
      const seq = count + i + 1
      const sha256 = (i + 1).toString(16).padStart(64, '0')
      upgradedRows.push({
        ...common,
        seq,
        lane: 'main',
        id: `01DRZ3NDEKTSV4RRFFQ69G${String(seq).padStart(4, '0')}`,
        type: 'user/message',
        origin: 'principal',
        data: {
          content: [
            { type: 'text', text: heavyText },
            attachmentLink({ sha256, size: 32, mime: 'text/plain' }, 'doc.txt'),
          ],
        },
      } as unknown as EventEnvelope)
    }
    const upgradedReader = artifactHistoryReader(() => async (query) => {
      if (!query.type) return [upgradedRows.at(-1) as EventEnvelope]
      return upgradedRows
        .filter((e) => e.seq >= (query.fromSeq ?? 1) && e.seq <= (query.toSeq ?? 0))
        .slice(0, query.limit)
    })
    const compacted = await upgradedReader.read('upgraded', 'main', new AbortController().signal)
    expect(compacted).toHaveLength(count)
    expect(Buffer.byteLength(JSON.stringify(compacted), 'utf8')).toBeLessThan(1_000_000)
    expect(
      compacted.flatMap((e) => sessionArtifactRoots(e as EventEnvelope) ?? []).every((r) => r.size === 32),
    ).toBe(true)
  })

  it.each([
    'root limit',
    'byte limit',
    'conflicting size',
    'invalid order',
    'scan failure',
    'cancelled',
  ] as const)('refuses a history read on %s', async (mode) => {
    const ac = new AbortController()
    const reader = artifactHistoryReader(() => async (query) => {
      if (!query.type) return [artifactRow(5000)]
      if (mode === 'scan failure') throw new Error('private adapter detail')
      if (mode === 'cancelled') ac.abort()
      if (mode === 'byte limit')
        return [
          {
            ...artifactRow(1),
            data: { artifact: 'x'.repeat(17 * 1024 * 1024) },
          } as unknown as EventEnvelope,
        ]
      if (mode === 'conflicting size')
        return [
          artifactRow(1, 'main', 7),
          {
            ...artifactRow(2, 'main', 7),
            data: { artifact: { sha256: (7).toString(16).padStart(64, '0'), size: 99, mime: 'image/png' } },
          } as unknown as EventEnvelope,
        ]
      if (mode === 'invalid order') return [artifactRow(2), artifactRow(1)]
      return Array.from({ length: 100 }, (_, i) => artifactRow((query.fromSeq ?? 1) + i))
    })
    await expect(reader.read('recorded', 'main', ac.signal)).rejects.toThrow()
  })
})

describe('session channels resilient unbind and offline archive detach', () => {
  it('finishes an admitted binding before archive detaches it and permits channel reads while archived', async () => {
    const handlers = new Map<string, Handler>()
    const endpoint = {
      register: (method: string, handler: Handler) => handlers.set(method, handler),
    } as unknown as LocalEndpoint
    const commandQueue = new CommandQueue()
    const preferences = new SessionPreferencesStore()
    const sessionId = 'sess-channel-archive'
    let markBindingStarted!: () => void
    const bindingStarted = new Promise<void>((resolve) => {
      markBindingStarted = resolve
    })
    let releaseBinding!: () => void
    const bindingCanFinish = new Promise<void>((resolve) => {
      releaseBinding = resolve
    })
    let bindingPresent = false
    const command = vi.fn(async (method: string) => {
      if (method === 'channels.session.list') return { channels: [] }
      if (method === 'channels.session.bind') {
        markBindingStarted()
        await bindingCanFinish
        bindingPresent = true
      }
      return { version: 1, bindings: [] }
    })
    registerSessionMethods(
      endpoint,
      { acquireSharedWorker: async () => ({ alive: true, command }) } as never,
      {
        registry: {} as never,
        sessionOwnership: { resolve: () => ({ principalId: 'local' }) } as never,
        workspaces: { restoreBinding: async () => ({ canonicalRoot: '/work' }) } as never,
        activationBarrier: createExtensionActivationBarrier(),
        journal: new MemoryJournal(() => 100),
        commandQueue,
        auth: { config: { transport: 'unix' } } as never,
      },
      undefined,
      undefined,
      { isArchived: (id) => preferences.get(id).archived },
    )
    registerSessionPreferences(
      endpoint,
      { list: async () => ({ items: [{ sessionId }] as never }) },
      preferences,
      {
        commandQueue,
        onArchived() {
          bindingPresent = false
        },
      },
    )
    const call = {
      signal: new AbortController().signal,
      conn: { authKind: 'local', credentialKind: 'local', principalId: 'local' },
    } as unknown as CallContext
    const request = (method: string, params: Record<string, unknown>) =>
      handlers.get(`_agnes/v1/session.${method}`)!({ sessionId, ...params }, call)
    const bindParams = {
      extension: 'plugin/chat',
      instanceId: 'bot-1',
      expectedVersion: 0,
      targetId: 'a'.repeat(32),
    }

    const bind = request('channels.bind', { ...bindParams, commandId: 'initial-bind' })
    await bindingStarted
    const archive = request('archive', { archived: true })
    await new Promise<void>((resolve) => setImmediate(resolve))
    releaseBinding()
    await bind
    await expect(archive).resolves.toMatchObject({ archived: true })
    expect(bindingPresent).toBe(false)

    for (const action of ['bind', 'update']) {
      await expect(
        request(`channels.${action}`, { ...bindParams, commandId: `${action}-while-archived` }),
      ).rejects.toMatchObject({
        data: { code: 'SESSION_ARCHIVED' },
      })
    }
    await expect(request('channels.list', {})).resolves.toEqual({ channels: [] })
    await expect(
      request('channels.unbind', { ...bindParams, commandId: 'manual-unbind' }),
    ).resolves.toMatchObject({ bindings: [] })
    await request('archive', { archived: false })
    await expect(
      request('channels.bind', { ...bindParams, commandId: 'bind-while-archived' }),
    ).resolves.toBeDefined()
    expect(bindingPresent).toBe(true)
  })

  it('allows session.channels.unbind and list when workspace directory was deleted while still rejecting bind/update', async () => {
    const handlers = new Map<string, Handler>()
    const endpoint = {
      register: (method: string, handler: Handler) => {
        handlers.set(method, handler)
      },
    } as unknown as LocalEndpoint
    const workerCommand = vi.fn(async (method: string) =>
      method === 'channels.session.list' ? { channels: [] } : { version: 3, bindings: [] },
    )
    const pool = {
      acquireSharedWorker: vi.fn(async () => ({ alive: true, command: workerCommand })),
    }
    registerSessionMethods(endpoint, pool as never, {
      registry: {} as never,
      sessionOwnership: { resolve: () => ({ principalId: 'local' }) } as never,
      workspaces: {
        restoreBinding: vi.fn(async () => {
          throw new Error('WORKSPACE_STALE')
        }),
        sessionPath: vi.fn(() => '/deleted/workspace'),
      } as never,
      activationBarrier: createExtensionActivationBarrier(),
      journal: new MemoryJournal(() => 100),
      commandQueue: new CommandQueue(),
      auth: { config: { transport: 'unix' } } as never,
    })
    const call = {
      signal: new AbortController().signal,
      conn: {
        authKind: 'local',
        credentialKind: 'local',
        principalId: 'local',
        clientId: 'cli-1',
      },
    } as unknown as CallContext

    // unbind succeeds with fallback workspace path from sessionPath()
    const unbindRes = await handlers.get('_agnes/v1/session.channels.unbind')!(
      {
        sessionId: 'sess-deleted-ws',
        extension: 'plugin/chat',
        instanceId: 'bot-1',
        expectedVersion: 2,
        commandId: 'unbind-deleted-ws-1',
      },
      call,
    )
    expect(unbindRes).toEqual({ version: 3, bindings: [] })
    expect(workerCommand).toHaveBeenCalledWith(
      'channels.session.unbind',
      expect.objectContaining({ workspace: '/deleted/workspace' }),
    )

    // list also falls back cleanly instead of throwing E_WORKSPACE_REQUIRED
    const listRes = await handlers.get('_agnes/v1/session.channels.list')!(
      { sessionId: 'sess-deleted-ws' },
      call,
    )
    expect(listRes).toEqual({ channels: [] })

    // bind still fails closed with E_WORKSPACE_REQUIRED when workspace is missing
    await expect(
      handlers.get('_agnes/v1/session.channels.bind')!(
        {
          sessionId: 'sess-deleted-ws',
          extension: 'plugin/chat',
          instanceId: 'bot-1',
          targetId: 'a'.repeat(32),
          expectedVersion: 0,
          commandId: 'bind-deleted-ws-1',
        },
        call,
      ),
    ).rejects.toMatchObject({ data: { code: 'E_WORKSPACE_REQUIRED' } })
  })

  it('scrubs persisted channel bindings and queues durable pending detaches when archiving while business worker is stopped', async () => {
    const tables = sqliteTables()
    try {
      const pending = new PendingChannelDetaches(tables.table('pending_channel_detaches'))
      const scrubbed: string[] = []
      const stoppedPool = { businessWorker: () => undefined }

      await detachArchivedSessionChannels(stoppedPool, 'sess-offline-1', '/work/gone', undefined, {
        detachPersistedChannels: (id) => {
          scrubbed.push(id)
        },
        pendingDetaches: pending,
      })
      expect(scrubbed).toEqual(['sess-offline-1'])
      expect(pending.list()).toEqual([{ sessionId: 'sess-offline-1', workspace: '/work/gone' }])

      // Reopening the durable store after supervisor restart preserves the pending detach until drained.
      const reopened = new PendingChannelDetaches(tables.table('pending_channel_detaches'))
      expect(reopened.list()).toEqual([{ sessionId: 'sess-offline-1', workspace: '/work/gone' }])

      const commands: Array<{ method: string; params: Record<string, unknown> }> = []
      const liveLink = {
        alive: true,
        command: vi.fn(async (method: string, params: Record<string, unknown>) => {
          commands.push({ method, params })
          return {}
        }),
      }
      await reopened.drain(liveLink as never)
      expect(commands).toEqual([
        {
          method: 'channels.detachSession',
          params: { sessionId: 'sess-offline-1', workspace: '/work/gone' },
        },
      ])
      expect(reopened.list()).toEqual([])
    } finally {
      await tables.close()
    }
  })

  it('skips unarchived sessions during drain, drains sessions enqueued mid-drain, and avoids SQLite scrubbing when worker is alive', async () => {
    const tables = sqliteTables()
    try {
      const pending = new PendingChannelDetaches(tables.table('pending_channel_detaches'))
      const archived = new Set<string>(['sess-unarchived', 'sess-1'])

      // 1. Archive while worker offline -> unarchive -> starting worker / calling session.channels.* must NOT detach unarchived session.
      await detachArchivedSessionChannels(
        { businessWorker: () => undefined },
        'sess-unarchived',
        '/work/u',
        undefined,
        {
          pendingDetaches: pending,
        },
      )
      expect(pending.list()).toEqual([{ sessionId: 'sess-unarchived', workspace: '/work/u' }])
      // Simulate unarchive happening (even if row remained on disk or was restored before removal): isArchived returns false
      archived.delete('sess-unarchived')

      const handlers = new Map<string, Handler>()
      const endpoint = {
        register: (method: string, handler: Handler) => {
          handlers.set(method, handler)
        },
      } as unknown as LocalEndpoint
      const workerCalls: Array<{ method: string; params: Record<string, unknown> }> = []
      const liveLink = {
        alive: true,
        command: vi.fn(async (method: string, params: Record<string, unknown>) => {
          workerCalls.push({ method, params })
          return method === 'channels.session.list' ? { channels: [] } : {}
        }),
      }
      registerSessionMethods(
        endpoint,
        { acquireSharedWorker: vi.fn(async () => liveLink) } as never,
        {
          registry: {} as never,
          sessionOwnership: { resolve: () => ({ principalId: 'local' }) } as never,
          workspaces: {
            restoreBinding: vi.fn(async () => ({ canonicalRoot: '/work/u' })),
            sessionPath: vi.fn(() => '/work/u'),
          } as never,
          activationBarrier: createExtensionActivationBarrier(),
          journal: new MemoryJournal(() => 100),
          commandQueue: new CommandQueue(),
          auth: { config: { transport: 'unix' } } as never,
        },
        undefined,
        pending,
        { isArchived: (id) => archived.has(id) },
      )
      const call = {
        signal: new AbortController().signal,
        conn: { authKind: 'local', credentialKind: 'local', principalId: 'local', clientId: 'cli-1' },
      } as unknown as CallContext
      await handlers.get('_agnes/v1/session.channels.list')!({ sessionId: 'sess-unarchived' }, call)
      expect(workerCalls.filter((c) => c.method === 'channels.detachSession')).toEqual([])
      expect(pending.list()).toEqual([])

      // 2. Archiving S2 while drain() is in flight for S1 causes drain() to process S2 before resolving (and failing S_fail does not infinite-loop).
      pending.add('sess-1', '/work/1')
      pending.add('sess-fail', '/work/fail')
      archived.add('sess-fail')
      let enqueuedS2 = false
      const drainedIds: string[] = []
      const drainLink = {
        alive: true,
        command: vi.fn(async (_method: string, params: Record<string, unknown>) => {
          const id = String(params.sessionId)
          drainedIds.push(id)
          if (id === 'sess-1' && !enqueuedS2) {
            enqueuedS2 = true
            archived.add('sess-2')
            pending.add('sess-2', '/work/2')
          }
          if (id === 'sess-fail') throw new Error('transient detach failure')
          return {}
        }),
      }
      await pending.drain(drainLink as never, undefined, { isArchived: (id) => archived.has(id) })
      expect(drainedIds).toEqual(['sess-1', 'sess-fail', 'sess-2'])
      expect(pending.list()).toEqual([{ sessionId: 'sess-fail', workspace: '/work/fail' }])
      pending.remove('sess-fail')

      // 3. When business worker is ALIVE and channels.detachSession fails/times out, do NOT scrub SQLite behind live worker's back — only enqueue pending detach.
      const scrubbed: string[] = []
      const liveFailingPool = {
        businessWorker: () => ({
          link: {
            alive: true,
            command: vi.fn(async () => {
              throw new Error('RPC timeout')
            }),
          },
        }),
      }
      await detachArchivedSessionChannels(
        liveFailingPool as never,
        'sess-live-timeout',
        '/work/live',
        undefined,
        {
          detachPersistedChannels: (id) => {
            scrubbed.push(id)
          },
          pendingDetaches: pending,
        },
      )
      expect(scrubbed).toEqual([])
      expect(pending.list()).toEqual([{ sessionId: 'sess-live-timeout', workspace: '/work/live' }])
    } finally {
      await tables.close()
    }
  })

  it('handles PendingChannelDetaches.drain() concurrent exit/handoff/re-archive races and detachArchivedSessionChannels unarchive/booting-worker races', async () => {
    const tables = sqliteTables()
    try {
      // 1. Enqueue S2 right as Drain #1 exits (microtask before trailing .finally() would run) -> concurrent drain(link) processes S2 (no drop!)
      const pending1 = new PendingChannelDetaches(tables.table('pending_channel_detaches_r1'))
      pending1.add('s1', '/work/1')
      let releaseS1!: () => void
      const s1Gate = new Promise<void>((resolve) => {
        releaseS1 = resolve
      })
      const drained1: string[] = []
      const link1 = {
        alive: true,
        command: vi.fn(async (_method: string, params: Record<string, unknown>) => {
          const id = String(params.sessionId)
          drained1.push(id)
          if (id === 's1') await s1Gate
          return {}
        }),
      }
      const d1 = pending1.drain(link1 as never)
      await Promise.resolve()
      // Attach a continuation right behind drain #1's await so it runs immediately after drain #1's
      // inner async loop exits (before any trailing .finally() microtask could clear this.draining).
      const concurrentDrain = s1Gate
        .then(() => undefined)
        .then(() => {
          pending1.add('s2', '/work/2')
          return pending1.drain(link1 as never)
        })
      releaseS1()
      await Promise.all([d1, concurrentDrain])
      expect(drained1).toEqual(['s1', 's2'])
      expect(pending1.list()).toEqual([])

      // 2. Worker 1 (linkA) dies mid-drain while Worker 2 (linkB) boots and calls drain(linkB) -> drain(linkB) waits and drains on linkB!
      const pending2 = new PendingChannelDetaches(tables.table('pending_channel_detaches_r2'))
      pending2.add('s-handoff', '/work/h')
      let rejectLinkA!: (error: Error) => void
      const linkA = {
        alive: true,
        command: vi.fn(
          () =>
            new Promise((_resolve, reject) => {
              rejectLinkA = reject
            }),
        ),
      }
      const drainedOnB: string[] = []
      const linkB = {
        alive: true,
        command: vi.fn(async (_method: string, params: Record<string, unknown>) => {
          drainedOnB.push(String(params.sessionId))
          return {}
        }),
      }
      const drainA = pending2.drain(linkA as never)
      await Promise.resolve()
      // Worker 2 boots while Worker 1's drain is still in flight
      const drainB = pending2.drain(linkB as never)
      linkA.alive = false
      rejectLinkA(new Error('worker 1 exited'))
      await Promise.all([drainA, drainB])
      expect(drainedOnB).toEqual(['s-handoff'])
      expect(pending2.list()).toEqual([])

      // 3. Mid-drain unarchive -> re-archive of S1 -> new seq is NOT deleted by in-flight command completion and IS drained!
      const pending3 = new PendingChannelDetaches(tables.table('pending_channel_detaches_r3'))
      const archived3 = new Set<string>(['s-rearch'])
      pending3.add('s-rearch', '/work/r1')
      let calls3 = 0
      let releaseFirst3!: () => void
      const link3 = {
        alive: true,
        command: vi.fn(async () => {
          calls3++
          if (calls3 === 1) {
            await new Promise<void>((resolve) => {
              releaseFirst3 = resolve
            })
          }
          return {}
        }),
      }
      const drain3 = pending3.drain(link3 as never, undefined, { isArchived: (id) => archived3.has(id) })
      await Promise.resolve()
      // While command #1 is in flight: unarchive then re-archive s-rearch!
      archived3.delete('s-rearch')
      pending3.remove('s-rearch')
      archived3.add('s-rearch')
      pending3.add('s-rearch', '/work/r2')
      releaseFirst3()
      await drain3
      expect(calls3).toBe(2)
      expect(pending3.list()).toEqual([])

      // 4. Unarchive mid-channels.detachSession failure skips offline scrub AND pendingDetaches.add
      const pending4 = new PendingChannelDetaches(tables.table('pending_channel_detaches_r4'))
      let isArchived4 = true
      const scrubbed4: string[] = []
      let rejectDetach4!: (error: Error) => void
      const pool4 = {
        businessWorker: () => ({
          link: {
            alive: true,
            command: vi.fn(
              () =>
                new Promise((_resolve, reject) => {
                  rejectDetach4 = reject
                }),
            ),
          },
        }),
        hasHostActivity: () => false,
      }
      const detachPromise4 = detachArchivedSessionChannels(
        pool4 as never,
        's-unarch-mid',
        '/work/u4',
        undefined,
        {
          detachPersistedChannels: (id) => {
            scrubbed4.push(id)
          },
          pendingDetaches: pending4,
          isArchived: () => isArchived4,
        },
      )
      await Promise.resolve()
      // Unarchived while channels.detachSession is in flight and subsequently fails
      isArchived4 = false
      rejectDetach4(new Error('worker crashed mid-detach'))
      await detachPromise4
      expect(scrubbed4).toEqual([])
      expect(pending4.list()).toEqual([])

      // 5. Booting @shared worker (hasHostActivity('@shared') === true while businessWorker() is undefined)
      //    skips supervisor SQLite scrub and enqueues into pendingDetaches!
      const pending5 = new PendingChannelDetaches(tables.table('pending_channel_detaches_r5'))
      const scrubbed5: string[] = []
      const bootingPool = {
        businessWorker: () => undefined,
        hasHostActivity: (key?: string) => key === '@shared',
      }
      await detachArchivedSessionChannels(bootingPool as never, 's-booting', '/work/b5', undefined, {
        detachPersistedChannels: (id) => {
          scrubbed5.push(id)
        },
        pendingDetaches: pending5,
        isArchived: () => true,
      })
      expect(scrubbed5).toEqual([])
      expect(pending5.list()).toEqual([{ sessionId: 's-booting', workspace: '/work/b5' }])
      pending5.remove('s-booting')

      // 6. Stale in-flight detachArchivedSessionChannels() does NOT delete a newer pendingDetaches
      //    entry added while channels.detachSession was in flight (seq fence), while still removing
      //    an unchanged entry (including seq=0 reloaded from SQLite).
      const pending6 = new PendingChannelDetaches(tables.table('pending_channel_detaches_r6'))
      let resolveDetach6a!: () => void
      const pool6a = {
        businessWorker: () => ({
          link: {
            alive: true,
            command: vi.fn(
              () =>
                new Promise<Record<string, never>>((resolve) => {
                  resolveDetach6a = () => resolve({})
                }),
            ),
          },
        }),
      }
      // 6a. No entry existed before in-flight detach; a newer re-archive enqueues while RPC is in flight.
      const stalePromise6a = detachArchivedSessionChannels(
        pool6a as never,
        's-stale-new',
        '/work/v1',
        undefined,
        { pendingDetaches: pending6, isArchived: () => true },
      )
      await Promise.resolve()
      pending6.add('s-stale-new', '/work/v2')
      resolveDetach6a()
      await stalePromise6a
      expect(pending6.list()).toEqual([{ sessionId: 's-stale-new', workspace: '/work/v2' }])

      // 6b. An entry already existed before in-flight detach, then a newer re-archive bumps its seq.
      pending6.add('s-stale-bump', '/work/old')
      let resolveDetach6b!: () => void
      const pool6b = {
        businessWorker: () => ({
          link: {
            alive: true,
            command: vi.fn(
              () =>
                new Promise<Record<string, never>>((resolve) => {
                  resolveDetach6b = () => resolve({})
                }),
            ),
          },
        }),
      }
      const stalePromise6b = detachArchivedSessionChannels(
        pool6b as never,
        's-stale-bump',
        '/work/old',
        undefined,
        { pendingDetaches: pending6, isArchived: () => true },
      )
      await Promise.resolve()
      pending6.add('s-stale-bump', '/work/new')
      resolveDetach6b()
      await stalePromise6b
      expect(pending6.list()).toEqual([
        { sessionId: 's-stale-bump', workspace: '/work/new' },
        { sessionId: 's-stale-new', workspace: '/work/v2' },
      ])

      // 6c. Unchanged entry reloaded from SQLite (seq=0) IS cleanly removed when detach succeeds.
      const reloaded6 = new PendingChannelDetaches(tables.table('pending_channel_detaches_r6'))
      await detachArchivedSessionChannels(
        {
          businessWorker: () => ({
            link: { alive: true, command: vi.fn(async () => ({})) },
          }),
        } as never,
        's-stale-bump',
        '/work/new',
        undefined,
        { pendingDetaches: reloaded6, isArchived: () => true },
      )
      expect(reloaded6.list()).toEqual([{ sessionId: 's-stale-new', workspace: '/work/v2' }])
      reloaded6.remove('s-stale-new')

      // 7. Real WorkerPool with retiring/exiting @shared child whose IPC link already closed:
      //    hasHostActivity('@shared') is false, hasLiveHostProcess('@shared') is true -> supervisor
      //    skips offline SQLite scrub until the child process actually exits!
      const pending7 = new PendingChannelDetaches(tables.table('pending_channel_detaches_r7'))
      const scrubbed7: string[] = []
      const fakeChild = Object.assign(new EventEmitter(), {
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdio: [null, null, null, null],
        kill: vi.fn(() => true),
      }) as unknown as ChildProcess &
        EventEmitter & { exitCode: number | null; signalCode: NodeJS.Signals | null }
      const [poolSide, workerSide] = duplexPair()
      const pool7 = new WorkerPool({
        workerEntry: '/unused/worker.js',
        config: {
          profileName: 'p',
          dataDir: '/unused',
          socketPath: '/unused/client.sock',
          workersSocketPath: '/unused/worker.sock',
          limits: DEFAULT_LIMITS,
        },
        profile: { name: 'p', hash: 'h-retiring' } as never,
        profileFile: '/unused/profile.json',
        clock: () => 0,
        onEvent: () => undefined,
        onRequest: async () => undefined,
        notices: { emit() {} },
        spawn: ((_cmd: string, _args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
          const token = opts.env?.AGNES_WORKER_TOKEN ?? ''
          queueMicrotask(() => {
            pool7.adopt(poolSide)
            workerSide.write(
              encodeFrame({
                kind: 'hello',
                token,
                workerKey: '@shared',
                workerKind: 'session',
                workerGeneration: 1,
                profileHash: 'h-retiring',
              }),
            )
          })
          return fakeChild
        }) as never,
      })
      try {
        await pool7.acquireSharedWorker()
        expect(pool7.businessWorker()?.link.alive).toBe(true)
        // Close the IPC link while the child process is still shutting down (exitCode === null)
        expect(pool7.retireSharedWorkerNow()).toBe(true)
        await vi.waitFor(() => expect(pool7.businessWorker()).toBeUndefined())
        expect(pool7.hasHostActivity('@shared')).toBe(false)
        expect(pool7.hasLiveHostProcess('@shared')).toBe(true)

        await detachArchivedSessionChannels(pool7, 's-retiring', '/work/ret', undefined, {
          detachPersistedChannels: (id) => {
            scrubbed7.push(id)
          },
          pendingDetaches: pending7,
          isArchived: () => true,
        })
        expect(scrubbed7).toEqual([])
        expect(pending7.list()).toEqual([{ sessionId: 's-retiring', workspace: '/work/ret' }])

        // Once the child process exits, hasLiveHostProcess('@shared') flips false and offline scrub runs.
        fakeChild.exitCode = 0
        fakeChild.emit('exit', 0, null)
        expect(pool7.hasLiveHostProcess('@shared')).toBe(false)

        await detachArchivedSessionChannels(pool7, 's-exited', '/work/ex', undefined, {
          detachPersistedChannels: (id) => {
            scrubbed7.push(id)
          },
          pendingDetaches: pending7,
          isArchived: () => true,
        })
        expect(scrubbed7).toEqual(['s-exited'])
      } finally {
        fakeChild.exitCode = 0
        poolSide.destroy()
        workerSide.destroy()
      }

      // 8. Async spawn() 'error' (e.g. ENOENT/EACCES/EAGAIN with pid === undefined) clears slot.child so
      //    hasLiveHostProcess('@shared') returns false (allowing offline SQLite scrub and clean closeAll),
      //    while a live child that HAS a pid keeps hasLiveHostProcess('@shared') true until 'exit'.
      const pending8 = new PendingChannelDetaches(tables.table('pending_channel_detaches_r8'))
      const scrubbed8: string[] = []
      const pool8 = new WorkerPool({
        workerEntry: '/unused/worker.js',
        execPath: join(tmpdir(), `agh-missing-node-binary-${process.pid}-${Date.now()}`),
        config: {
          profileName: 'p',
          dataDir: '/unused',
          socketPath: '/unused/client.sock',
          workersSocketPath: '/unused/worker.sock',
          limits: DEFAULT_LIMITS,
        },
        profile: { name: 'p', hash: 'h-enoent' } as never,
        profileFile: '/unused/profile.json',
        clock: () => 0,
        onEvent: () => undefined,
        onRequest: async () => undefined,
        notices: { emit() {} },
      })
      await expect(pool8.acquireSharedWorker()).rejects.toThrow(/failed to spawn/)
      expect(pool8.hasHostActivity('@shared')).toBe(false)
      expect(pool8.hasLiveHostProcess('@shared')).toBe(false)
      await detachArchivedSessionChannels(pool8, 's-after-enoent', '/work/enoent', undefined, {
        detachPersistedChannels: (id) => {
          scrubbed8.push(id)
        },
        pendingDetaches: pending8,
        isArchived: () => true,
      })
      expect(scrubbed8).toEqual(['s-after-enoent'])
      await expect(pool8.closeAll(200)).resolves.toBeUndefined()

      // Async spawn() 'error' where exitCode & signalCode stay null and pid is undefined (never spawned):
      // must clear slot.child so hasLiveHostProcess('@shared') flips false, offline scrub runs, and closeAll succeeds.
      const pending8b = new PendingChannelDetaches(tables.table('pending_channel_detaches_r8b'))
      const scrubbed8b: string[] = []
      const erroredUnspawned = Object.assign(new EventEmitter(), {
        pid: undefined as number | undefined,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdio: [null, null, null, null],
        kill: vi.fn(() => false),
      }) as unknown as ChildProcess & EventEmitter
      const pool8b = new WorkerPool({
        workerEntry: '/unused/worker.js',
        config: {
          profileName: 'p',
          dataDir: '/unused',
          socketPath: '/unused/client.sock',
          workersSocketPath: '/unused/worker.sock',
          limits: DEFAULT_LIMITS,
        },
        profile: { name: 'p', hash: 'h-spawn-err-null' } as never,
        profileFile: '/unused/profile.json',
        clock: () => 0,
        onEvent: () => undefined,
        onRequest: async () => undefined,
        notices: { emit() {} },
        spawn: (() => {
          queueMicrotask(() =>
            erroredUnspawned.emit('error', Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' })),
          )
          return erroredUnspawned
        }) as never,
      })
      await expect(pool8b.acquireSharedWorker()).rejects.toThrow(/spawn EAGAIN/)
      expect(pool8b.hasHostActivity('@shared')).toBe(false)
      expect(pool8b.hasLiveHostProcess('@shared')).toBe(false)
      await detachArchivedSessionChannels(pool8b, 's-after-eagain', '/work/eagain', undefined, {
        detachPersistedChannels: (id) => {
          scrubbed8b.push(id)
        },
        pendingDetaches: pending8b,
        isArchived: () => true,
      })
      expect(scrubbed8b).toEqual(['s-after-eagain'])
      await expect(pool8b.closeAll(200)).resolves.toBeUndefined()

      // Negative case: an error on a child that DID spawn an OS process (defined pid) must NOT drop slot.child.
      const spawnedWithPid = Object.assign(new EventEmitter(), {
        pid: 424242,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdio: [null, null, null, null],
        kill: vi.fn(() => true),
      }) as unknown as ChildProcess &
        EventEmitter & { pid: number; exitCode: number | null; signalCode: NodeJS.Signals | null }
      const pool8Pid = new WorkerPool({
        workerEntry: '/unused/worker.js',
        config: {
          profileName: 'p',
          dataDir: '/unused',
          socketPath: '/unused/client.sock',
          workersSocketPath: '/unused/worker.sock',
          limits: DEFAULT_LIMITS,
        },
        profile: { name: 'p', hash: 'h-pid-err' } as never,
        profileFile: '/unused/profile.json',
        clock: () => 0,
        onEvent: () => undefined,
        onRequest: async () => undefined,
        notices: { emit() {} },
        spawn: (() => {
          queueMicrotask(() => spawnedWithPid.emit('error', new Error('EPIPE ipc error')))
          return spawnedWithPid
        }) as never,
      })
      await expect(pool8Pid.acquireSharedWorker()).rejects.toThrow(/EPIPE ipc error/)
      expect(pool8Pid.hasLiveHostProcess('@shared')).toBe(true)
      spawnedWithPid.exitCode = 1
      spawnedWithPid.emit('exit', 1, null)
      expect(pool8Pid.hasLiveHostProcess('@shared')).toBe(false)

      // 9. Entering waitForExitRecovery(), waitForGenerationExit(), or startWorker() BEFORE an async
      //    spawn() 'error' fires on an unspawned child (pid === undefined) must settle immediately on
      //    'error' instead of deadlocking/timing out, while a live child (pid !== undefined) emitting
      //    'error' must still wait for 'exit'.
      const pool9Enoent = new WorkerPool({
        workerEntry: '/unused/worker.js',
        execPath: join(tmpdir(), `agh-missing-node-binary-race-${process.pid}-${Date.now()}`),
        config: {
          profileName: 'p',
          dataDir: '/unused',
          socketPath: '/unused/client.sock',
          workersSocketPath: '/unused/worker.sock',
          limits: DEFAULT_LIMITS,
        },
        profile: { name: 'p', hash: 'h-enoent-race' } as never,
        profileFile: '/unused/profile.json',
        clock: () => 0,
        onEvent: () => undefined,
        onRequest: async () => undefined,
        notices: { emit() {} },
      })
      const acquiringEnoent = pool9Enoent.acquireSharedWorker().catch((error: unknown) => error)
      // Advance one microtask so acquireWorker() has called real node:child_process.spawn() and
      // stored slot.child BEFORE nextTick delivers the async ENOENT 'error' event.
      await Promise.resolve()
      expect(pool9Enoent.hasHostActivity('@shared')).toBe(true)
      expect(pool9Enoent.hasLiveHostProcess('@shared')).toBe(true)
      const recoveryEnoent = pool9Enoent.waitForExitRecovery()
      const genExitEnoent = pool9Enoent.waitForGenerationExit('@shared', workerGeneration(1), 500)
      let recoveryTimer: ReturnType<typeof setTimeout> | undefined
      try {
        await expect(
          Promise.race([
            recoveryEnoent.then(() => 'settled'),
            new Promise<string>((resolve) => {
              recoveryTimer = setTimeout(() => resolve('timeout'), 250)
            }),
          ]),
        ).resolves.toBe('settled')
      } finally {
        clearTimeout(recoveryTimer)
      }
      await expect(genExitEnoent).resolves.toBe(true)
      const enoentErr = await acquiringEnoent
      expect(enoentErr).toBeInstanceOf(Error)
      expect((enoentErr as Error).message).toMatch(/failed to spawn/)

      // Live child (pid !== undefined) emitting 'error' must keep waiting for 'exit'.
      const livePidChild = Object.assign(new EventEmitter(), {
        pid: 424243,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdio: [null, null, null, null],
        kill: vi.fn(() => true),
      }) as unknown as ChildProcess &
        EventEmitter & { pid: number; exitCode: number | null; signalCode: NodeJS.Signals | null }
      const pool9Pid = new WorkerPool({
        workerEntry: '/unused/worker.js',
        config: {
          profileName: 'p',
          dataDir: '/unused',
          socketPath: '/unused/client.sock',
          workersSocketPath: '/unused/worker.sock',
          limits: DEFAULT_LIMITS,
        },
        profile: { name: 'p', hash: 'h-pid-wait' } as never,
        profileFile: '/unused/profile.json',
        clock: () => 0,
        onEvent: () => undefined,
        onRequest: async () => undefined,
        notices: { emit() {} },
        spawn: (() => livePidChild) as never,
      })
      const acquiringPid = pool9Pid.acquireSharedWorker().catch((error: unknown) => error)
      await Promise.resolve()
      expect(pool9Pid.hasLiveHostProcess('@shared')).toBe(true)
      let pidRecoverySettled = false
      const pidRecovery = pool9Pid.waitForExitRecovery().then(() => {
        pidRecoverySettled = true
      })
      const pidGenExit = pool9Pid.waitForGenerationExit('@shared', workerGeneration(1), 50)
      livePidChild.emit('error', new Error('EPIPE ipc error'))
      const pidErr = await acquiringPid
      expect(pidErr).toBeInstanceOf(Error)
      expect((pidErr as Error).message).toMatch(/EPIPE ipc error/)
      await expect(pidGenExit).resolves.toBe(false)
      expect(pidRecoverySettled).toBe(false)
      livePidChild.exitCode = 1
      livePidChild.emit('exit', 1, null)
      await pidRecovery
      expect(pidRecoverySettled).toBe(true)
      await expect(pool9Pid.waitForGenerationExit('@shared', workerGeneration(1), 50)).resolves.toBe(true)

      // startWorker() re-entry while prior unspawned slot.child (pid === undefined) has not yet
      // emitted async 'error' must wake up via waitForWorkerExit(cur.child) instead of deadlocking.
      const delayedUnspawned = Object.assign(new EventEmitter(), {
        pid: undefined as number | undefined,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdio: [null, null, null, null],
        kill: vi.fn(() => false),
      }) as unknown as ChildProcess & EventEmitter
      const replacementChild = Object.assign(new EventEmitter(), {
        pid: 424244,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdio: [null, null, null, null],
        kill: vi.fn(() => true),
      }) as unknown as ChildProcess &
        EventEmitter & { exitCode: number | null; signalCode: NodeJS.Signals | null }
      const [retryPoolSide, retryWorkerSide] = duplexPair()
      let spawnCount = 0
      const pool9Retry = new WorkerPool({
        workerEntry: '/unused/worker.js',
        config: {
          profileName: 'p',
          dataDir: '/unused',
          socketPath: '/unused/client.sock',
          workersSocketPath: '/unused/worker.sock',
          limits: { ...DEFAULT_LIMITS, workerStartupMs: 25 },
        },
        profile: { name: 'p', hash: 'h-start-race' } as never,
        profileFile: '/unused/profile.json',
        clock: () => 0,
        onEvent: () => undefined,
        onRequest: async () => undefined,
        notices: { emit() {} },
        spawn: ((_cmd: string, _args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
          spawnCount++
          if (spawnCount === 1) return delayedUnspawned
          const token = opts.env?.AGNES_WORKER_TOKEN ?? ''
          queueMicrotask(() => {
            pool9Retry.adopt(retryPoolSide)
            retryWorkerSide.write(
              encodeFrame({
                kind: 'hello',
                token,
                workerKey: '@shared',
                workerKind: 'session',
                workerGeneration: 2,
                profileHash: 'h-start-race',
              }),
            )
          })
          return replacementChild
        }) as never,
      })
      let retryTimer: ReturnType<typeof setTimeout> | undefined
      try {
        await expect(pool9Retry.acquireSharedWorker()).rejects.toThrow(/did not hello/)
        const retryAcquire = pool9Retry.acquireSharedWorker()
        await Promise.resolve()
        await Promise.resolve()
        delayedUnspawned.emit('error', Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' }))
        const retryOutcome = await Promise.race([
          retryAcquire.then(() => 'acquired'),
          new Promise<string>((resolve) => {
            retryTimer = setTimeout(() => resolve('timeout'), 250)
          }),
        ])
        expect(retryOutcome).toBe('acquired')
        expect(spawnCount).toBe(2)
      } finally {
        clearTimeout(retryTimer)
        replacementChild.exitCode = 0
        replacementChild.emit('exit', 0, null)
        retryPoolSide.destroy()
        retryWorkerSide.destroy()
      }

      // Direct waitForWorkerExit() unit assertions: unspawned child (pid === undefined) settles on
      // async 'error' with full listener cleanup; live-pid child (pid !== undefined) ignores 'error'
      // and cleans up both 'exit' and 'error' listeners on timeout and subsequent 'exit' paths.
      const unspawnedExitChild = Object.assign(new EventEmitter(), {
        pid: undefined as number | undefined,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
      }) as unknown as ChildProcess & EventEmitter
      const unspawnedExitPromise = waitForWorkerExit(unspawnedExitChild)
      expect(unspawnedExitChild.listenerCount('exit')).toBe(1)
      expect(unspawnedExitChild.listenerCount('error')).toBe(1)
      process.nextTick(() =>
        unspawnedExitChild.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })),
      )
      await expect(unspawnedExitPromise).resolves.toBe(true)
      expect(unspawnedExitChild.listenerCount('exit')).toBe(0)
      expect(unspawnedExitChild.listenerCount('error')).toBe(0)

      // pid !== undefined + timeout path: 'error' does not resolve early; timeout resolves false and cleans up listeners.
      const livePidTimeoutChild = Object.assign(new EventEmitter(), {
        pid: 99999,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
      }) as unknown as ChildProcess &
        EventEmitter & { pid: number; exitCode: number | null; signalCode: NodeJS.Signals | null }
      let livePidTimeoutSettled = false
      const livePidTimeoutPromise = waitForWorkerExit(livePidTimeoutChild, 60)
      void livePidTimeoutPromise.then(() => {
        livePidTimeoutSettled = true
      })
      livePidTimeoutChild.emit('error', new Error('EPIPE ipc error'))
      await Promise.resolve()
      await Promise.resolve()
      expect(livePidTimeoutSettled).toBe(false)
      expect(livePidTimeoutChild.listenerCount('exit')).toBe(1)
      expect(livePidTimeoutChild.listenerCount('error')).toBe(1)
      await expect(livePidTimeoutPromise).resolves.toBe(false)
      expect(livePidTimeoutChild.listenerCount('exit')).toBe(0)
      expect(livePidTimeoutChild.listenerCount('error')).toBe(0)

      // pid !== undefined + subsequent 'exit' path: 'error' does not resolve early; 'exit' resolves true and cleans up listeners.
      const livePidExitChild = Object.assign(new EventEmitter(), {
        pid: 99999,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
      }) as unknown as ChildProcess &
        EventEmitter & { pid: number; exitCode: number | null; signalCode: NodeJS.Signals | null }
      let livePidExitSettled = false
      const livePidExitPromise = waitForWorkerExit(livePidExitChild, 60)
      void livePidExitPromise.then(() => {
        livePidExitSettled = true
      })
      livePidExitChild.emit('error', new Error('EPIPE ipc error'))
      await Promise.resolve()
      await Promise.resolve()
      expect(livePidExitSettled).toBe(false)
      expect(livePidExitChild.listenerCount('exit')).toBe(1)
      expect(livePidExitChild.listenerCount('error')).toBe(1)
      livePidExitChild.exitCode = 0
      livePidExitChild.emit('exit', 0, null)
      await expect(livePidExitPromise).resolves.toBe(true)
      expect(livePidExitChild.listenerCount('exit')).toBe(0)
      expect(livePidExitChild.listenerCount('error')).toBe(0)
    } finally {
      await tables.close()
    }
  })

  it('wires Host-owned preSendUnavailable into startChannelBridge so pre-send auth-expired/detach returns clean CHANNEL_UNAVAILABLE while post-dispatch plain & getter-forged errors propagate into Core TOOL_OUTCOME_UNKNOWN', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agh-bridge-presend-'))
    const directory = join(root, 'plugin')
    const dataDir = join(root, 'data')
    mkdirSync(directory, { recursive: true })
    mkdirSync(dataDir, { recursive: true })
    const packageId = '@sample/bridge-presend'
    const snapshotId = `sha256-${'e'.repeat(64)}`
    const rowId = 'ext:sample/bridge-presend'
    const manifest = FAKE_MANIFEST
    const inject = ['profileRuntime', 'services', 'providers']
    const services = [...managedServiceCapabilities('channel', CHANNEL_CONFIG_SCHEMA)]
    writeFileSync(
      join(directory, 'package.json'),
      JSON.stringify({
        name: packageId,
        version: '1.0.0',
        type: 'module',
        exports: './index.js',
        agnes: {
          plugins: [
            {
              id: rowId,
              export: 'main',
              apiRange: '^5.5.0',
              inject,
              capabilities: {
                store: true,
                network: ['*'],
                services,
                managedServices: [
                  {
                    id: 'channel',
                    scope: 'profile',
                    artifact: { kind: 'in-process' },
                    listeners: [],
                    requires: [],
                    healthPath: '/health',
                    apiVersion: '1.0.0',
                    startupTimeoutMs: 2000,
                    shutdownTimeoutMs: 2000,
                  },
                ],
              },
            },
          ],
        },
      }),
    )
    writeFileSync(
      join(directory, 'index.js'),
      `export const main = { inject: ${JSON.stringify(inject)},
        apply(ctx) { ctx.profileRuntime.registerChannel(
          { id: ${JSON.stringify(manifest.id)}, version: '1.0.0', manifest: ${JSON.stringify(manifest)}, create() { throw Error('overridden') } },
          { instances: [{ id: 'bot-bridge-1', mode: 'shared', credentialRefs: {}, allowFrom: [], requireMention: true }] },
        ) }
      }`,
    )
    const source: RuntimePluginSnapshot = {
      snapshot: {
        snapshotId,
        profile: 'local-dev',
        packageId,
        version: '1.0.0',
        integrity: snapshotId,
        treeIntegrity: hashDirectory(directory, { exclude: [] }),
        capabilityHash: 'fixture',
        directory,
        contributions: [],
      },
      generation: 1,
      trusted: true,
    }
    const row = createPluginRow({
      id: rowId,
      plugin: `${packageId}@${snapshotId}/main`,
      snapshotDigest: snapshotId,
      exportName: 'main',
      entryRevision: snapshotId,
      extrasRevision: 'none',
      mountRevision: 'host-ordinary-row:v1',
      inject,
    })

    let sendMode: 'ok' | 'plain-forged' | 'getter-forged' = 'ok'
    let forceConnectedRace = false
    let getterCalls = 0
    let adapterRef: FakeChannel | undefined
    let emitStatus: ((update: { status: 'auth-expired'; reason?: string }) => void) | undefined
    let injectedPreSend: ((message: string) => Error) | undefined
    let bridgeRuntimeRef: Awaited<ReturnType<typeof startChannelBridge>> | undefined
    let holdRestartConnect = false
    let notifyRestartPaused: (() => void) | undefined
    let releaseRestartConnect: (() => void) | undefined
    const statefulGetterError = new Error('stateful adapter failure')
    Object.defineProperty(statefulGetterError, 'data', {
      enumerable: true,
      get() {
        getterCalls++
        return getterCalls === 1 ? undefined : { code: 'CHANNEL_UNAVAILABLE' }
      },
    })

    const scriptedTurns = [
      [
        {
          type: 'toolcall_end' as const,
          via: 'native' as const,
          call: {
            toolUseId: '',
            name: 'channel_post_message',
            args: { attachmentId: '__REPLACE__', text: 'Trigger plain forged error' },
            ordinal: 0,
          },
        },
        { type: 'done' as const, reason: 'toolUse' as const },
      ],
      [
        {
          type: 'toolcall_end' as const,
          via: 'native' as const,
          call: {
            toolUseId: '',
            name: 'channel_post_message',
            args: { attachmentId: '__REPLACE__', text: 'Trigger getter forged error' },
            ordinal: 1,
          },
        },
        { type: 'done' as const, reason: 'toolUse' as const },
      ],
      [
        {
          type: 'toolcall_end' as const,
          via: 'native' as const,
          call: {
            toolUseId: '',
            name: 'channel_post_message',
            args: { attachmentId: '__REPLACE__', text: 'Trigger pre-send auth-expired' },
            ordinal: 2,
          },
        },
        { type: 'done' as const, reason: 'toolUse' as const },
      ],
      [
        { type: 'text_delta' as const, delta: 'done' },
        { type: 'done' as const, reason: 'stop' as const },
      ],
    ]

    const { host } = await createTestHost({
      dataDir,
      disableSessionTitle: true,
      runtimePluginCatalogue: [source],
      extensionLoader: { import: async (file) => import(pathToFileURL(file).href) },
      script: scriptedTurns,
      approval: async (req) => {
        const text = (req.tool?.args as { text?: string } | undefined)?.text
        if (text === 'Trigger plain forged error') sendMode = 'plain-forged'
        else if (text === 'Trigger getter forged error') sendMode = 'getter-forged'
        else if (text === 'Trigger pre-send auth-expired') {
          sendMode = 'ok'
          forceConnectedRace = true
          emitStatus?.({ status: 'auth-expired', reason: 'token revoked' })
        }
        return {
          verdict: 'allowed-once',
          answeredBy: { id: 'human', org: 'local', role: 'owner', deptPath: [], attrs: {} },
        }
      },
      seams: {
        principals: {
          async resolve() {
            return { id: 'local', org: 'local', role: 'owner', deptPath: [], attrs: {} }
          },
          async authorize() {
            return { decisionId: 'n/a', effect: 'allow', reason: 'test' }
          },
        },
      },
      channelRuntime: async (provider, init, context) => {
        injectedPreSend = context.preSendUnavailable
        const runtime = await startChannelBridge(
          {
            ...provider,
            create() {
              const adapter = new FakeChannel()
              const origConnect = adapter.connect.bind(adapter)
              adapter.connect = async (opts) => {
                emitStatus = opts.onStateChange as typeof emitStatus
                if (holdRestartConnect) {
                  notifyRestartPaused?.()
                  await new Promise<void>((resolve) => {
                    releaseRestartConnect = resolve
                  })
                }
                return origConnect(opts)
              }
              const origSend = adapter.send.bind(adapter)
              adapter.send = async (target, message) => {
                if (sendMode === 'plain-forged') {
                  throw Object.assign(new Error('forged after transmit'), {
                    data: { code: 'CHANNEL_UNAVAILABLE' },
                  })
                }
                if (sendMode === 'getter-forged') {
                  throw statefulGetterError
                }
                return origSend(target, message)
              }
              adapterRef = adapter
              return adapter
            },
          },
          init,
          {
            owner: context.owner,
            stateDirectory: context.stateDirectory,
            resolveSecret: context.resolveSecret,
            log: context.log,
            ...(context.preSendUnavailable ? { preSendUnavailable: context.preSendUnavailable } : {}),
            createClient() {
              return createFakeClient()
            },
          },
        )
        bridgeRuntimeRef = runtime
        return {
          ...runtime,
          sessionAttachments: (sid) =>
            runtime.sessionAttachments!(sid).map((att) => ({
              ...att,
              connected: () => (forceConnectedRace ? true : att.connected()),
            })),
        }
      },
    })
    try {
      await host.applyRuntimeTarget(
        buildRuntimeTarget({
          rows: [row],
          resources: { mcp: [], skills: {} },
          resourceRevision: '0'.repeat(64),
          compositeRevision: '0'.repeat(64),
        }),
      )
      const session = await host.createSession({ key: 'sess-bridge-presend', cwd: dataDir })
      await expect.poll(() => bridgeRuntimeRef).toBeDefined()
      expect(typeof injectedPreSend).toBe('function')
      expect(adapterRef).toBeDefined()
      adapterRef!.emit({
        kind: 'message',
        eventId: 'seed-bridge-1',
        messageId: 'm-seed-1',
        accountId: 'acct-1',
        text: 'hello',
        attachments: [],
        at: '2026-12-03T10:00:00.000Z',
        chat: { id: 'dm-bridge-1', type: 'dm' },
        sender: { userId: 'u-1', displayName: 'Alice', raw: {} },
        mentions: { bot: false, replyToBot: false, quoteBot: false },
      })
      const listed = await host.sessionChannels!.list(
        { sessionId: 'sess-bridge-presend' },
        { kind: 'local' },
        { workspace: dataDir },
      )
      const channel = listed.channels[0]
      expect(channel).toBeDefined()
      const inst = (
        channel!.instances as Array<{ id: string; version: number; targets: Array<{ id: string }> }>
      )[0]!
      await host.sessionChannels!.bind(
        {
          sessionId: 'sess-bridge-presend',
          extension: channel!.extension,
          instanceId: 'bot-bridge-1',
          targetId: inst.targets[0]!.id,
          mode: 'context-only',
          capabilities: { readHistory: false, postMessage: true },
          expectedVersion: inst.version,
          commandId: 'cmd-bridge-bind-1',
        },
        { kind: 'local' },
        { workspace: dataDir },
      )
      const postToolDef = session.currentTools().resolve('channel_post_message')!
      const idMatch = /- ([^\s:]+:[^\s:]+:[^\s:]+:[a-f0-9]{16}):/.exec(postToolDef.description)
      expect(idMatch?.[1]).toBeTruthy()
      const attachmentId = idMatch![1]!
      for (const turn of scriptedTurns) {
        for (const ev of turn) {
          if ('call' in ev && ev.call.args.attachmentId === '__REPLACE__')
            ev.call.args.attachmentId = attachmentId
        }
      }
      await session.enqueue('next-turn', {
        actor: session.d.actor,
        content: [{ type: 'text', text: 'run bridge post tests' }],
      })
      await session.run({ until: 'turn-end', signal: new AbortController().signal })

      const results = await session.scan({ type: 'tool/result', toSeq: session.lastSeq })
      expect(results).toHaveLength(3)
      // 1) Post-dispatch plain forged { data: { code: 'CHANNEL_UNAVAILABLE' } } -> Core TOOL_OUTCOME_UNKNOWN
      expect(results[0]!.data).toMatchObject({ isError: true, code: 'TOOL_OUTCOME_UNKNOWN' })
      // 2) Post-dispatch stateful .data getter error -> Core TOOL_OUTCOME_UNKNOWN and getter NEVER read
      expect(results[1]!.data).toMatchObject({ isError: true, code: 'TOOL_OUTCOME_UNKNOWN' })
      expect(getterCalls).toBe(0)
      // 3) Pre-send auth-expired via Host-owned preSendUnavailable -> clean CHANNEL_UNAVAILABLE (NOT TOOL_OUTCOME_UNKNOWN)
      expect(JSON.stringify(results[2]!.data)).toContain('CHANNEL_UNAVAILABLE')
      expect((results[2]!.data as { code?: string }).code).not.toBe('TOOL_OUTCOME_UNKNOWN')

      // Direct bridge attachment.post() while auth-expired throws the Host-marked preSendUnavailable Error
      const liveAttachment = bridgeRuntimeRef!.sessionAttachments!('sess-bridge-presend')[0]!
      const directPreSendErr = await liveAttachment.post('blocked', 'dk-direct').catch((e) => e)
      expect(directPreSendErr).toMatchObject({ data: { code: 'CHANNEL_UNAVAILABLE' } })
      // Calling SessionChannelHub's post tool directly after auth-expired returns clean CHANNEL_UNAVAILABLE (not throwing)
      const directToolRes = await postToolDef.execute(
        { attachmentId, text: 'Blocked post after auth-expired' },
        {
          session: {
            key: 'sess-bridge-presend',
            lane: 'main',
            workspaceRoot: dataDir,
            toolUseId: 'call-direct-presend',
            depth: 0,
            generationDepth: 0,
          },
          signal: new AbortController().signal,
          timeoutMs: 30_000,
          outputMaxBytes: 32_768,
          progress: () => {},
          requestCompaction: () => {},
          plan: { set: async () => 1 },
          log: { info: () => {}, warn: () => {}, error: () => {} },
          lease: { active: () => true, remainingMs: () => 30_000 },
        } as never,
      )
      expect(directToolRes.isError).toBe(true)
      expect(directToolRes.structured).toMatchObject({ code: 'CHANNEL_UNAVAILABLE' })

      // Real startChannelBridge in-place reconfigure(): while bot-bridge-1 is mid-restart (removed from
      // live rows during applyReconfigure), status().reconfiguring === true forces detachSessionChannels
      // to fail closed; once reconfigure settles, retry unbinds the restarted instance cleanly.
      holdRestartConnect = true
      const restartPaused = new Promise<void>((resolve) => {
        notifyRestartPaused = resolve
      })
      const reconfPromise = bridgeRuntimeRef!.reconfigure!({
        instances: [
          { id: 'bot-bridge-1', mode: 'shared', credentialRefs: {}, allowFrom: [], requireMention: true },
        ],
      })
      await restartPaused
      expect(bridgeRuntimeRef!.status()).toMatchObject({ reconfiguring: true, instances: [] })
      await expect(host.detachSessionChannels!('sess-bridge-presend', dataDir)).rejects.toThrow(
        'Channel runtime is reconfiguring',
      )
      holdRestartConnect = false
      releaseRestartConnect!()
      await reconfPromise
      expect(bridgeRuntimeRef!.status().reconfiguring).toBeUndefined()
      expect(
        (bridgeRuntimeRef!.status().instances as Array<{ bindings: unknown[] }>)[0]?.bindings,
      ).toHaveLength(1)
      await expect(host.detachSessionChannels!('sess-bridge-presend', dataDir)).resolves.toBeUndefined()
      expect((bridgeRuntimeRef!.status().instances as Array<{ bindings: unknown[] }>)[0]?.bindings).toEqual(
        [],
      )
    } finally {
      await host.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
