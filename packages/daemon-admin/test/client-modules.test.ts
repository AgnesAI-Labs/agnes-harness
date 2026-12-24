import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { InstalledInventory, InstalledPackage, PackageManager } from '@agnes/package-manager'
import { createPackageManager, hashDirectory, RuntimeGenerationSnapshotStore } from '@agnes/package-manager'
import {
  buildRuntimeTarget,
  createPluginRow,
  decodeRuntimeTargetArtifact,
  encodeRuntimeTargetArtifact,
} from '@agnes/plugin-runtime/host'
import { type ClientContribution, projectClientModuleRows } from '@agnes/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { admissionDigest } from '../src/packages/client-admission.js'
import {
  type ClientModulesChanged,
  createClientModuleRegistry as createRegistry,
  runtimeArtifactsFromStore,
} from '../src/packages/client-modules.js'
import { createPackageAdminService, type PackageActivationObservation } from '../src/packages/handler.js'
import { FilePackageOperationStore } from '../src/packages/operations.js'
import { previewRole, roleDigest } from '../src/packages/role-selection.js'

// Keep the abortable promise timer on the same fake clock as the asset reads.
vi.mock('node:timers/promises', async (original) => {
  const timers = await original<typeof import('node:timers/promises')>()
  return {
    ...timers,
    setTimeout: (ms: number, value: unknown, options?: { signal?: AbortSignal }) => {
      if (!vi.isFakeTimers()) return timers.setTimeout(ms, value, options)
      const signal = options?.signal
      if (signal?.aborted) return Promise.reject(signal.reason)
      return new Promise((resolve, reject) => {
        const abort = () => {
          clearTimeout(timer)
          reject(signal?.reason)
        }
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', abort)
          resolve(value)
        }, ms)
        signal?.addEventListener('abort', abort, { once: true })
      })
    },
  }
})

const installedAt = '2026-11-26T00:00:00.000Z'

const roots: string[] = []
const fixtureIdentities = new Set<string>()
const fixtureName = /^(?:acme\/(?:panel|second)|@agnes-examples\/client-panel|@acme\/panel)$/

// Promise.withResolvers is ES2024; the repository compiles against ES2023.
const deferred = () => {
  let resolve = (): void => undefined
  const promise = new Promise<void>((done) => {
    resolve = () => done()
  })
  return { promise, resolve }
}

function createClientModuleRegistry(options: Parameters<typeof createRegistry>[0]) {
  const registry = createRegistry({
    releaseEvidence: (tree, archive) => {
      const identity = `${tree.integrity}:${tree.treeIntegrity}:${tree.capabilityHash}`
      const expectedSource =
        tree.source?.ref === 'file:./synthetic' || tree.source?.ref === 'file:./installed'
      if (
        fixtureName.test(tree.packageId) &&
        (expectedSource || (archive && !tree.source)) &&
        fixtureIdentities.has(identity)
      )
        return identity
      return undefined
    },
    ...options,
  })
  return {
    ...registry,
    read: (
      input: Omit<Parameters<typeof registry.read>[0], 'purpose'> & {
        purpose?: Parameters<typeof registry.read>[0]['purpose']
      },
    ) => registry.read({ purpose: 'document', ...input }),
  }
}

afterEach(() => {
  fixtureIdentities.clear()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agnes-client-modules-'))
  roots.push(root)
  const packageDirectory = join(root, 'installed')
  const snapshots = join(root, 'snapshots')
  mkdirSync(join(packageDirectory, 'dist'), { recursive: true })
  writeFileSync(join(packageDirectory, 'dist', 'index.js'), 'export const value = "v1"\n')
  writeFileSync(join(packageDirectory, 'dist', 'index.css'), '.panel { color: red }\n')
  return { root, packageDirectory, snapshots }
}

function installed(input: {
  directory: string
  integrity?: string
  enabled?: boolean
  trusted?: boolean
  blockers?: InstalledPackage['blockers']
  backend?: boolean
  entry?: string
  styles?: string[]
  slots?: string[]
  intelligentComponents?: import('@agnes/protocol').ClientContribution['intelligentComponents']
  publicConfig?: Record<string, unknown>
  services?: string[]
  slotCatalogVersion?: string
  requiresBackendRows?: string[]
  lifetime?: 'profile' | 'session'
  homeEntries?: import('@agnes/protocol').HomeContributionDeclaration[]
  assets?: string[]
}): InstalledPackage {
  const integrity = input.integrity ?? `sha256-${'1'.repeat(64)}`
  const treeIntegrity = hashDirectory(input.directory, { exclude: [] })
  fixtureIdentities.add(`${integrity}:${treeIntegrity}:capability`)
  return {
    id: 'acme/panel',
    directory: input.directory,
    entry: {
      integrity,
      treeIntegrity,
      version: '1.0.0',
      source: { type: 'file', ref: 'file:./synthetic' },
      trust: 'trusted',
      license: 'MIT',
      state: {
        installed: installedAt,
        trusted: input.trusted === false ? null : installedAt,
        enabled: input.enabled ?? true,
      },
      dependencies: {},
      previous: null,
    },
    capabilityHash: 'capability',
    enabled: input.enabled ?? true,
    trusted: input.trusted ?? true,
    blockers: input.blockers ?? [],
    verifiedRollbackTarget: null,
    contributions: [
      {
        kind: 'extension',
        id: 'acme/panel',
        path: './agnes.extension.json',
        apiRange: '*',
        capabilities: input.backend ? { ui: true, tools: { prefix: 'panel_' } } : { ui: true },
        client: {
          ...(input.intelligentComponents ? { intelligentComponents: input.intelligentComponents } : {}),
          ...(input.requiresBackendRows ? { requiresBackendRows: input.requiresBackendRows } : {}),
          ...(input.lifetime ? { lifetime: input.lifetime } : {}),
          ...(input.homeEntries ? { homeEntries: input.homeEntries } : {}),
          ...(input.assets ? { assets: input.assets } : {}),
          entry: input.entry ?? 'dist/index.js',
          styles: input.styles ?? ['dist/index.css'],
          slots: input.slots ?? ['workbench.panel'],
          ...(input.publicConfig === undefined ? {} : { publicConfig: input.publicConfig }),
          ...(input.slotCatalogVersion === undefined ? {} : { slotCatalogVersion: input.slotCatalogVersion }),
          services: input.services ?? [],
          projections: [],
        },
      },
    ],
  }
}

function inventory(row: InstalledPackage): InstalledInventory {
  return { profile: 'local-dev', hash: 'inventory', packages: [row] }
}

const running = (integrity: string): PackageActivationObservation => ({
  actual: 'running',
  actualIntegrity: integrity,
})

async function archivedFixture(
  files: ReturnType<typeof fixture>,
  clients: readonly ClientContribution[],
): Promise<InstalledPackage> {
  const ids = clients.map((_, index) => `ext:archive/client-${index}`)
  const { root, packageDirectory } = files
  const descriptors = clients.map((client, index) => {
    const relative = index === 0 ? '' : `client-${index}/`
    const path = `./${relative}agnes.client.json`
    if (relative) {
      mkdirSync(join(packageDirectory, relative), { recursive: true })
      cpSync(join(packageDirectory, 'dist'), join(packageDirectory, relative, 'dist'), { recursive: true })
    }
    writeFileSync(join(packageDirectory, path), JSON.stringify({ client }))
    return { rowId: ids[index], path }
  })
  writeFileSync(join(packageDirectory, 'index.mjs'), 'export const client = { apply() {} }\n')
  writeFileSync(
    join(packageDirectory, 'package.json'),
    JSON.stringify({
      name: '@acme/panel',
      version: '1.0.0',
      license: 'MIT',
      exports: './index.mjs',
      agnes: {
        clientDescriptors: descriptors,
        plugins: ids.map((id, index) => ({
          id,
          export: `client-${index}`,
          apiRange: '^5.0.0',
          runtime: 'in-process',
          capabilities: { ui: true },
        })),
      },
    }),
  )
  const profile = join(root, 'profiles', 'local-dev')
  mkdirSync(profile, { recursive: true })
  const manager = createPackageManager({ dataDir: root, cwd: root, agnesVersion: '0.1.0' })
  const source = { type: 'file', ref: 'file:./installed' } satisfies InstalledPackage['entry']['source']
  const preview = await manager.inspect(profile, source)
  const capabilityHash = preview.capabilityHash
  if (!capabilityHash) throw new Error('Missing verified fixture capabilities')
  const treeIntegrity = hashDirectory(packageDirectory, { exclude: [] })
  fixtureIdentities.add(`${preview.integrity}:${treeIntegrity}:${capabilityHash}`)
  return {
    id: preview.id,
    directory: packageDirectory,
    entry: {
      source,
      version: preview.version,
      integrity: preview.integrity,
      treeIntegrity,
      trust: 'trusted',
      license: 'MIT',
      dependencies: preview.dependencies,
      state: { installed: installedAt, trusted: installedAt, enabled: true },
      previous: null,
      ...(preview.declaredCapabilities ? { declaredCapabilities: preview.declaredCapabilities } : {}),
    },
    capabilityHash,
    trusted: true,
    enabled: true,
    blockers: [],
    verifiedRollbackTarget: null,
    contributions: preview.contributions,
  }
}

function archivedArtifact(row: InstalledPackage, clientIds: readonly string[] = []) {
  const [web] = decodeRuntimeTargetArtifact(webArtifact(row.id, row.entry.integrity)).tree.rows
  if (!web) throw new Error('Missing Web fixture row')
  return buildRuntimeTarget({
    rows: [
      ...(clientIds.length ? clientIds.map((id) => ({ ...web, id: `web:${row.id}:${id}` })) : [web]),
      ...row.contributions.flatMap((item) =>
        item.kind === 'client' && 'rowId' in item && typeof item.rowId === 'string'
          ? [{ ...web, id: item.rowId, mountRevision: 'host-ordinary-row:v1' }]
          : [],
      ),
    ],
    resources: { mcp: [], skills: {} },
    resourceRevision: 'a'.repeat(64),
    compositeRevision: 'b'.repeat(64),
  })
}

function webArtifact(packageId: string, revision: string, disabled = false) {
  return encodeRuntimeTargetArtifact(
    buildRuntimeTarget({
      rows: [
        createPluginRow({
          id: `web:${packageId}`,
          plugin: `${packageId}@${revision}/client`,
          snapshotDigest: revision,
          exportName: 'client',
          entryRevision: revision,
          extrasRevision: 'none',
          mountRevision: 'host-web-row:v1',
          runtime: 'in-process',
          disabled,
        }),
      ],
      resources: { mcp: [], skills: {} },
      resourceRevision: 'a'.repeat(64),
      compositeRevision: 'b'.repeat(64),
    }),
  )
}

describe('client module immutable snapshots', () => {
  it.each(['same', 'different'])(
    'serves the session generation roster and assets after removal with %s archive revisions',
    async (revisions) => {
      const f = fixture()
      const client: ClientContribution = {
        entry: './dist/index.js',
        intelligentComponents: [
          {
            kind: '@acme/panel/diff@1',
            propsSchema: { type: 'object' },
            maxPropsBytes: 256,
            fallback: 'Use the preset table.',
            accessibility: { label: 'Differences', keyboard: true },
          },
        ],
      }
      const row = await archivedFixture(f, [client])
      const store = new RuntimeGenerationSnapshotStore(f.root)
      const archive = (pkg: InstalledPackage, generation: number) =>
        store.create(
          archivedArtifact(pkg),
          [
            {
              generation,
              trusted: true,
              snapshot: {
                snapshotId: pkg.entry.integrity,
                integrity: pkg.entry.integrity,
                profile: 'local-dev',
                packageId: pkg.id,
                version: pkg.entry.version,
                source: pkg.entry.source,
                treeIntegrity: hashDirectory(f.packageDirectory, { exclude: [] }),
                capabilityHash: pkg.capabilityHash,
                directory: f.packageDirectory,
                contributions: pkg.contributions,
              },
            },
          ],
          'test',
        )
      const snapshot = archive(row, 1)
      store.pin('old-session', snapshot.id, [])
      const originalSource = 'export const value = "v1"\n'
      const otherSource = revisions === 'same' ? originalSource : 'export const value = "v2"\n'
      if (revisions === 'different') writeFileSync(join(f.packageDirectory, 'dist', 'index.js'), otherSource)
      const another =
        revisions === 'same'
          ? store.create(decodeRuntimeTargetArtifact(snapshot.artifact), snapshot.sources, 'test')
          : archive(await archivedFixture(f, [client]), 2)
      store.pin('other-session', another.id, [])
      rmSync(f.packageDirectory, { recursive: true })
      const empty: InstalledInventory = { profile: 'local-dev', hash: 'empty', packages: [] }
      const registry = createClientModuleRegistry({ snapshotDirectory: () => f.snapshots })
      try {
        const input = {
          profile: 'local-dev',
          profileDirectory: f.root,
          inventory: empty,
          actual: async () => undefined,
          refreshInventory: async () => empty,
        }
        const [roster, currentRoster, otherRoster] = await Promise.all([
          registry.list({ ...input, sessionId: 'old-session' }),
          registry.list(input),
          registry.list({ ...input, sessionId: 'other-session' }),
        ])
        expect(currentRoster.modules).toEqual([])
        expect(roster.rows?.[0]?.binding?.availability).toBe('history-only')
        expect(roster.modules).toEqual([])
        const renderer = roster.rows?.[0]
        expect(renderer).toMatchObject({
          intelligentComponents: [{ kind: '@acme/panel/diff@1' }],
          rendererDataUrl: expect.stringContaining(`/plugins/generations/${snapshot.id}/`),
        })
        expect(renderer).not.toHaveProperty('entryUrl')
        expect(renderer).not.toHaveProperty('styleUrls')
        expect(renderer).not.toHaveProperty('documentAdmission')
        expect(otherRoster.revision).not.toBe(roster.revision)
        expect(otherRoster.rows?.[0]?.rendererDataUrl).toContain(`/plugins/generations/${another.id}/`)
        const path = renderer?.rendererDataUrl?.split('?')[0]
        const otherPath = otherRoster.rows?.[0]?.rendererDataUrl?.split('?')[0]
        const archiveDirectory = snapshot.sources[0]?.snapshot.directory
        if (!path || !otherPath || !archiveDirectory) throw new Error('missing generation fixture')
        expect(await registry.read({ ...input, path, purpose: 'document' })).toEqual({ found: false })
        const readRenderer = (path: string) =>
          registry.read({ ...input, path, purpose: 'isolated-component' })
        const rendererBytes = (source: string) => ({
          found: true,
          base64: Buffer.from(source).toString('base64'),
        })
        expect(await readRenderer(path)).toEqual(rendererBytes(originalSource))
        const archived = join(archiveDirectory, 'dist', 'index.js')
        const saved = readFileSync(archived)
        try {
          writeFileSync(archived, 'tampered after the roster was read')
          expect((await registry.list({ ...input, sessionId: 'old-session' })).rows).toEqual([])
          expect(await readRenderer(path)).toEqual({ found: false })
          expect(await readRenderer(otherPath)).toEqual(rendererBytes(otherSource))
        } finally {
          writeFileSync(archived, saved)
        }
        expect((await registry.list({ ...input, sessionId: 'old-session' })).rows).toHaveLength(1)
        expect(await readRenderer(path)).toEqual(rendererBytes(originalSource))
        expect((await registry.list(input)).modules).toEqual([])
        store.releaseSession('old-session')
        expect(await readRenderer(path)).toEqual({ found: false })
        expect(await readRenderer(otherPath)).toEqual(rendererBytes(otherSource))
      } finally {
        registry.close()
      }
    },
  )

  it('never exposes current-installation session intelligentComponents rows to an unpinned legacy session', async () => {
    const f = fixture()
    const row = await archivedFixture(f, [
      {
        id: 'profile-ui',
        entry: './dist/index.js',
        lifetime: 'profile',
        presentationRoles: ['navigation'],
        homeEntries: [{ id: 'alpha', placement: 'primary' }],
      },
      {
        id: 'session-components',
        entry: './dist/index.js',
        lifetime: 'session',
        intelligentComponents: [
          {
            kind: '@acme/panel/diff@1',
            propsSchema: { type: 'object' },
            maxPropsBytes: 256,
            fallback: 'Use the preset table.',
            accessibility: { label: 'Differences', keyboard: true },
          },
        ],
      },
    ])
    const current = inventory(row)
    const registry = createClientModuleRegistry({ snapshotDirectory: () => f.snapshots })
    try {
      const base = {
        profile: 'local-dev',
        profileDirectory: f.root,
        inventory: current,
        actual: async () => undefined,
        refreshInventory: async () => current,
      }
      const profileWide = await registry.list(base)
      expect(profileWide.rows?.some((item) => item.intelligentComponents?.length)).toBe(true)

      const unpinned = await registry.list({ ...base, sessionId: 'unpinned-legacy-session' })
      expect(unpinned.rows?.map((item) => item.binding?.lifetime)).toEqual(['profile'])
      expect(unpinned.rows?.some((item) => item.intelligentComponents?.length)).toBe(false)
      expect(unpinned.modules.every((mod) => mod.rowId === unpinned.rows?.[0]?.rowId)).toBe(true)
    } finally {
      registry.close()
    }
  })
  it('uses current profile entries beside historical session renderers and revokes only the global entry', async () => {
    const f = fixture()
    const row = await archivedFixture(f, [
      {
        id: 'profile-ui',
        entry: './dist/index.js',
        lifetime: 'profile',
        presentationRoles: ['navigation'],
        homeEntries: [{ id: 'alpha', placement: 'primary' }],
      },
      {
        id: 'history-ui',
        entry: './dist/index.js',
        lifetime: 'session',
      },
    ])
    const store = new RuntimeGenerationSnapshotStore(f.root)
    const artifact = archivedArtifact(row, ['profile-ui', 'history-ui'])
    const snapshot = store.create(
      artifact,
      [
        {
          generation: 1,
          trusted: true,
          snapshot: {
            snapshotId: row.entry.integrity,
            integrity: row.entry.integrity,
            profile: 'local-dev',
            packageId: row.id,
            version: '1.0.0',
            treeIntegrity: hashDirectory(f.packageDirectory, { exclude: [] }),
            capabilityHash: row.capabilityHash,
            directory: f.packageDirectory,
            contributions: row.contributions,
          },
        },
      ],
      'test',
    )
    store.pin('old-session', snapshot.id, [])
    let current = inventory(row)
    const registry = createClientModuleRegistry({ snapshotDirectory: () => f.snapshots })
    const input = () => ({
      profile: 'local-dev',
      profileDirectory: f.root,
      inventory: current,
      actual: async () => undefined,
      refreshInventory: async () => current,
    })
    try {
      const active = await registry.list({ ...input(), sessionId: 'old-session' })
      const global = active.rows?.find((row) => row.binding?.lifetime === 'profile')
      const preview = await previewRole(
        current.packages,
        'local-dev',
        'navigation',
        { packageId: row.id, clientId: 'profile-ui' },
        async () => true,
      )
      expect(global?.presentationRoleBindings?.navigation).toBe(roleDigest(preview))
      expect(
        projectClientModuleRows(active).rows?.find((row) => row.binding?.lifetime === 'profile')
          ?.presentationRoleBindings?.navigation,
      ).toBe(roleDigest(preview))
      expect(global?.entryUrl).not.toContain('/generations/')
      expect(active.rows?.find((row) => row.binding?.lifetime === 'session')?.entryUrl).toContain(
        '/generations/',
      )
      const generationEntry = active.rows?.find((row) => row.binding?.lifetime === 'session')?.entryUrl
      if (!global?.entryUrl || !generationEntry) throw new Error('Missing mixed release roster')
      expect(await registry.read({ ...input(), path: generationEntry })).toMatchObject({ found: true })
      expect(
        await registry.read({
          ...input(),
          path: global.entryUrl.replace('/plugins/', `/plugins/generations/${snapshot.id}/`),
        }),
      ).toEqual({ found: false })

      const thirdParty = fixture()
      const base = installed({ directory: thirdParty.packageDirectory, lifetime: 'profile' })
      const approved: InstalledPackage = {
        ...base,
        entry: { ...base.entry, source: { type: 'file', ref: 'file:./ordinary' } },
      }
      const declaration = approved.contributions[0]
      if (declaration?.kind !== 'extension' || !declaration.client)
        throw new Error('Missing approved fixture')
      const approvedInventory = { ...inventory(row), packages: [row, approved] }
      let consent: 'current' | 'withdrawn' | 'unavailable' = 'current'
      let onConsentCheck: (() => void) | undefined
      const profileInput = {
        ...input(),
        inventory: approvedInventory,
        refreshInventory: async () => approvedInventory,
        presentation: async () => ({
          revision: 17,
          grants: [
            {
              packageId: approved.id,
              rowId: `web:${approved.id}`,
              clientId: declaration.id,
              declarationDigest: admissionDigest(declaration.client),
              consent: 'reviewed',
              pages: ['home'],
              roles: [],
            },
          ],
          current: async () => {
            onConsentCheck?.()
            if (consent === 'unavailable') throw new Error('Presentation store read failed')
            return consent === 'current'
          },
        }),
      }
      const sessionInput = { ...profileInput, sessionId: 'old-session' }
      const notices: ClientModulesChanged[] = []
      registry.subscribe((event) => notices.push(event))
      const raceArchive = async (outcome: 'withdrawn' | 'unavailable') => {
        consent = 'current'
        const { promise: checked, resolve: signalCheck } = deferred()
        onConsentCheck = signalCheck
        const { promise: held, resolve: releaseArchive } = deferred()
        const originalRead = RuntimeGenerationSnapshotStore.prototype.readAsync
        const pauseArchive = vi
          .spyOn(RuntimeGenerationSnapshotStore.prototype, 'readAsync')
          .mockImplementation(async function (this: RuntimeGenerationSnapshotStore, id) {
            await held
            return originalRead.call(this, id)
          })
        const pending = registry.list(sessionInput)
        try {
          await checked
          consent = outcome
          releaseArchive()
          return await pending
        } finally {
          onConsentCheck = undefined
          releaseArchive()
          await pending.catch(() => undefined)
          pauseArchive.mockRestore()
        }
      }

      const unavailable = await raceArchive('unavailable')
      expect(projectClientModuleRows(unavailable).presentationAuthority).toBe('unavailable')
      expect(unavailable.rows?.map(({ packageId }) => packageId)).toEqual([row.id, row.id])
      expect(unavailable.modules.map(({ packageId }) => packageId)).toEqual([row.id, row.id])
      expect(notices).toEqual([])

      consent = 'current'
      const recovered = await registry.list(sessionInput)
      const restored = recovered.rows?.find((row) => row.packageId === approved.id)
      expect(restored?.documentAdmission?.kind).toBe('approved-presentation')
      expect(recovered).not.toHaveProperty('presentationAuthority')
      const profileRoster = await registry.list(profileInput)
      expect(notices.splice(0)).toEqual([
        { profile: profileInput.profile, revision: profileRoster.revision, reason: 'inventory' },
      ])
      if (!restored?.entryUrl) throw new Error('Missing restored approved entry')

      const withdrawn = await raceArchive('withdrawn')
      expect(withdrawn).not.toHaveProperty('presentationAuthority')
      expect(withdrawn.rows?.map(({ packageId }) => packageId)).toEqual([row.id, row.id])
      expect(withdrawn.modules.map(({ packageId }) => packageId)).toEqual([row.id, row.id])
      expect(unavailable.revision).not.toBe(withdrawn.revision)
      expect(notices).toHaveLength(1)
      expect(await registry.read({ ...sessionInput, path: restored.entryUrl })).toEqual({ found: false })
      current = inventory({ ...row, enabled: false })
      const disabled = await registry.list({ ...input(), sessionId: 'old-session' })
      expect(disabled.rows?.some((row) => row.binding?.lifetime === 'profile')).toBe(false)
      expect(disabled.rows?.find((row) => row.binding?.lifetime === 'session')?.binding?.availability).toBe(
        'history-only',
      )
      current = inventory(row)
      const enabled = await registry.list(input())
      expect(
        enabled.rows?.find((row) => row.binding?.lifetime === 'profile')?.binding?.activationId,
      ).not.toBe(global?.binding?.activationId)
    } finally {
      registry.close()
    }
  })

  it('does not restore a hidden sibling in legacy modules when two rows share an entry', async () => {
    const files = fixture()
    const base = installed({ directory: files.packageDirectory })
    const extension = base.contributions[0]
    if (extension?.kind !== 'extension' || !extension.client) throw new Error('Missing fixture client')
    const row = {
      ...base,
      contributions: [
        { ...extension, client: { ...extension.client, id: 'visible' } },
        { ...extension, id: 'acme/hidden', client: { ...extension.client, id: 'hidden' } },
      ],
    }
    const visible = `web:${row.id}:visible`
    const registry = createClientModuleRegistry({
      snapshotDirectory: () => files.snapshots,
      composition: () => ({ shell: { modules: [visible] } }),
    })
    try {
      const result = await registry.list({
        profile: 'local-dev',
        profileDirectory: files.root,
        inventory: inventory(row),
        actual: async () => undefined,
        refreshInventory: async () => inventory(row),
      })
      expect(result.rows?.map(({ rowId }) => rowId)).toEqual([visible])
      expect(result.modules.map(({ rowId }) => rowId)).toEqual([visible])
    } finally {
      registry.close()
    }
  })

  it('leaves a pinned generation registry its own staging when the profile registry prunes', async () => {
    const f = fixture()
    const row = installed({ directory: f.packageDirectory })
    const store = new RuntimeGenerationSnapshotStore(f.root)
    const snapshot = store.create(
      decodeRuntimeTargetArtifact(webArtifact(row.id, row.entry.integrity)),
      [
        {
          generation: 1,
          trusted: true,
          snapshot: {
            snapshotId: row.entry.integrity,
            integrity: row.entry.integrity,
            profile: 'local-dev',
            packageId: row.id,
            version: '1.0.0',
            treeIntegrity: hashDirectory(f.packageDirectory, { exclude: [] }),
            capabilityHash: row.capabilityHash,
            directory: f.packageDirectory,
            contributions: row.contributions,
          },
        },
      ],
      'test',
    )
    store.pin('old-session', snapshot.id, [])
    const staging = join(f.snapshots, 'generations', snapshot.id, '_staging-child')
    mkdirSync(join(staging, 'dist'), { recursive: true })
    writeFileSync(join(staging, 'dist', 'index.js'), 'export const value = "staged"\n')
    const empty: InstalledInventory = { profile: 'local-dev', hash: 'empty', packages: [] }
    const registry = createClientModuleRegistry({ snapshotDirectory: () => f.snapshots })
    try {
      await registry.list({
        profile: 'local-dev',
        profileDirectory: f.root,
        inventory: empty,
        actual: async () => undefined,
        refreshInventory: async () => empty,
      })
      expect(existsSync(staging)).toBe(true)
    } finally {
      registry.close()
    }
  })
  it.each([
    { crossPackage: false, hostPrivate: false },
    { crossPackage: true, hostPrivate: false },
    { crossPackage: true, hostPrivate: true },
  ])(
    'binds client activation to its declared backend dependency ($crossPackage cross-package, $hostPrivate Host-private)',
    async ({ crossPackage, hostPrivate }) => {
      const files = fixture()
      const base = installed({ directory: files.packageDirectory, backend: true })
      const owner = 'plugin/0123456789abcdef'
      const row = {
        ...base,
        contributions: [
          {
            kind: 'client' as const,
            id: owner,
            rowId: 'ext:acme/panel',
            path: './agnes.client.json',
            client: {
              entry: './dist/index.js',
              services: ['panel.search'],
              streams: ['panel.events'],
              ...(crossPackage ? { requiresBackendRows: ['ext:community/feature'] } : {}),
            },
          },
        ],
      } as InstalledPackage
      const web = decodeRuntimeTargetArtifact(webArtifact(row.id, row.entry.integrity)).tree.rows[0]
      if (!web) throw new Error('missing web row')
      const backend = createPluginRow({
        id: 'ext:acme/panel',
        plugin: `${row.id}@${row.entry.integrity}/panel`,
        snapshotDigest: row.entry.integrity,
        exportName: 'panel',
        entryRevision: row.entry.integrity,
        extrasRevision: 'none',
        mountRevision: 'host-ordinary-row:v1',
        runtime: 'in-process',
      })
      const dependency = {
        ...backend,
        id: 'ext:community/feature',
        plugin: `community/feature@${row.entry.integrity}/main`,
      }
      let backendDisabled = false
      const artifact = () =>
        encodeRuntimeTargetArtifact(
          buildRuntimeTarget({
            rows: [
              web,
              { ...backend, disabled: !crossPackage && backendDisabled },
              ...(crossPackage && !hostPrivate ? [{ ...dependency, disabled: backendDisabled }] : []),
            ],
            resources: { mcp: [], skills: {} },
            resourceRevision: 'a'.repeat(64),
            compositeRevision: 'b'.repeat(64),
          }),
        )
      const registry = createClientModuleRegistry({
        snapshotDirectory: () => files.snapshots,
        runtimeArtifacts: () => ({
          desired: artifact(),
          lastGood: artifact(),
          ...(hostPrivate ? { activeBackendRows: new Set(backendDisabled ? [] : [dependency.id]) } : {}),
        }),
      })
      const roster = await registry.list({
        profile: 'local-dev',
        profileDirectory: files.root,
        inventory: inventory(row),
        actual: async () => running(row.entry.integrity),
        refreshInventory: async () => inventory(row),
      })
      expect(roster.rows).toMatchObject([
        {
          moduleName: owner,
          extIds: [owner],
          services: ['panel.search'],
          streams: ['panel.events'],
          phase: 'ready',
        },
      ])
      backendDisabled = true
      const disabled = await registry.list({
        profile: 'local-dev',
        profileDirectory: files.root,
        inventory: inventory(row),
        actual: async () => running(row.entry.integrity),
        refreshInventory: async () => inventory(row),
      })
      expect(disabled.rows).toEqual([])
      backendDisabled = false
      const restored = await registry.list({
        profile: 'local-dev',
        profileDirectory: files.root,
        inventory: inventory(row),
        actual: async () => running(row.entry.integrity),
        refreshInventory: async () => inventory(row),
      })
      expect(restored.rows).toHaveLength(1)
      registry.close()
    },
  )

  it('projects desired, previous, and lastGood runtime artifacts for supervisor wiring', () => {
    const desired = webArtifact('acme/panel', `sha256-${'1'.repeat(64)}`)
    const previous = webArtifact('acme/panel', `sha256-${'2'.repeat(64)}`)
    const lastGood = webArtifact('acme/panel', `sha256-${'3'.repeat(64)}`)
    const store = { desired: () => desired, previous: () => previous, lastGood: () => lastGood }

    expect(runtimeArtifactsFromStore(store)).toEqual({ desired, previous, lastGood })
    expect(runtimeArtifactsFromStore(undefined)).toBeUndefined()
    let acknowledged = { digest: lastGood.digest, generation: 7 }
    let currentDesired = lastGood
    let ok = true
    const qualified = {
      ...store,
      desired: () => currentDesired,
      acknowledged: () => acknowledged,
      report: () => ({
        hash: 'confirmed',
        ok,
        rows: [
          { id: 'ext:host/feature', state: 'active' as const },
          { id: 'ext:host/disabled', state: 'disabled' as const },
          { id: 'web:client', state: 'active' as const },
        ],
      }),
    }
    expect(runtimeArtifactsFromStore(qualified, 7)?.activeBackendRows).toEqual(new Set(['ext:host/feature']))
    expect(runtimeArtifactsFromStore(qualified, 8)?.activeBackendRows).toBeUndefined()
    acknowledged = { digest: previous.digest, generation: 7 }
    expect(runtimeArtifactsFromStore(qualified, 7)?.activeBackendRows).toBeUndefined()
    acknowledged = { digest: lastGood.digest, generation: 7 }
    currentDesired = desired
    expect(runtimeArtifactsFromStore(qualified, 7)?.activeBackendRows).toBeUndefined()
    currentDesired = lastGood
    ok = false
    expect(runtimeArtifactsFromStore(qualified, 7)?.activeBackendRows).toBeUndefined()
  })

  it('revokes snapshots for an inventory-blocked package instead of serving stale bytes', async () => {
    const files = fixture()
    const row = installed({ directory: files.packageDirectory })
    const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })
    const input = {
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: inventory(row),
      actual: async () => undefined,
      refreshInventory: async () => inventory(row),
    }
    const first = await registry.list(input)
    expect(first.modules).toHaveLength(1)
    const blocked = installed({
      directory: files.packageDirectory,
      blockers: [{ code: 'incompatible', references: ['reserved-row-id:web:'] }],
    })
    const module = first.modules[0]
    if (!module) throw new Error('missing ready client module')
    const paths = [module.entryUrl, ...module.styleUrls]
    expect(await Promise.all(paths.map((path) => registry.read({ ...input, path })))).toEqual(
      paths.map(() => expect.objectContaining({ found: true })),
    )
    const reading = registry.read({ ...input, path: module.entryUrl })
    const blockedInput = {
      ...input,
      inventory: inventory(blocked),
      refreshInventory: async () => inventory(blocked),
    }
    // A queued revocation is a new observation: later reads must not join the older preparation.
    const revoking = registry.refresh(blockedInput, 'trust', row.id)
    const refused = registry.read({ ...blockedInput, path: module.entryUrl })
    const [, revoked] = await Promise.all([reading, revoking])
    expect(await refused).toEqual({ found: false })
    expect(revoked.modules).toEqual([])
    expect(revoked.statuses).toEqual([])
    expect(existsSync(join(files.snapshots, row.id, row.entry.integrity))).toBe(false)
    expect(
      await registry.read({
        ...input,
        inventory: inventory(blocked),
        path: first.modules[0]?.entryUrl ?? '',
      }),
    ).toEqual({
      found: false,
    })
    registry.close()
  })

  it('publishes a UI-only package, returns route bytes, and reports restart recovery', async () => {
    const files = fixture()
    const row = installed({ directory: files.packageDirectory })
    const events: string[] = []
    const registry = createClientModuleRegistry({
      snapshotDirectory: () => files.snapshots,
      changed: (event) => events.push(event.reason),
    })
    const input = {
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: inventory(row),
      actual: async () => undefined,
      refreshInventory: async () => inventory(row),
    }

    const roster = await registry.list(input)
    expect(roster.modules).toHaveLength(1)
    expect(roster.modules[0]).toMatchObject({
      packageId: 'acme/panel',
      revision: row.entry.integrity,
      entryUrl: `/plugins/acme/panel/${row.entry.integrity}/dist/index.js`,
      styleUrls: [`/plugins/acme/panel/${row.entry.integrity}/dist/index.css`],
      slots: ['workbench.panel'],
      extIds: [],
    })
    expect(roster.modules[0]?.contentDigest).toMatch(/^sha256-[a-f0-9]{64}$/)
    const manifest = JSON.parse(
      readFileSync(
        join(files.snapshots, 'acme', 'panel', encodeURIComponent(row.entry.integrity), '_snapshot.json'),
        'utf8',
      ),
    ) as { version: number; contentDigest: string; rows: Array<Record<string, unknown>> }
    expect(manifest).toMatchObject({
      version: 2,
      contentDigest: roster.modules[0]?.contentDigest,
      rows: [
        {
          rowId: 'web:acme/panel',
          entry: 'dist/index.js',
          styles: ['dist/index.css'],
          parentChildVersion: 'dsh-parent-child/v1',
          contentDigest: roster.modules[0]?.contentDigest,
        },
      ],
    })
    expect(roster.statuses).toEqual([
      {
        packageId: 'acme/panel',
        installedRevision: row.entry.integrity,
        backendRevision: null,
        state: 'ready',
      },
    ])
    expect(events).toEqual(['rebuilt'])
    const stateFile = join(files.snapshots, '_client-modules.json')
    utimesSync(stateFile, new Date(0), new Date(0))
    expect((await registry.list(input)).modules).toEqual(roster.modules)
    expect(statSync(stateFile).mtimeMs).toBe(0)
    const module = roster.modules[0]
    if (!module) throw new Error('missing ready client module')
    expect(await registry.read({ ...input, path: module.entryUrl })).toEqual({
      found: true,
      base64: Buffer.from('export const value = "v1"\n').toString('base64'),
    })

    const restartedEvents: string[] = []
    const restarted = createClientModuleRegistry({
      snapshotDirectory: () => files.snapshots,
      changed: (event) => restartedEvents.push(event.reason),
    })
    expect((await restarted.list(input)).modules).toEqual(roster.modules)
    expect(restartedEvents).toEqual(['rebuilt'])
    registry.close()
    restarted.close()
  })

  it('uses lastGood/desired web rows for the roster and fails closed on trust revocation', async () => {
    const files = fixture()
    const row = installed({ directory: files.packageDirectory, enabled: false })
    const artifact = webArtifact(row.id, row.entry.integrity)
    const registry = createClientModuleRegistry({
      snapshotDirectory: () => files.snapshots,
      runtimeArtifacts: () => ({ desired: artifact, lastGood: artifact }),
    })
    const input = {
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: inventory(row),
      actual: async () => undefined,
      refreshInventory: async () => inventory(row),
    }
    const fromTree = await registry.list(input)
    expect(fromTree.modules).toHaveLength(1)
    const untrusted = installed({ directory: files.packageDirectory, enabled: false, trusted: false })
    const revoked = await registry.list({ ...input, inventory: inventory(untrusted) })
    expect(revoked.modules).toEqual([])
    const module = fromTree.modules[0]
    if (!module) throw new Error('missing tree-selected module')
    expect(await registry.read({ ...input, inventory: inventory(untrusted), path: module.entryUrl })).toEqual(
      {
        found: false,
      },
    )
    registry.close()
  })

  it('keeps a scoped package whose name begins with client in the artifact-derived roster', async () => {
    const files = fixture()
    const base = installed({ directory: files.packageDirectory, enabled: false })
    const packageId = '@agnes-examples/client-panel'
    const row = {
      ...base,
      id: packageId,
      contributions: base.contributions.map((contribution) =>
        contribution.kind === 'extension' ? { ...contribution, id: 'examples/client-panel' } : contribution,
      ),
    } as InstalledPackage
    const artifact = webArtifact(packageId, row.entry.integrity)
    const registry = createClientModuleRegistry({
      snapshotDirectory: () => files.snapshots,
      runtimeArtifacts: () => ({ desired: artifact, lastGood: artifact }),
    })
    const roster = await registry.list({
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: inventory(row),
      actual: async () => undefined,
      refreshInventory: async () => inventory(row),
    })
    expect(roster.rows ?? []).toHaveLength(1)
    expect(roster.rows?.[0]).toMatchObject({ packageId, phase: 'ready', enabled: true })
    registry.close()
  })

  it.each([false, true])(
    'publishes immutable resources for two clients across dependency activation (%s)',
    async (dependencyMode) => {
      const files = fixture()
      writeFileSync(
        join(files.packageDirectory, 'dist', 'secondary.js'),
        'export const value = "secondary"\n',
      )
      writeFileSync(join(files.packageDirectory, 'dist', 'secondary.css'), '.secondary { color: blue }\n')
      const base = installed({ directory: files.packageDirectory })
      const primary = base.contributions[0]
      if (primary?.kind !== 'extension') throw new Error('missing fixture extension')
      const row = {
        ...base,
        contributions: [
          { ...primary, id: 'acme/primary' },
          {
            ...primary,
            id: 'acme/secondary',
            client: {
              ...primary.client,
              ...(dependencyMode ? { requiresBackendRows: ['ext:community/feature'] } : {}),
              entry: 'dist/secondary.js',
              styles: ['dist/secondary.css'],
              slots: ['workbench.panel'],
            },
          },
        ],
      } as unknown as InstalledPackage
      let dependencyDisabled = true
      const web = decodeRuntimeTargetArtifact(webArtifact(row.id, row.entry.integrity)).tree.rows[0]!
      const artifact = () =>
        encodeRuntimeTargetArtifact(
          buildRuntimeTarget({
            rows: [
              { ...web, id: 'web:acme/panel:acme/primary' },
              {
                ...web,
                id: 'web:acme/panel:acme/secondary',
                plugin: `${row.id}@${row.entry.integrity}/client/secondary`,
              },
              {
                ...web,
                id: 'ext:community/feature',
                plugin: `community/feature@${row.entry.integrity}/main`,
                disabled: dependencyDisabled,
              },
            ],
            resources: { mcp: [], skills: {} },
            resourceRevision: 'a'.repeat(64),
            compositeRevision: 'b'.repeat(64),
          }),
        )
      const makeRegistry = () =>
        createClientModuleRegistry({
          snapshotDirectory: () => files.snapshots,
          ...(dependencyMode
            ? { runtimeArtifacts: () => ({ desired: artifact(), lastGood: artifact() }) }
            : {}),
        })
      let registry = makeRegistry()
      const input = {
        profile: 'local-dev',
        profileDirectory: files.root,
        inventory: inventory(row),
        actual: async () => undefined,
        refreshInventory: async () => inventory(row),
      }
      let roster = await registry.list(input)
      if (dependencyMode) {
        expect(roster.rows).toHaveLength(1)
        dependencyDisabled = false
        roster = await registry.list(input)
      }
      expect(roster.modules.map((module) => module.rowId).sort()).toEqual([
        'web:acme/panel:acme/primary',
        'web:acme/panel:acme/secondary',
      ])
      expect(roster.rows?.map((item) => [item.rowId, item.moduleName, item.packageId]).sort()).toEqual([
        ['web:acme/panel:acme/primary', 'acme/primary', 'acme/panel'],
        ['web:acme/panel:acme/secondary', 'acme/secondary', 'acme/panel'],
      ])
      expect(roster.modules).toHaveLength(2)
      expect(roster.modules.every((module) => /^sha256-[a-f0-9]{64}$/.test(module.contentDigest ?? ''))).toBe(
        true,
      )
      expect(roster.rows?.every((item) => /^sha256-[a-f0-9]{64}$/.test(item.contentDigest ?? ''))).toBe(true)
      const second = roster.modules.find((module) => module.rowId?.endsWith('acme/secondary'))
      expect(second?.entryUrl).toContain('/dist/secondary.js')
      expect(await registry.read({ ...input, path: second?.entryUrl ?? '' })).toMatchObject({ found: true })
      if (dependencyMode) {
        dependencyDisabled = true
        expect((await registry.list(input)).rows).toHaveLength(1)
        registry.close()
        registry = makeRegistry()
        expect((await registry.list(input)).rows).toHaveLength(1)
        dependencyDisabled = false
        const restored = await registry.list(input)
        expect(restored.rows).toHaveLength(2)
        expect(await registry.read({ ...input, path: second?.entryUrl ?? '' })).toMatchObject({ found: true })
      }
      registry.close()
    },
  )

  it.each([16, 17])('keeps %i client rows of one package readable across lists', async (count) => {
    const files = fixture()
    const names = Array.from({ length: count }, (_, index) => `c${String(index).padStart(2, '0')}`)
    const row = await archivedFixture(
      files,
      names.map((id) => ({ id, entry: './dist/index.js', slots: ['workbench.panel'] })),
    )
    const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })
    const reasons: string[] = []
    registry.subscribe((event) => reasons.push(event.reason))
    const input = {
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: inventory(row),
      actual: async () => undefined,
      refreshInventory: async () => inventory(row),
    }
    try {
      const first = await registry.list(input)
      const rowIds = names.map((id) => `web:${row.id}:${id}`)
      expect(first.rows?.map((item) => [item.rowId, item.phase, item.documentAdmission?.kind])).toEqual(
        rowIds.map((id) => [id, 'ready', 'release']),
      )
      expect(first.modules.map((item) => item.rowId)).toEqual(rowIds)
      const announced = reasons.length
      const second = await registry.list(input)
      expect(second.revision).toBe(first.revision)
      expect(reasons.slice(announced)).not.toContain('resources')
      for (const item of [first.rows?.at(0), first.rows?.at(-1)]) {
        if (!item?.entryUrl) throw new Error('Missing release fixture entry')
        expect(await registry.read({ ...input, path: item.entryUrl })).toMatchObject({ found: true })
      }
    } finally {
      registry.close()
    }
  })

  it('persists a unique legacy single-row migration when a package gains another client contribution', async () => {
    const files = fixture()
    writeFileSync(join(files.packageDirectory, 'dist', 'secondary.js'), 'export const value = "secondary"\n')
    writeFileSync(join(files.packageDirectory, 'dist', 'secondary.css'), '.secondary { color: blue }\n')
    const base = installed({ directory: files.packageDirectory })
    const primary = base.contributions[0]
    if (primary?.kind !== 'extension') throw new Error('missing fixture extension')
    const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })
    const input = {
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: inventory(base),
      actual: async () => undefined,
      refreshInventory: async () => inventory(base),
    }
    await registry.list(input)
    const next = {
      ...installed({ directory: files.packageDirectory, integrity: `sha256-${'2'.repeat(64)}` }),
      contributions: [
        primary,
        {
          ...primary,
          id: 'acme/secondary',
          client: { ...primary.client, entry: 'dist/secondary.js', styles: ['dist/secondary.css'] },
        },
      ],
    } as unknown as InstalledPackage
    const roster = await registry.list({
      ...input,
      inventory: inventory(next),
      refreshInventory: async () => inventory(next),
    })

    expect(roster.rowAliases).toEqual({
      'web:acme/panel': 'web:acme/panel:acme/panel',
    })
    expect(roster.modules.map((module) => module.rowId).sort()).toEqual([
      'web:acme/panel:acme/panel',
      'web:acme/panel:acme/secondary',
    ])
    const saved = JSON.parse(readFileSync(join(files.snapshots, '_client-modules.json'), 'utf8')) as {
      packages: Record<string, { rowAliases?: Record<string, string> }>
    }
    expect(saved.packages['acme/panel']?.rowAliases).toEqual(roster.rowAliases)
    registry.close()
  })

  it('blocks activation when one legacy row is explicitly claimed by multiple new contributions', async () => {
    const files = fixture()
    writeFileSync(join(files.packageDirectory, 'dist', 'secondary.js'), 'export const value = "secondary"\n')
    const base = installed({ directory: files.packageDirectory })
    const primary = base.contributions[0]
    if (primary?.kind !== 'extension') throw new Error('missing fixture extension')
    const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })
    const input = {
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: inventory(base),
      actual: async () => undefined,
      refreshInventory: async () => inventory(base),
    }
    await registry.list(input)
    const next = {
      ...base,
      entry: { ...base.entry, integrity: `sha256-${'3'.repeat(64)}` },
      contributions: [
        {
          ...primary,
          id: 'acme/primary',
          client: { ...primary.client, legacyRowIds: ['web:acme/panel'] },
        },
        {
          ...primary,
          id: 'acme/secondary',
          client: {
            ...primary.client,
            entry: 'dist/secondary.js',
            legacyRowIds: ['web:acme/panel'],
          },
        },
      ],
    } as unknown as InstalledPackage
    const roster = await registry.list({
      ...input,
      inventory: inventory(next),
      refreshInventory: async () => inventory(next),
    })

    expect(roster.modules).toEqual([])
    expect(roster.rows).toEqual([])
    expect(roster.statuses).toMatchObject([
      { packageId: 'acme/panel', state: 'blocked', reason: 'resources-invalid' },
    ])
    registry.close()
  })

  it('blocks a browser row with an unsupported slot before publishing its immutable snapshot', async () => {
    const files = fixture()
    const row = installed({ directory: files.packageDirectory, slots: ['sidebar.action'] })
    const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })
    const input = {
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: inventory(row),
      actual: async () => undefined,
      refreshInventory: async () => inventory(row),
    }

    const result = await registry.list(input)

    expect(result.modules).toEqual([])
    expect(result.statuses[0]).toMatchObject({
      packageId: row.id,
      state: 'blocked',
      reason: 'unsupported-slot',
    })
    expect(result.rows).toEqual([])
    registry.close()
  })

  it('keeps declared host-owned UI regions eligible for browser publication', async () => {
    const files = fixture()
    const row = installed({ directory: files.packageDirectory, slots: ['ui:sidebar'] })
    const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })
    const result = await registry.list({
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: inventory(row),
      actual: async () => undefined,
      refreshInventory: async () => inventory(row),
    })

    expect(result.statuses[0]).toMatchObject({ state: 'ready' })
    expect(result.modules[0]?.slots).toEqual(['ui:sidebar'])
    registry.close()
  })

  it('publishes a supported DSH sidebar slot only with the matching catalog version', async () => {
    const files = fixture()
    const inputFor = (slotCatalogVersion?: string) => {
      const row = installed({
        directory: files.packageDirectory,
        slots: ['sidebar.footer.action'],
        ...(slotCatalogVersion === undefined ? {} : { slotCatalogVersion }),
      })
      return {
        profile: 'local-dev',
        profileDirectory: files.root,
        inventory: inventory(row),
        actual: async () => undefined,
        refreshInventory: async () => inventory(row),
      }
    }
    const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })

    expect((await registry.list(inputFor())).statuses[0]).toMatchObject({
      state: 'blocked',
      reason: 'unsupported-slot',
    })
    expect((await registry.list(inputFor('dsh-client-slots/v2'))).statuses[0]).toMatchObject({
      state: 'blocked',
      reason: 'unsupported-slot',
    })
    expect((await registry.list(inputFor('dsh-client-slots/v1'))).modules[0]?.slots).toEqual([
      'sidebar.footer.action',
    ])
    registry.close()
  })

  it('keeps disabled or deleted client bytes through the last artifact reference and grace period', async () => {
    const files = fixture()
    const row = installed({ directory: files.packageDirectory })
    const enabledArtifact = webArtifact(row.id, row.entry.integrity)
    const disabledArtifact = webArtifact(row.id, row.entry.integrity, true)
    let refs: {
      desired?: typeof enabledArtifact
      previous?: typeof enabledArtifact
      lastGood?: typeof enabledArtifact
    } = {
      desired: enabledArtifact,
      lastGood: enabledArtifact,
    }
    let now = new Date('2026-09-18T00:00:00.000Z')
    let current = inventory(row)
    const registry = createClientModuleRegistry({
      snapshotDirectory: () => files.snapshots,
      clock: () => now,
      retentionMs: 1_000,
      runtimeArtifacts: () => refs,
    })
    const input = () => ({
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: current,
      actual: async () => undefined,
      refreshInventory: async () => current,
    })
    const bytes = join(files.snapshots, row.id, row.entry.integrity, 'dist', 'index.js')
    const emptyArtifact = encodeRuntimeTargetArtifact(
      buildRuntimeTarget({
        rows: [],
        resources: { mcp: [], skills: {} },
        resourceRevision: 'c'.repeat(64),
        compositeRevision: 'd'.repeat(64),
      }),
    )
    try {
      const {
        modules: [module],
      } = await registry.list(input())
      if (!module) throw new Error('missing initial module')
      refs = { desired: disabledArtifact, lastGood: disabledArtifact }
      current = inventory({ ...row, enabled: false })
      expect((await registry.list(input())).modules).toEqual([])
      refs = { desired: emptyArtifact, previous: disabledArtifact }
      current = { ...current, packages: [] }
      now = new Date('2026-09-18T00:00:05.000Z')
      expect(await registry.read({ ...input(), path: module.entryUrl })).toEqual({ found: false })
      expect(existsSync(bytes)).toBe(true)

      refs = { desired: emptyArtifact }
      await registry.list(input())
      now = new Date('2026-09-18T00:00:05.999Z')
      await registry.list(input())
      expect(existsSync(bytes)).toBe(true)
      now = new Date('2026-09-18T00:00:06.000Z')
      await registry.list(input())
      expect(existsSync(bytes)).toBe(false)
      expect(await registry.read({ ...input(), path: module.entryUrl })).toEqual({ found: false })
    } finally {
      registry.close()
    }
  })

  it('copies relative dynamic imports into the same immutable snapshot', async () => {
    const files = fixture()
    writeFileSync(
      join(files.packageDirectory, 'dist', 'index.js'),
      [
        '// import("./commented-out.js")',
        'const ordinary = "import(\\"./string-only.js\\")"',
        'export const load = () => import("./chunk.js")',
        'export { ordinary }',
        '',
      ].join('\n'),
    )
    writeFileSync(
      join(files.packageDirectory, 'dist', 'index.css'),
      '/* @import "./commented-out.css"; */\n.panel { color: red }\n',
    )
    writeFileSync(join(files.packageDirectory, 'dist', 'chunk.js'), 'export const chunk = 42\n')
    const row = installed({ directory: files.packageDirectory })
    const currentInventory = inventory(row)
    const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })
    const input = {
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: currentInventory,
      actual: async () => undefined,
      refreshInventory: async () => currentInventory,
    }
    await registry.list(input)
    expect(
      await registry.read({
        ...input,
        path: `/plugins/acme/panel/${row.entry.integrity}/dist/chunk.js`,
      }),
    ).toEqual({ found: true, base64: Buffer.from('export const chunk = 42\n').toString('base64') })
    registry.close()
  })

  it('serves an unchanged package when an unrelated install moved the inventory on during the read', async () => {
    const files = fixture()
    const row = installed({ directory: files.packageDirectory })
    // The page's request carries the inventory it was served with; an install has since changed it.
    const before = { ...inventory(row), hash: 'before-install' }
    const after = { ...inventory(row), hash: 'after-install' }
    const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })
    const input = {
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: before,
      actual: async () => undefined,
      refreshInventory: async () => after,
    }
    const style = `/plugins/acme/panel/${row.entry.integrity}/dist/index.css`
    expect(await registry.read({ ...input, path: style, purpose: 'document' })).toEqual({
      found: true,
      base64: Buffer.from('.panel { color: red }\n').toString('base64'),
    })
    // The fresh inventory still decides: a package it blocks is refused.
    const blocked = installed({
      directory: files.packageDirectory,
      blockers: [{ code: 'incompatible', references: ['reserved-row-id:web:'] }],
    })
    expect(
      await registry.read({
        ...input,
        refreshInventory: async () => ({ ...inventory(blocked), hash: 'blocked' }),
        path: style,
        purpose: 'document',
      }),
    ).toEqual({ found: false })
  })

  it('serves an unchanged package when the runtime moves on while its bytes are read', async () => {
    const files = fixture()
    const row = installed({ directory: files.packageDirectory })
    const before = { ...inventory(row), hash: 'before-activation' }
    const after = { ...inventory(row), hash: 'after-activation' }
    const style = `/plugins/acme/panel/${row.entry.integrity}/dist/index.css`
    const read = async (moveOnAt: number) => {
      let calls = 0
      const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })
      const result = await registry.read({
        profile: 'local-dev',
        profileDirectory: files.root,
        inventory: before,
        actual: async () => undefined,
        // Startup refreshes the inventory once more after reconciliation, just as the read completes.
        refreshInventory: async () => (++calls >= moveOnAt ? after : before),
        path: style,
        purpose: 'document',
      })
      registry.close()
      return { result, calls }
    }
    // Move the runtime on at every inventory check of a steady read: before reconciliation, between
    // reconciliation and the bytes, and at the freshness check after they were read.
    const steady = await read(Number.POSITIVE_INFINITY)
    expect(steady.result.found).toBe(true)
    const served = { found: true, base64: Buffer.from('.panel { color: red }\n').toString('base64') }
    for (let moveOnAt = 1; moveOnAt <= steady.calls; moveOnAt++)
      expect((await read(moveOnAt)).result, `runtime moved on at inventory check ${moveOnAt}`).toEqual(served)
  })

  it('serves only files declared by the verified snapshot manifest', async () => {
    const files = fixture()
    writeFileSync(join(files.packageDirectory, 'dist', 'scene.glb'), Buffer.from([1, 2, 3]))
    const row = installed({ directory: files.packageDirectory, assets: ['dist/scene.glb'] })
    const currentInventory = inventory(row)
    const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })
    const input = {
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: currentInventory,
      actual: async () => undefined,
      refreshInventory: async () => currentInventory,
    }
    await registry.list(input)
    const revisionDirectory = join(files.snapshots, 'acme', 'panel', row.entry.integrity)
    writeFileSync(join(revisionDirectory, 'dist', 'undeclared.js'), 'export const leaked = true\n')
    expect(
      await registry.read({
        ...input,
        path: `/plugins/acme/panel/${row.entry.integrity}/dist/undeclared.js`,
      }),
    ).toEqual({ found: false })
    const resourcePath = `/plugins/acme/panel/${row.entry.integrity}/dist/scene.glb`
    expect(await registry.read({ ...input, path: resourcePath })).toEqual({
      found: true,
      base64: Buffer.from([1, 2, 3]).toString('base64'),
    })
    writeFileSync(join(revisionDirectory, 'dist', 'scene.glb'), Buffer.from([3, 2, 1]))
    // Reconciliation repairs the corrupt snapshot from the still-verified installed source.
    expect(await registry.read({ ...input, path: resourcePath })).toEqual({
      found: true,
      base64: Buffer.from([1, 2, 3]).toString('base64'),
    })
    registry.close()
  })

  it.each([
    { declared: { ui: true }, state: 'ready', backendRevision: null },
    { declared: undefined, state: 'blocked', reason: 'backend-revision-unavailable' },
    {
      declared: { ui: true, tools: { prefix: 'panel_' } },
      state: 'blocked',
      reason: 'backend-revision-unavailable',
    },
  ] as const)(
    'publishes a descriptor row of a UI-only package without a worker report: declared $declared -> $state',
    async ({ declared, ...expected }) => {
      const files = fixture()
      const base = installed({ directory: files.packageDirectory })
      const row = {
        ...base,
        entry: { ...base.entry, ...(declared ? { declaredCapabilities: declared } : {}) },
        contributions: [
          {
            kind: 'client' as const,
            id: 'plugin/0123456789abcdef',
            rowId: 'ext:acme/panel',
            path: './agnes.client.json',
            client: { entry: './dist/index.js', services: [], slots: ['workbench.panel'] },
          },
        ],
      } as unknown as InstalledPackage
      const web = decodeRuntimeTargetArtifact(webArtifact(row.id, row.entry.integrity)).tree.rows[0]
      if (!web) throw new Error('missing web row')
      const backend = createPluginRow({
        id: 'ext:acme/panel',
        plugin: `${row.id}@${row.entry.integrity}/panel`,
        snapshotDigest: row.entry.integrity,
        exportName: 'panel',
        entryRevision: row.entry.integrity,
        extrasRevision: 'none',
        mountRevision: 'host-ordinary-row:v1',
        runtime: 'in-process',
      })
      const artifact = encodeRuntimeTargetArtifact(
        buildRuntimeTarget({
          rows: [web, backend],
          resources: { mcp: [], skills: {} },
          resourceRevision: 'a'.repeat(64),
          compositeRevision: 'b'.repeat(64),
        }),
      )
      const registry = createClientModuleRegistry({
        snapshotDirectory: () => files.snapshots,
        runtimeArtifacts: () => ({ desired: artifact, lastGood: artifact }),
      })
      // No worker has reported anything: the answer comes from the daemon's own desired tree.
      const roster = await registry.list({
        profile: 'local-dev',
        profileDirectory: files.root,
        inventory: inventory(row),
        actual: async () => ({ actual: 'not-running' }),
        refreshInventory: async () => inventory(row),
      })
      expect(roster.statuses[0]).toMatchObject(expected)
      expect(roster.rows?.map((item) => item.phase) ?? []).toEqual(
        expected.state === 'ready' ? ['ready'] : [],
      )
      registry.close()
    },
  )

  it('encodes every asset path segment and reads names containing URL delimiters and Unicode', async () => {
    const files = fixture()
    // Question marks are URL delimiters but are not legal Windows filename characters. The
    // Windows fixture still covers spaces, Unicode, fragment and percent delimiters.
    const entry = process.platform === 'win32' ? 'dist/空 格#%.mjs' : 'dist/空 格?#%.mjs'
    mkdirSync(join(files.packageDirectory, 'dist'), { recursive: true })
    writeFileSync(join(files.packageDirectory, entry), 'export const encoded = true\n')
    const row = installed({ directory: files.packageDirectory, entry, styles: [] })
    const currentInventory = inventory(row)
    const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })
    const input = {
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: currentInventory,
      actual: async () => undefined,
      refreshInventory: async () => currentInventory,
    }
    const result = await registry.list(input)
    const entryUrl = result.modules[0]?.entryUrl
    const encodedEntry = entry.split('/').map(encodeURIComponent).join('/')
    expect(entryUrl).toBe(`/plugins/acme/panel/${row.entry.integrity}/${encodedEntry}`)
    if (!entryUrl) throw new Error('missing encoded entry URL')
    expect(await registry.read({ ...input, path: entryUrl })).toMatchObject({ found: true })
    registry.close()
  })

  it('requires the observed backend revision before publishing a backend-coupled module', async () => {
    const files = fixture()
    const row = installed({ directory: files.packageDirectory, backend: true })
    const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })
    const active = running(row.entry.integrity)
    const otherRevision = running(`sha256-${'0'.repeat(64)}`)
    const base = {
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: inventory(row),
      refreshInventory: async () => inventory(row),
    }
    const publish = () => registry.list({ ...base, actual: async () => active })

    try {
      expect((await registry.list({ ...base, actual: async () => undefined })).statuses[0]).toMatchObject({
        state: 'blocked',
        reason: 'backend-revision-unavailable',
      })
      expect((await registry.list({ ...base, actual: async () => otherRevision })).statuses[0]).toMatchObject(
        {
          state: 'pending-activation',
        },
      )
      const ready = await publish()
      expect(ready.statuses[0]).toMatchObject({ state: 'ready', backendRevision: row.entry.integrity })
      const module = ready.modules[0]
      expect(module?.extIds).toEqual(['acme/panel'])
      const styleUrl = module?.styleUrls[0]
      if (!module || !styleUrl) throw new Error('missing published entry or stylesheet')

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const paths = [module.entryUrl, styleUrl]
      const readPublishedAssets = (
        observations: Pick<Parameters<typeof registry.read>[0], 'actual' | 'refreshInventory'>,
      ) => Promise.all(paths.map((path) => registry.read({ ...base, ...observations, path })))
      const advanceUntil = async <T>(pending: Promise<T>) => {
        let settled = false
        const markSettled = () => {
          settled = true
        }
        void pending.then(markSettled, markSettled)
        await vi.waitUntil(
          () => {
            if (!settled) vi.advanceTimersToNextTimer()
            return settled
          },
          { interval: 5, timeout: 5_000 },
        )
        return pending
      }
      const served = [
        { found: true, base64: Buffer.from('export const value = "v1"\n').toString('base64') },
        { found: true, base64: Buffer.from('.panel { color: red }\n').toString('base64') },
      ]
      const starting = { actual: 'starting' } as const
      const readDuringStartup = async (
        next: PackageActivationObservation,
        nextInventory = base.inventory,
      ) => {
        let startupObserved = false
        const sawStarting = deferred()
        const transition = sawStarting.promise.then(() => {
          startupObserved = true
        })
        const reads = readPublishedAssets({
          refreshInventory: async () => (startupObserved ? nextInventory : base.inventory),
          actual: async () => {
            if (startupObserved) return next
            // Capture the startup report before the backend and inventory move on.
            sawStarting.resolve()
            await transition
            return starting
          },
        })
        const results = await advanceUntil(reads)
        expect(startupObserved).toBe(true)
        return results
      }

      const firstReads = await readDuringStartup(active)
      expect.soft(firstReads, 'same revision resumes during the first asset reads').toEqual(served)

      const installCommitted = { ...base.inventory, hash: 'install-committed' }
      const startupRecorded = { ...base.inventory, hash: 'startup-recorded' }
      const installSettled = { ...base.inventory, hash: 'install-settled' }
      const recovered = { ...active, actualVersion: row.entry.version }
      const readAcrossInstall = ({
        inventoryOnRecovery = installSettled,
        observeRecovery = async () => recovered,
      } = {}) => {
        let currentInventory = base.inventory
        let restartRequested = false
        const startupPhases = [
          'restart-requested',
          'worker-spawning',
          'plugin-loading',
          'service-registering',
        ]
        const reads = readPublishedAssets({
          refreshInventory: async (purpose) => {
            if (purpose === 'asset-delivery') return currentInventory
            if (currentInventory === base.inventory) {
              // Commit another package's install while the published revision is still running.
              currentInventory = installCommitted
            } else if (currentInventory === installCommitted) {
              restartRequested = true
            }
            return currentInventory
          },
          actual: async () => {
            if (!restartRequested) return active
            const phase = startupPhases.shift()
            if (!phase) {
              currentInventory = inventoryOnRecovery
              return observeRecovery()
            }
            if (phase === 'restart-requested') currentInventory = startupRecorded
            if (phase === 'service-registering') currentInventory = installSettled
            return { ...starting, actualReason: phase }
          },
        })
        return { reads, currentInventory: () => currentInventory }
      }

      const install = readAcrossInstall()
      const installReads = await advanceUntil(install.reads)
      expect
        .soft(installReads, 'published assets arrive after the same revision finishes starting')
        .toEqual(served)
      expect
        .soft(install.currentInventory(), 'installation settles during the asset reads')
        .toBe(installSettled)

      const refused = [{ found: false }, { found: false }]
      expect(await readDuringStartup(starting), 'backend stays starting').toEqual(refused)
      expect(await readDuringStartup({ actual: 'not-running' }), 'backend stopped').toEqual(refused)
      expect(await readDuringStartup(otherRevision), 'backend changed revision').toEqual(refused)
      const revoked = installed({ directory: files.packageDirectory, backend: true, trusted: false })
      const revokedInventory = { ...inventory(revoked), hash: 'trust-revoked' }
      expect(await readDuringStartup(active, revokedInventory), 'package trust revoked').toEqual(refused)

      await publish()
      const revocation = readAcrossInstall({ inventoryOnRecovery: revokedInventory })
      expect(await advanceUntil(revocation.reads), 'trust revoked at same-version recovery').toEqual(refused)
      expect(revocation.currentInventory()).toBe(revokedInventory)

      await publish()
      const observingRecovery = deferred()
      const releaseRecovery = deferred()
      try {
        const closing = readAcrossInstall({
          observeRecovery: async () => {
            observingRecovery.resolve()
            await releaseRecovery.promise
            return recovered
          },
        })
        const progress = Promise.race([observingRecovery.promise.then(() => 'observing'), closing.reads])
        expect(await advanceUntil(progress), 'the original reads are waiting for recovery').toBe('observing')
        registry.close()
        // Keep the observation blocked and the fake clock stopped while checking the original reads.
        expect(
          await Promise.race([closing.reads, new Promise<void>((resolve) => setImmediate(resolve))]),
          'closing refuses the original reads while recovery is still pending',
        ).toEqual(refused)
      } finally {
        releaseRecovery.resolve()
      }
    } finally {
      registry.close()
      vi.useRealTimers()
    }
  })

  it('keeps backendRevision null for a UI-only package even when activation reports a digest', async () => {
    const files = fixture()
    const row = installed({ directory: files.packageDirectory })
    const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })
    const result = await registry.list({
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: inventory(row),
      actual: async () => running(row.entry.integrity),
      refreshInventory: async () => inventory(row),
    })
    expect(result.statuses[0]).toMatchObject({ state: 'ready', backendRevision: null })
    registry.close()
  })

  it('requires an exact verified rollback target in addition to the retained grace period', async () => {
    const files = fixture()
    let now = new Date('2026-09-18T00:00:00.000Z')
    let row = installed({ directory: files.packageDirectory })
    const original = row
    const previousDirectory = join(files.root, 'verified-previous')
    cpSync(files.packageDirectory, previousDirectory, { recursive: true })
    let currentInventory = inventory(row)
    const registry = createClientModuleRegistry({
      snapshotDirectory: () => files.snapshots,
      clock: () => now,
      retentionMs: 1_000,
    })
    const input = () => ({
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: currentInventory,
      actual: async () => undefined,
      refreshInventory: async () => currentInventory,
    })
    const first = await registry.list(input())
    const firstModule = first.modules[0]
    if (!firstModule) throw new Error('missing first client module')
    const oldUrl = firstModule.entryUrl

    writeFileSync(join(files.packageDirectory, 'dist', 'index.js'), 'export const value = "v2"\n')
    row = installed({ directory: files.packageDirectory, integrity: `sha256-${'2'.repeat(64)}` })
    currentInventory = inventory(row)
    const second = await registry.list(input())
    expect(second.statuses[0]?.retained).toEqual([
      { revision: `sha256-${'1'.repeat(64)}`, expiresAt: '2026-09-18T00:00:01.000Z' },
    ])
    expect(await registry.read({ ...input(), path: oldUrl })).toEqual({ found: false })
    row = {
      ...row,
      verifiedRollbackTarget: {
        source: original.entry.source,
        version: original.entry.version,
        integrity: original.entry.integrity,
        treeIntegrity: original.entry.treeIntegrity!,
        directory: previousDirectory,
        capabilityHash: original.capabilityHash,
        contributions: original.contributions,
      },
    }
    currentInventory = inventory(row)
    expect(await registry.read({ ...input(), path: oldUrl })).toMatchObject({ found: true })
    let freshnessChecks = 0
    const expiring = await registry.read({
      ...input(),
      path: oldUrl,
      refreshInventory: async () => {
        if (++freshnessChecks === 2) now = new Date('2026-09-18T00:00:01.000Z')
        return currentInventory
      },
    })
    expect(expiring).toEqual({ found: false })

    now = new Date('2026-09-18T00:00:01.001Z')
    await registry.list(input())
    expect(await registry.read({ ...input(), path: oldUrl })).toEqual({ found: false })
    registry.close()
  })

  it.each([16, 18])('keeps the replaced snapshot in its grace window after %i revisions', async (total) => {
    const files = fixture()
    const revision = (index: number) => `sha256-${index.toString(16).padStart(2, '0').repeat(32)}`
    const retentionMs = 3_600_000
    let now = new Date('2026-09-18T00:00:00.000Z')
    let currentInventory = inventory(installed({ directory: files.packageDirectory }))
    const registry = createClientModuleRegistry({
      snapshotDirectory: () => files.snapshots,
      clock: () => now,
      retentionMs,
    })
    const input = () => ({
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: currentInventory,
      actual: async () => undefined,
      refreshInventory: async () => currentInventory,
    })
    try {
      let previousUrl = ''
      let latest: Awaited<ReturnType<typeof registry.list>> | undefined
      for (let index = 1; index <= total; index++) {
        // Each earlier step outlives the previous grace window; the last one keeps the clock still.
        if (index < total) now = new Date(now.getTime() + 2 * retentionMs)
        writeFileSync(join(files.packageDirectory, 'dist', 'index.js'), `export const value = "v${index}"\n`)
        currentInventory = inventory(
          installed({ directory: files.packageDirectory, integrity: revision(index) }),
        )
        if (latest) previousUrl = latest.modules[0]?.entryUrl ?? ''
        latest = await registry.list(input())
        expect(latest.statuses[0]?.state).toBe('ready')
      }
      expect(latest?.statuses[0]?.retained).toEqual(
        expect.arrayContaining([
          { revision: revision(total - 1), expiresAt: new Date(now.getTime() + retentionMs).toISOString() },
        ]),
      )
      const asset = await registry.read({ ...input(), path: previousUrl })
      expect(asset).toEqual({ found: false })
    } finally {
      registry.close()
    }
  })

  it('removes a rollback target from retained before making it current again', async () => {
    const files = fixture()
    let now = new Date('2026-09-18T00:00:00.000Z')
    const v1 = installed({ directory: files.packageDirectory })
    let currentInventory = inventory(v1)
    const registry = createClientModuleRegistry({
      snapshotDirectory: () => files.snapshots,
      clock: () => now,
      retentionMs: 1_000,
    })
    const input = () => ({
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: currentInventory,
      actual: async () => undefined,
      refreshInventory: async () => currentInventory,
    })
    await registry.list(input())
    now = new Date('2026-09-18T00:00:00.100Z')
    writeFileSync(join(files.packageDirectory, 'dist', 'index.js'), 'export const value = "v2"\n')
    const v2 = installed({ directory: files.packageDirectory, integrity: `sha256-${'2'.repeat(64)}` })
    currentInventory = inventory(v2)
    await registry.list(input())
    now = new Date('2026-09-18T00:00:00.200Z')
    writeFileSync(join(files.packageDirectory, 'dist', 'index.js'), 'export const value = "v1"\n')
    currentInventory = inventory(v1)
    const rolledBack = await registry.list(input())
    expect(rolledBack.statuses[0]?.retained?.map((item) => item.revision)).toEqual([v2.entry.integrity])

    now = new Date('2026-09-18T00:00:01.101Z')
    const afterOldV1Expiry = await registry.list(input())
    expect(afterOldV1Expiry.modules[0]?.revision).toBe(v1.entry.integrity)
    registry.close()
  })

  it('refuses a generation before publication when the retained snapshot limit is full', async () => {
    const files = fixture()
    let row = installed({ directory: files.packageDirectory })
    let currentInventory = inventory(row)
    const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })
    const input = () => ({
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: currentInventory,
      actual: async () => undefined,
      refreshInventory: async () => currentInventory,
    })
    await registry.list(input())
    for (const digit of ['2', '3', '4', '5', '6', '7', '8', '9']) {
      writeFileSync(join(files.packageDirectory, 'dist', 'index.js'), `export const value = "v${digit}"\n`)
      row = installed({ directory: files.packageDirectory, integrity: `sha256-${digit.repeat(64)}` })
      currentInventory = inventory(row)
      expect((await registry.list(input())).statuses[0]).toMatchObject({ state: 'ready' })
    }
    const refusedRevision = `sha256-${'a'.repeat(64)}`
    writeFileSync(join(files.packageDirectory, 'dist', 'index.js'), 'export const value = "refused"\n')
    row = installed({ directory: files.packageDirectory, integrity: refusedRevision })
    currentInventory = inventory(row)
    expect((await registry.list(input())).statuses[0]).toMatchObject({
      state: 'blocked',
      reason: 'snapshot-retention-limit',
    })
    expect(existsSync(join(files.snapshots, 'acme', 'panel', refusedRevision))).toBe(false)
    registry.close()
  })

  it('actively expires retained snapshots and reports resources without another client read', async () => {
    const files = fixture()
    let row = installed({ directory: files.packageDirectory })
    let currentInventory = inventory(row)
    const events: string[] = []
    const registry = createClientModuleRegistry({
      snapshotDirectory: () => files.snapshots,
      retentionMs: 20,
      changed: (event) => events.push(event.reason),
    })
    const input = () => ({
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: currentInventory,
      actual: async () => undefined,
      refreshInventory: async () => currentInventory,
    })
    await registry.list(input())
    writeFileSync(join(files.packageDirectory, 'dist', 'index.js'), 'export const value = "v2"\n')
    row = installed({ directory: files.packageDirectory, integrity: `sha256-${'2'.repeat(64)}` })
    currentInventory = inventory(row)
    await registry.list(input())
    events.length = 0
    // The expiry timer fires after the 20 ms retention, then rewrites the snapshot state on disk
    // before it reports; on a loaded runner that can take longer than any fixed sleep. The state
    // file is written before the event, so it is final once the event has arrived.
    await vi.waitFor(() => expect(events).toContain('resources'), { timeout: 5_000 })
    const state = JSON.parse(readFileSync(join(files.snapshots, '_client-modules.json'), 'utf8')) as {
      packages: Record<string, { retained: unknown[] }>
    }
    expect(state.packages['acme/panel']?.retained).toEqual([])
    registry.close()
  })

  it('revokes snapshots immediately when disabled and blocks publication above quota', async () => {
    const files = fixture()
    let row = installed({ directory: files.packageDirectory })
    let currentInventory = inventory(row)
    const events: string[] = []
    const registry = createClientModuleRegistry({
      snapshotDirectory: () => files.snapshots,
      quotaBytes: 1,
      changed: (event) => events.push(event.reason),
    })
    const input = () => ({
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: currentInventory,
      actual: async () => undefined,
      refreshInventory: async () => currentInventory,
    })
    expect((await registry.list(input())).statuses[0]).toMatchObject({
      state: 'blocked',
      reason: 'snapshot-quota-exceeded',
    })
    events.length = 0
    await registry.refresh(input(), 'inventory', row.id)
    expect(events).toEqual(['resources'])

    const serving = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })
    const ready = await serving.list(input())
    row = installed({ directory: files.packageDirectory, enabled: false })
    currentInventory = inventory(row)
    expect(await serving.list(input())).toMatchObject({ modules: [], statuses: [] })
    const readyModule = ready.modules[0]
    if (!readyModule) throw new Error('missing ready client module')
    expect(await serving.read({ ...input(), path: readyModule.entryUrl })).toEqual({ found: false })
    registry.close()
    serving.close()
  })

  it('rejects corrupt persisted identities without deleting outside the snapshot root', async () => {
    const files = fixture()
    const revision = `sha256-${'1'.repeat(64)}`
    const outside = join(files.root, 'outside', revision)
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'keep.txt'), 'keep')
    mkdirSync(files.snapshots, { recursive: true })
    writeFileSync(
      join(files.snapshots, '_client-modules.json'),
      JSON.stringify({
        version: 1,
        profile: 'local-dev',
        packages: { '../../outside': { current: revision, retained: [] } },
      }),
    )
    const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })
    await registry.list({
      profile: 'local-dev',
      profileDirectory: files.root,
      inventory: { profile: 'local-dev', hash: 'empty', packages: [] },
      actual: async () => undefined,
      refreshInventory: async () => ({ profile: 'local-dev', hash: 'empty', packages: [] }),
    })
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true)
    registry.close()
  })

  it.each([false, true])(
    'fails closed when install identity changes during snapshot copies (companion=%s)',
    async (companion) => {
      const files = fixture()
      const row = installed({ directory: files.packageDirectory })
      const otherFiles = fixture()
      const other = { ...installed({ directory: otherFiles.packageDirectory }), id: 'acme/second' }
      const changed = installed({
        directory: files.packageDirectory,
        integrity: `sha256-${'9'.repeat(64)}`,
      })
      const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })
      const previous = installed({ directory: files.packageDirectory, integrity: `sha256-${'0'.repeat(64)}` })
      const previousInput = {
        profile: 'local-dev',
        profileDirectory: files.root,
        inventory: inventory(previous),
        actual: async () => undefined,
        refreshInventory: async () => inventory(previous),
      }
      try {
        if (companion)
          expect((await registry.list(previousInput)).modules[0]?.revision).toBe(previous.entry.integrity)
        const result = await registry.list({
          ...previousInput,
          inventory: { ...inventory(row), packages: [row, ...(companion ? [other] : [])] },
          refreshInventory: async () => {
            // The identity change is observed after the complete batch is copied, including packages
            // later in the roster. Every published package must still pass this final verification.
            if (companion)
              expect(
                existsSync(join(files.snapshots, 'acme/second', other.entry.integrity, 'dist/index.js')),
              ).toBe(true)
            return { ...inventory(changed), packages: [changed, ...(companion ? [other] : [])] }
          },
        })
        expect(result.modules.map((module) => module.packageId)).toEqual(companion ? ['acme/second'] : [])
        expect(result.statuses.find((status) => status.packageId === row.id)).toMatchObject({
          state: 'blocked',
          reason: 'resources-invalid',
        })
        expect(existsSync(join(files.snapshots, 'acme/panel', row.entry.integrity))).toBe(false)
        const saved = JSON.parse(readFileSync(join(files.snapshots, '_client-modules.json'), 'utf8'))
        if (companion) {
          expect(saved.packages[row.id].retained).toEqual([
            { revision: previous.entry.integrity, expiresAt: expect.any(String) },
          ])
          expect(Object.keys(saved.packages[row.id].declarations)).toEqual([previous.entry.integrity])
          expect(saved.packages[row.id]).not.toHaveProperty('current')
          expect((await registry.list(previousInput)).modules[0]?.revision).toBe(previous.entry.integrity)
        } else {
          expect(saved.packages).not.toHaveProperty(row.id)
        }
      } finally {
        registry.close()
      }
    },
  )

  const batchFixture = (options?: Partial<Parameters<typeof createRegistry>[0]>) => {
    const files = fixture()
    const row = installed({ directory: files.packageDirectory })
    const observed = inventory(row)
    const input = {
      profile: observed.profile,
      profileDirectory: files.root,
      inventory: observed,
      actual: async () => undefined,
      refreshInventory: async () => observed,
    }
    const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots, ...options })
    const path = (leaf: string) => `/plugins/${row.id}/${row.entry.integrity}/dist/${leaf}`
    const entry = { ...input, path: path('index.js') }
    const style = { ...input, path: path('index.css') }
    return { registry, input, entry, style, files }
  }

  it('shares only queued roster reads with the same inventory and authority mode', async () => {
    const { registry, input } = batchFixture()
    const started = deferred()
    const release = deferred()
    const observed = new Set<number>()
    const list = (id: number, hash = input.inventory.hash) =>
      registry.list({
        ...input,
        inventory: { ...input.inventory, hash },
        actual: async () => {
          observed.add(id)
          started.resolve()
          await release.promise
          return undefined
        },
      })
    try {
      const first = list(1)
      await started.promise
      const same = [2, 3, 4, 5].map((id) => list(id))
      const changed = list(6, 'changed')
      release.resolve()
      const results = await Promise.all(same)
      expect(await first).not.toBe(results[0])
      for (const result of results) expect(result).toBe(results[0])
      expect(await changed).not.toBe(results[0])
      expect(observed).toEqual(new Set([1, 2, 6]))
      // Editable plugin failures are projected after computing the lock-derived hash.
      const failed = {
        ...input.inventory,
        packages: input.inventory.packages.map((row) => ({
          ...row,
          localFailure: 'Plugin capability policy blocked activation.',
          blockers: [{ code: 'incompatible' as const, references: ['reserved-row-id:web:'] }],
        })),
      }
      const [before, blocked, restored] = await Promise.all([
        registry.list(input),
        registry.list({ ...input, inventory: failed, refreshInventory: async () => failed }),
        registry.list(input),
      ])
      expect(before.modules).toHaveLength(1)
      expect(blocked.modules).toHaveLength(0)
      expect(restored.modules).toHaveLength(1)
      const [legacy, additive] = await Promise.all([
        registry.list(input),
        registry.list({ ...input, additive: async () => ({ kind: 'unavailable' }) }),
      ])
      expect(legacy).not.toBe(additive)
      const sessions = await Promise.all(
        ['first', 'second'].map((sessionId) => registry.list({ ...input, sessionId })),
      )
      expect(sessions[0]).not.toBe(sessions[1])
    } finally {
      release.resolve()
      registry.close()
    }
  })

  it.each([1, 2])('shares queued checks, not late arrivals (gate %i)', async (gate) => {
    const { registry, input, entry, style } = batchFixture()
    let checking!: () => void
    let release!: () => void
    const checkingCurrent = new Promise<void>((resolve) => {
      checking = resolve
    })
    const waitForRelease = new Promise<void>((resolve) => {
      release = resolve
    })

    let freshChecks = 0
    const refreshInventory = async () => {
      if (++freshChecks > 2) throw new Error('The inventory observation is no longer available')
      if (freshChecks === gate) {
        checking()
        await waitForRelease
      }
      return input.inventory
    }
    try {
      await registry.list(input)
      const first = registry.read({ ...entry, refreshInventory })
      const wrongPurpose = registry.read({ ...entry, refreshInventory, purpose: 'isolated-component' })
      const second = registry.read({ ...style, refreshInventory })
      await checkingCurrent
      const late = registry.read({ ...style, refreshInventory })
      release()
      expect(await Promise.all([first, wrongPurpose, second, late])).toEqual([
        { found: true, base64: Buffer.from('export const value = "v1"\n').toString('base64') },
        { found: false },
        { found: true, base64: Buffer.from('.panel { color: red }\n').toString('base64') },
        { found: false },
      ])
    } finally {
      release()
      registry.close()
    }
  })

  it.each(['list', 'refresh', 'inventory'] as const)(
    'does not share results across an intervening %s observation',
    async (boundary) => {
      const { registry, input, entry, style } = batchFixture()
      try {
        await registry.list(input)
        const first = registry.read(entry)
        const observed =
          boundary === 'list'
            ? registry.list(input)
            : boundary === 'refresh'
              ? registry.refresh(input, 'inventory')
              : undefined
        const last = registry.read({
          ...style,
          inventory: boundary === 'inventory' ? { ...style.inventory } : style.inventory,
          refreshInventory: async () => {
            throw new Error('New observation unavailable')
          },
        })
        expect(await first).toMatchObject({ found: true })
        if (observed) expect((await observed).modules).toHaveLength(1)
        expect(await last).toEqual({ found: false })
      } finally {
        registry.close()
      }
    },
  )

  // Bytes queued under the old runtime are never delivered. The read reconciles against the fresh
  // runtime and serves only what it still admits, so startup's first activation is not a 404.
  it.each(['runtime', 'inventory', 'blocked', 'close'] as const)(
    'withholds queued bytes when %s changes during the final freshness check',
    async (change) => {
      let epoch = 1
      const { registry, input, entry, style, files } = batchFixture({ activationEpoch: () => epoch })
      const blocked = installed({
        directory: files.packageDirectory,
        blockers: [{ code: 'incompatible', references: ['reserved-row-id:web:'] }],
      })
      let checking!: () => void
      let release!: () => void
      const checkingFinal = new Promise<void>((resolve) => {
        checking = resolve
      })
      const waitForRelease = new Promise<void>((resolve) => {
        release = resolve
      })
      let prepared = false
      const refreshInventory = async () => {
        if (!prepared) {
          prepared = true
          return input.inventory
        }
        checking()
        await waitForRelease
        if (change === 'blocked') return { ...inventory(blocked), hash: 'blocked' }
        return change === 'inventory' ? { ...input.inventory, hash: 'changed' } : input.inventory
      }
      try {
        await registry.list(input)
        const first = registry.read({ ...entry, refreshInventory })
        const second = registry.read({ ...style, refreshInventory })
        await checkingFinal
        if (change === 'close') {
          const queued = registry.read(entry)
          registry.close()
          expect(await queued).toEqual({ found: false })
          expect(await registry.read(style)).toEqual({ found: false })
        } else {
          if (change === 'runtime') epoch++
          release()
        }
        const served = change === 'runtime' || change === 'inventory'
        expect(await Promise.all([first, second])).toEqual(
          served
            ? [expect.objectContaining({ found: true }), expect.objectContaining({ found: true })]
            : [{ found: false }, { found: false }],
        )
      } finally {
        release()
        registry.close()
      }
    },
  )

  it('does not let a damaged snapshot supply bytes or disqualify another verified package', async () => {
    const files = fixture()
    const otherFiles = fixture()
    const row = installed({ directory: files.packageDirectory })
    const other = { ...installed({ directory: otherFiles.packageDirectory }), id: 'acme/second' }
    const observed = { ...inventory(row), packages: [row, other] }
    const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })
    const input = {
      profile: observed.profile,
      profileDirectory: files.root,
      inventory: observed,
      actual: async () => undefined,
      refreshInventory: async () => observed,
    }
    try {
      await registry.list(input)
      const refreshInventory = async () => {
        writeFileSync(join(files.snapshots, row.id, row.entry.integrity, 'dist/index.js'), 'corrupted')
        return observed
      }
      const read = (pkg: InstalledPackage) =>
        registry.read({
          ...input,
          refreshInventory,
          path: `/plugins/${pkg.id}/${pkg.entry.integrity}/dist/index.js`,
        })
      expect(await Promise.all([read(row), read(other)])).toEqual([
        { found: false },
        { found: true, base64: Buffer.from('export const value = "v1"\n').toString('base64') },
      ])
    } finally {
      registry.close()
    }
  })

  it('reads the roster and module bytes from the settled inventory, and re-checks authority fresh', async () => {
    const files = fixture()
    const row = installed({
      directory: files.packageDirectory,
      services: ['panel.search'],
      backend: true,
    })
    const options: Array<{ fresh?: boolean; settled?: boolean } | undefined> = []
    const service = createPackageAdminService({
      manager: {
        inventory: async (_directory: string, requested?: { fresh?: boolean; settled?: boolean }) => {
          options.push(requested)
          return inventory(row)
        },
      } as unknown as PackageManager,
      profileDirectory: async () => files.root,
      operations: new FilePackageOperationStore(join(files.root, 'operations')),
      clientModules: createClientModuleRegistry({ snapshotDirectory: () => files.snapshots }),
      activation: { actual: async () => running(row.entry.integrity) } as never,
      clientServiceCall: (async () => ({ output: {} })) as never,
    })
    const authority = {
      audience: 'admin' as const,
      principalId: 'test',
      clientId: 'test',
      permissions: ['packages.read' as const],
    }
    const listed = (await service.call(
      '_agnes/v1/clientModules.list',
      { profile: 'local-dev' },
      authority,
    )) as { modules: { entryUrl: string }[] }
    expect(options[0]).toEqual({ settled: true })
    options.length = 0
    await service.call(
      '_agnes/v1/clientModules.read',
      { profile: 'local-dev', path: listed.modules[0]!.entryUrl, purpose: 'document' },
      authority,
    )
    expect(options[0]).toEqual({ settled: true })
    options.length = 0
    await service
      .call(
        '_agnes/v1/clientModules.callService',
        {
          profile: 'local-dev',
          sessionId: 'agnes:local:default:daemon:dm:s',
          packageId: row.id,
          extension: 'ext:acme/panel',
          service: 'panel.search',
          input: {},
        },
        authority,
      )
      .catch(() => undefined)
    // The service call rebuilds its roster from a verifying read, never from the settled one.
    expect(options.filter((requested) => requested?.settled === true)).toEqual([])
  })

  it('serves list/read through the shared PackageAdmin RPC handler', async () => {
    const files = fixture()
    const row = installed({
      directory: files.packageDirectory,
      publicConfig: { label: 'Public panel' },
      services: ['panel.search'],
      backend: true,
    })
    let currentInventory = inventory(row)
    const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })
    const serviceDispatch = async (input: {
      packageId: string
      extension: string
      service: string
      sessionId: string
      input: Record<string, unknown>
    }) => ({ output: { ...input, privateCredentialNeverExposed: true } })
    const effectDispatch = vi.fn(async (input: Record<string, unknown>) => ({ output: input }))
    const service = createPackageAdminService({
      // A simultaneously open asset read may still own an earlier ordinary snapshot.
      manager: {
        inventory: async (_directory: string, options?: { fresh?: boolean }) =>
          options?.fresh ? currentInventory : inventory(row),
      } as unknown as PackageManager,
      profileDirectory: async (profile) => {
        if (profile !== 'local-dev') throw new Error('profile mismatch')
        return files.root
      },
      operations: new FilePackageOperationStore(join(files.root, 'operations')),
      clientModules: registry,
      activation: { actual: async () => running(row.entry.integrity) } as never,
      clientServiceCall: serviceDispatch as never,
      clientEffectCall: effectDispatch as never,
    })
    const authority = {
      audience: 'admin' as const,
      principalId: 'test',
      clientId: 'test',
      permissions: ['packages.read' as const],
    }
    const listed = (await service.call(
      '_agnes/v1/clientModules.list',
      { profile: 'local-dev' },
      authority,
    )) as {
      modules: { entryUrl: string; publicConfig?: unknown }[]
      rows: Array<{
        rowId: string
        moduleName: string
        enabled: boolean
        phase: string
        publicConfig?: unknown
        services?: string[]
        credentialRef?: unknown
      }>
    }
    expect(listed.modules).toHaveLength(1)
    expect(listed.rows).toMatchObject([
      {
        rowId: `web:${row.id}`,
        moduleName: row.id,
        enabled: true,
        phase: 'ready',
        publicConfig: { label: 'Public panel' },
        services: ['panel.search'],
      },
    ])
    expect(listed.modules[0]).toMatchObject({ publicConfig: { label: 'Public panel' } })
    expect(listed.rows[0]).not.toHaveProperty('config')
    expect(listed.rows[0]).not.toHaveProperty('credentialRef')
    const entryUrl = listed.modules[0]?.entryUrl
    if (!entryUrl) throw new Error('missing RPC module entry URL')
    expect(
      await service.call(
        '_agnes/v1/clientModules.read',
        { profile: 'local-dev', path: entryUrl, purpose: 'document' },
        authority,
      ),
    ).toMatchObject({ found: true })
    expect(
      await service.call(
        '_agnes/v1/clientModules.read',
        {
          profile: 'local-dev',
          path: entryUrl.replace(`${row.entry.integrity}/`, `${row.entry.integrity}0/`),
          purpose: 'document',
        },
        authority,
      ),
    ).toEqual({ found: false })
    await expect(
      service.call(
        '_agnes/v1/clientModules.callService',
        {
          profile: 'local-dev',
          rowId: `web:${row.id}`,
          sessionId: 'session-a',
          service: 'panel.search',
          input: { text: 'hello' },
        },
        authority,
      ),
    ).resolves.toMatchObject({
      output: {
        packageId: row.id,
        extension: row.id,
        service: 'panel.search',
        sessionId: 'session-a',
        input: { text: 'hello' },
      },
    })
    await expect(
      service.call(
        '_agnes/v1/clientModules.callEffect',
        {
          profile: 'local-dev',
          rowId: `web:${row.id}`,
          sessionId: 'session-a',
          service: 'panel.search',
          commandId: 'effect-1',
          input: { text: 'write' },
        },
        { ...authority, permissions: ['packages.read', 'extensions.execute'] },
      ),
    ).resolves.toMatchObject({ output: { commandId: 'effect-1', packageId: row.id } })
    expect(effectDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ packageId: row.id, extension: row.id, commandId: 'effect-1' }),
      expect.objectContaining({ principalId: 'test', clientId: 'test' }),
    )
    await expect(
      service.call(
        '_agnes/v1/clientModules.callService',
        {
          profile: 'local-dev',
          rowId: 'web:builtin:agnes/jobs',
          sessionId: 'session-a',
          service: 'jobs.read',
          input: {},
        },
        authority,
      ),
    ).rejects.toMatchObject({ code: -32006 })
    await expect(
      service.call(
        '_agnes/v1/clientModules.callService',
        {
          profile: 'local-dev',
          rowId: 'web:builtin:agnes/reply-suggestions',
          sessionId: 'session-a',
          service: 'replies.read',
          input: { turn: 1 },
        },
        authority,
      ),
    ).resolves.toMatchObject({ output: { extension: 'agnes/follow-up-hint', sessionId: 'session-a' } })
    await expect(
      service.call(
        '_agnes/v1/clientModules.callEffect',
        {
          profile: 'local-dev',
          rowId: 'web:builtin:agnes/jobs',
          sessionId: 'session-a',
          service: 'jobs.control',
          commandId: 'terminal-close',
          input: { operation: 'kill', jobId: 'pty-a' },
        },
        { ...authority, permissions: ['packages.read', 'extensions.execute'] },
      ),
    ).rejects.toMatchObject({ code: -32006 })
    await expect(
      service.call(
        '_agnes/v1/clientModules.callService',
        {
          profile: 'local-dev',
          rowId: 'web:builtin:agnes/jobs',
          sessionId: 'session-a',
          service: 'jobs.control',
          input: {},
        },
        authority,
      ),
    ).rejects.toMatchObject({ code: -32006 })
    currentInventory = inventory(
      installed({
        directory: files.packageDirectory,
        trusted: false,
        services: ['panel.search'],
        backend: true,
      }),
    )
    await expect(
      service.call(
        '_agnes/v1/clientModules.callService',
        {
          profile: 'local-dev',
          rowId: `web:${row.id}`,
          sessionId: 'session-a',
          service: 'panel.search',
          input: {},
        },
        authority,
      ),
    ).rejects.toMatchObject({ message: 'CAPABILITY_DENIED' })
    await expect(
      service.call(
        '_agnes/v1/clientModules.callEffect',
        {
          profile: 'local-dev',
          rowId: `web:${row.id}`,
          sessionId: 'session-a',
          service: 'panel.search',
          commandId: 'effect-after-untrust',
          input: {},
        },
        { ...authority, permissions: ['packages.read', 'extensions.execute'] },
      ),
    ).rejects.toMatchObject({ message: 'CAPABILITY_DENIED' })
    expect(effectDispatch).toHaveBeenCalledTimes(1)
    service.closeClientModules()
  })

  it('refuses callService/callEffect with E_PACKAGE_INTEGRITY once a corrupt operations journal has put the service into recovery, like clientModules.list', async () => {
    const files = fixture()
    const row = installed({
      directory: files.packageDirectory,
      services: ['panel.search'],
      backend: true,
    })
    const operationsDir = join(files.root, 'operations')
    mkdirSync(operationsDir, { recursive: true })
    // Same fault-injection technique as package-admin-control-plane.test.ts's "contains a corrupt
    // operation journal ..." test: an unparsable operations.json forces recoverPending() to throw
    // during boot, setting `this.recoveryError`.
    writeFileSync(join(operationsDir, 'operations.json'), '{ definitely-not-json')
    const registry = createClientModuleRegistry({ snapshotDirectory: () => files.snapshots })
    const serviceDispatch = vi.fn(async () => ({ output: { ok: true } }))
    const effectDispatch = vi.fn(async () => ({ output: { ok: true } }))
    const service = createPackageAdminService({
      manager: { inventory: async () => inventory(row) } as unknown as PackageManager,
      profileDirectory: async (profile) => {
        if (profile !== 'local-dev') throw new Error('profile mismatch')
        return files.root
      },
      operations: new FilePackageOperationStore(operationsDir),
      clientModules: registry,
      activation: { actual: async () => running(row.entry.integrity) } as never,
      clientServiceCall: serviceDispatch as never,
      clientEffectCall: effectDispatch as never,
    })
    const authority = {
      audience: 'admin' as const,
      principalId: 'test',
      clientId: 'test',
      permissions: ['packages.read' as const, 'extensions.execute' as const],
    }
    // Contract reference point: clientModules.list already refuses this way.
    await expect(
      service.call('_agnes/v1/clientModules.list', { profile: 'local-dev' }, authority),
    ).rejects.toMatchObject({ data: { reason: 'E_PACKAGE_INTEGRITY' } })
    await expect(
      service.call('_agnes/v1/clientModules.uiEntries', { profile: 'local-dev' }, authority),
    ).rejects.toMatchObject({ data: { reason: 'E_PACKAGE_INTEGRITY' } })
    // callService/callEffect rebuild the identical roster via clientModules.list(...) before
    // dispatching into extension backend code, so they must refuse the same way -- before ever
    // reaching the backend dispatch.
    await expect(
      service.call(
        '_agnes/v1/clientModules.callService',
        {
          profile: 'local-dev',
          rowId: `web:${row.id}`,
          sessionId: 'session-a',
          service: 'panel.search',
          input: {},
        },
        authority,
      ),
    ).rejects.toMatchObject({ data: { reason: 'E_PACKAGE_INTEGRITY' } })
    await expect(
      service.call(
        '_agnes/v1/clientModules.callEffect',
        {
          profile: 'local-dev',
          rowId: `web:${row.id}`,
          sessionId: 'session-a',
          service: 'panel.search',
          commandId: 'effect-1',
          input: {},
        },
        authority,
      ),
    ).rejects.toMatchObject({ data: { reason: 'E_PACKAGE_INTEGRITY' } })
    expect(serviceDispatch).not.toHaveBeenCalled()
    expect(effectDispatch).not.toHaveBeenCalled()
    service.closeClientModules()
  })
})

it.each([
  { actual: 'running', actualIntegrity: `sha256-${'1'.repeat(64)}` },
  { actual: 'running' },
  { actual: 'starting' },
  { actual: 'failed' },
  { actual: 'restart-required' },
  { actual: 'running', generationRestart: true },
] as const)('projects the generation owner state for a pending local edit: $actual', async (observation) => {
  const files = fixture()
  const base = installed({ directory: files.packageDirectory, backend: true })
  const row: InstalledPackage = {
    ...base,
    localReloadRequired: true,
    entry: { ...base.entry, version: '1.0.0', source: { type: 'local', ref: 'local:workspace/panel' } },
    capabilityHash: 'a'.repeat(64),
    contributions: [],
  }
  const service = createPackageAdminService({
    manager: { inventory: async () => inventory(row) } as unknown as PackageManager,
    profileDirectory: async () => files.root,
    operations: new FilePackageOperationStore(join(files.root, 'operations')),
    activation: {
      actual: async () => observation,
      generations: async () => ({
        generations: [],
        plugins:
          'generationRestart' in observation
            ? [
                {
                  id: row.id,
                  state: 'restart-required',
                  boundSessions: 0,
                  drainingSessions: 0,
                  historicalSessions: 0,
                },
              ]
            : [],
      }),
    } as never,
  })
  const result = (await service.call(
    '_agnes/v1/packages.list',
    { profile: 'local-dev' },
    {
      audience: 'admin',
      principalId: 'test',
      clientId: 'test',
      permissions: ['packages.read'],
    },
  )) as { packages: { actual: string; primaryStatus: { state: string } }[] }
  expect(result.packages[0]?.actual).toBe(
    'generationRestart' in observation ? 'restart-required' : observation.actual,
  )
  expect(result.packages[0]?.primaryStatus.state).toBe(
    'generationRestart' in observation || observation.actual === 'restart-required'
      ? 'restart-required'
      : observation.actual === 'running'
        ? 'ready'
        : 'blocked',
  )
})
