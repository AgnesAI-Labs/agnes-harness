import { homeNavigation } from '@agnes/web-client'

export const PLUGIN_TABS = ['plugins', 'channels', 'skills', 'mcp', 'review'] as const
export type PluginTab = (typeof PLUGIN_TABS)[number]
export type PluginSegment = 'market' | 'installed'
export const DEFAULT_SEGMENT: Readonly<Partial<Record<PluginTab, PluginSegment>>> = {
  plugins: 'market',
  skills: 'market',
}
/** Built-in capabilities that are not packages; each opens a detail whose settings tab holds its configuration. */
export const CAPABILITIES = ['search', 'computer-use', 'subagents'] as const
export type Capability = (typeof CAPABILITIES)[number]
export type PluginsRoute = Readonly<{
  tab: PluginTab
  segment?: PluginSegment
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

/**
 * `?page=plugins&tab=<tab>&segment=<market|installed>`.
 * Legacy `?tab=market` redirects into `?tab=plugins&segment=market`.
 * Legacy `tab=plugins.<capability>` opens the built-in as a pushed page (`view=<capability>`).
 */
export function pluginsRoute(selection: unknown): PluginsRoute {
  const record = selection as { tab?: unknown; segment?: unknown } | undefined
  const raw = record?.tab
  const segment = parseSegment(record?.segment)
  if (typeof raw !== 'string') return { tab: 'plugins', ...(segment ? { segment } : {}) }
  if (raw === 'market') return { tab: 'plugins', segment: 'market' }
  if (raw.startsWith(CAPABILITY_PREFIX)) {
    const id = raw.slice(CAPABILITY_PREFIX.length)
    const capability = CAPABILITIES.find((known) => known === id)
    if (capability) return { tab: 'plugins', capability }
    const settings = Object.hasOwn(MOVED_TO_SETTINGS, id) ? MOVED_TO_SETTINGS[id] : undefined
    return settings ? { tab: 'plugins', settings } : { tab: 'plugins' }
  }
  const tab = PLUGIN_TABS.find((id) => id === raw) ?? 'plugins'
  return { tab, ...(segment && (tab === 'plugins' || tab === 'skills') ? { segment } : {}) }
}

export function openPlugins(tab: PluginTab, segment?: PluginSegment): void {
  homeNavigation.open('plugins', segment ? { tab, segment } : { tab })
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
        | 'mcp-market'
        | 'skill-market'
        | 'skill'
        | 'mcp'
        | 'review'
        | 'run'
        | 'install'
      id: string
    }>
  | Readonly<{ kind: 'add-plugin' | 'add-mcp' | 'operations' | 'search-engine' }>

const ITEM_KINDS = [
  'plugin',
  'external',
  'external-enable',
  'external-disable',
  'market',
  'mcp-market',
  'skill-market',
  'skill',
  'mcp',
  'review',
  'run',
  'install',
] as const
const FORM_KINDS = ['add-plugin', 'add-mcp', 'operations', 'search-engine'] as const

/** The route segment for a page: `search`, `plugin:<id>`, `mcp-market:<id>`, `add-plugin`. */
export function pluginPageId(page: PluginPage): string {
  if (page.kind === 'capability') return page.id
  return 'id' in page ? `${page.kind}:${page.id}` : page.kind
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
    case 'capability':
    case 'plugin':
    case 'external':
    case 'external-enable':
    case 'external-disable':
    case 'market':
    case 'mcp-market':
      return 'plugins'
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
