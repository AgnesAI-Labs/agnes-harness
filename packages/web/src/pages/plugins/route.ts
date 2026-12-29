import { PLUGIN_KINDS, type PluginKind } from '@agnes/web-admin/admin/plugins/control-panel'
import { homeNavigation } from '@agnes/web-client'
import { searchParamRoute } from '@agnes/web-ui'

export const PLUGIN_TABS = ['plugins', 'market', 'skills', 'mcp', 'channels', 'review'] as const
export type PluginTab = (typeof PLUGIN_TABS)[number]
export type PluginSegment = 'market' | 'installed'
export const DEFAULT_SEGMENT: Readonly<Partial<Record<PluginTab, PluginSegment>>> = {
  skills: 'market',
}
/** Built-in capabilities that are not packages; each opens a detail whose settings tab holds its configuration. */
export const CAPABILITIES = ['search', 'subagents'] as const
export type Capability = (typeof CAPABILITIES)[number]
export type PluginsRoute = Readonly<{
  tab: PluginTab
  segment?: PluginSegment
  kind?: PluginKind
  capability?: Capability
  settings?: string
}>

const CAPABILITY_PREFIX = 'plugins.'
const MOVED_TO_SETTINGS: Readonly<Record<string, string>> = {
  execution: 'models',
  memory: 'general',
  context: 'general',
}

function parseSegment(raw: unknown): PluginSegment | undefined {
  return raw === 'market' || raw === 'installed' ? raw : undefined
}

function parseKind(raw: unknown): PluginKind | undefined {
  return typeof raw === 'string' ? PLUGIN_KINDS.find((known) => known === raw) : undefined
}

/**
 * `?page=plugins&tab=<tab>` (plus `&segment=<market|installed>` on `tab=skills` and `&kind=<kind>` on `tab=market`).
 * Legacy `tab=plugins.<capability>` opens the built-in as a pushed page (`view=<capability>`).
 */
export function pluginsRoute(selection: unknown): PluginsRoute {
  const record = selection as { tab?: unknown; segment?: unknown; kind?: unknown } | undefined
  const raw = record?.tab
  const segment = parseSegment(record?.segment)
  const kind = parseKind(record?.kind)
  if (typeof raw !== 'string') return { tab: 'plugins' }
  if (raw.startsWith(CAPABILITY_PREFIX)) {
    const id = raw.slice(CAPABILITY_PREFIX.length)
    const capability = CAPABILITIES.find((known) => known === id)
    if (capability) return { tab: 'plugins', capability }
    const settings = Object.hasOwn(MOVED_TO_SETTINGS, id) ? MOVED_TO_SETTINGS[id] : undefined
    return settings ? { tab: 'plugins', settings } : { tab: 'plugins' }
  }
  const tab = PLUGIN_TABS.find((id) => id === raw) ?? 'plugins'
  return {
    tab,
    ...(segment && tab === 'skills' ? { segment } : {}),
    ...(kind && tab === 'market' ? { kind } : {}),
  }
}

export function openPlugins(
  tab: PluginTab,
  segment?: PluginSegment,
  options?: Readonly<{ kind?: PluginKind }>,
): void {
  homeNavigation.open('plugins', {
    tab,
    ...(segment ? { segment } : {}),
    ...(options?.kind ? { kind: options.kind } : {}),
  })
}

/** The address parameter that names the pages pushed over the plugins page. */
export const PLUGIN_VIEW_PARAM = 'view'

export type PluginPage =
  | Readonly<{ kind: 'capability'; id: Capability }>
  | Readonly<{
      kind:
        | 'plugin'
        | 'external'
        | 'external-enable'
        | 'external-disable'
        | 'market'
        | 'market-overview'
        | 'skill-market'
        | 'skill'
        | 'mcp'
        | 'review'
        | 'run'
        | 'install'
      id: string
    }>
  | Readonly<{ kind: 'computer-control' | 'add-plugin' | 'add-mcp' | 'operations' | 'search-engine' }>

const ITEM_KINDS = [
  'plugin',
  'external',
  'external-enable',
  'external-disable',
  'market',
  'market-overview',
  'skill-market',
  'skill',
  'mcp',
  'review',
  'run',
  'install',
] as const
const FORM_KINDS = ['computer-control', 'add-plugin', 'add-mcp', 'operations', 'search-engine'] as const

/** The route segment for a page: `search`, `plugin:<id>`, `skill-market:<id>`, `add-plugin`. */
export function pluginPageId(page: PluginPage): string {
  if (page.kind === 'capability') return page.id
  return 'id' in page ? `${page.kind}:${page.id}` : page.kind
}

export function openInstalledPluginDetail(id: string): void {
  openPlugins('plugins')
  const href = searchParamRoute(PLUGIN_VIEW_PARAM).href([pluginPageId({ kind: 'plugin', id })])
  history.replaceState(history.state, '', href)
}

/** The page a route segment names, or undefined for one this page does not know. */
export function pluginPage(segment: string): PluginPage | undefined {
  const capability = CAPABILITIES.find((id) => id === segment)
  if (capability) return { kind: 'capability', id: capability }
  const form = FORM_KINDS.find((kind) => kind === segment)
  if (form) return { kind: form }
  const colon = segment.indexOf(':')
  if (colon < 1 || colon === segment.length - 1) return undefined
  const kind = ITEM_KINDS.find((known) => known === segment.slice(0, colon))
  return kind ? { kind, id: segment.slice(colon + 1) } : undefined
}

/** The tab a page is opened from; its list stays under it. Undefined keeps the current tab. */
export function pluginPageTab(page: PluginPage): PluginTab | undefined {
  switch (page.kind) {
    case 'computer-control':
    case 'capability':
    case 'plugin':
    case 'external':
    case 'external-enable':
    case 'external-disable':
      return 'plugins'
    case 'market-overview':
    case 'market':
      return 'market'
    case 'skill':
    case 'skill-market':
    case 'run':
      return 'skills'
    case 'mcp':
    case 'add-mcp':
      return 'mcp'
    case 'review':
      return 'review'
    default:
      return undefined
  }
}

export function plainPluginsAddress(href: string): string {
  const url = new URL(href)
  url.searchParams.set('tab', 'plugins')
  url.searchParams.delete(PLUGIN_VIEW_PARAM)
  return `${url.pathname}${url.search}${url.hash}`
}
