import type { ChildProcess } from 'node:child_process'
import { EventEmitter, getEventListeners } from 'node:events'
import type { Socket } from 'node:net'
import { type PermissionContext, permissionEffectAdmission, rpcError } from '@agnes/protocol'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { SharedSessionChannel } from '../../worker-runtime/src/shared-session-channel.js'
import { encodeFrame } from '../src/supervisor/framing.js'
import { RemoteSession } from '../src/supervisor/remote-session.js'
import { WorkerLink } from '../src/supervisor/worker-link.js'
import { closeUnpublishedSession, fenceWorker } from '../src/supervisor/worker-process-exit.js'

class FakeSocket extends EventEmitter {
  readonly writes: Buffer[] = []

  write(chunk: Buffer): boolean {
    this.writes.push(chunk)
    this.emit('write', chunk)
    return true
  }

  end(): this {
    return this
  }

  reply(
    requestId: string,
    value: { result?: unknown; error?: { code: string; message: string } },
    sessionKey?: string,
  ): void {
    this.emit('data', encodeFrame({ kind: 'reply', requestId, ...value, sessionKey }))
  }

  lastFrame(): { requestId: string; kind: string } {
    return JSON.parse(String(this.writes.at(-1)))
  }
}

function setup(onActivity?: (sessionKey: string) => void) {
  const socket = new FakeSocket()
  const link = new WorkerLink(socket as unknown as Socket, {
    onEvent() {},
    async onRequest() {},
    ...(onActivity ? { onActivity } : {}),
  })
  return { link, socket }
}

afterEach(() => vi.useRealTimers())

const sessionWorkerHello = {
  kind: 'hello',
  token: 'token',
  workerKey: '@shared',
  workerKind: 'session',
  workerGeneration: 1,
  profileHash: 'profile',
}
const browseWorkerHello = { ...sessionWorkerHello, sessionReadCancellation: ['session.workspace.browse'] }
const workspaceReadWorkerHello = {
  ...browseWorkerHello,
  sessionReadCancellationAdditional: ['session.workspace.list', 'session.workspace.read'],
}
const compactWorkspaceWorkerHello = { ...workspaceReadWorkerHello, workspaceReadIfChanged: true } as const
const workspaceChangesWorkerHello = {
  ...workspaceReadWorkerHello,
  sessionWorkspaceChangesCancellation: true,
} as const
const workspaceSummaryWorkerHello = { ...workspaceChangesWorkerHello, workspaceChangeSummary: true } as const
const workspaceBatchWorkerHello = { ...workspaceReadWorkerHello, workspaceListBatch: true } as const

describe('WorkerLink MCP boot registration', () => {
  const row = { serverId: 'slow', revision: 'a'.repeat(64), installation: 1, remainingMs: 4_000 }
  const resources = { snapshotRevision: 'b'.repeat(64), skills: [], mcp: [] }
  const oldHello = { ...sessionWorkerHello, resources, mcpObservation: 'c'.repeat(32) }
  const registration = { snapshotRevision: resources.snapshotRevision, rows: [row] }
  const hello = { ...oldHello, mcpBootRegistration: registration }
  const managerStatus = {
    serverId: 'slow',
    connectionState: 'ready',
    observedRevision: row.revision,
    catalogRevision: 'd'.repeat(64),
    toolCount: 1,
    observedAt: '2026-01-01T00:00:00.000Z',
  }
  const invalidTargets: [string, unknown[]][] = [
    ['empty target set', []],
    ['duplicate server', [row, { ...row, installation: 2 }]],
    ['duplicate installation', [row, { ...row, serverId: 'offline' }]],
    ['invalid definition revision', [{ ...row, revision: 'old' }]],
    ['invalid server ID', [{ ...row, serverId: 'https://fixture.invalid/' }]],
    ['invalid installation', [{ ...row, installation: 0 }]],
    ['elapsed budget', [{ ...row, remainingMs: 0 }]],
    ['fresh budget above cap', [{ ...row, remainingMs: 10_001 }]],
    ['unexpected private data', [{ ...row, url: 'https://fixture.invalid/' }]],
  ]

  it('accepts the old negotiated hello and rejects a later hello that adds proof', async () => {
    const { link, socket } = setup()
    socket.emit('data', encodeFrame(oldHello))
    expect(await link.hello).not.toHaveProperty('mcpBootRegistration')
    socket.emit('data', encodeFrame(hello))
    await vi.waitFor(() => expect(link.alive).toBe(false))
  })

  it.each<[string, object]>([
    ['missing invitation', { mcpObservation: undefined }],
    ['missing resources', { resources: undefined }],
    ['wrong snapshot', { resources: { ...resources, snapshotRevision: 'd'.repeat(64) } }],
    ['service Worker', { workerKind: 'service', workerKey: 'helper' }],
    ['manager status', { resources: { ...resources, mcp: [managerStatus] } }],
    ['null proof', { mcpBootRegistration: null }],
    ...invalidTargets.map(([description, rows]): [string, object] => [
      description,
      { mcpBootRegistration: { ...registration, rows } },
    ]),
  ])('rejects %s on the first hello', async (_description, changes) => {
    const { link, socket } = setup()
    socket.emit('data', encodeFrame({ ...hello, ...changes }))
    await vi.waitFor(() => expect(link.alive).toBe(false))
    expect(JSON.parse(String(socket.writes.at(-1)))).toMatchObject({ kind: 'close' })
  })
})

async function openBrowseSession(
  { link, socket }: ReturnType<typeof setup>,
  key = 'session-a',
  generation = 1,
) {
  const channel = link.session(key, {
    binding: {
      version: 1,
      sessionKey: key,
      workspaceId: 'a'.repeat(64),
      revision: 1,
      canonicalRoot: '/work',
    },
  })
  socket.reply(
    socket.lastFrame().requestId,
    {
      result: { sessionKey: key, writerRunId: 'writer', generation, lastSeq: 0 },
    },
    key,
  )
  await channel.hello
  return { channel, remote: new RemoteSession(key, 'writer', generation, channel, '/work') }
}

async function setupBrowse(
  workerGeneration = 1,
  helloFrame: typeof browseWorkerHello & {
    sessionReadCancellationAdditional?: string[]
    sessionWorkspaceChangesCancellation?: true
    sessionUIOpeningCancellation?: true
    workspaceReadIfChanged?: true
    workspaceChangeSummary?: true
    workspaceListBatch?: true
  } = browseWorkerHello,
  onActivity?: (sessionKey: string) => void,
) {
  const connection = setup(onActivity)
  connection.socket.emit('data', encodeFrame({ ...helloFrame, workerGeneration }))
  connection.link.admit(await connection.link.hello)
  const session = await openBrowseSession(connection)
  const binding = session.remote.sessionReadCancellationBinding
  if (binding === undefined) throw new Error('browse worker did not publish its binding')
  return { ...connection, ...session, binding }
}

describe('WorkerLink workspace list batches', () => {
  const input = {
    items: [
      { path: '', requestId: 'root' },
      { path: 'slow', requestId: 'slow' },
    ],
  }
  const cancelled = 'SESSION_READ_CANCELLED'
  const unavailable = { data: { code: 'SESSION_WORKSPACE_LIST_BATCH_UNAVAILABLE' } }
  const invalid = { data: { code: 'RESULT_INVALID' } }
  const directory = (path: string, index: number) => ({
    index,
    result: {
      path,
      observedAt: '2025-01-01T00:00:00Z',
      revision: 'rev',
      truncated: false,
      gitStatus: 'not-repository',
      entries: [{ name: 'synthetic.txt', kind: 'file' }],
    },
  })
  const reply = { items: [directory('', 0), directory('slow', 1)] }

  async function batchFixture(onActivity?: (sessionKey: string) => void) {
    const fixture = await setupBrowse(1, workspaceBatchWorkerHello, onActivity)
    const worker = fixture.link.workspaceListBatchBinding()
    const binding = worker && fixture.remote.workspaceListBatchAccess(worker)
    if (!binding) throw new Error('list batch access unavailable')
    const lifetime = new AbortController()
    const items = input.items.map(() => new AbortController())
    const access = { binding, signal: lifetime.signal, itemSignals: items.map(({ signal }) => signal) }
    return { ...fixture, worker, access, lifetime, items }
  }

  it('neither admits a copied or late offer nor changes ordinary list on a mixed-version link', async () => {
    for (const offered of [false, true]) {
      const { link, socket } = setup()
      socket.emit('data', encodeFrame(offered ? workspaceBatchWorkerHello : workspaceReadWorkerHello))
      const hello = await link.hello
      link.admit({ ...hello, workspaceListBatch: true })
      expect(link.workspaceListBatchBinding()).toBeUndefined()
      link.admit(hello)
      const { remote } = await openBrowseSession({ link, socket })
      const worker = link.workspaceListBatchBinding()
      expect(typeof worker === 'symbol').toBe(offered)
      socket.emit('data', encodeFrame(offered ? workspaceReadWorkerHello : workspaceBatchWorkerHello))
      const ping = link.command('ping', {})
      socket.reply(socket.lastFrame().requestId, { result: true })
      await ping
      expect(link.workspaceListBatchBinding()).toBe(worker)
      expect(remote.sessionReadCancellationMethods).toEqual([
        'session.workspace.browse',
        'session.workspace.list',
        'session.workspace.read',
      ])
      const binding = remote.sessionReadCancellationBinding
      if (!binding) throw new Error('ordinary list binding unavailable')
      const signal = new AbortController().signal
      await expect(
        remote.workspaceListBatch(input, { binding, signal, itemSignals: [] }),
      ).rejects.toMatchObject(unavailable)
      const read = remote.workspaceFiles('list', '', false, { binding, signal })
      const { requestId } = socket.lastFrame()
      expect(socket.lastFrame()).toMatchObject({ method: 'workspaceFiles', cancellableRead: true })
      socket.reply(requestId, { result: 'ordinary' }, remote.key)
      await expect(read).resolves.toBe('ordinary')
    }
  })

  it('compacts pre-cancelled indices before writing and reconstructs the original order', async () => {
    const { link, channel, socket, remote, access, items } = await batchFixture()
    await expect(channel.command('workspaceListBatch', input)).rejects.toMatchObject(unavailable)
    await expect(link.commandForSession(remote.key, 'workspaceListBatch', input)).rejects.toMatchObject(
      unavailable,
    )
    items[0]?.abort()
    const read = remote.workspaceListBatch(input, access)
    const { requestId } = socket.lastFrame()
    expect(socket.lastFrame()).toEqual({
      kind: 'command',
      requestId,
      sessionKey: remote.key,
      method: 'workspaceListBatch',
      cancellableRead: true,
      params: { sessionId: remote.key, items: [input.items[1]] },
    })
    socket.reply(requestId, { result: { items: [directory('slow', 0)] } }, remote.key)
    await expect(read).resolves.toEqual({ items: [{ index: 0, error: cancelled }, directory('slow', 1)] })
    items[1]?.abort()
    const before = socket.writes.length
    await expect(remote.workspaceListBatch(input, access)).resolves.toEqual({
      items: [
        { index: 0, error: cancelled },
        { index: 1, error: cancelled },
      ],
    })
    expect(socket.writes).toHaveLength(before)
  })

  it('cancels a finished directory waiting behind a slow sibling without affecting ordinary reads', async () => {
    const { socket, remote, access, items, binding } = await batchFixture()
    const read = remote.workspaceListBatch(input, access)
    const { requestId } = socket.lastFrame()
    const sibling = remote.workspaceFiles('list', 'another', false, {
      binding,
      signal: new AbortController().signal,
    })
    const ordinaryId = socket.lastFrame().requestId
    items[0]?.abort()
    expect(socket.lastFrame()).toEqual({
      kind: 'session.read.cancelItem',
      requestId,
      sessionKey: remote.key,
      index: 0,
    })
    socket.reply(ordinaryId, { result: 'another' }, remote.key)
    await expect(sibling).resolves.toBe('another')
    socket.reply(requestId, { result: reply }, remote.key)
    await expect(read).resolves.toEqual({ items: [{ index: 0, error: cancelled }, directory('slow', 1)] })
    const before = socket.writes.length
    items[1]?.abort()
    expect(socket.writes).toHaveLength(before)
    for (const signal of access.itemSignals) expect(getEventListeners(signal, 'abort')).toEqual([])
  })

  it('rechecks a cancellation during input preparation and addresses remaining items by wire index', async () => {
    const { socket, remote, access } = await batchFixture()
    const controllers = Array.from({ length: 4 }, () => new AbortController())
    const [pre, first, second, last] = controllers
    const request = {
      items: [
        {
          get path() {
            pre?.abort()
            return ''
          },
          requestId: 'root',
        },
        { path: 'one', requestId: 'one' },
        { path: 'two', requestId: 'two' },
        { path: 'three', requestId: 'three' },
      ],
    }
    const before = socket.writes.length
    socket.once('write', () => second?.abort())
    const read = remote.workspaceListBatch(request, {
      ...access,
      itemSignals: controllers.map(({ signal }) => signal),
    })
    const frames = socket.writes.slice(before).map((frame) => JSON.parse(String(frame)))
    const [command] = frames
    const { requestId } = command
    expect(frames).toEqual([
      expect.objectContaining({
        kind: 'command',
        params: { sessionId: remote.key, items: request.items.slice(1) },
      }),
      { kind: 'session.read.cancelItem', requestId, sessionKey: remote.key, index: 1 },
    ])
    socket.reply(
      requestId,
      {
        result: {
          items: [directory('one', 0), directory('two', 1), { index: 2, error: 'WORKSPACE_PATH_NOT_FOUND' }],
        },
      },
      remote.key,
    )
    await expect(read).resolves.toEqual({
      items: [
        { index: 0, error: cancelled },
        directory('one', 1),
        { index: 2, error: cancelled },
        { index: 3, error: 'WORKSPACE_PATH_NOT_FOUND' },
      ],
    })
    first?.abort()
    last?.abort()
    expect(socket.writes).toHaveLength(before + 2)
  })

  it('redacts cancellation after the reply arrives and before the result is handed off', async () => {
    let abortAfterReply = () => {}
    const { socket, remote, access, items } = await batchFixture(() => abortAfterReply())
    const read = remote.workspaceListBatch(input, access)
    const { requestId } = socket.lastFrame()
    const before = socket.writes.length
    abortAfterReply = () => items[0]?.abort()
    socket.reply(requestId, { result: reply }, remote.key)
    await expect(read).resolves.toEqual({ items: [{ index: 0, error: cancelled }, directory('slow', 1)] })
    expect(socket.writes).toHaveLength(before)
  })

  it('settles all item cancellations with a whole-command cancellation and ignores the late reply', async () => {
    const { socket, remote, access, items } = await batchFixture()
    const read = remote.workspaceListBatch(input, access)
    const { requestId } = socket.lastFrame()
    for (const item of items) item.abort()
    expect(socket.lastFrame()).toEqual({ kind: 'session.read.cancel', requestId, sessionKey: remote.key })
    await expect(read).resolves.toEqual({
      items: [
        { index: 0, error: cancelled },
        { index: 1, error: cancelled },
      ],
    })
    socket.reply(requestId, { result: reply }, remote.key)
    const next = remote.workspaceListBatch(input, {
      ...access,
      itemSignals: input.items.map(() => new AbortController().signal),
    })
    expect(socket.lastFrame().requestId).not.toBe(requestId)
    socket.reply(socket.lastFrame().requestId, { result: reply }, remote.key)
    await expect(next).resolves.toEqual(reply)
  })

  it.each(['caller', 'timeout', 'replacement', 'session close', 'worker close', 'write failure'] as const)(
    'settles and removes item listeners on %s',
    async (stop) => {
      vi.useFakeTimers()
      const { socket, link, channel, worker, remote, access, items, lifetime } = await batchFixture()
      const failure = new Error('cancelled batch fixture')
      if (stop === 'write failure')
        socket.once('write', () => {
          throw failure
        })
      const start = socket.writes.length
      const handled = remote.workspaceListBatch(input, access).catch((error: unknown) => error)
      const command = JSON.parse(String(socket.writes[start]))
      const { requestId } = command
      if (stop === 'caller') lifetime.abort(failure)
      if (stop === 'timeout') await vi.advanceTimersByTimeAsync(30_000)
      if (stop === 'replacement') {
        const next = await openBrowseSession({ link, socket }, remote.key, 2)
        expect(worker && remote.workspaceListBatchAccess(worker)).toBeUndefined()
        await expect(next.remote.workspaceListBatch(input, access)).rejects.toMatchObject(unavailable)
      }
      if (stop === 'session close') {
        const close = channel.closeSession('closed fixture')
        socket.reply(socket.lastFrame().requestId, { result: {} }, remote.key)
        await close
      }
      if (stop === 'worker close') link.close('stop fixture')
      const expected = {
        caller: failure,
        timeout: { data: { code: cancelled } },
        replacement: new Error('worker session replaced'),
        'session close': new Error('closed fixture'),
        'worker close': new Error('worker link closed'),
        'write failure': failure,
      }[stop]
      await expect(handled).resolves.toMatchObject(expected)
      expect(JSON.parse(String(socket.writes[start + 1]))).toEqual(
        stop === 'worker close'
          ? { kind: 'close', reason: 'stop fixture' }
          : { kind: 'session.read.cancel', requestId, sessionKey: remote.key },
      )
      const before = socket.writes.length
      for (const item of items) {
        expect(getEventListeners(item.signal, 'abort')).toEqual([])
        item.abort()
      }
      socket.reply(requestId, { result: reply }, remote.key)
      expect(socket.writes).toHaveLength(before)
    },
  )

  it('rejects invalid paths, duplicate IDs, outer read IDs and pre-aborted batches before writing', async () => {
    const { socket, remote, access, lifetime } = await batchFixture()
    const before = socket.writes.length
    for (const invalidInput of [
      { items: [] },
      { items: [...input.items, ...input.items, ...input.items] },
      {
        items: [
          { path: '', requestId: 'one' },
          { path: '', requestId: 'two' },
        ],
      },
      {
        items: [
          { path: '', requestId: 'one' },
          { path: 'slow', requestId: 'one' },
        ],
      },
      {
        items: [
          { path: 'a/./b', requestId: 'one' },
          { path: 'slow', requestId: 'slow' },
        ],
      },
      { ...input, readRequestId: 'outer' },
    ]) {
      await expect(remote.workspaceListBatch(invalidInput, access)).rejects.toMatchObject({
        message: 'INVALID_PARAMS',
      })
    }
    await expect(
      remote.workspaceListBatch(input, { ...access, itemSignals: [access.signal, access.signal] }),
    ).rejects.toMatchObject({
      message: 'INVALID_PARAMS',
    })
    const reason = new Error('already cancelled')
    lifetime.abort(reason)
    await expect(remote.workspaceListBatch(input, access)).rejects.toBe(reason)
    expect(socket.writes).toHaveLength(before)
  })

  it('rejects malformed envelopes, scopes the reply to its session and propagates command refusal without retry', async () => {
    const { socket, remote, access } = await batchFixture()
    const refusal = { code: 'E_COMMAND', message: 'unsupported command' }
    for (const [value, key, expected] of [
      [{ result: reply, error: refusal }, remote.key, invalid],
      [{ result: reply }, 'other-session', new Error('worker reply session mismatch')],
      [{ error: refusal }, remote.key, refusal],
    ] as const) {
      const before = socket.writes.length
      const read = remote.workspaceListBatch(input, access)
      socket.reply(socket.lastFrame().requestId, value, key)
      await expect(read).rejects.toMatchObject(expected)
      expect(socket.writes).toHaveLength(before + 1)
    }
  })

  it('applies the 4 MiB ceiling to serialized UTF-8 bytes before validating contents', async () => {
    const { socket, remote, access } = await batchFixture()
    const result = { ...reply, padding: '' }
    const remaining = 4 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(result), 'utf8')
    result.padding = 'é'.repeat(Math.floor(remaining / 2)) + 'x'.repeat(remaining % 2)
    const exactly = remote.workspaceListBatch(input, access)
    socket.reply(socket.lastFrame().requestId, { result }, remote.key)
    await expect(exactly).rejects.toMatchObject(invalid)
    const over = remote.workspaceListBatch(input, access)
    socket.reply(
      socket.lastFrame().requestId,
      { result: { ...result, padding: `${result.padding}x` } },
      remote.key,
    )
    await expect(over).rejects.toMatchObject({ data: { code: 'RESULT_TOO_LARGE' } })
  })

  it.each([
    { label: 'wrong order', response: { items: [directory('slow', 1), directory('', 0)] } },
    { label: 'wrong cancelled path', response: { items: [directory('wrong', 0), directory('slow', 1)] } },
    { label: 'short reply', response: { items: [directory('', 0)] } },
    {
      label: 'unexpected error on success',
      response: { items: [{ ...directory('', 0), error: cancelled }, directory('slow', 1)] },
    },
  ])('rejects $label even when the first item is cancelled', async ({ response }) => {
    const { socket, remote, access, items } = await batchFixture()
    const read = remote.workspaceListBatch(input, access)
    const { requestId } = socket.lastFrame()
    items[0]?.abort()
    socket.reply(requestId, { result: response }, remote.key)
    await expect(read).rejects.toMatchObject(invalid)
  })
})

describe('WorkerLink UI patch cancellation', () => {
  const offer = { ...browseWorkerHello, sessionUIPatchCancellation: true } as const
  const unavailable = { data: { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' } }

  function patchBinding(remote: RemoteSession) {
    const binding = remote.uiPatchCancellationBinding
    if (binding === undefined) throw new Error('patch binding unavailable')
    return binding
  }

  it.each([false, true])('takes the patch offer only from the admitted first hello (%s)', async (offered) => {
    const connection = setup()
    const { link, socket } = connection
    const { remote } = await openBrowseSession(connection)
    socket.emit('data', encodeFrame(offered ? offer : browseWorkerHello))
    const hello = await link.hello
    link.admit({ ...hello, sessionUIPatchCancellation: true } as typeof hello)
    expect(remote.uiPatchCancellationBinding).toBeUndefined()
    link.admit(hello)
    const binding = remote.uiPatchCancellationBinding
    expect(typeof binding === 'symbol').toBe(offered)
    expect(remote.sessionReadCancellationMethods).toEqual([
      'session.workspace.browse',
      ...(offered ? ['session.projectUIPatch'] : []),
    ])
    socket.emit('data', encodeFrame(offered ? browseWorkerHello : offer))
    const ping = link.command('ping', {})
    socket.reply(socket.lastFrame().requestId, { result: true })
    await ping
    expect(remote.uiPatchCancellationBinding).toBe(binding)
  })

  it.each([
    { ...sessionWorkerHello, sessionUIPatchCancellation: true },
    { ...offer, sessionUIPatchCancellation: false },
    { ...offer, workerKey: 'service', workerKind: 'service' },
    { ...offer, workerKey: 'dedicated' },
  ])('rejects invalid patch cancellation offers', async (frame) => {
    const { link, socket } = setup()
    socket.emit('data', encodeFrame(frame))
    await vi.waitFor(() => expect(link.alive).toBe(false))
  })

  it.each([browseWorkerHello, offer])(
    'keeps old frames for ordinary projection reads (%j)',
    async (hello) => {
      const { socket, remote, channel } = await setupBrowse(1, hello)
      const reads: [string, Record<string, unknown>, () => Promise<unknown>][] = [
        [
          'projectUIPatch',
          { after: 2, upto: 5, surface: 'chat' },
          () => remote.projectUIPatch(2, 5, { surface: 'chat' }),
        ],
        ['projectUI', { upto: 5, surface: 'chat' }, () => remote.projectUI(5, { surface: 'chat' })],
        [
          'projectUI',
          { patchFallback: true, cancellableRead: true },
          () => channel.command('projectUI', { patchFallback: true, cancellableRead: true }),
        ],
      ]
      for (const [method, params, read] of reads) {
        const result = read()
        const { requestId } = socket.lastFrame()
        expect(socket.lastFrame()).toEqual({
          kind: 'command',
          requestId,
          sessionKey: remote.key,
          method,
          params,
        })
        socket.reply(requestId, { result: method }, remote.key)
        await expect(result).resolves.toBe(method)
      }
      if (hello === browseWorkerHello) {
        const count = socket.writes.length
        const unsupported = remote.projectUIPatch(
          2,
          5,
          {},
          { signal: new AbortController().signal, binding: Symbol() },
        )
        if (socket.writes.length !== count)
          socket.reply(socket.lastFrame().requestId, { result: 'unexpected' }, remote.key)
        await expect(unsupported).rejects.toMatchObject(unavailable)
        expect(socket.writes).toHaveLength(count)
      }
    },
  )

  it.each(['projectUIPatch', 'projectUI'] as const)(
    'cancels only the admitted %s command and drops its late reply',
    async (method) => {
      const { socket, remote, channel } = await setupBrowse(1, offer)
      const binding = patchBinding(remote)
      const controller = new AbortController()
      const params = { upto: 5, surface: 'chat', ...(method === 'projectUIPatch' ? { after: 2 } : {}) }
      const opts = { surface: 'chat', patchFallback: true, cancellableRead: true, requestId: 'external' }
      const access = { signal: controller.signal, binding }
      const run = channel.command('run', { runId: 'turn' })
      const runId = socket.lastFrame().requestId
      const plain = remote.projectUI(5, { surface: 'chat' })
      const plainId = socket.lastFrame().requestId
      const pending =
        method === 'projectUIPatch'
          ? remote.projectUIPatch(2, 5, opts, access)
          : remote.projectUI(5, opts, access)
      const { requestId } = socket.lastFrame()
      expect(socket.lastFrame()).toEqual({
        kind: 'command',
        requestId,
        sessionKey: remote.key,
        method,
        params,
        cancellableRead: true,
        ...(method === 'projectUI' ? { patchFallback: true } : {}),
      })
      const reason = rpcError('CAPABILITY_DENIED')
      const rejected = expect(pending).rejects.toBe(reason)
      controller.abort(reason)
      await rejected
      expect(socket.lastFrame()).toEqual({ kind: 'session.read.cancel', requestId, sessionKey: remote.key })
      const next = remote.projectUIPatch(2, 5, {}, { signal: new AbortController().signal, binding })
      const nextId = socket.lastFrame().requestId
      socket.reply(requestId, { result: 'late' }, remote.key)
      socket.reply(plainId, { result: 'plain' }, remote.key)
      socket.reply(runId, { result: 'run' }, remote.key)
      socket.reply(nextId, { result: 'next' }, remote.key)
      await expect(Promise.all([plain, run, next])).resolves.toEqual(['plain', 'run', 'next'])
    },
  )

  it.each(['replace', 'close', 'interrupt', 'disconnect'] as const)(
    'retires private and ordinary patches on %s',
    async (operation) => {
      const connection = await setupBrowse(1, offer)
      const { link, socket, remote, channel } = connection
      const { key } = remote
      const access = { signal: new AbortController().signal, binding: patchBinding(remote) }
      const patch = remote.projectUIPatch(2, 5, {}, access)
      const patchId = socket.lastFrame().requestId
      const plain = remote.projectUIPatch(2, 5)
      const plainId = socket.lastFrame().requestId
      const reason = {
        replace: 'worker session replaced',
        close: 'session closed',
        interrupt: 'interrupted',
        disconnect: 'worker link closed',
      }[operation]
      const retired = Promise.all([
        expect(patch).rejects.toThrow(reason),
        expect(plain).rejects.toThrow(reason),
      ])
      let replacement: Awaited<ReturnType<typeof openBrowseSession>> | undefined
      if (operation === 'replace') replacement = await openBrowseSession(connection, key, 2)
      else if (operation === 'close') {
        const closed = channel.closeSession()
        socket.reply(socket.lastFrame().requestId, { result: null }, key)
        await closed
      } else if (operation === 'interrupt') {
        socket.emit(
          'data',
          encodeFrame({ kind: 'session.interrupted', reason: 'interrupted', sessionKey: key }),
        )
      } else socket.emit('close')
      await retired
      expect(
        socket.writes
          .map((frame) => JSON.parse(String(frame)))
          .filter((frame) => frame.kind === 'session.read.cancel'),
      ).toEqual(
        operation === 'disconnect'
          ? []
          : [{ kind: 'session.read.cancel', requestId: patchId, sessionKey: key }],
      )
      expect(remote.uiPatchCancellationBinding).toBeUndefined()
      await expect(remote.projectUI(5, {}, access)).rejects.toMatchObject(unavailable)
      socket.reply(patchId, { result: 'old patch' }, key)
      socket.reply(plainId, { result: 'old plain patch' }, key)
      if (replacement) {
        await expect(replacement.remote.projectUIPatch(2, 5, {}, access)).rejects.toMatchObject(unavailable)
        const valid = replacement.remote.projectUIPatch(
          2,
          5,
          {},
          { ...access, binding: patchBinding(replacement.remote) },
        )
        socket.reply(socket.lastFrame().requestId, { result: 'new patch' }, key)
        await expect(valid).resolves.toBe('new patch')
        expect(link.alive).toBe(true)
      }
    },
  )

  it('preserves a replacement opened while retiring a private full fallback', async () => {
    const connection = await setupBrowse(1, offer)
    const { channel, socket, remote } = connection
    const signal = new AbortController().signal
    const fallback = remote.projectUI(5, {}, { signal, binding: patchBinding(remote) })
    const { requestId } = socket.lastFrame()
    const rejected = expect(fallback).rejects.toThrow('session closed')
    let replacement: ReturnType<typeof openBrowseSession> | undefined
    socket.once('write', (chunk: Buffer) => {
      if (JSON.parse(String(chunk)).kind === 'session.read.cancel')
        replacement = openBrowseSession(connection, remote.key, 2)
    })
    await channel.closeSession()
    await rejected
    expect(socket.lastFrame()).toMatchObject({ kind: 'session.open' })
    if (!replacement) throw new Error('replacement did not open')
    const { remote: next } = await replacement
    const result = next.projectUIPatch(2, 5, {}, { signal, binding: patchBinding(next) })
    const nextId = socket.lastFrame().requestId
    socket.reply(requestId, { result: 'retired fallback' }, remote.key)
    socket.reply(nextId, { result: 'replacement patch' }, remote.key)
    await expect(result).resolves.toBe('replacement patch')
  })

  it('settles a worker refusal without sending a cancellation or fallback', async () => {
    const { socket, remote } = await setupBrowse(1, offer)
    const controller = new AbortController()
    const access = { signal: controller.signal, binding: patchBinding(remote) }
    const result = remote.projectUIPatch(2, 5, {}, access)
    const { requestId } = socket.lastFrame()
    const count = socket.writes.length
    const error = { code: 'UI_PROJECTION_RESYNC_REQUIRED', message: 'projection changed' }
    socket.reply(requestId, { error }, remote.key)
    await expect(result).rejects.toEqual(error)
    controller.abort()
    expect(socket.writes).toHaveLength(count)
  })

  it('writes the command before cancellation when cancellation reenters the write', async () => {
    const { socket, remote } = await setupBrowse(1, offer)
    const controller = new AbortController()
    const reason = new Error('cancelled during write')
    socket.once('write', () => controller.abort(reason))
    await expect(
      remote.projectUIPatch(2, 5, {}, { signal: controller.signal, binding: patchBinding(remote) }),
    ).rejects.toBe(reason)
    const [frame, cancel] = socket.writes.slice(-2).map((chunk) => JSON.parse(String(chunk)))
    expect(frame).toMatchObject({ kind: 'command', method: 'projectUIPatch', cancellableRead: true })
    expect(cancel).toEqual({
      kind: 'session.read.cancel',
      requestId: frame.requestId,
      sessionKey: remote.key,
    })
  })

  it('rechecks cancellation and channel replacement after reading options', async () => {
    const connection = await setupBrowse(1, offer)
    const { socket, remote } = connection
    const controller = new AbortController()
    const binding = patchBinding(remote)
    const before = socket.writes.length
    const reason = new Error('revoked while preparing')
    const opts = {
      get surface() {
        controller.abort(reason)
        return 'chat'
      },
    }
    await expect(remote.projectUI(5, opts, { binding, signal: controller.signal })).rejects.toBe(reason)
    expect(socket.writes).toHaveLength(before)

    let replacement: ReturnType<typeof openBrowseSession> | undefined
    const replace = {
      get surface() {
        replacement = openBrowseSession(connection, remote.key, 2)
        return 'chat'
      },
    }
    await expect(
      remote.projectUIPatch(2, 5, replace, { binding, signal: new AbortController().signal }),
    ).rejects.toMatchObject(unavailable)
    await replacement
    expect(socket.writes).toHaveLength(before + 1)
    expect(socket.lastFrame()).toMatchObject({ kind: 'session.open' })
  })
})

describe('WorkerLink UI opening cancellation', () => {
  const method = 'session.projectUIOpening'
  const openingHello = { ...browseWorkerHello, sessionUIOpeningCancellation: true } as const
  const unavailable = { data: { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' } }

  it.each([
    { hello: sessionWorkerHello, duplicate: openingHello, methods: undefined },
    {
      hello: { ...browseWorkerHello, historyCutReader: true },
      duplicate: openingHello,
      methods: ['session.workspace.browse'],
    },
    { hello: openingHello, duplicate: browseWorkerHello, methods: ['session.workspace.browse', method] },
  ])(
    'offers opening from the admitted first hello only ($methods)',
    async ({ hello, duplicate, methods }) => {
      const connection = setup()
      const { link, socket } = connection
      const { remote } = await openBrowseSession(connection)
      socket.emit('data', encodeFrame(hello))
      const original = await link.hello
      link.admit({ ...original })
      expect(remote.sessionReadCancellationMethods).toBeUndefined()
      link.admit(original)
      socket.emit('data', encodeFrame(duplicate))
      const ping = link.command('ping', {})
      socket.reply(socket.lastFrame().requestId, { result: true })
      await ping
      expect(link.sessionReadCancellationMethods).toEqual(methods)
      expect(remote.sessionReadCancellationMethods).toEqual(methods)

      const { signal } = new AbortController()
      const opts = {
        surface: 'web',
        maxNodes: 0,
        maxBytes: 1024,
        signal,
        readRequestId: 'client-id',
        cancellableRead: true,
      }
      const plain = remote.projectUIOpening(opts)
      const { requestId } = socket.lastFrame()
      expect(socket.lastFrame()).toEqual({
        kind: 'command',
        requestId,
        sessionKey: 'session-a',
        method: 'projectUIOpening',
        params: { surface: 'web', maxNodes: 0, maxBytes: 1024 },
      })
      socket.reply(requestId, { result: 'plain opening' }, 'session-a')
      await expect(plain).resolves.toBe('plain opening')
      if (methods?.includes(method)) return
      const binding = remote.sessionReadCancellationBinding ?? Symbol()
      await expect(remote.projectUIOpening(opts, { signal, binding })).rejects.toMatchObject(unavailable)
      expect(socket.lastFrame().requestId).toBe(requestId)
    },
  )

  it.each([
    { ...sessionWorkerHello, sessionUIOpeningCancellation: true },
    { ...sessionWorkerHello, workerKind: 'service', sessionUIOpeningCancellation: true },
    { ...openingHello, workerKey: 'dedicated' },
    { ...openingHello, sessionUIOpeningCancellation: false },
    { ...openingHello, sessionUIOpeningCancellation: 'true' },
    { ...openingHello, sessionUIOpeningCancellation: null },
    { ...browseWorkerHello, sessionReadCancellationAdditional: [method] },
  ])('rejects invalid opening capability %j', async (hello) => {
    const { link, socket } = setup()
    socket.emit('data', encodeFrame(hello))
    await vi.waitFor(() => expect(link.alive).toBe(false))
    expect(link.sessionReadCancellationMethods).toBeUndefined()
  })

  it('rejects a stale worker binding and a pre-cancelled opening without writing', async () => {
    const previous = await setupBrowse(1, openingHello)
    previous.socket.emit('close')
    const { socket, remote, binding } = await setupBrowse(2, openingHello)
    const reason = new Error('stopped before dispatch')
    await expect(remote.projectUIOpening({}, { signal: AbortSignal.abort(reason), binding })).rejects.toBe(
      reason,
    )
    await expect(
      remote.projectUIOpening({}, { signal: new AbortController().signal, binding: previous.binding }),
    ).rejects.toMatchObject(unavailable)
    expect(socket.writes).toHaveLength(1)
  })

  it('isolates cancelled A → B → A openings from patch, history, browse, runs and approvals', async () => {
    const { socket, channel, remote, binding } = await setupBrowse(1, openingHello)
    const concurrent = [
      ['projectUIPatch', { after: 1 }],
      ['projectUIHistory', { cut: 1, beforeIndex: 1 }],
      ['run', { runId: 'turn' }],
      ['decideApproval', { id: 'pending-approval', verdict: 'allow' }],
    ] as const
    const otherRequests = concurrent.map(([name, params]) => {
      const result = channel.command(name, params)
      return { requestId: socket.lastFrame().requestId, result }
    })
    const browse = remote.workspaceFiles('list', '', true, { signal: new AbortController().signal, binding })
    otherRequests.push({ requestId: socket.lastFrame().requestId, result: browse })
    const openings = ['A', 'B', 'A'].map((surface) => {
      const controller = new AbortController()
      const params = { surface, maxNodes: 4, maxBytes: 1024 }
      const opts = { ...params, requestId: 'external', historyCutReader: 'reader', cancellableRead: true }
      const result = remote.projectUIOpening(opts, { signal: controller.signal, binding })
      const { requestId } = socket.lastFrame()
      expect(socket.lastFrame()).toEqual({
        kind: 'command',
        requestId,
        sessionKey: 'session-a',
        method: 'projectUIOpening',
        params,
        cancellableRead: true,
      })
      return { controller, requestId, result }
    })
    const [first, second, current] = openings
    if (!first || !second || !current) throw new Error('expected three openings')
    for (const { controller, requestId, result } of [first, second]) {
      const reason = new Error('obsolete opening')
      const rejected = expect(result).rejects.toBe(reason)
      controller.abort(reason)
      await rejected
      expect(socket.lastFrame()).toEqual({ kind: 'session.read.cancel', requestId, sessionKey: 'session-a' })
    }
    const followUp = remote.projectUIPatch(1)
    const followUpId = socket.lastFrame().requestId
    socket.reply(current.requestId, { result: 'current' }, 'session-a')
    socket.reply(second.requestId, { result: 'late B' }, 'session-a')
    socket.reply(first.requestId, { result: 'late A' }, 'session-a')
    await expect(current.result).resolves.toBe('current')
    const writes = socket.writes.length
    current.controller.abort()
    for (const { requestId } of otherRequests) socket.reply(requestId, { result: 'done' }, 'session-a')
    await expect(Promise.all(otherRequests.map(({ result }) => result))).resolves.toEqual(
      Array(5).fill('done'),
    )
    expect(socket.writes).toHaveLength(writes)
    socket.reply(followUpId, { result: 'patch' }, 'session-a')
    await expect(followUp).resolves.toBe('patch')
  })

  it.each(['close', 'interrupt', 'replace', 'disconnect'] as const)(
    'retires an in-flight opening on %s',
    async (operation) => {
      const activity = vi.fn()
      const connection = await setupBrowse(1, openingHello, activity)
      const { socket, channel, remote, binding } = connection
      const controller = new AbortController()
      const access = { signal: controller.signal, binding }
      const opening = remote.projectUIOpening({}, access)
      const oldId = socket.lastFrame().requestId
      const reason = {
        close: 'session closed',
        interrupt: 'session interrupted',
        replace: 'worker session replaced',
        disconnect: 'worker link closed',
      }[operation]
      const rejected = expect(opening).rejects.toThrow(reason)
      let nextConnection = connection
      if (operation === 'disconnect') {
        socket.emit('close')
        nextConnection = await setupBrowse(2, openingHello)
      } else if (operation !== 'replace') {
        if (operation === 'interrupt') {
          socket.emit('data', encodeFrame({ kind: 'session.interrupted', sessionKey: 'session-a', reason }))
          await rejected
        }
        const closed = channel.closeSession()
        socket.reply(socket.lastFrame().requestId, { result: null }, 'session-a')
        await closed
      }
      const { remote: next } =
        operation === 'disconnect' ? nextConnection : await openBrowseSession(nextConnection, remote.key, 2)
      await rejected
      if (operation !== 'disconnect') {
        expect(socket.writes.map((frame) => JSON.parse(String(frame)))).toContainEqual({
          kind: 'session.read.cancel',
          requestId: oldId,
          sessionKey: 'session-a',
        })
      }
      const sent = socket.writes.length
      await expect(remote.projectUIOpening({}, access)).rejects.toMatchObject(unavailable)
      if (operation === 'replace') await channel.closeSession()
      controller.abort()
      expect(socket.writes).toHaveLength(sent)
      const nextBinding = next.sessionReadCancellationBinding ?? Symbol()
      const nextOpening = next.projectUIOpening(
        {},
        { signal: new AbortController().signal, binding: nextBinding },
      )
      const nextId = nextConnection.socket.lastFrame().requestId
      if (operation === 'disconnect') expect(nextId).toBe(oldId)
      activity.mockClear()
      socket.reply(oldId, { result: 'stale' }, 'session-a')
      nextConnection.socket.reply(nextId, { result: 'new' }, 'session-a')
      await expect(nextOpening).resolves.toBe('new')
      expect(activity).toHaveBeenCalledTimes(operation === 'disconnect' ? 0 : 1)
    },
  )

  it('preserves a replacement opened during cancellation of the closing channel', async () => {
    const connection = await setupBrowse(1, openingHello)
    const { socket, channel, remote, binding } = connection
    const access = { signal: new AbortController().signal, binding }
    const pending = remote.projectUIOpening({}, access)
    const rejected = expect(pending).rejects.toThrow('session closed')
    let reopened: ReturnType<typeof openBrowseSession> | undefined
    socket.once('write', () => {
      reopened = openBrowseSession(connection, remote.key, 2)
    })
    const closing = channel.closeSession()
    await rejected
    if (!reopened) throw new Error('replacement did not open')
    const { remote: replacement } = await reopened
    expect(socket.lastFrame().kind).toBe('session.open')
    await closing
    const opening = replacement.projectUIOpening({}, access)
    socket.reply(socket.lastFrame().requestId, { result: 'replacement opening' }, replacement.key)
    await expect(opening).resolves.toBe('replacement opening')
  })

  it('passes through revocation and worker refusal without retaining an opening', async () => {
    const { socket, remote, binding } = await setupBrowse(1, openingHello)
    const revoked = rpcError('CAPABILITY_DENIED')
    const controller = new AbortController()
    const first = remote.projectUIOpening({}, { signal: controller.signal, binding })
    const firstId = socket.lastFrame().requestId
    const cancelled = expect(first).rejects.toBe(revoked)
    controller.abort(revoked)
    await cancelled
    expect(socket.lastFrame()).toEqual({
      kind: 'session.read.cancel',
      requestId: firstId,
      sessionKey: 'session-a',
    })

    const secondController = new AbortController()
    const second = remote.projectUIOpening({}, { signal: secondController.signal, binding })
    const secondId = socket.lastFrame().requestId
    const error = { code: 'DENIED', message: 'opening refused' }
    socket.reply(secondId, { error }, 'session-a')
    await expect(second).rejects.toEqual(error)
    secondController.abort()
    expect(socket.lastFrame().requestId).toBe(secondId)
  })

  it('drops a legacy opening when its channel is superseded without sending a cancellation control', async () => {
    const connection = await setupBrowse()
    const { socket, remote } = connection
    const legacy = remote.projectUIOpening({ surface: 'web' })
    const legacyId = socket.lastFrame().requestId
    const rejected = expect(legacy).rejects.toThrow('worker session replaced')
    const { remote: replacement } = await openBrowseSession(connection)
    await rejected
    const current = replacement.projectUIOpening({ surface: 'web' })
    const currentId = socket.lastFrame().requestId
    socket.reply(currentId, { result: 'replacement' }, 'session-a')
    socket.reply(legacyId, { result: 'late' }, 'session-a')
    await expect(current).resolves.toBe('replacement')
    expect(socket.writes.map((frame) => JSON.parse(String(frame)).kind)).toEqual([
      'session.open',
      'command',
      'session.open',
      'command',
    ])
  })

  it('times out and cancels a registered opening even if another opening succeeds', async () => {
    vi.useFakeTimers()
    const { socket, channel, remote, binding } = await setupBrowse(1, openingHello)
    const access = { signal: new AbortController().signal, binding }
    const timedOut = channel.projectUIOpening({}, access, 10)
    const { requestId } = socket.lastFrame()
    const rejected = expect(timedOut).rejects.toThrow('worker command projectUIOpening timed out')
    const success = remote.projectUIOpening({}, access)
    socket.reply(socket.lastFrame().requestId, { result: 'new opening' }, 'session-a')
    await expect(success).resolves.toBe('new opening')
    await vi.advanceTimersByTimeAsync(10)
    await rejected
    expect(socket.lastFrame()).toEqual({ kind: 'session.read.cancel', requestId, sessionKey: 'session-a' })
    expect(vi.getTimerCount()).toBe(0)
    socket.reply(requestId, { result: 'late' }, 'session-a')
  })

  it('writes the command before cancellation when abort reenters the write', async () => {
    const { socket, remote, binding } = await setupBrowse(1, openingHello)
    const controller = new AbortController()
    const reason = new Error('cancelled during write')
    socket.once('write', () => controller.abort(reason))
    await expect(remote.projectUIOpening({}, { signal: controller.signal, binding })).rejects.toBe(reason)
    const [request, cancel] = socket.writes.slice(1).map((frame) => JSON.parse(String(frame)))
    expect(request).toMatchObject({ method: 'projectUIOpening', cancellableRead: true })
    expect(cancel).toEqual({
      kind: 'session.read.cancel',
      requestId: request.requestId,
      sessionKey: 'session-a',
    })
  })
})

describe('WorkerLink history cut readers', () => {
  const helloFrame = { ...sessionWorkerHello, historyCutReader: true }
  const cancellationHello = { ...browseWorkerHello, sessionUIHistoryCancellation: true } as const
  const historyMethod = 'session.projectUIHistory'
  const reader = '70f91029-d373-4c6e-9a98-6f109d459bf7'
  const unavailable = { data: { code: 'HISTORY_CUT_READER_UNAVAILABLE' } }

  async function setupHistory(frame: object = helloFrame) {
    const connection = setup()
    connection.socket.emit('data', encodeFrame(frame))
    connection.link.admit(await connection.link.hello)
    return { ...connection, ...(await openBrowseSession(connection)) }
  }

  function historyBinding(remote: RemoteSession) {
    const binding = remote.historyCutReaderBinding
    expect(typeof binding).toBe('symbol')
    if (binding === undefined) throw new Error('history worker did not publish its binding')
    return binding
  }

  it.each([false, true])('keeps the first hello offer after admission (opted in: %s)', async (optedIn) => {
    const connection = setup()
    const { link, socket } = connection
    const { remote } = await openBrowseSession(connection)
    socket.emit('data', encodeFrame(optedIn ? helloFrame : sessionWorkerHello))
    const hello = await link.hello
    link.admit({ ...hello, historyCutReader: true })
    expect(remote.historyCutReaderBinding).toBeUndefined()
    link.admit(hello)
    const binding = remote.historyCutReaderBinding
    expect(typeof binding === 'symbol').toBe(optedIn)

    socket.emit('data', encodeFrame(optedIn ? sessionWorkerHello : helloFrame))
    const ping = link.command('ping', {})
    socket.reply(socket.lastFrame().requestId, { result: true })
    await ping
    link.admit(await link.hello)
    expect(remote.historyCutReaderBinding).toBe(binding)
    expect(remote.sessionReadCancellationMethods).toBeUndefined()
  })

  it.each([
    { ...sessionWorkerHello, historyCutReader: false },
    { ...sessionWorkerHello, historyCutReader: 'true' },
    { ...sessionWorkerHello, historyCutReader: null },
    { ...helloFrame, workerKind: 'service', workerKey: 'service' },
    { ...helloFrame, workerKey: 'dedicated' },
  ])('rejects an invalid or inapplicable history reader offer', async (frame) => {
    const { link, socket } = setup()
    socket.emit('data', encodeFrame(frame))
    await vi.waitFor(() => expect(link.alive).toBe(false))
  })

  it.each([browseWorkerHello, cancellationHello])(
    'offers cancellation only from its first hello and admitted generation (%j)',
    async (frame) => {
      const connection = setup()
      const { link, socket } = connection
      const { remote } = await openBrowseSession(connection)
      socket.emit('data', encodeFrame(frame))
      const hello = await link.hello
      link.admit({ ...hello })
      expect(remote.historyReadCancellationBinding).toBeUndefined()
      Object.assign(hello, { workerGeneration: 2 })
      link.admit(hello)
      expect(remote.sessionReadCancellationMethods).toBeUndefined()
      Object.assign(hello, { workerGeneration: 1 })
      link.admit(hello)
      const hasCancellation = frame === cancellationHello
      const binding = remote.historyReadCancellationBinding
      expect(typeof binding === 'symbol').toBe(hasCancellation)
      socket.emit('data', encodeFrame(hasCancellation ? browseWorkerHello : cancellationHello))
      const ping = link.command('ping', {})
      socket.reply(socket.lastFrame().requestId, { result: true })
      await ping
      expect(remote.historyReadCancellationBinding).toBe(binding)
      expect(remote.sessionReadCancellationMethods).toEqual([
        'session.workspace.browse',
        ...(hasCancellation ? [historyMethod] : []),
      ])
    },
  )

  it.each([
    { ...sessionWorkerHello, sessionUIHistoryCancellation: true },
    { ...cancellationHello, workerKind: 'service', workerKey: 'service' },
    { ...cancellationHello, workerKey: 'dedicated' },
    { ...cancellationHello, sessionUIHistoryCancellation: false },
    { ...browseWorkerHello, sessionReadCancellationAdditional: [historyMethod] },
  ])('rejects invalid or inapplicable history cancellation offers', async (frame) => {
    const { link, socket } = setup()
    socket.emit('data', encodeFrame(frame))
    await vi.waitFor(() => expect(link.alive).toBe(false))
  })

  it.each([sessionWorkerHello, workspaceChangesWorkerHello, helloFrame])(
    'uses the legacy frame without reader access and strips extra options',
    async (frame) => {
      const { socket, remote } = await setupHistory(frame)
      const opts = { surface: 'chat', limit: 3, maxBytes: 256, reader, historyCutReader: reader }
      const pending = remote.projectUIHistory(4, 2, opts)
      const { requestId } = socket.lastFrame()
      expect(socket.lastFrame()).toEqual({
        kind: 'command',
        method: 'projectUIHistory',
        sessionKey: 'session-a',
        requestId,
        params: { cut: 4, beforeIndex: 2, surface: 'chat', limit: 3, maxBytes: 256 },
      })
      socket.reply(requestId, { result: [] }, 'session-a')
      await expect(pending).resolves.toEqual([])
    },
  )

  it.each<{ frame: object; hasReader: boolean; hasCancellation: boolean }>([
    { frame: sessionWorkerHello, hasReader: false, hasCancellation: false },
    { frame: helloFrame, hasReader: true, hasCancellation: false },
    { frame: cancellationHello, hasReader: false, hasCancellation: true },
    { frame: { ...cancellationHello, historyCutReader: true }, hasReader: true, hasCancellation: true },
  ])(
    'negotiates reader=$hasReader and cancellation=$hasCancellation independently',
    async ({ frame, hasReader, hasCancellation }) => {
      const { socket, remote } = await setupHistory(frame)
      const binding = remote.historyCutReaderBinding
      const cancelBinding = remote.historyReadCancellationBinding
      expect(typeof binding === 'symbol').toBe(hasReader)
      expect(typeof cancelBinding === 'symbol').toBe(hasCancellation)
      expect(remote.sessionReadCancellationMethods?.includes(historyMethod) ?? false).toBe(hasCancellation)

      const { signal } = new AbortController()
      const cancellation = cancelBinding === undefined ? {} : { cancelBinding }
      const access =
        binding !== undefined
          ? { reader, binding, signal, ...cancellation }
          : cancelBinding !== undefined
            ? { signal, cancelBinding }
            : undefined
      const options = { limit: 3, historyCutReader: reader, cancellableRead: true, requestId: 'external' }
      const history = remote.projectUIHistory(4, 2, options, access)
      const { requestId } = socket.lastFrame()
      expect(socket.lastFrame()).toEqual({
        kind: 'command',
        method: 'projectUIHistory',
        requestId,
        sessionKey: remote.key,
        params: { cut: 4, beforeIndex: 2, limit: 3 },
        ...(access ? { cancellableRead: true } : {}),
        ...(hasReader ? { historyCutReader: reader } : {}),
      })
      socket.reply(requestId, { result: 'page' }, remote.key)
      await expect(history).resolves.toBe('page')
    },
  )

  it('retires cancellation-only history before replacing the actual session channel', async () => {
    const connection = await setupHistory(cancellationHello)
    const { socket, channel, remote } = connection
    const cancelBinding = remote.historyReadCancellationBinding
    if (cancelBinding === undefined) throw new Error('history cancellation binding is unavailable')
    const { signal } = new AbortController()
    const access = { signal, cancelBinding }
    const oldPage = remote.projectUIHistory(4, 2, {}, access)
    const oldId = socket.lastFrame().requestId
    const retired = expect(oldPage).rejects.toThrow('worker session replaced')
    const plain = remote.projectUIHistory(4, 2)
    const plainId = socket.lastFrame().requestId
    const retiredPlain = expect(plain).rejects.toThrow('worker session replaced')

    let replacement: ReturnType<typeof openBrowseSession> | undefined
    const opts = {
      get limit() {
        replacement = openBrowseSession(connection, remote.key, 2)
        return 3
      },
    }
    await expect(remote.projectUIHistory(4, 2, opts, access)).rejects.toMatchObject({
      data: { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' },
    })
    if (!replacement) throw new Error('replacement was not opened')
    const { remote: next } = await replacement
    await Promise.all([retired, retiredPlain])
    expect(socket.writes.slice(-2).map((frame) => JSON.parse(frame.toString()))).toEqual([
      { kind: 'session.read.cancel', requestId: oldId, sessionKey: remote.key },
      expect.objectContaining({ kind: 'session.open', sessionKey: remote.key }),
    ])
    const currentBinding = next.historyReadCancellationBinding
    if (currentBinding === undefined) throw new Error('replacement did not offer history cancellation')
    const writes = socket.writes.length
    expect(remote.historyReadCancellationBinding).toBeUndefined()
    expect(currentBinding).not.toBe(cancelBinding)
    await expect(next.projectUIHistory(4, 2, {}, access)).rejects.toMatchObject({
      data: { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' },
    })
    await expect(channel.command('projectUIHistory', { cut: 4, beforeIndex: 2 })).rejects.toThrow(
      'worker session replaced',
    )
    expect(socket.writes).toHaveLength(writes)
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)

    const reread = next.projectUIHistory(4, 2, {}, { signal, cancelBinding: currentBinding })
    const currentId = socket.lastFrame().requestId
    socket.reply(oldId, { result: 'retired' }, remote.key)
    socket.reply(plainId, { result: 'retired plain' }, remote.key)
    socket.reply(currentId, { result: 'current' }, remote.key)
    await expect(reread).resolves.toBe('current')
  })

  it('keeps history cancellation separate from other reads, writes, runs and same-ID approval', async () => {
    vi.useFakeTimers()
    const connection = await setupHistory({
      ...workspaceChangesWorkerHello,
      historyCutReader: true,
      sessionUIHistoryCancellation: true,
    })
    const { socket, remote, channel } = connection
    const { remote: sibling } = await openBrowseSession(connection, 'session-b')
    const binding = historyBinding(remote)
    const siblingBinding = historyBinding(sibling)
    expect(siblingBinding).not.toBe(binding)
    expect(remote.sessionReadCancellationMethods).toEqual([
      'session.workspace.browse',
      'session.workspace.list',
      'session.workspace.read',
      'session.workspace.changes',
      historyMethod,
    ])
    const live = new AbortController()
    const plain = remote.projectUIHistory(4, 2)
    const plainId = socket.lastFrame().requestId
    const siblingRead = sibling.projectUIHistory(
      4,
      2,
      {},
      { reader, signal: live.signal, binding: siblingBinding },
    )
    const siblingId = socket.lastFrame().requestId
    const workspaceBinding = remote.sessionReadCancellationBinding
    if (workspaceBinding === undefined) throw new Error('workspace worker did not publish its binding')
    const workspace = remote.workspaceChanges({}, { signal: live.signal, binding: workspaceBinding })
    const workspaceId = socket.lastFrame().requestId
    expect(socket.lastFrame()).not.toHaveProperty('historyCutReader')
    const run = channel.command('run', { runId: 'turn' })
    const runRequestId = socket.lastFrame().requestId
    const write = channel.command('fileUpload', {})
    const writeId = socket.lastFrame().requestId
    const approval = channel.command('decideApproval', { id: 'approval', verdict: 'allow' })
    const approvalId = socket.lastFrame().requestId
    const controller = new AbortController()
    const cancelBinding = remote.historyReadCancellationBinding
    if (cancelBinding === undefined) throw new Error('history cancellation binding is unavailable')
    const opts = { surface: 'chat', limit: 3, maxBytes: 256, requestId: 'external', runId: 'turn' }
    const pending = remote.projectUIHistory(4, 2, opts, {
      reader,
      signal: controller.signal,
      binding,
      cancelBinding,
    })
    const { requestId } = socket.lastFrame()
    expect(socket.lastFrame()).toEqual({
      kind: 'command',
      method: 'projectUIHistory',
      sessionKey: 'session-a',
      requestId: expect.stringMatching(/^s\d+$/),
      params: { cut: 4, beforeIndex: 2, surface: 'chat', limit: 3, maxBytes: 256 },
      historyCutReader: reader,
      cancellableRead: true,
    })
    expect(
      new Set([requestId, plainId, siblingId, workspaceId, runRequestId, writeId, approvalId]).size,
    ).toBe(7)
    expect(vi.getTimerCount()).toBe(0)
    const reason = rpcError('CAPABILITY_DENIED')
    const rejected = expect(pending).rejects.toBe(reason)
    socket.emit(
      'data',
      encodeFrame({
        kind: 'request',
        method: 'permission',
        requestId,
        sessionKey: 'session-a',
        params: {},
      }),
    )
    controller.abort(reason)
    expect(socket.lastFrame()).toEqual({ kind: 'session.read.cancel', requestId, sessionKey: 'session-a' })
    await rejected
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    socket.reply(requestId, { result: 'late' }, 'session-a')
    socket.reply(plainId, { result: 'plain' }, 'session-a')
    socket.reply(siblingId, { result: 'sibling' }, 'session-b')
    socket.reply(workspaceId, { result: 'workspace' }, 'session-a')
    socket.reply(runRequestId, { result: 'run' }, 'session-a')
    socket.reply(writeId, { result: 'write' }, 'session-a')
    socket.reply(approvalId, { result: 'approval' }, 'session-a')
    await expect(Promise.all([plain, siblingRead, workspace, run, write, approval])).resolves.toEqual([
      'plain',
      'sibling',
      'workspace',
      'run',
      'write',
      'approval',
    ])
    expect(socket.lastFrame()).toEqual({ kind: 'reply', requestId, sessionKey: 'session-a' })
    live.abort()
    expect(socket.lastFrame().requestId).toBe(requestId)
  })

  it('refuses pre-aborted, stale, unsupported and malformed reader access without writing', async () => {
    const connection = await setupHistory()
    const { socket, remote } = connection
    const binding = historyBinding(remote)
    const { signal } = new AbortController()
    const reason = new Error('already disconnected')
    const count = socket.writes.length
    await expect(
      remote.projectUIHistory(4, 2, {}, { reader, binding, signal: AbortSignal.abort(reason) }),
    ).rejects.toBe(reason)
    await expect(
      remote.projectUIHistory(4, 2, {}, { reader, binding: Symbol(), signal }),
    ).rejects.toMatchObject(unavailable)
    await expect(
      remote.projectUIHistory(4, 2, {}, { reader: 'not-a-reader', binding, signal }),
    ).rejects.toMatchObject(unavailable)
    await expect(
      remote.projectUIHistory(Number.NaN, 2, {}, { reader, binding, signal }),
    ).rejects.toMatchObject(unavailable)
    expect(socket.writes).toHaveLength(count)

    const legacy = await setupHistory(sessionWorkerHello)
    await expect(legacy.remote.projectUIHistory(4, 2, {}, { reader, binding, signal })).rejects.toMatchObject(
      unavailable,
    )
    expect(legacy.socket.writes).toHaveLength(1)
  })

  it('fences history access during same-link replacement before sending the command', async () => {
    const connection = await setupHistory()
    const { remote, channel, socket } = connection
    const signal = new AbortController().signal
    const access = { reader, signal, binding: historyBinding(remote) }
    const anotherRemote = new RemoteSession(
      remote.key,
      remote.writerRunId,
      remote.generation,
      channel,
      remote.cwd,
    )
    await expect(anotherRemote.projectUIHistory(4, 2, {}, access)).rejects.toMatchObject(unavailable)
    const pending = remote.projectUIHistory(4, 2, {}, access)
    const { requestId } = socket.lastFrame()
    const rejected = expect(pending).rejects.toThrow('worker session replaced')
    let replacement: ReturnType<typeof openBrowseSession> | undefined
    const opts = {
      get limit() {
        replacement = openBrowseSession(connection)
        return 4
      },
    }
    await expect(remote.projectUIHistory(4, 2, opts, access)).rejects.toMatchObject(unavailable)
    await rejected
    const next = await replacement
    if (!next) throw new Error('expected the session to be replaced')
    const count = socket.writes.length
    await expect(next.remote.projectUIHistory(4, 2, {}, access)).rejects.toMatchObject(unavailable)
    expect(socket.writes).toHaveLength(count)
    expect(socket.writes.slice(-2).map((frame) => JSON.parse(frame.toString()))).toEqual([
      { kind: 'session.read.cancel', requestId, sessionKey: remote.key },
      expect.objectContaining({ kind: 'session.open', sessionKey: remote.key }),
    ])
  })

  it.each([helloFrame, cancellationHello])(
    'cancels a timed-out history read once and preserves refusals',
    async (frame) => {
      vi.useFakeTimers()
      const { remote, socket } = await setupHistory(frame)
      const cancelBinding = remote.historyReadCancellationBinding
      const access =
        cancelBinding === undefined ? { reader, binding: historyBinding(remote) } : { cancelBinding }
      const controller = new AbortController()
      const timeout = new DOMException('history read timed out', 'TimeoutError')
      const pending = remote.projectUIHistory(4, 2, {}, { ...access, signal: controller.signal })
      const { requestId } = socket.lastFrame()
      const rejected = expect(pending).rejects.toBe(timeout)
      setTimeout(() => controller.abort(timeout), 10)
      await vi.advanceTimersByTimeAsync(10)
      await rejected
      expect(socket.lastFrame()).toEqual({ kind: 'session.read.cancel', requestId, sessionKey: 'session-a' })
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)

      const next = new AbortController()
      const denied = remote.projectUIHistory(4, 2, {}, { ...access, signal: next.signal })
      const deniedId = socket.lastFrame().requestId
      const error = { code: 'CAPABILITY_DENIED', message: 'refused' }
      socket.reply(requestId, { result: 'late' }, 'session-a')
      socket.reply(deniedId, { error }, 'session-a')
      await expect(denied).rejects.toEqual(error)
      next.abort()
      expect(socket.lastFrame().requestId).toBe(deniedId)
    },
  )

  it.each(['close', 'interrupt', 'disconnect'] as const)(
    'retires an active reader on %s and refuses its binding on the replacement',
    async (end) => {
      const connection = await setupHistory()
      const { socket, remote } = connection
      const controller = new AbortController()
      const access = { reader, signal: controller.signal, binding: historyBinding(remote) }
      const pending = remote.projectUIHistory(4, 2, {}, access)
      const { requestId } = socket.lastFrame()
      const rejected = expect(pending).rejects.toThrow(/session closed|interrupted|worker link closed/)
      if (end === 'close') {
        const closing = remote.close()
        const close = socket.lastFrame()
        expect(close.kind).toBe('session.close')
        socket.reply(close.requestId, { result: {} }, 'session-a')
        await closing
      } else if (end === 'interrupt') {
        socket.emit(
          'data',
          encodeFrame({ kind: 'session.interrupted', sessionKey: 'session-a', reason: 'interrupted' }),
        )
      } else socket.emit('close')
      await rejected
      const cancellations = socket.writes
        .map((frame) => JSON.parse(frame.toString()))
        .filter((frame) => frame.kind === 'session.read.cancel')
      expect(cancellations).toEqual(
        end === 'disconnect' ? [] : [{ kind: 'session.read.cancel', requestId, sessionKey: 'session-a' }],
      )
      expect(remote.historyCutReaderBinding).toBeUndefined()
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
      controller.abort()
      socket.reply(requestId, { result: 'late' }, 'session-a')

      const replacement =
        end === 'close'
          ? { socket, ...(await openBrowseSession(connection)) }
          : await setupHistory({ ...helloFrame, workerGeneration: 2 })
      const nextBinding = historyBinding(replacement.remote)
      const signal = new AbortController().signal
      const count = replacement.socket.writes.length
      await expect(
        replacement.remote.projectUIHistory(4, 2, {}, { ...access, signal }),
      ).rejects.toMatchObject(unavailable)
      await expect(remote.projectUIHistory(4, 2, {}, { ...access, signal })).rejects.toMatchObject(
        unavailable,
      )
      expect(replacement.socket.writes).toHaveLength(count)
      const recovered = replacement.remote.projectUIHistory(
        4,
        2,
        {},
        { reader, signal, binding: nextBinding },
      )
      replacement.socket.reply(replacement.socket.lastFrame().requestId, { result: 'current' }, 'session-a')
      await expect(recovered).resolves.toBe('current')
    },
  )
})

describe('WorkerLink workspace read cancellation', () => {
  const unavailable = { data: { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' } }

  it.each<{ helloFrame: NonNullable<Parameters<typeof setupBrowse>[1]>; additional: readonly string[] }>([
    { helloFrame: browseWorkerHello, additional: [] },
    {
      helloFrame: workspaceReadWorkerHello,
      additional: workspaceReadWorkerHello.sessionReadCancellationAdditional,
    },
    {
      helloFrame: { ...browseWorkerHello, sessionReadCancellationAdditional: ['session.workspace.list'] },
      additional: ['session.workspace.list'],
    },
    {
      helloFrame: { ...browseWorkerHello, sessionReadCancellationAdditional: ['session.workspace.read'] },
      additional: ['session.workspace.read'],
    },
    {
      helloFrame: { ...browseWorkerHello, sessionWorkspaceChangesCancellation: true },
      additional: ['session.workspace.changes'],
    },
    {
      helloFrame: workspaceChangesWorkerHello,
      additional: [
        ...workspaceReadWorkerHello.sessionReadCancellationAdditional,
        'session.workspace.changes',
      ],
    },
  ])('publishes the admitted method snapshot for $additional', async ({ helloFrame, additional }) => {
    const connection = setup()
    const { link, socket } = connection
    const { channel, remote } = await openBrowseSession(connection)
    socket.emit('data', encodeFrame(helloFrame))
    const hello = await link.hello
    link.admit({ ...hello })
    const { signal } = new AbortController()
    expect(remote.sessionReadCancellationBinding).toBeUndefined()
    expect(link.sessionReadCancellationMethods).toBeUndefined()
    await expect(
      remote.workspaceFiles('list', '', true, { signal, binding: Symbol() }),
    ).rejects.toMatchObject(unavailable)
    await expect(remote.workspaceChanges({}, { signal, binding: Symbol() })).rejects.toMatchObject(
      unavailable,
    )
    expect(socket.writes).toHaveLength(1)
    link.admit(hello)
    const binding = remote.sessionReadCancellationBinding
    expect(typeof binding).toBe('symbol')
    expect(binding).toBe(link.sessionReadCancellationBinding)
    const methods = ['session.workspace.browse', ...additional]
    expect(link.sessionReadCancellationMethods).toEqual(methods)
    expect(channel.sessionReadCancellationMethods).toEqual(methods)
    expect(remote.sessionReadCancellationMethods).toEqual(methods)
    expect(Object.isFrozen(remote.sessionReadCancellationMethods)).toBe(true)
    const duplicate = additional.includes('session.workspace.changes')
      ? browseWorkerHello
      : workspaceChangesWorkerHello
    socket.emit('data', encodeFrame(duplicate))
    const ping = link.command('ping', {})
    socket.reply(socket.lastFrame().requestId, { result: true })
    await ping
    link.admit(await link.hello)
    expect(remote.sessionReadCancellationBinding).toBe(binding)
    expect(remote.sessionReadCancellationMethods).toEqual(methods)
  })

  it.each([
    { helloFrame: { ...sessionWorkerHello, sessionReferenceFolders: true }, cancellable: false },
    { helloFrame: { ...sessionWorkerHello, workerKind: 'service' }, cancellable: false },
    { helloFrame: browseWorkerHello, cancellable: true },
    { helloFrame: workspaceReadWorkerHello, cancellable: true },
    { helloFrame: compactWorkspaceWorkerHello, cancellable: true },
    { helloFrame: workspaceChangesWorkerHello, cancellable: true },
  ])(
    'keeps ordinary worker command frames without explicit cancellation',
    async ({ helloFrame, cancellable }) => {
      const connection = setup()
      const { link, socket } = connection
      socket.emit('data', encodeFrame(helloFrame))
      link.admit(await link.hello)
      const { remote } = await openBrowseSession(connection)
      expect(remote.sessionReadCancellationBinding !== undefined).toBe(cancellable)
      for (const [operation, browse] of [
        ['list', true],
        ['list', false],
        ['read', false],
      ] as const) {
        const path = 'src'
        const read = remote.workspaceFiles(operation, path, browse)
        const { requestId } = socket.lastFrame()
        expect(socket.lastFrame()).toEqual({
          kind: 'command',
          requestId,
          sessionKey: 'session-a',
          method: 'workspaceFiles',
          params: { operation, path, browse },
        })
        socket.reply(requestId, { result: [] }, 'session-a')
        await expect(read).resolves.toEqual([])
      }
      const params = { scope: 'turn', path: 'src/example.txt', expectedRevision: 'revision-1' } as const
      const changes = remote.workspaceChanges(params)
      const { requestId } = socket.lastFrame()
      expect(socket.lastFrame()).toEqual({
        kind: 'command',
        requestId,
        sessionKey: 'session-a',
        method: 'workspaceChanges',
        params,
      })
      socket.reply(requestId, { result: { status: 'ready' } }, 'session-a')
      await expect(changes).resolves.toEqual({ status: 'ready' })
    },
  )

  it.each([
    { sessionReadCancellation: true },
    { sessionReadCancellation: [] },
    { sessionReadCancellation: ['session.workspace.read'] },
    { sessionReadCancellation: ['session.workspace.browse', 'session.workspace.browse'] },
  ])(
    'rejects a malformed browse capability $sessionReadCancellation',
    async ({ sessionReadCancellation }) => {
      const { link, socket } = setup()
      socket.emit('data', encodeFrame({ ...sessionWorkerHello, sessionReadCancellation }))
      await vi.waitFor(() => expect(link.alive).toBe(false))
      expect(link.sessionReadCancellationBinding).toBeUndefined()
    },
  )

  it.each([
    { ...sessionWorkerHello, sessionReadCancellationAdditional: ['session.workspace.list'] },
    { ...workspaceReadWorkerHello, workerKind: 'service' },
    { ...workspaceReadWorkerHello, workerKey: 'dedicated' },
    { ...workspaceReadWorkerHello, sessionReadCancellationAdditional: [] },
    { ...workspaceReadWorkerHello, sessionReadCancellationAdditional: 'session.workspace.list' },
    {
      ...workspaceReadWorkerHello,
      sessionReadCancellationAdditional: ['session.workspace.list', 'session.workspace.list'],
    },
    { ...workspaceReadWorkerHello, sessionReadCancellationAdditional: ['session.workspace.browse'] },
    {
      ...workspaceReadWorkerHello,
      sessionReadCancellationAdditional: ['session.workspace.read', 'session.workspace.undo'],
    },
    { ...workspaceReadWorkerHello, sessionReadCancellationAdditional: ['session.workspace.changes'] },
  ])('rejects an invalid additional workspace read offer', async (helloFrame) => {
    const { link, socket } = setup()
    socket.emit('data', encodeFrame(helloFrame))
    await vi.waitFor(() => expect(link.alive).toBe(false))
    expect(link.sessionReadCancellationMethods).toBeUndefined()
  })

  it.each([
    { ...sessionWorkerHello, sessionWorkspaceChangesCancellation: true },
    { ...workspaceChangesWorkerHello, workerKind: 'service' },
    { ...workspaceChangesWorkerHello, workerKey: 'dedicated' },
    { ...browseWorkerHello, sessionWorkspaceChangesCancellation: false },
    { ...browseWorkerHello, sessionWorkspaceChangesCancellation: 'true' },
    { ...browseWorkerHello, sessionWorkspaceChangesCancellation: null },
  ])('rejects an invalid workspace changes cancellation offer', async (helloFrame) => {
    const { link, socket } = setup()
    socket.emit('data', encodeFrame(helloFrame))
    await vi.waitFor(() => expect(link.alive).toBe(false))
    expect(link.sessionReadCancellationMethods).toBeUndefined()
  })

  it('closes the link on a malformed duplicate hello', async () => {
    const { link, socket } = await setupBrowse(1, workspaceChangesWorkerHello)
    socket.emit(
      'data',
      encodeFrame({ ...workspaceChangesWorkerHello, sessionWorkspaceChangesCancellation: 1 }),
    )
    await vi.waitFor(() => expect(link.alive).toBe(false))
    expect(link.sessionReadCancellationMethods).toBeUndefined()
  })

  it.each([browseWorkerHello, workspaceReadWorkerHello])(
    'refuses changes opt-in with a legacy worker hello',
    async (helloFrame) => {
      const { socket, remote, binding } = await setupBrowse(1, helloFrame)
      const changes = remote.workspaceChanges({}, { signal: new AbortController().signal, binding })
      expect(socket.writes).toHaveLength(1)
      await expect(changes).rejects.toMatchObject(unavailable)
    },
  )

  it('rejects pre-aborted changes and stale worker bindings without writing', async () => {
    const previous = await setupBrowse(1, workspaceChangesWorkerHello)
    previous.socket.emit('close')
    const { socket, remote, binding } = await setupBrowse(2, workspaceChangesWorkerHello)
    const reason = new Error('already stopped')
    await expect(remote.workspaceChanges({}, { signal: AbortSignal.abort(reason), binding })).rejects.toBe(
      reason,
    )
    const signal = new AbortController().signal
    await expect(remote.workspaceChanges({}, { signal, binding: previous.binding })).rejects.toMatchObject(
      unavailable,
    )
    expect(socket.writes).toHaveLength(1)
  })

  it('cancels workspace changes A → B → A independently of another session and a plain call', async () => {
    const connection = await setupBrowse(1, workspaceChangesWorkerHello)
    const { socket, remote, binding } = connection
    const { remote: sibling } = await openBrowseSession(connection, 'session-b')
    const plain = remote.workspaceChanges({ path: 'A' })
    const plainId = socket.lastFrame().requestId
    const caller = new AbortController()
    const siblingRead = sibling.workspaceChanges({ path: 'A' }, { signal: caller.signal, binding })
    const siblingId = socket.lastFrame().requestId
    const cancelledIds: string[] = []
    for (const path of ['A', 'B', 'A']) {
      const params = { scope: 'turn', path, expectedRevision: 'revision-1' } as const
      const controller = new AbortController()
      const changes = remote.workspaceChanges(params, { signal: controller.signal, binding })
      const { requestId } = socket.lastFrame()
      expect(socket.lastFrame()).toEqual({
        kind: 'command',
        requestId,
        sessionKey: 'session-a',
        method: 'workspaceChanges',
        params,
        cancellableRead: true,
      })
      if (cancelledIds.length < 2) {
        const reason = new Error(`left ${path}`)
        const rejected = expect(changes).rejects.toBe(reason)
        controller.abort(reason)
        await rejected
        expect(socket.lastFrame()).toEqual({
          kind: 'session.read.cancel',
          requestId,
          sessionKey: 'session-a',
        })
        cancelledIds.push(requestId)
      } else {
        expect(new Set([plainId, siblingId, ...cancelledIds, requestId]).size).toBe(5)
        for (const id of cancelledIds) socket.reply(id, { result: 'late' }, 'session-a')
        socket.reply(requestId, { result: 'current A' }, 'session-a')
        await expect(changes).resolves.toBe('current A')
        controller.abort()
        expect(socket.lastFrame().requestId).toBe(requestId)
      }
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    }
    socket.reply(plainId, { result: 'plain' }, 'session-a')
    socket.reply(siblingId, { result: 'sibling' }, 'session-b')
    await expect(Promise.all([plain, siblingRead])).resolves.toEqual(['plain', 'sibling'])
  })

  it('cancels A → B → A by worker request id while concurrent reads, turns and writes finish', async () => {
    const connection = await setupBrowse(1, workspaceReadWorkerHello)
    const { socket, remote, channel, binding } = connection
    const { remote: sibling } = await openBrowseSession(connection, 'session-b')
    const turn = channel.command('run', { runId: 'turn' })
    const turnId = socket.lastFrame().requestId
    const write = channel.command('fileUpload', {})
    const writeId = socket.lastFrame().requestId
    expect(socket.lastFrame()).not.toHaveProperty('cancellableRead')
    const siblingRead = sibling
      .workspaceFiles('read', 'src/example.txt', false, {
        signal: new AbortController().signal,
        binding,
      })
      .catch((error: unknown) => error)
    const siblingId = socket.lastFrame().requestId
    const sameSessionRead = remote.workspaceFiles('read', 'src/example.txt')
    const sameSessionId = socket.lastFrame().requestId
    expect(socket.lastFrame()).not.toHaveProperty('cancellableRead')
    const sameSessionBrowse = remote.workspaceFiles('list', 'concurrent', true, {
      signal: new AbortController().signal,
      binding,
    })
    const sameSessionBrowseId = socket.lastFrame().requestId
    const navigationIds: string[] = []
    for (const [operation, path] of [
      ['list', 'A'],
      ['read', 'B'],
      ['list', 'A'],
    ] as const) {
      const controller = new AbortController()
      const read = remote.workspaceFiles(operation, path, false, { signal: controller.signal, binding })
      const settlement = read.catch((error: unknown) => error)
      const requestId = socket.lastFrame().requestId
      navigationIds.push(requestId)
      expect(socket.lastFrame()).toEqual({
        kind: 'command',
        requestId,
        sessionKey: 'session-a',
        method: 'workspaceFiles',
        cancellableRead: true,
        params: { operation, path, browse: false },
      })
      if (navigationIds.length === 3) {
        for (const priorId of navigationIds.slice(0, -1))
          socket.reply(priorId, { result: 'late' }, 'session-a')
        socket.reply(requestId, { result: 'current A' }, 'session-a')
        await expect(read).resolves.toBe('current A')
        const lastFrame = socket.lastFrame()
        controller.abort()
        expect(socket.lastFrame()).toEqual(lastFrame)
      } else {
        const reason = new Error(`left ${path}`)
        controller.abort(reason)
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
        expect(socket.lastFrame()).toEqual({
          kind: 'session.read.cancel',
          requestId,
          sessionKey: 'session-a',
        })
        const writeCount = socket.writes.length
        controller.abort()
        expect(socket.writes).toHaveLength(writeCount)
        expect(await settlement).toBe(reason)
      }
    }
    expect(
      new Set([turnId, writeId, siblingId, sameSessionId, sameSessionBrowseId, ...navigationIds]).size,
    ).toBe(8)
    expect(navigationIds.every((id) => /^s\d+$/.test(id))).toBe(true)
    socket.reply(turnId, { result: 'turn done' }, 'session-a')
    socket.reply(writeId, { result: 'write done' }, 'session-a')
    socket.reply(sameSessionId, { result: 'file' }, 'session-a')
    socket.reply(sameSessionBrowseId, { result: 'concurrent browse' }, 'session-a')
    socket.reply(siblingId, { result: 'sibling' }, 'session-b')
    await expect(
      Promise.all([turn, write, sameSessionRead, sameSessionBrowse, siblingRead]),
    ).resolves.toEqual(['turn done', 'write done', 'file', 'concurrent browse', 'sibling'])
  })

  it('refuses stale, pre-aborted and unsupported opt-in without writing a command', async () => {
    const { link, socket, channel, remote, binding } = await setupBrowse(1, {
      ...browseWorkerHello,
      sessionReadCancellationAdditional: ['session.workspace.list'],
    })
    const reason = new Error('already stopped')
    const { signal } = new AbortController()
    await expect(
      remote.workspaceFiles('list', 'src', false, { signal: AbortSignal.abort(reason), binding }),
    ).rejects.toBe(reason)
    await expect(
      remote.workspaceFiles('list', '', true, { signal, binding: Symbol() }),
    ).rejects.toMatchObject(unavailable)
    await expect(remote.workspaceFiles('read', '', false, { signal, binding })).rejects.toMatchObject(
      unavailable,
    )
    await expect(
      remote.workspaceFiles('read', 'src/example.txt', true, { signal, binding }),
    ).rejects.toMatchObject(unavailable)
    await expect(
      link.commandCancellableWorkspaceRead(channel, 'session.workspace.read', '', { signal, binding }),
    ).rejects.toMatchObject(unavailable)
    expect(socket.writes).toHaveLength(1)
  })

  it.each(['abort', 'close'] as const)('rechecks %s during serialization before writing', async (change) => {
    const { socket, remote, binding } = await setupBrowse()
    const controller = new AbortController()
    const reason = new Error('aborted while building the frame')
    let closing: Promise<void> | undefined
    const path = {
      toJSON() {
        if (change === 'abort') controller.abort(reason)
        else closing = remote.close()
        return 'src'
      },
    } as unknown as string
    const read = remote.workspaceFiles('list', path, true, { signal: controller.signal, binding })
    if (change === 'abort') {
      await expect(read).rejects.toBe(reason)
      expect(socket.writes).toHaveLength(1)
    } else {
      await expect(read).rejects.toMatchObject(unavailable)
      const { kind, requestId } = socket.lastFrame()
      expect(kind).toBe('session.close')
      expect(socket.writes).toHaveLength(2)
      socket.reply(requestId, { result: {} }, 'session-a')
      await closing
    }
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })

  it.each(['session close', 'session interrupted', 'link disconnect'] as const)(
    'settles a pending enhanced read on %s and keeps its old binding unusable',
    async (end) => {
      vi.useFakeTimers()
      const { socket, channel, remote, binding } = await setupBrowse(1, workspaceChangesWorkerHello)
      const controller = new AbortController()
      const pending = channel.readWorkspace(
        'session.workspace.changes',
        { path: 'src/example.txt' },
        { signal: controller.signal, binding },
        10_000,
      )
      const rejected = expect(pending).rejects.toThrow(/session closed|interrupted|worker link closed/)
      const oldId = socket.lastFrame().requestId
      if (end === 'session close') {
        const close = remote.close()
        const { kind, requestId } = socket.lastFrame()
        expect(kind).toBe('session.close')
        socket.reply(requestId, { result: {} }, 'session-a')
        await close
      } else if (end === 'session interrupted') {
        socket.emit(
          'data',
          encodeFrame({ kind: 'session.interrupted', sessionKey: 'session-a', reason: 'interrupted' }),
        )
      } else {
        socket.emit('close')
      }
      await rejected
      expect(remote.sessionReadCancellationBinding).toBeUndefined()
      expect(remote.sessionReadCancellationMethods).toBeUndefined()
      const writeCount = socket.writes.length
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
      expect(vi.getTimerCount()).toBe(0)
      controller.abort()
      socket.reply(oldId, { result: 'late' }, 'session-a')
      expect(socket.writes).toHaveLength(writeCount)
      const replacement = await setupBrowse(2)
      expect(replacement.binding).not.toBe(binding)
      expect(replacement.remote.sessionReadCancellationMethods).toEqual(['session.workspace.browse'])
      await expect(
        replacement.remote.workspaceFiles('read', 'src/example.txt', false, {
          signal: new AbortController().signal,
          binding: replacement.binding,
        }),
      ).rejects.toMatchObject(unavailable)
      await expect(
        replacement.remote.workspaceFiles('list', 'src', true, {
          signal: new AbortController().signal,
          binding,
        }),
      ).rejects.toMatchObject(unavailable)
      expect(replacement.socket.writes).toHaveLength(1)
      const recovered = replacement.remote.workspaceFiles('list', 'src', true, {
        signal: new AbortController().signal,
        binding: replacement.binding,
      })
      const replacementId = replacement.socket.lastFrame().requestId
      expect(replacementId).toBe(oldId)
      socket.reply(oldId, { result: 'old link' }, 'session-a')
      replacement.socket.reply(replacementId, { result: 'new link' }, 'session-a')
      await expect(recovered).resolves.toBe('new link')
    },
  )

  it.each([
    'session.workspace.browse',
    'session.workspace.list',
    'session.workspace.read',
    'session.workspace.changes',
  ] as const)(
    'sends one timeout cancellation for %s and clears the deadline and listener',
    async (method) => {
      vi.useFakeTimers()
      const { socket, channel, binding } = await setupBrowse(1, workspaceChangesWorkerHello)
      const controller = new AbortController()
      const cancellation = { signal: controller.signal, binding }
      const pending =
        method === 'session.workspace.changes'
          ? channel.readWorkspace(method, { path: 'src' }, cancellation, 10)
          : channel.readWorkspace(method, 'src', cancellation, 10)
      const { requestId } = socket.lastFrame()
      const command = method === 'session.workspace.changes' ? 'workspaceChanges' : 'workspaceFiles'
      const rejected = expect(pending).rejects.toThrow(`worker command ${command} timed out`)
      await vi.advanceTimersByTimeAsync(10)
      await rejected
      expect(socket.lastFrame()).toEqual({ kind: 'session.read.cancel', requestId, sessionKey: 'session-a' })
      expect(vi.getTimerCount()).toBe(0)
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
      socket.reply(requestId, { result: 'late' }, 'session-a')
      controller.abort()
      expect(socket.writes).toHaveLength(3)
    },
  )

  it.each(['refusal', 'wrong session'] as const)('settles a %s reply without resending', async (kind) => {
    vi.useFakeTimers()
    const { socket, channel, binding } = await setupBrowse(1, workspaceChangesWorkerHello)
    const controller = new AbortController()
    const pending = channel.readWorkspace(
      'session.workspace.changes',
      { path: 'src' },
      { signal: controller.signal, binding },
      10,
    )
    const { requestId } = socket.lastFrame()
    const error = { code: 'DENIED', message: 'refused' }
    if (kind === 'refusal') {
      socket.reply(requestId, { error }, 'session-a')
      await expect(pending).rejects.toEqual(error)
    } else {
      socket.reply(requestId, { result: 'wrong' }, 'session-b')
      await expect(pending).rejects.toThrow('worker reply session mismatch')
    }
    controller.abort()
    expect(socket.writes).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(0)
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })

  it.each(['command write fails', 'cancel write fails', 'abort during write'] as const)(
    'releases the read when %s',
    async (fault) => {
      vi.useFakeTimers()
      const { socket, channel, binding } = await setupBrowse()
      const controller = new AbortController()
      const reason = new Error('aborted')
      const injected = new Error('injected write failure')
      const write = socket.write.bind(socket)
      vi.spyOn(socket, 'write').mockImplementation((data) => {
        const { kind } = JSON.parse(data.toString())
        if (fault === 'command write fails' && kind === 'command') throw injected
        if (fault === 'cancel write fails' && kind === 'session.read.cancel') throw injected
        if (fault === 'abort during write' && kind === 'command') controller.abort(reason)
        return write(data)
      })
      const result = channel.readWorkspace(
        'session.workspace.browse',
        'src',
        { signal: controller.signal, binding },
        10,
      )
      if (fault === 'cancel write fails') controller.abort(reason)
      await expect(result).rejects.toBe(fault === 'command write fails' ? injected : reason)
      expect(vi.getTimerCount()).toBe(0)
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
      controller.abort()
      expect(socket.writes.map((bytes) => JSON.parse(bytes.toString()).kind)).toEqual([
        'session.open',
        ...(fault === 'command write fails' ? [] : ['command']),
        ...(fault === 'abort during write' ? ['session.read.cancel'] : []),
      ])
    },
  )
})

describe('WorkerLink compact workspace reads', () => {
  const params = { path: 'note.md', revision: 'a'.repeat(64) }
  const unavailable = { data: { code: 'SESSION_WORKSPACE_READ_IF_CHANGED_UNAVAILABLE' } }

  it.each([false, true])(
    'takes the compact offer only from the admitted first hello (%s)',
    async (offered) => {
      const connection = setup()
      const { link, socket } = connection
      const { remote } = await openBrowseSession(connection)
      socket.emit('data', encodeFrame(offered ? compactWorkspaceWorkerHello : workspaceReadWorkerHello))
      const hello = await link.hello
      link.admit({ ...hello, workspaceReadIfChanged: true })
      expect(link.workspaceReadIfChangedBinding()).toBeUndefined()
      link.admit(hello)
      const binding = link.workspaceReadIfChangedBinding()
      expect(typeof binding === 'symbol').toBe(offered)
      if (binding) expect(remote.workspaceReadIfChangedAccess(binding)).toEqual(expect.any(Symbol))
      socket.emit('data', encodeFrame(offered ? workspaceReadWorkerHello : compactWorkspaceWorkerHello))
      const ping = link.command('ping', {})
      socket.reply(socket.lastFrame().requestId, { result: true })
      await ping
      expect(link.workspaceReadIfChangedBinding()).toBe(binding)
    },
  )

  it.each([
    { ...compactWorkspaceWorkerHello, workspaceReadIfChanged: false },
    { ...compactWorkspaceWorkerHello, workspaceReadIfChanged: 'true' },
    { ...browseWorkerHello, workspaceReadIfChanged: true },
    { ...compactWorkspaceWorkerHello, workerKind: 'plugin' },
    { ...compactWorkspaceWorkerHello, workerKey: 'dedicated' },
  ])('rejects a malformed or non-shared compact offer %j', async (hello) => {
    const { link, socket } = setup()
    socket.emit('data', encodeFrame(hello))
    await vi.waitFor(() => expect(link.alive).toBe(false))
  })

  it('writes the registered compact frame, cancels once and rejects stale access after session replacement', async () => {
    const {
      link,
      socket,
      channel,
      remote,
      binding: ordinaryBinding,
    } = await setupBrowse(1, compactWorkspaceWorkerHello)
    const workerBinding = link.workspaceReadIfChangedBinding()
    if (workerBinding === undefined) throw new Error('compact worker binding unavailable')
    const binding = remote.workspaceReadIfChangedAccess(workerBinding)
    if (binding === undefined) throw new Error('compact session binding unavailable')
    const controller = new AbortController()
    const access = { binding, signal: controller.signal }
    const before = socket.writes.length
    await expect(
      remote.workspaceReadIfChanged(params, { ...access, binding: ordinaryBinding }),
    ).rejects.toMatchObject(unavailable)
    await expect(channel.command('workspaceReadIfChanged', params)).rejects.toMatchObject(unavailable)
    await expect(link.commandForSession(remote.key, 'workspaceReadIfChanged', params)).rejects.toMatchObject(
      unavailable,
    )
    expect(socket.writes).toHaveLength(before)

    const read = remote.workspaceReadIfChanged(params, access)
    const { requestId } = socket.lastFrame()
    expect(socket.lastFrame()).toEqual({
      kind: 'command',
      requestId,
      sessionKey: remote.key,
      method: 'workspaceReadIfChanged',
      params,
      cancellableRead: true,
    })
    const reason = new Error('cancel compact read')
    controller.abort(reason)
    await expect(read).rejects.toBe(reason)
    expect(socket.lastFrame()).toEqual({ kind: 'session.read.cancel', requestId, sessionKey: remote.key })
    expect(socket.writes).toHaveLength(before + 2)
    socket.reply(requestId, { result: { unchanged: true, ...params } }, remote.key)

    const activeAccess = { binding, signal: new AbortController().signal }
    const active = remote.workspaceReadIfChanged(params, activeAccess)
    const closing = channel.closeSession()
    socket.reply(socket.lastFrame().requestId, { result: undefined }, remote.key)
    await expect(active).rejects.toThrow('session closed')
    await closing
    const replacement = await openBrowseSession({ link, socket }, remote.key, 2)
    const writes = socket.writes.length
    await expect(replacement.remote.workspaceReadIfChanged(params, activeAccess)).rejects.toMatchObject(
      unavailable,
    )
    await expect(remote.workspaceReadIfChanged(params, activeAccess)).rejects.toMatchObject(unavailable)
    expect(socket.writes).toHaveLength(writes)
    const newBinding = replacement.remote.workspaceReadIfChangedAccess(workerBinding)
    if (newBinding === undefined) throw new Error('replacement compact access unavailable')
    const recovered = replacement.remote.workspaceReadIfChanged(params, {
      ...activeAccess,
      binding: newBinding,
    })
    socket.reply(socket.lastFrame().requestId, { result: { unchanged: true, ...params } }, remote.key)
    await expect(recovered).resolves.toEqual({ unchanged: true, ...params })
  })

  it.each(['worker refusal', 'wrong session reply', 'disconnect'] as const)(
    'settles a compact read once on %s',
    async (failure) => {
      const { link, socket, remote } = await setupBrowse(1, compactWorkspaceWorkerHello)
      const workerBinding = link.workspaceReadIfChangedBinding()
      if (workerBinding === undefined) throw new Error('compact worker binding unavailable')
      const binding = remote.workspaceReadIfChangedAccess(workerBinding)
      if (binding === undefined) throw new Error('compact session binding unavailable')
      const access = { binding, signal: new AbortController().signal }
      const before = socket.writes.length
      await expect(
        remote.workspaceReadIfChanged({ ...params, revision: `${params.revision}\n` }, access),
      ).rejects.toMatchObject({ message: 'INVALID_PARAMS' })
      expect(socket.writes).toHaveLength(before)

      const pending = remote.workspaceReadIfChanged(params, access)
      const { requestId } = socket.lastFrame()
      const refusal = { code: 'E_COMMAND', message: 'read refused' }
      if (failure === 'worker refusal') {
        socket.reply(requestId, { error: refusal }, remote.key)
        await expect(pending).rejects.toEqual(refusal)
      } else if (failure === 'wrong session reply') {
        socket.reply(requestId, { result: { unchanged: true, ...params } }, 'other-session')
        await expect(pending).rejects.toThrow('worker reply session mismatch')
      } else {
        socket.emit('close')
        await expect(pending).rejects.toThrow('worker link closed')
        const next = await setupBrowse(2, compactWorkspaceWorkerHello)
        const writes = next.socket.writes.length
        await expect(next.remote.workspaceReadIfChanged(params, access)).rejects.toMatchObject(unavailable)
        expect(next.socket.writes).toHaveLength(writes)
      }
      expect(socket.writes).toHaveLength(before + 1)
    },
  )
})

describe('WorkerLink workspace change summaries', () => {
  const params = { mode: 'marks' } as const
  const unavailable = { data: { code: 'SESSION_WORKSPACE_CHANGE_SUMMARY_UNAVAILABLE' } }

  it.each([false, true])(
    'takes the summary offer only from the admitted first hello (%s)',
    async (compact) => {
      const { link, socket } = setup()
      socket.emit('data', encodeFrame(compact ? workspaceSummaryWorkerHello : workspaceChangesWorkerHello))
      const hello = await link.hello
      link.admit({ ...hello, workspaceChangeSummary: true })
      expect(link.workspaceChangeSummaryBinding()).toBeUndefined()
      link.admit(hello)
      const { remote } = await openBrowseSession({ link, socket })
      const worker = link.workspaceChangeSummaryBinding()
      expect(typeof worker === 'symbol').toBe(compact)
      socket.emit('data', encodeFrame(compact ? workspaceChangesWorkerHello : workspaceSummaryWorkerHello))
      const ping = link.command('ping', {})
      socket.reply(socket.lastFrame().requestId, { result: true })
      await ping
      expect(link.workspaceChangeSummaryBinding()).toBe(worker)

      // A caller without a summary grant keeps the original changes frame on either version.
      const binding = remote.sessionReadCancellationBinding as symbol
      const signal = new AbortController().signal
      await expect(remote.workspaceChangeSummary(params, { signal, binding })).rejects.toMatchObject(
        unavailable,
      )
      const original = remote.workspaceChanges({ scope: 'session' }, { signal, binding })
      const { requestId } = socket.lastFrame()
      expect(socket.lastFrame()).toEqual({
        kind: 'command',
        requestId,
        sessionKey: remote.key,
        method: 'workspaceChanges',
        params: { scope: 'session' },
        cancellableRead: true,
      })
      socket.reply(requestId, { result: 'full' }, remote.key)
      await expect(original).resolves.toBe('full')
    },
  )

  it.each([
    { ...browseWorkerHello, workspaceChangeSummary: true },
    { ...workspaceSummaryWorkerHello, workspaceChangeSummary: false },
    { ...workspaceSummaryWorkerHello, workspaceChangeSummary: 'true' },
    { ...workspaceSummaryWorkerHello, workerKind: 'service' },
  ])('rejects invalid summary combinations', async (hello) => {
    const { link, socket } = setup()
    socket.emit('data', encodeFrame(hello))
    await vi.waitFor(() => expect(link.alive).toBe(false))
  })

  it.each(['abort', 'timeout', 'replaced', 'unsupported', 'wrong session'] as const)(
    'settles a compact frame once on %s',
    async (failure) => {
      vi.useFakeTimers()
      const { link, socket, remote, channel } = await setupBrowse(1, workspaceSummaryWorkerHello)
      const worker = link.workspaceChangeSummaryBinding()
      const binding = worker === undefined ? undefined : remote.workspaceChangeSummaryAccess(worker)
      if (binding === undefined) throw new Error('summary access unavailable')
      const controller = new AbortController()
      const access = { binding, signal: controller.signal }
      const before = socket.writes.length
      await expect(channel.command('workspaceChangeSummary', params)).rejects.toMatchObject(unavailable)
      await expect(
        link.commandForSession(remote.key, 'workspaceChangeSummary', params),
      ).rejects.toMatchObject(unavailable)
      const filtered = { ...params, path: 'note.md' }
      await expect(remote.workspaceChangeSummary(filtered, access)).rejects.toMatchObject({
        message: 'INVALID_PARAMS',
      })
      expect(socket.writes).toHaveLength(before)

      const work = channel.readWorkspace('session.workspace.changeSummary', params, access, 10)
      const { requestId } = socket.lastFrame()
      expect(socket.lastFrame()).toEqual({
        kind: 'command',
        requestId,
        sessionKey: remote.key,
        method: 'workspaceChangeSummary',
        params,
        cancellableRead: true,
      })
      const result = work.catch((error: unknown) => error)
      const reason = new Error('cancelled by caller')
      const unsupported = { code: 'E_COMMAND', message: 'unsupported command' }
      if (failure === 'abort') controller.abort(reason)
      else if (failure === 'timeout') await vi.advanceTimersByTimeAsync(10)
      else if (failure === 'replaced') {
        const replacement = await openBrowseSession({ link, socket }, remote.key, 2)
        await expect(replacement.remote.workspaceChangeSummary(params, access)).rejects.toMatchObject(
          unavailable,
        )
      } else if (failure === 'unsupported') socket.reply(requestId, { error: unsupported }, remote.key)
      else socket.reply(requestId, { result: {} }, 'different-session')
      const expected = {
        abort: reason,
        timeout: new Error('worker command workspaceChangeSummary timed out'),
        replaced: new Error('worker session replaced'),
        unsupported,
        'wrong session': new Error('worker reply session mismatch'),
      }[failure]
      await expect(result).resolves.toEqual(expected)
      socket.reply(requestId, { result: 'late' }, remote.key)
      controller.abort()
      const writes = socket.writes.slice(before).map((bytes) => JSON.parse(bytes.toString()))
      expect(writes.map(({ kind }) => kind)).toEqual([
        'command',
        ...(['abort', 'timeout', 'replaced'].includes(failure) ? ['session.read.cancel'] : []),
        ...(failure === 'replaced' ? ['session.open'] : []),
      ])
      if (writes[1])
        expect(writes[1]).toEqual({ kind: 'session.read.cancel', requestId, sessionKey: remote.key })
      expect(vi.getTimerCount()).toBe(0)
    },
  )
})

describe('WorkerLink command settlement', () => {
  it('forwards only decision invalidation scope from the worker, never extra data', async () => {
    const socket = new FakeSocket()
    const changes: unknown[] = []
    const link = new WorkerLink(socket as unknown as Socket, {
      onEvent() {},
      async onRequest() {},
      onDecisionsChanged: (detail) => changes.push(detail),
    })
    socket.emit(
      'data',
      encodeFrame({
        kind: 'decisionsChanged',
        detail: {
          profile: 'default',
          principal: { id: 'operator', org: 'local', role: 'owner' },
          decisions: [{ prompt: 'private' }],
        },
      }),
    )
    await vi.waitFor(() =>
      expect(changes).toEqual([{ profile: 'default', principal: { id: 'operator', org: 'local' } }]),
    )
    socket.emit('data', encodeFrame({ kind: 'decisionsChanged', detail: { profile: 'default' } }))
    await vi.waitFor(() => expect(link.alive).toBe(false))
    expect(changes).toHaveLength(1)
  })

  it.each(['revoke', 'close-session'] as const)(
    'keeps the %s session stopped until a new turn while preserving its sibling',
    async (way) => {
      const socket = new FakeSocket()
      const signals: AbortSignal[] = []
      const link = new WorkerLink(socket as unknown as Socket, {
        onEvent() {},
        async onRequest(_frame, signal) {
          signals.push(signal)
        },
      })
      const request = (sessionKey: string, id: string) =>
        socket.emit(
          'data',
          encodeFrame({ kind: 'request', requestId: id, sessionKey, method: 'permission', params: {} }),
        )
      request('a', 'first')
      request('b', 'sibling')
      await vi.waitFor(() => expect(signals).toHaveLength(2))
      link.resetSessionRequests('a')
      if (way === 'revoke') link.revokeSessionRequests('a')
      else {
        const closing = link.closeSession('a', 'stopped')
        const frame = JSON.parse(socket.writes.at(-1)!.toString().trim()) as { requestId: string }
        socket.emit(
          'data',
          encodeFrame({ kind: 'reply', requestId: frame.requestId, sessionKey: 'a', result: {} }),
        )
        await closing
      }
      expect(signals[0]?.aborted).toBe(true)
      expect(signals[0]?.reason).toBe('stopped')
      expect(signals[1]?.aborted).toBe(false)
      request('a', 'late')
      await vi.waitFor(() => expect(signals).toHaveLength(3))
      expect(signals[2]?.aborted).toBe(true)
      link.resetSessionRequests('a')
      request('a', 'new-turn')
      await vi.waitFor(() => expect(signals).toHaveLength(4))
      expect(signals[3]?.aborted).toBe(false)
      socket.emit('close')
      expect(signals[1]?.aborted).toBe(true)
      expect(signals[3]?.aborted).toBe(true)
    },
  )

  it('fails the process link on an unsafe hello generation', async () => {
    const { link, socket } = setup()
    socket.emit(
      'data',
      encodeFrame({
        kind: 'hello',
        token: 'token',
        workerKey: '@shared',
        workerGeneration: Number.MAX_SAFE_INTEGER + 1,
        profileHash: 'profile',
        workerKind: 'session',
      }),
    )
    await vi.waitFor(() => expect(link.alive).toBe(false))
  })

  it('rejects a reply carrying another session key', async () => {
    const { link, socket } = setup()
    const command = link.commandForSession('a', 'ping', {})
    socket.emit(
      'data',
      encodeFrame({ kind: 'reply', requestId: 's1', sessionKey: 'b', result: { ok: true } }),
    )
    await expect(command).rejects.toThrow('session mismatch')
    expect(link.alive).toBe(true)
  })

  it('keeps legacy reference input and cancels only the combined worker command', async () => {
    const { link, socket } = setup()
    const key = 'session-a'
    const channel = link.session(key, {
      binding: {
        version: 1,
        sessionKey: key,
        workspaceId: 'a'.repeat(64),
        revision: 1,
        canonicalRoot: '/workspace',
      },
    })
    const reply = (requestId: string, result: unknown) =>
      socket.emit('data', encodeFrame({ kind: 'reply', sessionKey: key, requestId, result }))
    reply('s1', { sessionKey: key, writerRunId: 'writer', generation: 1, lastSeq: 0 })
    await channel.hello
    const remote = new RemoteSession(key, 'writer', 1, channel, '/workspace')
    const input = { query: 'file src/', includeFolders: true }
    const legacy = { items: [], truncated: false }
    const folders = { ...legacy, folders: { paths: ['src/sub'], truncated: false } }
    await expect(remote.references('search', input)).rejects.toMatchObject({
      data: { code: 'SESSION_REFERENCE_FOLDERS_UNAVAILABLE' },
    })
    const legacySearch = remote.references('search', input.query)
    const frame = (index: number) =>
      JSON.parse(String(socket.writes[index])) as {
        method: string
        requestId: string
        sessionKey: string
        params: Record<string, unknown>
      }
    const legacyRequest = frame(1)
    expect(legacyRequest).toMatchObject({ method: 'references', params: { input: input.query } })

    socket.emit(
      'data',
      encodeFrame({
        kind: 'hello',
        token: 'token',
        workerKey: '@shared',
        workerKind: 'session',
        workerGeneration: 1,
        profileHash: 'profile',
        sessionReferenceFolders: true,
      }),
    )
    const hello = await link.hello
    expect(remote.referenceFoldersBinding).toBeUndefined()
    link.admit(hello)
    const controller = new AbortController()
    const combined = remote.references('search', input, controller.signal)
    const searchRequest = frame(2)
    const runId = searchRequest.params.runId
    expect(searchRequest).toMatchObject({
      method: 'references',
      sessionKey: key,
      params: { input, runId: expect.stringMatching(/^reference:/) },
    })
    controller.abort()
    const cancellation = frame(3)
    expect(cancellation).toMatchObject({ method: 'abort', sessionKey: key, params: { runId } })
    await expect(combined).rejects.toMatchObject({ name: 'AbortError' })
    reply(searchRequest.requestId, folders)
    reply(cancellation.requestId, {})
    reply(legacyRequest.requestId, legacy)
    await expect(legacySearch).resolves.toEqual(legacy)
    expect(socket.writes.slice(2).map((_, index) => frame(index + 2).method)).toEqual(['references', 'abort'])

    const disconnected = remote.references('search', input)
    socket.emit('close')
    await expect(disconnected).rejects.toThrow('worker link closed')
    expect(remote.referenceFoldersBinding).toBeUndefined()
  })

  it('routes logs by their frame session and rejects a session frame without a key', async () => {
    const socket = new FakeSocket()
    const logs: string[] = []
    const link = new WorkerLink(socket as unknown as Socket, {
      onEvent() {},
      async onRequest() {},
      onLog: (sessionKey, _level, message) => logs.push(`${sessionKey}:${message}`),
    })
    socket.emit(
      'data',
      Buffer.concat([
        encodeFrame({ kind: 'log', sessionKey: 'a', level: 'info', message: 'one' }),
        encodeFrame({ kind: 'log', sessionKey: 'b', level: 'info', message: 'two' }),
      ]),
    )
    await vi.waitFor(() => expect(logs).toEqual(['a:one', 'b:two']))
    socket.emit('data', encodeFrame({ kind: 'event', event: { seq: 1 } }))
    await vi.waitFor(() => expect(link.alive).toBe(false))
  })

  it('does not settle a later reply before an earlier event projection finishes', async () => {
    let release: (() => void) | undefined
    const projected = new Promise<void>((resolve) => {
      release = resolve
    })
    const socket = new FakeSocket()
    const link = new WorkerLink(socket as unknown as Socket, {
      onEvent: () => projected,
      async onRequest() {},
    })
    const command = link.commandForSession('session-a', 'ping', {}, { timeoutMs: 31_000 })
    let settled = false
    void command.then(() => {
      settled = true
    })
    socket.emit(
      'data',
      Buffer.concat([
        encodeFrame({
          kind: 'hello',
          token: 'token',
          workerKey: '@shared',
          workerGeneration: 1,
          profileHash: 'profile',
          workerKind: 'session',
        }),
        encodeFrame({ kind: 'event', sessionKey: 'session-a', event: { seq: 1 } }),
        encodeFrame({ kind: 'reply', sessionKey: 'session-a', requestId: 's1', result: { ok: true } }),
      ]),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(settled).toBe(false)
    release?.()
    await expect(command).resolves.toEqual({ ok: true })
  })

  it('prevents a closed session channel from commanding a replacement with the same key', async () => {
    const { link, socket } = setup()
    socket.emit('data', encodeFrame(browseWorkerHello))
    link.admit(await link.hello)
    const old = link.session('session-a', {
      binding: {
        version: 1,
        sessionKey: 'session-a',
        workspaceId: 'a'.repeat(64),
        revision: 1,
        canonicalRoot: '/workspace',
      },
    })
    expect(old.sessionReadCancellationBinding).toBeUndefined()
    socket.emit(
      'data',
      encodeFrame({
        kind: 'reply',
        sessionKey: 'session-a',
        requestId: 's1',
        result: { writerRunId: 'old', generation: 1 },
      }),
    )
    await old.hello
    const binding = old.sessionReadCancellationBinding
    if (binding === undefined) throw new Error('open channel did not publish its binding')
    const closing = old.closeSession()
    socket.emit(
      'data',
      encodeFrame({ kind: 'reply', sessionKey: 'session-a', requestId: 's2', result: undefined }),
    )
    await closing

    const replacement = link.session('session-a', {
      binding: {
        version: 1,
        sessionKey: 'session-a',
        workspaceId: 'a'.repeat(64),
        revision: 1,
        canonicalRoot: '/workspace',
      },
      resume: true,
    })
    socket.emit(
      'data',
      encodeFrame({
        kind: 'reply',
        sessionKey: 'session-a',
        requestId: 's3',
        result: { writerRunId: 'new', generation: 2 },
      }),
    )
    await replacement.hello
    const writesBeforeStaleCalls = socket.writes.length

    expect(replacement.sessionReadCancellationBinding).toBe(binding)
    expect(old.sessionReadCancellationBinding).toBeUndefined()
    await expect(
      old.readWorkspace('session.workspace.browse', '', { signal: new AbortController().signal, binding }),
    ).rejects.toMatchObject({
      data: { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' },
    })
    await expect(old.command('ping', {})).rejects.toThrow('worker session channel closed')
    await expect(old.tail(1)).rejects.toThrow('worker session channel closed')
    expect(socket.writes).toHaveLength(writesBeforeStaleCalls)
  })

  it('isolates a failed session projection without blocking another session', async () => {
    const socket = new FakeSocket()
    const order: number[] = []
    // The failure observer throwing (it runs notices and cleanup) must stay inside the link: the
    // frame chain has no one to hand a rejection to, and an unhandled one ends the daemon.
    const onSessionFailure = vi.fn(() => {
      throw new Error('observer failed')
    })
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    onTestFinished(() => void process.off('unhandledRejection', onUnhandled))
    const link = new WorkerLink(socket as unknown as Socket, {
      onEvent: async (sessionKey, event) => {
        order.push(event.seq)
        if (sessionKey === 'session-a') throw new Error('projection failed')
      },
      async onRequest(frame) {
        return frame.requestId
      },
      onSessionFailure,
    })
    socket.emit(
      'data',
      Buffer.concat([
        encodeFrame({
          kind: 'hello',
          token: 'token',
          workerKey: '@shared',
          workerGeneration: 1,
          profileHash: 'profile',
          workerKind: 'session',
        }),
        encodeFrame({ kind: 'event', sessionKey: 'session-a', event: { seq: 1 } }),
        encodeFrame({ kind: 'event', sessionKey: 'session-a', event: { seq: 2 } }),
        encodeFrame({ kind: 'event', sessionKey: 'session-b', event: { seq: 3 } }),
        ...[{ release: 'lease', lane: 'main' }, { release: 'lease' }].map((params, index) =>
          encodeFrame({
            kind: 'request',
            requestId: `w${index}`,
            method: 'artifact-media-read',
            sessionKey: 'session-a',
            params,
          }),
        ),
      ]),
    )
    await vi.waitFor(() => expect(onSessionFailure).toHaveBeenCalledOnce())
    expect(link.alive).toBe(true)
    expect(order).toEqual([1, 3])
    await new Promise((r) => setTimeout(r, 20))
    expect(unhandled).toEqual([])
    expect(socket.writes.map((bytes) => JSON.parse(bytes.toString()).result)).toEqual(['w1'])
  })

  it.each([
    ['result', { result: { ok: true } }],
    ['error', { error: { code: 'E_TEST', message: 'refused' } }],
  ] as const)('clears the command deadline after a %s reply', async (_kind, reply) => {
    vi.useFakeTimers()
    const { link, socket } = setup()
    const command = link.command('ping', {}, { timeoutMs: 31_000 })
    expect(vi.getTimerCount()).toBe(1)

    socket.reply('s1', reply)
    if ('error' in reply) await expect(command).rejects.toEqual(reply.error)
    else await expect(command).resolves.toEqual(reply.result)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears every pending deadline when the link closes', async () => {
    vi.useFakeTimers()
    const { link } = setup()
    const first = link.command('ping', {}, { timeoutMs: 31_000 })
    const second = link.command('ping', {}, { timeoutMs: 31_000 })
    expect(vi.getTimerCount()).toBe(2)

    link.close('test')
    await expect(first).rejects.toThrow('worker link closed')
    await expect(second).rejects.toThrow('worker link closed')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('immediately notifies an exit observer registered after local close', () => {
    const { link } = setup()
    link.close('before observer registration')
    const exited = vi.fn()
    link.onExit(exited)
    expect(exited).toHaveBeenCalledOnce()
  })

  it('keeps timeout and late-reply settlement single-shot', async () => {
    vi.useFakeTimers()
    const { link, socket } = setup()
    const command = link.command('ping', {}, { timeoutMs: 10 })
    const rejection = expect(command).rejects.toThrow('worker command ping timed out')
    await vi.advanceTimersByTimeAsync(10)
    await rejection
    expect(vi.getTimerCount()).toBe(0)

    socket.reply('s1', { result: { late: true } })
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('installation errors across worker frames', () => {
  it.each([
    ['E_PACKAGE_SOURCE', 'E_PACKAGE_SOURCE'],
    ['E_PACKAGE_PREVIEW_STALE', 'E_PACKAGE_PREVIEW_STALE'],
    ['private path and token', 'SEMANTIC_REJECTED'],
  ])('preserves only declared package reasons: %s', async (reason, code) => {
    const socket = new FakeSocket()
    const link = new WorkerLink(socket as unknown as Socket, {
      onEvent() {},
      async onRequest() {
        throw rpcError('SEMANTIC_REJECTED', { reason, secret: 'private' })
      },
    })
    const channel = new SharedSessionChannel((frame) => socket.emit('data', encodeFrame(frame)))
    const pending = channel.run('session', () =>
      channel.request('plugin-manage', {}, new AbortController().signal),
    )
    const rejected = expect(pending).rejects.toMatchObject({ code })
    await vi.waitFor(() => expect(socket.writes.length).toBe(1))
    const bytes = socket.writes[0]
    if (!bytes) throw new Error('missing reply')
    const reply = JSON.parse(bytes.toString())
    expect(JSON.stringify(reply)).not.toContain('private')
    channel.settle(reply)
    await rejected
    socket.emit('close')
    expect(link.alive).toBe(false)
  })

  it.each([
    [
      rpcError('CAPABILITY_DENIED', { code: 'SKILL_INSTALL_LOCAL_OWNER_REQUIRED', secret: 'private' }),
      'SKILL_INSTALL_LOCAL_OWNER_REQUIRED',
    ],
    [rpcError('INVALID_PARAMS', { secret: 'private' }), 'SKILL_INSTALL_INVALID'],
    [new Error('SKILL_READ_REJECTED'), 'SKILL_READ_REJECTED'],
    [new Error('private path and token'), 'SKILL_INSTALL_FAILED'],
  ])('preserves safe categories without arbitrary messages', async (failure, code) => {
    const socket = new FakeSocket()
    const link = new WorkerLink(socket as unknown as Socket, {
      onEvent() {},
      async onRequest() {
        throw failure
      },
    })
    const channel = new SharedSessionChannel((frame) => socket.emit('data', encodeFrame(frame)))
    const pending = channel.run('session', () =>
      channel.request('skill-install', {}, new AbortController().signal),
    )
    const rejected = expect(pending).rejects.toEqual({ code, message: code })
    await vi.waitFor(() => expect(socket.writes.length).toBe(1))
    const bytes = socket.writes[0]
    if (!bytes) throw new Error('missing reply')
    const reply = JSON.parse(bytes.toString())
    expect(JSON.stringify(reply)).not.toContain('private')
    channel.settle(reply)
    await rejected
    socket.emit('close')
    expect(link.alive).toBe(false)
  })
})

describe('managed-session and bound-wake refusals across worker frames', () => {
  it.each([
    [
      'managed-session' as const,
      rpcError('CAPABILITY_DENIED', { reason: 'WORKSPACE_NOT_AUTHORIZED', path: '/private/root' }),
      { code: -32006, data: { code: 'CAPABILITY_DENIED', reason: 'WORKSPACE_NOT_AUTHORIZED' } },
    ],
    [
      'managed-session' as const,
      rpcError('CAPABILITY_DENIED', {
        reason: 'FULL_ACCESS_UNAVAILABLE',
        missing: 'os-boundary',
        path: '/private/root',
      }),
      {
        code: -32006,
        data: { code: 'CAPABILITY_DENIED', reason: 'FULL_ACCESS_UNAVAILABLE', missing: 'os-boundary' },
      },
    ],
    [
      'managed-session' as const,
      rpcError('CAPABILITY_DENIED', { reason: 'private detail', missing: 'private detail' }),
      { code: -32006, data: { code: 'CAPABILITY_DENIED' } },
    ],
    [
      'bound-wake' as const,
      rpcError('INVALID_PARAMS', {
        code: 'UNDECLARED_CUSTOM_COMPONENT',
        reason: 'private detail about undeclared custom component',
      }),
      {
        code: -32602,
        message: 'INVALID_PARAMS',
        data: { code: 'UNDECLARED_CUSTOM_COMPONENT' },
      },
    ],
  ])('keeps the refusal reason for the plugin and nothing else (%s)', async (method, failure, expected) => {
    const socket = new FakeSocket()
    const link = new WorkerLink(socket as unknown as Socket, {
      onEvent() {},
      async onRequest() {
        throw failure
      },
    })
    const channel = new SharedSessionChannel((frame) => socket.emit('data', encodeFrame(frame)))
    const pending = channel.run('@profile', () => channel.request(method, {}, new AbortController().signal))
    const rejected = expect(pending).rejects.toMatchObject(expected)
    await vi.waitFor(() => expect(socket.writes.length).toBe(1))
    const bytes = socket.writes[0]
    if (!bytes) throw new Error('missing reply')
    const reply = JSON.parse(bytes.toString())
    expect(JSON.stringify(reply)).not.toMatch(/private/)
    channel.settle(reply)
    await rejected
    socket.emit('close')
    expect(link.alive).toBe(false)
  })

  it('keeps a generic reply for an unknown failure', async () => {
    const socket = new FakeSocket()
    new WorkerLink(socket as unknown as Socket, {
      onEvent() {},
      async onRequest() {
        throw new Error('boom')
      },
    })
    const channel = new SharedSessionChannel((frame) => socket.emit('data', encodeFrame(frame)))
    const pending = channel.run('@profile', () =>
      channel.request('managed-session', {}, new AbortController().signal),
    )
    const rejected = expect(pending).rejects.toMatchObject({ code: 'E_REQUEST' })
    await vi.waitFor(() => expect(socket.writes.length).toBe(1))
    const bytes = socket.writes[0]
    if (!bytes) throw new Error('missing reply')
    channel.settle(JSON.parse(bytes.toString()))
    await rejected
  })
})

describe('WorkerLink preview frames', () => {
  it('hands a preview frame to onPreview after the events before it, without its kind or key', async () => {
    const socket = new FakeSocket()
    const order: string[] = []
    let releaseEvent!: () => void
    const eventDone = new Promise<void>((resolve) => {
      releaseEvent = resolve
    })
    new WorkerLink(socket as unknown as Socket, {
      onEvent: async () => {
        await eventDone
        order.push('event')
      },
      onPreview: (key, update) => order.push(`preview:${key}:${JSON.stringify(update)}`),
      async onRequest() {},
    })
    socket.emit('data', encodeFrame({ kind: 'event', sessionKey: 's', seq: 1, event: { seq: 1, type: 'x' } }))
    socket.emit(
      'data',
      encodeFrame({
        kind: 'preview',
        sessionKey: 's',
        lane: 'main',
        effectId: 'e1',
        stream: 'text',
        offset: 0,
        delta: 'hi',
      }),
    )
    await new Promise((r) => setTimeout(r, 10))
    expect(order).toEqual([])
    releaseEvent()
    await vi.waitFor(() => expect(order).toHaveLength(2))
    expect(order).toEqual([
      'event',
      'preview:s:{"lane":"main","effectId":"e1","stream":"text","offset":0,"delta":"hi"}',
    ])
  })

  it('closes the link on a preview frame without a session key', async () => {
    const { link, socket } = setup()
    socket.emit(
      'data',
      encodeFrame({ kind: 'preview', lane: 'main', effectId: 'e1', stream: 'text', offset: 0, delta: 'x' }),
    )
    await vi.waitFor(() => expect(link.alive).toBe(false))
  })
})

it('routes load progress only to its pending open and sends cancellation without settling the open', async () => {
  const { link, socket } = setup()
  const controller = new AbortController()
  const progress = vi.fn()
  const pending = link.openSession(
    's',
    { binding: {} as never },
    { historySignal: controller.signal, onHistoryProgress: progress },
  )
  const result = pending.catch((error: Error) => error.message)
  const frame = JSON.parse(socket.writes.at(-1)!.toString().trim()) as { requestId: string }
  socket.emit(
    'data',
    encodeFrame({
      kind: 'session.loading',
      requestId: frame.requestId,
      sessionKey: 'other',
      verifiedSeq: 1,
      lastSeq: 2,
    }),
  )
  socket.emit(
    'data',
    encodeFrame({
      kind: 'session.loading',
      requestId: frame.requestId,
      sessionKey: 's',
      verifiedSeq: 1,
      lastSeq: 2,
    }),
  )
  await vi.waitFor(() => expect(progress).toHaveBeenCalledWith({ verifiedSeq: 1, lastSeq: 2 }))
  expect(progress).toHaveBeenCalledOnce()
  expect(link.alive).toBe(true)
  controller.abort()
  expect(JSON.parse(socket.writes.at(-1)!.toString().trim())).toEqual({
    kind: 'session.open.cancel',
    requestId: frame.requestId,
    sessionKey: 's',
  })
  socket.emit(
    'data',
    encodeFrame({
      kind: 'reply',
      requestId: frame.requestId,
      sessionKey: 's',
      error: { code: 'E_LEDGER_INTEGRITY', message: 'cancelled' },
    }),
  )
  expect(await result).toContain('cancelled')
  link.close('test finished')
})

it('fences old epochs before replying to revocation, and cannot revive them on reopen or link loss', async () => {
  const { link, socket } = setup()
  const context: PermissionContext = {
    sessionKey: 'owner',
    sessionId: 'incarnation',
    epoch: 0,
    policy: 'full-access',
    actor: { id: 'local', org: 'local', role: 'owner', deptPath: [], attrs: {} },
  }
  const admission = (value: PermissionContext) =>
    permissionEffectAdmission({
      context: { expected: value, current: link.permissionFence.bind(value) },
      unavailable: () => new Error('revoked'),
    })
  const old = admission(context)
  const sibling = admission({ ...context, sessionKey: 'sibling' })
  await old.verify()
  const acknowledged = new Promise<void>((resolve) => socket.once('write', () => resolve()))
  socket.emit(
    'data',
    encodeFrame({
      kind: 'request',
      method: 'permission-revoke',
      sessionKey: 'owner',
      requestId: 'revoke',
      params: { sessionId: context.sessionId, epoch: 0 },
    }),
  )
  await acknowledged
  expect(socket.writes.map((b) => JSON.parse(b.toString()))).toContainEqual({
    kind: 'reply',
    sessionKey: 'owner',
    requestId: 'revoke',
    result: null,
  })
  expect(() => old.assertActive()).toThrow('revoked')
  expect(() => admission(context).assertActive()).toThrow('revoked')
  const fresh = admission({ ...context, epoch: 1 })
  await fresh.verify()
  link.permissionFence.revoke('owner', context.sessionId, 0)
  fresh.assertActive()
  sibling.assertActive()
  link.permissionFence.closeSession('owner')
  link.permissionFence.openSession('owner')
  expect(() => fresh.assertActive()).toThrow('revoked')
  const reopened = admission({ ...context, sessionId: 'reopened' })
  await reopened.verify()
  socket.emit('close')
  expect(() => reopened.assertActive()).toThrow('revoked')
  expect(() => sibling.assertActive()).toThrow('revoked')
})

it('bounds scoped close and waits for confirmed process fencing before resolving all callers', async () => {
  vi.useFakeTimers()
  const { link, socket } = setup()
  let fenced!: () => void
  const exit = new Promise<void>((resolve) => {
    fenced = resolve
  })
  const fence = vi.fn(() => exit)
  const channel = link.session(
    'scoped',
    { binding: {} as never, resumePermission: 'receipt' },
    undefined,
    undefined,
    undefined,
    fence,
  )
  const open = JSON.parse(socket.writes.at(-1)!.toString())
  socket.emit(
    'data',
    encodeFrame({ kind: 'reply', sessionKey: 'scoped', requestId: open.requestId, result: {} }),
  )
  await channel.hello
  let closed = false
  const joined = Promise.all([channel.closeSession(), channel.closeSession()]).then(() => {
    closed = true
  })
  await vi.advanceTimersByTimeAsync(5001)
  expect(fence).toHaveBeenCalledTimes(1)
  expect(closed).toBe(false)
  fenced()
  await joined
  expect(closed).toBe(true)
  link.close('test complete')
  vi.useRealTimers()
})

it('keeps a failed admission fenced until an unconfirmed process actually exits', async () => {
  vi.useFakeTimers()
  try {
    const processGeneration = Object.assign(new EventEmitter(), {
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
    })
    const child = processGeneration as unknown as ChildProcess
    const fence = fenceWorker({ close() {} }, child)
    const refusal = expect(fence()).rejects.toThrow('has not exited')
    await vi.advanceTimersByTimeAsync(5000)
    await refusal
    let released = false
    const close = closeUnpublishedSession(
      {
        closeSession: async () => {
          throw new Error('unconfirmed')
        },
      },
      child,
    ).then(() => {
      released = true
    })
    await vi.advanceTimersByTimeAsync(1001)
    expect(released).toBe(false)
    expect(processGeneration.kill).toHaveBeenCalledWith('SIGKILL')
    processGeneration.emit('exit')
    await close
    expect(released).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})
