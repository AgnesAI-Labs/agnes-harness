import { type PackageCatalogDescriptor, resolvePluginMetadata } from '@agnes/protocol'
import type { McpMarketEntry, McpServerDescriptor } from '@agnes/resource-control-web/types'
import { discoverableAgent } from '@agnes/web-admin/agents'
import {
  Badge,
  Banner,
  Button,
  CatalogCard,
  CatalogIcon,
  EmptyState,
  Icon,
  PLUGIN_PRESENTATION_NAMESPACE,
  pluginPresentationCatalog,
  SettingsState,
  Tag,
  usePushStack,
  useUiText,
} from '@agnes/web-ui'
import { useCallback, useMemo, useRef, useState } from 'react'
import type { PluginView } from './admin-view.js'
import {
  AGH_NATIVE_CATEGORY,
  type CatalogCategory,
  CatalogSections,
  catalogCategories,
  groupCatalog,
} from './catalog-sections.js'
import {
  CommunityDetails,
  type CommunityRepository,
  communityText,
  useCommunityDiscovery,
} from './community-market.js'
import { PLUGIN_RECOMMENDATIONS, pickRecommendedItems } from './market-recommendations.js'
import {
  mcpCategoryLabelOf,
  mcpDescriptionOf,
  mcpEntryUnsupported,
  mcpMarketMatches,
} from './mcp-market-logic.js'
import { type RecommendationCardView, RecommendationRow } from './recommendation-cards.js'
import { pluginPageId } from './route.js'
import { SkillInstallDialog } from './skill-import.js'
import type { useMcpMarket } from './use-mcp-market.js'

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string

export type MarketSourceFilter = 'all' | 'mcp' | 'community'

type UnifiedMarketRow =
  | Readonly<{ kind: 'mcp'; entry: McpMarketEntry; category: string; categoryLabel: string }>
  | Readonly<{
      kind: 'package'
      group: readonly PackageCatalogDescriptor[]
      category: string
      categoryLabel: string
    }>
  | Readonly<{ kind: 'community'; row: CommunityRepository; category: string; categoryLabel: string }>

export function usePluginMarketRows({
  view,
  mcp,
  query,
  source,
  locale,
  t,
}: {
  view: PluginView
  mcp: ReturnType<typeof useMcpMarket>
  query: string
  source: MarketSourceFilter
  locale: 'en' | 'zh-CN'
  t: Text
}) {
  const { snapshot } = useCommunityDiscovery(view)
  const term = query.trim().toLowerCase()
  const aghLabel = t('market.categoryAghNative')

  const mcpRows = useMemo<readonly UnifiedMarketRow[]>(() => {
    if (source === 'community') return []
    return mcp.state.entries
      .filter((entry) => mcpMarketMatches(entry, term))
      .sort((a, b) => a.name.localeCompare(b.name, locale))
      .map((entry) => ({
        kind: 'mcp' as const,
        entry,
        category: entry.category ?? '',
        categoryLabel: mcpCategoryLabelOf(entry, locale),
      }))
  }, [mcp.state.entries, source, term, locale])

  const packageRows = useMemo<readonly UnifiedMarketRow[]>(() => {
    if (source === 'mcp') return []
    const grouped = new Map<string, PackageCatalogDescriptor[]>()
    for (const item of view.state.catalog ?? []) {
      if (item.metadata?.exampleOf || !discoverableAgent(item, view.state.installed ?? [])) continue
      const purpose = resolvePluginMetadata(item.metadata, locale)
      if (
        term &&
        !`${purpose?.displayName ?? item.id} ${purpose?.summary ?? ''} ${item.id}`
          .toLowerCase()
          .includes(term)
      )
        continue
      grouped.set(item.id, [...(grouped.get(item.id) ?? []), item])
    }
    return [...grouped.values()].map((group) => ({
      kind: 'package' as const,
      group,
      category: AGH_NATIVE_CATEGORY,
      categoryLabel: aghLabel,
    }))
  }, [view.state.catalog, view.state.installed, source, term, locale, aghLabel])

  const communityRows = useMemo<readonly UnifiedMarketRow[]>(() => {
    if (source === 'mcp') return []
    return (snapshot?.items ?? [])
      .filter((row) =>
        `${row.name ?? ''} ${communityText(row.title, locale)} ${communityText(row.summary, locale)} ${row.fullName} ${row.description} ${row.author ?? ''}`
          .toLowerCase()
          .includes(term),
      )
      .map((row) => ({
        kind: 'community' as const,
        row,
        category: AGH_NATIVE_CATEGORY,
        categoryLabel: aghLabel,
      }))
  }, [snapshot?.items, source, term, locale, aghLabel])

  const rows = useMemo<readonly UnifiedMarketRow[]>(
    () => [...mcpRows, ...packageRows, ...communityRows],
    [mcpRows, packageRows, communityRows],
  )

  return { rows, snapshot }
}

export function PluginMarketView({
  view,
  mcp,
  query,
  source,
  t,
}: {
  view: PluginView
  mcp: ReturnType<typeof useMcpMarket>
  query: string
  source: MarketSourceFilter
  t: Text
}) {
  const { locale } = useUiText(PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog)
  const pages = usePushStack()
  const [selectedCommunityId, setSelectedCommunityId] = useState<CommunityRepository['id'] | null>(null)
  const [importSource, setImportSource] = useState<string | null>(null)
  const detailTrigger = useRef<HTMLElement | null>(null)

  const { rows, snapshot } = usePluginMarketRows({ view, mcp, query, source, locale, t })
  const selectedCommunity = snapshot?.items.find((item) => item.id === selectedCommunityId) ?? null
  const serverById = useMemo(
    () => new Map<string, McpServerDescriptor>(mcp.state.servers.map((server) => [server.serverId, server])),
    [mcp.state.servers],
  )

  const categories = useMemo<readonly CatalogCategory[]>(
    () =>
      catalogCategories(
        rows,
        (row) => row.category || undefined,
        (row, id) => row.categoryLabel || id,
      ),
    [rows],
  )
  const groups = useMemo(
    () => groupCatalog(rows, categories, (row) => row.category || undefined, t('market.categoryOther')),
    [rows, categories, t],
  )

  const openMcp = useCallback(
    (entry: McpMarketEntry) => pages.open(pluginPageId({ kind: 'mcp-market', id: entry.id })),
    [pages],
  )

  const recommendations = useMemo<readonly RecommendationCardView[]>(() => {
    if (query.trim() || source === 'community') return []
    const sorted = [...mcp.state.entries].sort((a, b) => a.name.localeCompare(b.name, locale))
    return PLUGIN_RECOMMENDATIONS.flatMap((card) => {
      const picked = pickRecommendedItems(sorted, card.categoryId, card.id)
      if (picked.length === 0) return []
      return [
        {
          card,
          items: picked.map((entry) => {
            const installed = serverById.has(entry.id)
            const busy = mcp.state.busyId === entry.id
            return {
              id: entry.id,
              name: entry.name,
              icon: <CatalogIcon id={entry.id} category="mcp" marketCategory={entry.category} size={16} />,
              onOpen: () => openMcp(entry),
              action: installed ? (
                <Badge tone="off">{t('market.installed')}</Badge>
              ) : (
                <Button
                  size="small"
                  loading={busy}
                  disabled={busy || entry.showInstallLink === false || mcpEntryUnsupported(entry)}
                  onClick={() => openMcp(entry)}
                >
                  {busy ? t('market.installing') : t('market.install')}
                </Button>
              ),
            }
          }),
        },
      ]
    })
  }, [query, source, mcp.state.entries, mcp.state.busyId, locale, serverById, t, openMcp])

  const renderRow = (row: UnifiedMarketRow) => {
    if (row.kind === 'mcp') {
      const { entry } = row
      const server = serverById.get(entry.id)
      const busy = mcp.state.busyId === entry.id
      const unsupported = mcpEntryUnsupported(entry)
      const manualOnly = entry.showInstallLink === false
      return (
        <CatalogCard
          key={`mcp:${entry.id}`}
          testId="mcp-market-card"
          pluginId={entry.id}
          icon={<CatalogIcon id={entry.id} category="mcp" marketCategory={entry.category} />}
          title={entry.name}
          titleLabel={t('market.details', { name: entry.name })}
          description={mcpDescriptionOf(entry, locale)}
          onOpen={() => openMcp(entry)}
          actions={
            server ? (
              <Badge tone="off">{t('market.installed')}</Badge>
            ) : busy ? (
              <Button size="small" loading disabled>
                {t('market.installing')}
              </Button>
            ) : manualOnly ? (
              <Badge tone="off">{t('mcp.market.manualSetup')}</Badge>
            ) : (
              <Button
                size="small"
                data-testid="mcp-market-install"
                disabled={unsupported}
                {...(unsupported ? { disabledReason: t('mcp.market.unsupported') } : {})}
                onClick={() => openMcp(entry)}
              >
                {t('market.install')}
              </Button>
            )
          }
        />
      )
    }
    if (row.kind === 'package') {
      const item = row.group[0]
      if (!item) return null
      const purpose = resolvePluginMetadata(item.metadata, locale)
      const name = purpose?.displayName ?? item.id
      const installed = view.state.installed.find((entry) => entry.id === item.id)
      const action = view.primaryAction(item)
      const checking = view.inspecting(item.id)
      return (
        <CatalogCard
          key={`pkg:${item.id}`}
          testId="market-card"
          pluginId={item.id}
          icon={<CatalogIcon id={item.id} category="plugin" marketCategory={AGH_NATIVE_CATEGORY} />}
          title={name}
          titleLabel={t('market.details', { name })}
          badge={<Tag tone="info">{t('market.tagAgh')}</Tag>}
          description={purpose?.summary ?? t('market.noPurpose')}
          onOpen={() => view.selectItem(item)}
          actions={
            installed && installed.version === item.version ? (
              <Badge tone="ok">{t('market.installed')}</Badge>
            ) : (
              <Button
                size="small"
                data-testid="market-install"
                loading={checking}
                disabled={action.disabled || checking}
                onClick={() => void action.run()}
              >
                {checking ? view.t('review.checking') : installed ? t('market.update') : t('market.install')}
              </Button>
            )
          }
        />
      )
    }
    const { row: community } = row
    const name = communityText(community.title, locale) || community.name || community.fullName
    return (
      <CatalogCard
        key={`community:${community.id}`}
        testId="community-card"
        icon={
          <CatalogIcon id={String(community.id)} category="plugin" marketCategory={AGH_NATIVE_CATEGORY} />
        }
        title={name}
        badge={<Tag tone="info">{t('market.tagAgh')}</Tag>}
        description={
          communityText(community.summary, locale) || community.description || t('community.noDescription')
        }
        onOpen={() => setSelectedCommunityId(community.id)}
        actions={
          <Button
            size="small"
            data-testid="community-view"
            onClick={(event) => {
              detailTrigger.current = event.currentTarget
              setSelectedCommunityId(community.id)
            }}
          >
            {t('community.view')}
          </Button>
        }
      />
    )
  }

  return (
    <>
      {mcp.state.marketStatus === 'failed' && (
        <Banner tone="error" data-testid="mcp-market-error">
          {t('mcp.market.unavailable')}{' '}
          <Button appearance="link" size="small" onClick={() => void mcp.load(true)}>
            {t('mcp.market.retry')}
          </Button>
        </Banner>
      )}
      <RecommendationRow cards={recommendations} t={t} />
      {mcp.state.loading && rows.length === 0 ? (
        <SettingsState tone="loading">{t('market.loading')}</SettingsState>
      ) : rows.length === 0 ? (
        <EmptyState
          className="plugin-empty"
          icon={<Icon name="puzzle" size={48} />}
          title={query.trim() || source !== 'all' ? t('market.none') : t('market.empty')}
          description={t('market.emptyHelp')}
        />
      ) : (
        <CatalogSections
          categories={categories}
          groups={groups}
          renderItem={renderRow}
          allLabel={t('market.categoryAll')}
          ariaLabel={t('market.categoriesAria')}
          foldLabels={{
            showAll: (count) => t('market.showAll', { count }),
            showLess: t('market.showLess'),
          }}
          testId="plugin-market-sections"
        />
      )}
      {importSource !== null && (
        <SkillInstallDialog
          key={importSource}
          view={view}
          initialSource={importSource}
          t={t}
          onClose={() => {
            setImportSource(null)
            requestAnimationFrame(() => detailTrigger.current?.focus())
          }}
        />
      )}
      <CommunityDetails
        row={selectedCommunity}
        view={view}
        t={t}
        onClose={() => {
          setSelectedCommunityId(null)
          requestAnimationFrame(() => detailTrigger.current?.focus())
        }}
        onSkillImport={(url) => {
          setSelectedCommunityId(null)
          setImportSource(`git:${url}.git`)
        }}
      />
    </>
  )
}
