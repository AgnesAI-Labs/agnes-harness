import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { additiveServiceGuard, createPackageUiStreamAuthority, type Host } from '@agnes/host'
import { createPackageManager, emptyLock, parseSource, readLock, writeLock } from '@agnes/package-manager'
import { buildRuntimeTarget, createPluginRow, encodeRuntimeTargetArtifact } from '@agnes/plugin-runtime/host'
import type {
  AdditiveUiListResult,
  AdditiveUiPreviewResult,
  ClientModuleHandoffResult,
  ClientModuleListAdditiveResult,
  PackageAdminMethodName,
  PackageCatalogDescriptor,
  PackageCatalogPage,
  PackageListResult,
  PackageOperation,
  PackageOperationReceipt,
} from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { declaredAdditiveBackend } from '../src/packages/additive-ui.js'
import { createClientModuleRegistry } from '../src/packages/client-modules.js'
import { createPackageAdminService, type PackageAdminService } from '../src/packages/handler.js'
import { FilePackageOperationStore } from '../src/packages/operations.js'
import type { ClientModuleHandoffDispatch } from '../src/packages/package-client-modules.js'
import { PACKAGE_ADMIN_ALL_PERMISSIONS, type PackageAdminAuthority } from '../src/packages/permissions.js'

const profile = 'local-dev'
const packageId = '@fixture/additive-panel'
const owner = {
  audience: 'admin',
  principalId: 'local-user',
  clientId: 'reviewer',
  permissions: PACKAGE_ADMIN_ALL_PERMISSIONS,
} satisfies PackageAdminAuthority

const handoff = {
  id: 'assist',
  workspace: 'Fixture-work',
  agent: `${packageId}#assistant`,
  prepare: 'fixture.assist.prepare',
  start: 'fixture.assist.start',
}

type FixtureOptions = {
  slots?: boolean
  omitApplication?: boolean
  application?: Record<string, unknown>
  homeEntries?: readonly { id: string; placement: 'primary' | 'secondary' }[]
  siblingClient?: Record<string, unknown>
  executeClientModuleHandoff?: ClientModuleHandoffDispatch
}

function fixture(options: FixtureOptions = {}) {
  const {
    slots = false,
    omitApplication = false,
    application,
    homeEntries = [{ id: 'fixture-page', placement: 'primary' }],
    siblingClient,
    executeClientModuleHandoff,
  } = options
  const withHandoff = executeClientModuleHandoff !== undefined
  const applicationBlock = omitApplication
    ? {}
    : {
        application: application ?? {
          id: 'fixture-panel',
          presentation: {
            navigation: { entries: homeEntries.map((entry) => `${packageId}#${entry.id}`) },
          },
        },
      }
  const serviceBase = {
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {},
    timeoutMs: 100,
    maxResultBytes: 1024,
  }
  const root = mkdtempSync(join(tmpdir(), 'agnes-additive-lifecycle-'))
  const directory = join(root, 'profiles', profile)
  const sourceDirectory = join(root, 'package')
  const archive = join(root, 'candidate.tgz')
  mkdirSync(directory, { recursive: true })
  mkdirSync(sourceDirectory)
  writeLock(directory, {
    ...emptyLock(profile, '0.1.0'),
    resolvedProfileHash: `sha256-${'0'.repeat(64)}`,
    seams: Object.fromEntries(
      ['approval', 'checkpoint', 'billing', 'verifier', 'repair', 'artifacts', 'principals'].map((name) => [
        name,
        { provider: 'local' },
      ]),
    ),
    policySnapshot: {
      capabilityCeiling: withHandoff ? ['ui', 'services'] : ['ui'],
      workspacePackages: 'require-project-trust',
    },
  })
  writeFileSync(
    join(sourceDirectory, 'package.json'),
    JSON.stringify({
      name: packageId,
      version: '1.0.0',
      license: 'MIT',
      exports: './plugin.mjs',
      agnes: {
        plugins: [
          {
            id: 'ext:fixture/additive',
            export: 'main',
            apiRange: '^5.0.0',
            runtime: 'in-process',
            capabilities: {
              ui: true,
              ...(withHandoff
                ? {
                    services: [
                      { ...serviceBase, name: handoff.prepare, kind: 'query', scope: 'profile' },
                      { ...serviceBase, name: handoff.start, kind: 'effect', scope: 'session' },
                    ],
                  }
                : {}),
            },
          },
          {
            id: 'ext:fixture/sibling',
            export: 'sibling',
            apiRange: '^5.0.0',
            runtime: 'in-process',
            capabilities: { ui: true },
          },
        ],
        clientDescriptors: [
          { rowId: 'ext:fixture/additive', path: './agnes.client.json' },
          { rowId: 'ext:fixture/sibling', path: './sibling/agnes.client.json' },
        ],
        ...(withHandoff
          ? {
              bundles: {
                assistant: {
                  profile: { toolPolicy: { readOnly: true } },
                  launch: {
                    title: { en: 'Assistant' },
                    description: { en: 'Help with a task' },
                    preset: 'standard',
                  },
                },
              },
            }
          : {}),
        ...applicationBlock,
      },
    }),
  )
  mkdirSync(join(sourceDirectory, 'sibling'))
  writeFileSync(join(sourceDirectory, 'plugin.mjs'), 'export const main = {}; export const sibling = {};\n')
  writeFileSync(join(sourceDirectory, 'client.mjs'), 'export function apply() {}\n')
  writeFileSync(join(sourceDirectory, 'sibling', 'client.mjs'), 'export function apply() {}\n')
  writeFileSync(
    join(sourceDirectory, 'agnes.client.json'),
    JSON.stringify({
      client: {
        id: 'fixture-panel',
        entry: './client.mjs',
        lifetime: 'profile',
        supportsAdditiveUi: true,
        services: ['fixture.read'],
        requiresBackendRows: ['ext:fixture/sibling'],
        homeEntries,
        ...(withHandoff ? { handoffs: [handoff] } : {}),
        ...(slots ? { slots: [] } : {}),
      },
    }),
  )
  writeFileSync(
    join(sourceDirectory, 'sibling', 'agnes.client.json'),
    JSON.stringify({
      client: {
        id: 'sibling-panel',
        entry: './client.mjs',
        lifetime: 'profile',
        ...siblingClient,
      },
    }),
  )
  execFileSync('tar', ['-czf', archive, '-C', root, 'package'])
  const manager = createPackageManager({
    dataDir: root,
    cwd: root,
    agnesVersion: '0.1.0',
    references: async () => [],
  })
  const source = { ...parseSource('file:./candidate.tgz'), type: 'file' as const }
  const operationsDirectory = join(root, 'operations')
  let active = true
  let target: ReturnType<typeof encodeRuntimeTargetArtifact> | undefined
  let targetIntegrity: string | undefined
  const activeBackendRows = new Set(['ext:fixture/additive', 'ext:fixture/sibling'])
  const actual = async () => {
    const row = readLock(directory, { profile, agnesVersion: '0.1.0' }).packages[packageId]
    if (active && row?.state.enabled && targetIntegrity !== row.integrity) {
      targetIntegrity = row.integrity
      const rows = [
        { id: `web:${packageId}:fixture-panel`, exportName: 'client' },
        { id: `web:${packageId}:sibling-panel`, exportName: 'client' },
        { id: 'ext:fixture/additive', exportName: 'main' },
        { id: 'ext:fixture/sibling', exportName: 'sibling' },
      ]
      target = encodeRuntimeTargetArtifact(
        buildRuntimeTarget({
          rows: rows.map(({ id, exportName }) =>
            createPluginRow({
              id,
              plugin: `${packageId}@${row.integrity}/${exportName}`,
              exportName,
              snapshotDigest: row.integrity,
              entryRevision: row.integrity,
              extrasRevision: 'none',
              mountRevision: 'fixture',
              runtime: 'in-process',
            }),
          ),
          resources: { mcp: [], skills: {} },
          resourceRevision: 'a'.repeat(64),
          compositeRevision: 'b'.repeat(64),
        }),
      )
    }
    return active && row?.state.enabled
      ? { actual: 'running' as const, actualVersion: row.version, actualIntegrity: row.integrity }
      : { actual: 'not-running' as const }
  }
  const service = () =>
    createPackageAdminService({
      manager,
      profileDirectory(wanted) {
        if (wanted !== profile) throw new Error('wrong profile')
        return directory
      },
      operations: new FilePackageOperationStore(operationsDirectory),
      activation: { actual, reconcile: actual },
      ...(executeClientModuleHandoff ? { executeClientModuleHandoff, workerGeneration: () => 7 } : {}),
      clientModules: createClientModuleRegistry({
        snapshotDirectory: () => join(root, 'client-modules'),
        runtimeArtifacts: () =>
          target ? { desired: target, lastGood: target, activeBackendRows } : undefined,
        activeProfileBackendRows: async () => new Set(activeBackendRows),
      }),
      catalog: {
        async read() {
          const { id, version, license, integrity, contributions } = await manager.inspect(directory, source)
          return {
            entries: [
              {
                id,
                version,
                license,
                integrity,
                contributions,
                source,
                sourceId: 'local-examples',
                retrievedAt: '2026-12-08T00:00:00.000Z',
                compatibility: 'supported',
              },
            ],
            conflicts: [],
            sources: [{ sourceId: 'local-examples', status: 'fresh' }],
          }
        },
      },
    })
  let admin = service()
  let commandIndex = 0
  const call = <T>(
    method: PackageAdminMethodName,
    params: object = {},
    authority: PackageAdminAuthority = owner,
  ) => admin.call(method, { profile, ...params }, authority) as Promise<T>
  const effect = <T>(
    method: PackageAdminMethodName,
    params: object = {},
    authority: PackageAdminAuthority = owner,
  ) =>
    call<T>(
      method,
      { commandId: `command-${++commandIndex}`, clientId: authority.clientId, ...params },
      authority,
    )
  const waitForOperation = async (receipt: PackageOperationReceipt) => {
    let completed: PackageOperation | undefined
    await expect
      .poll(async () => {
        completed = await call<PackageOperation>('_agnes/v1/packages.operation.get', {
          operationId: receipt.operationId,
          includeAdditiveUi: true,
        })
        return completed.state
      })
      .toMatch(/^(completed|failed|cancelled)$/)
    if (!completed) throw new Error('missing operation')
    return completed
  }
  return {
    manager,
    directory,
    root,
    source,
    sourceDirectory,
    call,
    effect,
    operationJournal: join(operationsDirectory, 'operations.json'),
    setActive(value: boolean) {
      active = value
    },
    setDependencyActive(value: boolean) {
      if (value) activeBackendRows.add('ext:fixture/sibling')
      else activeBackendRows.delete('ext:fixture/sibling')
    },
    report: () => ({
      hash: 'fixture',
      ok: active,
      rows: [...activeBackendRows].map((id) => ({ id, state: 'active' as const })),
    }),
    bridge: (input: Parameters<NonNullable<PackageAdminService['authorizeAdditiveClient']>>[0]) => {
      if (!admin.authorizeAdditiveClient) throw new Error('Missing bridge authority')
      return admin.authorizeAdditiveClient(input)
    },
    approvals: () => call<AdditiveUiListResult>('_agnes/v1/additiveUi.list'),
    subscribeClientModules: (listener: Parameters<PackageAdminService['subscribeClientModules']>[0]) =>
      admin.subscribeClientModules(listener),
    restart() {
      admin.closeClientModules()
      admin = service()
    },
    close() {
      admin.closeClientModules()
      rmSync(root, { recursive: true, force: true })
    },
    run: async (method: PackageAdminMethodName, params: object) =>
      waitForOperation(await effect<PackageOperationReceipt>(method, params)),
  }
}

it('keeps a marked archive discoverable through the legacy catalog projection', async () => {
  const f = fixture()
  try {
    const installedMetadata = await f.manager.inspect(f.directory, f.source)
    expect(installedMetadata.contributions).toContainEqual(
      expect.objectContaining({
        client: expect.objectContaining({ id: 'fixture-panel', supportsAdditiveUi: true }),
        authoredClientFields: expect.arrayContaining(['supportsAdditiveUi']),
      }),
    )
    const page = await f.call<PackageCatalogPage>('_agnes/v1/packages.catalog.list', { query: packageId })
    const selected = await f.call<PackageCatalogDescriptor>('_agnes/v1/packages.catalog.get', {
      id: packageId,
    })
    expect(page.items).toEqual([selected])
    const descriptor = selected.contributions.find(
      (value) => 'client' in value && value.client?.id === 'fixture-panel',
    )
    expect(descriptor).toMatchObject({
      client: { homeEntries: [{ id: 'fixture-page', placement: 'primary' }] },
    })
    expect(descriptor).not.toHaveProperty('client.supportsAdditiveUi')
    expect(descriptor).not.toHaveProperty('authoredClientFields')
  } finally {
    f.close()
  }
})

it.each(['minimal-application', 'sidebar-only'] as const)(
  'binds a confirmed archive review (%s) to the one exact active client and retires it across same-byte re-enable',
  async (mode) => {
    const sidebarOnly = mode === 'sidebar-only'
    const homeEntries = sidebarOnly
      ? ([
          { id: 'fixture-page', placement: 'primary' },
          { id: 'second-page', placement: 'secondary' },
        ] as const)
      : ([{ id: 'fixture-page', placement: 'primary' }] as const)
    const expectedPages = homeEntries.map((entry) => entry.id)
    const execute = vi.fn<ClientModuleHandoffDispatch>(async (_request, authorization) =>
      authorization.withAuthorization(async () => ({
        state: 'queued',
        sessionId: 'named-session',
        workspaceId: 'fixture-workspace',
      })),
    )
    const f = fixture({
      omitApplication: sidebarOnly,
      homeEntries,
      executeClientModuleHandoff: execute,
    })
    const streamLifetime = new AbortController()
    try {
      vi.stubEnv('AGH_HOME', f.root)
      const inspected = await f.run('_agnes/v1/packages.inspect', { source: f.source })
      expect(inspected.preview).toMatchObject({ additiveUiEligible: true })
      if (sidebarOnly) expect(inspected.preview?.application).toBeUndefined()
      const { review } = await f.effect<AdditiveUiPreviewResult>('_agnes/v1/additiveUi.preview', {
        packageId,
        inspectOperationId: inspected.operationId,
      })
      expect(review).toMatchObject({ moduleClientId: 'fixture-panel', pages: expectedPages })
      expect(review?.handoffs).toEqual([handoff])
      if (!review || !inspected.preview?.capabilityHash) throw new Error('fixture missing its review')
      expect(await f.approvals()).toEqual({ approvals: [] })
      await expect(
        f.effect(
          '_agnes/v1/additiveUi.confirm',
          { reviewId: review.id },
          {
            ...owner,
            clientId: 'another-connection',
          },
        ),
      ).rejects.toBeDefined()
      await f.effect('_agnes/v1/additiveUi.confirm', { reviewId: review.id })
      const installed = await f.run('_agnes/v1/packages.install', {
        source: f.source,
        expectedIntegrity: review.integrity,
      })
      expect(installed.state).toBe('completed')
      const trust = await f.run('_agnes/v1/packages.trust', {
        id: packageId,
        expectedIntegrity: review.integrity,
        capabilityHash: inspected.preview.capabilityHash,
      })
      expect(trust.state).toBe('completed')
      const enabled = await f.run('_agnes/v1/packages.enable', {
        id: packageId,
        expectedInstalledIntegrity: review.integrity,
        additiveUiReviewId: review.id,
      })
      expect(enabled).toMatchObject({
        state: 'completed',
        installed: { actual: 'running' },
        additiveUi: {
          status: 'approved',
          approval: { rowId: review.rowId, moduleClientId: 'fixture-panel' },
        },
      })
      const listed = await f.call<PackageListResult>('_agnes/v1/packages.list', { includeAdditiveUi: true })
      const listedRow = listed.packages.find((item) => item.id === packageId)
      expect(listedRow).toMatchObject({ additiveUiEligible: true })
      if (sidebarOnly) expect(listedRow?.application).toBeUndefined()
      const legacyJournal = readFileSync(f.operationJournal, 'utf8')
      expect(legacyJournal).not.toContain('additiveUi')
      expect(legacyJournal).not.toContain('supportsAdditiveUi')
      expect(legacyJournal).not.toContain('authoredClientFields')
      const legacyRead = await f.call<PackageOperation>('_agnes/v1/packages.operation.get', {
        operationId: enabled.operationId,
      })
      expect(legacyRead.additiveUi).toBeUndefined()
      f.restart()
      expect(await f.approvals()).toMatchObject({ approvals: [{ rowId: review.rowId }] })
      expect(
        await f.call('_agnes/v1/packages.operation.get', {
          operationId: enabled.operationId,
          includeAdditiveUi: true,
        }),
      ).toMatchObject({ additiveUi: enabled.additiveUi })
      const roster = await f.call<ClientModuleListAdditiveResult>('_agnes/v1/clientModules.listAdditive')
      const member = roster.rows.find((row) => row.rowId === review.rowId)
      expect(member?.documentAdmission?.kind).toBe('approved-additive')
      expect(member?.services).toContain('fixture.read')
      if (member?.documentAdmission?.kind !== 'approved-additive' || !member.revision)
        throw new Error('missing approved stream row')
      expect(member.handoffActions).toEqual(['assist'])
      const handoffPost = {
        rowId: member.rowId,
        bindingDigest: member.documentAdmission.bindingDigest,
        actionId: 'assist',
        operationId: 'handoff-operation',
        taskRef: 'accepted-task',
      }
      await expect(
        f.call('_agnes/v1/clientModules.handoff', { ...handoffPost, actionId: 'unreviewed' }),
      ).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
      await expect(
        f.call('_agnes/v1/clientModules.handoff', {
          ...handoffPost,
          rowId: `web:${packageId}:sibling-panel`,
        }),
      ).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
      expect(execute).not.toHaveBeenCalled()
      await expect(
        f.call<ClientModuleHandoffResult>('_agnes/v1/clientModules.handoff', handoffPost),
      ).resolves.toEqual({
        state: 'queued',
        sessionId: 'named-session',
        workspaceId: 'fixture-workspace',
      })
      expect(execute).toHaveBeenLastCalledWith(
        expect.objectContaining({
          action: handoff,
          actor: owner.principalId,
          inventoryId: review.integrity,
          locale: 'en',
          generation: 7,
        }),
        expect.objectContaining({
          prepare: expect.objectContaining({ proof: expect.objectContaining({ service: handoff.prepare }) }),
          start: expect.objectContaining({ proof: expect.objectContaining({ service: handoff.start }) }),
        }),
      )
      const trackProof = createPackageUiStreamAuthority(f.directory, profile, streamLifetime.signal)
      const proof = {
        packageId,
        rowId: member.rowId,
        bindingDigest: member.documentAdmission.bindingDigest,
        integrity: member.revision,
      }
      const releasedConsumer = new AbortController()
      const released = trackProof(proof, releasedConsumer.signal)
      const lease = trackProof(proof, streamLifetime.signal)
      releasedConsumer.abort()
      expect(() => released.assertCurrent()).toThrow()
      expect(released.signal.aborted).toBe(true)
      expect(lease.signal.aborted).toBe(false)
      lease.assertCurrent()
      const bridgeRequest = {
        profile,
        rowId: member.rowId,
        bindingDigest: member.documentAdmission.bindingDigest,
        extension: member.moduleName,
        service: 'fixture.read',
      }
      for (const service of [handoff.prepare, handoff.start]) {
        expect(member.services).not.toContain(service)
        await expect(f.bridge({ ...bridgeRequest, service })).rejects.toMatchObject({
          data: { code: 'CAPABILITY_DENIED' },
        })
      }
      const gettingAdmission = f.bridge(bridgeRequest)
      await expect(gettingAdmission).resolves.toMatchObject({
        proof: { packageId, backendRows: ['ext:fixture/additive', 'ext:fixture/sibling'] },
      })
      const admission = await gettingAdmission
      const invoker = { profile: { name: profile }, ordinaryConvergence: f.report } as unknown as Host
      const service = {
        owner: member.moduleName,
        packageId,
        integrity: member.revision,
        capability: { name: 'fixture.read' },
      }
      const assertBridge = additiveServiceGuard(invoker, admission.proof)
      assertBridge(service, 'client-web')
      f.setDependencyActive(false)
      await expect(admission.revalidate()).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
      await expect(f.call('_agnes/v1/clientModules.handoff', handoffPost)).rejects.toMatchObject({
        data: { code: 'HANDOFF_AUTHORITY_UNAVAILABLE' },
      })
      expect(() => assertBridge(service, 'client-web')).toThrow('CAPABILITY_DENIED')
      f.setDependencyActive(true)
      await expect(admission.revalidate()).resolves.toBeUndefined()
      assertBridge(service, 'client-web')
      await f.manager.setEnabled(f.directory, packageId, false)
      await f.manager.setEnabled(f.directory, packageId, true)
      await expect(f.call('_agnes/v1/clientModules.handoff', handoffPost)).rejects.toMatchObject({
        data: { code: 'CAPABILITY_DENIED' },
      })
      expect(() => lease.assertCurrent()).toThrow('additive-ui-stream-refused')
      expect(() => assertBridge(service, 'client-web')).toThrow('CAPABILITY_DENIED')
      f.restart()
      expect(await f.approvals()).toEqual({ approvals: [] })
      const refreshed = await f.effect<AdditiveUiPreviewResult>('_agnes/v1/additiveUi.preview', { packageId })
      expect(refreshed.review?.integrity).toBe(review.integrity)
      expect(refreshed.review?.pages).toEqual(expectedPages)
      const approved = await f.effect<{ approvalId: string }>('_agnes/v1/additiveUi.approve', {
        reviewId: refreshed.review?.id,
      })
      if (sidebarOnly) {
        expect(await f.effect('_agnes/v1/additiveUi.revoke', { approvalId: approved.approvalId })).toEqual({
          revoked: true,
        })
        expect(await f.approvals()).toEqual({ approvals: [] })
        const reapproved = await f.effect<AdditiveUiPreviewResult>('_agnes/v1/additiveUi.preview', {
          packageId,
        })
        await f.effect('_agnes/v1/additiveUi.approve', { reviewId: reapproved.review?.id })
      }
      const manifest = join(f.sourceDirectory, 'package.json')
      writeFileSync(
        manifest,
        readFileSync(manifest, 'utf8').replace('"version":"1.0.0"', '"version":"2.0.0"'),
      )
      execFileSync('tar', ['-czf', join(f.root, 'update.tgz'), '-C', f.root, 'package'])
      const next = parseSource('file:./update.tgz')
      const nextPreview = await f.manager.inspect(f.directory, next)
      await f.manager.update(f.directory, packageId, next, { expectedIntegrity: nextPreview.integrity })
      await f.manager.rollback(f.directory, packageId)
      await f.manager.trust(f.directory, packageId, {
        integrity: review.integrity,
        capabilityHash: inspected.preview.capabilityHash,
      })
      await f.manager.setEnabled(f.directory, packageId, true)
      f.restart()
      expect(await f.approvals()).toEqual({ approvals: [] })
    } finally {
      streamLifetime.abort()
      vi.unstubAllEnvs()
      f.close()
    }
  },
)

it('does not treat explicitly authored empty slots or editable directories as additive candidates', async () => {
  const f = fixture({ slots: true })
  try {
    const inspected = await f.run('_agnes/v1/packages.inspect', { source: f.source })
    expect(inspected.state).toBe('completed')
    expect(inspected.preview?.additiveUiEligible).toBeUndefined()
    expect(
      await f.effect('_agnes/v1/additiveUi.preview', {
        packageId,
        inspectOperationId: inspected.operationId,
      }),
    ).toEqual({})
    const editable = await f.run('_agnes/v1/packages.inspect', { source: parseSource('file:./package') })
    expect(editable.state).toBe('completed')
    expect(editable.preview?.additiveUiEligible).toBeUndefined()
  } finally {
    f.close()
  }
})

it.each([
  {
    name: 'two additive clients',
    options: {
      omitApplication: true,
      siblingClient: { supportsAdditiveUi: true, homeEntries: [{ id: 'other-page', placement: 'primary' }] },
    },
  },
  {
    name: 'sibling duplicate home entry',
    options: {
      omitApplication: true,
      siblingClient: { homeEntries: [{ id: 'fixture-page', placement: 'primary' }] },
    },
  },
  {
    name: 'empty home entries',
    options: { omitApplication: true, homeEntries: [] },
  },
  {
    name: 'forbidden slots field',
    options: { omitApplication: true, slots: true },
  },
  {
    name: 'full application declaration',
    options: {
      application: {
        id: 'fixture-panel',
        brand: { name: { en: 'Fixture' } },
        presentation: { navigation: { entries: [`${packageId}#fixture-page`] } },
      },
    },
  },
] as const)(
  'rejects invalid additive candidate without application eligibility ($name)',
  async ({ options }) => {
    const f = fixture(options)
    try {
      const inspected = await f.run('_agnes/v1/packages.inspect', { source: f.source })
      expect(inspected.state).toBe('completed')
      expect(inspected.preview?.blockers).toEqual([])
      expect(inspected.preview?.additiveUiEligible).toBeUndefined()
      expect(
        await f.effect('_agnes/v1/additiveUi.preview', {
          packageId,
          inspectOperationId: inspected.operationId,
        }),
      ).toEqual({})
    } finally {
      f.close()
    }
  },
)

it('rejects duplicate homeEntries ids in both package inspection and additive client validation', async () => {
  const f = fixture({
    omitApplication: true,
    homeEntries: [
      { id: 'fixture-page', placement: 'primary' },
      { id: 'fixture-page', placement: 'secondary' },
    ],
  })
  try {
    const inspected = await f.run('_agnes/v1/packages.inspect', { source: f.source })
    expect(inspected.state).toBe('failed')
    expect(
      await f.effect('_agnes/v1/additiveUi.preview', {
        packageId,
        inspectOperationId: inspected.operationId,
      }),
    ).toEqual({})
    expect(
      declaredAdditiveBackend(
        {
          id: packageId,
          directory: f.directory,
          trusted: true,
          enabled: true,
          blockers: [],
          verifiedRollbackTarget: null,
          capabilityHash: 'a'.repeat(64),
          contributions: [
            {
              kind: 'client',
              id: 'fixture-row',
              rowId: 'ext:fixture/additive',
              path: './agnes.client.json',
              authoredClientFields: ['entry', 'homeEntries', 'id', 'lifetime', 'supportsAdditiveUi'],
              client: {
                id: 'fixture-panel',
                entry: './client.mjs',
                lifetime: 'profile',
                supportsAdditiveUi: true,
                homeEntries: [
                  { id: 'fixture-page', placement: 'primary' },
                  { id: 'fixture-page', placement: 'secondary' },
                ],
              },
            },
          ],
          entry: {
            version: '1.0.0',
            source: f.source,
            integrity: `sha256-${'a'.repeat(64)}`,
            trust: 'trusted',
            license: 'MIT',
            state: {
              installed: '2026-12-14T00:00:00.000Z',
              trusted: '2026-12-14T00:00:00.000Z',
              enabled: true,
            },
            previous: null,
            dependencies: {},
          },
        },
        `web:${packageId}`,
      ),
    ).toBeUndefined()
  } finally {
    f.close()
  }
})

it('keeps successful enable separate from failed active proof and requires a new decision after a revocation race', async () => {
  const f = fixture()
  try {
    vi.stubEnv('AGH_HOME', f.root)
    const inspected = await f.run('_agnes/v1/packages.inspect', { source: f.source })
    const { review } = await f.effect<AdditiveUiPreviewResult>('_agnes/v1/additiveUi.preview', {
      packageId,
      inspectOperationId: inspected.operationId,
    })
    if (!review || !inspected.preview?.capabilityHash) throw new Error('fixture missing its review')
    await f.effect('_agnes/v1/additiveUi.confirm', { reviewId: review.id })
    await f.manager.install(f.directory, f.source, { expectedIntegrity: review.integrity })
    await f.manager.trust(f.directory, packageId, {
      integrity: review.integrity,
      capabilityHash: inspected.preview.capabilityHash,
    })
    f.setActive(false)
    expect(
      await f.run('_agnes/v1/packages.enable', {
        id: packageId,
        expectedInstalledIntegrity: review.integrity,
        additiveUiReviewId: review.id,
      }),
    ).toMatchObject({ state: 'completed', additiveUi: { status: 'unapproved' } })
    f.setActive(true)
    const first = await f.effect<AdditiveUiPreviewResult>('_agnes/v1/additiveUi.preview', { packageId })
    const stale = await f.effect<AdditiveUiPreviewResult>('_agnes/v1/additiveUi.preview', { packageId })
    const approved = await f.effect<{ approvalId: string }>('_agnes/v1/additiveUi.approve', {
      reviewId: first.review?.id,
    })
    const roster = await f.call<ClientModuleListAdditiveResult>('_agnes/v1/clientModules.listAdditive')
    const member = roster.rows.find((row) => row.rowId === review.rowId)
    if (member?.documentAdmission?.kind !== 'approved-additive' || !member.revision)
      throw new Error('Missing approved bridge row')
    const { proof, revalidate } = await f.bridge({
      profile,
      rowId: member.rowId,
      bindingDigest: member.documentAdmission.bindingDigest,
      extension: member.moduleName,
      service: 'fixture.read',
    })
    const assertDispatch = additiveServiceGuard(
      { profile: { name: profile }, ordinaryConvergence: f.report } as unknown as Host,
      proof,
    )
    const service = {
      packageId,
      owner: member.moduleName,
      integrity: member.revision,
      capability: { name: 'fixture.read' },
    }
    assertDispatch(service, 'client-web')
    const notice = vi.fn()
    f.subscribeClientModules(notice)
    const revoke = { approvalId: approved.approvalId, commandId: 'revoke-approved' }
    expect(await f.effect('_agnes/v1/additiveUi.revoke', revoke)).toEqual({ revoked: true })
    expect(notice.mock.calls).toEqual([
      [expect.objectContaining({ profile, packageId, reason: 'inventory' })],
    ])
    notice.mockClear()
    expect(await f.effect('_agnes/v1/additiveUi.revoke', revoke)).toEqual({ revoked: true })
    await expect(
      f.effect('_agnes/v1/additiveUi.revoke', {
        ...revoke,
        approvalId: '00000000-0000-4000-8000-000000000000',
      }),
    ).rejects.toMatchObject({ data: { reason: 'ADDITIVE_UI_REVIEW_STALE' } })
    expect(await f.effect('_agnes/v1/additiveUi.revoke', { approvalId: approved.approvalId })).toEqual({
      revoked: false,
    })
    expect(notice).not.toHaveBeenCalled()
    expect(readLock(f.directory, { profile, agnesVersion: '0.1.0' }).packages[packageId]?.state.enabled).toBe(
      true,
    )
    await expect(revalidate()).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
    expect(() => assertDispatch(service, 'client-web')).toThrow('CAPABILITY_DENIED')
    await expect(
      f.effect('_agnes/v1/additiveUi.approve', { reviewId: stale.review?.id }),
    ).rejects.toBeDefined()
    expect(await f.approvals()).toEqual({ approvals: [] })
  } finally {
    vi.unstubAllEnvs()
    f.close()
  }
})
