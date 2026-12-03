import type { CallContext, Handler, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { MemoryJournal } from '@agnes/daemon-foundation/local/ports'
import { CommandQueue } from '@agnes/daemon-rpc/local/command-queue'
import { createExtensionActivationBarrier } from '@agnes/host'
import { attachmentLink, type EventEnvelope, rpcError, sessionArtifactRoots } from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import { sqliteTables } from '../../daemon-foundation/test/sqlite-tables.js'
import {
  detachArchivedSessionChannels,
  PendingChannelDetaches,
  registerSessionMethods,
} from '../src/supervisor/session-methods.js'
import { artifactHistoryReader, registerWorkerSessionReads } from '../src/supervisor/session-reads.js'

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
})
