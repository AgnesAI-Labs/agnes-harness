import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type AdminSurfaceAction, createAdminSurface } from '@agnes/daemon-admin/packages/admin-surface'
import type { CommunitySnapshot } from '@agnes/daemon-admin/packages/community-discovery'
import {
  createPackageAdminService,
  FilePackageOperationStore,
  localPackageAdminAuthority,
  scopedPackageProfileDirectory,
} from '@agnes/daemon-admin/packages/index'
import { createTestHost } from '@agnes/host/testkit'
import { createPackageManager, emptyLock, packageDir, readLock, writeLock } from '@agnes/package-manager'
import type {
  PackageAdminContext,
  PackageCatalogListParams,
  PackageCatalogPage,
  PackageCatalogRefreshParams,
  PackageDocsGetParams,
  PackageInspectParams,
  PackageInstallParams,
  PackageListParams,
  PackageOperation,
  PackageOperationGetParams,
  PackageOperationReceipt,
  PackageProvenanceParams,
} from '@agnes/protocol'
import { createClient, memoryJournal } from '@agnes/sdk'
import { expect, it } from 'vitest'
import { createLocalEndpoint } from '../src/local/index.js'

it.each([false, true])(
  'installs through HTTP → SDK and negotiates community support=%s from the actual daemon',
  async (communityEnabled) => {
    const root = mkdtempSync(join(tmpdir(), 'agnes-admin-http-'))
    const profileDir = join(root, 'profiles', 'local-dev')
    mkdirSync(profileDir, { recursive: true })
    cpSync(new URL('../../package-manager/test/fixtures/pkg-a', import.meta.url), join(root, 'candidate'), {
      recursive: true,
    })
    const manifestPath = join(root, 'candidate', 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, agnesDocs: { en: 'README.md' } }))
    writeFileSync(join(root, 'candidate', 'README.md'), '# Installed fixture')
    writeFileSync(
      join(root, 'candidate', 'index.ts'),
      "throw new Error('install must not execute this entry')",
    )
    writeLock(profileDir, {
      ...emptyLock('local-dev', '0.1.0'),
      resolvedProfileHash: `sha256-${'0'.repeat(64)}`,
      seams: Object.fromEntries(
        ['approval', 'checkpoint', 'billing', 'verifier', 'repair', 'artifacts', 'principals'].map((name) => [
          name,
          { provider: 'local' },
        ]),
      ),
      policySnapshot: { capabilityCeiling: ['tools'], workspacePackages: 'require-project-trust' },
    })
    const pinned = (sha: string) =>
      ({ type: 'git', ref: `git:https://github.com/acme/plugin.git#${sha.repeat(40)}` }) as const
    const first = { version: '1.0.0', source: pinned('a') }
    const second = { version: '2.0.0', source: pinned('b') }
    const inspectedGit: string[] = []
    const manager = createPackageManager({
      dataDir: root,
      cwd: root,
      agnesVersion: '0.1.0',
      sourceAdapters: [
        {
          type: 'git',
          fetch(source) {
            inspectedGit.push(source.ref)
            return Promise.reject(new Error('The test stops at the Git acquisition boundary.'))
          },
        },
      ],
    })
    let refreshed = false
    const communitySnapshot = (): CommunitySnapshot => ({
      state: 'ready',
      error: null,
      items: [
        {
          id: 'acme/plugin',
          fullName: 'acme/plugin',
          description: '',
          versions: [
            { ...first, aghEngine: { kind: 'range', range: '^5.0.0' } },
            {
              ...second,
              provides: ['ui', 'skills'],
              publishTimestamp: 1,
              aghEngine: { kind: 'range', range: '>=2.2.0-rc.1 <3.0.0' },
            },
          ],
        },
        ...(refreshed
          ? [
              {
                id: 'acme/fresh',
                fullName: 'acme/fresh',
                description: 'Freshly published',
                versions: [first],
              },
            ]
          : []),
      ],
      featured: ['acme/plugin'],
      totalReported: refreshed ? 2 : 1,
      lastSuccessAt: null,
      nextAttemptAt: null,
    })
    const service = () =>
      createPackageAdminService({
        manager,
        profileDirectory: scopedPackageProfileDirectory({ profile: 'local-dev', profileDir }),
        operations: new FilePackageOperationStore(join(root, 'operations')),
        ...(communityEnabled
          ? {
              agnesVersion: '2.2.0-rc.2+local',
              community: communitySnapshot,
              refreshCommunity: async () => {
                refreshed = true
                return communitySnapshot()
              },
            }
          : {}),
      })
    const { host } = await createTestHost({ dataDir: join(root, 'host'), script: [] })
    const endpoint = createLocalEndpoint(host, { packageAdmin: { service: service() } })
    const client = createClient({
      transport: { kind: 'inproc', endpoint },
      auth: { kind: 'local' },
      journal: memoryJournal('admin-web'),
    })
    let admin: ReturnType<typeof createAdminSurface>
    const http = createServer(async (req, res) => {
      if (!(await admin.handle(req, res))) res.writeHead(404).end()
    })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    const address = http.address()
    if (!address || typeof address === 'string') throw new Error('missing listener')
    const origin = `http://127.0.0.1:${address.port}`
    const invoke = async (action: AdminSurfaceAction, params: unknown) => {
      switch (action) {
        case 'list':
          return client.packages.list(params as PackageListParams)
        case 'catalog/list':
          return client.packages.catalog.list(params as PackageCatalogListParams)
        case 'catalog/refresh':
          return client.packages.catalog.refresh(params as PackageCatalogRefreshParams)
        case 'provenance':
          return client.request('_agnes/v1/packages.provenance', params as PackageProvenanceParams)
        case 'source-policy':
          return client.request('_agnes/v1/packages.sourcePolicy', params as PackageListParams)
        case 'inspect':
          return client.packages.inspect(params as PackageInspectParams)
        case 'install':
          return client.packages.install(params as PackageInstallParams)
        case 'operation/get':
          return client.packages.operation.get(params as PackageOperationGetParams)
        default:
          throw new Error('not used in this test')
      }
    }
    admin = createAdminSurface({
      origin,
      profile: 'local-dev',
      clientId: 'admin-web',
      invoke,
      backendFeatures: async () => (await client.initialize()).features ?? [],
      docs: {
        epoch: async () => 'test-current-connection',
        isCurrent: (epoch) => epoch === 'test-current-connection',
        get: (params, _epoch, signal) => client.request('_agnes/v1/packages.docs.get', params, { signal }),
      },
    })
    let cookie = ''
    const post = (action: string, body: unknown) =>
      fetch(`${origin}/admin/plugins/api/${action}`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify(body),
      })
    const completed = async (receipt: PackageOperationReceipt): Promise<PackageOperation> => {
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const response = await post('operation/get', receipt)
        expect(response.status).toBe(200)
        const operation = (await response.json()) as PackageOperation
        if (['completed', 'failed', 'cancelled'].includes(operation.state)) return operation
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      throw new Error('operation did not settle')
    }
    try {
      const info = await client.initialize()
      const catalogFeatures = [
        'packages.community-discovery.v2',
        'packages.community-discovery.v3',
        'packages.community-discovery.v4',
        'packages.community-discovery.refresh.v1',
      ]
      expect(info.features).toContain('packages.docs.v1')
      for (const feature of catalogFeatures)
        expect(info.features?.includes(feature) ?? false).toBe(communityEnabled)
      const headers = { 'X-Agnes-Package-Docs': '1' }
      const negotiatedContext = (await (
        await fetch(`${origin}/admin/plugins/api/context`, { headers })
      ).json()) as PackageAdminContext
      const overview = await (await fetch(`${origin}/admin/plugins/api/overview`, { headers })).json()
      expect(
        negotiatedContext.features?.filter((feature) => feature.startsWith('packages.community-discovery.')),
      ).toEqual(communityEnabled ? catalogFeatures : [])
      expect(overview.context.features).toEqual(negotiatedContext.features)
      expect(await client.packages.list({ profile: 'local-dev' })).toEqual({ packages: [] })
      const login = await post('session', { token: 'local-lifecycle-test-token' })
      cookie = login.headers.get('set-cookie')?.split(';')[0] ?? ''
      const context = await fetch(`${origin}/admin/plugins/api/context`, { headers: { Cookie: cookie } })
      expect(await context.json()).toMatchObject({ readOnly: false })
      const source = { type: 'file' as const, ref: 'file:./candidate' }
      const identity = { profile: 'local-dev', clientId: 'admin-web' }
      const legacyPage = await post('catalog/list', { profile: identity.profile, includeCommunity: true })
      expect(legacyPage.status).toBe(200)
      expect(await legacyPage.json()).toEqual({ items: [], nextCursor: null })
      for (const communityVersion of [2, 3, 4] as const) {
        const response = await post('catalog/list', { profile: identity.profile, communityVersion })
        expect(response.status).toBe(200)
        const page = (await response.json()) as PackageCatalogPage
        expect(page.items).toEqual([])
        expect(page.nextCursor).toBeNull()
        if (!communityEnabled) {
          expect(page).not.toHaveProperty('communityIndex')
          continue
        }
        expect(page.communityIndex?.featured).toEqual(communityVersion === 4 ? ['acme/plugin'] : undefined)
        const versions = page.communityIndex?.items[0]?.versions
        if (communityVersion === 2) {
          expect(versions).toEqual([first, second])
        } else {
          expect(versions).toEqual([
            { ...first, compatibility: { kind: 'incompatible', range: '^5.0.0' } },
            {
              ...second,
              provides: ['ui', 'skills'],
              publishTimestamp: 1,
              compatibility: { kind: 'declared-compatible', range: '>=2.2.0-rc.1 <3.0.0' },
            },
          ])
          if (communityVersion === 3) continue
          const selected = versions?.find((version) => version.version === '2.0.0')
          if (!selected) throw new Error('missing selected package version')
          expect(inspectedGit).toEqual([])
          const inspection = await post('inspect', {
            ...identity,
            commandId: 'inspect-community-pin',
            source: selected.source,
          })
          expect(inspection.status).toBe(200)
          expect((await completed((await inspection.json()) as PackageOperationReceipt)).state).toBe('failed')
          expect(inspectedGit).toEqual([second.source.ref])
          expect(await client.packages.list({ profile: identity.profile })).toEqual({ packages: [] })
        }
      }
      const refreshResponse = await post('catalog/refresh', {
        profile: identity.profile,
        communityVersion: 4,
      })
      if (!communityEnabled) {
        expect(refreshResponse.status).toBe(403)
      } else {
        expect(refreshResponse.status).toBe(200)
        const refreshedPage = (await refreshResponse.json()) as PackageCatalogPage
        expect(refreshedPage.communityIndex?.featured).toEqual(['acme/plugin'])
        expect(refreshedPage.communityIndex?.items.map((item) => item.id)).toEqual([
          'acme/plugin',
          'acme/fresh',
        ])
      }
      const previewResponse = await post('inspect', { ...identity, commandId: 'preview-1', source })
      expect(previewResponse.status).toBe(200)
      const preview = await completed((await previewResponse.json()) as PackageOperationReceipt)
      expect(preview.state).toBe('completed')
      if (!preview.preview) throw new Error('missing preview')
      const installParams = {
        ...identity,
        commandId: 'install-1',
        source,
        expectedIntegrity: preview.preview.integrity,
      }
      const installResponse = await post('install', installParams)
      const receipt = (await installResponse.json()) as PackageOperationReceipt
      const installed = await completed(receipt)
      expect(installed).toMatchObject({
        state: 'completed',
        installed: { id: 'acme/pkg-a', trusted: false, desired: 'installed-disabled' },
      })
      expect(await (await post('install', installParams)).json()).toEqual(receipt)
      expect(
        readLock(profileDir, { profile: 'local-dev', agnesVersion: '0.1.0' }).packages['acme/pkg-a']?.state
          .enabled,
      ).toBe(false)
      expect(await client.packages.list({ profile: 'local-dev' })).toMatchObject({
        packages: [{ id: 'acme/pkg-a', trusted: false }],
      })
      expect(negotiatedContext).toMatchObject({
        docsConnectionEpoch: 'test-current-connection',
        features: expect.arrayContaining(['packages.docs.v1']),
      })
      const docsParams: PackageDocsGetParams = {
        profile: identity.profile,
        id: 'acme/pkg-a',
        expectedIntegrity: preview.preview.integrity,
        locale: 'zh-CN',
      }
      const docsResponse = await post('docs/get', {
        ...docsParams,
        docsConnectionEpoch: negotiatedContext.docsConnectionEpoch,
      })
      expect(docsResponse.status).toBe(200)
      await expect(docsResponse.json()).resolves.toEqual({
        found: true,
        locale: 'en',
        markdown: '# Installed fixture',
        docsConnectionEpoch: negotiatedContext.docsConnectionEpoch,
      })
      for (const patch of [{ expectedIntegrity: `sha256-${'a'.repeat(64)}` }, { id: 'not-installed' }])
        await expect(
          client.request('_agnes/v1/packages.docs.get', { ...docsParams, ...patch }),
        ).resolves.toEqual({ found: false })
      await expect(
        client.request('_agnes/v1/packages.docs.get', { ...docsParams, profile: 'another-profile' }),
      ).rejects.toMatchObject({ rpc: { data: { code: 'CAPABILITY_DENIED' } } })
      const denied = createClient({
        transport: {
          kind: 'inproc',
          endpoint: createLocalEndpoint(host, {
            packageAdmin: { service: service(), authority: localPackageAdminAuthority(['packages.install']) },
          }),
        },
        auth: { kind: 'local' },
      })
      try {
        await expect(denied.request('_agnes/v1/packages.docs.get', docsParams)).rejects.toMatchObject({
          rpc: { data: { code: 'CAPABILITY_DENIED' } },
        })
        await expect(
          denied.packages.catalog.refresh({ profile: identity.profile, communityVersion: 3 }),
        ).rejects.toMatchObject({
          rpc: { data: { code: 'CAPABILITY_DENIED' } },
        })
      } finally {
        await denied.close()
      }
      const provenance = await (await post('provenance', { profile: 'local-dev', id: 'acme/pkg-a' })).json()
      expect(provenance).toMatchObject({
        sourceKind: 'local-folder',
        resolvedLocation: realpathSync.native(join(root, 'candidate')),
        version: preview.preview.version,
        installer: 'user',
        trustDecision: 'pending',
      })
      expect(await (await post('source-policy', { profile: 'local-dev' })).json()).toMatchObject({
        allowedSources: 'any-with-confirmation',
      })
      const freshEndpoint = createLocalEndpoint(host, { packageAdmin: { service: service() } })
      const freshClient = createClient({
        transport: { kind: 'inproc', endpoint: freshEndpoint },
        auth: { kind: 'local' },
        journal: memoryJournal('admin-web'),
      })
      try {
        await freshClient.initialize()
        expect(await freshClient.packages.operation.get(receipt)).toEqual(installed)
        expect(
          await freshClient.request('_agnes/v1/packages.provenance', {
            profile: 'local-dev',
            id: 'acme/pkg-a',
          }),
        ).toEqual(provenance)
      } finally {
        await freshClient.close()
      }
      writeFileSync(join(packageDir(root, 'local-dev', 'acme/pkg-a'), 'index.ts'), 'tampered')
      const refused = await post('provenance', { profile: 'local-dev', id: 'acme/pkg-a' })
      expect(refused.status).toBeGreaterThanOrEqual(400)
      expect(await refused.json()).toMatchObject({
        error: { data: { cause: { code: 'E_PACKAGE_INTEGRITY' } } },
      })
    } finally {
      admin.close()
      http.closeAllConnections()
      await new Promise<void>((resolve) => http.close(() => resolve()))
      await client.close()
      await host.close()
      rmSync(root, { recursive: true, force: true })
    }
  },
)
