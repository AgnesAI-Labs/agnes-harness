import { generateKeyPairSync, sign } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context, type Fiber } from '@agnes/cordis'
import type { ProfileManagedHandle, ProfileManagedInit } from '@agnes/extension-api'
import type { ResolvedPackage } from '@agnes/host-common/profile/types'
import {
  type ApprovedCompanionRelease,
  bundledPluginSource,
  capabilityHash,
  HOST_CAPABILITY_GRANTS,
  type HostGrantDeclaration,
  hashDirectory,
  type InstalledPackage,
  installedCompanionRelease,
  parseSource,
  type RuntimePluginSnapshot,
  runtimePluginSnapshotsFromInventory,
} from '@agnes/package-manager'
import type { RowOrigin } from '@agnes/plugin-runtime/host'
import { afterEach, assert, expect, it } from 'vitest'
import * as authority from '../src/assemble/host-grants.js'
import { createRowServiceHost } from '../src/ext-host/row-services.js'
import { ProfileManagedResources } from '../src/profile/managed.js'
import type { ProfileStreams } from '../src/profile/streams.js'

const manifestVersion = (directory: string): string =>
  (JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { version: string }).version

const ref = 'file:./bundled-plugins/jev-loop'
const release = bundledPluginSource(ref)
if (!release) throw new Error(`Missing bundled plugin ${ref}`)
const directory = join(release.root, release.path)
const digest = hashDirectory(directory)
const rowId = 'ext:agnes.jev/loop'
const origin: RowOrigin = {
  trustTier: 'third-party',
  packageId: '@agnes/jev-loop',
  snapshotId: digest,
  rowRevision: 'row:1',
  rowId,
  exportName: 'jevLoopPlugin',
  declaredProvides: [],
}
const pkg: ResolvedPackage = {
  id: origin.packageId,
  version: manifestVersion(directory),
  source: ref,
  integrity: digest,
  trust: 'trusted',
  enabled: true,
}
const source: RuntimePluginSnapshot = {
  trusted: true,
  enabled: true,
  generation: 1,
  snapshot: {
    packageId: pkg.id,
    source: parseSource(ref),
    snapshotId: digest,
    version: pkg.version,
    integrity: digest,
    treeIntegrity: digest,
    profile: 'test',
    capabilityHash: 'test',
    directory,
    contributions: [],
  },
}
const declarations: readonly HostGrantDeclaration[] = [
  {
    packageId: pkg.id,
    package: {},
    extensions: { [rowId]: { sideCall: true, hookTimeoutMs: 15000 } },
    seams: {},
  },
]
const temporary: string[] = []
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})
const pin = (p = pkg, s = source, d = declarations, releaseSource = bundledPluginSource) =>
  authority.pinOptionalBundledRowGrants([p], () => s, d, releaseSource)

it('grants a matching real optional bundled source under an explicit release declaration', () => {
  expect(pin()(origin)).toEqual({ sideCall: true, hookTimeoutMs: 15000 })
  expect(pin(pkg, source, [])(origin)).toEqual({})
})
it('grants nothing when the digest differs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-grant-tree-'))
  temporary.push(dir)
  cpSync(directory, dir, { recursive: true })
  writeFileSync(join(dir, 'changed.txt'), 'changed')
  expect(
    pin(pkg, {
      ...source,
      snapshot: { ...source.snapshot, directory: dir, treeIntegrity: hashDirectory(dir) },
    })(origin),
  ).toEqual({})
})
it.each(['npm:@agnes/jev-loop', 'file:./other', 'git:https://example.invalid/jev'])(
  'rejects another source %s',
  (source) => {
    expect(pin({ ...pkg, source })(origin)).toEqual({})
  },
)
it.each([
  { rowId: 'ext:unknown/main' },
  { exportName: 'unknown' },
  { snapshotId: 'other' },
  { packageId: '@other/package' },
])('rejects mismatched row identity %j', (change) => {
  expect(pin()({ ...origin, ...change })).toEqual({})
})
it('rejects disabled, untrusted and mismatched current identities', () => {
  expect(pin({ ...pkg, enabled: false })(origin)).toEqual({})
  expect(pin(pkg, { ...source, trusted: false })(origin)).toEqual({})
  expect(pin(pkg, { ...source, enabled: false })(origin)).toEqual({})
  expect(pin({ ...pkg, integrity: 'sha256-other' })(origin)).toEqual({})
  expect(pin({ ...pkg, version: '9.0.0' })(origin)).toEqual({})
})
it('rejects a judgment identity backed by a different package snapshot', () => {
  expect(
    pin({ ...pkg, id: '@agnes/judgment', source: 'file:./bundled-plugins/judgment' })({
      ...origin,
      packageId: '@agnes/judgment',
      rowId: 'ext:agnes.judgment/main',
      exportName: 'judgmentPlugin',
    }),
  ).toEqual({})
})
it('rejects missing release source and present corrupt digest manifests', () => {
  const root = mkdtempSync(join(tmpdir(), 'agh-release-proof-'))
  temporary.push(root)
  expect(pin(pkg, source, declarations, () => ({ root, path: 'missing' }))(origin)).toEqual({})
  mkdirSync(join(root, 'payload'))
  cpSync(directory, join(root, 'payload'), { recursive: true })
  writeFileSync(join(root, 'bundled-plugin-digests.json'), 'invalid')
  expect(pin(pkg, source, declarations, () => ({ root, path: 'payload' }))(origin)).toEqual({})
  writeFileSync(join(root, 'bundled-plugin-digests.json'), '{}')
  expect(pin(pkg, source, declarations, () => ({ root, path: 'payload' }))(origin)).toEqual({})
})
it('rejects a release that ships another version even when its digest manifest names this tree', () => {
  const root = mkdtempSync(join(tmpdir(), 'agh-release-version-'))
  temporary.push(root)
  cpSync(directory, join(root, 'payload'), { recursive: true })
  writeFileSync(join(root, 'bundled-plugin-digests.json'), JSON.stringify({ payload: digest }))
  const release = () => ({ root, path: 'payload' })
  expect(pin(pkg, source, declarations, release)(origin)).toEqual({ sideCall: true, hookTimeoutMs: 15000 })
  const file = join(root, 'payload', 'package.json')
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), version: '9.9.9' }))
  expect(pin(pkg, source, declarations, release)(origin)).toEqual({})
})
it('rejects isolated exports even with a release declaration and matching source', () => {
  const root = mkdtempSync(join(tmpdir(), 'agh-isolated-proof-'))
  temporary.push(root)
  cpSync(directory, join(root, 'payload'), { recursive: true })
  const file = join(root, 'payload', 'package.json')
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  manifest.agnes.plugins[0].runtime = 'isolated'
  writeFileSync(file, JSON.stringify(manifest))
  const changed = hashDirectory(join(root, 'payload'))
  const snapshot = {
    ...source,
    snapshot: {
      ...source.snapshot,
      directory: join(root, 'payload'),
      snapshotId: changed,
      integrity: changed,
      treeIntegrity: changed,
    },
  }
  expect(
    pin({ ...pkg, integrity: changed }, snapshot, declarations, () => ({ root, path: 'payload' }))({
      ...origin,
      snapshotId: changed,
    }),
  ).toEqual({})
})
it('revalidates refreshed wrappers without dropping the same verified identity', () => {
  let current = source
  const grant = authority.pinOptionalBundledRowGrants([pkg], () => current, declarations)
  expect(grant(origin)).toEqual({ sideCall: true, hookTimeoutMs: 15000 })
  current = { ...source, snapshot: { ...source.snapshot } }
  expect(grant(origin)).toEqual({ sideCall: true, hookTimeoutMs: 15000 })
})

it('admits the real optional judgment release only with its matching source digest and row', () => {
  const released = bundledPluginSource('file:./bundled-plugins/judgment')
  if (!released) throw new Error('Missing bundled judgment plugin')
  const directory = join(released.root, released.path)
  const digest = hashDirectory(directory)
  const pkg = {
    id: '@agnes/judgment',
    version: manifestVersion(directory),
    source: 'file:./bundled-plugins/judgment',
    integrity: digest,
    trust: 'trusted' as const,
    enabled: true,
  }
  const current = {
    ...source,
    snapshot: {
      ...source.snapshot,
      packageId: pkg.id,
      source: parseSource(pkg.source),
      version: pkg.version,
      snapshotId: digest,
      integrity: digest,
      treeIntegrity: digest,
      directory,
    },
  }
  const row = {
    ...origin,
    packageId: pkg.id,
    snapshotId: digest,
    rowId: 'ext:agnes.judgment/main',
    exportName: 'judgmentPlugin',
  }
  const grant = authority.pinOptionalBundledRowGrants([pkg], () => current, HOST_CAPABILITY_GRANTS)
  expect(grant(row)).toEqual({ sideCall: true, sessionWork: true, autoTitle: true, hookTimeoutMs: 15000 })
  expect(grant({ ...row, exportName: 'other' })).toEqual({})
  expect(grant({ ...row, snapshotId: 'changed' })).toEqual({})
})

it.each([
  undefined,
  { type: 'file', ref: 'file:./other' },
  { type: 'npm', ref },
  { type: 'file', ref, extra: true },
])('rejects absent, mismatched or noncanonical snapshot provenance %j', (provenance) => {
  const { source: _provenance, ...snapshot } = source.snapshot
  const current = { ...source, snapshot }
  if (provenance !== undefined) Object.assign(snapshot, { source: provenance })
  expect(pin(pkg, current)(origin)).toEqual({})
})
it('does not replace an established identity when both current package and snapshot change', () => {
  const currentPackage = { ...pkg }
  let current = structuredClone(source)
  const grant = authority.pinOptionalBundledRowGrants([currentPackage], () => current, declarations)
  expect(grant(origin)).toEqual({ sideCall: true, hookTimeoutMs: 15000 })
  currentPackage.version = '9.9.9'
  current = {
    ...current,
    snapshot: { ...current.snapshot, version: currentPackage.version, snapshotId: 'new-snapshot' },
  }
  expect(grant({ ...origin, snapshotId: 'new-snapshot' })).toEqual({})
})
it('binds only after full proof and rechecks a refreshed directory and row', () => {
  const root = mkdtempSync(join(tmpdir(), 'agh-grant-refresh-'))
  temporary.push(root)
  let current = { ...source, snapshot: { ...source.snapshot, directory: join(root, 'missing') } }
  const grant = authority.pinOptionalBundledRowGrants([pkg], () => current, declarations)
  expect(grant(origin)).toEqual({})
  current = { ...source, snapshot: { ...source.snapshot } }
  expect(grant(origin)).toEqual({ sideCall: true, hookTimeoutMs: 15000 })
  cpSync(directory, join(root, 'copy'), { recursive: true })
  current = { ...source, snapshot: { ...source.snapshot, directory: join(root, 'copy') } }
  expect(grant(origin)).toEqual({ sideCall: true, hookTimeoutMs: 15000 })
  writeFileSync(join(root, 'copy', 'index.mjs'), 'changed')
  current = { ...current, snapshot: { ...current.snapshot } }
  expect(grant(origin)).toEqual({})
})
it('proves a newly published package entry afresh, while one entry keeps its proven identity', () => {
  // A generation lookup returns the entry of the generation that selected the snapshot.
  let entry: ResolvedPackage = Object.freeze({ ...pkg })
  let current = source
  const grant = authority.pinOptionalBundledRowGrants(
    () => entry,
    () => current,
    declarations,
  )
  expect(grant(origin)).toEqual({ sideCall: true, hookTimeoutMs: 15000 })
  const moved = { ...origin, snapshotId: 'new-snapshot' }
  current = { ...source, snapshot: { ...source.snapshot, snapshotId: 'new-snapshot' } }
  expect(grant(moved)).toEqual({})
  entry = Object.freeze({ ...pkg })
  expect(grant(moved)).toEqual({ sideCall: true, hookTimeoutMs: 15000 })
  expect(grant({ ...moved, exportName: 'other' })).toEqual({})
  expect(grant(origin)).toEqual({})
  entry = Object.freeze({ ...pkg, integrity: 'sha256-other' })
  expect(grant(moved)).toEqual({})
})
it('refuses a looked-up entry that is missing or names another package', () => {
  const lookup = (found: ResolvedPackage | undefined) =>
    authority.pinOptionalBundledRowGrants(
      () => found,
      () => source,
      declarations,
    )(origin)
  expect(lookup(undefined)).toEqual({})
  expect(lookup({ ...pkg, id: '@other/package' })).toEqual({})
  expect(lookup({ ...pkg, enabled: false })).toEqual({})
  expect(lookup(pkg)).toEqual({ sideCall: true, hookTimeoutMs: 15000 })
})
it('rejects a changed capability identity after a successful proof', () => {
  let current = source
  const grant = authority.pinOptionalBundledRowGrants([pkg], () => current, declarations)
  expect(grant(origin)).toEqual({ sideCall: true, hookTimeoutMs: 15000 })
  current = { ...source, snapshot: { ...source.snapshot, capabilityHash: 'other' } }
  expect(grant(origin)).toEqual({})
})

function companionFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'agh-companion-grant-'))
  temporary.push(directory)
  const packageId = '@example/companion'
  const repository = 'example/agh-plugin-companion'
  const commit = 'a'.repeat(40)
  const version = '0.1.0'
  const rowId = 'ext:example.companion/main'
  const exportName = 'main'
  const declaredCapabilities = {
    store: true,
    managedServices: ['sibling', 'skypilot'].map((id) => ({
      id,
      scope: 'profile' as const,
      artifact: { kind: 'in-process' as const },
      healthPath: '/health',
      apiVersion: '1.0.0',
      listeners: [],
      startupTimeoutMs: 5000,
      shutdownTimeoutMs: 5000,
      requires: [],
    })),
  }
  const plugins = [{ id: rowId, export: exportName, apiRange: '^5.0.0', capabilities: declaredCapabilities }]
  const manifest = join(directory, 'package.json')
  const entry = join(directory, 'index.mjs')
  writeFileSync(manifest, JSON.stringify({ name: packageId, version, agnes: { plugins } }))
  writeFileSync(entry, 'export const main = 1')
  for (const file of [manifest, entry]) utimesSync(file, 1, 1)
  const integrity = hashDirectory(directory, { exclude: [] })
  const release: ApprovedCompanionRelease = {
    packageId,
    repository,
    commit,
    version,
    rowId,
    exportName,
    integrity,
    treeIntegrity: integrity,
    capabilityHash: capabilityHash({ declaredCapabilities, dependencies: {} }),
    companion: 'skypilot',
  }
  const ref = `git:https://github.com/${repository}.git#${commit}`
  const installed: InstalledPackage = {
    id: packageId,
    directory,
    entry: {
      source: { type: 'git', ref },
      version,
      integrity,
      treeIntegrity: integrity,
      declaredCapabilities,
      dependencies: {},
      license: 'MIT',
      trust: 'trusted',
      state: { installed: '2026-11-26T00:00:00.000Z', trusted: '2026-11-26T00:00:00.000Z', enabled: true },
      previous: null,
    },
    capabilityHash: release.capabilityHash,
    trusted: true,
    enabled: true,
    blockers: [],
    contributions: [],
    verifiedRollbackTarget: null,
  }
  const inventory = { profile: 'test', hash: 'fixture', packages: [installed] }
  const [current] = runtimePluginSnapshotsFromInventory(inventory)
  assert.isDefined(current)
  const pkg: ResolvedPackage = {
    id: packageId,
    version,
    integrity,
    source: ref,
    enabled: true,
    trust: 'trusted',
  }
  const row = { ...origin, packageId, snapshotId: integrity, rowId, exportName }
  const pin = (source: RuntimePluginSnapshot, approved: ApprovedCompanionRelease = release) =>
    authority.pinOptionalBundledRowGrants([pkg], () => source, undefined, undefined, undefined, [approved])
  return { row, pkg, current, release, pin, installed, entry, declaredCapabilities }
}

it('grants private profile state only to the approved managed service and stops it on revocation', async () => {
  const { row, pkg, current, release, pin, declaredCapabilities } = companionFixture()
  const dataDir = mkdtempSync(join(tmpdir(), 'agh-companion-state-'))
  temporary.push(dataDir)
  const stateRoot = join(dataDir, 'companions')
  const managers: ProfileManagedResources[] = []
  const mount = async (profile: string, approved = release) => {
    let epoch = 'first'
    const managed = new ProfileManagedResources(
      join(stateRoot, profile),
      () => {
        throw new Error('no wakes')
      },
      () => epoch,
    )
    managers.push(managed)
    const describe = () => ({ integrity: pkg.integrity, declaredCapabilities })
    const host = createRowServiceHost(describe, {
      managed,
      streams: {} as ProfileStreams,
      companion: {
        stateRoot,
        profile,
        models: () => ({
          catalog: () => [],
          infer() {
            throw new Error('no models')
          },
        }),
      },
      hostGrants: pin(current, approved),
      describe,
      namespace() {
        const data = new Map<string, unknown>()
        return {
          get: (key) => data.get(key),
          set: (key, value) => data.set(key, value),
          delete: (key) => data.delete(key),
          entries: () => [...data].map(([key, value]) => ({ key, value })),
          transaction: (fn) => fn(),
        }
      },
    })
    const root = new Context()
    const origins = new WeakMap<Fiber, RowOrigin>()
    host.installRoot(root, { lookup: (fiber) => origins.get(fiber) })
    const stopped: string[] = []
    const handles = new Map<string, ProfileManagedHandle<ProfileManagedInit>>()
    await root.plugin((ctx) => {
      origins.set(ctx.fiber, row)
      for (const { id } of declaredCapabilities.managedServices)
        handles.set(
          id,
          ctx.profileRuntime.register({
            id,
            configSchema: {
              type: 'object',
              properties: { companion: { type: 'object' } },
              additionalProperties: false,
            },
            defaultConfig: { companion: { stateDirectory: 'forged' } },
            async start(init) {
              init.onShutdown(async (reason) => {
                stopped.push(`${id}:${reason}`)
                return { state: 'settled' }
              })
              init.ready()
              return init
            },
          }),
        )
    })
    await managed.publish()
    const app = handles.get('skypilot')
    const sibling = handles.get('sibling')
    assert.isDefined(app)
    assert.isDefined(sibling)
    return {
      managed,
      stopped,
      app,
      sibling,
      reactivate() {
        epoch = 'next'
      },
    }
  }
  try {
    const other = await mount('unapproved', { ...release, commit: 'b'.repeat(40) })
    expect(await other.app.get()).not.toHaveProperty('companion')
    const first = await mount('first')
    expect(await first.sibling.get()).not.toHaveProperty('companion')
    const init = await first.app.get()
    expect(init.bundledApp).toBeUndefined()
    assert.isDefined(init.companion)
    const { stateDirectory } = init.companion
    expect(dirname(stateDirectory)).toBe(stateRoot)
    if (process.platform !== 'win32') expect(statSync(stateDirectory).mode & 0o777).toBe(0o700)
    init.assertCurrent()
    init.companion.assertActive()
    await first.managed.retireDropped([{ id: row.rowId, disabled: true }])
    expect(init.signal.aborted).toBe(true)
    expect(() => init.assertCurrent()).toThrow()
    expect(() => init.companion?.assertActive()).toThrow()
    expect(first.stopped).toEqual(['skypilot:disable'])
    await first.managed.publish()
    const restarted = await first.app.get()
    expect(restarted.companion?.stateDirectory).toBe(stateDirectory)
    const second = await mount('second')
    const separate = await second.app.get()
    assert.isDefined(separate.companion)
    expect(separate.companion.stateDirectory).not.toBe(stateDirectory)
    second.reactivate()
    expect(() => separate.assertCurrent()).toThrow()
    expect(() => separate.companion?.assertActive()).toThrow()
    await expect(second.app.get()).rejects.toThrow()
    await second.managed.publish()
    expect(separate.signal.aborted).toBe(true)
    expect((await second.app.get()).companion?.stateDirectory).toBe(separate.companion.stateDirectory)
    await second.managed.close()
    expect(second.stopped).toContain('skypilot:exit')
    if (process.platform !== 'win32') {
      chmodSync(stateDirectory, 0o755)
      await first.managed.publish('upgrade', true)
      await expect(first.app.get()).rejects.toThrow()
      chmodSync(stateDirectory, 0o700)
      await first.managed.publish('upgrade', true)
    }
    const active = await first.app.get()
    assert.isDefined(active.companion)
    pkg.enabled = false
    active.companion.assertActive()
    expect(() => active.assertCurrent()).toThrow()
    await first.managed.publish('disable')
    expect(active.signal.aborted).toBe(true)
    expect(() => active.companion?.assertActive()).toThrow()
    await expect(first.app.get()).rejects.toThrow()
  } finally {
    for (const managed of managers) await managed.close()
  }
})

it('grants only the explicitly approved market companion and rechecks trust, activation and disk bytes', () => {
  const { row, pkg, current, release, pin, installed, entry } = companionFixture()
  expect(authority.pinOptionalBundledRowGrants([pkg], () => current)(row)).toEqual({})
  const grant = pin(current)
  expect(grant(row)).toEqual({ companion: 'skypilot' })
  expect(grant({ ...row, exportName: 'other' })).toEqual({})
  expect(grant({ ...row, rowId: 'ext:example.companion/other' })).toEqual({})
  expect(grant({ ...row, snapshotId: 'old' })).toEqual({})
  expect(pin({ ...current, enabled: false })(row)).toEqual({})
  expect(pin({ ...current, trusted: false })(row)).toEqual({})
  pkg.enabled = false
  expect(grant(row)).toEqual({})
  pkg.enabled = true
  expect(installedCompanionRelease(installed)).toBeUndefined()
  expect(installedCompanionRelease(installed, [release])).toEqual(release)
  expect(installedCompanionRelease({ ...installed, enabled: false }, [release])).toBeUndefined()
  expect(installedCompanionRelease({ ...installed, trusted: false }, [release])).toBeUndefined()
  writeFileSync(entry, 'export const main = 2')
  utimesSync(entry, 1, 1)
  expect(grant(row)).toEqual({})
  expect(installedCompanionRelease(installed, [release])).toBeUndefined()
})

it('admits signed companion updates under the same publisher and capabilities, including rollback', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const { installed, release, entry } = companionFixture()
  const root = dirname(entry)
  const publisherKey = publicKey.export({ format: 'jwk' }).x
  assert.isDefined(publisherKey)
  const policy = { ...release, publisherKey }
  const manifest = join(root, 'package.json')
  const original = JSON.parse(readFileSync(manifest, 'utf8'))
  const signature = join(root, 'dist/companion.sig')
  mkdirSync(dirname(signature))
  for (const version of ['0.1.1', '2.0.0', '0.1.1']) {
    const commit = (version === '0.1.1' ? 'b' : 'c').repeat(40)
    const source = { type: 'git' as const, ref: `git:https://github.com/${release.repository}.git#${commit}` }
    writeFileSync(manifest, JSON.stringify({ ...original, version }))
    writeFileSync(entry, `export const main = '${version}'`)
    const payload = hashDirectory(root, { exclude: ['dist/companion.sig'] })
    const message = Buffer.from(`skypilot-agh-plugin-v1:${version}:${release.capabilityHash}:${payload}`)
    function candidate() {
      const integrity = hashDirectory(root, { exclude: [] })
      return {
        ...installed,
        entry: { ...installed.entry, version, source, integrity, treeIntegrity: integrity },
      }
    }
    writeFileSync(signature, sign(null, message, privateKey))
    const updated = candidate()
    expect(installedCompanionRelease(updated, [policy])).toMatchObject({
      version,
      commit,
      integrity: updated.entry.integrity,
    })
    expect(installedCompanionRelease(updated, [release])).toBeUndefined()
    expect(
      installedCompanionRelease(updated, [{ ...policy, capabilityHash: '0'.repeat(64) }]),
    ).toBeUndefined()
    expect(installedCompanionRelease(updated, [{ ...policy, repository: 'other/fork' }])).toBeUndefined()
    expect(installedCompanionRelease({ ...updated, trusted: false }, [policy])).toBeUndefined()
    expect(installedCompanionRelease({ ...updated, enabled: false }, [policy])).toBeUndefined()
    writeFileSync(signature, sign(null, message, generateKeyPairSync('ed25519').privateKey))
    expect(installedCompanionRelease(candidate(), [policy])).toBeUndefined()
    writeFileSync(signature, sign(null, message, privateKey))
    writeFileSync(entry, 'export const main = 0')
    expect(installedCompanionRelease(candidate(), [policy])).toBeUndefined()
    rmSync(signature)
    expect(installedCompanionRelease(candidate(), [policy])).toBeUndefined()
  }

  // Reviewed contract evolution: pinned 0.1.0 remains strict, while signedUpdate admits only reviewed new capability digests.
  type Capabilities = NonNullable<InstalledPackage['entry']['declaredCapabilities']>
  type ServiceCapability = NonNullable<Capabilities['services']>[number]
  const configGetService: ServiceCapability = {
    name: 'skypilot.config.get',
    scope: 'profile',
    kind: 'query',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: {
        manualOffTargets: { type: 'array' },
        reasoningEffort: { enum: ['low', 'medium', 'high', 'off'] },
      },
      additionalProperties: false,
    },
    timeoutMs: 30000,
    maxResultBytes: 65536,
  }
  const newCapabilities: Capabilities = {
    ...installed.entry.declaredCapabilities,
    services: [configGetService],
  }
  const intermediateCapabilities: Capabilities = {
    ...installed.entry.declaredCapabilities,
    services: [
      {
        ...configGetService,
        outputSchema: {
          type: 'object',
          properties: { reasoningEffort: { enum: ['low', 'medium', 'high', 'off'] } },
          additionalProperties: false,
        },
      },
    ],
  }
  const reviewedHash = capabilityHash({ declaredCapabilities: newCapabilities, dependencies: {} })
  const unreviewedHash = capabilityHash({ declaredCapabilities: intermediateCapabilities, dependencies: {} })
  expect(reviewedHash).not.toBe(release.capabilityHash)
  expect(unreviewedHash).not.toBe(reviewedHash)
  const upgradedPolicy: ApprovedCompanionRelease = {
    ...policy,
    signedUpdateCapabilityHashes: [reviewedHash],
  }

  // Pinned 0.1.0 spoofing the new capabilityHash is rejected even with upgradedPolicy.
  expect(
    installedCompanionRelease({ ...installed, capabilityHash: reviewedHash }, [upgradedPolicy]),
  ).toBeUndefined()

  const buildSigned = (
    version: string,
    commitChar: string,
    declaredCapabilities: Capabilities,
    capHash: string,
    signer = privateKey,
    repo = release.repository,
  ): InstalledPackage => {
    const commit = commitChar.repeat(40)
    const source = { type: 'git' as const, ref: `git:https://github.com/${repo}.git#${commit}` }
    const plugins = [{ ...original.agnes.plugins[0], capabilities: declaredCapabilities }]
    writeFileSync(manifest, JSON.stringify({ ...original, version, agnes: { plugins } }))
    writeFileSync(entry, `export const main = '${version}:${commitChar}'`)
    rmSync(signature, { force: true })
    const payload = hashDirectory(root, { exclude: ['dist/companion.sig'] })
    const msg = Buffer.from(`skypilot-agh-plugin-v1:${version}:${capHash}:${payload}`)
    writeFileSync(signature, sign(null, msg, signer))
    const integrity = hashDirectory(root, { exclude: [] })
    return {
      ...installed,
      capabilityHash: capHash,
      entry: {
        ...installed.entry,
        version,
        source,
        integrity,
        treeIntegrity: integrity,
        declaredCapabilities,
      },
    }
  }

  const v1New = buildSigned('0.1.1', 'd', newCapabilities, reviewedHash)
  // Old policy without signedUpdateCapabilityHashes rejects the new contract even with a valid publisher signature.
  expect(installedCompanionRelease(v1New, [policy])).toBeUndefined()
  // Upgraded policy admits the reviewed contract and returns the candidate's capabilityHash, version, and treeIntegrity.
  expect(installedCompanionRelease(v1New, [upgradedPolicy])).toMatchObject({
    version: '0.1.1',
    commit: 'd'.repeat(40),
    integrity: v1New.entry.integrity,
    treeIntegrity: v1New.entry.treeIntegrity,
    capabilityHash: reviewedHash,
  })
  // Future version + commit under the same reviewed contract passes without modifying the allowlist.
  const v2New = buildSigned('0.1.2', 'e', newCapabilities, reviewedHash)
  expect(installedCompanionRelease(v2New, [upgradedPolicy])).toMatchObject({
    version: '0.1.2',
    commit: 'e'.repeat(40),
    capabilityHash: reviewedHash,
  })
  // Unreviewed/intermediate capabilityHash with valid signature is rejected.
  const vIntermediate = buildSigned('0.1.3', 'f', intermediateCapabilities, unreviewedHash)
  expect(installedCompanionRelease(vIntermediate, [upgradedPolicy])).toBeUndefined()
  // Wrong publisher key, wrong repository, another package/publisher, post-sign tamper, tree mismatch, or missing signature all reject.
  const wrongKey = buildSigned(
    '0.1.4',
    '1',
    newCapabilities,
    reviewedHash,
    generateKeyPairSync('ed25519').privateKey,
  )
  expect(installedCompanionRelease(wrongKey, [upgradedPolicy])).toBeUndefined()
  const wrongRepo = buildSigned('0.1.4', '1', newCapabilities, reviewedHash, privateKey, 'other/fork')
  expect(installedCompanionRelease(wrongRepo, [upgradedPolicy])).toBeUndefined()
  const validAgain = buildSigned('0.1.4', '1', newCapabilities, reviewedHash)
  const otherPublisherKey = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x
  assert.isDefined(otherPublisherKey)
  expect(
    installedCompanionRelease(validAgain, [
      {
        ...upgradedPolicy,
        packageId: '@other/companion',
        publisherKey: otherPublisherKey,
      },
    ]),
  ).toBeUndefined()
  expect(
    installedCompanionRelease(
      { ...validAgain, entry: { ...validAgain.entry, treeIntegrity: `sha256-${'0'.repeat(64)}` } },
      [upgradedPolicy],
    ),
  ).toBeUndefined()
  writeFileSync(entry, 'export const main = "tampered"')
  expect(installedCompanionRelease(validAgain, [upgradedPolicy])).toBeUndefined()
  rmSync(signature, { force: true })
  expect(installedCompanionRelease(validAgain, [upgradedPolicy])).toBeUndefined()
})

it('denies a same-name fork, unreviewed commit, short pin or mismatched release evidence', () => {
  const { row, pkg, current, release, pin, installed } = companionFixture()
  for (const change of [
    { repository: 'other/agh-plugin-companion' },
    { commit: 'b'.repeat(40) },
    { version: '0.2.0' },
    { packageId: '@other/companion' },
    { integrity: `sha256-${'b'.repeat(64)}` },
    { treeIntegrity: `sha256-${'b'.repeat(64)}` },
    { capabilityHash: 'b'.repeat(64) },
    { rowId: 'ext:example.companion/other' },
    { exportName: 'other' },
  ]) {
    const other = { ...release, ...change }
    expect(pin(current, other)(row)).toEqual({})
    expect(installedCompanionRelease(installed, [other])).toBeUndefined()
  }
  const changed = { ...current.snapshot, capabilityHash: 'b'.repeat(64) }
  expect(
    pin({ ...current, snapshot: changed }, { ...release, capabilityHash: changed.capabilityHash })(row),
  ).toEqual({})
  const commit = 'a'.repeat(8)
  pkg.source = pkg.source.replace(release.commit, commit)
  const snapshot = { ...current.snapshot, source: parseSource(pkg.source) }
  expect(pin({ ...current, snapshot }, { ...release, commit })(row)).toEqual({})
})
