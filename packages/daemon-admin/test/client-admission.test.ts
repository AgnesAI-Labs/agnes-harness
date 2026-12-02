import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import type { InstalledInventory, InstalledPackage, PackageManager } from '@agnes/package-manager'
import * as packageManager from '@agnes/package-manager'
import {
  type ClientContribution,
  type PluginUiEntryDeclaration,
  projectClientModuleRows,
  validatePackageAdminCall,
  validatePackageAdminData,
} from '@agnes/protocol'
import { UI_COMPONENT_MODULE_BYTES } from '@agnes/protocol/intelligent-ui'
import { afterEach, expect, it, vi } from 'vitest'
import { admissionDigest } from '../src/packages/client-admission.js'
import { type ClientModulesChanged, createClientModuleRegistry } from '../src/packages/client-modules.js'
import { createPackageAdminService } from '../src/packages/handler.js'
import { FilePackageOperationStore } from '../src/packages/operations.js'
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
