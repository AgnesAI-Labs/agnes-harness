/** @vitest-environment happy-dom */

import type {
  PackageCatalogPage,
  PackageInstalledDescriptor,
  PackageOperation,
  PackagePreview,
} from '@agnes/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { forgetInventory } from '../src/admin/plugins/admin/inventory-cache.js'
import { OperationBackoff, withOperationDesired } from '../src/admin/plugins/admin/operation-refresh.js'
import { PluginAdminPage } from '../src/admin/plugins/admin/page.js'
import { type AdminCatalogPage, PluginAdminApi } from '../src/admin/plugins/api.js'
import { ADMIN_FEATURES } from '../src/admin/plugins/types.js'
import { visibleRefresh } from '../src/visible-refresh.js'

afterEach(() => {
  forgetInventory()
  vi.restoreAllMocks()
  vi.useRealTimers()
  document.body.replaceChildren()
  sessionStorage.clear()
})

it('keeps newer catalog community data when an older background read finishes last', async () => {
  const context = {
    profile: 'community-refresh',
    clientId: 'web',
    permissions: ['packages.read'] as const,
    features: ['packages.community-discovery.v2', 'packages.community-discovery.v3'],
    readOnly: false,
  }
  const community = (
    totalReported: number,
    version: 2 | 3 = 3,
  ): NonNullable<PackageCatalogPage['communityIndex']> => ({
    state: 'ready',
    error: null,
    items: [
      {
        id: 'fixture/plugin',
        fullName: 'fixture/plugin',
        description: 'Fixture',
        versions: [
          {
            version: '1.0.0',
            source: { type: 'git', ref: `git:https://github.com/fixture/plugin.git#${'a'.repeat(40)}` },
            ...(version === 3 ? { compatibility: { kind: 'declared-compatible', range: '*' } } : {}),
          },
        ],
      },
    ],
    totalReported,
    lastSuccessAt: '2026-11-04T00:00:00.000Z',
    nextAttemptAt: null,
  })
  const overview = vi
    .spyOn(PluginAdminApi, 'overview')
    .mockResolvedValue({ context, inventory: { packages: [] } })
  vi.spyOn(PluginAdminApi.prototype, 'treeList').mockResolvedValue({ nodes: [] } as never)
  vi.spyOn(PluginAdminApi.prototype, 'surfaceLinks').mockResolvedValue({ surfaces: [] })
  vi.spyOn(PluginAdminApi.prototype, 'runtime').mockRejectedValue(new Error('optional'))
  vi.spyOn(PluginAdminApi.prototype, 'composition').mockRejectedValue(new Error('optional'))
  const catalog = vi
    .spyOn(PluginAdminApi.prototype, 'catalog')
    .mockResolvedValue({ items: [], nextCursor: null, community: community(1), communityVersion: 3 })
  for (const id of ['plugin-detail', 'source-dialog', 'plugin-confirm']) {
    const dialog = document.createElement('dialog')
    dialog.id = id
    document.body.append(dialog)
  }
  const page = new PluginAdminPage({
    surface: { host: document.body.appendChild(document.createElement('div')), render: () => null },
  })
  try {
    function deferredCatalog() {
      let resolve!: (page: AdminCatalogPage) => void
      const promise = new Promise<AdminCatalogPage>((complete) => {
        resolve = complete
      })
      return { promise, resolve }
    }
    await page.start()
    await page.selectTab('discover')
    expect(page.viewContext().state.community?.items[0]?.versions?.[0]).toHaveProperty(
      'compatibility.kind',
      'declared-compatible',
    )
    const initial = deferredCatalog()
    catalog.mockReturnValueOnce(initial.promise)
    const pending = page.viewContext().refreshCommunity()
    catalog.mockResolvedValueOnce({
      items: [],
      nextCursor: null,
      community: community(2, 2),
      communityVersion: 2,
    })
    await page.loadCatalog()
    initial.resolve({ items: [], nextCursor: null, community: community(1), communityVersion: 3 })
    await pending
    expect(page.viewContext().state.community?.totalReported).toBe(2)
    expect(page.viewContext().state.communityVersion).toBe(2)
    expect(page.viewContext().state.community?.items[0]?.versions?.[0]).not.toHaveProperty('compatibility')
    catalog.mockRejectedValueOnce(new Error('offline'))
    await page.viewContext().refreshCommunity()
    expect(page.viewContext().state.community?.totalReported).toBe(2)
    expect(page.viewContext().state.communityReadFailed).toBe(true)
    const afterLeaving = deferredCatalog()
    catalog.mockReturnValueOnce(afterLeaving.promise)
    const leaving = page.viewContext().refreshCommunity()
    await page.selectTab('installed')
    afterLeaving.resolve({ items: [], nextCursor: null, community: community(3), communityVersion: 3 })
    await leaving
    expect(page.viewContext().state.community?.totalReported).toBe(2)

    await page.selectTab('discover')
    const stale = page.viewContext()
    const afterReconnect = deferredCatalog()
    catalog.mockReturnValueOnce(afterReconnect.promise)
    const beforeReconnect = stale.refreshCommunity()
    expect(stale.state.communityVersion).toBe(3)
    const downgraded = { ...context, features: ['packages.community-discovery.v2'] }
    overview.mockResolvedValue({ context: downgraded, inventory: { packages: [] } })
    catalog.mockResolvedValue({
      items: [],
      nextCursor: null,
      community: community(4, 2),
      communityVersion: 2,
    })
    await page.refresh({ settled: true })
    afterReconnect.resolve({ items: [], nextCursor: null, community: community(3), communityVersion: 3 })
    await beforeReconnect
    expect(page.viewContext().state.context?.features).toEqual(downgraded.features)
    expect(page.viewContext().state.communityVersion).toBe(2)
    expect(page.viewContext().state.community?.totalReported).toBe(4)
    expect(page.viewContext().state.community?.items[0]?.versions?.[0]).not.toHaveProperty('compatibility')
  } finally {
    page.dispose()
  }
})

it.each(['new-content', 'same-content', 'blocked', 'trusted'] as const)(
  'reviews an installed source as an update: %s',
  async (mode) => {
    const row = {
      id: '@fixture/community',
      version: '1.0.0',
      integrity: `sha256-${'a'.repeat(64)}`,
      contributions: [],
      desired: 'installed-disabled',
      actual: 'not-running',
      trusted: mode === 'trusted',
      capabilityHash: 'c'.repeat(64),
    } as unknown as PackageInstalledDescriptor
    const context = {
      profile: 'source-update',
      clientId: 'web',
      permissions: ['packages.read', 'packages.install', 'packages.trust', 'packages.activate'] as const,
      features: Object.values(ADMIN_FEATURES),
      readOnly: false,
    }
    const overview = vi
      .spyOn(PluginAdminApi, 'overview')
      .mockResolvedValue({ context, inventory: { packages: [row] } })
    vi.spyOn(PluginAdminApi.prototype, 'treeList').mockResolvedValue({ nodes: [] } as never)
    vi.spyOn(PluginAdminApi.prototype, 'surfaceLinks').mockResolvedValue({ surfaces: [] })
    vi.spyOn(PluginAdminApi.prototype, 'runtime').mockRejectedValue(new Error('optional'))
    vi.spyOn(PluginAdminApi.prototype, 'composition').mockRejectedValue(new Error('optional'))
    vi.spyOn(PluginAdminApi.prototype, 'catalog').mockResolvedValue({ items: [], nextCursor: null })
    const source = { type: 'git' as const, ref: 'git:https://github.com/fixture/community.git' }
    const preview = {
      ...row,
      source,
      version: '2.0.0',
      integrity: mode === 'same-content' ? row.integrity : `sha256-${'b'.repeat(64)}`,
      warnings: [],
      blockers:
        mode === 'blocked' ? [{ code: 'unsupported-manifest', safeMessage: 'Unsupported format' }] : [],
      capabilityDiff: { added: [], removed: [] },
    } as unknown as PackagePreview
    vi.spyOn(PluginAdminApi.prototype, 'inspect').mockResolvedValue({
      operationId: 'inspect-community',
      profile: context.profile,
    })
    vi.spyOn(PluginAdminApi.prototype, 'operation').mockResolvedValue({
      operationId: 'inspect-community',
      operation: 'inspect',
      state: 'completed',
      preview,
    } as PackageOperation)
    const update = vi
      .spyOn(PluginAdminApi.prototype, 'update')
      .mockResolvedValue({ operationId: 'update-community', profile: context.profile })
    const install = vi.spyOn(PluginAdminApi.prototype, 'install')
    for (const id of ['plugin-detail', 'source-dialog', 'plugin-confirm']) {
      const dialog = document.createElement('dialog')
      dialog.id = id
      document.body.append(dialog)
    }
    const page = new PluginAdminPage({
      surface: { host: document.body.appendChild(document.createElement('div')), render: () => null },
    })
    let finishRefresh: (() => void) | undefined
    try {
      await page.start()
      page.openSourceDialog('install')
      const submit = () => document.querySelector<HTMLButtonElement>('#source-form button.agh-btn--primary')
      expect(submit()?.disabled).toBe(false)
      overview.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRefresh = () => resolve({ context, inventory: { packages: [row] } })
          }),
      )
      const refreshing = page.refresh({ settled: true })
      await vi.waitFor(() => expect(finishRefresh).toBeDefined())
      expect(submit()?.disabled).toBe(true)
      expect(document.querySelector<HTMLButtonElement>('#source-cancel')?.disabled).toBe(false)
      finishRefresh?.()
      await refreshing
      expect(submit()?.disabled).toBe(false)
      page.closeSourceDialog()
      await page.inspect(source, 'install', document.createElement('button'))
      await vi.waitFor(() => expect(page.viewContext().state.preview).toBeDefined())
      expect(page.viewContext().state.previewMode).toBe('update')
      await page.confirmReview()
      if (mode === 'blocked') expect(update).not.toHaveBeenCalled()
      else {
        const activation =
          mode === 'trusted'
            ? {
                expectedInstalledIntegrity: row.integrity,
                expectedActiveIntegrity: null,
                trust: { integrity: preview.integrity, capabilityHash: preview.capabilityHash },
              }
            : undefined
        expect(update).toHaveBeenCalledWith(
          row.id,
          source,
          preview.integrity,
          activation,
          undefined,
          undefined,
        )
      }
      expect(install).not.toHaveBeenCalled()
    } finally {
      finishRefresh?.()
      page.dispose()
    }
  },
)

it.each([
  ['git', 'not-plugin', true, true],
  ['path', 'manifest-missing', true, true],
  ['file', 'not-plugin', true, true],
  ['url', 'not-plugin', true, true],
  ['git', 'not-plugin', false, false],
  ['git', 'manifest-invalid', true, false],
  ['git', 'git-fetch', true, false],
  ['git', 'source-not-found', true, false],
  ['npm', 'not-plugin', true, false],
  ['git', 'not-plugin', true, false, 'update'],
] as const)(
  'offers manual %s source to external import only for %s (feature=%s)',
  async (type, reason, feature, offered, mode: 'install' | 'update' = 'install') => {
    const context = {
      profile: 'source-fallback',
      clientId: 'web',
      permissions: ['packages.read', 'packages.install'] as const,
      features: feature ? ['packages.skill-import.v1'] : [],
      readOnly: false,
    }
    vi.spyOn(PluginAdminApi, 'overview').mockResolvedValue({ context, inventory: { packages: [] } })
    vi.spyOn(PluginAdminApi.prototype, 'treeList').mockResolvedValue({ nodes: [] } as never)
    vi.spyOn(PluginAdminApi.prototype, 'surfaceLinks').mockResolvedValue({ surfaces: [] })
    vi.spyOn(PluginAdminApi.prototype, 'runtime').mockRejectedValue(new Error('optional'))
    vi.spyOn(PluginAdminApi.prototype, 'composition').mockRejectedValue(new Error('optional'))
    vi.spyOn(PluginAdminApi.prototype, 'catalog').mockResolvedValue({ items: [], nextCursor: null })
    vi.spyOn(PluginAdminApi.prototype, 'inspect').mockResolvedValue({
      operationId: 'manual-check',
      profile: context.profile,
    })
    vi.spyOn(PluginAdminApi.prototype, 'operation').mockResolvedValue({
      operationId: 'manual-check',
      operation: 'inspect',
      state: 'failed',
      error: { code: 'E_PACKAGE_SOURCE', safeMessage: 'Refused', sourceFailure: reason },
    } as PackageOperation)
    const install = vi.spyOn(PluginAdminApi.prototype, 'install')
    for (const id of ['plugin-detail', 'source-dialog', 'plugin-confirm']) {
      const dialog = document.createElement('dialog')
      dialog.id = id
      document.body.append(dialog)
    }
    const importSource = vi.fn()
    const page = new PluginAdminPage({
      surface: {
        host: document.body.appendChild(document.createElement('div')),
        render: () => null,
        importSource,
      },
    })
    try {
      await page.start()
      page.openSourceDialog(mode)
      const view = page.viewContext()
      view.sourceTypeValue = type
      view.sourceRefValue = type === 'npm' ? 'npm:fixture/skills' : `${type}:fixture/skills`
      page.submitSource()
      await vi.waitFor(() => expect(view.sourceBusy).toBe(false))
      if (offered) {
        expect(importSource).toHaveBeenCalledWith({ type, ref: `${type}:fixture/skills` })
        expect(view.sourceError).toBeUndefined()
        expect(view.sourceDialog.open).toBe(false)
      } else {
        expect(importSource).not.toHaveBeenCalled()
        expect(view.sourceError?.sourceFailure).toBe(reason)
      }
      expect(install).not.toHaveBeenCalled()
    } finally {
      page.dispose()
    }
  },
)

it.each([
  ['a refresh is in flight', {}, true],
  ['the account may not install', { permissions: ['packages.read'] }, false],
  ['administration is read-only', { readOnly: true }, false],
  ['the service is offline', undefined, false],
] as const)('opens the source form only when it may be used: %s', async (_state, change, opens) => {
  const context = {
    profile: 'source-form',
    clientId: 'web',
    permissions: ['packages.read', 'packages.install'] as const,
    readOnly: false,
  }
  const row = { id: 'community', desired: 'enabled', actual: 'running' } as PackageInstalledDescriptor
  const inventory = { packages: [row] }
  const overview = vi.spyOn(PluginAdminApi, 'overview').mockResolvedValue({ context, inventory })
  vi.spyOn(PluginAdminApi.prototype, 'treeList').mockResolvedValue({ nodes: [] } as never)
  vi.spyOn(PluginAdminApi.prototype, 'surfaceLinks').mockResolvedValue({ surfaces: [] })
  vi.spyOn(PluginAdminApi.prototype, 'runtime').mockRejectedValue(new Error('optional'))
  vi.spyOn(PluginAdminApi.prototype, 'composition').mockRejectedValue(new Error('optional'))
  vi.spyOn(PluginAdminApi.prototype, 'catalog').mockResolvedValue({ items: [], nextCursor: null })
  const inspect = vi.spyOn(PluginAdminApi.prototype, 'inspect').mockRejectedValue(new Error('unexpected'))
  for (const id of ['plugin-detail', 'source-dialog', 'plugin-confirm']) {
    const dialog = document.createElement('dialog')
    dialog.id = id
    document.body.append(dialog)
  }
  const page = new PluginAdminPage({
    surface: { host: document.body.appendChild(document.createElement('div')), render: () => null },
  })
  const dialog = document.querySelector<HTMLDialogElement>('#source-dialog')!
  const submit = () => document.querySelector<HTMLButtonElement>('#source-form button.agh-btn--primary')
  let finish: (() => void) | undefined
  try {
    await page.start()
    if (opens)
      overview.mockImplementationOnce(
        () => new Promise((resolve) => (finish = () => resolve({ context, inventory }))),
      )
    else if (change) overview.mockResolvedValue({ context: { ...context, ...change }, inventory })
    else overview.mockRejectedValue(new Error('offline'))
    const refreshing = page.refresh({ settled: true })
    if (opens) await vi.waitFor(() => expect(finish).toBeDefined())
    else await refreshing
    for (const [mode, item] of [['install'], ['update', row]] as const) {
      page.openSourceDialog(mode, item)
      expect(dialog.open).toBe(opens)
      expect(page.viewContext().canPrepare('packages.install')).toBe(opens)
      if (!opens) expect(page.viewContext().state.error).toBeDefined()
      else {
        // The form decides from the finished inventory, so only its submission waits.
        expect(page.viewContext().state.error).toBeUndefined()
        expect(submit()?.disabled).toBe(true)
        page.closeSourceDialog()
      }
    }
    if (!opens) return
    page.openSourceDialog('install')
    finish?.()
    await refreshing
    expect(dialog.open).toBe(true)
    expect(submit()?.disabled).toBe(false)
    expect(inspect).not.toHaveBeenCalled()
  } finally {
    finish?.()
    page.dispose()
  }
})

it('reads the plugin tree on mount, real changes and one explicit refresh, and rests when idle or hidden', async () => {
  vi.useFakeTimers()
  let hidden = false
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (hidden ? 'hidden' : 'visible'))
  const context = {
    profile: 'test',
    clientId: 'web',
    permissions: ['packages.read'] as const,
    readOnly: false,
  }
  const enabled = {
    id: '@agnes/fixture',
    integrity: 'a',
    desired: 'enabled',
    actual: 'running',
    contributions: [],
  } as never
  const disabled = { ...(enabled as object), desired: 'installed-disabled' } as never
  const overview = vi.spyOn(PluginAdminApi, 'overview').mockResolvedValue({
    context,
    inventory: { packages: [enabled] },
  })
  const tree = vi.spyOn(PluginAdminApi.prototype, 'treeList').mockResolvedValue({ nodes: [] } as never)
  vi.spyOn(PluginAdminApi.prototype, 'surfaceLinks').mockResolvedValue({ surfaces: [] })
  vi.spyOn(PluginAdminApi.prototype, 'runtime').mockRejectedValue(new Error('optional'))
  vi.spyOn(PluginAdminApi.prototype, 'composition').mockRejectedValue(new Error('optional'))
  vi.spyOn(PluginAdminApi.prototype, 'catalog').mockResolvedValue({ items: [], nextCursor: null })
  vi.spyOn(PluginAdminApi.prototype, 'pinsInspect').mockResolvedValue({ orphans: [] } as never)
  for (const id of ['plugin-detail', 'source-dialog', 'plugin-confirm']) {
    const dialog = document.createElement('dialog')
    dialog.id = id
    document.body.append(dialog)
  }
  const page = new PluginAdminPage({
    surface: { host: document.body.appendChild(document.createElement('div')), render: () => null },
  })
  try {
    await page.start()
    expect(tree).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(tree).toHaveBeenCalledTimes(1)
    window.dispatchEvent(new Event('agnes:plugins-invalidated'))
    await vi.advanceTimersByTimeAsync(0)
    expect(tree).toHaveBeenCalledTimes(2)
    await Promise.all([page.refresh(), page.refresh(), page.refresh()])
    expect(tree).toHaveBeenCalledTimes(3)
    hidden = true
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('agnes:plugins-invalidated'))
    await page.refresh()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(tree).toHaveBeenCalledTimes(3)
    hidden = false
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(tree).toHaveBeenCalledTimes(4)
    const operation = vi
      .spyOn(PluginAdminApi.prototype, 'operation')
      .mockResolvedValue({ operationId: 'op-running', operation: 'enable', state: 'running' } as never)
    page.track('op-running')
    await vi.advanceTimersByTimeAsync(0)
    window.dispatchEvent(new Event('agnes:plugins-invalidated'))
    window.dispatchEvent(new Event('agnes:plugins-invalidated'))
    expect(operation).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1200)
    expect(operation).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1200)
    expect(operation).toHaveBeenCalledTimes(2)
    hidden = true
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(120_000)
    expect(operation).toHaveBeenCalledTimes(2)
    expect(tree).toHaveBeenCalledTimes(4)
    let finishOverview: (() => void) | undefined
    overview.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOverview = () => resolve({ context, inventory: { packages: [disabled] } })
        }),
    )
    operation.mockResolvedValue({
      operationId: 'op-running',
      operation: 'disable',
      state: 'completed',
      packageId: '@agnes/fixture',
      installed: disabled,
    } as never)
    hidden = false
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(operation).toHaveBeenCalledTimes(3)
    // A confirmed disable renders before the full inventory refresh can answer.
    expect(page.viewContext().state.installed[0]?.desired).toBe('installed-disabled')
    expect(page.viewContext().state.lastOperation?.state).toBe('completed')
    expect(tree).toHaveBeenCalledTimes(4)
    finishOverview?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(tree).toHaveBeenCalledTimes(5)
    overview.mockRejectedValueOnce(new Error('temporary outage'))
    await page.refresh()
    expect(page.viewContext().state.connection).toBe('offline')
    expect(page.viewContext().state.inventoryAuthoritative).toBe(false)
    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(0)
    expect(page.viewContext().state.connection).toBe('connected')
    expect(tree).toHaveBeenCalledTimes(6)
    page.dispose()
    window.dispatchEvent(new Event('agnes:plugins-invalidated'))
    await vi.advanceTimersByTimeAsync(120_000)
    expect(tree).toHaveBeenCalledTimes(6)
  } finally {
    page.dispose()
  }
})

it('coalesces changes during a read into one follow-up and ignores completion after disposal', async () => {
  let finish: (() => void) | undefined
  const read = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve
      }),
  )
  const reader = visibleRefresh(read, ['agnes:plugins-invalidated'])
  try {
    const first = reader.request()
    await Promise.resolve()
    window.dispatchEvent(new Event('focus'))
    document.dispatchEvent(new Event('visibilitychange'))
    for (let i = 0; i < 3; i++) window.dispatchEvent(new Event('agnes:plugins-invalidated'))
    expect(read).toHaveBeenCalledTimes(1)
    finish?.()
    await Promise.resolve()
    await Promise.resolve()
    expect(read).toHaveBeenCalledTimes(2)
    window.dispatchEvent(new Event('agnes:plugins-invalidated'))
    reader.dispose()
    finish?.()
    await first
    expect(read).toHaveBeenCalledTimes(2)
  } finally {
    reader.dispose()
  }
})

it('reuses optional feeds while every refresh obtains a fresh verified overview', async () => {
  vi.useFakeTimers()
  const overview = vi.spyOn(PluginAdminApi, 'overview').mockResolvedValue({
    context: {
      profile: 'fresh',
      clientId: 'web',
      permissions: ['packages.read', 'packages.install'],
      readOnly: false,
    },
    inventory: { packages: [] },
  })
  const list = vi.spyOn(PluginAdminApi.prototype, 'list').mockResolvedValue({ packages: [] } as never)
  let finishTree!: (value: Awaited<ReturnType<PluginAdminApi['treeList']>>) => void
  const pendingTree = new Promise<Awaited<ReturnType<PluginAdminApi['treeList']>>>((resolve) => {
    finishTree = resolve
  })
  const tree = vi
    .spyOn(PluginAdminApi.prototype, 'treeList')
    .mockResolvedValue({ nodes: [] } as never)
    .mockImplementationOnce(() => pendingTree)
  vi.spyOn(PluginAdminApi.prototype, 'surfaceLinks').mockResolvedValue({ surfaces: [] })
  let finishRuntime!: (value: Awaited<ReturnType<PluginAdminApi['runtime']>>) => void
  const pendingRuntime = new Promise<Awaited<ReturnType<PluginAdminApi['runtime']>>>((resolve) => {
    finishRuntime = resolve
  })
  vi.spyOn(PluginAdminApi.prototype, 'runtime')
    .mockResolvedValue({ providers: [] } as never)
    .mockImplementationOnce(() => pendingRuntime)
  vi.spyOn(PluginAdminApi.prototype, 'composition').mockResolvedValue({} as never)
  vi.spyOn(PluginAdminApi.prototype, 'catalog').mockResolvedValue({ items: [], nextCursor: null })
  const pins = vi.spyOn(PluginAdminApi.prototype, 'pinsInspect').mockRejectedValue(new Error('not allowed'))
  const inspect = vi.spyOn(PluginAdminApi.prototype, 'inspect').mockRejectedValue(new Error('not ready'))
  for (const id of ['plugin-detail', 'source-dialog', 'plugin-confirm']) {
    const dialog = document.createElement('dialog')
    dialog.id = id
    document.body.append(dialog)
  }
  const render = vi.fn(() => null)
  const create = () =>
    new PluginAdminPage({
      surface: { host: document.body.appendChild(document.createElement('div')), render },
    })
  let page = create()
  try {
    const ready = page.start()
    await vi.waitFor(() => expect(page.viewContext().state.context?.profile).toBe('fresh'))
    await page.selectTab('discover')
    expect(page.viewContext().state.inventoryAuthoritative).toBe(false)
    expect(page.viewContext().canEffect('packages.install')).toBe(false)
    expect((await page.inspect({ type: 'file', ref: 'file:./synthetic' }, 'install', document.body)).ok).toBe(
      false,
    )
    expect(inspect).not.toHaveBeenCalled()
    finishTree({ nodes: [] } as never)
    await vi.waitFor(() => expect(page.viewContext().canEffect('packages.install')).toBe(true))
    await ready
    await page.selectTab('installed')
    expect(overview).toHaveBeenCalledTimes(1)
    expect(tree).toHaveBeenCalledTimes(1)
    expect(list).not.toHaveBeenCalled()
    window.dispatchEvent(new Event('focus'))
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(overview).toHaveBeenCalledTimes(1)
    page.dispose()
    page = create()
    await page.start()
    expect(overview).toHaveBeenCalledTimes(2)
    expect(tree).toHaveBeenCalledTimes(1)
    expect(page.viewContext().state.connection).toBe('connected')
    expect(pins).not.toHaveBeenCalled()
    await page.refresh()
    expect(overview).toHaveBeenCalledTimes(3)
    expect(tree).toHaveBeenCalledTimes(2)
    page.dispose()
    window.dispatchEvent(new Event('agnes:plugins-invalidated'))
    page = create()
    await page.start()
    expect(overview).toHaveBeenCalledTimes(4)
    expect(tree).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(30_001)
    window.dispatchEvent(new Event('focus'))
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(overview).toHaveBeenCalledTimes(5)
    expect(tree).toHaveBeenCalledTimes(4)
    page.dispose()
    overview.mockResolvedValue({
      context: { profile: 'other', clientId: 'web', permissions: [], readOnly: true },
    })
    page = create()
    await page.start()
    expect(overview).toHaveBeenCalledTimes(6)
    expect(page.viewContext().canEffect('packages.install')).toBe(false)
    page.dispose()
    overview.mockRejectedValueOnce(new Error('offline'))
    page = create()
    await page.start()
    expect(overview).toHaveBeenCalledTimes(7)
    expect(list).not.toHaveBeenCalled()
    expect(page.viewContext().state.inventoryAuthoritative).toBe(false)
    expect(page.viewContext().state.connection).toBe('offline')
    page.dispose()
    render.mockClear()
    finishRuntime({ providers: [] } as never)
    await vi.advanceTimersByTimeAsync(0)
    expect(render).not.toHaveBeenCalled()
  } finally {
    page.dispose()
    finishTree({ nodes: [] } as never)
    finishRuntime({ providers: [] } as never)
  }
})

it('notices a slow operation within a few seconds of it finishing', () => {
  const backoff = new OperationBackoff(new Map())
  const waits = Array.from({ length: 12 }, () => backoff.next('op', 1200, 3000))
  expect(waits.slice(0, 3)).toEqual([1200, 2400, 3000])
  expect(Math.max(...waits)).toBe(3000)
  const reconnect = new OperationBackoff(new Map())
  expect(Array.from({ length: 8 }, () => reconnect.next('op', 3000)).at(-1)).toBe(30_000)
})

it('shows a completed disable on the plugin row before the inventory is read again', () => {
  const row = (id: string, desired: string) => ({ id, desired }) as never
  const installed = [row('@agnes/a', 'enabled'), row('@agnes/b', 'enabled')]
  const done = (operation: string, state: string, desired: string) =>
    ({ operation, state, installed: row('@agnes/a', desired) }) as never
  expect(withOperationDesired(installed, done('disable', 'completed', 'installed-disabled'))).toEqual([
    row('@agnes/a', 'installed-disabled'),
    row('@agnes/b', 'enabled'),
  ])
  for (const other of [
    done('disable', 'failed', 'installed-disabled'),
    done('update', 'completed', 'installed-disabled'),
  ])
    expect(withOperationDesired(installed, other)).toBe(installed)
})

it.each(['ready', 'revoked', 'read-only', 'offline', 'cancelled', 'disposed', 'replaced'] as const)(
  'decides a reviewed install after the pending inventory read: %s',
  async (outcome) => {
    const context = {
      profile: `review-refresh-${outcome}`,
      clientId: 'web',
      permissions: ['packages.read', 'packages.install', 'packages.trust', 'packages.activate'],
      features: Object.values(ADMIN_FEATURES),
      readOnly: false,
    }
    const source = { type: 'file' as const, ref: 'file:./reviewed-plugin' }
    const preview = {
      id: '@fixture/reviewed',
      version: '1.0.0',
      source,
      integrity: `sha256-${'a'.repeat(64)}`,
      capabilityHash: 'c'.repeat(64),
      contributions: [],
      warnings: [],
      blockers: [],
    } as unknown as PackagePreview
    const replacement = { ...preview, integrity: `sha256-${'b'.repeat(64)}`, capabilityHash: 'd'.repeat(64) }
    const snapshot = { context, inventory: { packages: [] } }
    const overview = vi.spyOn(PluginAdminApi, 'overview').mockResolvedValue(snapshot as never)
    vi.spyOn(PluginAdminApi.prototype, 'treeList').mockResolvedValue({ nodes: [] } as never)
    vi.spyOn(PluginAdminApi.prototype, 'surfaceLinks').mockResolvedValue({ surfaces: [] })
    vi.spyOn(PluginAdminApi.prototype, 'runtime').mockRejectedValue(new Error('optional'))
    vi.spyOn(PluginAdminApi.prototype, 'composition').mockRejectedValue(new Error('optional'))
    vi.spyOn(PluginAdminApi.prototype, 'catalog').mockResolvedValue({ items: [], nextCursor: null })
    const inspect = vi.spyOn(PluginAdminApi.prototype, 'inspect').mockResolvedValue({
      operationId: 'inspect-reviewed',
      profile: context.profile,
    })
    const startedAt = '2026-11-05T00:00:00.000Z'
    const inspection: PackageOperation = {
      operationId: 'inspect-reviewed',
      profile: context.profile,
      operation: 'inspect',
      state: 'completed',
      progress: 100,
      startedAt,
      updatedAt: startedAt,
      preview,
    }
    vi.spyOn(PluginAdminApi.prototype, 'operation').mockImplementation(
      async (operationId): Promise<PackageOperation> =>
        operationId === inspection.operationId
          ? inspection
          : {
              operationId,
              profile: context.profile,
              operation: operationId === 'inspect-replacement' ? 'inspect' : 'install',
              state: operationId === 'inspect-replacement' ? 'inspecting' : 'installing',
              progress: 0,
              startedAt,
              updatedAt: startedAt,
            },
    )
    const install = vi.spyOn(PluginAdminApi.prototype, 'install').mockResolvedValue({
      operationId: 'install-reviewed',
      profile: context.profile,
    })
    for (const id of ['plugin-detail', 'source-dialog', 'plugin-confirm']) {
      const dialog = document.createElement('dialog')
      dialog.id = id
      document.body.append(dialog)
    }
    const page = new PluginAdminPage({
      surface: { host: document.body.appendChild(document.createElement('div')), render: () => null },
    })
    let finish: (() => void) | undefined
    let refresh: Promise<void> | undefined
    let confirmed: Promise<void> | undefined
    let replaced: Promise<void> | undefined
    try {
      await page.start()
      await page.inspect(source, 'install', document.createElement('button'))
      await vi.waitFor(() => expect(page.reviewState()?.preview).toBe(preview))
      if (outcome === 'replaced') {
        inspect.mockResolvedValueOnce({ operationId: 'inspect-replacement', profile: context.profile })
        await page.inspect(source, 'install', document.createElement('button'))
      }
      overview.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finish = () => {
              if (outcome === 'offline') reject(new Error('offline'))
              else
                resolve({
                  ...snapshot,
                  context: {
                    ...context,
                    ...(outcome === 'revoked' ? { permissions: [] } : {}),
                    readOnly: outcome === 'read-only',
                  },
                } as never)
            }
          }),
      )
      refresh = page.refresh()
      await vi.waitFor(() => expect(finish).toBeDefined())
      if (outcome === 'replaced')
        replaced = page.operationUpdated({
          ...inspection,
          operationId: 'inspect-replacement',
          preview: replacement,
        })
      confirmed = page.confirmReview(true)
      await Promise.resolve()
      expect(install).not.toHaveBeenCalled()
      // A completed newer inspection owns a fresh review; the old confirmation must leave it idle.
      expect(page.reviewState()?.busy).toBe(outcome !== 'replaced')
      if (outcome === 'cancelled') page.cancelReview()
      if (outcome === 'disposed') page.dispose()
      finish?.()
      await refresh
      await replaced
      await confirmed
      if (outcome === 'ready') {
        expect(install).toHaveBeenCalledExactlyOnceWith(source, preview.integrity)
      } else {
        expect(install).not.toHaveBeenCalled()
        if (outcome === 'replaced') expect(page.reviewState()?.preview).toBe(replacement)
        if (outcome === 'cancelled') expect(page.reviewState()).toBeUndefined()
        if (['revoked', 'read-only', 'offline'].includes(outcome)) {
          expect(page.reviewState()?.busy).toBe(false)
          expect(page.reviewState()?.error?.code).toBe(
            outcome === 'revoked'
              ? 'ADMIN_FORBIDDEN'
              : outcome === 'read-only'
                ? 'RECOVERY_READ_ONLY'
                : 'ADMIN_UNAVAILABLE',
          )
        }
      }
    } finally {
      finish?.()
      await refresh
      await replaced
      await confirmed
      page.dispose()
    }
  },
)

it('deduplicates manual community refreshes, fences stale polls, preserves state on error, and resets on context swap', async () => {
  const baseContext = {
    profile: 'manual-refresh',
    clientId: 'web',
    permissions: ['packages.read'] as const,
    features: [
      'packages.community-discovery.v2',
      'packages.community-discovery.v3',
      ADMIN_FEATURES.communityRefresh,
    ],
    readOnly: false,
  }
  const snapshot = (
    totalReported: number,
    overrides: Partial<NonNullable<PackageCatalogPage['communityIndex']>> = {},
  ): NonNullable<PackageCatalogPage['communityIndex']> => ({
    state: 'ready',
    error: null,
    items: [
      {
        id: 'fixture/plugin',
        fullName: 'fixture/plugin',
        description: 'Fixture',
        versions: [
          {
            version: '1.0.0',
            source: { type: 'git', ref: `git:https://github.com/fixture/plugin.git#${'a'.repeat(40)}` },
            compatibility: { kind: 'declared-compatible', range: '*' },
          },
        ],
      },
    ],
    totalReported,
    lastSuccessAt: '2026-12-23T00:00:00.000Z',
    nextAttemptAt: null,
    ...overrides,
  })
  const catalogItem = {
    id: 'local/existing',
    version: '1.0.0',
    source: { type: 'file' as const, ref: 'file:./local' },
    integrity: `sha256-${'b'.repeat(64)}`,
    license: 'MIT',
    compatibility: 'supported' as const,
    sourceId: 'local-catalog',
    retrievedAt: '2026-12-23T00:00:00.000Z',
    contributions: [],
  }
  const overview = vi
    .spyOn(PluginAdminApi, 'overview')
    .mockResolvedValue({ context: baseContext, inventory: { packages: [] } })
  vi.spyOn(PluginAdminApi.prototype, 'treeList').mockResolvedValue({ nodes: [] } as never)
  vi.spyOn(PluginAdminApi.prototype, 'surfaceLinks').mockResolvedValue({ surfaces: [] })
  vi.spyOn(PluginAdminApi.prototype, 'runtime').mockRejectedValue(new Error('optional'))
  vi.spyOn(PluginAdminApi.prototype, 'composition').mockRejectedValue(new Error('optional'))
  const catalog = vi.spyOn(PluginAdminApi.prototype, 'catalog').mockResolvedValue({
    items: [catalogItem],
    nextCursor: null,
    community: snapshot(1),
    communityVersion: 3,
  })
  const refreshCatalog = vi.spyOn(PluginAdminApi.prototype, 'refreshCatalog')
  for (const id of ['plugin-detail', 'source-dialog', 'plugin-confirm']) {
    const dialog = document.createElement('dialog')
    dialog.id = id
    document.body.append(dialog)
  }
  const page = new PluginAdminPage({
    surface: { host: document.body.appendChild(document.createElement('div')), render: () => null },
  })
  const deferred = () => {
    let resolve!: (value: AdminCatalogPage) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<AdminCatalogPage>((ok, fail) => {
      resolve = ok
      reject = fail
    })
    return { promise, resolve, reject }
  }
  try {
    await page.start()
    await page.viewContext().refreshCommunityIndex()
    expect(refreshCatalog).not.toHaveBeenCalled()

    await page.selectTab('discover')
    expect(page.viewContext().state.catalog).toEqual([catalogItem])
    expect(page.viewContext().state.community?.totalReported).toBe(1)

    const stalePoll = deferred()
    catalog.mockReturnValueOnce(stalePoll.promise)
    const pollPromise = page.viewContext().refreshCommunity()

    const manual = deferred()
    refreshCatalog.mockReturnValueOnce(manual.promise)
    const first = page.viewContext().refreshCommunityIndex()
    const second = page.viewContext().refreshCommunityIndex()
    expect(refreshCatalog).toHaveBeenCalledTimes(1)
    expect(page.viewContext().state.communityRefresh).toEqual({ kind: 'refreshing' })
    expect(page.viewContext().state.loading).toBe(false)
    expect(page.viewContext().state.catalog).toEqual([catalogItem])
    expect(page.viewContext().state.community?.totalReported).toBe(1)

    const callsBeforeJoin = catalog.mock.calls.length
    const joinedPoll = page.viewContext().refreshCommunity()
    expect(catalog.mock.calls.length).toBe(callsBeforeJoin)

    manual.resolve({
      items: [],
      nextCursor: null,
      community: snapshot(2),
      communityVersion: 3,
    })
    await Promise.all([first, second, joinedPoll])
    expect(page.viewContext().state.community?.totalReported).toBe(2)
    expect(page.viewContext().state.communityRefresh).toEqual({ kind: 'idle' })
    expect(page.viewContext().state.catalog).toEqual([catalogItem])

    stalePoll.resolve({
      items: [],
      nextCursor: null,
      community: snapshot(1),
      communityVersion: 3,
    })
    await pollPromise
    expect(page.viewContext().state.community?.totalReported).toBe(2)

    refreshCatalog.mockResolvedValueOnce({
      items: [],
      nextCursor: null,
      community: snapshot(2, { state: 'failed', error: 'rate-limit' }),
      communityVersion: 3,
    })
    await page.viewContext().refreshCommunityIndex()
    expect(page.viewContext().state.communityRefresh).toEqual({ kind: 'failed', error: 'rate-limit' })
    expect(page.viewContext().state.community?.totalReported).toBe(2)

    refreshCatalog.mockRejectedValueOnce(new Error('network down'))
    await page.viewContext().refreshCommunityIndex()
    expect(page.viewContext().state.communityRefresh).toEqual({ kind: 'failed', error: 'request-failed' })
    expect(page.viewContext().state.community?.totalReported).toBe(2)
    expect(page.viewContext().state.catalog).toEqual([catalogItem])

    const invalidatedOnReject = deferred()
    refreshCatalog.mockReturnValueOnce(invalidatedOnReject.promise)
    const wedgedReject = page.viewContext().refreshCommunityIndex()
    expect(page.viewContext().state.communityRefresh).toEqual({ kind: 'refreshing' })
    overview.mockRejectedValueOnce(new Error('offline'))
    await page.refresh({ settled: true })
    expect(page.viewContext().state.communityRefresh).toEqual({ kind: 'idle' })
    invalidatedOnReject.resolve({
      items: [],
      nextCursor: null,
      community: snapshot(9),
      communityVersion: 3,
    })
    await wedgedReject
    expect(page.viewContext().state.communityRefresh).toEqual({ kind: 'idle' })
    expect(page.viewContext().state.community?.totalReported).toBe(2)

    const invalidatedOnReadOnly = deferred()
    refreshCatalog.mockReturnValueOnce(invalidatedOnReadOnly.promise)
    const wedgedReadOnly = page.viewContext().refreshCommunityIndex()
    expect(page.viewContext().state.communityRefresh).toEqual({ kind: 'refreshing' })
    overview.mockResolvedValueOnce({ context: baseContext })
    await page.refresh({ settled: true })
    expect(page.viewContext().state.communityRefresh).toEqual({ kind: 'idle' })
    invalidatedOnReadOnly.reject(new Error('stale error'))
    await wedgedReadOnly
    expect(page.viewContext().state.communityRefresh).toEqual({ kind: 'idle' })

    const olderCatalog = deferred()
    catalog.mockReturnValueOnce(olderCatalog.promise)
    const failingCatalog = page.loadCatalog()
    const newerRefresh = deferred()
    refreshCatalog.mockReturnValueOnce(newerRefresh.promise)
    const newerManual = page.viewContext().refreshCommunityIndex()
    expect(page.viewContext().state.communityRefresh).toEqual({ kind: 'refreshing' })
    olderCatalog.reject(new Error('catalog down'))
    await failingCatalog
    expect(page.viewContext().state.communityRefresh).toEqual({ kind: 'refreshing' })
    newerRefresh.resolve({
      items: [],
      nextCursor: null,
      community: snapshot(4),
      communityVersion: 3,
    })
    await newerManual
    expect(page.viewContext().state.communityRefresh).toEqual({ kind: 'idle' })
    expect(page.viewContext().state.community?.totalReported).toBe(4)

    const withoutRefresh = { ...baseContext, features: ['packages.community-discovery.v3'] }
    overview.mockResolvedValue({ context: withoutRefresh, inventory: { packages: [] } })
    catalog.mockResolvedValue({
      items: [],
      nextCursor: null,
      community: snapshot(3),
      communityVersion: 3,
    })
    await page.refresh({ settled: true })
    expect(page.viewContext().state.communityRefresh).toEqual({ kind: 'idle' })
    const beforeDenied = refreshCatalog.mock.calls.length
    await page.viewContext().refreshCommunityIndex()
    expect(refreshCatalog.mock.calls.length).toBe(beforeDenied)
  } finally {
    page.dispose()
  }
})
