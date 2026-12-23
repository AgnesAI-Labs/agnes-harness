import { type AttachedFeed, DEFAULT_LIMITS } from '@agnes/daemon-foundation/local/attached'
import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { bindPermissionScope, reservePermissionTurn } from '@agnes/daemon-foundation/registry'
import { MemorySessionPrincipalOwnership } from '@agnes/daemon-foundation/storage/session-ownership'
import {
  type EventEnvelope,
  META_KEY,
  rpcError,
  type SessionWorkspaceListBatchParams,
  type SessionWorkspaceListBatchResult,
  type SessionWorkspaceListResult,
} from '@agnes/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { registerAcp } from '../src/local/methods/acp.js'
import { type AgnesContext, registerAgnes } from '../src/local/methods/agnes.js'
import { WorkspaceReadAttachEndpoint } from '../src/local/workspace-read-attach.js'

const batchMethod = '_agnes/v1/session.workspace.listBatch'
const attachMethod = '_agnes/v1/session.attach'
const listMethod = 'session.workspace.list'
const readMethod = 'session.workspace.read'
const changesMethod = 'session.workspace.changes'
const browseMethod = 'session.workspace.browse'
const conditionalMethod = '_agnes/v1/session.workspace.readIfChanged'
const summaryMethod = '_agnes/v1/session.workspace.changeSummary'
const cancelMethod = '_agnes/v1/session.read.cancel'
const sessionId = 'synthetic-workspace'
const otherId = 'another-workspace'
const principalId = 'local'
const initialize = { jsonrpc: '2.0' as const, id: 1, method: 'initialize', params: { protocolVersion: 1 } }
const pocket = ['result', 'agentCapabilities', '_meta', META_KEY]
const unavailable = { error: { data: { code: 'SESSION_WORKSPACE_LIST_BATCH_UNAVAILABLE' } } }
const denied = { error: { message: 'CAPABILITY_DENIED' } }
const invalid = { error: { message: 'INVALID_PARAMS' } }
const cancellationUnavailable = { error: { data: { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' } } }
const deadline = { error: { data: { code: 'SESSION_READ_CANCELLED' } } }
const cancelled = (index: number) => ({ index, error: 'SESSION_READ_CANCELLED' })
const listing = (path: string): SessionWorkspaceListResult => ({
  path,
  entries: [{ name: path ? 'directory-file.txt' : 'root-file.txt', kind: 'file' }],
  gitStatus: 'not-repository',
  revision: 'directory-revision',
  observedAt: '2026-01-01T00:00:00.000Z',
  truncated: false,
})
const result = (path: string, index: number) => ({ index, result: listing(path) })
type Items = SessionWorkspaceListBatchParams['items']
type Access = { signal: AbortSignal; binding: symbol; itemSignals: readonly AbortSignal[] }
const fixtures: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(fixtures.splice(0).map((close) => close()))
})

function step() {
  let release = () => {}
  const done = new Promise<void>((resolve) => {
    release = resolve
  })
  return { done, release }
}

function fixture(limits = DEFAULT_LIMITS) {
  const ownership = new MemorySessionPrincipalOwnership()
  ownership.bindNew(sessionId, principalId)
  ownership.activateNew(sessionId, principalId)
  ownership.bindNew(otherId, principalId)
  ownership.activateNew(otherId, principalId)
  const worker = {
    sessionReadCancellationBinding: Symbol('cancel'),
    sessionReadCancellationMethods: [listMethod],
    batch: Symbol('worker batch') as symbol | undefined,
    conditional: undefined as symbol | undefined,
    workspaceListBatchBinding: () => worker.batch,
    workspaceReadIfChangedBinding: () => worker.conditional,
    commandCancellableWorkspaceRead: () => undefined,
  }
  const state = {
    worker: worker as typeof worker | undefined,
    ownerStamp: Symbol('owner'),
    sessionAccess: Symbol('session batch') as symbol | undefined,
    admission: new AbortController(),
    generation: 1,
    entryIdentity: Symbol('entry'),
    lastSeq: 0,
  }
  const workspaceListBatch = vi.fn(
    async ({ items }: { items: Items }, _access: Access): Promise<unknown> => ({
      items: items.map(({ path }, index) => result(path, index)),
    }),
  )
  const workspaceFiles = vi.fn(
    async (operation: 'list' | 'read', path: string, _browse: boolean, _access?: { signal: AbortSignal }) =>
      operation === 'list'
        ? listing(path)
        : {
            path,
            revision: 'a'.repeat(64),
            observedAt: '2026-01-01T00:00:00.000Z',
            size: 0,
            binary: false,
            truncated: false,
            text: '',
          },
  )
  const scan = vi.fn(async (): Promise<readonly EventEnvelope[]> => [])
  const workspaceReadIfChanged = vi.fn(
    async ({ path, revision }: { path: string; revision: string }, _access: { signal: AbortSignal }) => ({
      unchanged: true,
      path,
      revision,
    }),
  )
  const workspaceChanges = vi.fn(async () => ({
    scope: 'session',
    revision: 'a'.repeat(64),
    observedAt: '2026-01-01T00:00:00.000Z',
    fromSeq: 0,
    toSeq: 0,
    turn: null,
    truncated: false,
    unrecorded: false,
    files: [],
  }))
  const session = {
    get lastSeq() {
      return state.lastSeq
    },
    scan,
    sessionReadCancellationBinding: worker.sessionReadCancellationBinding,
    get sessionReadCancellationMethods() {
      return worker.sessionReadCancellationMethods
    },
    workspaceListBatch,
    workspaceListBatchAccess: (binding: symbol) =>
      binding === worker.batch ? state.sessionAccess : undefined,
    workspaceFiles,
    workspaceChanges,
    workspaceReadIfChanged,
    workspaceReadIfChangedAccess: (binding: symbol) => binding,
  }
  const other = { ...session }
  const permissionScope = {}
  const entry = (key: string) => {
    const identity = state.entryIdentity
    return {
      key,
      session: key === sessionId ? session : other,
      generation: state.generation,
      ac: state.admission,
      identity,
      sameEntry: (current: { key: string; identity: symbol }) =>
        current.key === key && current.identity === identity,
    }
  }
  const clock = () => 0
  const cx = {
    auth: { config: { transport: 'unix' }, nonces: { consume: () => true }, clock },
    clock,
    host: {
      profile: { name: 'local-dev', presets: { default: 'standard', allowed: ['standard'] }, provider: {} },
    },
    registry: { get: entry, require: entry, permissionScope, previewSnapshot: () => [] },
    workspaces: { admitsExtraRoots: false, sessionPath: () => undefined },
    limits,
    agnesVersion: '0.0.0',
    sessionOwnership: ownership,
    readOwnerStamp: () => state.ownerStamp,
    sessionReadCancellationWorker: () => state.worker,
    workspaceReadOnAttach: true,
  } as unknown as AgnesContext
  let id = 1
  const request = (method: string, params: unknown, _meta?: Record<string, unknown>) => ({
    jsonrpc: '2.0' as const,
    id: ++id,
    method,
    params,
    ...(_meta && { _meta }),
  })
  const batch = (
    items: Items = [
      { path: '', requestId: 'root' },
      { path: 'src', requestId: 'src' },
    ],
    key = sessionId,
  ) => request(batchMethod, { sessionId: key, items })
  const attachedFor = new WeakMap<LocalEndpoint, Map<string, AttachedFeed>>()
  const connect = (principal = principalId, Endpoint: typeof LocalEndpoint = WorkspaceReadAttachEndpoint) => {
    const ep = new Endpoint({ clock, principalId: principal })
    fixtures.push(() => ep.close())
    bindPermissionScope(ep.conn, permissionScope)
    const attached = new Map<string, AttachedFeed>()
    attachedFor.set(ep, attached)
    registerAcp(ep, cx, new Map(), attached)
    registerAgnes(ep, cx, new Map(), attached)
    return ep
  }
  return {
    batch,
    attach: (optIn = true, key = sessionId) =>
      request(attachMethod, { sessionId: key, ...(optIn && { workspaceReadOnAttach: true }) }),
    attachedFor,
    connect,
    ownership,
    request,
    state,
    scan,
    worker,
    workspaceFiles,
    workspaceListBatch,
    workspaceReadIfChanged,
    cancel: (ep: LocalEndpoint, requestId: string, key = sessionId) =>
      ep.handle(request(cancelMethod, { sessionId: key, requestId })),
    list: (ep: LocalEndpoint, requestId: string, method = listMethod) =>
      ep.handle(
        request(`_agnes/v1/${method}`, { sessionId, path: '' }, { [META_KEY]: { readRequestId: requestId } }),
      ),
  }
}

it('negotiates a directory batch on the first opted-in cold attachment only after handoff', async () => {
  const f = fixture()
  f.state.worker = undefined
  const ep = f.connect()
  const initialized = await ep.handle(initialize)
  expect.soft(initialized).toHaveProperty([...pocket, 'workspaceReadOnAttach'], true)
  expect(initialized).not.toHaveProperty([...pocket, 'workspaceListBatch'])
  f.state.worker = f.worker
  await expect(ep.handle(f.attach(false))).resolves.toHaveProperty('result.lastSeq', 0)
  await expect(ep.handle(f.batch())).resolves.toMatchObject(unavailable)
  const reply = await ep.handleForSend(f.attach())
  if (!reply) throw new Error('missing attach response')
  expect
    .soft(ep.beforeSend(reply))
    .toHaveProperty('result.workspaceReadOnAttach', { workspaceListBatch: true })
  await expect(ep.handle(f.batch())).resolves.toMatchObject(unavailable)
  ep.finishSend(reply, true)
  await expect(ep.handle(f.batch())).resolves.toHaveProperty('result.items.0.result.path', '')
  await expect(ep.handle(f.attach())).resolves.not.toHaveProperty('result.workspaceReadOnAttach')
  await expect(ep.handle(f.batch())).resolves.toMatchObject(unavailable)
})

it.each(['cold', 'warm'] as const)(
  'preserves both wire directions of mixed versions on a %s connection',
  async (start) => {
    const f = fixture()
    if (start === 'cold') f.state.worker = undefined
    const oldServer = f.connect(principalId, LocalEndpoint)
    const newServer = f.connect()
    const [oldInit, newInit] = await Promise.all([oldServer.handle(initialize), newServer.handle(initialize)])
    expect(oldInit).not.toHaveProperty([...pocket, 'workspaceReadOnAttach'])
    if (start === 'cold') expect(newInit).toHaveProperty([...pocket, 'workspaceReadOnAttach'], true)
    else expect(newInit).not.toHaveProperty([...pocket, 'workspaceReadOnAttach'])
    f.state.worker = f.worker
    for (const ep of [oldServer, newServer]) {
      const ordinary = { generation: 1, lastSeq: 0, resolvedProfileHash: null }
      await expect(ep.handle(f.attach(false))).resolves.toHaveProperty('result', ordinary)
      await expect(
        ep.handle(f.request(`_agnes/v1/${listMethod}`, { sessionId, path: '' })),
      ).resolves.toHaveProperty('result.path', '')
      if (ep === oldServer || start === 'warm')
        await expect(ep.handle(f.attach())).resolves.toHaveProperty('result', ordinary)
      if (start === 'warm')
        await expect(ep.handle(f.batch())).resolves.toHaveProperty('result.items.0.result.path', '')
      else await expect(ep.handle(f.batch())).resolves.toMatchObject(unavailable)
    }
  },
)

it.each(['absent Worker', 'absent capability', 'absent session access', 'failed capability check'] as const)(
  'keeps the normal successful attach and spends the offer with %s',
  async (missing) => {
    const f = fixture()
    const ep = f.connect()
    f.state.worker = undefined
    await ep.handle(initialize)
    const batchBinding = f.worker.batch
    const readBatchBinding = f.worker.workspaceListBatchBinding
    const sessionAccess = f.state.sessionAccess
    f.state.lastSeq = 1
    if (missing !== 'absent Worker') f.state.worker = f.worker
    if (missing === 'absent capability') f.worker.batch = undefined
    if (missing === 'absent session access') f.state.sessionAccess = undefined
    if (missing === 'failed capability check')
      f.worker.workspaceListBatchBinding = () => {
        throw new Error('synthetic capability check failure')
      }
    await expect(ep.handle(f.attach())).resolves.toHaveProperty('result', {
      generation: 1,
      lastSeq: 1,
      resolvedProfileHash: null,
    })
    expect(ep.conn.attached.has(sessionId)).toBe(true)
    f.state.worker = f.worker
    f.worker.batch = batchBinding
    f.worker.workspaceListBatchBinding = readBatchBinding
    f.state.sessionAccess = sessionAccess
    await expect(ep.handle(f.attach())).resolves.not.toHaveProperty('result.workspaceReadOnAttach')
    await expect(ep.handle(f.batch())).resolves.toMatchObject(unavailable)
  },
)

it('ignores the offer before initialize handoff and after a discarded initialize response', async () => {
  const f = fixture()
  const ep = f.connect()
  f.state.worker = undefined
  const ready = await ep.handleForSend(initialize)
  if (!ready) throw new Error('missing initialize response')
  expect(ep.beforeSend(ready)).toHaveProperty([...pocket, 'workspaceReadOnAttach'], true)
  f.state.worker = f.worker
  await expect(ep.handle(f.attach())).resolves.not.toHaveProperty('result.workspaceReadOnAttach')
  ep.finishSend(ready, false)
  ep.finishSend(ready, true)
  await expect(ep.handle(f.attach())).resolves.not.toHaveProperty('result.workspaceReadOnAttach')
})

it('keeps scoped subscriptions and refusal behavior without consuming the ordinary opportunity', async () => {
  const f = fixture()
  f.state.worker = undefined
  const ep = f.connect()
  const outsider = f.connect('outsider')
  await Promise.all([ep.handle(initialize), outsider.handle(initialize)])
  f.state.worker = f.worker
  await expect(outsider.handle(f.attach())).resolves.toMatchObject(denied)
  await expect(
    ep.handle(
      f.request(attachMethod, {
        sessionId,
        cursor: { generation: 2, fromSeq: 0 },
        workspaceReadOnAttach: true,
      }),
    ),
  ).resolves.toHaveProperty('error.message', 'GENERATION_STALE')
  const release = reservePermissionTurn(sessionId, ep.conn)
  try {
    await expect(ep.handle(f.attach())).resolves.toHaveProperty('result.lastSeq', 0)
    expect(ep.conn.attached.has(sessionId)).toBe(true)
    await expect(ep.handle(f.batch())).resolves.toMatchObject(denied)
  } finally {
    release()
  }
  await expect(ep.handle(f.attach())).resolves.toHaveProperty('result.workspaceReadOnAttach', {
    workspaceListBatch: true,
  })
})

it.each([
  'owner',
  'owner stamp',
  'entry',
  'generation',
  'lifetime',
  'prefs',
  'permission',
  'worker',
  'session binding',
  'reattach',
  'detach',
  'overflow',
  'shutdown',
  'disconnect',
] as const)('preserves the base encoded attach reply when %s changes before handoff', async (change) => {
  const f = fixture({ ...DEFAULT_LIMITS, subscribeBufferEvents: 0 })
  const ep = f.connect()
  f.state.worker = undefined
  await ep.handle(initialize)
  f.state.worker = f.worker
  const ready = await ep.handleForSend(f.attach())
  if (!ready) throw new Error('missing attach response')
  expect(ready).toHaveProperty('result.workspaceReadOnAttach', { workspaceListBatch: true })
  const encoded = JSON.stringify(ready)
  let release: (() => void) | undefined
  switch (change) {
    case 'owner':
      f.ownership.withdraw(sessionId, principalId)
      break
    case 'owner stamp':
      f.state.ownerStamp = Symbol()
      break
    case 'entry':
      f.state.entryIdentity = Symbol()
      break
    case 'generation':
      f.state.generation++
      break
    case 'lifetime':
      f.state.admission.abort()
      break
    case 'prefs': {
      const prefs = ep.conn.attached.get(sessionId)
      if (!prefs) throw new Error('missing attachment preferences')
      ep.conn.attached.set(sessionId, { ...prefs })
      break
    }
    case 'permission':
      release = reservePermissionTurn(sessionId, ep.conn)
      break
    case 'worker':
      f.state.worker = { ...f.worker }
      break
    case 'session binding':
      f.state.sessionAccess = Symbol()
      break
    case 'reattach':
      await expect(ep.handle(f.attach())).resolves.not.toHaveProperty('result.workspaceReadOnAttach')
      break
    case 'detach':
      await ep.handle(f.request('_agnes/v1/session.detach', { sessionId }))
      break
    case 'overflow':
      f.attachedFor
        .get(ep)
        ?.get(sessionId)
        ?.onEvent({ seq: 1 } as EventEnvelope)
      expect(ep.conn.attached.has(sessionId)).toBe(false)
      break
    case 'shutdown':
      ep.stopIntake()
      break
    case 'disconnect':
      await ep.close()
      break
  }
  try {
    const checked = ep.beforeSend(ready)
    const handedOff = checked === ready ? encoded : JSON.stringify(ep.beforeSend(checked))
    expect(JSON.parse(handedOff)).toHaveProperty('result', {
      generation: 1,
      lastSeq: 0,
      resolvedProfileHash: null,
    })
    ep.finishSend(ready, false)
    ep.finishSend(ready, true)
    if (change !== 'shutdown' && change !== 'disconnect' && change !== 'owner' && change !== 'permission')
      await expect(ep.handle(f.batch())).resolves.toMatchObject(unavailable)
  } finally {
    release?.()
  }
})

it.each(['replay fails', 'replaced during replay', 'reply discarded'] as const)(
  'does not bind a provisional grant when %s',
  async (change) => {
    const f = fixture()
    const ep = f.connect()
    f.state.worker = undefined
    await ep.handle(initialize)
    f.state.worker = f.worker
    f.state.lastSeq = 1
    if (change === 'replay fails') {
      f.scan.mockRejectedValueOnce(rpcError('CAPABILITY_DENIED'))
      await expect(ep.handle(f.attach())).resolves.toMatchObject(denied)
      expect(ep.conn.attached.has(sessionId)).toBe(false)
    } else if (change === 'replaced during replay') {
      const gate = step()
      f.scan.mockImplementationOnce(async () => {
        await gate.done
        return []
      })
      const pending = ep.handle(f.attach())
      try {
        await expect(ep.handle(f.attach(false))).resolves.toHaveProperty('result.lastSeq', 1)
      } finally {
        gate.release()
      }
      await expect(pending).resolves.not.toHaveProperty('result.workspaceReadOnAttach')
      expect(ep.conn.attached.has(sessionId)).toBe(true)
    } else {
      const ready = await ep.handleForSend(f.attach())
      if (!ready) throw new Error('missing attach response')
      expect(ep.beforeSend(ready)).toHaveProperty('result.workspaceReadOnAttach', {
        workspaceListBatch: true,
      })
      ep.finishSend(ready, false)
      ep.finishSend(ready, true)
      expect(ep.beforeSend(ready)).not.toHaveProperty('result.workspaceReadOnAttach')
    }
    await expect(ep.handle(f.batch())).resolves.toMatchObject(unavailable)
    await expect(ep.handle(f.attach())).resolves.not.toHaveProperty('result.workspaceReadOnAttach')
  },
)

it('admits only the attached session and its workspace cancellation subset without changing discovery', async () => {
  const f = fixture()
  const ep = f.connect()
  f.state.worker = undefined
  await ep.handle(initialize)
  f.worker.sessionReadCancellationMethods = [
    listMethod,
    readMethod,
    changesMethod,
    browseMethod,
    'session.projectUIHistory',
  ]
  f.worker.conditional = Symbol()
  f.state.worker = f.worker
  const apis = f.request('_agnes/v1/apis.list', {})
  const before = await ep.handle(apis)
  await expect(ep.handle(f.attach())).resolves.toHaveProperty('result.workspaceReadOnAttach', {
    workspaceListBatch: true,
    workspaceReadIfChanged: true,
    workspaceChangeSummary: true,
  })
  expect(await ep.handle(apis)).toEqual(before)
  await expect(ep.handle(f.attach(true, otherId))).resolves.not.toHaveProperty('result.workspaceReadOnAttach')
  await expect(ep.handle(f.batch(undefined, otherId))).resolves.toMatchObject(unavailable)
  await expect(f.cancel(ep, 'root', otherId)).resolves.toMatchObject(cancellationUnavailable)
  await expect(f.list(ep, 'browse', browseMethod)).resolves.toMatchObject(cancellationUnavailable)
  await expect(f.list(ep, 'allowed-directory')).resolves.toHaveProperty('result.path', '')
  const requestId = 'conditional'
  const path = 'file.txt'
  const revision = 'a'.repeat(64)
  const params = { sessionId, path, revision }
  const conditional = f.request(conditionalMethod, params, { [META_KEY]: { readRequestId: requestId } })
  await expect(ep.handle(conditional)).resolves.toHaveProperty('result', { unchanged: true, path, revision })
  await expect(ep.handle(f.request(summaryMethod, { sessionId, mode: 'count' }))).resolves.toHaveProperty(
    'result',
    { mode: 'count', count: 0, truncated: false, unrecorded: false },
  )
  const gate = step()
  f.workspaceReadIfChanged.mockImplementationOnce(async (input, access) => {
    await gate.done
    access.signal.throwIfAborted()
    return { unchanged: true, ...input }
  })
  const pending = ep.handle(conditional)
  try {
    await expect(f.cancel(ep, requestId, otherId)).resolves.toMatchObject(cancellationUnavailable)
    await expect(f.cancel(ep, requestId)).resolves.toHaveProperty('result', {})
  } finally {
    gate.release()
  }
  await expect(pending).resolves.toMatchObject(deadline)
  await expect(ep.handle(f.batch())).resolves.toHaveProperty('result.items.0.result.path', '')
})

it('does not release in-flight reads or bind to a replacement Worker on the same connection', async () => {
  const f = fixture()
  const ep = f.connect()
  f.state.worker = undefined
  await ep.handle(initialize)
  f.state.worker = f.worker
  await ep.handle(f.attach())
  const ready = await ep.handleForSend(f.batch())
  if (!ready) throw new Error('missing batch response')
  expect(ready).toHaveProperty('result.items.0.result.path', '')
  f.state.worker = { ...f.worker }
  f.state.generation++
  await expect(ep.handle(f.attach())).resolves.toHaveProperty('result', {
    generation: 2,
    lastSeq: 0,
    resolvedProfileHash: null,
  })
  expect(ep.beforeSend(ready)).toMatchObject(denied)
  ep.finishSend(ready, false)
  await expect(ep.handle(f.batch())).resolves.toMatchObject(unavailable)
  const reconnect = f.connect()
  await expect(reconnect.handle(initialize)).resolves.toHaveProperty([...pocket, 'workspaceListBatch'], true)
  await expect(reconnect.handle(f.batch())).resolves.toHaveProperty('result.items.0.result.path', '')
})

it('negotiates the batch independently and admits only the current Worker and session binding', async () => {
  const f = fixture()
  const legacy = f.connect()
  const offeredBinding = f.worker.batch
  f.worker.batch = undefined
  const legacyInit = await legacy.handle(initialize)
  expect(legacyInit).toHaveProperty([...pocket, 'sessionReadCancellation'], [listMethod])
  expect(legacyInit).not.toHaveProperty([...pocket, 'workspaceListBatch'])
  expect(legacyInit).not.toHaveProperty([...pocket, 'workspaceReadOnAttach'])
  f.worker.batch = offeredBinding
  await expect(f.list(legacy, 'legacy')).resolves.toHaveProperty('result.path', '')
  await expect(legacy.handle(f.batch())).resolves.toMatchObject(unavailable)
  const availableApis = (ep: LocalEndpoint) => ep.handle(f.request('_agnes/v1/apis.list', {}))
  const batchFamily = { name: 'session', methods: expect.arrayContaining([batchMethod]) }
  await expect(availableApis(legacy)).resolves.not.toHaveProperty(
    'result.families',
    expect.arrayContaining([expect.objectContaining(batchFamily)]),
  )

  const missingList = f.connect()
  f.worker.sessionReadCancellationMethods = []
  const missingListInit = await missingList.handle(initialize)
  expect(missingListInit).not.toHaveProperty([...pocket, 'workspaceListBatch'])
  f.worker.sessionReadCancellationMethods = [listMethod]

  const current = f.connect()
  const initialized = await current.handle(initialize)
  expect(initialized).toHaveProperty([...pocket, 'sessionReadCancellation'], [listMethod])
  expect(initialized).toHaveProperty([...pocket, 'workspaceListBatch'], true)
  await expect(availableApis(current)).resolves.toHaveProperty(
    'result.families',
    expect.arrayContaining([expect.objectContaining(batchFamily)]),
  )
  const stranger = f.connect('outsider')
  await stranger.handle(initialize)
  await expect(stranger.handle(f.batch())).resolves.toMatchObject(denied)
  await expect(current.handle(f.batch())).resolves.toMatchObject({
    result: { items: [result('', 0), result('src', 1)] },
  })
  expect(f.workspaceListBatch.mock.calls[0]?.[1].binding).toBe(f.state.sessionAccess)

  f.state.sessionAccess = undefined
  await expect(current.handle(f.batch())).resolves.toMatchObject(unavailable)
  f.state.sessionAccess = Symbol()
  f.state.worker = { ...f.worker }
  await expect(current.handle(f.batch())).resolves.toMatchObject(unavailable)
  expect(f.workspaceListBatch).toHaveBeenCalledTimes(1)
})

it('rejects duplicate paths, duplicate IDs, noncanonical paths, oversized batches and batch-wide metadata', async () => {
  const f = fixture()
  const ep = f.connect()
  await ep.handle(initialize)
  for (const items of [
    [],
    [
      { path: '', requestId: 'a' },
      { path: '', requestId: 'b' },
    ],
    [
      { path: '', requestId: 'a' },
      { path: 'src', requestId: 'a' },
    ],
    ...['/src', 'src/..', 'src//other', 'src\\other', './src', 'src/'].map((path) => [
      { path, requestId: 'a' },
    ]),
    Array.from({ length: 5 }, (_, index) => ({ path: `dir${index}`, requestId: `id${index}` })),
  ])
    await expect.soft(ep.handle(f.batch(items))).resolves.toMatchObject(invalid)
  for (const readRequestId of ['whole-batch', null]) {
    await expect
      .soft(ep.handle({ ...f.batch(), _meta: { [META_KEY]: { readRequestId } } }))
      .resolves.toMatchObject(invalid)
  }
  expect(f.workspaceListBatch).not.toHaveBeenCalled()
})

it('registers atomically alongside an ordinary read and scopes cancellation to this connection and item', async () => {
  const f = fixture()
  const ep = f.connect()
  const peer = f.connect()
  await Promise.all([ep.handle(initialize), peer.handle(initialize)])
  const gate = step()
  f.workspaceFiles.mockImplementationOnce(async (_operation, path) => {
    await gate.done
    return listing(path)
  })
  const ordinary = f.list(ep, 'src')
  try {
    await expect(ep.handle(f.batch())).resolves.toMatchObject(invalid)
    await expect(ep.handle(f.batch([{ path: '', requestId: 'root' }]))).resolves.toHaveProperty(
      'result.items.0.result.path',
      '',
    )
    await expect(peer.handle(f.batch())).resolves.toHaveProperty('result.items.1.result.path', 'src')
    await expect(f.cancel(peer, 'src')).resolves.toHaveProperty('result', {})
  } finally {
    gate.release()
  }
  await expect(ordinary).resolves.toHaveProperty('result.path', '')
  const pending = ep.handleForSend(f.batch())
  await expect(f.list(ep, 'root')).resolves.toMatchObject(invalid)
  const ready = await pending
  if (!ready) throw new Error('missing batch response')
  expect(ready).toHaveProperty('result.items.0.result.path', '')
  await expect(f.cancel(ep, 'root')).resolves.toHaveProperty('result', {})
  // Unix and WebSocket encode the original before the endpoint authorizes its handoff.
  const encoded = JSON.stringify(ready)
  const checked = ep.beforeSend(ready)
  const handedOff = checked === ready ? encoded : JSON.stringify(ep.beforeSend(checked))
  expect(JSON.parse(handedOff)).toMatchObject({ result: { items: [cancelled(0), result('src', 1)] } })
  expect(handedOff).not.toContain('root-file.txt')
  ep.finishSend(ready, false)
  await expect(f.list(ep, 'root')).resolves.toHaveProperty('result.path', '')
})

it('honors cancellation before dispatch, while a sibling is slow, and when all items are withdrawn', async () => {
  const f = fixture()
  const ep = f.connect()
  await ep.handle(initialize)
  const entered = step()
  const slow = step()
  f.workspaceListBatch.mockImplementationOnce(async (_input, access) => {
    expect(access.itemSignals.map((signal) => signal.aborted)).toEqual([true, false])
    entered.release()
    await slow.done
    expect(access.itemSignals.map((signal) => signal.aborted)).toEqual([true, true])
    return { items: [result('', 0), result('src', 1)] }
  })
  const pending = ep.handle(f.batch())
  const rootCancel = f.cancel(ep, 'root')
  await Promise.race([entered.done, pending])
  try {
    await expect(rootCancel).resolves.toHaveProperty('result', {})
    await expect(f.cancel(ep, 'src')).resolves.toHaveProperty('result', {})
  } finally {
    slow.release()
  }
  await expect(pending).resolves.toMatchObject({ result: { items: [cancelled(0), cancelled(1)] } })
  const neverDispatched = ep.handle(f.batch())
  await Promise.all([f.cancel(ep, 'root'), f.cancel(ep, 'src')])
  await expect(neverDispatched).resolves.toMatchObject({ result: { items: [cancelled(0), cancelled(1)] } })
  expect(f.workspaceListBatch).toHaveBeenCalledTimes(1)
})

it('preserves a slow sibling when the completed root is cancelled and retains item-local errors', async () => {
  const f = fixture()
  const ep = f.connect()
  await ep.handle(initialize)
  const rootReady = step()
  const slow = step()
  f.workspaceListBatch.mockImplementationOnce(async (_input, access) => {
    const root = result('', 0)
    rootReady.release()
    await slow.done
    expect(access.itemSignals.map((signal) => signal.aborted)).toEqual([true, false, false])
    return { items: [root, result('src', 1), { index: 2, error: 'WORKSPACE_PATH_DENIED' }] }
  })
  const pending = ep.handle(
    f.batch([
      { path: '', requestId: 'root' },
      { path: 'src', requestId: 'src' },
      { path: 'ignored', requestId: 'ignored' },
    ]),
  )
  await Promise.race([pending, rootReady.done])
  try {
    await expect(f.cancel(ep, 'root')).resolves.toHaveProperty('result', {})
  } finally {
    slow.release()
  }
  await expect(pending).resolves.toHaveProperty('result.items', [
    cancelled(0),
    result('src', 1),
    { index: 2, error: 'WORKSPACE_PATH_DENIED' },
  ])
})

it('rejects malformed, misordered, mismatched and oversized Worker frames even if an item was cancelled', async () => {
  const f = fixture()
  const ep = f.connect()
  await ep.handle(initialize)
  const valid: SessionWorkspaceListBatchResult = { items: [result('', 0), result('src', 1)] }
  for (const reply of [
    null,
    { items: [result('', 0)] },
    { items: [result('src', 1), result('', 0)] },
    { items: [result('other', 0), result('src', 1)] },
    { items: [{ ...result('', 0), error: 'WORKSPACE_PATH_DENIED' }, result('src', 1)] },
    { items: [{ index: 0, error: 'UNKNOWN' }, result('src', 1)] },
  ]) {
    f.workspaceListBatch.mockResolvedValueOnce(reply)
    const pending = ep.handle(f.batch())
    await f.cancel(ep, 'src')
    await expect.soft(pending).resolves.toHaveProperty('error.data.code', 'RESULT_INVALID')
  }
  const name = { name: '路'.repeat(1_048_576), kind: 'file' as const }
  const exact = { items: [{ index: 0, result: { ...listing(''), entries: [name] } }, result('src', 1)] }
  name.name += 'a'.repeat(4 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(exact)))
  expect(Buffer.byteLength(JSON.stringify(exact))).toBe(4 * 1024 * 1024)
  // This synthetic name is invalid independently of the byte ceiling.
  f.workspaceListBatch.mockResolvedValueOnce(exact)
  await expect(ep.handle(f.batch())).resolves.toHaveProperty('error.data.code', 'RESULT_INVALID')
  name.name += 'a'
  expect(JSON.stringify(exact).length).toBeLessThan(4 * 1024 * 1024)
  f.workspaceListBatch.mockResolvedValueOnce(exact)
  await expect(ep.handle(f.batch())).resolves.toHaveProperty('error.data.code', 'RESULT_TOO_LARGE')
  f.workspaceListBatch.mockResolvedValueOnce(valid)
  await expect(ep.handle(f.batch())).resolves.toHaveProperty('result', valid)
})

it('rechecks generation and shutdown before dispatching a registered batch', async () => {
  const f = fixture()
  const ep = f.connect()
  await ep.handle(initialize)
  const replacing = ep.handle(f.batch())
  f.state.generation++
  await expect(replacing).resolves.toMatchObject(denied)
  const shuttingDown = ep.handle(f.batch())
  ep.stopIntake()
  await expect(shuttingDown).resolves.toMatchObject(denied)
  expect(f.workspaceListBatch).not.toHaveBeenCalled()
})

it('enforces the aggregate deadline during Worker execution and through the transport handoff', async () => {
  vi.useFakeTimers()
  const f = fixture()
  const ep = f.connect()
  await ep.handle(initialize)
  const gate = step()
  f.workspaceListBatch.mockImplementationOnce(async () => {
    await gate.done
    return { items: [result('', 0), result('src', 1)] }
  })
  const pending = ep.handle(f.batch())
  try {
    await vi.advanceTimersByTimeAsync(30_000)
    await expect(pending).resolves.toMatchObject(deadline)
    expect(f.workspaceListBatch.mock.calls[0]?.[1].signal.aborted).toBe(true)
  } finally {
    gate.release()
  }
  const ready = await ep.handleForSend(f.batch())
  if (!ready) throw new Error('missing batch response')
  expect(ready).toHaveProperty('result.items.0.result.path', '')
  await vi.advanceTimersByTimeAsync(30_000)
  await expect(f.list(ep, 'root')).resolves.toHaveProperty('result.path', '')
  expect(ep.beforeSend(ready)).toMatchObject(deadline)
  ep.finishSend(ready, false)
  await expect(f.list(ep, 'root')).resolves.toHaveProperty('result.path', '')
})

it.each([
  'owner',
  'owner stamp',
  'generation',
  'session lifetime',
  'permission',
  'worker',
  'session binding',
] as const)('refuses an already-prepared batch when %s changes before handoff', async (change) => {
  const f = fixture()
  const ep = f.connect()
  await ep.handle(initialize)
  const ready = await ep.handleForSend(f.batch())
  if (!ready) throw new Error('missing batch response')
  expect(ready).toHaveProperty('result.items.0.result.path', '')
  let releasePermission: (() => void) | undefined
  switch (change) {
    case 'owner':
      f.ownership.withdraw(sessionId, principalId)
      break
    case 'owner stamp':
      f.state.ownerStamp = Symbol()
      break
    case 'generation':
      f.state.generation++
      break
    case 'session lifetime':
      f.state.admission = new AbortController()
      break
    case 'permission':
      releasePermission = reservePermissionTurn(sessionId, ep.conn)
      break
    case 'worker':
      f.worker.batch = Symbol()
      break
    case 'session binding':
      f.state.sessionAccess = Symbol()
      break
  }
  try {
    expect(ep.beforeSend(ready)).toMatchObject(denied)
    ep.finishSend(ready, false)
  } finally {
    releasePermission?.()
  }
})

it('cleans IDs after handoff, discard and Worker exceptions, and aborts outstanding work when closing', async () => {
  const f = fixture()
  const ep = f.connect()
  await ep.handle(initialize)
  f.workspaceListBatch.mockRejectedValueOnce(rpcError('CAPABILITY_DENIED'))
  await expect(ep.handle(f.batch())).resolves.toMatchObject(denied)
  for (const sent of [false, true]) {
    const reply = await ep.handleForSend(f.batch())
    if (!reply) throw new Error('missing batch response')
    expect(ep.beforeSend(reply)).toHaveProperty('result.items.0.result.path', '')
    ep.finishSend(reply, sent)
  }
  const ready = await ep.handleForSend(f.batch())
  if (!ready) throw new Error('missing batch response')
  const entered = step()
  const closingAccess = new Promise<Access>((resolve) => {
    f.workspaceListBatch.mockImplementationOnce(async (_input, access) => {
      resolve(access)
      await entered.done
      return { items: [result('src', 0)] }
    })
  })
  const pending = ep.handle(f.batch([{ path: 'src', requestId: 'unrelated-running' }]))
  const access = await Promise.race([closingAccess, pending.then(() => undefined)])
  try {
    expect(access?.signal.aborted).toBe(false)
    await ep.close()
    expect(access?.signal.aborted).toBe(true)
    expect(ep.beforeSend(ready)).toMatchObject(denied)
  } finally {
    entered.release()
  }
  await expect(pending).resolves.toHaveProperty('error')
})
