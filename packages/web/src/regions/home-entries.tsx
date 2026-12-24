import {
  applicationIdentity,
  effectiveApplication,
  type HomeEntry,
  type HomeEntryBadge,
  homeEntries,
  homeEntryGroups,
  homeNavigation,
  resolveHomeEntry,
} from '@agnes/web-client'
import type { Translate } from '@agnes/web-conversation/presentation'
import { Button, Icon, type IconName, icons, Menu, Tooltip, useBadgePresence } from '@agnes/web-ui'
import { type ReactElement, type ReactNode, useSyncExternalStore } from 'react'
import { type PluginUiCard, pluginUiEntries } from '../declarative-ui/entries.js'
import { PluginUiMenu, pluginUiLabels, pluginUiMenuItems } from '../declarative-ui/presentation.js'
import { useWorkLaunchQuiet } from '../pages/work-launch.js'

/** A bare count, or with `spelled` the whole label (「2 项待审阅」) when it says what the count is. */
function EntryBadge({
  badge,
  label,
  spelled = false,
}: {
  badge: HomeEntryBadge
  label(count: number): string
  spelled?: boolean
}) {
  const count = useSyncExternalStore(badge.subscribe, badge.getSnapshot)
  const { value, leaving } = useBadgePresence(count)
  if (value <= 0) return null
  return (
    <span
      className="home-entry-badge"
      title={spelled || leaving ? undefined : label(value)}
      aria-hidden={leaving || undefined}
      data-badge-motion={leaving ? 'leaving' : 'entering'}
    >
      {spelled ? (
        label(value)
      ) : (
        <>
          <span aria-hidden="true">{value > 99 ? '99+' : value}</span>
          <span className="visually-hidden">{label(value)}</span>
        </>
      )}
    </span>
  )
}

const entryIcon = (entry: HomeEntry): IconName =>
  Object.hasOwn(icons, entry.icon) ? (entry.icon as IconName) : 'file'

const entryLabel = (entry: HomeEntry, t: Translate): string =>
  entry.subtitleKey ? `${t(entry.titleKey)} · ${t(entry.subtitleKey)}` : t(entry.titleKey)

/** Sidebar nav items only show hover/focus tooltips when the rail is collapsed to icon-only width. */
const collapsedTooltipTitle = (label: string) => () =>
  typeof document !== 'undefined' && document.body.classList.contains('sidebar-collapsed') ? label : ''

/** The home entries above the session list: the three built-in pages, then the ones plugins add. */
export function HomeEntriesNav({
  t,
  onSelect,
  children,
}: {
  t: Translate
  onSelect?(): void
  children?: ReactNode
}) {
  useSyncExternalStore(homeEntries.subscribe, homeEntries.getSnapshot)
  const requested = useSyncExternalStore(homeNavigation.subscribe, homeNavigation.getSnapshot)
  const ui = useSyncExternalStore(pluginUiEntries.subscribe, pluginUiEntries.getSnapshot)
  const sidebarExtensions = ui.entries.filter((entry) => entry.placement === 'sidebar' && !entry.companion)
  const extensionLabel = pluginUiLabels().extensions
  const openExtension = (entry: PluginUiCard) => {
    if (!pluginUiEntries.isCurrent(entry)) return
    const trigger = document.activeElement
    pluginUiEntries.open('sidebar', entry, trigger instanceof HTMLElement ? trigger : undefined)
    onSelect?.()
  }
  const quiet = useWorkLaunchQuiet()
  useSyncExternalStore(applicationIdentity.subscribe, applicationIdentity.getSnapshot)
  const application = applicationIdentity.getSnapshot()
  const adopted = effectiveApplication()
  const nav = adopted?.presentation?.navigation
  const activePackage = adopted ? application?.selection?.packageId : undefined
  const additivePages = homeEntries
    .additivePages()
    .filter(({ ref }) => !activePackage || !ref.startsWith(`${activePackage}#`))
  let entries = homeEntries.entries().filter((entry) => {
    if (homeEntries.isAdditive(entry)) return false
    if (nav?.hideBuiltin?.some((id) => id === entry.id)) return false
    const owner = application?.candidates.find(
      (candidate) => resolveHomeEntry(`${candidate.packageId}#${entry.id}`) === entry,
    )
    return !owner || owner.packageId === activePackage
  })
  const references = new Map(
    (nav?.entries ?? []).flatMap((ref) => {
      const entry = resolveHomeEntry(ref)
      return entry && entries.includes(entry) ? [[entry.id, ref] as const] : []
    }),
  )
  const order = [...references.keys()]
  entries = entries
    .sort((a, b) => {
      const x = order.indexOf(a.id),
        y = order.indexOf(b.id)
      return (x < 0 ? 1000 : x) - (y < 0 ? 1000 : y)
    })
    .map((entry, order) => ({ ...entry, order }))
  const { inline, more } = homeEntryGroups(entries)
  const daily = new Set(['plugins', 'agents', 'automation'])
  const grouped = !order.length && inline.some((entry) => daily.has(entry.id))
  const currentEntry = requested?.pageRef
    ? resolveHomeEntry(requested.pageRef)
    : requested
      ? homeEntries.get(requested.id)
      : undefined
  const isCurrent = (entry: HomeEntry, ref?: string) => {
    const canonical = ref ? resolveHomeEntry(ref) : homeEntries.get(entry.id)
    return !quiet && !ui.sidebar && currentEntry !== undefined && currentEntry === canonical
  }
  const open = (entry: HomeEntry, ref = references.get(entry.id)) => {
    pluginUiEntries.close('sidebar')
    if (ref) homeNavigation.openRef(ref)
    else homeNavigation.open(entry.id)
    onSelect?.()
  }
  const wrapCollapsedTooltip = (
    title: string,
    node: ReactElement<{ 'aria-describedby'?: string | undefined }>,
    key?: string,
  ) => (
    <Tooltip key={key} title={collapsedTooltipTitle(title)}>
      {node}
    </Tooltip>
  )
  const renderEntry = (entry: HomeEntry, ref?: string) => (
    <Tooltip key={ref ?? entry.id} title={collapsedTooltipTitle(entryLabel(entry, t))}>
      <Button
        appearance="ghost"
        className="home-entry"
        data-secondary={grouped && !daily.has(entry.id) ? 'true' : undefined}
        data-testid={`home-entry-${entry.id}`}
        aria-label={entryLabel(entry, t)}
        aria-current={isCurrent(entry, ref) ? 'page' : undefined}
        onClick={() => open(entry, ref)}
      >
        <Icon name={entryIcon(entry)} />
        <span className="home-entry-label">
          {t(entry.titleKey)}
          {entry.subtitleKey && <span className="home-entry-sub">{t(entry.subtitleKey)}</span>}
        </span>
        {entry.badge && (
          <EntryBadge
            badge={entry.badge}
            spelled={entry.id === 'plugins'}
            label={(count) =>
              entry.id === 'plugins' ? t('home.entry.plugins.pending', { count }) : String(count)
            }
          />
        )}
      </Button>
    </Tooltip>
  )
  if (!entries.length && !additivePages.length && !children && !sidebarExtensions.length) return null
  const navigation =
    entries.length > 0 || additivePages.length > 0 || children ? (
      <nav
        className={!adopted && additivePages.length ? 'home-entries home-entries--additive' : 'home-entries'}
        aria-label={t('home.entries.nav')}
        data-testid="home-entries"
      >
        {inline.map((entry) => renderEntry(entry, references.get(entry.id)))}
        {more.length > 0 &&
          wrapCollapsedTooltip(
            t('home.entry.more'),
            <Menu
              label={t('home.entry.more')}
              trigger={
                <Button
                  appearance="ghost"
                  className="home-entry"
                  data-secondary={grouped ? 'true' : undefined}
                  data-testid="home-entry-more"
                  aria-label={t('home.entry.more')}
                  aria-current={
                    ui.sidebar || more.some((entry) => isCurrent(entry, references.get(entry.id)))
                      ? 'page'
                      : undefined
                  }
                >
                  <Icon name="ellipsis" />
                  <span className="home-entry-label">{t('home.entry.more')}</span>
                </Button>
              }
              items={[
                ...more.map((entry) => ({
                  id: entry.id,
                  label: t(entry.titleKey),
                  onSelect: () => open(entry, references.get(entry.id)),
                })),
                ...pluginUiMenuItems(sidebarExtensions, openExtension, extensionLabel),
              ]}
            />,
          )}
        {children}
        {additivePages.map(({ entry, ref }) => renderEntry(entry, ref))}
      </nav>
    ) : null
  return (
    <>
      {navigation}
      {!more.length && sidebarExtensions.length > 0 && (
        <div className="declarative-ui-sidebar-fallback">
          <PluginUiMenu
            label={extensionLabel}
            items={pluginUiMenuItems(sidebarExtensions, openExtension)}
            sidebar
          />
        </div>
      )}
    </>
  )
}
