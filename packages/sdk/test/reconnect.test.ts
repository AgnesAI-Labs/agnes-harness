// Task 15: the reconnect loop (Reconnector, in reattach.ts) and the Session/Client seams
// it drives - resend-before-attach ordering, -32004/-32005 recovery, backoff (including the
// OVERLOADED override), an in-flight prompt() settling off a post-reconnect notification, and
// the shutting_down latch that turns the next drop into a real close instead of a retry.
import { META_KEY, rpcError, validateMethod } from '@agnes/protocol'
import { subscribeWorkspaceReadScope, workspaceReadScope } from '@agnes/sdk/workspace-read-scope'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { localAuth } from '../src/auth.js'
import { type CreateClientOptions, createClient } from '../src/client.js'
import { memoryJournal } from '../src/journal.js'
import { Session } from '../src/session.js'
import { waitForUIHistoryDrain, waitForUIOpeningDrain, waitForUIPatchDrain } from '../src/session-reads.js'
import type { JsonRpcRequest } from '../src/transport/types.js'
import { fakeEndpoint, flush } from './helpers/fake-endpoint.js'
import { flakyEndpoint } from './helpers/flaky-endpoint.js'

const providers = { local: () => localAuth() }
const actor = { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} }

// A real ledger row, for the one test that exercises events() itself.
const ev = (seq: number, gen = 1) => ({
  jsonrpc: '2.0' as const,
  method: '_agnes/v1/session.event' as const,
  params: {
    sessionId: 's',
    event: {
      seq,
      ts: '2026-01-01T00:00:00.000Z',
      id: '01J6ZM2Q3R4S5T6V7W8X9Y0ZAB',
      type: 'assistant/message' as const,
      data: { content: [], stopReason: 'end_turn' as const },
      actor,
      origin: 'model' as const,
      trust: 'trusted' as const,
    },
    _meta: {
      [META_KEY]: {
        promptTurnId: '1',
        eventSequence: seq,
        generation: gen,
        lane: 'main',
        phase: 'event' as const,
      },
    },
  },
})

// A side-channel notification carrying only harness meta - for tests that care what
// Session does with `_meta` and nothing else (mirrors session.test.ts's own meta/update
// helpers, which use the same ACP `session/update` shape for exactly this reason).
const notice = (extra: Record<string, unknown>) => ({
  jsonrpc: '2.0' as const,
  method: 'session/update',
  params: {
    sessionId: 's',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } },
    _meta: {
      [META_KEY]: {
        promptTurnId: '1',
        eventSequence: 1,
        generation: 1,
        lane: 'main',
        phase: 'event',
        ...extra,
      },
    },
  },
})

// Backoff shrunk to near-zero: these five tests only care about ordering and outcome, not
// about how many milliseconds retrying actually takes.
const fast = { baseMs: 1, maxMs: 5, jitter: 0 }
const stockInit = fakeEndpoint({}).initialize
const stockInitResult = {
  protocolVersion: 1,
  agentCapabilities: {},
  _meta: { agnes: { agnesVersion: '0.0.0-test' } },
}

const clients: ReturnType<typeof createClient>[] = []
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close()
})

function client(f: ReturnType<typeof flakyEndpoint>, opts: Partial<CreateClientOptions> = {}) {
  const c = createClient({
    transport: { kind: 'inproc', endpoint: fakeEndpoint({}).endpoint },
    transportFactories: { inproc: () => f.factory },
    journal: memoryJournal('cid'),
    authProviders: providers,
    reconnect: fast,
    ...opts,
  })
  clients.push(c)
  return c
}

describe('reconnect', () => {
  it('does not move a TUI opening waiting on the first attach to the reconnected transport', async () => {
    let releaseAttach!: () => void
    const attaching = new Promise<void>((resolve) => {
      releaseAttach = resolve
    })
    const openingMethod = '_agnes/v1/session.projectUIOpening'
    const openedOn: number[] = []
    const f = flakyEndpoint({
      initialize: stockInit,
      'session/new': () => ({ sessionId: 's' }),
      '_agnes/v1/session.attach': async () => {
        const generation = f.connects
        if (generation === 1) await attaching
        return { generation, lastSeq: 0, resolvedProfileHash: null }
      },
      [openingMethod]: () => {
        openedOn.push(f.connects)
        return {
          timeline: { sessionId: 's', upto: 0, generation: f.connects, opState: null, nodes: [], turns: [] },
          history: { hasEarlier: false, startIndex: 0, totalNodes: 0 },
        }
      },
    })
    const c = client(f)
    const s = await c.session.new({ cwd: '/w' })
    const first = Promise.allSettled([s.attach({ filter: { preview: true } })])
    await flush()
    const old = s.projectUIOpening({ surface: 'tui' })
    const restored = new Promise((resolve) => c.on('reconnected', resolve))
    try {
      f.drop()
      await expect(old).rejects.toMatchObject({ kind: 'transport-closed' })
      await restored
      releaseAttach()
      await first
      await s.attach({ filter: { preview: true } })
      await expect(s.projectUIOpening({ surface: 'tui' })).resolves.toMatchObject({
        timeline: { generation: 2 },
      })
      expect(openedOn).toEqual([2])
    } finally {
      releaseAttach()
    }
  })

  it.each([
    { kind: 'opening', oldSupport: false, newSupport: true },
    { kind: 'history', oldSupport: true, newSupport: true },
    { kind: 'patch', oldSupport: true, newSupport: false },
    { kind: 'patch', oldSupport: false, newSupport: true },
  ] as const)(
    'retires old UI $kind reads on reconnect (support $oldSupport to $newSupport)',
    async ({ kind, oldSupport, newSupport }) => {
      const openingMethod = '_agnes/v1/session.projectUIOpening'
      const historyMethod = '_agnes/v1/session.projectUIHistory'
      const patchMethod = '_agnes/v1/session.projectUIPatch'
      const method = { opening: openingMethod, history: historyMethod, patch: patchMethod }[kind]
      let resolveOld!: (value: unknown) => void
      const opening = (generation: number) => ({
        timeline: { sessionId: 's', upto: 0, generation, opState: null, nodes: [], turns: [] },
        history: { hasEarlier: false, startIndex: 0, totalNodes: 0 },
      })
      const history = (generation: number) => ({
        sessionId: 's',
        generation,
        cut: 0,
        nodes: [],
        turns: [],
        hasEarlier: false,
        startIndex: 0,
        totalNodes: 0,
      })
      const result = {
        opening,
        history,
        patch: (generation: number) => ({ kind: 'replace', timeline: opening(generation).timeline }),
      }[kind]
      const f = flakyEndpoint({
        initialize: () => ({
          ...stockInitResult,
          agentCapabilities: {
            _meta: {
              [META_KEY]: {
                sessionReadCancellation: [
                  'session.workspace.browse',
                  ...((f.connects === 1 ? oldSupport : newSupport)
                    ? [method.slice('_agnes/v1/'.length)]
                    : []),
                ],
              },
            },
          },
        }),
        'session/load': () => ({}),
        '_agnes/v1/session.attach': () => ({ generation: f.connects, lastSeq: 0, resolvedProfileHash: null }),
        [method]: () =>
          f.connects === 1
            ? new Promise((resolve) => {
                resolveOld = resolve
              })
            : result(f.connects),
      })
      const frames: { connection: number; request: JsonRpcRequest }[] = []
      const c = client(f, {
        transportFactories: {
          inproc: () => async (handlers) => {
            const transport = await f.factory(handlers)
            const connection = f.connects
            return {
              ...transport,
              send(message) {
                if ('method' in message && 'id' in message) frames.push({ connection, request: message })
                return transport.send(message)
              },
            }
          },
        },
      })
      const session = await c.session.load('s')
      await session.attach()
      const read = (bound: number, signal: AbortSignal) => {
        if (kind === 'opening') {
          const pending = session.projectUIOpening({ maxNodes: bound }, { signal })
          return { pending, drain: waitForUIOpeningDrain(pending) }
        }
        if (kind === 'patch') {
          const pending = session.projectUIPatch(bound, undefined, {}, { signal })
          return { pending, drain: waitForUIPatchDrain(pending) }
        }
        const pending = session.projectUIHistory('opaque', { limit: bound }, { signal })
        return { pending, drain: waitForUIHistoryDrain(pending) }
      }
      const params = (bound: number) => ({
        sessionId: 's',
        ...{
          opening: { maxNodes: bound },
          history: { cursor: 'opaque', limit: bound },
          patch: { after: bound },
        }[kind],
      })
      const controller = new AbortController()
      const { pending: old, drain } = read(10, controller.signal)
      const oldClosed = expect(old).rejects.toMatchObject({ kind: 'transport-closed' })
      await flush()
      const { pending: queued } = read(11, new AbortController().signal)
      const queuedClosed = expect(queued).rejects.toMatchObject({ kind: 'transport-closed' })
      const restored = new Promise((resolve) => c.on('reconnected', resolve))
      f.drop()
      await Promise.all([oldClosed, queuedClosed, drain, restored])
      controller.abort()
      await expect(read(12, new AbortController().signal).pending).resolves.toEqual(result(2))
      resolveOld(result(1))
      await flush()
      expect(
        frames
          .filter(({ request }) => [method, '_agnes/v1/session.read.cancel'].includes(request.method))
          .map(({ connection, request }) => ({
            connection,
            method: request.method,
            params: request.params,
            meta: request._meta,
          })),
      ).toEqual([
        {
          connection: 1,
          method,
          params: params(10),
          meta: oldSupport ? { [META_KEY]: { readRequestId: expect.any(String) } } : undefined,
        },
        {
          connection: 2,
          method,
          params: params(12),
          meta: newSupport ? { [META_KEY]: { readRequestId: expect.any(String) } } : undefined,
        },
      ])
    },
  )

  it('does not send workspace changes on a replacement connection when the original drops before send', async () => {
    const f = flakyEndpoint({
      initialize: stockInit,
      'session/load': () => ({}),
      '_agnes/v1/session.attach': () => ({ generation: 1, lastSeq: 0, resolvedProfileHash: null }),
    })
    const c = client(f)
    const session = await c.session.load('s')
    await session.attach()
    const restored = new Promise((resolve) => c.on('reconnected', resolve))
    const pending = session.workspaceChanges({}, { signal: new AbortController().signal })
    const closed = expect(pending).rejects.toMatchObject({ kind: 'transport-closed' })
    f.drop()
    await closed
    await restored
    expect(f.connects).toBe(2)
    expect(f.calls.filter(({ method }) => method === '_agnes/v1/session.workspace.changes')).toEqual([])
  })

  it.each([
    ['workspaceBrowse', 'browse', 'list'],
    ['workspaceList', 'list', 'read'],
    ['workspaceRead', 'read', 'browse'],
  ] as const)(
    'uses only the current %s capability and never sends a stale cancellation',
    async (invoke, name, other) => {
      const method = `_agnes/v1/session.workspace.${name}`
      let started!: () => void
      const sent = new Promise<void>((resolve) => {
        started = resolve
      })
      const listing = {
        path: '',
        observedAt: '2026-01-01T00:00:00.000Z',
        revision: 'test',
        gitStatus: 'unavailable',
        truncated: false,
        entries: [],
      }
      const result =
        name === 'read'
          ? {
              path: 'file',
              revision: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
              observedAt: listing.observedAt,
              size: 0,
              binary: false,
              truncated: false,
              text: '',
            }
          : listing
      const f = flakyEndpoint({
        initialize: () => ({
          ...stockInitResult,
          agentCapabilities: {
            _meta: {
              [META_KEY]: {
                sessionReadCancellation: [`session.workspace.${f.connects === 2 ? other : name}`],
              },
            },
          },
        }),
        [method]: (params) => {
          if ((params as { path?: string }).path !== 'pending') return result
          started()
          return new Promise(() => {})
        },
      })
      const frames: { connection: number; request: JsonRpcRequest }[] = []
      const c = client(f, {
        transportFactories: {
          inproc: () => async (handlers) => {
            const transport = await f.factory(handlers)
            const connection = f.connects
            return {
              ...transport,
              send(message) {
                if ('method' in message && 'id' in message && message.method !== 'initialize')
                  frames.push({ connection, request: message })
                return transport.send(message)
              },
            }
          },
        },
      })
      const session = new Session(c, 's')
      await c.initialize()
      const path = name === 'read' ? 'file' : ''
      const beforeSend = session[invoke](path, { signal: new AbortController().signal })
      f.drop()
      await expect(beforeSend).resolves.toEqual(result)
      expect(frames).toEqual([
        {
          connection: 2,
          request: {
            jsonrpc: '2.0',
            id: expect.any(Number),
            method,
            params: { sessionId: 's', ...(path ? { path } : {}) },
          },
        },
      ])

      const restored = () => new Promise((resolve) => c.on('reconnected', resolve))
      let nextConnection = restored()
      f.drop()
      await nextConnection
      const controller = new AbortController()
      const pending = session[invoke]('pending', { signal: controller.signal })
      const failed = expect(pending).rejects.toMatchObject({ kind: 'transport-closed' })
      await sent
      nextConnection = restored()
      f.drop()
      controller.abort()
      await failed
      await nextConnection
      await expect(session[invoke]('fresh', { signal: new AbortController().signal })).resolves.toEqual(
        result,
      )
      const meta = { [META_KEY]: { readRequestId: expect.any(String) } }
      expect(frames.slice(1)).toEqual(
        [
          { connection: 3, path: 'pending' },
          { connection: 4, path: 'fresh' },
        ].map(({ connection, path }) => ({
          connection,
          request: {
            jsonrpc: '2.0',
            id: expect.any(Number),
            method,
            params: { sessionId: 's', path },
            _meta: meta,
          },
        })),
      )
      expect(frames[1]?.request._meta).not.toEqual(frames[2]?.request._meta)
    },
  )

  it('rejects an exact lookup if the connection loses support before session.list is sent', async () => {
    let supported = true
    const f = flakyEndpoint({
      initialize: () => ({
        ...stockInitResult,
        agentCapabilities: supported ? { _meta: { [META_KEY]: { sessionExactLookup: true } } } : {},
      }),
      '_agnes/v1/session.list': () => ({ items: [] }),
    })
    const c = client(f)
    await c.initialize()
    const pending = c.session.list({ q: { exactSessionId: 's' } })
    supported = false
    f.drop()
    await expect(pending).rejects.toMatchObject({ kind: 'unsupported' })
    expect(f.calls.some((call) => call.method === '_agnes/v1/session.list')).toBe(false)
  })

  it.each([undefined, 'true'])('checks folder browse across versions (older flag %j)', async (olderFlag) => {
    let sessionReferenceFolders: unknown = true
    const ordinary = { items: [], truncated: false }
    const combined = { ...ordinary, folders: { paths: ['src/components'], truncated: true } }
    const f = flakyEndpoint({
      initialize: () => ({
        ...stockInitResult,
        agentCapabilities:
          sessionReferenceFolders === undefined ? {} : { _meta: { [META_KEY]: { sessionReferenceFolders } } },
      }),
      '_agnes/v1/session.references.search': (params) =>
        (params as { includeFolders?: true }).includeFolders ? combined : ordinary,
    })
    const c = client(f)
    const s = new Session(c, 's')
    await c.initialize()
    const pending = s.searchReferences('src/', { includeFolders: true })
    sessionReferenceFolders = olderFlag
    f.drop()
    await expect(pending).rejects.toMatchObject({ kind: 'unsupported' })
    expect(f.calls.filter((call) => call.method !== 'initialize')).toEqual([])
    await expect(s.searchReferences('src/')).resolves.toEqual(ordinary)

    sessionReferenceFolders = true
    f.drop()
    await expect(s.searchReferences('src/', { includeFolders: true })).resolves.toEqual(combined)
    expect(f.calls.filter((call) => call.method !== 'initialize')).toEqual([
      { method: '_agnes/v1/session.references.search', params: { sessionId: 's', query: 'src/' } },
      {
        method: '_agnes/v1/session.references.search',
        params: { sessionId: 's', query: 'src/', includeFolders: true },
      },
    ])
  })

  it('does not replay a dispatched folder browse when its connection drops', async () => {
    let started!: () => void
    const dispatched = new Promise<void>((resolve) => {
      started = resolve
    })
    const f = flakyEndpoint({
      initialize: () => ({
        ...stockInitResult,
        agentCapabilities: { _meta: { [META_KEY]: { sessionReferenceFolders: true } } },
      }),
      '_agnes/v1/session.references.searchCancelable': () => {
        started()
        return new Promise(() => {})
      },
    })
    const c = client(f)
    const s = new Session(c, 's')
    const controller = new AbortController()
    const pending = s.searchReferences('src/', { includeFolders: true, signal: controller.signal })
    const rejected = expect(pending).rejects.toMatchObject({ kind: 'transport-closed' })
    await dispatched
    const reconnected = new Promise((resolve) => c.on('reconnected', resolve))
    f.drop()
    await rejected
    controller.abort()
    await reconnected
    expect(f.calls.filter((call) => call.method !== 'initialize')).toEqual([
      {
        method: '_agnes/v1/session.references.searchCancelable',
        params: { sessionId: 's', query: 'src/', includeFolders: true, requestId: expect.any(String) },
      },
    ])
  })

  it('never replays scoped operations and permanently retires a receipt on a transport drop', async () => {
    const f = flakyEndpoint({
      initialize: stockInit,
      '_agnes/v1/session.resumePermission': () => ({ receipt: '00000000-0000-4000-8000-000000000001' }),
      '_agnes/v1/session.attach': () => ({ generation: 1, lastSeq: 0, resolvedProfileHash: null }),
      'session/load': () => ({}),
      'session/prompt': () => ({ stopReason: 'end_turn' }),
    })
    const c = client(f)
    const scoped = await c.session.load('s', { permission: 'read-only' })
    await expect(scoped.followUp('blocked')).rejects.toMatchObject({ code: -32006 })
    const restored = new Promise<void>((resolve) => c.on('reconnected', () => resolve()))
    f.drop()
    await restored
    await expect(scoped.prompt('stale')).rejects.toMatchObject({ code: -32006 })
    expect(() => scoped.onPermissionRequest(async () => ({ verdict: 'rejected' }))).toThrow()
    expect(scoped.client).toBeUndefined()
    expect(await c.journal.pending('s')).toEqual([])
    expect(f.calls.some((call) => call.method === '_agnes/v1/submit')).toBe(false)
    const ordinary = await c.session.load('s')
    await expect(ordinary.prompt('fresh')).resolves.toMatchObject({ reason: 'completed' })
  })
  it('resends pending before re-attaching, from lastApplied verbatim, and emits reconnected', async () => {
    const attaches: unknown[] = []
    let releaseRecovery!: () => void
    const recovery = new Promise<void>((resolve) => {
      releaseRecovery = resolve
    })
    let submitCalls = 0
    const f = flakyEndpoint({
      initialize: stockInit,
      '_agnes/v1/session.attach': async (p) => {
        attaches.push(p)
        if (attaches.length === 2) await recovery
        return { generation: 1, lastSeq: 0, resolvedProfileHash: null }
      },
      '_agnes/v1/submit': () => {
        submitCalls++
        // The first call is the one that was in flight when the transport dropped: it
        // never gets an answer over the dead connection, only over the resend.
        return submitCalls === 1 ? new Promise(() => {}) : { seq: 50, replayed: true }
      },
    })
    const journal = memoryJournal('cid')
    const c = client(f, { journal })
    expect(c.connectionState).toBe('idle')
    const s = await c.session.attach('s', { filter: { preview: true } })
    expect(c.connectionState).toBe('connected')
    const scope = workspaceReadScope(s)
    expect(scope).toBeTypeOf('symbol')
    const scopes: (symbol | undefined)[] = []
    const off = subscribeWorkspaceReadScope(s, () => scopes.push(workspaceReadScope(s)))
    const it = s.events({ preview: true })[Symbol.asyncIterator]()
    const p1 = it.next()
    f.notify(ev(1))
    await p1
    const p2 = it.next()
    f.notify(ev(2))
    await p2
    // lastApplied is now 2 (both rows taken by the iterator above).
    s.steer('go').catch(() => undefined)
    await flush()
    expect(await journal.pending('s')).toHaveLength(1)

    const connectionStates: string[] = []
    c.on('connectionStateChanged', (state) => connectionStates.push(String(state)))
    c.on('reconnecting', () => connectionStates.push('reconnecting'))
    const reconnected = new Promise((r) =>
      c.on('reconnected', (value) => {
        connectionStates.push('reconnected')
        r(value)
      }),
    )
    f.drop()
    expect(c.connectionState).toBe('reconnecting')
    expect(workspaceReadScope(s)).toBeUndefined()
    expect(scopes).toEqual([undefined])
    expect(connectionStates).toEqual(['reconnecting', 'reconnecting'])
    await vi.waitFor(() => expect(attaches).toHaveLength(2))
    expect(workspaceReadScope(s)).toBeUndefined()
    const joining = s.joinEventStream()
    releaseRecovery()
    await joining
    await reconnected
    expect(c.connectionState).toBe('connected')
    const fresh = workspaceReadScope(s)
    expect(fresh).toBeTypeOf('symbol')
    expect(fresh).not.toBe(scope)
    expect(scopes).toEqual([undefined, fresh])
    off()
    expect(connectionStates).toEqual(['reconnecting', 'reconnecting', 'connected', 'reconnected'])

    const order = f.calls.map((x) => x.method)
    const iSubmit = order.lastIndexOf('_agnes/v1/submit')
    const iAttach = order.lastIndexOf('_agnes/v1/session.attach')
    expect(iSubmit).toBeGreaterThan(-1)
    expect(iSubmit).toBeLessThan(iAttach)
    expect(attaches).toHaveLength(2)
    expect(attaches.at(-1)).toMatchObject({
      cursor: { fromSeq: 2, generation: 1 },
      filter: { preview: true },
    })
    expect(await journal.pending('s')).toEqual([])

    // Resumed exactly where it left off: row 2 is not replayed, row 3 is not lost.
    const p3 = it.next()
    f.notify(ev(2))
    f.notify(ev(3))
    expect((await p3).value.seq).toBe(3)
    await it.return?.()
    await c.close()
  })

  it('requires a new attach to rebind a handle that the client does not recover', async () => {
    const f = flakyEndpoint({
      initialize: stockInit,
      '_agnes/v1/session.attach': () => ({ generation: 1, lastSeq: 0, resolvedProfileHash: null }),
    })
    const c = client(f)
    const s = new Session(c, 's')
    await s.attach()
    const scope = workspaceReadScope(s)
    expect(scope).toBeTypeOf('symbol')
    const restored = new Promise((resolve) => c.on('reconnected', resolve))
    f.drop()
    await restored
    expect(s.attached).toBe(true)
    expect(workspaceReadScope(s)).toBeUndefined()
    await s.attach()
    expect(workspaceReadScope(s)).toBeTypeOf('symbol')
    expect(workspaceReadScope(s)).not.toBe(scope)
  })

  it('recovers other sessions and emits reconnected when one replay is uncertain', async () => {
    let replay = false
    const f = flakyEndpoint({
      initialize: stockInit,
      '_agnes/v1/session.attach': () => ({ generation: 1, lastSeq: 0, resolvedProfileHash: null }),
      '_agnes/v1/submit': (params) => {
        if (!replay)
          throw Object.assign(new Error('OVERLOADED'), { code: -32001, data: { code: 'OVERLOADED' } })
        return (params as { payload: { sessionId: string } }).payload.sessionId === 's'
          ? { replayed: false, status: 'uncertain' }
          : { seq: 9, replayed: true }
      },
      '_agnes/v1/submit.ack': () => ({}),
    })
    const journal = memoryJournal('cid')
    const c = client(f, { journal })
    const s = await c.session.attach('s')
    const other = await c.session.attach('other')
    await expect(s.steer('unknown')).rejects.toMatchObject({ code: -32001 })
    await expect(other.followUp('recover')).rejects.toMatchObject({ code: -32001 })
    replay = true
    const reconnected = new Promise((resolve) => c.on('reconnected', resolve))
    f.drop()
    await reconnected
    expect(await journal.pending('s')).toMatchObject([{ state: 'needs-confirmation' }])
    expect(await journal.pending('other')).toEqual([])
    expect(
      f.calls
        .filter((call) => call.method === '_agnes/v1/session.attach')
        .slice(-2)
        .map((call) => call.params),
    ).toEqual([expect.objectContaining({ sessionId: 's' }), expect.objectContaining({ sessionId: 'other' })])
    expect(c.connectionState).toBe('connected')
  })

  it('re-attaches under the new generation on GENERATION_STALE, fromSeq unchanged', async () => {
    const attaches: Array<{ cursor?: { fromSeq: number; generation: number } }> = []
    let serverGen = 1
    const f = flakyEndpoint({
      initialize: stockInit,
      '_agnes/v1/session.attach': (p) => {
        const q = p as { cursor?: { fromSeq: number; generation: number } }
        attaches.push(q)
        if (q.cursor && q.cursor.generation !== serverGen)
          throw Object.assign(new Error('GENERATION_STALE'), {
            code: -32004,
            data: { code: 'GENERATION_STALE', generation: serverGen },
          })
        return { generation: serverGen, lastSeq: 0, resolvedProfileHash: null }
      },
    })
    const c = client(f)
    const s = await c.session.attach('s')
    const it = s.events()[Symbol.asyncIterator]()
    const p = it.next()
    f.notify(ev(1))
    await p
    // lastApplied is now 1.

    const changed = new Promise((r) => c.on('generationChanged', r))
    // `generationChanged` fires synchronously as soon as the stale response is caught,
    // before the retry attach it precedes has round-tripped - wait for the whole
    // reconnect to settle before reading `attaches`, or the retry has not landed yet.
    const reconnected = new Promise((r) => c.on('reconnected', r))
    serverGen = 2
    f.drop()
    await reconnected
    expect(await changed).toEqual({ sessionId: 's', generation: 2 })
    expect(attaches.at(-1)).toMatchObject({ cursor: { fromSeq: 1, generation: 2 } })
    await it.return?.()
  })

  it('re-attaches from earliestSeq - 1 and emits gap on CURSOR_OUT_OF_RANGE', async () => {
    const attaches: unknown[] = []
    let failNext = false
    const f = flakyEndpoint({
      initialize: stockInit,
      '_agnes/v1/session.attach': (p) => {
        attaches.push(p)
        const q = p as { cursor?: { fromSeq: number } }
        if (failNext && q.cursor?.fromSeq === 1) {
          failNext = false
          throw Object.assign(new Error('CURSOR_OUT_OF_RANGE'), {
            code: -32005,
            data: { code: 'CURSOR_OUT_OF_RANGE', earliestSeq: 40 },
          })
        }
        return { generation: 1, lastSeq: 0, resolvedProfileHash: null }
      },
    })
    const c = client(f)
    const s = await c.session.attach('s')
    const it = s.events()[Symbol.asyncIterator]()
    const p = it.next()
    f.notify(ev(1))
    await p
    // lastApplied is now 1, so the recovery attach sends fromSeq: 1 and hits the trap.
    failNext = true

    const gap = new Promise((r) => c.on('gap', r))
    // Same reasoning as the GENERATION_STALE case: `gap` fires before the retry attach
    // it precedes has round-tripped.
    const reconnected = new Promise((r) => c.on('reconnected', r))
    f.drop()
    await reconnected
    expect(await gap).toEqual({ sessionId: 's', earliestSeq: 40 })
    // Exclusive convention: fromSeq 39 is what resumes exactly at row 40.
    expect(attaches.at(-1)).toMatchObject({ cursor: { fromSeq: 39, generation: 1 } })
    await it.return?.()
  })

  it.each([
    rpcError('GENERATION_STALE', { generation: 2 }),
    rpcError('CURSOR_OUT_OF_RANGE', { earliestSeq: 40 }),
  ])('disregards recovery advice superseded by a newer generation ($data.code)', async (error) => {
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    let attaches = 0
    const f = flakyEndpoint({
      initialize: stockInit,
      '_agnes/v1/session.attach': async (params) => {
        if (++attaches === 2) {
          await pending
          throw error
        }
        const cursor = (params as { cursor?: { generation: number } }).cursor
        return { generation: cursor?.generation ?? 1, lastSeq: 0, resolvedProfileHash: null }
      },
    })
    const c = client(f)
    const s = await c.session.attach('s')
    const changed = vi.fn()
    const gap = vi.fn()
    c.on('generationChanged', changed)
    c.on('gap', gap)
    const settled = Promise.allSettled([s.recover()])
    await vi.waitFor(() => expect(attaches).toBe(2))
    const notification = ev(4, 3)
    expect(validateMethod(notification.method, 'params', notification.params)).toMatchObject({ ok: true })
    s.onNotification(notification.method, notification.params)
    release()

    expect
      .soft(await settled)
      .toMatchObject([{ status: 'rejected', reason: { code: error.code, data: error.data } }])
    expect.soft(changed).not.toHaveBeenCalled()
    expect.soft(gap).not.toHaveBeenCalled()
    expect.soft(attaches).toBe(2)
    expect.soft(s.cursor()).toEqual({ fromSeq: 4, generation: 3 })
    await s.flushCursor()
    expect(await c.journal.cursor('s')).toEqual({ fromSeq: 0, generation: 3 })
  })

  it('settles an in-flight prompt via terminalQuiescence after reconnect, matched by promptTurnId', async () => {
    const f = flakyEndpoint({
      initialize: stockInit,
      '_agnes/v1/session.attach': () => ({ generation: 1, lastSeq: 0, resolvedProfileHash: null }),
      'session/prompt': () => new Promise(() => {}),
    })
    const c = client(f)
    const s = await c.session.attach('s')
    const result = s.prompt('hi')
    await flush()
    // Pins which turn this prompt() belongs to before the drop, the way a real response
    // boundary would have arrived while the request was still in flight.
    f.notify(notice({ phase: 'event', promptTurnId: '1' }))
    await flush()

    const reconnected = new Promise((r) => c.on('reconnected', r))
    f.drop()
    await reconnected

    // A terminalQuiescence for a *different* turn must not settle this one - if it did,
    // the assertion below would see lastSeq: 8, not 9.
    f.notify(
      notice({
        phase: 'terminalQuiescence',
        promptTurnId: 'other',
        turnEnd: { reason: 'completed' },
        eventSequence: 8,
      }),
    )
    await flush()
    const raw = ev(9)
    f.notify({
      ...raw,
      params: {
        ...raw.params,
        event: {
          ...raw.params.event,
          type: 'turn/end',
          origin: 'system',
          data: {
            reason: 'aborted',
            error: { code: 'TIMEOUT', message: 'deadline reached' },
            lastAssistantSeq: null,
          },
        },
        _meta: {
          [META_KEY]: {
            ...raw.params._meta[META_KEY],
            phase: 'terminalQuiescence',
            turnEnd: { reason: 'aborted' },
          },
        },
      },
    })
    expect(await result).toMatchObject({
      stopReason: 'cancelled',
      reason: 'aborted',
      lastSeq: 9,
      error: { code: 'TIMEOUT' },
    })
  })

  it('does not reconnect after a shutting_down notice, and reports closed once', async () => {
    const f = flakyEndpoint({ initialize: stockInit })
    const c = client(f)
    await c.initialize()
    f.notify({
      jsonrpc: '2.0',
      method: '_agnes/v1/daemon.notice',
      params: { kind: 'shutting_down', detail: {}, at: 't' },
    })
    await flush()
    const closed = new Promise((r) => c.on('closed', r))
    f.drop()
    await closed
    expect(c.connectionState).toBe('closed')
    await new Promise((r) => setTimeout(r, 20))
    expect(f.connects).toBe(1)
  })

  // The internal loop staying quiet (above) is only half the guarantee. A shutting_down
  // notice never sets `closing` (only an explicit close() does), so before this fix
  // initialize()/call()/notify() kept guarding on `closing` alone and happily re-ran the
  // handshake for any caller unaware the client had already gone terminal - opening a real
  // second connection behind a `closed` event that told every listener there would not be
  // one. This is the shape the bug report reproduced: daemon shutdown notice -> `closed`
  // fires -> some caller re-initializes -> connection count goes from 1 to 2.
  it('refuses a caller-initiated initialize()/call() after a shutting_down close, same as after close()', async () => {
    const f = flakyEndpoint({ initialize: stockInit })
    const c = client(f)
    await c.initialize()
    f.notify({
      jsonrpc: '2.0',
      method: '_agnes/v1/daemon.notice',
      params: { kind: 'shutting_down', detail: {}, at: 't' },
    })
    await flush()
    const closed = new Promise((r) => c.on('closed', r))
    f.drop()
    await closed

    await expect(c.initialize()).rejects.toMatchObject({ kind: 'transport-closed' })
    await expect(c.apis()).rejects.toMatchObject({ kind: 'transport-closed' })
    await expect(c.notify('session/cancel', { sessionId: 's1' })).rejects.toMatchObject({
      kind: 'transport-closed',
    })
    expect(f.connects).toBe(1)
    expect(c.isClosed).toBe(true)
  })

  it('retries with doubling backoff, capped, until the handshake succeeds', async () => {
    let armed = false
    let failuresLeft = 3
    const sleeps: number[] = []
    const f = flakyEndpoint({
      initialize: () => {
        if (armed && failuresLeft > 0) {
          failuresLeft--
          throw Object.assign(new Error('boom'), { code: -32603, data: { code: 'INTERNAL_ERROR' } })
        }
        return stockInitResult
      },
    })
    const c = client(f, {
      reconnect: { baseMs: 100, maxMs: 5000, jitter: 0, sleep: async (ms) => void sleeps.push(ms) },
    })
    await c.initialize()
    armed = true
    const reconnected = new Promise((r) => c.on('reconnected', r))
    f.drop()
    expect(await reconnected).toEqual({ attempts: 4 })
    expect(sleeps).toEqual([100, 200, 400, 800])
  })

  it('uses the server-supplied retryAfterMs verbatim on OVERLOADED, instead of doubling', async () => {
    let armed = false
    let overloadedOnce = true
    const sleeps: number[] = []
    const f = flakyEndpoint({
      initialize: () => {
        if (armed && overloadedOnce) {
          overloadedOnce = false
          throw Object.assign(new Error('OVERLOADED'), {
            code: -32001,
            data: { code: 'OVERLOADED', retryAfterMs: 250 },
          })
        }
        return stockInitResult
      },
    })
    const c = client(f, {
      reconnect: { baseMs: 100, maxMs: 5000, jitter: 0, sleep: async (ms) => void sleeps.push(ms) },
    })
    await c.initialize()
    armed = true
    const reconnected = new Promise((r) => c.on('reconnected', r))
    f.drop()
    await reconnected
    // Plain doubling would have slept 200ms second; the server's own number wins instead.
    expect(sleeps).toEqual([100, 250])
  })
})

it('checks a recovered prompt against the second daemon capabilities', async () => {
  const { rpcError } = await import('@agnes/protocol')
  const { promptWithPolicy } = await import('../src/prompt-policy.js')
  let inits = 0,
    prompts = 0
  const f = flakyEndpoint({
    initialize: () => ({
      ...stockInitResult,
      agentCapabilities: { _meta: { [META_KEY]: { turnTimeLimit: true, hardTimeLimit: ++inits === 1 } } },
    }),
    'session/new': () => ({ sessionId: 's' }),
    'session/load': () => ({}),
    'session/prompt': () => {
      if (++prompts === 1) throw rpcError('SESSION_NOT_FOUND', { sessionId: 's' })
      return { stopReason: 'end_turn' }
    },
  })
  const c = client(f),
    s = await c.session.new({ cwd: '/w' })
  const orig = c.restoreSession.bind(c)
  c.restoreSession = async (...args) => {
    const reconnected = new Promise((r) => c.on('reconnected', r))
    f.drop()
    await reconnected
    return orig(...args)
  }
  const result = await promptWithPolicy(s, 'timed mock prompt', {
    timeLimitMs: 500,
    hardTimeLimit: true,
  }).then(
    (x) => x,
    (e) => String(e),
  )
  expect(String(result)).toContain('hard turn deadlines')
  expect(prompts).toBe(1)
})
it('preserves per-turn policies through a value-preserving prompt decorator', async () => {
  const { promptWithPolicy } = await import('../src/prompt-policy.js')
  const f = flakyEndpoint({
    initialize: () => ({
      ...stockInitResult,
      agentCapabilities: {
        _meta: { [META_KEY]: { turnTimeLimit: true, hardTimeLimit: true, unattendedRefusal: true } },
      },
    }),
    'session/new': () => ({ sessionId: 's' }),
    'session/prompt': () => ({ stopReason: 'end_turn' }),
  })
  const s = await client(f).session.new({ cwd: '/w' })
  const decorated: Pick<typeof s, 'prompt'> = {
    prompt: (input, opts) =>
      s.prompt(input, {
        ...opts,
        ...(opts?.references ? { references: [...opts.references] } : { references: [] }),
      }),
  }
  await promptWithPolicy(decorated, 'clocked mock prompt', {
    hardTimeLimit: true,
    timeLimitMs: 500,
    unattendedApproval: 'refuse',
    wrapUpOnMaxSteps: false,
  })
  const wire = f.calls.find((x) => x.method === 'session/prompt')?.params
  expect(wire).toMatchObject({
    _meta: {
      [META_KEY]: {
        hardTimeLimit: true,
        unattendedApproval: 'refuse',
        unattended: true,
        wrapUpOnMaxSteps: false,
      },
    },
  })
})
