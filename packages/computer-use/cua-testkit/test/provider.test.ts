import { expect, it } from 'vitest'
import { runProviderConformanceSuite, syntheticCall, syntheticDesktop } from '../src/index.js'

it.each([
  { platform: 'darwin', backend: 'macos' },
  { platform: 'win32', backend: 'windows' },
] as const)(
  'negotiates and releases a synthetic $platform desktop without an OS session',
  async (profile) => {
    const { provider, state, probe } = syntheticDesktop(
      { ...syntheticCall, desktop: 'test', device: 'fake' },
      profile,
    )
    await runProviderConformanceSuite(() => provider, probe.peer.spec)
    expect(state.stopped).toBe(true)
    await expect(provider.inspect(new AbortController().signal)).rejects.toThrow('CONTROL_LOST')
  },
)
