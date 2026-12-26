import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { hashDirectory } from '@agnes/package-manager'
import { build } from 'esbuild'
import { expect, it, vi } from 'vitest'
import { parseBuildArgs, resolveBuildTarget } from '../tools/build-local.js'
import { computerUsePayload, writeComputerUsePayload } from '../tools/mac-cua-payload.js'

it('selects signed CU independently of workspace debugging and rejects ambiguous channels', () => {
  const resolve = (mode: string, args: string[] = []) =>
    resolveBuildTarget(parseBuildArgs(args), '0.0.0', undefined, mode)
  expect(resolve('release', ['--distribution', 'desktop'])).toMatchObject({ macRelease: true })
  expect(resolve('local', ['--distribution', 'desktop'])).toMatchObject({ macRelease: 'local' })
  for (const distribution of ['dev', 'npm'])
    expect(() => resolve('local', ['--distribution', distribution])).toThrow()
  expect(() => resolve('local', ['--with-mac-cua'])).toThrow()
  expect(resolve('windows-release', ['--distribution', 'desktop'])).toMatchObject({ windowsCua: 'release' })
  expect(() => resolve('windows-release', ['--distribution', 'dev'])).toThrow()
  expect(() => resolve('windows-release', ['--with-windows-cua'])).toThrow()
  expect(resolve('debug')).toMatchObject({ macCua: true })
  expect(resolve('off')).not.toHaveProperty('macCua')
  for (const mode of ['release', 'off', 'invalid']) expect(() => resolve(mode, ['--with-mac-cua'])).toThrow()
  expect(() => resolve('debug', ['--distribution', 'desktop'])).toThrow()
  expect(() => resolve('unknown')).toThrow()
})

it('includes the verified helper in the plugin digest and refuses mixed installations before mounting', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agh-offline-cu-'))
  const { triple, readArtifact, contractSha256 } = await import(
    '../../computer-use/cua-macos/scripts/artifact.mjs'
  )
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  try {
    const archive = Buffer.from('inert')
    const manifest = Buffer.from(
      JSON.stringify({
        triple,
        contractSha256,
        channel: 'debug',
        capabilitySet: 'diagnostics-v1',
        identity: { kind: 'apple', id: 'ai.agnes.computer-use.debug', publisher: 'adhoc' },
        provider: '@agnes/cua-macos',
        bundle: 'helper.zip',
        sizeBytes: archive.length,
        sha256: createHash('sha256').update(archive).digest('hex'),
      }),
    )
    const input = { manifest, archive, signature: sign(null, manifest, privateKey) }
    const native = writeComputerUsePayload(root, input)
    const dir = join(root, computerUsePayload)
    const payload = join(dir, 'native', 'agh-cu', triple)
    expect(readArtifact(payload)).toEqual(input)
    const integrity = hashDirectory(dir)
    const trust = {
      contractSha256,
      publicKey: Buffer.from(publicKey.export({ type: 'spki', format: 'pem' })).toString('base64'),
    }
    const outfile = join(root, 'test.mjs')
    await build({
      stdin: {
        contents: "export { packagedNativeAction } from '@agnes/computer-use'",
        resolveDir: import.meta.dirname,
      },
      outfile,
      platform: 'node',
      format: 'esm',
      bundle: true,
      define: {
        __AGH_NATIVE_ARTIFACTS__: JSON.stringify({ '@agnes/computer-use': { trust, native, integrity } }),
      },
    })
    const plugin: typeof import('@agnes/computer-use') = await import(pathToFileURL(outfile).href)
    const origin = {
      trustTier: 'third-party',
      packageId: '@agnes/computer-use',
      snapshotId: 'snapshot',
      rowRevision: 'revision',
      mountIdentity: 'instance',
      rowId: 'ext:agnes.computer-use/main',
      exportName: 'main',
    } as const
    const mount = () => plugin.packagedNativeAction('test', root)
    const authority = { integrity, current: () => true }
    const row = mount()
    if (triple === 'darwin-arm64' || triple === 'darwin-x64') expect(row(origin, authority)).toBeDefined()
    else expect(row(origin, authority)).toBeUndefined()
    writeFileSync(join(payload, 'helper.zip'), 'mixed')
    const changed = hashDirectory(dir)
    expect(changed).not.toBe(integrity)
    expect(row(origin, { ...authority, integrity: changed })).toBeUndefined()
    expect(mount()(origin, authority)).toBeUndefined()
    expect(() => writeComputerUsePayload(root, input)).toThrow()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('requires external release pins and rejects debug identities and wrong signing keys', async () => {
  const { releaseTrust, signingInputs, verifySignature } = await import(
    '../../computer-use/cua-macos/scripts/release.mjs'
  )
  const directory = mkdtempSync(join(tmpdir(), 'agh-release-'))
  try {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const keyFile = join(directory, 'trusted.pem')
    writeFileSync(keyFile, publicKey.export({ type: 'spki', format: 'pem' }))
    const env = {
      AGH_CU_TEAM_ID: 'AB12CD34EF',
      AGH_CU_RELEASE_SEQUENCE: '12',
      AGH_CU_PUBLIC_KEY: keyFile,
    }
    for (const field of Object.keys(env)) expect(() => releaseTrust({ ...env, [field]: '' })).toThrow()
    for (const sequence of ['0', '-1', '1.5', '01', '1e9'])
      expect(() => releaseTrust({ ...env, AGH_CU_RELEASE_SEQUENCE: sequence })).toThrow()
    const trust = releaseTrust(env)
    expect(trust.identity).toEqual({
      kind: 'apple',
      id: 'ai.agnes.computer-use',
      publisher: env.AGH_CU_TEAM_ID,
    })
    expect(() => signingInputs(env)).toThrow()
    expect(() => signingInputs({ ...env, AGH_CU_DEVELOPER_ID: '-' })).toThrow()
    const signing = { ...env, AGH_CU_DEVELOPER_ID: 'Developer ID Application: Fixture (AB12CD34EF)' }
    expect(() => signingInputs(signing)).toThrow('AGH_CU_NOTARY_PROFILE')
    expect(() => signingInputs({ ...signing, AGH_CU_NOTARY_PROFILE: 'test' })).toThrow(
      'AGH_CU_MANIFEST_SIGNER',
    )
    expect(() => signingInputs({ ...signing, AGH_CU_TEAM_ID: '0123456789' })).toThrow('AGH_CU_DEVELOPER_ID')
    const bytes = Buffer.from('manifest\n')
    const signature = sign(null, bytes, privateKey)
    expect(() => verifySignature(bytes, signature, trust)).not.toThrow()
    expect(() => verifySignature(bytes.subarray(0, -1), signature, trust)).toThrow()
    expect(() =>
      verifySignature(bytes, sign(null, bytes, generateKeyPairSync('ed25519').privateKey), trust),
    ).toThrow()
    writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }))
    expect(() => releaseTrust(env)).toThrow()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it('pairs the Windows Desktop release with a signed x64 helper and rejects substitution', async () => {
  const { verifyRuntime } = await import('../../desktop/scripts/mac-release.mjs')
  const { writeDesktopRuntimeManifest } = await import('../tools/build-local.js')
  const { readFileSync } = await import('node:fs')
  const root = mkdtempSync(join(tmpdir(), 'agh-win-pair-'))
  try {
    const dir = join(root, 'bundled-plugins/computer-use/native/agh-cu/win32-x64')
    mkdirSync(dir, { recursive: true })
    for (const name of ['agnes', 'worker', 'daemon', 'agnes-main', 'worker-main', 'daemon-main'])
      writeFileSync(join(root, name + '.mjs'), '')
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const publisher = 'B'.repeat(40)
    const key = join(root, 'manifest.pub')
    writeFileSync(key, publicKey.export({ type: 'spki', format: 'pem' }))
    vi.stubEnv('AGH_CU_PUBLIC_KEY', key)
    vi.stubEnv('AGH_CU_WINDOWS_IDENTITY', publisher)
    vi.stubEnv('AGH_CU_RELEASE_SEQUENCE', '12')
    const bytes = Buffer.from(
      JSON.stringify({
        triple: 'win32-x64',
        provider: '@agnes/cua-windows',
        channel: 'release',
        keyId: 'release-1',
        capabilitySet: 'windows-uia-v1',
        helperBuild: '1.2.0+release',
        releaseSequence: 12,
        identity: { kind: 'authenticode', id: 'AGH Computer Use', publisher },
        sha256: createHash('sha256').update('fixture').digest('hex'),
      }),
    )
    writeFileSync(join(dir, 'manifest.json'), bytes)
    writeFileSync(join(dir, 'manifest.sig'), sign(null, bytes, privateKey))
    writeFileSync(join(dir, 'helper.zip'), 'fixture')
    await writeDesktopRuntimeManifest(root, '1.0.0', null, false, false, 'release')
    const runtime = JSON.parse(readFileSync(join(root, 'desktop-runtime.json'), 'utf8'))
    Object.assign(runtime, { platform: 'win32', arch: 'x64' })
    expect(runtime.windowsCua).toMatchObject({ channel: 'release', publisher, releaseSequence: 12 })
    expect(() => verifyRuntime(root, runtime, 'windows-release')).not.toThrow()
    expect(() => verifyRuntime(root, runtime, 'off')).toThrow()
    expect(() => verifyRuntime(root, { ...runtime, arch: 'arm64' }, 'windows-release')).toThrow()
    vi.stubEnv('AGH_CU_RELEASE_SEQUENCE', '13')
    expect(() => verifyRuntime(root, runtime, 'windows-release')).toThrow()
    vi.stubEnv('AGH_CU_RELEASE_SEQUENCE', '12')
    writeFileSync(join(dir, 'helper.zip'), 'changed')
    expect(() => verifyRuntime(root, runtime, 'windows-release')).toThrow()
    writeFileSync(join(dir, 'manifest.sig'), Buffer.alloc(64))
    expect(() => verifyRuntime(root, runtime, 'windows-release')).toThrow('Untrusted Windows helper')
  } finally {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  }
})

it('rejects stale and debug runtime trees before Desktop can package them', async () => {
  const { verifyRuntime } = await import('../../desktop/scripts/mac-release.mjs')
  const root = mkdtempSync(join(tmpdir(), 'agh-desktop-release-'))
  try {
    const runtime = { runtimeId: 'a'.repeat(64) }
    expect(() => verifyRuntime(root, runtime, 'off')).not.toThrow()
    const nested = join(root, 'bundled-plugins/computer-use/native/agh-cu')
    mkdirSync(nested, { recursive: true })
    expect(() => verifyRuntime(root, runtime, 'off')).toThrow('Unexpected Computer Use payload')
    rmSync(nested, { recursive: true })
    expect(() => verifyRuntime(root, runtime, 'off')).not.toThrow()
    expect(() => verifyRuntime(root, runtime, 'release')).toThrow()
    expect(() => verifyRuntime(root, { ...runtime, macCua: { channel: 'release' } }, 'off')).toThrow()
    expect(() => verifyRuntime(root, runtime, 'debug')).toThrow()
    for (const name of ['agnes', 'worker', 'daemon', 'agnes-main', 'worker-main', 'daemon-main'])
      writeFileSync(join(root, name + '.mjs'), '')
    expect(() => verifyRuntime(root, { ...runtime, macCua: { channel: 'release' } }, 'release')).toThrow(
      'CLI runtime changed',
    )
    writeFileSync(join(root, 'mac-development-runtime.json'), '{}')
    expect(() => verifyRuntime(root, runtime, 'off')).toThrow()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it.skipIf(process.platform !== 'darwin')(
  'rejects signed wrong-channel or unsafe archives before extraction',
  async () => {
    const { debugInputs, manifestBytes, readArtifact, target, verifyArtifact } = await import(
      '../../computer-use/cua-macos/scripts/artifact.mjs'
    )
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const trust = {
      identity: { kind: 'apple', id: 'ai.agnes.computer-use', publisher: 'AB12CD34EF' },
      keyId: 'release-1',
      publicKey,
      releaseSequence: 12,
    }
    const directory = mkdtempSync(join(tmpdir(), 'agh-cu-archive-'))
    try {
      const archive = Buffer.alloc(32)
      const manifest = manifestBytes(archive, 1, trust)
      expect(JSON.parse(manifest.toString())).toMatchObject({
        helperBuild: target('release').helperBuild,
        channel: 'release',
        capabilitySet: 'macos-ax-v1',
        protocol: { min: 2, max: 2 },
        identity: trust.identity,
        keyId: trust.keyId,
        releaseSequence: 12,
      })
      expect(target('release').staged).not.toBe(target('debug').staged)
      writeFileSync(join(directory, 'manifest.json'), manifest)
      writeFileSync(join(directory, 'manifest.sig'), sign(null, manifest, privateKey))
      expect(() => readArtifact(directory)).toThrow()
      writeFileSync(join(directory, 'helper.zip'), archive)
      const input = readArtifact(directory)
      expect(() => verifyArtifact(input, publicKey, trust)).toThrow('Unsafe helper archive')
      expect(() => verifyArtifact(input, publicKey, { ...trust, releaseSequence: 13 })).toThrow('mismatch')
      const debug = manifestBytes(archive, 1, undefined, debugInputs({}))
      expect(JSON.parse(debug.toString())).toMatchObject({
        capabilitySet: 'diagnostics-v1',
        protocol: { min: 2, max: 2 },
      })
      const identity = 'B'.repeat(40)
      const env = {
        AGH_CU_DEBUG_IDENTITY: identity.toLowerCase(),
        AGH_CU_DEBUG_SEQUENCE: '2',
        AGH_CU_DEBUG_KEYCHAIN: '/fixture/debug.keychain-db',
      }
      const local = debugInputs(env)
      expect(local).toMatchObject({ identity, sequence: 2, keychain: env.AGH_CU_DEBUG_KEYCHAIN })
      for (const invalid of [
        { AGH_CU_DEBUG_IDENTITY: '' },
        { AGH_CU_DEBUG_IDENTITY: '-' },
        { AGH_CU_DEBUG_IDENTITY: 'short' },
        { AGH_CU_DEBUG_KEYCHAIN: 'relative' },
        { AGH_CU_DEBUG_SEQUENCE: '0' },
        { AGH_CU_DEBUG_SEQUENCE: '1.2' },
        { AGH_CU_DEBUG_IDENTITY: undefined },
      ])
        expect(() => debugInputs({ ...env, ...invalid })).toThrow('AGH_CU_DEBUG')
      const signed = manifestBytes(archive, 1, undefined, local)
      expect(JSON.parse(signed.toString())).toMatchObject({
        channel: 'debug',
        capabilitySet: 'macos-ax-v1',
        keyId: 'debug-local',
        releaseSequence: 2,
        identity: { id: 'ai.agnes.computer-use.debug', publisher: identity },
      })
      expect(signed.toString()).not.toContain(env.AGH_CU_DEBUG_KEYCHAIN)
      expect(() =>
        verifyArtifact({ ...input, manifest: signed }, publicKey, undefined, debugInputs({})),
      ).toThrow('mismatch')
      expect(() => verifyArtifact({ ...input, manifest: debug }, publicKey, undefined, local)).toThrow(
        'mismatch',
      )
      expect(() => verifyArtifact({ ...input, manifest: signed }, publicKey, trust)).toThrow('mismatch')
      expect(() =>
        verifyArtifact(
          { ...input, manifest: debug, signature: sign(null, debug, privateKey) },
          publicKey,
          trust,
        ),
      ).toThrow('mismatch')
      writeFileSync(join(directory, 'debug.pub'), '')
      expect(() => readArtifact(directory)).toThrow()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  },
)
