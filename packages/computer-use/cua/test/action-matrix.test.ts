import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createNativeProvider, createRuntimeFor, localMethods, permitsInteraction } from '@agnes/cua'
import {
  actionResults,
  actionRoute,
  actionSchema,
  operationKind,
  Request,
  validateOperation,
} from '@agnes/cua/protocol'
import { wireMethods } from '@agnes/cua-contract/wire'
import { syntheticCall as call, type DeviceFixture, proof, syntheticDesktop } from '@agnes/cua-testkit'
import { Check } from '@sinclair/typebox/value'
import { expect, it } from 'vitest'

const vectors = JSON.parse(
  readFileSync(createRequire(import.meta.url).resolve('@agnes/cua-testkit/vectors/methods.json'), 'utf8'),
) as ['allow' | 'deny', { method: string; params: object }][]
const schema = actionSchema('vision')
it('covers every published method in the shared native corpus', () => {
  const methods = Request.anyOf.map((branch) => branch.properties.method.const)
  expect(methods.filter((m) => actionRoute(m) === 'catalog')).toEqual(['listApps', 'findApps'])
  expect(methods.filter((m) => actionRoute(m) === 'summary')).toEqual(['getCapabilities'])
  expect(methods.filter((m) => actionRoute(m) === 'selection')).toEqual(['getApp'])
  expect(operationKind('getApp')).toBe('write')
  expect(methods.filter((m) => actionRoute(m) === 'schema')).toEqual(['getActionSchema'])
  expect(methods.filter((m) => actionRoute(m) === 'handoff')).toEqual(['handoff'])
  expect(new Set(localMethods)).toEqual(new Set(['listApps', 'findApps', 'getCapabilities', 'handoff']))
  expect(new Set(wireMethods)).toEqual(
    new Set(methods.filter((m) => !localMethods.some((local) => local === m))),
  )
  expect(new Set([...wireMethods, ...localMethods])).toEqual(new Set(Object.keys(actionResults)))
  expect(new Set(vectors.filter(([v]) => v === 'allow').map(([, op]) => op.method))).toEqual(
    new Set(Object.keys(actionResults)),
  )
})

const signal = new AbortController().signal
const window = { appHandle: 'app', windowId: 'window' }
const point = { ...window, x: 2, y: 3, relative: true }
const profiles = [
  { platform: 'darwin', backend: 'macos' },
  { platform: 'win32', backend: 'windows' },
] as const

async function runtime(profile: (typeof profiles)[number], fixture: DeviceFixture = 'full', owner = call) {
  const { state, ports, connection: helper, probe } = syntheticDesktop(owner, profile, fixture)
  state.facts.allowClipboard = true
  state.facts.readModes.push('vision', 'readPixels', 'publishModel')
  const provider = createNativeProvider(profile.platform, probe.device.capabilities, async () => helper)
  const connection = fixture === 'diagnostics' ? helper : await provider.connect(probe.peer.spec, signal)
  const service = createRuntimeFor({ platform: profile.platform, backends: [profile.backend] })(
    ports,
    connection,
  )
  const prepare = (method: string, params: object = {}) => service.prepare(owner, { method, params }, signal)
  async function reviewWrite(method: string, params: object) {
    const ready = await prepare(method, params)
    if (ready.kind !== 'write') throw Error(JSON.stringify(ready))
    return ready
  }
  async function dispatchDirected(method: string, params: object) {
    const result =
      method === 'mouseMove'
        ? {
            dispatched: true,
            hoverRoute: profile.platform === 'darwin' ? 'accessibility' : 'window-message',
            systemPointerMoved: false,
          }
        : { dispatched: true }
    state.result = result
    const directed = 'direction' in params ? [params, { ...params, direction: 'up' }] : [params]
    for (const request of directed) {
      const input = { ...request }
      const ready = await reviewWrite(method, input)
      // A caller cannot promote a reviewed directed action by mutating the original.
      Object.assign(input, { useSystemInput: true })
      await expect(service.invokeOnce(owner, proof(ready, owner), signal)).resolves.toEqual(result)
    }
    expect(state.operations).toEqual(directed.map((request) => ({ method, params: request })))
  }
  async function summary() {
    const ready = await prepare('getCapabilities')
    if (ready.kind !== 'read') throw Error(JSON.stringify(ready))
    const result = await service.invokeOnce(owner, proof(ready, owner), signal)
    if (!('methods' in result)) throw Error('missing summary')
    return result
  }
  return { provider, service, summary, prepare, reviewWrite, dispatchDirected, probe, state, helper }
}

it.each(profiles)('intersects declarations, live methods and policy on $platform', async (profile) => {
  const { provider, service, summary, prepare, reviewWrite, probe, state } = await runtime(profile)
  try {
    expect(Object.isFrozen(provider.capabilities.methods)).toBe(true)
    // A native method declaration alone supplies no trusted name rules.
    expect(new Set((await summary()).methods)).toEqual(
      new Set(Object.keys(actionResults).filter((method) => method !== 'getActionSchema')),
    )
    state.facts.admitted = state.facts.admitted.filter((m) => m !== 'activate')
    probe.live.methods = probe.live.methods.filter((m) => m !== 'invoke')
    probe.live.keyboard = ['window']
    probe.live.features = ['backgroundKeyboard']
    probe.live.appLevelAccessibility = false
    const status = await summary()
    expect(status.keyboard).toEqual(['window'])
    expect(status.appLevelAccessibility).toBe(false)
    for (const method of [
      'activate',
      'invoke',
      'listActions',
      'performAction',
      'getActionSchema',
      'toggleMouse',
      'sendKeyEvent',
    ])
      expect(status.methods).not.toContain(method)
    expect(status.methods).toEqual(expect.arrayContaining(['click', 'paste', 'getState', 'pressKey']))
    expect(await prepare('pressKey', { appHandle: 'app', key: 'a' })).toMatchObject({ kind: 'deny' })
    expect(await prepare('pressKey', { ...window, key: 'a' })).toMatchObject({ kind: 'write' })
    const held = { ...window, key: 'shift' }
    expect(await prepare('sendKeyEvent', { ...held, direction: 'down' })).toMatchObject({ kind: 'deny' })
    // A command targets the reported keyboard receiver even when invoke is unavailable.
    const command = { ...window, key: 'n', modifiers: [profile.platform === 'darwin' ? 'command' : 'ctrl'] }
    expect(await prepare('pressKey', command)).toMatchObject({ kind: 'write' })
    expect(await prepare('getState', { ...window, includeMenus: true })).toMatchObject({ kind: 'deny' })
    expect(await prepare('getState', window)).toMatchObject({ kind: 'read' })
    expect(await prepare('click', point)).toMatchObject({ kind: 'deny' })
    Object.assign(state.facts, { way: 'focus' })
    expect(await prepare('click', point)).toMatchObject({ kind: 'write' })
    const scroll = { ...point, deltaLinesX: 0, deltaLinesY: 1 }
    expect(await prepare('scroll', scroll)).toMatchObject({ kind: 'write' })
    Object.assign(state.facts, { allowSystemInput: true, maxWay: 'system_input', way: 'system_input' })
    expect(await prepare('scroll', scroll)).toMatchObject({ kind: 'deny' })
    expect(await prepare('scroll', { ...scroll, useSystemInput: true })).toMatchObject({ kind: 'deny' })
    expect(state.opens).toBe(0)
    Object.assign(state.facts, { allowSystemInput: false, maxWay: 'focus', way: 'focus' })
    const ready = await reviewWrite('scroll', scroll)
    await expect(service.invokeOnce(call, proof(ready), signal)).resolves.toEqual({ dispatched: true })
    // An untracked release must not reach the transport even if the method remains declared.
    const release = await reviewWrite('sendKeyEvent', { ...held, direction: 'up' })
    await expect(service.invokeOnce(call, proof(release), signal)).rejects.toThrow('DENIED')
    expect(state.operations).toEqual([{ method: 'scroll', params: scroll }])
  } finally {
    await service.close()
  }
})

it.each(profiles)('keeps non-pixel variants when capture disappears on $platform', async (profile) => {
  const { service, summary, prepare, probe } = await runtime(profile, 'no-screenshot')
  try {
    const wait = { ...window, after: 'frame', timeoutMs: 5 }
    expect(new Set((await summary()).methods)).toEqual(
      new Set(Object.keys(actionResults).filter((m) => m !== 'screenshot' && m !== 'getActionSchema')),
    )
    expect(await prepare('screenshot', window)).toMatchObject({ kind: 'deny' })
    expect(await prepare('wait', { ...wait, condition: 'pixels' })).toMatchObject({ kind: 'deny' })
    expect(
      await prepare('wait', { ...wait, condition: 'stable', source: 'pixels', quietMs: 1 }),
    ).toMatchObject({ kind: 'deny' })
    expect(await prepare('wait', wait)).toMatchObject({ kind: 'read' })
    expect(await prepare('click', { ...point, relative: false })).toMatchObject({ kind: 'deny' })
    expect(await prepare('click', point)).toMatchObject({ kind: 'write' })
    probe.live.methods.push('screenshot')
    probe.change({ permissions: { accessibility: true, screenRecording: null } })
    expect((await summary()).permissions.screenRecording).toBe(false)
    expect(await prepare('screenshot', window)).toMatchObject({ kind: 'deny' })
    for (const inputIsolated of [null, true]) {
      probe.change({ inputIsolated })
      if (inputIsolated === null) {
        expect(await prepare('getCapabilities')).toEqual({ kind: 'deny', code: 'DESKTOP_UNAVAILABLE' })
      } else {
        expect((await summary()).methods).toEqual([
          'getCapabilities',
          'listApps',
          'findApps',
          'listWindows',
          'getState',
          'listActions',
          'wait',
          'handoff',
        ])
      }
      expect(await prepare('click', point)).toEqual({
        kind: 'deny',
        code: inputIsolated ? 'INPUT_ISOLATED' : 'DESKTOP_UNAVAILABLE',
      })
      expect(await prepare('listWindows', { appHandle: 'app' })).toMatchObject({ kind: 'read' })
    }
    probe.change({ sessionLocked: null })
    expect(await summary()).toMatchObject({ sessionLocked: null, methods: ['getCapabilities'] })
    probe.change({ sessionLocked: true })
    expect(await summary()).toMatchObject({ sessionLocked: true, methods: ['getCapabilities'] })
  } finally {
    await service.close()
  }
})

it('refuses execution and discloses no unverified Windows permissions', async () => {
  const expected = {
    methods: ['getCapabilities'],
    permissions: { accessibility: false, screenRecording: false },
    keyboard: [],
    systemInput: false,
    appLevelAccessibility: false,
  }
  for (const fixture of ['diagnostics', 'full'] as const) {
    const { service, summary, prepare, probe, state, provider } = await runtime(profiles[1], fixture)
    try {
      if (fixture === 'diagnostics') {
        expect(await summary()).toMatchObject({ ...expected, sessionLocked: null })
        expect(await provider.inspect(signal)).toMatchObject({ kind: 'diagnostics' })
        await expect(provider.connect(probe.peer.spec, signal)).rejects.toThrow('UNSUPPORTED')
        expect(state.stopped).toBe(true)
      } else {
        probe.change({ windows: { integrity: null, interactiveDesktop: true } })
        expect(await summary()).toMatchObject(expected)
        probe.change({ windows: { integrity: true, interactiveDesktop: false } })
      }
      if (fixture === 'full') expect(await summary()).toMatchObject(expected)
      expect(await prepare('click', point)).toMatchObject({ kind: 'deny' })
      expect(state.opens).toBe(0)
    } finally {
      await service.close()
    }
  }
})

it.each(profiles)('requires boolean opt-ins for system and clipboard input on $platform', async (profile) => {
  const { state, service, prepare, summary } = await runtime(profile)
  try {
    // Target facts cross a runtime boundary. A text setting must never open C10.
    Object.assign(state.facts, { allowSystemInput: 'false', allowClipboard: 'false', maxWay: 'system_input' })
    const op = { method: 'click', params: { ...point, useSystemInput: true } } as const
    const status = await summary()
    expect(status.systemInput).toBe(false)
    expect(status.methods).not.toContain('paste')
    const paste = { method: 'paste', params: { ...window, text: 'sample' } } as const
    expect(permitsInteraction(paste, state.facts)).toBe(false)
    expect(await prepare(paste.method, paste.params)).toMatchObject({ kind: 'deny' })
    expect(await prepare('click', { ...point, useSystemInput: false })).toMatchObject({ kind: 'deny' })
    Object.assign(state.facts, { way: 'system_input' })
    expect(permitsInteraction(op, state.facts)).toBe(false)
    expect(await prepare(op.method, op.params)).toMatchObject({ kind: 'deny' })
    expect(state.opens).toBe(0)
    expect(state.operations).toEqual([])
  } finally {
    await service.close()
  }
})

const commonSystemCases = [
  ['toggleMouse', { ...window, mouseButton: 'left', direction: 'down' }],
  ['mouseMove', point],
  ['click', point],
  ['pressKey', { ...window, key: 'a' }],
  ['sendKeyEvent', { ...window, key: 'a', direction: 'down' }],
  ['drag', { ...window, fromX: 1, fromY: 2, toX: 3, toY: 4, relative: true }],
] as const

const wheel = ['scroll', { ...point, deltaLinesX: 1, deltaLinesY: -1 }] as const
function systemCasesFor(platform: 'darwin' | 'win32') {
  return platform === 'win32' ? ([...commonSystemCases, wheel] as const) : commonSystemCases
}

it.each(profiles)('checks paging and expanded reads against live evidence on $platform', async (profile) => {
  const { service, prepare, state, probe } = await runtime(profile)
  try {
    const page = { ...window, cursor: 'opaque' }
    const deep = { ...window, maxElements: 100000, maxDepth: 512 }
    for (const params of [page, deep]) {
      expect(await prepare('getState', params)).toMatchObject({
        kind: profile.platform === 'darwin' ? 'read' : 'deny',
      })
    }
    probe.live.features = probe.live.features.filter((f) => f !== 'statePages' && f !== 'expandedState')
    for (const params of [page, deep])
      expect(await prepare('getState', params)).toMatchObject({ kind: 'deny' })
    expect(await prepare('getState', window)).toMatchObject({ kind: 'read' })
    expect(state.opens).toBe(0)
  } finally {
    await service.close()
  }
})

it('keeps Windows wheel routes independent when only the system wheel remains', async () => {
  const { service, state, probe, prepare, summary } = await runtime(profiles[1])
  try {
    probe.live.directedScroll = false
    expect((await summary()).methods).not.toContain('scroll')
    Object.assign(state.facts, { allowSystemInput: true, maxWay: 'system_input', c10: ['pressKey'] })
    expect((await summary()).methods).not.toContain('scroll')
    Object.assign(state.facts, { c10: ['scroll'] })
    expect((await summary()).methods).toContain('scroll')
    expect(await prepare(...wheel)).toMatchObject({ kind: 'deny' })
    expect(await prepare('scroll', { ...wheel[1], useSystemInput: false })).toMatchObject({ kind: 'deny' })
    Object.assign(state.facts, { way: 'system_input' })
    expect(await prepare('scroll', { ...wheel[1], useSystemInput: true })).toMatchObject({ kind: 'write' })
    probe.live.systemInput = []
    Object.assign(state.facts, { way: 'focus' })
    expect((await summary()).methods).not.toContain('scroll')
    expect(state.operations).toEqual([])
  } finally {
    await service.close()
  }
})

it.each(profiles)('refuses system flags on every other method on $platform', async (profile) => {
  const { state, service, prepare } = await runtime(profile)
  try {
    Object.assign(state.facts, { allowSystemInput: true, maxWay: 'system_input', way: 'system_input' })
    const allowed = new Set<string>(systemCasesFor(profile.platform).map(([method]) => method))
    for (const [verdict, { method, params }] of vectors) {
      if (verdict !== 'allow' || allowed.has(method)) continue
      for (const useSystemInput of [true, false])
        expect(await prepare(method, { ...params, useSystemInput }), method).toEqual({
          kind: 'deny',
          code: 'INVALID_REQUEST',
        })
    }
    expect(state.opens).toBe(0)
    expect(state.operations).toEqual([])
  } finally {
    await service.close()
  }
})

for (const profile of profiles) {
  const systemCases = systemCasesFor(profile.platform)
  it.each(systemCases)(`keeps %s directed with C10 off on ${profile.platform}`, async (method, params) => {
    const { state, service, prepare, reviewWrite, dispatchDirected, summary } = await runtime(profile)
    Object.assign(state.facts, { c10: [method] })
    try {
      expect((await summary()).systemInput).toBe(false)
      for (const useSystemInput of [false, true])
        expect(await prepare(method, { ...params, useSystemInput })).toEqual({
          kind: 'deny',
          code: 'INVALID_REQUEST',
        })
      // Even a previously approved request must fail when the switch closes before dispatch.
      Object.assign(state.facts, { allowSystemInput: true, maxWay: 'system_input', way: 'system_input' })
      const explicit = { ...params, useSystemInput: true }
      const ready = await reviewWrite(method, explicit)
      expect(ready.approval).toBe('human_once')
      const { decisionId: _, ...unapproved } = proof(ready)
      await expect(service.invokeOnce(call, unapproved, signal)).rejects.toThrow('STALE_REVIEW')
      const stale = await reviewWrite(method, explicit)
      state.facts.allowSystemInput = false
      await expect(service.invokeOnce(call, proof(stale), signal)).rejects.toThrow('INVALID_REQUEST')
      expect(state.opens).toBe(0)
      expect(state.operations).toEqual([])

      Object.assign(state.facts, { maxWay: 'focus', way: 'background' })
      await dispatchDirected(method, params)
    } finally {
      await service.close()
    }
  })

  it.each(systemCases)(
    `requires a live, separately approved system variant of %s on ${profile.platform}`,
    async (method, params) => {
      const owner = { ...call, permissionMode: 'app' as const }
      const { state, service, prepare, reviewWrite, probe, summary, dispatchDirected } = await runtime(
        profile,
        'full',
        owner,
      )
      try {
        const explicit = { ...params, useSystemInput: true }
        const directed = { ...params, useSystemInput: false }
        Object.assign(state.facts, { c10: [method] })
        const blocked = { kind: 'deny', code: 'BLOCKED' }
        state.facts.allowSystemInput = true
        expect((await summary()).systemInput).toBe(false)
        Object.assign(state.facts, { way: 'system_input' })
        expect(await prepare(method, explicit)).toEqual(blocked)
        Object.assign(state.facts, { maxWay: 'system_input', way: 'focus' })
        expect((await summary()).systemInput).toBe(true)
        expect(await prepare(method, explicit)).toEqual(blocked)
        Object.assign(state.facts, { way: 'system_input' })
        expect(await prepare(method, params)).toEqual(blocked)
        expect(await prepare(method, directed)).toEqual(blocked)
        const invalid = { kind: 'deny', code: 'INVALID_REQUEST' }
        expect(await prepare(method, { ...params, useSystemInput: 'true' })).toEqual(invalid)
        expect(await prepare(method, { ...explicit, permit: 'forged' })).toEqual(invalid)
        expect(
          await service.prepare(owner, { method, params: explicit, decisionId: 'forged' }, signal),
        ).toEqual(invalid)

        const grant = state.grant
        state.grant = { access: 'denied', revision: grant.revision }
        expect(await prepare(method, explicit)).toEqual({ kind: 'deny', code: 'DENIED' })
        state.grant = grant
        const ready = await reviewWrite(method, explicit)
        expect(ready.approval).toBe('human_once')
        const { decisionId: _, ...unapproved } = proof(ready, owner)
        await expect(service.invokeOnce(owner, unapproved, signal)).rejects.toThrow('STALE_REVIEW')
        const stale = await reviewWrite(method, explicit)
        probe.live.systemInput = probe.live.systemInput.filter((m) => m !== method)
        await expect(service.invokeOnce(owner, proof(stale, owner), signal)).rejects.toThrow('UNSUPPORTED')
        expect(await prepare(method, explicit)).toEqual({ kind: 'deny', code: 'UNSUPPORTED' })

        probe.live.systemInput = []
        expect(await prepare(method, explicit)).toEqual({ kind: 'deny', code: 'UNSUPPORTED' })
        Object.assign(state.facts, { way: 'focus' })
        expect(await prepare(method, directed)).toEqual({ kind: 'deny', code: 'UNSUPPORTED' })
        expect((await summary()).systemInput).toBe(false)
        expect(await prepare(method, params)).toMatchObject({ kind: 'write' })
        expect(state.opens).toBe(0)
        expect(state.operations).toEqual([])
        probe.live.systemInput = [method]
        expect((await summary()).systemInput).toBe(true)
        await dispatchDirected(method, directed)
      } finally {
        await service.close()
      }
    },
  )
}

it.each(profiles)('limits a broader probe to declared variants on $platform', async (profile) => {
  const { probe, connection, ports, state } = syntheticDesktop(call, profile)
  const declaration = {
    ...probe.device.capabilities,
    methods: probe.live.methods.filter((method) => method !== 'invoke'),
    features: ['semanticClick'] as const,
    appLevelAccessibility: false,
    keyboard: ['window'] as const,
    systemInput: [],
  }
  const provider = createNativeProvider(profile.platform, declaration, async () => connection)
  const conn = await provider.connect(probe.peer.spec, signal)
  const service = createRuntimeFor({ platform: profile.platform, backends: [profile.backend] })(ports, conn)
  try {
    const inspection = await provider.inspect(signal)
    expect(inspection).toMatchObject({
      kind: 'execution',
      capabilities: { ...declaration, features: [] },
    })
    Object.assign(state.facts, { allowSystemInput: true, maxWay: 'system_input', way: 'system_input' })
    for (const [method, params] of systemCasesFor(profile.platform)) {
      Object.assign(state.facts, { c10: [method] })
      const request = { method, params: { ...params, useSystemInput: true } }
      expect(await service.prepare(call, request, signal)).toEqual({ kind: 'deny', code: 'UNSUPPORTED' })
    }
    expect(state.opens).toBe(0)
    Object.assign(state.facts, { allowSystemInput: false, maxWay: 'focus', way: 'background' })
    state.facts.allowClipboard = true
    const element = { ...window, snapshotId: 'obs', elementId: 'button' }
    for (const op of [
      { method: 'invoke', params: element },
      { method: 'click', params: point },
      { method: 'click', params: { ...element, clickCount: 2 } },
      { method: 'paste', params: { ...window, text: 'sample', format: 'html' } },
    ])
      expect(await service.prepare(call, op, signal)).toMatchObject({ kind: 'deny' })
    probe.live.features.push('semanticClick')
    for (const holdMs of [0, 1])
      expect(
        await service.prepare(call, { method: 'click', params: { ...element, holdMs } }, signal),
      ).toMatchObject({ kind: 'deny' })
    const request = { method: 'click', params: element }
    const ready = await service.prepare(call, request, signal)
    if (ready.kind !== 'write') throw Error(JSON.stringify(ready))
    await expect(service.invokeOnce(call, proof(ready), signal)).resolves.toEqual({ dispatched: true })
    expect(state.operations).toEqual([request])
  } finally {
    await service.close()
  }
})

it.each(profiles)(
  'shares only in-flight inspection and isolates cancellation on $platform',
  async (profile) => {
    const { probe, connection } = syntheticDesktop(call, profile)
    const release = Promise.withResolvers<void>()
    const reads: AbortSignal[] = []
    const inspect = probe.device.inspect
    probe.device.inspect = async (stop) => {
      reads.push(stop)
      await release.promise
      return inspect(stop)
    }
    const provider = createNativeProvider(profile.platform, probe.device.capabilities, async () => connection)
    const bound = await provider.connect(probe.peer.spec, signal)
    try {
      const cancel = new AbortController()
      const cancelled = provider.inspect(cancel.signal)
      if (!bound.device) throw Error('missing bound device')
      const active = bound.device.inspect(signal)
      const other = provider.inspect(signal)
      cancel.abort()
      release.resolve()
      await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
      const [a, b] = await Promise.all([active, other])
      expect(reads).toHaveLength(1)
      expect(reads[0]?.aborted).toBe(false)
      expect(a).toMatchObject({ kind: 'execution', permissions: { accessibility: true } })
      expect(a).toEqual(b)
      expect(a).not.toBe(b)
      probe.change({ permissions: { accessibility: false, screenRecording: false } })
      await expect(provider.inspect(signal)).resolves.toMatchObject({ permissions: { accessibility: false } })
    } finally {
      release.resolve()
      await bound.dispose()
    }
  },
)

it('retires a cancelled probe even when the original reader ignores cancellation', async () => {
  const { probe, connection } = syntheticDesktop()
  const delayed = Promise.withResolvers<void>()
  const read = probe.device.inspect
  const reads: AbortSignal[] = []
  probe.device.inspect = async (stop) => {
    reads.push(stop)
    const status = await read(signal)
    if (reads.length === 1) await delayed.promise
    return status
  }
  const provider = createNativeProvider('darwin', probe.device.capabilities, async () => connection)
  const bound = await provider.connect(probe.peer.spec, signal)
  try {
    const controller = new AbortController()
    const first = provider.inspect(controller.signal)
    controller.abort()
    expect(reads[0]?.aborted).toBe(true)
    probe.change({ sessionLocked: true })
    const next = provider.inspect(signal)
    delayed.resolve()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    await expect(next).resolves.toMatchObject({ sessionLocked: true })
  } finally {
    delayed.resolve()
    await bound.dispose()
  }
})

it('drops late permission results on invalidation even before a reconnection', async () => {
  const { probe, connection } = syntheticDesktop()
  const delayed = Promise.withResolvers<void>()
  const read = probe.device.inspect
  let generation = new AbortController()
  const device = {
    ...probe.device,
    get invalidated() {
      return generation.signal
    },
    async inspect() {
      const current = generation
      const original = await read(signal)
      if (current.signal.aborted) await delayed.promise
      return original
    },
  }
  const provider = createNativeProvider('darwin', device.capabilities, async () => ({
    ...connection,
    device,
  }))
  const bound = await provider.connect(probe.peer.spec, signal)
  try {
    const stale = provider.inspect(signal)
    const previous = generation
    generation = new AbortController()
    probe.change({ sessionLocked: true, capabilityRevision: 2 })
    previous.abort()
    await expect(stale).rejects.toThrow('CONTROL_LOST')
    await expect(provider.inspect(signal)).resolves.toMatchObject({
      sessionLocked: true,
      capabilityRevision: 2,
    })
  } finally {
    delayed.resolve()
    await bound.dispose()
  }
})

it.each(profiles)('does not restore another desktop on a late $platform dial', async (profile) => {
  const original = syntheticDesktop(call, profile)
  const late = syntheticDesktop(call, profile)
  const replacement = syntheticDesktop({ ...call, desktop: 'other' }, profile)
  const delayed = Promise.withResolvers<void>()
  const probe = Promise.withResolvers<void>()
  const read = original.probe.device.inspect
  original.probe.device.inspect = async () => {
    const status = await read(signal)
    await probe.promise
    return status
  }
  const queue = [original, late, replacement]
  const provider = createNativeProvider(profile.platform, original.probe.device.capabilities, async () => {
    const next = queue.shift()
    if (!next) throw Error('Unexpected connection')
    if (next === late) await delayed.promise
    return next.connection
  })
  const first = await provider.connect(original.probe.peer.spec, signal)
  const reading = provider.inspect(signal)
  const stale = provider.connect(late.probe.peer.spec, signal)
  const pending = provider.inspect(signal)
  probe.resolve()
  const current = await provider.connect(replacement.probe.peer.spec, signal)
  delayed.resolve()
  try {
    await Promise.all([
      expect(stale.then((connection) => connection.peer?.connection)).rejects.toThrow('CONTROL_LOST'),
      expect(reading).rejects.toThrow('CONTROL_LOST'),
      expect(pending).resolves.toMatchObject({ kind: 'diagnostics' }),
    ])
    expect(late.state.stopped).toBe(true)
    await expect(provider.inspect(signal)).resolves.toMatchObject({
      connection: replacement.probe.peer.connection,
      spec: { desktop: 'other' },
    })
  } finally {
    await Promise.allSettled([reading, pending, stale.then((connection) => connection.dispose())])
    await first.dispose()
    await current.dispose()
  }
})

it('rejects a foreign launch identity and discards a probe that outlives its connection', async () => {
  const first = syntheticDesktop()
  const second = syntheticDesktop()
  const { spec } = first.probe.peer
  const next = [first.connection, second.connection]
  const provider = createNativeProvider('darwin', first.probe.device.capabilities, async () => {
    const conn = next.shift()
    if (!conn) throw Error('Unexpected connection')
    return conn
  })
  await expect(provider.connect({ ...spec, desktop: 'other' }, signal)).rejects.toThrow('UNVERIFIED_HELPER')
  expect(first.state.stopped).toBe(true)
  const conn = await provider.connect(spec, signal)
  const reading = provider.inspect(signal)
  await conn.dispose()
  await expect(reading).rejects.toThrow('CONTROL_LOST')
  expect(second.state.stopped).toBe(true)
})

it.each(vectors)('checks Swift and TypeBox request parity %s %j', (verdict, op) => {
  if (verdict === 'deny') {
    expect(() => validateOperation(op)).toThrow('INVALID_REQUEST')
    return
  }
  expect(Check(schema, op)).toBe(true)
  expect(validateOperation(op)).toEqual(op)
  expect(() => validateOperation({ ...op, permit: 'untrusted' })).toThrow('INVALID_REQUEST')
  expect(() => validateOperation({ ...op, params: { ...op.params, grantRevision: 1 } })).toThrow(
    'INVALID_REQUEST',
  )
})
