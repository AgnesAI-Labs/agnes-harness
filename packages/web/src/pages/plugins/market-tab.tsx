import { ADMIN_FEATURES, hasFeature } from '@agnes/web-admin/admin/plugins/types'
import {
  Banner,
  Button,
  EmptyState,
  Icon,
  IconButton,
  PLUGIN_PRESENTATION_NAMESPACE,
  PushPage,
  pluginPresentationCatalog,
  SettingsState,
  usePushStack,
  useUiText,
} from '@agnes/web-ui'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PluginView } from './admin-view.js'
import { ChannelSuiteCard } from './channel-suite-card.js'
import { resolveChannelSuites } from './channel-suite-model.js'
import {
  CommunityCard,
  CommunityDetails,
  type CommunityRepository,
  useCommunityDiscovery,
} from './community-market.js'
import { CatalogCard, CatalogOverview, type CatalogProps } from './market-catalog.js'
import { MarketGallery } from './market-gallery.js'
import { catalogGroups, communityRows, marketEntries, marketResults, repositoryKey } from './market-list.js'
import { useMarketPagination } from './market-pagination.js'
import { marketStorageKey, type PinControl, useMarketPins } from './market-pins.js'
import { MarketShowcases } from './market-screenshot.js'
import { useMarketScrollMotion } from './market-scroll-motion.js'
import { type PluginSource, PluginSourceFilter, PluginToolbar } from './plugins-tab.js'
import { pluginPage, pluginPageId } from './route.js'
import { SkillInstallDialog } from './skill-import.js'

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string
type MarketProps = { view: PluginView; t: Text }

export function MarketTab(props: MarketProps) {
  const { context, connection } = props.view.state
  // The first resolved scope remounts the browser. Don't offer a menu that disappears on its first click.
  if (!context && connection === 'loading')
    return <SettingsState tone="loading">{props.t('market.loading')}</SettingsState>
  const storageKey = marketStorageKey(context)
  return <MarketBrowser key={storageKey} storageKey={storageKey} {...props} />
}

function MarketBrowser({ view, t, storageKey }: MarketProps & { storageKey: string | undefined }) {
  const { locale } = useUiText(PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog)
  const [importSource, setImportSource] = useState<string | null>(null)
  const [source, setSource] = useState<PluginSource | ''>('')
  const { snapshot, failed } = useCommunityDiscovery(view)
  const [attempt, setAttempt] = useState(0)
  const refreshMarket = () => {
    setAttempt((current) => current + 1)
    void view.refreshCommunityIndex()
  }
  const showcases = useMemo(
    () => ({
      byId: new Map(snapshot?.showcases?.map((row) => [`community:${row.id}`, row])),
      attempt,
    }),
    [snapshot?.showcases, attempt],
  )
  const pages = usePushStack()
  const segment = pages.stack.find((id) => pluginPage(id)?.kind === 'market-overview')
  const overview = segment && pluginPage(segment)
  const [communityKey, setSelectedKey] = useState<string>()
  const selectedKey = overview && overview.kind === 'market-overview' ? overview.id : communityKey
  const [detailMounted, setDetailMounted] = useState(false)
  const detailTrigger = useRef<HTMLElement | null>(null)
  const showRepository = useCallback((row: CommunityRepository, trigger: HTMLElement) => {
    detailTrigger.current = trigger
    setDetailMounted(true)
    setSelectedKey(repositoryKey(row))
  }, [])
  const canFilterUnknown = view.state.communityVersion === 3 || view.state.communityVersion === 4
  const [filterUnknown, setFilterUnknown] = useState(false)
  const unknown = canFilterUnknown && filterUnknown
  useEffect(() => {
    if (!canFilterUnknown) setFilterUnknown(false)
  }, [canFilterUnknown])
  const marketSurface = useRef<HTMLSpanElement>(null)
  useMarketScrollMotion(marketSurface)
  const filters = useRef({ query: '', kind: '' } as Pick<PluginView, 'query' | 'kind'>)
  if (view.tab === 'discover') filters.current = { query: view.query, kind: view.kind }
  const { query, kind } = filters.current
  const [updatesOnly, setUpdatesOnly] = useState(false)
  const [comparingInstalled, setComparingInstalled] = useState(false)
  const [versions, setVersions] = useState(
    new Map<string, { version: string; installed: string | undefined }>(),
  )
  const [checks, setChecks] = useState(new Map<string, string>())
  const recordCheck = (key: string, target: string) =>
    setChecks((previous) => new Map(previous).set(key, target))
  const filtered = !!(source || query.trim() || kind || unknown || updatesOnly)
  const [favoritesOnly, setFavoritesOnly] = useState(false)
  const listKey = JSON.stringify([source, query, kind, unknown, updatesOnly, favoritesOnly])
  const favorites = useMarketPins(storageKey, t)
  const { catalog, installed } = view.state
  const installedById = useMemo(() => new Map(installed.map((item) => [item.id, item])), [installed])
  const communityCompatibilityKnown =
    !view.state.communityReadFailed &&
    view.state.connection !== 'offline' &&
    view.state.connection !== 'forbidden'
  const groups = useMemo(
    () => catalogGroups({ catalog, installed, source, kind, unknown }),
    [catalog, installed, source, kind, unknown],
  )
  const community = useMemo(
    () => communityRows({ items: snapshot?.items, source, query, kind, unknown }),
    [snapshot?.items, source, query, kind, unknown],
  )
  const { entries, communityInstallStates } = useMemo(
    () =>
      marketEntries(groups, community, installedById, communityCompatibilityKnown, filtered, query, locale),
    [groups, community, installedById, communityCompatibilityKnown, filtered, query, locale],
  )
  const featured = useMemo(() => {
    if (filtered || favoritesOnly || !snapshot?.featured?.length) return new Set<string>()
    // Host picks use the same source-qualified identity as bookmarks. Bare IDs only select indexed cards.
    return new Set(snapshot.featured.map((id) => (id.startsWith('official:') ? id : `community:${id}`)))
  }, [filtered, favoritesOnly, snapshot?.featured])
  const { remaining, favoriteCount, discoverCount, updateCount } = useMemo(
    () => marketResults(entries, favorites.pins, favoritesOnly, updatesOnly, featured),
    [entries, favorites.pins, favoritesOnly, updatesOnly, featured],
  )
  const { count, tail, hasMore } = useMarketPagination(view, listKey, remaining.length)
  const communityPending =
    !snapshot?.lastSuccessAt && (snapshot?.state === 'pending' || snapshot?.state === 'syncing')
  const unavailable =
    (!source || source === 'community') && (failed || !!snapshot?.error || snapshot?.state === 'failed')
  // A successful catalog read alone cannot verify the installed versions.
  const inventoryMissing = view.state.inventoryAuthoritative === false
  const inventoryFailed = inventoryMissing && view.state.connection !== 'forbidden'
  const catalogFailed =
    !view.state.loading && (inventoryFailed || (view.state.connection === 'offline' && !!view.state.error))
  // Removing the last local bookmark is conclusive even while inventory or the index is offline.
  const emptyFavorites = favoritesOnly && !filtered && favorites.pins.length === 0
  const emptyBlocked = !emptyFavorites && (catalogFailed || (inventoryMissing && !view.state.loading))
  const emptyPending =
    !emptyFavorites &&
    (view.state.loading || hasMore || ((!source || source === 'community') && communityPending))
  const complete =
    !inventoryMissing &&
    !catalogFailed &&
    !unavailable &&
    !view.state.nextCursor &&
    !view.state.loading &&
    !view.state.error &&
    !((!source || source === 'community') && communityPending)
  const showChannelSuites = !favoritesOnly && !updatesOnly && !unknown && (!kind || kind === 'channel')
  const channelSuites = showChannelSuites
    ? resolveChannelSuites({
        groups,
        community,
        installed: view.state.installed,
        collections: [...(view.state.catalogCollections ?? []), ...(snapshot?.collections ?? [])],
        locale,
      })
    : []
  const candidate = selectedKey && view.tab === 'discover' ? entries.get(selectedKey) : undefined
  const selected = updatesOnly && !candidate?.upgrade ? undefined : candidate
  useEffect(() => {
    if (communityKey && !selected) setSelectedKey(undefined)
  }, [communityKey, selected])
  const closeDetail = () => {
    setSelectedKey(undefined)
    const trigger = detailTrigger.current
    requestAnimationFrame(() => {
      if (
        !trigger ||
        trigger !== detailTrigger.current ||
        marketSurface.current?.parentElement?.closest('[hidden]')
      )
        return
      if (trigger.isConnected) trigger.focus()
      else if (selectedKey) favorites.focusPin(selectedKey)
    })
  }
  const detailPin = selected && {
    id: selected.key,
    pinned: favorites.pins.includes(selected.key),
    toggle: favorites.toggleInDetail,
  }
  const renderCatalog = (
    entry: Extract<(typeof remaining)[number], { group: unknown }>,
    pin: PinControl,
    details = false,
  ) => {
    const offers = updatesOnly ? entry.upgrades : entry.group
    const candidates =
      updatesOnly && details
        ? entry.group.filter((row) => row.version === entry.installedVersion || offers.includes(row))
        : offers
    const choice = versions.get(entry.key)
    // A selection made before installing/updating cannot override the new inventory.
    const preferred = choice?.installed === entry.installedVersion ? choice?.version : undefined
    const offered =
      preferred && offers.some((row) => row.version === preferred)
        ? preferred
        : (entry.upgrade ?? entry.installedVersion)
    const props: CatalogProps = {
      group: candidates,
      featured: featured.has(entry.key),
      checked: checks.get(entry.group[0]!.id),
      onCheck: recordCheck,
      pin,
      version: details && updatesOnly && comparingInstalled ? entry.installedVersion : offered,
      setVersion: (version) => {
        // Only the installed version is a preview. Keep the chosen update on the card for retries.
        if (details && updatesOnly) {
          setComparingInstalled(version === entry.installedVersion)
          if (version === entry.installedVersion) return
        }
        setVersions((prev) => new Map(prev).set(entry.key, { version, installed: entry.installedVersion }))
      },
      view,
      t,
    }
    if (details && segment)
      return (
        <CatalogOverview
          key={entry.key}
          {...props}
          segment={segment}
          back={pages.back}
          finish={pages.finish}
        />
      )
    return (
      <CatalogCard
        key={entry.key}
        {...props}
        onView={() => {
          setComparingInstalled(false)
          pages.open(pluginPageId({ kind: 'market-overview', id: entry.key }))
        }}
      />
    )
  }
  const card = (entry: (typeof remaining)[number]) => {
    const pin = { id: entry.key, pinned: favorites.pins.includes(entry.key), toggle: favorites.toggle }
    return 'group' in entry ? (
      renderCatalog(entry, pin)
    ) : (
      <CommunityCard
        key={entry.key}
        row={entry.row}
        featured={featured.has(entry.key)}
        view={view}
        checked={checks.get(entry.key)}
        {...pin}
        t={t}
        onView={showRepository}
        compatibilityKnown={communityCompatibilityKnown}
        installState={communityInstallStates.get(entry.row.id)}
      />
    )
  }
  const resetFilters = filtered && (
    <Button
      className="plugins-page-install-pill"
      size="small"
      data-testid="market-clear"
      onClick={() => {
        setSource('')
        setFilterUnknown(false)
        setUpdatesOnly(false)
        view.kind = ''
        view.queryRaw = ''
        view.query = ''
        if (query) void view.loadCatalog()
        else view.render()
        document.getElementById('market-plugin-search')?.focus()
      }}
    >
      {t('market.clearFilters')}
    </Button>
  )
  const canRefreshCommunity =
    hasFeature(view.state.context, ADMIN_FEATURES.communityRefresh) &&
    view.can('packages.read') &&
    snapshot?.state !== 'disabled'
  const communityRefresh = view.state.communityRefresh
  const refreshingCommunity = communityRefresh?.kind === 'refreshing' || snapshot?.state === 'syncing'
  return (
    <MarketShowcases.Provider value={showcases}>
      <span ref={marketSurface} hidden aria-hidden="true" />
      <PluginToolbar
        view={view}
        t={t}
        searchId="market-plugin-search"
        kindLabels={{ all: t('market.type.all'), filter: t('market.type') }}
        placeholder={t('market.search')}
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
              onClick={refreshMarket}
            />
          ) : undefined
        }
        unknownKind={
          canFilterUnknown
            ? { label: t('community.typeUnknown'), selected: unknown, setSelected: setFilterUnknown }
            : undefined
        }
      />
      {canRefreshCommunity && communityRefresh?.kind === 'failed' && (
        <Banner tone="error" data-testid="market-refresh-error">
          {communityRefresh.error === 'request-failed'
            ? t('community.loadFailed')
            : t(`community.error.${communityRefresh.error}`)}{' '}
          <Button
            appearance="link"
            size="small"
            data-testid="market-refresh-retry"
            disabled={refreshingCommunity}
            onClick={refreshMarket}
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
      <div className="market-results" ref={favorites.results}>
        {favorites.feedback}
        {catalogFailed && (
          <Banner tone="error">
            {t(inventoryFailed ? 'market.inventoryFailed' : 'market.catalogFailed')}{' '}
            <Button
              appearance="link"
              size="small"
              data-testid="market-catalog-retry"
              onClick={() => void (inventoryFailed ? view.refresh() : view.loadCatalog())}
            >
              {t('skill.market.retry')}
            </Button>
          </Banner>
        )}
        {unavailable && remaining.length > 0 && <Banner tone="error">{t('community.loadFailed')}</Banner>}
        <section className="market-section">
          <header className="market-section-heading">
            <fieldset className="market-views" aria-label={t('market.views')}>
              <Button
                appearance="ghost"
                size="small"
                data-testid="market-discover"
                aria-pressed={!favoritesOnly}
                onClick={() => setFavoritesOnly(false)}
              >
                {t('market.discover')}
                {complete && <span>({discoverCount})</span>}
              </Button>
              <Button
                appearance="ghost"
                size="small"
                data-testid="market-favorites"
                aria-pressed={favoritesOnly}
                onClick={() => setFavoritesOnly(true)}
              >
                {t('market.favorites')}
                <span>({favoriteCount})</span>
              </Button>
            </fieldset>
            <Button
              className="market-updates"
              data-testid="market-updates"
              appearance="ghost"
              size="small"
              aria-pressed={updatesOnly}
              onClick={() => setUpdatesOnly(!updatesOnly)}
            >
              <Icon name={updatesOnly ? 'check' : 'arrow-up'} size={16} />
              {t('market.updatesOnly')}
              {complete && ` · ${updateCount}`}
            </Button>
          </header>
          {channelSuites.map((suite) => (
            <ChannelSuiteCard key={suite.id} suite={suite} view={view} t={t} />
          ))}
          {remaining.length ? (
            <MarketGallery>{remaining.slice(0, count).map(card)}</MarketGallery>
          ) : emptyBlocked ? null : emptyPending ? (
            <SettingsState tone="loading">{t('market.loading')}</SettingsState>
          ) : (
            <EmptyState
              className="plugin-empty"
              icon={<Icon name={favoritesOnly ? 'bookmark' : 'search'} size={20} />}
              actions={resetFilters}
              title={
                unavailable && !emptyFavorites
                  ? t('community.loadFailed')
                  : t(
                      updatesOnly
                        ? 'market.noUpdates'
                        : filtered
                          ? 'market.none'
                          : favoritesOnly
                            ? 'market.noFavorites'
                            : 'market.empty',
                    )
              }
              {...(unavailable || !filtered
                ? {
                    description: t(
                      favoritesOnly && (emptyFavorites || !unavailable)
                        ? 'market.favoriteHelp'
                        : 'market.emptyHelp',
                    ),
                  }
                : {})}
            />
          )}
        </section>
        {hasMore && <div ref={tail} className="plugins-page-gallery-tail" aria-hidden="true" />}
      </div>
      {segment &&
        (selected && 'group' in selected && detailPin ? (
          renderCatalog(selected, detailPin, true)
        ) : (
          <PushPage id={segment} title={t('market.overview')}>
            {emptyPending ? (
              <SettingsState tone="loading">{t('market.loading')}</SettingsState>
            ) : (
              <EmptyState
                title={t('market.none')}
                actions={<Button onClick={pages.back}>{t('market.backToMarket')}</Button>}
              />
            )}
          </PushPage>
        ))}
      {detailMounted && (
        <CommunityDetails
          onCheck={recordCheck}
          row={selected && 'row' in selected ? selected.row : null}
          pin={detailPin}
          view={view}
          t={t}
          installState={
            selected && 'row' in selected ? communityInstallStates.get(selected.row.id) : undefined
          }
          onClose={closeDetail}
          onSkillImport={(url) => {
            setSelectedKey(undefined)
            setImportSource(`git:${url}.git`)
          }}
        />
      )}
    </MarketShowcases.Provider>
  )
}
