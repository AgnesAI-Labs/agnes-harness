import type { SkillFeedEntry } from '@agnes/resource-control-web/types'
import { usePushStack } from '@agnes/web-ui'
import { type ReactNode, useEffect } from 'react'
import type { PluginView } from './admin-view.js'
import { CapabilityDetail } from './capabilities.js'
import { ExternalLifecyclePage } from './external-lifecycle.js'
import { ExternalPackagePages } from './external-packages.js'
import { InstallReviewPage } from './install-page.js'
import { McpMarketPages } from './mcp-market-page.js'
import { PluginPages } from './plugin-pages.js'
import {
  CAPABILITIES,
  DEFAULT_SEGMENT,
  openPlugins,
  type PluginsRoute,
  plainPluginsAddress,
  pluginPage,
  pluginPageTab,
} from './route.js'
import { SkillMarketPages } from './skill-market-page.js'
import type { CapabilitySummaries } from './summaries.js'
import type { useMcpMarket } from './use-mcp-market.js'
import type { useSkillMarket } from './use-skill-market.js'

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string

/**
 * The pages pushed over the plugins page: the built-ins' details, the controller's detail and add
 * form, and the review of a checked install (skills, MCP and drafts declare theirs in their own tabs). It also keeps the address honest:
 * an older built-in link opens its page, a page shows under the tab it belongs to, and a page this
 * one does not know is left.
 */
export function PluginsPushPages({
  route,
  view,
  mcp,
  skillMarket,
  onInstallSkill,
  t,
  summaries,
  computerUse,
}: {
  route: PluginsRoute
  view: PluginView | undefined
  mcp?: ReturnType<typeof useMcpMarket>
  skillMarket?: ReturnType<typeof useSkillMarket>
  onInstallSkill?: (entry: SkillFeedEntry) => void
  t: Text
  summaries: CapabilitySummaries
  /** Drawn only while the computer-use page is open. */
  computerUse(): ReactNode
}) {
  const pages = usePushStack()
  // An older link names a built-in by its tab: put the list's address in its place and open the
  // built-in over it, so back returns to the list.
  const linked = route.capability
  const openPage = pages.open
  useEffect(() => {
    if (!linked) return
    history.replaceState(history.state, '', plainPluginsAddress(location.href))
    openPlugins('plugins')
    openPage(linked)
  }, [linked, openPage])
  const top = pages.stack.at(-1)
  const topPage = top ? pluginPage(top) : undefined
  const topTab = topPage ? pluginPageTab(topPage) : undefined
  const leave = pages.back
  const listed = view?.tab
  const wanted =
    topPage?.kind === 'plugin'
      ? 'installed'
      : topPage?.kind === 'market'
        ? 'discover'
        : route.tab === 'plugins' && (route.segment ?? DEFAULT_SEGMENT.plugins) === 'market'
          ? 'discover'
          : 'installed'
  const selectTab = view?.selectTab
  useEffect(() => {
    if (!selectTab || !listed || listed === wanted) return
    let current = true
    // Switching lists makes the controller commit; let this commit finish first.
    queueMicrotask(() => {
      if (current) void selectTab(wanted)
    })
    return () => {
      current = false
    }
  }, [selectTab, listed, wanted])
  useEffect(() => {
    if (top && !topPage) leave()
    else if (topTab && topTab !== route.tab) {
      const url = new URL(location.href)
      url.searchParams.set('tab', topTab)
      history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`)
      openPlugins(topTab)
    }
  }, [top, topPage, topTab, route.tab, leave])
  return (
    <>
      {CAPABILITIES.map((capability) => (
        <CapabilityDetail
          key={capability}
          capability={capability}
          view={view}
          t={t}
          summary={summaries[capability]}
          computerUse={
            capability === 'computer-use' && pages.stack.includes(capability) ? computerUse() : null
          }
        />
      ))}
      <PluginPages view={view} />
      {mcp && <McpMarketPages mcp={mcp} t={t} />}
      {skillMarket && onInstallSkill && (
        <SkillMarketPages skillMarket={skillMarket} view={view} t={t} onInstall={onInstallSkill} />
      )}
      <ExternalPackagePages view={view} t={t} />
      <ExternalLifecyclePage view={view} t={t} />
      <InstallReviewPage view={view} />
    </>
  )
}
