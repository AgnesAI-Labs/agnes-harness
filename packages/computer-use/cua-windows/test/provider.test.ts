import { createNativeProvider } from '@agnes/cua'
import { nativeProtocol } from '@agnes/cua-contract/manifest'
import type { Connection, LaunchSpec } from '@agnes/cua-contract/ports'
import { assertWireFrame } from '@agnes/cua-contract/wire'
import { expect, it, vi } from 'vitest'
import diagnostics from '../scripts/diagnostics.json' with { type: 'json' }
import {
  createProvider,
  windowsCapabilities,
  windowsExecutionCapabilities,
  windowsLaunchSpec,
} from '../src/index.js'

const spec: LaunchSpec = {
  platform: 'win32',
  arch: 'x64',
  device: 'dev',
  desktop: 'seat',
  helperBuild: '1.2.0+debug',
  manifestDigest: 'a'.repeat(64),
  protocol: nativeProtocol,
}

it('declares Wire v2 Windows execution capabilities in the staging manifest', () => {
  expect(diagnostics).toStrictEqual({
    schema: 1,
    protocol: { min: 2, max: 2 },
    capabilitySet: 'windows-uia-v1',
  })
  expect(diagnostics.capabilitySet).toBe(windowsExecutionCapabilities.capabilitySet)
  expect(diagnostics.protocol).toStrictEqual({ min: nativeProtocol, max: nativeProtocol })
})

it('reports the full Windows UIA surface and provider action catalog', () => {
  const provider = createProvider()
  expect(provider.capabilities).toStrictEqual({
    capabilitySet: 'windows-uia-v1',
    methods: [
      'getApp',
      'launchApp',
      'activate',
      'show',
      'listWindows',
      'getState',
      'screenshot',
      'listActions',
      'getActionSchema',
      'performAction',
      'invoke',
      'setValue',
      'selectText',
      'typeText',
      'paste',
      'pressKey',
      'sendKeyEvent',
      'toggleMouse',
      'mouseMove',
      'click',
      'scroll',
      'drag',
      'wait',
      'moveWindow',
      'resizeWindow',
      'minimizeWindow',
      'restoreWindow',
      'closeWindow',
    ],
    appLevelAccessibility: false,
    keyboard: ['window'],
    directedScroll: true,
    systemInput: ['toggleMouse', 'mouseMove', 'click', 'pressKey', 'sendKeyEvent', 'drag', 'scroll'],
    features: [
      'backgroundScreenshot',
      'backgroundKeyboard',
      'backgroundPointer',
      'dynamicActions',
      'heldInput',
      'menus',
      'html',
    ],
  })
  expect(provider.actionCatalog).toBeTypeOf('function')
  const catalog = provider.actionCatalog?.('1.2.0+debug')
  expect(catalog).toMatchObject({
    platform: 'win32',
    providerBuild: '1.2.0+debug',
    ruleVersion: 'windows-uia-1',
  })
  expect(catalog?.route?.('Invoke.Invoke')).toBe('known')
  expect(catalog?.lookup('Invoke.Invoke')).toEqual({
    type: 'object',
    properties: { argument: { not: {} } },
    required: [],
    additionalProperties: false,
  })
})

it('retains the diagnostics capability declaration for diagnostics-only consumers', async () => {
  expect(windowsCapabilities).toStrictEqual({
    capabilitySet: 'diagnostics-v1',
    methods: [],
    appLevelAccessibility: false,
    keyboard: [],
    directedScroll: false,
    systemInput: [],
    features: [],
  })
  const dial = vi.fn(async () => {
    throw Error('unexpected dial')
  })
  const provider = createNativeProvider('win32', windowsCapabilities, dial)
  const signal = new AbortController().signal
  await expect(provider.inspect(signal)).resolves.toStrictEqual({
    kind: 'diagnostics',
    platform: 'win32',
    capabilitySet: 'diagnostics-v1',
  })
  await expect(provider.inspect(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  expect(dial).not.toHaveBeenCalled()
  const reply = { kind: 'response', requestId: 'r', seq: 1, ok: true }
  const probe = { backend: 'uia', input: false, capture: false }
  for (const payload of [
    { kind: 'diagnostics', platform: 'win32', capabilitySet: 'diagnostics-v1' },
    { ...probe, interactive: false },
    { ...probe, interactive: true },
  ])
    expect(() => assertWireFrame({ ...reply, payload }, 'hello')).toThrow('INVALID_REQUEST')
})

it.each(['peer', 'open', 'operate'] as const)(
  'refuses and disposes a diagnostics dial exposing %s',
  async (key) => {
    const signal = new AbortController().signal
    const dispose = vi.fn(async () => {})
    const execute = vi.fn(async () => {
      throw Error('unexpected execution')
    })
    const peer = { connection: 'connection', spec, closed: signal }
    const connection = { dispose, [key]: key === 'peer' ? peer : execute } as unknown as Connection
    const provider = createNativeProvider('win32', windowsCapabilities, async () => connection)
    await expect(provider.connect(spec, signal)).rejects.toThrow(/^UNSUPPORTED$/)
    expect(execute).not.toHaveBeenCalled()
    expect(dispose).toHaveBeenCalledOnce()
  },
)

it('refuses malformed or wrong-target specs before opening a channel', async () => {
  const signal = new AbortController().signal
  const provider = createProvider(async () => {
    throw new Error('unexpected dial')
  })
  for (const patch of [
    { platform: 'linux' },
    { arch: 'arm64' },
    { protocol: 1 },
    { helperBuild: '../x' },
    { desktop: '' },
    { device: 3 },
    { manifestDigest: 'x'.repeat(64) },
    { path: 'other' },
  ]) {
    await expect(provider.connect({ ...spec, ...patch } as LaunchSpec, signal)).rejects.toThrow(
      /INVALID_LAUNCH_SPEC|UNSUPPORTED_PLATFORM/,
    )
  }
  await expect(createProvider().connect(spec, signal)).rejects.toThrow('UNVERIFIED_HELPER')
})

it('pins the launch snapshot and disposes a late connection after cancellation', async () => {
  let disposed = false
  const connection = {
    async dispose() {
      disposed = true
    },
  } as Connection
  const abort = new AbortController()
  const provider = createProvider(async (snapshot, signal) => {
    expect(snapshot).toEqual(spec)
    expect(Object.isFrozen(snapshot)).toBe(true)
    expect(signal).toBe(abort.signal)
    return connection
  })
  expect(await provider.connect(spec, abort.signal)).toBe(connection)
  const pending = provider.connect(spec, abort.signal)
  abort.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(disposed).toBe(true)
})

it('builds a frozen Windows launch spec from the installation', () => {
  const launch = windowsLaunchSpec({ helperBuild: '1.2.0+debug', manifestDigest: 'b'.repeat(64) }, 'x64', {
    device: 'dev',
    desktop: 'seat',
  })
  expect(launch).toStrictEqual({
    platform: 'win32',
    arch: 'x64',
    protocol: nativeProtocol,
    device: 'dev',
    desktop: 'seat',
    helperBuild: '1.2.0+debug',
    manifestDigest: 'b'.repeat(64),
  })
  expect(Object.isFrozen(launch)).toBe(true)
})
