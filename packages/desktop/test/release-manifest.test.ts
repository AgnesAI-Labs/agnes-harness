import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildSignedManifestAndChecksums, generateSigningKeypair } from '../scripts/release-manifest.mjs'
import { DEFAULT_KEY_ID } from '../src/updater/keys.mjs'
import { verifyAndParseManifest } from '../src/updater/manifest.mjs'

const tempDirs: string[] = []

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'agh-release-manifest-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

describe('desktop release-manifest generator', () => {
  it('generates signed desktop-update.json and SHA256SUMS.txt that verify with Ed25519', async () => {
    const work = await makeTempDir()
    const assetsDir = join(work, 'assets')
    const outDir = join(work, 'out')
    await import('node:fs/promises').then(({ mkdir }) => mkdir(assetsDir, { recursive: true }))

    const armBytes = Buffer.from('fake-arm64-dmg-payload')
    const winBytes = Buffer.from('fake-win64-setup-payload')
    await writeFile(join(assetsDir, 'Agnes-Harness-macos-arm64.dmg'), armBytes)
    await writeFile(join(assetsDir, 'Agnes-Harness-windows-x64-setup.exe'), winBytes)

    const keys = generateSigningKeypair(DEFAULT_KEY_ID)
    const commit = 'a'.repeat(40)
    const result = await buildSignedManifestAndChecksums({
      version: '0.1.1',
      commit,
      assetsDir,
      outDir,
      keyId: DEFAULT_KEY_ID,
      privateKeyPem: keys.privatePem,
    })

    const rawManifest = await readFile(result.manifestPath, 'utf8')
    const verified = verifyAndParseManifest(rawManifest, {
      publicKeys: { [DEFAULT_KEY_ID]: keys.publicPem },
      mode: 'production',
    })
    expect(verified.ok).toBe(true)
    if (!verified.ok) throw new Error('expected signed manifest to verify')
    expect(verified.payload.version).toBe('0.1.1')
    expect(verified.payload.tag).toBe('desktop-v0.1.1')
    expect(verified.payload.commit).toBe(commit)
    expect(verified.payload.notes.en.length).toBeGreaterThan(0)
    expect(verified.payload.notes['zh-CN'].length).toBeGreaterThan(0)
    expect(verified.payload.assets['darwin-arm64']).toMatchObject({
      filename: 'Agnes-Harness-macos-arm64.dmg',
      size: armBytes.length,
      sha256: createHash('sha256').update(armBytes).digest('hex'),
      format: 'dmg',
    })
    expect(verified.payload.assets['win32-x64']).toMatchObject({
      filename: 'Agnes-Harness-windows-x64-setup.exe',
      size: winBytes.length,
      sha256: createHash('sha256').update(winBytes).digest('hex'),
      format: 'inno-setup',
    })

    const checksums = await readFile(result.checksumsPath, 'utf8')
    expect(checksums).toContain(
      `${createHash('sha256').update(armBytes).digest('hex')}  Agnes-Harness-macos-arm64.dmg`,
    )
    expect(checksums).toContain(
      `${createHash('sha256').update(winBytes).digest('hex')}  Agnes-Harness-windows-x64-setup.exe`,
    )
  })

  it('supports CI metadataEntries and rejects tag/version mismatches', async () => {
    const work = await makeTempDir()
    const keys = generateSigningKeypair(DEFAULT_KEY_ID)
    const commit = 'b'.repeat(40)

    await expect(
      buildSignedManifestAndChecksums({
        version: '0.1.2',
        tag: 'desktop-v0.1.3',
        commit,
        outDir: join(work, 'bad'),
        privateKeyPem: keys.privatePem,
        metadataEntries: [
          {
            platformKey: 'darwin-x64',
            filename: 'Agnes-Harness-macos-x64.dmg',
            sha256: 'c'.repeat(64),
            size: 1024,
            format: 'dmg',
          },
        ],
      }),
    ).rejects.toThrow(/must match "desktop-v0\.1\.2"/)

    const result = await buildSignedManifestAndChecksums({
      version: '0.1.2',
      commit,
      outDir: join(work, 'ok'),
      privateKeyPem: keys.privatePem,
      baseDownloadUrl: 'http://127.0.0.1:45678',
      metadataEntries: [
        {
          platformKey: 'darwin-x64',
          filename: 'Agnes-Harness-macos-x64.dmg',
          sha256: 'c'.repeat(64),
          size: 1024,
          format: 'dmg',
        },
      ],
    })
    const verified = verifyAndParseManifest(await readFile(result.manifestPath, 'utf8'), {
      publicKeys: { [DEFAULT_KEY_ID]: keys.publicPem },
      mode: 'loopback',
      loopbackOrigin: 'http://127.0.0.1:45678',
    })
    expect(verified.ok).toBe(true)
    if (!verified.ok) throw new Error('expected loopback manifest to verify')
    expect(verified.payload.assets['darwin-x64']?.url).toBe(
      'http://127.0.0.1:45678/Agnes-Harness-macos-x64.dmg',
    )

    await expect(
      buildSignedManifestAndChecksums({
        version: '0.1.2',
        commit,
        outDir: join(work, 'require-key-unconfigured'),
        privateKeyPem: keys.privatePem,
        requireBuiltinKey: true,
        builtinPublicKeys: { [DEFAULT_KEY_ID]: null },
        metadataEntries: [
          {
            platformKey: 'darwin-x64',
            filename: 'Agnes-Harness-macos-x64.dmg',
            sha256: 'c'.repeat(64),
            size: 1024,
            format: 'dmg',
          },
        ],
      }),
    ).rejects.toThrow(/signing-key-unconfigured/)

    const otherKeys = generateSigningKeypair(DEFAULT_KEY_ID)
    await expect(
      buildSignedManifestAndChecksums({
        version: '0.1.2',
        commit,
        outDir: join(work, 'require-key-mismatch'),
        privateKeyPem: keys.privatePem,
        requireBuiltinKey: true,
        builtinPublicKeys: { [DEFAULT_KEY_ID]: otherKeys.publicPem },
        metadataEntries: [
          {
            platformKey: 'darwin-x64',
            filename: 'Agnes-Harness-macos-x64.dmg',
            sha256: 'c'.repeat(64),
            size: 1024,
            format: 'dmg',
          },
        ],
      }),
    ).rejects.toThrow(/does not match built-in public key/)

    const matched = await buildSignedManifestAndChecksums({
      version: '0.1.2',
      commit,
      outDir: join(work, 'require-key-match'),
      privateKeyPem: keys.privatePem,
      requireBuiltinKey: true,
      builtinPublicKeys: { [DEFAULT_KEY_ID]: keys.publicPem },
      metadataEntries: [
        {
          platformKey: 'darwin-x64',
          filename: 'Agnes-Harness-macos-x64.dmg',
          sha256: 'c'.repeat(64),
          size: 1024,
          format: 'dmg',
        },
      ],
    })
    expect(matched.payload.version).toBe('0.1.2')
  })
})
