import { localMethods, summarizeCapabilities } from '@agnes/cua'
import { Request } from '@agnes/cua/protocol'
import { expect, it, vi } from 'vitest'
import { windowsActionCatalog } from '../src/action-schema.js'
import { probeFailure, readStatus, windowsDevice, windowsExecutionCapabilities } from '../src/capabilities.js'

const state = vi.hoisted(() => ({
  status: {
    accessibility: true,
    screen: false,
    locked: false,
    integrity: true,
    interactiveDesktop: true,
  },
  stamp: { instance: 'a'.repeat(32), controlEpoch: 1 },
  calls: [] as { bin: string; args: string[]; options: unknown }[],
  failure: undefined as unknown,
}))
vi.mock('node:child_process', () => ({
  execFile(
    bin: string,
    args: string[],
    options: object,
    done: (error: unknown, result?: { stdout: Buffer }) => void,
  ) {
    state.calls.push({ bin, args, options })
    if (state.failure) done(state.failure)
    else done(null, { stdout: Buffer.from(JSON.stringify(state.status)) })
  },
  execFileSync: () => Buffer.from(JSON.stringify(state.stamp)),
}))

function fixture(mode: Parameters<typeof windowsDevice>[4]) {
  Object.assign(state.status, {
    accessibility: true,
    screen: false,
    locked: false,
    integrity: true,
    interactiveDesktop: true,
  })
  state.stamp = { instance: 'a'.repeat(32), controlEpoch: 1 }
  state.calls = []
  state.failure = undefined
  const spec = {
    platform: 'win32',
    arch: 'x64',
    device: 'pc',
    desktop: 'seat',
    helperBuild: '1.2.0+debug',
    manifestDigest: 'a'.repeat(64),
    protocol: 2,
  } as const
  const signal = new AbortController().signal
  const closed = new AbortController()
  const isolation = new AbortController()
  const peer = { spec, connection: 'test', closed: closed.signal, inputIsolation: isolation.signal }
  const stamp = { ...state.stamp }
  const device = windowsDevice(peer, () => '/fixture', 'b'.repeat(64), stamp, mode)
  const declared = device.capabilities
  async function inspect(
    accessibility: boolean,
    screen: boolean,
    locked = false,
    integrity = true,
    interactiveDesktop = true,
  ) {
    Object.assign(state.status, { accessibility, screen, locked, integrity, interactiveDesktop })
    const live = await device.inspect(signal)
    if (live.kind !== 'execution') throw Error('missing execution status')
    const summary = summarizeCapabilities(
      declared,
      live,
      {
        platform: 'win32',
        locked: false,
        view: 'vision',
        readModes: ['ax', 'vision', 'readPixels', 'publishModel'],
        destinations: ['model'],
        admitted: [...localMethods, ...declared.methods],
        allowClipboard: true,
        allowActivation: true,
        allowWindowRestore: true,
        allowUnhide: true,
        allowSystemInput: false,
        maxWay: 'focus',
      },
      windowsActionCatalog(spec.helperBuild),
    )
    return { live, summary }
  }
  return { declared, device, inspect, closed, isolation }
}

it.each(['desktop', 'sample', 'model', 'local-user'] as const)(
  'preserves scoped UIA operations across screen grant and revocation in %s mode',
  async (mode) => {
    const { declared, inspect } = fixture(mode)
    const cold = await inspect(true, false)
    expect(cold.summary.permissions).toEqual({ accessibility: true, screenRecording: false })
    expect(cold.summary.methods).toEqual(
      expect.arrayContaining(['listWindows', 'getState', 'invoke', 'wait']),
    )
    expect(cold.summary.methods).not.toContain('screenshot')
    expect(cold.live.capabilities.methods).not.toContain('screenshot')
    expect(cold.live.capabilities.features).not.toContain('backgroundScreenshot')
    expect(cold.live.capabilities.features).toContain('backgroundPointer')
    expect(cold.summary.keyboard).toEqual(declared.keyboard)
    expect(cold.live.windows).toEqual({ integrity: true, interactiveDesktop: true })

    const granted = await inspect(true, true)
    expect(granted.live.capabilities).toEqual(declared)
    expect(granted.summary.methods).toContain('screenshot')
    if (mode === 'desktop') {
      const methods = Request.anyOf.map((branch) => branch.properties.method.const)
      expect(granted.summary.methods).toEqual(methods)
    }
    expect(new Set(cold.summary.methods)).toEqual(
      new Set(granted.summary.methods.filter((method) => method !== 'screenshot')),
    )

    const revoked = await inspect(true, false)
    expect(revoked.summary).toEqual(cold.summary)
    expect(revoked.live.capabilities).toEqual(cold.live.capabilities)
    expect(cold.live.nonPixelRevision).toBeGreaterThan(0)
    expect(granted.live.nonPixelRevision).toBe(cold.live.nonPixelRevision)
    expect(revoked.live.nonPixelRevision).toBe(cold.live.nonPixelRevision)
    const denied = await inspect(false, false)
    const restored = await inspect(true, false)
    expect(denied.live.nonPixelRevision).not.toBe(cold.live.nonPixelRevision)
    expect(restored.live.nonPixelRevision).not.toBe(cold.live.nonPixelRevision)
    expect(revoked.live.capabilityRevision).toBeGreaterThan(granted.live.capabilityRevision)
    expect(granted.live.capabilityRevision).toBeGreaterThan(cold.live.capabilityRevision)
  },
)

it('requires integrity and an interactive desktop for verified Windows execution', async () => {
  const { inspect } = fixture('desktop')
  await inspect(true, false)
  for (const patch of [
    { integrity: false, interactiveDesktop: true },
    { integrity: true, interactiveDesktop: false },
  ]) {
    const live = await inspect(true, true, false, patch.integrity, patch.interactiveDesktop)
    expect(live.live.permissions).toEqual({ accessibility: true, screenRecording: true })
    expect(live.live.windows).toEqual({
      integrity: patch.integrity,
      interactiveDesktop: patch.interactiveDesktop,
    })
    expect(live.live.capabilities.methods).toEqual([])
    expect(live.live.capabilities.features).toEqual([])
    expect(live.summary.permissions).toEqual({ accessibility: false, screenRecording: false })
    expect(new Set(live.summary.methods)).toEqual(new Set(['getCapabilities', 'getActionSchema']))
    expect(live.summary.sessionLocked).toBe(false)
  }
  const restored = await inspect(true, true)
  expect(restored.live.capabilities).toEqual(windowsExecutionCapabilities)
  expect(restored.summary.methods).toContain('screenshot')
})

it('keeps accessibility, lock and input isolation checks independent of screen permission', async () => {
  const { inspect, isolation } = fixture('desktop')
  for (const screen of [false, true]) {
    const denied = await inspect(false, screen)
    expect(denied.live.capabilities.methods).not.toContain('getState')
    expect(denied.live.capabilities.keyboard).toEqual([])
    expect(new Set(denied.summary.methods)).toEqual(new Set(['getCapabilities', 'getActionSchema']))
    expect((await inspect(true, screen, true)).summary.methods).toEqual(denied.summary.methods)
  }
  isolation.abort()
  const { summary, live } = await inspect(true, false)
  expect(live.inputIsolated).toBe(true)
  expect(summary.methods).toContain('getState')
  expect(summary.methods).not.toContain('invoke')
  expect(summary.keyboard).toEqual([])
})

it('reports raw probe failure codes and reads only complete status payloads', async () => {
  const { inspect } = fixture('desktop')
  await inspect(true, true)
  expect(state.calls.at(-1)).toEqual({
    bin: '/fixture',
    args: ['--capability-status', 'b'.repeat(64)],
    options: expect.objectContaining({ env: {}, timeout: 8500, maxBuffer: 1024, encoding: 'buffer' }),
  })
  const valid = { ...state.status }
  expect(readStatus(Buffer.from(JSON.stringify(valid)))).toEqual(valid)
  for (const value of [
    null,
    [],
    {},
    { ...valid, accessibility: 'true' },
    { ...valid, screen: 1 },
    { ...valid, locked: null },
    { ...valid, integrity: 'yes' },
    { ...valid, interactiveDesktop: undefined },
  ])
    expect(() => readStatus(Buffer.from(JSON.stringify(value)))).toThrow('UNVERIFIED_HELPER')
  expect(probeFailure({ status: 75 })).toBe('TIMEOUT')
  expect(probeFailure({ code: 75 })).toBe('TIMEOUT')
  expect(probeFailure({ code: 'ETIMEDOUT' })).toBe('TIMEOUT')
  expect(probeFailure({ status: 78 })).toBe('DESKTOP_UPDATE_REQUIRED')
  expect(probeFailure({ code: 78 })).toBe('DESKTOP_UPDATE_REQUIRED')
  expect(probeFailure({ status: 1 })).toBe('DESKTOP_UNAVAILABLE')
  expect(probeFailure(new Error('probe'))).toBe('DESKTOP_UNAVAILABLE')
})

it('maps a failed probe and refuses a changed control stamp or closed peer', async () => {
  const { inspect, device, closed } = fixture('desktop')
  await inspect(true, true)
  state.failure = { status: 78 }
  await expect(inspect(true, true)).rejects.toThrow('DESKTOP_UPDATE_REQUIRED')
  state.failure = { code: 'ETIMEDOUT' }
  await expect(inspect(true, true)).rejects.toThrow('TIMEOUT')
  state.failure = undefined
  state.stamp = { instance: state.stamp.instance, controlEpoch: 2 }
  await expect(inspect(true, true)).rejects.toThrow('CONTROL_LOST')
  state.stamp = { instance: 'b'.repeat(32), controlEpoch: 1 }
  await expect(inspect(true, true)).rejects.toThrow('CONTROL_LOST')
  state.stamp = { instance: 'a'.repeat(32), controlEpoch: 1 }
  const aborted = new AbortController()
  aborted.abort()
  await expect(device.inspect(aborted.signal)).rejects.toMatchObject({ name: 'AbortError' })
  closed.abort()
  await expect(inspect(true, true)).rejects.toThrow('CONTROL_LOST')
})

it('narrows declaration files and input methods outside desktop mode', () => {
  for (const mode of ['desktop', 'sample', 'model', 'local-user'] as const) {
    const { declared } = fixture(mode)
    if (mode === 'desktop') {
      expect(declared).toEqual(windowsExecutionCapabilities)
      continue
    }
    expect(declared.keyboard).toEqual([])
    expect(declared.features).toEqual(['backgroundScreenshot', 'backgroundPointer', 'dynamicActions'])
    expect(declared.systemInput).toEqual(['mouseMove', 'click', 'drag', 'scroll'])
    for (const method of ['launchApp', 'sendKeyEvent', 'toggleMouse', 'paste', 'pressKey'])
      expect(declared.methods).not.toContain(method)
    for (const method of ['click', 'scroll', 'moveWindow', 'resizeWindow', 'closeWindow'])
      expect(declared.methods).toContain(method)
    expect(declared.appLevelAccessibility).toBe(false)
    expect(declared.directedScroll).toBe(true)
  }
})
