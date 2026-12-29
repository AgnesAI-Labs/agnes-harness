/** @vitest-environment happy-dom */

import type {
  PackageActivationRequest,
  PackageBlocker,
  PackageCatalogDescriptor,
  PackageCatalogPage,
  PackageInstalledDescriptor,
  PackageOperation,
  PackagePreview,
  PackageSource,
} from '@agnes/protocol'
import { vi } from 'vitest'
import type { PluginView } from '../src/pages/plugins/admin-view.js'

function marketButton(host: HTMLElement, selector: string) {
  const button = host.querySelector<HTMLButtonElement>(selector)
  if (!button) throw new Error(`Missing market button ${selector}`)
  return button
}
const channelCatalogEntry = (
  slug: string,
  displayName: string,
  digit: string,
  origin: 'official' | 'third-party' = 'official',
): PackageCatalogDescriptor => ({
  id: `@acme/channel-${slug}`,
  version: '1.0.0',
  integrity: `sha256-${digit.repeat(64)}`,
  source: { type: 'npm', ref: `npm:@acme/channel-${slug}@1.0.0` },
  license: 'Apache-2.0',
  provides: ['channel'],
  contributions: [],
  compatibility: 'supported',
  sourceId: 'official-catalog',
  retrievedAt: '2026-12-03T00:00:00.000Z',
  metadata: {
    displayName,
    summary: `Connect ${displayName} bots`,
    description: `${displayName} channel connector`,
  },
  presentation: { origin, rows: [] },
})

const makePreview = (
  entry: PackageCatalogDescriptor,
  capabilityHash: string,
  network: string,
  blockers: PackageBlocker[] = [],
): PackagePreview => ({
  id: entry.id,
  version: entry.version,
  source: entry.source,
  integrity: entry.integrity,
  license: entry.license,
  provenance: { source: entry.source, integrity: entry.integrity, signatureVerified: true },
  contributions: [],
  capabilityDiff: {
    added: [],
    removed: [],
    runtimeSupportRemoved: [],
    dependenciesAdded: [],
    serviceGrantsAdded: [],
  },
  dependencies: {},
  warnings: [],
  blockers,
  capabilityHash,
  declaredCapabilities: { network: [network], secrets: [`secret://${entry.id}/*`] },
  ...(entry.metadata ? { metadata: entry.metadata } : {}),
  ...(entry.presentation ? { presentation: entry.presentation } : {}),
  provides: ['channel'],
})

const makeCompletedOperation = (
  operationId: string,
  operation: PackageOperation['operation'],
  preview?: PackagePreview,
): PackageOperation => ({
  operationId,
  profile: 'default',
  operation,
  state: 'completed',
  progress: 100,
  startedAt: '2026-12-03T00:00:00.000Z',
  updatedAt: '2026-12-03T00:00:01.000Z',
  ...(preview ? { preview } : {}),
})

type HarnessOptions = {
  catalog?: PackageCatalogDescriptor[]
  installed?: PackageInstalledDescriptor[]
  community?: PackageCatalogPage['communityIndex']
  kind?: '' | 'channel' | 'tool'
  previewsBySourceRef?: Record<string, PackagePreview>
}
function createMarketApi(options: HarnessOptions) {
  const ops = new Map<string, PackageOperation>()
  let seq = 0
  const nextOp = (operation: PackageOperation['operation'], preview?: PackagePreview) => {
    const operationId = `op-${++seq}`
    ops.set(operationId, makeCompletedOperation(operationId, operation, preview))
    return { operationId, state: 'received' as const }
  }
  const api = {
    catalog: vi.fn(async () => ({ items: options.catalog ?? [], nextCursor: null })),
    inspect: vi.fn(async (source: PackageSource) => {
      const preview = options.previewsBySourceRef?.[source.ref]
      if (!preview) throw new Error(`Missing mock preview for ${source.ref}`)
      return nextOp('inspect', preview)
    }),
    install: vi.fn(async (_source: PackageSource, _expectedIntegrity: string) => nextOp('install')),
    update: vi.fn(
      async (
        _id: string,
        _source: PackageSource,
        _expectedIntegrity: string,
        _activation?: PackageActivationRequest,
      ) => nextOp('update'),
    ),
    trust: vi.fn(async (_id: string, _expectedIntegrity: string, _capabilityHash: string) => nextOp('trust')),
    enable: vi.fn(async (_id: string) => nextOp('enable')),
    operation: vi.fn(async (operationId: string) => {
      const op = ops.get(operationId)
      if (!op) throw new Error(`Unknown operation ${operationId}`)
      return op
    }),
  }
  const refresh = vi.fn(async () => undefined)
  const inspectView = vi.fn(async () => undefined)
  return { api, refresh, inspectView }
}
function createMarketHarness(
  options: HarnessOptions,
): ReturnType<typeof createMarketApi> & { view: PluginView } {
  const { api, refresh, inspectView } = createMarketApi(options)
  const view = {
    state: {
      catalog: options.catalog ?? [],
      installed: options.installed ?? [],
      community: options.community,
      communityVersion: options.community ? 3 : undefined,
      communityReadFailed: false,
      inventoryAuthoritative: true,
      loading: false,
      nextCursor: null,
      connection: 'connected',
    },
    api,
    refreshCommunity: vi.fn(async () => undefined),
    refresh,
    tab: 'discover',
    query: '',
    queryRaw: '',
    kind: options.kind ?? '',
    t: (key: string) => key,
    purposeText: (key: string) => key,
    render: vi.fn(),
    can: () => true,
    canEffect: () => true,
    reviewedUpdateActivation: () => undefined,
    inspecting: () => false,
    inspectFailure: () => undefined,
    primaryAction: () => ({ disabled: false, run: () => undefined }),
    loadCatalog: vi.fn(async () => undefined),
    inspect: inspectView,
    selectItem: vi.fn(),
  } as unknown as PluginView
  return { view, api, refresh, inspectView }
}

export { channelCatalogEntry, createMarketHarness, makeCompletedOperation, makePreview, marketButton }
