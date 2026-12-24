import { macDevelopmentDial } from '@agnes/cua-macos'
import { syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it, vi } from 'vitest'
import { macNativeAction } from '../src/runtime/mac-row.js'
import { setup } from './fixtures/desktop.js'
import { mockMacConnection } from './fixtures/mac-connection.js'

vi.mock('@agnes/cua-macos', async (load) => ({
  ...(await load<typeof import('@agnes/cua-macos')>()),
  macDevelopmentDial: vi.fn(),
}))
const fake = vi.hoisted(() => ({ epoch: 0, screen: false, release: vi.fn() }))
function inspectMac() {
  return { locked: false, screen: fake.screen, accessibility: true, helperBuild: 'fixture' }
}
vi.mock('../src/runtime/mac-device.js', () => ({
  acquireMacDevice: async () => ({
    verified: {
      helperBuild: 'fixture',
      manifestDigest: 'a'.repeat(64),
      desktopControl: { instance: '1.2.3.4', controlEpoch: fake.epoch },
    },
    inspect: inspectMac,
    release: fake.release,
  }),
}))
vi.mock('../src/runtime/mac-install.js', () => ({ macArchitecture: () => 'arm64' }))

it('reviews a global summary without pairing, selecting an app, launching or reusing its permit', async () => {
  const { origin, id } = setup()
  const mount = macNativeAction(
    { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '', channel: 'release' },
    'local-dev',
    '/unused',
  )
  const row = mount(origin, { integrity: 'trusted', current: () => true })
  if (!row) throw Error('Missing row')
  const { lifecycle, review } = row
  const call = { ...id, generation: review.generation }
  const signal = AbortSignal.timeout(3000)
  const source = { text: 'inspect', seq: 1 }
  vi.mocked(macDevelopmentDial).mockClear()
  await lifecycle.open(signal)
  try {
    for (const raw of [
      { action: 'capture', mode: 'vision', target: 'w' },
      { action: 'paste', format: 'html' },
    ])
      await expect(review.prepare(call, raw, signal, source)).rejects.toThrow('INVALID_REQUEST')
    const input = { method: 'getCapabilities', params: {} }
    const ready = await review.prepare(call, input, signal, source)
    if (ready.kind !== 'read') throw Error(JSON.stringify(ready))
    expect(lifecycle.snapshot().paired).toBe(false)
    expect(await review.recheck(call, ready.reviewId, signal)).toEqual(ready)
    const handle = await review.issuePermit(
      call,
      {
        ...ready,
        generation: call.generation,
        attempt: 1,
        authorizationId: 'grant',
        effectId: 'effect',
        intentSeq: '1',
      },
      signal,
    )
    const result = await review.invocation(handle).invoke(call.toolUseId, input, signal)

    expect(result).toMatchObject({
      platform: 'darwin',
      sessionLocked: false,
      permissions: { accessibility: true, screenRecording: false },
      systemInput: false,
      browser: false,
    })
    expect(result).not.toHaveProperty('helperBuild')
    expect(result).toMatchObject({ methods: ['getCapabilities', 'getActionSchema'], keyboard: [] })
    expect(() => review.invocation(handle)).toThrow()
    expect(macDevelopmentDial).not.toHaveBeenCalled()
    expect(lifecycle.snapshot()).toMatchObject({ paired: false, cleanup: 'clear' })
  } finally {
    await lifecycle.close('exit')
  }
})
it('publishes only scoped discovery references before app selection', async () => {
  const { applicationCatalog } = await import('../src/runtime/catalog.js')
  const source = {
    name: '备忘录',
    bundle: 'com.apple.Notes',
    alternateName: 'Notes',
    identity: 'a'.repeat(64),
    binding: 'b'.repeat(64),
    running: false,
    strong: true,
  }
  const running = {
    ...source,
    name: 'Notes Plus',
    bundle: 'org.notes',
    alternateName: 'Another',
    binding: 'c'.repeat(64),
    running: true,
  }
  let now = 0
  const first = applicationCatalog(() => now)
  const second = applicationCatalog(() => now)
  const apps = first.apps([source, running], 'notes')
  expect(apps.map((x) => x.displayName)).toEqual(['备忘录', 'Notes Plus'])
  expect(Object.keys(apps[0]!).sort()).toEqual(['displayName', 'id', 'identity', 'isRunning'])
  expect(first.apps([source, running], null).map((x) => x.displayName)).toEqual(['Notes Plus'])
  expect(first.apps([source], 'missing')).toEqual([])
  const app = apps[0]!.id
  expect(second.resolve(app)).toBeUndefined()
  expect(first.resolve(app)?.binding).toBe(source.binding)
  expect(first.apps([source], source.bundle)[0]?.id).toBe(app)
  expect(() =>
    first.apps(
      Array.from({ length: 21 }, (_, i) => ({ ...source, binding: i.toString(16).padStart(64, '0') })),
      'notes',
    ),
  ).toThrow('AMBIGUOUS_APP')
  now = 120001
  expect(first.resolve(app)).toBeUndefined()
})

it('binds a debug chat to the isolated sample without a Desktop grant or a second picker', async () => {
  const { origin, id } = setup()
  fake.screen = true
  const seen: string[] = []
  let supportsWindows = true
  vi.mocked(macDevelopmentDial).mockImplementation((install, target) => async (spec) => {
    expect(target?.kind).toBe('sample')
    const { helper, probe } = syntheticDesktop()
    const transport: typeof helper = {
      ...helper,
      async operate(lease, call, signal) {
        expect(install.consumeMethod(lease, call)).toBe(true)
        const op = JSON.parse(call.request)
        seen.push(op.method)
        if (op.method === 'getApp') expect(op.params.selector).toBe('selected')
        return helper.operate(lease, call, signal)
      },
    }
    const connection = mockMacConnection(spec, transport, probe.peer.connection, inspectMac)
    const source = connection.device
    if (!source) throw Error('missing device')
    const inspect = source.inspect.bind(source)
    source.inspect = async (abort) => {
      const status = await inspect(abort)
      if (supportsWindows || status.kind !== 'execution') return status
      return { ...status, capabilities: { ...status.capabilities, methods: [] } }
    }
    return connection
  })
  const row = macNativeAction(
    { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '' },
    'local-dev',
    '/unused',
  )(origin, { integrity: 'trusted', current: () => true })
  if (!row) throw Error('missing row')
  const { review, lifecycle } = row
  const signal = AbortSignal.timeout(3000)
  const run = async (method: string, params: object) => {
    const input = { method, params }
    const call = { ...id, generation: review.generation, toolUseId: crypto.randomUUID() }
    const ready = await review.prepare(call, input, signal, { seq: 1, text: 'inspect' })
    if (!('reviewId' in ready)) return ready
    if (method === 'getApp') expect(ready).toMatchObject({ approval: 'covered' })
    const key = await review.issuePermit(
      call,
      {
        ...ready,
        generation: call.generation,
        attempt: 1,
        authorizationId: 'auth',
        effectId: 'effect',
        intentSeq: '1',
      },
      signal,
    )
    return review.invocation(key).invoke(call.toolUseId, input, signal)
  }
  await lifecycle.open(signal)
  try {
    expect(await run('findApps', { query: 'AGH Computer Use' })).toMatchObject([
      { id: 'selected', isRunning: true },
    ])
    expect(await run('getApp', { selector: 'selected' })).toMatchObject({ appHandle: 'app' })
    expect(await run('listWindows', { appHandle: 'app' })).toEqual([])
    expect(await run('listWindows', { appHandle: 'other' })).toEqual({ kind: 'deny', code: 'STALE_TARGET' })
    // The published row must respect the same live capability probe as a direct assembly.
    supportsWindows = false
    expect(await run('listWindows', { appHandle: 'app' })).toEqual({ kind: 'deny', code: 'UNSUPPORTED' })
    expect(seen).toEqual(['getApp', 'getApp', 'listWindows'])
  } finally {
    await lifecycle.close('exit')
    fake.screen = false
  }
})
