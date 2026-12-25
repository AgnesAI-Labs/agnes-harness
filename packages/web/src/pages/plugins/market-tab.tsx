import { type PackageCatalogDescriptor, resolvePluginMetadata } from '@agnes/protocol'
import { ADMIN_FEATURES, hasFeature } from '@agnes/web-admin/admin/plugins/types'
import { discoverableAgent } from '@agnes/web-admin/agents'
import {
  ADMIN_LIST_LOCALE_NAMESPACE,
  adminListLocaleCatalog,
  Banner,
  Button,
  canUseVisibleAnimationFrame,
  EmptyState,
  Icon,
  IconButton,
  IconTile,
  MetaText,
  PLUGIN_PRESENTATION_NAMESPACE,
  pluginIconName,
  pluginIconTone,
  pluginPresentationCatalog,
  SettingsState,
  Tag,
  TextSelect,
  useUiText,
} from '@agnes/web-ui'
import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PluginView } from './admin-view.js'
import { ChannelSuiteCard } from './channel-suite-card.js'
import { resolveChannelSuites } from './channel-suite-model.js'
import { resolveCommunityInstallState } from './community-install-state.js'
import {
  CommunityCard,
  CommunityDetails,
  type CommunityRepository,
  communityText,
  useCommunityDiscovery,
} from './community-market.js'
import { useMarketScrollMotion } from './market-scroll-motion.js'
import { matchesPluginFilters, type PluginSource, PluginSourceFilter, PluginToolbar } from './plugins-tab.js'
import { SkillInstallDialog } from './skill-import.js'

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string
const BATCH_SIZE = 6
const SCROLL_BATCH_SIZE = 6
const INITIAL_RAMP_STEP = 1

function MarketCard({
  group,
  view,
  t,
}: {
  group: readonly PackageCatalogDescriptor[]
  view: PluginView
  t: Text
}) {
  const [version, setVersion] = useState<string>()
  const item = group.find((row) => row.version === version) ?? group[0]!
  const alternatives = group.filter(
    (row, index) => group.findIndex((entry) => entry.version === row.version) === index,
  )
  const { t: listText } = useUiText(ADMIN_LIST_LOCALE_NAMESPACE, adminListLocaleCatalog)
  const versionLabel = (value: string) => `${listText('row.version')} ${value}`
  const { t: purposeText, locale } = useUiText(PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog)
  const capabilities = item.metadata
    ? item.provides?.map((kind) => purposeText(`provide.${kind === 'skills' ? 'skill' : kind}`)).join(' · ')
    : undefined
  const purpose = resolvePluginMetadata(item.metadata, locale)
  const name = purpose?.displayName ?? item.id
  const installed = view.state.installed.find((row) => row.id === item.id)
  const action = view.primaryAction(item)
  // The check runs on the card; its result opens as a page, its failure stays under the card.
  const checking = view.inspecting(item.id)
  const failure = view.inspectFailure(item.id)
  const origin =
    item.presentation?.origin ??
    (['file', 'local', 'workspace', 'path'].includes(item.source.type) ? 'local-source' : 'third-party')
  return (
    <article
      className="plugins-page-card"
      data-plugin-id={item.id}
      data-plugin-version={item.version}
      data-testid="market-card"
    >
      <header>
        <IconTile name={pluginIconName(item.id, item.provides)} tone={pluginIconTone(item)} />
        <div>
          <h3>
            <Button
              appearance="ghost"
              className="plugins-page-card-title"
              aria-label={t('market.details', { name })}
              onClick={() => view.selectItem(item)}
            >
              {name}
            </Button>
          </h3>
          <MetaText>{purposeText(`origin.${origin}`)}</MetaText>
        </div>
      </header>
      <p data-testid="plugin-summary">{purpose?.summary ?? t('market.noPurpose')}</p>
      <footer>
        <div className="plugins-page-card-footer-meta">
          {item.compatibility === 'unsupported' ? (
            <Tag tone="bad">{view.t('state.unsupported')}</Tag>
          ) : capabilities ? (
            <MetaText>
              {capabilities}
              {locale.toLowerCase().startsWith('zh') ? '：' : ':'}
            </MetaText>
          ) : null}
          {alternatives.length > 1 ? (
            <TextSelect<string>
              data-testid="plugin-version-picker"
              className="plugins-page-version-chip"
              classNames={{
                root: 'plugins-page-version-control',
                suffix: 'plugins-page-version-suffix',
                popup: { root: 'plugins-page-version-menu', listItem: 'plugins-page-version-option' },
              }}
              menuItemSelectedIcon={<Icon name="check" size={20} className="plugins-page-version-check" />}
              variant="borderless"
              size="small"
              aria-label={listText('row.version')}
              value={item.version}
              options={alternatives.map((entry) => ({
                value: entry.version,
                label: versionLabel(entry.version),
                title: '',
              }))}
              onChange={setVersion}
            />
          ) : (
            <span className="plugins-page-card-version">{versionLabel(item.version)}</span>
          )}
        </div>
        {installed && installed.version === item.version ? (
          <span className="plugins-page-installed-label">{t('market.installed')}</span>
        ) : (
          <Button
            size="small"
            className="plugins-page-install-pill"
            data-testid="market-install"
            loading={checking}
            disabled={action.disabled || checking}
            {...(view.canEffect('packages.install') ? {} : { disabledReason: t('add.forbidden') })}
            onClick={() => void action.run()}
          >
            {checking ? view.t('review.checking') : installed ? t('market.update') : t('market.install')}
          </Button>
        )}
      </footer>
      {failure && !checking && (
        <div className="plugins-page-card-error" role="alert" data-testid="market-install-error">
          <span>
            {view.t('review.check-failed', { reason: failure.message || view.errorMessage(failure) })}
          </span>
          <Button
            appearance="link"
            size="small"
            data-testid="market-install-retry"
            disabled={action.disabled}
            onClick={() => void action.run()}
          >
            {view.t('review.retry')}
          </Button>
        </div>
      )}
    </article>
  )
}

/** Today's plugin catalog; a real marketplace later replaces the data source, not the page. */
export function MarketTab({ view, t }: { view: PluginView; t: Text }) {
  const { locale } = useUiText(PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog)
  const [importSource, setImportSource] = useState<string | null>(null)
  const [source, setSource] = useState<PluginSource | ''>('')
  const { snapshot, failed } = useCommunityDiscovery(view)
  const [selectedId, setSelectedId] = useState<CommunityRepository['id'] | null>(null)
  const [detailMounted, setDetailMounted] = useState(false)
  const selected = snapshot?.items.find((row) => row.id === selectedId) ?? null
  if (selected && !detailMounted) setDetailMounted(true)
  const showRepository = useCallback((row: CommunityRepository, trigger: HTMLElement) => {
    detailTrigger.current = trigger
    setSelectedId(row.id)
  }, [])
  const canFilterUnknown = view.state.communityVersion === 3
  const [filterUnknown, setFilterUnknown] = useState(false)
  const unknown = canFilterUnknown && filterUnknown
  if (!canFilterUnknown && filterUnknown) setFilterUnknown(false)
  const detailTrigger = useRef<HTMLElement | null>(null)
  const tail = useRef<HTMLDivElement>(null)
  const marketSurface = useRef<HTMLSpanElement>(null)
  useMarketScrollMotion(marketSurface)
  const latestView = useRef(view)
  latestView.current = view
  const filters = useRef({ query: '', kind: '' } as Pick<PluginView, 'query' | 'kind'>)
  if (view.tab === 'discover') filters.current = { query: view.query, kind: view.kind }
  const { query, kind } = filters.current
  const listKey = JSON.stringify([source, query, kind, unknown])
  const initialCount = canUseVisibleAnimationFrame() ? 0 : BATCH_SIZE
  const [display, setDisplay] = useState({ key: listKey, count: initialCount, target: BATCH_SIZE })
  const count = display.key === listKey ? display.count : initialCount
  const target = display.key === listKey ? display.target : BATCH_SIZE
  useLayoutEffect(() => {
    // Queue the reset between updates from the old list and the new list's first frame.
    setDisplay((current) =>
      current.key === listKey ? current : { key: listKey, count: initialCount, target: BATCH_SIZE },
    )
  }, [initialCount, listKey])
  const { catalog, installed } = view.state
  const installedById = useMemo(() => new Map(installed.map((item) => [item.id, item])), [installed])
  const communityCompatibilityKnown =
    !view.state.communityReadFailed &&
    view.state.connection !== 'offline' &&
    view.state.connection !== 'forbidden'
  const groups = useMemo(() => {
    const grouped = new Map<string, PackageCatalogDescriptor[]>()
    if (!unknown)
      for (const row of catalog) {
        if (
          row.metadata?.exampleOf ||
          !discoverableAgent(row, installed) ||
          !matchesPluginFilters(row, source, kind)
        )
          continue
        const versions = grouped.get(row.id)
        if (versions) versions.push(row)
        else grouped.set(row.id, [row])
      }
    return [...grouped.values()]
  }, [catalog, installed, source, kind, unknown])
  const community = useMemo(() => {
    const keyword = query.toLowerCase()
    return !source || source === 'community'
      ? (snapshot?.items ?? []).filter((row) => {
          const version = row.versions?.[0]
          const provides = version && 'compatibility' in version ? version.provides : undefined
          if (unknown ? provides !== undefined : kind && !provides?.includes(kind)) return false
          return `${row.name ?? ''} ${communityText(row.title, locale)} ${communityText(row.summary, locale)} ${row.fullName} ${row.description} ${row.author ?? ''}`
            .toLowerCase()
            .includes(keyword)
        })
      : []
  }, [snapshot?.items, source, query, kind, unknown, locale])
  const communityInstallStates = useMemo(
    () =>
      new Map(
        community.map((row) => [
          row.id,
          resolveCommunityInstallState(row, installedById.get(String(row.id)), {
            compatibilityKnown: communityCompatibilityKnown,
          }),
        ]),
      ),
    [community, installedById, communityCompatibilityKnown],
  )
  const entries = useMemo(
    () => [
      ...groups.map((group) => ({ kind: 'package' as const, group })),
      ...community.map((row) => ({ kind: 'community' as const, row })),
    ],
    [groups, community],
  )
  const showChannelSuites = !unknown && (!kind || kind === 'channel')
  const channelSuites = showChannelSuites
    ? resolveChannelSuites({
        groups,
        community,
        installed: view.state.installed,
        collections: [...(view.state.catalogCollections ?? []), ...(snapshot?.collections ?? [])],
        locale,
      })
    : []
  const closeDetail = () => {
    setSelectedId(null)
    requestAnimationFrame(() => {
      if (detailTrigger.current?.isConnected) detailTrigger.current.focus()
    })
  }
  // The controller keeps one list; until it has switched to the catalog there is nothing to show.
  const moreEntries = count < entries.length
  const { loading, error, nextCursor } = view.state
  const cursor = nextCursor && !loading && !error && view.can('packages.read') ? nextCursor : null
  const hasMore = moreEntries || !!cursor
  const rampPending = count < Math.min(target, entries.length)
  useEffect(() => {
    if (!rampPending) return
    const nextCount = canUseVisibleAnimationFrame() ? Math.min(target, count + INITIAL_RAMP_STEP) : target
    if (!canUseVisibleAnimationFrame()) {
      setDisplay((current) => (current.key === listKey ? { ...current, count: nextCount } : current))
      return
    }
    const frame = requestAnimationFrame(() => {
      setDisplay((current) => (current.key === listKey ? { ...current, count: nextCount } : current))
    })
    return () => cancelAnimationFrame(frame)
  }, [count, listKey, rampPending, target])
  useEffect(() => {
    const targetNode = tail.current
    if (rampPending || !hasMore || !targetNode || typeof IntersectionObserver !== 'function') return
    let active = true
    // Rearm after each batch or cursor change so a short page can fill the pane.
    const onApproach: IntersectionObserverCallback = (entries) => {
      const view = latestView.current
      if (
        !active ||
        targetNode.closest('[hidden]') ||
        view.tab !== 'discover' ||
        !entries.some((entry) => entry.isIntersecting)
      )
        return
      if (!moreEntries) {
        // The live controller can start a read before its new state reaches this effect.
        const { loading, error, nextCursor } = view.state
        if (!cursor || loading || error || nextCursor !== cursor) return
      }
      active = false
      const nextTarget = target + SCROLL_BATCH_SIZE
      const nextCount = canUseVisibleAnimationFrame()
        ? Math.min(nextTarget, count + INITIAL_RAMP_STEP)
        : nextTarget
      startTransition(() => {
        setDisplay((current) =>
          current.key === listKey ? { ...current, count: nextCount, target: nextTarget } : current,
        )
      })
      if (!moreEntries && cursor) void view.loadCatalog(cursor)
    }
    const observer = new IntersectionObserver(onApproach, {
      root: targetNode.closest('#home-page'),
      rootMargin: '0px 0px 240px',
    })
    // Let the first visible rows paint before filling below the viewport.
    const frame = requestAnimationFrame(() => observer.observe(targetNode))
    return () => {
      active = false
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [count, cursor, hasMore, listKey, moreEntries, rampPending, target])
  const canRefreshCommunity =
    hasFeature(view.state.context, ADMIN_FEATURES.communityRefresh) &&
    view.can('packages.read') &&
    snapshot?.state !== 'disabled'
  const communityRefresh = view.state.communityRefresh
  const refreshingCommunity = communityRefresh?.kind === 'refreshing' || snapshot?.state === 'syncing'
  return (
    <>
      <span ref={marketSurface} hidden aria-hidden="true" />
      <PluginToolbar
        view={view}
        t={t}
        searchId="market-plugin-search"
        onQuery={() => void view.loadCatalog()}
        leading={<PluginSourceFilter value={source} onChange={setSource} t={t} />}
        trailing={
          canRefreshCommunity ? (
            <IconButton
              name="refresh-cw"
              iconSize={16}
              className="plugin-market-refresh"
              label={t('refresh')}
              data-testid="market-refresh"
              disabled={refreshingCommunity}
              onClick={() => void view.refreshCommunityIndex()}
            />
          ) : undefined
        }
        unknownKind={
          canFilterUnknown
            ? { label: t('community.typeUnknown'), selected: unknown, setSelected: setFilterUnknown }
            : undefined
        }
      />
      {communityRefresh?.kind === 'failed' && (
        <Banner tone="error" data-testid="market-refresh-error">
          {communityRefresh.error === 'request-failed'
            ? t('community.loadFailed')
            : t(`community.error.${communityRefresh.error}`)}{' '}
          <Button
            appearance="link"
            size="small"
            data-testid="market-refresh-retry"
            disabled={refreshingCommunity}
            onClick={() => void view.refreshCommunityIndex()}
          >
            {t('skill.market.retry')}
          </Button>
        </Banner>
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
      {(view.state.loading && !entries.length) ||
      (source === 'community' &&
        !entries.length &&
        !snapshot?.lastSuccessAt &&
        (snapshot?.state === 'pending' || snapshot?.state === 'syncing')) ? (
        <SettingsState tone="loading">{t('market.loading')}</SettingsState>
      ) : !entries.length ? (
        <EmptyState
          className="plugin-empty"
          icon={<Icon name="puzzle" size={48} />}
          title={query || kind || unknown || source ? t('market.none') : t('market.empty')}
          description={t(
            source === 'community' && (failed || snapshot?.error)
              ? 'community.loadFailed'
              : 'market.emptyHelp',
          )}
        />
      ) : (
        <>
          {channelSuites.map((suite) => (
            <ChannelSuiteCard key={suite.id} suite={suite} view={view} t={t} />
          ))}
          <div className="plugins-page-gallery" data-testid="market-list">
            {entries
              .slice(0, count)
              .map((entry) =>
                entry.kind === 'package' ? (
                  <MarketCard key={`package:${entry.group[0]!.id}`} group={entry.group} view={view} t={t} />
                ) : (
                  <CommunityCard
                    key={`community:${entry.row.id}`}
                    row={entry.row}
                    t={t}
                    onView={showRepository}
                    installState={communityInstallStates.get(entry.row.id)}
                  />
                ),
              )}
          </div>
        </>
      )}
      {hasMore && <div ref={tail} className="plugins-page-gallery-tail" aria-hidden="true" />}
      {detailMounted && (
        <CommunityDetails
          row={selected}
          view={view}
          t={t}
          installState={
            selected
              ? (communityInstallStates.get(selected.id) ??
                resolveCommunityInstallState(selected, installedById.get(String(selected.id)), {
                  compatibilityKnown: communityCompatibilityKnown,
                }))
              : undefined
          }
          onClose={closeDetail}
          onSkillImport={(url) => {
            setSelectedId(null)
            setImportSource(`git:${url}.git`)
          }}
        />
      )}
    </>
  )
}
