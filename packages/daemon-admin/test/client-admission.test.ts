import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import type { InstalledInventory, InstalledPackage, PackageManager } from '@agnes/package-manager'
import * as packageManager from '@agnes/package-manager'
import { buildRuntimeTarget, createPluginRow, encodeRuntimeTargetArtifact } from '@agnes/plugin-runtime/host'
import {
  type ClientContribution,
  type PluginUiEntryDeclaration,
  projectAdditiveClientModuleRows,
  projectClientModuleRows,
  validatePackageAdminCall,
  validatePackageAdminData,
} from '@agnes/protocol'
import { UI_COMPONENT_MODULE_BYTES } from '@agnes/protocol/intelligent-ui'
import { afterEach, expect, it, vi } from 'vitest'
import type { AdditiveUiGrant, AdditiveUiObservation } from '../src/packages/additive-ui.js'
import { admissionDigest } from '../src/packages/client-admission.js'
import { additiveUiClientClosure } from '../src/packages/client-module-snapshots.js'
import { type ClientModulesChanged, createClientModuleRegistry } from '../src/packages/client-modules.js'
import type { PackageActivationObservation } from '../src/packages/handler.js'
import { createPackageAdminService } from '../src/packages/handler.js'
import { FilePackageOperationStore } from '../src/packages/operations.js'
import { projectPluginUiEntries } from '../src/packages/plugin-ui-entries.js'
import { scopedPackageProfileDirectory } from '../src/packages/project.js'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

function deferred() {
  let resolve = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function fixture(
  clients: ClientContribution[],
  services = false,
  renderer = 'export function render() {}',
) {
  const profile = 'local-dev'
  const root = await mkdtemp(join(tmpdir(), 'agh-admission-'))
  roots.push(root)
  const directory = join(root, 'installed')
  await mkdir(directory)
  for (const [name, source] of Object.entries({
    'entry.js': 'export { shared } from "./shared.js"',
    'style.css': '.page { color: red }',
    'shared.js': 'export const shared = true',
    'other.js': 'export const sibling = true',
    'renderer.js': renderer,
  }))
    await writeFile(join(directory, name), source)
  const id = '@acme/panel'
  const integrity = packageManager.hashDirectory(directory, { exclude: [] })
  const row: InstalledPackage = {
    id,
    directory,
    entry: {
      source: { type: 'file', ref: 'file:./ordinary' },
      version: '1.0.0',
      integrity,
      treeIntegrity: integrity,
      trust: 'trusted',
      license: 'MIT',
      state: { installed: '2026-11-26T00:00:00.000Z', trusted: '2026-11-26T00:00:00.000Z', enabled: true },
      previous: null,
      dependencies: {},
    },
    capabilityHash: 'a'.repeat(64),
    trusted: true,
    enabled: true,
    blockers: [],
    verifiedRollbackTarget: null,
    contributions: clients.map((client, index) => ({
      kind: 'extension',
      id: `acme/row-${index}`,
      path: './manifest.json',
      apiRange: '*',
      capabilities: services ? { ui: true, tools: { prefix: 'panel_' } } : { ui: true },
      client,
    })),
  }
  const inventory = { profile, hash: 'a', packages: [row] }
  return { root, row, inventory }
}

it('binds additive roster rows and bytes to the exact current client, profile and approval instance', async () => {
  const client: ClientContribution = {
    id: 'additive',
    supportsAdditiveUi: true,
    lifetime: 'profile',
    entry: './entry.js',
    styles: ['./style.css'],
    homeEntries: [
      { id: 'second', placement: 'primary' },
      { id: 'first', placement: 'primary' },
    ],
    services: ['panel.read'],
    streams: ['panel.events'],
    requiresBackendRows: ['ext:acme/dependency'],
  }
  const sibling: ClientContribution = { id: 'existing', lifetime: 'profile', entry: './other.js' }
  const fixtureData = await fixture([])
  const { root } = fixtureData
  const { directory, entry, id, capabilityHash } = fixtureData.row
  if (!directory || !entry.treeIntegrity) throw new Error('Missing fixture identity')
  const source = { type: 'file' as const, ref: 'file:./panel.tgz' }
  const descriptor = './agnes.client.json'
  const approvedRowId = `web:${id}:additive`
  const existingRowId = `web:${id}:existing`
  const row: InstalledPackage = {
    ...fixtureData.row,
    entry: { ...entry, source, declaredCapabilities: { ui: true } },
    contributions: [
      {
        kind: 'client',
        id: 'plugin/0000000000000001',
        rowId: 'ext:acme/additive',
        path: descriptor,
        client,
        authoredClientFields: Object.keys(client),
      },
      {
        kind: 'client',
        id: 'plugin/0000000000000002',
        rowId: 'ext:acme/existing',
        path: descriptor,
        client: sibling,
      },
    ],
  }
  const inventory = { ...fixtureData.inventory, packages: [row] }
  const closureDigest = await additiveUiClientClosure(directory, descriptor, client)
  if (!closureDigest) throw new Error('Missing fixture closure')
  const grant: AdditiveUiGrant = {
    approvalId: '810f4709-2883-4b78-8180-44e16f507e59',
    packageId: id,
    moduleClientId: 'additive',
    rowId: approvedRowId,
    version: entry.version,
    source,
    integrity: entry.integrity,
    treeIntegrity: entry.treeIntegrity,
    capabilityHash,
    declarationDigest: admissionDigest(client),
    closureDigest,
    approvedAt: '2026-12-08T12:00:00.000Z',
    pages: ['first', 'second'],
  }
  let approved: AdditiveUiGrant | undefined = grant
  let authority: 'available' | 'initial' | 'final' = 'available'
  let presentationRevision = 1
  let adoptAdditiveClient = false
  let actualVersion = entry.version
  let actual: PackageActivationObservation['actual'] = 'running'
  const ownerRow = 'ext:acme/additive'
  const dependencyRow = 'ext:acme/dependency'
  const target = encodeRuntimeTargetArtifact(
    buildRuntimeTarget({
      rows: [
        [approvedRowId, 'client'],
        [existingRowId, 'client'],
        [ownerRow, 'main'],
        ['ext:acme/existing', 'other'],
        [dependencyRow, 'dependency'],
      ].map(([rowId, mount]) =>
        createPluginRow({
          id: rowId ?? '',
          plugin: `${id}@${entry.integrity}/${mount}`,
          snapshotDigest: entry.integrity,
          entryRevision: entry.integrity,
          exportName: mount ?? '',
          extrasRevision: 'none',
          mountRevision: mount === 'client' ? 'host-web-row:v1' : 'host-ordinary-row:v1',
          runtime: 'in-process',
        }),
      ),
      resources: { mcp: [], skills: {} },
      resourceRevision: 'a'.repeat(64),
      compositeRevision: 'b'.repeat(64),
    }),
  )
  const runningRows = new Set([ownerRow, dependencyRow])
  let activeBackendRows: ReadonlySet<string> | undefined = runningRows
  const registryOptions = {
    runtimeArtifacts: () => ({
      desired: target,
      lastGood: target,
      activeBackendRows: runningRows,
    }),
    activeProfileBackendRows: async () => activeBackendRows,
  }
  const registry = createClientModuleRegistry({
    ...registryOptions,
    snapshotDirectory: (_profile, dir) => join(dir, 'snapshots'),
  })
  const legacy = {
    profile: inventory.profile,
    profileDirectory: root,
    inventory,
    actual: async () => ({ actual, actualIntegrity: entry.integrity, actualVersion }),
    refreshInventory: async () => inventory,
    presentation: async () => ({
      revision: presentationRevision,
      grants: [
        {
          packageId: id,
          clientId: 'existing',
          rowId: existingRowId,
          declarationDigest: admissionDigest(sibling),
          consent: 'existing',
          roles: [],
          pages: [],
        },
        ...(adoptAdditiveClient
          ? [
              {
                packageId: id,
                clientId: grant.moduleClientId,
                rowId: approvedRowId,
                declarationDigest: grant.declarationDigest,
                consent: 'application',
                roles: [],
                pages: grant.pages,
              },
            ]
          : []),
      ],
      current: async () => true,
    }),
  }
  const input = {
    ...legacy,
    additive: async (): Promise<AdditiveUiObservation> => {
      if (authority === 'initial') return { kind: 'unavailable' }
      const current = approved
      return {
        kind: 'available',
        profile: inventory.profile,
        approvals: current ? [current] : [],
        current: async () => {
          if (authority === 'final') throw new Error('Approval storage read failed')
          return approved === current
        },
      }
    },
  }
  const read = (path: string, scope = input, purpose: 'document' | 'isolated-component' = 'document') =>
    registry.read({ ...scope, path, purpose })
  const bytes = (text: string) => ({ found: true, base64: Buffer.from(text).toString('base64') })
  const absent = { found: false }
  const notices: ClientModulesChanged[] = []
  try {
    const original = await registry.list(legacy)
    expect(original.rows.map((row) => row.rowId)).toEqual([existingRowId])
    const originalProjected = projectClientModuleRows(original)
    const admitted = projectAdditiveClientModuleRows(await registry.list(input))
    const scoped = admitted.rows.find((item) => item.rowId === approvedRowId)
    expect(scoped).toMatchObject({
      documentAdmission: {
        kind: 'approved-additive',
        bindingDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        approvedAt: grant.approvedAt,
      },
      homeEntries: [
        { id: 'first', placement: 'primary' },
        { id: 'second', placement: 'primary' },
      ],
      services: ['panel.read'],
      streams: ['panel.events'],
    })
    expect(admitted.rows.map((row) => row.rowId).sort()).toEqual([approvedRowId, existingRowId])
    expect(admitted.modules).toEqual(originalProjected.modules)
    expect(projectClientModuleRows(admitted).rows).toEqual(originalProjected.rows)
    expect((await registry.list(legacy)).revision).toBe(original.revision)
    if (!scoped?.entryUrl || !scoped.styleUrls?.[0]) throw new Error('Missing additive URLs')
    const asset = scoped.entryUrl
    const css = scoped.styleUrls[0]
    expect(asset).toMatch(/^\/plugins\/_additive\/@acme\/panel\/[a-f0-9]{64}\/entry\.js$/)
    expect(await read(asset)).toEqual(bytes('export { shared } from "./shared.js"'))
    expect(await read(css)).toEqual(bytes('.page { color: red }'))
    const relative = (leaf: string) => new URL(leaf, `https://example.invalid${asset}`).pathname
    expect(await read(relative('./shared.js'))).toEqual(bytes('export const shared = true'))
    expect(await read(relative('./other.js'))).toEqual(absent)
    expect(await read(`/plugins/${id}/${entry.integrity}/entry.js`)).toEqual(absent)
    expect(await registry.read({ ...legacy, path: asset, purpose: 'document' })).toEqual(absent)
    expect(await read(asset, input, 'isolated-component')).toEqual(absent)
    const otherProfile = 'another-profile'
    const otherInventory = { ...inventory, profile: otherProfile }
    const other = {
      ...input,
      profile: otherProfile,
      profileDirectory: join(root, 'other-profile'),
      inventory: otherInventory,
      refreshInventory: async () => otherInventory,
    }
    expect((await registry.list(other)).rows.map((row) => row.rowId)).toEqual([existingRowId])
    expect(await read(asset, other)).toEqual(absent)

    presentationRevision++
    const updated = (await registry.list(input)).rows.find((row) => row.rowId === approvedRowId)
    expect(updated?.documentAdmission).toEqual(scoped.documentAdmission)
    expect(updated?.entryUrl).toBe(asset)
    expect(await read(asset)).toEqual(bytes('export { shared } from "./shared.js"'))
    adoptAdditiveClient = true
    presentationRevision++
    const adopted = (await registry.list(input)).rows.find((row) => row.rowId === approvedRowId)
    expect(adopted?.documentAdmission?.kind).toBe('approved-presentation')
    expect(adopted?.entryUrl).toBe(`/plugins/${id}/${entry.integrity}/entry.js`)
    expect(await read(asset)).toEqual(absent)
    adoptAdditiveClient = false
    presentationRevision++
    expect((await registry.list(input)).rows.find((row) => row.rowId === approvedRowId)?.entryUrl).toBe(asset)
    for (const state of ['starting', 'unavailable', 'running'] as const) {
      actual = state
      if (state === 'running') activeBackendRows = undefined
      expect(await read(asset)).toEqual(absent)
      const paused = await registry.list(input)
      expect(paused.additiveAuthority).toBe('unavailable')
      expect(paused.rows.map((row) => row.rowId)).toEqual([existingRowId])
      actual = 'running'
      activeBackendRows = runningRows
      expect(
        (await registry.list(input)).rows.find((row) => row.rowId === approvedRowId)?.documentAdmission,
      ).toEqual(scoped.documentAdmission)
      expect(await read(asset)).toEqual(bytes('export { shared } from "./shared.js"'))
    }
    for (const inactive of [ownerRow, dependencyRow]) {
      activeBackendRows = new Set([...runningRows].filter((row) => row !== inactive))
      expect(await read(asset)).toEqual(absent)
      const refused = await registry.list(input)
      expect(refused).not.toHaveProperty('additiveAuthority')
      expect(refused.rows.map((row) => row.rowId)).toEqual([existingRowId])
    }
    activeBackendRows = runningRows
    expect((await registry.list(input)).rows.find((row) => row.rowId === approvedRowId)?.entryUrl).toBe(asset)
    const legacyRevision = (await registry.list(legacy)).revision
    registry.subscribe((event) => notices.push(event))
    for (const phase of ['initial', 'final'] as const) {
      authority = phase
      const paused = await registry.refresh(input, 'inventory', '@acme/unrelated')
      expect(paused.additiveAuthority).toBe('unavailable')
      expect(paused.rows.map((row) => row.rowId)).toEqual([existingRowId])
      expect(notices.splice(0)).toEqual([
        { profile: inventory.profile, reason: 'resources', revision: paused.revision },
      ])
      expect((await registry.list(input)).additiveAuthority).toBe('unavailable')
      expect((await registry.list(legacy)).revision).toBe(legacyRevision)
      expect(notices).toEqual([])
      expect(await read(asset)).toEqual(absent)
      authority = 'available'
      expect((await registry.list(input)).rows.find((row) => row.rowId === approvedRowId)?.entryUrl).toBe(
        asset,
      )
      notices.length = 0
    }
    for (const mismatch of [
      { closureDigest: `sha256-${'b'.repeat(64)}` },
      { rowId: existingRowId },
      { source: { type: 'file' as const, ref: 'file:./another-archive.tgz' } },
    ]) {
      approved = { ...grant, ...mismatch }
      expect((await registry.list(input)).rows.map((row) => row.rowId)).toEqual([existingRowId])
      expect(await read(asset)).toEqual(absent)
    }
    approved = grant
    actualVersion = '2.0.0'
    expect((await registry.list(input)).rows.map((row) => row.rowId)).toEqual([existingRowId])
    actualVersion = entry.version
    expect((await registry.list(input)).rows.find((row) => row.rowId === approvedRowId)?.entryUrl).toBe(asset)

    const atFreshInventory = deferred()
    const finishInventory = deferred()
    const pending = read(asset, {
      ...input,
      refreshInventory: async () => {
        atFreshInventory.resolve()
        await finishInventory.promise
        return inventory
      },
    })
    try {
      await Promise.race([
        atFreshInventory.promise,
        pending.then(() => {
          throw new Error('Published additive bytes settled without a fresh observation')
        }),
      ])
      approved = undefined
    } finally {
      finishInventory.resolve()
    }
    expect(await pending).toEqual(absent)
    notices.length = 0
    const revoked = await registry.refresh(input, 'resources', id)
    expect(revoked).not.toHaveProperty('additiveAuthority')
    expect(revoked.rows.map((row) => row.rowId)).toEqual([existingRowId])
    expect(notices).toEqual([
      {
        profile: inventory.profile,
        packageId: id,
        reason: 'resources',
        revision: revoked.revision,
      },
    ])
    expect(await read(css)).toEqual(absent)
    approved = { ...grant, approvalId: '884abd8f-3f86-49dc-955b-ba295fc8c3bc' }
    const reapproved = (await registry.list(input)).rows.find((row) => row.rowId === approvedRowId)?.entryUrl
    expect(reapproved).toBeDefined()
    if (!reapproved) throw new Error('Missing reapproval URL')
    expect(reapproved).not.toBe(asset)
    expect(await read(asset)).toEqual(absent)
    expect(await read(reapproved)).toEqual(bytes('export { shared } from "./shared.js"'))

    const siblingSource = 'export const sibling = true'
    const siblingUrl = `/plugins/${id}/${entry.integrity}/other.js`
    for (const warm of [true, false]) {
      const quotaRegistry = createClientModuleRegistry({
        ...registryOptions,
        snapshotDirectory: () => join(root, warm ? 'warm-quota' : 'cold-quota'),
        quotaBytes: Buffer.byteLength(siblingSource),
      })
      try {
        const legacyReady = warm ? await quotaRegistry.list(legacy) : undefined
        if (legacyReady) expect(legacyReady.rows.map((item) => item.rowId)).toEqual([existingRowId])
        for (let attempt = 0; attempt < 2; attempt++) {
          const limited = projectAdditiveClientModuleRows(await quotaRegistry.list(input))
          expect(limited).toMatchObject({
            additiveAuthority: 'unavailable',
            rows: [{ rowId: existingRowId, entryUrl: siblingUrl }],
            modules: [{ rowId: existingRowId, entryUrl: siblingUrl }],
          })
          expect(limited.statuses).toContainEqual(
            expect.objectContaining({ packageId: id, state: 'blocked', reason: 'snapshot-quota-exceeded' }),
          )
          if (legacyReady) expect(limited.rows).toEqual(projectClientModuleRows(legacyReady).rows)
          expect(await quotaRegistry.read({ ...input, path: siblingUrl, purpose: 'document' })).toEqual(
            bytes(siblingSource),
          )
          expect(await quotaRegistry.read({ ...input, path: reapproved, purpose: 'document' })).toEqual(
            absent,
          )
        }
      } finally {
        quotaRegistry.close()
      }
    }
  } finally {
    registry.close()
  }
})

it('serves only the consented client closure, and accepts renderer source only as its exact data leaf', async () => {
  const approved: ClientContribution = {
    id: 'approved',
    lifetime: 'profile',
    entry: 'entry.js',
    styles: ['style.css'],
    homeEntries: [
      { id: 'home', placement: 'primary' },
      { id: 'unused', placement: 'primary' },
    ],
  }
  const { root, row, inventory } = await fixture([
    approved,
    { id: 'other', entry: 'other.js' },
    {
      id: 'renderer',
      entry: 'renderer.js',
      intelligentComponents: [
        {
          kind: '@acme/panel/diff@1',
          propsSchema: { type: 'object' },
          maxPropsBytes: 256,
          fallback: 'Use the table.',
          accessibility: { label: 'Differences', keyboard: true },
        },
      ],
    },
  ])
  const registry = createClientModuleRegistry({ snapshotDirectory: () => join(root, 'snapshots') })
  let consent = false
  let revokeDuringFinalCheck = false
  let presentationChecks = 0
  let authorityFailure: 'initial' | 'recheck' | undefined
  const authorityError = new Error('Private authority read failure')
  const input = {
    profile: inventory.profile,
    profileDirectory: root,
    inventory,
    actual: async () => undefined,
    refreshInventory: async () => inventory,
    presentation: async () => {
      if (authorityFailure === 'initial') throw authorityError
      const saved = consent
      return {
        revision: saved ? 7 : 8,
        grants: saved
          ? [
              {
                rowId: 'web:@acme/panel:approved',
                packageId: row.id,
                clientId: 'approved',
                declarationDigest: admissionDigest(approved),
                consent: 'reviewed consent',
                roles: [],
                pages: ['home'],
              },
            ]
          : [],
        current: async () => {
          if (authorityFailure === 'recheck') throw authorityError
          if (revokeDuringFinalCheck && ++presentationChecks === 2) consent = false
          return consent === saved
        },
      }
    },
  }
  const asset = (leaf: string, purpose: 'document' | 'isolated-component' = 'document') =>
    registry.read({ ...input, path: `/plugins/${row.id}/${row.entry.integrity}/${leaf}`, purpose })
  try {
    const blocked = await registry.list(input)
    expect(blocked).not.toHaveProperty('presentationAuthority')
    expect(blocked.modules).toEqual([])
    expect(blocked.statuses).toContainEqual(expect.objectContaining({ reason: 'native-ui-not-admitted' }))
    expect(await asset('entry.js')).toEqual({ found: false })
    consent = true
    const admitted = await registry.list(input)
    expect(admitted.modules.map((row) => row.rowId)).toEqual(['web:@acme/panel:approved'])
    const approvedRow = projectClientModuleRows(admitted).rows?.find((item) => item.clientId === 'approved')
    expect(approvedRow).toMatchObject({
      documentAdmission: {
        kind: 'approved-presentation',
        bindingDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        presentationRevision: 7,
      },
      homeEntries: [{ id: 'home', placement: 'primary' }],
    })
    expect(validatePackageAdminData('ClientModuleRosterRow', approvedRow).ok).toBe(true)
    for (const documentAdmission of [
      { kind: 'approved-presentation', bindingDigest: '0'.repeat(64) },
      { kind: 'release', bindingDigest: '0'.repeat(64), presentationRevision: 7 },
    ]) {
      expect(
        validatePackageAdminData('ClientModuleRosterRow', { ...approvedRow, documentAdmission }).ok,
      ).toBe(false)
    }
    for (const leaf of ['entry.js', 'style.css', 'shared.js'])
      expect(await asset(leaf)).toMatchObject({ found: true })
    expect(await asset('other.js')).toEqual({ found: false })
    expect(await asset('renderer.js')).toEqual({ found: false })
    expect(await asset('shared.js', 'isolated-component')).toEqual({ found: false })
    expect(await asset('renderer.js', 'isolated-component')).toEqual({
      found: true,
      base64: Buffer.from('export function render() {}').toString('base64'),
    })
    const notices: ClientModulesChanged[] = []
    registry.subscribe((event) => notices.push(event))
    for (const phase of ['initial', 'recheck'] as const) {
      authorityFailure = phase
      expect(await asset('entry.js')).toEqual({ found: false })
      const beforeList = notices.length
      const unavailable = await registry.list(input)
      expect(unavailable).toMatchObject({ presentationAuthority: 'unavailable', modules: [] })
      expect(unavailable.rows).toEqual([
        expect.objectContaining({
          rendererDataUrl: expect.stringContaining('/renderer.js?agnes_ui_source=1'),
        }),
      ])
      expect(unavailable.revision).not.toBe(blocked.revision)
      expect(unavailable.revision).not.toBe(admitted.revision)
      const projected = projectClientModuleRows(unavailable)
      expect(projected.presentationAuthority).toBe('unavailable')
      expect(JSON.stringify(projected)).not.toContain(authorityError.message)
      expect(validatePackageAdminCall('_agnes/v1/clientModules.list', 'result', projected).ok).toBe(true)
      expect(notices).toHaveLength(beforeList)
      expect(await asset('style.css')).toEqual({ found: false })
      expect(await asset('renderer.js', 'isolated-component')).toEqual({
        found: true,
        base64: Buffer.from('export function render() {}').toString('base64'),
      })
      const beforeRecovery = notices.length

      authorityFailure = undefined
      const recovered = await registry.list(input)
      expect(recovered).not.toHaveProperty('presentationAuthority')
      expect(recovered.revision).toBe(admitted.revision)
      expect(projectClientModuleRows(recovered).rows?.find((item) => item.clientId === 'approved')).toEqual(
        approvedRow,
      )
      expect(notices).toHaveLength(beforeRecovery)
    }
    notices.length = 0
    authorityFailure = 'initial'
    const refreshed = await registry.refresh(input, 'trust', row.id)
    expect(refreshed.presentationAuthority).toBe('unavailable')
    expect(notices.splice(0)).toEqual([
      { profile: inventory.profile, revision: refreshed.revision, reason: 'trust', packageId: row.id },
    ])
    authorityFailure = undefined

    revokeDuringFinalCheck = true
    expect(
      await Promise.all([asset('entry.js'), asset('style.css'), asset('renderer.js', 'isolated-component')]),
    ).toEqual([
      { found: false },
      { found: false },
      { found: true, base64: Buffer.from('export function render() {}').toString('base64') },
    ])
    const withdrawn = await registry.list(input)
    expect(withdrawn).not.toHaveProperty('presentationAuthority')
    expect(withdrawn.modules).toEqual([])
    expect(withdrawn.revision).toBe(blocked.revision)
    expect(notices).toEqual([
      { profile: inventory.profile, revision: withdrawn.revision, reason: 'inventory' },
    ])
    expect(await asset('entry.js')).toEqual({ found: false })
  } finally {
    registry.close()
  }
})

it.each([
  'grants',
  'inventory',
  'inventory-mismatch',
  'activation',
  'composition',
  'other-composition',
  'close',
] as const)('checks published document bytes when the final observation changes: %s', async (change) => {
  const client: ClientContribution = { id: 'approved', lifetime: 'profile', entry: 'entry.js' }
  const { root, row, inventory } = await fixture([client])
  const rowId = `web:${row.id}`
  let visible = true
  let otherModule = false
  let grantsAvailable = true
  let activation = 1
  const registry = createClientModuleRegistry({
    snapshotDirectory: (_profile, directory) => join(directory, 'snapshots'),
    activationEpoch: () => activation,
    composition: () => ({
      shell: {
        modules: visible ? [rowId, ...(otherModule ? ['web:another/panel'] : [])] : ['web:another/panel'],
      },
    }),
  })
  const input = {
    profile: inventory.profile,
    profileDirectory: root,
    inventory,
    actual: async () => undefined,
    refreshInventory: async () => inventory,
    presentation: async () => ({
      revision: 7,
      grants: grantsAvailable
        ? [
            {
              rowId,
              packageId: row.id,
              clientId: 'approved',
              declarationDigest: admissionDigest(client),
              consent: 'reviewed',
              roles: [],
              pages: ['home'],
            },
          ]
        : [],
      // An unavailable reviewed dependency can remove grants without rewriting persisted consent.
      current: async () => true,
    }),
  }
  const atFreshInventory = deferred()
  const finishFreshInventory = deferred()
  try {
    const path = `/plugins/${row.id}/${row.entry.integrity}/entry.js`
    const asset = { ...input, path, purpose: 'document' as const }
    const bytes = {
      found: true,
      base64: Buffer.from('export { shared } from "./shared.js"').toString('base64'),
    }
    const admitted = await registry.list(input)
    expect(admitted.rows?.[0]?.entryUrl).toBe(path)
    expect(await registry.read(asset)).toEqual(bytes)
    expect(await registry.read({ ...asset, inventory: { ...inventory } })).toEqual(bytes)
    const notices: unknown[] = []
    registry.subscribe((event) => notices.push(event))
    const pending = registry.read({
      ...asset,
      refreshInventory: async () => {
        atFreshInventory.resolve()
        await finishFreshInventory.promise
        if (change === 'inventory') throw new Error('An installed package failed integrity verification')
        if (change === 'inventory-mismatch') return { ...inventory, hash: 'changed' }
        return inventory
      },
    })
    await Promise.race([
      atFreshInventory.promise,
      pending.then(() => {
        throw new Error('Published bytes settled without a fresh inventory observation')
      }),
    ])
    if (change === 'grants') grantsAvailable = false
    if (change === 'activation') activation++
    if (change === 'composition') visible = false
    if (change === 'other-composition') otherModule = true
    if (change === 'close') registry.close()
    finishFreshInventory.resolve()
    expect(await pending).toEqual(change === 'other-composition' ? bytes : { found: false })
    if (change === 'inventory' || change === 'inventory-mismatch' || change === 'grants')
      expect(notices).toContainEqual({
        profile: inventory.profile,
        revision: expect.stringMatching(/^sha256-[a-f0-9]{64}$/),
        reason: 'resources',
      })
    if (change === 'other-composition' || change === 'close')
      expect(notices).not.toContainEqual(expect.objectContaining({ reason: 'resources' }))
  } finally {
    finishFreshInventory.resolve()
    registry.close()
  }
})

it('uses each request’s approval adapter when adjacent reads have different authority', async () => {
  const client: ClientContribution = { id: 'approved', lifetime: 'profile', entry: 'entry.js' }
  const { root, row, inventory } = await fixture([client])
  const registry = createClientModuleRegistry({ snapshotDirectory: () => join(root, 'snapshots') })
  const input = {
    profile: inventory.profile,
    profileDirectory: root,
    inventory,
    actual: async () => undefined,
    refreshInventory: async () => inventory,
    presentation: async () => ({
      revision: 7,
      grants: [
        {
          rowId: `web:${row.id}`,
          packageId: row.id,
          clientId: 'approved',
          declarationDigest: admissionDigest(client),
          consent: 'reviewed',
          roles: [],
          pages: ['home'],
        },
      ],
      current: async () => true,
    }),
  }
  try {
    const path = (await registry.list(input)).rows?.[0]?.entryUrl
    if (!path) throw new Error('Expected a published document')
    const asset = { ...input, path, purpose: 'document' as const }
    const results = await Promise.all([
      registry.read(asset),
      registry.read({
        ...asset,
        presentation: async () => ({ revision: 7, grants: [], current: async () => true }),
      }),
    ])
    expect(results).toEqual([
      { found: true, base64: Buffer.from('export { shared } from "./shared.js"').toString('base64') },
      { found: false },
    ])
  } finally {
    registry.close()
  }
})

it.each([0, 1])(
  'drains published source checks before falling back when tree %i changes',
  async (damaged) => {
    const client: ClientContribution = { id: 'approved', lifetime: 'profile', entry: 'entry.js' }
    const first = await fixture([client])
    const second = await fixture([client])
    const sibling = { ...second.row, id: '@acme/sibling' }
    const third = await fixture([client])
    const packages = [first.row, sibling, { ...third.row, id: '@acme/third' }]
    const inventory = { ...first.inventory, packages }
    const started: string[] = []
    let siblingFinished = false
    let crossedBeforeDrain = false
    const observeDeliveryBoundary = () => {
      if (started.length && !siblingFinished) crossedBeforeDrain = true
    }
    const registry = createClientModuleRegistry({
      snapshotDirectory: () => {
        observeDeliveryBoundary()
        return join(first.root, 'snapshots')
      },
    })
    const changes: string[] = []
    const input = {
      profile: inventory.profile,
      profileDirectory: first.root,
      inventory,
      actual: async () => undefined,
      refreshInventory: async () => {
        observeDeliveryBoundary()
        return inventory
      },
      presentation: async () => ({
        revision: 7,
        grants: packages.map(({ id }) => ({
          rowId: `web:${id}`,
          packageId: id,
          clientId: 'approved',
          declarationDigest: admissionDigest(client),
          consent: 'reviewed',
          roles: [],
          pages: ['home'],
        })),
        current: async () => true,
      }),
    }
    try {
      const roster = await registry.list(input)
      expect(roster.rows).toHaveLength(3)
      const read = ({ id, entry }: InstalledPackage) =>
        registry.read({
          ...input,
          path: `/plugins/${id}/${entry.integrity}/entry.js`,
          purpose: 'document',
        })
      const original = {
        found: true,
        base64: Buffer.from('export { shared } from "./shared.js"').toString('base64'),
      }
      expect(await Promise.all(packages.map(read))).toEqual([original, original, original])
      registry.subscribe(({ revision }) => changes.push(revision))
      const directory = packages[damaged]?.directory
      if (!directory) throw new Error('Missing installed fixture')
      // Mutate an unserved leaf without changing file size or the observed inventory.
      const path = join(directory, 'other.js')
      const { atime, mtime } = await stat(path)
      await writeFile(path, 'export const sibling = null')
      await utimes(path, atime, mtime)
      const atProof = deferred()
      const finishDamaged = deferred()
      const damagedChecked = deferred()
      const finishSibling = deferred()
      const hashDirectoryAsync = packageManager.hashDirectoryAsync
      const proof = vi
        .spyOn(packageManager, 'hashDirectoryAsync')
        .mockImplementation(async (dir, options) => {
          if (options?.verifyFiles?.size !== 0) return hashDirectoryAsync(dir, options)
          started.push(dir)
          atProof.resolve()
          await (dir === directory ? finishDamaged.promise : finishSibling.promise)
          try {
            return await hashDirectoryAsync(dir, options)
          } finally {
            if (dir === directory) damagedChecked.resolve()
            else if (dir !== third.row.directory) siblingFinished = true
          }
        })
      // One batch serves both packages, so both of their source trees are checked concurrently.
      const pending = Promise.all([read(first.row), read(sibling)])
      const firstTwo = [first.row.directory, sibling.directory]
      try {
        await Promise.race([
          atProof.promise,
          pending.then(() => {
            throw new Error('Published read settled without checking source trees')
          }),
        ])
        await setImmediate()
        expect(started).toEqual(firstTwo)
        finishDamaged.resolve()
        await damagedChecked.promise
        await setImmediate()
        expect(crossedBeforeDrain).toBe(false)
        finishSibling.resolve()
        expect(await pending).toEqual(
          damaged === 0 ? [{ found: false }, original] : [original, { found: false }],
        )
        expect(crossedBeforeDrain).toBe(false)
        expect(started).toEqual(firstTwo)
      } finally {
        finishDamaged.resolve()
        finishSibling.resolve()
        await pending
        proof.mockRestore()
      }
      expect(changes[0]).toBeDefined()
      expect(changes[0]).not.toBe(roster.revision)
      expect(await read(sibling)).toEqual(damaged === 1 ? { found: false } : original)
    } finally {
      registry.close()
    }
  },
)

it('checks only the read package source tree on a lone published read', async () => {
  const client: ClientContribution = { id: 'approved', lifetime: 'profile', entry: 'entry.js' }
  const first = await fixture([client])
  const second = await fixture([client])
  const other = { ...second.row, id: '@acme/other' }
  const packages = [first.row, other]
  const inventory = { ...first.inventory, packages }
  const registry = createClientModuleRegistry({ snapshotDirectory: () => join(first.root, 'snapshots') })
  const input = {
    profile: inventory.profile,
    profileDirectory: first.root,
    inventory,
    actual: async () => undefined,
    refreshInventory: async () => inventory,
    presentation: async () => ({
      revision: 7,
      grants: packages.map(({ id }) => ({
        rowId: `web:${id}`,
        packageId: id,
        clientId: 'approved',
        declarationDigest: admissionDigest(client),
        consent: 'reviewed',
        roles: [],
        pages: ['home'],
      })),
      current: async () => true,
    }),
  }
  const read = ({ id, entry }: InstalledPackage) =>
    registry.read({ ...input, path: `/plugins/${id}/${entry.integrity}/entry.js`, purpose: 'document' })
  const original = {
    found: true,
    base64: Buffer.from('export { shared } from "./shared.js"').toString('base64'),
  }
  try {
    await registry.list(input)
    expect(await Promise.all(packages.map(read))).toEqual([original, original])
    // Change an unserved leaf of the other package without changing its size or the inventory.
    if (!other.directory) throw new Error('Missing installed fixture')
    const path = join(other.directory, 'other.js')
    const { atime, mtime } = await stat(path)
    await writeFile(path, 'export const sibling = null')
    await utimes(path, atime, mtime)
    const checked: string[] = []
    const hashDirectoryAsync = packageManager.hashDirectoryAsync
    const proof = vi.spyOn(packageManager, 'hashDirectoryAsync').mockImplementation(async (dir, options) => {
      if (options?.verifyFiles?.size === 0) checked.push(dir)
      return hashDirectoryAsync(dir, options)
    })
    try {
      expect(await read(first.row)).toEqual(original)
      expect(checked).toEqual([first.row.directory])
    } finally {
      proof.mockRestore()
    }
    // Reading the changed package itself still checks its tree and refuses it.
    expect(await read(other)).toEqual({ found: false })
  } finally {
    registry.close()
  }
})

it.each(['export { shared } from "./shared.js"', `// ${'a'.repeat(UI_COMPONENT_MODULE_BYTES)}`])(
  'refuses a non-leaf or oversized isolated renderer (%#)',
  async (source) => {
    const { root, row, inventory } = await fixture(
      [
        {
          entry: 'renderer.js',
          intelligentComponents: [
            {
              kind: '@acme/panel/diff@1',
              propsSchema: { type: 'object' },
              maxPropsBytes: 256,
              fallback: 'Use the table.',
              accessibility: { label: 'Differences', keyboard: true },
            },
          ],
        },
      ],
      false,
      source,
    )
    const registry = createClientModuleRegistry({ snapshotDirectory: () => join(root, 'snapshots') })
    const input = {
      profile: inventory.profile,
      profileDirectory: root,
      inventory,
      actual: async () => undefined,
      refreshInventory: async () => inventory,
    }
    try {
      expect((await registry.list(input)).rows).toEqual([])
      const path = `/plugins/${row.id}/${row.entry.integrity}/renderer.js`
      expect(await registry.read({ ...input, path, purpose: 'isolated-component' })).toEqual({ found: false })
    } finally {
      registry.close()
    }
  },
)

it('keeps the frontend publication owner private and independent of native admission', async () => {
  const { root, row, inventory } = await fixture(
    [{ entry: 'entry.js', services: ['frontend.publish'] }],
    true,
  )
  let current = row
  let generation = 1
  const service = createPackageAdminService({
    manager: {
      inventory: async () => ({ ...inventory, packages: [current] }),
    } as unknown as PackageManager,
    profileDirectory: async () => root,
    operations: new FilePackageOperationStore(join(root, 'operations')),
    clientModules: createClientModuleRegistry({ snapshotDirectory: () => join(root, 'snapshots') }),
    activation: {
      actual: async () => ({ actual: 'running', actualIntegrity: current.entry.integrity }),
    } as never,
    workerGeneration: () => generation,
  })
  const authority = {
    audience: 'admin' as const,
    principalId: 'test',
    clientId: 'test',
    permissions: ['packages.read' as const],
  }
  const params = { profile: inventory.profile }
  const method = '_agnes/v1/clientModules.frontendPublication'
  try {
    expect(await service.call('_agnes/v1/clientModules.list', params, authority)).toMatchObject({
      modules: [],
      rows: [],
    })
    const first = await service.call(method, params, authority)
    expect(first).toMatchObject({
      owner: { extension: 'acme/row-0', identity: expect.stringMatching(/^[a-f0-9]{64}$/) },
    })
    await expect(
      service.call(method, params, { ...authority, methods: ['_agnes/v1/clientModules.list'] }),
    ).rejects.toMatchObject({ message: 'CAPABILITY_DENIED' })
    generation++
    expect(await service.call(method, params, authority)).not.toEqual(first)
    current = { ...row, contributions: [...row.contributions, ...row.contributions] }
    await expect(service.call(method, params, authority)).rejects.toMatchObject({
      data: { reason: 'FRONTEND_PUBLICATION_OWNER_AMBIGUOUS' },
    })
    current = { ...row, enabled: false }
    expect(await service.call(method, params, authority)).toEqual({})
  } finally {
    service.closeClientModules()
  }
})

it('marks only a host-approved desktop companion and removes the marker on revocation', async () => {
  const { row, inventory } = await fixture([])
  const entry = {
    id: 'desktop-companion',
    placement: 'sidebar' as const,
    title: { en: 'SkyPilot' },
    markdown: { en: 'Guide' },
  }
  const owner = { ...entry, rowId: 'ext:acme/main' }
  const other = { ...entry, rowId: 'ext:acme/other' }
  const project = (current = row) =>
    projectPluginUiEntries(inventory.profile, {
      ...inventory,
      packages: [{ ...current, uiEntries: [owner, other] }],
    })
  expect(validatePackageAdminData('PluginUiEntryDeclaration', { ...entry, companion: 'skypilot' }).ok).toBe(
    false,
  )
  expect(project().entries[0]).not.toHaveProperty('companion')
  const grant = vi.spyOn(packageManager, 'installedCompanionRelease').mockReturnValue({
    packageId: row.id,
    repository: 'acme/plugin',
    commit: 'a'.repeat(40),
    version: row.entry.version,
    rowId: owner.rowId,
    exportName: 'main',
    integrity: row.entry.integrity,
    treeIntegrity: row.entry.integrity,
    capabilityHash: row.capabilityHash,
    companion: 'skypilot',
  })
  try {
    const result = project()
    expect(result.entries[0]).toMatchObject({ ...owner, companion: 'skypilot' })
    expect(result.entries[1]).not.toHaveProperty('companion')
    expect(validatePackageAdminCall('_agnes/v1/clientModules.uiEntries', 'result', result).ok).toBe(true)
    expect(project({ ...row, enabled: false }).entries).toEqual([])
    expect(project({ ...row, trusted: false }).entries).toEqual([])
  } finally {
    grant.mockRestore()
  }
  expect(project().entries[0]).not.toHaveProperty('companion')
})

it('reads exact-profile annotations independently of old client admission and local failures', async () => {
  const { root, row, inventory } = await fixture([{ entry: 'entry.js' }])
  let current: InstalledInventory = inventory
  const service = createPackageAdminService({
    manager: { inventory: async () => current } as unknown as PackageManager,
    profileDirectory: scopedPackageProfileDirectory({ profile: inventory.profile, profileDir: root }),
    operations: new FilePackageOperationStore(join(root, 'operations')),
    clientModules: createClientModuleRegistry({
      snapshotDirectory: () => join(root, 'snapshots'),
      clock: () => new Date('2026-11-26T00:00:00.000Z'),
    }),
  })
  const method = '_agnes/v1/clientModules.uiEntries'
  const params = { profile: inventory.profile }
  const read = {
    audience: 'admin' as const,
    principalId: 'local',
    clientId: 'web',
    permissions: ['packages.read' as const],
    methods: ['_agnes/v1/clientModules.list', method] as const,
  }
  const help: PluginUiEntryDeclaration = {
    id: 'same',
    placement: 'settings',
    title: { en: '<Guide>', 'zh-CN': '指南' },
    configure: true,
  }
  const main = { ...help, rowId: 'ext:acme/main' }
  const other = { ...help, rowId: 'ext:acme/other', placement: 'sidebar' as const }
  const declared = { ...row, uiEntries: [other, main] }
  try {
    await expect(service.call(method, params, undefined)).rejects.toMatchObject({
      message: 'CAPABILITY_DENIED',
    })
    await expect(
      service.call(method, params, { ...read, methods: ['_agnes/v1/clientModules.list'] }),
    ).rejects.toMatchObject({ message: 'CAPABILITY_DENIED' })
    await expect(service.call(method, { profile: 'other' }, read)).rejects.toMatchObject({
      message: 'CAPABILITY_DENIED',
    })
    await expect(service.call(method, { ...params, sessionId: 'old' }, read)).rejects.toMatchObject({
      message: 'INVALID_PARAMS',
    })
    const legacy = await service.call('_agnes/v1/clientModules.list', params, read)
    expect(legacy).toMatchObject({
      rows: [],
      statuses: [expect.objectContaining({ reason: 'native-ui-not-admitted' })],
    })
    current = {
      ...inventory,
      packages: [
        { ...declared, id: '@acme/z' },
        { ...declared, id: '@acme/untrusted', trusted: false },
        { ...declared, id: '@acme/disabled', enabled: false },
        { ...declared, id: '@acme/local-failed', localFailure: 'retained old installation' },
        {
          ...declared,
          id: '@acme/editable',
          entry: { ...declared.entry, source: { type: 'workspace', ref: 'workspace:editable' } },
        },
        { ...declared, id: '@acme/blocked', blockers: [{ code: 'incompatible', references: [] }] },
        declared,
      ],
    }
    expect(await service.call(method, params, read)).toEqual({
      entries: [
        { ...main, packageId: row.id, integrity: row.entry.integrity },
        { ...other, packageId: row.id, integrity: row.entry.integrity },
        { ...main, packageId: '@acme/z', integrity: row.entry.integrity },
        { ...other, packageId: '@acme/z', integrity: row.entry.integrity },
      ],
    })
    current = { ...inventory, packages: [declared] }
    expect(await service.call('_agnes/v1/clientModules.list', params, read)).toEqual(legacy)
    current = { ...current, profile: 'other' }
    await expect(service.call(method, params, read)).rejects.toMatchObject({
      message: 'CAPABILITY_DENIED',
    })
  } finally {
    service.closeClientModules()
  }
})

it.each([false, true])('returns a deterministic prefix within both caps (large: %s)', async (large) => {
  const { root, row, inventory } = await fixture([])
  const markdown = large ? { en: '中'.repeat(2048), 'zh-CN': '文'.repeat(2048) } : { en: '# Guide' }
  const packages = Array.from({ length: 5 }, (_, pkgIndex) => ({
    ...row,
    id: `@acme/package-${pkgIndex}`,
    uiEntries: Array.from({ length: 32 }, (_, index) => ({
      id: `entry-${String(index % 8).padStart(2, '0')}`,
      rowId: `row-${Math.floor(index / 8)}`,
      placement: 'workbench.bottom' as const,
      title: { en: 'Guide' },
      markdown,
    })).toReversed(),
  })).toReversed()
  const service = createPackageAdminService({
    manager: { inventory: async () => ({ ...inventory, packages }) } as unknown as PackageManager,
    profileDirectory: scopedPackageProfileDirectory({ profile: inventory.profile, profileDir: root }),
    operations: new FilePackageOperationStore(join(root, 'operations')),
    clientModules: createClientModuleRegistry({ snapshotDirectory: () => join(root, 'snapshots') }),
  })
  const method = '_agnes/v1/clientModules.uiEntries'
  const params = { profile: inventory.profile }
  const authority = {
    audience: 'admin' as const,
    principalId: 'test',
    clientId: 'web',
    permissions: ['packages.read' as const],
  }
  try {
    const value = await service.call(method, params, authority)
    const checked = validatePackageAdminCall(method, 'result', value)
    expect(checked.ok).toBe(true)
    const expected = packages.toReversed().flatMap((pkg) =>
      pkg.uiEntries.toReversed().map((entry) => ({
        ...entry,
        packageId: pkg.id,
        integrity: pkg.entry.integrity,
      })),
    )
    const length = large
      ? expected.findIndex(
          (_, index) =>
            Buffer.byteLength(JSON.stringify({ entries: expected.slice(0, index + 1) })) > 512 * 1024,
        )
      : 128
    expect(length).toBeGreaterThan(0)
    if (large) expect(length).toBeLessThan(128)
    expect(value).toEqual({ entries: expected.slice(0, length) })
    expect(await service.call(method, params, authority)).toEqual(value)
    const overLimit = { entries: expected.slice(0, length + 1) }
    expect(validatePackageAdminCall(method, 'result', overLimit).ok).toBe(false)
  } finally {
    service.closeClientModules()
  }
})
