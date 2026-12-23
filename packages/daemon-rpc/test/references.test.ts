import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { JsonRpcRequest } from '@agnes/daemon-foundation/rpc'
import type { HostSession } from '@agnes/host'
import { type ContentBlock, META_KEY, rpcError } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { registerAcp } from '../src/local/methods/acp.js'
import { type AgnesContext, registerAgnes } from '../src/local/methods/agnes.js'
import { negotiateReferenceFolders, resolvePromptReferences } from '../src/local/references.js'
import { registerWorkspaceFiles } from '../src/local/workspace-files.js'

const browseMethod = '_agnes/v1/session.workspace.browse'
const cancelReadMethod = '_agnes/v1/session.read.cancel'
const unavailableRead = {
  error: { message: 'SEMANTIC_REJECTED', data: { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' } },
}
const cancelledRead = {
  error: { message: 'SEMANTIC_REJECTED', data: { code: 'SESSION_READ_CANCELLED' } },
}
const deniedRead = { error: { message: 'CAPABILITY_DENIED' } }
const capability = ['result', 'agentCapabilities', '_meta', META_KEY, 'sessionReadCancellation']
const listing = (path: string) => ({
  path,
  observedAt: '2026-09-18T00:00:00.000Z',
  revision: 'synthetic',
  gitStatus: 'unavailable',
  truncated: false,
  entries: [],
})

function workspaceBrowseRpc() {
  const connectors: LocalEndpoint[] = []
  const work = new Map<
    string,
    { signal: AbortSignal; complete: () => void; reject: (error: unknown) => void }
  >()
  const worker = { binding: undefined as symbol | undefined }
  const owned = new Map<string, string>()
  const sessions = new Map<string, { session: HostSession }>()
  const remote = (sessionId: string, binding: symbol | undefined) => {
    const result = {
      sessionReadCancellationBinding: binding,
      workspaceFiles: vi.fn(
        (
          _operation: string,
          path: string,
          _browse: boolean,
          cancel?: { signal: AbortSignal; binding: symbol },
        ) => {
          if (!cancel) return Promise.resolve(listing(path))
          if (cancel.binding !== binding) throw new Error('Browse used a different worker binding')
          const key = JSON.stringify([sessionId, path])
          const signal = cancel.signal
          let abort: () => void
          return new Promise((resolve, reject) => {
            abort = () => reject(signal.reason)
            signal.addEventListener('abort', abort, { once: true })
            work.set(key, { signal, complete: () => resolve(listing(path)), reject })
          }).finally(() => {
            signal.removeEventListener('abort', abort)
            work.delete(key)
          })
        },
      ),
    }
    sessions.set(sessionId, { session: result as unknown as HostSession })
    return result
  }
  let nextId = 0
  const rpc = (ep: LocalEndpoint, method: string, params: object = {}, metadata?: JsonRpcRequest['_meta']) =>
    ep.handle({ jsonrpc: '2.0', id: ++nextId, method, params, ...(metadata ? { _meta: metadata } : {}) })
  const connect = (principalId = 'owner') => {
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
      sessionReadCancellationBinding: () => worker.binding,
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
    owned,
    remote,
    connect,
    initialize: (ep: LocalEndpoint) =>
      rpc(ep, 'initialize', { protocolVersion: 1, _meta: { [META_KEY]: { clientId: 'same-label' } } }),
    browse: (ep: LocalEndpoint, sessionId: string, path: string, metadata?: JsonRpcRequest['_meta']) =>
      rpc(ep, browseMethod, { sessionId, path }, metadata),
    read: (ep: LocalEndpoint, sessionId: string, path: string, requestId: string) =>
      rpc(ep, browseMethod, { sessionId, path }, { [META_KEY]: { readRequestId: requestId } }),
    list: (ep: LocalEndpoint) => rpc(ep, '_agnes/v1/apis.list'),
    cancel: (ep: LocalEndpoint, sessionId: string, requestId: string) =>
      rpc(ep, cancelReadMethod, { sessionId, requestId }),
    pending: (sessionId: string, path: string) => {
      const request = work.get(JSON.stringify([sessionId, path]))
      if (!request) throw new Error(`No in-flight browse for ${sessionId} ${path}`)
      return request
    },
    work,
    close: () => Promise.all(connectors.map((ep) => ep.close())),
  }
}

it('negotiates browse cancellation on the admitted worker at initialize and preserves ordinary browse', async () => {
  const f = workspaceBrowseRpc()
  const old = f.connect()
  try {
    f.owned.set('one', 'owner')
    expect(await f.initialize(old)).not.toHaveProperty(capability)
    const binding = Symbol()
    f.worker.binding = binding
    const remote = f.remote('one', binding)
    const current = f.connect()
    expect.soft(await f.initialize(current)).toHaveProperty(capability, ['session.workspace.browse'])
    const family = (reply: unknown) =>
      (reply as { result: { families: Array<{ name: string; methods: string[] }> } }).result.families.find(
        ({ name }) => name === 'session',
      )?.methods
    expect.soft(family(await f.list(current))).toContain(cancelReadMethod)
    expect.soft(family(await f.list(old))).not.toContain(cancelReadMethod)
    await expect.soft(f.read(old, 'one', 'old', 'id')).resolves.toMatchObject(unavailableRead)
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
    expect.soft(family(await f.list(current))).not.toContain(cancelReadMethod)
    expect.soft(nextRemote.workspaceFiles).not.toHaveBeenCalled()
    const next = f.connect()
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

it('cancels only the matching browse while A to B to A, other sessions and connections overlap', async () => {
  const f = workspaceBrowseRpc()
  const first = f.connect()
  const second = f.connect()
  const stranger = f.connect('stranger')
  try {
    const binding = Symbol()
    f.worker.binding = binding
    for (const id of ['one', 'two', 'one\0r']) {
      f.owned.set(id, 'owner')
      f.remote(id, binding)
    }
    for (const ep of [first, second, stranger])
      expect.soft(await f.initialize(ep)).toHaveProperty(capability, ['session.workspace.browse'])
    const a1 = f.read(first, 'one', 'a', 'r\0id')
    const a2 = f.read(second, 'one', 'other-connection', 'r\0id')
    const other = f.read(first, 'two', 'other-session', 'r\0id')
    const separator = f.read(first, 'one\0r', 'separator', 'id')
    await expect.soft(f.cancel(stranger, 'one', 'r\0id')).resolves.toMatchObject(deniedRead)
    await expect.soft(f.read(stranger, 'one', 'denied', 'id')).resolves.toMatchObject(deniedRead)
    await expect.soft(f.read(first, 'one', 'duplicate', 'r\0id')).resolves.toMatchObject({
      error: { message: 'INVALID_PARAMS' },
    })
    await expect.soft(f.cancel(second, 'one', 'absent')).resolves.toHaveProperty('result', {})
    const b = f.read(first, 'one', 'b', 'b')
    const original = f.pending('one', 'a')
    const cancellations = [f.cancel(first, 'one', 'r\0id'), f.cancel(first, 'one', 'r\0id')]
    for (const result of cancellations) await expect.soft(result).resolves.toHaveProperty('result', {})
    expect(original.signal.aborted).toBe(true)
    await expect(a1).resolves.toMatchObject(cancelledRead)
    const a3 = f.read(first, 'one', 'a', 'a3')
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
    for (const reply of [a2, other, separator, a3]) await expect(reply).resolves.toHaveProperty('result')
    expect(f.work.size).toBe(0)
  } finally {
    await f.close()
  }
})

it('drops late browse results after cancellation, owner revocation, session replacement and disconnect', async () => {
  const f = workspaceBrowseRpc()
  const first = f.connect()
  try {
    const binding = Symbol()
    f.worker.binding = binding
    f.remote('one', binding)
    f.owned.set('one', 'owner')
    await f.initialize(first)
    const revoked = f.read(first, 'one', 'revoked', 'id')
    const revokedWork = f.pending('one', 'revoked')
    f.owned.set('one', 'new-owner')
    await expect(f.cancel(first, 'one', 'id')).resolves.toMatchObject(deniedRead)
    expect(revokedWork.signal.aborted).toBe(false)
    revokedWork.complete()
    await expect(revoked).resolves.toMatchObject(deniedRead)

    f.owned.set('one', 'owner')
    const replaced = f.read(first, 'one', 'replaced', 'id')
    const replacedWork = f.pending('one', 'replaced')
    f.remote('one', binding)
    await expect(f.cancel(first, 'one', 'id')).resolves.toHaveProperty('result', {})
    expect(replacedWork.signal.aborted).toBe(false)
    replacedWork.complete()
    await expect(replaced).resolves.toMatchObject(deniedRead)

    const rejected = f.read(first, 'one', 'worker-refusal', 'id')
    f.pending('one', 'worker-refusal').reject(rpcError('SEMANTIC_REJECTED', { code: 'WORKER_REFUSED' }))
    await expect(rejected).resolves.toMatchObject({ error: { data: { code: 'WORKER_REFUSED' } } })
    const racing = f.read(first, 'one', 'racing', 'id')
    f.pending('one', 'racing').complete()
    await expect(f.cancel(first, 'one', 'id')).resolves.toHaveProperty('result', {})
    await expect(racing).resolves.toMatchObject(cancelledRead)

    const sent = f.read(first, 'one', 'in-flight-result', 'id')
    f.pending('one', 'in-flight-result').complete()
    const reply = await sent
    if (!reply) throw new Error('Expected browse reply')
    expect(reply).toHaveProperty('result')
    f.owned.set('one', 'new-owner')
    expect(first.beforeSend(reply)).toMatchObject(deniedRead)
    f.owned.set('one', 'owner')
    f.worker.binding = Symbol()
    expect(first.beforeSend(reply)).toMatchObject(deniedRead)
    f.worker.binding = binding

    const disconnected = f.read(first, 'one', 'disconnected', 'id')
    const disconnectedWork = f.pending('one', 'disconnected')
    const reconnected = f.connect()
    await f.initialize(reconnected)
    const fresh = f.read(reconnected, 'one', 'reconnected', 'id')
    await first.close()
    expect(disconnectedWork.signal.aborted).toBe(true)
    await expect(disconnected).resolves.toHaveProperty('error')
    const freshWork = f.pending('one', 'reconnected')
    expect(freshWork.signal.aborted).toBe(false)
    freshWork.complete()
    await expect(fresh).resolves.toHaveProperty('result', listing('reconnected'))
    expect(f.work.size).toBe(0)
  } finally {
    await f.close()
  }
})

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
  const ep = new LocalEndpoint({ clock: () => 0, principalId: 'tester' })
  ep.conn.initialized = true
  ep.conn.authKind = 'local'
  ep.conn.credentialKind = 'local'
  const binding = Symbol()
  negotiateReferenceFolders(ep.conn, binding)
  const signals = new Map<string, AbortSignal>()
  const replies = new Map<string, (value: unknown) => void>()
  const listings: Array<{ operation: string; path: string; browse: boolean }> = []
  const session = (id: string) =>
    ({
      referenceFoldersBinding: binding,
      references: (_operation: string, _query: unknown, signal: AbortSignal) => {
        signals.set(id, signal)
        return new Promise((resolve) => replies.set(id, resolve))
      },
      workspaceFiles: (operation: string, path: string, browse: boolean) => {
        listings.push({ operation, path, browse })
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
    ['two', session('two')],
  ])
  registerWorkspaceFiles(
    ep,
    {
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
    () => {},
  )
  const request = (id: number, method: string, params: unknown) => ({
    jsonrpc: '2.0' as const,
    id,
    method,
    params,
  })
  const one = ep.handle(
    request(1, '_agnes/v1/session.references.searchCancelable', {
      sessionId: 'one',
      query: '',
      includeFolders: true,
      requestId: 'same',
    }),
  )
  const two = ep.handle(
    request(2, '_agnes/v1/session.references.searchCancelable', {
      sessionId: 'two',
      query: 'x',
      requestId: 'same',
    }),
  )
  await vi.waitFor(() => expect(signals.size).toBe(2))
  const cancelParams = { sessionId: 'one', requestId: 'same' }
  const cancelRead = (id: number, params: unknown) =>
    ep.handle(request(id, '_agnes/v1/session.read.cancel', params))
  await expect(cancelRead(3, cancelParams)).resolves.toMatchObject({
    error: { message: 'SEMANTIC_REJECTED', data: { code: 'SESSION_READ_CANCELLATION_UNAVAILABLE' } },
  })
  await expect(cancelRead(4, { ...cancelParams, requestId: 'r'.repeat(129) })).resolves.toMatchObject({
    error: { message: 'INVALID_PARAMS' },
  })
  await expect(cancelRead(5, { ...cancelParams, runId: 'same' })).resolves.toMatchObject({
    error: { message: 'INVALID_PARAMS' },
  })
  expect(signals.get('one')?.aborted).toBe(false)
  expect(signals.get('two')?.aborted).toBe(false)
  expect(listings).toEqual([])
  await expect(
    ep.handle(request(6, '_agnes/v1/session.references.cancel', cancelParams)),
  ).resolves.toHaveProperty('result', {})
  expect(signals.get('one')?.aborted).toBe(true)
  expect(signals.get('two')?.aborted).toBe(false)
  replies.get('one')?.({
    items: [],
    truncated: false,
    folders: { paths: ['never-returned'], truncated: false },
  })
  replies.get('two')?.({ items: [], truncated: false })
  await expect(one).resolves.toHaveProperty('error')
  await expect(two).resolves.toHaveProperty('result', { items: [], truncated: false })
  await expect(
    ep.handle(request(7, '_agnes/v1/session.workspace.browse', { sessionId: 'one', path: 'src' })),
  ).resolves.toMatchObject({ result: { path: 'src', revision: 'test', entries: [] } })
  await expect(
    ep.handle(request(8, '_agnes/v1/session.workspace.list', { sessionId: 'one', path: 'src' })),
  ).resolves.toMatchObject({ result: { path: 'src', revision: 'test', entries: [] } })
  expect(listings).toEqual([
    { operation: 'list', path: 'src', browse: true },
    { operation: 'list', path: 'src', browse: false },
  ])

  const disconnected = ep.handle(
    request(9, '_agnes/v1/session.references.search', { sessionId: 'two', query: '', includeFolders: true }),
  )
  await ep.close()
  expect(signals.get('two')?.aborted).toBe(true)
  replies.get('two')?.({
    items: [],
    truncated: false,
    folders: { paths: ['never-returned'], truncated: false },
  })
  await expect(disconnected).resolves.toHaveProperty('error')
})
