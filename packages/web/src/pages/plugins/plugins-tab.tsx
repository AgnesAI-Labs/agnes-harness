import {
  type PackageCatalogDescriptor,
  type PackageInstalledDescriptor,
  resolvePluginMetadata,
} from '@agnes/protocol'
import { pluginNotice } from '@agnes/web-admin/admin/plugins/admin'
import {
  PLUGIN_KINDS,
  type PluginKind,
  pluginFailureMessage,
} from '@agnes/web-admin/admin/plugins/control-panel'
import { PluginOperationFeedback } from '@agnes/web-admin/admin/plugins/operation-feedback'
import {
  Badge,
  Banner,
  Button,
  Count,
  Icon,
  type IconTileTone,
  ListRow,
  type MenuItem,
  PluginList,
  pluginOrigin,
  SearchBar,
  SettingsState,
  TextSelect,
  terminal,
  usePushStack,
} from '@agnes/web-ui'
import {
  type ComponentProps,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { isBusinessAgent as sharedBusinessAgent } from '../business-agents.js'
import type { HomePageData } from '../host.js'
import type { PluginView } from './admin-view.js'
import { ComputerRow, desktopPackage, hasComputerControl } from './computer-control.js'
import { ExternalPackageRows, filteredExternalPackages } from './external-packages.js'
import { pluginsPageCatalog } from './page-locale.js'
import { CAPABILITIES, type Capability, openPlugins, pluginPageId } from './route.js'
import type { CapabilitySummaries } from './summaries.js'

const CAPABILITY_ICON: Readonly<Record<Capability, 'globe' | 'bot'>> = {
  search: 'globe',
  subagents: 'bot',
}

const CAPABILITY_TILE_TONE: Readonly<Record<Capability, IconTileTone>> = {
  search: 'azure',
  subagents: 'indigo',
}

const CAPABILITY_KINDS: Readonly<Record<Capability, readonly string[]>> = {
  search: ['tool'],
  subagents: ['tool'],
}

export function filteredCapabilities({
  query,
  source,
  kind,
  summaries,
  t,
}: {
  query: string
  source: PluginSource | ''
  kind: string
  summaries: CapabilitySummaries
  t: Text
}): Capability[] {
  if (source && source !== 'official') return []
  const needle = query.trim().toLocaleLowerCase()
  return CAPABILITIES.filter((id) => {
    if (kind && !CAPABILITY_KINDS[id].includes(kind)) return false
    if (!needle) return true
    const haystack = [
      id,
      t(`cap.${id}.name`),
      t(`cap.${id}.desc`),
      pluginsPageCatalog.en?.[`cap.${id}.name`],
      pluginsPageCatalog.en?.[`cap.${id}.desc`],
      pluginsPageCatalog['zh-CN']?.[`cap.${id}.name`],
      pluginsPageCatalog['zh-CN']?.[`cap.${id}.desc`],
      summaries[id]?.text,
    ]
      .filter((value): value is string => Boolean(value))
      .join(' ')
      .toLocaleLowerCase()
    return haystack.includes(needle)
  })
}

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string
type Row = PackageInstalledDescriptor | PackageCatalogDescriptor

/** Only explicit launch declarations identify agents across these surfaces. */
export const isBusinessAgent = (item: Row): boolean => sharedBusinessAgent(item as PackageCatalogDescriptor)
/**
 * The installed list is one section: business agents lead, then what is switched on, then by name.
 * Source and capability filters leave the inventory in one list.
 */
export function orderInstalled<T extends PackageInstalledDescriptor>(
  rows: readonly T[],
  nameOf: (item: T) => string,
  locale?: string,
): T[] {
  const rank = (item: T) => (isBusinessAgent(item) ? 0 : 2) + (item.desired === 'enabled' ? 0 : 1)
  return [...rows].sort((a, b) => rank(a) - rank(b) || nameOf(a).localeCompare(nameOf(b), locale))
}

/** What one row of the installed list or the marketplace needs from the controller. */
export function pluginListProps(view: PluginView): Omit<ComponentProps<typeof PluginList>, 'rows' | 'tab'> {
  return {
    loading: view.state.loading,
    inventoryAuthoritative: view.state.inventoryAuthoritative,
    query: view.query,
    filtered: !!view.kind,
    nextCursor: view.state.nextCursor,
    menuOf: (item): readonly MenuItem[] => [
      ...('desired' in item && item.presentation?.rows.some((row) => row.settings)
        ? [{ id: 'settings', label: view.t('ux.settings'), onSelect: () => view.selectItem(item) }]
        : []),
      { id: 'details', label: view.t('ux.details'), onSelect: () => view.selectItem(item) },
      ...('desired' in item
        ? view
            .detailActions(item)
            .filter((action) => !action.href)
            .map((action, index) => ({
              id: `action-${index}`,
              label: action.label,
              disabled: action.disabled ?? false,
              ...(action.title ? { disabledReason: action.title } : {}),
              danger: action.className.includes('danger'),
              onSelect: action.onClick,
            }))
        : []),
    ],
    providesOf: (item) => view.presentationOf(item),
    formatFailure: (message, code) => pluginFailureMessage(message, view.t, code),
    surfaceLinksOf: (packageId) => view.surfaceLinks(packageId),
    highlight:
      view.state.lastOperation?.state === 'completed' &&
      ['install', 'update'].includes(view.state.lastOperation.operation) &&
      view.state.lastOperation.packageId
        ? { key: view.state.lastOperation.operationId, id: view.state.lastOperation.packageId }
        : undefined,
    pendingOf: (item) => view.packageBusy(item.id),
    runtimeOf: (packageId) => view.runtimeState(packageId),
    primaryActionOf: (item) => view.primaryAction(item),
    switchDisabledOf: (installed) =>
      !view.canEffect('packages.activate') ||
      (!installed.trusted && (!view.can('packages.trust') || !installed.capabilityHash)) ||
      view.packageBusy(installed.id),
    onOpen: (item) => view.selectItem(item),
    onToggleDesired: (item, next) => void (next ? view.confirmEnable(item) : view.confirmDisable(item)),
    onLoadMore: () => void view.loadCatalog(view.state.nextCursor ?? undefined),
  }
}

/** Search and the capability filter shared by the installed list and the marketplace. */
export function PluginToolbar({
  view,
  t,
  onQuery,
  leading,
  trailing,
  searchId = 'plugin-search',
  kindLabels,
  placeholder,
  unknownKind,
}: {
  view: PluginView
  t: Text
  onQuery(): void
  /** A filter the tab owns, shown before the shared one. */
  leading?: ReactNode
  trailing?: ReactNode
  searchId?: string
  kindLabels?: { all: string; filter: string }
  placeholder?: string
  unknownKind?: { label: string; selected: boolean; setSelected(selected: boolean): void } | undefined
}) {
  const [draft, setDraft] = useState(view.queryRaw)
  const composing = useRef(false)
  const lastSynced = useRef(view.queryRaw)
  const disabled = !view.state.context || !view.can('packages.read')

  useLayoutEffect(() => {
    if (view.queryRaw === lastSynced.current) return
    lastSynced.current = view.queryRaw
    composing.current = false
    setDraft(view.queryRaw)
  }, [view.queryRaw])

  useEffect(() => {
    if (disabled) composing.current = false
  }, [disabled])

  const commitQuery = (next: string) => {
    if (next === lastSynced.current) return
    lastSynced.current = next
    view.queryRaw = next
    view.query = next.trim()
    onQuery()
  }

  const filtered = !!view.kind || unknownKind?.selected === true
  const kindOptions = [
    { value: 'all' as const, label: kindLabels?.all ?? view.t('kind.all') },
    ...PLUGIN_KINDS.map((kind) => ({ value: kind, label: view.t(`kind.${kind}`) })),
    ...(unknownKind ? [{ value: 'unknown' as const, label: unknownKind.label }] : []),
  ]
  return (
    <SearchBar
      className="plugin-catalog-toolbar"
      data-testid="plugin-toolbar"
      label={view.t('shell.search.aria')}
      placeholder={placeholder ?? view.purposeText('search')}
      value={draft}
      onChange={(value) => {
        setDraft(value)
        if (!composing.current) commitQuery(value)
      }}
      inputProps={{
        id: searchId,
        disabled,
        onCompositionStart: () => {
          composing.current = true
        },
        onCompositionEnd: (event) => {
          composing.current = false
          const next = event.currentTarget.value
          setDraft(next)
          commitQuery(next)
        },
      }}
      filters={
        <>
          {leading}
          <TextSelect<PluginKind | 'all' | 'unknown'>
            className="plugin-toolbar-select"
            data-testid="plugin-filter"
            data-filtered={filtered}
            aria-label={kindLabels?.filter ?? view.t('kind.filter')}
            value={unknownKind?.selected ? 'unknown' : view.kind || 'all'}
            options={kindOptions}
            labelRender={({ label }) => (
              <>
                {label}
                <Count value={Number(filtered)} label={t('filter.active')} />
              </>
            )}
            onChange={(kind) => {
              unknownKind?.setSelected(kind === 'unknown')
              view.kind = kind === 'all' || kind === 'unknown' ? '' : kind
              view.render()
            }}
          />
          {trailing}
        </>
      }
    />
  )
}

/** Status the whole page shares: recovery mode, held versions, and the controller's one notice line. */
export function PluginStatus({ view, t, data }: { view: PluginView; t: Text; data: HomePageData }) {
  const notice = pluginNotice(view)
  const pages = usePushStack()
  // A check shows on the card that asked for it; everything else running is reachable from here.
  const running = [...view.state.operations.values()].filter(
    (operation) => operation.operation !== 'inspect' && !terminal(operation),
  ).length
  return (
    <>
      <PluginOperationFeedback
        operation={view.state.lastOperation}
        installed={view.state.installed}
        onEnable={(id) => {
          openPlugins('plugins')
          pages.open(pluginPageId({ kind: 'plugin', id }))
        }}
      />
      {running > 0 && (
        <SettingsState data-testid="plugin-operations-indicator">
          {view.t('operations.running', { count: running })}{' '}
          <Button
            appearance="link"
            size="small"
            data-testid="plugin-operations-open"
            onClick={() => view.openOperations()}
          >
            {view.t('operations.open')}
          </Button>
        </SettingsState>
      )}
      {view.state.context?.readOnly && (
        <Banner tone="warning" data-testid="plugin-recovery">
          <strong>{t('recovery.title')}</strong> {t('recovery.description')}
        </Banner>
      )}
      {notice.message &&
        (notice.kind === 'error' ? (
          <Banner tone="error" data-testid="plugin-notice">
            {notice.message}
          </Banner>
        ) : (
          <SettingsState data-testid="plugin-notice">{notice.message}</SettingsState>
        ))}
      {notice.tree && (view.state.tree?.failurePhase || view.state.lastOperation || running > 0) && (
        <SettingsState>{notice.tree}</SettingsState>
      )}
    </>
  )
}

export function PluginsTab({
  view,
  t,
  summaries,
}: {
  view: PluginView
  t: Text
  summaries: CapabilitySummaries
}) {
  const [source, setSource] = useState<PluginSource | ''>('')
  const statusIdPrefix = useId()
  const pages = usePushStack()
  const locale = view.locale.getSnapshot()
  const capabilityRows = filteredCapabilities({
    query: view.query,
    source,
    kind: view.kind,
    summaries,
    t,
  })
  const externalRows = filteredExternalPackages(view, source)
  const nameOf = (item: PackageInstalledDescriptor) =>
    resolvePluginMetadata(item.metadata, locale)?.displayName ?? item.id
  const local = hasComputerControl()
  const showComputer =
    local &&
    (!source || source === 'official') &&
    (!view.kind || ['tool', 'ui', 'service'].includes(view.kind)) &&
    '电脑控制 computer use 操作已授权的桌面应用 control approved desktop applications'.includes(
      view.query.toLowerCase().trim(),
    )
  const rows = orderInstalled(
    view
      .filteredInstalled()
      .filter(
        (item) => (!local || item.id !== desktopPackage) && matchesPluginFilters(item, source, view.kind),
      ),
    nameOf,
    locale,
  )
  const leading =
    showComputer || capabilityRows.length > 0 || externalRows.length > 0 ? (
      <>
        {capabilityRows.map((id) => {
          const summary = summaries[id]
          const name = t(`cap.${id}.name`)
          const statusId = summary?.text ? `${statusIdPrefix}-capability-status-${id}` : undefined
          return (
            <ListRow
              key={`capability:${id}`}
              className="plugin-row plugins-page-capability"
              data-tab="installed"
              data-testid="plugin-capability-row"
              data-capability={id}
              icon={<Icon name={CAPABILITY_ICON[id]} size={18} />}
              iconTone={CAPABILITY_TILE_TONE[id]}
              titleClassName="plugin-details-button"
              title={name}
              titleDescribedBy={statusId}
              description={t(`cap.${id}.desc`)}
              status={
                <>
                  <Badge className="agnes-plugin-source-badge agnes-plugin-source-badge--builtin">
                    {t('builtin.badge')}
                  </Badge>
                  {summary?.text && (
                    <span className="plugins-capability-status-wrap">
                      <span className="plugins-capability-sep" aria-hidden="true">
                        ·
                      </span>
                      <span
                        id={statusId}
                        className="plugins-capability-status"
                        data-testid="plugin-capability-status"
                        data-attention={summary.attention ? 'true' : undefined}
                      >
                        {summary.text}
                      </span>
                    </span>
                  )}
                </>
              }
              onOpen={() => pages.open(id)}
              actions={<Icon name="chevron-right" size={16} aria-hidden="true" />}
            />
          )
        })}
        {showComputer && <ComputerRow view={view} />}
        {externalRows.length > 0 && <ExternalPackageRows rows={externalRows} t={t} view={view} />}
      </>
    ) : undefined
  return (
    <>
      <PluginToolbar
        view={view}
        t={t}
        onQuery={() => view.render()}
        leading={<PluginSourceFilter value={source} onChange={setSource} t={t} />}
      />
      <div data-testid="plugin-browser">
        <PluginList
          {...pluginListProps(view)}
          filtered={!!source || !!view.kind}
          tab="installed"
          leading={leading}
          rows={rows}
        />
      </div>
    </>
  )
}

export const PLUGIN_SOURCES = ['official', 'community', 'local'] as const
export type PluginSource = (typeof PLUGIN_SOURCES)[number]

export function pluginSource(item: Row): PluginSource {
  const origin = pluginOrigin(item)
  if (origin === 'builtin' || origin === 'official') return 'official'
  return origin === 'local' ||
    origin === 'local-source' ||
    ['file', 'local', 'workspace', 'path'].includes(item.source.type)
    ? 'local'
    : 'community'
}

export function matchesPluginFilters(item: Row, source: PluginSource | '', capability: string): boolean {
  return (
    (!source || pluginSource(item) === source) &&
    (!capability || !!item.provides?.some((value) => value === capability))
  )
}

export function PluginSourceFilter({
  value,
  onChange,
  t,
}: {
  value: PluginSource | ''
  onChange(value: PluginSource | ''): void
  t: Text
}) {
  return (
    <TextSelect<PluginSource | ''>
      className="plugin-toolbar-select plugin-source-filter"
      aria-label={t('source.label')}
      data-filtered={value !== ''}
      value={value}
      options={[
        { value: '', label: t('source.all') },
        ...PLUGIN_SOURCES.map((source) => ({ value: source, label: t(`source.${source}`) })),
      ]}
      onChange={onChange}
    />
  )
}
