import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createNativeProvider, createRuntimeFor, localMethods } from '@agnes/cua'
import { actionResults, actionSchema, validateOperation } from '@agnes/cua/protocol'
import { wireMethods } from '@agnes/cua-contract/wire'
import { syntheticCall as call, type DeviceFixture, proof, syntheticDesktop } from '@agnes/cua-testkit'
import { Check } from '@sinclair/typebox/value'
import { expect, it } from 'vitest'

const vectors = JSON.parse(
  readFileSync(createRequire(import.meta.url).resolve('@agnes/cua-testkit/vectors/methods.json'), 'utf8'),
) as ['allow' | 'deny', { method: string; params: object }][]
const schema = actionSchema('vision')
it('covers every published method in the shared native corpus', () => {
  expect(wireMethods).toHaveLength(28)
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

async function runtime(profile: (typeof profiles)[number], fixture: DeviceFixture = 'full') {
  const { state, ports, connection: helper, probe } = syntheticDesktop(call, profile, fixture)
  state.facts.allowClipboard = true
  state.facts.readModes.push('vision', 'readPixels', 'publishModel')
  const provider = createNativeProvider(profile.platform, probe.device.capabilities, async () => helper)
  const connection = fixture === 'diagnostics' ? helper : await provider.connect(probe.peer.spec, signal)
  const service = createRuntimeFor({ platform: profile.platform, backends: [profile.backend] })(
    ports,
    connection,
  )
  const prepare = (method: string, params: object = {}) => service.prepare(call, { method, params }, signal)
  async function summary() {
    const ready = await prepare('getCapabilities')
    if (ready.kind !== 'read') throw Error(JSON.stringify(ready))
    const result = await service.invokeOnce(call, proof(ready), signal)
    if (!('methods' in result)) throw Error('missing summary')
    return result
  }
  return { provider, service, summary, prepare, probe, state, helper }
}

it.each(profiles)('intersects declarations, live methods and policy on $platform', async (profile) => {
  const { provider, service, summary, prepare, probe, state } = await runtime(profile)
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
    probe.change({ inputIsolated: true })
    expect(await prepare('click', point)).toMatchObject({ kind: 'deny' })
    expect(await prepare('listWindows', { appHandle: 'app' })).toMatchObject({ kind: 'read' })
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

it.each([
  ['toggleMouse', { ...window, mouseButton: 'left', direction: 'down' }],
  ['mouseMove', point],
  ['click', point],
  ['pressKey', { ...window, key: 'a' }],
  ['sendKeyEvent', { ...window, key: 'a', direction: 'down' }],
  ['drag', { ...window, fromX: 1, fromY: 2, toX: 3, toY: 4, relative: true }],
] as const)('requires a live, separately approved system variant of %s', async (method, params) => {
  const { state, service, prepare, probe, summary } = await runtime(profiles[0])
  try {
    const explicit = { ...params, useSystemInput: true }
    expect((await summary()).systemInput).toBe(false)
    expect(await prepare(method, explicit)).toMatchObject({ kind: 'deny' })
    Object.assign(state.facts, { allowSystemInput: true, maxWay: 'system_input', way: 'system_input' })
    expect(await prepare(method, params)).toMatchObject({ kind: 'deny' })
    const ready = await prepare(method, explicit)
    if (ready.kind !== 'write') throw Error(JSON.stringify(ready))
    expect(ready.approval).toBe('human_once')
    const { decisionId: _, ...unapproved } = proof(ready)
    await expect(service.invokeOnce(call, unapproved, signal)).rejects.toThrow()
    probe.live.systemInput = []
    expect(await prepare(method, explicit)).toMatchObject({ kind: 'deny' })
    Object.assign(state.facts, { way: 'focus' })
    expect(await prepare(method, params)).toMatchObject({ kind: 'write' })
    expect(await prepare(method, { ...params, useSystemInput: false })).toMatchObject({ kind: 'write' })
    expect(state.operations).toEqual([])
  } finally {
    await service.close()
  }
})

it('keeps a broader probe inside the declared methods and variants', async () => {
  const { probe, connection, ports, state } = syntheticDesktop()
  const declaration = {
    ...probe.device.capabilities,
    methods: probe.live.methods.filter((method) => method !== 'invoke'),
    features: ['semanticClick'] as const,
    appLevelAccessibility: false,
    keyboard: ['window'] as const,
    systemInput: [],
  }
  const provider = createNativeProvider('darwin', declaration, async () => connection)
  const conn = await provider.connect(probe.peer.spec, signal)
  const service = createRuntimeFor({ platform: 'darwin', backends: ['macos'] })(ports, conn)
  try {
    const inspection = await provider.inspect(signal)
    expect(inspection).toMatchObject({
      kind: 'execution',
      capabilities: { ...declaration, features: [] },
    })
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
