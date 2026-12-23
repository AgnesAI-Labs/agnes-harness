import { getEventListeners, once } from 'node:events'
import { createServer } from 'node:http'
import { MAX_FRAME_BYTES, META_KEY, rpcError } from '@agnes/protocol'
import { afterEach, expect, it } from 'vitest'
import { type WebSocket, WebSocketServer } from 'ws'
import { ProtocolViolation, TransportClosed } from '../src/errors.js'
import { createClient } from '../src/index.node.js'
import { memoryJournal } from '../src/journal.js'
import { RpcConnection } from '../src/rpc.js'
import { Session } from '../src/session.js'
import type { CloseInfo, JsonRpcRequest, Transport } from '../src/transport/types.js'
import { wsTransport as browserTransport } from '../src/transport/ws.js'
import { wsTransport } from '../src/transport/ws.node.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
async function server() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(wss, 'listening')
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of wss.clients) socket.terminate()
        wss.close(() => resolve())
      }),
  )
  const address = wss.address()
  if (!address || typeof address === 'string') throw new Error('missing test socket')
  return { wss, url: `ws://127.0.0.1:${address.port}` }
}

const browseMethod = '_agnes/v1/session.workspace.browse'
const listMethod = '_agnes/v1/session.workspace.list'
const readMethod = '_agnes/v1/session.workspace.read'
const conditionalReadMethod = '_agnes/v1/session.workspace.readIfChanged'
const changesMethod = '_agnes/v1/session.workspace.changes'
const cancelReadMethod = '_agnes/v1/session.read.cancel'
const browseResult = {
  path: '',
  observedAt: '2026-01-01T00:00:00.000Z',
  revision: 'test',
  gitStatus: 'unavailable',
  truncated: false,
  entries: [],
}
const readResult = {
  path: 'A',
  observedAt: browseResult.observedAt,
  revision: browseResult.revision,
  size: 0,
  binary: false,
  truncated: false,
  text: '',
}

function reply(socket: WebSocket, id: JsonRpcRequest['id'], body: { result: unknown } | { error: unknown }) {
  socket.send(JSON.stringify({ jsonrpc: '2.0', id, ...body }))
}

const changesResult = {
  scope: 'session',
  revision: 'a'.repeat(64),
  observedAt: browseResult.observedAt,
  fromSeq: 0,
  toSeq: 0,
  turn: null,
  truncated: false,
  unrecorded: false,
  files: [],
}
const changesCapability = ['session.workspace.browse', 'session.workspace.changes']
const changesDenied = rpcError('CAPABILITY_DENIED', { sessionId: 's' })

async function changesServer(advertised: unknown, reconnected: unknown = advertised) {
  const { wss, url } = await server()
  const reads: Array<{
    connection: number
    request: JsonRpcRequest
    answer: (body: { result: unknown } | { error: unknown }) => void
  }> = []
  const cancellations: JsonRpcRequest[] = []
  let connections = 0
  let active!: WebSocket
  wss.on('connection', (socket) => {
    active = socket
    const connection = ++connections
    socket.on('message', (raw) => {
      const request = JSON.parse(raw.toString()) as JsonRpcRequest
      const answer = (body: { result: unknown } | { error: unknown }) => reply(socket, request.id, body)
      switch (request.method) {
        case 'initialize':
          answer({
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                _meta: {
                  [META_KEY]: { sessionReadCancellation: connection === 1 ? advertised : reconnected },
                },
              },
            },
          })
          break
        case '_agnes/v1/session.attach':
          answer({ result: { generation: connection, lastSeq: 0, resolvedProfileHash: null } })
          break
        case changesMethod:
          reads.push({ connection, request, answer })
          break
        case cancelReadMethod:
          cancellations.push(request)
          answer({ result: {} })
          break
        default:
          answer({ result: {} })
      }
    })
  })
  const client = createClient({
    transport: { kind: 'ws', url },
    journal: memoryJournal(),
    reconnect: { baseMs: 1, maxMs: 5, jitter: 0 },
  })
  cleanup.push(() => client.close())
  const session = await client.session.load('s')
  await session.attach()
  const barrier = async () => {
    await client.call('test/barrier', {})
    await client.call('test/barrier', {})
  }
  const advance = (generation = session.generation) => {
    active.send(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 's',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'changed' } },
          _meta: {
            [META_KEY]: { promptTurnId: '1', eventSequence: 1, generation, lane: 'main', phase: 'event' },
          },
        },
      }),
    )
    return barrier()
  }
  const drop = () => active.terminate()
  return { client, session, reads, cancellations, barrier, advance, drop }
}

function changesReadId(request: JsonRpcRequest | undefined) {
  return (request?._meta?.[META_KEY] as { readRequestId?: string } | undefined)?.readRequestId
}

it.each([false, true])(
  'shares changes with a no-signal caller (signaled first: %s)',
  async (signaledFirst) => {
    const { session, reads, cancellations, barrier } = await changesServer(changesCapability)
    const controller = new AbortController()
    const input = { path: 'A' }
    const calls = {
      signaled: () => session.workspaceChanges(input, { signal: controller.signal }),
      ordinary: () => session.workspaceChanges(input),
    }
    const reason = new Error('selection changed')
    const order = signaledFirst ? (['signaled', 'ordinary'] as const) : (['ordinary', 'signaled'] as const)
    const outcomes = Object.fromEntries(
      order.map((kind) => [kind, calls[kind]().catch((error: unknown) => error)]),
    )
    await barrier()
    expect(reads.map(({ request }) => request)).toEqual([
      {
        jsonrpc: '2.0',
        id: expect.any(Number),
        method: changesMethod,
        params: { sessionId: 's', path: 'A' },
        ...(signaledFirst ? { _meta: { [META_KEY]: { readRequestId: expect.any(String) } } } : {}),
      },
    ])
    controller.abort(reason)
    await expect(outcomes.signaled).resolves.toBe(reason)
    expect(getEventListeners(controller.signal, 'abort')).toEqual([])
    reads[0]?.answer({ result: changesResult })
    await expect(outcomes.ordinary).resolves.toEqual(changesResult)
    await barrier()
    expect(cancellations).toEqual([])
  },
)

it('cancels only the last changes consumer and allows an immediate A → B → A with a late reply', async () => {
  const { session, reads, cancellations, barrier } = await changesServer(changesCapability)
  const first = new AbortController()
  const second = new AbortController()
  const selectionA = { path: 'A' }
  const selectionB = { path: 'B' }
  const reason = new Error('selection changed')
  const a1 = session.workspaceChanges(selectionA, { signal: first.signal }).catch((error: unknown) => error)
  const a2 = session.workspaceChanges(selectionA, { signal: second.signal }).catch((error: unknown) => error)
  await barrier()
  expect(reads).toHaveLength(1)
  await expect(session.workspaceChanges({ path: Object('A') } as never)).rejects.toMatchObject({
    kind: 'protocol-violation',
  })
  first.abort(reason)
  await expect(a1).resolves.toBe(reason)
  await barrier()
  expect(cancellations).toEqual([])

  const b = session.workspaceChanges(selectionB, { signal: new AbortController().signal })
  second.abort(reason)
  const a3 = session.workspaceChanges(selectionA, { signal: new AbortController().signal })
  await expect(a2).resolves.toBe(reason)
  await barrier()
  expect(reads.map(({ request }) => request.params)).toEqual([
    { sessionId: 's', path: 'A' },
    { sessionId: 's', path: 'B' },
    { sessionId: 's', path: 'A' },
  ])
  const ids = reads.map(({ request }) => changesReadId(request))
  expect(ids).toEqual([expect.any(String), expect.any(String), expect.any(String)])
  expect(new Set(ids).size).toBe(3)
  reads[0]?.answer({ error: changesDenied })
  await barrier()
  const a4 = session.workspaceChanges(selectionA)
  await barrier()
  expect(reads).toHaveLength(3)
  reads[1]?.answer({ result: changesResult })
  reads[2]?.answer({ result: changesResult })
  const [firstResult, secondResult] = await Promise.all([a3, a4])
  expect(firstResult).toEqual(changesResult)
  expect(secondResult).toEqual(firstResult)
  expect(firstResult.files).not.toBe(secondResult.files)
  await expect(b).resolves.toEqual(changesResult)
  expect(cancellations.map(({ params }) => params)).toEqual([{ sessionId: 's', requestId: ids[0] }])
})

it.each([
  { advertised: undefined },
  { advertised: ['session.workspace.browse', 'session.workspace.list', 'session.workspace.read'] },
  { advertised: [null, ...changesCapability] },
])(
  'waits for an actual legacy changes reply even after all old consumers leave ($advertised)',
  async ({ advertised }) => {
    const { session, reads, cancellations, barrier, advance } = await changesServer(advertised)
    const oldController = new AbortController()
    const queuedController = new AbortController()
    const reason = new Error('selection changed')
    const old = session
      .workspaceChanges({}, { signal: oldController.signal })
      .catch((error: unknown) => error)
    await barrier()
    expect(reads).toHaveLength(1)
    await advance()
    const queued = session
      .workspaceChanges({}, { signal: queuedController.signal })
      .catch((error: unknown) => error)
    await barrier()
    queuedController.abort(reason)
    oldController.abort(reason)
    await expect(Promise.all([old, queued])).resolves.toEqual([reason, reason])
    await barrier()
    expect(reads).toHaveLength(1)

    const fresh = session.workspaceChanges({}, { signal: new AbortController().signal })
    await barrier()
    expect(reads).toHaveLength(1)
    reads[0]?.answer({ error: changesDenied })
    await barrier()
    expect(reads).toHaveLength(2)
    reads[1]?.answer({ result: { ...changesResult, toSeq: 1 } })
    await expect(fresh).resolves.toEqual({ ...changesResult, toSeq: 1 })
    expect(cancellations).toEqual([])
    expect(reads.map(({ request }) => ({ params: request.params, meta: request._meta }))).toEqual([
      { params: { sessionId: 's' }, meta: undefined },
      { params: { sessionId: 's' }, meta: undefined },
    ])
  },
)

it('lets a newer watermark wait without keeping the older changes RPC alive', async () => {
  const { session, reads, cancellations, barrier, advance } = await changesServer(changesCapability)
  const oldController = new AbortController()
  const queuedController = new AbortController()
  const reason = new Error('selection changed')
  const old = session.workspaceChanges({}, { signal: oldController.signal }).catch((error: unknown) => error)
  await barrier()
  await advance()
  const queued = session
    .workspaceChanges({}, { signal: queuedController.signal })
    .catch((error: unknown) => error)
  const fresh = session.workspaceChanges()
  await barrier()
  queuedController.abort(reason)
  await expect(queued).resolves.toBe(reason)
  await barrier()
  expect(reads).toHaveLength(1)
  expect(cancellations).toEqual([])
  oldController.abort(reason)
  await expect(old).resolves.toBe(reason)
  await barrier()
  expect(cancellations.map(({ params }) => params)).toEqual([
    { sessionId: 's', requestId: changesReadId(reads[0]?.request) },
  ])
  expect(reads).toHaveLength(2)
  expect(reads[1]?.request._meta).toBeUndefined()
  reads[0]?.answer({ result: changesResult })
  reads[1]?.answer({ result: { ...changesResult, toSeq: 1 } })
  await expect(fresh).resolves.toEqual({ ...changesResult, toSeq: 1 })
})

it.each(['worker generation', 'connection'] as const)(
  'fences changes waiting on an obsolete %s and preserves later refusals',
  async (replacement) => {
    const { client, session, reads, cancellations, barrier, advance, drop } = await changesServer(
      changesCapability,
      ['session.workspace.browse'],
    )
    const controller = new AbortController()
    const old = session.workspaceChanges({}, { signal: controller.signal }).catch((error: unknown) => error)
    await barrier()
    await advance()
    const queued = session.workspaceChanges().catch((error: unknown) => error)
    await barrier()
    expect(reads).toHaveLength(1)
    const reason = new Error('old selection')
    if (replacement === 'connection') {
      const connected = new Promise((resolve) => client.on('reconnected', resolve))
      drop()
      await expect(old).resolves.toMatchObject({ kind: 'transport-closed' })
      controller.abort(reason)
      await connected
      await expect(queued).resolves.toMatchObject({ kind: 'transport-closed' })
    } else {
      await advance(2)
      controller.abort(reason)
      await expect(old).resolves.toBe(reason)
      await barrier()
      reads[0]?.answer({ result: changesResult })
      await expect(queued).resolves.toMatchObject({ kind: 'protocol-violation' })
    }
    await barrier()
    expect(reads).toHaveLength(1)
    expect(cancellations).toEqual([])

    const refusedController = new AbortController()
    const refused = session.workspaceChanges({}, { signal: refusedController.signal })
    const denied = expect(refused).rejects.toMatchObject({
      code: changesDenied.code,
      data: changesDenied.data,
    })
    await barrier()
    expect(reads).toHaveLength(2)
    expect(reads[1]?.connection).toBe(replacement === 'connection' ? 2 : 1)
    expect(changesReadId(reads[1]?.request)).toEqual(
      replacement === 'connection' ? undefined : expect.any(String),
    )
    reads[1]?.answer({ error: changesDenied })
    await denied
    expect(getEventListeners(refusedController.signal, 'abort')).toEqual([])
    await barrier()
    expect(reads).toHaveLength(2)
    const retried = session.workspaceChanges()
    await barrier()
    expect(reads[2]?.request._meta).toBeUndefined()
    reads[2]?.answer({ result: changesResult })
    await expect(retried).resolves.toEqual(changesResult)
  },
)

it.each([
  { advertised: undefined, signal: true },
  { advertised: 'session.workspace.browse', signal: true },
  { advertised: ['session.workspace.list'], signal: true },
  { advertised: [null, 'session.workspace.browse'], signal: true },
  { advertised: ['session.workspace.browse'], signal: false },
])('keeps the ordinary workspace browse frame for $advertised with signal $signal', async (options) => {
  const s = await server()
  const frames: string[] = []
  s.wss.on('connection', (socket) =>
    socket.on('message', (raw) => {
      const frame = raw.toString()
      const request = JSON.parse(frame) as JsonRpcRequest
      frames.push(frame)
      const result =
        request.method === 'initialize'
          ? {
              protocolVersion: 1,
              agentCapabilities: { _meta: { [META_KEY]: { sessionReadCancellation: options.advertised } } },
            }
          : browseResult
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
    }),
  )
  const client = createClient({ transport: { kind: 'ws', url: s.url }, journal: memoryJournal() })
  cleanup.push(() => client.close())
  const session = new Session(client, 's')
  const controller = new AbortController()
  await expect(
    session.workspaceBrowse('', options.signal ? { signal: controller.signal } : {}),
  ).resolves.toEqual(browseResult)
  controller.abort()
  await session.workspaceBrowse()
  expect(frames.slice(1)).toEqual(
    [2, 3].map((id) =>
      JSON.stringify({ jsonrpc: '2.0', id, method: browseMethod, params: { sessionId: 's' } }),
    ),
  )
})

it.each([
  {
    methods: [browseMethod, browseMethod, browseMethod],
    calls: ['workspaceBrowse', 'workspaceBrowse', 'workspaceBrowse'],
  },
  {
    methods: [readMethod, listMethod, browseMethod],
    calls: ['workspaceRead', 'workspaceList', 'workspaceBrowse'],
  },
  {
    methods: [listMethod, browseMethod, readMethod],
    calls: ['workspaceList', 'workspaceBrowse', 'workspaceRead'],
  },
] as const)(
  'scopes cancellation to the abandoned $calls.0 in a concurrent A → B → A',
  async ({ methods, calls }) => {
    const s = await server()
    const reads: JsonRpcRequest[] = []
    const cancellations: JsonRpcRequest[] = []
    const refused = rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' })
    let firstSent!: () => void
    let cancelSent!: () => void
    const firstReceived = new Promise<void>((resolve) => {
      firstSent = resolve
    })
    const cancelReceived = new Promise<void>((resolve) => {
      cancelSent = resolve
    })
    s.wss.on('connection', (socket) =>
      socket.on('message', (raw) => {
        const request = JSON.parse(raw.toString()) as JsonRpcRequest
        if (request.method === 'initialize') {
          reply(socket, request.id, {
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                _meta: {
                  [META_KEY]: {
                    sessionReadCancellation: [
                      ...new Set(methods.map((method) => method.slice('_agnes/v1/'.length))),
                    ],
                  },
                },
              },
            },
          })
        } else if (request.method === cancelReadMethod) {
          cancellations.push(request)
          reply(socket, request.id, { error: refused })
          cancelSent()
        } else {
          reads.push(request)
          if (reads.length === 1) firstSent()
          if (reads.length === 3) {
            for (const read of reads)
              reply(
                socket,
                read.id,
                read === reads[0]
                  ? { error: refused }
                  : { result: read.method === readMethod ? readResult : browseResult },
              )
          }
          if (reads.length === 4) reply(socket, request.id, { error: refused })
          if (reads.length === 5)
            reply(socket, request.id, { result: request.method === readMethod ? readResult : browseResult })
        }
      }),
    )
    const client = createClient({ transport: { kind: 'ws', url: s.url }, journal: memoryJournal() })
    cleanup.push(() => client.close())
    const session = new Session(client, 's')
    const first = new AbortController()
    const middle = new AbortController()
    const last = new AbortController()
    const rejected = new AbortController()
    const abandoned = session[calls[0]]('A', { signal: first.signal })
    const reason = { selection: 'B' }
    const aborted = abandoned.catch((error: unknown) => error)
    await firstReceived
    const b = session[calls[1]]('B', { signal: middle.signal })
    first.abort(reason)
    const a = session[calls[2]]('A', { signal: last.signal })
    expect(await aborted).toBe(reason)
    first.abort()
    const resultFor = (method: string) => (method === readMethod ? readResult : browseResult)
    await expect(Promise.all([b, a])).resolves.toEqual(methods.slice(1).map(resultFor))
    const readId = (read: JsonRpcRequest | undefined) =>
      (read?._meta?.[META_KEY] as { readRequestId?: string } | undefined)?.readRequestId
    expect(reads).toEqual(
      ['A', 'B', 'A'].map((path, i) => ({
        jsonrpc: '2.0',
        id: expect.any(Number),
        method: methods[i],
        params: { sessionId: 's', path },
        _meta: { [META_KEY]: { readRequestId: expect.any(String) } },
      })),
    )
    expect(new Set(reads.map(readId)).size).toBe(3)
    await cancelReceived
    middle.abort()
    last.abort()
    await expect(session[calls[0]]('refused', { signal: rejected.signal })).rejects.toMatchObject({
      code: refused.code,
      data: refused.data,
    })
    rejected.abort()
    await expect(session[calls[0]]('A')).resolves.toEqual(resultFor(methods[0]))
    expect(reads[4]?._meta).toBeUndefined()
    expect(cancellations).toEqual([
      {
        jsonrpc: '2.0',
        id: expect.any(Number),
        method: cancelReadMethod,
        params: { sessionId: 's', requestId: readId(reads[0]) },
      },
    ])
    expect(reads).toHaveLength(5)
  },
)

it.each([
  { advertised: ['session.workspace.browse'], calls: ['workspaceList', 'workspaceRead'] },
  { advertised: ['session.workspace.browse', 'session.workspace.list'], calls: ['workspaceRead'] },
  { advertised: ['session.workspace.browse', 'session.workspace.read'], calls: ['workspaceList'] },
] as const)(
  'keeps four in-flight slots occupied for reads absent from $advertised',
  async ({ advertised, calls }) => {
    const s = await server()
    const requests: JsonRpcRequest[] = []
    const waiting: Array<() => void> = []
    const refused = rpcError('CAPABILITY_DENIED', { sessionId: 's' })
    let firstBatchReceived!: () => void
    const firstBatch = new Promise<void>((resolve) => {
      firstBatchReceived = resolve
    })
    let peak = 0
    s.wss.on('connection', (socket) =>
      socket.on('message', (raw) => {
        const request = JSON.parse(raw.toString()) as JsonRpcRequest
        if (request.method === 'initialize') {
          reply(socket, request.id, {
            result: {
              protocolVersion: 1,
              agentCapabilities: { _meta: { [META_KEY]: { sessionReadCancellation: advertised } } },
            },
          })
          return
        }
        if (request.method === 'test/barrier') {
          reply(socket, request.id, { result: {} })
          return
        }
        requests.push(request)
        const path = (request.params as { path: string }).path
        const finish = () => {
          if (path === '0') reply(socket, request.id, { error: refused })
          else
            reply(socket, request.id, {
              result: { ...(request.method === readMethod ? readResult : browseResult), path },
            })
        }
        if (requests.length <= 4) {
          waiting.push(finish)
          peak = Math.max(peak, waiting.length)
          if (waiting.length === 4) firstBatchReceived()
        } else {
          peak = Math.max(peak, waiting.length + 1)
          finish()
        }
      }),
    )
    const client = createClient({ transport: { kind: 'ws', url: s.url }, journal: memoryJournal() })
    cleanup.push(() => client.close())
    const session = new Session(client, 's')
    const abort = new AbortController()
    const settled: Array<unknown> = []
    const run = async (index: number, options: { signal?: AbortSignal } = {}) => {
      const invoke = calls[index % calls.length] ?? calls[0]
      const result = await session[invoke](String(index), options).catch((error: unknown) => error)
      settled[index] = result
    }
    const slots = Array.from({ length: 4 }, async (_, i) => {
      await run(i, { signal: abort.signal })
      await run(i + 4)
    })
    await firstBatch
    abort.abort(new Error('selection switched'))
    await client.call('test/barrier', {})
    expect(requests).toHaveLength(4)
    expect(settled).toEqual([])
    for (const finish of waiting.splice(0)) finish()
    await Promise.all(slots)
    expect(peak).toBe(4)
    expect(settled[0]).toMatchObject({ code: refused.code, data: refused.data })
    for (let i = 1; i < 8; i++) expect(settled[i]).toMatchObject({ path: String(i) })
    expect(requests.map(({ method, params, _meta }) => ({ method, params, _meta }))).toEqual(
      Array.from({ length: 8 }, (_, i) => ({
        method: calls[i % calls.length] === 'workspaceRead' ? readMethod : listMethod,
        params: { sessionId: 's', path: String(i) },
        _meta: undefined,
      })),
    )
  },
)

it.each([
  { end: 'deadline', negotiated: false, conditional: false },
  { end: 'peer disconnect', negotiated: false, conditional: false },
  { end: 'client close', negotiated: false, conditional: false },
  { end: 'peer disconnect', negotiated: true, conditional: false },
  { end: 'deadline', negotiated: false, conditional: true },
  { end: 'peer disconnect', negotiated: true, conditional: true },
  { end: 'peer disconnect', negotiated: false, conditional: true },
] as const)(
  'settles the file read on $end with cancellation $negotiated and conditional caller $conditional',
  async ({ end, negotiated, conditional }) => {
    const s = await server()
    const reads: JsonRpcRequest[] = []
    const revision = 'a'.repeat(64)
    const unchanged = { unchanged: true, path: 'A', revision }
    let connections = 0
    let receive!: (socket: WebSocket) => void
    const received = new Promise<WebSocket>((resolve) => {
      receive = resolve
    })
    s.wss.on('connection', (socket) => {
      const first = ++connections === 1
      const supportsRead = first && negotiated
      const supportsConditional = conditional && (negotiated ? first : end === 'deadline' || !first)
      socket.on('message', (raw) => {
        const request = JSON.parse(raw.toString()) as JsonRpcRequest
        if (request.method === 'initialize') {
          reply(socket, request.id, {
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                _meta: {
                  [META_KEY]: {
                    ...(supportsRead ? { sessionReadCancellation: ['session.workspace.read'] } : {}),
                    ...(supportsConditional ? { workspaceReadIfChanged: true } : {}),
                  },
                },
              },
            },
          })
        } else {
          reads.push(request)
          if (reads.length === 1) receive(socket)
          else
            reply(socket, request.id, {
              result: request.method === conditionalReadMethod ? unchanged : readResult,
            })
        }
      })
    })
    const client = createClient({
      transport: { kind: 'ws', url: s.url },
      journal: memoryJournal(),
      reconnect: { baseMs: 1, maxMs: 5, jitter: 0 },
      timeouts: { request: 300 },
    })
    cleanup.push(() => client.close())
    const session = new Session(client, 's')
    const controller = new AbortController()
    const invoke = (path: string, signal: AbortSignal) =>
      conditional
        ? session.workspaceReadIfChanged(path, revision, { signal })
        : session.workspaceRead(path, { signal })
    const result = invoke('held', controller.signal).catch((error: unknown) => error)
    const firstMethod = conditional && (negotiated || end === 'deadline') ? conditionalReadMethod : readMethod
    const nextMethod = conditional && !negotiated ? conditionalReadMethod : readMethod
    const socket = await received
    if (!negotiated) controller.abort(new Error('selection switched'))
    if (end === 'deadline') {
      expect(await result).toMatchObject({ kind: 'request-timeout', method: firstMethod, timeoutMs: 300 })
    } else {
      if (end === 'peer disconnect') socket.terminate()
      else await client.close()
      expect(await result).toBeInstanceOf(TransportClosed)
    }
    if (negotiated) controller.abort(new Error('selection switched after disconnect'))
    if (end !== 'client close')
      await expect(invoke('A', new AbortController().signal)).resolves.toEqual(
        nextMethod === conditionalReadMethod
          ? unchanged
          : conditional
            ? { unchanged: false, file: readResult }
            : readResult,
      )
    expect(connections).toBe(end === 'peer disconnect' ? 2 : 1)
    expect(reads).toEqual(
      (end === 'client close' ? ['held'] : ['held', 'A']).map((path) => ({
        jsonrpc: '2.0',
        id: expect.any(Number),
        method: path === 'held' ? firstMethod : nextMethod,
        params: {
          sessionId: 's',
          path,
          ...((path === 'held' ? firstMethod : nextMethod) === conditionalReadMethod ? { revision } : {}),
        },
        ...(negotiated && path === 'held'
          ? { _meta: { [META_KEY]: { readRequestId: expect.any(String) } } }
          : {}),
      })),
    )
  },
)

it('round-trips text JSON and rejects pending RPC on actual peer termination', async () => {
  const s = await server()
  s.wss.on('connection', (socket) =>
    socket.on('message', (raw) => {
      const request = JSON.parse(raw.toString())
      if (request.method === 'drop') {
        socket.terminate()
        return
      }
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: request.params }))
    }),
  )
  let closed: CloseInfo | undefined
  const rpc = new RpcConnection(wsTransport({ url: s.url }), {
    requestTimeoutMs: 1000,
    onClose: (info) => {
      closed = info
    },
  })
  cleanup.push(() => rpc.close())
  await rpc.connect()
  expect(await rpc.request('echo', { text: '你好' })).toEqual({ text: '你好' })
  await expect(rpc.request('drop', {})).rejects.toBeInstanceOf(TransportClosed)
  expect(closed?.reason).toBe('eof')
})
it('uses the global WebSocket browser path on a real loopback connection', async () => {
  const s = await server()
  s.wss.on('connection', (socket) =>
    socket.on('message', (raw) => {
      const request = JSON.parse(raw.toString())
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: 'native' }))
    }),
  )
  const rpc = new RpcConnection(browserTransport({ url: s.url }), { requestTimeoutMs: 1000 })
  cleanup.push(() => rpc.close())
  await rpc.connect()
  expect(await rpc.request('echo', {})).toBe('native')
})
it('passes browser-compatible subprotocols without enabling browser headers', async () => {
  const s = await server()
  let protocol = ''
  s.wss.on('connection', (socket) => {
    protocol = socket.protocol
  })
  const transport = await browserTransport({ url: s.url, protocols: ['agnes-v1'] })({
    onMessage() {},
    onClose() {},
  })
  cleanup.push(() => transport.close())
  expect(protocol).toBe('agnes-v1')
})
it.each(['binary', 'invalid-json', 'invalid-utf8', 'oversize'])(
  'rejects actual inbound %s messages',
  async (mode) => {
    const s = await server()
    s.wss.on('connection', (socket) => {
      if (mode === 'binary') socket.send(Buffer.from('{"jsonrpc":"2.0","method":"x"}'))
      else if (mode === 'invalid-json') socket.send('secret malformed input')
      else if (mode === 'invalid-utf8') socket.send(Buffer.from([0xc3, 0x28]), { binary: false })
      else socket.send('中'.repeat(Math.floor(MAX_FRAME_BYTES / 3) + 1))
    })
    let resolve!: (info: CloseInfo) => void
    const ended = new Promise<CloseInfo>((done) => {
      resolve = done
    })
    const transport = await wsTransport({ url: s.url })({
      onMessage: () => {
        throw new Error('unexpected delivery')
      },
      onClose: resolve,
    })
    cleanup.push(() => transport.close())
    const info = await ended
    expect(info.reason).toBe('error')
    expect(info.error?.message).not.toContain('secret malformed input')
  },
)
it('measures outbound UTF-8 bytes before sending and leaves the socket usable after refusal', async () => {
  const s = await server()
  const received: string[] = []
  s.wss.on('connection', (socket) => socket.on('message', (raw) => received.push(raw.toString())))
  const transport = await wsTransport({ url: s.url })({ onMessage() {}, onClose() {} })
  cleanup.push(() => transport.close())
  await expect(
    transport.send({ jsonrpc: '2.0', method: 'x', params: '中'.repeat(Math.ceil(MAX_FRAME_BYTES / 3)) }),
  ).rejects.toBeInstanceOf(ProtocolViolation)
  expect(received).toEqual([])
  await transport.send({ jsonrpc: '2.0', method: 'ok' })
  await transport.close()
})
it('redacts a failed upgrade URL and can open a fresh factory afterwards', async () => {
  const http = createServer((_req, response) => {
    response.writeHead(403)
    response.end('peer secret')
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  cleanup.push(() => new Promise<void>((resolve) => http.close(() => resolve())))
  const address = http.address()
  if (!address || typeof address === 'string') throw new Error('missing HTTP socket')
  const failure = await wsTransport({ url: `ws://127.0.0.1:${address.port}/?token=private-marker` })({
    onMessage() {},
    onClose() {},
  }).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(TransportClosed)
  expect(String(failure)).not.toContain('private-marker')
  expect(String(failure)).not.toContain('peer secret')
  const s = await server()
  const transport: Transport = await wsTransport({ url: s.url })({ onMessage() {}, onClose() {} })
  cleanup.push(() => transport.close())
})

it('sends actual ping frames and treats a pong as liveness before a later half-open timeout', async () => {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, autoPong: false })
  await once(wss, 'listening')
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of wss.clients) socket.terminate()
        wss.close(() => resolve())
      }),
  )
  let pings = 0
  wss.on('connection', (socket) =>
    socket.on('ping', () => {
      if (++pings === 1) socket.pong()
    }),
  )
  const address = wss.address()
  if (!address || typeof address === 'string') throw new Error('missing ping socket')
  let resolve!: (info: CloseInfo) => void
  const ended = new Promise<CloseInfo>((done) => {
    resolve = done
  })
  const transport = await wsTransport({ url: `ws://127.0.0.1:${address.port}`, pingIntervalMs: 20 })({
    onMessage() {},
    onClose: resolve,
  })
  cleanup.push(() => transport.close())
  expect((await ended).error?.message).toBe('WebSocket ping timeout')
  expect(pings).toBe(3)
})
