/** @vitest-environment happy-dom */
import {
  type PackageInstalledDescriptor,
  type PackagePreview,
  validatePackageAdminData,
} from '@agnes/protocol'
import { createElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CapabilityList,
  CopyableValue,
  FactList,
  mountRegion,
  PreviewConfirmationFacts,
  RollbackActivationFacts,
  sourceLabel,
  TrustConfirmationFacts,
  UiLocaleProvider,
  UntrustConfirmationFacts,
  UpdateActivationFacts,
  UpdateDiff,
} from '../src/index.js'
import { adminLocaleCatalog } from '../src/locales/admin.js'
import { adminConfirmationLocaleCatalog } from '../src/locales/admin-confirmation.js'
import type { UiLocaleSource } from '../src/ui-locale.js'

afterEach(() => {
  document.body.replaceChildren()
})

const integrity = `sha256-${'a'.repeat(64)}`
const capabilityHash = 'b'.repeat(64)

const preview = {
  id: 'acme/review',
  version: '1.2.3',
  source: { type: 'npm', ref: 'npm:acme/review@1.2.3' },
  integrity,
  license: 'Apache-2.0',
  provenance: {
    source: { type: 'npm', ref: 'npm:acme/review@1.2.3' },
    integrity,
    releasedAt: '2026-09-13T00:00:00Z',
    signatureVerified: true,
  },
  contributions: [
    {
      kind: 'extension',
      id: 'acme/review',
      path: './dist/index.js',
      apiRange: '^1.0.0',
      runtimeSupports: ['isolated'],
      capabilities: {
        tools: { prefix: 'review_', names: ['inspect'] },
        'tools.invoke': true,
        network: ['api.example.test'],
      },
    },
  ],
  capabilityDiff: {
    added: ['tools.review_inspect'],
    removed: [],
    runtimeSupportRemoved: [],
    dependenciesAdded: ['acme/dependency'],
    serviceGrantsAdded: [{ extension: 'acme/review', name: 'review.check', range: '^1.0.0' }],
  },
  dependencies: { 'acme/dependency': '^2.0.0' },
  warnings: [{ code: 'capability-change', safeMessage: '<script>review this capability</script>' }],
  blockers: [{ code: 'policy', references: ['policy/require-review'] }],
  capabilityHash,
} as unknown as PackagePreview

const installed = {
  id: 'acme/review',
  version: '1.2.3',
  source: { type: 'npm', ref: 'npm:acme/review@1.2.3' },
  integrity,
  capabilityHash,
  trusted: true,
  desired: 'enabled',
  actual: 'running',
  actualVersion: '1.2.3',
  actualIntegrity: integrity,
  contributions: [],
  blockers: [],
  cleanupPending: false,
  rollbackTarget: { version: '1.2.2', integrity: integrity, capabilityHash },
} as unknown as PackageInstalledDescriptor

function renderText(element: ReturnType<typeof createElement>): string {
  const host = document.createElement('div')
  document.body.append(host)
  mountRegion(host, element)
  return host.textContent ?? ''
}

function tags(element: ReturnType<typeof createElement>): string[] {
  const host = document.createElement('div')
  document.body.append(host)
  mountRegion(host, element)
  return [...host.querySelectorAll('*')].map((node) => node.tagName.toLowerCase())
}

describe('plugin confirmation facts (React)', () => {
  it('uses the active locale for the preview lead', () => {
    const source: UiLocaleSource = {
      getSnapshot: () => 'en',
      getVersion: () => 0,
      subscribe: () => () => undefined,
      t: (key) => key,
      bind: (namespace) => (key) =>
        namespace === '@agnes/web-ui/admin-confirmation' && key === 'lead.preview'
          ? 'Review the reported facts before installation.'
          : key,
    }
    const rendered = renderText(
      createElement(UiLocaleProvider, { source }, createElement(PreviewConfirmationFacts, { preview })),
    )

    expect(rendered).toContain('Review the reported facts before installation.')
  })

  it('renders complete preview facts as safe text, including integrity and reviewable protocol fields', () => {
    const rendered = renderText(createElement(PreviewConfirmationFacts, { preview }))

    expect(rendered).toContain(integrity)
    expect(rendered).toContain(capabilityHash)
    expect(rendered).toContain('Apache-2.0')
    expect(rendered).toContain('api.example.test')
    expect(rendered).toContain('acme/dependency · ^2.0.0')
    expect(rendered).toContain('policy/require-review')
    // 警告的 safeMessage 以字面量出现：React 文本节点天然安全。
    expect(rendered).toContain('<script>review this capability</script>')
    expect(tags(createElement(PreviewConfirmationFacts, { preview }))).not.toContain('script')
  })

  it('reports an empty capability comparison without implying missing capabilities', () => {
    const withoutDiff = {
      ...preview,
      capabilityDiff: {
        added: [],
        removed: [],
        runtimeSupportRemoved: [],
        dependenciesAdded: [],
        serviceGrantsAdded: [],
      },
    } as PackagePreview

    expect(renderText(createElement(PreviewConfirmationFacts, { preview: withoutDiff }))).toContain(
      'No capability changes found in this comparison.',
    )
    for (const [locale, added, removed, files, permissions] of [
      [
        'en',
        'Added capability: Write files: reports/**',
        'Removed capability: Network access: old.example',
        'File comparison unavailable',
        'Permission comparison unavailable',
      ],
      [
        'zh-CN',
        '新增能力：写入文件: reports/**',
        '移除能力：网络访问: old.example',
        '无法比较文件',
        '无法比较权限',
      ],
    ]) {
      document.documentElement.lang = locale!
      const changes = {
        ...preview,
        capabilityDiff: {
          ...withoutDiff.capabilityDiff,
          added: ['filesystem.write:reports/**'],
          removed: ['network:old.example'],
        },
      }
      const source: UiLocaleSource = {
        getSnapshot: () => (locale === 'zh-CN' ? 'zh-CN' : 'en'),
        getVersion: () => 0,
        subscribe: () => () => undefined,
        t: (key) => key,
        bind: () => (key, vars) =>
          (adminConfirmationLocaleCatalog[locale === 'zh-CN' ? 'zh-CN' : 'en'][key] ?? key).replace(
            /\{([^}]+)\}/g,
            (match, name: string) => String(vars?.[name] ?? match),
          ),
      }
      const result = renderText(
        createElement(
          UiLocaleProvider,
          { source },
          createElement(UpdateDiff, { preview: changes, fromVersion: '1.0.0', current: installed }),
        ),
      )
      expect(result).toContain('1.0.0 → 1.2.3')
      expect(result).toContain(added)
      expect(result).toContain(removed)
      expect(result).toContain(files)
      expect(result).toContain(permissions)
    }
    document.documentElement.lang = 'en'
  })

  it('binds trust and untrust decisions to the immutable baselines without enabling anything', () => {
    const trust = renderText(createElement(TrustConfirmationFacts, { item: installed }))
    expect(trust).toContain('A trust decision will be bound')
    expect(trust).toContain(integrity)
    expect(trust).toContain(capabilityHash)

    const untrust = renderText(createElement(UntrustConfirmationFacts, { item: installed }))
    expect(untrust).toContain('immediately disable this package')
    expect(untrust).toContain('Contributions and capability fields to be revoked')
  })

  it('shows both baselines for the atomic update-and-activate confirmation without duplicating target hashes', () => {
    const targetIntegrity = `sha256-${'c'.repeat(64)}`
    const targetCapability = 'd'.repeat(64)
    const targetPreview = {
      ...preview,
      version: '2.0.0',
      integrity: targetIntegrity,
      capabilityHash: targetCapability,
      provenance: { ...preview.provenance, integrity: targetIntegrity },
    } as unknown as PackagePreview
    const host = document.createElement('div')
    document.body.append(host)
    mountRegion(host, createElement(UpdateActivationFacts, { installed, preview: targetPreview }))
    const rendered = host.textContent ?? ''

    expect(rendered).toContain('Current installation and runtime baseline')
    expect(rendered).toContain('Target trust digest')
    expect(rendered).toContain('Same as target digest above')
    expect(rendered).toContain('Same as target capability hash above')
    expect(rendered).toContain('1.2.3')
    expect(rendered).toContain('2.0.0')
    // Each target hash appears once as a full copyable value, while current baselines remain distinct.
    const copiedValues = [...host.querySelectorAll('.agh-copy-value pre')].map((node) => node.textContent)
    expect(copiedValues.filter((v) => v === targetIntegrity)).toHaveLength(1)
    expect(copiedValues.filter((v) => v === targetCapability)).toHaveLength(1)
    expect(copiedValues).toContain(integrity)
  })

  it('shows the verified rollback target without exposing internal tree hashes', () => {
    const rendered = renderText(createElement(RollbackActivationFacts, { installed }))

    expect(rendered).toContain('Rollback target version')
    expect(rendered).toContain('1.2.2')
    expect(rendered).toContain('Current blockers')
  })

  it('deduplicates provenance and warnings in embedded preview facts with flat layout and inline copyable digests', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const minimal = {
      ...preview,
      contributions: [],
      dependencies: {},
      warnings: [{ code: 'unverified-provenance', safeMessage: 'Package signature has not been verified.' }],
      blockers: [],
      capabilityDiff: {
        added: [],
        removed: [],
        runtimeSupportRemoved: [],
        dependenciesAdded: [],
        serviceGrantsAdded: [],
      },
    } as unknown as PackagePreview
    mountRegion(
      host,
      createElement(PreviewConfirmationFacts, {
        preview: minimal,
        embedded: true,
        omitWarningCodes: ['unverified-provenance'],
      }),
    )

    expect(host.textContent).not.toContain('Review integrity, capability hash')
    expect(host.textContent).not.toContain('Package signature has not been verified.')
    expect(host.querySelectorAll('.confirm-review-section')).toHaveLength(0)
    expect(host.querySelector('.confirm-facts-list')?.getAttribute('data-flat')).toBe('true')
    const copyValues = [...host.querySelectorAll('.agh-copy-value')]
    expect(copyValues.length).toBe(2)
    expect(copyValues[0]?.querySelector('pre')?.textContent).toBe(integrity)
    expect(copyValues[0]?.querySelector('button')?.getAttribute('aria-label')).toBe('Copy')
    expect(copyValues[1]?.querySelector('pre')?.textContent).toBe(capabilityHash)
  })

  it.each(['en', 'zh-CN'] as const)(
    'labels package, provenance and tree digests by field purpose and real algorithm in %s',
    (locale) => {
      document.documentElement.lang = locale
      const sha512 = `sha512-${'A'.repeat(86)}==`
      const treeSha256 = `sha256-${'f'.repeat(64)}`
      const altProvSha512 = `sha512-${'B'.repeat(86)}==`
      const source: UiLocaleSource = {
        getSnapshot: () => locale,
        getVersion: () => 0,
        subscribe: () => () => undefined,
        t: (key) => key,
        bind: () => (key, vars) =>
          (adminConfirmationLocaleCatalog[locale][key] ?? key).replace(
            /\{([^}]+)\}/g,
            (match, name: string) => String(vars?.[name] ?? match),
          ),
      }
      const renderPreview = (value: PackagePreview) => {
        const host = document.createElement('div')
        document.body.append(host)
        mountRegion(
          host,
          createElement(
            UiLocaleProvider,
            { source },
            createElement(PreviewConfirmationFacts, { preview: value }),
          ),
        )
        return host
      }

      // 1. SHA512 archive without treeIntegrity: never labeled Tree integrity or SHA256.
      const archiveOnly = renderPreview({
        ...preview,
        integrity: sha512,
        provenance: { ...preview.provenance, integrity: sha512, treeIntegrity: undefined },
      } as unknown as PackagePreview)
      expect(archiveOnly.textContent).toContain(
        locale === 'zh-CN' ? '完整性摘要（SHA512）' : 'Integrity digest (SHA512)',
      )
      expect(archiveOnly.textContent).not.toContain('SHA256')
      expect(archiveOnly.textContent).not.toContain(locale === 'zh-CN' ? '文件树摘要' : 'Tree integrity')
      expect([...archiveOnly.querySelectorAll('.agh-copy-value pre')].map((n) => n.textContent)).toContain(
        sha512,
      )

      // 2. SHA256 tree matching package integrity: single tree digest row.
      const treeOnly = renderPreview({
        ...preview,
        integrity: treeSha256,
        provenance: { ...preview.provenance, integrity: treeSha256, treeIntegrity: treeSha256 },
      } as unknown as PackagePreview)
      expect(treeOnly.textContent).toContain(
        locale === 'zh-CN' ? '文件树摘要（SHA256）' : 'Tree integrity (SHA256)',
      )
      expect(
        [...treeOnly.querySelectorAll('.agh-copy-value pre')].filter((n) => n.textContent === treeSha256),
      ).toHaveLength(1)

      // 3. Archive SHA512 + distinct provenance SHA512 + distinct tree SHA256: all preserved & copyable.
      const distinctAll = renderPreview({
        ...preview,
        integrity: sha512,
        provenance: { ...preview.provenance, integrity: altProvSha512, treeIntegrity: treeSha256 },
      } as unknown as PackagePreview)
      expect(distinctAll.textContent).toContain(
        locale === 'zh-CN' ? '完整性摘要（SHA512）' : 'Integrity digest (SHA512)',
      )
      expect(distinctAll.textContent).toContain(
        locale === 'zh-CN' ? '溯源摘要（SHA512）' : 'Provenance digest (SHA512)',
      )
      expect(distinctAll.textContent).toContain(
        locale === 'zh-CN' ? '文件树摘要（SHA256）' : 'Tree integrity (SHA256)',
      )
      const values = [...distinctAll.querySelectorAll('.agh-copy-value pre')].map((n) => n.textContent)
      expect(values).toEqual(expect.arrayContaining([sha512, altProvSha512, treeSha256, capabilityHash]))
      document.documentElement.lang = 'en'
    },
  )

  it('deduplicates identical source refs and resolvedLocation while preserving genuine differences', () => {
    // 1. path:/srv/... and /srv/... collapse to one value without repeating the path.
    const samePath = renderText(
      createElement(PreviewConfirmationFacts, {
        preview: {
          ...preview,
          source: { type: 'path', ref: 'path:/srv/demo/plugin/v1' },
          provenance: {
            ...preview.provenance,
            source: { type: 'path', ref: 'path:/srv/demo/plugin/v1' },
            resolvedLocation: '/srv/demo/plugin/v1',
          },
        } as unknown as PackagePreview,
      }),
    )
    expect(samePath.split('/srv/demo/plugin/v1')).toHaveLength(2)

    // 2. Identical npm ref and resolvedLocation appear once.
    const sameNpm = renderText(
      createElement(PreviewConfirmationFacts, {
        preview: {
          ...preview,
          source: { type: 'npm', ref: 'npm:@example/app@1.0.0' },
          provenance: {
            ...preview.provenance,
            source: { type: 'npm', ref: 'npm:@example/app@1.0.0' },
            resolvedLocation: 'npm:@example/app@1.0.0',
          },
        } as unknown as PackagePreview,
      }),
    )
    expect(sameNpm.split('npm:@example/app@1.0.0')).toHaveLength(2)

    // 3. Distinct provenance.source (even without resolvedLocation) and distinct resolvedLocation are both preserved.
    const differentSources = renderText(
      createElement(PreviewConfirmationFacts, {
        preview: {
          ...preview,
          source: { type: 'file', ref: 'file:./examples/demo' },
          provenance: {
            ...preview.provenance,
            source: { type: 'npm', ref: 'npm:@upstream/demo@1.2.3' },
            resolvedLocation: '/abs/path/examples/demo',
          },
        } as unknown as PackagePreview,
      }),
    )
    expect(differentSources).toContain('file:./examples/demo')
    expect(differentSources).toContain('Provenance source')
    expect(differentSources).toContain('npm:@upstream/demo@1.2.3')
    expect(differentSources).toContain('Resolved location')
    expect(differentSources).toContain('/abs/path/examples/demo')
  })

  it('renders FactList, CopyableValue and CapabilityList primitives with clean semantic structure', () => {
    const host = document.createElement('div')
    document.body.append(host)
    mountRegion(
      host,
      createElement(
        'div',
        null,
        createElement(FactList, {
          rows: [
            {
              label: 'Source',
              value: 'Local · /path/to/plugin',
              mono: true,
              layout: 'stacked',
              testId: 'fact-stacked',
            },
            { label: 'Digest', value: createElement(CopyableValue, { value: integrity, label: 'Digest' }) },
            { label: 'License', value: 'Apache-2.0', testId: 'fact-inline' },
          ],
        }),
        createElement(CapabilityList, { items: ['UI', 'Tools'], variant: 'rows' }),
      ),
    )

    expect(host.querySelectorAll('.agh-fact-row')).toHaveLength(3)
    expect(host.querySelector('[data-testid="fact-stacked"]')?.getAttribute('data-layout')).toBe('stacked')
    expect(host.querySelector('[data-testid="fact-inline"]')?.getAttribute('data-layout')).toBeNull()
    expect(host.querySelector('.agh-copy-value pre')?.textContent).toBe(integrity)
    expect(host.querySelector('.agh-copy-value button')?.getAttribute('aria-label')).toBe('Copy')
    expect(host.querySelectorAll('.agh-capability-item')).toHaveLength(2)
  })

  it.each(['en', 'zh-CN'] as const)(
    'never infers built-in from bundled-plugins path without Host proof and deduplicates embedded trust facts in %s',
    (locale) => {
      document.documentElement.lang = locale
      const adminT = (key: string) => adminLocaleCatalog[locale][key] ?? key
      const unverifiedBundledPath = { type: 'file', ref: 'file:./bundled-plugins/superagent' }
      const unverifiedLabel = sourceLabel(unverifiedBundledPath, adminT)
      expect(unverifiedLabel).toContain('file:./bundled-plugins/superagent')
      expect(unverifiedLabel).toContain(locale === 'zh-CN' ? '本地文件' : 'Local file')
      expect(unverifiedLabel).not.toContain(locale === 'zh-CN' ? '内置插件' : 'Built-in plugin')

      const verifiedLabel = sourceLabel(unverifiedBundledPath, adminT, { bundled: true })
      expect(verifiedLabel).toContain(locale === 'zh-CN' ? '内置插件' : 'Built-in plugin')
      expect(verifiedLabel).toContain('file:./bundled-plugins/superagent')

      const source: UiLocaleSource = {
        getSnapshot: () => locale,
        getVersion: () => 0,
        subscribe: () => () => undefined,
        t: (key) => key,
        bind: (ns) => (key, vars) => {
          const catalog =
            ns === '@agnes/web-ui/admin' ? adminLocaleCatalog[locale] : adminConfirmationLocaleCatalog[locale]
          return (catalog[key] ?? key).replace(/\{([^}]+)\}/g, (match, name: string) =>
            String(vars?.[name] ?? match),
          )
        },
      }
      const host = document.createElement('div')
      document.body.append(host)
      const untrustedInstalled: PackageInstalledDescriptor = {
        ...installed,
        trusted: false,
        blockers: [{ code: 'policy', references: ['policy/require-review'] }],
      }
      mountRegion(
        host,
        createElement(
          UiLocaleProvider,
          { source },
          createElement(TrustConfirmationFacts, {
            item: untrustedInstalled,
            leadKey: 'lead.trust-enable',
            embedded: true,
          }),
        ),
      )
      expect(host.querySelector('.confirm-facts-list')?.getAttribute('data-flat')).toBe('true')
      expect(host.textContent).toContain(adminConfirmationLocaleCatalog[locale]['lead.trust-enable'])
      expect(host.textContent).toContain(capabilityHash)
      expect(host.textContent).toContain('policy/require-review')
      expect(host.textContent).not.toContain(untrustedInstalled.source.ref)
      expect(host.textContent).not.toContain(integrity)
      document.documentElement.lang = 'en'
    },
  )

  it.each(['en', 'zh-CN'] as const)(
    'distinguishes official-ed25519 from npm-sigstore in technical details even with a neutral publisher in %s',
    (locale) => {
      document.documentElement.lang = locale
      const source: UiLocaleSource = {
        getSnapshot: () => locale,
        getVersion: () => 0,
        subscribe: () => () => undefined,
        t: (key) => key,
        bind: (ns) => (key, vars) => {
          const catalog =
            ns === '@agnes/web-ui/admin' ? adminLocaleCatalog[locale] : adminConfirmationLocaleCatalog[locale]
          return (catalog[key] ?? key).replace(/\{([^}]+)\}/g, (match, name: string) =>
            String(vars?.[name] ?? match),
          )
        },
      }
      const makeValidated = (verification: 'official-ed25519' | 'npm-sigstore'): PackagePreview => {
        const candidate = {
          id: '@acme/demo',
          version: '1.2.0',
          source: { type: 'npm', ref: 'npm:@acme/demo@1.2.0' },
          integrity,
          capabilityHash,
          license: 'Apache-2.0',
          contributions: [],
          dependencies: {},
          warnings: [],
          blockers: [],
          presentation: { rows: [] },
          capabilityDiff: {
            added: [],
            removed: [],
            runtimeSupportRemoved: [],
            dependenciesAdded: [],
            serviceGrantsAdded: [],
          },
          provenance: {
            source: { type: 'npm', ref: 'npm:@acme/demo@1.2.0' },
            integrity,
            publisher: 'Acme Research',
            signatureVerified: true,
            verification,
          },
        }
        const checked = validatePackageAdminData('PackagePreview', candidate)
        expect(checked.ok, JSON.stringify(checked)).toBe(true)
        return checked.ok ? (checked.value as PackagePreview) : (candidate as unknown as PackagePreview)
      }
      const officialText = renderText(
        createElement(
          UiLocaleProvider,
          { source },
          createElement(PreviewConfirmationFacts, { preview: makeValidated('official-ed25519') }),
        ),
      )
      const sigstoreText = renderText(
        createElement(
          UiLocaleProvider,
          { source },
          createElement(PreviewConfirmationFacts, { preview: makeValidated('npm-sigstore') }),
        ),
      )
      expect(officialText).toContain('npm:@acme/demo@1.2.0')
      expect(officialText).toContain('Acme Research')
      expect(officialText).toContain(
        locale === 'zh-CN' ? '已验证 · 官方签名' : 'Verified · official signature',
      )
      expect(officialText).not.toContain('npm-sigstore')

      expect(sigstoreText).toContain('npm:@acme/demo@1.2.0')
      expect(sigstoreText).toContain('Acme Research')
      expect(sigstoreText).toContain(locale === 'zh-CN' ? '已验证 · npm-sigstore' : 'Verified · npm-sigstore')
      expect(sigstoreText).not.toContain(locale === 'zh-CN' ? '官方签名' : 'official signature')
      document.documentElement.lang = 'en'
    },
  )

  it('preserves explicit role=list on bullet-free semantic lists and auto-stacks prose FactList rows', async () => {
    const { ComputerUseCapability } = await import('../src/settings-computer-use.js')
    const host = document.createElement('div')
    document.body.append(host)
    mountRegion(
      host,
      createElement(
        'div',
        null,
        createElement(PreviewConfirmationFacts, {
          preview: {
            ...preview,
            warnings: ['Review local permissions before enabling.'],
            contributions: [
              { kind: 'skill', id: 'alpha', path: 'skills/alpha' },
              { kind: 'skill', id: 'beta', path: 'skills/beta' },
            ],
          } as unknown as PackagePreview,
        }),
        createElement(CapabilityList, { items: ['Read files', 'Run commands'] }),
        createElement(FactList, {
          rows: [
            { key: 'version', label: 'Current version', value: '0.1.1', testId: 'short-row' },
            {
              key: 'browser-slots',
              label: 'Browser slots registered in this session',
              value: 'No browser slots are registered',
              testId: 'prose-row',
            },
          ],
        }),
        createElement(ComputerUseCapability, {
          view: {
            status: {
              label: 'Waiting',
              summary: 'Driver needed',
              runtime: 'macOS',
              blockers: ['Accessibility permission missing', 'Driver not installed'],
            },
            permissions: { label: 'Waiting', summary: 'Pending', grantHidden: true },
            doctor: { label: 'Waiting', summary: 'Pending' },
            operation: { label: 'Idle', summary: 'None' },
            controls: {
              refreshDisabled: false,
              grantDisabled: true,
              doctorDisabled: true,
              installDisabled: false,
              updateDisabled: true,
              restartDisabled: true,
              operationRefreshDisabled: false,
              cancelDisabled: true,
              cancelHidden: true,
            },
          },
          actions: {
            refresh: async () => undefined,
            grantPermissions: async () => undefined,
            doctor: async () => undefined,
            install: async () => undefined,
            update: async () => undefined,
            restart: async () => undefined,
            refreshOperation: async () => undefined,
            cancelOperation: async () => undefined,
          },
        }),
      ),
    )
    const lists = [...host.querySelectorAll('ul')]
    expect(lists.length).toBeGreaterThanOrEqual(4)
    for (const ul of lists) {
      expect(ul.getAttribute('role')).toBe('list')
    }
    expect(host.querySelector('[data-testid="short-row"]')?.getAttribute('data-layout')).toBeNull()
    expect(host.querySelector('[data-testid="prose-row"]')?.getAttribute('data-layout')).toBe('stacked')
    // Maintenance controls use secondary appearance so disabled vs enabled states are visually distinct.
    expect(host.querySelector('[data-testid="computer-use-operation-refresh"]')?.className).toContain(
      'agh-btn--secondary',
    )
    expect(host.querySelector('[data-testid="computer-use-update"]')?.className).toContain(
      'agh-btn--secondary',
    )
  })
})
