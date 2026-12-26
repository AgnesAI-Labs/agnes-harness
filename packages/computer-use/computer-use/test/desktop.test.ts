import { createRuntime } from '@agnes/cua'
import { syntheticCall as call, proof, syntheticDesktop } from '@agnes/cua-testkit'
import { checkToolDef, type ProfileManagedInit, type ToolDef } from '@agnes/extension-api'
import { Check } from '@sinclair/typebox/value'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createToolDefinition, main } from '../src/plugin.js'
import { createDesktopGrants, createDesktopHandoffs } from '../src/runtime/index.js'

import { metadata, setup } from './fixtures/desktop.js'

it.each(['darwin', 'win32', 'linux'])('scopes registered read options to %s', (platform) => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }))
  onTestFinished(() => vi.unstubAllGlobals())
  const tools: ToolDef[] = []
  main.apply({
    tools: { register: (tool: ToolDef) => tools.push(tool) },
    profileRuntime: { register: () => ({}) },
  } as never)
  const tool = tools[0]
  if (!tool?.modelParameters) throw Error('Missing Computer Use model parameters')
  expect(tool.description.length).toBeLessThanOrEqual(4096)
  expect(tool.description.includes('nextCursor')).toBe(platform === 'darwin')
  expect(tool.description.includes('coverage.limits')).toBe(platform === 'darwin')
  if (platform === 'darwin') {
    expect(tool.description).toMatch(/maxElements.*5000/)
    expect(tool.description).toMatch(/maxDepth.*50/)
    expect(tool.description).toMatch(/nextCursor.*cursor/)
  }
  for (const params of [{ cursor: 'next' }, { maxElements: 100000, maxDepth: 512 }]) {
    const op = { method: 'getState', params: { appHandle: 'a', windowId: 'w', ...params } }
    expect(Check(tool.parameters, op)).toBe(platform === 'darwin')
    expect(Check(tool.modelParameters, op)).toBe(platform === 'darwin')
  }
})

it('registers one ordinary tool and one managed resource, with no ambient input authority', async () => {
  const names: string[] = []
  main.apply({
    tools: { register: (tool: ToolDef) => names.push(tool.name) },
    profileRuntime: { register: ({ id }: { id: string }) => names.push(id) },
  } as never)
  expect(names).toEqual(['aghdesktop', 'computer_use'])
  for (const view of ['text', 'vision'] as const) {
    const tool = createToolDefinition(view)
    expect(checkToolDef(tool)).toEqual({ ok: true })
    await expect(
      tool.execute({ method: 'listApps', params: {} }, { signal: new AbortController().signal } as never),
    ).rejects.toThrow('NATIVE_INVOCATION_REQUIRED')
  }
})
it('returns native listWindows arrays and refuses legacy payloads', async () => {
  const list = async (reply: unknown) => {
    const op = { method: 'listWindows', params: { appHandle: 'a' } }
    const result = await createToolDefinition('text').execute(op, {
      session: { toolUseId: 'list' },
      signal: new AbortController().signal,
      nativeActionInvocation: {
        invoke: async (_id: string, input: unknown) => {
          expect(input).toEqual(op)
          return reply
        },
      },
    } as never)
    const [block] = result.content
    if (block?.type !== 'text' || result.isError) throw Error('Expected a successful text result')
    return JSON.parse(block.text)
  }
  const row = {
    windowId: 'w',
    appName: 'Editor',
    title: 'Draft',
    bounds: { x: -20.5, y: 30, width: 640, height: 480 },
    isOnScreen: true,
    onCurrentSpace: true,
  }
  expect(await list([])).toEqual([])
  for (const onCurrentSpace of [null, false, true]) {
    const rows = [{ ...row, onCurrentSpace }]
    expect(await list(rows)).toEqual(rows)
  }
  for (const invalid of [
    { v: 1, action: 'list_windows', data: { windows: [row] } },
    [{ ...row, onCurrentSpace: 'unknown' }],
    [{ ...row, bounds: undefined }],
  ])
    await expect(list(invalid)).rejects.toThrow('INVALID_RESULT')
})

it('binds a verified Windows provider to the Windows runtime and keeps Linux out of assembly', async () => {
  const { provider, ports, probe } = syntheticDesktop(call, { platform: 'win32', backend: 'windows' })
  const target = probe.peer.spec
  expect(() => setup({ provider, target: { ...target, platform: 'linux' } })).toThrow('UNSUPPORTED_PLATFORM')
  const { assembly, origin, id } = setup({ provider, ports, target })
  const mounted = assembly.nativeAction(origin)
  if (!mounted) throw Error('Missing native action')
  const signal = AbortSignal.timeout(3000)
  await mounted.lifecycle.open(signal)
  try {
    const read = await mounted.review.prepare(
      id,
      {
        method: 'getState',
        params: { appHandle: 'app', windowId: 'window' },
      },
      signal,
    )
    expect(read.kind).toBe('read')
  } finally {
    expect(await mounted.lifecycle.close('exit')).toEqual({ state: 'settled' })
  }
})

it('allows a fresh open after a failed connection and closes only the live session', async () => {
  const { provider, ports, state } = syntheticDesktop()
  let unavailable = true
  const { assembly, origin } = setup({
    ports,
    provider: {
      platform: provider.platform,
      async connect(spec, signal) {
        if (unavailable) throw Error('NO_DEVICE')
        return provider.connect(spec, signal)
      },
    },
  })
  const mounted = assembly.nativeAction(origin)
  if (!mounted) throw Error('Missing native action')
  const { lifecycle } = mounted
  const signal = AbortSignal.timeout(3000)
  await expect(lifecycle.open(signal)).rejects.toThrow('NO_DEVICE')
  unavailable = false
  await Promise.all([lifecycle.open(signal), lifecycle.open(signal)])
  expect(state.stopped).toBe(false)
  expect(await lifecycle.close('exit')).toEqual({ state: 'settled' })
  expect(state.stopped).toBe(true)
  expect(assembly.nativeAction(origin)).toBeUndefined()
})

it('refuses to open a native provider without verified legacy drain and explicit opt-in', async () => {
  const { origin, assembly } = setup({ cutover: () => undefined })
  await expect(assembly.nativeAction(origin)?.lifecycle.open(new AbortController().signal)).rejects.toThrow(
    'NATIVE_UNAVAILABLE',
  )
})
it.each(['body', 'purpose', 'policy', 'decision', 'authorization'] as const)(
  'rejects a changed %s while reviewing or issuing a text permit',
  async (change) => {
    const { origin, assembly, state, id } = setup()
    const native = assembly.nativeAction(origin)
    if (!native) throw Error('Missing native action')
    const { review, lifecycle } = native
    const signal = new AbortController().signal
    await lifecycle.open(signal)
    try {
      const input = { method: 'typeText', params: { appHandle: 'app', windowId: 'window', text: 'draft' } }
      const pending = review.prepare(id, input, signal)
      if (change === 'body' || change === 'purpose') {
        if (change === 'body') input.params.text = 'changed'
        else input.method = 'paste'
        await expect(pending).rejects.toThrow('STALE_REVIEW')
      } else {
        const ready = await pending
        if (ready.kind !== 'write') throw Error(JSON.stringify(ready))
        const proof = {
          ...ready,
          generation: id.generation,
          attempt: 1 as const,
          intentSeq: '1',
          effectId: 'effect',
          authorizationId: 'grant',
          decisionId: 'human',
        }
        if (change === 'policy') id.policyHash = 'other'
        const issuing = review.issuePermit(id, proof, signal)
        if (change === 'decision') proof.decisionId = 'other'
        if (change === 'authorization') proof.authorizationId = 'other'
        await expect(issuing).rejects.toThrow('STALE_REVIEW')
        await expect(review.issuePermit(id, proof, signal)).rejects.toThrow('STALE_REVIEW')
      }
      expect(state.operations).toEqual([])
    } finally {
      await lifecycle.close('exit')
    }
  },
)
it.each(['success', 'replaced', 'changed args', 'read', 'policy narrowed', 'old host resumed'])(
  'checks the full managed tool path for %s',
  async (scenario) => {
    const { origin, assembly, state, id, publication, cutover } = setup()
    expect(assembly.nativeAction({ ...origin, snapshotId: 'other' })).toBeUndefined()
    const native = assembly.nativeAction(origin)
    if (!native) throw new Error('Expected native action')
    const { review, lifecycle } = native
    const signal = new AbortController().signal
    const input =
      scenario === 'read'
        ? { method: 'getState', params: { appHandle: 'app', windowId: 'window' } }
        : {
            method: 'invoke',
            params: { appHandle: 'app', windowId: 'window', snapshotId: 'obs', elementId: 'submit' },
          }
    await expect(review.prepare(id, input, signal)).rejects.toThrow('STALE_REVIEW')
    await lifecycle.open(signal)
    const prepared = await review.prepare(id, input, signal)
    if (!('reviewId' in prepared)) throw new Error(JSON.stringify(prepared))
    expect(await review.recheck(id, prepared.reviewId, signal)).toEqual(prepared)
    const handle = await review.issuePermit(
      id,
      {
        ...prepared,
        authorizationId: 'allowed',
        decisionId: 'human',
        effectId: 'effect',
        intentSeq: '1',
        attempt: 1,
        generation: id.generation,
      },
      signal,
    )
    const invocation = review.invocation(handle)
    expect(() => review.invocation(handle)).toThrow('STALE_REVIEW')
    if (scenario === 'replaced') publication.epoch++
    if (scenario === 'policy narrowed') Object.assign(cutover, { legacy: ['another-app'] })
    if (scenario === 'old host resumed') Object.assign(cutover.drain, { activeHosts: 1 })
    const args =
      scenario === 'changed args' ? { ...input, params: { ...input.params, windowId: 'other' } } : input
    const execute = () => invocation.invoke(id.toolUseId, args, signal)
    if (scenario === 'success' || scenario === 'read') {
      const result = await execute()
      expect(result).toMatchObject(scenario === 'read' ? { snapshotId: 'obs' } : { dispatched: true })
      expect(JSON.stringify(result)).not.toContain(handle)
      await expect(execute()).rejects.toThrow('STALE_REVIEW')
    } else await expect(execute()).rejects.toThrow('STALE_REVIEW')
    expect(state.operations.length).toBe(scenario === 'success' || scenario === 'read' ? 1 : 0)
    expect(await lifecycle.close('exit')).toEqual({ state: 'settled' })
    expect(assembly.nativeAction(origin)).toBeUndefined()
  },
)

it.each([
  ['persistent', 'app', 'all'],
  ['session', 'app', 'all'],
  ['persistent', 'step', 'ordinary'],
  ['session', 'step', 'ordinary'],
] as const)(
  'binds %s access to %s mode and invalidates prior reviews before draining',
  async (lifetime, permissionMode, operations) => {
    const owner = { ...call, permissionMode }
    const switched = {
      ...owner,
      permissionMode: permissionMode === 'app' ? ('step' as const) : ('app' as const),
    }
    let epoch = 1
    let drained = false
    const signal = new AbortController().signal
    const store = metadata()
    const authority = {
      epoch: () => epoch,
      decide: async () => ({ decisionId: 'decision', lifetime }),
      current: () => true,
      async drain() {
        expect(await grants.readGrant(owner, 'signed-editor', signal)).toMatchObject({
          access: 'missing',
          revision: 2,
        })
        drained = true
      },
    }
    const grants = createDesktopGrants(store, authority)
    const { ports, helper, state, clock } = syntheticDesktop(owner)
    const service = createRuntime({ ...ports, readGrant: grants.readGrant }, helper, undefined, clock.now)
    const input = { method: 'getState', params: { appHandle: 'app', windowId: 'window' } } as const
    const card = await service.prepare(owner, input, signal)
    if (card.kind !== 'access') throw new Error(card.kind)
    expect(card.scope).toMatchObject({ mode: permissionMode, operations })
    await expect(grants.requestAccess(switched, card, signal)).rejects.toThrow('STALE_GRANT')
    expect(card.options).toEqual({ canPersist: true, selected: 'persistent' })
    expect(await grants.requestAccess(owner, card, signal)).toBe(true)
    await expect(grants.requestAccess(owner, card, signal)).rejects.toThrow('STALE_GRANT')
    expect(await service.prepare(owner, input, signal)).toMatchObject({ kind: 'read' })
    const restarted = createDesktopGrants(store, authority)
    const access = (ctx = owner) => restarted.readGrant(ctx, card.identity, signal)
    expect(await access(switched)).toMatchObject({ access: 'missing' })
    expect(await access({ ...owner, session: 'next' })).toMatchObject({
      access: lifetime === 'session' ? 'missing' : 'granted',
    })
    for (const field of ['device', 'desktop', 'profile', 'actor'])
      expect(await access({ ...owner, [field]: 'other' })).toMatchObject({ access: 'missing' })
    await expect(grants.revoke(owner, card.identity, 0)).rejects.toThrow()
    await grants.revoke(owner, card.identity, 1)
    expect(drained).toBe(true)
    state.facts = { ...state.facts, strong: false }
    const weak = await service.prepare(owner, input, signal)
    if (weak.kind !== 'access') throw new Error(weak.kind)
    expect(weak.options).toEqual({ canPersist: false, selected: 'session' })
    expect(await grants.requestAccess(owner, weak, signal)).toBe(lifetime === 'session')
    grants.endSession(owner.session)
    expect(await access()).toMatchObject({ access: 'missing' })
    state.facts = { ...state.facts, strong: true }
    const fresh = await service.prepare(owner, input, signal)
    if (fresh.kind !== 'access') throw new Error(fresh.kind)
    await grants.requestAccess(owner, fresh, signal)
    epoch++
    expect(await access(switched)).toMatchObject({ access: 'missing' })
    epoch++
    expect(await access()).toMatchObject({ access: 'missing' })
    await service.close()
  },
)

it.each(['race', 'expire', 'pause', 'cancel'] as const)(
  'owns and consumes a parked handoff across %s',
  async (scenario) => {
    const store = metadata()
    const { ports, helper, clock } = syntheticDesktop()
    let now = Date.now()
    // Issue and resolve the handoff on the same wall clock even on a slow test worker.
    const wallClock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    onTestFinished(() => {
      wallClock.mockRestore()
    })
    const signal = new AbortController().signal
    Object.assign(
      ports,
      createDesktopHandoffs(store, () => now),
    )
    const service = createRuntime(ports, helper, undefined, clock.now)
    const prepared = await service.prepare(
      call,
      { method: 'handoff', params: { appHandle: 'app', windowId: 'window', reason: 'login' } },
      signal,
    )
    if (prepared.kind !== 'handoff') throw new Error(prepared.kind)
    const result = await service.invokeOnce(call, proof(prepared), signal)
    if (!('handoffId' in result)) throw Error('Expected handoff')
    const id = result.handoffId
    const restored = createDesktopHandoffs(store, () => now)
    await expect(restored.loadHandoff({ ...call, session: 'other' }, id)).rejects.toThrow()
    const claimed: string[] = []
    const resolve = restored.resolver(call, async (h) => {
      claimed.push(h.continuationRef)
    })
    if (scenario === 'expire') now += 900001
    if (scenario === 'pause') await restored.advance(call, id, 1, 0, 'paused')
    if (scenario === 'cancel') await resolve(id, 1, 'cancel', signal)
    const views = await Promise.all([resolve(id, 1, 'continue', signal), resolve(id, 1, 'continue', signal)])
    expect(views[0]).toEqual(views[1])
    expect(views[0]).toEqual({
      revision: 2,
      state: { race: 'resuming', expire: 'expired', pause: 'paused', cancel: 'cancelled' }[scenario],
    })
    expect(claimed).toHaveLength(scenario === 'race' ? 1 : 0)
    if (scenario === 'race')
      expect(await restored.advance(call, id, 2, 0, 'completed')).toMatchObject({
        state: 'completed',
        revision: 3,
      })
    await service.close()
  },
)

it('pins the app approval to the initial operation across independent prepare calls', async () => {
  const { assembly, state, origin, id } = setup({ requestAccess: async () => true })
  const native = assembly.nativeAction(origin)
  if (!native) throw Error('missing native action')
  const controller = new AbortController()
  const { signal } = controller
  const { review, lifecycle } = native
  await lifecycle.open(signal)
  try {
    const grant = state.grant
    state.grant = { access: 'missing', revision: 0 }
    const read = { method: 'getState', params: { appHandle: 'app', windowId: 'window' } }
    const first = await review.prepare(id, read, signal)
    if (first.kind !== 'access') throw Error('expected access')
    expect(await review.requestAccess?.(id, first, signal)).toBe(true)
    state.grant = grant
    const changed = {
      method: 'invoke',
      params: { appHandle: 'app', windowId: 'window', snapshotId: 'obs', elementId: 'submit' },
    }
    await expect(review.prepare({ ...id }, changed, signal)).rejects.toThrow('STALE_REVIEW')
    expect(await review.prepare({ ...id }, read, signal)).toMatchObject({ kind: 'read' })
    expect(state.operations.length).toBe(0)
  } finally {
    controller.abort()
    await lifecycle.close('exit')
  }
})

it('installs cleanup before checking the release and does not revive a failed profile', async () => {
  let start!: (init: ProfileManagedInit) => Promise<unknown>
  let shutdown!: Parameters<ProfileManagedInit['onShutdown']>[0]
  const events: string[] = []
  main.apply({
    profileRuntime: {
      register(def: { start: typeof start }) {
        start = def.start
      },
    },
    tools: { register: vi.fn() },
  } as never)
  const init = {
    signal: new AbortController().signal,
    onShutdown(handler: typeof shutdown) {
      events.push('hook')
      shutdown = handler
    },
    assertCurrent() {
      events.push('current')
    },
    ready() {
      events.push('ready')
    },
    get nativeActionLifecycle() {
      events.push('release')
      return {
        async open() {
          events.push('open')
          throw Error('failed')
        },
        async close() {
          events.push('close')
          return { state: 'settled' }
        },
      }
    },
  } as unknown as ProfileManagedInit
  await expect(start(init)).rejects.toThrow('failed')
  await shutdown('exit')
  expect(events).toEqual(['hook', 'release', 'current', 'open', 'close'])
})

it('uses only the current profile service and a live one-shot invocation', async () => {
  let tool!: ToolDef
  type Resource = { status(): unknown }
  type Init = Pick<
    ProfileManagedInit,
    'signal' | 'assertCurrent' | 'ready' | 'onShutdown' | 'nativeActionLifecycle'
  >
  let start!: (init: Init) => Promise<Resource>
  let current: Resource | undefined
  let shutdown!: Parameters<ProfileManagedInit['onShutdown']>[0]
  let closes = 0
  const controller = new AbortController()
  const events: string[] = []
  main.apply({
    tools: {
      register: (value: ToolDef) => {
        tool = value
      },
    },
    profileRuntime: {
      register(def: { start: typeof start }) {
        start = def.start
        return {
          async get() {
            if (!current) throw new Error('not running')
            return current
          },
        }
      },
    },
  } as never)
  const init = {
    signal: controller.signal,
    assertCurrent() {
      controller.signal.throwIfAborted()
    },
    ready() {
      events.push('ready')
    },
    onShutdown(stop: typeof shutdown) {
      shutdown = stop
      events.push('hook')
    },
    nativeActionLifecycle: {
      async open() {
        events.push('open')
      },
      snapshot: () => ({ enabled: true }),
      async close() {
        closes++
        return { state: 'settled' as const }
      },
    },
  } satisfies Init
  let dispatched = 0
  const invoke = () =>
    tool.execute({ method: 'listApps', params: {} }, {
      session: { toolUseId: 'call' },
      signal: new AbortController().signal,
      nativeActionInvocation: {
        async invoke() {
          dispatched++
          return []
        },
      },
    } as never)
  await expect(invoke()).rejects.toThrow('not running')
  current = await start(init)
  expect(events).toEqual(['hook', 'open', 'ready'])
  expect(current.status()).toEqual({ enabled: true })
  expect((await invoke()).isError).toBe(false)
  await shutdown('disable')
  await expect(invoke()).rejects.toThrow()
  await shutdown('exit')
  expect(closes).toBe(1)
  expect(dispatched).toBe(1)
  const { nativeActionLifecycle: _lifecycle, ...withoutLifecycle } = init
  await expect(start(withoutLifecycle)).rejects.toThrow('NATIVE_LIFECYCLE_REQUIRED')
  current = await start(init)
  await invoke()
  expect(dispatched).toBe(2)
  const pending = Promise.withResolvers<never[]>()
  const entered = Promise.withResolvers<void>()
  const late = tool.execute({ method: 'listApps', params: {} }, {
    session: { toolUseId: 'late' },
    signal: new AbortController().signal,
    nativeActionInvocation: {
      invoke() {
        entered.resolve()
        return pending.promise
      },
    },
  } as never)
  await entered.promise
  controller.abort()
  pending.resolve([])
  await expect(late).rejects.toMatchObject({ name: 'AbortError' })
  await expect(invoke()).rejects.toThrow()
  await shutdown('exit')
  expect(closes).toBe(2)
})
