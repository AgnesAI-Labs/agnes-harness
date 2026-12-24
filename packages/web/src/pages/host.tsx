import { NAVIGATION_CARD_LIMITS } from '@agnes/protocol'
import type { PluginAdminSources } from '@agnes/web-admin/admin/plugins/admin'
import {
  homeEntries,
  homeNavigation,
  type LocaleService,
  resolveHomeEntry,
  withoutOwnerOnly,
} from '@agnes/web-client'
import {
  createDocumentLocaleSource,
  createRegionHost,
  createRegionRenderer,
  preserveRouteParams,
  RegionErrorBoundary,
  type SnapshotSource,
  UiLocaleProvider,
  type UiLocaleSource,
} from '@agnes/web-ui'
import { lazy, Suspense, useEffect, useRef, useSyncExternalStore } from 'react'
import { backendFrame } from '../backends/frame-context.js'
import { isDraftRoute, skillsWorkspaceId } from '../backends/local-route.js'
import { localLocationUrl } from '../backends/local-workbench-bus.js'
import { registerChannelCaller } from '../channels/draft-channel-state.js'
import { pluginUiEntries } from '../declarative-ui/entries.js'
import { PluginUiContent, returnPluginUiFocus } from '../declarative-ui/presentation.js'
import { channelDialogState } from './channel-dialog-state.js'
import { isBuiltinHomeEntry } from './entries.js'
import { useWorkLaunchQuiet, workLaunch } from './work-launch.js'

const LazyChannelDialogHost = lazy(() =>
  import('./channel-dialog.js').then((module) => ({ default: module.ChannelDialogHost })),
)

function ChannelDialogPortal({
  data,
  authScope,
  openConversation,
}: {
  data: HomePageData
  authScope?: (() => string) | undefined
  openConversation?: ((sessionId: string) => void) | undefined
}) {
  const request = useSyncExternalStore(channelDialogState.subscribe, channelDialogState.getSnapshot)
  if (!request) return null
  return (
    <RegionErrorBoundary region="channel-dialog">
      <Suspense fallback={null}>
        <LazyChannelDialogHost data={data} authScope={authScope} openConversation={openConversation} />
      </Suspense>
    </RegionErrorBoundary>
  )
}

/**
 * What the workbench hands a built-in home page as `context.data`. Plugin pages receive it too but
 * should use their own client services; this shape is not part of the public contract.
 */
export type HomePageData = Readonly<{
  /** A daemon RPC through the page's connection. */
  call<T = unknown>(method: string, params: unknown): Promise<T>
  /** The selected session, for panels scoped to it. */
  sessionId(): string | undefined
  requestProfileApproval?(result: unknown): void
  channelCall?<T = unknown>(method: string, params: unknown): Promise<T>
  /** Open the settings dialog at one of its sections. */
  openSettings(section: string): void
  /** The selected workspace's path when it is available; agent launches start there instead of the launcher's. */
  selectedWorkspace?(): string | undefined
  /** Start a new session draft with this text in the composer. */
  startDraft(prompt?: string): void
  /** What this browser has loaded of each plugin, for the plugins page's run state. */
  plugins?: Pick<PluginAdminSources, 'actualSlots' | 'runtime'> & {
    /** Undefined selects profile skills, null waits for selection, and false marks an unresolved scope. */
    skillsWorkspace?: SnapshotSource<string | undefined | null | false>
  }
}>

const pluginData = new WeakMap<HomePageData, HomePageData>()
/** What a plugin's page gets as `data`: the same, with the owner-only methods refused on its calls. */
export function pluginPageData(data: HomePageData): HomePageData {
  let view = pluginData.get(data)
  if (!view) {
    view = Object.freeze({
      ...data,
      call: withoutOwnerOnly(data.call) as HomePageData['call'],
      ...(data.channelCall
        ? { channelCall: withoutOwnerOnly(data.channelCall) as HomePageData['call'] }
        : {}),
    })
    pluginData.set(data, view)
  }
  return view
}

/** The entry the user asked for and that is still registered, showing or not. */
function requestedHomeEntry() {
  const requested = homeNavigation.getSnapshot()
  return requested?.pageRef
    ? resolveHomeEntry(requested.pageRef)
    : requested
      ? homeEntries.get(requested.id)
      : undefined
}

/** The entry whose page is showing; a quiet launch keeps its page mounted but out of sight. */
export const activeHomeEntry = () => (workLaunch.quiet() ? undefined : requestedHomeEntry())

/** Calls `listener` whenever `activeHomeEntry` can change: a navigation, or a launch surfacing or ending. */
export function watchActiveHomeEntry(listener: () => void): () => void {
  const stops = [homeNavigation.subscribe(listener), workLaunch.subscribe(listener)]
  return () => {
    for (const stop of stops) stop()
  }
}

export function HomePageHost({
  locale,
  source,
  data,
  onActive,
}: {
  locale: LocaleService
  /** Panels written for the admin surfaces read their own catalogs in the document's language. */
  source: UiLocaleSource
  data: HomePageData
  onActive(id: string | undefined): void
}) {
  useSyncExternalStore(homeEntries.subscribe, homeEntries.getSnapshot)
  const requested = useSyncExternalStore(homeNavigation.subscribe, homeNavigation.getSnapshot)
  const { sidebar } = useSyncExternalStore(pluginUiEntries.subscribe, pluginUiEntries.getSnapshot)
  const priorSidebar = useRef(sidebar)
  useEffect(() => {
    const closed = priorSidebar.current
    priorSidebar.current = sidebar
    if (
      closed &&
      !sidebar &&
      !pluginUiEntries.isCurrent(closed.entry) &&
      document.activeElement === document.body
    )
      returnPluginUiFocus(closed.trigger, document.getElementById('sidebar-toggle'))
  }, [sidebar])
  const entry = requestedHomeEntry()
  // A synchronous unload/reload can be batched into one render. A new registration owns a new
  // component lifetime even when it reuses the same ID and component function.
  const mounted = useRef({ entry, version: 0 })
  if (mounted.current.entry !== entry) mounted.current = { entry, version: mounted.current.version + 1 }
  // Detaching an iframe discards its browsing context, even if the element is later reused.
  const retainedMhs = useRef<typeof mounted.current | undefined>(undefined)
  if (
    entry?.id === 'mhs' &&
    isBuiltinHomeEntry(entry) &&
    document.documentElement.hasAttribute('data-agh-desktop-chrome')
  ) {
    if (retainedMhs.current?.entry !== entry) retainedMhs.current = mounted.current
  } else if (retainedMhs.current && homeEntries.get('mhs') !== retainedMhs.current.entry) {
    retainedMhs.current = undefined
  }
  const retained = retainedMhs.current
  const RetainedMhsPage = retained?.entry?.component
  const quiet = useWorkLaunchQuiet()
  const active = sidebar ? 'declarative:sidebar' : quiet ? undefined : entry?.id
  useEffect(() => onActive(active), [active, onActive])
  const Page = entry?.component
  return (
    <UiLocaleProvider source={source}>
      {entry && Page && entry !== retained?.entry && (
        <RegionErrorBoundary key={`${entry.id}:${mounted.current.version}`} region={`home-page-${entry.id}`}>
          <Page
            context={{
              t: (key, vars) => locale.t(key, vars),
              data: isBuiltinHomeEntry(entry) ? data : pluginPageData(data),
              ...(requested?.selection === undefined ? {} : { selection: requested.selection }),
            }}
          />
        </RegionErrorBoundary>
      )}
      {RetainedMhsPage && (
        <div key={retained?.version} className="retained-mhs-page" hidden={active !== 'mhs'}>
          <RegionErrorBoundary region="home-page-mhs">
            <RetainedMhsPage context={{ t: (key, vars) => locale.t(key, vars), data }} />
          </RegionErrorBoundary>
        </div>
      )}
      {sidebar && (
        <article className="home-page declarative-ui-sidebar-page">
          <PluginUiContent
            key={sidebar.entry.key}
            entry={sidebar.entry}
            onBack={() => {
              pluginUiEntries.close('sidebar')
              returnPluginUiFocus(sidebar.trigger, document.getElementById('sidebar-toggle'))
            }}
          />
        </article>
      )}
    </UiLocaleProvider>
  )
}

/**
 * Show the selected home entry's page in `container`. While a page shows, `main` carries
 * `data-home-page="<id>"`: the stylesheet hides the conversation, docks and composer behind it.
 */
export function mountHomePages(
  container: HTMLElement,
  options: {
    locale: LocaleService
    data: HomePageData
    channelAuthScope?: () => string
    openChannelConversation?(sessionId: string): void
    onChange?(id: string | undefined): void
  },
): { dispose(): void } {
  const main = container.closest('main')
  const onActive = (id: string | undefined) => {
    container.hidden = !id
    if (id) main?.setAttribute('data-home-page', id)
    else main?.removeAttribute('data-home-page')
    options.onChange?.(id)
  }
  const root = createRegionRenderer(container)
  const documentLocale = createDocumentLocaleSource({})
  const dialogContainer = createRegionHost(document.body, 'div')
  const dialogRoot = createRegionRenderer(dialogContainer)
  dialogRoot.render(
    <UiLocaleProvider source={documentLocale.source}>
      <ChannelDialogPortal
        data={options.data}
        authScope={options.channelAuthScope}
        openConversation={options.openChannelConversation}
      />
    </UiLocaleProvider>,
  )
  const render = () =>
    root.render(
      <HomePageHost
        locale={options.locale}
        source={documentLocale.source}
        data={options.data}
        onActive={onActive}
      />,
    )
  render()
  const stopLocale = options.locale.subscribe(render)
  const stopChannelCaller = options.data.channelCall
    ? registerChannelCaller(options.data.channelCall)
    : undefined
  return {
    dispose() {
      stopChannelCaller?.()
      dialogRoot.unmount()
      dialogContainer.remove()
      stopLocale()
      documentLocale.dispose()
      root.unmount()
      onActive(undefined)
    },
  }
}

const LEGACY_PAGES: Readonly<Record<string, string>> = {
  'business-agents': 'agents',
  'business-agent': 'agents',
  'agent-fde': 'agents',
  fde: 'agents',
}

const PAGE_ID = /^[a-z][a-z0-9.-]*$/
const ROUTE_TAB_ID = /^[a-z][a-z0-9._-]{0,127}$/u
const HOME_SELECTION_STATE_KEY = 'aghHomeSelection'
const utf8Encoder = new TextEncoder()

type SavedHomeSelection = Readonly<{ pageRef: string; selection: unknown }>

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function cloneBoundedSelection(value: unknown): unknown {
  if (value === undefined) return undefined
  try {
    const serialized = JSON.stringify(value)
    if (typeof serialized !== 'string') return undefined
    if (utf8Encoder.encode(serialized).byteLength > NAVIGATION_CARD_LIMITS.maxSelectionBytes) return undefined
    return structuredClone(value)
  } catch {
    return undefined
  }
}

function readSavedHomeSelection(state: unknown, pageRef: string): unknown {
  if (!isPlainRecord(state)) return undefined
  const saved = state[HOME_SELECTION_STATE_KEY]
  if (!isPlainRecord(saved)) return undefined
  if (saved.pageRef !== pageRef || !Object.hasOwn(saved, 'selection') || saved.selection === undefined)
    return undefined
  return cloneBoundedSelection(saved.selection)
}

function sameSavedHomeSelection(state: unknown, next: SavedHomeSelection | undefined): boolean {
  const current = isPlainRecord(state) ? state[HOME_SELECTION_STATE_KEY] : undefined
  if (next === undefined) return current === undefined
  if (!isPlainRecord(current) || current.pageRef !== next.pageRef) return false
  try {
    return JSON.stringify(current.selection) === JSON.stringify(next.selection)
  } catch {
    return false
  }
}

function mergeHistoryState(
  patch?: Readonly<Record<string, unknown>>,
  omitKeys?: readonly string[],
): Record<string, unknown> {
  const base: Record<string, unknown> = isPlainRecord(history.state) ? { ...history.state } : {}
  if (omitKeys) {
    for (const key of omitKeys) delete base[key]
  }
  if (patch) {
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete base[key]
      else base[key] = value
    }
  }
  return base
}

/**
 * Keep `?page=<id>` (and `&tab=<name>` when the selection names a tab) in step with the requested
 * page. A link that names a page opens it once its entry registers.
 */
export function bindHomeRouting(): () => void {
  let restoring = false
  let skillsWorkspace: string | undefined
  const readLocation = () => {
    const params = new URLSearchParams(location.search)
    if (!backendFrame() && params.has('remote')) return
    pluginUiEntries.close('sidebar')
    const page = params.get('page')
    restoring = true
    try {
      if (page && PAGE_ID.test(page)) {
        const tab = params.get('tab')
        const segment = params.get('segment')
        const kind = params.get('kind')
        const owner = params.get('pagePackage')
        const destination = !owner && Object.hasOwn(LEGACY_PAGES, page) ? (LEGACY_PAGES[page] ?? page) : page
        const nextWorkspace = skillsWorkspaceId(params)
        const sameWorkspace = skillsWorkspace === nextWorkspace
        skillsWorkspace = nextWorkspace
        if (destination !== page) {
          const url = new URL(location.href)
          url.searchParams.set('page', destination)
          history.replaceState(history.state, '', preserveRouteParams(url))
        }
        const ref = owner ? `${owner}#${destination}` : undefined
        const current = homeNavigation.getSnapshot()
        const saved = ref ? readSavedHomeSelection(history.state, ref) : undefined
        const selection =
          saved !== undefined
            ? saved
            : tab || segment || (!ref && kind)
              ? {
                  ...(tab ? { tab } : {}),
                  ...(segment ? { segment } : {}),
                  ...(!ref && kind ? { kind } : {}),
                }
              : undefined
        const sameSelection = JSON.stringify(current?.selection) === JSON.stringify(selection)
        // The settings address can traverse history without changing the page underneath it.
        if (sameWorkspace && current?.id === destination && current.pageRef === ref && sameSelection) return
        if (ref) homeNavigation.openRef(ref, selection)
        else homeNavigation.open(destination, selection)
      } else homeNavigation.close()
    } finally {
      restoring = false
    }
  }
  readLocation()
  const stop = homeNavigation.subscribe(() => {
    if (restoring) return
    const requested = homeNavigation.getSnapshot()
    // App defaults are transient presentation, not explicit URL/user choices.
    if ((requested?.selection as { applicationDefault?: string } | undefined)?.applicationDefault) return
    pluginUiEntries.close('sidebar')
    const url = localLocationUrl()
    const before = url.href
    const scopedSkills = skillsWorkspaceId(url.searchParams)
    const isPluginPage = Boolean(requested?.pageRef)
    const selection = isPlainRecord(requested?.selection) ? requested.selection : undefined
    const tab = selection?.tab
    const segment = selection?.segment
    const kind = selection?.kind
    const urlTab = typeof tab === 'string' && (!isPluginPage || ROUTE_TAB_ID.test(tab)) ? tab : undefined
    const urlSegment =
      typeof segment === 'string' && (!isPluginPage || segment === 'market' || segment === 'installed')
        ? segment
        : undefined
    // A page opened inside a page (`view=…`) belongs to that page and tab; another one starts at its top.
    if (
      url.searchParams.get('page') !== (requested?.id ?? null) ||
      url.searchParams.get('tab') !== (urlTab ?? null)
    )
      url.searchParams.delete('view')
    if (requested) url.searchParams.set('page', requested.id)
    else url.searchParams.delete('page')
    if (requested?.pageRef)
      url.searchParams.set('pagePackage', requested.pageRef.slice(0, requested.pageRef.indexOf('#')))
    else url.searchParams.delete('pagePackage')
    if (requested && urlTab !== undefined) url.searchParams.set('tab', urlTab)
    else url.searchParams.delete('tab')
    if (requested && urlSegment !== undefined) url.searchParams.set('segment', urlSegment)
    else url.searchParams.delete('segment')
    if (requested && !isPluginPage && typeof kind === 'string') url.searchParams.set('kind', kind)
    else url.searchParams.delete('kind')
    // A plain tab click neither creates a scoped link nor carries that scope to another page.
    if (!isDraftRoute(url.searchParams) && scopedSkills !== skillsWorkspaceId(url.searchParams))
      url.searchParams.delete('workspaceId')
    skillsWorkspace = skillsWorkspaceId(url.searchParams)
    const address = preserveRouteParams(url)
    const urlChanged = new URL(address, url.origin).href !== before
    const clonedSelection = isPluginPage ? cloneBoundedSelection(requested?.selection) : undefined
    const savedSelection: SavedHomeSelection | undefined =
      requested?.pageRef && clonedSelection !== undefined
        ? { pageRef: requested.pageRef, selection: clonedSelection }
        : undefined
    const selectionChanged = !sameSavedHomeSelection(history.state, savedSelection)
    const nextState =
      savedSelection !== undefined
        ? mergeHistoryState({ [HOME_SELECTION_STATE_KEY]: savedSelection })
        : mergeHistoryState(undefined, [HOME_SELECTION_STATE_KEY])
    if (urlChanged) history.pushState(nextState, '', address)
    else if (selectionChanged) history.replaceState(nextState, '', address)
  })
  window.addEventListener('popstate', readLocation)
  return () => {
    stop()
    window.removeEventListener('popstate', readLocation)
  }
}
