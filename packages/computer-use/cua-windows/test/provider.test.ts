import type { Connection, LaunchSpec } from '@agnes/cua-contract/ports'
import { expect, it } from 'vitest'
import { createProvider } from '../src/index.js'

const spec: LaunchSpec = {
  platform: 'win32',
  arch: 'x64',
  device: 'dev',
  desktop: 'seat',
  helperBuild: '1.2.0+debug',
  manifestDigest: 'a'.repeat(64),
  protocol: 2,
}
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
