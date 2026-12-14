import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterEach, expect, it, vi } from 'vitest'
import { provenBundledOrigin, shippedBundledRelease } from '../src/bundled-origin.js'
import {
  BUNDLED_EXAMPLES,
  bundledExampleSource,
  bundledPluginSource,
  bundledPluginSourceRoot,
  DEFAULT_ENABLED_BUNDLED_PACKAGES,
  OPTIONAL_BUNDLED_PACKAGES,
} from '../src/bundled-plugin-source.js'
import { checkedArchiveClientTree, clientReleaseEvidence } from '../src/client-release.js'
import { inspectVerifiedTree } from '../src/inspect.js'
import { emptyLock, readLock, writeLock } from '../src/lockfile.js'
import { createPackageManager } from '../src/manager.js'
import { fetchSource, hashDirectory, type PackageSource, parseSource } from '../src/sources.js'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'agnes-bundled-helper-'))
  roots.push(root)
  return root
}

it('ships no bundled plugin and reserves no ordinary workspace source', () => {
  expect(OPTIONAL_BUNDLED_PACKAGES).toEqual([])
  expect(DEFAULT_ENABLED_BUNDLED_PACKAGES).toEqual([])
  const shipped = [...DEFAULT_ENABLED_BUNDLED_PACKAGES, ...OPTIONAL_BUNDLED_PACKAGES]
  expect(new Set(shipped.map((pkg) => pkg.id)).size).toBe(shipped.length)
  expect(new Set(shipped.map((pkg) => pkg.ref)).size).toBe(shipped.length)
  expect(bundledPluginSource('file:./bundled-plugins/fixture-optional')).toBeUndefined()
  expect(bundledPluginSourceRoot('file:./bundled-plugins/fixture-optional')).toBeUndefined()
})
function offlineManager() {
  const root = fixture(),
    profile = join(root, 'profiles', 'local-dev')
  mkdirSync(profile, { recursive: true })
  writeLock(profile, {
    ...emptyLock('local-dev', '0.1.0'),
    resolvedProfileHash: `sha256-${'0'.repeat(64)}`,
    seams: Object.fromEntries(
      ['approval', 'checkpoint', 'billing', 'verifier', 'repair', 'artifacts', 'principals'].map((name) => [
        name,
        { provider: 'local' },
      ]),
    ),
    policySnapshot: {
      // Every category an optional bundled package declares, so each one previews without a blocker.
      capabilityCeiling: [
        ...['tools', 'ui', 'hooks', 'managedServices', 'services', 'store', 'streams'],
        ...['autoTitle', 'events', 'filesystem.read', 'network.publicRead', 'projections', 'sessionWork'],
      ],
      workspacePackages: 'require-project-trust',
    },
  })
  const exec = vi.fn(async () => {
    throw new Error('Network forbidden')
  })
  const manager = createPackageManager({ dataDir: root, cwd: root, agnesVersion: '0.1.0', exec })
  return { root, profile, exec, manager }
}

it.each([
  { family: 'loops', name: 'dag-loop', id: '@agnes-example/dag-loop' },
  { family: 'community', name: 'tool-panel', id: '@community/tool-panel' },
])('fetches bundled $family/$name offline without using a workspace impostor', async (expected) => {
  const root = fixture()
  const example = BUNDLED_EXAMPLES.find(
    (item) => item.family === expected.family && item.name === expected.name,
  )!
  const impostor = join(root, 'bundled-examples', example.family, example.name)
  mkdirSync(impostor, { recursive: true })
  writeFileSync(join(impostor, 'package.json'), JSON.stringify({ name: 'impostor', version: '9.9.9' }))
  const exec = vi.fn(async () => {
    throw new Error('Network forbidden')
  })
  const into = join(root, 'stage')
  await fetchSource(parseSource(example.ref), into, { cwd: root, exec })
  const metadata = JSON.parse(readFileSync(join(into, 'package.json'), 'utf8'))
  expect(metadata.name).toBe(expected.id)
  expect(bundledExampleSource('file:./bundled-examples/loops/dag-loop/../../impostor')).toBeUndefined()
  expect(exec).not.toHaveBeenCalled()
})

it('installs the community deliverables replacement in a throwaway home and preserves checked enable/disable/uninstall lifecycle', async () => {
  const root = fixture(),
    profile = join(root, 'profiles', 'local-dev')
  mkdirSync(profile, { recursive: true })
  writeLock(profile, {
    ...emptyLock('local-dev', '0.1.0'),
    resolvedProfileHash: `sha256-${'0'.repeat(64)}`,
    seams: Object.fromEntries(
      ['approval', 'checkpoint', 'billing', 'verifier', 'repair', 'artifacts', 'principals'].map((name) => [
        name,
        { provider: 'local' },
      ]),
    ),
    policySnapshot: { capabilityCeiling: ['ui'], workspacePackages: 'require-project-trust' },
  })
  const exec = vi.fn(async () => {
    throw new Error('Network forbidden')
  })
  const manager = createPackageManager({
    dataDir: root,
    cwd: root,
    agnesVersion: '0.1.0',
    exec,
    references: async () => [],
  })
  const source = parseSource(
    `file:${fileURLToPath(new URL('../../../examples/community/deliverables-gallery', import.meta.url))
      .split(sep)
      .join('/')}`,
  )
  const review = await manager.inspect(profile, source)
  expect(review).toMatchObject({ id: '@community/deliverables-gallery', blockers: [] })
  await manager.install(profile, source, { expectedIntegrity: review.integrity })
  const installed = (await manager.inventory(profile)).packages.find((row) => row.id === review.id)!
  await manager.trust(profile, review.id, {
    integrity: installed.entry.integrity,
    capabilityHash: installed.capabilityHash,
  })
  await manager.setEnabled(profile, review.id, true)
  const restarted = createPackageManager({
    dataDir: root,
    cwd: root,
    agnesVersion: '0.1.0',
    exec,
    references: async () => [],
  })
  expect((await restarted.inventory(profile)).packages.find((row) => row.id === review.id)).toMatchObject({
    enabled: true,
    trusted: true,
  })
  await restarted.setEnabled(profile, review.id, false)
  await restarted.remove(profile, review.id)
  expect((await restarted.inventory(profile)).packages.some((row) => row.id === review.id)).toBe(false)
  expect(exec).not.toHaveBeenCalled()
})
