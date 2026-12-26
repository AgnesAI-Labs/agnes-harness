import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { macDevelopmentDial } from '@agnes/cua-macos'
import { readCatalog } from '@agnes/cua-macos/catalog'
import { acquireMacDevice } from '@agnes/cua-macos/device'
import { syntheticDesktop } from '@agnes/cua-testkit'
import type { JsonValue } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { macNativeAction } from '../../../src/platforms/macos/index.js'
import { setup } from '../../fixtures/desktop.js'
import { home } from '../../fixtures/history.js'
import { activeMacPermissions, mockMacConnection } from './fixtures/connection.js'

vi.mock('@agnes/cua-macos', async (load) => ({
  ...(await load<typeof import('@agnes/cua-macos')>()),
  macDevelopmentDial: vi.fn(),
}))
const fake = vi.hoisted(() => ({ epoch: 0, screen: false, release: vi.fn() }))
vi.mock('@agnes/cua-macos/catalog', () => ({ readCatalog: vi.fn() }))
function inspectMac() {
  return { ...activeMacPermissions(), screen: fake.screen, helperBuild: 'fixture' }
}
vi.mock('@agnes/cua-macos/device', () => ({
  acquireMacDevice: vi.fn(async () => ({
    verified: {
      capabilitySet: 'macos-ax-v1',
      app: '/fixture',
      helperBuild: 'fixture',
      manifestDigest: 'a'.repeat(64),
      desktopControl: { instance: '1.2.3.4', controlEpoch: fake.epoch },
    },
    inspect: inspectMac,
    release: fake.release,
  })),
}))
vi.mock('@agnes/cua-macos/install', () => ({ macArchitecture: () => 'arm64' }))

// The Mac provider opens the owner-only POSIX handoff store before dispatch.
const mac = it.skipIf(typeof process.getuid !== 'function')

mac('reviews a global summary without pairing, app selection, launch or permit reuse', async () => {
  const { origin, id } = setup()
  const mount = macNativeAction(
    {
      manifest: '',
      signature: '',
      archive: '',
      publicKey: '',
      contractSha256: '',
      channel: 'release',
      keyId: 'release-1',
      helperBuild: 'fixture',
      teamId: 'AAAAAAAAAA',
      releaseSequence: 1,
      manifestSha256: 'a'.repeat(64),
    },
    'local-dev',
    home(),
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
    expect(lifecycle.snapshot()).toMatchObject({ paired: false })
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
    expect(result).toMatchObject({
      methods: expect.arrayContaining(['getState', 'click', 'pressKey', 'scroll']),
      keyboard: ['app'],
    })
    expect(() => review.invocation(handle)).toThrow()
    expect(macDevelopmentDial).not.toHaveBeenCalled()
    expect(lifecycle.snapshot()).toMatchObject({ paired: false, cleanup: 'clear' })
  } finally {
    await lifecycle.close('exit')
  }
})
mac('passes the reviewed discovery method and original query to the Mac catalog', async () => {
  const { origin, id } = setup()
  const root = home()
  writeFileSync(
    join(root, 'desktop-access.json'),
    JSON.stringify({
      protocol: 4,
      mode: 'step',
      token: 'a'.repeat(64),
      endpoint: { kind: 'macos-unix', address: '/tmp/agh-control-test01/owner.sock' },
    }),
    { mode: 0o600 },
  )
  const row = macNativeAction(
    { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '' },
    'local-dev',
    root,
  )(origin, { integrity: 'trusted', current: () => true })
  if (!row) throw Error('Missing row')
  const { lifecycle, review } = row
  const signal = AbortSignal.timeout(3000)
  fake.screen = true
  const installed = {
    name: 'Reader',
    bundle: 'example.reader',
    identity: 'c'.repeat(64),
    binding: 'd'.repeat(64),
    running: false,
    strong: true,
  }
  vi.mocked(readCatalog).mockImplementation(async (_app, _socket, method) =>
    method === 'findApps' ? [installed] : [],
  )
  await lifecycle.open(signal)
  try {
    for (const query of [undefined, null, '', ' Reader ']) {
      const input =
        query === undefined ? { method: 'listApps', params: {} } : { method: 'findApps', params: { query } }
      const call = { ...id, generation: review.generation, toolUseId: crypto.randomUUID() }
      const ready = await review.prepare(call, input, signal, { seq: 1, text: 'inspect' })
      if (ready.kind !== 'read') throw Error('Expected a catalog read')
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
      expect(result).toMatchObject(query === undefined ? [] : [{ displayName: 'Reader', isRunning: false }])
      expect(vi.mocked(readCatalog).mock.calls.at(-1)?.slice(2)).toEqual([
        input.method,
        expect.any(AbortSignal),
        query,
      ])
    }
    vi.mocked(acquireMacDevice).mockClear()
    vi.mocked(readCatalog).mockClear()
    for (const query of [' \t ', 'x'.repeat(4097)]) {
      const input = { method: 'findApps', params: { query } }
      const call = { ...id, generation: review.generation, toolUseId: crypto.randomUUID() }
      await expect(review.prepare(call, input, signal, { seq: 1, text: 'inspect' })).rejects.toThrow(
        'INVALID_REQUEST',
      )
    }
    expect(acquireMacDevice).not.toHaveBeenCalled()
    expect(readCatalog).not.toHaveBeenCalled()
  } finally {
    await lifecycle.close('exit')
    fake.screen = false
  }
})

mac('binds a debug chat to the isolated sample without a Desktop grant or a second picker', async () => {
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
    home(),
  )(origin, { integrity: 'trusted', current: () => true })
  if (!row) throw Error('missing row')
  const { review, lifecycle } = row
  const signal = AbortSignal.timeout(3000)
  const run = async (method: string, params: Record<string, JsonValue>) => {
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
