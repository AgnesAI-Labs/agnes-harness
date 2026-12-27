import { type AdditiveUiApproval, resolvePluginMetadata } from '@agnes/protocol'
import type { SkillFeedEntry } from '@agnes/resource-control-web/types'
import { PluginRowConfiguration } from '@agnes/web-admin/admin/plugins/admin'
import { sessionStartUrl } from '@agnes/web-admin/settings/runtime-panels'
import { homeEntries, homeNavigation, type UiExtensionContext } from '@agnes/web-client'
import { createComputerUsePaneController } from '@agnes/web-conversation/computer-use-pane'
import {
  Banner,
  Button,
  Count,
  EmptyState,
  Icon,
  IconButton,
  Menu,
  ScrollTabs,
  SettingsState,
  useBadgePresence,
  useUiText,
} from '@agnes/web-ui'
import { type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { skillsWorkspaceId } from '../backends/local-route.js'
import { matchesUiConfiguration, pluginUiConfiguration } from '../declarative-ui/configuration.js'
import { pluginUiLabels } from '../declarative-ui/presentation.js'
import { channelsChanged, useChannelsAvailable } from './channel-model.js'
import { ChannelsPanel } from './channels.js'
import type { HomePageData } from './host.js'
import { HomePageFrame } from './page-frame.js'
import {
  type PluginView,
  useCandidateSources,
  usePageProgress,
  usePluginAdmin,
} from './plugins/admin-view.js'
import { MarketTab } from './plugins/market-tab.js'
import { PLUGINS_PAGE_NAMESPACE, pluginsPageCatalog } from './plugins/page-locale.js'
import { PluginStatus, PluginsTab } from './plugins/plugins-tab.js'
import { PLUGIN_ACTIONS_NAMESPACE, pluginActionsCatalog } from './plugins/polish-locale.js'
import { PluginsPushPages } from './plugins/push-pages.js'
import { ResourcesTab } from './plugins/resources-tab.js'
import { ReviewTab } from './plugins/review-tab.js'
import { DEFAULT_SEGMENT, openPlugins, PLUGIN_TABS, type PluginTab, pluginsRoute } from './plugins/route.js'
import { recordMarketSkillVersion } from './plugins/skill-feed-match.js'
import { SkillInstallDialog } from './plugins/skill-import.js'
import { SkillMarketTab } from './plugins/skill-market-view.js'
import { useCapabilitySummaries } from './plugins/summaries.js'
import { usePluginTabScroll } from './plugins/tab-scroll.js'
import { removeUserSkillForUpdate, useSkillMarket } from './plugins/use-skill-market.js'

const noSkillsWorkspace = { subscribe: () => () => undefined, getSnapshot: () => undefined }

function displayedAdditivePages(approval: AdditiveUiApproval): readonly string[] {
  const prefix = `${approval.packageId}#`
  return homeEntries
    .additivePages()
    .filter(
      ({ entry, ref }) =>
        ref.startsWith(prefix) && homeEntries.isApprovedPage(entry, approval.rowId, approval.approvedAt),
    )
    .map(({ entry }) => entry.id)
}

/** Drafts waiting for review, for the tab's number while another tab is showing. */
function usePendingReviews(api: PluginView['api']) {
  const [count, setCount] = useState(0)
  useEffect(() => {
    setCount(0)
    if (!api) return
    let alive = true
    let epoch = 0
    let checkedAt = Number.NEGATIVE_INFINITY
    let dirty = false
    let pending: Promise<void> | undefined
    const visible = () => document.visibilityState !== 'hidden'
    const read = () => {
      if (!alive || !visible() || pending) return
      pending = Promise.resolve().then(async () => {
        try {
          if (!alive || !visible()) return
          do {
            dirty = false
            const requested = epoch
            try {
              const value = await api.candidatesList()
              if (alive && requested === epoch) {
                checkedAt = Date.now()
                setCount(value.candidates.filter((item) => item.state === 'review').length)
              }
            } catch {
              checkedAt = Number.NEGATIVE_INFINITY
              // Retain the last confirmed count; a later invalidation can retry.
            }
          } while (alive && dirty && visible())
        } finally {
          pending = undefined
        }
      })
    }
    const invalidate = () => {
      epoch++
      dirty = true
      read()
    }
    const wake = () => {
      if (dirty || Date.now() - checkedAt >= 30_000) read()
    }
    read()
    window.addEventListener('agnes:plugins-invalidated', invalidate)
    window.addEventListener('agnes:candidate-count-changed', invalidate)
    window.addEventListener('agnes:candidates-changed', invalidate)
    window.addEventListener('focus', wake)
    document.addEventListener('visibilitychange', wake)
    return () => {
      alive = false
      window.removeEventListener('agnes:plugins-invalidated', invalidate)
      window.removeEventListener('agnes:candidate-count-changed', invalidate)
      window.removeEventListener('agnes:candidates-changed', invalidate)
      window.removeEventListener('focus', wake)
      document.removeEventListener('visibilitychange', wake)
    }
  }, [api])
  return count
}

/**
 * Plugins, skills, MCP servers, drafts to review and the catalog: everything that extends Agnes.
 * Opening one thing (a plugin, a skill, a built-in, an add form) pushes its page in place of the
 * list, named in the address as `view=<page>`.
 */
export function PluginsPage({ context }: { context: UiExtensionContext }) {
  const data = context.data as HomePageData
  const { t } = useUiText(PLUGINS_PAGE_NAMESPACE, pluginsPageCatalog)
  const { t: actionText } = useUiText(PLUGIN_ACTIONS_NAMESPACE, pluginActionsCatalog)
  const route = pluginsRoute(context.selection)
  const hasSkillFilter = route.tab === 'skills' && new URLSearchParams(location.search).has('skill')
  const segment = route.segment ?? (hasSkillFilter ? 'installed' : DEFAULT_SEGMENT[route.tab])
  const panels = useRef(new Map<PluginTab, ReactNode>())
  const mountedResourceTabs = useRef(new Set<PluginTab>())
  const [warmMcp, setWarmMcp] = useState(false)
  useEffect(() => {
    if (warmMcp || mountedResourceTabs.current.has('mcp')) return
    const frame = requestAnimationFrame(() => setWarmMcp(true))
    return () => cancelAnimationFrame(frame)
  }, [warmMcp])
  if (warmMcp) mountedResourceTabs.current.add('mcp')
  mountedResourceTabs.current.add(route.tab)
  const [actionsHost, setActionsHost] = useState<HTMLDivElement | null>(null)
  const { capture: captureScroll, panelMounted } = usePluginTabScroll(route.tab, actionsHost)
  const pendingTab = useRef<() => void>()
  useEffect(() => () => pendingTab.current?.(), [])
  const changeTab = (tab: PluginTab, pointer: boolean) => {
    pendingTab.current?.()
    if (tab === route.tab) return
    captureScroll.current()
    if (!pointer || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      openPlugins(tab)
      return
    }
    const from = homeNavigation.getSnapshot()
    let task: number | undefined
    // Paint the press before the new tab mounts its contents.
    const frame = requestAnimationFrame(() => {
      task = window.setTimeout(() => {
        pendingTab.current = undefined
        if (homeNavigation.getSnapshot() !== from) return
        openPlugins(tab)
      }, 0)
    })
    pendingTab.current = () => {
      cancelAnimationFrame(frame)
      window.clearTimeout(task)
    }
  }
  const workspace = data.plugins?.skillsWorkspace ?? noSkillsWorkspace
  const sessionWorkspace = useSyncExternalStore(workspace.subscribe, workspace.getSnapshot)
  const skillsWorkspace = skillsWorkspaceId(new URLSearchParams(location.search)) ?? sessionWorkspace
  const skillMarket = useSkillMarket(route.tab === 'skills', skillsWorkspace)
  const [marketSkillInstall, setMarketSkillInstall] = useState<SkillFeedEntry | null>(null)
  const sources = useCandidateSources(data)
  const { host, view, sourceImport, closeSourceImport } = usePluginAdmin({
    ...data.plugins,
    candidateSessionTitle: sources.sessionTitle,
    candidateSessionTurnTime: sources.sessionTurnTime,
    openAdditiveUiPage(packageId, pageId) {
      const ref = `${packageId}#${pageId}`
      const entry = homeEntries.resolve(ref)
      if (!entry || !homeEntries.isAdditive(entry)) return false
      homeNavigation.openRef(ref)
      return true
    },
    hasDisplayedAdditiveUi(approval) {
      return displayedAdditivePages(approval).length > 0
    },
    displayedAdditiveUiPages: displayedAdditivePages,
  })
  const configure = useSyncExternalStore(pluginUiConfiguration.subscribe, pluginUiConfiguration.getSnapshot)
  const admin = configure ? view?.state.context : undefined
  const installed = configure && view?.state.installed.find(({ id }) => id === configure.target.packageId)
  const configurable =
    configure &&
    admin?.permissions.includes('packages.read') &&
    matchesUiConfiguration(configure.target, admin.profile, installed) &&
    configure.isCurrent()
  const exactRow = useMemo(
    () =>
      configure && {
        rowId: configure.target.rowId,
        isCurrent: () => pluginUiConfiguration.getSnapshot() === configure && configure.isCurrent(),
        onMissing: () => {
          if (pluginUiConfiguration.getSnapshot() === configure) pluginUiConfiguration.set(undefined)
        },
      },
    [configure],
  )
  const rejected = Boolean(
    configure && view && !view.state.loading && (!configurable || view.state.connection !== 'connected'),
  )
  const configBack = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (rejected) exactRow?.onMissing()
    else if (exactRow) configBack.current?.focus({ preventScroll: true })
  }, [rejected, exactRow])
  const summaries = useCapabilitySummaries(view?.api, data, t)
  usePageProgress(
    (route.tab === 'skills' && skillsWorkspace === null) ||
      (!!view && view.state.loading && view.state.connection === 'loading'),
  )
  // A capability that moved to settings: its old link opens the page there, once. A link the app
  // starts with mounts this page before the workbench has finished starting, so wait for that.
  const moved = route.settings
  useEffect(() => {
    if (!moved) return
    const timer = setTimeout(() => {
      openPlugins('plugins')
      data.openSettings(moved)
    })
    return () => clearTimeout(timer)
  }, [moved, data])
  const pending = usePendingReviews(view?.api)
  const pendingBadge = useBadgePresence(pending)
  // The review panel stays mounted while hidden, so showing it again does not remount the inbox.
  // Re-read it then, or drafts the agent made meanwhile stay missing although the entry counts them.
  const reviewShown = useRef(false)
  useEffect(() => {
    if (route.tab !== 'review') return
    if (reviewShown.current) window.dispatchEvent(new Event('agnes:candidates-changed'))
    reviewShown.current = true
  }, [route.tab])
  const channelsAvailable = useChannelsAvailable(data, view?.state.installed)
  const appliedRouteKind = useRef<string | undefined>()
  useEffect(() => {
    if (!view || route.tab !== 'market' || !route.kind) {
      appliedRouteKind.current = undefined
      return
    }
    // selectTab saves the outgoing filters and restores the incoming ones. Apply the link only
    // after that transition so we never overwrite the installed list's remembered kind.
    if (view.tab !== 'discover' || appliedRouteKind.current === route.kind) return
    appliedRouteKind.current = route.kind
    if (view.kind !== route.kind) {
      view.kind = route.kind
      view.render()
    }
  }, [route.kind, route.tab, view])
  const visibleTabs = useMemo(
    () => (channelsAvailable.available ? PLUGIN_TABS : PLUGIN_TABS.filter((id) => id !== 'channels')),
    [channelsAvailable.available],
  )
  const computerUse = useMemo(() => createComputerUsePaneController({ call: data.call }), [data])
  useEffect(() => () => computerUse.dispose(), [computerUse])
  // Only the two package tabs change which filters and operations the controller exposes.
  const listed = view?.tab
  const wanted = route.tab === 'market' ? 'discover' : route.tab === 'plugins' ? 'installed' : undefined
  const selectTab = view?.selectTab
  useEffect(() => {
    if (!selectTab || !wanted || !listed || listed === wanted) return
    let current = true
    // Switching lists makes the controller commit; let this commit finish first.
    queueMicrotask(() => {
      if (current) void selectTab(wanted)
    })
    return () => {
      current = false
    }
  }, [selectTab, listed, wanted])
  const canInstall = view?.canPrepare('packages.install') ?? false
  // A re-read of the plugin list revokes effects until it ends. Skills and external tools have their
  // own list and save through their own API, so only the permission itself decides their controls.
  const canManageResources = view?.canPrepare('packages.activate') ?? false
  const creatorPrompt = view?.settingsText('creatorPrompt')
  const actionLabel = actionText('install')
  const action = (
    <Menu
      label={actionLabel}
      tone="text"
      trigger={
        <Button
          appearance="secondary"
          id="install-source"
          className="plugins-page-primary"
          icon={<Icon name="plus" />}
          data-testid="plugin-add-more"
        >
          {actionLabel}
        </Button>
      }
      items={[
        {
          id: 'source',
          testId: 'plugin-install-source',
          label: actionText('fromSource'),
          disabled: !canInstall,
          disabledReason: t('add.forbidden'),
          onSelect: () => view?.openSourceDialog('install'),
        },
        {
          id: 'creator',
          testId: 'plugin-creator',
          label: actionText('withAgent'),
          onSelect: () => location.assign(sessionStartUrl(undefined, creatorPrompt)),
        },
      ]}
    />
  )
  const packageNameOf = (id: string) => {
    if (id.startsWith('resource:')) {
      return view?.state.externalPackages?.find((entry) =>
        entry.resources.some((row) => `resource:${row.resourceId}` === id && row.state === 'present'),
      )?.name
    }
    const item = view?.state.installed.find((entry) => entry.id === id)
    return item
      ? resolvePluginMetadata(item.metadata, view?.locale.getSnapshot() ?? 'en')?.displayName
      : undefined
  }
  const skillInstallSource = sourceImport ?? marketSkillInstall?.source
  const body = (tab: PluginTab) =>
    tab === 'skills' && skillsWorkspace === null ? null : tab === 'skills' && skillsWorkspace === false ? (
      <Banner tone="error">{t('resource.failed')}</Banner>
    ) : tab === 'channels' ? (
      <ChannelsPanel
        data={data}
        view={view}
        installedChannels={channelsAvailable.installedChannels}
        active={route.tab === 'channels'}
      />
    ) : tab === 'skills' ? (
      <SkillMarketTab
        segment={segment ?? 'market'}
        skillMarket={skillMarket}
        view={view}
        t={t}
        onInstallEntry={(entry) => {
          if (entry.source) setMarketSkillInstall(entry)
        }}
        installedPanel={
          <ResourcesTab
            tab="skills"
            active={route.tab === 'skills'}
            actionsHost={actionsHost}
            t={t}
            workspaceId={typeof skillsWorkspace === 'string' ? skillsWorkspace : undefined}
            canSave={canManageResources}
            packageRevision={view?.state.externalPackages}
            packageName={packageNameOf}
            onSkillsChanged={() => void skillMarket.load(false)}
          />
        }
      />
    ) : tab === 'mcp' ? (
      <ResourcesTab
        tab={tab}
        active={route.tab === tab}
        actionsHost={actionsHost}
        t={t}
        workspaceId={undefined}
        canSave={canManageResources}
        packageRevision={view?.state.externalPackages}
        packageName={packageNameOf}
      />
    ) : !view ? null : tab === 'plugins' ? (
      <PluginsTab view={view} t={t} summaries={summaries} />
    ) : tab === 'review' ? (
      <ReviewTab view={view} t={t} pending={pending} sources={sources} />
    ) : (
      <MarketTab view={view} t={t} />
    )
  const retainedBody = (tab: PluginTab) => {
    // Resource tabs mount lazily on first visit and stay mounted afterward so scroll and filter state survive.
    if (tab === 'skills' || tab === 'mcp' || tab === 'channels')
      return mountedResourceTabs.current.has(tab) ? body(tab) : null
    const ready = tab === 'market' ? listed === 'discover' : tab === 'plugins' ? listed === 'installed' : true
    if (tab === route.tab && ready) panels.current.set(tab, body(tab))
    return panels.current.get(tab)
  }
  if (configure && exactRow && route.tab === 'plugins' && !rejected) {
    return (
      <>
        <div ref={host} hidden />
        <HomePageFrame
          id="plugins"
          title={installed && admin ? view?.nameOf(installed) : configure.entry.packageId}
          breadcrumb={
            <Button ref={configBack} appearance="ghost" htmlType="button" onClick={exactRow.onMissing}>
              {pluginUiLabels().back}
            </Button>
          }
        >
          {configurable && admin ? (
            <PluginRowConfiguration
              key={configure.entry.key}
              context={admin}
              packageId={configure.target.packageId}
              target={exactRow}
            />
          ) : (
            <p role="status">{t('resource.loading')}</p>
          )}
        </HomePageFrame>
      </>
    )
  }
  return (
    <>
      {/* The controller draws nothing here; it needs a connected node to own while it lives. */}
      <div ref={host} hidden />
      {view && skillInstallSource && (
        <SkillInstallDialog
          view={view}
          initialSource={skillInstallSource}
          enable={Boolean(
            !sourceImport &&
              marketSkillInstall &&
              view.canEffect('packages.trust') &&
              view.canEffect('packages.activate'),
          )}
          onBeforeCommit={
            !sourceImport && marketSkillInstall
              ? (() => {
                  const existing = skillMarket.installedFor(marketSkillInstall)
                  return existing?.sourceIdentity.scope === 'user'
                    ? () => removeUserSkillForUpdate(existing)
                    : undefined
                })()
              : undefined
          }
          onInstalled={() => {
            if (!sourceImport && marketSkillInstall) {
              const existing = skillMarket.installedFor(marketSkillInstall)
              recordMarketSkillVersion(
                marketSkillInstall.id,
                marketSkillInstall.version,
                existing?.resourceId,
              )
              void skillMarket.load(false)
            }
          }}
          t={t}
          onClose={() => {
            if (sourceImport) closeSourceImport()
            else if (marketSkillInstall) setMarketSkillInstall(null)
          }}
        />
      )}
      {
        <HomePageFrame
          id="plugins"
          pushTitle={context.t('home.entry.plugins')}
          title={context.t('home.entry.plugins')}
          actions={
            <div ref={setActionsHost} className="plugins-page-action-slot">
              {route.tab === 'channels' && (
                <IconButton
                  name="refresh-cw"
                  label={t('refresh')}
                  data-testid="plugins-refresh"
                  onClick={() => {
                    void view?.refresh()
                    channelsChanged()
                    channelsAvailable.refresh()
                  }}
                />
              )}
              {route.tab === 'plugins' || route.tab === 'market' ? action : null}
            </div>
          }
        >
          <PluginsPushPages
            route={route}
            view={view}
            skillMarket={skillMarket}
            onInstallSkill={(entry) => {
              if (entry.source) setMarketSkillInstall(entry)
            }}
            t={t}
            summaries={summaries}
            computerUse={() => computerUse.renderCapability()}
          />
          {view && <PluginStatus view={view} t={t} data={data} />}
          <ScrollTabs
            className="plugins-page-tabs"
            label={t('tabs.aria')}
            activeKey={route.tab}
            onChange={changeTab}
            items={visibleTabs.map((id) => ({
              key: id,
              label:
                id === 'review' ? (
                  <span data-testid="plugins-tab-review">
                    {t('tab.review')}
                    <Count
                      value={pendingBadge.value}
                      label={t('tab.reviewCount', { count: pendingBadge.value })}
                      aria-hidden={pendingBadge.leaving || undefined}
                      data-badge-motion={pendingBadge.leaving ? 'leaving' : 'entering'}
                    />
                  </span>
                ) : (
                  <span data-testid={`plugins-tab-${id}`}>{t(`tab.${id}`)}</span>
                ),
              children: (
                <div
                  className="plugins-page-panel"
                  data-plugin-tab={id}
                  ref={(node) => {
                    if (!node) return
                    const inactive = id !== route.tab
                    if (node.inert !== inactive) node.inert = inactive
                    if (!inactive) panelMounted.current()
                  }}
                  hidden={id !== route.tab}
                >
                  {retainedBody(id)}
                </div>
              ),
            }))}
          />
          {route.tab === 'channels' && !channelsAvailable.available && (
            <div className="plugins-page-panel" data-testid="channels-install-guidance">
              {channelsAvailable.loading ? (
                <SettingsState tone="loading">{t('channels.loading')}</SettingsState>
              ) : (
                <EmptyState
                  icon={<Icon name="puzzle" size={48} />}
                  title={t('channels.empty.title')}
                  description={t('channels.empty.description')}
                  actions={
                    <Button
                      appearance="primary"
                      data-testid="channels-browse-market"
                      onClick={() => openPlugins('market', undefined, { kind: 'channel' })}
                    >
                      {t('channels.empty.cta')}
                    </Button>
                  }
                />
              )}
            </div>
          )}
        </HomePageFrame>
      }
    </>
  )
}
