/** @vitest-environment happy-dom */
import { META_KEY, type SessionWorkspaceListResult } from '@agnes/protocol'
import { type InitializeInfo, type Session, TransportClosed, Unsupported } from '@agnes/sdk/browser'
import { expect, it, vi } from 'vitest'
import { composerReferences } from '../src/composer-references.js'

const folder = (id: string) => ({ source: 'folder', id, label: id })
const file = (id: string) => ({ source: 'file', id, label: id })
const other = { source: 'session', id: 'prior', label: 'Previous session' }
const initializeInfo = (flag?: unknown): InitializeInfo => ({
  agnesVersion: '0.0.0',
  capabilities: flag === undefined ? {} : { _meta: { [META_KEY]: { sessionReferenceFolders: flag } } },
})
const listing: SessionWorkspaceListResult = {
  entries: [],
  path: '',
  truncated: false,
  revision: 'test',
  observedAt: '2026-01-01T00:00:00Z',
  gitStatus: 'unavailable',
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function fixture() {
  const initialize = vi.fn<Session['client']['initialize']>().mockResolvedValue(initializeInfo(true))
  const searchReferences = vi.fn<Session['searchReferences']>().mockResolvedValue({
    items: [file('note.txt'), other],
    truncated: false,
    folders: { paths: [], truncated: false },
  })
  const workspaceBrowse = vi.fn<Session['workspaceBrowse']>().mockResolvedValue(listing)
  const session = { client: { initialize }, searchReferences, workspaceBrowse } as unknown as Session
  const adapter = composerReferences(async () => session, vi.fn())
  return { adapter, initialize, searchReferences, workspaceBrowse }
}

it('opts in once and puts folders first within the 40-result Web limit', async () => {
  const { adapter, searchReferences, workspaceBrowse } = fixture()
  const paths = Array.from({ length: 25 }, (_, index) => `dir-${index}`)
  const files = Array.from({ length: 20 }, (_, index) => file(`file-${index}.txt`))
  searchReferences.mockResolvedValue({
    items: [...files, other],
    truncated: false,
    folders: { paths: ['bad\u2028dir', ...paths, 'bad\u007fdir'], truncated: false },
  })

  await expect(adapter.search('')).resolves.toEqual({
    items: [...paths.map(folder), ...files.slice(0, 15)],
    truncated: true,
  })
  expect(searchReferences.mock.calls).toEqual([
    ['', { includeFolders: true, signal: expect.any(AbortSignal) }],
  ])
  expect(workspaceBrowse).not.toHaveBeenCalled()
})

it.each([
  [true, false],
  [false, true],
  [false, false],
])('keeps each truncation flag and the other providers (%s, %s)', async (truncated, foldersTruncated) => {
  const { adapter, searchReferences } = fixture()
  searchReferences.mockResolvedValue({
    items: [file('docs/note.txt'), other],
    truncated,
    folders: { paths: ['docs/chapter'], truncated: foldersTruncated },
  })
  await expect(adapter.search('docs/')).resolves.toEqual({
    items: [folder('docs/chapter'), file('docs/note.txt'), other],
    truncated: truncated || foldersTruncated,
  })
})

it('renegotiates across searches and preserves legacy filtering for the same quoted path', async () => {
  const { adapter, initialize, searchReferences, workspaceBrowse } = fixture()
  const query = 'file "project notes/DiR"'
  const path = 'project notes'
  const items = [file(`${path}/dir.txt`), other]
  const expected = { items: [folder(`${path}/Dir-1`), ...items], truncated: true }
  initialize.mockResolvedValueOnce(initializeInfo(true)).mockResolvedValueOnce(initializeInfo())
  initialize.mockResolvedValueOnce(initializeInfo('true'))
  searchReferences.mockResolvedValue({ items, truncated: false })
  searchReferences.mockResolvedValueOnce({
    items,
    truncated: false,
    folders: { paths: [`${path}/Dir-1`], truncated: true },
  })
  workspaceBrowse.mockResolvedValue({
    ...listing,
    path,
    entries: [
      { name: 'Dir-1', kind: 'directory' },
      { name: 'Dir-2.txt', kind: 'file' },
      { name: 'other', kind: 'directory' },
      { name: 'Dir-\u0001', kind: 'directory' },
    ],
    truncated: true,
  })

  await expect(adapter.search(query)).resolves.toEqual(expected)
  await expect(adapter.search(query)).resolves.toEqual(expected)
  await expect(adapter.search(query)).resolves.toEqual(expected)
  expect(searchReferences.mock.calls).toEqual([
    [query, { includeFolders: true, signal: expect.any(AbortSignal) }],
    [query, { signal: expect.any(AbortSignal) }],
    [query, { signal: expect.any(AbortSignal) }],
  ])
  expect(workspaceBrowse.mock.calls).toEqual([
    [path, { signal: searchReferences.mock.calls[1]?.[1]?.signal }],
    [path, { signal: searchReferences.mock.calls[2]?.[1]?.signal }],
  ])
})

it.each(['session docs/', 'note', 'file note'])('passes through the non-browse query %j', async (query) => {
  const { adapter, initialize, searchReferences, workspaceBrowse } = fixture()
  const result = { items: [other], truncated: false }
  searchReferences.mockResolvedValue(result)
  await expect(adapter.search(query)).resolves.toEqual(result)
  expect(searchReferences.mock.calls).toEqual([[query, { signal: expect.any(AbortSignal) }]])
  expect(initialize).not.toHaveBeenCalled()
  expect(workspaceBrowse).not.toHaveBeenCalled()
})

it('surfaces failed initialization and can negotiate a subsequent search', async () => {
  const { adapter, initialize, searchReferences, workspaceBrowse } = fixture()
  const failure = new TransportClosed({ reason: 'closed' })
  initialize.mockRejectedValueOnce(failure)

  await expect(adapter.search('file')).rejects.toBe(failure)
  expect(searchReferences).not.toHaveBeenCalled()
  expect(workspaceBrowse).not.toHaveBeenCalled()
  await expect(adapter.search('file')).resolves.toEqual({
    items: [file('note.txt'), other],
    truncated: false,
  })
})

it.each([
  new Unsupported('Session reference folders'),
  new Error('Reference search denied'),
  new TransportClosed({ reason: 'closed' }),
])('surfaces a negotiated search failure without retrying (%s)', async (failure) => {
  const { adapter, searchReferences, workspaceBrowse } = fixture()
  searchReferences.mockRejectedValueOnce(failure)
  await expect(adapter.search('docs/')).rejects.toBe(failure)
  expect(searchReferences.mock.calls).toEqual([
    ['docs/', { includeFolders: true, signal: expect.any(AbortSignal) }],
  ])
  expect(workspaceBrowse).not.toHaveBeenCalled()
})

it('rejects a negotiated reply missing folders without returning its file items', async () => {
  const { adapter, searchReferences, workspaceBrowse } = fixture()
  searchReferences.mockResolvedValueOnce({ items: [file('note.txt')], truncated: false })
  await expect(adapter.search('docs/')).rejects.toThrow(/missing folders/i)
  expect(searchReferences).toHaveBeenCalledTimes(1)
  expect(workspaceBrowse).not.toHaveBeenCalled()
})

it('surfaces a legacy directory failure without returning its file items', async () => {
  const { adapter, initialize, workspaceBrowse } = fixture()
  const failure = new Error('Workspace browse denied')
  initialize.mockResolvedValueOnce(initializeInfo())
  workspaceBrowse.mockRejectedValueOnce(failure)
  await expect(adapter.search('docs/')).rejects.toBe(failure)
})

it('cancels while initialization is pending without dispatching a search when it settles', async () => {
  const { adapter, initialize, searchReferences, workspaceBrowse } = fixture()
  const handshake = deferred<InitializeInfo>()
  initialize.mockReturnValueOnce(handshake.promise)
  const pending = adapter.search('docs/')
  // Let the adapter obtain the session and start waiting on the shared initialization.
  await vi.waitFor(() => expect(initialize).toHaveBeenCalledOnce(), { timeout: 250 })
  const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  adapter.cancelSearch()
  await rejected
  handshake.resolve(initializeInfo(true))
  await handshake.promise
  expect(searchReferences).not.toHaveBeenCalled()
  expect(workspaceBrowse).not.toHaveBeenCalled()
})

it('discards a late negotiated result after cancellation', async () => {
  const { adapter, searchReferences, workspaceBrowse } = fixture()
  const reply = deferred<Awaited<ReturnType<Session['searchReferences']>>>()
  searchReferences.mockReturnValueOnce(reply.promise)
  const pending = adapter.search('docs/')
  await vi.waitFor(() => expect(searchReferences).toHaveBeenCalledOnce())
  adapter.cancelSearch()
  expect(searchReferences.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  reply.resolve({ items: [other], truncated: false, folders: { paths: ['docs/old'], truncated: false } })
  await expect(pending).rejects.toThrow()
  expect(workspaceBrowse).not.toHaveBeenCalled()
})
