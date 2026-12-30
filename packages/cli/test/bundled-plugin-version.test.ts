import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  bundledPluginSource,
  DEFAULT_ENABLED_BUNDLED_PACKAGES,
  OPTIONAL_BUNDLED_PACKAGES,
} from '@agnes/package-manager'
import { expect, it, vi } from 'vitest'
import {
  copyBundledExamples,
  parseBuildArgs,
  resolveBuildMetadata,
  resolveBuildTarget,
  writeDesktopRuntimeManifest,
} from '../tools/build-local.js'
import { bundledReleaseVersion, stampBundledPackageVersion } from '../tools/bundled-version.js'
import { PUBLIC_PACKAGE_VERSION } from '../tools/release-version.mjs'

vi.mock('@agnes/package-manager', async (original) => {
  const module = await original<typeof import('@agnes/package-manager')>()
  return { ...module, BUNDLED_EXAMPLES: [{ family: 'fixtures', name: 'parent-example' }] }
})

it.each([
  ['workspace', [], '0.0.0', undefined, PUBLIC_PACKAGE_VERSION, '0.0.0', 'dev'],
  ['version override', ['--version', '0.1.0'], '0.0.0', undefined, '0.1.0', '0.1.0', 'npm'],
  ['version override ignores dirty env dev', ['--version', '0.1.0'], '0.0.0', 'dev', '0.1.0', '0.1.0', 'npm'],
  ['explicit channel', ['--distribution', 'npm'], '0.0.0', 'dev', PUBLIC_PACKAGE_VERSION, '0.0.0', 'npm'],
  [
    'explicit dev release',
    ['--version', '0.1.0', '--distribution', 'dev'],
    '0.0.0',
    'sea',
    '0.1.0',
    '0.1.0',
    'dev',
  ],
  ['declared release', [], '0.1.0', undefined, '0.1.0', '0.1.0', 'npm'],
  ['declared release ignores dirty env dev', [], '0.1.0', ' dev ', '0.1.0', '0.1.0', 'npm'],
  ['SEA environment', [], '0.1.0', ' sea ', '0.1.0', '0.1.0', 'sea'],
  ['desktop environment', [], '0.1.0', 'desktop', '0.1.0', '0.1.0', 'desktop'],
  ['unknown channel', [], '0.1.0', 'preview', '0.1.0', '0.1.0', 'npm'],
  ['padded channel', [], '0.0.0', ' npm ', PUBLIC_PACKAGE_VERSION, '0.0.0', 'npm'],
] as const)(
  'resolves %s build metadata',
  (_name, args, declaredVersion, envDistribution, version, payloadVersion, distribution) => {
    const parsed = parseBuildArgs(args)
    const expected = { version, payloadVersion, distribution }
    expect(
      resolveBuildMetadata({
        declaredVersion,
        versionOverride: parsed.version,
        distributionOverride: parsed.distribution,
        envDistribution,
      }),
    ).toEqual(expected)
    expect(resolveBuildTarget(parsed, declaredVersion, envDistribution)).toMatchObject(expected)
  },
)

it('keeps locally paired macOS helpers out of release builds', () => {
  const args = parseBuildArgs(['--with-mac-cua'])
  expect(resolveBuildTarget(args, '0.0.0')).toMatchObject({ macCua: true, distribution: 'dev' })
  for (const channel of ['sea', 'desktop', 'npm'])
    expect(() => resolveBuildTarget(args, '0.0.0', channel)).toThrow(/local development/)
  expect(() => resolveBuildTarget(args, '1.0.0')).toThrow(/local development/)
})

it.each(['dev', 'npm', 'sea', 'desktop'])(
  'parses --distribution %s alongside other options',
  (distribution) => {
    const out = join(tmpdir(), 'agh-build-target')
    const parsed = parseBuildArgs(['--distribution', distribution, '--version', '0.1.0', '--output-dir', out])
    expect(parsed).toEqual({ distribution, version: '0.1.0', out })
    expect(resolveBuildTarget(parsed, '0.0.0').out).toBe(out)
  },
)

it('changes the desktop runtime identity when the daemon bundle changes in place', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agh-desktop-runtime-'))
  try {
    for (const name of ['agnes', 'daemon', 'worker']) {
      await writeFile(join(root, `${name}.mjs`), `import './${name}-main.mjs'`)
      await writeFile(join(root, `${name}-main.mjs`), 'export const revision = 1')
    }
    const manifest = join(root, 'desktop-runtime.json')
    const commit = '0123456789abcdef0123456789abcdef01234567'
    await writeDesktopRuntimeManifest(root, '0.1.1', commit)
    const original = JSON.parse(await readFile(manifest, 'utf8'))
    expect(original.version).toBe('0.1.1')
    expect(original.commit).toBe(commit)

    await writeFile(join(root, 'daemon-main.mjs'), 'export const revision = 2')
    await writeDesktopRuntimeManifest(root, '0.1.1')
    const replacement = JSON.parse(await readFile(manifest, 'utf8'))
    expect(replacement.version).toBe(original.version)
    expect(replacement.commit).toBeNull()
    expect(replacement.runtimeId).not.toBe(original.runtimeId)

    await writeDesktopRuntimeManifest(root, '0.1.1', 'not-a-sha')
    const invalidCommit = JSON.parse(await readFile(manifest, 'utf8'))
    expect(invalidCommit.commit).toBeNull()
    await rm(manifest)
    await writeDesktopRuntimeManifest(root, '0.1.0', null, true)
    await expect(readFile(manifest)).rejects.toMatchObject({ code: 'ENOENT' })
    const dev = JSON.parse(await readFile(join(root, 'mac-development-runtime.json'), 'utf8'))
    expect(dev.runtimeId).toBe(replacement.runtimeId)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it.each([undefined, 'preview', 'NPM'])('rejects --distribution value %s', (distribution) => {
  const args = distribution === undefined ? ['--distribution'] : ['--distribution', distribution]
  expect(() => parseBuildArgs(args)).toThrow(/Expected --distribution/)
})

it.each([...DEFAULT_ENABLED_BUNDLED_PACKAGES, ...OPTIONAL_BUNDLED_PACKAGES])(
  'preserves $id declared versions and only raises them for explicit releases',
  async (helper) => {
    const root = await mkdtemp(join(tmpdir(), 'agh-bundle-version-'))
    try {
      const source = bundledPluginSource(helper.ref)
      if (!source) throw new Error('Missing release source')
      const original = await readFile(join(source.root, source.path, 'package.json'), 'utf8')
      await mkdir(root, { recursive: true })
      const file = join(root, 'package.json')
      const preserved = ['0.0.0', '0.1.0-alpha.0', helper.version]
      if (helper.id === '@agnes/computer-use') preserved.push('1.2.3', '1.2.4-alpha.1')
      const isHigherRelease = (candidate: string, declared: string): boolean => {
        const left = (candidate.split('-')[0] ?? '').split('.').map(Number)
        const right = (declared.split('-')[0] ?? '').split('.').map(Number)
        for (let index = 0; index < 3; index += 1) {
          const a = left[index] ?? 0
          const b = right[index] ?? 0
          if (a !== b) return a > b
        }
        return false
      }
      const expectedVersion = (version: string): string => {
        if (preserved.includes(version)) return helper.version
        if (version === PUBLIC_PACKAGE_VERSION) {
          return isHigherRelease(PUBLIC_PACKAGE_VERSION, helper.version)
            ? PUBLIC_PACKAGE_VERSION
            : helper.version
        }
        return version
      }
      for (const version of [...preserved, PUBLIC_PACKAGE_VERSION, '2.2.3', '2.2.4-alpha.1']) {
        await copyFile(join(source.root, source.path, 'package.json'), file)
        await stampBundledPackageVersion(root, version)
        const stamped = JSON.parse(await readFile(file, 'utf8'))
        expect(stamped).toEqual({
          ...JSON.parse(original),
          version: expectedVersion(version),
        })
        expect(stamped.version).not.toBe('0.0.0')
      }
      expect(await readFile(join(source.root, source.path, 'package.json'), 'utf8')).toBe(original)
      expect(() => bundledReleaseVersion('invalid')).toThrow('release version')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)

it.each([
  ['0.0.0', '0.0.0', PUBLIC_PACKAGE_VERSION],
  ['0.0.0', PUBLIC_PACKAGE_VERSION, PUBLIC_PACKAGE_VERSION],
  ['0.0.0', '1.2.3', '1.2.3'],
  ['0.0.0', '1.2.3-alpha.1', '1.2.3-alpha.1'],
  ['0.0.1-alpha.0', '0.0.0', '0.0.1-alpha.0'],
  ['0.2.0', '0.2.0-alpha.1', '0.2.0'],
  ['0.2.0-alpha.2', '0.2.0-alpha.10', '0.2.0-alpha.10'],
  ['0.2.0-alpha.10', '0.2.0-alpha.2', '0.2.0-alpha.10'],
  ['0.2.0-alpha', '0.2.0-alpha.1', '0.2.0-alpha.1'],
  ['0.2.0-alpha.1', '0.2.0-alpha', '0.2.0-alpha.1'],
  ['0.2.0-1', '0.2.0-alpha', '0.2.0-alpha'],
  ['0.2.0-alpha', '0.2.0-1', '0.2.0-alpha'],
  ['0.2.0-beta', '0.2.0-alpha', '0.2.0-beta'],
  ['0.2.0-alpha.1', '0.2.0', '0.2.0'],
  ['0.2.0+declared', '0.2.0+build', '0.2.0+declared'],
  ['0.2.0-9007199254740993', '0.2.0-9007199254740992', '0.2.0-9007199254740993'],
  ['1.0.0', '0.9.9', '1.0.0'],
  ['1.2.0', '1.1.9', '1.2.0'],
  ['1.3.0', '1.2.3', '1.3.0'],
])('stamps declared %s for build %s as %s without downgrading', async (declared, build, expected) => {
  const root = await mkdtemp(join(tmpdir(), 'agh-bundle-placeholder-'))
  try {
    const file = join(root, 'package.json')
    const manifest = { name: '@fixture/bundled', version: declared }
    await writeFile(file, JSON.stringify(manifest))
    if (declared === '0.0.0')
      await expect(stampBundledPackageVersion(root, '0.0.0-alpha.0')).rejects.toThrow('placeholder')
    await stampBundledPackageVersion(root, build)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ ...manifest, version: expected })
    const stamped = await readFile(file, 'utf8')
    await expect(stampBundledPackageVersion(root, 'invalid')).rejects.toThrow('release version')
    expect(await readFile(file, 'utf8')).toBe(stamped)
    await writeFile(file, JSON.stringify({ ...manifest, version: 'invalid' }))
    await expect(stampBundledPackageVersion(root, build)).rejects.toThrow('declared SemVer')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it.each(['0.0.0', '0.1.0-alpha.0', PUBLIC_PACKAGE_VERSION, '1.2.3'])(
  'pins a copied synthetic example to its shipped parent version for build %s',
  async (version) => {
    const root = await mkdtemp(join(tmpdir(), 'agh-bundle-parent-'))
    try {
      const parent = DEFAULT_ENABLED_BUNDLED_PACKAGES.find((pkg) => pkg.name === 'plugin-helper')
      if (!parent) throw new Error('Missing bundled parent')
      const source = bundledPluginSource(parent.ref)
      if (!source) throw new Error('Missing bundled parent source')
      const sourceFile = join(source.root, source.path, 'package.json')
      const declared = await readFile(sourceFile, 'utf8')
      await copyFile(sourceFile, join(root, 'package.json'))
      await stampBundledPackageVersion(root, version)
      await copyBundledExamples(root, version)
      const shipped = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
      const example = JSON.parse(
        await readFile(join(root, 'bundled-examples/fixtures/parent-example/package.json'), 'utf8'),
      )
      expect(shipped.version).toBe(version === '1.2.3' ? version : parent.version)
      expect(example.dependencies[parent.id]).toBe(shipped.version)
      expect(await readFile(sourceFile, 'utf8')).toBe(declared)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)
