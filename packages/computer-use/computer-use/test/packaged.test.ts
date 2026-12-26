import type { Manifest } from '@agnes/cua-contract/manifest'
import { afterEach, expect, it, vi } from 'vitest'
import { packagedNativeAction, runPackagedCommand } from '../src/packaged.js'
import { type Artifact, selectPlatform } from '../src/platforms/index.js'
import { setup } from './fixtures/desktop.js'

const pin = {
  provider: '@agnes/cua-macos',
  capabilitySet: 'diagnostics-v1',
  triple: 'darwin-arm64',
  channel: 'debug',
  identity: { kind: 'apple', id: 'ai.agnes.computer-use.debug', publisher: 'adhoc' },
  contractSha256: 'a'.repeat(64),
} as Manifest
const artifact: Artifact = {
  manifest: Buffer.from(JSON.stringify(pin)).toString('base64'),
  signature: 'fixture',
  publicKey: 'fixture',
  contractSha256: pin.contractSha256,
}

function host(platform: string, arch: string) {
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform }, arch: { value: arch } }))
}
afterEach(() => vi.unstubAllGlobals())

it('binds the matching packaged platform lazily without opening a device', async () => {
  host('darwin', 'arm64')
  const { origin } = setup()
  const adapter = selectPlatform(artifact, pin, () => 'fixture')
  const bind = adapter.mount('test', '/unused')
  const authority = { integrity: 'test', current: () => true }
  expect(bind({ ...origin, packageId: 'foreign' }, authority)).toBeUndefined()
  expect(bind(origin, { ...authority, current: () => false })).toBeUndefined()
  const row = bind(origin, authority)
  if (!row) throw Error('Missing platform mount')
  await row.lifecycle.open(AbortSignal.timeout(3000))
  try {
    expect(row.lifecycle.snapshot()).toMatchObject({ enabled: true, paired: false })
  } finally {
    await row.lifecycle.close('exit')
  }
})

it('requires matching build trust, leaf, sequence and execution declaration for a fixed development build', () => {
  host('darwin', 'arm64')
  const leaf = 'B'.repeat(40)
  const signed = {
    ...pin,
    keyId: 'debug-local',
    identity: { kind: 'apple' as const, id: 'ai.agnes.computer-use.debug', publisher: leaf },
    releaseSequence: 2,
    capabilitySet: 'macos-ax-v1',
  }
  const build = {
    ...artifact,
    manifest: Buffer.from(JSON.stringify(signed)).toString('base64'),
    debugIdentity: leaf,
    debugSequence: 2,
  }
  const archive = vi.fn(() => 'fixture')
  for (const change of [
    { debugSequence: 1 },
    { debugIdentity: 'C'.repeat(40) },
    { debugIdentity: 'adhoc' },
    { debugIdentity: undefined },
  ])
    expect(() => selectPlatform({ ...build, ...change } as Artifact, signed, archive)).toThrow(
      'UNVERIFIED_HELPER',
    )
  for (const change of [
    { capabilitySet: 'diagnostics-v1' },
    { keyId: 'release-1' },
    { identity: { ...signed.identity, id: 'ai.agnes.computer-use' } },
  ])
    expect(() => selectPlatform(build, { ...signed, ...change }, archive)).toThrow('UNVERIFIED_HELPER')
  expect(archive).not.toHaveBeenCalled()
  expect(selectPlatform(build, signed, archive).mount).toBeTypeOf('function')
})

it('rejects mismatched pins before reading an archive or selecting an execution device', () => {
  host('darwin', 'arm64')
  const archive = vi.fn(() => 'fixture')
  for (const patch of [
    { provider: '@agnes/cua-windows' },
    { triple: 'darwin-x64' },
    { identity: { kind: 'authenticode' } },
    { contractSha256: 'b'.repeat(64) },
    { channel: 'release' },
    { capabilitySet: 'macos-ax-v1' },
    { capabilitySet: 'unknown' },
  ]) {
    expect(() => selectPlatform(artifact, { ...pin, ...patch } as Manifest, archive)).toThrow(
      'UNVERIFIED_HELPER',
    )
  }
  expect(archive).not.toHaveBeenCalled()
})

it.each([
  ['linux', 'arm64'],
  ['darwin', 'ia32'],
])('does not enable an execution adapter on %s/%s even with a pinned artifact', (platform, arch) => {
  host(platform, arch)
  vi.stubGlobal('__AGH_NATIVE_ARTIFACTS__', { '@agnes/computer-use': artifact })
  const { origin } = setup()
  const bind = packagedNativeAction('test', '/unused')
  expect(bind(origin, { integrity: 'test', current: () => true })).toBeUndefined()
  expect(() => runPackagedCommand('status', {} as never, true)).toThrow('UNSUPPORTED_PLATFORM')
})

it('requires verified Windows build metadata before enabling the win32 adapter', () => {
  host('win32', 'x64')
  vi.stubGlobal('__AGH_NATIVE_ARTIFACTS__', { '@agnes/computer-use': artifact })
  const { origin } = setup()
  const bind = packagedNativeAction('test', '/unused')
  expect(bind(origin, { integrity: 'test', current: () => true })).toBeUndefined()
  expect(() => runPackagedCommand('status', {} as never, true)).toThrow('UNVERIFIED_HELPER')
})

it('keeps the plugin unavailable with absent or corrupt build metadata', () => {
  host('darwin', 'arm64')
  const { origin } = setup()
  const bind = packagedNativeAction('test', '/unused')
  for (const pair of [undefined, { ...artifact, manifest: '!!!' }]) {
    vi.stubGlobal('__AGH_NATIVE_ARTIFACTS__', { '@agnes/computer-use': pair })
    expect(bind(origin, { integrity: 'test', current: () => true })).toBeUndefined()
    expect(() => runPackagedCommand('status', {} as never, true)).toThrow('UNVERIFIED_HELPER')
  }
})
