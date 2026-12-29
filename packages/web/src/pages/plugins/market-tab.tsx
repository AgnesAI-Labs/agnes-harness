import { type PackageCatalogDescriptor, resolvePluginMetadata } from '@agnes/protocol'
import { ADMIN_FEATURES, hasFeature } from '@agnes/web-admin/admin/plugins/types'
import { discoverableAgent } from '@agnes/web-admin/agents'
import {
  ADMIN_LIST_LOCALE_NAMESPACE,
  adminListLocaleCatalog,
  Banner,
  Button,
  EmptyState,
  Icon,
  IconButton,
  MetaText,
  PLUGIN_PRESENTATION_NAMESPACE,
  pluginOrigin,
  pluginPresentationCatalog,
  SettingsState,
  Tag,
  TextSelect,
  useUiText,
} from '@agnes/web-ui'
import { useCallback, useMemo, useRef, useState } from 'react'
import type { PluginView } from './admin-view.js'
import { ChannelSuiteCard } from './channel-suite-card.js'
import { resolveChannelSuites } from './channel-suite-model.js'
import { compareSemver, resolveCommunityInstallState } from './community-install-state.js'
import {
  CommunityCard,
  CommunityDetails,
  type CommunityRepository,
  communityText,
  MarketOverview,
  marketInstallBlocker,
  useCommunityDiscovery,
} from './community-market.js'
import { MarketGallery } from './market-gallery.js'
import { useMarketPagination } from './market-pagination.js'
import { MarketPin, marketStorageKey, type PinControl, useMarketPins } from './market-pins.js'
import { MarketArtwork, MarketByline, marketDisplayName, marketVersion } from './market-presentation.js'
import { MarketScreenshot } from './market-screenshot.js'
import { useMarketScrollMotion } from './market-scroll-motion.js'
import {
  matchesPluginFilters,
  type PluginSource,
  PluginSourceFilter,
  PluginToolbar,
  pluginSource,
} from './plugins-tab.js'
import { SkillInstallDialog } from './skill-import.js'

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string
function repositoryKey(row: CommunityRepository) {
  return `community:${typeof row.id === 'string' ? row.id : row.name || row.fullName}`
}

function CatalogItem({
  onView,
  onClose,
  group,
  featured,
  checked,
  onCheck,
  pin,
  version,
  setVersion,
  view,
  t,
}: {
  onView(trigger: HTMLElement): void
  onClose?: (() => void) | undefined
  group: readonly PackageCatalogDescriptor[]
  featured: boolean
  checked: string | undefined
  onCheck(id: string, target: string): void
  pin: PinControl
  version: string | undefined
  setVersion(version: string): void
  view: PluginView
  t: Text
}) {
  const item = group.find((row) => row.version === version) ?? group[0]!
  const alternatives = group.filter(
    (row, index) => group.findIndex((entry) => entry.version === row.version) === index,
  )
  const { t: listText } = useUiText(ADMIN_LIST_LOCALE_NAMESPACE, adminListLocaleCatalog)
  const { t: purposeText, locale } = useUiText(PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog)
  const capabilities = item.provides?.map((kind) =>
    purposeText(`provide.${kind === 'skills' ? 'skill' : kind}`),
  )
  const purpose = resolvePluginMetadata(item.metadata, locale)
  const name = marketDisplayName(purpose?.displayName ?? item.id, purpose?.summary ?? '', locale)
  const summary = purpose?.summary ?? t('market.noPurpose')
  const installed = view.state.installed.find(
    (row) => row.id === item.id && pluginSource(row) === pluginSource(item),
  )
  const otherSource = !installed && view.state.installed.some((row) => row.id === item.id)
  const action = view.primaryAction(item)
  // Checks from either surface open the same review page. Failures stay on the card.
  // The controller guards operations by package ID. Only the exact card and
  // version that initiated the operation own its progress and retry action.
  const target = JSON.stringify([pin.id, item.version, item.source.type, item.source.ref, item.integrity])
  const ownsCheck = checked === undefined || checked === target
  const checking = ownsCheck && view.inspecting(item.id)
  const failure = ownsCheck ? view.inspectFailure(item.id) : undefined
  const run = () => {
    onCheck(item.id, target)
    void action.run()
  }
  const origin = purposeText(`origin.${pluginOrigin(item)}`)
  const unsupported = item.compatibility === 'unsupported'
  const current = installed?.version === item.version
  const upgrade = installed && compareSemver(item.version, installed.version) === 1
  const versionPicker =
    alternatives.length > 1 ? (
      <TextSelect<string>
        data-testid={onClose ? 'market-version-picker' : 'plugin-version-picker'}
        {...(onClose
          ? {}
          : {
              className: 'plugins-page-version-chip',
              classNames: {
                root: 'plugins-page-version-control',
                suffix: 'plugins-page-version-suffix',
                popup: { root: 'plugins-page-version-menu', listItem: 'plugins-page-version-option' },
              },
              menuItemSelectedIcon: <Icon name="check" size={20} className="plugins-page-version-check" />,
              variant: 'borderless' as const,
              size: 'small' as const,
            })}
        aria-label={listText('row.version')}
        value={item.version}
        options={alternatives.map((entry) => ({
          value: entry.version,
          label: marketVersion(entry.version),
          title: '',
        }))}
        onChange={setVersion}
      />
    ) : (
      <span className="plugins-page-card-version">{marketVersion(item.version)}</span>
    )
  const blocker = marketInstallBlocker(view, t)
  const check = !otherSource && !current && (
    <Button
      {...(onClose
        ? { appearance: 'primary' as const }
        : { size: 'small' as const, className: 'plugins-page-install-pill' })}
      data-testid={onClose ? 'market-check' : 'market-install'}
      loading={checking}
      disabled={unsupported || action.disabled || checking || !!blocker}
      {...(blocker ? { disabledReason: blocker } : {})}
      onClick={() => {
        onClose?.()
        run()
      }}
    >
      {checking
        ? view.t('review.checking')
        : unsupported
          ? t('market.incompatible')
          : installed && !upgrade
            ? t('market.switchVersion')
            : onClose
              ? t(upgrade ? 'community.checkUpdate' : 'community.check')
              : t(upgrade ? 'market.update' : 'market.install')}
    </Button>
  )
  if (onClose) {
    return (
      <MarketOverview
        item={item}
        blocker={blocker}
        pin={pin}
        name={name}
        summary={summary}
        origin={origin}
        version={
          alternatives.length > 1 ? (
            <div className="community-market-version-picker">{versionPicker}</div>
          ) : (
            versionPicker
          )
        }
        installed={installed?.version}
        capabilities={capabilities}
        compatibility={
          unsupported
            ? t('market.incompatible')
            : item.compatibility === 'supported'
              ? listText('compatibility.supported')
              : t(item.compatibility === 'adapted' ? 'market.adapted' : 'market.generationOnly')
        }
        check={check}
        onManage={() => {
          onClose()
          view.selectItem(item)
        }}
        onClose={onClose}
        t={t}
      />
    )
  }
  return (
    <article
      className="plugins-page-card"
      data-plugin-id={item.id}
      data-plugin-version={item.version}
      data-testid="market-card"
    >
      <MarketScreenshot id={pin.id} name={name} t={t} onView={onView} />
      <header>
        <MarketArtwork name={name} id={item.id} provides={item.provides} />
        <div>
          <h3>
            <Button
              appearance="ghost"
              className="plugins-page-card-title"
              title={item.id}
              aria-label={t('market.details', { name })}
              onClick={(event) => onView(event.currentTarget)}
            >
              {name}
            </Button>
          </h3>
          <MarketByline label={origin} badge={featured ? t('market.featured') : undefined} />
        </div>
      </header>
      <p data-testid="plugin-summary">{summary}</p>
      <footer>
        <div className="plugins-page-card-footer-meta">
          {unsupported ? (
            <Tag tone="warn">{t('market.incompatible')}</Tag>
          ) : (
            <MetaText className="market-card-type">
              {capabilities?.[0] ?? t('community.typeUnknown')}
            </MetaText>
          )}
          {versionPicker}
        </div>
        <MarketPin pin={pin} name={name} t={t} />
        {check || (
          <Button
            className={current ? 'plugins-page-installed-label' : 'plugins-page-install-pill'}
            size="small"
            onClick={(event) => onView(event.currentTarget)}
          >
            {current && <Icon name="check" size={16} />}
            {t(current ? 'market.installed' : 'community.view')}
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
            disabled={unsupported || action.disabled || current || otherSource}
            onClick={run}
          >
            {view.t('review.retry')}
          </Button>
        </div>
      )}
    </article>
  )
}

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
  const [selectedKey, setSelectedKey] = useState<string>()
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
  if (!canFilterUnknown && filterUnknown) setFilterUnknown(false)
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
  const filtered = !!(source || query || kind || unknown || updatesOnly)
  const [favoritesOnly, setFavoritesOnly] = useState(false)
  const listKey = JSON.stringify([source, query, kind, unknown, updatesOnly, favoritesOnly])
  const favorites = useMarketPins(storageKey, t)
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
        const key = `${pluginSource(row)}:${row.id}`
        const versions = grouped.get(key)
        if (versions) versions.push(row)
        else grouped.set(key, [row])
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
          return `${row.id} ${row.name ?? ''} ${communityText(row.title, locale)} ${communityText(row.summary, locale)} ${row.fullName} ${row.description} ${row.author ?? ''}`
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
  const entries = useMemo(() => {
    const packages = groups.map((group) => {
      const item = group[0]!
      const origin = pluginSource(item)
      const current = installedById.get(item.id)
      const installedVersion = current && pluginSource(current) === origin ? current.version : undefined
      const upgrades = installedVersion
        ? group.filter(
            (candidate) =>
              candidate.compatibility !== 'unsupported' &&
              compareSemver(candidate.version, installedVersion) === 1,
          )
        : []
      let upgrade: string | undefined
      for (const candidate of upgrades) {
        if (!upgrade || compareSemver(candidate.version, upgrade) === 1) upgrade = candidate.version
      }
      // The host catalog and community index may offer different versions of the same package.
      const key = `${origin === 'community' ? 'catalog-community' : origin}:${item.id}`
      return { key, group, upgrades, upgrade, installedVersion }
    })
    const repositories = community.map((row) => {
      const state = communityInstallStates.get(row.id)
      const upgrade =
        state?.kind === 'update-available' && !state.incompatible ? state.latestVersion : undefined
      return {
        key: repositoryKey(row),
        row,
        upgrade,
      }
    })
    // Let users discover both sources on the first screen. Keep each source's order
    // and preserve the catalog order for search, filters and update results.
    const ordered: ((typeof packages)[number] | (typeof repositories)[number])[] = []
    if (filtered) ordered.push(...packages, ...repositories)
    else {
      for (let i = 0; i < Math.max(packages.length, repositories.length); i++) {
        const local = packages[i]
        const indexed = repositories[i]
        if (local) ordered.push(local)
        if (indexed) ordered.push(indexed)
      }
    }
    return new Map(ordered.map((entry) => [entry.key, entry]))
  }, [groups, community, communityInstallStates, installedById, filtered])
  const featured = useMemo(() => {
    if (filtered || favoritesOnly || !snapshot?.featured?.length) return new Set<string>()
    // Host picks use the same source-qualified identity as bookmarks. Bare IDs only select indexed cards.
    return new Set(snapshot.featured.map((id) => (id.startsWith('official:') ? id : `community:${id}`)))
  }, [filtered, favoritesOnly, snapshot?.featured])
  const { remaining, favoriteCount, discoverCount, updateCount } = useMemo(() => {
    const all = [...entries.values()]
    const saved = favorites.pins.flatMap((key) => {
      const entry = entries.get(key)
      return entry ? [entry] : []
    })
    // Move only matching cards, preserving the existing order of every other result.
    const promoted = Array.from(featured).flatMap((key) => {
      const entry = entries.get(key)
      return entry ? [entry] : []
    })
    const visible = favoritesOnly
      ? saved
      : promoted.length
        ? [...promoted, ...all.filter((entry) => !featured.has(entry.key))]
        : all
    const updates = visible.filter((entry) => entry.upgrade)
    return {
      remaining: updatesOnly ? updates : visible,
      favoriteCount: updatesOnly ? saved.filter((entry) => entry.upgrade).length : saved.length,
      discoverCount: updatesOnly ? all.filter((entry) => entry.upgrade).length : all.length,
      updateCount: updates.length,
    }
  }, [entries, favorites.pins, favoritesOnly, updatesOnly, featured])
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
  if (selectedKey && !selected) setSelectedKey(undefined)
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
    toggle: favorites.toggleInDrawer,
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
    return (
      <CatalogItem
        key={entry.key}
        onView={(trigger) => {
          detailTrigger.current = trigger
          setComparingInstalled(false)
          setSelectedKey(entry.key)
        }}
        onClose={details ? closeDetail : undefined}
        group={candidates}
        featured={featured.has(entry.key)}
        checked={checks.get(entry.group[0]!.id)}
        onCheck={recordCheck}
        pin={pin}
        version={details && updatesOnly && comparingInstalled ? entry.installedVersion : offered}
        setVersion={(version) => {
          // Only the installed version is a preview. Keep the chosen update on the card for retries.
          if (details && updatesOnly) {
            setComparingInstalled(version === entry.installedVersion)
            if (version === entry.installedVersion) return
          }
          setVersions((prev) => new Map(prev).set(entry.key, { version, installed: entry.installedVersion }))
        }}
        view={view}
        t={t}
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
    <>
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
      {selected && 'group' in selected && detailPin && renderCatalog(selected, detailPin, true)}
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
    </>
  )
}
