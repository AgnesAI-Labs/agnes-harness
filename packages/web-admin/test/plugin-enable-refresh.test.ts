/** @vitest-environment happy-dom */
import type {
  AdditiveUiReview,
  PackageInstalledDescriptor,
  PackageOperation,
  PackagePreview,
} from '@agnes/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { forgetInventory } from '../src/admin/plugins/admin/inventory-cache.js'
import { PluginAdminPage } from '../src/admin/plugins/admin/page.js'
import { pluginNotice } from '../src/admin/plugins/admin/views.js'
import { PluginAdminApi } from '../src/admin/plugins/api.js'

afterEach(() => {
  forgetInventory()
  vi.restoreAllMocks()
  document.body.replaceChildren()
  sessionStorage.clear()
})

const context = {
  profile: 'enable-refresh',
  clientId: 'web',
  permissions: ['packages.read', 'packages.trust', 'packages.activate'] as const,
  readOnly: false,
}
const untrusted = {
  id: '@agnes-examples/hot-tool-plugin',
  version: '1.0.0',
  source: { type: 'file', ref: 'file:./hot-tool-plugin' },
  integrity: `sha256-${'a'.repeat(64)}`,
  trusted: false,
  desired: 'installed-disabled',
  actual: 'not-running',
  cleanupPending: false,
  rollbackTarget: null,
  contributions: [],
  blockers: [],
  capabilityHash: 'c'.repeat(64),
} as unknown as PackageInstalledDescriptor
const trusted = { ...untrusted, trusted: true } as PackageInstalledDescriptor
const enabled = { ...trusted, desired: 'enabled', actual: 'running' } as PackageInstalledDescriptor

function settled(operationId: string, kind: 'trust' | 'enable', installed: PackageInstalledDescriptor) {
  return {
    operationId,
    profile: context.profile,
    operation: kind,
    state: 'completed',
    packageId: installed.id,
    installed,
  } as unknown as PackageOperation
}

it('shows the enabled plugin after trust and enable, even when a read from before the enable lands last', async () => {
  let backend: PackageInstalledDescriptor = untrusted
  const overview = vi
    .spyOn(PluginAdminApi, 'overview')
    .mockImplementation(async () => ({ context, inventory: { packages: [backend] } }) as never)
  vi.spyOn(PluginAdminApi.prototype, 'treeList').mockResolvedValue({ nodes: [] } as never)
  vi.spyOn(PluginAdminApi.prototype, 'surfaceLinks').mockResolvedValue({ surfaces: [] })
  vi.spyOn(PluginAdminApi.prototype, 'runtime').mockRejectedValue(new Error('optional'))
  vi.spyOn(PluginAdminApi.prototype, 'composition').mockRejectedValue(new Error('optional'))
  vi.spyOn(PluginAdminApi.prototype, 'catalog').mockResolvedValue({ items: [], nextCursor: null })
  vi.spyOn(PluginAdminApi.prototype, 'trust').mockResolvedValue({ operationId: 'trust-1' } as never)
  const enable = vi
    .spyOn(PluginAdminApi.prototype, 'enable')
    .mockResolvedValue({ operationId: 'enable-1' } as never)
  let settleEnable: (() => void) | undefined
  vi.spyOn(PluginAdminApi.prototype, 'operation').mockImplementation(async (operationId: string) => {
    if (operationId === 'trust-1') {
      backend = trusted
      return settled('trust-1', 'trust', trusted)
    }
    // The enable is still running when it is first read; it settles when the test says so.
    await new Promise<void>((resolve) => {
      settleEnable = resolve
    })
    backend = enabled
    return settled('enable-1', 'enable', enabled)
  })
  for (const id of ['plugin-detail', 'source-dialog', 'plugin-confirm']) {
    const dialog = document.createElement('dialog')
    dialog.id = id
    document.body.append(dialog)
  }
  const page = new PluginAdminPage({
    surface: { host: document.body.appendChild(document.createElement('div')), render: () => null },
  })
  const row = () => page.viewContext().state.installed.find((item) => item.id === untrusted.id)
  try {
    await page.start()
    expect(row()?.trusted).toBe(false)
    await page.confirmEnable(row() as PackageInstalledDescriptor)
    await page.viewContext().pendingConfirm?.run()
    // Trust has landed and the enable it asked for is running.
    await vi.waitFor(() => expect(settleEnable).toBeDefined())
    expect(enable).toHaveBeenCalledWith(untrusted.id)
    expect(row()).toMatchObject({ trusted: true, desired: 'installed-disabled' })
    // A read starts now (a refresh, a focus, a package notice) and answers with what was true then.
    let answerStale: (() => void) | undefined
    overview.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answerStale = () => resolve({ context, inventory: { packages: [trusted] } } as never)
        }),
    )
    void page.refresh()
    await vi.waitFor(() => expect(answerStale).toBeDefined())
    settleEnable?.()
    await vi.waitFor(() => expect(page.viewContext().state.lastOperation?.operation).toBe('enable'))
    answerStale?.()
    await vi.waitFor(() => expect(page.viewContext().state.loading).toBe(false))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(page.viewContext().state.loading).toBe(false)
    expect(row()).toMatchObject({ trusted: true, desired: 'enabled', actual: 'running' })
  } finally {
    page.dispose()
  }
})

it.each([
  { scenario: 'first install', eligible: true, mode: 'install', choice: 'keep', approval: true },
  { scenario: 'unchecked install', eligible: true, mode: 'install', choice: 'clear', approval: false },
  { scenario: 'install only', eligible: true, mode: 'install', choice: 'only', approval: false },
  { scenario: 'ordinary plugin', eligible: false, mode: 'install', choice: 'keep', approval: false },
  { scenario: 'default update', eligible: true, mode: 'update', choice: 'keep', approval: false },
  { scenario: 'opted-in update', eligible: true, mode: 'update', choice: 'check', approval: true },
] as const)('uses one explicit review for $scenario', async ({ eligible, mode, choice, approval }) => {
  const activeContext = {
    ...context,
    permissions: [...context.permissions, 'packages.install'] as const,
    features: ['packages.additive-ui.v1', 'packages.composite-activation.v1', 'packages.runtime-identity.v1'],
  }
  const candidate = {
    ...untrusted,
    source: { type: 'npm', ref: 'npm:@agnes-examples/hot-tool-plugin@2.0.0' },
    version: '2.0.0',
    integrity: `sha256-${'b'.repeat(64)}`,
    capabilityHash: 'c'.repeat(64),
  } satisfies PackageInstalledDescriptor
  const { id, version, source, integrity, capabilityHash } = candidate
  const preview = {
    id,
    version,
    source,
    integrity,
    license: 'Apache-2.0',
    capabilityHash,
    blockers: [],
    contributions: [],
    capabilityDiff: {
      added: [],
      removed: [],
      runtimeSupportRemoved: [],
      dependenciesAdded: [],
      serviceGrantsAdded: [],
    },
    dependencies: {},
    warnings: [],
    declaredCapabilities: {},
    provenance: { source, integrity, signatureVerified: false },
    ...(eligible ? { additiveUiEligible: true } : {}),
  } satisfies PackagePreview
  const review = {
    id: 'review-2',
    packageId: id,
    version,
    source,
    integrity,
    moduleClientId: 'workbench',
    rowId: 'web:@agnes-examples/hot-tool-plugin/workbench',
    pages: ['workbench'],
    hasStyles: true,
  } satisfies AdditiveUiReview
  const running: PackageInstalledDescriptor = {
    ...candidate,
    trusted: true,
    desired: 'enabled',
    actual: 'running',
    actualIntegrity: integrity,
  }
  let backend: PackageInstalledDescriptor | undefined =
    mode === 'update' ? { ...enabled, actualIntegrity: enabled.integrity } : undefined
  vi.spyOn(PluginAdminApi, 'overview').mockImplementation(async () => ({
    context: activeContext,
    inventory: { packages: backend ? [backend] : [] },
  }))
  vi.spyOn(PluginAdminApi.prototype, 'treeList').mockResolvedValue({ nodes: [] } as never)
  vi.spyOn(PluginAdminApi.prototype, 'surfaceLinks').mockResolvedValue({ surfaces: [] })
  vi.spyOn(PluginAdminApi.prototype, 'runtime').mockRejectedValue(new Error('optional'))
  vi.spyOn(PluginAdminApi.prototype, 'composition').mockRejectedValue(new Error('optional'))
  vi.spyOn(PluginAdminApi.prototype, 'catalog').mockResolvedValue({ items: [], nextCursor: null })
  vi.spyOn(PluginAdminApi.prototype, 'operation').mockImplementation(async (operationId) => {
    if (operationId === 'inspect')
      return { ...settled(operationId, 'trust', candidate), operation: 'inspect', preview }
    if (operationId === 'install') backend = candidate
    if (operationId === 'trust') backend = { ...candidate, trusted: true }
    if (operationId === 'enable' || operationId === 'update') backend = running
    return {
      ...settled(operationId, operationId === 'trust' ? 'trust' : 'enable', backend ?? candidate),
      operation:
        operationId === 'install' || operationId === 'update' || operationId === 'trust'
          ? operationId
          : 'enable',
      ...(approval && (operationId === 'enable' || operationId === 'update')
        ? { additiveUi: { status: 'unapproved' as const, reason: 'ADDITIVE_UI_STORE_UNAVAILABLE' } }
        : {}),
    }
  })
  const sent: { path: string; body: Record<string, unknown> }[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const path = String(input).replace('/admin/plugins/api/', '')
    const body: Record<string, unknown> = JSON.parse(String(init?.body))
    sent.push({ path, body })
    return Response.json(
      path === 'additive-ui/preview'
        ? { review }
        : path === 'additive-ui/confirm'
          ? { reviewId: review.id }
          : { operationId: path, profile: context.profile },
    )
  })
  for (const id of ['plugin-detail', 'source-dialog', 'plugin-confirm']) {
    const dialog = document.createElement('dialog')
    dialog.id = id
    document.body.append(dialog)
  }
  const host = document.body.appendChild(document.createElement('section'))
  const page = new PluginAdminPage({ surface: { host, render: () => null } })
  try {
    await page.start()
    await page.inspect(source, mode, host)
    await vi.waitFor(() => expect(page.reviewState()).toBeDefined())
    const option = page.reviewState()?.additiveUi
    expect(option?.checked).toBe(eligible ? mode === 'install' : undefined)
    if (choice === 'clear' || choice === 'check') option?.onChange(choice === 'check')
    page.render()
    expect(sent.map(({ path }) => path)).toEqual(eligible ? ['inspect', 'additive-ui/preview'] : ['inspect'])
    await page.confirmReview(mode === 'install' && choice !== 'only')
    await vi.waitFor(() =>
      expect(page.viewContext().state.lastOperation?.operation).toBe(
        mode === 'update' ? 'update' : choice === 'only' ? 'install' : 'enable',
      ),
    )
    const effects = sent.filter(({ path }) =>
      ['additive-ui/confirm', 'install', 'trust', 'enable', 'update'].includes(path),
    )
    expect(effects.map(({ path }) => path)).toEqual([
      ...(approval ? ['additive-ui/confirm'] : []),
      ...(mode === 'update' ? ['update'] : choice === 'only' ? ['install'] : ['install', 'trust', 'enable']),
    ])
    if (approval) {
      expect(effects[0]?.body).toMatchObject({
        profile: context.profile,
        clientId: context.clientId,
        reviewId: review.id,
      })
      expect(effects.at(-1)?.body.additiveUiReviewId).toBe(review.id)
      await vi.waitFor(() =>
        expect(pluginNotice(page.viewContext()).message).toContain('Plugin enabled, interface not approved'),
      )
    } else expect(effects.every(({ body }) => !('additiveUiReviewId' in body))).toBe(true)
  } finally {
    page.dispose()
  }
})

it.each(['review', 'install', 'trust'] as const)(
  'installs and enables a reviewed plugin when the package list is read again during the %s step',
  async (step) => {
    const activeContext = {
      ...context,
      profile: `reread-${step}`,
      permissions: [...context.permissions, 'packages.install'] as const,
    }
    const { id, version, source, integrity, capabilityHash } = untrusted
    const preview = {
      id,
      version,
      source,
      integrity,
      capabilityHash,
      contributions: [],
      warnings: [],
      blockers: [],
    } as unknown as PackagePreview
    let backend: PackageInstalledDescriptor | undefined
    const snapshot = () =>
      ({ context: activeContext, inventory: { packages: backend ? [backend] : [] } }) as never
    const overview = vi.spyOn(PluginAdminApi, 'overview').mockImplementation(async () => snapshot())
    vi.spyOn(PluginAdminApi.prototype, 'treeList').mockResolvedValue({ nodes: [] } as never)
    vi.spyOn(PluginAdminApi.prototype, 'surfaceLinks').mockResolvedValue({ surfaces: [] })
    vi.spyOn(PluginAdminApi.prototype, 'runtime').mockRejectedValue(new Error('optional'))
    vi.spyOn(PluginAdminApi.prototype, 'composition').mockRejectedValue(new Error('optional'))
    vi.spyOn(PluginAdminApi.prototype, 'catalog').mockResolvedValue({ items: [], nextCursor: null })
    const accepted = (operationId: string) => ({ operationId, profile: activeContext.profile }) as never
    vi.spyOn(PluginAdminApi.prototype, 'inspect').mockResolvedValue(accepted('inspect'))
    const install = vi.spyOn(PluginAdminApi.prototype, 'install').mockResolvedValue(accepted('install'))
    const trust = vi.spyOn(PluginAdminApi.prototype, 'trust').mockResolvedValue(accepted('trust'))
    const enable = vi.spyOn(PluginAdminApi.prototype, 'enable').mockResolvedValue(accepted('enable'))
    vi.spyOn(PluginAdminApi.prototype, 'operation').mockImplementation(async (operationId) => {
      if (operationId === 'install') backend = untrusted
      if (operationId === 'trust') backend = trusted
      if (operationId === 'enable') backend = enabled
      return {
        ...settled(operationId, 'enable', backend ?? untrusted),
        operation: operationId,
        ...(operationId === 'inspect' ? { preview, installed: undefined } : {}),
      } as unknown as PackageOperation
    })
    for (const dialogId of ['plugin-detail', 'source-dialog', 'plugin-confirm']) {
      const dialog = document.createElement('dialog')
      dialog.id = dialogId
      document.body.append(dialog)
    }
    const host = document.body.appendChild(document.createElement('section'))
    const page = new PluginAdminPage({ surface: { host, render: () => null } })
    // Another page or the daemon reports a package change: the list is read again and stays unread
    // until the test answers.
    let answer: (() => void) | undefined
    const reread = () => {
      overview.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answer = () => resolve(snapshot())
          }),
      )
      window.dispatchEvent(new Event('agnes:plugins-invalidated'))
    }
    // The page announces each settled operation just before it goes on to the next step.
    const settledSteps: string[] = []
    const announced = () => {
      const last = page.viewContext().state.lastOperation?.operation
      if (last) settledSteps.push(last)
      if (last === step) reread()
    }
    window.addEventListener('agnes:packages-changed', announced)
    try {
      await page.start()
      await page.inspect(source, 'install', host)
      await vi.waitFor(() => expect(page.reviewState()).toMatchObject({ enables: true, busy: false }))
      if (step === 'review') {
        reread()
        await vi.waitFor(() => expect(answer).toBeDefined())
      }
      // What the primary button passes on when it is clicked now.
      const confirmed = page.confirmReview(page.reviewState()?.enables)
      await vi.waitFor(() => expect(answer).toBeDefined())
      if (step !== 'review') expect(settledSteps.at(-1)).toBe(step)
      await new Promise((resolve) => setTimeout(resolve, 0))
      answer?.()
      await confirmed
      await vi.waitFor(() => expect(enable).toHaveBeenCalledExactlyOnceWith(id))
      expect(install).toHaveBeenCalledExactlyOnceWith(source, integrity)
      expect(trust).toHaveBeenCalledExactlyOnceWith(id, integrity, capabilityHash)
      expect(page.viewContext().state.error).toBeUndefined()
    } finally {
      window.removeEventListener('agnes:packages-changed', announced)
      answer?.()
      page.dispose()
    }
  },
)

it('starts a new overview read once told the pending one is out of date', async () => {
  const answers: Array<() => void> = []
  const fetcher = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        answers.push(() => resolve(Response.json({ context, inventory: { packages: [] } })))
      }),
  )
  const first = PluginAdminApi.overview(fetcher)
  const joined = PluginAdminApi.overview(fetcher)
  expect(fetcher).toHaveBeenCalledTimes(1)
  PluginAdminApi.forgetPendingOverview(fetcher)
  const fresh = PluginAdminApi.overview(fetcher)
  expect(fetcher).toHaveBeenCalledTimes(2)
  for (const answer of answers) answer()
  await expect(Promise.all([first, joined, fresh])).resolves.toHaveLength(3)
})
