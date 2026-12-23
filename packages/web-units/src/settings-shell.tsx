import { Button, Icon, type IconName, icons, PushCrumbs, useTabIndicator } from '@agnes/web-ui'
import { Fragment, type ReactNode, useRef, useSyncExternalStore } from 'react'
import type { SettingsDshSlotName, SettingsNavigationEntry, SettingsPane } from './settings.js'
import {
  PANE_IDS,
  SETTINGS_SECTIONS_HOST_ID,
  settingsDshSlotHostId,
  settingsEntryPane,
  settingsPaneSlotHostId,
} from './settings.js'
import {
  advancedSettings,
  listedSettingsGroup,
  settingsGroup,
  settingsNavigationGroups,
  settingsTabGroup,
} from './settings-navigation.js'

export function SettingsDshHost({ name }: { name: SettingsDshSlotName }) {
  return <div id={settingsDshSlotHostId(name)} data-agnes-dsh-slot={name} />
}

type NavigationSnapshot = { entries: readonly SettingsNavigationEntry[]; selected: string }
/** Render bridge for the existing navigation controller; subscribers never own route state. */
export function createSettingsNavigationStore(entries: readonly SettingsNavigationEntry[]) {
  let snapshot: NavigationSnapshot = { entries, selected: 'model' }
  const listeners = new Set<() => void>()
  return {
    snapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    update(next: NavigationSnapshot) {
      snapshot = next
      for (const listener of listeners) listener()
    },
  }
}
export type SettingsNavigationStore = ReturnType<typeof createSettingsNavigationStore>
const navigationIcons: Record<string, IconName> = {
  accounts: 'list',
  agent: 'sliders-horizontal',
  plugins: 'plug',
  tools: 'sliders-horizontal',
  diagnostics: 'activity',
  automation: 'clock',
  security: 'shield-check',
  history: 'history',
  general: 'settings',
}
const settingsGroupIcons: Readonly<Partial<Record<string, IconName>>> = {
  general: 'agnes-settings-general',
  accounts: 'agnes-settings-accounts',
  'run-configuration': 'agnes-settings-runtime',
  security: 'agnes-settings-security',
  'cloud-connection': 'agnes-settings-cloud',
  application: 'agnes-settings-application',
  advanced: 'agnes-settings-diagnostics',
}
function NavigationIcon({ name }: { name: string }) {
  return <Icon name={navigationIcons[name] ?? (Object.hasOwn(icons, name) ? (name as IconName) : 'plug')} />
}

function SettingsRegistryNavigation({
  store,
  translate,
  extensionNavigation,
}: {
  store: SettingsNavigationStore
  translate?: ((key: string) => string) | undefined
  extensionNavigation?: ReactNode
}) {
  const cached = useRef<{ entries: readonly SettingsNavigationEntry[]; activeKey: string }>()
  const { entries, activeKey } = useSyncExternalStore(store.subscribe, () => {
    const snap = store.snapshot()
    const current = snap.entries.find((entry) => entry.id === snap.selected)
    const nextKey = current
      ? listedSettingsGroup(current.group)
        ? `listed:${current.id}`
        : `group:${settingsGroup(current.group)}`
      : ''
    if (cached.current?.entries === snap.entries && cached.current.activeKey === nextKey)
      return cached.current
    const next = { entries: snap.entries, activeKey: nextKey }
    cached.current = next
    return next
  })
  const t = translate ?? ((key: string) => key)
  const groups = settingsNavigationGroups(entries)
  const renderGroup = (group: readonly SettingsNavigationEntry[]) => {
    const first = group[0]
    if (!first) return null
    const key = settingsGroup(first.group)
    const listed = listedSettingsGroup(first.group)
    return (
      <Fragment key={key}>
        {listed && <p className="settings-nav-label">{t('settings-shell.extensions')}</p>}
        {(listed
          ? group
          : [key === 'advanced' ? (group.find((entry) => entry.id === 'diagnostics') ?? first) : first]
        ).map((entry) => {
          const id =
            group.length > 1 && entry.nativePane && !listed
              ? `settings-group-${key}`
              : (entry.navigationId ?? `runtime-settings-${entry.id}`)
          const isActive = activeKey === (listed ? `listed:${entry.id}` : `group:${key}`)
          return (
            <Button
              key={entry.id}
              appearance="ghost"
              className={isActive ? 'settings-nav-item active' : 'settings-nav-item'}
              id={id}
              data-settings-section={entry.id}
              data-testid={`settings-nav-${entry.id}`}
              data-settings-group={key}
              aria-current={isActive ? 'page' : undefined}
            >
              <NavigationIcon name={settingsGroupIcons[key] ?? entry.icon} />
              <span>{t(listed ? entry.titleKey : entry.groupTitleKey)}</span>
            </Button>
          )
        })}
      </Fragment>
    )
  }
  return (
    <nav className="settings-nav-group" aria-label={t('settings-shell.railAria')}>
      <div id="settings-everyday">
        <SettingsDshHost name="settings.trigger" />
        <SettingsDshHost name="settings.onboarding" />
        <SettingsDshHost name="settings.action" />
        {groups.filter((group) => !advancedSettings(group[0]?.group ?? '')).map(renderGroup)}
        {extensionNavigation}
      </div>
      <div id="settings-advanced" data-testid="settings-advanced">
        {groups.filter((group) => advancedSettings(group[0]?.group ?? '')).map(renderGroup)}
      </div>
    </nav>
  )
}

/**
 * A narrow screen shows one settings page at a time; its way back to the list is the same breadcrumb
 * as every page: 「‹ Settings › Current page」. The settings controller listens on `#settings-back`.
 */
/** Shared visible page title key for a Settings entry across desktop and compact headers. */
export function settingsPageTitleKey(
  entries: readonly SettingsNavigationEntry[],
  current: SettingsNavigationEntry | undefined,
): string {
  if (!current) return ''
  const groupKey = settingsTabGroup(current)
  const peers = entries.filter((entry) => settingsTabGroup(entry) === groupKey)
  return peers.length > 1 ? current.groupTitleKey : current.titleKey
}

function SettingsBackCrumbs({
  store,
  translate,
}: {
  store: SettingsNavigationStore
  translate?: ((key: string) => string) | undefined
}) {
  const { entries, selected } = useSyncExternalStore(store.subscribe, store.snapshot)
  const t = translate ?? ((key: string) => key)
  const current = entries.find((entry) => entry.id === selected)
  const titleKey = settingsPageTitleKey(entries, current)
  const title = titleKey ? t(titleKey) : ''
  return (
    <PushCrumbs
      title={title}
      heading={{}}
      crumbs={[
        <Fragment key="root">
          <Icon name="chevron-left" className="settings-back-chevron" />
          <span>{t('settings-shell.root')}</span>
        </Fragment>,
      ]}
      backId="settings-back"
      backTestId="settings-back"
      // The settings controller handles the click on #settings-back.
      onBack={() => {}}
    />
  )
}

function SettingsSectionTabs({
  store,
  translate,
}: {
  store: SettingsNavigationStore
  translate?: ((key: string) => string) | undefined
}) {
  const { entries, selected } = useSyncExternalStore(store.subscribe, store.snapshot)
  const indicator = useTabIndicator(selected)
  const t = translate ?? ((key: string) => key)
  const selectedEntry = entries.find((entry) => entry.id === selected)
  const groupKey = selectedEntry ? settingsTabGroup(selectedEntry) : ''
  const groups = new Map<string, SettingsNavigationEntry[]>()
  for (const entry of [...entries].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)))
    groups.set(settingsTabGroup(entry), [...(groups.get(settingsTabGroup(entry)) ?? []), entry])
  const tabbed = [...groups.values()].filter((group) => group.length > 1)
  const activeGroup = tabbed.find((group) => group[0] && settingsTabGroup(group[0]) === groupKey)
  const tabLabel = (entry: SettingsNavigationEntry) => {
    if (entry.id === 'model') {
      const dedicated = t('settings-shell.tab.model')
      if (dedicated !== 'settings-shell.tab.model') return dedicated
    }
    return t(entry.titleKey)
  }
  // Keep native tab buttons at stable positions: resource controllers bind their IDs once.
  return (
    <>
      <h2 id="settings-group-title" className="agnes-settings-group-title" hidden={!activeGroup}>
        <span className="visually-hidden">
          {activeGroup?.[0] ? t(activeGroup[0].groupTitleKey) : null}
        </span>
      </h2>
      <div
        id="settings-section-tabs"
        className="agnes-settings-section-tabs"
        role="tablist"
        hidden={!activeGroup}
        aria-labelledby={activeGroup ? 'settings-group-title' : undefined}
      >
        <div ref={indicator} className="agnes-settings-section-tabs-track">
          {tabbed.flat().map((entry) => {
            const visible = settingsTabGroup(entry) === groupKey
            const id = entry.nativePane
              ? (entry.navigationId ?? `settings-section-tab-${entry.id}`)
              : `settings-section-tab-${entry.id}`
            return (
              <Button
                key={entry.id}
                appearance="ghost"
                id={id}
                data-settings-section={entry.id}
                data-testid={`settings-nav-${entry.id}-tab`}
                role={visible ? 'tab' : undefined}
                hidden={!visible}
                aria-controls={
                  settingsEntryPane(entry) === 'sections'
                    ? SETTINGS_SECTIONS_HOST_ID
                    : PANE_IDS[settingsEntryPane(entry) as SettingsPane]
                }
                aria-selected={visible ? entry.id === selected : undefined}
                tabIndex={entry.id === selected ? 0 : -1}
              >
                <span>{tabLabel(entry)}</span>
              </Button>
            )
          })}
        </div>
      </div>
    </>
  )
}

export function SettingsShell({
  store,
  translate,
  sectionPages,
  extensionNavigation,
  extensionPage,
}: {
  store?: SettingsNavigationStore | undefined
  translate?: ((key: string) => string) | undefined
  sectionPages?: ReactNode
  extensionNavigation?: ReactNode
  extensionPage?: ReactNode
}) {
  const t = translate ?? ((key: string) => key)
  return (
    <form id="config-form" className="settings-shell" data-settings-view="list">
      {store ? (
        <aside
          data-testid="settings-navigation"
          className="settings-rail"
          aria-label={t('settings-shell.railAria')}
        >
          <div className="settings-rail-heading">
            <div>
              <p id="settings-dialog-title" className="settings-rail-title">
                {t('settings-shell.railTitle')}
              </p>
            </div>
            <Button id="config-close" appearance="ghost" aria-label={t('settings-shell.close')}>
              <Icon name="x" />
            </Button>
            <SettingsDshHost name="settings.close" />
          </div>
          <SettingsRegistryNavigation
            store={store}
            translate={translate}
            extensionNavigation={extensionNavigation}
          />
        </aside>
      ) : (
        <SettingsLegacyRail translate={translate} slots />
      )}
      <div id="settings-content-slots">
        {store && (
          <>
            <SettingsBackCrumbs store={store} translate={translate} />
            <SettingsSectionTabs store={store} translate={translate} />
          </>
        )}
        <div id="settings-dsh-shell-slots">
          <SettingsDshHost name="settings.header" />
          <SettingsDshHost name="settings.section" />
        </div>
        <div id="settings-operation-notices" />
        <div id="settings-pane-slots">
          {(Object.keys(PANE_IDS) as SettingsPane[]).map((pane) => (
            <div key={pane} id={settingsPaneSlotHostId(pane)} data-agnes-settings-pane-slot={pane} />
          ))}
        </div>
        {/* Sections without a native pane: the shell owns this host and shows one page in it. */}
        <section
          id={SETTINGS_SECTIONS_HOST_ID}
          className="settings-content"
          data-agnes-region="settings-pane"
          hidden
        >
          {sectionPages}
        </section>
        {extensionPage}
      </div>
    </form>
  )
}

export function SettingsLegacyRail({
  translate,
  slots = false,
}: {
  translate?: ((key: string) => string) | undefined
  slots?: boolean
}) {
  const text = (key: string, fallback: string) => {
    const value = translate?.(key) ?? key
    return value === key ? fallback : value
  }
  return (
    <aside
      data-testid="settings-navigation"
      className="settings-rail"
      aria-label={text('settings-shell.railAria', '设置分类')}
    >
      <div className="settings-rail-heading">
        <div>
          <p className="eyebrow">{text('settings-shell.workbenchBrand', 'Agnes Workbench')}</p>
          <p id="settings-dialog-title" className="settings-rail-title">
            {text('settings-shell.railTitle', '设置')}
          </p>
        </div>
        <Button
          id="config-close"
          aria-label={text('settings-shell.close', '关闭设置')}
          htmlType="button"
          appearance="ghost"
        >
          <svg className="icon" data-agnes-region="icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
        </Button>
        {slots && <SettingsDshHost name="settings.close" />}
      </div>
      <div className="settings-nav-group">
        <p className="settings-nav-label">{text('settings-shell.basicLabel', '基础设置')}</p>
        {slots && (
          <>
            <SettingsDshHost name="settings.trigger" />
            <SettingsDshHost name="settings.onboarding" />
            <SettingsDshHost name="settings.action" />
          </>
        )}
        <Button
          id="model-settings"
          className="settings-nav-item active"
          aria-current="page"
          htmlType="button"
          appearance="ghost"
        >
          <svg className="icon" data-agnes-region="icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M7 8h10M7 12h10M7 16h6" />
            <rect x="3.5" y="4" width="17" height="16" rx="3" />
          </svg>
          <span>{text('settings-shell.modelNav', '模型与账号')}</span>
        </Button>
        <Button id="appearance-settings" className="settings-nav-item" htmlType="button" appearance="ghost">
          <svg className="icon" data-agnes-region="icon" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="8" />
            <path d="M12 4a8 8 0 0 1 0 16Z" />
          </svg>
          <span>{text('settings-shell.appearanceNav', '通用')}</span>
        </Button>
      </div>
    </aside>
  )
}
