import { Context } from '@agnes/cordis'
import { META_KEY, SESSION_VERSION_CODES } from '@agnes/protocol'
import type { Session } from '@agnes/sdk/browser'
import { SessionService } from '@agnes/web-client'
import { expect, it, vi } from 'vitest'
import { createReadOnlyController } from '../src/app/read-only-controller.js'
import { SessionBindingOwner } from '../src/app/session-owner.js'
import { appReadOnly } from '../src/app-notices.js'
import { createReconciler } from '../src/client-modules/reconcile.js'
import { lookupSession } from '../src/session-lookup.js'

vi.mock('../src/app-notices.js', () => ({ appReadOnly: { show: vi.fn(), clear: vi.fn() } }))

const refusal = { data: { code: SESSION_VERSION_CODES.older } }
const isolationRefusal = {
  data: {
    code: 'E_SANDBOX_WORKSPACE',
    reason: 'session-execution-record-invalid',
    messageKey: 'appServer.errors.sessionSandbox',
  },
}
const view = (id: string, hasEarlier = true, scan?: { fromSeq: number; throughSeq: number }) => ({
  timeline: { sessionId: id },
  history: { hasEarlier, ...(scan ? { scan: { reason: 'events', ...scan } } : {}) },
})

const titleRow = {
  sessionId: 'A',
  title: 'Renamed investigation 017',
  createdAt: '2026-10-01T00:00:00Z',
  lastSeq: 1,
  generation: 1,
  preset: null,
}
const similar = { ...titleRow, sessionId: 'AA', title: 'A different session sharing the prefix' }
type TitlePage = { items: (typeof titleRow)[]; next?: string }

function setup(sessionExactLookup: unknown = true) {
  const pending = new Map<string, (value: ReturnType<typeof view>) => void>()
  const context = {
    clientModules: {
      session: new SessionService(new Context()),
      reconciler: { reconcileNow: async () => {} },
    },
    client: {
      initialize: vi.fn(async () => ({ capabilities: { _meta: { [META_KEY]: { sessionExactLookup } } } })),
      session: {
        integrity: vi.fn(async () => ({ state: 'verified' })),
        list: vi.fn(
          async ({ q }: { q: { exactSessionId?: string; prefix?: string } }): Promise<TitlePage> => ({
            items: q.exactSessionId === 'A' || q.prefix === 'A' ? [titleRow] : [],
          }),
        ),
        view: (id: string, options: { maxNodes: number }) =>
          new Promise<ReturnType<typeof view>>((resolve) =>
            pending.set(`${id}:${options.maxNodes}`, resolve),
          ),
      },
    },
    sessionRows: [] as (typeof titleRow)[],
    sessionTitles: new Map<string, string>(),
    projection: undefined as unknown,
    readOnly: undefined as { id: string; maxNodes: number; hasEarlier: boolean } | undefined,
    render: vi.fn(),
    renderControls: vi.fn(),
    run: vi.fn(),
    sessionBinding: new SessionBindingOwner(),
    get current(): Session | undefined {
      return this.sessionBinding.session
    },
    t: (key: string) => key,
    windowAtStart: false,
  }
  const controller = createReadOnlyController(context as never, {
    open: async () => {},
    beginNewDraft: async () => {},
  })
  return { context, controller, pending }
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

it('keeps the newest selection when a late loadEarlier response of the previous record arrives', async () => {
  const { context, controller, pending } = setup('true')
  const { list } = context.client.session
  list
    .mockResolvedValueOnce({ items: [similar], next: 'opaque+/=' })
    .mockResolvedValueOnce({ items: [], next: 'last' })
    .mockResolvedValueOnce({ items: [titleRow], next: 'unused' })
  const a = controller.show('A', refusal, context.sessionBinding.capture())
  await tick()
  pending.get('A:200')?.(view('A'))
  await a
  const query = { q: { prefix: 'A' }, limit: 100 }
  expect(list.mock.calls).toEqual([
    [query],
    [{ ...query, cursor: 'opaque+/=' }],
    [{ ...query, cursor: 'last' }],
  ])
  expect(context.sessionTitles.get('A')).toBe(titleRow.title)
  let finish: ((page: TitlePage) => void) | undefined
  list.mockImplementationOnce(
    () =>
      new Promise<TitlePage>((resolve) => {
        finish = resolve
      }),
  )
  const earlier = controller.loadEarlier()
  await tick()
  context.sessionBinding.begin()
  const b = controller.show('B', refusal, context.sessionBinding.capture())
  await tick()
  pending.get('B:200')?.(view('B'))
  await b
  finish?.({ items: [], next: 'obsolete' })
  pending.get('A:400')?.(view('A'))
  await earlier
  expect(list).not.toHaveBeenCalledWith({ ...query, cursor: 'obsolete' })
  expect(context.sessionTitles.get('A')).toBe(titleRow.title)
  expect(context.readOnly?.id).toBe('B')
  expect(context.projection).toEqual({ sessionId: 'B' })
  expect(context.clientModules.session.getSnapshot()).toBe('B')
  expect(context.clientModules.session.readiness.getSnapshot()).toMatchObject({
    status: 'history-only',
    sessionId: 'B',
  })
})

it.each([
  ['one', 'one'],
  ['one', 'two', 'one'],
])('rejects a repeated session cursor (%s → %s)', async (...cursors) => {
  const {
    context: { client },
  } = setup(false)
  for (const next of cursors) client.session.list.mockResolvedValueOnce({ items: [], next })
  await expect(lookupSession(client as never, 'A')).rejects.toThrow(/cursor/i)
})

it.each(['current', 'changed'])(
  'discards a denied exact read only after a switch (%s)',
  async (selection) => {
    const {
      context: { client, sessionBinding },
    } = setup()
    const epoch = sessionBinding.capture()
    const denied = new Error('Forbidden')
    client.session.list.mockImplementationOnce(async () => {
      if (selection === 'changed') sessionBinding.begin('B')
      throw denied
    })
    const read = lookupSession(client as never, 'A', () => sessionBinding.isCurrent(epoch))
    if (selection === 'changed') await expect(read).resolves.toBeUndefined()
    else await expect(read).rejects.toBe(denied)
    expect(client.session.list.mock.calls).toEqual([[{ q: { exactSessionId: 'A' }, limit: 1 }]])
  },
)

it.each([refusal, isolationRefusal])(
  'does not let a late response resurrect read-only state after the selection was cleared (%j)',
  async (error) => {
    const { context, controller, pending } = setup()
    const a = controller.show('A', error, context.sessionBinding.capture())
    await tick()
    context.sessionBinding.begin()
    controller.clear()
    pending.get('A:200')?.(view('A'))
    await a
    expect(context.readOnly).toBeUndefined()
    expect(context.projection).toBeUndefined()
  },
)

it.each(['found', 'near match', 'legacy miss', 'handshake denied', 'read denied'])(
  'shows isolation-refused history independently of title lookup (%s)',
  async (result) => {
    const legacy = result === 'legacy miss'
    const { context, controller, pending } = setup(!legacy)
    const {
      initialize,
      session: { list },
    } = context.client
    context.sessionTitles.set('A', 'Cached renamed title')
    if (result === 'handshake denied') initialize.mockRejectedValue(new Error('Forbidden'))
    if (result === 'read denied') list.mockRejectedValue(new Error('Metadata unavailable'))
    if (result === 'near match' || legacy) list.mockResolvedValue({ items: [similar] })
    const shown = controller.show(
      'A',
      {
        data: {
          ...isolationRefusal.data,
          actions: ['upgrade', 'repin'],
          localized: { en: 'unsafe', 'zh-CN': 'unsafe' },
        },
      },
      context.sessionBinding.capture(),
    )
    await tick()
    pending.get('A:200')?.(view('A'))
    expect(await shown).toBe(true)
    expect(context.readOnly).toEqual({ id: 'A', maxNodes: 200, hasEarlier: true })
    expect(context.projection).toEqual({ sessionId: 'A' })
    const query = legacy ? { q: { prefix: 'A' }, limit: 100 } : { q: { exactSessionId: 'A' }, limit: 1 }
    expect(list.mock.calls).toEqual(result === 'handshake denied' ? [] : [[query]])
    expect(context.sessionTitles.get('A')).toBe(result === 'found' ? titleRow.title : 'Cached renamed title')
    const notice = vi.mocked(appReadOnly.show).mock.lastCall?.[0]
    expect(notice?.actions.map((action) => action.id)).toEqual(['new'])
    expect(notice?.message.en).toMatch(/read/i)
    expect(notice?.message['zh-CN']).toContain('查看')
    const earlier = controller.loadEarlier()
    await tick()
    pending.get('A:400')?.(view('A', false))
    await earlier
    expect(context.readOnly).toEqual({ id: 'A', maxNodes: 400, hasEarlier: false })
    expect(context.windowAtStart).toBe(true)
  },
)

it.each([
  { data: { code: 'E_SANDBOX_WORKSPACE', reason: 'probe-failed' } },
  { data: { code: 'E_SANDBOX_WORKSPACE' } },
  { data: { code: 'E_FORBIDDEN', reason: 'session-execution-record-invalid' } },
])('does not treat unrelated refusals as readable history (%j)', async (error) => {
  const { context, controller, pending } = setup()
  expect(await controller.show('A', error, context.sessionBinding.capture())).toBe(false)
  expect(pending.size).toBe(0)
  expect(context.readOnly).toBeUndefined()
})

it.each(['current', 'changed', 'cleared'])(
  'offers recovery for unreadable history only while the request is current (%s)',
  async (selection) => {
    const { context, controller } = setup()
    context.client.session.view = async () => {
      throw new Error('unreadable history')
    }
    const shown = controller.show('A', isolationRefusal, context.sessionBinding.capture())
    if (selection === 'changed') context.sessionBinding.begin()
    if (selection === 'cleared') controller.clear()
    expect(await shown).toBe(selection !== 'current')
    expect(context.readOnly).toBeUndefined()
    expect(context.projection).toBeUndefined()
  },
)

it('states which rows a truncated record shows', async () => {
  const { context, controller, pending } = setup()
  const shown = controller.show('A', refusal, context.sessionBinding.capture())
  await tick()
  pending.get('A:200')?.(view('A', true, { fromSeq: 901, throughSeq: 1500 }))
  await shown
  expect(vi.mocked(appReadOnly.show).mock.lastCall?.[0].sessionId).toBe('A')
  expect(vi.mocked(appReadOnly.show).mock.lastCall?.[0].message.en).not.toContain('Session: A.')
  expect(appReadOnly.show).toHaveBeenLastCalledWith(
    expect.objectContaining({ scan: expect.objectContaining({ fromSeq: 901, throughSeq: 1500 }) }),
  )
})

it.each(['shared', 'different id', 'renamed', 'refreshed', 'missing'])(
  'uses only current metadata for the preview and reads refused history afresh (%s)',
  async (result) => {
    const { context, controller, pending } = setup()
    const epoch = context.sessionBinding.capture()
    const row = result === 'different id' ? similar : result === 'missing' ? undefined : titleRow
    const preview = controller.preview('A', epoch, { row: Promise.resolve(row) })
    if (result === 'renamed') context.sessionTitles.set('A', 'Renamed while opening')
    if (result === 'refreshed') context.sessionRows = [{ ...titleRow, title: 'Updated listing' }]
    pending.get('A:50')?.(view('A'))
    await preview
    expect(context.readOnly?.id).toBe('A')
    expect(context.client.session.list.mock.calls).toEqual([])
    const titles: Record<string, string> = {
      shared: titleRow.title,
      renamed: 'Renamed while opening',
      refreshed: 'Updated listing',
    }
    expect(context.sessionTitles.get('A')).toBe(titles[result])
    controller.clear()
    const shown = controller.show('A', refusal, epoch)
    pending.get('A:200')?.(view('A'))
    expect(await shown).toBe(true)
    expect(context.client.session.list.mock.calls).toEqual([[{ q: { exactSessionId: 'A' }, limit: 1 }]])
    expect(context.sessionTitles.get('A')).toBe(titleRow.title)
  },
)

it('shows an unverified preview without a notice and ignores one that finishes after the formal projection', async () => {
  const { context, controller, pending } = setup()
  vi.mocked(appReadOnly.show).mockClear()
  const preview = controller.preview('A', context.sessionBinding.capture())
  await tick()
  pending.get('A:50')?.(view('A'))
  await preview
  expect(context.readOnly?.id).toBe('A')
  expect(appReadOnly.show).not.toHaveBeenCalled()
  let verified!: (result: { state: string }) => void
  context.client.session.integrity.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        verified = resolve
      }) as never,
  )
  controller.clearPreview()
  controller.verify('A', context.sessionBinding.capture())
  vi.mocked(appReadOnly.clear).mockClear()
  await tick()
  expect(appReadOnly.clear).not.toHaveBeenCalled()
  verified({ state: 'verified' })
  await tick()
  expect(appReadOnly.clear).toHaveBeenCalled()
  const again = controller.preview('A', context.sessionBinding.capture())
  await tick()
  pending.get('A:50')?.(view('A'))
  await again
  context.sessionBinding.attach(context.sessionBinding.capture(), { session: { id: 'A' } as Session })
  context.clientModules.session.setSession('A', 'connecting')
  expect(context.readOnly?.id).toBe('A')
  expect(context.projection).toEqual({ sessionId: 'A' })
  controller.clear()
  expect(context.readOnly).toBeUndefined()
  context.sessionBinding.begin('B')
  const late = controller.preview('B', context.sessionBinding.capture())
  await tick()
  context.sessionBinding.attach(context.sessionBinding.capture(), { session: { id: 'B' } as Session })
  context.clientModules.session.setSession('B', 'connecting')
  pending.get('B:50')?.(view('B'))
  await late
  expect(context.projection).toEqual({ sessionId: 'B' })
  expect(context.readOnly?.id).toBe('B')
  expect(context.clientModules.session.readiness.getSnapshot()).toMatchObject({
    sessionId: 'B',
    status: 'connecting',
  })
  const lateAfterOpening = controller.preview('B', context.sessionBinding.capture(), {
    row: Promise.resolve({ ...titleRow, sessionId: 'B' }),
  })
  await tick()
  controller.clearPreview()
  context.projection = { sessionId: 'live' }
  context.sessionTitles.set('B', 'Live title')
  context.clientModules.session.setReadiness('ready', 'B')
  pending.get('B:50')?.(view('B'))
  await lateAfterOpening
  expect(context.sessionTitles.get('B')).toBe('Live title')
  expect(context.projection).toEqual({ sessionId: 'live' })
  expect(context.readOnly).toBeUndefined()
  expect(context.clientModules.session.readiness.getSnapshot().status).toBe('ready')
  // Even another read for the same id cannot survive a switch away and back.
  const obsolete = controller.preview('B', context.sessionBinding.capture())
  await tick()
  context.sessionBinding.begin('A')
  context.sessionBinding.begin('B')
  pending.get('B:50')?.(view('B'))
  await obsolete
  expect(context.projection).toEqual({ sessionId: 'live' })
})

it.each(['admitted', 'pending', 'superseded'])(
  'uses the current presentation authority when the opening preview reaches its first frame (%s)',
  async (state) => {
    const { context, controller, pending } = setup()
    const scopes: (string | undefined)[] = []
    context.clientModules.reconciler.reconcileNow = async () => {
      scopes.push(context.current?.id)
    }
    let paint: FrameRequestCallback | undefined
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      paint = callback
      return 1
    })
    try {
      const epoch = context.sessionBinding.capture()
      const racing = controller.preview('A', epoch, { row: Promise.resolve(titleRow) })
      pending.get('A:50')?.(view('A'))
      await tick()
      if (state === 'admitted') {
        context.sessionBinding.attach(epoch, { session: { id: 'A' } as Session })
        context.clientModules.session.setSession('A', 'connecting')
      } else if (state === 'superseded') context.sessionBinding.begin('B')
      paint?.(16)
      await racing
      if (state === 'superseded') {
        expect(scopes).toEqual([])
        expect(context.render).not.toHaveBeenCalled()
        return
      }
      expect(scopes).toEqual([state === 'admitted' ? 'A' : undefined])
      expect(context.clientModules.session.readiness.getSnapshot().status).toBe(
        state === 'admitted' ? 'connecting' : 'history-only',
      )
      expect(context.render).toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  },
)

it('keeps reading until the integrity fact settles, without labelling the unverified history', async () => {
  const { context, controller } = setup()
  vi.useFakeTimers()
  try {
    context.client.session.integrity.mockResolvedValueOnce({ state: 'verifying' })
    controller.verify('A', context.sessionBinding.capture())
    await vi.advanceTimersByTimeAsync(0)
    vi.mocked(appReadOnly.clear).mockClear()
    expect(appReadOnly.clear).not.toHaveBeenCalled()
    expect(appReadOnly.show).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(appReadOnly.clear).toHaveBeenCalled()
  } finally {
    controller.clear()
    vi.useRealTimers()
  }
})

it('states a failed verification instead of leaving the history unattested', async () => {
  const { context, controller } = setup()
  context.client.session.integrity.mockResolvedValueOnce({ state: 'failed' })
  controller.verify('A', context.sessionBinding.capture())
  await tick()
  expect(appReadOnly.show).toHaveBeenLastCalledWith({
    verificationFailed: true,
    sessionId: 'A',
    actions: [],
    message: {
      en: 'History verification failed. Session sealed.',
      'zh-CN': '历史校验失败，会话已封存。',
    },
  })
})

it('ignores a verification result that arrives after switching away', async () => {
  const { context, controller } = setup()
  vi.useFakeTimers()
  try {
    let finish!: (value: { state: string }) => void
    context.client.session.integrity.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }) as never,
    )
    controller.verify('A', context.sessionBinding.capture())
    context.sessionBinding.begin('B')
    controller.clear()
    vi.mocked(appReadOnly.clear).mockClear()
    vi.mocked(appReadOnly.show).mockClear()
    finish({ state: 'failed' })
    await vi.advanceTimersByTimeAsync(1000)
    expect(appReadOnly.clear).not.toHaveBeenCalled()
    expect(appReadOnly.show).not.toHaveBeenCalled()
  } finally {
    controller.clear()
    vi.useRealTimers()
  }
})

it.each(['refused', 'preview'])(
  'commits the current profile presentation for a cold %s opening after the startup roster',
  async (mode) => {
    const { context, controller, pending } = setup()
    const ctx = new Context()
    let release!: () => void
    const startup = new Promise<void>((resolve) => {
      release = resolve
    })
    let first = true
    const reconciler = createReconciler({
      ctx,
      source: {
        identity: () => String(context.sessionBinding.generation),
        async list() {
          if (first) {
            first = false
            await startup
          }
          return {
            revision: 'current',
            statuses: [],
            modules: [
              {
                packageId: '@agnes/conversation-ui',
                revision: 'current',
                documentAdmission: { kind: 'release', bindingDigest: 'd'.repeat(64) },
                contentDigest: `sha256-${'c'.repeat(64)}`,
                entryUrl: '/conversation.js',
                styleUrls: [],
                slots: [],
                extIds: [],
              },
            ],
          }
        },
      },
      importer: async () => ({ apply() {} }),
      prepareStyles: async () => ({ activate() {}, dispose() {} }),
    })
    // Use an inert real fiber; this test covers roster selection, not renderer services.
    const mount = ctx.plugin.bind(ctx)
    ctx.plugin = () => mount({ apply() {} })
    context.clientModules.reconciler = reconciler
    try {
      const initial = reconciler.reconcileNow()
      await tick()
      context.sessionBinding.begin()
      release()
      await initial
      expect(reconciler.snapshot().get('@agnes/conversation-ui')?.phase).not.toBe('active')
      const shown =
        mode === 'refused'
          ? controller.show('history', refusal, context.sessionBinding.capture())
          : controller.preview('history', context.sessionBinding.capture())
      await tick()
      pending.get(mode === 'refused' ? 'history:200' : 'history:50')?.(view('history', false))
      const result = await shown
      if (mode === 'refused') expect(result).toBe(true)
      expect(reconciler.snapshot().get('@agnes/conversation-ui')?.phase).toBe('active')
      expect(context.clientModules.session.getSnapshot()).toBe('history')
      expect(context.clientModules.session.readiness.getSnapshot().status).toBe('history-only')
    } finally {
      await ctx.fiber.dispose()
    }
  },
)
