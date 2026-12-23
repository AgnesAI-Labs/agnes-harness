import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { HostSession } from '@agnes/host'
import { type ContentBlock, rpcError } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { negotiateReferenceFolders, resolvePromptReferences } from '../src/local/references.js'
import { registerWorkspaceFiles } from '../src/local/workspace-files.js'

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
    registerWorkspaceFiles(ep, { registry: { require: () => ({ session }) } }, (_method, sessionId) => {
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
    registerWorkspaceFiles(
      ep,
      {
        registry: { require: () => ({ session: session as unknown as HostSession }) },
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
