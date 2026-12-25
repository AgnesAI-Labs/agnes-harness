import { META_KEY, rpcError, UI_PROJECTION_RESYNC_REQUIRED } from '@agnes/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { localAuth } from '../src/auth.js'
import { createClient } from '../src/client.js'
import { ProtocolViolation } from '../src/errors.js'
import { memoryJournal } from '../src/journal.js'
import { Session } from '../src/session.js'
import { waitForUIHistoryDrain, waitForUIOpeningDrain, waitForUIPatchDrain } from '../src/session-reads.js'
import type { JsonRpcRequest } from '../src/transport/types.js'
import { fakeEndpoint, flush, type Handler } from './helpers/fake-endpoint.js'

const providers = { local: () => localAuth() }
const init: Handler = fakeEndpoint({}).initialize
const openingMethod = '_agnes/v1/session.projectUIOpening'
const historyMethod = '_agnes/v1/session.projectUIHistory'
const patchMethod = '_agnes/v1/session.projectUIPatch'
const cancelMethod = '_agnes/v1/session.read.cancel'
const attachMethod = '_agnes/v1/session.attach'
const emptyOpening = (sessionId: string, upto = 0) => ({
  timeline: { sessionId, upto, generation: 2, opState: null, nodes: [], turns: [] },
  history: { hasEarlier: false as const, startIndex: 0, totalNodes: 0 },
})

const clients: ReturnType<typeof createClient>[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const client of clients.splice(0)) await client.close()
})

const user = (id: string, seq: number, text = '') => ({
  kind: 'user' as const,
  id,
  seq,
  content: text ? [{ type: 'text' as const, text }] : [],
})

const historyPage = {
  sessionId: 's',
  generation: 2,
  cut: 9,
  nodes: [user('u1', 1)],
  turns: [],
  hasEarlier: false as const,
  startIndex: 0,
  totalNodes: 9,
}

const patchUpdate = {
  kind: 'patch',
  patch: { sessionId: 's', generation: 2, from: 7, upto: 9, opState: null, changes: [], turnChanges: [] },
}
const cancellableReads = [
  {
    method: historyMethod,
    others: [openingMethod, patchMethod],
    result: historyPage,
    params: { sessionId: 's', cursor: 'opaque.+/_=', limit: 25, maxBytes: 65_536 },
    read(session: Session, signal?: AbortSignal) {
      const pending = session.projectUIHistory(
        'opaque.+/_=',
        { limit: 25, maxBytes: 65_536 },
        signal ? { signal } : undefined,
      )
      return { pending, drain: () => waitForUIHistoryDrain(pending) }
    },
  },
  {
    method: patchMethod,
    others: [openingMethod, historyMethod],
    result: patchUpdate,
    params: { sessionId: 's', after: 7, upto: 9, surface: 'web' },
    read(session: Session, signal?: AbortSignal) {
      const pending = session.projectUIPatch(7, 9, { surface: 'web' }, signal ? { signal } : undefined)
      return { pending, drain: () => waitForUIPatchDrain(pending) }
    },
  },
]

function harness(methods: Record<string, Handler>, advertised?: string[], timeoutMs?: number) {
  const f = fakeEndpoint({
    initialize: advertised
      ? () => ({
          protocolVersion: 1,
          agentCapabilities: { _meta: { [META_KEY]: { sessionReadCancellation: advertised } } },
        })
      : init,
    '_agnes/v1/session.attach': () => ({ generation: 2, lastSeq: 9, resolvedProfileHash: null }),
    ...methods,
  })
  const frames: JsonRpcRequest[] = []
  const client = createClient({
    transport: {
      kind: 'inproc',
      endpoint: {
        ...f.endpoint,
        handle(message) {
          if ('method' in message && 'id' in message) frames.push(message)
          return f.endpoint.handle(message)
        },
      },
    },
    journal: memoryJournal(),
    authProviders: providers,
    ...(timeoutMs === undefined ? {} : { timeouts: { request: timeoutMs } }),
  })
  clients.push(client)
  return { client, f, frames, session: (id = 's') => client.session.attach(id) }
}

describe('UI projection reads in the SDK', () => {
  it('waits for the pending initial TUI subscription and cancels only the caller that aborts', async () => {
    let releaseAttach!: () => void
    const attaching = new Promise<void>((resolve) => {
      releaseAttach = resolve
    })
    const { client, f } = harness(
      {
        'session/new': () => ({ sessionId: 's' }),
        [attachMethod]: async () => {
          await attaching
          return { generation: 2, lastSeq: 9, resolvedProfileHash: null }
        },
        [openingMethod]: () => emptyOpening('s'),
      },
      ['session.projectUIOpening'],
    )
    const s = await client.session.new({ cwd: '/tmp' })
    const events = s.events({ cursor: { fromSeq: 7, generation: 2 }, preview: true })[Symbol.asyncIterator]()
    const controller = new AbortController()
    const reason = new Error('caller cancelled')
    const cancelled = s.projectUIOpening({ surface: 'tui', maxNodes: 1 }, { signal: controller.signal })
    const live = s.projectUIOpening({ surface: 'tui', maxNodes: 2 })
    const drain = waitForUIOpeningDrain(cancelled)
    try {
      await expect(s.projectUIOpening({ surface: 'web' })).resolves.toEqual(emptyOpening('s'))
      expect(f.calls.filter(({ method }) => method === openingMethod)).toEqual([
        { method: openingMethod, params: { sessionId: 's', surface: 'web' } },
      ])
      controller.abort(reason)
      await expect(cancelled).rejects.toBe(reason)
      expect(drain).toBeDefined()
      await drain
      expect(s.attached).toBe(false)
      releaseAttach()
      await expect(live).resolves.toEqual(emptyOpening('s'))
      expect(f.calls.filter(({ method }) => method === attachMethod)).toEqual([
        {
          method: attachMethod,
          params: {
            sessionId: 's',
            cursor: { fromSeq: 7, generation: 2 },
            filter: { acpUpdates: false, preview: true },
          },
        },
      ])
      expect(f.calls.filter(({ method }) => method === openingMethod)).toEqual([
        { method: openingMethod, params: { sessionId: 's', surface: 'web' } },
        { method: openingMethod, params: { sessionId: 's', surface: 'tui', maxNodes: 2 } },
      ])
      expect(f.calls.some(({ method }) => method === cancelMethod)).toBe(false)
    } finally {
      releaseAttach()
      await events.return?.()
      await Promise.allSettled([cancelled, live])
    }
  })

  it.each(['detach', 'replacement', 'generation change'] as const)(
    'rejects an opening bound to the first attach after %s',
    async (change) => {
      let releaseAttach!: () => void
      const attaching = new Promise<void>((resolve) => {
        releaseAttach = resolve
      })
      const generation = change === 'generation change' ? 3 : 2
      const opening = emptyOpening('s')
      opening.timeline.generation = generation
      const { client, f } = harness({
        'session/new': () => ({ sessionId: 's' }),
        '_agnes/v1/session.detach': () => ({}),
        [attachMethod]: async () => {
          await attaching
          return { generation, lastSeq: 9, resolvedProfileHash: null }
        },
        [openingMethod]: () => opening,
      })
      const s = await client.session.new({ cwd: '/tmp' })
      const initial = s.attach({ cursor: { fromSeq: 7, generation: 2 }, filter: { preview: true } })
      const settled = Promise.allSettled([initial])
      await flush()
      const old = s.projectUIOpening({ surface: 'tui' })
      const rejected = expect(old).rejects.toMatchObject({ kind: 'transport-closed' })
      try {
        if (change === 'detach') await s.detach()
        const next = change === 'replacement' ? s.attach({ filter: { lanes: ['main'] } }) : undefined
        if (change !== 'generation change') await rejected
        releaseAttach()
        await Promise.all([settled, next, rejected])
        expect(f.calls.filter(({ method }) => method === openingMethod)).toEqual([])
        await expect(s.projectUIOpening({ surface: 'tui' })).resolves.toEqual(opening)
        expect(f.calls.filter(({ method }) => method === openingMethod)).toHaveLength(1)
      } finally {
        releaseAttach()
        await Promise.allSettled([old, settled])
      }
    },
  )

  it('rejects a dispatched opening when its initial event consumer returns, while the RPC drains', async () => {
    let releaseOpening!: () => void
    const opening = new Promise<ReturnType<typeof emptyOpening>>((resolve) => {
      releaseOpening = () => resolve(emptyOpening('s'))
    })
    const { client, f } = harness({
      'session/new': () => ({ sessionId: 's' }),
      [openingMethod]: () => opening,
    })
    const s = await client.session.new({ cwd: '/tmp' })
    const events = s.events({ cursor: { fromSeq: 7, generation: 2 }, preview: true })[Symbol.asyncIterator]()
    const old = s.projectUIOpening({ surface: 'tui' })
    const rejected = expect(old).rejects.toMatchObject({ kind: 'transport-closed' })
    let drained = false
    const drain = waitForUIOpeningDrain(old)?.then(() => {
      drained = true
    })
    try {
      await vi.waitFor(() => expect(f.calls.some(({ method }) => method === openingMethod)).toBe(true))
      await events.return?.()
      await rejected
      expect(drained).toBe(false)
      expect(s.attached).toBe(true)
      releaseOpening()
      expect(drain).toBeDefined()
      await drain
    } finally {
      releaseOpening()
      await events.return?.()
      await Promise.allSettled([old])
    }
  })

  it('keeps the legacy full projectUI call unchanged', async () => {
    const timeline = {
      sessionId: 's',
      upto: 9,
      generation: 2,
      opState: null,
      nodes: [user('u9', 9)],
      turns: [],
    }
    const { f, session } = harness({ '_agnes/v1/session.projectUI': () => timeline })

    await expect((await session()).projectUI(9, { surface: 'web' })).resolves.toEqual(timeline)
    expect(f.calls.at(-1)).toEqual({
      method: '_agnes/v1/session.projectUI',
      params: { sessionId: 's', upto: 9, surface: 'web' },
    })
  })

  it('passes bounded opening options and preserves the opaque cursor byte-for-byte', async () => {
    const cursor = 'opaque.+/_=-do-not-interpret'
    const opening = {
      timeline: {
        sessionId: 's',
        upto: 9,
        generation: 2,
        opState: null,
        nodes: [user('u9', 9)],
        turns: [],
      },
      history: { hasEarlier: true as const, cursor, startIndex: 8, totalNodes: 9 },
    }
    const { f, session } = harness({ '_agnes/v1/session.projectUIOpening': () => opening })

    await expect(
      (await session()).projectUIOpening({ surface: 'tui', maxNodes: 12, maxBytes: 32_768 }),
    ).resolves.toEqual(opening)
    expect(f.calls.at(-1)).toEqual({
      method: '_agnes/v1/session.projectUIOpening',
      params: { sessionId: 's', surface: 'tui', maxNodes: 12, maxBytes: 32_768 },
    })
  })

  it('uses protocol defaults by omitting optional opening fields', async () => {
    const opening = {
      timeline: { sessionId: 's', upto: 0, generation: 2, opState: null, nodes: [], turns: [] },
      history: { hasEarlier: false as const, startIndex: 0, totalNodes: 0 },
    }
    const { f, session } = harness({ '_agnes/v1/session.projectUIOpening': () => opening })

    await (await session()).projectUIOpening()
    expect(f.calls.at(-1)).toEqual({
      method: '_agnes/v1/session.projectUIOpening',
      params: { sessionId: 's' },
    })
  })

  it('cancels only the matching opening frame and leaves other openings independent', async () => {
    const cancelled = rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLED' })
    const resolvers = new Map<number, (result: unknown) => void>()
    const { session, frames } = harness(
      {
        [openingMethod]: (params) =>
          new Promise((resolve) => resolvers.set((params as { maxNodes: number }).maxNodes, resolve)),
        [cancelMethod]: () => ({}),
      },
      ['session.workspace.browse', 'session.projectUIOpening'],
    )
    const s = await session()
    const controller = new AbortController()
    const reason = new Error('view stopped')
    const old = s.projectUIOpening({ maxNodes: 12 }, { signal: controller.signal })
    const oldResult = old.catch((error: unknown) => error)
    const fresh = s.projectUIOpening({ maxNodes: 13 })
    void fresh.catch(() => undefined)
    await flush()
    const opened = frames.filter(({ method }) => method === openingMethod)
    expect(opened.map(({ params, _meta }) => ({ params, _meta }))).toEqual([
      {
        params: { sessionId: 's', maxNodes: 12 },
        _meta: { [META_KEY]: { readRequestId: expect.any(String) } },
      },
      { params: { sessionId: 's', maxNodes: 13 }, _meta: undefined },
    ])
    resolvers.get(13)?.(emptyOpening('s', 2))
    await expect(fresh).resolves.toEqual(emptyOpening('s', 2))
    controller.abort(reason)
    await expect(oldResult).resolves.toBe(reason)
    let drained = false
    const drain = waitForUIOpeningDrain(old)?.then(() => {
      drained = true
    })
    await flush()
    const { readRequestId } = (opened[0]?._meta?.[META_KEY] ?? {}) as { readRequestId?: string }
    expect(frames.filter(({ method }) => method === cancelMethod).map(({ params }) => params)).toEqual([
      { sessionId: 's', requestId: readRequestId },
    ])
    expect(drained).toBe(false)
    resolvers.get(12)?.(Promise.reject(cancelled))
    await drain
    expect(drained).toBe(true)
  })

  it('stops waiting on legacy A without sending new A until its original reply, while B stays independent', async () => {
    const resolvers = new Map<number, (result: unknown) => void>()
    const { session, frames } = harness(
      {
        [openingMethod]: (params) =>
          new Promise((resolve) => resolvers.set((params as { maxNodes: number }).maxNodes, resolve)),
      },
      ['session.workspace.browse', 'session.workspace.changes'],
    )
    const a = await session('a')
    const b = await session('b')
    const oldController = new AbortController()
    const queuedController = new AbortController()
    const reason = new Error('selection changed')
    const read = (session: typeof a, maxNodes: number, controller = new AbortController()) =>
      session.projectUIOpening({ maxNodes }, { signal: controller.signal })
    const old = read(a, 12, oldController).catch((error: unknown) => error)
    await flush()
    oldController.abort(reason)
    const other = read(b, 13)
    const queued = read(a, 14, queuedController).catch((error: unknown) => error)
    const fresh = read(a, 15)
    void other.catch(() => undefined)
    void fresh.catch(() => undefined)
    await flush()
    expect([...resolvers.keys()]).toEqual([12, 13])
    await expect(old).resolves.toBe(reason)
    queuedController.abort(reason)
    await expect(queued).resolves.toBe(reason)
    expect([...resolvers.keys()]).toEqual([12, 13])
    resolvers.get(13)?.(emptyOpening('b'))
    await expect(other).resolves.toEqual(emptyOpening('b'))
    resolvers.get(12)?.(Promise.reject(rpcError('CAPABILITY_DENIED')))
    await flush()
    expect([...resolvers.keys()]).toEqual([12, 13, 15])
    resolvers.get(15)?.(emptyOpening('a'))
    await expect(fresh).resolves.toEqual(emptyOpening('a'))
    expect(frames.filter(({ method }) => method === cancelMethod)).toEqual([])
    expect(frames.filter(({ method }) => method === openingMethod).map(({ _meta }) => _meta)).toEqual([
      undefined,
      undefined,
      undefined,
    ])
  })

  it.each([false, true])(
    'bounds an unanswered legacy opening after dispatch (aborted: %s)',
    async (aborted) => {
      const resolvers = new Map<number, (result: unknown) => void>()
      const { session } = harness(
        {
          [openingMethod]: (params) =>
            new Promise((resolve) => resolvers.set((params as { maxNodes: number }).maxNodes, resolve)),
        },
        undefined,
        100,
      )
      const s = await session()
      const reason = new Error('already stopped')
      await expect(s.projectUIOpening({ maxNodes: 10 }, { signal: AbortSignal.abort(reason) })).rejects.toBe(
        reason,
      )
      vi.useFakeTimers()
      const controller = new AbortController()
      const old = s.projectUIOpening({ maxNodes: 11 }, { signal: controller.signal })
      const failed = aborted
        ? expect(old).rejects.toBe(reason)
        : expect(old).rejects.toMatchObject({ kind: 'request-timeout', method: openingMethod })
      await flush()
      const fresh = s.projectUIOpening({ maxNodes: 12 })
      void fresh.catch(() => undefined)
      if (aborted) {
        controller.abort(reason)
        await failed
      }
      await flush()
      expect([...resolvers.keys()]).toEqual([11])
      await vi.advanceTimersByTimeAsync(101)
      await Promise.all([failed, waitForUIOpeningDrain(old)])
      await flush()
      expect([...resolvers.keys()]).toEqual([11, 12])
      resolvers.get(12)?.(emptyOpening('s', 2))
      await expect(fresh).resolves.toEqual(emptyOpening('s', 2))
    },
  )

  it('passes only the opaque history cursor and page budgets', async () => {
    const { frames, session } = harness({ [historyMethod]: () => historyPage }, ['session.projectUIHistory'])

    await expect(
      (await session()).projectUIHistory('opaque.+/_=', { limit: 25, maxBytes: 65_536 }),
    ).resolves.toEqual(historyPage)
    expect(frames.at(-1)).toEqual({
      jsonrpc: '2.0',
      id: expect.any(Number),
      method: historyMethod,
      params: { sessionId: 's', cursor: 'opaque.+/_=', limit: 25, maxBytes: 65_536 },
    })
  })

  it.each(
    cancellableReads.flatMap((readCase) =>
      [false, true].flatMap((supported) =>
        [false, true].map((otherSupported) => ({ ...readCase, supported, otherSupported })),
      ),
    ),
  )(
    '$method cancels only its own frames with support=$supported and other method support=$otherSupported',
    async ({ method, others, result, params, read, supported, otherSupported }) => {
      const advertised = ['session.workspace.browse']
      if (supported) advertised.push(method.slice('_agnes/v1/'.length))
      if (otherSupported) advertised.push(...others.map((name) => name.slice('_agnes/v1/'.length)))
      const replies: ((result: unknown) => void)[] = []
      const { session, frames } = harness(
        {
          [method]: () => new Promise((resolve) => replies.push(resolve)),
          [cancelMethod]: () => ({}),
        },
        advertised,
      )
      const s = await session()
      const controller = new AbortController()
      const reason = new Error('view stopped')
      const old = read(s, controller.signal)
      const aborted = old.pending.catch((error: unknown) => error)
      await flush()
      const parallel = read(s).pending
      void parallel.catch(() => undefined)
      await flush()

      const requests = () => frames.filter(({ method: name }) => name === method)
      const frame = {
        jsonrpc: '2.0',
        id: expect.any(Number),
        method,
        params,
      }
      expect(requests()).toEqual([
        {
          ...frame,
          ...(supported ? { _meta: { [META_KEY]: { readRequestId: expect.any(String) } } } : {}),
        },
        frame,
      ])
      const { readRequestId } = (requests()[0]?._meta?.[META_KEY] ?? {}) as { readRequestId?: string }
      controller.abort(reason)
      await expect(aborted).resolves.toBe(reason)
      let drained = false
      const drain = old.drain()?.then(() => {
        drained = true
      })
      await flush()
      expect(frames.filter(({ method }) => method === cancelMethod)).toEqual(
        supported
          ? [
              {
                jsonrpc: '2.0',
                id: expect.any(Number),
                method: cancelMethod,
                params: { sessionId: 's', requestId: readRequestId },
              },
            ]
          : [],
      )
      replies[1]?.(result)
      await expect(parallel).resolves.toEqual(result)
      expect(drained).toBe(false)
      replies[0]?.(
        supported
          ? Promise.reject(rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLED' }))
          : result,
      )
      await drain
      expect(drained).toBe(true)

      const rereadController = new AbortController()
      const reread = read(s, rereadController.signal).pending
      void reread.catch(() => undefined)
      await flush()
      expect(requests().at(-1)?.params).toEqual(frame.params)
      const rereadMeta = requests().at(-1)?._meta
      if (supported) {
        expect(rereadMeta).toEqual({ [META_KEY]: { readRequestId: expect.any(String) } })
        expect(rereadMeta).not.toEqual(requests()[0]?._meta)
      } else expect(rereadMeta).toBeUndefined()
      replies[2]?.(result)
      await expect(reread).resolves.toEqual(result)
      rereadController.abort(reason)
      await flush()
      expect(frames.filter(({ method }) => method === cancelMethod)).toHaveLength(supported ? 1 : 0)
    },
  )

  it.each(cancellableReads)(
    '$method cancels before dispatch and validates the next request',
    async ({ method, result, read }) => {
      let initialize!: (result: unknown) => void
      const { client, frames } = harness({
        initialize: () =>
          new Promise((resolve) => {
            initialize = resolve
          }),
        [method]: () => result,
      })
      const s = new Session(client, 's')
      const reason = new Error('selection changed')
      await expect(read(s, AbortSignal.abort(reason)).pending).rejects.toBe(reason)
      const controller = new AbortController()
      const aborted = expect(read(s, controller.signal).pending).rejects.toBe(reason)
      await flush()
      controller.abort(reason)
      await aborted
      initialize({ protocolVersion: 1, agentCapabilities: {} })
      const signal = new AbortController().signal
      const invalid =
        method === historyMethod
          ? s.projectUIHistory('opaque', { limit: 0 }, { signal })
          : s.projectUIPatch(-1, undefined, {}, { signal })
      await expect(invalid).rejects.toBeInstanceOf(ProtocolViolation)

      const beforeSend = new AbortController()
      const prepared = read(s, beforeSend.signal)
      queueMicrotask(() => beforeSend.abort(reason))
      await expect(prepared.pending).rejects.toBe(reason)
      await prepared.drain()
      expect(frames.filter((frame) => [method, cancelMethod].includes(frame.method))).toEqual([])
      await expect(read(s, signal).pending).resolves.toEqual(result)
    },
  )

  it.each(
    cancellableReads.flatMap((readCase) =>
      [false, true].flatMap((aborted) =>
        [false, true].map((negotiated) => ({ ...readCase, aborted, negotiated })),
      ),
    ),
  )(
    'drains unanswered $method at the RPC deadline (aborted=$aborted, negotiated=$negotiated)',
    async ({ method, result, params, read, aborted, negotiated }) => {
      let reply!: (result: unknown) => void
      const { session, frames } = harness(
        {
          [method]: () =>
            new Promise((resolve) => {
              reply = resolve
            }),
          [cancelMethod]: () => ({}),
        },
        negotiated ? ['session.workspace.browse', method.slice('_agnes/v1/'.length)] : undefined,
        100,
      )
      const s = await session()
      vi.useFakeTimers()
      const controller = new AbortController()
      const reason = new Error('view stopped')
      const flight = read(s, controller.signal)
      const failure = flight.pending.catch((error: unknown) => error)
      let drained = false
      const drain = flight.drain()?.then(() => {
        drained = true
      })
      await flush()
      await vi.advanceTimersByTimeAsync(40)
      if (aborted) {
        controller.abort(reason)
        await expect(failure).resolves.toBe(reason)
      }
      await vi.advanceTimersByTimeAsync(59)
      expect(drained).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      if (!aborted) await expect(failure).resolves.toMatchObject({ kind: 'request-timeout', method })
      await drain
      expect(drained).toBe(true)
      controller.abort(reason)
      reply(result)
      await flush()
      const requests = frames.filter(({ method: name }) => name === method)
      expect(requests.map(({ params }) => params)).toEqual([params])
      const { readRequestId } = (requests[0]?._meta?.[META_KEY] ?? {}) as { readRequestId?: string }
      expect(frames.filter(({ method }) => method === cancelMethod).map(({ params }) => params)).toEqual(
        negotiated ? [{ sessionId: 's', requestId: readRequestId }] : [],
      )
    },
  )

  it.each([
    { method: openingMethod, result: emptyOpening('s') },
    { method: historyMethod, result: historyPage },
    { method: patchMethod, result: patchUpdate },
  ])(
    'keeps $method available to a read-only scoped session and surfaces refusals without retry',
    async ({ method, result }) => {
      let refusal: ReturnType<typeof rpcError> | undefined
      const { client, frames } = harness(
        {
          [method]: () => {
            if (refusal) throw refusal
            return result
          },
          'session/load': () => ({}),
          '_agnes/v1/session.resumePermission': () => ({ receipt: '00000000-0000-4000-8000-000000000001' }),
        },
        ['session.workspace.browse', method.slice('_agnes/v1/'.length)],
      )
      const scoped = await client.session.load('s', { permission: 'read-only' })
      const options = { signal: new AbortController().signal }
      const read = () =>
        method === openingMethod
          ? scoped.projectUIOpening({}, options)
          : method === historyMethod
            ? scoped.projectUIHistory('opaque', {}, options)
            : scoped.projectUIPatch(7, undefined, {}, options)
      await expect(read()).resolves.toEqual(result)

      refusal = rpcError('CAPABILITY_DENIED')
      await expect(read()).rejects.toMatchObject({
        data: { code: 'CAPABILITY_DENIED' },
      })

      refusal = rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' })
      await expect(read()).rejects.toMatchObject({
        data: { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' },
      })
      expect(frames.filter((frame) => frame.method === method).map(({ _meta }) => _meta)).toEqual(
        Array.from({ length: 3 }, () => ({ [META_KEY]: { readRequestId: expect.any(String) } })),
      )
    },
  )

  it('rejects out-of-contract input before sending the projection request', async () => {
    const { f, session } = harness({
      '_agnes/v1/session.projectUIOpening': () => {
        throw new Error('must not be called')
      },
    })
    const s = await session()

    await expect(
      s.projectUIOpening({ maxNodes: 0 }, { signal: new AbortController().signal }),
    ).rejects.toBeInstanceOf(ProtocolViolation)
    expect(f.calls.some((call) => call.method === '_agnes/v1/session.projectUIOpening')).toBe(false)
  })

  it('rejects structurally invalid server output through the method schema', async () => {
    const { session } = harness({
      '_agnes/v1/session.projectUIOpening': () => ({
        timeline: { sessionId: 's', upto: 9, generation: 2, opState: null, nodes: [], turns: [] },
        history: { hasEarlier: true, startIndex: 1, totalNodes: 1 },
      }),
    })

    await expect((await session()).projectUIOpening()).rejects.toBeInstanceOf(ProtocolViolation)
  })

  it('rejects schema-valid opening coordinates and session identity that cannot describe the tail window', async () => {
    const wrongCoordinates = harness({
      '_agnes/v1/session.projectUIOpening': () => ({
        timeline: {
          sessionId: 's',
          upto: 9,
          generation: 2,
          opState: null,
          nodes: [user('u9', 9)],
          turns: [],
        },
        history: { hasEarlier: true, cursor: 'c', startIndex: 8, totalNodes: 10 },
      }),
    })
    await expect(
      (await wrongCoordinates.session()).projectUIOpening({}, { signal: new AbortController().signal }),
    ).rejects.toThrow(/opening window coordinates mismatch/)

    const wrongSession = harness({
      '_agnes/v1/session.projectUIOpening': () => ({
        timeline: { sessionId: 'other', upto: 0, generation: 2, opState: null, nodes: [], turns: [] },
        history: { hasEarlier: false, startIndex: 0, totalNodes: 0 },
      }),
    })
    await expect((await wrongSession.session()).projectUIOpening()).rejects.toThrow(
      /opening session mismatch/,
    )
  })

  it('rejects pages that exceed caller limits, byte budgets, or global coordinates', async () => {
    const tooMany = harness({
      '_agnes/v1/session.projectUIHistory': () => ({
        sessionId: 's',
        generation: 2,
        cut: 9,
        nodes: [user('u1', 1), user('u2', 2)],
        turns: [],
        hasEarlier: false,
        startIndex: 0,
        totalNodes: 9,
      }),
    })
    await expect((await tooMany.session()).projectUIHistory('c', { limit: 1 })).rejects.toThrow(
      /history node limit exceeded/,
    )

    const badCoordinates = harness({
      '_agnes/v1/session.projectUIHistory': () => ({
        sessionId: 's',
        generation: 2,
        cut: 9,
        nodes: [user('u9', 9)],
        turns: [],
        hasEarlier: true,
        cursor: 'older',
        startIndex: 9,
        totalNodes: 9,
      }),
    })
    await expect((await badCoordinates.session()).projectUIHistory('c')).rejects.toThrow(
      /history page coordinates mismatch/,
    )

    const tooLarge = harness({
      '_agnes/v1/session.projectUIHistory': () => ({
        sessionId: 's',
        generation: 2,
        cut: 9,
        nodes: [user('u1', 1, 'x'.repeat(17_000))],
        turns: [],
        hasEarlier: false,
        startIndex: 0,
        totalNodes: 9,
      }),
    })
    await expect((await tooLarge.session()).projectUIHistory('c', { maxBytes: 16_384 })).rejects.toThrow(
      /history byte limit exceeded/,
    )
  })

  it('preserves resync and cursor errors for the TUI state machine instead of guessing a replacement', async () => {
    const resync = harness(
      {
        [patchMethod]: () =>
          Promise.reject(rpcError('INTERNAL_ERROR', { code: UI_PROJECTION_RESYNC_REQUIRED })),
      },
      ['session.workspace.browse', 'session.projectUIPatch'],
    )
    const session = await resync.session()
    for (const signal of [undefined, new AbortController().signal]) {
      await expect(
        session.projectUIPatch(9, undefined, {}, signal ? { signal } : undefined),
      ).rejects.toMatchObject({
        code: -32603,
        data: { code: UI_PROJECTION_RESYNC_REQUIRED },
      })
    }
    expect(resync.f.calls.slice(-2)).toEqual(
      Array.from({ length: 2 }, () => ({ method: patchMethod, params: { sessionId: 's', after: 9 } })),
    )

    const stale = harness({
      '_agnes/v1/session.projectUIHistory': () =>
        Promise.reject(rpcError('GENERATION_STALE', { generation: 3 })),
    })
    await expect((await stale.session()).projectUIHistory('opaque')).rejects.toMatchObject({
      code: -32004,
      data: { code: 'GENERATION_STALE', generation: 3 },
    })
  })
})
