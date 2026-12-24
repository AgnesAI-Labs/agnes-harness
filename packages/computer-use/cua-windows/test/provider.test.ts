import { nativeProtocol } from '@agnes/cua-contract/manifest'
import type { Connection, LaunchSpec } from '@agnes/cua-contract/ports'
import { assertWireFrame } from '@agnes/cua-contract/wire'
import { expect, it, vi } from 'vitest'
import diagnostics from '../scripts/diagnostics.json' with { type: 'json' }
import { createProvider, windowsCapabilities } from '../src/index.js'

const spec: LaunchSpec = {
  platform: 'win32',
  arch: 'x64',
  device: 'dev',
  desktop: 'seat',
  helperBuild: '1.2.0+debug',
  manifestDigest: 'a'.repeat(64),
  protocol: nativeProtocol,
}

it('keeps the Windows staging manifest restricted to diagnostics outside Wire v2', () => {
  expect(diagnostics).toStrictEqual({
    schema: 1,
    protocol: { min: 1, max: 1 },
    capabilitySet: 'diagnostics-v1',
  })
  expect(diagnostics.capabilitySet).toBe(windowsCapabilities.capabilitySet)
  expect(diagnostics.protocol.max).toBeLessThan(nativeProtocol)
})

it('reports only diagnostics without dialing or exposing an execution handshake', async () => {
  const dial = vi.fn(async () => {
    throw Error('unexpected dial')
  })
  const provider = createProvider(dial)
  expect(provider.capabilities).toStrictEqual({
    capabilitySet: 'diagnostics-v1',
    methods: [],
    appLevelAccessibility: false,
    keyboard: [],
    directedScroll: false,
    systemInput: [],
    features: [],
  })
  expect(windowsCapabilities).toStrictEqual(provider.capabilities)
  const signal = new AbortController().signal
  const status = await provider.inspect(signal)
  expect(status).toStrictEqual({ kind: 'diagnostics', platform: 'win32', capabilitySet: 'diagnostics-v1' })
  await expect(provider.inspect(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  expect(dial).not.toHaveBeenCalled()

  const reply = { kind: 'response', requestId: 'r', seq: 1, ok: true }
  const probe = { backend: 'uia', input: false, capture: false }
  for (const payload of [status, { ...probe, interactive: false }, { ...probe, interactive: true }]) {
    expect(() => assertWireFrame({ ...reply, payload }, 'hello')).toThrow('INVALID_REQUEST')
  }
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
    const connection = { dispose, [key]: key === 'peer' ? peer : execute } as Connection
    const provider = createProvider(async () => connection)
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
