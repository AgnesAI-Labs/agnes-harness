import {
  META_KEY,
  rpcError,
  type SessionWorkspaceListBatchParams,
  type SessionWorkspaceListBatchResult,
  type SessionWorkspaceListResult,
} from '@agnes/protocol'
import { workspaceListBatch, workspaceReadScope } from '@agnes/sdk/workspace-read-scope'
import { afterEach, expect, it } from 'vitest'
import { localAuth } from '../src/auth.js'
import { type CreateClientOptions, createClient } from '../src/client.js'
import { ProtocolViolation, RequestTimeout, TransportClosed } from '../src/errors.js'
import { memoryJournal } from '../src/journal.js'
import { Session } from '../src/session.js'
import type { JsonRpcMessage, JsonRpcRequest } from '../src/transport/types.js'
import { fakeEndpoint, flush, type Handler } from './helpers/fake-endpoint.js'
import { flakyEndpoint } from './helpers/flaky-endpoint.js'

const method = '_agnes/v1/session.workspace.listBatch'
const list = '_agnes/v1/session.workspace.list'
const cancel = '_agnes/v1/session.read.cancel'
const attach = '_agnes/v1/session.attach'
const cancellation = ['session.workspace.list']
const cancelled = 'SESSION_READ_CANCELLED'

function offer(workspaceListBatch: unknown = true, sessionReadCancellation = [...cancellation]) {
  return {
    protocolVersion: 1,
    agentCapabilities: { _meta: { [META_KEY]: { workspaceListBatch, sessionReadCancellation } } },
  }
}

function listing(path: string): SessionWorkspaceListResult {
  return {
    path,
    observedAt: '2026-01-01T00:00:00Z',
    revision: 'directory',
    gitStatus: 'unavailable',
    truncated: false,
    entries: [],
  }
}

function batchReply(params: unknown): SessionWorkspaceListBatchResult {
  const { items } = params as SessionWorkspaceListBatchParams
  return { items: items.map(({ path }, index) => ({ index, result: listing(path) })) }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const clients: ReturnType<typeof createClient>[] = []
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close()
})

function makeClient(transport: CreateClientOptions['transport'], options?: Partial<CreateClientOptions>) {
  const client = createClient({
    transport,
    journal: memoryJournal(),
    authProviders: { local: () => localAuth() },
    ...options,
  })
  clients.push(client)
  return client
}

function setup(
  handlers: Record<string, Handler> = {},
  options?: Partial<CreateClientOptions>,
  beforeSend?: (message: JsonRpcMessage) => JsonRpcMessage,
) {
  const endpoint = fakeEndpoint({
    initialize: () => offer(),
    [attach]: () => ({ generation: 1, lastSeq: 0, resolvedProfileHash: null }),
    '_agnes/v1/session.detach': () => ({}),
    [method]: batchReply,
    [list]: (params) => listing((params as { path: string }).path),
    [cancel]: () => ({}),
    ...handlers,
  })
  const frames: JsonRpcRequest[] = []
  const client = makeClient(
    {
      kind: 'inproc',
      endpoint: {
        ...endpoint.endpoint,
        ...(beforeSend && { beforeSend }),
        handle(message) {
          if ('method' in message && 'id' in message && [method, list, cancel].includes(message.method))
            frames.push(message)
          return endpoint.endpoint.handle(message)
        },
      },
    },
    options,
  )
  return { client, frames, calls: endpoint.calls }
}

const input = (path: string, signal = new AbortController().signal) => ({ path, signal })

it.each([
  ['legacy', undefined, cancellation],
  ['nonboolean', 'true', cancellation],
  ['no list cancellation', true, ['session.workspace.listBatch', 'session.workspace.read']],
] as const)('reports unsupported before dispatch for a %s offer', async (_name, flag, methods) => {
  const metadata = {
    ...(flag === undefined ? {} : { workspaceListBatch: flag }),
    sessionReadCancellation: [...methods],
  }
  const handshake = { protocolVersion: 1, agentCapabilities: { _meta: { [META_KEY]: metadata } } }
  const { client, frames } = setup({ initialize: () => handshake })
  const session = await client.session.attach('s')
  Object.assign(metadata, { workspaceListBatch: true, sessionReadCancellation: cancellation })
  await expect(workspaceListBatch(session, workspaceReadScope(session), [input('src')])).resolves.toEqual({
    supported: false,
  })
  expect(frames).toEqual([])
  await expect(session.workspaceList('src')).resolves.toEqual(listing('src'))
  expect(frames.map(({ method }) => method)).toEqual([list])
})

const ordinaryAttach = { generation: 1, lastSeq: 0, resolvedProfileHash: null }
const lateOffer = { workspaceListBatch: true }

function lateHandshake(workspaceReadOnAttach: unknown = true) {
  return { protocolVersion: 1, agentCapabilities: { _meta: { [META_KEY]: { workspaceReadOnAttach } } } }
}

it('negotiates during the ordinary first attach and uses that grant only on its owning handle', async () => {
  const handshake = lateHandshake()
  const { client, frames, calls } = setup({
    initialize: () => handshake,
    [attach]: (params) => ({
      ...ordinaryAttach,
      ...((params as { workspaceReadOnAttach?: true }).workspaceReadOnAttach && {
        workspaceReadOnAttach: lateOffer,
      }),
    }),
  })
  const info = await client.initialize()
  handshake.agentCapabilities._meta[META_KEY].workspaceReadOnAttach = false
  const session = await client.session.attach('s')
  const other = await client.session.attach('other')
  await expect(workspaceListBatch(session, workspaceReadScope(session), [input('src')])).resolves.toEqual({
    supported: true,
    items: [{ index: 0, result: listing('src') }],
  })
  await expect(workspaceListBatch(other, workspaceReadScope(other), [input('src')])).resolves.toEqual({
    supported: false,
  })
  await expect(other.workspaceList('src', { signal: input('src').signal })).resolves.toEqual(listing('src'))
  expect(await client.initialize()).toBe(info)
  expect(info.capabilities._meta).toEqual({ [META_KEY]: { workspaceReadOnAttach: false } })
  expect(calls.filter(({ method }) => method === 'initialize' || method === attach)).toEqual([
    { method: 'initialize', params: expect.anything() },
    {
      method: attach,
      params: { sessionId: 's', filter: { acpUpdates: false }, workspaceReadOnAttach: true },
    },
    { method: attach, params: { sessionId: 'other', filter: { acpUpdates: false } } },
  ])
  expect(frames).toEqual([
    expect.objectContaining({ method }),
    { jsonrpc: '2.0', id: expect.any(Number), method: list, params: { sessionId: other.id, path: 'src' } },
  ])
})

it.each([
  ['unsolicited', false, lateOffer],
  ['nonboolean marker', 'true', lateOffer],
  ['invalid subset', true, { ...lateOffer, projectUIPatch: true }],
  ['invalid field', true, { workspaceListBatch: false }],
  ['empty subset', true, {}],
])('refuses an %s attach grant', async (_name, marker, grant) => {
  const handshake = lateHandshake(marker)
  const { client, frames } = setup({
    initialize: () => handshake,
    [attach]: () => ({ ...ordinaryAttach, workspaceReadOnAttach: grant }),
  })
  await client.initialize()
  handshake.agentCapabilities._meta[META_KEY].workspaceReadOnAttach = true
  await expect(client.session.attach('s')).rejects.toBeInstanceOf(ProtocolViolation)
  expect(workspaceReadScope(new Session(client, 's'))).toBeUndefined()
  expect(frames).toEqual([])
})

it.each([false, true])(
  'preserves ordinary fallback after a cold attach without a grant (refused=%s)',
  async (refused) => {
    const { client, calls, frames } = setup({
      initialize: () => lateHandshake(),
      [attach]: (params) => {
        if (refused && (params as { workspaceReadOnAttach?: true }).workspaceReadOnAttach)
          throw rpcError('CURSOR_OUT_OF_RANGE', { earliestSeq: 0, lastSeq: 0 })
        return ordinaryAttach
      },
    })
    if (refused)
      await expect(
        client.session.attach('s', { cursor: { fromSeq: 1, generation: 1 } }),
      ).rejects.toMatchObject({
        data: { code: 'CURSOR_OUT_OF_RANGE' },
      })
    else {
      const first = await client.session.attach('s')
      await expect(workspaceListBatch(first, workspaceReadScope(first), [input('src')])).resolves.toEqual({
        supported: false,
      })
    }
    const next = await client.session.attach('next')
    await expect(workspaceListBatch(next, workspaceReadScope(next), [input('src')])).resolves.toEqual({
      supported: false,
    })
    await expect(next.workspaceList('src')).resolves.toEqual(listing('src'))
    expect(calls.filter(({ method }) => method === attach).map(({ params }) => params)).toEqual([
      {
        sessionId: 's',
        filter: { acpUpdates: false },
        workspaceReadOnAttach: true,
        ...(refused && { cursor: { fromSeq: 1, generation: 1 } }),
      },
      { sessionId: 'next', filter: { acpUpdates: false } },
    ])
    expect(frames.map(({ method }) => method)).toEqual([list])
  },
)

it('omits late negotiation for a permission facade and a custom handle', async () => {
  const { client, calls } = setup({
    initialize: () => lateHandshake(),
    '_agnes/v1/session.resumePermission': () => ({ receipt: '00000000-0000-4000-8000-000000000001' }),
    '_agnes/v1/session.promptWithPermission': () => ({ stopReason: 'end_turn' }),
  })
  const facade = await client.session.open('scoped', { permission: 'read-only' })
  await facade.prompt('allowed turn')
  await facade.joinEventStream()
  await new Session(client, 'custom').attach()
  await client.session.attach('ordinary')
  expect(calls.filter(({ method }) => method === attach).map(({ params }) => params)).toEqual([
    { sessionId: 'scoped', filter: { acpUpdates: false } },
    { sessionId: 'custom', filter: { acpUpdates: false } },
    { sessionId: 'ordinary', filter: { acpUpdates: false }, workspaceReadOnAttach: true },
  ])
})

it.each(['filter', 'other handle', 'detach'] as const)(
  'discards a late attach response superseded by %s without removing the ordinary subscription',
  async (superseded) => {
    const requested = deferred<void>()
    const answer = deferred<unknown>()
    const { client, frames } = setup({
      initialize: () => lateHandshake(),
      [attach]: (params) => {
        if (!(params as { workspaceReadOnAttach?: true }).workspaceReadOnAttach) return ordinaryAttach
        requested.resolve()
        return answer.promise
      },
    })
    const initial = client.session.attach('s').catch((error: unknown) => error)
    const session = client.sessions.get('s')
    if (!session) throw new Error('Expected canonical session')
    await requested.promise
    const replacement =
      superseded === 'filter'
        ? session.attach({ filter: { preview: true } })
        : superseded === 'other handle'
          ? new Session(client, 's').attach()
          : session.detach()
    if (superseded !== 'filter') await replacement
    answer.resolve({ ...ordinaryAttach, workspaceReadOnAttach: lateOffer })
    const result = await initial
    await replacement
    if (superseded === 'detach') {
      expect(result).toBeInstanceOf(TransportClosed)
      expect(session.attached).toBe(false)
      await session.attach()
    } else expect(result === session).toBe(true)
    await expect(workspaceListBatch(session, workspaceReadScope(session), [input('src')])).resolves.toEqual({
      supported: false,
    })
    expect(frames).toEqual([])
  },
)

it('fences off a pending late batch when another handle replaces the same feed', async () => {
  const sent = deferred<SessionWorkspaceListBatchParams>()
  const reply = deferred<unknown>()
  const { client, frames } = setup({
    initialize: () => lateHandshake(),
    [attach]: (params) => ({
      ...ordinaryAttach,
      ...((params as { workspaceReadOnAttach?: true }).workspaceReadOnAttach && {
        workspaceReadOnAttach: lateOffer,
      }),
    }),
    [method]: (params) => {
      sent.resolve(params as SessionWorkspaceListBatchParams)
      return reply.promise
    },
  })
  const session = await client.session.attach('s', { cursor: { fromSeq: 0, generation: 0 } })
  const scope = workspaceReadScope(session)
  const controller = new AbortController()
  const read = workspaceListBatch(session, scope, [input('src', controller.signal)])
  const stale = expect(read).rejects.toBeInstanceOf(TransportClosed)
  const params = await sent.promise
  const other = new Session(client, 's')
  await other.attach({ filter: { preview: true } })
  await stale
  controller.abort()
  reply.resolve(batchReply(params))
  await expect(workspaceListBatch(other, workspaceReadScope(other), [input('src')])).resolves.toEqual({
    supported: false,
  })
  await expect(workspaceListBatch(session, scope, [input('src')])).rejects.toBeInstanceOf(TransportClosed)
  expect(frames.map(({ method }) => method)).toEqual([method])
})

it.each(['generation', 'overflow'])(
  'invalidates a late batch on %s and accepts no late read body',
  async (state) => {
    const sent = deferred<SessionWorkspaceListBatchParams>()
    const reply = deferred<unknown>()
    const { client, frames } = setup({
      initialize: () => lateHandshake(),
      [attach]: () => ({ ...ordinaryAttach, workspaceReadOnAttach: lateOffer }),
      [method]: (params) => {
        sent.resolve(params as SessionWorkspaceListBatchParams)
        return reply.promise
      },
    })
    const session = await client.session.attach('s')
    const scope = workspaceReadScope(session)
    const read = workspaceListBatch(session, scope, [input('src')])
    const stale = expect(read).rejects.toBeInstanceOf(TransportClosed)
    const params = await sent.promise
    if (state === 'overflow') session.onStreamOverloaded()
    else
      session.onNotification('session/update', {
        sessionId: 's',
        _meta: {
          [META_KEY]: { promptTurnId: 'turn', eventSequence: 1, generation: 2, lane: 'main', phase: 'event' },
        },
      })
    await stale
    reply.resolve(batchReply(params))
    if (state === 'generation') {
      expect(session.generation).toBe(2)
      await expect(workspaceListBatch(session, workspaceReadScope(session), [input('src')])).resolves.toEqual(
        {
          supported: false,
        },
      )
    } else expect(workspaceReadScope(session)).toBeUndefined()
    expect(frames.map(({ method }) => method)).toEqual([method])
  },
)

it('keeps a legacy listing dispatched during attach in its original cancellation scope', async () => {
  const attachSent = deferred<void>()
  const attachReply = deferred<unknown>()
  const listSent = deferred<void>()
  const listReply = deferred<SessionWorkspaceListResult>()
  const { client, frames } = setup({
    initialize: () => lateHandshake(),
    [attach]: () => {
      attachSent.resolve()
      return attachReply.promise
    },
    [list]: () => {
      listSent.resolve()
      return listReply.promise
    },
  })
  const attaching = client.session.attach('s')
  const session = client.sessions.get('s')
  if (!session) throw new Error('Expected canonical session')
  await attachSent.promise
  const controller = new AbortController()
  const originalList = session.workspaceList('src', { signal: controller.signal })
  await listSent.promise
  attachReply.resolve({ ...ordinaryAttach, workspaceReadOnAttach: lateOffer })
  await attaching
  controller.abort()
  listReply.resolve(listing('src'))
  await expect(originalList).resolves.toEqual(listing('src'))
  await expect(workspaceListBatch(session, workspaceReadScope(session), [input('src')])).resolves.toEqual({
    supported: true,
    items: [{ index: 0, result: listing('src') }],
  })
  expect(frames.map(({ method, _meta }) => [method, _meta])).toEqual([
    [list, undefined],
    [method, undefined],
  ])
})

it('sends one batch from the initialize snapshot and omits per-batch read metadata', async () => {
  const handshake = offer()
  const { client, frames } = setup({ initialize: () => handshake })
  const session = await client.session.attach('s')
  handshake.agentCapabilities._meta[META_KEY].workspaceListBatch = false
  handshake.agentCapabilities._meta[META_KEY].sessionReadCancellation.length = 0
  const paths = ['', 'src', 'docs/内部', 'test']
  await expect(
    workspaceListBatch(
      session,
      workspaceReadScope(session),
      paths.map((path) => input(path)),
    ),
  ).resolves.toEqual({
    supported: true,
    items: paths.map((path, index) => ({ index, result: listing(path) })),
  })
  expect(frames).toEqual([
    {
      jsonrpc: '2.0',
      id: expect.any(Number),
      method,
      params: { sessionId: 's', items: paths.map((path) => ({ path, requestId: expect.any(String) })) },
    },
  ])
  const params = frames[0]?.params as SessionWorkspaceListBatchParams | undefined
  expect(new Set(params?.items.map(({ requestId }) => requestId)).size).toBe(paths.length)
})

it.each(
  [
    [],
    ['a', 'b', 'c', 'd', 'e'],
    ['src', 'src'],
    ['/src'],
    ['C:src'],
    ['src\\file'],
    ['src//file'],
    ['src/'],
    ['src/..'],
    ['./src'],
    ['in\0put'],
    ['a'.repeat(4097)],
  ].map((paths) => ({ paths })),
)('rejects invalid batch input $paths before sending it', async ({ paths }) => {
  const { client, frames } = setup()
  const session = await client.session.attach('s')
  await expect(
    workspaceListBatch(
      session,
      workspaceReadScope(session),
      paths.map((path) => input(path)),
    ),
  ).rejects.toBeInstanceOf(ProtocolViolation)
  expect(frames).toEqual([])
})

it('requires the exact attached handle and excludes a scoped facade or stale token', async () => {
  const { client, frames } = setup({
    '_agnes/v1/session.resumePermission': () => ({ receipt: '00000000-0000-4000-8000-000000000001' }),
    'session/load': () => ({}),
  })
  const session = await client.session.attach('s')
  const scope = workspaceReadScope(session)
  const other = new Session(client, 's')
  const facade = await client.session.load('s', { permission: 'read-only' })
  expect(facade.attached).toBe(true)
  expect(workspaceReadScope(facade)).toBeUndefined()
  for (const [handle, token] of [
    [other, scope],
    [facade, workspaceReadScope(session)],
    [session, scope],
    [session, undefined],
  ] as const)
    await expect(workspaceListBatch(handle, token, [input('src')])).rejects.toBeInstanceOf(TransportClosed)
  expect(frames).toEqual([])
  await expect(workspaceListBatch(session, workspaceReadScope(session), [input('src')])).resolves.toEqual({
    supported: true,
    items: [{ index: 0, result: listing('src') }],
  })
})

it('omits early cancellations, cancels only the matching in-flight item, and redacts late bodies', async () => {
  const pending = deferred<unknown>()
  const sent = deferred<SessionWorkspaceListBatchParams>()
  const { client, frames } = setup({
    [method]: (params) => {
      sent.resolve(params as SessionWorkspaceListBatchParams)
      return pending.promise
    },
  })
  const session = await client.session.attach('s')
  const beforeDispatch = new AbortController()
  const inFlight = new AbortController()
  const read = workspaceListBatch(session, workspaceReadScope(session), [
    input('early', beforeDispatch.signal),
    input('live', inFlight.signal),
    input('keep'),
  ])
  queueMicrotask(() => beforeDispatch.abort())
  const params = await sent.promise
  expect(params.items.map(({ path }) => path)).toEqual(['live', 'keep'])
  inFlight.abort()
  pending.resolve(batchReply(params))
  await expect(read).resolves.toEqual({
    supported: true,
    items: [
      { index: 0, error: cancelled },
      { index: 1, error: cancelled },
      { index: 2, result: listing('keep') },
    ],
  })
  expect(frames.map(({ method, params }) => ({ method, params }))).toEqual([
    { method, params },
    { method: cancel, params: { sessionId: 's', requestId: params.items[0]?.requestId } },
  ])
})

it('cancels every dispatched item exactly once and stops waiting for the server', async () => {
  const pending = deferred<unknown>()
  const started = deferred<SessionWorkspaceListBatchParams>()
  const { client, frames } = setup({
    [method]: (params) => {
      started.resolve(params as SessionWorkspaceListBatchParams)
      return pending.promise
    },
  })
  const session = await client.session.attach('s')
  const controller = new AbortController()
  const reason = new Error('workbench unmounted')
  const read = workspaceListBatch(session, workspaceReadScope(session), [
    input('a', controller.signal),
    input('b', controller.signal),
  ])
  const rejected = expect(read).rejects.toBe(reason)
  const params = await started.promise
  controller.abort(reason)
  await rejected
  await flush()
  pending.resolve(batchReply(params))
  expect(frames.slice(1).map(({ method, params }) => ({ method, params }))).toEqual(
    params.items.map(({ requestId }) => ({ method: cancel, params: { sessionId: 's', requestId } })),
  )
})

it('stops an all-cancelled batch before dispatch and leaves ordinary list available', async () => {
  const { client, frames } = setup()
  const session = await client.session.attach('s')
  const reason = new Error('selection changed')
  const controller = new AbortController()
  const view = workspaceListBatch(session, workspaceReadScope(session), [input('a', controller.signal)])
  controller.abort(reason)
  await expect(view).rejects.toBe(reason)
  await expect(session.workspaceList('a')).resolves.toEqual(listing('a'))
  expect(frames.map(({ method }) => method)).toEqual([list])
})

it('preserves declared errors and sibling results in request order', async () => {
  const { client } = setup({
    [method]: () => ({
      items: [
        { index: 0, error: 'WORKSPACE_PATH_DENIED' },
        { index: 1, error: 'WORKSPACE_PATH_INVALID' },
        { index: 2, error: 'WORKSPACE_PATH_NOT_FOUND' },
        { index: 3, result: listing('ok') },
      ],
    }),
  })
  const session = await client.session.attach('s')
  await expect(
    workspaceListBatch(
      session,
      workspaceReadScope(session),
      ['denied', 'invalid', 'gone', 'ok'].map((path) => input(path)),
    ),
  ).resolves.toEqual({
    supported: true,
    items: [
      { index: 0, error: 'WORKSPACE_PATH_DENIED' },
      { index: 1, error: 'WORKSPACE_PATH_INVALID' },
      { index: 2, error: 'WORKSPACE_PATH_NOT_FOUND' },
      { index: 3, result: listing('ok') },
    ],
  })
})

const first = { index: 0, result: listing('src') }
const second = { index: 1, result: listing('docs') }
it.each([
  { label: 'too few results', items: [first] },
  { label: 'too many results', items: [first, second, { index: 2, error: cancelled }] },
  { label: 'reordered indexes', items: [second, first] },
  { label: 'duplicate index', items: [first, { ...second, index: 0 }] },
  { label: 'out of range index', items: [first, { ...second, index: 4 }] },
  { label: 'noninteger index', items: [first, { ...second, index: 0.5 }] },
  { label: 'path mismatch', items: [first, { ...second, result: listing('SRC') }] },
  { label: 'mixed error and result', items: [first, { ...second, error: cancelled }] },
  { label: 'unknown item error', items: [first, { index: 1, error: 'INTERNAL_ERROR' }] },
  { label: 'empty variant', items: [first, { index: 1 }] },
  {
    label: 'oversize Unicode result',
    items: [
      first,
      {
        ...second,
        result: { ...second.result, entries: [{ name: '界'.repeat(1_400_000), kind: 'file' }] },
      },
    ],
  },
])('rejects $label without fallback', async ({ items }) => {
  const { client, frames } = setup({ [method]: () => ({ items }) })
  const session = await client.session.attach('s')
  await expect(
    workspaceListBatch(session, workspaceReadScope(session), [input('src'), input('docs')]),
  ).rejects.toBeInstanceOf(ProtocolViolation)
  expect(frames.map(({ method }) => method)).toEqual([method])
})

it.each([
  rpcError('CAPABILITY_DENIED'),
  rpcError('METHOD_NOT_FOUND'),
  rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLED' }),
])('surfaces a batch RPC error with code $code without fallback', async (error) => {
  const { client, frames } = setup({
    [method]: () => {
      throw error
    },
  })
  const session = await client.session.attach('s')
  await expect(
    workspaceListBatch(session, workspaceReadScope(session), [input('src')]),
  ).rejects.toMatchObject({ code: error.code, data: error.data })
  expect(frames.map(({ method }) => method)).toEqual([method])
})

it('retires a refused batch offer only for the addressed session', async () => {
  const { client, frames } = setup({
    [method]: (params) => {
      if ((params as SessionWorkspaceListBatchParams).sessionId === 's')
        throw rpcError('SEMANTIC_REJECTED', { code: 'SESSION_WORKSPACE_LIST_BATCH_UNAVAILABLE' })
      return batchReply(params)
    },
  })
  const session = await client.session.attach('s')
  const other = await client.session.attach('other')
  const batch = () => workspaceListBatch(session, workspaceReadScope(session), [input('src')])
  await expect(batch()).resolves.toEqual({ supported: false })
  await expect(batch()).resolves.toEqual({ supported: false })
  await expect(workspaceListBatch(other, workspaceReadScope(other), [input('docs')])).resolves.toEqual({
    supported: true,
    items: [{ index: 0, result: listing('docs') }],
  })
  await expect(session.workspaceList('src')).resolves.toEqual(listing('src'))
  expect(frames.map(({ method }) => method)).toEqual([method, method, list])
})

it('redacts an item aborted after the server completes its response', async () => {
  const controller = new AbortController()
  const { client, frames } = setup({}, undefined, (message) => {
    if ('result' in message && (message.result as { items?: unknown } | undefined)?.items)
      queueMicrotask(() => controller.abort())
    return message
  })
  const session = await client.session.attach('s')
  await expect(
    workspaceListBatch(session, workspaceReadScope(session), [input('a', controller.signal), input('b')]),
  ).resolves.toEqual({
    supported: true,
    items: [
      { index: 0, error: cancelled },
      { index: 1, result: listing('b') },
    ],
  })
  const params = frames[0]?.params as SessionWorkspaceListBatchParams
  expect(frames[1]).toMatchObject({
    method: cancel,
    params: { sessionId: 's', requestId: params.items[0]?.requestId },
  })
})

it('discards a completed response when the scope rotates before release', async () => {
  let session: Session
  let firstResponse = true
  const { client, frames } = setup({}, undefined, (message) => {
    if (firstResponse && 'result' in message && (message.result as { items?: unknown } | undefined)?.items) {
      firstResponse = false
      queueMicrotask(() => session.rememberWorkspace('/new-workspace'))
    }
    return message
  })
  session = await client.session.attach('s')
  const scope = workspaceReadScope(session)
  await expect(workspaceListBatch(session, scope, [input('src')])).rejects.toBeInstanceOf(TransportClosed)
  const newScope = workspaceReadScope(session)
  expect(newScope).not.toBe(scope)
  await expect(workspaceListBatch(session, newScope, [input('src')])).resolves.toEqual({
    supported: true,
    items: [{ index: 0, result: listing('src') }],
  })
  expect(frames.map(({ method }) => method)).toEqual([method, method])
})

it.each(['detached', 'rotated', 'closed'] as const)(
  'retires a %s attachment while its batch is in flight',
  async (state) => {
    const pending = deferred<unknown>()
    const sent = deferred<SessionWorkspaceListBatchParams>()
    const { client, frames } = setup({
      'session/load': () => ({}),
      [method]: (params) => {
        sent.resolve(params as SessionWorkspaceListBatchParams)
        return pending.promise
      },
    })
    const session = await client.session.attach('s')
    const scope = workspaceReadScope(session)
    const controller = new AbortController()
    const read = workspaceListBatch(session, scope, [input('src', controller.signal)])
    const rejected = expect(read).rejects.toBeInstanceOf(TransportClosed)
    const params = await sent.promise
    if (state === 'detached') await session.detach()
    if (state === 'rotated') await client.session.load('s')
    if (state === 'closed') await client.close()
    await rejected
    controller.abort()
    pending.resolve(batchReply(params))
    await flush()
    expect(frames.map(({ method }) => method)).toEqual([method])
  },
)

it('rejects a scope rotated before dispatch even when the connection still supports batching', async () => {
  const { client, frames } = setup({ 'session/load': () => ({}) })
  const session = await client.session.attach('s')
  const scope = workspaceReadScope(session)
  const rejected = expect(workspaceListBatch(session, scope, [input('src')])).rejects.toBeInstanceOf(
    TransportClosed,
  )
  await client.session.load('s')
  await rejected
  expect(workspaceReadScope(session)).not.toBe(scope)
  expect(frames).toEqual([])
})

it('keeps cancellation isolated across simultaneous batches and sessions on one connection', async () => {
  const started = deferred<SessionWorkspaceListBatchParams>()
  const pending = deferred<unknown>()
  const { client, frames } = setup({
    [method]: (params) => {
      if ((params as SessionWorkspaceListBatchParams).sessionId !== 'left') return batchReply(params)
      started.resolve(params as SessionWorkspaceListBatchParams)
      return pending.promise
    },
  })
  const left = await client.session.attach('left')
  const right = await client.session.attach('right')
  const controller = new AbortController()
  const leftRead = workspaceListBatch(left, workspaceReadScope(left), [input('src', controller.signal)])
  const abandoned = expect(leftRead).rejects.toMatchObject({ name: 'AbortError' })
  const leftParams = await started.promise
  const rightRead = workspaceListBatch(right, workspaceReadScope(right), [input('src')])
  controller.abort()
  await abandoned
  pending.resolve(batchReply(leftParams))
  await expect(rightRead).resolves.toEqual({
    supported: true,
    items: [{ index: 0, result: listing('src') }],
  })
  expect(frames.filter(({ method }) => method === cancel).map(({ params }) => params)).toEqual([
    { sessionId: 'left', requestId: leftParams.items[0]?.requestId },
  ])
  const rightParams = frames.find(
    (frame) =>
      frame.method === method && (frame.params as SessionWorkspaceListBatchParams).sessionId === 'right',
  )?.params as SessionWorkspaceListBatchParams
  expect(rightParams.items[0]?.requestId).not.toBe(leftParams.items[0]?.requestId)
})

it('cancels each pending request after the batch deadline and preserves the timeout', async () => {
  const pending = deferred<unknown>()
  const { client, frames } = setup({ [method]: () => pending.promise }, { timeouts: { request: 50 } })
  const session = await client.session.attach('s')
  try {
    await expect(
      workspaceListBatch(session, workspaceReadScope(session), [input('a'), input('b')]),
    ).rejects.toBeInstanceOf(RequestTimeout)
    await flush()
    const params = frames[0]?.params as SessionWorkspaceListBatchParams
    expect(frames.slice(1).map(({ method, params }) => ({ method, params }))).toEqual(
      params.items.map(({ requestId }) => ({ method: cancel, params: { sessionId: 's', requestId } })),
    )
  } finally {
    pending.resolve({ items: [] })
  }
})

it.each(['warm', 'late'])('retires a %s batch on reconnect', async (negotiation) => {
  const sent = deferred<SessionWorkspaceListBatchParams>()
  const pending = deferred<unknown>()
  const endpoint = flakyEndpoint({
    initialize: () =>
      endpoint.connects === 1 && negotiation === 'late' ? lateHandshake() : offer(endpoint.connects === 1),
    [attach]: (params) => ({
      ...ordinaryAttach,
      generation: endpoint.connects,
      ...((params as { workspaceReadOnAttach?: true }).workspaceReadOnAttach && {
        workspaceReadOnAttach: lateOffer,
      }),
    }),
    [method]: (params) => {
      sent.resolve(params as SessionWorkspaceListBatchParams)
      return pending.promise
    },
    [list]: () => listing('src'),
    [cancel]: () => ({}),
  })
  const client = makeClient(
    { kind: 'inproc', endpoint: fakeEndpoint({}).endpoint },
    {
      transportFactories: { inproc: () => endpoint.factory },
      reconnect: { baseMs: 1, maxMs: 5, jitter: 0 },
    },
  )
  const session = await client.session.attach('s')
  const scope = workspaceReadScope(session)
  const controller = new AbortController()
  const read = workspaceListBatch(session, scope, [input('src', controller.signal)])
  const rejected = expect(read).rejects.toBeInstanceOf(TransportClosed)
  const params = await sent.promise
  const reconnected = deferred<void>()
  client.on('reconnected', () => reconnected.resolve())
  endpoint.drop()
  await rejected
  await reconnected.promise
  expect(session.generation).toBe(2)
  expect(workspaceReadScope(session)).not.toBe(scope)
  controller.abort()
  pending.resolve(batchReply(params))
  await expect(workspaceListBatch(session, scope, [input('src')])).rejects.toBeInstanceOf(TransportClosed)
  await expect(workspaceListBatch(session, workspaceReadScope(session), [input('src')])).resolves.toEqual({
    supported: false,
  })
  await expect(session.workspaceList('src')).resolves.toEqual(listing('src'))
  expect(
    endpoint.calls.filter((call) => [method, list, cancel].includes(call.method)).map((call) => call.method),
  ).toEqual([method, list])
})
