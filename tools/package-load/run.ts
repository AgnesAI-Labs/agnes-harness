import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PresentationObservation } from '../../packages/daemon-admin/src/packages/client-admission.js'
import { createClientModuleRegistry } from '../../packages/daemon-admin/src/packages/client-modules.js'
import {
  roleDigest,
  uniquePresentationClient,
} from '../../packages/daemon-admin/src/packages/role-selection.js'
import { assemble } from '../../packages/host/src/runtime/assemble/assemble.js'
import { resolveProfile } from '../../packages/host-common/src/profile/resolve.js'
import {
  loadRuntimePackage,
  MemoryPackageLoader,
} from '../../packages/host-extensions/src/assemble/packages.js'
import { createLoader } from '../../packages/host-extensions/src/ext-host/loader.js'
import { createMemoryAudit } from '../../packages/host-infrastructure/src/audit.js'
import { packageDir } from '../../packages/package-manager/src/index.js'
import {
  buildRuntimeTarget,
  createPluginRow,
  encodeRuntimeTargetArtifact,
} from '../../packages/plugin-runtime/src/host/index.js'
import type { PackageLoadFixture } from './fixture.js'
import { measure, type Sample, type Stage } from './metrics.js'

export type Results = Partial<Record<Stage, Sample>>

let transpiler: Promise<unknown> | undefined
/**
 * Loads jiti's transpiler once per process, outside every timed stage. Its first use compiles the
 * bundled Babel synchronously (about 60 ms locally, up to 280 ms on a loaded runner), a one-time
 * process cost that production keeps in Node's compile cache; it is not package preparation.
 */
function warmTranspiler(home: string): Promise<unknown> {
  if (transpiler) return transpiler
  const dir = join(home, 'transpiler-warmup')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), '{"name":"transpiler-warmup","type":"module"}\n')
  writeFileSync(join(dir, 'index.ts'), 'export const warm: number = 1\n')
  const loader = createLoader({
    cacheDir: join(dir, 'jiti-disk'),
    hostRoot: process.cwd(),
    agnesVersion: '0.1.0',
  })
  transpiler = loader.import(join(dir, 'index.ts'))
  return transpiler
}

/** Cold means new manager/loader + empty jiti disk cache, not a flushed OS filesystem cache. */
export async function runPackageLoad(
  f: PackageLoadFixture,
  run: number,
  { checkWithoutConsent = false } = {},
) {
  const results: Results = {}
  const inventoryReader = f.reader()
  const cold = await measure(() => inventoryReader.inventory(f.profileDir))
  results.inventoryCold = cold.sample
  const warm = await measure(() => inventoryReader.inventory(f.profileDir))
  results.inventoryWarm = warm.sample
  assert.deepEqual(warm.value, cold.value)
  assert(Object.isFrozen(warm.value.packages))
  const snapshotReader = f.reader()
  const snapshots = await measure(() => snapshotReader.runtimePluginSnapshots(f.profileDir))
  results.snapshotsCold = snapshots.sample
  const again = await measure(() => snapshotReader.runtimePluginSnapshots(f.profileDir))
  results.snapshotsWarm = again.sample
  assert.deepEqual(again.value, snapshots.value)
  assert.equal(snapshots.value.length, cold.value.packages.length)
  assert(snapshots.value.length > 0)
  for (const source of snapshots.value) {
    assert(source.trusted)
    assert.notEqual(source.snapshot.directory, packageDir(f.home, 'local-dev', source.snapshot.packageId))
  }

  await warmTranspiler(f.home)
  const cacheDir = join(f.home, `loader-cache-${run}`)
  const profile = await resolveProfile(
    { builtin: 'local-dev' },
    {
      platform: { os: 'linux', arch: 'x64', capabilities: {} },
      agnesVersion: '0.1.0',
      now: '2026-01-01T00:00:00Z',
    },
  )
  for (const stage of ['prepareCold', 'prepareWarm'] as const) {
    // New importer each pass: warm disk cache may not bypass immutable-tree verification.
    const loader = createLoader({ cacheDir, hostRoot: process.cwd(), agnesVersion: '0.1.0' })
    const loaded = await measure(async () => {
      // Production package selection/preflight/import path; stop before provider/native startup.
      await assert.rejects(
        () =>
          assemble(profile, {
            dataDir: f.home,
            profileDir: f.profileDir,
            workspaceRoot: f.home,
            hostRoot: process.cwd(),
            loader: new MemoryPackageLoader(
              Object.fromEntries(profile.packages.map(({ id }) => [id, { id }])),
            ),
            audit: createMemoryAudit(),
            log: { debug() {}, info() {}, warn() {}, error() {} },
            agnesVersion: '0.1.0',
            crashAt: 'packages',
            runtimePluginSnapshots: snapshots.value,
            extensionLoader: loader,
          }),
        /crash:packages/,
      )
    })
    results[stage] = loaded.sample
  }

  const artifact = encodeRuntimeTargetArtifact(
    buildRuntimeTarget({
      rows: snapshots.value.flatMap(({ snapshot }) => [
        createPluginRow({
          id: `ext:${snapshot.packageId}/main`,
          plugin: `${snapshot.packageId}@${snapshot.integrity}/main`,
          snapshotDigest: snapshot.integrity,
          exportName: 'main',
          entryRevision: snapshot.integrity,
          extrasRevision: 'none',
          mountRevision: 'host-ordinary-row:v1',
          runtime: 'in-process',
        }),
        createPluginRow({
          id: `web:${snapshot.packageId}`,
          plugin: `${snapshot.packageId}@${snapshot.integrity}/client`,
          snapshotDigest: snapshot.integrity,
          exportName: 'client',
          entryRevision: snapshot.integrity,
          extrasRevision: 'none',
          mountRevision: 'host-web-row:v1',
          runtime: 'in-process',
        }),
      ]),
      resources: { mcp: [], skills: {} },
      resourceRevision: '0'.repeat(64),
      compositeRevision: '0'.repeat(64),
    }),
  )
  const approval: PresentationObservation = {
    revision: 1,
    grants: cold.value.packages.map((row) => {
      const match = uniquePresentationClient(
        row,
        (client) => !!client.homeEntries?.some(({ id }) => id === f.homePage),
      )
      assert(match, `missing synthetic home page: ${row.id}`)
      return {
        packageId: row.id,
        clientId: match.clientId,
        rowId: match.rowId,
        declarationDigest: roleDigest(match.client),
        consent: 'synthetic-package-load-review',
        roles: [],
        pages: [f.homePage],
      }
    }),
    current: async () => true,
  }
  const presentation = async () => approval
  const registry = createClientModuleRegistry({
    snapshotDirectory: () => join(f.home, `client-cache-${run}`),
    runtimeArtifacts: () => ({ desired: artifact, lastGood: artifact }),
  })
  // Production reads name the adapter owner (the package handler) so concurrent page reads share one
  // verification batch; each input() here builds fresh closures, so the scope must be named too.
  const assetAdapterScope = {}
  const input = async (approved = true) => ({
    profile: 'local-dev',
    profileDirectory: f.profileDir,
    inventory: await inventoryReader.inventory(f.profileDir),
    actual: async (id: string) => ({
      actual: 'running' as const,
      actualIntegrity: cold.value.packages.find((pkg) => pkg.id === id)?.entry.integrity ?? '',
    }),
    refreshInventory: () => inventoryReader.inventory(f.profileDir, { fresh: true }),
    ...(approved ? { presentation, assetAdapterScope } : {}),
  })
  try {
    for (const stage of ['readonlyCold', 'readonlyWarm'] as const) {
      const page = await measure(async () => {
        const roster = await registry.list(await input())
        if (roster.modules.length !== snapshots.value.length) {
          const statuses = roster.statuses
            .map(({ packageId, state, reason }) => `${packageId}: ${state}${reason ? ` (${reason})` : ''}`)
            .join(', ')
          assert.fail(
            `${stage}: expected ${snapshots.value.length} native modules, got ${roster.modules.length}; ${statuses || 'no roster statuses'}`,
          )
        }
        const paths = roster.modules.flatMap((module) => {
          assert.equal(module.styleUrls.length, 1)
          return [module.entryUrl, ...module.styleUrls]
        })
        // A page requests assets together, exercising the production in-flight inventory sharing.
        await Promise.all(
          paths.map(async (path) => {
            const asset = await registry.read({ ...(await input()), path, purpose: 'document' })
            assert(asset.found && asset.base64)
          }),
        )
        return paths
      })
      results[stage] = page.sample
      if (checkWithoutConsent && stage === 'readonlyWarm') {
        const unapproved = await input(false)
        const roster = await registry.list(unapproved)
        assert.deepEqual(roster.modules, [])
        assert.equal(roster.rows?.length ?? 0, 0)
        assert.equal(roster.statuses.length, snapshots.value.length)
        for (const status of roster.statuses) assert.equal(status.reason, 'native-ui-not-admitted')
        for (const path of page.value)
          assert.deepEqual(await registry.read({ ...unapproved, path, purpose: 'document' }), {
            found: false,
          })
      }
    }
  } finally {
    registry.close()
  }
  return { results, snapshots: snapshots.value }
}

/** Warm readers and import caches must still refuse changed install/snapshot bytes. */
export async function assertTamperRefused(f: PackageLoadFixture) {
  const manager = f.reader()
  const inventory = await manager.inventory(f.profileDir)
  const [source] = await manager.runtimePluginSnapshots(f.profileDir)
  const installed = inventory.packages[0]
  assert(source && installed?.directory)
  const loader = createLoader({
    cacheDir: join(f.home, 'tamper-cache'),
    hostRoot: process.cwd(),
    agnesVersion: '0.1.0',
  })
  assert(await loadRuntimePackage(source, loader))
  writeFileSync(join(source.snapshot.directory, 'index.mjs'), 'export const main = () => { throw 1 }\n')
  await assert.rejects(() => loadRuntimePackage(source, loader), { code: 'E_PACKAGE_INTEGRITY' })
  writeFileSync(join(installed.directory, 'index.mjs'), 'changed bytes')
  await assert.rejects(() => manager.inventory(f.profileDir), { code: 'E_PACKAGE_INTEGRITY' })
  await assert.rejects(() => manager.inventory(f.profileDir, { fresh: true }), {
    code: 'E_PACKAGE_INTEGRITY',
  })
}
