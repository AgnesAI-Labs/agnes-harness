import { DEFAULT_LIMITS } from '@agnes/daemon-foundation/local/attached'
import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { bindPermissionScope, reservePermissionTurn } from '@agnes/daemon-foundation/registry'
import { MemorySessionPrincipalOwnership } from '@agnes/daemon-foundation/storage/session-ownership'
import {
  META_KEY,
  rpcError,
  type SessionWorkspaceListBatchParams,
  type SessionWorkspaceListBatchResult,
  type SessionWorkspaceListResult,
} from '@agnes/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { registerAcp } from '../src/local/methods/acp.js'
import { type AgnesContext, registerAgnes } from '../src/local/methods/agnes.js'

const batchMethod = '_agnes/v1/session.workspace.listBatch'
const listMethod = 'session.workspace.list'
const cancelMethod = '_agnes/v1/session.read.cancel'
const sessionId = 'synthetic-workspace'
const principalId = 'local'
const initialize = { jsonrpc: '2.0' as const, id: 1, method: 'initialize', params: { protocolVersion: 1 } }
const pocket = ['result', 'agentCapabilities', '_meta', META_KEY]
const unavailable = { error: { data: { code: 'SESSION_WORKSPACE_LIST_BATCH_UNAVAILABLE' } } }
const denied = { error: { message: 'CAPABILITY_DENIED' } }
const invalid = { error: { message: 'INVALID_PARAMS' } }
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

function fixture() {
  const ownership = new MemorySessionPrincipalOwnership()
  ownership.bindNew(sessionId, principalId)
  ownership.activateNew(sessionId, principalId)
  const worker = {
    sessionReadCancellationBinding: Symbol('cancel'),
    sessionReadCancellationMethods: [listMethod],
    batch: Symbol('worker batch') as symbol | undefined,
    workspaceListBatchBinding: () => worker.batch,
  }
  const state = {
    worker,
    ownerStamp: Symbol('owner'),
    sessionAccess: Symbol('session batch') as symbol | undefined,
    admission: new AbortController(),
    generation: 1,
  }
  const workspaceListBatch = vi.fn(
    async ({ items }: { items: Items }, _access: Access): Promise<unknown> => ({
      items: items.map(({ path }, index) => result(path, index)),
    }),
  )
  const workspaceFiles = vi.fn(
    async (_operation: 'list' | 'read', path: string, _browse: boolean, _access?: { signal: AbortSignal }) =>
      listing(path),
  )
  const session = {
    sessionReadCancellationBinding: worker.sessionReadCancellationBinding,
    sessionReadCancellationMethods: [listMethod],
    workspaceListBatch,
    workspaceListBatchAccess: (binding: symbol) =>
      binding === worker.batch ? state.sessionAccess : undefined,
    workspaceFiles,
  }
  const permissionScope = {}
  const entry = () => ({ session, generation: state.generation, ac: state.admission })
  const clock = () => 0
  const cx = {
    auth: { config: { transport: 'unix' }, nonces: { consume: () => true }, clock },
    clock,
    host: {
      profile: { name: 'local-dev', presets: { default: 'standard', allowed: ['standard'] }, provider: {} },
    },
    registry: { get: entry, require: entry, permissionScope },
    workspaces: { admitsExtraRoots: false, sessionPath: () => undefined },
    limits: DEFAULT_LIMITS,
    agnesVersion: '0.0.0',
    sessionOwnership: ownership,
    readOwnerStamp: () => state.ownerStamp,
    sessionReadCancellationWorker: () => state.worker,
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
  ) => request(batchMethod, { sessionId, items })
  const connect = (principal = principalId) => {
    const ep = new LocalEndpoint({ clock, principalId: principal })
    fixtures.push(() => ep.close())
    bindPermissionScope(ep.conn, permissionScope)
    registerAcp(ep, cx, new Map(), new Map())
    registerAgnes(ep, cx, new Map(), new Map())
    return ep
  }
  return {
    batch,
    connect,
    ownership,
    request,
    state,
    worker,
    workspaceFiles,
    workspaceListBatch,
    cancel: (ep: LocalEndpoint, requestId: string) =>
      ep.handle(request(cancelMethod, { sessionId, requestId })),
    list: (ep: LocalEndpoint, requestId: string) =>
      ep.handle(
        request(
          `_agnes/v1/${listMethod}`,
          { sessionId, path: '' },
          { [META_KEY]: { readRequestId: requestId } },
        ),
      ),
  }
}

it('negotiates the batch independently and admits only the current Worker and session binding', async () => {
  const f = fixture()
  const legacy = f.connect()
  const offeredBinding = f.worker.batch
  f.worker.batch = undefined
  const legacyInit = await legacy.handle(initialize)
  expect(legacyInit).toHaveProperty([...pocket, 'sessionReadCancellation'], [listMethod])
  expect(legacyInit).not.toHaveProperty([...pocket, 'workspaceListBatch'])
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
