import { randomUUID } from 'node:crypto'
import { createNativeProvider } from '@agnes/cua'
import { macActionCatalog } from '@agnes/cua-macos'
import { syntheticCall, syntheticDesktop } from '@agnes/cua-testkit'
import { windowsCapabilities } from '@agnes/cua-windows'
import type { ProfileManagedInit, ToolDef } from '@agnes/extension-api'
import type { JsonValue } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { main } from '../src/plugin.js'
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
  let presses = 0
  const live = {
    resources: 0,
    lost: new Map<string, () => void>(),
    exited: new Map<string, () => void>(),
    interactive: true,
    diagnostics: false,
    screen: true,
    confirmations: 0,
    inspections: 0,
    signingProbes: 0,
    stale: false,
    rev: 1,
    replaced: false,
    preflight: async () => {},
    beforePermit: async () => {},
    afterPermit: async () => {},
  }
  const unsupported = (): never => {
    throw Error('Unexpected interaction')
  }
  const platform: DesktopPlatform = {
    platform: profile.platform,
    ...(profile.platform === 'darwin' && { actionCatalog: macActionCatalog }),
    afterHandoff: () => true,
    async acquire({ options, id: call }) {
      const { state, probe, connection } =
        call.session === id.session && !primary.probe.peer.closed.aborted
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
              preflight: () => live.preflight(),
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
        async catalog(op) {
          const editor = {
            name: 'Editor',
            bundle: 'example.editor',
            identity: (live.replaced ? 'e' : 'a').repeat(64),
            binding: (live.replaced ? 'f' : 'b').repeat(64),
            running: true,
            strong: true,
          }
          if (op.method === 'listApps') return [editor]
          return [
            editor,
            {
              name: 'Reader',
              bundle: 'example.reader',
              identity: 'c'.repeat(64),
              binding: 'd'.repeat(64),
              running: false,
              strong: true,
            },
          ]
        },
        provider(authority, onExit, onTargetLost) {
          live.exited.set(call.session, onExit)
          live.lost.set(call.session, onTargetLost)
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
              // Model a recipient whose next observation exposes its own event
              // count. A dispatch receipt alone cannot establish the effect.
              const op = state.operations.at(-1)
              if (op?.method === 'invoke' && op.params.elementId === 'button') presses++
              if (
                op?.method === 'getState' &&
                presses &&
                result &&
                typeof result === 'object' &&
                'tree' in result
              )
                return { ...result, snapshotId: 'after', tree: `presses=${presses}` }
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
  // The host owns review and issues a one-shot invocation. Exercise the
  // registered plugin and its managed resource, including result validation.
  const { review } = row
  let tool!: ToolDef
  let start!: (init: ProfileManagedInit) => Promise<unknown>
  let resource: unknown
  let shutdown!: Parameters<ProfileManagedInit['onShutdown']>[0]
  main.apply({
    tools: {
      register(value: ToolDef) {
        tool = value
      },
    },
    profileRuntime: {
      register(definition: { start: typeof start }) {
        start = definition.start
        return { get: async () => resource }
      },
    },
  } as never)
  const lifecycle = {
    snapshot: () => row.lifecycle.snapshot(),
    async open(signal: AbortSignal) {
      resource = await start({
        nativeActionLifecycle: row.lifecycle,
        signal,
        assertCurrent: () => signal.throwIfAborted(),
        ready() {},
        onShutdown(stop: typeof shutdown) {
          shutdown = stop
        },
      } as ProfileManagedInit)
    },
    close: (reason: Parameters<typeof shutdown>[0]) => shutdown(reason),
  }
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
    const result = await tool.execute(input, {
      session: { toolUseId: call.toolUseId },
      nativeActionInvocation: review.invocation(permit),
      signal,
    } as never)
    expect(() => review.invocation(permit)).toThrow('STALE_REVIEW')
    const block = result.content[0]
    if (result.isError || block?.type !== 'text') throw Error('Invalid tool output')
    return JSON.parse(block.text)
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

it('keeps schema lookups independent of interleaved native lists and the active lease', async () => {
  const { lifecycle, run, discover, signal, state, live } = mount(platforms[0])
  const schema = () => run('getActionSchema', { action: 'VendorPreview' })
  await lifecycle.open(signal)
  try {
    const before = await schema()
    expect(before).toEqual({
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: { argument: { not: {} } },
    })
    expect(live.resources).toBe(0)
    expect(state.opens).toBe(0)
    const app = { appHandle: 'app' }
    await run('getApp', { selector: await discover() })
    state.result = ['left', 'right'].map((windowId) => ({
      windowId,
      appName: 'Editor',
      title: 'Draft',
      isOnScreen: true,
      bounds: { x: 0, y: 0, width: 200, height: 200 },
      onCurrentSpace: true,
    }))
    await run('listWindows', app)
    for (const windowId of ['left', 'right']) {
      state.result = windowId === 'left' ? ['VendorPreview'] : ['AXPress']
      await run('listActions', { ...app, windowId, snapshotId: windowId, elementId: 'menu' })
      expect(await schema()).toEqual(before)
    }
    expect(await run('getActionSchema', { action: 'AXVendorPanel.AXExpanded.Set' })).toMatchObject({
      kind: 'deny',
      code: 'UNSUPPORTED',
    })
    expect(state.opens).toBe(1)
    expect(state.operations.map((op) => op.method)).toEqual([
      'getApp',
      'listWindows',
      'listActions',
      'listActions',
    ])
  } finally {
    await lifecycle.close('exit')
  }
  expect(live.resources).toBe(0)
})

it.each(platforms)('binds discovery, target scope and one native lease on $platform', async (profile) => {
  const { lifecycle, run, discover, signal, state, live } = mount(profile)
  await lifecycle.open(signal)
  try {
    expect(await run('getCapabilities', {})).toMatchObject({ platform: profile.platform })
    const selector = await discover()
    const running = { id: selector, displayName: 'Editor', isRunning: true }
    const installed = { displayName: 'Reader', isRunning: false }
    for (const query of [null, '']) {
      expect(await run('findApps', { query })).toMatchObject([running, installed])
    }
    expect(await run('findApps', { query: 'Reader' })).toMatchObject([installed])
    expect(await run('listApps', {})).toMatchObject([running])
    await expect(run('findApps', { query: ' \t ' })).rejects.toThrow('INVALID_REQUEST')
    expect(state.operations).toEqual([])
    expect(state.opens).toBe(0)
    expect(live.resources).toBe(0)
    expect(await run('getApp', { selector }, 'other')).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    expect(await run('getApp', { selector })).toMatchObject({ appHandle: 'app' })
    const app = { appHandle: 'app' }
    expect(await run('listWindows', { appHandle: selector })).toMatchObject({
      kind: 'deny',
      code: 'STALE_TARGET',
    })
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
    expect(await run('getState', window)).toMatchObject({ snapshotId: 'after', tree: 'presses=1' })
    expect(state.opens).toBe(1)
    expect(state.operations.map((op) => op.method)).toEqual([
      'getApp',
      'listWindows',
      'getState',
      'invoke',
      'getState',
    ])
  } finally {
    await lifecycle.close('disable')
  }
  expect(state.stopped).toBe(true)
  expect(live.resources).toBe(0)
  expect(await run('listApps', {})).toEqual({ kind: 'deny', code: 'NOT_CURRENT' })
  expect(state.opens).toBe(1)
})

it('retires only the lost target and rebinds after cleanup without an idle timeout', async () => {
  const { lifecycle, run, discover, signal, state, live } = mount(platforms[0])
  await lifecycle.open(signal)
  try {
    const selector = await discover()
    await run('getApp', { selector })
    const [lost] = live.lost.values()
    await run('getApp', { selector: await discover('other') }, 'other')
    expect(live.resources).toBe(2)
    if (!lost) throw Error('Missing target lifecycle')
    lost()
    await vi.waitFor(() => expect(live.resources).toBe(1))
    expect(state.stopped).toBe(true)
    expect(await run('listWindows', { appHandle: 'app' })).toMatchObject({
      kind: 'deny',
      code: 'STALE_TARGET',
    })
    expect(await run('getApp', { selector })).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    live.replaced = true
    expect(await run('getApp', { selector: await discover() })).toMatchObject({ appHandle: 'app' })
    lost()
    expect(live.resources).toBe(2)
    expect(state.operations.map((op) => op.method)).toEqual(['getApp'])
  } finally {
    await lifecycle.close('exit')
  }
  expect(live.resources).toBe(0)
})

it('keeps an unconfirmed target release isolated even when its broker exits', async () => {
  const { lifecycle, run, discover, signal, state, live } = mount(platforms[0])
  await lifecycle.open(signal)
  try {
    await run('getApp', { selector: await discover() })
    state.cleanup = 'unknown'
    for (const lost of live.lost.values()) lost()
    for (const exited of live.exited.values()) exited()
    await vi.waitFor(() => expect(lifecycle.snapshot()).toMatchObject({ cleanup: 'unknown' }))
    expect(await run('listApps', {})).toMatchObject({ kind: 'deny', code: 'NOT_CURRENT' })
  } finally {
    await lifecycle.close('exit')
  }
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

it.each(platforms)('rejects a selection replaced during approval on $platform', async (profile) => {
  const { lifecycle, run, discover, signal, state, live } = mount(profile)
  await lifecycle.open(signal)
  try {
    const selector = await discover()
    live.preflight = async () => {
      live.replaced = true
      expect(await discover()).not.toBe(selector)
    }
    expect(await run('getApp', { selector })).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    expect(state.opens).toBe(0)
    expect(state.operations).toEqual([])
    expect(live.resources).toBe(0)
    live.preflight = async () => {}
    const fresh = await discover()
    live.afterPermit = async () => {
      live.replaced = false
      expect(await discover()).not.toBe(fresh)
    }
    await expect(run('getApp', { selector: fresh })).rejects.toThrow('STALE_TARGET')
    expect(state.operations).toEqual([])
    expect(live.resources).toBe(0)
  } finally {
    await lifecycle.close('exit')
  }
})

it.each(platforms)('keeps a newer selection after a stale permit on $platform', async (profile) => {
  const { lifecycle, run, discover, signal, state, live } = mount(profile)
  await lifecycle.open(signal)
  const resume = Promise.withResolvers<void>()
  try {
    const selector = await discover()
    const prepared = Promise.withResolvers<void>()
    live.beforePermit = async () => {
      prepared.resolve()
      await resume.promise
    }
    const older = run('getApp', { selector })
    await prepared.promise
    live.beforePermit = async () => {
      resume.resolve()
      await expect(older).rejects.toThrow('STALE_REVIEW')
    }
    expect(await run('getApp', { selector })).toMatchObject({ appHandle: 'app' })
    expect(state.operations.map((op) => op.method)).toEqual(['getApp'])
  } finally {
    resume.resolve()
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
