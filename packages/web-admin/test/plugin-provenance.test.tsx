/** @vitest-environment happy-dom */
import { readFileSync } from 'node:fs'
import {
  type PackageCatalogDescriptor,
  type PackageInstalledDescriptor,
  type PackagePreview,
  type PackageProvenance,
  validatePackageAdminData,
} from '@agnes/protocol'
import {
  adminLocaleCatalog,
  createDocumentLocaleSource,
  createRegionRenderer,
  UiLocaleProvider,
} from '@agnes/web-ui'
import { act, type JSX } from 'react'
import { afterEach, expect, it } from 'vitest'
import { EnableFacts, PreviewFacts } from '../src/admin/plugins/admin/confirms.js'
import { PluginDetailBody } from '../src/admin/plugins/admin/detail-body.js'
import type { PluginAdminViewContext } from '../src/admin/plugins/admin/page.js'
import { CapabilityReview, ProvenanceReview } from '../src/admin/plugins/capability-review.js'
import { pluginAdminLocaleCatalog } from '../src/admin/plugins/locales/admin.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let stop: (() => void) | undefined
afterEach(async () => {
  await act(async () => stop?.())
  document.body.replaceChildren()
  document.documentElement.lang = 'en'
})

it.each(['en', 'zh-CN'])(
  'shows a friendly source and localized install date with a copyable digest in %s',
  async (language) => {
    document.documentElement.lang = language
    const value: PackageProvenance = {
      source: { type: 'file', ref: 'file:/synthetic/' + 'folder/'.repeat(30) },
      sourceKind: 'local-folder',
      integrity: 'sha256-' + 'a'.repeat(64),
      installedAt: '2026-10-20T10:38:49.648Z',
      signatureVerified: false,
    }
    const root = createRegionRenderer(document.body)
    stop = () => root.unmount()
    await act(async () => root.render(<ProvenanceReview value={value} t={(key) => key} />))
    const facts = document.querySelector('.confirm-facts-list')
    expect(facts?.textContent).toContain(language === 'zh-CN' ? '本地文件夹或文件' : 'Local folder or file')
    expect(facts?.textContent).not.toContain('local-folder')
    expect(facts?.textContent).not.toContain(value.installedAt)
    expect(facts?.textContent).toContain(
      new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }).format(
        new Date(value.installedAt!),
      ),
    )
    expect(facts?.querySelector('pre')?.textContent).toBe(value.integrity)
    expect(facts?.querySelector('button')?.getAttribute('aria-label')).toBe(
      language === 'zh-CN' ? '复制' : 'Copy',
    )
  },
)

it('shows the proven shipped copy and its app access when an installed plugin is enabled later', async () => {
  const rows = readFileSync('packages/protocol/fixtures/package-admin/package-admin.jsonl', 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { name: string; kind: string; target: string; payload: unknown })
  const fixture = rows.find(
    (row) => row.target === 'config' && row.name === 'PackageInstalledDescriptor' && row.kind === 'valid',
  )?.payload as PackageInstalledDescriptor
  const superagent = JSON.parse(
    readFileSync('packages/package-manager/bundled-plugins/superagent/package.json', 'utf8'),
  )
  const installed: PackageInstalledDescriptor = {
    ...fixture,
    trusted: true,
    declaredCapabilities: superagent.agnes.plugins[0].capabilities,
    provenance: {
      source: { type: 'file', ref: 'file:./bundled-plugins/superagent' },
      integrity: fixture.integrity,
      signatureVerified: false,
    },
  }
  const text = (key: string) => pluginAdminLocaleCatalog.en[key] ?? key
  for (const item of [{ ...installed, bundledOrigin: { ownerApplication: true as const } }, installed]) {
    const root = createRegionRenderer(document.body)
    await act(async () => root.render(<EnableFacts item={item} t={text} />))
    const page = document.body.textContent ?? ''
    expect(page).toContain(text('capability.store'))
    if (item.bundledOrigin) {
      expect(document.querySelector('[data-testid="provenance-bundled"]')?.textContent).toBe(
        text('provenance.bundled'),
      )
      expect(page).toContain(text('provenance.bundledSignature'))
      expect(page).toContain(text('capability.ownerApplication'))
      expect(page).not.toContain(text('provenance.unverified'))
    } else {
      expect(document.querySelector('[data-testid="provenance-bundled"]')).toBeNull()
      expect(page).not.toContain(text('capability.ownerApplication'))
      expect(page).toContain(text('provenance.unverified'))
    }
    await act(async () => root.unmount())
    document.body.replaceChildren()
  }
})

it.each(['en', 'zh-CN'] as const)(
  'drives trust origin, signature independence, digest labels and extension vs slot facts from full DTOs in %s',
  async (locale) => {
    document.documentElement.lang = locale
    const t = (key: string, vars?: Readonly<Record<string, string | number>>) =>
      (pluginAdminLocaleCatalog[locale][key] ?? key).replace(/\{([^}]+)\}/g, (match, name: string) =>
        String(vars?.[name] ?? match),
      )
    const adminT = (key: string, vars?: Readonly<Record<string, string | number>>) =>
      (adminLocaleCatalog[locale][key] ?? key).replace(/\{([^}]+)\}/g, (match, name: string) =>
        String(vars?.[name] ?? match),
      )
    const sha512 = `sha512-${'C'.repeat(86)}==`
    const treeSha256 = `sha256-${'d'.repeat(64)}`
    const validInstalledCandidate = {
      id: '@acme/demo',
      version: '1.0.0',
      source: { type: 'npm', ref: 'npm:@acme/demo@1.0.0' },
      integrity: sha512,
      capabilityHash: 'e'.repeat(64),
      trusted: true,
      desired: 'enabled',
      actual: 'running',
      contributions: [
        {
          kind: 'extension',
          id: 'demo-ext',
          path: './dist/index.js',
          apiRange: '^1.0.0',
          capabilities: { slots: ['sidebar.action'] },
        },
        {
          kind: 'client',
          id: 'plugin/0123456789abcdef',
          rowId: 'ext:demo/panel',
          path: './extensions/main/agnes.client.json',
          client: {
            entry: './client/index.js',
            styles: [],
            slots: ['workbench.panel'],
            services: [],
            projections: [],
            lifetime: 'profile',
          },
        },
      ],
      blockers: [],
      cleanupPending: false,
      declaredCapabilities: {},
      presentation: { origin: 'official', rows: [{ id: 'ext:demo/entry', settings: false }] },
    }
    const validatedBase = validatePackageAdminData('PackageInstalledDescriptor', validInstalledCandidate)
    expect(validatedBase.ok, JSON.stringify(validatedBase)).toBe(true)
    const baseInstalled = validatedBase.ok
      ? (validatedBase.value as PackageInstalledDescriptor)
      : (validInstalledCandidate as unknown as PackageInstalledDescriptor)

    const mount = async (element: JSX.Element) => {
      const root = createRegionRenderer(document.body)
      stop = () => root.unmount()
      await act(async () => root.render(element))
      return root
    }
    const unmount = async (root: ReturnType<typeof createRegionRenderer>) => {
      await act(async () => root.unmount())
      document.body.replaceChildren()
    }

    // 1. Verified official-ed25519 package: official copy + verified signature + SHA512 archive & SHA256 tree labels.
    const officialItem: PackageInstalledDescriptor = {
      ...baseInstalled,
      provenance: {
        source: { type: 'npm', ref: 'npm:@acme/demo@1.0.0' },
        integrity: sha512,
        treeIntegrity: treeSha256,
        signatureVerified: true,
        verification: 'official-ed25519',
      },
    }
    let root = await mount(<EnableFacts item={officialItem} t={t} />)
    expect(document.body.textContent).toContain(t('capability.official'))
    expect(document.body.textContent).toContain(t('provenance.verified'))
    expect(document.body.textContent).toContain(
      locale === 'zh-CN' ? '完整性摘要（SHA512）' : 'Integrity digest (SHA512)',
    )
    expect(document.body.textContent).toContain(
      locale === 'zh-CN' ? '文件树摘要（SHA256）' : 'Tree integrity (SHA256)',
    )
    await unmount(root)

    // 2. Legacy installed record with top-level file source only (no provenance) -> local copy, not community; SHA512 archive never labeled Tree/SHA256.
    const legacyLocal = {
      ...baseInstalled,
      source: { type: 'file', ref: 'file:/local/demo' },
      provenance: undefined,
    } as unknown as PackageInstalledDescriptor
    root = await mount(<EnableFacts item={legacyLocal} t={t} />)
    expect(document.body.textContent).toContain(t('capability.local'))
    expect(document.body.textContent).not.toContain(t('capability.community'))
    expect(document.body.textContent).toContain(t('provenance.unverified'))
    expect(document.body.textContent).toContain(
      locale === 'zh-CN' ? '完整性摘要（SHA512）' : 'Integrity digest (SHA512)',
    )
    expect(document.body.textContent).not.toContain('SHA256')
    await unmount(root)

    // 3. Missing source (no provenance, no source) -> unknown copy, not community.
    const missingSource = {
      ...baseInstalled,
      source: undefined,
      provenance: undefined,
    } as unknown as PackageInstalledDescriptor
    root = await mount(<EnableFacts item={missingSource} t={t} />)
    expect(document.body.textContent).toContain(t('capability.unknown'))
    expect(document.body.textContent).not.toContain(t('capability.community'))
    await unmount(root)

    // 4. Standalone PreviewFacts: built-in current updated to external target does NOT inherit builtin AND renders one unified fact list.
    const builtinCurrent: PackageInstalledDescriptor = {
      ...baseInstalled,
      source: { type: 'file', ref: 'file:./bundled-plugins/demo' },
      bundledOrigin: {},
    }
    const externalPreview = {
      id: '@acme/demo',
      version: '2.0.0',
      source: { type: 'npm', ref: 'npm:@third-party/demo@2.0.0' },
      integrity: sha512,
      capabilityHash: 'f'.repeat(64),
      license: 'MIT',
      provenance: {
        source: { type: 'npm', ref: 'npm:@third-party/demo@2.0.0' },
        integrity: sha512,
        signatureVerified: false,
      },
      declaredCapabilities: {},
      contributions: [],
      dependencies: {},
      blockers: [],
      warnings: [{ code: 'unverified-provenance', safeMessage: 'Package signature has not been verified.' }],
      capabilityDiff: {
        added: [],
        removed: [],
        runtimeSupportRemoved: [],
        dependenciesAdded: [],
        serviceGrantsAdded: [],
      },
    } as unknown as PackagePreview
    root = await mount(
      <PreviewFacts preview={externalPreview} current={builtinCurrent} combined={false} t={t} />,
    )
    expect(document.body.textContent).toContain(t('capability.community'))
    expect(document.body.textContent).not.toContain(t('capability.builtin'))
    expect(document.querySelectorAll('.confirm-facts-list')).toHaveLength(1)
    expect(document.body.textContent).not.toContain('Package signature has not been verified.')
    await unmount(root)

    // 5. PluginDetailBody: P1-1 honest local permissions copy + P2-5 distinct extension entries, declared slots, and browser-observed slots.
    const view = {
      t,
      adminT,
      locale: { getSnapshot: () => locale },
      state: {
        connection: 'connected',
        context: { profile: 'local-dev', permissions: ['packages.read'], features: [], authScope: 'local' },
        installed: [legacyLocal],
        runtime: new Map(),
        generations: undefined,
      },
      api: undefined,
      availableBundledUpdate: () => undefined,
      runtimeState: () => undefined,
      primaryAction: () => undefined,
      presentationOf: () => undefined,
      actualSlots: () => ['ui:observed-browser-slot'],
      pluginConfigPanel: () => null,
      detailTab: () => 'permissions',
      onDetailTab: () => undefined,
    } as unknown as PluginAdminViewContext
    root = await mount(<PluginDetailBody view={view} item={legacyLocal} actions={[]} />)
    const tabs = [...document.querySelectorAll<HTMLElement>('[role="tab"]')]
    await act(async () => tabs[2]?.click())
    expect(document.body.textContent).toContain(t('capability.local'))
    expect(document.body.textContent).not.toContain('runs with its declared permissions')
    expect(document.body.textContent).not.toContain('按其声明权限运行')
    await act(async () => tabs[3]?.click())
    const tech = document.querySelector('[data-testid="plugin-technical"]')?.textContent ?? ''
    expect(tech).toContain(t('fact.extension-entries'))
    expect(tech).toContain('ext:demo/entry')
    expect(tech).toContain(t('fact.declared-slots'))
    expect(tech).toContain('sidebar.action')
    expect(tech).toContain('workbench.panel')
    expect(tech).toContain(t('fact.browser-slots'))
    expect(tech).toContain('ui:observed-browser-slot')
    await unmount(root)

    // 6. P2-5: Catalog item also collects protocol-valid extension and standalone client declared slots.
    const catalogCandidate = {
      id: '@acme/catalog-demo',
      version: '1.0.0',
      source: { type: 'npm', ref: 'npm:@acme/catalog-demo@1.0.0' },
      integrity: sha512,
      license: 'Apache-2.0',
      contributions: baseInstalled.contributions,
      compatibility: 'supported',
      sourceId: 'official-catalog',
      retrievedAt: '2026-10-20T10:38:49.648Z',
      presentation: { origin: 'official', rows: [{ id: 'ext:catalog/entry', settings: false }] },
    }
    const validatedCatalog = validatePackageAdminData('PackageCatalogDescriptor', catalogCandidate)
    expect(validatedCatalog.ok, JSON.stringify(validatedCatalog)).toBe(true)
    const catalogItem = validatedCatalog.ok
      ? (validatedCatalog.value as PackageCatalogDescriptor)
      : (catalogCandidate as unknown as PackageCatalogDescriptor)
    root = await mount(<PluginDetailBody view={view} item={catalogItem} actions={[]} />)
    const catalogTabs = [...document.querySelectorAll<HTMLElement>('[role="tab"]')]
    const versionsTab = catalogTabs.find((node) =>
      node.textContent?.includes(locale === 'zh-CN' ? '版本' : 'Versions'),
    )
    await act(async () => versionsTab?.click())
    const catalogTech = document.querySelector('[data-testid="plugin-technical"]')?.textContent ?? ''
    expect(catalogTech).toContain(t('fact.extension-entries'))
    expect(catalogTech).toContain('ext:catalog/entry')
    expect(catalogTech).toContain(t('fact.declared-slots'))
    expect(catalogTech).toContain('sidebar.action')
    expect(catalogTech).toContain('workbench.panel')
    await unmount(root)
  },
)

it.each(['en', 'zh-CN'] as const)(
  'distinguishes 4-value digests, preserves 3 distinct sources, deduplicates untrusted trust-and-enable facts and keeps unstripped refs in %s',
  async (locale) => {
    document.documentElement.lang = locale
    const localeState = createDocumentLocaleSource({ plugins: pluginAdminLocaleCatalog })
    const t = (key: string, vars?: Readonly<Record<string, string | number>>) =>
      (pluginAdminLocaleCatalog[locale][key] ?? key).replace(/\{([^}]+)\}/g, (match, name: string) =>
        String(vars?.[name] ?? match),
      )
    const adminT = (key: string, vars?: Readonly<Record<string, string | number>>) =>
      (adminLocaleCatalog[locale][key] ?? key).replace(/\{([^}]+)\}/g, (match, name: string) =>
        String(vars?.[name] ?? match),
      )
    const pkgSha512 = `sha512-${'A'.repeat(86)}==`
    const provSha512 = `sha512-${'B'.repeat(86)}==`
    const treeSha256 = `sha256-${'c'.repeat(64)}`
    const capHash = 'f'.repeat(64)

    const fourValueCandidate = {
      id: '@acme/demo',
      version: '1.2.0',
      source: { type: 'npm', ref: 'npm:@acme/demo@1.2.0' },
      integrity: pkgSha512,
      capabilityHash: capHash,
      trusted: false,
      desired: 'installed-disabled',
      actual: 'not-running',
      contributions: [],
      blockers: [{ code: 'policy', references: ['policy/require-review'] }],
      cleanupPending: false,
      declaredCapabilities: {},
      provenance: {
        source: { type: 'file', ref: 'file:./recorded/source' },
        resolvedLocation: '/different/checkout',
        integrity: provSha512,
        treeIntegrity: treeSha256,
        signatureVerified: false,
      },
    }
    const validatedFour = validatePackageAdminData('PackageInstalledDescriptor', fourValueCandidate)
    expect(validatedFour.ok, JSON.stringify(validatedFour)).toBe(true)
    const untrustedDistinct = validatedFour.ok
      ? (validatedFour.value as PackageInstalledDescriptor)
      : (fourValueCandidate as unknown as PackageInstalledDescriptor)

    const mount = async (element: JSX.Element) => {
      const root = createRegionRenderer(document.body)
      stop = () => root.unmount()
      await act(async () =>
        root.render(<UiLocaleProvider source={localeState.source}>{element}</UiLocaleProvider>),
      )
      return root
    }
    const unmount = async (root: ReturnType<typeof createRegionRenderer>) => {
      await act(async () => root.unmount())
      document.body.replaceChildren()
    }

    try {
      // 1. P1-3 + P2-1 + P2-2: Untrusted EnableFacts expanded all the way keeps 3 distinct sources,
      // 4 distinct digests with distinct labels, authorization consequences & blockers, without duplicating source/integrity.
      let root = await mount(<EnableFacts item={untrustedDistinct} t={t} />)
      const techBtn = document.querySelector<HTMLButtonElement>(
        '[data-testid="plugin-confirm-technical"] button',
      )
      if (techBtn?.getAttribute('aria-expanded') === 'false') {
        await act(async () => techBtn.click())
      }
      const enableText = document.body.textContent ?? ''
      expect(enableText.split('npm:@acme/demo@1.2.0')).toHaveLength(2)
      expect(enableText).toContain(t('provenance.recordedSource'))
      expect(enableText).toContain('file:./recorded/source')
      expect(enableText).toContain(t('provenance.location'))
      expect(enableText).toContain('/different/checkout')
      expect(enableText).toContain(locale === 'zh-CN' ? '完整性摘要（SHA512）' : 'Integrity digest (SHA512)')
      expect(enableText).toContain(locale === 'zh-CN' ? '溯源摘要（SHA512）' : 'Provenance digest (SHA512)')
      expect(enableText).toContain(locale === 'zh-CN' ? '文件树摘要（SHA256）' : 'Tree integrity (SHA256)')
      expect(enableText).toContain(locale === 'zh-CN' ? '能力摘要哈希' : 'Capability summary hash')
      expect(enableText).toContain('policy/require-review')
      expect(enableText).toContain(
        locale === 'zh-CN' ? '启用前会绑定' : 'Before enabling, the decision will be bound',
      )
      const copiedInEnable = [...document.querySelectorAll('.agh-copy-value pre')].map((n) => n.textContent)
      expect(copiedInEnable.filter((v) => v === pkgSha512)).toHaveLength(1)
      expect(copiedInEnable.filter((v) => v === provSha512)).toHaveLength(1)
      expect(copiedInEnable.filter((v) => v === treeSha256)).toHaveLength(1)
      expect(copiedInEnable.filter((v) => v === capHash)).toHaveLength(1)
      await unmount(root)

      // 2. P2-2 equal-value untrusted npm item: source & SHA512 appear once each, capabilityHash & lead remain.
      const equalUntrustedCandidate = {
        ...fourValueCandidate,
        blockers: [],
        provenance: {
          source: { type: 'npm', ref: 'npm:@acme/demo@1.2.0' },
          integrity: pkgSha512,
          signatureVerified: false,
        },
      }
      const validatedEqual = validatePackageAdminData('PackageInstalledDescriptor', equalUntrustedCandidate)
      expect(validatedEqual.ok, JSON.stringify(validatedEqual)).toBe(true)
      const equalUntrusted = validatedEqual.ok
        ? (validatedEqual.value as PackageInstalledDescriptor)
        : (equalUntrustedCandidate as unknown as PackageInstalledDescriptor)
      root = await mount(<EnableFacts item={equalUntrusted} t={t} />)
      const equalTechBtn = document.querySelector<HTMLButtonElement>(
        '[data-testid="plugin-confirm-technical"] button',
      )
      if (equalTechBtn?.getAttribute('aria-expanded') === 'false') {
        await act(async () => equalTechBtn.click())
      }
      const equalText = document.body.textContent ?? ''
      expect(equalText.split('npm:@acme/demo@1.2.0')).toHaveLength(2)
      const equalCopied = [...document.querySelectorAll('.agh-copy-value pre')].map((n) => n.textContent)
      expect(equalCopied).toEqual([pkgSha512, capHash])
      expect(equalText).not.toContain('SHA256')
      await unmount(root)

      // 3. P1-3 + P2-1 Installed Permissions Detail shows all 3 sources and all 4 distinct digests.
      const view = {
        t,
        adminT,
        locale: { getSnapshot: () => locale },
        state: {
          connection: 'connected',
          context: { profile: 'local-dev', permissions: ['packages.read'], features: [], authScope: 'local' },
          installed: [untrustedDistinct],
          runtime: new Map(),
          generations: undefined,
        },
        api: undefined,
        availableBundledUpdate: () => undefined,
        runtimeState: () => undefined,
        primaryAction: () => undefined,
        presentationOf: () => undefined,
        actualSlots: () => [],
        pluginConfigPanel: () => null,
        detailTab: () => 'permissions',
        onDetailTab: () => undefined,
      } as unknown as PluginAdminViewContext
      root = await mount(<PluginDetailBody view={view} item={untrustedDistinct} actions={[]} />)
      const permTab = [...document.querySelectorAll<HTMLElement>('[role="tab"]')][2]
      await act(async () => permTab?.click())
      const permEl = document.querySelector('[data-testid="plugin-permissions-detail"]')
      const permText = permEl?.textContent ?? ''
      expect(permText).toContain('npm:@acme/demo@1.2.0')
      expect(permText).toContain('file:./recorded/source')
      expect(permText).toContain('/different/checkout')
      expect(permText).toContain(locale === 'zh-CN' ? '完整性摘要（SHA512）' : 'Integrity digest (SHA512)')
      expect(permText).toContain(locale === 'zh-CN' ? '溯源摘要（SHA512）' : 'Provenance digest (SHA512)')
      expect(permText).toContain(locale === 'zh-CN' ? '文件树摘要（SHA256）' : 'Tree integrity (SHA256)')
      expect(permText).toContain(locale === 'zh-CN' ? '能力摘要哈希' : 'Capability summary hash')
      const permCopied = [...(permEl?.querySelectorAll('.agh-copy-value pre') ?? [])].map(
        (n) => n.textContent,
      )
      expect(permCopied).toEqual([pkgSha512, provSha512, treeSha256, capHash])
      await unmount(root)

      // 4. P2-1 equal file prefix dedup keeps original unstripped ref and never claims built-in without bundledOrigin.
      const sameFileCandidate = {
        ...fourValueCandidate,
        trusted: true,
        desired: 'enabled',
        actual: 'running',
        blockers: [],
        source: { type: 'file', ref: 'file:./bundled-plugins/superagent' },
        provenance: {
          source: { type: 'file', ref: 'file:./bundled-plugins/superagent' },
          resolvedLocation: './bundled-plugins/superagent',
          integrity: pkgSha512,
          signatureVerified: false,
        },
      }
      const validatedSameFile = validatePackageAdminData('PackageInstalledDescriptor', sameFileCandidate)
      expect(validatedSameFile.ok, JSON.stringify(validatedSameFile)).toBe(true)
      const sameFileItem = validatedSameFile.ok
        ? (validatedSameFile.value as PackageInstalledDescriptor)
        : (sameFileCandidate as unknown as PackageInstalledDescriptor)
      root = await mount(<EnableFacts item={sameFileItem} t={t} />)
      const sameFileText = document.body.textContent ?? ''
      expect(sameFileText.split('file:./bundled-plugins/superagent')).toHaveLength(2)
      expect(sameFileText).not.toContain(t('provenance.recordedSource'))
      expect(sameFileText).not.toContain(t('provenance.location'))
      expect(sameFileText).not.toContain(locale === 'zh-CN' ? '内置插件' : 'Built-in plugin')
      await unmount(root)
    } finally {
      localeState.dispose()
    }
  },
)

it.each(['en', 'zh-CN'] as const)(
  'differentiates builtin, official, authored, local, community and unknown capability notices with structured capability rows in %s',
  async (locale) => {
    document.documentElement.lang = locale
    const t = (key: string) => pluginAdminLocaleCatalog[locale][key] ?? key
    const origins = ['builtin', 'official', 'authored', 'local', 'community', 'unknown'] as const
    for (const origin of origins) {
      const root = createRegionRenderer(document.body)
      stop = () => root.unmount()
      await act(async () => root.render(<CapabilityReview value={{ ui: true }} origin={origin} t={t} />))
      expect(document.querySelectorAll('.agh-capability-item')).toHaveLength(1)
      expect(document.body.textContent).toContain(t(`capability.${origin}`))
      for (const other of origins.filter((o) => o !== origin)) {
        expect(document.body.textContent).not.toContain(t(`capability.${other}`))
      }
      await act(async () => root.unmount())
      document.body.replaceChildren()
    }
  },
)
