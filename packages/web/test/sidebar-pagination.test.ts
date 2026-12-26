import type { PageSessionMeta, SessionGroupsResult } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { createSidebarPagination } from '../src/sidebar-pagination.js'

const row = (id: number, group = 'a') => ({
  sessionId: `${group}${id}`,
  createdAt: '2026-10-16T00:00:00Z',
  lastSeq: 2,
  generation: 1,
  preset: 'standard',
})
const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
function setup(
  changed = () => {},
  isLeadingGroup?: (group: { groupId: string; workspaceId?: string }) => boolean,
  groupIds = ['a', 'b'],
) {
  let revision = 'v1',
    ready = true
  const groups = vi.fn(
    async (): Promise<SessionGroupsResult> => ({
      ready,
      items: groupIds.map((groupId) => ({
        groupId,
        workspaceId: groupId,
        total: 17,
        lastMessageAt: '2026-10-16T00:00:00Z',
        revision,
        ready,
      })),
    }),
  )
  const page = async (input: { sidebar: { groupId: string }; cursor?: string }): Promise<PageSessionMeta> => {
    const start = Number(input.cursor ?? 0)
    return {
      items: Array.from({ length: Math.min(5, 17 - start) }, (_, i) => row(start + i, input.sidebar.groupId)),
      total: 17,
      revision,
      ...(start + 5 < 17 ? { next: String(start + 5) } : {}),
    }
  }
  const list = vi.fn(page)
  const ui = createSidebarPagination(
    { groups, list },
    changed,
    (error) =>
      error instanceof Error && error.message === 'SESSION_SIDEBAR_PAGE_INVALID' ? 'Invalid page' : 'Failed',
    isLeadingGroup,
  )
  return {
    ui,
    groups,
    list,
    page,
    revision: (value: string) => {
      revision = value
    },
    ready: (value: boolean) => {
      ready = value
    },
  }
}

it('opens only the latest group, pages 5/10/15/17 and collapses without fetching', async () => {
  const s = setup()
  await s.ui.refresh()
  expect(s.list).toHaveBeenCalledTimes(1)
  expect(s.ui.snapshot().groups.map((g) => [g.opened, g.items.length])).toEqual([
    [true, 5],
    [false, 0],
  ])
  const firstRow = s.ui.rows()[0]
  // Repeated background refreshes keep the loaded page without another page read.
  await s.ui.refresh()
  await s.ui.refresh()
  expect(s.list).toHaveBeenCalledTimes(1)
  expect(s.ui.rows()[0]).toBe(firstRow)
  expect(s.ui.snapshot().groups[0]?.loading).toBe(false)
  for (const length of [10, 15, 17]) {
    await s.ui.action('a', 'more')
    expect(s.ui.rows()).toHaveLength(length)
  }
  expect(s.ui.rows()[0]).toBe(firstRow)
  expect(s.ui.snapshot().groups[0]?.next).toBeUndefined()
  const calls = s.list.mock.calls.length
  await s.ui.action('a', 'collapse')
  expect(s.list).toHaveBeenCalledTimes(calls)
  expect(s.ui.rows()).toHaveLength(5)
  const unchanged = await s.groups()
  const summary = deferred<SessionGroupsResult>()
  s.groups.mockImplementationOnce(() => summary.promise)
  const refresh = s.ui.refresh()
  expect(s.ui.snapshot().groups[0]).toMatchObject({ loading: true, refreshing: true })
  const more = s.ui.action('a', 'more'),
    duplicate = s.ui.action('a', 'more')
  await Promise.resolve()
  expect(s.list).toHaveBeenCalledTimes(calls)
  summary.resolve(unchanged)
  await Promise.all([refresh, more, duplicate])
  expect(s.list).toHaveBeenCalledTimes(calls + 1)
  expect(s.list).toHaveBeenLastCalledWith({ sidebar: { groupId: 'a' }, limit: 5, cursor: '5' })
  expect(s.ui.rows()).toHaveLength(10)
  await s.ui.action('b', 'toggle')
  expect(s.ui.snapshot().groups.map((g) => g.items.length)).toEqual([10, 5])
  await s.ui.action('a', 'toggle')
  expect(s.ui.snapshot().groups[0]?.items).toEqual([])
  await s.ui.action('a', 'toggle')
  expect(s.ui.snapshot().groups[0]?.items).toHaveLength(5)
})

it('shares a group request, rejects replies after collapse, and retains a failed continuation', async () => {
  const s = setup()
  await s.ui.refresh()
  const pending = deferred<PageSessionMeta>()
  s.list.mockImplementationOnce(() => pending.promise)
  const first = s.ui.action('a', 'more'),
    duplicate = s.ui.action('a', 'more')
  await Promise.resolve()
  expect(s.list).toHaveBeenCalledTimes(2)
  await s.ui.action('a', 'toggle')
  pending.resolve({ items: [row(5)], total: 17, revision: 'v1' })
  await Promise.all([first, duplicate])
  expect(s.ui.snapshot().groups[0]).toMatchObject({ opened: false, items: [], loading: false })
  await s.ui.action('a', 'toggle')
  s.list.mockRejectedValueOnce(new Error('offline'))
  await s.ui.action('a', 'more')
  expect(s.ui.snapshot().groups[0]).toMatchObject({ next: '5', error: 'Failed', loaded: true })
  expect(s.ui.rows()).toHaveLength(5)
  s.ui.patch({ ...row(0), title: 'Renamed', titleSource: 'user' })
  expect(s.ui.snapshot().groups[0]?.error).toBe('Failed')
  await s.ui.action('a', 'retry')
  expect(s.ui.rows()).toHaveLength(10)
  expect(s.ui.rows()[0]?.title).toBe('Renamed')
  expect(s.ui.snapshot().groups[0]?.error).toBeUndefined()
  expect(s.list).toHaveBeenLastCalledWith({ sidebar: { groupId: 'a' }, limit: 5, cursor: '5' })
})

it.each(['success', 'failure'] as const)('keeps a rename during refresh after a late %s', async (outcome) => {
  const s = setup()
  await s.ui.refresh()
  const before = s.ui.rows()
  const late = deferred<PageSessionMeta>()
  s.list.mockImplementationOnce(() => late.promise)
  const refresh = s.ui.refresh(true)
  await vi.waitFor(() => expect(s.list).toHaveBeenCalledTimes(2))
  const renamed = { ...row(0), title: 'Renamed', titleSource: 'user' as const }
  s.ui.patch(renamed)
  const afterSave = s.ui.refresh()
  if (outcome === 'success') late.resolve({ items: before, total: 17, revision: 'v1', next: '5' })
  else late.reject(new Error('old request failed'))
  await Promise.all([refresh, afterSave])
  expect(s.ui.snapshot().groups[0]).toMatchObject({
    items: [renamed, ...before.slice(1)],
    opened: true,
    loaded: true,
    loading: false,
    stale: false,
    next: '5',
    total: 17,
  })
  expect(s.ui.snapshot().groups[0]?.error).toBeUndefined()
  await s.ui.action('a', 'more')
  expect(s.ui.rows()).toHaveLength(10)
  expect(s.ui.rows()[0]).toEqual(renamed)
})

it.each([
  [1, 1, 1],
  [5, 1, 1],
  [6, 1, 1],
  [10, 1, 1],
  [10, 0, 1],
  [10, 0, 2],
] as const)(
  'commits a %i-row replacement (growth %i) when a title changes during page %i',
  async (count, growth, heldPage) => {
    const s = setup()
    const first = Array.from({ length: count }, (_, index) => row(index))
    const summary = await s.groups()
    const group = summary.items[0]
    if (!group) throw new Error('Expected a workspace')
    s.groups.mockResolvedValueOnce({ ready: true, items: [{ ...group, total: count }] })
    s.list.mockResolvedValueOnce({
      items: first.slice(0, 5),
      revision: 'v1',
      total: count,
      ...(count > 5 ? { next: '5' } : {}),
    })
    await s.ui.refresh()
    if (count > 5) {
      s.list.mockResolvedValueOnce({ items: first.slice(5), revision: 'v1', total: count })
      await s.ui.action('a', 'more')
    }
    expect(s.ui.rows()).toEqual(first)

    const entered = deferred<void>()
    const page = deferred<PageSessionMeta>()
    const total = count + growth
    const reordered = { ...row(0), lastSeq: 3 }
    const items = growth ? [row(100), reordered, ...first.slice(1)] : [...first.slice(1), reordered]
    const fresh = (start: number): PageSessionMeta => ({
      items: items.slice(start, start + 5),
      total,
      revision: 'v2',
      ...(start + 5 < total ? { next: `fresh-${start + 5}` } : {}),
    })
    s.groups.mockResolvedValue({ ready: true, items: [{ ...group, total, revision: 'v2' }] })
    s.list.mockImplementation(async ({ cursor }) => {
      if (cursor === (heldPage === 1 ? undefined : 'fresh-5')) {
        entered.resolve()
        return page.promise
      }
      return fresh(cursor === undefined ? 0 : 5)
    })
    const created = s.ui.created('a')
    await entered.promise
    expect(s.ui.rows()).toEqual(first)
    const title = { title: 'Renamed', titleSource: 'user' as const }
    s.ui.patch({ ...row(0), ...title })
    page.resolve(fresh((heldPage - 1) * 5))
    await created
    expect(s.ui.rows()).toEqual(
      items.slice(0, count > 5 ? 10 : 5).map((item) => (item === reordered ? { ...item, ...title } : item)),
    )
    expect(s.ui.snapshot().groups[0]).toMatchObject({ total, revision: 'v2', stale: false, loading: false })
  },
)

it.each(['more', 'reload'] as const)(
  'retains expanded pages and cursors when renamed during %s',
  async (action) => {
    const s = setup()
    await s.ui.refresh()
    await s.ui.action('a', 'more')
    const before = s.ui.rows()
    const late = deferred<PageSessionMeta>()
    s.list.mockImplementationOnce(() => late.promise)
    const pending = s.ui.action('a', action)
    await Promise.resolve()
    const renamed = { ...row(7), title: 'Renamed on page two', titleSource: 'user' as const }
    s.ui.patch(renamed)
    await s.ui.refresh()
    late.resolve({
      items: action === 'reload' ? before.slice(0, 5) : [row(10)],
      total: 17,
      revision: 'v1',
      next: action === 'reload' ? '5' : '11',
    })
    await pending
    expect(s.ui.snapshot().groups[0]).toMatchObject({
      items: before.map((item) => (item.sessionId === renamed.sessionId ? renamed : item)),
      opened: true,
      loading: false,
      stale: false,
      next: '10',
      total: 17,
    })
    await s.ui.action('a', 'more')
    expect(s.list).toHaveBeenLastCalledWith({ sidebar: { groupId: 'a' }, limit: 5, cursor: '10' })
    expect(s.ui.rows()).toHaveLength(15)
    expect(s.ui.rows()[7]).toEqual(renamed)
    await s.ui.action('a', 'collapse')
    expect(s.ui.rows()).toHaveLength(5)
    expect(s.ui.snapshot().groups[0]?.next).toBe('5')
  },
)

it('does not let an invalidated response finish a newer request or affect another group', async () => {
  const s = setup()
  await s.ui.refresh()
  await s.ui.action('b', 'toggle')
  const old = deferred<PageSessionMeta>(),
    other = deferred<PageSessionMeta>(),
    fresh = deferred<PageSessionMeta>()
  s.list.mockImplementationOnce(() => old.promise).mockImplementationOnce(() => other.promise)
  const oldRequest = s.ui.action('a', 'reload'),
    otherRequest = s.ui.action('b', 'more')
  await Promise.resolve()
  s.ui.patch({ ...row(0), title: 'Renamed', titleSource: 'user' })
  s.list.mockImplementationOnce(() => fresh.promise)
  const freshRequest = s.ui.action('a', 'more')
  await Promise.resolve()
  old.resolve({ items: [row(0)], total: 17, revision: 'v1' })
  await oldRequest
  expect(s.ui.snapshot().groups.map((group) => group.loading)).toEqual([true, true])
  expect(s.ui.rows()[0]?.title).toBe('Renamed')
  // A row outside the loaded pages must not cancel either request.
  s.ui.patch({ ...row(16), title: 'Not loaded', titleSource: 'user' })
  other.resolve({ items: [row(5, 'b')], total: 17, revision: 'v1', next: '6' })
  fresh.resolve({ items: [row(5)], total: 17, revision: 'v1', next: '6' })
  await Promise.all([freshRequest, otherRequest])
  expect(s.ui.snapshot().groups.map((group) => [group.items.length, group.loading, group.next])).toEqual([
    [6, false, '6'],
    [6, false, '6'],
  ])
  expect(s.ui.rows()[0]?.title).toBe('Renamed')
})

it('retries a failed first-page refresh even when already loaded without a next cursor', async () => {
  const s = setup()
  const page = { items: [row(0), row(1)], total: 2, revision: 'v1' }
  s.list.mockResolvedValue(page)
  await s.ui.refresh()
  s.list.mockRejectedValueOnce(new Error('offline'))
  await s.ui.refresh(true)
  expect(s.ui.snapshot().groups[0]).toMatchObject({
    loaded: true,
    stale: false,
    error: 'Failed',
    items: page.items,
  })
  await s.ui.action('a', 'retry')
  expect(s.list).toHaveBeenLastCalledWith({ sidebar: { groupId: 'a' }, limit: 5 })
  expect(s.ui.snapshot().groups[0]?.error).toBeUndefined()
  expect(s.ui.rows()).toEqual(page.items)
})

it.each(['one page', 'three pages', 'retry'] as const)(
  'rereads metadata on focus even when the paging revision is unchanged (%s)',
  async (scenario) => {
    const renders: PageSessionMeta['items'][] = []
    const s = setup(() => renders.push(s.ui.rows()))
    await s.ui.refresh()
    if (scenario !== 'one page') {
      await s.ui.action('a', 'more')
      await s.ui.action('a', 'more')
    }
    const before = s.ui.rows()
    const renamed = { ...row(0), title: 'Renamed elsewhere', titleSource: 'user' as const }
    const after =
      scenario === 'one page'
        ? [renamed]
        : [renamed, ...before.slice(1, 14), { ...row(14), title: 'Renamed on page three' }]
    let fail = scenario === 'retry'
    s.list.mockClear().mockImplementation(async (input) => {
      if (fail && input.cursor === '10') throw new Error('offline')
      if (scenario === 'one page') return { items: [renamed], total: 1, revision: 'v1' }
      const page = await s.page(input)
      const start = Number(input.cursor ?? 0)
      return { ...page, items: after.slice(start, start + 5).map((item) => ({ ...item })) }
    })
    renders.length = 0
    await s.ui.refresh()
    expect(s.list).not.toHaveBeenCalled()
    const focus = s.ui.refresh(true)
    expect(s.ui.refresh(true)).toBe(focus)
    await focus
    if (fail) {
      expect(s.ui.snapshot().groups[0]).toMatchObject({
        items: before,
        next: '15',
        error: 'Failed',
        stale: false,
      })
      fail = false
      await s.ui.action('a', 'retry')
    }
    expect(s.ui.rows()).toEqual(after)
    for (const items of renders) expect(items).toEqual(items[0]?.title ? after : before)
    expect(s.list.mock.calls.every(([input]) => input.sidebar.groupId === 'a' && input.cursor !== '15')).toBe(
      true,
    )
    expect(s.ui.snapshot()).toMatchObject({
      loading: false,
      groups: [expect.objectContaining({ loading: false }), expect.anything()],
    })
    expect(s.ui.snapshot().groups[0]?.error).toBeUndefined()
    if (scenario !== 'one page') {
      expect(s.ui.rows()[7]).toBe(before[7])
      expect(s.ui.snapshot().groups[0]?.next).toBe('15')
    }
    s.ui.invalidateSession('a0')
    s.revision('v2')
    s.list.mockResolvedValueOnce({ items: [], total: 0, revision: 'v2' })
    await s.ui.refresh()
    expect(s.ui.rows()).toEqual([])
    expect(s.ui.snapshot().groups[0]).toMatchObject({ stale: false, loading: false, total: 0 })
  },
)

it.each([
  [true, 5],
  [true, 10],
  [false, 5],
  [false, 10],
] as const)('queues more during refresh(%s) with %i rows and uses fresh cursors', async (metadata, shown) => {
  const s = setup()
  await s.ui.refresh()
  if (shown === 10) await s.ui.action('a', 'more')
  expect(s.ui.rows()).toHaveLength(shown)
  const summary = deferred<SessionGroupsResult>(),
    page = deferred<PageSessionMeta>()
  if (!metadata) s.revision('v2')
  const updated = await s.groups()
  s.groups.mockClear()
  s.list.mockClear()
  s.groups.mockImplementationOnce(() => summary.promise)
  s.list.mockImplementationOnce(() => page.promise)
  const refresh = s.ui.refresh(metadata)
  expect(s.ui.refresh(metadata)).toBe(refresh)
  expect(s.ui.snapshot().groups[0]).toMatchObject({ loading: true, refreshing: true })
  const more = s.ui.action('a', 'more')
  await Promise.resolve()
  expect(s.list).not.toHaveBeenCalled()
  summary.resolve(updated)
  await vi.waitFor(() => expect(s.list).toHaveBeenCalledTimes(1))
  expect(s.ui.refresh(metadata)).toBe(refresh)
  expect(s.ui.snapshot().groups[0]?.refreshing).toBe(true)
  const moreDuringRows = s.ui.action('a', 'more')
  const items = Array.from({ length: 11 }, (_, i) => row(100 + i))
  const fresh = { total: 11, revision: 'v2' }
  s.list.mockResolvedValueOnce({ ...fresh, items: items.slice(5, 10), next: 'fresh-10' })
  if (shown === 10) s.list.mockResolvedValueOnce({ ...fresh, items: items.slice(10) })
  page.resolve({ ...fresh, items: items.slice(0, 5), next: 'fresh-5' })
  await Promise.all([refresh, more, moreDuringRows])
  expect(s.groups).toHaveBeenCalledTimes(1)
  const request = { sidebar: { groupId: 'a' }, limit: 5 }
  expect(s.list.mock.calls).toEqual([
    [request],
    [{ ...request, cursor: 'fresh-5' }],
    ...(shown === 10 ? [[{ ...request, cursor: 'fresh-10' }]] : []),
  ])
  expect(s.ui.rows()).toEqual(items.slice(0, shown + 5))
  expect(s.ui.snapshot().groups[0]).toMatchObject({
    loading: false,
    next: shown === 5 ? 'fresh-10' : undefined,
  })
})

it.each([
  [5, 'append first', 'success'],
  [5, 'summary first', 'success'],
  [15, 'summary first', 'success'],
  [5, 'summary first', 'other groups finished'],
  [5, 'append first', 'failure'],
  [5, 'summary first', 'failure'],
  [5, 'append first', 'stale then patch'],
  [15, 'summary first', 'patch'],
  [5, 'summary first', 'stale'],
] as const)(
  'keeps an actual append busy when a focus refresh starts during its response (%i rows, %s, %s)',
  async (shown, order, outcome) => {
    const others = outcome === 'other groups finished' ? Array.from({ length: 9 }, (_, i) => `b${i}`) : []
    const applied = deferred<void>()
    let observe = false
    const s = setup(
      () => {
        if (observe) applied.resolve()
      },
      undefined,
      ['a', ...others],
    )
    const group = () => s.ui.snapshot().groups[0]
    await s.ui.refresh()
    for (const id of others) await s.ui.action(id, 'toggle')
    for (let count = 5; count < shown; count += 5) await s.ui.action('a', 'more')
    const page = deferred<PageSessionMeta>(),
      summary = deferred<SessionGroupsResult>()
    const initial = await s.groups()
    s.list
      .mockImplementationOnce(() => page.promise)
      .mockImplementation(async (input) => {
        const result = await s.page(input)
        return { ...result, items: result.items.map((item) => ({ ...item, title: 'Remote' })) }
      })
    const more = s.ui.action('a', 'more')
    await Promise.resolve()
    s.groups.mockImplementationOnce(() => summary.promise)
    const refresh = s.ui.refresh(true)
    expect(group()).toMatchObject({ loading: true, refreshing: false })
    await Promise.resolve()
    if (order === 'summary first') {
      observe = true
      summary.resolve(initial)
      await applied.promise
      if (others.length)
        await vi.waitFor(() =>
          expect(
            s.ui
              .snapshot()
              .groups.slice(1)
              .every((g) => g.items[0]?.title === 'Remote'),
          ).toBe(true),
        )
      expect(group()).toMatchObject({ loading: true, refreshing: false })
    }
    if (outcome === 'failure') {
      page.reject(new Error('offline'))
      await more
      expect(group()?.error).toBe('Failed')
    } else if (outcome === 'stale' || outcome === 'stale then patch') {
      page.reject(staleCursor)
      await Promise.resolve()
    } else {
      page.resolve(await s.page({ sidebar: { groupId: 'a' }, cursor: String(shown) }))
      if (order === 'append first') await more
    }
    const patch = outcome === 'patch' || outcome === 'stale then patch'
    if (patch) s.ui.patch({ ...row(0), title: 'Local', titleSource: 'user' })
    if (order === 'append first') summary.resolve(initial)
    await Promise.all([more, refresh])
    if (patch) {
      expect(group()?.items[0]?.title).toBe('Local')
      expect(group()?.items).toHaveLength(shown)
      await s.ui.refresh(true)
    } else {
      if (outcome === 'failure' && group()?.error) await s.ui.action('a', 'retry')
      expect(group()?.items).toHaveLength(Math.min(shown + 5, 17))
    }
    expect(group()?.items.every((item) => item.title === 'Remote')).toBe(true)
    expect(group()?.error).toBeUndefined()
    expect(group()?.loading).toBe(false)
  },
)

it.each([
  ['more', 1],
  ['more', 2],
  ['collapse', 1],
  ['collapse', 2],
] as const)('preserves a late %s while rereading page %i of an expanded group', async (action, heldPage) => {
  const s = setup()
  await s.ui.refresh()
  await s.ui.action('a', 'more')
  expect(s.ui.rows()).toHaveLength(10)
  s.revision('v2')
  const first = { items: Array.from({ length: 5 }, (_, i) => row(i)), total: 17, revision: 'v2', next: '5' }
  const page = deferred<PageSessionMeta>()
  if (heldPage === 2) s.list.mockResolvedValueOnce(first)
  s.list.mockImplementationOnce(() => page.promise)
  const refresh = s.ui.refresh(true)
  await vi.waitFor(() => expect(s.list).toHaveBeenCalledTimes(heldPage + 2))
  expect(s.ui.snapshot().groups[0]?.refreshing).toBe(true)
  const intent = s.ui.action('a', action)
  page.resolve(
    heldPage === 1 ? first : { ...first, items: Array.from({ length: 5 }, (_, i) => row(i + 5)), next: '10' },
  )
  await Promise.all([refresh, intent])
  expect(s.ui.rows()).toHaveLength(action === 'more' ? 15 : 5)
  expect(s.ui.snapshot().groups[0]).toMatchObject({ loading: false, next: action === 'more' ? '15' : '5' })
})

it.each([
  [1, 0],
  [2, 0],
  [1, 100],
  [2, 100],
] as const)(
  'fences page %i from an unchanged summary when a rename arrives (offset %i)',
  async (heldPage, offset) => {
    const s = setup()
    await s.ui.refresh()
    await s.ui.action('a', 'more')
    s.list.mockImplementation(async (input) => {
      const start = Number(input.cursor ?? 0)
      return {
        items: Array.from({ length: Math.min(5, 17 - start) }, (_, i) => row(offset + start + i)),
        total: 17,
        revision: 'v2',
        ...(start + 5 < 17 ? { next: String(start + 5) } : {}),
      }
    })
    const first = {
      items: Array.from({ length: 5 }, (_, i) => row(offset + i)),
      total: 17,
      revision: 'v2',
      next: '5',
    }
    const page = deferred<PageSessionMeta>()
    if (heldPage === 2) s.list.mockResolvedValueOnce(first)
    s.list.mockImplementationOnce(() => page.promise)
    const refresh = s.ui.refresh(true)
    await vi.waitFor(() => expect(s.list).toHaveBeenCalledTimes(heldPage + 2))
    s.ui.patch({ ...row(0), title: 'Renamed during metadata refresh' })
    page.resolve(
      heldPage === 1
        ? first
        : { ...first, items: Array.from({ length: 5 }, (_, i) => row(offset + i + 5)), next: '10' },
    )
    await refresh
    expect(s.ui.rows()).toHaveLength(10)
    expect(s.ui.rows()[0]?.title).toBe('Renamed during metadata refresh')
    expect(s.ui.snapshot().groups[0]).toMatchObject({
      next: '10',
      revision: 'v1',
      total: 17,
      loaded: true,
      stale: false,
      loading: false,
    })
    expect(s.ui.snapshot().groups[0]?.error).toBeUndefined()
    await s.ui.action('a', 'more')
    expect(s.ui.rows()).toHaveLength(15)
    expect(s.ui.snapshot().groups[0]?.next).toBe('15')
    expect(s.ui.rows().map((item) => item.sessionId)).toEqual(
      Array.from({ length: 15 }, (_, i) => `a${offset + i}`),
    )
  },
)

it.each(['collapse', 'toggle', 'reset', 'remove'] as const)(
  'cancels a queued more after %s during a focus refresh',
  async (action) => {
    const s = setup()
    await s.ui.refresh()
    const summary = deferred<SessionGroupsResult>()
    const initial = await s.groups()
    s.groups.mockImplementationOnce(() => summary.promise)
    const refresh = s.ui.refresh(true)
    const more = s.ui.action('a', 'more')
    if (action === 'reset') s.ui.reset()
    else if (action !== 'remove') await s.ui.action('a', action)
    summary.resolve(
      action === 'remove'
        ? { ...initial, items: initial.items.filter((group) => group.groupId !== 'a') }
        : initial,
    )
    await Promise.all([refresh, more])
    // Collapsing to the first page keeps the group open, so its metadata read still completes.
    expect(s.list).toHaveBeenCalledTimes(action === 'collapse' ? 2 : 1)
    expect(s.list.mock.calls.every(([input]) => input.cursor === undefined)).toBe(true)
    if (action === 'collapse') expect(s.ui.rows()).toHaveLength(5)
  },
)

it.each(['summary', 'page'] as const)(
  'does not append with an old cursor after a failed %s refresh',
  async (phase) => {
    const s = setup()
    await s.ui.refresh()
    const summary = deferred<SessionGroupsResult>()
    const initial = await s.groups()
    s.groups.mockImplementationOnce(() => summary.promise)
    if (phase === 'page') s.list.mockRejectedValueOnce(new Error('offline'))
    const refresh = s.ui.refresh(true)
    const more = s.ui.action('a', 'more')
    if (phase === 'summary') summary.reject(new Error('offline'))
    else summary.resolve(initial)
    await Promise.all([refresh, more])
    expect(s.list.mock.calls.every(([input]) => input.cursor === undefined)).toBe(true)
    expect(s.ui.rows()).toHaveLength(5)
  },
)

it('waits for changes received during a summary read and preserves a queued metadata refresh', async () => {
  const loading: boolean[] = []
  const s = setup(() => loading.push(s.ui.snapshot().groups[0]?.loading === true))
  await s.ui.refresh()
  loading.length = 0
  const late = deferred<SessionGroupsResult>()
  s.groups.mockImplementationOnce(() => late.promise)
  const pending = s.ui.refresh()
  await Promise.resolve()
  expect(s.ui.snapshot().groups[0]?.refreshing).toBe(true)
  s.ui.invalidateSession('a0')
  expect(s.ui.snapshot().groups[0]).toMatchObject({ stale: true, loading: true, refreshing: false })
  const metadata = s.ui.refresh(true)
  s.list.mockResolvedValueOnce({ items: [row(99)], total: 1, revision: 'v2' })
  s.revision('v2')
  late.resolve({ items: [], ready: true })
  await Promise.all([pending, metadata])
  expect(s.ui.rows()).toEqual([row(99)])
  expect(s.ui.snapshot().loading).toBe(false)
  expect(s.ui.snapshot().groups[0]).toMatchObject({ loading: false, stale: false, revision: 'v2' })
  expect(loading.at(-1)).toBe(false)
  expect(loading.slice(0, -1).every(Boolean)).toBe(true)
})

it('opens the created session group without rereading a freshly loaded first page', async () => {
  const s = setup()
  await s.ui.refresh()
  s.ui.invalidateSession('a99')
  s.list.mockResolvedValueOnce({ items: [row(99)], total: 1, revision: 'v2' })
  s.revision('v2')
  await s.ui.created('a')
  expect(s.ui.rows()).toEqual([row(99)])
  expect(s.list).toHaveBeenCalledTimes(2)
  await s.ui.created('b')
  expect(s.ui.snapshot().groups[1]).toMatchObject({ opened: true, loaded: true, loading: false })
})

it.each(['first page', 'continuation', 'stale cursor'] as const)(
  'keeps expanded rows and retries every page after a failed refresh %s',
  async (failedPage) => {
    const s = setup()
    await s.ui.refresh()
    await s.ui.action('a', 'more')
    const before = s.ui.rows()
    s.revision('v2')
    if (failedPage !== 'first page')
      s.list.mockResolvedValueOnce({ items: before.slice(0, 5), total: 17, revision: 'v2', next: 'expired' })
    s.list.mockRejectedValueOnce(
      failedPage === 'stale cursor'
        ? { data: { code: 'SESSION_SIDEBAR_CURSOR_STALE' } }
        : new Error('offline'),
    )
    await s.ui.refresh()
    expect(s.ui.rows()).toEqual(before)
    expect(s.ui.snapshot().groups[0]).toMatchObject({
      error: failedPage === 'stale cursor' ? 'Invalid page' : 'Failed',
      loading: false,
      stale: false,
      next: '10',
    })
    const pending = deferred<PageSessionMeta>()
    s.list.mockClear().mockImplementationOnce(() => pending.promise)
    const retry = s.ui.action('a', 'retry')
    await vi.waitFor(() => expect(s.ui.snapshot().groups[0]?.loading).toBe(true))
    expect(s.ui.rows()).toEqual(before)
    const renamed = { ...row(7), title: 'Renamed during retry', titleSource: 'user' as const }
    s.ui.patch(renamed)
    pending.resolve({ items: before.slice(0, 5), total: 17, revision: 'v2', next: '5' })
    await retry
    expect(s.list.mock.calls.map(([input]) => input.cursor)).toEqual([undefined, '5'])
    expect(s.ui.rows()).toEqual([...before.slice(0, 7), renamed, ...before.slice(8)])
    expect(s.ui.snapshot().groups[0]).toMatchObject({ next: '10', revision: 'v2', stale: false })
    expect(s.ui.snapshot().groups[0]?.error).toBeUndefined()
  },
)

it.each([
  [10, 'keep'],
  [5, 'toggle'],
  [15, 'toggle'],
] as const)(
  'respects the user choice with %i rows during a created session reread (%s)',
  async (shown, action) => {
    const s = setup()
    await s.ui.refresh()
    for (let count = 5; count < shown; count += 5) await s.ui.action('a', 'more')
    expect(s.ui.rows()).toHaveLength(shown)
    s.revision('v2')
    if (action === 'toggle') {
      const late = deferred<PageSessionMeta>()
      s.list.mockClear().mockImplementationOnce(() => late.promise)
      const created = s.ui.created('a')
      await vi.waitFor(() => expect(s.list).toHaveBeenCalledTimes(1))
      await s.ui.action('a', 'toggle')
      late.resolve(rereadPage([100, 0, 1, 2, 3], 'first'))
      await created
      expect(s.ui.snapshot().groups[0]).toMatchObject({ opened: false, loading: false, items: [] })
      expect(s.list).toHaveBeenCalledTimes(1)
      return
    }
    await s.ui.created('a')
    expect(s.ui.rows()).toHaveLength(10)
    expect(s.ui.snapshot().groups[0]).toMatchObject({
      opened: true,
      stale: false,
      next: '10',
      revision: 'v2',
    })
  },
)

it('keeps the pages a user had open when a message rereads the group', async () => {
  const s = setup()
  await s.ui.refresh()
  await s.ui.action('a', 'more')
  await s.ui.action('a', 'more')
  expect(s.ui.rows()).toHaveLength(15)
  // 发消息会让该组失效：列表刷新重读首页后，用户展开的页数要补回来，不能折回收起状态。
  s.ui.invalidateSession('a0')
  s.revision('v2')
  await s.ui.refresh()
  expect(s.ui.rows()).toHaveLength(15)
  expect(s.ui.snapshot().groups[0]).toMatchObject({
    opened: true,
    stale: false,
    revision: 'v2',
    next: '15',
  })
})

it.each(['revision', 'metadata', 'reset', 'message'] as const)(
  'bounds background reads across open groups and fences obsolete work on %s',
  async (action) => {
    const shown = action === 'metadata' ? 5 : 15
    const workspaces = Array.from({ length: 16 }, (_, i) => `workspace-${i}-`)
    const ids = [...workspaces]
    const s = setup(undefined, undefined, ids)
    await s.ui.refresh()
    for (const { groupId, opened } of s.ui.snapshot().groups) {
      if (!opened) await s.ui.action(groupId, 'toggle')
      for (let count = 5; count < shown; count += 5) await s.ui.action(groupId, 'more')
    }
    ids.unshift('pinned')
    if (action !== 'metadata') s.revision('v2')
    const started = deferred<void>(),
      release = deferred<void>(),
      slow = deferred<void>(),
      advanced = deferred<void>()
    const reads: string[] = []
    let active = 0,
      peak = 0,
      held: string | undefined,
      failed: string | undefined,
      waiting: string | undefined
    s.list.mockImplementation(async (input) => {
      const id = input.sidebar.groupId
      reads.push(id)
      peak = Math.max(peak, ++active)
      started.resolve()
      try {
        const page = await s.page(input)
        await release.promise
        if (id === held) await slow.promise
        if (id === failed) throw new Error('offline')
        if (id === waiting) advanced.resolve()
        return { ...page, items: page.items.map((item) => ({ ...item, title: 'Refreshed' })) }
      } finally {
        active--
      }
    })
    const refresh = s.ui.refresh(true)
    await started.promise
    expect(active).toBeGreaterThan(1)
    expect(active).toBeLessThanOrEqual(8)
    const initial = [...reads]
    const [closed, renamed, reopened, collapsed, more] = workspaces.filter((id) => !initial.includes(id))
    if (!closed || !renamed || !reopened || !collapsed || !more) throw new Error('Expected queued groups')
    if (action === 'reset' || action === 'message') {
      s.revision('v3')
      const next = await s.groups()
      s.groups.mockImplementationOnce(async () => {
        s.list.mockImplementation(s.page)
        return next
      })
      if (action === 'reset') {
        s.ui.reset()
        await s.ui.refresh(true)
        s.list.mockClear()
      } else s.ui.invalidateSession(row(0, closed).sessionId, undefined, [], closed)
      release.resolve()
      await refresh
      expect(reads).toEqual(initial)
      if (action === 'reset') expect(s.list).not.toHaveBeenCalled()
      expect(s.ui.snapshot().groups.every((group) => group.revision === 'v3' && !group.loading)).toBe(true)
      return
    }
    const view = (id: string) => s.ui.snapshot().groups.find((group) => group.groupId === id)
    const [inFlight, failure] = workspaces.filter((id) => initial.includes(id))
    if (!inFlight || !failure) throw new Error('Expected concurrent workspace reads')
    held = inFlight
    failed = failure
    waiting = more
    expect(view(more)).toMatchObject({ loading: true, refreshing: true, next: String(shown) })
    const expand = s.ui.action(more, 'more')
    await s.ui.action(closed, 'toggle')
    const index = shown === 5 ? 2 : 7
    for (const id of [renamed, inFlight])
      s.ui.patch({ ...row(index, id), title: 'Saved', titleSource: 'user' })
    await s.ui.action(reopened, 'toggle')
    s.list.mockImplementationOnce(s.page)
    await s.ui.action(reopened, 'toggle')
    if (shown > 5) s.list.mockImplementationOnce(s.page)
    await s.ui.action(collapsed, 'collapse')
    release.resolve()
    await advanced.promise
    slow.resolve()
    await Promise.all([refresh, expand])
    expect(peak).toBeLessThanOrEqual(8)
    for (const id of [closed, reopened, collapsed]) expect(reads).not.toContain(id)
    if (action === 'metadata') expect(reads).not.toContain(renamed)
    expect(view(closed)).toMatchObject({ opened: false, items: [] })
    for (const id of [reopened, collapsed]) expect(view(id)?.items).toHaveLength(5)
    for (const id of [renamed, inFlight]) {
      const revision = action === 'revision' ? 'v2' : 'v1'
      expect(view(id)).toMatchObject({ stale: false, loading: false, next: String(shown), revision })
      expect(view(id)?.items[index]?.title).toBe('Saved')
      expect(view(id)?.error).toBeUndefined()
    }
    expect(view(failure)).toMatchObject({ error: 'Failed', next: String(shown), revision: 'v1' })
    expect(view('pinned')?.loaded).toBe(true)
    for (const id of workspaces) {
      if ([closed, renamed, reopened, collapsed, inFlight, failure].includes(id)) continue
      const group = view(id)
      expect(group).toMatchObject({ loading: false, refreshing: false, stale: false })
      expect(group?.items).toHaveLength(id === more ? Math.min(shown + 5, 17) : shown)
      expect(group?.items.every((item) => item.title === 'Refreshed')).toBe(true)
    }
  },
)

const staleCursor = { data: { code: 'SESSION_SIDEBAR_CURSOR_STALE' } }

it('recovers from a stale cursor and restores the pages requested by the more action', async () => {
  const lengths: number[] = []
  const s = setup(() => lengths.push(s.ui.rows().length))
  await s.ui.refresh()
  await s.ui.action('a', 'more')
  lengths.length = 0
  s.list.mockRejectedValueOnce(staleCursor)
  await s.ui.action('a', 'more')
  expect(s.ui.rows()).toHaveLength(15)
  expect(s.ui.snapshot().groups[0]).toMatchObject({ stale: false, loading: false })
  expect(s.list.mock.calls.slice(-3).map(([input]) => input.cursor)).toEqual([undefined, '5', '10'])
  expect([...new Set(lengths)]).toEqual([10, 15])
  expect(lengths.at(-1)).toBe(15)
})

it.each([
  ['more', 5, 2],
  ['more', 15, 4],
  ['already stale', 15, 4],
  ['created', 15, 3],
] as const)(
  'retains the snapshot on page two failure during %s with %i rows and retries %i pages',
  async (source, shown, target) => {
    const renders: PageSessionMeta['items'][] = []
    const s = setup(() => renders.push(s.ui.rows()))
    await s.ui.refresh()
    if (shown === 15) {
      await s.ui.action('a', 'more')
      await s.ui.action('a', 'more')
    }
    const before = s.ui.rows()
    renders.length = 0
    s.revision('v2')
    if (source === 'more') s.list.mockRejectedValueOnce(staleCursor)
    else s.ui.invalidateSession('a0')
    s.list
      .mockResolvedValueOnce(rereadPage([100, 0, 1, 2, 3], 'first'))
      .mockRejectedValueOnce(new Error('offline'))
    if (source === 'created') await s.ui.created('a')
    else await s.ui.action('a', 'more')
    expect(s.ui.snapshot().groups[0]).toMatchObject({
      items: before,
      total: 17,
      next: String(shown),
      revision: 'v1',
      stale: false,
      loading: false,
      error: 'Failed',
    })
    const pages = [...rereadPages(), rereadPage([14, 15, 16, 17, 18], 'fourth')].slice(0, target)
    for (const page of pages) s.list.mockResolvedValueOnce(page)
    await s.ui.action('a', 'retry')
    const after = pages.flatMap((page) => page.items)
    expect(s.ui.rows()).toEqual(after)
    expect(s.ui.snapshot().groups[0]?.error).toBeUndefined()
    for (const items of renders) expect(items).toEqual(items[0]?.sessionId === 'a100' ? after : before)
  },
)

it.each(['collapse', 'patch', 'duplicate'] as const)(
  'owns the pending stale recovery through a late %s on page two',
  async (action) => {
    const busy: boolean[] = []
    const s = setup(() => busy.push(s.ui.snapshot().groups[0]?.loading === true))
    await s.ui.refresh()
    await s.ui.action('a', 'more')
    await s.ui.action('b', 'toggle')
    const before = s.ui.rows().slice(0, 10)
    const late = deferred<PageSessionMeta>()
    s.ui.invalidateSession('a0')
    busy.length = 0
    s.list
      .mockClear()
      .mockResolvedValueOnce(rereadPage([100, 0, 1, 2, 3], 'first'))
      .mockImplementationOnce(() => late.promise)
    const more = s.ui.action('a', 'more')
    await vi.waitFor(() => expect(s.list).toHaveBeenCalledTimes(2))
    expect(busy.at(-1)).toBe(true)
    expect(s.ui.snapshot().groups.map((group) => group.loading)).toEqual([true, false])
    const renamed = { ...row(7), title: 'Renamed on page two', titleSource: 'user' as const }
    let duplicate: Promise<void> | undefined
    if (action === 'collapse') await s.ui.action('a', 'collapse')
    else if (action === 'patch') s.ui.patch(renamed)
    else {
      duplicate = s.ui.action('a', 'more')
      s.list.mockResolvedValueOnce(rereadPage([9, 10, 11, 12, 13], 'third'))
    }
    late.resolve(rereadPage([4, 5, 6, 7, 8], 'second'))
    await Promise.all([more, duplicate])
    if (action === 'collapse') expect(s.ui.snapshot().groups[0]?.items).toHaveLength(5)
    else if (action === 'patch') {
      before[7] = renamed
      expect(s.ui.snapshot().groups[0]).toMatchObject({
        items: before,
        next: '10',
        total: 17,
        revision: 'v1',
        loaded: true,
        stale: false,
        loading: false,
      })
      expect(s.ui.snapshot().groups[0]?.error).toBeUndefined()
      s.list.mockClear().mockRejectedValueOnce(staleCursor)
      await s.ui.action('a', 'more')
      expect(s.list.mock.calls.map(([input]) => input.cursor)).toEqual(['10', undefined, '5', '10'])
      expect(s.ui.snapshot().groups[0]?.items).toHaveLength(15)
    } else {
      expect(s.list.mock.calls.map(([input]) => input.cursor)).toEqual([undefined, 'first', 'second'])
      expect(s.ui.snapshot().groups[0]?.items).toEqual(rereadPages().flatMap((page) => page.items))
      expect(busy.slice(0, -1).every(Boolean)).toBe(true)
    }
    expect(busy.at(-1)).toBe(false)
    expect(s.ui.snapshot().groups[0]?.loading).toBe(false)
    expect(s.ui.snapshot().groups[1]?.items).toHaveLength(5)
  },
)

it('fences in-flight pages on reconnect and local messages without replacing manual selection', async () => {
  const s = setup()
  await s.ui.refresh()
  const late = deferred<PageSessionMeta>()
  s.list.mockImplementationOnce(() => late.promise)
  const loading = s.ui.action('a', 'more')
  await Promise.resolve()
  s.ui.invalidateSession('a0')
  late.resolve({ items: [row(5)], total: 17, revision: 'v1' })
  await loading
  expect(s.ui.rows()).toHaveLength(5)
  const afterReset = deferred<SessionGroupsResult>()
  s.groups.mockImplementationOnce(() => afterReset.promise)
  const refresh = s.ui.refresh()
  await Promise.resolve()
  s.ui.reset()
  afterReset.resolve({ items: [], ready: true })
  await refresh
  expect(s.ui.snapshot().groups).toHaveLength(2)
  await s.ui.action('b', 'toggle')
  await s.ui.refresh()
  expect(s.ui.snapshot().groups[1]?.opened).toBe(true)
})

it('waits for all summaries before default expansion and does not override a manual choice', async () => {
  const s = setup()
  s.ready(false)
  await s.ui.refresh()
  expect(s.list).not.toHaveBeenCalled()
  await s.ui.action('b', 'toggle')
  s.ready(true)
  await s.ui.refresh()
  expect(s.ui.snapshot().groups.map((g) => g.opened)).toEqual([false, true])
  expect(s.list).toHaveBeenCalledTimes(1)
  const second = setup()
  second.ready(false)
  await second.ui.refresh()
  second.ready(true)
  await second.ui.refresh()
  expect(second.ui.snapshot().groups.map((g) => g.opened)).toEqual([true, false])
})

it('shows the pinned area open without taking the default expansion from the first workspace', async () => {
  const s = setup()
  const summary = s.groups.getMockImplementation()!
  s.groups.mockImplementation(async () => {
    const result = await summary()
    return { ...result, items: [{ ...result.items[0]!, groupId: 'pinned', total: 2 }, ...result.items] }
  })
  await s.ui.refresh()
  expect(s.ui.snapshot().groups.map((g) => [g.groupId, g.opened, g.items.length])).toEqual([
    ['pinned', true, 5],
    ['a', true, 5],
    ['b', false, 0],
  ])
  expect(s.list.mock.calls.map(([input]) => input.sidebar.groupId).sort()).toEqual(['a', 'pinned'])
  // A pin changes the revision of both groups; one refresh rereads each of them.
  s.revision('v2')
  await s.ui.refresh()
  expect(
    s.list.mock.calls
      .map(([input]) => input.sidebar.groupId)
      .slice(2)
      .sort(),
  ).toEqual(['a', 'pinned'])
})

it('never expands the chats group by default, only the first workspace', async () => {
  const groups = vi.fn(
    async (): Promise<SessionGroupsResult> => ({
      ready: true,
      items: [
        {
          groupId: 'chats',
          workspaceId: 'chats',
          total: 3,
          lastMessageAt: null,
          revision: 'v1',
          ready: true,
        },
        { groupId: 'a', workspaceId: 'a', total: 17, lastMessageAt: null, revision: 'v1', ready: true },
      ],
    }),
  )
  const list = vi.fn(
    async (input: { sidebar: { groupId: string } }): Promise<PageSessionMeta> => ({
      items: [row(0, input.sidebar.groupId)],
      total: 1,
      revision: 'v1',
    }),
  )
  const ui = createSidebarPagination(
    { groups, list },
    () => {},
    () => 'Failed',
    (group) => group.workspaceId === 'chats',
  )
  await ui.refresh()
  expect(ui.snapshot().groups.map((group) => [group.groupId, group.opened])).toEqual([
    ['chats', false],
    ['a', true],
  ])
})

const rereadPage = (ids: number[], next?: string, revision = 'v2'): PageSessionMeta => ({
  items: ids.map((id) => row(id)),
  total: 23,
  revision,
  ...(next === undefined ? {} : { next }),
})
const rereadPages = () => [
  rereadPage([100, 0, 1, 2, 3], 'first'),
  rereadPage([4, 5, 6, 7, 8], 'second'),
  rereadPage([9, 10, 11, 12, 13], 'third'),
]

it('rereads an expanded group off-screen and commits the pages in one render', async () => {
  const renders: PageSessionMeta['items'][] = []
  const s = setup(() => renders.push(s.ui.rows()))
  await s.ui.refresh()
  await s.ui.action('a', 'more')
  await s.ui.action('a', 'more')
  const before = s.ui.rows()
  expect(before).toHaveLength(15)
  s.revision('v2')
  for (const page of rereadPages()) s.list.mockResolvedValueOnce(page)
  renders.length = 0
  await s.ui.refresh()
  const after = s.ui.rows()
  expect(after).toEqual([row(100), ...before.slice(0, 14)])
  after.slice(1).forEach((item, index) => {
    expect(item).toBe(before[index])
  })
  for (const items of renders) expect(items).toEqual(items[0]?.sessionId === 'a100' ? after : before)
  expect(s.ui.snapshot().groups[0]).toMatchObject({ total: 23, next: 'third', opened: true, revision: 'v2' })
})

it.each([
  ['duplicate in the first page', 0, rereadPage([100, 0, 1, 2, 0], 'first')],
  ['duplicate in a continuation', 1, rereadPage([4, 5, 6, 7, 5], 'second')],
  ['duplicate across pages', 2, rereadPage([9, 10, 11, 12, 100], 'third')],
  ['repeated cursor', 1, rereadPage([4, 5, 6, 7, 8], 'first')],
  ['repeated final cursor', 2, rereadPage([9, 10, 11, 12, 13], 'second')],
  ['looping final cursor', 2, rereadPage([9, 10, 11, 12, 13], 'first')],
  ['empty first page with a cursor', 0, rereadPage([], 'first')],
  ['empty continuation with a cursor', 1, rereadPage([], 'second')],
  ['empty continuation without a cursor', 1, rereadPage([])],
  ['total change', 1, { ...rereadPage([4, 5, 6, 7, 8], 'second'), total: 19 }],
  ['revision change', 2, rereadPage([9, 10, 11, 12, 13], 'third', 'v3')],
] as const)('keeps the expanded group retryable on %s', async (_, index, invalid) => {
  const s = setup()
  await s.ui.refresh()
  await s.ui.action('a', 'more')
  await s.ui.action('a', 'more')
  const before = s.ui.rows()
  s.revision('v2')
  const pages = rereadPages()
  pages[index] = invalid
  for (const page of pages) s.list.mockResolvedValueOnce(page)
  await s.ui.refresh()
  const retained = s.ui.snapshot().groups[0]
  expect(retained).toMatchObject({ error: 'Invalid page', loading: false, stale: false })
  expect(retained).toMatchObject({ items: before, next: '15', total: 17, revision: 'v1' })
  s.list.mockReset()
  for (const page of rereadPages()) s.list.mockResolvedValueOnce(page)
  await s.ui.action('a', 'retry')
  expect(s.ui.snapshot().groups[0]).toMatchObject({
    items: [row(100), ...before.slice(0, 14)],
    next: 'third',
    revision: 'v2',
    stale: false,
    loading: false,
  })
  expect(s.ui.snapshot().groups[0]?.error).toBeUndefined()
})

it.each([14, 9, 0])('removes archived rows when a reread group shrinks to %i rows', async (remaining) => {
  const lengths: number[] = []
  let observe = () => {}
  const s = setup(() => observe())
  observe = () => lengths.push(s.ui.snapshot().groups[0]?.items.length ?? 0)
  let total = 15
  s.list.mockImplementation(
    async (input: { sidebar: { groupId: string }; cursor?: string }): Promise<PageSessionMeta> => {
      const start = Number(input.cursor ?? 0)
      return {
        items: Array.from({ length: Math.max(0, Math.min(5, total - start)) }, (_, i) =>
          row(start + i, input.sidebar.groupId),
        ),
        total,
        revision: 'v1',
        ...(start + 5 < total ? { next: String(start + 5) } : {}),
      }
    },
  )
  await s.ui.refresh()
  await s.ui.action('a', 'more')
  await s.ui.action('a', 'more')
  expect(s.ui.rows()).toHaveLength(15)
  // Archive changes may remove one row, an entire page, or the entire group.
  total = remaining
  s.revision('v2')
  lengths.length = 0
  await s.ui.refresh()
  expect(lengths.filter((length) => length === 5)).toEqual([])
  expect(s.ui.rows()).toHaveLength(remaining)
  expect(lengths.at(-1)).toBe(remaining)
})
