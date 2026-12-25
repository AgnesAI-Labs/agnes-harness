import { randomUUID } from 'node:crypto'
import { createNativeProvider } from '@agnes/cua'
import { syntheticCall, syntheticDesktop } from '@agnes/cua-testkit'
import { windowsCapabilities } from '@agnes/cua-windows'
import type { JsonValue } from '@agnes/protocol'
import { expect, it } from 'vitest'
import type { DesktopPlatform } from '../src/runtime/platform.js'
import { createDesktopMount } from '../src/runtime/session.js'
import { setup } from './fixtures/desktop.js'

const platforms = [
  { platform: 'darwin', backend: 'macos' },
  { platform: 'win32', backend: 'windows' },
] as const

function mount(profile: (typeof platforms)[number]) {
  const { origin, id } = setup()
  const primary = syntheticDesktop(syntheticCall, profile)
  const live = {
    resources: 0,
    interactive: true,
    diagnostics: false,
    screen: true,
    confirmations: 0,
    inspections: 0,
    signingProbes: 0,
    stale: false,
    rev: 1,
    beforePermit: async () => {},
    afterPermit: async () => {},
  }
  const unsupported = (): never => {
    throw Error('Unexpected interaction')
  }
  const platform: DesktopPlatform = {
    platform: profile.platform,
    afterHandoff: () => true,
    async acquire({ options, id: call }) {
      const { probe, connection } =
        call.session === id.session
          ? primary
          : syntheticDesktop({ ...syntheticCall, session: call.session }, profile)
      live.resources++
      return {
        target: probe.peer.spec,
        epoch: 0,
        capabilities: live.diagnostics ? windowsCapabilities : probe.device.capabilities,
        approval: options.candidate
          ? {
              mode: 'step',
              current: () => true,
              preflight: async () => {},
              grantRevision: () => live.rev,
              clipboard: () => false,
              launch: unsupported,
              async confirm() {
                live.confirmations++
                return false
              },
              handoffViewer: unsupported,
              releasePresenter: unsupported,
            }
          : undefined,
        inspect: () => {
          live.inspections++
          return {
            capabilities: probe.live,
            ready: true,
            permissions: { accessibility: true, screenRecording: live.screen },
            sessionLocked: false,
            inputIsolated: false,
            ...(profile.platform === 'win32' && {
              windows: { integrity: true, interactiveDesktop: live.interactive },
            }),
          }
        },
        catalog: async () => [
          {
            name: 'Editor',
            bundle: 'example.editor',
            identity: 'a'.repeat(64),
            binding: 'b'.repeat(64),
            running: true,
            strong: true,
          },
        ],
        provider(authority) {
          return createNativeProvider(profile.platform, probe.device.capabilities, async () => ({
            ...connection,
            async operate(lease, signed, abort) {
              // Signing and the transport both check the same lease, without
              // starting a fresh desktop status process inside either check.
              const before = live.inspections
              if (!authority.consumeMethod(lease, signed)) throw Error('STALE_REVIEW')
              if (!authority.grantCurrent(lease, signed.grantRevision)) throw Error('STALE_REVIEW')
              live.signingProbes += live.inspections - before
              const result = await connection.operate(lease, signed, abort)
              if (live.stale) live.rev++
              return result
            },
          }))
        },
        history: () => ({
          current: () => undefined,
          record: unsupported,
          reserve: unsupported,
          settle() {},
          close() {},
        }),
        feedback: () => ({ begin: async () => {}, end() {} }),
        handoffs: unsupported,
        control: unsupported,
        release() {
          live.resources--
        },
      }
    },
  }
  const row = createDesktopMount('test', platform)(origin, { integrity: 'trusted', current: () => true })
  if (!row) throw Error('missing mount')
  const { review, lifecycle } = row
  const signal = AbortSignal.timeout(5000)
  async function run(method: string, params: Record<string, JsonValue>, session = id.session) {
    const input = { method, params }
    const call = {
      ...id,
      session,
      toolUseId: randomUUID(),
      generation: review.generation,
      imageInput: method === 'screenshot' || id.imageInput,
    }
    const ready = await review.prepare(call, input, signal, { seq: 1, text: 'Inspect Editor' })
    if (!('reviewId' in ready)) return ready
    if (method === 'getApp') await live.beforePermit()
    const permit = await review.issuePermit(
      call,
      {
        ...ready,
        generation: call.generation,
        attempt: 1,
        authorizationId: randomUUID(),
        effectId: randomUUID(),
        intentSeq: '1',
        decisionId: randomUUID(),
      },
      signal,
    )
    if (method === 'getApp') await live.afterPermit()
    return review.invocation(permit).invoke(call.toolUseId, input, signal)
  }
  async function discover(session = id.session) {
    const apps = await run('listApps', {}, session)
    const first = Array.isArray(apps) ? apps[0] : undefined
    if (!first || typeof first !== 'object' || !('id' in first) || typeof first.id !== 'string')
      throw Error('missing discovery')
    return first.id
  }
  return { lifecycle, run, discover, signal, state: primary.state, live }
}

it.each(platforms)('binds discovery, target scope and one native lease on $platform', async (profile) => {
  const { lifecycle, run, discover, signal, state, live } = mount(profile)
  await lifecycle.open(signal)
  try {
    expect(await run('getCapabilities', {})).toMatchObject({ platform: profile.platform })
    const selector = await discover()
    expect(state.opens).toBe(0)
    expect(live.resources).toBe(0)
    expect(await run('getApp', { selector }, 'other')).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    expect(await run('getApp', { selector })).toMatchObject({ appHandle: 'app' })
    const app = { appHandle: 'app' }
    const window = { ...app, windowId: 'window' }
    expect(await run('getState', window)).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    const rows = [
      {
        windowId: window.windowId,
        title: 'Test',
        appName: 'Editor',
        isOnScreen: true,
        onCurrentSpace: true,
        bounds: { x: 1, y: 1, width: 20, height: 20 },
      },
    ]
    state.result = rows
    live.screen = false
    expect(await run('listWindows', app)).toEqual(rows)
    expect(await run('screenshot', window)).toMatchObject({ kind: 'deny', code: 'PERMISSION_REQUIRED' })
    expect(live.confirmations).toBe(0)
    expect(live.signingProbes).toBe(0)
    state.result = undefined
    expect(await run('getState', window)).toMatchObject({ snapshotId: 'obs' })
    expect(await run('invoke', { ...window, snapshotId: 'obs', elementId: 'button' })).toMatchObject({
      dispatched: true,
    })
    expect(state.opens).toBe(1)
    expect(state.operations.map((op) => op.method)).toEqual(['getApp', 'listWindows', 'getState', 'invoke'])
  } finally {
    await lifecycle.close('exit')
  }
  expect(state.stopped).toBe(true)
  expect(live.resources).toBe(0)
})

it('keeps the shipped Windows diagnostics declaration and an untrusted desktop out of execution', async () => {
  const { lifecycle, run, discover, signal, state, live } = mount(platforms[1])
  await lifecycle.open(signal)
  try {
    live.diagnostics = true
    expect(await run('listApps', {})).toMatchObject({ kind: 'deny', code: 'DEVICE_UNAVAILABLE' })
    live.diagnostics = false
    const selector = await discover()
    live.interactive = false
    expect(await run('getApp', { selector })).toMatchObject({ kind: 'deny', code: 'DEVICE_UNAVAILABLE' })
    expect(state.opens).toBe(0)
    expect(state.operations).toEqual([])
    expect(live.resources).toBe(0)
  } finally {
    await lifecycle.close('exit')
  }
})

it.each(platforms)('never publishes a late target after revocation on $platform', async (profile) => {
  const { lifecycle, run, discover, signal, state, live } = mount(profile)
  await lifecycle.open(signal)
  try {
    const other = await discover('other')
    live.stale = true
    await expect(run('getApp', { selector: other }, 'other')).rejects.toThrow()
    expect(live.resources).toBe(0)
    live.stale = false
    expect(await run('listWindows', { appHandle: 'app' }, 'other')).toMatchObject({
      kind: 'deny',
      code: 'STALE_TARGET',
    })
    const selector = await discover()
    expect(await run('getApp', { selector })).toMatchObject({ appHandle: 'app' })
    state.result = [
      {
        windowId: 'late',
        title: 'Late',
        appName: 'Editor',
        isOnScreen: true,
        onCurrentSpace: true,
        bounds: { x: 1, y: 1, width: 20, height: 20 },
      },
    ]
    live.stale = true
    await expect(run('listWindows', { appHandle: 'app' })).rejects.toThrow()
    live.stale = false
    expect(await run('getState', { appHandle: 'app', windowId: 'late' })).toMatchObject({
      kind: 'deny',
      code: 'STALE_TARGET',
    })
    expect(state.operations.map((op) => op.method)).toEqual(['getApp', 'listWindows'])
  } finally {
    await lifecycle.close('exit')
  }
  expect(live.resources).toBe(0)
})

it.each(platforms)('keeps a newer selection after a stale permit on $platform', async (profile) => {
  const { lifecycle, run, discover, signal, state, live } = mount(profile)
  await lifecycle.open(signal)
  let resume!: () => void
  const paused = new Promise<void>((resolve) => {
    resume = resolve
  })
  try {
    const selector = await discover()
    let notify!: () => void
    const prepared = new Promise<void>((resolve) => {
      notify = resolve
    })
    live.beforePermit = async () => {
      notify()
      await paused
    }
    const older = run('getApp', { selector })
    await prepared
    live.beforePermit = async () => {
      resume()
      await expect(older).rejects.toThrow('STALE_REVIEW')
    }
    expect(await run('getApp', { selector })).toMatchObject({ appHandle: 'app' })
    expect(state.operations.map((op) => op.method)).toEqual(['getApp'])
  } finally {
    resume()
    await lifecycle.close('exit')
  }
  expect(live.resources).toBe(0)
})

for (const phase of ['beforePermit', 'afterPermit'] as const) {
  it.each(platforms)(`releases only unbound selections at ${phase} on $platform`, async (profile) => {
    const { lifecycle, run, discover, signal, state, live } = mount(profile)
    await lifecycle.open(signal)
    try {
      const selector = await discover()
      const app = { appHandle: 'app' }
      expect(await run('getApp', { selector })).toMatchObject(app)
      const other = await discover('other')
      live[phase] = async () => {
        live.rev++
      }
      await expect(run('getApp', { selector: other }, 'other')).rejects.toThrow('STALE_REVIEW')
      expect(live.resources).toBe(1)
      await expect(run('getApp', { selector })).rejects.toThrow('STALE_REVIEW')
      expect(await run('listWindows', app)).toEqual([])
      expect(live.resources).toBe(1)
      live[phase] = async () => {}
      expect(state.opens).toBe(1)
      expect(await run('getApp', { selector: other }, 'other')).toMatchObject(app)
      expect(live.resources).toBe(2)
    } finally {
      await lifecycle.close('exit')
    }
    expect(live.resources).toBe(0)
  })
}
