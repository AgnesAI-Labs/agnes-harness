import type { PageSessionMeta } from '@agnes/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { createSessionInventory, supportsPaging } from '../src/session-inventory.js'

type Row = PageSessionMeta['items'][number]
const row = (sessionId: string, archived: boolean): Row => ({ sessionId, archived, title: sessionId }) as Row

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (failure: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

afterEach(() => vi.unstubAllGlobals())

it('keeps the default view on the paged projection and reads the full list only on request', async () => {
  const inventory = createSessionInventory()
  const list = vi
    .fn()
    .mockResolvedValueOnce({ items: [row('a', true), row('b', false)], next: 'p2' })
    .mockResolvedValueOnce({ items: [row('c', true)] })
  const source = { list, restore: vi.fn(), changed: vi.fn() }
  inventory.bind(source)
  expect(list).not.toHaveBeenCalled()
  expect(supportsPaging(inventory)).toBe(false)
  expect(inventory.getSnapshot()).not.toHaveProperty('hasMore')
  expect(inventory.getSnapshot()).toMatchObject({ mode: 'active', loaded: false, status: 'idle', rows: [] })

  inventory.show('archived')
  inventory.setMode('all')
  inventory.bind(source)
  expect(inventory.getSnapshot()).toMatchObject({ mode: 'all', status: 'loading' })
  expect(list).toHaveBeenCalledTimes(1)
  await vi.waitFor(() => expect(inventory.getSnapshot().status).toBe('idle'))
  expect(list).toHaveBeenNthCalledWith(1, { limit: 500 })
  expect(list).toHaveBeenNthCalledWith(2, { limit: 500, cursor: 'p2' })
  expect(inventory.getSnapshot()).toMatchObject({ loaded: true, filter: 'unarchived' })
  expect(inventory.getSnapshot().rows.map((item) => item.sessionId)).toEqual(['a', 'b', 'c'])

  // The archived filter reuses the list it already read and narrows it.
  inventory.setMode('archived')
  inventory.bind(source)
  expect(list).toHaveBeenCalledTimes(2)
  expect(inventory.getSnapshot()).toMatchObject({ mode: 'archived', filter: 'archived' })
  expect(inventory.getSnapshot().rows.map((item) => item.sessionId)).toEqual(['a', 'c'])

  inventory.invalidate()
  list.mockResolvedValueOnce({ items: [row('b', false), row('d', true)] })
  inventory.bind(source)
  await Promise.resolve()
  expect(inventory.getSnapshot()).toMatchObject({ loaded: true, rows: [row('d', true)] })

  list.mockRejectedValueOnce(new Error('stale refresh'))
  const refresh = inventory.reload()
  inventory.show('unarchived')
  await refresh
  expect(inventory.getSnapshot()).toMatchObject({ status: 'idle', loaded: true, rows: [row('b', false)] })
  expect(inventory.getSnapshot().error).toBeUndefined()
})

it('pages only until a new match, keeping server order and patched rows across filters and cursors', async () => {
  const inventory = createSessionInventory('all', { paged: true })
  const list = vi
    .fn()
    .mockResolvedValueOnce({ items: [row('a', false), row('a', false)], next: 'p2' })
    .mockResolvedValueOnce({ items: [row('b', false)], next: 'p3' })
    .mockResolvedValueOnce({ items: [row('c', true)], next: 'p4' })
    .mockResolvedValueOnce({ items: [row('c', true), row('d', false)], next: 'p5' })
    .mockResolvedValueOnce({ items: [row('e', true)], next: 'p2' })
  const source = { list, restore: vi.fn(), changed: vi.fn() }
  inventory.bind(source)
  expect(inventory.getSnapshot().status).toBe('loading')
  expect(supportsPaging(inventory)).toBe(true)
  await Promise.all([inventory.ensurePage?.(), inventory.loadMore?.()])
  expect(inventory.getSnapshot()).toMatchObject({ rows: [row('a', false)], loaded: false, hasMore: true })
  const first = inventory.getSnapshot()
  inventory.bind(source)
  await inventory.ensurePage?.()
  expect(inventory.getSnapshot()).toBe(first)
  expect(list.mock.calls).toEqual([[{ limit: 500 }]])
  inventory.setMode('archived')
  expect(inventory.getSnapshot().status).toBe('loading')
  await inventory.ensurePage?.()
  expect(inventory.getSnapshot().rows).toEqual([row('c', true)])
  expect(list).toHaveBeenCalledTimes(3)
  const patched = { ...row('c', true), title: 'renamed' }
  inventory.patch(patched)
  await Promise.all([inventory.loadMore?.(), inventory.loadMore?.(), inventory.ensurePage?.()])
  expect(inventory.getSnapshot()).toMatchObject({
    rows: [patched, row('e', true)],
    loaded: true,
    hasMore: false,
  })
  inventory.setMode('all')
  await inventory.loadMore?.()
  expect(inventory.getSnapshot().rows).toEqual([
    row('a', false),
    row('b', false),
    patched,
    row('d', false),
    row('e', true),
  ])
  expect(first.rows).toEqual([row('a', false)])
  expect(list.mock.calls.map(([params]) => params.cursor)).toEqual([undefined, 'p2', 'p3', 'p4', 'p5'])
})

it('counts unpublished matches in the current filter when switching during a batch', async () => {
  const inventory = createSessionInventory('archived', { paged: true })
  const list = vi
    .fn()
    .mockResolvedValueOnce({ items: [row('a', false)], next: 'p2' })
    .mockResolvedValueOnce({ items: [row('a', false)], next: 'p3' })
    .mockResolvedValueOnce({ items: [row('b', false)], next: 'p4' })
    .mockResolvedValueOnce({ items: [row('c', true)] })
  inventory.bind({ list, restore: vi.fn(), changed: vi.fn() })
  await Promise.resolve()
  expect(list).toHaveBeenLastCalledWith({ limit: 500, cursor: 'p2' })
  inventory.setMode('all')
  await inventory.ensurePage?.()
  expect(inventory.getSnapshot()).toMatchObject({ rows: [row('a', false)], hasMore: true })
  const more = inventory.loadMore?.()
  inventory.setMode('archived')
  await more
  expect(inventory.getSnapshot()).toMatchObject({ rows: [row('c', true)], loaded: true })
  expect(list).toHaveBeenCalledTimes(4)
})

it('finishes the flat active prefix once for ensureLoaded', async () => {
  const inventory = createSessionInventory('active', { paged: true })
  const list = vi
    .fn()
    .mockResolvedValueOnce({ items: [row('hidden', true)], next: 'p2' })
    .mockResolvedValueOnce({ items: [row('a', false)], next: 'p3' })
    .mockResolvedValueOnce({ items: [row('b', false)], next: 'p4' })
    .mockResolvedValueOnce({ items: [row('a', false), row('c', false)] })
    .mockResolvedValueOnce({ items: [row('fresh', false)] })
  inventory.bind({ list, restore: vi.fn(), changed: vi.fn() })
  expect(list).not.toHaveBeenCalled()
  await inventory.ensurePage?.()
  expect(inventory.getSnapshot()).toMatchObject({ rows: [row('a', false)], hasMore: true, loaded: false })
  const counts: number[] = []
  inventory.subscribe(() => {
    counts.push(inventory.getSnapshot().rows.length)
    void inventory.ensurePage?.()
  })
  await inventory.ensureLoaded()
  await inventory.ensureLoaded()
  expect(counts).toEqual([1, 3])
  expect(inventory.getSnapshot()).toMatchObject({
    loaded: true,
    hasMore: false,
    rows: [row('a', false), row('b', false), row('c', false)],
  })
  expect(list.mock.calls.map(([params]) => params.cursor)).toEqual([undefined, 'p2', 'p3', 'p4'])
  await inventory.reload()
  expect(list).toHaveBeenLastCalledWith({ limit: 500 })
  expect(inventory.getSnapshot().rows).toEqual([row('fresh', false)])
})

it.each(['partial', 'pending first', 'pending next', 'failed next'])(
  'reload replaces the entire inventory from the start after a %s page',
  async (stage) => {
    const inventory = createSessionInventory('all', { paged: true })
    const stale = deferred<{ items: Row[]; next: string }>()
    const list = vi.fn()
    if (stage !== 'pending first') list.mockResolvedValueOnce({ items: [row('s1', false)], next: 'old-2' })
    if (stage.startsWith('pending')) list.mockReturnValueOnce(stale.promise)
    if (stage === 'failed next') list.mockRejectedValueOnce(new Error('offline'))
    list
      .mockResolvedValueOnce({ items: [row('s3', false)], next: 'new-2' })
      .mockResolvedValueOnce({ items: [row('s4', true)] })
    inventory.bind({ list, restore: vi.fn(), changed: vi.fn() })
    let old = inventory.ensurePage?.()
    if (stage !== 'pending first') await old
    if (stage === 'pending next') old = inventory.loadMore?.()
    if (stage === 'failed next') await inventory.loadMore?.()
    const joined = stage.startsWith('pending') ? inventory.ensureLoaded() : undefined
    const refresh = inventory.reload()
    const previous = stage.endsWith('next') ? [undefined, 'old-2'] : [undefined]
    expect(list.mock.calls.map(([params]) => params.cursor)).toEqual([...previous, undefined])
    await refresh
    stale.resolve({ items: [row('s1', false)], next: 'old-2' })
    await Promise.all([old, joined])
    expect(list.mock.calls.map(([params]) => params.cursor)).toEqual([...previous, undefined, 'new-2'])
    expect(inventory.getSnapshot()).toMatchObject({
      status: 'idle',
      loaded: true,
      hasMore: false,
      rows: [row('s3', false), row('s4', true)],
    })
  },
)

it('keeps published rows but neither cursor after a failed reload', async () => {
  const inventory = createSessionInventory('all', { paged: true })
  const list = vi
    .fn()
    .mockResolvedValueOnce({ items: [row('s1', false)], next: 'old-2' })
    .mockResolvedValueOnce({ items: [row('s3', false)], next: 'new-2' })
    .mockRejectedValueOnce(new Error('refresh failed'))
    .mockResolvedValueOnce({ items: [row('s4', false)] })
  inventory.bind({ list, restore: vi.fn(), changed: vi.fn() })
  await inventory.ensurePage?.()
  await inventory.reload()
  expect(inventory.getSnapshot()).toMatchObject({
    status: 'error',
    loaded: false,
    hasMore: false,
    rows: [row('s1', false)],
  })
  await inventory.loadMore?.()
  await inventory.ensureLoaded()
  expect(list).toHaveBeenCalledTimes(3)
  await inventory.retryPage?.()
  expect(list.mock.calls.map(([params]) => params.cursor)).toEqual([undefined, undefined, 'new-2', undefined])
  expect(inventory.getSnapshot().rows).toEqual([row('s4', false)])
})

it('waits for explicit page retry and starts over after invalidation', async () => {
  const inventory = createSessionInventory('archived', { paged: true })
  const list = vi
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ items: [row('a', true)], next: 'p2' })
    .mockRejectedValueOnce(new Error('interrupted'))
    .mockResolvedValueOnce({ items: [row('b', true)], next: 'p3' })
    .mockResolvedValueOnce({ items: [row('new', true)] })
  const source = { list, restore: vi.fn(), changed: vi.fn() }
  inventory.subscribe(() => void inventory.ensurePage?.())
  inventory.bind(source)
  await inventory.ensurePage?.()
  inventory.bind(source)
  expect(inventory.getSnapshot()).toMatchObject({ status: 'error', error: 'offline' })
  await inventory.retryPage?.()
  await inventory.loadMore?.()
  await inventory.ensureLoaded()
  expect(inventory.getSnapshot()).toMatchObject({
    status: 'error',
    error: 'interrupted',
    rows: [row('a', true)],
    hasMore: true,
  })
  await inventory.retryPage?.()
  expect(inventory.getSnapshot()).toMatchObject({
    status: 'idle',
    rows: [row('a', true), row('b', true)],
    loaded: false,
  })
  inventory.invalidate()
  await inventory.ensurePage?.()
  expect(inventory.getSnapshot()).toMatchObject({ loaded: true, rows: [row('new', true)] })
  expect(list.mock.calls.map(([params]) => params.cursor)).toEqual([
    undefined,
    undefined,
    'p2',
    'p2',
    undefined,
  ])
})

it.each(['finish', 'active', 'reset', 'rebind', 'invalidate', 'cancel', 'restore'])(
  'isolates a full read joining an in-flight page on %s',
  async (action) => {
    const inventory = createSessionInventory('archived', { paged: true })
    const stale = deferred<{ items: Row[]; next: string }>()
    const list = vi
      .fn()
      .mockResolvedValueOnce({ items: [row('a', true)], next: 'p2' })
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({ items: [row('end', true)] })
    const fresh = vi.fn().mockResolvedValue({ items: [row('new', true)], next: 'new-page' })
    const restore = deferred<void>()
    const source = { list, restore: () => restore.promise, changed: vi.fn() }
    inventory.bind(source)
    await inventory.ensurePage?.()
    const page = inventory.loadMore?.()
    const full = inventory.ensureLoaded()
    if (action === 'active') inventory.setMode('active')
    if (action === 'reset') inventory.reset()
    if (action === 'rebind') inventory.bind({ ...source, list: fresh })
    if (action === 'invalidate') inventory.invalidate()
    if (action === 'restore' || action === 'cancel') {
      const restoring = inventory.restore('a')
      if (action === 'cancel') {
        inventory.cancelPageRead?.()
        expect(inventory.getSnapshot()).toMatchObject({
          restoring: ['a'],
          rows: [row('a', true)],
          status: 'idle',
        })
      }
      restore.resolve()
      await restoring
      expect(source.changed).toHaveBeenCalledOnce()
    }
    stale.resolve({ items: [row('a', true), row('late', true)], next: 'p3' })
    await Promise.all([page, full])
    if (action === 'finish') {
      expect(inventory.getSnapshot()).toMatchObject({
        loaded: true,
        rows: [row('a', true), row('late', true), row('end', true)],
      })
      expect(list).toHaveBeenLastCalledWith({ limit: 500, cursor: 'p3' })
      return
    }
    expect(list).toHaveBeenCalledTimes(2)
    expect(fresh).toHaveBeenCalledTimes(action === 'rebind' ? 1 : 0)
    expect(inventory.getSnapshot()).toMatchObject({ status: 'idle', loaded: false })
    if (action === 'rebind') expect(inventory.getSnapshot().rows).toEqual([row('new', true)])
    if (action === 'restore' || action === 'cancel') {
      inventory.setMode('active')
      expect(inventory.getSnapshot().rows).toEqual([row('a', false)])
    }
  },
)

it.each(['p2', 'p1', ''])('keeps the last page and stops at cursor %j', async (next) => {
  const inventory = createSessionInventory()
  const list = vi
    .fn()
    .mockResolvedValueOnce({ items: [row('a', false)], next: 'p1' })
    .mockResolvedValueOnce({ items: [row('b', false)], next: 'p2' })
    .mockResolvedValueOnce({ items: [row('c', false)], next })
  inventory.bind({ list, restore: vi.fn(), changed: vi.fn() })
  await inventory.ensureLoaded()
  expect(list.mock.calls).toEqual([
    [{ limit: 500 }],
    [{ limit: 500, cursor: 'p1' }],
    [{ limit: 500, cursor: 'p2' }],
  ])
  expect(inventory.getSnapshot()).toMatchObject({
    status: 'idle',
    loaded: true,
    rows: [row('a', false), row('b', false), row('c', false)],
  })
})

it.each(['all', 'archived'] as const)(
  'stops paging %s on return to grouped active but allows flat reads',
  async (mode) => {
    const inventory = createSessionInventory()
    const list = vi
      .fn()
      .mockResolvedValueOnce({ items: [row('old', false)], next: 'p2' })
      .mockResolvedValue({ items: [row('flat', false)] })
    inventory.bind({ list, restore: vi.fn(), changed: vi.fn() })
    inventory.setMode(mode)
    inventory.setMode('active')
    await Promise.resolve()
    expect(list).toHaveBeenCalledTimes(1)
    expect(inventory.getSnapshot()).toMatchObject({ status: 'idle', loaded: false, rows: [] })
    await inventory.ensureLoaded()
    expect(inventory.getSnapshot().rows).toEqual([row('flat', false)])
  },
)

it.each(
  [
    { action: 'active', status: 'idle', requests: 0, rows: [] },
    { action: 'ensureLoaded', status: 'idle', requests: 1, rows: [row('old', false)] },
    { action: 'reset', status: 'loading', requests: 0, rows: [] },
    { action: 'rebind', status: 'loading', requests: 0, rows: [row('new', false)] },
  ].flatMap((entry) => [false, true].map((paged) => ({ ...entry, paged }))),
)(
  'honors synchronous $action during the $status notification (paged: $paged)',
  async ({ action, status, requests, rows, paged }) => {
    const inventory = createSessionInventory(undefined, { paged })
    const list = vi.fn().mockResolvedValue({ items: [row('old', false)] })
    inventory.bind({ list, restore: vi.fn(), changed: vi.fn() })
    const unsubscribe = inventory.subscribe(() => {
      if (inventory.getSnapshot().status !== status) return
      unsubscribe()
      if (action === 'active') inventory.setMode('active')
      if (action === 'ensureLoaded') void inventory.ensureLoaded()
      if (action === 'reset') inventory.reset()
      if (action === 'rebind')
        inventory.bind({
          list: async () => ({ items: [row('new', false)] }),
          restore: vi.fn(),
          changed: vi.fn(),
        })
    })
    inventory.setMode('all')
    await Promise.resolve()
    expect(list).toHaveBeenCalledTimes(requests)
    expect(inventory.getSnapshot()).toMatchObject({ status: 'idle', rows })
  },
)

it('reads once on demand, keeps the rows on failure and does not retry by itself', async () => {
  const inventory = createSessionInventory()
  const list = vi.fn().mockResolvedValue({ items: [row('a', false)] })
  inventory.bind({ list, restore: vi.fn(), changed: vi.fn() })
  await inventory.ensureLoaded()
  await inventory.ensureLoaded()
  expect(list).toHaveBeenCalledTimes(1)

  inventory.invalidate()
  expect(inventory.getSnapshot().loaded).toBe(false)
  await inventory.ensureLoaded()
  expect(list).toHaveBeenCalledTimes(2)

  list.mockRejectedValueOnce(new Error('list failed'))
  inventory.invalidate()
  await inventory.ensureLoaded()
  expect(inventory.getSnapshot()).toMatchObject({ status: 'error', error: 'list failed' })
  // The retry button, not an effect, owns the second attempt.
  await inventory.ensureLoaded()
  expect(list).toHaveBeenCalledTimes(3)
  expect(inventory.getSnapshot().rows.map((item) => item.sessionId)).toEqual(['a'])
  await inventory.reload()
  expect(inventory.getSnapshot()).toMatchObject({ status: 'idle', loaded: true })
})

it.each(['success', 'failure'])(
  'discards a late %s after invalidating the first active read',
  async (outcome) => {
    const inventory = createSessionInventory()
    const stale = deferred<{ items: Row[] }>()
    const list = vi
      .fn()
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({ items: [row('new', false), row('a', false)] })
    inventory.bind({ list, restore: vi.fn(), changed: vi.fn() })
    const old = inventory.ensureLoaded()
    inventory.invalidate()
    await inventory.ensureLoaded()
    if (outcome === 'success') stale.resolve({ items: [row('a', false)] })
    else stale.reject(new Error('late failure'))
    await old
    expect(inventory.getSnapshot()).toMatchObject({
      status: 'idle',
      loaded: true,
      rows: [row('new', false), row('a', false)],
    })
  },
)

it.each(['invalidate', 'reset', 'rebind', 'reload'])(
  'discards an in-flight active refresh after %s',
  async (action) => {
    const inventory = createSessionInventory()
    const stale = deferred<{ items: Row[]; next: string }>()
    const list = vi
      .fn()
      .mockResolvedValueOnce({ items: [row('a', false)] })
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValue({ items: [row('new', false)] })
    inventory.bind({ list, restore: vi.fn(), changed: vi.fn() })
    await inventory.ensureLoaded()
    const old = inventory.reload()
    if (action === 'invalidate') inventory.invalidate()
    if (action === 'reset') inventory.reset()
    if (action === 'rebind') {
      inventory.bind({ list, restore: vi.fn(), changed: vi.fn() })
      expect(inventory.getSnapshot()).toMatchObject({ loaded: false, status: 'idle', rows: [] })
    }
    if (action === 'reload') await inventory.reload()
    else await inventory.ensureLoaded()
    stale.resolve({ items: [row('old', false)], next: 'stale' })
    await old
    expect(list).toHaveBeenCalledTimes(3)
    expect(inventory.getSnapshot().rows).toEqual([row('new', false)])
  },
)

it('keeps a restored session as a live row and refreshes the paged list', async () => {
  const inventory = createSessionInventory()
  const restore = vi.fn().mockResolvedValue(undefined)
  const changed = vi.fn().mockResolvedValue(undefined)
  inventory.bind({ list: async () => ({ items: [row('a', true), row('c', true)] }), restore, changed })
  inventory.setMode('all')
  await vi.waitFor(() => expect(inventory.getSnapshot().status).toBe('idle'))
  const restoring = inventory.restore('a')
  inventory.setMode('active')
  await restoring
  expect(restore).toHaveBeenCalledWith('a')
  expect(changed).toHaveBeenCalledTimes(1)
  expect(inventory.getSnapshot()).toMatchObject({ restoring: [] })
  inventory.setMode('all')
  expect(inventory.getSnapshot().rows).toEqual([
    expect.objectContaining({ sessionId: 'a', archived: false }),
    expect.objectContaining({ sessionId: 'c', archived: true }),
  ])
  // The archived filter no longer holds it; the mixed view keeps it as a normal row.
  inventory.setMode('archived')
  expect(inventory.getSnapshot().rows.map((item) => item.sessionId)).toEqual(['c'])
})

it('keeps a restore failure out of the list state and reports it to the app notice', async () => {
  const inventory = createSessionInventory()
  const error = vi.fn()
  inventory.bind({
    list: async () => ({ items: [row('a', true)] }),
    restore: vi.fn().mockRejectedValue(new Error('daemon offline')),
    changed: vi.fn(),
    error,
  })
  inventory.setMode('archived')
  await vi.waitFor(() => expect(inventory.getSnapshot().status).toBe('idle'))
  const restoring = inventory.restore('a')
  inventory.show('unarchived')
  await restoring
  inventory.show('archived')
  expect(inventory.getSnapshot()).toMatchObject({ rows: [{ sessionId: 'a' }], restoring: [] })
  expect(inventory.getSnapshot().error).toBeUndefined()
  expect(error).toHaveBeenCalledWith(expect.objectContaining({ message: 'daemon offline' }))
})

it.each(['reset', 'rebind'])(
  'isolates stale restores and a new restore of the same ID after %s',
  async (action) => {
    const inventory = createSessionInventory()
    const old = deferred<void>()
    const failed = deferred<void>()
    const fresh = deferred<void>()
    const source = {
      list: async () => ({ items: [row('a', true)] }),
      restore: vi
        .fn()
        .mockReturnValueOnce(old.promise)
        .mockReturnValueOnce(failed.promise)
        .mockReturnValue(fresh.promise),
      changed: vi.fn(),
      error: vi.fn(),
    }
    inventory.bind(source)
    inventory.setMode('archived')
    await Promise.resolve()
    const success = inventory.restore('a')
    const failure = inventory.restore('b')
    if (action === 'reset') {
      inventory.reset()
      inventory.show('archived')
    } else {
      inventory.bind({ ...source })
    }
    await Promise.resolve()
    const current = inventory.restore('a')
    old.resolve()
    failed.reject(new Error('stale'))
    await Promise.all([success, failure])
    expect(source.changed).not.toHaveBeenCalled()
    expect(source.error).not.toHaveBeenCalled()
    expect(inventory.getSnapshot()).toMatchObject({
      mode: 'archived',
      rows: [row('a', true)],
      restoring: ['a'],
    })
    fresh.resolve()
    await current
    expect(source.changed).toHaveBeenCalledTimes(1)
    expect(inventory.getSnapshot()).toMatchObject({ rows: [], restoring: [] })
  },
)

it.each(['start', 'completion'])(
  'stops a restore when a subscriber replaces the inventory at %s',
  async (stage) => {
    const inventory = createSessionInventory()
    const source = { list: async () => ({ items: [row('a', true)] }), restore: vi.fn(), changed: vi.fn() }
    inventory.bind(source)
    await inventory.ensureLoaded()
    inventory.setMode('archived')
    const unsubscribe = inventory.subscribe(() => {
      if (stage === 'completion' && inventory.getSnapshot().rows.length) return
      unsubscribe()
      if (stage === 'start') inventory.reset()
      else inventory.bind({ ...source })
    })
    await inventory.restore('a')
    expect(source.restore).toHaveBeenCalledTimes(stage === 'start' ? 0 : 1)
    expect(source.changed).not.toHaveBeenCalled()
    expect(inventory.getSnapshot().restoring).toEqual([])
  },
)

it('does not resurrect a restored session from an older in-flight listing', async () => {
  const inventory = createSessionInventory()
  const stale = deferred<{ items: Row[] }>()
  const list = vi
    .fn()
    .mockResolvedValueOnce({ items: [row('a', true), row('b', true)] })
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValue({ items: [row('b', true)] })
  inventory.bind({ list, restore: async () => undefined, changed: async () => undefined })
  inventory.setMode('archived')
  await vi.waitFor(() => expect(inventory.getSnapshot().status).toBe('idle'))
  const oldRead = inventory.reload()
  await inventory.restore('a')
  stale.resolve({ items: [row('a', true), row('b', true)] })
  await oldRead
  expect(inventory.getSnapshot()).toMatchObject({ status: 'idle', rows: [{ sessionId: 'b' }] })
})

it('remembers the chosen filter and falls back to the default on a missing or bad value', () => {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  })
  storage.set('agnes.sidebar.filter.v1', 'all')
  const inventory = createSessionInventory()
  expect(inventory.getSnapshot().mode).toBe('all')

  storage.set('agnes.sidebar.filter.v1', 'nonsense')
  expect(createSessionInventory().getSnapshot().mode).toBe('active')

  inventory.setMode('archived')
  expect(storage.get('agnes.sidebar.filter.v1')).toBe('archived')
  inventory.reset()
  expect(storage.has('agnes.sidebar.filter.v1')).toBe(false)
  expect(inventory.getSnapshot()).toMatchObject({ mode: 'active', loaded: false, rows: [] })
})
