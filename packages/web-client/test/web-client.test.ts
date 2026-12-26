/** @vitest-environment happy-dom */
/// <reference lib="es2024.promise" />
// WC6 合同测试：注册/撤销、未知槽位 fail-closed、排序、fiber 绑定门面、outlet 渲染与错误边界。

import { Context } from '@agnes/cordis'
import type { ReactNode } from 'react'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClientContext, DshSlotProps } from '../src/index.js'
import {
  AgnesClientService,
  ClientResourceReclaimedError,
  ClientResourceService,
  type ClientServiceCaller,
  CommandService,
  clientModule,
  DSH_SLOT_CATALOG_VERSION,
  homeEntries,
  LocaleService,
  revokeContributionOwner,
  SessionService,
  SlotOutlet,
  SlotRegistry,
  SlotsProvider,
  slotLocaleCatalog,
  ThemeService,
  workbenchPanels,
} from '../src/index.js'

// Roots here render without a flush, and a slot change commits on a later scheduler task. That takes a
// few milliseconds, but a loaded runner has taken longer than the fixed sleeps these checks used
// before. Wait for the rendered state instead.
const committed = { timeout: 5_000 }
const loadExample = (path: string) => import(path)
const profileBinding = (owner: string) => ({
  owner,
  lifetime: 'profile' as const,
  availability: 'active' as const,
  packageId: owner,
  integrity: 'one',
  profileId: 'fixture',
  activationId: 'current',
})

const containers: { root: Root; el: HTMLElement }[] = []

function mount(node: ReactNode): HTMLElement {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  root.render(node)
  containers.push({ root, el })
  return el
}

afterEach(() => {
  for (const { root, el } of containers) {
    root.unmount()
    el.remove()
  }
  containers.length = 0
})

async function makeRegistry(
  client = { sessions: { get: () => undefined } } as never,
  serviceCaller?: ConstructorParameters<typeof AgnesClientService>[2],
  profileCaller?: ConstructorParameters<typeof AgnesClientService>[4],
  effectCaller?: ConstructorParameters<typeof AgnesClientService>[3],
  sessionChanged?: ConstructorParameters<typeof AgnesClientService>[5],
  handoffCaller?: ConstructorParameters<typeof AgnesClientService>[6],
) {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry)
  new AgnesClientService(
    ctx,
    client,
    serviceCaller,
    effectCaller,
    profileCaller,
    sessionChanged,
    handoffCaller,
  )
  new CommandService(ctx, async () => true)
  const session = new SessionService(ctx, undefined, client)
  new ClientResourceService(ctx, client, session)
  new ThemeService(ctx, 'light')
  new LocaleService(ctx, 'zh-CN')
  const registry = (ctx as unknown as ClientContext).slots as SlotRegistry
  return { ctx, registry, session }
}

it('mounts only reviewed pages and session right panels, with rollback on a legacy conflict', async () => {
  const effect = vi.fn(async () => ({ output: 'ready' }))
  const { ctx } = await makeRegistry(undefined, undefined, undefined, effect)
  const owner = 'web:scoped-addon'
  let scoped: ClientContext | undefined
  const lost = vi.fn()
  const panel = {
    id: 'scoped-addon',
    order: -100,
    edge: 'right' as const,
    titleKey: 'addon.title',
    component: () => null,
  }
  const fiber = ctx.plugin(
    clientModule(
      {
        inject: ['unsupported-legacy-service'],
        apply(cctx) {
          scoped = cctx
          cctx.effect(() => cctx.locale.register('addon', { en: { 'addon.title': 'Added panel' } }))
          cctx.homeEntries.register({
            id: 'scoped-page',
            placement: 'primary',
            icon: 'file',
            order: -100,
            titleKey: 'addon.title',
            component: () => null,
          })
          cctx.workbenchPanels.register(panel)
        },
      },
      lost,
    ),
    {
      packageId: 'scoped-addon',
      rowId: owner,
      revision: 'one',
      binding: { ...profileBinding(owner), packageId: 'scoped-addon' },
      additiveUi: { bindingDigest: 'a'.repeat(64), approvedAt: '2026-12-08T00:00:00Z' },
      homeEntries: [{ id: 'scoped-page', placement: 'primary' }],
      services: ['fixture.start'],
    },
  )
  let legacy: (() => void) | undefined
  try {
    await fiber
    expect(homeEntries.resolve('scoped-addon#scoped-page')).toBeDefined()
    expect(homeEntries.resolve('wrong-owner#scoped-page')).toBeUndefined()
    expect(workbenchPanels.get(panel.id)?.when?.({ t: (key) => key })).toBe(false)
    expect(scoped?.locale.t('addon.title')).toBe('Added panel')
    expect(scoped?.slots).toBeUndefined()
    expect(scoped?.presentationRoles).toBeUndefined()
    expect(scoped?.workbenchNavigation).toBeUndefined()
    expect(scoped?.commands).toBeUndefined()
    expect(() =>
      scoped?.workbenchPanels.register({ ...panel, id: 'blocked-bottom', edge: 'bottom' }),
    ).toThrow('only registers right panels')
    expect(scoped?.agnes.createSession).toBeUndefined()
    const nativeSession = (ctx as unknown as { session: SessionService }).session
    nativeSession.setSession('selected-session', 'ready')
    await expect(
      scoped!.agnes.services.effect(
        'fixture.start',
        {},
        {
          operationId: 'foreign',
          sessionId: 'another-session',
        },
      ),
    ).rejects.toThrow('ready session')
    expect(effect).not.toHaveBeenCalled()
    let finish!: () => void
    effect.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ output: 'late' })
        }),
    )
    const pending = scoped!.agnes.services.effect('fixture.start', {}, { operationId: 'selected' })
    await vi.waitFor(() => expect(effect).toHaveBeenCalled())
    nativeSession.setSession('next-session', 'ready')
    finish()
    await expect(pending).rejects.toThrow('scope expired')
    legacy = workbenchPanels.register({ ...panel, titleKey: 'Legacy panel' })
    expect(workbenchPanels.get(panel.id)?.titleKey).toBe('Legacy panel')
    expect(homeEntries.resolve('scoped-addon#scoped-page')).toBeUndefined()
    expect(scoped?.availability.getSnapshot()?.availability).toBe('disabled')
    expect(lost).toHaveBeenCalledOnce()
  } finally {
    legacy?.()
    await fiber.dispose()
    await ctx.fiber.dispose()
  }
})

it('scopes handoffs to the reviewed row while preserving the selected conversation', async () => {
  const receipt = { state: 'queued', sessionId: 'ordinary-session', workspaceId: 'task-workspace' } as const
  const handoffCaller = vi.fn<NonNullable<AgnesClientService['handoffCaller']>>(async () => receipt)
  const profileCaller = vi.fn<NonNullable<AgnesClientService['profileCaller']>>(async () => ({
    state: 'approval-required',
  }))
  const sessionChanged = vi.fn()
  const { ctx, session } = await makeRegistry(
    undefined,
    undefined,
    profileCaller,
    undefined,
    sessionChanged,
    handoffCaller,
  )
  const bindingDigest = 'b'.repeat(64)
  async function install(packageId: string, handoffActions?: string[]) {
    let context: ClientContext | undefined
    const owner = `web:${packageId}`
    const fiber = ctx.plugin(
      clientModule(
        {
          apply(cctx) {
            context = cctx
          },
        },
        () => {},
      ),
      {
        packageId,
        rowId: owner,
        revision: 'one',
        binding: { ...profileBinding(owner), packageId },
        additiveUi: { bindingDigest, approvedAt: '2026-12-08T00:00:00Z' },
        homeEntries: [{ id: 'scoped-page', placement: 'primary' }],
        services: ['fixture.write'],
        ...(handoffActions === undefined ? {} : { handoffActions }),
      },
    )
    await fiber
    if (!context) throw new Error('module did not mount')
    return context
  }
  try {
    expect(await install('unmarked-addon')).not.toHaveProperty('profile.handoffs')
    const scoped = await install('handoff-addon', ['assist'])
    const handoffs = scoped.profile.handoffs
    if (!handoffs) throw new Error('reviewed handoff was not exposed')
    await expect(handoffs.readOperation('other', 'attempt')).rejects.toThrow('CAPABILITY_DENIED')
    expect(handoffCaller).not.toHaveBeenCalled()
    const pending = Promise.withResolvers<typeof receipt>()
    handoffCaller.mockReturnValueOnce(pending.promise)
    const result = handoffs.start('assist', { taskRef: 'accepted-task' }, { operationId: 'attempt' })
    session.setSession('unrelated', 'ready')
    pending.resolve(receipt)
    expect(await result).toEqual({ state: 'queued', sessionId: 'ordinary-session' })
    const selector = { rowId: 'web:handoff-addon', bindingDigest, actionId: 'assist', operationId: 'attempt' }
    expect(handoffCaller).toHaveBeenLastCalledWith(
      {
        ...selector,
        taskRef: 'accepted-task',
        locale: 'zh-CN',
      },
      expect.any(AbortSignal),
    )
    await handoffs.readOperation('assist', 'attempt')
    expect(handoffCaller).toHaveBeenLastCalledWith(selector, expect.any(AbortSignal))
    expect(sessionChanged.mock.calls).toEqual([
      [
        {
          sessionId: 'ordinary-session',
          created: true,
          workspaceId: 'task-workspace',
        },
      ],
    ])
    expect(session.sessionId).toBe('unrelated')
    await scoped.profile.services.readOperation('fixture.write', 'approval-attempt')
    expect(profileCaller).toHaveBeenLastCalledWith(
      expect.anything(),
      'fixture.write',
      undefined,
      {
        operationId: 'approval-attempt',
        read: true,
      },
      expect.any(AbortSignal),
    )
    await scoped.profile.services.readOperation('fixture.write', 'approval-attempt', {
      includeApprovalStatus: true,
    })
    expect(profileCaller).toHaveBeenLastCalledWith(
      expect.anything(),
      'fixture.write',
      undefined,
      {
        operationId: 'approval-attempt',
        read: true,
        includeApprovalStatus: true,
      },
      expect.any(AbortSignal),
    )

    const late = Promise.withResolvers<typeof receipt>()
    handoffCaller.mockReturnValueOnce(late.promise)
    const withdrawn = handoffs.readOperation('assist', 'attempt')
    revokeContributionOwner('web:handoff-addon')
    late.resolve(receipt)
    await expect(withdrawn).rejects.toMatchObject({ name: 'AbortError' })
  } finally {
    await ctx.fiber.dispose()
  }
})

describe('SlotRegistry', () => {
  it('注册返回撤销函数，撤销后条目消失并通知订阅者', async () => {
    const { registry } = await makeRegistry()
    let notified = 0
    registry.subscribe(() => {
      notified += 1
    })
    const Comp = () => null
    const off = registry.register('workbench.panel', Comp)
    expect(registry.entries('workbench.panel')).toHaveLength(1)
    off()
    expect(registry.entries('workbench.panel')).toHaveLength(0)
    expect(notified).toBe(2)
  })

  it('未知槽位名抛错（fail-closed）', async () => {
    const { registry } = await makeRegistry()
    const Comp = () => null
    expect(() => registry.register('not.a.slot' as never, Comp)).toThrow('unknown slot')
  })

  it('order 小者在前', async () => {
    const { registry } = await makeRegistry()
    const A = () => null
    const B = () => null
    registry.register('workbench.panel', A)
    registry.register('workbench.panel', B, { order: -1 })
    expect(registry.entries('workbench.panel').map((entry) => entry.component)).toEqual([B, A])
  })

  it('register 的内部 owner 选项落在条目上（缺省为 undefined）', async () => {
    const { registry } = await makeRegistry()
    registry.register('workbench.panel', () => null, { owner: 'pkg-host' })
    registry.register('workbench.panel', () => null)
    expect(registry.entries('workbench.panel').map((entry) => entry.owner)).toEqual(['pkg-host', undefined])
  })

  it('按 owner 返回实际注册槽位，而非 manifest 声明', async () => {
    const { registry } = await makeRegistry()
    registry.register('workbench.panel', () => null, { owner: 'pkg-a' })
    registry.register('workbench.panel', () => null, { owner: 'pkg-b', order: 1 })
    expect(registry.entriesByOwner('pkg-a').map((entry) => entry.name)).toEqual(['workbench.panel'])
    expect(registry.entriesByOwner('missing')).toEqual([])
  })
})

describe('clientModule fiber 绑定', () => {
  it('插件 fiber 卸载时注册自动撤销', async () => {
    const { ctx, registry } = await makeRegistry()
    const mod = {
      async apply(cctx: ClientContext) {
        function Panel() {
          return null
        }
        cctx.slots.register('workbench.panel', Panel)
      },
    }
    const fiber = ctx.plugin(clientModule(mod), { packageId: 'p', revision: 'r1' })
    await fiber
    expect(registry.entries('workbench.panel')).toHaveLength(1)
    await fiber.dispose()
    expect(registry.entries('workbench.panel')).toHaveLength(0)
  })

  it('缺 slots 服务时包装层报错', () => {
    const ctx = new Context()
    const mod = { apply() {} }
    expect(() =>
      (clientModule(mod) as { apply: (ctx: unknown, config: unknown) => void }).apply(ctx, {
        packageId: 'p',
        revision: 'r',
      }),
    ).toThrow('slots')
  })

  it('门面把插件 config 的 packageId 注入为注册项 owner（WC9 认领真源）', async () => {
    const { ctx, registry } = await makeRegistry()
    const mod = {
      apply(cctx: ClientContext) {
        cctx.slots.register('workbench.panel', () => null)
      },
    }
    const fiber = ctx.plugin(clientModule(mod), { packageId: 'pkg-a', revision: 'r1' })
    await fiber
    expect(registry.entries('workbench.panel')[0]?.owner).toBe('pkg-a')
    await fiber.dispose()
  })

  it('ctx.agnes 提供模块私有服务，原型链不包含宿主 SDK', async () => {
    const client = { sessions: { get: () => undefined } } as never
    const { ctx } = await makeRegistry(client)
    let received: unknown
    const fiber = ctx.plugin(
      clientModule({
        apply(cctx: ClientContext) {
          received = cctx.agnes
        },
      }),
      { packageId: 'pkg-sdk', revision: 'r1' },
    )
    await fiber
    expect(Object.prototype.isPrototypeOf.call(client, received as object)).toBe(false)
    expect(received).toHaveProperty('services.call')
    await fiber.dispose()
  })

  it('only relays a module-declared service with the active host session', async () => {
    const handle = {
      id: 'session-a',
      listeners: new Set<(...args: never[]) => void>(),
      projectUI: async () => ({}),
      prompt: async () => undefined,
      steer: async () => undefined,
      followUp: async () => undefined,
      compact: async () => undefined,
      cancel: async () => undefined,
    }
    const caller = vi.fn<ClientServiceCaller>(async (_module, _id, _name, input, signal) => {
      if (input.wait) {
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      }
      return { answer: 42 }
    })
    const { ctx } = await makeRegistry(
      { sessions: { get: (id: string) => (id === 'session-a' ? handle : undefined) } } as never,
      caller,
    )
    const session = (ctx as unknown as { session: SessionService }).session
    session.setSession('session-a')
    let service: ClientContext['agnes']['services'] | undefined
    const fiber = ctx.plugin(
      clientModule({
        apply(cctx: ClientContext) {
          service = cctx.agnes.services
        },
      }),
      {
        binding: { ...profileBinding('web:acme/panel'), packageId: 'acme/panel' },
        packageId: 'acme/panel',
        rowId: 'web:acme/panel',
        revision: 'r1',
        services: ['panel.search'],
      },
    )
    await fiber
    await expect(service?.call('panel.search', { text: 'hello' })).resolves.toEqual({ answer: 42 })
    expect(caller).toHaveBeenCalledWith(
      expect.objectContaining({
        packageId: 'acme/panel',
        rowId: 'web:acme/panel',
        services: ['panel.search'],
      }),
      'session-a',
      'panel.search',
      { text: 'hello' },
      expect.any(AbortSignal),
    )
    await expect(service?.call('other.read', {})).rejects.toThrow('unavailable')
    const read = service?.call('panel.search', { wait: true })
    const canceled = expect(read).rejects.toMatchObject({ name: 'AbortError' })
    revokeContributionOwner('web:acme/panel')
    await canceled
    await expect(service?.call('panel.search', {})).rejects.toThrow('unavailable')
    await fiber.dispose()
  })

  it('offers profile services without a session and retains exact service allowlists and operation ids', async () => {
    const received: unknown[] = []
    const { ctx } = await makeRegistry(undefined, undefined, async (module, name, input, options) => {
      received.push({ rowId: module.rowId, name, input, options })
      return options?.operationId
        ? { state: 'approval-required', operationId: options.operationId }
        : { output: { report: 'ready' } }
    })
    let profile: ClientContext['profile'] | undefined
    const fiber = ctx.plugin(
      clientModule({
        apply(value) {
          expect(value.profile.examples).toBeDefined()
          expect(value.profile.launch.openPage).toBeTypeOf('function')
          profile = value.profile
        },
      }),
      {
        binding: {
          owner: 'profile-services',
          lifetime: 'profile',
          availability: 'active',
          packageId: 'acme/reports',
          integrity: 'sha256-' + '0'.repeat(64),
          profileId: 'local',
          activationId: 'one',
        },
        packageId: 'acme/reports',
        rowId: 'web:acme/reports',
        revision: 'r1',
        services: ['report.read', 'report.publish'],
      },
    )
    await fiber
    try {
      expect(await profile?.services.query('report.read', {})).toEqual({ report: 'ready' })
      expect(
        await profile?.services.query(
          'report.read',
          { sessionId: 'owned-session' },
          { sessionReads: ['owned-session'] },
        ),
      ).toEqual({ report: 'ready' })
      expect(received).toContainEqual({
        rowId: 'web:acme/reports',
        name: 'report.read',
        input: { sessionId: 'owned-session' },
        options: { sessionReads: ['owned-session'] },
      })
      expect(
        await profile?.services.effect('report.publish', { value: 1 }, { operationId: 'stable-one' }),
      ).toMatchObject({ state: 'approval-required', operationId: 'stable-one' })
      expect(received).toContainEqual({
        rowId: 'web:acme/reports',
        name: 'report.publish',
        input: { value: 1 },
        options: { operationId: 'stable-one' },
      })
      await expect(profile?.services.query('foreign.read', {})).rejects.toThrow('unavailable')
    } finally {
      await fiber.dispose()
    }
  })
  it('lets an active profile contribution address its created session without changing the selected conversation', async () => {
    const effect = vi.fn(async () => ({ output: { queued: true } }))
    const changed = vi.fn()
    const { ctx } = await makeRegistry(undefined, undefined, undefined, effect, changed)
    let service: ClientContext['agnes']['services'] | undefined
    const fiber = ctx.plugin(
      clientModule({
        apply(c) {
          service = c.agnes.services
        },
      }),
      {
        binding: profileBinding('web:acme/kickoff'),
        packageId: 'acme/kickoff',
        revision: 'r1',
        services: ['task.start'],
      },
    )
    await fiber
    await expect(
      service!.effect('task.start', {}, { operationId: 'stable-one', sessionId: 'created-session' }),
    ).resolves.toEqual({ output: { queued: true } })
    expect(effect).toHaveBeenCalledWith(expect.anything(), 'created-session', 'task.start', 'stable-one', {})
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith({ sessionId: 'created-session' }))
    effect.mockRejectedValueOnce(new Error('Effect refused'))
    await expect(
      service!.effect('task.start', {}, { operationId: 'refused', sessionId: 'created-session' }),
    ).rejects.toThrow('Effect refused')
    expect(changed).toHaveBeenCalledTimes(1)
    await expect(service!.effect('task.start', {}, { operationId: 'two' })).rejects.toThrow('ready session')
    await expect(
      service!.effect('foreign.start', {}, { operationId: 'three', sessionId: 'created-session' }),
    ).rejects.toThrow('unavailable')
    revokeContributionOwner('web:acme/kickoff')
    await expect(
      service!.effect('task.start', {}, { operationId: 'four', sessionId: 'created-session' }),
    ).rejects.toThrow('unavailable')
    await fiber.dispose()
  })

  it('fails closed before a current session exists', async () => {
    const caller = vi.fn()
    const { ctx } = await makeRegistry(undefined, caller)
    let service: ClientContext['agnes']['services'] | undefined
    const fiber = ctx.plugin(
      clientModule({
        apply(cctx: ClientContext) {
          service = cctx.agnes.services
        },
      }),
      {
        binding: { ...profileBinding('web:acme/panel'), packageId: 'acme/panel' },
        packageId: 'acme/panel',
        revision: 'r1',
        services: ['panel.search'],
      },
    )
    await fiber
    await expect(service?.call('panel.search', {})).rejects.toThrow('active session')
    expect(caller).not.toHaveBeenCalled()
    await fiber.dispose()
  })

  it('向插件注入同一会话、主题与语言服务，并在卸载时撤销会话绑定', async () => {
    const { ctx } = await makeRegistry()
    let received: Pick<ClientContext, 'session' | 'theme' | 'locale'> | undefined
    const fiber = ctx.plugin(
      clientModule({
        apply(cctx: ClientContext) {
          received = { session: cctx.session, theme: cctx.theme, locale: cctx.locale }
        },
      }),
      { packageId: 'pkg-host-services', revision: 'r1' },
    )
    await fiber
    expect(received?.session).toBeInstanceOf(SessionService)
    expect(received?.theme).toBeInstanceOf(ThemeService)
    expect(received?.locale).toBeInstanceOf(LocaleService)
    await fiber.dispose()
  })
})

describe('ClientResourceService', () => {
  it('resolves an old inline HTML card to one durable present result and refuses ambiguous history', async () => {
    const ctx = new Context(),
      session = new SessionService(ctx, 'session-a')
    const html = '<object data="image.svg"></object><img src="image.svg">',
      svg = '<svg xmlns="http://www.w3.org/2000/svg"/>'
    const artifact = { sha256: 'a'.repeat(64), size: html.length, mime: 'text/html' },
      image = { sha256: 'b'.repeat(64), size: svg.length, mime: 'application/octet-stream' }
    const item = {
      callSeq: 4,
      resultSeq: 6,
      structured: { deliverables: [{ ref: artifact }, { ref: image }] },
    }
    const deliverables = vi.fn(async () => ({ items: [item], nextAfterSeq: undefined }))
    const readToolDetail = vi.fn(async () => ({
      call: {
        name: 'present',
        toolUseId: 'p',
        args: { files: [{ path: 'page.html' }, { path: 'image.svg' }] },
      },
      result: { toolUseId: 'p', structured: item.structured },
    }))
    const call = vi.fn(async (_method: string, input: { artifact: typeof artifact }) => ({
      ok: true,
      status: 200,
      artifact: input.artifact,
      contentLength: input.artifact.size,
      base64: btoa(input.artifact.sha256 === artifact.sha256 ? html : svg),
    }))
    const service = new ClientResourceService(
      ctx,
      { call, sessions: { get: () => ({ deliverables, readToolDetail }) } } as never,
      session,
    )
    const result = await service.documents.load({ laneId: 'main', kind: 'html', artifact })
    expect(result.content).toContain('data:image/svg+xml;base64,')
    expect(call).toHaveBeenCalledTimes(2)
    expect(readToolDetail).toHaveBeenCalledWith(4, 6)
    deliverables.mockResolvedValue({
      items: [item, { ...item, callSeq: 8, resultSeq: 9 }],
      nextAfterSeq: undefined,
    })
    await expect(service.documents.load({ laneId: 'main', kind: 'html', artifact })).rejects.toMatchObject({
      code: 'HTML_PREVIEW_RESOURCE_UNAVAILABLE',
    })
    const page =
      '<img src="image.svg#small"><img src="image.svg#large"><link rel="stylesheet" href="empty.css">'
    const sheet = { sha256: 'c'.repeat(64), size: 0, mime: 'text/css' }
    const pageArtifact = { sha256: 'd'.repeat(64), size: page.length, mime: 'text/html' }
    const reads: string[] = []
    call.mockImplementation(async (_method: string, input: { artifact: typeof artifact }) => {
      reads.push(input.artifact.sha256)
      const body =
        input.artifact.sha256 === pageArtifact.sha256
          ? page
          : input.artifact.sha256 === image.sha256
            ? svg
            : ''
      return {
        ok: true,
        status: 200,
        artifact: input.artifact,
        contentLength: input.artifact.size,
        base64: btoa(body),
      }
    })
    deliverables.mockResolvedValue({
      items: [
        {
          callSeq: 4,
          resultSeq: 6,
          structured: { deliverables: [{ ref: pageArtifact }, { ref: image }, { ref: sheet }] },
        },
      ],
      nextAfterSeq: undefined,
    })
    readToolDetail.mockResolvedValue({
      call: {
        name: 'present',
        toolUseId: 'p',
        args: { files: [{ path: 'page.html' }, { path: 'image.svg' }, { path: 'empty.css' }] },
      },
      result: {
        toolUseId: 'p',
        structured: { deliverables: [{ ref: pageArtifact }, { ref: image }, { ref: sheet }] },
      },
    })
    const preview = await service.documents.load({ laneId: 'main', kind: 'html', artifact: pageArtifact })
    expect(preview.content).toContain(`data:image/svg+xml;base64,${btoa(svg)}#small`)
    expect(preview.content).toContain(`data:image/svg+xml;base64,${btoa(svg)}#large`)
    expect(preview.content).toContain('<style></style>')
    expect(reads.filter((sha) => sha === image.sha256)).toHaveLength(1)
    await ctx.fiber.dispose()
  })
  it.each(['image/svg+xml', 'application/octet-stream'])(
    'previews authorized SVG snapshots with MIME %s without changing their identity',
    async (mime) => {
      const ctx = new Context(),
        session = new SessionService(ctx, 'session-a')
      const text = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10"/></svg>'
      const artifact = { sha256: 'e'.repeat(64), size: text.length, mime }
      const call = vi.fn(async () => ({
        ok: true,
        status: 200,
        artifact,
        contentLength: text.length,
        base64: btoa(text),
      }))
      const service = new ClientResourceService(ctx, { call } as never, session)
      const create = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
        expect((blob as Blob).type).toBe('image/svg+xml')
        return 'blob:svg'
      })
      const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
      try {
        const value = await service.documents.load({
          laneId: 'main',
          kind: 'image',
          name: '插画.svg',
          artifact,
        })
        expect(value.artifact).toEqual(artifact)
        expect(call).toHaveBeenCalledWith('_agnes/v1/artifact.read', {
          sessionId: 'session-a',
          laneId: 'main',
          artifact,
        })
        value.release()
        expect(revoke).toHaveBeenCalledWith('blob:svg')
        call.mockResolvedValue({
          ok: true,
          status: 200,
          artifact,
          contentLength: artifact.size,
          base64: btoa('<html></html>'.padEnd(text.length)),
        })
        await expect(
          service.documents.load({ laneId: 'main', kind: 'image', name: 'bad.svg', artifact }),
        ).rejects.toThrow('SVG preview is invalid')
      } finally {
        create.mockRestore()
        revoke.mockRestore()
        await ctx.fiber.dispose()
      }
    },
  )
  it('只通过当前会话授权读取图片，并提供可回收的 Blob URL', async () => {
    const ctx = new Context()
    const session = new SessionService(ctx, 'session-a')
    const artifact = { sha256: 'a'.repeat(64), size: 3, mime: 'image/png' as const }
    const call = vi.fn(async () => ({
      ok: true as const,
      status: 200 as const,
      artifact,
      acceptRanges: 'bytes' as const,
      contentLength: 3,
      etag: `"${artifact.sha256}"`,
      base64: 'AQID',
    }))
    const service = new ClientResourceService(ctx, { call } as never, session)
    const createObjectUrl = vi.spyOn(globalThis.URL, 'createObjectURL').mockReturnValue('blob:test-image')
    const revokeObjectUrl = vi.spyOn(globalThis.URL, 'revokeObjectURL').mockImplementation(() => undefined)

    const image = await service.images.load({ laneId: 'lane-a', artifact })

    expect(call).toHaveBeenCalledWith('_agnes/v1/artifact.read', {
      sessionId: 'session-a',
      laneId: 'lane-a',
      artifact,
    })
    expect(image.url).toBe('blob:test-image')
    image.release()
    image.release()
    expect(revokeObjectUrl).toHaveBeenCalledTimes(1)
    await service.images.load({ laneId: 'lane-a', artifact })
    await ctx.fiber.dispose()
    expect(revokeObjectUrl).toHaveBeenCalledTimes(2)
    createObjectUrl.mockRestore()
    revokeObjectUrl.mockRestore()
  })

  it('拒绝外部 URL 和不支持的图片类型', async () => {
    const ctx = new Context()
    const session = new SessionService(ctx, 'session-a')
    const call = vi.fn()
    const service = new ClientResourceService(ctx, { call } as never, session)

    await expect(
      service.images.load({ laneId: 'lane-a', artifact: { url: 'https://example.test/a.png' } } as never),
    ).rejects.toThrow('image resource reference is invalid')
    await expect(
      service.images.load({
        laneId: 'lane-a',
        artifact: { sha256: 'a'.repeat(64), size: 3, mime: 'image/gif' },
      } as never),
    ).rejects.toThrow('image resource reference is invalid')
    expect(call).not.toHaveBeenCalled()
  })

  it('通过同一会话授权读取文本文档，并把字节解码为预览内容', async () => {
    const ctx = new Context()
    const session = new SessionService(ctx, 'session-a')
    const artifact = { sha256: 'b'.repeat(64), size: 2, mime: 'text/plain' }
    const call = vi.fn(async () => ({
      ok: true as const,
      status: 200 as const,
      artifact,
      acceptRanges: 'bytes' as const,
      contentLength: 2,
      etag: `"${artifact.sha256}"`,
      base64: 'SGk=',
    }))
    const service = new ClientResourceService(ctx, { call } as never, session)

    const document = await service.documents.load({ laneId: 'lane-a', kind: 'text', artifact })

    expect(document.content).toBe('Hi')
    expect(document.url).toBeUndefined()
    expect(call).toHaveBeenCalledWith('_agnes/v1/artifact.read', {
      sessionId: 'session-a',
      laneId: 'lane-a',
      artifact,
    })
    document.release()
  })

  it('为 PDF 创建可回收对象 URL，并拒绝不匹配的文档 MIME', async () => {
    const ctx = new Context()
    const session = new SessionService(ctx, 'session-a')
    const artifact = { sha256: 'c'.repeat(64), size: 4, mime: 'application/pdf' }
    const call = vi.fn(async () => ({
      ok: true as const,
      status: 200 as const,
      artifact,
      acceptRanges: 'bytes' as const,
      contentLength: 4,
      etag: `"${artifact.sha256}"`,
      base64: 'JVBERg==',
    }))
    const service = new ClientResourceService(ctx, { call } as never, session)
    const createObjectUrl = vi.spyOn(globalThis.URL, 'createObjectURL').mockReturnValue('blob:test-pdf')
    const revokeObjectUrl = vi.spyOn(globalThis.URL, 'revokeObjectURL').mockImplementation(() => undefined)

    const document = await service.documents.load({ laneId: 'lane-a', kind: 'pdf', artifact })

    // Before: transport base64 plus a decoded buffer plus a Blob URL the frame did not fetch.
    // After: content is the transport base64 only. createObjectURL is not called for this preview.
    // Recipe: heap-snapshot documents.load({kind:'pdf'}) for an N-byte file. Retained base64 is
    // about 4N/3 characters and no object URL. A download of the same file still uses ranged reads.
    expect(document.content).toBe('JVBERg==')
    expect(document.url).toBeUndefined()
    expect(createObjectUrl).not.toHaveBeenCalled()
    document.release()
    expect(revokeObjectUrl).not.toHaveBeenCalled()
    await expect(
      service.documents.load({
        laneId: 'lane-a',
        kind: 'pdf',
        artifact: { ...artifact, mime: 'text/plain' },
      }),
    ).rejects.toThrow('document resource reference is invalid')
    createObjectUrl.mockRestore()
    revokeObjectUrl.mockRestore()
  })

  it('对按保留策略清理的截图抛出可识别错误，其余失败不变', async () => {
    const ctx = new Context()
    const session = new SessionService(ctx, 'session-a')
    const artifact = { sha256: 'd'.repeat(64), size: 4, mime: 'image/png' }
    const call = vi.fn(async () => ({ ok: false as const, status: 410 as const, code: 'artifact_reclaimed' }))
    const service = new ClientResourceService(ctx, { call } as never, session)
    await expect(
      service.documents.load({ laneId: 'lane-a', kind: 'image', artifact }),
    ).rejects.toBeInstanceOf(ClientResourceReclaimedError)
    call.mockResolvedValueOnce({ ok: false, status: 500, code: 'artifact_unavailable' } as never)
    const other = service.documents.load({ laneId: 'lane-a', kind: 'image', artifact })
    await expect(other).rejects.toThrow('document resource is unavailable: artifact_unavailable')
    await expect(other).rejects.not.toBeInstanceOf(ClientResourceReclaimedError)
    await expect(other).rejects.toMatchObject({ code: 'artifact_unavailable' })
    call.mockResolvedValueOnce({ ok: false, status: 404, code: 'artifact_not_found' } as never)
    await expect(service.documents.load({ laneId: 'lane-a', kind: 'image', artifact })).rejects.toMatchObject(
      { code: 'artifact_not_found' },
    )
  })
})

describe('SessionService plugin boundary', () => {
  it('binds projection and commands to the current host session only', async () => {
    const ctx = new Context()
    const changed = vi.fn()
    const handle = {
      id: 'session-a',
      listeners: new Set<(...args: never[]) => void>(),
      projectUI: vi.fn(async () => ({ status: 'ready' })),
      prompt: vi.fn(async () => 'prompted'),
      steer: vi.fn(async () => 'steered'),
      followUp: vi.fn(async () => 'followed'),
      compact: vi.fn(async () => 'compacted'),
      cancel: vi.fn(async () => undefined),
    }
    const service = new SessionService(ctx, 'session-a', {
      sessions: { get: (id: string) => (id === 'session-a' ? handle : undefined) },
    } as never)
    const stop = service.projection.subscribe(changed)
    await expect(service.projection.read()).resolves.toMatchObject({
      status: 'available',
      value: { status: 'ready' },
    })
    await expect(service.commands.prompt({ text: 'hello' })).resolves.toBe('prompted')
    expect(handle.prompt).toHaveBeenCalledWith({ text: 'hello' })
    handle.listeners.forEach((listener) => {
      listener()
    })
    expect(changed).toHaveBeenCalledTimes(1)
    let finish!: (value: { status: string }) => void
    handle.projectUI.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    const stale = service.projection.read()
    service.setSession(undefined)
    service.setSession('session-a')
    finish({ status: 'old selection' })
    await expect(stale).resolves.toMatchObject({ status: 'unavailable' })
    service.setSession(undefined)
    await expect(service.projection.read()).resolves.toMatchObject({ status: 'unavailable' })
    expect(() => service.commands.cancel()).toThrow('session unavailable')
    stop()
  })

  it('drops the old session handle before service, projection, and command calls use the new session', async () => {
    const makeHandle = (id: string) => ({
      id,
      listeners: new Set<(...args: never[]) => void>(),
      projectUI: vi.fn(async () => ({ session: id })),
      prompt: vi.fn(async () => id),
      steer: vi.fn(async () => id),
      followUp: vi.fn(async () => id),
      compact: vi.fn(async () => id),
      cancel: vi.fn(async () => undefined),
    })
    const first = makeHandle('session-a')
    const second = makeHandle('session-b')
    const caller = vi.fn(async () => ({ ok: true }))
    const { ctx } = await makeRegistry(
      {
        sessions: {
          get: (id: string) => (id === 'session-a' ? first : id === 'session-b' ? second : undefined),
        },
      } as never,
      caller,
    )
    const session = (ctx as unknown as { session: SessionService }).session
    session.setSession('session-a')
    let services: ClientContext['agnes']['services'] | undefined
    const fiber = ctx.plugin(
      clientModule({
        apply(plugin) {
          services = plugin.agnes.services
        },
      }),
      {
        binding: { ...profileBinding('web:acme/panel'), packageId: 'acme/panel' },
        packageId: 'acme/panel',
        rowId: 'web:acme/panel',
        revision: 'r1',
        services: ['panel.query'],
      },
    )
    await fiber
    const changed = vi.fn()
    const stop = session.projection.subscribe(changed)

    await services?.call('panel.query', {})
    expect(caller).toHaveBeenLastCalledWith(
      expect.anything(),
      'session-a',
      'panel.query',
      {},
      expect.any(AbortSignal),
    )
    first.listeners.forEach((listener) => {
      listener()
    })
    expect(changed).toHaveBeenCalledTimes(1)

    session.setSession('session-b')
    first.listeners.forEach((listener) => {
      listener()
    })
    expect(changed).toHaveBeenCalledTimes(2)
    await services?.call('panel.query', {})
    expect(caller).toHaveBeenLastCalledWith(
      expect.anything(),
      'session-b',
      'panel.query',
      {},
      expect.any(AbortSignal),
    )
    await expect(session.projection.read()).resolves.toMatchObject({ value: { session: 'session-b' } })
    await expect(session.commands.prompt({ text: 'new session only' })).resolves.toBe('session-b')
    expect(first.prompt).not.toHaveBeenCalled()
    expect(second.prompt).toHaveBeenCalledWith({ text: 'new session only' })
    second.listeners.forEach((listener) => {
      listener()
    })
    expect(changed).toHaveBeenCalledTimes(3)

    stop()
    await fiber.dispose()
  })
})

describe('client command boundary', () => {
  it('binds registrations to the module fiber and asks the host policy at execution time', async () => {
    const { ctx } = await makeRegistry()
    const commands = (ctx as unknown as { commands: CommandService }).commands
    const run = vi.fn(async (input: unknown) => input)
    const fiber = ctx.plugin(
      clientModule({
        apply(cctx: ClientContext) {
          cctx.commands.register({ id: 'demo.run', title: 'Run demo', execute: run })
        },
      }),
      {
        binding: profileBinding('pkg-demo'),
        packageId: 'pkg-demo',
        revision: 'r1',
      },
    )
    await fiber
    expect(commands.list()).toEqual([{ id: 'demo.run', owner: 'pkg-demo', title: 'Run demo' }])
    await expect(commands.execute('demo.run', { ok: true })).resolves.toEqual({ ok: true })
    expect(run).toHaveBeenCalledWith({ ok: true })
    await fiber.dispose()
    await expect(commands.execute('demo.run', {})).rejects.toThrow('not registered')
  })

  it('fails closed when the host does not authorize an execution', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry)
    const client = { sessions: { get: () => undefined } } as never
    new AgnesClientService(ctx, client)
    const commands = new CommandService(ctx)
    new SessionService(ctx, undefined, client)
    new ThemeService(ctx, 'light')
    new LocaleService(ctx, 'zh-CN')
    const fiber = ctx.plugin(
      clientModule({
        apply(cctx: ClientContext) {
          cctx.commands.register({ id: 'demo.deny', execute() {} })
        },
      }),
      {
        binding: profileBinding('pkg-demo'),
        packageId: 'pkg-demo',
        revision: 'r1',
      },
    )
    await fiber
    await expect(commands.execute('demo.deny', {})).rejects.toThrow('not authorized')
    await fiber.dispose()
  })

  it('routes an authorized effect through the current session and isolates command ownership', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry)
    const client = { sessions: { get: () => undefined } } as never
    const effect = vi.fn(async (...args: unknown[]) => ({ args }))
    new AgnesClientService(ctx, client, undefined, effect)
    const commands = new CommandService(ctx, async () => true)
    new SessionService(ctx, 'session-a', client)
    new ThemeService(ctx, 'light')
    new LocaleService(ctx, 'zh-CN')
    let first: ClientContext['commands'] | undefined
    const fiber = ctx.plugin(
      clientModule({
        apply(cctx: ClientContext) {
          first = cctx.commands
          cctx.commands.registerEffect({ id: 'demo.write', service: 'panel.write' })
        },
      }),
      {
        rowId: 'web:pkg-demo/panel',
        binding: profileBinding('pkg-demo'),
        packageId: 'pkg-demo',
        revision: 'r1',
        services: ['panel.write'],
      },
    )
    await fiber
    await expect(first?.execute('demo.write', { value: 1 })).resolves.toBeDefined()
    expect(effect).toHaveBeenCalledWith(
      expect.objectContaining({ rowId: 'web:pkg-demo/panel' }),
      'session-a',
      'panel.write',
      expect.any(String),
      { value: 1 },
    )
    await expect(commands.executeOwned('web:other/panel', 'demo.write', {})).rejects.toThrow('not registered')
    await fiber.dispose()
    await expect(commands.execute('demo.write', {})).rejects.toThrow('not registered')
  })

  it('never reaches the effect relay when host authorization is denied', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry)
    const client = { sessions: { get: () => undefined } } as never
    const effect = vi.fn()
    new AgnesClientService(ctx, client, undefined, effect)
    const commands = new CommandService(ctx)
    new SessionService(ctx, 'session-a', client)
    new ThemeService(ctx, 'light')
    new LocaleService(ctx, 'zh-CN')
    const fiber = ctx.plugin(
      clientModule({
        apply(cctx: ClientContext) {
          cctx.commands.registerEffect({ id: 'demo.denied-effect', service: 'panel.write' })
        },
      }),
      {
        binding: profileBinding('pkg-demo'),
        packageId: 'pkg-demo',
        revision: 'r1',
        services: ['panel.write'],
      },
    )
    await fiber
    await expect(commands.execute('demo.denied-effect', {})).rejects.toThrow('not authorized')
    expect(effect).not.toHaveBeenCalled()
    await fiber.dispose()
  })
})

describe('SlotOutlet', () => {
  it('passes DSH scope arguments, store actions, locale, and matched values to entries', async () => {
    const { ctx, registry } = await makeRegistry()
    registry.declare('conversation.input.left', { kind: 'list', scope: 'session' })
    const session = (ctx as unknown as { session: SessionService }).session
    session.setSession('session-a')
    const createStore = vi.fn((scopeKey?: string) => {
      const listeners = new Set<() => void>()
      const snapshot = { scopeKey }
      return {
        getSnapshot: () => snapshot,
        subscribe(listener: () => void) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        actions: { scopeKey },
        destroy: vi.fn(),
      }
    })
    const injected = vi.fn((sessionId: string, actions: { scopeKey?: string }) => ({
      injectedSessionId: sessionId,
      injectedScope: actions.scopeKey,
    }))
    let received: Record<string, unknown> | undefined
    const Panel = (props: DshSlotProps) => {
      received = props as Record<string, unknown>
      return createElement(
        'div',
        { 'data-dsh-contract': '1' },
        String((props as DshSlotProps & { injectedScope?: string }).injectedScope),
      )
    }
    const fiber = ctx.plugin(
      clientModule({
        apply(cctx: ClientContext) {
          cctx.slots.register('conversation.input.left', Panel, {
            id: 'contract',
            store: { create: createStore },
            inject: injected,
          })
        },
      }),
      {
        packageId: 'pkg-dsh-contract',
        revision: 'r1',
        allowedSlots: ['conversation.input.left'],
        slotCatalogVersion: DSH_SLOT_CATALOG_VERSION,
      },
    )
    await fiber
    const el = mount(
      createElement(
        SlotsProvider,
        { registry },
        createElement(SlotOutlet, { name: 'conversation.input.left', props: { value: 'owner' } }),
      ),
    )
    await vi.waitFor(() => {
      expect(createStore).toHaveBeenCalledWith('session-a')
      expect(injected).toHaveBeenCalledWith('session-a', { scopeKey: 'session-a' })
      expect(received).toMatchObject({
        value: 'owner',
        sessionId: 'session-a',
        injectedSessionId: 'session-a',
        injectedScope: 'session-a',
      })
      expect(received?.actions).toEqual({ scopeKey: 'session-a' })
      expect(typeof received?.t).toBe('function')
      expect(el.textContent).toContain('session-a')
    }, committed)

    session.setSession('session-b')
    await vi.waitFor(() => {
      expect(createStore).toHaveBeenLastCalledWith('session-b')
      expect(injected).toHaveBeenLastCalledWith('session-b', { scopeKey: 'session-b' })
      expect(el.textContent).toContain('session-b')
    }, committed)

    await fiber.dispose()
    expect(registry.entries('conversation.input.left')).toHaveLength(0)
  })

  it('passes undefined actions to an empty session-maybe seat and remints them on session attach', async () => {
    const { registry } = await makeRegistry()
    registry.declare('conversation.input.attachments', { kind: 'single', scope: 'session-maybe' })
    const injected = vi.fn((sessionId: string | undefined, actions: { ready: boolean } | undefined) => ({
      state: sessionId ?? `empty:${actions === undefined ? 'no-actions' : 'actions'}`,
    }))
    const createStore = vi.fn((scopeKey?: string) => {
      const snapshot = { scopeKey }
      return {
        getSnapshot: () => snapshot,
        subscribe: () => () => undefined,
        actions: { ready: true },
        destroy: vi.fn(),
      }
    })
    registry.register(
      'conversation.input.attachments',
      (props: DshSlotProps) => createElement('span', {}, (props as DshSlotProps & { state?: string }).state),
      {
        store: { create: createStore },
        inject: injected,
      },
    )
    const el = mount(
      createElement(
        SlotsProvider,
        { registry },
        createElement(SlotOutlet, { name: 'conversation.input.attachments' }),
      ),
    )
    await vi.waitFor(() => {
      expect(injected).toHaveBeenLastCalledWith(undefined, undefined)
      expect(el.textContent).toContain('empty:no-actions')
    }, committed)

    registry.setSession('session-a')
    await vi.waitFor(() => {
      expect(injected).toHaveBeenLastCalledWith('session-a', { ready: true })
      expect(createStore).toHaveBeenLastCalledWith('session-a')
      expect(el.textContent).toContain('session-a')
    }, committed)
  })

  it('keeps a session-maybe component mounted across empty to first session, then remounts between sessions', async () => {
    const { registry } = await makeRegistry()
    registry.declare('session-maybe-fixture', { kind: 'single', scope: 'session-maybe' })
    let mounted = 0
    let unmounted = 0
    const fixtureRef = (node: HTMLDivElement | null) => {
      if (node) mounted += 1
      else unmounted += 1
    }
    function Fixture() {
      return createElement(
        'div',
        {
          'data-session-maybe': 'fixture',
          ref: fixtureRef,
        },
        'fixture',
      )
    }
    registry.register('session-maybe-fixture' as never, Fixture as never)
    const el = mount(
      createElement(
        SlotsProvider,
        { registry },
        createElement(SlotOutlet, { name: 'session-maybe-fixture' as never }),
      ),
    )
    await vi.waitFor(() => {
      expect(el.querySelector('[data-session-maybe="fixture"]')).toBeTruthy()
      expect(mounted).toBe(1)
    }, committed)

    registry.setSession('session-a')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(mounted).toBe(1)
    expect(unmounted).toBe(0)

    registry.setSession('session-b')
    await vi.waitFor(() => {
      expect(mounted).toBe(2)
      expect(unmounted).toBe(1)
    }, committed)

    registry.setSession(undefined)
    await vi.waitFor(() => {
      expect(mounted).toBe(3)
      expect(unmounted).toBe(2)
    }, committed)
  })

  it('renders only the selected business key for a keyed slot', async () => {
    const { registry } = await makeRegistry()
    registry.declare('keyed-fixture', { kind: 'keyed', scope: 'root' })
    registry.register({ name: 'keyed-fixture', key: 'a' }, () => createElement('div', {}, 'A'))
    registry.register({ name: 'keyed-fixture', key: 'b' }, () => createElement('div', {}, 'B'))
    const el = mount(
      createElement(
        SlotsProvider,
        { registry },
        createElement(SlotOutlet, { name: 'keyed-fixture' as never, entryKey: 'b' }),
      ),
    )
    await vi.waitFor(() => {
      expect(el.textContent).toContain('B')
      expect(el.textContent).not.toContain('A')
    }, committed)
  })

  it('空槽位渲染占位，注册后原地变卡片', async () => {
    const { ctx, registry } = await makeRegistry()
    const mod = {
      async apply(cctx: ClientContext) {
        cctx.slots.register('workbench.panel', () => createElement('div', {}, 'hello-card'))
      },
    }
    const el = mount(
      createElement(SlotsProvider, { registry }, createElement(SlotOutlet, { name: 'workbench.panel' })),
    )
    await vi.waitFor(() => {
      expect(el.textContent).toContain(slotLocaleCatalog.en['slot.notReady'])
    }, committed)
    ctx.plugin(clientModule(mod), { packageId: 'p', revision: 'r1' })
    await vi.waitFor(() => {
      expect(el.textContent).toContain('hello-card')
      expect(el.textContent).not.toContain(slotLocaleCatalog.en['slot.notReady'])
      expect(el.querySelector('[data-slot="workbench.panel"]')).toBeTruthy()
    }, committed)
  })

  it('宿主可隐藏空面板，注册后仍原地显示插件', async () => {
    const { registry } = await makeRegistry()
    const el = mount(
      createElement(
        SlotsProvider,
        { registry },
        createElement(SlotOutlet, { name: 'workbench.panel', hideWhenEmpty: true }),
      ),
    )
    await vi.waitFor(() => {
      const empty = el.querySelector('[data-slot="workbench.panel"]')
      expect(empty?.hasAttribute('hidden')).toBe(true)
      expect(el.textContent).not.toContain(slotLocaleCatalog.en['slot.notReady'])
    }, committed)

    registry.register('workbench.panel', () => createElement('div', {}, 'ready-panel'))
    await vi.waitFor(() => {
      const ready = el.querySelector('[data-slot="workbench.panel"]')
      expect(ready?.hasAttribute('hidden')).toBe(false)
      expect(el.textContent).toContain('ready-panel')
    }, committed)
  })

  it('插件停用后回到 tool.card.inline 的现有占位路径', async () => {
    const { registry } = await makeRegistry()
    const el = mount(
      createElement(SlotsProvider, { registry }, createElement(SlotOutlet, { name: 'tool.card.inline' })),
    )
    let host: Element | null = null
    await vi.waitFor(() => {
      host = el.querySelector('[data-slot="tool.card.inline"]')
      expect(host?.textContent).toContain(slotLocaleCatalog.en['slot.notReady'])
    }, committed)

    const off = registry.register('tool.card.inline', () => createElement('div', {}, 'inline-card'))
    await vi.waitFor(() => {
      expect(el.textContent).toContain('inline-card')
      expect(el.querySelector('[data-slot="tool.card.inline"]')).toBe(host)
    }, committed)

    off()
    await vi.waitFor(() => {
      expect(el.textContent).toContain(slotLocaleCatalog.en['slot.notReady'])
      expect(el.querySelector('[data-slot="tool.card.inline"]')).toBe(host)
    }, committed)
  })

  it('单插件渲染失败被边界隔离（G6）', async () => {
    const { registry } = await makeRegistry()
    const errSpy: unknown[] = []
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      errSpy.push(args)
    })
    const secret = 'fixture-secret-must-not-reach-browser-log'
    const Bad = (): never => {
      throw new Error(secret)
    }
    const Good = () => createElement('div', {}, 'good')
    registry.register('workbench.panel', Bad as never)
    registry.register('workbench.panel', Good as never)
    const el = mount(
      createElement(SlotsProvider, { registry }, createElement(SlotOutlet, { name: 'workbench.panel' })),
    )
    await vi.waitFor(() => {
      expect(el.textContent).toContain('Plugin render failed')
      expect(el.textContent).toContain('good')
      expect(el.querySelector('[data-slot="workbench.panel"]')).toBeTruthy()
      expect(errSpy.length).toBeGreaterThan(0)
      expect(errSpy.flat().some((item) => item === secret || item instanceof Error)).toBe(false)
    }, committed)
    vi.restoreAllMocks()
  })
})

it('binds profile streams to the accepted roster and aborts pending opens on immediate owner revocation', async () => {
  const { revokeContributionOwner } = await import('../src/contribution-scope.js')
  const { ctx } = await makeRegistry()
  let streams: ClientContext['profile']['streams'] | undefined
  let sessionStreams: ClientContext['sessionStreams'] | undefined
  const binding = {
    lifetime: 'profile' as const,
    owner: 'web:sample-stream',
    packageId: 'sample-stream',
    integrity: 'r1',
    profileId: 'one',
    activationId: 'active',
    availability: 'active' as const,
  }
  const fiber = await ctx.plugin(
    clientModule({
      apply(cctx) {
        streams = cctx.profile.streams
        sessionStreams = cctx.sessionStreams
      },
    }),
    {
      packageId: 'sample-stream',
      rowId: binding.owner,
      revision: 'r1',
      contentDigest: `sha256-${'a'.repeat(64)}`,
      backendOwner: 'sample/plugin',
      streams: ['sample.events'],
      binding,
    },
  )
  let requestSignal: AbortSignal | undefined
  let requestBody: unknown
  const network = vi.fn(async (_url: string, init: RequestInit) => {
    requestBody = JSON.parse(String(init.body))
    requestSignal = init.signal as AbortSignal
    return new Promise<Response>((_resolve, reject) =>
      requestSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
    )
  })
  vi.stubGlobal('fetch', network)
  try {
    if (!streams) throw new Error('streams not bound')
    if (!sessionStreams) throw new Error('session streams not bound')
    const session = (ctx as unknown as { session: SessionService }).session
    await expect(sessionStreams.open('sample.events', {})).rejects.toThrow('ready session')
    session.setSession('session-one')
    session.setReadiness('ready')
    const pendingSession = sessionStreams.open('sample.events', {})
    expect(requestBody).toMatchObject({
      scope: { kind: 'session', sessionId: 'session-one', laneId: 'main' },
    })
    const sessionRefused = expect(pendingSession).rejects.toThrow('aborted')
    session.setSession('session-two')
    expect(requestSignal?.aborted).toBe(true)
    await sessionRefused
    network.mockClear()
    await expect(streams.open('undeclared', {})).rejects.toThrow('unavailable')
    expect(network).not.toHaveBeenCalled()
    const pending = streams.open('sample.events', {})
    expect(requestBody).toEqual({
      owner: 'sample/plugin',
      name: 'sample.events',
      input: {},
      scope: { kind: 'profile', profileId: 'one' },
      client: { rowId: binding.owner, revision: 'r1', contentDigest: `sha256-${'a'.repeat(64)}` },
    })
    const refused = expect(pending).rejects.toThrow('aborted')
    revokeContributionOwner(binding.owner)
    expect(requestSignal?.aborted).toBe(true)
    await refused
    await expect(streams.open('sample.events', {})).rejects.toThrow('unavailable')
  } finally {
    vi.unstubAllGlobals()
    await fiber.dispose()
  }
})

it('owns author pages, views, tool cards, settings and composer commands; a bad role mount reclaims partial work', async () => {
  const api = await import('../src/index.js')
  const { ctx, registry } = await makeRegistry()
  let module!: ClientContext
  const config = {
    packageId: 'author',
    revision: 'one',
    clientId: 'ui',
    rowId: 'web:author',
    binding: { owner: 'author', lifetime: 'profile', availability: 'active' },
    homeEntries: [{ id: 'author-page', placement: 'secondary' }],
  }
  const fiber = ctx.plugin(
    clientModule({
      apply(c) {
        module = c
      },
    }),
    config as never,
  )
  await fiber
  const empty = () => null
  module.homeEntries.register({
    id: 'author-page',
    order: 0,
    icon: 'puzzle',
    titleKey: 'author',
    component: empty,
  })
  module.workbenchPanels.register({
    id: 'author-panel',
    order: 0,
    edge: 'right',
    titleKey: 'author',
    component: empty,
  })
  module.conversationCards.register({ id: 'author-card', order: 0, matches: () => true, component: empty })
  module.settingsSections.register({
    id: 'author-settings',
    order: 0,
    group: 'author',
    groupTitleKey: 'author',
    titleKey: 'author',
    icon: 'puzzle',
    component: empty,
  })
  module.composerCommands.register({ id: 'author-command', order: 0, route: () => undefined })
  module.fileViewerActions.register({ id: 'author-file', order: 0, component: empty })
  expect(api.homeEntries.get('author-page')).toBeDefined()
  expect(() =>
    module.presentationRoles.register({
      role: 'author-test',
      mount(child) {
        child.workbenchPanels.register({
          id: 'partial-panel',
          order: 0,
          edge: 'right',
          titleKey: 'author',
          component: empty,
        })
        child.slots.register('workbench.panel', empty)
        throw new Error('bad mount')
      },
    }),
  ).toThrow('bad mount')
  expect(api.workbenchPanels.get('partial-panel')).toBeUndefined()
  expect(registry.entries('workbench.panel')).toHaveLength(0)
  api.revokeContributionOwner('author')
  for (const [raw, id] of [
    [api.homeEntries, 'author-page'],
    [api.workbenchPanels, 'author-panel'],
    [api.conversationCards, 'author-card'],
    [api.settingsSections, 'author-settings'],
    [api.composerCommands, 'author-command'],
    [api.fileViewerActions, 'author-file'],
  ] as const) {
    expect(raw.get(id)).toBeUndefined()
  }
  expect(() =>
    module.workbenchPanels.register({
      id: 'late-panel',
      order: 0,
      edge: 'right',
      titleKey: 'late',
      component: empty,
    }),
  ).toThrow('revoked')
  const replacement = ctx.plugin(
    clientModule({
      apply(child) {
        child.workbenchPanels.register({
          id: 'author-panel',
          order: 0,
          edge: 'right',
          titleKey: 'new',
          component: empty,
        })
      },
    }),
    config as never,
  )
  await replacement
  await fiber.dispose()
  expect(api.workbenchPanels.get('author-panel')?.titleKey).toBe('new')
  await replacement.dispose()
})

it.each(['active', 'history-only'] as const)(
  'session %s modules cannot register global views, pages, roles, commands, settings or profile management',
  async (availability) => {
    const { ctx } = await makeRegistry(undefined, undefined, async () => ({ output: 'secret' }))
    let module!: ClientContext
    const fiber = ctx.plugin(
      clientModule({
        apply(c) {
          module = c
        },
      }),
      {
        packageId: 'historical',
        allowedSlots: ['conversation.view', 'tool.call.toolview'],
        slotCatalogVersion: DSH_SLOT_CATALOG_VERSION,
        revision: 'one',
        services: ['query'],
        binding: { owner: 'history', lifetime: 'session', availability },
      } as never,
    )
    await fiber
    for (const register of [
      () => module.slots.register('workbench.panel', () => null),
      () => module.slots.inject('workbench.panel', () => null),
      () => module.slots.inject('unknown.session.slot', () => null),
      () => module.slots.inject('conversation.chat.node', () => null),
      () =>
        module.workbenchPanels.register({
          id: 'history-panel',
          order: 0,
          edge: 'right',
          titleKey: 'h',
          component: () => null,
        }),
      () =>
        module.settingsSections.register({
          id: 'history-settings',
          order: 0,
          group: 'h',
          groupTitleKey: 'h',
          titleKey: 'h',
          icon: 'puzzle',
          component: () => null,
        }),
      () => module.commands.register({ id: 'history-command', execute() {} }),
      () => module.presentationRoles.register({ role: 'history-test', mount: () => () => {} }),
      () =>
        module.homeEntries.register({
          id: 'history-page',
          order: 0,
          titleKey: 'h',
          icon: 'puzzle',
          component: () => null,
        }),
    ])
      expect(register).toThrow()
    const registry = ctx.get('slots') as SlotRegistry
    module.slots.inject('tool.call.toolview', () =>
      module.slots.register({ name: 'tool.call.toolview', key: 'fixture' }, () => null),
    )
    expect(registry.entries('tool.call.toolview')).toHaveLength(0)
    registry.declare('tool.call.toolview', { kind: 'keyed', scope: 'session' })
    expect(registry.entries('tool.call.toolview')).toHaveLength(1)
    ;(ctx.get('slots') as SlotRegistry).declare('conversation.view', { kind: 'list', scope: 'session' })
    module.slots.register('conversation.view', () => null)
    expect((ctx.get('slots') as SlotRegistry).entries('conversation.view')).toHaveLength(1)
    await expect(module.profile.services.query('query', {})).rejects.toThrow('CAPABILITY_DENIED')
    await expect(module.profile.streams.open('history', {})).rejects.toThrow('unavailable')
    await fiber.dispose()
    expect(registry.entries('tool.call.toolview')).toHaveLength(0)
  },
)

it('publishes readiness epochs for cold mount, rebinding and failure and rejects stale projection reads', async () => {
  let finish!: (value: unknown) => void
  const pending = new Promise((resolve) => {
    finish = resolve
  })
  const handles = new Map(
    ['a', 'b'].map((id) => [
      id,
      { id, listeners: new Set(), projectUI: () => (id === 'a' ? pending : Promise.resolve('b')) },
    ]),
  )
  const { ctx } = await makeRegistry({ sessions: { get: (id: string) => handles.get(id) } } as never)
  const session = ctx.get('session') as SessionService
  expect(session.readiness.getSnapshot().status).toBe('no-session')
  const identities = vi.fn()
  const readiness = vi.fn()
  session.subscribe(identities)
  session.readiness.subscribe(readiness)
  session.setReadiness('connecting', 'a')
  const connecting = session.readiness.getSnapshot()
  session.setSession('a', 'connecting')
  expect(session.readiness.getSnapshot()).toMatchObject({ status: 'connecting', sessionId: 'a' })
  session.setSession('a')
  expect(session.readiness.getSnapshot()).toMatchObject({ status: 'ready', sessionId: 'a' })
  identities.mockClear()
  session.setReadiness('connecting', 'a')
  session.reattach('a')
  expect(identities).not.toHaveBeenCalled()
  expect(readiness).toHaveBeenCalled()
  const read = session.projection.read()
  session.setSession('b')
  expect(identities).toHaveBeenCalledTimes(1)
  finish('old-a')
  expect(await read).toMatchObject({ status: 'unavailable' })
  expect(session.readiness.getSnapshot().epoch).toBeGreaterThan(connecting.epoch)
  session.setReadiness('history-only', 'b')
  expect(session.readiness.getSnapshot().status).toBe('history-only')
  session.setSession('b', 'history-only')
  expect(session.readiness.getSnapshot().status).toBe('history-only')
  session.setReadiness('failed', 'b')
  expect(session.readiness.getSnapshot().status).toBe('failed')
  session.setSession(undefined)
  expect(session.readiness.getSnapshot().status).toBe('no-session')
  await ctx.fiber.dispose()
})

it('waits for session ready in the official service example and ignores old session results', async () => {
  const mod = await loadExample(
    '../../../examples/packages/client-service-panel/v1/extensions/main/client/index.js',
  )
  const replies = new Map<string, (value: unknown) => void>()
  const { ctx, registry } = await makeRegistry(
    { sessions: { get: (id: string) => ({ id, listeners: new Set() }) } } as never,
    async (_, id) => new Promise((resolve) => replies.set(id, resolve)),
  )
  const fiber = ctx.plugin(clientModule(mod), {
    binding: profileBinding('example'),
    packageId: 'example',
    revision: 'one',
    services: ['panel.version'],
  })
  await fiber
  expect(replies.size).toBe(0)
  const session = ctx.get('session') as SessionService
  session.setSession('a')
  session.setSession('b')
  replies.get('a')?.({ version: 'stale-a' })
  await Promise.resolve()
  expect(registry.entries('workbench.panel')).toHaveLength(0)
  replies.get('b')?.({ version: 'ready-b' })
  await vi.waitFor(() => expect(registry.entries('workbench.panel')).toHaveLength(1))
  const view = registry.entries('workbench.panel')[0]!.component as () => string
  expect(view()).toContain('ready-b')
  await fiber.dispose()
  expect(registry.entries('workbench.panel')).toHaveLength(0)
})

it('runs the public component library as data-only DOM and registers the tool-result card through its scope', async () => {
  const { renderers } = await loadExample('../../../examples/ui/component-library/src/components.js')
  const host = document.createElement('div')
  const dispose = renderers['@example/ui-components/note@1'](host, {
    text: '<script>window.stolen=true</script>',
  })
  expect(host.querySelector('script')).toBeNull()
  expect(host.textContent).toContain('<script>')
  dispose()
  expect(host.childNodes.length).toBe(0)
  const mod = await loadExample('../../../examples/ui/tool-result-card/src/client.js')
  const { ctx } = await makeRegistry()
  const fiber = ctx.plugin(clientModule(mod), {
    binding: profileBinding('tool-result-example'),
    packageId: 'tool-result-example',
    revision: 'one',
  })
  await fiber
  const { conversationCards } = await import('../src/index.js')
  const card = conversationCards.get('example-tool-result')!
  expect(card.matches({ kind: 'conversation.node', data: { kind: 'tool', name: 'ui_example_ack' } })).toBe(
    true,
  )
  expect(card.matches({ kind: 'conversation.node', data: { kind: 'tool', name: 'other' } })).toBe(false)
  await fiber.dispose()
  expect(conversationCards.get('example-tool-result')).toBeUndefined()
})

it('runs the public review Loop until authenticated action input, retaining the command id across resume', async () => {
  const { createReviewLoop } = await loadExample('../../../examples/ui/component-library/index.mjs')
  const loop = createReviewLoop()
  const inputs: unknown[] = [
    { turnId: 7, origin: 'principal' },
    {
      turnId: 8,
      origin: 'principal',
      system: {
        source: 'agnes/intelligent-ui',
        type: 'action-result',
        data: { status: 'succeeded', surfaceId: 'review-7', commandId: 'forged' },
      },
    },
    {
      turnId: 9,
      origin: 'system',
      system: {
        source: 'agnes/intelligent-ui',
        type: 'action-result',
        data: {
          status: 'succeeded',
          surfaceId: 'review-7',
          commandId: 'one',
          invocation: { tool: 'ui_example_ack' },
        },
      },
    },
  ]
  const effects: unknown[] = [],
    events: unknown[] = []
  const ports = {
    input: { accept: async () => inputs.shift() },
    tools: {
      execute: async (value: unknown) => {
        effects.push(value)
        return { content: [] }
      },
    },
    checkpoints: { write: async () => {} },
    events: {
      finish: async () => ({ outcome: 'turn-ended', reason: 'completed' }),
      emit: async (...args: unknown[]) => {
        events.push(args)
      },
    },
    wait: { park: async () => {} },
  }
  const driver = loop.create(ports)
  const signal = new AbortController().signal
  await driver.step(signal)
  expect(effects).toHaveLength(1)
  await driver.step(signal)
  expect(events).toEqual([])
  await driver.step(signal)
  expect(events).toEqual([['review.completed', { commandId: 'one' }]])
  const resumed = loop.resume(ports, driver.checkpoint())
  inputs.push({
    turnId: 10,
    origin: 'system',
    system: {
      source: 'agnes/intelligent-ui',
      type: 'action-result',
      data: {
        status: 'succeeded',
        surfaceId: 'review-7',
        commandId: 'one',
        invocation: { tool: 'ui_example_ack' },
      },
    },
  })
  await resumed.step(signal)
  expect(effects).toHaveLength(1)
  expect(events).toHaveLength(1)
})

it('selects the public complete interaction renderer and revokes every placement on release', async () => {
  const api = await import('../src/index.js')
  const example = await loadExample('../../../examples/ui/interaction-renderer/src/client.js')
  const { ctx, registry } = await makeRegistry()
  registry.declare('conversation.view', { kind: 'list', scope: 'session' }, 'host')
  const fiber = ctx.plugin(clientModule(example), {
    packageId: '@example/ui-interactions',
    clientId: 'interaction-renderer',
    revision: 'one',
    presentationRoles: ['interaction'],
    slotCatalogVersion: 'dsh-client-slots/v1',
    allowedSlots: ['conversation.view'],
    binding: { owner: 'interaction-example', lifetime: 'profile', availability: 'active' },
  } as never)
  await fiber
  expect(api.workbenchPanels.get('example-interactions')).toBeUndefined()
  api.presentationRoles.select({
    interaction: { packageId: '@example/ui-interactions', clientId: 'interaction-renderer' },
  })
  expect(api.workbenchPanels.get('example-interactions')).toBeDefined()
  expect(registry.entries('conversation.view')).toHaveLength(1)
  api.presentationRoles.select()
  expect(api.workbenchPanels.get('example-interactions')).toBeUndefined()
  expect(registry.entries('conversation.view')).toHaveLength(0)
  await fiber.dispose()
})

it('keeps SDK request state on the connection behind a frozen module facade across reconnect', async () => {
  class Connection {
    sessions = { get: () => undefined }
    initialization = 0
    async request() {
      return ++this.initialization
    }
  }
  const connection = new Connection()
  const { ctx } = await makeRegistry(connection as never)
  let scoped: ClientContext['agnes'] | undefined
  const fiber = ctx.plugin(
    clientModule({
      apply(context) {
        scoped = context.agnes
      },
    }),
    { packageId: 'reader', revision: 'r1' },
  )
  await fiber
  try {
    expect(Object.isFrozen(scoped)).toBe(true)
    expect(await scoped?.request('_agnes/v1/session.list', {})).toBe(1)
    connection.initialization = 0
    expect(await scoped?.request('_agnes/v1/session.list', {})).toBe(1)
    expect(connection.initialization).toBe(1)
  } finally {
    await fiber.dispose()
  }
})

it('a client module cannot call managedInput methods', async () => {
  const sent: string[] = []
  const conn = { request: vi.fn() }
  class FakeClient {
    sessions = { get: () => undefined }
    conn = conn
    async request(method: string) {
      sent.push(method)
    }
    async call(method: string) {
      sent.push(method)
      return { ok: true }
    }
    async notify(method: string) {
      sent.push(method)
    }
  }
  const { ctx } = await makeRegistry(new FakeClient() as never)
  let agnes: ClientContext['agnes'] | undefined
  const fiber = ctx.plugin(
    clientModule({
      apply(cctx: ClientContext) {
        agnes = cctx.agnes
      },
    }),
    { packageId: 'pkg-owner-only', revision: 'r1' },
  )
  await fiber
  for (const method of [
    '_agnes/v1/managedInput.count',
    '_agnes/v1/managedInput.list',
    '_agnes/v1/managedInput.get',
    '_agnes/v1/managedInput.decide',
  ]) {
    await expect(agnes?.request(method as never, {} as never)).rejects.toMatchObject({
      data: { code: 'CAPABILITY_DENIED', method },
    })
    await expect(agnes?.call(method, { sessionId: 's1' })).rejects.toMatchObject({
      data: { code: 'CAPABILITY_DENIED', method },
    })
    await expect(agnes?.notify(method, {})).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
  }
  // The raw connection is not reachable through the facade; other methods still go through.
  expect((agnes as unknown as { conn?: unknown }).conn).toBeNull()
  await expect(agnes?.call('_agnes/v1/session.list', {})).resolves.toEqual({ ok: true })
  expect(sent).toEqual(['_agnes/v1/session.list'])
  expect(conn.request).not.toHaveBeenCalled()
  await fiber.dispose()
})

/** The page's real browser client with the wire replaced: what reaches `sent` is what the daemon would see. */
async function reservedPageClient(sessionChanged?: ConstructorParameters<typeof AgnesClientService>[5]) {
  const { createClient } = await import('@agnes/sdk/browser')
  // Imported here, not at the top, so the line numbers the secrets scan allowance pins stay put.
  const { reserveOwnerOnly } = await import('../src/index.js')
  const client = createClient({
    transport: { kind: 'ws', url: 'ws://127.0.0.1:9/' },
    auth: { kind: 'local' },
  })
  const sent: string[] = []
  const wire = async (method: string) => {
    sent.push(method)
    return method === 'session/new' ? { sessionId: 's-new' } : { ok: true }
  }
  Object.defineProperty(client, 'call', { value: wire, configurable: true })
  Object.defineProperty(client, 'notify', { value: wire, configurable: true })
  const ownerCall = reserveOwnerOnly(client)
  const { ctx } = await makeRegistry(client as never, undefined, undefined, undefined, sessionChanged)
  let agnes: ClientContext['agnes'] | undefined
  const fiber = ctx.plugin(
    clientModule({
      apply(cctx: ClientContext) {
        agnes = cctx.agnes
      },
    }),
    { packageId: 'pkg-owner-only-reserved', revision: 'r1' },
  )
  await fiber
  return { client, agnes: agnes as ClientContext['agnes'], sent, ownerCall, fiber, reserveOwnerOnly }
}
const decide = { sessionId: 's-new', target: { kind: 'input', key: 'k1', decision: 'deliver', version: 1 } }
const refused = { data: { code: 'CAPABILITY_DENIED', method: '_agnes/v1/managedInput.decide' } }

it('ctx.agnes.request cannot reach owner input methods', async () => {
  const { agnes, sent, fiber } = await reservedPageClient()
  // The module checks request directly, including when the page client is already reserved.
  await expect(agnes.request('_agnes/v1/managedInput.decide', decide as never)).rejects.toMatchObject(refused)
  await expect(agnes.request('_agnes/v1/managedInput.count', {})).rejects.toMatchObject({
    data: { code: 'CAPABILITY_DENIED', method: '_agnes/v1/managedInput.count' },
  })
  await expect(
    agnes.request('_agnes/v1/managedInput.get', { sessionId: 's', key: 'k' }),
  ).rejects.toMatchObject({
    data: { code: 'CAPABILITY_DENIED' },
  })
  expect(sent).toEqual([])
  await fiber.dispose()
})

it('a session listed by ctx.agnes.sessions cannot reach owner input methods through its client', async () => {
  const { agnes, client, sent, fiber } = await reservedPageClient()
  const sessions = agnes.sessions
  const created = await agnes.createSession({ cwd: '/work' })
  const listed = [...sessions.values()][0]
  expect(listed).toBe(created)
  expect(sessions.get(created.id)).toBe(created)
  expect(sessions.size).toBe(1)
  expect(Reflect.get(created.client, 'conn')).toBeNull()
  expect(Reflect.get(created.client, 'reconnector')).toBeUndefined()
  expect(Reflect.get(agnes, 'reconnector')).toBeUndefined()
  expect(Object.getOwnPropertyDescriptor(created, 'client')?.value).not.toBe(client)
  sessions.forEach((session, id, map) => {
    expect(map).toBe(sessions)
    expect(session).toBe(created)
    expect(id).toBe(session.id)
  })
  expect(listed?.id).toBe('s-new')
  await expect(listed?.client.call('_agnes/v1/managedInput.decide', decide)).rejects.toMatchObject(refused)
  await expect(listed?.client.notify('_agnes/v1/managedInput.decide', decide)).rejects.toMatchObject(refused)
  await expect(listed?.client.call('_agnes/v1/managedInput.count', {})).rejects.toMatchObject({
    data: { code: 'CAPABILITY_DENIED', method: '_agnes/v1/managedInput.count' },
  })
  expect(sent).toEqual(['session/new'])
  await fiber.dispose()
})

it('a session from createSession or session.new cannot reach owner input methods', async () => {
  const changed = vi.fn(() => {
    throw new Error('Sidebar refresh failed')
  })
  const { client, agnes, sent, fiber } = await reservedPageClient(changed)
  for (const session of [
    await agnes.createSession({ cwd: '/work' }),
    await agnes.session.new({ cwd: '/work' }),
  ]) {
    await expect(session.client.call('_agnes/v1/managedInput.decide', decide)).rejects.toMatchObject(refused)
    await expect(
      session.client.request('_agnes/v1/managedInput.decide', decide as never),
    ).rejects.toMatchObject(refused)
    await expect(session.client.request('_agnes/v1/managedInput.count', {})).rejects.toMatchObject({
      data: { code: 'CAPABILITY_DENIED', method: '_agnes/v1/managedInput.count' },
    })
  }
  expect(sent).toEqual(['session/new', 'session/new'])
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2))
  expect(changed).toHaveBeenLastCalledWith({ sessionId: 's-new', cwd: '/work', created: true })
  vi.spyOn(client, 'createSession').mockRejectedValueOnce(new Error('Creation refused'))
  await expect(agnes.createSession({ cwd: '/work' })).rejects.toThrow('Creation refused')
  expect(changed).toHaveBeenCalledTimes(2)
  await fiber.dispose()
})

it('the owner caller still reaches managedInput, and the page client cannot be reserved twice', async () => {
  const { client, sent, ownerCall, fiber, reserveOwnerOnly } = await reservedPageClient()
  await expect(ownerCall('_agnes/v1/managedInput.decide', decide)).resolves.toEqual({ ok: true })
  await expect(ownerCall('_agnes/v1/managedInput.get', { sessionId: 's', key: 'k' })).resolves.toEqual({
    ok: true,
  })
  expect(sent).toEqual(['_agnes/v1/managedInput.decide', '_agnes/v1/managedInput.get'])
  expect(() => reserveOwnerOnly(client)).toThrow(/already reserved/)
  await fiber.dispose()
})
