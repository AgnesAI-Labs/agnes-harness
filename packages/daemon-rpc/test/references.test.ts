import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { JsonRpcRequest } from '@agnes/daemon-foundation/rpc'
import type { HostSession } from '@agnes/host'
import { type ContentBlock, META_KEY, rpcError, type SessionWorkspaceChangesParams } from '@agnes/protocol'
import { assert, expect, it, vi } from 'vitest'
import { registerAcp } from '../src/local/methods/acp.js'
import { type AgnesContext, registerAgnes } from '../src/local/methods/agnes.js'
import { encodeUIHistoryCursor } from '../src/local/methods/session-history.js'
import { negotiateReferenceFolders, resolvePromptReferences } from '../src/local/references.js'
import type { SessionEntry } from '../src/local/sessions.js'
import { registerWorkspaceFiles } from '../src/local/workspace-files.js'
import { negotiateWorkspaceReadCancellation } from '../src/local/workspace-read-cancellation.js'

const browseMethod = '_agnes/v1/session.workspace.browse'
const conditionalMethod = '_agnes/v1/session.workspace.readIfChanged'
const requestedRevision = 'a'.repeat(64)
const changesMethod = 'session.workspace.changes'
const summaryMethod = '_agnes/v1/session.workspace.changeSummary'
const summaryCapability = ['result', 'agentCapabilities', '_meta', META_KEY, 'workspaceChangeSummary']
const unavailableSummary = {
  error: { message: 'SEMANTIC_REJECTED', data: { code: 'SESSION_WORKSPACE_CHANGE_SUMMARY_UNAVAILABLE' } },
}
const openingMethod = 'session.projectUIOpening'
const openingRpc = `_agnes/v1/${openingMethod}`
const patchMethod = 'session.projectUIPatch'
const patchRpc = `_agnes/v1/${patchMethod}`
const resync = { error: { message: 'INTERNAL_ERROR', data: { code: 'UI_PROJECTION_RESYNC_REQUIRED' } } }
const workspaceFileMethods = [
  'session.workspace.browse',
  'session.workspace.list',
  'session.workspace.read',
] as const
const workspaceMethods = [...workspaceFileMethods, changesMethod]
type WorkspaceOperation = 'browse' | 'list' | 'read' | 'changes' | 'readIfChanged' | 'changeSummary'
type ChangesInput = Omit<SessionWorkspaceChangesParams, 'sessionId'>
type Cancellation = { signal: AbortSignal; binding: symbol }
const cancelReadMethod = '_agnes/v1/session.read.cancel'
const unavailableRead = {
  error: { message: 'SEMANTIC_REJECTED', data: { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' } },
}
const cancelledRead = {
  error: { message: 'SEMANTIC_REJECTED', data: { code: 'SESSION_READ_CANCELLED' } },
}
const deniedRead = { error: { message: 'CAPABILITY_DENIED' } }
const capability = ['result', 'agentCapabilities', '_meta', META_KEY, 'sessionReadCancellation']
const conditionalCapability = ['result', 'agentCapabilities', '_meta', META_KEY, 'workspaceReadIfChanged']
const unavailableConditional = {
  error: { message: 'SEMANTIC_REJECTED', data: { code: 'SESSION_WORKSPACE_READ_IF_CHANGED_UNAVAILABLE' } },
}
const sessionMethods = (reply: unknown) =>
  (reply as { result: { families: Array<{ name: string; methods: string[] }> } }).result.families.find(
    ({ name }) => name === 'session',
  )?.methods
const listing = (path: string) => ({
  path,
  observedAt: '2026-09-18T00:00:00.000Z',
  revision: 'synthetic',
  gitStatus: 'unavailable',
  truncated: false,
  entries: [],
})
const file = (path: string) => ({
  path,
  observedAt: '2026-09-18T00:00:00.000Z',
  revision: 'synthetic',
  size: 4,
  binary: false,
  truncated: false,
  text: 'note',
})
const changes = (scope: ChangesInput['scope'] = 'session') => ({
  scope,
  revision: 'a'.repeat(64),
  observedAt: '2026-09-18T00:00:00.000Z',
  fromSeq: 0,
  toSeq: 2,
  turn: null,
  truncated: false,
  unrecorded: false,
  files: [],
})
const changedFile = (path: string) => ({
  path,
  kind: 'modified',
  basis: 'session',
  diffStatus: 'binary',
  freshness: 'unavailable',
  afterRevision: requestedRevision,
  currentRevision: 'unavailable',
  effects: [
    {
      callSeq: 0,
      receiptSeq: 1,
      resultSeq: 2,
      toolUseId: 'write-fixture',
      tool: 'write',
      turn: 1,
      observedAt: '2026-09-18T00:00:00.000Z',
      decisionId: 'fixture',
      enforcement: 'full',
    },
  ],
})

function workspaceReadRpc() {
  const connectors: LocalEndpoint[] = []
  const work = new Map<
    string,
    { signal: AbortSignal; complete: () => void; reject: (error: unknown) => void }
  >()
  const worker: {
    binding?: symbol
    methods?: readonly string[]
    compact?: symbol
    changes?: boolean
    summary?: symbol | undefined
  } = {}
  const workerCapability = {
    get sessionReadCancellationBinding() {
      return worker.binding
    },
    get sessionReadCancellationMethods() {
      return worker.methods
    },
    workspaceReadIfChangedBinding: () => worker.compact,
    workspaceChangeSummaryBinding: () => worker.summary,
    get commandCancellableWorkspaceRead() {
      return worker.changes ? () => undefined : undefined
    },
  }
  let currentWorker = workerCapability
  const fileResults = new Map<string, object>()
  const compactResults = new Map<string, object>()
  const changesResults = new Map<string, object>()
  const summaryResults = new Map<string, object>()
  const owned = new Map<string, string>()
  const sessions = new Map<string, Pick<SessionEntry, 'session' | 'generation' | 'ac'>>()
  const remote = (
    sessionId: string,
    binding: symbol | undefined,
    methods = worker.methods,
    patchBinding?: symbol,
  ) => {
    const compactWorker = worker.compact
    const compactAccess = Symbol()
    const summaryWorker = worker.summary
    const summaryAccess = Symbol()
    const respond = (path: string, result: unknown, cancel?: Cancellation, expected = binding) => {
      if (!cancel) return Promise.resolve(result)
      if (cancel.binding !== expected) throw new Error('Read used a different binding')
      const key = JSON.stringify([sessionId, path])
      const signal = cancel.signal
      let abort: () => void
      return new Promise((resolve, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        work.set(key, { signal, complete: () => resolve(result), reject })
      }).finally(() => {
        signal.removeEventListener('abort', abort)
        work.delete(key)
      })
    }
    const timeline = { sessionId, upto: 2, opState: null, nodes: [], turns: [] }
    const opening = { timeline, hasEarlier: false, startIndex: 0, totalNodes: 0 }
    const result = {
      lastSeq: timeline.upto,
      projectUI: vi.fn(async (_upto?: number, _options?: object, _access?: Cancellation) => timeline),
      projectUIOpening: vi.fn(async (_opts: object, _access?: Cancellation) => opening),
      projectUIPatch: vi.fn(
        async (from: number, _upto?: number, _options?: object, _access?: Cancellation) => ({
          kind: 'patch' as const,
          patch: {
            sessionId,
            from,
            upto: timeline.upto,
            opState: null,
            changes: [],
            turnChanges: [],
            totalNodes: 0,
          },
        }),
      ),
      uiPatchCancellationBinding: patchBinding,
      sessionReadCancellationBinding: binding,
      sessionReadCancellationMethods: methods,
      workspaceFiles: vi.fn((operation: string, path: string, _browse: boolean, cancel?: Cancellation) =>
        respond(path, operation === 'read' ? (fileResults.get(path) ?? file(path)) : listing(path), cancel),
      ),
      workspaceReadIfChangedAccess: vi.fn((offer: symbol): symbol | undefined =>
        offer === compactWorker ? compactAccess : undefined,
      ),
      workspaceReadIfChanged: vi.fn(({ path }: { path: string; revision: string }, access: Cancellation) =>
        respond(path, compactResults.get(path), access, compactAccess),
      ),
      workspaceChanges: vi.fn((input: ChangesInput, cancel?: Cancellation) =>
        respond(input.path ?? '', changesResults.get(sessionId) ?? changes(input.scope), cancel),
      ),
      workspaceChangeSummaryAccess: (offer: symbol) => (offer === summaryWorker ? summaryAccess : undefined),
      workspaceChangeSummary: vi.fn((input: { mode: 'count' | 'marks' }, access: Cancellation) =>
        respond('summary', summaryResults.get(input.mode), access, summaryAccess),
      ),
    }
    sessions.set(sessionId, {
      session: result as unknown as HostSession,
      generation: 1,
      ac: new AbortController(),
    })
    return result
  }
  let nextId = 0
  const request = (method: string, params: object, metadata?: JsonRpcRequest['_meta']): JsonRpcRequest => ({
    jsonrpc: '2.0',
    id: ++nextId,
    method,
    params,
    ...(metadata ? { _meta: metadata } : {}),
  })
  const rpc = (ep: LocalEndpoint, method: string, params: object = {}, metadata?: JsonRpcRequest['_meta']) =>
    ep.handle(request(method, params, metadata))
  const connect = (principalId = 'owner', legacy = false) => {
    const clock = () => 0
    const ep = new LocalEndpoint({ clock, principalId })
    connectors.push(ep)
    const cx = {
      auth: { config: { transport: 'unix' }, nonces: { consume: () => true }, clock },
      authKind: 'local',
      credentialKind: 'local',
      host: {
        profile: { name: 'local-dev', presets: { default: 'standard', allowed: ['standard'] }, provider: {} },
      },
      registry: {
        get: (id: string) => sessions.get(id),
        require: (id: string) => {
          const found = sessions.get(id)
          if (!found) throw rpcError('SESSION_NOT_FOUND', { sessionId: id })
          return found
        },
      },
      workspaces: { admitsExtraRoots: false, sessionPath: () => undefined },
      sessionOwnership: {
        resolve: (id: string) => {
          const principalId = owned.get(id)
          return principalId === undefined ? undefined : { principalId }
        },
      },
      ...(legacy
        ? { sessionReadCancellationBinding: () => worker.binding }
        : { sessionReadCancellationWorker: () => currentWorker }),
      agnesVersion: '0.0.0',
    } as unknown as AgnesContext
    const feeds = new Map()
    const attached = new Map()
    registerAcp(ep, cx, feeds, attached)
    registerAgnes(ep, cx, feeds, attached)
    return ep
  }
  return {
    worker,
    fileResults,
    compactResults,
    changesResults,
    summaryResults,
    replaceWorker: (inherited = false) => {
      currentWorker = inherited
        ? (Object.create(workerCapability) as typeof currentWorker)
        : { ...workerCapability }
    },
    owned,
    sessions,
    remote,
    connect,
    initialize: (ep: LocalEndpoint, clientCapabilities?: object) =>
      rpc(ep, 'initialize', {
        protocolVersion: 1,
        _meta: { [META_KEY]: { clientId: 'same-label' } },
        clientCapabilities,
      }),
    browse: (ep: LocalEndpoint, sessionId: string, path: string, metadata?: JsonRpcRequest['_meta']) =>
      rpc(ep, browseMethod, { sessionId, path }, metadata),
    changes: (
      ep: LocalEndpoint,
      sessionId: string,
      input: ChangesInput,
      metadata?: JsonRpcRequest['_meta'],
    ) => rpc(ep, `_agnes/v1/${changesMethod}`, { sessionId, ...input }, metadata),
    summaryRequest: (input: object, requestId?: string) =>
      request(
        summaryMethod,
        input,
        requestId === undefined ? undefined : { [META_KEY]: { readRequestId: requestId } },
      ),
    summary: (ep: LocalEndpoint, mode: 'count' | 'marks', requestId?: string) =>
      rpc(
        ep,
        summaryMethod,
        { sessionId: 'one', mode },
        requestId === undefined ? undefined : { [META_KEY]: { readRequestId: requestId } },
      ),
    read: (
      ep: LocalEndpoint,
      sessionId: string,
      path: string,
      requestId?: string,
      operation: WorkspaceOperation = 'browse',
    ) =>
      rpc(
        ep,
        `_agnes/v1/session.workspace.${operation}`,
        operation === 'changeSummary'
          ? { sessionId, mode: 'count' }
          : { sessionId, path, ...(operation === 'readIfChanged' ? { revision: requestedRevision } : {}) },
        requestId === undefined ? undefined : { [META_KEY]: { readRequestId: requestId } },
      ),
    opening: (sessionId: string, requestId?: string, surface = 'web') =>
      request(
        openingRpc,
        { sessionId, surface },
        requestId === undefined ? undefined : { [META_KEY]: { readRequestId: requestId } },
      ),
    patchRequest: (sessionId: string, requestId?: string, surface = 'web', after = 2, upto?: number) =>
      request(
        patchRpc,
        { sessionId, surface, after, ...(upto === undefined ? {} : { upto }) },
        requestId === undefined ? undefined : { [META_KEY]: { readRequestId: requestId } },
      ),
    conditionalRequest: (sessionId: string, path: string, requestId: string) =>
      request(
        conditionalMethod,
        { sessionId, path, revision: requestedRevision },
        {
          [META_KEY]: { readRequestId: requestId },
        },
      ),
    patch: (ep: LocalEndpoint, sessionId: string, surface = 'web', after = 2) =>
      rpc(ep, patchRpc, { sessionId, surface, after }),
    full: (ep: LocalEndpoint, sessionId: string, metadata?: JsonRpcRequest['_meta']) =>
      rpc(ep, '_agnes/v1/session.projectUI', { sessionId, surface: 'web' }, metadata),
    detach: (ep: LocalEndpoint, sessionId: string) => rpc(ep, '_agnes/v1/session.detach', { sessionId }),
    list: (ep: LocalEndpoint) => rpc(ep, '_agnes/v1/apis.list'),
    cancel: (ep: LocalEndpoint, sessionId: string, requestId: string) =>
      rpc(ep, cancelReadMethod, { sessionId, requestId }),
    pending: (sessionId: string, path: string) => {
      const request = work.get(JSON.stringify([sessionId, path]))
      if (!request) throw new Error(`No in-flight workspace read for ${sessionId} ${path}`)
      return request
    },
    work,
    close: () => Promise.all(connectors.map((ep) => ep.close())),
  }
}

async function openingRpcFixture() {
  const fixture = workspaceReadRpc()
  fixture.owned.set('one', 'owner')
  fixture.worker.methods = [...workspaceMethods, openingMethod]
  const binding = Symbol('worker')
  fixture.worker.binding = binding
  const worker = fixture.remote('one', binding)
  const endpoint = fixture.connect()
  const initialized = await fixture.initialize(endpoint)
  expect(initialized).toHaveProperty(capability, [...workspaceMethods, openingMethod])
  return { ...fixture, endpoint, binding, sessionWorker: worker }
}

it('publishes a verified opening only after handoff, once, and releases the shared read ID', async () => {
  const f = await openingRpcFixture()
  const ep = f.endpoint
  try {
    const response = await ep.handleForSend(f.opening('one', 'shared'))
    assert(response)
    expect(response).toHaveProperty('result.timeline.upto', 2)
    const [opts, access] = f.sessionWorker.projectUIOpening.mock.calls[0] ?? []
    expect(opts).toEqual({ surface: 'web', maxNodes: expect.any(Number), maxBytes: expect.any(Number) })
    expect(access).toEqual({ signal: expect.any(AbortSignal), binding: f.binding })
    await expect(f.read(ep, 'one', 'src', 'shared')).resolves.toMatchObject({
      error: { message: 'INVALID_PARAMS' },
    })
    expect(ep.beforeSend(response)).toBe(response)
    expect(ep.beforeSend(response)).toBe(response)
    await expect(f.patch(ep, 'one')).resolves.toMatchObject(resync)
    ep.finishSend(response, true)
    ep.finishSend(response, false)
    await expect(f.patch(ep, 'one')).resolves.toHaveProperty('result.kind', 'patch')
    await expect(f.cancel(ep, 'one', 'shared')).resolves.toHaveProperty('result', {})
    expect(access?.signal.aborted).toBe(false)
    await expect(ep.handle(f.opening('one', 'shared'))).resolves.toHaveProperty('result.timeline.upto', 2)
  } finally {
    await f.close()
  }
})

it.each([
  'cancelled',
  'owner revoked',
  'capability lost',
  'worker replaced',
  'generation changed',
  'closed',
] as const)('refuses a prepared opening when %s before handoff', async (reason) => {
  const f = await openingRpcFixture()
  const ep = f.endpoint
  try {
    const response = await ep.handleForSend(f.opening('one', 'held'))
    assert(response)
    expect(response).toHaveProperty('result.timeline.upto', 2)
    if (reason === 'cancelled' || reason === 'owner revoked')
      await expect(f.cancel(ep, 'one', 'held')).resolves.toHaveProperty('result', {})
    if (reason === 'owner revoked') f.owned.delete('one')
    if (reason === 'capability lost') f.worker.methods = workspaceMethods
    if (reason === 'worker replaced') f.worker.binding = Symbol('next worker')
    if (reason === 'generation changed') {
      const entry = f.sessions.get('one')
      assert(entry)
      entry.generation += 1
    }
    if (reason === 'closed') await ep.close()
    const expected = reason === 'cancelled' ? cancelledRead : deniedRead
    expect(ep.beforeSend(response)).toMatchObject(expected)
    expect(ep.beforeSend(response)).toMatchObject(expected)
    ep.finishSend(response, true)
    if (reason === 'closed') {
      const access = f.sessionWorker.projectUIOpening.mock.lastCall?.[1]
      expect(access?.signal.aborted).toBe(true)
      return
    }

    f.owned.set('one', 'owner')
    f.worker.binding = f.binding
    f.worker.methods = [...workspaceMethods, openingMethod]
    await expect(f.patch(ep, 'one')).resolves.toMatchObject(resync)
    await expect(ep.handle(f.opening('one', 'held'))).resolves.toHaveProperty('result.timeline.upto', 2)
    await expect(f.patch(ep, 'one')).resolves.toHaveProperty('result.kind', 'patch')
  } finally {
    await f.close()
  }
})

it('discards stale handoffs without clearing a newer request or an advanced patch baseline', async () => {
  const f = await openingRpcFixture()
  const ep = f.endpoint
  try {
    await expect(ep.handle(f.opening('one'))).resolves.toHaveProperty('result.timeline.upto', 2)
    const dropped = await ep.handleForSend(f.opening('one', 'repeat'))
    assert(dropped)
    ep.finishSend(dropped, false)
    const pending = await ep.handleForSend(f.opening('one', 'repeat'))
    assert(pending)
    ep.finishSend(dropped, true)
    await expect(f.read(ep, 'one', 'src', 'repeat')).resolves.toMatchObject({
      error: { message: 'INVALID_PARAMS' },
    })

    const otherSurface = await ep.handleForSend(f.opening('one', 'other', 'tui'))
    assert(otherSurface)
    await expect(f.patch(ep, 'one')).resolves.toHaveProperty('result.kind', 'patch')
    expect(ep.beforeSend(pending)).toMatchObject(deniedRead)
    expect(ep.beforeSend(otherSurface)).toBe(otherSurface)
    ep.finishSend(otherSurface, true)
    await expect(f.patch(ep, 'one', 'tui')).resolves.toHaveProperty('result.kind', 'patch')
    await expect(f.patch(ep, 'one')).resolves.toHaveProperty('result.kind', 'patch')
  } finally {
    await f.close()
  }
})

it('isolates A to B to A openings and rejects a duplicate ID already used by browse', async () => {
  const f = await openingRpcFixture()
  const ep = f.endpoint
  try {
    f.owned.set('two', 'owner')
    f.remote('two', f.binding)
    const browse = f.read(ep, 'one', 'src', 'id')
    await expect(ep.handle(f.opening('one', 'id'))).resolves.toMatchObject({
      error: { message: 'INVALID_PARAMS' },
    })
    f.pending('one', 'src').complete()
    await expect(browse).resolves.toHaveProperty('result.path', 'src')

    const first = await ep.handleForSend(f.opening('one', 'id'))
    const legacy = await ep.handleForSend(f.opening('one', undefined, 'tui'))
    const other = await ep.handleForSend(f.opening('two', 'id'))
    assert(first && legacy && other)
    await expect(f.cancel(ep, 'one', 'id')).resolves.toHaveProperty('result', {})
    await expect(f.detach(ep, 'one')).resolves.toHaveProperty('result', {})
    expect(ep.beforeSend(legacy)).toMatchObject(deniedRead)
    await expect(ep.handle(f.opening('one', 'return'))).resolves.toHaveProperty('result.timeline.upto', 2)
    expect(ep.beforeSend(first)).toMatchObject(cancelledRead)
    expect(ep.beforeSend(other)).toBe(other)
    ep.finishSend(first, false)
    ep.finishSend(other, true)
    await expect(f.patch(ep, 'one')).resolves.toHaveProperty('result.kind', 'patch')
    await expect(f.patch(ep, 'two')).resolves.toHaveProperty('result.kind', 'patch')
  } finally {
    await f.close()
  }
})

it('keeps history and workspace browse in the same read ID scope', async () => {
  const f = workspaceReadRpc()
  f.owned.set('one', 'owner')
  f.worker.binding = Symbol()
  const historyMethod = 'session.projectUIHistory'
  f.worker.methods = [...workspaceMethods, historyMethod]
  const remote = f.remote('one', f.worker.binding)
  Object.assign(remote, {
    historyReadCancellationBinding: Symbol(),
    projectUIHistory: async (cut: number) => ({
      sessionId: 'one',
      cut,
      startIndex: 0,
      totalNodes: 0,
      nodes: [],
      turns: [],
    }),
  })
  const ep = f.connect()
  const history = {
    jsonrpc: '2.0' as const,
    id: 'history',
    method: `_agnes/v1/${historyMethod}`,
    params: {
      sessionId: 'one',
      cursor: encodeUIHistoryCursor({
        sessionId: 'one',
        generation: 1,
        surface: null,
        cut: 2,
        beforeIndex: 0,
        totalNodes: 0,
      }),
    },
    _meta: { [META_KEY]: { readRequestId: 'shared' } },
  }
  try {
    await f.initialize(ep)
    const browse = f.read(ep, 'one', 'src', 'shared')
    await expect(ep.handle(history)).resolves.toHaveProperty('error.message', 'INVALID_PARAMS')
    await expect(f.cancel(ep, 'one', 'shared')).resolves.toHaveProperty('result', {})
    await expect(browse).resolves.toMatchObject(cancelledRead)
    const ready = await ep.handleForSend(history)
    assert(ready)
    expect(ready).toHaveProperty('result.cut', 2)
    await expect(f.read(ep, 'one', 'src', 'shared')).resolves.toHaveProperty(
      'error.message',
      'INVALID_PARAMS',
    )
    await expect(f.cancel(ep, 'one', 'shared')).resolves.toHaveProperty('result', {})
    expect(ep.beforeSend(ready)).toMatchObject(cancelledRead)
    ep.finishSend(ready, false)
    const retry = f.read(ep, 'one', 'src', 'shared')
    f.pending('one', 'src').complete()
    await expect(retry).resolves.toHaveProperty('result.path', 'src')
  } finally {
    await f.close()
  }
})

it('keeps the oldest published window usable while an opening on another key is discarded', async () => {
  const f = await openingRpcFixture()
  const ep = f.endpoint
  try {
    await expect(ep.handle(f.opening('one'))).resolves.toHaveProperty('result.timeline.upto', 2)
    for (let index = 0; index < 32; index += 1) {
      const id = `session-${index}`
      f.owned.set(id, 'owner')
      f.remote(id, f.binding)
      if (index < 31) {
        await expect(ep.handle(f.opening(id))).resolves.toHaveProperty('result.timeline.upto', 2)
      } else {
        const pending = await ep.handleForSend(f.opening(id, 'dropped'))
        assert(pending)
        expect(pending).toHaveProperty('result.timeline.upto', 2)
        ep.finishSend(pending, false)
        await expect(f.patch(ep, id)).resolves.toMatchObject(resync)
      }
    }
    await expect(f.patch(ep, 'one')).resolves.toHaveProperty('result.kind', 'patch')
  } finally {
    await f.close()
  }
})

it('releases invalid and throwing openings, preserves legacy calls and clears the connection on reconnect', async () => {
  const f = await openingRpcFixture()
  const ep = f.endpoint
  try {
    const { projectUIOpening } = f.sessionWorker
    projectUIOpening.mockRejectedValueOnce(rpcError('INTERNAL_ERROR', { code: 'SYNTHETIC' }))
    await expect(ep.handleForSend(f.opening('one', 'reuse'))).resolves.toHaveProperty(
      'error.data.code',
      'SYNTHETIC',
    )
    const nominal = await projectUIOpening({})
    projectUIOpening.mockResolvedValueOnce({ ...nominal, timeline: { ...nominal.timeline, upto: -1 } })
    await expect(ep.handleForSend(f.opening('one', 'reuse'))).resolves.toHaveProperty(
      'error.data.code',
      'RESULT_INVALID',
    )
    const first = f.opening('one')
    await expect(
      ep.handleForSend({ jsonrpc: '2.0', method: first.method, params: first.params }),
    ).resolves.toBeUndefined()
    await expect(f.patch(ep, 'one')).resolves.toMatchObject(resync)
    await expect(ep.handle(f.opening('one', 'reuse'))).resolves.toHaveProperty('result.timeline.upto', 2)

    await ep.close()
    f.worker.methods = workspaceMethods
    const oldWorkerConnection = f.connect()
    expect(await f.initialize(oldWorkerConnection)).toHaveProperty(capability, workspaceMethods)
    projectUIOpening.mockClear()
    await expect(oldWorkerConnection.handle(f.opening('one', 'reuse'))).resolves.toMatchObject(
      unavailableRead,
    )
    expect(projectUIOpening).not.toHaveBeenCalled()
    await expect(oldWorkerConnection.handle(f.opening('one'))).resolves.toHaveProperty(
      'result.timeline.upto',
      2,
    )
    expect(projectUIOpening.mock.lastCall).toEqual([
      { surface: 'web', maxNodes: expect.any(Number), maxBytes: expect.any(Number) },
    ])
    await expect(f.patch(oldWorkerConnection, 'one')).resolves.toHaveProperty('result.kind', 'patch')
  } finally {
    await f.close()
  }
})

async function patchRpcFixture() {
  const f = workspaceReadRpc()
  const workerBinding = Symbol('worker')
  const patchBinding = Symbol('session patch')
  const methods = [...workspaceMethods, openingMethod, patchMethod]
  f.owned.set('one', 'owner')
  f.worker.binding = workerBinding
  f.worker.methods = methods
  const remote = f.remote('one', workerBinding, methods, patchBinding)
  const ep = f.connect()
  const initialized = await f.initialize(ep)
  return { ...f, ep, workerBinding, remoteSession: remote, patchBinding, methods, initialized }
}

it('negotiates patch cancellation with browse and preserves the untagged public and legacy calls', async () => {
  const f = await patchRpcFixture()
  try {
    expect(f.initialized).toHaveProperty(capability, f.methods)
    const forged = { [META_KEY]: { readRequestId: 'same', cancellableRead: true, patchFallback: true } }
    await expect(f.full(f.ep, 'one', forged)).resolves.toHaveProperty('result.upto', 2)
    expect(f.remoteSession.projectUI.mock.lastCall).toEqual([undefined, { surface: 'web' }])
    await expect(f.ep.handle(f.patchRequest('one', 'same'))).resolves.toHaveProperty('result.kind', 'patch')
    expect(f.remoteSession.projectUIPatch.mock.lastCall).toEqual([
      2,
      undefined,
      { surface: 'web' },
      { signal: expect.any(AbortSignal), binding: f.patchBinding },
    ])
    f.owned.set('unbound', 'owner')
    const unbound = f.remote('unbound', f.workerBinding)
    await expect(f.ep.handle(f.patchRequest('unbound', 'same'))).resolves.toMatchObject(unavailableRead)
    expect(unbound.projectUI).not.toHaveBeenCalled()
    for (const methods of [[patchMethod], [...workspaceMethods, openingMethod]]) {
      f.worker.methods = methods
      const old = f.connect()
      expect(await f.initialize(old)).not.toHaveProperty(capability, expect.arrayContaining([patchMethod]))
      await expect(old.handle(f.patchRequest('one', 'same'))).resolves.toMatchObject(unavailableRead)
      await expect(old.handle(f.patchRequest('one'))).resolves.toHaveProperty('result.kind', 'replace')
      expect(f.remoteSession.projectUI.mock.lastCall).toEqual([undefined, { surface: 'web' }])
      await expect(old.handle(f.patchRequest('one'))).resolves.toHaveProperty('result.kind', 'patch')
      expect(f.remoteSession.projectUIPatch.mock.lastCall).toEqual([2, undefined, { surface: 'web' }])
    }
  } finally {
    await f.close()
  }
})

it('holds a patch ID through handoff, discards an unverified or cancelled reply, and advances once on send', async () => {
  const f = await patchRpcFixture()
  const { ep, remoteSession: remote } = f
  try {
    await expect(ep.handle(f.opening('one'))).resolves.toHaveProperty('result.timeline.upto', 2)
    const unchanged = await remote.projectUIPatch(2)
    remote.lastSeq = 3
    const advance = { ...unchanged, patch: { ...unchanged.patch, upto: 3 } }
    const request = f.patchRequest('one', 'shared')
    const browse = f.read(ep, 'one', 'src', 'shared')
    await expect(ep.handle(request)).resolves.toHaveProperty('error.message', 'INVALID_PARAMS')
    f.pending('one', 'src').complete()
    await expect(browse).resolves.toHaveProperty('result.path', 'src')

    remote.projectUIPatch.mockResolvedValue(advance)
    const abandoned = await ep.handleForSend(request)
    assert(abandoned)
    expect(abandoned).toHaveProperty('result.patch.upto', 3)
    ep.finishSend(abandoned, true)
    const dropped = await ep.handleForSend(request)
    assert(dropped)
    expect(ep.beforeSend(dropped)).toBe(dropped)
    ep.finishSend(dropped, false)
    const cancelled = await ep.handleForSend(request)
    assert(cancelled)
    expect(cancelled).toHaveProperty('result.patch.upto', 3)
    ep.finishSend(abandoned, false)
    await expect(f.read(ep, 'one', 'src', 'shared')).resolves.toHaveProperty(
      'error.message',
      'INVALID_PARAMS',
    )
    await expect(ep.handle(f.opening('one', 'shared'))).resolves.toHaveProperty(
      'error.message',
      'INVALID_PARAMS',
    )
    const other = f.connect()
    await f.initialize(other)
    await expect(f.cancel(other, 'one', 'shared')).resolves.toHaveProperty('result', {})
    expect(ep.beforeSend(cancelled)).toBe(cancelled)
    await expect(f.cancel(ep, 'one', 'shared')).resolves.toHaveProperty('result', {})
    expect(ep.beforeSend(cancelled)).toMatchObject(cancelledRead)
    ep.finishSend(cancelled, true)
    await expect(f.patch(ep, 'one', 'web', 3)).resolves.toMatchObject(resync)

    const ready = await ep.handleForSend(request)
    assert(ready)
    expect(ep.beforeSend(ready)).toBe(ready)
    ep.finishSend(ready, true)
    ep.finishSend(ready, false)
    await expect(f.patch(ep, 'one')).resolves.toMatchObject(resync)
    remote.projectUIPatch.mockResolvedValue({ ...advance, patch: { ...advance.patch, from: 3 } })
    await expect(ep.handle(f.patchRequest('one', 'shared', 'web', 3))).resolves.toHaveProperty(
      'result.patch.upto',
      3,
    )
    expect(remote.projectUI).not.toHaveBeenCalled()
  } finally {
    await f.close()
  }
})

it('revalidates a prepared patch against Owner, session instance, channel and worker before handoff', async () => {
  const f = await patchRpcFixture()
  const { ep, remoteSession: remote } = f
  try {
    await expect(ep.handle(f.opening('one'))).resolves.toHaveProperty('result.timeline.upto', 2)
    const entry: Pick<SessionEntry, 'session' | 'generation' | 'ac' | 'fenced'> | undefined =
      f.sessions.get('one')
    assert(entry)
    const { session, generation, ac } = entry
    const otherProxy = { ...remote, uiPatchCancellationBinding: Symbol() } as unknown as HostSession
    for (const [expected, retire, restore] of [
      [deniedRead, () => f.owned.delete('one'), () => f.owned.set('one', 'owner')],
      [
        deniedRead,
        () => {
          entry.fenced = true
        },
        () => delete entry.fenced,
      ],
      [
        deniedRead,
        () => {
          f.owned.delete('one')
          entry.generation += 1
        },
        () => {
          f.owned.set('one', 'owner')
          entry.generation = generation
        },
      ],
      [
        deniedRead,
        () => {
          entry.fenced = true
          entry.generation += 1
        },
        () => {
          delete entry.fenced
          entry.generation = generation
        },
      ],
      [resync, () => f.sessions.set('one', { ...entry }), () => f.sessions.set('one', entry)],
      [
        resync,
        () => {
          entry.session = otherProxy
        },
        () => {
          entry.session = session
        },
      ],
      [
        resync,
        () => f.sessions.set('one', { ...entry, session: otherProxy }),
        () => f.sessions.set('one', entry),
      ],
      [
        resync,
        () => {
          entry.generation += 1
        },
        () => {
          entry.generation = generation
        },
      ],
      [
        resync,
        () => {
          entry.ac = new AbortController()
        },
        () => {
          entry.ac = ac
        },
      ],
      [
        deniedRead,
        () => {
          remote.uiPatchCancellationBinding = Symbol()
        },
        () => {
          remote.uiPatchCancellationBinding = f.patchBinding
        },
      ],
      [
        deniedRead,
        () => {
          f.worker.binding = Symbol()
        },
        () => {
          f.worker.binding = f.workerBinding
        },
      ],
      [
        deniedRead,
        () => {
          f.worker.methods = workspaceMethods
        },
        () => {
          f.worker.methods = f.methods
        },
      ],
    ] as const) {
      const response = await ep.handleForSend(f.patchRequest('one', 'reuse'))
      assert(response)
      expect(response).toHaveProperty('result.patch.upto', 2)
      retire()
      const checked = ep.beforeSend(response)
      expect(checked).toMatchObject(expected)
      expect(checked).not.toHaveProperty('result')
      restore()
      ep.finishSend(response, true)
    }
    await expect(ep.handle(f.patchRequest('one', 'reuse'))).resolves.toHaveProperty('result.kind', 'patch')
    const pending = await ep.handleForSend(f.patchRequest('one', 'reuse'))
    assert(pending)
    expect(pending).toHaveProperty('result.kind', 'patch')
    const access = remote.projectUIPatch.mock.lastCall?.[3]
    await ep.close()
    expect(access?.signal.aborted).toBe(true)
    const disconnected = ep.beforeSend(pending)
    expect(disconnected).toMatchObject(deniedRead)
    expect(disconnected).not.toHaveProperty('result')
    expect(remote.projectUI).not.toHaveBeenCalled()
  } finally {
    await f.close()
  }
})

it('resyncs an authorized prepared patch after a newer window, LRU eviction, or a new window intent', async () => {
  const f = await patchRpcFixture()
  const { ep, remoteSession: remote } = f
  try {
    const fallback = await ep.handleForSend(f.patchRequest('one', 'fallback'))
    assert(fallback)
    expect(fallback).toHaveProperty('result.kind', 'replace')
    const opening = await ep.handleForSend(f.opening('one'))
    assert(opening)
    expect(ep.beforeSend(fallback)).toMatchObject(resync)
    ep.finishSend(fallback, false)
    expect(ep.beforeSend(opening)).toBe(opening)
    ep.finishSend(opening, true)

    const prepared = await ep.handleForSend(f.patchRequest('one', 'again'))
    assert(prepared)
    expect(prepared).toHaveProperty('result.kind', 'patch')
    await expect(ep.handle(f.opening('one'))).resolves.toHaveProperty('result.timeline.upto', 2)
    expect(ep.beforeSend(prepared)).toMatchObject(resync)
    ep.finishSend(prepared, true)

    const evicted = await ep.handleForSend(f.patchRequest('one', 'again'))
    const delayed = await ep.handleForSend(f.patchRequest('one', 'delayed'))
    assert(evicted && delayed)
    expect(evicted).toHaveProperty('result.kind', 'patch')
    expect(ep.beforeSend(delayed)).toBe(delayed)
    for (let index = 0; index < 32; index += 1) {
      const id = `evict-${index}`
      f.owned.set(id, 'owner')
      f.remote(id, f.workerBinding)
      await ep.handle(f.opening(id))
    }
    expect(ep.beforeSend(evicted)).toMatchObject(resync)
    ep.finishSend(evicted, true)
    ep.finishSend(delayed, true)
    await expect(f.patch(ep, 'one')).resolves.toMatchObject(resync)
    await expect(ep.handle(f.opening('one'))).resolves.toHaveProperty('result.timeline.upto', 2)
    await expect(ep.handle(f.patchRequest('one', 'again'))).resolves.toHaveProperty('result.kind', 'patch')
    expect(remote.projectUI).toHaveBeenCalledTimes(1)
  } finally {
    await f.close()
  }
})

it('admits only live patch fallbacks and will not issue a second command for revoked, cancelled or stale reads', async () => {
  const f = await patchRpcFixture()
  const { ep, remoteSession: remote } = f
  try {
    const noBaseline = f.patchRequest('one', 'fallback', 'web', 0, 2)
    await expect(ep.handle(noBaseline)).resolves.toHaveProperty('result.kind', 'replace')
    expect(remote.projectUI.mock.lastCall).toEqual([
      2,
      { surface: 'web' },
      { signal: expect.any(AbortSignal), binding: f.patchBinding },
    ])
    await expect(ep.handle(f.patchRequest('one', 'fallback', 'tui', 0, 1))).resolves.toHaveProperty(
      'error.data.code',
      'RESULT_INVALID',
    )
    await expect(ep.handle(f.patchRequest('one', 'fallback', 'tui', 0, 2))).resolves.toHaveProperty(
      'result.kind',
      'replace',
    )
    const valid = await remote.projectUIPatch(2)
    const corrupt = { ...valid, patch: { ...valid.patch, from: 0 } }
    const taggedPatch = f.patchRequest('one', 'fallback', 'web', 2, 2)
    remote.projectUIPatch.mockResolvedValueOnce(corrupt)
    await expect(ep.handle(taggedPatch)).resolves.toHaveProperty('result.kind', 'replace')
    expect(remote.projectUI.mock.lastCall).toEqual([
      2,
      { surface: 'web' },
      remote.projectUIPatch.mock.lastCall?.[3],
    ])

    remote.projectUI.mockClear()
    remote.projectUIPatch.mockImplementationOnce(async () => {
      f.owned.delete('one')
      return corrupt
    })
    await expect(ep.handle(taggedPatch)).resolves.toMatchObject(deniedRead)
    f.owned.set('one', 'owner')
    remote.projectUIPatch.mockImplementationOnce(async () => {
      f.owned.delete('one')
      await expect(f.cancel(ep, 'one', 'fallback')).resolves.toMatchObject(deniedRead)
      f.owned.set('one', 'owner')
      return corrupt
    })
    await expect(ep.handle(taggedPatch)).resolves.toMatchObject(deniedRead)
    remote.projectUIPatch.mockImplementationOnce(async (_after, _upto, _opts, access) => {
      await expect(f.cancel(ep, 'one', 'fallback')).resolves.toHaveProperty('result', {})
      expect(access?.signal.aborted).toBe(true)
      return corrupt
    })
    await expect(ep.handle(taggedPatch)).resolves.toMatchObject(cancelledRead)
    const retired = remote.uiPatchCancellationBinding
    remote.projectUIPatch.mockImplementationOnce(async () => {
      remote.uiPatchCancellationBinding = undefined
      return corrupt
    })
    await expect(ep.handle(taggedPatch)).resolves.toMatchObject(unavailableRead)
    remote.uiPatchCancellationBinding = retired
    remote.projectUIPatch.mockRejectedValueOnce(
      rpcError('INTERNAL_ERROR', { code: 'UI_PROJECTION_RESYNC_REQUIRED' }),
    )
    const workerError = await ep.handle(taggedPatch)
    expect(workerError).toHaveProperty('error.message', 'INTERNAL_ERROR')
    expect(workerError).not.toMatchObject(resync)
    remote.projectUIPatch.mockImplementationOnce(async () => {
      await expect(ep.handle(f.opening('one'))).resolves.toHaveProperty('result.timeline.upto', 2)
      return corrupt
    })
    await expect(ep.handle(taggedPatch)).resolves.toMatchObject(resync)
    expect(remote.projectUI).not.toHaveBeenCalled()
    await expect(ep.handle(taggedPatch)).resolves.toHaveProperty('result.kind', 'patch')
  } finally {
    await f.close()
  }
})

it('negotiates browse cancellation on the admitted worker at initialize and preserves ordinary browse', async () => {
  const f = workspaceReadRpc()
  const old = f.connect()
  try {
    f.owned.set('one', 'owner')
    f.worker.methods = workspaceMethods
    expect(await f.initialize(old)).not.toHaveProperty(capability)
    delete f.worker.methods
    const binding = Symbol()
    f.worker.binding = binding
    const remote = f.remote('one', binding)
    const current = f.connect('owner', true)
    expect.soft(await f.initialize(current)).toHaveProperty(capability, ['session.workspace.browse'])
    expect.soft(sessionMethods(await f.list(current))).toContain(cancelReadMethod)
    expect.soft(sessionMethods(await f.list(old))).not.toContain(cancelReadMethod)
    await expect.soft(f.read(old, 'one', 'old', 'id')).resolves.toMatchObject(unavailableRead)
    for (const operation of ['list', 'read'] as const)
      await expect
        .soft(f.read(current, 'one', operation, 'legacy-id', operation))
        .resolves.toMatchObject(unavailableRead)
    await expect(f.cancel(old, 'one', 'id')).resolves.toMatchObject(unavailableRead)
    await expect(f.initialize(old)).resolves.toMatchObject({
      error: { message: 'INVALID_REQUEST', data: { code: 'ALREADY_INITIALIZED' } },
    })
    for (const readRequestId of ['', 'r'.repeat(129), 0, null, []])
      await expect
        .soft(f.browse(current, 'one', 'invalid', { [META_KEY]: { readRequestId } }))
        .resolves.toMatchObject({ error: { message: 'INVALID_PARAMS' } })
    await expect(f.browse(old, 'one', 'legacy')).resolves.toHaveProperty('result', listing('legacy'))
    await expect(f.browse(current, 'one', 'ordinary')).resolves.toHaveProperty('result', listing('ordinary'))
    expect.soft(remote.workspaceFiles.mock.calls).toEqual([
      ['list', 'legacy', true],
      ['list', 'ordinary', true],
    ])

    f.worker.binding = Symbol()
    const nextRemote = f.remote('one', f.worker.binding)
    await expect.soft(f.read(current, 'one', 'stale', 'id')).resolves.toMatchObject(unavailableRead)
    await expect(f.cancel(current, 'one', 'id')).resolves.toMatchObject(unavailableRead)
    expect.soft(sessionMethods(await f.list(current))).not.toContain(cancelReadMethod)
    expect.soft(nextRemote.workspaceFiles).not.toHaveBeenCalled()
    const next = f.connect('owner', true)
    expect.soft(await f.initialize(next)).toHaveProperty(capability, ['session.workspace.browse'])
    const pending = f.read(next, 'one', 'worker-switch', 'id')
    const pendingWork = f.pending('one', 'worker-switch')
    const nextBinding = f.worker.binding
    f.worker.binding = Symbol()
    pendingWork.complete()
    await expect(pending).resolves.toMatchObject(unavailableRead)
    f.worker.binding = nextBinding
    f.remote('one', binding)
    await expect.soft(f.read(next, 'one', 'old-session-worker', 'id')).resolves.toMatchObject(unavailableRead)
  } finally {
    await f.close()
  }
})

it.each(['list', 'read'] as const)(
  'pins the %s offer to the connection and checks the session method',
  async (operation) => {
    const f = workspaceReadRpc()
    const partial = f.connect()
    const full = f.connect()
    const other = operation === 'list' ? 'read' : 'list'
    try {
      const binding = Symbol()
      const supported = ['session.workspace.browse', `session.workspace.${operation}`]
      f.worker.binding = binding
      f.worker.methods = [...supported, 'session.workspace.unknown']
      f.owned.set('one', 'owner')
      expect(await f.initialize(partial)).toHaveProperty(capability, supported)

      f.worker.methods = workspaceFileMethods
      const remote = f.remote('one', binding, workspaceFileMethods)
      expect(await f.initialize(full)).toHaveProperty(capability, workspaceFileMethods)
      await expect(f.read(partial, 'one', 'not-negotiated', 'id', other)).resolves.toMatchObject(
        unavailableRead,
      )
      const original = operation === 'read' ? file('ordinary') : listing('ordinary')
      await expect(f.read(partial, 'one', 'ordinary', undefined, operation)).resolves.toHaveProperty(
        'result',
        original,
      )
      expect(remote.workspaceFiles.mock.calls).toEqual([[operation, 'ordinary', false]])

      const chosen = f.read(partial, 'one', 'negotiated', 'id', operation)
      f.pending('one', 'negotiated').complete()
      await expect(chosen).resolves.toHaveProperty(
        'result',
        operation === 'read' ? file('negotiated') : listing('negotiated'),
      )
      const limited = f.remote('one', binding, ['session.workspace.browse'])
      await expect(f.read(full, 'one', 'session-unsupported', 'id', operation)).resolves.toMatchObject(
        unavailableRead,
      )
      expect(limited.workspaceFiles).not.toHaveBeenCalled()
    } finally {
      await f.close()
    }
  },
)

it('negotiates workspace summaries only on a bound changes worker and keeps ordinary changes available', async () => {
  const f = workspaceReadRpc()
  const old = f.connect()
  const unbound = f.connect()
  const limited = f.connect()
  const current = f.connect()
  const params = { sessionId: 'one', mode: 'marks' }
  const request = (ep: LocalEndpoint, input: object = params) => ep.handle(f.summaryRequest(input))
  f.owned.set('one', 'owner')
  try {
    await expect(request(old)).resolves.toMatchObject({
      error: { message: 'INVALID_REQUEST', data: { code: 'NOT_INITIALIZED' } },
    })
    expect(await f.initialize(old)).not.toHaveProperty(summaryCapability)
    f.worker.binding = Symbol()
    f.worker.methods = workspaceMethods
    const initialized = await f.initialize(unbound, {
      _meta: { [META_KEY]: { workspaceChangeSummary: true } },
    })
    expect(initialized).toHaveProperty(capability, workspaceMethods)
    expect(initialized).toHaveProperty(conditionalCapability, true)
    expect(initialized).not.toHaveProperty(summaryCapability)
    f.worker.changes = true
    f.worker.methods = workspaceFileMethods
    expect(await f.initialize(limited)).not.toHaveProperty(summaryCapability)
    f.worker.methods = workspaceMethods
    const remote = f.remote('one', f.worker.binding)
    for (const ep of [old, unbound, limited]) {
      expect(sessionMethods(await f.list(ep))).not.toContain(summaryMethod)
      await expect(request(ep)).resolves.toMatchObject(unavailableSummary)
    }
    expect(await f.initialize(current)).toHaveProperty(summaryCapability, true)
    expect(sessionMethods(await f.list(current))).toContain(summaryMethod)
    for (const extra of [{ path: 'report.md' }, { scope: 'turn' }, { expectedRevision: requestedRevision }])
      await expect(request(current, { ...params, ...extra })).resolves.toMatchObject({
        error: { message: 'INVALID_PARAMS' },
      })
    expect(remote.workspaceChanges).not.toHaveBeenCalled()
    await expect(f.changes(old, 'one', {})).resolves.toHaveProperty('result', changes())
  } finally {
    await f.close()
  }
})

it('projects validated session changes into ordered marks or a count, preserving coverage and zeroes', async () => {
  const f = workspaceReadRpc()
  const ep = f.connect()
  const old = f.connect()
  f.owned.set('one', 'owner')
  try {
    await f.initialize(old)
    f.worker.binding = Symbol()
    f.worker.methods = workspaceMethods
    f.worker.changes = true
    const remote = f.remote('one', f.worker.binding)
    await f.initialize(ep)
    const files = Array.from({ length: 50 }, (_, index) => ({
      ...changedFile(`dir/${49 - index}.txt`),
      ...(index === 0 ? { added: 0, removed: 2, diffStatus: 'available' } : {}),
    }))
    f.changesResults.set('one', { ...changes(), files, truncated: true, unrecorded: true, turn: 1 })
    const flags = { truncated: true, unrecorded: true }
    const count = f.summary(ep, 'count')
    f.pending('one', '').complete()
    await expect(count).resolves.toHaveProperty('result', { mode: 'count', count: 50, ...flags })
    const marks = f.summary(ep, 'marks', 'marks')
    f.pending('one', '').complete()
    await expect(marks).resolves.toHaveProperty('result', {
      mode: 'marks',
      count: 50,
      ...flags,
      files: files.map(({ path, kind }, index) => ({
        path,
        kind,
        ...(index === 0 ? { added: 0, removed: 2 } : {}),
      })),
    })
    const legacy = await f.changes(old, 'one', {})
    expect(legacy).toHaveProperty('result', f.changesResults.get('one'))
    expect(remote.workspaceChanges.mock.calls.map(([input]) => input)).toEqual([
      { scope: 'session' },
      { scope: 'session' },
      {},
    ])

    f.changesResults.set('one', { ...changes(), fromSeq: 1, toSeq: 0, unrecorded: true })
    for (const mode of ['count', 'marks'] as const) {
      const empty = f.summary(ep, mode)
      f.pending('one', '').complete()
      await expect(empty).resolves.toHaveProperty('result', {
        mode,
        count: 0,
        truncated: false,
        unrecorded: true,
        ...(mode === 'marks' ? { files: [] } : {}),
      })
    }
  } finally {
    await f.close()
  }
})

it('validates a compact Worker result without retrying or changing ordinary changes', async () => {
  const f = workspaceReadRpc()
  const ep = f.connect()
  const { worker } = f
  f.owned.set('one', 'owner')
  worker.binding = Symbol()
  worker.methods = workspaceMethods
  worker.changes = true
  const unbound = f.remote('one', worker.binding)
  worker.summary = Symbol()
  try {
    expect(await f.initialize(ep)).toHaveProperty(summaryCapability, true)
    await expect(f.summary(ep, 'marks')).resolves.toMatchObject(unavailableSummary)
    expect(unbound.workspaceChanges).not.toHaveBeenCalled()
    const remote = f.remote('one', worker.binding)
    const valid = {
      mode: 'marks',
      count: 1,
      truncated: true,
      unrecorded: false,
      files: [{ path: 'dir/界.md', kind: 'modified', added: 0, removed: 2 }],
    }
    for (const reply of [
      valid,
      { ...valid, count: 2 },
      { ...valid, count: 51 },
      { ...valid, mode: 'count' },
      { ...valid, files: [{ ...valid.files[0], path: '../private.md' }] },
      { ...valid, count: 2, files: [...valid.files, ...valid.files] },
      { ...valid, files: [{ ...valid.files[0], effects: [] }] },
      changes(),
    ]) {
      f.summaryResults.set('marks', reply)
      const pending = f.summary(ep, 'marks')
      f.pending('one', 'summary').complete()
      if (reply === valid) await expect(pending).resolves.toHaveProperty('result', valid)
      else await expect(pending).resolves.toMatchObject({ error: { data: { code: 'RESULT_INVALID' } } })
    }

    const countResult = { mode: 'count', count: 50, truncated: true, unrecorded: true }
    f.summaryResults.set('count', countResult)
    const prepared = ep.handleForSend(f.summaryRequest({ sessionId: 'one', mode: 'count' }))
    f.pending('one', 'summary').complete()
    const reply = await prepared
    assert(reply)
    expect(reply).toHaveProperty('result', countResult)
    f.owned.set('one', 'other')
    expect(ep.beforeSend(reply)).toMatchObject(deniedRead)
    f.owned.set('one', 'owner')

    const active = f.summary(ep, 'marks', 'compact-active')
    const work = f.pending('one', 'summary')
    await expect(f.summary(ep, 'count', 'compact-active')).resolves.toMatchObject({
      error: { message: 'INVALID_PARAMS' },
    })
    await expect(f.cancel(ep, 'one', 'compact-active')).resolves.toHaveProperty('result', {})
    expect(work.signal.aborted).toBe(true)
    await expect(active).resolves.toMatchObject(cancelledRead)
    expect(remote.workspaceChanges).not.toHaveBeenCalled()
    await expect(f.changes(ep, 'one', {})).resolves.toHaveProperty('result', changes())

    const activeSummaryBinding = worker.summary
    worker.summary = undefined
    await expect(f.summary(ep, 'marks')).resolves.toMatchObject(unavailableSummary)
    worker.summary = activeSummaryBinding
    await expect(f.summary(ep, 'marks')).resolves.toMatchObject(unavailableSummary)
    expect(remote.workspaceChanges).toHaveBeenCalledOnce()
  } finally {
    await f.close()
  }
})

it('projects Worker results at the UTF-8 budget before the revision is filled in', async () => {
  const f = workspaceReadRpc()
  const ep = f.connect()
  const legacy = f.connect()
  f.owned.set('one', 'owner')
  try {
    await f.initialize(legacy)
    f.worker.binding = Symbol()
    f.worker.methods = workspaceMethods
    f.worker.changes = true
    f.remote('one', f.worker.binding)
    await f.initialize(ep)
    const budget = 750 * 1024 - 128
    const firstFile = changedFile('dir/0-界"😀')
    const files = [firstFile, ...Array.from({ length: 39 }, (_, i) => changedFile(`dir/${i + 1}-界"😀`))]
    const result = { ...changes(), files, fromSeq: 1, truncated: true }
    const bytesBeforeRevision = () => Buffer.byteLength(JSON.stringify({ ...result, revision: '' }))
    // This control character uses six JSON bytes. The non-ASCII prefix uses more UTF-8 bytes
    // than UTF-16 code units, and the quote contributes a JSON escape.
    const perFile = Math.floor((budget - bytesBeforeRevision()) / (6 * files.length))
    for (const file of files) file.path += '\u0001'.repeat(perFile)
    firstFile.path += 'x'.repeat(budget - bytesBeforeRevision())
    expect(bytesBeforeRevision()).toBe(budget)
    expect(Buffer.byteLength(JSON.stringify(result))).toBe(budget + 64)

    f.changesResults.set('one', result)
    const count = f.summary(ep, 'count')
    f.pending('one', '').complete()
    await expect(count).resolves.toHaveProperty('result', {
      mode: 'count',
      count: files.length,
      truncated: true,
      unrecorded: false,
    })
    await expect(f.changes(legacy, 'one', {})).resolves.toHaveProperty('result', result)

    firstFile.path += 'x'
    expect(bytesBeforeRevision()).toBe(budget + 1)
    const oversized = f.summary(ep, 'count')
    f.pending('one', '').complete()
    await expect(oversized).resolves.toMatchObject({ error: { data: { code: 'RESULT_INVALID' } } })
    await expect(f.changes(legacy, 'one', {})).resolves.toHaveProperty('result', result)
  } finally {
    await f.close()
  }
})

it('refuses invalid details and worker errors without resending a summary as an ordinary read', async () => {
  const f = workspaceReadRpc()
  const ep = f.connect()
  f.owned.set('one', 'owner')
  f.worker.binding = Symbol()
  f.worker.methods = workspaceMethods
  f.worker.changes = true
  try {
    const remote = f.remote('one', f.worker.binding)
    await f.initialize(ep)
    const detail = changedFile('report.md')
    for (const bad of [
      { revision: 'bad' },
      { files: [{ ...detail, afterRevision: 'bad' }] },
      { files: Array.from({ length: 51 }, (_, i) => changedFile(`file-${i}`)) },
      { scope: 'turn' },
      { path: 'report.md' },
      { files: [detail], selected: { ...detail, beforeRevision: requestedRevision } },
      { files: [{ ...detail, basis: 'turn' }] },
      { files: [detail], fromSeq: 4 },
      { files: [{ ...detail, path: '../report.md' }] },
      { files: [{ ...detail, effects: [{ ...detail.effects[0], resultSeq: 1 }] }] },
      {
        files: Array.from({ length: 50 }, (_, i) => ({
          ...changedFile(`file-${i}`),
          effects: Array.from({ length: 100 }, () => ({
            ...detail.effects[0],
            decisionId: 'ø'.repeat(128),
            toolUseId: 'w'.repeat(128),
          })),
        })),
      },
    ]) {
      f.changesResults.set('one', { ...changes(), ...bad })
      const request = f.summary(ep, 'count')
      f.pending('one', '').complete()
      await expect(request).resolves.toMatchObject({ error: { data: { code: 'RESULT_INVALID' } } })
    }
    const denied = f.summary(ep, 'count')
    f.pending('one', '').reject(rpcError('CAPABILITY_DENIED'))
    await expect(denied).resolves.toMatchObject(deniedRead)

    const deadline = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
    const expired = f.summary(ep, 'count')
    timeout.mockRestore()
    const work = f.pending('one', '')
    deadline.abort(new DOMException('Workspace change summary timed out', 'TimeoutError'))
    expect(work.signal.aborted).toBe(true)
    await expect(expired).resolves.toMatchObject({ error: { message: 'INTERNAL_ERROR' } })
    expect(remote.workspaceChanges).toHaveBeenCalledTimes(13)
  } finally {
    await f.close()
  }
})

it('expires summaries on session lifetime, generation and worker replacement', async () => {
  const f = workspaceReadRpc()
  const ep = f.connect()
  f.owned.set('one', 'owner')
  f.worker.binding = Symbol()
  f.worker.methods = workspaceMethods
  f.worker.changes = true
  try {
    const remote = f.remote('one', f.worker.binding)
    await f.initialize(ep)
    const prepared = ep.handleForSend(f.summaryRequest({ sessionId: 'one', mode: 'count' }))
    f.pending('one', '').complete()
    const reply = await prepared
    assert(reply)
    expect(reply).toHaveProperty('result')
    const entry = f.sessions.get('one')
    assert(entry)
    entry.generation++
    expect(ep.beforeSend(reply)).toMatchObject(deniedRead)

    const pending = f.summary(ep, 'count')
    const work = f.pending('one', '')
    entry.ac.abort()
    expect(work.signal.aborted).toBe(true)
    await expect(pending).resolves.toHaveProperty('error')

    f.remote('one', f.worker.binding)
    const stale = f.summary(ep, 'marks', 'stale')
    const staleWork = f.pending('one', '')
    const binding = f.worker.binding
    f.worker.binding = Symbol()
    expect(sessionMethods(await f.list(ep))).not.toContain(summaryMethod)
    f.worker.binding = binding
    staleWork.complete()
    await expect(stale).resolves.toMatchObject(unavailableSummary)
    await expect(f.summary(ep, 'marks')).resolves.toMatchObject(unavailableSummary)
    expect(remote.workspaceChanges).toHaveBeenCalledTimes(2)
    const reconnect = f.connect()
    expect(await f.initialize(reconnect)).toHaveProperty(summaryCapability, true)
    const replaced = f.summary(reconnect, 'marks')
    const replacedWork = f.pending('one', '')
    f.replaceWorker()
    replacedWork.complete()
    await expect(replaced).resolves.toMatchObject(unavailableSummary)
  } finally {
    await f.close()
  }
})

it('advertises conditional reads only on connections initialized with the current ordinary read worker', async () => {
  const f = workspaceReadRpc()
  const early = f.connect()
  const old = f.connect()
  const symbolOnly = f.connect('owner', true)
  const current = f.connect()
  const binding = Symbol()
  f.owned.set('one', 'owner')
  const params = { sessionId: 'one', path: 'report.md', revision: requestedRevision }
  const forged = { _meta: { [META_KEY]: { workspaceReadIfChanged: true } } }
  const request = (ep: LocalEndpoint, method = conditionalMethod, input = params) =>
    ep.handle({ jsonrpc: '2.0', id: 100, method, params: input, ...forged })
  try {
    await expect(request(early)).resolves.toMatchObject({
      error: { message: 'INVALID_REQUEST', data: { code: 'NOT_INITIALIZED' } },
    })
    expect(await f.initialize(early, forged)).not.toHaveProperty(conditionalCapability)
    f.worker.binding = binding
    f.worker.methods = ['session.workspace.browse', 'session.workspace.readIfChanged']
    expect(await f.initialize(old, forged)).not.toHaveProperty(conditionalCapability)
    f.worker.methods = workspaceFileMethods
    expect(await f.initialize(symbolOnly)).not.toHaveProperty(conditionalCapability)
    const remote = f.remote('one', binding)

    negotiateWorkspaceReadCancellation(early.conn, {
      sessionReadCancellationWorker: () => ({
        sessionReadCancellationBinding: binding,
        sessionReadCancellationMethods: workspaceFileMethods,
      }),
    })
    for (const ep of [early, old, symbolOnly]) {
      expect(sessionMethods(await f.list(ep))).not.toContain(conditionalMethod)
      await expect(request(ep)).resolves.toMatchObject(unavailableConditional)
    }
    const initialized = await f.initialize(current)
    expect(initialized).toHaveProperty(conditionalCapability, true)
    expect(initialized).toHaveProperty(capability, workspaceFileMethods)
    expect(sessionMethods(await f.list(current))).toContain(conditionalMethod)
    await expect(
      request(current, conditionalMethod, { ...params, revision: 'synthetic' }),
    ).resolves.toMatchObject({
      error: { message: 'INVALID_PARAMS' },
    })
    await expect(request(current, '_agnes/v1/session.workspace.readUnknown')).resolves.toMatchObject({
      error: { message: 'METHOD_NOT_FOUND', data: { method: '_agnes/v1/session.workspace.readUnknown' } },
    })
    const limited = f.remote('one', binding, ['session.workspace.browse'])
    await expect(request(current)).resolves.toMatchObject(unavailableConditional)
    expect(limited.workspaceFiles).not.toHaveBeenCalled()
    f.worker.methods = ['session.workspace.browse']
    expect(sessionMethods(await f.list(current))).not.toContain(conditionalMethod)
    f.worker.methods = workspaceFileMethods
    await expect(request(current)).resolves.toMatchObject(unavailableConditional)

    const retiring = f.connect()
    expect(await f.initialize(retiring)).toHaveProperty(conditionalCapability, true)
    expect(remote.workspaceFiles).not.toHaveBeenCalled()
    f.remote('one', binding)
    const pending = request(retiring)
    const pendingWork = f.pending('one', params.path)
    f.worker.binding = Symbol()
    pendingWork.complete()
    await expect(pending).resolves.toMatchObject(unavailableConditional)
    const replacement = f.remote('one', f.worker.binding)
    expect(sessionMethods(await f.list(retiring))).not.toContain(conditionalMethod)
    await expect(request(retiring)).resolves.toMatchObject(unavailableConditional)
    expect(replacement.workspaceFiles).not.toHaveBeenCalled()
    await expect(f.read(early, 'one', params.path, undefined, 'read')).resolves.toHaveProperty(
      'result',
      file(params.path),
    )
  } finally {
    await f.close()
  }
})

it('projects only matching complete text after validating a real ordinary read', async () => {
  const f = workspaceReadRpc()
  const ep = f.connect()
  const binding = Symbol()
  f.worker.binding = binding
  f.worker.methods = workspaceFileMethods
  f.owned.set('one', 'owner')
  const remote = f.remote('one', binding)
  const path = 'report.md'
  const full = { ...file(path), revision: requestedRevision }
  const { text: _text, ...missingText } = full
  try {
    expect(await f.initialize(ep)).toHaveProperty(conditionalCapability, true)
    for (const result of [full, { ...full, text: '', size: 0 }]) {
      f.fileResults.set(path, result)
      const read = f.read(ep, 'one', path, undefined, 'readIfChanged')
      const work = f.pending('one', path)
      expect(remote.workspaceFiles).toHaveBeenLastCalledWith('read', path, false, {
        binding,
        signal: work.signal,
      })
      work.complete()
      await expect(read).resolves.toHaveProperty('result', {
        unchanged: true,
        path,
        revision: requestedRevision,
      })
      await expect(f.read(ep, 'one', path, undefined, 'read')).resolves.toHaveProperty('result', result)
    }
    for (const result of [
      { ...full, revision: 'b'.repeat(64) },
      { ...full, revision: 'weak:1:4' },
      { ...missingText, binary: true },
      { ...missingText, truncated: true },
    ]) {
      f.fileResults.set(path, result)
      const read = f.read(ep, 'one', path, undefined, 'readIfChanged')
      f.pending('one', path).complete()
      await expect(read).resolves.toHaveProperty('result', { unchanged: false, file: result })
      await expect(f.read(ep, 'one', path, undefined, 'read')).resolves.toHaveProperty('result', result)
    }
    const alias = './.\\report.md'
    f.fileResults.set(alias, full)
    const aliasedRead = f.read(ep, 'one', alias, undefined, 'readIfChanged')
    f.pending('one', alias).complete()
    await expect(aliasedRead).resolves.toHaveProperty('result', { unchanged: false, file: full })
    await expect(f.read(ep, 'one', alias, undefined, 'read')).resolves.toHaveProperty('result', full)

    f.fileResults.set(path, missingText)
    await expect(f.read(ep, 'one', path, undefined, 'read')).resolves.toMatchObject({
      error: { message: 'INTERNAL_ERROR', data: { code: 'RESULT_INVALID' } },
    })

    for (const invalid of [
      missingText,
      { ...full, path: 'other.md' },
      { ...full, path: './report.md' },
      { ...full, observedAt: 'invalid' },
      { ...full, size: -1 },
      { ...full, extra: true },
      Object.create({ text: full.text }, Object.getOwnPropertyDescriptors(missingText)),
    ]) {
      f.fileResults.set(path, invalid)
      const read = f.read(ep, 'one', path, undefined, 'readIfChanged')
      f.pending('one', path).complete()
      await expect.soft(read, JSON.stringify(invalid)).resolves.toMatchObject({
        error: { message: 'INTERNAL_ERROR', data: { code: 'RESULT_INVALID', method: conditionalMethod } },
      })
    }
    const disconnect = f.read(ep, 'one', path, undefined, 'readIfChanged')
    const work = f.pending('one', path)
    await ep.close()
    expect(work.signal.aborted).toBe(true)
    await expect(disconnect).resolves.toHaveProperty('error')
  } finally {
    await f.close()
  }
})

it('pins compact conditional reads to the negotiated worker and validates its exact result branch', async () => {
  const f = workspaceReadRpc()
  const ep = f.connect()
  f.worker.binding = Symbol()
  f.worker.methods = workspaceFileMethods
  f.worker.compact = Symbol()
  f.owned.set('one', 'owner')
  const remote = f.remote('one', f.worker.binding)
  const path = 'report.md'
  const hit = { unchanged: true, path, revision: requestedRevision }
  const miss = { unchanged: false, file: { ...file(path), revision: 'b'.repeat(64), size: 0, text: '' } }
  const { text: _text, ...bodyless } = miss.file
  const invalid = { error: { message: 'INTERNAL_ERROR', data: { code: 'RESULT_INVALID' } } }
  try {
    expect(await f.initialize(ep)).toHaveProperty(conditionalCapability, true)
    const results: [received: object, expected: object][] = [
      [hit, { result: hit }],
      [miss, { result: miss }],
      [
        { ...miss, file: { ...bodyless, binary: true } },
        { result: { ...miss, file: { ...bodyless, binary: true } } },
      ],
      [
        { ...miss, file: { ...bodyless, revision: 'weak:1:4', truncated: true } },
        { result: { ...miss, file: { ...bodyless, revision: 'weak:1:4', truncated: true } } },
      ],
      [file(path), invalid],
      [{ ...hit, path: 'other.md' }, invalid],
      [{ ...hit, revision: 'b'.repeat(64) }, invalid],
      [{ ...hit, extra: true }, invalid],
      [Object.create(hit), invalid],
      [{ ...miss, file: bodyless }, invalid],
      [{ ...miss, file: Object.create({ text: '' }, Object.getOwnPropertyDescriptors(bodyless)) }, invalid],
      [{ ...miss, file: { ...miss.file, path: 'other.md' } }, invalid],
      [{ ...miss, file: { ...miss.file, revision: requestedRevision } }, invalid],
    ]
    for (const [received, expected] of results) {
      f.compactResults.set(path, received)
      const read = f.read(ep, 'one', path, 'read', 'readIfChanged')
      const work = f.pending('one', path)
      work.complete()
      await expect(read, JSON.stringify(received)).resolves.toMatchObject(expected)
      expect(remote.workspaceReadIfChanged).toHaveBeenLastCalledWith(
        { path, revision: requestedRevision },
        { binding: expect.any(Symbol), signal: work.signal },
      )
    }
    const alias = './report.md'
    f.compactResults.set(alias, { ...hit, path: alias })
    const readAlias = f.read(ep, 'one', alias, 'read', 'readIfChanged')
    f.pending('one', alias).complete()
    await expect(readAlias).resolves.toMatchObject(invalid)
    const aliasMiss = { unchanged: false, file: { ...miss.file, revision: requestedRevision } }
    f.compactResults.set(alias, aliasMiss)
    const readAliasMiss = f.read(ep, 'one', alias, 'read', 'readIfChanged')
    f.pending('one', alias).complete()
    await expect(readAliasMiss).resolves.toHaveProperty('result', aliasMiss)
    expect(remote.workspaceFiles).not.toHaveBeenCalled()

    f.compactResults.set(path, hit)
    const prepare = async () => {
      const pending = ep.handleForSend(f.conditionalRequest('one', path, 'prepared'))
      f.pending('one', path).complete()
      const prepared = await pending
      assert(prepared && 'result' in prepared)
      return prepared
    }
    const ownerCheck = await prepare()
    f.owned.set('one', 'other')
    expect(ep.beforeSend(ownerCheck)).toMatchObject(deniedRead)
    f.owned.set('one', 'owner')
    const accessCheck = await prepare()
    remote.workspaceReadIfChangedAccess.mockReturnValueOnce(Symbol())
    expect(ep.beforeSend(accessCheck)).toMatchObject(deniedRead)
    const prepared = await prepare()
    f.replaceWorker()
    expect(ep.beforeSend(prepared)).toMatchObject(deniedRead)
    await expect(f.read(ep, 'one', path, 'read', 'readIfChanged')).resolves.toMatchObject(
      unavailableConditional,
    )
  } finally {
    await f.close()
  }
})

it('keeps compact refusal and cancellation scoped to the selected connection and channel', async () => {
  const f = workspaceReadRpc()
  const ep = f.connect()
  const peer = f.connect()
  const inherited = f.connect()
  const stranger = f.connect('stranger')
  f.worker.binding = Symbol()
  f.worker.methods = workspaceFileMethods
  f.worker.compact = Symbol()
  f.owned.set('one', 'owner')
  const remote = f.remote('one', f.worker.binding)
  const path = 'report.md'
  f.compactResults.set(path, { unchanged: true, path, revision: requestedRevision })
  try {
    for (const conn of [ep, peer, stranger])
      expect(await f.initialize(conn)).toHaveProperty(conditionalCapability, true)
    await expect(f.read(stranger, 'one', path, 'read', 'readIfChanged')).resolves.toMatchObject(deniedRead)
    const selected = f.read(ep, 'one', path, 'read', 'readIfChanged')
    const work = f.pending('one', path)
    await expect(f.cancel(peer, 'one', 'read')).resolves.toHaveProperty('result', {})
    expect(work.signal.aborted).toBe(false)
    await expect(f.cancel(ep, 'one', 'read')).resolves.toHaveProperty('result', {})
    await expect(selected).resolves.toMatchObject(cancelledRead)
    expect(work.signal.aborted).toBe(true)

    const replaced = f.read(ep, 'one', path, 'read', 'readIfChanged')
    const oldWork = f.pending('one', path)
    const replacement = f.remote('one', f.worker.binding)
    oldWork.complete()
    await expect(replaced).resolves.toMatchObject(deniedRead)
    Object.setPrototypeOf(replacement, {
      workspaceReadIfChangedAccess: replacement.workspaceReadIfChangedAccess,
    })
    Reflect.deleteProperty(replacement, 'workspaceReadIfChangedAccess')
    await expect(f.read(ep, 'one', path, 'read', 'readIfChanged')).resolves.toMatchObject(
      unavailableConditional,
    )
    expect(replacement.workspaceReadIfChanged).not.toHaveBeenCalled()
    expect(replacement.workspaceFiles).not.toHaveBeenCalled()
    expect(remote.workspaceFiles).not.toHaveBeenCalled()

    f.replaceWorker(true)
    const legacy = f.remote('one', f.worker.binding)
    expect(await f.initialize(inherited)).toHaveProperty(conditionalCapability, true)
    const read = f.read(inherited, 'one', path, 'read', 'readIfChanged')
    f.pending('one', path).complete()
    await expect(read).resolves.toHaveProperty('result', { unchanged: false, file: file(path) })
    expect(legacy.workspaceReadIfChanged).not.toHaveBeenCalled()
  } finally {
    await f.close()
  }
})

it('requires the connection, current worker and session to support changes cancellation', async () => {
  const f = workspaceReadRpc()
  const old = f.connect()
  const current = f.connect()
  const binding = Symbol()
  const input = { scope: 'turn', path: 'report.md', expectedRevision: 'revision' } as const
  const tagged = { [META_KEY]: { readRequestId: 'changes' } }
  try {
    f.worker.binding = binding
    f.worker.methods = workspaceFileMethods
    f.owned.set('one', 'owner')
    expect(await f.initialize(old)).toHaveProperty(capability, workspaceFileMethods)
    f.worker.methods = workspaceMethods
    expect.soft(await f.initialize(current)).toHaveProperty(capability, workspaceMethods)

    const limited = f.remote('one', binding, workspaceFileMethods)
    await expect.soft(f.changes(current, 'one', input, tagged)).resolves.toMatchObject(unavailableRead)
    expect.soft(limited.workspaceChanges).not.toHaveBeenCalled()
    const remote = f.remote('one', binding)
    await expect.soft(f.changes(old, 'one', input, tagged)).resolves.toMatchObject(unavailableRead)
    await expect
      .soft(f.changes(current, 'one', input, { [META_KEY]: { readRequestId: '' } }))
      .resolves.toMatchObject({ error: { message: 'INVALID_PARAMS' } })
    f.worker.methods = workspaceFileMethods
    await expect.soft(f.changes(current, 'one', input, tagged)).resolves.toMatchObject(unavailableRead)
    expect.soft(remote.workspaceChanges).not.toHaveBeenCalled()

    const ordinary = [f.changes(old, 'one', input), f.changes(old, 'one', input)]
    for (const request of ordinary) await expect(request).resolves.toHaveProperty('result', changes('turn'))
    expect.soft(remote.workspaceChanges.mock.calls).toEqual([[input], [input]])

    f.worker.methods = workspaceMethods
    const chosen = f.changes(current, 'one', input, tagged)
    const work = f.pending('one', input.path)
    expect(remote.workspaceChanges).toHaveBeenLastCalledWith(input, { binding, signal: work.signal })
    work.complete()
    await expect(chosen).resolves.toHaveProperty('result', changes('turn'))

    const stale = f.changes(current, 'one', input, tagged)
    const staleWork = f.pending('one', input.path)
    f.worker.methods = workspaceFileMethods
    await expect(f.cancel(current, 'one', 'changes')).resolves.toMatchObject(unavailableRead)
    expect(staleWork.signal.aborted).toBe(false)
    staleWork.complete()
    await expect(stale).resolves.toMatchObject(unavailableRead)
  } finally {
    await f.close()
  }
})

it('cancels only the matching workspace read while A to B to A, other sessions and connections overlap', async () => {
  const f = workspaceReadRpc()
  const first = f.connect()
  const second = f.connect()
  const stranger = f.connect('stranger')
  try {
    const binding = Symbol()
    f.worker.binding = binding
    f.worker.methods = workspaceMethods
    f.worker.changes = true
    for (const id of ['one', 'two', 'one\0r']) {
      f.owned.set(id, 'owner')
      f.remote(id, binding)
    }
    for (const ep of [first, second, stranger])
      expect(await f.initialize(ep)).toHaveProperty(capability, workspaceMethods)
    const a1 = f.read(first, 'one', 'a', 'r\0id', 'readIfChanged')
    const original = f.pending('one', 'a')
    const a2 = f.read(second, 'one', 'other-connection', 'r\0id', 'changes')
    const other = f.read(first, 'two', 'other-session', 'r\0id', 'changes')
    const separator = f.read(first, 'one\0r', 'separator', 'id')
    await expect.soft(f.cancel(stranger, 'one', 'r\0id')).resolves.toMatchObject(deniedRead)
    for (const operation of [
      'browse',
      'list',
      'read',
      'changes',
      'readIfChanged',
      'changeSummary',
    ] as const) {
      await expect.soft(f.read(stranger, 'one', 'denied', 'id', operation)).resolves.toMatchObject({
        error: { message: 'CAPABILITY_DENIED', data: { method: `session.workspace.${operation}` } },
      })
      await expect.soft(f.read(first, 'one', 'duplicate', 'r\0id', operation)).resolves.toMatchObject({
        error: { message: 'INVALID_PARAMS' },
      })
    }
    await expect.soft(f.cancel(second, 'one', 'absent')).resolves.toHaveProperty('result', {})
    const b = f.read(first, 'one', 'b', 'b', 'list')
    const cancellations = [f.cancel(first, 'one', 'r\0id'), f.cancel(first, 'one', 'r\0id')]
    for (const result of cancellations) await expect.soft(result).resolves.toHaveProperty('result', {})
    expect(original.signal.aborted).toBe(true)
    await expect(a1).resolves.toMatchObject(cancelledRead)
    const a3 = f.read(first, 'one', 'a', 'a3', 'readIfChanged')
    await expect(f.cancel(first, 'one', 'b')).resolves.toHaveProperty('result', {})
    await expect(b).resolves.toMatchObject(cancelledRead)
    await expect(f.cancel(first, 'one', 'r\0id')).resolves.toHaveProperty('result', {})
    for (const [session, path] of [
      ['one', 'other-connection'],
      ['two', 'other-session'],
      ['one\0r', 'separator'],
      ['one', 'a'],
    ] as const) {
      const pending = f.pending(session, path)
      expect(pending.signal.aborted).toBe(false)
      pending.complete()
    }
    await expect(a2).resolves.toHaveProperty('result', changes())
    await expect(other).resolves.toHaveProperty('result', changes())
    await expect(separator).resolves.toHaveProperty('result', listing('separator'))
    await expect(a3).resolves.toHaveProperty('result', { unchanged: false, file: file('a') })
    expect(f.work.size).toBe(0)
  } finally {
    await f.close()
  }
})

it.each([
  ['browse', listing('reconnected')],
  ['list', listing('reconnected')],
  ['read', file('reconnected')],
  ['changes', changes()],
  ['readIfChanged', { unchanged: false, file: file('reconnected') }],
  ['changeSummary', { mode: 'count', count: 0, unrecorded: false, truncated: false }],
] satisfies [WorkspaceOperation, unknown][])(
  'drops late %s results after cancellation, owner revocation, session replacement and disconnect',
  async (operation, reconnectedResult) => {
    const f = workspaceReadRpc()
    const first = f.connect()
    const read = (ep: LocalEndpoint, path: string) => f.read(ep, 'one', path, 'id', operation)
    const pending = (path: string) => f.pending('one', operation === 'changeSummary' ? '' : path)
    try {
      const binding = Symbol()
      f.worker.binding = binding
      f.worker.methods = workspaceMethods
      f.worker.changes = true
      f.remote('one', binding)
      f.owned.set('one', 'owner')
      await f.initialize(first)
      const revoked = read(first, 'revoked')
      const revokedWork = pending('revoked')
      f.owned.set('one', 'new-owner')
      await expect(f.cancel(first, 'one', 'id')).resolves.toMatchObject(deniedRead)
      expect(revokedWork.signal.aborted).toBe(false)
      revokedWork.complete()
      await expect(revoked).resolves.toMatchObject({
        error: { message: 'CAPABILITY_DENIED', data: { method: `session.workspace.${operation}` } },
      })

      f.owned.set('one', 'owner')
      const replaced = read(first, 'replaced')
      const replacedWork = pending('replaced')
      f.remote('one', binding)
      await expect(f.cancel(first, 'one', 'id')).resolves.toHaveProperty('result', {})
      expect(replacedWork.signal.aborted).toBe(false)
      replacedWork.complete()
      await expect(replaced).resolves.toMatchObject(deniedRead)

      const rejected = read(first, 'worker-refusal')
      pending('worker-refusal').reject(rpcError('SEMANTIC_REJECTED', { code: 'WORKER_REFUSED' }))
      await expect(rejected).resolves.toMatchObject({ error: { data: { code: 'WORKER_REFUSED' } } })
      const racing = read(first, 'racing')
      pending('racing').complete()
      await expect(f.cancel(first, 'one', 'id')).resolves.toHaveProperty('result', {})
      await expect(racing).resolves.toMatchObject(cancelledRead)

      const sent = read(first, 'in-flight-result')
      pending('in-flight-result').complete()
      const reply = await sent
      if (!reply) throw new Error('Expected workspace read reply')
      expect(reply).toHaveProperty('result')
      f.owned.set('one', 'new-owner')
      expect(first.beforeSend(reply)).toMatchObject(deniedRead)
      f.owned.set('one', 'owner')
      f.worker.binding = Symbol()
      expect(first.beforeSend(reply)).toMatchObject(deniedRead)
      const stillCurrent =
        operation === 'readIfChanged' || operation === 'changeSummary' ? f.connect() : first
      f.worker.binding = binding
      if (stillCurrent !== first) await f.initialize(stillCurrent)

      const disconnected = read(stillCurrent, 'disconnected')
      const disconnectedWork = pending('disconnected')
      f.worker.binding = Symbol()
      f.remote('one', f.worker.binding)
      const reconnected = f.connect()
      await f.initialize(reconnected)
      const fresh = read(reconnected, 'reconnected')
      const freshWork = pending('reconnected')
      await expect(f.cancel(stillCurrent, 'one', 'id')).resolves.toMatchObject(unavailableRead)
      await stillCurrent.close()
      expect(disconnectedWork.signal.aborted).toBe(true)
      await expect(disconnected).resolves.toHaveProperty('error')
      expect(freshWork.signal.aborted).toBe(false)
      freshWork.complete()
      await expect(fresh).resolves.toHaveProperty('result', reconnectedResult)
      expect(f.work.size).toBe(0)
    } finally {
      await f.close()
    }
  },
)

it('accepts only locators, refuses forged receipts and does not enqueue resolved data after cancellation', async () => {
  const receipt: ContentBlock = {
    type: 'text',
    text: 'UNTRUSTED REFERENCE',
    reference: {
      source: 'file',
      id: 'notes.txt',
      label: 'notes.txt',
      hash: 'a'.repeat(64),
      truncated: false,
    },
  }
  const controller = new AbortController()
  const session = { references: async () => [receipt] } as unknown as HostSession
  const content: ContentBlock[] = [{ type: 'text', text: 'Question' }]
  expect(await resolvePromptReferences(session, content, [{ source: 'file', id: 'notes.txt' }])).toEqual([
    ...content,
    receipt,
  ])
  await expect(resolvePromptReferences(session, [receipt], undefined)).rejects.toMatchObject({ code: -32602 })
  for (const selections of [
    null,
    Array(9).fill({ source: 'file', id: 'notes.txt' }),
    [{ source: 'file', id: 'notes.txt', text: 'forged' }],
    [{ source: 'file', id: '\0' }],
  ])
    await expect(resolvePromptReferences(session, content, selections)).rejects.toMatchObject({
      code: -32602,
    })
  let cancellationSignal: AbortSignal | undefined
  const cancelling = {
    references: async (_operation: string, _input: unknown, signal?: AbortSignal) => {
      cancellationSignal = signal
      controller.abort()
      return [receipt]
    },
  } as unknown as HostSession
  await expect(
    resolvePromptReferences(cancelling, content, [{ source: 'file', id: 'notes.txt' }], controller.signal),
  ).rejects.toThrow()
  expect(cancellationSignal?.aborted).toBe(true)
})

it.each([
  ['_agnes/v1/session.references.search', {}],
  ['_agnes/v1/session.references.searchCancelable', { requestId: 'r' }],
] as const)(
  '%s refuses unsupported folder selection and keeps legacy requests as strings',
  async (method, extra) => {
    const ep = new LocalEndpoint({ clock: () => 0, principalId: 'tester' })
    ep.conn.initialized = true
    ep.conn.authKind = 'local'
    ep.conn.credentialKind = 'local'
    const legacy = { items: [{ source: 'file', id: 'src/a.ts', label: 'src/a.ts' }], truncated: true }
    const references = vi.fn(async () => legacy)
    const session = { references } as unknown as HostSession
    const entry = () => ({ session })
    registerWorkspaceFiles(ep, { registry: { require: entry, get: entry } }, (_method, sessionId) => {
      if (sessionId !== 'owned') throw rpcError('CAPABILITY_DENIED')
    })
    const params = { sessionId: 'owned', query: 'file src/', ...extra }
    const request = (id: number, input: unknown) => ep.handle({ jsonrpc: '2.0', id, method, params: input })
    try {
      await expect.soft(request(1, { ...params, includeFolders: true })).resolves.toMatchObject({
        error: { message: 'SEMANTIC_REJECTED', data: { code: 'SESSION_REFERENCE_FOLDERS_UNAVAILABLE' } },
      })
      await expect
        .soft(request(2, { ...params, sessionId: 'foreign', includeFolders: true }))
        .resolves.toMatchObject({
          error: { message: 'CAPABILITY_DENIED' },
        })
      await expect.soft(request(3, { ...params, includeFolders: false })).resolves.toMatchObject({
        error: { message: 'INVALID_PARAMS' },
      })
      expect.soft(references).not.toHaveBeenCalled()
      await expect(request(4, params)).resolves.toHaveProperty('result', legacy)
      expect(references.mock.calls).toEqual([['search', params.query, expect.any(AbortSignal)]])
    } finally {
      await ep.close()
    }
  },
)

it.each([
  ['session.references.search', {}],
  ['session.references.searchCancelable', { requestId: 'r' }],
] as const)(
  '%s binds folder replies to the negotiated worker and both owner checks',
  async (method, extra) => {
    const ep = new LocalEndpoint({ clock: () => 0, principalId: 'owner' })
    ep.conn.initialized = true
    const prior = Symbol()
    const next = Symbol()
    let current = prior
    let deniedMethod: string | undefined
    const expected = { items: [], truncated: false, folders: { paths: ['src/lib'], truncated: false } }
    const references = vi.fn(async (): Promise<unknown> => expected)
    const workspaceFiles = vi.fn()
    let session = { referenceFoldersBinding: prior, references, workspaceFiles }
    const entry = () => ({ session: session as unknown as HostSession })
    registerWorkspaceFiles(
      ep,
      {
        registry: { require: entry, get: entry },
        referenceFoldersBinding: () => current,
      },
      (requested) => {
        if (requested === deniedMethod) throw rpcError('CAPABILITY_DENIED', { method: requested })
      },
    )
    const request = (query = 'file src/') =>
      ep.handle({
        jsonrpc: '2.0',
        id: 1,
        method: `_agnes/v1/${method}`,
        params: { sessionId: 'owned', query, includeFolders: true, ...extra },
      })
    const unavailable = {
      message: 'SEMANTIC_REJECTED',
      data: { code: 'SESSION_REFERENCE_FOLDERS_UNAVAILABLE' },
    }
    try {
      await expect(request()).resolves.toMatchObject({ error: unavailable })
      negotiateReferenceFolders(ep.conn, prior)
      await expect(request('session src/')).resolves.toMatchObject({ error: { message: 'INVALID_PARAMS' } })
      for (const denied of [method, 'session.workspace.browse']) {
        deniedMethod = denied
        await expect(request()).resolves.toMatchObject({
          error: { message: 'CAPABILITY_DENIED', data: { method: denied } },
        })
      }
      deniedMethod = undefined
      expect(references).not.toHaveBeenCalled()
      await expect(request()).resolves.toHaveProperty('result', expected)
      expect(references).toHaveBeenLastCalledWith(
        'search',
        { query: 'file src/', includeFolders: true },
        expect.any(AbortSignal),
      )

      references.mockResolvedValueOnce({ items: [], truncated: false })
      await expect(request()).resolves.toMatchObject({ error: { data: { code: 'RESULT_INVALID' } } })
      references.mockRejectedValueOnce(rpcError('SEMANTIC_REJECTED', { code: 'WORKSPACE_PATH_DENIED' }))
      await expect(request()).resolves.toMatchObject({ error: { data: { code: 'WORKSPACE_PATH_DENIED' } } })
      expect(references).toHaveBeenCalledTimes(3)

      for (const change of [
        () => {
          deniedMethod = method
        },
        () => {
          deniedMethod = 'session.workspace.browse'
        },
        () => {
          session = { ...session }
        },
        () => {
          current = next
        },
      ]) {
        references.mockImplementationOnce(async () => {
          change()
          return expected
        })
        await expect(request()).resolves.toHaveProperty('error')
        deniedMethod = undefined
      }
      await expect(request()).resolves.toMatchObject({ error: unavailable })
      negotiateReferenceFolders(ep.conn, next)
      await expect(request()).resolves.toMatchObject({ error: unavailable })
      session = { ...session, referenceFoldersBinding: next }
      const ready = await request()
      expect(ready).toHaveProperty('result', expected)
      if (!ready) throw new Error('Expected a response')
      deniedMethod = 'session.workspace.browse'
      expect(ep.beforeSend(ready)).toMatchObject({ error: { message: 'CAPABILITY_DENIED' } })
      expect(workspaceFiles).not.toHaveBeenCalled()
    } finally {
      await ep.close()
    }
  },
)

it('cancels only the matching session reference request', async () => {
  const binding = Symbol()
  const workspaceCapability = {
    sessionReadCancellationBinding: binding,
    sessionReadCancellationMethods: ['session.workspace.browse', 'session.workspace.list'] as const,
  }
  const workspaceCancellation = { sessionReadCancellationWorker: () => workspaceCapability }
  const signals = new Map<string, AbortSignal>()
  const replies = new Map<string, (value: unknown) => void>()
  const listings: Array<{ operation: string; path: string; browse: boolean }> = []
  const session = (id: string) =>
    ({
      ...workspaceCapability,
      referenceFoldersBinding: binding,
      references: (_operation: string, input: unknown, signal: AbortSignal) => {
        const key = typeof input === 'string' ? input : id
        signals.set(key, signal)
        return new Promise((resolve) => replies.set(key, resolve))
      },
      workspaceFiles: (operation: string, path: string, browse: boolean, cancellation?: unknown) => {
        if (!cancellation) listings.push({ operation, path, browse })
        return Promise.resolve({
          path,
          observedAt: new Date().toISOString(),
          revision: 'test',
          gitStatus: 'unavailable',
          truncated: false,
          entries: [],
        })
      },
    }) as unknown as HostSession
  const sessions = new Map([
    ['one', session('one')],
    ['one\0same', session('one\0same')],
  ])
  let denyCancel = false
  const connect = () => {
    const ep = new LocalEndpoint({ clock: () => 0, principalId: 'tester' })
    ep.conn.initialized = true
    ep.conn.authKind = 'local'
    ep.conn.credentialKind = 'local'
    negotiateReferenceFolders(ep.conn, binding)
    registerWorkspaceFiles(
      ep,
      {
        ...workspaceCancellation,
        referenceFoldersBinding: () => binding,
        registry: {
          get: (id) => {
            const session = sessions.get(id)
            return session ? { session } : undefined
          },
          require: (id) => {
            const found = sessions.get(id)
            if (!found) throw new Error('Unknown test session')
            return { session: found }
          },
        },
      },
      (method) => {
        if (denyCancel && method === 'session.references.cancel') throw rpcError('CAPABILITY_DENIED')
      },
    )
    return ep
  }
  const ep = connect()
  const other = connect()
  const request = (id: number, method: string, params: unknown) => ({
    jsonrpc: '2.0' as const,
    id,
    method,
    params,
  })
  const searchMethod = '_agnes/v1/session.references.searchCancelable'
  const cancelMethod = '_agnes/v1/session.references.cancel'
  const cancelParams = { sessionId: 'one', requestId: 'same\0read' }
  const one = ep.handle(request(1, searchMethod, { ...cancelParams, query: '', includeFolders: true }))
  const two = ep.handle(request(2, searchMethod, { sessionId: 'one\0same', query: 'two', requestId: 'read' }))
  const sibling = ep.handle(
    request(3, searchMethod, { ...cancelParams, query: 'sibling', requestId: 'other' }),
  )
  const otherSearch = other.handle(request(1, searchMethod, { ...cancelParams, query: 'other connection' }))
  expect.soft(signals.size).toBe(4)
  const cancelRead = (id: number, params: unknown) =>
    ep.handle(request(id, '_agnes/v1/session.read.cancel', params))
  await expect(cancelRead(4, cancelParams)).resolves.toMatchObject({
    error: { message: 'SEMANTIC_REJECTED', data: { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' } },
  })
  await expect(cancelRead(5, { ...cancelParams, requestId: 'r'.repeat(129) })).resolves.toMatchObject({
    error: { message: 'INVALID_PARAMS' },
  })
  await expect(cancelRead(6, { ...cancelParams, runId: 'same' })).resolves.toMatchObject({
    error: { message: 'INVALID_PARAMS' },
  })
  negotiateWorkspaceReadCancellation(ep.conn, workspaceCancellation)
  const workspace = (id: number) =>
    ep.handle({
      ...request(id, '_agnes/v1/session.workspace.list', { sessionId: 'one', path: 'src' }),
      _meta: { [META_KEY]: { readRequestId: cancelParams.requestId } },
    })
  const cancelledWorkspace = workspace(12)
  await expect(cancelRead(13, cancelParams)).resolves.toHaveProperty('result', {})
  await expect(cancelledWorkspace).resolves.toMatchObject(cancelledRead)
  expect(signals.get('one')?.aborted).toBe(false)
  expect(listings).toEqual([])
  denyCancel = true
  await expect(ep.handle(request(7, cancelMethod, cancelParams))).resolves.toMatchObject(deniedRead)
  expect(signals.get('one')?.aborted).toBe(false)
  denyCancel = false
  const completedWorkspace = workspace(14)
  await expect(ep.handle(request(8, cancelMethod, cancelParams))).resolves.toHaveProperty('result', {})
  expect(signals.get('one')?.aborted).toBe(true)
  await expect(completedWorkspace).resolves.toMatchObject({ result: { path: 'src', entries: [] } })
  replies.get('one')?.({
    items: [],
    truncated: false,
    folders: { paths: ['never-returned'], truncated: false },
  })
  await expect.soft(one).resolves.toMatchObject(cancelledRead)
  for (const [key, reply] of [
    ['two', two],
    ['sibling', sibling],
    ['other connection', otherSearch],
  ] as const) {
    expect.soft(signals.get(key)?.aborted).toBe(false)
    replies.get(key)?.({ items: [], truncated: false })
    await expect.soft(reply).resolves.toHaveProperty('result', { items: [], truncated: false })
  }
  await expect(
    ep.handle(request(9, '_agnes/v1/session.workspace.browse', { sessionId: 'one', path: 'src' })),
  ).resolves.toMatchObject({ result: { path: 'src', revision: 'test', entries: [] } })
  await expect(
    ep.handle(request(10, '_agnes/v1/session.workspace.list', { sessionId: 'one', path: 'src' })),
  ).resolves.toMatchObject({ result: { path: 'src', revision: 'test', entries: [] } })
  expect(listings).toEqual([
    { operation: 'list', path: 'src', browse: true },
    { operation: 'list', path: 'src', browse: false },
  ])

  const disconnected = ep.handle(
    request(11, '_agnes/v1/session.references.search', { sessionId: 'one', query: '', includeFolders: true }),
  )
  await Promise.all([ep.close(), other.close()])
  expect(signals.get('one')?.aborted).toBe(true)
  replies.get('one')?.({
    items: [],
    truncated: false,
    folders: { paths: ['never-returned'], truncated: false },
  })
  await expect(disconnected).resolves.toHaveProperty('error')
})

function referenceSearchRpc(includeFolders: boolean) {
  const ep = new LocalEndpoint({ clock: () => 0, principalId: 'owner' })
  ep.conn.initialized = true
  const binding = Symbol()
  negotiateReferenceFolders(ep.conn, binding)
  const result = {
    items: [],
    truncated: false,
    ...(includeFolders ? { folders: { paths: ['src/lib'], truncated: false } } : {}),
  }
  const work: Array<{ signal: AbortSignal; complete: () => void; reject: (error: unknown) => void }> = []
  const session = {
    referenceFoldersBinding: binding,
    references: (_operation: string, _query: unknown, signal: AbortSignal) =>
      new Promise((resolve, reject) => work.push({ signal, complete: () => resolve(result), reject })),
  } as unknown as HostSession
  const entry = () => ({ session })
  registerWorkspaceFiles(
    ep,
    { registry: { require: entry, get: entry }, referenceFoldersBinding: () => binding },
    () => {},
  )
  let id = 0
  const key = { sessionId: 'owned', requestId: 'ref' }
  const rpc = (method: string, params: object) => ep.handle({ jsonrpc: '2.0', id: ++id, method, params })
  return {
    result,
    search: () =>
      rpc('_agnes/v1/session.references.searchCancelable', {
        ...key,
        query: 'file src/',
        ...(includeFolders ? { includeFolders: true } : {}),
      }),
    cancel: () => rpc('_agnes/v1/session.references.cancel', key),
    pending: () => {
      const request = work.at(-1)
      if (!request) throw new Error('Expected an in-flight reference search')
      return request
    },
    close: () => ep.close(),
  }
}

it.each([
  [false, 'success'],
  [false, 'error'],
  [true, 'success'],
  [true, 'error'],
] as const)('cancels with folders=%s before late %s and releases the id', async (folders, late) => {
  const f = referenceSearchRpc(folders)
  try {
    const search = f.search()
    const original = f.pending()
    await expect(f.cancel()).resolves.toHaveProperty('result', {})
    await expect(f.cancel()).resolves.toHaveProperty('result', {})
    const beforeWorkerReply = await Promise.race([search, new Promise((resolve) => setImmediate(resolve))])
    expect.soft(beforeWorkerReply).toMatchObject(cancelledRead)
    expect.soft(original.signal.reason).toMatchObject(cancelledRead.error)

    const retry = f.search()
    const replacement = f.pending()
    if (late === 'success') original.complete()
    else original.reject(new Error('worker cancelled the reference search'))
    await expect.soft(search).resolves.toMatchObject(cancelledRead)
    expect.soft(replacement.signal.aborted).toBe(false)
    const cancelRetry = f.cancel()
    replacement.complete()
    await expect(cancelRetry).resolves.toHaveProperty('result', {})
    await expect.soft(retry).resolves.toMatchObject(cancelledRead)

    const fresh = f.search()
    f.pending().complete()
    await expect(fresh).resolves.toHaveProperty('result', f.result)
  } finally {
    await f.close()
  }
})

it.each([false, true])(
  'preserves results and refusals that precede cancellation with folders=%s',
  async (folders) => {
    const f = referenceSearchRpc(folders)
    const internal = { error: { message: 'INTERNAL_ERROR', data: { code: 'INTERNAL' } } }
    const refused = { error: { message: 'SEMANTIC_REJECTED', data: { code: 'WORKSPACE_PATH_DENIED' } } }
    try {
      const completed = f.search()
      f.pending().complete()
      await expect(f.cancel()).resolves.toHaveProperty('result', {})
      await expect.soft(completed).resolves.toHaveProperty('result', f.result)
      for (const [cause, expected] of [
        [rpcError('SEMANTIC_REJECTED', { code: 'WORKSPACE_PATH_DENIED' }), refused],
        [new Error('worker reference search failed'), internal],
      ] as const) {
        const failed = f.search()
        const worker = f.pending()
        worker.reject(cause)
        await expect(f.cancel()).resolves.toHaveProperty('result', {})
        await expect.soft(failed).resolves.toMatchObject(expected)
        expect.soft(worker.signal.aborted).toBe(false)
      }

      const deadline = new AbortController()
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
      const timedOut = f.search()
      expect.soft(timeout).toHaveBeenCalledWith(10_000)
      timeout.mockRestore()
      const worker = f.pending()
      const timeoutError = new DOMException('Reference search timed out', 'TimeoutError')
      deadline.abort(timeoutError)
      await expect(f.cancel()).resolves.toHaveProperty('result', {})
      expect(worker.signal.reason).toBe(timeoutError)
      worker.reject(timeoutError)
      await expect(timedOut).resolves.toMatchObject(internal)

      const disconnected = f.search()
      const disconnectedWorker = f.pending()
      await f.close()
      expect(disconnectedWorker.signal.aborted).toBe(true)
      disconnectedWorker.reject(disconnectedWorker.signal.reason)
      await expect(disconnected).resolves.toHaveProperty('error.message', 'INTERNAL_ERROR')
    } finally {
      await f.close()
    }
  },
)
