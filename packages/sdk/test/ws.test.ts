import { getEventListeners, once } from 'node:events'
import { createServer } from 'node:http'
import { MAX_FRAME_BYTES, META_KEY, rpcError, type SessionWorkspaceChangesResult } from '@agnes/protocol'
import { afterEach, expect, it } from 'vitest'
import { type WebSocket, WebSocketServer } from 'ws'
import { ProtocolViolation, TransportClosed } from '../src/errors.js'
import { createClient as createBrowserClient } from '../src/index.browser.js'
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
const summaryMethod = '_agnes/v1/session.workspace.changeSummary'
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

async function changesServer(
  advertised: unknown,
  reconnected: unknown = advertised,
  summaryOffer?: { initial: unknown; reconnected?: unknown; holdReattach?: boolean },
) {
  const { wss, url } = await server()
  const reads: Array<{
    connection: number
    request: JsonRpcRequest
    answer: (body: { result: unknown } | { error: unknown }) => void
  }> = []
  const cancellations: JsonRpcRequest[] = []
  let connections = 0
  let active!: WebSocket
  let resumeAttach!: () => void
  const pausedAttach = new Promise<void>((resolve) => {
    resumeAttach = resolve
  })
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
                  [META_KEY]: {
                    sessionReadCancellation: connection === 1 ? advertised : reconnected,
                    workspaceChangeSummary:
                      connection === 1 ? summaryOffer?.initial : summaryOffer?.reconnected,
                  },
                },
              },
            },
          })
          break
        case '_agnes/v1/session.attach':
          if (connection > 1 && summaryOffer?.holdReattach)
            void pausedAttach.then(() =>
              answer({ result: { generation: 1, lastSeq: 0, resolvedProfileHash: null } }),
            )
          else answer({ result: { generation: connection, lastSeq: 0, resolvedProfileHash: null } })
          break
        case changesMethod:
        case summaryMethod:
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
  return { client, session, reads, cancellations, barrier, advance, drop, resumeAttach }
}

function changesReadId(request: JsonRpcRequest | undefined) {
  return (request?._meta?.[META_KEY] as { readRequestId?: string } | undefined)?.readRequestId
}

const emptyCount = { mode: 'count', count: 0, truncated: false, unrecorded: true }
const emptyMarks = { ...emptyCount, mode: 'marks', files: [] }
const fullChanges = {
  ...changesResult,
  scope: 'session',
  fromSeq: 1,
  toSeq: 4,
  truncated: true,
  files: [
    {
      path: 'A',
      kind: 'modified',
      basis: 'session',
      added: 0,
      removed: 0,
      diffStatus: 'available',
      freshness: 'current',
      afterRevision: changesResult.revision,
      currentRevision: changesResult.revision,
      effects: [
        {
          callSeq: 2,
          receiptSeq: 3,
          resultSeq: 4,
          toolUseId: 'write-a',
          tool: 'write',
          turn: 1,
          observedAt: changesResult.observedAt,
          decisionId: 'decision-a',
          enforcement: 'full',
        },
      ],
    },
  ],
} satisfies SessionWorkspaceChangesResult
const fullMarks = {
  mode: 'marks',
  count: 1,
  truncated: true,
  unrecorded: false,
  files: [{ path: 'A', kind: 'modified', added: 0, removed: 0 }],
}

it.each([
  { offer: undefined, cancellation: changesCapability, compact: false, tagged: true },
  { offer: 'true', cancellation: changesCapability, compact: false, tagged: true },
  { offer: true, cancellation: [summaryMethod.slice('_agnes/v1/'.length)], compact: true, tagged: false },
  { offer: true, cancellation: changesCapability, compact: true, tagged: true },
])('selects workspace summary and cancellation independently ($offer, $cancellation)', async (config) => {
  const { client, session, reads, barrier } = await changesServer(config.cancellation, undefined, {
    initial: config.offer,
  })
  const info = await client.initialize()
  const metadata = info.capabilities._meta as { [META_KEY]: Record<string, unknown> }
  metadata[META_KEY].workspaceChangeSummary = !config.compact
  metadata[META_KEY].sessionReadCancellation = config.tagged ? [] : changesCapability
  const result = session.workspaceChangeSummary('marks', { signal: new AbortController().signal })
  await barrier()
  expect(reads.map(({ request }) => [request.method, request.params, changesReadId(request)])).toEqual([
    config.compact
      ? [summaryMethod, { sessionId: 's', mode: 'marks' }, config.tagged ? expect.any(String) : undefined]
      : [changesMethod, { sessionId: 's', scope: 'session' }, config.tagged ? expect.any(String) : undefined],
  ])
  reads[0]?.answer({
    result: config.compact ? emptyMarks : { ...changesResult, fromSeq: 1, unrecorded: true },
  })
  await expect(result).resolves.toEqual(emptyMarks)
})

it('shares unfiltered full results while keeping filtered detail and projections separate', async () => {
  const { client, session, reads, barrier } = await changesServer(changesCapability, undefined, {
    initial: true,
  })
  const details = [session.workspaceChanges({ path: 'A' }), session.workspaceChanges({ scope: 'turn' })]
  details.push(session.workspaceChanges({ expectedRevision: 'r' }))
  await barrier()
  const full = session.workspaceChanges({ scope: 'session' })
  const equivalent = session.workspaceChanges()
  const marks = session.workspaceChangeSummary('marks')
  const otherMarks = session.workspaceChangeSummary('marks')
  const count = session.workspaceChangeSummary('count')
  const toJSON = () => {
    throw new Error('invalid input serialized')
  }
  await expect(session.workspaceChanges({ path: { toJSON } } as never)).rejects.toBeInstanceOf(
    ProtocolViolation,
  )
  await expect(session.workspaceChangeSummary('wrong' as never)).rejects.toBeInstanceOf(ProtocolViolation)
  await barrier()
  expect(reads.map(({ request }) => [request.method, request.params])).toEqual([
    [changesMethod, { sessionId: 's', path: 'A' }],
    [changesMethod, { sessionId: 's', scope: 'turn' }],
    [changesMethod, { sessionId: 's', expectedRevision: 'r' }],
    [changesMethod, { sessionId: 's', scope: 'session' }],
  ])
  const selected = {
    ...fullChanges,
    selected: { ...fullChanges.files[0], beforeRevision: changesResult.revision, diff: '+updated\n' },
  }
  reads[0]?.answer({ result: selected })
  for (const read of reads.slice(1)) read.answer({ result: fullChanges })
  const [list, twin, projected, projectedTwin] = await Promise.all([full, equivalent, marks, otherMarks])
  expect(list).toEqual(fullChanges)
  expect(twin.files).not.toBe(list.files)
  expect(projected).toEqual(fullMarks)
  expect(projectedTwin).not.toBe(projected)
  if (projected.mode === 'marks') projected.files.splice(0)
  expect(projectedTwin).toEqual(fullMarks)
  expect(list).toEqual(fullChanges)
  await expect(count).resolves.toEqual({ ...emptyCount, count: 1, truncated: true, unrecorded: false })
  await expect(Promise.all(details)).resolves.toEqual([selected, fullChanges, fullChanges])
  const otherHandle = new Session(client, session.id)
  await otherHandle.attach()
  const next = session.workspaceChangeSummary('marks')
  const independent = otherHandle.workspaceChangeSummary('count')
  await barrier()
  expect(reads.slice(4).map(({ request }) => [request.method, request.params])).toEqual([
    [summaryMethod, { sessionId: 's', mode: 'marks' }],
    [summaryMethod, { sessionId: 's', mode: 'count' }],
  ])
  reads[4]?.answer({ result: fullMarks })
  reads[5]?.answer({ result: emptyCount })
  await expect(next).resolves.toEqual(fullMarks)
  await expect(independent).resolves.toEqual(emptyCount)
})

it('keeps one newer marks flight for both modes when the older count drains', async () => {
  const { session, reads, cancellations, barrier, advance } = await changesServer(undefined, undefined, {
    initial: true,
  })
  const controller = new AbortController()
  const reason = new Error('selection changed')
  const old = expect(session.workspaceChangeSummary('count', { signal: controller.signal })).rejects.toBe(
    reason,
  )
  await barrier()
  await advance()
  const count = session.workspaceChangeSummary('count')
  const marks = session.workspaceChangeSummary('marks')
  controller.abort(reason)
  await old
  await barrier()
  expect(reads.map(({ request }) => request.params)).toEqual([{ sessionId: 's', mode: 'count' }])
  reads[0]?.answer({ result: emptyCount })
  await barrier()
  expect(reads.map(({ request }) => request.params)).toEqual([
    { sessionId: 's', mode: 'count' },
    { sessionId: 's', mode: 'marks' },
  ])
  reads[1]?.answer({ result: fullMarks })
  await expect(marks).resolves.toEqual(fullMarks)
  await expect(count).resolves.toEqual({ ...emptyCount, count: 1, truncated: true, unrecorded: false })
  expect(cancellations).toEqual([])
})

it('keeps reads independent until reattachment and accepts their same-connection replies', async () => {
  const { client, session, reads, barrier, drop, resumeAttach } = await changesServer(undefined, undefined, {
    initial: true,
    reconnected: true,
    holdReattach: true,
  })
  const disconnected = new Promise((resolve) => client.on('reconnecting', resolve))
  const reattached = new Promise((resolve) => client.on('reconnected', resolve))
  drop()
  await disconnected
  await client.initialize()
  const result = expect(
    Promise.all([session.workspaceChangeSummary('count'), session.workspaceChangeSummary('marks')]),
  ).resolves.toEqual([emptyCount, emptyMarks])
  await barrier()
  expect(reads.map(({ connection, request }) => [connection, request.params])).toEqual([
    [2, { sessionId: 's', mode: 'count' }],
    [2, { sessionId: 's', mode: 'marks' }],
  ])
  resumeAttach()
  await reattached
  reads[0]?.answer({ result: emptyCount })
  reads[1]?.answer({ result: emptyMarks })
  await result
})

it.each([
  { offer: true, result: emptyCount },
  { offer: true, result: { ...emptyMarks, count: 1 } },
  { offer: true, result: { ...emptyMarks, files: [{ path: 'A', kind: 'added', diff: 'extra' }] } },
  { offer: true, result: { ...emptyMarks, files: undefined } },
  { offer: true, result: { ...fullMarks, files: [{ path: 'nested/../A', kind: 'added' }] } },
  { offer: true, result: { ...fullMarks, count: 2, files: [...fullMarks.files, ...fullMarks.files] } },
  { offer: false, result: { ...fullChanges, scope: 'turn' } },
  {
    offer: false,
    result: { ...fullChanges, selected: { ...fullChanges.files[0], beforeRevision: changesResult.revision } },
  },
  { offer: false, result: { ...fullChanges, files: [{ ...fullChanges.files[0], effects: undefined }] } },
  { offer: false, result: { ...fullChanges, files: [{ ...fullChanges.files[0], effects: [] }] } },
  { offer: false, result: { ...fullChanges, files: [{ ...fullChanges.files[0], path: '../A' }] } },
])(
  'rejects malformed workspace summaries and legacy sources (negotiated $offer, $#)',
  async ({ offer, result }) => {
    const { session, reads, barrier } = await changesServer(undefined, undefined, { initial: offer })
    const failed = expect(session.workspaceChangeSummary('marks')).rejects.toBeInstanceOf(ProtocolViolation)
    await barrier()
    reads[0]?.answer({ result })
    await failed
    await barrier()
    expect(reads.map(({ request }) => request.method)).toEqual([offer ? summaryMethod : changesMethod])
  },
)

it.each([false, true])(
  'validates the same UTF-16 path limit for workspace marks (negotiated %s)',
  async (offer) => {
    const { session, reads, barrier } = await changesServer(undefined, undefined, { initial: offer })
    const marksWithPath = (path: string) => ({
      ...fullMarks,
      files: [{ ...fullMarks.files[0], path }],
    })
    const response = (path: string) =>
      offer ? marksWithPath(path) : { ...fullChanges, files: [{ ...fullChanges.files[0], path }] }
    const path = '📄'.repeat(2048)
    const allowed = session.workspaceChangeSummary('marks')
    await barrier()
    reads[0]?.answer({ result: response(path) })
    await expect(allowed).resolves.toEqual(marksWithPath(path))

    const denied = expect(session.workspaceChangeSummary('marks')).rejects.toBeInstanceOf(ProtocolViolation)
    await barrier()
    reads[1]?.answer({ result: response(`${path}a`) })
    await denied
    await barrier()
    expect(reads).toHaveLength(2)
  },
)

it('preserves omitted line counts and coverage when projecting a legacy response', async () => {
  const { session, reads, barrier } = await changesServer(undefined)
  const [sample] = fullChanges.files
  if (!sample) throw new Error('missing workspace change fixture')
  const { added: _added, removed: _removed, ...file } = sample
  const result = session.workspaceChangeSummary('marks')
  await barrier()
  reads[0]?.answer({
    result: { ...fullChanges, unrecorded: true, files: [{ ...file, diffStatus: 'binary' }] },
  })
  await expect(result).resolves.toEqual({
    ...fullMarks,
    unrecorded: true,
    files: [{ path: 'A', kind: 'modified' }],
  })
})

it('uses the Worker byte budget before the full-list revision is filled in', async () => {
  const { session, reads, barrier } = await changesServer(undefined)
  const [sample] = fullChanges.files
  const effect = sample?.effects[0]
  if (!sample || !effect) throw new Error('missing workspace change fixture')
  const payload = {
    ...fullChanges,
    files: Array.from({ length: 50 }, (_, i) => ({
      ...sample,
      path: `reports/${i}.md`,
      effects: Array.from({ length: 55 }, () => ({ ...effect, decisionId: '' })),
    })),
  }
  const budget = 750 * 1024 - 128
  const bytesWithoutRevision = () => Buffer.byteLength(JSON.stringify({ ...payload, revision: '' }))
  let remaining = budget - bytesWithoutRevision()
  for (const file of payload.files) {
    for (const evidence of file.effects) {
      const bytes = Math.min(128, remaining)
      evidence.decisionId = 'd'.repeat(bytes)
      remaining -= bytes
    }
  }
  expect(bytesWithoutRevision()).toBe(budget)
  const allowed = session.workspaceChangeSummary('count')
  await barrier()
  reads[0]?.answer({ result: payload })
  await expect(allowed).resolves.toEqual({
    mode: 'count',
    count: 50,
    truncated: true,
    unrecorded: false,
  })
  const denied = expect(session.workspaceChangeSummary('count')).rejects.toBeInstanceOf(ProtocolViolation)
  await barrier()
  const [first] = payload.files
  if (!first) throw new Error('missing fixture file')
  first.path += 'x'
  expect(bytesWithoutRevision()).toBe(budget + 1)
  reads[1]?.answer({ result: payload })
  await denied
})

it('sends smaller loopback WebSocket responses for count and combined marks', async () => {
  const [sample] = fullChanges.files
  const effect = sample?.effects[0]
  if (!sample || !effect) throw new Error('missing workspace change fixture')
  const payload = {
    ...fullChanges,
    files: Array.from({ length: 50 }, (_, i) => ({
      ...sample,
      path: `reports/记录-${i}.md`,
      effects: Array.from({ length: 5 }, (_, j) => ({
        ...effect,
        toolUseId: `write-${i}-${j}`,
        callSeq: 3 * (i * 5 + j) + 1,
        receiptSeq: 3 * (i * 5 + j) + 2,
        resultSeq: 3 * (i * 5 + j) + 3,
      })),
    })).reverse(),
    toSeq: 750,
  }
  const count = { ...emptyCount, count: payload.files.length, truncated: true, unrecorded: false }
  const marks = {
    ...count,
    mode: 'marks',
    files: payload.files.map(({ path, kind, added, removed }) => ({ path, kind, added, removed })),
  }
  const variants = [
    {
      advertised: false,
      method: changesMethod,
      invoke: (s: Session) => s.workspaceChanges(),
    },
    {
      advertised: false,
      method: changesMethod,
      invoke: (s: Session) => s.workspaceChangeSummary('count'),
    },
    {
      advertised: false,
      method: changesMethod,
      invoke: (s: Session) =>
        Promise.all([s.workspaceChangeSummary('count'), s.workspaceChangeSummary('marks')]),
    },
    {
      advertised: true,
      method: summaryMethod,
      invoke: (s: Session) => s.workspaceChangeSummary('count'),
    },
    {
      advertised: true,
      method: summaryMethod,
      invoke: (s: Session) =>
        Promise.all([s.workspaceChangeSummary('count'), s.workspaceChangeSummary('marks')]),
    },
  ]
  const responseSizes: number[] = []
  for (const variant of variants) {
    const { wss, url } = await server()
    const frames: Array<{ method: string; responseBytes: number }> = []
    const initialize = {
      protocolVersion: 1,
      agentCapabilities: { _meta: { [META_KEY]: { workspaceChangeSummary: variant.advertised } } },
    }
    wss.on('connection', (socket) => {
      socket.on('message', (raw) => {
        const request = JSON.parse(raw.toString()) as JsonRpcRequest
        const { id, method } = request
        const responses: Record<string, unknown> = {
          initialize,
          '_agnes/v1/session.attach': { generation: 1, lastSeq: 0, resolvedProfileHash: null },
          [changesMethod]: payload,
          [summaryMethod]:
            (request.params as { mode?: string } | undefined)?.mode === 'count' ? count : marks,
        }
        const response = JSON.stringify({ jsonrpc: '2.0', id, result: responses[method] ?? {} })
        socket.send(response)
        if (method === changesMethod || method === summaryMethod)
          frames.push({ method, responseBytes: Buffer.byteLength(response) })
      })
    })
    const client = createClient({ transport: { kind: 'ws', url }, journal: memoryJournal() })
    cleanup.push(() => client.close())
    const session = await client.session.load('s')
    await session.attach()
    await variant.invoke(session)
    expect(frames.map(({ method }) => method)).toEqual([variant.method])
    responseSizes.push(frames.reduce((sum, frame) => sum + frame.responseBytes, 0))
  }
  const [ordinary, legacy, legacyPair, compactCount, compactMarks] = responseSizes
  expect(legacy).toBe(ordinary)
  expect(legacyPair).toBe(ordinary)
  expect(compactMarks).toBeLessThan(legacy ?? 0)
  expect(compactCount).toBeLessThan(compactMarks ?? 0)
})

it('merges same-batch count and marks and cancels only after the last consumer leaves', async () => {
  const { session, reads, cancellations, barrier } = await changesServer(changesCapability, undefined, {
    initial: true,
  })
  const first = new AbortController()
  const second = new AbortController()
  const reason = new Error('selection changed')
  const count = expect(session.workspaceChangeSummary('count', { signal: first.signal })).rejects.toBe(reason)
  const marks = expect(session.workspaceChangeSummary('marks', { signal: second.signal })).rejects.toBe(
    reason,
  )
  await barrier()
  expect(reads.map(({ request }) => request.params)).toEqual([{ sessionId: 's', mode: 'marks' }])
  first.abort(reason)
  await count
  await barrier()
  expect(cancellations).toEqual([])
  second.abort(reason)
  await marks
  await barrier()
  expect(cancellations.map(({ params }) => params)).toEqual([
    { sessionId: 's', requestId: changesReadId(reads[0]?.request) },
  ])
  const next = session.workspaceChangeSummary('count')
  await barrier()
  expect(reads.map(({ request }) => request.params)).toEqual([
    { sessionId: 's', mode: 'marks' },
    { sessionId: 's', mode: 'count' },
  ])
  reads[0]?.answer({ result: emptyMarks })
  reads[1]?.answer({ result: emptyCount })
  await expect(next).resolves.toEqual(emptyCount)
})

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
  { advertised: undefined, summary: false },
  { advertised: undefined, summary: true },
  {
    advertised: ['session.workspace.browse', 'session.workspace.list', 'session.workspace.read'],
    summary: false,
  },
  { advertised: [null, ...changesCapability], summary: false },
])(
  'waits for an actual legacy changes reply even after all old consumers leave ($advertised)',
  async ({ advertised, summary }) => {
    const { session, reads, cancellations, barrier, advance } = await changesServer(advertised)
    const invoke = (signal: AbortSignal) =>
      summary ? session.workspaceChangeSummary('marks', { signal }) : session.workspaceChanges({}, { signal })
    const oldController = new AbortController()
    const queuedController = new AbortController()
    const reason = new Error('selection changed')
    const old = invoke(oldController.signal).catch((error: unknown) => error)
    await barrier()
    expect(reads).toHaveLength(1)
    await advance()
    const queued = invoke(queuedController.signal).catch((error: unknown) => error)
    await barrier()
    queuedController.abort(reason)
    oldController.abort(reason)
    await expect(Promise.all([old, queued])).resolves.toEqual([reason, reason])
    await barrier()
    expect(reads).toHaveLength(1)

    const fresh = invoke(new AbortController().signal)
    await barrier()
    expect(reads).toHaveLength(1)
    reads[0]?.answer({ error: changesDenied })
    await barrier()
    expect(reads).toHaveLength(2)
    reads[1]?.answer({ result: { ...changesResult, toSeq: 1 } })
    await expect(fresh).resolves.toEqual(
      summary ? { ...emptyMarks, unrecorded: false } : { ...changesResult, toSeq: 1 },
    )
    expect(cancellations).toEqual([])
    const params = summary ? { sessionId: 's', scope: 'session' } : { sessionId: 's' }
    expect(
      reads.map(({ request }) => ({ method: request.method, params: request.params, meta: request._meta })),
    ).toEqual([
      { method: changesMethod, params, meta: undefined },
      { method: changesMethod, params, meta: undefined },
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

it.each([
  ['worker generation', false],
  ['connection', false],
  ['connection', true],
  ['worker generation', true],
] as const)(
  'fences changes waiting on an obsolete %s (summary: %s) and preserves later refusals',
  async (replacement, summary) => {
    const { client, session, reads, cancellations, barrier, advance, drop } = await changesServer(
      changesCapability,
      ['session.workspace.browse'],
      { initial: summary, reconnected: false },
    )
    const invoke = (signal?: AbortSignal) => {
      const options = signal ? { signal } : undefined
      return summary
        ? session.workspaceChangeSummary('marks', options)
        : session.workspaceChanges({}, options)
    }
    const offeredMethod = summary ? summaryMethod : changesMethod
    const controller = new AbortController()
    const old = invoke(controller.signal).catch((error: unknown) => error)
    await barrier()
    await advance()
    const queued = invoke().catch((error: unknown) => error)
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
      reads[0]?.answer({ result: summary ? emptyMarks : changesResult })
      await expect(queued).resolves.toMatchObject({ kind: 'protocol-violation' })
    }
    await barrier()
    expect(reads.map(({ request }) => request.method)).toEqual([offeredMethod])
    expect(cancellations).toEqual([])

    const refusedController = new AbortController()
    const refused = invoke(refusedController.signal)
    const denied = expect(refused).rejects.toMatchObject({
      code: changesDenied.code,
      data: changesDenied.data,
    })
    await barrier()
    expect(reads).toHaveLength(2)
    expect(reads[1]?.connection).toBe(replacement === 'connection' ? 2 : 1)
    const newMethod = replacement === 'connection' ? changesMethod : offeredMethod
    expect(reads[1]?.request.method).toBe(newMethod)
    expect(changesReadId(reads[1]?.request)).toEqual(
      replacement === 'connection' ? undefined : expect.any(String),
    )
    reads[1]?.answer({ error: changesDenied })
    await denied
    expect(getEventListeners(refusedController.signal, 'abort')).toEqual([])
    await barrier()
    expect(reads).toHaveLength(2)
    const retried = invoke()
    await barrier()
    expect(reads[2]?.request._meta).toBeUndefined()
    const marks = { ...emptyMarks, unrecorded: false }
    reads[2]?.answer({ result: newMethod === summaryMethod ? marks : changesResult })
    await expect(retried).resolves.toEqual(summary ? marks : changesResult)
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
          if (reads.length >= 5)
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
    await expect(session[calls[0]]('refused', { signal: rejected.signal })).resolves.toEqual(
      resultFor(methods[0]),
    )
    expect(readId(reads[3])).toEqual(expect.any(String))
    expect(reads[4]).toMatchObject({ method: methods[0], params: { sessionId: 's', path: 'refused' } })
    rejected.abort()
    await expect(session[calls[0]]('A', { signal: new AbortController().signal })).resolves.toEqual(
      resultFor(methods[0]),
    )
    expect(reads[4]?._meta).toBeUndefined()
    expect(reads[5]?._meta).toBeUndefined()
    expect(cancellations).toEqual([
      {
        jsonrpc: '2.0',
        id: expect.any(Number),
        method: cancelReadMethod,
        params: { sessionId: 's', requestId: readId(reads[0]) },
      },
    ])
    expect(reads).toHaveLength(6)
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

it('binds conditional preview and summary cancellation to the first attach over the browser socket', async () => {
  const s = await server()
  const frames: JsonRpcRequest[] = []
  const attach = '_agnes/v1/session.attach'
  const summary = { mode: 'count', count: 0, truncated: false, unrecorded: false }
  const revision = 'a'.repeat(64)
  let receiveRead!: () => void
  const gotReads = new Promise<void>((resolve) => {
    receiveRead = resolve
  })
  let receiveCancel!: () => void
  const gotCancels = new Promise<void>((resolve) => {
    receiveCancel = resolve
  })
  s.wss.on('connection', (socket) =>
    socket.on('message', (raw) => {
      const request = JSON.parse(raw.toString()) as JsonRpcRequest
      frames.push(request)
      switch (request.method) {
        case 'initialize':
          reply(socket, request.id, {
            result: {
              protocolVersion: 1,
              agentCapabilities: { _meta: { [META_KEY]: { workspaceReadOnAttach: true } } },
            },
          })
          break
        case attach:
          reply(socket, request.id, {
            result: {
              generation: 1,
              lastSeq: 0,
              resolvedProfileHash: null,
              ...((request.params as { workspaceReadOnAttach?: true }).workspaceReadOnAttach && {
                workspaceReadOnAttach: { workspaceReadIfChanged: true, workspaceChangeSummary: true },
              }),
            },
          })
          break
        case conditionalReadMethod:
        case summaryMethod:
          if (
            frames.filter(({ method }) => method === conditionalReadMethod || method === summaryMethod)
              .length === 2
          )
            receiveRead()
          break
        case cancelReadMethod:
          reply(socket, request.id, { result: { cancelled: true } })
          if (frames.filter(({ method }) => method === cancelReadMethod).length === 2) receiveCancel()
          break
        case readMethod:
          reply(socket, request.id, { result: readResult })
          break
        case changesMethod:
          reply(socket, request.id, { result: changesResult })
          break
        case browseMethod:
        case listMethod:
          reply(socket, request.id, { result: browseResult })
          break
      }
    }),
  )
  const client = createBrowserClient({
    transport: { kind: 'ws', url: s.url },
    journal: memoryJournal(),
  })
  cleanup.push(() => client.close())

  const session = await client.session.attach('s')
  const controller = new AbortController()
  const conditional = session.workspaceReadIfChanged('A', revision, { signal: controller.signal })
  const changes = session.workspaceChangeSummary('count', { signal: controller.signal })
  const aborted = [conditional, changes].map((read) =>
    expect(read).rejects.toMatchObject({ name: 'AbortError' }),
  )
  await gotReads
  controller.abort()
  await Promise.all(aborted)
  await gotCancels

  const other = await client.session.attach('other')
  await expect(
    other.workspaceReadIfChanged('A', revision, { signal: new AbortController().signal }),
  ).resolves.toEqual({
    unchanged: false,
    file: readResult,
  })
  await expect(
    other.workspaceChangeSummary('count', { signal: new AbortController().signal }),
  ).resolves.toEqual(summary)
  await expect(session.workspaceBrowse('', { signal: new AbortController().signal })).resolves.toEqual(
    browseResult,
  )
  await expect(session.workspaceList('', { signal: new AbortController().signal })).resolves.toEqual(
    browseResult,
  )
  const reads = frames.filter(({ method }) => method === conditionalReadMethod || method === summaryMethod)
  expect(frames.map(({ method }) => method)).toEqual([
    'initialize',
    attach,
    conditionalReadMethod,
    summaryMethod,
    cancelReadMethod,
    cancelReadMethod,
    attach,
    readMethod,
    changesMethod,
    browseMethod,
    listMethod,
  ])
  expect(reads.map(({ params }) => params)).toEqual([
    { sessionId: 's', path: 'A', revision },
    { sessionId: 's', mode: 'count' },
  ])
  const ids = reads.map(
    ({ _meta }) => (_meta?.[META_KEY] as { readRequestId?: string } | undefined)?.readRequestId,
  )
  expect(ids).toEqual([expect.any(String), expect.any(String)])
  expect(ids[0]).not.toBe(ids[1])
  expect(frames.filter(({ method }) => method === cancelReadMethod).map(({ params }) => params)).toEqual(
    expect.arrayContaining(ids.map((requestId) => ({ sessionId: 's', requestId }))),
  )
  expect(frames.slice(-4).map(({ _meta }) => _meta)).toEqual([undefined, undefined, undefined, undefined])
})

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
