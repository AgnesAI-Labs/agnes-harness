/** @vitest-environment happy-dom */
import { readFileSync } from 'node:fs'
import type { PackageInstalledDescriptor, PackagePreview, PackageProvenance } from '@agnes/protocol'
import { adminLocaleCatalog, createRegionRenderer } from '@agnes/web-ui'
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
    const baseInstalled = {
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
          capabilities: { slots: ['ui:declared-cap-slot'] },
          client: { entry: './dist/client.js', slots: ['ui:declared-client-slot'] },
        },
      ],
      blockers: [],
      cleanupPending: false,
      declaredCapabilities: {},
      presentation: { origin: 'official', rows: [{ id: 'ext:demo/entry', settings: false }] },
    } as unknown as PackageInstalledDescriptor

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
    expect(tech).toContain('ui:declared-cap-slot')
    expect(tech).toContain('ui:declared-client-slot')
    expect(tech).toContain(t('fact.browser-slots'))
    expect(tech).toContain('ui:observed-browser-slot')
    await unmount(root)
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
