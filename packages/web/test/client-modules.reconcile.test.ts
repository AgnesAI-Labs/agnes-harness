// WC10 对账状态机测试：ready 挂载、幂等、名册移除级联卸载、失败隔离与重试、换版先卸后挂、epoch 失效丢弃、
// 慢包不占住全局临界区。

import { Context } from '@agnes/cordis'
import type { ApplicationState, ClientModuleListResult, ClientModuleRosterRow } from '@agnes/protocol'
import { JsonRpcError } from '@agnes/sdk/browser'
import {
  AgnesClientService,
  type ClientContext,
  CommandService,
  homeEntries,
  homeNavigation,
  SessionService,
  SlotRegistry,
  ThemeService,
} from '@agnes/web-client'
import { Window } from 'happy-dom'
import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { createBrowserClientRoster } from '../src/app/client-roster.js'
import { startPluginHotReload } from '../src/client-modules/hot-reload.js'
import { nextFrame } from '../src/client-modules/reconcile/priority.js'
import { readyRosterModules } from '../src/client-modules/reconcile/roster.js'
import { prepareDocumentStyles } from '../src/client-modules/reconcile/styles.js'
import {
  type ClientRoster,
  createReconciler,
  type ReadyClientModule,
} from '../src/client-modules/reconcile.js'
import { zhLocaleService } from './helpers/locale.js'

const additiveUiFeature = 'packages.additive-ui.v1'
const initialize = async (features?: readonly string[]) => ({
  agnesVersion: 'test',
  capabilities: {},
  ...(features === undefined ? {} : { features }),
})

function roster(mods: ReadyClientModule[]): ClientRoster {
  return {
    revision: `r-${mods.map((m) => m.revision).join(',')}`,
    modules: mods,
    statuses: [],
  }
}

function mod(packageId: string, revision: string): ReadyClientModule {
  return {
    packageId,
    revision,
    documentAdmission: { kind: 'release', bindingDigest: 'd'.repeat(64) },
    contentDigest: `sha256-${'c'.repeat(64)}`,
    entryUrl: `/${packageId}/${revision}/index.js`,
    styleUrls: [],
    slots: [],
    extIds: [],
  }
}

function styledMod(packageId: string, revision: string): ReadyClientModule {
  return { ...mod(packageId, revision), styleUrls: [`/${packageId}/${revision}/index.css`] }
}

function wireModule(
  packageId: string,
  documentAdmission: NonNullable<ClientModuleRosterRow['documentAdmission']>,
) {
  const rowId = `web:${packageId}`
  return {
    rowId,
    packageId,
    moduleName: packageId,
    enabled: true,
    phase: 'ready',
    revision: 'v1',
    entryUrl: `/plugins/${packageId}/v1/panel.js`,
    styleUrls: [`/plugins/${packageId}/v1/panel.css`],
    slots: [],
    extIds: [],
    documentAdmission,
    contentDigest: `sha256-${'c'.repeat(64)}`,
    binding: {
      owner: rowId,
      packageId,
      profileId: 'test',
      integrity: 'v1',
      activationId: 'one',
      lifetime: 'profile',
      availability: 'active',
    },
  } satisfies ClientModuleRosterRow
}

it('accepts only current profile additive assets bound to the exact approval path', () => {
  const bindingDigest = 'f'.repeat(64)
  const row = {
    ...wireModule('@test/additive', {
      kind: 'approved-additive',
      bindingDigest,
      approvedAt: '2026-12-08T00:00:00Z',
    }),
    clientId: 'additive',
    entryUrl: `/plugins/_additive/@test/additive/${bindingDigest}/index.js`,
    styleUrls: [`/plugins/_additive/@test/additive/${bindingDigest}/index.css`],
    homeEntries: [{ id: 'additive', placement: 'primary' as const }],
  }
  expect(readyRosterModules([row], 'test').map(({ entryUrl }) => entryUrl)).toEqual([row.entryUrl])
  expect(readyRosterModules([row], 'other')).toEqual([])
  for (const altered of [
    { ...row, entryUrl: `/plugins/_additive/@test/additive/${'0'.repeat(64)}/index.js` },
    {
      ...row,
      entryUrl: `/plugins/generations/12dcf8e0-119e-4f56-9f1d-111111111111/${row.entryUrl.slice(9)}`,
    },
    { ...row, styleUrls: ['/plugins/@test/additive/v1/index.css'] },
    { ...row, slots: ['workbench.panel'] },
  ])
    expect(readyRosterModules([altered], 'test')).toEqual([])
})

function latch() {
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { wait, release }
}

async function harness() {
  const ctx = new Context()
  // 直接构造：不依赖 SlotRegistry（对账机只管 import/plugin 生命周期）
  const loaded: string[] = []
  const disposed: string[] = []
  const plugins: { dispose(): Promise<void>; id: string }[] = []
  const importer = (url: string) => {
    loaded.push(url)
    if (url.includes('broken')) return Promise.reject(new Error('eval failed'))
    return Promise.resolve({ inject: [], apply: () => {} })
  }
  return { ctx, loaded, disposed, plugins, importer }
}

// 把 ctx.plugin 换成记录型桩：真实挂载语义已由 web-client 测试覆盖，这里聚焦状态机。
function stubPlugin(ctx: Context, log: { loaded: string[]; disposed: string[] }) {
  const original = ctx.plugin.bind(ctx)
  const pluginStub = (modLike: unknown, config?: unknown) => {
    void modLike
    const id = (config as { packageId: string }).packageId
    log.loaded.push(`apply:${id}`)
    const fiber = {
      async dispose() {
        log.disposed.push(`dispose:${id}`)
      },
    }
    return Object.assign(Promise.resolve(fiber), fiber)
  }
  ;(ctx as unknown as { plugin: unknown }).plugin = pluginStub
  void original
}

it('uses the legacy roster without probing when initialize explicitly omits Additive UI, then renegotiates on reconnect', async () => {
  const legacy = {
    revision: 'legacy',
    serverTime: '2026-12-08T00:00:00Z',
    modules: [],
    rows: [],
    statuses: [],
  }
  const list = vi.fn(async () => legacy)
  const listAdditive = vi.fn(async () => ({ ...legacy, revision: 'additive' }))
  let features: string[] = []
  const adapter = createBrowserClientRoster(
    {
      initialize: () => initialize(features),
      clientModules: { list, listAdditive },
      request: async () => ({
        revision: 1,
        status: 'host',
        selection: null,
        effective: null,
        assets: {},
        candidates: [],
      }),
    },
    () => ({ profile: 'test', sessionId: 'session-a', generation: 1 }),
  )
  adapter.setOnline(true)
  await expect(adapter.source.list()).resolves.toMatchObject({
    revision: 'legacy',
    additiveUnavailable: 'unsupported',
  })
  expect(list.mock.calls).toEqual([['test', 'session-a']])
  expect(listAdditive).not.toHaveBeenCalled()

  adapter.setOnline(false)
  features = [additiveUiFeature]
  adapter.setOnline(true)
  const roster = await adapter.source.list()
  expect(roster.revision).toBe('additive')
  expect(roster).not.toHaveProperty('additiveUnavailable')
  expect(listAdditive.mock.calls).toEqual([['test', 'session-a']])
  expect(list).toHaveBeenCalledTimes(1)
})

it.each([
  { advertisement: 'unknown', features: undefined },
  { advertisement: 'supported', features: [additiveUiFeature] },
])(
  'falls back only on exact method absence when support is $advertisement and resets on reconnect',
  async ({ features }) => {
    const missing = new JsonRpcError({
      code: -32601,
      message: 'Unknown method',
      data: { code: 'METHOD_NOT_FOUND' },
    })
    const handshake = vi.fn(() => initialize(features))
    const list = vi.fn(async () => ({
      revision: 'legacy',
      serverTime: '2026-12-08T00:00:00Z',
      modules: [],
      rows: [],
      statuses: [],
    }))
    const listAdditive = vi
      .fn()
      .mockRejectedValueOnce(missing)
      .mockRejectedValueOnce(
        new JsonRpcError({ code: -32004, message: 'Denied', data: { code: 'CAPABILITY_DENIED' } }),
      )
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockRejectedValueOnce(
        new JsonRpcError({ code: -32601, message: 'Other error', data: { code: 'UNKNOWN_ERROR' } }),
      )
      .mockResolvedValueOnce({ revision: 'incomplete', statuses: [] })
    const adapter = createBrowserClientRoster(
      {
        initialize: handshake,
        clientModules: { list, listAdditive },
        request: async () => ({
          revision: 1,
          status: 'host',
          selection: null,
          effective: null,
          assets: {},
          candidates: [],
        }),
      },
      () => ({ profile: 'test', sessionId: undefined, generation: 1 }),
    )
    adapter.setOnline(true)
    await expect(adapter.source.list()).resolves.toMatchObject({
      revision: 'legacy',
      additiveUnavailable: 'unsupported',
    })
    await expect(adapter.source.list()).resolves.toMatchObject({ revision: 'legacy' })
    expect(listAdditive).toHaveBeenCalledTimes(1)
    adapter.setOnline(false)
    adapter.setOnline(true)
    handshake.mockRejectedValueOnce(missing)
    await expect(adapter.source.list()).rejects.toBe(missing)
    expect(listAdditive).toHaveBeenCalledTimes(1)
    await expect(adapter.source.list()).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
    await expect(adapter.source.list()).rejects.toThrow('connection reset')
    await expect(adapter.source.list()).rejects.toMatchObject({ data: { code: 'UNKNOWN_ERROR' } })
    await expect(adapter.source.list()).rejects.toThrow('Incomplete client module roster')
    expect(list).toHaveBeenCalledTimes(2)
  },
)

it('preserves legacy presentation retry after additive retries exhaust and can recover additive independently', async () => {
  vi.useFakeTimers()
  const browser = new Window({ url: 'http://localhost/' })
  vi.stubGlobal('window', browser)
  vi.stubGlobal('document', browser.document)
  vi.stubGlobal('location', browser.location)
  const h = await harness()
  stubPlugin(h.ctx, h)
  const presentation = wireModule('approved-app', {
    kind: 'approved-presentation',
    bindingDigest: 'a'.repeat(64),
    presentationRevision: 1,
  })
  const bindingDigest = 'b'.repeat(64)
  const additive = {
    ...wireModule('additive', {
      kind: 'approved-additive',
      bindingDigest,
      approvedAt: '2026-12-08T00:00:00Z',
    }),
    clientId: 'additive',
    entryUrl: `/plugins/_additive/additive/${bindingDigest}/index.js`,
    styleUrls: [],
    homeEntries: [{ id: 'additive', placement: 'primary' as const }],
  }
  let additiveUnavailable = false
  let applicationUnavailable = false
  const listAdditive = vi.fn(async () => ({
    revision: 'same',
    serverTime: '2026-12-08T00:00:00Z',
    modules: [],
    rows: additiveUnavailable ? [presentation] : [presentation, additive],
    statuses: [],
    ...(additiveUnavailable ? { additiveAuthority: 'unavailable' as const } : {}),
  }))
  const adapter = createBrowserClientRoster(
    {
      initialize: () => initialize([additiveUiFeature]),
      clientModules: {
        list: async () => {
          throw new Error('unexpected legacy roster request')
        },
        listAdditive,
      },
      request: async () => {
        if (applicationUnavailable) throw new Error('temporary application failure')
        return { revision: 1, status: 'host', selection: null, effective: null, assets: {}, candidates: [] }
      },
    },
    () => ({ profile: 'test', sessionId: undefined, generation: 1 }),
  )
  adapter.setOnline(true)
  const reloadRequired = vi.fn()
  const reconciler = createReconciler({
    ctx: h.ctx,
    source: { ...adapter.source, reloadRequired },
    importer: h.importer,
    prepareStyles: async () => ({ activate() {}, dispose() {} }),
  })
  const phase = (rowId: string) => reconciler.snapshot().get(rowId)?.phase
  try {
    await reconciler.reconcileNow()
    expect(phase(presentation.rowId)).toBe('active')
    expect(phase(additive.rowId)).toBe('active')

    additiveUnavailable = true
    await reconciler.invalidate()
    await vi.advanceTimersByTimeAsync(8000)
    expect(listAdditive).toHaveBeenCalledTimes(5)
    expect(phase(presentation.rowId)).toBe('active')
    expect(phase(additive.rowId)).toBe('idle')

    applicationUnavailable = true
    await reconciler.invalidate()
    expect(phase(presentation.rowId)).toBe('idle')
    applicationUnavailable = false
    await vi.advanceTimersByTimeAsync(1000)
    expect(phase(presentation.rowId)).toBe('active')
    expect(phase(additive.rowId)).toBe('idle')

    applicationUnavailable = true
    additiveUnavailable = false
    await reconciler.invalidate()
    expect(phase(presentation.rowId)).toBe('idle')
    expect(phase(additive.rowId)).toBe('active')
    expect(reloadRequired).not.toHaveBeenCalled()
  } finally {
    await h.ctx.fiber.dispose()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    await browser.happyDOM.close()
  }
})

it('suspends only additive authority and never applies a revoked import or its reapproval in that document', async () => {
  const h = await harness()
  stubPlugin(h.ctx, h)
  const oldApplication = {
    ...mod('old-app', 'v1'),
    documentAdmission: {
      kind: 'approved-presentation' as const,
      bindingDigest: 'a'.repeat(64),
      presentationRevision: 1,
    },
  }
  const approval = {
    ...mod('additive', 'v1'),
    documentAdmission: {
      kind: 'approved-additive' as const,
      bindingDigest: 'b'.repeat(64),
      approvedAt: '2026-12-08T00:00:00Z',
    },
    homeEntries: [
      {
        id: 'eager-page',
        placement: 'primary' as const,
        navigation: {
          title: 'Eager page',
          icon: 'file',
          order: 5,
        },
      },
    ],
  }
  const late = latch()
  let current = roster([oldApplication, approval])
  const reloadRequired = vi.fn()
  const reconciler = createReconciler({
    ctx: h.ctx,
    source: { list: async () => current, reloadRequired },
    importer: async (url) => {
      h.loaded.push(url)
      if (url === approval.entryUrl) await late.wait
      return { apply: () => {} }
    },
  })
  try {
    const initial = reconciler.reconcileNow()
    await vi.waitFor(() => expect(h.loaded).toContain(approval.entryUrl))
    current = { ...roster([oldApplication]), additiveUnavailable: 'unavailable' }
    const suspended = reconciler.invalidate()
    await vi.waitFor(() => expect(reconciler.snapshot().get('old-app')?.phase).toBe('active'))
    expect(reloadRequired).not.toHaveBeenCalled()
    // An authoritative withdrawal arrives while the now-retired import is still resolving.
    current = roster([oldApplication])
    const withdrawal = reconciler.invalidate()
    await vi.waitFor(() => expect(reloadRequired).toHaveBeenCalled())
    late.release()
    await Promise.all([initial, suspended, withdrawal])
    current = roster([
      oldApplication,
      {
        ...approval,
        documentAdmission: { ...approval.documentAdmission, bindingDigest: 'e'.repeat(64) },
        entryUrl: '/additive/reapproved.js',
      },
    ])
    await reconciler.invalidate()
    expect(h.loaded).not.toContain('apply:additive')
    expect(h.loaded).not.toContain('/additive/reapproved.js')
    expect(h.loaded.filter((step) => step === 'apply:old-app')).toEqual(['apply:old-app'])
  } finally {
    late.release()
    await h.ctx.fiber.dispose()
  }
})

it.each(['frame', 'timeout', 'abort'])('releases sidebar activation on %s', async (reason) => {
  vi.useFakeTimers()
  // A hidden iframe can report a visible document while Chrome withholds animation frames.
  const frames: FrameRequestCallback[] = []
  vi.stubGlobal('document', { visibilityState: 'visible' })
  vi.stubGlobal('navigator', { userAgent: 'Chrome' })
  vi.stubGlobal('requestAnimationFrame', frames.push.bind(frames))
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.splice(id - 1, 1))
  try {
    const controller = new AbortController()
    let ready = false
    const pending = nextFrame(controller.signal).then(() => {
      ready = true
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(ready).toBe(false)
    if (reason === 'frame') frames.shift()?.(16)
    else if (reason === 'abort') controller.abort()
    else await vi.advanceTimersByTimeAsync(100)
    await Promise.resolve()
    expect(ready).toBe(true)
    await pending
    expect(frames).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})

describe('client reconciler（WC10 前端状态机）', () => {
  it.each(['en', 'zh-CN'] as const)(
    'publishes primary roster navigation before importing and revokes failed/disabled rows in %s',
    async (language) => {
      const h = await harness()
      stubPlugin(h.ctx, h)
      const row: ReadyClientModule = {
        ...mod('declared-page', 'v1'),
        rowId: 'web:declared-page',
        binding: {
          owner: 'web:declared-page',
          lifetime: 'profile',
          availability: 'active',
          packageId: 'declared-page',
          integrity: 'v1',
          profileId: 'test',
          activationId: 'current',
        },
        homeEntries: [
          {
            id: 'declared-page',
            placement: 'primary',
            navigation: {
              title: 'Device console',
              titles: { 'zh-CN': '设备控制台' },
              icon: 'cpu',
              order: 40,
            },
          },
        ],
      }
      let rows = [row]
      const locale = zhLocaleService()
      // LocaleService exposes the active UI language independently of module execution.
      locale.setLocale(language)
      const reconciler = createReconciler({
        ctx: h.ctx,
        source: { list: async () => roster(rows) },
        importer: h.importer,
        locale,
      })
      try {
        await reconciler.reconcileNow()
        expect(h.loaded).toEqual([])
        expect(
          readyRosterModules(
            [
              { rowId: 'web:disabled', enabled: false, phase: 'ready', moduleName: 'page' },
              { rowId: 'web:failed', enabled: true, phase: 'blocked', moduleName: 'page' },
            ],
            'test',
          ),
        ).toEqual([])
        const entry = homeEntries.get('declared-page')!
        expect(entry).toMatchObject({ placement: 'primary', icon: 'cpu', order: 40 })
        expect(locale.t(entry.titleKey)).toBe(language === 'zh-CN' ? '设备控制台' : 'Device console')
        homeNavigation.open('declared-page')
        await reconciler.reconcileNow()
        expect(h.loaded).toContain(row.entryUrl)
        // A declaration alone cannot substitute for the module's actual component registration.
        expect(homeEntries.get('declared-page')).toBeUndefined()
        rows = []
        await reconciler.reconcileNow()
        expect(homeEntries.get('declared-page')).toBeUndefined()
        homeNavigation.close()
        rows = [row]
        await reconciler.reconcileNow()
        expect(homeEntries.get('declared-page')).toBeDefined()
        rows = [{ ...row, revision: 'broken', entryUrl: '/broken/index.js' }]
        await reconciler.reconcileNow()
        homeNavigation.open('declared-page')
        await reconciler.reconcileNow()
        expect(reconciler.snapshot().get('web:declared-page')?.phase).toBe('failed')
        expect(homeEntries.get('declared-page')).toBeUndefined()
        homeNavigation.close()
        await reconciler.invalidate()
        expect(homeEntries.get('declared-page')).toBeUndefined()
      } finally {
        homeNavigation.close()
        rows = []
        await reconciler.reconcileNow()
        await h.ctx.fiber.dispose()
      }
    },
  )
  it.each([true, false])(
    'keeps primary navigation (metadata: %s) through a generation gap and an overlapping replacement',
    async (metadata) => {
      const ctx = new Context()
      await ctx.plugin(SlotRegistry)
      new AgnesClientService(ctx, { sessions: { get: () => undefined } } as never)
      new CommandService(ctx, async () => true)
      new SessionService(ctx)
      new ThemeService(ctx, 'light')
      const locale = zhLocaleService()
      ctx.provide('locale', locale)
      const row: ReadyClientModule = {
        ...mod('generation-page', 'v1'),
        rowId: 'web:generation-page',
        binding: {
          owner: 'web:generation-page',
          lifetime: 'profile',
          availability: 'active',
          packageId: 'generation-page',
          integrity: 'v1',
          profileId: 'test',
          activationId: 'one',
        },
        homeEntries: [
          {
            id: 'generation-page',
            placement: 'primary',
            ...(metadata
              ? {
                  navigation: {
                    title: 'Generation page',
                    icon: 'cpu',
                    order: 40,
                  },
                }
              : {}),
          },
        ],
      }
      let current = roster([row])
      let release: (() => void) | undefined
      let mounted: ClientContext | undefined
      const reconciler = createReconciler({
        ctx,
        locale,
        source: { list: async () => current },
        importer: async () => {
          if (release)
            await new Promise<void>((resolve) => {
              release = resolve
            })
          return {
            apply(context: ClientContext) {
              mounted = context
              context.homeEntries.register({
                id: 'generation-page',
                placement: 'primary',
                titleKey: 'Generation page',
                icon: 'cpu',
                order: 40,
                component: () => null,
              })
            },
          }
        },
      })
      try {
        await reconciler.reconcileNow()
        homeNavigation.open('generation-page')
        await reconciler.reconcileNow()
        const previous = homeEntries.get('generation-page')
        expect(previous).toBeDefined()
        current = {
          ...roster([]),
          statuses: [
            {
              packageId: row.packageId,
              installedRevision: 'v1',
              backendRevision: null,
              state: 'blocked',
              reason: 'backend-revision-unavailable',
            },
          ],
        }
        await reconciler.invalidate()
        expect(homeEntries.get('generation-page')).toBeDefined()
        expect(mounted?.availability.getSnapshot()?.availability).toBe('disabled')
        await reconciler.invalidate()
        expect(homeEntries.get('generation-page')).toBeDefined()
        current = roster([{ ...row, binding: { ...row.binding!, activationId: 'two' } }])
        await reconciler.invalidate()
        expect(homeEntries.get('generation-page')).toBeDefined()
        expect(homeEntries.get('generation-page')).not.toBe(previous)
        expect(mounted?.availability.getSnapshot()?.activationId).toBe('two')
        release = () => {}
        current = roster([{ ...row, binding: { ...row.binding!, activationId: 'three' } }])
        const pending = reconciler.invalidate()
        await vi.waitFor(() => expect(reconciler.snapshot().get(row.rowId!)?.phase).toBe('loading'))
        expect(homeEntries.get('generation-page')).toBeDefined()
        const overlap = reconciler.invalidate()
        release?.()
        release = undefined
        await Promise.all([pending, overlap])
        expect(homeEntries.get('generation-page')).toBeDefined()
        expect(mounted?.availability.getSnapshot()?.availability).toBe('active')
        expect(mounted?.availability.getSnapshot()?.activationId).toBe('three')
        current = {
          ...roster([]),
          statuses: [
            {
              packageId: row.packageId,
              installedRevision: 'v1',
              backendRevision: null,
              state: 'blocked',
              reason: 'resources-invalid',
            },
          ],
        }
        await reconciler.invalidate()
        expect(homeEntries.get('generation-page')).toBeUndefined()
      } finally {
        release?.()
        homeNavigation.close()
        current = roster([])
        await reconciler.invalidate()
        await ctx.fiber.dispose()
      }
    },
  )
  it('excludes old, unbound, and isolated rows before resolving executable assets', async () => {
    const h = await harness()
    const admitted = wireModule('sample', { kind: 'release', bindingDigest: 'd'.repeat(64) })
    const prepares = vi.fn(async () => ({ activate() {}, dispose() {} }))
    const { contentDigest: _digest, ...missingDigest } = admitted
    const { documentAdmission: _admission, ...legacy } = admitted
    const refused = [
      legacy,
      missingDigest,
      { ...admitted, documentAdmission: { kind: 'release' as const, bindingDigest: 'unknown' } },
      {
        ...admitted,
        documentAdmission: {
          kind: 'approved-presentation' as const,
          bindingDigest: 'd'.repeat(64),
          presentationRevision: -1,
        },
      },
      { ...admitted, binding: { ...admitted.binding, profileId: 'other' } },
      { ...admitted, entryUrl: '/plugins/other/v1/panel.js' },
      { ...admitted, rendererDataUrl: '/plugins/sample/v1/panel.js?agnes_ui_source=1' },
    ]
    let current = roster(refused.flatMap((row) => readyRosterModules([row], 'test')))
    const reconciler = createReconciler({
      ctx: h.ctx,
      importer: h.importer,
      prepareStyles: prepares,
      source: { list: async () => current },
    })
    try {
      await reconciler.reconcileNow()
      await reconciler.reload('sample', 'v1')
      expect(h.loaded).toEqual([])
      expect(prepares).not.toHaveBeenCalled()
      current = roster(readyRosterModules([admitted], 'test'))
      await reconciler.reconcileNow()
      expect(h.loaded).toEqual([admitted.entryUrl])
      expect(prepares).toHaveBeenCalledOnce()
    } finally {
      await h.ctx.fiber.dispose()
    }
  })

  it('admits release UI but defers presentation assets until the roster matches the application revision', async () => {
    const h = await harness()
    stubPlugin(h.ctx, { loaded: [], disposed: [] })
    const release = wireModule('release-ui', { kind: 'release', bindingDigest: 'd'.repeat(64) })
    let presentationRevision = 1
    let applicationUnavailable = true
    const application: ApplicationState = {
      revision: 2,
      status: 'host',
      selection: null,
      effective: null,
      assets: {},
      candidates: [],
    }
    const rosterSource = createBrowserClientRoster(
      {
        initialize,
        clientModules: {
          list: async () => {
            throw new Error('unexpected legacy roster request')
          },
          async listAdditive() {
            return {
              revision: 'roster',
              serverTime: '2026-01-01T00:00:00.000Z',
              statuses: [],
              modules: [],
              rows: [
                release,
                wireModule('approved-ui', {
                  kind: 'approved-presentation',
                  bindingDigest: 'a'.repeat(64),
                  presentationRevision,
                }),
              ],
            }
          },
        },
        request: async () => {
          if (applicationUnavailable) throw new Error('temporary application read failure')
          return application
        },
      },
      () => ({ profile: 'test', sessionId: undefined, generation: 1 }),
    )
    rosterSource.setOnline(true)
    const prepared: string[] = []
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { list: rosterSource.source.list },
      importer: h.importer,
      prepareStyles: async (target) => {
        prepared.push(...target.styleUrls)
        return { activate() {}, dispose() {} }
      },
    })
    try {
      await reconciler.reconcileNow()
      expect(h.loaded).toEqual(['/plugins/release-ui/v1/panel.js'])
      expect(prepared).toEqual(['/plugins/release-ui/v1/panel.css'])

      applicationUnavailable = false
      await reconciler.invalidate()
      expect(h.loaded).toEqual(['/plugins/release-ui/v1/panel.js'])
      presentationRevision = application.revision
      await reconciler.invalidate()
      expect(h.loaded).toEqual(['/plugins/release-ui/v1/panel.js', '/plugins/approved-ui/v1/panel.js'])
      expect(prepared).toEqual(['/plugins/release-ui/v1/panel.css', '/plugins/approved-ui/v1/panel.css'])
    } finally {
      await h.ctx.fiber.dispose()
    }
  })

  it('does not start JavaScript or CSS after a queued target loses its roster', async () => {
    const h = await harness()
    const start = latch()
    const resume = latch()
    const prepareStyles = vi.fn(async () => ({ activate() {}, dispose() {} }))
    let current = roster([styledMod('a', 'v1')])
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { list: async () => current },
      importer: h.importer,
      prepareStyles,
      onLifecycleStep: async (step) => {
        if (step !== 'prefetch') return
        start.release()
        await resume.wait
      },
    })
    const pending = reconciler.reconcileNow()
    try {
      await start.wait
      current = roster([])
      await reconciler.invalidate()
      resume.release()
      await pending
      expect(h.loaded).toEqual([])
      expect(prepareStyles).not.toHaveBeenCalled()
    } finally {
      resume.release()
      await pending
      await h.ctx.fiber.dispose()
    }
  })

  it.each([
    'offline',
    'roster-request',
    'application-request',
    'flagged-roster',
    'flagged-roster-and-application',
  ] as const)(
    'revalidates approved UI after %s without treating an unreadable grant as withdrawal',
    async (failure) => {
      vi.useFakeTimers()
      const browser = new Window({ url: 'http://localhost/' })
      vi.stubGlobal('window', browser)
      vi.stubGlobal('document', browser.document)
      vi.stubGlobal('location', browser.location)
      const h = await harness()
      stubPlugin(h.ctx, { loaded: [], disposed: [] })
      const release = wireModule('release-ui', { kind: 'release', bindingDigest: 'd'.repeat(64) })
      const approved = wireModule('approved-ui', {
        kind: 'approved-presentation',
        bindingDigest: 'a'.repeat(64),
        presentationRevision: 1,
      })
      const application: ApplicationState = {
        revision: 1,
        status: 'host',
        selection: null,
        effective: null,
        assets: {},
        candidates: [],
      }
      let unavailable = false
      let rows = [release, approved]
      const adapter = createBrowserClientRoster(
        {
          initialize,
          clientModules: {
            list: async () => {
              throw new Error('unexpected legacy roster request')
            },
            listAdditive: async (): Promise<ClientModuleListResult & { rows: ClientModuleRosterRow[] }> => {
              if (unavailable && failure === 'roster-request') throw new Error('temporary roster failure')
              const flagged =
                unavailable && (failure === 'flagged-roster' || failure === 'flagged-roster-and-application')
              return {
                revision: 'same',
                serverTime: '2026-01-01T00:00:00.000Z',
                modules: [],
                rows: flagged ? [release] : rows,
                statuses: [],
                ...(flagged ? { presentationAuthority: 'unavailable' } : {}),
              }
            },
          },
          request: async () => {
            if (
              unavailable &&
              (failure === 'application-request' || failure === 'flagged-roster-and-application')
            )
              throw new Error('temporary application failure')
            return application
          },
        },
        () => ({ profile: 'test', sessionId: undefined, generation: 1 }),
      )
      adapter.setOnline(true)
      const styles = new Set<string>()
      const removed = vi.fn()
      const reloadRequired = vi.fn()
      const reconciler = createReconciler({
        ctx: h.ctx,
        source: { ...adapter.source, reloadRequired },
        importer: h.importer,
        removeOwner: removed,
        prepareStyles: async (target) => ({
          activate() {
            styles.add(target.packageId)
          },
          dispose() {
            styles.delete(target.packageId)
          },
        }),
      })
      try {
        await reconciler.reconcileNow()
        expect(styles.has('approved-ui')).toBe(true)
        unavailable = true
        if (failure === 'offline') adapter.setOnline(false)
        await reconciler.invalidate()
        expect(styles.has('approved-ui')).toBe(false)
        expect(styles.has('release-ui')).toBe(true)
        expect(removed).toHaveBeenCalledWith('web:approved-ui')
        expect(reloadRequired).not.toHaveBeenCalled()
        expect(reconciler.snapshot().get('web:approved-ui')?.phase).toBe('idle')
        unavailable = false
        if (failure === 'offline') {
          adapter.setOnline(true)
          await reconciler.invalidate()
        } else {
          await vi.advanceTimersByTimeAsync(1000)
        }
        expect(styles.has('approved-ui')).toBe(true)
        expect(reconciler.snapshot().get('web:approved-ui')?.phase).toBe('active')
        expect(reloadRequired).not.toHaveBeenCalled()
        // A later authoritative withdrawal still poisons this document; recovery is not a grant.
        // A failed application read must not hide a withdrawal confirmed by the readable roster.
        if (failure === 'application-request') unavailable = true
        rows = [release]
        await reconciler.invalidate()
        expect(reloadRequired).toHaveBeenCalledOnce()
        expect(styles.has('approved-ui')).toBe(false)
        unavailable = false
        rows = [release, approved]
        await reconciler.invalidate()
        expect(styles.has('approved-ui')).toBe(false)
      } finally {
        await h.ctx.fiber.dispose()
        vi.useRealTimers()
        vi.unstubAllGlobals()
        await browser.happyDOM.close()
      }
    },
  )

  it.each([
    ['script', 'recover'],
    ['styles', 'recover'],
    ['script', 'scope-change'],
    ['script', 'withdrawal'],
    ['script', 'unrelated-load'],
  ] as const)(
    'settles a consumed same-revision reload across an approval retry (%s preparation, %s)',
    async (stage, outcome) => {
      vi.useFakeTimers()
      const browser = new Window({ url: 'http://localhost/' })
      vi.stubGlobal('window', browser)
      vi.stubGlobal('document', browser.document)
      vi.stubGlobal('location', browser.location)
      const ctx = new Context()
      await ctx.plugin(SlotRegistry)
      new AgnesClientService(ctx, { sessions: { get: () => undefined } } as never)
      new CommandService(ctx, async () => true)
      new SessionService(ctx)
      new ThemeService(ctx, 'light')
      zhLocaleService(ctx)
      const release = wireModule('reload-release', { kind: 'release', bindingDigest: 'd'.repeat(64) })
      const approved = wireModule('retry-approved', {
        kind: 'approved-presentation',
        bindingDigest: 'a'.repeat(64),
        presentationRevision: 1,
      })
      let applicationUnavailable = false
      let rows = [release, approved]
      let selection = 1
      const adapter = createBrowserClientRoster(
        {
          initialize,
          clientModules: {
            list: async () => {
              throw new Error('unexpected legacy roster request')
            },
            listAdditive: async () => ({
              revision: 'same',
              serverTime: '2026-01-01T00:00:00.000Z',
              modules: [],
              rows,
              statuses: [],
            }),
          },
          request: async () => {
            if (applicationUnavailable) throw new Error('temporary application failure')
            return {
              revision: 1,
              status: 'host',
              selection: null,
              effective: null,
              assets: {},
              candidates: [],
            }
          },
        },
        () => ({ profile: 'test', sessionId: undefined, generation: selection }),
      )
      adapter.setOnline(true)
      const started = latch()
      const finish = latch()
      const approvedStarted = latch()
      const finishApproved = latch()
      let implementation = 1
      const applied: number[] = []
      const reconciler = createReconciler({
        ctx,
        source: { ...adapter.source, reloadRequired: () => {} },
        importer: async (url) => {
          const code = implementation
          const isRelease = url === release.entryUrl
          if (isRelease && code === 2 && stage === 'script') {
            started.release()
            await finish.wait
          }
          if (!isRelease && code === 2 && outcome === 'unrelated-load') {
            approvedStarted.release()
            await finishApproved.wait
          }
          return {
            apply: () => {
              if (isRelease) applied.push(code)
            },
          }
        },
        prepareStyles: async (target) => {
          if (target.packageId === release.packageId && implementation === 2 && stage === 'styles') {
            started.release()
            await finish.wait
          }
          return { activate() {}, dispose() {} }
        },
      })
      const requests: string[] = []
      let stop = () => {}
      try {
        await reconciler.reconcileNow()
        expect(applied).toEqual([1])
        implementation = 2
        applicationUnavailable = true
        stop = startPluginHotReload({
          reconciler,
          fetch: async (url) => {
            requests.push(String(url))
            return Response.json({
              epoch: 'one',
              cursor: 1,
              reset: false,
              events: requests.length === 1 ? [{ id: release.packageId, rev: release.revision }] : [],
            })
          },
        })
        await started.wait
        applicationUnavailable = false
        if (outcome === 'scope-change') selection++
        if (outcome === 'withdrawal') rows = [approved]
        const recovers = outcome === 'recover' || outcome === 'unrelated-load'
        const revalidation = recovers ? undefined : reconciler.invalidate()
        await vi.advanceTimersByTimeAsync(1000)
        finish.release()
        await vi.advanceTimersByTimeAsync(0)
        if (outcome === 'unrelated-load') {
          await approvedStarted.wait
          expect(applied).toEqual([1, 2])
          const reread = reconciler.invalidate()
          await vi.advanceTimersByTimeAsync(0)
          finishApproved.release()
          await reread
        }
        await revalidation
        await vi.advanceTimersByTimeAsync(1000)
        expect(requests).toContain('/plugins/changes?epoch=one&cursor=1')
        if (recovers) {
          expect(applied).toEqual([1, 2])
          expect(reconciler.snapshot().get(release.rowId)?.phase).toBe('active')
        } else {
          expect(applied).toEqual([1])
          // A retired hint cannot force another update after a scope change or withdrawal.
          rows = [release, approved]
          await reconciler.invalidate()
          await reconciler.invalidate()
          expect(applied).toEqual(outcome === 'withdrawal' ? [1, 2] : [1])
        }
      } finally {
        stop()
        finish.release()
        finishApproved.release()
        await vi.advanceTimersByTimeAsync(0)
        await ctx.fiber.dispose()
        vi.unstubAllGlobals()
        await browser.happyDOM.close()
        vi.useRealTimers()
      }
    },
  )

  it.each([
    ['roster', 'recovery'],
    ['application', 'recovery'],
    ['roster', 'scope-change'],
    ['roster', 'dispose'],
    ['roster', 'exhaustion'],
  ] as const)('bounds cold %s retries and respects %s', async (failure, outcome) => {
    vi.useFakeTimers()
    const h = await harness()
    stubPlugin(h.ctx, { loaded: [], disposed: [] })
    const release = wireModule('release-ui', { kind: 'release', bindingDigest: 'd'.repeat(64) })
    const approved = wireModule('retry-approved', {
      kind: 'approved-presentation',
      bindingDigest: 'a'.repeat(64),
      presentationRevision: 1,
    })
    let unavailable = true
    let generation = 1
    const list = vi.fn(async () => {
      if (unavailable && failure === 'roster') throw new Error('temporary roster failure')
      return {
        revision: 'same',
        serverTime: '2026-01-01T00:00:00.000Z',
        modules: [],
        rows: [release, approved],
        statuses: [],
      }
    })
    const request = vi.fn(async (): Promise<ApplicationState> => {
      if (unavailable && failure === 'application') throw new Error('temporary application failure')
      return { revision: 1, status: 'host', selection: null, effective: null, assets: {}, candidates: [] }
    })
    const adapter = createBrowserClientRoster(
      { initialize, clientModules: { list, listAdditive: list }, request },
      () => ({
        profile: 'test',
        sessionId: undefined,
        generation,
      }),
    )
    adapter.setOnline(true)
    const { list: readRoster, identity, available } = adapter.source
    const reloadRequired = vi.fn()
    const styles = new Set<string>()
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: {
        list: readRoster,
        ...(identity ? { identity } : {}),
        ...(available ? { available } : {}),
        reloadRequired,
      },
      importer: h.importer,
      prepareStyles: async (target) => ({
        activate() {
          styles.add(target.packageId)
        },
        dispose() {
          styles.delete(target.packageId)
        },
      }),
    })
    try {
      await reconciler.reconcileNow()
      expect(styles.has('retry-approved')).toBe(false)
      expect(styles.has('release-ui')).toBe(failure === 'application')
      expect(h.loaded).not.toContain(approved.entryUrl)
      if (outcome === 'scope-change') generation++
      if (outcome === 'dispose') await h.ctx.fiber.dispose()
      if (outcome !== 'exhaustion') unavailable = false
      await vi.advanceTimersByTimeAsync(999)
      expect(list).toHaveBeenCalledTimes(1)
      expect(request).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      if (outcome === 'exhaustion') {
        expect(list).toHaveBeenCalledTimes(2)
        await vi.advanceTimersByTimeAsync(1999)
        expect(list).toHaveBeenCalledTimes(2)
        await vi.advanceTimersByTimeAsync(1)
        expect(list).toHaveBeenCalledTimes(3)
        await vi.advanceTimersByTimeAsync(4999)
        expect(list).toHaveBeenCalledTimes(3)
        await vi.advanceTimersByTimeAsync(1)
        expect(list).toHaveBeenCalledTimes(4)
      }
      if (outcome === 'recovery') {
        expect(styles.has('retry-approved')).toBe(true)
        expect(styles.has('release-ui')).toBe(true)
        expect(reconciler.snapshot().get('web:retry-approved')?.phase).toBe('active')
      } else expect(styles.size).toBe(0)
      const reads = outcome === 'exhaustion' ? 4 : outcome === 'recovery' ? 2 : 1
      await vi.advanceTimersByTimeAsync(60000)
      expect(list).toHaveBeenCalledTimes(reads)
      expect(request).toHaveBeenCalledTimes(reads)
      expect(reloadRequired).not.toHaveBeenCalled()
    } finally {
      await h.ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it.each(['withdrawal', 'approval-binding', 'content', 'activation', 'revision', 'entry'] as const)(
    'revokes approved styling before slow disposal on %s and never restores it in that document',
    async (change) => {
      const h = await harness()
      const disposeStarted = latch()
      const resume = latch()
      const binding = wireModule('exception', { kind: 'release', bindingDigest: 'a'.repeat(64) }).binding
      const exception: ReadyClientModule = {
        ...styledMod('exception', 'v1'),
        binding,
        documentAdmission: {
          kind: 'approved-presentation',
          bindingDigest: 'b'.repeat(64),
          presentationRevision: 1,
        },
      }
      const styles = new Set<string>()
      const reloadRequired = vi.fn()
      let current = roster([exception])
      ;(h.ctx as unknown as { plugin: unknown }).plugin = () => {
        const fiber = {
          dispose: async () => {
            disposeStarted.release()
            await resume.wait
          },
        }
        return Object.assign(Promise.resolve(fiber), fiber)
      }
      const reconciler = createReconciler({
        ctx: h.ctx,
        source: { list: async () => current, reloadRequired },
        importer: h.importer,
        prepareStyles: async (target) => ({
          activate() {
            styles.add(target.packageId)
          },
          dispose() {
            styles.delete(target.packageId)
          },
        }),
      })
      let removed: Promise<void> | undefined
      try {
        await reconciler.reconcileNow()
        expect(styles.has('exception')).toBe(true)
        const replacement: ReadyClientModule = {
          ...exception,
          ...(change === 'approval-binding'
            ? {
                documentAdmission: { ...exception.documentAdmission, bindingDigest: 'a'.repeat(64) },
              }
            : {}),
          ...(change === 'content' ? { contentDigest: `sha256-${'e'.repeat(64)}` } : {}),
          ...(change === 'activation' ? { binding: { ...binding, activationId: 'replacement' } } : {}),
          ...(change === 'revision' ? { revision: 'v2' } : {}),
          ...(change === 'entry' ? { entryUrl: '/exception/v2/index.js' } : {}),
        }
        current =
          change !== 'withdrawal'
            ? roster([replacement])
            : {
                ...roster([]),
                statuses: [
                  {
                    packageId: 'exception',
                    installedRevision: 'v1',
                    backendRevision: 'v1',
                    state: 'blocked',
                    reason: 'native-ui-not-admitted',
                  },
                ],
              }
        removed = reconciler.invalidate()
        await disposeStarted.wait
        expect(styles.has('exception')).toBe(false)
        expect(reloadRequired).toHaveBeenCalledOnce()
        if (change === 'withdrawal')
          expect([...reconciler.snapshot().values()]).toContainEqual(
            expect.objectContaining({
              packageId: 'exception',
              reason: 'native-ui-not-admitted',
              phase: 'idle',
            }),
          )
        resume.release()
        await removed
        current = roster([exception])
        await reconciler.reload('exception', 'v1')
        expect(h.loaded).toEqual([exception.entryUrl])
        expect(styles.has('exception')).toBe(false)
      } finally {
        resume.release()
        await removed
        await h.ctx.fiber.dispose()
      }
    },
  )
  it('真实 clientModule 以低 priority 替换已迁移区域，撤销名册后不会被下一次对账复活', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry)
    new AgnesClientService(ctx, { sessions: { get: () => undefined } } as never)
    new CommandService(ctx, async () => true)
    new SessionService(ctx)
    new ThemeService(ctx, 'light')
    const locale = zhLocaleService(ctx)
    const slots = (ctx as unknown as { slots: SlotRegistry }).slots
    slots.declare('ui:sidebar', { kind: 'single', scope: 'root' }, 'fixture')
    slots.register(
      { name: 'ui:sidebar', id: 'builtin-sidebar', owner: '@agnes/web-sidebar', priority: 0 },
      () => createElement('div', {}, 'builtin sidebar'),
    )
    const clientPanel = {
      ...mod('@agnes-examples/client-panel', 'v1'),
      slots: ['ui:sidebar'],
      slotCatalogVersion: 'dsh-client-slots/v1',
      publicConfig: { label: 'Public label' },
    }
    let current = roster([clientPanel])
    let receivedConfig: unknown
    const reconciler = createReconciler({
      ctx,
      locale,
      source: { list: async () => current },
      importer: async () => ({
        apply(pluginCtx: { slots: SlotRegistry }, config: unknown) {
          receivedConfig = config
          pluginCtx.slots.register('ui:sidebar' as never, () => createElement('div', {}, 'plugin sidebar'), {
            priority: -1,
          })
        },
      }),
    })

    await reconciler.reconcileNow()
    expect(receivedConfig).toMatchObject({
      contentDigest: clientPanel.contentDigest,
      publicConfig: { label: 'Public label' },
      slotCatalogVersion: 'dsh-client-slots/v1',
    })
    expect(slots.entriesOfSlot('ui:sidebar')[0]?.owner).toBe('@agnes-examples/client-panel')
    expect(slots.entriesByOwner('@agnes-examples/client-panel').map((entry) => entry.name)).toEqual([
      'ui:sidebar',
    ])

    // Disable/delete/untrust all project to a roster withdrawal. A stale SSE event must re-read
    // that authoritative empty roster and cannot revive the withdrawn module.
    current = roster([])
    await reconciler.invalidate()
    await reconciler.reload('@agnes-examples/client-panel', 'v1')
    expect(slots.entriesOfSlot('ui:sidebar')[0]?.owner).toBe('@agnes/web-sidebar')
    expect(slots.entriesByOwner('@agnes-examples/client-panel')).toEqual([])
    await ctx.fiber.dispose()
  })

  it('ready 模块被装载；同 revision 的下一次对账不重挂', async () => {
    const h = await harness()
    const log = { loaded: [] as string[], disposed: [] as string[] }
    stubPlugin(h.ctx, log)
    let module = mod('a', 'v1')
    const source = { list: async () => roster([module]) }
    const reconciler = createReconciler({ ctx: h.ctx, source, importer: h.importer })
    await reconciler.reconcileNow()
    await reconciler.reconcileNow()
    expect(log.loaded.filter((x) => x === 'apply:a')).toHaveLength(1)
    expect(h.loaded).toEqual(['/a/v1/index.js'])
    module = { ...module, entryUrl: '/plugins/generations/next/a/v1/index.js' }
    await reconciler.reconcileNow()
    expect(h.loaded).toEqual(['/a/v1/index.js', '/plugins/generations/next/a/v1/index.js'])
  })

  it('rejects a DSH slot before import when the catalog version is missing', async () => {
    const h = await harness()
    const log = { loaded: [] as string[], disposed: [] as string[] }
    stubPlugin(h.ctx, log)
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { list: async () => roster([{ ...mod('dsh-package', 'v1'), slots: ['sidebar'] }]) },
      importer: h.importer,
    })

    await reconciler.reconcileNow()

    expect(h.loaded).toEqual([])
    expect(reconciler.snapshot().get('dsh-package')?.phase).toBe('failed')
  })

  it('rejects the host-only root slot even with the current catalog version', async () => {
    const h = await harness()
    const log = { loaded: [] as string[], disposed: [] as string[] }
    stubPlugin(h.ctx, log)
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: {
        list: async () =>
          roster([
            {
              ...mod('dsh-package', 'v1'),
              slots: ['root'],
              slotCatalogVersion: 'dsh-client-slots/v1',
            },
          ]),
      },
      importer: h.importer,
    })

    await reconciler.reconcileNow()

    expect(h.loaded).toEqual([])
    expect(reconciler.snapshot().get('dsh-package')?.phase).toBe('failed')
  })

  it('rejects an actual registration outside the manifest-declared browser slots without harming siblings', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry)
    new AgnesClientService(ctx, { sessions: { get: () => undefined } } as never)
    new CommandService(ctx, async () => true)
    const slots = (ctx as unknown as { slots: SlotRegistry }).slots
    slots.declare('ui:sidebar', { kind: 'single', scope: 'root' }, 'fixture')
    const current = roster([{ ...mod('pkg-bad', 'v1'), slots: ['ui:sidebar'] }])
    const reconciler = createReconciler({
      ctx,
      source: { list: async () => current },
      importer: async () => ({
        apply(pluginCtx: { slots: SlotRegistry }) {
          pluginCtx.slots.register('workbench.panel', () => null)
        },
      }),
    })
    await reconciler.reconcileNow()
    expect(reconciler.snapshot().get('pkg-bad')).toMatchObject({ phase: 'failed' })
    expect(slots.entries('workbench.panel')).toEqual([])
    await ctx.fiber.dispose()
  })

  it('名册移除包 → fiber 被 dispose（级联撤销注册项）；再出现 → 重新挂载', async () => {
    const h = await harness()
    const log = { loaded: [] as string[], disposed: [] as string[] }
    stubPlugin(h.ctx, log)
    let current = roster([mod('a', 'v1')])
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { list: async () => current },
      importer: h.importer,
    })
    await reconciler.reconcileNow()
    expect(log.loaded).toEqual(['apply:a'])
    current = roster([])
    await reconciler.invalidate()
    expect(log.disposed).toEqual(['dispose:a'])
    current = roster([mod('a', 'v1')])
    await reconciler.invalidate()
    expect(log.loaded).toEqual(['apply:a', 'apply:a'])
  })

  it('换版：新入口预加载成功后才 dispose 旧 fiber、挂新模块', async () => {
    const h = await harness()
    const log = { loaded: [], disposed: [] }
    stubPlugin(h.ctx, log)
    let current = roster([mod('a', 'v1')])
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { list: async () => current },
      importer: h.importer,
    })
    await reconciler.reconcileNow()
    current = roster([mod('a', 'v2')])
    await reconciler.invalidate()
    // 顺序：import v2 → dispose:a → apply:a(v2)
    expect(h.loaded).toEqual(['/a/v1/index.js', '/a/v2/index.js'])
    expect(log.loaded).toEqual(['apply:a', 'apply:a'])
    expect(log.disposed).toEqual(['dispose:a'])
  })

  it('样式先准备后提交，换版和禁用都会回收对应 link', async () => {
    const h = await harness()
    const log = { loaded: [] as string[], disposed: [] as string[] }
    stubPlugin(h.ctx, log)
    const styles: string[] = []
    let current = roster([styledMod('a', 'v1')])
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { list: async () => current },
      importer: h.importer,
      prepareStyles: async (target) => {
        styles.push(`prepare:${target.revision}`)
        return {
          activate: () => styles.push(`activate:${target.revision}`),
          dispose: () => styles.push(`dispose:${target.revision}`),
        }
      },
    })
    await reconciler.reconcileNow()
    current = roster([styledMod('a', 'v2')])
    await reconciler.invalidate()
    current = roster([])
    await reconciler.invalidate()
    expect(styles).toEqual([
      'prepare:v1',
      'activate:v1',
      'dispose:v1',
      'prepare:v2',
      'activate:v2',
      'dispose:v2',
    ])
  })

  it.each(
    [false, true].flatMap((nonce) =>
      [
        'success',
        'script-first-fails',
        'script-last-fails',
        'styles-first-fail',
        'styles-last-fail',
        'revoked',
      ].map((kind) => ({ nonce, kind })),
    ),
  )(
    'prepares one module concurrently and settles both resources: $kind, nonce=$nonce',
    async ({ kind, nonce }) => {
      const h = await harness()
      const log = { loaded: [] as string[], disposed: [] as string[] }
      stubPlugin(h.ctx, log)
      const fixture = new Window({ settings: { disableCSSFileLoading: true } })
      if (nonce) {
        const meta = fixture.document.createElement('meta')
        meta.name = 'agnes-csp-nonce'
        meta.content = 'page-nonce'
        fixture.document.head.append(meta)
      }
      vi.stubGlobal('document', fixture.document)
      let scriptDone!: () => void
      const script = new Promise<void>((done) => {
        scriptDone = done
      })
      let scriptStarted = false
      let current = roster([styledMod('a', 'v1')])
      const link = () => fixture.document.querySelector('[data-plugin="a"]')
      const stylesDone = () =>
        link()?.dispatchEvent(new fixture.Event(kind.startsWith('styles-') ? 'error' : 'load'))
      const reconciler = createReconciler({
        ctx: h.ctx,
        source: { list: async () => current },
        importer: async () => {
          scriptStarted = true
          await script
          if (kind.startsWith('script-')) throw new Error('script unavailable')
          return { inject: [], apply() {} }
        },
        prepareStyles: prepareDocumentStyles,
      })
      const loading = reconciler.reconcileNow()
      try {
        await vi.waitFor(() => {
          expect(scriptStarted).toBe(true)
          expect(link()).not.toBeNull()
          if (nonce) {
            expect(link()?.tagName).toBe('STYLE')
            expect(link()?.getAttribute('nonce')).toBe('page-nonce')
            expect(link()?.textContent).toContain('layer(app)')
            expect(link()?.textContent).not.toContain('agnes_css_layer')
          } else expect(link()?.getAttribute('href')).toContain('agnes_css_layer=app')
        })
        expect(link()?.getAttribute('media')).not.toBe('all')
        let removed: Promise<void> | undefined
        if (kind === 'revoked') {
          current = roster([])
          removed = reconciler.invalidate()
          expect(link()).toBeNull()
          await vi.waitFor(() => expect(reconciler.snapshot().get('a')?.phase).toBe('idle'))
        }
        const scriptFirst = kind === 'script-first-fails' || kind === 'styles-last-fail'
        if (scriptFirst) scriptDone()
        else stylesDone()
        await Promise.resolve()
        expect(log.loaded).toEqual([])
        expect(link()?.getAttribute('media')).not.toBe('all')
        scriptDone()
        stylesDone()
        await loading
        await removed
        if (kind === 'success') {
          expect(reconciler.snapshot().get('a')?.phase).toBe('active')
          expect(log.loaded).toEqual(['apply:a'])
          expect(link()?.getAttribute('media')).toBe('all')
          current = roster([])
          await reconciler.invalidate()
        } else {
          expect(reconciler.snapshot().get('a')).toMatchObject({
            phase: kind === 'revoked' ? 'idle' : 'failed',
            revision: undefined,
            ...(kind === 'revoked'
              ? {}
              : {
                  error: {
                    code: kind.startsWith('script-')
                      ? 'CLIENT_MODULE_IMPORT_FAILED'
                      : 'CLIENT_MODULE_STYLES_FAILED',
                  },
                }),
          })
          expect(log.loaded).toEqual([])
        }
        expect(link()?.getAttribute('media')).not.toBe('all')
        expect(fixture.document.querySelectorAll('[data-plugin]')).toHaveLength(0)
      } finally {
        scriptDone()
        stylesDone()
        await loading
        await h.ctx.fiber.dispose()
        await fixture.happyDOM.abort()
        vi.unstubAllGlobals()
      }
    },
  )

  it('disposes styles that finish after revocation without waiting for the pending import', async () => {
    const h = await harness()
    const finishImport = latch()
    const finishStyles = latch()
    const dispose = vi.fn()
    const activate = vi.fn()
    const prepareStyles = vi.fn(async () => {
      await finishStyles.wait
      return { activate, dispose }
    })
    let current = roster([styledMod('a', 'v1')])
    const list = vi.fn(async () => current)
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { list },
      importer: async () => {
        await finishImport.wait
        return { apply() {} }
      },
      prepareStyles,
    })
    const loading = reconciler.reconcileNow()
    try {
      await vi.waitFor(() => expect(prepareStyles).toHaveBeenCalledOnce())
      reconciler.retirePending()
      expect(list).toHaveBeenCalledOnce()
      finishStyles.release()
      await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce())
      expect(activate).not.toHaveBeenCalled()
      current = roster([])
      await reconciler.invalidate()
    } finally {
      finishStyles.release()
      finishImport.release()
      await loading
      await h.ctx.fiber.dispose()
    }
  })

  it('样式加载失败保留旧版，并允许同 revision 再次触发时重试', async () => {
    const h = await harness()
    const log = { loaded: [] as string[], disposed: [] as string[] }
    stubPlugin(h.ctx, log)
    let current = roster([styledMod('a', 'v1')])
    let failV2 = true
    const styleDisposals: string[] = []
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { list: async () => current },
      importer: h.importer,
      prepareStyles: async (target) => {
        if (target.revision === 'v2' && failV2) throw new Error('temporary stylesheet error')
        return {
          activate() {},
          dispose: () => styleDisposals.push(target.revision),
        }
      },
    })
    await reconciler.reconcileNow()
    current = roster([styledMod('a', 'v2')])
    await reconciler.invalidate()
    expect(log.disposed).toEqual([])
    expect(reconciler.snapshot().get('a')).toMatchObject({ phase: 'failed', revision: 'v1' })
    failV2 = false
    await reconciler.invalidate()
    expect(log.disposed).toEqual(['dispose:a'])
    expect(styleDisposals).toContain('v1')
    expect(reconciler.snapshot().get('a')).toMatchObject({ phase: 'active', revision: 'v2' })
  })

  it('求值失败只隔离该包；后续名册失效可以重试而不影响其他包', async () => {
    const h = await harness()
    const log = { loaded: [], disposed: [] }
    stubPlugin(h.ctx, log)
    const source = { list: async () => roster([mod('broken', 'v1'), mod('ok', 'v1')]) }
    const reconciler = createReconciler({ ctx: h.ctx, source, importer: h.importer })
    await reconciler.reconcileNow()
    await reconciler.reconcileNow()
    expect(h.loaded).toEqual(['/broken/v1/index.js', '/ok/v1/index.js', '/broken/v1/index.js'])
    expect(log.loaded).toEqual(['apply:ok'])
    expect(reconciler.snapshot().get('broken')?.phase).toBe('failed')
    expect(reconciler.snapshot().get('ok')?.phase).toBe('active')
  })

  it('runtime status 订阅发布 loading、failed 和 active，并保留安全错误', async () => {
    const h = await harness()
    stubPlugin(h.ctx, { loaded: [], disposed: [] })
    const updates: Array<{ packageId: string; phase: string; error?: { code: string; message: string } }> = []
    let fail = true
    const reconciler = createReconciler({
      ctx: h.ctx,
      locale: zhLocaleService(h.ctx),
      source: { list: async () => roster([mod('a', 'v1')]) },
      importer: async () => {
        if (fail) throw new Error('file:///private/secret/index.js')
        return { inject: [], apply: () => {} }
      },
    })
    const off = reconciler.subscribe((state) => updates.push(state))

    await reconciler.reconcileNow()
    expect(reconciler.snapshot().get('a')).toEqual({
      packageId: 'a',
      revision: undefined,
      phase: 'failed',
      error: {
        code: 'CLIENT_MODULE_IMPORT_FAILED',
        phase: 'import',
        message: '插件 UI 入口加载失败，可重试',
      },
    })
    expect(updates.map((state) => state.phase)).toContain('loading')
    expect(updates.at(-1)?.phase).toBe('failed')

    fail = false
    await reconciler.invalidate()
    expect(reconciler.snapshot().get('a')).toEqual({
      packageId: 'a',
      revision: 'v1',
      phase: 'active',
    })
    expect(updates.at(-1)?.phase).toBe('active')
    off()
  })

  it('旧快照声明宿主未实现的槽位时在 import 前失败且不执行插件', async () => {
    const h = await harness()
    await h.ctx.plugin(SlotRegistry)
    const log = { loaded: [] as string[], disposed: [] as string[] }
    stubPlugin(h.ctx, log)
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { list: async () => roster([{ ...mod('unsupported-slot', 'v1'), slots: ['sidebar.action'] }]) },
      importer: h.importer,
    })

    await reconciler.reconcileNow()

    expect(log.loaded).toEqual([])
    expect(reconciler.snapshot().get('unsupported-slot')).toMatchObject({
      phase: 'failed',
      error: { code: 'CLIENT_MODULE_SLOT_UNSUPPORTED' },
    })
  })

  it('同一安装包的两个 browser row 独立隔离，不以 packageId 互相覆盖', async () => {
    const h = await harness()
    const log = { loaded: [] as string[], disposed: [] as string[] }
    stubPlugin(h.ctx, log)
    const first = {
      ...mod('acme/panel', 'v1'),
      rowId: 'web:acme/panel:acme/primary',
      entryUrl: '/acme/panel/v1/broken.js',
    }
    const second = {
      ...mod('acme/panel', 'v1'),
      rowId: 'web:acme/panel:acme/secondary',
      entryUrl: '/acme/panel/v1/secondary.js',
    }
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { list: async () => roster([first, second]) },
      importer: h.importer,
    })
    await reconciler.reconcileNow()
    expect(reconciler.snapshot().get(first.rowId)).toMatchObject({ phase: 'failed', revision: undefined })
    expect(reconciler.snapshot().get(second.rowId)).toMatchObject({ phase: 'active', revision: 'v1' })
  })

  it('名册提供 legacy row alias 时迁移生命周期并清理旧 owner', async () => {
    const h = await harness()
    const appliedRows: string[] = []
    const removedOwners: string[] = []
    ;(h.ctx as unknown as { plugin: unknown }).plugin = (modLike: unknown, config?: unknown) => {
      void modLike
      const rowId = (config as { rowId: string }).rowId
      appliedRows.push(rowId)
      const fiber = { dispose: async () => undefined }
      return Object.assign(Promise.resolve(fiber), fiber)
    }
    let current = roster([mod('acme/panel', 'v1')])
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { list: async () => current },
      importer: h.importer,
      removeOwner: (rowId) => removedOwners.push(rowId),
    })

    await reconciler.reconcileNow()
    current = {
      ...roster([{ ...mod('acme/panel', 'v2'), rowId: 'web:acme/panel:acme/primary' }]),
      rowAliases: { 'web:acme/panel': 'web:acme/panel:acme/primary' },
    }
    await reconciler.invalidate()

    expect(appliedRows).toEqual(['acme/panel', 'web:acme/panel:acme/primary'])
    expect(removedOwners).toContain('acme/panel')
    expect(reconciler.snapshot().get('web:acme/panel:acme/primary')).toMatchObject({
      packageId: 'acme/panel',
      revision: 'v2',
      phase: 'active',
    })
    expect(reconciler.snapshot().has('web:acme/panel')).toBe(false)
  })

  it('多个旧 row 指向同一个 canonical row 时停止激活并报告身份歧义', async () => {
    const h = await harness()
    const appliedRows: string[] = []
    ;(h.ctx as unknown as { plugin: unknown }).plugin = (modLike: unknown, config?: unknown) => {
      void modLike
      appliedRows.push((config as { rowId: string }).rowId)
      const fiber = { dispose: async () => undefined }
      return Object.assign(Promise.resolve(fiber), fiber)
    }
    let current = roster([
      { ...mod('acme/panel', 'v1'), rowId: 'web:acme/panel:old-a' },
      { ...mod('acme/panel', 'v1'), rowId: 'web:acme/panel:old-b' },
    ])
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { list: async () => current },
      importer: h.importer,
    })
    await reconciler.reconcileNow()
    current = {
      ...roster([{ ...mod('acme/panel', 'v2'), rowId: 'web:acme/panel:canonical' }]),
      rowAliases: {
        'web:acme/panel:old-a': 'web:acme/panel:canonical',
        'web:acme/panel:old-b': 'web:acme/panel:canonical',
      },
    }

    await reconciler.invalidate()

    expect(appliedRows).toEqual(['web:acme/panel:old-a', 'web:acme/panel:old-b'])
    expect(reconciler.snapshot().get('web:acme/panel:canonical')).toMatchObject({
      phase: 'failed',
      error: { code: 'CLIENT_MODULE_ROW_ALIAS_INVALID' },
    })
  })

  it.each([
    ['dynamic import 404', new TypeError('Failed to fetch dynamically imported module: 404')],
    ['dynamic import syntax error', new SyntaxError('Unexpected token')],
  ])('%s 在下一帧可重试，且不影响另一包', async (_label, failure) => {
    const h = await harness()
    const log = { loaded: [], disposed: [] }
    stubPlugin(h.ctx, log)
    let fail = true
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { list: async () => roster([mod('broken', 'v1'), mod('ok', 'v1')]) },
      importer: async (url) => {
        if (url.includes('/broken/') && fail) throw failure
        return { inject: [], apply: () => {} }
      },
    })

    await reconciler.reconcileNow()
    expect(reconciler.snapshot().get('broken')).toMatchObject({ phase: 'failed', revision: undefined })
    expect(reconciler.snapshot().get('ok')).toMatchObject({ phase: 'active', revision: 'v1' })
    expect(log.loaded).toEqual(['apply:ok'])

    fail = false
    await reconciler.invalidate()
    expect(reconciler.snapshot().get('broken')).toMatchObject({ phase: 'active', revision: 'v1' })
    expect(reconciler.snapshot().get('ok')).toMatchObject({ phase: 'active', revision: 'v1' })
    expect(log.loaded).toEqual(['apply:ok', 'apply:broken'])
  })

  it('apply 抛错会回收已经注册的 slot，隔离 sibling，并在下一帧成功重试', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry)
    new AgnesClientService(ctx, { sessions: { get: () => undefined } } as never)
    new CommandService(ctx, async () => true)
    new SessionService(ctx)
    new ThemeService(ctx, 'light')
    const locale = zhLocaleService(ctx)
    const slots = (ctx as unknown as { slots: SlotRegistry }).slots
    slots.declare('ui:sidebar', { kind: 'single', scope: 'root' }, 'fixture')
    slots.declare('ui:topbar', { kind: 'single', scope: 'root' }, 'fixture')
    slots.register(
      { name: 'ui:sidebar', id: 'builtin-sidebar', owner: '@agnes/web-sidebar', priority: 0 },
      () => createElement('div', {}, 'builtin sidebar'),
    )
    slots.register({ name: 'ui:topbar', id: 'builtin-topbar', owner: '@agnes/web-topbar', priority: 0 }, () =>
      createElement('div', {}, 'builtin topbar'),
    )
    let fail = true
    const reconciler = createReconciler({
      ctx,
      source: {
        list: async () =>
          roster([
            { ...mod('bad', 'v1'), slots: ['ui:sidebar'], presentationRoles: ['deliverables'] },
            { ...mod('good', 'v1'), slots: ['ui:topbar'] },
          ]),
      },
      importer: async (url) => ({
        apply(pluginCtx: { slots: SlotRegistry }) {
          const slot = url.includes('/bad/') ? 'ui:sidebar' : 'ui:topbar'
          pluginCtx.slots.register(slot as never, () => createElement('div', {}, url), { priority: -1 })
          if (url.includes('/bad/') && fail)
            throw new Error('file:///private/token=secret/fixture apply failure')
        },
      }),
    })

    await reconciler.reconcileNow()
    expect(reconciler.snapshot().get('bad')).toMatchObject({
      packageId: 'bad',
      phase: 'failed',
      revision: undefined,
      error: { code: 'CLIENT_MODULE_APPLY_FAILED', phase: 'apply', roles: ['deliverables'] },
    })
    expect(JSON.stringify(reconciler.snapshot().get('bad'))).not.toMatch(/secret|private|file:/)
    expect(reconciler.snapshot().get('good')).toMatchObject({ phase: 'active', revision: 'v1' })
    expect(slots.entriesOfSlot('ui:sidebar').map((entry) => entry.owner)).toEqual(['@agnes/web-sidebar'])
    expect(slots.entriesOfSlot('ui:topbar').map((entry) => entry.owner)).toEqual(['good'])

    fail = false
    await reconciler.invalidate()
    expect(reconciler.snapshot().get('bad')).toMatchObject({ phase: 'active', revision: 'v1' })
    expect(slots.entriesOfSlot('ui:sidebar').map((entry) => entry.owner)).toEqual(['bad'])
    expect(slots.entriesOfSlot('ui:topbar').map((entry) => entry.owner)).toEqual(['good'])
    await ctx.fiber.dispose()
  })

  it('slot render failure enters the owning browser row failed state and remains retryable', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry)
    new AgnesClientService(ctx, { sessions: { get: () => undefined } } as never)
    new CommandService(ctx, async () => true)
    new SessionService(ctx)
    new ThemeService(ctx, 'light')
    const locale = zhLocaleService(ctx)
    const slots = (ctx as unknown as { slots: SlotRegistry }).slots
    slots.declare('ui:sidebar', { kind: 'single', scope: 'root' }, 'fixture')
    let current = roster([{ ...mod('render-failure', 'v1'), slots: ['ui:sidebar'] }])
    let applyCount = 0
    const reconciler = createReconciler({
      ctx,
      locale,
      source: { list: async () => current },
      importer: async () => ({
        apply(pluginCtx: { slots: SlotRegistry }) {
          applyCount += 1
          pluginCtx.slots.register('ui:sidebar' as never, () => createElement('div', {}, 'render fixture'))
        },
      }),
    })

    await reconciler.reconcileNow()
    const entry = slots.entriesByOwner('render-failure')[0]
    if (!entry) throw new Error('missing render fixture entry')
    slots.reportEntryError('ui:sidebar', entry, new Error('render failed'), { abdicate: true })
    expect(reconciler.snapshot().get('render-failure')).toMatchObject({
      packageId: 'render-failure',
      revision: 'v1',
      phase: 'failed',
      error: { code: 'CLIENT_MODULE_RENDER_FAILED' },
    })

    await reconciler.invalidate()
    expect(applyCount).toBe(2)
    expect(reconciler.snapshot().get('render-failure')).toMatchObject({ phase: 'active', revision: 'v1' })
    current = roster([])
  })

  it('SSE 指定的同 revision 重建会重新应用，失败后下一次仍可重试', async () => {
    const h = await harness()
    const log = { loaded: [], disposed: [] }
    stubPlugin(h.ctx, log)
    let fail = false
    const source = { list: async () => roster([mod('a', 'v1')]) }
    const reconciler = createReconciler({
      ctx: h.ctx,
      source,
      importer: async (url) => (fail ? Promise.reject(new Error('temporary')) : h.importer(url)),
    })
    await reconciler.reconcileNow()
    fail = true
    await reconciler.reload('a', 'v1')
    // Prefetch fails before the old fiber is touched: the old UI remains active while the next
    // rebuilt frame retries the same revision.
    expect(reconciler.snapshot().get('a')).toMatchObject({ phase: 'failed', revision: 'v1' })
    fail = false
    await reconciler.reload('a', 'v1')
    expect(log.loaded.filter((item) => item === 'apply:a')).toHaveLength(2)
    expect(reconciler.snapshot().get('a')).toMatchObject({ phase: 'active', revision: 'v1' })
  })

  it('同 revision 重建按 invalidate→prefetch→registry/cache→drain→styles→refresh→await 顺序提交', async () => {
    const h = await harness()
    const log = { loaded: [] as string[], disposed: [] as string[] }
    stubPlugin(h.ctx, log)
    let current = roster([styledMod('a', 'v1')])
    const steps: string[] = []
    const cacheDeletes: string[] = []
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { list: async () => current },
      importer: h.importer,
      moduleCache: {
        delete: (url) => {
          cacheDeletes.push(url)
        },
      },
      onLifecycleStep: (step, packageId) => {
        steps.push(`${step}:${packageId}`)
      },
      prepareStyles: async (target) => ({
        activate: () => {
          steps.push(`activate-styles:${target.revision}`)
        },
        dispose: () => {
          steps.push(`dispose-styles:${target.revision}`)
        },
      }),
    })
    await reconciler.reconcileNow()
    steps.length = 0
    current = roster([styledMod('a', 'v1')])
    await reconciler.reload('a', 'v1')
    expect(steps).toEqual([
      'invalidate:a',
      'prefetch:a',
      'cache-registry-delete:a',
      'drain:a',
      'remove-styles:a',
      'dispose-styles:v1',
      'refresh:a',
      'activate-styles:v1',
      'await:a',
    ])
    expect(cacheDeletes).toEqual(['/a/v1/index.js'])
    expect(log.disposed).toEqual(['dispose:a'])
    expect(reconciler.snapshot().get('a')).toMatchObject({ phase: 'active', revision: 'v1' })
  })

  it('更新旧 fiber dispose 失败后重试仍能清理旧实例并挂载新 revision', async () => {
    const h = await harness()
    const disposed: string[] = []
    const applied: string[] = []
    let failOldDispose = true
    ;(h.ctx as unknown as { plugin: unknown }).plugin = (modLike: unknown, config?: unknown) => {
      void modLike
      const revision = (config as { revision: string }).revision
      applied.push(revision)
      const fiber = {
        async dispose() {
          disposed.push(revision)
          if (revision === 'v1' && failOldDispose) throw new Error('old dispose failed')
        },
      }
      return Object.assign(Promise.resolve(fiber), fiber)
    }
    let current = roster([mod('update-cleanup', 'v1')])
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { list: async () => current },
      importer: h.importer,
    })

    await reconciler.reconcileNow()
    current = roster([mod('update-cleanup', 'v2')])
    await reconciler.invalidate()
    expect(disposed).toEqual(['v1'])
    expect(reconciler.snapshot().get('update-cleanup')).toMatchObject({ phase: 'active', revision: 'v2' })

    failOldDispose = false
    await reconciler.invalidate()
    expect(disposed).toEqual(['v1'])
    expect(applied).toEqual(['v1', 'v2'])
    expect(reconciler.snapshot().get('update-cleanup')).toMatchObject({ phase: 'active', revision: 'v2' })
  })

  it('名册撤回立即 removeOwner；dispose 失败也不会让旧注册项复活', async () => {
    const h = await harness()
    const log = { loaded: [] as string[], disposed: [] as string[] }
    let disposeCount = 0
    ;(h.ctx as unknown as { plugin: unknown }).plugin = (modLike: unknown, config?: unknown) => {
      void modLike
      const id = (config as { packageId: string }).packageId
      log.loaded.push(`apply:${id}`)
      const fiber = {
        async dispose() {
          log.disposed.push(`dispose:${id}`)
          disposeCount += 1
          if (disposeCount === 1) throw new Error('dispose failed')
        },
      }
      return Object.assign(Promise.resolve(fiber), fiber)
    }
    const removed: string[] = []
    let current = roster([mod('a', 'v1')])
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { list: async () => current },
      importer: h.importer,
      removeOwner: (packageId) => removed.push(packageId),
    })
    await reconciler.reconcileNow()
    current = roster([])
    await reconciler.invalidate()
    expect(removed).toContain('a')
    expect(reconciler.snapshot().get('a')).toMatchObject({
      packageId: 'a',
      phase: 'failed',
      revision: 'v1',
    })
    current = roster([mod('a', 'v1')])
    await reconciler.invalidate()
    expect(log.loaded).toEqual(['apply:a', 'apply:a'])
  })

  it.each(['throws', 'times-out'] as const)(
    'quarantines a disposer that %s and remounts the same id before the old promise settles',
    async (mode) => {
      const h = await harness()
      let release!: () => void
      const pending = new Promise<void>((resolve) => {
        release = resolve
      })
      const applied: string[] = []
      ;(h.ctx as unknown as { plugin: unknown }).plugin = (_: unknown, config: { revision: string }) => {
        applied.push(config.revision)
        const fiber = {
          async dispose() {
            if (config.revision === 'v1') {
              if (mode === 'throws') throw new Error('dispose failed')
              await pending
            }
          },
        }
        return Object.assign(Promise.resolve(fiber), fiber)
      }
      let current = roster([mod('cleanup', 'v1')])
      const reconciler = createReconciler({
        ctx: h.ctx,
        source: { list: async () => current },
        importer: h.importer,
        timeouts: { dispose: 10 },
      })
      await reconciler.reconcileNow()
      current = roster([])
      await reconciler.invalidate()
      expect(reconciler.snapshot().get('cleanup')).toMatchObject({ phase: 'failed' })
      current = roster([mod('cleanup', 'v2')])
      await reconciler.invalidate()
      expect(applied).toEqual(['v1', 'v2'])
      expect(reconciler.snapshot().get('cleanup')).toMatchObject({ phase: 'active', revision: 'v2' })
      release()
      await Promise.resolve()
      expect(reconciler.snapshot().get('cleanup')).toMatchObject({ phase: 'active', revision: 'v2' })
    },
  )

  it.each(['withdrawal', 'profile', 'session'] as const)(
    'disposes an obsolete mount after %s without committing it',
    async (superseded) => {
      const h = await harness()
      const log = { loaded: [] as string[], disposed: [] as string[] }
      let releaseApply!: () => void
      const gate = new Promise<void>((resolve) => {
        releaseApply = resolve
      })
      ;(h.ctx as unknown as { plugin: unknown }).plugin = (modLike: unknown, config?: unknown) => {
        void modLike
        const id = (config as { packageId: string }).packageId
        log.loaded.push(`apply:${id}`)
        const fiber = {
          async dispose() {
            log.disposed.push(`dispose:${id}`)
          },
        }
        return Object.assign(
          gate.then(() => fiber),
          fiber,
        )
      }
      let identity = 'profile-a:session-a:1'
      let current = roster([mod('a', 'v1')])
      const reconciler = createReconciler({
        ctx: h.ctx,
        source: { identity: () => identity, list: async () => current },
        importer: h.importer,
      })
      const first = reconciler.reconcileNow()
      while (log.loaded.length === 0) await new Promise((resolve) => setTimeout(resolve, 0))
      current = roster([])
      const removed = superseded === 'withdrawal' ? reconciler.invalidate() : undefined
      if (superseded !== 'withdrawal') identity = `${superseded}-changed:2`
      releaseApply()
      await first
      if (superseded !== 'withdrawal') {
        expect(reconciler.snapshot().get('a')?.phase).not.toBe('active')
        await reconciler.invalidate()
      }
      await removed
      expect(log.disposed).toEqual(['dispose:a'])
      expect(reconciler.snapshot().get('a')?.phase).toBe('idle')
    },
  )

  it('preserves mounted release UI without importing or preparing styles when an HMR read fails', async () => {
    const h = await harness()
    const log = { loaded: [], disposed: [] }
    stubPlugin(h.ctx, log)
    let shouldFail = true
    const disposeStyles = vi.fn()
    const prepareStyles = vi.fn(async () => ({ activate() {}, dispose: disposeStyles }))
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: {
        list: async () => {
          if (shouldFail) throw new Error('roster down')
          return roster([styledMod('a', 'v1')])
        },
      },
      importer: h.importer,
      prepareStyles,
    })
    await reconciler.reconcileNow()
    expect(log.loaded).toEqual([])
    shouldFail = false
    await reconciler.invalidate()
    expect(log.loaded).toEqual(['apply:a'])
    expect(h.loaded).toEqual(['/a/v1/index.js'])
    expect(prepareStyles).toHaveBeenCalledOnce()

    shouldFail = true
    await reconciler.reload('a', 'v1')
    expect(h.loaded).toEqual(['/a/v1/index.js'])
    expect(prepareStyles).toHaveBeenCalledOnce()
    expect(disposeStyles).not.toHaveBeenCalled()
    expect(log.disposed).toEqual([])
    expect(reconciler.snapshot().get('a')).toMatchObject({ phase: 'active', revision: 'v1' })

    shouldFail = false
    await reconciler.reload('a', 'v1')
    expect(h.loaded).toEqual(['/a/v1/index.js', '/a/v1/index.js'])
    expect(prepareStyles).toHaveBeenCalledTimes(2)
    expect(log.loaded).toEqual(['apply:a', 'apply:a'])
  })

  it('keeps the mounted release when an offline read retires its pending HMR attempt', async () => {
    const h = await harness()
    const log = { loaded: [] as string[], disposed: [] as string[] }
    stubPlugin(h.ctx, log)
    const importStarted = latch()
    const finishImport = latch()
    const pendingStylesDisposed = vi.fn()
    const mountedStylesDisposed = vi.fn()
    let offline = false
    let reloading = false
    const prepareStyles = vi.fn(async () => ({
      activate() {},
      dispose: reloading ? pendingStylesDisposed : mountedStylesDisposed,
    }))
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: {
        list: async () => {
          if (offline) throw new Error('roster down')
          return roster([styledMod('a', 'v1')])
        },
      },
      async importer(url) {
        if (reloading) {
          importStarted.release()
          await finishImport.wait
        }
        return h.importer(url)
      },
      prepareStyles,
    })
    await reconciler.reconcileNow()
    reloading = true
    const pending = reconciler.reload('a', 'v1')
    try {
      await importStarted.wait
      await vi.waitFor(() => expect(prepareStyles).toHaveBeenCalledTimes(2))
      offline = true
      await reconciler.invalidate()
      expect(pendingStylesDisposed).toHaveBeenCalledOnce()
      expect(mountedStylesDisposed).not.toHaveBeenCalled()
      expect(log.disposed).toEqual([])
      expect(reconciler.snapshot().get('a')?.phase).toBe('active')
    } finally {
      finishImport.release()
      await pending
      await h.ctx.fiber.dispose()
    }
    expect(log.loaded).toEqual(['apply:a'])
  })

  it('apply 超时：未提交给 state 的 fiber 主动 dispose，不泄漏', async () => {
    const h = await harness()
    const disposed: string[] = []
    // apply 永不 settle 的 fiber：超时路径上 state.fiber 从未见过它，对账机必须就地回收。
    ;(h.ctx as unknown as { plugin: unknown }).plugin = (modLike: unknown, config?: unknown) => {
      void modLike
      const id = (config as { packageId: string }).packageId
      const fiber = {
        async dispose() {
          disposed.push(`dispose:${id}`)
        },
      }
      return Object.assign(new Promise(() => {}), fiber)
    }
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { list: async () => roster([mod('a', 'v1')]) },
      importer: h.importer,
      timeouts: { import: 50, apply: 20, dispose: 50 },
    })
    await reconciler.reconcileNow()
    expect(disposed).toEqual(['dispose:a'])
    expect(reconciler.snapshot().get('a')?.phase).toBe('failed')
  })

  it('插件清理异常实际触发安全日志，且不写入异常或 row 数据', async () => {
    const h = await harness()
    const secret = 'fixture-secret-must-not-reach-browser-log'
    const warnings: unknown[][] = []
    const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => warnings.push(args))
    stubPlugin(h.ctx, { loaded: [], disposed: [] })
    let current = roster([mod('a', 'v1')])
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { list: async () => current },
      importer: h.importer,
      removeOwner: () => {
        throw new Error(secret)
      },
    })
    await reconciler.reconcileNow()
    current = roster([])
    await reconciler.invalidate()
    expect(warnings).toContainEqual(['[client-modules] 名册撤回时回收模块注册项失败'])
    expect(warnings.flat().some((item) => item === secret || item instanceof Error)).toBe(false)
    warn.mockRestore()
  })

  it.each(['replace', 'withdraw'] as const)(
    'readiness follows the latest authority read while a slow module is %s',
    async (change) => {
      const h = await harness()
      stubPlugin(h.ctx, h)
      const firstRead = latch(),
        importing = latch(),
        finishImport = latch()
      let reads = 0
      let current = roster([mod('conversation', 'v1')])
      const reconciler = createReconciler({
        ctx: h.ctx,
        source: {
          identity: () => 'same-backend-and-selection',
          list: async () => {
            if (++reads === 1) await firstRead.wait
            return current
          },
        },
        importer: async (url) => {
          importing.release()
          await finishImport.wait
          return h.importer(url)
        },
      })
      let ready = false
      const old = reconciler.reconcileNow().then(() => {
        ready = true
      })
      await vi.waitFor(() => expect(reads).toBeGreaterThan(0))
      if (change === 'withdraw') current = roster([])
      // Invalidation must reread even though the identity matches. A readiness waiter must follow it.
      const latest = reconciler.invalidate()
      try {
        if (change === 'replace') await importing.wait
        firstRead.release()
        if (change === 'replace') {
          await new Promise((resolve) => setTimeout(resolve, 0))
          expect(ready).toBe(false)
          expect(reconciler.snapshot().get('conversation')?.phase).toBe('loading')
        }
        finishImport.release()
        await Promise.all([old, latest])
        expect(ready).toBe(true)
        expect(h.loaded.filter((value) => value === 'apply:conversation')).toHaveLength(
          change === 'replace' ? 1 : 0,
        )
      } finally {
        firstRead.release()
        finishImport.release()
        await Promise.allSettled([old, latest])
        await h.ctx.fiber.dispose()
      }
    },
  )

  it.each(['resolve', 'reject'] as const)(
    'moves readiness to the new roster before an obsolete read can %s',
    async (outcome) => {
      const h = await harness()
      stubPlugin(h.ctx, h)
      const started = latch(),
        oldRead = latch(),
        latestRead = latch()
      const commit = vi.fn()
      let reads = 0
      const reconciler = createReconciler({
        ctx: h.ctx,
        source: {
          identity: () => 'same-selection',
          commit,
          list: async () => {
            if (++reads === 1) {
              started.release()
              await oldRead.wait
              if (outcome === 'reject') throw new Error('obsolete request failure')
              return roster([mod('revoked', 'v1')])
            }
            await latestRead.wait
            return roster([])
          },
        },
        importer: h.importer,
      })
      let ready = false
      const initial = reconciler.reconcileNow().then(() => {
        ready = true
      })
      await started.wait
      // A push revokes the old authority before its replacement is scheduled.
      reconciler.retirePending()
      const latest = reconciler.invalidate()
      try {
        await vi.waitFor(() => expect(reads).toBe(2))
        expect(ready).toBe(false)
        latestRead.release()
        await latest
        await vi.waitFor(() => expect(ready).toBe(true))
        expect(commit).toHaveBeenCalledTimes(1)
        expect(h.loaded).toEqual([])
        // A late success or failure cannot publish the revoked grant or undo readiness.
        oldRead.release()
        await initial
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(commit).toHaveBeenCalledTimes(1)
        expect(h.loaded).toEqual([])
      } finally {
        oldRead.release()
        latestRead.release()
        await Promise.allSettled([initial, latest])
        await h.ctx.fiber.dispose()
      }
    },
  )

  it('does not grant readiness between push revocation and the replacement read', async () => {
    const h = await harness()
    const old = latch(),
      started = latch()
    let reads = 0,
      ready = false
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: {
        identity: () => 'same-selection',
        list: async () => {
          if (++reads === 1) {
            started.release()
            await old.wait
          }
          return roster([])
        },
      },
    })
    const initial = reconciler.reconcileNow().then(() => {
      ready = true
    })
    try {
      await started.wait
      reconciler.retirePending()
      old.release()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(ready).toBe(false)
      await reconciler.invalidate()
      await initial
      expect(ready).toBe(true)
    } finally {
      old.release()
      await h.ctx.fiber.dispose()
      await initial
    }
  })

  it('releases readiness waiters on disposal without waiting for a stalled network request', async () => {
    const h = await harness()
    const old = latch(),
      started = latch()
    const list = vi.fn(async () => {
      started.release()
      await old.wait
      return roster([mod('late', 'v1')])
    })
    const reconciler = createReconciler({ ctx: h.ctx, source: { list }, importer: h.importer })
    const initial = reconciler.reconcileNow()
    try {
      await started.wait
      await h.ctx.fiber.dispose()
      await initial
      await reconciler.reconcileNow()
      expect(list).toHaveBeenCalledTimes(1)
      old.release()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(h.loaded).toEqual([])
    } finally {
      old.release()
      await h.ctx.fiber.dispose()
    }
  })

  it('joins readiness reads for one identity but still rereads and refuses a revoked module', async () => {
    const h = await harness()
    stubPlugin(h.ctx, h)
    const importing = latch(),
      finish = latch()
    let current = roster([mod('conversation', 'v1')])
    const list = vi.fn(async () => current)
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { identity: () => 'same-selection', list },
      importer: async (url) => {
        importing.release()
        await finish.wait
        return h.importer(url)
      },
    })
    const first = reconciler.reconcileNow()
    await importing.wait
    const joined = reconciler.reconcileNow()
    expect(list).toHaveBeenCalledTimes(1)
    current = roster([])
    const revoked = reconciler.invalidate()
    try {
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2))
      finish.release()
      await Promise.all([first, joined, revoked])
      expect(h.loaded).not.toContain('apply:conversation')
      expect(reconciler.snapshot().get('conversation')?.phase).toBe('idle')
    } finally {
      finish.release()
      await Promise.allSettled([first, joined, revoked])
      await h.ctx.fiber.dispose()
    }
  })

  it('loading 中被移出名册：in-flight 挂载完成后 fiber 被 dispose，恰好一次', async () => {
    const h = await harness()
    const disposed: string[] = []
    let pluginCalls = 0
    let releaseApply!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseApply = resolve
    })
    // apply 完成时机由测试控制，制造「loading 中」的窗口。
    ;(h.ctx as unknown as { plugin: unknown }).plugin = (modLike: unknown, config?: unknown) => {
      void modLike
      pluginCalls += 1
      const id = (config as { packageId: string }).packageId
      const fiber = {
        async dispose() {
          disposed.push(`dispose:${id}`)
        },
      }
      return Object.assign(
        gate.then(() => fiber),
        fiber,
      )
    }
    let current = roster([mod('a', 'v1')])
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { list: async () => current },
      importer: h.importer,
    })
    const first = reconciler.reconcileNow()
    while (pluginCalls === 0) await new Promise((resolve) => setTimeout(resolve, 0))
    current = roster([])
    const removed = reconciler.invalidate()
    releaseApply()
    await first
    await removed
    expect(disposed).toEqual(['dispose:a'])
    expect(reconciler.snapshot().get('a')?.phase).toBe('idle')
  })

  it('一个包的慢导入不占住全局临界区：另一个包的卸载立即生效', async () => {
    const h = await harness()
    const log = { loaded: [] as string[], disposed: [] as string[] }
    stubPlugin(h.ctx, log)
    let current = roster([mod('b', 'v1')])
    const importStarted = latch()
    const finishImport = latch()
    const reconciler = createReconciler({
      ctx: h.ctx,
      source: { list: async () => current },
      async importer(url) {
        if (!url.startsWith('/a/')) return h.importer(url)
        importStarted.release()
        await finishImport.wait
        return { inject: [], apply() {} }
      },
    })
    await reconciler.reconcileNow()
    current = roster([mod('a', 'v1'), mod('b', 'v1')])
    const slow = reconciler.invalidate()
    let removal: Promise<void> | undefined
    try {
      await importStarted.wait
      current = roster([mod('a', 'v1')])
      removal = reconciler.invalidate()
      // B must finish teardown while A's import (including any retry) is still held.
      await vi.waitFor(() => {
        expect(log.disposed).toEqual(['dispose:b'])
        expect(reconciler.snapshot().get('b')?.phase).toBe('idle')
      })
      expect(log.loaded).toEqual(['apply:b'])
    } finally {
      finishImport.release()
      await Promise.all([slow, removal])
      await h.ctx.fiber.dispose()
    }
  })
})

it('does not revive a withdrawn plugin from a late hot reload roster query', async () => {
  const h = await harness()
  stubPlugin(h.ctx, h)
  const plugin = mod('withdrawn', 'v1')
  let release!: (value: ClientRoster) => void
  let reading!: () => void
  const started = new Promise<void>((resolve) => {
    reading = resolve
  })
  let reads = 0
  const reconciler = createReconciler({
    ctx: h.ctx,
    importer: h.importer,
    source: {
      list: async () => {
        if (++reads === 1) return roster([plugin])
        if (reads === 2) {
          reading()
          return new Promise<ClientRoster>((resolve) => {
            release = resolve
          })
        }
        return roster([])
      },
    },
  })
  await reconciler.reconcileNow()
  const reload = reconciler.reload('withdrawn', 'v1')
  await started
  const withdrawn = reconciler.invalidate()
  // The fresh query must be able to withdraw while the obsolete query is parked.
  await withdrawn
  expect(reconciler.snapshot().get('withdrawn')?.phase).toBe('idle')
  release(roster([plugin]))
  await reload
  expect(reconciler.snapshot().get('withdrawn')?.phase).toBe('idle')
  expect(h.disposed).toContain('dispose:withdrawn')
})

it('reuses an unchanged module URL and advances it only for explicit hot reload', async () => {
  const { createModuleImportUrls } = await import('../src/client-modules/reconcile.js')
  const urls = createModuleImportUrls()
  const url = '/plugins/example/sha256-revision/src/client.js'
  expect(urls.resolve(url)).toBe(url)
  expect(urls.resolve(url)).toBe(url)
  urls.invalidate(url)
  expect(urls.resolve(url)).toBe(`${url}?agnes_hmr=1`)
  expect(urls.resolve(url)).toBe(`${url}?agnes_hmr=1`)
  urls.invalidate(url)
  expect(urls.resolve(url)).toBe(`${url}?agnes_hmr=2`)
  expect(urls.resolve(`${url}?source=local`)).toBe(`${url}?source=local`)
})
