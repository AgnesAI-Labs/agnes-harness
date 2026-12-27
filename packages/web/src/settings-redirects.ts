import { preserveRouteParams, SETTINGS_ROUTE_EVENT, searchParamRoute } from '@agnes/web-ui'
import { type SettingsMoveTarget, settingsMoved, settingsRoute } from '@agnes/web-units/shell'
import { backendFrame, requestLocalManagement } from './backends/frame-context.js'
import { HOME_PUSH_KEY } from './backends/local-route.js'
import { hasPendingCloudBoot, localLocationUrl } from './backends/local-workbench-bus.js'

export const isDeferredCloudSettings = (): boolean =>
  !backendFrame() && (hasPendingCloudBoot() || new URLSearchParams(location.search).has('remote'))

const FRAME_DETAIL_COLLAPSE: Readonly<Record<string, string>> = {
  'model/account': 'model',
  'model/image-models/image-account': 'model/image-models',
  'model/video-models/video-account': 'model/video-models',
  'model/decision-models/side-model': 'model/decision-models',
  'model/voice-models/voice-account': 'model/voice-models',
}

export function redirectFrameSettingsLink(
  section: string | null = new URLSearchParams(location.search).get('settings'),
): boolean {
  if (!backendFrame() || !section) return false
  const relayed = FRAME_DETAIL_COLLAPSE[section] ?? section
  if (!requestLocalManagement({ kind: 'settings', section: relayed })) return false
  clearSettingsLink()
  return true
}

/** Keep old bookmarks pointing at the panels that moved into Advanced & diagnostics. */
function relocatedSettings(levels: readonly string[], bundleAnchor = false): readonly string[] {
  const [page, panel, ...rest] = levels
  if (page === 'bundles' || page === 'agent-fde' || page === 'additional-combinations')
    return ['diagnostics', 'bundles', ...levels.slice(1)]
  if (page === 'background-jobs') return ['diagnostics', 'background-jobs', ...levels.slice(1)]
  if (page === 'diagnostics') {
    if (!panel && bundleAnchor) return ['diagnostics', 'bundles']
    if (panel === 'runtime-details' && rest[0] === 'bundles') return ['diagnostics', ...rest]
  }
  return (page === 'security' && panel === 'isolation') || (page === 'models' && panel === 'bundles')
    ? ['diagnostics', panel, ...rest]
    : levels
}

export function needsSettingsSectionRoute(form: HTMLFormElement | null, section: string): boolean {
  if (section !== 'model' || form?.dataset.settingsSection !== 'model') return true
  form.dataset.settingsView = 'detail'
  if (window.matchMedia('(max-width: 767px)').matches) {
    const focusBack = () =>
      form.querySelector<HTMLButtonElement>('#settings-back')?.focus({ preventScroll: true })
    if (
      typeof requestAnimationFrame === 'function' &&
      typeof navigator === 'object' &&
      !/jsdom|HappyDOM/i.test(navigator.userAgent) &&
      /\[native code\]/.test(Function.prototype.toString.call(requestAnimationFrame))
    )
      requestAnimationFrame(focusBack)
    else focusBack()
  }
  return false
}

function normalizeSettingsLevels(levels: readonly string[]): string[] {
  const [head, ...rest] = levels
  if (!head) return []
  if (head === 'voice') return ['model', 'voice-models', ...rest]
  if (head === 'media') return ['model', ...rest]
  if (head === 'auxiliary-models') return ['model', 'auxiliary-models', ...rest]
  if (head === 'side-models') return ['model', 'decision-models', ...rest]
  if (head === 'model' && (rest[0] === 'side-model' || rest[0] === 'add-side-model')) {
    return ['model', 'decision-models', ...rest]
  }
  return [settingsRoute(head).id, ...rest]
}

export function applySettingsSectionRoute(section: string): string {
  const rawLevels = relocatedSettings(section.split('/').filter(Boolean))
  const normalized = normalizeSettingsLevels(rawLevels)
  const [head = section, ...subpages] = normalized
  if (subpages.length) {
    history.replaceState(history.state, '', searchParamRoute('settings').href([head, ...subpages]))
    window.dispatchEvent(new Event(SETTINGS_ROUTE_EVENT))
  }
  return head
}

/** The new home of the page an old `?settings=<id>` link names, when it left the settings dialog. */
export function movedSettingsTarget(id: string): SettingsMoveTarget | undefined {
  // The link's own name first: a consolidated ID (examples → discover) can have a home of its own.
  return settingsMoved(id) ?? settingsMoved(settingsRoute(id).id)
}

/**
 * Rewrite an old settings link that names a page which is now a full page: `?settings=schedules`
 * becomes `?page=automation&tab=schedules`. Runs before anything reads the address, so the home
 * routing opens the page as if the link had named it. Links to the session search and the archived
 * list keep their `settings` value: the caller opens those from the sidebar.
 */
export function rewriteMovedSettingsLink(): SettingsMoveTarget | undefined {
  if (isDeferredCloudSettings() || redirectFrameSettingsLink()) return undefined
  const url = localLocationUrl()
  const id = url.searchParams.get('settings')
  const target = id ? movedSettingsTarget(id) : undefined
  if (target?.kind !== 'page') return target
  url.searchParams.delete('settings')
  url.searchParams.set('page', target.page)
  if (target.tab) url.searchParams.set('tab', target.tab)
  else url.searchParams.delete('tab')
  if (url.hash.startsWith('#settings-subsection-')) url.hash = ''
  history.replaceState(history.state, '', preserveRouteParams(url))
  return target
}

/**
 * Open the sidebar target an old settings link names (`?settings=history`, `?settings=archived`)
 * and drop the stale value from the address. Returns whether the link was one of these.
 */
export function openMovedSettingsLink(
  id: string,
  actions: { searchSessions(): void; showArchived(): void },
): boolean {
  const target = movedSettingsTarget(id)
  if (!target || target.kind === 'page') return false
  if (target.kind === 'session-search') actions.searchSessions()
  else actions.showArchived()
  const url = localLocationUrl()
  if (url.searchParams.get('settings') === id) {
    url.searchParams.delete('settings')
    history.replaceState(history.state, '', preserveRouteParams(url))
  }
  return true
}

/** Open where a moved settings page lives now: a home page, the session search or the archived list. */
export function openMovedSettings(
  target: SettingsMoveTarget,
  actions: { openPage(page: string, tab?: string): void; searchSessions(): void; showArchived(): void },
): void {
  if (target.kind === 'page') actions.openPage(target.page, target.tab)
  else if (target.kind === 'session-search') actions.searchSessions()
  else actions.showArchived()
}

/**
 * Drop the settings page from the address once the dialog closes, so a refresh shows the workbench
 * instead of opening the dialog again.
 */
export function clearSettingsLink(): void {
  if (isDeferredCloudSettings()) return
  const url = localLocationUrl()
  if (!url.searchParams.has('settings')) return
  url.searchParams.delete('settings')
  url.searchParams.delete('account')
  if (url.hash.startsWith('#settings-subsection-')) url.hash = ''
  // Settings entries interrupt the run of home-page pushes, even if they inherited its depth.
  let state = history.state
  if (state && Object.hasOwn(state, HOME_PUSH_KEY)) {
    state = { ...state }
    delete state[HOME_PUSH_KEY]
  }
  history.replaceState(state, '', preserveRouteParams(url))
}

/**
 * Whether startup should point at settings: accounts exist but none serves a usable model. This is
 * a notice with an action; loading the page never opens the dialog by itself.
 */
export function needsModelNotice(state: { modelsRead: boolean; models: number; accounts: number }): boolean {
  return state.modelsRead && state.models === 0 && state.accounts > 0
}

export function settingsLinkTarget(link: { id: string; anchor: string }): string {
  const anchored = link.anchor.replace(/^settings-subsection-/, '')
  const anchoredRoute = settingsRoute(anchored)
  return anchoredRoute.id === link.id && anchoredRoute.anchor === link.anchor ? anchored : link.id
}

export function resolveRestoredSettingsLink(
  close: () => void,
  openHome: (page: string, tab?: string) => void,
): { id: string; target: string } | undefined {
  if (redirectFrameSettingsLink()) {
    close()
    return undefined
  }
  const moved = rewriteMovedSettingsLink()
  if (moved?.kind === 'page') {
    close()
    openHome(moved.page, moved.tab)
    return undefined
  }
  const link = consumeSettingsLink()
  if (!link.id) {
    close()
    return undefined
  }
  return { id: link.id, target: settingsLinkTarget(link) }
}

/** Read the settings route, normalizing legacy page/anchor links without consuming it. */
export function consumeSettingsLink(): { id: string; anchor: string } {
  const deferred = isDeferredCloudSettings()
  const address = searchParamRoute('settings')
  const url = localLocationUrl()
  const bundleAnchor =
    url.hash === '#settings-subsection-composition' || url.hash === '#settings-subsection-bundles'
  const levels = relocatedSettings(
    deferred ? (url.searchParams.get('settings')?.split('/').filter(Boolean) ?? []) : address.read(),
    bundleAnchor,
  )
  const requested = levels[0] ?? ''
  const route = settingsRoute(requested)
  const consumeAnchor = bundleAnchor && requested === 'diagnostics' && levels[1] === 'bundles'
  const subsection = !consumeAnchor && url.hash.startsWith('#settings-subsection-')
  const anchor = requested ? (subsection ? url.hash.slice(1) : (route.anchor ?? '')) : ''
  const currentHref = `${location.pathname}${location.search}${location.hash}`
  if (!deferred && requested) {
    const href = address.href(normalizeSettingsLevels(levels))
    const nextHref = consumeAnchor ? href.slice(0, -url.hash.length) : href
    if (nextHref !== currentHref) {
      history.replaceState(history.state, '', nextHref)
      window.dispatchEvent(new Event(SETTINGS_ROUTE_EVENT))
    }
  }
  if (!deferred && subsection && !requested) {
    const normalized = localLocationUrl()
    normalized.hash = ''
    history.replaceState(history.state, '', normalized)
  }
  return { id: route.id, anchor }
}
