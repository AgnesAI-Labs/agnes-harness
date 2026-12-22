import {
  preserveRouteParams,
  SETTINGS_ROUTE_EVENT,
  SettingsAccountDialog,
  SettingsModelPane,
  searchParamRoute,
  Toast,
} from '@agnes/web-ui'
import {
  forwardRef,
  type ReactNode,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { createPortal, flushSync } from 'react-dom'
import { SettingsStaticPane } from './settings-panes.js'
import { createSettingsNavigationStore, SettingsDshHost, SettingsShell } from './settings-shell.js'

export { renderSettingsMarkup } from './settings-fixture.js'

import {
  listedSettingsGroup,
  revealSettingsAnchor,
  type SettingsMoveTarget,
  settingsGroup,
  settingsMoved,
  settingsRoute,
  settingsTabGroup,
} from './settings-navigation.js'

export type SettingsPane = 'model' | 'appearance'
export type SettingsPaneChange = { pane: SettingsPane }

export type SettingsNavigationEntry = {
  id: string
  group: string
  titleKey: string
  groupTitleKey: string
  icon: string
  order: number
  nativePane?: string
  navigationId?: string
}
export interface SettingsRegionOptions {
  sections?: { entries(): readonly SettingsNavigationEntry[]; subscribe(listener: () => void): () => void }
  onChange?: (change: SettingsPaneChange) => void
  /** Return true when the host handles user navigation before local URL or page changes. */
  beforeNavigate?: (section: string) => boolean
  onClose?: () => void
  /** A request named a page that moved out of settings; the host opens its new home. */
  onMoved?: (target: SettingsMoveTarget) => void
  /** Locale-bound translate for the React shell and pane controls. */
  translate?: (key: string) => string
  /** What the dialog's own page host shows: the pages of sections without a native pane. */
  sectionPages?: ReactNode
  /** Host-rendered extensions stay outside registry navigation and DSH slots. */
  extensionNavigation?: ReactNode
  extensionPage?: ReactNode
}

export interface SettingsRegionHandle {
  open(pane: SettingsPane): void
  /** The pane currently on screen. */
  active(): SettingsPane
  pane(pane: SettingsPane): HTMLElement | null
  form(): HTMLFormElement | null
}

export const PANE_IDS: Record<SettingsPane, string> = {
  model: 'model-settings-pane',
  appearance: 'appearance-settings-pane',
}

/** The dialog's own page host: sections that have no native pane render here. */
export const SETTINGS_SECTIONS_HOST_ID = 'settings-sections-pane'

/** Where a section shows: its native pane, or the dialog's own section host. */
export function settingsEntryPane(
  entry: Pick<SettingsNavigationEntry, 'nativePane'>,
): SettingsPane | 'sections' {
  return entry.nativePane === 'model' || entry.nativePane === 'appearance' ? entry.nativePane : 'sections'
}

export const SETTINGS_DSH_SLOT_NAMES = Object.freeze([
  'settings.trigger',
  'settings.header',
  'settings.action',
  'settings.close',
  'settings.onboarding',
  'settings.section',
  'settings.general.item',
  'settings.models.provider-card',
  'settings.models.footer',
  'settings.plugins.tab',
  'settings.plugin.item',
] as const)
export type SettingsDshSlotName = (typeof SETTINGS_DSH_SLOT_NAMES)[number]

export const settingsDshSlotHostId = (name: SettingsDshSlotName): string =>
  `settings-dsh-slot-${name.replaceAll('.', '-')}`
const NAV_IDS: Record<SettingsPane, string[]> = {
  model: ['model-settings'],
  appearance: ['appearance-settings'],
}

/** Stable mount point left in the settings shell for one independently replaceable pane row. */
export const settingsPaneSlotHostId = (pane: SettingsPane) => `settings-pane-slot-${pane}`

function SettingsBuiltinImpl(
  { options }: { options: SettingsRegionOptions },
  ref: React.ForwardedRef<SettingsRegionHandle>,
) {
  const host = useRef<HTMLDivElement>(null)
  const activePane = useRef<SettingsPane>('model')
  const [navigation] = useState(() => createSettingsNavigationStore(options.sections?.entries() ?? []))
  const navigateRef = useRef<(id: string, notify?: boolean) => void>()
  const [terminalNotice, setTerminalNotice] = useState<'moved' | 'needs-session' | false>(false)
  const form = useCallback(() => host.current?.querySelector<HTMLFormElement>('#config-form') ?? null, [])
  const open = useCallback(
    (pane: SettingsPane, sections = false): void => {
      if (!sections) activePane.current = pane
      const shell = form()
      if (shell && !shell.dataset.settingsNavigating && !sections) {
        const selected = shell.dataset.settingsSection
        const entry = options.sections?.entries().find((entry) => entry.id === selected)
        if (!entry || settingsEntryPane(entry) !== pane) {
          const first = options.sections?.entries().find((entry) => settingsEntryPane(entry) === pane)
          if (first) navigateRef.current?.(first.id, false)
        }
      }
      const root = host.current
      if (!root) return
      for (const id of Object.values(PANE_IDS))
        root
          .querySelector<HTMLElement>(`#${id}`)
          ?.toggleAttribute('hidden', sections || id !== PANE_IDS[pane])
      root.querySelector<HTMLElement>(`#${SETTINGS_SECTIONS_HOST_ID}`)?.toggleAttribute('hidden', !sections)
      if (sections) return
      for (const [name, ids] of Object.entries(NAV_IDS) as [SettingsPane, string[]][])
        for (const id of ids) {
          const item = root.querySelector<HTMLElement>(`#${id}`)
          // A registry rail entry stands for its whole group; the navigation marks it current.
          if (!item || item.dataset.settingsGroup) continue
          const active = name === pane
          item.classList.toggle('active', active)
          if (active) item.setAttribute('aria-current', 'page')
          else item.removeAttribute('aria-current')
        }
    },
    [form, options.sections],
  )
  useImperativeHandle(
    ref,
    () => ({
      open: (pane) => open(pane),
      active: () => activePane.current,
      pane: (pane) => host.current?.querySelector(`#${PANE_IDS[pane]}`) ?? null,
      form,
    }),
    [form, open],
  )
  const requestedPage = useRef('')
  // A subsection link waiting for its page to mount the row; a later route replaces it.
  const pendingReveal = useRef<() => void>()
  useLayoutEffect(() => {
    const root = host.current
    if (!root) return
    open('model')
    const listeners: Array<() => void> = []
    const bind = (id: string, change: SettingsPaneChange) => {
      const button = root.querySelector<HTMLButtonElement>(`#${id}`)
      if (!button) return
      const listener = () => {
        open(change.pane)
        options.onChange?.(change)
      }
      button.addEventListener('click', listener)
      listeners.push(() => button.removeEventListener('click', listener))
    }
    if (options.sections) {
      const navigationEntries = () => options.sections?.entries() ?? []
      const tabs = root.querySelector<HTMLElement>('#settings-section-tabs')
      let pendingNav: (() => void) | undefined
      let pendingNavUpdate: number | undefined
      const cancelPendingNavUpdate = (): boolean => {
        if (pendingNavUpdate === undefined) return false
        cancelAnimationFrame(pendingNavUpdate)
        pendingNavUpdate = undefined
        return true
      }
      type ReturnFocusTarget = {
        element: HTMLElement
        selector?: string
        buttonText?: string
      }
      const returnFocusMap = new Map<string, ReturnFocusTarget>()
      let pendingFocusRestore: (() => void) | undefined
      let lastContentClick: { el: HTMLElement; at: number } | undefined
      let lastInputModality: 'pointer' | 'keyboard' = 'keyboard'
      const onPointerModality = () => {
        lastInputModality = 'pointer'
      }
      const onKeyboardModality = (event: KeyboardEvent) => {
        if (event.metaKey || event.ctrlKey || event.altKey) return
        lastInputModality = 'keyboard'
        for (const el of root.querySelectorAll<HTMLElement>('[data-pointer-focus="true"]')) {
          delete el.dataset.pointerFocus
        }
      }
      const focusWithModality = (el: HTMLElement | null | undefined, modality: 'pointer' | 'keyboard') => {
        if (!el) return
        if (modality === 'pointer') {
          // Clear any prior keyboard :focus-visible chain in Blink before pointer-initiated programmatic focus.
          if (document.activeElement instanceof HTMLElement && root.contains(document.activeElement)) {
            document.activeElement.blur()
          }
          el.dataset.pointerFocus = 'true'
          el.addEventListener(
            'blur',
            () => {
              delete el.dataset.pointerFocus
            },
            { once: true },
          )
        } else {
          delete el.dataset.pointerFocus
        }
        try {
          el.focus({ preventScroll: true, focusVisible: modality === 'keyboard' } as FocusOptions)
        } catch {
          el.focus({ preventScroll: true })
        }
      }
      const onCaptureClick = (event: Event) => {
        const clicked = (event.target as Element | null)?.closest<HTMLElement>('button, a[href]')
        if (!clicked || !root.contains(clicked)) return
        if (clicked.closest('.settings-rail, #settings-section-tabs, .agh-push-crumbs')) {
          lastContentClick = undefined
          return
        }
        lastContentClick = { el: clicked, at: Date.now() }
      }
      root.addEventListener('pointerdown', onPointerModality, true)
      root.addEventListener('mousedown', onPointerModality, true)
      root.addEventListener('touchstart', onPointerModality, true)
      window.addEventListener('keydown', onKeyboardModality, true)
      root.addEventListener('click', onCaptureClick, true)
      listeners.push(() => {
        root.removeEventListener('pointerdown', onPointerModality, true)
        root.removeEventListener('mousedown', onPointerModality, true)
        root.removeEventListener('touchstart', onPointerModality, true)
        window.removeEventListener('keydown', onKeyboardModality, true)
        root.removeEventListener('click', onCaptureClick, true)
      })
      const cssEscape = (value: string) =>
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(value)
          : value.replace(/["\\]/g, '\\$&')
      const captureReturnFocus = (originRoute: string, originSection: string, candidate: Element | null) => {
        if (!(candidate instanceof HTMLElement) || !root.contains(candidate)) return
        if (candidate.closest('.settings-rail, #settings-section-tabs, .agh-push-crumbs')) return
        let selector: string | undefined
        if (candidate.id) selector = `#${cssEscape(candidate.id)}`
        else if (candidate.getAttribute('data-testid'))
          selector = `[data-testid="${cssEscape(candidate.getAttribute('data-testid') ?? '')}"]`
        else if (candidate.getAttribute('data-settings-drill'))
          selector = `[data-settings-drill="${cssEscape(candidate.getAttribute('data-settings-drill') ?? '')}"]`
        else if (candidate instanceof HTMLAnchorElement && candidate.getAttribute('href'))
          selector = `a[href="${cssEscape(candidate.getAttribute('href') ?? '')}"]`
        const buttonText =
          candidate.tagName === 'BUTTON' ? candidate.textContent?.trim() || undefined : undefined
        const target: ReturnFocusTarget = {
          element: candidate,
          ...(selector ? { selector } : {}),
          ...(buttonText ? { buttonText } : {}),
        }
        if (originRoute) returnFocusMap.set(originRoute, target)
        if (originSection) returnFocusMap.set(originSection, target)
      }
      const isFocusLost = (): boolean => {
        const active = document.activeElement
        return (
          !active ||
          active === document.body ||
          active === document.documentElement ||
          !active.isConnected ||
          Boolean(active.closest('[hidden]'))
        )
      }
      const resolveReturnFocus = (entry: ReturnFocusTarget): HTMLElement | null => {
        if (entry.element.isConnected && root.contains(entry.element) && !entry.element.closest('[hidden]'))
          return entry.element
        if (entry.selector) {
          const found = root.querySelector<HTMLElement>(entry.selector)
          if (found && !found.closest('[hidden]')) return found
        }
        if (entry.buttonText) {
          for (const button of root.querySelectorAll<HTMLButtonElement>('.settings-content button')) {
            if (!button.closest('[hidden]') && button.textContent?.trim() === entry.buttonText) return button
          }
        }
        return null
      }
      const focusHeadingFallback = (panel: Element | null) => {
        const heading =
          panel?.querySelector<HTMLElement>('h2:not([hidden]), h3:not([hidden])') ??
          root.querySelector<HTMLElement>('#settings-group-title')
        if (!heading || heading.closest('[hidden]')) return
        if (!heading.hasAttribute('tabindex')) heading.tabIndex = -1
        heading.focus({ preventScroll: true })
      }
      const isTransientAutoFocus = (): boolean => {
        const active = document.activeElement
        if (!(active instanceof HTMLElement)) return false
        if (active.id === 'settings-back') return true
        return (
          active.tabIndex === -1 &&
          /^H[1-6]$/.test(active.tagName) &&
          Boolean(active.closest('.agh-push-header, .agnes-settings-page-top'))
        )
      }
      const scheduleReturnFocus = (
        routeKey: string,
        sectionId: string,
        panel: Element | null,
        nativeBrowser: boolean,
        priorActive: Element | null,
        fallbackFocus: () => void = () => focusHeadingFallback(panel),
      ) => {
        pendingFocusRestore?.()
        pendingFocusRestore = undefined
        const modal = root.closest('dialog')
        if (modal && !modal.open) return
        const saved = returnFocusMap.get(routeKey) ?? returnFocusMap.get(sectionId)
        const canRestore = () =>
          isFocusLost() || document.activeElement === priorActive || isTransientAutoFocus()
        const tryRestoreSaved = (): boolean => {
          if (modal && !modal.open) return true
          if (!saved) return false
          if (!canRestore()) return true
          const match = resolveReturnFocus(saved)
          if (match && match !== priorActive) {
            returnFocusMap.delete(routeKey)
            returnFocusMap.delete(sectionId)
            match.focus({ preventScroll: true })
            return true
          }
          return false
        }
        const begin = () => {
          if (saved) {
            if (tryRestoreSaved()) return
            // Destination React panel may mount asynchronously after route commit; wait for the opener.
            const observer = new MutationObserver(() => {
              if (!tryRestoreSaved()) return
              stop()
            })
            const timer = setTimeout(() => {
              stop()
              if (canRestore() && (!modal || modal.open)) fallbackFocus()
            }, 1500)
            const stop = () => {
              observer.disconnect()
              clearTimeout(timer)
              if (pendingFocusRestore === stop) pendingFocusRestore = undefined
            }
            pendingFocusRestore = stop
            observer.observe(root, {
              childList: true,
              subtree: true,
              attributes: true,
              attributeFilter: ['hidden'],
            })
            return
          }
          if (isFocusLost() && (!modal || modal.open)) fallbackFocus()
        }
        if (nativeBrowser) {
          // Wait two frames when no saved opener is pending so React finishes unmounting the prior section.
          let frame2: number | undefined
          const frame1 = requestAnimationFrame(() => {
            if (saved && tryRestoreSaved()) {
              if (pendingFocusRestore === cancelFrames) pendingFocusRestore = undefined
              return
            }
            frame2 = requestAnimationFrame(() => {
              if (pendingFocusRestore === cancelFrames) pendingFocusRestore = undefined
              begin()
            })
          })
          const cancelFrames = () => {
            cancelAnimationFrame(frame1)
            if (frame2 !== undefined) cancelAnimationFrame(frame2)
          }
          pendingFocusRestore = cancelFrames
        } else {
          begin()
        }
      }
      const navigate = (
        requested: string,
        notify = true,
        preserveRoute = false,
        inputModality?: 'pointer' | 'keyboard',
      ) => {
        pendingNav?.()
        pendingNav = undefined
        pendingFocusRestore?.()
        pendingFocusRestore = undefined
        const priorActive = document.activeElement
        const hadPendingNavUpdate = cancelPendingNavUpdate()
        const route = settingsRoute(requested)
        const id = route.id
        requestedPage.current = requested
        pendingReveal.current?.()
        const tabFocused = tabs?.contains(document.activeElement)
        const entries = navigationEntries()
        const selected = entries.find((entry) => entry.id === id)
        if (!selected && !route.terminal) {
          // The page left settings: hand its new home to the host instead of ignoring the request.
          const moved = settingsMoved(requested) ?? settingsMoved(id)
          if (moved && notify) options.onMoved?.(moved)
          return
        }
        if (route.terminal || !selected) {
          options.onClose?.()
          // Preventing the default acknowledges that the workbench opened the terminal.
          const opened = !root.dispatchEvent(
            new CustomEvent('agnes:settings-terminal', { bubbles: true, cancelable: true }),
          )
          setTerminalNotice(opened ? 'moved' : 'needs-session')
          const url = new URL(location.href)
          url.searchParams.delete('settings')
          history.replaceState(history.state, '', preserveRouteParams(url))
          return
        }
        const address = searchParamRoute('settings')
        const levels = address.read()
        const originSection = root.dataset.settingsSection ?? levels[0] ?? ''
        const changeAddress =
          notify && (levels[0] !== id || ((!preserveRoute || Boolean(route.anchor)) && levels.length > 1))
        if (changeAddress && originSection && originSection !== id) {
          const recentClick =
            lastContentClick && Date.now() - lastContentClick.at < 1500 ? lastContentClick.el : null
          const opener =
            recentClick ??
            (priorActive instanceof HTMLElement &&
            root.contains(priorActive) &&
            !priorActive.closest('.settings-rail, #settings-section-tabs, .agh-push-crumbs')
              ? priorActive
              : null)
          captureReturnFocus(levels.join('/'), originSection, opener)
        }
        if (changeAddress) history.pushState(null, '', address.href([id]))
        const target = settingsEntryPane(selected)
        const pane = target === 'sections' ? activePane.current : target
        root.dataset.settingsSection = id
        const shell = form()
        if (shell) {
          shell.dataset.settingsSection = id
          shell.dataset.settingsView = notify ? 'detail' : (shell.dataset.settingsView ?? 'list')
          shell.dataset.settingsNavigating = 'true'
        }
        if (!selected.nativePane) {
          root.dataset.runtimePage = id
          if (shell) shell.dataset.runtimePage = id
        }
        open(pane, target === 'sections')
        if (shell) delete shell.dataset.settingsNavigating
        const group = entries.filter((entry) => settingsTabGroup(entry) === settingsTabGroup(selected))
        const panel = root.querySelector(
          `#${target === 'sections' ? SETTINGS_SECTIONS_HOST_ID : PANE_IDS[pane]}`,
        )
        const pageTabs = group.length > 1
        panel?.toggleAttribute('role', false)
        if (pageTabs) {
          panel?.setAttribute('role', 'tabpanel')
          panel?.setAttribute(
            'aria-labelledby',
            selected.nativePane
              ? (selected.navigationId ?? `settings-section-tab-${id}`)
              : `settings-section-tab-${id}`,
          )
        } else panel?.removeAttribute('aria-labelledby')
        const currentNav = navigation.snapshot()
        const previousNav = entries.find((entry) => entry.id === currentNav.selected)
        const groupChanged = !previousNav || settingsTabGroup(previousNav) !== settingsTabGroup(selected)
        const entriesChanged =
          currentNav.entries.length !== entries.length ||
          currentNav.entries.some((entry, index) => entry !== entries[index])
        if (entriesChanged || groupChanged || hadPendingNavUpdate) {
          for (const button of root.querySelectorAll<HTMLElement>(
            '.settings-nav-group button[data-settings-group]',
          )) {
            const active =
              button.dataset.settingsGroup === settingsGroup(selected.group) &&
              (!listedSettingsGroup(selected.group) || button.dataset.settingsSection === id)
            button.classList.toggle('active', active)
            if (active) button.setAttribute('aria-current', 'page')
            else button.removeAttribute('aria-current')
          }
        }
        const nativeBrowser =
          typeof requestAnimationFrame === 'function' &&
          typeof navigator === 'object' &&
          !/jsdom|HappyDOM/i.test(navigator.userAgent) &&
          /\[native code\]/.test(Function.prototype.toString.call(requestAnimationFrame))
        if (tabs) {
          // Flush synchronously only when the visible tab set changes on an active dialog; initial opens and same-group clicks stay async under 16ms.
          if ((entriesChanged || groupChanged || hadPendingNavUpdate) && (notify || !nativeBrowser))
            flushSync(() => navigation.update({ entries, selected: id }))
          else if (entriesChanged || groupChanged || hadPendingNavUpdate || currentNav.selected !== id) {
            if (!notify && nativeBrowser) {
              pendingNavUpdate = requestAnimationFrame(() => {
                pendingNavUpdate = undefined
                navigation.update({ entries, selected: id })
              })
            } else navigation.update({ entries, selected: id })
          }
        }
        if (notify) {
          if (target !== 'sections') {
            if (nativeBrowser && !groupChanged && root.closest('dialog')?.open)
              requestAnimationFrame(() => options.onChange?.({ pane }))
            else options.onChange?.({ pane })
          }
          if (!selected.nativePane)
            root.dispatchEvent(new CustomEvent('agnes:settings-page', { detail: id, bubbles: true }))
        }
        if (changeAddress) window.dispatchEvent(new Event(SETTINGS_ROUTE_EVENT))
        if (route.anchor) {
          const anchor = route.anchor
          const reveal = () => {
            // Once its subsection is on screen the link is spent: a later route to this page (a
            // back step, the hub's echo) is the page itself and must not open the subsection again.
            if (requestedPage.current !== requested || !document.getElementById(anchor)) return
            requestedPage.current = id
            revealSettingsAnchor(anchor)
          }
          requestAnimationFrame(() => {
            if (document.getElementById(anchor) || requestedPage.current !== requested) {
              reveal()
              return
            }
            // The page commits its rows on React's schedule, which can be after this frame: open
            // the subsection when its row mounts.
            const observer = new MutationObserver(() => {
              if (!document.getElementById(anchor)) return
              stop()
              reveal()
            })
            const timer = setTimeout(() => stop(), 10_000)
            const stop = () => {
              observer.disconnect()
              clearTimeout(timer)
              if (pendingReveal.current === stop) pendingReveal.current = undefined
            }
            pendingReveal.current = stop
            observer.observe(document.body, { childList: true, subtree: true })
          })
        }
        const isMobile = window.matchMedia('(max-width: 767px)').matches
        if (notify && !tabFocused && isMobile) {
          const destRouteKey = searchParamRoute('settings').read().join('/')
          const modality = inputModality ?? lastInputModality
          const focusBack = () => {
            const backBtn = root.querySelector<HTMLButtonElement>('#settings-back')
            if (backBtn && !backBtn.closest('[hidden]')) focusWithModality(backBtn, modality)
            else focusHeadingFallback(panel)
          }
          if (!route.anchor && (returnFocusMap.has(destRouteKey) || returnFocusMap.has(id))) {
            scheduleReturnFocus(destRouteKey, id, panel, nativeBrowser, priorActive, focusBack)
          } else if (nativeBrowser) {
            requestAnimationFrame(focusBack)
          } else {
            focusBack()
          }
        } else if (notify && !tabFocused && !route.anchor) {
          const destRouteKey = searchParamRoute('settings').read().join('/')
          scheduleReturnFocus(destRouteKey, id, panel, nativeBrowser, priorActive)
        }
        if (tabFocused) {
          const nextTab = [...(tabs?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])].find(
            (el) => el.dataset.settingsSection === id,
          )
          if (nextTab && document.activeElement !== nextTab) nextTab.focus({ preventScroll: true })
        }
      }
      navigateRef.current = navigate
      const back = root.querySelector<HTMLButtonElement>('#settings-back')
      const onBack = (event: Event) => {
        pendingNav?.()
        pendingNav = undefined
        cancelPendingNavUpdate()
        const shell = form()
        if (shell) shell.dataset.settingsView = 'list'
        const modality: 'pointer' | 'keyboard' =
          event instanceof MouseEvent && event.detail > 0 ? 'pointer' : lastInputModality
        focusWithModality(
          root.querySelector<HTMLButtonElement>('.settings-nav-group [aria-current="page"]'),
          modality,
        )
      }
      back?.addEventListener('click', onBack)
      listeners.push(() => {
        pendingNav?.()
        pendingNav = undefined
        pendingFocusRestore?.()
        pendingFocusRestore = undefined
        cancelPendingNavUpdate()
        back?.removeEventListener('click', onBack)
        navigateRef.current = undefined
        pendingReveal.current?.()
      })
      const interceptNavigation = (section: string, event: Event): boolean => {
        if (!options.beforeNavigate?.(section)) return false
        event.preventDefault()
        return true
      }
      const onClick = (event: Event) => {
        const target = (event.target as Element | null)?.closest<HTMLElement>(
          'button[data-settings-section], a[href]',
        )
        if (target?.dataset.settingsSection) {
          const section = target.dataset.settingsSection
          if (interceptNavigation(section, event)) return
          pendingNav?.()
          pendingNav = undefined
          const pointer = event instanceof MouseEvent && event.detail > 0
          const clickModality: 'pointer' | 'keyboard' = pointer ? 'pointer' : lastInputModality
          const nativeBrowser =
            typeof requestAnimationFrame === 'function' &&
            typeof navigator === 'object' &&
            !/jsdom|HappyDOM/i.test(navigator.userAgent) &&
            /\[native code\]/.test(Function.prototype.toString.call(requestAnimationFrame))
          if (pointer && nativeBrowser && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
            // Paint the press before switching panes so the click frame stays under 16ms.
            const frame = requestAnimationFrame(() => {
              pendingNav = undefined
              navigate(section, true, false, clickModality)
            })
            pendingNav = () => cancelAnimationFrame(frame)
          } else {
            navigate(section, true, false, clickModality)
          }
          return
        }
        if (!(target instanceof HTMLAnchorElement) || !(event instanceof MouseEvent)) return
        if (
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey ||
          event.defaultPrevented ||
          (target.target !== '' && target.target !== '_self')
        )
          return
        const url = new URL(target.href, location.href)
        if (url.origin !== location.origin) return
        const id = url.searchParams.get('settings')
        if (!id) return
        event.preventDefault()
        if (interceptNavigation(id, event)) return
        const currentLevels = searchParamRoute('settings').read()
        captureReturnFocus(
          currentLevels.join('/'),
          root.dataset.settingsSection ?? currentLevels[0] ?? '',
          target,
        )
        history.pushState(null, '', url)
        const page = searchParamRoute('settings').read()[0]
        if (page) navigate(page, true, true)
        window.dispatchEvent(new Event(SETTINGS_ROUTE_EVENT))
        if (url.hash.length <= 1) return
        let fragment: string
        try {
          fragment = decodeURIComponent(url.hash.slice(1))
        } catch {
          return
        }
        // The target may sit in a fold: open what encloses it, then bring it into view.
        requestAnimationFrame(() => revealSettingsAnchor(fragment))
      }
      const onRoute = (event: Event) => {
        const raw = (event as CustomEvent).detail
        const id =
          typeof raw === 'object' && raw !== null && 'id' in raw
            ? String((raw as { id: unknown }).id)
            : String(raw)
        // The embedded hub echoes its canonical page after mounting. Keep the
        // requested subsection through that echo.
        const requested = requestedPage.current
        const linked = settingsRoute(requested)
        navigate(linked.id === id && linked.anchor ? requested : id, true, true)
      }
      const onKeys = (event: KeyboardEvent) => {
        const target = event.target as HTMLElement
        const modal = root.closest<HTMLDialogElement>('dialog')
        if (!root.contains(target) && !modal?.open) return
        if (target.closest?.('dialog') && target.closest('dialog') !== modal) return
        if (target.getAttribute('role') !== 'tab' || !tabs?.contains(target)) return
        const choices = [...tabs.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        const index = choices.indexOf(target as HTMLButtonElement)
        const next =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? choices.length - 1
              : ['ArrowRight', 'ArrowDown'].includes(event.key)
                ? (index + 1) % choices.length
                : ['ArrowLeft', 'ArrowUp'].includes(event.key)
                  ? (index - 1 + choices.length) % choices.length
                  : -1
        if (next < 0) return
        event.preventDefault()
        const nextTab = choices[next]
        const id = nextTab?.dataset.settingsSection
        if (id) {
          if (interceptNavigation(id, event)) return
          navigate(id)
          nextTab?.focus()
        }
      }
      root.addEventListener('click', onClick)
      root.addEventListener('agnes:settings-route', onRoute)
      document.addEventListener('keydown', onKeys)
      listeners.push(() => {
        root.removeEventListener('click', onClick)
        root.removeEventListener('agnes:settings-route', onRoute)
        document.removeEventListener('keydown', onKeys)
      })
      const syncEntries = () => {
        cancelPendingNavUpdate()
        const rail = root.querySelector<HTMLElement>('.settings-rail')
        if (!rail) return
        const focused = root.querySelector<HTMLButtonElement>('button[data-settings-section]:focus')
        const focusedSection = focused?.dataset.settingsSection
        const tabFocused = focused && tabs?.contains(focused)
        const entries = navigationEntries()
        // React reconciles the navigation while retaining native controls and outlets.
        flushSync(() => navigation.update({ entries, selected: root.dataset.settingsSection ?? 'model' }))
        const selected = root.dataset.settingsSection ?? 'model'
        const present = entries.some((entry) => entry.id === selected)
        navigate(present ? selected : 'model', !present)
        if (focused) {
          const target = tabFocused
            ? tabs?.querySelector<HTMLButtonElement>('[aria-selected="true"]')
            : rail.querySelector<HTMLButtonElement>(`button[data-settings-section="${focusedSection}"]`)
          ;(target ?? rail.querySelector<HTMLButtonElement>('[aria-current="page"]'))?.focus({
            preventScroll: true,
          })
        }
      }
      listeners.push(options.sections.subscribe(syncEntries))
      navigate('model', false)
      if (searchParamRoute('settings').read().length > 0) {
        const shell = form()
        if (shell) shell.dataset.settingsView = 'detail'
      }
    } else {
      bind('model-settings', { pane: 'model' })
      bind('appearance-settings', { pane: 'appearance' })
    }
    const close = root.querySelector<HTMLButtonElement>('#config-close')
    if (close) {
      const listener = () => options.onClose?.()
      close.addEventListener('click', listener)
      listeners.push(() => close.removeEventListener('click', listener))
    }
    return () => {
      for (const dispose of listeners) dispose()
    }
  }, [form, open, options, navigation])
  return (
    <div ref={host}>
      <div>
        <SettingsShell
          store={options.sections ? navigation : undefined}
          translate={options.translate}
          sectionPages={options.sectionPages}
          extensionNavigation={options.extensionNavigation}
          extensionPage={options.extensionPage}
        />
      </div>
      <SettingsAccountDialog {...(options.translate ? { t: options.translate } : {})} />
      {createPortal(
        <Toast tone="info" open={!!terminalNotice} onDismiss={() => setTerminalNotice(false)}>
          {terminalNotice === 'needs-session'
            ? (options.translate?.('settings-shell.terminalNeedsSession') ??
              'Open a session to use the terminal.')
            : (options.translate?.('settings-shell.terminalMoved') ??
              'The terminal is now in the session workbench.')}
        </Toast>,
        document.body,
      )}
    </div>
  )
}

export const SettingsBuiltin = forwardRef(SettingsBuiltinImpl)

/** One independently mounted settings contribution. Its lifetime is owned by the corresponding row. */
export function SettingsPaneBuiltin({
  pane,
  translate,
  primaryModel,
  extras,
}: {
  translate?: (key: string) => string
  pane: SettingsPane
  /** Everyday default model selector placed directly beneath Accounts on the Model pane. */
  primaryModel?: ReactNode
  /** Host-owned everyday groups for the General and Model panes. */
  extras?: ReactNode
}) {
  return (
    <div data-agnes-region-owner="builtin" data-agnes-region-unit={`settings-${pane}`}>
      {pane === 'model' ? (
        <SettingsModelPane
          {...(translate ? { t: translate } : {})}
          beforeAccounts={<SettingsDshHost name="settings.models.provider-card" />}
          primaryModel={primaryModel}
          afterAccounts={<SettingsDshHost name="settings.models.footer" />}
          extras={extras}
        />
      ) : (
        <SettingsStaticPane pane={pane} extras={extras} {...(translate ? { translate } : {})} />
      )}
    </div>
  )
}
