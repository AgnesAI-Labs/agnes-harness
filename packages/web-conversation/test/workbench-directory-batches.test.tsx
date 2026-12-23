/** @vitest-environment happy-dom */
import { rpcError, type SessionWorkspaceListResult } from '@agnes/protocol'
import { pluginSession } from '@agnes/web-client'
import { expect, it } from 'vitest'
import { workbenchSessionView } from '../src/workbench/file-read-scope.js'
import { act } from './workbench-act.js'
import {
  batchMethod,
  createDirectoryBatchFixture,
  deferred,
  directory,
  type Item,
  listing,
  listMethod,
  refresh,
  response,
  row,
} from './workbench-directory-batches-fixture.js'

const { endpoint, show, query, click, unmount } = createDirectoryBatchFixture()
const error = '.workbench-files > .agnes-settings-state[data-tone="error"]'

it.each([
  ['legacy', {}],
  ['batch flag only', { batch: true }],
  ['list cancellation only', { listCancellation: true }],
] as const)('uses single reads when the current endpoint offers %s', async (_name, offer) => {
  const { session, calls } = await endpoint(offer)
  await show(workbenchSessionView(session))
  expect(query(row('src'))).not.toBeNull()
  await click(row('src'))
  expect(query(row('src/visible.ts'))).not.toBeNull()
  expect(calls.map(({ method, items }) => [method, items.map(({ path }) => path)])).toEqual([
    [listMethod, ['']],
    [listMethod, ['src']],
  ])
})

it('uses the first ordinary attach grant on the initial workbench tree and expansions', async () => {
  const { session, calls, attaches } = await endpoint({ onAttach: true })
  await show(workbenchSessionView(session))
  expect(query(row('src'))).not.toBeNull()
  await click(row('src'))
  expect(query(row('src/visible.ts'))).not.toBeNull()
  expect(attaches).toEqual([{ sessionId: 's', filter: { acpUpdates: false }, workspaceReadOnAttach: true }])
  expect(calls.map(({ method, items }) => [method, items.map(({ path }) => path)])).toEqual([
    [batchMethod, ['']],
    [batchMethod, ['src']],
  ])
})

it('uses only the bound workbench view and sends a lone expansion immediately', async () => {
  const { session, calls } = await endpoint()
  const pluginView = pluginSession(session)
  const beforeBinding = pluginSession(pluginView)
  await show(beforeBinding)
  expect(calls.map(({ method }) => method)).toEqual([listMethod])
  expect('workspaceListBatch' in pluginView).toBe(false)
  await show(workbenchSessionView(session))
  await click(row('src'))
  expect(query(row('src/visible.ts'))).not.toBeNull()
  expect(calls.slice(1).map(({ method, items }) => [method, items.map(({ path }) => path)])).toEqual([
    [batchMethod, ['']],
    [batchMethod, ['src']],
  ])
})

it('publishes a refreshed root independently of a slow branch, cancelling only the hidden descendant', async () => {
  const source = await endpoint()
  const { session, calls, cancellations } = source
  const view = workbenchSessionView(session)
  const parent = listing('src', [directory('nested')])
  const child = listing('src/nested', [{ name: 'secret.ts', kind: 'file' }])
  const sibling = listing('docs', [{ name: 'ok.ts', kind: 'file' }])
  source.setLists((path) => {
    if (!path) return listing('', [directory('src'), directory('docs')])
    return [parent, child, sibling].find((result) => result.path === path) ?? listing(path)
  })
  await show(view)
  await click(row('src'))
  await click(row('src/nested'))
  await click(row('docs'))
  expect(query(row('src/nested/secret.ts'))).not.toBeNull()
  const before = calls.length
  const slow = deferred<unknown>()
  source.setBatchReply(async (items) =>
    items[0]?.path === '' ? response(items, () => listing('', [directory('docs')])) : slow.promise,
  )
  await click(refresh)
  const refreshed = calls.slice(before)
  expect(refreshed.map(({ items }) => items.map(({ path }) => path))).toEqual([
    [''],
    ['src', 'src/nested', 'docs'],
  ])
  expect(query(row('docs'))).not.toBeNull()
  expect(query(row('src'))).toBeNull()
  const branch = refreshed[1]?.items ?? []
  expect(cancellations.map(({ requestId }) => requestId)).toEqual(
    branch.slice(0, 2).map((item) => item.requestId),
  )
  await act(async () =>
    slow.resolve(response(branch, (path) => (path === 'docs' ? sibling : path === 'src' ? parent : child))),
  )
  expect(query(row('src/nested/secret.ts'))).toBeNull()
  expect(query(row('docs/ok.ts'))).not.toBeNull()
  expect(query(error)).toBeNull()
})

it('discards a late legacy descendant when a truncated parent omits its name', async () => {
  const source = await endpoint({})
  const view = workbenchSessionView(source.session)
  source.setLists((path) =>
    path === ''
      ? listing('', [directory('src')])
      : path === 'src'
        ? listing('src', [directory('nested')])
        : listing(path),
  )
  await show(view, { selection: 'src/nested' })
  expect(query(row('src/nested'))).not.toBeNull()
  const slow = deferred<SessionWorkspaceListResult>()
  source.setListReply(async (path) => {
    if (!path) return listing('', [directory('src')])
    if (path === 'src') return { ...listing('src', [directory('renamed')]), truncated: true }
    return slow.promise
  })
  await click(refresh)
  expect(query(row('src/renamed'))).not.toBeNull()
  expect(query(row('src/nested'))).toBeNull()
  expect(query(refresh)?.getAttribute('aria-busy')).toBe('false')
  await act(async () => slow.resolve(listing('src/nested', [{ name: 'secret.ts', kind: 'file' }])))
  const before = source.calls.length
  await click(refresh)
  expect(source.calls.slice(before).flatMap(({ items }) => items.map(({ path }) => path))).toEqual([
    '',
    'src',
  ])
  expect(query(row('src/nested/secret.ts'))).toBeNull()
})

it.each([
  { before: 'warm', after: 'legacy' },
  { before: 'legacy', after: 'warm' },
  { before: 'cold', after: 'legacy' },
  { before: 'legacy', after: 'cold' },
] as const)(
  'renegotiates on the same workbench view after reconnect from $before to $after',
  async ({ before, after }) => {
    const offer = (kind: 'warm' | 'cold' | 'legacy') =>
      kind === 'cold' ? { onAttach: true } : kind === 'warm' ? { batch: true, listCancellation: true } : {}
    const source = await endpoint(offer(before))
    const { session, calls, cancellations } = source
    const view = workbenchSessionView(session)
    await show(view)
    await click(row('src'))
    const delay = deferred<unknown>()
    const legacyDelay = deferred<SessionWorkspaceListResult>()
    source.setBatchReply(async () => delay.promise)
    source.setListReply(async () => legacyDelay.promise)
    await click(refresh)
    const oldCalls = calls.length
    const oldRoot = calls[oldCalls - 2]?.items ?? []
    expect(query(row('src'))).toBeNull()

    source.setOffer(offer(after))
    source.setListReply(async (path) => listing(path, [directory('new-root'), directory('src')]))
    source.setBatchReply(async (items) =>
      response(items, (path) => listing(path, [directory('new-root'), directory('src')])),
    )
    const restored = deferred<void>()
    const off = session.client.on('reconnected', () => restored.resolve())
    await act(async () => {
      source.drop()
      await restored.promise
    })
    off()
    expect(session.generation).toBe(1)
    expect(source.attaches.map((attach) => attach.workspaceReadOnAttach)).toEqual([
      before === 'cold' ? true : undefined,
      after === 'cold' ? true : undefined,
    ])
    expect(query(row('new-root'))).not.toBeNull()
    expect(calls.slice(oldCalls).map(({ method }) => method)).toEqual(
      after === 'legacy' ? [listMethod, listMethod] : [batchMethod, batchMethod],
    )
    await act(async () => {
      delay.resolve(response(oldRoot, (path) => listing(path, [directory('retired')])))
      legacyDelay.resolve(listing('', [directory('retired')]))
    })
    expect(query(row('retired'))).toBeNull()
    expect(cancellations).toEqual([])
  },
)

it('rejects a denied parent, quarantines its same-batch descendants and recovers that branch on retry', async () => {
  const source = await endpoint()
  const view = workbenchSessionView(source.session)
  const lists = (path: string) => {
    if (!path) return listing(path, [directory('src'), directory('docs')])
    if (path === 'src') return listing(path, [directory('nested')])
    return listing(path, [{ name: 'entry.ts', kind: 'file' }])
  }
  source.setLists(lists)
  await show(view, { selection: 'src/nested' })
  await click(row('docs'))
  expect(query(row('src/nested/entry.ts'))).not.toBeNull()
  source.setBatchReply(async (items) => ({
    items: response(items, lists).items.map((item) =>
      'result' in item && item.result.path === 'src'
        ? { index: item.index, error: 'WORKSPACE_PATH_DENIED' }
        : item,
    ),
  }))
  await click(refresh)
  expect(query(row('src/nested'))).toBeNull()
  expect(query(row('docs/entry.ts'))).not.toBeNull()
  expect(query(error)).not.toBeNull()
  const before = source.calls.length
  source.setBatchReply(async (items) => response(items, lists))
  await click(`${error} button`)
  expect(source.calls.slice(before)).toMatchObject([{ method: batchMethod, items: [{ path: 'src' }] }])
  expect(query(error)).toBeNull()
  expect(query(row('src/nested'))?.getAttribute('aria-expanded')).toBe('false')
  expect(query(row('src/nested/entry.ts'))).toBeNull()
})

it.each(['wrong index', 'wrong path', 'refused', 'oversized'] as const)(
  'shows an error for batch failure %s and supports explicit retry',
  async (failure) => {
    const source = await endpoint()
    const view = workbenchSessionView(source.session)
    await show(view)
    const oversized = Array.from({ length: 500 }, () => directory('界'.repeat(3000)))
    const oversizedReply = response([{ path: 'src', requestId: 'sample' }], () => listing('src', oversized))
    if (failure === 'oversized') {
      expect(new TextEncoder().encode(JSON.stringify(oversizedReply)).byteLength).toBeGreaterThan(
        4 * 1024 * 1024,
      )
    }
    source.setBatchReply(async (items) => {
      if (failure === 'refused') throw rpcError('METHOD_NOT_FOUND')
      if (failure === 'wrong index') return { items: [{ index: 1, result: listing('src') }] }
      if (failure === 'wrong path') return response(items, () => listing('docs', [directory('stale')]))
      return oversizedReply
    })
    await click(row('src'))
    expect(query(error)).not.toBeNull()
    expect(query(row('src/stale'))).toBeNull()
    expect(source.calls.map(({ method }) => method)).toEqual([batchMethod, batchMethod])
    source.setBatchReply(async (items) => response(items, (path) => listing(path, [directory('restored')])))
    await click(`${error} button`)
    expect(query(error)).toBeNull()
    expect(query(row('src/restored'))).not.toBeNull()
    expect(source.calls.map(({ method }) => method)).toEqual([batchMethod, batchMethod, batchMethod])
  },
)

it('drops all visible directory data when a refresh batch loses workspace authority', async () => {
  const source = await endpoint()
  const view = workbenchSessionView(source.session)
  await show(view)
  await click(row('src'))
  expect(query(row('src/visible.ts'))).not.toBeNull()
  const root = deferred<unknown>()
  source.setBatchReply(async ([item]) => {
    if (item?.path === '') return root.promise
    throw rpcError('SEMANTIC_REJECTED', { code: 'WORKSPACE_PATH_DENIED' })
  })
  await click(refresh)
  const rootRequest = source.calls.at(-2)?.items[0]
  expect(source.cancellations).toEqual([{ sessionId: 's', requestId: rootRequest?.requestId }])
  expect(query(row('src'))).toBeNull()
  expect(query(error)).not.toBeNull()
  await act(async () =>
    root.resolve(response(rootRequest ? [rootRequest] : [], () => listing('', [directory('stale')]))),
  )
  expect(query(row('stale'))).toBeNull()
  expect(source.calls.every(({ method }) => method === batchMethod)).toBe(true)
})

it('cancels retired items before re-expanding and never cancels a separate single read', async () => {
  const source = await endpoint()
  const view = workbenchSessionView(source.session)
  await show(view)
  const independent = deferred<SessionWorkspaceListResult>()
  source.setListReply(async () => independent.promise)
  const separate = source.session.workspaceList('outside')
  const held: { items: Item[]; reply: ReturnType<typeof deferred<unknown>> }[] = []
  source.setBatchReply((items) => {
    const reply = deferred<unknown>()
    held.push({ items, reply })
    return reply.promise
  })
  await click(row('src'))
  await click(row('docs'))
  await click(row('src'))
  await click(row('src'))
  const [left, right, reopened] = held
  const firstId = left?.items[0]?.requestId
  const reopenedId = reopened?.items[0]?.requestId
  expect(firstId).toBeTypeOf('string')
  expect(reopenedId).not.toBe(firstId)
  expect(source.cancellations).toEqual([{ sessionId: 's', requestId: firstId }])
  expect(source.wireOrder.slice(-2)).toEqual([`cancel:${firstId}`, reopenedId])
  await act(async () => {
    left?.reply.resolve(response(left.items, (path) => listing(path, [directory('retired')])))
    reopened?.reply.resolve(response(reopened.items, (path) => listing(path, [directory('current')])))
  })
  expect(query(row('src/retired'))).toBeNull()
  expect(query(row('src/current'))).not.toBeNull()
  await show(view, { panelVisible: false })
  expect(source.cancellations.map(({ requestId }) => requestId)).toEqual([
    firstId,
    right?.items[0]?.requestId,
  ])
  await show(view, { panelVisible: true })
  const resumed = held.at(-1)
  expect(resumed?.items.map(({ path }) => path)).toEqual(['docs'])
  await unmount()
  expect(source.cancellations.map(({ requestId }) => requestId)).toEqual([
    firstId,
    right?.items[0]?.requestId,
    resumed?.items[0]?.requestId,
  ])
  await act(async () => {
    for (const { items, reply } of held) reply.resolve(response(items, (path) => listing(path)))
    independent.resolve(listing('outside'))
  })
  await expect(separate).resolves.toMatchObject({ path: 'outside' })
  expect(source.peak()).toBeLessThanOrEqual(4)
})

it('limits consecutive refreshes to four directory slots and lets a new expansion use a spare slot', async () => {
  const source = await endpoint()
  const view = workbenchSessionView(source.session)
  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'new']
  const lists = (path: string) =>
    path ? listing(path, [directory('shown')]) : listing('', names.map(directory))
  source.setLists(lists)
  await show(view)
  for (const name of names.slice(0, -1)) await click(row(name))

  const held: { items: Item[]; reply: ReturnType<typeof deferred<unknown>> }[] = []
  source.setBatchReply((items) => {
    const reply = deferred<unknown>()
    held.push({ items, reply })
    return reply.promise
  })
  const paths = () => held.map(({ items }) => items.map(({ path }) => path))
  const finish = (index: number) =>
    act(async () => {
      const entry = held[index]
      if (!entry) throw new Error(`No held call at ${index}`)
      entry.reply.resolve(response(entry.items, lists))
    })
  await click(refresh)
  await click(refresh)
  expect(paths()).toEqual([[''], ['a', 'b', 'c'], [''], ['a', 'b', 'c']])
  const ids = held.flatMap(({ items }) => items.map(({ requestId }) => requestId))
  expect(new Set(ids).size).toBe(8)
  expect(source.cancellations.map(({ requestId }) => requestId)).toEqual(
    held.slice(0, 2).flatMap(({ items }) => items.map(({ requestId }) => requestId)),
  )
  await finish(0)
  await finish(1)
  await finish(2)
  expect(query(row('new'))).not.toBeNull()
  expect(held).toHaveLength(4)
  await click(row('new'))
  expect(paths().at(-1)).toEqual(['new'])
  await finish(4)
  expect(query(row('new/shown'))).not.toBeNull()
  expect(held).toHaveLength(5)
  await finish(3)
  expect(paths().at(-1)).toEqual(['d', 'e', 'f'])
  await finish(5)
  expect(query(refresh)?.getAttribute('aria-busy')).toBe('false')
  expect(source.peak()).toBe(4)
})

it('keeps a noncanonical deep link out of a negotiated directory request', async () => {
  const source = await endpoint()
  await show(workbenchSessionView(source.session), { selection: 'src/../private' })
  expect(source.calls.flatMap(({ items }) => items.map(({ path }) => path))).toEqual(['', 'src'])
  expect(query(row('private'))).toBeNull()
  expect(source.calls.every(({ method }) => method === batchMethod)).toBe(true)
})
