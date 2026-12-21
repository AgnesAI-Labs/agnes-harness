/** @vitest-environment happy-dom */
import { readFileSync } from 'node:fs'
import type { PackageInstalledDescriptor, PackagePreview, PluginCapabilities } from '@agnes/protocol'
import { createDocumentLocaleSource, UiLocaleProvider } from '@agnes/web-ui'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { capabilityRequests } from '../src/admin/plugins/capability-review.js'
import { PluginInstallReview } from '../src/admin/plugins/install-review.js'
import { pluginAdminLocaleCatalog } from '../src/admin/plugins/locales/admin.js'
import type { InstallReviewState } from '../src/admin/plugins/types.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const manifest = JSON.parse(
  readFileSync('packages/package-manager/bundled-plugins/judgment/package.json', 'utf8'),
)
const preview = {
  id: manifest.name,
  version: manifest.version,
  metadata: manifest.agnes.metadata,
  integrity: 'sha256-fixture',
  capabilityHash: 'sha256-capability',
  license: manifest.license,
  source: { type: 'file', ref: 'file:./bundled-plugins/judgment' },
  provenance: {
    signatureVerified: false,
    integrity: 'sha256-fixture',
    source: { type: 'file', ref: 'file:./bundled-plugins/judgment' },
  },
  declaredCapabilities: {},
  contributions: [],
  dependencies: {},
  blockers: [],
  warnings: [],
  capabilityDiff: {
    added: [],
    removed: [],
    runtimeSupportRemoved: [],
    dependenciesAdded: [],
    serviceGrantsAdded: [],
  },
} satisfies PackagePreview

async function renderReview(
  locale: 'en' | 'zh-CN',
  value: PackagePreview,
  options: {
    additiveUi?: Omit<NonNullable<InstallReviewState['additiveUi']>, 'onChange'>
    mode?: 'install' | 'update'
    current?: PackageInstalledDescriptor
    combined?: boolean
  } = {},
) {
  document.documentElement.lang = locale
  const localeState = createDocumentLocaleSource({ plugins: pluginAdminLocaleCatalog })
  const { additiveUi } = options
  const host = document.body.appendChild(document.createElement('div')),
    root = createRoot(host)
  const confirm = vi.fn()
  const render = (checked: boolean | undefined) =>
    root.render(
      createElement(
        UiLocaleProvider,
        { source: localeState.source },
        createElement(PluginInstallReview, {
          review: {
            preview: value,
            mode: options.mode ?? 'install',
            current: options.current,
            combined: options.combined ?? false,
            enables: true,
            enableAfter: true,
            busy: false,
            error: undefined,
            ...(additiveUi && checked !== undefined
              ? { additiveUi: { ...additiveUi, checked, onChange: render } }
              : {}),
          },
          name: 'Judgment',
          kind: undefined,
          tier: undefined,
          t: (key: string) => pluginAdminLocaleCatalog[locale][key] ?? key,
          onCancel() {},
          onConfirm: confirm,
        }),
      ),
    )
  await act(async () => render(additiveUi?.checked))
  return {
    host,
    confirm,
    async close() {
      await act(async () => root.unmount())
      host.remove()
      localeState.dispose()
    },
  }
}
it.each(['en', 'zh-CN'] as const)(
  'shows the real package data-use disclosure before confirmation in %s',
  async (locale) => {
    const f = await renderReview(locale, preview)
    try {
      const disclosure = f.host.querySelector('[data-testid="install-review-data-use"]')
      expect(disclosure).not.toBeNull()
      expect(disclosure?.textContent).toContain(
        locale === 'en'
          ? manifest.agnes.metadata.description
          : manifest.agnes.metadata.locales['zh-CN'].description,
      )
      for (const text of ['2,000', '8,000']) expect(disclosure?.textContent).toContain(text)
      expect(disclosure?.textContent).toContain(
        locale === 'en' ? 'Remote providers receive' : '远程服务会收到',
      )
      expect(disclosure?.textContent).toContain(locale === 'en' ? 'off by default' : '默认关闭')
      expect(disclosure?.textContent).toContain(locale === 'en' ? 'credential masking' : '遮蔽凭据')
      expect(disclosure?.closest('details, [hidden]')).toBeNull()
      const confirm = f.host.querySelector('[data-testid="install-review-confirm"]')!
      expect(disclosure!.compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(f.host.textContent).toContain(
        locale === 'en' ? 'No additional permission scopes listed' : '未列出额外权限范围',
      )
      expect(f.host.textContent).not.toContain(
        locale === 'en' ? 'No capabilities requested' : '未请求任何能力',
      )
      expect(f.confirm).not.toHaveBeenCalled()
    } finally {
      await f.close()
    }
  },
)
it('keeps older previews without metadata usable and renders descriptions as plain text', async () => {
  const { metadata: _, ...old } = preview
  const f = await renderReview('en', old)
  try {
    expect(f.host.querySelector('[data-testid="install-review-data-use"]')).toBeNull()
    expect(f.host.querySelector('[data-testid="additive-ui-opt-in"]')).toBeNull()
    expect(f.host.querySelector<HTMLButtonElement>('[data-testid="install-review-confirm"]')?.disabled).toBe(
      false,
    )
  } finally {
    await f.close()
  }
  const text = '<img src=x onerror=alert(1)>'
  const g = await renderReview('en', { ...preview, metadata: { ...preview.metadata, description: text } })
  try {
    expect(g.host.querySelector('[data-testid="install-review-data-use"]')?.textContent).toContain(text)
    expect(g.host.querySelector('[data-testid="install-review-data-use"] img')).toBeNull()
  } finally {
    await g.close()
  }
})

it.each(['en', 'zh-CN'] as const)(
  'discloses unsandboxed browser access before explicit consent in %s',
  async (locale) => {
    const value: PackagePreview = { ...preview, source: { type: 'npm', ref: 'npm:sample@1.2.0' } }
    const f = await renderReview(locale, value, {
      additiveUi: {
        review: {
          id: 'review',
          packageId: 'sample',
          version: '1.2.0',
          moduleClientId: 'workbench',
          rowId: 'web:sample',
          source: value.source,
          integrity: value.integrity,
          pages: ['progress-page'],
          hasStyles: true,
        },
        profile: 'isolated-review',
        checked: true,
      },
    })
    try {
      const checkbox = f.host.querySelector<HTMLInputElement>('[data-testid="additive-ui-opt-in"]')
      const button = f.host.querySelector<HTMLButtonElement>('[data-testid="install-review-confirm"]')
      expect(checkbox?.checked).toBe(true)
      expect(button?.textContent).toBe(
        locale === 'en'
          ? 'Install and enable, and allow this plugin UI to run'
          : '安装并启用，同时允许此版本的插件前端运行',
      )
      for (const fact of ['isolated-review', 'web:sample', '1.2.0', 'progress-page', 'JavaScript', '/?admin'])
        expect(f.host.textContent).toContain(fact)
      expect(f.host.textContent).toContain(locale === 'en' ? 'It is not sandboxed' : '不受沙箱隔离')
      await act(async () => checkbox?.click())
      expect(checkbox?.checked).toBe(false)
      expect(button?.textContent).toBe(locale === 'en' ? 'Install and enable' : '安装并启用')
      expect(f.confirm).not.toHaveBeenCalled()
    } finally {
      await f.close()
    }
  },
)

const superagent = JSON.parse(
  readFileSync('packages/package-manager/bundled-plugins/superagent/package.json', 'utf8'),
)
const declared = superagent.agnes.plugins[0].capabilities
const bundledSource = { type: 'file', ref: 'file:./bundled-plugins/superagent' } as const
const shipped = {
  ...preview,
  id: superagent.name,
  version: superagent.version,
  metadata: superagent.agnes.metadata,
  license: superagent.license,
  source: bundledSource,
  provenance: { ...preview.provenance, source: bundledSource },
  declaredCapabilities: declared,
  warnings: [{ code: 'unverified-provenance', safeMessage: 'Package signature has not been verified.' }],
  bundledOrigin: { ownerApplication: true },
} satisfies PackagePreview
const text = (locale: 'en' | 'zh-CN', key: string) => pluginAdminLocaleCatalog[locale][key] ?? key
const declaredLines = (locale: 'en' | 'zh-CN') => [
  text(locale, 'capability.store'),
  `${text(locale, 'capability.hooks')}: context, tool_call`,
  `${text(locale, 'capability.tools')} (${declared.tools.names.length}): ${declared.tools.names[0]}`,
  `${text(locale, 'capability.profileServices')} (${declared.services.length}): ${declared.services[0].name}`,
  `${text(locale, 'capability.managedService')}: superagent`,
]
it.each(['en', 'zh-CN'] as const)(
  'shows the shipped copy apart from the publisher signature and lists what it gets in %s',
  async (locale) => {
    const f = await renderReview(locale, shipped)
    try {
      expect(f.host.querySelector('[data-testid="install-review-unverified"]')).toBeNull()
      const source = f.host.querySelector('[data-testid="install-review-source"]')?.textContent
      expect(source).toContain(text(locale, 'review.bundled'))
      expect(source).toContain(
        `${text(locale, 'review.signature')}${text(locale, 'review.signatureBundled')}`,
      )
      // The full sentence sits behind the source row's info and in the technical source record.
      expect(f.host.querySelector('[data-testid="provenance-bundled"]')?.textContent).toBe(
        text(locale, 'provenance.bundled'),
      )
      expect(f.host.textContent).not.toContain(text(locale, 'provenance.unverified'))
      expect(f.host.textContent).not.toContain(text(locale, 'provenance.verified'))
      const gets = f.host.querySelector('[data-testid="install-review-gets"]')?.textContent
      for (const line of [...declaredLines(locale), text(locale, 'capability.ownerApplication')])
        expect(gets).toContain(line)
    } finally {
      await f.close()
    }
  },
)
it('keeps the source warning and grants no app access without the exact bundled fact', async () => {
  const { bundledOrigin: _, ...external } = shipped
  for (const value of [external, { ...shipped, bundledOrigin: {} }]) {
    const f = await renderReview('en', value)
    try {
      const gets = f.host.querySelector('[data-testid="install-review-gets"]')?.textContent
      for (const line of declaredLines('en')) expect(gets).toContain(line)
      expect(gets).not.toContain(text('en', 'capability.ownerApplication'))
      const banner = f.host.querySelector('[data-testid="install-review-unverified"]')?.textContent
      if (value === external) {
        expect(banner).toContain(text('en', 'provenance.unverified'))
        // Unverified warning appears only once in the banner, never duplicated inside technical details.
        expect(f.host.textContent?.split(text('en', 'provenance.unverified')).length).toBe(2)
        // Technical details keep one unified copyable SHA256 fact list without a nested provenance card.
        const technical = f.host.querySelector('[data-testid="install-review-technical"]')
        expect(technical?.querySelectorAll('.confirm-facts-list')).toHaveLength(1)
        expect(technical?.querySelector('.confirm-facts-list pre')?.textContent).toBe(external.integrity)
        expect(technical?.querySelector('.confirm-facts-list button')?.getAttribute('aria-label')).toBe(
          'Copy',
        )
        // Local file source uses accurate local copy rather than community plugin copy.
        expect(f.host.textContent).toContain(text('en', 'capability.local'))
        expect(f.host.textContent).not.toContain(text('en', 'capability.community'))
        expect(f.host.textContent).not.toContain(text('en', 'review.bundled'))
        expect(f.host.querySelector('[data-testid="provenance-bundled"]')).toBeNull()
      } else {
        expect(banner).toBeUndefined()
        expect(f.host.textContent).toContain(text('en', 'capability.builtin'))
        expect(f.host.textContent).not.toContain(text('en', 'capability.community'))
      }
    } finally {
      await f.close()
    }
  }
})
it.each(['en', 'zh-CN'] as const)('summarizes every capability a manifest can declare in %s', (locale) => {
  const schema = JSON.parse(readFileSync('packages/protocol/schema/extension-manifest.json', 'utf8'))
  const samples: Record<string, unknown> = {
    tools: { prefix: 'demo_' },
    'tools.invoke': true,
    hooks: ['context'],
    slots: ['composer.actions'],
    events: true,
    ui: true,
    resources: ['skill'],
    'network.publicRead': true,
    network: ['example.com'],
    exec: ['git'],
    secrets: ['DEMO_TOKEN'],
    credentials: ['demo'],
    filesystem: { read: ['**'], write: ['out/**'] },
    model: true,
    device: true,
    childAgents: true,
    sessionWork: true,
    autoTitle: true,
    wake: true,
    store: true,
    uiData: ['demo.read'],
    artifacts: true,
    subagent: true,
    services: [
      { name: 'demo.status', kind: 'query', scope: 'profile' },
      { name: 'demo.turn', kind: 'query' },
    ],
    projections: [{ name: 'demo.view' }],
    streams: [{ name: 'demo.stream' }],
    managedServices: [{ id: 'demo', scope: 'profile' }],
  }
  expect(Object.keys(samples).sort()).toEqual(Object.keys(schema.$defs.Capabilities.properties).sort())
  const seen = new Set<string>()
  for (const [key, value] of Object.entries(samples)) {
    const lines = capabilityRequests({ [key]: value } as PluginCapabilities, (k) => text(locale, k))
    expect(lines.length, key).toBeGreaterThan(0)
    for (const line of lines) {
      expect(line, key).not.toContain('capability.')
      expect(seen.has(line), line).toBe(false)
      seen.add(line)
    }
  }
  // Technical details print no UI data or stream names, so the summary never shortens those lists.
  const names = ['a.one', 'a.two', 'a.three', 'a.four', 'a.five']
  const full = capabilityRequests(
    { uiData: names, streams: names.map((name) => ({ name })) } as PluginCapabilities,
    (k) => text(locale, k),
  )
  for (const line of full) expect(line).toContain('a.five')
})

it.each(['en', 'zh-CN'] as const)(
  'honestly states trusted code execution for local plugins, deduplicates warnings by code, and never inherits builtin origin on external updates in %s',
  async (locale) => {
    const localMinimal: PackagePreview = {
      ...preview,
      declaredCapabilities: {},
      warnings: [
        { code: 'unverified-provenance', safeMessage: 'Package signature has not been verified.' },
        { code: 'capability-change', safeMessage: 'Adds remote network host' },
      ],
    }
    const f = await renderReview(locale, localMinimal)
    try {
      const fullText = f.host.textContent ?? ''
      // P1-1: honest wording (trusted code + review aid + host-controlled sandbox/network scope).
      expect(fullText).toContain(text(locale, 'capability.local'))
      expect(fullText).not.toContain('runs with its declared permissions')
      expect(fullText).not.toContain('按其声明权限运行')
      // P2-2: English unverified warning and already-rendered warning codes do not duplicate inside technical details.
      expect(fullText).not.toContain('Package signature has not been verified.')
      expect(fullText).not.toContain('Adds remote network host')
      expect(fullText.split(text(locale, 'review.warning.capability-change'))).toHaveLength(2)
      expect(
        f.host
          .querySelector('[data-testid="install-review-technical"] .confirm-facts-list')
          ?.getAttribute('data-flat'),
      ).toBe('true')
    } finally {
      await f.close()
    }

    // P1-2: Built-in current updated to external npm target must NOT label target as builtin.
    const builtinCurrent = {
      id: '@agnes/judgment',
      version: '0.1.0',
      source: { type: 'file', ref: 'file:./bundled-plugins/judgment' },
      integrity: 'sha256-' + '1'.repeat(64),
      trusted: true,
      desired: 'enabled',
      actual: 'running',
      contributions: [],
      blockers: [],
      cleanupPending: false,
      presentation: { origin: 'official', rows: [] },
      bundledOrigin: {},
    } as unknown as PackageInstalledDescriptor
    const externalTarget: PackagePreview = {
      ...preview,
      id: '@agnes/judgment',
      version: '2.0.0',
      source: { type: 'npm', ref: 'npm:@third-party/judgment@2.0.0' },
      provenance: {
        source: { type: 'npm', ref: 'npm:@third-party/judgment@2.0.0' },
        integrity: 'sha256-' + '2'.repeat(64),
        signatureVerified: false,
      },
      warnings: [{ code: 'unverified-provenance', safeMessage: 'Package signature has not been verified.' }],
    }
    const updateView = await renderReview(locale, externalTarget, {
      mode: 'update',
      current: builtinCurrent,
      combined: true,
    })
    try {
      const fullText = updateView.host.textContent ?? ''
      expect(fullText).toContain(text(locale, 'capability.community'))
      expect(fullText).not.toContain(text(locale, 'capability.builtin'))
      expect(updateView.host.querySelector('[data-testid="provenance-bundled"]')).toBeNull()
      expect(fullText).not.toContain('Package signature has not been verified.')
    } finally {
      await updateView.close()
    }
  },
)

it.each(['en', 'zh-CN'] as const)(
  'lists the MCP connections the bundles need with their state, without blocking install (%s)',
  async (locale) => {
    const f = await renderReview(locale, {
      ...preview,
      presentation: {
        rows: [],
        requiredMcp: [
          { id: 'career-map', bundles: ['@fixture/career#workflow'] },
          { id: 'jobs', bundles: ['@fixture/career#workflow'] },
        ],
      },
      mcpRequirements: [
        { id: 'career-map', bundles: ['@fixture/career#workflow'], configured: false },
        { id: 'jobs', bundles: ['@fixture/career#workflow'], configured: true },
      ],
    })
    try {
      const list = f.host.querySelector('[data-testid="plugin-mcp-requirements"]')
      expect(list?.closest('[data-testid="install-review-gets"]')).not.toBeNull()
      expect(list?.querySelector('[data-mcp-id="career-map"]')?.getAttribute('data-configured')).toBe('false')
      expect(list?.querySelector('[data-mcp-id="jobs"]')?.getAttribute('data-configured')).toBe('true')
      expect(f.host.textContent).toContain(locale === 'en' ? 'MCP connections it needs' : '需要的 MCP 连接')
      expect(list?.textContent).toContain(
        locale === 'en'
          ? 'career-map (not configured, not enabled or not trusted)'
          : 'career-map (未配置、未启用或未受信任)',
      )
      expect(f.host.querySelector('[data-testid="plugin-mcp-missing-hint"]')?.textContent).toContain(
        locale === 'en' ? 'Plugins → Connections (MCP)' : '「插件 → 连接（MCP）」',
      )
      const confirm = f.host.querySelector<HTMLButtonElement>('[data-testid="install-review-confirm"]')
      expect(confirm?.disabled).toBe(false)
      expect(f.host.querySelector('[data-testid="install-review-blocked"]')).toBeNull()
    } finally {
      await f.close()
    }
  },
)

it('names required connections without a state when the Host could not read them', async () => {
  const f = await renderReview('en', {
    ...preview,
    presentation: { rows: [], requiredMcp: [{ id: 'career-map', bundles: ['@fixture/career#workflow'] }] },
  })
  try {
    const row = f.host.querySelector('[data-mcp-id="career-map"]')
    expect(row?.getAttribute('data-configured')).toBe('unknown')
    expect(row?.textContent).toBe('career-map')
    expect(f.host.querySelector('[data-testid="plugin-mcp-missing-hint"]')).toBeNull()
  } finally {
    await f.close()
  }
})
